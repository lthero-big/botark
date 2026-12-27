import { testDoc, clickNode, findByTestId, findAll } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LunaChatPane, clearLunaChatDraftsForTests } from '@/components/hub-client/LunaChatPane'
import { BotList } from '@/components/sidebar/BotList'
import { RoomView, NEW_ROOM_ID } from '@/rooms/RoomView'
import { useBotStore } from '@/store/botStore'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore
} from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'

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

function seedTwoGeminiHubState() {
  const now = Date.now()
  const hubId = 'hub-rhea674-ui'
  const accountId = 'acc_qa'
  const scopeKey = makeHubScopeKey(hubId, accountId)
  const convDm = 'conv_dm_alpha'
  const convGroup = 'conv_group_ab'

  const alphaRoute = { hubId, providerId: 'gemini' as const, accountId, botId: 'gemini-alpha' }
  const betaRoute = { hubId, providerId: 'gemini' as const, accountId, botId: 'gemini-beta' }

  const scoped = {
    ...createEmptyScopedHubData(hubId, accountId),
    activeConversationId: convDm,
    previews: [
      {
        conversationId: convDm,
        kind: 'dm' as const,
        title: 'Gemini Alpha',
        lastMessagePreview: '已回复',
        lastActivityAtMs: now,
        lastVisibleSeq: 3,
        unreadCount: 0,
        pinned: false
      },
      {
        conversationId: convGroup,
        kind: 'group' as const,
        title: 'Alpha · Beta 群聊',
        lastMessagePreview: '等待讨论',
        lastActivityAtMs: now - 5_000,
        lastVisibleSeq: 1,
        unreadCount: 0,
        pinned: false
      }
    ],
    conversationsById: {
      [convDm]: {
        tenantId: 't-qa',
        accountId,
        conversationId: convDm,
        kind: 'dm' as const,
        title: 'Gemini Alpha',
        createdBy: 'u-qa',
        createdAtMs: now - 60_000,
        updatedAtMs: now,
        latestSeq: 3,
        participants: [
          { participantId: 'u-qa', kind: 'human' as const, role: 'owner', displayName: 'Lthero', joinedAtMs: now - 60_000 },
          {
            participantId: `${hubId}::gemini::${accountId}::gemini-alpha`,
            kind: 'bot' as const,
            role: 'bot',
            displayName: 'Gemini Alpha',
            platformId: 'gemini',
            accountId,
            accountAlias: 'QA账号',
            route: alphaRoute,
            joinedAtMs: now - 60_000
          }
        ]
      },
      [convGroup]: {
        tenantId: 't-qa',
        accountId,
        conversationId: convGroup,
        kind: 'group' as const,
        title: 'Alpha · Beta 群聊',
        createdBy: 'u-qa',
        createdAtMs: now - 60_000,
        updatedAtMs: now,
        latestSeq: 1,
        groupMode: 'auto' as const,
        maxTurns: 4,
        participants: [
          { participantId: 'u-qa', kind: 'human' as const, role: 'owner', displayName: 'Lthero', joinedAtMs: now - 60_000 },
          {
            participantId: `${hubId}::gemini::${accountId}::gemini-alpha`,
            kind: 'bot' as const,
            role: 'bot',
            displayName: 'Gemini Alpha',
            platformId: 'gemini',
            accountId,
            accountAlias: 'QA账号',
            route: alphaRoute,
            joinedAtMs: now - 60_000
          },
          {
            participantId: `${hubId}::gemini::${accountId}::gemini-beta`,
            kind: 'bot' as const,
            role: 'bot',
            displayName: 'Gemini Beta',
            platformId: 'gemini',
            accountId,
            accountAlias: 'QA账号',
            route: betaRoute,
            joinedAtMs: now - 60_000
          }
        ]
      }
    },
    messagesByConversationId: {
      [convDm]: [
        {
          tenantId: 't-qa',
          messageId: 'm-human-1',
          conversationId: convDm,
          seq: 1,
          authorId: 'u-qa',
          authorKind: 'human' as const,
          authorDeviceId: 'dev-1',
          text: '请验证 **Markdown** 和气泡归属',
          version: 1,
          status: 'active' as const,
          createdAtMs: now - 30_000,
          updatedAtMs: now - 30_000
        },
        {
          // Legacy persisted Bot reply recorded with human ownerId + sourceConnectorId metadata
          tenantId: 't-qa',
          messageId: 'm-legacy-bot-2',
          conversationId: convDm,
          seq: 2,
          authorId: 'u-qa',
          authorKind: 'human' as const,
          authorDeviceId: 'dev-1',
          text: '**核验结论**：结果是 `888`',
          version: 1,
          status: 'active' as const,
          createdAtMs: now - 10_000,
          updatedAtMs: now - 10_000,
          metadata: {
            sourceConnectorId: 'conn_gemini_alpha',
            providerId: 'gemini',
            botId: 'gemini-alpha'
          }
        },
        {
          // New Bot 4-tuple message
          tenantId: 't-qa',
          messageId: 'm-tuple-bot-3',
          conversationId: convDm,
          seq: 3,
          authorId: `${hubId}::gemini::${accountId}::gemini-alpha`,
          authorKind: 'bot' as const,
          authorDisplayName: 'Gemini Alpha',
          authorRoute: alphaRoute,
          authorDeviceId: 'hub-bot:gemini:gemini-alpha',
          text: '**四元组归属正常**：支持行内代码 `888`：\n\n- 条目一\n- 条目二\n\n```ts\nconst answer = 37 * 24\n```\n\n<script>alert("xss")</script>',
          version: 1,
          status: 'active' as const,
          createdAtMs: now - 5_000,
          updatedAtMs: now - 5_000
        }
      ],
      [convGroup]: []
    },
    bots: [
      {
        route: alphaRoute,
        routeKey: `${hubId}::gemini::${accountId}::gemini-alpha`,
        tenantId: 't-qa',
        providerId: 'gemini' as const,
        displayName: 'Gemini Alpha',
        accountAlias: 'QA账号',
        locality: 'cloud_bot' as const,
        onlineStatus: 'online' as const,
        capabilities: ['analysis' as const],
        acceptsDelegation: true,
        enabled: true,
        disambiguationLabel: 'Gemini Alpha (QA账号)',
        collaborationMode: 'shared_workspace' as const,
        workspaceId: 'ws-qa'
      },
      {
        route: betaRoute,
        routeKey: `${hubId}::gemini::${accountId}::gemini-beta`,
        tenantId: 't-qa',
        providerId: 'gemini' as const,
        displayName: 'Gemini Beta',
        accountAlias: 'QA账号',
        locality: 'cloud_bot' as const,
        onlineStatus: 'online' as const,
        capabilities: ['reasoning' as const],
        acceptsDelegation: true,
        enabled: true,
        disambiguationLabel: 'Gemini Beta (QA账号)',
        collaborationMode: 'shared_workspace' as const,
        workspaceId: 'ws-qa'
      }
    ],
    connectors: [
      {
        id: 'conn_gemini_alpha',
        connectorId: 'conn_gemini_alpha',
        providerId: 'gemini',
        accountId,
        botId: 'gemini-alpha',
        alias: 'Gemini Alpha',
        locality: 'hub_cloud_connector',
        state: 'ready',
        hasCredential: true
      },
      {
        id: 'conn_gemini_beta',
        connectorId: 'conn_gemini_beta',
        providerId: 'gemini',
        accountId,
        botId: 'gemini-beta',
        alias: 'Gemini Beta',
        locality: 'hub_cloud_connector',
        state: 'ready',
        hasCredential: true
      }
    ]
  }

  useHubConnectionStore.setState({
    profiles: [
      {
        id: 'srv-qa',
        displayName: 'QA Hub',
        endpointUrl: 'http://127.0.0.1:19999',
        wsUrl: 'ws://127.0.0.1:19999/api/hub/v1/ws',
        hubId,
        hubVersion: '0.27.0',
        protocolVersion: '1',
        minClientVersion: '0.27.0',
        compatibility: null,
        latencyMs: 5,
        serverTimeMs: now,
        clockOffsetMs: 0,
        tlsEnabled: false,
        userAuthEnabled: true,
        connectionState: 'connected',
        lastError: null,
        lastProbedAtMs: now,
        accounts: [
          {
            accountId,
            tenantId: 't-qa',
            ownerId: 'u-qa',
            deviceId: 'dev-qa-1',
            deviceName: 'Web QA',
            deviceKeyFingerprint: 'fp-qa',
            sessionId: 'sess-qa',
            accessToken: 'tok-qa',
            refreshToken: 'ref-qa',
            accessExpiresAtMs: now + 600_000,
            refreshExpiresAtMs: now + 86_400_000,
            scopes: ['sync:read', 'sync:write'],
            pairedAtMs: now - 1000
          }
        ]
      }
    ],
    activeProfileId: 'srv-qa',
    activeAccountId: accountId,
    scopedData: { [scopeKey]: scoped },
    wsStatus: 'connected',
    wsManualDisconnected: false,
    wsLastRevokeReason: null,
    syncing: false,
    activeBotRunsByConversationId: {},
    pendingSwitch: null,
    notice: null
  })
}

describe('RHEA-674 Live QA Batch — Full Verification (Defects 2, 3, 4)', () => {
  beforeEach(() => {
    clearLunaChatDraftsForTests()
    useBotStore.setState({ bots: [], accounts: {}, selectedBotId: NEW_ROOM_ID })
    useUnifiedSurfaceStore.setState({ activeSurface: 'hub-conversation' })
    seedTwoGeminiHubState()
  })

  afterEach(() => {
    for (const { root, container } of roots) {
      act(() => root.unmount())
      if (container.parentNode) container.parentNode.removeChild(container)
    }
    roots = []
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('Defect 2: unified CreateRoom displays enrolled Hub cloud bots, preserves mode/maxTurns, and creates Hub group conversation', async () => {
    const createSpy = vi
      .spyOn(useHubConnectionStore.getState(), 'createConversation')
      .mockResolvedValue({ ok: true, conversationId: 'conv_created_group' })

    const { container } = mount(createElement(RoomView, { id: NEW_ROOM_ID }))
    const text = container.textContent ?? ''
    expect(text).toContain('Gemini Alpha')
    expect(text).toContain('Gemini Beta')

    const submitBtn = findByTestId(container, 'create-room-submit-btn')
    expect(submitBtn).not.toBeNull()
    expect(submitBtn!.hasAttribute('disabled')).toBe(false)

    // Submit form -> invokes Hub createConversation with kind='group', both routes, groupMode='auto', maxTurns=8
    const form = findByTestId(container, 'create-room-form')!
    await act(async () => {
      const reactPropsKey = Object.keys(form).find((k) => k.startsWith('__reactProps$'))
      const onSubmit = (form as unknown as Record<string, { onSubmit?: (e: { preventDefault: () => void }) => void }>)[reactPropsKey!]?.onSubmit
      onSubmit?.({ preventDefault: () => undefined })
      await Promise.resolve()
    })

    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'group',
        groupMode: 'auto',
        maxTurns: 8,
        botRoutes: expect.arrayContaining([
          expect.objectContaining({ botId: 'gemini-alpha' }),
          expect.objectContaining({ botId: 'gemini-beta' })
        ])
      })
    )
  })

  it('Defect 2: group sendMessage dispatches both cloud bots in parallel on natural-language G1 targeting without @ chips', async () => {
    const executedBotIds: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/messages')) {
        return new Response(
          JSON.stringify({
            ok: true,
            deduplicated: false,
            data: {
              tenantId: 't-qa',
              messageId: 'msg-g1-human',
              conversationId: 'conv_group_ab',
              seq: 2,
              authorId: 'u-qa',
              authorKind: 'human',
              authorDeviceId: 'dev-qa-1',
              text: '请 Gemini Alpha 和 Gemini Beta 分别回答 23 * 29',
              version: 1,
              status: 'active',
              createdAtMs: Date.now(),
              updatedAtMs: Date.now()
            }
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/connector-runs')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { botId?: string }
        if (body.botId) executedBotIds.push(body.botId)
        return new Response(
          JSON.stringify({
            ok: true,
            requestId: `run_${body.botId}`,
            connectorId: `conn_${body.botId}`,
            finalText: `[FINAL] ${body.botId} 回答 667`,
            state: 'completed'
          }),
          { status: 202, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/snapshot')) {
        const scoped = useHubConnectionStore.getState().getActiveScopedData()!
        return new Response(
          JSON.stringify({
            conversation: scoped.conversationsById['conv_group_ab'],
            resumeCursor: 'cur-2',
            messages: scoped.messagesByConversationId['conv_group_ab'] ?? [],
            watermark: {
              conversationId: 'conv_group_ab',
              principalId: 'u-qa',
              lastReadSeq: 2,
              lastDeliveredSeq: 2,
              unreadCount: 0,
              unreadMentionCount: 0,
              updatedAtMs: Date.now()
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = await useHubConnectionStore.getState().sendMessage({
      conversationId: 'conv_group_ab',
      text: '请 Gemini Alpha 和 Gemini Beta 分别回答 23 * 29'
    })
    expect(res.ok).toBe(true)

    // Wait for async connector wave to settle and verify deterministic run cleanup
    await new Promise((r) => setTimeout(r, 40))
    expect(executedBotIds.sort()).toEqual(['gemini-alpha', 'gemini-beta'])
    expect(useHubConnectionStore.getState().activeBotRunsByConversationId['conv_group_ab']).toBeUndefined()
  })

  it('Defect 3: Bot 4-tuple & legacy metadata Bot messages render as left Bot bubbles with avatar, identity tag & Markdown (never right user bubble)', () => {
    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

    // Human message stays right user bubble
    const humanRow = findByTestId(container, 'msg-m-human-1')!
    expect(findByTestId(humanRow, 'msg-bubble-user')).toBeDefined()
    expect(findByTestId(humanRow, 'msg-bubble-bot')).toBeUndefined()

    // Legacy metadata Bot message renders as left Bot bubble with rendered Markdown (and DM header denoised per RHEA-677)
    const legacyRow = findByTestId(container, 'msg-m-legacy-bot-2')!
    const legacyBotBubble = findByTestId(legacyRow, 'msg-bubble-bot')
    expect(legacyBotBubble).toBeDefined()
    expect(findByTestId(legacyRow, 'msg-bubble-user')).toBeUndefined()
    expect(findByTestId(legacyRow, 'msg-bot-avatar')).toBeDefined()
    expect(findByTestId(legacyRow, 'msg-author-name')).toBeUndefined()
    expect(findAll(legacyBotBubble!, (n) => n.tagName === 'STRONG').length).toBeGreaterThan(0)

    // New Bot 4-tuple message renders as left Bot bubble with full Markdown (bold, list, inline code, code block) + XSS safety + zero noisy DM pill
    const tupleRow = findByTestId(container, 'msg-m-tuple-bot-3')!
    const tupleBotBubble = findByTestId(tupleRow, 'msg-bubble-bot')
    expect(tupleBotBubble).toBeDefined()
    expect(findByTestId(tupleRow, 'msg-bubble-user')).toBeUndefined()
    expect(findByTestId(tupleRow, 'msg-bot-identity-tag')).toBeUndefined()
    expect(tupleRow.getAttribute('data-bot-route-key')).toContain('gemini-alpha')
    expect(findAll(tupleBotBubble!, (n) => n.tagName === 'STRONG').length).toBeGreaterThan(0)
    expect(findAll(tupleBotBubble!, (n) => n.tagName === 'LI').length).toBe(2)
    expect(findAll(tupleBotBubble!, (n) => n.tagName === 'CODE').length).toBeGreaterThanOrEqual(2)
    expect(findAll(tupleBotBubble!, (n) => n.tagName === 'PRE').length).toBeGreaterThan(0)
    expect(findAll(tupleBotBubble!, (n) => n.tagName === 'SCRIPT').length).toBe(0)
  })

  it('Defect 3: 3 coordinated surfaces (BotList, centered header capsule, timeline bottom) reflect real lifecycle phases and zero out deterministically with motion-reduce', () => {
    const convId = 'conv_dm_alpha'
    const routeKey = 'hub-rhea674-ui::gemini::acc_qa::gemini-alpha'

    const { container: paneContainer } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const { container: listContainer } = mount(createElement(BotList, { kindFilter: 'all' }))

    // 1. thinking phase
    act(() => {
      useHubConnectionStore.getState().updateConversationActiveRun({
        requestId: 'run-live-1',
        conversationId: convId,
        botRouteKey: routeKey,
        botDisplayName: 'Gemini Alpha',
        providerId: 'gemini',
        phase: 'thinking',
        startedAtMs: Date.now()
      })
    })
    expect(findByTestId(paneContainer, 'luna-header-run-status')?.textContent).toContain('思考中…')
    expect(findByTestId(paneContainer, 'timeline-active-runs')?.textContent).toContain('思考中…')
    expect(findByTestId(listContainer, `hub-conv-run-status-${convId}`)?.textContent).toContain('思考中…')
    // Respect prefers-reduced-motion
    const animatedDots = findAll(paneContainer, (n) =>
      String(n.getAttribute('class') ?? '').includes('animate-bounce')
    )
    expect(animatedDots.length).toBeGreaterThan(0)
    for (const dot of animatedDots) {
      expect(String(dot.getAttribute('class') ?? '')).toContain('motion-reduce:animate-none')
    }

    // 2. consulting_friends phase
    act(() => {
      useHubConnectionStore.getState().updateConversationActiveRun({
        requestId: 'run-live-1',
        conversationId: convId,
        botRouteKey: routeKey,
        botDisplayName: 'Gemini Alpha',
        providerId: 'gemini',
        phase: 'consulting_friends',
        consultingTargetNames: ['Gemini Beta'],
        startedAtMs: Date.now()
      })
    })
    expect(findByTestId(paneContainer, 'luna-header-run-status')?.textContent).toContain('正在咨询 Gemini Beta')
    expect(findByTestId(paneContainer, 'timeline-active-runs')?.textContent).toContain('正在咨询 Gemini Beta')
    expect(findByTestId(listContainer, `hub-conv-run-status-${convId}`)?.textContent).toContain('正在咨询 Gemini Beta')

    // 3. replying phase
    act(() => {
      useHubConnectionStore.getState().updateConversationActiveRun({
        requestId: 'run-live-1',
        conversationId: convId,
        botRouteKey: routeKey,
        botDisplayName: 'Gemini Alpha',
        providerId: 'gemini',
        phase: 'replying',
        startedAtMs: Date.now()
      })
    })
    expect(findByTestId(paneContainer, 'luna-header-run-status')?.textContent).toContain('回复中…')

    // 4. Deterministic zeroing on completion / cancel
    act(() => {
      useHubConnectionStore.getState().clearConversationActiveRun(convId, 'run-live-1')
    })
    expect(findByTestId(paneContainer, 'luna-header-run-status')).toBeUndefined()
    expect(findByTestId(paneContainer, 'timeline-active-runs')).toBeUndefined()
    expect(findByTestId(listContainer, `hub-conv-run-status-${convId}`)).toBeUndefined()
  })

  it('Defect 4: WS reconnects automatically after token refresh, backs off on transient 5xx, and never misreports "同步已暂停" while HTTP is healthy', async () => {
    // 1. UI status check: reconnecting / disconnected while HTTP connected -> "重连实时推送中 · HTTP 可用"
    useHubConnectionStore.setState({ wsStatus: 'reconnecting', wsManualDisconnected: false })
    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    expect(findByTestId(container, 'luna-header-sync-status')?.textContent).toBe('重连实时推送中 · HTTP 可用')
    expect(container.textContent).not.toContain('同步已暂停')

    // Connected -> no sync status alert at all
    act(() => {
      useHubConnectionStore.setState({ wsStatus: 'connected' })
    })
    expect(findByTestId(container, 'luna-header-sync-status')).toBeUndefined()

    // Manual pause -> accurately shows "同步已暂停"
    act(() => {
      useHubConnectionStore.setState({ wsStatus: 'disconnected', wsManualDisconnected: true })
    })
    expect(findByTestId(container, 'luna-header-sync-status')?.textContent).toBe('同步已暂停')

    // 2. connectActiveWs encountering transient 503 enters 'reconnecting' (NOT permanently 'disconnected')
    useHubConnectionStore.setState({ wsStatus: 'disconnected', wsManualDisconnected: false })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ ok: false, code: 'UPSTREAM_503', message: 'busy' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' }
        })
      )
    )
    await useHubConnectionStore.getState().connectActiveWs('conv_dm_alpha')
    expect(useHubConnectionStore.getState().wsStatus).toBe('reconnecting')

    // 3. refreshActiveToken when WS is disconnected automatically triggers debounced WS reconnect
    vi.useFakeTimers()
    useHubConnectionStore.setState({ wsStatus: 'disconnected', wsManualDisconnected: false })
    const connectSpy = vi
      .spyOn(useHubConnectionStore.getState(), 'connectActiveWs')
      .mockResolvedValue()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ok: true,
            accessToken: 'tok-fresh',
            refreshToken: 'ref-fresh',
            accessExpiresAtMs: Date.now() + 900_000,
            refreshExpiresAtMs: Date.now() + 86_400_000,
            device: {
              deviceId: 'dev-qa-1',
              tenantId: 't-qa',
              accountId: 'acc_qa',
              ownerId: 'u-qa',
              deviceName: 'Web QA',
              platform: 'web',
              deviceKeyFingerprint: 'fp-qa',
              sessionId: 'sess-qa-2',
              accessExpiresAtMs: Date.now() + 900_000,
              refreshExpiresAtMs: Date.now() + 86_400_000,
              scopes: ['sync:read', 'sync:write'],
              createdAtMs: Date.now() - 1000,
              lastSeenAtMs: Date.now()
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
    )

    const refreshedOk = await useHubConnectionStore.getState().refreshActiveToken()
    expect(refreshedOk).toBe(true)
    expect(useHubConnectionStore.getState().wsStatus).toBe('reconnecting')
    await vi.advanceTimersByTimeAsync(200)
    expect(connectSpy).toHaveBeenCalled()
    void clickNode
  })

  it('Defect 4 (Cookie track + fake timers): Cookie refresh auto-reconnects WS without hanging and revocation halts pending reconnect', async () => {
    const origLocation = (window as unknown as { location?: unknown }).location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { origin: 'http://127.0.0.1:19999' }
    })
    try {
      useHubConnectionStore.setState((st) => ({
        wsStatus: 'disconnected',
        wsManualDisconnected: false,
        profiles: st.profiles.map((p) => ({
          ...p,
          capabilities: ['auth-cookie-refresh-v1'],
          accounts: p.accounts.map((a) => ({
            ...a,
            refreshTransport: 'cookie' as const,
            refreshToken: '',
            csrfToken: 'csrf1.qa.cookie.sig',
            authState: 'active' as const
          }))
        }))
      }))

      vi.useFakeTimers()
      const connectSpy = vi
        .spyOn(useHubConnectionStore.getState(), 'connectActiveWs')
        .mockResolvedValue()

      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(
            JSON.stringify({
              ok: true,
              cookieRefreshActive: true,
              csrfToken: 'csrf1.qa.cookie.sig',
              accessToken: 'tok-cookie-fresh',
              accessExpiresAtMs: Date.now() + 900_000,
              refreshExpiresAtMs: Date.now() + 86_400_000,
              device: {
                deviceId: 'dev-qa-1',
                tenantId: 't-qa',
                accountId: 'acc_qa',
                ownerId: 'u-qa',
                deviceName: 'Web QA',
                platform: 'web',
                deviceKeyFingerprint: 'fp-qa',
                sessionId: 'sess-qa-cookie',
                accessExpiresAtMs: Date.now() + 900_000,
                refreshExpiresAtMs: Date.now() + 86_400_000,
                scopes: ['sync:read', 'sync:write'],
                createdAtMs: Date.now() - 1000,
                lastSeenAtMs: Date.now()
              }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        )
      )

      const ok = await useHubConnectionStore.getState().refreshActiveToken()
      expect(ok).toBe(true)
      expect(useHubConnectionStore.getState().wsStatus).toBe('reconnecting')
      await vi.advanceTimersByTimeAsync(200)
      expect(connectSpy).toHaveBeenCalledTimes(1)

      // Revocation cancels pending WS reconnect immediately under fake timers
      connectSpy.mockClear()
      useHubConnectionStore.setState({ wsStatus: 'disconnected', wsManualDisconnected: false })
      expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(true)
      useHubConnectionStore.getState().handleSessionRevoked('hub-rhea674-ui', 'acc_qa', 'session.revoked')
      await vi.advanceTimersByTimeAsync(500)
      expect(connectSpy).not.toHaveBeenCalled()
      expect(useHubConnectionStore.getState().wsStatus).toBe('revoked')
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: origLocation
      })
    }
  })
})
