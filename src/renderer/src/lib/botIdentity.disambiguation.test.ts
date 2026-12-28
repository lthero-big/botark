import { testDoc, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))
import { resolveBotIdentity } from '@/lib/botIdentity'
import { AccountSwitcher } from '@/components/chat/AccountSwitcher'
import { ChatHeader } from '@/components/chat/ChatHeader'
import { MessageBubble } from '@/components/chat/MessageBubble'
import { BotConnectionsSection } from '@/components/settings/BotConnectionsSection'
import { BotListItem } from '@/components/sidebar/BotListItem'
import { notifyBotReply } from '@/services/desktopNotifications'
import { useAccountIdentityStore } from '@/store/accountIdentityStore'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'

const GROK_WORK_ACCOUNT: BotAccount = {
  id: 'acc_grok_work',
  platformId: 'grok',
  displayName: 'Work Grok',
  handle: 'work-team@example.com',
  status: 'online'
}

const GROK_PERSONAL_ACCOUNT: BotAccount = {
  id: 'acc_grok_personal',
  platformId: 'grok',
  displayName: 'Personal Grok',
  handle: 'personal@example.com',
  status: 'online'
}

const DUPLICATE_BOT_A: Bot = {
  id: 'bot_news_work',
  name: '每日新闻推荐',
  emoji: '📰',
  description: 'Work daily news',
  platformId: 'grok',
  groupId: 'grp_default',
  accountIds: ['acc_grok_work'],
  activeAccountId: 'acc_grok_work',
  selectedAgentId: 'agent_news_work',
  memory: [{ id: 'mem_w', text: 'Work private note', createdAt: 1 }],
  notes: 'Work only',
  createdAt: 1,
  unread: 0
}

const DUPLICATE_BOT_B: Bot = {
  id: 'bot_news_personal',
  name: '每日新闻推荐',
  emoji: '📰',
  description: 'Personal daily news',
  platformId: 'grok',
  groupId: 'grp_default',
  accountIds: ['acc_grok_personal'],
  activeAccountId: 'acc_grok_personal',
  selectedAgentId: 'agent_news_personal',
  memory: [{ id: 'mem_p', text: 'Personal private note', createdAt: 2 }],
  notes: 'Personal only',
  createdAt: 2,
  unread: 0
}

let activeRoots: Array<{ root: Root; container: ReturnType<typeof testDoc.createElement> }> = []

function mount(element: ReactElement) {
  const container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  act(() => {
    root.render(element)
  })
  activeRoots.push({ root, container })
  return container
}

describe('AC-8A multi-account duplicate-name 4-tuple disambiguation across desktop surfaces', () => {
  const originalLocale = usePrefsStore.getState().locale

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'zh' })
    useAccountIdentityStore.getState().resetAccountIdentities()
    useAccountIdentityStore.getState().updateAccountIdentity('acc_grok_work', {
      alias: '研发主号',
      hubId: 'hub-prod',
      hubLabel: '生产 Hub',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-rnd'
    })
    useAccountIdentityStore.getState().updateAccountIdentity('acc_grok_personal', {
      alias: '个人实验号',
      hubId: 'hub-home',
      hubLabel: '家用 Hub',
      collaborationMode: 'isolated_account'
    })
    useBotStore.setState({
      bots: [DUPLICATE_BOT_A, DUPLICATE_BOT_B],
      accounts: {
        [GROK_WORK_ACCOUNT.id]: GROK_WORK_ACCOUNT,
        [GROK_PERSONAL_ACCOUNT.id]: GROK_PERSONAL_ACCOUNT
      },
      groups: [{ id: 'grp_default', name: 'Workspace' }],
      selectedBotId: DUPLICATE_BOT_A.id,
      messages: {
        [DUPLICATE_BOT_A.id]: [],
        [DUPLICATE_BOT_B.id]: []
      }
    })
  })

  afterEach(() => {
    for (const entry of activeRoots) {
      act(() => {
        entry.root.unmount()
      })
      entry.container.parentNode?.removeChild(entry.container)
    }
    activeRoots = []
    vi.restoreAllMocks()
    usePrefsStore.setState({ locale: originalLocale })
    useAccountIdentityStore.getState().resetAccountIdentities()
  })

  it('produces distinct canonical 4-tuple route keys and never merges duplicate-name bots', () => {
    const { bots, accounts } = useBotStore.getState()
    const entries = useAccountIdentityStore.getState().entries
    const idA = resolveBotIdentity(DUPLICATE_BOT_A, bots, accounts, entries)
    const idB = resolveBotIdentity(DUPLICATE_BOT_B, bots, accounts, entries)

    expect(idA.routeKey).toBe('hub-prod::grok::acc_grok_work::bot_news_work')
    expect(idB.routeKey).toBe('hub-home::grok::acc_grok_personal::bot_news_personal')
    expect(idA.routeKey).not.toBe(idB.routeKey)
    expect(idA.isDuplicateName).toBe(true)
    expect(idB.isDuplicateName).toBe(true)
    expect(idA.disambiguationBadge).toBe('研发主号 · 生产 Hub')
    expect(idB.disambiguationBadge).toBe('个人实验号 · 家用 Hub')
    expect(idA.collaborationMode).toBe('shared_workspace')
    expect(idB.collaborationMode).toBe('isolated_account')
    // Private memories remain strictly isolated per bot/account
    expect(DUPLICATE_BOT_A.memory).not.toEqual(DUPLICATE_BOT_B.memory)
  })

  it('renders 4-tuple disambiguation badges in ChatHeader, MessageBubble, Sidebar BotListItem, and AccountSwitcher', () => {
    const headerA = mount(createElement(ChatHeader, { bot: DUPLICATE_BOT_A, showTranscriptSearch: true }))
    const headerB = mount(createElement(ChatHeader, { bot: DUPLICATE_BOT_B, showTranscriptSearch: true }))

    const capsuleA = findAll(headerA, (n) => n.getAttribute('data-capsule') !== null)[0]
    const capsuleB = findAll(headerB, (n) => n.getAttribute('data-capsule') !== null)[0]
    expect(capsuleA?.getAttribute('data-route-key')).toBe('hub-prod::grok::acc_grok_work::bot_news_work')
    expect(headerA.textContent).toContain('研发主号 · 生产 Hub')
    expect(headerA.textContent).toContain('共享协作空间')
    expect(capsuleB?.getAttribute('data-route-key')).toBe('hub-home::grok::acc_grok_personal::bot_news_personal')
    expect(headerB.textContent).toContain('个人实验号 · 家用 Hub')
    expect(headerB.textContent).toContain('隔离账号')

    const msgA: ChatMessage = {
      id: 'm_a',
      botId: DUPLICATE_BOT_A.id,
      accountId: GROK_WORK_ACCOUNT.id,
      role: 'bot',
      text: '研发号今日简报已就绪。',
      createdAt: 1_700_000_000_000
    }
    const bubbleA = mount(
      createElement(MessageBubble, {
        bot: DUPLICATE_BOT_A,
        message: msgA,
        isFirstInRun: true,
        isLastInRun: true
      })
    )
    const senderBadge = findByTestId(bubbleA, 'message-sender-identity')
    expect(senderBadge?.getAttribute('data-route-key')).toBe('hub-prod::grok::acc_grok_work::bot_news_work')
    expect(senderBadge?.textContent).toContain('研发主号')
    expect(senderBadge?.textContent).toContain('生产 Hub')

    const sidebarA = mount(
      createElement(BotListItem, {
        bot: DUPLICATE_BOT_A,
        status: 'online',
        last: msgA,
        typing: false,
        selected: true,
        onSelect: () => {}
      })
    )
    const sidebarB = mount(
      createElement(BotListItem, {
        bot: DUPLICATE_BOT_B,
        status: 'online',
        last: undefined,
        typing: false,
        selected: false,
        onSelect: () => {}
      })
    )
    const disambigA = findByTestId(sidebarA, 'sidebar-disambiguate-bot_news_work')
    const disambigB = findByTestId(sidebarB, 'sidebar-disambiguate-bot_news_personal')
    expect(disambigA?.textContent).toContain('研发主号 · 生产 Hub')
    expect(disambigB?.textContent).toContain('个人实验号 · 家用 Hub')
    // RHEA-770 unslop-ui #6: duplicate aliases render as muted plain text (zero warning yellow pill)
    expect(disambigA?.getAttribute('class') ?? '').not.toContain('bg-status-attention')
    expect(disambigA?.getAttribute('class') ?? '').toContain('text-ink-muted')
    // Healthy cloud bot in sidebar carries ZERO colored exec badge
    const cloudBot: Bot = { ...DUPLICATE_BOT_A, id: 'bot_cloud_healthy', name: 'Gemini API', platformId: 'gemini' }
    const sidebarCloud = mount(
      createElement(BotListItem, {
        bot: cloudBot,
        status: 'online',
        last: undefined,
        typing: false,
        selected: false,
        onSelect: () => {}
      })
    )
    expect(Boolean(findByTestId(sidebarCloud, 'sidebar-exec-badge-bot_cloud_healthy'))).toBe(false)

    const multiAccountBot: Bot = {
      ...DUPLICATE_BOT_A,
      accountIds: [GROK_WORK_ACCOUNT.id, GROK_PERSONAL_ACCOUNT.id]
    }
    const switcher = mount(
      createElement(AccountSwitcher, {
        bot: multiAccountBot,
        accounts: [GROK_WORK_ACCOUNT, GROK_PERSONAL_ACCOUNT],
        onSelect: () => {},
        onManage: () => {}
      })
    )
    const trigger = findByTestId(switcher, 'account-switcher-trigger')
    expect(trigger?.getAttribute('data-route-key')).toBe('hub-prod::grok::acc_grok_work::bot_news_work')
    expect(trigger?.textContent).toContain('研发主号')
    expect(trigger?.textContent).toContain('生产 Hub')
  })

  it('renders duplicate-name badges and alias/isolation controls in BotConnectionsSection settings', () => {
    const accountsByPlatform = new Map([['grok' as const, [GROK_WORK_ACCOUNT, GROK_PERSONAL_ACCOUNT]]])
    const botsByAccountId = new Map([
      [GROK_WORK_ACCOUNT.id, [DUPLICATE_BOT_A]],
      [GROK_PERSONAL_ACCOUNT.id, [DUPLICATE_BOT_B]]
    ])
    const container = mount(
      createElement(BotConnectionsSection, {
        active: true,
        tab: 'bot-connections',
        accountsByPlatform,
        botsByAccountId,
        activity: { busy: false, setBusy: () => {}, setHint: () => {}, setError: () => {} },
        credentialRevision: 0,
        proxyPool: {
          pool: [],
          accountProxies: {},
          refresh: async () => {},
          assignMuseProxies: async () => undefined
        },
        dot: { dotMetaMap: {}, refresh: async () => {} },
        onSelectTab: () => {}
      })
    )
    expect(findByTestId(container, 'settings-bot-disambiguate-bot_news_work')?.textContent).toContain('同名账号 · 研发主号 · 生产 Hub')
    expect(findByTestId(container, 'settings-bot-disambiguate-bot_news_personal')?.textContent).toContain('同名账号 · 个人实验号 · 家用 Hub')
    expect(findAll(container, (n) => n.getAttribute('data-settings-section') === 'account-identity-isolation')).toHaveLength(1)
    expect(container.textContent).toContain('共享协作空间')
    expect(container.textContent).toContain('隔离账号')
  })

  it('disambiguates desktop notification titles for duplicate-name bots while keeping unique bots plain', () => {
    const requests: unknown[] = []
    const prevElectron = (globalThis.window as unknown as Record<string, unknown>).electron
    ;(globalThis.window as unknown as Record<string, unknown>).electron = {
      notifications: {
        request: vi.fn(async (req: unknown) => {
          requests.push(req)
          return {
            state: { enabled: true, supported: true, categories: { approvals: true, replies: true, rooms: true } },
            sendResult: { shown: true }
          }
        })
      }
    }
    const prevVisibility = (globalThis.document as unknown as Record<string, unknown>).visibilityState
    const prevHasFocus = (globalThis.document as unknown as Record<string, unknown>).hasFocus
    ;(globalThis.document as unknown as Record<string, unknown>).visibilityState = 'hidden'
    ;(globalThis.document as unknown as Record<string, unknown>).hasFocus = () => false

    try {
      notifyBotReply(DUPLICATE_BOT_A, {
        id: 'msg_notify_a',
        accountId: GROK_WORK_ACCOUNT.id,
        text: '今日 AI 晨报已送达'
      })
      notifyBotReply(DUPLICATE_BOT_B, {
        id: 'msg_notify_b',
        accountId: GROK_PERSONAL_ACCOUNT.id,
        text: '个人频道晚报已送达'
      })

      expect(requests).toHaveLength(2)
      const first = requests[0] as { payload: { title: string } }
      const second = requests[1] as { payload: { title: string } }
      expect(first.payload.title).toContain('每日新闻推荐 (研发主号 · 生产 Hub)')
      expect(second.payload.title).toContain('每日新闻推荐 (个人实验号 · 家用 Hub)')
    } finally {
      ;(globalThis.window as unknown as Record<string, unknown>).electron = prevElectron
      ;(globalThis.document as unknown as Record<string, unknown>).visibilityState = prevVisibility
      ;(globalThis.document as unknown as Record<string, unknown>).hasFocus = prevHasFocus
    }
  })
})
