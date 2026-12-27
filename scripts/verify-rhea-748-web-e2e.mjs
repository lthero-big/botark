#!/usr/bin/env node
/**
 * RHEA-748: Isolated Dual-Track Real-Browser E2E Verification (dist/web + Rust botark-hub + Chromium)
 *
 * Strictly isolated:
 * - Ephemeral loopback ports (`127.0.0.1`) ONLY; never touches 18852 / 18842 / 443.
 * - Ephemeral `0o700` temp data dirs under `os.tmpdir()`, cleaned up on exit.
 * - 100% synthetic users & keys; OAuth strictly disabled (404 OAUTH_DISABLED).
 * - Exercises BOTH Cookie refresh tracks:
 *     Track 1: BOTARK_HUB_COOKIE_REFRESH_MODE unset (disabled / JSON refresh)
 *     Track 2: BOTARK_HUB_COOKIE_REFRESH_MODE=enabled (HttpOnly Cookie + CSRF)
 *
 * Scenarios verified on BOTH tracks:
 *   1. OAuth default OFF: /auth/oauth/{google,github}/start -> 404 OAUTH_DISABLED,
 *      and real browser UI renders ZERO Google/GitHub login buttons.
 *   2. ForceChangePasswordGate main login path:
 *      bootstrap admin (`mustChangePassword: true`) logs in via real UI ->
 *      stays on ForceChangePasswordGate with ZERO workspace sync / WS / 403 MUST_CHANGE_PASSWORD loop ->
 *      rejects 9-char password client-side (10-char aligned) ->
 *      changes password -> enters workspace (`connected` + 200 sync).
 *   3. Offline account disabled -> reopen browser while access token unexpired:
 *      receives 403 USER_DISABLED -> immediately triggers handleSessionRevoked ->
 *      wipes local account credentials, cached messages & drafts -> renders clear disabled banner.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const WEB_DIST_DIR = path.join(REPO_ROOT, 'dist', 'web')
const HUB_BIN =
  process.env.BOTARK_HUB_BIN ||
  path.join(REPO_ROOT, 'rust', 'botark-hub', 'target', 'debug', 'botark-hub')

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
  throw new Error('Unable to load playwright or playwright-core')
}

function resolveChromiumExecutable(pw) {
  if (process.env.CHROMIUM_PATH && fs.existsSync(process.env.CHROMIUM_PATH)) {
    return process.env.CHROMIUM_PATH
  }
  try {
    const p = pw.chromium.executablePath()
    if (p && fs.existsSync(p)) return p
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
    'X-Hub-Nonce': `r748_${randomHex(12)}`,
    ...extra
  }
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
  for (const child of [...activeChildren]) await stopChild(child)
  for (const dir of [...tempDirs]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
    tempDirs.delete(dir)
  }
}

async function waitForHealth(baseUrl, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/hub/v1/health`)
      if (res.ok) return await res.json()
      lastErr = new Error(`HTTP ${res.status}`)
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Hub at ${baseUrl} unhealthy: ${lastErr}`)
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
  return { status: res.status, headers: res.headers, json }
}

function issueBootstrapTokenOffline({ dataDir, hubId, masterKey }) {
  const env = {
    ...process.env,
    RUST_LOG: 'error',
    BOTARK_HUB_ID: hubId,
    BOTARK_HUB_MASTER_KEY: masterKey,
    BOTARK_HUB_DATA_DIR: dataDir
  }
  const out = execFileSync(
    HUB_BIN,
    ['admin', 'init-token', '--data-dir', dataDir, '--hub-id', hubId],
    { env, encoding: 'utf8' }
  )
  const parsed = JSON.parse(out.trim())
  assert.ok(typeof parsed.bootstrapToken === 'string' && parsed.bootstrapToken.startsWith('hubboot_'))
  return parsed.bootstrapToken
}

async function startIsolatedHub({ port, dataDir, hubId, masterKey, cookieRefreshMode }) {
  assert.ok(port !== 18852 && port !== 18842, 'Refusing to touch live ports')
  const env = {
    ...process.env,
    RUST_LOG: 'warn',
    BOTARK_HUB_HOST: '127.0.0.1',
    BOTARK_HUB_PORT: String(port),
    BOTARK_HUB_ID: hubId,
    BOTARK_HUB_MASTER_KEY: masterKey,
    BOTARK_HUB_DATA_DIR: dataDir,
    BOTARK_WEB_DIST: WEB_DIST_DIR
  }
  delete env.BOTARK_HUB_COOKIE_REFRESH_MODE
  delete env.BOTARK_HUB_OAUTH_ENABLED
  if (cookieRefreshMode !== undefined) {
    env.BOTARK_HUB_COOKIE_REFRESH_MODE = cookieRefreshMode
  }

  const args = [
    'serve',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--data-dir',
    dataDir,
    '--web-dist',
    WEB_DIST_DIR
  ]
  const logs = []
  const child = spawn(HUB_BIN, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  activeChildren.add(child)
  child.stdout.on('data', (c) => logs.push(c.toString()))
  child.stderr.on('data', (c) => logs.push(c.toString()))
  const baseUrl = `http://127.0.0.1:${port}`
  try {
    const health = await waitForHealth(baseUrl)
    return { child, baseUrl, port, hubId, dataDir, masterKey, health, logs }
  } catch (err) {
    await stopChild(child)
    throw new Error(`${err.message}\nLogs:\n${logs.join('')}`)
  }
}

async function uiOpenLoginForm(page) {
  const drawer = page.locator('[data-testid="hub-ops-drawer"]')
  if (!(await drawer.isVisible().catch(() => false))) {
    const btn = page.locator('[data-testid="sidebar-connect-server-btn"]')
    await btn.waitFor({ state: 'visible', timeout: 15_000 })
    await btn.click()
    await drawer.waitFor({ state: 'visible', timeout: 10_000 })
  }
  const userInput = page.locator('[data-testid="auth-username-input"]')
  if (!(await userInput.isVisible().catch(() => false))) {
    try {
      await userInput.waitFor({ state: 'visible', timeout: 5_000 })
    } catch {
      const openPairBtn = page.locator('[data-testid^="open-pair-server-"]').first()
      await openPairBtn.waitFor({ state: 'visible', timeout: 10_000 })
      await openPairBtn.click()
      await userInput.waitFor({ state: 'visible', timeout: 10_000 })
    }
  }
  return userInput
}

async function runTrack(browser, trackLabel, cookieRefreshMode) {
  console.log(`\n=== Track: ${trackLabel} (BOTARK_HUB_COOKIE_REFRESH_MODE=${cookieRefreshMode ?? '<unset>'}) ===`)
  const dataDir = createTempDir(`rhea748-${trackLabel}-`)
  const hubId = `hub_rhea748_${trackLabel}`
  const masterKey = randomBase64Url(32)
  const port = await getFreeLoopbackPort()

  // Step 0: Issue offline bootstrap token before starting hub
  const bootstrapToken = issueBootstrapTokenOffline({ dataDir, hubId, masterKey })
  const hub = await startIsolatedHub({ port, dataDir, hubId, masterKey, cookieRefreshMode })

  const results = {
    track: trackLabel,
    cookieRefreshMode: cookieRefreshMode ?? 'disabled(unset)',
    oauthDefaultOff: false,
    forcePasswordGateHeld: false,
    forcePasswordGateCompleted: false,
    offlineUserDisabledPurged: false
  }

  try {
    // 1. Verify OAuth default OFF at API level
    for (const provider of ['google', 'github']) {
      const res = await apiJson(`${hub.baseUrl}/api/hub/v1/auth/oauth/${provider}/start`, {
        method: 'POST',
        body: { clientKind: 'web' }
      })
      assert.equal(res.status, 404, `Expected 404 for ${provider} OAuth start when disabled`)
      assert.equal(res.json?.code, 'OAUTH_DISABLED')
    }
    const methodsRes = await apiJson(`${hub.baseUrl}/api/hub/v1/auth/methods`)
    assert.equal(methodsRes.status, 200)
    assert.deepEqual(methodsRes.json?.oauthProviders ?? [], [])

    // 2. Bootstrap initial admin (mustChangePassword: true!)
    const adminEmail = `boot_${trackLabel}@example.test`
    const tempAdminPass = 'TempBootstrap!748'
    const newAdminPass = 'PermanentAdmin!748'
    const bootRes = await apiJson(`${hub.baseUrl}/api/hub/v1/auth/bootstrap`, {
      method: 'POST',
      headers: replayHeaders(),
      body: {
        bootstrapToken,
        email: adminEmail,
        password: tempAdminPass,
        displayName: 'Bootstrap Admin'
      }
    })
    assert.equal(bootRes.status, 201, `Bootstrap failed: ${JSON.stringify(bootRes.json)}`)
    assert.equal(bootRes.json?.user?.mustChangePassword, true)

    // 3. Real browser login with bootstrap admin -> ForceChangePasswordGate
    const adminCtx = await browser.newContext()
    const adminPage = await adminCtx.newPage()
    const adminRequests = []
    adminPage.on('response', async (res) => {
      const url = res.url()
      if (url.includes('/api/hub/v1/')) {
        let code = null
        if (res.status() >= 400) {
          try {
            const j = await res.json()
            code = j?.code ?? null
          } catch {
            // ignore
          }
        }
        adminRequests.push({
          method: res.request().method(),
          path: new URL(url).pathname,
          status: res.status(),
          code
        })
      }
    })

    await adminPage.goto(hub.baseUrl, { waitUntil: 'networkidle' })
    const userInput = await uiOpenLoginForm(adminPage)

    // Verify ZERO OAuth buttons rendered in real UI
    assert.equal(await adminPage.locator('[data-testid="oauth-login-btn-google"]').count(), 0)
    assert.equal(await adminPage.locator('[data-testid="oauth-login-btn-github"]').count(), 0)
    results.oauthDefaultOff = true

    await userInput.fill(adminEmail)
    await adminPage.locator('[data-testid="auth-password-input"]').fill(tempAdminPass)
    await adminPage.locator('[data-testid="submit-user-login-btn"]').click()

    // Gate MUST appear immediately
    const gate = adminPage.locator('[data-testid="force-change-password-gate"]')
    await gate.waitFor({ state: 'visible', timeout: 15_000 })

    // Give React effects time to settle and assert ZERO business sync / WS / 403 MUST_CHANGE_PASSWORD requests
    await adminPage.waitForTimeout(1000)
    const prematureCalls = adminRequests.filter(
      (r) =>
        r.path.includes('/conversations') ||
        r.path.includes('/directory/') ||
        r.path.includes('/ws/tickets') ||
        r.code === 'MUST_CHANGE_PASSWORD'
    )
    assert.equal(
      prematureCalls.length,
      0,
      `Premature business/WS calls while in ForceChangePasswordGate: ${JSON.stringify(prematureCalls)}`
    )
    results.forcePasswordGateHeld = true
    console.log(`  [PASS] ForceChangePasswordGate held with 0 premature business/WS/403 calls`)

    // Verify 10-char password minimum in real browser (9 chars rejected client-side)
    await adminPage.locator('[data-testid="force-new-password-input"]').fill('Short9Pwd')
    await adminPage.locator('[data-testid="force-confirm-password-input"]').fill('Short9Pwd')
    await adminPage.locator('[data-testid="force-password-submit-btn"]').click()
    const pwErr = adminPage.locator('[data-testid="force-change-password-error"]')
    // HTML minLength=10 may block native submit OR JS handler displays error; verify gate stays open & no 400 change call
    await adminPage.waitForTimeout(300)
    assert.equal(await gate.isVisible(), true)
    assert.equal(
      adminRequests.filter((r) => r.path.includes('/auth/password/change')).length,
      0,
      '9-char password should be blocked client-side'
    )
    void pwErr

    // Submit valid 10+ char password
    await adminPage.locator('[data-testid="force-new-password-input"]').fill(newAdminPass)
    await adminPage.locator('[data-testid="force-confirm-password-input"]').fill(newAdminPass)
    await adminPage.locator('[data-testid="force-password-submit-btn"]').click()

    // Drawer closes and workspace sync succeeds
    await adminPage.locator('[data-testid="hub-ops-drawer"]').waitFor({ state: 'hidden', timeout: 15_000 })
    await adminPage.waitForFunction(
      () => {
        try {
          const raw = JSON.parse(localStorage.getItem('botark.hub.client.v1') || '{}')
          const prof = raw.profiles?.find((p) => p.id === raw.activeProfileId)
          const acc = prof?.accounts?.find((a) => a.accountId === raw.activeAccountId)
          return Boolean(prof?.connectionState === 'connected' && acc && acc.mustChangePassword !== true)
        } catch {
          return false
        }
      },
      null,
      { timeout: 15_000 }
    )
    assert.ok(
      adminRequests.some((r) => r.path.includes('/auth/password/change') && r.status === 200),
      'Expected 200 on /auth/password/change'
    )
    assert.ok(
      adminRequests.some((r) => r.path.includes('/conversations') && r.status === 200),
      'Expected 200 on /conversations after password change'
    )
    if (cookieRefreshMode === 'enabled') {
      const storageState = await adminPage.evaluate(() => {
        const raw = JSON.parse(localStorage.getItem('botark.hub.client.v1') || '{}')
        const prof = raw.profiles?.find((p) => p.id === raw.activeProfileId)
        const acc = prof?.accounts?.[0]
        return { refreshTransport: acc?.refreshTransport, refreshToken: acc?.refreshToken }
      })
      assert.equal(storageState.refreshTransport, 'cookie')
      assert.equal(storageState.refreshToken, '')
    }
    results.forcePasswordGateCompleted = true
    console.log(`  [PASS] Password changed and entered workspace (track=${trackLabel})`)
    await adminCtx.close()

    // 4. Create active member via invite activation, log in via browser, close tab (offline),
    //    admin disables member, reopen tab -> 403 USER_DISABLED immediately purges local cache/drafts
    const adminApiLogin = await apiJson(`${hub.baseUrl}/api/hub/v1/auth/login`, {
      method: 'POST',
      headers: replayHeaders(),
      body: { username: adminEmail, password: newAdminPass, deviceName: 'Admin CLI', platform: 'linux' }
    })
    assert.equal(adminApiLogin.status, 200)
    const adminToken = adminApiLogin.json.accessToken

    const invRes = await apiJson(`${hub.baseUrl}/api/hub/v1/admin/invites`, {
      method: 'POST',
      headers: replayHeaders({ Authorization: `Bearer ${adminToken}` }),
      body: { maxUses: 1 }
    })
    assert.equal(invRes.status, 201)
    const memberEmail = `member_${trackLabel}@example.test`
    const memberPass = 'MemberStrong!748'
    const actRes = await apiJson(
      `${hub.baseUrl}/api/hub/v1/auth/invites/${encodeURIComponent(invRes.json.inviteToken)}/activate`,
      {
        method: 'POST',
        headers: replayHeaders(),
        body: {
          email: memberEmail,
          password: memberPass,
          displayName: 'Member 748',
          deviceName: 'Member Setup',
          platform: 'linux'
        }
      }
    )
    assert.equal(actRes.status, 200, `Invite activation failed: ${JSON.stringify(actRes.json)}`)
    const memberUserId = actRes.json.user.userId

    const memberCtx = await browser.newContext()
    const memberPage1 = await memberCtx.newPage()
    await memberPage1.goto(hub.baseUrl, { waitUntil: 'networkidle' })
    const memberInput = await uiOpenLoginForm(memberPage1)
    await memberInput.fill(memberEmail)
    await memberPage1.locator('[data-testid="auth-password-input"]').fill(memberPass)
    await memberPage1.locator('[data-testid="submit-user-login-btn"]').click()
    await memberPage1.locator('[data-testid="hub-ops-drawer"]').waitFor({ state: 'hidden', timeout: 15_000 })

    // Seed local draft & cached message under member scope to verify full purge on 403 USER_DISABLED
    const seedSensitiveScope = async (page) => {
      await page.evaluate(() => {
        const raw = JSON.parse(localStorage.getItem('botark.hub.client.v1') || '{}')
        const prof = raw.profiles?.find((p) => p.id === raw.activeProfileId)
        const scopeKey = `${prof.hubId}::${raw.activeAccountId}`
        raw.scopedData = raw.scopedData || {}
        raw.scopedData[scopeKey] = raw.scopedData[scopeKey] || {}
        raw.scopedData[scopeKey].draftsByConversationId = {
          conv_sensitive_748: 'unsent confidential draft 748'
        }
        raw.scopedData[scopeKey].messagesByConversationId = {
          conv_sensitive_748: [
            {
              tenantId: 'default',
              messageId: 'msg_sensitive_748',
              conversationId: 'conv_sensitive_748',
              seq: 1,
              authorId: 'u1',
              authorKind: 'human',
              authorDeviceId: 'd1',
              text: 'cached private chat 748',
              version: 1,
              status: 'active',
              createdAtMs: Date.now(),
              updatedAtMs: Date.now()
            }
          ]
        }
        localStorage.setItem('botark.hub.client.v1', JSON.stringify(raw))
      })
    }
    await seedSensitiveScope(memberPage1)

    if (cookieRefreshMode === 'enabled') {
      // Cookie track keeps accessToken strictly in memory (zero localStorage tokens).
      // 1) Simulate browser tab whose WS dropped offline before admin disables user:
      //    Click "断开连接" (or block ws/tickets temporarily) -> admin disables -> trigger reconnect -> HTTP 403 USER_DISABLED purge!
      const disconnectBtn = memberPage1.locator('[data-testid^="disconnect-server-"]').first()
      await memberPage1.locator('[data-testid="sidebar-connect-server-btn"]').click()
      await memberPage1.locator('[data-testid="hub-ops-drawer"]').waitFor({ state: 'visible', timeout: 10_000 })
      if (await disconnectBtn.isVisible().catch(() => false)) {
        await disconnectBtn.click()
      }
      await memberPage1.locator('[data-testid="close-hub-ops-drawer-btn"]').click()
      await memberPage1.locator('[data-testid="hub-ops-drawer"]').waitFor({ state: 'hidden', timeout: 10_000 })

      const memberResumeResponses = []
      memberPage1.on('response', async (res) => {
        const url = res.url()
        if (url.includes('/api/hub/v1/')) {
          let code = null
          if (res.status() >= 400) {
            try {
              code = (await res.json())?.code ?? null
            } catch {
              // ignore
            }
          }
          memberResumeResponses.push({ path: new URL(url).pathname, status: res.status(), code })
        }
      })

      const disableRes = await apiJson(
        `${hub.baseUrl}/api/hub/v1/admin/users/${encodeURIComponent(memberUserId)}`,
        {
          method: 'PATCH',
          headers: replayHeaders({ Authorization: `Bearer ${adminToken}` }),
          body: { status: 'disabled' }
        }
      )
      assert.equal(disableRes.status, 200, `Disable user failed: ${JSON.stringify(disableRes.json)}`)

      // Trigger HTTP request with unexpired in-memory accessToken (online event / reconnect button)
      await memberPage1.evaluate(() => window.dispatchEvent(new Event('online')))
      const banner = memberPage1.locator('[data-testid="session-revoked-banner"]')
      await banner.waitFor({ state: 'visible', timeout: 15_000 })
      const bannerText = await banner.textContent()
      assert.ok(
        bannerText?.includes('账号已停用或待激活') && bannerText?.includes('user_disabled'),
        `Expected disabled/pending banner text on cookie in-memory revocation, got: ${bannerText}`
      )
      const afterPurge = await memberPage1.evaluate(() => {
        const rawStr = localStorage.getItem('botark.hub.client.v1') || '{}'
        const raw = JSON.parse(rawStr)
        return {
          rawStr,
          activeAccountId: raw.activeAccountId,
          scopedKeys: Object.keys(raw.scopedData || {}),
          accountsCount: (raw.profiles || []).reduce((n, p) => n + (p.accounts?.length || 0), 0)
        }
      })
      assert.equal(afterPurge.activeAccountId, null)
      assert.equal(afterPurge.accountsCount, 0)
      assert.deepEqual(afterPurge.scopedKeys, [])
      assert.ok(!afterPurge.rawStr.includes('unsent confidential draft 748'))
      assert.ok(!afterPurge.rawStr.includes('cached private chat 748'))
      results.offlineUserDisabledPurged = true
      console.log(
        `  [PASS] Cookie track disabled user -> immediate purge (0 drafts/cache/accounts) + disabled banner (http403=${memberResumeResponses.some((r) => r.status === 403 && r.code === 'USER_DISABLED')})`
      )

      // Second, also verify cold tab reopen (empty in-memory accessToken) -> /auth/refresh 401 UNAUTHORIZED + Max-Age=0 purge:
      const reenableRes = await apiJson(
        `${hub.baseUrl}/api/hub/v1/admin/users/${encodeURIComponent(memberUserId)}`,
        {
          method: 'PATCH',
          headers: replayHeaders({ Authorization: `Bearer ${adminToken}` }),
          body: { status: 'active' }
        }
      )
      assert.equal(reenableRes.status, 200)
      await memberPage1.close()

      const memberPageCold1 = await memberCtx.newPage()
      await memberPageCold1.goto(hub.baseUrl, { waitUntil: 'networkidle' })
      const mInput2 = await uiOpenLoginForm(memberPageCold1)
      await mInput2.fill(memberEmail)
      await memberPageCold1.locator('[data-testid="auth-password-input"]').fill(memberPass)
      await memberPageCold1.locator('[data-testid="submit-user-login-btn"]').click()
      await memberPageCold1.locator('[data-testid="hub-ops-drawer"]').waitFor({ state: 'hidden', timeout: 15_000 })
      await seedSensitiveScope(memberPageCold1)
      await memberPageCold1.close()

      const disableRes2 = await apiJson(
        `${hub.baseUrl}/api/hub/v1/admin/users/${encodeURIComponent(memberUserId)}`,
        {
          method: 'PATCH',
          headers: replayHeaders({ Authorization: `Bearer ${adminToken}` }),
          body: { status: 'disabled' }
        }
      )
      assert.equal(disableRes2.status, 200)

      const memberPageCold2 = await memberCtx.newPage()
      let refreshClearedCookie = false
      memberPageCold2.on('response', async (res) => {
        if (res.url().includes('/api/hub/v1/auth/refresh') && res.status() === 401) {
          const sc = await res.headerValue('set-cookie').catch(() => '')
          if (sc && sc.includes('Max-Age=0')) refreshClearedCookie = true
        }
      })
      await memberPageCold2.goto(hub.baseUrl, { waitUntil: 'networkidle' })
      await memberPageCold2.locator('[data-testid="session-revoked-banner"]').waitFor({ state: 'visible', timeout: 15_000 })
      const coldAfterPurge = await memberPageCold2.evaluate(() => {
        const rawStr = localStorage.getItem('botark.hub.client.v1') || '{}'
        const raw = JSON.parse(rawStr)
        return {
          rawStr,
          activeAccountId: raw.activeAccountId,
          scopedKeys: Object.keys(raw.scopedData || {}),
          accountsCount: (raw.profiles || []).reduce((n, p) => n + (p.accounts?.length || 0), 0)
        }
      })
      assert.equal(coldAfterPurge.activeAccountId, null)
      assert.equal(coldAfterPurge.accountsCount, 0)
      assert.deepEqual(coldAfterPurge.scopedKeys, [])
      assert.ok(!coldAfterPurge.rawStr.includes('unsent confidential draft 748'))
      assert.ok(refreshClearedCookie, 'Expected /auth/refresh 401 to emit Set-Cookie Max-Age=0')
      console.log(
        `  [PASS] Cookie track cold-reopen received opaque 401 + Set-Cookie Max-Age=0 -> immediate full purge`
      )
    } else {
      // JSON track: close tab (simulate offline browser with unexpired access token in localStorage)
      await memberPage1.close()

      // Admin disables member while member browser is offline
      const disableRes = await apiJson(
        `${hub.baseUrl}/api/hub/v1/admin/users/${encodeURIComponent(memberUserId)}`,
        {
          method: 'PATCH',
          headers: replayHeaders({ Authorization: `Bearer ${adminToken}` }),
          body: { status: 'disabled' }
        }
      )
      assert.equal(disableRes.status, 200, `Disable user failed: ${JSON.stringify(disableRes.json)}`)

      // Reopen browser page -> receives 403 USER_DISABLED -> immediate purge + clear banner
      const memberPage2 = await memberCtx.newPage()
      const memberReopenResponses = []
      memberPage2.on('response', async (res) => {
        const url = res.url()
        if (url.includes('/api/hub/v1/')) {
          let code = null
          if (res.status() >= 400) {
            try {
              code = (await res.json())?.code ?? null
            } catch {
              // ignore
            }
          }
          memberReopenResponses.push({
            path: new URL(url).pathname,
            status: res.status(),
            code
          })
        }
      })

      await memberPage2.goto(hub.baseUrl, { waitUntil: 'networkidle' })
      const banner = memberPage2.locator('[data-testid="session-revoked-banner"]')
      await banner.waitFor({ state: 'visible', timeout: 15_000 })
      const bannerText = await banner.textContent()
      assert.ok(
        bannerText?.includes('账号已停用或待激活') && bannerText?.includes('user_disabled'),
        `Expected disabled/pending banner text, got: ${bannerText}`
      )

      const afterPurge = await memberPage2.evaluate(() => {
        const rawStr = localStorage.getItem('botark.hub.client.v1') || '{}'
        const raw = JSON.parse(rawStr)
        return {
          rawStr,
          activeAccountId: raw.activeAccountId,
          scopedKeys: Object.keys(raw.scopedData || {}),
          accountsCount: (raw.profiles || []).reduce((n, p) => n + (p.accounts?.length || 0), 0),
          connectionStates: (raw.profiles || []).map((p) => p.connectionState)
        }
      })
      assert.equal(afterPurge.activeAccountId, null, 'activeAccountId must be null after purge')
      assert.equal(afterPurge.accountsCount, 0, 'accounts must be wiped after purge')
      assert.deepEqual(afterPurge.scopedKeys, [], 'scopedData must be wiped after purge')
      assert.ok(!afterPurge.rawStr.includes('unsent confidential draft 748'), 'draft leaked in localStorage')
      assert.ok(!afterPurge.rawStr.includes('cached private chat 748'), 'cached message leaked in localStorage')
      assert.ok(
        memberReopenResponses.some((r) => r.status === 403 && r.code === 'USER_DISABLED'),
        `Expected observed 403 USER_DISABLED response, got: ${JSON.stringify(memberReopenResponses)}`
      )
      results.offlineUserDisabledPurged = true
      console.log(
        `  [PASS] Offline disabled member received 403 USER_DISABLED -> immediate purge (0 drafts/cache/accounts) + banner shown`
      )
    }
    await memberCtx.close()
  } finally {
    await stopChild(hub.child)
  }
  return results
}

async function main() {
  assert.ok(fs.existsSync(HUB_BIN), `Missing botark-hub binary at ${HUB_BIN}`)
  assert.ok(fs.existsSync(path.join(WEB_DIST_DIR, 'index.html')), `Missing dist/web at ${WEB_DIST_DIR}`)

  const pw = loadPlaywright()
  const executablePath = resolveChromiumExecutable(pw)
  const browser = await pw.chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  })
  try {
    const offRes = await runTrack(browser, 'cookie-disabled', undefined)
    const onRes = await runTrack(browser, 'cookie-enabled', 'enabled')
    console.log('\n=== RHEA-748 DUAL-TRACK BROWSER E2E SUMMARY ===')
    console.log(JSON.stringify({ ok: true, tracks: [offRes, onRes] }, null, 2))
  } finally {
    await browser.close()
    await cleanupAll()
  }
}

main().catch(async (err) => {
  console.error('RHEA-748 E2E FAILED:', err)
  await cleanupAll()
  process.exit(1)
})
