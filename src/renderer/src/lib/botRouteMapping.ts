import type { BotRouteTuple, HubBotDirectoryItem, HubExecutionNodeStatus, HubPlatformId } from '@shared/hub/types'
import {
  directoryNode,
  freshNode,
  localDirectDmRelayReady,
  localRelayReady,
  requiresMainSessionForDirectDm,
  supportsLocalAutoCollabRelay,
  supportsLocalDirectDmRelay,
  supportsLocalIsolatedFreshSession
} from '@shared/hub/botAvailability'
import type { Bot, BotAccount } from '@/types'
import { localGrant, localRoutes, type LocalGrant } from '@/services/localNodeAccess'

export interface LocalRouteMappingResult {
  readonly nodeId: string
  readonly localBotIdToRouteKey: ReadonlyMap<string, string>
  readonly routeKeyToLocalBotId: ReadonlyMap<string, string>
  readonly routeKeyToGrant: ReadonlyMap<string, LocalGrant>
}

const cachedLocalRouteMappingsByScope = new Map<string, ReadonlyMap<string, string>>()

export function rememberLocalRouteMapping(
  scopeKey: string,
  localBotIdToRouteKey: ReadonlyMap<string, string>
): void {
  if (!scopeKey) return
  cachedLocalRouteMappingsByScope.set(scopeKey, new Map(localBotIdToRouteKey))
}

export function getCachedRouteKeyForLocalBot(scopeKey: string | null | undefined, localBotId: string): string | undefined {
  if (!scopeKey) return undefined
  return cachedLocalRouteMappingsByScope.get(scopeKey)?.get(localBotId)
}

export function isLocalBotMainSessionAuthorized(
  localBotId: string,
  scope?: { readonly hubId: string; readonly accountId: string; readonly bots: readonly HubBotDirectoryItem[] } | null,
  explicitRouteKey?: string | null
): boolean {
  if (!scope) return false
  const scopeKey = `${scope.hubId}::${scope.accountId}`
  const routeKey = explicitRouteKey ?? getCachedRouteKeyForLocalBot(scopeKey, localBotId)
  if (!routeKey) return false
  const matched = scope.bots.find(
    (b) =>
      b.routeKey === routeKey &&
      b.enabled &&
      b.route.accountId === scope.accountId &&
      b.locality === 'desktop_local_node'
  )
  return Boolean(matched?.mainSessionDirectDmAuthorized && matched.visibilityScope === 'owner_only')
}

/**
 * Deterministic `localBotId ↔ routeKey` mapping (`RHEA-768 P0-4`).
 * Single source of truth shared across Sidebar, Settings, and `App.tsx`.
 * NEVER falls back to matching by `displayName`.
 */
export async function buildLocalRouteMapping(
  hubId: string,
  accountId: string,
  deviceId: string,
  bots: readonly Bot[],
  accounts: Readonly<Record<string, BotAccount>>
): Promise<LocalRouteMappingResult> {
  const grants = bots.map((b) => localGrant(b, accounts[b.activeAccountId]))
  const { nodeId, routes } = await localRoutes(hubId, accountId, deviceId, grants)
  const localBotIdToRouteKey = new Map<string, string>()
  const routeKeyToLocalBotId = new Map<string, string>()
  const routeKeyToGrant = new Map<string, LocalGrant>()
  for (const entry of routes) {
    localBotIdToRouteKey.set(entry.grant.botId, entry.routeKey)
    routeKeyToLocalBotId.set(entry.routeKey, entry.grant.botId)
    routeKeyToGrant.set(entry.routeKey, entry.grant)
  }
  rememberLocalRouteMapping(`${hubId}::${accountId}`, localBotIdToRouteKey)
  return { nodeId, localBotIdToRouteKey, routeKeyToLocalBotId, routeKeyToGrant }
}

/**
 * Resolves the local `Bot` corresponding to a Hub route key using ONLY the deterministic
 * `routeKeyToLocalBotId` map (never by `displayName` or mismatched `desktop-<32hex>` IDs).
 */
export function resolveLocalBotForHubRoute(
  routeKey: string | undefined,
  bots: readonly Bot[],
  routeKeyToLocalBotId: ReadonlyMap<string, string>
): Bot | undefined {
  if (!routeKey) return undefined
  const localBotId = routeKeyToLocalBotId.get(routeKey)
  if (!localBotId) return undefined
  return bots.find((b) => b.id === localBotId)
}

/**
 * Single-source-of-truth canonical DM routing predicate (`RHEA-788`):
 * When the Hub is connected and a desktop local Bot is already registered & enabled in the
 * current account's Hub directory on a platform that supports isolated direct DM relay
 * (`grok`, `meta-muse`, `gemini-web`), Mac clicks and startup/reconnect restore MUST route
 * directly to the canonical Hub DM (`POST /api/hub/v1/conversations/direct`) rather than
 * forking into legacy local provider sessions (`legacyLocalMessages`).
 *
 * Unsupported platforms (e.g. `dot` Calpico) and unsynced local bots return `null` so they
 * remain honestly on local chat without bypassing platform boundaries or uploading history.
 */
export function resolveCanonicalLocalDmTarget(input: {
  readonly mappedRouteKey?: string | null
  readonly hubAccountId?: string | null
  readonly hubBots?: readonly HubBotDirectoryItem[] | null
  readonly hubConnected: boolean
}): HubBotDirectoryItem | null {
  if (!input.hubConnected || !input.mappedRouteKey || !input.hubAccountId || !input.hubBots?.length) {
    return null
  }
  const matched = input.hubBots.find(
    (b) =>
      b.routeKey === input.mappedRouteKey &&
      b.enabled &&
      b.route.accountId === input.hubAccountId
  )
  if (!matched) return null
  if (requiresMainSessionForDirectDm(matched.providerId)) {
    // Scheme B (`RHEA-918 §1.3`): Unauthorized Grok bots default to local chat (no forced failing Hub DM).
    return matched.mainSessionDirectDmAuthorized === true && matched.visibilityScope === 'owner_only'
      ? matched
      : null
  }
  if (!supportsLocalIsolatedFreshSession(matched.providerId)) return null
  return matched
}

export interface CanonicalDmNavigationOutcomeInput {
  readonly ok: boolean
  readonly mounted: boolean
  readonly isLatestRequest: boolean
  readonly expectedScopeKey: string | null
  readonly currentScopeKey: string | null
  readonly expectedLocalBotId?: string | null
  readonly currentLocalBotId?: string | null
  readonly initialHubConvId: string | null
  readonly currentHubConvId: string | null
  readonly hasOtherInFlightOpen: boolean
  readonly overlayActive: boolean
}

/**
 * Decides whether an asynchronous `openDirectDm` completion should apply a surface transition
 * (`'hub-conversation'` on success, `'bot'` fallback on failure) or be ignored as stale because
 * the user already navigated to another bot, Hub conversation, overlay, or scope.
 */
export function resolveCanonicalDmNavigationOutcome(
  input: CanonicalDmNavigationOutcomeInput
): 'hub-conversation' | 'bot' | 'ignore' {
  if (!input.mounted || !input.isLatestRequest) return 'ignore'
  if (!input.expectedScopeKey || input.currentScopeKey !== input.expectedScopeKey) return 'ignore'
  if (input.overlayActive) return 'ignore'
  if (
    input.expectedLocalBotId !== undefined &&
    input.currentLocalBotId !== input.expectedLocalBotId
  ) {
    return 'ignore'
  }
  if (input.ok) {
    return input.hasOtherInFlightOpen ? 'ignore' : 'hub-conversation'
  }
  // Failure fallback: never kick the user out of a different Hub conversation or an active newer openDirectDm.
  if (input.hasOtherInFlightOpen) return 'ignore'
  if (input.currentHubConvId !== input.initialHubConvId) return 'ignore'
  return 'bot'
}

export function normalizeBotNameForDisambiguation(name: string): string {
  return name.trim().toLowerCase()
}

/**
 * Computes duplicate normalized display names in a list.
 * Short account aliases are rendered ONLY when `duplicateNames.has(normalize(name))` (`RHEA-768 P1-5`).
 */
export function findDuplicateBotDisplayNames(names: readonly string[]): ReadonlySet<string> {
  const counts = new Map<string, number>()
  for (const name of names) {
    const key = normalizeBotNameForDisambiguation(name)
    if (!key) continue
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const dups = new Set<string>()
  for (const [key, count] of counts) {
    if (count > 1) dups.add(key)
  }
  return dups
}

export interface UnifiedBotSearchTarget {
  readonly displayName: string
  readonly shortAlias?: string
  readonly providerLabel?: string
}

/**
 * Unified search predicate across all 6 entry points (`RHEA-768 P1-5`):
 * matches strictly on `displayName + shortAlias + providerLabel` (never raw `directoryLabel`).
 */
export function matchesUnifiedBotSearch(target: UnifiedBotSearchTarget, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return true
  const hay = [target.displayName, target.shortAlias ?? '', target.providerLabel ?? '']
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  return hay.includes(q)
}

export type BotRowPurpose = 'direct_dm' | 'group_or_collab' | 'directory'

export interface BotAvailabilitySummary {
  readonly selectable: boolean
  /** `true` when healthy & normal — NO colored badge should be shown (`unslop-ui` #6). */
  readonly isHealthyNormal: boolean
  /** Single honest concise reason shown ONLY when unavailable or abnormal. */
  readonly shortReason?: string
  /** Severity tone for exception badge ONLY (`warning` | `error` | `muted`). */
  readonly exceptionTone?: 'warning' | 'error' | 'muted'
  readonly canDirectDm: boolean
  readonly canAutoCollab: boolean
}

export function summarizeHubBotAvailability(
  bot: HubBotDirectoryItem,
  nodes: readonly HubExecutionNodeStatus[],
  connected: boolean,
  purpose: BotRowPurpose = 'direct_dm',
  now = Date.now()
): BotAvailabilitySummary {
  if (!bot.enabled) {
    return {
      selectable: false,
      isHealthyNormal: false,
      shortReason: '已撤回',
      exceptionTone: 'error',
      canDirectDm: false,
      canAutoCollab: false
    }
  }

  const isCloud = bot.locality === 'cloud_bot'
  if (isCloud) {
    const cloudAvailable = bot.onlineStatus === 'online' && bot.availability?.isAvailable !== false
    if (!connected) {
      return {
        selectable: false,
        isHealthyNormal: false,
        shortReason: '等待连接',
        exceptionTone: 'warning',
        canDirectDm: false,
        canAutoCollab: false
      }
    }
    if (!cloudAvailable) {
      return {
        selectable: false,
        isHealthyNormal: false,
        shortReason: bot.onlineStatus === 'error' ? '连接异常' : '未连接',
        exceptionTone: bot.onlineStatus === 'error' ? 'error' : 'muted',
        canDirectDm: false,
        canAutoCollab: false
      }
    }
    const lacksIso =
      bot.availability?.closedPlatformCollabCapability?.targetSupport?.isolatedSessionMode === 'none'
    const canCollab = !lacksIso && bot.acceptsDelegation !== false
    if (purpose === 'group_or_collab' && !canCollab) {
      return {
        selectable: false,
        isHealthyNormal: false,
        shortReason: '暂不支持协作',
        exceptionTone: 'muted',
        canDirectDm: true,
        canAutoCollab: false
      }
    }
    return {
      selectable: true,
      isHealthyNormal: true,
      canDirectDm: true,
      canAutoCollab: canCollab
    }
  }

  // Desktop local node bot
  const canDirectDm = connected && localDirectDmRelayReady(bot, nodes, now)
  const canAutoCollab = connected && localRelayReady(bot, nodes, now)
  const node = directoryNode(bot, nodes)
  const nodeFresh = freshNode(node, now)

  if (!connected) {
    return {
      selectable: false,
      isHealthyNormal: false,
      shortReason: '等待连接',
      exceptionTone: 'warning',
      canDirectDm: false,
      canAutoCollab: false
    }
  }

  if (bot.connectorState === 'auth_expired') {
    return {
      selectable: false,
      isHealthyNormal: false,
      shortReason: '授权过期',
      exceptionTone: 'error',
      canDirectDm: false,
      canAutoCollab: false
    }
  }
  if (bot.connectorState === 'login_required') {
    return {
      selectable: false,
      isHealthyNormal: false,
      shortReason: '需重新登录',
      exceptionTone: 'warning',
      canDirectDm: false,
      canAutoCollab: false
    }
  }
  if (bot.connectorState === 'error') {
    return {
      selectable: false,
      isHealthyNormal: false,
      shortReason: '连接异常',
      exceptionTone: 'error',
      canDirectDm: false,
      canAutoCollab: false
    }
  }

  if (purpose === 'group_or_collab') {
    if (!supportsLocalAutoCollabRelay(bot.providerId) || bot.executionCapability !== 'remote_isolated_relay') {
      return {
        selectable: false,
        isHealthyNormal: false,
        shortReason: '暂不支持协作',
        exceptionTone: 'muted',
        canDirectDm,
        canAutoCollab: false
      }
    }
    if (bot.acceptsDelegation === false) {
      return {
        selectable: false,
        isHealthyNormal: false,
        shortReason: canDirectDm ? '仅支持本人直聊' : '未开启自动协作',
        exceptionTone: 'muted',
        canDirectDm,
        canAutoCollab: false
      }
    }
    if (!nodeFresh) {
      return {
        selectable: false,
        isHealthyNormal: false,
        shortReason: '节点离线',
        exceptionTone: 'warning',
        canDirectDm: false,
        canAutoCollab: false
      }
    }
    if (!canAutoCollab) {
      return {
        selectable: false,
        isHealthyNormal: false,
        shortReason: '未授权',
        exceptionTone: 'muted',
        canDirectDm,
        canAutoCollab: false
      }
    }
    return { selectable: true, isHealthyNormal: true, canDirectDm, canAutoCollab: true }
  }

  // Direct DM / directory mode
  if (requiresMainSessionForDirectDm(bot.providerId)) {
    if (bot.mainSessionDirectDmAuthorized !== true || bot.visibilityScope !== 'owner_only') {
      return {
        selectable: purpose === 'directory',
        isHealthyNormal: false,
        shortReason: '未开启主会话跨端直聊',
        exceptionTone: 'muted',
        canDirectDm: false,
        canAutoCollab: false
      }
    }
    if (!nodeFresh) {
      return {
        selectable: true,
        isHealthyNormal: false,
        shortReason: '节点离线',
        exceptionTone: 'warning',
        canDirectDm: false,
        canAutoCollab: false
      }
    }
    if (!canDirectDm) {
      return {
        selectable: purpose === 'directory',
        isHealthyNormal: false,
        shortReason: '未授权',
        exceptionTone: 'muted',
        canDirectDm: false,
        canAutoCollab: false
      }
    }
    return {
      selectable: true,
      isHealthyNormal: true,
      canDirectDm: true,
      canAutoCollab: false
    }
  }

  const directSupported =
    supportsLocalDirectDmRelay(bot.providerId) &&
    (bot.directDmCapability === 'remote_isolated_relay' ||
      (bot.providerId === 'gemini-web' && bot.executionCapability === 'remote_isolated_relay'))

  if (!directSupported) {
    return {
      selectable: purpose === 'directory',
      isHealthyNormal: false,
      shortReason: '仅本机/官网',
      exceptionTone: 'muted',
      canDirectDm: false,
      canAutoCollab: false
    }
  }
  if (!nodeFresh) {
    return {
      selectable: true,
      isHealthyNormal: false,
      shortReason: '节点离线',
      exceptionTone: 'warning',
      canDirectDm: false,
      canAutoCollab: false
    }
  }
  if (!canDirectDm) {
    return {
      selectable: purpose === 'directory',
      isHealthyNormal: false,
      shortReason: '未授权',
      exceptionTone: 'muted',
      canDirectDm: false,
      canAutoCollab: false
    }
  }
  return {
    selectable: true,
    isHealthyNormal: true,
    canDirectDm: true,
    canAutoCollab
  }
}

export function isBotRouteEqual(a?: BotRouteTuple | null, b?: BotRouteTuple | null): boolean {
  if (!a || !b) return false
  return (
    a.hubId === b.hubId &&
    a.providerId === b.providerId &&
    a.accountId === b.accountId &&
    a.botId === b.botId
  )
}

export function providerDisplayLabel(providerId: HubPlatformId | string): string {
  switch (providerId) {
    case 'meta-muse':
      return 'Meta Muse'
    case 'grok':
      return 'Grok Bot'
    case 'gemini-web':
      return 'Gemini Web'
    case 'gemini':
      return 'Gemini'
    case 'dot':
      return 'ChatGPT Dot'
    case 'qwen':
      return 'Qwen'
    case 'doubao':
      return 'Doubao'
    case 'hermes':
      return 'Hermes'
    case 'hark':
      return 'Hark Pro'
    case 'antigravity':
      return 'Antigravity'
    case 'cue':
      return 'Cue'
    case 'ds-bot':
      return 'DS Bot'
    case 'orca':
      return 'Orca'
    case 'today':
      return 'Today'
    default:
      return providerId
  }
}
