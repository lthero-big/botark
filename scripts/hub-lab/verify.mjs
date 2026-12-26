/**
 * End-to-End Health, Auth, Dual-Device Sync, Revocation & Restart Verification Script (RHEA-650).
 *
 * Modes:
 * 1. Full E2E verification (default):
 *    node --experimental-strip-types scripts/hub-lab/verify.mjs \
 *      --url https://netcup-de.tail416d55.ts.net:8443 \
 *      --username lab_tester --password '<synthetic>'
 * 2. Two-phase restart durability verification:
 *    Phase A (before restart):
 *      node --experimental-strip-types scripts/hub-lab/verify.mjs --phase write --state-file ./restart-probe.json ...
 *    Restart service (`systemctl restart botark-hub-lab.service`)
 *    Phase B (after restart):
 *      node --experimental-strip-types scripts/hub-lab/verify.mjs --phase after-restart --state-file ./restart-probe.json ...
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { connectRfc6455WebSocket } from '../../src/main/hubPrototype/wsTransport.ts'

function parseArgs(argv) {
  const out = {
    url: process.env.BOTARK_VERIFY_URL || 'http://127.0.0.1:18842',
    username: process.env.BOTARK_SEED_USERNAME || 'lab_tester',
    password: process.env.BOTARK_SEED_PASSWORD || '',
    phase: 'full',
    stateFile: ''
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--url' && argv[i + 1]) out.url = argv[++i]
    else if (a === '--username' && argv[i + 1]) out.username = argv[++i]
    else if (a === '--password' && argv[i + 1]) out.password = argv[++i]
    else if (a === '--phase' && argv[i + 1]) out.phase = argv[++i]
    else if (a === '--state-file' && argv[i + 1]) out.stateFile = argv[++i]
  }
  out.url = out.url.replace(/\/+$/, '')
  return out
}

function makeMutatingHeaders(token, fixedNonce, fixedTs) {
  return {
    'Content-Type': 'application/json',
    'X-Hub-Timestamp': String(fixedTs ?? Date.now()),
    'X-Hub-Nonce': fixedNonce ?? `verify_${Date.now()}_${randomUUID().slice(0, 12)}`,
    ...(token ? { Authorization: `Bearer ${token}` } : {})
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
  return { status: res.status, body }
}

function toWsBase(httpBase) {
  const u = new URL(httpBase)
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
  return u.toString().replace(/\/+$/, '')
}

async function verifyHealth(baseUrl) {
  const h = await httpJson(`${baseUrl}/health`)
  assert.equal(h.status, 200, `GET /health failed with HTTP ${h.status}`)
  assert.equal(h.body.ok, true)
  assert.ok(h.body.hubId, 'missing hubId on /health')
  assert.ok(h.body.protocolVersion, 'missing protocolVersion on /health')
  assert.ok(h.body.minClientVersion, 'missing minClientVersion on /health')
  assert.equal(typeof h.body.serverTimeMs, 'number', 'missing serverTimeMs on /health')

  const apiHealth = await httpJson(`${baseUrl}/api/hub/v1/health`)
  assert.equal(apiHealth.status, 200, `GET /api/hub/v1/health failed with HTTP ${apiHealth.status}`)
  assert.equal(apiHealth.body.hubId, h.body.hubId)
  return h.body
}

async function runFullVerification(opts) {
  const health = await verifyHealth(opts.url)
  console.log(
    `[verify] 1/6 health OK: hubId=${health.hubId} protocol=${health.protocolVersion} minClient=${health.minClientVersion}`
  )

  // Login Device A (web) & Device B (android) for the same synthetic user
  const loginA = await httpJson(`${opts.url}/api/hub/v1/auth/login`, {
    method: 'POST',
    headers: makeMutatingHeaders(),
    body: {
      username: opts.username,
      password: opts.password,
      deviceName: 'Verify-Web-A',
      platform: 'web'
    }
  })
  assert.equal(loginA.status, 200, `Device A login failed: HTTP ${loginA.status}`)
  assert.equal(loginA.body.hubId, health.hubId)
  assert.ok(loginA.body.accessToken && loginA.body.refreshToken)
  const ttlMs = loginA.body.device.accessExpiresAtMs - loginA.body.device.createdAtMs
  assert.ok(ttlMs > 0 && ttlMs <= 15 * 60 * 1000, `access TTL must be <= 15m (got ${ttlMs}ms)`)

  const loginB = await httpJson(`${opts.url}/api/hub/v1/auth/login`, {
    method: 'POST',
    headers: makeMutatingHeaders(),
    body: {
      username: opts.username,
      password: opts.password,
      deviceName: 'Verify-Android-B',
      platform: 'android'
    }
  })
  assert.equal(loginB.status, 200, `Device B login failed: HTTP ${loginB.status}`)
  const tokenA = loginA.body.accessToken
  const tokenB = loginB.body.accessToken
  const deviceBId = loginB.body.device.deviceId

  const meA = await httpJson(`${opts.url}/api/hub/v1/auth/me`, {
    headers: { Authorization: `Bearer ${tokenA}` }
  })
  assert.equal(meA.status, 200)
  assert.equal(meA.body.user.username, opts.username)

  const devsA = await httpJson(`${opts.url}/api/hub/v1/auth/devices`, {
    headers: { Authorization: `Bearer ${tokenA}` }
  })
  assert.equal(devsA.status, 200)
  assert.ok(
    devsA.body.devices.some((d) => d.deviceId === deviceBId),
    'Device B not listed in GET /auth/devices'
  )
  console.log(
    `[verify] 2/6 dual-device login + /auth/me + /auth/devices OK (ttlMs=${ttlMs}, devices=${devsA.body.devices.length})`
  )

  // Directory & conversations incremental sync check
  const botsRes = await httpJson(`${opts.url}/api/hub/v1/directory/bots`, {
    headers: { Authorization: `Bearer ${tokenB}` }
  })
  assert.equal(botsRes.status, 200)
  assert.ok(Array.isArray(botsRes.body.bots) && botsRes.body.bots.length >= 1, 'expected seeded synthetic bots')

  const convsRes = await httpJson(`${opts.url}/api/hub/v1/conversations/previews`, {
    headers: { Authorization: `Bearer ${tokenB}` }
  })
  assert.equal(convsRes.status, 200)
  assert.ok(convsRes.body.previews.length >= 1, 'expected seeded synthetic conversations')
  const targetConvId = convsRes.body.previews[0].conversationId

  // Pull initial cursor on Device B
  const pullBefore = await httpJson(
    `${opts.url}/api/hub/v1/conversations/${encodeURIComponent(targetConvId)}/events`,
    { headers: { Authorization: `Bearer ${tokenB}` } }
  )
  assert.equal(pullBefore.status, 200)
  const cursorBefore = pullBefore.body.opaqueCursor

  // Connect Device B over real RFC 6455 WS via canonical /api/hub/v1/ws with Sec-WebSocket-Protocol ticket
  const ticketRes = await httpJson(`${opts.url}/api/hub/v1/ws/tickets`, {
    method: 'POST',
    headers: makeMutatingHeaders(tokenB),
    body: {}
  })
  assert.equal(ticketRes.status, 201)
  const wsBase = toWsBase(opts.url)
  const wsB = await connectRfc6455WebSocket(
    `${wsBase}/api/hub/v1/ws?conversationId=${encodeURIComponent(targetConvId)}&afterCursor=${encodeURIComponent(cursorBefore)}`,
    {
      headers: { Origin: opts.url },
      protocols: ['botark-hub-v1', `botark-ticket.${ticketRes.body.ticket}`]
    }
  )
  await wsB.waitForMessage((m) => m.type === 'ws.ready')
  await wsB.waitForMessage((m) => m.type === 'subscribed')

  // Device A posts synthetic message -> Device B receives live WS frame AND incremental cursor event!
  const probeText = `[verify-dual-sync] synthetic-${randomUUID().slice(0, 8)}`
  const postRes = await httpJson(
    `${opts.url}/api/hub/v1/conversations/${encodeURIComponent(targetConvId)}/messages`,
    {
      method: 'POST',
      headers: makeMutatingHeaders(tokenA),
      body: { text: probeText, idempotencyKey: `verify-msg-${randomUUID()}` }
    }
  )
  assert.equal(postRes.status, 201)

  const wsEvt = await wsB.waitForMessage(
    (m) => m.type === 'event' && m.event?.type === 'message.created' && m.event?.payload?.text === probeText
  )
  assert.equal(wsEvt.event.payload.text, probeText)

  const pullAfter = await httpJson(
    `${opts.url}/api/hub/v1/conversations/${encodeURIComponent(targetConvId)}/events?afterCursor=${encodeURIComponent(cursorBefore)}`,
    { headers: { Authorization: `Bearer ${tokenB}` } }
  )
  assert.equal(pullAfter.status, 200)
  assert.ok(
    pullAfter.body.events.some((e) => e.payload?.text === probeText),
    'incremental cursor pull missing posted message'
  )
  console.log(
    `[verify] 3/6 dual-device WS live push (/api/hub/v1/ws + Origin) + incremental cursor sync OK (conv=${targetConvId})`
  )

  // ADR-002 secret rejection negative check
  const secretReject = await httpJson(
    `${opts.url}/api/hub/v1/conversations/${encodeURIComponent(targetConvId)}/messages`,
    {
      method: 'POST',
      headers: makeMutatingHeaders(tokenA),
      body: { text: 'synthetic reject sk-1234567890abcdefghijklmnop', idempotencyKey: `sec-${randomUUID()}` }
    }
  )
  assert.equal(secretReject.status, 422)
  assert.equal(secretReject.body.code, 'SECRET_REJECTED')
  console.log('[verify] 4/6 ADR-002 secretGuard rejection (422 SECRET_REJECTED) OK')

  // Device A revokes Device B -> Device B WS instantly receives session.revoked + closes 4401 + HTTP 401
  const revokeRes = await httpJson(
    `${opts.url}/api/hub/v1/auth/devices/${encodeURIComponent(deviceBId)}/revoke`,
    {
      method: 'POST',
      headers: makeMutatingHeaders(tokenA)
    }
  )
  assert.equal(revokeRes.status, 200)
  const revokedFrame = await wsB.waitForMessage((m) => m.type === 'session.revoked')
  assert.equal(revokedFrame.reason, 'device_revoked')
  const closedInfo = await wsB.closedPromise
  assert.equal(closedInfo.code, 4401)

  const afterRevokeB = await httpJson(`${opts.url}/api/hub/v1/auth/me`, {
    headers: { Authorization: `Bearer ${tokenB}` }
  })
  assert.equal(afterRevokeB.status, 401)
  console.log('[verify] 5/6 device revocation -> instant WS 4401 disconnect + HTTP 401 OK')

  // Device A refresh rotation + clean logout
  const refreshA = await httpJson(`${opts.url}/api/hub/v1/auth/refresh`, {
    method: 'POST',
    headers: makeMutatingHeaders(),
    body: { refreshToken: loginA.body.refreshToken, deviceId: loginA.body.device.deviceId }
  })
  assert.equal(refreshA.status, 200)
  const logoutA = await httpJson(`${opts.url}/api/hub/v1/auth/logout`, {
    method: 'POST',
    headers: makeMutatingHeaders(refreshA.body.accessToken)
  })
  assert.equal(logoutA.status, 200)
  const afterLogoutA = await httpJson(`${opts.url}/api/hub/v1/auth/me`, {
    headers: { Authorization: `Bearer ${refreshA.body.accessToken}` }
  })
  assert.equal(afterLogoutA.status, 401)
  console.log('[verify] 6/6 refresh rotation + logout -> HTTP 401 OK')
  console.log('[verify] ALL CHECKS PASSED')
}

async function runRestartWritePhase(opts) {
  assert.ok(opts.stateFile, '--state-file is required for --phase write')
  await verifyHealth(opts.url)
  const replayNonce = `restart_nonce_${Date.now()}_${randomUUID().slice(0, 10)}`
  const replayTs = Date.now()

  const loginActive = await httpJson(`${opts.url}/api/hub/v1/auth/login`, {
    method: 'POST',
    headers: makeMutatingHeaders(undefined, replayNonce, replayTs),
    body: {
      username: opts.username,
      password: opts.password,
      deviceName: 'Restart-Active-Device',
      platform: 'linux'
    }
  })
  assert.equal(loginActive.status, 200)

  const loginRevoked = await httpJson(`${opts.url}/api/hub/v1/auth/login`, {
    method: 'POST',
    headers: makeMutatingHeaders(),
    body: {
      username: opts.username,
      password: opts.password,
      deviceName: 'Restart-Revoked-Device',
      platform: 'android'
    }
  })
  assert.equal(loginRevoked.status, 200)

  const tokenActive = loginActive.body.accessToken
  const tokenRevoked = loginRevoked.body.accessToken
  const revokedDeviceId = loginRevoked.body.device.deviceId

  const convs = await httpJson(`${opts.url}/api/hub/v1/conversations/previews`, {
    headers: { Authorization: `Bearer ${tokenActive}` }
  })
  const convId = convs.body.previews[0].conversationId
  const markerText = `[restart-persistence-marker] ${randomUUID()}`

  const posted = await httpJson(
    `${opts.url}/api/hub/v1/conversations/${encodeURIComponent(convId)}/messages`,
    {
      method: 'POST',
      headers: makeMutatingHeaders(tokenActive),
      body: { text: markerText, idempotencyKey: `restart-msg-${randomUUID()}` }
    }
  )
  assert.equal(posted.status, 201)

  const rev = await httpJson(
    `${opts.url}/api/hub/v1/auth/devices/${encodeURIComponent(revokedDeviceId)}/revoke`,
    {
      method: 'POST',
      headers: makeMutatingHeaders(tokenActive)
    }
  )
  assert.equal(rev.status, 200)

  writeFileSync(
    opts.stateFile,
    JSON.stringify({
      convId,
      markerText,
      tokenActive,
      tokenRevoked,
      revokedDeviceId,
      replayNonce,
      replayTs
    }),
    { mode: 0o600 }
  )
  console.log(`[verify:write] wrote restart probe marker to conv=${convId} and revoked ${revokedDeviceId}`)
}

async function runRestartAfterPhase(opts) {
  assert.ok(opts.stateFile, '--state-file is required for --phase after-restart')
  const state = JSON.parse(readFileSync(opts.stateFile, 'utf8'))
  try {
    await verifyHealth(opts.url)

    // 1. Active session still valid after process restart
    const me = await httpJson(`${opts.url}/api/hub/v1/auth/me`, {
      headers: { Authorization: `Bearer ${state.tokenActive}` }
    })
    assert.equal(me.status, 200, 'active session lost after restart')
    assert.equal(me.body.user.username, opts.username)

    // 2. Revoked device still rejected after restart
    const revCheck = await httpJson(`${opts.url}/api/hub/v1/auth/me`, {
      headers: { Authorization: `Bearer ${state.tokenRevoked}` }
    })
    assert.equal(revCheck.status, 401, 'revoked device unexpectedly accepted after restart')

    // 3. Conversation & message survived restart
    const snap = await httpJson(
      `${opts.url}/api/hub/v1/conversations/${encodeURIComponent(state.convId)}/snapshot`,
      { headers: { Authorization: `Bearer ${state.tokenActive}` } }
    )
    assert.equal(snap.status, 200)
    assert.ok(
      snap.body.messages.some((m) => m.text === state.markerText),
      'persisted marker message missing after restart'
    )

    // 4. Persisted auth replay nonce still rejected after restart
    const replayAttempt = await httpJson(`${opts.url}/api/hub/v1/auth/login`, {
      method: 'POST',
      headers: makeMutatingHeaders(undefined, state.replayNonce, state.replayTs),
      body: { username: opts.username, password: opts.password }
    })
    assert.equal(replayAttempt.status, 401, 'persisted replay nonce was NOT blocked after restart')

    // Clean up probe session
    await httpJson(`${opts.url}/api/hub/v1/auth/logout`, {
      method: 'POST',
      headers: makeMutatingHeaders(state.tokenActive)
    })
    console.log('[verify:after-restart] ALL RESTART DURABILITY CHECKS PASSED (user, sessions, messages, revocations, replay window)')
  } finally {
    try {
      unlinkSync(opts.stateFile)
    } catch {
      /* best effort */
    }
  }
}

const opts = parseArgs(process.argv.slice(2))
assert.ok(opts.password, 'Synthetic password must be provided via --password or BOTARK_SEED_PASSWORD')

if (opts.phase === 'write') {
  await runRestartWritePhase(opts)
} else if (opts.phase === 'after-restart') {
  await runRestartAfterPhase(opts)
} else {
  await runFullVerification(opts)
}
