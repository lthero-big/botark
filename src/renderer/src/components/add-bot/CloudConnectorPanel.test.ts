import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerBuiltInAdapters } from '@adapters/index'
import { testDoc, findAll } from '@/components/chat/_stage4aTestDom'
import { HubGeminiConfigSection } from '@/components/gemini/GeminiInfoSections'
import { diagnoseConnectorError } from '@/services/hubClient'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore
} from '@/store/hubConnectionStore'
import {
  getPriorityConnectorGuide,
  PRIORITY_BOT_CONNECTOR_GUIDES,
  resolveLocalConnectorAuthState,
  WebCloudConnectorStep,
  WebDesktopNodeRequirementStep
} from './CloudConnectorPanel'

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

afterEach(() => {
  for (const entry of roots) {
    act(() => {
      entry.root.unmount()
    })
    entry.container.parentNode?.removeChild(entry.container)
  }
  roots = []
  useHubConnectionStore.setState({
    profiles: [],
    activeProfileId: null,
    activeAccountId: null,
    scopedData: {}
  })
})

describe('CloudConnectorPanel priority bot connectors & honest fallbacks (RHEA-658)', () => {
  it('provides explicit connector & fallback guidance for Grok, Muse, Codex/Dot, Gemini, Gemini Web, and Antigravity', () => {
    for (const id of ['grok', 'meta-muse', 'dot', 'gemini', 'gemini-web', 'antigravity'] as const) {
      const guide = getPriorityConnectorGuide(id)
      expect(guide).not.toBeNull()
      expect(guide?.steps.length).toBeGreaterThanOrEqual(3)
      expect(guide?.officialNativeUrl).toMatch(/^https:\/\//)
      expect(guide?.securityBoundaryNote).toBeTruthy()
    }
    expect(Object.keys(PRIORITY_BOT_CONNECTOR_GUIDES)).toEqual(
      expect.arrayContaining(['grok', 'meta-muse', 'dot', 'gemini', 'gemini-web', 'antigravity'])
    )
  })

  it('shows honest waiting_local_node state + native fallback for Grok when desktop node is offline (never online + offline contradiction)', () => {
    const hubId = 'hub-152-lab'
    const accountId = 'acct_lab_main'
    const scopeKey = makeHubScopeKey(hubId, accountId)
    useHubConnectionStore.setState({
      profiles: [
        {
          id: 'p1',
          displayName: 'Lab Hub',
          endpointUrl: 'http://127.0.0.1:18842',
          wsUrl: 'ws://127.0.0.1:18842/api/hub/v1/ws',
          hubId,
          hubVersion: '0.27.0',
          protocolVersion: 'hub-protocol/1.0',
          minClientVersion: '0.27.0',
          compatibility: null,
          latencyMs: 5,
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
              tenantId: 'default',
              ownerId: 'usr_lab',
              deviceId: 'dev_1',
              deviceName: 'Web',
              deviceKeyFingerprint: 'fp',
              sessionId: 'sess',
              accessToken: 'tok',
              refreshToken: 'ref',
              accessExpiresAtMs: Date.now() + 600_000,
              refreshExpiresAtMs: Date.now() + 86_400_000,
              scopes: ['sync:read'],
              pairedAtMs: Date.now()
            }
          ]
        }
      ],
      activeProfileId: 'p1',
      activeAccountId: accountId,
      scopedData: {
        [scopeKey]: {
          ...createEmptyScopedHubData(hubId, accountId),
          nodes: [
            {
              hubId,
              tenantId: 'default',
              accountId,
              ownerId: 'usr_lab',
              nodeId: 'node_synth_desktop',
              displayName: 'Win-Desktop',
              platform: 'windows',
              status: 'offline',
              exposedBotKeys: [`${hubId}::grok::${accountId}::synth-grok`],
              offlineReason: 'Desktop app closed',
              lastHeartbeatAtMs: Date.now() - 180_000
            }
          ],
          bots: [
            {
              route: { hubId, providerId: 'grok', accountId, botId: 'synth-grok' },
              routeKey: `${hubId}::grok::${accountId}::synth-grok`,
              tenantId: 'default',
              providerId: 'grok',
              displayName: 'Grok',
              accountAlias: 'Lab',
              locality: 'desktop_local_node',
              executionNodeId: 'node_synth_desktop',
              onlineStatus: 'offline',
              capabilities: ['search'],
              acceptsDelegation: true,
              enabled: true,
              disambiguationLabel: 'Grok (Lab)',
              collaborationMode: 'shared_workspace'
            }
          ]
        }
      }
    })

    const el = mount(createElement(WebDesktopNodeRequirementStep, { platformId: 'grok' }))
    expect(el.textContent).toContain('Grok Bot')
    expect(el.textContent).toContain('等待本地节点')
    expect(el.textContent).not.toContain('本机在线')
    expect(el.textContent).toContain('打开官方网页')
    expect(el.textContent).toContain('绝不上传')
    expect(
      findAll(el, (n) => n.getAttribute('data-availability-state') === 'waiting_local_node').length
    ).toBeGreaterThan(0)
  })

  it('diagnoses connector errors and renders honest Gemini T1 cloud connector step', () => {
    const diag401 = diagnoseConnectorError('UPSTREAM_401')
    expect(diag401.summary).toContain('凭据鉴权未通过')
    expect(diag401.recoverySteps.length).toBeGreaterThan(0)

    const diag429 = diagnoseConnectorError('UPSTREAM_HTTP_429')
    expect(diag429.summary).toContain('429')

    const el = mount(
      createElement(WebCloudConnectorStep, { platformId: 'gemini', onSuccess: () => {} })
    )
    expect(el.textContent).toContain('Google Gemini')
    expect(el.textContent).toContain('未连接')
  })

  it('restores full Gemini config UI (live model list button, AI Studio link, systemInstruction, grounding, thinking) and Hub inspector per-Bot config', async () => {
    const hubId = 'hub-152-lab'
    const accountId = 'acct_lab_main'
    const scopeKey = makeHubScopeKey(hubId, accountId)
    const mockConnector = {
      id: 'conn_gemini_1',
      connectorId: 'conn_gemini_1',
      providerId: 'gemini',
      accountId,
      botId: 'bot_gemini_1',
      alias: 'Gemini Architect',
      locality: 'hub_cloud_connector',
      state: 'ready',
      hasCredential: true,
      keyFingerprint: 'fp1234567890abcd',
      revoked: false,
      config: {
        baseUrl: 'https://generativelanguage.googleapis.com',
        model: 'gemini-2.5-pro',
        systemInstruction: 'Be concise.',
        enableSearchGrounding: true,
        showThinking: true,
        models: [
          { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', thinking: true },
          { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', thinking: true }
        ]
      }
    }

    const origFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/hub/v1/connectors') && !url.includes('/models')) {
        return new Response(JSON.stringify({ ok: true, connectors: [mockConnector] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      return new Response(
        JSON.stringify({
          ok: true,
          providerId: 'gemini',
          connectorId: 'conn_gemini_1',
          baseUrl: 'https://generativelanguage.googleapis.com',
          models: mockConnector.config.models,
          fetchedAtMs: Date.now()
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch

    try {
      useHubConnectionStore.setState({
        profiles: [
          {
            id: 'p1',
            displayName: 'Lab Hub',
            endpointUrl: 'http://127.0.0.1:18842',
            wsUrl: 'ws://127.0.0.1:18842/api/hub/v1/ws',
            hubId,
            hubVersion: '0.27.0',
            protocolVersion: 'hub-protocol/1.0',
            minClientVersion: '0.27.0',
            compatibility: null,
            latencyMs: 5,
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
                tenantId: 'default',
                ownerId: 'usr_lab',
                deviceId: 'dev_1',
                deviceName: 'Web',
                deviceKeyFingerprint: 'fp',
                sessionId: 'sess',
                accessToken: 'tok',
                refreshToken: 'ref',
                accessExpiresAtMs: Date.now() + 600_000,
                refreshExpiresAtMs: Date.now() + 86_400_000,
                scopes: ['sync:read', 'sync:write'],
                pairedAtMs: Date.now()
              }
            ]
          }
        ],
        activeProfileId: 'p1',
        activeAccountId: accountId,
        scopedData: {
          [scopeKey]: {
            ...createEmptyScopedHubData(hubId, accountId),
            connectors: [mockConnector]
          }
        }
      })

      const el = mount(
        createElement(WebCloudConnectorStep, { platformId: 'gemini', onSuccess: () => {} })
      )
      await act(async () => {
        await Promise.resolve()
      })
      expect(el.textContent).toContain('测试并拉取模型列表')
      expect(el.textContent).toContain('Google Search')
      expect(el.textContent).toContain('Thought Summaries')
      expect(el.textContent).toContain('系统提示词')
      const consoleLink = findAll(
        el,
        (n) => n.getAttribute('data-testid') === 'connector-console-link-gemini'
      )[0]
      expect(consoleLink?.getAttribute('href')).toBe('https://aistudio.google.com/apikey')

      const inspectorEl = mount(
        createElement(HubGeminiConfigSection, {
          botId: 'bot_gemini_1',
          accountId,
          botName: 'Gemini Architect'
        })
      )
      await act(async () => {
        await Promise.resolve()
      })
      expect(inspectorEl.textContent).toContain('Gemini Architect')
      expect(inspectorEl.textContent).toContain('刷新模型列表')
      expect(inspectorEl.textContent).toContain('fp1234567890abcd')
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('displays verified account identity, expired/revoked re-auth, and Mac mini resident desktop node status for local connectors', () => {
    const hubId = 'hub-152-lab'
    const accountId = 'acct_lab_main'
    const scopeKey = makeHubScopeKey(hubId, accountId)

    expect(resolveLocalConnectorAuthState(undefined, undefined)).toBe('unauthenticated')
    expect(resolveLocalConnectorAuthState({ enabled: false }, undefined)).toBe('revoked')
    expect(
      resolveLocalConnectorAuthState({ enabled: true, displayName: 'Grok (Expired)' }, undefined)
    ).toBe('expired')
    expect(
      resolveLocalConnectorAuthState({ enabled: true, onlineStatus: 'online', displayName: 'Grok' }, undefined)
    ).toBe('authenticated')

    useHubConnectionStore.setState({
      profiles: [
        {
          id: 'p1',
          displayName: 'Lab Hub',
          endpointUrl: 'http://127.0.0.1:18842',
          wsUrl: 'ws://127.0.0.1:18842/api/hub/v1/ws',
          hubId,
          hubVersion: '0.27.0',
          protocolVersion: 'hub-protocol/1.0',
          minClientVersion: '0.27.0',
          compatibility: null,
          latencyMs: 5,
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
              tenantId: 'default',
              ownerId: 'usr_lab',
              deviceId: 'dev_1',
              deviceName: 'Web',
              deviceKeyFingerprint: 'fp',
              sessionId: 'sess',
              accessToken: 'tok',
              refreshToken: 'ref',
              accessExpiresAtMs: Date.now() + 600_000,
              refreshExpiresAtMs: Date.now() + 86_400_000,
              scopes: ['sync:read'],
              pairedAtMs: Date.now()
            }
          ]
        }
      ],
      activeProfileId: 'p1',
      activeAccountId: accountId,
      scopedData: {
        [scopeKey]: {
          ...createEmptyScopedHubData(hubId, accountId),
          nodes: [
            {
              hubId,
              tenantId: 'default',
              accountId,
              ownerId: 'usr_lab',
              nodeId: 'node_mac_mini_home',
              displayName: 'Lthero Mac mini',
              platform: 'mac',
              status: 'online',
              exposedBotKeys: [`${hubId}::meta-muse::${accountId}::muse_prod`],
              lastHeartbeatAtMs: Date.now() - 5_000
            }
          ],
          bots: [
            {
              route: { hubId, providerId: 'meta-muse', accountId, botId: 'muse_prod' },
              routeKey: `${hubId}::meta-muse::${accountId}::muse_prod`,
              tenantId: 'default',
              providerId: 'meta-muse',
              displayName: 'Muse Studio',
              accountAlias: 'lthero@studio.ai',
              locality: 'desktop_local_node',
              executionNodeId: 'node_mac_mini_home',
              onlineStatus: 'online',
              capabilities: ['design'],
              acceptsDelegation: true,
              enabled: true,
              disambiguationLabel: 'Muse Studio (lthero@studio.ai)',
              collaborationMode: 'shared_workspace'
            },
            {
              route: { hubId, providerId: 'dot', accountId, botId: 'dot_revoked' },
              routeKey: `${hubId}::dot::${accountId}::dot_revoked`,
              tenantId: 'default',
              providerId: 'dot',
              displayName: 'Dot Main',
              accountAlias: 'lthero@openai.com',
              locality: 'desktop_local_node',
              executionNodeId: 'node_mac_mini_home',
              onlineStatus: 'offline',
              capabilities: ['coding'],
              acceptsDelegation: false,
              enabled: false,
              disambiguationLabel: 'Dot Main (lthero@openai.com)',
              collaborationMode: 'shared_workspace'
            }
          ]
        }
      }
    })

    // Authenticated local connector shows real identity + Mac mini resident node
    const museEl = mount(createElement(WebDesktopNodeRequirementStep, { platformId: 'meta-muse' }))
    expect(museEl.textContent).toContain('已验证账号身份')
    expect(museEl.textContent).toContain('lthero@studio.ai')
    expect(museEl.textContent).toContain('Lthero Mac mini')
    expect(museEl.textContent).toContain('Mac mini 常驻节点')

    // Revoked local connector shows explicit revoked state + one-click Re-authorize
    const dotEl = mount(createElement(WebDesktopNodeRequirementStep, { platformId: 'dot' }))
    expect(dotEl.textContent).toContain('已撤销 (revoked)')
    expect(dotEl.textContent).toContain('重新授权（Re-authorize）')

    // Unauthenticated local connector shows real desktop login flow + Mac mini binding + refresh button
    const cueEl = mount(createElement(WebDesktopNodeRequirementStep, { platformId: 'cue' }))
    expect(cueEl.textContent).toContain('路径 A：桌面端原生登录授权')
    expect(cueEl.textContent).toContain('路径 B：Mac mini 常驻桌面执行节点')
    expect(cueEl.textContent).toContain('刷新授权状态')
  })
})
