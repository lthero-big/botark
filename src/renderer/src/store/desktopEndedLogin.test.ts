import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_SERVER_PROFILE_CHANNELS, type DesktopServerProfilesBridge } from '@shared/desktopServerBridge'
import type { HubServerProfile } from './hubConnectionStore'

/**
 * The page, the main process with its files, and the proxy, all real. Only Electron and the Hub
 * are made up.
 */
const electron = vi.hoisted(() => ({
  dir: '',
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
}))
vi.mock('electron', () => ({
  app: { getPath: () => electron.dir, getLocale: () => 'en', getVersion: () => '0.28.0' },
  ipcMain: { handle: (channel: string, run: never) => { electron.handlers.set(channel, run) } },
  shell: {},
  safeStorage: {
    isEncryptionAvailable: () => true,
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (text: string) => Buffer.from(`enc:${text}`),
    decryptStringAsync: async (data: Buffer) => ({ result: data.toString().slice(4), shouldReEncrypt: false })
  }
}))
vi.mock('../../../main/mobileSync/mobileSyncIpc', () => ({ stopMobileSyncServer: async () => undefined }))

const HUB = 'hub-ended'
const ACCOUNT = 'acct-1'
const PROFILE = 'srv'
const REF = { hubId: HUB, accountId: ACCOUNT }
const ENDED = [{ accountId: ACCOUNT, deviceId: 'old' }]
// Not typed: the page's compiler settings do not fit the main process.
const loadMain = (name: string): Promise<any> => import(`../../../main/desktopServer/${name}.ts`)

let hub: Server
let endpointUrl: string
let requests: string[]
let answers: Record<string, { status: number; body: object }>
let storage: Map<string, string>
let main: any
let page: typeof import('./hubConnectionStore')
let bridge: DesktopServerProfilesBridge
let touched: Record<'setOffline' | 'setBindings' | 'hubLoggingOut', ReturnType<typeof vi.spyOn>>

/** Starts the app, or starts it again: only the files and the page's storage are kept. */
async function start(): Promise<void> {
  await main?.stopDesktopExecutionNode()
  vi.resetModules()
  electron.handlers.clear()
  main = await loadMain('desktopServerIpc')
  const mainFrame = {}
  const webContents = {
    mainFrame, isDestroyed: () => false, send: () => undefined,
    on: () => undefined, once: () => undefined, removeListener: () => undefined
  }
  main.registerDesktopServerIpc(() => ({ isDestroyed: () => false, webContents }))
  const call = (channel: string) => async (...args: unknown[]) =>
    electron.handlers.get(channel)!({ sender: webContents, senderFrame: mainFrame }, ...args)
  bridge = {
    ...Object.fromEntries(Object.entries(DESKTOP_SERVER_PROFILE_CHANNELS).map(([name, channel]) => [name, call(channel)])),
    onChanged: () => () => undefined,
    onSocketEvent: () => () => undefined
  } as unknown as DesktopServerProfilesBridge
  ;(globalThis as { window?: unknown }).window = {
    electron: { serverProfiles: bridge },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => { storage.delete(key) }
    }
  }
  page = await import('./hubConnectionStore')
  const node = main.getLocalExecutionNodeManager()
  vi.spyOn(node, 'getStatus').mockReturnValue({ ...REF, status: 'online' })
  touched = {
    setOffline: vi.spyOn(node, 'setOffline').mockResolvedValue(undefined),
    setBindings: vi.spyOn(main.getRelaySessionStore(), 'setBindings'),
    hubLoggingOut: vi.spyOn(main.getManageSyncService(), 'hubLoggingOut')
  }
}

const logins = (): any => main.getDesktopServerProfileStore()
const stored = (): string | undefined => logins().storedDeviceId(REF)
const failWrites = (times: number): void => {
  const writing = vi.spyOn(logins(), 'writeCredentialStore')
  for (let i = 0; i < times; i++) writing.mockRejectedValueOnce(new Error('ENOSPC'))
}
const state = () => page.useHubConnectionStore.getState()
const undeleted = () => state().profiles[0]?.undeletedLogins
/** The same request as from the login form. The page learns of it only when it has returned. */
const logInAgain = () => bridge.proxyRequest({
  hubId: HUB, method: 'POST', path: '/api/hub/v1/auth/login', requireAuth: false, body: { username: 'u', password: 'p' }
})
/** The Hub ends the old login, and it cannot be deleted here. */
async function endOldLogin(): Promise<void> {
  failWrites(1)
  state().handleSessionRevoked(HUB, ACCOUNT, 'device_revoked')
  await vi.waitFor(() => expect(state().notice?.text).toContain('重试删除'))
  expect(undeleted()).toEqual(ENDED)
  expect(stored()).toBe('old')
  for (const spy of Object.values(touched)) spy.mockClear()
}
async function expectNewLoginUntouched(): Promise<void> {
  expect(await logins().readSessionSecretForMain(REF)).toMatchObject({ deviceId: 'new', accessToken: 'token-new' })
  for (const spy of Object.values(touched)) expect(spy).not.toHaveBeenCalled()
  expect(undeleted()).toBeUndefined()
  expect([...storage.values()].join()).not.toContain('undeletedLogins')
}

beforeEach(async () => {
  electron.dir = mkdtempSync(join(tmpdir(), 'ended-login-'))
  storage = new Map()
  requests = []
  answers = {
    '/auth/logout': { status: 200, body: { ok: true, loggedOut: true } },
    '/auth/login': { status: 200, body: {
      ok: true, accessToken: 'token-new', refreshToken: 'refresh-new',
      device: { accountId: ACCOUNT, deviceId: 'new', sessionId: 'session-new', deviceKeyFingerprint: 'fp', scopes: [] }
    } }
  }
  hub = createServer((req, res) => {
    const path = (req.url ?? '').replace('/api/hub/v1', '')
    requests.push(path)
    const { status, body } = answers[path] ?? { status: 404, body: { ok: false, code: 'NOT_FOUND' } }
    req.resume()
    req.on('end', () => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)))
  })
  await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve))
  endpointUrl = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`
  await start()
  await logins().upsertProfile({ hubId: HUB, displayName: 'Hub', endpointUrl, allowIsolatedLoopback: true })
  await logins().saveSessionCredential({
    ...REF, deviceId: 'old', sessionId: 'session-old', deviceKeyFingerprint: 'fp', accessToken: 'token-old',
    refreshToken: 'refresh-old', accessExpiresAtMs: Date.now() + 3_600_000, scopes: []
  })
  await logins().setActiveSelection(REF)
  const token = '__botark_desktop_safe_storage__'
  page.useHubConnectionStore.setState({
    profiles: [{
      id: PROFILE, displayName: 'Hub', endpointUrl, wsUrl: endpointUrl.replace('http', 'ws'), hubId: HUB,
      capabilities: [], clockOffsetMs: 0, userAuthEnabled: true, connectionState: 'connected', lastError: null,
      accounts: [{
        accountId: ACCOUNT, tenantId: 't', ownerId: 'o', deviceId: 'old', deviceName: 'Mac', deviceKeyFingerprint: 'fp',
        sessionId: 'session-old', accessToken: token, refreshToken: token, scopes: [], pairedAtMs: 1,
        accessExpiresAtMs: Date.now() + 3_600_000, refreshExpiresAtMs: Date.now() + 86_400_000, authMode: 'user_password'
      }]
    } as unknown as HubServerProfile],
    activeProfileId: PROFILE,
    activeAccountId: ACCOUNT
  })
}, 60_000)

afterEach(async () => {
  page.useHubConnectionStore.getState().disconnectActive()
  await main.stopDesktopExecutionNode()
  main = undefined
  vi.restoreAllMocks()
  hub.closeAllConnections()
  await new Promise((resolve) => hub.close(resolve))
  delete (globalThis as { window?: unknown }).window
  rmSync(electron.dir, { recursive: true, force: true })
})

describe('deleting a login that the Hub has ended', () => {
  it('deletes it on a retry while it is still the one that is stored', async () => {
    await endOldLogin()
    expect(await state().deleteEndedLogins(PROFILE)).toBe(true)
    expect(stored()).toBeUndefined()
    expect(undeleted()).toBeUndefined()
    expect(touched.hubLoggingOut).toHaveBeenCalledOnce()
    expect(touched.setOffline).toHaveBeenCalledOnce()
  })

  it('leaves a new login alone that is saved but not yet known to the page', async () => {
    await endOldLogin()
    expect(await logInAgain()).toMatchObject({ ok: true })
    expect(state().profiles[0]?.accounts).toEqual([])
    expect(await state().deleteEndedLogins(PROFILE)).toBe(true)
    await expectNewLoginUntouched()
  })

  it('makes a login wait that arrives while the old one is being deleted', async () => {
    await endOldLogin()
    let finish: () => void = () => undefined
    touched.setOffline.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))
    const storedWhenDone: unknown[] = []
    vi.spyOn(main.getManageSyncService(), 'hubLogoutDone').mockImplementation(() => { storedWhenDone.push(stored()) })
    const deleting = state().deleteEndedLogins(PROFILE)
    await vi.waitFor(() => expect(touched.setOffline).toHaveBeenCalledOnce())
    let loggedIn = false
    const login = logInAgain().then((answer) => { loggedIn = true; return answer })
    await vi.waitFor(() => expect(requests).toContain('/auth/login'))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect([loggedIn, stored()]).toEqual([false, 'old'])

    for (const spy of Object.values(touched)) spy.mockClear()
    finish()
    expect(await deleting).toBe(true)
    expect(await login).toMatchObject({ ok: true, sessionUpdated: { deviceId: 'new' } })
    // Everything about the old login was over before the new one was there.
    expect(storedWhenDone).toEqual([undefined])
    await expectNewLoginUntouched()
  })

  it('compares after a login that was first in line', async () => {
    await endOldLogin()
    const save = logins().saveSessionCredential({
      ...REF, deviceId: 'new', sessionId: 'session-new', deviceKeyFingerprint: 'fp', accessToken: 'token-new',
      accessExpiresAtMs: Date.now() + 3_600_000, scopes: []
    })
    expect(await state().deleteEndedLogins(PROFILE)).toBe(true)
    await save
    await expectNewLoginUntouched()
  })

  it('leaves a new login alone after a restart before the page had saved it', async () => {
    await endOldLogin()
    await logInAgain()
    await start()
    expect(undeleted()).toEqual(ENDED)
    expect(state().profiles[0]?.accounts).toEqual([])
    expect(await state().hydrateDesktopVault()).toMatchObject({ ok: true })
    await expectNewLoginUntouched()
  }, 60_000)

  it('deletes the old login after a restart if it is still stored', async () => {
    await endOldLogin()
    await start()
    await state().hydrateDesktopVault()
    expect([stored(), undeleted()]).toEqual([undefined, undefined])
  }, 60_000)

  it('keeps a login when nobody can say which one it is', async () => {
    await endOldLogin()
    for (const deviceId of [undefined, '', ' ']) {
      await expect(bridge.deleteEndedLogin({ ...REF, deviceId } as never)).rejects.toThrow()
    }
    const file = join(electron.dir, 'desktop-server-credentials.json')
    const content = JSON.parse(readFileSync(file, 'utf8'))
    delete content[`${HUB}::${ACCOUNT}`].deviceId
    writeFileSync(file, JSON.stringify(content))
    expect(await state().deleteEndedLogins(PROFILE)).toBe(false)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(content)
    expect(undeleted()).toEqual(ENDED)
    for (const spy of Object.values(touched)) expect(spy).not.toHaveBeenCalled()
  })
})

describe('the Hub has ended the login, but this computer cannot delete it', () => {
  it('logout: says so, and a retry finishes without asking the Hub again', async () => {
    failWrites(2)
    expect(await state().logoutCurrentUser()).toBe(false)
    expect(logins().writeCredentialStore).toHaveBeenCalledTimes(2)
    expect(state().notice).toMatchObject({ kind: 'error', text: expect.stringContaining('服务器上已经退出') })
    expect(state().profiles[0]?.accounts).toHaveLength(1)
    expect(stored()).toBe('old')

    expect(await state().logoutCurrentUser()).toBe(true)
    expect(requests).toEqual(['/auth/logout'])
    expect(state().notice?.kind).toBe('success')
    expect([stored(), state().getActiveSession()]).toEqual([undefined, null])
  })

  it('logout: a retry leaves a new login alone that the page does not know yet', async () => {
    failWrites(2)
    expect(await state().logoutCurrentUser()).toBe(false)
    await logInAgain()
    for (const spy of Object.values(touched)) spy.mockClear()
    expect(await state().logoutCurrentUser()).toBe(true)
    await expectNewLoginUntouched()
  })

  it('the proxy passes on what the Hub said, and the local failure separately', async () => {
    const logout = { ...REF, method: 'POST', path: '/api/hub/v1/auth/logout', body: {} } as const
    failWrites(1)
    expect(await bridge.proxyRequest(logout)).toMatchObject({ ok: true, statusCode: 200, localErrorCode: 'login_not_deleted' })

    const revoked = { status: 401, body: { ok: false, code: 'DEVICE_REVOKED' } }
    answers['/auth/logout'] = answers['/auth/refresh'] = revoked
    failWrites(1)
    expect(await bridge.proxyRequest(logout)).toMatchObject({ ok: false, statusCode: 401, errorCode: 'DEVICE_REVOKED' })
    failWrites(1)
    expect(await bridge.refreshSession({ ...REF, useUserAuthEndpoint: true }))
      .toMatchObject({ ok: false, statusCode: 401, errorCode: 'DEVICE_REVOKED' })
    expect(stored()).toBe('old')
  })

  it('logout of a login the Hub had already ended: clears the page and keeps the retry', async () => {
    answers['/auth/logout'] = { status: 401, body: { ok: false, code: 'DEVICE_REVOKED' } }
    failWrites(3)
    expect(await state().logoutCurrentUser()).toBe(false)
    expect(state().notice).toMatchObject({ kind: 'error', text: expect.stringContaining('服务器上的登录已经结束') })
    expect(state().profiles[0]).toMatchObject({ accounts: [], undeletedLogins: ENDED })
    expect(await state().deleteEndedLogins(PROFILE)).toBe(true)
    expect([stored(), undeleted()]).toEqual([undefined, undefined])
  })
})
