import type { BotRouteTuple } from '@shared/hub/types'
import { buildBotRouteKey } from '@shared/richMessage'
import { platformDisplayName } from '@/lib/conversationExport'
import { isKnownPlatformId } from '@/lib/platformCapabilities'
import { mentionStartPattern, normalizeMentionName } from '@/rooms/model'
import type { HubParticipantView } from '@/services/hubClient'

/**
 * Pure group `@` / `＠` mention detection, fuzzy matching, disambiguation,
 * and cursor-safe insertion helpers shared by `LunaChatPane` (RHEA-677 Item 3).
 *
 * Aligns trigger pattern with `RoomView`'s `mentionStartPattern` so half-width `@`
 * and full-width `＠` behave consistently and never trigger mid-email/mid-word.
 */

const ACTIVE_MENTION_BEFORE_CURSOR_RE = new RegExp(
  `(${mentionStartPattern})([^@＠\\r\\n]*)$`,
  'u'
)

export interface ActiveMentionSpan {
  /** Start index of the `@` or `＠` trigger character in `text`. */
  readonly triggerStart: number
  /** Cursor end index (exclusive). */
  readonly cursorEnd: number
  /** Raw query text typed after `@` / `＠`. */
  readonly rawQuery: string
  /** Normalized lowercase search query. */
  readonly query: string
}

export interface GroupMentionCandidate {
  readonly participant: HubParticipantView
  readonly route: BotRouteTuple
  readonly routeKey: string
  readonly displayName: string
  readonly accountAlias: string
  readonly platformLabel: string
  readonly isDuplicateName: boolean
  /** Short disambiguation tag shown when `isDuplicateName` is true. */
  readonly disambiguationTag: string
}

export function detectActiveMentionAtCursor(
  text: string,
  cursorPos: number
): ActiveMentionSpan | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length))
  const beforeCursor = text.slice(0, safeCursor)
  const match = ACTIVE_MENTION_BEFORE_CURSOR_RE.exec(beforeCursor)
  if (!match) return null
  const rawQuery = match[2] ?? ''
  // Do not stay open after 2+ trailing spaces or excessive prose length
  if (rawQuery.length > 48 || /\s{2,}/.test(rawQuery)) return null
  const triggerChar = match[1] ?? '@'
  const triggerStart = safeCursor - rawQuery.length - triggerChar.length
  return {
    triggerStart,
    cursorEnd: safeCursor,
    rawQuery,
    query: normalizeMentionName(rawQuery)
  }
}

function isSubsequenceMatch(haystack: string, needle: string): boolean {
  if (!needle) return true
  if (haystack.includes(needle)) return true
  let hi = 0
  for (let ni = 0; ni < needle.length; ni++) {
    const ch = needle[ni]!
    const found = haystack.indexOf(ch, hi)
    if (found === -1) return false
    hi = found + 1
  }
  return true
}

function scoreCandidateMatch(candidate: GroupMentionCandidate, query: string): number {
  if (!query) return 100
  const nameNorm = normalizeMentionName(candidate.displayName)
  const aliasNorm = normalizeMentionName(candidate.accountAlias)
  const platNorm = normalizeMentionName(candidate.platformLabel)
  const providerNorm = normalizeMentionName(candidate.route.providerId)
  const accountNorm = normalizeMentionName(candidate.route.accountId)
  const botIdNorm = normalizeMentionName(candidate.route.botId)

  if (nameNorm === query) return 200
  if (nameNorm.startsWith(query)) return 160
  if (nameNorm.includes(query)) return 130
  if (aliasNorm.startsWith(query) || providerNorm.startsWith(query) || platNorm.startsWith(query)) {
    return 115
  }
  if (
    aliasNorm.includes(query) ||
    platNorm.includes(query) ||
    providerNorm.includes(query) ||
    accountNorm.includes(query) ||
    botIdNorm.includes(query)
  ) {
    return 95
  }
  const combined = `${nameNorm} ${aliasNorm} ${platNorm} ${providerNorm} ${accountNorm} ${botIdNorm}`
  if (isSubsequenceMatch(combined, query)) return 60
  return 0
}

/**
 * Builds authorized-only mention candidates from current group participants.
 * Strictly excludes muted, left, or revoked/unauthorized bots so isolated accounts
 * can NEVER leak into the candidate popover.
 */
export function buildGroupMentionCandidates(input: {
  readonly participants: readonly HubParticipantView[]
  readonly authorizedRouteKeys?: ReadonlySet<string> | null
  readonly query: string
}): GroupMentionCandidate[] {
  const activeBots = input.participants.filter((p) => {
    if (p.kind !== 'bot' || !p.route) return false
    if (p.muted || p.leftAtMs) return false
    if (input.authorizedRouteKeys && input.authorizedRouteKeys.size > 0) {
      return input.authorizedRouteKeys.has(buildBotRouteKey(p.route))
    }
    return true
  })

  const nameCounts = new Map<string, number>()
  for (const bot of activeBots) {
    const norm = normalizeMentionName(bot.displayName)
    nameCounts.set(norm, (nameCounts.get(norm) ?? 0) + 1)
  }

  const normalizedQuery = normalizeMentionName(input.query)
  const scored: Array<{ candidate: GroupMentionCandidate; score: number; index: number }> = []

  activeBots.forEach((participant, index) => {
    const route = participant.route!
    const routeKey = buildBotRouteKey(route)
    const providerId = isKnownPlatformId(route.providerId) ? route.providerId : undefined
    const platformLabel = providerId ? platformDisplayName(providerId) : route.providerId
    const accountAlias = participant.accountAlias?.trim() || route.accountId
    const isDuplicateName = (nameCounts.get(normalizeMentionName(participant.displayName)) ?? 0) > 1
    const disambiguationTag = participant.accountAlias?.trim()
      ? participant.accountAlias.trim()
      : route.accountId

    const candidate: GroupMentionCandidate = {
      participant,
      route,
      routeKey,
      displayName: participant.displayName,
      accountAlias,
      platformLabel,
      isDuplicateName,
      disambiguationTag
    }

    const score = scoreCandidateMatch(candidate, normalizedQuery)
    if (score > 0) {
      scored.push({ candidate, score, index })
    }
  })

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index))
  return scored.map((s) => s.candidate)
}

/**
 * Replaces the active `@query` span around the cursor with a formatted mention token
 * and returns the updated text plus exact next caret position (for multi-mention typing).
 */
export function insertGroupMentionAtSpan(
  text: string,
  span: ActiveMentionSpan,
  candidate: GroupMentionCandidate
): { readonly nextText: string; readonly nextCursor: number; readonly token: string } {
  const token = candidate.isDuplicateName
    ? `@${candidate.displayName}(${candidate.disambiguationTag})`
    : `@${candidate.displayName}`
  const before = text.slice(0, span.triggerStart)
  const after = text.slice(span.cursorEnd)
  const trailingSpace = after.startsWith(' ') ? '' : ' '
  const insertion = `${token}${trailingSpace}`
  const nextText = `${before}${insertion}${after}`
  const nextCursor = before.length + insertion.length
  return { nextText, nextCursor, token }
}
