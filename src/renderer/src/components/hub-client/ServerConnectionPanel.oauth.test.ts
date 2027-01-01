import { FakeEvent, changeInputValue, clickNode, findByTestId, testDoc } from '@/components/hub/_testDom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { defaultHubAdminClient } from '@/services/hubAdminClient'
import { useHubConnectionStore, type HubServerProfile } from '@/store/hubConnectionStore'
import { ServerConnectionPanel } from './ServerConnectionPanel'

const initial = useHubConnectionStore.getState()
afterEach(() => {
  vi.restoreAllMocks()
  useHubConnectionStore.setState(initial, true)
  Reflect.deleteProperty(window, 'desktopHubOAuth')
  Reflect.deleteProperty(window, 'api')
})

it.each(['disabled', 'fallback', 'denied', 'enabled'])('desktop login button follows Hub policy (%s)', async mode => {
  const profile = {
    id: 'local', hubId: 'alpha', endpointUrl: 'https://hub.example.invalid', displayName: 'Alpha',
    userAuthEnabled: true, accounts: [], clockOffsetMs: 0, connectionState: 'disconnected'
  } as unknown as HubServerProfile
  const device = {
    accountId: 'acct', sessionId: 'session', deviceId: 'dev', deviceName: 'Mock', ownerId: 'owner',
    tenantId: 'tenant', scopes: [], accessExpiresAtMs: Date.now() + 600000, refreshExpiresAtMs: Date.now() + 800000
  }
  const start = vi.fn().mockResolvedValue(mode === 'denied' ? { ok: false, errorCode: 'INVITATION_REQUIRED' } : {
    ok: true, device, session: { ...device, hubId: 'alpha', hasSession: true, encryptedAtRest: true }
  })
  Object.assign(window, {
    desktopHubOAuth: { start },
    api: { serverProfiles: { upsert: async () => ({ ok: true }), setActive: async () => ({ ok: true }) } }
  })
  vi.spyOn(defaultHubAdminClient, 'fetchAuthMethods').mockResolvedValue({
    passwordEnabled: true, oauthEnabled: mode !== 'disabled', oauthProviders: mode === 'disabled' ? [] : ['github'],
    registrationPolicy: 'closed', selfRegistrationEnabled: false, source: mode === 'fallback' ? 'health_fallback' : 'auth_methods'
  })
  const connected = vi.fn()
  const connectActiveWs = vi.fn(async () => {})
  useHubConnectionStore.setState({
    profiles: [profile], probeProfile: async () => ({ ok: true }), syncActiveHub: async () => {}, connectActiveWs
  })
  const el = testDoc.createElement('div')
  testDoc.body.appendChild(el)
  const root = createRoot(el as unknown as Element)
  try {
    await act(async () => root.render(createElement(ServerConnectionPanel, { onConnected: connected })))
    await act(async () => clickNode(findByTestId(el, 'open-pair-server-alpha')))
    const button = findByTestId(el, 'oauth-login-btn-github')
    if (mode === 'disabled' || mode === 'fallback') {
      expect(button).toBeFalsy()
      expect(start).not.toHaveBeenCalled()
    } else {
      await act(async () => clickNode(button))
      expect(start).toHaveBeenCalledExactlyOnceWith('alpha', 'github')
    }
    expect(connected).toHaveBeenCalledTimes(mode === 'enabled' ? 1 : 0)
    expect(connectActiveWs).toHaveBeenCalledTimes(mode === 'enabled' ? 1 : 0)
  } finally {
    act(() => root.unmount())
    testDoc.body.removeChild(el)
  }
})

it('offers to delete a login again that the Hub ended but this computer still stores', async () => {
  const deleteEndedLogins = vi.fn(async () => true)
  useHubConnectionStore.setState({
    deleteEndedLogins,
    profiles: [{
      id: 'ended', hubId: 'ended-hub', endpointUrl: 'https://ended.example.invalid', displayName: 'Ended',
      accounts: [], undeletedLogins: [{ accountId: 'acct', deviceId: 'dev' }], clockOffsetMs: 0, connectionState: 'revoked'
    } as unknown as HubServerProfile]
  })
  const el = testDoc.createElement('div')
  testDoc.body.appendChild(el)
  const root = createRoot(el as unknown as Element)
  try {
    await act(async () => root.render(createElement(ServerConnectionPanel, {})))
    expect(findByTestId(el, 'undeleted-login-ended-hub')?.textContent).toContain('还没有删除')
    await act(async () => clickNode(findByTestId(el, 'retry-delete-login-ended-hub')))
    expect(deleteEndedLogins).toHaveBeenCalledExactlyOnceWith('ended')
  } finally {
    act(() => root.unmount())
    testDoc.body.removeChild(el)
  }
})

it('keeps desktop WS and sync locked until the authenticated password change succeeds', async () => {
  const profile = {
    id: 'temporary', hubId: 'temp-hub', endpointUrl: 'https://temporary.example.invalid',
    displayName: 'Temporary', userAuthEnabled: true, accounts: [], clockOffsetMs: 0,
    connectionState: 'disconnected'
  } as unknown as HubServerProfile
  const device = {
    accountId: 'temporary-account', sessionId: 'session', deviceId: 'device', ownerId: 'owner',
    tenantId: 'tenant', deviceName: 'test', scopes: [], accessExpiresAtMs: Date.now() + 600000,
    refreshExpiresAtMs: Date.now() + 800000
  }
  let changed = false
  const start = vi.fn()
  const proxyRequest = vi.fn(async (request: { path: string }) => {
    if (request.path === '/api/hub/v1/auth/methods') {
      return { ok: true, data: { oauthProviders: ['github'] } }
    }
    if (request.path === '/api/hub/v1/auth/login') {
      return { ok: true, data: { device, mustChangePassword: true }, sessionUpdated: { hasSession: true } }
    }
    if (request.path === '/api/hub/v1/auth/password/change' && changed) {
      return { ok: true, data: { ok: true } }
    }
    return { ok: false, statusCode: 403, errorCode: 'MUST_CHANGE_PASSWORD' }
  })
  Object.assign(window, {
    desktopHubOAuth: { start },
    api: { serverProfiles: {
      proxyRequest,
      getStorageHealth: async () => ({ available: true }),
      upsert: async () => ({ ok: true }),
      setActive: async (active: unknown) => ({ ok: true, active })
    } }
  })
  const syncActiveHub = vi.fn(async () => {})
  const connectActiveWs = vi.fn(async () => {})
  const onConnected = vi.fn()
  useHubConnectionStore.setState({
    profiles: [profile], probeProfile: async () => ({ ok: true }), syncActiveHub, connectActiveWs
  })
  const el = testDoc.createElement('div')
  testDoc.body.appendChild(el)
  const root = createRoot(el as unknown as Element)
  const submit = async (id: string) => act(async () => {
    findByTestId(el, id)?.dispatchEvent(new FakeEvent('submit', { bubbles: true }))
  })
  try {
    await act(async () => root.render(createElement(ServerConnectionPanel, { onConnected })))
    await act(async () => clickNode(findByTestId(el, 'open-pair-server-temp-hub')))
    act(() => {
      changeInputValue(findByTestId(el, 'auth-username-input'), 'temporary@example.invalid')
      changeInputValue(findByTestId(el, 'auth-password-input'), 'SyntheticTemp!12')
    })
    await submit('user-login-form')
    expect(findByTestId(el, 'force-change-password-gate')).toBeTruthy()
    expect(findByTestId(el, 'oauth-login-btn-github')).toBeFalsy()
    act(() => {
      changeInputValue(findByTestId(el, 'force-new-password-input'), 'SyntheticChanged!23')
      changeInputValue(findByTestId(el, 'force-confirm-password-input'), 'SyntheticChanged!23')
    })
    await submit('force-change-password-form')
    expect(proxyRequest).toHaveBeenCalledWith(expect.objectContaining({
      path: '/api/hub/v1/auth/password/change', requireAuth: true,
      hubId: profile.hubId, accountId: device.accountId
    }))
    expect(findByTestId(el, 'force-change-password-gate')).toBeTruthy()
    expect(syncActiveHub).not.toHaveBeenCalled()
    expect(connectActiveWs).not.toHaveBeenCalled()
    expect(onConnected).not.toHaveBeenCalled()
    changed = true
    await submit('force-change-password-form')
    expect(syncActiveHub).toHaveBeenCalledOnce()
    expect(connectActiveWs).toHaveBeenCalledOnce()
    expect(onConnected).toHaveBeenCalledOnce()
    expect(start).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
    testDoc.body.removeChild(el)
  }
})

it.each(['USER_DISABLED', 'DEVICE_REVOKED', '4401'])(
  'waits for the persisted OAuth selection and stops without refresh or reconnect on %s',
  async reason => {
    const ref = { hubId: 'ws-hub', accountId: 'ws-account' }
    const profile = {
      id: 'ws', hubId: ref.hubId, endpointUrl: 'https://ws.example.invalid', displayName: 'WS',
      wsUrl: 'wss://ws.example.invalid/api/hub/v1/ws', userAuthEnabled: true, accounts: [],
      clockOffsetMs: 0, connectionState: 'disconnected'
    } as unknown as HubServerProfile
    const device = {
      accountId: ref.accountId, deviceId: 'dev', sessionId: 'new', scopes: [],
      deviceKeyFingerprint: 'fp', accessExpiresAtMs: Date.now() + 600000, refreshExpiresAtMs: Date.now() + 800000
    }
    const session = { ...ref, ...device, hasSession: true, encryptedAtRest: true }
    let acknowledge!: () => void
    const written = new Promise<void>(resolve => { acknowledge = resolve })
    const setActive = vi.fn(async active => {
      await written
      return { ok: true, active }
    })
    let emit!: (event: { id: string; code: number }) => void
    const issueWsTicket = vi.fn(async () => reason === '4401'
      ? { ok: true, id: 'native' }
      : { ok: false, statusCode: 401, errorCode: reason, errorMessage: 'revoked' })
    const socket = vi.fn(async () => true)
    const refreshSession = vi.fn(async () => ({ ok: false }))
    const deleteEndedLogin = vi.fn(async () => ({ ok: true, replaced: false }))
    const serverProfiles = {
      setActive, issueWsTicket, socket, deleteEndedLogin, refreshSession,
      upsert: async () => ({ ok: true }), getStorageHealth: async () => ({ available: true }),
      getSessionStatus: async () => session, abortScope: async () => ({}),
      onSocketEvent: (fn: typeof emit) => { emit = fn; return () => {} }
    }
    const browserSocket = vi.fn()
    vi.stubGlobal('WebSocket', Object.assign(browserSocket, { CONNECTING: 0, OPEN: 1 }))
    Object.assign(window, {
      api: { serverProfiles },
      desktopHubOAuth: { start: async () => ({ ok: true, device, session }) }
    })
    useHubConnectionStore.setState({
      profiles: [profile], probeProfile: async () => ({ ok: true }), syncActiveHub: async () => {}
    })
    try {
      const login = useHubConnectionStore.getState().signIn(profile.id, {
        hubId: ref.hubId, provider: 'github', signal: new AbortController().signal, endpointUrl: profile.endpointUrl
      })
      await vi.waitFor(() => expect(setActive).toHaveBeenCalledWith(ref))
      expect(issueWsTicket).not.toHaveBeenCalled()
      acknowledge()
      const result = await login
      expect(issueWsTicket).toHaveBeenCalledWith(ref)
      expect(result.ok).toBe(reason === '4401')
      if (reason === '4401') {
        expect(socket).toHaveBeenCalledWith(expect.objectContaining({ action: 'open', id: 'native' }))
        emit({ id: 'native', code: 4401 })
      } else {
        expect(socket).not.toHaveBeenCalled()
      }
      expect(deleteEndedLogin).toHaveBeenCalledExactlyOnceWith({ ...ref, deviceId: 'dev' })
      expect(useHubConnectionStore.getState().wsStatus).toBe('revoked')
      expect(useHubConnectionStore.getState().getActiveSession()).toBeNull()
      expect(refreshSession).not.toHaveBeenCalled()
      expect(issueWsTicket).toHaveBeenCalledOnce()
      expect(browserSocket).not.toHaveBeenCalled()
    } finally {
      acknowledge()
      vi.unstubAllGlobals()
    }
  }
)
