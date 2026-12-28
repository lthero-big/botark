import { testDoc, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HubBotDirectoryItem, HubExecutionNodeStatus } from '@shared/hub/types'
import { buildLocalRouteMapping } from '@/lib/botRouteMapping'
import type { HubConversationPreview } from '@/services/hubClient'
import { useBotStore } from '@/store/botStore'
import { createEmptyScopedHubData, makeHubScopeKey, useHubConnectionStore } from '@/store/hubConnectionStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { BotConnectionsSection } from './BotConnectionsSection'
import { OverviewSection } from './OverviewSection'

const runtime = vi.hoisted(() => ({ web: false }))
vi.mock('@/lib/bridge', async (load) => ({
  ...(await load<typeof import('@/lib/bridge')>()),
  isPureWebBrowser: () => runtime.web
}))
// The avatar animation engine needs a real DOM.
vi.mock('@/components/ui/GrokBotMark', async (load) => ({
  ...(await load<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

const HUB = 'hub-qa-overview'
const ME = 'acct-qa'
const DEVICE = 'dev-qa'
const bot = { id: 'bot-a', name: 'QA Dot', platformId: 'dot', activeAccountId: 'acc-a', accountIds: ['acc-a'], groupId: 'g' } as unknown as Bot
const accounts = { 'acc-a': { id: 'acc-a', platformId: 'dot', status: 'online', displayName: 'qa', handle: 'qa' } as BotAccount }

let container: ReturnType<typeof testDoc.createElement>
let root: Root
let directory: HubBotDirectoryItem[]
const initialHub = useHubConnectionStore.getState()
const initialBots = useBotStore.getState()
const initialLocale = usePrefsStore.getState().locale

function node(): HubExecutionNodeStatus {
  return {
    hubId: HUB, tenantId: 't1', nodeId: 'node-1', accountId: ME, ownerId: 'u1', displayName: 'QA Mac',
    platform: 'mac', status: 'online', exposedBotKeys: [], lastHeartbeatAtMs: Date.now()
  }
}

function setHub(options: { connected?: boolean; lastSyncedAtMs?: number | null; nodes?: HubExecutionNodeStatus[] } = {}) {
  const connected = options.connected ?? true
  useHubConnectionStore.setState({
    activeProfileId: 'p1',
    activeAccountId: ME,
    wsStatus: connected ? 'connected' : 'reconnecting',
    profiles: [{
      id: 'p1', hubId: HUB, displayName: 'QA', endpointUrl: 'https://hub.invalid',
      connectionState: connected ? 'connected' : 'offline',
      accounts: [{ accountId: ME, deviceId: DEVICE, tenantId: 't1', accessToken: 'synthetic' }]
    }] as never,
    scopedData: {
      [makeHubScopeKey(HUB, ME)]: {
        ...createEmptyScopedHubData(HUB, ME),
        bots: directory,
        nodes: options.nodes ?? [node()],
        previews: [{ conversationId: 'c1', kind: 'group' }, { conversationId: 'c2', kind: 'dm' }] as HubConversationPreview[],
        lastSyncedAtMs: options.lastSyncedAtMs === undefined ? Date.now() : options.lastSyncedAtMs
      }
    }
  })
}

const element = () => createElement(OverviewSection, { active: true, poolCount: 4, busy: false, onReconnectOffline: vi.fn() })
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)) })
const text = (id: string) => findByTestId(container, id)?.textContent ?? null

beforeEach(async () => {
  usePrefsStore.setState({ locale: 'en' })
  const mapping = await buildLocalRouteMapping(HUB, ME, DEVICE, [bot], accounts)
  const routeKey = mapping.localBotIdToRouteKey.get('bot-a')!
  const base = {
    tenantId: 't1', displayName: 'QA', accountAlias: 'QA', collaborationMode: 'isolated_account',
    onlineStatus: 'online', capabilities: [], acceptsDelegation: false, enabled: true, disambiguationLabel: 'QA'
  }
  directory = [
    { ...base, routeKey, route: { hubId: HUB, providerId: 'dot', accountId: ME, botId: routeKey.split('::').at(-1)! },
      providerId: 'dot', locality: 'desktop_local_node', executionNodeId: 'node-1', connectorState: 'ready' },
    { ...base, routeKey: 'cloud', route: { hubId: HUB, providerId: 'gemini', accountId: ME, botId: 'cloud' },
      providerId: 'gemini', locality: 'cloud_bot' }
  ] as HubBotDirectoryItem[]
  container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  root = createRoot(container as unknown as Element)
})

afterEach(() => {
  act(() => root.unmount())
  runtime.web = false
  useHubConnectionStore.setState(initialHub, true)
  useBotStore.setState(initialBots, true)
  usePrefsStore.setState({ locale: initialLocale })
})

describe('OverviewSection with Hub data', () => {
  it('desktop shows a placeholder until routes resolve, then counts the synced Bot once', async () => {
    useBotStore.setState({ bots: [bot], accounts })
    setHub()
    act(() => root.render(element()))
    expect(text('overview-total-bots')).toBe('Total bots—')
    await settle()
    expect(text('overview-total-bots')).toBe('Total bots2')
    expect(text('overview-connected-bots')).toBe('Connected bots2 / 2')
    expect(text('overview-proxy-pool')).toBe('Encrypted proxy pool4')
    expect(container.textContent).toContain('Create collaboration room')
  })

  it('web shows the same shared numbers and never fakes desktop-only ones', async () => {
    runtime.web = true
    useBotStore.setState({ bots: [], accounts: {} })
    setHub()
    act(() => root.render(element()))
    await settle()
    expect(text('overview-total-bots')).toBe('Total bots2')
    expect(text('overview-connected-bots')).toBe('Connected bots2 / 2')
    expect(text('overview-groups')).toBe('Hub group chats1')
    expect(text('overview-proxy-pool')).toBe('Encrypted proxy poolVisible on desktop only')
    expect(container.textContent).not.toContain('Create collaboration room')
    expect(container.textContent).not.toContain('Reconnect offline accounts')
  })

  it('drops the connected count when the node goes offline', async () => {
    runtime.web = true
    useBotStore.setState({ bots: [], accounts: {} })
    setHub()
    act(() => root.render(element()))
    await act(async () => setHub({ nodes: [{ ...node(), status: 'offline' }] }))
    expect(text('overview-connected-bots')).toBe('Connected bots1 / 2')
  })

  it('keeps the last numbers and says how old they are while disconnected', async () => {
    runtime.web = true
    useBotStore.setState({ bots: [], accounts: {} })
    const syncedAt = Date.now() - 3_600_000
    setHub({ connected: false, lastSyncedAtMs: syncedAt, nodes: [{ ...node(), lastHeartbeatAtMs: syncedAt - 5_000 }] })
    act(() => root.render(element()))
    expect(text('overview-connected-bots')).toBe('Connected bots2 / 2')
    expect(text('overview-source-note')).toContain('Server disconnected. Showing data from')
  })

  it('shows a placeholder, not 0, before the first sync', () => {
    runtime.web = true
    useBotStore.setState({ bots: [], accounts: {} })
    setHub({ lastSyncedAtMs: null })
    act(() => root.render(element()))
    expect(text('overview-total-bots')).toBe('Total bots—')
    expect(text('overview-groups')).toBe('Hub group chats—')
  })

  it.each([['desktop', false], ['web', true]])('reports the same total as the Bot Connections list on %s', async (_name, web) => {
    runtime.web = web
    const [synced, cloud] = directory as [HubBotDirectoryItem, HubBotDirectoryItem]
    directory = [
      synced,
      cloud,
      // Same name as the others, still a separate Bot.
      { ...cloud, routeKey: 'cloud-2', route: { ...cloud.route, botId: 'cloud-2' } },
      { ...cloud, routeKey: 'disabled', route: { ...cloud.route, botId: 'disabled' }, enabled: false },
      { ...cloud, routeKey: 'shared', route: { ...cloud.route, accountId: 'acct-other' } }
    ]
    const localOnly = { ...bot, id: 'bot-b', activeAccountId: 'acc-b', accountIds: ['acc-b'] } as Bot
    const localAccounts = { ...accounts, 'acc-b': { ...accounts['acc-a'], id: 'acc-b', handle: 'qa-b' } }
    useBotStore.setState(web ? { bots: [], accounts: {} } : { bots: [bot, localOnly], accounts: localAccounts })
    setHub()

    act(() => root.render(createElement(BotConnectionsSection, {
      active: true,
      tab: 'bot-connections',
      accountsByPlatform: new Map(),
      botsByAccountId: new Map(),
      activity: { busy: false, setBusy: vi.fn(), setHint: vi.fn(), setError: vi.fn() },
      credentialRevision: 0,
      proxyPool: { pool: [], accountProxies: {}, refresh: vi.fn(), assignMuseProxies: vi.fn() } as never,
      dot: { dotMetaMap: {}, refresh: vi.fn() },
      onSelectTab: vi.fn()
    })))
    await settle()
    const listed = findByTestId(container, 'settings-unified-bot-list')!.childNodes.length

    act(() => root.render(element()))
    await settle()
    expect(listed).toBe(web ? 3 : 4)
    expect(findByTestId(container, 'overview-total-bots')?.textContent).toContain(`Total bots${listed}`)
  })
})
