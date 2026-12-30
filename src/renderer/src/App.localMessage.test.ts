import { clickNode, findAll, testDoc } from '@/components/chat/_stage4aTestDom'
import { FakeNode } from '@/components/hub/_testDom'
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { activeConversation, createTwoSyncedBots, SCOPE, type SyncedDms } from '@/services/_botSettingsTestHub'
import { openLocalBot, resetPromotion } from '@/services/openLocalBot'
import { usePeerSelection } from '@/services/peerSelection'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import type { ChatMessage } from '@/types'
import App from './App'

// Draws the avatar with the browser's SVG animation, which this DOM does not have.
vi.mock('@/components/ui/GrokBotMark', async (original) => ({
  ...(await original<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))
// Focus traps and scroll locks need a browser as well. The dialogs' own contents are the real ones.
vi.mock('@radix-ui/react-dialog', async () => {
  const { createContext, createElement: h, useContext } = await import('react')
  const Open = createContext(false)
  const part = ({ children }: { children?: ReactNode }) => (useContext(Open) ? h('div', null, children) : null)
  return {
    Root: ({ open, children }: { open?: boolean; children?: ReactNode }) => h(Open.Provider, { value: Boolean(open) }, children),
    Trigger: part, Portal: part, Overlay: () => null, Content: part, Title: part, Description: part, Close: part
  }
})

// The message list scrolls in an animation frame, which may come at any time, also after a test.
Object.assign(FakeNode.prototype, { scrollTo: () => undefined })

const originalHub = useHubConnectionStore.getState()
let root: Root
let page: FakeNode
let dms: SyncedDms
let revealed: string[]

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)) })
const row = (id: string) => findAll(page, (n) => n.getAttribute('data-message-id') === id)[0]
const surface = () => useUnifiedSurfaceStore.getState().activeSurface
const go = async (change: () => void) => {
  await act(async () => change())
  await settle()
}

beforeEach(async () => {
  Object.assign(window, {
    location: { pathname: '/', search: '', origin: 'http://localhost' },
    history: { replaceState: () => undefined },
    getComputedStyle: () => ({ getPropertyValue: () => '' })
  })
  // Both are missing from the test DOM. The list looks its row up and scrolls to it.
  vi.stubGlobal('sessionStorage', localStorage)
  Object.assign(FakeNode.prototype, { animate: () => undefined })
  vi.stubGlobal('CSS', { escape: (s: string) => s })
  revealed = []
  vi.spyOn(FakeNode.prototype as unknown as { querySelector: (s: string) => unknown }, 'querySelector')
    .mockImplementation(function (this: FakeNode, selector: string) {
      const id = /^\[data-message-id="(.+)"\]$/.exec(selector)?.[1]
      return id ? (findAll(this, (n) => n.getAttribute('data-message-id') === id)[0] ?? null) : null
    })
  vi.spyOn(FakeNode.prototype as unknown as { scrollIntoView: () => void }, 'scrollIntoView')
    .mockImplementation(function (this: FakeNode) {
      const id = this.getAttribute('data-message-id')
      if (id) revealed.push(id)
    })

  dms = await createTwoSyncedBots()
  // There is no socket here.
  useHubConnectionStore.setState({ connectActiveWs: async () => undefined })
  // The hit is older than the part of the chat that is shown at first.
  const messages = Array.from({ length: 120 }, (_, i): ChatMessage => ({
    id: `m${i}`, botId: 'local-a', accountId: 'acc-a', role: 'user', createdAt: 1000 + i, status: 'sent',
    text: i === 3 ? 'the tangerine note' : `line ${i}`
  } as ChatMessage))
  useBotStore.setState({
    messages: { 'local-a': messages }, selectedBotId: 'local-b', webSessionOpen: false,
    webSessionByBot: { 'local-a': true }, settingsOpen: false, canvasOpen: false, liveRunsOpen: false, onboardingOpen: false
  })
  resetPromotion()
  usePeerSelection.getState().clear()
  useUnifiedSurfaceStore.getState().setActiveSurface('bot')

  page = testDoc.createElement('div')
  testDoc.body.appendChild(page)
  await act(async () => {
    root = createRoot(page as never)
    root.render(createElement(App))
  })
  await vi.waitFor(async () => {
    await settle()
    expect(activeConversation()).toBe('dm-local-b')
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  testDoc.body.removeChild(page)
  useHubConnectionStore.setState(originalHub, true)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function openHit() {
  await go(() => useBotStore.getState().openPalette('tangerine'))
  const hit = () => findAll(testDoc.body, (n) => n.getAttribute('id') === 'palette-msg:local-a:m3')[0]
  await vi.waitFor(async () => {
    await settle()
    expect(hit()).toBeTruthy()
  }, 5000)
  await go(() => clickNode(hit()))
}

it('shows a local message found from inside a Hub conversation, and stays there', async () => {
  expect(surface()).toBe('hub-conversation')
  await openHit()

  expect(row('m3')?.textContent).toContain('the tangerine note')
  expect(revealed).toContain('m3')
  expect([surface(), useBotStore.getState().webSessionOpen]).toEqual(['bot', false])

  // Neither time, a directory update nor a visit to settings moves the chat to its synced DM.
  await go(() => useHubConnectionStore.setState((s) => ({
    scopedData: { ...s.scopedData, [SCOPE]: { ...s.scopedData[SCOPE]!, bots: [...s.scopedData[SCOPE]!.bots] } }
  })))
  await go(() => useBotStore.setState({ settingsOpen: true }))
  await go(() => useBotStore.setState({ settingsOpen: false }))
  expect(row('m119')).toBeDefined()
  expect([surface(), activeConversation(), dms.asked]).toEqual(['bot', 'dm-local-b', ['local-b']])
})

it('treats the chat as an ordinary one again once the user has left it', async () => {
  await openHit()
  await go(() => useBotStore.getState().selectBot('local-b'))
  await go(() => useBotStore.getState().selectBot('local-a'))
  expect([surface(), activeConversation(), dms.asked.at(-1)]).toEqual(['hub-conversation', 'dm-local-a', 'local-a'])
  expect(row('m119')).toBeUndefined()
})

it('waits with the synced DM while settings opened in the meantime are open', async () => {
  const answer = dms.hold('local-a')
  await go(() => {
    useUnifiedSurfaceStore.getState().setActiveSurface('bot')
    useBotStore.getState().selectBot('local-a')
    useBotStore.setState({ webSessionOpen: false })
  })
  expect(dms.asked.at(-1)).toBe('local-a')
  await go(() => useBotStore.setState({ settingsOpen: true }))
  await go(() => answer())
  expect([activeConversation(), useBotStore.getState().settingsOpen]).toEqual(['dm-local-b', true])
  await go(() => useBotStore.setState({ settingsOpen: false }))
  expect([activeConversation(), surface()]).toEqual(['dm-local-a', 'hub-conversation'])
})

it('keeps the later of two Bots although the first one answers last', async () => {
  const answer = dms.hold('local-a')
  await go(() => {
    useUnifiedSurfaceStore.getState().setActiveSurface('bot')
    useBotStore.getState().selectBot('local-a')
    useBotStore.setState({ webSessionOpen: false })
  })
  await go(() => void openLocalBot('local-b'))
  await go(() => answer())
  expect([useBotStore.getState().selectedBotId, activeConversation()]).toEqual(['local-b', 'dm-local-b'])
})
