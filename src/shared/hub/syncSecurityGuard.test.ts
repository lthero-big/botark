import { describe, expect, it } from 'vitest'
import { sha256Hex } from './crypto'
import {
  consumePairingTicket,
  DEFAULT_MAX_CREDENTIAL_TTL_MS,
  DEFAULT_REFRESH_GRACE_WINDOW_MS,
  evaluateRefreshTokenRotation,
  evaluateSyncSecurityGate,
  resolveOfflineMutationConflict,
  revokeDeviceAndCredentials,
  signSyncEnvelopeHmac,
  type HubSyncSecurityState
} from './syncSecurityGuard'
import type {
  Artifact,
  HubTransportContext,
  Message,
  PairingTicket,
  RefreshTokenRecord,
  RegisteredDevice,
  ShortLivedSessionCredential,
  SignedSyncEnvelope
} from './types'

const NOW = 1_760_000_000_000
const TENANT = 'tenant_lthero'
const ACCOUNT = 'acct_personal'
const PRINCIPAL = 'user_lthero'
const MAC_KEY_IPHONE = 'mac_key_iphone_secret_v1'
const PAYLOAD_BODY = JSON.stringify({ op: 'sync', limit: 50 })
const PAYLOAD_HASH = sha256Hex(PAYLOAD_BODY)

const TLS13_REMOTE: HubTransportContext = {
  isTls: true,
  isLoopback: false,
  tlsVersion: '1.3',
  clientIp: '203.0.113.10'
}

function makeBaseState() {
  const deviceA: RegisteredDevice = {
    deviceId: 'dev_iphone_1',
    tenantId: TENANT,
    accountId: ACCOUNT,
    principalId: PRINCIPAL,
    name: 'Lthero iPhone',
    kind: 'ios',
    publicKeyFingerprint: 'fp_ios_001',
    capabilities: ['push_notifications', 'offline_queue'],
    exposedBotIds: [],
    online: true,
    lastSeenAtMs: NOW - 2_000,
    pairedAtMs: NOW - 86_400_000
  }
  const deviceB: RegisteredDevice = {
    deviceId: 'dev_mac_bridge',
    tenantId: TENANT,
    accountId: ACCOUNT,
    principalId: PRINCIPAL,
    name: 'MacBook Desktop Bridge',
    kind: 'desktop_mac',
    publicKeyFingerprint: 'fp_mac_001',
    capabilities: ['local_adapters', 'local_files', 'local_mcp'],
    exposedBotIds: ['bot_dot_main', 'bot_grok_work'],
    online: true,
    lastSeenAtMs: NOW - 1_000,
    pairedAtMs: NOW - 86_400_000
  }

  const credA: ShortLivedSessionCredential = {
    sessionTokenId: 'tok_short_001',
    refreshTokenId: 'ref_001',
    tenantId: TENANT,
    accountId: ACCOUNT,
    principalId: PRINCIPAL,
    deviceId: 'dev_iphone_1',
    publicKeyFingerprint: 'fp_ios_001',
    issuedAtMs: NOW - 60_000,
    expiresAtMs: NOW + 10 * 60_000, // 11m TTL (<= 15m ceiling)
    scopes: {
      tenantId: TENANT,
      allowedConversationIds: ['conv_board_01'],
      allowedAccountIds: [ACCOUNT],
      allowedDeviceIds: ['dev_iphone_1'],
      allowedAgentTools: ['bot_grok_work:list_agents'],
      allowedArtifactIds: ['art_brief_v1'],
      allowedActions: ['read', 'sync', 'execute']
    }
  }

  const refreshA: RefreshTokenRecord = {
    refreshTokenId: 'ref_001',
    tenantId: TENANT,
    accountId: ACCOUNT,
    principalId: PRINCIPAL,
    deviceId: 'dev_iphone_1',
    publicKeyFingerprint: 'fp_ios_001',
    issuedAtMs: NOW - 60_000,
    expiresAtMs: NOW + 7 * 86_400_000
  }

  const artifactBrief: Artifact = {
    id: 'art_brief_v1',
    tenantId: TENANT,
    accountId: ACCOUNT,
    conversationId: 'conv_board_01',
    kind: 'decision_brief',
    title: 'Brief v1',
    storageMode: 'hub_blob',
    uriRef: 'hub://art_brief_v1',
    acl: { scope: 'all' },
    createdBy: PRINCIPAL,
    createdAtMs: NOW - 10_000
  }

  const devices = new Map<string, RegisteredDevice>([
    [deviceA.deviceId, deviceA],
    [deviceB.deviceId, deviceB]
  ])
  const credentials = new Map<string, ShortLivedSessionCredential>([[credA.sessionTokenId, credA]])
  const refreshTokens = new Map<string, RefreshTokenRecord>([[refreshA.refreshTokenId, refreshA]])

  const state: HubSyncSecurityState = {
    devices,
    credentials,
    deviceMacKeys: new Map([['dev_iphone_1', MAC_KEY_IPHONE]]),
    liveRoomMembers: new Map([[`${TENANT}:conv_board_01`, new Set([PRINCIPAL])]]),
    artifacts: new Map([[artifactBrief.id, artifactBrief]]),
    seenNonces: new Set(['dev_iphone_1:nonce_already_used']),
    replayWindowsByDevice: new Map([['dev_iphone_1', { highestSeq: 10, seenInWindow: new Set([8, 9, 10]) }]]),
    preAuthRequestsByIp: new Map([['203.0.113.10', [NOW - 5_000]]]),
    recentRequestTimestampsByDevice: new Map([['dev_iphone_1', [NOW - 5_000, NOW - 2_000]]]),
    nowMs: NOW
  }
  return { devices, credentials, refreshTokens, state }
}

function makeSignedEnvelope(overrides: Partial<SignedSyncEnvelope> = {}, macKey = MAC_KEY_IPHONE): SignedSyncEnvelope {
  const base: Omit<SignedSyncEnvelope, 'signature'> = {
    envelopeId: 'env_001',
    tenantId: TENANT,
    accountId: ACCOUNT,
    sessionTokenId: 'tok_short_001',
    deviceId: 'dev_iphone_1',
    publicKeyFingerprint: 'fp_ios_001',
    nonce: 'nonce_fresh_11',
    clientSeq: 11,
    sentAtMs: NOW - 1_000,
    resourceType: 'room',
    resourceId: 'conv_board_01',
    action: 'sync',
    payloadHash: PAYLOAD_HASH,
    payloadBody: PAYLOAD_BODY,
    ...overrides
  }
  const signature = overrides.signature ?? signSyncEnvelopeHmac(base, macKey)
  return { ...base, signature }
}

describe('syncSecurityGuard — TLS 1.3, pre-auth rate limit, opaque 401 & credential TTL ceiling', () => {
  it('allows a valid TLS 1.3 signed envelope and emits whitelist-only structured audit (zero rawSummary)', () => {
    const { state } = makeBaseState()
    const verdict = evaluateSyncSecurityGate(makeSignedEnvelope(), TLS13_REMOTE, state)
    expect(verdict.decision).toBe('allow')
    if (verdict.decision === 'allow') {
      expect(verdict.httpStatus).toBe(200)
      expect(verdict.audit.sessionTokenHashPrefix).toMatch(/^[0-9a-f]{16}$/)
      expect(verdict.audit.sessionTokenHashPrefix).not.toContain('tok_short_001')
      expect('rawSummary' in verdict.audit).toBe(false)
    }
  })

  it('enforces pre-auth IP rate limiting BEFORE device/credential lookup', () => {
    const { state } = makeBaseState()
    const limited = evaluateSyncSecurityGate(
      makeSignedEnvelope({ deviceId: 'dev_nonexistent', signature: 'bad' }),
      TLS13_REMOTE,
      {
        ...state,
        preAuthIpMaxRequests: 1
      }
    )
    expect(limited.decision).toBe('deny')
    if (limited.decision === 'deny') {
      expect(limited.httpStatus).toBe(429)
      expect(limited.denyCode).toBe('rate_limit_exceeded')
    }
  })

  it('blocks plaintext remote connections AND TLS 1.2 downgrades', () => {
    const { state } = makeBaseState()

    const plaintext = evaluateSyncSecurityGate(makeSignedEnvelope(), { isTls: false, isLoopback: false }, state)
    expect(plaintext.decision).toBe('deny')
    if (plaintext.decision === 'deny') expect(plaintext.denyCode).toBe('tls_required_for_non_loopback')

    const tls12 = evaluateSyncSecurityGate(
      makeSignedEnvelope(),
      { isTls: true, isLoopback: false, tlsVersion: '1.2' },
      state
    )
    expect(tls12.decision).toBe('deny')
    if (tls12.decision === 'deny') expect(tls12.denyCode).toBe('tls_version_unsupported')
  })

  it('returns opaque 401 authentication_failed to prevent device-ID enumeration and rejects overlong TTL & bad signatures', () => {
    const { credentials, state } = makeBaseState()

    const unknownDev = evaluateSyncSecurityGate(makeSignedEnvelope({ deviceId: 'dev_ghost' }), TLS13_REMOTE, state)
    const badSig = evaluateSyncSecurityGate(makeSignedEnvelope({ signature: '00'.repeat(32) }), TLS13_REMOTE, state)
    const badPayload = evaluateSyncSecurityGate(
      makeSignedEnvelope({ payloadBody: '{"tampered":true}' }),
      TLS13_REMOTE,
      state
    )
    const badKeyFp = evaluateSyncSecurityGate(
      makeSignedEnvelope({ publicKeyFingerprint: 'fp_attacker' }),
      TLS13_REMOTE,
      state
    )

    for (const v of [unknownDev, badSig, badPayload, badKeyFp]) {
      expect(v.decision).toBe('deny')
      if (v.decision === 'deny') {
        expect(v.httpStatus).toBe(401)
        expect(v.publicErrorCode).toBe('authentication_failed')
      }
    }

    // RHEA-621 #1: Credential TTL > 15m MUST be rejected!
    const overlongCred: ShortLivedSessionCredential = {
      ...credentials.get('tok_short_001')!,
      issuedAtMs: NOW - 1_000,
      expiresAtMs: NOW - 1_000 + DEFAULT_MAX_CREDENTIAL_TTL_MS + 60_000
    }
    const overlong = evaluateSyncSecurityGate(makeSignedEnvelope(), TLS13_REMOTE, {
      ...state,
      credentials: new Map([['tok_short_001', overlongCred]])
    })
    expect(overlong.decision).toBe('deny')
    if (overlong.decision === 'deny') {
      expect(overlong.httpStatus).toBe(401)
      expect(overlong.denyCode).toBe('credential_ttl_exceeded')
    }
  })
})

describe('syncSecurityGuard — 2D real-time auth, sliding-window concurrency, pairing/refresh & lost-device teardown', () => {
  it('enforces 2D Resource x Action, live room membership removal, joint agent+tool, and attachment parent-message auth', () => {
    const { state } = makeBaseState()

    // 1. Read-only mobile device (`allowedActions` lacks `'write'`) cannot write!
    const writeDenied = evaluateSyncSecurityGate(
      makeSignedEnvelope({ resourceType: 'room', resourceId: 'conv_board_01', action: 'write' }),
      TLS13_REMOTE,
      state
    )
    expect(writeDenied.decision).toBe('deny')
    if (writeDenied.decision === 'deny') expect(writeDenied.denyCode).toBe('action_unauthorized')

    // 2. Real-time room removal invalidates access IMMEDIATELY (even with valid 15m token!)
    const removedMember = evaluateSyncSecurityGate(makeSignedEnvelope(), TLS13_REMOTE, {
      ...state,
      liveRoomMembers: new Map([[`${TENANT}:conv_board_01`, new Set()]])
    })
    expect(removedMember.decision).toBe('deny')
    if (removedMember.decision === 'deny') expect(removedMember.denyCode).toBe('room_membership_revoked')

    // 3. Joint `agent + tool` authorization: unbound tool or wrong agentId rejected!
    const okTool = evaluateSyncSecurityGate(
      makeSignedEnvelope({ resourceType: 'tool', resourceId: 'list_agents', agentId: 'bot_grok_work', action: 'execute' }),
      TLS13_REMOTE,
      state
    )
    expect(okTool.decision).toBe('allow')

    const wrongAgentTool = evaluateSyncSecurityGate(
      makeSignedEnvelope({ resourceType: 'tool', resourceId: 'list_agents', agentId: 'bot_other', action: 'execute' }),
      TLS13_REMOTE,
      state
    )
    expect(wrongAgentTool.decision).toBe('deny')
    if (wrongAgentTool.decision === 'deny') expect(wrongAgentTool.denyCode).toBe('tool_unauthorized')

    // 4. Attachment inherits parent message retraction & live room membership
    const retractedArtifact: Artifact = {
      ...state.artifacts!.get('art_brief_v1')!,
      parentMessageRetracted: true
    }
    const artDenied = evaluateSyncSecurityGate(
      makeSignedEnvelope({ resourceType: 'attachment', resourceId: 'art_brief_v1', action: 'read' }),
      TLS13_REMOTE,
      { ...state, artifacts: new Map([['art_brief_v1', retractedArtifact]]) }
    )
    expect(artDenied.decision).toBe('deny')
    if (artDenied.decision === 'deny') expect(artDenied.denyCode).toBe('attachment_parent_inaccessible')
  })

  it('allows out-of-order concurrent mobile requests (seq=12 before seq=11) while blocking duplicate and stale replays', () => {
    const { state } = makeBaseState()

    // Request with seq=12 arrives FIRST over HTTP/2
    const r12 = evaluateSyncSecurityGate(
      makeSignedEnvelope({ envelopeId: 'e12', nonce: 'n12', clientSeq: 12 }),
      TLS13_REMOTE,
      state
    )
    expect(r12.decision).toBe('allow')
    if (r12.decision !== 'allow') return

    const stateAfter12: HubSyncSecurityState = {
      ...state,
      seenNonces: new Set([...state.seenNonces, r12.nextNonceKey]),
      replayWindowsByDevice: new Map([['dev_iphone_1', r12.nextReplayWindow]])
    }

    // Concurrent request with seq=11 arrives AFTER seq=12 -> MUST BE ALLOWED!
    const r11 = evaluateSyncSecurityGate(
      makeSignedEnvelope({ envelopeId: 'e11', nonce: 'n11', clientSeq: 11 }),
      TLS13_REMOTE,
      stateAfter12
    )
    expect(r11.decision).toBe('allow')
    if (r11.decision !== 'allow') return

    const stateAfter11: HubSyncSecurityState = {
      ...stateAfter12,
      seenNonces: new Set([...stateAfter12.seenNonces, r11.nextNonceKey]),
      replayWindowsByDevice: new Map([['dev_iphone_1', r11.nextReplayWindow]])
    }

    // Replaying seq=11 with a fresh nonce -> BLOCKED as duplicate seq!
    const dup11 = evaluateSyncSecurityGate(
      makeSignedEnvelope({ envelopeId: 'e11_dup', nonce: 'n11_new', clientSeq: 11 }),
      TLS13_REMOTE,
      stateAfter11
    )
    expect(dup11.decision).toBe('deny')
    if (dup11.decision === 'deny') expect(dup11.denyCode).toBe('replay_seq_duplicate')

    // Replaying seq way outside 64-wide window -> BLOCKED!
    const stateAt100: HubSyncSecurityState = {
      ...state,
      replayWindowsByDevice: new Map([['dev_iphone_1', { highestSeq: 100, seenInWindow: new Set([100]) }]])
    }
    const stale = evaluateSyncSecurityGate(
      makeSignedEnvelope({ envelopeId: 'e20', nonce: 'n20', clientSeq: 20 }),
      TLS13_REMOTE,
      stateAt100
    )
    expect(stale.decision).toBe('deny')
    if (stale.decision === 'deny') expect(stale.denyCode).toBe('replay_seq_out_of_window')
  })

  it('enforces one-time PairingTicket, weak-network Refresh 15s idempotent grace window, reuse revocation & lost-device teardown', () => {
    // 1. One-time PairingTicket
    const ticket: PairingTicket = {
      ticketId: 'pair_01',
      tenantId: TENANT,
      accountId: ACCOUNT,
      principalId: PRINCIPAL,
      issuedAtMs: NOW - 1_000,
      expiresAtMs: NOW + 60_000
    }
    const firstPair = consumePairingTicket(ticket, 'dev_new_android', NOW)
    expect(firstPair.ok).toBe(true)
    if (firstPair.ok) {
      const secondPair = consumePairingTicket(firstPair.consumedTicket, 'dev_attacker', NOW + 100)
      expect(secondPair).toEqual({ ok: false, denyCode: 'pairing_ticket_already_used' })
    }

    // 2. Refresh rotation + 15s weak-network idempotent retry grace window + reuse detection
    const { devices, credentials, refreshTokens } = makeBaseState()
    const device = devices.get('dev_iphone_1')!
    const refresh = refreshTokens.get('ref_001')!

    const rot1 = evaluateRefreshTokenRotation(
      {
        refreshTokenId: 'ref_001',
        deviceId: 'dev_iphone_1',
        publicKeyFingerprint: 'fp_ios_001',
        nowMs: NOW,
        newRefreshTokenId: 'ref_002',
        newSessionTokenId: 'tok_short_002'
      },
      device,
      refresh
    )
    expect(rot1.ok).toBe(true)
    if (!rot1.ok) return
    expect(rot1.idempotentGraceReplay).toBe(false)
    expect(rot1.refreshTokenId).toBe('ref_002')
    expect(rot1.sessionExpiresAtMs).toBe(NOW + DEFAULT_MAX_CREDENTIAL_TTL_MS)
    expect(rot1.updatedPreviousRecord.cachedRotatedSessionExpiresAtMs).toBe(rot1.sessionExpiresAtMs)

    // Weak-network packet drop retry 5s later from SAME device with matching PoP -> idempotent grace return!
    // Must expose top-level `refreshTokenId` and `sessionExpiresAtMs` identical to `rot1` so the next
    // 15-minute refresh cycle does not self-destruct with `refresh_token_reused`.
    const graceRetry = evaluateRefreshTokenRotation(
      {
        refreshTokenId: 'ref_001',
        deviceId: 'dev_iphone_1',
        publicKeyFingerprint: 'fp_ios_001',
        nowMs: NOW + 5_000,
        newRefreshTokenId: 'ref_003',
        newSessionTokenId: 'tok_short_003'
      },
      device,
      rot1.updatedPreviousRecord
    )
    expect(graceRetry.ok).toBe(true)
    if (graceRetry.ok) {
      expect(graceRetry.idempotentGraceReplay).toBe(true)
      expect(graceRetry.refreshTokenId).toBe(rot1.refreshTokenId)
      expect(graceRetry.sessionTokenId).toBe(rot1.sessionTokenId)
      expect(graceRetry.sessionExpiresAtMs).toBe(rot1.sessionExpiresAtMs)

      // Next cycle 15 minutes later using the top-level `graceRetry.refreshTokenId` succeeds cleanly!
      const nextCycle = evaluateRefreshTokenRotation(
        {
          refreshTokenId: graceRetry.refreshTokenId,
          deviceId: 'dev_iphone_1',
          publicKeyFingerprint: 'fp_ios_001',
          nowMs: graceRetry.sessionExpiresAtMs,
          newRefreshTokenId: 'ref_003',
          newSessionTokenId: 'tok_short_003'
        },
        device,
        rot1.nextRefreshRecord
      )
      expect(nextCycle.ok).toBe(true)
      if (nextCycle.ok) {
        expect(nextCycle.idempotentGraceReplay).toBe(false)
        expect(nextCycle.refreshTokenId).toBe('ref_003')
        expect(nextCycle.sessionTokenId).toBe('tok_short_003')
      }
    }

    // Replay AFTER 15s grace window -> refresh_token_reused + triggerFullDeviceRevocation!
    const reuseAttack = evaluateRefreshTokenRotation(
      {
        refreshTokenId: 'ref_001',
        deviceId: 'dev_iphone_1',
        publicKeyFingerprint: 'fp_ios_001',
        nowMs: NOW + DEFAULT_REFRESH_GRACE_WINDOW_MS + 1_000,
        newRefreshTokenId: 'ref_evil',
        newSessionTokenId: 'tok_evil'
      },
      device,
      rot1.updatedPreviousRecord
    )
    expect(reuseAttack).toEqual({
      ok: false,
      denyCode: 'refresh_token_reused',
      triggerFullDeviceRevocation: true
    })

    // 3. Lost-device revocation broadcasts session.revoked + drops WSS/SSE + aborts bridge runs + revokes refresh tokens
    const revoked = revokeDeviceAndCredentials('dev_iphone_1', devices, credentials, NOW, refreshTokens)
    expect(revoked.revokedCredentialCount).toBe(1)
    expect(revoked.revokedRefreshCount).toBe(1)
    expect(revoked.effect.sessionRevokedEvent.type).toBe('session.revoked')
    expect(revoked.effect.sessionRevokedEvent.payload.terminateStreams).toBe('all_wss_and_sse')
    expect(revoked.effect.sessionRevokedEvent.payload.abortDesktopBridgeRuns).toBe(true)
  })

  it('enforces target ownership, author/moderator permission, and ACL-gated serverText in resolveOfflineMutationConflict', () => {
    const serverMsg: Message = {
      id: 'msg_10',
      conversationId: 'conv_board_01',
      seq: 10,
      kind: 'text',
      authorKind: 'human',
      authorId: 'user_lthero',
      authorDisplayName: 'Lthero',
      version: 2,
      text: 'Server latest confidential v2 text',
      visibility: { scope: 'all' },
      idempotencyKey: 'idem_origin',
      createdAtMs: NOW - 5_000,
      updatedAtMs: NOW - 1_000
    }

    // 1. Target conversation mismatch -> rejected
    const badTarget = resolveOfflineMutationConflict(
      serverMsg,
      {
        mutationId: 'm1',
        idempotencyKey: 'k1',
        tenantId: TENANT,
        conversationId: 'conv_other',
        messageId: 'msg_10',
        kind: 'retract',
        baseVersion: 2,
        actorId: 'user_lthero',
        actorRole: 'owner',
        actorStillCanRead: true,
        clientAtMs: NOW
      },
      new Set()
    )
    expect(badTarget.status).toBe('rejected_target_mismatch')

    // 2. Non-author regular member trying to retract another user's message -> rejected_unauthorized
    const unauthRetract = resolveOfflineMutationConflict(
      serverMsg,
      {
        mutationId: 'm2',
        idempotencyKey: 'k2',
        tenantId: TENANT,
        conversationId: 'conv_board_01',
        messageId: 'msg_10',
        kind: 'retract',
        baseVersion: 2,
        actorId: 'user_intruder',
        actorRole: 'member',
        actorStillCanRead: true,
        clientAtMs: NOW
      },
      new Set()
    )
    expect(unauthRetract.status).toBe('rejected_unauthorized')

    // 3. Version conflict when actor lost read access -> MUST NOT leak serverText!
    const redactedConflict = resolveOfflineMutationConflict(
      serverMsg,
      {
        mutationId: 'm3',
        idempotencyKey: 'k3',
        tenantId: TENANT,
        conversationId: 'conv_board_01',
        messageId: 'msg_10',
        kind: 'edit',
        baseVersion: 1,
        nextText: 'Stale edit',
        actorId: 'user_lthero',
        actorRole: 'owner',
        actorStillCanRead: false,
        clientAtMs: NOW
      },
      new Set()
    )
    expect(redactedConflict.status).toBe('conflict_version_mismatch')
    if (redactedConflict.status === 'conflict_version_mismatch') {
      expect(redactedConflict.serverText).toBeUndefined()
      expect(redactedConflict.serverTextRedacted).toBe(true)
    }
  })
})
