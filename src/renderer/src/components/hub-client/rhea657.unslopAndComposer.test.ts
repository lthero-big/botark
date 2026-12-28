import { testDoc, clickNode, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'

function setTextareaValue(node: unknown, value: string) {
  const el = node as Record<string, unknown> & { value: string; dispatchEvent: (e: Event) => boolean }
  el.value = value
  const reactPropsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
  const reactProps = reactPropsKey ? (el[reactPropsKey] as { onChange?: (e: { target: typeof el }) => void }) : undefined
  if (reactProps?.onChange) {
    reactProps.onChange({ target: el })
  } else {
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }
}
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLunaChatDraftsForTests, LunaChatPane } from '@/components/hub-client/LunaChatPane'
import { LunaGovernanceInspector } from '@/components/hub-client/LunaGovernanceInspector'
import { ServerConnectionPanel } from '@/components/hub-client/ServerConnectionPanel'
import {
  BotList,
  clearHubConversationPrefsForTests,
  deleteHubConversationAction,
  getEffectiveHubConversationTitle,
  isHubConversationDeleted,
  renameHubConversationAction
} from '@/components/sidebar/BotList'
import { useBotStore } from '@/store/botStore'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore
} from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { useRooms } from '@/rooms/roomStore'
import type { Bot, BotAccount } from '@/types'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

let roots: Array<{ root: Root; container: ReturnType<typeof testDoc.createElement> }> = []

function mount(el: ReturnType<typeof createElement>) {
  const container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  act(() => {
    root.render(el)
  })
  roots.push({ root, container })
  return { root, container }
}

function seedConnectedParallelHub() {
  const now = Date.now()
  const hubId = 'hub-test-657'
  const accountId = 'acc_work'
  const scopeKey = makeHubScopeKey(hubId, accountId)
  const convDm = 'conv_dm_codex'
  const convGroup = 'conv_group_board'

  const codexRoute = { hubId, providerId: 'dot' as const, accountId, botId: 'bot-codex' }
  const geminiRoute = { hubId, providerId: 'gemini' as const, accountId, botId: 'bot-gemini' }
  const museRoute = { hubId, providerId: 'meta-muse' as const, accountId: 'acc_design', botId: 'bot-muse' }

  const scoped = {
    ...createEmptyScopedHubData(hubId, accountId),
    activeConversationId: convDm,
    previews: [
      {
        conversationId: convDm,
        kind: 'dm' as const,
        title: 'Codex 主对话助手',
        lastMessagePreview: '已汇总反馈',
        lastActivityAtMs: now,
        lastVisibleSeq: 2,
        unreadCount: 1,
        pinned: false
      },
      {
        conversationId: convGroup,
        kind: 'group' as const,
        title: '架构评审群',
        lastMessagePreview: '讨论方案',
        lastActivityAtMs: now - 10_000,
        lastVisibleSeq: 3,
        unreadCount: 2,
        pinned: false
      }
    ],
    conversationsById: {
      [convDm]: {
        tenantId: 't-1',
        accountId,
        conversationId: convDm,
        kind: 'dm' as const,
        title: 'Codex 主对话助手',
        createdBy: 'u-1',
        createdAtMs: now - 60_000,
        updatedAtMs: now,
        latestSeq: 2,
        participants: [
          { participantId: 'u-1', kind: 'human' as const, role: 'owner', displayName: 'Lthero', joinedAtMs: now - 60_000 },
          {
            participantId: 'bot-codex',
            kind: 'bot' as const,
            role: 'bot',
            displayName: 'Codex 主对话助手',
            platformId: 'dot',
            accountId,
            accountAlias: '工作账号',
            route: codexRoute,
            joinedAtMs: now - 60_000
          }
        ]
      },
      [convGroup]: {
        tenantId: 't-1',
        accountId,
        conversationId: convGroup,
        kind: 'group' as const,
        title: '架构评审群',
        createdBy: 'u-1',
        createdAtMs: now - 60_000,
        updatedAtMs: now,
        latestSeq: 3,
        participants: [
          { participantId: 'u-1', kind: 'human' as const, role: 'owner', displayName: 'Lthero', joinedAtMs: now - 60_000 },
          {
            participantId: 'bot-gemini',
            kind: 'bot' as const,
            role: 'bot',
            displayName: 'Gemini',
            platformId: 'gemini',
            accountId,
            accountAlias: '工作账号',
            route: geminiRoute,
            joinedAtMs: now - 60_000
          }
        ]
      }
    },
    messagesByConversationId: {
      [convDm]: [
        {
          tenantId: 't-1',
          messageId: 'm-user-1',
          conversationId: convDm,
          seq: 1,
          authorId: 'u-1',
          authorKind: 'human' as const,
          authorDeviceId: 'dev-1',
          text: '请帮我分别咨询 Gemini 和 Muse',
          version: 1,
          status: 'active' as const,
          createdAtMs: now - 40_000,
          updatedAtMs: now - 40_000
        },
        {
          tenantId: 't-1',
          messageId: 'm-bot-2',
          conversationId: convDm,
          seq: 2,
          authorId: 'bot-codex',
          authorKind: 'bot' as const,
          authorDeviceId: 'hub-bot',
          text: '已并发咨询 Gemini 和 Muse，结果会直接汇总到这里。',
          version: 1,
          status: 'active' as const,
          createdAtMs: now - 20_000,
          updatedAtMs: now - 20_000
        }
      ],
      [convGroup]: []
    },
    bots: [
      {
        route: codexRoute,
        routeKey: `${hubId}::dot::${accountId}::bot-codex`,
        tenantId: 't-1',
        providerId: 'dot' as const,
        displayName: 'Codex 主对话助手',
        accountAlias: '工作账号',
        locality: 'cloud_bot' as const,
        onlineStatus: 'online' as const,
        capabilities: ['coding' as const],
        acceptsDelegation: true,
        enabled: true,
        disambiguationLabel: 'Codex (工作账号)',
        collaborationMode: 'shared_workspace' as const,
        workspaceId: 'ws-1'
      },
      {
        route: geminiRoute,
        routeKey: `${hubId}::gemini::${accountId}::bot-gemini`,
        tenantId: 't-1',
        providerId: 'gemini' as const,
        displayName: 'Gemini',
        accountAlias: '工作账号',
        locality: 'cloud_bot' as const,
        onlineStatus: 'online' as const,
        capabilities: ['analysis' as const],
        acceptsDelegation: true,
        enabled: true,
        disambiguationLabel: 'Gemini (工作账号)',
        collaborationMode: 'shared_workspace' as const,
        workspaceId: 'ws-1'
      },
      {
        route: museRoute,
        routeKey: `${hubId}::meta-muse::acc_design::bot-muse`,
        tenantId: 't-1',
        providerId: 'meta-muse' as const,
        displayName: 'Muse',
        accountAlias: '设计账号',
        locality: 'cloud_bot' as const,
        onlineStatus: 'online' as const,
        capabilities: ['design' as const],
        acceptsDelegation: true,
        enabled: true,
        disambiguationLabel: 'Muse (设计账号)',
        collaborationMode: 'shared_workspace' as const,
        workspaceId: 'ws-1'
      }
    ],
    delegations: [
      {
        delegationId: 'del-1',
        hubId,
        sourceConversationId: convDm,
        delegationConversationId: convGroup,
        callerAccountId: accountId,
        callerActorId: 'u-1',
        targetRoute: geminiRoute,
        targetRouteKey: `${hubId}::gemini::${accountId}::bot-gemini`,
        targetDisplayName: 'Gemini',
        targetAccountAlias: '工作账号',
        targetProviderId: 'gemini' as const,
        locality: 'cloud_bot' as const,
        instruction: '评估聊天减法方案',
        status: 'completed' as const,
        replyText: '移除顶端大卡片，改消息内一行状态。',
        createdAtMs: now - 35_000,
        updatedAtMs: now - 15_000
      },
      {
        delegationId: 'del-2',
        hubId,
        sourceConversationId: convDm,
        delegationConversationId: convGroup,
        callerAccountId: accountId,
        callerActorId: 'u-1',
        targetRoute: museRoute,
        targetRouteKey: `${hubId}::meta-muse::acc_design::bot-muse`,
        targetDisplayName: 'Muse',
        targetAccountAlias: '设计账号',
        targetProviderId: 'meta-muse' as const,
        locality: 'cloud_bot' as const,
        instruction: '走查移动小屏留白',
        status: 'queued' as const,
        createdAtMs: now - 30_000,
        updatedAtMs: now - 30_000
      }
    ],
    policy: {
      hubId,
      tenantId: 't-1',
      accountId,
      accountAlias: '工作账号',
      providerId: 'dot' as const,
      ownerId: 'u-1',
      collaborationMode: 'shared_workspace' as const,
      workspaceMode: 'shared_workspace' as const,
      workspaceId: 'ws-1',
      revision: 'rev-1',
      denied: [],
      updatedAtMs: now
    },
    authDevices: [
      {
        deviceId: 'dev-1',
        tenantId: 't-1',
        accountId,
        ownerId: 'u-1',
        deviceName: 'Chrome Web',
        deviceKeyFingerprint: 'fp-1',
        platform: 'web',
        status: 'active' as const,
        isCurrent: true,
        scopes: ['sync:read'],
        createdAtMs: now - 10_000,
        lastSeenAtMs: now,
        activeSessionCount: 1,
        clientVersion: '0.27.0',
        sessionId: 'sess-1',
        accessExpiresAtMs: now + 600_000,
        refreshExpiresAtMs: now + 3_600_000
      },
      {
        deviceId: 'dev-2',
        tenantId: 't-1',
        accountId,
        ownerId: 'u-1',
        deviceName: 'iPhone',
        deviceKeyFingerprint: 'fp-2',
        platform: 'ios',
        status: 'active' as const,
        isCurrent: false,
        scopes: ['sync:read'],
        createdAtMs: now - 20_000,
        lastSeenAtMs: now - 5_000,
        activeSessionCount: 1,
        clientVersion: '0.27.0',
        sessionId: 'sess-2',
        accessExpiresAtMs: now + 600_000,
        refreshExpiresAtMs: now + 3_600_000
      }
    ]
  }

  const sendMessage = vi.fn().mockResolvedValue({ ok: true })

  useHubConnectionStore.setState({
    profiles: [
      {
        id: 'prof-1',
        displayName: 'Lab Hub',
        endpointUrl: 'https://hub.example.invalid',
        wsUrl: 'wss://hub.example.invalid/ws',
        hubId,
        hubVersion: '0.27.0',
        protocolVersion: '1',
        minClientVersion: '0.27.0',
        compatibility: null,
        latencyMs: 14,
        serverTimeMs: now,
        clockOffsetMs: 0,
        tlsEnabled: true,
        userAuthEnabled: true,
        connectionState: 'connected',
        lastError: null,
        lastProbedAtMs: now,
        accounts: [
          {
            accountId,
            tenantId: 't-1',
            ownerId: 'u-1',
            deviceId: 'dev-1',
            deviceName: 'Chrome Web',
            deviceKeyFingerprint: 'fp-1',
            sessionId: 'sess-1',
            accessToken: 'tok',
            refreshToken: 'ref',
            accessExpiresAtMs: now + 600_000,
            refreshExpiresAtMs: now + 3_600_000,
            scopes: ['sync:read', 'sync:write'],
            pairedAtMs: now
          }
        ]
      }
    ],
    activeProfileId: 'prof-1',
    activeAccountId: accountId,
    scopedData: { [scopeKey]: scoped },
    wsStatus: 'connected',
    sendMessage
  })

  return { hubId, accountId, scopeKey, convDm, convGroup, sendMessage }
}

describe('RHEA-657 unslop-ui, main chat maximization, multiline composer, and sidebar filter', () => {
  beforeEach(() => {
    clearLunaChatDraftsForTests()
    clearHubConversationPrefsForTests()
    useUnifiedSurfaceStore.setState({
      activeSurface: 'hub-conversation',
      sidebarQuery: '',
      hubOpsDrawer: null,
      newHubConversationOpen: false,
      contextInspectorOpen: false
    })
  })

  afterEach(() => {
    for (const entry of roots) {
      act(() => {
        entry.root.unmount()
      })
      entry.container.parentNode?.removeChild(entry.container)
    }
    roots = []
    clearLunaChatDraftsForTests()
    clearHubConversationPrefsForTests()
  })

  it('centers Bot header capsule with single honest status, shows 1-line expandable autonomous DM summary, and removes manual delegation bar', () => {
    seedConnectedParallelHub()
    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

    // Centered Bot capsule with single honest status (zero duplicate status badges in header)
    const capsule = findByTestId(container, 'luna-header-capsule')
    expect(capsule).toBeDefined()
    expect(capsule!.getAttribute('data-header-centered')).toBe('true')
    const headerEl = findByTestId(container, 'luna-chat-header')!
    const statusBadgesInHeader = findAll(headerEl, (n) => Boolean(n.getAttribute('data-availability-state')))
    expect(statusBadgesInHeader).toHaveLength(1)

    // No top delegation card dump & no manual delegation trigger/form
    expect(findByTestId(container, 'chat-delegation-traces')).toBeUndefined()
    expect(findByTestId(container, 'toggle-friend-picker-btn')).toBeUndefined()
    expect(findByTestId(container, 'friend-network-picker')).toBeUndefined()
    expect(findByTestId(container, 'controlled-delegation-form')).toBeUndefined()
    expect(container.textContent).not.toContain('手动协作')
    expect(container.textContent).not.toContain('异步委派')
    expect(container.textContent).not.toContain('调用链深度')

    // Single-line inline autonomous DM summary inside timeline (B6: ONLY active delegations, never drags completed delegations back)
    const inlineStatus = findByTestId(container, 'inline-collab-status')
    expect(inlineStatus).toBeDefined()
    expect(inlineStatus!.textContent).toContain('正在私信 Muse…')
    expect(inlineStatus!.textContent).not.toContain('已私信 Gemini → 已回传摘要')
    expect(findByTestId(container, 'inline-collab-details')).toBeUndefined()

    // Clicking expands concise details inline without manual follow-up/ticket links
    const toggle = findByTestId(container, 'inline-collab-toggle')!
    act(() => {
      clickNode(toggle)
    })
    const details = findByTestId(container, 'inline-collab-details')
    expect(details).toBeDefined()
    expect(details!.textContent).toContain('Muse')
    expect(details!.textContent).not.toContain('在右侧栏查看完整轨迹')
    expect(details!.textContent).not.toContain('追问')

    // Calm neutral user bubble (not pure black bg-bubble-user)
    const userBubble = findByTestId(container, 'msg-bubble-user')
    expect(userBubble).toBeDefined()
    const bubbleClass = userBubble!.getAttribute('class') ?? ''
    expect(bubbleClass).not.toContain('bg-bubble-user')
    expect(bubbleClass).toContain('text-ink')
  })

  it('supports multiline input, IME composition safety, expand/collapse preserving draft, and cross-conversation draft retention', () => {
    const { scopeKey, convDm, convGroup, sendMessage } = seedConnectedParallelHub()
    const { root, container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

    const input = findByTestId(container, 'chat-composer-input')! as unknown as {
      value: string
      selectionStart: number
      selectionEnd: number
      dispatchEvent: (e: Event) => boolean
      focus: () => void
      setSelectionRange: (s: number, e: number) => void
    }

    // Type multiline / pasted draft
    const longDraft = '第一行需求分析\n第二行详细方案\n第三行验收标准'
    act(() => {
      setTextareaValue(input, longDraft)
    })

    // IME composing: Enter must NOT submit
    act(() => {
      input.dispatchEvent(new Event('compositionstart', { bubbles: true }))
      const enterEvent = new Event('keydown', { bubbles: true })
      Object.assign(enterEvent, { key: 'Enter', shiftKey: false, isComposing: true })
      input.dispatchEvent(enterEvent)
    })
    expect(sendMessage).not.toHaveBeenCalled()

    // Shift+Enter after compositionend must NOT submit
    act(() => {
      input.dispatchEvent(new Event('compositionend', { bubbles: true }))
      const shiftEnter = new Event('keydown', { bubbles: true })
      Object.assign(shiftEnter, { key: 'Enter', shiftKey: true, isComposing: false })
      input.dispatchEvent(shiftEnter)
    })
    expect(sendMessage).not.toHaveBeenCalled()

    // Toggle large editor expand & collapse while preserving draft
    const expandBtn = findByTestId(container, 'composer-expand-toggle')!
    act(() => {
      clickNode(expandBtn)
    })
    expect(findByTestId(container, 'chat-composer-box')?.getAttribute('data-expanded')).toBe('true')
    expect((findByTestId(container, 'chat-composer-input') as unknown as { value: string }).value).toBe(longDraft)

    act(() => {
      clickNode(expandBtn)
    })
    expect(findByTestId(container, 'chat-composer-box')?.getAttribute('data-expanded')).toBe('false')
    expect((findByTestId(container, 'chat-composer-input') as unknown as { value: string }).value).toBe(longDraft)

    // Switch to another conversation and back: draft must persist per conversation
    act(() => {
      const cur = useHubConnectionStore.getState().scopedData[scopeKey]!
      useHubConnectionStore.setState({
        scopedData: {
          ...useHubConnectionStore.getState().scopedData,
          [scopeKey]: { ...cur, activeConversationId: convGroup }
        }
      })
      root.render(createElement(LunaChatPane, { viewport: 'desktop' }))
    })
    expect((findByTestId(container, 'chat-composer-input') as unknown as { value: string }).value).toBe('')

    act(() => {
      const cur = useHubConnectionStore.getState().scopedData[scopeKey]!
      useHubConnectionStore.setState({
        scopedData: {
          ...useHubConnectionStore.getState().scopedData,
          [scopeKey]: { ...cur, activeConversationId: convDm }
        }
      })
      root.render(createElement(LunaChatPane, { viewport: 'desktop' }))
    })
    expect((findByTestId(container, 'chat-composer-input') as unknown as { value: string }).value).toBe(longDraft)
  })

  it('removes redundant helper copy in ServerConnectionPanel and deduplicates cross-device list in LunaGovernanceInspector', () => {
    useHubConnectionStore.setState({ profiles: [], activeProfileId: null, activeAccountId: null, scopedData: {} })
    const { container: connContainer } = mount(createElement(ServerConnectionPanel))
    expect(connContainer.textContent).toContain('尚未连接任何服务器')
    expect(connContainer.textContent).not.toContain('在上方填写你的 BotArk 独立服务器地址并测试连接')
    expect(connContainer.textContent).toContain('不上传本地密钥与 Cookie')

    seedConnectedParallelHub()
    const { container: govContainer } = mount(
      createElement(LunaGovernanceInspector, {
        activeTab: 'security',
        onTabChange: () => {},
        onOpenServerManager: () => {}
      })
    )
    // Duplicate device list & delegation tracking ticket card removed; lightweight device redirect remains
    expect(findByTestId(govContainer, 'inspector-auth-devices-card')).toBeUndefined()
    expect(findByTestId(govContainer, 'inspector-auth-devices-link')).toBeDefined()
    expect(findByTestId(govContainer, 'delegations-trace-card')).toBeUndefined()

    // Contacts tab is the single clear entry for relationship & isolation without manual delegation buttons
    const { container: contactsContainer } = mount(
      createElement(LunaGovernanceInspector, {
        activeTab: 'contacts',
        onTabChange: () => {},
        onOpenServerManager: () => {}
      })
    )
    expect(findByTestId(contactsContainer, 'collaboration-mode-card')).toBeDefined()
    expect(contactsContainer.textContent).toContain('好友关系与账号隔离')
    expect(findByTestId(contactsContainer, 'mode-shared-workspace-btn')).toBeDefined()
    expect(findByTestId(contactsContainer, 'mode-isolated-account-btn')).toBeDefined()
    expect(
      findAll(contactsContainer, (n) => (n.getAttribute('data-testid') ?? '').startsWith('delegate-btn-'))
    ).toHaveLength(0)
    expect(contactsContainer.textContent).not.toContain('发起委派')
  })

  it('persists Hub DM and Group rename & confirmed delete actions across server preview refreshes', async () => {
    const { scopeKey, convDm, convGroup } = seedConnectedParallelHub()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: false, message: 'Not Found' }), { status: 404 })
    )

    try {
      // Empty rename rejected
      const badRename = await renameHubConversationAction(convDm, '   ')
      expect(badRename.ok).toBe(false)

      // Valid rename updates store + durable prefs + survives server preview reload
      const okRename = await renameHubConversationAction(convDm, 'Codex 核心助手')
      expect(okRename.ok).toBe(true)
      expect(getEffectiveHubConversationTitle(scopeKey, convDm, 'Codex 主对话助手')).toBe('Codex 核心助手')

      // Simulate server refresh returning stale title -> UI still renders renamed title
      act(() => {
        const cur = useHubConnectionStore.getState().scopedData[scopeKey]!
        useHubConnectionStore.setState({
          scopedData: {
            ...useHubConnectionStore.getState().scopedData,
            [scopeKey]: {
              ...cur,
              previews: cur.previews.map((p) =>
                p.conversationId === convDm ? { ...p, title: 'Codex 主对话助手' } : p
              )
            }
          }
        })
      })
      const { container: listContainer } = mount(createElement(BotList, { kindFilter: 'all' }))
      expect(listContainer.textContent).toContain('Codex 核心助手')

      // Delete group conversation -> removed from store + marked deleted durably (no bounce-back)
      const delRes = await deleteHubConversationAction(convGroup)
      expect(delRes.ok).toBe(true)
      expect(isHubConversationDeleted(scopeKey, convGroup)).toBe(true)
      expect(findByTestId(listContainer, `hub-conv-row-${convGroup}`)).toBeUndefined()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('filters local bots, local rooms, and Hub conversations cleanly by all / dm / group without dropping active conversation', () => {
    seedConnectedParallelHub()
    const dmBot: Bot = {
      id: 'bot_dm_1',
      name: 'Muse 伙伴',
      emoji: '',
      description: '',
      platformId: 'meta-muse',
      groupId: 'g-work',
      accountIds: ['acc-1'],
      activeAccountId: 'acc-1',
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 1
    }
    const acc: BotAccount = {
      id: 'acc-1',
      platformId: 'meta-muse',
      displayName: 'Muse',
      handle: '@muse',
      status: 'online'
    }
    useBotStore.setState({
      groups: [{ id: 'g-work', name: 'Workspace' }],
      bots: [dmBot],
      accounts: { 'acc-1': acc },
      selectedBotId: 'bot_dm_1',
      sidebarCollapsed: false
    })
    useRooms.setState({
      rooms: [
        {
          id: 'room-1',
          title: '本地架构群',
          members: [],
          mode: 'auto',
          limit: 4,
          brief: '',
          messages: []
        }
      ]
    })

    const { root, container } = mount(createElement(BotList, { kindFilter: 'all' }))
    expect(container.textContent).toContain('Muse 伙伴')
    expect(container.textContent).toContain('本地架构群')
    expect(container.textContent).toContain('Codex 主对话助手')
    expect(container.textContent).toContain('架构评审群')

    // Switch to DM only
    act(() => {
      root.render(createElement(BotList, { kindFilter: 'dm' }))
    })
    expect(container.textContent).toContain('Muse 伙伴')
    expect(container.textContent).toContain('Codex 主对话助手')
    expect(container.textContent).not.toContain('本地架构群')
    expect(container.textContent).not.toContain('架构评审群')
    // Active conversation untouched
    expect(useBotStore.getState().selectedBotId).toBe('bot_dm_1')
    expect(useHubConnectionStore.getState().getActiveScopedData()?.activeConversationId).toBe('conv_dm_codex')

    // Switch to Group only
    act(() => {
      root.render(createElement(BotList, { kindFilter: 'group' }))
    })
    expect(container.textContent).toContain('本地架构群')
    expect(container.textContent).toContain('架构评审群')
    expect(container.textContent).not.toContain('Codex 主对话助手')

    // Combine with search query
    act(() => {
      useUnifiedSurfaceStore.setState({ sidebarQuery: '评审' })
      root.render(createElement(BotList, { kindFilter: 'group' }))
    })
    expect(container.textContent).toContain('架构评审群')
    expect(container.textContent).not.toContain('本地架构群')
    expect(findAll(container, (n) => n.getAttribute('data-testid') === 'hub-conv-row-conv_group_board')).toHaveLength(1)
  })
})
