import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import { AdapterError, type AdapterListener, type OutgoingMessage, type PlatformAdapter, type PlatformId } from '@adapters/types'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import { addRoom, stopRoom, submitBrief, useRooms } from './roomStore'

function createFakeAdapter(
  id: PlatformId,
  name: string,
  sendImpl: (msg: OutgoingMessage, listeners: Set<AdapterListener>) => ReturnType<PlatformAdapter['sendMessage']>
): PlatformAdapter {
  const listeners = new Set<AdapterListener>()
  const adapter: PlatformAdapter = {
    id,
    name,
    listAccounts: async () => [],
    connect: async () => 'online',
    disconnect: async () => undefined,
    getStatus: () => 'online',
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onMessage: (cb) =>
      adapter.subscribe((event) => {
        if (event.type === 'message') cb(event.message)
      }),
    sendMessage: (msg) => sendImpl(msg, listeners)
  }
  return adapter
}

describe('Collaboration room Hermes accepted.sessionId persistence (#314)', () => {
  const originalWindow = (globalThis as { window?: unknown }).window

  beforeEach(() => {
    vi.restoreAllMocks()
    useRooms.setState({
      rooms: [],
      speakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {},
      externalAudiences: {}
    })
    useBotStore.setState({
      bots: [
        {
          id: 'bot_hermes',
          name: 'Hermes',
          platformId: 'hermes',
          accountIds: ['acc_h1'],
          activeAccountId: 'acc_h1'
        } as Bot,
        {
          id: 'bot_peer',
          name: 'Peer',
          platformId: 'hark',
          accountIds: ['acc_p1'],
          activeAccountId: 'acc_p1'
        } as Bot
      ],
      accounts: {
        acc_h1: {
          id: 'acc_h1',
          platformId: 'hermes',
          displayName: 'Hermes',
          handle: 'http://127.0.0.1:8642',
          status: 'online'
        },
        acc_p1: {
          id: 'acc_p1',
          platformId: 'hark',
          displayName: 'Peer',
          handle: 'peer@example.com',
          status: 'online'
        }
      }
    })
    ;(globalThis as { window?: unknown }).window = {
      electron: {
        hermes: {
          rpc: vi.fn().mockResolvedValue({ ok: true, data: { ok: true } })
        }
      }
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      ;(globalThis as { window?: unknown }).window = originalWindow
    }
  })

  function stubHermesAdapter(
    sendImpl: (msg: OutgoingMessage, listeners: Set<AdapterListener>) => ReturnType<PlatformAdapter['sendMessage']>
  ) {
    const hermes = createFakeAdapter('hermes', 'Hermes', sendImpl)
    const peer = createFakeAdapter('hark', 'Peer', async () => ({
      messageId: 'peer_noop',
      acceptedAt: Date.now(),
      noReply: true
    }))
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => {
      if (id === 'hermes') return hermes
      if (id === 'hark') return peer
      return undefined
    })
  }

  it('persists accepted sessionId before a stream failure and reuses it on the next turn', async () => {
    const sent: OutgoingMessage[] = []
    stubHermesAdapter(async (msg, listeners) => {
      sent.push(msg)
      if (sent.length === 1) {
        msg.onAccepted?.('hermes_sess_1')
        throw new AdapterError('network', 'Fixture stream disconnected')
      }
      msg.onAccepted?.(msg.sessionId)
      for (const l of listeners) {
        l({
          type: 'message',
          message: {
            id: 'reply_2',
            conversationId: msg.conversationId,
            accountId: msg.accountId,
            sessionId: msg.sessionId,
            text: 'Recovered reply on same session',
            createdAt: Date.now()
          }
        })
      }
      return { messageId: 'out_2', acceptedAt: Date.now(), sessionId: msg.sessionId }
    })

    const room = addRoom('Hermes Stream Resilience', ['bot_hermes', 'bot_peer'], 'manual', 4)
    const initialHermesKey = room.members.find((m) => m.botId === 'bot_hermes')!.hermesSessionKey
    expect(initialHermesKey).toBeTruthy()
    await submitBrief(room.id, '@Hermes first turn')

    const memberAfterFailure = useRooms
      .getState()
      .rooms.find((r) => r.id === room.id)!
      .members.find((m) => m.botId === 'bot_hermes')!
    expect(memberAfterFailure.sessionId).toBe('hermes_sess_1')
    expect(memberAfterFailure.hermesSessionKey).toBe(initialHermesKey)

    await submitBrief(room.id, '@Hermes second turn')
    expect(sent[0]?.sessionId).toBeUndefined()
    expect(sent[1]?.sessionId).toBe('hermes_sess_1')
  })

  it('persists accepted sessionId when the turn times out mid-stream', async () => {
    const sent: OutgoingMessage[] = []
    stubHermesAdapter(async (msg) => {
      sent.push(msg)
      msg.onAccepted?.('hermes_sess_timeout')
      return new Promise<never>(() => undefined)
    })

    const room = addRoom('Hermes Timeout Resilience', ['bot_hermes', 'bot_peer'], 'manual', 4)
    await submitBrief(room.id, '@Hermes slow turn', { timeouts: { prepMs: 50, turnMs: 30 } })

    const memberAfterTimeout = useRooms
      .getState()
      .rooms.find((r) => r.id === room.id)!
      .members.find((m) => m.botId === 'bot_hermes')!
    expect(memberAfterTimeout.sessionId).toBe('hermes_sess_timeout')
  })

  it('does not write accepted sessionId after the turn has been stopped (signal.aborted)', async () => {
    let fireLateAccepted!: (sessionId?: string) => void
    let resolveSend!: () => void
    stubHermesAdapter(
      (msg) =>
        new Promise((resolve) => {
          fireLateAccepted = (sid) => msg.onAccepted?.(sid)
          resolveSend = () => resolve({ messageId: 'out_stopped', acceptedAt: Date.now(), noReply: true })
        })
    )

    const room = addRoom('Hermes Stop Guard', ['bot_hermes', 'bot_peer'], 'manual', 4)
    const runPromise = submitBrief(room.id, '@Hermes abort me')
    await vi.waitFor(() => expect(fireLateAccepted).toBeTypeOf('function'))

    stopRoom(room.id)
    fireLateAccepted('hermes_sess_late')
    resolveSend()
    await runPromise

    const memberAfterStop = useRooms
      .getState()
      .rooms.find((r) => r.id === room.id)!
      .members.find((m) => m.botId === 'bot_hermes')!
    expect(memberAfterStop.sessionId).toBeUndefined()
  })

  it('does not overwrite a member session that was switched or reset in the store before acceptance', async () => {
    let fireAccepted!: (sessionId?: string) => void
    let rejectSend!: (err: Error) => void
    stubHermesAdapter(
      (msg) =>
        new Promise((_resolve, reject) => {
          fireAccepted = (sid) => msg.onAccepted?.(sid)
          rejectSend = reject
        })
    )

    const room = addRoom('Hermes Switch Guard', ['bot_hermes', 'bot_peer'], 'manual', 4)
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) =>
        r.id === room.id
          ? {
              ...r,
              members: r.members.map((m) =>
                m.botId === 'bot_hermes' ? { ...m, sessionId: 'hermes_sess_initial', cursor: 2, briefKey: 'bk_1' } : m
              )
            }
          : r
      )
    }))

    const runPromise = submitBrief(room.id, '@Hermes in-flight turn')
    await vi.waitFor(() => expect(fireAccepted).toBeTypeOf('function'))

    // Simulate switching the member session in store while the turn is in flight.
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) =>
        r.id === room.id
          ? {
              ...r,
              members: r.members.map((m) =>
                m.botId === 'bot_hermes' ? { ...m, sessionId: 'hermes_sess_manual', cursor: 0, briefKey: undefined } : m
              )
            }
          : r
      )
    }))

    fireAccepted('hermes_sess_rotated_stale')
    rejectSend(new AdapterError('network', 'Stream disconnected'))
    await runPromise

    const member = useRooms
      .getState()
      .rooms.find((r) => r.id === room.id)!
      .members.find((m) => m.botId === 'bot_hermes')!
    expect(member.sessionId).toBe('hermes_sess_manual')
  })

  it('resets cursor and briefKey when accepted sessionId rotates to a new session before a stream failure', async () => {
    stubHermesAdapter(async (msg) => {
      msg.onAccepted?.('hermes_sess_rotated')
      throw new AdapterError('network', 'Stream broke after rotation')
    })

    const room = addRoom('Hermes Rotation Reset', ['bot_hermes', 'bot_peer'], 'manual', 4)
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) =>
        r.id === room.id
          ? {
              ...r,
              members: r.members.map((m) =>
                m.botId === 'bot_hermes'
                  ? {
                      ...m,
                      sessionId: 'hermes_sess_old',
                      hermesSessionKey: `${room.id}-bot_hermes`,
                      cursor: 4,
                      briefKey: 'existing_brief_key'
                    }
                  : m
              )
            }
          : r
      )
    }))

    await submitBrief(room.id, '@Hermes trigger rotation')

    const member = useRooms
      .getState()
      .rooms.find((r) => r.id === room.id)!
      .members.find((m) => m.botId === 'bot_hermes')!
    expect(member.sessionId).toBe('hermes_sess_rotated')
    expect(member.cursor).toBe(0)
    expect(member.briefKey).toBeUndefined()
  })
})
