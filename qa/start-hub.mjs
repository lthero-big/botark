#!/usr/bin/env node
/**
 * RHEA-791 1c acceptance: a temporary Hub on 127.0.0.1 with synthetic accounts. QA branch only, never merged.
 *
 *   node qa/start-hub.mjs <botark-hub binary> <web dist directory> [state file, default ./qa-state.json]
 *
 * The state file holds the addresses and the synthetic logins. Every client gets its own address, so one can be
 * taken offline without the others. Control (all GET, on `control`):
 *   /cut/<client>                   drop the client's connections, like a lost network
 *   /down/<client>                  answer 503, like a gateway whose Hub is down
 *   /join/<client>                  bring the client back
 *   /restart                        stop the Hub and start it again on the same data
 *   /upstream                       requests the fake Gemini service received
 * Ctrl+C or SIGTERM stops everything and deletes the data.
 */
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const [bin, web, stateFile = 'qa-state.json'] = process.argv.slice(2).map((p) => resolve(p))
if (!bin || !web) throw new Error('usage: start-hub.mjs <botark-hub> <web dist> [state file]')
const CLIENTS = ['web1', 'web2', 'web3', 'desktop1', 'desktop2', 'old']
const host = '127.0.0.1'
const dir = mkdtempSync(join(tmpdir(), 'botark-qa-1c-'))
const data = ['--data-dir', join(dir, 'data')]
const hubId = 'hub-qa-1c'
const secret = () => 'Qa!' + randomBytes(12).toString('hex') + 'Z9'
const listen = async (server) => { server.listen(0, host); await once(server, 'listening'); return server.address().port }
const freePort = async () => { const s = net.createServer(); const p = await listen(s); await new Promise((r) => s.close(r)); return p }

const upstream = []
const gemini = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    upstream.push({ method: req.method, path: req.url, body: raw ? JSON.parse(raw) : undefined })
    if (req.url.includes('GenerateContent')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      return res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Synthetic reply' }] }, finishReason: 'STOP' }] })}\n\n`)
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    // `qa-saved-model` is missing on purpose: loading models must not replace a saved model that is not listed.
    res.end(JSON.stringify({ models: ['qa-list-first', 'qa-list-second'].map((id) => ({ name: 'models/' + id, displayName: id, supportedGenerationMethods: ['generateContent'] })) }))
  })
})

const hubPort = await freePort()
const proxies = {}
for (const name of CLIENTS) {
  const sockets = new Set()
  const proxy = { mode: 'join', sockets }
  const server = net.createServer((down) => {
    if (proxy.mode === 'cut') return down.destroy()
    if (proxy.mode === 'down') {
      down.on('error', () => down.destroy())
      return down.once('data', () => down.end('HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: 12\r\nConnection: close\r\n\r\n{"ok":false}'))
    }
    const up = net.connect(hubPort, host)
    for (const s of [down, up]) { sockets.add(s); s.on('error', () => s.destroy()); s.on('close', () => { sockets.delete(s); down.destroy(); up.destroy() }) }
    down.pipe(up).pipe(down)
  })
  proxy.port = await listen(server)
  proxies[name] = proxy
}
const urls = Object.fromEntries(CLIENTS.map((n) => [n, `http://${host}:${proxies[n].port}`]))
const geminiUrl = `http://${host}:${await listen(gemini)}`
const direct = `http://${host}:${hubPort}`
const env = {
  PATH: process.env.PATH,
  BOTARK_HUB_MASTER_KEY: randomBytes(32).toString('base64url'),
  BOTARK_HUB_ID: hubId,
  BOTARK_HUB_PUBLIC_ORIGIN: direct,
  BOTARK_ALLOWED_ORIGINS: [direct, ...Object.values(urls)].join(','),
  BOTARK_HUB_ALLOW_LOOPBACK_CONNECTORS: 'true'
}

let hub
async function startHub() {
  hub = spawn(bin, ['serve', ...data, '--host', host, '--port', String(hubPort), '--web-dist', web], { env, stdio: ['ignore', 'ignore', 'inherit'] })
  for (let i = 0; i < 200; i += 1) {
    const health = await fetch(direct + '/api/hub/v1/health').then((r) => r.json()).catch(() => null)
    if (health?.ok) return health
    if (hub.exitCode !== null) throw new Error('Hub exited with ' + hub.exitCode)
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('Hub did not start')
}
async function stopHub() {
  if (!hub || hub.exitCode !== null) return
  const exited = once(hub, 'exit')
  hub.kill('SIGTERM')
  const force = setTimeout(() => hub.kill('SIGKILL'), 4000)
  await exited
  clearTimeout(force)
}
async function stop(code = 0) {
  await stopHub()
  rmSync(dir, { recursive: true, force: true })
  rmSync(stateFile, { force: true })
  process.exit(code)
}
process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())

async function api(path, body, token, method = 'POST') {
  const res = await fetch(direct + '/api/hub/v1/' + path, {
    method, body: JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json', 'X-Hub-Timestamp': String(Date.now()), 'X-Hub-Nonce': randomBytes(16).toString('hex'),
      ...(token ? { Authorization: 'Bearer ' + token } : {})
    }
  })
  const out = await res.json()
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(out)}`)
  return out
}

try {
  const first = secret()
  const a = { username: 'qa_a', password: secret() }
  const b = { username: 'qa_b', password: secret() }
  execFileSync(bin, ['admin', 'bootstrap', ...data, '--hub-id', hubId, '--username', a.username, '--email', 'qa-a@ci.invalid'], { env, input: first + '\n' })
  const health = await startHub()
  const setup = await api('auth/login', { username: a.username, password: first, deviceName: 'setup', platform: 'web' })
  await api('auth/password/change', { currentPassword: first, newPassword: a.password }, setup.accessToken)
  const admin = await api('auth/login', { ...a, deviceName: 'setup', platform: 'web' })
  const { inviteToken } = await api('admin/invites', { maxUses: 1 }, admin.accessToken)
  await api('auth/register', { ...b, displayName: 'QA B', inviteToken })

  const control = http.createServer(async (req, res) => {
    const [, action, name] = req.url.split('/')
    const proxy = proxies[name]
    if (action === 'restart') { await stopHub(); await startHub() }
    else if (['cut', 'down', 'join'].includes(action) && proxy) {
      proxy.mode = action
      if (action !== 'join') for (const s of proxy.sockets) s.destroy()
    } else if (action !== 'upstream') return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(action === 'upstream' ? upstream : { ok: true }))
  })
  const controlUrl = `http://${host}:${await listen(control)}`
  writeFileSync(stateFile, JSON.stringify({ hubId, build: health.buildCommit, direct, control: controlUrl, gemini: geminiUrl, clients: urls, accounts: { a, b } }, null, 2), { mode: 0o600 })
  console.log(`Hub ${health.buildCommit} ready, details in ${stateFile}`)
} catch (error) {
  console.error(error)
  await stop(1)
}
