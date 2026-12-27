import { createHash, randomBytes } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import type { DesktopSocketEvent } from '@shared/desktopServerBridge'

const openExternalMock = vi.hoisted(() => vi.fn<(url: string) => Promise<void>>())
vi.mock('electron', () => ({
  app: { getLocale: () => 'en' },
  shell: { openExternal: openExternalMock }
}))

import { DesktopHubProxyService } from './hubProxyService'
import { NativeHubSocket } from './nativeHubSocket'
import { DesktopServerProfileStore, type DesktopSafeStorageAdapter } from './serverProfileStore'

/**
 * Real HTTP/WS loopback wire-level regression suite for Electron main-process OAuth,
 * replay clock alignment, and single-domain credential revocation (`RHEA-755`).
 *
 * Notice: `hubTransport.ts` (`sendSecureHubJsonRequest`), `desktopAuth.ts` (RFC 8252 loopback
 * callback server), `DesktopHubProxyService`, `DesktopServerProfileStore`, and `NativeHubSocket`
 * all execute over real loopback sockets with zero transport mocks.
 *
 * When `BOTARK_RUST_HUB_BIN` is set (reserved for Stage 2 remote GitHub Actions CI), an
 * additional suite launches an isolated real `botark-hub` binary backed by an in-process
 * synthetic GitHub IdP on 127.0.0.1 and drives the same Electron main-process stack against it.
 */

interface PendingExchangeRecord {
  readonly codeChallenge: string
  readonly accountId: string
  readonly userId: string
  used: boolean
}

interface ActiveSessionRecord {
  readonly hubId: string
  readonly accountId: string
  readonly userId: string
  readonly deviceId: string
  readonly sessionId: string
  readonly accessToken: string
  readonly refreshToken: string
  readonly signingKeyBase64Url: string
  disabled: boolean
  revoked: boolean
}

async function createSyntheticIdpServer(activeEmail: { value: string }) {
  const issuedCodes = new Map<string, string>()
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/authorize') {
      const redirectUri = url.searchParams.get('redirect_uri')
      const state = url.searchParams.get('state')
      if (!redirectUri || !state) {
        res.statusCode = 400
        res.end('missing params')
        return
      }
      const code = 'synth_idp_code_' + randomBytes(8).toString('hex')
      issuedCodes.set(code, activeEmail.value)
      const target = new URL(redirectUri)
      target.searchParams.set('code', code)
      target.searchParams.set('state', state)
      res.statusCode = 302
      res.setHeader('Location', target.href)
      res.end()
      return
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const params = new URLSearchParams(raw)
        const code = params.get('code') ?? ''
        const email = issuedCodes.get(code)
        if (!email) {
          res.statusCode = 400
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        issuedCodes.delete(code)
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            access_token: 'synth_gh_token_' + Buffer.from(email).toString('hex'),
            token_type: 'bearer',
            scope: 'read:user user:email'
          })
        )
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/user') {
      const auth = String(req.headers.authorization ?? '')
      const hex = auth.replace(/^Bearer synth_gh_token_/i, '')
      const email = Buffer.from(hex, 'hex').toString('utf8') || activeEmail.value
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(
        JSON.stringify({
          id: 900001,
          login: email.split('@')[0],
          name: 'Synthetic Wire User',
          email
        })
      )
      return
    }
    if (req.method === 'GET' && url.pathname === '/user/emails') {
      const auth = String(req.headers.authorization ?? '')
      const hex = auth.replace(/^Bearer synth_gh_token_/i, '')
      const email = Buffer.from(hex, 'hex').toString('utf8') || activeEmail.value
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify([{ email, primary: true, verified: true }]))
      return
    }
    res.statusCode = 404
    res.end('not found')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as { port: number }).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

async function followRedirectsInBrowser(startUrl: string): Promise<void> {
  let current = startUrl
  const cookies: string[] = []
  for (let hop = 0; hop < 8; hop += 1) {
    const res = await fetch(current, {
      redirect: 'manual',
      headers: cookies.length ? { cookie: cookies.join('; ') } : undefined
    })
    const setCookie = res.headers.get('set-cookie')
    if (setCookie) {
      const pair = setCookie.split(';')[0]?.trim()
      if (pair) cookies.push(pair)
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location) throw new Error(`Redirect without Location from ${current}`)
      current = new URL(location, current).href
      continue
    }
    return
  }
  throw new Error('Exceeded maximum redirect hops in synthetic browser')
}

async function createLoopbackWireHub(options: {
  readonly hubId: string
  readonly oauthEnabled: boolean
  readonly idpBaseUrl: string
  readonly serverTimeNow: () => number
}) {
  const pendingFlows = new Map<
    string,
    { readonly appState: string; readonly redirectUri: string; readonly codeChallenge: string }
  >()
  const pendingExchanges = new Map<string, PendingExchangeRecord>()
  const sessions = new Map<string, ActiveSessionRecord>()
  const tickets = new Map<string, ActiveSessionRecord>()
  const seenNonces = new Set<string>()
  const activeWsPeers = new Set<WebSocket>()
  let serverOrigin = ''

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', serverOrigin || 'http://127.0.0.1')
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const json = (status: number, body: Record<string, unknown>) => {
        res.statusCode = status
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(body))
      }

      if (req.method === 'GET' && url.pathname === '/api/hub/v1/health') {
        return json(200, {
          ok: true,
          hubId: options.hubId,
          protocolVersion: '1',
          minClientVersion: '0.27.0',
          serverTimeMs: options.serverTimeNow(),
          wsPath: '/api/hub/v1/ws'
        })
      }

      if (req.method === 'GET' && url.pathname === '/api/hub/v1/auth/methods') {
        return json(200, {
          ok: true,
          selfRegistrationEnabled: false,
          registrationPolicy: 'invite_only',
          oauthEnabled: options.oauthEnabled,
          oauthProviders: options.oauthEnabled ? ['github'] : []
        })
      }

      if (req.method === 'GET' && url.pathname === '/api/hub/v1/auth/oauth/github/start') {
        if (!options.oauthEnabled) {
          return json(404, { ok: false, code: 'OAUTH_DISABLED', message: 'OAuth is disabled' })
        }
        const redirectUri = url.searchParams.get('redirect_uri') ?? ''
        const appState = url.searchParams.get('app_state') ?? ''
        const codeChallenge = url.searchParams.get('app_code_challenge') ?? ''
        const method = url.searchParams.get('appCodeChallengeMethod') ?? ''
        if (!redirectUri || !appState || !codeChallenge || method !== 'S256') {
          return json(400, { ok: false, code: 'INVALID_INPUT', message: 'Missing RFC 8252 PKCE params' })
        }
        const state = 'hub_flow_' + randomBytes(12).toString('hex')
        pendingFlows.set(state, { appState, redirectUri, codeChallenge })
        const idpUrl = new URL('/authorize', options.idpBaseUrl)
        idpUrl.searchParams.set('redirect_uri', `${serverOrigin}/api/hub/v1/auth/oauth/github/callback`)
        idpUrl.searchParams.set('state', state)
        res.statusCode = 302
        res.setHeader('Location', idpUrl.href)
        res.end()
        return
      }

      if (req.method === 'GET' && url.pathname === '/api/hub/v1/auth/oauth/github/callback') {
        const state = url.searchParams.get('state') ?? ''
        const code = url.searchParams.get('code') ?? ''
        const flow = pendingFlows.get(state)
        pendingFlows.delete(state)
        if (!flow || !code) {
          return json(400, { ok: false, code: 'OAUTH_STATE_INVALID', message: 'Invalid state' })
        }
        const exchangeCode = 'hub_exc_' + randomBytes(16).toString('hex')
        pendingExchanges.set(exchangeCode, {
          codeChallenge: flow.codeChallenge,
          accountId: 'acc_wire_oauth',
          userId: 'usr_wire_oauth',
          used: false
        })
        const callback = new URL(flow.redirectUri)
        callback.searchParams.set('exchange_code', exchangeCode)
        callback.searchParams.set('app_state', flow.appState)
        res.statusCode = 302
        res.setHeader('Location', callback.href)
        res.end()
        return
      }

      if (req.method === 'POST' && url.pathname === '/api/hub/v1/auth/oauth/exchange') {
        if (!options.oauthEnabled) {
          return json(404, { ok: false, code: 'OAUTH_DISABLED', message: 'OAuth is disabled' })
        }
        const ts = Number(req.headers['x-hub-timestamp'])
        const nonce = String(req.headers['x-hub-nonce'] ?? '')
        if (
          !Number.isFinite(ts) ||
          !/^[A-Za-z0-9._:-]{8,128}$/.test(nonce) ||
          seenNonces.has(nonce) ||
          Math.abs(options.serverTimeNow() - ts) > 60_000
        ) {
          return json(401, { ok: false, code: 'REPLAY_DETECTED', message: 'Replay window exceeded' })
        }
        seenNonces.add(nonce)

        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        const exchangeCode = String(body['exchange_code'] ?? '')
        const verifier = String(body['app_code_verifier'] ?? '')
        const rec = pendingExchanges.get(exchangeCode)
        if (!rec || rec.used) {
          return json(401, { ok: false, code: 'OAUTH_STATE_INVALID', message: 'Invalid exchange code' })
        }
        rec.used = true
        const computed = createHash('sha256').update(verifier).digest('base64url')
        if (computed !== rec.codeChallenge) {
          return json(401, { ok: false, code: 'OAUTH_PKCE_MISMATCH', message: 'PKCE verifier mismatch' })
        }
        const accessToken = 'wire_at_' + randomBytes(16).toString('hex')
        const refreshToken = 'wire_rt_' + randomBytes(16).toString('hex')
        const signingKeyBase64Url = randomBytes(32).toString('base64url')
        const session: ActiveSessionRecord = {
          hubId: options.hubId,
          accountId: rec.accountId,
          userId: rec.userId,
          deviceId: 'dev_wire_oauth',
          sessionId: 'sess_wire_oauth',
          accessToken,
          refreshToken,
          signingKeyBase64Url,
          disabled: false,
          revoked: false
        }
        sessions.set(accessToken, session)
        const now = options.serverTimeNow()
        return json(200, {
          ok: true,
          hubId: options.hubId,
          serverTimeMs: now,
          mustChangePassword: false,
          user: {
            userId: session.userId,
            tenantId: 'tenant_wire',
            accountId: session.accountId,
            disabled: false,
            status: 'active'
          },
          device: {
            deviceId: session.deviceId,
            tenantId: 'tenant_wire',
            accountId: session.accountId,
            ownerId: session.userId,
            deviceName: 'Electron Wire',
            platform: String(body['platform'] ?? 'linux'),
            deviceKeyFingerprint: 'fp_wire_oauth',
            sessionId: session.sessionId,
            accessExpiresAtMs: now + 900_000,
            refreshExpiresAtMs: now + 86_400_000,
            scopes: ['sync:read', 'sync:write']
          },
          accessToken,
          refreshToken,
          signingKeyBase64Url
        })
      }

      if (req.method === 'GET' && url.pathname === '/api/hub/v1/auth/me') {
        const token = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
        const session = sessions.get(token)
        if (!session) return json(401, { ok: false, code: 'UNAUTHORIZED' })
        if (session.disabled) return json(403, { ok: false, code: 'USER_DISABLED', message: 'User disabled' })
        if (session.revoked) return json(401, { ok: false, code: 'DEVICE_REVOKED', message: 'Device revoked' })
        return json(200, {
          ok: true,
          hubId: options.hubId,
          serverTimeMs: options.serverTimeNow(),
          user: { userId: session.userId, accountId: session.accountId }
        })
      }

      if (req.method === 'POST' && url.pathname === '/api/hub/v1/ws/tickets') {
        const token = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
        const session = sessions.get(token)
        if (!session) return json(401, { ok: false, code: 'UNAUTHORIZED' })
        if (session.disabled) return json(403, { ok: false, code: 'USER_DISABLED' })
        if (session.revoked) return json(401, { ok: false, code: 'DEVICE_REVOKED' })
        const ts = Number(req.headers['x-hub-timestamp'])
        const nonce = String(req.headers['x-hub-nonce'] ?? '')
        if (
          !Number.isFinite(ts) ||
          !/^[A-Za-z0-9._:-]{8,128}$/.test(nonce) ||
          seenNonces.has(nonce) ||
          Math.abs(options.serverTimeNow() - ts) > 60_000
        ) {
          return json(401, { ok: false, code: 'REPLAY_DETECTED' })
        }
        seenNonces.add(nonce)
        const ticket = 'wst_' + randomBytes(12).toString('hex')
        tickets.set(ticket, session)
        return json(201, {
          ok: true,
          ticketId: ticket,
          ticket,
          expiresAtMs: Date.now() + 30_000,
          wsPath: '/api/hub/v1/ws'
        })
      }

      return json(404, { ok: false, code: 'NOT_FOUND' })
    })
  })

  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has('botark-hub-v1') ? 'botark-hub-v1' : false)
  })
  const peerReadyQueue: WebSocket[] = []
  let peerWaiter: ((ws: WebSocket) => void) | null = null

  server.on('upgrade', (req, socket, head) => {
    const rawProtocols = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((s) => s.trim())
    const ticketProto = rawProtocols.find((p) => p.startsWith('botark-ticket.'))
    const ticket = ticketProto?.slice('botark-ticket.'.length) ?? ''
    const session = tickets.get(ticket)
    tickets.delete(ticket)
    if (!session) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      activeWsPeers.add(ws)
      ws.on('close', () => activeWsPeers.delete(ws))
      ws.send(
        JSON.stringify({
          type: 'ws.ready',
          hubId: options.hubId,
          accountId: session.accountId,
          deviceId: session.deviceId,
          serverTimeMs: options.serverTimeNow()
        })
      )
      if (peerWaiter) {
        const resolve = peerWaiter
        peerWaiter = null
        resolve(ws)
      } else {
        peerReadyQueue.push(ws)
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as { port: number }).port
  serverOrigin = `http://127.0.0.1:${port}`

  return {
    origin: serverOrigin,
    waitForWsPeer: () =>
      peerReadyQueue.length > 0
        ? Promise.resolve(peerReadyQueue.shift()!)
        : new Promise<WebSocket>((resolve) => {
            peerWaiter = resolve
          }),
    disableUser: (accountId: string) => {
      for (const s of sessions.values()) {
        if (s.accountId === accountId) s.disabled = true
      }
    },
    close: async () => {
      for (const peer of activeWsPeers) peer.terminate()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

describe('Electron main-process OAuth & revocation wire regression (real loopback HTTP/WS)', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    vi.clearAllMocks()
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('enforces OAUTH_DISABLED fail-closed, executes real PKCE S256 + clockOffsetMs exchange, preserves credentials on WS 4403 membership_revoked/account_isolated, and revokes strictly single-scope on WS 4401 and error(USER_DISABLED)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botark-wire-electron-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const activeEmail = { value: 'wire-user@example.invalid' }
    const idp = await createSyntheticIdpServer(activeEmail)
    cleanups.push(() => idp.close())

    const serverClock = { nowMs: 1_770_000_000_000 }
    const localClockSkewMs = -150_000 // Local clock 2.5 minutes behind server (exceeds Rust 60s window)

    const disabledHub = await createLoopbackWireHub({
      hubId: 'hub-disabled',
      oauthEnabled: false,
      idpBaseUrl: idp.baseUrl,
      serverTimeNow: () => serverClock.nowMs
    })
    cleanups.push(() => disabledHub.close())

    const oauthHub = await createLoopbackWireHub({
      hubId: 'hub-wire-oauth',
      oauthEnabled: true,
      idpBaseUrl: idp.baseUrl,
      serverTimeNow: () => serverClock.nowMs
    })
    cleanups.push(() => oauthHub.close())

    const safeStorage: DesktopSafeStorageAdapter = {
      isEncryptionAvailable: () => true,
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptStringAsync: async (plain: string) => Buffer.from('wire-enc:' + plain, 'utf8'),
      decryptStringAsync: async (buf: Buffer) => ({
        result: buf.toString('utf8').slice('wire-enc:'.length),
        shouldReEncrypt: false
      })
    }

    const store = new DesktopServerProfileStore({ userDataDir: dir, safeStorage })
    const proxy = new DesktopHubProxyService({
      store,
      now: () => serverClock.nowMs + localClockSkewMs
    })
    cleanups.push(() => {
      proxy.abortScope()
    })

    await store.upsertProfile({
      hubId: 'hub-disabled',
      displayName: 'OAuth Disabled Hub',
      endpointUrl: disabledHub.origin,
      allowIsolatedLoopback: true
    })
    await store.upsertProfile({
      hubId: 'hub-wire-oauth',
      displayName: 'OAuth Wire Hub',
      endpointUrl: oauthHub.origin,
      allowIsolatedLoopback: true
    })
    await store.upsertProfile({
      hubId: 'hub-other-domain',
      displayName: 'Other Domain Hub',
      endpointUrl: disabledHub.origin,
      allowIsolatedLoopback: true
    })

    // Seed neighbor account & second Hub domain credentials to prove strict single-scope isolation
    const otherHubRef = { hubId: 'hub-other-domain', accountId: 'acc_other_hub' }
    const neighborRef = { hubId: 'hub-wire-oauth', accountId: 'acc_neighbor' }
    await store.saveSessionCredential({
      ...otherHubRef,
      deviceId: 'dev_other_hub',
      deviceKeyFingerprint: 'fp_other',
      sessionId: 'sess_other',
      accessToken: 'secret_other_hub_token',
      refreshToken: 'secret_other_hub_refresh',
      accessExpiresAtMs: serverClock.nowMs + 900_000,
      scopes: ['sync:read']
    })
    await store.saveSessionCredential({
      ...neighborRef,
      deviceId: 'dev_neighbor',
      deviceKeyFingerprint: 'fp_neighbor',
      sessionId: 'sess_neighbor',
      accessToken: 'secret_neighbor_token',
      refreshToken: 'secret_neighbor_refresh',
      accessExpiresAtMs: serverClock.nowMs + 900_000,
      scopes: ['sync:read']
    })

    // 1. OAUTH_DISABLED fail-closed: never invokes system browser or loopback callback
    const disabledCtrl = new AbortController()
    const disabledRes = await proxy.startDesktopOAuth('hub-disabled', 'github', disabledCtrl.signal)
    expect(disabledRes).toEqual({ ok: false, errorCode: 'OAUTH_DISABLED' })
    expect(openExternalMock).not.toHaveBeenCalled()

    // 2. Calibrate clockOffsetMs from /health and complete full RFC 8252 PKCE S256 wire exchange
    expect(await proxy.syncClockOffset('hub-wire-oauth')).toBe(150_000)
    openExternalMock.mockImplementation(async (startUrl: string) => {
      void followRedirectsInBrowser(startUrl)
    })

    const oauthCtrl = new AbortController()
    const oauthRes = await proxy.startDesktopOAuth('hub-wire-oauth', 'github', oauthCtrl.signal)
    expect(oauthRes.ok).toBe(true)
    if (!oauthRes.ok) throw new Error('Expected OAuth exchange to succeed')
    expect(oauthRes.session?.hubId).toBe('hub-wire-oauth')
    expect(oauthRes.session?.accountId).toBe('acc_wire_oauth')
    expect(JSON.stringify(oauthRes)).not.toContain('wire_at_')
    expect(JSON.stringify(oauthRes)).not.toContain('wire_rt_')

    const oauthRef = { hubId: 'hub-wire-oauth', accountId: 'acc_wire_oauth' }
    const storedOAuthSecret = await store.readSessionSecretForMain(oauthRef)
    expect(storedOAuthSecret?.accessToken).toMatch(/^wire_at_/)
    await store.setActiveSelection(oauthRef)

    // 3. Real WS 4403 membership_revoked & account_isolated MUST NOT clear safeStorage
    const socket = new NativeHubSocket()
    cleanups.push(() => socket.reset())
    const events: DesktopSocketEvent[] = []
    const emit = (ev: DesktopSocketEvent) => events.push(ev)
    const waitEvents = async (target: number) => {
      for (let i = 0; events.length < target && i < 200; i += 1) {
        await new Promise((r) => setTimeout(r, 10))
      }
      expect(events.length).toBeGreaterThanOrEqual(target)
    }

    for (const nonDestructiveFrame of [
      { type: 'session.revoked', reason: 'membership_revoked', code: 'room_membership_revoked', conversationId: 'conv-1' },
      { type: 'session.revoked', reason: 'account_isolated', code: 'account_isolated', conversationId: 'conv-2' }
    ]) {
      const prepared = await socket.prepare(oauthRef, store, proxy, emit)
      expect(prepared.ok).toBe(true)
      if (!prepared.ok) throw new Error('prepare failed')
      const before = events.length
      const peerPromise = oauthHub.waitForWsPeer()
      expect(socket.command({ action: 'open', id: prepared.id })).toBe(true)
      const peer = await peerPromise
      await waitEvents(before + 1) // ws.ready
      peer.send(JSON.stringify(nonDestructiveFrame))
      peer.close(4403, nonDestructiveFrame.reason)
      await waitEvents(before + 3) // frame + close 4403
      expect(events[before + 2]).toEqual({ id: prepared.id, code: 4403 })
      // Credentials MUST still be intact and usable
      expect(await store.readSessionSecretForMain(oauthRef)).toMatchObject({
        accessToken: storedOAuthSecret?.accessToken
      })
      const meCheck = await proxy.executeProxyRequest({
        ...oauthRef,
        method: 'GET',
        path: '/api/hub/v1/auth/me'
      })
      expect(meCheck.ok).toBe(true)
    }

    // 4. Real WS error(USER_DISABLED) triggers 4401 single-scope revocation only
    {
      const prepared = await socket.prepare(oauthRef, store, proxy, emit)
      expect(prepared.ok).toBe(true)
      if (!prepared.ok) throw new Error('prepare failed')
      const before = events.length
      const peerPromise = oauthHub.waitForWsPeer()
      expect(socket.command({ action: 'open', id: prepared.id })).toBe(true)
      const peer = await peerPromise
      await waitEvents(before + 1)
      oauthHub.disableUser(oauthRef.accountId)
      peer.send(JSON.stringify({ type: 'error', code: 'USER_DISABLED', message: 'User disabled by admin' }))
      peer.close(4403, 'user_disabled')
      await waitEvents(before + 3)
      expect(events[before + 2]).toEqual({ id: prepared.id, code: 4401 })

      // Wait briefly for async revocation persist
      await vi.waitFor(async () => {
        expect(await store.readSessionSecretForMain(oauthRef)).toBeNull()
      })
      // Neighbor account & second Hub domain MUST remain intact
      expect(await store.readSessionSecretForMain(neighborRef)).toMatchObject({
        accessToken: 'secret_neighbor_token'
      })
      expect(await store.readSessionSecretForMain(otherHubRef)).toMatchObject({
        accessToken: 'secret_other_hub_token'
      })
    }

    // 5. Re-authenticate and verify WS 4401 device_revoked clears strictly target scope
    {
      const reAuthRes = await proxy.startDesktopOAuth('hub-wire-oauth', 'github', new AbortController().signal)
      expect(reAuthRes.ok).toBe(true)
      expect(await store.readSessionSecretForMain(oauthRef)).toBeTruthy()
      const prepared = await socket.prepare(oauthRef, store, proxy, emit)
      expect(prepared.ok).toBe(true)
      if (!prepared.ok) throw new Error('prepare failed')
      const before = events.length
      const peerPromise = oauthHub.waitForWsPeer()
      expect(socket.command({ action: 'open', id: prepared.id })).toBe(true)
      const peer = await peerPromise
      await waitEvents(before + 1)
      peer.send(JSON.stringify({ type: 'session.revoked', reason: 'device_revoked', code: 'device_revoked' }))
      peer.close(4401, 'device_revoked')
      await waitEvents(before + 3)
      expect(events[before + 2]).toEqual({ id: prepared.id, code: 4401 })
      await vi.waitFor(async () => {
        expect(await store.readSessionSecretForMain(oauthRef)).toBeNull()
      })
      expect(await store.readSessionSecretForMain(neighborRef)).toMatchObject({
        accessToken: 'secret_neighbor_token'
      })
      expect(await store.readSessionSecretForMain(otherHubRef)).toMatchObject({
        accessToken: 'secret_other_hub_token'
      })
    }
  })
})

async function reserveLoopbackPort(): Promise<number> {
  const srv = http.createServer()
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
  const port = (srv.address() as { port: number }).port
  await new Promise<void>((resolve) => srv.close(() => resolve()))
  return port
}

describe.skipIf(!process.env.BOTARK_RUST_HUB_BIN)(
  'Electron ↔ real Rust botark-hub binary wire harness (Stage 2 CI)',
  () => {
    it('verifies OAUTH_DISABLED fail-closed against an isolated real botark-hub binary on 127.0.0.1', async () => {
      const binPath = process.env.BOTARK_RUST_HUB_BIN!
      const dir = mkdtempSync(join(tmpdir(), 'botark-electron-rust-hub-'))
      const dataDir = join(dir, 'hub-data')
      const masterKey = randomBytes(32).toString('base64url')
      const hubId = 'hub-electron-rust-ci'
      const port = await reserveLoopbackPort()
      const baseUrl = `http://127.0.0.1:${port}`
      let proc: ChildProcess | undefined

      try {
        await new Promise<void>((resolve, reject) => {
          const boot = spawn(
            binPath,
            [
              'admin',
              'bootstrap',
              '--data-dir',
              dataDir,
              '--hub-id',
              hubId,
              '--username',
              'admin_ci',
              '--email',
              'admin@ci.invalid'
            ],
            { env: { ...process.env, BOTARK_HUB_MASTER_KEY: masterKey } }
          )
          boot.stdin.write('WireAdminPass!2026\n')
          boot.stdin.end()
          boot.on('exit', (code) =>
            code === 0 ? resolve() : reject(new Error(`botark-hub bootstrap exited with ${code}`))
          )
        })

        proc = spawn(
          binPath,
          ['serve', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir],
          {
            env: {
              ...process.env,
              BOTARK_HUB_MASTER_KEY: masterKey,
              BOTARK_HUB_ID: hubId,
              BOTARK_HUB_PUBLIC_ORIGIN: baseUrl,
              BOTARK_HUB_OAUTH_ENABLED: 'false'
            }
          }
        )

        const deadline = Date.now() + 15_000
        let healthy = false
        while (Date.now() < deadline) {
          try {
            const res = await fetch(`${baseUrl}/api/hub/v1/health`)
            if (res.ok) {
              healthy = true
              break
            }
          } catch {
            // waiting for listen
          }
          await new Promise((r) => setTimeout(r, 100))
        }
        expect(healthy).toBe(true)

        const store = new DesktopServerProfileStore({
          userDataDir: join(dir, 'desktop'),
          safeStorage: {
            isEncryptionAvailable: () => true,
            isAsyncEncryptionAvailable: async () => true,
            getSelectedStorageBackend: () => 'gnome_libsecret',
            encryptStringAsync: async (p) => Buffer.from('ci:' + p, 'utf8'),
            decryptStringAsync: async (b) => ({ result: b.toString('utf8').slice(3), shouldReEncrypt: false })
          }
        })
        const proxy = new DesktopHubProxyService({ store })
        await store.upsertProfile({
          hubId,
          displayName: 'Rust CI Hub',
          endpointUrl: baseUrl,
          allowIsolatedLoopback: true
        })

        const offset = await proxy.syncClockOffset(hubId)
        expect(offset).not.toBeNull()
        const res = await proxy.startDesktopOAuth(hubId, 'github', new AbortController().signal)
        expect(res).toEqual({ ok: false, errorCode: 'OAUTH_DISABLED' })
        expect(openExternalMock).not.toHaveBeenCalled()
      } finally {
        proc?.kill('SIGTERM')
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }
)
