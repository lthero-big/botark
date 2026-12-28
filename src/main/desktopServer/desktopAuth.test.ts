import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DesktopHubProxyService } from './hubProxyService'
import { DesktopServerProfileStore } from './serverProfileStore'
import { sendSecureHubJsonRequest } from './hubTransport'

const open = vi.hoisted(() => vi.fn<(url: string) => Promise<void>>())
vi.mock('electron', () => ({ shell: { openExternal: open }, app: { getLocale: () => 'en' } }))
vi.mock('./hubTransport', async (original) => ({
  ...(await original<typeof import('./hubTransport')>()),
  sendSecureHubJsonRequest: vi.fn()
}))

const send = vi.mocked(sendSecureHubJsonRequest)
const hubId = 'synthetic'
const ref = { hubId, accountId: 'acct-test' }
const login = {
  kind: 'login',
  username: 'test@example.invalid',
  password: 'mock-password',
  deviceName: 'mock'
} as const
const invite = {
  kind: 'register',
  email: login.username,
  password: login.password,
  inviteToken: 'mock-invite'
} as const
const device = {
  accountId: ref.accountId,
  deviceId: 'dev_test', tenantId: 'tenant', ownerId: 'owner',
  sessionId: 'session',
  deviceKeyFingerprint: 'fp'
}
const tokens = {
  accessToken: 'mock-access',
  refreshToken: 'mock-refresh',
  signingKeyBase64Url: 'mock-signing'
}
const encrypted = vi.fn(async (value: string) => Buffer.from('mock:' + value))
let dir: string
let store: DesktopServerProfileStore
let proxy: DesktopHubProxyService
let controller: AbortController
let available: boolean

function respond(body: Record<string, unknown>, statusCode = 200): void {
  send.mockResolvedValue({ latencyMs: 1, statusCode, body, contentType: 'application/json' })
}

beforeEach(async () => {
  vi.resetAllMocks()
  open.mockResolvedValue(undefined)
  available = true
  controller = new AbortController()
  dir = mkdtempSync(join(tmpdir(), 'auth-mock-'))
  store = new DesktopServerProfileStore({
    userDataDir: dir,
    safeStorage: {
      isEncryptionAvailable: () => available,
      isAsyncEncryptionAvailable: async () => available,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptStringAsync: encrypted,
      decryptStringAsync: async (buf) => ({ result: buf.toString().slice(5), shouldReEncrypt: false })
    }
  })
  proxy = new DesktopHubProxyService({ store })
  await store.upsertProfile({ hubId, displayName: 'Mock', endpointUrl: 'https://hub.example.invalid' })
  respond({ ok: true, hubId, device, ...tokens, debug: 'mock-untrusted' })
})

afterEach(() => {
  controller.abort()
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

async function begin(invite?: string) {
  send.mockClear()
  send.mockResolvedValueOnce({
    latencyMs: 1, statusCode: 200, contentType: 'application/json',
    body: { ok: true, oauthProviders: ['github'] }
  })
  const result = proxy.startDesktopOAuth(hubId, 'github', controller.signal, invite)
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce())
  expect(send.mock.calls[0][0]).toMatchObject({ method: 'GET', path: '/api/hub/v1/auth/methods' })
  send.mockClear()
  const start = new URL(open.mock.calls[0][0])
  expect(start.searchParams.get('invite')).toBe(invite ?? null)
  expect(start.origin + start.pathname).toBe('https://hub.example.invalid/api/hub/v1/auth/oauth/github/start')
  const callback = new URL(start.searchParams.get('redirect_uri')!)
  expect(callback.hostname).toBe('127.0.0.1')
  expect(Number(callback.port)).toBeGreaterThan(0)
  expect(callback.pathname).toBe('/botark-oauth/callback')
  callback.searchParams.set('app_state', start.searchParams.get('app_state')!)
  callback.searchParams.set('exchange_code', 'mock-code')
  return { callback, start, result }
}

it.each(['INVITATION_REQUIRED', 'INVITE_INVALID', 'INVITE_EXPIRED'])('passes invite and preserves %s', async code => {
  const { callback, result } = await begin('hubinv_test')
  callback.searchParams.delete('exchange_code')
  callback.searchParams.set('auth_error', code)
  await fetch(callback)
  expect(await result).toEqual({ ok: false, errorCode: code })
})

it('rejects invalid callbacks then exchanges once with the S256 proof and stores secrets only in main', async () => {
  const { callback, start, result } = await begin()
  expect(start.searchParams.has('app_code_verifier')).toBe(false)
  const wrong = new URL(callback)
  wrong.searchParams.set('app_state', 'wrong')
  for (const url of [
    wrong.href,
    callback.href + '&exchange_code=duplicate',
    callback.href.replace('/callback', '/other'),
    callback.origin + callback.pathname
  ]) {
    expect((await fetch(url)).status).toBe(400)
  }
  expect((await fetch(callback, { method: 'POST' })).status).toBe(400)
  expect(send).not.toHaveBeenCalled()
  const response = await fetch(callback)
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.text()).toBe('<p>Return to BotArk.</p>')
  const view = await result
  expect(view).toMatchObject({ ok: true, session: { ...ref, encryptedAtRest: true } })
  expect(JSON.stringify(view)).not.toContain('mock-')
  await expect(fetch(callback)).rejects.toThrow()
  expect(send).toHaveBeenCalledOnce()
  const request = send.mock.calls[0][0]
  expect(request).toMatchObject({
    method: 'POST',
    path: '/api/hub/v1/auth/oauth/exchange',
    jsonBody: { exchange_code: 'mock-code' }
  })
  const proof = String(request.jsonBody?.app_code_verifier)
  expect(createHash('sha256').update(proof).digest('base64url')).toBe(
    start.searchParams.get('app_code_challenge')
  )
  expect(encrypted).toHaveBeenCalled()
  expect(await store.readSessionSecretForMain(ref)).toMatchObject(tokens)
})

it.each(['OAUTH_TIMEOUT', 'OAUTH_CANCELLED'])('closes the socket on %s', async (errorCode) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { result, callback } = await begin()
  if (errorCode === 'OAUTH_TIMEOUT') vi.advanceTimersByTime(300_000)
  else controller.abort()
  vi.useRealTimers()
  expect(await result).toEqual({ ok: false, errorCode })
  await expect(fetch(callback)).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
})

it('rejects generic IPC exchange and fails closed before sending login without secure storage', async () => {
  expect(
    await proxy.executeProxyRequest({ hubId, method: 'POST', path: '/api/hub/v1/auth/oauth/exchange' })
  ).toMatchObject({ statusCode: 403 })
  available = false
  expect(await proxy.submitDesktopAuth(hubId, login)).toEqual({
    ok: false,
    errorCode: 'safe_storage_unavailable'
  })
  expect(send).not.toHaveBeenCalled()
})

it.each(['OAUTH_DISABLED', 'ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED', 'INVITATION_REQUIRED', 'USER_DISABLED'])(
  'limits exchange errors to %s',
  async (code) => {
    respond({ ok: false, code, message: 'mock-secret', details: tokens }, 403)
    const { result, callback } = await begin()
    await fetch(callback)
    expect(await result).toEqual({ ok: false, errorCode: code })
    expect(encrypted).not.toHaveBeenCalled()
  }
)

it('registers by invitation without forwarding the response, then logs in and clears only this account', async () => {
  const legacy = { hubId, accountId: 'legacy' }
  await store.saveSessionCredential({
    ...device,
    ...legacy,
    accessToken: 'legacy-access',
    accessExpiresAtMs: Date.now() + 60000,
    scopes: []
  })
  respond({ ok: true, user: { email: invite.email }, inviteToken: invite.inviteToken }, 201)
  expect(await proxy.submitDesktopAuth(hubId, invite)).toEqual({ ok: true })
  expect(send.mock.calls[0][0]).toMatchObject({
    path: '/api/hub/v1/auth/register',
    jsonBody: { inviteToken: invite.inviteToken }
  })
  respond({ ok: true, device, ...tokens })
  const view = await proxy.submitDesktopAuth(hubId, login)
  expect(view).toMatchObject({ ok: true, session: ref })
  expect(JSON.stringify(view)).not.toContain('mock-')
  respond({ ok: true, loggedOut: true })
  expect(await proxy.submitDesktopAuth(hubId, { kind: 'logout', accountId: ref.accountId })).toEqual({
    ok: true
  })
  expect(send.mock.calls[2][0]).toMatchObject({
    path: '/api/hub/v1/auth/logout',
    headers: { Authorization: 'Bearer mock-access' }
  })
  expect(await store.readSessionSecretForMain(ref)).toBeFalsy()
  expect(await store.readSessionSecretForMain(legacy)).toMatchObject({ accessToken: 'legacy-access' })
})

it.each(['INVITE_INVALID', 'INVITE_EXPIRED', 'INVITE_REVOKED', 'INVITE_EXHAUSTED'])(
  'preserves existing credentials on %s',
  async (code) => {
    await proxy.submitDesktopAuth(hubId, login)
    respond({ ok: false, code, message: invite.inviteToken }, 403)
    expect(await proxy.submitDesktopAuth(hubId, invite)).toEqual({ ok: false, errorCode: code })
    expect(await store.readSessionSecretForMain(ref)).toMatchObject(tokens)
  }
)

it.each([4401, 'USER_DISABLED'])('clears only the matching session on %s', async (reason) => {
  await proxy.submitDesktopAuth(hubId, login)
  await proxy.handleDesktopRevocation(ref, 'stale', reason)
  expect(await store.readSessionSecretForMain(ref)).toMatchObject(tokens)
  await proxy.handleDesktopRevocation(ref, device.sessionId, reason)
  expect(await store.readSessionSecretForMain(ref)).toBeNull()
})

it('rejects unknown callback errors without forwarding arbitrary strings', async () => {
  const { result, callback } = await begin()
  callback.searchParams.delete('exchange_code')
  callback.searchParams.set('error', 'mock-secret')
  await fetch(callback)
  expect(await result).toEqual({ ok: false, errorCode: 'AUTH_FAILED' })
  expect(send).not.toHaveBeenCalled()
})

it('does not exchange against a changed profile', async () => {
  const { result, callback } = await begin()
  await store.upsertProfile({ hubId, displayName: 'Changed', endpointUrl: 'https://other.example.invalid' })
  await fetch(callback)
  expect(await result).toMatchObject({ ok: false })
  expect(send).not.toHaveBeenCalled()
})

it('closes on browser launch failure and exposes no raw exception', async () => {
  open.mockRejectedValue(new Error('mock-secret'))
  const { result, callback } = await begin()
  expect(await result).toEqual({ ok: false, errorCode: 'OAUTH_OPEN_FAILED' })
  await expect(fetch(callback)).rejects.toThrow()
})

it('rejects incomplete exchange before overwriting an existing session', async () => {
  await proxy.submitDesktopAuth(hubId, login)
  respond({ device, accessToken: 'replacement' })
  const { result, callback } = await begin()
  await fetch(callback)
  expect(await result).toEqual({ ok: false, errorCode: 'AUTH_FAILED' })
  expect(await store.readSessionSecretForMain(ref)).toMatchObject(tokens)
})

it('keeps external login closed on a 723 Hub without enabled providers', async () => {
  respond({ ok: true, oauthProviders: [] })
  expect(await proxy.startDesktopOAuth(hubId, 'github', controller.signal)).toEqual({
    ok: false, errorCode: 'OAUTH_DISABLED'
  })
  expect(open).not.toHaveBeenCalled()
  expect(send).toHaveBeenCalledOnce()
})

const invitePath = '/api/hub/v1/auth/invites/hubinv_' + 'a'.repeat(43)

it('previews and activates a 723 invite through the public JSON bridge without leaking credentials', async () => {
  respond({ ok: true, valid: true, oauthProviders: [] })
  const preview = await proxy.executeProxyRequest({ hubId, method: 'GET', path: invitePath, requireAuth: false })
  expect(preview.data?.valid).toBe(true)
  respond({ ok: true, device, ...tokens, credential: 'mock-credential' })
  const result = await proxy.executeProxyRequest({
    hubId, method: 'POST', path: invitePath + '/activate', requireAuth: false,
    body: { email: invite.email, password: invite.password }
  })
  expect(result.sessionUpdated).toMatchObject(ref)
  expect(result.data?.accessToken).toBe('__botark_desktop_safe_storage__')
  expect(JSON.stringify(result)).not.toContain('mock-')
  expect(await store.readSessionSecretForMain(ref)).toMatchObject(tokens)
})

it('rejects binary session responses and malformed public paths before network access', async () => {
  for (const path of [invitePath + '/activate', '/api/hub/v1/auth/login']) {
    expect((await proxy.executeProxyRequest({
      hubId, method: 'POST', path, requireAuth: false, responseType: 'binary'
    })).ok).toBe(false)
  }
  for (const path of [invitePath + '/extra', invitePath + '?debug=1', '/api/hub/v1/auth/methods']) {
    expect((await proxy.executeProxyRequest({ hubId, method: 'POST', path, requireAuth: false })).ok).toBe(false)
  }
  expect(send).not.toHaveBeenCalled()
})

it.each(['USER_DISABLED', 'DEVICE_REVOKED', 4401])('invalidates only the requesting scope on %s', async reason => {
  await store.upsertProfile({ hubId: 'other', displayName: 'Other', endpointUrl: 'https://other.invalid' })
  const otherDevice = { ...device, deviceId: 'dev_other', sessionId: 'other-session', deviceKeyFingerprint: 'fp-other' }
  const otherTokens = { ...tokens, accessToken: 'mock-other-access' }
  respond({ ok: true, device: otherDevice, ...otherTokens })
  expect(await proxy.submitDesktopAuth('other', login)).toMatchObject({
    ok: true, session: { hubId: 'other', deviceId: otherDevice.deviceId }
  })
  respond({ ok: true, device, ...tokens })
  expect(await proxy.submitDesktopAuth(hubId, login)).toMatchObject({
    ok: true, session: { hubId, deviceId: device.deviceId }
  })
  const neighbor = { ...ref, accountId: 'neighbor' }
  await store.saveSessionCredential({
    ...device, ...neighbor, deviceId: 'neighbor-device', accessToken: 'neighbor-secret',
    accessExpiresAtMs: Date.now() + 60000, scopes: []
  })
  send.mockClear()
  if (typeof reason === 'number') {
    await proxy.handleDesktopRevocation(ref, device.sessionId, reason)
    expect(send).not.toHaveBeenCalled()
  } else {
    respond({ ok: false, code: reason }, 401)
    const result = await proxy.executeProxyRequest({ ...ref, method: 'GET', path: '/api/hub/v1/auth/me' })
    expect(result.errorCode).toBe(reason)
    expect(send).toHaveBeenCalledOnce()
  }
  expect(await store.readSessionSecretForMain(neighbor)).toMatchObject({ accessToken: 'neighbor-secret' })
  expect(await store.readSessionSecretForMain(ref)).toBeNull()
  expect(await store.readSessionSecretForMain({ ...ref, hubId: 'other' })).toMatchObject(otherTokens)
})

it('accepts the Rust auth_error redirect and sends an explicit S256 method', async () => {
  const { callback, start, result } = await begin()
  expect(start.searchParams.get('appCodeChallengeMethod')).toBe('S256')
  callback.searchParams.delete('exchange_code')
  callback.searchParams.set('auth_error', 'INVITATION_REQUIRED')
  await fetch(callback)
  expect(await result).toEqual({ ok: false, errorCode: 'INVITATION_REQUIRED' })
  expect(send).not.toHaveBeenCalled()
})

it.each([{ mustChangePassword: true }, { hubId: 'unrelated' }, { user: { disabled: true } }, { user: { status: 'pending' } }])('rejects restricted or misdirected grants %o', async extra => {
  respond({ ok: true, hubId, device, ...tokens, ...extra })
  const { callback, result } = await begin()
  await fetch(callback)
  expect(await result).toMatchObject({ ok: false })
  expect(encrypted).not.toHaveBeenCalled()
})

it.each(['VERIFIED_EMAIL_REQUIRED', 'OAUTH_STATE_INVALID', 'RATE_LIMITED'])(
  'preserves allowlisted callback and exchange error code %s',
  async (code) => {
    const { callback, result } = await begin()
    callback.searchParams.delete('exchange_code')
    callback.searchParams.set('auth_error', code)
    await fetch(callback)
    expect(await result).toEqual({ ok: false, errorCode: code })
    expect(send).not.toHaveBeenCalled()

    open.mockClear()
    respond({ ok: false, code, message: 'mock-detail' }, 403)
    const exchangeCase = await begin()
    await fetch(exchangeCase.callback)
    expect(await exchangeCase.result).toEqual({ ok: false, errorCode: code })
  }
)

it('keeps desktopOAuth strictly https by default and limits isolated http exclusively to explicit loopback hosts', async () => {
  const { desktopOAuth } = await import('./desktopAuth')
  const exchange = vi.fn(async () => ({ ok: true as const }))

  // Default (production): rejects loopback HTTP fail-closed
  expect(await desktopOAuth('http://127.0.0.1:18852', 'github', controller.signal, exchange)).toEqual({
    ok: false,
    errorCode: 'AUTH_FAILED'
  })
  expect(await desktopOAuth('http://localhost:18852', 'github', controller.signal, exchange)).toEqual({
    ok: false,
    errorCode: 'AUTH_FAILED'
  })

  // Even with allowIsolatedLoopback: true, non-loopback HTTP & embedded credentials remain strictly rejected
  for (const forbiddenOrigin of [
    'http://192.168.1.152:18852',
    'http://0.0.0.0:18852',
    'http://hub.example.invalid',
    'http://user:pass@127.0.0.1:18852'
  ]) {
    expect(
      await desktopOAuth(forbiddenOrigin, 'github', controller.signal, exchange, {
        allowIsolatedLoopback: true
      })
    ).toEqual({ ok: false, errorCode: 'AUTH_FAILED' })
  }
  expect(open).not.toHaveBeenCalled()

  // With explicit allowIsolatedLoopback: true on 127.0.0.1, opens RFC 8252 loopback flow
  const loopbackFlow = desktopOAuth('http://127.0.0.1:18852', 'github', controller.signal, exchange, {
    allowIsolatedLoopback: true
  })
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce())
  const start = new URL(open.mock.calls[0][0])
  expect(start.origin + start.pathname).toBe('http://127.0.0.1:18852/api/hub/v1/auth/oauth/github/start')
  const cb = new URL(start.searchParams.get('redirect_uri')!)
  cb.searchParams.set('app_state', start.searchParams.get('app_state')!)
  cb.searchParams.set('exchange_code', 'loopback-code')
  await fetch(cb)
  expect(await loopbackFlow).toEqual({ ok: true })
  expect(exchange).toHaveBeenCalledOnce()
})
