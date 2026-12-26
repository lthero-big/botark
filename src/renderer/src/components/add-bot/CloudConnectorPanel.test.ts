import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { registerBuiltInAdapters } from '@adapters/index'
import { testDoc, findAll } from '@/components/chat/_stage4aTestDom'
import { diagnoseConnectorError } from '@/services/hubClient'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore
} from '@/store/hubConnectionStore'
import {
  getPriorityConnectorGuide,
  PRIORITY_BOT_CONNECTOR_GUIDES,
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

    const el = mount(
      createElement(WebCloudConnectorStep, { platformId: 'gemini', onSuccess: () => {} })
    )
    expect(el.textContent).toContain('Google Gemini')
    expect(el.textContent).toContain('未连接')
  })
})
