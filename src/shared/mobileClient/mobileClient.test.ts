import { describe, expect, it } from 'vitest'
import {
  containsSensitiveField,
  evaluateMobileCapability,
  evaluateQuotaView,
  MOBILE_CAPABILITY_MATRIX,
  sanitizeMobileViewPayload,
  type HubSessionScopes,
  type MobileCapabilityScope
} from './capabilityMatrix'
import {
  DEFAULT_MAX_ACCESS_TOKEN_TTL_MS,
  DEFAULT_REFRESH_GRACE_WINDOW_MS,
  MobileHubSessionGuard,
  MobileOfflineOutbox,
  ReplayWindowGuard,
  validateHubEndpoint,
  validateSecureStorageConfig,
  type MobileOutboundIntent
} from './sessionGuard'

const BASE_TIME = 1_750_000_000_000

const DEFAULT_RESOURCE_SCOPES: HubSessionScopes = {
  tenantId: 'tenant_lthero',
  allowedConversationIds: ['conv_dot_1', 'room_board_1'],
  allowedAccountIds: ['acct_1'],
  allowedDeviceIds: ['dev_ios_1', 'dev_and_1'],
  allowedAgentTools: ['bot_grok_work:web_search'],
  allowedArtifactIds: ['art_1'],
  allowedActions: ['read', 'write', 'sync', 'execute']
}

describe('mobileClient capabilityMatrix (2D Action Scope × Resource ACL)', () => {
  it('covers P0, P1, and P2 tiers with deterministic degradation across API, scope, approval, and desktop-offline states', () => {
    const tiers = new Set(MOBILE_CAPABILITY_MATRIX.map((item) => item.tier))
    expect(tiers).toEqual(new Set(['P0', 'P1', 'P2']))

    // Cloud Bot send stays available via Hub even when Desktop local node is offline.
    const cloudSend = evaluateMobileCapability('chat.cloud_bot.send', {
      hubOnline: true,
      desktopNodeOnline: false,
      grantedScopes: ['chat:read', 'chat:write'],
      resourceScopes: DEFAULT_RESOURCE_SCOPES,
      resourceTarget: { resourceType: 'room', resourceId: 'conv_dot_1' }
    })
    expect(cloudSend.presentation).toBe('available')
    expect(cloudSend.canWrite).toBe(true)

    // Desktop-local Bot send degrades explicitly when Desktop node is offline.
    const localSendOffline = evaluateMobileCapability('chat.local_node_bot.send', {
      hubOnline: true,
      desktopNodeOnline: false,
      grantedScopes: ['chat:read', 'chat:write'],
      resourceScopes: DEFAULT_RESOURCE_SCOPES,
      resourceTarget: { resourceType: 'room', resourceId: 'conv_dot_1' }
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
      resourceScopes: DEFAULT_RESOURCE_SCOPES,
      resourceTarget: { resourceType: 'device', resourceId: 'dev_ios_1' },
      approvalGranted: false
    })
    expect(needsApproval.presentation).toBe('requires_approval')
    expect(needsApproval.requiresApproval).toBe(true)
    expect(needsApproval.canWrite).toBe(false)

    const approved = evaluateMobileCapability('devices.trusted.revoke', {
      hubOnline: true,
      desktopNodeOnline: false,
      grantedScopes: ['devices:read', 'devices:revoke'],
      resourceScopes: DEFAULT_RESOURCE_SCOPES,
      resourceTarget: { resourceType: 'device', resourceId: 'dev_ios_1' },
      approvalGranted: true
    })
    expect(approved.presentation).toBe('available')
    expect(approved.canWrite).toBe(true)

    // Missing provider API degrades to read_only when fallback is supported.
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

  it('enforces 2D authorization (Action Scope × Resource ACL) and proves client capability advertisement never grants access', () => {
    // 1. Client advertises capabilities but has zero action scopes -> denied.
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

    // 2. Action scope present (`rooms:write`) but target conversation/room NOT in HubSessionScopes -> denied (`room_unauthorized`).
    const unauthorizedRoom = evaluateMobileCapability('rooms.cloud_collab.participate', {
      hubOnline: true,
      desktopNodeOnline: true,
      grantedScopes: ['rooms:read', 'rooms:write'],
      resourceScopes: DEFAULT_RESOURCE_SCOPES,
      resourceTarget: { resourceType: 'room', resourceId: 'room_secret_other_user' }
    })
    expect(unauthorizedRoom.presentation).toBe('unsupported')
    expect(unauthorizedRoom.reasonCode).toBe('room_unauthorized')
    expect(unauthorizedRoom.canRead).toBe(false)
    expect(unauthorizedRoom.canWrite).toBe(false)

    // 3. Action scope present + target attachment missing from allowedArtifactIds -> denied (`attachment_unauthorized`).
    const unauthorizedArtifact = evaluateMobileCapability('transcript.export', {
      hubOnline: true,
      desktopNodeOnline: true,
      grantedScopes: ['export:read'],
      resourceScopes: DEFAULT_RESOURCE_SCOPES,
      resourceTarget: { resourceType: 'attachment', resourceId: 'art_forbidden' }
    })
    expect(unauthorizedArtifact.presentation).toBe('unsupported')
    expect(unauthorizedArtifact.reasonCode).toBe('attachment_unauthorized')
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

describe('mobileClient sessionGuard security controls (RHEA-615 & RHEA-622 aligned)', () => {
  it('defaults omitted minTlsVersion to TLSv1.3 and rejects cleartext, TLS<1.3, insecure overrides, and query tokens', () => {
    // Omitted minTlsVersion explicitly defaults to TLSv1.3 on non-loopback HTTPS/WSS.
    const defaultHttps = validateHubEndpoint('https://hub.botark.internal:8443/v1')
    expect(defaultHttps.ok).toBe(true)
    if (defaultHttps.ok) expect(defaultHttps.enforcedMinTlsVersion).toBe('TLSv1.3')

    const defaultWss = validateHubEndpoint('wss://hub.botark.internal/v1/events')
    expect(defaultWss.ok).toBe(true)
    if (defaultWss.ok) expect(defaultWss.enforcedMinTlsVersion).toBe('TLSv1.3')

    // Cleartext LAN / remote hosts must always be rejected with RHEA-615 code `tls_required_for_non_loopback`.
    const lanHttp = validateHubEndpoint('http://192.168.1.20:19472/api/mobile/v1/snapshot')
    expect(lanHttp.ok).toBe(false)
    if (!lanHttp.ok) expect(lanHttp.code).toBe('tls_required_for_non_loopback')

    const remoteWs = validateHubEndpoint('ws://hub.example.com/v1/ws')
    expect(remoteWs.ok).toBe(false)
    if (!remoteWs.ok) expect(remoteWs.code).toBe('tls_required_for_non_loopback')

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

    // Non-loopback TLS version downgrade (< TLS 1.3) is rejected.
    const tls12 = validateHubEndpoint('https://hub.botark.internal/v1', { minTlsVersion: 'TLSv1.2' })
    expect(tls12.ok).toBe(false)
    if (!tls12.ok) expect(tls12.code).toBe('tls_version_too_low')
  })

  it('enforces Android/iOS secure storage fail-closed policy (forbids plaintext fallback and silent Keychain write ignores)', () => {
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

    // iOS KeychainStore swallowing OSStatus (`_ = status`) is explicitly rejected.
    const iosSilentPersist = validateSecureStorageConfig({
      platform: 'ios',
      hardwareVaultReady: true,
      allowPlaintextFallback: false,
      encryptLocalCache: true,
      verifyPersistErrors: false
    })
    expect(iosSilentPersist.ok).toBe(false)
    if (!iosSilentPersist.ok) expect(iosSilentPersist.code).toBe('unverified_persist_forbidden')
  })

  it('enforces 15-minute TTL cap, RHEA-615 SSOT error codes & 15s grace window, 2D authorization, and single-flight refresh mutex without false self-destruct', async () => {
    expect(DEFAULT_MAX_ACCESS_TOKEN_TTL_MS).toBe(15 * 60 * 1_000)
    expect(DEFAULT_REFRESH_GRACE_WINDOW_MS).toBe(15_000)

    const guard = new MobileHubSessionGuard()
    const hubUrl = 'https://hub.botark.internal/v1/messages'

    // 1. Unregistered device returns RHEA-615 `device_not_registered`.
    const unreg = guard.authorizeRequest({ endpointUrl: hubUrl, nowMs: BASE_TIME })
    expect(unreg.ok).toBe(false)
    if (!unreg.ok) expect(unreg.code).toBe('device_not_registered')

    // 2. TTL > 15 minutes (e.g. 16 minutes) is rejected (`credential_ttl_exceeded`).
    const tooLongTtl = guard.registerTrustedDevice(
      {
        sessionTokenId: 'st_too_long',
        principalId: 'prin_1',
        accountId: 'acct_1',
        deviceId: 'dev_ios_1',
        publicKeyFingerprint: 'fp_ios_001',
        accessToken: 'at_1',
        refreshTokenId: 'rt_1',
        issuedAtMs: BASE_TIME,
        expiresAtMs: BASE_TIME + 16 * 60 * 1_000,
        actionScopes: ['chat:read', 'chat:write'],
        resourceScopes: DEFAULT_RESOURCE_SCOPES
      },
      BASE_TIME
    )
    expect(tooLongTtl.ok).toBe(false)
    if (!tooLongTtl.ok) expect(tooLongTtl.code).toBe('credential_ttl_exceeded')

    // 3. Valid 15-minute registration with `publicKeyFingerprint` succeeds.
    const actionScopes: MobileCapabilityScope[] = ['chat:read', 'chat:write']
    const reg = guard.registerTrustedDevice(
      {
        sessionTokenId: 'st_1',
        principalId: 'prin_1',
        accountId: 'acct_1',
        deviceId: 'dev_ios_1',
        publicKeyFingerprint: 'fp_ios_001',
        accessToken: 'at_short_1',
        refreshTokenId: 'rt_1',
        issuedAtMs: BASE_TIME,
        expiresAtMs: BASE_TIME + 15 * 60 * 1_000,
        actionScopes,
        resourceScopes: DEFAULT_RESOURCE_SCOPES,
        secureStorage: {
          platform: 'ios',
          hardwareVaultReady: true,
          allowPlaintextFallback: false,
          encryptLocalCache: true,
          verifyPersistErrors: true
        }
      },
      BASE_TIME
    )
    expect(reg.ok).toBe(true)

    // 3b. Cross-account access denied (`cross_tenant_or_account_denied`) & device key mismatch (`device_credential_mismatch`).
    const wrongAccount = guard.authorizeRequest({
      endpointUrl: hubUrl,
      presentedAccessToken: 'at_short_1',
      expectedAccountId: 'acct_other',
      nowMs: BASE_TIME + 5_000
    })
    expect(wrongAccount.ok).toBe(false)
    if (!wrongAccount.ok) expect(wrongAccount.code).toBe('cross_tenant_or_account_denied')

    const wrongKey = guard.authorizeRequest({
      endpointUrl: hubUrl,
      presentedAccessToken: 'at_short_1',
      expectedPublicKeyFingerprint: 'fp_attacker',
      nowMs: BASE_TIME + 5_000
    })
    expect(wrongKey.ok).toBe(false)
    if (!wrongKey.ok) expect(wrongKey.code).toBe('device_credential_mismatch')

    // 3c. 2D authorization: action scope OK (`chat:write`) but unauthorized conversation -> `room_unauthorized`.
    const wrongRoom = guard.authorizeRequest({
      endpointUrl: hubUrl,
      presentedAccessToken: 'at_short_1',
      requiredScopes: ['chat:write'],
      resourceTarget: { resourceType: 'room', resourceId: 'conv_unowned' },
      nowMs: BASE_TIME + 5_000
    })
    expect(wrongRoom.ok).toBe(false)
    if (!wrongRoom.ok) expect(wrongRoom.code).toBe('room_unauthorized')

    // 4. Expired access token returns RHEA-615 `credential_expired`.
    const expiredAt = BASE_TIME + 15 * 60 * 1_000
    const expired = guard.authorizeRequest({
      endpointUrl: hubUrl,
      presentedAccessToken: 'at_short_1',
      requiredScopes: ['chat:write'],
      nowMs: expiredAt
    })
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.code).toBe('credential_expired')

    // 5. Single-flight refresh mutex: 3 concurrent callers fire ONLY 1 refresh network call!
    let fetchCount = 0
    const concurrentResults = await Promise.all([
      guard.refreshWithSingleFlight(async (rt, fp) => {
        fetchCount += 1
        await new Promise((r) => setTimeout(r, 10))
        return {
          presentedRefreshTokenId: rt,
          presentedPublicKeyFingerprint: fp,
          nextSessionTokenId: 'st_2',
          nextAccessToken: 'at_short_2',
          nextRefreshTokenId: 'rt_2',
          issuedAtMs: expiredAt,
          expiresAtMs: expiredAt + 15 * 60 * 1_000,
          nowMs: expiredAt
        }
      }),
      guard.refreshWithSingleFlight(async () => {
        fetchCount += 1
        throw new Error('should be coalesced')
      }),
      guard.refreshWithSingleFlight(async () => {
        fetchCount += 1
        throw new Error('should be coalesced')
      })
    ])
    expect(fetchCount).toBe(1)
    expect(concurrentResults.every((r) => r.ok && r.sessionTokenId === 'st_2')).toBe(true)

    // 6. Weak-network retry of rt_1 WITHIN 15s SSOT grace window with SAME publicKeyFingerprint succeeds idempotently (NO self-destruct!).
    const graceRetry = guard.rotateAccessToken({
      presentedRefreshTokenId: 'rt_1',
      presentedPublicKeyFingerprint: 'fp_ios_001',
      nextSessionTokenId: 'st_ignored',
      nextAccessToken: 'at_ignored',
      nextRefreshTokenId: 'rt_ignored',
      issuedAtMs: expiredAt + 14_000,
      expiresAtMs: expiredAt + 14_000 + 15 * 60 * 1_000,
      nowMs: expiredAt + 14_000
    })
    expect(graceRetry.ok).toBe(true)
    if (graceRetry.ok) {
      expect(graceRetry.idempotentGraceRetry).toBe(true)
      expect(graceRetry.sessionTokenId).toBe('st_2')
      expect(graceRetry.refreshTokenId).toBe('rt_2')
      expect(graceRetry.sessionExpiresAtMs).toBe(expiredAt + 15 * 60 * 1_000)
    }
    expect(guard.getStatus(expiredAt + 14_500)).toBe('active')

    // 7. Reusing rt_1 with a DIFFERENT publicKeyFingerprint (attacker replay even inside grace window) revokes immediately!
    const attackerReplay = guard.rotateAccessToken({
      presentedRefreshTokenId: 'rt_1',
      presentedPublicKeyFingerprint: 'fp_stolen_device',
      nextSessionTokenId: 'st_evil',
      nextAccessToken: 'at_evil',
      nextRefreshTokenId: 'rt_evil',
      issuedAtMs: expiredAt + 6_000,
      expiresAtMs: expiredAt + 6_000 + 15 * 60 * 1_000,
      nowMs: expiredAt + 6_000
    })
    expect(attackerReplay.ok).toBe(false)
    if (!attackerReplay.ok) {
      expect(attackerReplay.code).toBe('refresh_token_reused')
      expect(attackerReplay.cleanupDirective?.clearSecureVault).toBe(true)
      expect(attackerReplay.cleanupDirective?.clearOfflineQueue).toBe(true)
    }

    // 8. Revoked device stays permanently rejected (`device_revoked`).
    const afterRevoke = guard.authorizeRequest({
      endpointUrl: hubUrl,
      presentedAccessToken: 'at_short_2',
      nowMs: expiredAt + 7_000
    })
    expect(afterRevoke.ok).toBe(false)
    if (!afterRevoke.ok) expect(afterRevoke.code).toBe('device_revoked')
  })

  it('uses per-device sliding-bitmap seq windows so weak-network out-of-order concurrent requests pass while replays fail', () => {
    const replayGuard = new ReplayWindowGuard<{ messageId: string }>({
      replayWindowMs: 60_000,
      idempotencyTtlMs: 300_000,
      seqWindowSize: 64
    })

    // Out-of-order concurrent arrival on dev_ios_1: seq=12 arrives BEFORE seq=11 -> BOTH pass!
    const seq12 = replayGuard.verifyAndRecord({
      deviceId: 'dev_ios_1',
      idempotencyKey: 'idem_msg_0012',
      nonce: 'nonce_aaaa0012',
      timestampMs: BASE_TIME,
      clientSeq: 12,
      payloadFingerprint: 'fp_12',
      nowMs: BASE_TIME + 500
    })
    expect(seq12).toEqual({ ok: true, deduplicated: false })

    const seq11 = replayGuard.verifyAndRecord({
      deviceId: 'dev_ios_1',
      idempotencyKey: 'idem_msg_0011',
      nonce: 'nonce_aaaa0011',
      timestampMs: BASE_TIME + 200,
      clientSeq: 11,
      payloadFingerprint: 'fp_11',
      nowMs: BASE_TIME + 600
    })
    expect(seq11).toEqual({ ok: true, deduplicated: false })
    replayGuard.recordOutcome('dev_ios_1', 'idem_msg_0011', { messageId: 'srv_11' })

    // Replaying seq=11 (even with a fresh nonce) is blocked as `replay_seq_duplicate`.
    const replaySeq11 = replayGuard.verifyAndRecord({
      deviceId: 'dev_ios_1',
      idempotencyKey: 'idem_msg_0011',
      nonce: 'nonce_fresh_11',
      timestampMs: BASE_TIME + 700,
      clientSeq: 11,
      payloadFingerprint: 'fp_11',
      nowMs: BASE_TIME + 700
    })
    expect(replaySeq11.ok).toBe(false)
    if (!replaySeq11.ok) expect(replaySeq11.code).toBe('replay_seq_duplicate')

    // Replaying exact same nonce is blocked as `replay_nonce_reused`.
    const sameNonce = replayGuard.verifyAndRecord({
      deviceId: 'dev_ios_1',
      idempotencyKey: 'idem_msg_0013',
      nonce: 'nonce_aaaa0012',
      timestampMs: BASE_TIME + 800,
      clientSeq: 13,
      payloadFingerprint: 'fp_13',
      nowMs: BASE_TIME + 800
    })
    expect(sameNonce.ok).toBe(false)
    if (!sameNonce.ok) expect(sameNonce.code).toBe('replay_nonce_reused')

    // Legitimate idempotent retry with fresh nonce + new seq=13 deduplicates cleanly.
    const validRetry = replayGuard.verifyAndRecord({
      deviceId: 'dev_ios_1',
      idempotencyKey: 'idem_msg_0011',
      nonce: 'nonce_retry_13',
      timestampMs: BASE_TIME + 900,
      clientSeq: 13,
      payloadFingerprint: 'fp_11',
      nowMs: BASE_TIME + 900
    })
    expect(validRetry).toEqual({
      ok: true,
      deduplicated: true,
      cachedResult: { messageId: 'srv_11' }
    })

    // Advancing seq to 80 and sending seq=10 (> 64 behind) is blocked as `replay_seq_out_of_window`.
    const seq80 = replayGuard.verifyAndRecord({
      deviceId: 'dev_ios_1',
      idempotencyKey: 'idem_msg_0080',
      nonce: 'nonce_aaaa0080',
      timestampMs: BASE_TIME + 950,
      clientSeq: 80,
      payloadFingerprint: 'fp_80',
      nowMs: BASE_TIME + 950
    })
    expect(seq80).toEqual({ ok: true, deduplicated: false })

    const outOfWindowSeq = replayGuard.verifyAndRecord({
      deviceId: 'dev_ios_1',
      idempotencyKey: 'idem_msg_0010',
      nonce: 'nonce_aaaa0010',
      timestampMs: BASE_TIME + 960,
      clientSeq: 10,
      payloadFingerprint: 'fp_10',
      nowMs: BASE_TIME + 960
    })
    expect(outOfWindowSeq.ok).toBe(false)
    if (!outOfWindowSeq.ok) expect(outOfWindowSeq.code).toBe('replay_seq_out_of_window')

    // Per-device bucketing: dev_and_2 starting at clientSeq=1 is NOT blocked by dev_ios_1's seq=13!
    const otherDeviceSeq1 = replayGuard.verifyAndRecord({
      deviceId: 'dev_and_2',
      idempotencyKey: 'idem_and_0001',
      nonce: 'nonce_aaaa0012', // Even same nonce string is bucketed per deviceId
      timestampMs: BASE_TIME + 1_000,
      clientSeq: 1,
      payloadFingerprint: 'fp_and_1',
      nowMs: BASE_TIME + 1_000
    })
    expect(otherDeviceSeq1).toEqual({ ok: true, deduplicated: false })

    // Stale timestamp (> 60s skew) is blocked as `replay_timestamp_skew`.
    const stale = replayGuard.verifyAndRecord({
      deviceId: 'dev_ios_1',
      idempotencyKey: 'idem_msg_0014',
      nonce: 'nonce_stale_14',
      timestampMs: BASE_TIME - 65_000,
      clientSeq: 14,
      payloadFingerprint: 'fp_14',
      nowMs: BASE_TIME
    })
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.code).toBe('replay_timestamp_skew')
  })
})

describe('mobileClient offline outbox & dual-locality routing (concurrency & revocation safe)', () => {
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

  it('marks online ready_to_send accurately, prevents concurrent flush double-send via in_flight mutex, and deduplicates retries', async () => {
    const outbox = new MobileOfflineOutbox()
    const intent = makeIntent()

    // Online submit must record state === 'ready_to_send' (NEVER 'queued_offline').
    const ready = outbox.submit(intent, {
      hubOnline: true,
      desktopNodeOnline: false,
      sessionStatus: 'active'
    })
    expect(ready).toEqual({
      status: 'ready_to_send',
      idempotencyKey: 'idem_cloud_0001',
      route: 'hub_cloud'
    })
    expect(outbox.getRecord('idem_cloud_0001')?.state).toBe('ready_to_send')

    // Concurrent flush() calls during network jitter MUST NOT double-send; record transitions to 'in_flight'.
    const observedStatesDuringDispatch: string[] = []
    let dispatchCount = 0
    const [flush1, flush2] = await Promise.all([
      outbox.flush({ hubOnline: true, desktopNodeOnline: false, sessionStatus: 'active' }, async (item) => {
        dispatchCount += 1
        observedStatesDuringDispatch.push(outbox.getRecord(item.idempotencyKey)?.state ?? 'missing')
        await new Promise((r) => setTimeout(r, 15))
        return { ok: true, serverMessageId: 'hub_msg_100' }
      }),
      outbox.flush({ hubOnline: true, desktopNodeOnline: false, sessionStatus: 'active' }, async () => {
        dispatchCount += 1
        return { ok: true, serverMessageId: 'hub_msg_duplicate' }
      })
    ])

    expect(dispatchCount).toBe(1)
    expect(observedStatesDuringDispatch).toEqual(['in_flight'])
    expect(flush1.deliveredKeys).toEqual(['idem_cloud_0001'])
    expect(flush2.coalesced).toBe(true)
    expect(outbox.listPending()).toHaveLength(0)

    // Resubmitting an already-delivered idempotencyKey returns already_delivered.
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

  it('aborts flush immediately and purges local queue when server responds with device_revoked', async () => {
    const outbox = new MobileOfflineOutbox()
    outbox.submit(makeIntent({ idempotencyKey: 'idem_rev_1', payloadFingerprint: 'fp_1' }), {
      hubOnline: false,
      desktopNodeOnline: false,
      sessionStatus: 'active'
    })
    outbox.submit(makeIntent({ idempotencyKey: 'idem_rev_2', payloadFingerprint: 'fp_2' }), {
      hubOnline: false,
      desktopNodeOnline: false,
      sessionStatus: 'active'
    })
    expect(outbox.listPending()).toHaveLength(2)

    const dispatched: string[] = []
    const summary = await outbox.flush(
      { hubOnline: true, desktopNodeOnline: true, sessionStatus: 'active' },
      async (item) => {
        dispatched.push(item.idempotencyKey)
        return { ok: false, retryable: false, errorCode: 'device_revoked', message: 'Device revoked' }
      }
    )

    // Loop must break after first message and purge the entire queue (idem_rev_2 never sent!).
    expect(dispatched).toEqual(['idem_rev_1'])
    expect(summary.abortedByRevocation).toBe(true)
    expect(outbox.listPending()).toHaveLength(0)
    expect(outbox.getRecord('idem_rev_1')).toBeUndefined()
    expect(outbox.getRecord('idem_rev_2')).toBeUndefined()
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

    // 2. Desktop-local Bot without queueing returns explicit desktop_node_offline error.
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

    // 4. Flush while Desktop is still offline: delivers cloud Bot, keeps local Bot waiting.
    const delivered: string[] = []
    const flushWhileDesktopOffline = await outbox.flush(desktopOfflineEnv, async (item) => {
      delivered.push(item.idempotencyKey)
      return { ok: true, serverMessageId: `srv_${item.idempotencyKey}` }
    })
    expect(flushWhileDesktopOffline.deliveredKeys).toEqual(['idem_cloud_reach_1'])
    expect(flushWhileDesktopOffline.skippedDesktopOfflineKeys).toEqual(['idem_local_queue_1'])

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
