import type { PlatformId } from '@adapters/types'
import { directoryNode, freshNode } from '@shared/hub/botAvailability'
import { resolveLocalAccountStatus } from '@shared/hub/localAccountStatus'
import type { HubBotDirectoryItem, HubExecutionNodeStatus } from '@shared/hub/types'
import type { HubConversationPreview } from '@/services/hubClient'
import type { Bot, BotAccount } from '@/types'

/** One Bot as the user sees it: a local Bot, a Hub directory Bot, or both merged by route key. */
export interface WorkspaceBotEntry {
  readonly key: string
  readonly platformId: PlatformId
  readonly localBot?: Bot
  readonly localAccount?: BotAccount
  readonly hubBot?: HubBotDirectoryItem
}

export interface WorkspaceHubDirectory {
  readonly accountId: string
  readonly bots: readonly HubBotDirectoryItem[]
}

/**
 * Which Bots the user has. The overview, the settings badge and the Bot Connections list all use it.
 *
 * Merges ONLY by the deterministic `localBotId -> routeKey` mapping, never by display name, and
 * leaves out disabled Bots and Bots other accounts shared with this one.
 */
export function mergeWorkspaceBots(input: {
  readonly bots: readonly Bot[]
  readonly accounts: Readonly<Record<string, BotAccount>>
  readonly hub: WorkspaceHubDirectory | null
  readonly localToRouteKey: ReadonlyMap<string, string>
}): WorkspaceBotEntry[] {
  const { bots, accounts, hub, localToRouteKey } = input
  const entries: WorkspaceBotEntry[] = []
  const claimedRouteKeys = new Set<string>()
  const hubByRouteKey = new Map((hub?.bots ?? []).map((b) => [b.routeKey, b]))

  for (const bot of bots) {
    const routeKey = localToRouteKey.get(bot.id)
    const hubBot = routeKey ? hubByRouteKey.get(routeKey) : undefined
    if (hubBot) claimedRouteKeys.add(hubBot.routeKey)
    entries.push({
      key: hubBot?.routeKey ?? `local:${bot.id}`,
      platformId: bot.platformId,
      localBot: bot,
      localAccount: accounts[bot.activeAccountId],
      hubBot
    })
  }

  for (const hubBot of hub?.bots ?? []) {
    if (!hubBot.enabled || hubBot.route.accountId !== hub?.accountId) continue
    if (claimedRouteKeys.has(hubBot.routeKey)) continue
    entries.push({ key: hubBot.routeKey, platformId: hubBot.providerId as PlatformId, hubBot })
  }
  return entries
}

/**
 * "Connected" means the Bot's account is ready where it runs. It does NOT mean the Bot can be
 * messaged remotely: platforms such as Dot are connected without supporting remote direct chat.
 *
 * Bots known to the Hub are judged from Hub data on every device, so Mac and Web agree.
 */
export function isWorkspaceBotConnected(
  entry: WorkspaceBotEntry,
  nodes: readonly HubExecutionNodeStatus[],
  now: number
): boolean {
  const { hubBot, localAccount } = entry
  if (!hubBot) return localAccount ? resolveLocalAccountStatus(localAccount).isReady : false
  if (!hubBot.enabled) return false
  if (hubBot.locality === 'cloud_bot') {
    return (
      (hubBot.onlineStatus === 'online' || hubBot.onlineStatus === 'busy') &&
      hubBot.availability?.isAvailable !== false
    )
  }
  return hubBot.connectorState === 'ready' && freshNode(directoryNode(hubBot, nodes), now)
}

export interface WorkspaceCount {
  readonly connected: number
  readonly total: number
}

export interface WorkspaceBotCounts extends WorkspaceCount {
  /** Local Bots with no matching Hub entry. */
  readonly localOnly: number
  readonly byPlatform: ReadonlyMap<PlatformId, WorkspaceCount>
}

export function countWorkspaceBots(
  entries: readonly WorkspaceBotEntry[],
  nodes: readonly HubExecutionNodeStatus[],
  now: number
): WorkspaceBotCounts {
  const byPlatform = new Map<PlatformId, WorkspaceCount>()
  let connected = 0
  let localOnly = 0
  for (const entry of entries) {
    const isConnected = isWorkspaceBotConnected(entry, nodes, now)
    if (isConnected) connected += 1
    if (!entry.hubBot) localOnly += 1
    const prev = byPlatform.get(entry.platformId) ?? { connected: 0, total: 0 }
    byPlatform.set(entry.platformId, {
      connected: prev.connected + (isConnected ? 1 : 0),
      total: prev.total + 1
    })
  }
  return { connected, total: entries.length, localOnly, byPlatform }
}

/** User-visible Hub group chats; internal collaboration threads are not counted. */
export function countHubGroups(previews: readonly HubConversationPreview[]): number {
  return previews.filter((p) => p.kind === 'group' && (p.surface ?? 'inbox') === 'inbox').length
}

/**
 * Where the overview numbers come from:
 * - `loading`: not known yet, show a placeholder rather than 0
 * - `live`: Hub connected
 * - `syncing`: Hub connected and a refresh is running, still showing the last synced numbers
 * - `stale`: Hub disconnected, showing the last synced numbers
 * - `local`: this computer only
 * - `signed-out`: browser without a server session, so there is nothing to count
 */
export type WorkspaceOverviewSource = 'loading' | 'live' | 'syncing' | 'stale' | 'local' | 'signed-out'

export function resolveOverviewSource(input: {
  readonly isWeb: boolean
  readonly hasHubSession: boolean
  readonly hubConnected: boolean
  readonly hubSyncing: boolean
  readonly wsStatus: 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'revoked'
  readonly lastSyncedAtMs: number | null
  readonly routeMappingReady: boolean
}): WorkspaceOverviewSource {
  if (!input.hasHubSession) return input.isWeb ? 'signed-out' : 'local'
  if (input.lastSyncedAtMs === null) {
    // First sync pending. A desktop whose server is unreachable still knows its own Bots.
    const firstSyncPending = input.wsStatus === 'connecting' || input.wsStatus === 'connected'
    return input.isWeb || firstSyncPending ? 'loading' : 'local'
  }
  // Counting before the mapping resolves would count every synced local Bot twice.
  if (!input.routeMappingReady) return 'loading'
  if (!input.hubConnected) return 'stale'
  return input.hubSyncing ? 'syncing' : 'live'
}
