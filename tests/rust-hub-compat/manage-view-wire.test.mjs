/**
 * RHEA-1038: allow on the Mac, upload, look from a browser, still look with the Mac off, stop and
 * delete. Hub, Mac service, web app and Chrome are real; accounts and Grok content are synthetic.
 * Needs a machine where the operator commands of the Hub may run as root, so only a CI runner.
 */
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { CdpClient, findChromeBinary, getFreeLoopbackPort, launchHeadlessChrome } from '../../scripts/rust-hub-lab/e2e-web-verify.mjs'
import { LocalExecutionNodeManager } from '../../src/main/desktopServer/localExecutionNode'
import { ManageSyncService } from '../../src/main/desktopServer/manageSync/manageSyncService'
import { ManageSyncStore } from '../../src/main/desktopServer/manageSync/manageSyncStore'
import { DesktopServerProfileStore } from '../../src/main/desktopServer/serverProfileStore'
import * as web from '../../src/renderer/src/services/hubClient'
import { loginAs } from './lib/login.mjs'

vi.mock('electron', () => ({ app: { getLocale: () => 'en' } }))

const hubId = 'hub-view-ci'
const nodeId = 'mac-view-ci'
const username = 'view_ci'
const password = 'RotatedViewPass!2026'
const TASK = '给阳台的花浇水 MARKERTASK7f3a'
const AUTOMATION = '每日早报 MARKERAUTO7f3a'
const shots = process.env.BOTARK_E2E_SCREENSHOT_DIR
const wait = (check, timeout = 20_000) => vi.waitFor(check, { timeout, interval: 100 })

let dir, run, hub, startHub, operator, chrome, page, manager, service, endpointUrl, hubLog = ''
const pageErrors = []
/** Everything the browser got over its live connection, and every refusal of the Hub. */
const frames = []
const refusals = []
/** Lets the pause between two uploads pass. */
let skew = 0

async function api(path, auth, body) {
  const response = await fetch(endpointUrl + '/api/hub/v1/' + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Timestamp': String(Date.now()),
      'X-Hub-Nonce': 'hubn_' + randomBytes(16).toString('hex'),
      Authorization: 'Bearer ' + auth.accessToken,
    },
    body: body && JSON.stringify(body),
  })
  const answer = { status: response.status, body: await response.json() }
  if (!response.ok) refusals.push(JSON.stringify(answer))
  return answer
}
const text = () => page.eval('document.body.innerText')
const click = async (selector) => {
  await page.waitFor(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, selector)
  await page.eval(`document.querySelector(${JSON.stringify(selector)}).click()`)
}
// The header button opens and closes the panel.
const openInfo = async () => {
  await page.waitFor(`Boolean(document.querySelector('[data-testid="luna-header-capsule"]'))`, 'chat header')
  await page.eval(`document.querySelector('[data-testid="luna-header-capsule"][aria-expanded="false"]')?.click()`)
}
const clickText = (label) => page.eval(`(() => {
  const button = [...document.querySelectorAll('[data-testid="manage-stop"] button')].find((b) => b.innerText.trim() === ${JSON.stringify(label)})
  button?.click()
  return Boolean(button)
})()`)
const fill = (selector, value) => page.eval(`(() => {
  const input = document.querySelector(${JSON.stringify(selector)})
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)})
  input.dispatchEvent(new Event('input', { bubbles: true }))
})()`)
/** Buttons narrower or lower than a finger needs. There has to be at least one button. */
async function expectTouchable(selector) {
  const sizes = JSON.parse(await page.eval(`JSON.stringify([...document.querySelectorAll(${JSON.stringify(selector)})]
    .map((b) => { const { width, height } = b.getBoundingClientRect(); return [b.innerText, width, height] }))`))
  expect(sizes.length, selector).toBeGreaterThan(0)
  expect(sizes.filter(([, width, height]) => width < 44 || height < 44), selector).toEqual([])
  return sizes.length
}
/** Titles are nowhere but on the page: not in the browser, on the live connection, in a refusal, in the log or readable on a disk. */
async function expectNoTraces(when) {
  const stored = await page.eval(`(async () => {
    const found = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })]
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise((ok, no) => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result); r.onerror = no })
      for (const table of db.objectStoreNames) {
        found.push(JSON.stringify(await new Promise((ok, no) => {
          const r = db.transaction(table).objectStore(table).getAll(); r.onsuccess = () => ok(r.result); r.onerror = no
        })))
      }
      db.close()
    }
    for (const name of await caches.keys()) {
      for (const response of await (await caches.open(name)).matchAll()) found.push(await response.text())
    }
    return found.join('\\n')
  })()`)
  expect(stored.length).toBeGreaterThan(2)
  const places = { stored, frames: frames.join('\n'), refusals: refusals.join('\n'), hubLog }
  for (const [place, content] of Object.entries(places)) expect(content.includes('MARKER'), `${place}, ${when}`).toBe(false)
  // Of the Mac only the file of this feature: the login itself is kept elsewhere.
  expect(readFileSync(join(dir, 'manage-sync.json')).includes('MARKER'), `Mac, ${when}`).toBe(false)
  for (const root of ['data', 'manage', 'anchor']) {
    for (const entry of readdirSync(join(dir, root), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      let content
      try {
        content = readFileSync(join(entry.parentPath, entry.name))
      } catch (error) {
        // The Hub is running and may just have replaced it.
        if (error.code === 'ENOENT') continue
        throw error
      }
      expect(content.includes('MARKER'), `${entry.name}, ${when}`).toBe(false)
    }
  }
}
async function shoot(name) {
  await new Promise((done) => setTimeout(done, 700))
  if (shots) await page.screenshot(join(shots, name + '.png'))
}

beforeAll(async () => {
  if (!process.env.GITHUB_ACTIONS) throw new Error('Only for a CI runner')
  const bin = process.env.BOTARK_RUST_HUB_BIN
  if (shots) mkdirSync(shots, { recursive: true })
  dir = mkdtempSync(join(tmpdir(), 'manage-view-'))
  run = '/run/' + dir.split('/').at(-1)
  for (const name of ['data', 'manage', 'anchor']) mkdirSync(join(dir, name), { mode: 0o700 })
  // What the service unit provides.
  execFileSync('sudo', ['install', '-d', '-m', '0700', '-o', String(userInfo().uid), run])
  const port = await getFreeLoopbackPort()
  endpointUrl = 'http://127.0.0.1:' + port
  const env = {
    BOTARK_HUB_MASTER_KEY: randomBytes(32).toString('base64url'),
    BOTARK_HUB_ID: hubId,
    BOTARK_HUB_PUBLIC_ORIGIN: endpointUrl,
    BOTARK_HUB_MANAGE_ENABLED: 'true',
    BOTARK_HUB_MANAGE_DIR: join(dir, 'manage'),
    BOTARK_HUB_MANAGE_ANCHOR_DIR: join(dir, 'anchor'),
    BOTARK_HUB_MANAGE_RUNTIME_DIR: run,
    BOTARK_HUB_MANAGE_PERMIT_DIR: run + '-permit',
  }
  const data = ['--data-dir', join(dir, 'data')]
  operator = (verb) => execFileSync('sudo', [
    'env', ...Object.entries(env).map(([key, value]) => `${key}=${value}`), bin, 'manage', verb, ...data,
  ])
  execFileSync(bin, ['admin', 'bootstrap', ...data, '--hub-id', hubId, '--username', username, '--email', 'view@ci.invalid'],
    { env, input: 'ViewAdminPass!2026\n' })
  operator('reset')
  startHub = async () => {
    hub = spawn(bin, ['serve', ...data, '--host', '127.0.0.1', '--port', String(port), '--web-dist', resolve('dist/web')], { env })
    for (const stream of [hub.stdout, hub.stderr]) stream.on('data', (chunk) => { hubLog += chunk })
    await wait(async () => expect((await fetch(endpointUrl + '/api/hub/v1/health')).ok).toBe(true))
  }
  await startHub()
  const setup = await loginAs(endpointUrl, { username, password: 'ViewAdminPass!2026', deviceName: 'setup', platform: 'cli' })
  await api('auth/password/change', setup, { currentPassword: 'ViewAdminPass!2026', newPassword: password })
  operator('confirm-boot')

  const debugPort = await getFreeLoopbackPort()
  const started = await launchHeadlessChrome(findChromeBinary(''), join(dir, 'chrome'), debugPort)
  chrome = started.child
  page = new CdpClient(started.pageWsUrl)
  await page.connect()
  page.on('Runtime.exceptionThrown', ({ exceptionDetails: e }) => pageErrors.push(e.exception?.description ?? e.text))
  page.on('Network.webSocketFrameReceived', ({ response }) => frames.push(response.payloadData))
  page.on('Network.webSocketFrameSent', ({ response }) => frames.push(response.payloadData))
  await page.send('Network.enable')
  await page.send('Page.enable')
  await page.send('Runtime.enable')
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN'] })`,
  })
  await page.setViewport(1440, 900)
}, 120_000)

// All data here is synthetic, so what the page showed may go to the log.
afterEach(async ({ task }) => {
  if (task.result?.state !== 'fail' || !page) return
  await shoot('failed').catch(() => undefined)
  console.log('PAGE:', await text().catch(String), '\nERRORS:', pageErrors)
  console.log('PROFILE:', await page.eval(`JSON.stringify(Object.keys(localStorage).map((k) => [k, (localStorage[k].match(/"capabilities":\\[[^\\]]*/) ?? [''])[0]]))`).catch(String))
})

afterAll(async () => {
  service?.stop()
  await manager?.setOffline().catch(() => undefined)
  chrome?.kill('SIGKILL')
  hub?.kill('SIGKILL')
  if (run) execFileSync('sudo', ['rm', '-rf', run, run + '-permit'])
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}, 60_000)

async function signIn() {
  await page.send('Page.navigate', { url: endpointUrl })
  await page.waitFor('document.readyState === "complete" && document.body.innerText.length > 0', 'page')
  await new Promise((done) => setTimeout(done, 1000))
  const has = (selector) => page.eval(`Boolean(document.querySelector('${selector}'))`)
  if (!(await has('[data-testid="auth-username-input"]'))) {
    await page.eval(`document.querySelector('[data-testid="sidebar-connect-server-btn"], [data-testid="topbar-connect-server-btn"]')?.click()`)
    await new Promise((done) => setTimeout(done, 800))
    if (await has('[data-testid="server-url-input"]') && !(await has('[data-testid="auth-username-input"]'))) {
      await fill('[data-testid="server-name-input"]', 'CI')
      await fill('[data-testid="server-url-input"]', endpointUrl)
      await click('[data-testid="save-and-probe-server-btn"]')
      await click('[data-testid^="open-pair-server-"]')
    }
    await page.eval(`document.querySelector('[data-testid="auth-mode-password-tab"]')?.click()`)
  }
  await page.waitFor(`Boolean(document.querySelector('[data-testid="auth-username-input"]'))`, 'login form')
  await fill('[data-testid="auth-username-input"]', username)
  await fill('[data-testid="auth-password-input"]', password)
  await fill('[data-testid="auth-device-name-input"]', '办公室的浏览器')
  await click('[data-testid="submit-user-login-btn"]')
}

it('allow, upload, look, look with the Mac off, stop and delete', async () => {
  // --- the Mac ---
  const login = async (platform, deviceName) => {
    const session = await loginAs(endpointUrl, { username, password, platform, deviceName })
    return { ...session, endpointUrl, hubId, clockOffsetMs: 0, accountId: session.device.accountId }
  }
  const store = new DesktopServerProfileStore({
    userDataDir: join(dir, 'desktop'),
    safeStorage: {
      isEncryptionAvailable: () => true,
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptStringAsync: async (p) => Buffer.from('ci:' + p, 'utf8'),
      decryptStringAsync: async (b) => ({ result: b.toString('utf8').slice(3), shouldReEncrypt: false }),
    },
  })
  await store.upsertProfile({ hubId, displayName: 'CI', endpointUrl, allowIsolatedLoopback: true })
  const save = (session) => store.saveSessionCredential({
    ...session.device, hubId, accountId: session.accountId,
    accessToken: session.accessToken, refreshToken: session.refreshToken,
  })
  let tasks = { state: 'ok', items: [
    { key: '0', actionId: 't1', title: TASK, done: false, updatedAtMs: Date.now(), subtasks: [{ title: '检查滴灌', done: true }] },
    { key: '1', actionId: 't2', title: '整理本周会议纪要', done: true },
    { key: '2', title: '没有编号的任务' },
  ], incomplete: false }
  manager = new LocalExecutionNodeManager({
    store, platform: 'mac', nodeId, onManageFlag: (...args) => service.noteFlag(...args),
  })
  service = new ManageSyncService({
    state: new ManageSyncStore(join(dir, 'manage-sync.json')),
    profiles: store,
    isMac: true,
    node: () => {
      const { enabled, hubId: hub, accountId, nodeId: node } = manager.getStatus()
      return enabled && hub && accountId ? { hubId: hub, accountId, nodeId: node } : undefined
    },
    timestampMs: () => Date.now(),
    now: () => Date.now() + skew,
    binding: () => undefined,
    identity: async () => 'synthetic-user',
    readList: async (kind) => kind === 'tasks' ? tasks : kind === 'automations'
      ? { state: 'ok', incomplete: false, items: [{ key: '0', actionId: 'a1', name: AUTOMATION, schedule: '每天 08:00', isEnabled: true, isRoutine: false }] }
      : { state: 'ok', incomplete: false, items: [{ key: '0', actionId: 'r1', name: '睡前总结', schedule: '每天 22:30', isEnabled: false, isRoutine: true }] },
    seal: async (value) => Buffer.from(value).toString('base64'),
    open: async (value) => Buffer.from(value, 'base64').toString(),
  })

  const connect = async (session) => {
    await save(session)
    const bot = {
      providerId: 'grok', botId: 'local-grok', displayName: 'Grok', locality: 'desktop_local_node', executionNodeId: nodeId,
      visibilityScope: 'owner_only', connectorState: 'ready', acceptsDelegation: false,
    }
    await web.registerLocalBots(session, [bot])
    const state = await manager.configure({
      hubId, accountId: session.accountId, nodeId, catalogBotKeys: [routeKey], directDmBotKeys: [routeKey],
      mainSessionDirectDmBotKeys: [], exposedBotKeys: [],
    })
    expect(state.status, state.lastErrorCode).toBe('online')
  }
  const old = await login('linux', '家里的 Mac')
  const routeKey = [hubId, 'grok', old.accountId, 'local-grok'].join('::')
  const ref = { hubId, accountId: old.accountId, bot: routeKey, localAccountId: 'local-synth', agentId: 'agent-synth' }

  // A login recorded by an older version: the reason is given, and nothing can be allowed.
  await connect(old)
  await wait(async () => expect((await service.getState(ref)).block).toBe('relogin'))
  const allow = async (devices) => service.allow(ref, devices, (await service.preview(ref)).previewId)
  expect(await allow(['dev-any'])).toEqual({ ok: false, code: 'relogin' })
  await api('auth/logout', old, {})
  const mac = await login('mac', '家里的 Mac')
  await connect(mac)
  await wait(async () => expect((await service.getState(ref)).block).toBeUndefined())
  await web.openOrCreateDirectDm(mac, { targetRouteKey: routeKey })

  // --- the browser, not allowed yet ---
  await signIn()
  await page.waitFor(`Boolean(document.querySelector('[data-testid="auth-me-summary"], [data-testid="chat-composer-input"], [data-testid="luna-hub-workspace"], [data-testid^="hub-conv-row-"]'))`, 'signed in')
  await page.eval(`document.querySelector('[data-testid="close-server-modal-btn"]')?.click()`)
  await click('[data-testid^="hub-conv-row-"]')
  await openInfo()
  await click('[data-tab="tasks"]')
  await wait(async () => expect(await text()).toContain('还没有开启'))
  await shoot('01-wide-not-turned-on')

  // --- allow this browser only ---
  const { devices } = await web.fetchHubAuthDevices(mac, { limit: 50 })
  const browser = devices.find((device) => device.deviceName === '办公室的浏览器')
  const other = await login('web', '另一个浏览器')
  const preview = await service.preview(ref)
  expect(JSON.stringify(preview)).toContain(TASK)
  expect(await service.allow(ref, [browser.deviceId], preview.previewId)).toEqual({ ok: true })
  expect(await service.allow(ref, [browser.deviceId], preview.previewId)).toEqual({ ok: false, code: 'preview_required' })
  await wait(async () => expect(await text()).toContain(TASK), 40_000)
  expect(await text()).toContain('最后更新')
  await shoot('02-wide-tasks')
  await click('[data-tab="automations"]')
  await wait(async () => expect(await text()).toContain(AUTOMATION))
  await shoot('03-wide-automations')

  // Another login of the same user is not allowed.
  const { scopes } = (await api('manage/grants', other)).body
  expect((await api('manage/copies', other)).body.copies).toEqual([])
  expect((await api('manage/copies/read', other, { scope: scopes[0].scope })).status).toBe(403)

  // --- withdrawn on the Mac while the page is open ---
  expect(await service.disable(ref)).toEqual({ ok: true })
  await wait(async () => expect(await text()).not.toContain(AUTOMATION), 3_000)
  // The login itself goes on.
  expect(await page.eval(`Boolean(document.querySelector('[data-testid="chat-composer-input"]'))`)).toBe(true)
  await expectNoTraces('withdrawn')
  expect(await allow([browser.deviceId])).toEqual({ ok: true })
  await wait(async () => expect(await text()).toContain(AUTOMATION), 40_000)

  // --- a failed read keeps what is there ---
  tasks = { state: 'failed' }
  await click('[data-tab="tasks"]')
  skew += 61_000
  service.noteFlag(hubId, mac.accountId, 'lost')
  service.noteFlag(hubId, mac.accountId, false)
  await wait(async () => expect(await text()).toContain('更新失败'), 40_000)
  expect(await text()).toContain(TASK)
  await expectNoTraces('failed read')

  // --- the Hub loses power ---
  hub.kill('SIGKILL')
  await new Promise((done) => hub.once('exit', done))
  await startHub()
  if (!(await api('manage/status', mac)).body.open) operator('confirm-boot')
  await wait(async () => expect((await api('manage/status', mac)).body.open).toBe(true))
  expect((await api('manage/copies/read', other, { scope: { ...scopes[0].scope, bot: 'unknown' } })).status).toBeGreaterThanOrEqual(400)
  await wait(async () => expect(await text()).toContain(TASK), 90_000)
  await expectNoTraces('after a crash')

  // --- the Mac is off ---
  service.stop()
  await manager.setOffline()
  await wait(async () => expect(await text()).toContain('Mac 离线'), 40_000)
  expect(await text()).toContain(TASK)
  await shoot('04-wide-mac-offline')

  // --- phone width ---
  await page.setViewport(390, 844, true)
  await openInfo()
  await page.waitFor(`Boolean(document.querySelector('[data-testid="manage-open-tasks"], [data-testid="manage-detail-tasks"]'))`, 'phone page')
  await page.eval(`document.querySelector('[data-testid="manage-detail-tasks"] button')?.click()`)
  await page.waitFor(`Boolean(document.querySelector('[data-testid="manage-open-tasks"]'))`, 'sections')
  await expectTouchable('[data-testid^="manage-open-"]')
  await shoot('05-phone-sections')
  await click('[data-testid="manage-open-automations"]')
  await wait(async () => expect(await text()).toContain(AUTOMATION))
  await expectTouchable('[data-testid="manage-detail-automations"] button')
  await page.eval(`document.querySelector('[data-testid="manage-detail-automations"] button').click()`)
  await click('[data-testid="manage-open-tasks"]')
  await wait(async () => expect(await text()).toContain(TASK))
  expect(await page.eval('document.documentElement.scrollWidth - window.innerWidth')).toBeLessThanOrEqual(0)
  await expectTouchable('[data-testid="manage-detail-tasks"] button')
  await shoot('06-phone-mac-offline')

  expect(frames.length).toBeGreaterThan(0)
  expect(refusals.length).toBeGreaterThan(0)
  await expectNoTraces('Mac offline')

  // --- stop and delete from the phone, with the Mac still off ---
  expect(await clickText('停用并清除副本')).toBe(true)
  await wait(async () => expect(await text()).toContain('重新开启需要在 Mac 上操作'))
  expect(await expectTouchable('[data-testid="manage-stop"] button')).toBe(2)
  await shoot('07-phone-stop')
  expect(await clickText('停用并清除')).toBe(true)
  await wait(async () => expect(await text()).toContain('还没有开启'))
  expect(await text()).not.toContain(TASK)
  await shoot('08-phone-deleted')
  expect((await api('manage/grants', mac)).body.scopes).toEqual([])
  await expectNoTraces('deleted')
  expect(pageErrors).toEqual([])
}, 420_000)
