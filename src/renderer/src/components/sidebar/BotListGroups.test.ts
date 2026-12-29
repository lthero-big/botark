import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clickNode, findByTestId, stage4aLocalStorage, testDoc } from '@/components/chat/_stage4aTestDom'
import { useAccountSyncSettingsStore } from '@/services/accountSyncSettings'
import { setLocalHubConversationGroupId } from '@/lib/hubConversationPrefs'
import { setAgreedGroupOrder, setBotGroupLink, setUnsentGroupEdits, forgetAgreedGroupValues, getBotGroupLinks } from '@/lib/botGroupLinks'
import { setBotSettingsBaseline } from '@/lib/botSettingsBaseline'
import { ACCOUNT, HUB, SCOPE, createTestHub } from '@/services/_botSettingsTestHub'
import { useBotStore } from '@/store/botStore'
import { createEmptyScopedHubData, useHubConnectionStore } from '@/store/hubConnectionStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import type { HubBotDirectoryItem } from '@shared/hub/types'
import { BotList } from './BotList'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))
// Menus are always open here, so their items can be clicked without a real DOM.
vi.mock('@/components/ui/Menu', () => {
  const box = ({ children }: { children?: ReactNode }) => createElement('div', null, children)
  const Item = ({ children, onSelect, ...rest }: { children?: ReactNode; onSelect?: (e: { preventDefault(): void }) => void }) =>
    createElement('button', { 'data-testid': (rest as Record<string, string>)['data-testid'], onClick: () => onSelect?.({ preventDefault() {} }) }, children)
  return { Menu: box, MenuTrigger: () => null, MenuContent: box, MenuItem: Item, MenuLabel: box, MenuSeparator: () => null }
})

type Node = ReturnType<typeof testDoc.createElement>
let root: Root | undefined
let container: Node
let moves: { url: string; body: { groupId?: string } }[]

const route = (botId: string) => ({ hubId: HUB, providerId: 'gemini-web', accountId: ACCOUNT, botId })
const key = (botId: string) => `${HUB}::gemini-web::${ACCOUNT}::${botId}`
const preview = (conversationId: string, kind: 'dm' | 'group', title: string, unreadCount: number, botId?: string) => ({
  conversationId, kind, title, unreadCount, lastActivityAtMs: 1, lastMessagePreview: '',
  ...(botId ? { primaryBotRoute: route(botId) } : {})
})

async function render(input: { capabilities?: string[]; sidebarCollapsed?: boolean; talked?: Partial<HubBotDirectoryItem>; pinned?: boolean } = {}) {
  const base = await createTestHub({ capabilities: input.capabilities ?? ['bot-group-sync-v1'], desktop: false })
  const bot = (botId: string, displayName: string, groupId?: string) => ({
    ...base.item, route: route(botId), routeKey: key(botId), displayName, groupId, locality: 'cloud_bot', executionNodeId: undefined
  }) as unknown as HubBotDirectoryItem
  useAccountSyncSettingsStore.getState().setCrossDeviceSyncEnabled(HUB, ACCOUNT, true)
  useBotStore.setState({
    groups: [{ id: 'g-work', name: 'Workspace' }],
    collapsedGroups: {},
    sidebarCollapsed: input.sidebarCollapsed ?? false
  })
  useHubConnectionStore.setState({
    scopedData: {
      [SCOPE]: {
        ...createEmptyScopedHubData(HUB, ACCOUNT),
        botGroups: [{ groupId: 'g1', name: 'One', sortOrder: 0 }, { groupId: 'g2', name: 'Two', sortOrder: 1 }],
        bots: [{ ...bot('talked', 'Talked', 'g2'), ...input.talked }, bot('silent', 'Silent', 'g2'), bot('loose', 'Loose')],
        previews: [{ ...preview('dm-1', 'dm', 'Talked', 3, 'talked'), pinned: input.pinned },  preview('dm-x', 'dm', 'Unknown', 0, 'gone'), { ...preview('room', 'group', 'Room', 5), pinned: input.pinned }]
      } as never
    }
  })
  moves = []
  const real = globalThis.fetch
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    if (init.method === 'PATCH') {
      moves.push({ url: decodeURIComponent(String(url)), body: JSON.parse(String(init.body)) })
      return Response.json({ ok: true, bot: { groupId: moves.at(-1)!.body.groupId, configVersion: 99 } })
    }
    return real(url, init)
  })
  container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  root = createRoot(container as unknown as Element)
  await act(async () => { root!.render(createElement(BotList)) })
}
const section = (id: string) => findByTestId(container, `section-${id}`)
const has = (within: Node | undefined, id: string) => Boolean(within && findByTestId(within, id))

beforeEach(() => { stage4aLocalStorage.clear(); usePrefsStore.setState({ locale: 'zh' }) })
afterEach(async () => {
  await act(async () => root?.unmount())
  useBotStore.setState({ sidebarCollapsed: false })
  useUnifiedSurfaceStore.setState({ sidebarQuery: '' })
  vi.unstubAllGlobals()
})

describe('sidebar with shared groups', () => {
  it('shows cloud Bots and DMs in the group of the Bot, and keeps group chats where they were', async () => {
    await render()
    expect(has(section('g2'), 'hub-conv-row-dm-1')).toBe(true)
    expect(has(section('g2'), 'sidebar-remote-bot-silent')).toBe(true)
    // No group, or no known Bot: the first group, for display only.
    expect(has(section('g1'), 'sidebar-remote-bot-loose')).toBe(true)
    expect(has(section('g1'), 'hub-conv-row-dm-x')).toBe(true)
    const chats = findByTestId(container, 'sidebar-hub-conversations')!
    expect(has(chats, 'hub-conv-row-room')).toBe(true)
    expect(has(chats, 'hub-conv-row-dm-1')).toBe(false)
    expect(has(chats, 'sidebar-new-hub-conv-btn')).toBe(true)
    expect(moves).toEqual([])
  })

  it('shows unread on a collapsed group, and opens it while searching', async () => {
    await render()
    expect(findByTestId(container, 'section-unread-g2')).toBeUndefined()
    await act(async () => useBotStore.setState({ collapsedGroups: { g2: true } }))
    expect(findByTestId(container, 'section-unread-g2')?.textContent).toBe('3')
    expect(has(section('g2'), 'hub-conv-row-dm-1')).toBe(false)
    await act(async () => useUnifiedSurfaceStore.setState({ sidebarQuery: 'talked' }))
    expect(has(section('g2'), 'hub-conv-row-dm-1')).toBe(true)
  })

  it('shows Bots with a problem on a collapsed group, unless only the Hub connection is lost', async () => {
    await render({ talked: { onlineStatus: 'error' } })
    await act(async () => useBotStore.setState({ collapsedGroups: { g1: true, g2: true } }))
    expect(findByTestId(container, 'section-exception-g2')?.textContent).toBe('1')
    expect(findByTestId(container, 'section-exception-g1')).toBeUndefined()
    await act(async () => useHubConnectionStore.setState({ wsStatus: 'disconnected' }))
    expect(findByTestId(container, 'section-exception-g2')).toBeUndefined()
  })

  it.each([false, true])('shows a pinned chat with a Bot at the top only, while group chats stay (rail: %s)', async (sidebarCollapsed) => {
    await render({ pinned: true, sidebarCollapsed })
    expect(has(container, 'hub-conv-row-dm-1')).toBe(true)
    if (sidebarCollapsed) return
    const top = findByTestId(container, 'sidebar-pinned')!
    expect(has(top, 'hub-conv-row-dm-1')).toBe(true)
    expect(has(section('g2'), 'hub-conv-row-dm-1')).toBe(false)
    expect(has(top, 'hub-conv-row-room')).toBe(false)
    expect(has(findByTestId(container, 'sidebar-hub-conversations'), 'hub-conv-row-room')).toBe(true)
    // A Bot without a chat can be pinned from its own menu.
    expect(has(container, 'hub-bot-pin-silent')).toBe(true)
  })

  it('lists group chats without repeating group names, and offers no move that would show nothing', async () => {
    await render()
    await act(async () => setLocalHubConversationGroupId(SCOPE, 'room', 'g2'))
    const chats = findByTestId(container, 'sidebar-hub-conversations')!
    expect(has(findByTestId(chats, 'sidebar-hub-default-list'), 'hub-conv-row-room')).toBe(true)
    expect(findByTestId(container, 'sidebar-hub-group-g2')).toBeUndefined()
    expect(findByTestId(container, 'hub-conv-move-group-g1-room')).toBeUndefined()
  })

  it('moves a cloud Bot by changing its group in the directory', async () => {
    await render()
    await clickNode(findByTestId(container, 'hub-conv-move-group-g1-dm-1')!)
    await clickNode(findByTestId(container, 'hub-conv-move-group-g2-loose')!)
    await vi.waitFor(() => expect(moves).toHaveLength(2))
    expect(moves.map((m) => [m.url.split('/').at(-1), m.body.groupId])).toEqual([[key('talked'), 'g1'], [key('loose'), 'g2']])
    // Nothing to move a DM whose Bot is not in the directory.
    expect(findByTestId(container, 'hub-conv-move-group-g2-dm-x')).toBeUndefined()
  })

  it('says how many Bots a deletion moves, and where', async () => {
    await render()
    const button = findByTestId(container, 'section-delete-g2')!
    await clickNode(button)
    expect(button.textContent).toContain('其中 2 个 Bot 会移到「One」')
  })

  it('keeps the old layout with a Hub that does not share groups', async () => {
    await render({ capabilities: [] })
    expect(has(findByTestId(container, 'sidebar-hub-conversations'), 'hub-conv-row-dm-1')).toBe(true)
    expect(has(findByTestId(container, 'sidebar-unified-remote-bots'), 'sidebar-remote-bot-silent')).toBe(true)
    expect(section('g-work')).toBeDefined()
  })

  it('shows cloud Bots and Hub DMs in collapsed rail mode and opens them on click (P1-2)', async () => {
    await render({ sidebarCollapsed: true })
    const dmRow = findByTestId(container, 'hub-conv-row-dm-1')
    const dmUnknownRow = findByTestId(container, 'hub-conv-row-dm-x')
    const silentBot = findByTestId(container, 'sidebar-remote-bot-silent')
    const looseBot = findByTestId(container, 'sidebar-remote-bot-loose')
    expect(dmRow).toBeDefined()
    expect(dmUnknownRow).toBeDefined()
    expect(silentBot).toBeDefined()
    expect(looseBot).toBeDefined()

    const selectConversation = vi.fn(async () => undefined)
    const openDirectDm = vi.fn(async () => ({ ok: true as const, conversationId: 'dm-silent' }))
    await act(async () => {
      useHubConnectionStore.setState({ selectConversation: selectConversation as never, openDirectDm: openDirectDm as never })
    })

    await clickNode(findByTestId(container, 'hub-conv-row-dm-1')!)
    expect(selectConversation).toHaveBeenCalledWith('dm-1')

    await clickNode(findByTestId(container, 'sidebar-remote-bot-silent')!)
    expect(openDirectDm).toHaveBeenCalledWith({
      targetRoute: route('silent'),
      targetRouteKey: key('silent')
    })
  })
})

describe('unsynced group edits on the Mac', () => {
  async function renderMac(synced = true) {
    const hub = await createTestHub({ capabilities: ['bot-group-sync-v1'] })
    useAccountSyncSettingsStore.getState().setCrossDeviceSyncEnabled(HUB, ACCOUNT, true)
    useBotStore.setState({ groups: [{ id: 'g-work', name: 'Workspace' }, { id: 'g-home', name: 'Home' }], collapsedGroups: {}, sidebarCollapsed: false })
    setBotGroupLink(SCOPE, 'g-work', { hubId: 'h1', name: 'Workspace' })
    setBotGroupLink(SCOPE, 'g-home', { hubId: 'h2', name: 'Home' })
    setBotSettingsBaseline(SCOPE, hub.routeKey, { group: 'h1' })
    if (synced) setAgreedGroupOrder(SCOPE, ['h1', 'h2'])
    container = testDoc.createElement('div')
    testDoc.body.appendChild(container)
    root = createRoot(container as unknown as Element)
    await act(async () => { root!.render(createElement(BotList)) })
  }

  it('says what is not synced while offline, and what was replaced after coming back', async () => {
    await renderMac()
    expect(findByTestId(container, 'sidebar-unsent-group-edits')).toBeUndefined()
    await act(async () => useHubConnectionStore.setState({ wsStatus: 'disconnected' }))
    await act(async () => useBotStore.getState().moveBotToGroup('local-a', 'g-home'))
    await vi.waitFor(() => expect(getBotGroupLinks(SCOPE).unsent?.movedBots).toEqual(['local-a']))
    expect(findByTestId(container, 'sidebar-unsent-group-edits')?.textContent).toContain('移动「A」')

    await act(async () => { forgetAgreedGroupValues(() => true); useHubConnectionStore.setState({ wsStatus: 'connected' }) })
    expect(findByTestId(container, 'sidebar-lost-group-edits')?.textContent).toContain('移动「A」')
    await clickNode(findByTestId(container, 'sidebar-lost-group-edits-dismiss')!)
    expect(findByTestId(container, 'sidebar-lost-group-edits')).toBeUndefined()
  })
  it('lists a Bot renamed while offline', async () => {
    await renderMac()
    setBotSettingsBaseline(SCOPE, useHubConnectionStore.getState().getActiveScopedData()!.bots[0]!.routeKey, { name: 'A' })
    const note = () => findByTestId(container, 'sidebar-unsent-bot-settings')?.textContent
    await act(async () => useBotStore.getState().renameBot('local-a', 'A2'))
    expect(note()).toBeUndefined()
    await act(async () => useHubConnectionStore.setState({ wsStatus: 'disconnected' }))
    await vi.waitFor(() => expect(note()).toContain('改名「A2」'))
    await act(async () => useBotStore.getState().renameBot('local-a', 'A'))
    expect(note()).toBeUndefined()
  })

  it('marks a pin that is only on this Mac, and one that is not synced yet', async () => {
    await renderMac()
    const label = () => findByTestId(container, 'sidebar-pin-state-local-a')?.textContent
    expect(label()).toBeUndefined()
    await act(async () => useBotStore.getState().setBotPinned('local-a', true, false))
    expect(label()).toBe('置顶仅本机')
    expect(has(container, 'sidebar-share-pin-local-a')).toBe(true)
    await act(async () => useHubConnectionStore.setState({ wsStatus: 'disconnected' }))
    await clickNode(findByTestId(container, 'sidebar-share-pin-local-a')!)
    await vi.waitFor(() => expect(label()).toBe('置顶未同步'))
    expect(findByTestId(container, 'sidebar-unsent-group-edits')?.textContent).toContain('置顶「A」')
    await act(async () => useBotStore.getState().setBotPinned('local-a', true, true))
  })

  it('warns that edits are not kept while an account that never synced is offline', async () => {
    await renderMac(false)
    expect(findByTestId(container, 'sidebar-untracked-group-edits')).toBeUndefined()
    await act(async () => useHubConnectionStore.setState({ wsStatus: 'disconnected' }))
    expect(findByTestId(container, 'sidebar-untracked-group-edits')?.textContent).toContain('不会保留')
    expect(findByTestId(container, 'sidebar-unsent-group-edits')).toBeUndefined()
  })

  it('lists edits lost for another account until dismissed, even while offline', async () => {
    await renderMac()
    await act(async () => {
      setUnsentGroupEdits('other::account', { movedBots: ['local-a'], renamedGroups: [], reordered: false })
      forgetAgreedGroupValues((key) => key === 'other::account')
      useHubConnectionStore.setState({ wsStatus: 'disconnected' })
    })
    expect(findByTestId(container, 'sidebar-lost-group-edits')?.textContent).toContain('没有同步到原账号：移动「A」')
    await clickNode(findByTestId(container, 'sidebar-lost-group-edits-dismiss')!)
    expect(findByTestId(container, 'sidebar-lost-group-edits')).toBeUndefined()
  })

  it('remembers a rename on a Mac without Bots', async () => {
    await renderMac()
    await act(async () => useBotStore.setState({ bots: [] }))
    await act(async () => useBotStore.getState().renameGroup('g-home', 'Den'))
    expect(getBotGroupLinks(SCOPE).unsent?.renamedGroups).toEqual(['g-home'])
  })
})
