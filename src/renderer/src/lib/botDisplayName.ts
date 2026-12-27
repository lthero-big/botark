/**
 * Canonical 4-Tuple Bot Display-Name Derivation & Live Store Projection (RHEA-677 Item 9 / RHEA-681).
 *
 * Single source of truth ensuring a Bot rename updates EVERY UI surface instantaneously
 * without requiring a page reload, while strictly preserving:
 *   1. User-customized conversation titles (`titleCustomized` or local `renamedTitles`)
 *   2. Stable historical 4-tuple identities `(hubId, providerId, accountId, botId)`
 *   3. Strict cross-account & cross-Hub isolation (same-name bots on different accounts NEVER collide)
 *   4. Backward compatibility with legacy Hub previews lacking `primaryBotRoute`
 */
import type { BotRouteTuple, HubPlatformId } from '@shared/hub/types'
import { buildBotRouteKey } from '@shared/richMessage'
import { isKnownPlatformId } from '@/lib/platformCapabilities'
import type {
  HubConversationPreview,
  HubConversationView
} from '@/services/hubClient'
import type { ActiveHubBotRun, ScopedHubData } from '@/store/hubConnectionStore'

export function resolveLiveBotDisplayName(
  scoped: ScopedHubData | null | undefined,
  route: BotRouteTuple | null | undefined,
  fallbackName: string
): string {
  if (!scoped || !route) return fallbackName
  const targetKey = buildBotRouteKey(route)
  const dirBot = scoped.bots.find((b) => buildBotRouteKey(b.route) === targetKey)
  if (dirBot?.displayName?.trim()) return dirBot.displayName.trim()
  const connector = scoped.connectors?.find(
    (c) =>
      c.providerId === route.providerId &&
      c.accountId === route.accountId &&
      c.botId === route.botId
  )
  if (connector?.alias?.trim()) return connector.alias.trim()
  return fallbackName
}

/**
 * Resolves the primary Bot 4-tuple for a DM conversation from:
 * 1. Loaded conversation participants
 * 2. Conversation / preview `primaryBotRoute`
 * 3. Legacy fallback (for older Hub servers whose preview omits `primaryBotRoute`
 *    on unopened DMs): unique match by exact current displayName within this account.
 */
export function resolveDmPrimaryBotRoute(
  scoped: ScopedHubData | null | undefined,
  preview?: HubConversationPreview | null,
  conv?: HubConversationView | null
): BotRouteTuple | null {
  const fromParticipant = conv?.participants.find((p) => p.kind === 'bot' && p.route)?.route
  if (fromParticipant) return fromParticipant
  if (conv?.primaryBotRoute) return conv.primaryBotRoute
  if (preview?.primaryBotRoute) return preview.primaryBotRoute
  if (!scoped || !preview || preview.kind !== 'dm') return null

  // Legacy Hub fallback: match uniquely against bots owned by this account when preview title equals bot displayName
  const normalizedTitle = preview.title.trim().toLowerCase()
  if (!normalizedTitle) return null
  const ownMatches = scoped.bots.filter(
    (b) =>
      b.route.accountId === scoped.accountId &&
      b.displayName.trim().toLowerCase() === normalizedTitle
  )
  if (ownMatches.length === 1) return ownMatches[0]!.route
  return null
}

export function resolveLiveConversationTitle(input: {
  readonly scoped: ScopedHubData | null | undefined
  readonly preview?: HubConversationPreview | null
  readonly conv?: HubConversationView | null
  readonly localRenamedTitle?: string | null
  readonly fallbackTitle: string
}): string {
  const { scoped, preview, conv, localRenamedTitle, fallbackTitle } = input
  // 1. Explicit user-customized title ALWAYS wins over automatic bot-name sync
  if (localRenamedTitle && localRenamedTitle.trim()) return localRenamedTitle.trim()
  const isCustomized = Boolean(conv?.titleCustomized || preview?.titleCustomized)
  const baseTitle = conv?.title ?? preview?.title ?? fallbackTitle
  if (isCustomized) return baseTitle

  const kind = conv?.kind ?? preview?.kind
  if (kind !== 'dm') return baseTitle

  const primaryRoute = resolveDmPrimaryBotRoute(scoped, preview, conv)
  if (!primaryRoute) return baseTitle
  return resolveLiveBotDisplayName(scoped, primaryRoute, baseTitle)
}

/**
 * Pure immutable projection of a Bot rename (`route -> nextDisplayName`) across
 * `connectors`, `bots`, `conversationsById`, `previews`, and `delegations` within
 * one `(hubId, accountId)` scope.
 */
export function projectBotRenameIntoScopedData(
  scoped: ScopedHubData,
  route: BotRouteTuple,
  nextDisplayName: string,
  options?: {
    readonly previousDisplayName?: string
    readonly localRenamedTitles?: Readonly<Record<string, string>>
  }
): ScopedHubData {
  const cleanName = nextDisplayName.trim()
  if (!cleanName) return scoped
  const targetKey = buildBotRouteKey(route)
  const prevNameNorm = options?.previousDisplayName?.trim().toLowerCase() ?? null

  const nextConnectors = scoped.connectors?.map((c) =>
    c.providerId === route.providerId &&
    c.accountId === route.accountId &&
    c.botId === route.botId
      ? { ...c, alias: cleanName, updatedAtMs: Date.now() }
      : c
  )

  const nextBots = scoped.bots.map((b) =>
    buildBotRouteKey(b.route) === targetKey
      ? {
          ...b,
          displayName: cleanName,
          disambiguationLabel: `${cleanName} · ${b.accountAlias} (${b.providerId})`
        }
      : b
  )

  const nextConversationsById: Record<string, HubConversationView> = {}
  const dmConvIdsForTarget = new Set<string>()
  const customizedConvIds = new Set<string>()

  for (const [convId, conv] of Object.entries(scoped.conversationsById)) {
    if (conv.titleCustomized || Boolean(options?.localRenamedTitles?.[convId])) {
      customizedConvIds.add(convId)
    }
    let changed = false
    const nextParticipants = conv.participants.map((p) => {
      if (p.kind === 'bot' && p.route && buildBotRouteKey(p.route) === targetKey) {
        if (p.displayName !== cleanName) changed = true
        return { ...p, displayName: cleanName }
      }
      return p
    })

    const dmRoute =
      conv.kind === 'dm'
        ? (conv.participants.find((p) => p.kind === 'bot' && p.route)?.route ?? conv.primaryBotRoute)
        : undefined
    const matchesDmTarget = Boolean(dmRoute && buildBotRouteKey(dmRoute) === targetKey)
    if (matchesDmTarget) dmConvIdsForTarget.add(convId)

    const shouldUpdateTitle =
      matchesDmTarget &&
      !conv.titleCustomized &&
      !options?.localRenamedTitles?.[convId] &&
      conv.title !== cleanName

    if (changed || shouldUpdateTitle) {
      nextConversationsById[convId] = {
        ...conv,
        ...(shouldUpdateTitle ? { title: cleanName, primaryBotRoute: route } : {}),
        participants: nextParticipants
      }
    } else {
      nextConversationsById[convId] = conv
    }
  }

  // Count same-account bots whose displayName matches `prevNameNorm` BEFORE projecting the rename.
  // Legacy title fallback is ONLY permitted when that count is strictly === 1, and NEVER writes
  // an unverified `primaryBotRoute` onto an unopened preview (P0-FE-2).
  const ownBotsMatchingPrevName = prevNameNorm
    ? scoped.bots.filter(
        (b) =>
          b.route.accountId === scoped.accountId &&
          b.displayName.trim().toLowerCase() === prevNameNorm
      ).length
    : 0
  const allowLegacyTitleFallback = ownBotsMatchingPrevName === 1

  const nextPreviews = scoped.previews.map((p) => {
    if (p.titleCustomized || customizedConvIds.has(p.conversationId) || options?.localRenamedTitles?.[p.conversationId]) {
      return p
    }
    if (p.kind !== 'dm') return p
    const matchesExplicitRoute = Boolean(
      p.primaryBotRoute && buildBotRouteKey(p.primaryBotRoute) === targetKey
    )
    const matchesLoadedConv = dmConvIdsForTarget.has(p.conversationId)
    if (matchesExplicitRoute || matchesLoadedConv) {
      return {
        ...p,
        title: cleanName,
        primaryBotRoute: p.primaryBotRoute ?? route
      }
    }
    // Legacy Hub compatibility: unopened DM preview without `primaryBotRoute` whose title uniquely matches old bot name.
    // Strictly update display title ONLY; NEVER fabricate or bind `primaryBotRoute` from a title match.
    const matchesLegacyTitle =
      allowLegacyTitleFallback &&
      !p.primaryBotRoute &&
      !scoped.conversationsById[p.conversationId] &&
      route.accountId === scoped.accountId &&
      Boolean(prevNameNorm && p.title.trim().toLowerCase() === prevNameNorm)

    if (matchesLegacyTitle) {
      return {
        ...p,
        title: cleanName
      }
    }
    return p
  })

  const nextDelegations = scoped.delegations.map((d) =>
    d.targetRouteKey === targetKey
      ? { ...d, targetDisplayName: cleanName }
      : d
  )

  return {
    ...scoped,
    ...(nextConnectors ? { connectors: nextConnectors } : {}),
    bots: nextBots,
    conversationsById: nextConversationsById,
    previews: nextPreviews,
    delegations: nextDelegations
  }
}

export function projectBotRenameIntoActiveRuns(
  runsByConv: Record<string, readonly ActiveHubBotRun[]>,
  route: BotRouteTuple,
  nextDisplayName: string
): Record<string, readonly ActiveHubBotRun[]> {
  const targetKey = buildBotRouteKey(route)
  const cleanName = nextDisplayName.trim()
  if (!cleanName) return runsByConv
  let anyChanged = false
  const next: Record<string, readonly ActiveHubBotRun[]> = {}
  for (const [convId, runs] of Object.entries(runsByConv)) {
    const mapped = runs.map((r) => {
      if (r.botRouteKey === targetKey && r.botDisplayName !== cleanName) {
        anyChanged = true
        return { ...r, botDisplayName: cleanName }
      }
      return r
    })
    next[convId] = mapped
  }
  return anyChanged ? next : runsByConv
}

/**
 * Field-level precision rollback of an optimistic Bot rename (P0-FE-1 / B4).
 * ONLY reverts the fields touched for `(connectorId, route)` if they still hold
 * `attemptedDisplayName`, preserving every message, preview, cursor, and active run
 * that arrived over WS while the PATCH request was in flight.
 */
export function rollbackBotRenameInScopedData(
  scoped: ScopedHubData,
  input: {
    readonly connectorId: string
    readonly route: BotRouteTuple
    readonly attemptedDisplayName: string
    readonly previousDisplayName?: string
    readonly previousConnectorAlias?: string
    readonly localRenamedTitles?: Readonly<Record<string, string>>
  }
): ScopedHubData {
  const targetKey = buildBotRouteKey(input.route)
  const attempted = input.attemptedDisplayName.trim()
  const prevName = input.previousDisplayName?.trim()
  const prevAlias = input.previousConnectorAlias?.trim() ?? prevName
  if (!prevName && !prevAlias) return scoped

  const nextConnectors = scoped.connectors?.map((c) => {
    const matchesConnector =
      c.connectorId === input.connectorId ||
      (c.providerId === input.route.providerId &&
        c.accountId === input.route.accountId &&
        c.botId === input.route.botId)
    if (matchesConnector && c.alias === attempted && prevAlias) {
      return { ...c, alias: prevAlias }
    }
    return c
  })

  const nextBots = scoped.bots.map((b) =>
    buildBotRouteKey(b.route) === targetKey && b.displayName === attempted && prevName
      ? {
          ...b,
          displayName: prevName,
          disambiguationLabel: `${prevName} · ${b.accountAlias} (${b.providerId})`
        }
      : b
  )

  const dmConvIdsForTarget = new Set<string>()
  const nextConversationsById: Record<string, HubConversationView> = {}
  for (const [convId, conv] of Object.entries(scoped.conversationsById)) {
    let changed = false
    const nextParticipants = conv.participants.map((p) => {
      if (
        p.kind === 'bot' &&
        p.route &&
        buildBotRouteKey(p.route) === targetKey &&
        p.displayName === attempted &&
        prevName
      ) {
        changed = true
        return { ...p, displayName: prevName }
      }
      return p
    })
    const dmRoute =
      conv.kind === 'dm'
        ? (conv.participants.find((p) => p.kind === 'bot' && p.route)?.route ?? conv.primaryBotRoute)
        : undefined
    const matchesDmTarget = Boolean(dmRoute && buildBotRouteKey(dmRoute) === targetKey)
    if (matchesDmTarget) dmConvIdsForTarget.add(convId)

    const shouldRevertTitle =
      matchesDmTarget &&
      !conv.titleCustomized &&
      !input.localRenamedTitles?.[convId] &&
      conv.title === attempted &&
      Boolean(prevName)

    if (changed || shouldRevertTitle) {
      nextConversationsById[convId] = {
        ...conv,
        ...(shouldRevertTitle && prevName ? { title: prevName } : {}),
        participants: nextParticipants
      }
    } else {
      nextConversationsById[convId] = conv
    }
  }

  const nextPreviews = scoped.previews.map((p) => {
    if (p.kind !== 'dm' || p.titleCustomized || input.localRenamedTitles?.[p.conversationId]) {
      return p
    }
    if (!prevName || p.title !== attempted) return p
    const matchesExplicitRoute = Boolean(
      p.primaryBotRoute && buildBotRouteKey(p.primaryBotRoute) === targetKey
    )
    const matchesLoadedConv = dmConvIdsForTarget.has(p.conversationId)
    const matchesUnopenedLegacy =
      !p.primaryBotRoute &&
      !scoped.conversationsById[p.conversationId] &&
      input.route.accountId === scoped.accountId
    if (matchesExplicitRoute || matchesLoadedConv || matchesUnopenedLegacy) {
      return { ...p, title: prevName }
    }
    return p
  })

  const nextDelegations = scoped.delegations.map((d) =>
    d.targetRouteKey === targetKey && d.targetDisplayName === attempted && prevName
      ? { ...d, targetDisplayName: prevName }
      : d
  )

  return {
    ...scoped,
    ...(nextConnectors ? { connectors: nextConnectors } : {}),
    bots: nextBots,
    conversationsById: nextConversationsById,
    previews: nextPreviews,
    delegations: nextDelegations
  }
}

export function rollbackBotRenameInActiveRuns(
  runsByConv: Record<string, readonly ActiveHubBotRun[]>,
  route: BotRouteTuple,
  attemptedDisplayName: string,
  previousDisplayName: string | undefined
): Record<string, readonly ActiveHubBotRun[]> {
  const prev = previousDisplayName?.trim()
  if (!prev) return runsByConv
  const targetKey = buildBotRouteKey(route)
  const attempted = attemptedDisplayName.trim()
  let anyChanged = false
  const next: Record<string, readonly ActiveHubBotRun[]> = {}
  for (const [convId, runs] of Object.entries(runsByConv)) {
    const mapped = runs.map((r) => {
      if (r.botRouteKey === targetKey && r.botDisplayName === attempted) {
        anyChanged = true
        return { ...r, botDisplayName: prev }
      }
      return r
    })
    next[convId] = mapped
  }
  return anyChanged ? next : runsByConv
}

/**
 * Re-projects all cached conversations, previews, and delegations against the latest
 * authoritative `bots` & `connectors` directory after a reconnect or full `syncActiveHub()`.
 */
export function reprojectScopedDataFromDirectory(scoped: ScopedHubData): ScopedHubData {
  let current = scoped
  const nameByKey = new Map<string, { route: BotRouteTuple; name: string }>()
  for (const bot of scoped.bots) {
    nameByKey.set(buildBotRouteKey(bot.route), { route: bot.route, name: bot.displayName })
  }
  for (const conn of scoped.connectors ?? []) {
    if (conn.revoked || !conn.alias?.trim() || !conn.accountId || !conn.botId) continue
    if (!isKnownPlatformId(conn.providerId)) continue
    const route: BotRouteTuple = {
      hubId: scoped.hubId,
      providerId: conn.providerId as HubPlatformId,
      accountId: conn.accountId,
      botId: conn.botId
    }
    const key = buildBotRouteKey(route)
    if (!nameByKey.has(key)) {
      nameByKey.set(key, { route, name: conn.alias.trim() })
    }
  }
  for (const { route, name } of nameByKey.values()) {
    current = projectBotRenameIntoScopedData(current, route, name)
  }
  return current
}
