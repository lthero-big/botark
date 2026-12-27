import { afterEach, expect, it, vi } from 'vitest'
import { connectHubWebSocket, loginWithDesktopOAuth } from './hubClient'
import { DESKTOP_VAULT_TOKEN_SENTINEL } from './desktopHubVaultBridge'

afterEach(() => { vi.unstubAllGlobals() })

it('returns only vault sentinels and rejects mismatched Hub sessions', async () => {
  const session = { hubId: 'alpha', accountId: 'acct', hasSession: true, encryptedAtRest: true }
  const start = vi.fn().mockResolvedValue({ ok: true, session })
  vi.stubGlobal('window', { api: { serverProfiles: {} }, desktopHubOAuth: { start } })
  expect(await loginWithDesktopOAuth('alpha', 'google')).toEqual({
    session, accessToken: DESKTOP_VAULT_TOKEN_SENTINEL, refreshToken: DESKTOP_VAULT_TOKEN_SENTINEL
  })
  expect(start).toHaveBeenCalledWith('alpha', 'google')
  await expect(loginWithDesktopOAuth('beta', 'google')).rejects.toMatchObject({ code: 'INVALID_AUTH_RESPONSE' })
  start.mockResolvedValue({ ok: false, errorCode: 'INVITATION_REQUIRED' })
  await expect(loginWithDesktopOAuth('alpha', 'github')).rejects.toMatchObject({ code: 'INVITATION_REQUIRED' })
})

it('delivers current desktop 4401 but ignores a late close after switching sessions', () => {
  const sockets: Array<{ onclose?: (event: { code: number }) => void }> = []
  vi.stubGlobal('window', { api: { serverProfiles: {} } })
  vi.stubGlobal('WebSocket', class {
    onclose?: (event: { code: number }) => void
    close() {}
    constructor() { sockets.push(this) }
  })
  const onRevoked = vi.fn()
  const options = { wsUrl: 'wss://hub.invalid/ws', ticket: 'mock', onRevoked }
  connectHubWebSocket(options).close(1000, 'client_switch_or_disconnect')
  connectHubWebSocket(options)
  sockets[0].onclose?.({ code: 4401 })
  expect(onRevoked).not.toHaveBeenCalled()
  sockets[1].onclose?.({ code: 4401 })
  expect(onRevoked).toHaveBeenCalledWith(expect.objectContaining({ code: 4401 }))
})
