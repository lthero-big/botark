import { clickNode, findByTestId, testDoc } from '@/components/hub/_testDom'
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
