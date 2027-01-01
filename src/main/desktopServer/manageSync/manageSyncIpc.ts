import { join } from 'node:path'
import { app, ipcMain, safeStorage, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { MANAGE_SHARING_CHANNELS, type ManageShareRef } from '@shared/manageSync'
import { asObj } from '@shared/parse'
import { setGrokAccountListener } from '../../grok/grokAccountEvents'
import { grokIdentityFingerprint, loadGrokCredential } from '../../grok/grokSandAuth'
import type { DesktopHubProxyService } from '../hubProxyService'
import type { LocalExecutionNodeManager } from '../localExecutionNode'
import type { RelaySessionStore } from '../relaySessionStore'
import type { DesktopServerProfileStore } from '../serverProfileStore'
import { ManageSyncService } from './manageSyncService'
import { ManageSyncStore } from './manageSyncStore'

export interface ManageSyncWiring {
  readonly profiles: DesktopServerProfileStore
  readonly proxy: DesktopHubProxyService
  readonly bindings: RelaySessionStore
  /** Asked late: the node manager itself reports to this service. */
  readonly node: () => LocalExecutionNodeManager
}

export function createManageSyncService(wiring: ManageSyncWiring): ManageSyncService {
  const service = new ManageSyncService({
    state: new ManageSyncStore(join(app.getPath('userData'), 'manage-sync.json')),
    profiles: wiring.profiles,
    isMac: process.platform === 'darwin',
    node: () => {
      const { enabled, hubId, accountId, nodeId } = wiring.node().getStatus()
      return enabled && hubId && accountId ? { hubId, accountId, nodeId } : undefined
    },
    timestampMs: (hubId) => Math.round(Date.now() + wiring.proxy.getClockOffsetMs(hubId)),
    binding: (routeKey) => wiring.bindings.getBinding(routeKey),
    identity: async (accountId) => {
      const credential = await loadGrokCredential(accountId)
      return credential ? grokIdentityFingerprint(credential.tokens.accessToken) : undefined
    },
    readList: async (kind, accountId, agentId, signal) => {
      const { readGrokListForSync } = await import('../../grok/grokManageRuntime')
      return readGrokListForSync(kind, accountId, agentId, signal)
    },
    seal: async (text) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('safe_storage_unavailable')
      return safeStorage.encryptString(text).toString('base64')
    },
    open: async (sealed) => safeStorage.decryptString(Buffer.from(sealed, 'base64'))
  })
  setGrokAccountListener({
    accountGone: (accountId) => service.grokAccountGone(accountId),
    changed: (accountId, agentId, category) => service.noteChanged(accountId, agentId, category)
  })
  return service
}

function shareRef(raw: unknown): ManageShareRef {
  const value = asObj(raw)
  const field = (key: keyof ManageShareRef): string => {
    const text = value?.[key]
    if (typeof text !== 'string' || !text.trim() || text.length > 512) throw new TypeError('Invalid sharing request')
    return text.trim()
  }
  return {
    hubId: field('hubId'),
    accountId: field('accountId'),
    bot: field('bot'),
    localAccountId: field('localAccountId'),
    agentId: field('agentId')
  }
}

export function registerManageSyncIpc(
  service: ManageSyncService,
  assertSender: (event: IpcMainInvokeEvent) => void,
  getMainWindow: () => BrowserWindow | null
): void {
  const handle = (channel: string, work: (ref: ManageShareRef, extra: unknown) => unknown): void => {
    ipcMain.handle(channel, (event, raw: unknown, extra: unknown) => {
      assertSender(event)
      return work(shareRef(raw), extra)
    })
  }
  handle(MANAGE_SHARING_CHANNELS.getState, (ref) => service.getState(ref))
  handle(MANAGE_SHARING_CHANNELS.preview, (ref) => service.preview(ref))
  handle(MANAGE_SHARING_CHANNELS.disable, (ref) => service.disable(ref))
  handle(MANAGE_SHARING_CHANNELS.allow, (ref, raw) => {
    const input = asObj(raw)
    const { grantees, previewId } = input ?? {}
    if (!Array.isArray(grantees) || typeof previewId !== 'string') throw new TypeError('Invalid sharing request')
    return service.allow(ref, grantees as string[], previewId)
  })
  service.onChanged(() => {
    const win = getMainWindow()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    try {
      win.webContents.send(MANAGE_SHARING_CHANNELS.changed)
    } catch {
      /* the window may be reloading */
    }
  })
}
