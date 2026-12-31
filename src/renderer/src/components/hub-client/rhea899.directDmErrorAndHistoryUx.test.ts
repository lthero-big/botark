import { testDoc, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LunaChatPane, clearLunaChatDraftsForTests } from '@/components/hub-client/LunaChatPane'
import { useBotStore } from '@/store/botStore'
import {
  createEmptyScopedHubData,
  formatRelayJobToastNotice,
  makeHubScopeKey,
  useHubConnectionStore,
  type DirectDmRelayJobView
} from '@/store/hubConnectionStore'
import type { HubConversationPreview, HubConversationView, HubMessageView } from '@/services/hubClient'
import type { HubBotDirectoryItem } from '@shared/hub/types'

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

function seedHubDmState(opts: {
  readonly locality?: 'desktop_local_node' | 'cloud_bot'
  readonly messages?: readonly HubMessageView[]
  readonly relayJobs?: readonly DirectDmRelayJobView[]
}) {
  const hubId = 'hub-r899'
  const accountId = 'acct-owner'
  const convId = 'conv_r899_grok_dm'
  const now = Date.now()
  const route = { hubId, providerId: 'grok' as const, accountId, botId: 'grok-desktop-1' }
  const routeKey = `${hubId}::grok::${accountId}::grok-desktop-1`
  const scopeKey = makeHubScopeKey(hubId, accountId)

  const dirBot: HubBotDirectoryItem = {
    tenantId: 't-r899',
    providerId: 'grok',
    route,
    routeKey,
    displayName: 'Grok',
    accountAlias: 'Owner',
    locality: opts.locality ?? 'desktop_local_node',
    executionNodeId: opts.locality === 'cloud_bot' ? undefined : 'desktop-node-mac-1',
    connectorState: 'ready',
    executionCapability: 'remote_isolated_relay',
    directDmCapability: 'remote_isolated_relay',
    visibilityScope: 'owner_only',
    collaborationMode: 'isolated_account',
    onlineStatus: 'online',
    capabilities: ['analysis'],
    acceptsDelegation: false,
    enabled: true,
    disambiguationLabel: 'Grok (Owner)'
  }

  const conv: HubConversationView = {
    tenantId: 't-r899',
    accountId,
    conversationId: convId,
    kind: 'dm',
    title: 'Grok',
    primaryBotRoute: route,
    createdBy: 'u-owner',
    createdAtMs: now - 10_000,
    updatedAtMs: now,
    latestSeq: opts.messages?.length ?? 0,
    participants: [
      { participantId: 'u-owner', kind: 'human', role: 'owner', displayName: 'Owner', joinedAtMs: now - 10_000 },
      {
        participantId: routeKey,
        kind: 'bot',
        role: 'bot',
        displayName: 'Grok',
        platformId: 'grok',
        accountId,
        accountAlias: 'Owner',
        route,
        joinedAtMs: now - 10_000
      }
    ]
  }

  useBotStore.setState({ bots: [], accounts: {}, messages: {} })
  useHubConnectionStore.setState({
    profiles: [
      {
        id: 'prof-r899',
        displayName: 'Synth Hub',
        endpointUrl: 'https://hub.synth.invalid',
        wsUrl: 'wss://hub.synth.invalid/api/hub/v1/ws',
        hubId,
        hubVersion: '0.1.0',
        protocolVersion: '1',
        minClientVersion: null,
        compatibility: null,
        latencyMs: 5,
        serverTimeMs: now,
        clockOffsetMs: 0,
        tlsEnabled: true,
        connectionState: 'connected',
        lastError: null,
        lastProbedAtMs: now,
        accounts: [
          {
            accountId,
            tenantId: 't-r899',
            ownerId: 'u-owner',
            deviceId: 'dev-web-1',
            deviceName: 'Web',
            deviceKeyFingerprint: 'fp-web',
            sessionId: 'sess-web',
            accessToken: 'tok',
            refreshToken: 'ref',
            accessExpiresAtMs: now + 3_600_000,
            refreshExpiresAtMs: now + 86_400_000,
            scopes: ['sync:write'],
            pairedAtMs: now
          }
        ]
      }
    ],
    activeProfileId: 'prof-r899',
    activeAccountId: accountId,
    wsStatus: 'connected',
    syncing: false,
    scopedData: {
      [scopeKey]: {
        ...createEmptyScopedHubData(hubId, accountId),
        activeConversationId: convId,
        bots: [dirBot],
        previews: [
          {
            conversationId: convId,
            kind: 'dm',
            title: 'Grok',
            pinned: false,
            lastVisibleSeq: opts.messages?.length ?? 0,
            unreadCount: 0,
            lastActivityAtMs: now,
            primaryBotRoute: route
          }
        ],
        conversationsById: { [convId]: conv },
        messagesByConversationId: { [convId]: opts.messages ?? [] },
        directDmRelayJobsByConversationId: opts.relayJobs ? { [convId]: opts.relayJobs } : {}
      }
    }
  })

  return { hubId, accountId, convId, route, routeKey, scopeKey }
}

beforeEach(() => {
  clearLunaChatDraftsForTests()
})

afterEach(() => {
  while (roots.length > 0) {
    const item = roots.pop()!
    act(() => item.root.unmount())
    if (item.container.parentNode) item.container.parentNode.removeChild(item.container)
  }
  vi.restoreAllMocks()
})

describe('RHEA-899: direct DM relay error copy, sanitized reason passthrough & honest local history notice', () => {
  it('renders auth_expired recovery copy when Rust Hub reports state=failed + errorCode=PROVIDER_AUTH_EXPIRED', () => {
    seedHubDmState({
      relayJobs: [
        {
          jobId: 'grj_auth_1',
          conversationId: 'conv_r899_grok_dm',
          targetRouteKey: 'hub-r899::grok::acct-owner::grok-desktop-1',
          targetDisplayName: 'Grok',
          state: 'failed',
          jobPurpose: 'direct_dm',
          errorCode: 'PROVIDER_AUTH_EXPIRED',
          createdAtMs: Date.now()
        }
      ]
    })

    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const card = findByTestId(container, 'direct-dm-relay-job-grj_auth_1')
    expect(card).toBeTruthy()
    expect(card!.textContent).toContain('平台登录已过期，请在桌面端重新登录')
    expect(card!.textContent).not.toContain('本轮执行未完成')

    const toast = formatRelayJobToastNotice('Grok', 'failed', 'PROVIDER_AUTH_EXPIRED')
    expect(toast?.message).toContain('平台登录已过期，请在桌面端重新登录')
  })

  it('renders actionable Chinese guidance for RELAY_SESSION_NOT_OWNED and GROK_ISOLATED_SESSION_UNAVAILABLE and ignores raw secrets', () => {
    const baseMs = Date.now()

    seedHubDmState({
      relayJobs: [
        {
          jobId: 'grj_owned_1',
          conversationId: 'conv_r899_grok_dm',
          targetRouteKey: 'hub-r899::grok::acct-owner::grok-desktop-1',
          targetDisplayName: 'Grok',
          state: 'failed',
          jobPurpose: 'direct_dm',
          errorCode: 'NODE_EXECUTION_FAILED',
          errorMessage: 'RELAY_SESSION_NOT_OWNED',
          createdAtMs: baseMs - 3000
        }
      ]
    })
    const ownedMount = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const ownedCard = findByTestId(ownedMount.container, 'direct-dm-relay-job-grj_owned_1')
    expect(ownedCard).toBeTruthy()
    expect(ownedCard!.textContent).toContain('本机没有此会话的续聊记录，为保护原有对话已停止发送；目前无法在此会话中自动恢复')
    expect(ownedCard!.textContent).not.toContain('新建私聊')
    expect(ownedCard!.textContent).not.toContain('重连')
    expect(ownedCard!.textContent).not.toContain('本轮执行未完成')
    expect(ownedCard!.textContent).not.toContain('RELAY_SESSION_NOT_OWNED')

    seedHubDmState({
      relayJobs: [
        {
          jobId: 'grj_iso_2',
          conversationId: 'conv_r899_grok_dm',
          targetRouteKey: 'hub-r899::grok::acct-owner::grok-desktop-1',
          targetDisplayName: 'Grok',
          state: 'failed',
          jobPurpose: 'direct_dm',
          errorCode: 'NODE_EXECUTION_FAILED',
          errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE',
          createdAtMs: baseMs - 2000
        }
      ]
    })
    const isoMount = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const isoCard = findByTestId(isoMount.container, 'direct-dm-relay-job-grj_iso_2')
    expect(isoCard).toBeTruthy()
    expect(isoCard!.textContent).toContain('未能创建独立的 Grok 隔离会话')
    expect(isoCard!.textContent).not.toContain('本轮执行未完成')
    expect(isoCard!.textContent).not.toContain('GROK_ISOLATED_SESSION_UNAVAILABLE')

    const { hubId, accountId, convId } = seedHubDmState({
      relayJobs: [
        {
          jobId: 'grj_raw_3',
          conversationId: 'conv_r899_grok_dm',
          targetRouteKey: 'hub-r899::grok::acct-owner::grok-desktop-1',
          targetDisplayName: 'Grok',
          state: 'failed',
          jobPurpose: 'direct_dm',
          errorCode: 'NODE_EXECUTION_FAILED',
          errorMessage: 'Bearer sk-should-never-render /Users/secret/path',
          createdAtMs: baseMs - 1000
        }
      ]
    })
    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const rawCard = findByTestId(container, 'direct-dm-relay-job-grj_raw_3')
    expect(rawCard).toBeTruthy()
    expect(rawCard!.textContent).toContain('本轮执行未完成')
    expect(rawCard!.textContent).not.toContain('sk-should-never-render')
    expect(rawCard!.textContent).not.toContain('/Users/secret/path')

    // Also verify live WS group_relay.job_updated preserves errorMessage and updates UI
    act(() => {
      useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, {
        conversationId: convId,
        opaqueCursor: 'cur-ws-err',
        event: {
          eventId: 'ev-relay-err-1',
          conversationId: convId,
          visibleSeq: 1,
          type: 'group_relay.job_updated',
          actorId: 'u-owner',
          occurredAtMs: baseMs,
          payload: {
            jobId: 'grj_ws_live_4',
            conversationId: convId,
            targetRouteKey: 'hub-r899::grok::acct-owner::grok-desktop-1',
            targetDisplayName: 'Grok',
            state: 'failed',
            jobPurpose: 'direct_dm',
            errorCode: 'NODE_EXECUTION_FAILED',
            errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE',
            createdAtMs: baseMs,
            updatedAtMs: baseMs
          }
        }
      })
    })
    const liveCard = findByTestId(container, 'direct-dm-relay-job-grj_ws_live_4')
    expect(liveCard).toBeTruthy()
    expect(liveCard!.textContent).toContain('未能创建独立的 Grok 隔离会话')
  })

  it('shows honest local-history notice on Web when desktop-node DM has no synced messages (or only failed attempt), never bare 暂无消息', () => {
    const { hubId, accountId, convId, route } = seedHubDmState({
      locality: 'desktop_local_node',
      messages: []
    })

    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const notice = findByTestId(container, 'remote-local-dm-history-notice')
    expect(notice).toBeTruthy()
    expect(notice!.textContent).toContain('跨端同步会话')
    expect(notice!.textContent).toContain('未经授权不自动上传')
    expect(notice!.textContent).toContain('双向实时同步')
    expect(container.textContent).not.toContain('暂无消息')

    // Even after browser refresh (empty in-memory relayJobs, leaving only unanswered human message),
    // the honest local-history notice stays visible until a synced bot reply arrives (RHEA-902 P2-5).
    act(() => {
      useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, {
        conversationId: convId,
        opaqueCursor: 'cur-1',
        event: {
          eventId: 'ev-msg-user-1',
          conversationId: convId,
          visibleSeq: 1,
          type: 'message.created',
          actorId: 'u-owner',
          occurredAtMs: Date.now(),
          payload: {
            messageId: 'msg-user-1',
            text: 'Hello Grok from Web',
            authorKind: 'human',
            version: 1
          }
        }
      })
    })
    expect(findByTestId(container, 'remote-local-dm-history-notice')).toBeTruthy()

    // Once a synced bot reply arrives in the canonical DM, timeline shows full continuity and hides empty-history notice
    act(() => {
      useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, {
        conversationId: convId,
        opaqueCursor: 'cur-3',
        event: {
          eventId: 'ev-msg-bot-1',
          conversationId: convId,
          visibleSeq: 2,
          type: 'message.created',
          actorId: `${hubId}::grok::${accountId}::grok-desktop-1`,
          occurredAtMs: Date.now(),
          payload: {
            messageId: 'msg-bot-1',
            text: 'Real synced Grok reply',
            authorKind: 'bot',
            authorDisplayName: 'Grok',
            authorRoute: route,
            version: 1
          }
        }
      })
    })
    expect(findByTestId(container, 'remote-local-dm-history-notice')).toBeUndefined()
    expect(container.textContent).toContain('Hello Grok from Web')
    expect(container.textContent).toContain('Real synced Grok reply')
  })

  it('RHEA-902 P2-5: shows explicit snapshot load failure state with retry instead of claiming 暂无已同步消息 when snapshot fetch fails', () => {
    const { scopeKey, convId } = seedHubDmState({
      locality: 'desktop_local_node',
      messages: []
    })
    useHubConnectionStore.setState((st) => ({
      scopedData: {
        ...st.scopedData,
        [scopeKey]: {
          ...st.scopedData[scopeKey]!,
          snapshotErrorByConversationId: {
            [convId]: '连接服务器失败，无法拉取消息快照'
          }
        }
      }
    }))

    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const errBox = findByTestId(container, 'chat-snapshot-load-error')
    expect(errBox).toBeTruthy()
    expect(errBox!.textContent).toContain('同步会话历史加载失败')
    expect(errBox!.textContent).toContain('连接服务器失败，无法拉取消息快照')
    expect(findByTestId(container, 'retry-load-snapshot-btn')).toBeTruthy()
    expect(findByTestId(container, 'remote-local-dm-history-notice')).toBeUndefined()
    expect(container.textContent).not.toContain('暂无已同步消息')
    expect(container.textContent).not.toContain('暂无消息')
  })

  it('RHEA-902 P2-4: keeps newly opened canonical DM active under server clock lag (-1h) when an earlier syncActiveHub returns stale previews (no previews[0] hijack)', async () => {
    const { hubId, accountId, scopeKey, routeKey } = seedHubDmState({ locality: 'desktop_local_node', messages: [] })
    const oldConvId = 'conv_older_other_dm'
    const newConvId = 'conv_newly_opened_grok_dm'
    const now = Date.now()
    const laggingServerTimeMs = now - 3_600_000 // Server clock 1 hour behind browser!
    const newRoute = { hubId, providerId: 'grok' as const, accountId, botId: 'grok-desktop-1' }

    const oldPreview: HubConversationPreview = {
      conversationId: oldConvId,
      kind: 'dm',
      title: 'Old Bot',
      pinned: false,
      lastVisibleSeq: 3,
      unreadCount: 0,
      lastActivityAtMs: now - 60_000
    }

    let releasePreviews!: (value: Response) => void
    const previewsPending = new Promise<Response>((resolve) => {
      releasePreviews = resolve
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/hub/v1/conversations/previews')) {
          return previewsPending
        }
        if (url.includes('/api/hub/v1/conversations/direct')) {
          return new Response(
            JSON.stringify({
              ok: true,
              created: true,
              deduplicated: false,
              conversation: {
                tenantId: 't-r899',
                accountId,
                conversationId: newConvId,
                kind: 'dm',
                title: 'Grok',
                primaryBotRoute: newRoute,
                createdBy: 'u-owner',
                createdAtMs: laggingServerTimeMs,
                updatedAtMs: laggingServerTimeMs,
                latestSeq: 0,
                participants: []
              },
              data: {
                tenantId: 't-r899',
                accountId,
                conversationId: newConvId,
                kind: 'dm',
                title: 'Grok',
                primaryBotRoute: newRoute,
                createdBy: 'u-owner',
                createdAtMs: laggingServerTimeMs,
                updatedAtMs: laggingServerTimeMs,
                latestSeq: 0,
                participants: []
              }
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (url.includes(`/conversations/${newConvId}/snapshot`)) {
          return new Response(
            JSON.stringify({
              conversation: {
                tenantId: 't-r899',
                accountId,
                conversationId: newConvId,
                kind: 'dm',
                title: 'Grok',
                primaryBotRoute: newRoute,
                createdBy: 'u-owner',
                createdAtMs: laggingServerTimeMs,
                updatedAtMs: laggingServerTimeMs,
                latestSeq: 1,
                participants: []
              },
              resumeCursor: 'cur-new-1',
              messages: [
                {
                  tenantId: 't-r899',
                  messageId: 'm-new-1',
                  conversationId: newConvId,
                  seq: 1,
                  authorId: 'u-owner',
                  authorKind: 'human',
                  authorDeviceId: 'dev-web-1',
                  text: 'Persisted synced message',
                  version: 1,
                  status: 'active',
                  createdAtMs: laggingServerTimeMs,
                  updatedAtMs: laggingServerTimeMs
                }
              ],
              watermark: {
                conversationId: newConvId,
                principalId: 'u-owner',
                lastReadSeq: 1,
                lastDeliveredSeq: 1,
                unreadCount: 0,
                unreadMentionCount: 0,
                updatedAtMs: laggingServerTimeMs
              }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (url.includes('/api/hub/v1/directory/bots')) {
          return new Response(JSON.stringify({ bots: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        if (url.includes('/api/hub/v1/nodes/status')) {
          return new Response(JSON.stringify({ nodes: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        if (url.includes('/api/hub/v1/collaboration/policy')) {
          return new Response(JSON.stringify({ policy: { mode: 'manual' } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        return new Response(
          JSON.stringify({
            items: [],
            data: [],
            bots: [],
            nodes: [],
            contacts: [],
            delegations: [],
            connectors: [],
            runs: [],
            threads: [],
            workspaces: [],
            groups: []
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      })
    )

    // Start an in-flight syncActiveHub
    const syncPromise = useHubConnectionStore.getState().syncActiveHub()

    // While syncActiveHub is waiting on stale /conversations/previews, open the new canonical DM
    // via real openDirectDm() with server updatedAtMs 1 hour behind browser clock!
    const openRes = await useHubConnectionStore.getState().openDirectDm({
      targetRoute: newRoute,
      targetRouteKey: routeKey,
      title: 'Grok'
    })
    expect(openRes.ok).toBe(true)

    // Release stale previews that only know about oldConvId (not newConvId yet)
    releasePreviews(
      new Response(JSON.stringify({ previews: [oldPreview] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    )
    await syncPromise

    const after = useHubConnectionStore.getState().scopedData[scopeKey]!
    expect(after.activeConversationId).toBe(newConvId)
    expect(after.previews.some((p) => p.conversationId === newConvId)).toBe(true)
    expect(after.messagesByConversationId[newConvId]?.map((m) => m.text)).toEqual(['Persisted synced message'])
  })

  it('RHEA-904 P2-1: DEVICE_REVOKED or late snapshot failure after revocation never recreates purged account scope in store or localStorage', async () => {
    const storageMap = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v) },
      removeItem: (k: string) => { storageMap.delete(k) },
      clear: () => { storageMap.clear() },
      key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
      get length() { return storageMap.size }
    }
    Object.defineProperty(window, 'localStorage', { value: fakeStorage, configurable: true })

    // Case 1: fetchConversationSnapshot directly returns 401 DEVICE_REVOKED
    const { scopeKey: scopeKey1, convId: convId1 } = seedHubDmState({ locality: 'desktop_local_node', messages: [] })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({ code: 'DEVICE_REVOKED', errorCode: 'DEVICE_REVOKED', message: 'Device revoked' }),
          { status: 401, headers: { 'Content-Type': 'application/json' } }
        )
      )
    )
    await useHubConnectionStore.getState().selectConversation(convId1)
    expect(useHubConnectionStore.getState().scopedData[scopeKey1]).toBeUndefined()
    for (const val of storageMap.values()) {
      expect(val).not.toContain(scopeKey1)
    }

    // Case 2: revocation purges scope while an in-flight snapshot request is pending, then late failure arrives
    storageMap.clear()
    const { hubId, accountId, scopeKey: scopeKey2, convId: convId2 } = seedHubDmState({
      locality: 'desktop_local_node',
      messages: []
    })
    let failLateSnapshot!: (res: Response) => void
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => await new Promise<Response>((resolve) => { failLateSnapshot = resolve }))
    )
    const pendingSelect = useHubConnectionStore.getState().selectConversation(convId2)
    await Promise.resolve()
    useHubConnectionStore.getState().handleSessionRevoked(hubId, accountId, 'device_revoked')
    expect(useHubConnectionStore.getState().scopedData[scopeKey2]).toBeUndefined()

    failLateSnapshot(
      new Response(JSON.stringify({ code: 'INTERNAL_ERROR', message: 'late 500' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      })
    )
    await pendingSelect
    expect(useHubConnectionStore.getState().scopedData[scopeKey2]).toBeUndefined()
    for (const val of storageMap.values()) {
      expect(val).not.toContain(scopeKey2)
    }
  })

  it('RHEA-904 P2-4: stale earlier snapshot failure does not overwrite newer successful snapshot, and refresh error banner shows above existing messages', async () => {
    const { scopeKey, convId, accountId, route } = seedHubDmState({ locality: 'desktop_local_node', messages: [] })
    const now = Date.now()
    let resolveReq1!: (res: Response) => void
    let resolveReq2!: (res: Response) => void
    let snapCall = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes(`/conversations/${convId}/snapshot`)) {
          snapCall += 1
          if (snapCall === 1) return await new Promise<Response>((r) => { resolveReq1 = r })
          return await new Promise<Response>((r) => { resolveReq2 = r })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      })
    )

    const p1 = useHubConnectionStore.getState().selectConversation(convId)
    const p2 = useHubConnectionStore.getState().selectConversation(convId)
    await Promise.resolve()

    // Newer req2 succeeds FIRST
    resolveReq2(
      new Response(
        JSON.stringify({
          conversation: {
            tenantId: 't-r899',
            accountId,
            conversationId: convId,
            kind: 'dm',
            title: 'Grok',
            primaryBotRoute: route,
            createdBy: 'u-owner',
            createdAtMs: now,
            updatedAtMs: now,
            latestSeq: 1,
            participants: []
          },
          resumeCursor: 'cur-fresh',
          messages: [
            {
              tenantId: 't-r899',
              messageId: 'm-fresh-1',
              conversationId: convId,
              seq: 1,
              authorId: 'u-owner',
              authorKind: 'human',
              authorDeviceId: 'dev-web-1',
              text: 'Fresh synced message',
              version: 1,
              status: 'active',
              createdAtMs: now,
              updatedAtMs: now
            }
          ],
          watermark: {
            conversationId: convId,
            principalId: 'u-owner',
            lastReadSeq: 1,
            lastDeliveredSeq: 1,
            unreadCount: 0,
            unreadMentionCount: 0,
            updatedAtMs: now
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    await p2

    // Earlier req1 fails LATE -> MUST NOT set snapshotErrorByConversationId or clobber req2!
    resolveReq1(
      new Response(JSON.stringify({ code: 'UPSTREAM_ERROR', message: 'stale 500' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      })
    )
    await p1

    const scopedAfterRace = useHubConnectionStore.getState().scopedData[scopeKey]!
    expect(scopedAfterRace.snapshotErrorByConversationId?.[convId]).toBeUndefined()
    expect(scopedAfterRace.messagesByConversationId[convId]?.map((m) => m.text)).toEqual(['Fresh synced message'])

    // When messages already exist and a refresh snapshot fails, show inline top banner + retry without hiding messages
    useHubConnectionStore.setState((st) => ({
      scopedData: {
        ...st.scopedData,
        [scopeKey]: {
          ...st.scopedData[scopeKey]!,
          snapshotErrorByConversationId: { [convId]: '刷新同步快照超时' }
        }
      }
    }))
    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const banner = findByTestId(container, 'chat-snapshot-refresh-error')
    expect(banner).toBeTruthy()
    expect(banner!.textContent).toContain('刷新同步快照超时')
    expect(findByTestId(container, 'retry-refresh-snapshot-btn')).toBeTruthy()
    expect(container.textContent).toContain('Fresh synced message')
  })

  describe('RHEA-906: multi-account revocation, concurrent sync/open snapshot sequencing & sync-path revocation', () => {
    const jsonRes = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

    const flushTicks = async (count = 30) => {
      for (let i = 0; i < count; i++) {
        await new Promise((r) => setTimeout(r, 1))
      }
    }

    const buildSnapPayload = (
      s: ReturnType<typeof seedHubDmState>,
      accountId: string,
      text = 'history'
    ) => ({
      conversation: {
        tenantId: 't-r899',
        accountId,
        conversationId: s.convId,
        kind: 'dm',
        title: 'Grok',
        primaryBotRoute: s.route,
        createdBy: 'u-owner',
        createdAtMs: 1,
        updatedAtMs: 1,
        latestSeq: 1,
        participants: []
      },
      resumeCursor: 'cur-r906-1',
      messages: [
        {
          tenantId: 't-r899',
          messageId: 'm-r906-1',
          conversationId: s.convId,
          seq: 1,
          authorId: 'u-owner',
          authorKind: 'human',
          authorDeviceId: 'dev-1',
          text,
          version: 1,
          status: 'active',
          createdAtMs: 1,
          updatedAtMs: 1
        }
      ],
      watermark: {
        conversationId: s.convId,
        principalId: 'u-owner',
        lastReadSeq: 1,
        lastDeliveredSeq: 1,
        unreadCount: 0,
        unreadMentionCount: 0,
        updatedAtMs: 1
      }
    })

    const stubHubFetch = (
      s: ReturnType<typeof seedHubDmState>,
      onSnapshot: (callNum: number, url: string) => Promise<Response>
    ) => {
      let snapCount = 0
      const now = Date.now()
      const calls: string[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          calls.push(`${init?.method ?? 'GET'} ${url}`)
          if (url.includes('/snapshot')) return await onSnapshot(++snapCount, url)
          if (url.includes('/conversations/previews')) {
            return jsonRes({
              previews: [
                {
                  conversationId: s.convId,
                  kind: 'dm',
                  title: 'Grok',
                  pinned: false,
                  lastVisibleSeq: 1,
                  unreadCount: 3,
                  lastActivityAtMs: now
                }
              ]
            })
          }
          if (url.includes('/directory/bots')) return jsonRes({ bots: [] })
          if (url.includes('/nodes/status')) return jsonRes({ nodes: [] })
          if (url.includes('/collaboration/policy')) return jsonRes({ policy: { mode: 'manual' } })
          return jsonRes({
            ok: true,
            items: [],
            data: [],
            bots: [],
            nodes: [],
            contacts: [],
            delegations: [],
            connectors: [],
            runs: [],
            threads: [],
            workspaces: [],
            groups: [],
            templates: []
          })
        })
      )
      return calls
    }

    it('RHEA-906 P1: account B on the same Hub loads history and restores connected state after account A is revoked', async () => {
      const s = seedHubDmState({ messages: [] })
      useHubConnectionStore.setState((st) => ({
        profiles: st.profiles.map((p) => ({
          ...p,
          accounts: [
            ...p.accounts,
            {
              ...p.accounts[0]!,
              accountId: 'acct-b',
              sessionId: 'sess-b',
              deviceId: 'dev-b'
            }
          ]
        }))
      }))
      stubHubFetch(s, async () => jsonRes(buildSnapPayload(s, 'acct-b', 'account-b-history')))

      useHubConnectionStore.getState().handleSessionRevoked(s.hubId, s.accountId, 'device_revoked')
      useHubConnectionStore.getState().requestSwitchTarget('prof-r899', 'acct-b')
      await flushTicks(60)
      await useHubConnectionStore.getState().syncActiveHub()
      await useHubConnectionStore.getState().selectConversation(s.convId)

      const state = useHubConnectionStore.getState()
      const scopedB = state.scopedData[makeHubScopeKey(s.hubId, 'acct-b')]
      expect(scopedB?.messagesByConversationId[s.convId]?.map((m) => m.text)).toEqual(['account-b-history'])
      expect(state.profiles[0]?.connectionState).toBe('connected')
      expect(state.scopedData[s.scopeKey]).toBeUndefined()
    })

    it('RHEA-906 P2-1: opening the active conversation mid-sync does not abort syncActiveHub tail (restores offline -> connected)', async () => {
      const s = seedHubDmState({ messages: [] })
      useHubConnectionStore.setState((st) => ({
        profiles: st.profiles.map((p) => ({ ...p, connectionState: 'offline' as const }))
      }))
      let releaseSyncSnap!: (res: Response) => void
      stubHubFetch(s, async (n) =>
        n === 1
          ? await new Promise<Response>((resolve) => { releaseSyncSnap = resolve })
          : jsonRes(buildSnapPayload(s, s.accountId, 'clicked-newer-history'))
      )

      const syncPromise = useHubConnectionStore.getState().syncActiveHub()
      await flushTicks(20)
      await useHubConnectionStore.getState().selectConversation(s.convId)
      releaseSyncSnap(jsonRes(buildSnapPayload(s, s.accountId, 'older-sync-history')))
      await syncPromise
      await flushTicks(10)

      expect(useHubConnectionStore.getState().profiles[0]?.connectionState).toBe('connected')
    })

    it('RHEA-906 P2-2: syncActiveHub completing while selectConversation is in flight still clears unreadCount and sends read ack', async () => {
      const s = seedHubDmState({ messages: [] })
      let releaseOpenSnap!: (res: Response) => void
      const calls = stubHubFetch(s, async (n) =>
        n === 1
          ? await new Promise<Response>((resolve) => { releaseOpenSnap = resolve })
          : jsonRes(buildSnapPayload(s, s.accountId, 'sync-history'))
      )

      const selectPromise = useHubConnectionStore.getState().selectConversation(s.convId)
      await flushTicks(5)
      await useHubConnectionStore.getState().syncActiveHub()
      releaseOpenSnap(jsonRes(buildSnapPayload(s, s.accountId, 'open-history')))
      await selectPromise
      await flushTicks(10)

      const preview = useHubConnectionStore.getState().scopedData[s.scopeKey]?.previews[0]
      expect(preview?.unreadCount).toBe(0)
      expect(calls.some((c) => c.startsWith('POST ') && c.includes('/cursor'))).toBe(true)
    })

    it('RHEA-906 P2-3: when a newer snapshot request fails, an earlier request that succeeds afterwards still populates history and clears error', async () => {
      const s = seedHubDmState({ messages: [] })
      let releaseEarlier!: (res: Response) => void
      stubHubFetch(s, async (n) =>
        n === 1
          ? await new Promise<Response>((resolve) => { releaseEarlier = resolve })
          : jsonRes({ code: 'INTERNAL_ERROR', message: 'newer failed' }, 500)
      )

      const earlierPromise = useHubConnectionStore.getState().selectConversation(s.convId)
      await flushTicks(5)
      await useHubConnectionStore.getState().selectConversation(s.convId)
      releaseEarlier(jsonRes(buildSnapPayload(s, s.accountId, 'recovered-earlier-history')))
      await earlierPromise

      const scoped = useHubConnectionStore.getState().scopedData[s.scopeKey]!
      expect(scoped.messagesByConversationId[s.convId]?.map((m) => m.text)).toEqual(['recovered-earlier-history'])
      expect(scoped.snapshotErrorByConversationId?.[s.convId]).toBeUndefined()
    })

    it('RHEA-906 sync-path revocation: syncActiveHub snapshot DEVICE_REVOKED or late 500 after revocation never recreates scope or writes localStorage', async () => {
      const storageMap = new Map<string, string>()
      const fakeStorage = {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => { storageMap.set(k, v) },
        removeItem: (k: string) => { storageMap.delete(k) },
        clear: () => { storageMap.clear() },
        key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
        get length() { return storageMap.size }
      }
      Object.defineProperty(window, 'localStorage', { value: fakeStorage, configurable: true })

      for (const late of [false, true]) {
        storageMap.clear()
        const s = seedHubDmState({ messages: [] })
        let releaseLate!: (res: Response) => void
        stubHubFetch(s, async () =>
          late
            ? await new Promise<Response>((resolve) => { releaseLate = resolve })
            : jsonRes({ code: 'DEVICE_REVOKED', errorCode: 'DEVICE_REVOKED', message: 'Device revoked' }, 401)
        )

        const syncPromise = useHubConnectionStore.getState().syncActiveHub()
        await flushTicks(20)
        if (late) {
          useHubConnectionStore.getState().handleSessionRevoked(s.hubId, s.accountId, 'device_revoked')
          releaseLate(jsonRes({ code: 'INTERNAL_ERROR', message: 'late 500' }, 500))
        }
        await syncPromise

        expect(useHubConnectionStore.getState().scopedData[s.scopeKey]).toBeUndefined()
        for (const val of storageMap.values()) {
          expect(val).not.toContain(s.scopeKey)
        }
      }
    })
  })
})
