// CI-only. Drive the packaged file:// renderer via loopback CDP. Never enable the
// renderer E2E store harness, mutate a shipped bundle or use an existing profile.
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Receiver, WebSocket } from 'ws'

const host = '127.0.0.1'
const hubId = 'hub-qa747'
const room = 'conv_lab_boardroom'
const username = 'lab_tester'
const password = 'Test!' + randomBytes(18).toString('hex') + 'A9'
const storage = 'botark.hub.client.v1'
let phase = 'isolation'
let failure
let hub, app, cdp, relay, root
const links = []
const httpStatuses = {}
let rendererErrors = 0
let attempts = 0
let tickets = 0
let paused = false
let deviceId
const check = ok => { if (!ok) throw new Error(phase) }
const mark = name => { phase = name; console.log('[mac-ws]', name) }

async function until(predicate, timeout = 30000) {
  const end = Date.now() + timeout
  do {
    check(!failure && hub?.exitCode == null && app?.exitCode == null)
    const result = await predicate()
    if (result) return result
    await sleep(150)
  } while (Date.now() < end)
  throw new Error(phase)
}

async function listen(server) {
  server.listen(0, host)
  await once(server, 'listening')
  return server.address().port
}

async function unusedPort() {
  const server = createServer()
  const port = await listen(server)
  await new Promise(resolve => server.close(resolve))
  return port
}

// Transparent transport fault injector. No WS server, ticket minting or
// application replies here. Both endpoints negotiate directly with each other.
function tunnel(port) {
  const forward = req => request({
    host, port, path: req.url, method: req.method,
    headers: { ...req.headers, host: host + ':' + port }
  })
  const server = createServer((req, res) => {
    if (req.url === '/api/hub/v1/ws/tickets') tickets++
    if (paused) return res.writeHead(503, { 'content-type': 'application/json' }).end('{"ok":false}')
    const out = forward(req)
    out.on('error', () => res.destroy())
    out.on('response', r => {
      httpStatuses[r.statusCode] = (httpStatuses[r.statusCode] ?? 0) + 1
      r.pipe(res.writeHead(r.statusCode, r.headers))
    })
    req.pipe(out)
  })
  server.on('upgrade', (req, downstream, initial) => {
    attempts++
    downstream.on('error', () => downstream.destroy())
    const url = new URL(req.url, 'http://localhost')
    const h = req.headers
    if (url.pathname !== '/api/hub/v1/ws' ||
        [...url.searchParams.keys()].some(k => !['conversationId', 'afterCursor'].includes(k)) ||
        h.origin || h.cookie || h.authorization ||
        !/^botark-hub-v1,\s*botark-ticket\.[\w-]+$/.test(h['sec-websocket-protocol'])) {
      failure = 'unexpected handshake'
      return downstream.destroy()
    }
    const out = forward(req)
    out.on('error', () => downstream.destroy())
    out.on('response', r => { failure = 'upgrade HTTP ' + r.statusCode; r.resume(); downstream.destroy() })
    out.on('upgrade', (response, upstream, head) => {
      const link = { downstream, upstream, pings: [], pongs: 0, ids: [], cursor: url.searchParams.get('afterCursor') }
      links.push(link)
      upstream.on('error', () => upstream.destroy())
      upstream.on('close', () => downstream.destroy())
      downstream.on('close', () => upstream.destroy())
      const watch = (socket, isServer, buffered) => {
        const decoder = new Receiver({ isServer, maxPayload: 8 * 1024 * 1024 })
        decoder.on('error', () => { failure = 'frame decoding' })
        decoder.on('message', raw => {
          try {
            const f = JSON.parse(raw.toString())
            if (isServer) {
              if (f.type === 'ping') link.pings.push(Date.now())
              return
            }
            if (f.type === 'ws.ready') link.ready = f.deviceId === deviceId && f.hubId === hubId && f.accountId === 'acct_lab_main'
            if (f.type === 'pong' && link.pings.length === link.pongs + 1) link.pongs++
            if (f.type === 'subscribed' && f.conversationId === room) link.subscribed = true
            if (f.type === 'event' && f.event.type === 'message.created' && f.conversationId === room) {
              link.ids.push(f.event.payload.messageId)
              link.latest = f.opaqueCursor
            }
            if (f.type === 'session.revoked') link.revoked = f.deviceId === deviceId
          } catch { failure = 'invalid frame' }
        })
        if (buffered.length) decoder.write(Buffer.from(buffered))
        socket.on('data', data => decoder.write(Buffer.from(data)))
      }
      watch(downstream, true, initial)
      watch(upstream, false, head)
      let headers = 'HTTP/1.1 101 Switching Protocols\r\n'
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        headers += response.rawHeaders[i] + ': ' + response.rawHeaders[i + 1] + '\r\n'
      }
      downstream.write(headers + '\r\n')
      if (initial.length) upstream.write(initial)
      if (head.length) downstream.write(head)
      upstream.pipe(downstream)
      downstream.pipe(upstream)
    })
    out.end()
  })
  return server
}

let serial = 0
async function command(method, params = {}) {
  const id = ++serial
  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP timeout')), 25000)
    function receive(raw) {
      const msg = JSON.parse(raw.toString())
      if (msg.id !== id) return
      clearTimeout(timer)
      cdp.off('message', receive)
      if (msg.error || msg.result.exceptionDetails) reject(new Error('renderer evaluation'))
      else resolve(msg.result)
    }
    cdp.on('message', receive)
  })
  cdp.send(JSON.stringify({ id, method, params }))
  return result
}

async function evaluate(expression) {
  const response = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  return response.result.value
}

// Run only in the new renderer. Use the same main-process login and safeStorage
// as the client. Persist just the sanitized cold-start fixture, then reload so
// the production App effect owns hydration, ticketing, replay and revocation.
async function seed({ endpointUrl, username, password, hubId, storage, room }) {
  const bridge = window.api.serverProfiles
  if (localStorage.getItem(storage) || window.__bothub) return { error: 'unexpected profile' }
  if (!(await bridge.getStorageHealth()).available) return { error: 'safeStorage' }
  const profile = { endpointUrl, displayName: 'Synthetic QA', hubId }
  if (!(await bridge.upsert({ ...profile, allowIsolatedLoopback: true })).ok) return { error: 'upsert' }
  const result = await bridge.proxyRequest({
    hubId, path: '/api/hub/v1/auth/login', method: 'POST', requireAuth: false, responseType: 'json',
    headers: { 'content-type': 'application/json', 'x-client-version': '0.27.1',
      'x-hub-timestamp': String(Date.now()), 'x-hub-nonce': crypto.randomUUID() },
    body: { username, password, deviceName: 'Electron QA', platform: 'mac' }
  })
  if (!result.ok || !result.sessionUpdated?.hasSession) return { error: 'login', status: result.statusCode }
  const { accountId, deviceId } = result.sessionUpdated
  if (accountId !== 'acct_lab_main' || !deviceId) return { error: 'unexpected identity' }
  const selection = await bridge.setActive({ hubId, accountId })
  if (!selection.ok || selection.active.hubId !== hubId || selection.active.accountId !== accountId) {
    return { error: 'active selection' }
  }
  const { tenantId, ownerId } = result.data.device
  const account = { ...result.sessionUpdated, tenantId, ownerId, refreshTransport: 'json', deviceName: 'Electron QA', authMode: 'user_password',
    authState: 'active', accessToken: '', refreshToken: '', pairedAtMs: Date.now() }
  const scope = { hubId, accountId, activeConversationId: room, previews: [], conversationsById: {},
    messagesByConversationId: {}, cursorsByConversationId: {}, bots: [], nodes: [], connectors: [],
    workspaceContacts: [], delegations: [], collabRuns: [], collabThreads: [], activeTopicByConversationId: {},
    lastCollaborationImpact: null, offlineNodeAlert: null, lastSyncedAtMs: null,
    offlineOutbox: [], authDevices: [], policy: null, authMe: null }
  localStorage.setItem(storage, JSON.stringify({
    version: 1, activeProfileId: 'qa', activeAccountId: accountId,
    profiles: [{ ...profile, id: 'qa', accounts: [account], clockOffsetMs: 0, userAuthEnabled: true,
      hubVersion: null, protocolVersion: null, minClientVersion: null, compatibility: null, latencyMs: null,
      serverTimeMs: null, tlsEnabled: false, lastError: null, lastProbedAtMs: null,
      connectionState: 'connected', hubRuntime: 'rust', wsUrl: endpointUrl.replace('http:', 'ws:') + '/api/hub/v1/ws' }],
    scopedData: { [hubId + '::' + accountId]: scope }
  }))
  return { deviceId }
}

async function run() {
  check(process.env.GITHUB_ACTIONS === 'true' && process.platform === 'darwin' && process.arch === 'arm64')
  root = mkdtempSync(join(tmpdir(), 'mac-ws-'))
  const userData = join(root, 'profile')
  const port = await unusedPort()
  const base = 'http://' + host + ':' + port
  mark('fresh loopback Rust Hub')
  hub = spawn('rust/botark-hub/target/debug/botark-hub',
    ['serve', '--host', host, '--port', String(port), '--data-dir', join(root, 'hub')], {
      stdio: 'ignore',
      env: {
        BOTARK_HUB_ID: hubId, BOTARK_HUB_MASTER_KEY: randomBytes(32).toString('base64url'),
        BOTARK_HUB_BOOTSTRAP_TOKEN: randomUUID(), BOTARK_SEED_USERNAME: username, BOTARK_SEED_PASSWORD: password
      }
    })
  hub.on('error', () => { failure = 'hub launch' })
  await until(() => fetch(base + '/health').then(r => r.json()).then(h => h.runtime === 'rust').catch(() => false), 60000)
  let token
  async function post(path, body) {
    const res = await fetch(base + '/api/hub/v1/' + path, {
      method: 'POST', redirect: 'error', body: JSON.stringify(body),
      headers: {
        'content-type': 'application/json', 'x-hub-nonce': randomUUID(), 'x-hub-timestamp': String(Date.now()),
        ...(token ? { authorization: 'Bearer ' + token } : {})
      }
    })
    if (!res.ok) failure = 'HTTP ' + res.status
    check(res.ok)
    return res.json()
  }
  mark('synthetic peer login')
  token = (await post('auth/login', { username, password, platform: 'web', deviceName: 'QA peer' })).accessToken
  check(token)
  relay = tunnel(port)
  const endpointUrl = 'http://' + host + ':' + await listen(relay)
  mark('isolated packaged Electron')
  const debug = await unusedPort()
  app = spawn('release/mac-arm64/BotArk.app/Contents/MacOS/BotArk', [
    '--user-data-dir=' + userData, '--remote-debugging-address=' + host, '--remote-debugging-port=' + debug
  ], { stdio: 'ignore', env: { ...process.env, BOTARK_AUTO_UPDATE_ENABLED: '0' } })
  app.on('error', () => { failure = 'app launch' })
  const target = await until(async () => {
    const pages = await fetch('http://' + host + ':' + debug + '/json/list').then(r => r.json()).catch(() => [])
    return pages.find(p => p.type === 'page' && p.url.startsWith('file:') && p.url.includes('/renderer/index.html'))
  })
  check(existsSync(userData) && new URL(target.webSocketDebuggerUrl).hostname === host)
  cdp = new WebSocket(target.webSocketDebuggerUrl)
  cdp.on('error', () => { failure = 'CDP connection' })
  await once(cdp, 'open')
  await until(() => evaluate('!!window.api?.serverProfiles && document.readyState === "complete"'))
  mark('desktop IPC login + safeStorage')
  const result = await evaluate('(' + seed.toString() + ')(' + JSON.stringify({
    endpointUrl, username, password, storage, hubId, room
  }) + ')')
  if (result.error) failure = result.error + ' ' + (result.status ?? '')
  deviceId = result.deviceId
  check(deviceId)
  mark('cold reload: new renderer document')
  await command('Page.enable')
  await command('Runtime.enable')
  const previous = await evaluate('performance.timeOrigin')
  let loaded = false
  cdp.on('message', raw => {
    const { method, params } = JSON.parse(raw.toString())
    if (method === 'Page.loadEventFired') loaded = true
    if (method === 'Runtime.exceptionThrown' ||
        (method === 'Runtime.consoleAPICalled' && params.type === 'error')) rendererErrors++
  })
  await command('Page.reload')
  await until(() => loaded)
  check(await evaluate('performance.timeOrigin !== ' + previous + ' && !!window.api?.serverProfiles'))
  mark('cold reload: persisted profile, selected account and safeStorage device')
  const state = "JSON.parse(localStorage.getItem('botark.hub.client.v1'))"
  const scope = state + ".scopedData['hub-qa747::acct_lab_main']"
  check(await evaluate(state + ".activeProfileId === 'qa' && " + state + ".activeAccountId === 'acct_lab_main' && !!" + scope))
  check(await evaluate("window.api.serverProfiles.getActive().then(a => a.hubId === 'hub-qa747' && a.accountId === 'acct_lab_main')"))
  check(await evaluate("window.api.serverProfiles.getSessionStatus({hubId:'hub-qa747',accountId:'acct_lab_main'}).then(s => s.hasSession && s.deviceId === " + JSON.stringify(deviceId) + ')'))
  mark('single-use ticket')
  await until(() => tickets > 0, 60000)
  mark('ws.ready and boardroom subscription')
  const first = await until(() => links.find(l => l.ready && l.subscribed), 60000)
  mark('two consecutive application ping/pong pairs')
  await until(() => first.pongs >= 2, 40000)
  check(first.pings[1] - first.pings[0] >= 14000)
  const send = async () => {
    const id = (await post('conversations/' + room + '/messages', { text: 'qa-' + randomUUID() })).data.messageId
    check(id)
    return id
  }
  const count = id => evaluate(scope + ".messagesByConversationId.conv_lab_boardroom?.filter(m => m.messageId === " + JSON.stringify(id) + ').length')
  mark('live message and persisted cursor')
  const before = await send()
  await until(async () => first.ids.includes(before) && await count(before) === 1)
  check(first.latest && await evaluate(scope + '.cursorsByConversationId.conv_lab_boardroom') === first.latest)
  mark('drop transport, write during outage, restore after failed retry')
  const issued = tickets
  paused = true
  first.downstream.destroy()
  first.upstream.destroy()
  const missed = await send()
  await until(() => tickets > issued)
  paused = false
  mark('automatic fresh ticket and cursor replay')
  const second = await until(() => links.find(l => l !== first && l.ready && l.subscribed && l.ids.includes(missed)))
  check(second.cursor === first.latest && tickets >= issued + 2)
  await until(async () => await count(missed) === 1)
  const after = await send()
  await until(async () => second.ids.includes(after) && await count(after) === 1)
  for (const id of [before, missed, after]) {
    check(await count(id) === 1 && links.flatMap(l => l.ids).filter(x => x === id).length === 1)
  }
  mark('revoke QA device, verify 4401, purge and no retry for 20s')
  await evaluate('window.qaClose = 0; window.api.serverProfiles.onSocketEvent(e => { if (e.code) window.qaClose = e.code }); true')
  const baseline = [attempts, tickets]
  await post('auth/devices/' + encodeURIComponent(deviceId) + '/revoke', {})
  await until(async () => second.revoked && await evaluate(
    "window.qaClose === 4401 && " + state + ".profiles[0].connectionState === 'revoked' && !" + scope
  ))
  await sleep(20000)
  check(!failure && attempts === baseline[0] && tickets === baseline[1])
  check(await evaluate("window.api.serverProfiles.getSessionStatus({hubId:'hub-qa747',accountId:'acct_lab_main'}).then(s => !s.hasSession)"))
  console.log('[mac-ws] PASS ARM64 ready=2 heartbeats=2 replay=1 unique=3 duplicates=0 revoked=4401 retriesAfterRevoke=0')
}

try {
  await run()
} catch {
  // Do not dump CDP input, HTTP headers, raw WS frames or Electron logs.
  console.error('[mac-ws] FAILED', phase, failure ?? '', { httpStatuses, rendererErrors, attempts, tickets, ready: links.filter(l => l.ready).length })
  process.exitCode = 1
} finally {
  cdp?.terminate()
  for (const link of links) { link.upstream.destroy(); link.downstream.destroy() }
  relay?.close()
  relay?.closeAllConnections()
  for (const child of [app, hub]) {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) continue
    const exited = once(child, 'exit')
    child.kill()
    await Promise.race([exited, sleep(3000, undefined, { ref: false })])
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited }
  }
  // Chromium helpers may finish writing after the packaged parent exits.
  // Bound retries for transient ENOTEMPTY and still fail CI on persistent cleanup errors.
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
}
