import { testDoc, clickNode, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LunaChatPane, clearLunaChatDraftsForTests } from '@/components/hub-client/LunaChatPane'
import { clearCollapsibleStateForTests } from '@/components/ui/CollapsibleSection'
import { createEmptyScopedHubData, makeHubScopeKey, useHubConnectionStore } from '@/store/hubConnectionStore'
import type { FriendCollabRun } from '@shared/hub/friendCollab'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

const hubId = 'hub-860'
const accountId = 'acct-860'
const convId = 'conv-860'
const scopeKey = makeHubScopeKey(hubId, accountId)
const grokRoute = { hubId, providerId: 'grok' as const, accountId, botId: 'grok-main' }
const geminiRoute = { hubId, providerId: 'gemini' as const, accountId, botId: 'gemini-main' }
const key = (r: { providerId: string; botId: string }) => `${hubId}::${r.providerId}::${accountId}::${r.botId}`
const now = Date.now()

const run = {
  runId: 'run-1',
  collabThreadId: 'cth-1',
  sourceConversationId: convId,
  sourceMessageId: 'msg-user',
  callerRoute: grokRoute,
  callerRouteKey: key(grokRoute),
  callerDisplayName: 'Grok',
  targetRoute: geminiRoute,
  targetRouteKey: key(geminiRoute),
  targetDisplayName: 'Gemini Main',
  topicKey: 'default',
  turnIndex: 1,
  state: 'completed',
  coreQuestion: 'q',
  replySummary: 'MARKER-860',
  createdAtMs: now,
  updatedAtMs: now
} as unknown as FriendCollabRun

const exchange = {
  targetRoute: geminiRoute,
  targetDisplayName: 'Gemini Main',
  collabRunId: 'run-1',
  status: 'completed',
  rawResponse: 'MARKER-860'
}

let root: Root
let container: ReturnType<typeof testDoc.createElement>

function deliver(messageId: string, seq: number, extra: Record<string, unknown>) {
  useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, {
    conversationId: convId,
    opaqueCursor: `cur-${seq}`,
    event: {
      eventId: `ev-${messageId}`,
      conversationId: convId,
      visibleSeq: seq,
      type: 'message.created',
      actorId: extra['authorKind'] === 'bot' ? key(grokRoute) : 'u-owner',
      occurredAtMs: now + seq,
      payload: { messageId, version: 1, ...extra }
    }
  })
}

function deliverReply(text: string, summary: Record<string, unknown>) {
  deliver('msg-reply', 2, {
    text,
    authorKind: 'bot',
    authorRoute: grokRoute,
    metadata: {
      autonomousFriendCollaboration: { orchestratedBy: 'botark_hub', nativeMcpToolCall: false, ...summary }
    }
  })
}

const cards = () => findAll(container, (n) => n.attributes?.['data-testid'] === 'collab-run-card-run-1')
const sources = () => findAll(container, (n) => n.attributes?.['data-testid'] === 'hub-consultation-msg-reply')

beforeEach(() => {
  clearLunaChatDraftsForTests()
  clearCollapsibleStateForTests()
  const participant = { role: 'bot', joinedAtMs: now }
  useHubConnectionStore.setState({
    profiles: [
      {
        id: 'prof-860', displayName: 'Hub', endpointUrl: 'https://hub.synth.invalid',
        wsUrl: 'wss://hub.synth.invalid/ws', hubId, hubVersion: '1', protocolVersion: '1',
        minClientVersion: null, compatibility: null, latencyMs: 1, serverTimeMs: now, clockOffsetMs: 0,
        tlsEnabled: true, connectionState: 'connected', lastError: null, lastProbedAtMs: now,
        accounts: [
          {
            accountId, tenantId: 't', ownerId: 'u-owner', deviceId: 'web', deviceName: 'Web',
            deviceKeyFingerprint: 'fp', sessionId: 's', accessToken: 'tok', refreshToken: 'ref',
            accessExpiresAtMs: now + 3_600_000, refreshExpiresAtMs: now + 86_400_000, scopes: [], pairedAtMs: now
          }
        ]
      }
    ],
    activeProfileId: 'prof-860',
    activeAccountId: accountId,
    wsStatus: 'connected',
    scopedData: {
      [scopeKey]: {
        ...createEmptyScopedHubData(hubId, accountId),
        activeConversationId: convId,
        collabRuns: [run],
        conversationsById: {
          [convId]: {
            tenantId: 't', accountId, conversationId: convId, kind: 'dm', title: 'Grok',
            primaryBotRoute: grokRoute, createdBy: 'u-owner', createdAtMs: now, updatedAtMs: now, latestSeq: 0,
            participants: [
              { ...participant, participantId: 'u-owner', kind: 'human', role: 'owner', displayName: 'Owner' },
              { ...participant, participantId: key(grokRoute), kind: 'bot', role: 'bot', displayName: 'Grok', platformId: 'grok', accountId, route: grokRoute }
            ]
          }
        }
      }
    }
  })
  container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  root = createRoot(container as unknown as Element)
  act(() => root.render(createElement(LunaChatPane, { viewport: 'desktop' })))
  act(() => deliver('msg-user', 1, { text: '问一下 Gemini Main', authorKind: 'human' }))
})

afterEach(() => {
  act(() => root.unmount())
  container.parentNode?.removeChild(container)
})

describe('RHEA-860 Hub consultation source in the synced DM', () => {
  it('replaces the run card with one folded source line, also when the event is delivered twice', () => {
    expect(cards()).toHaveLength(1)
    act(() => {
      deliverReply('Gemini 说可以。', { friendDmExchanges: [exchange] })
      deliverReply('Gemini 说可以。', { friendDmExchanges: [exchange] })
    })
    expect(findAll(container, (n) => n.attributes?.['data-testid'] === 'msg-msg-reply')).toHaveLength(1)
    expect(sources()).toHaveLength(1)
    expect(cards()).toHaveLength(0)
    expect(container.textContent).toContain('由 BotArk Hub 代为咨询 · 来源：Gemini Main')
    expect(container.textContent).not.toContain('MARKER-860')

    act(() => clickNode(findByTestId(container, 'hub-consultation-toggle-msg-reply')!))
    expect(sources()[0]!.textContent).toContain('MARKER-860')
    expect(sources()[0]!.textContent).not.toContain('run-1')
  })

  it('shows an unknown result while folded and credits nobody', () => {
    act(() =>
      deliverReply('结果未知。', {
        friendDmExchanges: [{ ...exchange, status: 'failed', rawResponse: undefined, errorCode: 'CONSULT_RESULT_UNKNOWN' }]
      })
    )
    const line = sources()[0]!.textContent
    expect(line).toContain('Gemini Main 结果未知')
    expect(line).not.toContain('来源')
    expect(line).not.toContain('CONSULT_RESULT_UNKNOWN')
  })

  it('labels long replies too', () => {
    act(() => deliverReply(`# 汇总\n\n${'一段较长的内容。\n\n'.repeat(400)}`, { friendDmExchanges: [exchange] }))
    expect(findByTestId(container, 'long-msg-msg-reply')).toBeDefined()
    expect(sources()).toHaveLength(1)
  })

  it('leaves replies without the Hub marker alone', () => {
    act(() => deliverReply('普通回复', { orchestratedBy: undefined, friendDmExchanges: [exchange] }))
    expect(sources()).toHaveLength(0)
    expect(cards()).toHaveLength(1)
  })

  it('labels rich card replies too', () => {
    const envelope = {
      envelopeId: 'env-1', hubId, providerId: 'grok', accountId, botId: 'grok-main', conversationId: convId,
      messageId: 'msg-reply', state: 'active', createdAtMs: now,
      platformId: 'grok', nativeFallback: { label: '打开 Grok', reason: '在网页中查看', url: 'https://grok.com/' },
      component: { kind: 'choice', title: '选择方案', options: [{ id: 'a', label: 'A' }] }
    }
    const fence = '`'.repeat(3)
    act(() =>
      deliverReply(`请选择\n\n${fence}botark-rich\n${JSON.stringify(envelope)}\n${fence}`, { friendDmExchanges: [exchange] })
    )
    expect(findByTestId(container, 'rich-msg-env-1')).toBeDefined()
    expect(sources()).toHaveLength(1)
  })

  it('drops a finished event card for the same run but keeps running and unrelated ones', () => {
    const event = (messageId: string, seq: number, status: string, collabRunId: string) =>
      deliver(messageId, seq, {
        text: '',
        authorKind: 'bot',
        authorRoute: grokRoute,
        metadata: {
          kind: 'friend_dm_reply', targetDisplayName: 'Gemini Main', status, collabRunId, rawReply: 'R'
        }
      })
    const eventCards = () =>
      findAll(container, (n) => /^collab-event-card-/.test(String(n.attributes?.['data-testid'] ?? '')))
    act(() => {
      event('msg-ev-same', 3, 'completed', 'run-1')
      event('msg-ev-other', 4, 'completed', 'run-other')
      event('msg-ev-live', 5, 'running', 'run-live')
    })
    expect(cards()).toHaveLength(1)
    expect(eventCards()).toHaveLength(2)
    act(() =>
      deliver('msg-reply', 6, {
        text: '好', authorKind: 'bot', authorRoute: grokRoute,
        metadata: {
          autonomousFriendCollaboration: {
            orchestratedBy: 'botark_hub', nativeMcpToolCall: false,
            friendDmExchanges: [exchange, { ...exchange, collabRunId: 'run-live' }]
          }
        }
      })
    )
    expect(sources()).toHaveLength(1)
    expect(cards()).toHaveLength(0)
    expect(eventCards().map((n) => n.attributes!['data-testid'])).toEqual([
      'collab-event-card-msg-ev-other',
      'collab-event-card-msg-ev-live'
    ])
  })
})
