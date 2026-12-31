import { testDoc, clickNode, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/components/ui/GrokBotMark', () => ({ GrokBotMark: () => null }))

import type { HubBotDirectoryItem, HubExecutionNodeStatus } from '@shared/hub/types'
import { resolveCanonicalLocalDmTarget, rememberLocalRouteMapping } from '@/lib/botRouteMapping'
import { InspectorProtocolCard } from '@/components/info/SecurityVaultCard'
import { syncLocalNode } from '@/services/localNodeAccess'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { usePrefsStore } from '@/store/prefsStore'
import { BotDetailDrawer } from './BotDetailDrawer'

const HUB_ID = 'hub-synth'
const ACCOUNT_ID = 'acct-owner'
const GROK_ROUTE_KEY = `${HUB_ID}::grok::${ACCOUNT_ID}::desktop-grok-1`

function makeGrokHubBot(overrides: Partial<HubBotDirectoryItem> = {}): HubBotDirectoryItem {
  return {
    route: {
      hubId: HUB_ID,
      providerId: 'grok',
      accountId: ACCOUNT_ID,
      botId: 'desktop-grok-1'
    },
    routeKey: GROK_ROUTE_KEY,
    tenantId: 'tenant-1',
    displayName: 'Grok 助手',
    accountAlias: 'owner@example.com',
    providerId: 'grok',
    collaborationMode: 'isolated_account',
    locality: 'desktop_local_node',
    executionNodeId: 'node-mac-1',
    onlineStatus: 'online',
    connectorState: 'ready',
    visibilityScope: 'owner_only',
    mainSessionDirectDmAuthorized: false,
    mainSessionAuthVersion: 0,
    isolatedFreshSessionSupported: false,
    capabilities: ['search'],
    acceptsDelegation: false,
    enabled: true,
    disambiguationLabel: 'Grok 助手',
    ...overrides
  }
}

const ONLINE_NODE: HubExecutionNodeStatus = {
  hubId: HUB_ID,
  tenantId: 'tenant-1',
  nodeId: 'node-mac-1',
  accountId: ACCOUNT_ID,
  ownerId: 'usr-1',
  displayName: 'MacBook Pro',
  platform: 'mac',
  status: 'online',
  exposedBotKeys: [],
  directDmBotKeys: [],
  mainSessionDirectDmBotKeys: [GROK_ROUTE_KEY],
  lastHeartbeatAtMs: Date.now()
}

const mounted: Array<{ unmount(): void }> = []
const originalLocale = usePrefsStore.getState().locale

function mount(el: ReturnType<typeof createElement>) {
  const host = testDoc.createElement('div')
  testDoc.body.appendChild(host)
  const root: Root = createRoot(host as unknown as Element)
  act(() => {
    root.render(el)
  })
  mounted.push({
    unmount() {
      act(() => root.unmount())
      if (host.parentNode) host.parentNode.removeChild(host)
    }
  })
  return host
}

function seedHubState(bot: HubBotDirectoryItem, nodes: HubExecutionNodeStatus[] = [ONLINE_NODE]) {
  const scopeKey = `${HUB_ID}::${ACCOUNT_ID}`
  const now = Date.now()
  useHubConnectionStore.setState({
    profiles: [
      {
        id: 'prof-main-ui',
        displayName: 'Synth Hub',
        endpointUrl: 'https://hub.synth.invalid',
        wsUrl: 'wss://hub.synth.invalid/ws',
        hubId: HUB_ID,
        hubVersion: '1',
        protocolVersion: '1',
        minClientVersion: null,
        compatibility: null,
        latencyMs: 1,
        serverTimeMs: now,
        clockOffsetMs: 0,
        tlsEnabled: true,
        connectionState: 'connected',
        lastError: null,
        lastProbedAtMs: now,
        accounts: [
          {
            accountId: ACCOUNT_ID,
            tenantId: 'tenant-1',
            ownerId: 'usr-1',
            deviceId: 'dev-mac-1',
            deviceName: 'MacBook Pro',
            deviceKeyFingerprint: 'fp',
            sessionId: 'sess-1',
            accessToken: 'tok-1',
            refreshToken: 'ref-1',
            accessExpiresAtMs: now + 3_600_000,
            refreshExpiresAtMs: now + 86_400_000,
            scopes: ['sync:write'],
            pairedAtMs: now
          }
        ]
      }
    ],
    activeProfileId: 'prof-main-ui',
    activeAccountId: ACCOUNT_ID,
    wsStatus: 'connected',
    scopedData: {
      [scopeKey]: {
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        previews: [],
        conversationsById: {},
        messagesByConversationId: {},
        cursorsByConversationId: {},
        bots: [bot],
        nodes,
        policy: null,
        workspaceContacts: [],
        delegations: [],
        offlineOutbox: [],
        activeConversationId: null,
        lastCollaborationImpact: null,
        offlineNodeAlert: null,
        lastSyncedAtMs: Date.now()
      }
    }
  })
}

afterEach(() => {
  while (mounted.length) mounted.pop()!.unmount()
  delete (globalThis.window as { botark?: unknown } | undefined)?.botark
  usePrefsStore.setState({ locale: originalLocale })
})

describe('Scheme B PR-2 UI, canonical convergence & native thread link regression (RHEA-937)', () => {
  it('resolveCanonicalLocalDmTarget keeps unauthorized Grok local and converges authorized owner_only Grok on Mac & Web', () => {
    const unauthorized = makeGrokHubBot({ mainSessionDirectDmAuthorized: false })
    expect(
      resolveCanonicalLocalDmTarget({
        mappedRouteKey: GROK_ROUTE_KEY,
        hubAccountId: ACCOUNT_ID,
        hubBots: [unauthorized],
        hubConnected: true
      })
    ).toBeNull()

    const shared = makeGrokHubBot({
      mainSessionDirectDmAuthorized: true,
      visibilityScope: 'shared_workspace'
    })
    expect(
      resolveCanonicalLocalDmTarget({
        mappedRouteKey: GROK_ROUTE_KEY,
        hubAccountId: ACCOUNT_ID,
        hubBots: [shared],
        hubConnected: true
      })
    ).toBeNull()

    const authorized = makeGrokHubBot({
      mainSessionDirectDmAuthorized: true,
      visibilityScope: 'owner_only'
    })
    expect(
      resolveCanonicalLocalDmTarget({
        mappedRouteKey: GROK_ROUTE_KEY,
        hubAccountId: ACCOUNT_ID,
        hubBots: [authorized],
        hubConnected: true
      })?.routeKey
    ).toBe(GROK_ROUTE_KEY)
  })

  it('Desktop BotDetailDrawer shows inline confirmation (all 3 disclosures), preserves native thread link, and supports revoke', () => {
    usePrefsStore.setState({ locale: 'zh' })
    const bot = makeGrokHubBot({ mainSessionDirectDmAuthorized: false })
    seedHubState(bot)
    ;(globalThis.window as { botark?: unknown }).botark = {
      executionNode: {
        beginMainSessionGrant: vi.fn(),
        confirmMainSessionGrant: vi.fn(),
        revokeMainSessionGrant: vi.fn()
      }
    }

    const localBot = {
      id: 'local-grok-1',
      name: 'Grok 助手',
      platformId: 'grok' as const,
      activeAccountId: 'acc-local-1',
      accountIds: ['acc-local-1'],
      selectedAgentId: 'agent_synth_42'
    }

    const host = mount(
      createElement(BotDetailDrawer, {
        hubBot: bot,
        localBot: localBot as never,
        nodes: [ONLINE_NODE],
        connected: true,
        onClose: vi.fn()
      })
    )

    // Peer check #1: Native official thread deep-link MUST stay present and intact!
    const officialLinks = findAll(
      host,
      (n) => n.tagName === 'A' && n.getAttribute('href') === 'https://x.ai/bot'
    )
    expect(officialLinks).toHaveLength(1)
    expect(officialLinks[0]?.textContent).toContain('打开官网')

    // Orthogonal capability rows shown cleanly
    const overview = findByTestId(host, 'bot-detail-overview')
    expect(overview?.textContent).toContain('主会话跨端直聊')
    expect(overview?.textContent).toContain('未开启')
    expect(overview?.textContent).toContain('平台暂不支持（不用于群聊与自动协作）')

    // Clicking enable opens inline confirmation ABOVE action bar (zero nested modal)
    const enableBtn = findByTestId(host, 'main-session-auth-enable-btn')
    expect(enableBtn).toBeDefined()
    act(() => {
      clickNode(enableBtn!)
    })

    const confirmBlock = findByTestId(host, 'main-session-auth-confirm')
    expect(confirmBlock).toBeDefined()
    expect(confirmBlock?.textContent).toContain('官方主会话')
    expect(confirmBlock?.textContent).toContain('已有本机历史不会上传')
    expect(confirmBlock?.textContent).toContain('仅限本人手动发送')
    expect(findAll(host, (n) => n.getAttribute('role') === 'dialog')).toHaveLength(0)
  })

  it('Web BotDetailDrawer CANNOT enable main-session auth (hints Mac) but CAN revoke when enabled, keeping native thread link', () => {
    usePrefsStore.setState({ locale: 'zh' })
    // 1. Web + OFF -> no enable button, shows Mac hint
    const offBot = makeGrokHubBot({ mainSessionDirectDmAuthorized: false })
    seedHubState(offBot)
    const webOffHost = mount(
      createElement(BotDetailDrawer, {
        hubBot: offBot,
        nodes: [ONLINE_NODE],
        connected: true,
        onClose: vi.fn()
      })
    )
    expect(findByTestId(webOffHost, 'main-session-auth-enable-btn')).toBeUndefined()
    expect(findByTestId(webOffHost, 'main-session-auth-web-hint')?.textContent).toContain('Mac 桌面端')
    expect(
      findAll(webOffHost, (n) => n.tagName === 'A' && n.getAttribute('href') === 'https://x.ai/bot')
    ).toHaveLength(1)

    // 2. Web + ON -> revoke button available
    const onBot = makeGrokHubBot({ mainSessionDirectDmAuthorized: true, mainSessionAuthVersion: 2 })
    seedHubState(onBot)
    const webOnHost = mount(
      createElement(BotDetailDrawer, {
        hubBot: onBot,
        nodes: [ONLINE_NODE],
        connected: true,
        onClose: vi.fn()
      })
    )
    expect(findByTestId(webOnHost, 'main-session-auth-revoke-btn')).toBeDefined()
    expect(findByTestId(webOnHost, 'bot-detail-overview')?.textContent).toContain('已开启（原主会话）')
    expect(
      findAll(webOnHost, (n) => n.tagName === 'A' && n.getAttribute('href') === 'https://x.ai/bot')
    ).toHaveLength(1)
  })

  it('syncLocalNode never places Grok in exposedBotKeys/directDmBotKeys and advertises mainSessionDirectDmBotKeys ONLY when confirmed', async () => {
    const configure = vi.fn(async (cfg) => ({
      enabled: true,
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      namespaceKey: `${HUB_ID}::${ACCOUNT_ID}` as const,
      nodeId: cfg.nodeId ?? 'node-1',
      displayName: 'BotArk Desktop',
      platform: 'mac' as const,
      status: 'online' as const,
      catalogBotKeys: cfg.catalogBotKeys ?? [],
      exposedBotKeys: cfg.exposedBotKeys ?? [],
      directDmBotKeys: cfg.directDmBotKeys ?? [],
      mainSessionDirectDmBotKeys: cfg.mainSessionDirectDmBotKeys ?? [],
      authorizedWorkspaceRoots: [],
      relayActive: true,
      lastHeartbeatAtMs: Date.now(),
      legacyLanIndependent: true as const
    }))

    const bridge = {
      getStatus: vi.fn(async () => ({
        enabled: false,
        hubId: null,
        accountId: null,
        namespaceKey: null,
        nodeId: 'node-0',
        displayName: 'BotArk Desktop',
        platform: 'mac' as const,
        status: 'offline' as const,
        catalogBotKeys: [],
        exposedBotKeys: [],
        directDmBotKeys: [],
        mainSessionDirectDmBotKeys: [],
        authorizedWorkspaceRoots: [],
        relayActive: false,
        lastHeartbeatAtMs: null,
        legacyLanIndependent: true as const
      })),
      configure,
      heartbeatNow: vi.fn(),
      setOffline: vi.fn(),
      onStatusChanged: () => () => {},
      reconcileMainSessionGrants: vi.fn(async ({ hubBots }) => ({
        confirmedRouteKeys: hubBots
          .filter((b: HubBotDirectoryItem) => b.mainSessionDirectDmAuthorized)
          .map((b: HubBotDirectoryItem) => b.routeKey),
        revokedRouteKeys: [],
        needsHubRevokeRouteKeys: []
      }))
    }

    const { localRoutes } = await import('@/services/localNodeAccess')
    const grants = [
      {
        localAccountId: 'loc-grok-1',
        botId: 'b-grok-1',
        displayName: 'Grok 助手',
        providerId: 'grok' as const,
        selectedAgentId: 'agent_synth_42',
        connectorState: 'ready' as const
      }
    ]
    const computed = await localRoutes(HUB_ID, ACCOUNT_ID, 'dev-mac-1', grants)
    const computedRouteKey = computed.routes[0]!.routeKey

    // Unauthorized Grok -> zero mainSessionDirectDmBotKeys, zero directDmBotKeys, zero exposedBotKeys
    await syncLocalNode(
      bridge as never,
      { endpointUrl: 'http://127.0.0.1:8788', accessToken: 'tok' } as never,
      HUB_ID,
      ACCOUNT_ID,
      'dev-mac-1',
      grants,
      () => true,
      {
        publish: false,
        directory: [
          makeGrokHubBot({
            route: {
              hubId: HUB_ID,
              providerId: 'grok',
              accountId: ACCOUNT_ID,
              botId: computed.routes[0]!.botId
            },
            routeKey: computedRouteKey,
            executionNodeId: computed.nodeId,
            mainSessionDirectDmAuthorized: false
          })
        ]
      }
    )

    expect(configure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        exposedBotKeys: [],
        directDmBotKeys: [],
        mainSessionDirectDmBotKeys: []
      })
    )

    // Authorized owner_only Grok -> appears ONLY in mainSessionDirectDmBotKeys (NEVER exposedBotKeys/directDmBotKeys!)
    await syncLocalNode(
      bridge as never,
      { endpointUrl: 'http://127.0.0.1:8788', accessToken: 'tok' } as never,
      HUB_ID,
      ACCOUNT_ID,
      'dev-mac-1',
      grants,
      () => true,
      {
        publish: false,
        directory: [
          makeGrokHubBot({
            route: {
              hubId: HUB_ID,
              providerId: 'grok',
              accountId: ACCOUNT_ID,
              botId: computed.routes[0]!.botId
            },
            routeKey: computedRouteKey,
            executionNodeId: computed.nodeId,
            mainSessionDirectDmAuthorized: true,
            mainSessionAuthVersion: 1
          })
        ]
      }
    )

    expect(configure).toHaveBeenLastCalledWith(
      expect.objectContaining({
        exposedBotKeys: [],
        directDmBotKeys: [],
        mainSessionDirectDmBotKeys: [computedRouteKey]
      })
    )
  })

  it('RHEA-926 P2-4: editMessage cancels stale queued_offline relay job so reconnecting never sends old text', async () => {
    const scopeKey = `${HUB_ID}::${ACCOUNT_ID}`
    const convId = 'conv-offline-edit'
    const msgId = 'msg-queued-1'
    const jobId = 'job-offline-1'
    const now = Date.now()
    const fetchCalls: Array<{ url: string; method: string }> = []
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      fetchCalls.push({ url, method })
      if (url.includes(`/messages/${msgId}`) && method === 'PATCH') {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              messageId: msgId,
              conversationId: convId,
              seq: 1,
              version: 2,
              authorId: 'usr-1',
              authorKind: 'human',
              text: 'Edited new text',
              status: 'active',
              createdAtMs: now,
              updatedAtMs: now + 100
            }
          }),
          { status: 200 }
        )
      }
      if (url.includes(`/relay-jobs/${jobId}/cancel`) && method === 'POST') {
        return new Response(
          JSON.stringify({ ok: true, state: 'cancelled', cancellationOutcome: 'queued_cancelled' }),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    useHubConnectionStore.setState({
      profiles: [
        {
          id: 'p-edit',
          displayName: 'Hub',
          endpointUrl: 'https://hub.synth.invalid',
          wsUrl: 'wss://hub.synth.invalid/ws',
          hubId: HUB_ID,
          hubVersion: '1',
          protocolVersion: '1',
          minClientVersion: null,
          compatibility: null,
          latencyMs: 1,
          serverTimeMs: now,
          clockOffsetMs: 0,
          tlsEnabled: true,
          connectionState: 'connected',
          lastError: null,
          lastProbedAtMs: now,
          accounts: [
            {
              accountId: ACCOUNT_ID,
              tenantId: 'tenant-1',
              ownerId: 'usr-1',
              deviceId: 'dev-1',
              deviceName: 'Web',
              deviceKeyFingerprint: 'fp',
              sessionId: 'sess-1',
              accessToken: 'tok-1',
              refreshToken: 'ref-1',
              accessExpiresAtMs: now + 3_600_000,
              refreshExpiresAtMs: now + 86_400_000,
              scopes: ['sync:write'],
              pairedAtMs: now
            }
          ]
        }
      ],
      activeProfileId: 'p-edit',
      activeAccountId: ACCOUNT_ID,
      wsStatus: 'connected',
      scopedData: {
        [scopeKey]: {
          hubId: HUB_ID,
          accountId: ACCOUNT_ID,
          previews: [],
          conversationsById: {},
          messagesByConversationId: {
            [convId]: [
              {
                messageId: msgId,
                conversationId: convId,
                seq: 1,
                version: 1,
                authorId: 'usr-1',
                authorKind: 'human',
                text: 'Old queued text',
                status: 'active',
                createdAtMs: now,
                updatedAtMs: now
              } as never
            ]
          },
          directDmRelayJobsByConversationId: {
            [convId]: [
              {
                jobId,
                conversationId: convId,
                sourceMessageId: msgId,
                targetRouteKey: GROK_ROUTE_KEY,
                state: 'queued_offline',
                createdAtMs: now,
                promptPreview: 'Old queued text'
              }
            ]
          },
          cursorsByConversationId: {},
          bots: [makeGrokHubBot({ mainSessionDirectDmAuthorized: true, mainSessionAuthVersion: 1 })],
          nodes: [],
          policy: null,
          workspaceContacts: [],
          delegations: [],
          offlineOutbox: [],
          activeConversationId: convId,
          lastCollaborationImpact: null,
          offlineNodeAlert: null,
          lastSyncedAtMs: now
        }
      }
    })

    try {
      const ok = await useHubConnectionStore.getState().editMessage(convId, msgId, 'Edited new text', 1)
      expect(ok).toBe(true)
      expect(fetchCalls.some((c) => c.url.includes(`/relay-jobs/${jobId}/cancel`) && c.method === 'POST')).toBe(true)
      const jobs =
        useHubConnectionStore.getState().scopedData[scopeKey]?.directDmRelayJobsByConversationId?.[convId] ?? []
      expect(jobs[0]?.state).toBe('cancelled')
      expect(jobs[0]?.cancellationOutcome).toBe('queued_cancelled')
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('Gap 3: SecurityVaultCard surfaces error on StartFresh ok:false and hides New conversation when main-session direct DM is authorized', async () => {
    const scopeKey = `${HUB_ID}::${ACCOUNT_ID}`
    const localBot = {
      id: 'local-grok-sec',
      name: 'Grok 助手',
      emoji: '',
      description: '',
      platformId: 'grok' as const,
      groupId: 'g1',
      activeAccountId: 'acc-1',
      accountIds: ['acc-1'],
      selectedAgentId: 'agent_synth_42',
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }
    rememberLocalRouteMapping(scopeKey, new Map([[localBot.id, GROK_ROUTE_KEY]]))
    useBotStore.setState({ bots: [localBot], accounts: {} })

    // 1. Unauthorized -> button shown, and clicking when RPC returns ok:false surfaces error without calling setSelectedAgent
    seedHubState(makeGrokHubBot({ mainSessionDirectDmAuthorized: false }))
    const setSelectedAgentSpy = vi.fn()
    useBotStore.setState({ setSelectedAgent: setSelectedAgentSpy })
    const rpcSpy = vi.fn(async () => ({ ok: false, status: 400, message: 'Reset is not available' }))
    ;(globalThis.window as { electron?: unknown }).electron = { grok: { rpc: rpcSpy } }

    const hostUnauth = mount(
      createElement(InspectorProtocolCard, {
        bot: localBot,
        activeTab: 'overview',
        onSelectTab: vi.fn()
      })
    )
    const buttons = findAll(hostUnauth, (n) => n.tagName === 'BUTTON')
    const newConvBtn = buttons.find((b) => b.textContent.includes('New conversation') || b.textContent.includes('新对话'))
    expect(newConvBtn).toBeDefined()
    await act(async () => {
      clickNode(newConvBtn!)
      await Promise.resolve()
    })
    expect(rpcSpy).toHaveBeenCalledTimes(1)
    expect(setSelectedAgentSpy).not.toHaveBeenCalled()
    expect(findByTestId(hostUnauth, 'grok-fresh-chat-error')?.textContent).toContain('Reset is not available')

    // 2. Authorized main-session direct DM -> "New conversation" button hidden!
    seedHubState(makeGrokHubBot({ mainSessionDirectDmAuthorized: true, mainSessionAuthVersion: 1 }))
    const hostAuth = mount(
      createElement(InspectorProtocolCard, {
        bot: localBot,
        activeTab: 'overview',
        onSelectTab: vi.fn()
      })
    )
    const authButtons = findAll(hostAuth, (n) => n.tagName === 'BUTTON')
    expect(
      authButtons.find((b) => b.textContent.includes('New conversation') || b.textContent.includes('新对话'))
    ).toBeUndefined()
    delete (globalThis.window as { electron?: unknown }).electron
  })

  it('RHEA-941 P1-E real-store E2E: Desktop offline revoke preserves authoritative scope.bots, persists pendingHubRevoke in real RelayMainSessionGrantStore, and syncLocalNode retries PATCH before clearing', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { RelayMainSessionGrantStore } = await import('../../../../main/desktopServer/relayMainSessionGrantStore')
    const { localRoutes } = await import('@/services/localNodeAccess')

    const dir = mkdtempSync(join(tmpdir(), 'botark-p1e-real-store-'))
    const realGrantStore = new RelayMainSessionGrantStore({ userDataDir: dir })

    const grants = [
      {
        localAccountId: 'loc-grok-p1e',
        botId: 'b-grok-p1e',
        displayName: 'Grok 助手',
        providerId: 'grok' as const,
        selectedAgentId: 'agent_synth_42',
        connectorState: 'ready' as const
      }
    ]
    const computed = await localRoutes(HUB_ID, ACCOUNT_ID, 'dev-mac-1', grants)
    const realRouteKey = computed.routes[0]!.routeKey
    const realBotId = computed.routes[0]!.botId

    // 1. Seed real RelayMainSessionGrantStore with confirmed authVersion=1
    realGrantStore.beginGrant({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      routeKey: realRouteKey,
      localAccountId: 'loc-grok-p1e',
      agentId: 'agent_synth_42',
      authorizedByDeviceId: 'dev-mac-1'
    })
    realGrantStore.confirmGrant({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      routeKey: realRouteKey,
      authVersion: 1
    })

    const hubBotOn = makeGrokHubBot({
      route: { hubId: HUB_ID, providerId: 'grok', accountId: ACCOUNT_ID, botId: realBotId },
      routeKey: realRouteKey,
      executionNodeId: computed.nodeId,
      mainSessionDirectDmAuthorized: true,
      mainSessionAuthVersion: 1
    })
    seedHubState(hubBotOn)

    const localBindings = new Map([
      [
        realRouteKey,
        { routeKey: realRouteKey, localAccountId: 'loc-grok-p1e', selectedAgentId: 'agent_synth_42' }
      ]
    ])

    const realBridge = {
      getStatus: vi.fn(async () => ({
        enabled: true,
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        namespaceKey: `${HUB_ID}::${ACCOUNT_ID}` as const,
        nodeId: computed.nodeId,
        displayName: 'BotArk Desktop',
        platform: 'mac' as const,
        status: 'online' as const,
        catalogBotKeys: [realRouteKey],
        exposedBotKeys: [],
        directDmBotKeys: [],
        mainSessionDirectDmBotKeys: [realRouteKey],
        authorizedWorkspaceRoots: [],
        relayActive: true,
        lastHeartbeatAtMs: Date.now(),
        legacyLanIndependent: true as const
      })),
      configure: vi.fn(async (cfg) => ({
        enabled: true,
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        namespaceKey: `${HUB_ID}::${ACCOUNT_ID}` as const,
        nodeId: cfg.nodeId ?? computed.nodeId,
        displayName: 'BotArk Desktop',
        platform: 'mac' as const,
        status: 'online' as const,
        catalogBotKeys: cfg.catalogBotKeys ?? [],
        exposedBotKeys: cfg.exposedBotKeys ?? [],
        directDmBotKeys: cfg.directDmBotKeys ?? [],
        mainSessionDirectDmBotKeys: cfg.mainSessionDirectDmBotKeys ?? [],
        authorizedWorkspaceRoots: [],
        relayActive: true,
        lastHeartbeatAtMs: Date.now(),
        legacyLanIndependent: true as const
      })),
      heartbeatNow: vi.fn(),
      setOffline: vi.fn(),
      onStatusChanged: () => () => {},
      beginMainSessionGrant: vi.fn(async (input) => realGrantStore.beginGrant(input)),
      confirmMainSessionGrant: vi.fn(async (input) => realGrantStore.confirmGrant(input)),
      revokeMainSessionGrant: vi.fn(async (input) =>
        realGrantStore.revokeGrant(input.hubId, input.accountId, input.routeKey, {
          markPendingHubRevoke: input.markPendingHubRevoke,
          baseAuthVersion: input.baseAuthVersion
        })
      ),
      reconcileMainSessionGrants: vi.fn(async (input) =>
        realGrantStore.reconcileWithHubSnapshot({
          hubId: input.hubId,
          accountId: input.accountId,
          hubBots: input.hubBots,
          localBindingsByRouteKey: localBindings,
          clearedHubRevokeRouteKeys: input.clearedHubRevokeRouteKeys
        })
      )
    }
    ;(globalThis.window as { botark?: unknown }).botark = { executionNode: realBridge }

    try {
      // Drawer keeps revoke button enabled on Desktop even when `connected: false`!
      const hostOffline = mount(
        createElement(BotDetailDrawer, {
          hubBot: hubBotOn,
          connected: false,
          onClose: vi.fn()
        })
      )
      const revokeBtn = findByTestId(hostOffline, 'main-session-auth-revoke-btn')
      expect(revokeBtn).toBeDefined()
      expect(revokeBtn?.getAttribute('disabled')).toBeNull()

      // 2. Hub PATCH fails (network offline) -> local store revokes FIRST & persists pendingHubRevoke
      const fetchFail = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network offline'))
      let res: Awaited<ReturnType<ReturnType<typeof useHubConnectionStore.getState>['setMainSessionDirectDmAuth']>>
      try {
        res = await useHubConnectionStore.getState().setMainSessionDirectDmAuth(realRouteKey, false)
      } finally {
        fetchFail.mockRestore()
      }

      expect(res.ok).toBe(true)
      expect(res.pendingHubSync).toBe(true)
      expect(res.notice).toContain('本机已停止')

      // CRITICAL RHEA-941 P1-E ASSERTIONS:
      // a) Real RelayMainSessionGrantStore revoked local grant AND persisted pendingHubRevoke(baseAuthVersion=1)
      expect(realGrantStore.hasGrantForRoute(HUB_ID, ACCOUNT_ID, realRouteKey)).toBe(false)
      expect(realGrantStore.listPendingHubRevokesForScope(HUB_ID, ACCOUNT_ID)).toEqual([
        expect.objectContaining({ routeKey: realRouteKey, baseAuthVersion: 1 })
      ])
      // b) Authoritative `scope.bots` MUST NOT be optimistically mutated to false before Hub confirms!
      const scopeAfterFail = useHubConnectionStore.getState().getActiveScopedData()
      expect(scopeAfterFail?.bots.find((b) => b.routeKey === realRouteKey)?.mainSessionDirectDmAuthorized).toBe(true)
      // c) Local pending marker IS set separately and BotDetailDrawer reflects local-pending state!
      expect(scopeAfterFail?.pendingMainSessionRevokeByRouteKey?.[realRouteKey]).toBe(true)
      const hostPending = mount(
        createElement(BotDetailDrawer, {
          hubBot: hubBotOn,
          connected: false,
          onClose: vi.fn()
        })
      )
      expect(findByTestId(hostPending, 'main-session-auth-pending-revoke')?.textContent).toContain('服务器撤权待同步')

      // 3. Reconnect & run real syncLocalNode with Hub STILL reporting authorized=true (v1) while PATCH now succeeds (200, v2)!
      const patchPayloads: Array<Record<string, unknown>> = []
      const fetchRecover = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input)
        if ((init?.method ?? 'GET').toUpperCase() === 'PATCH' && url.includes('/directory/bots/')) {
          patchPayloads.push(JSON.parse(String(init?.body ?? '{}')))
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                ...hubBotOn,
                mainSessionDirectDmAuthorized: false,
                mainSessionAuthVersion: 2
              }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      })

      try {
        await syncLocalNode(
          realBridge as never,
          { endpointUrl: 'https://hub.synth.invalid', accessToken: 'tok-1' } as never,
          HUB_ID,
          ACCOUNT_ID,
          'dev-mac-1',
          grants,
          () => true,
          {
            publish: false,
            directory: [hubBotOn]
          }
        )
      } finally {
        fetchRecover.mockRestore()
      }

      // Real PATCH { mainSessionDirectDmAuthorized: false } WAS automatically retried!
      expect(patchPayloads).toContainEqual(expect.objectContaining({ mainSessionDirectDmAuthorized: false }))
      // ONLY AFTER real PATCH succeeded is pendingHubRevokes cleared in real RelayMainSessionGrantStore!
      expect(realGrantStore.listPendingHubRevokesForScope(HUB_ID, ACCOUNT_ID)).toEqual([])
      expect(realBridge.configure).toHaveBeenLastCalledWith(
        expect.objectContaining({ mainSessionDirectDmBotKeys: [] })
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('RHEA-942 P1 real-store E2E: publish-mode syncLocalNode returning only new Bot B NEVER deletes Bot A grant, aborts Bot A, or clears Bot A pendingHubRevokes', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { RelayMainSessionGrantStore } = await import('../../../../main/desktopServer/relayMainSessionGrantStore')
    const { localRoutes } = await import('@/services/localNodeAccess')

    const dir = mkdtempSync(join(tmpdir(), 'botark-rhea942-p1-publish-'))
    const realGrantStore = new RelayMainSessionGrantStore({ userDataDir: dir })

    const grantA = {
      localAccountId: 'loc-grok-a',
      botId: 'b-grok-a',
      displayName: 'Grok A',
      providerId: 'grok' as const,
      selectedAgentId: 'agent_a',
      connectorState: 'ready' as const
    }
    const grantB = {
      localAccountId: 'loc-grok-b',
      botId: 'b-grok-b',
      displayName: 'Grok B (New)',
      providerId: 'grok' as const,
      selectedAgentId: 'agent_b',
      connectorState: 'ready' as const
    }
    const computedAll = await localRoutes(HUB_ID, ACCOUNT_ID, 'dev-mac-1', [grantA, grantB])
    const routeA = computedAll.routes[0]!.routeKey
    const botIdA = computedAll.routes[0]!.botId
    const routeB = computedAll.routes[1]!.routeKey
    const botIdB = computedAll.routes[1]!.botId

    const hubBotA = makeGrokHubBot({
      route: { hubId: HUB_ID, providerId: 'grok', accountId: ACCOUNT_ID, botId: botIdA },
      routeKey: routeA,
      executionNodeId: computedAll.nodeId,
      mainSessionDirectDmAuthorized: true,
      mainSessionAuthVersion: 1
    })
    const hubBotB = makeGrokHubBot({
      route: { hubId: HUB_ID, providerId: 'grok', accountId: ACCOUNT_ID, botId: botIdB },
      routeKey: routeB,
      executionNodeId: computedAll.nodeId,
      mainSessionDirectDmAuthorized: false,
      mainSessionAuthVersion: 0
    })

    const localBindings = new Map([
      [routeA, { routeKey: routeA, localAccountId: 'loc-grok-a', selectedAgentId: 'agent_a' }],
      [routeB, { routeKey: routeB, localAccountId: 'loc-grok-b', selectedAgentId: 'agent_b' }]
    ])

    const revokedCallbackRoutes: string[] = []
    let currentMainKeys: string[] = [routeA]
    const realBridge = {
      getStatus: vi.fn(async () => ({
        enabled: true,
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        namespaceKey: `${HUB_ID}::${ACCOUNT_ID}` as const,
        nodeId: computedAll.nodeId,
        displayName: 'BotArk Desktop',
        platform: 'mac' as const,
        status: 'online' as const,
        catalogBotKeys: [routeA],
        exposedBotKeys: [],
        directDmBotKeys: [],
        mainSessionDirectDmBotKeys: [...currentMainKeys],
        authorizedWorkspaceRoots: [],
        relayActive: true,
        lastHeartbeatAtMs: Date.now(),
        legacyLanIndependent: true as const
      })),
      configure: vi.fn(async (cfg) => {
        currentMainKeys = [...(cfg.mainSessionDirectDmBotKeys ?? [])]
        return {
          enabled: true,
          hubId: HUB_ID,
          accountId: ACCOUNT_ID,
          namespaceKey: `${HUB_ID}::${ACCOUNT_ID}` as const,
          nodeId: cfg.nodeId ?? computedAll.nodeId,
          displayName: 'BotArk Desktop',
          platform: 'mac' as const,
          status: 'online' as const,
          catalogBotKeys: cfg.catalogBotKeys ?? [],
          exposedBotKeys: cfg.exposedBotKeys ?? [],
          directDmBotKeys: cfg.directDmBotKeys ?? [],
          mainSessionDirectDmBotKeys: [...currentMainKeys],
          authorizedWorkspaceRoots: [],
          relayActive: true,
          lastHeartbeatAtMs: Date.now(),
          legacyLanIndependent: true as const
        }
      }),
      heartbeatNow: vi.fn(),
      setOffline: vi.fn(),
      onStatusChanged: () => () => {},
      listMainSessionGrants: vi.fn(async (input) =>
        realGrantStore.listGrantsForScope(input.hubId, input.accountId)
      ),
      reconcileMainSessionGrants: vi.fn(async (input) => {
        const res = realGrantStore.reconcileWithHubSnapshot({
          hubId: input.hubId,
          accountId: input.accountId,
          hubBots: input.hubBots,
          localBindingsByRouteKey: localBindings,
          clearedHubRevokeRouteKeys: input.clearedHubRevokeRouteKeys
        })
        for (const rk of res.revokedRouteKeys) {
          revokedCallbackRoutes.push(rk)
        }
        return res
      })
    }

    const patchPayloads: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'POST' && url.includes('/directory/bots')) {
        // Real Rust Hub batch registration returns ONLY the newly registered Bot B subset!
        return new Response(JSON.stringify({ ok: true, bots: [hubBotB], failedCount: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      if (method === 'PATCH' && url.includes('/directory/bots/')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        patchPayloads.push({ url, body })
        return new Response(
          JSON.stringify({
            ok: true,
            data: { ...hubBotA, mainSessionDirectDmAuthorized: false, mainSessionAuthVersion: 2 }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    try {
      // Scenario 1: Bot A is authorized & confirmed -> publish ONLY new Bot B -> Bot A MUST stay intact!
      realGrantStore.beginGrant({
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        routeKey: routeA,
        localAccountId: 'loc-grok-a',
        agentId: 'agent_a',
        authorizedByDeviceId: 'dev-mac-1'
      })
      realGrantStore.confirmGrant({ hubId: HUB_ID, accountId: ACCOUNT_ID, routeKey: routeA, authVersion: 1 })

      await syncLocalNode(
        realBridge as never,
        { endpointUrl: 'https://hub.synth.invalid', accessToken: 'tok-1' } as never,
        HUB_ID,
        ACCOUNT_ID,
        'dev-mac-1',
        [grantB],
        () => true,
        { publish: true }
      )

      expect(
        realGrantStore.hasAuthorizedMainSession({
          hubId: HUB_ID,
          accountId: ACCOUNT_ID,
          routeKey: routeA,
          localAccountId: 'loc-grok-a',
          agentId: 'agent_a'
        })
      ).toBe(true)
      expect(revokedCallbackRoutes).toEqual([])
      expect(currentMainKeys).toEqual([routeA])

      // Scenario 2: Bot A has a persisted pendingHubRevoke -> publish ONLY new Bot B ->
      // pendingHubRevokes MUST remain intact, and the NEXT full-directory reconcile retries PATCH false & clears it!
      expect(
        realGrantStore.revokeGrant(HUB_ID, ACCOUNT_ID, routeA, {
          markPendingHubRevoke: true,
          baseAuthVersion: 1
        }).ok
      ).toBe(true)
      currentMainKeys = []
      expect(realGrantStore.listPendingHubRevokesForScope(HUB_ID, ACCOUNT_ID)).toHaveLength(1)

      await syncLocalNode(
        realBridge as never,
        { endpointUrl: 'https://hub.synth.invalid', accessToken: 'tok-1' } as never,
        HUB_ID,
        ACCOUNT_ID,
        'dev-mac-1',
        [grantB],
        () => true,
        { publish: true }
      )

      expect(realGrantStore.listPendingHubRevokesForScope(HUB_ID, ACCOUNT_ID)).toEqual([
        expect.objectContaining({ routeKey: routeA, baseAuthVersion: 1 })
      ])
      expect(patchPayloads).toEqual([])

      // Subsequent full-directory reconcile retries PATCH false and clears pendingHubRevokes ONLY after 200!
      await syncLocalNode(
        realBridge as never,
        { endpointUrl: 'https://hub.synth.invalid', accessToken: 'tok-1' } as never,
        HUB_ID,
        ACCOUNT_ID,
        'dev-mac-1',
        [grantA, grantB],
        () => true,
        { publish: false, directory: [hubBotA, hubBotB] }
      )

      expect(patchPayloads).toContainEqual(
        expect.objectContaining({ body: expect.objectContaining({ mainSessionDirectDmAuthorized: false }) })
      )
      expect(realGrantStore.listPendingHubRevokesForScope(HUB_ID, ACCOUNT_ID)).toEqual([])
    } finally {
      fetchSpy.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('P1-F: startNewGrokSession fails closed with zero StartFresh RPC when main-session direct DM is authorized, and ChatHeader hides New conversation button', async () => {
    const { useBotStore } = await import('@/store/botStore')
    const { ChatHeader } = await import('@/components/chat/ChatHeader')
    const { rememberLocalRouteMapping } = await import('@/lib/botRouteMapping')
    const scopeKey = `${HUB_ID}::${ACCOUNT_ID}`
    const localBot = {
      id: 'b-grok-header-1',
      name: 'Grok Header Bot',
      emoji: '🤖',
      description: '',
      groupId: 'g-1',
      platformId: 'grok' as const,
      activeAccountId: 'acc-1',
      accountIds: ['acc-1'],
      selectedAgentId: 'agent_synth_42',
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }
    rememberLocalRouteMapping(scopeKey, new Map([[localBot.id, GROK_ROUTE_KEY]]))
    useBotStore.setState({ bots: [localBot], accounts: {} })
    seedHubState(makeGrokHubBot({ mainSessionDirectDmAuthorized: true, mainSessionAuthVersion: 1 }))

    const rpcSpy = vi.fn(async () => ({ ok: true, data: {} }))
    ;(globalThis.window as { electron?: unknown }).electron = { grok: { rpc: rpcSpy } }
    try {
      await expect(useBotStore.getState().startNewGrokSession(localBot.id)).rejects.toThrow(/主会话跨端直聊/)
      expect(rpcSpy).not.toHaveBeenCalled()

      const host = mount(createElement(ChatHeader, { bot: localBot, showTranscriptSearch: false }))
      const buttons = findAll(host, (n) => n.tagName === 'BUTTON')
      const newConvBtn = buttons.find(
        (b) =>
          b.getAttribute('aria-label')?.includes('New conversation') ||
          b.getAttribute('aria-label')?.includes('新对话')
      )
      expect(newConvBtn).toBeUndefined()
    } finally {
      delete (globalThis.window as { electron?: unknown }).electron
    }
  })

  it('P2-7: grokHistory preserves relayedViaHub tag so local folding history deduplicates by exact entry ID without timestamp cutoff', async () => {
    const { grokHistory } = await import('@/store/historyNormalizers')
    const hydrated = grokHistory(
      {
        hydrated: [
          { id: 'u_pre', role: 'user', text: 'Pre-auth local', createdAt: 1000 },
          { id: 'u_relayed', role: 'user', text: 'Via Hub', createdAt: 2000, relayedViaHub: true },
          { id: 'grok_a_relayed', role: 'bot', text: 'Hub reply', createdAt: 2100, relayedViaHub: true },
          { id: 'grok_a_official', role: 'bot', text: 'Official App after auth', createdAt: 3000 }
        ]
      },
      'b-grok-1',
      'acc-1',
      'agent_synth_42'
    )
    expect(hydrated).toHaveLength(4)
    const legacyOnly = (hydrated ?? []).filter((m) => m.relayedViaHub !== true)
    expect(legacyOnly.map((m) => m.id)).toEqual(['u_pre', 'grok_a_official'])
  })

  it('P2-8: editMessage cancels queued_offline relay job BEFORE applying edit (including server /relay-jobs lookup after reload) and aborts if cancel fails', async () => {
    seedHubState(makeGrokHubBot({ mainSessionDirectDmAuthorized: true, mainSessionAuthVersion: 1 }))
    const scopeKey = `${HUB_ID}::${ACCOUNT_ID}`
    const convId = 'conv-grok-dm-p28'
    useHubConnectionStore.setState((prev) => ({
      ...prev,
      scopedData: {
        ...prev.scopedData,
        [scopeKey]: {
          ...prev.scopedData[scopeKey]!,
          conversationsById: {
            [convId]: {
              conversationId: convId,
              hubId: HUB_ID,
              tenantId: 'tenant-1',
              kind: 'dm',
              title: 'Grok',
              participants: [],
              createdAtMs: 1,
              updatedAtMs: 1
            } as never
          },
          messagesByConversationId: {
            [convId]: [
              {
                messageId: 'msg-queued-1',
                conversationId: convId,
                senderId: 'owner-1',
                senderType: 'human',
                text: 'old text',
                version: 1,
                createdAtMs: 1,
                updatedAtMs: 1
              } as never
            ]
          },
          // Empty in-memory relay jobs (simulating page reload!)
          directDmRelayJobsByConversationId: {}
        }
      }
    }))

    // 1. If cancelling the queued_offline job fails (500) -> MUST NOT call PATCH edit message!
    const callOrder1: string[] = []
    const fetchSpy1 = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      callOrder1.push(`${method} ${new URL(url).pathname}`)
      if (url.endsWith('/relay-jobs') && method === 'GET') {
        return new Response(
          JSON.stringify({
            ok: true,
            jobs: [{ jobId: 'job-q-1', sourceMessageId: 'msg-queued-1', state: 'queued_offline' }]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/relay-jobs/job-q-1/cancel') && method === 'POST') {
        return new Response(JSON.stringify({ ok: false, code: 'INTERNAL_ERROR', message: 'db busy' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      return new Response(JSON.stringify({ ok: true, data: { messageId: 'msg-queued-1', version: 2, text: 'new text' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    })
    try {
      const ok1 = await useHubConnectionStore.getState().editMessage(convId, 'msg-queued-1', 'new text', 1)
      expect(ok1).toBe(false)
      expect(callOrder1).toEqual([
        `GET /api/hub/v1/conversations/${convId}/relay-jobs`,
        `POST /api/hub/v1/conversations/${convId}/relay-jobs/job-q-1/cancel`
      ])
    } finally {
      fetchSpy1.mockRestore()
    }

    // 2. When cancel succeeds -> cancel happens STRICTLY BEFORE edit!
    const callOrder2: string[] = []
    const fetchSpy2 = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      callOrder2.push(`${method} ${new URL(url).pathname}`)
      if (url.endsWith('/relay-jobs') && method === 'GET') {
        return new Response(
          JSON.stringify({
            ok: true,
            jobs: [{ jobId: 'job-q-1', sourceMessageId: 'msg-queued-1', state: 'queued_offline' }]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/relay-jobs/job-q-1/cancel') && method === 'POST') {
        return new Response(JSON.stringify({ ok: true, state: 'cancelled', cancellationOutcome: 'queued_cancelled' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      return new Response(
        JSON.stringify({
          ok: true,
          data: { messageId: 'msg-queued-1', conversationId: convId, text: 'new text', version: 2 }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    })
    try {
      const ok2 = await useHubConnectionStore.getState().editMessage(convId, 'msg-queued-1', 'new text', 1)
      expect(ok2).toBe(true)
      expect(callOrder2).toEqual([
        `GET /api/hub/v1/conversations/${convId}/relay-jobs`,
        `POST /api/hub/v1/conversations/${convId}/relay-jobs/job-q-1/cancel`,
        `PATCH /api/hub/v1/conversations/${convId}/messages/msg-queued-1`
      ])
    } finally {
      fetchSpy2.mockRestore()
    }
  })
})
