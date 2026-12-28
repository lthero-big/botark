import type { DesktopExecutionNodeBridge } from '@shared/desktopServerBridge'
import { formatBotRouteKey, type HubBotDirectoryItem, type HubPlatformId } from '@shared/hub/types'
import { resolveLocalAccountStatus } from '@shared/hub/localAccountStatus'
import type { Bot, BotAccount } from '@/types'
import { registerLocalBots, patchLocalBot, type HubAuthParams } from './hubClient'

export interface LocalGrant {
  localAccountId: string
  botId: string
  displayName: string
  providerId: HubPlatformId
  connectorState: NonNullable<HubBotDirectoryItem['connectorState']>
}

export function localGrant(bot: Bot, account?: BotAccount): LocalGrant {
  const state = account && account.platformId === bot.platformId ? resolveLocalAccountStatus(account) : undefined
  return { localAccountId: bot.activeAccountId, botId: bot.id, displayName: bot.name, providerId: bot.platformId,
    connectorState: state?.isReady ? 'ready' : state?.authExpired ? 'auth_expired' :
      state?.gatewayState === 'error' ? 'error' : state?.gatewayState === 'awaiting_auth' ? 'login_required' : 'unknown' }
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
  mode: { publish: true; workspaceId?: string } | { publish: false; directory: readonly HubBotDirectoryItem[] }) {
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
      botId, displayName: grant.displayName, providerId: grant.providerId, executionNodeId: nodeId,
      locality: 'desktop_local_node', visibilityScope, workspaceId: mode.workspaceId,
      connectorState: grant.connectorState, enabled: true, acceptsDelegation: grant.providerId === 'gemini-web',
      capabilities: ['text']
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

  // Reconciliation can only update state on existing routes. Never recreate revoked entries.
  const catalog = new Set(mode.publish && same ? current.catalogBotKeys ?? current.exposedBotKeys : [])
  const exposed = new Set(mode.publish && same ? current.exposedBotKeys : [])
  const localBindings = []
  let changed = false
  for (const { routeKey, grant } of routes) {
    const bot = entries.find(b => b.routeKey === routeKey)
    if (!bot) continue
    catalog.add(routeKey)
    if (!mode.publish && bot.connectorState !== grant.connectorState) {
      check()
      try {
        await patchLocalBot(auth, routeKey, { connectorState: grant.connectorState })
      } catch (error) {
        if (same && current.exposedBotKeys.includes(routeKey) && grant.connectorState !== 'ready' && active()) {
          await pruneLocalNode(bridge, hubId, accountId, key => key === routeKey)
        }
        throw error
      }
      changed = true
    }
    exposed.delete(routeKey)
    if (grant.providerId === 'gemini-web' && grant.connectorState === 'ready' &&
        bot.executionCapability === 'remote_isolated_relay') {
      exposed.add(routeKey)
      localBindings.push({ routeKey, localAccountId: grant.localAccountId })
    }
  }
  if (!catalog.size && (!same || !current.enabled)) return
  const matches = (keys: readonly string[], set: Set<string>) => keys.length === set.size && keys.every(k => set.has(k))
  if (!mode.publish && !changed && same && current.status === 'online' &&
      matches(current.catalogBotKeys ?? [], catalog) && matches(current.exposedBotKeys, exposed)) return
  check()
  const result = await bridge.configure({ ...config, catalogBotKeys: [...catalog], exposedBotKeys: [...exposed],
    localBindings, enabled: catalog.size > 0 })
  if (catalog.size && (result.status !== 'online' || (exposed.size && !result.relayActive))) throw new Error('Node offline')
  return true
}

export async function pruneLocalNode(bridge: DesktopExecutionNodeBridge, hubId: string, accountId: string, remove: (key: string) => boolean) {
  const node = await bridge.getStatus()
  if (node.hubId !== hubId || node.accountId !== accountId) return
  const catalog = node.catalogBotKeys ?? node.exposedBotKeys
  const catalogBotKeys = catalog.filter(k => !remove(k))
  if (catalogBotKeys.length === catalog.length) return
  await bridge.configure({ hubId, accountId, catalogBotKeys, exposedBotKeys: node.exposedBotKeys.filter(k => !remove(k)),
    enabled: node.status === 'online' && catalogBotKeys.length > 0 })
}
