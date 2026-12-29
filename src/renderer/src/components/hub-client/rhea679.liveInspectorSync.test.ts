import { testDoc, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotRouteTuple, HubBotDirectoryItem } from '@shared/hub/types'
import { HubGeminiConfigSection } from '@/components/gemini/GeminiInfoSections'
import * as hubClient from '@/services/hubClient'
import type { HubCloudConnectorView } from '@/services/hubClient'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore
} from '@/store/hubConnectionStore'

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

function makeFixture() {
  const hubId = 'hub-rhea679-unit'
  const accountId = 'acct_unit_a'
  const botId = 'bot_alpha'
  const connectorId = 'conn_gemini_unit_1'
  const route: BotRouteTuple = {
    hubId,
    providerId: 'gemini',
    accountId,
    botId
  }
  const routeKey = `${hubId}::gemini::${accountId}::${botId}`
  const scopeKey = makeHubScopeKey(hubId, accountId)

  const connectorV1: HubCloudConnectorView = {
    id: connectorId,
    connectorId,
    providerId: 'gemini',
    accountId,
    botId,
    alias: 'AlphaBot',
    tier: 'T1',
    locality: 'hub_cloud_connector',
    state: 'ready',
    hasCredential: true,
    keyVersion: 1,
    keyFingerprint: 'fp_v1',
    configVersion: 2,
    revoked: false,
    lastTestStatus: 'ok',
    updatedAtMs: 1_700_000_001_000,
    config: {
      baseUrl: 'http://127.0.0.1:19999',
      model: 'gemini-2.5-flash',
      temperature: 0.2,
      systemInstruction: 'SYS_UNIT_V1',
      thinkingLevel: 'low',
      showThinking: false,
      enableSearchGrounding: false
    }
  }

  const botV1: HubBotDirectoryItem = {
    route,
    routeKey,
    tenantId: 'default',
    displayName: 'AlphaBot',
    accountAlias: 'Unit A',
    providerId: 'gemini',
    collaborationMode: 'isolated_account',
    locality: 'cloud_bot',
    onlineStatus: 'online',
    capabilities: ['search'],
    acceptsDelegation: true,
    enabled: true,
    disambiguationLabel: 'AlphaBot · Unit A (gemini)',
    configVersion: 2
  }

  const baseScoped = createEmptyScopedHubData(hubId, accountId)
  useHubConnectionStore.setState({
    profiles: [
      {
        id: 'prof_679',
        displayName: 'Unit Rust Hub',
        endpointUrl: 'http://127.0.0.1:18852',
        wsUrl: 'ws://127.0.0.1:18852/api/hub/v1/ws',
        hubId,
        hubVersion: '0.27.0',
        hubRuntime: 'rust',
        protocolVersion: 'hub-protocol/1.0',
        minClientVersion: '0.27.0',
        compatibility: null,
        latencyMs: 5,
        serverTimeMs: 1_700_000_001_000,
        clockOffsetMs: 0,
        tlsEnabled: false,
        userAuthEnabled: true,
        connectionState: 'connected',
        lastError: null,
        lastProbedAtMs: 1_700_000_001_000,
        accounts: [
          {
            accountId,
            tenantId: 'default',
            ownerId: 'usr_unit_a',
            deviceId: 'dev_unit_b',
            deviceName: 'Client B',
            deviceKeyFingerprint: 'devfp_b',
            sessionId: 'sess_b',
            accessToken: 'tok_unit_b',
            refreshToken: 'ref_unit_b',
            accessExpiresAtMs: Date.now() + 600_000,
            refreshExpiresAtMs: Date.now() + 86_400_000,
            scopes: ['sync:read', 'sync:write'],
            pairedAtMs: 1_700_000_000_000
          }
        ]
      }
    ],
    activeProfileId: 'prof_679',
    activeAccountId: accountId,
    wsStatus: 'connected',
    wsLastRevokeReason: null,
    scopedData: {
      [scopeKey]: {
        ...baseScoped,
        bots: [botV1],
        connectors: [connectorV1],
        configSeq: 2,
        entityVersions: { [`bot:${routeKey}`]: 2 }
      }
    }
  })

  const directoryRead = vi.spyOn(hubClient, 'fetchDirectoryBots').mockImplementation(async () =>
    [...useHubConnectionStore.getState().scopedData[scopeKey]!.bots])
  vi.spyOn(hubClient, 'fetchExecutionNodes').mockResolvedValue([])
  vi.spyOn(hubClient, 'fetchAccountPolicy').mockResolvedValue({
    hubId, accountId, tenantId: 'default', accountAlias: 'QA', providerId: 'gemini', ownerId: 'qa',
    collaborationMode: 'isolated_account', workspaceMode: 'isolated_account',
    revision: 'v3', denied: [], updatedAtMs: Date.now()
  })
  const connectorsRead = vi.spyOn(hubClient, 'listHubCloudConnectors').mockResolvedValue([connectorV1])
  return { hubId, accountId, botId, connectorId, route, routeKey, scopeKey, directoryRead, connectorsRead }
}

function getTextContent(node: unknown): string {
  if (!node) return ''
  if (typeof node === 'string') return node
  const rec = node as { textContent?: string; value?: string; children?: unknown[] }
  if (typeof rec.textContent === 'string' && rec.textContent.length > 0) return rec.textContent
  if (Array.isArray(rec.children)) return rec.children.map(getTextContent).join(' ')
  return ''
}

function getControlValue(node: unknown): string {
  const rec = node as Record<string, unknown>
  const propsKey = Object.keys(rec).find((k) => k.startsWith('__reactProps$'))
  const reactVal = propsKey ? (rec[propsKey] as Record<string, unknown>)['value'] : undefined
  if (typeof reactVal === 'string' || typeof reactVal === 'number') return String(reactVal)
  return typeof rec['value'] === 'string' ? rec['value'] : ''
}

describe('RHEA-679 Finding 2: bot.updated WS projection & already-open HubGeminiConfigSection live sync', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    for (const { root, container } of roots) {
      act(() => root.unmount())
      testDoc.body.removeChild(container)
    }
    roots = []
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('projects non-secret bot.updated fields into scopedData.connectors & bots, respects hubId/version guards, and schedules debounced directory refresh', async () => {
    const { hubId, accountId, connectorId, route, routeKey, scopeKey, connectorsRead } = makeFixture()

    // 1. Out-of-order / stale version (configVersion = 2 <= 2) must be dropped
    useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, {
      opaqueCursor: '',
      conversationId: '__hub__',
      event: {
        eventId: 'evt_stale',
        conversationId: '__hub__',
        visibleSeq: 2,
        type: 'bot.updated',
        actorId: 'usr_unit_a',
        occurredAtMs: 1_700_000_002_000,
        payload: {
          hubId,
          configSeq: 2,
          configVersion: 2,
          entityVersion: 2,
          route,
          routeKey,
          connectorId,
          displayName: 'StaleName',
          model: 'stale-model'
        }
      }
    })
    expect(useHubConnectionStore.getState().scopedData[scopeKey]?.connectors?.[0]?.config?.model).toBe(
      'gemini-2.5-flash'
    )
    expect(connectorsRead).not.toHaveBeenCalled()

    // 2. Cross-hub event (different hubId) must be dropped
    useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, {
      opaqueCursor: '',
      conversationId: '__hub__',
      event: {
        eventId: 'evt_wrong_hub',
        conversationId: '__hub__',
        visibleSeq: 99,
        type: 'bot.updated',
        actorId: 'usr_unit_a',
        occurredAtMs: 1_700_000_009_000,
        payload: {
          hubId: 'hub-other',
          configSeq: 99,
          configVersion: 99,
          entityVersion: 99,
          route: { ...route, hubId: 'hub-other' },
          routeKey,
          connectorId,
          displayName: 'ForeignBot',
          model: 'foreign-model'
        }
      }
    })
    expect(useHubConnectionStore.getState().scopedData[scopeKey]?.connectors?.[0]?.config?.model).toBe(
      'gemini-2.5-flash'
    )

    // 3. Valid newer bot.updated (configVersion = 5) projects connector & bot metadata immediately + debounces the directory refresh
    useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, {
      opaqueCursor: '',
      conversationId: '__hub__',
      event: {
        eventId: 'evt_v5',
        conversationId: '__hub__',
        visibleSeq: 5,
        type: 'bot.updated',
        actorId: 'usr_unit_a',
        occurredAtMs: 1_700_000_005_000,
        payload: {
          hubId,
          configSeq: 5,
          configVersion: 5,
          entityVersion: 5,
          route,
          routeKey,
          connectorId,
          displayName: '星辰架构师',
          previousDisplayName: 'AlphaBot',
          avatar: { kind: 'emoji', value: '✨' },
          role: 'architect',
          groupId: 'bgrp_core',
          enabled: true,
          onlineStatus: 'online',
          acceptsDelegation: false,
          state: 'ready',
          revoked: false,
          hasCredential: true,
          keyVersion: 2,
          keyFingerprint: 'fp_v2',
          lastTestStatus: 'failed',
          lastTestErrorCode: 'UPSTREAM_429',
          model: 'gemini-2.5-pro',
          temperature: 0.85,
          thinkingLevel: 'high',
          showThinking: true,
          enableSearchGrounding: true
        }
      }
    })

    const nextScope = useHubConnectionStore.getState().scopedData[scopeKey]!
    const nextConn = nextScope.connectors![0]!
    expect(nextConn.alias).toBe('星辰架构师')
    expect(nextConn.configVersion).toBe(5)
    expect(nextConn.keyVersion).toBe(2)
    expect(nextConn.keyFingerprint).toBe('fp_v2')
    expect(nextConn.lastTestStatus).toBe('failed')
    expect(nextConn.lastTestErrorCode).toBe('UPSTREAM_429')
    expect(nextConn.config?.model).toBe('gemini-2.5-pro')
    expect(nextConn.config?.temperature).toBe(0.85)
    expect(nextConn.config?.thinkingLevel).toBe('high')
    expect(nextConn.config?.showThinking).toBe(true)
    expect(nextConn.config?.enableSearchGrounding).toBe(true)

    const nextBot = nextScope.bots[0]!
    expect(nextBot.displayName).toBe('星辰架构师')
    expect(nextBot.avatar).toEqual({ kind: 'emoji', value: '✨' })
    expect(nextBot.role).toBe('architect')
    expect(nextBot.groupId).toBe('bgrp_core')
    expect(nextBot.acceptsDelegation).toBe(false)
    expect(nextBot.configVersion).toBe(5)

    // 150ms debounced directory refresh fires for authoritative systemInstruction sync
    expect(connectorsRead).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(150)
    expect(connectorsRead).toHaveBeenCalledTimes(1)
  })

  it('refreshes an already-open HubGeminiConfigSection live without remounting even after local loadConnectors() cached v1', async () => {
    const { hubId, accountId, botId, connectorId, route, routeKey, scopeKey, connectorsRead } =
      makeFixture()

    const { container } = mount(
      createElement(HubGeminiConfigSection, {
        providerId: 'gemini',
        botId,
        accountId
      })
    )

    // Flush mount-time `loadConnectors()` promise so local `connectors` state is populated with v1
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    const inspector = findByTestId(container, `hub-gemini-inspector-${connectorId}`)
    expect(inspector).toBeTruthy()
    const tempSliderBefore = findByTestId(
      container,
      `inspector-provider-temperature-${connectorId}`
    ) as unknown as { value: string }
    const promptBefore = findByTestId(
      container,
      `inspector-gemini-system-prompt-${connectorId}`
    ) as unknown as { value: string }
    const thinkingBefore = findByTestId(
      container,
      `inspector-gemini-thinking-${connectorId}`
    ) as unknown as { checked: boolean }
    const searchBefore = findByTestId(
      container,
      `inspector-gemini-search-${connectorId}`
    ) as unknown as { checked: boolean }
    const levelBefore = findByTestId(
      container,
      `inspector-gemini-thinking-level-${connectorId}`
    ) as unknown as { value: string }

    expect(getTextContent(inspector)).toContain('gemini-2.5-flash')
    expect(tempSliderBefore.value).toBe('0.2')
    expect(promptBefore.value).toBe('SYS_UNIT_V1')

    const prev = useHubConnectionStore.getState().scopedData[scopeKey]!
    const updatedConn: HubCloudConnectorView = {
      ...prev.connectors![0]!,
      alias: '星辰架构师',
      configVersion: 6,
      updatedAtMs: 1_700_000_006_000,
      config: {
        ...(prev.connectors![0]!.config ?? {}),
        model: 'gemini-2.5-pro',
        temperature: 0.85,
        thinkingLevel: 'high',
        showThinking: true,
        enableSearchGrounding: true,
        systemInstruction: 'SYS_UNIT_V2_LIVE'
      }
    }
    connectorsRead.mockClear().mockResolvedValue([updatedConn])
    expect(thinkingBefore.checked).toBe(false)
    expect(searchBefore.checked).toBe(false)
    expect(getControlValue(levelBefore)).toBe('low')

    // Now Client A updates config -> Rust Hub pushes `bot.updated` WS event to already-open Client B
    act(() => {
      useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, {
        opaqueCursor: '',
        conversationId: '__hub__',
        event: {
          eventId: 'evt_v6',
          conversationId: '__hub__',
          visibleSeq: 6,
          type: 'bot.updated',
          actorId: 'usr_unit_a',
          occurredAtMs: 1_700_000_006_000,
          payload: {
            hubId,
            configSeq: 6,
            configVersion: 6,
            entityVersion: 6,
            route,
            routeKey,
            connectorId,
            displayName: '星辰架构师',
            model: 'gemini-2.5-pro',
            temperature: 0.85,
            thinkingLevel: 'high',
            showThinking: true,
            enableSearchGrounding: true,
            hasSystemInstruction: true
          }
        }
      })
    })

    // Even BEFORE 150ms sync completes, Model/Temperature/Checkboxes/ThinkingLevel already updated live!
    expect(getTextContent(inspector)).toContain('gemini-2.5-pro')
    expect(tempSliderBefore.value).toBe('0.85')
    expect(thinkingBefore.checked).toBe(true)
    expect(searchBefore.checked).toBe(true)
    expect(getControlValue(levelBefore)).toBe('high')

    // After 150ms debounced directory refresh completes, authoritative systemInstruction updates live too!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(connectorsRead).toHaveBeenCalledTimes(1)
    expect(connectorsRead).toHaveBeenCalledWith(expect.anything(), true)
    expect(promptBefore.value).toBe('SYS_UNIT_V2_LIVE')
    expect(getTextContent(inspector)).toContain('星辰架构师')
  })
})

describe('RHEA-762 private directory live changes', () => {
  const store = useHubConnectionStore
  const previous = store.getState()
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => {
    store.setState(previous, true)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  function setup() {
    const { hubId, accountId, scopeKey, directoryRead } = makeFixture()
    const active = () => store.getState().getActiveScopedData()!
    const cloud = active().bots[0]!
    const route = { hubId, accountId, providerId: 'gemini-web' as const, botId: 'mac' }
    const routeKey = [hubId, route.providerId, accountId, route.botId].join('::')
    const local: HubBotDirectoryItem = {
      ...cloud, route, routeKey, providerId: route.providerId, locality: 'desktop_local_node',
      disambiguationLabel: 'AlphaBot · Unit A (gemini-web)',
      visibilityScope: 'owner_only', executionNodeId: 'mac', connectorState: 'ready',
      executionCapability: 'remote_isolated_relay'
    }
    const setBots = (bots: HubBotDirectoryItem[]) => store.setState({
      scopedData: { [scopeKey]: { ...active(), bots } }
    })
    const sync = vi.fn(async () => {})
    store.setState({ syncActiveHub: sync })
    const emit = (type: string, version: number, patch: Record<string, unknown>) =>
      store.getState().applyLiveWsEventForTest(hubId, accountId, {
        conversationId: '__hub__', opaqueCursor: '',
        event: { eventId: String(version), conversationId: '__hub__', visibleSeq: version,
          type, actorId: accountId, occurredAtMs: Date.now(),
          payload: { route, routeKey, configSeq: version, ...patch } }
      })
    return { cloud, local, active, setBots, emit, sync, accountId, hubId, directoryRead }
  }

  it('fetches new routes through the authorized snapshot and coalesces status and scope changes', async () => {
    const { cloud, local, active, emit, directoryRead, sync } = setup()
    directoryRead.mockResolvedValueOnce([cloud, local])
    emit('bot.updated', 3, { displayName: 'Mac', visibilityScope: 'owner_only' })
    expect(active().bots).toEqual([cloud])
    await vi.advanceTimersByTimeAsync(150)
    expect(active().bots).toEqual([cloud, local])
    emit('bot.updated', 4, { connectorState: 'auth_expired', executionCapability: 'catalog_only_manual_bridge',
      visibilityScope: 'shared_workspace', workspaceId: 'ws_demo' })
    expect(active().bots[1]).toMatchObject({ connectorState: 'auth_expired', executionCapability: 'catalog_only_manual_bridge',
      visibilityScope: 'shared_workspace', workspaceId: 'ws_demo' })
    emit('bot.updated', 5, { connectorState: 'ready', visibilityScope: 'owner_only' })
    emit('bot.updated', 4, { connectorState: 'error' })
    expect(active().bots[1]).toMatchObject({ connectorState: 'ready', visibilityScope: 'owner_only' })
    expect(active().bots[1]?.workspaceId).toBeUndefined()
    expect(directoryRead).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(150)
    expect(directoryRead).toHaveBeenCalledTimes(2)
    expect(sync).not.toHaveBeenCalled()
  })

  it('keeps owner routes and node bindings during scope narrowing and mode switches', async () => {
    const { cloud, local, active, setBots, emit, sync, hubId, accountId } = setup()
    const getStatus = vi.fn(async () => ({ hubId, accountId, exposedBotKeys: [local.routeKey] }))
    vi.stubGlobal('window', { ...window, botark: { executionNode: { getStatus } } })
    setBots([cloud, local])
    emit('bot.revoked', 3, { reason: 'bot_scope_owner_only' })
    expect(sync).toHaveBeenCalledOnce()
    expect(active().bots).toEqual([cloud, local])
    setBots([cloud, { ...local, visibilityScope: 'shared_workspace', workspaceId: 'ws_old' },
      { ...cloud, route: { ...cloud.route, accountId: 'other' }, routeKey: 'foreign' }])
    vi.spyOn(hubClient, 'updateWorkspaceMembership').mockImplementation(async (_, input) => ({
      deduplicated: false,
      policy: { hubId, accountId, tenantId: 'default', accountAlias: 'QA', providerId: 'gemini' as const, ownerId: 'qa',
        collaborationMode: input.workspaceMode, workspaceMode: input.workspaceMode, workspaceId: input.workspaceId ?? undefined,
        revision: 'v3', denied: [], updatedAtMs: Date.now() },
      impact: { nextMode: input.workspaceMode, nextRevision: 'v3', revokedGroupConversationIds: [],
        revokedDelegationIds: [], revokedGrantIds: [], closedStreamCount: 0, dmHistoryMigrated: false as const, credentialsIsolated: true as const }
    }))
    for (const mode of ['isolated_account', 'shared_workspace'] as const) {
      const result = await store.getState().switchCollaborationMode(mode, mode === 'shared_workspace' ? 'ws_new' : undefined)
      expect(result.ok).toBe(true)
      expect(active().bots.map(b => b.routeKey)).toEqual([cloud.routeKey, local.routeKey])
      expect(active().bots[1]?.visibilityScope).toBe('owner_only')
      expect(active().bots[1]?.workspaceId).toBeUndefined()
    }
    expect(getStatus).not.toHaveBeenCalled()
  })
})
