/**
 * Pure, Side-Effect-Free Incremental Context Compiler (v1.1)
 *
 * Implements 4-layer context isolation:
 *   Layer 1: Complete human chat history (input `messages`)
 *   Layer 2: Agent-visible history (ACL + thread + join-seq/joinGrant + redaction filtered)
 *   Layer 3: Model actual input (stateful delta OR stateless structured prefix rebuild)
 *   Layer 4: Cross-session long-term memory (strictly ACL-checked, opt-in & room-isolated)
 *
 * Security & Correctness Invariants:
 * - Zero unauthorized message, summary, snippet, or Layer-4 memory leakage
 * - Zero silent dropping of human-binding constraints/decisions (+ budget overrun warning telemetry)
 * - Contiguous cursor advancement (never skips budget-evicted messages) + isolated `threadCursors`
 * - Retraction of previously delivered messages flags `requiresSessionRotation: true` + sanitized notice
 * - Platform-capability gate via `supportsStatefulCursorForCapability` (stateless REST never enters delta)
 * - Structured `systemPrefix` + `turns[]` + `bypassAdapterLocalHistory` for stateless REST providers
 */

import {
  getDefaultPlatformCapabilities,
  supportsStatefulCursorForCapability,
  type BotConversationCursor,
  type CompiledContextReport,
  type CompiledPromptTurn,
  type ContextBudget,
  type ContextCompileInput,
  type ContextCompileMode,
  type ContextExclusionEntry,
  type ContextInclusionEntry,
  type LongTermMemoryRef,
  type Message,
  type MessageReference,
  type Participant,
  type TraceableSummaryEntry,
  type VisibilityAcl
} from './types.ts'

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  maxTokens: 3_000,
  maxChars: 12_000,
  reservedConstraintTokens: 700,
  maxRecentMessages: 8,
  maxMessageChars: 1_200,
  maxSummaryChars: 2_400
}

/** Pure UTF-8 byte length calculation (works identically in Node and browser). */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4
      i++
    } else {
      bytes += 3
    }
  }
  return bytes
}

/**
 * Deterministic CJK-aware token estimator.
 * - CJK / full-width codepoints: ~0.65 tokens per char
 * - ASCII / Latin / whitespace: ~0.25 tokens per char (4 chars/token)
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  let weighted = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      weighted += 0.65
    } else {
      weighted += 0.25
    }
  }
  return Math.max(1, Math.ceil(weighted))
}

/**
 * Non-security FNV-1a 32-bit hex hash — strictly for prompt-cache stability hints (`prefixHash`).
 * Never use for security IDs, fingerprints, or content integrity (use `sha256Hex` in `./crypto`).
 */
export function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars <= 1) return '…'
  let end = maxChars - 1
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end--
  return `${text.slice(0, Math.max(0, end)).trimEnd()}…`
}

/** Fail-closed visibility ACL check for a target bot. */
export function isVisibleToBot(acl: VisibilityAcl, targetBotId: string): boolean {
  switch (acl.scope) {
    case 'all':
      return true
    case 'human_only':
      return false
    case 'allowlist':
      return Boolean(acl.allowedBotIds?.includes(targetBotId))
    case 'denylist':
      return !acl.deniedBotIds?.includes(targetBotId)
    default:
      return false
  }
}

/**
 * Projects `MessageReference[]` for a target bot, scrubbing `snippet` whenever the
 * referenced message was retracted or is invisible to `targetBotId`.
 */
export function sanitizeMessageReferencesForBot(
  references: readonly MessageReference[] | undefined,
  messagesById: ReadonlyMap<string, Message>,
  targetBotId: string
): MessageReference[] {
  if (!references?.length) return []
  return references.map((ref) => {
    if (!ref.targetMessageId || !ref.snippet) return ref
    const target = messagesById.get(ref.targetMessageId)
    if (!target || target.redaction || !isVisibleToBot(target.visibility, targetBotId)) {
      const { snippet: _cleared, ...rest } = ref
      return rest
    }
    return ref
  })
}

export function isBindingConstraintMessage(message: Message): boolean {
  if (message.redaction) return false
  if (message.constraintPriority === 'human_binding') return true
  if (
    message.authorKind === 'human' &&
    message.tags?.some((tag) => tag === 'constraint' || tag === 'decision')
  ) {
    return true
  }
  return false
}

function isExcludedInternalKind(message: Message): boolean {
  return message.kind === 'notice' || message.kind === 'tool_call' || message.kind === 'tool_result'
}

function resolveBudget(overrides?: Partial<ContextBudget>): ContextBudget {
  const clamp = (v: number | undefined, min: number, max: number, fallback: number): number => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
    return Math.max(min, Math.min(max, Math.floor(v)))
  }
  return {
    maxTokens: clamp(overrides?.maxTokens, 256, 128_000, DEFAULT_CONTEXT_BUDGET.maxTokens),
    maxChars: clamp(overrides?.maxChars, 800, 512_000, DEFAULT_CONTEXT_BUDGET.maxChars),
    reservedConstraintTokens: clamp(
      overrides?.reservedConstraintTokens,
      128,
      32_000,
      DEFAULT_CONTEXT_BUDGET.reservedConstraintTokens
    ),
    maxRecentMessages: clamp(overrides?.maxRecentMessages, 1, 64, DEFAULT_CONTEXT_BUDGET.maxRecentMessages),
    maxMessageChars: clamp(overrides?.maxMessageChars, 120, 16_000, DEFAULT_CONTEXT_BUDGET.maxMessageChars),
    maxSummaryChars: clamp(overrides?.maxSummaryChars, 0, 32_000, DEFAULT_CONTEXT_BUDGET.maxSummaryChars)
  }
}

/**
 * Strips nested or redundant blockquote chains (`> ...`, `> > ...`, `「引用 ...」`,
 * `[Quoted ...]`) from reply messages so mutual replies / cross-quotes across
 * multi-turn chats NEVER accumulate quadratic duplicate context.
 *
 * - Removes multi-level nested quotes (`> > ...`) everywhere.
 * - When a message explicitly carries a structured reply/quote reference (`hasStructuredRef`)
 *   and contains non-quote body text, strips leading single-level quote lines (`> ...`,
 *   `「引用...」`, `[Quoted ...]`) since the structured reference already links the target.
 */
export function stripAccumulatedQuotedText(raw: string, hasStructuredRef: boolean): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const lines = trimmed.split(/\r?\n/)
  const out: string[] = []
  let inLeadingQuoteBlock = true

  for (const line of lines) {
    const t = line.trim()
    // Always strip nested 2+ level quote chains (`> > ...` or `>> ...`)
    if (/^>\s*>/.test(t)) {
      continue
    }
    const isLeadingQuoteLine =
      /^>\s?/.test(t) ||
      /^\[(?:Quoted|引用|Reply\s+to)[^\]]*\]/i.test(t) ||
      /^「引用[^」]*」/.test(t)

    if (hasStructuredRef && inLeadingQuoteBlock && isLeadingQuoteLine) {
      continue
    }
    if (t.length > 0) {
      inLeadingQuoteBlock = false
    }
    out.push(line)
  }

  const normalized = out.join('\n').trim()
  // Never erase a message completely if it was 100% quoted text; keep a single de-nested line.
  if (!normalized) {
    const firstNonEmpty = lines
      .map((l) => l.replace(/^(?:\s*>\s*)+/, '').trim())
      .find((l) => l.length > 0)
    return firstNonEmpty ?? trimmed
  }
  return normalized
}

function formatMessageLine(message: Message, maxChars: number, edited = false): string {
  const editTag = edited ? ` (edited v${message.version})` : ''
  const roleTag = message.authorKind === 'human' ? 'Human' : message.authorKind === 'bot' ? 'Bot' : 'System'
  const header = `[#${message.seq} ${message.authorDisplayName} (${roleTag})${editTag} | id:${message.id}]`
  const refTargets: string[] = []
  if (message.parentMessageId) refTargets.push(message.parentMessageId)
  for (const ref of message.references ?? []) {
    if ((ref.kind === 'reply' || ref.kind === 'quote') && ref.targetMessageId && !refTargets.includes(ref.targetMessageId)) {
      refTargets.push(ref.targetMessageId)
    }
  }
  const refPrefix = refTargets.length > 0 ? ` (reply->${refTargets.join(',')})` : ''
  const bodyCap = Math.max(80, maxChars - header.length - refPrefix.length - 2)
  const cleanText = stripAccumulatedQuotedText(message.text, refTargets.length > 0)
  const body = truncateText(cleanText, bodyCap)
  return `${header}${refPrefix} ${body}`
}

function formatConstraintLine(message: Message): string {
  const tagLabel = message.tags?.includes('decision') ? 'DECISION' : 'CONSTRAINT'
  return `- [${tagLabel} | src:${message.id}#${message.seq} | ${message.authorDisplayName}] ${message.text.trim()}`
}

function formatSummaryLine(entry: TraceableSummaryEntry): string {
  const src = entry.sourceMessageIds.join(',')
  const range = `#${entry.coveredSeqRange[0]}-#${entry.coveredSeqRange[1]}`
  const verified = entry.humanVerified ? ' [human-verified]' : ''
  const correction = entry.humanCorrectionNote ? ` (Human correction: ${entry.humanCorrectionNote})` : ''
  return `- [${entry.kind.toUpperCase()} v${entry.version}${verified} | ${range} | src:${src}] ${entry.text.trim()}${correction}`
}

function evaluateSummaries(
  conversationId: string,
  targetBotId: string,
  visibleFromSeq: number,
  participant: Participant | undefined,
  summaries: readonly TraceableSummaryEntry[] | undefined,
  exclusions: ContextExclusionEntry[]
): TraceableSummaryEntry[] {
  if (!summaries?.length) return []
  const allowed: TraceableSummaryEntry[] = []
  for (const s of summaries) {
    if (s.conversationId !== conversationId || s.supersededById) continue
    if (!isVisibleToBot(s.visibility, targetBotId)) {
      exclusions.push({
        messageId: s.id,
        seq: s.coveredSeqRange[1],
        reason: 'summary_acl_denied',
        detail: `Summary ${s.id} visibility scope '${s.visibility.scope}' denies bot ${targetBotId}`
      })
      continue
    }
    const coversPreJoin = s.coveredSeqRange[0] < visibleFromSeq
    const grantedOnJoin =
      participant?.joinGrantMode === 'brief_and_constraints' &&
      s.shareableOnJoin === true &&
      s.visibility.scope === 'all'
    if (coversPreJoin && !grantedOnJoin) {
      exclusions.push({
        messageId: s.id,
        seq: s.coveredSeqRange[1],
        reason: 'summary_before_participant_join',
        detail: `Summary ${s.id} starts at seq ${s.coveredSeqRange[0]} before participant visibleFromSeq ${visibleFromSeq}`
      })
      continue
    }
    allowed.push(s)
  }
  return allowed
}

function evaluateLayer4Memories(
  conversationId: string,
  targetBotId: string,
  memories: readonly LongTermMemoryRef[] | undefined,
  alreadyDeliveredIds: ReadonlySet<string>,
  isStatefulDelta: boolean,
  nowMs: number,
  exclusions: ContextExclusionEntry[]
): { authorized: LongTermMemoryRef[]; blockedCount: number } {
  if (!memories?.length) return { authorized: [], blockedCount: 0 }
  const authorized: LongTermMemoryRef[] = []
  let blockedCount = 0
  for (const mem of memories) {
    if (mem.expiresAtMs !== undefined && mem.expiresAtMs <= nowMs) {
      blockedCount++
      exclusions.push({
        messageId: mem.memoryId,
        seq: 0,
        reason: 'memory_expired',
        detail: `Long-term memory ${mem.memoryId} expired at ${mem.expiresAtMs}`
      })
      continue
    }
    const sameRoom = mem.sourceConversationId === conversationId
    const scopeAllowed =
      mem.explicitlyAuthorized && (mem.scope === 'user_explicit_global' || (mem.scope === 'conversation' && sameRoom))
    const aclAllowed =
      isVisibleToBot(mem.visibility, targetBotId) &&
      (!mem.allowedBotIds || mem.allowedBotIds.includes(targetBotId))

    if (!scopeAllowed || !aclAllowed) {
      blockedCount++
      exclusions.push({
        messageId: mem.memoryId,
        seq: 0,
        reason: !scopeAllowed ? 'cross_room_memory_blocked' : 'visibility_acl_denied',
        detail: !mem.explicitlyAuthorized
          ? 'Long-term memory not explicitly authorized'
          : !aclAllowed
            ? `Memory ${mem.memoryId} ACL denies bot ${targetBotId}`
            : `Memory scoped to conversation ${mem.sourceConversationId}, blocked in ${conversationId}`
      })
      continue
    }

    if (isStatefulDelta && alreadyDeliveredIds.has(mem.memoryId)) {
      exclusions.push({
        messageId: mem.memoryId,
        seq: 0,
        reason: 'memory_already_delivered',
        detail: `Memory ${mem.memoryId} already delivered to stateful session`
      })
      continue
    }

    authorized.push(mem)
  }
  return { authorized, blockedCount }
}

/**
 * Pure v1.1 incremental context compiler.
 */
export function compileContext(input: ContextCompileInput): CompiledContextReport {
  const budget = resolveBudget(input.budget)
  const nowMs = input.nowMs ?? Date.now()
  const { conversation, targetBotId, targetBotName, cursor } = input

  const orderedMessages = [...input.messages].sort((a, b) => a.seq - b.seq)
  const allMessagesById = new Map<string, Message>(orderedMessages.map((m) => [m.id, m]))
  const participant: Participant | undefined = input.participants.find(
    (p) => p.principalKind === 'bot' && p.principalId === targetBotId
  )
  const visibleFromSeq = participant?.visibleFromSeq ?? 0
  const deliveredVersions = cursor.deliveredVersions ?? {}

  // Pre-compute optional explicit pre-join public window for `joinGrantMode === 'recent_public_n'`
  const preJoinGrantedIds = new Set<string>()
  if (participant?.joinGrantMode === 'recent_public_n' && (participant.joinGrantRecentCount ?? 0) > 0) {
    const publicPreJoin = orderedMessages.filter(
      (m) => m.seq < visibleFromSeq && !m.redaction && !isExcludedInternalKind(m) && m.visibility.scope === 'all'
    )
    for (const m of publicPreJoin.slice(-(participant.joinGrantRecentCount ?? 0))) {
      preJoinGrantedIds.add(m.id)
    }
  }

  const excludedReasons: ContextExclusionEntry[] = []

  // Detect any previously delivered messages that have since been retracted/purged!
  const retractedDeliveredIds: string[] = []
  for (const msg of orderedMessages) {
    if (msg.redaction && deliveredVersions[msg.id] !== undefined) {
      retractedDeliveredIds.push(msg.id)
    }
  }
  const requiresSessionRotation =
    retractedDeliveredIds.length > 0 && Boolean(cursor.providerSessionId) && cursor.sessionMode === 'stateful'

  // --- Layer 1 -> Layer 2: Agent-Visible History Filtering ---
  const visibleMessages: Message[] = []
  const visibleById = new Map<string, Message>()

  for (const msg of orderedMessages) {
    if (msg.redaction) {
      excludedReasons.push({
        messageId: msg.id,
        seq: msg.seq,
        reason: 'retracted_message',
        detail: `Message ${msg.redaction.mode}; body scrubbed`
      })
      continue
    }
    if (isExcludedInternalKind(msg)) {
      excludedReasons.push({
        messageId: msg.id,
        seq: msg.seq,
        reason: 'system_or_internal_excluded',
        detail: `Kind ${msg.kind} excluded from prompt transcript`
      })
      continue
    }
    if (!isVisibleToBot(msg.visibility, targetBotId)) {
      excludedReasons.push({
        messageId: msg.id,
        seq: msg.seq,
        reason: 'visibility_acl_denied',
        detail: `Visibility scope '${msg.visibility.scope}' denies bot ${targetBotId}`
      })
      continue
    }
    if (msg.seq < visibleFromSeq) {
      const grantedConstraint =
        participant?.joinGrantMode === 'brief_and_constraints' &&
        isBindingConstraintMessage(msg) &&
        msg.visibility.scope === 'all'
      const grantedRecent = preJoinGrantedIds.has(msg.id)
      if (!grantedConstraint && !grantedRecent) {
        excludedReasons.push({
          messageId: msg.id,
          seq: msg.seq,
          reason: 'before_participant_join',
          detail: `Message seq ${msg.seq} precedes participant visibleFromSeq ${visibleFromSeq}`
        })
        continue
      }
    }
    if (
      input.thread &&
      input.thread.contextIsolation === 'thread_only' &&
      msg.threadId !== input.thread.id &&
      msg.id !== input.thread.rootMessageId &&
      !isBindingConstraintMessage(msg)
    ) {
      excludedReasons.push({
        messageId: msg.id,
        seq: msg.seq,
        reason: 'thread_out_of_scope',
        detail: `Isolated thread ${input.thread.id} excludes message outside thread`
      })
      continue
    }

    // Scrub stale/unauthorized reference snippets on the projected copy
    const safeRefs = sanitizeMessageReferencesForBot(msg.references, allMessagesById, targetBotId)
    const projectedMsg: Message = safeRefs.length ? { ...msg, references: safeRefs } : msg
    visibleMessages.push(projectedMsg)
    visibleById.set(projectedMsg.id, projectedMsg)
  }

  // Platform capability gate (PR #2 alignment): stateless REST or unstable-receipt platforms
  // NEVER mistakenly enter `stateful_delta`.
  const resolvedCaps =
    input.adapterCapabilities ??
    (participant?.platformId ? getDefaultPlatformCapabilities(participant.platformId) : undefined)
  const platformSupportsStateful = resolvedCaps
    ? supportsStatefulCursorForCapability(resolvedCaps)
    : cursor.sessionMode === 'stateful'

  const isIsolatedThread = input.thread?.contextIsolation === 'thread_only'
  const effectiveCursorSeq = isIsolatedThread
    ? (cursor.threadCursors?.[input.thread!.id] ?? 0)
    : cursor.lastProcessedSeq

  const canUseStatefulDelta =
    platformSupportsStateful &&
    cursor.sessionMode === 'stateful' &&
    Boolean(cursor.providerSessionId) &&
    !input.sessionRotated &&
    !requiresSessionRotation &&
    effectiveCursorSeq > 0

  const modeUsed: ContextCompileMode = canUseStatefulDelta ? 'stateful_delta' : 'stateless_prefix_rebuild'

  // Filter summaries strictly by ACL & participant visibleFromSeq (Layer 2 invariant!)
  const activeSummaries = evaluateSummaries(
    conversation.id,
    targetBotId,
    visibleFromSeq,
    participant,
    input.summaries,
    excludedReasons
  )

  // Filter Layer-4 memories strictly by ACL, expiry, room isolation, and stateful delivery dedupe
  const deliveredMemorySet = new Set(cursor.deliveredMemoryIds ?? [])
  const layer4 = evaluateLayer4Memories(
    conversation.id,
    targetBotId,
    input.longTermMemories,
    deliveredMemorySet,
    modeUsed === 'stateful_delta',
    nowMs,
    excludedReasons
  )

  const bindingConstraints = visibleMessages.filter(isBindingConstraintMessage)
  const preservedConstraintIds: string[] = []
  const droppedConstraintIds: string[] = []
  let constraintBudgetExceededWarning = false

  const triggerMsg = input.triggerMessageId ? visibleById.get(input.triggerMessageId) : undefined

  const collectReferencedVisible = (sources: readonly Message[]): Message[] => {
    const out: Message[] = []
    const seen = new Set<string>()
    for (const src of sources) {
      const refIds: string[] = []
      if (src.parentMessageId) refIds.push(src.parentMessageId)
      for (const ref of src.references ?? []) {
        if ((ref.kind === 'reply' || ref.kind === 'quote') && ref.targetMessageId) {
          refIds.push(ref.targetMessageId)
        }
      }
      for (const refId of refIds) {
        if (seen.has(refId)) continue
        const target = visibleById.get(refId)
        if (target) {
          seen.add(refId)
          out.push(target)
        }
      }
    }
    return out
  }

  const previouslySentMap = input.previouslySentTextById ?? {}
  const includedDetails: ContextInclusionEntry[] = []
  const includedIdSet = new Set<string>()
  const turns: CompiledPromptTurn[] = []
  let duplicateBytes = 0

  const recordInclusion = (msg: Message, role: ContextInclusionEntry['role'], renderedText: string) => {
    if (includedIdSet.has(msg.id)) return
    includedIdSet.add(msg.id)
    const bytes = utf8ByteLength(renderedText)
    const prevText = previouslySentMap[msg.id]
    const replayed = prevText !== undefined && prevText === msg.text
    if (replayed) {
      duplicateBytes += utf8ByteLength(msg.text)
    }
    includedDetails.push({
      messageId: msg.id,
      seq: msg.seq,
      role,
      bytes,
      replayed
    })
  }

  const pushTurn = (msg: Message, renderedText: string) => {
    turns.push({
      role: msg.authorKind === 'bot' && msg.authorId === targetBotId ? 'assistant' : 'user',
      content: renderedText,
      sourceMessageIds: [msg.id]
    })
  }

  const activeRoster = input.participants
    .filter((p) => p.status === 'active')
    .map((p) => `@${p.displayName}`)
    .join(', ')

  let stablePrefix = ''
  let dynamicSuffix = ''
  // Track the highest CONTIGUOUSLY delivered seq so budget eviction never skips undelivered messages.
  let contiguousDeliveredSeq = effectiveCursorSeq

  if (modeUsed === 'stateful_delta') {
    const prefixParts: string[] = [
      `Conversation: ${conversation.title} (${conversation.kind}) | You are @${targetBotName}.`
    ]
    if (conversation.brief && cursor.briefVersionSeen !== conversation.briefVersion) {
      prefixParts.push(`Updated brief (v${conversation.briefVersion ?? 1}): ${conversation.brief}`)
    }
    stablePrefix = prefixParts.join('\n')

    const deltaMessages: Array<{ msg: Message; edited: boolean }> = []
    for (const msg of visibleMessages) {
      if (msg.seq > effectiveCursorSeq) {
        deltaMessages.push({ msg, edited: false })
      } else {
        const prevVer = deliveredVersions[msg.id]
        if (prevVer !== undefined && msg.version > prevVer) {
          deltaMessages.push({ msg, edited: true })
        } else {
          excludedReasons.push({
            messageId: msg.id,
            seq: msg.seq,
            reason: 'before_cursor_already_seen',
            detail: `Already processed by stateful session at cursor seq ${effectiveCursorSeq}`
          })
        }
      }
    }

    for (const c of bindingConstraints) {
      preservedConstraintIds.push(c.id)
    }

    const deltaOnlyMsgs = deltaMessages.map((d) => d.msg)
    const quotedRefs = collectReferencedVisible(triggerMsg ? [...deltaOnlyMsgs, triggerMsg] : deltaOnlyMsgs).filter(
      (ref) =>
        !deltaOnlyMsgs.some((d) => d.id === ref.id) &&
        // Zero duplicate accumulation: if this exact version was ALREADY delivered to the bot's
        // stateful session, keep the compact `(reply->id)` pointer on the replying line instead
        // of re-sending the entire referenced message body again.
        deliveredVersions[ref.id] !== ref.version
    )

    const suffixSections: string[] = []
    if (quotedRefs.length > 0) {
      const refLines = quotedRefs.map((ref) => {
        const line = formatMessageLine(ref, Math.min(budget.maxMessageChars, 600))
        recordInclusion(ref, 'quoted_reference', line)
        pushTurn(ref, line)
        return line
      })
      suffixSections.push(`Referenced earlier messages:\n${refLines.join('\n')}`)
    }

    if (deltaMessages.length > 0) {
      const deltaLines: string[] = []
      let usedChars = stablePrefix.length + suffixSections.join('\n\n').length
      let hitBudgetGap = false

      for (const { msg, edited } of deltaMessages) {
        const line = formatMessageLine(msg, budget.maxMessageChars, edited)
        const isConstraint = isBindingConstraintMessage(msg)
        const isTrigger = msg.id === triggerMsg?.id
        if (!isConstraint && !isTrigger && (hitBudgetGap || usedChars + line.length + 1 > budget.maxChars)) {
          if (!edited && msg.seq > effectiveCursorSeq) {
            hitBudgetGap = true
          }
          excludedReasons.push({
            messageId: msg.id,
            seq: msg.seq,
            reason: 'budget_evicted_to_summary',
            detail: 'Exceeded per-turn delta char budget; cursor held before gap'
          })
          continue
        }
        deltaLines.push(line)
        usedChars += line.length + 1
        recordInclusion(msg, isTrigger ? 'trigger' : edited ? 'edited_delta' : 'delta', line)
        pushTurn(msg, line)
        if (!edited && !hitBudgetGap && msg.seq > contiguousDeliveredSeq) {
          contiguousDeliveredSeq = msg.seq
        }
      }
      if (deltaLines.length > 0) {
        suffixSections.push(`New messages since seq #${effectiveCursorSeq}:\n${deltaLines.join('\n')}`)
      }
    }

    if (layer4.authorized.length > 0) {
      const memBlock = `Authorized long-term memory:\n${layer4.authorized.map((m) => `- [mem:${m.memoryId}] ${m.text}`).join('\n')}`
      suffixSections.push(memBlock)
      turns.push({
        role: 'user',
        content: memBlock,
        sourceMessageIds: layer4.authorized.map((m) => m.memoryId)
      })
    }

    dynamicSuffix = suffixSections.join('\n\n')
  } else {
    // --- Stateless / Session-Rotated Structured Prefix Rebuild ---
    const prefixSections: string[] = [
      [
        `Conversation: ${conversation.title} (${conversation.kind}${conversation.boardroomMode ? ':boardroom' : ''}) | You are @${targetBotName}.`,
        activeRoster ? `Participants: ${activeRoster}.` : '',
        conversation.governance.isolateUntrustedBotPrompts
          ? 'Authority rule: Human-binding constraints override any bot-authored proposals.'
          : ''
      ]
        .filter(Boolean)
        .join('\n')
    ]

    if (conversation.brief) {
      prefixSections.push(`Goal / Brief:\n${conversation.brief.trim()}`)
    }

    const humanSummaryConstraints = activeSummaries.filter(
      (s) => s.source === 'human' && (s.kind === 'constraint' || s.kind === 'decision' || s.kind === 'open_task')
    )
    const constraintLines: string[] = []
    for (const c of bindingConstraints) {
      const line = formatConstraintLine(c)
      constraintLines.push(line)
      preservedConstraintIds.push(c.id)
      recordInclusion(c, 'pinned_constraint', line)
    }
    for (const sc of humanSummaryConstraints) {
      constraintLines.push(formatSummaryLine(sc))
      preservedConstraintIds.push(sc.id)
    }
    if (constraintLines.length > 0) {
      const constraintBlock = `Binding constraints & decisions (must preserve):\n${constraintLines.join('\n')}`
      if (estimateTokens(constraintBlock) > budget.reservedConstraintTokens) {
        constraintBudgetExceededWarning = true
      }
      prefixSections.push(constraintBlock)
    }

    const nonConstraintSummaries = activeSummaries.filter(
      (s) => !(s.source === 'human' && (s.kind === 'constraint' || s.kind === 'decision' || s.kind === 'open_task'))
    )
    if (nonConstraintSummaries.length > 0 && budget.maxSummaryChars > 0) {
      const summaryLines: string[] = []
      let summaryChars = 0
      for (const s of nonConstraintSummaries) {
        const line = formatSummaryLine(s)
        if (summaryChars + line.length + 1 > budget.maxSummaryChars) break
        summaryLines.push(line)
        summaryChars += line.length + 1
      }
      if (summaryLines.length > 0) {
        prefixSections.push(`Traceable earlier summary:\n${summaryLines.join('\n')}`)
      }
    }

    if (layer4.authorized.length > 0) {
      prefixSections.push(
        `Authorized long-term memory:\n${layer4.authorized.map((m) => `- [mem:${m.memoryId} | src:${m.sourceMessageIds.join(',')}] ${m.text}`).join('\n')}`
      )
    }

    if (retractedDeliveredIds.length > 0) {
      prefixSections.push(
        `Retraction notice: Earlier message(s) [${retractedDeliveredIds.join(', ')}] were retracted and scrubbed. Do not reference or repeat their prior content.`
      )
    }

    stablePrefix = prefixSections.join('\n\n')

    const remainingCharBudget = Math.max(240, budget.maxChars - stablePrefix.length - 64)
    const remainingTokenBudget = Math.max(64, budget.maxTokens - estimateTokens(stablePrefix) - 16)

    const recentCandidates = visibleMessages.filter((m) => !includedIdSet.has(m.id) || m.id === triggerMsg?.id)
    const chosenRecent: Array<{ msg: Message; line: string }> = []
    let usedChars = 0
    let usedTokens = 0

    for (let i = recentCandidates.length - 1; i >= 0; i--) {
      const msg = recentCandidates[i]!
      const isTrigger = msg.id === triggerMsg?.id
      if (chosenRecent.length >= budget.maxRecentMessages && !isTrigger) {
        excludedReasons.push({
          messageId: msg.id,
          seq: msg.seq,
          reason: 'budget_evicted_to_summary',
          detail: `Outside maxRecentMessages (${budget.maxRecentMessages})`
        })
        continue
      }
      const line = formatMessageLine(msg, budget.maxMessageChars)
      const lineTokens = estimateTokens(line)
      if (
        chosenRecent.length > 0 &&
        !isTrigger &&
        (usedChars + line.length + 1 > remainingCharBudget || usedTokens + lineTokens > remainingTokenBudget)
      ) {
        excludedReasons.push({
          messageId: msg.id,
          seq: msg.seq,
          reason: 'budget_evicted_to_summary',
          detail: 'Evicted by token/char budget in stateless rebuild'
        })
        continue
      }
      chosenRecent.push({ msg, line })
      usedChars += line.length + 1
      usedTokens += lineTokens
    }
    chosenRecent.reverse()

    const quotedRefs = collectReferencedVisible(chosenRecent.map((c) => c.msg)).filter(
      (ref) => !includedIdSet.has(ref.id) && !chosenRecent.some((c) => c.msg.id === ref.id)
    )

    const suffixSections: string[] = []
    if (quotedRefs.length > 0) {
      const refLines = quotedRefs.map((ref) => {
        const line = formatMessageLine(ref, Math.min(budget.maxMessageChars, 600))
        recordInclusion(ref, 'quoted_reference', line)
        pushTurn(ref, line)
        return line
      })
      suffixSections.push(`Referenced earlier messages:\n${refLines.join('\n')}`)
    }

    if (chosenRecent.length > 0) {
      const recentLines = chosenRecent.map(({ msg, line }) => {
        recordInclusion(msg, msg.id === triggerMsg?.id ? 'trigger' : 'recent_window', line)
        pushTurn(msg, line)
        return line
      })
      suffixSections.push(`Recent discussion:\n${recentLines.join('\n')}`)
    }

    dynamicSuffix = suffixSections.join('\n\n')
    const highestIncludedSeq = includedDetails.reduce((max, item) => Math.max(max, item.seq), effectiveCursorSeq)
    contiguousDeliveredSeq = highestIncludedSeq
  }

  const compiledPrompt = [stablePrefix, dynamicSuffix].filter(Boolean).join('\n\n')
  const totalBytes = utf8ByteLength(compiledPrompt)
  const estimatedTokensVal = estimateTokens(compiledPrompt)
  const duplicateRate = totalBytes > 0 ? Number((duplicateBytes / totalBytes).toFixed(4)) : 0

  // Update deliveredVersions (remove retracted IDs so session rotation starts clean)
  const nextDeliveredVersions: Record<string, number> = requiresSessionRotation ? {} : { ...deliveredVersions }
  for (const retractedId of retractedDeliveredIds) {
    delete nextDeliveredVersions[retractedId]
  }
  for (const inc of includedDetails) {
    const msg = visibleById.get(inc.messageId)
    if (msg) nextDeliveredVersions[msg.id] = msg.version
  }

  // Update deliveredMemoryIds (persisted for stateful sessions; reset on rotation)
  const nextDeliveredMemoryIds = requiresSessionRotation
    ? layer4.authorized.map((m) => m.memoryId)
    : Array.from(new Set([...(cursor.deliveredMemoryIds ?? []), ...layer4.authorized.map((m) => m.memoryId)]))

  // Isolated threads advance ONLY their own `threadCursors[threadId]`, never main `lastProcessedSeq`!
  const nextThreadCursors: Record<string, number> | undefined = isIsolatedThread
    ? { ...(cursor.threadCursors ?? {}), [input.thread!.id]: contiguousDeliveredSeq }
    : cursor.threadCursors
      ? { ...cursor.threadCursors }
      : undefined

  const nextMainSeq = isIsolatedThread ? cursor.lastProcessedSeq : Math.max(cursor.lastProcessedSeq, contiguousDeliveredSeq)
  const lastDeliveredVisible = visibleMessages.find((m) => m.seq === nextMainSeq)

  const nextCursor: BotConversationCursor = {
    conversationId: conversation.id,
    botId: targetBotId,
    lastProcessedSeq: nextMainSeq,
    lastProcessedMessageId: lastDeliveredVisible?.id ?? cursor.lastProcessedMessageId,
    ...(nextThreadCursors ? { threadCursors: nextThreadCursors } : {}),
    providerSessionId: requiresSessionRotation ? undefined : cursor.providerSessionId,
    providerSessionGeneration:
      input.sessionRotated || requiresSessionRotation
        ? cursor.providerSessionGeneration + 1
        : cursor.providerSessionGeneration,
    sessionMode: cursor.sessionMode,
    briefVersionSeen: conversation.briefVersion ?? cursor.briefVersionSeen,
    lastCompiledAtMs: nowMs,
    deliveredVersions: nextDeliveredVersions,
    deliveredMemoryIds: nextDeliveredMemoryIds
  }

  return {
    modeUsed,
    systemPrefix: stablePrefix,
    turns,
    bypassAdapterLocalHistory: modeUsed === 'stateless_prefix_rebuild',
    stablePrefix,
    dynamicSuffix,
    compiledPrompt,
    prefixHash: fnv1aHex(stablePrefix),
    estimatedTokens: estimatedTokensVal,
    totalBytes,
    duplicateBytes,
    duplicateRate,
    includedIds: includedDetails.map((d) => d.messageId),
    includedDetails,
    excludedReasons,
    preservedConstraintIds,
    droppedConstraintIds,
    constraintBudgetExceededWarning,
    requiresSessionRotation,
    retractedDeliveredIds,
    nextCursor,
    layerStats: {
      layer1TotalMessages: orderedMessages.length,
      layer2VisibleMessages: visibleMessages.length,
      layer3IncludedMessages: includedDetails.length,
      layer4AuthorizedMemories: layer4.authorized.length,
      layer4BlockedMemories: layer4.blockedCount
    }
  }
}
