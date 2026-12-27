import { app, ipcMain, safeStorage, type BrowserWindow } from 'electron'
import {
  DESKTOP_EXECUTION_NODE_CHANNELS,
  DESKTOP_NETWORK_POLICY_CHANNELS,
  DESKTOP_SERVER_PROFILE_CHANNELS,
  type DesktopExecutionNodeConfigInput,
  type DesktopHubProxyRequestInput,
  type DesktopHubRefreshSessionInput,
  type DesktopServerAbortScopeInput,
  type DesktopServerNamespaceRef,
  type DesktopServerProfileUpsertInput,
  type DesktopServerSessionCredentialInput,
  type DesktopServerSetActiveInput,
  type DesktopServerTestConnectionInput
} from '@shared/desktopServerBridge'
import { assertMainWindowMainFrameSender } from '../ipcSecurityGuard'
import { stopMobileSyncServer } from '../mobileSync/mobileSyncIpc'
import { NativeHubSocket } from './nativeHubSocket'
import { DesktopHubProxyService } from './hubProxyService'
import { probeHubHealth } from './hubTransport'
import { LocalExecutionNodeManager } from './localExecutionNode'
import { getDesktopNetworkPolicySnapshot } from './networkSecurity'
import { DesktopServerProfileStore } from './serverProfileStore'

let storeSingleton: DesktopServerProfileStore | null = null
let nodeManagerSingleton: LocalExecutionNodeManager | null = null
let proxyServiceSingleton: DesktopHubProxyService | null = null
const nativeSocket = new NativeHubSocket()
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

export function getDesktopHubProxyService(): DesktopHubProxyService {
  if (!proxyServiceSingleton) {
    proxyServiceSingleton = new DesktopHubProxyService({
      store: getDesktopServerProfileStore()
    })
  }
  return proxyServiceSingleton
}

export function shouldAutoStartLegacyLanSync(): boolean {
  return getDesktopServerProfileStore().shouldAutoStartLegacyMobileSync()
}

export async function stopDesktopExecutionNode(): Promise<void> {
  nativeSocket.reset()
  proxyServiceSingleton?.abortScope()
  if (nodeManagerSingleton) {
    await nodeManagerSingleton.stop().catch(() => undefined)
  }
}

function broadcastProfilesChanged(getMainWindow: () => BrowserWindow | null): void {
  nativeSocket.revalidate()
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
  const proxyService = getDesktopHubProxyService()

  let socketOwner: Electron.WebContents | undefined
  const assertMainWindowSender = (
    event: Parameters<typeof assertMainWindowMainFrameSender>[0]
  ) => assertMainWindowMainFrameSender(event, getMainWindow, 'desktop server bridge')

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
    assertMainWindowSender(event)
    return store.listProfiles()
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.getActive, (event) => {
    assertMainWindowSender(event)
    return store.getActiveSelection()
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.upsert, async (event, rawInput: unknown) => {
    assertMainWindowSender(event)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid server profile upsert payload.')
    }
    const result = await store.upsertProfile(rawInput as DesktopServerProfileUpsertInput)
    if (result.ok) broadcastProfilesChanged(getMainWindow)
    return result
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.remove, async (event, hubId: unknown) => {
    assertMainWindowSender(event)
    if (typeof hubId !== 'string') throw new TypeError('hubId must be a string.')
    const cleanHubId = hubId.trim()
    nativeSocket.reset({ hubId: cleanHubId })
    proxyService.abortScope({ hubId: cleanHubId })
    const activeNode = nodeManager.getStatus()
    if (activeNode.hubId === cleanHubId && activeNode.status !== 'offline') {
      await nodeManager.setOffline('hub_profile_removed')
    }
    const result = await store.removeProfile(cleanHubId)
    if (result.ok) broadcastProfilesChanged(getMainWindow)
    return result
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.setActive, async (event, rawInput: unknown) => {
    assertMainWindowSender(event)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid active server selection payload.')
    }
    const prev = store.getActiveSelection()
    const nextInput = rawInput as DesktopServerSetActiveInput
    const switching =
      prev.hubId &&
      (prev.hubId !== nextInput.hubId ||
        (nextInput.accountId !== undefined && prev.accountId !== nextInput.accountId))

    if (switching) {
      nativeSocket.reset()
      proxyService.abortScope({
        hubId: prev.hubId,
        ...(prev.accountId ? { accountId: prev.accountId } : {})
      })
      const activeNode = nodeManager.getStatus()
      if (activeNode.hubId === prev.hubId && activeNode.status !== 'offline') {
        await nodeManager.setOffline('switched_hub_or_account')
      }
    }

    const result = await store.setActiveSelection(nextInput)
    if (result.ok) broadcastProfilesChanged(getMainWindow)
    return result
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.testConnection, async (event, rawInput: unknown) => {
    assertMainWindowSender(event)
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
      capabilities: input.capabilities,
      timeoutMs: input.timeoutMs
    })

    if (existing) {
      await store.recordConnectionProbeResult(existing.hubId, result)
      broadcastProfilesChanged(getMainWindow)
    }
    return result
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.saveSession, async (event, rawInput: unknown) => {
    assertMainWindowSender(event)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid session credential payload.')
    }
    nativeSocket.reset(rawInput as DesktopServerSessionCredentialInput)
    const status = await store.saveSessionCredential(rawInput as DesktopServerSessionCredentialInput)
    broadcastProfilesChanged(getMainWindow)
    return status
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.getSessionStatus, (event, rawRef: unknown) => {
    assertMainWindowSender(event)
    if (!rawRef || typeof rawRef !== 'object' || Array.isArray(rawRef)) {
      throw new TypeError('Invalid namespace reference.')
    }
    return store.getSessionStatus(rawRef as DesktopServerNamespaceRef)
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.clearSession, async (event, rawRef: unknown) => {
    assertMainWindowSender(event)
    if (!rawRef || typeof rawRef !== 'object' || Array.isArray(rawRef)) {
      throw new TypeError('Invalid namespace reference.')
    }
    const ref = rawRef as DesktopServerNamespaceRef
    nativeSocket.reset({ hubId: ref.hubId.trim(), accountId: ref.accountId.trim() })
    proxyService.abortScope({ hubId: ref.hubId.trim(), accountId: ref.accountId.trim() })
    const activeNode = nodeManager.getStatus()
    if (activeNode.hubId === ref.hubId.trim() && activeNode.accountId === ref.accountId.trim()) {
      await nodeManager.setOffline('session_cleared')
    }
    const result = await store.clearSession(ref)
    broadcastProfilesChanged(getMainWindow)
    return result
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.proxyRequest, async (event, rawInput: unknown) => {
    assertMainWindowSender(event)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid Hub proxy request payload.')
    }
    const res = await proxyService.executeProxyRequest(rawInput as DesktopHubProxyRequestInput)
    if (res.sessionUpdated) broadcastProfilesChanged(getMainWindow)
    return res
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.refreshSession, async (event, rawInput: unknown) => {
    assertMainWindowSender(event)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid refreshSession payload.')
    }
    const res = await proxyService.refreshSession(rawInput as DesktopHubRefreshSessionInput)
    broadcastProfilesChanged(getMainWindow)
    return res
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.issueWsTicket, (event, rawRef: unknown) => {
    assertMainWindowSender(event)
    if (!rawRef || typeof rawRef !== 'object' || Array.isArray(rawRef)) {
      throw new TypeError('Invalid issueWsTicket payload.')
    }
    const owner = event.sender
    if (owner !== socketOwner) {
      socketOwner = owner
      const closeOwned = () => {
        if (owner === socketOwner) nativeSocket.reset()
      }
      owner.once('destroyed', closeOwned)
      owner.on('render-process-gone', closeOwned)
      owner.on('did-start-navigation', (details) => {
        if (details.isMainFrame && !details.isSameDocument) closeOwned()
      })
    }
    const frame = event.senderFrame
    return nativeSocket.prepare(rawRef as DesktopServerNamespaceRef, store, proxyService, (payload) => {
      if (!owner.isDestroyed() && owner === getMainWindow()?.webContents && owner.mainFrame === frame) {
        try {
          owner.send(DESKTOP_SERVER_PROFILE_CHANNELS.socketEvent, payload)
        } catch {
          nativeSocket.reset()
        }
      }
    })
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.socket, (event, command) => {
    assertMainWindowSender(event)
    return nativeSocket.command(command)
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.abortScope, (event, rawInput: unknown) => {
    assertMainWindowSender(event)
    const input =
      rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
        ? (rawInput as DesktopServerAbortScopeInput)
        : {}
    nativeSocket.reset(input)
    const abortedCount = proxyService.abortScope(input)
    return { ok: true as const, abortedCount }
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.getStorageHealth, (event) => {
    assertMainWindowSender(event)
    return store.getStorageHealth()
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.getLegacyLanMigration, (event) => {
    assertMainWindowSender(event)
    return store.getLegacyLanMigrationStatus()
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.dismissLegacyLanMigration, async (event) => {
    assertMainWindowSender(event)
    const status = await store.dismissLegacyLanMigration()
    broadcastProfilesChanged(getMainWindow)
    return status
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.disableLegacyLanSync, async (event) => {
    assertMainWindowSender(event)
    await stopMobileSyncServer()
    const status = await store.markLegacyLanDisabledOnDisk()
    broadcastProfilesChanged(getMainWindow)
    return status
  })

  ipcMain.handle(DESKTOP_EXECUTION_NODE_CHANNELS.getStatus, (event) => {
    assertMainWindowSender(event)
    return nodeManager.getStatus()
  })

  ipcMain.handle(DESKTOP_EXECUTION_NODE_CHANNELS.configure, (event, rawInput: unknown) => {
    assertMainWindowSender(event)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid execution node config payload.')
    }
    return nodeManager.configure(rawInput as DesktopExecutionNodeConfigInput)
  })

  ipcMain.handle(DESKTOP_EXECUTION_NODE_CHANNELS.heartbeatNow, (event) => {
    assertMainWindowSender(event)
    return nodeManager.heartbeatNow()
  })

  ipcMain.handle(DESKTOP_EXECUTION_NODE_CHANNELS.setOffline, (event, reason: unknown) => {
    assertMainWindowSender(event)
    return nodeManager.setOffline(typeof reason === 'string' && reason.trim() ? reason.trim() : 'desktop_offline')
  })

  ipcMain.handle(DESKTOP_NETWORK_POLICY_CHANNELS.getPolicySnapshot, (event) => {
    assertMainWindowSender(event)
    return getDesktopNetworkPolicySnapshot(store.listProfiles())
  })
}
