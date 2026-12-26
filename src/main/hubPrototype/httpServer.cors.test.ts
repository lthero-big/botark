import { describe, expect, it } from 'vitest'
import { HubStore } from './eventStore.ts'
import { resolveAllowedCorsOrigin, StandaloneHubServer } from './httpServer.ts'
import { UserAuthGatewayServer, UserAuthStore } from './userAuth.ts'
import { connectRfc6455WebSocket, type WsConnectError } from './wsTransport.ts'

describe('StandaloneHubServer strict loopback CORS & browser WS protocol', () => {
  it('allows only strict loopback or explicitly allowlisted origins and never wildcard *', () => {
    expect(resolveAllowedCorsOrigin('http://127.0.0.1:5174')).toBe('http://127.0.0.1:5174')
    expect(resolveAllowedCorsOrigin('http://localhost:5174')).toBe('http://localhost:5174')
    expect(resolveAllowedCorsOrigin('http://[::1]:5174')).toBe('http://[::1]:5174')
    expect(resolveAllowedCorsOrigin('https://127.0.0.1:18741')).toBe('https://127.0.0.1:18741')
    expect(resolveAllowedCorsOrigin('https://hub.internal.test', ['https://hub.internal.test'])).toBe(
      'https://hub.internal.test'
    )

    // Strictly rejected origins
    expect(resolveAllowedCorsOrigin('*')).toBeNull()
    expect(resolveAllowedCorsOrigin('null')).toBeNull()
    expect(resolveAllowedCorsOrigin('https://evil.example.com')).toBeNull()
    expect(resolveAllowedCorsOrigin('https://evil.example.com', ['*'])).toBeNull()
    expect(resolveAllowedCorsOrigin('http://127.0.0.1.evil.example:5174')).toBeNull()
    expect(resolveAllowedCorsOrigin('http://127.0.0.1:5174/path')).toBeNull()
    expect(resolveAllowedCorsOrigin('file:///index.html')).toBeNull()
  })

  it('serves OPTIONS preflight with exact loopback Origin, rejects evil Origin, and supports browser subprotocol WS + session.revoked (4401)', async () => {
    const now = Date.parse('2026-12-26T12:00:00.000Z')
    const store = new HubStore({ hubId: 'hub-cors-test', now: () => now })
    const server = new StandaloneHubServer({
      store,
      hubId: 'hub-cors-test',
      bootstrapToken: 'boot-cors-test',
      host: '127.0.0.1',
      port: 0,
      allowedOrigins: ['https://allowed.local.test'],
      now: () => now
    })
    const info = await server.start()
    let nonce = 0
    const replayHeaders = () => ({
      'X-Hub-Timestamp': String(now),
      'X-Hub-Nonce': `cors_nonce_${++nonce}`
    })

    try {
      // 1. Valid loopback OPTIONS preflight
      const okPre = await fetch(`${info.baseUrl}/api/hub/v1/health`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://127.0.0.1:5174',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Authorization, X-Hub-Timestamp, X-Hub-Nonce, Idempotency-Key, X-Client-Version'
        }
      })
      expect(okPre.status).toBe(204)
      expect(okPre.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5174')
      expect(okPre.headers.get('access-control-allow-origin')).not.toBe('*')
      expect(okPre.headers.get('vary')).toBe('Origin')
      const allowedHeaders = okPre.headers.get('access-control-allow-headers') ?? ''
      for (const required of [
        'Authorization',
        'X-Hub-Timestamp',
        'X-Hub-Nonce',
        'Idempotency-Key',
        'X-Client-Version'
      ]) {
        expect(allowedHeaders).toContain(required)
      }

      // 2. Explicit allowlist origin works
      const explicitPre = await fetch(`${info.baseUrl}/api/hub/v1/health`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://allowed.local.test' }
      })
      expect(explicitPre.status).toBe(204)
      expect(explicitPre.headers.get('access-control-allow-origin')).toBe('https://allowed.local.test')

      // 3. Disallowed origin rejected on OPTIONS and never echoed on GET
      const badPre = await fetch(`${info.baseUrl}/api/hub/v1/health`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example.com' }
      })
      expect(badPre.status).toBe(403)
      expect(badPre.headers.get('access-control-allow-origin')).toBeNull()

      const badGet = await fetch(`${info.baseUrl}/api/hub/v1/health`, {
        headers: { Origin: 'https://evil.example.com' }
      })
      expect(badGet.status).toBe(200)
      expect(badGet.headers.get('access-control-allow-origin')).toBeNull()

      // 4. Pair device, issue WS ticket, verify browser subprotocol WS with loopback Origin & 4401 revoke
      const chRes = await fetch(`${info.baseUrl}/api/hub/v1/pairing/challenges`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer boot-cors-test',
          ...replayHeaders()
        },
        body: JSON.stringify({
          tenantId: 't-cors',
          accountId: 'work',
          ownerId: 'user-work',
          allowedScopes: ['sync:read', 'sync:write', 'device:manage']
        })
      })
      expect(chRes.status).toBe(201)
      const { challenge } = (await chRes.json()) as { challenge: { pairingToken: string } }

      const pairRes = await fetch(`${info.baseUrl}/api/hub/v1/pairing/complete`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://127.0.0.1:5174',
          ...replayHeaders()
        },
        body: JSON.stringify({
          pairingToken: challenge.pairingToken,
          deviceName: 'Chrome Web',
          platform: 'web'
        })
      })
      expect(pairRes.status).toBe(201)
      expect(pairRes.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5174')
      const paired = (await pairRes.json()) as {
        device: { deviceId: string }
        accessToken: string
      }

      const ticketRes = await fetch(`${info.baseUrl}/api/hub/v1/ws/tickets`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://127.0.0.1:5174',
          Authorization: `Bearer ${paired.accessToken}`,
          ...replayHeaders()
        },
        body: JSON.stringify({})
      })
      expect(ticketRes.status).toBe(201)
      const { ticket } = (await ticketRes.json()) as { ticket: string }

      // Disallowed Origin rejected on WS upgrade (403)
      await expect(
        connectRfc6455WebSocket(info.wsUrl, {
          headers: { Origin: 'https://evil.example.com' },
          protocols: ['botark-hub-v1', `botark-ticket.${ticket}`]
        })
      ).rejects.toMatchObject({ statusCode: 403 } satisfies Partial<WsConnectError>)

      // Ticket is still unused (rejection happened before ticket consumption); loopback Origin succeeds!
      const ws = await connectRfc6455WebSocket(info.wsUrl, {
        headers: { Origin: 'http://127.0.0.1:5174' },
        protocols: ['botark-hub-v1', `botark-ticket.${ticket}`]
      })
      const ready = await ws.waitForMessage((m) => m['type'] === 'ws.ready')
      expect(ready['hubId']).toBe('hub-cors-test')
      expect(ready['deviceId']).toBe(paired.device.deviceId)

      // Revoke device -> instant session.revoked push + close code 4401
      const revokeRes = await fetch(
        `${info.baseUrl}/api/hub/v1/devices/${encodeURIComponent(paired.device.deviceId)}/revoke`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'http://127.0.0.1:5174',
            Authorization: `Bearer ${paired.accessToken}`,
            ...replayHeaders()
          },
          body: JSON.stringify({})
        }
      )
      expect(revokeRes.status).toBe(200)
      const revokedMsg = await ws.waitForMessage((m) => m['type'] === 'session.revoked')
      expect(revokedMsg['reason']).toBe('device_revoked')
      const closeInfo = await ws.closedPromise
      expect(closeInfo.code).toBe(4401)
    } finally {
      await server.stop()
    }
  })

  it('enforces consistent Origin, OPTIONS preflight, and /api/hub/v1/ws subprotocol across proxy.mjs -> UserAuthGatewayServer -> StandaloneHubServer for loopback and Tailnet HTTPS', async () => {
    const tailnetOrigin = 'https://netcup-de.tail416d55.ts.net:8443'
    const store = new HubStore({ hubId: 'hub-same-origin-test' })
    const userStore = new UserAuthStore()
    userStore.ensureUser({
      userId: 'usr_cors_lab',
      username: 'cors_tester',
      password: 'Synth-Password-1234!',
      displayName: 'CORS Lab Tester',
      tenantId: 'default',
      accountId: 'acct_cors',
      role: 'admin'
    })

    const gateway = new UserAuthGatewayServer({
      store,
      userStore,
      bootstrapToken: 'boot-same-origin-test-token',
      host: '127.0.0.1',
      port: 0,
      allowedOrigins: [tailnetOrigin],
      hubOptions: {
        hubId: 'hub-same-origin-test',
        allowedOrigins: [tailnetOrigin]
      }
    })
    const gwInfo = await gateway.start()

    const proxyModPath = '../../../scripts/hub-lab/proxy.mjs'
    const { createHubLabProxyServer } = (await import(/* @vite-ignore */ proxyModPath)) as {
      createHubLabProxyServer: (opts: {
        host: string
        port: number
        upstreamHost: string
        upstreamPort: number
        allowedOrigins: string[]
      }) => {
        start: () => Promise<{ host: string; port: number; baseUrl: string }>
        stop: () => Promise<void>
      }
    }
    const proxy = createHubLabProxyServer({
      host: '127.0.0.1',
      port: 0,
      upstreamHost: '127.0.0.1',
      upstreamPort: gwInfo.port,
      allowedOrigins: [tailnetOrigin]
    })
    const proxyInfo = await proxy.start()
    const loopbackOrigin = proxyInfo.baseUrl

    let nonce = 0
    const replay = () => ({
      'X-Hub-Timestamp': String(Date.now()),
      'X-Hub-Nonce': `so_nonce_${++nonce}`
    })

    try {
      // 1. Both loopback and Tailnet origins pass OPTIONS preflight with exact Origin (never `*`)
      for (const origin of [loopbackOrigin, tailnetOrigin]) {
        const pre = await fetch(`${proxyInfo.baseUrl}/api/hub/v1/auth/login`, {
          method: 'OPTIONS',
          headers: { Origin: origin }
        })
        expect(pre.status).toBe(204)
        expect(pre.headers.get('access-control-allow-origin')).toBe(origin)
        expect(pre.headers.get('access-control-allow-origin')).not.toBe('*')
        expect(pre.headers.get('access-control-allow-headers')).toContain('X-Hub-Ws-Ticket')
      }

      // 2. Untrusted origin rejected with 403 on OPTIONS & API
      const badPre = await fetch(`${proxyInfo.baseUrl}/api/hub/v1/auth/login`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example.com' }
      })
      expect(badPre.status).toBe(403)
      expect(badPre.headers.get('access-control-allow-origin')).toBeNull()

      // 3. /api/hub/v1/health exposes auth.enabled = true for Web auto-detection
      const healthRes = await fetch(`${proxyInfo.baseUrl}/api/hub/v1/health?clientVersion=0.27.0`, {
        headers: { Origin: tailnetOrigin }
      })
      expect(healthRes.status).toBe(200)
      expect(healthRes.headers.get('access-control-allow-origin')).toBe(tailnetOrigin)
      const healthBody = (await healthRes.json()) as {
        ok: boolean
        auth?: { enabled?: boolean }
        compatibility?: { compatible?: boolean }
      }
      expect(healthBody.ok).toBe(true)
      expect(healthBody.auth?.enabled).toBe(true)
      expect(healthBody.compatibility?.compatible).toBe(true)

      // 4. Login via proxy with Tailnet Origin + issue WS ticket + open WS over proxy with Tailnet Origin
      const loginRes = await fetch(`${proxyInfo.baseUrl}/api/hub/v1/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: tailnetOrigin,
          ...replay()
        },
        body: JSON.stringify({
          username: 'cors_tester',
          password: 'Synth-Password-1234!',
          deviceName: 'Tailnet Web Browser',
          platform: 'web'
        })
      })
      expect(loginRes.status).toBe(200)
      expect(loginRes.headers.get('access-control-allow-origin')).toBe(tailnetOrigin)
      const loggedIn = (await loginRes.json()) as { accessToken: string }

      const ticketRes = await fetch(`${proxyInfo.baseUrl}/api/hub/v1/ws/tickets`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: tailnetOrigin,
          Authorization: `Bearer ${loggedIn.accessToken}`,
          ...replay()
        },
        body: JSON.stringify({})
      })
      expect(ticketRes.status).toBe(201)
      const { ticket } = (await ticketRes.json()) as { ticket: string }

      // Disallowed origin fails WS upgrade before consuming ticket
      await expect(
        connectRfc6455WebSocket(`ws://127.0.0.1:${proxyInfo.port}/api/hub/v1/ws`, {
          headers: { Origin: 'https://evil.example.com' },
          protocols: ['botark-hub-v1', `botark-ticket.${ticket}`]
        })
      ).rejects.toMatchObject({ statusCode: 403 } satisfies Partial<WsConnectError>)

      // Tailnet origin succeeds end-to-end across proxy -> gateway -> internal Hub with subprotocol
      const ws = await connectRfc6455WebSocket(`ws://127.0.0.1:${proxyInfo.port}/api/hub/v1/ws`, {
        headers: { Origin: tailnetOrigin },
        protocols: ['botark-hub-v1', `botark-ticket.${ticket}`]
      })
      const ready = await ws.waitForMessage((m) => m['type'] === 'ws.ready')
      expect(ready['hubId']).toBe('hub-same-origin-test')

      // Logout revokes device and disconnects live WS immediately with 4401
      const logoutRes = await fetch(`${proxyInfo.baseUrl}/api/hub/v1/auth/logout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: tailnetOrigin,
          Authorization: `Bearer ${loggedIn.accessToken}`,
          ...replay()
        },
        body: JSON.stringify({})
      })
      expect(logoutRes.status).toBe(200)
      const closeInfo = await ws.closedPromise
      expect(closeInfo.code).toBe(4401)
    } finally {
      await proxy.stop()
      await gateway.stop()
    }
  })
})
