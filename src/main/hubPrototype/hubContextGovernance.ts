/**
 * Hub-Side Incremental Context Compiler, Per-Bot Cursor, Traceable RoomMemory
 * & Error-Recovery Governance Engine (RHEA-668 / Item #3).
 *
 * Bridges `HubStore` (DM & Group conversations) with the pure 4-layer
 * `compileContext()` engine (`src/shared/hub/contextCompiler.ts`):
 * 1. Maintains an independent persisted `BotConversationCursor` per
 *    `(tenantId, conversationId, botRouteKey)` — advancing ONLY on verified
 *    delivery success (never advancing past failed/timed-out/offline turns).
 * 2. Deterministically builds and persists traceable `RoomMemory`
 *    (`PersistedHubRoomMemory`) with exact `sourceMessageIds`, `coveredSeqRange`,
 *    `version`, and Layer-2 `VisibilityAcl` inheritance (zero silent dropping of
 *    human constraints/decisions; automatic invalidation on edit/retraction;
 *    human inspection & correction support).
 * 3. Eliminates mutual-reply / nested-quote context accumulation via
 *    `stripAccumulatedQuotedText` + already-delivered reference dedup.
 * 4. Produces provider-ready structured turns (`geminiHistory`, `openAiHistory`,
 *    `systemPrefix`) for `CloudConnectorRuntime` so both DM and Group chats use
 *    incremental compiled context instead of raw `slice(-24)` replay.
 */

import {
  compileContext,
  stripAccumulatedQuotedText
} from '../../shared/hub/contextCompiler.ts'
import {
  formatBotRouteKey,
  getDefaultPlatformCapabilities,
  supportsStatefulCursorForCapability,
  type AdapterCapabilitySnapshot,
  type BotConversationCursor,
  type CompiledContextReport,
  type ContextBudget,
  type Conversation,
  type HubPlatformId,
  type Message,
  type MessageReference,
  type MessageTag,
  type Participant,
  type TraceableSummaryEntry,
  type VisibilityAcl
} from '../../shared/hub/types.ts'
import type { GeminiContent } from '../gemini/geminiHttpCore.ts'
import {
  HubError,
  type HubMessage,
  type MessageVisibility,
  type RequestContext
} from './contract.ts'
import type { HubStore } from './eventStore.ts'
import type { PersistedHubRoomMemory } from './security.ts'

const DECISION_PREFIX_RE =
  /^(?:\[(?:DECISION|DECIDED|AGREED|决定|决策)\][\s:：-]*|(?:Decision|Decided|Agreed|Conclusion|决定|决策|结论)\s*[:：]\s*)/iu
const CONSTRAINT_PREFIX_RE =
  /^(?:\[(?:CONSTRAINT|REQUIREMENT|RULE|INVARIANT|约束|限制|要求)\][\s:：-]*|(?:Constraint|Requirement|Rule|Invariant|约束|限制|要求)\s*[:：]\s*)/iu
const HUMAN_CONSTRAINT_RE =
  /^(?:Must\b|Do not\b|Don't\b|Never\b|Always\b|Keep\b|Preserve\b|Required\b|Remember\b|Please\s+remember\b|必须|不要|禁止|务必|保持|请记住|记住|请保存|保存)|(?:请记住|记住|保存(?:你的|我的|这个|以下)?(?:随机)?(?:代号|暗语|暗号|口令|编号|设定)|我的代号|你的代号|随机代号|代号|暗语|暗号|口令|\bremember\b|\bcodename\b|\bpassphrase\b|\bsecret\s+code\b)/iu
const URL_RE = /\bhttps?:\/\/[^\s<>"'`()\[\]，。！？；、：]+/giu
const FILE_REF_RE =
  /(?:^|[\s`('"])((?:src|docs|tests|scripts|ios|android|rust)\/[\w./@-]+(?::\d+(?:-\d+)?)?)/g

export interface BotContextRecoveryState {
  readonly conversationId: string
  readonly botRouteKey: string
  readonly pendingFromSeq: number
  readonly errorCode: string
  readonly errorMessage: string
  readonly retryable: boolean
  readonly recoveryAction: 'retry_turn' | 'wait_desktop_node' | 'reauthorize_connector' | 'manual_review'
  readonly resumeCursor: string
  readonly failedAtMs: number
}

export interface CompiledHubTurnPackage {
  readonly conversationId: string
  readonly botRouteKey: string
  readonly providerId: HubPlatformId
  readonly report: CompiledContextReport
  readonly roomMemory: PersistedHubRoomMemory
  readonly systemPrefix: string
  readonly geminiHistory: GeminiContent[]
  readonly openAiHistory: Array<{ role: 'user' | 'assistant'; content: string }>
  readonly effectiveUserPrompt: string
  readonly pendingRecovery?: BotContextRecoveryState
}

export interface CorrectRoomMemoryInput {
  readonly entryId?: string
  readonly correctionNote?: string
  readonly humanVerified?: boolean
  readonly humanNotes?: string
}

export interface CompileTurnForBotInput {
  readonly conversationId: string
  readonly botRouteKey: string
  readonly botDisplayName: string
  readonly providerId: HubPlatformId
  readonly currentPrompt?: string
  readonly triggerMessageId?: string
  readonly replyToMessageId?: string
  readonly providerSessionId?: string
  readonly sessionRotated?: boolean
  readonly adapterCapabilities?: AdapterCapabilitySnapshot
  readonly budget?: Partial<ContextBudget>
  readonly extraBotReplyMessageIds?: ReadonlySet<string>
}

function hubVisibilityToAcl(vis: MessageVisibility): VisibilityAcl {
  if (vis.mode === 'all') return { scope: 'all' }
  if (vis.allowedParticipantIds.length === 0) return { scope: 'human_only' }
  return {
    scope: 'allowlist',
    allowedBotIds: [...vis.allowedParticipantIds]
  }
}

function sanitizePublicUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim().replace(/[.,;:!?，。；：！？、]+$/u, ''))
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return null
  }
}

function detectMessageTagsAndPriority(msg: HubMessage): {
  tags: MessageTag[]
  constraintPriority?: 'human_binding' | 'bot_proposed'
} {
  const tags: MessageTag[] = []
  const cleaned = stripAccumulatedQuotedText(msg.text, Boolean(msg.replyToMessageId || msg.parentMessageId))
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, '').trim()
    if (!line) continue
    if (CONSTRAINT_PREFIX_RE.test(line) || (msg.authorKind === 'human' && HUMAN_CONSTRAINT_RE.test(line))) {
      if (!tags.includes('constraint')) tags.push('constraint')
    } else if (DECISION_PREFIX_RE.test(line)) {
      if (!tags.includes('decision')) tags.push('decision')
    }
  }
  const hasBinding = tags.includes('constraint') || tags.includes('decision')
  if (!hasBinding) return { tags }
  return {
    tags,
    constraintPriority: msg.authorKind === 'human' ? 'human_binding' : 'bot_proposed'
  }
}

function extractRoomMemoryEntriesForMessage(
  conversationId: string,
  msg: HubMessage
): {
  entries: TraceableSummaryEntry[]
  artifacts: PersistedHubRoomMemory['artifactRefs']
} {
  const entries: TraceableSummaryEntry[] = []
  const artifacts: PersistedHubRoomMemory['artifactRefs'] = []
  if (msg.status === 'deleted' || !msg.text.trim()) {
    return { entries, artifacts }
  }

  const acl = hubVisibilityToAcl(msg.visibility)
  const source: 'human' | 'bot' = msg.authorKind === 'human' ? 'human' : 'bot'
  const cleanText = stripAccumulatedQuotedText(
    msg.text,
    Boolean(msg.replyToMessageId || msg.parentMessageId)
  )

  let lineIdx = 0
  for (const rawLine of cleanText.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, '').trim()
    if (!line || line.startsWith('```')) continue
    lineIdx += 1

    const cMatch = CONSTRAINT_PREFIX_RE.exec(line)
    const dMatch = cMatch ? null : DECISION_PREFIX_RE.exec(line)
    let kind: 'constraint' | 'decision' | null = null
    let body = ''
    if (cMatch) {
      kind = 'constraint'
      body = line.slice(cMatch[0].length).trim()
    } else if (dMatch) {
      kind = 'decision'
      body = line.slice(dMatch[0].length).trim()
    } else if (source === 'human' && HUMAN_CONSTRAINT_RE.test(line)) {
      kind = 'constraint'
      body = line
    }

    if (kind && body.length >= 2) {
      entries.push({
        id: `rm_${kind}_${msg.messageId}_${lineIdx}`,
        conversationId,
        kind,
        source,
        text: body.slice(0, 260),
        sourceMessageIds: [msg.messageId],
        coveredSeqRange: [msg.seq, msg.seq],
        visibility: acl,
        shareableOnJoin: acl.scope === 'all' && source === 'human',
        immutableChunk: true,
        version: msg.version,
        updatedAtMs: msg.updatedAtMs
      })
    }
  }

  // Deterministic traceable digest item for substantive turns that aren't purely constraints
  if (entries.length === 0 && cleanText.length >= 12) {
    const summaryText = cleanText.replace(/\s+/g, ' ').slice(0, 180)
    entries.push({
      id: `rm_summary_${msg.messageId}`,
      conversationId,
      kind: 'summary',
      source,
      text: `${msg.authorId}: ${summaryText}`,
      sourceMessageIds: [msg.messageId],
      coveredSeqRange: [msg.seq, msg.seq],
      visibility: acl,
      shareableOnJoin: false,
      immutableChunk: true,
      version: msg.version,
      updatedAtMs: msg.updatedAtMs
    })
  }

  // Extract sanitized URL and workspace-relative file references (never local /Users/... paths)
  const seenRefs = new Set<string>()
  for (const m of cleanText.matchAll(URL_RE)) {
    const safeUrl = sanitizePublicUrl(m[0])
    if (safeUrl && !seenRefs.has(safeUrl)) {
      seenRefs.add(safeUrl)
      artifacts.push({
        ref: safeUrl.slice(0, 180),
        kind: 'url',
        authorId: msg.authorId,
        messageId: msg.messageId,
        seq: msg.seq,
        visibility: msg.visibility
      })
    }
  }
  for (const m of cleanText.matchAll(FILE_REF_RE)) {
    const ref = m[1]?.trim()
    if (ref && !seenRefs.has(ref)) {
      seenRefs.add(ref)
      artifacts.push({
        ref: ref.slice(0, 180),
        kind: 'file',
        authorId: msg.authorId,
        messageId: msg.messageId,
        seq: msg.seq,
        visibility: msg.visibility
      })
    }
  }

  return { entries, artifacts }
}

function classifyRecoveryAction(errorCode: string): {
  retryable: boolean
  recoveryAction: BotContextRecoveryState['recoveryAction']
} {
  if (errorCode === 'EXECUTION_NODE_OFFLINE') {
    return { retryable: true, recoveryAction: 'wait_desktop_node' }
  }
  if (errorCode === 'UPSTREAM_HTTP_401' || errorCode === 'UPSTREAM_HTTP_403' || errorCode === 'REVOKED') {
    return { retryable: false, recoveryAction: 'reauthorize_connector' }
  }
  if (
    errorCode === 'UPSTREAM_TIMEOUT' ||
    errorCode === 'UPSTREAM_HTTP_429' ||
    errorCode === 'UPSTREAM_HTTP_5XX' ||
    errorCode === 'UPSTREAM_UNAVAILABLE' ||
    errorCode === 'TASK_TIMEOUT'
  ) {
    return { retryable: true, recoveryAction: 'retry_turn' }
  }
  return { retryable: false, recoveryAction: 'manual_review' }
}

export class HubContextGovernanceEngine {
  readonly store: HubStore
  private readonly now: () => number
  private readonly sentTextByBotConv = new Map<string, Record<string, string>>()
  private readonly recoveryByBotConv = new Map<string, BotContextRecoveryState>()

  constructor(options: { store: HubStore; now?: () => number }) {
    this.store = options.store
    this.now = options.now ?? (() => Date.now())
  }

  private botConvKey(tenantId: string, conversationId: string, botRouteKey: string): string {
    return `${tenantId}::${conversationId}::${botRouteKey}`
  }

  /**
   * Synchronizes and persists deterministic, source-traceable `RoomMemory` for a conversation.
   * Automatically invalidates entries belonging to edited/retracted messages while retaining
   * valid human verification & correction notes on unchanged active entries.
   */
  syncRoomMemory(ctx: RequestContext, conversationId: string): PersistedHubRoomMemory {
    const snap = this.store.getConversationSnapshot(ctx, conversationId)
    const existing = this.store.getPersistedRoomMemory(ctx, conversationId)

    const existingAnnotationsById = new Map<
      string,
      { text: string; humanVerified?: boolean; humanCorrectionNote?: string; version: number }
    >()
    for (const entry of existing?.entries ?? []) {
      if (entry.humanVerified || entry.humanCorrectionNote) {
        existingAnnotationsById.set(entry.id, {
          text: entry.text,
          humanVerified: entry.humanVerified,
          humanCorrectionNote: entry.humanCorrectionNote,
          version: entry.version
        })
      }
    }

    const entries: TraceableSummaryEntry[] = []
    const artifactRefs: PersistedHubRoomMemory['artifactRefs'] = []
    let foldedCount = 0

    for (const msg of snap.messages) {
      if (msg.status === 'deleted') continue
      const extracted = extractRoomMemoryEntriesForMessage(conversationId, msg)
      if (extracted.entries.length > 0 || extracted.artifacts.length > 0) {
        foldedCount += 1
      }
      for (const entry of extracted.entries) {
        const prev = existingAnnotationsById.get(entry.id)
        if (prev && prev.text === entry.text) {
          entries.push({
            ...entry,
            version: Math.max(entry.version, prev.version),
            ...(prev.humanVerified ? { humanVerified: true } : {}),
            ...(prev.humanCorrectionNote ? { humanCorrectionNote: prev.humanCorrectionNote } : {})
          })
        } else {
          entries.push(entry)
        }
      }
      artifactRefs.push(...extracted.artifacts)
    }

    const memory: PersistedHubRoomMemory = {
      version: (existing?.version ?? 0) + 1,
      conversationId,
      coveredSeq: snap.conversation.latestSeq,
      foldedCount,
      entries: entries.slice(-160),
      artifactRefs: artifactRefs.slice(-192),
      ...(existing?.humanNotes ? { humanNotes: existing.humanNotes } : {}),
      updatedAtMs: this.now()
    }

    return this.store.savePersistedRoomMemory(ctx, conversationId, memory)
  }

  /**
   * Allows a human participant to inspect, verify, or attach a traceable correction note
   * to a `RoomMemory` entry or conversation-level human notes without erasing source provenance.
   */
  correctRoomMemory(
    ctx: RequestContext,
    conversationId: string,
    input: CorrectRoomMemoryInput
  ): PersistedHubRoomMemory {
    const current = this.syncRoomMemory(ctx, conversationId)
    let updatedEntries = current.entries

    if (input.entryId) {
      const idx = current.entries.findIndex((e) => e.id === input.entryId)
      if (idx < 0) {
        throw new HubError('NOT_FOUND', `RoomMemory entry not found: ${input.entryId}`, 404)
      }
      updatedEntries = current.entries.map((entry, i) => {
        if (i !== idx) return entry
        return {
          ...entry,
          version: entry.version + 1,
          ...(input.humanVerified !== undefined ? { humanVerified: input.humanVerified } : {}),
          ...(input.correctionNote !== undefined
            ? { humanCorrectionNote: input.correctionNote.trim() || undefined }
            : {}),
          updatedAtMs: this.now()
        }
      })
    }

    const next: PersistedHubRoomMemory = {
      ...current,
      version: current.version + 1,
      entries: updatedEntries,
      ...(input.humanNotes !== undefined
        ? { humanNotes: input.humanNotes.trim() || undefined }
        : {}),
      updatedAtMs: this.now()
    }
    return this.store.savePersistedRoomMemory(ctx, conversationId, next)
  }

  /**
   * Compiles incremental context for a specific Bot in a DM or Group conversation using
   * `compileContext()` + that Bot's persisted independent cursor + synced `RoomMemory`.
   *
   * Does NOT advance the persisted cursor yet — caller MUST invoke `commitBotTurnSuccess()`
   * only after upstream delivery succeeds (or `recordBotTurnFailure()` on error).
   */
  compileTurnForBot(ctx: RequestContext, input: CompileTurnForBotInput): CompiledHubTurnPackage {
    const tenantId = ctx.tenantId?.trim() || 'default'
    const snap = this.store.getConversationSnapshot(ctx, input.conversationId)
    const roomMemory = this.syncRoomMemory(ctx, input.conversationId)

    const caps = input.adapterCapabilities ?? getDefaultPlatformCapabilities(input.providerId)
    const supportsStateful = supportsStatefulCursorForCapability(caps)

    const persistedCursor = this.store.getBotConversationCursor(
      ctx,
      input.conversationId,
      input.botRouteKey
    )
    const baseCursor: BotConversationCursor = persistedCursor
      ? {
          ...persistedCursor,
          ...(input.providerSessionId ? { providerSessionId: input.providerSessionId } : {}),
          sessionMode: supportsStateful ? 'stateful' : caps.sessionPersistence
        }
      : {
          conversationId: input.conversationId,
          botId: input.botRouteKey,
          lastProcessedSeq: 0,
          ...(input.providerSessionId ? { providerSessionId: input.providerSessionId } : {}),
          providerSessionGeneration: 1,
          sessionMode: supportsStateful ? 'stateful' : caps.sessionPersistence
        }

    const participants: Participant[] = snap.conversation.participants.map((p) => ({
      id: p.participantId,
      conversationId: snap.conversation.conversationId,
      principalKind: p.kind,
      principalId: p.participantId,
      displayName: p.displayName,
      role: p.role,
      status: p.leftAtMs ? 'left' : p.muted ? 'muted' : 'active',
      ...(p.platformId ? { platformId: p.platformId as HubPlatformId } : {}),
      ...(p.accountId ? { accountId: p.accountId } : {}),
      joinedAtMs: p.joinedAtMs,
      joinedAtSeq: 1,
      canSend: !p.muted && !p.leftAtMs,
      visibleFromSeq: 1
    }))

    if (!participants.some((p) => p.principalId === input.botRouteKey)) {
      participants.push({
        id: input.botRouteKey,
        conversationId: snap.conversation.conversationId,
        principalKind: 'bot',
        principalId: input.botRouteKey,
        displayName: input.botDisplayName,
        role: 'bot',
        status: 'active',
        platformId: input.providerId,
        joinedAtMs: snap.conversation.createdAtMs,
        joinedAtSeq: 1,
        canSend: true,
        visibleFromSeq: 1
      })
    }

    const conversation: Conversation = {
      id: snap.conversation.conversationId,
      tenantId: snap.conversation.tenantId,
      accountId: snap.conversation.accountId,
      kind: snap.conversation.kind,
      title: snap.conversation.title,
      status: 'active',
      createdBy: snap.conversation.createdBy,
      createdAtMs: snap.conversation.createdAtMs,
      updatedAtMs: snap.conversation.updatedAtMs,
      lastSeq: snap.conversation.latestSeq,
      defaultVisibility: { scope: 'all' },
      governance: {
        maxBotTurnsPerTrigger: 6,
        maxBotMessagesPerMinute: 12,
        allowBotHandoffs: true,
        humanStopped: false,
        isolateUntrustedBotPrompts: true
      },
      pinnedMessageIds: [],
      ...(roomMemory.humanNotes
        ? { brief: roomMemory.humanNotes, briefVersion: roomMemory.version }
        : {})
    }

    const ownBotIdSegment = input.botRouteKey.split('::').pop()?.toLowerCase() ?? ''
    const messages: Message[] = snap.messages.map((m) => {
      const meta = m.metadata
      const metaBotId =
        typeof meta?.['botId'] === 'string' && meta['botId'].trim()
          ? meta['botId'].trim()
          : typeof meta?.['targetBotId'] === 'string' && meta['targetBotId'].trim()
            ? meta['targetBotId'].trim()
            : undefined
      const hasPersistedBotMeta =
        Boolean(
          typeof meta?.['sourceConnectorId'] === 'string' && meta['sourceConnectorId'].trim()
        ) ||
        Boolean(metaBotId) ||
        meta?.['kind'] === 'delegation_result' ||
        meta?.['kind'] === 'friend_dm_reply' ||
        meta?.['kind'] === 'parallel_delegation_batch'
      const isBotAuthor =
        m.authorKind === 'bot' ||
        Boolean(m.authorRoute) ||
        hasPersistedBotMeta ||
        Boolean(input.extraBotReplyMessageIds?.has(m.messageId))
      const authorKind = isBotAuthor ? 'bot' : 'human'
      const resolvedBotAuthorId =
        m.authorKind === 'bot'
          ? m.authorId
          : m.authorRoute
            ? formatBotRouteKey(m.authorRoute)
            : metaBotId && ownBotIdSegment && metaBotId.toLowerCase() === ownBotIdSegment
              ? input.botRouteKey
              : metaBotId
                ? `legacy-bot::${metaBotId}`
                : input.botRouteKey
      const authorDisplayName = isBotAuthor
        ? m.authorDisplayName ??
          snap.conversation.participants.find(
            (p) =>
              p.kind === 'bot' &&
              (p.participantId === resolvedBotAuthorId || (metaBotId && p.route?.botId === metaBotId))
          )?.displayName ??
          input.botDisplayName
        : snap.conversation.participants.find((p) => p.participantId === m.authorId)?.displayName ??
          m.authorId
      const { tags, constraintPriority } =
        m.status === 'deleted' ? { tags: [] as MessageTag[], constraintPriority: undefined } : detectMessageTagsAndPriority(m)
      const references: MessageReference[] = []
      if (m.replyToMessageId) {
        references.push({ kind: 'reply', targetMessageId: m.replyToMessageId })
      }
      if (m.parentMessageId && m.parentMessageId !== m.replyToMessageId) {
        references.push({ kind: 'quote', targetMessageId: m.parentMessageId })
      }
      return {
        id: m.messageId,
        conversationId: m.conversationId,
        seq: m.seq,
        ...(m.threadId ? { threadId: m.threadId } : {}),
        ...(m.replyToMessageId
          ? { parentMessageId: m.replyToMessageId }
          : m.parentMessageId
            ? { parentMessageId: m.parentMessageId }
            : {}),
        kind: 'text',
        authorKind,
        authorId: isBotAuthor ? resolvedBotAuthorId : m.authorId,
        authorDisplayName,
        ...(isBotAuthor ? { platformId: input.providerId } : {}),
        version: m.version,
        text: m.status === 'deleted' ? '' : m.text,
        ...(references.length > 0 ? { references } : {}),
        visibility: hubVisibilityToAcl(m.visibility),
        ...(tags.length > 0 ? { tags } : {}),
        ...(constraintPriority ? { constraintPriority } : {}),
        idempotencyKey: m.audit.idempotencyKey ?? m.messageId,
        ...(m.status === 'deleted'
          ? {
              redaction: {
                deletedAtMs: m.deletedAtMs ?? m.updatedAtMs,
                deletedBy: m.deletedBy ?? m.authorId,
                mode: 'retracted',
                auditHash: m.audit.contentSha256
              }
            }
          : {}),
        createdAtMs: m.createdAtMs,
        updatedAtMs: m.updatedAtMs
      }
    })

    const key = this.botConvKey(tenantId, input.conversationId, input.botRouteKey)
    const previouslySent = this.sentTextByBotConv.get(key) ?? {}

    const report = compileContext({
      conversation,
      targetBotId: input.botRouteKey,
      targetBotName: input.botDisplayName,
      participants,
      messages,
      summaries: roomMemory.entries,
      cursor: baseCursor,
      adapterCapabilities: caps,
      ...(input.triggerMessageId ? { triggerMessageId: input.triggerMessageId } : {}),
      ...(input.sessionRotated ? { sessionRotated: true } : {}),
      ...(input.budget ? { budget: input.budget } : {}),
      previouslySentTextById: previouslySent,
      nowMs: this.now()
    })

    // Convert compiled turns into alternating Gemini / OpenAI history excluding duplicate trailing currentPrompt.
    // For 1:1 DMs, pass clean quote-deduplicated body text (no noisy `[#seq Author]` wrapper);
    // for group chats, preserve the speaker-attributed compiled line.
    const currentPromptClean = input.currentPrompt?.trim()
    const messagesById = new Map(messages.map((m) => [m.id, m]))
    const isDm = snap.conversation.kind === 'dm'
    const triggerMsgObj = input.triggerMessageId ? messagesById.get(input.triggerMessageId) : undefined
    const effectiveReplyFocusId =
      !isDm
        ? (input.replyToMessageId ?? triggerMsgObj?.parentMessageId)
        : undefined
    const replyFocusTarget = effectiveReplyFocusId ? messagesById.get(effectiveReplyFocusId) : undefined

    const renderedTurns: Array<{ role: 'user' | 'assistant'; content: string }> = []
    const includedTurnMsgIds = new Set<string>()
    for (const turn of report.turns) {
      const singleSrc = turn.sourceMessageIds.length === 1 ? messagesById.get(turn.sourceMessageIds[0]!) : undefined

      // G4 group reply-scope guard: when the trigger explicitly replies to an earlier message
      // (e.g. G4 replying to G2), do NOT feed intervening unanswered/unrelated group messages
      // (such as G3) as pending user instruction turns to this Bot!
      if (replyFocusTarget && singleSrc && singleSrc.id !== replyFocusTarget.id && singleSrc.id !== triggerMsgObj?.id) {
        const isBetweenReplyTargetAndTrigger =
          singleSrc.seq > replyFocusTarget.seq &&
          (triggerMsgObj ? singleSrc.seq < triggerMsgObj.seq : true)
        const isBinding = Boolean(
          singleSrc.constraintPriority === 'human_binding' ||
            (singleSrc.authorKind === 'human' &&
              singleSrc.tags?.some((t) => t === 'constraint' || t === 'decision'))
        )
        const isOwnReply = singleSrc.authorKind === 'bot' && singleSrc.authorId === input.botRouteKey
        if (isBetweenReplyTargetAndTrigger && !isBinding && !isOwnReply) {
          continue
        }
      }

      let text = turn.content
      if (isDm && singleSrc) {
        text = stripAccumulatedQuotedText(
          singleSrc.text,
          Boolean(singleSrc.parentMessageId || singleSrc.references?.length)
        )
      }
      if (singleSrc) includedTurnMsgIds.add(singleSrc.id)
      renderedTurns.push({
        role: turn.role === 'assistant' ? 'assistant' : 'user',
        content: text
      })
    }

    // Ensure the explicitly referenced group reply target (e.g. G2) is ALWAYS present in history
    if (replyFocusTarget && !replyFocusTarget.redaction && !includedTurnMsgIds.has(replyFocusTarget.id)) {
      const refRole: 'user' | 'assistant' =
        replyFocusTarget.authorKind === 'bot' && replyFocusTarget.authorId === input.botRouteKey
          ? 'assistant'
          : 'user'
      renderedTurns.push({
        role: refRole,
        content: `[#${replyFocusTarget.seq} ${replyFocusTarget.authorDisplayName} | id:${replyFocusTarget.id}] ${replyFocusTarget.text}`
      })
    }

    if (
      currentPromptClean &&
      renderedTurns.length > 0 &&
      renderedTurns[renderedTurns.length - 1]!.role === 'user' &&
      (renderedTurns[renderedTurns.length - 1]!.content === currentPromptClean ||
        renderedTurns[renderedTurns.length - 1]!.content.includes(currentPromptClean))
    ) {
      renderedTurns.pop()
    }

    const geminiHistory: GeminiContent[] = []
    const openAiHistory: Array<{ role: 'user' | 'assistant'; content: string }> = []

    for (const turn of renderedTurns) {
      const geminiRole: 'user' | 'model' = turn.role === 'assistant' ? 'model' : 'user'
      const prevGem = geminiHistory[geminiHistory.length - 1]
      if (prevGem && prevGem.role === geminiRole) {
        prevGem.parts.push({ text: turn.content })
      } else {
        geminiHistory.push({ role: geminiRole, parts: [{ text: turn.content }] })
      }
      openAiHistory.push({ role: turn.role, content: turn.content })
    }
    while (geminiHistory.length > 0 && geminiHistory[0]!.role !== 'user') {
      geminiHistory.shift()
    }

    const pendingRecovery = this.recoveryByBotConv.get(key)
    const effectiveUserPrompt =
      currentPromptClean && report.modeUsed === 'stateful_delta' && report.dynamicSuffix
        ? `${report.dynamicSuffix}\n\nCurrent request:\n${currentPromptClean}`
        : currentPromptClean || report.compiledPrompt

    return {
      conversationId: input.conversationId,
      botRouteKey: input.botRouteKey,
      providerId: input.providerId,
      report,
      roomMemory,
      systemPrefix: report.systemPrefix,
      geminiHistory,
      openAiHistory,
      effectiveUserPrompt,
      ...(pendingRecovery ? { pendingRecovery } : {})
    }
  }

  /**
   * Commits the Bot's incremented cursor ONLY after upstream delivery succeeded,
   * recording delivered text fingerprints and clearing any prior recovery error state.
   */
  commitBotTurnSuccess(
    ctx: RequestContext,
    compiled: CompiledHubTurnPackage,
    opts?: { providerSessionId?: string }
  ): BotConversationCursor {
    const tenantId = ctx.tenantId?.trim() || 'default'
    const key = this.botConvKey(tenantId, compiled.conversationId, compiled.botRouteKey)
    const snap = this.store.getConversationSnapshot(ctx, compiled.conversationId)
    const byId = new Map(snap.messages.map((m) => [m.messageId, m]))
    const sentMap = { ...(this.sentTextByBotConv.get(key) ?? {}) }
    for (const id of compiled.report.includedIds) {
      const found = byId.get(id)
      if (found && found.status === 'active') {
        sentMap[id] = found.text
      }
    }
    this.sentTextByBotConv.set(key, sentMap)
    this.recoveryByBotConv.delete(key)

    const nextCursor: BotConversationCursor = {
      ...compiled.report.nextCursor,
      ...(opts?.providerSessionId ? { providerSessionId: opts.providerSessionId } : {}),
      lastCompiledAtMs: this.now()
    }
    return this.store.saveBotConversationCursor(
      ctx,
      compiled.conversationId,
      compiled.botRouteKey,
      nextCursor
    )
  }

  /**
   * Records a structured error-recovery checkpoint WITHOUT advancing the Bot's cursor,
   * ensuring the next retry re-compiles from the exact undelivered sequence number.
   */
  recordBotTurnFailure(
    ctx: RequestContext,
    compiled: CompiledHubTurnPackage,
    errorCode: string,
    errorMessage: string
  ): BotContextRecoveryState {
    const tenantId = ctx.tenantId?.trim() || 'default'
    const key = this.botConvKey(tenantId, compiled.conversationId, compiled.botRouteKey)
    const snap = this.store.getConversationSnapshot(ctx, compiled.conversationId)
    const persisted = this.store.getBotConversationCursor(
      ctx,
      compiled.conversationId,
      compiled.botRouteKey
    )
    const { retryable, recoveryAction } = classifyRecoveryAction(errorCode)
    const state: BotContextRecoveryState = {
      conversationId: compiled.conversationId,
      botRouteKey: compiled.botRouteKey,
      pendingFromSeq: (persisted?.lastProcessedSeq ?? 0) + 1,
      errorCode,
      errorMessage: errorMessage.slice(0, 300),
      retryable,
      recoveryAction,
      resumeCursor: snap.resumeCursor,
      failedAtMs: this.now()
    }
    this.recoveryByBotConv.set(key, state)
    return state
  }

  getRecoveryState(
    ctx: RequestContext,
    conversationId: string,
    botRouteKey: string
  ): BotContextRecoveryState | null {
    const tenantId = ctx.tenantId?.trim() || 'default'
    return this.recoveryByBotConv.get(this.botConvKey(tenantId, conversationId, botRouteKey)) ?? null
  }
}
