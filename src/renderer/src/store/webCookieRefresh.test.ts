import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getHubComposerDraft, setHubComposerDraft } from '@/components/hub-client/hubAttachmentDraft'
import {
  clearAllPendingRefreshAttemptsForTests,
  createWebAuthTabCoordinator,
  ForbiddenAuthBroadcastCredentialError,
  generateCsprngRefreshIdempotencyKey,
  getOrCreatePendingRefreshAttempt,
  PENDING_REFRESH_ATTEMPT_TTL_MS,
  readPendingRefreshAttempt,
  REFRESH_IDEMPOTENCY_KEY_PATTERN,
  WEB_AUTH_BROADCAST_CHANNEL_NAME,
  WEB_AUTH_STORAGE_SIGNAL_KEY,
  type BroadcastChannelLike,
  type BroadcastMessageEventLike,
  type StorageEventLike,
  type StorageLike,
  type WebLockManagerLike
} from '@/lib/webAuthTabCoordinator'
import {
  flushComposerDraftsToStorage,
  flushReadingPositionsToStorage,
  getConversationReadingPosition,
  getPersistedComposerDraft,
  saveConversationReadingPosition,
  setPersistedComposerDraft
} from '@/lib/webBuildUpdate'
import {
  AUTH_COOKIE_REFRESH_CAPABILITY,
  fetchConversationPreviews,
  fetchHubAuthDevices,
  fetchHubAuthMe,
  isCrossOriginWebEndpoint,
  isSameOriginWebCookieEligible,
  issueHubWsTicket,
  loginWithHubUser,
  completeHubPairing
} from '@/services/hubClient'
import {
  makeHubScopeKey,
  resetWebAuthCoordinatorStateForTest,
  useHubConnectionStore,
  type HubServerProfile,
  type PairedAccountSession
} from './hubConnectionStore'

class MemoryStorage implements StorageLike {
  readonly writes: Array<{ key: string; value: string }> = []
  private readonly map = new Map<string, string>()

  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null
  }

  setItem(key: string, value: string): void {
    const str = String(value)
    this.writes.push({ key, value: str })
    this.map.set(key, str)
  }

  removeItem(key: string): void {
    this.map.delete(key)
  }

  clear(): void {
    this.map.clear()
  }

  allValuesJoined(): string {
    return [...this.map.values()].join('\n')
  }
}

class MockBroadcastBus {
  readonly sent: Array<{ channelName: string; data: unknown }> = []
  private readonly channels = new Map<string, Set<MockBroadcastChannel>>()

  createChannel(name: string): BroadcastChannelLike {
    const ch = new MockBroadcastChannel(this, name)
    let set = this.channels.get(name)
    if (!set) {
      set = new Set()
      this.channels.set(name, set)
    }
    set.add(ch)
    return ch
  }

  dispatch(sender: MockBroadcastChannel, name: string, data: unknown): void {
    this.sent.push({ channelName: name, data })
    const cloned = structuredClone(data)
    const set = this.channels.get(name)
    if (!set) return
    for (const target of set) {
      if (target === sender || target.closed) continue
      queueMicrotask(() => {
        if (!target.closed) target.emit(cloned)
      })
    }
  }

  unregister(ch: MockBroadcastChannel, name: string): void {
    this.channels.get(name)?.delete(ch)
  }
}

class MockBroadcastChannel implements BroadcastChannelLike {
  closed = false
  private readonly listeners = new Set<(e: BroadcastMessageEventLike) => void>()

  constructor(
    private readonly bus: MockBroadcastBus,
    private readonly name: string
  ) {}

  postMessage(message: unknown): void {
    this.bus.dispatch(this, this.name, message)
  }

  close(): void {
    this.closed = true
    this.listeners.clear()
    this.bus.unregister(this, this.name)
  }

  addEventListener(_type: 'message', listener: (e: BroadcastMessageEventLike) => void): void {
    this.listeners.add(listener)
  }

  removeEventListener(_type: 'message', listener: (e: BroadcastMessageEventLike) => void): void {
    this.listeners.delete(listener)
  }

  emit(data: unknown): void {
    for (const fn of this.listeners) fn({ data })
  }
}

class MockWebLockManager implements WebLockManagerLike {
  private readonly tails = new Map<string, Promise<void>>()

  async request<T>(
    name: string,
    _options: { mode?: 'exclusive' | 'shared' },
    callback: () => Promise<T> | T
  ): Promise<T> {
    const prev = this.tails.get(name) ?? Promise.resolve()
    let release!: () => void
    const cur = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => cur)
    this.tails.set(name, tail)
    await prev
    try {
      return await callback()
    } finally {
      release()
      if (this.tails.get(name) === tail) this.tails.delete(name)
    }
  }
}

interface CapturedFetchCall {
  readonly url: string
  readonly method: string
  readonly credentials: RequestCredentials | undefined
  readonly headers: Record<string, string>
  readonly body: Record<string, unknown> | null
}

function normalizeHeaders(initHeaders: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {}
  if (!initHeaders) return out
  const entries =
    initHeaders instanceof Headers
      ? Array.from(initHeaders.entries())
      : Array.isArray(initHeaders)
        ? initHeaders
        : Object.entries(initHeaders)
  for (const [k, v] of entries) {
    if (typeof v === 'string') out[k.toLowerCase()] = v
  }
  return out
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function makeDeviceGrant(overrides: Partial<PairedAccountSession> = {}) {
  const now = Date.now()
  return {
    deviceId: overrides.deviceId ?? 'dev_web_1',
    tenantId: overrides.tenantId ?? 'default',
    accountId: overrides.accountId ?? 'acct_alice',
    ownerId: overrides.ownerId ?? 'usr_alice',
    deviceName: overrides.deviceName ?? 'Chrome Web',
    platform: 'web',
    deviceKeyFingerprint: overrides.deviceKeyFingerprint ?? 'fp_web_1',
    sessionId: overrides.sessionId ?? 'sess_1',
    accessExpiresAtMs: overrides.accessExpiresAtMs ?? now + 15 * 60_000,
    refreshExpiresAtMs: overrides.refreshExpiresAtMs ?? now + 7 * 86_400_000,
    scopes: ['sync:read', 'sync:write', 'messages:write'],
    createdAtMs: now - 10_000,
    lastSeenAtMs: now
  }
}

function makeHealthBody(
  hubId: string,
  capabilities: readonly string[] = []
): Record<string, unknown> {
  return {
    ok: true,
    hubId,
    hubVersion: '0.27.0',
    runtime: 'rust',
    protocolVersion: 'hub-protocol/1.0',
    minClientVersion: '0.27.0',
    tlsEnabled: false,
    replayProtection: true,
    auth: { enabled: true },
    handshake: {
      hubId,
      hubVersion: '0.27.0',
      protocolVersion: 'hub-protocol/1.0',
      minClientVersion: '0.27.0',
      serverTimeMs: Date.now(),
      wsPath: '/api/hub/v1/ws',
      capabilities
    }
  }
}

function installWebBrowserEnv(origin = 'http://127.0.0.1:18852') {
  const localStorage = new MemoryStorage()
  const sessionStorage = new MemoryStorage()
  vi.stubGlobal('window', {
    location: { origin },
    localStorage,
    sessionStorage,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  })
  return { localStorage, sessionStorage }
}

function resetHubStore() {
  clearAllPendingRefreshAttemptsForTests()
  resetWebAuthCoordinatorStateForTest()
  useHubConnectionStore.setState(
    {
      ...useHubConnectionStore.getInitialState(),
      profiles: [],
      activeProfileId: null,
      activeAccountId: null,
      scopedData: {},
      wsStatus: 'disconnected',
      wsManualDisconnected: false,
      wsLastRevokeReason: null,
      syncing: false,
      activeBotRunsByConversationId: {},
      pendingSwitch: null,
      notice: null
    },
    true
  )
}

function seedCookieProfile(
  overrides: {
    profileId?: string
    hubId?: string
    endpointUrl?: string
    capabilities?: readonly string[]
    accountId?: string
    deviceId?: string
    accessToken?: string
    refreshToken?: string
    refreshTransport?: 'json' | 'cookie'
    csrfToken?: string
    accessExpiresAtMs?: number
    refreshExpiresAtMs?: number
    authMode?: 'user_password' | 'pairing_token' | 'oauth'
    userAuthEnabled?: boolean
  } = {}
): HubServerProfile {
  const now = Date.now()
  const hubId = overrides.hubId ?? 'hub_18852'
  const endpointUrl = overrides.endpointUrl ?? 'http://127.0.0.1:18852'
  const accountId = overrides.accountId ?? 'acct_alice'
  const profile: HubServerProfile = {
    id: overrides.profileId ?? 'srv_same_origin',
    displayName: 'Same-Origin Hub',
    endpointUrl,
    wsUrl: `${endpointUrl.replace(/^http/, 'ws')}/api/hub/v1/ws`,
    hubId,
    hubVersion: '0.27.0',
    hubRuntime: 'rust',
    protocolVersion: 'hub-protocol/1.0',
    minClientVersion: '0.27.0',
    capabilities: overrides.capabilities ?? [AUTH_COOKIE_REFRESH_CAPABILITY],
    compatibility: null,
    latencyMs: 5,
    serverTimeMs: now,
    clockOffsetMs: 0,
    tlsEnabled: endpointUrl.startsWith('https://'),
    userAuthEnabled: overrides.userAuthEnabled ?? true,
    connectionState: 'connected',
    lastError: null,
    lastProbedAtMs: now,
    accounts: [
      {
        accountId,
        tenantId: 'default',
        ownerId: 'usr_alice',
        deviceId: overrides.deviceId ?? 'dev_web_1',
        deviceName: 'Chrome Web',
        deviceKeyFingerprint: 'fp_web_1',
        sessionId: 'sess_1',
        accessToken: overrides.accessToken ?? 'hubacc_initial_mem',
        refreshToken: overrides.refreshToken ?? '',
        refreshTransport: overrides.refreshTransport ?? 'cookie',
        csrfToken: overrides.csrfToken ?? 'csrf1.1700000000000.valid_sig',
        authState: 'active',
        reauthReason: null,
        accessExpiresAtMs: overrides.accessExpiresAtMs ?? now - 1000,
        refreshExpiresAtMs: overrides.refreshExpiresAtMs ?? now + 7 * 86_400_000,
        scopes: ['sync:read', 'sync:write', 'messages:write'],
        pairedAtMs: now - 60_000,
        authMode: overrides.authMode ?? 'user_password'
      }
    ]
  }

  const scopeKey = makeHubScopeKey(hubId, accountId)
  useHubConnectionStore.setState({
    profiles: [profile],
    activeProfileId: profile.id,
    activeAccountId: accountId,
    scopedData: {
      [scopeKey]: {
        hubId,
        accountId,
        previews: [],
        conversationsById: {},
        messagesByConversationId: {},
        cursorsByConversationId: {},
        bots: [],
        nodes: [],
        connectors: [],
        policy: null,
        workspaceContacts: [],
        delegations: [],
        offlineOutbox: [],
        activeConversationId: 'conv_1',
        lastCollaborationImpact: null,
        offlineNodeAlert: null,
        lastSyncedAtMs: now
      }
    }
  })
  return profile
}

describe('RHEA-710 Stage 2: Web HttpOnly Cookie dual-track client & negative vectors', () => {
  beforeEach(() => {
    resetHubStore()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    resetHubStore()
  })

  // -------------------------------------------------------------------------
  // 1. CSPRNG Idempotency-Key Entropy Source
  // -------------------------------------------------------------------------
  describe('CSPRNG Idempotency-Key entropy source', () => {
    it('uses crypto.getRandomValues(Uint8Array(16)) to emit >=128-bit base64url unpredictable keys', () => {
      const spy = vi.spyOn(globalThis.crypto, 'getRandomValues')
      const seen = new Set<string>()
      for (let i = 0; i < 64; i += 1) {
        const key = generateCsprngRefreshIdempotencyKey()
        expect(key).toMatch(REFRESH_IDEMPOTENCY_KEY_PATTERN)
        expect(key.length).toBe(22) // 16 bytes -> 22 unpadded base64url chars
        expect(key).not.toMatch(/[+/=]/)
        seen.add(key)
      }
      expect(spy).toHaveBeenCalledTimes(64)
      for (const call of spy.mock.calls) {
        expect(call[0]).toBeInstanceOf(Uint8Array)
        expect((call[0] as Uint8Array).byteLength).toBe(16)
      }
      expect(seen.size).toBe(64)
    })

    it('fails closed if crypto.getRandomValues is unavailable (never falls back to Math.random)', () => {
      const origCrypto = globalThis.crypto
      const mathRandomSpy = vi.spyOn(Math, 'random')
      vi.stubGlobal('crypto', {})
      try {
        expect(() => generateCsprngRefreshIdempotencyKey()).toThrow(/getRandomValues/i)
        expect(mathRandomSpy).not.toHaveBeenCalled()
      } finally {
        vi.stubGlobal('crypto', origCrypto)
      }
    })
  })

  // -------------------------------------------------------------------------
  // 2. Strict Same-Origin Boundary, Credentials Isolation & Legacy Compat
  // -------------------------------------------------------------------------
  describe('Same-origin track boundary, credentials isolation & compat (NV-ISO-03, NV-COMPAT-05/06)', () => {
    it('enables Cookie track ONLY for ordinary Web + exact same origin + auth-cookie-refresh-v1 capability', () => {
      installWebBrowserEnv('http://127.0.0.1:18852')

      expect(
        isSameOriginWebCookieEligible('http://127.0.0.1:18852', [AUTH_COOKIE_REFRESH_CAPABILITY])
      ).toBe(true)
      // drain / disabled do not advertise auth-cookie-refresh-v1
      expect(isSameOriginWebCookieEligible('http://127.0.0.1:18852', [])).toBe(false)
      // Cross-port & cross-host are strictly NOT same-origin
      expect(
        isSameOriginWebCookieEligible('http://127.0.0.1:18842', [AUTH_COOKIE_REFRESH_CAPABILITY])
      ).toBe(false)
      expect(
        isSameOriginWebCookieEligible('https://remote.hub.example', [AUTH_COOKIE_REFRESH_CAPABILITY])
      ).toBe(false)
      expect(isCrossOriginWebEndpoint('http://127.0.0.1:18842')).toBe(true)
      expect(isCrossOriginWebEndpoint('https://remote.hub.example')).toBe(true)
      expect(isCrossOriginWebEndpoint('http://127.0.0.1:18852')).toBe(false)

      // Electron safeStorage bridge present -> NEVER enters Web Cookie track
      vi.stubGlobal('window', {
        location: { origin: 'http://127.0.0.1:18852' },
        electron: { serverProfiles: { testConnection: vi.fn() } }
      })
      expect(
        isSameOriginWebCookieEligible('http://127.0.0.1:18852', [AUTH_COOKIE_REFRESH_CAPABILITY])
      ).toBe(false)
    })

    it('restricts credentials: same-origin strictly to the 4 auth endpoints and keeps business/me/devices/ws-tickets credentials: omit', async () => {
      installWebBrowserEnv('http://127.0.0.1:18852')
      const calls: CapturedFetchCall[] = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        calls.push({
          url,
          method: (init?.method ?? 'GET').toUpperCase(),
          credentials: init?.credentials,
          headers: normalizeHeaders(init?.headers),
          body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null
        })
        if (url.endsWith('/auth/login')) {
          return jsonResponse({
            ok: true,
            cookieRefreshActive: true,
            csrfToken: 'csrf1.100.sig_login',
            accessToken: 'hubacc_cookie_login',
            device: makeDeviceGrant(),
            user: { userId: 'u1', username: 'alice', displayName: 'Alice', tenantId: 'default', accountId: 'acct_alice', role: 'user' }
          })
        }
        if (url.endsWith('/pairing/complete')) {
          return jsonResponse(
            {
              ok: true,
              cookieRefreshActive: true,
              csrfToken: 'csrf1.100.sig_pair',
              accessToken: 'hubacc_cookie_pair',
              device: makeDeviceGrant()
            },
            201
          )
        }
        if (url.includes('/conversations/previews')) return jsonResponse({ ok: true, previews: [] })
        if (url.endsWith('/auth/me')) {
          return jsonResponse({
            ok: true,
            user: null,
            currentDevice: makeDeviceGrant(),
            hubId: 'hub_18852',
            protocolVersion: 'hub-protocol/1.0',
            minClientVersion: '0.27.0',
            serverTimeMs: Date.now(),
            wsPath: '/api/hub/v1/ws'
          })
        }
        if (url.includes('/auth/devices')) {
          return jsonResponse({ ok: true, currentDeviceId: 'dev_web_1', devices: [] })
        }
        if (url.endsWith('/ws/tickets')) {
          return jsonResponse({
            ok: true,
            ticketId: 't1',
            ticket: 'wst_1',
            expiresAtMs: Date.now() + 30_000,
            wsPath: '/api/hub/v1/ws'
          })
        }
        return jsonResponse({ ok: true })
      })

      const loginRes = await loginWithHubUser('http://127.0.0.1:18852', 0, {
        username: 'alice',
        password: 'pw',
        deviceName: 'Chrome',
        refreshTransport: 'cookie'
      })
      expect(loginRes.cookieRefreshActive).toBe(true)
      expect(loginRes.refreshToken).toBe('')

      const pairRes = await completeHubPairing('http://127.0.0.1:18852', 0, {
        pairingToken: 'hubpair_1',
        deviceName: 'Chrome',
        refreshTransport: 'cookie'
      })
      expect(pairRes.cookieRefreshActive).toBe(true)
      expect(pairRes.refreshToken).toBe('')

      const auth = {
        endpointUrl: 'http://127.0.0.1:18852',
        accessToken: 'hubacc_cookie_login',
        clockOffsetMs: 0,
        hubId: 'hub_18852',
        accountId: 'acct_alice'
      }
      await fetchConversationPreviews(auth)
      await fetchHubAuthMe(auth)
      await fetchHubAuthDevices(auth)
      await issueHubWsTicket(auth)

      const byPath = (suffix: string) => calls.find((c) => c.url.includes(suffix))!
      expect(byPath('/auth/login').credentials).toBe('same-origin')
      expect(byPath('/auth/login').body?.['refreshTransport']).toBe('cookie')
      expect(byPath('/pairing/complete').credentials).toBe('same-origin')
      expect(byPath('/pairing/complete').body?.['refreshTransport']).toBe('cookie')

      expect(byPath('/conversations/previews').credentials).toBe('omit')
      expect(byPath('/auth/me').credentials).toBe('omit')
      expect(byPath('/auth/devices').credentials).toBe('omit')
      expect(byPath('/ws/tickets').credentials).toBe('omit')
    })

    it('NV-ISO-03: keeps cross-origin Hub B pure in-memory with credentials: omit and zero localStorage tokens', async () => {
      const { localStorage } = installWebBrowserEnv('http://127.0.0.1:18852')
      const calls: CapturedFetchCall[] = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        calls.push({
          url,
          method: (init?.method ?? 'GET').toUpperCase(),
          credentials: init?.credentials,
          headers: normalizeHeaders(init?.headers),
          body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null
        })
        if (url.includes('/health')) {
          return jsonResponse(makeHealthBody('hub_cross_b', [AUTH_COOKIE_REFRESH_CAPABILITY]))
        }
        if (url.endsWith('/auth/login')) {
          return jsonResponse({
            ok: true,
            accessToken: 'hubacc_cross_mem_only',
            refreshToken: 'hubref_cross_mem_only',
            device: makeDeviceGrant({ accountId: 'acct_bob', deviceId: 'dev_bob' }),
            user: { userId: 'u_bob', username: 'bob', displayName: 'Bob', tenantId: 'default', accountId: 'acct_bob', role: 'user' }
          })
        }
        return jsonResponse({ ok: true, previews: [], bots: [], nodes: [], delegations: [], contacts: [], policy: null })
      })

      const added = useHubConnectionStore.getState().addOrUpdateProfile({
        displayName: 'Cross-Origin Hub B',
        endpointUrl: 'https://hub-b.example.com'
      })
      expect(added.ok).toBe(true)
      if (!added.ok) return

      const res = await useHubConnectionStore.getState().loginWithPassword(added.profileId, {
        username: 'bob',
        password: 'pw',
        deviceName: 'Web'
      })
      expect(res.ok).toBe(true)

      const loginCall = calls.find((c) => c.url.endsWith('/auth/login'))!
      expect(loginCall.credentials).toBe('omit')
      expect(loginCall.body?.['refreshTransport']).toBeUndefined()

      // In-memory store retains tokens, while localStorage has ZERO tokens for cross-origin Hub B
      const memSession = useHubConnectionStore.getState().getActiveSession()!
      expect(memSession.accessToken).toBe('hubacc_cross_mem_only')
      expect(memSession.refreshToken).toBe('hubref_cross_mem_only')
      expect(localStorage.allValuesJoined()).not.toContain('hubacc_cross_mem_only')
      expect(localStorage.allValuesJoined()).not.toContain('hubref_cross_mem_only')
    })

    it('NV-COMPAT-05/06: stays 100% backward-compatible on JSON track when server cookie refresh is disabled', async () => {
      const { localStorage } = installWebBrowserEnv('http://127.0.0.1:18852')
      const calls: CapturedFetchCall[] = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        calls.push({
          url,
          method: (init?.method ?? 'GET').toUpperCase(),
          credentials: init?.credentials,
          headers: normalizeHeaders(init?.headers),
          body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null
        })
        if (url.includes('/health')) {
          // BOTARK_HUB_COOKIE_REFRESH_MODE=disabled -> no auth-cookie-refresh-v1
          return jsonResponse(makeHealthBody('hub_18852', []))
        }
        if (url.endsWith('/auth/login')) {
          return jsonResponse({
            ok: true,
            accessToken: 'hubacc_json_1',
            refreshToken: 'hubref_json_1',
            device: makeDeviceGrant(),
            user: { userId: 'u1', username: 'alice', displayName: 'Alice', tenantId: 'default', accountId: 'acct_alice', role: 'user' }
          })
        }
        if (url.endsWith('/auth/refresh')) {
          return jsonResponse({
            ok: true,
            accessToken: 'hubacc_json_2',
            refreshToken: 'hubref_json_2',
            device: makeDeviceGrant()
          })
        }
        return jsonResponse({ ok: true, previews: [], bots: [], nodes: [], delegations: [], contacts: [], policy: null })
      })

      const added = useHubConnectionStore.getState().addOrUpdateProfile({
        displayName: 'Local Hub',
        endpointUrl: 'http://127.0.0.1:18852'
      })
      if (!added.ok) throw new Error('expected ok')
      const login = await useHubConnectionStore.getState().loginWithPassword(added.profileId, {
        username: 'alice',
        password: 'pw',
        deviceName: 'Web'
      })
      expect(login.ok).toBe(true)
      expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(true)

      const loginCall = calls.find((c) => c.url.endsWith('/auth/login'))!
      const refreshCall = calls.find((c) => c.url.endsWith('/auth/refresh'))!
      expect(loginCall.credentials).toBe('omit')
      expect(loginCall.body?.['refreshTransport']).toBeUndefined()
      expect(refreshCall.credentials).toBe('omit')
      expect(refreshCall.body?.['refreshToken']).toBe('hubref_json_1')
      expect(localStorage.allValuesJoined()).toContain('hubref_json_2')
    })
  })

  // -------------------------------------------------------------------------
  // 3. One-way Hot Migration (Json -> Cookie) & <=15s Lost-Response Recovery
  // -------------------------------------------------------------------------
  describe('One-way hot migration & <=15s lost-response recovery (NV-REC-01, NV-REC-08)', () => {
    it('NV-REC-08: upgrades legacy JSON -> Cookie with <=15s lost-response recovery and erases localStorage tokens ONLY after 200 + cookieRefreshActive + csrfToken', async () => {
      const { localStorage, sessionStorage } = installWebBrowserEnv('http://127.0.0.1:18852')
      seedCookieProfile({
        refreshTransport: 'json',
        accessToken: 'hubacc_legacy_0',
        refreshToken: 'hubref_legacy_rt0',
        csrfToken: undefined,
        capabilities: [AUTH_COOKIE_REFRESH_CAPABILITY]
      })
      // Persist initial legacy JSON tokens to localStorage
      useHubConnectionStore.setState((st) => ({ ...st }))
      localStorage.setItem(
        'botark.hub.client.v1',
        JSON.stringify({
          version: 1,
          profiles: useHubConnectionStore.getState().profiles,
          activeProfileId: 'srv_same_origin',
          activeAccountId: 'acct_alice',
          scopedData: useHubConnectionStore.getState().scopedData
        })
      )
      expect(localStorage.allValuesJoined()).toContain('hubref_legacy_rt0')

      const refreshCalls: CapturedFetchCall[] = []
      let attemptNum = 0
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        refreshCalls.push({
          url,
          method: (init?.method ?? 'GET').toUpperCase(),
          credentials: init?.credentials,
          headers: normalizeHeaders(init?.headers),
          body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null
        })
        attemptNum += 1
        if (attemptNum === 1) {
          // Simulate lost response after server rotated RT_0 -> RT_1
          throw new TypeError('network reset before Set-Cookie')
        }
        return jsonResponse({
          ok: true,
          cookieRefreshActive: true,
          csrfToken: 'csrf1.200.upgraded_sig',
          accessToken: 'hubacc_cookie_after_upgrade',
          device: makeDeviceGrant()
        })
      })

      // Attempt 1: lost response -> fails with NETWORK_ERROR, keeps RT_0 AND sessionStorage Idempotency-Key
      expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(false)
      expect(localStorage.allValuesJoined()).toContain('hubref_legacy_rt0')
      const pendingSlot = readPendingRefreshAttempt(
        { hubId: 'hub_18852', accountId: 'acct_alice' },
        { sessionStorage }
      )
      expect(pendingSlot).not.toBeNull()
      expect(pendingSlot!.mode).toBe('upgrade')
      expect(pendingSlot!.attemptId).toMatch(REFRESH_IDEMPOTENCY_KEY_PATTERN)

      // Attempt 2 (within <=15s): reuses SAME Idempotency-Key + NEW X-Hub-Nonce + SAME RT_0
      expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(true)

      expect(refreshCalls).toHaveLength(2)
      expect(refreshCalls[0]!.credentials).toBe('same-origin')
      expect(refreshCalls[1]!.credentials).toBe('same-origin')
      expect(refreshCalls[0]!.headers['x-hub-csrf-token']).toBeUndefined()
      expect(refreshCalls[0]!.headers['x-hub-account-id']).toBe('acct_alice')
      expect(refreshCalls[0]!.headers['x-hub-device-id']).toBe('dev_web_1')
      expect(refreshCalls[0]!.body?.['refreshTransport']).toBe('cookie')
      expect(refreshCalls[0]!.body?.['refreshToken']).toBe('hubref_legacy_rt0')

      // Exact same Idempotency-Key, strictly different X-Hub-Nonce
      expect(refreshCalls[1]!.headers['idempotency-key']).toBe(refreshCalls[0]!.headers['idempotency-key'])
      expect(refreshCalls[1]!.headers['x-hub-nonce']).not.toBe(refreshCalls[0]!.headers['x-hub-nonce'])
      expect(refreshCalls[1]!.body?.['refreshToken']).toBe('hubref_legacy_rt0')

      // Atomically erased legacy accessToken & refreshToken from localStorage; cleared sessionStorage slot
      expect(localStorage.allValuesJoined()).not.toContain('hubref_legacy_rt0')
      expect(localStorage.allValuesJoined()).not.toContain('hubacc_legacy_0')
      expect(localStorage.allValuesJoined()).not.toContain('hubacc_cookie_after_upgrade')
      expect(
        readPendingRefreshAttempt({ hubId: 'hub_18852', accountId: 'acct_alice' }, { sessionStorage })
      ).toBeNull()

      const upgraded = useHubConnectionStore.getState().getActiveSession()!
      expect(upgraded.refreshTransport).toBe('cookie')
      expect(upgraded.accessToken).toBe('hubacc_cookie_after_upgrade')
      expect(upgraded.refreshToken).toBe('')
      expect(upgraded.csrfToken).toBe('csrf1.200.upgraded_sig')
    })

    it('NV-REC-08 (drain/disabled): keeps legacy JSON track without erasing RT_0 on 409 COOKIE_REFRESH_DISABLED', async () => {
      const { localStorage, sessionStorage } = installWebBrowserEnv('http://127.0.0.1:18852')
      seedCookieProfile({
        refreshTransport: 'json',
        accessToken: 'hubacc_legacy_0',
        refreshToken: 'hubref_legacy_rt0',
        csrfToken: undefined,
        capabilities: [AUTH_COOKIE_REFRESH_CAPABILITY]
      })

      const calls: CapturedFetchCall[] = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null
        calls.push({
          url: String(input),
          method: (init?.method ?? 'GET').toUpperCase(),
          credentials: init?.credentials,
          headers: normalizeHeaders(init?.headers),
          body
        })
        if (body?.['refreshTransport'] === 'cookie') {
          return jsonResponse({ ok: false, code: 'COOKIE_REFRESH_DISABLED', message: 'drain mode' }, 409)
        }
        return jsonResponse({
          ok: true,
          accessToken: 'hubacc_json_continued',
          refreshToken: 'hubref_json_continued',
          device: makeDeviceGrant()
        })
      })

      expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(true)
      expect(calls).toHaveLength(2)
      expect(calls[0]!.body?.['refreshTransport']).toBe('cookie')
      expect(calls[1]!.body?.['refreshTransport']).toBeUndefined()
      expect(calls[1]!.body?.['refreshToken']).toBe('hubref_legacy_rt0')
      expect(calls[1]!.credentials).toBe('omit')

      const session = useHubConnectionStore.getState().getActiveSession()!
      expect(session.refreshTransport).toBe('json')
      expect(session.authState).toBe('active')
      expect(localStorage.allValuesJoined()).toContain('hubref_json_continued')
      expect(
        readPendingRefreshAttempt({ hubId: 'hub_18852', accountId: 'acct_alice' }, { sessionStorage })
      ).toBeNull()
    })

    it('NV-REC-01: regular Cookie refresh omits refreshToken, reuses sessionStorage Idempotency-Key + fresh Nonce on network drop, and clears slot on 200', async () => {
      const { localStorage, sessionStorage } = installWebBrowserEnv('http://127.0.0.1:18852')
      seedCookieProfile({
        refreshTransport: 'cookie',
        accessToken: 'hubacc_cookie_v1',
        refreshToken: '',
        csrfToken: 'csrf1.stable.sig'
      })

      const calls: CapturedFetchCall[] = []
      let n = 0
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: String(input),
          method: (init?.method ?? 'GET').toUpperCase(),
          credentials: init?.credentials,
          headers: normalizeHeaders(init?.headers),
          body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null
        })
        n += 1
        if (n === 1) throw new TypeError('connection dropped')
        return jsonResponse({
          ok: true,
          cookieRefreshActive: true,
          csrfToken: 'csrf1.stable.sig',
          accessToken: 'hubacc_cookie_v2',
          device: makeDeviceGrant()
        })
      })

      expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(false)
      expect(
        readPendingRefreshAttempt({ hubId: 'hub_18852', accountId: 'acct_alice' }, { sessionStorage })
      ).not.toBeNull()

      expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(true)
      expect(calls).toHaveLength(2)
      for (const c of calls) {
        expect(c.credentials).toBe('same-origin')
        expect(c.headers['x-hub-csrf-token']).toBe('csrf1.stable.sig')
        expect(c.headers['x-hub-account-id']).toBe('acct_alice')
        expect(c.headers['x-hub-device-id']).toBe('dev_web_1')
        expect(c.body?.['refreshTransport']).toBe('cookie')
        expect(c.body).not.toHaveProperty('refreshToken')
      }
      expect(calls[1]!.headers['idempotency-key']).toBe(calls[0]!.headers['idempotency-key'])
      expect(calls[1]!.headers['x-hub-nonce']).not.toBe(calls[0]!.headers['x-hub-nonce'])
      expect(
        readPendingRefreshAttempt({ hubId: 'hub_18852', accountId: 'acct_alice' }, { sessionStorage })
      ).toBeNull()
      expect(localStorage.allValuesJoined()).not.toContain('hubacc_cookie_v2')
    })

    it('NV-COMPAT-01 (F5 cold reload) & pending slot <=15s TTL / max-1-reuse cap', async () => {
      const { localStorage, sessionStorage } = installWebBrowserEnv('http://127.0.0.1:18852')
      // Verify <=15s TTL and max-1-reuse cap on getOrCreatePendingRefreshAttempt
      let clock = 1_700_000_000_000
      const scope = { hubId: 'hub_18852', accountId: 'acct_alice' }
      const first = getOrCreatePendingRefreshAttempt(scope, {
        mode: 'cookie',
        deviceId: 'dev_web_1',
        sessionStorage,
        now: () => clock
      })
      expect(first.isRetry).toBe(false)
      clock += 3_000
      const second = getOrCreatePendingRefreshAttempt(scope, {
        mode: 'cookie',
        deviceId: 'dev_web_1',
        sessionStorage,
        now: () => clock
      })
      expect(second.isRetry).toBe(true)
      expect(second.attemptId).toBe(first.attemptId)
      // Max 1 reuse -> 3rd call mints a brand-new CSPRNG key
      const third = getOrCreatePendingRefreshAttempt(scope, {
        mode: 'cookie',
        deviceId: 'dev_web_1',
        sessionStorage,
        now: () => clock
      })
      expect(third.isRetry).toBe(false)
      expect(third.attemptId).not.toBe(first.attemptId)
      // Exceeding 15s TTL -> mints a brand-new CSPRNG key
      clock += PENDING_REFRESH_ATTEMPT_TTL_MS + 1_000
      const fourth = getOrCreatePendingRefreshAttempt(scope, {
        mode: 'cookie',
        deviceId: 'dev_web_1',
        sessionStorage,
        now: () => clock
      })
      expect(fourth.isRetry).toBe(false)
      expect(fourth.attemptId).not.toBe(third.attemptId)
      clearAllPendingRefreshAttemptsForTests()
      sessionStorage.clear()

      // Simulate F5 cold reload: persisted Cookie profile has empty accessToken & refreshToken, retains csrfToken
      seedCookieProfile({
        refreshTransport: 'cookie',
        accessToken: '',
        refreshToken: '',
        authMode: 'oauth',
        userAuthEnabled: false,
        csrfToken: 'csrf1.cold.reload.sig',
        accessExpiresAtMs: Date.now() + 10 * 60_000
      })

      const calls: CapturedFetchCall[] = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        calls.push({
          url,
          method: (init?.method ?? 'GET').toUpperCase(),
          credentials: init?.credentials,
          headers: normalizeHeaders(init?.headers),
          body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null
        })
        if (url.endsWith('/auth/refresh')) {
          return jsonResponse({
            ok: true,
            cookieRefreshActive: true,
            csrfToken: 'csrf1.cold.reload.sig',
            accessToken: 'hubacc_after_f5_reload',
            device: makeDeviceGrant()
          })
        }
        return jsonResponse({ ok: true, previews: [], bots: [], nodes: [], delegations: [], contacts: [], policy: null })
      })

      await useHubConnectionStore.getState().syncActiveHub()
      expect(calls.some(c => c.url.endsWith('/auth/me'))).toBe(true)
      const refreshCall = calls.find((c) => c.url.endsWith('/auth/refresh'))!
      expect(refreshCall).toBeDefined()
      expect(refreshCall.credentials).toBe('same-origin')
      expect(refreshCall.headers['x-hub-csrf-token']).toBe('csrf1.cold.reload.sig')
      expect(refreshCall.body).not.toHaveProperty('refreshToken')
      expect(useHubConnectionStore.getState().getActiveSession()?.accessToken).toBe('hubacc_after_f5_reload')
      expect(localStorage.allValuesJoined()).not.toContain('hubacc_after_f5_reload')
    })
  })

  // -------------------------------------------------------------------------
  // 4. BroadcastChannel, Storage Fallback, 3-Tab Locks & Logout/Revoke Closure
  // -------------------------------------------------------------------------
  describe('Cross-tab isolation, zero-credential channels & Cookie logout/revoke (NV-REC-07, NV-ISO-01/05)', () => {
    it('NV-REC-07: BroadcastChannel strictly rejects refreshToken, Cookie, signingKeyBase64Url, csrfToken, Idempotency-Key', () => {
      const bus = new MockBroadcastBus()
      const coord = createWebAuthTabCoordinator({
        tabId: 'tab-guard',
        createChannel: (n) => bus.createChannel(n),
        lockManager: null,
        storage: new MemoryStorage()
      })
      const base = {
        hubId: 'hub_18852',
        accountId: 'acct_alice',
        accessToken: 'hubacc_short',
        accessExpiresAtMs: Date.now() + 60_000
      }

      for (const forbidden of [
        { refreshToken: 'hubref_secret' },
        { cookie: 'botark_rt_x=rt1.abc.hubref_1' },
        { signingKeyBase64Url: 'sign_secret' },
        { idempotencyKey: 'A'.repeat(22) },
        { attemptId: 'B'.repeat(22) },
        { csrfToken: 'csrf1.100.sig' }
      ]) {
        expect(() =>
          coord.broadcastRefreshed({ ...base, ...(forbidden as unknown as Record<string, never>) })
        ).toThrow(ForbiddenAuthBroadcastCredentialError)
      }

      // Passing a raw refresh token in the accessToken field is also blocked fail-closed
      expect(() =>
        coord.broadcastRefreshed({ ...base, accessToken: 'hubref_smuggled' })
      ).toThrow(ForbiddenAuthBroadcastCredentialError)
      expect(bus.sent).toHaveLength(0)
      coord.dispose()
    })

    it('NV-ISO-05 (storage fallback): relays ONLY zero-credential control signals and NEVER writes accessToken/hubacc_/hubref_/csrfToken/Idempotency-Key to localStorage', () => {
      const storage = new MemoryStorage()
      const listeners = new Set<(e: StorageEventLike) => void>()
      const dispatchStorage = (key: string, value: string) => {
        for (const fn of listeners) fn({ key, newValue: value })
      }
      const origSetItem = storage.setItem.bind(storage)
      storage.setItem = (k: string, v: string) => {
        origSetItem(k, v)
        dispatchStorage(k, v)
      }

      const onPeerRefreshed = vi.fn()
      const onPeerReauth = vi.fn()
      const onPeerRevoked = vi.fn()

      const tabA = createWebAuthTabCoordinator({
        tabId: 'tab-a',
        createChannel: () => null, // BroadcastChannel unavailable -> storage fallback
        lockManager: null,
        storage,
        addStorageListener: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        }
      })
      const tabB = createWebAuthTabCoordinator({
        tabId: 'tab-b',
        createChannel: () => null,
        lockManager: null,
        storage,
        addStorageListener: (fn) => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
        onRefreshed: onPeerRefreshed,
        onReauthRequired: onPeerReauth,
        onRevoked: onPeerRevoked
      })

      expect(tabA.getCapabilities().broadcastAvailable).toBe(false)
      expect(tabA.getCapabilities().storageFallbackActive).toBe(true)

      // 1. broadcastRefreshed MUST NOT write short-lived accessToken to localStorage
      tabA.broadcastRefreshed({
        hubId: 'hub_18852',
        accountId: 'acct_alice',
        accessToken: 'hubacc_never_in_storage',
        accessExpiresAtMs: Date.now() + 60_000
      })
      expect(onPeerRefreshed).not.toHaveBeenCalled()
      expect(storage.writes.filter((w) => w.key === WEB_AUTH_STORAGE_SIGNAL_KEY)).toHaveLength(0)

      // 2. notifyReauthRequired & notifyRevoked relay zero-credential signals over storage fallback
      tabA.notifyReauthRequired({ hubId: 'hub_18852', accountId: 'acct_alice' }, 'COOKIE_REFRESH_DISABLED')
      expect(onPeerReauth).toHaveBeenCalledTimes(1)
      expect(onPeerReauth.mock.calls[0]![0].reason).toBe('COOKIE_REFRESH_DISABLED')

      tabA.notifyRevoked({ hubId: 'hub_18852', accountId: 'acct_alice' }, 'device_revoked')
      expect(onPeerRevoked).toHaveBeenCalledTimes(1)

      // Verify ZERO credentials ever appeared in any storage write
      const allWritten = storage.writes.map((w) => w.value).join('\n')
      expect(allWritten).not.toMatch(/accessToken|hubacc_|hubref_|csrfToken|idempotencyKey/i)

      tabA.dispose()
      tabB.dispose()
    })

    it('NV-ISO-05 (logout & revokeCurrentDevice): Web Cookie track unifies BOTH onto POST /api/hub/v1/auth/logout with credentials: same-origin', async () => {
      for (const action of ['logout', 'revoke'] as const) {
        for (const authMode of ['user_password', 'pairing_token'] as const) {
          resetHubStore()
          installWebBrowserEnv('http://127.0.0.1:18852')
          seedCookieProfile({
            refreshTransport: 'cookie',
            accessToken: 'hubacc_live',
            accessExpiresAtMs: Date.now() + 10 * 60_000,
            csrfToken: 'csrf1.logout.sig',
            authMode,
            userAuthEnabled: authMode === 'user_password'
          })

          const calls: CapturedFetchCall[] = []
          vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
            calls.push({
              url: String(input),
              method: (init?.method ?? 'GET').toUpperCase(),
              credentials: init?.credentials,
              headers: normalizeHeaders(init?.headers),
              body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null
            })
            return jsonResponse({ ok: true, loggedOut: true, device: makeDeviceGrant() })
          })

          const ok =
            action === 'logout'
              ? await useHubConnectionStore.getState().logoutCurrentUser()
              : await useHubConnectionStore.getState().revokeCurrentDevice()
          expect(ok).toBe(true)

          expect(calls).toHaveLength(1)
          expect(calls[0]!.url).toBe('http://127.0.0.1:18852/api/hub/v1/auth/logout')
          expect(calls[0]!.credentials).toBe('same-origin')
          expect(calls[0]!.headers['authorization']).toBe('Bearer hubacc_live')
          expect(calls[0]!.headers['x-hub-csrf-token']).toBe('csrf1.logout.sig')
          expect(calls[0]!.headers['x-hub-account-id']).toBe('acct_alice')
          expect(calls[0]!.headers['x-hub-device-id']).toBe('dev_web_1')
          expect(calls[0]!.headers['x-hub-timestamp']).toBeTruthy()
          expect(calls[0]!.headers['x-hub-nonce']).toBeTruthy()
        }
      }
    })

    it('NV-ISO-01: serializes 3 concurrent Cookie-track tabs via navigator.locks into 1 upstream refresh with zero reuse-detection misfire', async () => {
      const bus = new MockBroadcastBus()
      const locks = new MockWebLockManager()
      const storage = new MemoryStorage()
      const baseNow = 1_700_000_000_000

      const tabs = [1, 2, 3].map((i) =>
        createWebAuthTabCoordinator({
          tabId: `tab-${i}`,
          createChannel: (n) => bus.createChannel(n),
          lockManager: locks,
          storage,
          now: () => baseNow
        })
      )

      const cookieRefreshMock = vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 10))
        return {
          accessToken: 'hubacc_cookie_rotated_v2',
          accessExpiresAtMs: baseNow + 15 * 60_000,
          localResult: { csrfToken: 'csrf1.stable.sig' }
        }
      })

      const scope = { hubId: 'hub_18852', accountId: 'acct_alice' }
      const results = await Promise.all(
        tabs.map((tab) =>
          tab.runSerializedRefresh({
            ...scope,
            staleAccessToken: 'hubacc_cookie_expired_v1',
            forceRefresh: true,
            performRefresh: cookieRefreshMock
          })
        )
      )

      expect(cookieRefreshMock).toHaveBeenCalledTimes(1)
      expect(results.map((r) => r.accessToken)).toEqual([
        'hubacc_cookie_rotated_v2',
        'hubacc_cookie_rotated_v2',
        'hubacc_cookie_rotated_v2'
      ])
      expect(results.filter((r) => !r.reusedFromPeer)).toHaveLength(1)
      expect(results.filter((r) => r.reusedFromPeer)).toHaveLength(2)

      // Broadcast payload contains ONLY short-lived accessToken — zero CSRF/RT/Idempotency-Key
      expect(bus.sent).toHaveLength(1)
      expect(bus.sent[0]!.channelName).toBe(WEB_AUTH_BROADCAST_CHANNEL_NAME)
      const broadcastStr = JSON.stringify(bus.sent[0]!.data)
      expect(broadcastStr).toContain('hubacc_cookie_rotated_v2')
      expect(broadcastStr).not.toContain('csrf1.stable.sig')
      expect(broadcastStr).not.toContain('idempotencyKey')

      tabs.forEach((t) => t.dispose())
    })
  })

  // -------------------------------------------------------------------------
  // 5. Honest Recoverable Degradation (reauth_required vs revoked & 403/400/431)
  // -------------------------------------------------------------------------
  describe('Honest degradation state machine (NV-ROLL-01..05, NV-ISO-02, non-destructive 403/400/431)', () => {
    function seedDraftsPositionAndOutbox(hubId: string, accountId: string) {
      const scopeKey = makeHubScopeKey(hubId, accountId)
      const convKey = `${scopeKey}::conv_1`
      setPersistedComposerDraft(convKey, '重要未发草稿正文')
      setHubComposerDraft(convKey, { text: '重要未发草稿正文', attachments: [] })
      saveConversationReadingPosition(convKey, { scrollTop: 420, atBottom: false })
      flushComposerDraftsToStorage()
      flushReadingPositionsToStorage()

      useHubConnectionStore.setState((st) => ({
        scopedData: {
          ...st.scopedData,
          [scopeKey]: {
            ...st.scopedData[scopeKey]!,
            offlineOutbox: [
              {
                idempotencyKey: 'idem_msg_1',
                conversationId: 'conv_1',
                kind: 'message',
                text: '离线待发消息 1',
                createdAtMs: Date.now() - 2000,
                reason: 'offline'
              },
              {
                idempotencyKey: 'idem_msg_2',
                conversationId: 'conv_1',
                kind: 'message',
                text: '离线待发消息 2',
                createdAtMs: Date.now() - 1000,
                reason: 'offline'
              }
            ]
          }
        }
      }))
      return { scopeKey, convKey }
    }

    it('NV-ROLL-01 & NV-ROLL-02: 409 COOKIE_REFRESH_DISABLED enters reauth_required preserving 100% drafts/readingPositions/offlineOutbox, and same-account re-login idempotently flushes outbox', async () => {
      const { localStorage, sessionStorage } = installWebBrowserEnv('http://127.0.0.1:18852')
      seedCookieProfile({ refreshTransport: 'cookie' })
      const { scopeKey, convKey } = seedDraftsPositionAndOutbox('hub_18852', 'acct_alice')

      const sentMessages: Array<{ idempotencyKey?: string; text?: string }> = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const headers = normalizeHeaders(init?.headers)
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null
        if (url.endsWith('/auth/refresh')) {
          return jsonResponse({ ok: false, code: 'COOKIE_REFRESH_DISABLED', message: 'disabled' }, 409)
        }
        if (url.includes('/health')) {
          return jsonResponse(makeHealthBody('hub_18852', [])) // cookie refresh disabled
        }
        if (url.endsWith('/auth/login')) {
          return jsonResponse({
            ok: true,
            accessToken: 'hubacc_reauthed_json',
            refreshToken: 'hubref_reauthed_json',
            device: makeDeviceGrant({ accountId: 'acct_alice', deviceId: 'dev_web_reauthed' }),
            user: { userId: 'u1', username: 'alice', displayName: 'Alice', tenantId: 'default', accountId: 'acct_alice', role: 'user' }
          })
        }
        if (url.includes('/messages')) {
          sentMessages.push({
            idempotencyKey: headers['idempotency-key'] ?? (body?.['idempotencyKey'] as string | undefined),
            text: body?.['text'] as string | undefined
          })
          return jsonResponse({
            ok: true,
            data: {
              tenantId: 'default',
              messageId: `msg_${sentMessages.length}`,
              conversationId: 'conv_1',
              seq: sentMessages.length,
              authorId: 'usr_alice',
              authorKind: 'human',
              authorDeviceId: 'dev_web_reauthed',
              text: body?.['text'] ?? '',
              version: 1,
              status: 'active',
              createdAtMs: Date.now(),
              updatedAtMs: Date.now()
            }
          })
        }
        return jsonResponse({ ok: true, previews: [], bots: [], nodes: [], delegations: [], contacts: [], policy: null })
      })

      // Step 1 (NV-ROLL-01): Refresh hits 409 COOKIE_REFRESH_DISABLED -> reauth_required (NOT revoked!)
      expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(false)
      const profileAfter = useHubConnectionStore.getState().getActiveProfile()!
      const sessionAfter = useHubConnectionStore.getState().getActiveSession()!
      expect(profileAfter.connectionState).toBe('reauth_required')
      expect(sessionAfter.authState).toBe('reauth_required')
      expect(sessionAfter.reauthReason).toBe('COOKIE_REFRESH_DISABLED')
      expect(sessionAfter.accessToken).toBe('')
      expect(sessionAfter.csrfToken).toBeUndefined()
      expect(useHubConnectionStore.getState().wsStatus).toBe('disconnected')
      expect(
        readPendingRefreshAttempt({ hubId: 'hub_18852', accountId: 'acct_alice' }, { sessionStorage })
      ).toBeNull()

      // Read-only lock blocks outbound send while preserving drafts & outbox
      const blockedSend = await useHubConnectionStore.getState().sendMessage({
        conversationId: 'conv_1',
        text: 'should not auto send'
      })
      expect(blockedSend.ok).toBe(false)

      // 100% preserved: draft, reading position, and 2 offlineOutbox items with original idempotencyKeys
      expect(getPersistedComposerDraft(convKey)).toBe('重要未发草稿正文')
      expect(getHubComposerDraft(convKey).text).toBe('重要未发草稿正文')
      expect(getConversationReadingPosition(convKey)?.scrollTop).toBe(420)
      expect(useHubConnectionStore.getState().scopedData[scopeKey]?.offlineOutbox.map((x) => x.idempotencyKey)).toEqual([
        'idem_msg_1',
        'idem_msg_2'
      ])
      expect(localStorage.allValuesJoined()).not.toContain('hubacc_initial_mem')

      // Step 2 (NV-ROLL-02): Same-account re-login -> flushes outbox with original idempotencyKeys (zero loss/dups)
      const relogin = await useHubConnectionStore.getState().loginWithPassword('srv_same_origin', {
        username: 'alice',
        password: 'pw',
        deviceName: 'Chrome'
      })
      expect(relogin.ok).toBe(true)
      expect(useHubConnectionStore.getState().getActiveProfile()?.connectionState).toBe('connected')
      expect(sentMessages).toEqual([
        { idempotencyKey: 'idem_msg_1', text: '离线待发消息 1' },
        { idempotencyKey: 'idem_msg_2', text: '离线待发消息 2' }
      ])
      expect(useHubConnectionStore.getState().scopedData[scopeKey]?.offlineOutbox).toHaveLength(0)
      expect(getPersistedComposerDraft(convKey)).toBe('重要未发草稿正文')
      expect(getConversationReadingPosition(convKey)?.scrollTop).toBe(420)
    })

    it('NV-ROLL-03: switching to a different account (or clearing data) from reauth_required purges 100% of old account drafts, readingPositions, and offlineOutbox', async () => {
      const { localStorage } = installWebBrowserEnv('http://127.0.0.1:18852')
      seedCookieProfile({ refreshTransport: 'cookie', accountId: 'acct_alice' })
      const { scopeKey: aliceScope, convKey: aliceConvKey } = seedDraftsPositionAndOutbox(
        'hub_18852',
        'acct_alice'
      )

      useHubConnectionStore.getState().handleReauthRequired('hub_18852', 'acct_alice', 'COOKIE_REFRESH_DISABLED')
      expect(getPersistedComposerDraft(aliceConvKey)).toBe('重要未发草稿正文')

      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/health')) return jsonResponse(makeHealthBody('hub_18852', []))
        if (url.endsWith('/auth/login')) {
          return jsonResponse({
            ok: true,
            accessToken: 'hubacc_bob',
            refreshToken: 'hubref_bob',
            device: makeDeviceGrant({ accountId: 'acct_bob', ownerId: 'usr_bob', deviceId: 'dev_bob' }),
            user: { userId: 'u_bob', username: 'bob', displayName: 'Bob', tenantId: 'default', accountId: 'acct_bob', role: 'user' }
          })
        }
        return jsonResponse({ ok: true, previews: [], bots: [], nodes: [], delegations: [], contacts: [], policy: null })
      })

      const loginBob = await useHubConnectionStore.getState().loginWithPassword('srv_same_origin', {
        username: 'bob',
        password: 'pw',
        deviceName: 'Chrome'
      })
      expect(loginBob.ok).toBe(true)

      flushComposerDraftsToStorage()
      flushReadingPositionsToStorage()
      expect(useHubConnectionStore.getState().scopedData[aliceScope]).toBeUndefined()
      expect(getPersistedComposerDraft(aliceConvKey)).toBe('')
      expect(getHubComposerDraft(aliceConvKey).text).toBe('')
      expect(getConversationReadingPosition(aliceConvKey)).toBeNull()
      expect(localStorage.allValuesJoined()).not.toContain('重要未发草稿正文')
      expect(localStorage.allValuesJoined()).not.toContain('离线待发消息 1')

      // Also verify explicit `clearReauthScopeAndSwitch` button action directly purges everything
      resetHubStore()
      const env2 = installWebBrowserEnv('http://127.0.0.1:18852')
      seedCookieProfile({ refreshTransport: 'cookie', accountId: 'acct_alice' })
      const seeded2 = seedDraftsPositionAndOutbox('hub_18852', 'acct_alice')
      useHubConnectionStore.getState().handleReauthRequired('hub_18852', 'acct_alice', 'COOKIE_REFRESH_DISABLED')
      useHubConnectionStore.getState().clearReauthScopeAndSwitch('srv_same_origin', 'acct_alice')
      flushComposerDraftsToStorage()
      flushReadingPositionsToStorage()
      expect(useHubConnectionStore.getState().scopedData[seeded2.scopeKey]).toBeUndefined()
      expect(useHubConnectionStore.getState().profiles[0]?.connectionState).toBe('idle')
      expect(useHubConnectionStore.getState().profiles[0]?.accounts).toHaveLength(0)
      expect(getPersistedComposerDraft(seeded2.convKey)).toBe('')
      expect(getConversationReadingPosition(seeded2.convKey)).toBeNull()
      expect(env2.localStorage.allValuesJoined()).not.toContain('重要未发草稿正文')
    })

    it('NV-ROLL-04: 401 REFRESH_COOKIE_MISSING enters reauth_required (NOT revoked) and preserves drafts, readingPositions, and offlineOutbox', async () => {
      installWebBrowserEnv('http://127.0.0.1:18852')
      seedCookieProfile({ refreshTransport: 'cookie' })
      const { scopeKey, convKey } = seedDraftsPositionAndOutbox('hub_18852', 'acct_alice')

      vi.stubGlobal('fetch', async () =>
        jsonResponse({ ok: false, code: 'REFRESH_COOKIE_MISSING', message: 'missing cookie' }, 401)
      )

      expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(false)
      expect(useHubConnectionStore.getState().getActiveProfile()?.connectionState).toBe('reauth_required')
      expect(useHubConnectionStore.getState().getActiveSession()?.authState).toBe('reauth_required')
      expect(useHubConnectionStore.getState().getActiveSession()?.reauthReason).toBe('REFRESH_COOKIE_MISSING')
      expect(useHubConnectionStore.getState().wsStatus).not.toBe('revoked')
      expect(getPersistedComposerDraft(convKey)).toBe('重要未发草稿正文')
      expect(useHubConnectionStore.getState().scopedData[scopeKey]?.offlineOutbox).toHaveLength(2)
    })

    it.each([
      ['NV-ROLL-05 (offline revoked + disabled -> opaque 401 UNAUTHORIZED)', 401, 'UNAUTHORIZED'],
      ['REPLAY_DETECTED', 401, 'REPLAY_DETECTED']
    ])('Branch 2 (%s): purges scopedData, drafts, readingPositions, offlineOutbox and enters revoked (NEVER reauth_required)', async (_label, status, code) => {
      const { localStorage, sessionStorage } = installWebBrowserEnv('http://127.0.0.1:18852')
      seedCookieProfile({ refreshTransport: 'cookie' })
      const { scopeKey, convKey } = seedDraftsPositionAndOutbox('hub_18852', 'acct_alice')

      vi.stubGlobal('fetch', async () => jsonResponse({ ok: false, code, message: 'Authentication failed' }, status))

      expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(false)
      flushComposerDraftsToStorage()
      flushReadingPositionsToStorage()

      expect(useHubConnectionStore.getState().wsStatus).toBe('revoked')
      expect(useHubConnectionStore.getState().profiles[0]?.connectionState).toBe('revoked')
      expect(useHubConnectionStore.getState().getActiveSession()).toBeNull()
      expect(useHubConnectionStore.getState().scopedData[scopeKey]).toBeUndefined()
      expect(getPersistedComposerDraft(convKey)).toBe('')
      expect(getHubComposerDraft(convKey).text).toBe('')
      expect(getConversationReadingPosition(convKey)).toBeNull()
      expect(localStorage.allValuesJoined()).not.toContain('重要未发草稿正文')
      expect(
        readPendingRefreshAttempt({ hubId: 'hub_18852', accountId: 'acct_alice' }, { sessionStorage })
      ).toBeNull()
    })

    it('NV-ISO-02: WS 4401 session.revoked triggers immediate full purge of scopedData, drafts, readingPositions, and offlineOutbox', () => {
      const { localStorage } = installWebBrowserEnv('http://127.0.0.1:18852')
      seedCookieProfile({ refreshTransport: 'cookie' })
      const { scopeKey, convKey } = seedDraftsPositionAndOutbox('hub_18852', 'acct_alice')

      useHubConnectionStore.getState().handleSessionRevoked('hub_18852', 'acct_alice', 'session.revoked')
      flushComposerDraftsToStorage()
      flushReadingPositionsToStorage()

      expect(useHubConnectionStore.getState().wsStatus).toBe('revoked')
      expect(useHubConnectionStore.getState().scopedData[scopeKey]).toBeUndefined()
      expect(getPersistedComposerDraft(convKey)).toBe('')
      expect(getConversationReadingPosition(convKey)).toBeNull()
      expect(localStorage.allValuesJoined()).not.toContain('重要未发草稿正文')
    })

    it.each([
      [403, 'COOKIE_TOSSING_DETECTED'],
      [403, 'CSRF_INVALID'],
      [400, 'INVALID_PROXY_HEADER'],
      [431, 'REQUEST_HEADER_FIELDS_TOO_LARGE']
    ])('does NOT wipe session, drafts, or offlineOutbox on non-destructive security block HTTP %s %s', async (status, code) => {
      const { sessionStorage } = installWebBrowserEnv('http://127.0.0.1:18852')
      seedCookieProfile({ refreshTransport: 'cookie' })
      const { scopeKey, convKey } = seedDraftsPositionAndOutbox('hub_18852', 'acct_alice')

      vi.stubGlobal('fetch', async () => jsonResponse({ ok: false, code, message: 'blocked' }, status))

      expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(false)
      expect(useHubConnectionStore.getState().getActiveProfile()?.connectionState).toBe('connected')
      expect(useHubConnectionStore.getState().getActiveSession()?.authState).toBe('active')
      expect(useHubConnectionStore.getState().wsStatus).not.toBe('revoked')
      expect(getPersistedComposerDraft(convKey)).toBe('重要未发草稿正文')
      expect(useHubConnectionStore.getState().scopedData[scopeKey]?.offlineOutbox).toHaveLength(2)
      expect(
        readPendingRefreshAttempt({ hubId: 'hub_18852', accountId: 'acct_alice' }, { sessionStorage })
      ).toBeNull()
    })

    it('Cookie track + vi.useFakeTimers(): refreshActiveToken auto-reconnects WS without hanging, and WS revocation halts pending reconnect & purges data', async () => {
      const { localStorage } = installWebBrowserEnv('http://127.0.0.1:18852')
      seedCookieProfile({
        refreshTransport: 'cookie',
        accessToken: 'hubacc_cookie_live',
        refreshToken: '',
        csrfToken: 'csrf1.fake.timer.sig',
        accessExpiresAtMs: Date.now() + 10 * 60_000
      })
      const { scopeKey, convKey } = seedDraftsPositionAndOutbox('hub_18852', 'acct_alice')

      vi.useFakeTimers()
      try {
        // 0. Simulate an active session whose WS ticket hit transient 503 (clears any prior manual-close flag)
        vi.stubGlobal('fetch', async () =>
          jsonResponse({ ok: false, code: 'UPSTREAM_503', message: 'busy' }, 503)
        )
        await useHubConnectionStore.getState().connectActiveWs('conv_1')
        expect(useHubConnectionStore.getState().wsStatus).toBe('reconnecting')

        useHubConnectionStore.setState({ wsStatus: 'disconnected', wsManualDisconnected: false })
        const connectSpy = vi
          .spyOn(useHubConnectionStore.getState(), 'connectActiveWs')
          .mockResolvedValue()

        const calls: CapturedFetchCall[] = []
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
          calls.push({
            url: String(input),
            method: (init?.method ?? 'GET').toUpperCase(),
            credentials: init?.credentials,
            headers: normalizeHeaders(init?.headers),
            body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null
          })
          return jsonResponse({
            ok: true,
            cookieRefreshActive: true,
            csrfToken: 'csrf1.fake.timer.sig',
            accessToken: 'hubacc_cookie_refreshed_fake_timer',
            device: makeDeviceGrant()
          })
        })

        // 1. Cookie refresh MUST complete immediately under vi.useFakeTimers() and schedule WS reconnect
        const ok = await useHubConnectionStore.getState().refreshActiveToken()
        expect(ok).toBe(true)
        expect(calls).toHaveLength(1)
        expect(calls[0]!.credentials).toBe('same-origin')
        expect(calls[0]!.body).not.toHaveProperty('refreshToken')
        expect(localStorage.allValuesJoined()).not.toContain('hubacc_cookie_refreshed_fake_timer')
        expect(useHubConnectionStore.getState().wsStatus).toBe('reconnecting')

        await vi.advanceTimersByTimeAsync(200)
        expect(connectSpy).toHaveBeenCalledTimes(1)

        // 2. Schedule another reconnect, then revoke via WS 4401 before timer fires -> timer cancelled & full purge
        connectSpy.mockClear()
        useHubConnectionStore.setState({ wsStatus: 'disconnected', wsManualDisconnected: false })
        expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(true)
        expect(useHubConnectionStore.getState().wsStatus).toBe('reconnecting')

        useHubConnectionStore.getState().handleSessionRevoked('hub_18852', 'acct_alice', 'session.revoked')
        await vi.advanceTimersByTimeAsync(500)
        expect(connectSpy).not.toHaveBeenCalled()
        expect(useHubConnectionStore.getState().wsStatus).toBe('revoked')
        expect(useHubConnectionStore.getState().scopedData[scopeKey]).toBeUndefined()
        flushComposerDraftsToStorage()
        flushReadingPositionsToStorage()
        expect(getPersistedComposerDraft(convKey)).toBe('')
        expect(getConversationReadingPosition(convKey)).toBeNull()
      } finally {
        vi.useRealTimers()
      }
    })
  })
})
