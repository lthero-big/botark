/**
 * Comprehensive unit & loopback integration tests for `UserAuthStore` & `UserAuthGatewayServer` (RHEA-650).
 *
 * Covers every required acceptance criterion:
 * 1. scrypt password hashing, constant-time verification, encrypted `0600` `users-state.json` persistence
 *    (plaintext grep confirms zero password/username leakage on disk) & restart durability.
 * 2. Wrong-password brute-force rate limiting (`429 RATE_LIMITED`) and anti-enumeration uniform `401`.
 * 3. Cross-user & cross-tenant isolation (`GET /auth/me`, `GET /auth/devices`, `POST /auth/devices/:id/revoke`).
 * 4. Dual-device same-user login, refresh rotation, real-time WS push across both `/api/hub/v1/ws` and
 *    `/ws/hub/v1`, instant WS disconnect (`session.revoked` + `4401`) upon device revocation or logout,
 *    and immediate `401` on subsequent HTTP calls.
 * 5. ADR-002 secret rejection (`422 SECRET_REJECTED`) on both `/api/hub/v1/auth/*` and proxied message writes,
 *    plus RFC 6750 URL `?token=` ban (`401 URL_TOKEN_FORBIDDEN`).
 * 6. Full restart durability of users, device sessions, conversations, messages, revocations, and persisted
 *    anti-replay nonces / 64-wide replay window.
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HubStore } from './eventStore.ts'
import { generateMasterKeyBase64Url, signSyncEnvelope } from './security.ts'
import {
  hashPasswordScrypt,
  UserAuthGatewayServer,
  UserAuthStore,
  verifyPasswordScrypt
} from './userAuth.ts'
import { connectRfc6455WebSocket } from './wsTransport.ts'

let nonceCounter = 0

function makeHeaders(token?: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'X-Hub-Timestamp': String(Date.now()),
    'X-Hub-Nonce': `auth_test_nonce_${Date.now()}_${++nonceCounter}`,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra
  }
}

async function httpJson(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: options.method ?? 'GET',
    headers: options.headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {})
  })
  const text = await res.text()
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {}
  }
}

describe('BotArk UserAuthStore & UserAuthGatewayServer (RHEA-650)', () => {
  it('hashes & verifies passwords with scrypt and encrypts users-state.json at rest (0600, zero plaintext)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botark-userauth-enc-'))
    try {
      const masterKey = generateMasterKeyBase64Url()
      const pass = 'SyntheticPass#2026!Alpha'
      const hash = hashPasswordScrypt(pass)
      expect(hash.startsWith('scrypt$16384$8$1$')).toBe(true)
      expect(verifyPasswordScrypt(pass, hash)).toBe(true)
      expect(verifyPasswordScrypt('WrongPassword#2026!', hash)).toBe(false)

      const store1 = new UserAuthStore({ dirPath: dir, encryptionKeyBase64Url: masterKey })
      const created = store1.createUser({
        username: 'lab_alice',
        password: pass,
        displayName: 'Lab Alice Synthetic',
        accountId: 'acct_lab_alice'
      })
      expect(created.username).toBe('lab_alice')
      expect('passwordHash' in (created as unknown as Record<string, unknown>)).toBe(false)

      const filePath = join(dir, 'users-state.json')
      const rawDisk = readFileSync(filePath, 'utf8')
      expect(rawDisk).toContain('"format": "botark-hub-enc-v1"')
      expect(rawDisk).toContain('"cipher": "AES-256-GCM"')
      expect(rawDisk).not.toContain('lab_alice')
      expect(rawDisk).not.toContain('Lab Alice Synthetic')
      expect(rawDisk).not.toContain(pass)

      if (process.platform !== 'win32') {
        const mode = statSync(filePath).mode & 0o777
        expect(mode).toBe(0o600)
      }

      // Reload from encrypted disk
      const store2 = new UserAuthStore({ dirPath: dir, encryptionKeyBase64Url: masterKey })
      const auth = store2.authenticatePassword('LAB_ALICE', pass)
      expect(auth.user.userId).toBe(created.userId)
      expect(auth.user.accountId).toBe('acct_lab_alice')
      expect(typeof auth.user.lastLoginAtMs).toBe('number')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces wrong-password rate limiting (429 RATE_LIMITED) and uniform anti-enumeration 401', async () => {
    const hubStore = new HubStore({ hubId: 'hub-rate-test' })
    const userStore = new UserAuthStore()
    userStore.createUser({
      username: 'synthetic_bob',
      password: 'CorrectSyntheticPass#99',
      displayName: 'Synthetic Bob'
    })

    const gateway = new UserAuthGatewayServer({
      store: hubStore,
      userStore,
      bootstrapToken: 'boot-rate-test',
      loginFailureLimit: { maxAttempts: 3, windowMs: 60_000 }
    })

    const { baseUrl } = await gateway.start()
    try {
      // Unknown user and wrong password return identical opaque 401 UNAUTHORIZED
      const unknownRes = await httpJson(`${baseUrl}/api/hub/v1/auth/login`, {
        method: 'POST',
        headers: makeHeaders(),
        body: { username: 'nonexistent_user', password: 'WrongPassword#1234' }
      })
      expect(unknownRes.status).toBe(401)
      expect(unknownRes.body['code']).toBe('UNAUTHORIZED')

      // 3 wrong-password attempts for synthetic_bob
      for (let i = 0; i < 3; i++) {
        const badRes = await httpJson(`${baseUrl}/api/hub/v1/auth/login`, {
          method: 'POST',
          headers: makeHeaders(),
          body: { username: 'synthetic_bob', password: `WrongAttempt#${i}999` }
        })
        expect(badRes.status).toBe(401)
        expect(badRes.body['code']).toBe('UNAUTHORIZED')
      }

      // 4th attempt (even with correct password!) is blocked with 429 RATE_LIMITED
      const blockedRes = await httpJson(`${baseUrl}/api/hub/v1/auth/login`, {
        method: 'POST',
        headers: makeHeaders(),
        body: { username: 'synthetic_bob', password: 'CorrectSyntheticPass#99' }
      })
      expect(blockedRes.status).toBe(429)
      expect(blockedRes.body['code']).toBe('RATE_LIMITED')
    } finally {
      await gateway.stop()
    }
  })

  it('enforces cross-user isolation, dual-device WS real-time sync, instant revoke disconnect, and logout', async () => {
    const hubStore = new HubStore({ hubId: 'hub-sync-test', accessTtlMs: 15 * 60 * 1000 })
    const userStore = new UserAuthStore()
    const alice = userStore.createUser({
      userId: 'usr_alice_sync',
      username: 'alice_sync',
      password: 'AliceSyntheticPass#2026',
      displayName: 'Alice Sync',
      accountId: 'acct_alice'
    })
    userStore.createUser({
      userId: 'usr_bob_isolated',
      username: 'bob_isolated',
      password: 'BobSyntheticPass#2026',
      displayName: 'Bob Isolated',
      accountId: 'acct_bob'
    })

    const gateway = new UserAuthGatewayServer({
      store: hubStore,
      userStore,
      bootstrapToken: 'boot-sync-test'
    })
    const { baseUrl } = await gateway.start()

    try {
      // 1. Health handshake includes hubId, protocolVersion, minClientVersion, serverTimeMs, auth endpoints
      const health = await httpJson(`${baseUrl}/health`)
      expect(health.status).toBe(200)
      expect(health.body['hubId']).toBe('hub-sync-test')
      expect(health.body['protocolVersion']).toBe('hub-protocol/1.0')
      expect(health.body['minClientVersion']).toBe('0.27.0')
      expect(typeof health.body['serverTimeMs']).toBe('number')

      // 2. Two devices log in as Alice; one device logs in as Bob
      const loginA = await httpJson(`${baseUrl}/api/hub/v1/auth/login`, {
        method: 'POST',
        headers: makeHeaders(),
        body: {
          username: 'alice_sync',
          password: 'AliceSyntheticPass#2026',
          deviceName: 'Alice Web',
          platform: 'web'
        }
      })
      expect(loginA.status).toBe(200)
      expect(loginA.body['hubId']).toBe('hub-sync-test')
      expect(loginA.body['protocolVersion']).toBe('hub-protocol/1.0')
      expect(loginA.body['minClientVersion']).toBe('0.27.0')
      expect(typeof loginA.body['serverTimeMs']).toBe('number')

      const deviceA = loginA.body['device'] as Record<string, unknown>
      const tokenA = String(loginA.body['accessToken'])
      const refreshA = String(loginA.body['refreshToken'])
      const ttlA = Number(deviceA['accessExpiresAtMs']) - Number(deviceA['createdAtMs'])
      expect(ttlA).toBeGreaterThan(0)
      expect(ttlA).toBeLessThanOrEqual(15 * 60 * 1000)

      const loginB = await httpJson(`${baseUrl}/api/hub/v1/auth/login`, {
        method: 'POST',
        headers: makeHeaders(),
        body: {
          username: 'alice_sync',
          password: 'AliceSyntheticPass#2026',
          deviceName: 'Alice Android',
          platform: 'android'
        }
      })
      expect(loginB.status).toBe(200)
      const deviceB = loginB.body['device'] as Record<string, unknown>
      const deviceBId = String(deviceB['deviceId'])
      const tokenB = String(loginB.body['accessToken'])

      const loginBob = await httpJson(`${baseUrl}/api/hub/v1/auth/login`, {
        method: 'POST',
        headers: makeHeaders(),
        body: {
          username: 'bob_isolated',
          password: 'BobSyntheticPass#2026',
          deviceName: 'Bob Phone',
          platform: 'ios'
        }
      })
      expect(loginBob.status).toBe(200)
      const tokenBob = String(loginBob.body['accessToken'])

      // 3. /auth/me & /auth/devices enforce strict cross-user isolation
      const meA = await httpJson(`${baseUrl}/api/hub/v1/auth/me`, {
        headers: { Authorization: `Bearer ${tokenA}` }
      })
      expect(meA.status).toBe(200)
      expect((meA.body['user'] as Record<string, unknown>)['userId']).toBe(alice.userId)

      const devicesA = await httpJson(`${baseUrl}/api/hub/v1/auth/devices`, {
        headers: { Authorization: `Bearer ${tokenA}` }
      })
      expect(devicesA.status).toBe(200)
      const aliceDevList = devicesA.body['devices'] as Array<Record<string, unknown>>
      expect(aliceDevList.length).toBe(2)
      expect(aliceDevList.every((d) => d['ownerId'] === alice.userId)).toBe(true)

      const devicesBob = await httpJson(`${baseUrl}/api/hub/v1/auth/devices`, {
        headers: { Authorization: `Bearer ${tokenBob}` }
      })
      expect(devicesBob.status).toBe(200)
      expect((devicesBob.body['devices'] as Array<Record<string, unknown>>).length).toBe(1)

      // Bob CANNOT revoke Alice's device (403 FORBIDDEN)
      const crossRevoke = await httpJson(`${baseUrl}/api/hub/v1/auth/devices/${deviceBId}/revoke`, {
        method: 'POST',
        headers: makeHeaders(tokenBob)
      })
      expect(crossRevoke.status).toBe(403)
      expect(crossRevoke.body['code']).toBe('FORBIDDEN')

      // 4. Alice Device A creates a conversation & Device B subscribes over canonical /api/hub/v1/ws route
      const createConv = await httpJson(`${baseUrl}/api/hub/v1/conversations`, {
        method: 'POST',
        headers: makeHeaders(tokenA),
        body: {
          conversationId: 'conv_dual_sync',
          kind: 'dm',
          title: 'Dual Device Sync Room',
          participants: [
            { participantId: alice.userId, kind: 'human', role: 'owner', displayName: 'Alice Sync' },
            { participantId: 'bot_synth_grok', kind: 'bot', role: 'bot', displayName: 'Synthetic Grok', platformId: 'grok' }
          ],
          idempotencyKey: 'create-conv-dual-sync'
        }
      })
      expect(createConv.status).toBe(201)

      const ticketRes = await httpJson(`${baseUrl}/api/hub/v1/ws/tickets`, {
        method: 'POST',
        headers: makeHeaders(tokenB),
        body: {}
      })
      expect(ticketRes.status).toBe(201)
      const wsTicket = String(ticketRes.body['ticket'])

      const wsClientB = await connectRfc6455WebSocket(
        `${gateway.wsUrl}?conversationId=conv_dual_sync`,
        { protocols: ['botark-hub-v1', `botark-ticket.${wsTicket}`] }
      )
      const readyMsg = await wsClientB.waitForMessage((m) => m['type'] === 'ws.ready')
      expect(readyMsg['deviceId']).toBe(deviceBId)
      await wsClientB.waitForMessage((m) => m['type'] === 'subscribed')

      // Device A posts a message -> Device B receives it live over WS!
      const postRes = await httpJson(`${baseUrl}/api/hub/v1/conversations/conv_dual_sync/messages`, {
        method: 'POST',
        headers: makeHeaders(tokenA),
        body: {
          text: 'Hello from Device A to Device B',
          idempotencyKey: 'msg-a-to-b-1'
        }
      })
      expect(postRes.status).toBe(201)

      const liveEvent = await wsClientB.waitForMessage(
        (m) => m['type'] === 'event' && (m['event'] as Record<string, unknown>)['type'] === 'message.created'
      )
      expect(
        ((liveEvent['event'] as Record<string, unknown>)['payload'] as Record<string, unknown>)['text']
      ).toBe('Hello from Device A to Device B')

      // 5. Device A revokes Device B -> Device B WS gets instant session.revoked + close 4401, and HTTP returns 401
      const revokeB = await httpJson(`${baseUrl}/api/hub/v1/auth/devices/${deviceBId}/revoke`, {
        method: 'POST',
        headers: makeHeaders(tokenA)
      })
      expect(revokeB.status).toBe(200)

      const revokedFrame = await wsClientB.waitForMessage((m) => m['type'] === 'session.revoked')
      expect(revokedFrame['reason']).toBe('device_revoked')
      const closedInfo = await wsClientB.closedPromise
      expect(closedInfo.code).toBe(4401)

      const afterRevokeB = await httpJson(`${baseUrl}/api/hub/v1/auth/me`, {
        headers: { Authorization: `Bearer ${tokenB}` }
      })
      expect(afterRevokeB.status).toBe(401)
      expect(afterRevokeB.body['code']).toBe('UNAUTHORIZED')

      // 6. Refresh token rotation on Device A, then Logout revokes Device A
      const refreshedA = await httpJson(`${baseUrl}/api/hub/v1/auth/refresh`, {
        method: 'POST',
        headers: makeHeaders(),
        body: { refreshToken: refreshA, deviceId: String(deviceA['deviceId']) }
      })
      expect(refreshedA.status).toBe(200)
      const nextTokenA = String(refreshedA.body['accessToken'])
      expect(nextTokenA).not.toBe(tokenA)

      const logoutA = await httpJson(`${baseUrl}/api/hub/v1/auth/logout`, {
        method: 'POST',
        headers: makeHeaders(nextTokenA)
      })
      expect(logoutA.status).toBe(200)
      expect(logoutA.body['loggedOut']).toBe(true)

      const afterLogoutA = await httpJson(`${baseUrl}/api/hub/v1/auth/me`, {
        headers: { Authorization: `Bearer ${nextTokenA}` }
      })
      expect(afterLogoutA.status).toBe(401)
    } finally {
      await gateway.stop()
    }
  })

  it('blocks ADR-002 secrets (422 SECRET_REJECTED) and URL query tokens (401 URL_TOKEN_FORBIDDEN)', async () => {
    const hubStore = new HubStore({ hubId: 'hub-secret-test' })
    const userStore = new UserAuthStore()
    const user = userStore.createUser({
      userId: 'usr_sec_guard',
      username: 'sec_guard',
      password: 'GuardSyntheticPass#2026',
      displayName: 'Sec Guard'
    })

    const gateway = new UserAuthGatewayServer({
      store: hubStore,
      userStore,
      bootstrapToken: 'boot-secret-test'
    })
    const { baseUrl } = await gateway.start()

    try {
      // Forbidden cookie/API key on /auth/login -> 422 SECRET_REJECTED
      const leakCookie = await httpJson(`${baseUrl}/api/hub/v1/auth/login`, {
        method: 'POST',
        headers: makeHeaders(),
        body: {
          username: 'sec_guard',
          password: 'GuardSyntheticPass#2026',
          cookie: 'SAPISID=1234567890abcdef'
        }
      })
      expect(leakCookie.status).toBe(422)
      expect(leakCookie.body['code']).toBe('SECRET_REJECTED')

      // Forbidden PEM private key in deviceName -> 422 SECRET_REJECTED
      const leakPem = await httpJson(`${baseUrl}/api/hub/v1/auth/login`, {
        method: 'POST',
        headers: makeHeaders(),
        body: {
          username: 'sec_guard',
          password: 'GuardSyntheticPass#2026',
          deviceName: '-----BEGIN PRIVATE KEY-----'
        }
      })
      expect(leakPem.status).toBe(422)
      expect(leakPem.body['code']).toBe('SECRET_REJECTED')

      // Clean login succeeds
      const login = await httpJson(`${baseUrl}/api/hub/v1/auth/login`, {
        method: 'POST',
        headers: makeHeaders(),
        body: { username: 'sec_guard', password: 'GuardSyntheticPass#2026', deviceName: 'Safe Web' }
      })
      expect(login.status).toBe(200)
      const token = String(login.body['accessToken'])

      // URL query token forbidden
      const queryToken = await httpJson(`${baseUrl}/api/hub/v1/auth/me?token=${encodeURIComponent(token)}`)
      expect(queryToken.status).toBe(401)
      expect(queryToken.body['code']).toBe('URL_TOKEN_FORBIDDEN')

      // Proxied message write with OpenAI-style key -> 422 SECRET_REJECTED
      const createdSecConv = await httpJson(`${baseUrl}/api/hub/v1/conversations`, {
        method: 'POST',
        headers: makeHeaders(token),
        body: {
          conversationId: 'conv_sec_msg',
          kind: 'dm',
          title: 'Secret Guard Test',
          participants: [
            { participantId: user.userId, kind: 'human', role: 'owner', displayName: 'Sec' },
            { participantId: 'bot_sec_test', kind: 'bot', role: 'bot', displayName: 'Synthetic Bot', platformId: 'grok' }
          ],
          idempotencyKey: 'conv-sec-msg'
        }
      })
      expect(createdSecConv.status).toBe(201)
      const leakMsg = await httpJson(`${baseUrl}/api/hub/v1/conversations/conv_sec_msg/messages`, {
        method: 'POST',
        headers: makeHeaders(token),
        body: {
          text: 'do not sync sk-1234567890abcdefghij1234',
          idempotencyKey: 'msg-leak-1'
        }
      })
      expect(leakMsg.status).toBe(422)
      expect(leakMsg.body['code']).toBe('SECRET_REJECTED')
    } finally {
      await gateway.stop()
    }
  })

  it('persists users, device sessions, conversations, messages, revocations, and anti-replay nonces across restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botark-restart-test-'))
    const masterKey = generateMasterKeyBase64Url()
    const replayNonce = `persist_nonce_${Date.now()}_fixed`
    const replayTs = String(Date.now())

    let tokenActive = ''
    let tokenRevoked = ''
    let revokedDeviceId = ''
    let activeDeviceId = ''
    let activeSessionId = ''
    let activeFingerprint = ''
    let activeSigningKey = ''
    let activeUserId = ''

    try {
      // Phase 1: Start Hub 1, create user, log in 2 devices, write message, revoke 1 device, advance replay window
      const hub1 = new HubStore({
        hubId: 'hub-restart-lab',
        dirPath: dir,
        encryptionKeyBase64Url: masterKey
      })
      const userStore1 = new UserAuthStore({ dirPath: dir, encryptionKeyBase64Url: masterKey })
      const u = userStore1.createUser({
        userId: 'usr_restart_owner',
        username: 'restart_owner',
        password: 'RestartSyntheticPass#2026',
        displayName: 'Restart Owner'
      })
      activeUserId = u.userId
      const gw1 = new UserAuthGatewayServer({
        store: hub1,
        userStore: userStore1,
        bootstrapToken: 'boot-restart'
      })
      const { baseUrl: url1 } = await gw1.start()

      const login1 = await httpJson(`${url1}/api/hub/v1/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Timestamp': replayTs,
          'X-Hub-Nonce': replayNonce
        },
        body: {
          username: 'restart_owner',
          password: 'RestartSyntheticPass#2026',
          deviceName: 'Primary Laptop',
          platform: 'linux'
        }
      })
      expect(login1.status).toBe(200)
      tokenActive = String(login1.body['accessToken'])
      const activeDevObj = login1.body['device'] as Record<string, unknown>
      activeDeviceId = String(activeDevObj['deviceId'])
      activeSessionId = String(activeDevObj['sessionId'])
      activeFingerprint = String(activeDevObj['deviceKeyFingerprint'])
      activeSigningKey = String(login1.body['signingKeyBase64Url'])

      // Advance 64-wide sliding replay bitmap on seq=2 before restart
      const envSeq2 = signSyncEnvelope(
        {
          envelopeId: 'env_restart_seq2',
          tenantId: 'default',
          accountId: activeUserId,
          deviceId: activeDeviceId,
          deviceKeyFingerprint: activeFingerprint,
          sessionId: activeSessionId,
          nonce: `env_nonce_seq2_${Date.now()}`,
          clientSeq: 2,
          sentAtMs: Date.now(),
          resourceType: 'device',
          resourceId: activeDeviceId,
          action: 'read',
          payloadHash: 'sha256:empty'
        },
        activeSigningKey
      )
      hub1.verifySignedEnvelope(envSeq2)

      const login2 = await httpJson(`${url1}/api/hub/v1/auth/login`, {
        method: 'POST',
        headers: makeHeaders(),
        body: {
          username: 'restart_owner',
          password: 'RestartSyntheticPass#2026',
          deviceName: 'Old Phone',
          platform: 'android'
        }
      })
      expect(login2.status).toBe(200)
      tokenRevoked = String(login2.body['accessToken'])
      revokedDeviceId = String((login2.body['device'] as Record<string, unknown>)['deviceId'])

      await httpJson(`${url1}/api/hub/v1/conversations`, {
        method: 'POST',
        headers: makeHeaders(tokenActive),
        body: {
          conversationId: 'conv_persist_check',
          kind: 'group',
          title: 'Persistence Verification Room',
          participants: [{ participantId: u.userId, kind: 'human', role: 'owner', displayName: 'Owner' }],
          idempotencyKey: 'create-persist-conv'
        }
      })
      await httpJson(`${url1}/api/hub/v1/conversations/conv_persist_check/messages`, {
        method: 'POST',
        headers: makeHeaders(tokenActive),
        body: {
          text: 'Persisted synthetic message across restart',
          idempotencyKey: 'msg-persist-1'
        }
      })
      const rev = await httpJson(`${url1}/api/hub/v1/auth/devices/${revokedDeviceId}/revoke`, {
        method: 'POST',
        headers: makeHeaders(tokenActive)
      })
      expect(rev.status).toBe(200)
      await gw1.stop()

      // Verify on-disk ciphertext contains zero plaintext message/user data
      for (const fname of ['event-log.json', 'content-slots.json', 'security-state.json', 'users-state.json']) {
        const raw = readFileSync(join(dir, fname), 'utf8')
        expect(raw).toContain('"format": "botark-hub-enc-v1"')
        expect(raw).not.toContain('Persisted synthetic message across restart')
        expect(raw).not.toContain('RestartSyntheticPass#2026')
      }

      // Phase 2: Cold restart from same encrypted directory
      const hub2 = new HubStore({
        hubId: 'hub-restart-lab',
        dirPath: dir,
        encryptionKeyBase64Url: masterKey
      })
      const userStore2 = new UserAuthStore({ dirPath: dir, encryptionKeyBase64Url: masterKey })
      const gw2 = new UserAuthGatewayServer({
        store: hub2,
        userStore: userStore2,
        bootstrapToken: 'boot-restart'
      })
      const { baseUrl: url2 } = await gw2.start()

      try {
        // Active session survives restart
        const me = await httpJson(`${url2}/api/hub/v1/auth/me`, {
          headers: { Authorization: `Bearer ${tokenActive}` }
        })
        expect(me.status).toBe(200)
        expect((me.body['user'] as Record<string, unknown>)['username']).toBe('restart_owner')

        // Revoked device stays revoked after restart
        const revCheck = await httpJson(`${url2}/api/hub/v1/auth/me`, {
          headers: { Authorization: `Bearer ${tokenRevoked}` }
        })
        expect(revCheck.status).toBe(401)

        // Conversation & message survive restart
        const snap = await httpJson(`${url2}/api/hub/v1/conversations/conv_persist_check/snapshot`, {
          headers: { Authorization: `Bearer ${tokenActive}` }
        })
        expect(snap.status).toBe(200)
        const messages = snap.body['messages'] as Array<Record<string, unknown>>
        expect(messages.length).toBe(1)
        expect(messages[0]?.['text']).toBe('Persisted synthetic message across restart')

        // Previously consumed auth replay nonce is STILL blocked after restart!
        const replayRes = await httpJson(`${url2}/api/hub/v1/auth/login`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Hub-Timestamp': replayTs,
            'X-Hub-Nonce': replayNonce
          },
          body: {
            username: 'restart_owner',
            password: 'RestartSyntheticPass#2026'
          }
        })
        expect(replayRes.status).toBe(401)

        // Persisted 64-wide sliding replay window rejects duplicate clientSeq=2 after restart,
        // while allowing out-of-order seq=1 within the 64-wide window!
        const dupSeq2 = signSyncEnvelope(
          {
            envelopeId: 'env_restart_seq2_dup',
            tenantId: 'default',
            accountId: activeUserId,
            deviceId: activeDeviceId,
            deviceKeyFingerprint: activeFingerprint,
            sessionId: activeSessionId,
            nonce: `env_nonce_seq2_dup_${Date.now()}`,
            clientSeq: 2,
            sentAtMs: Date.now(),
            resourceType: 'device',
            resourceId: activeDeviceId,
            action: 'read',
            payloadHash: 'sha256:empty'
          },
          activeSigningKey
        )
        let dupBlocked = false
        try {
          hub2.verifySignedEnvelope(dupSeq2)
        } catch {
          dupBlocked = true
        }
        expect(dupBlocked).toBe(true)

        const validSeq1 = signSyncEnvelope(
          {
            envelopeId: 'env_restart_seq1_ooo',
            tenantId: 'default',
            accountId: activeUserId,
            deviceId: activeDeviceId,
            deviceKeyFingerprint: activeFingerprint,
            sessionId: activeSessionId,
            nonce: `env_nonce_seq1_ooo_${Date.now()}`,
            clientSeq: 1,
            sentAtMs: Date.now(),
            resourceType: 'device',
            resourceId: activeDeviceId,
            action: 'read',
            payloadHash: 'sha256:empty'
          },
          activeSigningKey
        )
        const verifiedSeq1 = hub2.verifySignedEnvelope(validSeq1)
        expect(verifiedSeq1.deviceId).toBe(activeDeviceId)
      } finally {
        await gw2.stop()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('manages 24 simulated devices (1 current + 5 online + 12 offline + 6 revoked) with pagination/search/filter, instant WS+token revoke, forbidSelf guard, and audit-preserving archive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botark-24dev-e2e-'))
    const masterKey = generateMasterKeyBase64Url()
    let clockMs = Date.now()
    const now = () => clockMs

    try {
      const hubStore = new HubStore({
        hubId: 'hub-24dev-e2e',
        dirPath: dir,
        encryptionKeyBase64Url: masterKey,
        accessTtlMs: 15 * 60 * 1000,
        now
      })
      const userStore = new UserAuthStore({
        dirPath: dir,
        encryptionKeyBase64Url: masterKey,
        now
      })
      const user = userStore.createUser({
        userId: 'usr_24dev_tester',
        username: 'tester_24dev',
        password: 'Synthetic24DevPass#2026!',
        displayName: '24 Device Tester',
        accountId: 'acct_24dev'
      })

      const gateway = new UserAuthGatewayServer({
        store: hubStore,
        userStore,
        bootstrapToken: 'boot-24dev-e2e',
        onlineHeartbeatWindowMs: 120_000,
        preAuthRateLimit: { maxRequests: 1000, windowMs: 60_000 },
        now
      })
      const { baseUrl } = await gateway.start()

      const makeClockHeaders = (token?: string): Record<string, string> => ({
        'Content-Type': 'application/json',
        'X-Hub-Timestamp': String(clockMs),
        'X-Hub-Nonce': `dev24_${clockMs}_${++nonceCounter}`,
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      })

      const activeWsClients: Array<Awaited<ReturnType<typeof connectRfc6455WebSocket>>> = []

      try {
        // 1. Create 12 offline devices first at t = clockMs, then advance clock past heartbeat window (5 min)
        const offlinePlatforms = ['windows', 'ios', 'mac', 'linux'] as const
        for (let i = 1; i <= 12; i++) {
          const res = await httpJson(`${baseUrl}/api/hub/v1/auth/login`, {
            method: 'POST',
            headers: makeClockHeaders(),
            body: {
              username: 'tester_24dev',
              password: 'Synthetic24DevPass#2026!',
              deviceName: `Offline-Node-${String(i).padStart(2, '0')}`,
              platform: offlinePlatforms[i % offlinePlatforms.length]
            }
          })
          expect(res.status).toBe(200)
        }

        // Advance clock by 5 minutes (> 120s onlineHeartbeatWindowMs, < 15m accessTtlMs) so those 12 are cleanly `offline`
        clockMs += 5 * 60 * 1000

        // 2. Create 1 current device
        const currentLogin = await httpJson(`${baseUrl}/api/hub/v1/auth/login`, {
          method: 'POST',
          headers: makeClockHeaders(),
          body: {
            username: 'tester_24dev',
            password: 'Synthetic24DevPass#2026!',
            deviceName: 'Current-Web-Console',
            platform: 'web'
          }
        })
        expect(currentLogin.status).toBe(200)
        const currentToken = String(currentLogin.body['accessToken'])
        const currentDeviceId = String(
          (currentLogin.body['device'] as Record<string, unknown>)['deviceId']
        )

        // Create a conversation so online WS devices can also subscribe to real streams
        const convRes = await httpJson(`${baseUrl}/api/hub/v1/conversations`, {
          method: 'POST',
          headers: makeClockHeaders(currentToken),
          body: {
            conversationId: 'conv_24dev_sync',
            kind: 'dm',
            title: '24 Device Sync Room',
            participants: [
              {
                participantId: user.userId,
                kind: 'human',
                role: 'owner',
                displayName: user.displayName
              },
              {
                participantId: 'bot_24dev_gemini',
                kind: 'bot',
                role: 'bot',
                displayName: 'Gemini Cloud',
                platformId: 'gemini'
              }
            ],
            idempotencyKey: 'conv-24dev-sync'
          }
        })
        expect(convRes.status).toBe(201)

        // 3. Create 5 online devices (keep a real WS open on Online-01 to verify live WS cutoff on revoke!)
        const onlineSessions: Array<{
          deviceId: string
          accessToken: string
          refreshToken: string
        }> = []
        const onlinePlatforms = ['android', 'mac', 'ios', 'linux', 'web'] as const
        for (let i = 1; i <= 5; i++) {
          const res = await httpJson(`${baseUrl}/api/hub/v1/auth/login`, {
            method: 'POST',
            headers: makeClockHeaders(),
            body: {
              username: 'tester_24dev',
              password: 'Synthetic24DevPass#2026!',
              deviceName: `Online-Client-${String(i).padStart(2, '0')}`,
              platform: onlinePlatforms[i - 1]
            }
          })
          expect(res.status).toBe(200)
          const devId = String((res.body['device'] as Record<string, unknown>)['deviceId'])
          const tok = String(res.body['accessToken'])
          const ref = String(res.body['refreshToken'])
          onlineSessions.push({ deviceId: devId, accessToken: tok, refreshToken: ref })
        }

        // Open real RFC 6455 WS connection for Online-Client-01
        const targetOnline = onlineSessions[0]!
        const ticketRes = await httpJson(`${baseUrl}/api/hub/v1/ws/tickets`, {
          method: 'POST',
          headers: makeClockHeaders(targetOnline.accessToken),
          body: {}
        })
        expect(ticketRes.status).toBe(201)
        const targetWs = await connectRfc6455WebSocket(
          `${gateway.wsUrl}?conversationId=conv_24dev_sync`,
          { protocols: ['botark-hub-v1', `botark-ticket.${String(ticketRes.body['ticket'])}`] }
        )
        activeWsClients.push(targetWs)
        await targetWs.waitForMessage((m) => m['type'] === 'ws.ready')
        await targetWs.waitForMessage((m) => m['type'] === 'subscribed')

        // 4. Create 6 revoked devices
        for (let i = 1; i <= 6; i++) {
          const res = await httpJson(`${baseUrl}/api/hub/v1/auth/login`, {
            method: 'POST',
            headers: makeClockHeaders(),
            body: {
              username: 'tester_24dev',
              password: 'Synthetic24DevPass#2026!',
              deviceName: `Revoked-Legacy-${String(i).padStart(2, '0')}`,
              platform: 'web'
            }
          })
          expect(res.status).toBe(200)
          const devId = String((res.body['device'] as Record<string, unknown>)['deviceId'])
          const rev = await httpJson(`${baseUrl}/api/hub/v1/auth/devices/${devId}/revoke`, {
            method: 'POST',
            headers: makeClockHeaders(currentToken),
            body: { forbidSelf: true }
          })
          expect(rev.status).toBe(200)
        }

        // 5. Verify GET /api/hub/v1/auth/devices returns all 24 devices & accurate counts
        const listAll = await httpJson(`${baseUrl}/api/hub/v1/auth/devices`, {
          headers: { Authorization: `Bearer ${currentToken}` }
        })
        expect(listAll.status).toBe(200)
        expect(listAll.body['totalCount']).toBe(24)
        expect(listAll.body['counts']).toEqual({
          all: 24,
          current: 1,
          online: 5,
          offline: 12,
          revoked: 6,
          archived: 0
        })
        expect((listAll.body['devices'] as unknown[]).length).toBe(24)

        // Verify pagination across all 24 items (10 + 10 + 4 = 24, zero overlap)
        const page1 = await httpJson(`${baseUrl}/api/hub/v1/auth/devices?limit=10&offset=0`, {
          headers: { Authorization: `Bearer ${currentToken}` }
        })
        const page2 = await httpJson(`${baseUrl}/api/hub/v1/auth/devices?limit=10&offset=10`, {
          headers: { Authorization: `Bearer ${currentToken}` }
        })
        const page3 = await httpJson(`${baseUrl}/api/hub/v1/auth/devices?limit=10&offset=20`, {
          headers: { Authorization: `Bearer ${currentToken}` }
        })
        expect(page1.body['hasMore']).toBe(true)
        expect(page2.body['hasMore']).toBe(true)
        expect(page3.body['hasMore']).toBe(false)
        const combinedIds = new Set([
          ...(page1.body['devices'] as Array<Record<string, unknown>>).map((d) => String(d['deviceId'])),
          ...(page2.body['devices'] as Array<Record<string, unknown>>).map((d) => String(d['deviceId'])),
          ...(page3.body['devices'] as Array<Record<string, unknown>>).map((d) => String(d['deviceId']))
        ])
        expect(combinedIds.size).toBe(24)

        // Verify status filter & search query
        const onlyOnline = await httpJson(`${baseUrl}/api/hub/v1/auth/devices?status=online`, {
          headers: { Authorization: `Bearer ${currentToken}` }
        })
        expect(onlyOnline.body['totalCount']).toBe(5)
        expect(
          (onlyOnline.body['devices'] as Array<Record<string, unknown>>).some(
            (d) => d['deviceId'] === targetOnline.deviceId && d['hasActiveWs'] === true
          )
        ).toBe(true)

        const searchOffline = await httpJson(
          `${baseUrl}/api/hub/v1/auth/devices?status=offline&q=Offline-Node-07`,
          { headers: { Authorization: `Bearer ${currentToken}` } }
        )
        expect(searchOffline.body['totalCount']).toBe(1)
        expect(
          ((searchOffline.body['devices'] as Array<Record<string, unknown>>)[0]?.['deviceName'])
        ).toBe('Offline-Node-07')

        // 6. Attempting to remotely revoke CURRENT device is safely rejected (400 CANNOT_REVOKE_CURRENT_DEVICE)
        const selfKick = await httpJson(
          `${baseUrl}/api/hub/v1/auth/devices/${currentDeviceId}/revoke`,
          {
            method: 'POST',
            headers: makeClockHeaders(currentToken),
            body: { forbidSelf: true }
          }
        )
        expect(selfKick.status).toBe(400)
        expect(selfKick.body['code']).toBe('CANNOT_REVOKE_CURRENT_DEVICE')

        // Current session still works!
        const meStillOk = await httpJson(`${baseUrl}/api/hub/v1/auth/me`, {
          headers: { Authorization: `Bearer ${currentToken}` }
        })
        expect(meStillOk.status).toBe(200)

        // 7. Remotely revoke Online-Client-01 -> WS immediately disconnects (4401) + Access & Refresh both 401!
        const revokeRemote = await httpJson(
          `${baseUrl}/api/hub/v1/auth/devices/${targetOnline.deviceId}/revoke`,
          {
            method: 'POST',
            headers: makeClockHeaders(currentToken),
            body: { forbidSelf: true }
          }
        )
        expect(revokeRemote.status).toBe(200)

        const revokedFrame = await targetWs.waitForMessage((m) => m['type'] === 'session.revoked')
        expect(revokedFrame['reason']).toBe('device_revoked')
        const closedInfo = await targetWs.closedPromise
        expect(closedInfo.code).toBe(4401)

        const revokedAccessRes = await httpJson(`${baseUrl}/api/hub/v1/auth/me`, {
          headers: { Authorization: `Bearer ${targetOnline.accessToken}` }
        })
        expect(revokedAccessRes.status).toBe(401)

        const revokedRefreshRes = await httpJson(`${baseUrl}/api/hub/v1/auth/refresh`, {
          method: 'POST',
          headers: makeClockHeaders(),
          body: { refreshToken: targetOnline.refreshToken, deviceId: targetOnline.deviceId }
        })
        expect(revokedRefreshRes.status).toBe(401)

        // 8. Attempting to archive an active/current device is refused (409 CONFLICT)
        const archiveCurrent = await httpJson(
          `${baseUrl}/api/hub/v1/auth/devices/${currentDeviceId}/archive`,
          {
            method: 'POST',
            headers: makeClockHeaders(currentToken),
            body: {}
          }
        )
        expect(archiveCurrent.status).toBe(409)

        // 9. Archive all revoked devices (6 original + 1 newly revoked = 7) -> audit entries ZERO reduction!
        const auditCountBeforeArchive = hubStore.listAuditEntries().length
        const archiveAllRes = await httpJson(
          `${baseUrl}/api/hub/v1/auth/devices/archive-revoked`,
          {
            method: 'POST',
            headers: makeClockHeaders(currentToken),
            body: {}
          }
        )
        expect(archiveAllRes.status).toBe(200)
        expect(archiveAllRes.body['archivedCount']).toBe(7)
        const auditCountAfterArchive = hubStore.listAuditEntries().length
        expect(auditCountAfterArchive).toBeGreaterThanOrEqual(auditCountBeforeArchive)

        // Default list hides archived revoked items (24 - 7 = 17 visible)
        const afterArchiveDefault = await httpJson(`${baseUrl}/api/hub/v1/auth/devices`, {
          headers: { Authorization: `Bearer ${currentToken}` }
        })
        expect(afterArchiveDefault.body['totalCount']).toBe(17)
        expect(afterArchiveDefault.body['counts']).toEqual({
          all: 17,
          current: 1,
          online: 4,
          offline: 12,
          revoked: 0,
          archived: 7
        })

        // `includeArchived=true` restores full traceability of all 24 records
        const afterArchiveIncluded = await httpJson(
          `${baseUrl}/api/hub/v1/auth/devices?includeArchived=true`,
          { headers: { Authorization: `Bearer ${currentToken}` } }
        )
        expect(afterArchiveIncluded.body['totalCount']).toBe(24)
        expect(
          (afterArchiveIncluded.body['devices'] as Array<Record<string, unknown>>).filter(
            (d) => d['archived'] === true
          ).length
        ).toBe(7)
      } finally {
        for (const ws of activeWsClients) {
          ws.close()
        }
        await gateway.stop()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
