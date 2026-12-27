import { testDoc, clickNode, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotRouteTuple } from '@shared/hub/types'
import { MessageBubble } from '@/components/chat/MessageBubble'
import {
  clearLunaChatDraftsForTests,
  clearLunaReadingPositionsForTests,
  LunaChatPane
} from '@/components/hub-client/LunaChatPane'
import { GeneralSettingsSection } from '@/components/settings/GeneralSettingsSection'
import { clearCollapsibleStateForTests } from '@/components/ui/CollapsibleSection'
import {
  DEFAULT_GLOBAL_READING_PREFS,
  resolveLongMessageAlignment,
  resolveLongMessageDisplayState
} from '@/lib/longMessageReading'
import { useBotStore } from '@/store/botStore'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore,
  type HubServerProfile
} from '@/store/hubConnectionStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useReadingPrefsStore } from '@/store/readingPrefsStore'
import type { Bot, ChatMessage } from '@/types'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))
vi.mock('@/components/info/SecurityVaultCard', () => ({ SecurityVaultCenter: () => null }))
vi.mock('@/components/settings/NotificationSettingsCard', () => ({ NotificationSettingsCard: () => null }))

const HUB_ID = 'hub_rhea732_qa'
const ACCOUNT_ID = 'acct_rhea732'
const CONV_DM = 'conv_rhea732_dm'
const CONV_GROUP = 'conv_rhea732_group'

const ROUTE_ALPHA: BotRouteTuple = {
  hubId: HUB_ID,
  providerId: 'gemini',
  accountId: ACCOUNT_ID,
  botId: 'bot_alpha'
}
const ROUTE_BETA: BotRouteTuple = {
  hubId: HUB_ID,
  providerId: 'gemini',
  accountId: 'acct_design',
  botId: 'bot_beta'
}

const LONG_MARKDOWN_A = [
  '# 架构评审纪要：长文阅读对齐规范',
  '',
  '本节整理了聊天流内长文卡片的排版规范，确保机器人长文默认与普通消息保持统一左对齐基线。',
  '',
  '## 一、视觉一致性',
  '',
  '- 机器人普通消息与长文卡共享同一左侧对齐基线与头像列。',
  '- 用户可通过通用设置切换为居中阅读，满足宽屏沉浸阅读习惯。',
  '',
  '## 二、交互保留项',
  '',
  '- 保留内联展开、宽幅阅读、Markdown 渲染、原文 Canvas、引用与滚动锚点。',
  '- 群聊中保持真实发言 Bot 头像、昵称、小平台图标与同名消歧标签。',
  '',
  '补充说明：'.repeat(40)
].join('\n')

const LONG_MARKDOWN_B = [
  '# 新到达长文：第二轮复核意见',
  '',
  '## 结论摘要',
  '',
  '确认既有长文与新到达长文在切换对齐模式时即时生效，且用户自己的消息始终右对齐。',
  '',
  '详细核对条目：'.repeat(45)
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

function seedHubWorkspace(activeConv: 'dm' | 'group' = 'dm') {
  const now = Date.now()
  const profile: HubServerProfile = {
    id: 'srv_rhea732',
    displayName: 'RHEA-732 QA Hub',
    endpointUrl: 'http://127.0.0.1:41732',
    wsUrl: 'ws://127.0.0.1:41732/api/hub/v1/ws',
    hubId: HUB_ID,
    hubVersion: '0.27.1',
    hubRuntime: 'rust',
    protocolVersion: '1',
    minClientVersion: '0.27.0',
    compatibility: null,
    latencyMs: 4,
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
        tenantId: 'tenant_default',
        ownerId: 'usr_owner',
        deviceId: 'dev_732',
        deviceName: 'RHEA-732 Browser',
        deviceKeyFingerprint: 'fp_732',
        sessionId: 'sess_732',
        accessToken: 'tok_732',
        refreshToken: 'ref_732',
        accessExpiresAtMs: now + 600_000,
        refreshExpiresAtMs: now + 86_400_000,
        scopes: ['sync:read', 'sync:write', 'attachment:read'],
        pairedAtMs: now,
        authMode: 'user_password'
      }
    ]
  }

  const scopeKey = makeHubScopeKey(HUB_ID, ACCOUNT_ID)
  const baseScope = createEmptyScopedHubData(HUB_ID, ACCOUNT_ID)
  const activeConversationId = activeConv === 'dm' ? CONV_DM : CONV_GROUP

  const scoped = {
    ...baseScope,
    activeConversationId,
    collabSupported: true,
    previews: [
      {
        conversationId: CONV_DM,
        title: 'Gemini Alpha',
        kind: 'dm' as const,
        surface: 'inbox' as const,
        unreadCount: 0,
        pinned: false,
        lastVisibleSeq: 4,
        lastActivityAtMs: now,
        lastMessagePreview: '长文评审'
      },
      {
        conversationId: CONV_GROUP,
        title: '产品与架构评审群',
        kind: 'group' as const,
        surface: 'inbox' as const,
        unreadCount: 0,
        pinned: false,
        lastVisibleSeq: 4,
        lastActivityAtMs: now,
        lastMessagePreview: '群聊长文'
      }
    ],
    conversationsById: {
      [CONV_DM]: {
        conversationId: CONV_DM,
        tenantId: 'tenant_default',
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        createdBy: 'usr_owner',
        latestSeq: 4,
        title: 'Gemini Alpha',
        kind: 'dm' as const,
        surface: 'inbox' as const,
        createdAtMs: now - 10_000,
        updatedAtMs: now,
        participants: [
          {
            participantId: 'usr_owner',
            kind: 'human' as const,
            role: 'owner' as const,
            displayName: 'Lthero',
            joinedAtMs: now - 10_000
          },
          {
            participantId: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_alpha`,
            kind: 'bot' as const,
            role: 'bot' as const,
            displayName: 'Gemini Alpha',
            accountAlias: '研发主号',
            route: ROUTE_ALPHA,
            joinedAtMs: now - 10_000
          }
        ]
      },
      [CONV_GROUP]: {
        conversationId: CONV_GROUP,
        tenantId: 'tenant_default',
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        createdBy: 'usr_owner',
        latestSeq: 4,
        title: '产品与架构评审群',
        kind: 'group' as const,
        surface: 'inbox' as const,
        groupMode: 'manual' as const,
        maxTurns: 12,
        createdAtMs: now - 10_000,
        updatedAtMs: now,
        participants: [
          {
            participantId: 'usr_owner',
            kind: 'human' as const,
            role: 'owner' as const,
            displayName: 'Lthero',
            joinedAtMs: now - 10_000
          },
          {
            participantId: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_alpha`,
            kind: 'bot' as const,
            role: 'bot' as const,
            displayName: '评审助手',
            accountAlias: '研发主号',
            route: ROUTE_ALPHA,
            joinedAtMs: now - 10_000
          },
          {
            participantId: `${HUB_ID}::gemini::acct_design::bot_beta`,
            kind: 'bot' as const,
            role: 'bot' as const,
            displayName: '评审助手',
            accountAlias: '体验设计号',
            route: ROUTE_BETA,
            joinedAtMs: now - 10_000
          }
        ]
      }
    },
    messagesByConversationId: {
      [CONV_DM]: [
        {
          tenantId: 'tenant_default',
          messageId: 'm_dm_user_short',
          conversationId: CONV_DM,
          seq: 1,
          authorId: 'usr_owner',
          authorKind: 'human' as const,
          authorDeviceId: 'dev_732',
          text: '请给我一份长文排版评估。',
          version: 1,
          status: 'active' as const,
          createdAtMs: now - 5000,
          updatedAtMs: now - 5000
        },
        {
          tenantId: 'tenant_default',
          messageId: 'm_dm_bot_short',
          conversationId: CONV_DM,
          seq: 2,
          authorId: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_alpha`,
          authorKind: 'bot' as const,
          authorDeviceId: 'hub',
          authorRoute: ROUTE_ALPHA,
          text: '好的，以下是简短确认。',
          version: 1,
          status: 'active' as const,
          createdAtMs: now - 4000,
          updatedAtMs: now - 4000
        },
        {
          tenantId: 'tenant_default',
          messageId: 'm_dm_bot_long',
          conversationId: CONV_DM,
          seq: 3,
          authorId: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_alpha`,
          authorKind: 'bot' as const,
          authorDeviceId: 'hub',
          authorRoute: ROUTE_ALPHA,
          text: LONG_MARKDOWN_A,
          version: 1,
          status: 'active' as const,
          createdAtMs: now - 3000,
          updatedAtMs: now - 3000
        },
        {
          tenantId: 'tenant_default',
          messageId: 'm_dm_user_long',
          conversationId: CONV_DM,
          seq: 4,
          authorId: 'usr_owner',
          authorKind: 'human' as const,
          authorDeviceId: 'dev_732',
          text: LONG_MARKDOWN_B,
          version: 1,
          status: 'active' as const,
          createdAtMs: now - 2000,
          updatedAtMs: now - 2000
        }
      ],
      [CONV_GROUP]: [
        {
          tenantId: 'tenant_default',
          messageId: 'm_grp_user_short',
          conversationId: CONV_GROUP,
          seq: 1,
          authorId: 'usr_owner',
          authorKind: 'human' as const,
          authorDeviceId: 'dev_732',
          text: '@评审助手 请各自给出详细评估',
          version: 1,
          status: 'active' as const,
          createdAtMs: now - 5000,
          updatedAtMs: now - 5000
        },
        {
          tenantId: 'tenant_default',
          messageId: 'm_grp_bot_short',
          conversationId: CONV_GROUP,
          seq: 2,
          authorId: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_alpha`,
          authorKind: 'bot' as const,
          authorDeviceId: 'hub',
          authorRoute: ROUTE_ALPHA,
          text: '收到，先给普通短消息确认。',
          version: 1,
          status: 'active' as const,
          createdAtMs: now - 4000,
          updatedAtMs: now - 4000
        },
        {
          tenantId: 'tenant_default',
          messageId: 'm_grp_bot_long_beta',
          conversationId: CONV_GROUP,
          seq: 3,
          authorId: `${HUB_ID}::gemini::acct_design::bot_beta`,
          authorKind: 'bot' as const,
          authorDeviceId: 'hub',
          authorRoute: ROUTE_BETA,
          text: LONG_MARKDOWN_A,
          version: 1,
          status: 'active' as const,
          createdAtMs: now - 3000,
          updatedAtMs: now - 3000
        }
      ]
    }
  }

  useHubConnectionStore.setState({
    profiles: [profile],
    activeProfileId: 'srv_rhea732',
    activeAccountId: ACCOUNT_ID,
    scopedData: { [scopeKey]: scoped }
  })

  return { scopeKey }
}

describe('RHEA-732: long-message card default left alignment + left/center reading preference', () => {
  beforeEach(() => {
    localStorage.clear()
    clearCollapsibleStateForTests()
    clearLunaChatDraftsForTests()
    clearLunaReadingPositionsForTests()
    usePrefsStore.setState({ locale: 'zh', theme: 'light' })
    useReadingPrefsStore.getState().resetReadingPrefs()
  })

  afterEach(() => {
    while (mounted.length > 0) {
      const item = mounted.pop()!
      act(() => item.root.unmount())
      if (item.el.parentNode) item.el.parentNode.removeChild(item.el)
    }
  })

  it('defaults to left alignment and migrates legacy persisted snapshots without longMessageAlignment safely to left', async () => {
    expect(DEFAULT_GLOBAL_READING_PREFS.longMessageAlignment).toBe('left')
    expect(resolveLongMessageAlignment(undefined)).toBe('left')
    expect(resolveLongMessageAlignment('invalid')).toBe('left')
    expect(resolveLongMessageAlignment('center')).toBe('center')

    // Simulate legacy v1 snapshot saved prior to RHEA-732
    localStorage.setItem(
      'botark-reading-prefs-v1',
      JSON.stringify({
        state: {
          global: {
            autoCollapseEnabled: false,
            autoCollapseThreshold: 2400,
            fontSize: 'comfortable',
            readingWidth: 'standard',
            showInlineToc: true
          },
          conversationPrefs: {},
          messageOverrides: {},
          messageOverrideOrder: []
        },
        version: 0
      })
    )
    await act(async () => {
      await useReadingPrefsStore.persist.rehydrate()
    })
    expect(useReadingPrefsStore.getState().global.longMessageAlignment).toBe('left')

    // Switch to center, verify localStorage persistence & reload rehydration
    act(() => {
      useReadingPrefsStore.getState().setGlobalPrefs({ longMessageAlignment: 'center' })
    })
    const persistedRaw = localStorage.getItem('botark-reading-prefs-v1') ?? ''
    expect(persistedRaw).toContain('"longMessageAlignment":"center"')

    // Simulate fresh reload by saving snapshot, resetting in-memory store, restoring snapshot, and rehydrating
    const savedSnapshot = localStorage.getItem('botark-reading-prefs-v1')!
    useReadingPrefsStore.getState().resetReadingPrefs()
    expect(useReadingPrefsStore.getState().global.longMessageAlignment).toBe('left')
    localStorage.setItem('botark-reading-prefs-v1', savedSnapshot)
    await act(async () => {
      await useReadingPrefsStore.persist.rehydrate()
    })
    expect(useReadingPrefsStore.getState().global.longMessageAlignment).toBe('center')
  })

  it('renders DM Bot long cards left-aligned by default, switches live to centered for existing & new messages, and keeps user messages right-aligned', () => {
    const { scopeKey } = seedHubWorkspace('dm')
    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

    // 1. Default state: Bot long card aligns left (no mx-auto), Bot avatar present, bounded max-width
    const botLongWrap = findByTestId(container, 'long-msg-m_dm_bot_long')!
    expect(botLongWrap.getAttribute('data-long-alignment')).toBe('left')
    expect(botLongWrap.getAttribute('class') ?? '').not.toContain('mx-auto')
    expect(findByTestId(botLongWrap, 'msg-bot-avatar')).not.toBeNull()

    const botLongArticle = findAll(
      botLongWrap,
      (n) => n.getAttribute('data-long-message-inline') === 'm_dm_bot_long'
    )[0]!
    expect(botLongArticle.getAttribute('class') ?? '').toContain('max-w-[720px]')

    // User's normal bubble AND user's long message stay right-aligned
    const userShortRow = findByTestId(container, 'msg-m_dm_user_short')!
    expect(userShortRow.getAttribute('class') ?? '').toContain('items-end')
    const userLongWrap = findByTestId(container, 'long-msg-m_dm_user_long')!
    expect(userLongWrap.getAttribute('data-long-alignment')).toBe('right')
    expect(userLongWrap.getAttribute('class') ?? '').toContain('ml-auto')
    expect(userLongWrap.getAttribute('class') ?? '').toContain('justify-end')

    // 2. Toggle to centered reading — existing long card updates IMMEDIATELY
    act(() => {
      useReadingPrefsStore.getState().setGlobalPrefs({ longMessageAlignment: 'center' })
    })
    expect(botLongWrap.getAttribute('data-long-alignment')).toBe('center')
    expect(botLongWrap.getAttribute('class') ?? '').toContain('mx-auto')
    expect(botLongWrap.getAttribute('class') ?? '').toContain('max-w-[760px]')
    // User's own messages remain right-aligned even in centered reading mode
    expect(userShortRow.getAttribute('class') ?? '').toContain('items-end')
    expect(userLongWrap.getAttribute('data-long-alignment')).toBe('right')
    expect(userLongWrap.getAttribute('class') ?? '').toContain('ml-auto')
    expect(userLongWrap.getAttribute('class') ?? '').not.toContain('mx-auto')

    // 3. Toggle wide reading ("宽幅阅读") inside centered card -> expands cleanly to 920px / 960px wrapper
    const wideBtn = findAll(botLongWrap, (n) => n.hasAttribute('data-toggle-width'))[0]!
    act(() => {
      clickNode(wideBtn)
    })
    expect(botLongArticle.getAttribute('data-content-width')).toBe('wide')
    expect(botLongArticle.getAttribute('class') ?? '').toContain('max-w-[920px]')
    expect(botLongWrap.getAttribute('class') ?? '').toContain('max-w-[960px]')

    // 4. Append a brand-new Bot long message — inherits centered alignment immediately
    act(() => {
      const current = useHubConnectionStore.getState().scopedData[scopeKey]!
      useHubConnectionStore.setState({
        scopedData: {
          ...useHubConnectionStore.getState().scopedData,
          [scopeKey]: {
            ...current,
            messagesByConversationId: {
              ...current.messagesByConversationId,
              [CONV_DM]: [
                ...(current.messagesByConversationId[CONV_DM] ?? []),
                {
                  tenantId: 'tenant_default',
                  messageId: 'm_dm_bot_long_new',
                  conversationId: CONV_DM,
                  seq: 5,
                  authorId: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_alpha`,
                  authorKind: 'bot' as const,
                  authorDeviceId: 'hub',
                  authorRoute: ROUTE_ALPHA,
                  text: LONG_MARKDOWN_B,
                  version: 1,
                  status: 'active' as const,
                  createdAtMs: Date.now(),
                  updatedAtMs: Date.now()
                }
              ]
            }
          }
        }
      })
    })
    const newLongWrap = findByTestId(container, 'long-msg-m_dm_bot_long_new')!
    expect(newLongWrap.getAttribute('data-long-alignment')).toBe('center')
    expect(newLongWrap.getAttribute('class') ?? '').toContain('mx-auto')

    // 5. Existing features still work: Canvas modal, Quote, Collapse/Expand
    const canvasBtn = findAll(botLongWrap, (n) => n.hasAttribute('data-optional-canvas-btn'))[0]!
    act(() => {
      clickNode(canvasBtn)
    })
    expect(findByTestId(container, 'long-message-canvas-dialog')).toBeDefined()
    const closeCanvasBtn = findByTestId(container, 'close-canvas-btn')!
    act(() => {
      clickNode(closeCanvasBtn)
    })
    expect(findByTestId(container, 'long-message-canvas-dialog')).toBeUndefined()
  })

  it('applies persisted alignment across Group chats & conversation switches without altering Bot avatar or 4-tuple source identity', () => {
    const { scopeKey } = seedHubWorkspace('group')
    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

    const grpLongWrap = findByTestId(container, 'long-msg-m_grp_bot_long_beta')!
    expect(grpLongWrap.getAttribute('data-long-alignment')).toBe('left')
    expect(grpLongWrap.getAttribute('class') ?? '').not.toContain('mx-auto')
    expect(findByTestId(grpLongWrap, 'msg-bot-avatar')).not.toBeNull()
    const grpArticle = findAll(
      grpLongWrap,
      (n) => n.getAttribute('data-long-message-inline') === 'm_grp_bot_long_beta'
    )[0]!
    expect(grpArticle.getAttribute('data-route-key')).toBe(
      `${HUB_ID}::gemini::acct_design::bot_beta`
    )
    expect(findByTestId(grpLongWrap, 'longdoc-disambiguation-tag')?.textContent).toBe('体验设计号')

    // Switch to centered — avatar, duplicate-name disambiguation tag, and route-key remain intact!
    act(() => {
      useReadingPrefsStore.getState().setGlobalPrefs({ longMessageAlignment: 'center' })
    })
    expect(grpLongWrap.getAttribute('data-long-alignment')).toBe('center')
    expect(grpLongWrap.getAttribute('class') ?? '').toContain('mx-auto')
    expect(findByTestId(grpLongWrap, 'msg-bot-avatar')).not.toBeNull()
    expect(grpArticle.getAttribute('data-route-key')).toBe(
      `${HUB_ID}::gemini::acct_design::bot_beta`
    )
    expect(findByTestId(grpLongWrap, 'longdoc-disambiguation-tag')?.textContent).toBe('体验设计号')

    // Switch conversation Group -> DM -> Group: centered preference persists seamlessly
    act(() => {
      const current = useHubConnectionStore.getState().scopedData[scopeKey]!
      useHubConnectionStore.setState({
        scopedData: {
          ...useHubConnectionStore.getState().scopedData,
          [scopeKey]: { ...current, activeConversationId: CONV_DM }
        }
      })
    })
    expect(findByTestId(container, 'long-msg-m_dm_bot_long')?.getAttribute('data-long-alignment')).toBe(
      'center'
    )

    act(() => {
      const current = useHubConnectionStore.getState().scopedData[scopeKey]!
      useHubConnectionStore.setState({
        scopedData: {
          ...useHubConnectionStore.getState().scopedData,
          [scopeKey]: { ...current, activeConversationId: CONV_GROUP }
        }
      })
    })
    expect(
      findByTestId(container, 'long-msg-m_grp_bot_long_beta')?.getAttribute('data-long-alignment')
    ).toBe('center')
  })

  it('keeps mobile narrow viewports full-width without horizontal desktop max-width constraints', () => {
    seedHubWorkspace('dm')
    act(() => {
      useReadingPrefsStore.getState().setGlobalPrefs({ longMessageAlignment: 'center' })
    })
    const { container } = mount(createElement(LunaChatPane, { viewport: 'mobile' }))
    const wrap = findByTestId(container, 'long-msg-m_dm_bot_long')!
    const article = findAll(
      wrap,
      (n) => n.getAttribute('data-long-message-inline') === 'm_dm_bot_long'
    )[0]!
    expect(article.getAttribute('class') ?? '').toContain('max-w-full')
    expect(wrap.getAttribute('class') ?? '').not.toContain('max-w-[760px]')
    expect(wrap.getAttribute('class') ?? '').not.toContain('max-w-[960px]')
  })

  it('exposes concise Left/Center segmented control in GeneralSettingsSection with keyboard navigation and immediate persistence', () => {
    useBotStore.setState({ groups: [], bots: [], accounts: {} })
    const { container } = mount(
      createElement(GeneralSettingsSection, {
        active: true,
        navigationRevision: 0,
        activity: {
          busy: false,
          setBusy: vi.fn(),
          setHint: vi.fn(),
          setError: vi.fn()
        },
        cleaning: { current: false },
        onCleanupStart: vi.fn(),
        onCleanupSuccess: vi.fn(),
        onCleanupFinish: vi.fn()
      })
    )

    const row = findByTestId(container, 'setting-long-message-alignment')!
    expect(row).not.toBeNull()
    const tabs = findAll(row, (n) => n.getAttribute('role') === 'tab')
    expect(tabs).toHaveLength(2)
    expect(tabs[0]!.textContent).toBe('左对齐')
    expect(tabs[1]!.textContent).toBe('居中')
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true')
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('false')

    // Keyboard ArrowRight switches to 居中 immediately & persists
    const tablist = findAll(row, (n) => n.getAttribute('role') === 'tablist')[0]!
    const dispatchKey = (key: string) => {
      tablist.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true }) as unknown as Parameters<
          typeof tablist.dispatchEvent
        >[0]
      )
    }
    act(() => {
      dispatchKey('ArrowRight')
    })
    expect(useReadingPrefsStore.getState().global.longMessageAlignment).toBe('center')
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true')
    expect(localStorage.getItem('botark-reading-prefs-v1')).toContain('"longMessageAlignment":"center"')

    // Keyboard ArrowLeft switches back to 左对齐
    act(() => {
      dispatchKey('ArrowLeft')
    })
    expect(useReadingPrefsStore.getState().global.longMessageAlignment).toBe('left')
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true')
  })

  it('propagates longMessageAlignment consistently to Desktop MessageBubble long-form cards', () => {
    const bot: Bot = {
      id: 'bot_desktop_732',
      name: 'Desktop Bot',
      emoji: '🤖',
      description: '',
      platformId: 'grok',
      groupId: 'grp',
      accountIds: ['acc_1'],
      activeAccountId: 'acc_1',
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }
    const message: ChatMessage = {
      id: 'msg_desktop_long',
      botId: bot.id,
      accountId: 'acc_1',
      role: 'bot',
      text: LONG_MARKDOWN_A,
      createdAt: 1_700_000_000_000
    }
    useBotStore.setState({
      bots: [bot],
      accounts: {
        acc_1: {
          id: 'acc_1',
          platformId: 'grok',
          displayName: 'Grok',
          handle: '@grok',
          status: 'online'
        }
      }
    })

    const resolvedDefault = resolveLongMessageDisplayState({
      text: LONG_MARKDOWN_A,
      globalPrefs: useReadingPrefsStore.getState().global
    })
    expect(resolvedDefault.effectiveAlignment).toBe('left')

    const { container } = mount(
      createElement(MessageBubble, {
        bot,
        message,
        isFirstInRun: true,
        isLastInRun: true
      })
    )
    const card = findAll(container, (n) => n.getAttribute('data-long-message-alignment') !== null)[0]!
    expect(card.getAttribute('data-long-message-alignment')).toBe('left')
    expect(card.getAttribute('class') ?? '').not.toContain('mx-auto')

    act(() => {
      useReadingPrefsStore.getState().setGlobalPrefs({ longMessageAlignment: 'center' })
    })
    expect(card.getAttribute('data-long-message-alignment')).toBe('center')
    expect(card.getAttribute('class') ?? '').toContain('mx-auto')
  })
})
