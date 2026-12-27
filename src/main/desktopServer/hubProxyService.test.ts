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
