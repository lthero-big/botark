import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { activeConversation, createTestHub, createTwoSyncedBots, localBot } from './_botSettingsTestHub'
import { openLocalBot } from './openLocalBot'
import { usePeerSelection } from '@/services/peerSelection'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'

const original = useHubConnectionStore.getState()
const surface = () => useUnifiedSurfaceStore.getState().activeSurface
type OpenResult = Awaited<ReturnType<typeof original.openDirectDm>>

function mockOpen(result: () => Promise<OpenResult>) {
  const open = vi.fn(result)
  useHubConnectionStore.setState({ openDirectDm: open as unknown as typeof original.openDirectDm, wsStatus: 'connected' })
  return open
}
const opened = async () => ({ ok: true, conversationId: 'conv', created: false, activated: true }) as OpenResult

beforeEach(async () => {
  await createTestHub({})
  useBotStore.setState({
    selectedBotId: null, settingsOpen: false, canvasOpen: false, liveRunsOpen: false, webSessionOpen: false
  })
  usePeerSelection.getState().clear()
  useUnifiedSurfaceStore.setState({ activeSurface: 'bot' })
})
afterEach(() => {
  useHubConnectionStore.setState(original, true)
  useUnifiedSurfaceStore.setState({ activeSurface: 'bot' })
  vi.unstubAllGlobals()
})

it('finds the route itself and opens the one synced DM', async () => {
  const open = mockOpen(opened)
  const item = useHubConnectionStore.getState().getActiveScopedData()!.bots[0]!
  expect(await openLocalBot('local-a')).toBe(true)
  expect(open).toHaveBeenCalledExactlyOnceWith({
    targetRoute: item.route, targetRouteKey: item.routeKey, shouldActivate: expect.any(Function)
  })
  expect(surface()).toBe('hub-conversation')
  expect(useBotStore.getState().selectedBotId).toBe('local-a')
})

it('opens the local chat, even from a Hub conversation, when the Hub is away or the Bot is not synced', async () => {
  const open = mockOpen(opened)
  useHubConnectionStore.setState({ wsStatus: 'disconnected' })
  useUnifiedSurfaceStore.setState({ activeSurface: 'hub-conversation' })
  await openLocalBot('local-a')
  expect([surface(), useBotStore.getState().selectedBotId]).toEqual(['bot', 'local-a'])

  useHubConnectionStore.setState({ wsStatus: 'connected' })
  useBotStore.setState({ bots: [localBot(), localBot({ id: 'local-b' })] })
  useUnifiedSurfaceStore.setState({ activeSurface: 'hub-conversation' })
  await openLocalBot('local-b')
  expect([surface(), useBotStore.getState().selectedBotId]).toEqual(['bot', 'local-b'])
  expect(open).not.toHaveBeenCalled()
})

it('falls back to the local chat when the synced DM cannot be opened', async () => {
  mockOpen(async () => ({ ok: false, error: 'timeout' }) as OpenResult)
  expect(await openLocalBot('local-a')).toBe(true)
  expect(surface()).toBe('bot')
})

it('does not pull the user back when they went elsewhere meanwhile', async () => {
  // While the route is being worked out.
  const open = mockOpen(opened)
  const first = openLocalBot('local-a')
  useBotStore.setState({ selectedBotId: 'room-1' })
  expect(await first).toBe(false)
  expect(open).not.toHaveBeenCalled()

  // While the Hub is answering.
  let fail!: (r: OpenResult) => void
  const slow = mockOpen(() => new Promise((resolve) => { fail = resolve }))
  const second = openLocalBot('local-a')
  await vi.waitFor(() => expect(slow).toHaveBeenCalled())
  useBotStore.setState({ settingsOpen: true })
  fail({ ok: false, error: 'timeout' } as OpenResult)
  expect(await second).toBe(false)
  expect(useBotStore.getState().settingsOpen).toBe(true)
  // The settings stay open. Behind them is the chat the App opens the DM for afterwards.
  expect(surface()).toBe('bot')
})

it('closes the web view when it falls back to the local chat', async () => {
  mockOpen(async () => ({ ok: false, error: 'timeout' }) as OpenResult)
  for (const wsStatus of ['connected', 'disconnected'] as const) {
    useHubConnectionStore.setState({ wsStatus })
    useBotStore.setState({ selectedBotId: null, webSessionByBot: { 'local-a': true } })
    expect(await openLocalBot('local-a')).toBe(true)
    expect([surface(), useBotStore.getState().webSessionOpen]).toEqual(['bot', false])
  }
})

it('ends on the Bot chosen last, whichever answer comes first', async () => {
  const dms = await createTwoSyncedBots()
  const answerA = dms.hold('local-a')
  const a = openLocalBot('local-a')
  await vi.waitFor(() => expect(dms.asked).toEqual(['local-a']))
  expect(await openLocalBot('local-b')).toBe(true)
  answerA()
  expect(await a).toBe(false)
  expect([activeConversation(), surface(), useBotStore.getState().selectedBotId])
    .toEqual(['dm-local-b', 'hub-conversation', 'local-b'])
})

it('does not activate a DM behind settings, a room or another conversation opened meanwhile', async () => {
  for (const leave of [
    () => useBotStore.setState({ settingsOpen: true }),
    () => usePeerSelection.setState({ selectedRoomId: 'room' }),
    () => useHubConnectionStore.setState((s) => ({
      scopedData: Object.fromEntries(Object.entries(s.scopedData).map(([k, v]) => [k, { ...v, activeConversationId: 'other' }]))
    })),
    () => useHubConnectionStore.setState({ activeAccountId: null })
  ]) {
    const dms = await createTwoSyncedBots()
    const answer = dms.hold('local-a')
    const opening = openLocalBot('local-a')
    await vi.waitFor(() => expect(dms.asked).toEqual(['local-a']))
    leave()
    answer()
    expect(await opening).toBe(false)
    expect(activeConversation()).not.toBe('dm-local-a')
    useBotStore.setState({ settingsOpen: false })
    usePeerSelection.getState().clear()
  }
})

it('does not close settings opened while the route is worked out', async () => {
  const open = mockOpen(opened)
  const opening = openLocalBot('local-a')
  useBotStore.setState({ settingsOpen: true })
  expect(await opening).toBe(false)
  expect([open.mock.calls.length, useBotStore.getState().settingsOpen]).toEqual([0, true])
})

it('tells the page it was asked from apart from one opened while the route is worked out', async () => {
  const pages = {
    canvas: () => useBotStore.getState().openCanvas(),
    runs: () => useBotStore.getState().openLiveRuns(),
    settings: () => useBotStore.setState({ settingsOpen: true, canvasOpen: false, liveRunsOpen: false, settingsTab: 'overview' })
  }
  const seen = () => {
    const { settingsOpen, canvasOpen, liveRunsOpen } = useBotStore.getState()
    return { settingsOpen, canvasOpen, liveRunsOpen }
  }
  for (const [from, open] of Object.entries(pages)) {
    for (const [to, next] of Object.entries(pages)) {
      useBotStore.setState({ settingsOpen: false, canvasOpen: false, liveRunsOpen: false })
      const asked = mockOpen(opened)
      asked.mockClear()
      open()
      const opening = openLocalBot('local-a')
      next()
      const chosen = seen()
      expect(await opening, `${from} -> ${to}`).toBe(from === to)
      expect(asked.mock.calls.length, `${from} -> ${to}`).toBe(from === to ? 1 : 0)
      if (from !== to) expect(seen()).toEqual(chosen)
    }
  }
})

it('keeps whatever the user opened while the route was worked out', async () => {
  const activate = (id: string) => useHubConnectionStore.setState((s) => ({
    scopedData: Object.fromEntries(Object.entries(s.scopedData).map(([k, v]) => [k, { ...v, activeConversationId: id }]))
  }))
  const jump = { hubId: 'hub-synth', conversationId: 'linked', messageId: 'm1', nonce: 1 }
  const seen = () => [
    activeConversation(), surface(), useBotStore.getState().selectedBotId, usePeerSelection.getState().selectedPeerId,
    usePeerSelection.getState().selectedRoomId, usePeerSelection.getState().creatingRoom,
    useHubConnectionStore.getState().pendingPermalinkJump
  ]
  for (const from of ['hub-conversation', 'bot'] as const) {
    for (const go of [
      () => activate('conversation-y'),
      () => usePeerSelection.setState({ selectedPeerId: 'peer' }),
      () => usePeerSelection.setState({ selectedRoomId: 'room' }),
      () => usePeerSelection.setState({ creatingRoom: true }),
      () => useHubConnectionStore.setState({ pendingPermalinkJump: jump }),
      () => useBotStore.setState({ selectedBotId: 'local-b' })
    ]) {
      const dms = await createTwoSyncedBots()
      usePeerSelection.getState().clear()
      useHubConnectionStore.setState({ pendingPermalinkJump: null })
      useBotStore.setState({ selectedBotId: null })
      useUnifiedSurfaceStore.setState({ activeSurface: from })
      activate('conversation-x')
      const opening = openLocalBot('local-a')
      go()
      const chosen = seen()
      expect(await opening).toBe(false)
      expect(dms.asked).toEqual([])
      expect(seen()).toEqual(chosen)
    }
  }
})
