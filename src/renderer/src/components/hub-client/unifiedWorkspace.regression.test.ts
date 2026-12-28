import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { testDoc, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerBuiltInAdapters } from '@adapters/index'
import type { PlatformId } from '@adapters/types'
import {
  getOfficialHttpsUrl,
  getPlatformCapability,
  resolveExecutionBadge
} from '@/lib/platformCapabilities'
import { PLATFORM_INSPECTORS } from '@/components/info/platformInspector'
import { InfoPanel } from '@/components/info/InfoPanel'
import { HubConversationInspector } from '@/components/hub-client/HubConversationInspector'
import { SyncedBots } from './DirectoryActions'
import { LocalBotAccess } from '../settings/LocalBotAccess'
import { HubOpsDrawer } from '@/components/hub-client/HubOpsDrawer'
import {
  WebCloudConnectorStep,
  WebDesktopNodeRequirementStep
} from '@/components/add-bot/CloudConnectorPanel'
import { SettingsView } from '@/components/settings/SettingsView'
import { HubClientError, registerHubCloudConnector } from '@/services/hubClient'
import { useBotStore } from '@/store/botStore'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore
} from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import type { Bot, BotAccount } from '@/types'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

const ALL_14_PLATFORMS: readonly PlatformId[] = [
  'meta-muse',
  'dot',
  'grok',
  'hark',
  'gemini',
  'qwen',
  'doubao',
  'gemini-web',
  'hermes',
  'antigravity',
  'cue',
  'ds-bot',
  'orca',
  'today'
]

registerBuiltInAdapters()

let roots: Array<{ root: Root; container: ReturnType<typeof testDoc.createElement> }> = []

function mount(el: ReturnType<typeof createElement>) {
  const container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  act(() => {
    root.render(el)
  })
  roots.push({ root, container })
  return container
}

describe('RHEA-654 Unified Workspace & AC-7 Zero-Regression Verification', () => {
  beforeEach(() => {
    useUnifiedSurfaceStore.setState({
      activeSurface: 'bot',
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
  })

  it('abolishes dual-product split and legacy "local-workbench" copy in App.tsx and SettingsView.tsx', () => {
    const appSource = readFileSync(resolve(__dirname, '../../App.tsx'), 'utf8')
    expect(appSource).not.toContain('surfaceMode')
    expect(appSource).not.toContain('local-workbench')
    expect(appSource).not.toContain('经典本地工作台')
    expect(appSource).not.toContain('LunaHubWorkspace')
    expect(appSource).toContain('<AppShell')
    expect(appSource).toContain('HubConversationInspector')
    expect(appSource).toContain('HubOpsDrawer')

    const settingsSource = readFileSync(resolve(__dirname, '../settings/SettingsView.tsx'), 'utf8')
    expect(settingsSource).toContain('服务器与同步')
    expect(settingsSource).not.toContain("{ id: 'mobile-sync',")
    expect(settingsSource).not.toContain("{ id: 'peer-sync',")
    expect(settingsSource).not.toMatch(/tailscale/i)

    const peerPanelSource = readFileSync(resolve(__dirname, '../peers/PeerSyncSettingsPanel.tsx'), 'utf8')
    expect(peerPanelSource).not.toMatch(/tailscale/i)
  })

  it('sends replay protection and Idempotency-Key headers in registerHubCloudConnector (RHEA-653 contract)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          connectorId: 'conn_gemini_1',
          providerId: 'gemini',
          locality: 'hub_cloud_connector',
          state: 'ready'
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )

    try {
      const result = await registerHubCloudConnector(
        {
          endpointUrl: 'http://127.0.0.1:18842',
          accessToken: 'test-access-token',
          clockOffsetMs: 250
        },
        {
          providerId: 'gemini',
          displayName: 'Gemini Cloud',
          locality: 'hub_cloud_connector',
          binding: 'server_key',
          config: { apiKey: 'synthetic-key-not-real', model: 'gemini-2.5-pro' }
        }
      )

      expect(result.connectorId).toBe('conn_gemini_1')
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      const [url, init] = fetchSpy.mock.calls[0]!
      expect(url).toBe('http://127.0.0.1:18842/api/hub/v1/connectors')
      expect(init?.method).toBe('POST')
      const headers = init?.headers as Record<string, string>
      expect(headers['Authorization']).toBe('Bearer test-access-token')
      expect(headers['Content-Type']).toBe('application/json')
      expect(headers['Idempotency-Key']).toMatch(/^conn_/)
      expect(Number(headers['X-Hub-Timestamp'])).toBeGreaterThan(0)
      expect(headers['X-Hub-Nonce']).toBeTruthy()
      expect(headers['X-Client-Version']).toBeTruthy()

      const parsedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      expect(parsedBody['idempotencyKey']).toBe(headers['Idempotency-Key'])

      // Verify friendly 404/501 fallback remains intact
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 }))
      await expect(
        registerHubCloudConnector(
          {
            endpointUrl: 'http://127.0.0.1:18842',
            accessToken: 'test-access-token',
            clockOffsetMs: 0
          },
          {
            providerId: 'qwen',
            displayName: 'Qwen Cloud',
            locality: 'hub_cloud_connector',
            binding: 'server_key',
            config: { apiKey: 'synthetic-key' }
          }
        )
      ).rejects.toMatchObject({
        name: HubClientError.name,
        status: 404,
        code: 'CLOUD_CONNECTOR_NOT_ENABLED'
      })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('classifies all 14 platforms with honest T1/T2/T3/T4 execution-location badges', () => {
    expect(ALL_14_PLATFORMS).toHaveLength(14)

    for (const platformId of ALL_14_PLATFORMS) {
      const cap = getPlatformCapability(platformId)
      expect(PLATFORM_INSPECTORS[platformId]).toBeDefined()

      if (platformId === 'gemini' || platformId === 'qwen' || platformId === 'doubao') {
        expect(cap.tier).toBe('T1')
        expect(cap.supportsCloudDirect).toBe(true)
        expect(cap.requiresDesktopNodeInWeb).toBe(false)
        const webBadge = resolveExecutionBadge({ platformId, isElectron: false })
        expect(webBadge.label).toBe('云端可用')
      } else if (platformId === 'hermes' || platformId === 'ds-bot') {
        expect(cap.tier).toBe('T3')
        expect(cap.supportsCloudDirect).toBe(true)
        const webBadge = resolveExecutionBadge({ platformId, isElectron: false })
        expect(webBadge.label).toBe('私网网关')
      } else {
        expect(cap.tier === 'T2' || cap.tier === 'T4').toBe(true)
        expect(cap.requiresDesktopNodeInWeb).toBe(true)
        const offlineBadge = resolveExecutionBadge({
          platformId,
          isElectron: false,
          nodes: [
            {
              hubId: 'hub-test',
              tenantId: 'tenant-1',
              accountId: 'acc-1',
              ownerId: 'owner-1',
              nodeId: 'node-win',
              displayName: 'Win-Desktop',
              platform: 'windows',
              status: 'offline',
              exposedBotKeys: [],
              lastHeartbeatAtMs: Date.now() - 60_000
            }
          ]
        })
        expect(offlineBadge.label).toBe('本地节点离线')

        const onlineBadge = resolveExecutionBadge({
          platformId,
          isElectron: false,
          nodes: [
            {
              hubId: 'hub-test',
              tenantId: 'tenant-1',
              accountId: 'acc-1',
              ownerId: 'owner-1',
              nodeId: 'node-win',
              displayName: 'Win-Desktop',
              platform: 'windows',
              status: 'online',
              exposedBotKeys: [],
              lastHeartbeatAtMs: Date.now()
            }
          ]
        })
        expect(onlineBadge.label).toBe('本地节点在线')
      }
    }

    expect(getOfficialHttpsUrl('meta-muse')).toBe('https://muse.ai/')
    expect(getOfficialHttpsUrl('dot')).toBe('https://chatgpt.com/dots')
    expect(getOfficialHttpsUrl('hermes')).toBeNull()
  })

  it('renders honest Web T1 cloud connector form and T4 desktop-node capability card without mock logins', () => {
    const t1Container = mount(
      createElement(WebCloudConnectorStep, { platformId: 'gemini', onSuccess: () => {} })
    )
    expect(t1Container.textContent).toContain('Google Gemini')
    expect(t1Container.textContent).toContain('云端可用 · API')
    expect(t1Container.textContent).toContain('不搬运桌面本地密钥')

    const t4Container = mount(
      createElement(WebDesktopNodeRequirementStep, { platformId: 'meta-muse' })
    )
    expect(t4Container.textContent).toContain('Meta Muse')
    expect(t4Container.textContent).toContain('需通过已授权桌面执行节点操作')
    expect(t4Container.textContent).toContain('Library')
    expect(t4Container.textContent).toContain('Computer')
    expect(t4Container.textContent).toContain('Sharing')
    expect(t4Container.textContent).toContain('打开官方网页')
  })

  it('keeps right-side InfoPanel focused on per-bot platform management for single Bot / Hub DM Bot', () => {
    const museBot: Bot = {
      id: 'bot_muse_unified',
      name: 'Muse Primary',
      emoji: '',
      description: '',
      platformId: 'meta-muse',
      groupId: 'g-work',
      accountIds: ['acc_muse_1'],
      activeAccountId: 'acc_muse_1',
      memory: [],
      notes: 'Keep architecture clean',
      createdAt: 1,
      unread: 0
    }
    const museAccount: BotAccount = {
      id: 'acc_muse_1',
      platformId: 'meta-muse',
      displayName: 'Muse Main',
      handle: '@muse',
      status: 'online'
    }
    useBotStore.setState({
      bots: [museBot],
      accounts: { [museAccount.id]: museAccount },
      selectedBotId: museBot.id,
      infoPanelOpen: true,
      settingsOpen: false
    })

    const container = mount(createElement(InfoPanel))
    expect(container.textContent).toContain('Muse Primary')
    expect(container.textContent).toContain('Overview')
    expect(container.textContent).toContain('Library')
    expect(container.textContent).toContain('Computer')
    expect(container.textContent).toContain('Sharing')
    expect(container.textContent).toMatch(/执行位置与同步|Execution & Sync/)
    expect(container.textContent).toMatch(/配额|quotas/i)
    expect(container.textContent).toMatch(/定时任务|Scheduled tasks/i)
    expect(container.textContent).toMatch(/账号代理|Account proxy/i)
    expect(container.textContent).toMatch(/备注|Notes/i)
    // Must NOT dump full server/device/bot-directory stack into right InfoPanel
    expect(findAll(container, (n) => n.getAttribute('data-testid') === 'device-security-card')).toHaveLength(0)
    expect(findAll(container, (n) => n.getAttribute('data-testid') === 'bot-directory-list')).toHaveLength(0)
  })

  it('renders focused group-member 4-tuple context in HubConversationInspector and moves ops to HubOpsDrawer', () => {
    const hubId = 'hub-152'
    const accountId = 'acc_lab_tester'
    const scopeKey = makeHubScopeKey(hubId, accountId)
    const convId = 'conv-boardroom-1'
    const scoped = {
      ...createEmptyScopedHubData(hubId, accountId),
      activeConversationId: convId,
      policy: {
        hubId,
        tenantId: 'tenant-1',
        accountId,
        accountAlias: '主号',
        providerId: 'gemini' as const,
        ownerId: 'lab_tester',
        collaborationMode: 'shared_workspace' as const,
        workspaceMode: 'shared_workspace' as const,
        workspaceId: 'ws-alpha',
        revision: 'rev-1',
        denied: [],
        updatedAtMs: Date.now()
      },
      nodes: [
        {
          hubId,
          tenantId: 'tenant-1',
          accountId,
          ownerId: 'lab_tester',
          nodeId: 'node-desktop-1',
          displayName: 'Lthero-Win11',
          platform: 'windows' as const,
          status: 'offline' as const,
          exposedBotKeys: [],
          offlineReason: '桌面客户端未运行',
          lastHeartbeatAtMs: Date.now() - 120_000
        }
      ],
      bots: [
        {
          route: { hubId, providerId: 'gemini' as const, accountId, botId: 'bot-gemini-1' },
          routeKey: `${hubId}::gemini::${accountId}::bot-gemini-1`,
          tenantId: 'tenant-1',
          providerId: 'gemini' as const,
          displayName: 'Architect',
          accountAlias: '主号',
          locality: 'cloud_bot' as const,
          onlineStatus: 'online' as const,
          capabilities: ['analysis' as const],
          acceptsDelegation: true,
          enabled: true,
          disambiguationLabel: 'Architect (主号 · Gemini)',
          collaborationMode: 'shared_workspace' as const,
          workspaceId: 'ws-alpha'
        },
        {
          route: { hubId, providerId: 'meta-muse' as const, accountId: 'acc_work', botId: 'bot-muse-1' },
          routeKey: `${hubId}::meta-muse::acc_work::bot-muse-1`,
          tenantId: 'tenant-1',
          providerId: 'meta-muse' as const,
          displayName: 'Architect',
          accountAlias: '工作号',
          locality: 'desktop_local_node' as const,
          onlineStatus: 'offline' as const,
          capabilities: ['execution' as const],
          acceptsDelegation: true,
          enabled: true,
          disambiguationLabel: 'Architect (工作号 · Meta Muse)',
          collaborationMode: 'shared_workspace' as const,
          workspaceId: 'ws-alpha'
        }
      ],
      conversationsById: {
        [convId]: {
          tenantId: 'tenant-1',
          accountId,
          conversationId: convId,
          kind: 'group' as const,
          title: '架构评审群',
          createdBy: 'lab_tester',
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
          latestSeq: 12,
          participants: [
            {
              participantId: 'p-gemini',
              kind: 'bot' as const,
              role: 'member',
              displayName: 'Architect',
              platformId: 'gemini',
              accountId,
              accountAlias: '主号',
              route: { hubId, providerId: 'gemini' as const, accountId, botId: 'bot-gemini-1' },
              joinedAtMs: Date.now()
            },
            {
              participantId: 'p-muse',
              kind: 'bot' as const,
              role: 'member',
              displayName: 'Architect',
              platformId: 'meta-muse',
              accountId: 'acc_work',
              accountAlias: '工作号',
              route: { hubId, providerId: 'meta-muse' as const, accountId: 'acc_work', botId: 'bot-muse-1' },
              joinedAtMs: Date.now()
            }
          ]
        }
      }
    }

    useHubConnectionStore.setState({
      profiles: [
        {
          id: 'prof-152',
          displayName: 'Lab Hub 152',
          endpointUrl: 'http://127.0.0.1:18842',
          wsUrl: 'ws://127.0.0.1:18842/ws',
          hubId,
          hubVersion: '0.27.0',
          protocolVersion: '1',
          minClientVersion: '0.27.0',
          compatibility: null,
          latencyMs: 12,
          serverTimeMs: Date.now(),
          clockOffsetMs: 0,
          tlsEnabled: false,
          userAuthEnabled: true,
          connectionState: 'connected',
          lastError: null,
          lastProbedAtMs: Date.now(),
          accounts: [
            {
              accountId,
              tenantId: 'tenant-1',
              ownerId: 'lab_tester',
              deviceId: 'dev-web-1',
              deviceName: 'Chrome Web',
              deviceKeyFingerprint: 'fp-1',
              sessionId: 'sess-1',
              accessToken: 'tok',
              refreshToken: 'ref',
              accessExpiresAtMs: Date.now() + 600_000,
              refreshExpiresAtMs: Date.now() + 3_600_000,
              scopes: ['conversations:read'],
              pairedAtMs: Date.now()
            }
          ]
        }
      ],
      activeProfileId: 'prof-152',
      activeAccountId: accountId,
      scopedData: { [scopeKey]: scoped },
      wsStatus: 'connected'
    })

    const inspectorContainer = mount(createElement(HubConversationInspector))
    expect(inspectorContainer.textContent).toContain('架构评审群')
    expect(inspectorContainer.textContent).toContain('当前群成员')
    expect(inspectorContainer.textContent).toContain('同名已消歧')
    expect(inspectorContainer.textContent).toContain('云端可用')
    expect(inspectorContainer.textContent).toMatch(/未连接|等待本地节点/)
    expect(inspectorContainer.textContent).toContain('共享协作空间')

    // On-demand drawer opens server/security & directory outside the right panel
    act(() => {
      useUnifiedSurfaceStore.getState().openHubOpsDrawer('directory')
    })
    const drawerContainer = mount(createElement(HubOpsDrawer))
    expect(drawerContainer.textContent).toContain('Bot 通讯录与委派')
    expect(drawerContainer.textContent).toContain('可发现 Bot 好友网络')

    // SettingsView hosts unified 5-category functional nav + scope banner without legacy Mobile Sync or Peer Sync nav items
    useBotStore.setState({ settingsOpen: true, settingsTab: 'server-connection' })
    const settingsContainer = mount(createElement(SettingsView))
    expect(findByTestId(settingsContainer, 'settings-functional-nav')).toBeDefined()
    expect(findByTestId(settingsContainer, 'settings-scope-banner')).toBeDefined()
    expect(findByTestId(settingsContainer, 'settings-nav-server-sync')).toBeDefined()
    expect(findByTestId(settingsContainer, 'settings-nav-directory-collab')).toBeDefined()
    expect(settingsContainer.textContent).not.toContain('Mobile Sync')
    expect(settingsContainer.textContent).not.toContain('Peer Sync')

    const providers = ['gemini-web','meta-muse','grok','dot','hark','antigravity','cue','today','orca'] as const
    const bots = providers.map(providerId => {
      const route = { hubId, accountId, botId: 'demo', providerId }
      return { ...scoped.bots[1]!, executionNodeId: 'node-desktop-1', route, providerId, routeKey: [hubId, providerId, accountId, 'demo'].join('::'),
        collaborationMode: 'isolated_account' as const, workspaceId: undefined, visibilityScope: 'owner_only' as const,
        connectorState: 'ready' as const, executionCapability: 'catalog_only_manual_bridge' as const,
        displayName: 'Demo ' + providerId }
    })
    act(() => useHubConnectionStore.setState({ scopedData: { [scopeKey]: {
      ...createEmptyScopedHubData(hubId, accountId), bots,
      policy: { ...scoped.policy, workspaceMode: 'isolated_account', collaborationMode: 'isolated_account', workspaceId: undefined },
      nodes: [{ ...scoped.nodes[0]!, status: 'online', lastHeartbeatAtMs: Date.now(), catalogBotKeys: bots.map(b => b.routeKey) }]
    } } }))
    const sidebar = mount(createElement(SyncedBots, { query: '' }))
    const access = mount(createElement(LocalBotAccess))
    for (const surface of [sidebar, access, drawerContainer]) {
      for (const id of providers) expect(surface.textContent).toContain('Demo ' + id)
      expect(surface.textContent).toContain('仅本人跨端私有')
      expect(surface.textContent).toContain('手工桥接')
      expect(surface.textContent).toContain('节点在线')
    }
    const summaries = findAll(sidebar, n => n.tagName === 'SUMMARY')
    expect(summaries).toHaveLength(providers.length)
    for (const summary of summaries) {
      expect(summary.textContent).toContain('节点在线 · 心跳正常')
      expect(summary.textContent).toContain('已登录就绪')
      expect(summary.textContent).toContain('仅目录可见 · 官方 MCP 或手工桥接')
      expect(summary.textContent).toContain('仅本人跨端私有')
    }
    expect(sidebar.textContent).not.toContain('发起私聊或群聊')
    expect(findAll(drawerContainer, n => n.getAttribute('aria-label') === '工作区 ID')).toHaveLength(0)
  })
})
