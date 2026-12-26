import { performance } from 'node:perf_hooks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { AdapterListener, OutgoingMessage, PlatformAdapter, PlatformId } from '@adapters/types'
import { turnPrompt, type CollabRoom, type RoomMember, type RoomMessage, type RoomReference } from '@/rooms/model'
import { advanceRoomMemory, extractMessageDecisions } from '@/rooms/roomMemory'
import { addRoom, retryRoomBrief, stopRoom, submitBrief, useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import type { Bot } from '@/types'

/**
 * P0 Baseline Benchmark Suite (RHEA-613)
 * Frozen commit: 41c02d01faca80a3448e1b9ae9e6bb2bf5992234
 *
 * Reproduces the 3-Bot x 10-Turn group collaboration scenario using 100% synthetic,
 * sanitized data across three session persistence modes:
 *   1. Stateful (stable sessionId across all 10 turns)
 *   2. Stateless (no sessionId returned — matches GrokBotAdapter.ts:693 & DsBotAdapter.ts:426)
 *   3. Session-Rotated (stateful session that rotates mid-conversation on reconnect — roomStore.ts:1216,1728)
 *
 * Also measures:
 *   - Constraint omission under roomMemory extraction & budget eviction (roomMemory.ts:348,1166)
 *   - Quadratic wire-payload amplification on local-session stateless REST providers (gemini/qwen/doubao)
 */

export interface TurnMeasurement {
  turn: number
  botId: string
  botName: string
  platform: PlatformId
  sessionIdIn?: string
  sessionIdOut?: string
  sessionRotated: boolean
  cursorBefore: number
  cursorAfter: number
  cursorReset: boolean
  promptChars: number
  promptBytes: number
  estimatedInputTokens: number
  duplicateMessageBytes: number
  duplicateOverheadBytes: number
  totalDuplicateBytes: number
  duplicateRate: number
  explicitConstraintPresent: boolean
  naturalConstraintPresent: boolean
  latencyMs: number
  ok: boolean
}

export interface ModeSummary {
  mode: string
  turnsCompleted: number
  turnsAttempted: number
  successRate: number
  totalPromptChars: number
  totalPromptBytes: number
  totalEstimatedInputTokens: number
  totalDuplicateMessageBytes: number
  totalDuplicateOverheadBytes: number
  totalDuplicateBytes: number
  overallDuplicateRate: number
  cursorResets: number
  explicitConstraintSeenTurns: number
  naturalConstraintSeenTurns: number
  totalLatencyMs: number
  avgTurnLatencyMs: number
  p95TurnLatencyMs: number
  perTurn: TurnMeasurement[]
  samplePrompts: Array<{ turn: number; botName: string; prompt: string }>
}

/** Deterministic token estimator aligned with scripts/bench/room-prompt-memory.bench.test.ts. */
function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4)
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function makeBot(id: string, platformId: PlatformId, name: string): Bot {
  return {
    id,
    name,
    emoji: '',
    description: '',
    platformId,
    groupId: 'g_bench',
    accountIds: [`acc_${id}`],
    activeAccountId: `acc_${id}`,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

const EXPLICIT_CONSTRAINT = 'Keep p95 sync latency under 200ms and never push directly to main.'
const NATURAL_CONSTRAINT = 'Synthetic fixtures must stay backward compatible with schema v1 and omit private secrets.'

interface ScriptStep {
  expectedBot: 'Dot' | 'Grok' | 'Muse'
  replyText: string
}

/**
 * Deterministic 10-turn script across 3 phases:
 * - Phase 1 (Turns 1..4): Initial brief with reference + natural @mention relay ending in [FINAL]
 * - Phase 2 (Turns 5..7): Follow-up brief with explicit quote reference + revision/retry ending in [FINAL]
 * - Phase 3 (Turns 8..10): Reconnect / convergence round ending in [FINAL]
 */
const SCRIPT_TURNS: ScriptStep[] = [
  {
    expectedBot: 'Dot',
    replyText:
      'Turn 1 (Dot): Audited room prompt framing and cursor lifecycle. Observed that stateless or rotated sessions reset cursor to 0 before calling turnPrompt. ' +
      'Drafted baseline metrics schema with promptChars, utf8Bytes, duplicateBytes, and constraint checks. ' +
      'Referencing RFC-P0-sync.md section 2 for deterministic 3-bot replay. @Grok please inspect token inflation across turns 2 to 4.'
  },
  {
    expectedBot: 'Grok',
    replyText:
      'Turn 2 (Grok): Measured token amplification when recentWindow=8 replays full transcripts. ' +
      'Each repeated message adds ~420 bytes of redundant context plus full collaboration frame boilerplate (~510 bytes). ' +
      '[DECISION] Track message-body duplicate bytes separately from frame/brief overhead bytes. ' +
      '@Muse please cross-check memory folding and mobile snapshot truncation.'
  },
  {
    expectedBot: 'Muse',
    replyText:
      'Turn 3 (Muse): Checked roomMemory.ts extraction rules and mobileSnapshotBuilder.ts caps. ' +
      'Confirmed MAX_MESSAGES_PER_ROOM=60 truncates older room history on mobile sync, while roomMemory only extracts prefixed constraint lines. ' +
      'Unprefixed constraints risk falling out of the 8-message window. @Dot please consolidate Phase 1 findings.'
  },
  {
    expectedBot: 'Dot',
    replyText:
      '[FINAL]\nTurn 4 (Dot): Phase 1 summary complete. Confirmed three baseline pain points: (1) cursor=0 replay when sessionId is missing or rotated, ' +
      '(2) frame and short-brief repetition even on stateful turns, and (3) mobile snapshot 60-message window cap without cursor pagination.'
  },
  {
    expectedBot: 'Grok',
    replyText:
      'Turn 5 (Grok): Reviewing the quoted Phase 1 note and revised acceptance scope. ' +
      'Verified that RoomMessage lacks replyToId, edit version, and per-bot visibility ACL fields; follow-up edits append a new brief message. ' +
      'In stateless mode, every Phase 2 turn re-transmits Phase 1 messages verbatim. @Muse please evaluate reconnect and session rotation.'
  },
  {
    expectedBot: 'Muse',
    replyText:
      'Turn 6 (Muse): Audited session rotation handling in roomStore.ts lines 1216 and 1728. ' +
      'When finalSessionId !== requestedSessionId, sessionRotated flips true and resets cursor to 0, re-seeding full framing, brief, memory, and up to 8 recent messages. ' +
      '@Dot please verify outbox interaction during disconnect.'
  },
  {
    expectedBot: 'Dot',
    replyText:
      '[FINAL]\nTurn 7 (Dot): Phase 2 summary complete. Verified quote reference propagation, lack of in-place edit semantics, ' +
      'and immediate cursor=0 fallback on session rotation.'
  },
  {
    expectedBot: 'Muse',
    replyText:
      'Turn 8 (Muse): Post-reconnect convergence check. Confirmed that mobileSyncServer keeps send idempotency records only in memory with a 2-minute TTL, ' +
      'and syncRevision resets on desktop restart. @Dot please validate final checklist before sign-off.'
  },
  {
    expectedBot: 'Dot',
    replyText:
      'Turn 9 (Dot): Cross-checked all 10-turn metrics and verified synthetic fixtures contain zero real credentials or private conversations. ' +
      'Confirmed AbortSignal cancels in-flight room turns cleanly and pauses room outbox queues. @Grok please issue final baseline sign-off.'
  },
  {
    expectedBot: 'Grok',
    replyText:
      '[FINAL]\nTurn 10 (Grok): Baseline benchmark complete across all 3 bots and 10 turns. Ready to freeze Before metrics for Stage 2 incremental context compiler.'
  }
]

const PHASE_BRIEFS: Array<{ text: string; references?: RoomReference[] }> = [
  {
    text:
      `[CONSTRAINT] ${EXPLICIT_CONSTRAINT}\n` +
      `${NATURAL_CONSTRAINT}\n` +
      'Phase 1 brief: @Dot start the 3-bot baseline audit covering group history replay, cursor resets, and cross-device sync.',
    references: [
      {
        label: 'RFC-P0-sync.md',
        text: 'Synthetic baseline spec: evaluate 3 bots across 10 turns with references, edits/follow-ups, and reconnect/session rotation.'
      }
    ]
  },
  {
    text:
      'Phase 2 follow-up (revised requirement): @Grok incorporate quote references and check how edit/retry and session rotation impact duplicate payload bytes.',
    references: [
      {
        label: 'Quote @Muse Turn 3',
        text: 'Confirmed MAX_MESSAGES_PER_ROOM=60 truncates older room history on mobile sync, while roomMemory only extracts prefixed constraint lines.'
      }
    ]
  },
  {
    text:
      'Phase 3 reconnect & convergence: @Muse confirm post-reconnect recovery metrics and coordinate final sign-off with @Dot and @Grok.'
  }
]

/**
 * Splits a rendered `turnPrompt` into:
 * - transcript message segments (`[User|Dot|Grok|Muse|Tool] ...`, including any attached `[Reference: ...]`)
 * - framing / brief / memory overhead lines
 *
 * Cross-turn duplicate bytes are measured strictly against what THIS bot already received in earlier turns
 * (using `seenMessages` and `seenOverhead` updated after scanning each prompt).
 */
function measurePromptDuplicates(
  prompt: string,
  seenMessages: Set<string>,
  seenOverhead: Set<string>
): { duplicateMessageBytes: number; duplicateOverheadBytes: number; intraTurnBriefEchoBytes: number } {
  const lines = prompt.split('\n')
  let duplicateMessageBytes = 0
  let duplicateOverheadBytes = 0
  let intraTurnBriefEchoBytes = 0

  const thisTurnMessages: string[] = []
  const thisTurnOverhead: string[] = []
  const briefLines = new Set<string>()
  let currentMessageLines: string[] | null = null

  const flushMessage = () => {
    if (!currentMessageLines) return
    const fullMessage = currentMessageLines.join('\n').trim()
    if (fullMessage) thisTurnMessages.push(fullMessage)
    currentMessageLines = null
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      if (currentMessageLines) currentMessageLines.push('')
      continue
    }

    if (/^\[(User|Dot|Grok|Muse|Tool)\]\s/.test(trimmed)) {
      flushMessage()
      currentMessageLines = [trimmed]
      const bodyWithoutAuthor = trimmed.replace(/^\[[^\]]+\]\s*/, '')
      if (briefLines.has(bodyWithoutAuthor)) {
        intraTurnBriefEchoBytes += utf8Bytes(bodyWithoutAuthor)
      }
      continue
    }

    if (currentMessageLines) {
      currentMessageLines.push(trimmed)
      continue
    }

    if (trimmed.startsWith('Human brief: ')) {
      briefLines.add(trimmed.slice('Human brief: '.length))
    } else if (
      briefLines.size > 0 &&
      !trimmed.startsWith('Room memory') &&
      !trimmed.startsWith('Earlier ') &&
      !trimmed.startsWith('Human decisions') &&
      !trimmed.startsWith('Bot-proposed') &&
      !trimmed.startsWith('Artifacts')
    ) {
      briefLines.add(trimmed)
    }
    thisTurnOverhead.push(trimmed)
  }
  flushMessage()

  for (const msg of thisTurnMessages) {
    if (seenMessages.has(msg)) duplicateMessageBytes += utf8Bytes(msg)
  }
  for (const line of thisTurnOverhead) {
    if (seenOverhead.has(line)) duplicateOverheadBytes += utf8Bytes(line)
  }
  for (const msg of thisTurnMessages) seenMessages.add(msg)
  for (const line of thisTurnOverhead) seenOverhead.add(line)

  return { duplicateMessageBytes, duplicateOverheadBytes, intraTurnBriefEchoBytes }
}

type SessionMode = 'stateful' | 'stateless' | 'session-rotated'

async function runThreeBotTenTurnScenario(mode: SessionMode): Promise<ModeSummary> {
  useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}, roundLimitPauses: {} })
  useOutboxStore.setState({ available: false, hydrated: true, queues: {}, forceSendIds: new Set(), error: null })
  useBotStore.setState({
    bots: [
      makeBot('bot_dot', 'dot', 'Dot'),
      makeBot('bot_grok', 'grok', 'Grok'),
      makeBot('bot_muse', 'meta-muse', 'Muse')
    ],
    accounts: {
      acc_bot_dot: { id: 'acc_bot_dot', platformId: 'dot', status: 'online', handle: '@dot', displayName: 'Dot' },
      acc_bot_grok: { id: 'acc_bot_grok', platformId: 'grok', status: 'online', handle: '@grok', displayName: 'Grok' },
      acc_bot_muse: { id: 'acc_bot_muse', platformId: 'meta-muse', status: 'online', handle: '@muse', displayName: 'Muse' }
    },
    messages: {},
    groups: [{ id: 'g_bench', name: 'Baseline' }]
  })

  let globalTurn = 0
  const perTurn: TurnMeasurement[] = []
  const samplePrompts: Array<{ turn: number; botName: string; prompt: string }> = []
  const seenMessagesByBot = new Map<string, Set<string>>()
  const seenOverheadByBot = new Map<string, Set<string>>()
  const priorCursorByBot = new Map<string, number>()

  let roomId = ''

  const makeMockAdapter = (platform: PlatformId, botId: string, botName: string): PlatformAdapter => {
    const listeners = new Set<AdapterListener>()
    return {
      id: platform,
      name: botName,
      listAccounts: async () => [],
      connect: async () => 'online',
      disconnect: async () => {},
      getStatus: () => 'online',
      subscribe: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      onMessage: (listener) => {
        const wrapped: AdapterListener = (ev) => {
          if (ev.type === 'message') listener(ev.message)
        }
        listeners.add(wrapped)
        return () => listeners.delete(wrapped)
      },
      sendMessage: async (message: OutgoingMessage) => {
        const turnStart = performance.now()
        const step = SCRIPT_TURNS[globalTurn]!
        globalTurn++
        const turnNumber = globalTurn

        const currentRoom = useRooms.getState().rooms.find((r) => r.id === roomId)!
        const memberBefore = currentRoom.members.find((m) => m.botId === botId)!
        const cursorBefore = memberBefore.cursor

        const seenMsgs = seenMessagesByBot.get(botId) ?? new Set<string>()
        seenMessagesByBot.set(botId, seenMsgs)
        const seenOver = seenOverheadByBot.get(botId) ?? new Set<string>()
        seenOverheadByBot.set(botId, seenOver)

        const { duplicateMessageBytes, duplicateOverheadBytes } = measurePromptDuplicates(
          message.text,
          seenMsgs,
          seenOver
        )
        const promptChars = message.text.length
        const promptBytes = utf8Bytes(message.text)
        const totalDuplicateBytes = duplicateMessageBytes + duplicateOverheadBytes

        // Determine returned sessionId based on benchmark mode.
        let sessionIdOut: string | undefined
        if (mode === 'stateful') {
          sessionIdOut = `sess_${platform}_stable`
        } else if (mode === 'stateless') {
          // Matches GrokBotAdapter.ts:693 & DsBotAdapter.ts:426-430 (returns no sessionId).
          sessionIdOut = undefined
        } else {
          // Simulates upstream session rotation / reconnect on Turns 5, 6, 8, 9.
          const epoch = turnNumber >= 8 ? 'v3' : turnNumber >= 5 ? 'v2' : 'v1'
          sessionIdOut = `sess_${platform}_${epoch}`
        }

        message.onAccepted?.(sessionIdOut)
        // Small deterministic async tick to reflect realistic event-loop scheduling.
        await new Promise((resolve) => setTimeout(resolve, 1))

        for (const listener of listeners) {
          listener({
            type: 'message',
            message: {
              id: `msg_${mode}_${turnNumber}`,
              conversationId: message.conversationId,
              accountId: message.accountId,
              sessionId: sessionIdOut,
              text: step.replyText,
              createdAt: Date.now()
            }
          })
        }

        const latencyMs = performance.now() - turnStart
        const sessionRotated = Boolean(message.sessionId && sessionIdOut && sessionIdOut !== message.sessionId)
        const hadPriorTurn = priorCursorByBot.has(botId)
        const cursorReset = hadPriorTurn && (cursorBefore === 0 || sessionRotated)

        perTurn.push({
          turn: turnNumber,
          botId,
          botName,
          platform,
          sessionIdIn: message.sessionId,
          sessionIdOut,
          sessionRotated,
          cursorBefore,
          cursorAfter: -1, // populated immediately after roomStore updates member state
          cursorReset,
          promptChars,
          promptBytes,
          estimatedInputTokens: estimateTokens(promptChars),
          duplicateMessageBytes,
          duplicateOverheadBytes,
          totalDuplicateBytes,
          duplicateRate: promptBytes > 0 ? totalDuplicateBytes / promptBytes : 0,
          explicitConstraintPresent: message.text.includes(EXPLICIT_CONSTRAINT),
          naturalConstraintPresent: message.text.includes(NATURAL_CONSTRAINT),
          latencyMs,
          ok: true
        })

        if (turnNumber === 8) {
          samplePrompts.push({ turn: turnNumber, botName, prompt: message.text })
        }

        priorCursorByBot.set(botId, cursorBefore)

        return {
          messageId: `rcpt_${mode}_${turnNumber}`,
          acceptedAt: Date.now(),
          ...(sessionIdOut ? { sessionId: sessionIdOut } : {})
        }
      }
    }
  }

  const adapters: Record<string, PlatformAdapter> = {
    dot: makeMockAdapter('dot', 'bot_dot', 'Dot'),
    grok: makeMockAdapter('grok', 'bot_grok', 'Grok'),
    'meta-muse': makeMockAdapter('meta-muse', 'bot_muse', 'Muse')
  }
  vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => adapters[id])

  // Stub window.electron.muse.startSession cleanly so Meta-Muse allocates via sendMessage receipt without stderr noise.
  vi.stubGlobal('window', {
    electron: {
      muse: {
        startSession: async () => ({ sessionId: undefined }),
        onEvent: () => () => {}
      }
    }
  })

  const room = addRoom(`P0 Baseline (${mode})`, ['bot_dot', 'bot_grok', 'bot_muse'], 'auto', 12)
  roomId = room.id

  // Record exact post-turn cursor immediately after roomStore updates each member.
  const unsubscribeCursor = useRooms.subscribe((state) => {
    const r = state.rooms.find((cand) => cand.id === roomId)
    if (!r) return
    const pending = perTurn.at(-1)
    if (pending && pending.cursorAfter === -1 && r.messages.some((m) => m.authorBotId === pending.botId && m.text.includes(`Turn ${pending.turn} (`))) {
      const m = r.members.find((cand) => cand.botId === pending.botId)
      if (m) pending.cursorAfter = m.cursor
    }
  })

  const scenarioStart = performance.now()
  try {
    for (const brief of PHASE_BRIEFS) {
      await submitBrief(room.id, brief.text, { references: brief.references })
    }
  } finally {
    unsubscribeCursor()
  }
  const latestRoom = useRooms.getState().rooms.find((r) => r.id === room.id)!
  for (const entry of perTurn) {
    if (entry.cursorAfter === -1) {
      entry.cursorAfter = latestRoom.members.find((m) => m.botId === entry.botId)?.cursor ?? 0
    }
  }
  const totalLatencyMs = performance.now() - scenarioStart

  const totalPromptChars = perTurn.reduce((s, t) => s + t.promptChars, 0)
  const totalPromptBytes = perTurn.reduce((s, t) => s + t.promptBytes, 0)
  const totalEstimatedInputTokens = perTurn.reduce((s, t) => s + t.estimatedInputTokens, 0)
  const totalDuplicateMessageBytes = perTurn.reduce((s, t) => s + t.duplicateMessageBytes, 0)
  const totalDuplicateOverheadBytes = perTurn.reduce((s, t) => s + t.duplicateOverheadBytes, 0)
  const totalDuplicateBytes = perTurn.reduce((s, t) => s + t.totalDuplicateBytes, 0)
  const cursorResets = perTurn.filter((t) => t.cursorReset).length
  const sortedLatencies = perTurn.map((t) => t.latencyMs).sort((a, b) => a - b)
  const p95Idx = Math.min(sortedLatencies.length - 1, Math.floor(sortedLatencies.length * 0.95))

  return {
    mode,
    turnsCompleted: perTurn.filter((t) => t.ok).length,
    turnsAttempted: SCRIPT_TURNS.length,
    successRate: perTurn.filter((t) => t.ok).length / SCRIPT_TURNS.length,
    totalPromptChars,
    totalPromptBytes,
    totalEstimatedInputTokens,
    totalDuplicateMessageBytes,
    totalDuplicateOverheadBytes,
    totalDuplicateBytes,
    overallDuplicateRate: totalPromptBytes > 0 ? totalDuplicateBytes / totalPromptBytes : 0,
    cursorResets,
    explicitConstraintSeenTurns: perTurn.filter((t) => t.explicitConstraintPresent).length,
    naturalConstraintSeenTurns: perTurn.filter((t) => t.naturalConstraintPresent).length,
    totalLatencyMs,
    avgTurnLatencyMs: perTurn.length ? perTurn.reduce((s, t) => s + t.latencyMs, 0) / perTurn.length : 0,
    p95TurnLatencyMs: sortedLatencies[p95Idx] ?? 0,
    perTurn,
    samplePrompts
  }
}

describe('P0 Group Chat Baseline Benchmark (3 Bots x 10 Turns)', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('compares Stateful vs Stateless vs Session-Rotated across identical 3-Bot x 10-Turn workload', async () => {
    const stateful = await runThreeBotTenTurnScenario('stateful')
    const stateless = await runThreeBotTenTurnScenario('stateless')
    const rotated = await runThreeBotTenTurnScenario('session-rotated')

    // Emit Markdown comparison tables and Turn 8 sanitized payload samples for baseline capture.
    const tableRows = [stateful, stateless, rotated].map((s) =>
      `| ${s.mode} | ${s.turnsCompleted}/${s.turnsAttempted} (${(s.successRate * 100).toFixed(0)}%) | ${s.totalPromptChars} | ${s.totalPromptBytes} | ${s.totalEstimatedInputTokens} | ${s.totalDuplicateMessageBytes} | ${s.totalDuplicateOverheadBytes} | ${s.totalDuplicateBytes} | ${(s.overallDuplicateRate * 100).toFixed(1)}% | ${s.cursorResets} | ${s.explicitConstraintSeenTurns}/10 | ${s.naturalConstraintSeenTurns}/10 | ${s.avgTurnLatencyMs.toFixed(2)}ms | ${s.p95TurnLatencyMs.toFixed(2)}ms |`
    )
    const perTurnRows = stateful.perTurn.map((st, idx) => {
      const sl = stateless.perTurn[idx]!
      const sr = rotated.perTurn[idx]!
      return `| T${st.turn} (${st.botName}) | ${st.cursorBefore}->${st.cursorAfter} | ${st.promptChars} (${st.estimatedInputTokens} tok, ${(st.duplicateRate * 100).toFixed(1)}% dup) | ${sl.cursorBefore}->${sl.cursorAfter} | ${sl.promptChars} (${sl.estimatedInputTokens} tok, ${(sl.duplicateRate * 100).toFixed(1)}% dup) | ${sr.cursorBefore}->${sr.cursorAfter} | ${sr.promptChars} (${sr.estimatedInputTokens} tok, ${(sr.duplicateRate * 100).toFixed(1)}% dup) |`
    })
    console.info(
      [
        '\n=== P0 3-Bot x 10-Turn Baseline Summary ===',
        '| Mode | Success | Total Chars | Total UTF-8 Bytes | Est. Input Tokens | Dup Msg Bytes | Dup Frame/Brief Bytes | Total Dup Bytes | Dup Rate | Cursor Resets | Explicit Constraint | Natural Constraint | Avg Latency | P95 Latency |',
        '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
        ...tableRows,
        '\n=== Per-Turn Comparison (Turns 1-10) ===',
        '| Turn (Bot) | Stateful Cursor | Stateful Prompt | Stateless Cursor | Stateless Prompt | Rotated Cursor | Rotated Prompt |',
        '| --- | --- | --- | --- | --- | --- | --- |',
        ...perTurnRows,
        '\n=== Turn 8 (Muse) Sanitized Payload Sample: Stateful ===',
        stateful.samplePrompts[0]?.prompt ?? '',
        '\n=== Turn 8 (Muse) Sanitized Payload Sample: Stateless ===',
        stateless.samplePrompts[0]?.prompt ?? ''
      ].join('\n')
    )

    // 1. All 10 turns complete cleanly in every mode.
    expect(stateful.turnsCompleted).toBe(10)
    expect(stateless.turnsCompleted).toBe(10)
    expect(rotated.turnsCompleted).toBe(10)
    expect(stateful.successRate).toBe(1)
    expect(stateless.successRate).toBe(1)
    expect(rotated.successRate).toBe(1)

    // 2. FACT: Stateless mode resets cursor to 0 on every turn after each bot's first turn (7 resets across 10 turns for 3 bots).
    expect(stateful.cursorResets).toBe(0)
    expect(stateless.cursorResets).toBe(7)
    expect(rotated.cursorResets).toBeGreaterThan(0)

    // 3. FACT: Stateless mode sends significantly more chars, tokens, and repeated transcript bytes than Stateful.
    expect(stateless.totalPromptChars).toBeGreaterThan(stateful.totalPromptChars * 1.6)
    expect(stateless.totalEstimatedInputTokens).toBeGreaterThan(stateful.totalEstimatedInputTokens * 1.6)
    expect(stateless.totalDuplicateMessageBytes).toBeGreaterThan(5_000)
    expect(stateful.totalDuplicateMessageBytes).toBe(0)
    expect(stateless.overallDuplicateRate).toBeGreaterThan(0.4)

    // 4. FACT: Session-rotated mode suffers intermediate replay spikes relative to stateful.
    expect(rotated.totalPromptChars).toBeGreaterThan(stateful.totalPromptChars)
    expect(rotated.totalDuplicateMessageBytes).toBeGreaterThan(0)

    // 5. FACT: Even Stateful mode still repeats non-zero frame/brief overhead on every turn.
    expect(stateful.totalDuplicateOverheadBytes).toBeGreaterThan(1_500)
  })

  it('reproduces retryRoomBrief duplicate user-message append and brief overwrite', async () => {
    const prompts: string[] = []
    let failFirst = true
    const listeners = new Set<AdapterListener>()
    const adapter: PlatformAdapter = {
      id: 'grok',
      name: 'Grok',
      listAccounts: async () => [],
      connect: async () => 'online',
      disconnect: async () => {},
      getStatus: () => 'online',
      subscribe: (l) => { listeners.add(l); return () => listeners.delete(l) },
      onMessage: (l) => {
        const w: AdapterListener = (ev) => { if (ev.type === 'message') l(ev.message) }
        listeners.add(w)
        return () => listeners.delete(w)
      },
      sendMessage: async (msg) => {
        prompts.push(msg.text)
        if (failFirst) {
          failFirst = false
          throw new Error('Synthetic transient network error')
        }
        msg.onAccepted?.()
        for (const l of listeners) {
          l({
            type: 'message',
            message: { id: 'retry_ok', conversationId: msg.conversationId, accountId: msg.accountId, text: '[FINAL] Recovered.', createdAt: Date.now() }
          })
        }
        return { messageId: 'rcpt_retry', acceptedAt: Date.now() }
      }
    }
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
    vi.stubGlobal('window', { electron: {} })

    useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}, roundLimitPauses: {} })
    useBotStore.setState({
      bots: [makeBot('b1', 'grok', 'Grok'), makeBot('b2', 'grok', 'Dot')],
      accounts: {
        acc_b1: { id: 'acc_b1', platformId: 'grok', status: 'online', handle: '@g', displayName: 'Grok' },
        acc_b2: { id: 'acc_b2', platformId: 'grok', status: 'online', handle: '@d', displayName: 'Dot' }
      }
    })

    const room = addRoom('Retry Audit', ['b1', 'b2'], 'manual', 4)
    await submitBrief(room.id, '@Grok synthesize P0 baseline report')
    const afterFailure = useRooms.getState().rooms.find((r) => r.id === room.id)!
    expect(afterFailure.messages.filter((m) => m.author === 'User')).toHaveLength(1)

    // Calling retryRoomBrief appends a SECOND duplicate user message with prepended @Grok instead of retrying in place.
    await retryRoomBrief(room.id)
    const afterRetry = useRooms.getState().rooms.find((r) => r.id === room.id)!
    const userMessages = afterRetry.messages.filter((m) => m.author === 'User')
    expect(userMessages).toHaveLength(2)
    expect(userMessages[1]!.text).toBe('@Grok @Grok synthesize P0 baseline report')
  })

  it('reproduces constraint omission in roomMemory for unprefixed constraints and tight-budget archived decisions', () => {
    const members: RoomMember[] = [
      { botId: 'b_dot', accountId: 'a_dot', platform: 'dot', name: 'Dot', cursor: 0 },
      { botId: 'b_grok', accountId: 'a_grok', platform: 'grok', name: 'Grok', cursor: 0 },
      { botId: 'b_muse', accountId: 'a_muse', platform: 'meta-muse', name: 'Muse', cursor: 0 }
    ]

    // Case A: Natural-language constraint without [CONSTRAINT]/Must/禁止 prefix at line start.
    const unprefixedText =
      'Opening context for the synthetic benchmark run covering architecture alignment and multi-agent review. ' +
      'Please also ensure every rollout keeps zero-downtime migration and never drops historical audit metadata.'
    const messagesA: RoomMessage[] = [
      { id: 'm0', author: 'User', text: unprefixedText, createdAt: 1000 }
    ]
    // Append 9 bot messages plus a follow-up human brief so m0 is no longer the latest human brief
    // AND falls outside default recentWindow=8.
    for (let i = 1; i <= 9; i++) {
      const m = members[i % members.length]!
      messagesA.push({
        id: `m${i}`,
        author: m.name,
        authorBotId: m.botId,
        text: `Turn ${i} discussion body by ${m.name} analyzing protocol payloads and cursor progression across rooms.`,
        createdAt: 1000 + i * 1000
      })
    }
    messagesA.push({
      id: 'm_followup',
      author: 'User',
      text: 'Follow-up brief: @Grok summarize next implementation steps.',
      createdAt: 11_000
    })
    const extracted = extractMessageDecisions(messagesA[0]!)
    expect(extracted).toHaveLength(0)

    const roomA = advanceRoomMemory({
      id: 'room_omit_a',
      title: 'Constraint Omission A',
      members,
      messages: messagesA,
      mode: 'auto',
      limit: 12,
      brief: 'Follow-up brief: @Grok summarize next implementation steps.',
      createdAt: 1000
    })
    const promptA = turnPrompt(roomA, members[1]!, messagesA.at(-1)!)
    // Because m0 is superseded as latest brief, outside recentWindow (8), not extracted into decisions,
    // and clipped at 150 chars in digest, the mid-sentence constraint is silently omitted from turnPrompt.
    expect(promptA).not.toContain('zero-downtime migration')
    expect(promptA).not.toContain('historical audit metadata')

    // Case B: Explicit [CONSTRAINT] human decisions archived under tight memoryMaxChars are omitted from turnPrompt
    // because turnPrompt (model.ts:575-577) never passes includeArchive: true.
    const messagesB: RoomMessage[] = []
    for (let i = 0; i < 16; i++) {
      messagesB.push({
        id: `mb_${i}`,
        author: 'User',
        text: `[CONSTRAINT] Rule-${i}: Preserve invariant #${i} across all sync clients and validate checksums strictly before applying snapshot deltas.`,
        createdAt: 1000 + i * 1000
      })
    }
    const roomB = advanceRoomMemory({
      id: 'room_omit_b',
      title: 'Constraint Omission B',
      members,
      messages: messagesB,
      mode: 'auto',
      limit: 12,
      brief: 'Final convergence brief',
      promptBudget: { preset: 'custom', maxChars: 2400, memoryMaxChars: 420, recentWindow: 4, maxMessageChars: 300 },
      createdAt: 1000
    })
    const promptB = turnPrompt(roomB, members[1]!, messagesB.at(-1)!)
    // Early explicit human constraint Rule-0 is dropped by takeNewestWithinBudget in preselectRenderMemory
    // and never surfaced via includeArchive in turnPrompt.
    expect(promptB).not.toContain('Rule-0')
    expect(promptB).toContain('Rule-15')
  })

  it('quantifies quadratic wire-history compounding on local-session stateless REST providers (gemini/qwen/doubao)', () => {
    // Models geminiClient.ts:200 / qwenClient.ts:165 / doubaoClient.ts:159:
    // roomStore advances cursor because the adapter returns a local sessionId,
    // yet each HTTP POST sends [...localSessionHistory, currentTurnPrompt],
    // re-sending every prior turnPrompt wrapper (frame + brief + delta) and prior reply on the wire.
    const members: RoomMember[] = [
      { botId: 'b_gem', accountId: 'a_gem', platform: 'gemini', name: 'Gemini', sessionId: 'local_sess_1', cursor: 0 },
      { botId: 'b_dot', accountId: 'a_dot', platform: 'dot', name: 'Dot', sessionId: 'dot_sess_1', cursor: 0 },
      { botId: 'b_muse', accountId: 'a_muse', platform: 'meta-muse', name: 'Muse', sessionId: 'muse_sess_1', cursor: 0 }
    ]

    let room: CollabRoom = {
      id: 'room_rest_compound',
      title: 'REST Wire Compounding',
      members,
      messages: [
        {
          id: 'u0',
          author: 'User',
          text: `[CONSTRAINT] ${EXPLICIT_CONSTRAINT}\nAnalyze incremental sync trade-offs.`,
          createdAt: 1000
        }
      ],
      mode: 'auto',
      limit: 12,
      brief: `[CONSTRAINT] ${EXPLICIT_CONSTRAINT}\nAnalyze incremental sync trade-offs.`,
      createdAt: 1000
    }
    room = advanceRoomMemory(room)

    const localApiHistory: Array<{ role: 'user' | 'model'; text: string }> = []
    let cumulativeTurnPromptBytes = 0
    let cumulativeWireBytes = 0
    const wirePerCall: number[] = []

    for (let round = 1; round <= 10; round++) {
      // Simulate peer messages arriving before Gemini's turn.
      room = advanceRoomMemory({
        ...room,
        messages: [
          ...room.messages,
          {
            id: `dot_${round}`,
            author: 'Dot',
            authorBotId: 'b_dot',
            text: `Round ${round} Dot input: verified delta cursor behavior and payload framing overhead across clients.`,
            createdAt: 1000 + round * 100
          }
        ]
      })

      const gemMember = room.members[0]!
      const prompt = turnPrompt(room, gemMember, room.messages.at(-1)!)
      const promptBytes = utf8Bytes(prompt)
      cumulativeTurnPromptBytes += promptBytes

      // What geminiClient.ts / qwenClient.ts / doubaoClient.ts actually transmit over HTTP:
      const wirePayload = [...localApiHistory, { role: 'user' as const, text: prompt }]
      const wireBytes = utf8Bytes(JSON.stringify(wirePayload))
      cumulativeWireBytes += wireBytes
      wirePerCall.push(wireBytes)

      const gemReply = `Round ${round} Gemini reply: confirmed incremental state transfer and schema validation.`
      localApiHistory.push({ role: 'user', text: prompt }, { role: 'model', text: gemReply })

      room = advanceRoomMemory({
        ...room,
        messages: [
          ...room.messages,
          { id: `gem_${round}`, author: 'Gemini', authorBotId: 'b_gem', text: gemReply, createdAt: 1050 + round * 100 }
        ],
        members: room.members.map((m) =>
          m.botId === 'b_gem' ? { ...m, cursor: room.messages.length + 1 } : m
        )
      })
    }

    const amplificationRatio = cumulativeWireBytes / cumulativeTurnPromptBytes
    console.info(
      `\n=== Local-Session Stateless REST Wire Compounding (10 calls) ===\n` +
        `Cumulative turnPrompt bytes: ${cumulativeTurnPromptBytes}\n` +
        `Cumulative HTTP wire bytes:  ${cumulativeWireBytes} (${amplificationRatio.toFixed(2)}x amplification)\n` +
        `Wire bytes per call:         ${wirePerCall.join(', ')}`
    )

    // Wire payload grows monotonically and amplifies total transmitted bytes > 5x over 10 calls.
    expect(wirePerCall[9]!).toBeGreaterThan(wirePerCall[0]! * 7)
    expect(amplificationRatio).toBeGreaterThan(5)
  })
})
