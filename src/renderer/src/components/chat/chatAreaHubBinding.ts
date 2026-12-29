import { formatBotRouteKey, type BotRouteTuple, type HubPlatformId } from '@shared/hub/types'
import type { HubConversationPreview, HubConversationView } from '@/services/hubClient'
import type { ScopedHubData } from '@/store/hubConnectionStore'
import type { Bot } from '@/types'

export interface ChatAreaRouteMappingSignatureInput {
  readonly hubId: string | null | undefined
  readonly hubAccountId: string | null | undefined
  readonly hubDeviceId: string | null | undefined
  readonly botId: string | null | undefined
  readonly botPlatformId: HubPlatformId | null | undefined
  readonly botActiveAccountId: string | null | undefined
}

export interface ChatAreaHubBindingInput {
  readonly bot: Pick<Bot, 'id' | 'platformId' | 'activeAccountId'> | null | undefined
  readonly hubId: string | null | undefined
  readonly hubAccountId: string | null | undefined
  readonly hubScoped: Pick<
    ScopedHubData,
    'hubId' | 'accountId' | 'activeConversationId' | 'previews' | 'conversationsById'
  > | null | undefined
  /**
   * Deterministic Hub route key for `bot` under `(hubId, hubAccountId, deviceId)`,
   * produced by `buildLocalRouteMapping` / `localRoutes`.
   * Fail-closed: if null/empty or mismatched, no Hub conversation may be bound.
   */
  readonly mappedBotRouteKey: string | null | undefined
}

export interface ChatAreaHubBindingResult {
  readonly sourceConversationId: string | null
  readonly currentBotRouteKey: string | null
}

function isCleanRouteSegment(value: string | null | undefined): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.trim() === value &&
    !value.includes('::')
  )
}

export function buildChatAreaRouteMappingSignature(
  input: ChatAreaRouteMappingSignatureInput
): string | null {
  if (
    !isCleanRouteSegment(input.hubId) ||
    !isCleanRouteSegment(input.hubAccountId) ||
    !isCleanRouteSegment(input.hubDeviceId) ||
    !isCleanRouteSegment(input.botId) ||
    !isCleanRouteSegment(input.botPlatformId) ||
    typeof input.botActiveAccountId !== 'string'
  ) {
    return null
  }
  return JSON.stringify([
    input.hubId,
    input.hubAccountId,
    input.hubDeviceId,
    input.botId,
    input.botPlatformId,
    input.botActiveAccountId
  ])
}

function safeFormatBotRouteKey(route: BotRouteTuple | null | undefined): string | null {
  if (
    !route ||
    !isCleanRouteSegment(route.hubId) ||
    !isCleanRouteSegment(route.providerId) ||
    !isCleanRouteSegment(route.accountId) ||
    !isCleanRouteSegment(route.botId)
  ) {
    return null
  }
  try {
    return formatBotRouteKey(route)
  } catch {
    return null
  }
}

function parseMappedRouteTupleForBot(
  mappedBotRouteKey: string | null | undefined,
  expectedHubId: string,
  expectedProviderId: HubPlatformId,
  expectedAccountId: string
): BotRouteTuple | null {
  if (typeof mappedBotRouteKey !== 'string' || mappedBotRouteKey.length === 0) {
    return null
  }
  const parts = mappedBotRouteKey.split('::')
  if (parts.length !== 4) return null
  const [hubId, providerId, accountId, botId] = parts
  if (
    !isCleanRouteSegment(hubId) ||
    !isCleanRouteSegment(providerId) ||
    !isCleanRouteSegment(accountId) ||
    !isCleanRouteSegment(botId)
  ) {
    return null
  }
  if (
    hubId !== expectedHubId ||
    providerId !== expectedProviderId ||
    accountId !== expectedAccountId
  ) {
    return null
  }
  const tuple: BotRouteTuple = {
    hubId,
    providerId: expectedProviderId,
    accountId,
    botId
  }
  return safeFormatBotRouteKey(tuple) === mappedBotRouteKey ? tuple : null
}

function matchesExactRouteTuple(
  route: BotRouteTuple | null | undefined,
  expected: BotRouteTuple,
  expectedRouteKey: string
): boolean {
  if (!route) return false
  if (
    route.hubId !== expected.hubId ||
    route.providerId !== expected.providerId ||
    route.accountId !== expected.accountId ||
    route.botId !== expected.botId
  ) {
    return false
  }
  return safeFormatBotRouteKey(route) === expectedRouteKey
}

function isVerifiedDirectDmPreview(
  preview: HubConversationPreview,
  expectedRoute: BotRouteTuple,
  expectedRouteKey: string
): boolean {
  if (preview.kind !== 'dm') return false
  if (preview.surface === 'internal_collab') return false
  // Fail-closed: require explicit `primaryBotRoute` 4-tuple match; NEVER match by `title` / `displayName`.
  return matchesExactRouteTuple(preview.primaryBotRoute, expectedRoute, expectedRouteKey)
}

function isConsistentLoadedDmConversation(
  conv: HubConversationView | undefined,
  expectedAccountId: string,
  expectedRoute: BotRouteTuple,
  expectedRouteKey: string
): boolean {
  if (!conv) return true
  if (conv.kind !== 'dm') return false
  if (conv.surface === 'internal_collab') return false
  if (conv.accountId !== expectedAccountId) return false
  if (
    conv.primaryBotRoute &&
    !matchesExactRouteTuple(conv.primaryBotRoute, expectedRoute, expectedRouteKey)
  ) {
    return false
  }
  const activeBotParticipants = conv.participants.filter((p) => p.kind === 'bot' && !p.leftAtMs)
  if (activeBotParticipants.length > 1) return false
  for (const participant of activeBotParticipants) {
    if (
      participant.route &&
      !matchesExactRouteTuple(participant.route, expectedRoute, expectedRouteKey)
    ) {
      return false
    }
  }
  return true
}

/**
 * Resolves the Hub delegation source conversation ID and canonical Hub bot route key
 * for the local `ChatArea` view under strict fail-closed ownership rules:
 *
 * 1. NEVER falls back to `hubScoped.previews[0]` when `activeConversationId` is null.
 * 2. Requires `activeConversationId` to exist in `hubScoped.previews` with `kind === 'dm'`
 *    (1:1 direct DM; rejects `'group'`, `'delegation'`, and `'internal_collab'`).
 * 3. Requires `primaryBotRoute` to match the deterministic 4-tuple `(hubId, providerId,
 *    accountId, botId)` computed from `buildLocalRouteMapping` — NEVER falls back to
 *    `displayName` / `title` matching.
 * 4. Fails closed (`sourceConversationId: null`) whenever scope, route, or loaded
 *    conversation metadata is missing or inconsistent.
 */
export function resolveChatAreaHubBinding(
  input: ChatAreaHubBindingInput
): ChatAreaHubBindingResult {
  const { bot, hubId, hubAccountId, hubScoped, mappedBotRouteKey } = input
  if (!bot || !isCleanRouteSegment(hubId) || !isCleanRouteSegment(hubAccountId)) {
    return { sourceConversationId: null, currentBotRouteKey: null }
  }

  const expectedRoute = parseMappedRouteTupleForBot(
    mappedBotRouteKey,
    hubId,
    bot.platformId,
    hubAccountId
  )
  if (!expectedRoute || !mappedBotRouteKey) {
    return { sourceConversationId: null, currentBotRouteKey: null }
  }

  if (
    !hubScoped ||
    hubScoped.hubId !== hubId ||
    hubScoped.accountId !== hubAccountId ||
    !hubScoped.activeConversationId
  ) {
    return { sourceConversationId: null, currentBotRouteKey: mappedBotRouteKey }
  }

  const activePreview = hubScoped.previews.find(
    (p) => p.conversationId === hubScoped.activeConversationId
  )
  if (!activePreview || !isVerifiedDirectDmPreview(activePreview, expectedRoute, mappedBotRouteKey)) {
    return { sourceConversationId: null, currentBotRouteKey: mappedBotRouteKey }
  }

  const loadedConv = hubScoped.conversationsById?.[activePreview.conversationId]
  if (!isConsistentLoadedDmConversation(loadedConv, hubAccountId, expectedRoute, mappedBotRouteKey)) {
    return { sourceConversationId: null, currentBotRouteKey: mappedBotRouteKey }
  }

  return {
    sourceConversationId: activePreview.conversationId,
    currentBotRouteKey: mappedBotRouteKey
  }
}
