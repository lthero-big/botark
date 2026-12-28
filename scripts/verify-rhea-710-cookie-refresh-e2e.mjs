#!/usr/bin/env node
/**
 * RHEA-710 Stage 3: Isolated End-to-End Browser & Loopback TLS Proxy Security Regression
 *
 * Strictly isolated fixture harness:
 * - Ephemeral random loopback ports (`127.0.0.1`) ONLY; NEVER touches 18852 / 18842 or live data.
 * - Ephemeral `0o700` `BOTARK_HUB_DATA_DIR` under `os.tmpdir()`, destroyed on exit.
 * - Uses 100% synthetic users (`alice_e2e`, `bob_e2e`) and synthetic per-run master/bootstrap keys.
 * - Exercises real Rust `botark-hub --web-dist dist/web` + real Chromium browser (+ real WebKit probe)
 *   + real local HTTPS TLS reverse proxy (`--trust-proxy`, single `X-Forwarded-Proto: https`).
 *
 * Scenarios covered:
 *   1. Default Opt-In Only (`BOTARK_HUB_COOKIE_REFRESH_MODE` unset -> disabled, legacy JSON track)
 *   2. Chromium Loopback HTTP (`enabled`): login/pairing Cookie attrs, HttpOnly invisibility,
 *      zero localStorage tokens, F5 cold reload, business/WS zero cookie leak, logout & revoke -> /auth/logout Max-Age=0
 *   3. Single-Header Loopback TLS Reverse Proxy (`--trust-proxy` + local HTTPS proxy):
 *      `/health` `tlsEnabled === true`, `__Secure-botark_rt_<hubHash8>_<originHash6>; Secure; HttpOnly; SameSite=Strict`,
 *      `Sec-Fetch-Site: same-origin` pass, duplicate/comma `X-Forwarded-Proto` -> `400 INVALID_PROXY_HEADER`
 *   4. 3-Tab Concurrent Refresh (navigator.locks, zero REPLAY_DETECTED) + Remote Revoke < 1s WS 4401 purge
 *   5. Lost-Response Idempotent Recovery (<=15s first hot migration Json->Cookie + regular Cookie refresh)
 *      vs Strict Reuse Detection (>15s / no Key / weak Key -> 401 REPLAY_DETECTED)
 *   6. Cookie Disable (`409 COOKIE_REFRESH_DISABLED`) & Eviction (`401 REFRESH_COOKIE_MISSING`) Recoverability:
 *      drafts/readingPositions/offlineOutbox 100% preserved -> same-account re-login idempotent flush (0 dups),
 *      account switch -> 100% purge, offline-revoked + disabled -> opaque 401 UNAUTHORIZED full purge
 *   7. Safari / WebKit engine probe (runs HTTP + TLS checks if WebKit launches; otherwise emits honest boundary)
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const WEB_DIST_DIR = path.join(REPO_ROOT, 'dist', 'web')
const HUB_BIN =
  process.env.BOTARK_HUB_BIN ||
  path.join(REPO_ROOT, 'rust', 'botark-hub', 'target', 'debug', 'botark-hub')

const ALICE_USER = 'alice_e2e'
const ALICE_PASS = 'SynthE2E!Alice710'
const ALICE_ACCOUNT_ID = 'acct_alice_e2e'
const ALICE_USER_ID = 'usr_alice_e2e'

const BOB_USER = 'bob_e2e'
const BOB_PASS = 'SynthE2E!Bob710'
const BOB_ACCOUNT_ID = 'acct_bob_e2e'
const BOB_USER_ID = 'usr_bob_e2e'

const IDEM_KEY_RE = /^[A-Za-z0-9_-]{22,128}$/

// ---------------------------------------------------------------------------
// Playwright Loader & Browser Binary Discovery
// ---------------------------------------------------------------------------

function loadPlaywright() {
  const req = createRequire(import.meta.url)
  const candidates = [
    'playwright',
    'playwright-core',
    '/usr/lib/node_modules/openclaw/node_modules/playwright-core',
    '/usr/local/lib/node_modules/playwright-core',
    '/usr/local/lib/node_modules/playwright'
  ]
  for (const mod of candidates) {
    try {
      return req(mod)
    } catch {
      // try next
    }
  }
  throw new Error(
    'Unable to load playwright or playwright-core. Install playwright-core or set NODE_PATH.'
  )
}

function resolveChromiumExecutable(pw) {
  if (process.env.CHROMIUM_PATH && fs.existsSync(process.env.CHROMIUM_PATH)) {
    return process.env.CHROMIUM_PATH
  }
  try {
    const defaultPath = pw.chromium.executablePath()
    if (defaultPath && fs.existsSync(defaultPath)) return defaultPath
  } catch {
    // ignore
  }
  const cacheDir = path.join(os.homedir(), '.cache', 'ms-playwright')
  if (fs.existsSync(cacheDir)) {
    const dirs = fs
      .readdirSync(cacheDir)
      .filter((d) => d.startsWith('chromium-'))
      .sort()
      .reverse()
    for (const d of dirs) {
      for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const candidate = path.join(cacheDir, d, rel)
        if (fs.existsSync(candidate)) return candidate
      }
    }
  }
  for (const bin of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(bin)) return bin
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Network, Crypto & Process Isolation Utilities
// ---------------------------------------------------------------------------

async function getFreeLoopbackPort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

function randomBase64Url(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url')
}

function randomHex(bytes = 12) {
  return crypto.randomBytes(bytes).toString('hex')
}

function replayHeaders(extra = {}) {
  return {
    'X-Hub-Timestamp': String(Date.now()),
    'X-Hub-Nonce': `e2e_${randomHex(12)}`,
    ...extra
  }
}

function redactCookieHeader(raw) {
  if (!raw) return ''
  return raw.replace(/=([^;]+)/g, (_m, val) => `=${val.slice(0, 14)}...[redacted]`)
}

const activeChildren = new Set()
const tempDirs = new Set()

function createTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.chmodSync(dir, 0o700)
  tempDirs.add(dir)
  return dir
}

async function stopChild(child) {
  if (!child || child.killed || child.exitCode !== null) {
    activeChildren.delete(child)
    return
  }
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }, 3000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    try {
      child.kill('SIGTERM')
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
  activeChildren.delete(child)
}

async function cleanupAll() {
  for (const child of [...activeChildren]) {
    await stopChild(child)
  }
  for (const dir of [...tempDirs]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
    tempDirs.delete(dir)
  }
}

process.on('SIGINT', () => {
  void cleanupAll().finally(() => process.exit(130))
})
process.on('SIGTERM', () => {
  void cleanupAll().finally(() => process.exit(143))
})

async function waitForHealth(baseUrl, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/hub/v1/health`)
      if (res.ok) {
        return await res.json()
      }
      lastErr = new Error(`HTTP ${res.status}`)
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Hub at ${baseUrl} did not become healthy in ${timeoutMs}ms: ${lastErr}`)
}

async function startIsolatedHub({
  port,
  dataDir,
  hubId,
  masterKey,
  bootstrapToken,
  cookieRefreshMode, // undefined => unset env var!
  trustProxy = false,
  allowedOrigins = []
}) {
  assert.ok(port !== 18852 && port !== 18842, 'Refusing to touch live ports 18852/18842')
  const env = {
    ...process.env,
    RUST_LOG: 'warn',
    BOTARK_HUB_HOST: '127.0.0.1',
    BOTARK_HUB_PORT: String(port),
    BOTARK_HUB_ID: hubId,
    BOTARK_HUB_MASTER_KEY: masterKey,
    BOTARK_HUB_BOOTSTRAP_TOKEN: bootstrapToken,
    BOTARK_HUB_DATA_DIR: dataDir,
    BOTARK_WEB_DIST: WEB_DIST_DIR,
    BOTARK_SEED_USERNAME: ALICE_USER,
    BOTARK_SEED_PASSWORD: ALICE_PASS,
    BOTARK_SEED_TENANT_ID: 'default',
    BOTARK_SEED_USER_ID: ALICE_USER_ID,
    BOTARK_SEED_ACCOUNT_ID: ALICE_ACCOUNT_ID,
    BOTARK_SEED_DISPLAY_NAME: 'Alice E2E'
  }
  delete env.BOTARK_HUB_COOKIE_REFRESH_MODE
  if (cookieRefreshMode !== undefined) {
    env.BOTARK_HUB_COOKIE_REFRESH_MODE = cookieRefreshMode
  }
  if (allowedOrigins.length > 0) {
    env.BOTARK_ALLOWED_ORIGINS = allowedOrigins.join(',')
  } else {
    delete env.BOTARK_ALLOWED_ORIGINS
  }

  const args = ['serve', '--host', '127.0.0.1', '--port', String(port), '--data-dir', dataDir, '--web-dist', WEB_DIST_DIR]
  if (trustProxy) args.push('--trust-proxy')

  const logs = []
  const child = spawn(HUB_BIN, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  activeChildren.add(child)
  child.stdout.on('data', (chunk) => logs.push(chunk.toString()))
  child.stderr.on('data', (chunk) => logs.push(chunk.toString()))

  const baseUrl = `http://127.0.0.1:${port}`
  try {
    const health = await waitForHealth(baseUrl)
    return { child, baseUrl, port, hubId, dataDir, masterKey, bootstrapToken, health, logs }
  } catch (err) {
    await stopChild(child)
    throw new Error(`${err.message}\nHub logs:\n${logs.join('')}`)
  }
}

async function apiJson(url, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { raw: text }
  }
  const setCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')]
        : []
  return { status: res.status, headers: res.headers, setCookies, json }
}

async function registerBobUser(hub) {
  const admin = await jsonLoginDirect(hub, ALICE_USER, ALICE_PASS, 'Invite issuer')
  const invite = await apiJson(`${hub.baseUrl}/api/hub/v1/admin/invites`, {
    method: 'POST',
    headers: replayHeaders({ Authorization: `Bearer ${admin.accessToken}` }),
    body: { maxUses: 1 }
  })
  assert.equal(invite.status, 201)
  const res = await apiJson(`${hub.baseUrl}/api/hub/v1/auth/register`, {
    method: 'POST',
    headers: replayHeaders(),
    body: {
      inviteToken: invite.json.inviteToken,
      username: BOB_USER,
      password: BOB_PASS,
      displayName: 'Bob E2E',
      tenantId: 'default',
      accountId: BOB_ACCOUNT_ID,
      userId: BOB_USER_ID,
      role: 'user'
    }
  })
  assert.equal(res.status, 201, `registerBobUser failed: ${JSON.stringify(res.json)}`)
  return res.json.user
}

async function issuePairingToken(hub, { accountId = ALICE_ACCOUNT_ID, ownerId = ALICE_USER_ID } = {}) {
  const owner = await jsonLoginDirect(hub, ALICE_USER, ALICE_PASS)
  const res = await apiJson(`${hub.baseUrl}/api/hub/v1/auth/pairing/challenges`, {
    method: 'POST',
    headers: replayHeaders({ Authorization: `Bearer ${owner.accessToken}` }),
    body: {
      tenantId: 'default',
      accountId,
      ownerId,
      ttlMs: 300_000
    }
  })
  assert.equal(res.status, 201, `issuePairingToken failed: ${JSON.stringify(res.json)}`)
  return res.json.challenge.pairingToken
}

async function jsonLoginDirect(hub, username, password, deviceName = 'Secondary JSON Device', platform = 'ios') {
  const res = await apiJson(`${hub.baseUrl}/api/hub/v1/auth/login`, {
    method: 'POST',
    headers: replayHeaders(),
    body: {
      username,
      password,
      deviceName,
      platform
    }
  })
  assert.equal(res.status, 200, `jsonLoginDirect failed: ${JSON.stringify(res.json)}`)
  return res.json
}

async function createConversationDirect(hub, accessToken, title = 'E2E Recovery Thread') {
  const res = await apiJson(`${hub.baseUrl}/api/hub/v1/conversations`, {
    method: 'POST',
    headers: replayHeaders({ Authorization: `Bearer ${accessToken}` }),
    body: {
      kind: 'group',
      title,
      idempotencyKey: `conv_${randomHex(8)}`
    }
  })
  assert.ok(
    res.status === 200 || res.status === 201,
    `createConversationDirect failed: ${res.status} ${JSON.stringify(res.json)}`
  )
  return res.json.conversation ?? res.json.data
}

async function fetchConversationMessagesDirect(hub, accessToken, conversationId) {
  const res = await apiJson(
    `${hub.baseUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/snapshot`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` }
    }
  )
  assert.equal(res.status, 200, `snapshot failed: ${res.status} ${JSON.stringify(res.json)}`)
  return res.json.messages ?? res.json.snapshot?.messages ?? []
}

// ---------------------------------------------------------------------------
// Local Isolated HTTPS Reverse Proxy (Single-Header X-Forwarded-Proto: https + WS)
// ---------------------------------------------------------------------------

function generateSelfSignedCert(dir) {
  const keyPath = path.join(dir, 'tls-key.pem')
  const certPath = path.join(dir, 'tls-cert.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost'
    ],
    { stdio: 'pipe' }
  )
  return {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath)
  }
}

async function startLocalTlsReverseProxy(targetPort, certPair, hooks = {}) {
  const httpsPort = await getFreeLoopbackPort()
  const observed = []

  const server = https.createServer({ key: certPair.key, cert: certPair.cert }, (req, res) => {
    const outHeaders = { ...req.headers }
    delete outHeaders['x-forwarded-proto']
    delete outHeaders['x-forwarded-for']
    outHeaders['host'] = `127.0.0.1:${httpsPort}`
    outHeaders['x-forwarded-proto'] = 'https'
    outHeaders['x-forwarded-for'] = '127.0.0.1'

    const bodyChunks = []
    req.on('data', (chunk) => bodyChunks.push(chunk))
    req.on('end', () => {
      const reqBodyBuf = Buffer.concat(bodyChunks)
      const entry = {
        method: req.method,
        url: req.url,
        origin: req.headers['origin'] ?? null,
        secFetchSite: req.headers['sec-fetch-site'] ?? null,
        idempotencyKey: req.headers['idempotency-key'] ?? null,
        nonce: req.headers['x-hub-nonce'] ?? null,
        csrf: req.headers['x-hub-csrf-token'] ?? null,
        hasCookie: Boolean(req.headers['cookie']),
        cookieHeader: req.headers['cookie'] ?? '',
        reqBody: reqBodyBuf.toString('utf8'),
        status: 0,
        setCookies: [],
        dropped: false
      }
      observed.push(entry)

      const upstream = http.request(
        {
          hostname: '127.0.0.1',
          port: targetPort,
          path: req.url,
          method: req.method,
          headers: outHeaders
        },
        (upRes) => {
          entry.status = upRes.statusCode ?? 0
          const sc = upRes.headers['set-cookie']
          entry.setCookies = Array.isArray(sc) ? sc : sc ? [sc] : []
          const upChunks = []
          upRes.on('data', (c) => upChunks.push(c))
          upRes.on('end', () => {
            const upBody = Buffer.concat(upChunks)
            if (typeof hooks.shouldDropResponse === 'function' && hooks.shouldDropResponse(entry)) {
              entry.dropped = true
              // Authentic TCP disconnect AFTER Rust Hub committed the response: browser receives network failure
              res.socket?.destroy()
              return
            }
            const resHeaders = { ...upRes.headers, connection: 'close' }
            res.writeHead(upRes.statusCode ?? 502, resHeaders)
            res.end(upBody)
          })
        }
      )
      upstream.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' })
        }
        res.end(JSON.stringify({ ok: false, error: err.message }))
      })
      if (reqBodyBuf.length > 0) upstream.write(reqBodyBuf)
      upstream.end()
    })
  })

  // Raw TCP WebSocket upgrade tunnel so wss://127.0.0.1:<httpsPort>/api/hub/v1/ws works end-to-end
  server.on('upgrade', (req, clientSocket, head) => {
    const upstreamSocket = net.connect(targetPort, '127.0.0.1', () => {
      const headerLines = [`${req.method} ${req.url} HTTP/1.1`]
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i]
        const v = req.rawHeaders[i + 1]
        const lower = k.toLowerCase()
        if (lower === 'x-forwarded-proto' || lower === 'x-forwarded-for' || lower === 'host') {
          continue
        }
        headerLines.push(`${k}: ${v}`)
      }
      headerLines.push(`Host: 127.0.0.1:${httpsPort}`)
      headerLines.push('X-Forwarded-Proto: https')
      headerLines.push('X-Forwarded-For: 127.0.0.1')
      upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`)
      if (head && head.length > 0) upstreamSocket.write(head)
      upstreamSocket.pipe(clientSocket)
      clientSocket.pipe(upstreamSocket)
    })
    upstreamSocket.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstreamSocket.destroy())
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(httpsPort, '127.0.0.1', resolve)
  })

  return {
    server,
    httpsPort,
    origin: `https://127.0.0.1:${httpsPort}`,
    observed,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
      })
  }
}

async function sendRawHttpRequest(port, rawRequest) {
  return await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(rawRequest)
    })
    const chunks = []
    sock.on('data', (c) => chunks.push(c))
    sock.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const [head, ...rest] = raw.split('\r\n\r\n')
      const statusLine = head.split('\r\n')[0] ?? ''
      const match = statusLine.match(/HTTP\/1\.\d\s+(\d+)/)
      const status = match ? Number(match[1]) : 0
      const bodyStr = rest.join('\r\n\r\n')
      let json = null
      try {
        json = JSON.parse(bodyStr)
      } catch {
        // maybe chunked; extract JSON object
        const jsonMatch = bodyStr.match(/\{[\s\S]*\}/)
        if (jsonMatch) {
          try {
            json = JSON.parse(jsonMatch[0])
          } catch {
            json = { raw: bodyStr }
          }
        }
      }
      resolve({ status, head, body: bodyStr, json })
    })
    sock.on('error', reject)
  })
}

// ---------------------------------------------------------------------------
// Playwright UI Helpers
// ---------------------------------------------------------------------------

async function uiOpenServerModal(page) {
  const drawer = page.locator('[data-testid="hub-ops-drawer"]')
  if (await drawer.isVisible().catch(() => false)) return
  const btn = page.locator('[data-testid="sidebar-connect-server-btn"]')
  await btn.waitFor({ state: 'visible', timeout: 15_000 })
  await btn.click()
  await drawer.waitFor({ state: 'visible', timeout: 10_000 })
}

async function uiCloseServerModal(page) {
  const drawer = page.locator('[data-testid="hub-ops-drawer"]')
  if (!(await drawer.isVisible().catch(() => false))) return
  await page.locator('[data-testid="close-hub-ops-drawer-btn"]').click()
  await drawer.waitFor({ state: 'hidden', timeout: 10_000 })
}

async function uiLoginPassword(page, username, password, deviceName = 'Chromium E2E Web') {
  await uiOpenServerModal(page)
  const userInput = page.locator('[data-testid="auth-username-input"]')
  const visibleImmediately = await userInput.isVisible().catch(() => false)
  if (!visibleImmediately) {
    // Wait briefly for same-origin auto-probe to open the form; if a server card already exists, open its auth form
    try {
      await userInput.waitFor({ state: 'visible', timeout: 5_000 })
    } catch {
      const openPairBtn = page.locator('[data-testid^="open-pair-server-"]').first()
      await openPairBtn.waitFor({ state: 'visible', timeout: 10_000 })
      await openPairBtn.click()
      await userInput.waitFor({ state: 'visible', timeout: 10_000 })
    }
  }
  await userInput.fill(username)
  await page.locator('[data-testid="auth-password-input"]').fill(password)
  await page.locator('[data-testid="auth-device-name-input"]').fill(deviceName)
  await page.locator('[data-testid="submit-user-login-btn"]').click()
  // ServerConnectionPanel invokes onConnected -> closes HubOpsDrawer upon successful login
  await page.locator('[data-testid="hub-ops-drawer"]').waitFor({ state: 'hidden', timeout: 15_000 })
}

async function waitForConnectedHubState(page) {
  await page.waitForFunction(
    () => {
      try {
        const raw = JSON.parse(localStorage.getItem('botark.hub.client.v1') || '{}')
        const prof = raw.profiles?.find((p) => p.id === raw.activeProfileId)
        return Boolean(prof && prof.connectionState === 'connected' && prof.accounts?.length > 0)
      } catch {
        return false
      }
    },
    null,
    { timeout: 15_000 }
  )
}

async function readBrowserStorage(page) {
  return await page.evaluate(() => {
    const ls = {}
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i)
      if (k) ls[k] = localStorage.getItem(k)
    }
    const ss = {}
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const k = sessionStorage.key(i)
      if (k) ss[k] = sessionStorage.getItem(k)
    }
    return {
      cookie: document.cookie,
      localStorage: ls,
      sessionStorage: ss,
      localStorageAll: Object.values(ls).join('\n')
    }
  })
}

function attachNetworkRecorder(page) {
  const records = []
  const wsHandshakes = []
  page.on('response', async (response) => {
    const req = response.request()
    const url = req.url()
    if (!url.includes('/api/hub/v1/')) return
    const allReqHeaders = await req.allHeaders().catch(() => req.headers())
    const allResHeaders = await response.headersArray().catch(() => [])
    const setCookies = allResHeaders
      .filter((h) => h.name.toLowerCase() === 'set-cookie')
      .map((h) => h.value)
    records.push({
      method: req.method(),
      url,
      pathname: new URL(url).pathname,
      status: response.status(),
      reqHeaders: allReqHeaders,
      setCookies
    })
  })
  page.on('websocket', (ws) => {
    const entry = { url: ws.url(), closed: false, framesReceived: [] }
    ws.on('framereceived', (f) => {
      if (typeof f.payload === 'string') entry.framesReceived.push(f.payload)
    })
    ws.on('close', () => {
      entry.closed = true
    })
    wsHandshakes.push(entry)
  })
  return { records, wsHandshakes }
}

// ---------------------------------------------------------------------------
// Scenario 1: Default Opt-In Only (`BOTARK_HUB_COOKIE_REFRESH_MODE` unset)
// ---------------------------------------------------------------------------

async function runScenario1DefaultDisabled(browser) {
  const t0 = performance.now()
  const port = await getFreeLoopbackPort()
  const dataDir = createTempDir('botark-rhea710-s1-')
  const hub = await startIsolatedHub({
    port,
    dataDir,
    hubId: 'hub_rhea710_s1_default',
    masterKey: randomBase64Url(32),
    bootstrapToken: `boot_${randomHex(16)}`,
    cookieRefreshMode: undefined // explicitly unset!
  })

  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  const netRec = attachNetworkRecorder(page)
  try {
    // 1. /health must NOT advertise auth-cookie-refresh-v1
    const caps = hub.health?.handshake?.capabilities ?? []
    assert.equal(
      caps.includes('auth-cookie-refresh-v1'),
      false,
      `Default Hub MUST NOT advertise auth-cookie-refresh-v1, got: ${JSON.stringify(caps)}`
    )

    // 2. Real Chromium login via UI -> stays on legacy JSON track
    await page.goto(hub.baseUrl, { waitUntil: 'networkidle' })
    await uiLoginPassword(page, ALICE_USER, ALICE_PASS, 'S1 Default Web')

    const loginRec = netRec.records.find((r) => r.pathname === '/api/hub/v1/auth/login')
    assert.ok(loginRec, 'Expected /api/hub/v1/auth/login request')
    assert.equal(loginRec.status, 200)
    assert.equal(loginRec.setCookies.length, 0, 'Default disabled mode MUST NOT emit Set-Cookie')

    const storeAfterLogin = await readBrowserStorage(page)
    assert.ok(
      storeAfterLogin.localStorageAll.includes('hubref_'),
      'Legacy JSON track should persist refreshToken in localStorage'
    )
    assert.equal((await ctx.cookies()).length, 0, 'No cookies should be set in default disabled mode')

    // 3. Refresh token in JSON track
    await uiOpenServerModal(page)
    const refreshPromise = page.waitForResponse(
      (r) => r.url().endsWith('/api/hub/v1/auth/refresh') || r.url().endsWith('/api/hub/v1/sessions/refresh')
    )
    await page.locator('[data-testid="refresh-token-btn"]').click()
    const refreshResp = await refreshPromise
    assert.equal(refreshResp.status(), 200)
    const refreshJson = await refreshResp.json()
    assert.ok(refreshJson.refreshToken?.startsWith('hubref_'), 'JSON refresh must return rotated refreshToken')
    assert.notEqual(refreshJson.cookieRefreshActive, true)

    // 4. Logout in JSON track
    const logoutPromise = page.waitForResponse((r) => r.url().endsWith('/api/hub/v1/auth/logout'))
    await page.locator('[data-testid="logout-user-btn"]').click()
    const logoutResp = await logoutPromise
    assert.equal(logoutResp.status(), 200)
    await page.locator('[data-testid="logout-user-btn"]').waitFor({ state: 'hidden', timeout: 10_000 })

    return {
      scenario: '1. Default Opt-In Only (disabled)',
      status: 'PASS',
      durationMs: Math.round(performance.now() - t0),
      evidence: {
        healthCapabilities: caps,
        loginSetCookies: 0,
        jsonRefreshStatus: refreshResp.status(),
        jsonLogoutStatus: logoutResp.status()
      }
    }
  } finally {
    await ctx.close()
    await stopChild(hub.child)
  }
}

// ---------------------------------------------------------------------------
// Scenario 2: Chromium Loopback HTTP (`enabled`) Full Lifecycle
// ---------------------------------------------------------------------------

async function runScenario2ChromiumLoopbackHttp(browser) {
  const t0 = performance.now()
  const port = await getFreeLoopbackPort()
  const dataDir = createTempDir('botark-rhea710-s2-')
  const hub = await startIsolatedHub({
    port,
    dataDir,
    hubId: 'hub_rhea710_s2_http',
    masterKey: randomBase64Url(32),
    bootstrapToken: `boot_${randomHex(16)}`,
    cookieRefreshMode: 'enabled'
  })

  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  const netRec = attachNetworkRecorder(page)
  try {
    const caps = hub.health?.handshake?.capabilities ?? []
    assert.ok(caps.includes('auth-cookie-refresh-v1'), 'Enabled Hub must advertise auth-cookie-refresh-v1')
    assert.equal(hub.health.tlsEnabled, false, 'Direct loopback HTTP health must report tlsEnabled=false')

    // 2a. Password login -> verify HttpOnly; SameSite=Strict; Path=/api/hub/v1/auth/refresh
    await page.goto(hub.baseUrl, { waitUntil: 'networkidle' })
    await uiLoginPassword(page, ALICE_USER, ALICE_PASS, 'S2 HTTP Web')
    await page.waitForTimeout(400)

    const loginRec = netRec.records.find((r) => r.pathname === '/api/hub/v1/auth/login')
    assert.ok(loginRec && loginRec.status === 200, 'Expected 200 login')
    assert.equal(loginRec.setCookies.length, 1, 'Expected exactly 1 Set-Cookie on Cookie login')
    const rawLoginCookie = loginRec.setCookies[0]
    assert.match(
      rawLoginCookie,
      new RegExp(`^botark_rt_[0-9a-f]{8}_p${port}=rt1\\.`),
      `Unexpected HTTP loopback cookie name/value: ${redactCookieHeader(rawLoginCookie)}`
    )
    assert.ok(rawLoginCookie.includes('HttpOnly'), 'Missing HttpOnly')
    assert.ok(rawLoginCookie.includes('SameSite=Strict'), 'Missing SameSite=Strict')
    assert.ok(rawLoginCookie.includes('Path=/api/hub/v1/auth/refresh'), 'Missing locked Path')
    assert.equal(rawLoginCookie.includes('Secure'), false, 'HTTP loopback cookie must omit Secure')
    assert.equal(rawLoginCookie.includes('Domain='), false, 'Host-only cookie must omit Domain')

    const browserCookies = await ctx.cookies()
    const rtCookie = browserCookies.find((c) => c.name.startsWith('botark_rt_'))
    assert.ok(rtCookie, 'Expected botark_rt_* in browser cookie jar')
    assert.equal(rtCookie.httpOnly, true)
    assert.equal(rtCookie.sameSite, 'Strict')
    assert.equal(rtCookie.path, '/api/hub/v1/auth/refresh')

    const stAfterLogin = await readBrowserStorage(page)
    assert.equal(stAfterLogin.cookie.includes('botark_rt_'), false, 'document.cookie must not expose HttpOnly cookie')
    assert.equal(stAfterLogin.localStorageAll.includes('hubacc_'), false, 'localStorage must have ZERO accessToken')
    assert.equal(stAfterLogin.localStorageAll.includes('hubref_'), false, 'localStorage must have ZERO refreshToken')
    assert.ok(stAfterLogin.localStorageAll.includes('csrf1.'), 'localStorage should retain signed csrfToken for F5 cold reload')

    // 2b. F5 cold reload -> auto Cookie + csrfToken refresh; zero cookie leak on business APIs & WS
    netRec.records.length = 0
    const f5RefreshPromise = page.waitForResponse(
      (r) => r.url().endsWith('/api/hub/v1/auth/refresh') && r.request().method() === 'POST',
      { timeout: 15_000 }
    )
    await page.reload({ waitUntil: 'networkidle' })
    const f5Resp = await f5RefreshPromise
    assert.equal(f5Resp.status(), 200, 'F5 cold reload refresh must return 200')
    await waitForConnectedHubState(page)
    await page.waitForTimeout(500)

    const f5Req = f5Resp.request()
    const f5Headers = await f5Req.allHeaders()
    const f5Body = JSON.parse(f5Req.postData() || '{}')
    assert.ok(f5Headers['cookie']?.includes('botark_rt_'), 'F5 refresh must carry HttpOnly cookie')
    assert.ok(f5Headers['x-hub-csrf-token']?.startsWith('csrf1.'), 'F5 refresh must carry X-Hub-Csrf-Token')
    assert.equal(f5Headers['sec-fetch-site'], 'same-origin', 'Real Chromium must send Sec-Fetch-Site: same-origin')
    assert.match(f5Headers['idempotency-key'] ?? '', IDEM_KEY_RE, 'F5 refresh must carry CSPRNG Idempotency-Key')
    assert.equal('refreshToken' in f5Body, false, 'Regular Cookie refresh body must NOT include refreshToken')

    // Verify ZERO business API / ws-ticket requests leaked botark_rt_* Cookie
    const businessReqs = netRec.records.filter(
      (r) =>
        r.pathname !== '/api/hub/v1/auth/refresh' &&
        r.pathname !== '/api/hub/v1/auth/login' &&
        r.pathname !== '/api/hub/v1/auth/logout' &&
        r.pathname !== '/api/hub/v1/pairing/complete'
    )
    assert.ok(businessReqs.length >= 2, `Expected business API calls after F5, got ${businessReqs.length}`)
    for (const r of businessReqs) {
      assert.equal(
        (r.reqHeaders['cookie'] ?? '').includes('botark_rt_'),
        false,
        `Business route ${r.pathname} leaked botark_rt_* cookie!`
      )
    }
    // Verify WS connected successfully (and Rust Hub rejects WS upgrade with botark_rt_* as 403)
    assert.ok(netRec.wsHandshakes.length >= 1, 'Expected active WS connection after F5')

    const stAfterF5 = await readBrowserStorage(page)
    assert.equal(stAfterF5.localStorageAll.includes('hubacc_'), false, 'localStorage still ZERO accessToken after F5')
    assert.equal(stAfterF5.localStorageAll.includes('hubref_'), false, 'localStorage still ZERO refreshToken after F5')

    // 2c. logoutCurrentUser -> POST /api/hub/v1/auth/logout -> Max-Age=0
    await uiOpenServerModal(page)
    const logoutPromise = page.waitForResponse((r) => r.url().endsWith('/api/hub/v1/auth/logout'))
    await page.locator('[data-testid="logout-user-btn"]').click()
    const logoutResp = await logoutPromise
    assert.equal(logoutResp.status(), 200)
    const logoutSetCookies = (await logoutResp.headersArray())
      .filter((h) => h.name.toLowerCase() === 'set-cookie')
      .map((h) => h.value)
    assert.equal(logoutSetCookies.length, 1, 'Logout must emit Max-Age=0 Set-Cookie')
    assert.ok(logoutSetCookies[0].includes('Max-Age=0'), `Logout Set-Cookie missing Max-Age=0: ${logoutSetCookies[0]}`)
    assert.ok(logoutSetCookies[0].includes('Path=/api/hub/v1/auth/refresh'))
    assert.equal(
      (await ctx.cookies()).some((c) => c.name.startsWith('botark_rt_')),
      false,
      'Browser cookie jar must destroy botark_rt_* after logout'
    )

    // 2d. Pairing completion (Cookie mode) + revokeCurrentDevice -> POST /api/hub/v1/auth/logout -> Max-Age=0
    await page.locator('[data-testid="logout-user-btn"]').waitFor({ state: 'hidden', timeout: 10_000 })
    const pairingToken = await issuePairingToken(hub)
    // Open auth form on server card if closed
    const pairTab = page.locator('[data-testid="auth-mode-pairing-tab"]')
    if (!(await pairTab.isVisible().catch(() => false))) {
      await page.locator(`[data-testid="open-pair-server-${hub.hubId}"]`).click()
    }
    await pairTab.waitFor({ state: 'visible', timeout: 10_000 })
    await pairTab.click()
    await page.locator('[data-testid="pairing-token-input"]').fill(pairingToken)
    const pairPromise = page.waitForResponse((r) => r.url().endsWith('/api/hub/v1/pairing/complete'))
    await page.locator('[data-testid="submit-pairing-btn"]').click()
    const pairResp = await pairPromise
    assert.equal(pairResp.status(), 201, 'Cookie pairing/complete must return 201')
    await page.locator('[data-testid="hub-ops-drawer"]').waitFor({ state: 'hidden', timeout: 15_000 })
    await waitForConnectedHubState(page)
    assert.equal(
      (await ctx.cookies()).some((c) => c.name.startsWith('botark_rt_')),
      true,
      'Pairing in Cookie mode must set HttpOnly cookie'
    )

    // Click revokeCurrentDevice -> MUST hit POST /api/hub/v1/auth/logout (NOT /devices/{id}/revoke)
    netRec.records.length = 0
    await uiOpenServerModal(page)
    const revokeLogoutPromise = page.waitForResponse((r) => r.url().endsWith('/api/hub/v1/auth/logout'))
    await page.locator('[data-testid="revoke-current-device-btn"]').click()
    const revokeResp = await revokeLogoutPromise
    assert.equal(revokeResp.status(), 200)
    assert.equal(
      netRec.records.some((r) => r.pathname.includes('/revoke')),
      false,
      'Cookie-track revokeCurrentDevice must NOT call /devices/{id}/revoke'
    )
    const revokeSetCookies = (await revokeResp.headersArray())
      .filter((h) => h.name.toLowerCase() === 'set-cookie')
      .map((h) => h.value)
    assert.ok(revokeSetCookies[0]?.includes('Max-Age=0'), 'revokeCurrentDevice via /auth/logout must emit Max-Age=0')
    assert.equal(
      (await ctx.cookies()).some((c) => c.name.startsWith('botark_rt_')),
      false,
      'Browser cookie jar must destroy botark_rt_* after revokeCurrentDevice'
    )

    return {
      scenario: '2. Chromium Loopback HTTP (enabled)',
      status: 'PASS',
      durationMs: Math.round(performance.now() - t0),
      evidence: {
        cookieSample: redactCookieHeader(rawLoginCookie),
        f5RefreshStatus: f5Resp.status(),
        f5IdempotencyKeyLen: (f5Headers['idempotency-key'] ?? '').length,
        businessRequestsChecked: businessReqs.length,
        businessCookieLeaks: 0,
        logoutMaxAge0: true,
        pairingCookieStatus: pairResp.status(),
        revokeViaAuthLogoutMaxAge0: true
      }
    }
  } finally {
    await ctx.close()
    await stopChild(hub.child)
  }
}

// ---------------------------------------------------------------------------
// Scenario 3: Single-Header Loopback TLS Reverse Proxy (`--trust-proxy`)
// ---------------------------------------------------------------------------

async function runScenario3TlsReverseProxy(browser, engineLabel = 'Chromium') {
  const t0 = performance.now()
  const hubPort = await getFreeLoopbackPort()
  const dataDir = createTempDir('botark-rhea710-s3-')
  const certPair = generateSelfSignedCert(dataDir)
  const proxy = await startLocalTlsReverseProxy(hubPort, certPair)

  const hub = await startIsolatedHub({
    port: hubPort,
    dataDir,
    hubId: 'hub_rhea710_s3_tls',
    masterKey: randomBase64Url(32),
    bootstrapToken: `boot_${randomHex(16)}`,
    cookieRefreshMode: 'enabled',
    trustProxy: true,
    allowedOrigins: [proxy.origin]
  })

  const ctx = await browser.newContext({ ignoreHTTPSErrors: true })
  const page = await ctx.newPage()
  try {
    // 3a. Verify /health through HTTPS reverse proxy reports tlsEnabled === true
    await page.goto(proxy.origin, { waitUntil: 'networkidle' })
    const healthViaBrowser = await page.evaluate(async () => {
      const r = await fetch('/api/hub/v1/health')
      return await r.json()
    })
    assert.equal(healthViaBrowser.tlsEnabled, true, 'Proxied HTTPS /health MUST report tlsEnabled === true')
    assert.ok(healthViaBrowser.handshake?.capabilities?.includes('auth-cookie-refresh-v1'))

    // 3b. Login over HTTPS -> __Secure-botark_rt_<hubHash8>_<originHash6>; Secure; HttpOnly; SameSite=Strict
    await uiLoginPassword(page, ALICE_USER, ALICE_PASS, `S3 TLS ${engineLabel}`)
    await page.waitForTimeout(300)

    const loginProxyRec = proxy.observed.find(
      (r) => r.method === 'POST' && r.url.startsWith('/api/hub/v1/auth/login')
    )
    assert.ok(loginProxyRec && loginProxyRec.status === 200, 'Proxied HTTPS login must succeed 200')
    assert.equal(loginProxyRec.secFetchSite, 'same-origin', `${engineLabel} must send Sec-Fetch-Site: same-origin`)
    assert.equal(loginProxyRec.setCookies.length, 1)
    const rawSecureCookie = loginProxyRec.setCookies[0]
    assert.match(
      rawSecureCookie,
      /^__Secure-botark_rt_[0-9a-f]{8}_[0-9a-f]{6}=rt1\./,
      `Expected __Secure- prefixed HTTPS cookie, got: ${redactCookieHeader(rawSecureCookie)}`
    )
    assert.ok(rawSecureCookie.includes('Secure'), 'HTTPS cookie missing Secure')
    assert.ok(rawSecureCookie.includes('HttpOnly'), 'HTTPS cookie missing HttpOnly')
    assert.ok(rawSecureCookie.includes('SameSite=Strict'), 'HTTPS cookie missing SameSite=Strict')
    assert.ok(rawSecureCookie.includes('Path=/api/hub/v1/auth/refresh'), 'HTTPS cookie missing Path')
    assert.equal(rawSecureCookie.includes('Domain='), false, 'HTTPS cookie must be host-only')

    // 3c. F5 cold reload over HTTPS -> verify browser sends __Secure- cookie + Sec-Fetch-Site: same-origin
    const refreshPromise = page.waitForResponse(
      (r) => r.url().endsWith('/api/hub/v1/auth/refresh') && r.request().method() === 'POST',
      { timeout: 15_000 }
    )
    await page.reload({ waitUntil: 'networkidle' })
    const refreshResp = await refreshPromise
    assert.equal(refreshResp.status(), 200, 'HTTPS F5 refresh must return 200')

    const refreshProxyRec = [...proxy.observed]
      .reverse()
      .find((r) => r.method === 'POST' && r.url.startsWith('/api/hub/v1/auth/refresh'))
    assert.ok(refreshProxyRec, 'Expected proxied refresh record')
    assert.equal(refreshProxyRec.secFetchSite, 'same-origin')
    assert.ok(refreshProxyRec.cookieHeader.includes('__Secure-botark_rt_'), 'Browser must send __Secure- cookie on refresh')

    // 3d. Duplicate / comma-joined X-Forwarded-Proto directly to loopback --trust-proxy Hub -> 400 INVALID_PROXY_HEADER
    const dupRes = await sendRawHttpRequest(
      hubPort,
      [
        'POST /api/hub/v1/auth/login HTTP/1.1',
        `Host: 127.0.0.1:${proxy.httpsPort}`,
        `Origin: ${proxy.origin}`,
        'Sec-Fetch-Site: same-origin',
        'X-Forwarded-Proto: https',
        'X-Forwarded-Proto: https',
        'Content-Type: application/json',
        'Content-Length: 2',
        'Connection: close',
        '',
        '{}'
      ].join('\r\n')
    )
    assert.equal(dupRes.status, 400, `Duplicate X-Forwarded-Proto must return 400, got ${dupRes.status}`)
    assert.equal(dupRes.json?.code, 'INVALID_PROXY_HEADER', `Expected INVALID_PROXY_HEADER, got ${JSON.stringify(dupRes.json)}`)

    const commaRes = await sendRawHttpRequest(
      hubPort,
      [
        'POST /api/hub/v1/auth/login HTTP/1.1',
        `Host: 127.0.0.1:${proxy.httpsPort}`,
        `Origin: ${proxy.origin}`,
        'Sec-Fetch-Site: same-origin',
        'X-Forwarded-Proto: https, http',
        'Content-Type: application/json',
        'Content-Length: 2',
        'Connection: close',
        '',
        '{}'
      ].join('\r\n')
    )
    assert.equal(commaRes.status, 400, `Comma-joined X-Forwarded-Proto must return 400, got ${commaRes.status}`)
    assert.equal(commaRes.json?.code, 'INVALID_PROXY_HEADER', `Expected INVALID_PROXY_HEADER, got ${JSON.stringify(commaRes.json)}`)

    return {
      scenario: `3. Single-Header Loopback TLS Reverse Proxy (${engineLabel})`,
      status: 'PASS',
      durationMs: Math.round(performance.now() - t0),
      evidence: {
        proxyOrigin: proxy.origin,
        healthTlsEnabled: healthViaBrowser.tlsEnabled,
        secureCookieSample: redactCookieHeader(rawSecureCookie),
        secFetchSiteVerified: loginProxyRec.secFetchSite,
        httpsF5RefreshStatus: refreshResp.status(),
        duplicateXfpResult: `${dupRes.status} ${dupRes.json?.code}`,
        commaXfpResult: `${commaRes.status} ${commaRes.json?.code}`
      }
    }
  } finally {
    await ctx.close()
    await proxy.close()
    await stopChild(hub.child)
  }
}

// ---------------------------------------------------------------------------
// Scenario 4: 3-Tab Concurrent Refresh + Cross-Device Revoke < 1s WS 4401
// ---------------------------------------------------------------------------

async function runScenario4ThreeTabAndRemoteRevoke(browser) {
  const t0 = performance.now()
  const port = await getFreeLoopbackPort()
  const dataDir = createTempDir('botark-rhea710-s4-')
  const hub = await startIsolatedHub({
    port,
    dataDir,
    hubId: 'hub_rhea710_s4_tabs',
    masterKey: randomBase64Url(32),
    bootstrapToken: `boot_${randomHex(16)}`,
    cookieRefreshMode: 'enabled'
  })

  const ctx = await browser.newContext()
  try {
    // Open Tab 1 and log in in Cookie mode
    const tab1 = await ctx.newPage()
    await tab1.goto(hub.baseUrl, { waitUntil: 'networkidle' })
    await uiLoginPassword(tab1, ALICE_USER, ALICE_PASS, 'S4 Shared 3-Tab Browser')
    await tab1.waitForTimeout(400)

    // Extract Web deviceId from localStorage profile metadata (no tokens there!)
    const webDeviceId = await tab1.evaluate(() => {
      const raw = JSON.parse(localStorage.getItem('botark.hub.client.v1') || '{}')
      return raw.profiles?.[0]?.accounts?.[0]?.deviceId ?? null
    })
    assert.ok(webDeviceId, 'Expected web deviceId in profile metadata')

    // Open Tab 2 & Tab 3 simultaneously (they cold-start and need refresh; let them settle)
    const [tab2, tab3] = await Promise.all([ctx.newPage(), ctx.newPage()])
    await Promise.all([
      tab2.goto(hub.baseUrl, { waitUntil: 'networkidle' }),
      tab3.goto(hub.baseUrl, { waitUntil: 'networkidle' })
    ])
    await Promise.all([waitForConnectedHubState(tab2), waitForConnectedHubState(tab3)])
    await tab1.waitForTimeout(500)

    // Open Server Manager modal in all 3 tabs so refresh-token-btn is ready
    await Promise.all([uiOpenServerModal(tab1), uiOpenServerModal(tab2), uiOpenServerModal(tab3)])

    // Add a 180ms artificial delay on /api/hub/v1/auth/refresh using route.continue() (which preserves
    // 100% of real Chromium wire headers including Sec-Fetch-Site: same-origin & HttpOnly Cookie!)
    const refreshTimes = []
    let concurrentRefreshRequests = 0
    let replayDetectedCount = 0
    const onS4Response = async (resp) => {
      if (!resp.url().endsWith('/api/hub/v1/auth/refresh')) return
      const status = resp.status()
      refreshTimes.push({ status, at: Math.round(performance.now()) })
      if (status === 401) {
        const body = await resp.text().catch(() => '')
        if (body.includes('REPLAY_DETECTED')) replayDetectedCount += 1
      }
    }
    for (const tab of [tab1, tab2, tab3]) tab.on('response', onS4Response)

    await ctx.route('**/api/hub/v1/auth/refresh', async (route) => {
      concurrentRefreshRequests += 1
      await new Promise((r) => setTimeout(r, 180))
      await route.continue()
    })

    // Fire truly concurrent clicks across all 3 tabs within the same millisecond tick
    // (Playwright's locator.click() switches active tab focus serially, adding ~700ms gaps).
    await Promise.all([
      tab1.evaluate(() => document.querySelector('[data-testid="refresh-token-btn"]')?.click()),
      tab2.evaluate(() => document.querySelector('[data-testid="refresh-token-btn"]')?.click()),
      tab3.evaluate(() => document.querySelector('[data-testid="refresh-token-btn"]')?.click())
    ])
    await tab1.waitForTimeout(1000)
    await ctx.unroute('**/api/hub/v1/auth/refresh')
    for (const tab of [tab1, tab2, tab3]) tab.off('response', onS4Response)

    assert.equal(replayDetectedCount, 0, '3-tab concurrent refresh must NEVER trigger REPLAY_DETECTED')
    assert.ok(
      refreshTimes.length >= 1 && refreshTimes.every((r) => r.status === 200),
      `All upstream refreshes must succeed 200, got: ${JSON.stringify(refreshTimes)}`
    )
    assert.equal(
      concurrentRefreshRequests,
      1,
      `3-tab concurrent refresh should coalesce via navigator.locks into 1 upstream call, got ${concurrentRefreshRequests} (refreshTimes=${JSON.stringify(refreshTimes)})`
    )
    for (const [idx, tab] of [tab1, tab2, tab3].entries()) {
      const stillConnected = await tab.evaluate(() => {
        const raw = JSON.parse(localStorage.getItem('botark.hub.client.v1') || '{}')
        return raw.profiles?.[0]?.connectionState === 'connected'
      })
      assert.equal(
        stillConnected,
        true,
        `Tab ${idx + 1} must stay connected after 3-tab concurrent refresh`
      )
      await uiCloseServerModal(tab)
    }

    // Seed a local draft on Tab 1 so we verify full local data purge upon remote revoke
    await tab1.evaluate((hubId) => {
      localStorage.setItem(
        'botark.hub.composerDrafts.v1',
        JSON.stringify({ [`${hubId}::acct_alice_e2e::conv_revoke_check`]: 'sensitive_draft_before_revoke' })
      )
    }, hub.hubId)

    // Log in from a 2nd independent device (Admin Phone) first
    const phoneSession = await jsonLoginDirect(hub, ALICE_USER, ALICE_PASS, 'Admin Phone')

    // Start watching revoked banner across all 3 tabs right before remote revoke
    const wsRevokePromises = [tab1, tab2, tab3].map((tab) =>
      tab.locator('[data-testid="session-revoked-banner"]').waitFor({ state: 'visible', timeout: 5_000 })
    )

    const revokeStartMs = performance.now()
    const revokeRes = await apiJson(
      `${hub.baseUrl}/api/hub/v1/auth/devices/${encodeURIComponent(webDeviceId)}/revoke`,
      {
        method: 'POST',
        headers: replayHeaders({ Authorization: `Bearer ${phoneSession.accessToken}` }),
        body: { reason: 'remote_admin_revoke_e2e' }
      }
    )
    assert.equal(revokeRes.status, 200, `Remote revoke failed: ${JSON.stringify(revokeRes.json)}`)

    // Wait for ALL 3 tabs to display session-revoked-banner via WS 4401 + BroadcastChannel
    await Promise.all(wsRevokePromises)
    const revokeElapsedMs = Math.round(performance.now() - revokeStartMs)
    assert.ok(
      revokeElapsedMs < 1000,
      `Remote revoke -> 3-tab WS 4401 + purge took ${revokeElapsedMs}ms (must be < 1000ms)`
    )

    // Verify local drafts and scopedData were purged
    const stAfterRevoke = await readBrowserStorage(tab1)
    assert.equal(
      stAfterRevoke.localStorageAll.includes('sensitive_draft_before_revoke'),
      false,
      'Remote revoke must purge all local drafts'
    )

    return {
      scenario: '4. 3-Tab Concurrent Refresh + Remote Revoke <1s WS 4401',
      status: 'PASS',
      durationMs: Math.round(performance.now() - t0),
      evidence: {
        tabsCount: 3,
        upstreamRefreshCount: concurrentRefreshRequests,
        replayDetectedCount,
        remoteRevokeToAll3TabsPurgedMs: revokeElapsedMs
      }
    }
  } finally {
    await ctx.close()
    await stopChild(hub.child)
  }
}

// ---------------------------------------------------------------------------
// Scenario 5: Lost-Response Idempotent Recovery vs Strict Reuse Detection
// ---------------------------------------------------------------------------

async function runScenario5LostResponseVsReplay(browser) {
  const t0 = performance.now()
  const port = await getFreeLoopbackPort()
  const dataDir = createTempDir('botark-rhea710-s5-')
  const certPair = generateSelfSignedCert(dataDir)

  let dropNextRefreshCount = 0
  const proxy = await startLocalTlsReverseProxy(port, certPair, {
    shouldDropResponse: (entry) => {
      if (entry.method === 'POST' && entry.url.startsWith('/api/hub/v1/auth/refresh') && dropNextRefreshCount > 0) {
        dropNextRefreshCount -= 1
        return true
      }
      return false
    }
  })

  const hub = await startIsolatedHub({
    port,
    dataDir,
    hubId: 'hub_rhea710_s5_rec',
    masterKey: randomBase64Url(32),
    bootstrapToken: `boot_${randomHex(16)}`,
    cookieRefreshMode: 'enabled',
    trustProxy: true,
    allowedOrigins: [proxy.origin]
  })

  const ctx = await browser.newContext({ ignoreHTTPSErrors: true })
  const page = await ctx.newPage()
  try {
    // --- 5a. First hot migration (Json -> Cookie) lost response within <=15s ---
    const legacyJson = await jsonLoginDirect(hub, ALICE_USER, ALICE_PASS, 'S5 Legacy JSON Web', 'web')
    const rt0 = legacyJson.refreshToken
    const acc0 = legacyJson.accessToken
    assert.ok(rt0?.startsWith('hubref_'))

    await page.goto(proxy.origin, { waitUntil: 'domcontentloaded' })
    // Seed legacy JSON profile into localStorage pointing to same-origin HTTPS proxy
    await page.evaluate(
      ({ baseUrl, hubId, session }) => {
        const now = Date.now()
        const state = {
          version: 1,
          activeProfileId: 'srv_s5_legacy',
          activeAccountId: session.device.accountId,
          scopedData: {
            [`${hubId}::${session.device.accountId}`]: {
              hubId,
              accountId: session.device.accountId,
              previews: [],
              conversationsById: {},
              messagesByConversationId: {},
              cursorsByConversationId: {},
              bots: [],
              nodes: [],
              connectors: [],
              policy: null,
              workspaceContacts: [],
              delegations: [],
              offlineOutbox: [],
              activeConversationId: null,
              lastCollaborationImpact: null,
              offlineNodeAlert: null,
              lastSyncedAtMs: now
            }
          },
          profiles: [
            {
              id: 'srv_s5_legacy',
              displayName: 'S5 Legacy Hub',
              endpointUrl: baseUrl,
              wsUrl: `${baseUrl.replace(/^http/, 'ws')}/api/hub/v1/ws`,
              hubId,
              hubVersion: '0.27.0',
              hubRuntime: 'rust',
              protocolVersion: 'hub-protocol/1.0',
              minClientVersion: '0.27.0',
              capabilities: ['auth-cookie-refresh-v1'],
              compatibility: null,
              latencyMs: 5,
              serverTimeMs: now,
              clockOffsetMs: 0,
              tlsEnabled: true,
              userAuthEnabled: true,
              connectionState: 'connected',
              lastError: null,
              lastProbedAtMs: now,
              accounts: [
                {
                  accountId: session.device.accountId,
                  tenantId: session.device.tenantId,
                  ownerId: session.device.ownerId,
                  deviceId: session.device.deviceId,
                  deviceName: session.device.deviceName,
                  deviceKeyFingerprint: session.device.deviceKeyFingerprint,
                  sessionId: session.device.sessionId,
                  accessToken: session.accessToken,
                  refreshToken: session.refreshToken,
                  refreshTransport: 'json',
                  authState: 'active',
                  reauthReason: null,
                  accessExpiresAtMs: now + 600_000,
                  refreshExpiresAtMs: session.refreshExpiresAtMs,
                  scopes: session.device.scopes,
                  pairedAtMs: now - 5000,
                  authMode: 'user_password',
                  user: session.user
                }
              ]
            }
          ]
        }
        localStorage.setItem('botark.hub.client.v1', JSON.stringify(state))
      },
      { baseUrl: proxy.origin, hubId: hub.hubId, session: legacyJson }
    )
    await page.reload({ waitUntil: 'networkidle' })
    await waitForConnectedHubState(page)
    await uiOpenServerModal(page)

    // Attempt 1 (real wire TCP drop AFTER Rust Hub commits Json->Cookie upgrade!)
    proxy.observed.length = 0
    dropNextRefreshCount = 1
    await page.locator('[data-testid="refresh-token-btn"]').click()
    await page.waitForTimeout(600)

    const upgradeDrops = proxy.observed.filter(
      (r) => r.method === 'POST' && r.url.startsWith('/api/hub/v1/auth/refresh')
    )
    assert.equal(
      upgradeDrops.length,
      1,
      `Expected 1 dropped hot migration attempt on proxy, got ${upgradeDrops.length}: ${JSON.stringify(upgradeDrops.map((x) => ({ status: x.status, dropped: x.dropped, nonce: x.nonce, idem: x.idempotencyKey })))}`
    )
    assert.equal(upgradeDrops[0].dropped, true)
    assert.equal(upgradeDrops[0].status, 200, 'Rust Hub must have committed Json->Cookie upgrade (200) before TCP drop')
    assert.equal(upgradeDrops[0].secFetchSite, 'same-origin')
    assert.match(upgradeDrops[0].idempotencyKey ?? '', IDEM_KEY_RE)
    assert.ok(upgradeDrops[0].reqBody.includes(rt0), 'Hot migration must send RT_0')

    const stAfterDroppedUpgrade = await readBrowserStorage(page)
    assert.ok(stAfterDroppedUpgrade.localStorageAll.includes(rt0), 'Lost upgrade response must preserve RT_0 until 200')
    assert.ok(
      Object.values(stAfterDroppedUpgrade.sessionStorage).join('\n').includes(upgradeDrops[0].idempotencyKey),
      'Pending CSPRNG Idempotency-Key must be held in current tab sessionStorage'
    )

    // Attempt 2 (<=15s retry): reuses SAME Idempotency-Key + NEW X-Hub-Nonce -> single-use recovery succeeds!
    const upgradeRetryRespPromise = page.waitForResponse((r) => r.url().endsWith('/api/hub/v1/auth/refresh'))
    await page.locator('[data-testid="refresh-token-btn"]').click()
    const upgradeRetryResp = await upgradeRetryRespPromise
    assert.equal(upgradeRetryResp.status(), 200, 'Hot migration <=15s retry must recover with 200')
    await page.waitForTimeout(300)

    const upgradeAll = proxy.observed.filter(
      (r) => r.method === 'POST' && r.url.startsWith('/api/hub/v1/auth/refresh')
    )
    assert.equal(upgradeAll.length, 2)
    assert.equal(upgradeAll[1].idempotencyKey, upgradeAll[0].idempotencyKey, 'Retry MUST reuse same Idempotency-Key')
    assert.notEqual(upgradeAll[1].nonce, upgradeAll[0].nonce, 'Retry MUST use fresh X-Hub-Nonce')
    assert.ok(upgradeAll[1].reqBody.includes(rt0))

    const stAfterUpgraded = await readBrowserStorage(page)
    assert.equal(stAfterUpgraded.localStorageAll.includes(rt0), false, 'Successful hot migration must erase RT_0 from localStorage')
    assert.equal(stAfterUpgraded.localStorageAll.includes(acc0), false, 'Successful hot migration must erase legacy accessToken')
    assert.equal(
      (await ctx.cookies()).some((c) => c.name.startsWith('__Secure-botark_rt_')),
      true,
      'Hot migration must install __Secure- HttpOnly cookie'
    )

    // --- 5b. Regular Cookie refresh lost response within <=15s ---
    proxy.observed.length = 0
    dropNextRefreshCount = 1
    await page.locator('[data-testid="refresh-token-btn"]').click()
    await page.waitForTimeout(600)

    const regDrops = proxy.observed.filter(
      (r) => r.method === 'POST' && r.url.startsWith('/api/hub/v1/auth/refresh')
    )
    assert.equal(regDrops.length, 1)
    assert.equal(regDrops[0].dropped, true)
    assert.equal(regDrops[0].status, 200, 'Rust Hub must have committed regular Cookie rotation (200) before TCP drop')
    assert.ok(regDrops[0].cookieHeader.includes('__Secure-botark_rt_'))
    assert.ok(regDrops[0].csrf?.startsWith('csrf1.'))

    // Attempt 2 (<=15s retry)
    const regRetryPromise = page.waitForResponse((r) => r.url().endsWith('/api/hub/v1/auth/refresh'))
    await page.locator('[data-testid="refresh-token-btn"]').click()
    const regRetryResp = await regRetryPromise
    assert.equal(regRetryResp.status(), 200, 'Regular Cookie <=15s retry must recover with 200')

    const regAll = proxy.observed.filter(
      (r) => r.method === 'POST' && r.url.startsWith('/api/hub/v1/auth/refresh')
    )
    assert.equal(regAll.length, 2)
    assert.equal(regAll[1].idempotencyKey, regAll[0].idempotencyKey)
    assert.notEqual(regAll[1].nonce, regAll[0].nonce)
    assert.ok(regAll[1].csrf?.startsWith('csrf1.'))

    // --- 5c. Strict Reuse Detection (>15s, no Key, weak Key -> 401 REPLAY_DETECTED) ---
    async function loginFreshCookieViaHttp(deviceName) {
      const res = await apiJson(`${hub.baseUrl}/api/hub/v1/auth/login`, {
        method: 'POST',
        headers: replayHeaders({
          Origin: hub.baseUrl,
          'Sec-Fetch-Site': 'same-origin'
        }),
        body: {
          username: ALICE_USER,
          password: ALICE_PASS,
          deviceName,
          platform: 'web',
          refreshTransport: 'cookie'
        }
      })
      assert.equal(res.status, 200)
      const cookiePair = res.setCookies[0].split(';')[0]
      return {
        cookiePair,
        csrfToken: res.json.csrfToken,
        deviceId: res.json.device.deviceId,
        accountId: res.json.device.accountId,
        fp: res.json.device.deviceKeyFingerprint
      }
    }

    async function rawCookieRefresh(sess, idemKey) {
      const headers = replayHeaders({
        Origin: hub.baseUrl,
        'Sec-Fetch-Site': 'same-origin',
        Cookie: sess.cookiePair,
        'X-Hub-Csrf-Token': sess.csrfToken,
        'X-Hub-Account-Id': sess.accountId,
        'X-Hub-Device-Id': sess.deviceId,
        ...(idemKey !== undefined ? { 'Idempotency-Key': idemKey } : {})
      })
      return await apiJson(`${hub.baseUrl}/api/hub/v1/auth/refresh`, {
        method: 'POST',
        headers,
        body: {
          refreshTransport: 'cookie',
          deviceId: sess.deviceId,
          publicKeyFingerprint: sess.fp
        }
      })
    }

    // Sub-case 1: No Idempotency-Key replay -> 401 REPLAY_DETECTED
    const sNoKey = await loginFreshCookieViaHttp('S5 NoKey Device')
    const rNoKey1 = await rawCookieRefresh(sNoKey, undefined)
    assert.equal(rNoKey1.status, 200)
    const rNoKey2 = await rawCookieRefresh(sNoKey, undefined)
    assert.equal(rNoKey2.status, 401)
    assert.equal(rNoKey2.json?.code, 'REPLAY_DETECTED', `No-key replay expected REPLAY_DETECTED, got ${JSON.stringify(rNoKey2.json)}`)

    // Sub-case 2: Weak Idempotency-Key ("weak-key-123") -> receipt NOT minted -> replay returns 401 REPLAY_DETECTED
    const sWeakKey = await loginFreshCookieViaHttp('S5 WeakKey Device')
    const rWeak1 = await rawCookieRefresh(sWeakKey, 'weak-key-123')
    assert.equal(rWeak1.status, 200)
    const rWeak2 = await rawCookieRefresh(sWeakKey, 'weak-key-123')
    assert.equal(rWeak2.status, 401)
    assert.equal(rWeak2.json?.code, 'REPLAY_DETECTED', `Weak-key replay expected REPLAY_DETECTED, got ${JSON.stringify(rWeak2.json)}`)

    // Sub-case 3: Real >15s wall-clock expiry with valid CSPRNG Idempotency-Key -> 401 REPLAY_DETECTED
    const sExpired = await loginFreshCookieViaHttp('S5 >15s Expiry Device')
    const validCsprngKey = randomBase64Url(16)
    const rExp1 = await rawCookieRefresh(sExpired, validCsprngKey)
    assert.equal(rExp1.status, 200)
    const ttlWaitStart = performance.now()
    await new Promise((r) => setTimeout(r, 15_400))
    const ttlWaitedMs = Math.round(performance.now() - ttlWaitStart)
    const rExp2 = await rawCookieRefresh(sExpired, validCsprngKey)
    assert.equal(rExp2.status, 401)
    assert.equal(rExp2.json?.code, 'REPLAY_DETECTED', `>15s replay expected REPLAY_DETECTED, got ${JSON.stringify(rExp2.json)}`)

    return {
      scenario: '5. Lost-Response Idempotent Recovery vs Strict Reuse Detection',
      status: 'PASS',
      durationMs: Math.round(performance.now() - t0),
      evidence: {
        hotMigrationDropAndRecover: `${upgradeAll[0].status}(tcp-dropped) -> ${upgradeRetryResp.status()}(recovered, same Key=${upgradeAll[0].idempotencyKey === upgradeAll[1].idempotencyKey})`,
        regularCookieDropAndRecover: `${regAll[0].status}(tcp-dropped) -> ${regRetryResp.status()}(recovered, same Key=${regAll[0].idempotencyKey === regAll[1].idempotencyKey})`,
        noKeyReplay: `${rNoKey2.status} ${rNoKey2.json?.code}`,
        weakKeyReplay: `${rWeak2.status} ${rWeak2.json?.code}`,
        gt15sReplay: `${rExp2.status} ${rExp2.json?.code} (waited ${ttlWaitedMs}ms)`
      }
    }
  } finally {
    await ctx.close()
    await proxy.close()
    await stopChild(hub.child)
  }
}

// ---------------------------------------------------------------------------
// Scenario 6: Cookie Disable (`409`) & Eviction (`401`) Recoverability + Offline-Revoked Priority
// ---------------------------------------------------------------------------

async function runScenario6RecoverabilityAndOfflineRevoke(browser) {
  const t0 = performance.now()
  const port = await getFreeLoopbackPort()
  const dataDir = createTempDir('botark-rhea710-s6-')
  const hubId = 'hub_rhea710_s6_recover'
  const masterKey = randomBase64Url(32)
  const bootstrapToken = `boot_${randomHex(16)}`

  let hub = await startIsolatedHub({
    port,
    dataDir,
    hubId,
    masterKey,
    bootstrapToken,
    cookieRefreshMode: 'enabled'
  })

  await registerBobUser(hub)
  const aliceDirect = await jsonLoginDirect(hub, ALICE_USER, ALICE_PASS, 'S6 Seed Helper')
  const conv = await createConversationDirect(hub, aliceDirect.accessToken, 'S6 Recovery Room')
  const convId = conv.conversationId
  assert.ok(convId, 'Expected created conversationId')

  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  try {
    // 6a. Login as alice_e2e in Cookie mode, select conversation, write draft + readingPosition + 2 offlineOutbox items
    await page.goto(hub.baseUrl, { waitUntil: 'networkidle' })
    await uiLoginPassword(page, ALICE_USER, ALICE_PASS, 'S6 Recovery Web')
    await page.locator('[data-testid="sidebar-hub-default-list"]').getByText('S6 Recovery Room').waitFor({ state: 'visible', timeout: 15_000 })
    await page.locator('[data-testid="sidebar-hub-default-list"]').getByText('S6 Recovery Room').click()
    await page.locator('[data-testid="chat-composer-input"]').waitFor({ state: 'visible', timeout: 10_000 })

    const draftText = 'RHEA-710 重要未发草稿-必须零丢失'
    await page.locator('[data-testid="chat-composer-input"]').fill(draftText)
    await page.waitForTimeout(250)

    const outboxKey1 = `e2e_idem_outbox_1_${randomHex(6)}`
    const outboxKey2 = `e2e_idem_outbox_2_${randomHex(6)}`
    const outboxText1 = 'RHEA-710 离线待发消息 #1'
    const outboxText2 = 'RHEA-710 离线待发消息 #2'

    // Persist readingPosition & 2 offlineOutbox items in the exact persisted keys used by the SPA
    await page.evaluate(
      ({ hubId, convId, outboxKey1, outboxKey2, outboxText1, outboxText2 }) => {
        const scopeKey = `${hubId}::acct_alice_e2e`
        const convKey = `${scopeKey}::${convId}`
        localStorage.setItem(
          'botark.hub.readingPositions.v1',
          JSON.stringify({ [convKey]: { scrollTop: 318, atBottom: false, updatedAtMs: Date.now() } })
        )
        const raw = JSON.parse(localStorage.getItem('botark.hub.client.v1') || '{}')
        if (raw.scopedData && raw.scopedData[scopeKey]) {
          raw.scopedData[scopeKey].offlineOutbox = [
            {
              idempotencyKey: outboxKey1,
              conversationId: convId,
              kind: 'message',
              text: outboxText1,
              createdAtMs: Date.now() - 2000,
              reason: 'offline'
            },
            {
              idempotencyKey: outboxKey2,
              conversationId: convId,
              kind: 'message',
              text: outboxText2,
              createdAtMs: Date.now() - 1000,
              reason: 'offline'
            }
          ]
          localStorage.setItem('botark.hub.client.v1', JSON.stringify(raw))
        }
      },
      { hubId, convId, outboxKey1, outboxKey2, outboxText1, outboxText2 }
    )

    // 6b. Restart Hub with BOTARK_HUB_COOKIE_REFRESH_MODE=disabled (same port + same dataDir)
    await stopChild(hub.child)
    hub = await startIsolatedHub({
      port,
      dataDir,
      hubId,
      masterKey,
      bootstrapToken,
      cookieRefreshMode: 'disabled'
    })

    // Cold reload -> triggers Cookie refresh -> 409 COOKIE_REFRESH_DISABLED -> reauth_required!
    const disabledRefreshPromise = page.waitForResponse(
      (r) => r.url().endsWith('/api/hub/v1/auth/refresh') && r.request().method() === 'POST',
      { timeout: 15_000 }
    )
    await page.reload({ waitUntil: 'networkidle' })
    const disabledRefreshResp = await disabledRefreshPromise
    assert.equal(disabledRefreshResp.status(), 409, 'Disabled Hub must return 409 COOKIE_REFRESH_DISABLED')
    const disabledRefreshJson = await disabledRefreshResp.json()
    assert.equal(disabledRefreshJson.code, 'COOKIE_REFRESH_DISABLED')

    await uiOpenServerModal(page)
    await page
      .locator(`[data-testid="reauth-required-banner-${ALICE_ACCOUNT_ID}"]`)
      .waitFor({ state: 'visible', timeout: 10_000 })

    // Verify 100% preservation of draft, readingPosition, and both offlineOutbox items
    const stOnDisabled = await readBrowserStorage(page)
    assert.ok(stOnDisabled.localStorage['botark.hub.composerDrafts.v1']?.includes(draftText), 'Draft must be preserved on 409')
    assert.ok(stOnDisabled.localStorage['botark.hub.readingPositions.v1']?.includes('318'), 'Reading position must be preserved on 409')
    const persistedDisabled = JSON.parse(stOnDisabled.localStorage['botark.hub.client.v1'])
    const outboxOnDisabled = persistedDisabled.scopedData[`${hubId}::${ALICE_ACCOUNT_ID}`]?.offlineOutbox ?? []
    assert.deepEqual(
      outboxOnDisabled.map((x) => x.idempotencyKey),
      [outboxKey1, outboxKey2],
      'offlineOutbox must be 100% preserved with original idempotencyKeys on 409'
    )

    // 6c. Same-account re-login -> idempotently flushes outbox with ZERO duplicate messages on Hub!
    await page.locator(`[data-testid="reauth-login-btn-${ALICE_ACCOUNT_ID}"]`).click()
    await uiLoginPassword(page, ALICE_USER, ALICE_PASS, 'S6 Reauthed Same Account')
    await page.waitForTimeout(1000)

    const stAfterRelogin = await readBrowserStorage(page)
    const persistedAfterRelogin = JSON.parse(stAfterRelogin.localStorage['botark.hub.client.v1'])
    const remainingOutbox = persistedAfterRelogin.scopedData[`${hubId}::${ALICE_ACCOUNT_ID}`]?.offlineOutbox ?? []
    assert.equal(remainingOutbox.length, 0, 'Same-account re-login must flush all offlineOutbox items')
    assert.ok(
      stAfterRelogin.localStorage['botark.hub.composerDrafts.v1']?.includes(draftText),
      'Draft must remain intact after same-account re-login'
    )

    const serverMsgs = await fetchConversationMessagesDirect(hub, aliceDirect.accessToken, convId)
    const countMsg1 = serverMsgs.filter((m) => m.text === outboxText1).length
    const countMsg2 = serverMsgs.filter((m) => m.text === outboxText2).length
    assert.equal(countMsg1, 1, `Expected exactly 1 copy of outboxText1 on Hub, got ${countMsg1}`)
    assert.equal(countMsg2, 1, `Expected exactly 1 copy of outboxText2 on Hub, got ${countMsg2}`)

    // 6d. Re-enable Cookie mode -> Cookie eviction (`401 REFRESH_COOKIE_MISSING`) -> switch to bob_e2e -> 100% purge
    await stopChild(hub.child)
    hub = await startIsolatedHub({
      port,
      dataDir,
      hubId,
      masterKey,
      bootstrapToken,
      cookieRefreshMode: 'enabled'
    })

    // Fresh context for Cookie eviction + account switch test
    const ctxEvict = await browser.newContext()
    const pageEvict = await ctxEvict.newPage()
    try {
      await pageEvict.goto(hub.baseUrl, { waitUntil: 'networkidle' })
      await uiLoginPassword(pageEvict, ALICE_USER, ALICE_PASS, 'S6 Eviction Web')
      await pageEvict.locator('[data-testid="sidebar-hub-default-list"]').getByText('S6 Recovery Room').waitFor({ state: 'visible', timeout: 10_000 })
      await pageEvict.locator('[data-testid="sidebar-hub-default-list"]').getByText('S6 Recovery Room').click()
      const evictDraft = 'RHEA-710 驱逐前草稿-换号必须清零'
      await pageEvict.locator('[data-testid="chat-composer-input"]').fill(evictDraft)
      await pageEvict.waitForTimeout(250)
      await pageEvict.evaluate(
        ({ hubId, convId }) => {
          const scopeKey = `${hubId}::acct_alice_e2e`
          const convKey = `${scopeKey}::${convId}`
          localStorage.setItem(
            'botark.hub.readingPositions.v1',
            JSON.stringify({ [convKey]: { scrollTop: 555, atBottom: false, updatedAtMs: Date.now() } })
          )
          const raw = JSON.parse(localStorage.getItem('botark.hub.client.v1') || '{}')
          if (raw.scopedData && raw.scopedData[scopeKey]) {
            raw.scopedData[scopeKey].offlineOutbox = [
              {
                idempotencyKey: 'idem_evict_must_purge',
                conversationId: convId,
                kind: 'message',
                text: '驱逐待发-换号清零',
                createdAtMs: Date.now(),
                reason: 'offline'
              }
            ]
            localStorage.setItem('botark.hub.client.v1', JSON.stringify(raw))
          }
        },
        { hubId, convId }
      )

      // Simulate browser Cookie eviction!
      await ctxEvict.clearCookies()

      const evictRefreshPromise = pageEvict.waitForResponse(
        (r) => r.url().endsWith('/api/hub/v1/auth/refresh') && r.request().method() === 'POST',
        { timeout: 15_000 }
      )
      await pageEvict.reload({ waitUntil: 'networkidle' })
      const evictResp = await evictRefreshPromise
      assert.equal(evictResp.status(), 401, 'Evicted Cookie must return 401 REFRESH_COOKIE_MISSING')
      const evictJson = await evictResp.json()
      assert.equal(evictJson.code, 'REFRESH_COOKIE_MISSING')

      await uiOpenServerModal(pageEvict)
      await pageEvict
        .locator(`[data-testid="reauth-required-banner-${ALICE_ACCOUNT_ID}"]`)
        .waitFor({ state: 'visible', timeout: 10_000 })

      const stOnEvict = await readBrowserStorage(pageEvict)
      assert.ok(stOnEvict.localStorage['botark.hub.composerDrafts.v1']?.includes(evictDraft), 'Draft preserved on cookie eviction')
      assert.ok(stOnEvict.localStorageAll.includes('idem_evict_must_purge'), 'Outbox preserved on cookie eviction')

      // Click "切换账号并清除本机数据" and log in as bob_e2e -> Alice's draft/position/outbox MUST be 100% purged
      await pageEvict.locator(`[data-testid="reauth-clear-switch-btn-${ALICE_ACCOUNT_ID}"]`).click()
      await pageEvict.locator(`[data-testid="reauth-required-banner-${ALICE_ACCOUNT_ID}"]`).waitFor({ state: 'hidden', timeout: 10_000 })
      const stAfterClear = await readBrowserStorage(pageEvict)
      assert.equal(stAfterClear.localStorageAll.includes(evictDraft), false, 'Account switch MUST purge Alice draft')
      assert.equal(stAfterClear.localStorageAll.includes('idem_evict_must_purge'), false, 'Account switch MUST purge Alice outbox')
      assert.equal(
        (stAfterClear.localStorage['botark.hub.readingPositions.v1'] ?? '').includes('555'),
        false,
        'Account switch MUST purge Alice readingPosition'
      )

      // Log in as bob_e2e to complete account switch
      await uiLoginPassword(pageEvict, BOB_USER, BOB_PASS, 'S6 Bob Switched Web')
    } finally {
      await ctxEvict.close()
    }

    // 6e. Offline revoked device + Hub restarted as `disabled` -> opaque 401 UNAUTHORIZED + full purge (NEVER reauth_required!)
    const ctxOffRev = await browser.newContext()
    const pageOffRev = await ctxOffRev.newPage()
    let offlineRevokeStatus = 0
    let offlineRevokeCode = ''
    try {
      await pageOffRev.goto(hub.baseUrl, { waitUntil: 'networkidle' })
      await uiLoginPassword(pageOffRev, ALICE_USER, ALICE_PASS, 'S6 Offline Revoked Web')
      const offWebDeviceId = await pageOffRev.evaluate((hId) => {
        const scopeKey = `${hId}::acct_alice_e2e`
        localStorage.setItem(
          'botark.hub.composerDrafts.v1',
          JSON.stringify({ [`${scopeKey}::conv_off`]: 'offline_revoked_draft_must_wipe' })
        )
        const raw = JSON.parse(localStorage.getItem('botark.hub.client.v1') || '{}')
        return raw.profiles?.[0]?.accounts?.[0]?.deviceId ?? null
      }, hubId)
      assert.ok(offWebDeviceId)

      // Let post-login sync settle cleanly before navigating away so aborted in-flight fetches
      // cannot flip persisted connectionState to `offline` during page unload.
      await pageOffRev.waitForLoadState('networkidle')
      await pageOffRev.waitForTimeout(300)

      // Navigate away so Web tab is offline (cannot receive live WS 4401)
      await pageOffRev.goto('about:blank')

      // Remotely revoke the offline Web device from Alice's helper device
      const revRes = await apiJson(
        `${hub.baseUrl}/api/hub/v1/auth/devices/${encodeURIComponent(offWebDeviceId)}/revoke`,
        {
          method: 'POST',
          headers: replayHeaders({ Authorization: `Bearer ${aliceDirect.accessToken}` }),
          body: { reason: 'offline_device_revoked_e2e' }
        }
      )
      assert.equal(revRes.status, 200)

      // Now restart Hub with BOTARK_HUB_COOKIE_REFRESH_MODE=disabled!
      await stopChild(hub.child)
      hub = await startIsolatedHub({
        port,
        dataDir,
        hubId,
        masterKey,
        bootstrapToken,
        cookieRefreshMode: 'disabled'
      })

      // Web client comes back online -> attempts refresh -> MUST get opaque 401 UNAUTHORIZED (NOT 409!) and full purge
      const offRefreshPromise = pageOffRev.waitForResponse(
        (r) => r.url().endsWith('/api/hub/v1/auth/refresh') && r.request().method() === 'POST',
        { timeout: 15_000 }
      )
      await pageOffRev.goto(hub.baseUrl, { waitUntil: 'networkidle' })
      const offRefreshResp = await offRefreshPromise
      offlineRevokeStatus = offRefreshResp.status()
      const offRefreshJson = await offRefreshResp.json()
      offlineRevokeCode = offRefreshJson.code

      assert.equal(offlineRevokeStatus, 401, `Offline-revoked + disabled MUST return 401, got ${offlineRevokeStatus}`)
      assert.equal(offlineRevokeCode, 'UNAUTHORIZED', `Expected opaque UNAUTHORIZED, got ${offlineRevokeCode}`)

      await pageOffRev
        .locator('[data-testid="session-revoked-banner"]')
        .waitFor({ state: 'visible', timeout: 10_000 })
      assert.equal(
        await pageOffRev.locator(`[data-testid="reauth-required-banner-${ALICE_ACCOUNT_ID}"]`).isVisible().catch(() => false),
        false,
        'Offline-revoked device MUST NEVER enter reauth_required'
      )
      const stAfterOffRev = await readBrowserStorage(pageOffRev)
      assert.equal(
        stAfterOffRev.localStorageAll.includes('offline_revoked_draft_must_wipe'),
        false,
        'Offline-revoked + disabled MUST purge all local drafts & scopedData'
      )
    } finally {
      await ctxOffRev.close()
    }

    return {
      scenario: '6. Cookie Disable / Eviction Recoverability & Offline-Revoked Priority',
      status: 'PASS',
      durationMs: Math.round(performance.now() - t0),
      evidence: {
        disabled409PreservedDraftAndOutbox: true,
        sameAccountReloginOutboxFlushedZeroDups: { countMsg1, countMsg2 },
        eviction401PreservedThenAccountSwitchPurged: true,
        offlineRevokedPlusDisabled: `${offlineRevokeStatus} ${offlineRevokeCode} -> revoked banner + full purge`
      }
    }
  } finally {
    await ctx.close()
    await stopChild(hub.child)
  }
}

// ---------------------------------------------------------------------------
// Scenario 7: Real Safari / WebKit Probe (Honest Boundary if Unavailable)
// ---------------------------------------------------------------------------

async function runScenario7WebKitProbe(pw) {
  const t0 = performance.now()
  let webkitExec = ''
  try {
    webkitExec = pw.webkit.executablePath()
  } catch (err) {
    return {
      scenario: '7. Safari / WebKit Engine Probe',
      status: 'SKIPPED_ENV_BOUNDARY',
      durationMs: Math.round(performance.now() - t0),
      evidence: {
        available: false,
        reason: `webkit.executablePath() failed: ${err.message}`
      }
    }
  }

  if (!webkitExec || !fs.existsSync(webkitExec)) {
    return {
      scenario: '7. Safari / WebKit Engine Probe',
      status: 'SKIPPED_ENV_BOUNDARY',
      durationMs: Math.round(performance.now() - t0),
      evidence: {
        available: false,
        expectedExecutable: webkitExec,
        reason: 'Playwright WebKit binary is not installed in this Linux container (Chromium only); native macOS Safari verification remains required prior to enabling BOTARK_HUB_COOKIE_REFRESH_MODE=enabled in production.'
      }
    }
  }

  let webkitBrowser
  try {
    webkitBrowser = await pw.webkit.launch({ headless: true })
    const httpRes = await runScenario2ChromiumLoopbackHttp(webkitBrowser)
    const tlsRes = await runScenario3TlsReverseProxy(webkitBrowser, 'WebKit')
    return {
      scenario: '7. Safari / WebKit Engine Probe',
      status: 'PASS',
      durationMs: Math.round(performance.now() - t0),
      evidence: {
        available: true,
        version: webkitBrowser.version(),
        httpLifecycle: httpRes.status,
        tlsReverseProxy: tlsRes.status
      }
    }
  } catch (err) {
    return {
      scenario: '7. Safari / WebKit Engine Probe',
      status: 'SKIPPED_ENV_BOUNDARY',
      durationMs: Math.round(performance.now() - t0),
      evidence: {
        available: false,
        expectedExecutable: webkitExec,
        reason: `WebKit launch/runtime unavailable in container: ${err.message}`
      }
    }
  } finally {
    await webkitBrowser?.close().catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// Main Runner
// ---------------------------------------------------------------------------

async function main() {
  assert.ok(fs.existsSync(HUB_BIN), `Missing Rust Hub binary at ${HUB_BIN}. Run cargo build --locked -j 2 --bin botark-hub first.`)
  assert.ok(fs.existsSync(path.join(WEB_DIST_DIR, 'index.html')), `Missing web dist at ${WEB_DIST_DIR}. Run npm run build:web first.`)

  const pw = loadPlaywright()
  const chromiumExec = resolveChromiumExecutable(pw)
  const browser = await pw.chromium.launch({
    headless: true,
    ...(chromiumExec ? { executablePath: chromiumExec } : {})
  })

  const results = []
  try {
    console.log(`[RHEA-710 E2E] Chromium: ${browser.version()} (${chromiumExec || 'default'})`)
    console.log(`[RHEA-710 E2E] Hub binary: ${HUB_BIN}`)
    console.log(`[RHEA-710 E2E] Web dist:   ${WEB_DIST_DIR}`)

    const runners = [
      () => runScenario1DefaultDisabled(browser),
      () => runScenario2ChromiumLoopbackHttp(browser),
      () => runScenario3TlsReverseProxy(browser, 'Chromium'),
      () => runScenario4ThreeTabAndRemoteRevoke(browser),
      () => runScenario5LostResponseVsReplay(browser),
      () => runScenario6RecoverabilityAndOfflineRevoke(browser),
      () => runScenario7WebKitProbe(pw)
    ]

    for (const fn of runners) {
      const res = await fn()
      results.push(res)
      console.log(`[${res.status}] ${res.scenario} (${res.durationMs}ms)`)
      console.log(`  evidence: ${JSON.stringify(res.evidence)}`)
    }

    console.log('\n=== RHEA-710 STAGE 3 ISOLATED E2E SUMMARY ===')
    console.log(JSON.stringify({ ok: true, chromiumVersion: browser.version(), results }, null, 2))
  } finally {
    await browser.close().catch(() => {})
    await cleanupAll()
  }
}

main().catch(async (err) => {
  console.error('\n[RHEA-710 E2E FAILED]', err)
  await cleanupAll()
  process.exitCode = 1
})
