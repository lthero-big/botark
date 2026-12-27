// Node 22+, openssl, esbuild. No live endpoints or pre-existing Hub data.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes, randomUUID, generateKeyPairSync, createHmac } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { build } from 'esbuild'

const bundle = await build({
  entryPoints: ['src/renderer/src/services/hubAdminClient.ts'],
  alias: { '@shared': './src/shared' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
})
const web = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
)
const secret = () => randomBytes(32).toString('base64url')
const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
  format: 'pem',
  type: 'pkcs8',
})
const cert = execFileSync(
  'bash',
  [
    '-c',
    'cat | openssl "$@"',
    'bash',
    ...[
      'req',
      '-x509',
      '-new',
      '-key',
      '/dev/stdin',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-days',
      '1',
    ],
  ],
  { input: key },
)
const loop = '127.0.0.1'
let base
const proxy = https.createServer({ key, cert }, (req, res) => {
  const upstream = http.request(
    base + req.url,
    {
      method: req.method,
      headers: {
        ...req.headers,
        'x-forwarded-proto': req.headers['x-test-double'] ? ['https', 'http'] : 'https',
      },
    },
    (r) => {
      res.writeHead(r.statusCode, r.headers)
      r.pipe(res)
    },
  )
  upstream.on('error', () => res.destroy())
  req.pipe(upstream)
})
proxy.listen(0, loop)
await once(proxy, 'listening')
const origin = 'https://' + loop + ':' + proxy.address().port
const dir = mkdtempSync(tmpdir() + '/botark723-')
const legacy = secret()
const env = {
  BOTARK_HUB_MASTER_KEY: secret(),
  BOTARK_HUB_BOOTSTRAP_TOKEN: legacy,
  BOTARK_HUB_COOKIE_REFRESH_MODE: 'enabled',
  BOTARK_ALLOWED_ORIGINS: origin,
}
const bin = 'rust/botark-hub/target/debug/botark-hub'
const args = ['--storage-backend', 'sqlite', '--data-dir', dir]
const prefix = '/api/hub/v1/'
let seq = 0
function call(path, status, { token, body, headers = {}, method = body ? 'POST' : 'GET' } = {}) {
  const data = body ? JSON.stringify(body) : undefined
  return new Promise((resolve, reject) => {
    const req = https.request(
      origin + (path.startsWith('/') ? path : prefix + path),
      {
        ca: cert,
        method,
        headers: {
          'x-hub-nonce': randomUUID(),
          'x-hub-timestamp': String(Date.now()),
          'x-hub-client-seq': String(++seq),
          ...(token ? { authorization: 'Bearer ' + token } : {}),
          ...(data ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = ''
        res.on('data', (d) => (raw += d))
        res.on('end', () => {
          try {
            const obj = raw.startsWith('{') ? JSON.parse(raw) : {}
            assert(
              [status].flat().includes(res.statusCode),
              method +
                ' ' +
                path.split('/').slice(0, 8).join('/') +
                ' ' +
                res.statusCode +
                ' ' +
                (obj.code || ''),
            )
            resolve({ ...obj, cookie: res.headers['set-cookie']?.[0] })
          } catch (e) {
            reject(e)
          }
        })
      },
    )
    req.on('error', reject)
    req.end(data)
  })
}
let child
try {
  const initial = secret(),
    root = 'root@example.test'
  const user = JSON.parse(
    execFileSync(bin, ['admin', 'bootstrap', ...args, '--email', 'Root@Example.Test'], {
      input: initial,
      env,
    }),
  )
  assert(user.mustChangePassword && user.email === root)
  let log = ''
  child = spawn(bin, [...args, '--host', loop, '--port', '0', '--trust-proxy'], { env })
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('Hub startup timeout')), 10000)
    const read = (d) => {
      log += d
      const match = log.match(/127\.0\.0\.1:(\d+)/)
      if (match) {
        clearTimeout(timeout)
        base = 'http://' + match[0]
        resolve()
      }
    }
    child.stdout.on('data', read)
    child.stderr.on('data', read)
    child.once('exit', () => {
      clearTimeout(timeout)
      reject(Error('Hub exited'))
    })
  })
  for (const p of ['health', 'auth/methods']) {
    const v = await call(p, 200)
    assert((v.auth ?? v).selfRegistrationEnabled === false && !(v.auth ?? v).oauthProviders.length)
    assert(!/stats|passwordHash|accessToken|refreshToken|"users"/i.test(JSON.stringify(v)))
  }
  await call('health', 400, { headers: { 'x-test-double': 'yes' } })
  await call('health', 403, { headers: { origin: 'https://evil.test' } })
  for (const path of [
    'stats',
    'config/events',
    'auth/me',
    'auth/devices',
    'conversations/previews',
    'messages/search',
    'connectors',
    'collab/runs',
    'audit',
    'admin/users',
    'admin/audit',
    'admin/invites',
    'admin/auth-policy',
  ])
    await call(path, 401)
  // Exercise each private method declared by the Axum router with no bearer.
  const router = readFileSync('rust/botark-hub/src/server.rs', 'utf8')
  let probes = 0
  for (const [, route, handlers] of router.matchAll(
    /\.route\(\s*"\/api\/hub\/v1\/([^"]+)",([\s\S]*?)(?=\.route\(|\.layer\(|\.with_state\()/g,
  )) {
    if (
      [
        'handshake',
        'health',
        'ws',
        'auth/bootstrap',
        'auth/login',
        'auth/register',
        'auth/refresh',
        'auth/methods',
        'sessions/refresh',
        'pairing/complete',
        'grok-routines/callback',
      ].includes(route) ||
      route.startsWith('auth/invites/')
    )
      continue
    for (const [, verb] of handlers.matchAll(/\b(get|post|patch|put|delete)\(handle_/g)) {
      const method = verb.toUpperCase()
      await call(route.replace('{kind}', 'tools').replace(/\{[^}]+\}/g, 'synthetic'), 401, {
        method,
        body: ['GET', 'DELETE'].includes(method) ? undefined : {},
      })
      probes++
    }
  }
  assert(probes > 80)
  console.log(probes, 'anonymous method checks')
  console.log('TG1 TLS proxy, private routes, Origin, duplicate proto OK')
  const login = (identifier, password) =>
    web.loginWithHubCredentials(base, 0, { identifier, password, deviceName: 'Synthetic Web' })
  const auth = (v) => ({ endpointUrl: base, clockOffsetMs: 0, accessToken: v.accessToken })
  const admin = await login(root, initial)
  assert(admin.mustChangePassword)
  const a = auth(admin)
  await call('admin/users', 403, { token: a.accessToken })
  await web.changeHubPassword(a, { currentPassword: initial, newPassword: secret() })
  const pending = await web.createAdminUser(a, {
    email: 'pending@example.test',
    role: 'member',
    generateTemporaryPassword: false,
  })
  assert(pending.user.status === 'pending' && !pending.temporaryPassword)
  const invite = await web.createAdminInvite(a, { role: 'admin', maxUses: 1, expiresInHours: 2 })
  assert(invite.token)
  const preview = await web.previewHubInvite(base, invite.token)
  assert(preview.valid && Math.abs(preview.expiresAtMs - Date.now() - 7200000) < 60000)
  const email = 'invitee@example.test',
    password = secret()
  const activated = await web.activateHubInvite(base, 0, invite.token, {
    email,
    password,
    deviceName: 'Synthetic Web',
  })
  assert(activated.accessToken)
  const id = activated.user.userId
  const original = await login(email, password)
  const reset = await web.resetAdminUserPassword(a, id)
  await call('auth/me', [401, 403], { token: original.accessToken })
  const temp = await login(email, reset.temporaryPassword)
  assert(temp.mustChangePassword && temp.user.mustChangePassword)
  const target = { ownerId: id, accountId: temp.user.accountId }
  await call('pairing/challenges', 403, { token: temp.accessToken, body: target })
  await call('auth/pairing/challenges', 403, { token: temp.accessToken, body: {} })
  await call('pairing/challenges', 403, { token: a.accessToken, body: { ownerId: pending.user.userId } })
  const next = secret()
  await web.changeHubPassword(auth(temp), { currentPassword: reset.temporaryPassword, newPassword: next })
  await call('auth/me', 200, { token: temp.accessToken })
  for (const ownerId of [id, pending.user.userId, user.userId])
    await call('pairing/challenges', 401, { token: legacy, body: { ownerId } })
  console.log('Web invite → activation → login → reset → mandatory change → retained session OK')
  const cookieHeaders = { origin, 'sec-fetch-site': 'same-origin' }
  const cookieLogin = async () =>
    call('auth/login', 200, {
      headers: cookieHeaders,
      body: {
        identifier: email,
        password: next,
        platform: 'web',
        deviceName: 'cookie',
        refreshTransport: 'cookie',
      },
    })
  async function checkClear(session) {
    assert(session.cookie?.includes('Secure'))
    const refresh = (csrf, status) =>
      call('auth/refresh', status, {
        headers: {
          ...cookieHeaders,
          cookie: session.cookie.split(';')[0],
          'x-hub-csrf-token': csrf,
          'idempotency-key': randomUUID(),
          'x-hub-account-id': session.user.accountId,
          'x-hub-device-id': session.device.deviceId,
        },
        body: { refreshTransport: 'cookie', deviceId: session.device.deviceId },
      })
    const bad = await refresh(secret(), 403)
    assert(bad.code === 'CSRF_INVALID' && !bad.cookie)
    assert((await refresh(session.csrfToken, [401, 403])).cookie?.includes('Max-Age=0'))
  }
  const first = await cookieLogin()
  await web.forceLogoutAdminUser(a, id)
  await checkClear(first)
  const second = await cookieLogin()
  const token = second.accessToken,
    accountId = second.user.accountId
  const issuer = auth(second)
  const issued = () => web.createAdminInvite(issuer, { role: 'member', maxUses: 1, expiresInHours: 1 })
  const rejected = async (inv) =>
    assert.equal(
      (
        await call('auth/register', 403, {
          body: { inviteToken: inv.token, email: 'new@example.test', password: secret() },
        })
      ).code,
      'INVITE_REVOKED',
    )
  const before = await issued()
  await web.updateAdminUser(a, id, { role: 'member' })
  await rejected(before)
  await web.updateAdminUser(a, id, { role: 'admin' })
  const beforeDisable = await issued()
  console.log('TG2 force logout, TG5 demotion OK')
  const scoped = (
    await call('mcp/friends/tokens', 201, {
      token,
      body: { callerRoute: { hubId: 'hub-rust-lab', accountId, botId: 'dot', providerId: 'dot' } },
    })
  ).token.accessToken
  const mcp = (token, status) =>
    call('/mcp/friends', status, { token, body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } })
  for (const t of [token, scoped]) assert((await mcp(t, 200)).result.tools.length)
  const bearerToken = secret(),
    signing = randomBytes(32)
  await call('grok-routines/callback-credentials', 201, {
    token,
    body: { tokenId: 'synthetic-723', bearerToken, signingSecret: 'whsec_' + signing.toString('base64') },
  })
  function callback(status) {
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'botark_grok_routine_callback',
        arguments: {
          requestId: 'synthetic',
          correlationId: 'synthetic',
          accountId,
          targetRoutineId: 'synthetic',
          callbackIdempotencyKey: randomUUID(),
          outcome: 'completed',
          result: { text: 'synthetic' },
        },
      },
    }
    const stamp = Math.floor(Date.now() / 1000),
      wid = randomUUID()
    const sig = createHmac('sha256', signing)
      .update(wid + '.' + stamp + '.' + JSON.stringify(body))
      .digest('base64')
    return call('/mcp/grok-routine-callback', status, {
      token: bearerToken,
      body,
      headers: { 'webhook-id': wid, 'webhook-timestamp': String(stamp), 'webhook-signature': 'v1,' + sig },
    })
  }
  await callback(404)
  const { ticket } = await call('ws/tickets', 201, { token, body: {} })
  const ws = new WebSocket(base.replace('http:', 'ws:') + prefix + 'ws', [
    'botark-hub-v1',
    'botark-ticket.' + ticket,
  ])
  let revoked = false
  ws.onmessage = (e) => {
    if (e.data.includes('session.revoked')) revoked = true
  }
  await once(ws, 'open', { signal: AbortSignal.timeout(3000) })
  const closed = once(ws, 'close', { signal: AbortSignal.timeout(3000) })
  const start = Date.now()
  await web.updateAdminUser(a, id, { status: 'disabled' })
  const [event] = await closed
  const ms = Date.now() - start
  assert(event.code === 4401 && revoked && ms < 1000)
  await checkClear(second)
  await rejected(beforeDisable)
  for (const t of [token, scoped]) await mcp(t, [401, 403])
  await callback([401, 403])
  await call('pairing/challenges', 403, { token: a.accessToken, body: target })
  const evidence = await call('admin/audit?limit=200', 200, { token: a.accessToken })
  for (const action of [
    'admin.bootstrap_completed',
    'user.password_reset',
    'user.role_changed',
    'user.disabled',
    'invite.rejected',
  ]) {
    assert(
      evidence.entries.some((e) => e.action === action),
      action,
    )
  }
  const files = readdirSync(dir).map((name) => readFileSync(dir + '/' + name))
  for (const value of [
    env.BOTARK_HUB_MASTER_KEY,
    legacy,
    initial,
    invite.token,
    password,
    reset.temporaryPassword,
    next,
    token,
    bearerToken,
    scoped,
  ]) {
    assert(
      !log.includes(value) &&
        !JSON.stringify(evidence).includes(value) &&
        !files.some((bytes) => bytes.includes(value)),
      'credential in logs, audit or storage',
    )
  }
  console.log('Synthetic secret checks on logs, audit and SQLite OK')
  await call('pairing/challenges', 401, { token: legacy, body: target })
  const audit = await call('admin/audit?category=invite&action=invite.rejected&outcome=deny&limit=1', 200, {
    token: a.accessToken,
  })
  assert(audit.total >= 2 && audit.hasMore && audit.entries.length === 1)
  console.log(
    'TG2 disable, TG4 MCP device + scoped, signed Grok, WS 4401 ' +
      ms +
      'ms, TG5 disabled issuer, TG7 pairing OK',
  )
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill()
    await once(child, 'exit')
  }
  proxy.close()
  rmSync(dir, { recursive: true, force: true })
}
