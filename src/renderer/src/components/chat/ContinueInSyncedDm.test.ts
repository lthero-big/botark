import { testDoc, clickNode, findAll } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ContinueInSyncedDm } from '@/components/chat/ContinueInSyncedDm'
import { useOverlayStore } from '@/lib/overlay'
import { usePeerSelection } from '@/services/peerSelection'
import { useBotStore } from '@/store/botStore'
import { createEmptyScopedHubData, makeHubScopeKey, useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'

// Real stores throughout; only the network is replaced, so each response can be held back.
const hubId = 'hub-860'
const A = makeHubScopeKey(hubId, 'acct-a')
const B = makeHubScopeKey(hubId, 'acct-b')
const route = { hubId, providerId: 'grok' as const, accountId: 'acct-a', botId: 'grok-main' }
const routeKey = `${hubId}::grok::acct-a::grok-main`
const now = Date.now()

let root: Root
let container: ReturnType<typeof testDoc.createElement>
let direct: Array<(convId: string) => void>
let snapshots: Array<{ convId: string; reply: () => void }>
let acks: string[]
let sent: string[]
const listeners = new Map<string, Set<(event: Event) => void>>()

class FakeSocket {
  static OPEN = 1
  readyState = 1
  send(frame: string) { sent.push(frame) }
  close() {}
}

const conversation = (conversationId: string) => ({
  tenantId: 't', accountId: 'acct-a', conversationId, kind: 'dm', title: 'Grok', primaryBotRoute: route,
  createdBy: 'u', createdAtMs: now, updatedAtMs: now, latestSeq: 1, participants: []
})
const hub = () => useHubConnectionStore.getState()
const active = (scope: string) => hub().scopedData[scope]?.activeConversationId ?? null
const surface = () => useUnifiedSurfaceStore.getState().activeSurface
const button = () => findAll(container, (n) => n.nodeName === 'BUTTON')[0]!
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)) })
const render = () =>
  act(() => root.render(createElement(ContinueInSyncedDm, { botId: 'local-grok', mappedBotRouteKey: routeKey })))
async function click(expectedRequests: number) {
  act(() => clickNode(button()))
  await vi.waitFor(() => expect(direct).toHaveLength(expectedRequests))
}
const answer = async (index: number, convId = 'conv-synced') => { direct[index]!(convId); await settle() }
const unread = () => hub().scopedData[A]!.previews.find((p) => p.conversationId === 'conv-synced')!.unreadCount
const subscribed = () =>
  sent.map((f) => JSON.parse(f)).filter((f) => f.type === 'subscribe').map((f) => f.conversationId)
const shareListeners = () => listeners.get('bothub:open-share')?.size ?? 0
/** The synced DM is still unread, was not reported as read, and was not subscribed. */
function expectUntouched() {
  expect(unread()).toBe(3)
  expect(acks.filter((u) => u.includes('conv-synced'))).toEqual([])
  expect(subscribed()).not.toContain('conv-synced')
}
const stages = ['DM request', 'snapshot'] as const
/** Runs a click to its end, with `action` happening while the given request is pending. */
async function runWhile(stage: (typeof stages)[number], action: () => void) {
  await click(1)
  if (stage === 'DM request') action()
  await answer(0)
  if (stage === 'snapshot') {
    expect(snapshots.map((s) => s.convId)).toEqual(['conv-synced'])
    action()
  }
  await answerSnapshots()
}
const answerSnapshots = async () => { await settle(); for (const s of snapshots.splice(0)) s.reply(); await settle() }

beforeEach(async () => {
  sent = []
  listeners.clear()
  // The shared test window ignores events.
  Object.assign(window, {
    addEventListener: (type: string, fn: (event: Event) => void) =>
      listeners.set(type, (listeners.get(type) ?? new Set()).add(fn)),
    removeEventListener: (type: string, fn: (event: Event) => void) => listeners.get(type)?.delete(fn),
    dispatchEvent: (event: Event) => { for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event); return true }
  })
  vi.stubGlobal('WebSocket', FakeSocket)
  direct = []
  snapshots = []
  acks = []
  vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
    const url = String(input)
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })
    if (url.endsWith('/conversations/direct')) {
      return new Promise((resolve) =>
        direct.push((id) => resolve(json({ ok: true, created: false, conversation: conversation(id) })))
      )
    }
    const convId = /conversations\/([^/]+)\/snapshot/.exec(url)?.[1]
    if (convId) {
      return new Promise((resolve) =>
        snapshots.push({
          convId,
          reply: () => resolve(json({ conversation: conversation(convId), messages: [], resumeCursor: 'c' }))
        })
      )
    }
    if (url.includes('ticket')) return Promise.resolve(json({ ok: true, ticket: 'x' }))
    if (url.endsWith('/relay-jobs')) return Promise.resolve(json({ ok: true, jobs: [] }))
    acks.push(url)
    return Promise.resolve(json({ ok: true }))
  })
  const account = (accountId: string) => ({
    accountId, tenantId: 't', ownerId: 'u', deviceId: 'd', deviceName: 'Mac', deviceKeyFingerprint: 'f',
    sessionId: accountId, accessToken: `tok-${accountId}`, refreshToken: 'r', accessExpiresAtMs: now + 3_600_000,
    refreshExpiresAtMs: now + 86_400_000, scopes: [], pairedAtMs: now
  })
  useHubConnectionStore.setState({
    profiles: [{
      id: 'p', displayName: 'Hub', endpointUrl: 'https://hub.synth.invalid', wsUrl: 'wss://hub.synth.invalid/ws',
      hubId, hubVersion: '1', protocolVersion: '1', minClientVersion: null, compatibility: null, latencyMs: 1,
      serverTimeMs: now, clockOffsetMs: 0, tlsEnabled: true, connectionState: 'connected', lastError: null,
      lastProbedAtMs: now, accounts: [account('acct-a'), account('acct-b')]
    }],
    activeProfileId: 'p', activeAccountId: 'acct-a', wsStatus: 'connected', pendingPermalinkJump: null,
    scopedData: {
      [A]: {
        ...createEmptyScopedHubData(hubId, 'acct-a'), lastSyncedAtMs: now,
        previews: [{
          conversationId: 'conv-synced', kind: 'dm', title: 'Grok', pinned: false, lastVisibleSeq: 0,
          unreadCount: 3, lastActivityAtMs: now
        }],
        bots: [{
          tenantId: 't', route, routeKey, displayName: 'Grok', providerId: 'grok', accountAlias: 'a',
          disambiguationLabel: 'Grok', collaborationMode: 'isolated_account', visibilityScope: 'owner_only',
          mainSessionDirectDmAuthorized: true, mainSessionAuthVersion: 1, enabled: true,
          locality: 'desktop_local_node', onlineStatus: 'online', capabilities: [], acceptsDelegation: false
        }]
      },
      [B]: { ...createEmptyScopedHubData(hubId, 'acct-b'), lastSyncedAtMs: now, activeConversationId: 'conv-b-own' }
    }
  })
  useBotStore.setState({
    selectedBotId: 'local-grok', settingsOpen: false, canvasOpen: false, liveRunsOpen: false, webSessionOpen: false,
    addBotOpen: false, onboardingOpen: false, paletteOpen: false
  })
  useUnifiedSurfaceStore.setState({ activeSurface: 'bot', hubOpsDrawer: null, newHubConversationOpen: false, contextInspectorOpen: false })
  useOverlayStore.setState({ count: 0 })
  usePeerSelection.getState().clear()
  await hub().connectActiveWs()
  useHubConnectionStore.setState({ wsStatus: 'connected' })
  sent = []
  container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  root = createRoot(container as unknown as Element)
  render()
})

afterEach(() => {
  act(() => root.unmount())
  container.parentNode?.removeChild(container)
  hub().disconnectActive()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ContinueInSyncedDm (RHEA-860)', () => {
  it('opens the synced chat when the user waits for it, and only then marks it read', async () => {
    await click(1)
    await answer(0)
    expect(active(A)).toBeNull()
    expectUntouched()
    await answerSnapshots()
    expect(active(A)).toBe('conv-synced')
    expect(surface()).toBe('hub-conversation')
    expect(unread()).toBe(0)
    expect(acks.filter((u) => u.includes('conv-synced'))).toHaveLength(1)
    expect(subscribed()).toEqual(['conv-synced'])
  })

  it('stays hidden until the first sync has finished', () => {
    act(() => useHubConnectionStore.setState((s) => ({
      scopedData: { ...s.scopedData, [A]: { ...s.scopedData[A]!, lastSyncedAtMs: null } }
    })))
    expect(findAll(container, (n) => n.nodeName === 'BUTTON')).toHaveLength(0)
    expect(container.textContent).toBe('')
  })

  it.each(stages)('leaves everything alone when another conversation is chosen during the %s', async (stage) => {
    await runWhile(stage, () => act(() => void hub().selectConversation('conv-other')))
    expect(active(A)).toBe('conv-other')
    expectUntouched()
    expect(hub().scopedData[A]!.conversationsById['conv-synced']).toBeDefined()
    // The conversation the user did choose is read and subscribed as usual.
    expect(acks.some((u) => u.includes('conv-other'))).toBe(true)
    expect(subscribed()).toContain('conv-other')
  })

  it.each(stages)('keeps accounts apart when switching during the %s', async (stage) => {
    await runWhile(stage, () => act(() => useHubConnectionStore.setState({ activeAccountId: 'acct-b' })))
    expect(active(A)).toBeNull()
    expect(active(B)).toBe('conv-b-own')
    expect(hub().scopedData[B]!.conversationsById['conv-synced']).toBeUndefined()
    expectUntouched()
  })

  const surfaces = useUnifiedSurfaceStore
  const shareDialog = (botId?: string) =>
    window.dispatchEvent(new CustomEvent('bothub:open-share', { detail: botId ? { botId } : undefined }))
  const openOverlay = () => useOverlayStore.setState((s) => ({ count: s.count + 1 }))
  const closeOverlay = () => useOverlayStore.setState((s) => ({ count: s.count - 1 }))
  const visits: Array<[string, () => void, () => void]> = [
    ['another surface', () => surfaces.setState({ activeSurface: 'hub-conversation' }), () => surfaces.setState({ activeSurface: 'bot' })],
    ['another bot', () => useBotStore.setState({ selectedBotId: 'x' }), () => useBotStore.setState({ selectedBotId: 'local-grok' })],
    ['settings', () => useBotStore.setState({ settingsOpen: true }), () => useBotStore.setState({ settingsOpen: false })],
    ['the directory drawer', () => surfaces.getState().openHubOpsDrawer('directory'), () => surfaces.getState().closeHubOpsDrawer()],
    ['the new chat dialog', () => surfaces.getState().setNewHubConversationOpen(true), () => surfaces.getState().setNewHubConversationOpen(false)],
    ['the context inspector', () => surfaces.getState().toggleContextInspector(), () => surfaces.getState().setContextInspectorOpen(false)],
    // The share dialog reports only that it opened; closing it sends nothing.
    ['the share dialog', () => shareDialog('local-grok'), () => {}],
    ['a share dialog for no bot in particular', () => shareDialog(), () => {}],
    ['any other dialog or menu', openOverlay, closeOverlay]
  ]
  describe.each(stages)('during the %s', (stage) => {
    it.each(visits)('does not navigate after a visit to %s, even once the user is back', async (_name, leave, comeBack) => {
      await runWhile(stage, () => { act(leave); act(comeBack) })
      expect(active(A)).toBeNull()
      expect(surface()).toBe('bot')
      expectUntouched()
    })

    it.each(visits.filter(([name]) => name !== 'another surface' && name !== 'another bot'))(
      'does not navigate while %s is open',
      async (_name, leave, comeBack) => {
        await runWhile(stage, () => act(leave))
        expect(active(A)).toBeNull()
        expect(surface()).toBe('bot')
        expectUntouched()
        act(comeBack)
      }
    )
  })

  it('does not navigate over a viewer that only shows up in the page', async () => {
    await runWhile('snapshot', () => {
      vi.spyOn(document, 'querySelector').mockImplementation((q) =>
        q.includes('aria-modal') ? (testDoc.createElement('div') as unknown as Element) : null
      )
    })
    expect(surface()).toBe('bot')
    expectUntouched()
  })

  it('ignores a share dialog for another bot', async () => {
    await runWhile('snapshot', () => shareDialog('someone-else'))
    expect(surface()).toBe('hub-conversation')
  })

  it('stops listening once the request ends or the chat unmounts', async () => {
    expect(shareListeners()).toBe(0)
    await click(1)
    expect(shareListeners()).toBe(1)
    await answer(0)
    await answerSnapshots()
    expect(shareListeners()).toBe(0)

    act(() => surfaces.setState({ activeSurface: 'bot' }))
    await click(2)
    expect(shareListeners()).toBe(1)
    act(() => root.render(null))
    expect(shareListeners()).toBe(0)
  })

  it('lets only the latest request navigate after a remount, whatever the order of answers', async () => {
    for (const order of [[1, 0], [0, 1]]) {
      const base = direct.length
      await click(base + 1)
      act(() => root.render(null))
      render()
      await click(base + 2)
      for (const i of order) await answer(base + i, i === 0 ? 'conv-stale' : 'conv-latest')
      await answerSnapshots()
      expect(active(A)).toBe('conv-latest')
      expect(surface()).toBe('hub-conversation')
      act(() => useUnifiedSurfaceStore.setState({ activeSurface: 'bot' }))
    }
  })

  it('RHEA-999 R2-P1: stale in-flight message link B cannot cancel a later ContinueInSyncedDm C in either resolution order, and newer navigation while C waits still cancels C', async () => {
    const contextResolvers: Record<string, () => void> = {}
    const relayJobUrls: string[] = []
    const baseFetch = vi.mocked(globalThis.fetch).getMockImplementation()!
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = String(input)
      if (url.endsWith('/relay-jobs')) {
        relayJobUrls.push(url)
        return Promise.resolve(new Response(JSON.stringify({ ok: true, jobs: [] }), { status: 200 }))
      }
      const ctxMatch = /\/conversations\/([^/]+)\/messages\/([^/]+)\/context/.exec(url)
      if (ctxMatch) {
        const [, convId, msgId] = ctxMatch
        return new Promise<Response>((resolve) => {
          contextResolvers[convId!] = () =>
            resolve(
              new Response(
                JSON.stringify({
                  ok: true,
                  hubId,
                  conversationId: convId,
                  conversationTitle: `Conv ${convId}`,
                  conversationKind: 'dm',
                  targetMessageId: msgId,
                  targetSeq: 1,
                  targetDeleted: false,
                  messages: [
                    {
                      tenantId: 't',
                      messageId: msgId,
                      conversationId: convId,
                      seq: 1,
                      authorId: 'u',
                      authorKind: 'human',
                      authorDisplayName: 'Owner',
                      authorDeviceId: 'd',
                      text: `msg ${msgId}`,
                      version: 1,
                      status: 'active',
                      createdAtMs: now,
                      updatedAtMs: now
                    }
                  ],
                  window: { firstSeq: 1, lastSeq: 1, latestVisibleSeq: 1, hasBefore: false, hasAfter: false }
                }),
                { status: 200 }
              )
            )
        })
      }
      return baseFetch(input, init)
    })

    // 1. Both B-first (while C snapshot is pending) and C-first settle on C and subscribe C
    for (const order of ['b_first', 'c_first'] as const) {
      sent = []
      relayJobUrls.length = 0
      act(() => {
        useHubConnectionStore.setState((s) => ({
          scopedData: {
            ...s.scopedData,
            [A]: {
              ...s.scopedData[A]!,
              activeConversationId: null,
              previews: s.scopedData[A]!.previews.map((p) =>
                p.conversationId === 'conv-synced' ? { ...p, unreadCount: 3 } : p
              )
            }
          }
        }))
        useUnifiedSurfaceStore.setState({ activeSurface: 'bot' })
      })

      const baseDirect = direct.length
      const loadB = hub().loadMessageContext('conv-stale-b', 'm-b')
      await vi.waitFor(() => expect(contextResolvers['conv-stale-b']).toBeTypeOf('function'))

      await click(baseDirect + 1)
      await answer(baseDirect, 'conv-synced')
      expect(snapshots.map((s) => s.convId)).toEqual(['conv-synced'])

      if (order === 'b_first') {
        contextResolvers['conv-stale-b']!()
        delete contextResolvers['conv-stale-b']
        const resB = await loadB
        expect(resB.ok).toBe(false)
        await answerSnapshots()
      } else {
        await answerSnapshots()
        contextResolvers['conv-stale-b']!()
        delete contextResolvers['conv-stale-b']
        const resB = await loadB
        expect(resB.ok).toBe(false)
      }

      expect(active(A)).toBe('conv-synced')
      expect(surface()).toBe('hub-conversation')
      expect(subscribed()).toContain('conv-synced')
      expect(unread()).toBe(0)
      expect(relayJobUrls.some((u) => u.includes('/conv-stale-b/relay-jobs'))).toBe(false)
      expect(relayJobUrls.filter((u) => u.includes('/conv-synced/relay-jobs'))).toHaveLength(1)
    }

    // 2. While C's snapshot is waiting, a newer explicit message jump D cancels C so C does not steal focus
    sent = []
    relayJobUrls.length = 0
    act(() => {
      useHubConnectionStore.setState((s) => ({
        scopedData: {
          ...s.scopedData,
          [A]: {
            ...s.scopedData[A]!,
            activeConversationId: null,
            previews: s.scopedData[A]!.previews.map((p) =>
              p.conversationId === 'conv-synced' ? { ...p, unreadCount: 3 } : p
            )
          }
        }
      }))
      useUnifiedSurfaceStore.setState({ activeSurface: 'bot' })
    })

    const baseDirect2 = direct.length
    await click(baseDirect2 + 1)
    await answer(baseDirect2, 'conv-synced')
    expect(snapshots.map((s) => s.convId)).toEqual(['conv-synced'])

    // User initiates a newer message link D while C is waiting for its snapshot
    const loadD = hub().loadMessageContext('conv-newer-d', 'm-d')
    await vi.waitFor(() => expect(contextResolvers['conv-newer-d']).toBeTypeOf('function'))

    // Even if C's snapshot finishes BEFORE D resolves, C must NOT activate or steal focus
    await answerSnapshots()
    expect(active(A)).toBeNull()
    expect(surface()).toBe('bot')
    expect(subscribed()).not.toContain('conv-synced')

    contextResolvers['conv-newer-d']!()
    delete contextResolvers['conv-newer-d']
    const resD = await loadD
    expect(resD.ok).toBe(true)
    expect(active(A)).toBe('conv-newer-d')
  })
})
