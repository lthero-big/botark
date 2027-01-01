import { once } from 'node:events'
import { WebSocketServer } from 'ws'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  DESKTOP_EXECUTION_NODE_CHANNELS,
  DESKTOP_NETWORK_POLICY_CHANNELS,
  DESKTOP_SERVER_PROFILE_CHANNELS
} from '@shared/desktopServerBridge'

const dir = mkdtempSync(join(tmpdir(), 'botark-desktop-ipc-'))
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
const stopMobileSyncMock = vi.fn(async () => undefined)

vi.mock('electron', () => ({
  app: {
    getPath: () => dir,
    getLocale: () => 'en',
    getVersion: () => '0.27.0'
  },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    }
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptStringAsync: async (buf: Buffer) => ({
      result: buf.toString('utf8').slice(4),
      shouldReEncrypt: false
    })
  }
}))

vi.mock('../mobileSync/mobileSyncIpc', () => ({
  stopMobileSyncServer: stopMobileSyncMock
}))

const { registerDesktopServerIpc, shouldAutoStartLegacyLanSync, stopDesktopExecutionNode } =
  await import('./desktopServerIpc')

const mainFrame = { routingId: 1 }
const subFrame = { routingId: 2 }
const mainWebContents = {
  on: vi.fn(), once: vi.fn(), removeListener: vi.fn(),
  mainFrame,
  isDestroyed: () => false,
  send: vi.fn()
}
const foreignWebContents = {
  mainFrame: { routingId: 99 },
  isDestroyed: () => false,
  send: vi.fn()
}
const fakeMainWindow = {
  isDestroyed: () => false,
  webContents: mainWebContents
} as unknown as BrowserWindow

registerDesktopServerIpc(() => fakeMainWindow)

const validEvent = { sender: mainWebContents, senderFrame: mainFrame }
const subframeEvent = { sender: mainWebContents, senderFrame: subFrame }
const webviewEvent = { sender: foreignWebContents, senderFrame: foreignWebContents.mainFrame }

afterAll(async () => {
  await stopDesktopExecutionNode()
  rmSync(dir, { recursive: true, force: true })
})

describe('desktopServerIpc sender isolation & bridge handlers', () => {
  it('blocks subframe and embedded WebView senders from invoking desktop server IPC', () => {
    const listHandler = handlers.get(DESKTOP_SERVER_PROFILE_CHANNELS.list)!
    expect(() => listHandler(subframeEvent)).toThrow(/Unauthorized IPC sender/)
    expect(() => listHandler(webviewEvent)).toThrow(/Unauthorized IPC sender/)
    expect(listHandler(validEvent)).toEqual([])
    for (const channel of [DESKTOP_SERVER_PROFILE_CHANNELS.issueWsTicket, DESKTOP_SERVER_PROFILE_CHANNELS.socket]) {
      const handle = handlers.get(channel)!
      expect(() => handle(subframeEvent, {})).toThrow(/Unauthorized IPC sender/)
      expect(() => handle(webviewEvent, {})).toThrow(/Unauthorized IPC sender/)
    }
  })

  it('upserts profile, broadcasts change, updates network policy snapshot, and suppresses legacy LAN autostart', async () => {
    expect(shouldAutoStartLegacyLanSync()).toBe(true)

    const upsertHandler = handlers.get(DESKTOP_SERVER_PROFILE_CHANNELS.upsert)!
    const upsertRes = await upsertHandler(validEvent, {
      hubId: 'hub-main',
      displayName: 'Main Hub',
      endpointUrl: 'https://hub.botark.example:8443'
    })
    expect((upsertRes as { ok: boolean }).ok).toBe(true)
    expect(shouldAutoStartLegacyLanSync()).toBe(false)
    expect(mainWebContents.send).toHaveBeenCalledWith(
      DESKTOP_SERVER_PROFILE_CHANNELS.changed,
      expect.objectContaining({
        profiles: expect.arrayContaining([expect.objectContaining({ hubId: 'hub-main' })])
      })
    )

    const policyHandler = handlers.get(DESKTOP_NETWORK_POLICY_CHANNELS.getPolicySnapshot)!
    const policy = policyHandler(validEvent) as {
      allowedConnectOrigins: string[]
      tlsMinVersion: string
      certificateBypassAllowed: boolean
    }
    expect(policy.allowedConnectOrigins).toEqual([
      'https://hub.botark.example:8443',
      'wss://hub.botark.example:8443'
    ])
    expect(policy.tlsMinVersion).toBe('TLSv1.3')
    expect(policy.certificateBypassAllowed).toBe(false)

    const nodeStatusHandler = handlers.get(DESKTOP_EXECUTION_NODE_CHANNELS.getStatus)!
    const nodeStatus = nodeStatusHandler(validEvent) as { legacyLanIndependent: boolean; status: string }
    expect(nodeStatus.legacyLanIndependent).toBe(true)
    expect(nodeStatus.status).toBe('offline')

    const disableLegacyHandler = handlers.get(DESKTOP_SERVER_PROFILE_CHANNELS.disableLegacyLanSync)!
    await disableLegacyHandler(validEvent)
    expect(stopMobileSyncMock).toHaveBeenCalledOnce()
  })
})

it('keeps a login, and says so, when the withdrawal of what it shares could not be saved', async () => {
  const { getDesktopServerProfileStore } = await import('./desktopServerIpc')
  const { ManageSyncService } = await import('./manageSync/manageSyncService')
  const store = getDesktopServerProfileStore()
  const ref = { hubId: 'kept-hub', accountId: 'kept-account' }
  await store.upsertProfile({ hubId: ref.hubId, endpointUrl: 'https://kept.example.test', displayName: 'Kept' })
  await store.saveSessionCredential({
    ...ref, deviceId: 'kept-device', sessionId: 'kept-session', deviceKeyFingerprint: 'fp',
    accessToken: 'synthetic', accessExpiresAtMs: Date.now() + 60000, scopes: []
  })
  const saving = vi.spyOn(ManageSyncService.prototype, 'hubLoggingOut').mockRejectedValue(new Error('ENOSPC'))
  const clear = handlers.get(DESKTOP_SERVER_PROFILE_CHANNELS.clearSession)!
  const remove = handlers.get(DESKTOP_SERVER_PROFILE_CHANNELS.remove)!
  await expect(clear(validEvent, ref)).rejects.toThrow('没有退出')
  await expect(remove(validEvent, ref.hubId)).rejects.toThrow('没有退出')
  expect(await store.getSessionStatus(ref)).toMatchObject({ hasSession: true })
  expect(store.getProfile(ref.hubId)).toBeTruthy()

  // Noted, but then the file with the logins cannot be written.
  saving.mockResolvedValue(undefined)
  const writing = vi.spyOn(store as unknown as { writeCredentialStore: () => Promise<void> }, 'writeCredentialStore')
  for (const attempt of [() => clear(validEvent, ref), () => remove(validEvent, ref.hubId)]) {
    writing.mockRejectedValueOnce(new Error('EACCES'))
    await expect(attempt()).rejects.toThrow('EACCES')
    expect(await store.getSessionStatus(ref)).toMatchObject({ hasSession: true })
    expect(store.getProfile(ref.hubId)).toBeTruthy()
  }

  const done = vi.spyOn(ManageSyncService.prototype, 'hubLogoutDone')
  await clear(validEvent, ref)
  expect(await store.getSessionStatus(ref)).toMatchObject({ hasSession: false })
  expect(done).toHaveBeenCalledWith(ref.hubId, ref.accountId)
  await remove(validEvent, ref.hubId)
  vi.restoreAllMocks()
})

it('restricts OAuth to the main frame and rejects renderer-supplied URLs', async () => {
  const start = handlers.get('desktop-hub:oauth-start')!
  const cancel = handlers.get('desktop-hub:oauth-cancel')!
  for (const invalid of ['', ' ', null, {}, 'invite&redirect_uri=x', 'x'.repeat(513)]) {
    await expect(start(validEvent, 'hub-main', 'github', invalid)).resolves.toEqual({
      ok: false, errorCode: 'INVITE_INVALID'
    })
  }
  await expect(start(subframeEvent, 'hub-main', 'github')).rejects.toThrow(/Unauthorized IPC sender/)
  expect(() => cancel(webviewEvent, 'hub-main')).toThrow(/Unauthorized IPC sender/)
  await expect(start(validEvent, 'hub-main', 'https://redirect.invalid')).resolves.toEqual({
    ok: false, errorCode: 'AUTH_FAILED'
  })
})

it('closes the old native connection synchronously before broadcasting an OAuth device change', async () => {
  const { getDesktopHubProxyService, getDesktopServerProfileStore } = await import('./desktopServerIpc')
  const store = getDesktopServerProfileStore()
  const proxy = getDesktopHubProxyService()
  const ref = { hubId: 'oauth-hub', accountId: 'account' }
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing loopback listener')
    const endpointUrl = 'http://127.0.0.1:' + address.port
    await store.upsertProfile({ hubId: ref.hubId, endpointUrl, displayName: 'Test', allowIsolatedLoopback: true })
    const save = (id: string) => store.saveSessionCredential({
      ...ref, deviceId: id, sessionId: 'session-' + id, deviceKeyFingerprint: 'fp-' + id,
      accessToken: 'synthetic-' + id, accessExpiresAtMs: Date.now() + 60000, scopes: []
    })
    await save('old')
    await store.setActiveSelection(ref)
    vi.spyOn(proxy, 'issueWsTicket').mockResolvedValue({
      ok: true, ticketId: 'test', ticket: 'mock_ticket', expiresAtMs: Date.now() + 60000,
      wsOrigin: endpointUrl.replace('http:', 'ws:'), wsPath: '/api/hub/v1/ws'
    })
    const ticket = await handlers.get(DESKTOP_SERVER_PROFILE_CHANNELS.issueWsTicket)!(validEvent, ref) as { id: string }
    expect(Object.keys(ticket).sort()).toEqual(['id', 'ok'])
    const connected = once(server, 'connection')
    const command = handlers.get(DESKTOP_SERVER_PROFILE_CHANNELS.socket)!
    expect(command(validEvent, { id: ticket.id, action: 'open' })).toBe(true)
    const [peer] = await connected
    const closed = once(peer, 'close')
    vi.spyOn(proxy, 'startDesktopOAuth').mockImplementation(async () => ({ ok: true, session: await save('new') }))
    mainWebContents.send.mockClear()
    const result = await handlers.get('desktop-hub:oauth-start')!(validEvent, ref.hubId, 'github')
    expect(result).toMatchObject({ ok: true, session: { ...ref, deviceId: 'new' } })
    expect(mainWebContents.send.mock.calls[0]).toEqual([
      DESKTOP_SERVER_PROFILE_CHANNELS.socketEvent, { id: ticket.id, code: 1006 }
    ])
    expect(mainWebContents.send.mock.calls[1][0]).toBe(DESKTOP_SERVER_PROFILE_CHANNELS.changed)
    expect(command(validEvent, { id: ticket.id, action: 'send', data: '{"type":"ping"}' })).toBe(false)
    await closed
    expect(await store.getSessionStatus(ref)).toMatchObject({ hasSession: true, deviceId: 'new' })
  } finally {
    vi.restoreAllMocks()
    for (const peer of server.clients) peer.terminate()
    server.close()
  }
})

it('RHEA-759: changing a Hub endpointUrl via upsert closes old NativeHubSocket, aborts old-origin proxy scope, and notifies LocalExecutionNodeManager', async () => {
  const {
    getDesktopHubProxyService,
    getDesktopServerProfileStore,
    getLocalExecutionNodeManager
  } = await import('./desktopServerIpc')
  const store = getDesktopServerProfileStore()
  const proxy = getDesktopHubProxyService()
  const nodeManager = getLocalExecutionNodeManager()
  const ref = { hubId: 'migrate-hub', accountId: 'acct-migrate' }
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing loopback listener')
    const oldEndpointUrl = 'http://127.0.0.1:' + address.port
    const newEndpointUrl = 'https://migrated.example.test'
    await store.upsertProfile({
      hubId: ref.hubId,
      endpointUrl: oldEndpointUrl,
      displayName: 'Migrate Hub',
      allowIsolatedLoopback: true
    })
    await store.saveSessionCredential({
      ...ref,
      deviceId: 'dev-stable-1',
      sessionId: 'sess-stable-1',
      deviceKeyFingerprint: 'fp-stable-1',
      accessToken: 'synthetic-stable-1',
      accessExpiresAtMs: Date.now() + 60000,
      scopes: ['sync:read']
    })
    await store.setActiveSelection(ref)
    vi.spyOn(proxy, 'issueWsTicket').mockResolvedValue({
      ok: true,
      ticketId: 't_mig',
      ticket: 'mock_ticket_mig',
      expiresAtMs: Date.now() + 60000,
      wsOrigin: oldEndpointUrl.replace('http:', 'ws:'),
      wsPath: '/api/hub/v1/ws'
    })
    const ticket = (await handlers.get(DESKTOP_SERVER_PROFILE_CHANNELS.issueWsTicket)!(
      validEvent,
      ref
    )) as { id: string }
    const connected = once(server, 'connection')
    const command = handlers.get(DESKTOP_SERVER_PROFILE_CHANNELS.socket)!
    expect(command(validEvent, { id: ticket.id, action: 'open' })).toBe(true)
    const [peer] = await connected
    const closed = once(peer, 'close')

    const abortSpy = vi.spyOn(proxy, 'abortScope')
    const nodeChangeSpy = vi.spyOn(nodeManager, 'handleHubEndpointChanged')
    const upsertHandler = handlers.get(DESKTOP_SERVER_PROFILE_CHANNELS.upsert)!
    const upsertRes = await upsertHandler(validEvent, {
      hubId: ref.hubId,
      displayName: 'Migrate Hub',
      endpointUrl: newEndpointUrl
    })
    expect((upsertRes as { ok: boolean }).ok).toBe(true)
    await closed
    expect(abortSpy).toHaveBeenCalledWith({ hubId: ref.hubId })
    expect(nodeChangeSpy).toHaveBeenCalledWith(ref.hubId)
    expect(command(validEvent, { id: ticket.id, action: 'send', data: '{"type":"ping"}' })).toBe(false)
    // Device ID & encrypted session credential remain continuous under hubId::accountId!
    expect(await store.getSessionStatus(ref)).toMatchObject({
      hasSession: true,
      deviceId: 'dev-stable-1',
      sessionId: 'sess-stable-1'
    })
  } finally {
    vi.restoreAllMocks()
    for (const peer of server.clients) peer.terminate()
    server.close()
  }
})
