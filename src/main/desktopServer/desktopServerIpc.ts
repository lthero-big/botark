import { app, ipcMain, safeStorage, type BrowserWindow } from 'electron'
import {
  DESKTOP_EXECUTION_NODE_CHANNELS,
  DESKTOP_NETWORK_POLICY_CHANNELS,
  DESKTOP_SERVER_PROFILE_CHANNELS,
  type DesktopBeginMainSessionGrantInput,
  type DesktopConfirmMainSessionGrantInput,
  type DesktopExecutionNodeConfigInput,
  type DesktopHubProxyRequestInput,
  type DesktopHubRefreshSessionInput,
  type DesktopReconcileMainSessionGrantsInput,
  type DesktopRevokeMainSessionGrantInput,
  type DesktopServerAbortScopeInput,
  type DesktopServerEndedLogin,
  type DesktopServerNamespaceRef,
  type DesktopServerProfileUpsertInput,
  type DesktopServerSessionCredentialInput,
  type DesktopServerSetActiveInput,
  type DesktopServerTestConnectionInput
} from '@shared/desktopServerBridge'
import { extractGrokAgentIds } from '@shared/grokAgentId'
import { assertMainWindowMainFrameSender } from '../ipcSecurityGuard'
import {
  configureGrokMainSessionCoordinator,
  getGrokMainSessionCoordinator,
  GrokMainSessionCoordinator
} from '../grok/grokMainSessionCoordinator'
import { clientForGrokAccount } from '../grok/grokRpc'
import { stopMobileSyncServer } from '../mobileSync/mobileSyncIpc'
import { authFailure, validDesktopInvite } from './desktopAuth'
import { DesktopHubProxyService } from './hubProxyService'
import { probeHubHealth } from './hubTransport'
import { geminiRelay } from './geminiRelay'
import { grokRelay } from './grokRelay'
import { museRelay } from './museRelay'
import { LocalRelayWorker, LocalExecutionNodeManager } from './localExecutionNode'
import { createManageSyncService, registerManageSyncIpc } from './manageSync/manageSyncIpc'
import type { ManageSyncService } from './manageSync/manageSyncService'
import { WITHDRAWAL_NOT_SAVED } from '@shared/manageSync'
import { NativeHubSocket } from './nativeHubSocket'
import { getDesktopNetworkPolicySnapshot } from './networkSecurity'
import { RelayMainSessionGrantStore } from './relayMainSessionGrantStore'
import { RelaySessionStore } from './relaySessionStore'
import { DesktopServerProfileStore } from './serverProfileStore'
import {
  supportsLocalAutoCollabRelay,
  supportsLocalIsolatedFreshSession,
  supportsLocalMainSessionDirectDm
} from '@shared/hub/botAvailability'

let storeSingleton: DesktopServerProfileStore | null = null
let relaySessionStoreSingleton: RelaySessionStore | null = null
let relayMainSessionGrantStoreSingleton: RelayMainSessionGrantStore | null = null
let nodeManagerSingleton: LocalExecutionNodeManager | null = null
let proxyServiceSingleton: DesktopHubProxyService | null = null
let manageSyncSingleton: ManageSyncService | null = null
let grokCoordinatorInitialized = false
const nativeSocket = new NativeHubSocket()
let registered = false
let pendingOAuth: { hubId: string; controller: AbortController } | undefined

function cancelOAuth(hubId?: string): void {
  if (!hubId || pendingOAuth?.hubId === hubId) pendingOAuth?.controller.abort()
}

export function getDesktopServerProfileStore(): DesktopServerProfileStore {
  if (!storeSingleton) {
    storeSingleton = new DesktopServerProfileStore({
      userDataDir: app.getPath('userData'),
      safeStorage
    })
  }
  return storeSingleton
}

export function getRelaySessionStore(): RelaySessionStore {
  if (!relaySessionStoreSingleton) {
    relaySessionStoreSingleton = new RelaySessionStore({
      userDataDir: app.getPath('userData')
    })
  }
  return relaySessionStoreSingleton
}

export function getRelayMainSessionGrantStore(): RelayMainSessionGrantStore {
  if (!relayMainSessionGrantStoreSingleton) {
    relayMainSessionGrantStoreSingleton = new RelayMainSessionGrantStore({
      userDataDir: app.getPath('userData')
    })
  }
  return relayMainSessionGrantStoreSingleton
}

function ensurePersistentGrokCoordinator(): GrokMainSessionCoordinator {
  if (!grokCoordinatorInitialized) {
    grokCoordinatorInitialized = true
    return configureGrokMainSessionCoordinator(
      new GrokMainSessionCoordinator({
        userDataDir: app.getPath('userData')
      })
    )
  }
  return getGrokMainSessionCoordinator()
}

export function getLocalExecutionNodeManager(): LocalExecutionNodeManager {
  if (!nodeManagerSingleton) {
    const sessionStore = getRelaySessionStore()
    const mainGrantStore = getRelayMainSessionGrantStore()
    const coordinator = ensurePersistentGrokCoordinator()
    nodeManagerSingleton = new LocalExecutionNodeManager({
      relay: new LocalRelayWorker(
        new Map([
          ['gemini-web', geminiRelay(sessionStore, sessionStore)],
          ['grok', grokRelay(sessionStore, mainGrantStore, { coordinator })],
          ['meta-muse', museRelay(sessionStore, sessionStore)]
        ])
      ),
      store: getDesktopServerProfileStore(),
      onManageFlag: (hubId, accountId, flag) => getManageSyncService().noteFlag(hubId, accountId, flag)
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

export function getManageSyncService(): ManageSyncService {
  return (manageSyncSingleton ??= createManageSyncService({
    profiles: getDesktopServerProfileStore(),
    proxy: getDesktopHubProxyService(),
    bindings: getRelaySessionStore(),
    node: getLocalExecutionNodeManager
  }))
}

/**
 * Deletes a login here after noting what the Hub still has to be told. If that cannot be noted the
 * login stays: without it nobody could withdraw the copies other devices can see. The caller holds
 * the login lock, so that no new login is saved in between and then treated like the old one.
 */
async function deleteHubLogin<T>(hubId: string, accountId: string | undefined, work: () => Promise<T>): Promise<T> {
  const manageSync = getManageSyncService()
  try {
    await manageSync.hubLoggingOut(hubId, accountId)
  } catch {
    console.warn('[manage-sync] withdrawal not saved, the login was kept')
    throw new Error(WITHDRAWAL_NOT_SAVED)
  }
  try {
    return await work()
  } finally {
    manageSync.hubLogoutDone(hubId, accountId)
  }
}

export function shouldAutoStartLegacyLanSync(): boolean {
  return getDesktopServerProfileStore().shouldAutoStartLegacyMobileSync()
}

export async function stopDesktopExecutionNode(): Promise<void> {
  cancelOAuth()
  proxyServiceSingleton?.abortScope()
  nativeSocket.reset()
  manageSyncSingleton?.stop()
  getGrokMainSessionCoordinator().releaseAll()
  if (nodeManagerSingleton) {
    await nodeManagerSingleton.stop().catch(() => undefined)
  }
}

function broadcastProfilesChanged(getMainWindow: () => BrowserWindow | null): void {
  void nativeSocket.revalidate(getDesktopServerProfileStore())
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

  const manageSync = getManageSyncService()
  registerManageSyncIpc(manageSync, assertMainWindowSender, getMainWindow)
  // A logout from an earlier run may still have to reach the Hub.
  manageSync.kick()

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
    const input = rawInput as DesktopServerProfileUpsertInput
    const cleanHubId = typeof input.hubId === 'string' ? input.hubId.trim() : ''
    const prev = cleanHubId ? store.getProfile(cleanHubId) : undefined
    const result = await store.upsertProfile(input)
    if (result.ok) {
      if (prev && result.profile && prev.endpointUrl !== result.profile.endpointUrl) {
        cancelOAuth(result.profile.hubId)
        proxyService.abortScope({ hubId: result.profile.hubId })
        nodeManager.handleHubEndpointChanged(result.profile.hubId)
      }
      broadcastProfilesChanged(getMainWindow)
    }
    return result
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.remove, async (event, hubId: unknown) => {
    assertMainWindowSender(event)
    if (typeof hubId !== 'string') throw new TypeError('hubId must be a string.')
    const cleanHubId = hubId.trim()
    const result = await store.withLoginLock(() => deleteHubLogin(cleanHubId, undefined, async () => {
      cancelOAuth(cleanHubId)
      proxyService.abortScope({ hubId: cleanHubId })
      nativeSocket.reset({ hubId: cleanHubId })
      const activeNode = nodeManager.getStatus()
      if (activeNode.hubId === cleanHubId && activeNode.status !== 'offline') {
        await nodeManager.setOffline('hub_profile_removed').catch(() => undefined)
      }
      return store.removeProfile(cleanHubId)
    }))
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
      cancelOAuth(prev.hubId ?? undefined)
      proxyService.abortScope({
        hubId: prev.hubId,
        ...(prev.accountId ? { accountId: prev.accountId } : {})
      })
      nativeSocket.reset()
      const activeNode = nodeManager.getStatus()
      if (activeNode.hubId === prev.hubId) {
        // setOffline stops the relay and local access synchronously. Only the old Hub report is remote.
        getRelaySessionStore().setBindings([], new Set())
        void nodeManager.setOffline('switched_hub_or_account').catch(() => undefined)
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
    const input = rawInput as DesktopServerSessionCredentialInput
    nativeSocket.reset({ hubId: input.hubId.trim(), accountId: input.accountId.trim() })
    const status = await store.saveSessionCredential(input)
    nativeSocket.reset(status)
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

  const clearAccount = async (ref: DesktopServerNamespaceRef) => {
    const { hubId, accountId } = ref
    nativeSocket.reset(ref)
    getRelayMainSessionGrantStore().revokeScope(hubId, accountId)
    const activeNode = nodeManager.getStatus()
    if (activeNode.hubId === hubId && activeNode.accountId === accountId) {
      getRelaySessionStore().setBindings([], new Set())
      await nodeManager.setOffline('session_cleared').catch(() => undefined)
    }
    return store.clearSession(ref)
  }

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.clearSession, async (event, rawRef: unknown) => {
    assertMainWindowSender(event)
    if (!rawRef || typeof rawRef !== 'object' || Array.isArray(rawRef)) {
      throw new TypeError('Invalid namespace reference.')
    }
    const ref = rawRef as DesktopServerNamespaceRef
    const [hubId, accountId] = [ref.hubId.trim(), ref.accountId.trim()]
    const result = await store.withLoginLock(() => deleteHubLogin(hubId, accountId, () => {
      cancelOAuth(hubId)
      proxyService.abortScope({ hubId, accountId })
      return clearAccount({ hubId, accountId })
    }))
    broadcastProfilesChanged(getMainWindow)
    return result
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.deleteEndedLogin, async (event, rawLogin: unknown) => {
    assertMainWindowSender(event)
    const login = (rawLogin ?? {}) as Partial<Record<keyof DesktopServerEndedLogin, unknown>>
    const [hubId, accountId, deviceId] = [login.hubId, login.accountId, login.deviceId].map((id) =>
      typeof id === 'string' ? id.trim() : '') as [string, string, string]
    // Without the device nobody can say whether it is this login, so it stays.
    if (!hubId || !accountId || !deviceId) throw new TypeError('Invalid ended login.')
    const replaced = await store.withLoginLock(async () => {
      const stored = store.storedDeviceId({ hubId, accountId })
      if (stored !== undefined && stored !== deviceId) return true
      // A login under way now is a new one: unlike a logout, this does not cancel it.
      await deleteHubLogin(hubId, accountId, () => clearAccount({ hubId, accountId }))
      return false
    })
    if (!replaced) broadcastProfilesChanged(getMainWindow)
    return { ok: true as const, replaced }
  })

  ipcMain.handle('desktop-hub:oauth-start', async (event, hubId: unknown, provider: unknown, invite?: unknown) => {
    assertMainWindowSender(event)
    if (typeof hubId !== 'string' || !hubId.trim() || (provider !== 'google' && provider !== 'github')) {
      return authFailure()
    }
    if (!validDesktopInvite(invite)) return authFailure('INVITE_INVALID')
    if (pendingOAuth) return { ok: false, errorCode: 'OAUTH_IN_PROGRESS' }
    const controller = new AbortController()
    pendingOAuth = { hubId, controller }
    const cancel = (): void => controller.abort()
    event.sender.once('destroyed', cancel)
    event.sender.once('did-start-loading', cancel)
    try {
      const result = await proxyService.startDesktopOAuth(hubId, provider, controller.signal, invite)
      if (result.ok) {
        if (!result.session || result.session.hubId !== hubId) return authFailure()
        nativeSocket.reset(result.session)
        broadcastProfilesChanged(getMainWindow)
      }
      return result
    } catch {
      return authFailure()
    } finally {
      event.sender.removeListener('destroyed', cancel)
      event.sender.removeListener('did-start-loading', cancel)
      pendingOAuth = undefined
    }
  })

  ipcMain.handle('desktop-hub:oauth-cancel', (event, hubId: unknown) => {
    assertMainWindowSender(event)
    if (typeof hubId === 'string' && hubId) cancelOAuth(hubId)
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.proxyRequest, async (event, rawInput: unknown) => {
    assertMainWindowSender(event)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid Hub proxy request payload.')
    }
    const res = await proxyService.executeProxyRequest(rawInput as DesktopHubProxyRequestInput)
    if (res.sessionUpdated) {
      nativeSocket.reset(res.sessionUpdated)
      broadcastProfilesChanged(getMainWindow)
    }
    return res
  })

  ipcMain.handle(DESKTOP_SERVER_PROFILE_CHANNELS.refreshSession, async (event, rawInput: unknown) => {
    assertMainWindowSender(event)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid refreshSession payload.')
    }
    const input = rawInput as DesktopHubRefreshSessionInput
    const res = await proxyService.refreshSession(input)
    if (res.ok) {
      nativeSocket.sessionRefreshed(res.session)
    } else if (res.statusCode === 401 || res.errorCode === 'DEVICE_REVOKED' || res.errorCode === 'USER_DISABLED') {
      nativeSocket.reset({ hubId: input.hubId.trim(), accountId: input.accountId.trim() }, 4401)
    }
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
      } else {
        nativeSocket.reset()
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
    cancelOAuth(input.hubId)
    const abortedCount = proxyService.abortScope(input)
    nativeSocket.reset(input)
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
    const input = rawInput as DesktopExecutionNodeConfigInput
    const active = store.getActiveSelection()
    if (input.hubId !== active.hubId || input.accountId !== active.accountId) throw new Error('Inactive Hub account')
    const exposedKeys = Array.from(new Set((input.exposedBotKeys ?? []).map((k) => k.trim()).filter(Boolean)))
    const directDmKeys = Array.from(new Set((input.directDmBotKeys ?? []).map((k) => k.trim()).filter(Boolean)))
    const mainSessionKeys = Array.from(
      new Set((input.mainSessionDirectDmBotKeys ?? []).map((k) => k.trim()).filter(Boolean))
    )
    const catalog = Array.from(
      new Set(
        [...(input.catalogBotKeys ?? []), ...exposedKeys, ...directDmKeys, ...mainSessionKeys]
          .map((k) => k.trim())
          .filter(Boolean)
      )
    )
    const parseRouteParts = (key: string): [string, string, string, string] | null => {
      const parts = key.split('::')
      if (parts.length !== 4 || parts[0] !== active.hubId || parts[2] !== active.accountId) return null
      return [parts[0]!, parts[1]!, parts[2]!, parts[3]!]
    }
    if (catalog.some((key) => !parseRouteParts(key))) throw new Error('Invalid catalog scope')

    // Orthogonal capability policy table (`RHEA-768 P1-2 / P1-4`, `RHEA-789`, `RHEA-919` / `RHEA-937`):
    // - `exposedBotKeys` (auto-collab/group relay): strictly verified isolated-session providers (`gemini-web`, `meta-muse`)
    // - `directDmBotKeys` (named isolated direct DM relay): strictly `gemini-web`, `meta-muse`
    // - `mainSessionDirectDmBotKeys` (per-bot authorized official main session): strictly `grok` with confirmed local grant + fixed non-empty `agentId`
    // - `dot` (Calpico) and all other local providers stay strictly `catalog_only_manual_bridge`
    const allRelayKeys = Array.from(new Set([...exposedKeys, ...directDmKeys, ...mainSessionKeys]))
    const relayStore = getRelaySessionStore()
    const grantStore = getRelayMainSessionGrantStore()
    const bindings = input.localBindings ?? (input.localBinding ? [input.localBinding] : [])
    const candidateBindings = new Map(relayStore.listBindings().map((b) => [b.routeKey, b]))
    for (const binding of bindings) {
      if (!catalog.includes(binding.routeKey) || !binding.localAccountId?.trim()) {
        throw new Error('Invalid binding')
      }
      candidateBindings.set(binding.routeKey, {
        routeKey: binding.routeKey,
        localAccountId: binding.localAccountId.trim(),
        ...(binding.selectedAgentId?.trim() ? { selectedAgentId: binding.selectedAgentId.trim() } : {})
      })
    }

    for (const key of exposedKeys) {
      const parts = parseRouteParts(key)
      if (!parts || !catalog.includes(key) || !candidateBindings.has(key) || !supportsLocalAutoCollabRelay(parts[1])) {
        throw new Error('Missing local execution grant')
      }
    }
    for (const key of directDmKeys) {
      const parts = parseRouteParts(key)
      if (
        !parts ||
        !catalog.includes(key) ||
        !candidateBindings.has(key) ||
        !supportsLocalIsolatedFreshSession(parts[1])
      ) {
        throw new Error('Missing local direct DM grant')
      }
    }
    const verifiedMainSessionKeys: string[] = []
    for (const key of mainSessionKeys) {
      const parts = parseRouteParts(key)
      const binding = candidateBindings.get(key)
      const agentId = binding?.selectedAgentId?.trim() || ''
      if (
        !parts ||
        !catalog.includes(key) ||
        !binding ||
        !agentId ||
        !supportsLocalMainSessionDirectDm(parts[1]) ||
        !grantStore.hasAuthorizedMainSession({
          hubId: active.hubId!,
          accountId: active.accountId!,
          routeKey: key,
          localAccountId: binding.localAccountId,
          agentId
        })
      ) {
        throw new Error('Missing local main-session direct DM grant')
      }
      verifiedMainSessionKeys.push(key)
    }

    const retainKeys = Array.from(
      new Set([
        ...allRelayKeys,
        ...catalog.filter((k) => {
          const parts = parseRouteParts(k)
          return Boolean(parts && supportsLocalMainSessionDirectDm(parts[1]) && candidateBindings.has(k))
        })
      ])
    )
    const retainSet = new Set(retainKeys)
    relayStore.setBindings(
      retainKeys.map((k) => candidateBindings.get(k)!).filter(Boolean),
      retainSet
    )
    return nodeManager.configure({
      ...input,
      catalogBotKeys: catalog,
      exposedBotKeys: exposedKeys,
      directDmBotKeys: directDmKeys,
      mainSessionDirectDmBotKeys: verifiedMainSessionKeys
    })
  })

  ipcMain.handle(DESKTOP_EXECUTION_NODE_CHANNELS.listMainSessionGrants, (event, rawRef: unknown) => {
    assertMainWindowSender(event)
    if (!rawRef || typeof rawRef !== 'object' || Array.isArray(rawRef)) {
      throw new TypeError('Invalid namespace reference.')
    }
    const ref = rawRef as DesktopServerNamespaceRef
    return getRelayMainSessionGrantStore().listGrantsForScope(ref.hubId, ref.accountId)
  })

  ipcMain.handle(DESKTOP_EXECUTION_NODE_CHANNELS.beginMainSessionGrant, async (event, rawInput: unknown) => {
    assertMainWindowSender(event)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid beginMainSessionGrant payload.')
    }
    const input = rawInput as DesktopBeginMainSessionGrantInput
    const active = store.getActiveSelection()
    if (input.hubId !== active.hubId || input.accountId !== active.accountId) {
      return {
        ok: false,
        errorCode: 'INACTIVE_SCOPE',
        errorMessage: 'Cannot authorize main-session direct DM outside the active Hub account.'
      }
    }
    const session = await store.getSessionStatus({ hubId: input.hubId, accountId: input.accountId })
    if (!session.hasSession || !session.deviceId) {
      return {
        ok: false,
        errorCode: 'SESSION_UNAVAILABLE',
        errorMessage: 'No authenticated desktop device session for this Hub account.'
      }
    }
    const relayStore = getRelaySessionStore()
    const mainBinding = relayStore.getBinding(input.routeKey)
    // Risk ③: Prefer authoritative main-process binding; if first enable before configure,
    // allow binding only when non-empty and immediately persist it into RelaySessionStore.
    const localAccountId = mainBinding?.localAccountId?.trim() || input.localAccountId?.trim() || ''
    const agentId = mainBinding?.selectedAgentId?.trim() || input.selectedAgentId?.trim() || ''
    if (!localAccountId) {
      return {
        ok: false,
        errorCode: 'LOCAL_BINDING_MISSING',
        errorMessage: 'Missing local Grok account binding in main process.'
      }
    }
    if (!agentId) {
      return {
        ok: false,
        errorCode: 'MAIN_SESSION_AGENT_MISMATCH',
        errorMessage: 'Grok agentId is empty; bind a concrete Grok Agent before enabling.'
      }
    }
    // P2-9 (`RHEA-940`): Main process MUST validate `agentId` against the authoritative Grok
    // agent list for `localAccountId` (never blindly trust renderer-supplied `selectedAgentId`).
    const coordinator = getGrokMainSessionCoordinator()
    if (!coordinator.hasAuthoritativeAgentSnapshot(localAccountId)) {
      try {
        const client = await clientForGrokAccount(localAccountId)
        const raw = (await client.listAgents({ includeTeamAgents: true })) as Record<string, unknown> | null
        const agents = Array.isArray(raw?.['agents']) ? (raw!['agents'] as Array<Record<string, unknown>>) : []
        const ids = extractGrokAgentIds(agents)
        coordinator.recordAuthoritativeAgents(localAccountId, ids)
      } catch {
        return {
          ok: false,
          errorCode: 'MAIN_SESSION_AGENT_MISMATCH',
          errorMessage: 'Unable to verify Grok agentId against main-process authoritative agent list.'
        }
      }
    }
    if (!coordinator.hasAuthoritativeAgent(localAccountId, agentId)) {
      return {
        ok: false,
        errorCode: 'MAIN_SESSION_AGENT_MISMATCH',
        errorMessage: 'Selected Grok agentId does not exist in main-process authoritative agent list.'
      }
    }
    if (!mainBinding || mainBinding.localAccountId !== localAccountId || mainBinding.selectedAgentId !== agentId) {
      relayStore.setBindings([
        { routeKey: input.routeKey, localAccountId, selectedAgentId: agentId }
      ])
    }
    return getRelayMainSessionGrantStore().beginGrant({
      hubId: input.hubId,
      accountId: input.accountId,
      routeKey: input.routeKey,
      localAccountId,
      agentId,
      expectedBaseVersion: input.expectedBaseVersion,
      authorizedByDeviceId: session.deviceId
    })
  })

  ipcMain.handle(DESKTOP_EXECUTION_NODE_CHANNELS.confirmMainSessionGrant, (event, rawInput: unknown) => {
    assertMainWindowSender(event)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid confirmMainSessionGrant payload.')
    }
    const input = rawInput as DesktopConfirmMainSessionGrantInput
    return getRelayMainSessionGrantStore().confirmGrant({
      hubId: input.hubId,
      accountId: input.accountId,
      routeKey: input.routeKey,
      authVersion: input.authVersion
    })
  })

  ipcMain.handle(DESKTOP_EXECUTION_NODE_CHANNELS.revokeMainSessionGrant, (event, rawInput: unknown) => {
    assertMainWindowSender(event)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid revokeMainSessionGrant payload.')
    }
    const input = rawInput as DesktopRevokeMainSessionGrantInput
    const res = getRelayMainSessionGrantStore().revokeGrant(
      input.hubId,
      input.accountId,
      input.routeKey,
      {
        ...(input.markPendingHubRevoke ? { markPendingHubRevoke: true } : {}),
        ...(typeof input.baseAuthVersion === 'number' ? { baseAuthVersion: input.baseAuthVersion } : {}),
        ...(input.clearPendingHubRevoke ? { clearPendingHubRevoke: true } : {})
      }
    )
    // P1-10: Abort ONLY the revoked bot's in-flight jobs without stopping unrelated bots.
    nodeManager.revokeMainSessionBotRoute(input.routeKey, 'main_session_revoked')
    return res
  })

  ipcMain.handle(DESKTOP_EXECUTION_NODE_CHANNELS.reconcileMainSessionGrants, (event, rawInput: unknown) => {
    assertMainWindowSender(event)
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new TypeError('Invalid reconcileMainSessionGrants payload.')
    }
    const input = rawInput as DesktopReconcileMainSessionGrantsInput
    const relayStore = getRelaySessionStore()
    const coordinator = getGrokMainSessionCoordinator()
    const bindingMap = new Map(relayStore.listBindings().map((b) => [b.routeKey, b]))
    if (Array.isArray(input.localBindings)) {
      for (const b of input.localBindings) {
        const cleanRoute = b.routeKey?.trim()
        const cleanLocalAccount = b.localAccountId?.trim()
        if (!cleanRoute || !cleanLocalAccount) continue
        let cleanAgentId = b.selectedAgentId?.trim() || ''
        // P2-9 (`RHEA-940`): Validate against main-process authoritative agent list when populated;
        // if the agent is no longer in the authoritative roster, clear `selectedAgentId` so
        // reconciliation revokes the stale grant locally and queues Hub revocation.
        if (
          cleanAgentId &&
          coordinator.hasAuthoritativeAgentSnapshot(cleanLocalAccount) &&
          !coordinator.hasAuthoritativeAgent(cleanLocalAccount, cleanAgentId)
        ) {
          cleanAgentId = ''
        }
        bindingMap.set(cleanRoute, {
          routeKey: cleanRoute,
          localAccountId: cleanLocalAccount,
          ...(cleanAgentId ? { selectedAgentId: cleanAgentId } : {})
        })
      }
    }
    const res = getRelayMainSessionGrantStore().reconcileWithHubSnapshot({
      hubId: input.hubId,
      accountId: input.accountId,
      hubBots: input.hubBots,
      localBindingsByRouteKey: bindingMap,
      ...(input.clearedHubRevokeRouteKeys ? { clearedHubRevokeRouteKeys: input.clearedHubRevokeRouteKeys } : {})
    })
    for (const revokedKey of res.revokedRouteKeys) {
      nodeManager.revokeMainSessionBotRoute(revokedKey, 'main_session_revoked')
    }
    return res
  })

  ipcMain.handle(DESKTOP_EXECUTION_NODE_CHANNELS.heartbeatNow, (event) => {
    assertMainWindowSender(event)
    const active = store.getActiveSelection()
    const node = nodeManager.getStatus()
    if (!node.enabled || node.status === 'offline' || node.hubId !== active.hubId ||
        node.accountId !== active.accountId) throw new Error('Reconfigure the active node before reconnecting')
    return nodeManager.heartbeatNow()
  })

  ipcMain.handle(DESKTOP_EXECUTION_NODE_CHANNELS.wakeRelayNow, (event) => {
    assertMainWindowSender(event)
    return { ok: nodeManager.wakeRelayNow() }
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
