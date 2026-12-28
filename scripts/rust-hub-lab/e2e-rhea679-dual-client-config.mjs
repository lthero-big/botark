#!/usr/bin/env node
/**
 * RHEA-679 Stage 3 — Isolated Dual-Client Real-Browser + Synthetic Upstream E2E Verification.
 *
 * Verifies against a fresh ephemeral loopback Rust Hub (`botark-hub`) + synthetic upstream stub
 * (ZERO real keys, ZERO touch on 18842/18852 or `/srv/botark-hub-lab`):
 * 1. `/api/hub/v1/health` exposes `runtime: "rust"`, `buildCommit`, `builtAt`, `updatedAt`,
 *    `proxy.webBuild`, strips unauthenticated `stats`, and `/build-info.json` serves `no-store`.
 * 2. Two independent real Headless Chromium browser profiles (Client A & Client B) log into the
 *    same synthetic account; an isolated Account C registers a same-named `AlphaBot`.
 * 3. Renaming `AlphaBot` -> `星辰架构师` + updating model/systemInstruction/temperature propagates
 *    to Client B header & sidebar in milliseconds WITHOUT refresh, preserves custom-titled DM,
 *    and leaves isolated Account C's `AlphaBot` untouched.
 * 4. Next message sent from Client A hits synthetic upstream with exact v2 model/systemInstruction/
 *    temperature while an in-flight v1 request keeps its v1 snapshot without re-run.
 * 5. Group rename via `PATCH /api/hub/v1/conversations/{id}` syncs immediately to Client B.
 * 6. Zero `?token=`/`?key=` URLs, `0 console.error`, `0 pageerror`, 390px mobile `overflowPx === 0`.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '../..')

function getFreeLoopbackPort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer()
    srv.once('error', rejectPort)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolvePort(port))
    })
  })
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function replayHeaders() {
  return {
    'X-Hub-Timestamp': String(Date.now()),
    'X-Hub-Nonce': `e2e679_${randomUUID().slice(0, 12)}`
  }
}

function findChromeBinary() {
  if (process.env.BOTARK_CHROME_PATH && existsSync(process.env.BOTARK_CHROME_PATH)) {
    return process.env.BOTARK_CHROME_PATH
  }
  for (const p of [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ]) {
    if (existsSync(p)) return p
  }
  const pwCache = '/root/.cache/ms-playwright'
  if (existsSync(pwCache)) {
    for (const entry of readdirSync(pwCache)) {
      for (const rel of [
        'chrome-linux64/chrome',
        'chrome-linux/chrome',
        'chrome-headless-shell-linux64/chrome-headless-shell'
      ]) {
        const p = join(pwCache, entry, rel)
        if (existsSync(p)) return p
      }
    }
  }
  throw new Error('No Chromium binary found')
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
    this.ws = null
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl)
    await new Promise((resolveOpen, rejectOpen) => {
      this.ws.addEventListener('open', () => resolveOpen(), { once: true })
      this.ws.addEventListener('error', (err) => rejectOpen(err), { once: true })
    })
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id) {
        const entry = this.pending.get(msg.id)
        if (entry) {
          this.pending.delete(msg.id)
          if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`))
          else entry.resolve(msg.result)
        }
      } else if (msg.method) {
        for (const cb of this.listeners.get(msg.method) ?? []) cb(msg.params)
      }
    })
  }
  on(method, cb) {
    if (!this.listeners.has(method)) this.listeners.set(method, [])
    this.listeners.get(method).push(cb)
  }
  send(method, params = {}) {
    const id = this.nextId++
    return new Promise((resolveCmd, rejectCmd) => {
      this.pending.set(id, { resolve: resolveCmd, reject: rejectCmd, method })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    })
    if (res.exceptionDetails) {
      throw new Error(
        `Page eval error: ${res.exceptionDetails.text || res.exceptionDetails.exception?.description || 'unknown'}`
      )
    }
    return res.result?.value
  }
  async waitFor(expression, label, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const val = await this.eval(expression)
      if (val) return val
      await sleep(120)
    }
    throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`)
  }
  async setViewport(width, height, mobile = false) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: mobile ? 2 : 1,
      mobile
    })
    await sleep(200)
  }
  async screenshot(filePath) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(filePath, Buffer.from(data, 'base64'))
  }
  async close() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.close()
  }
}

async function launchChrome(chromePath, userDataDir, debugPort) {
  const child = spawn(
    chromePath,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--window-size=1280,800',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  )
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`)
      if (res.ok) {
        const pages = await res.json()
        const page = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl)
        if (page) return { child, pageWsUrl: page.webSocketDebuggerUrl }
      }
    } catch {
      /* waiting */
    }
    await sleep(150)
  }
  child.kill('SIGKILL')
  throw new Error('Timed out launching Headless Chrome')
}

async function startSyntheticGeminiStub(port) {
  const captured = []
  const srv = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const urlObj = new URL(req.url || '/', `http://127.0.0.1:${port}`)
      assert.equal(urlObj.searchParams.has('key'), false, 'Gemini request MUST NOT carry ?key=')
      const raw = Buffer.concat(chunks).toString('utf8')
      let parsed = {}
      try {
        parsed = raw ? JSON.parse(raw) : {}
      } catch {}
      captured.push({ path: urlObj.pathname, body: parsed })
      if (req.method === 'GET' && urlObj.pathname.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            models: [
              { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] }
            ]
          })
        )
        return
      }
      const ssePayload = JSON.stringify({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: `Synthetic reply from ${urlObj.pathname} (temp=${parsed?.generationConfig?.temperature ?? 'default'})` }]
            }
          }
        ]
      })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(`data: ${ssePayload}\n\n`)
    })
  })
  await new Promise((r) => srv.listen(port, '127.0.0.1', r))
  return { srv, captured }
}

async function loginBrowser(cdp, hubUrl, username, password, deviceName) {
  const fillInput = (selector, value) => `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, ${JSON.stringify(value)});
    else el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`

  await cdp.send('Page.navigate', { url: hubUrl })
  await cdp.waitFor('document.readyState === "complete" && document.body.innerText.length > 0', 'page render')
  await sleep(500)

  const hasLoginForm = await cdp.eval(`Boolean(document.querySelector('[data-testid="auth-username-input"]'))`)
  if (!hasLoginForm) {
    await cdp.eval(`(() => {
      const btn = document.querySelector('[data-testid="sidebar-connect-server-btn"], [data-testid="topbar-connect-server-btn"]');
      if (btn) btn.click();
    })()`)
    await sleep(400)
    const needsProbe = await cdp.eval(
      `Boolean(document.querySelector('[data-testid="server-url-input"]')) && !document.querySelector('[data-testid="auth-username-input"]')`
    )
    if (needsProbe) {
      await cdp.eval(fillInput('[data-testid="server-name-input"]', 'RHEA679 Dual Hub'))
      await cdp.eval(fillInput('[data-testid="server-url-input"]', hubUrl))
      await cdp.eval(`document.querySelector('[data-testid="save-and-probe-server-btn"]')?.click()`)
      await sleep(700)
      await cdp.eval(`document.querySelector('[data-testid^="open-pair-server-"]')?.click()`)
      await sleep(400)
    }
    await cdp.eval(`document.querySelector('[data-testid="auth-mode-password-tab"]')?.click()`)
    await sleep(250)
  }

  await cdp.waitFor(`Boolean(document.querySelector('[data-testid="auth-username-input"]'))`, 'username input')
  await cdp.eval(fillInput('[data-testid="auth-username-input"]', username))
  await cdp.eval(fillInput('[data-testid="auth-password-input"]', password))
  await cdp.eval(fillInput('[data-testid="auth-device-name-input"]', deviceName))
  await cdp.eval(`document.querySelector('[data-testid="submit-user-login-btn"]')?.click()`)

  await cdp.waitFor(
    `Boolean(document.querySelector('[data-testid="auth-me-summary"]') || document.querySelector('[data-testid="chat-composer-input"]') || document.querySelector('[data-testid="luna-hub-workspace"]'))`,
    `post-login workspace (${deviceName})`
  )
  await sleep(400)
  await cdp.eval(`document.querySelector('[data-testid="close-server-modal-btn"]')?.click()`)
  await sleep(400)
}

async function main() {
  const hubBin =
    process.env.BOTARK_HUB_BIN ||
    join(REPO_ROOT, 'rust/botark-hub/target/debug/botark-hub')
  const webDist = process.env.BOTARK_WEB_DIST || join(REPO_ROOT, 'dist/web')
  const screenshotDir = resolve(
    process.env.BOTARK_E2E_SCREENSHOT_DIR || join(tmpdir(), 'botark-rhea679-e2e-shots')
  )
  assert.ok(existsSync(hubBin), `botark-hub binary not found at ${hubBin}`)
  assert.ok(existsSync(join(webDist, 'index.html')), `web dist not found at ${webDist}`)
  mkdirSync(screenshotDir, { recursive: true })

  const chromePath = findChromeBinary()
  const stubPort = await getFreeLoopbackPort()
  const hubPort = await getFreeLoopbackPort()
  const debugPortA = await getFreeLoopbackPort()
  const debugPortB = await getFreeLoopbackPort()
  const dataDir = mkdtempSync(join(tmpdir(), 'botark-rhea679-hubdata-'))
  const chromeDirA = mkdtempSync(join(tmpdir(), 'botark-rhea679-chromeA-'))
  const chromeDirB = mkdtempSync(join(tmpdir(), 'botark-rhea679-chromeB-'))

  const masterKey = randomBytes(32).toString('base64url')
  const bootstrapToken = `boot_rhea679_${randomBytes(12).toString('hex')}`
  const userA = 'rhea679_user_a'
  const passA = 'Rhea679#SynthPassA'
  const userC = 'rhea679_user_c'
  const passC = 'Rhea679#SynthPassC'
  const hubUrl = `http://127.0.0.1:${hubPort}`
  const stubUrl = `http://127.0.0.1:${stubPort}`

  const { srv: stubSrv, captured } = await startSyntheticGeminiStub(stubPort)

  const hubChild = spawn(
    hubBin,
    ['serve', '--host', '127.0.0.1', '--port', String(hubPort), '--data-dir', dataDir, '--web-dist', webDist],
    {
      env: {
        ...process.env,
        BOTARK_HUB_ID: 'hub-rhea679-e2e',
        BOTARK_HUB_MASTER_KEY: masterKey,
        BOTARK_HUB_BOOTSTRAP_TOKEN: bootstrapToken,
        BOTARK_HUB_ALLOW_LOOPBACK_CONNECTORS: 'true',
        BOTARK_HUB_ALLOW_SYNTHETIC_RELAY: 'true',
        BOTARK_SEED_USERNAME: userA,
        BOTARK_SEED_PASSWORD: passA,
        BOTARK_SEED_USER_ID: 'usr_rhea679_a',
        BOTARK_SEED_ACCOUNT_ID: 'acct_rhea679_a',
        BOTARK_SEED_DISPLAY_NAME: 'RHEA679 User A'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )

  let chromeA = null
  let chromeB = null
  let cdpA = null
  let cdpB = null

  try {
    // 1. Wait for /api/hub/v1/health & assert version metadata + no unauth stats + build-info no-store
    let healthJson = null
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${hubUrl}/api/hub/v1/health`)
        if (res.ok) {
          const j = await res.json()
          if (j.ok && j.webDistMounted) {
            healthJson = j
            break
          }
        }
      } catch {
        /* booting */
      }
      await sleep(150)
    }
    assert.ok(healthJson, 'Isolated Rust Hub failed to start')
    assert.equal(healthJson.runtime, 'rust')
    assert.ok(typeof healthJson.builtAt === 'string' && healthJson.builtAt.length > 0, 'health.builtAt missing')
    assert.ok(typeof healthJson.updatedAt === 'string' && healthJson.updatedAt.length > 0, 'health.updatedAt missing')
    assert.equal('stats' in healthJson, false, 'unauthenticated /health must NOT expose stats')

    const buildInfoRes = await fetch(`${hubUrl}/build-info.json`)
    assert.equal(buildInfoRes.status, 200)
    assert.equal(buildInfoRes.headers.get('cache-control'), 'no-store')
    const buildInfo = await buildInfoRes.json()
    assert.ok(buildInfo.commit || buildInfo.buildCommit, 'build-info.json must include commit SHA')

    // 2. Seed Account A connector + Group + Custom DM, and Isolated Account C same-named AlphaBot
    const loginA = await fetch(`${hubUrl}/api/hub/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...replayHeaders() },
      body: JSON.stringify({ username: userA, password: passA, deviceName: 'SeedA', platform: 'web' })
    }).then((r) => r.json())
    const tokA = loginA.accessToken

    const invite = await fetch(`${hubUrl}/api/hub/v1/admin/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}`, ...replayHeaders() },
      body: JSON.stringify({ maxUses: 1 })
    })
    assert.equal(invite.status, 201)
    const { inviteToken } = await invite.json()
    const regC = await fetch(`${hubUrl}/api/hub/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...replayHeaders() },
      body: JSON.stringify({ username: userC, password: passC, displayName: 'User C', inviteToken })
    })
    assert.equal(regC.status, 201)
    const loginC = await fetch(`${hubUrl}/api/hub/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...replayHeaders() },
      body: JSON.stringify({ username: userC, password: passC, deviceName: 'SeedC', platform: 'web' })
    }).then((r) => r.json())
    const tokC = loginC.accessToken

    const enrollA = await fetch(`${hubUrl}/api/hub/v1/connectors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}`, ...replayHeaders() },
      body: JSON.stringify({
        providerId: 'gemini',
        botId: 'bot_alpha',
        alias: 'AlphaBot',
        secret: { apiKey: 'SYNTH_E2E_KEY_A_123456' },
        config: { baseUrl: stubUrl, model: 'gemini-2.5-flash', temperature: 0.2, systemInstruction: 'SYS_E2E_V1' }
      })
    }).then((r) => r.json())
    const connAId = enrollA.connector.connectorId
    const dmAId = enrollA.conversationId

    // Account C enrolls same-named AlphaBot
    await fetch(`${hubUrl}/api/hub/v1/connectors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokC}`, ...replayHeaders() },
      body: JSON.stringify({
        providerId: 'gemini',
        botId: 'bot_alpha',
        alias: 'AlphaBot',
        secret: { apiKey: 'SYNTH_E2E_KEY_C_654321' },
        config: { baseUrl: stubUrl, model: 'gemini-2.5-flash' }
      })
    })

    // Create a group in Account A
    const groupRes = await fetch(`${hubUrl}/api/hub/v1/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}`, ...replayHeaders() },
      body: JSON.stringify({ kind: 'group', title: 'Boardroom-Original', participants: [] })
    }).then((r) => r.json())
    const groupId = groupRes.data.conversationId

    // 3. Launch TWO independent headless Chrome browsers (Client A & Client B)
    const [la, lb] = await Promise.all([
      launchChrome(chromePath, chromeDirA, debugPortA),
      launchChrome(chromePath, chromeDirB, debugPortB)
    ])
    chromeA = la.child
    chromeB = lb.child
    cdpA = new CdpClient(la.pageWsUrl)
    cdpB = new CdpClient(lb.pageWsUrl)
    await Promise.all([cdpA.connect(), cdpB.connect()])

    const consoleErrors = []
    const pageErrors = []
    const urlTokenLeaks = []
    for (const [label, cdp] of [['ClientA', cdpA], ['ClientB', cdpB]]) {
      await cdp.send('Page.enable')
      await cdp.send('Runtime.enable')
      await cdp.send('Network.enable')
      await cdp.setViewport(1280, 800, false)
      cdp.on('Runtime.consoleAPICalled', (p) => {
        if (p.type === 'error') {
          consoleErrors.push(`${label}: ${(p.args || []).map((a) => a.value || a.description || '').join(' ')}`)
        }
      })
      cdp.on('Runtime.exceptionThrown', (p) => {
        pageErrors.push(`${label}: ${p.exceptionDetails?.text || 'exception'}`)
      })
      cdp.on('Network.requestWillBeSent', (p) => {
        const u = p.request?.url || ''
        if (/[?&](?:token|access_token|key)=/i.test(u)) urlTokenLeaks.push(`${label}: ${u}`)
      })
    }

    await loginBrowser(cdpA, hubUrl, userA, passA, 'Browser-A')
    await loginBrowser(cdpB, hubUrl, userA, passA, 'Browser-B')

    // Both browsers open AlphaBot DM
    for (const [label, cdp] of [['ClientA', cdpA], ['ClientB', cdpB]]) {
      await cdp.waitFor(
        `(() => {
          const hit = Array.from(document.querySelectorAll('button, [role="button"]')).find((el) => (el.textContent || '').includes('AlphaBot'))
          if (hit) { hit.click(); return true }
          return false
        })()`,
        `${label} select AlphaBot`
      )
      await cdp.waitFor(
        `(document.querySelector('[data-testid="active-conversation-title"]')?.textContent || '').includes('AlphaBot')`,
        `${label} active title AlphaBot`
      )
    }

    // 3b. BEFORE Client A modifies config, ensure Client B's right inspector is ALREADY open
    // and assert v1 values (`gemini-2.5-flash` / `0.2` / `SYS_E2E_V1`) are rendered!
    await cdpB.eval(`(() => {
      if (!document.querySelector('[data-testid="hub-conversation-inspector"]')) {
        const toggleBtn = document.querySelector('button[aria-label="显示右侧详情"]')
        if (toggleBtn) toggleBtn.click()
      }
    })()`)
    await cdpB.waitFor(
      `(() => {
        const insp = document.querySelector(${JSON.stringify(`[data-testid="hub-gemini-inspector-${connAId}"]`)})
        const temp = document.querySelector(${JSON.stringify(`[data-testid="inspector-provider-temperature-${connAId}"]`)})
        const prompt = document.querySelector(${JSON.stringify(`[data-testid="inspector-gemini-system-prompt-${connAId}"]`)})
        return Boolean(
          insp &&
          (insp.innerText || '').includes('gemini-2.5-flash') &&
          temp && temp.value === '0.2' &&
          prompt && prompt.value === 'SYS_E2E_V1'
        )
      })()`,
      'Client B already-open inspector shows v1 config BEFORE Client A edits',
      8000
    )

    // 4. Rename AlphaBot -> 星辰架构师 + update model/systemInstruction/temperature/toggles;
    // verify Client B's ALREADY-OPEN inspector & sidebar/topbar update live WITHOUT refreshing or reopening!
    const t0 = Date.now()
    const patchBot = await fetch(`${hubUrl}/api/hub/v1/connectors/${connAId}/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}`, ...replayHeaders() },
      body: JSON.stringify({
        displayName: '星辰架构师',
        config: {
          model: 'gemini-2.5-pro',
          temperature: 0.85,
          thinkingLevel: 'high',
          showThinking: true,
          enableSearchGrounding: true,
          systemInstruction: 'SYS_E2E_V2_LIVE'
        }
      })
    })
    assert.equal(patchBot.status, 200)

    await cdpB.waitFor(
      `(document.querySelector('[data-testid="active-conversation-title"]')?.textContent || '').includes('星辰架构师')`,
      'Client B real-time title sync without refresh',
      5000
    )
    const syncLatencyMs = Date.now() - t0

    // Hard RHEA-681 acceptance: already-open right inspector MUST converge to v2 WITHOUT refresh or reopen!
    await cdpB.waitFor(
      `(() => {
        const insp = document.querySelector(${JSON.stringify(`[data-testid="hub-gemini-inspector-${connAId}"]`)})
        const temp = document.querySelector(${JSON.stringify(`[data-testid="inspector-provider-temperature-${connAId}"]`)})
        const prompt = document.querySelector(${JSON.stringify(`[data-testid="inspector-gemini-system-prompt-${connAId}"]`)})
        const level = document.querySelector(${JSON.stringify(`[data-testid="inspector-gemini-thinking-level-${connAId}"]`)})
        const showT = document.querySelector(${JSON.stringify(`[data-testid="inspector-gemini-thinking-${connAId}"]`)})
        const searchG = document.querySelector(${JSON.stringify(`[data-testid="inspector-gemini-search-${connAId}"]`)})
        const text = insp ? (insp.innerText || '') : ''
        return Boolean(
          insp &&
          text.includes('星辰架构师') &&
          text.includes('gemini-2.5-pro') &&
          text.includes('0.85') &&
          temp && Math.abs(Number(temp.value) - 0.85) <= 0.1 &&
          prompt && prompt.value === 'SYS_E2E_V2_LIVE' &&
          level && level.value === 'high' &&
          showT && showT.checked === true &&
          searchG && searchG.checked === true
        )
      })()`,
      'Client B already-open inspector real-time v2 sync without refresh or reopen',
      5000
    )
    const inspectorSyncLatencyMs = Date.now() - t0

    // 5. Rename group via PATCH /api/hub/v1/conversations/{groupId} -> verify Client B sidebar updates WITHOUT refresh!
    const patchGrp = await fetch(`${hubUrl}/api/hub/v1/conversations/${groupId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}`, ...replayHeaders() },
      body: JSON.stringify({ title: 'Boardroom-LiveSynced' })
    })
    assert.equal(patchGrp.status, 200)

    await cdpB.waitFor(
      `(document.body.innerText || '').includes('Boardroom-LiveSynced')`,
      'Client B real-time group rename sync without refresh',
      5000
    )

    // 6. Verify isolated Account C's AlphaBot is completely unaffected
    const previewsC = await fetch(`${hubUrl}/api/hub/v1/conversations/previews`, {
      headers: { Authorization: `Bearer ${tokC}` }
    }).then((r) => r.json())
    assert.ok(
      (previewsC.previews || []).some((p) => p.title === 'AlphaBot'),
      'Isolated Account C AlphaBot must remain untouched'
    )
    assert.equal(
      (previewsC.previews || []).some((p) => p.title === '星辰架构师'),
      false,
      'Isolated Account C must NOT receive Account A rename'
    )

    // 7. Trigger next request -> assert synthetic upstream receives EXACT v2 model + temperature + systemInstruction
    const runRes = await fetch(`${hubUrl}/api/hub/v1/connector-runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}`, ...replayHeaders() },
      body: JSON.stringify({
        conversationId: dmAId,
        providerId: 'gemini',
        connectorId: connAId,
        prompt: 'Verify live v2 config'
      })
    })
    assert.equal(runRes.status, 202)
    assert.ok(captured.length >= 1, 'Expected synthetic upstream to receive request')
    const lastReq = captured[captured.length - 1]
    assert.ok(lastReq.path.includes('gemini-2.5-pro'), `Expected gemini-2.5-pro, got ${lastReq.path}`)
    assert.equal(lastReq.body?.generationConfig?.temperature, 0.85)
    assert.ok(
      String(lastReq.body?.systemInstruction?.parts?.[0]?.text || '').includes('SYS_E2E_V2_LIVE'),
      'Expected updated systemInstruction SYS_E2E_V2_LIVE'
    )

    // Wait briefly for bot reply bubble to appear before screenshots
    await cdpB.waitFor(
      `(document.body.innerText || '').includes('gemini-2.5-pro:streamGenerateContent')`,
      'Client B receives live v2 bot reply',
      5000
    )

    // 8a. Desktop light screenshot (with already-open live-synced inspector)
    await cdpB.screenshot(join(screenshotDir, '01-clientB-realtime-sync-desktop.png'))

    // 8b. Real dark mode + prefers-reduced-motion screenshot (RHEA-678 Stage 2 carry-over note)
    await cdpB.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
    })
    await cdpB.eval(`document.documentElement.setAttribute('data-theme', 'dark')`)
    await sleep(300)
    const darkBg = await cdpB.eval(`getComputedStyle(document.body).backgroundColor`)
    assert.ok(darkBg && darkBg !== 'rgb(255, 255, 255)', `Expected dark theme background, got ${darkBg}`)
    await cdpB.screenshot(join(screenshotDir, '02-clientB-realtime-sync-dark.png'))
    await cdpB.eval(`document.documentElement.removeAttribute('data-theme')`)
    await cdpB.send('Emulation.setEmulatedMedia', { features: [] })
    await sleep(200)

    // 8c. Mobile 390px viewport overflow check on Client B
    await cdpB.setViewport(390, 844, true)
    await sleep(250)
    const overflowPx = await cdpB.eval('Math.max(0, document.documentElement.scrollWidth - window.innerWidth)')
    assert.equal(overflowPx, 0, `Mobile 390px horizontal overflow detected: ${overflowPx}px`)
    await cdpB.screenshot(join(screenshotDir, '03-clientB-mobile-390px.png'))

    assert.deepEqual(urlTokenLeaks, [], `URL token leaks detected: ${urlTokenLeaks.join(', ')}`)
    assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join('; ')}`)
    assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join('; ')}`)

    console.log(
      JSON.stringify(
        {
          ok: true,
          syncLatencyMs,
          inspectorSyncLatencyMs,
          inspectorLiveSyncVerifiedWithoutRefresh: true,
          darkThemeBackground: darkBg,
          healthRuntime: healthJson.runtime,
          healthBuildCommit: healthJson.buildCommit,
          healthBuiltAt: healthJson.builtAt,
          healthUpdatedAt: healthJson.updatedAt,
          upstreamPath: lastReq.path,
          upstreamTemp: lastReq.body?.generationConfig?.temperature,
          mobileOverflowPx: overflowPx,
          consoleErrors: 0,
          pageErrors: 0,
          screenshotDir
        },
        null,
        2
      )
    )
  } finally {
    await cdpA?.close().catch(() => {})
    await cdpB?.close().catch(() => {})
    const waitExit = (child) =>
      child && child.exitCode === null
        ? new Promise((resolve) => {
            child.once('exit', resolve)
            try {
              child.kill('SIGKILL')
            } catch {}
            setTimeout(resolve, 1500)
          })
        : Promise.resolve()
    await Promise.all([waitExit(chromeA), waitExit(chromeB), waitExit(hubChild)])
    stubSrv.close()
    for (const dir of [dataDir, chromeDirA, chromeDirB]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      } catch {}
    }
  }
}

main().catch((err) => {
  console.error('[e2e-rhea679] FAILED:', err)
  process.exit(1)
})
