import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow, OnHeadersReceivedListenerDetails } from 'electron'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getLocale: () => 'en' }
}))

import { probeHubHealth } from './hubTransport'
import { LocalExecutionNodeManager } from './localExecutionNode'
import {
  applyCspToResponseHeaders,
  attachDesktopNetworkSecurity,
  getDesktopNetworkPolicySnapshot,
  isMainWindowDocumentRequest
} from './networkSecurity'
import { DesktopServerProfileStore, type DesktopSafeStorageAdapter } from './serverProfileStore'

interface LoopbackNodeRecord {
  hubId: string
  accountId: string
  nodeId: string
  displayName: string
  platform: 'mac' | 'windows' | 'linux'
  status: 'online' | 'offline'
  exposedBotKeys: string[]
  catalogBotKeys: string[]
  directDmBotKeys: string[]
  offlineReason?: string
  updatedAtMs: number
}

/**
 * Minimal self-contained loopback Rust-Hub-contract HTTP fixture for fast Core Verify
 * (`npm test` without compiled Rust binary). Real `botark-hub` binary coverage runs in
 * the `real Rust botark-hub binary` describe block below when `BOTARK_RUST_HUB_BIN` is set.
 */
async function createDesktopIntegrationHubFixture(options: {
  hubId: string
  accountId: string
  minClientVersion: string
  validAccessToken: string
}) {
  let tokenRevoked = false
  const nodes = new Map<string, LoopbackNodeRecord>()

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const writeJson = (status: number, body: Record<string, unknown>) => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.end(JSON.stringify(body))
    }

    if (req.method === 'GET' && url.pathname === '/api/hub/v1/health') {
      const clientVersion = url.searchParams.get('clientVersion')
      return writeJson(200, {
        ok: true,
        runtime: 'loopback-fixture',
        hubId: options.hubId,
        hubVersion: '0.27.1',
        protocolVersion: 'hub-protocol/1.0',
        minClientVersion: options.minClientVersion,
        serverTimeMs: Date.now(),
        wsPath: '/api/hub/v1/ws',
        capabilities: ['workspace-contacts/1'],
        ...(clientVersion
          ? {
              compatibility: {
                compatible: true,
                mode: 'full',
                clientVersion,
                minClientVersion: options.minClientVersion
              }
            }
          : {})
      })
    }

    if (req.method === 'POST' && url.pathname === '/api/hub/v1/nodes/status') {
      const auth = String(req.headers.authorization ?? '')
      if (tokenRevoked || auth !== `Bearer ${options.validAccessToken}`) {
        return writeJson(401, {
          ok: false,
          code: 'UNAUTHORIZED',
          message: 'Device session unauthorized or revoked'
        })
      }
      if (!req.headers['x-hub-timestamp'] || !req.headers['x-hub-nonce']) {
        return writeJson(400, { ok: false, code: 'REPLAY_HEADERS_REQUIRED' })
      }
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        const record: LoopbackNodeRecord = {
          hubId: options.hubId,
          accountId: options.accountId,
          nodeId: String(payload.nodeId ?? ''),
          displayName: String(payload.displayName ?? ''),
          platform: (payload.platform as LoopbackNodeRecord['platform']) ?? 'windows',
          status: payload.status === 'offline' ? 'offline' : 'online',
          exposedBotKeys: Array.isArray(payload.exposedBotKeys) ? (payload.exposedBotKeys as string[]) : [],
          catalogBotKeys: Array.isArray(payload.catalogBotKeys) ? (payload.catalogBotKeys as string[]) : [],
          directDmBotKeys: Array.isArray(payload.directDmBotKeys) ? (payload.directDmBotKeys as string[]) : [],
          ...(typeof payload.offlineReason === 'string' ? { offlineReason: payload.offlineReason } : {}),
          updatedAtMs: Date.now()
        }
        nodes.set(record.nodeId, record)
        return writeJson(200, { ok: true, node: record })
      })
      return
    }

    return writeJson(404, { ok: false, code: 'NOT_FOUND' })
  })

  await new Promise<void>((resolveStart) => server.listen(0, '127.0.0.1', resolveStart))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind loopback fixture')

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    listNodes: () => [...nodes.values()],
    revokeToken: () => {
      tokenRevoked = true
    },
    stop: () => new Promise<void>((resolveStop) => server.close(() => resolveStop()))
  }
}

function makeFakeSafeStorage(): DesktopSafeStorageAdapter {
  return {
    isEncryptionAvailable: () => true,
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptStringAsync: async (buf: Buffer) => ({
      result: buf.toString('utf8').slice(4),
      shouldReEncrypt: false
    })
  }
}

describe('Desktop Server Adapter Integration (loopback Hub protocol fixture + Network Security)', () => {
  let dir: string
  let fixture: Awaited<ReturnType<typeof createDesktopIntegrationHubFixture>>
  let baseUrl: string
  let profileStore: DesktopServerProfileStore
  const validAccessToken = 'synth-desktop-int-access-token'

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'botark-desktop-int-'))
    fixture = await createDesktopIntegrationHubFixture({
      hubId: 'hub-isolated-a',
      accountId: 'acc-work',
      minClientVersion: '0.27.0',
      validAccessToken
    })
    baseUrl = fixture.baseUrl

    profileStore = new DesktopServerProfileStore({
      userDataDir: dir,
      safeStorage: makeFakeSafeStorage()
    })
  })

  afterAll(async () => {
    await fixture.stop()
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

    const nowMs = Date.now()
    await profileStore.saveSessionCredential({
      hubId: 'hub-isolated-a',
      accountId: 'acc-work',
      deviceId: 'dev_win_desktop_01',
      deviceKeyFingerprint: 'fp_synth_desktop_01',
      sessionId: 'sess_synth_desktop_01',
      accessToken: validAccessToken,
      refreshToken: 'synth-desktop-int-refresh-token',
      signingKeyBase64Url: randomBytes(32).toString('base64url'),
      accessExpiresAtMs: nowMs + 600_000,
      refreshExpiresAtMs: nowMs + 86_400_000,
      scopes: ['sync:read', 'sync:write', 'device:manage']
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

    const hubNodes = fixture.listNodes()
    expect(hubNodes).toHaveLength(1)
    expect(hubNodes[0]?.status).toBe('online')
    expect(hubNodes[0]?.exposedBotKeys).toEqual(['hub-isolated-a::hermes::acc-work::bot-local-1'])

    // Explicit offline report (independent of legacy LAN)
    const offlineStatus = await nodeManager.setOffline('desktop_sleep')
    expect(offlineStatus.status).toBe('offline')
    expect(offlineStatus.offlineReason).toBe('desktop_sleep')

    const hubNodesAfterOffline = fixture.listNodes()
    expect(hubNodesAfterOffline[0]?.status).toBe('offline')
    expect(hubNodesAfterOffline[0]?.offlineReason).toBe('desktop_sleep')

    // Revoke device on Hub -> next heartbeat must fail closed with opaque 401 UNAUTHORIZED (anti-oracle)
    fixture.revokeToken()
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
        responseHeaders: { 'content-security-policy': ['default-src *'] }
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

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createNetServer()
    srv.once('error', rejectPort)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolvePort(port))
    })
  })
}

const rustHubBin = process.env.BOTARK_RUST_HUB_BIN?.trim() || ''

describe.skipIf(!rustHubBin)('Desktop Server Adapter Integration (real Rust botark-hub binary)', () => {
  it('verifies probeHubHealth and LocalExecutionNodeManager lifecycle against live Rust botark-hub', async () => {
    const labDir = mkdtempSync(join(tmpdir(), 'botark-desktop-rust-int-'))
    chmodSync(labDir, 0o700)
    const dataDir = join(labDir, 'data')
    const port = await allocateLoopbackPort()
    const hubId = `hub-desktop-rust-${port}`
    const rustBaseUrl = `http://127.0.0.1:${port}`
    const masterKey = randomBytes(32).toString('base64url')
    const bootstrapToken = `boot_${randomBytes(16).toString('hex')}`
    const seedPassword = `DesktopRust!${randomBytes(6).toString('hex')}`

    let child: ChildProcess | null = null
    try {
      child = spawn(
        rustHubBin,
        ['serve', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir],
        {
          env: {
            ...process.env,
            BOTARK_HUB_ID: hubId,
            BOTARK_HUB_MASTER_KEY: masterKey,
            BOTARK_HUB_BOOTSTRAP_TOKEN: bootstrapToken,
            BOTARK_SEED_USERNAME: 'desktop_ci',
            BOTARK_SEED_PASSWORD: seedPassword
          },
          stdio: ['ignore', 'pipe', 'pipe']
        }
      )

      const deadline = Date.now() + 15_000
      let ready = false
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`${rustBaseUrl}/api/hub/v1/health`)
          if (r.ok) {
            ready = true
            break
          }
        } catch {
          /* wait for listen */
        }
        await new Promise((r) => setTimeout(r, 100))
      }
      expect(ready).toBe(true)

      const probed = await probeHubHealth({
        expectedHubId: hubId,
        endpointUrl: rustBaseUrl,
        allowIsolatedLoopback: true,
        clientVersion: '0.27.1'
      })
      expect(probed.ok).toBe(true)
      expect(probed.hubId).toBe(hubId)
      expect(probed.protocolVersion).toBe('hub-protocol/1.0')

      const loginRes = await fetch(`${rustBaseUrl}/api/hub/v1/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Timestamp': String(Date.now()),
          'X-Hub-Nonce': randomBytes(16).toString('hex')
        },
        body: JSON.stringify({
          username: 'desktop_ci',
          password: seedPassword,
          deviceName: 'Desktop Rust CI Node',
          platform: 'linux',
          requestedScopes: ['sync:read', 'sync:write', 'device:manage']
        })
      })
      expect(loginRes.ok).toBe(true)
      const loginJson = (await loginRes.json()) as {
        user: { accountId: string }
        device: {
          deviceId: string
          deviceKeyFingerprint: string
          sessionId: string
          accessExpiresAtMs: number
          refreshExpiresAtMs: number
          scopes: string[]
        }
        accessToken: string
        refreshToken: string
        signingKeyBase64Url: string
      }

      const store = new DesktopServerProfileStore({
        userDataDir: join(labDir, 'desktop'),
        safeStorage: makeFakeSafeStorage()
      })
      await store.upsertProfile({
        hubId,
        displayName: 'Rust Hub CI',
        endpointUrl: rustBaseUrl,
        allowIsolatedLoopback: true
      })
      await store.saveSessionCredential({
        hubId,
        accountId: loginJson.user.accountId,
        deviceId: loginJson.device.deviceId,
        deviceKeyFingerprint: loginJson.device.deviceKeyFingerprint,
        sessionId: loginJson.device.sessionId,
        accessToken: loginJson.accessToken,
        refreshToken: loginJson.refreshToken,
        signingKeyBase64Url: loginJson.signingKeyBase64Url,
        accessExpiresAtMs: loginJson.device.accessExpiresAtMs,
        refreshExpiresAtMs: loginJson.device.refreshExpiresAtMs,
        scopes: loginJson.device.scopes
      })

      const nodeManager = new LocalExecutionNodeManager({
        store,
        nodeId: 'linux-ci-desktop-01',
        displayName: 'CI Desktop Node',
        platform: 'linux'
      })

      const online = await nodeManager.configure({
        hubId,
        accountId: loginJson.user.accountId,
        exposedBotKeys: [`${hubId}::gemini-web::${loginJson.user.accountId}::bot-ci-1`],
        heartbeatIntervalMs: 60_000
      })
      expect(online.status).toBe('online')
      expect(online.lastReportedNode?.nodeId).toBe('linux-ci-desktop-01')

      const offline = await nodeManager.setOffline('desktop_sleep')
      expect(offline.status).toBe('offline')
      expect(offline.offlineReason).toBe('desktop_sleep')

      // Logout revokes the current device session on real Rust Hub
      const logoutRes = await fetch(`${rustBaseUrl}/api/hub/v1/auth/logout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${loginJson.accessToken}`,
          'X-Hub-Timestamp': String(Date.now()),
          'X-Hub-Nonce': randomBytes(16).toString('hex')
        },
        body: JSON.stringify({})
      })
      expect(logoutRes.ok).toBe(true)

      const afterRevoke = await nodeManager.heartbeatNow()
      expect(afterRevoke.status).toBe('offline')
      expect(afterRevoke.lastErrorCode).toBeTruthy()
      await nodeManager.stop()
    } finally {
      if (child && !child.killed && child.exitCode === null) {
        child.kill('SIGTERM')
        await new Promise<void>((r) => {
          const t = setTimeout(() => {
            if (child && child.exitCode === null) child.kill('SIGKILL')
            r()
          }, 3000)
          child?.once('exit', () => {
            clearTimeout(t)
            r()
          })
        })
      }
      rmSync(labDir, { recursive: true, force: true })
    }
  }, 30_000)
})
