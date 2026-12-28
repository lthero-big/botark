/**
 * Shared Pure Group-Chat Target Routing & Autonomous Relay Guardrails (RHEA-674 Defect 2).
 *
 * Used by Web/Desktop Hub clients (and mirrored in Rust Hub Stage 2) to resolve which
 * group Bot participants should respond to a human message or a bounded autonomous relay:
 * 1. Structured `@` chip mentions (`explicitMentions`)
 * 2. Explicit `@BotName` / `@botId` spans in text
 * 3. Clear natural-language single/multi-bot targeting (e.g. "请 Gemini Alpha 和 Gemini Beta 分别回答…",
 *    "让 Alpha、Beta 对比…", or full bot names without `@`)
 * 4. Broadcast phrases ("大家/所有人/两位/各位/你们都/everyone") in `auto` mode
 * 5. Bounded `auto` vs `manual` relay guardrails: `maxTurns` ceiling, `[FINAL]` stop marker,
 *    per-turn dedup, and anti-self-loop protection.
 */

import { formatBotRouteKey, type BotRouteTuple } from './types.ts'

export type GroupRoutingMode = 'auto' | 'manual'

export const DEFAULT_GROUP_MODE: GroupRoutingMode = 'auto'
export const DEFAULT_GROUP_MAX_TURNS = 8
export const MIN_GROUP_MAX_TURNS = 1
export const MAX_GROUP_MAX_TURNS = 24

const BROADCAST_ALL_BOTS_RE =
  /(?:大家|所有人|全部成员|全体|各位|两位|三位|你们(?:都|两位|几位|一起|分别|各自)?|每个(?:人|bot|助手)|everyone\b|all\s+bots\b|both\s+(?:of\s+you|bots)\b)/iu

const FINAL_MARKER_RE = /(?:^|\s)\[FINAL\]/i

const GENERIC_GROUP_TOKENS = new Set([
  'bot',
  'ai',
  'chat',
  'assistant',
  'agent',
  'model',
  'pro',
  'flash',
  'lite',
  'low',
  'high',
  'medium',
  'plus',
  'max',
  'mini',
  'web',
  'api',
  'cloud',
  'hub',
  'main',
  'default',
  'the',
  'and',
  'for',
  'with'
])

const COMMON_ENGLISH_SINGLE_LETTERS = new Set(['a', 'i'])

export interface GroupRoutingBotParticipant {
  readonly route: BotRouteTuple
  readonly displayName: string
  readonly accountAlias?: string
  readonly participantId?: string
}

export interface ResolveGroupTargetsInput {
  readonly text: string
  readonly participants: readonly GroupRoutingBotParticipant[]
  readonly explicitMentions?: readonly BotRouteTuple[]
  readonly mode?: GroupRoutingMode
  readonly excludeRouteKey?: string
}

export interface ResolveGroupTargetsResult {
  readonly targetRoutes: readonly BotRouteTuple[]
  readonly matchedBy: 'chip' | 'explicit_at' | 'natural_language' | 'broadcast' | 'none'
  readonly ambiguousNames: readonly string[]
}

export interface ResolveAutonomousGroupRelayInput {
  readonly replyText: string
  readonly senderRoute: BotRouteTuple
  readonly participants: readonly GroupRoutingBotParticipant[]
  readonly mode?: GroupRoutingMode
  readonly maxTurns?: number
  readonly turnsUsed: number
  readonly alreadyTriggeredRouteKeys?: ReadonlySet<string>
}

export interface ResolveAutonomousGroupRelayResult {
  readonly shouldRelay: boolean
  readonly reason:
    | 'relayed'
    | 'manual_mode'
    | 'final_marker'
    | 'max_turns_reached'
    | 'no_peer_handoff'
    | 'deduped_or_self_only'
  readonly targetRoutes: readonly BotRouteTuple[]
  readonly remainingTurns: number
}

export function clampGroupMaxTurns(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_GROUP_MAX_TURNS
  return Math.max(MIN_GROUP_MAX_TURNS, Math.min(MAX_GROUP_MAX_TURNS, Math.floor(raw)))
}

export function hasFinalStopMarker(text: string): boolean {
  return FINAL_MARKER_RE.test(text.trim())
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeName(value: string): string {
  return value
    .replace(/[()（）[\]【】{}<>《》「」『』]/g, ' ')
    .replace(/[-_./·•:：]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function containsToken(textLower: string, token: string): boolean {
  const clean = token.trim().toLowerCase()
  if (clean.length < 2) return false
  if (/^[a-z0-9._-]+$/i.test(clean)) {
    const re = new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(clean)}(?=$|[^a-z0-9_])`, 'i')
    return re.test(textLower)
  }
  return textLower.includes(clean)
}

function containsNormalizedName(textLower: string, textNorm: string, name: string): boolean {
  const norm = normalizeName(name)
  if (norm.length < 2) return false
  if (containsToken(textLower, name)) return true
  if (containsToken(textNorm, norm)) return true
  const collapsed = norm.replace(/\s+/g, '')
  if (collapsed.length >= 4 && containsToken(textNorm.replace(/\s+/g, ''), collapsed)) {
    return true
  }
  return false
}

function containsSingleCharDistinguisher(rawText: string, ch: string, isAtMention: boolean): boolean {
  const lower = ch.toLowerCase()
  if (!/^[a-z0-9]$/i.test(lower)) return false
  if (isAtMention) {
    return new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(lower)}(?=$|[^a-z0-9_])`, 'i').test(rawText)
  }
  if (COMMON_ENGLISH_SINGLE_LETTERS.has(lower)) {
    const cjkOrExplicitRe = new RegExp(
      `(?:[\\p{Script=Han}@]|\\b(?:bot|gemini|qwen|grok|doubao|muse|dot)\\s*)${escapeRegExp(lower)}(?=$|[^a-z0-9_])`,
      'iu'
    )
    return cjkOrExplicitRe.test(rawText)
  }
  return new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(lower)}(?=$|[^a-z0-9_])`, 'i').test(rawText)
}

function extractDistinguishingTokens(p: GroupRoutingBotParticipant): {
  multiChar: string[]
  singleChar: string[]
} {
  const multi = new Set<string>()
  const single = new Set<string>()
  const providerLower = p.route.providerId.toLowerCase()

  for (const src of [p.displayName, p.route.botId]) {
    const parts = normalizeName(src).split(/\s+/).filter(Boolean)
    if (parts.length === 0) continue
    const last = parts[parts.length - 1]!
    if (last.length === 1 && /^[a-z0-9]$/i.test(last)) {
      single.add(last)
    } else if (
      last.length >= 2 &&
      last !== providerLower &&
      !GENERIC_GROUP_TOKENS.has(last)
    ) {
      multi.add(last)
    }
    for (const part of parts) {
      if (part.length >= 3 && part !== providerLower && !GENERIC_GROUP_TOKENS.has(part)) {
        multi.add(part)
      }
    }
  }
  return { multiChar: [...multi], singleChar: [...single] }
}

function extractAtSpans(text: string): string[] {
  const spans: string[] = []
  const re = /@([\p{L}\p{N}_.-]+(?:\s+[\p{L}\p{N}_.-]+){0,2})/gu
  for (const m of text.matchAll(re)) {
    const span = m[1]?.trim()
    if (span) spans.push(span)
  }
  return spans
}

/**
 * Resolves which group Bot participants should respond to a message.
 * Combines structured `@` chips, inline `@BotName`, clear natural-language targeting
 * (including multi-bot naming without `@`), and `auto`-mode broadcast phrases.
 */
export function resolveGroupTurnTargets(
  input: ResolveGroupTargetsInput
): ResolveGroupTargetsResult {
  const mode: GroupRoutingMode = input.mode ?? DEFAULT_GROUP_MODE
  const allParticipants = input.participants
  if (allParticipants.length === 0) {
    return { targetRoutes: [], matchedBy: 'none', ambiguousNames: [] }
  }

  const byRouteKey = new Map<string, GroupRoutingBotParticipant>()
  const byDisplayNorm = new Map<string, GroupRoutingBotParticipant[]>()
  const byAliasNorm = new Map<string, GroupRoutingBotParticipant[]>()
  const byProviderLower = new Map<string, GroupRoutingBotParticipant[]>()
  const tokenOwnersMulti = new Map<string, GroupRoutingBotParticipant[]>()
  const tokenOwnersSingle = new Map<string, GroupRoutingBotParticipant[]>()
  const tokensByKey = new Map<string, { multiChar: string[]; singleChar: string[] }>()

  for (const p of allParticipants) {
    const key = formatBotRouteKey(p.route)
    byRouteKey.set(key, p)
    const dn = normalizeName(p.displayName)
    byDisplayNorm.set(dn, [...(byDisplayNorm.get(dn) ?? []), p])
    const prov = p.route.providerId.toLowerCase()
    byProviderLower.set(prov, [...(byProviderLower.get(prov) ?? []), p])
    if (p.accountAlias) {
      const an = normalizeName(p.accountAlias)
      if (an.length >= 2) {
        byAliasNorm.set(an, [...(byAliasNorm.get(an) ?? []), p])
      }
    }
    const toks = extractDistinguishingTokens(p)
    tokensByKey.set(key, toks)
    for (const t of toks.multiChar) {
      tokenOwnersMulti.set(t, [...(tokenOwnersMulti.get(t) ?? []), p])
    }
    for (const ch of toks.singleChar) {
      tokenOwnersSingle.set(ch, [...(tokenOwnersSingle.get(ch) ?? []), p])
    }
  }

  const participants = allParticipants.filter(
    (p) => !input.excludeRouteKey || formatBotRouteKey(p.route) !== input.excludeRouteKey
  )
  if (participants.length === 0) {
    return { targetRoutes: [], matchedBy: 'none', ambiguousNames: [] }
  }

  const matched = new Map<string, BotRouteTuple>()
  const ambiguous = new Set<string>()
  let matchedBy: ResolveGroupTargetsResult['matchedBy'] = 'none'

  // 1. Explicit clicked `@` chips
  for (const route of input.explicitMentions ?? []) {
    const key = formatBotRouteKey(route)
    if (byRouteKey.has(key) && !matched.has(key)) {
      matched.set(key, byRouteKey.get(key)!.route)
      matchedBy = 'chip'
    }
  }

  const trimmed = input.text.trim()
  if (!trimmed) {
    return {
      targetRoutes: [...matched.values()],
      matchedBy,
      ambiguousNames: [...ambiguous]
    }
  }

  const textLower = trimmed.toLowerCase()
  const textNorm = normalizeName(trimmed)

  const matchInText = (
    rawSegment: string,
    segLower: string,
    segNorm: string,
    isAtMention: boolean
  ): boolean => {
    let hit = false
    for (const p of participants) {
      const key = formatBotRouteKey(p.route)
      if (matched.has(key)) continue
      const displayNorm = normalizeName(p.displayName)
      const botIdLower = p.route.botId.trim().toLowerCase()
      const aliasLower = (p.accountAlias ?? '').trim().toLowerCase()
      const aliasNorm = normalizeName(p.accountAlias ?? '')

      // Exact botId match
      if (
        containsToken(segLower, botIdLower) ||
        containsToken(segNorm, normalizeName(botIdLower))
      ) {
        matched.set(key, p.route)
        hit = true
        continue
      }

      // Full or normalized displayName match (respect duplicate-name disambiguation)
      const matchesDisplay =
        containsNormalizedName(segLower, segNorm, p.displayName) ||
        (isAtMention &&
          (segLower.startsWith(p.displayName.trim().toLowerCase()) ||
            segNorm.startsWith(displayNorm)))
      if (matchesDisplay) {
        const siblings = byDisplayNorm.get(displayNorm) ?? [p]
        if (siblings.length === 1) {
          matched.set(key, p.route)
          hit = true
        } else if (
          (aliasLower && (containsToken(textLower, aliasLower) || containsToken(textNorm, aliasNorm))) ||
          containsToken(textLower, botIdLower)
        ) {
          matched.set(key, p.route)
          hit = true
        } else {
          ambiguous.add(p.displayName)
        }
        continue
      }

      // Unique distinguishing suffix/token (e.g. "Alpha" / "Beta" or "A" / "B" among two Gemini bots)
      const siblings = byDisplayNorm.get(displayNorm) ?? [p]
      if (siblings.length === 1) {
        const toks = tokensByKey.get(key)
        let matchedTok = false
        for (const tok of toks?.multiChar ?? []) {
          if ((tokenOwnersMulti.get(tok)?.length ?? 0) !== 1) continue
          if (containsToken(segNorm, tok) || containsToken(segLower, tok)) {
            matchedTok = true
            break
          }
        }
        if (!matchedTok) {
          for (const ch of toks?.singleChar ?? []) {
            if ((tokenOwnersSingle.get(ch)?.length ?? 0) !== 1) continue
            if (containsSingleCharDistinguisher(rawSegment, ch, isAtMention)) {
              matchedTok = true
              break
            }
          }
        }
        if (matchedTok) {
          matched.set(key, p.route)
          hit = true
          continue
        }
      }

      // Unique accountAlias
      if (
        aliasNorm.length >= 2 &&
        (byAliasNorm.get(aliasNorm)?.length ?? 0) === 1 &&
        !GENERIC_GROUP_TOKENS.has(aliasNorm) &&
        (containsToken(segLower, aliasLower) || containsToken(segNorm, aliasNorm))
      ) {
        matched.set(key, p.route)
        hit = true
        continue
      }

      // Unique providerId across ALL group participants (so excluding sender never misroutes "@Gemini Alpha" to "Gemini Beta")
      const providerLower = p.route.providerId.toLowerCase()
      const sameProvider = byProviderLower.get(providerLower) ?? []
      if (sameProvider.length === 1 && containsToken(segLower, providerLower)) {
        matched.set(key, p.route)
        hit = true
      }
    }
    return hit
  }

  // 2. Explicit `@BotName` mentions in text
  const atSpans = extractAtSpans(trimmed)
  for (const span of atSpans) {
    if (matchInText(span, span.toLowerCase(), normalizeName(span), true) && matchedBy === 'none') {
      matchedBy = 'explicit_at'
    }
  }
  for (const p of participants) {
    const key = formatBotRouteKey(p.route)
    if (matched.has(key)) continue
    const atDisplay = `@${p.displayName.trim().toLowerCase()}`
    if (textLower.includes(atDisplay)) {
      const siblings = byDisplayNorm.get(normalizeName(p.displayName)) ?? [p]
      if (
        siblings.length === 1 ||
        (p.accountAlias && containsToken(textLower, p.accountAlias))
      ) {
        matched.set(key, p.route)
        if (matchedBy === 'none') matchedBy = 'explicit_at'
      } else {
        ambiguous.add(p.displayName)
      }
    }
  }

  // 3. Natural-language single/multi-bot targeting (always active for human group turns!)
  if (matchInText(trimmed, textLower, textNorm, false) && matchedBy === 'none') {
    matchedBy = 'natural_language'
  }

  // 4. Broadcast targeting ("大家/两位/所有人/你们都...") in auto mode when no individual targets matched
  if (matched.size === 0 && mode === 'auto' && BROADCAST_ALL_BOTS_RE.test(trimmed)) {
    for (const p of participants) {
      matched.set(formatBotRouteKey(p.route), p.route)
    }
    matchedBy = 'broadcast'
  }

  return {
    targetRoutes: [...matched.values()],
    matchedBy,
    ambiguousNames: [...ambiguous]
  }
}

/**
 * Evaluates whether a Bot's group reply should trigger a bounded autonomous relay handoff
 * to peer Bot(s) in `auto` mode.
 *
 * Guardrails:
 * - `manual` mode NEVER auto-relays.
 * - `[FINAL]` immediately halts the chain.
 * - Strictly bounded by `maxTurns` (clamped 1..24).
 * - Excludes `senderRoute` (anti-self-loop) and `alreadyTriggeredRouteKeys` (per-round dedup).
 * - Only relays on explicit peer `@Mention` in the Bot's reply (never broadcasts unboundedly).
 */
export function resolveAutonomousGroupRelay(
  input: ResolveAutonomousGroupRelayInput
): ResolveAutonomousGroupRelayResult {
  const mode: GroupRoutingMode = input.mode ?? DEFAULT_GROUP_MODE
  const maxTurns = clampGroupMaxTurns(input.maxTurns)
  const remainingTurns = Math.max(0, maxTurns - Math.max(0, input.turnsUsed))

  if (mode === 'manual') {
    return { shouldRelay: false, reason: 'manual_mode', targetRoutes: [], remainingTurns }
  }
  if (hasFinalStopMarker(input.replyText)) {
    return { shouldRelay: false, reason: 'final_marker', targetRoutes: [], remainingTurns }
  }
  if (remainingTurns <= 0) {
    return { shouldRelay: false, reason: 'max_turns_reached', targetRoutes: [], remainingTurns: 0 }
  }

  const senderKey = formatBotRouteKey(input.senderRoute)
  const atSpans = extractAtSpans(input.replyText)
  if (atSpans.length === 0) {
    return { shouldRelay: false, reason: 'no_peer_handoff', targetRoutes: [], remainingTurns }
  }

  // Only inspect explicit `@` spans for Bot-to-Bot relay so incidental prose mentions never loop!
  const explicitAtOnlyText = atSpans.map((s) => `@${s}`).join(' ')
  const resolved = resolveGroupTurnTargets({
    text: explicitAtOnlyText,
    participants: input.participants,
    mode: 'manual',
    excludeRouteKey: senderKey
  })

  if (resolved.targetRoutes.length === 0) {
    return { shouldRelay: false, reason: 'deduped_or_self_only', targetRoutes: [], remainingTurns }
  }

  const deduped = resolved.targetRoutes
    .filter((r) => {
      const key = formatBotRouteKey(r)
      if (key === senderKey) return false
      if (input.alreadyTriggeredRouteKeys?.has(key)) return false
      return true
    })
    .slice(0, remainingTurns)

  if (deduped.length === 0) {
    return { shouldRelay: false, reason: 'deduped_or_self_only', targetRoutes: [], remainingTurns }
  }

  return {
    shouldRelay: true,
    reason: 'relayed',
    targetRoutes: deduped,
    remainingTurns
  }
}
