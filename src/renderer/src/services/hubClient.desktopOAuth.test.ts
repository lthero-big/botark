import { afterEach, expect, it, vi } from 'vitest'
import { connectHubWebSocket, loginWithDesktopOAuth } from './hubClient'
import { DESKTOP_VAULT_TOKEN_SENTINEL } from './desktopHubVaultBridge'

afterEach(() => { vi.unstubAllGlobals() })

it('returns only vault sentinels and rejects mismatched Hub sessions', async () => {
  const device = { accountId: 'acct', sessionId: 'session', deviceId: 'device' }
  const session = { ...device, hubId: 'alpha', hasSession: true, encryptedAtRest: true }
  const start = vi.fn().mockResolvedValue({ ok: true, session, device })
  vi.stubGlobal('window', { api: { serverProfiles: {} }, desktopHubOAuth: { start } })
  expect(await loginWithDesktopOAuth('alpha', 'google')).toEqual({
    device, accessToken: DESKTOP_VAULT_TOKEN_SENTINEL, refreshToken: DESKTOP_VAULT_TOKEN_SENTINEL
  })
  expect(start).toHaveBeenCalledWith('alpha', 'google', undefined)
  await loginWithDesktopOAuth('alpha', 'github', undefined, 'hubinv_test')
  expect(start).toHaveBeenLastCalledWith('alpha', 'github', 'hubinv_test')
  await expect(loginWithDesktopOAuth('beta', 'google')).rejects.toMatchObject({ code: 'INVALID_AUTH_RESPONSE' })
  start.mockResolvedValue({ ok: false, errorCode: 'INVITATION_REQUIRED' })
  await expect(loginWithDesktopOAuth('alpha', 'github')).rejects.toMatchObject({ code: 'INVITATION_REQUIRED' })
})

it('delivers current desktop 4401 but ignores a late close after switching sessions', () => {
  const sockets: Array<{ onclose?: (event: { code: number }) => void }> = []
  const listeners = new Set<(e: { id: string; code: number }) => void>()
  const serverProfiles = {
    socket: async () => true,
    onSocketEvent: (listener: (e: { id: string; code: number }) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
  vi.stubGlobal('window', { api: { serverProfiles } })
  vi.stubGlobal('WebSocket', class {
    onclose?: (event: { code: number }) => void
    close() {}
    constructor() { sockets.push(this) }
  })
  const onRevoked = vi.fn()
  const options = { wsUrl: 'wss://hub.invalid/ws', ticket: 'mock', onRevoked }
  const old = { ...options, desktopSocketId: 'old' }
  const current = { ...options, desktopSocketId: 'current' }
  connectHubWebSocket(old).close(1000, 'client_switch_or_disconnect')
  connectHubWebSocket(current)
  sockets[0]?.onclose?.({ code: 4401 })
  listeners.forEach(fn => fn({ id: 'old', code: 4401 }))
  expect(onRevoked).not.toHaveBeenCalled()
  sockets[1]?.onclose?.({ code: 4401 })
  listeners.forEach(fn => fn({ id: 'current', code: 4401 }))
  expect(onRevoked).toHaveBeenCalledWith(expect.objectContaining({ code: 4401 }))
})
