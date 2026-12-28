import { FakeEvent, changeInputValue, clickNode, findByTestId, testDoc } from '@/components/hub/_testDom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resetDesktopVaultBridgeStateForTest,
  resolveDesktopProxyHubId
} from '@/services/desktopHubVaultBridge'
import {
  deduplicateServerProfiles,
  makeHubScopeKey,
  resolveTrustedCanonicalPublicOrigin,
  useHubConnectionStore,
  type HubServerProfile,
  type PairedAccountSession
} from '@/store/hubConnectionStore'
import { ServerConnectionPanel } from './ServerConnectionPanel'

const initialStoreState = useHubConnectionStore.getState()

function makeAccount(accountId: string, overrides: Partial<PairedAccountSession> = {}): PairedAccountSession {
  return {
    accountId,
    tenantId: 'tenant_main',
    ownerId: `usr_${accountId}`,
    deviceId: `dev_${accountId}`,
    deviceName: 'Mac ARM64 Desktop',
    deviceKeyFingerprint: `fp_${accountId}`,
    sessionId: `sess_${accountId}`,
    accessToken: '__botark_desktop_safe_storage__',
    refreshToken: '__botark_desktop_safe_storage__',
    accessExpiresAtMs: Date.now() + 600_000,
    refreshExpiresAtMs: Date.now() + 86_400_000,
    scopes: ['sync:read', 'messages:write'],
    pairedAtMs: Date.now() - 10_000,
    authState: 'active',
    ...overrides
  }
}

function makeProfile(overrides: Partial<HubServerProfile> = {}): HubServerProfile {
  return {
    id: 'srv_existing',
    displayName: 'Local Hub',
    endpointUrl: 'http://127.0.0.1:18852',
    wsUrl: 'ws://127.0.0.1:18852/api/hub/v1/ws',
    hubId: 'hub-prod-rust',
    hubVersion: '0.27.1',
    hubRuntime: 'rust',
    protocolVersion: 'hub-protocol/1.0',
    minClientVersion: '0.27.0',
    compatibility: {
      compatible: true,
      upgradeRequired: false,
      mode: 'full',
      reasonCode: 'ok',
      clientVersion: '0.27.1',
      minClientVersion: '0.27.0',
      preserveLocalData: true,
      preserveOfflineOutbox: true
    },
    latencyMs: 8,
    serverTimeMs: Date.now(),
    clockOffsetMs: 0,
    tlsEnabled: false,
    userAuthEnabled: true,
    publicOrigin: 'https://bots.example.test',
    connectionState: 'connected',
    lastError: null,
    lastProbedAtMs: Date.now() - 5_000,
    accounts: [makeAccount('acct_admin')],
    ...overrides
  }
}

function makeHealthyResponse(params: {
  hubId: string
  publicOrigin?: string | null
  endpointUrl: string
}) {
  return {
    ok: true,
    hubId: params.hubId,
    hubVersion: '0.27.1',
    hubRuntime: 'rust',
    capabilities: ['sync:v1', 'auth:users'],
    userAuthEnabled: true,
    latencyMs: 12,
    serverTimeMs: Date.now(),
    clockSkewMs: 0,
    tlsEnabled: params.endpointUrl.startsWith('https://'),
    replayProtection: true,
    handshake: {
      hubId: params.hubId,
      hubVersion: '0.27.1',
      protocolVersion: 'hub-protocol/1.0',
      supportedProtocolVersions: ['hub-protocol/1.0'],
      minClientVersion: '0.27.0',
      readOnlyDegradedSupported: true,
      capabilities: ['sync:v1', 'auth:users'],
      wsPath: '/api/hub/v1/ws',
      serverTimeMs: Date.now(),
      ...(params.publicOrigin !== undefined ? { publicOrigin: params.publicOrigin } : {})
    },
    compatibility: {
      compatible: true,
      upgradeRequired: false,
      mode: 'full',
      reasonCode: 'ok',
      minClientVersion: '0.27.0'
    }
  }
}

function mountPanel() {
  const el = testDoc.createElement('div')
  testDoc.body.appendChild(el)
  const root = createRoot(el as unknown as Element)
  return {
    el,
    render: async () => {
      await act(async () => {
        root.render(createElement(ServerConnectionPanel))
      })
    },
    unmount: () => {
      act(() => root.unmount())
      testDoc.body.removeChild(el)
    }
  }
}

describe('RHEA-759: Same-Hub endpoint migration, canonical publicOrigin, TLS guard & regressions', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    resetDesktopVaultBridgeStateForTest()
    useHubConnectionStore.setState(initialStoreState, true)
    useHubConnectionStore.setState({
      profiles: [],
      activeProfileId: null,
      activeAccountId: null,
      scopedData: {},
      wsStatus: 'disconnected',
      pendingSwitch: null,
      pendingEndpointMigration: null,
      notice: null
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    resetDesktopVaultBridgeStateForTest()
    Reflect.deleteProperty(window, 'api')
    Reflect.deleteProperty(window, 'electron')
    useHubConnectionStore.setState(initialStoreState, true)
  })

  it('Mac 0.27.1 repro: adding canonical HTTPS domain for existing loopback Hub explains conflict without transient 2-card drop, supports Cancel, and updates + reconnects + keeps reversible config on Confirm', async () => {
    const existing = makeProfile({
      id: 'srv_mac_local',
      displayName: 'http://127.0.0.1:18852',
      endpointUrl: 'http://127.0.0.1:18852',
      wsUrl: 'ws://127.0.0.1:18852/api/hub/v1/ws',
      hubId: 'hub-prod-rust',
      publicOrigin: 'https://bots.example.test',
      accounts: [makeAccount('acct_admin')]
    })
    const scopeKey = makeHubScopeKey('hub-prod-rust', 'acct_admin')

    const upsert = vi.fn(async () => ({ ok: true }))
    const setActive = vi.fn(async (active: unknown) => ({ ok: true, active }))
    const abortScope = vi.fn(async () => ({ aborted: 1 }))
    const testConnection = vi.fn(async (input: { endpointUrl: string }) =>
      makeHealthyResponse({
        hubId: 'hub-prod-rust',
        publicOrigin: 'https://bots.example.test',
        endpointUrl: input.endpointUrl
      })
    )

    Object.assign(window, {
      api: {
        serverProfiles: {
          testConnection,
          upsert,
          setActive,
          abortScope,
          getStorageHealth: async () => ({ available: true })
        }
      }
    })

    const syncActiveHub = vi.fn(async () => {})
    const connectActiveWs = vi.fn(async () => {
      useHubConnectionStore.setState({ wsStatus: 'connected' })
    })

    useHubConnectionStore.setState({
      profiles: [existing],
      activeProfileId: existing.id,
      activeAccountId: 'acct_admin',
      wsStatus: 'connected',
      scopedData: {
        [scopeKey]: {
          hubId: 'hub-prod-rust',
          accountId: 'acct_admin',
          previews: [],
          conversationsById: {},
          messagesByConversationId: {},
          cursorsByConversationId: {},
          bots: [],
          nodes: [],
          policy: null,
          workspaceContacts: [],
          delegations: [],
          connectors: [],
          collabSupported: true,
          collabRuns: [],
          collabThreads: [],
          activeTopicByConversationId: {},
          offlineOutbox: [],
          activeConversationId: 'conv_main',
          lastCollaborationImpact: null,
          offlineNodeAlert: null,
          authMe: null,
          authDevices: [],
          authDeviceTotalCount: 0,
          authDeviceCounts: null,
          authDeviceAuditCount: 0,
          lastSyncedAtMs: Date.now()
        }
      },
      syncActiveHub,
      connectActiveWs
    })

    const mounted = mountPanel()
    try {
      await mounted.render()

      // Step 1: User adds canonical HTTPS domain for the same Hub
      act(() => {
        changeInputValue(findByTestId(mounted.el, 'server-name-input'), '')
        changeInputValue(findByTestId(mounted.el, 'server-url-input'), 'https://bots.example.test')
      })
      await act(async () => {
        findByTestId(mounted.el, 'add-server-form')?.dispatchEvent(
          new FakeEvent('submit', { bubbles: true })
        )
      })

      // Never creates a transient second card; never silently calls desktop upsert!
      expect(useHubConnectionStore.getState().profiles).toHaveLength(1)
      expect(useHubConnectionStore.getState().profiles[0]?.endpointUrl).toBe('http://127.0.0.1:18852')
      expect(upsert).not.toHaveBeenCalled()

      // Conflict explanation banner is shown with recommended canonical publicOrigin
      const banner = findByTestId(mounted.el, 'endpoint-migration-confirm')
      expect(banner).toBeTruthy()
      expect(findByTestId(mounted.el, 'migration-existing-url')?.textContent).toContain('http://127.0.0.1:18852')
      expect(findByTestId(mounted.el, 'migration-candidate-url')?.textContent).toContain('https://bots.example.test')
      expect(findByTestId(mounted.el, 'migration-canonical-origin')?.textContent).toContain('https://bots.example.test')
      expect(findByTestId(mounted.el, 'migration-canonical-origin')?.textContent).toContain('推荐')

      // Step 2: Cancel leaves everything untouched
      await act(async () => {
        clickNode(findByTestId(mounted.el, 'cancel-endpoint-migration'))
      })
      expect(findByTestId(mounted.el, 'endpoint-migration-confirm')).toBeFalsy()
      expect(useHubConnectionStore.getState().profiles[0]?.endpointUrl).toBe('http://127.0.0.1:18852')
      expect(upsert).not.toHaveBeenCalled()

      // Step 3: Submit again and confirm updating existing server address
      await act(async () => {
        findByTestId(mounted.el, 'add-server-form')?.dispatchEvent(
          new FakeEvent('submit', { bubbles: true })
        )
      })
      await act(async () => {
        clickNode(findByTestId(mounted.el, 'confirm-endpoint-migration-recommended'))
      })

      const stateAfter = useHubConnectionStore.getState()
      expect(stateAfter.pendingEndpointMigration).toBeNull()
      expect(stateAfter.profiles).toHaveLength(1)
      const updated = stateAfter.profiles[0]!
      expect(updated.id).toBe('srv_mac_local')
      expect(updated.endpointUrl).toBe('https://bots.example.test')
      expect(updated.wsUrl).toBe('wss://bots.example.test/api/hub/v1/ws')
      expect(updated.tlsEnabled).toBe(true)
      expect(updated.previousEndpointUrl).toBe('http://127.0.0.1:18852')
      expect(updated.accounts).toHaveLength(1)
      expect(updated.accounts[0]?.accountId).toBe('acct_admin')
      expect(updated.accounts[0]?.sessionId).toBe('sess_acct_admin')
      expect(stateAfter.scopedData[scopeKey]?.activeConversationId).toBe('conv_main')

      // Desktop main process & proxy origin map updated cleanly; old loopback origin cleared
      expect(abortScope).toHaveBeenCalledWith({ hubId: 'hub-prod-rust' })
      expect(upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          hubId: 'hub-prod-rust',
          endpointUrl: 'https://bots.example.test',
          allowIsolatedLoopback: false
        })
      )
      expect(resolveDesktopProxyHubId('https://bots.example.test')).toBe('hub-prod-rust')
      expect(resolveDesktopProxyHubId('http://127.0.0.1:18852')).toBeNull()

      // Active session synced and WebSocket reconnected on the migrated endpoint
      expect(setActive).toHaveBeenCalledWith({ hubId: 'hub-prod-rust', accountId: 'acct_admin' })
      expect(syncActiveHub).toHaveBeenCalledOnce()
      expect(connectActiveWs).toHaveBeenCalledWith('conv_main')
      expect(stateAfter.wsStatus).toBe('connected')

      // Reversible configuration row appears on the server card
      expect(findByTestId(mounted.el, 'previous-endpoint-row-hub-prod-rust')?.textContent).toContain(
        'http://127.0.0.1:18852'
      )
    } finally {
      mounted.unmount()
    }
  })

  it('defaults to trusted canonical HTTPS publicOrigin when user enters an alias URL, verifies it before switching, and rejects spoofed or non-HTTPS publicOrigin', async () => {
    expect(resolveTrustedCanonicalPublicOrigin('https://bots.example.test/')).toBe(
      'https://bots.example.test'
    )
    expect(resolveTrustedCanonicalPublicOrigin('http://bots.example.test')).toBeNull()
    expect(resolveTrustedCanonicalPublicOrigin('http://127.0.0.1:18852')).toBeNull()
    expect(resolveTrustedCanonicalPublicOrigin('https://bots.example.test/subpath')).toBeNull()
    expect(resolveTrustedCanonicalPublicOrigin('javascript:alert(1)')).toBeNull()

    const existing = makeProfile({
      id: 'srv_loopback',
      endpointUrl: 'http://127.0.0.1:18852',
      hubId: 'hub-prod-rust',
      publicOrigin: null
    })
    useHubConnectionStore.setState({
      profiles: [existing],
      activeProfileId: existing.id,
      activeAccountId: 'acct_admin'
    })

    let canonicalHubId = 'hub-attacker-spoof'
    const testConnection = vi.fn(async (input: { endpointUrl: string }) => {
      if (input.endpointUrl === 'http://localhost:18852') {
        return makeHealthyResponse({
          hubId: 'hub-prod-rust',
          publicOrigin: 'https://canonical.example.test',
          endpointUrl: input.endpointUrl
        })
      }
      if (input.endpointUrl === 'http://127.0.0.1:18852') {
        // Re-probing trusted existing endpoint confirms authoritative publicOrigin!
        return makeHealthyResponse({
          hubId: 'hub-prod-rust',
          publicOrigin: 'https://canonical.example.test',
          endpointUrl: input.endpointUrl
        })
      }
      return makeHealthyResponse({
        hubId: canonicalHubId,
        publicOrigin: 'https://canonical.example.test',
        endpointUrl: input.endpointUrl
      })
    })
    Object.assign(window, {
      api: {
        serverProfiles: {
          testConnection,
          upsert: async () => ({ ok: true }),
          setActive: async (active: unknown) => ({ ok: true, active }),
          abortScope: async () => ({ aborted: 0 })
        }
      }
    })

    const submitted = await useHubConnectionStore.getState().submitServerEndpoint({
      displayName: 'Alias',
      endpointUrl: 'http://localhost:18852'
    })
    expect(submitted.ok).toBe(true)
    if (!submitted.ok) return
    expect(submitted.outcome).toBe('same_hub_conflict')
    expect(submitted.migration?.canonicalPublicOrigin).toBe('https://canonical.example.test')
    expect(submitted.migration?.recommendedEndpointUrl).toBe('https://canonical.example.test')

    // Spoofed canonical target returning a different Hub ID fails closed!
    const spoofedAttempt = await useHubConnectionStore
      .getState()
      .confirmPendingEndpointMigration({ targetEndpointUrl: 'https://canonical.example.test' })
    expect(spoofedAttempt.ok).toBe(false)
    if (!spoofedAttempt.ok) {
      expect(spoofedAttempt.code).toBe('DIFFERENT_HUB_ID')
    }
    expect(useHubConnectionStore.getState().profiles[0]?.endpointUrl).toBe('http://127.0.0.1:18852')

    // Once canonical HTTPS target returns matching Hub ID, default recommendation succeeds!
    canonicalHubId = 'hub-prod-rust'
    useHubConnectionStore.setState({
      syncActiveHub: async () => {},
      connectActiveWs: async () => {}
    })
    const confirmed = await useHubConnectionStore.getState().confirmPendingEndpointMigration()
    expect(confirmed.ok).toBe(true)
    expect(useHubConnectionStore.getState().profiles[0]?.endpointUrl).toBe(
      'https://canonical.example.test'
    )
  })

  it('blocks TLS downgrade from HTTPS to cleartext HTTP during add-conflict and requires explicit opt-in for reversible loopback rollback', async () => {
    const existingHttps = makeProfile({
      id: 'srv_https',
      displayName: 'Production HTTPS',
      endpointUrl: 'https://bots.example.test',
      wsUrl: 'wss://bots.example.test/api/hub/v1/ws',
      tlsEnabled: true,
      hubId: 'hub-prod-rust',
      publicOrigin: 'https://bots.example.test',
      previousEndpointUrl: 'http://127.0.0.1:18852'
    })

    const upsert = vi.fn(async () => ({ ok: true }))
    const testConnection = vi.fn(async (input: { endpointUrl: string }) =>
      makeHealthyResponse({
        hubId: 'hub-prod-rust',
        publicOrigin: 'https://bots.example.test',
        endpointUrl: input.endpointUrl
      })
    )
    Object.assign(window, {
      api: {
        serverProfiles: {
          testConnection,
          upsert,
          setActive: async (active: unknown) => ({ ok: true, active }),
          abortScope: async () => ({ aborted: 0 })
        }
      }
    })

    useHubConnectionStore.setState({
      profiles: [existingHttps],
      activeProfileId: existingHttps.id,
      activeAccountId: 'acct_admin',
      syncActiveHub: async () => {},
      connectActiveWs: async () => {}
    })

    const mounted = mountPanel()
    try {
      await mounted.render()

      // Attempt to add http://127.0.0.1:18852 while HTTPS profile already exists for same Hub
      act(() => {
        changeInputValue(findByTestId(mounted.el, 'server-url-input'), 'http://127.0.0.1:18852')
      })
      await act(async () => {
        findByTestId(mounted.el, 'add-server-form')?.dispatchEvent(
          new FakeEvent('submit', { bubbles: true })
        )
      })

      expect(findByTestId(mounted.el, 'migration-tls-downgrade-warning')).toBeTruthy()
      expect(findByTestId(mounted.el, 'confirm-endpoint-migration-candidate')).toBeFalsy()

      // Direct store confirmation of HTTP downgrade in add-conflict mode is forbidden
      const denied = await useHubConnectionStore.getState().confirmPendingEndpointMigration({
        targetEndpointUrl: 'http://127.0.0.1:18852',
        allowExplicitLoopbackDowngrade: true
      })
      expect(denied.ok).toBe(false)
      if (!denied.ok) expect(denied.code).toBe('TLS_DOWNGRADE_FORBIDDEN')
      expect(useHubConnectionStore.getState().profiles[0]?.endpointUrl).toBe('https://bots.example.test')

      await act(async () => {
        clickNode(findByTestId(mounted.el, 'cancel-endpoint-migration'))
      })

      // Reversible rollback from HTTPS -> previous loopback HTTP requires explicit confirmation
      await act(async () => {
        clickNode(findByTestId(mounted.el, 'revert-endpoint-hub-prod-rust'))
      })
      expect(useHubConnectionStore.getState().profiles[0]?.endpointUrl).toBe('https://bots.example.test')
      expect(useHubConnectionStore.getState().pendingEndpointMigration?.mode).toBe('revert_tls_downgrade')
      expect(findByTestId(mounted.el, 'confirm-explicit-loopback-revert')).toBeTruthy()

      // Explicit confirmation restores reversible loopback endpoint
      await act(async () => {
        clickNode(findByTestId(mounted.el, 'confirm-explicit-loopback-revert'))
      })
      expect(useHubConnectionStore.getState().profiles[0]?.endpointUrl).toBe('http://127.0.0.1:18852')
      expect(useHubConnectionStore.getState().profiles[0]?.previousEndpointUrl).toBe(
        'https://bots.example.test'
      )
    } finally {
      mounted.unmount()
    }
  })

  it('never auto-merges different accounts and never downgrades TLS in deduplicateServerProfiles', () => {
    const alice = makeProfile({
      id: 'srv_alice',
      endpointUrl: 'https://bots.example.test',
      wsUrl: 'wss://bots.example.test/api/hub/v1/ws',
      tlsEnabled: true,
      hubId: 'hub-prod-rust',
      accounts: [makeAccount('acct_alice')]
    })
    const bob = makeProfile({
      id: 'srv_bob',
      endpointUrl: 'http://127.0.0.1:18852',
      wsUrl: 'ws://127.0.0.1:18852/api/hub/v1/ws',
      tlsEnabled: false,
      hubId: 'hub-prod-rust',
      accounts: [makeAccount('acct_bob')]
    })

    // Distinct non-empty accounts MUST NEVER be auto-merged!
    const distinct = deduplicateServerProfiles([alice, bob], 'srv_alice', null)
    expect(distinct.profiles).toHaveLength(2)
    expect(distinct.profiles.find((p) => p.id === 'srv_alice')?.accounts.map((a) => a.accountId)).toEqual([
      'acct_alice'
    ])
    expect(distinct.profiles.find((p) => p.id === 'srv_bob')?.accounts.map((a) => a.accountId)).toEqual([
      'acct_bob'
    ])

    // When collapsing an empty duplicate against an HTTPS entry, TLS is NEVER downgraded to HTTP
    const emptyLoopback = makeProfile({
      id: 'srv_empty_http',
      endpointUrl: 'http://127.0.0.1:18852',
      wsUrl: 'ws://127.0.0.1:18852/api/hub/v1/ws',
      tlsEnabled: false,
      hubId: 'hub-prod-rust',
      accounts: []
    })
    const collapsed = deduplicateServerProfiles([emptyLoopback, alice], 'srv_empty_http', 'http://127.0.0.1:18852')
    expect(collapsed.profiles).toHaveLength(1)
    expect(collapsed.profiles[0]?.endpointUrl).toBe('https://bots.example.test')
    expect(collapsed.profiles[0]?.tlsEnabled).toBe(true)
  })

  it('regressions: different Hub creates new profile; same domain preserves existing account for multi-account login; cross-Hub edit is blocked; failed probe & desktop sync failure fail closed', async () => {
    const hubA = makeProfile({
      id: 'srv_hub_a',
      displayName: 'Hub A',
      endpointUrl: 'https://hub-a.example.test',
      wsUrl: 'wss://hub-a.example.test/api/hub/v1/ws',
      tlsEnabled: true,
      hubId: 'hub-alpha',
      accounts: [makeAccount('acct_alice')]
    })

    let failUpsert = false
    const upsert = vi.fn(async () =>
      failUpsert ? { ok: false, code: 'DISK_LOCKED', message: '安全存储写入失败' } : { ok: true }
    )
    const testConnection = vi.fn(async (input: { endpointUrl: string }) => {
      if (input.endpointUrl === 'https://hub-a.example.test') {
        return makeHealthyResponse({
          hubId: 'hub-alpha',
          publicOrigin: 'https://hub-a.example.test',
          endpointUrl: input.endpointUrl
        })
      }
      if (input.endpointUrl === 'https://hub-b.example.test') {
        return makeHealthyResponse({
          hubId: 'hub-beta',
          publicOrigin: 'https://hub-b.example.test',
          endpointUrl: input.endpointUrl
        })
      }
      if (input.endpointUrl === 'https://hub-a-new.example.test') {
        return makeHealthyResponse({
          hubId: 'hub-alpha',
          publicOrigin: 'https://hub-a-new.example.test',
          endpointUrl: input.endpointUrl
        })
      }
      return {
        ok: false,
        errorCode: 'ECONNREFUSED',
        errorMessage: '目标服务器不可达'
      }
    })

    Object.assign(window, {
      api: {
        serverProfiles: {
          testConnection,
          upsert,
          setActive: async (active: unknown) => ({ ok: true, active }),
          abortScope: async () => ({ aborted: 0 })
        }
      }
    })

    useHubConnectionStore.setState({
      profiles: [hubA],
      activeProfileId: hubA.id,
      activeAccountId: 'acct_alice',
      wsStatus: 'connected',
      syncActiveHub: async () => {},
      connectActiveWs: async () => {}
    })

    // 1. Failed probe leaves existing profile and WS completely untouched
    const failed = await useHubConnectionStore.getState().submitServerEndpoint({
      displayName: 'Down',
      endpointUrl: 'https://offline.example.test'
    })
    expect(failed.ok).toBe(false)
    expect(useHubConnectionStore.getState().profiles).toHaveLength(1)
    expect(useHubConnectionStore.getState().wsStatus).toBe('connected')

    // 2. Same domain re-entry keeps existing account intact and signals already_configured (same-domain multi-account)
    const sameDomain = await useHubConnectionStore.getState().submitServerEndpoint({
      displayName: '',
      endpointUrl: 'https://hub-a.example.test/'
    })
    expect(sameDomain).toEqual({
      ok: true,
      outcome: 'already_configured',
      profileId: 'srv_hub_a'
    })
    expect(useHubConnectionStore.getState().profiles).toHaveLength(1)
    expect(useHubConnectionStore.getState().profiles[0]?.accounts.map((a) => a.accountId)).toEqual([
      'acct_alice'
    ])

    // 3. Editing Hub A's URL to Hub B is hard-blocked (prevents session overwrite / cross-Hub key rebind)
    const crossHubEdit = await useHubConnectionStore.getState().submitServerEndpoint({
      id: 'srv_hub_a',
      displayName: 'Hub A',
      endpointUrl: 'https://hub-b.example.test'
    })
    expect(crossHubEdit.ok).toBe(false)
    if (!crossHubEdit.ok) expect(crossHubEdit.code).toBe('DIFFERENT_HUB_ID')
    expect(useHubConnectionStore.getState().profiles[0]?.endpointUrl).toBe('https://hub-a.example.test')

    // 4. Adding Hub B (different Hub) creates an independent second profile without conflict
    const addedB = await useHubConnectionStore.getState().submitServerEndpoint({
      displayName: 'Hub B',
      endpointUrl: 'https://hub-b.example.test'
    })
    expect(addedB.ok).toBe(true)
    if (addedB.ok) expect(addedB.outcome).toBe('created')
    expect(useHubConnectionStore.getState().profiles).toHaveLength(2)
    expect(useHubConnectionStore.getState().pendingEndpointMigration).toBeNull()

    // 5. Desktop main-process upsert failure fails closed without mutating renderer profile,
    //    without tearing down live WS / aborting scope, and without leaking proxy origin mappings
    const abortScopeSpy = vi.fn(async () => ({ aborted: 0 }))
    Object.assign(window, {
      api: {
        serverProfiles: {
          testConnection,
          upsert,
          setActive: async (active: unknown) => ({ ok: true, active }),
          abortScope: abortScopeSpy
        }
      }
    })
    // Register initial proxy mapping for hub-alpha on hub-a.example.test
    await useHubConnectionStore.getState().probeProfile('srv_hub_a')
    expect(resolveDesktopProxyHubId('https://hub-a.example.test')).toBe('hub-alpha')
    failUpsert = true
    const conflictA = await useHubConnectionStore.getState().submitServerEndpoint({
      displayName: 'Hub A New',
      endpointUrl: 'https://hub-a-new.example.test'
    })
    expect(conflictA.ok).toBe(true)
    const syncFailed = await useHubConnectionStore.getState().confirmPendingEndpointMigration({
      targetEndpointUrl: 'https://hub-a-new.example.test'
    })
    expect(syncFailed.ok).toBe(false)
    if (!syncFailed.ok) expect(syncFailed.code).toBe('DESKTOP_SYNC_FAILED')
    expect(useHubConnectionStore.getState().profiles[0]?.endpointUrl).toBe('https://hub-a.example.test')
    expect(useHubConnectionStore.getState().wsStatus).toBe('connected')
    expect(abortScopeSpy).not.toHaveBeenCalled()
    expect(resolveDesktopProxyHubId('https://hub-a.example.test')).toBe('hub-alpha')
    expect(resolveDesktopProxyHubId('https://hub-a-new.example.test')).toBeNull()

    // 5b. Creating a new Hub when main-process upsert fails leaves zero leaked origin mapping
    const newFailed = await useHubConnectionStore.getState().submitServerEndpoint({
      displayName: 'Hub C',
      endpointUrl: 'https://hub-c.example.test'
    })
    expect(newFailed.ok).toBe(false)
    expect(resolveDesktopProxyHubId('https://hub-c.example.test')).toBeNull()

    // 6. Direct addOrUpdateProfile + probeProfile also surfaces conflict instead of silent drop
    failUpsert = false
    useHubConnectionStore.getState().cancelPendingEndpointMigration()
    const rawAdded = useHubConnectionStore.getState().addOrUpdateProfile({
      displayName: 'Raw Candidate',
      endpointUrl: 'https://hub-a-new.example.test'
    })
    expect(rawAdded.ok).toBe(true)
    if (!rawAdded.ok) return
    const probed = await useHubConnectionStore.getState().probeProfile(rawAdded.profileId)
    expect(probed.ok).toBe(true)
    expect(useHubConnectionStore.getState().pendingEndpointMigration?.hubId).toBe('hub-alpha')
    expect(useHubConnectionStore.getState().pendingEndpointMigration?.candidateEndpointUrl).toBe(
      'https://hub-a-new.example.test'
    )
    expect(useHubConnectionStore.getState().profiles.find((p) => p.id === 'srv_hub_a')?.endpointUrl).toBe(
      'https://hub-a.example.test'
    )
  })

  it('Round-2 security: prevents unauthenticated candidate publicOrigin from overriding trusted existing publicOrigin and blocks unverified 3rd-party redirects', async () => {
    const existing = makeProfile({
      id: 'srv_trusted',
      endpointUrl: 'http://127.0.0.1:18852',
      hubId: 'hub-prod-rust',
      publicOrigin: 'https://trusted.example.test'
    })
    useHubConnectionStore.setState({
      profiles: [existing],
      activeProfileId: existing.id,
      activeAccountId: 'acct_admin'
    })

    const testConnection = vi.fn(async (input: { endpointUrl: string }) => {
      if (input.endpointUrl === 'https://evil-candidate.example.test') {
        return makeHealthyResponse({
          hubId: 'hub-prod-rust',
          publicOrigin: 'https://phish.example.test',
          endpointUrl: input.endpointUrl
        })
      }
      return makeHealthyResponse({
        hubId: 'hub-prod-rust',
        publicOrigin: 'https://trusted.example.test',
        endpointUrl: input.endpointUrl
      })
    })
    Object.assign(window, {
      api: {
        serverProfiles: {
          testConnection,
          upsert: async () => ({ ok: true }),
          setActive: async (active: unknown) => ({ ok: true, active }),
          abortScope: async () => ({ aborted: 0 })
        }
      }
    })

    const mounted = mountPanel()
    try {
      await mounted.render()
      act(() => {
        changeInputValue(findByTestId(mounted.el, 'server-url-input'), 'https://evil-candidate.example.test')
      })
      await act(async () => {
        findByTestId(mounted.el, 'add-server-form')?.dispatchEvent(
          new FakeEvent('submit', { bubbles: true })
        )
      })

      const mig = useHubConnectionStore.getState().pendingEndpointMigration
      expect(mig?.publicOriginConflict).toBe(true)
      expect(mig?.publicOriginTrustSource).toBe('conflict')
      expect(mig?.canonicalPublicOrigin).toBe('https://trusted.example.test')
      expect(mig?.recommendedEndpointUrl).toBe('https://trusted.example.test')
      expect(findByTestId(mounted.el, 'migration-public-origin-conflict')?.textContent).toContain(
        'https://phish.example.test'
      )
      expect(findByTestId(mounted.el, 'migration-canonical-origin')?.textContent).toContain(
        'https://trusted.example.test'
      )
      expect(findByTestId(mounted.el, 'migration-canonical-origin')?.textContent).not.toContain(
        'https://phish.example.test'
      )
    } finally {
      mounted.unmount()
    }

    // When existing has NO publicOrigin and re-probing existing also returns null,
    // an unauthenticated candidate advertising a DIFFERENT 3rd-party publicOrigin MUST NOT be recommended!
    useHubConnectionStore.setState({
      profiles: [
        makeProfile({
          id: 'srv_no_origin',
          endpointUrl: 'http://127.0.0.1:18852',
          hubId: 'hub-prod-rust',
          publicOrigin: null
        })
      ],
      pendingEndpointMigration: null
    })
    testConnection.mockImplementation(async (input: { endpointUrl: string }) => {
      if (input.endpointUrl === 'http://127.0.0.1:18852') {
        return makeHealthyResponse({
          hubId: 'hub-prod-rust',
          publicOrigin: null,
          endpointUrl: input.endpointUrl
        })
      }
      return makeHealthyResponse({
        hubId: 'hub-prod-rust',
        publicOrigin: 'https://third-party-phish.example.test',
        endpointUrl: input.endpointUrl
      })
    })
    const res = await useHubConnectionStore.getState().submitServerEndpoint({
      displayName: 'Alias',
      endpointUrl: 'http://localhost:18852'
    })
    expect(res.ok).toBe(true)
    const mig2 = useHubConnectionStore.getState().pendingEndpointMigration
    expect(mig2?.canonicalPublicOrigin).toBeNull()
    expect(mig2?.publicOriginTrustSource).toBe('none')
    expect(mig2?.recommendedEndpointUrl).toBe('http://localhost:18852')
  })

  it('Round-2 Web Cookie non-destructive cross-origin migration preserves scopedData and offlineOutbox', async () => {
    // Ordinary Web browser mode (no desktop bridge, with http://127.0.0.1:18852 same-origin window.location)
    Reflect.deleteProperty(window, 'api')
    Reflect.deleteProperty(window, 'electron')
    const prevLocation = Object.getOwnPropertyDescriptor(window, 'location')
    const sameOriginUrl = 'http://127.0.0.1:18852'
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { origin: sameOriginUrl, protocol: 'http:', href: `${sameOriginUrl}/` }
    })
    const scopeKey = makeHubScopeKey('hub-web-cookie', 'acct_web')
    const webProfile = makeProfile({
      id: 'srv_web_cookie',
      endpointUrl: sameOriginUrl,
      wsUrl: sameOriginUrl.replace(/^http/, 'ws') + '/api/hub/v1/ws',
      hubId: 'hub-web-cookie',
      publicOrigin: 'https://bots.example.test',
      accounts: [
        makeAccount('acct_web', {
          accessToken: 'web_access_mem',
          refreshToken: '',
          refreshTransport: 'cookie',
          csrfToken: 'csrf_123'
        })
      ]
    })

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const target = String(url)
      if (target.includes('/api/hub/v1/health')) {
        return new Response(
          JSON.stringify({
            ok: true,
            hubId: 'hub-web-cookie',
            hubVersion: '0.27.1',
            protocolVersion: 'hub-protocol/1.0',
            minClientVersion: '0.27.0',
            capabilities: ['sync:v1', 'auth:users'],
            userAuthEnabled: true,
            publicOrigin: 'https://bots.example.test',
            serverTimeMs: Date.now()
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 })
    })

    const syncActiveHub = vi.fn(async () => {})
    const connectActiveWs = vi.fn(async () => {})
    useHubConnectionStore.setState({
      profiles: [webProfile],
      activeProfileId: webProfile.id,
      activeAccountId: 'acct_web',
      wsStatus: 'connected',
      scopedData: {
        [scopeKey]: {
          hubId: 'hub-web-cookie',
          accountId: 'acct_web',
          previews: [],
          conversationsById: {},
          messagesByConversationId: {},
          cursorsByConversationId: {},
          bots: [],
          nodes: [],
          policy: null,
          workspaceContacts: [],
          delegations: [],
          connectors: [],
          collabSupported: true,
          collabRuns: [],
          collabThreads: [],
          activeTopicByConversationId: {},
          offlineOutbox: [
            {
              idempotencyKey: 'idem_keep_1',
              conversationId: 'conv_1',
              kind: 'message',
              text: 'IMPORTANT_UNSENT_DRAFT',
              createdAtMs: Date.now(),
              reason: 'offline'
            }
          ],
          activeConversationId: 'conv_1',
          lastCollaborationImpact: null,
          offlineNodeAlert: null,
          authMe: null,
          authDevices: [],
          authDeviceTotalCount: 0,
          authDeviceCounts: null,
          authDeviceAuditCount: 0,
          lastSyncedAtMs: Date.now()
        }
      },
      syncActiveHub,
      connectActiveWs
    })

    try {
      const submitted = await useHubConnectionStore.getState().submitServerEndpoint({
        displayName: 'Official HTTPS',
        endpointUrl: 'https://bots.example.test'
      })
      expect(submitted.ok).toBe(true)
      const confirmed = await useHubConnectionStore.getState().confirmPendingEndpointMigration()
      expect(confirmed.ok).toBe(true)

      const st = useHubConnectionStore.getState()
      const migrated = st.profiles[0]!
      expect(migrated.endpointUrl).toBe('https://bots.example.test')
      expect(migrated.connectionState).toBe('reauth_required')
      expect(migrated.accounts[0]?.authState).toBe('reauth_required')
      expect(migrated.accounts[0]?.reauthReason).toBe('CROSS_ORIGIN_COOKIE_REAUTH_REQUIRED')
      expect(migrated.accounts[0]?.csrfToken).toBeUndefined()
      // Non-destructive: scopedData & offlineOutbox are 100% preserved, never revoked!
      expect(st.scopedData[scopeKey]?.offlineOutbox).toHaveLength(1)
      expect(st.scopedData[scopeKey]?.offlineOutbox[0]?.text).toBe('IMPORTANT_UNSENT_DRAFT')
      expect(syncActiveHub).not.toHaveBeenCalled()
      expect(connectActiveWs).not.toHaveBeenCalled()

      // Direct Track 3 guard test: invoking refreshActiveToken() on a cross-origin empty-refreshToken
      // Cookie session MUST stay non-destructive (`reauth_required`) and NEVER invoke handleSessionRevoked!
      fetchSpy.mockClear()
      const refreshed = await useHubConnectionStore.getState().refreshActiveToken()
      expect(refreshed).toBe(false)
      expect(fetchSpy).not.toHaveBeenCalled()
      const stAfterRefresh = useHubConnectionStore.getState()
      expect(stAfterRefresh.wsStatus).not.toBe('revoked')
      expect(stAfterRefresh.profiles[0]?.accounts[0]?.authState).toBe('reauth_required')
      expect(stAfterRefresh.profiles[0]?.accounts[0]?.reauthReason).toBe(
        'CROSS_ORIGIN_COOKIE_REAUTH_REQUIRED'
      )
      expect(stAfterRefresh.scopedData[scopeKey]?.offlineOutbox).toHaveLength(1)
      expect(stAfterRefresh.scopedData[scopeKey]?.offlineOutbox[0]?.text).toBe(
        'IMPORTANT_UNSENT_DRAFT'
      )
    } finally {
      fetchSpy.mockRestore()
      if (prevLocation) {
        Object.defineProperty(window, 'location', prevLocation)
      } else {
        Reflect.deleteProperty(window, 'location')
      }
    }
  })

  it('Round-2 dual-card multi-account probe isolation, target URL collision guard, and async cancel race safety', async () => {
    const aliceCard = makeProfile({
      id: 'srv_alice',
      displayName: 'Alice Card',
      endpointUrl: 'https://bots.example.test',
      wsUrl: 'wss://bots.example.test/api/hub/v1/ws',
      tlsEnabled: true,
      hubId: 'hub-prod-rust',
      publicOrigin: 'https://bots.example.test',
      accounts: [makeAccount('acct_alice')]
    })
    const bobCard = makeProfile({
      id: 'srv_bob',
      displayName: 'Bob Card',
      endpointUrl: 'http://127.0.0.1:18852',
      wsUrl: 'ws://127.0.0.1:18852/api/hub/v1/ws',
      tlsEnabled: false,
      hubId: 'hub-prod-rust',
      publicOrigin: 'https://bots.example.test',
      clockOffsetMs: 0,
      accounts: [makeAccount('acct_bob')]
    })

    let resolveSlowProbe!: (v: ReturnType<typeof makeHealthyResponse>) => void
    let slowMode = false
    const upsert = vi.fn(async () => ({ ok: true }))
    const testConnection = vi.fn(async (input: { endpointUrl: string }) => {
      if (slowMode && input.endpointUrl === 'https://slow-canonical.example.test') {
        return new Promise<ReturnType<typeof makeHealthyResponse>>((resolve) => {
          resolveSlowProbe = resolve
        })
      }
      return {
        ...makeHealthyResponse({
          hubId: 'hub-prod-rust',
          publicOrigin: 'https://bots.example.test',
          endpointUrl: input.endpointUrl
        }),
        clockSkewMs: 420
      }
    })
    Object.assign(window, {
      api: {
        serverProfiles: {
          testConnection,
          upsert,
          setActive: async (active: unknown) => ({ ok: true, active }),
          abortScope: async () => ({ aborted: 0 })
        }
      }
    })

    useHubConnectionStore.setState({
      profiles: [aliceCard, bobCard],
      activeProfileId: aliceCard.id,
      activeAccountId: 'acct_alice'
    })

    // 1. Probing Bob's already-paired card updates Bob's clockOffsetMs without hijacking into Alice's migration banner
    const probedBob = await useHubConnectionStore.getState().probeProfile('srv_bob')
    expect(probedBob.ok).toBe(true)
    expect(useHubConnectionStore.getState().pendingEndpointMigration).toBeNull()
    expect(useHubConnectionStore.getState().profiles.find((p) => p.id === 'srv_bob')?.clockOffsetMs).toBe(420)

    // 2. Confirming a migration whose target URL is already owned by another profile is blocked (EXISTING_HUB_COLLISION)
    useHubConnectionStore.setState({
      pendingEndpointMigration: {
        mode: 'same_hub_add_conflict',
        existingProfileId: 'srv_bob',
        existingDisplayName: 'Bob Card',
        existingEndpointUrl: 'http://127.0.0.1:18852',
        existingAccountCount: 1,
        hubId: 'hub-prod-rust',
        candidateDisplayName: 'Bots',
        candidateEndpointUrl: 'https://bots.example.test',
        existingCanonicalPublicOrigin: 'https://bots.example.test',
        candidateCanonicalPublicOrigin: 'https://bots.example.test',
        publicOriginTrustSource: 'existing_verified',
        publicOriginConflict: false,
        canonicalPublicOrigin: 'https://bots.example.test',
        recommendedEndpointUrl: 'https://bots.example.test',
        candidateIsTlsDowngrade: false,
        probedCandidate: null,
        createdAtMs: Date.now()
      }
    })
    const collided = await useHubConnectionStore.getState().confirmPendingEndpointMigration({
      targetEndpointUrl: 'https://bots.example.test'
    })
    expect(collided.ok).toBe(false)
    if (!collided.ok) expect(collided.code).toBe('EXISTING_HUB_COLLISION')

    // 3. Async cancel race: canceling while confirmPendingEndpointMigration is awaiting probe prevents resurrection!
    slowMode = true
    useHubConnectionStore.setState({
      pendingEndpointMigration: {
        mode: 'same_hub_add_conflict',
        existingProfileId: 'srv_bob',
        existingDisplayName: 'Bob Card',
        existingEndpointUrl: 'http://127.0.0.1:18852',
        existingAccountCount: 1,
        hubId: 'hub-prod-rust',
        candidateDisplayName: 'Slow',
        candidateEndpointUrl: 'https://slow-canonical.example.test',
        existingCanonicalPublicOrigin: 'https://slow-canonical.example.test',
        candidateCanonicalPublicOrigin: 'https://slow-canonical.example.test',
        publicOriginTrustSource: 'existing_verified',
        publicOriginConflict: false,
        canonicalPublicOrigin: 'https://slow-canonical.example.test',
        recommendedEndpointUrl: 'https://slow-canonical.example.test',
        candidateIsTlsDowngrade: false,
        probedCandidate: null,
        createdAtMs: Date.now()
      }
    })
    upsert.mockClear()
    const inFlight = useHubConnectionStore.getState().confirmPendingEndpointMigration({
      targetEndpointUrl: 'https://slow-canonical.example.test'
    })
    useHubConnectionStore.getState().cancelPendingEndpointMigration()
    resolveSlowProbe(
      makeHealthyResponse({
        hubId: 'hub-prod-rust',
        publicOrigin: 'https://slow-canonical.example.test',
        endpointUrl: 'https://slow-canonical.example.test'
      })
    )
    const raceResult = await inFlight
    expect(raceResult.ok).toBe(false)
    if (!raceResult.ok) expect(raceResult.code).toBe('MIGRATION_CANCELLED')
    expect(upsert).not.toHaveBeenCalled()
    expect(useHubConnectionStore.getState().profiles.find((p) => p.id === 'srv_bob')?.endpointUrl).toBe(
      'http://127.0.0.1:18852'
    )
  })
})
