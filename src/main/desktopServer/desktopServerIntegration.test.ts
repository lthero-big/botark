import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow, OnHeadersReceivedListenerDetails } from 'electron'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getLocale: () => 'en' }
}))

import { HubStore } from '../hubPrototype/eventStore'
import { StandaloneHubServer } from '../hubPrototype/httpServer'
import { probeHubHealth } from './hubTransport'
import { LocalExecutionNodeManager } from './localExecutionNode'
import {
  applyCspToResponseHeaders,
  attachDesktopNetworkSecurity,
  getDesktopNetworkPolicySnapshot,
  isMainWindowDocumentRequest
} from './networkSecurity'
import { DesktopServerProfileStore, type DesktopSafeStorageAdapter } from './serverProfileStore'

describe('Desktop Server Adapter Integration (loopback StandaloneHubServer + Network Security)', () => {
  let dir: string
  let hubStore: HubStore
  let hubServer: StandaloneHubServer
  let baseUrl: string
  let profileStore: DesktopServerProfileStore

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'botark-desktop-int-'))
    hubStore = new HubStore({ hubId: 'hub-isolated-a' })
    hubServer = new StandaloneHubServer({
      store: hubStore,
      hubId: 'hub-isolated-a',
      bootstrapToken: 'test-bootstrap-secret-token',
      host: '127.0.0.1',
      port: 0,
      minClientVersion: '0.27.0'
    })
    const started = await hubServer.start()
    baseUrl = started.baseUrl

    const safeStorage: DesktopSafeStorageAdapter = {
      isEncryptionAvailable: () => true,
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptStringAsync: async (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
      decryptStringAsync: async (buf: Buffer) => ({
        result: buf.toString('utf8').slice(4),
        shouldReEncrypt: false
      })
    }

    profileStore = new DesktopServerProfileStore({
      userDataDir: dir,
      safeStorage
    })
  })

  afterAll(async () => {
    await hubServer.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it('probes real loopback Hub /api/hub/v1/health and verifies hubId identity & compatibility', async () => {
    const ok = await probeHubHealth({
      expectedHubId: 'hub-isolated-a',
      endpointUrl: baseUrl,
      allowIsolatedLoopback: true,
      clientVersion: '0.27.0'
    })
    expect(ok.ok).toBe(true)
    expect(ok.hubId).toBe('hub-isolated-a')
    expect(ok.protocolVersion).toBeTruthy()
    expect(ok.minClientVersion).toBe('0.27.0')
    expect(typeof ok.serverTimeMs).toBe('number')
    expect(typeof ok.clockSkewMs).toBe('number')
    expect(ok.compatibility?.compatible).toBe(true)

    const mismatch = await probeHubHealth({
      expectedHubId: 'hub-wrong-id',
      endpointUrl: baseUrl,
      allowIsolatedLoopback: true
    })
    expect(mismatch.ok).toBe(false)
    expect(mismatch.errorCode).toBe('hub_identity_mismatch')

    const cleartextDenied = await probeHubHealth({
      endpointUrl: 'http://remote.example.com:18741'
    })
    expect(cleartextDenied.ok).toBe(false)
    expect(cleartextDenied.errorCode).toBe('tls_required_for_non_loopback')
  })

  it('registers LocalExecutionNode, sends authenticated heartbeat, reports offline, and handles DEVICE_REVOKED', async () => {
    const upserted = await profileStore.upsertProfile({
      hubId: 'hub-isolated-a',
      displayName: 'Isolated Hub A',
      endpointUrl: baseUrl,
      allowIsolatedLoopback: true
    })
    expect(upserted.ok).toBe(true)

    const challenge = hubStore.issuePairingChallenge({
      tenantId: 'tenant-1',
      accountId: 'acc-work',
      ownerId: 'user-lthero',
      allowedScopes: ['sync:read', 'sync:write', 'device:manage']
    })
    const paired = hubStore.completePairing({
      pairingToken: challenge.pairingToken,
      deviceName: 'Windows Desktop',
      platform: 'windows',
      requestedScopes: ['sync:read', 'sync:write', 'device:manage']
    })

    await profileStore.saveSessionCredential({
      hubId: 'hub-isolated-a',
      accountId: 'acc-work',
      deviceId: paired.device.deviceId,
      deviceKeyFingerprint: paired.device.deviceKeyFingerprint,
      sessionId: paired.device.sessionId,
      accessToken: paired.accessToken,
      refreshToken: paired.refreshToken,
      signingKeyBase64Url: paired.signingKeyBase64Url,
      accessExpiresAtMs: paired.device.accessExpiresAtMs,
      refreshExpiresAtMs: paired.device.refreshExpiresAtMs,
      scopes: paired.device.scopes
    })

    const nodeManager = new LocalExecutionNodeManager({
      store: profileStore,
      nodeId: 'win-desktop-01',
      displayName: 'Lthero Windows PC',
      platform: 'windows'
    })

    const events: string[] = []
    const unsub = nodeManager.onStatusChanged((s) => events.push(`${s.status}:${s.lastErrorCode ?? 'ok'}`))

    const onlineStatus = await nodeManager.configure({
      hubId: 'hub-isolated-a',
      accountId: 'acc-work',
      exposedBotKeys: ['hub-isolated-a::hermes::acc-work::bot-local-1'],
      heartbeatIntervalMs: 60_000
    })

    expect(onlineStatus.legacyLanIndependent).toBe(true)
    expect(onlineStatus.status).toBe('online')
    expect(onlineStatus.lastHeartbeatAtMs).toBeGreaterThan(0)
    expect(onlineStatus.lastReportedNode?.nodeId).toBe('win-desktop-01')

    const hubNodes = hubStore.listExecutionNodes({
      tenantId: 'tenant-1',
      accountId: 'acc-work',
      actorId: 'user-lthero',
      deviceId: paired.device.deviceId
    })
    expect(hubNodes).toHaveLength(1)
    expect(hubNodes[0]?.status).toBe('online')
    expect(hubNodes[0]?.exposedBotKeys).toEqual(['hub-isolated-a::hermes::acc-work::bot-local-1'])

    // Explicit offline report (independent of legacy LAN)
    const offlineStatus = await nodeManager.setOffline('desktop_sleep')
    expect(offlineStatus.status).toBe('offline')
    expect(offlineStatus.offlineReason).toBe('desktop_sleep')

    const hubNodesAfterOffline = hubStore.listExecutionNodes({
      tenantId: 'tenant-1',
      accountId: 'acc-work',
      actorId: 'user-lthero',
      deviceId: paired.device.deviceId
    })
    expect(hubNodesAfterOffline[0]?.status).toBe('offline')
    expect(hubNodesAfterOffline[0]?.offlineReason).toBe('desktop_sleep')

    // Revoke device on Hub -> next heartbeat must fail closed with opaque 401 UNAUTHORIZED (anti-oracle)
    hubStore.revokeDevice('user-lthero', paired.device.deviceId, paired.device.deviceId, 'tenant-1')
    const afterRevoke = await nodeManager.heartbeatNow()
    expect(afterRevoke.status).toBe('offline')
    expect(afterRevoke.lastErrorCode).toBe('UNAUTHORIZED')
    expect(events).toContain('online:ok')
    expect(events).toContain('offline:UNAUTHORIZED')

    unsub()
    await nodeManager.stop()
  })

  it('enforces dynamic main-frame CSP and fail-closed certificate-error handling on BrowserWindow', () => {
    let headersListener:
      | ((details: OnHeadersReceivedListenerDetails, callback: (resp: { responseHeaders?: Record<string, string[]> }) => void) => void)
      | undefined
    let certErrorListener:
      | ((event: { preventDefault: () => void }, url: string, error: string, cert: unknown, callback: (allow: boolean) => void) => void)
      | undefined

    const fakeWin = {
      webContents: {
        id: 42,
        session: {
          webRequest: {
            onHeadersReceived: (fn: typeof headersListener) => {
              headersListener = fn
            }
          }
        },
        on: (eventName: string, fn: typeof certErrorListener) => {
          if (eventName === 'certificate-error') certErrorListener = fn
        }
      }
    } as unknown as BrowserWindow

    const profiles = profileStore.listProfiles()
    attachDesktopNetworkSecurity(fakeWin, {
      getProfiles: () => profiles,
      devServerOrigin: 'http://127.0.0.1:5174'
    })

    // Main-window mainFrame receives tightened CSP header
    expect(isMainWindowDocumentRequest({ webContentsId: 42, resourceType: 'mainFrame' }, 42)).toBe(true)
    expect(isMainWindowDocumentRequest({ webContentsId: 99, resourceType: 'mainFrame' }, 42)).toBe(false)
    expect(isMainWindowDocumentRequest({ webContentsId: 42, resourceType: 'xhr' }, 42)).toBe(false)

    let receivedHeaders: Record<string, string[]> | undefined
    headersListener?.(
      {
        webContentsId: 42,
        resourceType: 'mainFrame',
        responseHeaders: { 'content-security-policy': ["default-src *"] }
      } as unknown as OnHeadersReceivedListenerDetails,
      (resp) => {
        receivedHeaders = resp.responseHeaders
      }
    )
    const cspValues = receivedHeaders?.['Content-Security-Policy'] ?? []
    expect(cspValues[0]).toContain(`connect-src 'self' http://127.0.0.1:5174 ws://127.0.0.1:5174`)
    expect(cspValues[0]).toContain(baseUrl)
    expect(receivedHeaders?.['content-security-policy']).toBeUndefined()

    // Embedded WebView (different webContentsId) is untouched
    let webviewHeaders: Record<string, string[]> | undefined
    headersListener?.(
      {
        webContentsId: 777,
        resourceType: 'mainFrame',
        responseHeaders: { 'X-Keep': ['yes'] }
      } as unknown as OnHeadersReceivedListenerDetails,
      (resp) => {
        webviewHeaders = resp.responseHeaders
      }
    )
    expect(webviewHeaders).toEqual({ 'X-Keep': ['yes'] })

    // Certificate error MUST be rejected fail-closed (`callback(false)`)
    const preventDefault = vi.fn()
    const certCb = vi.fn()
    certErrorListener?.({ preventDefault }, 'https://hub.example.com', 'ERR_CERT_AUTHORITY_INVALID', {}, certCb)
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(certCb).toHaveBeenCalledWith(false)

    // Policy snapshot & header replacement helper checks
    const snapshot = getDesktopNetworkPolicySnapshot(profiles)
    expect(snapshot.tlsMinVersion).toBe('TLSv1.3')
    expect(snapshot.certificateBypassAllowed).toBe(false)
    expect(snapshot.publicBindAllowed).toBe(false)
    expect(applyCspToResponseHeaders({ 'Content-Security-Policy': ['old'], 'X-Test': ['1'] }, 'new')).toEqual({
      'X-Test': ['1'],
      'Content-Security-Policy': ['new']
    })
  })
})
