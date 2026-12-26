import { app, ipcMain, safeStorage, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import {
  DESKTOP_EXECUTION_NODE_CHANNELS,
  DESKTOP_NETWORK_POLICY_CHANNELS,
  DESKTOP_SERVER_PROFILE_CHANNELS,
  type DesktopExecutionNodeConfigInput,
  type DesktopServerNamespaceRef,
  type DesktopServerProfileUpsertInput,
  type DesktopServerSessionCredentialInput,
  type DesktopServerSetActiveInput,
  type DesktopServerTestConnectionInput
} from '@shared/desktopServerBridge'
import { stopMobileSyncServer } from '../mobileSync/mobileSyncIpc'
import { probeHubHealth } from './hubTransport'
import { LocalExecutionNodeManager } from './localExecutionNode'
import { getDesktopNetworkPolicySnapshot } from './networkSecurity'
import { DesktopServerProfileStore } from './serverProfileStore'

let storeSingleton: DesktopServerProfileStore | null = null
let nodeManagerSingleton: LocalExecutionNodeManager | null = null
let registered = false

export function getDesktopServerProfileStore(): DesktopServerProfileStore {
  if (!storeSingleton) {
    storeSingleton = new DesktopServerProfileStore({
      userDataDir: app.getPath('userData'),
      safeStorage
    })
  }
  return storeSingleton
}

export function getLocalExecutionNodeManager(): LocalExecutionNodeManager {
  if (!nodeManagerSingleton) {
    nodeManagerSingleton = new LocalExecutionNodeManager({
      store: getDesktopServerProfileStore()
    })
  }
  return nodeManagerSingleton
}

export function shouldAutoStartLegacyLanSync(): boolean {
  return getDesktopServerProfileStore().shouldAutoStartLegacyMobileSync()
}

export async function stopDesktopExecutionNode(): Promise<void> {
  if (nodeManagerSingleton) {
    await nodeManagerSingleton.stop().catch(() => undefined)
  }
}

function assertMainWindowSender(
  event: IpcMainInvokeEvent,
  getMainWindow: () => BrowserWindow | null
): void {
  const win = getMainWindow()
  if (!win || win.isDestroyed()) {
    throw new Error('Desktop main window is unavailable.')
  }
  const contents = win.webContents
  if (!event.senderFrame || event.sender !== contents || event.senderFrame !== contents.mainFrame) {
    throw new Error('Unauthorized IPC sender: desktop server bridge is restricted to the main renderer frame.')
  }
}

function broadcastProfilesChanged(getMainWindow: () => BrowserWindow | null): void {
  const win = getMainWindow()
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  const store = getDesktopServerProfileStore()
  try {
    win.webContents.send(DESKTOP_SERVER_PROFILE_CHANNELS.changed, {
      profiles: store.listProfiles(),
      active: store.getActiveSelection(),
      legacyLanMigration: store.getLegacyLanMigrationStatus()
    })
  } catch {
    /* renderer may be reloading */
  }
}

export function registerDesktopServerIpc(getMainWindow: () => BrowserWindow | null): void {
  if (registered) return
  registered = true

  const store = getDesktopServerProfileStore()
  const nodeManager = getLocalExecutionNodeManager()

  nodeManager.onStatusChanged((status) => {
    const win = getMainWindow()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    try {
      win.webContents.send(DESKTOP_EXECUTION_NODE_CHANNELS.statusChanged, status)
    } catch {
      /* renderer may be reloading */
    }
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.list, (event) => {
    assertMainWindowSender(event, getMainWindow)
    return store.listProfiles()
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.getActive, (event) => {
    assertMainWindowSender(event, getMainWindow)
    return store.getActiveSelection()
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.upsert, async (event, rawInput: unknown) => {
    assertMainWindowSender(event, getMainWindow)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid server profile upsert payload.')
    }
    const result = await store.upsertProfile(rawInput as DesktopServerProfileUpsertInput)
    if (result.ok) broadcastProfilesChanged(getMainWindow)
    return result
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.remove, async (event, hubId: unknown) => {
    assertMainWindowSender(event, getMainWindow)
    if (typeof hubId !== 'string') throw new TypeError('hubId must be a string.')
    const activeNode = nodeManager.getStatus()
    if (activeNode.hubId === hubId.trim() && activeNode.status !== 'offline') {
      await nodeManager.setOffline('hub_profile_removed')
    }
    const result = await store.removeProfile(hubId)
    if (result.ok) broadcastProfilesChanged(getMainWindow)
    return result
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.setActive, async (event, rawInput: unknown) => {
    assertMainWindowSender(event, getMainWindow)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid active server selection payload.')
    }
    const result = await store.setActiveSelection(rawInput as DesktopServerSetActiveInput)
    if (result.ok) broadcastProfilesChanged(getMainWindow)
    return result
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.testConnection, async (event, rawInput: unknown) => {
    assertMainWindowSender(event, getMainWindow)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid testConnection payload.')
    }
    const input = rawInput as DesktopServerTestConnectionInput
    const existing = input.hubId ? store.getProfile(input.hubId.trim()) : undefined
    const endpointUrl = input.endpointUrl ?? existing?.endpointUrl
    if (!endpointUrl) {
      return {
        ok: false,
        hubId: input.hubId,
        errorCode: 'hub_not_found',
        errorMessage: 'Either endpointUrl or an existing hubId is required.'
      }
    }

    const result = await probeHubHealth({
      expectedHubId: input.hubId?.trim() || undefined,
      endpointUrl,
      kind: input.kind ?? existing?.kind ?? 'standalone_hub',
      allowIsolatedLoopback: input.allowIsolatedLoopback ?? existing?.allowIsolatedLoopback,
      legacyLanOptInConfirmed: input.legacyLanOptInConfirmed ?? existing?.legacyLanOptInConfirmed,
      trustedCertPinSha256: input.trustedCertPinSha256 ?? existing?.trustedCertPinSha256,
      clientVersion: input.clientVersion ?? app.getVersion(),
      timeoutMs: input.timeoutMs
    })

    if (existing) {
      await store.recordConnectionProbeResult(existing.hubId, result)
      broadcastProfilesChanged(getMainWindow)
    }
    return result
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.saveSession, async (event, rawInput: unknown) => {
    assertMainWindowSender(event, getMainWindow)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid session credential payload.')
    }
    const status = await store.saveSessionCredential(rawInput as DesktopServerSessionCredentialInput)
    broadcastProfilesChanged(getMainWindow)
    return status
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.getSessionStatus, (event, rawRef: unknown) => {
    assertMainWindowSender(event, getMainWindow)
    if (!rawRef || typeof rawRef !== 'object' || Array.isArray(rawRef)) {
      throw new TypeError('Invalid namespace reference.')
    }
    return store.getSessionStatus(rawRef as DesktopServerNamespaceRef)
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.clearSession, async (event, rawRef: unknown) => {
    assertMainWindowSender(event, getMainWindow)
    if (!rawRef || typeof rawRef !== 'object' || Array.isArray(rawRef)) {
      throw new TypeError('Invalid namespace reference.')
    }
    const ref = rawRef as DesktopServerNamespaceRef
    const activeNode = nodeManager.getStatus()
    if (activeNode.hubId === ref.hubId.trim() && activeNode.accountId === ref.accountId.trim()) {
      await nodeManager.setOffline('session_cleared')
    }
    const result = await store.clearSession(ref)
    broadcastProfilesChanged(getMainWindow)
    return result
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.getLegacyLanMigration, (event) => {
    assertMainWindowSender(event, getMainWindow)
    return store.getLegacyLanMigrationStatus()
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.dismissLegacyLanMigration, async (event) => {
    assertMainWindowSender(event, getMainWindow)
    const status = await store.dismissLegacyLanMigration()
    broadcastProfilesChanged(getMainWindow)
    return status
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.disableLegacyLanSync, async (event) => {
    assertMainWindowSender(event, getMainWindow)
    await stopMobileSyncServer()
    const status = await store.markLegacyLanDisabledOnDisk()
    broadcastProfilesChanged(getMainWindow)
    return status
  })

  ipcMain.handle(DESKTOP_EXECUTION_NODE_CHANNELS.getStatus, (event) => {
    assertMainWindowSender(event, getMainWindow)
    return nodeManager.getStatus()
  })

  ipcMain.handle(DESKTOP_EXECUTION_NODE_CHANNELS.configure, (event, rawInput: unknown) => {
    assertMainWindowSender(event, getMainWindow)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid execution node config payload.')
    }
    return nodeManager.configure(rawInput as DesktopExecutionNodeConfigInput)
  })

  ipcMain.handle(DESKTOP_EXECUTION_NODE_CHANNELS.heartbeatNow, (event) => {
    assertMainWindowSender(event, getMainWindow)
    return nodeManager.heartbeatNow()
  })

  ipcMain.handle(DESKTOP_EXECUTION_NODE_CHANNELS.setOffline, (event, reason: unknown) => {
    assertMainWindowSender(event, getMainWindow)
    return nodeManager.setOffline(typeof reason === 'string' && reason.trim() ? reason.trim() : 'desktop_offline')
  })

  ipcMain.handle(DESKTOP_NETWORK_POLICY_CHANNELS.getPolicySnapshot, (event) => {
    assertMainWindowSender(event, getMainWindow)
    return getDesktopNetworkPolicySnapshot(store.listProfiles())
  })
}
