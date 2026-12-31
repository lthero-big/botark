import type { DesktopExecutionNodeBridge, LocalExecutionBinding } from '@shared/desktopServerBridge'
import {
  requiresMainSessionForDirectDm,
  supportsLocalAutoCollabRelay,
  supportsLocalIsolatedFreshSession
} from '@shared/hub/botAvailability'
import { formatBotRouteKey, type BotCapabilityTag, type HubBotDirectoryItem, type HubPlatformId } from '@shared/hub/types'
import { resolveLocalAccountStatus } from '@shared/hub/localAccountStatus'
import type { Bot, BotAccount } from '@/types'
import { registerLocalBots, patchLocalBot, tombstoneLocalBot, type HubAuthParams } from './hubClient'

export interface LocalGrant {
  localAccountId: string
  botId: string
  displayName: string
  providerId: HubPlatformId
  selectedAgentId?: string
  connectorState: NonNullable<HubBotDirectoryItem['connectorState']>
}

/** What each platform is good for, so another Bot can choose whom to ask. Never holds the user's own notes. */
export function platformCapabilities(providerId: HubPlatformId): readonly BotCapabilityTag[] {
  switch (providerId) {
    case 'gemini-web':
      return ['search', 'reasoning', 'multimodal', 'writing']
    case 'grok':
      return ['search', 'reasoning', 'execution']
    case 'meta-muse':
      return ['writing', 'multimodal', 'execution']
    default:
      return ['writing']
  }
}

export function resolveConnectorStateFromLocalAccount(
  account?: BotAccount
): NonNullable<HubBotDirectoryItem['connectorState']> {
  if (!account) return 'unknown'
  const state = resolveLocalAccountStatus(account)
  if (state.isReady) return 'ready'
  if (state.authExpired) return 'auth_expired'
  if (state.gatewayState === 'error') return 'error'
  if (state.gatewayState === 'awaiting_auth') return 'login_required'
  return 'unknown'
}

export function localGrant(bot: Bot, account?: BotAccount): LocalGrant {
  const matchedAccount = account && account.platformId === bot.platformId ? account : undefined
  return {
    localAccountId: bot.activeAccountId,
    botId: bot.id,
    displayName: bot.name,
    providerId: bot.platformId,
    ...(bot.selectedAgentId ? { selectedAgentId: bot.selectedAgentId } : {}),
    connectorState: resolveConnectorStateFromLocalAccount(matchedAccount)
  }
}

async function opaqueId(parts: string[]) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts)))
  return 'desktop-' + Array.from(new Uint8Array(bytes).slice(0, 16), n => n.toString(16).padStart(2, '0')).join('')
}

export async function localRoutes(hubId: string, accountId: string, deviceId: string, grants: LocalGrant[]) {
  const nodeId = await opaqueId([hubId, accountId, deviceId])
  const routes = await Promise.all(grants.map(async grant => {
    const botId = await opaqueId([nodeId, grant.localAccountId, grant.botId])
    const routeKey = formatBotRouteKey({ hubId, accountId, botId, providerId: grant.providerId })
    return { grant, routeKey, botId }
  }))
  return { nodeId, routes }
}

export async function syncLocalNode(bridge: DesktopExecutionNodeBridge, auth: HubAuthParams,
  hubId: string, accountId: string, deviceId: string, grants: LocalGrant[], active: () => boolean,
  mode:
    | { publish: true; workspaceId?: string }
    | { publish: false; directory: readonly HubBotDirectoryItem[]; syncMetadata?: boolean }) {
  const { nodeId, routes } = await localRoutes(hubId, accountId, deviceId, grants)
  const current = await bridge.getStatus()
  const same = current.nodeId === nodeId && current.hubId === hubId && current.accountId === accountId
  const config = { hubId, accountId, nodeId, displayName: 'BotArk Desktop' }
  const check = () => { if (!active()) throw new Error('Scope changed') }
  check()
  let entries: readonly HubBotDirectoryItem[]
  if (mode.publish) {
    const visibilityScope = mode.workspaceId ? 'shared_workspace' : 'owner_only'
    const result = await registerLocalBots(auth, routes.map(({ grant, botId }) => ({
      botId,
      displayName: grant.displayName,
      providerId: grant.providerId,
      executionNodeId: nodeId,
      locality: 'desktop_local_node',
      visibilityScope,
      workspaceId: mode.workspaceId,
      connectorState: grant.connectorState,
      enabled: true,
      acceptsDelegation: supportsLocalAutoCollabRelay(grant.providerId),
      capabilities: platformCapabilities(grant.providerId)
    })))
    entries = result.bots
    if (result.failedCount || !routes.every(r => entries.some(b => b.routeKey === r.routeKey &&
        b.executionNodeId === nodeId && b.locality === 'desktop_local_node' && b.visibilityScope === visibilityScope &&
        (b.workspaceId ?? undefined) === mode.workspaceId))) throw new Error('Registration mismatch')
  } else {
    if (same && current.offlineReason === 'user_offline') return
    entries = mode.directory.filter(b => b.enabled && b.locality === 'desktop_local_node' &&
      b.route.accountId === accountId && b.executionNodeId === nodeId)
  }

  // Reconciliation can only update state/metadata on existing routes. Never recreate revoked entries
  // and NEVER run startup diff-based batch deletion (`RHEA-768 P1-3`).
  const catalog = new Set(mode.publish && same ? current.catalogBotKeys ?? current.exposedBotKeys : [])
  const exposed = new Set(mode.publish && same ? current.exposedBotKeys : [])
  const directDm = new Set(mode.publish && same ? (current.directDmBotKeys ?? []) : [])
  const mainSession = new Set(mode.publish && same ? (current.mainSessionDirectDmBotKeys ?? []) : [])
  const localBindings: LocalExecutionBinding[] = []
  let changed = false

  // Risk ① & ③: Reconcile local main-session grants against authoritative Hub directory snapshot
  // and current local bindings BEFORE computing `mainSessionDirectDmBotKeys`.
  const allCandidateBindings: LocalExecutionBinding[] = routes
    .filter(({ routeKey }) => entries.some((b) => b.routeKey === routeKey))
    .map(({ routeKey, grant }) => ({
      routeKey,
      localAccountId: grant.localAccountId,
      ...(grant.selectedAgentId ? { selectedAgentId: grant.selectedAgentId } : {})
    }))

  let confirmedMainSet = new Set<string>()
  // RHEA-942 P1: Never reconcile local main-session grants against the partial subset returned by
  // batch registration (`mode.publish === true`); read existing confirmed grants from disk instead
  // and let the next full-directory reconcile (`mode.publish === false`) perform authoritative sync.
  if (!mode.publish && bridge.reconcileMainSessionGrants) {
    const reconcileRes = await bridge.reconcileMainSessionGrants({
      hubId,
      accountId,
      hubBots: entries,
      localBindings: allCandidateBindings
    })
    confirmedMainSet = new Set(reconcileRes.confirmedRouteKeys)
    // Risk ③ & RHEA-940 P2-3: Retry persisted pending Hub revocations (from agent rebind/delete
    // or offline local-first revoke). Clear ONLY the ones that succeed on Hub; keep failed ones
    // persisted so the next reconcile retries automatically and surface warning without swallowing.
    const clearedHubRevokes: string[] = []
    for (const staleRouteKey of reconcileRes.needsHubRevokeRouteKeys) {
      check()
      try {
        await patchLocalBot(auth, staleRouteKey, { mainSessionDirectDmAuthorized: false })
        clearedHubRevokes.push(staleRouteKey)
        changed = true
      } catch (err) {
        console.warn('[localNodeAccess] pending Hub main-session revoke failed; will retry on next reconcile', {
          routeKey: staleRouteKey,
          message: err instanceof Error ? err.message : String(err)
        })
      }
    }
    if (clearedHubRevokes.length > 0) {
      await bridge.reconcileMainSessionGrants({
        hubId,
        accountId,
        hubBots: entries.map((b) =>
          clearedHubRevokes.includes(b.routeKey)
            ? { ...b, mainSessionDirectDmAuthorized: false }
            : b
        ),
        localBindings: allCandidateBindings,
        clearedHubRevokeRouteKeys: clearedHubRevokes
      })
    }
    if (reconcileRes.revokedRouteKeys.length > 0) {
      changed = true
    }
  } else if (bridge.listMainSessionGrants) {
    const grantsOnDisk = await bridge.listMainSessionGrants({ hubId, accountId })
    for (const g of grantsOnDisk) {
      if (g.status === 'confirmed') confirmedMainSet.add(g.routeKey)
    }
  }

  for (const { routeKey, grant } of routes) {
    const bot = entries.find(b => b.routeKey === routeKey)
    if (!bot) continue
    catalog.add(routeKey)
    if (!mode.publish) {
      const patch: Parameters<typeof patchLocalBot>[2] = {}
      if (bot.connectorState !== grant.connectorState) {
        patch.connectorState = grant.connectorState
      }
      // Older desktops registered every Bot as just "text". Tags anyone chose are left alone.
      if (bot.capabilities?.length === 1 && (bot.capabilities[0] as string) === 'text') {
        patch.capabilities = platformCapabilities(grant.providerId)
      }
      if (mode.syncMetadata) {
        if (grant.displayName && bot.displayName !== grant.displayName) {
          patch.displayName = grant.displayName
        }
      }
      if (Object.keys(patch).length > 0) {
        if (typeof bot.configVersion === 'number') {
          patch.expectedConfigVersion = bot.configVersion
        }
        check()
        try {
          await patchLocalBot(auth, routeKey, patch)
        } catch (error) {
          const isVersionConflict =
            Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'CONFIG_VERSION_CONFLICT') ||
            Boolean(error && typeof error === 'object' && 'status' in error && (error as { status?: unknown }).status === 409)
          if (isVersionConflict) {
            changed = true
            continue
          }
          if (
            same &&
            (current.exposedBotKeys.includes(routeKey) ||
              current.directDmBotKeys?.includes(routeKey) ||
              current.mainSessionDirectDmBotKeys?.includes(routeKey)) &&
            grant.connectorState !== 'ready' &&
            active()
          ) {
            await pruneLocalNode(bridge, hubId, accountId, key => key === routeKey)
          }
          throw error
        }
        changed = true
      }
    }
    exposed.delete(routeKey)
    directDm.delete(routeKey)
    mainSession.delete(routeKey)
    const allowAutoCollab =
      supportsLocalAutoCollabRelay(grant.providerId) &&
      grant.connectorState === 'ready' &&
      bot.executionCapability === 'remote_isolated_relay' &&
      bot.acceptsDelegation !== false
    const allowDirectDm =
      supportsLocalIsolatedFreshSession(grant.providerId) &&
      grant.connectorState === 'ready' &&
      (bot.directDmCapability === 'remote_isolated_relay' ||
        (supportsLocalAutoCollabRelay(grant.providerId) && bot.executionCapability === 'remote_isolated_relay'))
    const allowMainSession =
      requiresMainSessionForDirectDm(grant.providerId) &&
      grant.connectorState === 'ready' &&
      Boolean(grant.selectedAgentId?.trim()) &&
      bot.visibilityScope === 'owner_only' &&
      bot.mainSessionDirectDmAuthorized === true &&
      confirmedMainSet.has(routeKey)
    if (allowAutoCollab) exposed.add(routeKey)
    if (allowDirectDm) directDm.add(routeKey)
    if (allowMainSession) mainSession.add(routeKey)
    if (allowAutoCollab || allowDirectDm || allowMainSession || requiresMainSessionForDirectDm(grant.providerId)) {
      localBindings.push({
        routeKey,
        localAccountId: grant.localAccountId,
        ...(grant.selectedAgentId ? { selectedAgentId: grant.selectedAgentId } : {})
      })
    }
  }
  if (!catalog.size && (!same || !current.enabled)) return
  const matches = (keys: readonly string[], set: Set<string>) => keys.length === set.size && keys.every(k => set.has(k))
  if (!mode.publish && !changed && same && current.status === 'online' &&
      matches(current.catalogBotKeys ?? [], catalog) &&
      matches(current.exposedBotKeys, exposed) &&
      matches(current.directDmBotKeys ?? [], directDm) &&
      matches(current.mainSessionDirectDmBotKeys ?? [], mainSession)) return
  check()
  const result = await bridge.configure({
    ...config,
    catalogBotKeys: [...catalog],
    exposedBotKeys: [...exposed],
    directDmBotKeys: [...directDm],
    mainSessionDirectDmBotKeys: [...mainSession],
    localBindings,
    enabled: catalog.size > 0
  })
  if (catalog.size && (result.status !== 'online' || ((exposed.size || directDm.size || mainSession.size) && !result.relayActive))) {
    throw new Error('Node offline')
  }
  return true
}

/** Explicit single-entry tombstone on user delete / sub-account switch (`RHEA-768 P1-3`). */
export async function tombstoneLocalRoute(
  bridge: DesktopExecutionNodeBridge,
  auth: HubAuthParams,
  hubId: string,
  accountId: string,
  routeKey: string
) {
  const node = await bridge.getStatus()
  if (node.hubId !== hubId || node.accountId !== accountId || !node.nodeId) {
    throw new Error('Execution node identity unavailable for tombstone')
  }
  await tombstoneLocalBot(auth, routeKey, node.nodeId)
  await pruneLocalNode(bridge, hubId, accountId, (k) => k === routeKey)
}

export async function pruneLocalNode(bridge: DesktopExecutionNodeBridge, hubId: string, accountId: string, remove: (key: string) => boolean) {
  const node = await bridge.getStatus()
  if (node.hubId !== hubId || node.accountId !== accountId) return
  const catalog = node.catalogBotKeys ?? node.exposedBotKeys
  const catalogBotKeys = catalog.filter(k => !remove(k))
  if (catalogBotKeys.length === catalog.length) return
  await bridge.configure({
    hubId,
    accountId,
    catalogBotKeys,
    exposedBotKeys: node.exposedBotKeys.filter(k => !remove(k)),
    directDmBotKeys: (node.directDmBotKeys ?? []).filter(k => !remove(k)),
    mainSessionDirectDmBotKeys: (node.mainSessionDirectDmBotKeys ?? []).filter(k => !remove(k)),
    enabled: node.status === 'online' && catalogBotKeys.length > 0
  })
}
