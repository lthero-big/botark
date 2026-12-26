import { describe, expect, it } from 'vitest'
import {
  containsSensitiveField,
  evaluateMobileCapability,
  evaluateQuotaView,
  MOBILE_CAPABILITY_MATRIX,
  sanitizeMobileViewPayload,
  type MobileCapabilityScope
} from './capabilityMatrix'
import {
  MobileHubSessionGuard,
  MobileOfflineOutbox,
  ReplayWindowGuard,
  validateHubEndpoint,
  validateSecureStorageConfig,
  type MobileOutboundIntent
} from './sessionGuard'

const BASE_TIME = 1_750_000_000_000

describe('mobileClient capabilityMatrix', () => {
  it('covers P0, P1, and P2 tiers with deterministic degradation across API, scope, approval, and desktop-offline states', () => {
    const tiers = new Set(MOBILE_CAPABILITY_MATRIX.map((item) => item.tier))
    expect(tiers).toEqual(new Set(['P0', 'P1', 'P2']))

    // Cloud Bot send stays available via Hub even when Desktop local node is offline.
    const cloudSend = evaluateMobileCapability('chat.cloud_bot.send', {
      hubOnline: true,
      desktopNodeOnline: false,
      grantedScopes: ['chat:read', 'chat:write']
    })
    expect(cloudSend.presentation).toBe('available')
    expect(cloudSend.canWrite).toBe(true)

    // Desktop-local Bot send degrades explicitly when Desktop node is offline.
    const localSendOffline = evaluateMobileCapability('chat.local_node_bot.send', {
      hubOnline: true,
      desktopNodeOnline: false,
      grantedScopes: ['chat:read', 'chat:write']
    })
    expect(localSendOffline.presentation).toBe('desktop_offline_degraded')
    expect(localSendOffline.reasonCode).toBe('desktop_node_offline')
    expect(localSendOffline.canRead).toBe(true)
    expect(localSendOffline.canWrite).toBe(false)

    // Read-only scope downgrades mutating capability cleanly to read_only.
    const readOnlyRuns = evaluateMobileCapability('runs.live_runs.stop', {
      hubOnline: true,
      desktopNodeOnline: true,
      grantedScopes: ['runs:read']
    })
    expect(readOnlyRuns.presentation).toBe('read_only')
    expect(readOnlyRuns.reasonCode).toBe('read_only_scope')
    expect(readOnlyRuns.canRead).toBe(true)
    expect(readOnlyRuns.canWrite).toBe(false)

    // Approval-gated action demands explicit approval before becoming available.
    const needsApproval = evaluateMobileCapability('devices.trusted.revoke', {
      hubOnline: true,
      desktopNodeOnline: false,
      grantedScopes: ['devices:read', 'devices:revoke'],
      approvalGranted: false
    })
    expect(needsApproval.presentation).toBe('requires_approval')
    expect(needsApproval.requiresApproval).toBe(true)
    expect(needsApproval.canWrite).toBe(false)

    const approved = evaluateMobileCapability('devices.trusted.revoke', {
      hubOnline: true,
      desktopNodeOnline: false,
      grantedScopes: ['devices:read', 'devices:revoke'],
      approvalGranted: true
    })
    expect(approved.presentation).toBe('available')
    expect(approved.canWrite).toBe(true)

    // Missing provider API degrades to read_only when fallback is supported, or unsupported when no read scope.
    const apiMissingReadOnly = evaluateMobileCapability('quota.usage.view', {
      hubOnline: true,
      desktopNodeOnline: true,
      grantedScopes: ['quota:read'],
      providerApiAvailable: false
    })
    expect(apiMissingReadOnly.presentation).toBe('read_only')
    expect(apiMissingReadOnly.reasonCode).toBe('api_unavailable')

    // Desktop-only sensitive vault management is always unsupported on mobile.
    const vaultRaw = evaluateMobileCapability('credential_vault.raw_secrets', {
      hubOnline: true,
      desktopNodeOnline: true,
      grantedScopes: ['settings:admin']
    })
    expect(vaultRaw.presentation).toBe('unsupported')
    expect(vaultRaw.reasonCode).toBe('unsupported_on_mobile')
    expect(vaultRaw.canRead).toBe(false)
    expect(vaultRaw.canWrite).toBe(false)
  })

  it('proves client capability advertisement never grants access without server-authorized scopes (RHEA-622)', () => {
    const forgedCaps = evaluateMobileCapability('approvals.decision_inbox.decide', {
      hubOnline: true,
      desktopNodeOnline: true,
      grantedScopes: [],
      advertisedClientCapabilities: ['decisions-v1', 'secret-input-v1', 'live-runs-v1'],
      approvalGranted: true
    })
    expect(forgedCaps.presentation).toBe('unsupported')
    expect(forgedCaps.reasonCode).toBe('missing_scope')
    expect(forgedCaps.canRead).toBe(false)
    expect(forgedCaps.canWrite).toBe(false)

    // Even with read scope + advertised capabilities, write stays blocked without write scope.
    const readOnlyWithCaps = evaluateMobileCapability('approvals.decision_inbox.decide', {
      hubOnline: true,
      desktopNodeOnline: true,
      grantedScopes: ['approvals:read'],
      advertisedClientCapabilities: ['decisions-v1', 'secret-input-v1'],
      approvalGranted: true
    })
    expect(readOnlyWithCaps.presentation).toBe('read_only')
    expect(readOnlyWithCaps.reasonCode).toBe('read_only_scope')
    expect(readOnlyWithCaps.canWrite).toBe(false)
  })

  it('never fabricates quota numbers for unsupported platforms or non-live responses', () => {
    const grokQuota = evaluateQuotaView({
      platformId: 'grok',
      sourceStatus: 'live',
      remainingRatio: 0.75
    })
    expect(grokQuota.status).toBe('unsupported')
    expect(grokQuota.fabricated).toBe(false)
    expect(grokQuota.remainingPercent).toBeUndefined()

    const staleMuse = evaluateQuotaView({
      platformId: 'meta-muse',
      sourceStatus: 'error',
      remainingRatio: 0.5
    })
    expect(staleMuse.status).toBe('unknown')
    expect(staleMuse.fabricated).toBe(false)
    expect(staleMuse.remainingPercent).toBeUndefined()

    const invalidRatio = evaluateQuotaView({
      platformId: 'antigravity',
      sourceStatus: 'live',
      remainingRatio: Number.NaN
    })
    expect(invalidRatio.status).toBe('unknown')
    expect(invalidRatio.fabricated).toBe(false)
    expect(invalidRatio.remainingPercent).toBeUndefined()

    const liveDot = evaluateQuotaView({
      platformId: 'dot',
      sourceStatus: 'live',
      remainingRatio: 0.12,
      resetAtMs: BASE_TIME + 3_600_000
    })
    expect(liveDot.status).toBe('low')
    expect(liveDot.fabricated).toBe(false)
    expect(liveDot.remainingPercent).toBe(12)
    expect(liveDot.resetAtMs).toBe(BASE_TIME + 3_600_000)
  })

  it('strips raw credentials, tokens, cookies, and secret fields recursively from mobile management views', () => {
    const rawPayload = {
      accountId: 'acc_1',
      displayName: 'Primary Muse',
      apiKey: 'sk-live-do-not-expose',
      deviceToken: 'tok_permanent_leak',
      cookies: 'sid=secret_cookie',
      nested: {
        status: 'online',
        authorization: 'Bearer raw-secret',
        secretValue: 'my-vault-password',
        directCredentialsEnc: 'ciphertext',
        children: [
          { label: 'Hermes', refreshToken: 'ref_123', transferKey: 'tk_456', healthy: true }
        ]
      }
    }

    expect(containsSensitiveField(rawPayload)).toBe(true)
    const sanitized = sanitizeMobileViewPayload(rawPayload)
    expect(containsSensitiveField(sanitized)).toBe(false)
    expect(sanitized).toEqual({
      accountId: 'acc_1',
      displayName: 'Primary Muse',
      nested: {
        status: 'online',
        children: [{ label: 'Hermes', healthy: true }]
      }
    })
  })
})

describe('mobileClient sessionGuard security controls', () => {
  it('strictly enforces HTTPS/WSS TLS policy and rejects cleartext, insecure TLS overrides, and query tokens', () => {
    expect(validateHubEndpoint('https://hub.botark.internal:8443/v1').ok).toBe(true)
    expect(validateHubEndpoint('wss://hub.botark.internal/v1/events').ok).toBe(true)

    // Cleartext LAN / remote hosts must always be rejected.
    const lanHttp = validateHubEndpoint('http://192.168.1.20:19472/api/mobile/v1/snapshot')
    expect(lanHttp.ok).toBe(false)
    if (!lanHttp.ok) expect(lanHttp.code).toBe('cleartext_transport_forbidden')

    const remoteWs = validateHubEndpoint('ws://hub.example.com/v1/ws')
    expect(remoteWs.ok).toBe(false)
    if (!remoteWs.ok) expect(remoteWs.code).toBe('cleartext_transport_forbidden')

    // Insecure TLS bypass flags must always be rejected, even on https://.
    const insecureFlag = validateHubEndpoint('https://hub.botark.internal', { allowInsecureTls: true })
    expect(insecureFlag.ok).toBe(false)
    if (!insecureFlag.ok) expect(insecureFlag.code).toBe('insecure_tls_forbidden')

    const rejectUnauthFalse = validateHubEndpoint('https://hub.botark.internal', { rejectUnauthorized: false })
    expect(rejectUnauthFalse.ok).toBe(false)
    if (!rejectUnauthFalse.ok) expect(rejectUnauthFalse.code).toBe('insecure_tls_forbidden')

    // Bearer token in query string must always be rejected.
    const queryToken = validateHubEndpoint('wss://hub.botark.internal/v1/ws?token=abc12345')
    expect(queryToken.ok).toBe(false)
    if (!queryToken.ok) expect(queryToken.code).toBe('token_in_query_forbidden')

    // Embedded URL credentials must be rejected.
    const embeddedCreds = validateHubEndpoint('https://user:pass@hub.botark.internal/v1')
    expect(embeddedCreds.ok).toBe(false)
    if (!embeddedCreds.ok) expect(embeddedCreds.code).toBe('embedded_credentials_forbidden')

    // Loopback cleartext fails closed unless explicitly opted in for isolated testing.
    const loopbackDefault = validateHubEndpoint('http://127.0.0.1:19472')
    expect(loopbackDefault.ok).toBe(false)
    if (!loopbackDefault.ok) expect(loopbackDefault.code).toBe('cleartext_loopback_not_opted_in')

    const loopbackOptIn = validateHubEndpoint('http://127.0.0.1:19472', { allowIsolatedLoopback: true })
    expect(loopbackOptIn.ok).toBe(true)

    // Non-loopback TLS version downgrade (< TLS 1.3) is rejected (RHEA-615).
    const tls12 = validateHubEndpoint('https://hub.botark.internal/v1', { minTlsVersion: 'TLSv1.2' })
    expect(tls12.ok).toBe(false)
    if (!tls12.ok) expect(tls12.code).toBe('tls_version_too_low')
  })

  it('enforces Android/iOS secure storage fail-closed policy and rejects plaintext SharedPreferences fallback (RHEA-622)', () => {
    const androidFallback = validateSecureStorageConfig({
      platform: 'android',
      hardwareVaultReady: false,
      allowPlaintextFallback: true,
      encryptLocalCache: true
    })
    expect(androidFallback.ok).toBe(false)
    if (!androidFallback.ok) expect(androidFallback.code).toBe('plaintext_fallback_forbidden')

    const vaultDown = validateSecureStorageConfig({
      platform: 'android',
      hardwareVaultReady: false,
      allowPlaintextFallback: false,
      encryptLocalCache: true
    })
    expect(vaultDown.ok).toBe(false)
    if (!vaultDown.ok) expect(vaultDown.code).toBe('hardware_vault_unavailable')

    const unencryptedCache = validateSecureStorageConfig({
      platform: 'android',
      hardwareVaultReady: true,
      allowPlaintextFallback: false,
      encryptLocalCache: false
    })
    expect(unencryptedCache.ok).toBe(false)
    if (!unencryptedCache.ok) expect(unencryptedCache.code).toBe('unencrypted_cache_forbidden')

    const guard = new MobileHubSessionGuard()
    const rejectedReg = guard.registerTrustedDevice(
      {
        principalId: 'prin_1',
        accountId: 'acct_1',
        deviceId: 'dev_and_1',
        publicKeyThumbprint: 'sha256:pk_and',
        accessToken: 'at_and_1',
        refreshTokenId: 'rt_and_1',
        issuedAtMs: BASE_TIME,
        expiresAtMs: BASE_TIME + 15 * 60 * 1000,
        scopes: ['chat:read'],
        secureStorage: {
          platform: 'android',
          hardwareVaultReady: false,
          allowPlaintextFallback: true,
          encryptLocalCache: false
        }
      },
      BASE_TIME
    )
    expect(rejectedReg.ok).toBe(false)
    if (!rejectedReg.ok) expect(rejectedReg.code).toBe('plaintext_fallback_forbidden')
    expect(guard.getStatus(BASE_TIME)).toBe('unregistered')
  })

  it('rejects unregistered devices, binding mismatches, missing scopes, overly long TTLs, expired tokens, revoked devices, and refresh reuse', () => {
    const guard = new MobileHubSessionGuard({ maxAccessTokenTtlMs: 30 * 60 * 1000 })
    const hubUrl = 'https://hub.botark.internal/v1/messages'

    // 1. Unregistered device rejected.
    const unreg = guard.authorizeRequest({ endpointUrl: hubUrl, nowMs: BASE_TIME })
    expect(unreg.ok).toBe(false)
    if (!unreg.ok) expect(unreg.code).toBe('unregistered_device')

    // 2. Non-expiring / overly long TTL rejected.
    const badTtl = guard.registerTrustedDevice(
      {
        principalId: 'prin_1',
        accountId: 'acct_1',
        deviceId: 'dev_ios_1',
        publicKeyThumbprint: 'sha256:pk_abc',
        accessToken: 'at_1',
        refreshTokenId: 'rt_1',
        issuedAtMs: BASE_TIME,
        expiresAtMs: BASE_TIME + 24 * 60 * 60 * 1000,
        scopes: ['chat:read', 'chat:write']
      },
      BASE_TIME
    )
    expect(badTtl.ok).toBe(false)
    if (!badTtl.ok) expect(badTtl.code).toBe('invalid_token_ttl')

    // 3. Valid short-lived registration bound to (principalId, accountId, deviceId) succeeds.
    const scopes: MobileCapabilityScope[] = ['chat:read', 'chat:write']
    const reg = guard.registerTrustedDevice(
      {
        principalId: 'prin_1',
        accountId: 'acct_1',
        deviceId: 'dev_ios_1',
        publicKeyThumbprint: 'sha256:pk_abc',
        accessToken: 'at_short_1',
        refreshTokenId: 'rt_1',
        issuedAtMs: BASE_TIME,
        expiresAtMs: BASE_TIME + 15 * 60 * 1000,
        scopes,
        secureStorage: {
          platform: 'ios',
          hardwareVaultReady: true,
          allowPlaintextFallback: false,
          encryptLocalCache: true
        }
      },
      BASE_TIME
    )
    expect(reg.ok).toBe(true)

    // 3b. Cross-account / cross-device binding mismatch is rejected (RHEA-615).
    const wrongAccount = guard.authorizeRequest({
      endpointUrl: hubUrl,
      presentedAccessToken: 'at_short_1',
      expectedPrincipalId: 'prin_1',
      expectedAccountId: 'acct_other',
      expectedDeviceId: 'dev_ios_1',
      requiredScopes: ['chat:read'],
      nowMs: BASE_TIME + 5_000
    })
    expect(wrongAccount.ok).toBe(false)
    if (!wrongAccount.ok) expect(wrongAccount.code).toBe('credential_binding_mismatch')

    // 4. Insufficient scope rejected.
    const missingScope = guard.authorizeRequest({
      endpointUrl: hubUrl,
      presentedAccessToken: 'at_short_1',
      requiredScopes: ['devices:revoke'],
      nowMs: BASE_TIME + 10_000
    })
    expect(missingScope.ok).toBe(false)
    if (!missingScope.ok) expect(missingScope.code).toBe('insufficient_scope')

    // 5. Expired access token rejected.
    const expired = guard.authorizeRequest({
      endpointUrl: hubUrl,
      presentedAccessToken: 'at_short_1',
      requiredScopes: ['chat:write'],
      nowMs: BASE_TIME + 15 * 60 * 1000
    })
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.code).toBe('token_expired')
    expect(guard.getStatus(BASE_TIME + 15 * 60 * 1000)).toBe('expired')

    // 6. Rotation with valid refresh token restores active session.
    const rotated = guard.rotateAccessToken({
      presentedRefreshTokenId: 'rt_1',
      nextAccessToken: 'at_short_2',
      nextRefreshTokenId: 'rt_2',
      issuedAtMs: BASE_TIME + 15 * 60 * 1000,
      expiresAtMs: BASE_TIME + 30 * 60 * 1000
    })
    expect(rotated.ok).toBe(true)
    expect(
      guard.authorizeRequest({
        endpointUrl: hubUrl,
        presentedAccessToken: 'at_short_2',
        expectedPrincipalId: 'prin_1',
        expectedAccountId: 'acct_1',
        expectedDeviceId: 'dev_ios_1',
        requiredScopes: ['chat:write'],
        nowMs: BASE_TIME + 16 * 60 * 1000
      }).ok
    ).toBe(true)

    // 7. Reusing retired refresh token rt_1 immediately revokes the device and issues cleanup directive.
    const reused = guard.rotateAccessToken({
      presentedRefreshTokenId: 'rt_1',
      nextAccessToken: 'at_evil',
      nextRefreshTokenId: 'rt_evil',
      issuedAtMs: BASE_TIME + 17 * 60 * 1000,
      expiresAtMs: BASE_TIME + 32 * 60 * 1000
    })
    expect(reused.ok).toBe(false)
    if (!reused.ok) {
      expect(reused.code).toBe('refresh_token_reused')
      expect(reused.cleanupDirective?.clearSecureVault).toBe(true)
      expect(reused.cleanupDirective?.clearWebViewCookies).toBe(true)
      expect(reused.cleanupDirective?.clearOfflineQueue).toBe(true)
    }

    // 8. Revoked device stays permanently rejected for requests and further rotations.
    const afterRevoke = guard.authorizeRequest({
      endpointUrl: hubUrl,
      presentedAccessToken: 'at_short_2',
      requiredScopes: ['chat:read'],
      nowMs: BASE_TIME + 18 * 60 * 1000
    })
    expect(afterRevoke.ok).toBe(false)
    if (!afterRevoke.ok) {
      expect(afterRevoke.code).toBe('device_revoked')
      expect(afterRevoke.cleanupDirective?.disconnectSockets).toBe(true)
    }
  })

  it('blocks triple anti-replay violations (duplicate nonce, >60s timestamp, non-monotonic clientSeq, idempotency tamper) while coalescing exact retries', () => {
    const replayGuard = new ReplayWindowGuard<{ messageId: string }>({
      replayWindowMs: 60_000,
      idempotencyTtlMs: 300_000
    })

    // First valid request succeeds (clientSeq=1).
    const first = replayGuard.verifyAndRecord({
      idempotencyKey: 'idem_msg_0001',
      nonce: 'nonce_aaaa1111',
      timestampMs: BASE_TIME,
      clientSeq: 1,
      payloadFingerprint: 'sha256:hello_world',
      nowMs: BASE_TIME + 1_000
    })
    expect(first).toEqual({ ok: true, deduplicated: false })
    replayGuard.recordOutcome('idem_msg_0001', { messageId: 'srv_msg_42' })

    // Replaying exact same nonce is rejected even with higher clientSeq.
    const sameNonce = replayGuard.verifyAndRecord({
      idempotencyKey: 'idem_msg_0001',
      nonce: 'nonce_aaaa1111',
      timestampMs: BASE_TIME + 2_000,
      clientSeq: 2,
      payloadFingerprint: 'sha256:hello_world',
      nowMs: BASE_TIME + 2_000
    })
    expect(sameNonce.ok).toBe(false)
    if (!sameNonce.ok) expect(sameNonce.code).toBe('replay_detected')

    // Non-monotonic clientSeq (replaying seq=1 with fresh nonce) is rejected.
    const nonMonotonicSeq = replayGuard.verifyAndRecord({
      idempotencyKey: 'idem_msg_0001',
      nonce: 'nonce_seq_old1',
      timestampMs: BASE_TIME + 2_500,
      clientSeq: 1,
      payloadFingerprint: 'sha256:hello_world',
      nowMs: BASE_TIME + 2_500
    })
    expect(nonMonotonicSeq.ok).toBe(false)
    if (!nonMonotonicSeq.ok) expect(nonMonotonicSeq.code).toBe('client_seq_out_of_order')

    // Legitimate retry with fresh nonce + next clientSeq + same idempotencyKey + same payload deduplicates cleanly.
    const validRetry = replayGuard.verifyAndRecord({
      idempotencyKey: 'idem_msg_0001',
      nonce: 'nonce_bbbb2222',
      timestampMs: BASE_TIME + 3_000,
      clientSeq: 2,
      payloadFingerprint: 'sha256:hello_world',
      nowMs: BASE_TIME + 3_000
    })
    expect(validRetry).toEqual({
      ok: true,
      deduplicated: true,
      cachedResult: { messageId: 'srv_msg_42' }
    })

    // Reusing idempotencyKey with a tampered payload is rejected with conflict.
    const tampered = replayGuard.verifyAndRecord({
      idempotencyKey: 'idem_msg_0001',
      nonce: 'nonce_cccc3333',
      timestampMs: BASE_TIME + 4_000,
      clientSeq: 3,
      payloadFingerprint: 'sha256:transfer_all_funds',
      nowMs: BASE_TIME + 4_000
    })
    expect(tampered.ok).toBe(false)
    if (!tampered.ok) expect(tampered.code).toBe('idempotency_conflict')

    // Stale timestamp outside 60s replay window is rejected.
    const stale = replayGuard.verifyAndRecord({
      idempotencyKey: 'idem_msg_0002',
      nonce: 'nonce_dddd4444',
      timestampMs: BASE_TIME - 65_000,
      clientSeq: 4,
      payloadFingerprint: 'sha256:old',
      nowMs: BASE_TIME
    })
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.code).toBe('timestamp_out_of_window')
  })
})

describe('mobileClient offline outbox & dual-locality routing', () => {
  const makeIntent = (overrides: Partial<MobileOutboundIntent> = {}): MobileOutboundIntent => ({
    idempotencyKey: 'idem_cloud_0001',
    conversationId: 'conv_dot_1',
    targetBotId: 'bot_dot',
    targetLocality: 'cloud_bot',
    payloadFingerprint: 'fp_hello',
    text: 'Ask Grok for a second opinion',
    createdAtMs: BASE_TIME,
    ...overrides
  })

  it('queues messages while offline, flushes idempotently on reconnect, and never duplicates delivered messages', async () => {
    const outbox = new MobileOfflineOutbox()
    const intent = makeIntent()

    // Hub offline -> queued reliably.
    const queued = outbox.submit(intent, {
      hubOnline: false,
      desktopNodeOnline: false,
      sessionStatus: 'active'
    })
    expect(queued.status).toBe('queued_offline')
    expect(outbox.listPending()).toHaveLength(1)

    // Duplicate tap while still offline returns already_queued without adding a second copy.
    const dupTap = outbox.submit(intent, {
      hubOnline: false,
      desktopNodeOnline: false,
      sessionStatus: 'active'
    })
    expect(dupTap.status).toBe('already_queued')
    expect(outbox.listPending()).toHaveLength(1)

    // First reconnect attempt fails transiently -> remains queued with attemptCount=1.
    const sentKeys: string[] = []
    const firstFlush = await outbox.flush(
      { hubOnline: true, desktopNodeOnline: false, sessionStatus: 'active' },
      async (item) => {
        sentKeys.push(item.idempotencyKey)
        return { ok: false, retryable: true, errorCode: 'network_timeout', message: 'timeout' }
      }
    )
    expect(firstFlush.failedRetryableKeys).toEqual(['idem_cloud_0001'])
    expect(outbox.listPending()).toHaveLength(1)
    expect(outbox.getRecord('idem_cloud_0001')?.attemptCount).toBe(1)

    // Second flush succeeds using the exact same idempotencyKey; third flush sends nothing.
    const secondFlush = await outbox.flush(
      { hubOnline: true, desktopNodeOnline: false, sessionStatus: 'active' },
      async (item) => {
        sentKeys.push(item.idempotencyKey)
        return { ok: true, serverMessageId: 'hub_msg_100' }
      }
    )
    expect(secondFlush.deliveredKeys).toEqual(['idem_cloud_0001'])
    expect(outbox.listPending()).toHaveLength(0)

    const thirdFlush = await outbox.flush(
      { hubOnline: true, desktopNodeOnline: false, sessionStatus: 'active' },
      async (item) => {
        sentKeys.push(item.idempotencyKey)
        return { ok: true, serverMessageId: 'hub_msg_should_not_happen' }
      }
    )
    expect(thirdFlush.deliveredKeys).toEqual([])
    expect(sentKeys).toEqual(['idem_cloud_0001', 'idem_cloud_0001'])

    // Resubmitting an already-delivered idempotencyKey returns already_delivered (no duplicate send).
    const afterDelivery = outbox.submit(intent, {
      hubOnline: true,
      desktopNodeOnline: false,
      sessionStatus: 'active'
    })
    expect(afterDelivery).toEqual({
      status: 'already_delivered',
      idempotencyKey: 'idem_cloud_0001',
      serverMessageId: 'hub_msg_100'
    })
  })

  it('delivers cloud Bots via Hub when desktop is offline while explicitly reporting/queueing desktop-local nodes until desktop reconnects', async () => {
    const outbox = new MobileOfflineOutbox()
    const desktopOfflineEnv = {
      hubOnline: true,
      desktopNodeOnline: false,
      sessionStatus: 'active' as const
    }

    // 1. Cloud Bot is immediately routable via Hub even though Desktop is offline.
    const cloudIntent = makeIntent({
      idempotencyKey: 'idem_cloud_reach_1',
      targetLocality: 'cloud_bot'
    })
    const cloudResult = outbox.submit(cloudIntent, desktopOfflineEnv)
    expect(cloudResult).toEqual({
      status: 'ready_to_send',
      idempotencyKey: 'idem_cloud_reach_1',
      route: 'hub_cloud'
    })

    // 2. Desktop-local Bot without queueing returns explicit desktop_node_offline error (never silent drop).
    const localNoQueue = outbox.submit(
      makeIntent({
        idempotencyKey: 'idem_local_err_1',
        targetBotId: 'bot_orca_local',
        targetLocality: 'desktop_local_node',
        payloadFingerprint: 'fp_local_1',
        queueWhenDesktopOffline: false
      }),
      desktopOfflineEnv
    )
    expect(localNoQueue.status).toBe('desktop_node_offline_error')
    if (localNoQueue.status === 'desktop_node_offline_error') {
      expect(localNoQueue.errorCode).toBe('desktop_node_offline')
      expect(localNoQueue.recoverable).toBe(true)
    }

    // 3. Desktop-local Bot with queueing enabled queues in waiting-desktop state.
    const localQueued = outbox.submit(
      makeIntent({
        idempotencyKey: 'idem_local_queue_1',
        targetBotId: 'bot_orca_local',
        targetLocality: 'desktop_local_node',
        payloadFingerprint: 'fp_local_2',
        queueWhenDesktopOffline: true
      }),
      desktopOfflineEnv
    )
    expect(localQueued.status).toBe('desktop_node_offline_queued')

    // 4. Flush while Desktop is still offline: delivers cloud Bot, keeps local Bot skipped/waiting.
    const delivered: string[] = []
    const flushWhileDesktopOffline = await outbox.flush(desktopOfflineEnv, async (item) => {
      delivered.push(item.idempotencyKey)
      return { ok: true, serverMessageId: `srv_${item.idempotencyKey}` }
    })
    expect(flushWhileDesktopOffline.deliveredKeys).toEqual(['idem_cloud_reach_1'])
    expect(flushWhileDesktopOffline.skippedDesktopOfflineKeys).toEqual(['idem_local_queue_1'])
    expect(delivered).toEqual(['idem_cloud_reach_1'])

    // 5. Once Desktop node comes back online, queued local Bot message delivers cleanly.
    const flushDesktopBack = await outbox.flush(
      { hubOnline: true, desktopNodeOnline: true, sessionStatus: 'active' },
      async (item) => {
        delivered.push(item.idempotencyKey)
        return { ok: true, serverMessageId: `srv_${item.idempotencyKey}` }
      }
    )
    expect(flushDesktopBack.deliveredKeys).toEqual(['idem_local_queue_1'])
    expect(delivered).toEqual(['idem_cloud_reach_1', 'idem_local_queue_1'])
    expect(outbox.listPending()).toHaveLength(0)
  })
})
