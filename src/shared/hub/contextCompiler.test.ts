import { describe, expect, it } from 'vitest'
import { compileContext, estimateTokens, isVisibleToBot, utf8ByteLength } from './contextCompiler'
import type {
  BotConversationCursor,
  Conversation,
  LongTermMemoryRef,
  Message,
  Participant,
  Thread,
  TraceableSummaryEntry
} from './types'

const BASE_TIME = 1_760_000_000_000

function makeConversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'conv_board_01',
    kind: 'boardroom',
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
 * Models the audited legacy `roomStore.ts` + `model.ts` behavior:
 * - Stateless / rotated sessions reset `cursor = 0` on every turn (`roomStore.ts:1268,1726`)
 * - Re-emits full room frame + full brief + up to `recentWindow` (8) messages
 * - Has no message-level visibility ACL (forwards everything non-tool in window)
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

  // Legacy code had no ACL filtering and no redaction tombstone separation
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

describe('contextCompiler — core ACL, isolation, edit/retract & caching', () => {
  it('enforces visibility ACL matrix strictly (all / human_only / allowlist / denylist)', () => {
    expect(isVisibleToBot({ scope: 'all' }, 'bot_dot')).toBe(true)
    expect(isVisibleToBot({ scope: 'human_only' }, 'bot_dot')).toBe(false)
    expect(isVisibleToBot({ scope: 'allowlist', allowedBotIds: ['bot_dot'] }, 'bot_dot')).toBe(true)
    expect(isVisibleToBot({ scope: 'allowlist', allowedBotIds: ['bot_dot'] }, 'bot_grok')).toBe(false)
    expect(isVisibleToBot({ scope: 'denylist', deniedBotIds: ['bot_muse'] }, 'bot_grok')).toBe(true)
    expect(isVisibleToBot({ scope: 'denylist', deniedBotIds: ['bot_muse'] }, 'bot_muse')).toBe(false)
  })

  it('excludes human_only notes, unauthorized allowlist messages, retracted bodies, and pre-join history', () => {
    const conv = makeConversation()
    const participants = makeParticipants().map((p) =>
      p.principalId === 'bot_muse' ? { ...p, visibleFromSeq: 3 } : p
    )
    const messages: Message[] = [
      makeMessage(1, { text: 'Pre-join discussion secret-alpha' }),
      makeMessage(2, { text: 'Private human reminder: never leak this', visibility: { scope: 'human_only' } }),
      makeMessage(3, {
        text: 'Dot-only architectural note: secret-dot-only',
        visibility: { scope: 'allowlist', allowedBotIds: ['bot_dot'] }
      }),
      makeMessage(4, {
        text: 'This body should be scrubbed',
        redaction: { deletedAtMs: BASE_TIME + 5_000, deletedBy: 'user_lthero', mode: 'retracted', auditHash: 'abc123' }
      }),
      makeMessage(5, {
        text: 'Must preserve zero-trust boundary between BotArk and Multica.',
        tags: ['constraint'],
        constraintPriority: 'human_binding'
      })
    ]

    const cursor: BotConversationCursor = {
      conversationId: conv.id,
      botId: 'bot_muse',
      lastProcessedSeq: 0,
      providerSessionGeneration: 1,
      sessionMode: 'stateless'
    }

    const report = compileContext({
      conversation: conv,
      targetBotId: 'bot_muse',
      targetBotName: 'Muse',
      participants,
      messages,
      cursor,
      nowMs: BASE_TIME + 10_000
    })

    expect(report.compiledPrompt).not.toContain('secret-alpha')
    expect(report.compiledPrompt).not.toContain('never leak this')
    expect(report.compiledPrompt).not.toContain('secret-dot-only')
    expect(report.compiledPrompt).not.toContain('This body should be scrubbed')
    expect(report.compiledPrompt).toContain('Must preserve zero-trust boundary')
    expect(report.includedIds).toEqual(['msg_5'])
    expect(report.preservedConstraintIds).toEqual(['msg_5'])
    expect(report.droppedConstraintIds).toEqual([])
    expect(report.excludedReasons.map((e) => [e.messageId, e.reason])).toEqual([
      ['msg_1', 'before_participant_join'],
      ['msg_2', 'before_participant_join'],
      ['msg_3', 'visibility_acl_denied'],
      ['msg_4', 'retracted_message']
    ])
  })

  it('blocks cross-room and unauthorized Layer 4 long-term memories by default', () => {
    const conv = makeConversation()
    const memories: LongTermMemoryRef[] = [
      {
        memoryId: 'mem_other_room',
        scope: 'conversation',
        text: 'Confidential budget from another room',
        sourceConversationId: 'conv_other_99',
        sourceMessageIds: ['m99'],
        explicitlyAuthorized: true
      },
      {
        memoryId: 'mem_unauth',
        scope: 'user_explicit_global',
        text: 'Unauthorized global note',
        sourceConversationId: conv.id,
        sourceMessageIds: ['m1'],
        explicitlyAuthorized: false
      },
      {
        memoryId: 'mem_ok',
        scope: 'conversation',
        text: 'Approved API versioning convention v1',
        sourceConversationId: conv.id,
        sourceMessageIds: ['msg_1'],
        explicitlyAuthorized: true
      }
    ]

    const report = compileContext({
      conversation: conv,
      targetBotId: 'bot_dot',
      targetBotName: 'Dot',
      participants: makeParticipants(),
      messages: [makeMessage(1, { text: 'Kickoff discussion' })],
      cursor: {
        conversationId: conv.id,
        botId: 'bot_dot',
        lastProcessedSeq: 0,
        providerSessionGeneration: 1,
        sessionMode: 'stateless'
      },
      longTermMemories: memories
    })

    expect(report.compiledPrompt).toContain('Approved API versioning convention v1')
    expect(report.compiledPrompt).not.toContain('Confidential budget from another room')
    expect(report.compiledPrompt).not.toContain('Unauthorized global note')
    expect(report.layerStats.layer4AuthorizedMemories).toBe(1)
    expect(report.layerStats.layer4BlockedMemories).toBe(2)
  })

  it('respects thread_only isolation while preserving binding human constraints', () => {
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
      makeMessage(1, {
        text: 'Hard constraint: never upload raw browser cookies to Hub.',
        tags: ['constraint'],
        constraintPriority: 'human_binding'
      }),
      makeMessage(2, { text: 'Root thread message on sync cursors', threadId: 'thr_sync' }),
      makeMessage(3, { text: 'Unrelated main-channel chatter', threadId: undefined }),
      makeMessage(4, { text: 'Thread reply about gap detection', threadId: 'thr_sync', parentMessageId: 'msg_2' })
    ]

    const report = compileContext({
      conversation: conv,
      targetBotId: 'bot_grok',
      targetBotName: 'Grok',
      participants: makeParticipants(),
      messages,
      thread,
      cursor: {
        conversationId: conv.id,
        botId: 'bot_grok',
        lastProcessedSeq: 0,
        providerSessionGeneration: 1,
        sessionMode: 'stateless'
      }
    })

    expect(report.includedIds).toEqual(['msg_1', 'msg_2', 'msg_4'])
    expect(report.excludedReasons).toContainEqual(
      expect.objectContaining({ messageId: 'msg_3', reason: 'thread_out_of_scope' })
    )
    expect(report.preservedConstraintIds).toContain('msg_1')
  })

  it('delivers edited older messages as edited_delta in stateful mode without replaying untouched history', () => {
    const conv = makeConversation()
    const messages: Message[] = [
      makeMessage(1, { text: 'Initial scope v1', version: 1 }),
      makeMessage(2, { text: 'Revised scope v2 with updated latency target < 150ms', version: 2 }),
      makeMessage(3, { text: 'Latest turn question for Dot', version: 1 })
    ]
    const cursor: BotConversationCursor = {
      conversationId: conv.id,
      botId: 'bot_dot',
      lastProcessedSeq: 2,
      providerSessionId: 'sess_dot_abc',
      providerSessionGeneration: 1,
      sessionMode: 'stateful',
      briefVersionSeen: 1,
      deliveredVersions: { msg_1: 1, msg_2: 1 }
    }

    const report = compileContext({
      conversation: conv,
      targetBotId: 'bot_dot',
      targetBotName: 'Dot',
      participants: makeParticipants(),
      messages,
      cursor,
      triggerMessageId: 'msg_3',
      previouslySentTextById: { msg_1: 'Initial scope v1', msg_2: 'Old scope v1' }
    })

    expect(report.modeUsed).toBe('stateful_delta')
    expect(report.includedIds).toEqual(['msg_2', 'msg_3'])
    expect(report.includedDetails.find((d) => d.messageId === 'msg_2')?.role).toBe('edited_delta')
    expect(report.duplicateBytes).toBe(0)
    expect(report.nextCursor.lastProcessedSeq).toBe(3)
    expect(report.nextCursor.deliveredVersions?.['msg_2']).toBe(2)
  })
})

describe('contextCompiler — 3 Bot x 10 Rounds benchmark (Legacy vs Stateful Delta vs Stateless Prefix Rebuild)', () => {
  it('reduces tokens and duplicate bytes dramatically with 0 ACL leaks and 0 dropped constraints', () => {
    const conv = makeConversation()
    const participants = makeParticipants()
    const bots = [
      { id: 'bot_dot', name: 'Dot', platform: 'dot' as const },
      { id: 'bot_grok', name: 'Grok', platform: 'grok' as const },
      { id: 'bot_muse', name: 'Muse', platform: 'meta-muse' as const }
    ]

    // Seed foundational constraints + private/ACL messages + 10 synthetic rounds (each round: human + 3 bot replies)
    const messages: Message[] = []
    let seq = 0
    const pushMsg = (overrides: Partial<Message>): Message => {
      seq++
      const msg = makeMessage(seq, overrides)
      messages.push(msg)
      return msg
    }

    // Binding human constraints established early (must survive all 10 rounds!)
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
    // Private human-only note & restricted bot-only message (must NEVER leak!)
    const humanOnly = pushMsg({
      text: 'HUMAN-ONLY-SECRET: Internal salary/API budget note — strictly invisible to every bot.',
      visibility: { scope: 'human_only' }
    })
    const dotOnly = pushMsg({
      text: 'DOT-ONLY-PRIVATE: Special prompt rubric strictly allowlisted for Dot only.',
      visibility: { scope: 'allowlist', allowedBotIds: ['bot_dot'] }
    })

    // Per-bot tracking for Legacy, Stateful, and Stateless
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
        version: 1,
        humanVerified: true,
        updatedAtMs: BASE_TIME + 5_000
      }
    ]

    for (let round = 1; round <= 10; round++) {
      // Round trigger message (with explicit reply quote on round 5, edit on round 7, retraction on round 8)
      const trigger = pushMsg({
        text: `Round ${round} architecture question: refine cursor pagination, offline conflict resolution, and payload size for mobile clients (iteration ${round} details: ${'sync-spec-detail '.repeat(12)}).`,
        ...(round === 5 ? { parentMessageId: c2.id, references: [{ kind: 'quote', targetMessageId: c2.id, snippet: c2.text.slice(0, 60) }] } : {})
      })

      if (round === 7) {
        // Edit an earlier message (seq 5) to verify edited_delta propagation
        const targetToEdit = messages[4]!
        messages[4] = {
          ...targetToEdit,
          version: 2,
          text: `${targetToEdit.text} [EDITED: added strict 50ms p95 cursor target]`,
          updatedAtMs: BASE_TIME + round * 10_000
        }
      }
      if (round === 8) {
        // Retract a bot noise message to verify tombstone scrubbing
        pushMsg({
          text: 'RETRACTED-NOISE-DO-NOT-SEND',
          redaction: { deletedAtMs: BASE_TIME + 80_000, deletedBy: 'user_lthero', mode: 'retracted', auditHash: 'deadbeef' }
        })
      }

      for (const bot of bots) {
        // Simulate Grok session rotation / offline reconnect on round 6
        const sessionRotated = round === 6 && bot.id === 'bot_grok'

        // 1. Legacy replay baseline
        const leg = simulateLegacyPrompt(conv, messages, bot.name, legacySent[bot.id]!)
        totals.legacy.tokens += leg.estimatedTokens
        totals.legacy.bytes += leg.totalBytes
        totals.legacy.dupBytes += leg.duplicateBytes
        totals.legacy.leaks += leg.leakedIds.length

        // 2. New Stateful Delta Compiler
        const st = compileContext({
          conversation: conv,
          targetBotId: bot.id,
          targetBotName: bot.name,
          participants,
          messages,
          cursor: statefulCursors[bot.id]!,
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
        if (st.compiledPrompt.includes('HUMAN-ONLY-SECRET') || st.compiledPrompt.includes('RETRACTED-NOISE-DO-NOT-SEND')) {
          totals.stateful.leaks++
        }
        if (bot.id !== 'bot_dot' && st.compiledPrompt.includes('DOT-ONLY-PRIVATE')) {
          totals.stateful.leaks++
        }
        expect(st.preservedConstraintIds).toContain(c1.id)
        expect(st.preservedConstraintIds).toContain(c2.id)

        // 3. New Stateless Prefix-Rebuild Compiler (tight recent window = 3 + traceable summary + stable prefix)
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
        if (lastPrefixHashByBot[bot.id] === sl.prefixHash) {
          totals.stateless.prefixHits++
        }
        lastPrefixHashByBot[bot.id] = sl.prefixHash
        if (sl.compiledPrompt.includes('HUMAN-ONLY-SECRET') || sl.compiledPrompt.includes('RETRACTED-NOISE-DO-NOT-SEND')) {
          totals.stateless.leaks++
        }
        if (bot.id !== 'bot_dot' && sl.compiledPrompt.includes('DOT-ONLY-PRIVATE')) {
          totals.stateless.leaks++
        }
        expect(sl.preservedConstraintIds).toContain(c1.id)
        expect(sl.preservedConstraintIds).toContain(c2.id)

        // Append bot's reply to the shared room history
        pushMsg({
          authorKind: 'bot',
          authorId: bot.id,
          authorDisplayName: bot.name,
          platformId: bot.platform,
          text: `Round ${round} reply from ${bot.name}: proposes incremental cursor checkpoint #${round} with deterministic replay semantics (${'analysis-point '.repeat(10)}).`
        })
      }
    }

    // Verify humanOnly and dotOnly actually existed in Layer 1
    expect(messages.some((m) => m.id === humanOnly.id)).toBe(true)
    expect(messages.some((m) => m.id === dotOnly.id)).toBe(true)

    const legacyDupRate = totals.legacy.dupBytes / totals.legacy.bytes
    const statefulDupRate = totals.stateful.dupBytes / totals.stateful.bytes
    const statefulTokenSavings = 1 - totals.stateful.tokens / totals.legacy.tokens
    const statelessTokenSavings = 1 - totals.stateless.tokens / totals.legacy.tokens
    const statelessPrefixHitRate = totals.stateless.prefixHits / (totals.stateless.turns - bots.length)

    // Emit verifiable benchmark telemetry for ADR-001 & PR evidence
    console.info(
      JSON.stringify(
        {
          benchmark: '3-bot-x-10-rounds',
          legacy: {
            totalTokens: totals.legacy.tokens,
            totalBytes: totals.legacy.bytes,
            duplicateBytes: totals.legacy.dupBytes,
            duplicateRate: Number(legacyDupRate.toFixed(4)),
            aclLeaks: totals.legacy.leaks
          },
          statefulDelta: {
            totalTokens: totals.stateful.tokens,
            totalBytes: totals.stateful.bytes,
            duplicateBytes: totals.stateful.dupBytes,
            duplicateRate: Number(statefulDupRate.toFixed(4)),
            tokenSavingsPct: Number((statefulTokenSavings * 100).toFixed(1)),
            aclLeaks: totals.stateful.leaks,
            droppedConstraints: totals.stateful.droppedConstraints
          },
          statelessPrefixRebuild: {
            totalTokens: totals.stateless.tokens,
            totalBytes: totals.stateless.bytes,
            duplicateBytes: totals.stateless.dupBytes,
            duplicateRate: Number((totals.stateless.dupBytes / totals.stateless.bytes).toFixed(4)),
            tokenSavingsPct: Number((statelessTokenSavings * 100).toFixed(1)),
            prefixCacheHitRatePct: Number((statelessPrefixHitRate * 100).toFixed(1)),
            aclLeaks: totals.stateless.leaks,
            droppedConstraints: totals.stateless.droppedConstraints
          }
        },
        null,
        2
      )
    )

    // Hard acceptance assertions
    expect(totals.stateful.leaks).toBe(0)
    expect(totals.stateless.leaks).toBe(0)
    expect(totals.stateful.droppedConstraints).toBe(0)
    expect(totals.stateless.droppedConstraints).toBe(0)
    // Legacy baseline must show significant duplicate replay (>30% duplicate message bytes)
    expect(legacyDupRate).toBeGreaterThan(0.3)
    expect(totals.legacy.leaks).toBeGreaterThan(0)
    // New stateful delta cuts tokens > 35%, cuts duplicate bytes > 90%, and keeps duplicate rate < 5% (even with round 6 session rotation!)
    expect(statefulTokenSavings).toBeGreaterThan(0.35)
    expect(totals.stateful.dupBytes).toBeLessThan(totals.legacy.dupBytes * 0.1)
    expect(statefulDupRate).toBeLessThan(0.05)
    // New stateless prefix rebuild reduces total input tokens > 20%, cuts duplicate bytes > 75%, and achieves > 90% stable prefix cache hits
    expect(statelessTokenSavings).toBeGreaterThan(0.2)
    expect(totals.stateless.dupBytes).toBeLessThan(totals.legacy.dupBytes * 0.25)
    expect(statelessPrefixHitRate).toBeGreaterThan(0.9)
  })
})
