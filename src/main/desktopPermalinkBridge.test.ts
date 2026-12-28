import { describe, expect, it, vi } from 'vitest'
import { DESKTOP_PERMALINK_CHANNELS } from '@shared/desktopPermalink'

const mockHandlers = new Map<string, (...args: unknown[]) => unknown>()
const mockListeners = new Map<string, (...args: unknown[]) => unknown>()

vi.mock('electron', () => ({
  ipcMain: {
    removeHandler: (channel: string) => mockHandlers.delete(channel),
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => mockHandlers.set(channel, fn),
    removeAllListeners: (channel: string) => mockListeners.delete(channel),
    on: (channel: string, fn: (...args: unknown[]) => unknown) => mockListeners.set(channel, fn)
  }
}))

import {
  createDesktopPermalinkQueue,
  findDesktopPermalinkArg,
  registerDesktopPermalinkIpc,
  validateDesktopPermalinkForConfiguredHubs,
  type DesktopPermalinkHubProfileLike
} from './desktopPermalinkBridge'

const CONFIGURED_PROFILES: readonly DesktopPermalinkHubProfileLike[] = [
  {
    hubId: 'hub-alpha',
    endpointUrl: 'https://bots.example.test',
    publicOrigin: 'https://bots.example.test'
  },
  {
    hubId: 'hub-local',
    endpointUrl: 'http://127.0.0.1:18741'
  }
]

describe('RHEA-736 / RHEA-645 desktopPermalinkBridge security & IPC guard', () => {
  it('accepts configured HTTPS Hub permalinks and botark:// deep links', () => {
    const httpsRes = validateDesktopPermalinkForConfiguredHubs(
      'https://bots.example.test/c/conv_synth_group_long/m/msg_synth_0042',
      CONFIGURED_PROFILES
    )
    expect(httpsRes.ok).toBe(true)
    if (httpsRes.ok) {
      expect(httpsRes.forwarded.conversationId).toBe('conv_synth_group_long')
      expect(httpsRes.forwarded.messageId).toBe('msg_synth_0042')
      expect(httpsRes.forwarded.origin).toBe('https://bots.example.test')
    }

    const nativeRes = validateDesktopPermalinkForConfiguredHubs(
      'botark://c/conv_synth_group_long/m/msg_synth_0042?hub=hub-alpha&origin=https%3A%2F%2Fbots.example.test',
      CONFIGURED_PROFILES
    )
    expect(nativeRes.ok).toBe(true)
    if (nativeRes.ok) {
      expect(nativeRes.forwarded.scheme).toBe('botark')
      expect(nativeRes.forwarded.hubId).toBe('hub-alpha')
    }

    const loopbackRes = validateDesktopPermalinkForConfiguredHubs(
      'http://127.0.0.1:18741/c/conv.v1.dot/m/msg.2026.01',
      CONFIGURED_PROFILES
    )
    expect(loopbackRes.ok).toBe(true)
  })

  it('rejects unconfigured origins, unpaired hubIds, credentials, tokens, and malicious URLs', () => {
    const unconfiguredOrigin = validateDesktopPermalinkForConfiguredHubs(
      'https://evil.example.test/c/conv_1/m/msg_1',
      CONFIGURED_PROFILES
    )
    expect(unconfiguredOrigin.ok).toBe(false)
    if (!unconfiguredOrigin.ok) expect(unconfiguredOrigin.code).toBe('UNCONFIGURED_HUB_ORIGIN')

    const unconfiguredBotark = validateDesktopPermalinkForConfiguredHubs(
      'botark://c/conv_1/m/msg_1?hub=hub-unpaired-gamma&origin=https%3A%2F%2Fgamma.example.test',
      CONFIGURED_PROFILES
    )
    expect(unconfiguredBotark.ok).toBe(false)
    if (!unconfiguredBotark.ok) expect(unconfiguredBotark.code).toBe('UNCONFIGURED_HUB_ORIGIN')

    const credentialUrl = validateDesktopPermalinkForConfiguredHubs(
      'https://user:pass@bots.example.test/c/conv_1/m/msg_1',
      CONFIGURED_PROFILES
    )
    expect(credentialUrl.ok).toBe(false)

    const tokenUrl = validateDesktopPermalinkForConfiguredHubs(
      'https://bots.example.test/c/conv_1/m/msg_1?token=synth_secret',
      CONFIGURED_PROFILES
    )
    expect(tokenUrl.ok).toBe(false)

    const traversalUrl = validateDesktopPermalinkForConfiguredHubs(
      'botark://c/../secret/m/msg_1?hub=hub-alpha',
      CONFIGURED_PROFILES
    )
    expect(traversalUrl.ok).toBe(false)
  })

  it('extracts deep-link args from OS argv and queues until renderer ready', () => {
    expect(
      findDesktopPermalinkArg([
        '/usr/bin/botark',
        '--flag',
        'botark://c/conv_1/m/msg_1?hub=hub-alpha'
      ])
    ).toBe('botark://c/conv_1/m/msg_1?hub=hub-alpha')
    expect(findDesktopPermalinkArg(['/usr/bin/botark', '--open-grok-login'])).toBeNull()

    const delivered: string[] = []
    const queue = createDesktopPermalinkQueue((ev) => delivered.push(ev.canonicalPath))
    const valid = validateDesktopPermalinkForConfiguredHubs(
      'https://bots.example.test/c/conv_1/m/msg_1',
      CONFIGURED_PROFILES
    )
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      queue.enqueue(valid.forwarded)
      expect(delivered).toEqual([])
      queue.rendererReady()
      expect(delivered).toEqual(['/c/conv_1/m/msg_1'])
    }
  })

  it('enforces mainWindow mainFrame sender guard on IPC open & ready handlers (RHEA-645)', () => {
    const mainFrame = { id: 'main-frame' }
    const subFrame = { id: 'sub-frame' }
    const webContents = { mainFrame, isDestroyed: () => false }
    const mainWindow = { webContents, isDestroyed: () => false } as unknown as import('electron').BrowserWindow

    const delivered: string[] = []
    const queue = createDesktopPermalinkQueue((ev) => delivered.push(ev.canonicalPath))
    registerDesktopPermalinkIpc(() => mainWindow, () => CONFIGURED_PROFILES, queue)

    const openHandler = mockHandlers.get(DESKTOP_PERMALINK_CHANNELS.open)!
    const readyListener = mockListeners.get(DESKTOP_PERMALINK_CHANNELS.ready)!

    // Unauthorized subframe is rejected
    expect(() =>
      openHandler(
        { sender: webContents, senderFrame: subFrame },
        'https://bots.example.test/c/conv_1/m/msg_1'
      )
    ).toThrow(/Unauthorized IPC sender/)

    // Subframe ready signal is ignored
    readyListener({ sender: webContents, senderFrame: subFrame })

    // Main frame open queues until main frame signals ready
    const res = openHandler(
      { sender: webContents, senderFrame: mainFrame },
      'https://bots.example.test/c/conv_1/m/msg_1'
    ) as { ok: boolean }
    expect(res.ok).toBe(true)
    expect(delivered).toEqual([])

    readyListener({ sender: webContents, senderFrame: mainFrame })
    expect(delivered).toEqual(['/c/conv_1/m/msg_1'])
  })
})
