import { describe, expect, it } from 'vitest'
import {
  compileContext,
  estimateTokens,
  isVisibleToBot,
  sanitizeMessageReferencesForBot,
  utf8ByteLength
} from './contextCompiler'
import {
  getDefaultPlatformCapabilities,
  type BotConversationCursor,
  type Conversation,
  type LongTermMemoryRef,
  type Message,
  type Participant,
  type Thread,
  type TraceableSummaryEntry
} from './types'

const BASE_TIME = 1_760_000_000_000

function makeConversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'conv_board_01',
    tenantId: 'tenant_lthero',
    accountId: 'acct_personal',
    kind: 'group',
    boardroomMode: true,
    title: 'BotArk Architecture Boardroom',
    status: 'active',
    createdBy: 'user_lthero',
    createdAtMs: BASE_TIME,
    updatedAtMs: BASE_TIME,
    lastSeq: 0,
    defaultVisibility: { scope: 'all' },
    governance: {
      maxBotTurnsPerTrigger: 6,
      maxBotMessagesPerMinute: 12,
      allowBotHandoffs: true,
      humanStopped: false,
      isolateUntrustedBotPrompts: true
    },
    pinnedMessageIds: [],
    brief:
      'Design unified Hub messaging, incremental context compilation, and safe cross-bot delegation without duplicating Multica execution scheduling.',
    briefVersion: 1,
    ...overrides
  }
}

function makeParticipants(conversationId = 'conv_board_01'): Participant[] {
  return [
    {
      id: 'p_human',
      conversationId,
      principalKind: 'human',
      principalId: 'user_lthero',
      displayName: 'Lthero',
      role: 'owner',
      status: 'active',
      joinedAtMs: BASE_TIME,
      joinedAtSeq: 1,
      canSend: true,
      visibleFromSeq: 1
    },
    {
      id: 'p_dot',
      conversationId,
      principalKind: 'bot',
      principalId: 'bot_dot',
      displayName: 'Dot',
      role: 'coordinator',
      status: 'active',
      platformId: 'dot',
      accountId: 'acc_dot_1',
      joinedAtMs: BASE_TIME,
      joinedAtSeq: 1,
      canSend: true,
      visibleFromSeq: 1
    },
    {
      id: 'p_grok',
      conversationId,
      principalKind: 'bot',
      principalId: 'bot_grok',
      displayName: 'Grok',
      role: 'bot',
      status: 'active',
      platformId: 'grok',
      accountId: 'acc_grok_1',
      joinedAtMs: BASE_TIME,
      joinedAtSeq: 1,
      canSend: true,
      visibleFromSeq: 1
    },
    {
      id: 'p_muse',
      conversationId,
      principalKind: 'bot',
      principalId: 'bot_muse',
      displayName: 'Muse',
      role: 'bot',
      status: 'active',
      platformId: 'meta-muse',
      accountId: 'acc_muse_1',
      joinedAtMs: BASE_TIME,
      joinedAtSeq: 1,
      canSend: true,
      visibleFromSeq: 1
    }
  ]
}

function makeMessage(seq: number, overrides: Partial<Message> = {}): Message {
  return {
    id: `msg_${seq}`,
    conversationId: 'conv_board_01',
    seq,
    kind: 'text',
    authorKind: 'human',
    authorId: 'user_lthero',
    authorDisplayName: 'Lthero',
    version: 1,
    text: `Synthetic message #${seq}`,
    visibility: { scope: 'all' },
    idempotencyKey: `idem_${seq}`,
    createdAtMs: BASE_TIME + seq * 1_000,
    updatedAtMs: BASE_TIME + seq * 1_000,
    ...overrides
  }
}

/**
 * Synthetic baseline helper modeling legacy `roomStore.ts:1268,1726` + `model.ts:451`
 * cursor-reset replay behavior. Strictly a synthetic unit-test fixture — real `turnPrompt`
 * + stateless REST verification lives in Stage 2 / RHEA-613 & RHEA-617.
 */
function simulateLegacyPrompt(
  conversation: Conversation,
  messages: readonly Message[],
  botName: string,
  previouslySentById: Record<string, string>,
  recentWindow = 8
): { prompt: string; estimatedTokens: number; totalBytes: number; duplicateBytes: number; leakedIds: string[] } {
  const frame =
    `Collaboration room: ${conversation.title}. You are @${botName}.\n` +
    `Members: @Dot, @Grok, @Muse.\n` +
    `To ask a teammate to speak next, use @ExactName in your request or put [HANDOFF] ["<botId>"] on the first line. ` +
    `Do not start with [FINAL] when handing off. [FINAL] immediately ends the round.\n` +
    `Human brief: ${conversation.brief ?? ''}`

  const windowMsgs = messages.slice(-recentWindow)
  let duplicateBytes = 0
  const leakedIds: string[] = []
  const lines: string[] = []

  for (const m of windowMsgs) {
    if (m.visibility.scope !== 'all') leakedIds.push(m.id)
    const rendered = `[${m.authorDisplayName}] ${m.text}`
    lines.push(rendered)
    if (previouslySentById[m.id] === m.text) {
      duplicateBytes += utf8ByteLength(m.text)
    }
    previouslySentById[m.id] = m.text
  }

  const prompt = `${frame}\n\n${lines.join('\n')}`
  return {
    prompt,
    estimatedTokens: estimateTokens(prompt),
    totalBytes: utf8ByteLength(prompt),
    duplicateBytes,
    leakedIds
  }
}

describe('contextCompiler — ACL, summary/memory isolation, cursor safety, retraction & platform gates', () => {
  it('enforces visibility ACL matrix strictly (all / human_only / allowlist / denylist)', () => {
    expect(isVisibleToBot({ scope: 'all' }, 'bot_dot')).toBe(true)
    expect(isVisibleToBot({ scope: 'human_only' }, 'bot_dot')).toBe(false)
    expect(isVisibleToBot({ scope: 'allowlist', allowedBotIds: ['bot_dot'] }, 'bot_dot')).toBe(true)
    expect(isVisibleToBot({ scope: 'allowlist', allowedBotIds: ['bot_dot'] }, 'bot_grok')).toBe(false)
    expect(isVisibleToBot({ scope: 'denylist', deniedBotIds: ['bot_muse'] }, 'bot_grok')).toBe(true)
    expect(isVisibleToBot({ scope: 'denylist', deniedBotIds: ['bot_muse'] }, 'bot_muse')).toBe(false)
  })

  it('blocks unauthorized and pre-join TraceableSummaryEntry from leaking via stablePrefix', () => {
    const conv = makeConversation()
    const participants = makeParticipants().map((p) =>
      p.principalId === 'bot_muse' ? { ...p, visibleFromSeq: 5 } : p
    )
    const summaries: TraceableSummaryEntry[] = [
      {
        id: 'sum_human_only',
        conversationId: conv.id,
        kind: 'summary',
        source: 'human',
        text: 'SECRET-HUMAN-SUMMARY-MUST-NOT-LEAK',
        sourceMessageIds: ['msg_2'],
        coveredSeqRange: [5, 6],
        visibility: { scope: 'human_only' },
        version: 1,
        updatedAtMs: BASE_TIME
      },
      {
        id: 'sum_dot_only',
        conversationId: conv.id,
        kind: 'summary',
        source: 'bot',
        text: 'SECRET-DOT-ONLY-SUMMARY',
        sourceMessageIds: ['msg_5'],
        coveredSeqRange: [5, 6],
        visibility: { scope: 'allowlist', allowedBotIds: ['bot_dot'] },
        version: 1,
        updatedAtMs: BASE_TIME
      },
      {
        id: 'sum_pre_join',
        conversationId: conv.id,
        kind: 'summary',
        source: 'bot',
        text: 'PRE-JOIN-SUMMARY-BEFORE-SEQ-5',
        sourceMessageIds: ['msg_1'],
        coveredSeqRange: [1, 4],
        visibility: { scope: 'all' },
        version: 1,
        updatedAtMs: BASE_TIME
      },
      {
        id: 'sum_allowed',
        conversationId: conv.id,
        kind: 'summary',
        source: 'bot',
        text: 'POST-JOIN-PUBLIC-SUMMARY',
        sourceMessageIds: ['msg_5'],
        coveredSeqRange: [5, 6],
        visibility: { scope: 'all' },
        version: 1,
        updatedAtMs: BASE_TIME
      }
    ]

    const report = compileContext({
      conversation: conv,
      targetBotId: 'bot_muse',
      targetBotName: 'Muse',
      participants,
      messages: [makeMessage(5, { text: 'Post-join prompt' })],
      summaries,
      cursor: {
        conversationId: conv.id,
        botId: 'bot_muse',
        lastProcessedSeq: 0,
        providerSessionGeneration: 1,
        sessionMode: 'stateless'
      }
    })

    expect(report.stablePrefix).toContain('POST-JOIN-PUBLIC-SUMMARY')
    expect(report.stablePrefix).not.toContain('SECRET-HUMAN-SUMMARY-MUST-NOT-LEAK')
    expect(report.stablePrefix).not.toContain('SECRET-DOT-ONLY-SUMMARY')
    expect(report.stablePrefix).not.toContain('PRE-JOIN-SUMMARY-BEFORE-SEQ-5')
    expect(report.excludedReasons).toContainEqual(
      expect.objectContaining({ messageId: 'sum_human_only', reason: 'summary_acl_denied' })
    )
    expect(report.excludedReasons).toContainEqual(
      expect.objectContaining({ messageId: 'sum_dot_only', reason: 'summary_acl_denied' })
    )
    expect(report.excludedReasons).toContainEqual(
      expect.objectContaining({ messageId: 'sum_pre_join', reason: 'summary_before_participant_join' })
    )
  })

  it('enforces Layer-4 memory ACL, expiry, room isolation, and stateful deliveredMemoryIds deduplication', () => {
    const conv = makeConversation()
    const memories: LongTermMemoryRef[] = [
      {
        memoryId: 'mem_other_room',
        scope: 'conversation',
        text: 'Confidential budget from another room',
        sourceConversationId: 'conv_other_99',
        sourceMessageIds: ['m99'],
        visibility: { scope: 'all' },
        explicitlyAuthorized: true
      },
      {
        memoryId: 'mem_acl_denied',
        scope: 'conversation',
        text: 'Dot-only long-term memory',
        sourceConversationId: conv.id,
        sourceMessageIds: ['m1'],
        visibility: { scope: 'allowlist', allowedBotIds: ['bot_dot'] },
        explicitlyAuthorized: true
      },
      {
        memoryId: 'mem_expired',
        scope: 'conversation',
        text: 'Expired memory',
        sourceConversationId: conv.id,
        sourceMessageIds: ['m1'],
        visibility: { scope: 'all' },
        explicitlyAuthorized: true,
        expiresAtMs: BASE_TIME - 1
      },
      {
        memoryId: 'mem_ok',
        scope: 'conversation',
        text: 'Approved API versioning convention v1',
        sourceConversationId: conv.id,
        sourceMessageIds: ['msg_1'],
        visibility: { scope: 'all' },
        allowedBotIds: ['bot_muse'],
        explicitlyAuthorized: true
      }
    ]

    const cursor1: BotConversationCursor = {
      conversationId: conv.id,
      botId: 'bot_muse',
      lastProcessedSeq: 1,
      providerSessionId: 'sess_muse_1',
      providerSessionGeneration: 1,
      sessionMode: 'stateful'
    }

    const r1 = compileContext({
      conversation: conv,
      targetBotId: 'bot_muse',
      targetBotName: 'Muse',
      participants: makeParticipants(),
      messages: [makeMessage(1, { text: 'Initial' }), makeMessage(2, { text: 'Turn 2' })],
      cursor: cursor1,
      longTermMemories: memories,
      nowMs: BASE_TIME + 5_000
    })

    expect(r1.modeUsed).toBe('stateful_delta')
    expect(r1.compiledPrompt).toContain('Approved API versioning convention v1')
    expect(r1.compiledPrompt).not.toContain('Confidential budget')
    expect(r1.compiledPrompt).not.toContain('Dot-only long-term memory')
    expect(r1.compiledPrompt).not.toContain('Expired memory')
    expect(r1.nextCursor.deliveredMemoryIds).toContain('mem_ok')

    // Second stateful turn must NOT re-inject `mem_ok` again!
    const r2 = compileContext({
      conversation: conv,
      targetBotId: 'bot_muse',
      targetBotName: 'Muse',
      participants: makeParticipants(),
      messages: [makeMessage(1, { text: 'Initial' }), makeMessage(2, { text: 'Turn 2' }), makeMessage(3, { text: 'Turn 3' })],
      cursor: r1.nextCursor,
      longTermMemories: memories,
      nowMs: BASE_TIME + 10_000
    })

    expect(r2.compiledPrompt).not.toContain('Approved API versioning convention v1')
    expect(r2.excludedReasons).toContainEqual(
      expect.objectContaining({ messageId: 'mem_ok', reason: 'memory_already_delivered' })
    )
  })

  it('holds lastProcessedSeq before a budget-evicted gap in stateful_delta so messages are never silently lost', () => {
    const conv = makeConversation()
    const messages: Message[] = [
      makeMessage(1, { text: 'Seen turn 1' }),
      makeMessage(2, { text: 'Delta msg 2 short' }),
      makeMessage(3, { text: `Delta msg 3 huge payload ${'x'.repeat(900)}` }),
      makeMessage(4, { text: `Delta msg 4 also deferred ${'y'.repeat(400)}` })
    ]
    const cursor: BotConversationCursor = {
      conversationId: conv.id,
      botId: 'bot_muse',
      lastProcessedSeq: 1,
      providerSessionId: 'sess_muse_1',
      providerSessionGeneration: 1,
      sessionMode: 'stateful',
      briefVersionSeen: 1
    }

    const report = compileContext({
      conversation: conv,
      targetBotId: 'bot_muse',
      targetBotName: 'Muse',
      participants: makeParticipants(),
      messages,
      cursor,
      budget: { maxChars: 800, maxMessageChars: 1_000 }
    })

    expect(report.modeUsed).toBe('stateful_delta')
    expect(report.includedIds).toEqual(['msg_2'])
    expect(report.excludedReasons).toContainEqual(
      expect.objectContaining({ messageId: 'msg_3', reason: 'budget_evicted_to_summary' })
    )
    // CRITICAL INVARIANT: cursor MUST stop at seq 2 (NOT jump to seq 4!)
    expect(report.nextCursor.lastProcessedSeq).toBe(2)
  })

  it('maintains isolated threadCursors without advancing main lastProcessedSeq', () => {
    const conv = makeConversation()
    const thread: Thread = {
      id: 'thr_sync',
      conversationId: conv.id,
      rootMessageId: 'msg_2',
      title: 'Sync protocol',
      status: 'open',
      contextIsolation: 'thread_only',
      replyCount: 1,
      lastReplySeq: 4,
      createdBy: 'user_lthero',
      createdAtMs: BASE_TIME,
      updatedAtMs: BASE_TIME + 4_000
    }
    const messages: Message[] = [
      makeMessage(1, { text: 'Main channel message 1' }),
      makeMessage(2, { text: 'Thread root', threadId: 'thr_sync' }),
      makeMessage(3, { text: 'Unseen main channel message 3' }),
      makeMessage(4, { text: 'Thread reply', threadId: 'thr_sync', parentMessageId: 'msg_2' })
    ]
    const cursor: BotConversationCursor = {
      conversationId: conv.id,
      botId: 'bot_muse',
      lastProcessedSeq: 1,
      providerSessionId: 'sess_muse_1',
      providerSessionGeneration: 1,
      sessionMode: 'stateful'
    }

    const report = compileContext({
      conversation: conv,
      targetBotId: 'bot_muse',
      targetBotName: 'Muse',
      participants: makeParticipants(),
      messages,
      thread,
      cursor
    })

    expect(report.excludedReasons).toContainEqual(
      expect.objectContaining({ messageId: 'msg_3', reason: 'thread_out_of_scope' })
    )
    // Main channel cursor MUST stay at 1 so msg_3 is not skipped when returning to main!
    expect(report.nextCursor.lastProcessedSeq).toBe(1)
    expect(report.nextCursor.threadCursors?.['thr_sync']).toBe(4)
  })

  it('flags requiresSessionRotation and emits sanitized notice when a previously delivered message is retracted', () => {
    const conv = makeConversation()
    const messages: Message[] = [
      makeMessage(1, {
        text: '',
        redaction: { deletedAtMs: BASE_TIME + 2_000, deletedBy: 'user_lthero', mode: 'retracted', auditHash: 'hmac_1' }
      }),
      makeMessage(2, { text: 'Follow-up turn after retraction' })
    ]
    const cursor: BotConversationCursor = {
      conversationId: conv.id,
      botId: 'bot_muse',
      lastProcessedSeq: 1,
      providerSessionId: 'sess_muse_1',
      providerSessionGeneration: 1,
      sessionMode: 'stateful',
      deliveredVersions: { msg_1: 1 }
    }

    const report = compileContext({
      conversation: conv,
      targetBotId: 'bot_muse',
      targetBotName: 'Muse',
      participants: makeParticipants(),
      messages,
      cursor
    })

    expect(report.requiresSessionRotation).toBe(true)
    expect(report.retractedDeliveredIds).toEqual(['msg_1'])
    expect(report.modeUsed).toBe('stateless_prefix_rebuild')
    expect(report.compiledPrompt).toContain('Retraction notice')
    expect(report.nextCursor.providerSessionId).toBeUndefined()
    expect(report.nextCursor.providerSessionGeneration).toBe(2)
    expect(report.nextCursor.deliveredVersions?.['msg_1']).toBeUndefined()
  })

  it('prevents stateless REST platforms (gemini/qwen/doubao) from entering stateful_delta and sets bypassAdapterLocalHistory', () => {
    const conv = makeConversation()
    const participants: Participant[] = [
      ...makeParticipants(),
      {
        id: 'p_gemini',
        conversationId: conv.id,
        principalKind: 'bot',
        principalId: 'bot_gemini',
        displayName: 'Gemini',
        role: 'bot',
        status: 'active',
        platformId: 'gemini',
        accountId: 'acc_gem_1',
        joinedAtMs: BASE_TIME,
        joinedAtSeq: 1,
        canSend: true,
        visibleFromSeq: 1
      }
    ]

    // Even if a buggy caller passes `sessionMode: 'stateful'` + `providerSessionId` for Gemini,
    // PR #2 capability gate forces `stateless_prefix_rebuild` + `bypassAdapterLocalHistory: true`!
    const report = compileContext({
      conversation: conv,
      targetBotId: 'bot_gemini',
      targetBotName: 'Gemini',
      participants,
      messages: [makeMessage(1, { text: 'Hello Gemini' }), makeMessage(2, { text: 'Second turn' })],
      cursor: {
        conversationId: conv.id,
        botId: 'bot_gemini',
        lastProcessedSeq: 1,
        providerSessionId: 'fake_sess',
        providerSessionGeneration: 1,
        sessionMode: 'stateful'
      }
    })

    expect(report.modeUsed).toBe('stateless_prefix_rebuild')
    expect(report.bypassAdapterLocalHistory).toBe(true)
    expect(report.systemPrefix.length).toBeGreaterThan(0)
    expect(report.turns.length).toBeGreaterThan(0)
  })

  it('scrubs MessageReference.snippet when referenced message is retracted or ACL-denied, and raises constraintBudgetExceededWarning on huge constraints', () => {
    const m1 = makeMessage(1, { text: 'Secret human only', visibility: { scope: 'human_only' } })
    const m2 = makeMessage(2, {
      text: '',
      redaction: { deletedAtMs: BASE_TIME, deletedBy: 'user_lthero', mode: 'retracted', auditHash: 'h' }
    })
    const m3 = makeMessage(3, { text: 'Public message' })
    const byId = new Map([m1, m2, m3].map((m) => [m.id, m]))

    const scrubbed = sanitizeMessageReferencesForBot(
      [
        { kind: 'quote', targetMessageId: 'msg_1', snippet: 'Secret human only' },
        { kind: 'quote', targetMessageId: 'msg_2', snippet: 'Old retracted text' },
        { kind: 'quote', targetMessageId: 'msg_3', snippet: 'Public message' }
      ],
      byId,
      'bot_muse'
    )
    expect(scrubbed[0]!.snippet).toBeUndefined()
    expect(scrubbed[1]!.snippet).toBeUndefined()
    expect(scrubbed[2]!.snippet).toBe('Public message')

    // Extreme human constraint triggers warning without silently dropping the constraint
    const conv = makeConversation()
    const hugeConstraint = makeMessage(1, {
      text: 'Must preserve every single rule: ' + 'constraint-clause '.repeat(120),
      tags: ['constraint'],
      constraintPriority: 'human_binding'
    })
    const report = compileContext({
      conversation: conv,
      targetBotId: 'bot_muse',
      targetBotName: 'Muse',
      participants: makeParticipants(),
      messages: [hugeConstraint],
      cursor: {
        conversationId: conv.id,
        botId: 'bot_muse',
        lastProcessedSeq: 0,
        providerSessionGeneration: 1,
        sessionMode: 'stateless'
      },
      budget: { reservedConstraintTokens: 128 }
    })
    expect(report.constraintBudgetExceededWarning).toBe(true)
    expect(report.preservedConstraintIds).toContain('msg_1')
    expect(report.droppedConstraintIds).toEqual([])
  })
})

describe('contextCompiler — 3 Bot x 10 Rounds synthetic benchmark (Legacy vs Stateful Delta vs Stateless Prefix Rebuild)', () => {
  it('reduces tokens and duplicate bytes with 0 ACL leaks and 0 dropped constraints', () => {
    const conv = makeConversation()
    const participants = makeParticipants()
    const bots = [
      { id: 'bot_dot', name: 'Dot', platform: 'dot' as const },
      { id: 'bot_grok', name: 'Grok', platform: 'grok' as const },
      { id: 'bot_muse', name: 'Muse', platform: 'meta-muse' as const }
    ]

    // Explicitly model post-RHEA-626 Grok stable sessionId capability for the Stateful Delta track
    const statefulCapOverride = (platform: 'dot' | 'grok' | 'meta-muse') => ({
      ...getDefaultPlatformCapabilities(platform),
      returnsStableSessionId: true
    })

    const messages: Message[] = []
    let seq = 0
    const pushMsg = (overrides: Partial<Message>): Message => {
      seq++
      const msg = makeMessage(seq, overrides)
      messages.push(msg)
      return msg
    }

    const c1 = pushMsg({
      text: 'CONSTRAINT-1: Never store or sync user browser cookies or raw API keys to the remote Hub.',
      tags: ['constraint'],
      constraintPriority: 'human_binding'
    })
    const c2 = pushMsg({
      text: 'CONSTRAINT-2: BotArk must not replicate Multica task scheduler; only link approved DecisionDocument via MCP.',
      tags: ['constraint', 'decision'],
      constraintPriority: 'human_binding'
    })
    pushMsg({
      text: 'HUMAN-ONLY-SECRET: Internal salary/API budget note — strictly invisible to every bot.',
      visibility: { scope: 'human_only' }
    })
    pushMsg({
      text: 'DOT-ONLY-PRIVATE: Special prompt rubric strictly allowlisted for Dot only.',
      visibility: { scope: 'allowlist', allowedBotIds: ['bot_dot'] }
    })

    const legacySent: Record<string, Record<string, string>> = { bot_dot: {}, bot_grok: {}, bot_muse: {} }
    const statefulSent: Record<string, Record<string, string>> = { bot_dot: {}, bot_grok: {}, bot_muse: {} }
    const statelessSent: Record<string, Record<string, string>> = { bot_dot: {}, bot_grok: {}, bot_muse: {} }

    const statefulCursors: Record<string, BotConversationCursor> = {
      bot_dot: { conversationId: conv.id, botId: 'bot_dot', lastProcessedSeq: 0, providerSessionId: 'sess_dot_1', providerSessionGeneration: 1, sessionMode: 'stateful' },
      bot_grok: { conversationId: conv.id, botId: 'bot_grok', lastProcessedSeq: 0, providerSessionId: 'sess_grok_1', providerSessionGeneration: 1, sessionMode: 'stateful' },
      bot_muse: { conversationId: conv.id, botId: 'bot_muse', lastProcessedSeq: 0, providerSessionId: 'sess_muse_1', providerSessionGeneration: 1, sessionMode: 'stateful' }
    }
    const statelessCursors: Record<string, BotConversationCursor> = {
      bot_dot: { conversationId: conv.id, botId: 'bot_dot', lastProcessedSeq: 0, providerSessionGeneration: 1, sessionMode: 'stateless' },
      bot_grok: { conversationId: conv.id, botId: 'bot_grok', lastProcessedSeq: 0, providerSessionGeneration: 1, sessionMode: 'stateless' },
      bot_muse: { conversationId: conv.id, botId: 'bot_muse', lastProcessedSeq: 0, providerSessionGeneration: 1, sessionMode: 'stateless' }
    }

    const totals = {
      legacy: { tokens: 0, bytes: 0, dupBytes: 0, leaks: 0 },
      stateful: { tokens: 0, bytes: 0, dupBytes: 0, leaks: 0, droppedConstraints: 0 },
      stateless: { tokens: 0, bytes: 0, dupBytes: 0, leaks: 0, droppedConstraints: 0, prefixHits: 0, turns: 0 }
    }
    const lastPrefixHashByBot: Record<string, string> = {}

    const summaries: TraceableSummaryEntry[] = [
      {
        id: 'sum_1',
        conversationId: conv.id,
        kind: 'summary',
        source: 'bot',
        text: 'Early kickoff agreed on monotonic conversation seq, per-bot cursor, and event-log sync.',
        sourceMessageIds: [c1.id, c2.id],
        coveredSeqRange: [1, 4],
        visibility: { scope: 'all' },
        immutableChunk: true,
        version: 1,
        humanVerified: true,
        updatedAtMs: BASE_TIME + 5_000
      }
    ]

    for (let round = 1; round <= 10; round++) {
      const trigger = pushMsg({
        text: `Round ${round} architecture question: refine cursor pagination, offline conflict resolution, and payload size for mobile clients (iteration ${round} details: ${'sync-spec-detail '.repeat(12)}).`,
        ...(round === 5 ? { parentMessageId: c2.id, references: [{ kind: 'quote', targetMessageId: c2.id, snippet: c2.text.slice(0, 60) }] } : {})
      })

      if (round === 7) {
        const targetToEdit = messages[4]!
        messages[4] = {
          ...targetToEdit,
          version: 2,
          text: `${targetToEdit.text} [EDITED: added strict 50ms p95 cursor target]`,
          updatedAtMs: BASE_TIME + round * 10_000
        }
      }
      if (round === 8) {
        pushMsg({
          text: '',
          redaction: { deletedAtMs: BASE_TIME + 80_000, deletedBy: 'user_lthero', mode: 'retracted', auditHash: 'hmac_retract' }
        })
      }

      for (const bot of bots) {
        const sessionRotated = round === 6 && bot.id === 'bot_grok'

        const leg = simulateLegacyPrompt(conv, messages, bot.name, legacySent[bot.id]!)
        totals.legacy.tokens += leg.estimatedTokens
        totals.legacy.bytes += leg.totalBytes
        totals.legacy.dupBytes += leg.duplicateBytes
        totals.legacy.leaks += leg.leakedIds.length

        const st = compileContext({
          conversation: conv,
          targetBotId: bot.id,
          targetBotName: bot.name,
          participants,
          messages,
          cursor: statefulCursors[bot.id]!,
          adapterCapabilities: statefulCapOverride(bot.platform),
          summaries,
          triggerMessageId: trigger.id,
          sessionRotated,
          previouslySentTextById: statefulSent[bot.id]!,
          nowMs: BASE_TIME + round * 20_000
        })
        statefulCursors[bot.id] = st.nextCursor
        for (const id of st.includedIds) {
          const found = messages.find((m) => m.id === id)
          if (found) statefulSent[bot.id]![id] = found.text
        }
        totals.stateful.tokens += st.estimatedTokens
        totals.stateful.bytes += st.totalBytes
        totals.stateful.dupBytes += st.duplicateBytes
        totals.stateful.droppedConstraints += st.droppedConstraintIds.length
        if (st.compiledPrompt.includes('HUMAN-ONLY-SECRET')) totals.stateful.leaks++
        if (bot.id !== 'bot_dot' && st.compiledPrompt.includes('DOT-ONLY-PRIVATE')) totals.stateful.leaks++
        expect(st.preservedConstraintIds).toContain(c1.id)
        expect(st.preservedConstraintIds).toContain(c2.id)

        const sl = compileContext({
          conversation: conv,
          targetBotId: bot.id,
          targetBotName: bot.name,
          participants,
          messages,
          cursor: statelessCursors[bot.id]!,
          summaries,
          triggerMessageId: trigger.id,
          budget: { maxRecentMessages: 3, maxTokens: 1_400, maxChars: 5_600 },
          previouslySentTextById: statelessSent[bot.id]!,
          nowMs: BASE_TIME + round * 20_000
        })
        statelessCursors[bot.id] = sl.nextCursor
        for (const id of sl.includedIds) {
          const found = messages.find((m) => m.id === id)
          if (found) statelessSent[bot.id]![id] = found.text
        }
        totals.stateless.tokens += sl.estimatedTokens
        totals.stateless.bytes += sl.totalBytes
        totals.stateless.dupBytes += sl.duplicateBytes
        totals.stateless.droppedConstraints += sl.droppedConstraintIds.length
        totals.stateless.turns++
        if (lastPrefixHashByBot[bot.id] === sl.prefixHash) totals.stateless.prefixHits++
        lastPrefixHashByBot[bot.id] = sl.prefixHash
        if (sl.compiledPrompt.includes('HUMAN-ONLY-SECRET')) totals.stateless.leaks++
        if (bot.id !== 'bot_dot' && sl.compiledPrompt.includes('DOT-ONLY-PRIVATE')) totals.stateless.leaks++
        expect(sl.bypassAdapterLocalHistory).toBe(true)
        expect(sl.preservedConstraintIds).toContain(c1.id)
        expect(sl.preservedConstraintIds).toContain(c2.id)

        pushMsg({
          authorKind: 'bot',
          authorId: bot.id,
          authorDisplayName: bot.name,
          platformId: bot.platform,
          text: `Round ${round} reply from ${bot.name}: proposes incremental cursor checkpoint #${round} with deterministic replay semantics (${'analysis-point '.repeat(10)}).`
        })
      }
    }

    const legacyDupRate = totals.legacy.dupBytes / totals.legacy.bytes
    const statefulDupRate = totals.stateful.dupBytes / totals.stateful.bytes
    const statefulTokenSavings = 1 - totals.stateful.tokens / totals.legacy.tokens
    const statelessTokenSavings = 1 - totals.stateless.tokens / totals.legacy.tokens
    const statelessPrefixHitRate = totals.stateless.prefixHits / (totals.stateless.turns - bots.length)

    expect(totals.stateful.leaks).toBe(0)
    expect(totals.stateless.leaks).toBe(0)
    expect(totals.stateful.droppedConstraints).toBe(0)
    expect(totals.stateless.droppedConstraints).toBe(0)
    expect(legacyDupRate).toBeGreaterThan(0.3)
    expect(statefulTokenSavings).toBeGreaterThan(0.35)
    expect(statefulDupRate).toBeLessThan(0.05)
    expect(statelessTokenSavings).toBeGreaterThan(0.2)
    expect(statelessPrefixHitRate).toBeGreaterThan(0.9)
  })
})
