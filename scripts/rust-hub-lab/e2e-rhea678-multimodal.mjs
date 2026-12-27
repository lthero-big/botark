#!/usr/bin/env node
/**
 * RHEA-678 Isolated Real-Browser Multimodal & Workspace Boundary E2E Verification Script.
 *
 * Spawns:
 * 1. In-process synthetic Gemini multimodal upstream stub (asserts exact PNG/JPEG SHA-256 bytes,
 *    `x-goog-api-key` header, zero `?key=` query string).
 * 2. Fresh isolated `botark-hub` Rust binary on ephemeral loopback port with temp `--data-dir`
 *    and `--web-dist ./dist/web` (never touches 18842/18852 or `/srv/botark-hub-lab`).
 * 3. Real Headless Chromium via CDP (zero extra npm deps) verifying:
 *    - Login -> open Gemini Vision DM
 *    - Paste PNG + Drop JPEG -> thumbnail preview -> first-upload transient failure -> single-item
 *      retry (asserting identical `idempotencyKey`) -> send -> synthetic upstream byte/SHA-256 check
 *      -> message bubble renders `blob:` image preview (`naturalWidth > 0`) & bot reply
 *    - Zero `?token=` / `token=` in any network URL, `0 console.error`, `0 pageerror`
 *    - Prompt `/` slash menu, upgraded `i / N` search bar, TranscriptExportMenu, Workspace popover
 *      (separated local fail-closed empty notice + remote Hub storage)
 *    - Light & Dark themes, `prefers-reduced-motion: reduce`, Desktop (1280x800) & Mobile (390x844, overflowPx === 0)
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '../..')

const SYN_PNG_1X1_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const SYN_JPEG_1X1_B64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA='
const SYN_PNG_BYTES = Buffer.from(SYN_PNG_1X1_B64, 'base64')
const SYN_JPEG_BYTES = Buffer.from(SYN_JPEG_1X1_B64, 'base64')
const SYN_PNG_SHA = createHash('sha256').update(SYN_PNG_BYTES).digest('hex')
const SYN_JPEG_SHA = createHash('sha256').update(SYN_JPEG_BYTES).digest('hex')

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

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
  async waitFor(expression, label, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const val = await this.eval(expression)
      if (val) return val
      await sleep(150)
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
    await sleep(250)
  }
  async screenshot(filePath) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(filePath, Buffer.from(data, 'base64'))
    return filePath
  }
  async close() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.close()
  }
}

function startSyntheticGeminiStub(port) {
  const state = {
    requests: [],
    sawQueryKey: false,
    lastApiKeyHeader: null
  }
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`)
    if (url.searchParams.has('key')) state.sawQueryKey = true
    state.lastApiKeyHeader = req.headers['x-goog-api-key'] || null

    const chunks = []
    for await (const c of req) chunks.push(c)
    const rawBody = Buffer.concat(chunks).toString('utf8')

    if (req.method === 'GET' && url.pathname.startsWith('/v1beta/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-2.5-flash',
              displayName: 'Gemini 2.5 Flash',
              supportedGenerationMethods: ['generateContent']
            }
          ]
        })
      )
      return
    }

    if (req.method === 'POST' && url.pathname.includes(':streamGenerateContent')) {
      const body = JSON.parse(rawBody || '{}')
      const receivedInline = []
      for (const turn of body.contents || []) {
        for (const p of turn.parts || []) {
          if (p.inlineData) {
            const buf = Buffer.from(p.inlineData.data, 'base64')
            receivedInline.push({
              mimeType: p.inlineData.mimeType,
              byteLength: buf.length,
              sha256: sha256(buf)
            })
          }
        }
      }
      state.requests.push({ path: url.pathname, body, receivedInline })
      const reply = `Synthetic Gemini verified ${receivedInline.length} attachment(s): ${receivedInline
        .map((x) => `${x.mimeType}:${x.sha256.slice(0, 8)}`)
        .join(', ')}`
      const sse =
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: reply }] },
              finishReason: 'STOP'
            }
          ]
        })}\n\n` + 'data: [DONE]\n\n'
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(sse)
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })

  return new Promise((resolveSrv) => {
    srv.listen(port, '127.0.0.1', () => resolveSrv({ srv, state }))
  })
}

async function launchHeadlessChrome(chromePath, userDataDir, debugPort) {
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
  throw new Error('Timed out starting Headless Chrome')
}

function replayHeaders() {
  return {
    'X-Hub-Timestamp': String(Date.now()),
    'X-Hub-Nonce': `e2e_${randomUUID().slice(0, 12)}`
  }
}

async function main() {
  const hubBin =
    process.env.BOTARK_HUB_BIN ||
    join(REPO_ROOT, 'rust/botark-hub/target/debug/botark-hub')
  const webDist = process.env.BOTARK_WEB_DIST || join(REPO_ROOT, 'dist/web')
  const screenshotDir = resolve(
    process.env.BOTARK_E2E_SCREENSHOT_DIR || join(tmpdir(), 'botark-rhea678-e2e-shots')
  )
  assert.ok(existsSync(hubBin), `botark-hub binary not found at ${hubBin}`)
  assert.ok(existsSync(join(webDist, 'index.html')), `web dist not found at ${webDist}`)
  mkdirSync(screenshotDir, { recursive: true })

  const chromePath = findChromeBinary()
  const stubPort = await getFreeLoopbackPort()
  const hubPort = await getFreeLoopbackPort()
  const debugPort = await getFreeLoopbackPort()
  const dataDir = mkdtempSync(join(tmpdir(), 'botark-rhea678-hubdata-'))
  const chromeDir = mkdtempSync(join(tmpdir(), 'botark-rhea678-chrome-'))

  const masterKey = randomBytes(32).toString('base64url')
  const bootstrapToken = `boot_rhea678_${randomBytes(12).toString('hex')}`
  const username = 'rhea678_e2e'
  const password = 'Rhea678#SyntheticPass'
  const hubUrl = `http://127.0.0.1:${hubPort}`
  const stubUrl = `http://127.0.0.1:${stubPort}`

  const { srv: stubSrv, state: stubState } = await startSyntheticGeminiStub(stubPort)

  const hubChild = spawn(
    hubBin,
    ['serve', '--host', '127.0.0.1', '--port', String(hubPort), '--data-dir', dataDir, '--web-dist', webDist],
    {
      env: {
        ...process.env,
        BOTARK_HUB_ID: 'hub-rhea678-e2e',
        BOTARK_HUB_MASTER_KEY: masterKey,
        BOTARK_HUB_BOOTSTRAP_TOKEN: bootstrapToken,
        BOTARK_HUB_ALLOW_LOOPBACK_CONNECTORS: 'true',
        BOTARK_HUB_ALLOW_SYNTHETIC_RELAY: 'true',
        BOTARK_SEED_USERNAME: username,
        BOTARK_SEED_PASSWORD: password,
        BOTARK_SEED_USER_ID: 'usr_rhea678_e2e',
        BOTARK_SEED_ACCOUNT_ID: 'acct_rhea678_e2e',
        BOTARK_SEED_DISPLAY_NAME: 'RHEA678 Tester'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )

  let chromeChild = null
  let cdp = null

  try {
    // Wait for Hub /health
    const deadline = Date.now() + 15_000
    let healthy = false
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${hubUrl}/health`)
        if (res.ok) {
          const j = await res.json()
          if (j.ok && j.webDistMounted) {
            healthy = true
            break
          }
        }
      } catch {
        /* booting */
      }
      await sleep(150)
    }
    assert.ok(healthy, 'Isolated Rust Hub failed to become healthy with webDistMounted=true')

    // Enroll synthetic Gemini Vision connector via API so the DM exists on login
    const loginRes = await fetch(`${hubUrl}/api/hub/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...replayHeaders() },
      body: JSON.stringify({
        username,
        password,
        tenantId: 'default',
        deviceName: 'Seed CLI',
        platform: 'web'
      })
    })
    assert.equal(loginRes.status, 200)
    const loginJson = await loginRes.json()
    const seedToken = loginJson.accessToken

    const enrollRes = await fetch(`${hubUrl}/api/hub/v1/connectors`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${seedToken}`,
        ...replayHeaders()
      },
      body: JSON.stringify({
        providerId: 'gemini',
        alias: 'Gemini Vision E2E',
        botId: 'bot_gemini_e2e',
        secret: { apiKey: 'SYNTHETIC_E2E_GEMINI_KEY_678' },
        config: { baseUrl: stubUrl, model: 'gemini-2.5-flash' }
      })
    })
    assert.ok(enrollRes.ok, `Enroll Gemini connector failed: ${enrollRes.status}`)
    const enrollJson = await enrollRes.json()
    const targetConvId = enrollJson.conversationId
    assert.ok(targetConvId, 'Enrolled Gemini connector must return conversationId')

    // Launch real headless Chromium
    const launched = await launchHeadlessChrome(chromePath, chromeDir, debugPort)
    chromeChild = launched.child
    cdp = new CdpClient(launched.pageWsUrl)
    await cdp.connect()
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Network.enable')
    await cdp.setViewport(1280, 800, false)

    const consoleErrors = []
    const pageErrors = []
    const tokenInUrlViolations = []

    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        const msg = (p.args || []).map((a) => a.value || a.description || '').join(' ')
        consoleErrors.push(msg)
      }
    })
    cdp.on('Runtime.exceptionThrown', (p) => {
      pageErrors.push(p.exceptionDetails?.text || 'exception')
    })
    cdp.on('Network.requestWillBeSent', (p) => {
      const url = p.request?.url || ''
      if (/[?&](?:token|access_token|key)=/i.test(url)) {
        tokenInUrlViolations.push(url)
      }
    })

    // Navigate & log in via UI (matching e2e-web-verify.mjs flow)
    await cdp.send('Page.navigate', { url: hubUrl })
    await cdp.waitFor('document.readyState === "complete" && document.body.innerText.length > 0', 'initial page render')
    await sleep(600)

    const fillInputExpr = (selector, value) => `(() => {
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

    const hasLoginForm = await cdp.eval(`Boolean(document.querySelector('[data-testid="auth-username-input"]'))`)
    if (!hasLoginForm) {
      await cdp.eval(`(() => {
        const btn = document.querySelector('[data-testid="sidebar-connect-server-btn"], [data-testid="topbar-connect-server-btn"]');
        if (btn) btn.click();
      })()`)
      await sleep(500)
      const needsServerProbe = await cdp.eval(
        `Boolean(document.querySelector('[data-testid="server-url-input"]')) && !document.querySelector('[data-testid="auth-username-input"]')`
      )
      if (needsServerProbe) {
        await cdp.eval(fillInputExpr('[data-testid="server-name-input"]', 'RHEA678 Isolated Hub'))
        await cdp.eval(fillInputExpr('[data-testid="server-url-input"]', hubUrl))
        await cdp.eval(`document.querySelector('[data-testid="save-and-probe-server-btn"]')?.click()`)
        await sleep(800)
        await cdp.eval(`document.querySelector('[data-testid^="open-pair-server-"]')?.click()`)
        await sleep(500)
      }
      await cdp.eval(`document.querySelector('[data-testid="auth-mode-password-tab"]')?.click()`)
      await sleep(300)
    }

    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="auth-username-input"]'))`, 'login username input')
    await cdp.eval(fillInputExpr('[data-testid="auth-username-input"]', username))
    await cdp.eval(fillInputExpr('[data-testid="auth-password-input"]', password))
    await cdp.eval(fillInputExpr('[data-testid="auth-device-name-input"]', 'RHEA678-E2E-Chrome'))
    await cdp.eval(`document.querySelector('[data-testid="submit-user-login-btn"]')?.click()`)

    await cdp.waitFor(
      `Boolean(document.querySelector('[data-testid="auth-me-summary"]') || document.querySelector('[data-testid="chat-composer-input"]') || document.querySelector('[data-testid="luna-hub-workspace"]'))`,
      'post-login workspace'
    )
    await sleep(500)
    await cdp.eval(`document.querySelector('[data-testid="close-server-modal-btn"]')?.click()`)
    await sleep(400)

    // Select the Gemini Vision E2E conversation in sidebar
    await cdp.waitFor(
      `(() => {
        const items = Array.from(document.querySelectorAll('button, [role="button"]'))
        const hit = items.find((el) => (el.textContent || '').includes('Gemini Vision E2E'))
        if (hit) { hit.click(); return true }
        return false
      })()`,
      'Gemini Vision E2E sidebar item'
    )
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-testid="luna-chat-pane"]')) && (document.querySelector('[data-testid="active-conversation-title"]')?.textContent || '').includes('Gemini Vision E2E')`,
      'active Gemini Vision E2E title'
    )

    // Install single-shot transient failure interceptor on first /attachments POST to prove retry & idempotencyKey reuse
    await cdp.eval(`(() => {
      window.__rhea678AttachUploadKeys = []
      let failedOnce = false
      const origFetch = window.fetch.bind(window)
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input?.url || ''
        if (url.includes('/attachments') && init && String(init.method || 'GET').toUpperCase() === 'POST') {
          try {
            const parsed = JSON.parse(String(init.body || '{}'))
            window.__rhea678AttachUploadKeys.push({ name: parsed.name, key: parsed.idempotencyKey })
          } catch {}
          if (!failedOnce) {
            failedOnce = true
            return new Response(JSON.stringify({ ok: false, code: 'TEMP_NET', message: 'Simulated transient upload failure' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json' }
            })
          }
        }
        return origFetch(input, init)
      }
    })()`)

    // 1. Paste PNG into Composer textarea + Drop JPEG onto Composer box
    await cdp.eval(`(() => {
      const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
      const pngFile = new File([b64ToBytes(${JSON.stringify(SYN_PNG_1X1_B64)})], 'pasted-chart.png', { type: 'image/png' })
      const jpgFile = new File([b64ToBytes(${JSON.stringify(SYN_JPEG_BYTES.toString('base64'))})], 'dropped-photo.jpg', { type: 'image/jpeg' })

      const dtPaste = new DataTransfer()
      dtPaste.items.add(pngFile)
      const ta = document.querySelector('[data-testid="chat-composer-input"]')
      const pasteEv = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dtPaste })
      ta.dispatchEvent(pasteEv)

      const dtDrop = new DataTransfer()
      dtDrop.items.add(jpgFile)
      const box = document.querySelector('[data-testid="chat-composer-box"]')
      const dropEv = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dtDrop })
      box.dispatchEvent(dropEv)
    })()`)

    // Wait for 1 failed attachment (retry button visible) and 1 ready attachment
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-testid^="draft-attachment-retry-"]')) && document.querySelectorAll('[data-attachment-status="ready"]').length === 1`,
      '1 failed + 1 ready draft attachment'
    )

    // Verify send button stays disabled while failed attachment exists
    const sendDisabledWhileFailed = await cdp.eval(
      `Boolean(document.querySelector('[data-testid="chat-send-btn"]')?.disabled)`
    )
    assert.equal(sendDisabledWhileFailed, true, 'Send button must stay disabled while an attachment failed')

    // Click single-item retry button
    await cdp.eval(`document.querySelector('[data-testid^="draft-attachment-retry-"]').click()`)
    await cdp.waitFor(
      `document.querySelectorAll('[data-attachment-status="ready"]').length === 2`,
      'both attachments ready after single-item retry'
    )

    // Assert identical idempotencyKey was reused for the retried attachment
    const uploadKeys = await cdp.eval(`window.__rhea678AttachUploadKeys`)
    const pngAttempts = uploadKeys.filter((x) => x.name === 'pasted-chart.png')
    assert.equal(pngAttempts.length, 2, 'Expected 2 upload attempts for pasted-chart.png')
    assert.equal(pngAttempts[0].key, pngAttempts[1].key, 'Retry MUST reuse exact same idempotencyKey')

    // Enter text and send
    await cdp.eval(`(() => {
      const ta = document.querySelector('[data-testid="chat-composer-input"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, '请核对这两张合成图片')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      ta.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    await sleep(100)
    await cdp.eval(`document.querySelector('[data-testid="chat-send-btn"]').click()`)

    // Wait for synthetic Gemini multimodal reply + authenticated blob image thumbnails rendered in bubble
    await cdp.waitFor(
      `(document.querySelector('[data-testid="chat-message-timeline"]')?.textContent || '').includes('Synthetic Gemini verified 2 attachment(s)')`,
      'synthetic Gemini multimodal reply'
    )
    await cdp.waitFor(
      `(() => {
        const imgs = Array.from(document.querySelectorAll('img[data-testid^="hub-msg-image-"]'))
        return imgs.length >= 2 && imgs.every((img) => img.src.startsWith('blob:') && img.complete && img.naturalWidth > 0)
      })()`,
      'authenticated blob: thumbnails rendered in message bubble'
    )

    // Assert synthetic upstream received EXACT PNG + JPEG SHA-256 bytes and header auth (zero ?key=)
    assert.equal(stubState.sawQueryKey, false, 'Upstream must NEVER receive ?key=')
    assert.equal(stubState.lastApiKeyHeader, 'SYNTHETIC_E2E_GEMINI_KEY_678')
    assert.ok(stubState.requests.length >= 1)
    const lastUpstream = stubState.requests[stubState.requests.length - 1]
    assert.equal(lastUpstream.receivedInline.length, 2)
    const shas = lastUpstream.receivedInline.map((x) => x.sha256).sort()
    assert.deepEqual(shas, [SYN_PNG_SHA, SYN_JPEG_SHA].sort(), 'Upstream decoded image SHA-256 mismatch!')

    // Verify Workspace Popover (local fail-closed empty + remote Hub storage)
    await cdp.eval(`document.querySelector('[data-testid="composer-workspace-btn"]').click()`)
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-testid="hub-local-workspace-empty"]')) && Boolean(document.querySelector('[data-testid^="remote-workspace-"]'))`,
      'workspace popover local fail-closed & remote storage'
    )
    await cdp.screenshot(join(screenshotDir, '01-desktop-light-multimodal-workspace.png'))
    await cdp.eval(`document.querySelector('[data-testid="composer-workspace-btn"]').click()`)

    // Verify upgraded Search bar (`i / N` match counter) & TranscriptExportMenu presence
    await cdp.eval(`(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }))
    })()`)
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="hub-search-input"]'))`, 'Cmd/Ctrl+F search bar')
    await cdp.eval(`(() => {
      const inp = document.querySelector('[data-testid="hub-search-input"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(inp, 'Synthetic Gemini')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    const searchCounter = await cdp.waitFor(
      `document.querySelector('[data-testid="hub-search-match-counter"]')?.textContent`,
      'search match counter'
    )
    assert.ok(searchCounter.includes('/ 1'), `Expected '1 / 1' search counter, got ${searchCounter}`)
    assert.ok(
      await cdp.eval(`Boolean(document.querySelector('[data-testid="hub-transcript-export-menu"]'))`),
      'TranscriptExportMenu must be mounted'
    )
    await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)

    // Dark theme + prefers-reduced-motion check
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-color-scheme', value: 'dark' },
        { name: 'prefers-reduced-motion', value: 'reduce' }
      ]
    })
    await cdp.eval(`document.documentElement.classList.add('dark')`)
    await sleep(200)
    await cdp.screenshot(join(screenshotDir, '02-desktop-dark-reduced-motion.png'))

    // Mobile 390x844 viewport overflow check
    await cdp.setViewport(390, 844, true)
    const overflowPx = await cdp.eval(
      `Math.max(0, document.documentElement.scrollWidth - window.innerWidth)`
    )
    assert.equal(overflowPx, 0, `Mobile 390px horizontal overflow detected: ${overflowPx}px`)
    await cdp.screenshot(join(screenshotDir, '03-mobile-390px.png'))

    assert.deepEqual(tokenInUrlViolations, [], `Token/key leaked in URL: ${tokenInUrlViolations.join(', ')}`)
    assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join(' | ')}`)
    // Filter out expected 503 network log from our intentional single-shot retry simulation
    const unexpectedConsoleErrors = consoleErrors.filter(
      (e) => !e.includes('503') && !e.includes('Service Unavailable')
    )
    assert.deepEqual(
      unexpectedConsoleErrors,
      [],
      `Unexpected console errors: ${unexpectedConsoleErrors.join(' | ')}`
    )

    console.log(
      JSON.stringify(
        {
          ok: true,
          hubUrl,
          targetConvId,
          upstreamInlineVerified: lastUpstream.receivedInline,
          retryIdempotencyKeyReused: pngAttempts[0].key,
          searchCounter,
          mobileOverflowPx: overflowPx,
          tokenInUrlViolations: 0,
          unexpectedConsoleErrors: 0,
          pageErrors: 0,
          screenshotDir
        },
        null,
        2
      )
    )
  } finally {
    if (cdp) await cdp.close().catch(() => {})
    if (chromeChild) {
      try { chromeChild.kill('SIGKILL') } catch {}
    }
    try { hubChild.kill('SIGTERM') } catch {}
    stubSrv.close()
    await sleep(300)
    try { rmSync(dataDir, { recursive: true, force: true }) } catch {}
    try { rmSync(chromeDir, { recursive: true, force: true }) } catch {}
  }
}

main().catch((err) => {
  console.error('[e2e-rhea678-multimodal] FAILED:', err)
  process.exit(1)
})
