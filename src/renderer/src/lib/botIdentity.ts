import type { PlatformId } from '@adapters/types'
import {
  formatBotRouteKey,
  type AccountCollaborationMode,
  type BotRouteTuple,
  type HubPlatformId
} from '@shared/hub/types'
import { platformDisplayName } from '@/lib/conversationExport'
import {
  DEFAULT_ACCOUNT_IDENTITY_META,
  DEFAULT_LOCAL_HUB_ID,
  type AccountIdentityMeta
} from '@/store/accountIdentityStore'
import type { Bot, BotAccount } from '@/types'

function sanitizeTupleSegment(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').trim().replace(/::/g, '-')
  return cleaned || fallback
}

export function buildBotRouteTuple(input: {
  hubId?: string
  providerId: PlatformId
  accountId?: string
  botId: string
}): BotRouteTuple {
  return {
    hubId: sanitizeTupleSegment(input.hubId, DEFAULT_LOCAL_HUB_ID),
    providerId: sanitizeTupleSegment(input.providerId, 'unknown') as HubPlatformId,
    accountId: sanitizeTupleSegment(input.accountId, 'unbound'),
    botId: sanitizeTupleSegment(input.botId, 'unknown-bot')
  }
}

export function resolveAccountAlias(
  account: Pick<BotAccount, 'id' | 'displayName' | 'handle' | 'label'> | undefined,
  meta: AccountIdentityMeta | undefined,
  fallbackAccountId?: string
): string {
  const alias = meta?.alias?.trim()
  if (alias) return alias
  const label = account?.label?.trim()
  if (label) return label
  const displayName = account?.displayName?.trim()
  if (displayName) return displayName
  const handle = account?.handle?.trim()
  if (handle) return handle
  return fallbackAccountId || account?.id || 'Unbound'
}

export function resolveAccountHubDisplay(meta: AccountIdentityMeta | undefined): {
  hubId: string
  hubLabel: string
  isNonLocalHub: boolean
} {
  const hubId = sanitizeTupleSegment(meta?.hubId, DEFAULT_LOCAL_HUB_ID)
  const isNonLocalHub = hubId !== DEFAULT_LOCAL_HUB_ID
  const hubLabel = meta?.hubLabel?.trim() || (isNonLocalHub ? hubId : 'Local')
  return { hubId, hubLabel, isNonLocalHub }
}

export interface ResolvedBotIdentity {
  readonly routeTuple: BotRouteTuple
  readonly routeKey: string
  readonly isDuplicateName: boolean
  readonly duplicateCount: number
  readonly accountAlias: string
  readonly accountHandle?: string
  readonly platformId: PlatformId
  readonly platformName: string
  readonly hubId: string
  readonly hubLabel: string
  readonly showHubBadge: boolean
  readonly collaborationMode: AccountCollaborationMode
  readonly workspaceId?: string
  /** Concise tag shown when disambiguating duplicate names (e.g. "研发主号" or "研发主号 · Hub-Alpha"). */
  readonly disambiguationBadge: string
  /** Notification-safe display name: stays plain when unique, adds alias/Hub when duplicated. */
  readonly notificationBotName: string
  /** Tooltip / accessible label with complete 4-tuple context. */
  readonly accessibleLabel: string
}

export function hasMultipleHubs(
  accounts: Record<string, BotAccount>,
  identityEntries: Record<string, AccountIdentityMeta>
): boolean {
  const hubs = new Set<string>()
  for (const accountId of Object.keys(accounts)) {
    const hubId = sanitizeTupleSegment(identityEntries[accountId]?.hubId, DEFAULT_LOCAL_HUB_ID)
    hubs.add(hubId)
    if (hubs.size > 1 || hubId !== DEFAULT_LOCAL_HUB_ID) return true
  }
  for (const meta of Object.values(identityEntries)) {
    const hubId = sanitizeTupleSegment(meta.hubId, DEFAULT_LOCAL_HUB_ID)
    hubs.add(hubId)
    if (hubs.size > 1 || hubId !== DEFAULT_LOCAL_HUB_ID) return true
  }
  return false
}

export function countBotsWithNormalizedName(allBots: readonly Bot[], botName: string): number {
  const normalized = botName.trim().toLowerCase()
  if (!normalized) return 0
  let count = 0
  for (const candidate of allBots) {
    if (candidate.name.trim().toLowerCase() === normalized) count += 1
  }
  return count
}

/**
 * Resolves canonical `(hubId, providerId, accountId, botId)` identity and
 * disambiguation metadata for any desktop surface (ChatHeader, MessageBubble,
 * Sidebar, Settings, Notifications). Never merges or matches bots by name.
 */
export function resolveBotIdentity(
  bot: Bot,
  allBots: readonly Bot[],
  accounts: Record<string, BotAccount>,
  identityEntries: Record<string, AccountIdentityMeta>,
  overrideAccountId?: string
): ResolvedBotIdentity {
  const accountId = overrideAccountId || bot.activeAccountId
  const account = accountId ? accounts[accountId] : undefined
  const meta = (accountId ? identityEntries[accountId] : undefined) ?? DEFAULT_ACCOUNT_IDENTITY_META
  const { hubId, hubLabel, isNonLocalHub } = resolveAccountHubDisplay(meta)
  const routeTuple = buildBotRouteTuple({
    hubId,
    providerId: bot.platformId,
    accountId,
    botId: bot.id
  })
  const routeKey = formatBotRouteKey(routeTuple)
  const duplicateCount = countBotsWithNormalizedName(allBots, bot.name)
  const isDuplicateName = duplicateCount > 1
  const showHubBadge = isNonLocalHub || hasMultipleHubs(accounts, identityEntries)
  const accountAlias = resolveAccountAlias(account, meta, accountId)
  const platformName = platformDisplayName(bot.platformId)
  const disambiguationBadge = showHubBadge ? `${accountAlias} · ${hubLabel}` : accountAlias
  const notificationBotName = isDuplicateName || showHubBadge
    ? `${bot.name} (${disambiguationBadge})`
    : bot.name
  const modeLabel = meta.collaborationMode === 'shared_workspace' ? 'shared_workspace' : 'isolated_account'
  const accessibleLabel = `${bot.name} · ${accountAlias} · ${platformName} · ${hubLabel} · ${modeLabel} · ${routeKey}`

  return {
    routeTuple,
    routeKey,
    isDuplicateName,
    duplicateCount,
    accountAlias,
    accountHandle: account?.handle?.trim() || undefined,
    platformId: bot.platformId,
    platformName,
    hubId,
    hubLabel,
    showHubBadge,
    collaborationMode: meta.collaborationMode,
    workspaceId: meta.workspaceId,
    disambiguationBadge,
    notificationBotName,
    accessibleLabel
  }
}

export interface ResolvedAccountOptionIdentity {
  readonly routeTuple: BotRouteTuple
  readonly routeKey: string
  readonly accountAlias: string
  readonly accountHandle?: string
  readonly platformName: string
  readonly hubId: string
  readonly hubLabel: string
  readonly showHubBadge: boolean
  readonly collaborationMode: AccountCollaborationMode
  readonly workspaceId?: string
}

export function resolveAccountOptionIdentity(
  bot: Bot,
  account: BotAccount,
  allAccounts: readonly BotAccount[],
  identityEntries: Record<string, AccountIdentityMeta>
): ResolvedAccountOptionIdentity {
  const meta = identityEntries[account.id] ?? DEFAULT_ACCOUNT_IDENTITY_META
  const { hubId, hubLabel, isNonLocalHub } = resolveAccountHubDisplay(meta)
  const routeTuple = buildBotRouteTuple({
    hubId,
    providerId: account.platformId,
    accountId: account.id,
    botId: bot.id
  })
  const routeKey = formatBotRouteKey(routeTuple)
  const distinctHubs = new Set(
    allAccounts.map((item) => sanitizeTupleSegment(identityEntries[item.id]?.hubId, DEFAULT_LOCAL_HUB_ID))
  )
  const showHubBadge = isNonLocalHub || distinctHubs.size > 1
  return {
    routeTuple,
    routeKey,
    accountAlias: resolveAccountAlias(account, meta, account.id),
    accountHandle: account.handle?.trim() || undefined,
    platformName: platformDisplayName(account.platformId),
    hubId,
    hubLabel,
    showHubBadge,
    collaborationMode: meta.collaborationMode,
    workspaceId: meta.workspaceId
  }
}
