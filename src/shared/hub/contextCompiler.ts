/**
 * Pure, Side-Effect-Free Incremental Context Compiler (v1)
 *
 * Implements 4-layer context isolation:
 *   Layer 1: Complete human chat history (input `messages`)
 *   Layer 2: Agent-visible history (ACL + thread + join-seq + redaction filtered)
 *   Layer 3: Model actual input (stateful delta OR stateless cache-friendly prefix rebuild)
 *   Layer 4: Cross-session long-term memory (strictly opt-in & room-isolated)
 *
 * Guarantees:
 * - Zero unauthorized message leakage (fail-closed ACL evaluation)
 * - Zero silent dropping of human-binding constraints/decisions
 * - Accurate UTF-8 duplicate-byte and token estimation telemetry
 * - Deterministic `stablePrefix` + `prefixHash` for stateless prompt caching
 */

import type {
  BotConversationCursor,
  CompiledContextReport,
  ContextBudget,
  ContextCompileInput,
  ContextCompileMode,
  ContextExclusionEntry,
  ContextInclusionEntry,
  LongTermMemoryRef,
  Message,
  Participant,
  TraceableSummaryEntry,
  VisibilityAcl
} from './types'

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
      // Surrogate pair -> 4 UTF-8 bytes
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

/** Deterministic FNV-1a 32-bit hex hash (zero crypto imports, pure JS). */
export function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/** Safe UTF-16 truncation that never splits a surrogate pair. */
function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars <= 1) return '…'
  let end = maxChars - 1
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end--
  return `${text.slice(0, Math.max(0, end)).trimEnd()}…`
}

/**
 * Fail-closed visibility ACL check for a target bot.
 * Humans are not subject to bot-visibility restrictions; bots only see messages
 * explicitly permitted by `acl`.
 */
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

function formatMessageLine(message: Message, maxChars: number, edited = false): string {
  const editTag = edited ? ` (edited v${message.version})` : ''
  const roleTag = message.authorKind === 'human' ? 'Human' : message.authorKind === 'bot' ? 'Bot' : 'System'
  const header = `[#${message.seq} ${message.authorDisplayName} (${roleTag})${editTag} | id:${message.id}]`
  const refPrefix = message.parentMessageId ? ` (reply->${message.parentMessageId})` : ''
  const bodyCap = Math.max(80, maxChars - header.length - refPrefix.length - 2)
  const body = truncateText(message.text.trim(), bodyCap)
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

function evaluateLayer4Memories(
  conversationId: string,
  memories: readonly LongTermMemoryRef[] | undefined,
  exclusions: ContextExclusionEntry[]
): { authorized: LongTermMemoryRef[]; blockedCount: number } {
  if (!memories?.length) return { authorized: [], blockedCount: 0 }
  const authorized: LongTermMemoryRef[] = []
  let blockedCount = 0
  for (const mem of memories) {
    const sameRoom = mem.sourceConversationId === conversationId
    const allowed =
      mem.explicitlyAuthorized && (mem.scope === 'user_explicit_global' || (mem.scope === 'conversation' && sameRoom))
    if (allowed) {
      authorized.push(mem)
    } else {
      blockedCount++
      exclusions.push({
        messageId: mem.memoryId,
        seq: 0,
        reason: 'cross_room_memory_blocked',
        detail: !mem.explicitlyAuthorized
          ? 'Long-term memory not explicitly authorized'
          : `Memory scoped to conversation ${mem.sourceConversationId}, blocked in ${conversationId}`
      })
    }
  }
  return { authorized, blockedCount }
}

/**
 * Pure v1 incremental context compiler.
 *
 * Given Layer 1 messages, a per-bot cursor, optional traceable summaries, and
 * optional Layer 4 memory refs, computes:
 * - The exact prompt (`stablePrefix` + `dynamicSuffix`)
 * - Observability metrics (`estimatedTokens`, `duplicateBytes`, `duplicateRate`,
 *   `includedIds`, `excludedReasons`, `preservedConstraintIds`, `droppedConstraintIds`)
 * - The advanced `nextCursor` (pure return value; caller persists after delivery)
 */
export function compileContext(input: ContextCompileInput): CompiledContextReport {
  const budget = resolveBudget(input.budget)
  const nowMs = input.nowMs ?? Date.now()
  const { conversation, targetBotId, targetBotName, cursor } = input

  // Sort deterministically by seq ascending (without mutating input array).
  const orderedMessages = [...input.messages].sort((a, b) => a.seq - b.seq)
  const participant: Participant | undefined = input.participants.find(
    (p) => p.principalKind === 'bot' && p.principalId === targetBotId
  )
  const visibleFromSeq = participant?.visibleFromSeq ?? 0

  const excludedReasons: ContextExclusionEntry[] = []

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
    if (msg.seq < visibleFromSeq) {
      excludedReasons.push({
        messageId: msg.id,
        seq: msg.seq,
        reason: 'before_participant_join',
        detail: `Message seq ${msg.seq} precedes participant visibleFromSeq ${visibleFromSeq}`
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

    visibleMessages.push(msg)
    visibleById.set(msg.id, msg)
  }

  // Evaluate Layer 4 long-term memories (default closed across rooms).
  const layer4 = evaluateLayer4Memories(conversation.id, input.longTermMemories, excludedReasons)

  // Determine compilation mode: stateful delta vs stateless prefix rebuild.
  const canUseStatefulDelta =
    cursor.sessionMode === 'stateful' &&
    Boolean(cursor.providerSessionId) &&
    !input.sessionRotated &&
    cursor.lastProcessedSeq > 0

  const modeUsed: ContextCompileMode = canUseStatefulDelta ? 'stateful_delta' : 'stateless_prefix_rebuild'

  // Identify all visible binding constraints/decisions (Layer 2) — NEVER silently dropped!
  const bindingConstraints = visibleMessages.filter(isBindingConstraintMessage)
  const preservedConstraintIds: string[] = []
  const droppedConstraintIds: string[] = []

  // Resolve trigger message (if visible).
  const triggerMsg = input.triggerMessageId ? visibleById.get(input.triggerMessageId) : undefined

  // Collect explicit quoted/replied visible messages referenced by delta/trigger.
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
  const deliveredVersions = cursor.deliveredVersions ?? {}

  const includedDetails: ContextInclusionEntry[] = []
  const includedIdSet = new Set<string>()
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

  let stablePrefix = ''
  let dynamicSuffix = ''

  const activeRoster = input.participants
    .filter((p) => p.status === 'active')
    .map((p) => `@${p.displayName}`)
    .join(', ')

  const activeSummaries = (input.summaries ?? []).filter(
    (s) => s.conversationId === conversation.id && !s.supersededById
  )

  if (modeUsed === 'stateful_delta') {
    // Compact frame — session already holds prior context.
    const prefixParts: string[] = [
      `Conversation: ${conversation.title} (${conversation.kind}) | You are @${targetBotName}.`
    ]
    if (conversation.brief && cursor.briefVersionSeen !== conversation.briefVersion) {
      prefixParts.push(`Updated brief (v${conversation.briefVersion ?? 1}): ${conversation.brief}`)
    }
    stablePrefix = prefixParts.join('\n')

    // Select strictly unseen messages (seq > cursor.lastProcessedSeq) + edited older messages.
    const deltaMessages: Array<{ msg: Message; edited: boolean }> = []
    for (const msg of visibleMessages) {
      if (msg.seq > cursor.lastProcessedSeq) {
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
            detail: `Already processed by stateful session at cursor seq ${cursor.lastProcessedSeq}`
          })
        }
      }
    }

    // Track binding constraints: earlier constraints are already in session; new ones are in delta.
    for (const c of bindingConstraints) {
      preservedConstraintIds.push(c.id)
    }

    const deltaOnlyMsgs = deltaMessages.map((d) => d.msg)
    const quotedRefs = collectReferencedVisible(triggerMsg ? [...deltaOnlyMsgs, triggerMsg] : deltaOnlyMsgs).filter(
      (ref) => !deltaOnlyMsgs.some((d) => d.id === ref.id)
    )

    const suffixSections: string[] = []
    if (quotedRefs.length > 0) {
      const refLines = quotedRefs.map((ref) => {
        const line = formatMessageLine(ref, Math.min(budget.maxMessageChars, 600))
        recordInclusion(ref, 'quoted_reference', line)
        return line
      })
      suffixSections.push(`Referenced earlier messages:\n${refLines.join('\n')}`)
    }

    if (deltaMessages.length > 0) {
      const deltaLines: string[] = []
      let usedChars = stablePrefix.length + suffixSections.join('\n\n').length
      for (const { msg, edited } of deltaMessages) {
        const line = formatMessageLine(msg, budget.maxMessageChars, edited)
        const isConstraint = isBindingConstraintMessage(msg)
        const isTrigger = msg.id === triggerMsg?.id
        if (!isConstraint && !isTrigger && usedChars + line.length + 1 > budget.maxChars) {
          excludedReasons.push({
            messageId: msg.id,
            seq: msg.seq,
            reason: 'budget_evicted_to_summary',
            detail: 'Exceeded per-turn delta char budget'
          })
          continue
        }
        deltaLines.push(line)
        usedChars += line.length + 1
        recordInclusion(msg, isTrigger ? 'trigger' : edited ? 'edited_delta' : 'delta', line)
      }
      if (deltaLines.length > 0) {
        suffixSections.push(`New messages since seq #${cursor.lastProcessedSeq}:\n${deltaLines.join('\n')}`)
      }
    }

    if (layer4.authorized.length > 0) {
      suffixSections.push(
        `Authorized long-term memory:\n${layer4.authorized.map((m) => `- [mem:${m.memoryId}] ${m.text}`).join('\n')}`
      )
    }

    dynamicSuffix = suffixSections.join('\n\n')
  } else {
    // --- Stateless / Session-Rotated Cache-Friendly Prefix Rebuild ---
    // Stable Prefix: Conversation identity + Brief + ALL human-binding constraints + Traceable Summaries + Layer 4
    const prefixSections: string[] = [
      [
        `Conversation: ${conversation.title} (${conversation.kind}) | You are @${targetBotName}.`,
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

    // Protected Human-Binding Constraints & Decisions (NEVER silently dropped!)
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
      prefixSections.push(`Binding constraints & decisions (must preserve):\n${constraintLines.join('\n')}`)
    }

    // Traceable summaries covering earlier turns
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

    stablePrefix = prefixSections.join('\n\n')

    // Dynamic Suffix: Bounded recent window (tail-first) + explicit quotes + trigger
    const remainingCharBudget = Math.max(240, budget.maxChars - stablePrefix.length - 64)
    const remainingTokenBudget = Math.max(64, budget.maxTokens - estimateTokens(stablePrefix) - 16)

    // Exclude messages already emitted verbatim in Binding Constraints from duplicating inside Recent Window
    // unless it is the current trigger message.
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

    // Ensure any explicitly quoted older visible messages referenced by chosen recent messages are included.
    const quotedRefs = collectReferencedVisible(chosenRecent.map((c) => c.msg)).filter(
      (ref) => !includedIdSet.has(ref.id) && !chosenRecent.some((c) => c.msg.id === ref.id)
    )

    const suffixSections: string[] = []
    if (quotedRefs.length > 0) {
      const refLines = quotedRefs.map((ref) => {
        const line = formatMessageLine(ref, Math.min(budget.maxMessageChars, 600))
        recordInclusion(ref, 'quoted_reference', line)
        return line
      })
      suffixSections.push(`Referenced earlier messages:\n${refLines.join('\n')}`)
    }

    if (chosenRecent.length > 0) {
      const recentLines = chosenRecent.map(({ msg, line }) => {
        recordInclusion(msg, msg.id === triggerMsg?.id ? 'trigger' : 'recent_window', line)
        return line
      })
      suffixSections.push(`Recent discussion:\n${recentLines.join('\n')}`)
    }

    dynamicSuffix = suffixSections.join('\n\n')
  }

  const compiledPrompt = [stablePrefix, dynamicSuffix].filter(Boolean).join('\n\n')
  const totalBytes = utf8ByteLength(compiledPrompt)
  const estimatedTokensVal = estimateTokens(compiledPrompt)
  const duplicateRate = totalBytes > 0 ? Number((duplicateBytes / totalBytes).toFixed(4)) : 0

  // Advance cursor (pure output)
  const highestVisibleSeq = visibleMessages.length > 0 ? visibleMessages[visibleMessages.length - 1]!.seq : cursor.lastProcessedSeq
  const nextDeliveredVersions: Record<string, number> = { ...(cursor.deliveredVersions ?? {}) }
  for (const inc of includedDetails) {
    const msg = visibleById.get(inc.messageId)
    if (msg) nextDeliveredVersions[msg.id] = msg.version
  }

  const nextCursor: BotConversationCursor = {
    conversationId: conversation.id,
    botId: targetBotId,
    lastProcessedSeq: Math.max(cursor.lastProcessedSeq, highestVisibleSeq),
    lastProcessedMessageId:
      visibleMessages.length > 0 ? visibleMessages[visibleMessages.length - 1]!.id : cursor.lastProcessedMessageId,
    providerSessionId: cursor.providerSessionId,
    providerSessionGeneration: input.sessionRotated
      ? cursor.providerSessionGeneration + 1
      : cursor.providerSessionGeneration,
    sessionMode: cursor.sessionMode,
    briefVersionSeen: conversation.briefVersion ?? cursor.briefVersionSeen,
    lastCompiledAtMs: nowMs,
    deliveredVersions: nextDeliveredVersions
  }

  return {
    modeUsed,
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
