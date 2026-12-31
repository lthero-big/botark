import http from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getLocale: () => 'en' }
}))

import { validateDesktopServerEndpoint } from '@shared/desktopServerBridge'
import { DesktopHubProxyService } from './hubProxyService'
import { LocalExecutionNodeManager } from './localExecutionNode'
import { DesktopServerProfileStore, type DesktopSafeStorageAdapter } from './serverProfileStore'

describe('DesktopHubProxyService & LocalExecutionNode workspace isolation', () => {
  let dir: string
  let authorizedRoot: string
  let outsideRoot: string
  let server: http.Server
  let baseUrl: string
  let store: DesktopServerProfileStore
  let proxy: DesktopHubProxyService
  let lastAuthHeader: string | undefined
  let lastHeaders: http.IncomingHttpHeaders = {}
  let lastRawHeaders: string[] = []
  let encryptionAvailable = true
  let dropConnections = false

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'botark-proxy-test-'))
    authorizedRoot = join(dir, 'ws-allowed')
    outsideRoot = join(dir, 'ws-outside')
    mkdirSync(authorizedRoot, { recursive: true })
    mkdirSync(outsideRoot, { recursive: true })
    writeFileSync(join(authorizedRoot, 'safe.md'), 'hello', 'utf8')
    writeFileSync(join(outsideRoot, 'private.key'), 'secret', 'utf8')
    symlinkSync(join(outsideRoot, 'private.key'), join(authorizedRoot, 'leak.key'))

    server = http.createServer((req, res) => {
      if (dropConnections) {
        req.socket.destroy()
        return
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      lastAuthHeader = typeof req.headers['authorization'] === 'string' ? req.headers['authorization'] : undefined
      lastHeaders = req.headers
      lastRawHeaders = req.rawHeaders

      if (url.pathname === '/api/hub/v1/redirect-trap' || url.searchParams.get('redirect') === '1') {
        res.statusCode = 302
        res.setHeader('Location', 'https://evil.attacker.invalid/steal')
        res.end()
        return
      }

      if (url.pathname === '/api/hub/v1/hang') {
        // Intentionally never responds so abortScope can interrupt it
        return
      }

      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {}

        if (req.method === 'POST' && url.pathname === '/api/hub/v1/auth/login') {
          if (body['username'] === 'incomplete-device') {
            res.statusCode = 200
            res.setHeader('Content-Type', 'application/json')
            res.end(
              JSON.stringify({
                ok: true,
                accessToken: 'raw-incomplete-access-token',
                device: { deviceId: 'dev-only-id' }
              })
            )
            return
          }
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ ok: true }))
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/hub/v1/conversations') {
          res.statusCode = 201
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ ok: true, conversation: { conversationId: 'conv-hdr-test' } }))
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/hub/v1/pairing/complete') {
          res.statusCode = 201
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              ok: true,
              accessToken: 'raw-secret-access-token-1',
              refreshToken: 'raw-secret-refresh-token-1',
              signingKeyBase64Url: 'raw-signing-key-1',
              device: {
                deviceId: 'dev-proxy-01',
                accountId: 'acc-work',
                sessionId: 'sess-01',
                deviceKeyFingerprint: 'fp-01',
                accessExpiresAtMs: Date.now() + 900_000,
                refreshExpiresAtMs: Date.now() + 86_400_000,
                scopes: ['sync:read', 'sync:write']
              }
            })
          )
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/hub/v1/sessions/refresh') {
          if (body['refreshToken'] !== 'raw-secret-refresh-token-1') {
            res.statusCode = 401
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', message: 'bad refresh' }))
            return
          }
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              ok: true,
              accessToken: 'raw-secret-access-token-2',
              refreshToken: 'raw-secret-refresh-token-2',
              device: {
                deviceId: 'dev-proxy-01',
                accountId: 'acc-work',
                sessionId: 'sess-02',
                deviceKeyFingerprint: 'fp-01',
                accessExpiresAtMs: Date.now() + 900_000,
                refreshExpiresAtMs: Date.now() + 86_400_000,
                scopes: ['sync:read', 'sync:write']
              }
            })
          )
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/hub/v1/ws/tickets') {
          if (req.headers['authorization'] !== 'Bearer raw-secret-access-token-2') {
            res.statusCode = 401
            res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED' }))
            return
          }
          res.statusCode = 201
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              ok: true,
              ticketId: 'wst_01',
              ticket: 'one-time-short-ticket-xyz',
              expiresAtMs: Date.now() + 30_000,
              wsPath: '/api/hub/v1/ws'
            })
          )
          return
        }

        if (req.method === 'GET' && url.pathname === '/api/hub/v1/conversations/previews') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              ok: true,
              previews: [{ conversationId: 'conv-1', title: 'Rust Hub DM' }]
            })
          )
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/hub/v1/nodes/status') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              ok: true,
              node: {
                hubId: 'hub-rust-18852',
                tenantId: 't1',
                nodeId: body['nodeId'],
                accountId: 'acc-work',
                ownerId: 'u1',
                displayName: body['displayName'],
                platform: body['platform'],
                status: body['status'],
                exposedBotKeys: body['exposedBotKeys'] ?? [],
                lastHeartbeatAtMs: Date.now()
              }
            })
          )
          return
        }

        res.statusCode = 404
        res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND' }))
      })
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address() as { port: number }
    baseUrl = `http://127.0.0.1:${addr.port}`

    const safeStorage: DesktopSafeStorageAdapter = {
      isEncryptionAvailable: () => encryptionAvailable,
      isAsyncEncryptionAvailable: async () => encryptionAvailable,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptStringAsync: async (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
      decryptStringAsync: async (buf: Buffer) => ({
        result: buf.toString('utf8').slice(4),
        shouldReEncrypt: false
      })
    }

    store = new DesktopServerProfileStore({ userDataDir: dir, safeStorage })
    proxy = new DesktopHubProxyService({ store })

    await store.upsertProfile({
      hubId: 'hub-rust-18852',
      displayName: 'Rust Hub 18852',
      endpointUrl: baseUrl,
      allowIsolatedLoopback: true
    })
  })

  afterAll(async () => {
    proxy.abortScope()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  })

  describe.each([
    ['darwin', 'mac'],
    ['win32', 'windows'],
    ['linux', 'linux']
  ] as const)('a login from %s is recorded as %s', (system, expected) => {
    const device = {
      deviceId: 'dev-platform', tenantId: 't1', ownerId: 'u1', accountId: `acc-${expected}`,
      sessionId: 'sess-platform', deviceKeyFingerprint: 'fp-platform', scopes: ['sync:read']
    }

    it.each([
      ['password', '/api/hub/v1/auth/login'],
      ['pairing', '/api/hub/v1/pairing/complete'],
      ['oauth', '/api/hub/v1/auth/oauth/exchange']
    ] as const)('with %s, whatever the renderer claims', async (way, path) => {
      let sent: Record<string, unknown> | undefined
      let sentPath = ''
      const hub = http.createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          sentPath = req.url ?? ''
          sent = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({
            ok: true, hubId: 'hub-platform', accessToken: 'a', refreshToken: 'r', signingKeyBase64Url: 'k', device
          }))
        })
      })
      await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', () => resolve()))
      try {
        await store.upsertProfile({
          hubId: 'hub-platform',
          displayName: 'Platform Hub',
          endpointUrl: `http://127.0.0.1:${(hub.address() as { port: number }).port}`,
          allowIsolatedLoopback: true
        })
        const service = new DesktopHubProxyService({ store, platform: system })
        const claimed = expected === 'linux' ? 'mac' : 'linux'
        const result = way === 'oauth'
          ? await service.submitDesktopAuth('hub-platform', {
              kind: 'oauth/exchange', exchange_code: 'code', app_code_verifier: 'verifier'
            })
          : await service.executeProxyRequest({
              hubId: 'hub-platform', method: 'POST', path, requireAuth: false,
              body: { deviceName: 'Desktop', platform: claimed }
            })
        expect(result.ok).toBe(true)
        expect(sentPath).toBe(path)
        expect(sent?.['platform']).toBe(expected)
      } finally {
        hub.closeAllConnections()
        await new Promise<void>((resolve) => hub.close(() => resolve()))
      }
    })
  })

  it('preserves legitimate private-network HTTPS TLS while blocking non-loopback cleartext HTTP', () => {
    const privateHttps = validateDesktopServerEndpoint({
      endpointUrl: 'https://192.168.1.152:18852'
    })
    expect(privateHttps.ok).toBe(true)
    if (privateHttps.ok) {
      expect(privateHttps.normalizedOrigin).toBe('https://192.168.1.152:18852')
      expect(privateHttps.wsOrigin).toBe('wss://192.168.1.152:18852')
      expect(privateHttps.enforcedMinTlsVersion).toBe('TLSv1.3')
    }

    const privateCleartext = validateDesktopServerEndpoint({
      endpointUrl: 'http://192.168.1.152:18852'
    })
    expect(privateCleartext.ok).toBe(false)
    if (!privateCleartext.ok) {
      expect(privateCleartext.detailCode).toBe('tls_required_for_non_loopback')
    }
  })

  it('blocks unauthorized hubId, SSRF paths, disallowed methods, injected auth headers, and 3xx redirects', async () => {
    const unknownHub = await proxy.executeProxyRequest({
      hubId: 'hub-unregistered',
      method: 'GET',
      path: '/api/hub/v1/health',
      requireAuth: false
    })
    expect(unknownHub.ok).toBe(false)
    expect(unknownHub.errorCode).toBe('hub_not_authorized')

    for (const badPath of [
      '/admin/secret',
      'https://evil.example/api/hub/v1/health',
      '//evil.example/api/hub/v1/health',
      '/api/hub/v1/../../etc/passwd',
      '/api/hub/v1/health?access_token=leak',
      '/api/hub/v1/health\r\nX-Inject: 1'
    ]) {
      const res = await proxy.executeProxyRequest({
        hubId: 'hub-rust-18852',
        method: 'GET',
        path: badPath,
        requireAuth: false
      })
      expect(res.ok).toBe(false)
    }

    // Allowing and uploading belong to the main process.
    for (const [method, path] of [
      ['POST', 'grants'], ['GET', 'grants/'], ['POST', 'uploads'], ['POST', 'uploads/0a/commit'],
      ['POST', 'digests'], ['POST', 'refresh/claim'], ['POST', 'refresh/failed'], ['POST', 'ops'], ['POST', 'copies']
    ] as const) {
      const refused = await proxy.executeProxyRequest({ hubId: 'hub-rust-18852', method, path: `/api/hub/v1/manage/${path}` })
      expect(refused, path).toMatchObject({ ok: false, errorCode: 'main_only' })
    }

    const badMethod = await proxy.executeProxyRequest({
      hubId: 'hub-rust-18852',
      method: 'PUT' as never,
      path: '/api/hub/v1/health',
      requireAuth: false
    })
    expect(badMethod.ok).toBe(false)
    expect(badMethod.errorCode).toBe('forbidden_proxy_method')

    const forbiddenHeaders: ReadonlyArray<Record<string, string>> = [
      { Authorization: 'Bearer injected' },
      { Cookie: 'session=stolen' },
      { Host: 'evil.example' },
      { 'X-Forwarded-For': '127.0.0.1' }
    ]
    for (const badHeader of forbiddenHeaders) {
      const res = await proxy.executeProxyRequest({
        hubId: 'hub-rust-18852',
        method: 'GET',
        path: '/api/hub/v1/health',
        headers: badHeader,
        requireAuth: false
      })
      expect(res.ok).toBe(false)
      expect(res.errorCode).toBe('forbidden_proxy_header')
    }

    // Non-pre-auth path MUST NOT bypass authentication even if caller passes requireAuth: false
    const unauthBypass = await proxy.executeProxyRequest({
      hubId: 'hub-rust-18852',
      method: 'GET',
      path: '/api/hub/v1/redirect-trap',
      requireAuth: false
    })
    expect(unauthBypass.ok).toBe(false)
    expect(unauthBypass.errorCode).toBe('account_required')

    // 3xx cross-origin redirect on an allowlisted path MUST be rejected fail-closed
    const redirectRes = await proxy.executeProxyRequest({
      hubId: 'hub-rust-18852',
      method: 'GET',
      path: '/api/hub/v1/health?redirect=1',
      requireAuth: false
    })
    expect(redirectRes.ok).toBe(false)
    expect(redirectRes.errorCode).toBe('redirect_forbidden')

    // Incomplete 2xx auth response missing device identity fields MUST fail closed (P0 regression)
    const incompleteAuth = await proxy.executeProxyRequest({
      hubId: 'hub-rust-18852',
      method: 'POST',
      path: '/api/hub/v1/auth/login',
      body: { username: 'incomplete-device', password: 'pw' },
      requireAuth: false
    })
    expect(incompleteAuth.ok).toBe(false)
    expect(incompleteAuth.statusCode).toBe(502)
    expect(incompleteAuth.errorCode).toBe('invalid_auth_response')
    expect(JSON.stringify(incompleteAuth)).not.toContain('raw-incomplete-access-token')
  })

  it('intercepts pairing tokens into safeStorage, rotates refresh strictly in main, issues one-time WS ticket, and aborts on switch', async () => {
    // 1. Pairing stores tokens in safeStorage and strips raw tokens from IPC response
    const pairRes = await proxy.executeProxyRequest({
      hubId: 'hub-rust-18852',
      method: 'POST',
      path: '/api/hub/v1/pairing/complete',
      body: { pairingToken: 'pt_test', deviceName: 'Desktop' },
      requireAuth: false
    })
    expect(pairRes.ok).toBe(true)
    expect(pairRes.sessionUpdated?.hasSession).toBe(true)
    expect(JSON.stringify(pairRes)).not.toContain('raw-secret-access-token-1')
    expect(JSON.stringify(pairRes)).not.toContain('raw-secret-refresh-token-1')
    expect(JSON.stringify(pairRes)).not.toContain('raw-signing-key-1')

    // 2. Authenticated proxy request injects Bearer inside main process
    const previewsRes = await proxy.executeProxyRequest({
      hubId: 'hub-rust-18852',
      accountId: 'acc-work',
      method: 'GET',
      path: '/api/hub/v1/conversations/previews',
      headers: { 'x-client-version': '0.27.0' }
    })
    expect(previewsRes.ok).toBe(true)
    expect(lastAuthHeader).toBe('Bearer raw-secret-access-token-1')
    expect(lastHeaders['x-client-version']).toBe('0.27.0')

    // 2b. Case-insensitive header normalization & locked JSON Content-Type (P2 regression)
    const postRes = await proxy.executeProxyRequest({
      hubId: 'hub-rust-18852',
      accountId: 'acc-work',
      method: 'POST',
      path: '/api/hub/v1/conversations',
      headers: {
        accept: 'application/json',
        'content-type': 'text/plain'
      },
      body: { kind: 'dm', title: 'Header Test' }
    })
    expect(postRes.ok).toBe(true)
    const rawHeaderNames = lastRawHeaders.filter((_, idx) => idx % 2 === 0).map((k) => k.toLowerCase())
    expect(rawHeaderNames.filter((k) => k === 'content-type')).toHaveLength(1)
    expect(rawHeaderNames.filter((k) => k === 'accept')).toHaveLength(1)
    expect(lastHeaders['content-type']).toBe('application/json')

    // 3. Refresh rotates tokens inside main process without exposing raw tokens over IPC
    const refreshRes = await proxy.refreshSession({
      hubId: 'hub-rust-18852',
      accountId: 'acc-work'
    })
    expect(refreshRes.ok).toBe(true)
    expect(JSON.stringify(refreshRes)).not.toContain('raw-secret-access-token-2')
    expect(JSON.stringify(refreshRes)).not.toContain('raw-secret-refresh-token-2')

    // 4. Short-lived one-time WS ticket uses rotated token without leaking long-lived token
    const wsTicketRes = await proxy.issueWsTicket({
      hubId: 'hub-rust-18852',
      accountId: 'acc-work'
    })
    expect(wsTicketRes.ok).toBe(true)
    if (wsTicketRes.ok) {
      expect(wsTicketRes.ticket).toBe('one-time-short-ticket-xyz')
      expect(wsTicketRes.wsOrigin).toMatch(/^ws:\/\/127\.0\.0\.1:/)
    }
    expect(JSON.stringify(wsTicketRes)).not.toContain('raw-secret-access-token-2')

    // 4b. A Hub that drops the connection reports no HTTP status and costs no stored session
    const ref = { hubId: 'hub-rust-18852', accountId: 'acc-work' }
    dropConnections = true
    for (const lost of [await proxy.refreshSession(ref), await proxy.issueWsTicket(ref)]) {
      expect(lost).toMatchObject({ ok: false, statusCode: undefined, errorCode: 'network_error' })
    }
    dropConnections = false
    expect((await store.getSessionStatus(ref)).hasSession).toBe(true)
    expect((await proxy.issueWsTicket(ref)).ok).toBe(true)

    // 5. Hub/account switch immediately aborts in-flight proxy requests
    const hangingPromise = proxy.executeProxyRequest({
      hubId: 'hub-rust-18852',
      accountId: 'acc-work',
      method: 'GET',
      path: '/api/hub/v1/hang'
    })
    await new Promise((r) => setTimeout(r, 25))
    const abortedCount = proxy.abortScope({ hubId: 'hub-rust-18852', accountId: 'acc-work' })
    expect(abortedCount).toBe(1)
    const hangResult = await hangingPromise
    expect(hangResult.ok).toBe(false)
    expect(hangResult.errorCode).toBe('aborted')

    // 6. LocalExecutionNode enforces fail-closed workspace roots + symlink escape guard
    const nodeManager = new LocalExecutionNodeManager({
      store,
      nodeId: 'node-desktop-1',
      displayName: 'Desktop Node',
      platform: 'linux'
    })
    // Offline -> fail-closed
    expect(() => nodeManager.assertAuthorizedWorkspacePath(join(authorizedRoot, 'safe.md'))).toThrow(
      /offline/
    )

    await nodeManager.configure({
      hubId: 'hub-rust-18852',
      accountId: 'acc-work',
      authorizedWorkspaceRoots: [authorizedRoot],
      heartbeatIntervalMs: 60_000
    })
    expect(nodeManager.getStatus().status).toBe('online')
    expect(nodeManager.getStatus().authorizedWorkspaceRoots).toHaveLength(1)
    expect(nodeManager.assertAuthorizedWorkspacePath(join(authorizedRoot, 'safe.md')).resolvedPath).toContain(
      'safe.md'
    )
    expect(() => nodeManager.assertAuthorizedWorkspacePath(join(authorizedRoot, 'leak.key'))).toThrow(
      /escapes authorized workspace roots/
    )

    await nodeManager.stop()
  })
})

describe('DesktopHubProxyService bounded clockOffsetMs replay alignment', () => {
  it('applies per-hubId bounded clockOffsetMs to submitDesktopAuth, refreshSession, and issueWsTicket while rejecting untrusted/out-of-bounds/expired offsets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botark-clock-test-'))
    const serverTimeRef = { nowMs: 1_770_000_000_000 }
    let localClockSkewMs = -180_000 // Local clock 3 minutes behind server (exceeds Rust 60s replay window, within +/-5m bound)
    let healthMode: 'normal' | 'huge' | 'mismatch' = 'normal'
    let exchangeAttempts = 0
    let registerAttempts = 0
    let wsTicketAttempts = 0
    let refreshAttempts = 0
    const seenNonces = new Set<string>()
    const recordedTimestamps: Array<{ path: string; timestampMs: number; nonce: string }> = []

    const verifyReplay = (req: http.IncomingMessage, res: http.ServerResponse, path: string): boolean => {
      const tsRaw = req.headers['x-hub-timestamp']
      const nonceRaw = req.headers['x-hub-nonce']
      const ts = typeof tsRaw === 'string' ? Number(tsRaw) : Number.NaN
      const nonce = typeof nonceRaw === 'string' ? nonceRaw : ''
      recordedTimestamps.push({ path, timestampMs: ts, nonce })
      if (!Number.isFinite(ts) || !nonce || seenNonces.has(nonce) || Math.abs(serverTimeRef.nowMs - ts) > 60_000) {
        res.statusCode = 401
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: false, code: 'REPLAY_DETECTED', message: 'Clock skew or replay' }))
        return false
      }
      seenNonces.add(nonce)
      return true
    }

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        if (req.method === 'GET' && url.pathname === '/api/hub/v1/health') {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          if (healthMode === 'huge') {
            res.end(JSON.stringify({ ok: true, hubId: 'hub-clock-a', serverTimeMs: serverTimeRef.nowMs + 3_600_000 }))
            return
          }
          if (healthMode === 'mismatch') {
            res.end(JSON.stringify({ ok: true, hubId: 'hub-evil-other', serverTimeMs: serverTimeRef.nowMs + 120_000 }))
            return
          }
          res.end(JSON.stringify({ ok: true, hubId: 'hub-clock-a', serverTimeMs: serverTimeRef.nowMs }))
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/hub/v1/auth/login') {
          if (!verifyReplay(req, res, url.pathname)) return
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              ok: true,
              hubId: 'hub-clock-a',
              serverTimeMs: serverTimeRef.nowMs,
              accessToken: 'clk-access-1',
              refreshToken: 'clk-refresh-1',
              signingKeyBase64Url: 'clk-sign-1',
              device: {
                deviceId: 'dev-clk-1',
                accountId: 'acc-clk-1',
                tenantId: 't1',
                ownerId: 'u1',
                sessionId: 'sess-clk-1',
                deviceKeyFingerprint: 'fp-clk-1',
                accessExpiresAtMs: serverTimeRef.nowMs + 900_000,
                refreshExpiresAtMs: serverTimeRef.nowMs + 86_400_000,
                scopes: ['sync:read', 'sync:write']
              }
            })
          )
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/hub/v1/auth/oauth/exchange') {
          exchangeAttempts += 1
          if (!verifyReplay(req, res, url.pathname)) return
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              ok: true,
              hubId: 'hub-clock-a',
              serverTimeMs: serverTimeRef.nowMs,
              accessToken: 'clk-oauth-access',
              refreshToken: 'clk-oauth-refresh',
              signingKeyBase64Url: 'clk-oauth-sign',
              device: {
                deviceId: 'dev-clk-1',
                accountId: 'acc-clk-1',
                tenantId: 't1',
                ownerId: 'u1',
                sessionId: 'sess-clk-oauth',
                deviceKeyFingerprint: 'fp-clk-1',
                accessExpiresAtMs: serverTimeRef.nowMs + 900_000,
                refreshExpiresAtMs: serverTimeRef.nowMs + 86_400_000,
                scopes: ['sync:read', 'sync:write']
              }
            })
          )
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/hub/v1/auth/register') {
          registerAttempts += 1
          if (!verifyReplay(req, res, url.pathname)) return
          res.statusCode = 201
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ ok: true }))
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/hub/v1/sessions/refresh') {
          refreshAttempts += 1
          if (!verifyReplay(req, res, url.pathname)) return
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              ok: true,
              hubId: 'hub-clock-a',
              serverTimeMs: serverTimeRef.nowMs,
              accessToken: 'clk-access-2',
              refreshToken: 'clk-refresh-2',
              device: {
                deviceId: 'dev-clk-1',
                accountId: 'acc-clk-1',
                sessionId: 'sess-clk-2',
                deviceKeyFingerprint: 'fp-clk-1',
                accessExpiresAtMs: serverTimeRef.nowMs + 900_000,
                refreshExpiresAtMs: serverTimeRef.nowMs + 86_400_000,
                scopes: ['sync:read', 'sync:write']
              }
            })
          )
          return
        }

        if (req.method === 'POST' && url.pathname === '/api/hub/v1/ws/tickets') {
          wsTicketAttempts += 1
          if (!verifyReplay(req, res, url.pathname)) return
          res.statusCode = 201
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              ok: true,
              ticketId: 'wst_clk_1',
              ticket: 'ticket_clk_ok',
              expiresAtMs: serverTimeRef.nowMs + 30_000,
              wsPath: '/api/hub/v1/ws'
            })
          )
          return
        }

        res.statusCode = 404
        res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND' }))
      })
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port
    const endpointA = `http://127.0.0.1:${port}`
    const endpointB = `http://localhost:${port}`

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

    const store = new DesktopServerProfileStore({ userDataDir: dir, safeStorage })
    const proxy = new DesktopHubProxyService({
      store,
      now: () => serverTimeRef.nowMs + localClockSkewMs
    })

    try {
      await store.upsertProfile({
        hubId: 'hub-clock-a',
        displayName: 'Clock Hub A',
        endpointUrl: endpointA,
        allowIsolatedLoopback: true
      })
      await store.upsertProfile({
        hubId: 'hub-clock-b',
        displayName: 'Clock Hub B',
        endpointUrl: endpointB,
        allowIsolatedLoopback: true
      })

      // 1. Cold oauth/exchange & invite register MUST NOT auto-retry on REPLAY_DETECTED
      const coldExchange = await proxy.submitDesktopAuth('hub-clock-a', {
        kind: 'oauth/exchange',
        exchange_code: 'one-time-code',
        app_code_verifier: 'verifier-1'
      })
      expect(coldExchange.ok).toBe(false)
      expect(exchangeAttempts).toBe(1)

      const coldRegister = await proxy.submitDesktopAuth('hub-clock-a', {
        kind: 'register',
        email: 'invite@example.invalid',
        password: 'StrongPassword!2026',
        inviteToken: 'hubinv_once'
      })
      expect(coldRegister.ok).toBe(false)
      expect(registerAttempts).toBe(1)

      // 2. Cold login calibrates once on REPLAY_DETECTED, retries with a fresh nonce, and succeeds
      const loginRes = await proxy.submitDesktopAuth('hub-clock-a', {
        kind: 'login',
        username: 'user@example.invalid',
        password: 'Password!2026',
        deviceName: 'Desktop'
      })
      expect(loginRes.ok).toBe(true)
      expect(proxy.getClockOffsetMs('hub-clock-a')).toBe(180_000)
      expect(proxy.getClockOffsetMs('hub-clock-b')).toBe(0) // Strictly per-hubId isolated

      // 3. Subsequent oauth/exchange, refreshSession, and issueWsTicket succeed on first attempt with aligned timestamps
      const warmExchange = await proxy.submitDesktopAuth('hub-clock-a', {
        kind: 'oauth/exchange',
        exchange_code: 'one-time-code-2',
        app_code_verifier: 'verifier-2'
      })
      expect(warmExchange.ok).toBe(true)
      expect(exchangeAttempts).toBe(2)

      const refreshRes = await proxy.refreshSession({ hubId: 'hub-clock-a', accountId: 'acc-clk-1' })
      expect(refreshRes.ok).toBe(true)
      expect(refreshAttempts).toBe(1)

      const wsRes = await proxy.issueWsTicket({ hubId: 'hub-clock-a', accountId: 'acc-clk-1' })
      expect(wsRes.ok).toBe(true)
      expect(wsTicketAttempts).toBe(1)

      // 4. Out-of-bounds (>5min) and mismatched-hubId serverTimeMs are rejected without poisoning valid cache
      healthMode = 'huge'
      expect(await proxy.syncClockOffset('hub-clock-a')).toBeNull()
      expect(proxy.getClockOffsetMs('hub-clock-a')).toBe(180_000)

      healthMode = 'mismatch'
      expect(await proxy.syncClockOffset('hub-clock-a')).toBeNull()
      expect(proxy.getClockOffsetMs('hub-clock-a')).toBe(180_000)

      // 5. TTL expiry (>5min) evicts stale offset; refreshSession & issueWsTicket self-heal once on REPLAY_DETECTED
      //    with fresh nonces and preserve session credentials instead of wiping safeStorage.
      healthMode = 'normal'
      serverTimeRef.nowMs += 6 * 60_000
      expect(proxy.getClockOffsetMs('hub-clock-a')).toBe(0)

      const refreshAfterTtl = await proxy.refreshSession({ hubId: 'hub-clock-a', accountId: 'acc-clk-1' })
      expect(refreshAfterTtl.ok).toBe(true)
      expect(refreshAttempts).toBe(3) // 1 rejected REPLAY_DETECTED + 1 calibrated retry with fresh nonce
      expect(await store.readSessionSecretForMain({ hubId: 'hub-clock-a', accountId: 'acc-clk-1' })).toBeTruthy()

      // Expire again and verify issueWsTicket also self-heals once on REPLAY_DETECTED
      serverTimeRef.nowMs += 6 * 60_000
      const ticketAfterTtl = await proxy.issueWsTicket({ hubId: 'hub-clock-a', accountId: 'acc-clk-1' })
      expect(ticketAfterTtl.ok).toBe(true)
      expect(wsTicketAttempts).toBe(3)

      // 6. Changing profile endpointUrl immediately invalidates cached offset
      await store.upsertProfile({
        hubId: 'hub-clock-a',
        displayName: 'Clock Hub A',
        endpointUrl: endpointB,
        allowIsolatedLoopback: true
      })
      expect(proxy.getClockOffsetMs('hub-clock-a')).toBe(0)
      expect(recordedTimestamps.length).toBeGreaterThan(0)
    } finally {
      proxy.abortScope()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
