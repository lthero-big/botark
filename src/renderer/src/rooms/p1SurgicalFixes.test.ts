import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import { DsBotAdapter } from '@adapters/dsbot/DsBotAdapter'
import { GrokBotAdapter } from '@adapters/grokbot/GrokBotAdapter'
import type { GrokRequest } from '@adapters/grokbot/grokRequests'
import { clearGrokAuth, setGrokAuth } from '@adapters/grokbot/tokenStore'
import type {
  ConnectionStatus,
  IncomingMessage,
  OutgoingMessage,
  PlatformAdapter,
  SendReceipt
} from '@adapters/types'
import type { DsBotMainEvent, DsBotRpcRequest, DsBotRpcResponse } from '@shared/ipc'
import { resetOutboxPumpLifecycle } from '@/services/outboxDispatcher'
import { useBotStore } from '@/store/botStore'
import { selectRoomOutboxQueues, useOutboxStore } from '@/store/outboxStore'
import { deriveRoomTasks } from '@/workspace/roomTasks'
import type { Bot, BotAccount } from '@/types'
import type { CollabRoom, RoomMember, RoomMessage } from './model'
import { extractMessageArtifacts } from './roomMemory'
import {
  deliverQueuedRoomMemberTurn,
  flushRoomPersistence,
  retryRoomBrief,
  stopRoom,
  submitBrief,
  useRooms
} from './roomStore'

function makeBot(id: string, name: string, platformId: Bot['platformId'], accountId: string, selectedAgentId?: string): Bot {
  return {
    id,
    name,
    emoji: '',
    description: '',
    platformId,
    groupId: 'g1',
    accountIds: [accountId],
    activeAccountId: accountId,
    ...(selectedAgentId ? { selectedAgentId } : {}),
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

function makeAccount(id: string, platformId: BotAccount['platformId'], name: string, status: ConnectionStatus = 'online'): BotAccount {
  return { id, platformId, displayName: name, handle: name, status }
}

describe('RHEA-626 P1 surgical fixes regression suite', () => {
  beforeEach(() => {
    resetOutboxPumpLifecycle()
    useOutboxStore.setState({
      available: false,
      hydrated: true,
      queues: {},
      forceSendIds: new Set<string>(),
      error: null
    })
    useRooms.setState({
      rooms: [],
      speakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {},
      slackDestinations: {},
      externalAudiences: {}
    })
  })

  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    clearGrokAuth('acc_grok_unit')
    clearGrokAuth('acc_grok_bench')
    clearGrokAuth('acc_grok_cancel')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe('1. GrokBotAdapter & DsBotAdapter SendReceipt.sessionId + multi-turn cursor continuity', () => {
    it('GrokBotAdapter returns stable sessionId for room turns while keeping wire default sessionId empty string', async () => {
      const seenRpc: GrokRequest[] = []
      let sendCount = 0
      vi.stubGlobal('window', {
        electron: {
          grok: {
            onEvent: () => () => undefined,
            rpc: vi.fn(async (req: GrokRequest) => {
              seenRpc.push(req)
              if (req.op === 'listAgents') return { ok: true, data: { agents: [{ id: 'ag_grok_1', name: 'Grok' }] } }
              if (req.op === 'sendUserMessage') {
                sendCount++
                return { ok: true, data: {} }
              }
              if (req.op === 'watchUntilReply') {
                return { ok: true, data: { messages: [{ messageId: `grok_r_${sendCount}`, text: `Reply ${sendCount}` }] } }
              }
              return { ok: true, data: {} }
            })
          }
        }
      })

      const adapter = new GrokBotAdapter()
      setGrokAuth({ accountId: 'acc_grok_unit', signedIn: true, machineId: 'm_synth' })

      // Turn 1: room turn with default Grok session (undefined -> wire '')
      const r1 = await adapter.sendMessage({
        accountId: 'acc_grok_unit',
        conversationId: 'room-turn-1',
        agentId: 'ag_grok_1',
        text: 'Turn 1 prompt'
      })
      expect(r1.sessionId).toBe('grok-default:ag_grok_1')

      // Turn 2: caller passes back synthetic sessionId; wire protocol MUST normalize it back to ''
      const r2 = await adapter.sendMessage({
        accountId: 'acc_grok_unit',
        conversationId: 'room-turn-2',
        agentId: 'ag_grok_1',
        sessionId: r1.sessionId,
        text: 'Turn 2 prompt'
      })
      expect(r2.sessionId).toBe('grok-default:ag_grok_1')

      const sendCalls = seenRpc.filter((r): r is Extract<GrokRequest, { op: 'sendUserMessage' }> => r.op === 'sendUserMessage')
      const watchCalls = seenRpc.filter((r): r is Extract<GrokRequest, { op: 'watchUntilReply' }> => r.op === 'watchUntilReply')
      expect(sendCalls.map((c) => c.sessionId)).toEqual(['', ''])
      expect(watchCalls.map((c) => c.sessionId)).toEqual(['', ''])

      // selectOptionWidget must also normalize synthetic default sessionId to ''
      await adapter.selectOptionWidget({
        accountId: 'acc_grok_unit',
        conversationId: 'room-turn-2',
        hostMessageId: 'grok_r_2',
        widget: {
          kind: 'option',
          widgetId: 'w_1',
          entryId: 'entry_1',
          options: ['Yes'],
          optionValues: ['yes'],
          buttonStyle: 'dotted_lines',
          baseVersion: 1
        },
        selectedText: 'Yes',
        optionIndex: 0,
        agentId: 'ag_grok_1',
        sessionId: r2.sessionId
      })
      const widgetCall = seenRpc.find((r): r is Extract<GrokRequest, { op: 'respondWidget' }> => r.op === 'respondWidget')
      expect(widgetCall?.sessionId).toBe('')

      // 1:1 direct chat with default session must NOT leak synthetic sessionId into bot.activeSessionId
      const directReceipt = await adapter.sendMessage({
        accountId: 'acc_grok_unit',
        conversationId: 'direct-conv-1',
        agentId: 'ag_grok_1',
        text: 'Direct hello'
      })
      expect(directReceipt.sessionId).toBeUndefined()
    })

    it('GrokBotAdapter prefers upstream response sessionId/session_id over input and synthetic fallback', async () => {
      const seenSendSessions: Array<string | undefined> = []
      vi.stubGlobal('window', {
        electron: {
          grok: {
            onEvent: () => () => undefined,
            rpc: vi.fn(async (req: GrokRequest) => {
              if (req.op === 'listAgents') return { ok: true, data: { agents: [{ id: 'ag_grok_1', name: 'Grok' }] } }
              if (req.op === 'sendUserMessage') {
                seenSendSessions.push(req.sessionId)
                return { ok: true, data: { session_id: 'grok_real_sess_99' } }
              }
              if (req.op === 'watchUntilReply') {
                return { ok: true, data: { messages: [{ messageId: 'grok_r_real', text: 'Real session reply' }] } }
              }
              return { ok: true, data: {} }
            })
          }
        }
      })

      const adapter = new GrokBotAdapter()
      setGrokAuth({ accountId: 'acc_grok_unit', signedIn: true })

      const r1 = await adapter.sendMessage({
        accountId: 'acc_grok_unit',
        conversationId: 'room-turn-real-1',
        agentId: 'ag_grok_1',
        text: 'Hello real session'
      })
      expect(r1.sessionId).toBe('grok_real_sess_99')

      const r2 = await adapter.sendMessage({
        accountId: 'acc_grok_unit',
        conversationId: 'room-turn-real-2',
        agentId: 'ag_grok_1',
        sessionId: r1.sessionId,
        text: 'Follow up real session'
      })
      expect(r2.sessionId).toBe('grok_real_sess_99')
      expect(seenSendSessions).toEqual(['', 'grok_real_sess_99'])
    })

    it('roomStore cancelPlatformTurn strips synthetic Grok default sessionId on InterruptGrokBotAgentRun', async () => {
      const interruptCalls: Array<Record<string, unknown>> = []
      let releaseSend!: () => void
      const sendBlocked = new Promise<void>((resolve) => {
        releaseSend = resolve
      })

      vi.stubGlobal('window', {
        electron: {
          grok: {
            onEvent: () => () => undefined,
            rpc: vi.fn(async (req: GrokRequest) => {
              if (req.op === 'listAgents') return { ok: true, data: { agents: [{ id: 'ag_grok_cancel', name: 'Grok' }] } }
              if (req.op === 'call' && req.method === 'InterruptGrokBotAgentRun') {
                interruptCalls.push((req.params ?? {}) as Record<string, unknown>)
                return { ok: true, data: {} }
              }
              if (req.op === 'sendUserMessage') {
                await sendBlocked
                return { ok: true, data: {} }
              }
              return { ok: true, data: {} }
            })
          }
        }
      })

      const grok = new GrokBotAdapter()
      setGrokAuth({ accountId: 'acc_grok_cancel', signedIn: true })
      await grok.connect('acc_grok_cancel')
      vi.spyOn(adapterRegistry, 'get').mockReturnValue(grok)

      useBotStore.setState({
        bots: [makeBot('bot_grok_c', 'Grok', 'grok', 'acc_grok_cancel', 'ag_grok_cancel')],
        accounts: { acc_grok_cancel: makeAccount('acc_grok_cancel', 'grok', 'Grok', 'online') },
        typing: {},
        activity: {},
        messages: {}
      })

      const room: CollabRoom = {
        id: 'room-grok-cancel',
        title: 'Grok Cancel Test',
        brief: '',
        mode: 'manual',
        limit: 4,
        members: [
          {
            botId: 'bot_grok_c',
            accountId: 'acc_grok_cancel',
            platform: 'grok',
            name: 'Grok',
            agentId: 'ag_grok_cancel',
            sessionId: 'grok-default:ag_grok_cancel',
            cursor: 1
          }
        ],
        messages: []
      }
      useRooms.setState({ rooms: [room] })

      const turnPromise = submitBrief(room.id, '@Grok cancel me')
      await vi.waitFor(() => expect(useRooms.getState().speakers[room.id]).toBe('Grok'))
      stopRoom(room.id)
      releaseSend()
      await turnPromise

      await vi.waitFor(() => expect(interruptCalls).toHaveLength(1))
      expect(interruptCalls[0]).toEqual({ agent_id: 'ag_grok_cancel', reason: 'user_interrupt' })
      expect(interruptCalls[0]).not.toHaveProperty('session_id')
    })

    it('DsBotAdapter returns upstream sessionId or stable fallback in SendReceipt', async () => {
      const listeners = new Set<(ev: DsBotMainEvent) => void>()
      let mode: 'none' | 'upstream' = 'none'
      const rpc = vi.fn(async (req: DsBotRpcRequest): Promise<DsBotRpcResponse> => {
        if (req.op === 'listTargets') {
          return { ok: true, data: [{ id: 'bot:chief', rawId: 'chief', kind: 'bot', name: 'Chief', main: true }] }
        }
        if (req.op === 'sendMessage') {
          for (const fn of listeners) {
            fn({
              type: 'stream',
              accountId: req.accountId,
              agentId: req.agentId,
              conversationId: req.botId,
              requestId: req.requestId,
              messageId: 'ds_m1',
              text: 'DS reply',
              done: true
            })
          }
          return {
            ok: true,
            data: mode === 'upstream'
              ? { messageId: 'ds_m1', replyText: 'DS reply', sessionId: 'ds_upstream_42' }
              : { messageId: 'ds_m1', replyText: 'DS reply' }
          }
        }
        return { ok: true, data: {} }
      })

      vi.stubGlobal('window', {
        electron: {
          dsBot: {
            authStatus: vi.fn().mockResolvedValue({ accountId: 'acc_ds1', signedIn: true, mode: 'channel' }),
            clearAuth: vi.fn().mockResolvedValue({ accountId: 'acc_ds1', signedIn: false }),
            rpc,
            onEvent: (fn: (ev: DsBotMainEvent) => void) => {
              listeners.add(fn)
              return () => listeners.delete(fn)
            }
          }
        }
      })

      const adapter = new DsBotAdapter()
      await adapter.connect('acc_ds1')

      // Fallback stable sessionId when upstream omits sessionId
      const r1 = await adapter.sendMessage({
        accountId: 'acc_ds1',
        conversationId: 'room-turn-ds-1',
        agentId: 'bot:chief',
        text: 'Turn 1'
      })
      expect(r1.sessionId).toBe('dsbot:acc_ds1:bot:chief')

      // Preserves passed sessionId when upstream omits sessionId
      const r2 = await adapter.sendMessage({
        accountId: 'acc_ds1',
        conversationId: 'room-turn-ds-2',
        agentId: 'bot:chief',
        sessionId: 'ds_custom_sess',
        text: 'Turn 2'
      })
      expect(r2.sessionId).toBe('ds_custom_sess')

      // Prefers upstream sessionId when provided
      mode = 'upstream'
      const r3 = await adapter.sendMessage({
        accountId: 'acc_ds1',
        conversationId: 'room-turn-ds-3',
        agentId: 'bot:chief',
        sessionId: 'ds_custom_sess',
        text: 'Turn 3'
      })
      expect(r3.sessionId).toBe('ds_upstream_42')
    })

    it('3-Bot x 10-Turn group chat with real GrokBotAdapter + DsBotAdapter advances cursors with 0 resets and shrinks prompt payload', async () => {
      const dsListeners = new Set<(ev: DsBotMainEvent) => void>()
      const peerListeners = new Set<(m: IncomingMessage) => void>()

      const grokWireSessionIds: Array<string | undefined> = []
      const turnStats: Array<{
        turn: number
        bot: 'grok' | 'ds-bot' | 'peer'
        promptChars: number
        estTokens: number
        cursorBefore: number
        sessionIdBefore?: string
      }> = []

      // Synthetic 10-turn relay schedule: Grok -> DS-Bot -> Peer -> Grok -> DS-Bot -> Peer -> Grok -> DS-Bot -> Peer -> Grok [FINAL]
      const schedule: Array<{ bot: 'grok' | 'ds-bot' | 'peer'; nextHandoff?: string; final?: boolean }> = [
        { bot: 'grok', nextHandoff: 'bot_ds' },
        { bot: 'ds-bot', nextHandoff: 'bot_peer' },
        { bot: 'peer', nextHandoff: 'bot_grok' },
        { bot: 'grok', nextHandoff: 'bot_ds' },
        { bot: 'ds-bot', nextHandoff: 'bot_peer' },
        { bot: 'peer', nextHandoff: 'bot_grok' },
        { bot: 'grok', nextHandoff: 'bot_ds' },
        { bot: 'ds-bot', nextHandoff: 'bot_peer' },
        { bot: 'peer', nextHandoff: 'bot_grok' },
        { bot: 'grok', final: true }
      ]
      let turnIdx = 0
      const filler = 'Synthetic architectural analysis paragraph for benchmark measurement. '.repeat(8)

      const recordTurn = (bot: 'grok' | 'ds-bot' | 'peer', prompt: string) => {
        const currentRoom = useRooms.getState().rooms.find((r) => r.id === 'room-bench-10')!
        const memberId = bot === 'grok' ? 'bot_grok' : bot === 'ds-bot' ? 'bot_ds' : 'bot_peer'
        const member = currentRoom.members.find((m) => m.botId === memberId)!
        turnStats.push({
          turn: turnIdx + 1,
          bot,
          promptChars: prompt.length,
          estTokens: Math.ceil(prompt.length / 4),
          cursorBefore: member.cursor,
          sessionIdBefore: member.sessionId
        })
      }

      const makeReplyBody = (stepIndex: number): string => {
        const step = schedule[stepIndex]!
        if (step.final) {
          return `[FINAL]\n[DECISION] Finalized turn ${stepIndex + 1} consensus.\n${filler}`
        }
        return `[HANDOFF] ["${step.nextHandoff}"]\nTurn ${stepIndex + 1} findings from ${step.bot}: ${filler}`
      }

      vi.stubGlobal('window', {
        electron: {
          grok: {
            onEvent: () => () => undefined,
            rpc: vi.fn(async (req: GrokRequest) => {
              if (req.op === 'listAgents') return { ok: true, data: { agents: [{ id: 'ag_grok_b', name: 'Grok' }] } }
              if (req.op === 'sendUserMessage') {
                grokWireSessionIds.push(req.sessionId)
                recordTurn('grok', req.text)
                return { ok: true, data: {} }
              }
              if (req.op === 'watchUntilReply') {
                const idx = turnIdx++
                return {
                  ok: true,
                  data: { messages: [{ messageId: `grok_turn_${idx + 1}`, text: makeReplyBody(idx) }] }
                }
              }
              return { ok: true, data: {} }
            })
          },
          dsBot: {
            authStatus: vi.fn().mockResolvedValue({ accountId: 'acc_ds_bench', signedIn: true, mode: 'channel' }),
            clearAuth: vi.fn().mockResolvedValue({ accountId: 'acc_ds_bench', signedIn: false }),
            rpc: vi.fn(async (req: DsBotRpcRequest): Promise<DsBotRpcResponse> => {
              if (req.op === 'listTargets') {
                return { ok: true, data: [{ id: 'bot:ds_bench', rawId: 'ds_bench', kind: 'bot', name: 'DSBot', main: true }] }
              }
              if (req.op === 'sendMessage') {
                recordTurn('ds-bot', req.text ?? '')
                const idx = turnIdx++
                const reply = makeReplyBody(idx)
                for (const fn of dsListeners) {
                  fn({
                    type: 'stream',
                    accountId: req.accountId,
                    agentId: req.agentId,
                    conversationId: req.botId,
                    requestId: req.requestId,
                    messageId: `ds_turn_${idx + 1}`,
                    text: reply,
                    done: true
                  })
                }
                return { ok: true, data: { messageId: `ds_turn_${idx + 1}`, replyText: reply } }
              }
              return { ok: true, data: {} }
            }),
            onEvent: (fn: (ev: DsBotMainEvent) => void) => {
              dsListeners.add(fn)
              return () => dsListeners.delete(fn)
            }
          }
        }
      })

      const grokAdapter = new GrokBotAdapter()
      setGrokAuth({ accountId: 'acc_grok_bench', signedIn: true, machineId: 'm_bench' })
      await grokAdapter.connect('acc_grok_bench')

      const dsAdapter = new DsBotAdapter()
      await dsAdapter.connect('acc_ds_bench')

      const peerAdapter = {
        id: 'dot',
        name: 'Peer',
        getStatus: () => 'online' as const,
        connect: async () => 'online' as const,
        disconnect: async () => undefined,
        listAccounts: async () => [],
        subscribe: () => () => undefined,
        onMessage: (cb: (m: IncomingMessage) => void) => {
          peerListeners.add(cb)
          return () => peerListeners.delete(cb)
        },
        sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
          recordTurn('peer', msg.text)
          const idx = turnIdx++
          const reply = makeReplyBody(idx)
          msg.onAccepted?.()
          for (const cb of [...peerListeners]) {
            cb({
              id: `peer_turn_${idx + 1}`,
              conversationId: msg.conversationId,
              accountId: msg.accountId,
              sessionId: 'peer_sess_1',
              text: reply,
              createdAt: Date.now()
            })
          }
          return { messageId: `peer_rcpt_${idx + 1}`, acceptedAt: Date.now(), sessionId: 'peer_sess_1' }
        }
      } as unknown as PlatformAdapter

      vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => {
        if (id === 'grok') return grokAdapter
        if (id === 'ds-bot') return dsAdapter
        return peerAdapter
      })

      useBotStore.setState({
        bots: [
          makeBot('bot_grok', 'Grok', 'grok', 'acc_grok_bench', 'ag_grok_b'),
          makeBot('bot_ds', 'DSBot', 'ds-bot', 'acc_ds_bench', 'bot:ds_bench'),
          makeBot('bot_peer', 'Peer', 'dot', 'acc_peer_bench')
        ],
        accounts: {
          acc_grok_bench: makeAccount('acc_grok_bench', 'grok', 'Grok', 'online'),
          acc_ds_bench: makeAccount('acc_ds_bench', 'ds-bot', 'DSBot', 'online'),
          acc_peer_bench: makeAccount('acc_peer_bench', 'dot', 'Peer', 'online')
        },
        typing: {},
        activity: {},
        messages: {}
      })

      const room: CollabRoom = {
        id: 'room-bench-10',
        title: '3-Bot 10-Turn Benchmark',
        brief: '',
        mode: 'auto',
        limit: 12,
        members: [
          { botId: 'bot_grok', accountId: 'acc_grok_bench', platform: 'grok', name: 'Grok', agentId: 'ag_grok_b', cursor: 0 },
          { botId: 'bot_ds', accountId: 'acc_ds_bench', platform: 'ds-bot', name: 'DSBot', agentId: 'bot:ds_bench', cursor: 0 },
          { botId: 'bot_peer', accountId: 'acc_peer_bench', platform: 'dot', name: 'Peer', cursor: 0 }
        ],
        messages: []
      }
      useRooms.setState({ rooms: [room] })

      const longBrief =
        '@Grok Evaluate hub messaging protocol with 3 bots over 10 turns. ' +
        'Constraint: preserve every decision and avoid duplicate history replay. ' +
        'Synthetic context detail. '.repeat(12)
      await submitBrief(room.id, longBrief)

      const finalRoom = useRooms.getState().rooms.find((r) => r.id === room.id)!
      const grokMember = finalRoom.members.find((m) => m.botId === 'bot_grok')!
      const dsMember = finalRoom.members.find((m) => m.botId === 'bot_ds')!

      // Count cursor resets on Turn 2+ for each bot (cursorBefore === 0 on subsequent turns)
      const seenBots = new Set<string>()
      let cursorResets = 0
      for (const s of turnStats) {
        if (seenBots.has(s.bot) && s.cursorBefore === 0) cursorResets++
        seenBots.add(s.bot)
      }
      const totalChars = turnStats.reduce((acc, s) => acc + s.promptChars, 0)
      const totalEstTokens = turnStats.reduce((acc, s) => acc + s.estTokens, 0)
      const grokDsChars = turnStats
        .filter((s) => s.bot === 'grok' || s.bot === 'ds-bot')
        .reduce((acc, s) => acc + s.promptChars, 0)

      console.info(
        '[RHEA-626-BENCH]',
        JSON.stringify({
          turns: turnStats.length,
          cursorResets,
          totalChars,
          totalEstTokens,
          grokDsChars,
          grokFinalCursor: grokMember.cursor,
          grokFinalSessionId: grokMember.sessionId,
          dsFinalCursor: dsMember.cursor,
          dsFinalSessionId: dsMember.sessionId,
          grokWireSessionIds
        })
      )

      expect(turnStats).toHaveLength(10)
      expect(cursorResets).toBe(0)
      expect(grokMember.sessionId).toBe('grok-default:ag_grok_b')
      expect(dsMember.sessionId).toBe('dsbot:acc_ds_bench:bot:ds_bench')
      expect(grokMember.cursor).toBeGreaterThan(0)
      expect(dsMember.cursor).toBeGreaterThan(0)
      expect(grokWireSessionIds).toEqual(['', '', '', ''])
      expect(finalRoom.finalId).toBeDefined()
    })
  })

  describe('2. roomMemory BARE_PATH_RE natural-language slash pair filtering', () => {
    it('does not extract natural-language slash pairs as file artifacts', () => {
      const msg: RoomMessage = {
        id: 'm_nl',
        author: 'User',
        text: [
          'Compare frame/brief behavior during edit/retry cycles.',
          'Toggle read/write permissions on/off and answer yes/no.',
          'Review before/after metrics for Grok/DS-Bot input/output handling (v1/v2).'
        ].join('\n')
      }
      const artifacts = extractMessageArtifacts(msg)
      console.info('[RHEA-626-BARE-PATH-NL]', JSON.stringify(artifacts.map((a) => a.ref)))
      expect(artifacts.filter((a) => a.kind === 'file')).toEqual([])
    })

    it('preserves legitimate bare paths, workspace-anchored paths, hidden paths, backtick paths, and @file refs', () => {
      const msg: RoomMessage = {
        id: 'm_valid',
        author: 'Muse',
        authorBotId: 'bot_muse',
        text: [
          'Updated src/shared/mobileSync.ts:120 and docs/spec/release.md.',
          'Checked ./foo/bar, ../cfg/app, ~/notes/todo, /etc/hosts, README.md, src/rooms, .github/workflows, a/b/c, and foo/bar:12.',
          'Also inspected backtick-wrapped `custom/dir` and `frame/brief`.'
        ].join('\n'),
        references: [{ label: '@file custom/ref-dir', text: 'content' }]
      }
      const refs = extractMessageArtifacts(msg).map((a) => a.ref)
      for (const expected of [
        'src/shared/mobileSync.ts:120',
        'docs/spec/release.md',
        './foo/bar',
        '../cfg/app',
        '~/notes/todo',
        'hosts',
        'README.md',
        'src/rooms',
        '.github/workflows',
        'a/b/c',
        'foo/bar:12',
        'custom/dir',
        'frame/brief',
        'custom/ref-dir'
      ]) {
        expect(refs).toContain(expected)
      }
    })
  })

  describe('3. retryRoomBrief in-place retry without duplicate User messages or @Name stacking', () => {
    it('retries failed member in-place across multiple retries without appending User messages or stacking @Name', async () => {
      const roster: RoomMember[] = [
        { botId: 'bot_grok', accountId: 'acc_grok', platform: 'hark', name: 'Grok', cursor: 0 },
        { botId: 'bot_peer', accountId: 'acc_peer', platform: 'hark', name: 'Peer', cursor: 0 }
      ]
      let attempts = 0
      const sentAccounts: string[] = []
      const listeners = new Set<(m: IncomingMessage) => void>()

      vi.stubGlobal('window', {
        electron: {
          hark: { rpc: vi.fn().mockResolvedValue({ ok: true, data: { conversationId: 'conv-retry' } }) }
        }
      })

      const adapter = {
        id: 'hark',
        name: 'Hark',
        getStatus: () => 'online' as const,
        connect: vi.fn(async () => 'online' as const),
        subscribe: () => () => undefined,
        onMessage: (cb: (m: IncomingMessage) => void) => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
          sentAccounts.push(msg.accountId)
          attempts++
          if (attempts <= 2) {
            throw new Error(`Transient failure #${attempts}`)
          }
          msg.onAccepted?.()
          for (const cb of [...listeners]) {
            cb({
              id: `reply_${attempts}`,
              conversationId: msg.conversationId,
              accountId: msg.accountId,
              text: '[FINAL]\n重试恢复成功',
              createdAt: Date.now()
            })
          }
          return { messageId: `rcpt_${attempts}`, acceptedAt: Date.now(), sessionId: 'conv-retry' }
        }
      } as unknown as PlatformAdapter
      vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)

      useBotStore.setState({
        bots: roster.map((m) => makeBot(m.botId, m.name, m.platform, m.accountId)),
        accounts: Object.fromEntries(roster.map((m) => [m.accountId, makeAccount(m.accountId, m.platform, m.name)])),
        typing: {},
        activity: {},
        messages: {}
      })

      const room: CollabRoom = {
        id: 'room-retry-inplace',
        title: 'Retry Test',
        brief: '',
        mode: 'manual',
        limit: 6,
        members: roster,
        messages: []
      }
      useRooms.setState({ rooms: [room] })

      await submitBrief(room.id, '@Grok 请评审方案')
      await retryRoomBrief(room.id)
      await retryRoomBrief(room.id)

      const updated = useRooms.getState().rooms.find((r) => r.id === room.id)!
      const userMessages = updated.messages.filter((m) => !m.authorBotId && m.author === 'User')
      console.info(
        '[RHEA-626-RETRY]',
        JSON.stringify({
          userMessageCount: userMessages.length,
          brief: updated.brief,
          sentAccounts
        })
      )

      expect(userMessages).toHaveLength(1)
      expect(userMessages[0]?.text).toBe('@Grok 请评审方案')
      expect(updated.brief).toBe('@Grok 请评审方案')
      expect(updated.brief).not.toContain('@Grok @Grok')
      expect(sentAccounts).toEqual(['acc_grok', 'acc_grok', 'acc_grok'])
      expect(updated.messages.at(-1)).toMatchObject({ author: 'Grok', final: true })
      expect(useRooms.getState().errors[room.id]).toBeUndefined()
      expect(deriveRoomTasks(updated).counts.open).toBe(0)
    })
  })

  describe('4. submitBrief preserves unsent outbox items for other members in the same room', () => {
    it('does not wipe queued offline member outbox items when a new brief is submitted to the same room', async () => {
      const roster: RoomMember[] = [
        { botId: 'alpha', accountId: 'acc_alpha', platform: 'hark', name: 'Alpha', cursor: 0 },
        { botId: 'beta', accountId: 'acc_beta', platform: 'hark', name: 'Beta', cursor: 0 }
      ]
      let betaOffline = true
      const sentTo: string[] = []
      const listeners = new Set<(m: IncomingMessage) => void>()

      vi.stubGlobal('window', {
        electron: {
          hark: { rpc: vi.fn().mockResolvedValue({ ok: true, data: { conversationId: 'conv-outbox' } }) }
        }
      })

      const adapter = {
        id: 'hark',
        name: 'Hark',
        getStatus: (accountId: string) => (accountId === 'acc_beta' && betaOffline ? 'offline' : 'online'),
        connect: vi.fn(async (accountId: string) => (accountId === 'acc_beta' && betaOffline ? 'offline' : 'online')),
        subscribe: () => () => undefined,
        onMessage: (cb: (m: IncomingMessage) => void) => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
          sentTo.push(msg.accountId)
          msg.onAccepted?.()
          const isFirstAlpha = msg.accountId === 'acc_alpha' && sentTo.filter((a) => a === 'acc_alpha').length === 1
          const text = isFirstAlpha
            ? '[HANDOFF] ["beta"]\n请 Beta 审核边界条件'
            : msg.accountId === 'acc_alpha'
              ? 'Alpha 收到补充说明'
              : '[FINAL]\nBeta 已完成离线队列任务'
          for (const cb of [...listeners]) {
            cb({
              id: `r_${sentTo.length}`,
              conversationId: msg.conversationId,
              accountId: msg.accountId,
              text,
              createdAt: Date.now()
            })
          }
          return { messageId: `rcpt_${sentTo.length}`, acceptedAt: Date.now(), sessionId: 'conv-outbox' }
        }
      } as unknown as PlatformAdapter
      vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)

      useBotStore.setState({
        bots: roster.map((m) => makeBot(m.botId, m.name, m.platform, m.accountId)),
        accounts: {
          acc_alpha: makeAccount('acc_alpha', 'hark', 'Alpha', 'online'),
          acc_beta: makeAccount('acc_beta', 'hark', 'Beta', 'offline')
        },
        typing: {},
        activity: {},
        messages: {}
      })

      const room: CollabRoom = {
        id: 'room-outbox-preserve',
        title: 'Outbox Preserve Room',
        brief: '',
        mode: 'auto',
        limit: 4,
        members: roster,
        messages: []
      }
      useRooms.setState({ rooms: [room] })

      // Brief 1: Alpha hands off to offline Beta -> queued in room outbox
      await submitBrief(room.id, '@Alpha 先评估并交给 Beta')
      const beforeQueues = selectRoomOutboxQueues(room.id)(useOutboxStore.getState())
      expect(beforeQueues).toHaveLength(1)
      expect(beforeQueues[0]?.items).toHaveLength(1)

      // Brief 2: User submits a follow-up brief to Alpha while Beta is still offline
      await submitBrief(room.id, '@Alpha 补充一个背景约束')
      // Flush any async outbox mutations
      await new Promise((resolve) => setTimeout(resolve, 20))

      const afterQueues = selectRoomOutboxQueues(room.id)(useOutboxStore.getState())
      console.info(
        '[RHEA-626-OUTBOX]',
        JSON.stringify({
          beforeCount: beforeQueues[0]?.items.length ?? 0,
          afterCount: afterQueues[0]?.items.length ?? 0,
          pausedReason: afterQueues[0]?.paused?.reason ?? null
        })
      )

      expect(afterQueues).toHaveLength(1)
      expect(afterQueues[0]?.items).toHaveLength(1)
      expect(afterQueues[0]?.paused).toBeUndefined()

      // Explicit stopRoom must still pause the preserved room outbox with reason 'room-stopped'
      stopRoom(room.id)
      await new Promise((resolve) => setTimeout(resolve, 20))
      const pausedQueues = selectRoomOutboxQueues(room.id)(useOutboxStore.getState())
      expect(pausedQueues[0]?.paused?.reason).toBe('room-stopped')
      await useOutboxStore.getState().resume(pausedQueues[0]!.key)

      // Once Beta comes online, its preserved outbox turn delivers cleanly
      betaOffline = false
      const resumedQueues = selectRoomOutboxQueues(room.id)(useOutboxStore.getState())
      const delivered = await deliverQueuedRoomMemberTurn(resumedQueues[0]!.items[0]!)
      expect(delivered.ok).toBe(true)
      expect(sentTo).toEqual(['acc_alpha', 'acc_alpha', 'acc_beta'])
    })
  })
})
