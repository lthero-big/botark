import { testDoc, clickNode, findAll } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ContinueInSyncedDm } from '@/components/chat/ContinueInSyncedDm'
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
const answerSnapshots = async () => { for (const s of snapshots.splice(0)) s.reply(); await settle() }

beforeEach(() => {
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
        bots: [{
          tenantId: 't', route, routeKey, displayName: 'Grok', providerId: 'grok', accountAlias: 'a',
          disambiguationLabel: 'Grok', collaborationMode: 'shared_workspace', enabled: true,
          locality: 'desktop_local_node', onlineStatus: 'online', capabilities: [], acceptsDelegation: true
        }]
      },
      [B]: { ...createEmptyScopedHubData(hubId, 'acct-b'), lastSyncedAtMs: now, activeConversationId: 'conv-b-own' }
    }
  })
  useBotStore.setState({
    selectedBotId: 'local-grok', settingsOpen: false, canvasOpen: false, liveRunsOpen: false, webSessionOpen: false,
    addBotOpen: false, onboardingOpen: false, paletteOpen: false
  })
  useUnifiedSurfaceStore.setState({ activeSurface: 'bot', hubOpsDrawer: null, newHubConversationOpen: false })
  usePeerSelection.getState().clear()
  container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  root = createRoot(container as unknown as Element)
  render()
})

afterEach(() => {
  act(() => root.unmount())
  container.parentNode?.removeChild(container)
  vi.restoreAllMocks()
})

describe('ContinueInSyncedDm (RHEA-860)', () => {
  it('opens the synced chat when the user waits for it', async () => {
    await click(1)
    await answer(0)
    await answerSnapshots()
    expect(active(A)).toBe('conv-synced')
    expect(surface()).toBe('hub-conversation')
  })

  it('stays hidden until the first sync has finished', () => {
    act(() => useHubConnectionStore.setState((s) => ({
      scopedData: { ...s.scopedData, [A]: { ...s.scopedData[A]!, lastSyncedAtMs: null } }
    })))
    expect(findAll(container, (n) => n.nodeName === 'BUTTON')).toHaveLength(0)
    expect(container.textContent).toBe('')
  })

  it('does not replace a Hub conversation chosen meanwhile, before or after the DM opened', async () => {
    await click(1)
    act(() => void hub().selectConversation('conv-other'))
    await answer(0)
    await answerSnapshots()
    expect(active(A)).toBe('conv-other')
    expect(surface()).toBe('bot')
    expect(hub().scopedData[A]!.conversationsById['conv-synced']).toBeDefined()

    await click(2)
    await answer(1)
    expect(active(A)).toBe('conv-synced')
    act(() => void hub().selectConversation('conv-other'))
    await answerSnapshots()
    expect(active(A)).toBe('conv-other')
    expect(surface()).toBe('bot')
  })

  it.each(['before the DM answer', 'during the snapshot'])('keeps accounts apart when switching %s', async (when) => {
    const switchAccount = () => act(() => useHubConnectionStore.setState({ activeAccountId: 'acct-b' }))
    await click(1)
    if (when === 'before the DM answer') switchAccount()
    await answer(0)
    if (when === 'during the snapshot') switchAccount()
    await answerSnapshots()
    expect(active(A)).toBe(when === 'during the snapshot' ? 'conv-synced' : null)
    expect(active(B)).toBe('conv-b-own')
    expect(hub().scopedData[B]!.conversationsById['conv-synced']).toBeUndefined()
    expect(surface()).toBe('bot')
    expect(acks.filter((u) => u.includes('conv-synced'))).toEqual([])
  })

  it.each<[string, () => void, () => void]>([
    ['another surface', () => useUnifiedSurfaceStore.setState({ activeSurface: 'hub-conversation' }), () => useUnifiedSurfaceStore.setState({ activeSurface: 'bot' })],
    ['another bot', () => useBotStore.setState({ selectedBotId: 'x' }), () => useBotStore.setState({ selectedBotId: 'local-grok' })],
    ['settings', () => useBotStore.setState({ settingsOpen: true }), () => useBotStore.setState({ settingsOpen: false })],
    ['the directory drawer', () => useUnifiedSurfaceStore.getState().openHubOpsDrawer('directory'), () => useUnifiedSurfaceStore.getState().closeHubOpsDrawer()],
    ['the new chat dialog', () => useUnifiedSurfaceStore.getState().setNewHubConversationOpen(true), () => useUnifiedSurfaceStore.getState().setNewHubConversationOpen(false)]
  ])('does not navigate after a visit to %s, even once the user is back', async (_name, leave, comeBack) => {
    await click(1)
    act(leave)
    act(comeBack)
    await answer(0)
    await answerSnapshots()
    expect(active(A)).toBeNull()
    expect(surface()).toBe('bot')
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
})
