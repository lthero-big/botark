import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildDesktopCspHeader,
  SERVER_NOT_REMOVED,
  type DesktopServerProfilesBridge,
  type DesktopServerSessionStatusView
} from '@shared/desktopServerBridge'
import type { HubProfile } from '@shared/hub/types'
import {
  clearDesktopSessionFromMain,
  DESKTOP_VAULT_TOKEN_SENTINEL,
  LOGIN_NOT_DELETED,
  migrateAndHydrateDesktopVaultSessions,
  registerDesktopProxyEndpoint,
  removeDesktopProfileFromMain,
  resetDesktopVaultBridgeStateForTest,
  resolveDesktopActiveAccountId,
  resolveDesktopProxyHubId,
  setDesktopActiveSelection,
  stripTokensForDesktopLocalStorage
} from './desktopHubVaultBridge'
import {
  completeHubPairing,
  fetchConversationPreviews,
  loginWithHubUser,
  probeHubHealth
} from './hubClient'
import {
  resetDesktopVaultHydrationGateForTest,
  useHubConnectionStore,
  type HubServerProfile
} from '@/store/hubConnectionStore'

function makeSampleServerProfile(overrides: Partial<HubServerProfile> = {}): HubServerProfile {
  return {
    id: 'srv_rust_1',
    displayName: 'Rust Hub 18852',
    endpointUrl: 'http://127.0.0.1:18852',
    wsUrl: 'ws://127.0.0.1:18852/api/hub/v1/ws',
    hubId: 'hub_rust_18852',
    hubVersion: '0.27.0',
    hubRuntime: 'rust',
    protocolVersion: 'hub-v1',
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
        accountId: 'acc_work',
        tenantId: 'tenant_1',
        ownerId: 'usr_1',
        deviceId: 'dev_01',
        deviceName: 'Desktop',
        deviceKeyFingerprint: 'fp_01',
        sessionId: 'sess_01',
        accessToken: 'legacy-plaintext-access-token',
        refreshToken: 'legacy-plaintext-refresh-token',
        accessExpiresAtMs: Date.now() + 900_000,
        refreshExpiresAtMs: Date.now() + 86_400_000,
        scopes: ['sync:read', 'sync:write'],
        pairedAtMs: Date.now(),
        authMode: 'user_password'
      }
    ],
    ...overrides
  }
}

function makeFakeBridge(opts: {
  storageAvailable: boolean
  failSave?: boolean
  failVerify?: boolean
}): { bridge: DesktopServerProfilesBridge; saved: Map<string, DesktopServerSessionStatusView> } {
  const saved = new Map<string, DesktopServerSessionStatusView>()
  const bridge: DesktopServerProfilesBridge = {
    list: vi.fn(async () => []),
    getActive: vi.fn(async () => ({ hubId: null, accountId: null, namespaceKey: null })),
    upsert: vi.fn(async () => ({ ok: true })),
    remove: vi.fn(async (hubId: string) => ({ ok: true, hubId, purgedNamespaces: [] })),
    setActive: vi.fn(async () => ({ ok: true, active: { hubId: null, accountId: null, namespaceKey: null } })),
    testConnection: vi.fn(async () => ({ ok: true })),
    saveSession: vi.fn(async (input) => {
      if (opts.failSave) throw new Error('safeStorage write failed')
      const view: DesktopServerSessionStatusView = {
        hasSession: true,
        namespaceKey: `${input.hubId}::${input.accountId}`,
        hubId: input.hubId,
        accountId: input.accountId,
        deviceId: input.deviceId,
        deviceKeyFingerprint: input.deviceKeyFingerprint,
        sessionId: input.sessionId,
        accessExpiresAtMs: input.accessExpiresAtMs,
        refreshExpiresAtMs: input.refreshExpiresAtMs,
        scopes: [...input.scopes],
        encryptedAtRest: true,
        updatedAtMs: Date.now()
      }
      saved.set(view.namespaceKey, view)
      return view
    }),
    getSessionStatus: vi.fn(async (ref): Promise<DesktopServerSessionStatusView> => {
      const key = `${ref.hubId}::${ref.accountId}` as `${string}::${string}`
      if (opts.failVerify) {
        return {
          hasSession: false,
          namespaceKey: key,
          hubId: ref.hubId,
          accountId: ref.accountId,
          scopes: [],
          encryptedAtRest: true as const
        }
      }
      return (
        saved.get(key) ?? {
          hasSession: false,
          namespaceKey: key,
          hubId: ref.hubId,
          accountId: ref.accountId,
          scopes: [],
          encryptedAtRest: true as const
        }
      )
    }),
    deleteEndedLogin: vi.fn(async () => ({ ok: true as const, replaced: false })),
    clearSession: vi.fn(async (ref) => ({
      ok: true as const,
      namespaceKey: `${ref.hubId}::${ref.accountId}` as `${string}::${string}`
    })),
    proxyRequest: vi.fn(async () => ({ ok: true, statusCode: 200, data: {} })),
    refreshSession: vi.fn(async () => ({ ok: false as const, errorCode: 'UNAUTHORIZED', errorMessage: 'unconfigured' })),
    issueWsTicket: vi.fn(async () => ({ ok: false as const, errorCode: 'UNAUTHORIZED', errorMessage: 'unconfigured' })),
    abortScope: vi.fn(async () => ({ ok: true as const, abortedCount: 0 })),
    getStorageHealth: vi.fn(async () => ({
      available: opts.storageAvailable,
      isLinuxBasicTextFallback: !opts.storageAvailable,
      ...(opts.storageAvailable ? {} : { reason: 'safeStorage unavailable (basic_text)' })
    })),
    getLegacyLanMigration: vi.fn(async () => ({
      detected: false,
      legacyAutoStartEnabled: false,
      legacyPairedDeviceCount: 0,
      standaloneHubConfigured: true,
      autoStartSuppressedByStandaloneHub: false,
      dismissed: false,
      safeMigrationGuidance: ''
    })),
    dismissLegacyLanMigration: vi.fn(async () => ({
      detected: false,
      legacyAutoStartEnabled: false,
      legacyPairedDeviceCount: 0,
      standaloneHubConfigured: true,
      autoStartSuppressedByStandaloneHub: false,
      dismissed: true,
      safeMigrationGuidance: ''
    })),
    disableLegacyLanSync: vi.fn(async () => ({
      detected: false,
      legacyAutoStartEnabled: false,
      legacyPairedDeviceCount: 0,
      standaloneHubConfigured: true,
      autoStartSuppressedByStandaloneHub: false,
      dismissed: false,
      safeMigrationGuidance: ''
    })),
    onChanged: vi.fn(() => () => undefined)
  }
  return { bridge, saved }
}

describe('desktopHubVaultBridge migration, CSP, AC-7 & version consistency', () => {
  beforeEach(() => {
    resetDesktopVaultBridgeStateForTest()
    resetDesktopVaultHydrationGateForTest()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (globalThis as { window?: unknown }).window
  })

  it('fails closed when safeStorage is unavailable and preserves legacy localStorage login without loss', async () => {
    const { bridge } = makeFakeBridge({ storageAvailable: false })
    ;(globalThis as { window?: unknown }).window = { electron: { serverProfiles: bridge } }

    const profile = makeSampleServerProfile()
    const summary = await migrateAndHydrateDesktopVaultSessions([profile], bridge)
    expect(summary.ok).toBe(false)
    expect(summary.storageAvailable).toBe(false)
    expect(summary.migratedScopes).toEqual([])
    expect(bridge.saveSession).not.toHaveBeenCalled()

    // Unmigrated legacy credentials MUST NOT be wiped when safeStorage fails
    const persisted = stripTokensForDesktopLocalStorage(summary.updatedProfiles)
    expect(persisted[0]?.accounts[0]?.accessToken).toBe('legacy-plaintext-access-token')
    expect(persisted[0]?.accounts[0]?.refreshToken).toBe('legacy-plaintext-refresh-token')
  })

  it('migrates legacy localStorage tokens into safeStorage and strips plaintext ONLY after verification succeeds', async () => {
    const { bridge } = makeFakeBridge({ storageAvailable: true })
    ;(globalThis as { window?: unknown }).window = { electron: { serverProfiles: bridge } }

    const profile = makeSampleServerProfile()
    const summary = await migrateAndHydrateDesktopVaultSessions([profile], bridge)
    expect(summary.ok).toBe(true)
    expect(summary.migratedScopes).toEqual(['hub_rust_18852::acc_work'])
    expect(summary.updatedProfiles[0]?.accounts[0]?.accessToken).toBe(DESKTOP_VAULT_TOKEN_SENTINEL)
    expect(summary.updatedProfiles[0]?.accounts[0]?.refreshToken).toBe(DESKTOP_VAULT_TOKEN_SENTINEL)

    // Verified vault scopes are written to localStorage with ZERO plaintext tokens
    const persisted = stripTokensForDesktopLocalStorage(summary.updatedProfiles)
    expect(persisted[0]?.accounts[0]?.accessToken).toBe('')
    expect(persisted[0]?.accounts[0]?.refreshToken).toBe('')
    expect(JSON.stringify(persisted)).not.toContain('legacy-plaintext-access-token')
    expect(JSON.stringify(persisted)).not.toContain('legacy-plaintext-refresh-token')
  })

  it('does NOT clear legacy plaintext if post-write safeStorage verification fails', async () => {
    const { bridge } = makeFakeBridge({ storageAvailable: true, failVerify: true })
    ;(globalThis as { window?: unknown }).window = { electron: { serverProfiles: bridge } }

    const profile = makeSampleServerProfile()
    const summary = await migrateAndHydrateDesktopVaultSessions([profile], bridge)
    expect(summary.ok).toBe(false)
    expect(summary.failedScopes).toEqual(['hub_rust_18852::acc_work'])
    const persisted = stripTokensForDesktopLocalStorage(summary.updatedProfiles)
    expect(persisted[0]?.accounts[0]?.accessToken).toBe('legacy-plaintext-access-token')
  })

  it('builds Rust Hub 18852 loopback + private-net HTTPS CSP allowlist without wildcards', () => {
    const profiles: HubProfile[] = [
      {
        hubId: 'hub_rust_18852',
        displayName: 'Rust Hub Loopback',
        kind: 'standalone_hub',
        endpointUrl: 'http://127.0.0.1:18852',
        domain: '127.0.0.1:18852',
        allowIsolatedLoopback: true,
        connectionState: 'connected',
        createdAtMs: 1,
        updatedAtMs: 1
      },
      {
        hubId: 'hub_lan_tls',
        displayName: 'Private Network TLS Hub',
        kind: 'standalone_hub',
        endpointUrl: 'https://192.168.1.152:18852',
        domain: '192.168.1.152:18852',
        connectionState: 'connected',
        createdAtMs: 1,
        updatedAtMs: 1
      }
    ]
    const csp = buildDesktopCspHeader(profiles)
    expect(csp).toContain('http://127.0.0.1:18852')
    expect(csp).toContain('ws://127.0.0.1:18852')
    expect(csp).toContain('https://192.168.1.152:18852')
    expect(csp).toContain('wss://192.168.1.152:18852')
    expect(csp).not.toContain('connect-src *')
  })

  it('preserves AC-7 original 14-platform preload contract and keeps 0.27.0 version derivation aligned for unified 0.27.1 bump', async () => {
    const preloadSource = readFileSync(resolve('src/preload/index.ts'), 'utf8')
    const expectedPlatformsAndCoreBridges = [
      'webViews:',
      'muse:',
      'grok:',
      'hark:',
      'dot:',
      'today:',
      'hermes:',
      'antigravity:',
      'gemini:',
      'geminiWeb:',
      'qwen:',
      'doubao:',
      'cue:',
      'dsBot:',
      'orca:',
      'workspace:',
      'workspacePortal:',
      'dispatchMcp:',
      'schedules:',
      'outbox:',
      'promptTemplates:',
      'notifications:',
      'transcriptExport:',
      'vault:',
      'updates:',
      'serverProfiles:',
      'executionNode:',
      'desktopNetwork:'
    ]
    for (const token of expectedPlatformsAndCoreBridges) {
      expect(preloadSource).toContain(token)
    }

    // Isolated trial 0.27.1 version gate (PR-B)
    const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version: string }
    expect(pkg.version).toBe('0.27.1')

    // Electron Vite config injects __BOTARK_APP_VERSION__ & __BOTARK_BUILD_COMMIT__
    const electronViteCfg = readFileSync(resolve('electron.vite.config.ts'), 'utf8')
    expect(electronViteCfg).toContain('__BOTARK_APP_VERSION__')
    expect(electronViteCfg).toContain('__BOTARK_BUILD_COMMIT__')
    expect(electronViteCfg).toContain('__BOTARK_BUILT_AT__')

    // Android version derivation stays consistent for 0.27.0 and upcoming 0.27.1
    const modPath = resolve('scripts/android-version.mjs')
    const { parseAndroidVersion } = (await import(modPath)) as {
      parseAndroidVersion: (v: string) => { versionName: string; versionCode: number }
    }
    expect(parseAndroidVersion('0.27.0')).toEqual({ versionName: '0.27.0', versionCode: 27000 })
    expect(parseAndroidVersion('0.27.1')).toEqual({ versionName: '0.27.1', versionCode: 27001 })
  })

  it('P0 regression: desktop restart awaits safeStorage hydration before syncActiveHub without empty Bearer fetch or self-revocation', async () => {
    const { bridge, saved } = makeFakeBridge({ storageAvailable: true })
    saved.set('hub_rust_18852::acc_work', {
      hasSession: true,
      namespaceKey: 'hub_rust_18852::acc_work',
      hubId: 'hub_rust_18852',
      accountId: 'acc_work',
      deviceId: 'dev_01',
      deviceKeyFingerprint: 'fp_01',
      sessionId: 'sess_01',
      accessExpiresAtMs: Date.now() + 900_000,
      refreshExpiresAtMs: Date.now() + 86_400_000,
      scopes: ['sync:read', 'sync:write'],
      encryptedAtRest: true,
      updatedAtMs: Date.now()
    })
    ;(bridge.proxyRequest as ReturnType<typeof vi.fn>).mockImplementation(async (input) => {
      if (input.path.startsWith('/api/hub/v1/conversations/previews')) {
        return { ok: true, statusCode: 200, data: { ok: true, previews: [] } }
      }
      return { ok: true, statusCode: 200, data: { ok: true, bots: [], nodes: [], delegations: [], grants: [], connectors: [] } }
    })

    const storageMap = new Map<string, string>()
    const localStorageMock = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v)
      },
      removeItem: (k: string) => {
        storageMap.delete(k)
      }
    }
    ;(globalThis as { window?: unknown }).window = {
      electron: { serverProfiles: bridge },
      localStorage: localStorageMock
    }

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must NOT be called'))

    // Simulate cold restart state: stripped empty tokens in persisted profile
    const restartedProfile = makeSampleServerProfile({
      accounts: [
        {
          ...makeSampleServerProfile().accounts[0]!,
          accessToken: '',
          refreshToken: ''
        }
      ]
    })
    useHubConnectionStore.setState({
      profiles: [restartedProfile],
      activeProfileId: restartedProfile.id,
      activeAccountId: 'acc_work',
      wsStatus: 'disconnected',
      wsLastRevokeReason: null,
      scopedData: {}
    })

    // Immediately call syncActiveHub BEFORE manual hydrateDesktopVault
    await useHubConnectionStore.getState().syncActiveHub()

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(bridge.clearSession).not.toHaveBeenCalled()
    expect(useHubConnectionStore.getState().wsStatus).not.toBe('revoked')
    const hydratedAcc = useHubConnectionStore.getState().profiles[0]?.accounts[0]
    expect(hydratedAcc?.accessToken).toBe(DESKTOP_VAULT_TOKEN_SENTINEL)
    expect(bridge.proxyRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        hubId: 'hub_rust_18852',
        accountId: 'acc_work',
        path: expect.stringContaining('/api/hub/v1/conversations/previews')
      })
    )
  })

  it('P0 regression: new desktop probe/pairing/login routes through main-process bridge, keeps raw tokens out of IPC, and fails closed when safeStorage is unavailable', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('direct fetch forbidden in Electron'))

    // 1. Healthy safeStorage: probe -> testConnection, login/pair -> proxyRequest returning sentinel only
    const { bridge } = makeFakeBridge({ storageAvailable: true })
    ;(bridge.testConnection as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      hubId: 'hub_rust_18852',
      hubVersion: '0.27.0',
      hubRuntime: 'rust',
      protocolVersion: 'hub-v1',
      minClientVersion: '0.27.0',
      latencyMs: 3,
      serverTimeMs: Date.now(),
      clockSkewMs: 0,
      tlsEnabled: false,
      userAuthEnabled: true,
      handshake: {
        hubId: 'hub_rust_18852',
        hubVersion: '0.27.0',
        protocolVersion: 'hub-v1',
        supportedProtocolVersions: ['hub-v1'],
        minClientVersion: '0.27.0',
        readOnlyDegradedSupported: true,
        wsPath: '/api/hub/v1/ws',
        serverTimeMs: Date.now()
      }
    })
    ;(bridge.proxyRequest as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      statusCode: 201,
      data: {
        ok: true,
        device: {
          deviceId: 'dev_new_1',
          tenantId: 't1',
          accountId: 'acc_new',
          ownerId: 'u1',
          deviceName: 'Desktop',
          platform: 'linux',
          deviceKeyFingerprint: 'fp_new',
          sessionId: 'sess_new',
          accessExpiresAtMs: Date.now() + 900_000,
          refreshExpiresAtMs: Date.now() + 86_400_000,
          scopes: ['sync:read', 'sync:write'],
          createdAtMs: Date.now(),
          lastSeenAtMs: Date.now()
        }
      },
      sessionUpdated: {
        hasSession: true,
        namespaceKey: 'hub_rust_18852::acc_new',
        hubId: 'hub_rust_18852',
        accountId: 'acc_new',
        deviceId: 'dev_new_1',
        deviceKeyFingerprint: 'fp_new',
        sessionId: 'sess_new',
        accessExpiresAtMs: Date.now() + 900_000,
        refreshExpiresAtMs: Date.now() + 86_400_000,
        scopes: ['sync:read', 'sync:write'],
        encryptedAtRest: true
      }
    })
    ;(globalThis as { window?: unknown }).window = { electron: { serverProfiles: bridge } }

    const probed = await probeHubHealth('http://127.0.0.1:18852')
    expect(probed.hubId).toBe('hub_rust_18852')
    expect(bridge.testConnection).toHaveBeenCalledOnce()

    const paired = await completeHubPairing(
      'http://127.0.0.1:18852',
      0,
      { pairingToken: 'pt_123', deviceName: 'Desktop' },
      'hub_rust_18852'
    )
    expect(paired.accessToken).toBe(DESKTOP_VAULT_TOKEN_SENTINEL)
    expect(paired.refreshToken).toBe(DESKTOP_VAULT_TOKEN_SENTINEL)

    const loggedIn = await loginWithHubUser(
      'http://127.0.0.1:18852',
      0,
      { username: 'alice', password: 'pw', deviceName: 'Desktop' },
      'hub_rust_18852'
    )
    expect(loggedIn.accessToken).toBe(DESKTOP_VAULT_TOKEN_SENTINEL)
    expect(fetchSpy).not.toHaveBeenCalled()
    for (const [request] of (bridge.proxyRequest as ReturnType<typeof vi.fn>).mock.calls) {
      expect(request.body).not.toHaveProperty('platform') // The main process knows it.
    }

    // 2. Unavailable safeStorage: new login/pairing MUST fail closed (never fall back to plaintext localStorage)
    const { bridge: brokenBridge } = makeFakeBridge({ storageAvailable: false })
    ;(globalThis as { window?: unknown }).window = { electron: { serverProfiles: brokenBridge } }

    await expect(
      completeHubPairing(
        'http://127.0.0.1:18852',
        0,
        { pairingToken: 'pt_123', deviceName: 'Desktop' },
        'hub_rust_18852'
      )
    ).rejects.toThrow(/safeStorage/)
    await expect(
      loginWithHubUser(
        'http://127.0.0.1:18852',
        0,
        { username: 'alice', password: 'pw', deviceName: 'Desktop' },
        'hub_rust_18852'
      )
    ).rejects.toThrow(/safeStorage/)
    expect(brokenBridge.proxyRequest).not.toHaveBeenCalled()
  })

  it('P1 regression: explicit desktopCtx isolates same-Hub multi-account requests and clears mapping caches on clear/remove', async () => {
    const { bridge } = makeFakeBridge({ storageAvailable: true })
    ;(bridge.proxyRequest as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      statusCode: 200,
      data: { ok: true, previews: [] }
    })
    ;(globalThis as { window?: unknown }).window = { electron: { serverProfiles: bridge } }

    // Global active account is switched to acc_b on the same Hub
    registerDesktopProxyEndpoint('hub_rust_18852', 'http://127.0.0.1:18852', 'acc_b')
    setDesktopActiveSelection({ hubId: 'hub_rust_18852', accountId: 'acc_b' }, bridge)
    expect(resolveDesktopActiveAccountId('hub_rust_18852')).toBe('acc_b')

    // Authenticated call explicitly bound to acc_a MUST NOT cross-use acc_b
    await fetchConversationPreviews({
      endpointUrl: 'http://127.0.0.1:18852',
      accessToken: DESKTOP_VAULT_TOKEN_SENTINEL,
      clockOffsetMs: 0,
      hubId: 'hub_rust_18852',
      accountId: 'acc_a'
    })
    expect(bridge.proxyRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({
        hubId: 'hub_rust_18852',
        accountId: 'acc_a',
        path: '/api/hub/v1/conversations/previews'
      })
    )

    // Clearing active session removes activeAccountByHubId cache
    // A login the main process had to keep stays usable
    vi.mocked(bridge.clearSession).mockRejectedValueOnce(new Error('EACCES: /home/someone/credentials.json'))
    expect(await clearDesktopSessionFromMain({ hubId: 'hub_rust_18852', accountId: 'acc_b' }, bridge)).toBe(LOGIN_NOT_DELETED)
    expect(resolveDesktopActiveAccountId('hub_rust_18852')).toBe('acc_b')

    expect(await clearDesktopSessionFromMain({ hubId: 'hub_rust_18852', accountId: 'acc_b' }, bridge)).toBeUndefined()
    expect(resolveDesktopActiveAccountId('hub_rust_18852')).toBeNull()

    // Removing Hub profile removes endpointToHubId cache too
    vi.mocked(bridge.remove).mockRejectedValueOnce(new Error('EACCES'))
    expect(await removeDesktopProfileFromMain('hub_rust_18852', bridge)).toBe(LOGIN_NOT_DELETED)
    expect(resolveDesktopProxyHubId('http://127.0.0.1:18852')).toBe('hub_rust_18852')
    vi.mocked(bridge.remove).mockRejectedValueOnce(new Error(`Error: ${SERVER_NOT_REMOVED}`))
    expect(await removeDesktopProfileFromMain('hub_rust_18852', bridge)).toBe(SERVER_NOT_REMOVED)
    expect(resolveDesktopProxyHubId('http://127.0.0.1:18852')).toBe('hub_rust_18852')
    // Not known there at all: nothing is left to delete
    vi.mocked(bridge.remove).mockResolvedValueOnce({ ok: false, hubId: 'hub_rust_18852', purgedNamespaces: [] })
    expect(await removeDesktopProfileFromMain('hub_rust_18852', bridge)).toBeUndefined()
    expect(resolveDesktopProxyHubId('http://127.0.0.1:18852')).toBeNull()
  })
})
