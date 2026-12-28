import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { testDoc, clickNode, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotRouteTuple } from '@shared/hub/types'
import { MessageBubble } from '@/components/chat/MessageBubble'
import { MessageList } from '@/components/chat/MessageList'
import { clampContextMenuPosition } from '@/components/chat/unified'
import {
  clearLunaChatDraftsForTests,
  clearLunaReadingPositionsForTests,
  LunaChatPane
} from '@/components/hub-client/LunaChatPane'
import { BotConnectionsSection } from '@/components/settings/BotConnectionsSection'
import { SettingsView } from '@/components/settings/SettingsView'
import {
  SETTINGS_CATEGORIES,
  formatSessionGroupName,
  resolveSettingsCategory
} from '@/components/settings/settingsTabs'
import { clearCollapsibleStateForTests } from '@/components/ui/CollapsibleSection'
import { useAccountIdentityStore } from '@/store/accountIdentityStore'
import { useBotStore } from '@/store/botStore'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore,
  type HubServerProfile
} from '@/store/hubConnectionStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useReadingPrefsStore } from '@/store/readingPrefsStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))
vi.mock('@/components/info/SecurityVaultCard', () => ({ SecurityVaultCenter: () => null }))
vi.mock('@/components/settings/NotificationSettingsCard', () => ({ NotificationSettingsCard: () => null }))

const HUB_ID = 'hub_rhea746_synthetic'
const ACCOUNT_ID = 'acct_rhea746'
const CONV_DM = 'conv_rhea746_dm'
const CONV_GROUP = 'conv_rhea746_group'

const ROUTE_ALPHA: BotRouteTuple = {
  hubId: HUB_ID,
  providerId: 'gemini',
  accountId: ACCOUNT_ID,
  botId: 'bot_alpha'
}

const SYNTHETIC_NORMAL_USER = '请帮我对比一下本地与云端会话的消息气泡体验。'
const SYNTHETIC_NORMAL_BOT = '已统一为同一套规范气泡组件与操作条，支持浅深色主题与字号同步。'
const SYNTHETIC_LONG_ARTICLE = [
  '# 合成架构评审报告：本地与云端前端统一规范',
  '',
  '本报告用于合成验收，核验本地会话与 Hub 服务器会话共享同一套规范长文卡片、消息动作条与右键菜单。',
  '',
  '## 一、规范组件清单',
  '',
  '- `LongMessageInlineView`：统一渲染长文内联展开、默认左对齐/可选居中、目录与搜索。',
  '- `MessageActionBar` + `MessageContextMenu`：统一 hover/focus、右键与移动端长按菜单。',
  '',
  '## 二、透明能力降级',
  '',
  '- 仅在真实支持且授权时展示编辑、撤回、分享或画布阅读，不做假按钮占位。',
  '',
  '合成段落补充内容：'.repeat(35)
].join('\n')

const SYNTHETIC_SENSITIVE_ARTICLE = [
  '# 合成敏感凭据保护测试',
  '',
  '以下为合成测试密钥，用于确认敏感长文在本地与云端均默认折叠保护：',
  '',
  '```',
  '-----BEGIN PRIVATE KEY-----',
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCsynthetic0000',
  '-----END PRIVATE KEY-----',
  '```',
  '',
  '补充合成文本：'.repeat(40)
].join('\n')

const mounted: Array<{ root: Root; el: ReturnType<typeof testDoc.createElement> }> = []

function mount(node: React.ReactElement) {
  const container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  mounted.push({ root, el: container })
  act(() => {
    root.render(node)
  })
  return { container, root }
}

function invokeReactProp(node: unknown, propName: string, event: unknown) {
  const rec = node as Record<string, unknown>
  const key = Object.keys(rec).find((k) => k.startsWith('__reactProps$'))
  if (!key) return
  const props = rec[key] as Record<string, ((e: unknown) => void) | undefined>
  props[propName]?.(event)
}

function seedSyntheticLocalAndHub(options?: {
  hubConv?: 'dm' | 'group'
  hubScopes?: readonly string[]
  includeSensitiveLong?: boolean
}) {
  const now = Date.now()
  const localBot: Bot = {
    id: 'bot_local_synth',
    name: 'Synthesis Alpha',
    emoji: '',
    description: 'Synthetic local bot',
    platformId: 'grok',
    groupId: 'g-work',
    accountIds: ['acc_local_1'],
    activeAccountId: 'acc_local_1',
    memory: [],
    notes: '',
    createdAt: now - 120_000,
    unread: 0
  }
  const localAccount: BotAccount = {
    id: 'acc_local_1',
    platformId: 'grok',
    displayName: 'Local Synth',
    handle: '@local-synth',
    status: 'online'
  }
  useBotStore.setState({
    bots: [localBot],
    accounts: { [localAccount.id]: localAccount },
    groups: [{ id: 'g-work', name: 'Workspace' }],
    activeDocument: null,
    replyingTo: {},
    messages: {
      [localBot.id]: [
        {
          id: 'loc_u_1',
          botId: localBot.id,
          accountId: localAccount.id,
          role: 'user',
          text: SYNTHETIC_NORMAL_USER,
          createdAt: now - 60_000
        },
        {
          id: 'loc_b_1',
          botId: localBot.id,
          accountId: localAccount.id,
          role: 'bot',
          text: SYNTHETIC_NORMAL_BOT,
          replyQuote: SYNTHETIC_NORMAL_USER,
          createdAt: now - 50_000
        },
        {
          id: 'loc_b_long',
          botId: localBot.id,
          accountId: localAccount.id,
          role: 'bot',
          text: options?.includeSensitiveLong ? SYNTHETIC_SENSITIVE_ARTICLE : SYNTHETIC_LONG_ARTICLE,
          createdAt: now - 40_000
        }
      ]
    }
  })

  const profile: HubServerProfile = {
    id: 'srv_rhea746',
    displayName: 'Synth Hub 746',
    endpointUrl: 'http://127.0.0.1:41746',
    wsUrl: 'ws://127.0.0.1:41746/api/hub/v1/ws',
    hubId: HUB_ID,
    hubVersion: '0.27.1',
    hubRuntime: 'rust',
    protocolVersion: '1',
    minClientVersion: '0.27.0',
    compatibility: null,
    latencyMs: 3,
    serverTimeMs: now,
    clockOffsetMs: 0,
    tlsEnabled: false,
    userAuthEnabled: true,
    connectionState: 'connected',
    lastError: null,
    lastProbedAtMs: now,
    accounts: [
      {
        accountId: ACCOUNT_ID,
        tenantId: 'tenant_synth',
        ownerId: 'owner_synth',
        deviceId: 'dev_synth_web',
        deviceName: 'Synth Web',
        deviceKeyFingerprint: 'fp_synth_746',
        sessionId: 'sess_synth_746',
        accessToken: 'tok_synth_746',
        accessExpiresAtMs: now + 3_600_000,
        refreshToken: 'ref_synth_746',
        refreshExpiresAtMs: now + 86_400_000,
        scopes: options?.hubScopes ? [...options.hubScopes] : ['sync:read', 'sync:write', 'messages:write'],
        pairedAtMs: now - 30_000
      }
    ]
  }

  const scopeKey = makeHubScopeKey(HUB_ID, ACCOUNT_ID)
  const baseScoped = createEmptyScopedHubData(HUB_ID, ACCOUNT_ID)
  const activeConvId = options?.hubConv === 'group' ? CONV_GROUP : CONV_DM

  const dmMessages = [
    {
      tenantId: 'tenant_synth',
      messageId: 'hub_u_1',
      conversationId: CONV_DM,
      seq: 1,
      authorId: 'owner_synth',
      authorKind: 'human' as const,
      authorDeviceId: 'dev_synth_web',
      text: SYNTHETIC_NORMAL_USER,
      version: 1,
      status: 'active' as const,
      createdAtMs: now - 60_000,
      updatedAtMs: now - 60_000
    },
    {
      tenantId: 'tenant_synth',
      messageId: 'hub_b_1',
      conversationId: CONV_DM,
      seq: 2,
      authorId: 'bot_alpha',
      authorKind: 'bot' as const,
      authorDisplayName: 'Synthesis Alpha',
      authorRoute: ROUTE_ALPHA,
      authorDeviceId: 'hub-bot',
      replyToMessageId: 'hub_u_1',
      text: SYNTHETIC_NORMAL_BOT,
      version: 1,
      status: 'active' as const,
      createdAtMs: now - 50_000,
      updatedAtMs: now - 50_000
    },
    {
      tenantId: 'tenant_synth',
      messageId: 'hub_b_long',
      conversationId: CONV_DM,
      seq: 3,
      authorId: 'bot_alpha',
      authorKind: 'bot' as const,
      authorDisplayName: 'Synthesis Alpha',
      authorRoute: ROUTE_ALPHA,
      authorDeviceId: 'hub-bot',
      text: options?.includeSensitiveLong ? SYNTHETIC_SENSITIVE_ARTICLE : SYNTHETIC_LONG_ARTICLE,
      version: 1,
      status: 'active' as const,
      createdAtMs: now - 40_000,
      updatedAtMs: now - 40_000
    }
  ]

  const scoped = {
    ...baseScoped,
    activeConversationId: activeConvId,
    bots: [
      {
        route: ROUTE_ALPHA,
        routeKey: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_alpha`,
        tenantId: 'tenant_synth',
        displayName: 'Synthesis Alpha',
        accountAlias: 'synth-main',
        providerId: 'gemini' as const,
        collaborationMode: 'shared_workspace' as const,
        locality: 'cloud_bot' as const,
        onlineStatus: 'online' as const,
        capabilities: ['analysis' as const],
        acceptsDelegation: true,
        enabled: true,
        disambiguationLabel: 'synth-main'
      }
    ],
    previews: [
      {
        conversationId: CONV_DM,
        kind: 'dm' as const,
        title: 'Synthesis Alpha',
        unreadCount: 0,
        latestSeq: 3,
        lastVisibleSeq: 3,
        pinned: false,
        lastMessagePreview: '合成架构评审报告',
        lastActivityAtMs: now - 40_000
      },
      {
        conversationId: CONV_GROUP,
        kind: 'group' as const,
        title: '合成评审群',
        unreadCount: 0,
        latestSeq: 1,
        lastVisibleSeq: 1,
        pinned: false,
        lastMessagePreview: SYNTHETIC_NORMAL_BOT,
        lastActivityAtMs: now - 30_000
      }
    ],
    conversationsById: {
      [CONV_DM]: {
        tenantId: 'tenant_synth',
        accountId: ACCOUNT_ID,
        createdBy: 'owner_synth',
        conversationId: CONV_DM,
        kind: 'dm' as const,
        title: 'Synthesis Alpha',
        latestSeq: 3,
        createdAtMs: now - 100_000,
        updatedAtMs: now - 40_000,
        participants: [
          { participantId: 'owner_synth', kind: 'human' as const, displayName: 'Synth User', role: 'owner' as const, joinedAtMs: now - 100_000 },
          {
            participantId: 'bot_alpha',
            kind: 'bot' as const,
            displayName: 'Synthesis Alpha',
            platformId: 'gemini' as const,
            accountAlias: 'synth-main',
            route: ROUTE_ALPHA,
            role: 'member' as const,
            joinedAtMs: now - 100_000
          }
        ]
      },
      [CONV_GROUP]: {
        tenantId: 'tenant_synth',
        accountId: ACCOUNT_ID,
        createdBy: 'owner_synth',
        conversationId: CONV_GROUP,
        kind: 'group' as const,
        title: '合成评审群',
        latestSeq: 1,
        createdAtMs: now - 90_000,
        updatedAtMs: now - 30_000,
        participants: [
          { participantId: 'owner_synth', kind: 'human' as const, displayName: 'Synth User', role: 'owner' as const, joinedAtMs: now - 90_000 },
          {
            participantId: 'bot_alpha',
            kind: 'bot' as const,
            displayName: 'Synthesis Alpha',
            platformId: 'gemini' as const,
            accountAlias: 'synth-main',
            route: ROUTE_ALPHA,
            role: 'member' as const,
            joinedAtMs: now - 90_000
          }
        ]
      }
    },
    messagesByConversationId: {
      [CONV_DM]: dmMessages,
      [CONV_GROUP]: [
        {
          ...dmMessages[1]!,
          messageId: 'hub_grp_b_1',
          conversationId: CONV_GROUP,
          replyToMessageId: undefined
        }
      ]
    }
  }

  useHubConnectionStore.setState({
    profiles: [profile],
    activeProfileId: profile.id,
    activeAccountId: ACCOUNT_ID,
    scopedData: { [scopeKey]: scoped },
    wsStatus: 'connected'
  })

  return { localBot, localAccount }
}

describe('RHEA-746: Unified Local + Hub Chat Experience & Functional Settings IA', () => {
  const originalLocale = usePrefsStore.getState().locale

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'zh' })
    clearCollapsibleStateForTests()
    clearLunaChatDraftsForTests()
    clearLunaReadingPositionsForTests()
    useReadingPrefsStore.getState().resetReadingPrefs()
    useAccountIdentityStore.getState().resetAccountIdentities()
  })

  afterEach(() => {
    for (const item of mounted) {
      act(() => {
        item.root.unmount()
      })
      item.el.parentNode?.removeChild(item.el)
    }
    mounted.length = 0
    usePrefsStore.setState({ locale: originalLocale })
    useReadingPrefsStore.getState().resetReadingPrefs()
    clearCollapsibleStateForTests()
  })

  it('renders identical canonical bubbles, long-message inline reader, and alignment across Local and Hub for the same synthetic content', () => {
    const { localBot } = seedSyntheticLocalAndHub()
    const localMsgs = useBotStore.getState().messages[localBot.id]!

    const localView = mount(
      createElement(
        'div',
        null,
        ...localMsgs.map((msg) =>
          createElement(MessageBubble, {
            key: msg.id,
            bot: localBot,
            message: msg,
            isFirstInRun: true,
            isLastInRun: true
          })
        )
      )
    )
    const hubView = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

    // 1. Standard user & assistant bubbles share canonical `data-unified-bubble="true"`
    const localUserBubble = findByTestId(localView.container, 'msg-bubble-user')
    const hubUserBubble = findByTestId(hubView.container, 'msg-bubble-user')
    const localBotBubble = findByTestId(localView.container, 'msg-bubble-bot')
    const hubBotBubble = findByTestId(hubView.container, 'msg-bubble-bot')
    expect(localUserBubble?.getAttribute('data-unified-bubble')).toBe('true')
    expect(hubUserBubble?.getAttribute('data-unified-bubble')).toBe('true')
    expect(localBotBubble?.getAttribute('data-unified-bubble')).toBe('true')
    expect(hubBotBubble?.getAttribute('data-unified-bubble')).toBe('true')

    // 2. Both Local and Hub long messages render through ONE canonical LongMessageInlineView
    const localLong = findAll(
      localView.container,
      (n) => n.getAttribute('data-long-message-inline') === 'loc_b_long'
    )[0]
    const hubLong = findAll(
      hubView.container,
      (n) => n.getAttribute('data-long-message-inline') === 'hub_b_long'
    )[0]
    expect(localLong).toBeDefined()
    expect(hubLong).toBeDefined()
    expect(localLong?.getAttribute('data-long-message-alignment')).toBe('left')
    expect(hubLong?.getAttribute('data-long-message-alignment')).toBe('left')
    expect(localLong?.getAttribute('data-long-message-state')).toBe('expanded')
    expect(hubLong?.getAttribute('data-long-message-state')).toBe('expanded')

    // 3. Switching reading preference to centered updates BOTH Local and Hub live
    act(() => {
      useReadingPrefsStore.getState().setGlobalPrefs({ longMessageAlignment: 'center' })
    })
    expect(localLong?.getAttribute('data-long-message-alignment')).toBe('center')
    expect(hubLong?.getAttribute('data-long-message-alignment')).toBe('center')
  })

  it('enforces the same sensitive credential shield on BOTH Local and Hub long messages', () => {
    const { localBot } = seedSyntheticLocalAndHub({ includeSensitiveLong: true })
    const longMsg = useBotStore.getState().messages[localBot.id]![2]!

    const localView = mount(
      createElement(MessageBubble, {
        bot: localBot,
        message: longMsg,
        isFirstInRun: true,
        isLastInRun: true
      })
    )
    const hubView = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

    expect(
      findAll(localView.container, (n) => n.getAttribute('data-sensitive-guard') === 'true')
    ).toHaveLength(1)
    expect(
      findAll(hubView.container, (n) => n.getAttribute('data-sensitive-guard') === 'true')
    ).toHaveLength(1)
  })

  it('provides unified hover bar, context menu, mobile long-press, capability gating, and 4-tuple detail modal on BOTH Local and Hub', () => {
    vi.useFakeTimers()
    try {
      const { localBot } = seedSyntheticLocalAndHub()
      const localBotMsg: ChatMessage = useBotStore.getState().messages[localBot.id]![1]!

      const localView = mount(
        createElement(MessageBubble, {
          bot: localBot,
          message: localBotMsg,
          isFirstInRun: true,
          isLastInRun: true
        })
      )
      const hubView = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

      // Canonical hover/focus action bar on both Local and Hub (including Hub long messages!)
      expect(findByTestId(localView.container, 'msg-hover-bar-loc_b_1')?.getAttribute('data-unified-action-bar')).toBe('true')
      expect(findByTestId(hubView.container, 'msg-hover-bar-hub_b_1')?.getAttribute('data-unified-action-bar')).toBe('true')
      expect(findByTestId(hubView.container, 'msg-hover-bar-hub_b_long')?.getAttribute('data-unified-action-bar')).toBe('true')

      // Mobile touch long-press (480ms) on Local bubble opens canonical MessageContextMenu
      const localBubble = findByTestId(localView.container, 'msg-bubble-bot')!
      act(() => {
        invokeReactProp(localBubble, 'onPointerDown', {
          pointerType: 'touch',
          clientX: 120,
          clientY: 220
        })
        vi.advanceTimersByTime(500)
      })
      const localMenu = findByTestId(localView.container, 'message-context-menu')
      expect(localMenu?.getAttribute('data-unified-context-menu')).toBe('true')
      // Transparent local capability gating: Copy/Quote/Canvas/Share/Delete/Inspect present; unsupported Edit absent
      expect(findByTestId(localView.container, 'msg-ctx-copy')).toBeDefined()
      expect(findByTestId(localView.container, 'msg-ctx-reply')).toBeDefined()
      expect(findByTestId(localView.container, 'msg-ctx-canvas')).toBeDefined()
      expect(findByTestId(localView.container, 'msg-ctx-share')).toBeDefined()
      expect(findByTestId(localView.container, 'msg-ctx-edit')).toBeUndefined()

      // Inspect Details & 4-Tuple works identically on Local
      const localInspectBtn = findByTestId(localView.container, 'msg-ctx-inspect')!
      act(() => {
        clickNode(localInspectBtn)
      })
      const localDetail = findByTestId(localView.container, 'message-detail-drawer')
      expect(localDetail).toBeDefined()
      expect(findByTestId(localView.container, 'message-detail-route-tuple')?.textContent).toContain('providerId: grok')

      // More ("...") button on Hub own message opens canonical MessageContextMenu with Edit & Recall
      const hubMoreUser = findByTestId(hubView.container, 'msg-more-btn-hub_u_1')!
      act(() => {
        clickNode(hubMoreUser)
      })
      expect(findByTestId(hubView.container, 'message-context-menu')?.getAttribute('data-unified-context-menu')).toBe('true')
      expect(findByTestId(hubView.container, 'msg-ctx-edit')).toBeDefined()
      expect(findByTestId(hubView.container, 'msg-ctx-delete')).toBeDefined()

      // Four-quadrant viewport clamp keeps mobile 390px context menu on-screen
      const originalW = window.innerWidth
      const originalH = window.innerHeight
      Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true })
      const clamped = clampContextMenuPosition(370, 810, 200, 240)
      expect(clamped.x).toBeGreaterThanOrEqual(10)
      expect(clamped.x + 200).toBeLessThanOrEqual(380)
      expect(clamped.y).toBeGreaterThanOrEqual(10)
      expect(clamped.y + 240).toBeLessThanOrEqual(834)
      Object.defineProperty(window, 'innerWidth', { value: originalW, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: originalH, configurable: true })
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders unified 5-category functional Settings IA with explicit active Hub & scope banner and preserves all legacy routes', () => {
    seedSyntheticLocalAndHub()
    useBotStore.setState({ settingsOpen: true, settingsTab: 'server-connection' })

    const view = mount(createElement(SettingsView))
    const nav = findByTestId(view.container, 'settings-functional-nav')!
    const navButtons = findAll(nav, (n) => n.nodeName === 'BUTTON')
    expect(navButtons).toHaveLength(5)
    expect(SETTINGS_CATEGORIES.map((c) => c.labelZh)).toEqual([
      '服务器与同步',
      'Bot 与账号',
      '通讯录与协作授权',
      '工作区与 MCP',
      '阅读、消息与安全'
    ])

    // Scope banner shows current active Hub + scope description
    const scopeBanner = findByTestId(view.container, 'settings-scope-banner')!
    expect(scopeBanner.textContent).toContain('当前服务器：Synth Hub 746')
    expect(scopeBanner.textContent).toContain('Rust Hub')
    expect(findByTestId(view.container, 'settings-scope-label')?.textContent).toContain('作用范围：')

    // Click into 通讯录与协作授权 -> unified single entry
    act(() => {
      clickNode(findByTestId(view.container, 'settings-nav-directory-collab')!)
    })
    expect(useBotStore.getState().settingsTab).toBe('directory-collab')
    expect(findByTestId(view.container, 'settings-directory-collab-panel')).toBeDefined()

    // Click into 工作区与 MCP -> preserves MCP / Dot MCP / Schedules / Proxy Pool with clear capability tags
    act(() => {
      clickNode(findByTestId(view.container, 'settings-nav-workspace-mcp')!)
    })
    expect(findByTestId(view.container, 'settings-subtab-mcp-hub')).toBeDefined()
    expect(findByTestId(view.container, 'settings-subtab-dispatch-mcp')?.textContent).toContain('本机')
    expect(findByTestId(view.container, 'settings-subtab-schedules')?.textContent).toContain('本机')
    expect(findByTestId(view.container, 'settings-subtab-proxy-pool')?.textContent).toContain('Muse')

    // Click into 阅读、消息与安全 -> preserves Reading + Password Vault
    act(() => {
      clickNode(findByTestId(view.container, 'settings-nav-reading-security')!)
    })
    expect(findByTestId(view.container, 'settings-subtab-general')).toBeDefined()
    expect(findByTestId(view.container, 'settings-subtab-credential-vault')?.textContent).toContain('本机')

    // Legacy deep-link mapping invariants
    expect(resolveSettingsCategory('overview')).toBe('bots-accounts')
    expect(resolveSettingsCategory('gemini-accounts')).toBe('bots-accounts')
    expect(resolveSettingsCategory('dispatch-mcp')).toBe('workspace-mcp')
    expect(resolveSettingsCategory('schedules')).toBe('workspace-mcp')
    expect(resolveSettingsCategory('proxy-pool')).toBe('workspace-mcp')
    expect(resolveSettingsCategory('credential-vault')).toBe('reading-security')
    expect(resolveSettingsCategory('mobile-sync')).toBe('server-sync')
    expect(resolveSettingsCategory('peer-sync')).toBe('server-sync')
  })

  it('clearly separates 会话分组 (默认分组), 协作空间, and 所属服务器 with technical metadata collapsed by default', () => {
    const { localBot, localAccount } = seedSyntheticLocalAndHub()
    expect(formatSessionGroupName('Workspace')).toBe('默认分组')
    expect(formatSessionGroupName('研发常用')).toBe('研发常用')

    const view = mount(
      createElement(BotConnectionsSection, {
        active: true,
        tab: 'bot-connections',
        accountsByPlatform: new Map([[localAccount.platformId, [localAccount]]]),
        botsByAccountId: new Map([[localAccount.id, [localBot]]]),
        activity: { busy: false, setBusy: () => {}, setHint: () => {}, setError: () => {} },
        credentialRevision: 0,
        proxyPool: {
          pool: [],
          accountProxies: {},
          refresh: async () => {},
          assignMuseProxies: async () => {}
        } as unknown as Parameters<typeof BotConnectionsSection>[0]['proxyPool'],
        dot: { dotMetaMap: {}, refresh: async () => {} },
        onSelectTab: () => {}
      })
    )

    // Group selector displays 默认分组 instead of raw "Workspace"
    expect(view.container.textContent).toContain('默认分组')
    // Technical metadata section defaults to collapsed (aria-expanded="false")
    const advSection = findAll(
      view.container,
      (n) => n.getAttribute('data-settings-section') === 'account-identity-isolation'
    )[0]
    expect(advSection).toBeDefined()
    const toggleBtn = findAll(advSection!, (n) => n.nodeName === 'BUTTON' && n.getAttribute('aria-expanded') !== null)[0]
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps local MessageList scroll container intact, removes dead LunaHubWorkspace.tsx, and confirms legacy TS Hub is retired in favor of sole Rust Hub', () => {
    const { localBot, localAccount } = seedSyntheticLocalAndHub()
    const listView = mount(
      createElement(MessageList, {
        bot: localBot,
        messages: useBotStore.getState().messages[localBot.id]!,
        accounts: [localAccount],
        typing: false,
        onRetry: () => {}
      })
    )
    expect(listView.container.textContent).toContain(SYNTHETIC_NORMAL_USER)
    expect(listView.container.textContent).toContain(SYNTHETIC_NORMAL_BOT)

    // Dead code removed safely
    expect(
      existsSync(resolve(__dirname, '../../hub-client/LunaHubWorkspace.tsx'))
    ).toBe(false)
    // Legacy standalone TS Hub retired (RHEA-764); Rust Hub is the sole backend
    expect(
      existsSync(resolve(__dirname, '../../../../../main/hubPrototype/httpServer.ts'))
    ).toBe(false)
    expect(
      existsSync(resolve(__dirname, '../../../../../../rust/botark-hub/src/main.rs'))
    ).toBe(true)
  })

  it('reactively switches live between zh and en across Local chat, Hub chat, long cards, action bars, and 5-category Settings', () => {
    const { localBot } = seedSyntheticLocalAndHub()
    const longMsg = useBotStore.getState().messages[localBot.id]![2]!
    useBotStore.setState({ settingsOpen: true, settingsTab: 'bot-connections' })

    const localView = mount(
      createElement(MessageBubble, {
        bot: localBot,
        message: longMsg,
        isFirstInRun: true,
        isLastInRun: true
      })
    )
    const hubView = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const settingsView = mount(createElement(SettingsView))

    // Initial zh locale: both Local & Hub long cards, hover bars, and Settings render Chinese copy
    expect(localView.container.textContent).toContain('目录 (3)')
    expect(localView.container.textContent).toContain('引用')
    expect(hubView.container.textContent).toContain('目录 (3)')
    expect(hubView.container.textContent).toContain('引用')
    expect(settingsView.container.textContent).toContain('服务器与同步')
    expect(settingsView.container.textContent).toContain('默认分组')

    // Live switch to English without remounting: Local, Hub, and Settings ALL update reactively
    act(() => {
      usePrefsStore.getState().setLocale('en')
    })
    expect(localView.container.textContent).toContain('Contents (3)')
    expect(localView.container.textContent).toContain('Quote')
    expect(hubView.container.textContent).toContain('Contents (3)')
    expect(hubView.container.textContent).toContain('Quote')
    expect(settingsView.container.textContent).toContain('Servers & Sync')
    expect(settingsView.container.textContent).toContain('Default group')

    // Switch back to zh: both surfaces revert cleanly
    act(() => {
      usePrefsStore.getState().setLocale('zh')
    })
    expect(localView.container.textContent).toContain('目录 (3)')
    expect(hubView.container.textContent).toContain('目录 (3)')
    expect(settingsView.container.textContent).toContain('默认分组')
  })
})
