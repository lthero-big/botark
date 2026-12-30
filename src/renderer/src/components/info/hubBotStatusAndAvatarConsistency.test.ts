import { act, createElement, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HubBotDirectoryItem, HubExecutionNodeStatus } from '@shared/hub/types'
import { buildBotRouteKey } from '@shared/richMessage'
import { clickNode, findAll, findByTestId, testDoc } from '@/components/chat/_stage4aTestDom'
import { WorkspaceCanvas } from '@/components/canvas/WorkspaceCanvas'
import { InfoPanel, findMatchedHubBot } from '@/components/info/InfoPanel'
import { LunaChatPane } from '@/components/hub-client/LunaChatPane'
import {
  clearHubBotAppearanceForTests,
  setDirectoryBotAvatars,
  setHubBotAppearance
} from '@/lib/hubBotAppearance'
import {
  clearHubConversationPrefsForTests,
  markLocalHubConversationHidden,
  setLocalHubConversationRenamedTitle
} from '@/lib/hubConversationPrefs'
import { useBotStore } from '@/store/botStore'
import { makeHubScopeKey, useHubConnectionStore, type ScopedHubData } from '@/store/hubConnectionStore'
import { useRooms } from '@/rooms/roomStore'
import type { Bot, BotAccount } from '@/types'

interface RecordedAvatarProps {
  readonly seed: string
  readonly avatar?: string
  readonly avatarShape?: string
  readonly avatarColor?: string
  readonly status?: string
  readonly platformId?: string
}

const renderedAvatars: RecordedAvatarProps[] = []
const openedHubAvatarDialogs: Array<{ scopeKey: string; routeKey: string; botId: string }> = []
let openedLocalAvatarDialogs = 0

vi.mock('@/components/ui/Avatar', () => ({
  BotAvatar: (props: RecordedAvatarProps) => {
    renderedAvatars.push(props)
    return createElement('span', {
      'data-testid': `mock-bot-avatar-${props.seed}`,
      'data-avatar-seed': props.seed,
      'data-avatar-shape': props.avatarShape ?? '',
      'data-avatar-color': props.avatarColor ?? '',
      'data-avatar-src': props.avatar ?? '',
      'data-avatar-status': props.status ?? ''
    })
  },
  AccountAvatar: ({ name }: { name: string }) => createElement('span', { 'data-account-avatar': name })
}))

vi.mock('@/components/ui/BotAvatarEditorDialog', () => ({
  BotAvatarEditorDialog: ({ open }: { open: boolean }) => {
    if (open) openedLocalAvatarDialogs += 1
    return null
  }
}))

vi.mock('@/components/unified-bot/HubBotAvatarDialog', () => ({
  HubBotAvatarDialog: (props: { bot: Bot; scopeKey: string; routeKey: string }) => {
    openedHubAvatarDialogs.push({ scopeKey: props.scopeKey, routeKey: props.routeKey, botId: props.bot.id })
    return createElement('div', {
      'data-testid': 'mock-hub-bot-avatar-dialog',
      'data-route-key': props.routeKey,
      'data-scope-key': props.scopeKey
    })
  }
}))

vi.mock('@/components/workspace/quotaSnapshotStore', () => ({
  useQuotaSnapshots: () => {},
  useNormalizedQuotas: () => ({ list: [], byAccount: {} })
}))

vi.mock('@/components/workspace/LiveRunsPanel', () => ({
  LiveRunsPanel: () => null
}))

vi.mock('@/components/schedules/ScheduledPromptsCard', () => ({
  ScheduledPromptsCard: () => null
}))

vi.mock('@/components/canvas/WorkspaceRoomsCard', () => ({
  WorkspaceRoomsCard: () => null
}))

vi.mock('@/components/workspace/QuotaOverviewStrip', () => ({
  QuotaOverviewStrip: () => null
}))

vi.mock('@/components/workspace/DecisionInbox', () => ({
  collectWorkspaceDecisionItems: () => [],
  WorkspaceDecisionInbox: () => null
}))

vi.mock('@/components/canvas/useWorkspaceApprovals', () => ({
  useWorkspaceApprovals: () => ({
    approvals: [],
    decide: vi.fn(),
    busyKey: null,
    error: undefined
  })
}))

const HUB_ID = 'hub_consistency_1'
const ACCOUNT_A = 'acct_qa_a'
const ACCOUNT_B = 'acct_qa_b'
const SCOPE_A = makeHubScopeKey(HUB_ID, ACCOUNT_A)

const cleanups: Array<() => void> = []

function mount(element: ReactElement) {
  const host = testDoc.createElement('div')
  testDoc.body.appendChild(host)
  const root = createRoot(host as unknown as Element)
  act(() => {
    root.render(element)
  })
  cleanups.push(() => {
    act(() => {
      root.unmount()
    })
  })
  return host
}

function makeCloudBot(accountId: string, botId: string, displayName: string, extra: Partial<HubBotDirectoryItem> = {}): HubBotDirectoryItem {
  const route = { hubId: HUB_ID, providerId: 'gemini' as const, accountId, botId }
  return {
    route,
    routeKey: buildBotRouteKey(route),
    tenantId: 'tenant_1',
    displayName,
    accountAlias: accountId,
    providerId: 'gemini',
    locality: 'cloud_bot',
    onlineStatus: 'online',
    enabled: true,
    visibilityScope: 'owner_only',
    collaborationMode: 'isolated_account',
    disambiguationLabel: `${displayName} · ${accountId} (gemini)`,
    capabilities: ['coding'],
    acceptsDelegation: true,
    executionCapability: 'cloud_direct',
    ...extra
  }
}

function makeScopedHubData(overrides: Partial<ScopedHubData> = {}): ScopedHubData {
  return {
    hubId: HUB_ID,
    accountId: ACCOUNT_A,
    lastSyncedAtMs: Date.now(),
    activeConversationId: null,
    previews: [],
    conversationsById: {},
    messagesByConversationId: {},
    cursorsByConversationId: {},
    bots: [],
    nodes: [],
    delegations: [],
    collabThreads: [],
    collabRuns: [],
    collabSupported: true,
    connectors: [],
    policy: null,
    workspaceContacts: [],
    workspaceList: undefined,
    offlineOutbox: [],
    lastCollaborationImpact: null,
    offlineNodeAlert: null,
    ...overrides
  }
}

function seedConnectedHub(scoped: ScopedHubData): void {
  useHubConnectionStore.setState({
    activeProfileId: 'prof_consistency',
    activeAccountId: ACCOUNT_A,
    wsStatus: 'connected',
    profiles: [
      {
        id: 'prof_consistency',
        hubId: HUB_ID,
        endpointUrl: 'http://127.0.0.1:18851',
        displayName: 'QA Hub',
        accounts: [
          {
            accountId: ACCOUNT_A,
            tenantId: 'tenant_1',
            ownerId: 'usr_a',
            deviceId: 'dev_web_1',
            deviceName: 'Web QA',
            deviceKeyFingerprint: 'fp_web_1',
            sessionId: 'sess_web_1',
            accessToken: 'tok_a',
            refreshToken: 'ref_a',
            accessExpiresAtMs: Date.now() + 60_000,
            refreshExpiresAtMs: Date.now() + 86_400_000,
            pairedAtMs: Date.now(),
            scopes: ['sync:read', 'sync:write']
          }
        ],
        clockOffsetMs: 0,
        userAuthEnabled: true,
        hubVersion: '0.27.1',
        protocolVersion: 'hub-protocol/1.0',
        minClientVersion: '0.27.0',
        compatibility: null,
        latencyMs: 5,
        serverTimeMs: Date.now(),
        tlsEnabled: false,
        lastError: null,
        lastProbedAtMs: Date.now(),
        connectionState: 'connected',
        hubRuntime: 'rust',
        wsUrl: 'ws://127.0.0.1:18851/api/hub/v1/ws'
      }
    ],
    scopedData: { [SCOPE_A]: scoped }
  })
}

beforeEach(() => {
  renderedAvatars.length = 0
  openedHubAvatarDialogs.length = 0
  openedLocalAvatarDialogs = 0
  clearHubBotAppearanceForTests()
  clearHubConversationPrefsForTests()
  useBotStore.setState({
    bots: [],
    accounts: {},
    messages: {},
    typing: {},
    activity: {},
    selectedBotId: null,
    infoPanelOpen: true,
    settingsOpen: false,
    canvasOpen: true,
    liveRunsOpen: false
  })
  useRooms.setState({
    rooms: [],
    speakers: {},
    liveReplies: {},
    turnProgress: {},
    errors: {},
    slackDestinations: {},
    externalAudiences: {}
  })
})

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  clearHubBotAppearanceForTests()
  clearHubConversationPrefsForTests()
  vi.restoreAllMocks()
})

describe('WorkspaceCanvas & sidebar cloud Bot status/avatar consistency', () => {
  it('shows 云端可用 and routeKey avatar on unopened cloud Bot DM cards instead of 未连接', () => {
    const botA = makeCloudBot(ACCOUNT_A, 'bot_alpha', 'Bot甲', {
      avatar: { kind: 'preset', value: 'hex', color: 'orange' }
    })
    const botB = makeCloudBot(ACCOUNT_A, 'bot_beta', 'Bot乙')
    const errorCloudBot = makeCloudBot(ACCOUNT_A, 'bot_err', 'Bot异常', {
      onlineStatus: 'error'
    })
    const offlineLocalRoute = { hubId: HUB_ID, providerId: 'grok' as const, accountId: ACCOUNT_A, botId: 'bot_local' }
    const offlineLocalBot: HubBotDirectoryItem = {
      route: offlineLocalRoute,
      routeKey: buildBotRouteKey(offlineLocalRoute),
      tenantId: 'tenant_1',
      displayName: '小二',
      accountAlias: ACCOUNT_A,
      providerId: 'grok',
      locality: 'desktop_local_node',
      executionNodeId: 'node_mac_1',
      onlineStatus: 'offline',
      enabled: true,
      visibilityScope: 'owner_only',
      collaborationMode: 'isolated_account',
      disambiguationLabel: `小二 · ${ACCOUNT_A} (grok)`,
      capabilities: ['coding'],
      acceptsDelegation: true
    }
    const offlineNode: HubExecutionNodeStatus = {
      nodeId: 'node_mac_1',
      hubId: HUB_ID,
      tenantId: 'tenant_1',
      accountId: ACCOUNT_A,
      ownerId: 'usr_a',
      displayName: 'MacBook',
      platform: 'mac',
      status: 'offline',
      lastHeartbeatAtMs: Date.now() - 300_000,
      exposedBotKeys: [offlineLocalBot.routeKey]
    }

    setDirectoryBotAvatars(SCOPE_A, [botA, botB, errorCloudBot, offlineLocalBot])
    setHubBotAppearance(SCOPE_A, botB.routeKey, { avatarShape: 'star', avatarColor: 'blue' })
    setLocalHubConversationRenamedTitle(SCOPE_A, 'conv_alpha', 'Bot甲 · 自定义名')
    markLocalHubConversationHidden(SCOPE_A, 'conv_deleted')

    seedConnectedHub(
      makeScopedHubData({
        bots: [botA, botB, errorCloudBot, offlineLocalBot],
        nodes: [offlineNode],
        // Deliberately empty conversationsById — unopened DMs must still resolve via preview.primaryBotRoute!
        conversationsById: {},
        previews: [
          {
            conversationId: 'conv_internal',
            kind: 'delegation',
            surface: 'internal_collab',
            title: 'Internal Collab',
            lastVisibleSeq: 1,
            lastActivityAtMs: 500,
            unreadCount: 0,
            pinned: false
          },
          {
            conversationId: 'conv_deleted',
            kind: 'dm',
            surface: 'inbox',
            title: 'Deleted DM',
            primaryBotRoute: botA.route,
            lastVisibleSeq: 1,
            lastActivityAtMs: 450,
            unreadCount: 0,
            pinned: false
          },
          {
            conversationId: 'conv_alpha',
            kind: 'dm',
            surface: 'inbox',
            title: 'Bot甲',
            primaryBotRoute: botA.route,
            lastVisibleSeq: 1,
            lastActivityAtMs: 400,
            unreadCount: 0,
            pinned: false
          },
          {
            conversationId: 'conv_beta',
            kind: 'dm',
            surface: 'inbox',
            title: 'Bot乙',
            primaryBotRoute: botB.route,
            lastVisibleSeq: 1,
            lastActivityAtMs: 300,
            unreadCount: 0,
            pinned: false
          },
          {
            conversationId: 'conv_err',
            kind: 'dm',
            surface: 'inbox',
            title: 'Bot异常',
            primaryBotRoute: errorCloudBot.route,
            lastVisibleSeq: 1,
            lastActivityAtMs: 250,
            unreadCount: 0,
            pinned: false
          },
          {
            conversationId: 'conv_local',
            kind: 'dm',
            surface: 'inbox',
            title: '小二',
            primaryBotRoute: offlineLocalBot.route,
            lastVisibleSeq: 1,
            lastActivityAtMs: 200,
            unreadCount: 0,
            pinned: false
          }
        ]
      })
    )

    const host = mount(createElement(WorkspaceCanvas))
    const cardAlpha = findByTestId(host, 'workspace-sync-card-conv_alpha')
    const cardBeta = findByTestId(host, 'workspace-sync-card-conv_beta')
    const cardErr = findByTestId(host, 'workspace-sync-card-conv_err')
    const cardLocal = findByTestId(host, 'workspace-sync-card-conv_local')

    // Internal collab and deleted previews are filtered out just like sidebar
    expect(findByTestId(host, 'workspace-sync-card-conv_internal')).toBeUndefined()
    expect(findByTestId(host, 'workspace-sync-card-conv_deleted')).toBeUndefined()

    // Unopened cloud Bots show 云端可用 (never 未连接) and live title
    expect(cardAlpha?.textContent).toContain('Bot甲 · 自定义名')
    expect(cardAlpha?.textContent).toContain('云端可用')
    expect(cardAlpha?.textContent).not.toContain('未连接')
    expect(cardBeta?.textContent).toContain('云端可用')
    expect(cardBeta?.textContent).not.toContain('未连接')

    // Avatars use routeKey seed + saved/directory Hub appearance (matching sidebar)
    const avatarAlpha = findByTestId(host, `mock-bot-avatar-${botA.routeKey}`)
    expect(avatarAlpha?.getAttribute('data-avatar-shape')).toBe('hex')
    expect(avatarAlpha?.getAttribute('data-avatar-color')).toBe('orange')
    expect(avatarAlpha?.getAttribute('data-avatar-status')).toBe('online')

    const avatarBeta = findByTestId(host, `mock-bot-avatar-${botB.routeKey}`)
    expect(avatarBeta?.getAttribute('data-avatar-shape')).toBe('star')
    expect(avatarBeta?.getAttribute('data-avatar-color')).toBe('blue')
    expect(avatarBeta?.getAttribute('data-avatar-status')).toBe('online')

    // Error cloud bot preserves 'error' dot tone; offline local node preserves 'attention' dot tone
    expect(cardErr?.textContent).toContain('连接异常')
    const avatarErr = findByTestId(host, `mock-bot-avatar-${errorCloudBot.routeKey}`)
    expect(avatarErr?.getAttribute('data-avatar-status')).toBe('error')

    // Unauthorized Grok shows main-session auth prompt (`未开启主会话跨端直聊`) with offline dot tone.
    expect(cardLocal?.textContent).toContain('未开启主会话跨端直聊')
    const avatarLocal = findByTestId(host, `mock-bot-avatar-${offlineLocalBot.routeKey}`)
    expect(avatarLocal?.getAttribute('data-avatar-status')).toBe('offline')
  })

  it('shows 等待本地节点 and attention avatar status for an authorized Grok DM when its local node is offline', () => {
    const waitingLocalRoute = {
      hubId: HUB_ID,
      providerId: 'grok' as const,
      accountId: ACCOUNT_A,
      botId: 'bot_local_waiting'
    }
    const waitingLocalBot: HubBotDirectoryItem = {
      route: waitingLocalRoute,
      routeKey: buildBotRouteKey(waitingLocalRoute),
      tenantId: 'tenant_1',
      displayName: '小三',
      accountAlias: ACCOUNT_A,
      providerId: 'grok',
      locality: 'desktop_local_node',
      executionNodeId: 'node_mac_1',
      onlineStatus: 'offline',
      connectorState: 'ready',
      enabled: true,
      visibilityScope: 'owner_only',
      mainSessionDirectDmAuthorized: true,
      mainSessionAuthVersion: 1,
      collaborationMode: 'isolated_account',
      disambiguationLabel: `小三 · ${ACCOUNT_A} (grok)`,
      capabilities: ['coding'],
      acceptsDelegation: false
    }
    const offlineNode: HubExecutionNodeStatus = {
      nodeId: 'node_mac_1',
      hubId: HUB_ID,
      tenantId: 'tenant_1',
      accountId: ACCOUNT_A,
      ownerId: 'usr_a',
      displayName: 'MacBook',
      platform: 'mac',
      status: 'offline',
      lastHeartbeatAtMs: Date.now() - 300_000,
      exposedBotKeys: [],
      mainSessionDirectDmBotKeys: [waitingLocalBot.routeKey]
    }

    setDirectoryBotAvatars(SCOPE_A, [waitingLocalBot])
    seedConnectedHub(
      makeScopedHubData({
        bots: [waitingLocalBot],
        nodes: [offlineNode],
        conversationsById: {},
        previews: [
          {
            conversationId: 'conv_local_waiting',
            kind: 'dm',
            surface: 'inbox',
            title: '小三',
            primaryBotRoute: waitingLocalBot.route,
            lastVisibleSeq: 1,
            lastActivityAtMs: 150,
            unreadCount: 0,
            pinned: false
          }
        ]
      })
    )

    const host = mount(createElement(WorkspaceCanvas))
    const cardLocalWaiting = findByTestId(host, 'workspace-sync-card-conv_local_waiting')
    expect(cardLocalWaiting?.textContent).toContain('等待本地节点')
    const avatarLocalWaiting = findByTestId(host, `mock-bot-avatar-${waitingLocalBot.routeKey}`)
    expect(avatarLocalWaiting?.getAttribute('data-avatar-status')).toBe('attention')
  })

  it('renders group badge rather than a random BotAvatar for group cards', () => {
    seedConnectedHub(
      makeScopedHubData({
        previews: [
          {
            conversationId: 'conv_group',
            kind: 'group',
            surface: 'inbox',
            title: '讨论群',
            lastVisibleSeq: 1,
            lastActivityAtMs: 100,
            unreadCount: 0,
            pinned: false
          }
        ]
      })
    )
    const host = mount(createElement(WorkspaceCanvas))
    const cardGroup = findByTestId(host, 'workspace-sync-card-conv_group')
    expect(cardGroup?.textContent).toContain('讨论群')
    expect(findByTestId(host, 'mock-bot-avatar-conv_group')).toBeUndefined()
  })
})

describe('DM right-side InfoPanel avatar & cross-account isolation', () => {
  it('uses routeKey seed and Hub appearance for cloud Bot DMs and opens HubBotAvatarDialog on click', () => {
    const botA = makeCloudBot(ACCOUNT_A, 'bot_alpha', 'Bot甲')
    const botB = makeCloudBot(ACCOUNT_A, 'bot_beta', 'Bot乙')
    setHubBotAppearance(SCOPE_A, botA.routeKey, { avatarShape: 'blob', avatarColor: 'mint' })
    setHubBotAppearance(SCOPE_A, botB.routeKey, { avatarShape: 'star', avatarColor: 'coral' })

    seedConnectedHub(makeScopedHubData({ bots: [botA, botB] }))

    const overrideBot: Bot = {
      id: botA.route.botId,
      name: botA.displayName,
      emoji: '',
      description: '',
      platformId: 'gemini',
      groupId: 'g-work',
      accountIds: [ACCOUNT_A],
      activeAccountId: ACCOUNT_A,
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }
    const overrideAccount: BotAccount = {
      id: ACCOUNT_A,
      platformId: 'gemini',
      displayName: ACCOUNT_A,
      handle: ACCOUNT_A,
      status: 'online'
    }

    const host = mount(
      createElement(
        InfoPanel as React.FC<{ overrideBot?: Bot; overrideAccount?: BotAccount; overrideRouteKey?: string }>,
        {
          overrideBot,
          overrideAccount,
          overrideRouteKey: botA.routeKey
        }
      )
    )

    // Avatar matches sidebar: seed is full routeKey (not bare botId), shape & color from Hub appearance
    const avatar = findByTestId(host, `mock-bot-avatar-${botA.routeKey}`)
    expect(avatar).toBeDefined()
    expect(avatar?.getAttribute('data-avatar-shape')).toBe('blob')
    expect(avatar?.getAttribute('data-avatar-color')).toBe('mint')
    expect(findByTestId(host, `mock-bot-avatar-${botA.route.botId}`)).toBeUndefined()

    // Clicking the avatar opens HubBotAvatarDialog for this routeKey, not local BotAvatarEditorDialog
    const hero = findByTestId(host, 'info-panel-bot-hero')!
    const avatarBtn = findAll(hero, (n) => n.tagName?.toLowerCase() === 'button')[0]!
    act(() => {
      clickNode(avatarBtn)
    })
    expect(openedLocalAvatarDialogs).toBe(0)
    expect(openedHubAvatarDialogs).toEqual([
      { scopeKey: SCOPE_A, routeKey: botA.routeKey, botId: botA.routeKey }
    ])
  })

  it('also resolves routeKey avatar when overrideRouteKey is omitted for a synthetic Hub Bot', () => {
    const botB = makeCloudBot(ACCOUNT_A, 'bot_beta', 'Bot乙', {
      avatar: { kind: 'preset', value: 'diamond', color: 'violet' }
    })
    setDirectoryBotAvatars(SCOPE_A, [botB])
    seedConnectedHub(makeScopedHubData({ bots: [botB] }))

    const overrideBot: Bot = {
      id: botB.route.botId,
      name: botB.displayName,
      emoji: '',
      description: '',
      platformId: 'gemini',
      groupId: 'g-work',
      accountIds: [ACCOUNT_A],
      activeAccountId: ACCOUNT_A,
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }

    const host = mount(
      createElement(
        InfoPanel as React.FC<{ overrideBot?: Bot; overrideAccount?: BotAccount; overrideRouteKey?: string }>,
        { overrideBot }
      )
    )
    const avatar = findByTestId(host, `mock-bot-avatar-${botB.routeKey}`)
    expect(avatar).toBeDefined()
    expect(avatar?.getAttribute('data-avatar-shape')).toBe('diamond')
    expect(avatar?.getAttribute('data-avatar-color')).toBe('violet')
  })

  it('keeps local desktop Bot seed and local appearance when Bot exists in useBotStore', () => {
    const localBot: Bot = {
      id: 'local_bot_1',
      name: '小一',
      emoji: '',
      description: '',
      platformId: 'grok',
      groupId: 'g-work',
      accountIds: ['acc_local_1'],
      activeAccountId: 'acc_local_1',
      avatarShape: 'circle',
      avatarColor: 'amber',
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }
    useBotStore.setState({
      bots: [localBot],
      accounts: {
        acc_local_1: {
          id: 'acc_local_1',
          platformId: 'grok',
          displayName: 'Local Grok',
          handle: '@local',
          status: 'online'
        }
      },
      selectedBotId: localBot.id,
      infoPanelOpen: true,
      settingsOpen: false
    })

    const host = mount(
      createElement(
        InfoPanel as React.FC<{ overrideBot?: Bot; overrideAccount?: BotAccount; overrideRouteKey?: string }>,
        { overrideBot: localBot }
      )
    )
    const avatar = findByTestId(host, 'mock-bot-avatar-local_bot_1')
    expect(avatar).toBeDefined()
    expect(avatar?.getAttribute('data-avatar-shape')).toBe('circle')
    expect(avatar?.getAttribute('data-avatar-color')).toBe('amber')
  })

  it('enforces exact 4-tuple matching in findMatchedHubBot so deleted or cross-account Bots never collide', () => {
    const ownBot = makeCloudBot(ACCOUNT_A, 'shared_id', 'Own Gemini')
    const otherAcctBot = makeCloudBot(ACCOUNT_B, 'shared_id', 'Other Gemini')
    const deletedRouteKey = buildBotRouteKey({
      hubId: HUB_ID,
      providerId: 'gemini',
      accountId: ACCOUNT_A,
      botId: 'deleted_bot'
    })
    const scope = makeScopedHubData({ bots: [otherAcctBot, ownBot] })

    // Without routeKey: exact (botId, providerId, accountId) beats another account with same botId
    expect(
      findMatchedHubBot({ id: 'shared_id', platformId: 'gemini', activeAccountId: ACCOUNT_A }, scope)?.routeKey
    ).toBe(ownBot.routeKey)
    expect(
      findMatchedHubBot({ id: 'shared_id', platformId: 'gemini', activeAccountId: ACCOUNT_B }, scope)?.routeKey
    ).toBe(otherAcctBot.routeKey)

    // With explicit routeKey of a deleted Bot: MUST return undefined, NEVER fall back to ownBot!
    expect(
      findMatchedHubBot(
        { id: 'deleted_bot', platformId: 'gemini', activeAccountId: ACCOUNT_A },
        scope,
        deletedRouteKey
      )
    ).toBeUndefined()
  })
})

describe('LunaChatPane DM header consistency before full conversation loads', () => {
  it('resolves routeKey avatar and 云端可用 from preview.primaryBotRoute while conversationsById is empty', () => {
    const botA = makeCloudBot(ACCOUNT_A, 'bot_alpha', 'Bot甲')
    setHubBotAppearance(SCOPE_A, botA.routeKey, { avatarShape: 'pill', avatarColor: 'teal' })

    seedConnectedHub(
      makeScopedHubData({
        activeConversationId: 'conv_alpha',
        bots: [botA],
        conversationsById: {},
        previews: [
          {
            conversationId: 'conv_alpha',
            kind: 'dm',
            surface: 'inbox',
            title: 'Bot甲',
            primaryBotRoute: botA.route,
            lastVisibleSeq: 0,
            lastActivityAtMs: 400,
            unreadCount: 0,
            pinned: false
          }
        ]
      })
    )

    const host = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const header = findByTestId(host, 'luna-header-capsule')
    expect(header?.textContent).toContain('Bot甲')
    expect(header?.textContent).toContain('云端可用')
    expect(header?.textContent).not.toContain('未连接')
    const headerAvatar = findByTestId(host, `mock-bot-avatar-${botA.routeKey}`)
    expect(headerAvatar).toBeDefined()
    expect(headerAvatar?.getAttribute('data-avatar-shape')).toBe('pill')
    expect(headerAvatar?.getAttribute('data-avatar-color')).toBe('teal')
  })
})
