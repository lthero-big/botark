/** RHEA-791 1c acceptance: drives real Chrome and the packaged Linux desktop client. QA branch only, never merged. */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const { chromium } = await import(process.env.QA_PLAYWRIGHT ?? 'playwright')
export { sleep }
export const state = JSON.parse(readFileSync(process.env.QA_STATE ?? 'state.json', 'utf8'))
export const control = (path) => fetch(state.control + '/' + path).then((r) => r.json())
export const id = (testId) => `[data-testid="${testId}"]`

export async function until(check, label, timeout = 20000) {
  const end = Date.now() + timeout
  let last
  do {
    try { last = await check(); if (last) return last } catch (error) { last = error.message }
    await sleep(150)
  } while (Date.now() < end)
  throw new Error(`timeout: ${label} (last: ${JSON.stringify(last)?.slice(0, 300)})`)
}

/** Records page errors and every changing Hub request, without headers or secrets. */
function watch(page, name) {
  page.qa = { name, errors: [], requests: [] }
  page.on('pageerror', (e) => page.qa.errors.push(e.message))
  page.on('console', (m) => { if (m.type() === 'error') page.qa.errors.push(m.text().slice(0, 300)) })
  page.on('response', (r) => {
    const q = r.request()
    if (q.method() !== 'GET' && q.method() !== 'OPTIONS' && !q.url().includes('/auth/')) {
      page.qa.requests.push({ at: Date.now(), method: q.method(), path: new URL(q.url()).pathname, status: r.status(), body: q.postData()?.slice(0, 600) })
    }
  })
  return page
}

let browser
export async function web(client, account, { width = 1280, height = 800, mobile = false } = {}) {
  browser ??= await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] })
  const context = await browser.newContext({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile, locale: 'zh-CN' })
  const page = watch(await context.newPage(), client)
  page.setDefaultTimeout(8000)
  await page.goto(state.clients[client])
  await loginWeb(page, account)
  return page
}

export async function loginWeb(page, account) {
  const user = page.locator(id('auth-username-input'))
  const connect = page.locator(`${id('sidebar-connect-server-btn')}, ${id('topbar-connect-server-btn')}`).or(page.getByRole('button', { name: '连接中央服务器' })).first()
  await user.or(connect).first().waitFor()
  if (!(await user.isVisible())) {
    await connect.click()
    await page.waitForTimeout(400)
    if (await page.locator(id('auth-mode-password-tab')).isVisible()) await page.locator(id('auth-mode-password-tab')).click()
  }
  await user.fill(state.accounts[account].username)
  await page.locator(id('auth-password-input')).fill(state.accounts[account].password)
  await page.locator(id('submit-user-login-btn')).click()
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('botark.hub.client.v1') ?? '{}').activeAccountId)
  await page.waitForTimeout(800)
  const close = page.locator(id('close-server-modal-btn'))
  if (await close.isVisible()) await close.click()
}

export const closeWeb = () => browser?.close()

/** Three local Bots without a platform login, in two local groups. */
export const demoWorkspace = {
  groups: [{ id: 'g-work', name: '工作' }, { id: 'g-life', name: '生活' }],
  bots: [['one', '小一', 'g-work'], ['two', '小二', 'g-work'], ['three', '小三', 'g-life']].map(([bot, name, groupId]) => ({
    id: 'bot-' + bot, name, nameLocked: true, emoji: '', description: '', platformId: 'grok', groupId,
    accountIds: ['acc-' + bot], activeAccountId: 'acc-' + bot, memory: [], notes: '', createdAt: 1, unread: 0,
    avatarShape: 'blob', avatarColor: 'blue', avatarLocked: true
  })),
  accounts: Object.fromEntries(['one', 'two', 'three'].map((n) => ['acc-' + n, { id: 'acc-' + n, platformId: 'grok', displayName: 'QA ' + n, handle: n + '@ci.invalid', status: 'disconnected' }]))
}

/** Runs the packaged client under its own D-Bus, keyring, X server and profile directory. Returns `{ page, stop }`. */
export async function desktop({ app, dir, client, keyring, workspace = demoWorkspace, width = 1280, height = 800 }) {
  const home = resolve(dir)
  mkdirSync(home, { recursive: true })
  // Unix socket paths are limited to 107 bytes, so the keyring's runtime directory cannot be inside a deep profile path.
  const run = mkdtempSync(join(tmpdir(), 'qa-run-'))
  const server = createServer().listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const port = server.address().port
  await new Promise((r) => server.close(r))
  const root = resolve(keyring)
  const env = {
    PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: home, XDG_RUNTIME_DIR: run, XDG_DATA_HOME: join(home, 'data'),
    XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'), BOTARK_AUTO_UPDATE_ENABLED: '0',
    LD_LIBRARY_PATH: join(root, 'usr/lib/x86_64-linux-gnu'), QA_KEYRING: join(root, 'usr/bin/gnome-keyring-daemon'), QA_APP: resolve(app, 'botark')
  }
  const script = 'printf qa | "$QA_KEYRING" --unlock --components=secrets >/dev/null; exec xvfb-run -a -s "-screen 0 1440x1000x24" "$QA_APP" "$@"'
  const child = spawn('dbus-run-session', ['--', 'sh', '-c', script, 'qa', '--no-sandbox', '--password-store=gnome-libsecret', '--lang=zh-CN',
    '--user-data-dir=' + join(home, 'profile'), '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port], { env, detached: true, stdio: 'ignore' })
  const cdp = await until(() => chromium.connectOverCDP('http://127.0.0.1:' + port), 'desktop start', 40000)
  const context = cdp.contexts()[0]
  const page = watch(await until(() => context.pages().find((p) => p.url().includes('/renderer/index.html')), 'desktop window'), client)
  page.setDefaultTimeout(8000)
  await page.setViewportSize({ width, height })
  await page.waitForFunction(() => window.api?.serverProfiles && document.readyState === 'complete')
  if (workspace && !(await page.evaluate(() => localStorage.getItem('qa.seeded')))) {
    await page.addInitScript((value) => {
      if (localStorage.getItem('qa.seeded')) return
      localStorage.setItem('qa.seeded', '1')
      localStorage.setItem('bothub-workspace-v1', JSON.stringify({ state: { ...value, messages: {} }, version: 0 }))
    }, workspace)
    await page.reload()
    await page.waitForFunction(() => window.api?.serverProfiles && document.readyState === 'complete')
  }
  /** Quits like a user would, so local storage reaches the disk; then ends whatever is left of this process group. */
  const stop = async () => {
    await cdp.newBrowserCDPSession().then((c) => c.send('Browser.close')).catch(() => undefined)
    await until(() => child.exitCode !== null || child.signalCode !== null, 'desktop quit', 6000).catch(() => undefined)
    await cdp.close().catch(() => undefined)
    try {
      process.kill(-child.pid, 'SIGTERM')
      await until(() => child.exitCode !== null || child.signalCode !== null, 'desktop exit', 8000).catch(() => process.kill(-child.pid, 'SIGKILL'))
    } catch { /* already gone */ }
    rmSync(run, { recursive: true, force: true })
  }
  return { page, stop, pid: child.pid }
}

/** Signs the desktop client in through its own main process, then selects the account as the server dialog does. */
export async function loginDesktop(page, account) {
  const result = await page.evaluate(async ({ endpointUrl, hubId, username, password }) => {
    const bridge = window.api.serverProfiles
    const health = await bridge.getStorageHealth()
    if (!health.available) return { error: 'safeStorage', health }
    const profile = { endpointUrl, displayName: 'QA Hub', hubId }
    const added = await bridge.upsert({ ...profile, allowIsolatedLoopback: true })
    if (!added.ok) return { error: 'upsert', added }
    const login = await bridge.proxyRequest({
      hubId, path: '/api/hub/v1/auth/login', method: 'POST', requireAuth: false, responseType: 'json',
      headers: { 'content-type': 'application/json', 'x-client-version': '0.27.1', 'x-hub-timestamp': String(Date.now()), 'x-hub-nonce': crypto.randomUUID() },
      body: { username, password, deviceName: 'QA desktop', platform: 'linux' }
    })
    if (!login.ok || !login.sessionUpdated?.hasSession) return { error: 'login', status: login.statusCode, data: login.data }
    const { accountId } = login.sessionUpdated
    await bridge.setActive({ hubId, accountId })
    const { tenantId, ownerId } = login.data.device
    const saved = JSON.parse(localStorage.getItem('botark.hub.client.v1') ?? 'null')
    const session = { ...login.sessionUpdated, tenantId, ownerId, refreshTransport: 'json', deviceName: 'QA desktop', authMode: 'user_password', authState: 'active', accessToken: '', refreshToken: '', pairedAtMs: Date.now() }
    const others = saved?.profiles?.[0]?.accounts?.filter((a) => a.accountId !== accountId) ?? []
    localStorage.setItem('botark.hub.client.v1', JSON.stringify({
      version: 1, activeProfileId: 'qa', activeAccountId: accountId, scopedData: saved?.scopedData ?? {},
      profiles: [{ ...profile, id: 'qa', accounts: [...others, session], clockOffsetMs: 0, userAuthEnabled: true, hubVersion: null, protocolVersion: null, minClientVersion: null,
        compatibility: null, latencyMs: null, serverTimeMs: null, tlsEnabled: false, lastError: null, lastProbedAtMs: null, connectionState: 'connected', hubRuntime: 'rust',
        wsUrl: endpointUrl.replace('http:', 'ws:') + '/api/hub/v1/ws' }]
    }))
    return { accountId }
  }, { endpointUrl: state.clients[page.qa.name], hubId: state.hubId, ...state.accounts[account] })
  if (result.error) throw new Error('desktop login: ' + JSON.stringify(result))
  await page.reload()
  await page.waitForFunction(() => window.api?.serverProfiles && document.readyState === 'complete')
  return result.accountId
}
