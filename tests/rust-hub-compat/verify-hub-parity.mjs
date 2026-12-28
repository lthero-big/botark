#!/usr/bin/env node
/**
 * RHEA-630 Stage 1B — Backend-Agnostic Dual-Stack Hub Parity Verification Suite.
 *
 * Seamlessly targets EITHER TS Hub or Rust Hub via environment variables (or CLI flags):
 *   BOTARK_TARGET_HUB_URL        (required, e.g. http://127.0.0.1:<port>)
 *   BOTARK_TARGET_DATA_DIR       (required, path to encrypted 5-file data directory)
 *   BOTARK_TARGET_MASTER_KEY     (optional, enables full AES-256-GCM + HKDF TZ2B decryption & audit scan)
 *   BOTARK_TARGET_BOOTSTRAP_TOKEN (optional, enables POST /auth/register & cross-user IDOR tests)
 *   BOTARK_SEED_USERNAME         (default: lab_tester)
 *   BOTARK_SEED_PASSWORD         (required, synthetic test password)
 *   BOTARK_TARGET_HUB_ID         (optional, auto-discovered from /health)
 *
 * Covers all 5 verification categories:
 *   1. Contract Full Regression (health, auth, 24+ devices pagination/search/filter/revoke/archive,
 *      DM/group messages create/reply/edit/delete/search/cursor pull, 14-platform connectors +
 *      orthogonal 5-state bot availability, autonomous parallel friend delegation)
 *   2. Security Negative Regression (401 unauth/tampered/query-token, 403 cross-user/room IDOR,
 *      revoke -> access+refresh 401 + WS 4401, self-revoke 400, anti-replay nonce/timestamp/seq,
 *      non-loopback fail-closed & untrusted Origin 403, 422 secret rejection & audit sanitization)
 *   3. WebSocket Suite (single-use ticket consumption, live push, disconnect + cursor catch-up)
 *   4. Encrypted At-Rest Storage Check (0700 dir, 0600 files, botark-hub-enc-v1 + HKDF TZ2B, zero plaintext)
 *   5. Synthetic Migration & Rollback Verification (frozen vectors + backup -> restore -> fault -> rollback)
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createDecipheriv, hkdfSync, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALLOWED_AUDIT_ACTIONS,
  ALLOWED_AUDIT_REASONS
} from './lib/securityContract.mjs'
import { connectRfc6455WebSocket } from './lib/rfc6455Client.mjs'
import { resolveBotAvailability } from '../../src/shared/hub/botAvailability.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..', '..')
const VECTORS_PATH = resolve(__dirname, 'vectors', 'ts-baseline-vectors.json')
const LAB_SCRIPTS_DIR = resolve(REPO_ROOT, 'scripts', 'rust-hub-lab')

function parseConfig(argv) {
  const cfg = {
    hubUrl: (process.env.BOTARK_TARGET_HUB_URL || '').trim().replace(/\/+$/, ''),
    dataDir: (process.env.BOTARK_TARGET_DATA_DIR || '').trim(),
    masterKey: (process.env.BOTARK_TARGET_MASTER_KEY || process.env.BOTARK_HUB_MASTER_KEY || '').trim(),
    bootstrapToken: (
      process.env.BOTARK_TARGET_BOOTSTRAP_TOKEN ||
      process.env.BOTARK_HUB_BOOTSTRAP_TOKEN ||
      ''
    ).trim(),
    username: (process.env.BOTARK_SEED_USERNAME || 'lab_tester').trim(),
    password: process.env.BOTARK_SEED_PASSWORD || '',
    hubId: (process.env.BOTARK_TARGET_HUB_ID || '').trim(),
    binPath: (process.env.BOTARK_TARGET_BIN_PATH || process.env.BOTARK_RUST_HUB_BIN || '').trim(),
    reportPath: (process.env.BOTARK_PARITY_REPORT_PATH || '').trim()
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--hub-url' && argv[i + 1]) cfg.hubUrl = argv[++i].replace(/\/+$/, '')
    else if (a === '--data-dir' && argv[i + 1]) cfg.dataDir = argv[++i]
    else if (a === '--master-key' && argv[i + 1]) cfg.masterKey = argv[++i]
    else if (a === '--bootstrap-token' && argv[i + 1]) cfg.bootstrapToken = argv[++i]
    else if (a === '--username' && argv[i + 1]) cfg.username = argv[++i]
    else if (a === '--password' && argv[i + 1]) cfg.password = argv[++i]
    else if (a === '--hub-id' && argv[i + 1]) cfg.hubId = argv[++i]
    else if (a === '--bin-path' && argv[i + 1]) cfg.binPath = argv[++i]
    else if (a === '--report' && argv[i + 1]) cfg.reportPath = argv[++i]
  }
  assert.ok(cfg.hubUrl, 'BOTARK_TARGET_HUB_URL (or --hub-url) is required')
  assert.ok(cfg.dataDir, 'BOTARK_TARGET_DATA_DIR (or --data-dir) is required')
  assert.ok(cfg.password, 'BOTARK_SEED_PASSWORD (or --password) is required')
  return cfg
}

function makeMutatingHeaders(token, extra = {}) {
  return {
    'Content-Type': 'application/json',
    'X-Hub-Timestamp': String(extra.ts ?? Date.now()),
    'X-Hub-Nonce': extra.nonce ?? `parity_${Date.now()}_${randomUUID().slice(0, 12)}`,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(extra.clientSeq !== undefined ? { 'X-Hub-Client-Seq': String(extra.clientSeq) } : {}),
    ...(extra.idempotencyKey ? { 'Idempotency-Key': extra.idempotencyKey } : {}),
    ...(extra.origin ? { Origin: extra.origin } : {})
  }
}

async function httpJson(url, options = {}) {
  const res = await fetch(url, {
    method: options.method ?? 'GET',
    headers: options.headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {})
  })
  const text = await res.text()
  let body = {}
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    body = { raw: text }
  }
  return { status: res.status, headers: res.headers, body, rawText: text }
}

function toWsBase(httpBase) {
  const u = new URL(httpBase)
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
  return u.toString().replace(/\/+$/, '')
}

async function startGeminiLoopbackStub() {
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = Buffer.concat(chunks).toString('utf8')
    const url = req.url ?? '/'

    if (url.includes(':streamGenerateContent')) {
      const parsed = JSON.parse(body || '{}')
      const lastContent = parsed.contents?.[parsed.contents.length - 1]
      const prompt = lastContent?.parts?.[0]?.text ?? ''
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: `Parity Gemini Stub OK: ${prompt.slice(0, 60)}` }] },
              finishReason: 'STOP'
            }
          ]
        })}\n\n`
      )
      res.end()
      return
    }

    if (url.startsWith('/v1beta/models')) {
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

    res.writeHead(404)
    res.end('not found')
  })

  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address()
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.()
        server.close(r)
      })
  }
}

function decryptEnvelope(rawJson, keyBuffer) {
  const env = JSON.parse(rawJson)
  assert.equal(env.format, 'botark-hub-enc-v1')
  assert.equal(env.cipher, 'AES-256-GCM')
  const combined = Buffer.from(env.payload, 'base64')
  assert.ok(combined.length >= 28, 'encrypted payload shorter than 28 bytes')
  const iv = combined.subarray(0, 12)
  const tag = combined.subarray(combined.length - 16)
  const ct = combined.subarray(12, combined.length - 16)
  const dec = createDecipheriv('aes-256-gcm', keyBuffer, iv)
  dec.setAuthTag(tag)
  return JSON.parse(Buffer.concat([dec.update(ct), dec.final()]).toString('utf8'))
}

async function main() {
  const cfg = parseConfig(process.argv.slice(2))
  const results = []
  const secretsToCheckAbsentOnDisk = [cfg.password]

  async function runCase(category, id, title, fn) {
    const started = Date.now()
    try {
      const detail = await fn()
      const durationMs = Date.now() - started
      results.push({ category, id, title, status: 'PASS', durationMs, detail: detail ?? 'ok' })
      console.log(`[PASS] [${category}] ${id} ${title} (${durationMs}ms)${detail ? ` — ${detail}` : ''}`)
    } catch (err) {
      const durationMs = Date.now() - started
      const message = err?.message || String(err)
      results.push({ category, id, title, status: 'FAIL', durationMs, error: message })
      console.error(`[FAIL] [${category}] ${id} ${title} (${durationMs}ms) — ${message}`)
    }
  }

  const stub = await startGeminiLoopbackStub()
  const state = {
    hubId: cfg.hubId,
    mainLogin: null,
    secondaryLogin: null,
    user2Login: null,
    user2Username: `parity_u2_${randomUUID().slice(0, 6)}`,
    user2Password: `SynthU2Pass!${randomUUID().slice(0, 8)}`,
    dmConvId: null,
    groupConvId: null,
    shreddedSecretText: `ShreddedParityMarker_${randomUUID().slice(0, 10)}`,
    synthApiKey: `SYNTH_PARITY_GEMINI_KEY_${randomUUID().slice(0, 8)}`,
    enrolledConnectorId: null
  }
  secretsToCheckAbsentOnDisk.push(state.user2Password, state.synthApiKey, state.shreddedSecretText)

  try {
    // =========================================================================
    // CATEGORY 1: CONTRACT FULL REGRESSION
    // =========================================================================
    await runCase('1-contract', 'C1.1', 'Health & handshake contract (/health & /api/hub/v1/health)', async () => {
      const h1 = await httpJson(`${cfg.hubUrl}/health`)
      assert.equal(h1.status, 200, `GET /health returned ${h1.status}`)
      assert.equal(h1.body.ok, true)
      assert.ok(h1.body.hubId, 'missing hubId')
      assert.equal(h1.body.protocolVersion, 'hub-protocol/1.0')
      assert.ok(h1.body.minClientVersion, 'missing minClientVersion')
      assert.equal(h1.body.wsPath, '/api/hub/v1/ws')
      assert.equal(typeof h1.body.serverTimeMs, 'number')
      assert.equal(h1.body.auth?.enabled, true)
      state.inviteOnly = h1.body.auth?.registrationPolicy === 'invite_only'
      if (h1.body.runtime === 'rust') {
        assert.equal('stats' in h1.body, false, 'unauthenticated Rust /health must not leak stats')
        assert.ok(typeof h1.body.builtAt === 'string' && h1.body.builtAt.length > 0, 'missing builtAt')
        assert.ok(typeof h1.body.updatedAt === 'string' && h1.body.updatedAt.length > 0, 'missing updatedAt')
      } else {
        assert.ok(h1.body.stats && typeof h1.body.stats.deviceCount === 'number')
      }

      const h2 = await httpJson(`${cfg.hubUrl}/api/hub/v1/health?clientVersion=0.27.0`)
      assert.equal(h2.status, 200)
      assert.equal(h2.body.hubId, h1.body.hubId)
      assert.equal(h2.body.compatibility?.compatible, true)

      state.hubId = h1.body.hubId
      return `hubId=${state.hubId} proto=${h1.body.protocolVersion}`
    })

    await runCase('1-contract', 'C1.2', 'Auth lifecycle (register / login / me / refresh / logout)', async () => {
      // Login main synthetic user
      const login = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/login`, {
        method: 'POST',
        headers: makeMutatingHeaders(),
        body: {
          username: cfg.username,
          password: cfg.password,
          deviceName: 'Parity-Primary-Web',
          platform: 'web'
        }
      })
      assert.equal(login.status, 200, `login failed: ${login.status} ${login.rawText}`)
      assert.ok(login.body.accessToken && login.body.refreshToken && login.body.device?.deviceId)
      const ttlMs = login.body.device.accessExpiresAtMs - login.body.device.createdAtMs
      assert.ok(ttlMs > 0 && ttlMs <= 15 * 60 * 1000, `access TTL ${ttlMs}ms exceeds 15m`)
      assert.equal(login.rawText.includes(cfg.password), false, 'login response must not echo password')
      assert.equal(login.rawText.includes('passwordHash'), false, 'login response must not expose passwordHash')
      state.mainLogin = login.body
      secretsToCheckAbsentOnDisk.push(login.body.accessToken, login.body.refreshToken)

      // /auth/me
      const me = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/me`, {
        headers: { Authorization: `Bearer ${state.mainLogin.accessToken}` }
      })
      assert.equal(me.status, 200)
      assert.equal(me.body.user?.username, cfg.username)
      assert.equal(me.body.currentDevice?.deviceId, state.mainLogin.device.deviceId)

      // Authenticated /api/hub/v1/stats (Rust-First P1-4 moved stats off unauth /health)
      const statsRes = await httpJson(`${cfg.hubUrl}/api/hub/v1/stats`, {
        headers: { Authorization: `Bearer ${state.mainLogin.accessToken}` }
      })
      if (statsRes.status === 200) {
        assert.equal(typeof statsRes.body.stats?.deviceCount, 'number')
      }

      // Temp device for refresh rotation + logout verification
      const tempLogin = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/login`, {
        method: 'POST',
        headers: makeMutatingHeaders(),
        body: {
          username: cfg.username,
          password: cfg.password,
          deviceName: 'Parity-Refresh-Logout-Tmp',
          platform: 'linux'
        }
      })
      assert.equal(tempLogin.status, 200)
      const oldRefresh = tempLogin.body.refreshToken
      const refreshed = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/refresh`, {
        method: 'POST',
        headers: makeMutatingHeaders(),
        body: { refreshToken: oldRefresh, deviceId: tempLogin.body.device.deviceId }
      })
      assert.equal(refreshed.status, 200, `refresh failed: ${refreshed.status}`)
      assert.notEqual(refreshed.body.accessToken, tempLogin.body.accessToken)
      assert.notEqual(refreshed.body.refreshToken, oldRefresh)

      const loggedOut = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/logout`, {
        method: 'POST',
        headers: makeMutatingHeaders(refreshed.body.accessToken),
        body: {}
      })
      assert.equal(loggedOut.status, 200)
      assert.equal(loggedOut.body.loggedOut, true)

      const afterLogout = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/me`, {
        headers: { Authorization: `Bearer ${refreshed.body.accessToken}` }
      })
      assert.equal(afterLogout.status, 401)

      // Register secondary user (user2) for cross-user IDOR tests when bootstrapToken is supplied
      if (cfg.bootstrapToken) {
        let inviteToken
        if (state.inviteOnly) {
          const issued = await httpJson(`${cfg.hubUrl}/api/hub/v1/admin/invites`, {
            method: 'POST',
            headers: makeMutatingHeaders(state.mainLogin.accessToken),
            body: { maxUses: 1 }
          })
          assert.equal(issued.status, 201)
          inviteToken = issued.body.inviteToken
          assert.ok(inviteToken)
        }
        const reg = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/register`, {
          method: 'POST',
          headers: makeMutatingHeaders(inviteToken ? undefined : cfg.bootstrapToken),
          body: {
            inviteToken,
            username: state.user2Username,
            password: state.user2Password,
            displayName: 'Parity Secondary User'
          }
        })
        assert.equal(reg.status, 201, `register user2 failed: ${reg.status} ${reg.rawText}`)
        assert.equal(reg.rawText.includes('passwordHash'), false)

        const login2 = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/login`, {
          method: 'POST',
          headers: makeMutatingHeaders(),
          body: {
            username: state.user2Username,
            password: state.user2Password,
            deviceName: 'Parity-User2-Web',
            platform: 'web'
          }
        })
        assert.equal(login2.status, 200)
        state.user2Login = login2.body
        secretsToCheckAbsentOnDisk.push(login2.body.accessToken, login2.body.refreshToken)
      }

      return `ttlMs=${ttlMs}, user2=${state.user2Login ? 'registered' : 'skipped'}`
    })

    await runCase(
      '1-contract',
      'C1.3',
      '24+ devices pagination, search, status filter, revoke, archive & audit retention',
      async () => {
        const token = state.mainLogin.accessToken
        const platforms = ['web', 'android', 'ios', 'mac', 'windows', 'linux', 'cli']
        const createdDeviceIds = []
        for (let i = 1; i <= 24; i++) {
          const r = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/login`, {
            method: 'POST',
            headers: makeMutatingHeaders(),
            body: {
              username: cfg.username,
              password: cfg.password,
              deviceName: `Parity-Fleet-${String(i).padStart(2, '0')}`,
              platform: platforms[(i - 1) % platforms.length]
            }
          })
          assert.equal(r.status, 200, `device #${i} login failed: ${r.status}`)
          createdDeviceIds.push(r.body.device.deviceId)
          secretsToCheckAbsentOnDisk.push(r.body.accessToken, r.body.refreshToken)
        }

        // Page 1 & 2 disjoint pagination
        const p1 = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/devices?limit=10&offset=0`, {
          headers: { Authorization: `Bearer ${token}` }
        })
        assert.equal(p1.status, 200)
        assert.ok(p1.body.totalCount >= 24, `expected >= 24 devices, got ${p1.body.totalCount}`)
        assert.equal(p1.body.devices.length, 10)
        assert.equal(p1.body.hasMore, true)
        const auditBefore = p1.body.auditEntryCount
        assert.equal(typeof auditBefore, 'number')

        const p2 = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/devices?limit=10&offset=10`, {
          headers: { Authorization: `Bearer ${token}` }
        })
        assert.equal(p2.status, 200)
        const ids1 = new Set(p1.body.devices.map((d) => d.deviceId))
        for (const d of p2.body.devices) {
          assert.equal(ids1.has(d.deviceId), false, `duplicate device across pages: ${d.deviceId}`)
        }

        // Search q=
        const searchRes = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/auth/devices?q=${encodeURIComponent('Parity-Fleet-15')}`,
          { headers: { Authorization: `Bearer ${token}` } }
        )
        assert.equal(searchRes.status, 200)
        assert.ok(
          searchRes.body.devices.some((d) => d.deviceName === 'Parity-Fleet-15'),
          'search q=Parity-Fleet-15 did not match expected device'
        )

        // Status filter: current
        const currentOnly = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/devices?status=current`, {
          headers: { Authorization: `Bearer ${token}` }
        })
        assert.equal(currentOnly.status, 200)
        assert.equal(currentOnly.body.devices.length, 1)
        assert.equal(currentOnly.body.devices[0].isCurrent, true)

        // Revoke 3 remote fleet devices
        const toRevoke = createdDeviceIds.slice(-3)
        for (const devId of toRevoke) {
          const rev = await httpJson(
            `${cfg.hubUrl}/api/hub/v1/auth/devices/${encodeURIComponent(devId)}/revoke`,
            { method: 'POST', headers: makeMutatingHeaders(token), body: {} }
          )
          assert.equal(rev.status, 200)
        }

        const revokedList = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/devices?status=revoked`, {
          headers: { Authorization: `Bearer ${token}` }
        })
        assert.equal(revokedList.status, 200)
        assert.ok(revokedList.body.totalCount >= 3)

        // Single archive + batch archive-revoked + verify audit retention
        const archSingle = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/auth/devices/${encodeURIComponent(toRevoke[0])}/archive`,
          { method: 'POST', headers: makeMutatingHeaders(token), body: {} }
        )
        assert.equal(archSingle.status, 200)
        assert.ok(archSingle.body.auditEntryCount >= auditBefore, 'audit entries must never decrease on archive')

        const archBatch = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/devices/archive-revoked`, {
          method: 'POST',
          headers: makeMutatingHeaders(token),
          body: {}
        })
        assert.equal(archBatch.status, 200)
        assert.ok(archBatch.body.archivedCount >= 2)
        assert.ok(archBatch.body.auditEntryCount >= auditBefore)

        const withArchived = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/auth/devices?includeArchived=true&limit=200`,
          { headers: { Authorization: `Bearer ${token}` } }
        )
        assert.equal(withArchived.status, 200)
        assert.ok(withArchived.body.counts.archived >= 3)
        assert.ok(withArchived.body.auditEntryCount >= auditBefore)

        return `total=${p1.body.totalCount}, archived=${withArchived.body.counts.archived}, auditEntries=${withArchived.body.auditEntryCount}`
      }
    )

    await runCase(
      '1-contract',
      'C1.4',
      'DM & Group conversations, message post/reply/edit/delete/search & incremental cursor pull',
      async () => {
        const token = state.mainLogin.accessToken
        const userId = state.mainLogin.user.userId
        const accountId = state.mainLogin.user.accountId
        const displayName = state.mainLogin.user.displayName

        // Create DM
        const dmIdem = `parity-dm-${randomUUID()}`
        const dmRes = await httpJson(`${cfg.hubUrl}/api/hub/v1/conversations`, {
          method: 'POST',
          headers: makeMutatingHeaders(token, { idempotencyKey: dmIdem }),
          body: {
            kind: 'dm',
            title: 'Parity Synthetic DM',
            participants: [
              { participantId: userId, kind: 'human', role: 'owner', displayName },
              {
                participantId: `${state.hubId}::gemini::${accountId}::synth-gemini`,
                kind: 'bot',
                role: 'bot',
                displayName: 'Gemini (Synthetic Cloud)',
                platformId: 'gemini',
                accountId
              }
            ]
          }
        })
        assert.equal(dmRes.status, 201, `create DM failed: ${dmRes.status} ${dmRes.rawText}`)
        state.dmConvId = dmRes.body.data.conversationId

        // Idempotent duplicate creation returns 200 deduplicated=true
        const dmDup = await httpJson(`${cfg.hubUrl}/api/hub/v1/conversations`, {
          method: 'POST',
          headers: makeMutatingHeaders(token, { idempotencyKey: dmIdem }),
          body: {
            kind: 'dm',
            title: 'Parity Synthetic DM',
            participants: [
              { participantId: userId, kind: 'human', role: 'owner', displayName },
              {
                participantId: `${state.hubId}::gemini::${accountId}::synth-gemini`,
                kind: 'bot',
                role: 'bot',
                displayName: 'Gemini (Synthetic Cloud)',
                platformId: 'gemini',
                accountId
              }
            ]
          }
        })
        assert.equal(dmDup.status, 200)
        assert.equal(dmDup.body.deduplicated, true)

        // Create Group
        const grpRes = await httpJson(`${cfg.hubUrl}/api/hub/v1/conversations`, {
          method: 'POST',
          headers: makeMutatingHeaders(token),
          body: {
            kind: 'group',
            title: 'Parity Boardroom Group',
            participants: [
              { participantId: userId, kind: 'human', role: 'owner', displayName },
              {
                participantId: `${state.hubId}::gemini::${accountId}::synth-gemini`,
                kind: 'bot',
                role: 'bot',
                displayName: 'Gemini (Synthetic Cloud)',
                platformId: 'gemini',
                accountId
              },
              {
                participantId: `${state.hubId}::grok::${accountId}::synth-grok`,
                kind: 'bot',
                role: 'bot',
                displayName: 'Grok (Desktop Node · Pending Auth)',
                platformId: 'grok',
                accountId
              }
            ]
          }
        })
        assert.equal(grpRes.status, 201)
        state.groupConvId = grpRes.body.data.conversationId

        // Post -> Edit -> Conflict 409 -> Reply -> Delete/Shred -> Search -> Cursor Pull
        const msg1Idem = `parity-msg1-${randomUUID()}`
        const msg1 = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/messages`,
          {
            method: 'POST',
            headers: makeMutatingHeaders(token, { idempotencyKey: msg1Idem }),
            body: { text: 'Initial parity message Alpha' }
          }
        )
        assert.equal(msg1.status, 201)
        const msg1Id = msg1.body.data.messageId

        const editOk = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/messages/${encodeURIComponent(msg1Id)}`,
          {
            method: 'PATCH',
            headers: makeMutatingHeaders(token),
            body: { text: 'Edited parity message Alpha-SearchToken', expectedVersion: 1 }
          }
        )
        assert.equal(editOk.status, 200)
        assert.equal(editOk.body.data.version, 2)

        const editConflict = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/messages/${encodeURIComponent(msg1Id)}`,
          {
            method: 'PATCH',
            headers: makeMutatingHeaders(token),
            body: { text: 'Stale edit should fail', expectedVersion: 1 }
          }
        )
        assert.equal(editConflict.status, 409)
        assert.equal(editConflict.body.code, 'VERSION_CONFLICT')

        const replyMsg = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/messages`,
          {
            method: 'POST',
            headers: makeMutatingHeaders(token),
            body: { text: 'Reply linking to edited message', replyToMessageId: msg1Id }
          }
        )
        assert.equal(replyMsg.status, 201)
        assert.equal(replyMsg.body.data.replyToMessageId, msg1Id)

        const toDelete = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/messages`,
          {
            method: 'POST',
            headers: makeMutatingHeaders(token),
            body: { text: state.shreddedSecretText }
          }
        )
        assert.equal(toDelete.status, 201)
        const delRes = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/messages/${encodeURIComponent(toDelete.body.data.messageId)}`,
          {
            method: 'DELETE',
            headers: makeMutatingHeaders(token),
            body: { reason: 'parity-shred-check' }
          }
        )
        assert.equal(delRes.status, 200)

        // Snapshot & search verification
        const snap = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/snapshot`,
          { headers: { Authorization: `Bearer ${token}` } }
        )
        assert.equal(snap.status, 200)
        const matchesSearch = snap.body.messages.filter((m) => m.text.includes('Alpha-SearchToken'))
        assert.equal(matchesSearch.length, 1, 'edited message must be searchable in snapshot')
        const deletedItem = snap.body.messages.find((m) => m.messageId === toDelete.body.data.messageId)
        assert.equal(deletedItem?.status, 'deleted')
        assert.equal(deletedItem?.text, '', 'deleted message text must be physically shredded')

        // Incremental cursor pull
        const beforePull = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/events`,
          { headers: { Authorization: `Bearer ${token}` } }
        )
        assert.equal(beforePull.status, 200)
        const cursorBefore = beforePull.body.opaqueCursor
        assert.ok(cursorBefore.startsWith('cur_'))

        const deltaText = `Delta-Incremental-${randomUUID().slice(0, 8)}`
        const deltaPost = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/messages`,
          {
            method: 'POST',
            headers: makeMutatingHeaders(token),
            body: { text: deltaText }
          }
        )
        assert.equal(deltaPost.status, 201)

        const afterPull = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/events?afterCursor=${encodeURIComponent(cursorBefore)}`,
          { headers: { Authorization: `Bearer ${token}` } }
        )
        assert.equal(afterPull.status, 200)
        assert.equal(afterPull.body.events.length, 1, 'incremental cursor must return exactly 1 new event')
        assert.equal(afterPull.body.events[0].payload?.text, deltaText)

        // Ack cursor & check previews + global events
        const ackRes = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/cursor`,
          {
            method: 'POST',
            headers: makeMutatingHeaders(token),
            body: { lastAckedSeq: deltaPost.body.data.seq, lastReadSeq: deltaPost.body.data.seq }
          }
        )
        assert.equal(ackRes.status, 200)

        const globalEvs = await httpJson(`${cfg.hubUrl}/api/hub/v1/events`, {
          headers: { Authorization: `Bearer ${token}` }
        })
        assert.equal(globalEvs.status, 200)
        assert.ok(Array.isArray(globalEvs.body.events) && globalEvs.body.events.length >= 1)

        const previews = await httpJson(`${cfg.hubUrl}/api/hub/v1/conversations/previews`, {
          headers: { Authorization: `Bearer ${token}` }
        })
        assert.equal(previews.status, 200)
        assert.ok(previews.body.previews.some((p) => p.conversationId === state.dmConvId))
        assert.ok(previews.body.previews.some((p) => p.conversationId === state.groupConvId))

        return `dm=${state.dmConvId}, group=${state.groupConvId}, deltaEvents=1`
      }
    )

    await runCase(
      '1-contract',
      'C1.5',
      '14-platform connector catalog, T1 enroll/test/revoke, T2/T4 403 & orthogonal 5-state availability',
      async () => {
        const token = state.mainLogin.accessToken
        const catalog = await httpJson(`${cfg.hubUrl}/api/hub/v1/connectors/catalog`, {
          headers: { Authorization: `Bearer ${token}` }
        })
        assert.equal(catalog.status, 200)
        assert.equal(catalog.body.platforms?.length, 14, `expected 14 platforms, got ${catalog.body.platforms?.length}`)

        const byId = new Map(catalog.body.platforms.map((p) => [p.providerId, p]))
        for (const t1 of ['gemini', 'qwen', 'doubao']) {
          assert.equal(byId.get(t1)?.tier, 'T1')
          assert.equal(byId.get(t1)?.canEnrollInHub, true)
        }
        for (const t3 of ['hermes', 'ds-bot']) {
          assert.equal(byId.get(t3)?.tier, 'T3')
          assert.equal(byId.get(t3)?.canEnrollInHub, true)
        }
        for (const t2 of ['grok', 'dot', 'cue']) {
          assert.equal(byId.get(t2)?.tier, 'T2')
          assert.equal(byId.get(t2)?.canEnrollInHub, false)
        }
        for (const t4 of ['antigravity', 'meta-muse', 'gemini-web', 'hark', 'today', 'orca']) {
          assert.equal(byId.get(t4)?.tier, 'T4')
          assert.equal(byId.get(t4)?.canEnrollInHub, false)
        }

        // T4 & T2 enrollment hard-rejected with 403 LOCAL_NODE_ONLY
        for (const blocked of ['meta-muse', 'grok']) {
          const rej = await httpJson(`${cfg.hubUrl}/api/hub/v1/connectors`, {
            method: 'POST',
            headers: makeMutatingHeaders(token),
            body: { providerId: blocked, secret: { apiKey: 'SYNTH_REJECTED_KEY_1234' } }
          })
          assert.equal(rej.status, 403, `${blocked} must be rejected 403, got ${rej.status}`)
          assert.equal(rej.body.code, 'LOCAL_NODE_ONLY')
        }

        // Enroll T1 Gemini connector against loopback stub (with clientSeq=1 to also prime 64-wide bitmap!)
        const enroll = await httpJson(`${cfg.hubUrl}/api/hub/v1/connectors`, {
          method: 'POST',
          headers: makeMutatingHeaders(token, { clientSeq: 1 }),
          body: {
            providerId: 'gemini',
            botId: 'parity-gemini-live',
            displayName: 'Parity Gemini Loopback',
            secret: { apiKey: state.synthApiKey },
            config: { baseUrl: stub.baseUrl, model: 'gemini-2.5-flash' }
          }
        })
        assert.equal(enroll.status, 201, `T1 Gemini enroll failed: ${enroll.status} ${enroll.rawText}`)
        assert.equal(enroll.rawText.includes(state.synthApiKey), false, 'enroll response leaked apiKey')
        state.enrolledConnectorId = enroll.body.connector.connectorId

        // Test connectivity against loopback stub
        const tested = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/connectors/${encodeURIComponent(state.enrolledConnectorId)}/test`,
          { method: 'POST', headers: makeMutatingHeaders(token, { clientSeq: 2 }), body: {} }
        )
        assert.equal(tested.status, 200)
        assert.equal(tested.body.ok, true)
        assert.equal(tested.rawText.includes(state.synthApiKey), false)

        // List connectors (never exposes raw secret)
        const listRes = await httpJson(`${cfg.hubUrl}/api/hub/v1/connectors`, {
          headers: { Authorization: `Bearer ${token}` }
        })
        assert.equal(listRes.status, 200)
        assert.ok(listRes.body.connectors.some((c) => c.connectorId === state.enrolledConnectorId))
        assert.equal(listRes.rawText.includes(state.synthApiKey), false)

        // Check offline desktop execution node honesty
        const nodeCheck = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/execution-nodes/check?providerId=meta-muse`,
          { headers: { Authorization: `Bearer ${token}` } }
        )
        assert.equal(nodeCheck.status, 503)
        assert.equal(nodeCheck.body.code, 'EXECUTION_NODE_OFFLINE')

        // Verify orthogonal 5-state bot availability against frozen vectors
        const vectors = JSON.parse(readFileSync(VECTORS_PATH, 'utf8'))
        for (const v of vectors.botAvailabilityVectors) {
          const got = resolveBotAvailability(v.input)
          assert.equal(got.state, v.expected.state, `availability mismatch for ${v.name}`)
          assert.equal(got.effectiveLocality, v.expected.effectiveLocality)
          assert.equal(got.isAvailable, v.expected.isAvailable)
          assert.equal(got.localNodeIndependent, v.expected.localNodeIndependent)
        }

        // Also test enroll + revoke of a disposable connector to verify DELETE physical erasure
        const disp = await httpJson(`${cfg.hubUrl}/api/hub/v1/connectors`, {
          method: 'POST',
          headers: makeMutatingHeaders(token, { clientSeq: 3 }),
          body: {
            providerId: 'qwen',
            botId: 'parity-qwen-disposable',
            displayName: 'Parity Qwen Disposable',
            secret: { apiKey: 'SYNTH_DISPOSABLE_QWEN_KEY_001' },
            config: { region: 'cn', model: 'qwen-plus' }
          }
        })
        assert.equal(disp.status, 201)
        const delConn = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/connectors/${encodeURIComponent(disp.body.connector.connectorId)}`,
          { method: 'DELETE', headers: makeMutatingHeaders(token, { clientSeq: 4 }) }
        )
        assert.equal(delConn.status, 200)
        assert.equal(delConn.body.revoked, true)

        return `platforms=14, enrolled=${state.enrolledConnectorId}, availabilityVectors=${vectors.botAvailabilityVectors.length}`
      }
    )

    await runCase(
      '1-contract',
      'C1.6',
      'Autonomous parallel friend discovery & delegation (/api/hub/v1/friends/*)',
      async () => {
        const token = state.mainLogin.accessToken
        const discover = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/friends/discover?callerProviderId=dot&callerBotId=main-dot`,
          { headers: { Authorization: `Bearer ${token}` } }
        )
        assert.equal(discover.status, 200, `friends/discover failed: ${discover.status} ${discover.rawText}`)
        const friends = discover.body.friends ?? []
        assert.ok(friends.length >= 1, 'expected at least 1 discoverable friend bot')
        assert.equal(
          friends.some((f) => f.route?.botId === 'synth-isolated-bot'),
          false,
          'isolated_account bot MUST NOT be discoverable'
        )

        // Pick one cloud/online target (our enrolled live Gemini or partner Qwen) + one offline desktop target
        const onlineTarget =
          friends.find((f) => f.route?.botId === 'parity-gemini-live') ??
          friends.find((f) => f.route?.providerId === 'gemini' || f.route?.providerId === 'qwen') ??
          friends[0]
        const offlineTarget = friends.find(
          (f) => f.route?.providerId === 'meta-muse' || f.route?.providerId === 'grok'
        )

        const targets = [
          { targetRoute: onlineTarget.route, instruction: 'Summarize synthetic parity check' },
          ...(offlineTarget
            ? [{ targetRoute: offlineTarget.route, instruction: 'Run on offline node' }]
            : [])
        ]

        // Reject includesFullHistory=true fail-closed
        const fullHistRej = await httpJson(`${cfg.hubUrl}/api/hub/v1/friends/delegate-parallel`, {
          method: 'POST',
          headers: makeMutatingHeaders(token),
          body: {
            sourceConversationId: state.dmConvId,
            callerRoute: {
              hubId: state.hubId,
              providerId: 'dot',
              accountId: state.mainLogin.user.accountId,
              botId: 'main-dot'
            },
            instruction: 'Should be rejected for full history',
            includesFullHistory: true,
            targets: [targets[0]]
          }
        })
        assert.ok(
          fullHistRej.status >= 400 && fullHistRej.status < 500,
          `includesFullHistory=true must be rejected 4xx (got ${fullHistRej.status})`
        )

        // Execute parallel batch
        const batchRes = await httpJson(`${cfg.hubUrl}/api/hub/v1/friends/delegate-parallel`, {
          method: 'POST',
          headers: makeMutatingHeaders(token),
          body: {
            sourceConversationId: state.dmConvId,
            callerRoute: {
              hubId: state.hubId,
              providerId: 'dot',
              accountId: state.mainLogin.user.accountId,
              botId: 'main-dot'
            },
            instruction: 'Parallel synthetic friend consultation',
            targets,
            maxConcurrency: 2,
            defaultTimeoutMs: 10_000
          }
        })
        assert.equal(batchRes.status, 201, `delegate-parallel failed: ${batchRes.status} ${batchRes.rawText}`)
        const batchId = batchRes.body.batch?.batchId
        assert.ok(batchId, 'missing batchId in delegate-parallel response')
        assert.equal(batchRes.body.batch.tasks.length, targets.length)

        // Query batch status
        const statusRes = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/friends/batches/${encodeURIComponent(batchId)}`,
          { headers: { Authorization: `Bearer ${token}` } }
        )
        assert.equal(statusRes.status, 200)
        assert.equal(statusRes.body.batch.batchId, batchId)

        // If a task entered approval_required, verify human approval decision + task retry loop
        let retriedTaskId = null
        const approvalTask = (statusRes.body.batch.tasks ?? []).find(
          (t) => t.status === 'approval_required' && t.approvalId
        )
        if (approvalTask) {
          const approveRes = await httpJson(
            `${cfg.hubUrl}/api/hub/v1/approvals/${encodeURIComponent(approvalTask.approvalId)}/decide`,
            {
              method: 'POST',
              headers: makeMutatingHeaders(token),
              body: { decision: 'approved' }
            }
          )
          assert.equal(approveRes.status, 200, `approval decide failed: ${approveRes.status} ${approveRes.rawText}`)
          const retryRes = await httpJson(
            `${cfg.hubUrl}/api/hub/v1/friends/batches/${encodeURIComponent(batchId)}/tasks/${encodeURIComponent(approvalTask.taskId)}/retry`,
            {
              method: 'POST',
              headers: makeMutatingHeaders(token),
              body: {
                approvalId: approvalTask.approvalId,
                retryIdempotencyKey: `parity-retry-${randomUUID()}`
              }
            }
          )
          assert.equal(retryRes.status, 200, `task retry failed: ${retryRes.status} ${retryRes.rawText}`)
          retriedTaskId = approvalTask.taskId
        }

        // Verify cancel endpoint works cleanly
        const cancelRes = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/friends/batches/${encodeURIComponent(batchId)}/cancel`,
          { method: 'POST', headers: makeMutatingHeaders(token), body: { reason: 'parity-cleanup' } }
        )
        assert.equal(cancelRes.status, 200)

        return `friends=${friends.length}, batchId=${batchId}, tasks=${targets.length}, retried=${retriedTaskId ?? 'n/a'}, status=${cancelRes.body.batch?.status ?? statusRes.body.batch.status}`
      }
    )

    await runCase(
      '1-contract',
      'C1.7',
      'RHEA-662 live QA contract parity (groupMode/maxTurns, Bot 4-tuple anti-spoofing, G4 reply-scope)',
      async () => {
        const token = state.mainLogin.accessToken
        const userId = state.mainLogin.user.userId
        const accountId = state.mainLogin.user.accountId
        const botRoute = {
          hubId: state.hubId,
          providerId: 'gemini',
          accountId,
          botId: 'parity-gemini-live'
        }
        const botRouteKey = `${state.hubId}::gemini::${accountId}::parity-gemini-live`

        // 1. Group metadata persistence (`groupMode: manual`, `maxTurns: 12`) + invalid maxTurns 400
        const badGroup = await httpJson(`${cfg.hubUrl}/api/hub/v1/conversations`, {
          method: 'POST',
          headers: makeMutatingHeaders(token),
          body: { kind: 'group', title: 'Invalid Turns Group', maxTurns: 99, participants: [] }
        })
        assert.equal(badGroup.status, 400, `maxTurns=99 expected 400, got ${badGroup.status}`)
        assert.equal(badGroup.body.code, 'INVALID_INPUT')

        const grpRes = await httpJson(`${cfg.hubUrl}/api/hub/v1/conversations`, {
          method: 'POST',
          headers: makeMutatingHeaders(token),
          body: {
            kind: 'group',
            title: 'Parity RHEA-662 QA Group',
            groupMode: 'manual',
            maxTurns: 12,
            participants: [
              { participantId: userId, kind: 'human', role: 'owner', displayName: 'Parity Main' },
              {
                participantId: botRouteKey,
                kind: 'bot',
                role: 'bot',
                displayName: 'Parity Gemini Loopback',
                platformId: 'gemini',
                accountId,
                route: botRoute
              }
            ]
          }
        })
        assert.equal(grpRes.status, 201, `group create failed: ${grpRes.status} ${grpRes.rawText}`)
        assert.equal(grpRes.body.data.groupMode, 'manual')
        assert.equal(grpRes.body.data.maxTurns, 12)
        const qaGroupId = grpRes.body.data.conversationId

        // 2. External HTTP Bot-spoofing MUST be ignored (stored as human + ctx.actorId)
        const g2Res = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(qaGroupId)}/messages`,
          {
            method: 'POST',
            headers: makeMutatingHeaders(token),
            body: {
              text: 'G2: 请核验 23 * 29 = 667',
              authorKind: 'bot',
              authorId: botRouteKey,
              authorDisplayName: 'Spoofed Bot',
              authorRoute: botRoute,
              botAuthor: {
                authorId: botRouteKey,
                authorKind: 'bot',
                authorDisplayName: 'Spoofed Bot',
                authorRoute: botRoute
              }
            }
          }
        )
        assert.equal(g2Res.status, 201)
        assert.equal(g2Res.body.data.authorKind, 'human', 'external HTTP must NEVER spoof authorKind=bot')
        assert.equal(g2Res.body.data.authorId, userId, 'external HTTP must NEVER spoof authorId')
        const g2Id = g2Res.body.data.messageId

        // Intervening unanswered G3 + G4 explicitly replying to G2
        const g3Res = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(qaGroupId)}/messages`,
          {
            method: 'POST',
            headers: makeMutatingHeaders(token),
            body: { text: 'G3 未处理旧消息: 14 * 31 = 434' }
          }
        )
        assert.equal(g3Res.status, 201)

        const g4Res = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(qaGroupId)}/messages`,
          {
            method: 'POST',
            headers: makeMutatingHeaders(token),
            body: {
              text: 'G4: 只核验引用的 G2（667）',
              replyToMessageId: g2Id
            }
          }
        )
        assert.equal(g4Res.status, 201)
        const g4Id = g4Res.body.data.messageId

        // 3. Server-internal connector run writes back real Bot 4-tuple & accepts G4 messageId/replyToMessageId
        const runRes = await httpJson(`${cfg.hubUrl}/api/hub/v1/connector-runs`, {
          method: 'POST',
          headers: makeMutatingHeaders(token),
          body: {
            providerId: 'gemini',
            accountId,
            botId: 'parity-gemini-live',
            conversationId: qaGroupId,
            messageId: g4Id,
            replyToMessageId: g2Id,
            prompt: 'G4: 只核验引用的 G2（667）'
          }
        })
        assert.equal(runRes.status, 202, `connector-run failed: ${runRes.status} ${runRes.rawText}`)
        const botMsgId = runRes.body.messageId
        assert.ok(botMsgId, 'connector-run must persist a bot reply message')

        const snap = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(qaGroupId)}/snapshot`,
          { headers: { Authorization: `Bearer ${token}` } }
        )
        assert.equal(snap.status, 200)
        assert.equal(snap.body.conversation.groupMode, 'manual')
        assert.equal(snap.body.conversation.maxTurns, 12)
        const botMsg = (snap.body.messages ?? []).find((m) => m.messageId === botMsgId)
        assert.ok(botMsg, 'bot reply message missing in snapshot')
        assert.equal(botMsg.authorKind, 'bot')
        assert.equal(botMsg.authorId, botRouteKey)
        assert.ok(botMsg.authorDisplayName && botMsg.authorDisplayName.length > 0)
        assert.equal(botMsg.authorRoute?.botId, 'parity-gemini-live')
        assert.equal(botMsg.metadata?.completed, true)

        return `groupMode=manual/12, spoofBlocked=human, botTuple=${botMsg.authorKind}/${botMsg.authorRoute.botId}`
      }
    )

    // =========================================================================
    // CATEGORY 2: SECURITY NEGATIVE REGRESSION
    // =========================================================================
    await runCase('2-security', 'S2.1', 'Unauthenticated requests rejected with 401 UNAUTHORIZED', async () => {
      for (const path of ['/api/hub/v1/auth/me', '/api/hub/v1/conversations/previews', '/api/hub/v1/connectors']) {
        const res = await httpJson(`${cfg.hubUrl}${path}`)
        assert.equal(res.status, 401, `${path} expected 401, got ${res.status}`)
        assert.equal(res.body.code, 'UNAUTHORIZED')
      }
      return '3 protected endpoints -> 401 UNAUTHORIZED'
    })

    await runCase(
      '2-security',
      'S2.2',
      'Tampered/invalid token 401, refresh-token replay auto-revocation & URL query token ban',
      async () => {
        const tampered = `${state.mainLogin.accessToken.slice(0, -4)}XXXX`
        const resTampered = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/me`, {
          headers: { Authorization: `Bearer ${tampered}` }
        })
        assert.equal(resTampered.status, 401)
        assert.equal(resTampered.body.code, 'UNAUTHORIZED')

        // Refresh-token reuse detection must auto-revoke the device session
        const replayDev = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/login`, {
          method: 'POST',
          headers: makeMutatingHeaders(),
          body: {
            username: cfg.username,
            password: cfg.password,
            deviceName: 'Parity-Refresh-Replay-Probe',
            platform: 'cli'
          }
        })
        assert.equal(replayDev.status, 200)
        const r1 = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/refresh`, {
          method: 'POST',
          headers: makeMutatingHeaders(),
          body: { refreshToken: replayDev.body.refreshToken, deviceId: replayDev.body.device.deviceId }
        })
        assert.equal(r1.status, 200)
        secretsToCheckAbsentOnDisk.push(
          replayDev.body.accessToken,
          replayDev.body.refreshToken,
          r1.body.accessToken,
          r1.body.refreshToken
        )
        // Replaying old refreshToken -> 401 AND kills the newly rotated accessToken!
        const rReplay = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/refresh`, {
          method: 'POST',
          headers: makeMutatingHeaders(),
          body: { refreshToken: replayDev.body.refreshToken, deviceId: replayDev.body.device.deviceId }
        })
        assert.equal(rReplay.status, 401)
        const rotatedAccessAfterReplay = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/me`, {
          headers: { Authorization: `Bearer ${r1.body.accessToken}` }
        })
        assert.equal(rotatedAccessAfterReplay.status, 401, 'refresh replay must revoke active session')

        const resQueryToken = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/me?token=forbidden_query_tok`)
        assert.equal(resQueryToken.status, 401)
        assert.equal(resQueryToken.body.code, 'URL_TOKEN_FORBIDDEN')

        const resQueryTicket = await httpJson(`${cfg.hubUrl}/api/hub/v1/health?ws_ticket=forbidden_ticket`)
        assert.equal(resQueryTicket.status, 401)
        assert.equal(resQueryTicket.body.code, 'URL_TOKEN_FORBIDDEN')

        return 'tampered=401, refreshReplayAutoRevoke=401, ?token=401 URL_TOKEN_FORBIDDEN, ?ws_ticket=401 URL_TOKEN_FORBIDDEN'
      }
    )

    await runCase(
      '2-security',
      'S2.3',
      'Cross-user / cross-conversation IDOR rejected with 403 FORBIDDEN',
      async () => {
        assert.ok(state.user2Login, 'user2 login required for cross-user IDOR test (pass BOTARK_TARGET_BOOTSTRAP_TOKEN)')
        const u2Token = state.user2Login.accessToken

        // User 2 tries to read User 1's conversation snapshot
        const snapIdor = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/snapshot`,
          { headers: { Authorization: `Bearer ${u2Token}` } }
        )
        assert.equal(snapIdor.status, 403, `cross-user snapshot expected 403, got ${snapIdor.status}`)

        // User 2 tries to post to User 1's conversation
        const postIdor = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/messages`,
          {
            method: 'POST',
            headers: makeMutatingHeaders(u2Token),
            body: { text: 'Unauthorized cross-user message' }
          }
        )
        assert.equal(postIdor.status, 403, `cross-user post expected 403, got ${postIdor.status}`)

        // User 2 tries to revoke User 1's device
        const revIdor = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/auth/devices/${encodeURIComponent(state.mainLogin.device.deviceId)}/revoke`,
          { method: 'POST', headers: makeMutatingHeaders(u2Token), body: {} }
        )
        assert.equal(revIdor.status, 403, `cross-user device revoke expected 403, got ${revIdor.status}`)

        return 'snapshot=403, post=403, deviceRevoke=403'
      }
    )

    await runCase(
      '2-security',
      'S2.4',
      'Remote device revocation -> Access 401 + Refresh 401 + live WS instant close 4401',
      async () => {
        const victim = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/login`, {
          method: 'POST',
          headers: makeMutatingHeaders(),
          body: {
            username: cfg.username,
            password: cfg.password,
            deviceName: 'Parity-Revoke-Victim',
            platform: 'android'
          }
        })
        assert.equal(victim.status, 200)
        const vToken = victim.body.accessToken
        const vRefresh = victim.body.refreshToken
        const vDeviceId = victim.body.device.deviceId
        secretsToCheckAbsentOnDisk.push(vToken, vRefresh)

        const tRes = await httpJson(`${cfg.hubUrl}/api/hub/v1/ws/tickets`, {
          method: 'POST',
          headers: makeMutatingHeaders(vToken),
          body: {}
        })
        assert.equal(tRes.status, 201)

        const ws = await connectRfc6455WebSocket(
          `${toWsBase(cfg.hubUrl)}/api/hub/v1/ws?conversationId=${encodeURIComponent(state.dmConvId)}`,
          {
            headers: { Origin: cfg.hubUrl },
            protocols: ['botark-hub-v1', `botark-ticket.${tRes.body.ticket}`]
          }
        )
        await ws.waitForMessage((m) => m.type === 'ws.ready')
        await ws.waitForMessage((m) => m.type === 'subscribed')

        // Main device revokes victim device
        const rev = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/auth/devices/${encodeURIComponent(vDeviceId)}/revoke`,
          { method: 'POST', headers: makeMutatingHeaders(state.mainLogin.accessToken), body: {} }
        )
        assert.equal(rev.status, 200)

        const revFrame = await ws.waitForMessage((m) => m.type === 'session.revoked')
        assert.equal(revFrame.reason, 'device_revoked')
        const closed = await ws.closedPromise
        assert.equal(closed.code, 4401, `expected WS close code 4401, got ${closed.code}`)

        const accessAfter = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/me`, {
          headers: { Authorization: `Bearer ${vToken}` }
        })
        assert.equal(accessAfter.status, 401, 'revoked access token must return 401')

        const refreshAfter = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/refresh`, {
          method: 'POST',
          headers: makeMutatingHeaders(),
          body: { refreshToken: vRefresh, deviceId: vDeviceId }
        })
        assert.equal(refreshAfter.status, 401, 'revoked refresh token must return 401')

        return 'access=401, refresh=401, ws=session.revoked+4401'
      }
    )

    await runCase(
      '2-security',
      'S2.5',
      'Self-revoke guard blocks revoking current session device (400 CANNOT_REVOKE_CURRENT_DEVICE)',
      async () => {
        const res = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/auth/devices/${encodeURIComponent(state.mainLogin.device.deviceId)}/revoke`,
          { method: 'POST', headers: makeMutatingHeaders(state.mainLogin.accessToken), body: {} }
        )
        assert.equal(res.status, 400)
        assert.equal(res.body.code, 'CANNOT_REVOKE_CURRENT_DEVICE')
        return '400 CANNOT_REVOKE_CURRENT_DEVICE'
      }
    )

    await runCase(
      '2-security',
      'S2.6',
      'Anti-replay guard (missing headers, duplicate nonce, stale timestamp, duplicate clientSeq)',
      async () => {
        const token = state.mainLogin.accessToken

        // 1. Missing replay headers
        const noHeaders = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/messages`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: { text: 'Missing replay headers' }
          }
        )
        assert.equal(noHeaders.status, 401)

        // 2. Duplicate nonce replay
        const dupNonce = `parity_dup_${Date.now()}_${randomUUID().slice(0, 8)}`
        const first = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/messages`,
          {
            method: 'POST',
            headers: makeMutatingHeaders(token, { nonce: dupNonce }),
            body: { text: 'First nonce use' }
          }
        )
        assert.equal(first.status, 201)

        const second = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/messages`,
          {
            method: 'POST',
            headers: makeMutatingHeaders(token, { nonce: dupNonce }),
            body: { text: 'Replayed nonce' }
          }
        )
        assert.equal(second.status, 401, `duplicate nonce expected 401, got ${second.status}`)

        // 3. Stale timestamp (> 60s skew on connector route AND > 5m skew on core route)
        const staleConnector = await httpJson(`${cfg.hubUrl}/api/hub/v1/connectors`, {
          method: 'POST',
          headers: makeMutatingHeaders(token, { ts: Date.now() - 120_000 }),
          body: { providerId: 'gemini', secret: { apiKey: 'SYNTH_STALE_TS_KEY_001' } }
        })
        assert.equal(staleConnector.status, 401, `stale 120s timestamp expected 401, got ${staleConnector.status}`)

        // 4. Duplicate X-Hub-Client-Seq (seq=1 already consumed in C1.5)
        const dupSeq = await httpJson(`${cfg.hubUrl}/api/hub/v1/connectors`, {
          method: 'POST',
          headers: makeMutatingHeaders(token, { clientSeq: 1 }),
          body: { providerId: 'gemini', secret: { apiKey: 'SYNTH_DUP_SEQ_KEY_001' } }
        })
        assert.equal(dupSeq.status, 401, `duplicate clientSeq=1 expected 401, got ${dupSeq.status}`)

        return 'missing=401, dupNonce=401, staleTs(120s)=401, dupClientSeq=401'
      }
    )

    await runCase(
      '2-security',
      'S2.7',
      'Non-loopback bind fail-closed guard (real Rust binary) & untrusted Origin 403 (HTTP CORS + WS upgrade)',
      async () => {
        // Real Rust binary fail-closed check: default bind_policy=loopback must reject non-loopback hosts
        let bindCheckLabel = 'bindGuard=cargo_rhea_697_network'
        if (cfg.binPath && existsSync(cfg.binPath)) {
          for (const badHost of ['0.0.0.0', '192.168.1.10']) {
            let blocked = false
            let stderrText = ''
            try {
              execFileSync(cfg.binPath, ['serve', '--host', badHost, '--port', '0'], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
                timeout: 5000
              })
            } catch (err) {
              blocked = true
              stderrText = String(err?.stderr ?? err?.message ?? '')
            }
            assert.equal(blocked, true, `botark-hub serve --host ${badHost} MUST fail closed`)
            assert.match(
              stderrText,
              /FATAL|loopback|bind/i,
              `unexpected stderr when rejecting --host ${badHost}: ${stderrText}`
            )
          }
          bindCheckLabel = 'bindGuard=rust_bin_fail_closed(0.0.0.0,192.168.1.10)'
        }

        // Untrusted Origin preflight -> 403
        const evilCors = await httpJson(`${cfg.hubUrl}/api/hub/v1/health`, {
          method: 'OPTIONS',
          headers: { Origin: 'https://evil-attacker.example.invalid' }
        })
        assert.equal(evilCors.status, 403, `evil CORS preflight expected 403, got ${evilCors.status}`)

        // Untrusted Origin WS upgrade -> 403
        let wsRejectedStatus = 0
        try {
          await connectRfc6455WebSocket(`${toWsBase(cfg.hubUrl)}/api/hub/v1/ws`, {
            headers: {
              Origin: 'https://evil-attacker.example.invalid',
              Authorization: `Bearer ${state.mainLogin.accessToken}`
            }
          })
        } catch (err) {
          wsRejectedStatus = err?.statusCode ?? 0
        }
        assert.equal(wsRejectedStatus, 403, `evil WS Origin expected 403, got ${wsRejectedStatus}`)

        return `${bindCheckLabel}, corsEvilOrigin=403, wsEvilOrigin=403`
      }
    )

    await runCase(
      '2-security',
      'S2.8',
      'Secret guard (422 SECRET_REJECTED) & response/audit log allowlist sanitization',
      async () => {
        const token = state.mainLogin.accessToken
        const secretPayloads = [
          'leak probe sk-1234567890abcdefghijklmnop',
          'cookie leak SAPISID=syntheticcookievalue123456',
          '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEF'
        ]
        for (const payload of secretPayloads) {
          const r = await httpJson(
            `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/messages`,
            {
              method: 'POST',
              headers: makeMutatingHeaders(token),
              body: { text: payload }
            }
          )
          assert.equal(r.status, 422, `secret payload expected 422, got ${r.status}`)
          assert.equal(r.body.code, 'SECRET_REJECTED')
        }

        // If masterKey is provided, audit the decrypted security-state.json auditLog strictly
        let verifiedAuditCount = 0
        if (cfg.masterKey) {
          const secRaw = readFileSync(join(cfg.dataDir, 'security-state.json'), 'utf8')
          const secPlain = decryptEnvelope(secRaw, Buffer.from(cfg.masterKey, 'base64url'))
          const allowedActions = new Set([
            ...ALLOWED_AUDIT_ACTIONS,
            'user.created', 'user.updated', 'user.force_logout', 'user.password_changed',
            'admin.read', 'admin.access_denied', 'invite.created', 'invite.consumed',
            'invite.rejected', 'admin.bootstrap_completed', 'user.disabled', 'user.enabled',
            'user.role_changed', 'user.password_reset', 'invite.revoked', 'bootstrap.issued', 'bootstrap.failed', 'policy.updated',
            // Rust-First Stage 2/3 strictly allowlisted audit actions (RHEA-678 / RHEA-679 / RHEA-685 / RHEA-700)
            'attachment.uploaded',
            'attachment.read',
            'workspace.op_authorized',
            'workspace.op_denied',
            'connector.enrolled',
            'connector.updated',
            'connector.tested',
            'connector.revoked',
            'conversation.updated',
            'conversation.deleted',
            'friends.updated',
            'bot_group.updated',
            'collab.run_created',
            'collab.run_cancelled',
            'collab.run_revoked',
            'collab.thread_created',
            'collab.thread_archived',
            'collab.thread_reopened'
          ])
          const allowedReasons = new Set([...ALLOWED_AUDIT_REASONS, 'UNKNOWN_DENY', 'ADMIN_REQUIRED',
            'USER_DISABLED', 'ACCOUNT_PENDING', 'MUST_CHANGE_PASSWORD', 'INVITATION_REQUIRED',
            'INVITE_INVALID', 'INVITE_EXPIRED', 'INVITE_EXHAUSTED', 'INVITE_REVOKED',
            'BOOTSTRAP_INVALID', 'BOOTSTRAP_ALREADY_DONE', 'LAST_ADMIN', 'LAST_LOGIN_METHOD'])
          const auditJson = JSON.stringify(secPlain.auditLog)
          for (const s of ['sk-1234567890abcdefghijklmnop', 'SAPISID=', cfg.password, state.synthApiKey]) {
            assert.equal(auditJson.includes(s), false, `audit log leaked sensitive string: ${s.slice(0, 8)}`)
          }
          for (const entry of secPlain.auditLog) {
            assert.ok(allowedActions.has(entry.action), `non-allowlisted audit action: ${entry.action}`)
            assert.ok(allowedReasons.has(entry.reasonCode), `non-allowlisted audit reason: ${entry.reasonCode}`)
          }
          verifiedAuditCount = secPlain.auditLog.length
        }

        return `secretPayloadsBlocked=3, verifiedAuditEntries=${verifiedAuditCount}`
      }
    )

    // =========================================================================
    // CATEGORY 3: WEBSOCKET SUITE
    // =========================================================================
    await runCase(
      '3-websocket',
      'W3.1',
      'WS single-use ticket consumption (first upgrade succeeds, replay rejected 401)',
      async () => {
        const token = state.mainLogin.accessToken
        const tRes = await httpJson(`${cfg.hubUrl}/api/hub/v1/ws/tickets`, {
          method: 'POST',
          headers: makeMutatingHeaders(token),
          body: {}
        })
        assert.equal(tRes.status, 201)
        const ticket = tRes.body.ticket
        assert.ok(ticket.startsWith('hubwst_'))

        const ws1 = await connectRfc6455WebSocket(`${toWsBase(cfg.hubUrl)}/api/hub/v1/ws`, {
          headers: { Origin: cfg.hubUrl },
          protocols: ['botark-hub-v1', `botark-ticket.${ticket}`]
        })
        const ready = await ws1.waitForMessage((m) => m.type === 'ws.ready')
        assert.equal(ready.hubId, state.hubId)

        // Reuse the SAME ticket -> MUST fail with HTTP 401
        let replayStatus = 0
        try {
          await connectRfc6455WebSocket(`${toWsBase(cfg.hubUrl)}/api/hub/v1/ws`, {
            headers: { Origin: cfg.hubUrl },
            protocols: ['botark-hub-v1', `botark-ticket.${ticket}`]
          })
        } catch (err) {
          replayStatus = err?.statusCode ?? 0
        }
        assert.equal(replayStatus, 401, `reused WS ticket expected 401, got ${replayStatus}`)
        ws1.close(1000, 'done')
        await ws1.closedPromise

        return 'firstUse=101+ws.ready, replayUse=401'
      }
    )

    await runCase(
      '3-websocket',
      'W3.2',
      'WS real-time push & disconnect + cursor reconnect catch-up (zero loss, zero duplicates)',
      async () => {
        // Login a second active device for real-time receiver
        const recvLogin = await httpJson(`${cfg.hubUrl}/api/hub/v1/auth/login`, {
          method: 'POST',
          headers: makeMutatingHeaders(),
          body: {
            username: cfg.username,
            password: cfg.password,
            deviceName: 'Parity-WS-Receiver',
            platform: 'ios'
          }
        })
        assert.equal(recvLogin.status, 200)
        const recvToken = recvLogin.body.accessToken
        secretsToCheckAbsentOnDisk.push(recvToken, recvLogin.body.refreshToken)

        const ticket1 = await httpJson(`${cfg.hubUrl}/api/hub/v1/ws/tickets`, {
          method: 'POST',
          headers: makeMutatingHeaders(recvToken),
          body: {}
        })
        assert.equal(ticket1.status, 201)

        const ws1 = await connectRfc6455WebSocket(
          `${toWsBase(cfg.hubUrl)}/api/hub/v1/ws?conversationId=${encodeURIComponent(state.dmConvId)}`,
          {
            headers: { Origin: cfg.hubUrl },
            protocols: ['botark-hub-v1', `botark-ticket.${ticket1.body.ticket}`]
          }
        )
        await ws1.waitForMessage((m) => m.type === 'ws.ready')
        await ws1.waitForMessage((m) => m.type === 'subscribed')

        // Live push test
        const liveText = `[ws-live-push] ${randomUUID().slice(0, 8)}`
        const postLive = await httpJson(
          `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/messages`,
          {
            method: 'POST',
            headers: makeMutatingHeaders(state.mainLogin.accessToken),
            body: { text: liveText }
          }
        )
        assert.equal(postLive.status, 201)

        const liveFrame = await ws1.waitForMessage(
          (m) => m.type === 'event' && m.event?.payload?.text === liveText
        )
        const cursorBeforeDisconnect = liveFrame.opaqueCursor
        assert.ok(cursorBeforeDisconnect && cursorBeforeDisconnect.startsWith('cur_'))

        // Disconnect receiver cleanly
        ws1.close(1000, 'simulate_offline')
        await ws1.closedPromise

        // While receiver is offline, sender posts 3 ordered messages
        const missedTexts = [
          `[ws-catchup-1] ${randomUUID().slice(0, 8)}`,
          `[ws-catchup-2] ${randomUUID().slice(0, 8)}`,
          `[ws-catchup-3] ${randomUUID().slice(0, 8)}`
        ]
        for (const text of missedTexts) {
          const p = await httpJson(
            `${cfg.hubUrl}/api/hub/v1/conversations/${encodeURIComponent(state.dmConvId)}/messages`,
            {
              method: 'POST',
              headers: makeMutatingHeaders(state.mainLogin.accessToken),
              body: { text }
            }
          )
          assert.equal(p.status, 201)
        }

        // Reconnect with fresh ticket + afterCursor
        const ticket2 = await httpJson(`${cfg.hubUrl}/api/hub/v1/ws/tickets`, {
          method: 'POST',
          headers: makeMutatingHeaders(recvToken),
          body: {}
        })
        assert.equal(ticket2.status, 201)

        const ws2 = await connectRfc6455WebSocket(
          `${toWsBase(cfg.hubUrl)}/api/hub/v1/ws?conversationId=${encodeURIComponent(state.dmConvId)}&afterCursor=${encodeURIComponent(cursorBeforeDisconnect)}`,
          {
            headers: { Origin: cfg.hubUrl },
            protocols: ['botark-hub-v1', `botark-ticket.${ticket2.body.ticket}`]
          }
        )
        await ws2.waitForMessage((m) => m.type === 'ws.ready')
        const sub2 = await ws2.waitForMessage((m) => m.type === 'subscribed')
        assert.equal(sub2.replayedCount, 3, `expected exact 3 replayed missed events, got ${sub2.replayedCount}`)

        const replayedTexts = ws2.messages
          .filter((m) => m.type === 'event' && m.event?.type === 'message.created')
          .map((m) => m.event.payload?.text)
        assert.deepEqual(replayedTexts, missedTexts, 'replayed messages must match missed texts in exact order with 0 duplicates')

        ws2.close(1000, 'done')
        await ws2.closedPromise

        return 'livePush=1, reconnectCatchup=3/3 (0 loss, 0 dup)'
      }
    )

    // =========================================================================
    // CATEGORY 4: ENCRYPTED AT-REST STORAGE CHECK
    // =========================================================================
    await runCase(
      '4-storage',
      'E4.1',
      'Data directory 0700, all 5 state files 0600, botark-hub-enc-v1 & HKDF TZ2B decryption, zero plaintext leaks',
      async () => {
        assert.ok(existsSync(cfg.dataDir), `data dir missing: ${cfg.dataDir}`)
        const dirMode = statSync(cfg.dataDir).mode & 0o777
        assert.equal(dirMode, 0o700, `data dir mode must be 0700 (got ${dirMode.toString(8)})`)

        const requiredFiles = [
          'users-state.json',
          'security-state.json',
          'event-log.json',
          'content-slots.json',
          'connectors-vault.json'
        ]

        const masterBuf = cfg.masterKey ? Buffer.from(cfg.masterKey, 'base64url') : null
        const vaultBuf =
          masterBuf && state.hubId
            ? Buffer.from(
                hkdfSync(
                  'sha256',
                  masterBuf,
                  Buffer.from(state.hubId, 'utf8'),
                  Buffer.from('botark-tz2b-vault-v1', 'utf8'),
                  32
                )
              )
            : null

        for (const fname of requiredFiles) {
          const full = join(cfg.dataDir, fname)
          assert.ok(existsSync(full), `missing required encrypted state file: ${fname}`)
          const mode = statSync(full).mode & 0o777
          assert.equal(mode, 0o600, `${fname} mode must be 0600 (got ${mode.toString(8)})`)

          const raw = readFileSync(full, 'utf8')
          const env = JSON.parse(raw)
          assert.equal(env.format, 'botark-hub-enc-v1', `${fname} missing botark-hub-enc-v1`)
          assert.equal(env.cipher, 'AES-256-GCM', `${fname} missing AES-256-GCM`)
          assert.ok(Buffer.from(env.payload, 'base64').length >= 28, `${fname} truncated payload`)

          if (masterBuf && vaultBuf) {
            const plain = decryptEnvelope(raw, fname === 'connectors-vault.json' ? vaultBuf : masterBuf)
            assert.equal(plain.schemaVersion, state.inviteOnly && fname === 'users-state.json' ? 2 : 1, `${fname} unexpected schemaVersion`)
            if (fname === 'content-slots.json') {
              assert.equal(
                JSON.stringify(plain).includes(state.shreddedSecretText),
                false,
                'shredded message still exists inside decrypted content-slots.json'
              )
            }
          }
        }

        // Full directory scan confirming ZERO plaintext passwords / tokens / API keys on disk
        const allFiles = readdirSync(cfg.dataDir)
        for (const entry of allFiles) {
          const full = join(cfg.dataDir, entry)
          if (!statSync(full).isFile()) continue
          const raw = readFileSync(full, 'utf8')
          for (const secret of secretsToCheckAbsentOnDisk) {
            if (!secret) continue
            assert.equal(
              raw.includes(secret),
              false,
              `PLAINTEXT SECRET LEAKED on disk in ${entry}!`
            )
          }
        }

        return `dir=0700, files=5/5@0600, decrypted=${Boolean(masterBuf)}, scannedSecrets=${secretsToCheckAbsentOnDisk.length} (0 leaks)`
      }
    )

    // =========================================================================
    // CATEGORY 5: SYNTHETIC MIGRATION & ROLLBACK VERIFICATION
    // =========================================================================
    await runCase(
      '5-migration',
      'M5.1',
      'Frozen baseline vector 5-file decryption & count parity check',
      async () => {
        const vectors = JSON.parse(readFileSync(VECTORS_PATH, 'utf8'))
        const snap = vectors.fiveFileSyntheticSnapshot
        const mKey = Buffer.from(vectors.crypto.masterKeyBase64Url, 'base64url')
        const vKey = Buffer.from(vectors.crypto.hkdfTz2b.expectedVaultMasterKeyBase64Url, 'base64url')

        const derivedVaultKey = Buffer.from(
          hkdfSync(
            'sha256',
            mKey,
            Buffer.from(vectors.hubId, 'utf8'),
            Buffer.from('botark-tz2b-vault-v1', 'utf8'),
            32
          )
        )
        assert.equal(derivedVaultKey.equals(vKey), true, 'HKDF TZ2B key derivation mismatch')

        const users = decryptEnvelope(snap.files['users-state.json'], mKey)
        const sec = decryptEnvelope(snap.files['security-state.json'], mKey)
        const evLog = decryptEnvelope(snap.files['event-log.json'], mKey)
        const slots = decryptEnvelope(snap.files['content-slots.json'], mKey)
        const vault = decryptEnvelope(snap.files['connectors-vault.json'], vKey)

        assert.equal(users.users.length, snap.expectedSummary.userCount)
        assert.equal(sec.devices.length, snap.expectedSummary.totalDeviceCount)
        assert.equal(sec.auditLog.length, snap.expectedSummary.auditEntryCount)
        assert.equal(evLog.conversations.length, snap.expectedSummary.conversationCount)
        assert.equal(Object.keys(slots.slots).length, snap.expectedSummary.contentSlotCount)
        assert.equal(vault.records.length, snap.expectedSummary.connectorRecordCount)

        return `users=${users.users.length}, devices=${sec.devices.length}, connectors=${vault.records.length}, audit=${sec.auditLog.length}`
      }
    )

    await runCase(
      '5-migration',
      'M5.2',
      'Backup -> Restore -> Simulated Corruption -> Rollback Drill (zero data/audit loss + live TS path guard)',
      async () => {
        const drillTmp = mkdtempSync(join(tmpdir(), 'botark-parity-rollback-'))
        chmodSync(drillTmp, 0o700)
        try {
          // 1. Run rollback-drill.sh against the live target data directory (read-only source!)
          const drillEnv = {
            ...process.env,
            ...(cfg.masterKey ? { BOTARK_HUB_MASTER_KEY: cfg.masterKey } : {}),
            ...(state.hubId ? { BOTARK_HUB_ID: state.hubId } : {})
          }
          const outTarget = execFileSync(
            'bash',
            [
              join(LAB_SCRIPTS_DIR, 'rollback-drill.sh'),
              '--source-dir',
              cfg.dataDir,
              '--work-dir',
              join(drillTmp, 'target-drill'),
              '--hub-id',
              state.hubId,
              '--skip-ts-probe'
            ],
            { env: drillEnv, encoding: 'utf8' }
          )
          assert.ok(
            outTarget.includes('ALL ROLLBACK DRILL CHECKS PASSED'),
            `rollback-drill.sh failed on target data dir:\n${outTarget}`
          )

          // 2. Run rollback-drill.sh against materialized frozen vector 5-file snapshot
          const vectors = JSON.parse(readFileSync(VECTORS_PATH, 'utf8'))
          const vecDir = join(drillTmp, 'frozen-vec-src')
          mkdirSync(vecDir, { recursive: true, mode: 0o700 })
          for (const [fname, content] of Object.entries(vectors.fiveFileSyntheticSnapshot.files)) {
            writeFileSync(join(vecDir, fname), content, { mode: 0o600 })
          }
          const outVec = execFileSync(
            'bash',
            [
              join(LAB_SCRIPTS_DIR, 'rollback-drill.sh'),
              '--source-dir',
              vecDir,
              '--work-dir',
              join(drillTmp, 'vec-drill'),
              '--hub-id',
              vectors.hubId,
              '--skip-ts-probe'
            ],
            {
              env: {
                ...process.env,
                BOTARK_HUB_MASTER_KEY: vectors.crypto.masterKeyBase64Url,
                BOTARK_HUB_ID: vectors.hubId
              },
              encoding: 'utf8'
            }
          )
          assert.ok(outVec.includes('ALL ROLLBACK DRILL CHECKS PASSED'))

          // 3. Verify live TS lab write guard fails closed on /srv/botark-hub-lab/data
          let guardBlocked = false
          try {
            execFileSync('bash', [join(LAB_SCRIPTS_DIR, 'backup.sh'), vecDir, '/srv/botark-hub-lab/backups'], {
              stdio: 'pipe'
            })
          } catch {
            guardBlocked = true
          }
          assert.equal(guardBlocked, true, 'backup.sh MUST refuse writing inside /srv/botark-hub-lab')

          return 'targetDrill=PASS, frozenVectorDrill=PASS, liveTsWriteGuard=BLOCKED'
        } finally {
          rmSync(drillTmp, { recursive: true, force: true })
        }
      }
    )
  } finally {
    await stub.close()
  }

  const passed = results.filter((r) => r.status === 'PASS').length
  const failed = results.filter((r) => r.status === 'FAIL').length
  const summary = {
    ok: failed === 0,
    targetHubUrl: cfg.hubUrl,
    targetHubId: state.hubId,
    totalCases: results.length,
    passed,
    failed,
    results
  }

  if (cfg.reportPath) {
    writeFileSync(cfg.reportPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  }

  console.log(`\n=== PARITY SUITE SUMMARY: ${passed}/${results.length} PASS, ${failed} FAIL ===`)
  if (failed > 0) {
    process.exit(1)
  }
}

main().catch((err) => {
  console.error(`[verify-hub-parity] FATAL: ${err.stack || err.message || err}`)
  process.exit(1)
})
