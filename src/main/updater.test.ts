import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UPDATE_CHANNELS, type UpdateStatusEvent } from '@shared/ipc'
import { resolveUserDataDir } from './portableDataDir'
import { FORK_GITHUB_OWNER, ISOLATED_TRIAL_UPDATE_MESSAGE, resolveAutoUpdatePolicy } from './updateCheck'

const state = vi.hoisted(() => ({
  isPackaged: true,
  version: '0.22.1',
  platform: 'linux' as NodeJS.Platform,
  appImage: '/opt/BotArk.AppImage' as string | undefined,
  hasUpdateConfig: true,
  updatePolicyJson: null as string | null
}))

const autoUpdaterMock = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  const emitter = new EventEmitter()
  return Object.assign(emitter, {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    allowPrerelease: true,
    logger: null as unknown,
    checkForUpdates: vi.fn(),
    quitAndInstall: vi.fn()
  })
})

const handlers = new Map<string, (...args: unknown[]) => unknown>()
const sentEvents: UpdateStatusEvent[] = []
const openExternal = vi.fn(async () => undefined)
const originalPlatform = process.platform
const originalResourcesPath = process.resourcesPath
const originalAppImage = process.env['APPIMAGE']
const originalAutoUpdateEnabled = process.env['BOTARK_AUTO_UPDATE_ENABLED']
const originalFetch = globalThis.fetch

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    existsSync: (path: string) => {
      const s = String(path)
      if (s.endsWith('app-update.yml')) return state.hasUpdateConfig
      if (s.endsWith('update-policy.json')) return state.updatePolicyJson !== null
      return actual.existsSync(path)
    },
    readFileSync: ((path: Parameters<typeof actual.readFileSync>[0], options?: Parameters<typeof actual.readFileSync>[1]) => {
      if (String(path).endsWith('update-policy.json') && state.updatePolicyJson !== null) {
        return state.updatePolicyJson
      }
      return actual.readFileSync(path, options as never)
    }) as typeof actual.readFileSync
  }
})

vi.mock('electron', () => ({
  app: {
    get isPackaged() { return state.isPackaged },
    getVersion: () => state.version
  },
  BrowserWindow: {
    getAllWindows: () => [{
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: (_channel: string, event: UpdateStatusEvent) => { sentEvents.push(event) }
      }
    }]
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler)
  },
  shell: { openExternal }
}))

vi.mock('electron-updater', () => ({ autoUpdater: autoUpdaterMock }))
vi.mock('./securityVault', () => ({ inspectMacCodeSignature: vi.fn(async () => ({ codeSigned: true })) }))

async function loadUpdater() {
  vi.resetModules()
  handlers.clear()
  autoUpdaterMock.removeAllListeners()
  autoUpdaterMock.checkForUpdates.mockReset()
  autoUpdaterMock.quitAndInstall.mockReset()
  const mod = await import('./updater')
  mod.registerUpdaterIpc()
  mod.startAutoUpdater()
  await Promise.resolve()
  await Promise.resolve()
  return mod
}

beforeEach(() => {
  sentEvents.length = 0
  openExternal.mockClear()
  state.isPackaged = true
  state.version = '0.22.1'
  state.platform = 'linux'
  state.appImage = '/opt/BotArk.AppImage'
  state.hasUpdateConfig = true
  state.updatePolicyJson = null
  delete process.env['BOTARK_AUTO_UPDATE_ENABLED']
  Object.defineProperty(process, 'platform', { get: () => state.platform, configurable: true })
  Object.defineProperty(process, 'resourcesPath', { value: '/tmp/BotArk-resources', configurable: true })
  if (state.appImage === undefined) delete process.env['APPIMAGE']
  else process.env['APPIMAGE'] = state.appImage
})

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  Object.defineProperty(process, 'resourcesPath', { value: originalResourcesPath, configurable: true })
  if (originalAppImage === undefined) delete process.env['APPIMAGE']
  else process.env['APPIMAGE'] = originalAppImage
  if (originalAutoUpdateEnabled === undefined) delete process.env['BOTARK_AUTO_UPDATE_ENABLED']
  else process.env['BOTARK_AUTO_UPDATE_ENABLED'] = originalAutoUpdateEnabled
  globalThis.fetch = originalFetch
  vi.useRealTimers()
})

describe('updater', () => {
  it('offers the stable release to prerelease installs via the GitHub fallback on Linux deb', async () => {
    state.appImage = undefined
    delete process.env['APPIMAGE']
    state.version = '0.22.1-beta.1'
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      tag_name: 'v0.22.1',
      prerelease: false,
      draft: false,
      body: 'Stable release'
    }), { status: 200 })) as unknown as typeof fetch

    await loadUpdater()
    await handlers.get(UPDATE_CHANNELS.check)!({})

    expect(sentEvents).toContainEqual(expect.objectContaining({
      type: 'available',
      version: '0.22.1',
      manualInstall: true
    }))
  })

  it('falls back to manual download instead of staying stuck when AppImage install fails', async () => {
    await loadUpdater()
    autoUpdaterMock.emit('update-available', { version: '0.23.0', releaseNotes: 'notes' })
    autoUpdaterMock.emit('update-downloaded', { version: '0.23.0', releaseNotes: 'notes' })
    sentEvents.length = 0

    autoUpdaterMock.quitAndInstall.mockImplementationOnce(() => {
      autoUpdaterMock.emit('error', new Error("EACCES: permission denied, unlink '/opt/BotArk.AppImage'"))
    })
    await handlers.get(UPDATE_CHANNELS.install)!({})

    expect(sentEvents).toContainEqual(expect.objectContaining({
      type: 'available',
      version: '0.23.0',
      manualInstall: true
    }))

    // electron-updater latches quitAndInstallCalled after a failed install; the next
    // click must open the release page rather than invoking a latched no-op again.
    await handlers.get(UPDATE_CHANNELS.install)!({})
    expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(openExternal).toHaveBeenCalledWith('https://github.com/lthero-big/botark/releases/tag/v0.23.0')
  })

  it('surfaces background download failures so the banner does not stay stuck on downloading', async () => {
    vi.useFakeTimers()
    await loadUpdater()
    autoUpdaterMock.checkForUpdates.mockImplementationOnce(async () => {
      autoUpdaterMock.emit('update-available', { version: '0.23.0' })
      const error = new Error('net::ERR_CONNECTION_RESET')
      autoUpdaterMock.emit('error', error)
      return {
        isUpdateAvailable: true,
        updateInfo: { version: '0.23.0' },
        downloadPromise: Promise.reject(error)
      }
    })
    await vi.advanceTimersByTimeAsync(8_000)
    for (let i = 0; i < 5; i++) await Promise.resolve()

    expect(sentEvents).toContainEqual(expect.objectContaining({
      type: 'error',
      message: expect.stringContaining('ERR_CONNECTION_RESET')
    }))

    // Download did not complete, so Install falls back to the release page rather than quitAndInstall.
    await handlers.get(UPDATE_CHANNELS.install)!({})
    expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled()
    expect(openExternal).toHaveBeenCalledWith('https://github.com/lthero-big/botark/releases/tag/v0.23.0')
  })

  it.each(['linux', 'darwin'] as const)('keeps an already-downloaded update installable on %s when a later check fails transiently', async (platform) => {
    state.platform = platform
    await loadUpdater()
    autoUpdaterMock.emit('update-available', { version: '0.23.0' })
    autoUpdaterMock.emit('update-downloaded', { version: '0.23.0' })

    autoUpdaterMock.checkForUpdates.mockImplementationOnce(async () => {
      const error = new Error('HttpError: 403 rate limit on update manifest')
      autoUpdaterMock.emit('error', error)
      throw error
    })
    globalThis.fetch = vi.fn(async () => new Response('rate limited', { status: 403 })) as unknown as typeof fetch

    await handlers.get(UPDATE_CHANNELS.check)!({})
    expect(sentEvents).not.toContainEqual(expect.objectContaining({ type: 'available', manualInstall: true }))

    await handlers.get(UPDATE_CHANNELS.install)!({})
    expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('does not downgrade an already-downloaded native update when GitHub fallback reports the same version', async () => {
    await loadUpdater()
    autoUpdaterMock.emit('update-available', { version: '0.23.0' })
    autoUpdaterMock.emit('update-downloaded', { version: '0.23.0' })
    sentEvents.length = 0

    autoUpdaterMock.checkForUpdates.mockImplementationOnce(async () => {
      const error = new Error('net::ERR_CONNECTION_TIMED_OUT')
      autoUpdaterMock.emit('error', error)
      throw error
    })
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      tag_name: 'v0.23.0',
      prerelease: false,
      draft: false
    }), { status: 200 })) as unknown as typeof fetch

    await handlers.get(UPDATE_CHANNELS.check)!({})
    expect(sentEvents).not.toContainEqual(expect.objectContaining({ type: 'available', manualInstall: true }))
    expect(sentEvents.at(-1)).toEqual(expect.objectContaining({ type: 'downloaded', version: '0.23.0' }))

    await handlers.get(UPDATE_CHANNELS.install)!({})
    expect(autoUpdaterMock.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('does not pop a spurious error toast when a background manifest check fails and GitHub fallback succeeds', async () => {
    vi.useFakeTimers()
    await loadUpdater()
    autoUpdaterMock.checkForUpdates.mockImplementationOnce(async () => {
      const error = new Error('HttpError: 403 API rate limit exceeded for latest-linux.yml')
      autoUpdaterMock.emit('error', error)
      throw error
    })
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      tag_name: 'v0.22.1',
      prerelease: false,
      draft: false
    }), { status: 200 })) as unknown as typeof fetch

    await vi.advanceTimersByTimeAsync(8_000)
    for (let i = 0; i < 5; i++) await Promise.resolve()

    expect(globalThis.fetch).toHaveBeenCalledOnce()
    expect(sentEvents).not.toContainEqual(expect.objectContaining({ type: 'error' }))
  })

  it('queries lthero-big/botark and never upstream qybaihe/botark on fallback checks', async () => {
    state.platform = 'darwin'
    state.hasUpdateConfig = false
    const fetchMock = vi.fn(async (_url: string, _init?: unknown) => new Response(JSON.stringify({
      tag_name: 'v0.27.1',
      prerelease: false,
      draft: false
    }), { status: 200 }))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await loadUpdater()
    await handlers.get(UPDATE_CHANNELS.check)!({})

    expect(fetchMock).toHaveBeenCalledWith(
      `https://api.github.com/repos/${FORK_GITHUB_OWNER}/botark/releases/latest`,
      expect.any(Object)
    )
    expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain('qybaihe')
  })

  it.each(['win32', 'darwin'] as const)(
    'disables background checks, auto-download, and auto-install by default in isolated trial builds on %s',
    async (platform) => {
      vi.useFakeTimers()
      state.platform = platform
      state.updatePolicyJson = JSON.stringify({
        schemaVersion: 1,
        channel: 'isolated-trial',
        autoUpdateEnabled: false,
        githubOwner: 'lthero-big',
        githubRepo: 'botark'
      })
      const fetchMock = vi.fn()
      globalThis.fetch = fetchMock as unknown as typeof fetch

      await loadUpdater()

      expect(autoUpdaterMock.autoDownload).toBe(false)
      expect(autoUpdaterMock.autoInstallOnAppQuit).toBe(false)

      await vi.advanceTimersByTimeAsync(8_000)
      await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000)
      expect(autoUpdaterMock.checkForUpdates).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()

      // Manual check emits isolated-trial notice without network requests or upstream contact.
      await handlers.get(UPDATE_CHANNELS.check)!({})
      expect(autoUpdaterMock.checkForUpdates).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(sentEvents).toContainEqual({ type: 'error', message: ISOLATED_TRIAL_UPDATE_MESSAGE })

      // Install opens fork releases page and never calls quitAndInstall.
      await handlers.get(UPDATE_CHANNELS.install)!({})
      expect(autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled()
      expect(openExternal).toHaveBeenCalledWith('https://github.com/lthero-big/botark/releases/latest')
    }
  )

  it('honors BOTARK_AUTO_UPDATE_ENABLED runtime override (0 disables, 1 re-enables against fork only)', async () => {
    expect(resolveAutoUpdatePolicy({ BOTARK_AUTO_UPDATE_ENABLED: '0' }, null)).toEqual({
      autoUpdateEnabled: false,
      isolatedTrial: false,
      reason: 'env-disabled'
    })
    expect(
      resolveAutoUpdatePolicy(
        { BOTARK_AUTO_UPDATE_ENABLED: '1' },
        { channel: 'isolated-trial', autoUpdateEnabled: false }
      )
    ).toEqual({
      autoUpdateEnabled: true,
      isolatedTrial: true,
      reason: 'env-enabled'
    })

    state.platform = 'win32'
    state.updatePolicyJson = JSON.stringify({ channel: 'isolated-trial', autoUpdateEnabled: false })
    process.env['BOTARK_AUTO_UPDATE_ENABLED'] = '1'
    state.hasUpdateConfig = false
    const fetchMock = vi.fn(async (_url: string, _init?: unknown) => new Response(JSON.stringify({
      tag_name: 'v0.27.1',
      prerelease: false,
      draft: false
    }), { status: 200 }))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    await loadUpdater()
    await handlers.get(UPDATE_CHANNELS.check)!({})

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/lthero-big/botark/releases/latest',
      expect.any(Object)
    )
  })

  it('preserves upgrade continuity metadata (appId, productName, NSIS userData) while switching publish owner to lthero-big', () => {
    const require = createRequire(import.meta.url)
    const builderConfig = require(resolve(process.cwd(), 'electron-builder.config.cjs')) as {
      appId: string
      productName: string
      nsis: { deleteAppDataOnUninstall: boolean }
      publish: Array<{ provider: string; owner: string; repo: string }>
    }

    expect(builderConfig.appId).toBe('com.qybaihe.botark')
    expect(builderConfig.productName).toBe('BotArk')
    expect(builderConfig.nsis.deleteAppDataOnUninstall).toBe(false)
    expect(builderConfig.publish[0]?.owner).toBe('lthero-big')
    expect(builderConfig.publish[0]?.repo).toBe('botark')

    // Local userData path resolution stays continuous on Windows and macOS across upgrades.
    const macData = resolveUserDataDir({
      argv: ['/Applications/BotArk.app/Contents/MacOS/BotArk'],
      env: {},
      platform: 'darwin',
      execPath: '/Applications/BotArk.app/Contents/MacOS/BotArk',
      exePath: '/Applications/BotArk.app/Contents/MacOS/BotArk',
      appDataPath: '/Users/tester/Library/Application Support',
      defaultUserDataPath: '/Users/tester/Library/Application Support/botark'
    })
    expect(macData.dir).toBe('/Users/tester/Library/Application Support/botark')

    const winData = resolveUserDataDir({
      argv: ['C:\\Program Files\\BotArk\\BotArk.exe'],
      env: {},
      platform: 'win32',
      execPath: 'C:\\Program Files\\BotArk\\BotArk.exe',
      exePath: 'C:\\Program Files\\BotArk\\BotArk.exe',
      appDataPath: 'C:\\Users\\tester\\AppData\\Roaming',
      defaultUserDataPath: 'C:\\Users\\tester\\AppData\\Roaming\\botark'
    })
    expect(winData.dir).toBe('C:\\Users\\tester\\AppData\\Roaming\\botark')
  })
})
