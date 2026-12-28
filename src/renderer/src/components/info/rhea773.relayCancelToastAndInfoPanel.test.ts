import { testDoc, clickNode, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerBuiltInAdapters } from '@adapters/index'
import { InfoPanel, shouldHideDesktopLocalInfoControls } from '@/components/info/InfoPanel'
import { useBotStore } from '@/store/botStore'
import {
  createEmptyScopedHubData,
  formatRelayJobToastNotice,
  makeHubScopeKey,
  resolveRelayCancellationOutcome,
  useHubConnectionStore
} from '@/store/hubConnectionStore'
import type { Bot, BotAccount } from '@/types'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

registerBuiltInAdapters()

const roots: Array<{ root: Root; container: ReturnType<typeof testDoc.createElement> }> = []

function mount(node: React.ReactElement) {
  const container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  act(() => {
    root.render(node)
  })
  roots.push({ root, container })
  return container
}

beforeEach(() => {
  vi.restoreAllMocks()
  useBotStore.setState({
    bots: [],
    accounts: {},
    selectedBotId: null,
    infoPanelOpen: false,
    settingsOpen: false
  })
  useHubConnectionStore.setState({
    profiles: [],
    activeProfileId: null,
    activeAccountId: null,
    scopedData: {},
    notice: null
  })
})

afterEach(() => {
  while (roots.length > 0) {
    const entry = roots.pop()!
    act(() => entry.root.unmount())
    testDoc.body.removeChild(entry.container)
  }
})

describe('RHEA-773 Defect #1: relay cancellation outcome monotonicity & job unwrapping', () => {
  it('never downgrades WS-delivered queued_cancelled/remote_interrupted/revoked_cancelled to local_wait_aborted', () => {
    expect(resolveRelayCancellationOutcome('queued_cancelled', undefined)).toBe('queued_cancelled')
    expect(resolveRelayCancellationOutcome(undefined, 'queued_cancelled')).toBe('queued_cancelled')
    expect(resolveRelayCancellationOutcome('local_wait_aborted', 'queued_cancelled')).toBe('queued_cancelled')
    expect(resolveRelayCancellationOutcome('local_wait_aborted', 'remote_interrupted')).toBe('remote_interrupted')
    expect(resolveRelayCancellationOutcome('local_wait_aborted', 'revoked_cancelled')).toBe('revoked_cancelled')
    expect(resolveRelayCancellationOutcome('remote_interrupted', 'local_wait_aborted')).toBe('remote_interrupted')
    expect(resolveRelayCancellationOutcome(undefined, undefined)).toBe('local_wait_aborted')
  })

  it('cancelDirectDmRelayJob unwraps nested res.job and preserves queued_cancelled without downgrading WS outcome', async () => {
    const hubId = 'hub-r773-test'
    const accountId = 'acct_r773_test'
    const convId = 'conv_dm_grok_1'
    const jobId = 'grj_queued_1'
    const scopeKey = makeHubScopeKey(hubId, accountId)
    const scoped = {
      ...createEmptyScopedHubData(hubId, accountId),
      activeConversationId: convId,
      directDmRelayJobsByConversationId: {
        [convId]: [
          {
            jobId,
            conversationId: convId,
            targetRouteKey: `${hubId}::grok::${accountId}::local-grok-1`,
            targetDisplayName: 'Grok 助手',
            state: 'queued_offline',
            createdAtMs: Date.now()
          }
        ]
      }
    }
    useHubConnectionStore.setState({
      activeProfileId: 'prof-1',
      activeAccountId: accountId,
      profiles: [
        {
          id: 'prof-1',
          hubId,
          displayName: 'QA Hub',
          endpointUrl: 'http://127.0.0.1:18851',
          accounts: [
            {
              accountId,
              tenantId: 'default',
              ownerId: 'usr_1',
              deviceId: 'dev_1',
              deviceName: 'Web QA',
              deviceKeyFingerprint: 'fp_synth_1',
              sessionId: 'sess_synth_1',
              scopes: ['sync:read', 'sync:write'],
              accessToken: 'tok_synth_123',
              refreshToken: 'ref_synth_123',
              accessExpiresAtMs: Date.now() + 3600_000,
              refreshExpiresAtMs: Date.now() + 86400_000,
              pairedAtMs: Date.now()
            }
          ],
          clockOffsetMs: 0,
          userAuthEnabled: true,
          hubVersion: '0.27.1',
          protocolVersion: 'hub-protocol/1.0',
          minClientVersion: '0.27.0',
          compatibility: null,
          latencyMs: 5,
          serverTimeMs: Date.now(),
          tlsEnabled: false,
          lastError: null,
          lastProbedAtMs: Date.now(),
          connectionState: 'connected',
          hubRuntime: 'rust',
          wsUrl: 'ws://127.0.0.1:18851/api/hub/v1/ws'
        }
      ],
      scopedData: { [scopeKey]: scoped }
    })

    // Case 1: Rust Hub nested `{ ok: true, job: { state: 'cancelled', cancellationOutcome: 'queued_cancelled' } }`
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          job: {
            jobId,
            state: 'cancelled',
            cancellationOutcome: 'queued_cancelled'
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )

    const result1 = await useHubConnectionStore.getState().cancelDirectDmRelayJob(convId, jobId)
    expect(result1).toEqual({ ok: true, cancellationOutcome: 'queued_cancelled' })
    const jobAfter1 = useHubConnectionStore
      .getState()
      .scopedData[scopeKey]?.directDmRelayJobsByConversationId?.[convId]?.[0]
    expect(jobAfter1?.state).toBe('cancelled')
    expect(jobAfter1?.cancellationOutcome).toBe('queued_cancelled')

    // Case 2: Late HTTP response returning generic `local_wait_aborted` MUST NOT downgrade existing `queued_cancelled`
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          state: 'cancelled',
          cancellationOutcome: 'local_wait_aborted'
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    const result2 = await useHubConnectionStore.getState().cancelDirectDmRelayJob(convId, jobId)
    expect(result2).toEqual({ ok: true, cancellationOutcome: 'queued_cancelled' })
    const jobAfter2 = useHubConnectionStore
      .getState()
      .scopedData[scopeKey]?.directDmRelayJobsByConversationId?.[convId]?.[0]
    expect(jobAfter2?.cancellationOutcome).toBe('queued_cancelled')
  })
})

describe('RHEA-773 Defect #2: relay Toast de-noising & zero raw English state enums', () => {
  it('silences routine states and renders plain Chinese copy for actionable terminal errors', () => {
    const routineStates = [
      'queued',
      'queued_offline',
      'claimed',
      'running',
      'streaming',
      'dispatching',
      'accepted_by_platform',
      'completed',
      'cancelled',
      'unknown_future_enum'
    ]
    for (const st of routineStates) {
      expect(formatRelayJobToastNotice('Grok 助手', st)).toBeNull()
    }

    const actionableStates = [
      'failed',
      'timeout',
      'revoked_cancelled',
      'auth_expired',
      'node_offline',
      'waiting_platform_approval'
    ]
    for (const st of actionableStates) {
      const notice = formatRelayJobToastNotice('Grok 助手', st)
      expect(notice).not.toBeNull()
      expect(notice!.kind).toBe('warning')
      expect(notice!.message).toContain('Grok 助手')
      expect(notice!.message).not.toMatch(/queued|queued_offline|completed|cancelled|timeout|failed|node_offline|auth_expired|revoked_cancelled/i)
    }
  })
})

describe('RHEA-773 Defect #3: InfoPanel hides desktop credential forms & raw ID tuple on Web / remote local-node proxy', () => {
  it('computes hideDesktopLocalInfoControls cleanly for Web and remote desktop_local_node proxies', () => {
    expect(
      shouldHideDesktopLocalInfoControls({
        isWebRuntime: true,
        matchedHubLocality: 'desktop_local_node',
        hasLocalStoreBot: false
      })
    ).toBe(true)
    expect(
      shouldHideDesktopLocalInfoControls({
        isWebRuntime: false,
        matchedHubLocality: 'desktop_local_node',
        hasLocalStoreBot: false
      })
    ).toBe(true)
    expect(
      shouldHideDesktopLocalInfoControls({
        isWebRuntime: false,
        matchedHubLocality: 'desktop_local_node',
        hasLocalStoreBot: true
      })
    ).toBe(false)
    expect(
      shouldHideDesktopLocalInfoControls({
        isWebRuntime: false,
        matchedHubLocality: undefined,
        hasLocalStoreBot: true
      })
    ).toBe(false)
  })

  it('hides Grok desktop login/cookie paste panel and collapses raw hubId/accountId tuple for remote desktop_local_node proxy', () => {
    const hubId = 'hub-r773-ui'
    const accountId = 'acct_r773_synth'
    const botId = 'local-grok-work'
    const routeKey = `${hubId}::grok::${accountId}::${botId}`
    const scopeKey = makeHubScopeKey(hubId, accountId)

    const scoped = {
      ...createEmptyScopedHubData(hubId, accountId),
      bots: [
        // Another Grok bot on the SAME accountId with login_required precedes the target bot:
        // InfoPanel MUST match exact route.botId instead of falling back to first (providerId, accountId).
        {
          tenantId: 'default',
          route: { hubId, providerId: 'grok' as const, accountId, botId: 'synth-grok-other' },
          routeKey: `${hubId}::grok::${accountId}::synth-grok-other`,
          displayName: 'Grok Pending',
          accountAlias: '工作号',
          disambiguationLabel: 'Grok Pending · 工作号',
          providerId: 'grok' as const,
          locality: 'desktop_local_node' as const,
          executionNodeId: 'desktop-node-offline',
          collaborationMode: 'isolated_account' as const,
          onlineStatus: 'offline' as const,
          executionCapability: 'catalog_only_manual_bridge' as const,
          directDmCapability: 'catalog_only_manual_bridge' as const,
          connectorState: 'login_required' as const,
          visibilityScope: 'owner_only' as const,
          enabled: true,
          acceptsDelegation: false,
          capabilities: []
        },
        {
          tenantId: 'default',
          route: { hubId, providerId: 'grok' as const, accountId, botId },
          routeKey,
          displayName: 'Grok 助手',
          accountAlias: '工作号',
          disambiguationLabel: 'Grok 助手 · 工作号',
          providerId: 'grok' as const,
          locality: 'desktop_local_node' as const,
          executionNodeId: 'desktop-node-macmini',
          collaborationMode: 'isolated_account' as const,
          onlineStatus: 'online' as const,
          executionCapability: 'catalog_only_manual_bridge' as const,
          directDmCapability: 'remote_isolated_relay' as const,
          connectorState: 'ready' as const,
          visibilityScope: 'owner_only' as const,
          enabled: true,
          acceptsDelegation: false,
          capabilities: []
        }
      ],
      nodes: [
        {
          tenantId: 'default',
          ownerId: 'usr_1',
          nodeId: 'desktop-node-macmini',
          hubId,
          accountId,
          displayName: 'Mac Mini QA',
          platform: 'mac' as const,
          status: 'online' as const,
          exposedBotKeys: [],
          directDmBotKeys: [routeKey],
          catalogBotKeys: [routeKey],
          lastHeartbeatAtMs: Date.now()
        }
      ]
    }

    useHubConnectionStore.setState({
      activeProfileId: 'prof-1',
      activeAccountId: accountId,
      profiles: [
        {
          id: 'prof-1',
          hubId,
          displayName: 'QA Loopback Hub',
          endpointUrl: 'http://127.0.0.1:18851',
          accounts: [
            {
              accountId,
              tenantId: 'default',
              ownerId: 'usr_1',
              deviceId: 'dev_1',
              deviceName: 'Web QA',
              deviceKeyFingerprint: 'fp_synth_1',
              sessionId: 'sess_synth_1',
              scopes: ['sync:read', 'sync:write'],
              accessToken: '',
              refreshToken: '',
              accessExpiresAtMs: Date.now() + 3600_000,
              refreshExpiresAtMs: Date.now() + 86400_000,
              pairedAtMs: Date.now()
            }
          ],
          clockOffsetMs: 0,
          userAuthEnabled: true,
          hubVersion: '0.27.1',
          protocolVersion: 'hub-protocol/1.0',
          minClientVersion: '0.27.0',
          compatibility: null,
          latencyMs: 5,
          serverTimeMs: Date.now(),
          tlsEnabled: false,
          lastError: null,
          lastProbedAtMs: Date.now(),
          connectionState: 'connected',
          hubRuntime: 'rust',
          wsUrl: 'ws://127.0.0.1:18851/api/hub/v1/ws'
        }
      ],
      scopedData: { [scopeKey]: scoped }
    })
    useBotStore.setState({
      bots: [],
      accounts: {},
      selectedBotId: null,
      infoPanelOpen: true,
      settingsOpen: false
    })

    const proxyBot: Bot = {
      id: botId,
      name: 'Grok 助手',
      emoji: '',
      description: '',
      platformId: 'grok',
      groupId: 'g-work',
      accountIds: [accountId],
      activeAccountId: accountId,
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }
    const proxyAccount: BotAccount = {
      id: accountId,
      platformId: 'grok',
      displayName: '工作号',
      handle: '工作号',
      status: 'online'
    }

    const container = mount(
      createElement(
        InfoPanel as React.FC<{ overrideBot?: Bot; overrideAccount?: BotAccount }>,
        {
          overrideBot: proxyBot,
          overrideAccount: proxyAccount
        }
      )
    )

    const text = container.textContent ?? ''
    // Clean remote execution summary rendered
    expect(findByTestId(container, 'info-panel-remote-summary')).not.toBeNull()
    expect(text).toContain('Grok 助手')
    expect(text).toMatch(/Bot 详情|Bot details/)
    expect(text).toMatch(/节点与同步|Sync & nodes/)
    // Zero desktop credential/login paste forms
    expect(text).not.toContain('Grok Bot 账号登录与导入')
    expect(text).not.toContain('粘贴凭据')
    expect(text).not.toContain('Paste credentials')
    expect(text).not.toContain('登录窗口')
    expect(text).not.toContain('默认浏览器授权')
    expect(text).not.toContain('WorkosCursorSessionToken')
    // Zero always-visible raw IDs before user expands diagnostics
    expect(findAll(container, (n) => n.getAttribute('data-testid') === 'info-panel-bot-tuple')).toHaveLength(0)
    expect(text).not.toContain(accountId)
    expect(text).not.toContain(hubId)

    // Expanding diagnostics toggle reveals tuple on demand
    const toggle = findByTestId(container, 'info-panel-diagnostics-toggle')
    expect(toggle).not.toBeNull()
    act(() => {
      clickNode(toggle!)
    })
    expect(findByTestId(container, 'info-panel-bot-tuple')).not.toBeNull()
    expect(container.textContent).toContain(hubId)
    expect(container.textContent).toContain(accountId)
  })
})
