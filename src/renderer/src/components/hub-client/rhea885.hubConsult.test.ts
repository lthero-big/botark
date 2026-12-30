import { testDoc, clickNode, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LunaChatPane, clearLunaChatDraftsForTests } from '@/components/hub-client/LunaChatPane'
import { hubConsultCandidates, isHubConsultCommand, parseHubConsultCard } from '@/lib/hubConsult'
import { createEmptyScopedHubData, makeHubScopeKey, mergeSnapshotMessages, useHubConnectionStore } from '@/store/hubConnectionStore'
import { canRetryCollabRun, HUB_CONSULT_TOPIC } from '@shared/hub/friendCollab'
import type { HubBotDirectoryItem } from '@shared/hub/types'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

const hubId = 'hub-885'
const accountId = 'acct-885'
const convId = 'conv-885'
const scopeKey = makeHubScopeKey(hubId, accountId)
const now = Date.now()
const route = (providerId: string, botId: string, account = accountId) => ({ hubId, providerId, accountId: account, botId })
const keyOf = (r: ReturnType<typeof route>) => `${r.hubId}::${r.providerId}::${r.accountId}::${r.botId}`
const grok = route('grok', 'grok-main')
const gemini = route('gemini', 'gemini-main')

const consult = (extra: Record<string, unknown> = {}) => ({
  consultId: 'hcs_1',
  stage: 'awaiting_confirmation',
  origin: 'proposal',
  proposedBy: 'Helper',
  targets: [{ routeKey: keyOf(gemini), displayName: 'Gemini Main', providerId: 'gemini', accountAlias: '工作号' }],
  question: '第一行\n**1+1** 等于几？',
  attachments: [{ attachmentId: 'att_1', name: '图.png' }],
  approvalId: 'appr_1',
  expiresAtMs: now + 600_000,
  binding: 'sig-1',
  ...extra
})
const message = (hubConsult: unknown, extra: Record<string, unknown> = {}) => ({
  tenantId: 't', messageId: 'msg-card', conversationId: convId, seq: 2, authorId: 'hub:consult', authorKind: 'bot',
  authorDisplayName: 'BotArk Hub', authorDeviceId: 'hub-consult', text: '给旧客户端的文字', version: 1, status: 'active',
  metadata: { hubConsult }, createdAtMs: now, updatedAtMs: now, ...extra
})

type Reply = { status?: number; body?: unknown }
let requests: { url: string; body: Record<string, unknown> }[]
let answer: (url: string) => Reply | Error
let root: Root
let container: ReturnType<typeof testDoc.createElement>

const setProfile = (extra: Record<string, unknown>) =>
  useHubConnectionStore.setState((s) => ({ profiles: s.profiles.map((p) => ({ ...p, ...extra })) }))
const show = (msg: unknown) =>
  act(() =>
    useHubConnectionStore.setState((s) => ({
      scopedData: {
        ...s.scopedData,
        [scopeKey]: { ...s.scopedData[scopeKey]!, messagesByConversationId: { [convId]: [msg as never] } }
      }
    }))
  )
const messages = () => useHubConnectionStore.getState().scopedData[scopeKey]!.messagesByConversationId[convId] ?? []
const send = (text: string, extra: Record<string, unknown> = {}) =>
  useHubConnectionStore.getState().sendMessage({ conversationId: convId, text, ...extra })
const card = () => findByTestId(container, 'hub-consult-msg-card')
const shown = () => container.textContent ?? ''

beforeEach(() => {
  clearLunaChatDraftsForTests()
  requests = []
  answer = () => ({ body: {} })
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
    const r = answer(String(url))
    if (r instanceof Error) throw r
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: { 'Content-Type': 'application/json' } })
  })
  const participant = { role: 'bot', joinedAtMs: now }
  useHubConnectionStore.setState({
    profiles: [
      {
        id: 'prof-885', displayName: 'Hub', endpointUrl: 'https://hub.synth.invalid',
        wsUrl: 'wss://hub.synth.invalid/ws', hubId, hubVersion: '1', protocolVersion: '1',
        minClientVersion: null, compatibility: null, latencyMs: 1, serverTimeMs: now, clockOffsetMs: 0,
        tlsEnabled: true, connectionState: 'connected', lastError: null, lastProbedAtMs: now,
        capabilities: ['hub-consult-v1'],
        accounts: [
          {
            accountId, tenantId: 't', ownerId: 'u-owner', deviceId: 'web', deviceName: 'Web',
            deviceKeyFingerprint: 'fp', sessionId: 's', accessToken: 'tok', refreshToken: 'ref',
            accessExpiresAtMs: now + 3_600_000, refreshExpiresAtMs: now + 86_400_000, scopes: [], pairedAtMs: now
          }
        ]
      }
    ],
    activeProfileId: 'prof-885',
    activeAccountId: accountId,
    wsStatus: 'connected',
    scopedData: {
      [scopeKey]: {
        ...createEmptyScopedHubData(hubId, accountId),
        activeConversationId: convId,
        conversationsById: {
          [convId]: {
            tenantId: 't', accountId, conversationId: convId, kind: 'dm', title: 'Grok',
            primaryBotRoute: grok, createdBy: 'u-owner', createdAtMs: now, updatedAtMs: now, latestSeq: 0,
            participants: [
              { ...participant, participantId: 'u-owner', kind: 'human', role: 'owner', displayName: 'Owner' },
              { ...participant, participantId: keyOf(grok), kind: 'bot', role: 'bot', displayName: 'Grok', platformId: 'grok', accountId, route: grok }
            ]
          }
        }
      }
    }
  } as never)
  container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  root = createRoot(container as unknown as Element)
  act(() => root.render(createElement(LunaChatPane, { viewport: 'desktop' })))
})

afterEach(() => {
  act(() => root.unmount())
  container.parentNode?.removeChild(container)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('consultation commands and cards (RHEA-885)', () => {
  it('reads commands by the same rule as the Hub', () => {
    for (const t of ['/ask', '/ASK Gemini Main：1', '  /compare a, b: x', '/ask：1']) expect(isHubConsultCommand(t), t).toBe(true)
    for (const t of ['', '/asking a', '/ask-me', '/ask/x', '请 /ask a：1', '> /ask a：1']) expect(isHubConsultCommand(t), t).toBe(false)
  })

  it('takes nothing but the Hub’s own message for a card', () => {
    expect(parseHubConsultCard(message(consult()) as never)?.question).toContain('1+1')
    for (const extra of [{ authorId: keyOf(grok) }, { authorKind: 'human' }, { authorId: 'u-owner', authorKind: 'human' }]) {
      expect(parseHubConsultCard(message(consult(), extra) as never)).toBeNull()
      show(message(consult(), extra))
      expect(card()).toBeUndefined()
      expect(findByTestId(container, 'hub-consult-approve-msg-card')).toBeUndefined()
    }
    expect(parseHubConsultCard(message({ stage: 'other' }) as never)).toBeNull()
  })

  it('offers only bots of the same account that can be asked now', () => {
    const bot = (r: ReturnType<typeof route>, extra = {}) =>
      ({ route: r, routeKey: keyOf(r), enabled: true, acceptsDelegation: true, locality: 'cloud_bot', onlineStatus: 'online', ...extra }) as unknown as HubBotDirectoryItem
    const bots = [
      bot(gemini), bot(grok), bot(route('qwen', 'off'), { enabled: false }), bot(route('qwen', 'closed'), { acceptsDelegation: false }),
      bot(route('qwen', 'other', 'acct-x')), bot(route('qwen', 'away'), { onlineStatus: 'offline' })
    ]
    expect(hubConsultCandidates(bots, [], accountId, keyOf(grok)).map((b) => b.route.botId)).toEqual(['gemini-main'])
  })
})

describe('the card in the chat', () => {
  it('shows exactly what will be sent and confirms exactly that', async () => {
    show(message(consult()))
    for (const text of ['BotArk Hub', 'Helper 建议咨询', '还没有发送', 'Gemini Main', '工作号', '图.png', '不附带本聊天的其他消息']) {
      expect(shown()).toContain(text)
    }
    // The question is plain text, so formatting cannot hide a part of it.
    expect(findByTestId(container, 'hub-consult-question-msg-card')?.textContent).toBe('第一行\n**1+1** 等于几？')
    expect(shown()).not.toContain('给旧客户端的文字')

    answer = () => ({ body: { ok: true, message: message(consult({ stage: 'running' }), { version: 2 }) } })
    await act(async () => clickNode(findByTestId(container, 'hub-consult-approve-msg-card')!))
    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toContain('/approvals/appr_1/decide')
    expect(requests[0]!.body).toEqual({ decision: 'approved', binding: 'sig-1' })
    expect(card()?.attributes?.['data-consult-stage']).toBe('running')
    expect(findByTestId(container, 'hub-consult-approve-msg-card')).toBeUndefined()
  })

  it('declines without a consultation', async () => {
    show(message(consult()))
    answer = () => ({ body: { ok: true, message: message(consult({ stage: 'declined' }), { version: 2, text: '已选择不发送' }) } })
    await act(async () => clickNode(findByTestId(container, 'hub-consult-reject-msg-card')!))
    expect(requests[0]!.body['decision']).toBe('rejected')
    expect(shown()).toContain('已选择不发送')
  })

  it('cannot be confirmed once it expired, while offline or without its signature', () => {
    show(message(consult({ expiresAtMs: now - 1 })))
    expect(card()?.attributes?.['data-consult-stage']).toBe('expired')
    expect(findByTestId(container, 'hub-consult-approve-msg-card')).toBeUndefined()
    show(message(consult({ binding: '' })))
    expect(findByTestId(container, 'hub-consult-approve-msg-card')?.attributes).toHaveProperty('disabled')
    show(message(consult()))
    expect(findByTestId(container, 'hub-consult-approve-msg-card')?.attributes).not.toHaveProperty('disabled')
    act(() => setProfile({ connectionState: 'offline' }))
    expect(findByTestId(container, 'hub-consult-approve-msg-card')?.attributes).toHaveProperty('disabled')
  })

  it('names each source of a result, and never the bot of this chat', () => {
    const exchange = { targetRoute: gemini, targetDisplayName: 'Gemini Main', status: 'completed', rawResponse: '答案是 2' }
    show(
      message(consult({ stage: 'completed' }), {
        metadata: {
          hubConsult: consult({ stage: 'completed' }),
          autonomousFriendCollaboration: {
            orchestratedBy: 'botark_hub', nativeMcpToolCall: false, friendDmExchanges: [exchange],
            rejectedTargets: [{ target: '术语库', errorCode: 'BOT_REVOKED' }]
          }
        }
      })
    )
    const text = card()?.textContent ?? ''
    for (const part of ['BotArk Hub', 'Gemini Main', '答案是 2', '术语库', '授权已撤销']) expect(text).toContain(part)
    expect(text).not.toContain('Grok')
    expect(findAll(container, (n) => n.attributes?.['data-testid'] === 'hub-consultation-msg-card')).toHaveLength(0)
  })

  it('follows an update over WS, but never back to an older version', () => {
    show(message(consult({ stage: 'running' }), { version: 2 }))
    const edited = (version: number, stage: string) =>
      act(() =>
        useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, {
          conversationId: convId, opaqueCursor: `c-${version}-${stage}`,
          event: {
            eventId: `e-${version}-${stage}`, conversationId: convId, visibleSeq: 10 + version, type: 'message.edited', actorId: 'hub:consult',
            occurredAtMs: now, payload: { messageId: 'msg-card', version, text: 'x', metadata: { hubConsult: consult({ stage }) }, attachments: [{ attachmentId: 'att_out', name: 'o.png' }] }
          }
        } as never)
      )
    edited(3, 'failed')
    expect(card()?.attributes?.['data-consult-stage']).toBe('failed')
    expect(messages()[0]!.attachments).toHaveLength(1)
    edited(1, 'awaiting_confirmation')
    expect(card()?.attributes?.['data-consult-stage']).toBe('failed')
  })
})

describe('deleting a card', () => {
  const live = (type: string, payload: Record<string, unknown>, visibleSeq: number) =>
    act(() =>
      useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, {
        conversationId: convId, opaqueCursor: `cur-${visibleSeq}`,
        event: { eventId: `ev-${visibleSeq}`, conversationId: convId, visibleSeq, type, actorId: 'u-owner', occurredAtMs: now + visibleSeq, payload }
      } as never)
    )
  const preview = () =>
    useHubConnectionStore.getState().scopedData[scopeKey]!.previews.find((p) => p.conversationId === convId)!
  /** A live deletion also asks the Hub again. Waits for it, so that it cannot reach into the next test. */
  const { syncActiveHub } = useHubConnectionStore.getState()
  const sync = vi.fn(async () => {})
  const synced = () => vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(1))
  beforeEach(() => {
    sync.mockClear()
    useHubConnectionStore.setState({ syncActiveHub: sync as never })
  })
  afterEach(() => useHubConnectionStore.setState({ syncActiveHub }))
  const secret = /1\+1|图\.png|给旧客户端的文字/
  const older = message(undefined, { messageId: 'msg-0', seq: 1, authorId: 'u-owner', authorKind: 'human', text: '早先的话', metadata: undefined })
  const load = (msgs: unknown[]) =>
    act(() =>
      useHubConnectionStore.setState((s) => ({
        scopedData: {
          ...s.scopedData,
          [scopeKey]: {
            ...s.scopedData[scopeKey]!,
            messagesByConversationId: { [convId]: msgs as never },
            previews: [{
              conversationId: convId, kind: 'dm', title: 'Grok', lastVisibleSeq: 2, lastMessagePreview: '给旧客户端的文字',
              lastMessageAuthor: 'hub:consult', lastActivityAtMs: now, unreadCount: 0, pinned: false
            }] as never
          }
        }
      }))
    )

  it('leaves nothing of it when another device deletes it, also not from an older snapshot', async () => {
    const before = message(consult())
    load([older, before])
    live('message.deleted', { messageId: 'msg-card' }, 3)
    expect(messages()[1]).toMatchObject({ status: 'deleted', text: '' })
    expect(JSON.stringify(messages())).not.toMatch(secret)
    expect(preview()).toMatchObject({ lastMessagePreview: '早先的话', lastMessageAuthor: 'u-owner' })
    expect(card()).toBeUndefined()

    // A page that was read before the deletion, and a late edit.
    const merged = mergeSnapshotMessages([older, before] as never, messages())
    expect(merged[1]!.status).toBe('deleted')
    expect(JSON.stringify(merged)).not.toMatch(secret)
    live('message.edited', { messageId: 'msg-card', version: 9, text: '1+1', metadata: { hubConsult: consult() } }, 4)
    expect(JSON.stringify(messages())).not.toMatch(secret)
    await synced()
  })

  it('clears the preview when the messages are not loaded or the card was the only one', async () => {
    for (const msgs of [[], [message(consult())]]) {
      load(msgs)
      live('message.deleted', { messageId: 'msg-card' }, 3)
      expect(preview().lastMessagePreview).toBe('')
    }
    await synced()
  })

  it('does the same on the device that deletes it', async () => {
    load([older, message(consult())])
    answer = () => ({ body: { ok: true, data: message(consult(), { status: 'deleted', text: '', deletedAtMs: now }) } })
    await act(async () => {
      expect(await useHubConnectionStore.getState().deleteMessage(convId, 'msg-card')).toBe(true)
    })
    expect(JSON.stringify(messages())).not.toMatch(secret)
    expect(preview().lastMessagePreview).toBe('早先的话')
  })
})

describe('sending a consultation', () => {
  const posted = { body: { data: message(undefined, { messageId: 'msg-user', seq: 1, authorId: 'u-owner', authorKind: 'human', metadata: undefined }), deduplicated: false, hubConsult: message(consult({ stage: 'running' })) } }

  it('posts once and starts no run of this chat’s bot, for commands and picked bots', async () => {
    answer = () => posted
    for (const extra of [{}, { consultTargets: [keyOf(gemini)] }]) {
      requests = []
      const text = 'consultTargets' in extra ? '1+1' : '/ask Gemini Main：1+1'
      await act(async () => expect(await send(text, extra)).toEqual({ ok: true }))
      expect(requests).toHaveLength(1)
      expect(requests[0]!.url).toContain(`/conversations/${convId}/messages`)
      expect(requests[0]!.body['text']).toBe(text)
      expect(requests[0]!.body['consultTargets']).toEqual('consultTargets' in extra ? [keyOf(gemini)] : undefined)
      expect(requests[0]!.body).not.toHaveProperty('mentions')
      expect(messages().map((m) => m.messageId)).toEqual(['msg-user', 'msg-card'])
    }
  })

  it('repeats a lost request with the same key and says so when that fails too', async () => {
    let n = 0
    answer = () => (n++ === 0 ? new TypeError('network') : posted)
    await act(async () => expect((await send('/ask Gemini Main：1')).ok).toBe(true))
    expect(requests).toHaveLength(2)
    expect(requests[0]!.body['idempotencyKey']).toBe(requests[1]!.body['idempotencyKey'])

    requests = []
    act(() => setProfile({ connectionState: 'connected' }))
    answer = () => new TypeError('network')
    await act(async () => expect((await send('/ask Gemini Main：1')).ok).toBe(false))
    expect(requests).toHaveLength(2)
    expect(useHubConnectionStore.getState().scopedData[scopeKey]!.offlineOutbox).toHaveLength(0)
  })

  it('is never queued offline and never adds a file the user left out', async () => {
    await act(async () => {
      expect((await send('1', { consultTargets: [keyOf(gemini)], attachmentIds: ['a', 'b'], authorizedAttachmentIds: ['a'] })).ok).toBe(false)
      setProfile({ connectionState: 'offline' })
      expect((await send('/ask Gemini Main：1')).ok).toBe(false)
    })
    expect(requests).toHaveLength(0)
    expect(useHubConnectionStore.getState().scopedData[scopeKey]!.offlineOutbox).toHaveLength(0)
  })

  it('sends nothing when a command and picked bots contradict, or outside a private chat', async () => {
    await act(async () => {
      expect((await send('/ask Gemini Main：1', { consultTargets: [keyOf(gemini)] })).ok).toBe(false)
      useHubConnectionStore.setState((s) => {
        const data = s.scopedData[scopeKey]!
        const conv = data.conversationsById[convId]!
        const group = { ...conv, kind: 'group' as const }
        return { scopedData: { ...s.scopedData, [scopeKey]: { ...data, conversationsById: { [convId]: group } } } }
      })
      expect((await send('/compare Gemini Main, Hermes：1')).ok).toBe(false)
    })
    expect(requests).toHaveLength(0)
    expect(useHubConnectionStore.getState().scopedData[scopeKey]!.offlineOutbox).toHaveLength(0)
  })

  it('offers no retry for a consultation', () => {
    const run = { state: 'failed', retryable: true, topicKey: 'other' } as const
    expect(canRetryCollabRun(run)).toBe(true)
    expect(canRetryCollabRun({ ...run, topicKey: 'hub-consulting' })).toBe(true)
    expect(canRetryCollabRun({ ...run, topicKey: `${HUB_CONSULT_TOPIC}:hcs_1` })).toBe(false)
  })

  it('offers the picker only where the Hub supports it', () => {
    expect(findByTestId(container, 'composer-consult-btn')).toBeDefined()
    act(() => setProfile({ capabilities: [] }))
    expect(findByTestId(container, 'composer-consult-btn')).toBeUndefined()
  })
})
