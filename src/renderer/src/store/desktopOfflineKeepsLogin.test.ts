import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { SERVER_NOT_REMOVED, type DesktopServerProfilesBridge } from '@shared/desktopServerBridge'
import { WITHDRAWAL_NOT_SAVED } from '@shared/manageSync'
import { desktopAuthFailure } from '@/services/hubClient'
import {
  DESKTOP_VAULT_TOKEN_SENTINEL,
  LOGIN_NOT_DELETED,
  resetDesktopVaultBridgeStateForTest
} from '@/services/desktopHubVaultBridge'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  resetDesktopVaultHydrationGateForTest,
  useHubConnectionStore,
  type HubServerProfile
} from './hubConnectionStore'

type Failure = { ok: false; statusCode?: number; errorCode: string; errorMessage: string }

const HUB = 'hub_offline'
const ACCOUNT = 'acct_offline'
const SCOPE = makeHubScopeKey(HUB, ACCOUNT)
const noResponse: Failure = { ok: false, errorCode: 'network_error', errorMessage: 'socket hang up' }

const session = (accessExpiresAtMs: number) => ({
  hasSession: true as const,
  namespaceKey: `${HUB}::${ACCOUNT}` as const,
  hubId: HUB,
  accountId: ACCOUNT,
  deviceId: 'dev_1',
  deviceKeyFingerprint: 'fp_1',
  sessionId: 'sess_1',
  accessExpiresAtMs,
  refreshExpiresAtMs: Date.now() + 86_400_000,
  scopes: ['sync:read', 'sync:write'],
  encryptedAtRest: true as const
})

function setup(accessTtlMs: number) {
  const issueWsTicket = vi.fn()
  const refreshSession = vi.fn()
  const clearSession = vi.fn(async () => ({ ok: true, namespaceKey: SCOPE }))
  const remove = vi.fn(async () => ({ ok: true, hubId: HUB, purgedNamespaces: [] }))
  const bridge = {
    remove,
    list: async () => [],
    setActive: async (input: { hubId: string; accountId?: string }) => ({
      ok: true,
      active: { hubId: input.hubId, accountId: input.accountId ?? null, namespaceKey: null }
    }),
    upsert: async () => ({ ok: true }),
    getSessionStatus: async () => session(Date.now() + accessTtlMs),
    getStorageHealth: async () => ({ available: true, isLinuxBasicTextFallback: false }),
    proxyRequest: async () => ({ ...noResponse, statusCode: 0 }),
    abortScope: async () => ({ ok: true, abortedCount: 0 }),
    clearSession,
    refreshSession,
    issueWsTicket,
    connectSocket: async () => undefined,
    onSocketEvent: () => () => undefined,
    onChanged: () => () => undefined
  }
  ;(globalThis as { window?: unknown }).window = {
    electron: { serverProfiles: bridge as unknown as DesktopServerProfilesBridge }
  }
  const profile: HubServerProfile = {
    id: 'srv_offline',
    displayName: 'Offline Hub',
    endpointUrl: 'http://127.0.0.1:19855',
    wsUrl: 'ws://127.0.0.1:19855/api/hub/v1/ws',
    hubId: HUB,
    hubVersion: '0.27.1',
    hubRuntime: 'rust',
    protocolVersion: '1',
    minClientVersion: '0.27.0',
    capabilities: ['conversations-v1'],
    compatibility: null,
    latencyMs: 5,
    serverTimeMs: Date.now(),
    clockOffsetMs: 0,
    tlsEnabled: false,
    userAuthEnabled: true,
    connectionState: 'connected',
    lastError: null,
    lastProbedAtMs: Date.now(),
    accounts: [{
      accountId: ACCOUNT,
      tenantId: 'default',
      ownerId: 'usr_1',
      deviceId: 'dev_1',
      deviceName: 'Desktop',
      deviceKeyFingerprint: 'fp_1',
      sessionId: 'sess_1',
      accessToken: DESKTOP_VAULT_TOKEN_SENTINEL,
      refreshToken: DESKTOP_VAULT_TOKEN_SENTINEL,
      accessExpiresAtMs: Date.now() + accessTtlMs,
      refreshExpiresAtMs: Date.now() + 86_400_000,
      scopes: ['sync:read', 'sync:write'],
      pairedAtMs: Date.now(),
      authMode: 'user_password'
    }]
  }
  useHubConnectionStore.setState({
    profiles: [profile],
    activeProfileId: profile.id,
    activeAccountId: ACCOUNT,
    scopedData: { [SCOPE]: { ...createEmptyScopedHubData(HUB, ACCOUNT), cursorsByConversationId: { conv_1: 'cursor_7' } } },
    wsStatus: 'disconnected',
    wsManualDisconnected: false,
    wsLastRevokeReason: null,
    notice: null
  })
  return { issueWsTicket, refreshSession, clearSession, remove }
}

function expectLoginKept(clearSession: ReturnType<typeof vi.fn>) {
  const st = useHubConnectionStore.getState()
  expect(st.activeAccountId).toBe(ACCOUNT)
  expect(st.profiles[0]?.accounts).toHaveLength(1)
  expect(st.scopedData[SCOPE]?.cursorsByConversationId).toEqual({ conv_1: 'cursor_7' })
  expect(st.wsLastRevokeReason).toBeNull()
  expect(clearSession).not.toHaveBeenCalled()
}

const connect = () => useHubConnectionStore.getState().connectActiveWs()

beforeEach(() => {
  vi.useFakeTimers()
  resetDesktopVaultBridgeStateForTest()
  resetDesktopVaultHydrationGateForTest()
})

afterEach(() => {
  useHubConnectionStore.getState().disconnectActive()
  vi.clearAllTimers()
  vi.useRealTimers()
  delete (globalThis as { window?: unknown }).window
})

describe('desktop: a Hub that does not answer never ends the login', () => {
  const HOUR = 3_600_000
  const EXPIRED = -1000

  it.each(['network_error', 'timeout'])('realtime ticket: %s goes offline and reconnects by itself', async (errorCode) => {
    const { issueWsTicket, refreshSession, clearSession } = setup(HOUR)
    issueWsTicket.mockResolvedValue({ ...noResponse, errorCode })
    await connect()
    expectLoginKept(clearSession)
    expect(useHubConnectionStore.getState().wsStatus).toBe('reconnecting')
    expect(useHubConnectionStore.getState().profiles[0]?.connectionState).toBe('offline')
    expect(refreshSession).not.toHaveBeenCalled()

    issueWsTicket.mockResolvedValue({ ok: true, id: 'sock_1', expiresAtMs: Date.now() + 60_000 })
    const before = issueWsTicket.mock.calls.length
    await vi.advanceTimersByTimeAsync(16_000)
    expect(issueWsTicket.mock.calls.length).toBeGreaterThan(before)
    expectLoginKept(clearSession)
  })

  it.each([502, 503, 504])('gateway %s preserves the account and cursor without refreshing credentials', async statusCode => {
    const { issueWsTicket, refreshSession, clearSession } = setup(HOUR)
    issueWsTicket.mockResolvedValue({ ...noResponse, statusCode, errorCode: 'invalid_json_response' })
    await connect()
    expectLoginKept(clearSession)
    expect(useHubConnectionStore.getState().wsStatus).toBe('reconnecting')
    expect(useHubConnectionStore.getState().profiles[0]?.connectionState).toBe('offline')
    expect(refreshSession).not.toHaveBeenCalled()
  })

  it.each([0, 502, 503, 504])('ignores a spurious DEVICE_REVOKED on transport status %s', async statusCode => {
    const { issueWsTicket, clearSession } = setup(HOUR)
    issueWsTicket.mockResolvedValue({ ...noResponse, statusCode, errorCode: 'DEVICE_REVOKED' })
    await connect()
    expectLoginKept(clearSession)
    expect(useHubConnectionStore.getState().wsStatus).toBe('reconnecting')
  })

  it('token refresh: goes offline, then refreshes and asks for a ticket once the Hub is back', async () => {
    const { issueWsTicket, refreshSession, clearSession } = setup(EXPIRED)
    refreshSession.mockResolvedValue(noResponse)
    await connect()
    expect(refreshSession).toHaveBeenCalled()
    expectLoginKept(clearSession)
    expect(useHubConnectionStore.getState().wsStatus).toBe('reconnecting')
    expect(useHubConnectionStore.getState().profiles[0]?.connectionState).toBe('offline')
    expect(issueWsTicket).not.toHaveBeenCalled()

    refreshSession.mockResolvedValue({ ok: true, session: session(Date.now() + HOUR), user: null })
    issueWsTicket.mockResolvedValue({ ok: true, id: 'sock_1', expiresAtMs: Date.now() + 60_000 })
    await vi.advanceTimersByTimeAsync(16_000)
    expect(issueWsTicket).toHaveBeenCalled()
    expectLoginKept(clearSession)
    expect(useHubConnectionStore.getState().profiles[0]?.connectionState).toBe('connected')
  })

  it.each([
    [401, 'UNAUTHORIZED'],
    [401, 'DEVICE_REVOKED'],
    [403, 'USER_DISABLED'],
    [401, 'REPLAY_DETECTED']
  ])('token refresh: an explicit %s %s still signs out and clears everything', async (statusCode, errorCode) => {
    const { refreshSession, clearSession } = setup(EXPIRED)
    refreshSession.mockResolvedValue({ ok: false, statusCode, errorCode, errorMessage: 'no' })
    await connect()
    const st = useHubConnectionStore.getState()
    expect(st.wsStatus).toBe('revoked')
    expect(st.profiles[0]?.accounts).toEqual([])
    expect(st.scopedData[SCOPE]).toBeUndefined()
    expect(clearSession).toHaveBeenCalled()
  })

  it.each([
    [401, 'DEVICE_REVOKED'],
    [403, 'USER_DISABLED']
  ])('realtime ticket: an explicit %s %s still signs out and clears everything', async (statusCode, errorCode) => {
    const { issueWsTicket, clearSession } = setup(HOUR)
    issueWsTicket.mockResolvedValue({ ok: false, statusCode, errorCode, errorMessage: 'no' })
    await connect()
    const st = useHubConnectionStore.getState()
    expect(st.wsStatus).toBe('revoked')
    expect(st.profiles[0]?.accounts).toEqual([])
    expect(st.scopedData[SCOPE]).toBeUndefined()
    expect(clearSession).toHaveBeenCalled()
  })

  it('realtime ticket: a plain 401 whose refresh gets no answer keeps the login', async () => {
    const { issueWsTicket, refreshSession, clearSession } = setup(HOUR)
    issueWsTicket.mockResolvedValue({ ok: false, statusCode: 401, errorCode: 'UNAUTHORIZED', errorMessage: 'no' })
    refreshSession.mockResolvedValue(noResponse)
    await connect()
    expect(refreshSession).toHaveBeenCalledTimes(1)
    expectLoginKept(clearSession)
  })

  it.each([
    ['logout', WITHDRAWAL_NOT_SAVED, WITHDRAWAL_NOT_SAVED], ['logout', 'EACCES', LOGIN_NOT_DELETED],
    ['remove', WITHDRAWAL_NOT_SAVED, WITHDRAWAL_NOT_SAVED], ['remove', 'EACCES', LOGIN_NOT_DELETED]
  ])('%s: everything stays, with the reason, until the main process has deleted the login (%s)', async (action, error, text) => {
    const { clearSession, remove } = setup(HOUR)
    const failing = (action === 'logout' ? clearSession : remove) as Mock<() => Promise<unknown>>
    failing.mockRejectedValueOnce(new Error(`Error invoking remote method 'x': Error: ${error}`))
    const act = () => action === 'logout'
      ? useHubConnectionStore.getState().logoutCurrentUser()
      : useHubConnectionStore.getState().removeProfile('srv_offline')
    expect(await act()).toBe(false)
    const kept = useHubConnectionStore.getState()
    expect(kept.profiles[0]?.accounts).toHaveLength(1)
    expect(kept).toMatchObject({ activeAccountId: ACCOUNT, activeProfileId: 'srv_offline' })
    expect(kept.scopedData[SCOPE]?.cursorsByConversationId).toEqual({ conv_1: 'cursor_7' })
    expect(kept.notice).toMatchObject({ kind: 'error', text })

    // Not cleared either while the answer is still on its way.
    let finish: () => void = () => undefined
    failing.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ ok: true }) }))
    const again = act()
    await vi.waitFor(() => expect(failing).toHaveBeenCalledTimes(2))
    expect(useHubConnectionStore.getState().profiles[0]?.accounts).toHaveLength(1)
    finish()
    await again
    expect(useHubConnectionStore.getState().getActiveSession()).toBeNull()
    expect(useHubConnectionStore.getState().profiles).toHaveLength(action === 'logout' ? 1 : 0)
  })

  it('remove: says that only the server is left when just its logins could be deleted', async () => {
    const { remove } = setup(HOUR)
    remove.mockRejectedValueOnce(new Error(`Error invoking remote method 'x': Error: ${SERVER_NOT_REMOVED}`))
    expect(await useHubConnectionStore.getState().removeProfile('srv_offline')).toBe(false)
    const st = useHubConnectionStore.getState()
    expect(st).toMatchObject({ activeProfileId: 'srv_offline', activeAccountId: null })
    expect(st.scopedData[SCOPE]).toBeUndefined()
    expect(st.profiles).toMatchObject([{ id: 'srv_offline', accounts: [], lastError: SERVER_NOT_REMOVED }])
    expect(st.notice).toMatchObject({ kind: 'error', text: SERVER_NOT_REMOVED })

    expect(await st.removeProfile('srv_offline')).toBe(true)
    expect(useHubConnectionStore.getState()).toMatchObject({ profiles: [], activeProfileId: null })
  })

  it('a login ended by the Hub: says that it is still stored here until it is deleted, and can retry', async () => {
    const { clearSession } = setup(HOUR)
    let fail: () => void = () => undefined
    clearSession.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('EACCES')) }))
    const left = () => useHubConnectionStore.getState().profiles[0]
    useHubConnectionStore.getState().handleSessionRevoked(HUB, ACCOUNT, 'device_revoked')
    // Cleared at once, without claiming what is not known yet.
    expect(useHubConnectionStore.getState()).toMatchObject({ wsStatus: 'revoked', activeAccountId: null })
    expect(useHubConnectionStore.getState().scopedData[SCOPE]).toBeUndefined()
    expect(left()).toMatchObject({ accounts: [], undeletedLogins: [ACCOUNT] })
    expect(left()?.lastError).toContain('设备授权已被撤销')
    expect(left()?.lastError).not.toContain('凭据')
    expect(useHubConnectionStore.getState().notice?.text).not.toContain('令牌')

    fail()
    await vi.waitFor(() => expect(useHubConnectionStore.getState().notice?.kind).toBe('error'))
    expect(useHubConnectionStore.getState().notice?.text).toContain('重试删除')
    expect(left()?.undeletedLogins).toEqual([ACCOUNT])

    expect(await useHubConnectionStore.getState().deleteEndedLogins('srv_offline')).toBe(true)
    expect(clearSession).toHaveBeenCalledTimes(2)
    expect(left()?.undeletedLogins).toBeUndefined()
  })

  it('never deletes a newer login of the same account', async () => {
    const { clearSession } = setup(HOUR)
    useHubConnectionStore.setState((st) => ({ profiles: st.profiles.map((p) => ({ ...p, undeletedLogins: [ACCOUNT] })) }))
    expect(await useHubConnectionStore.getState().deleteEndedLogins('srv_offline')).toBe(true)
    expect(clearSession).not.toHaveBeenCalled()
    expect(useHubConnectionStore.getState().profiles[0]).toMatchObject({ undeletedLogins: undefined, accounts: [{ accountId: ACCOUNT }] })
  })

  it('keeps the status the Hub sent and names other local failures as they are', () => {
    expect(desktopAuthFailure({ statusCode: 401, errorCode: 'UNAUTHORIZED', errorMessage: '' })).toMatchObject({ status: 401, code: 'UNAUTHORIZED' })
    expect(desktopAuthFailure({ errorCode: 'cert_pin_mismatch', errorMessage: '' })).toMatchObject({ status: 0, code: 'cert_pin_mismatch' })
    expect(desktopAuthFailure({ errorCode: 'aborted', errorMessage: '' })).toMatchObject({ status: 0, code: 'aborted' })
  })
})
