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

it('restricts OAuth to the main frame and rejects renderer-supplied URLs', async () => {
  const start = handlers.get('desktop-hub:oauth-start')!
  const cancel = handlers.get('desktop-hub:oauth-cancel')!
  await expect(start(subframeEvent, 'hub-main', 'github')).rejects.toThrow(/Unauthorized IPC sender/)
  expect(() => cancel(webviewEvent, 'hub-main')).toThrow(/Unauthorized IPC sender/)
  await expect(start(validEvent, 'hub-main', 'https://redirect.invalid')).resolves.toEqual({
    ok: false, errorCode: 'AUTH_FAILED'
  })
})
