import { describe, expect, it } from 'vitest'
import {
  evaluateSyncSecurityGate,
  resolveOfflineMutationConflict,
  revokeDeviceAndCredentials,
  type HubSyncSecurityState
} from './syncSecurityGuard'
import type {
  HubTransportContext,
  Message,
  RegisteredDevice,
  ShortLivedSessionCredential,
  SignedSyncEnvelope
} from './types'

const NOW = 1_760_000_000_000

function makeBaseState(): {
  devices: Map<string, RegisteredDevice>
  credentials: Map<string, ShortLivedSessionCredential>
  state: HubSyncSecurityState
} {
  const deviceA: RegisteredDevice = {
    deviceId: 'dev_iphone_1',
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
    deviceId: 'dev_iphone_1',
    principalId: 'user_lthero',
    accountId: 'acct_personal',
    issuedAtMs: NOW - 60_000,
    expiresAtMs: NOW + 10 * 60_000,
    scopes: {
      allowedConversationIds: ['conv_board_01'],
      allowedAccountIds: ['acct_personal'],
      allowedDeviceIds: ['dev_iphone_1'],
      allowedToolNames: ['list_agents', 'get_task_result'],
      allowedArtifactIds: ['art_brief_v1']
    }
  }

  const devices = new Map<string, RegisteredDevice>([
    [deviceA.deviceId, deviceA],
    [deviceB.deviceId, deviceB]
  ])
  const credentials = new Map<string, ShortLivedSessionCredential>([[credA.sessionTokenId, credA]])

  const state: HubSyncSecurityState = {
    devices,
    credentials,
    seenNonces: new Set(['dev_iphone_1:nonce_already_used']),
    lastClientSeqByDevice: new Map([['dev_iphone_1', 10]]),
    recentRequestTimestampsByDevice: new Map([['dev_iphone_1', [NOW - 5_000, NOW - 2_000]]]),
    nowMs: NOW
  }
  return { devices, credentials, state }
}

const TLS_REMOTE: HubTransportContext = { isTls: true, isLoopback: false, tlsVersion: '1.3' }

function makeEnvelope(overrides: Partial<SignedSyncEnvelope> = {}): SignedSyncEnvelope {
  return {
    envelopeId: 'env_001',
    sessionTokenId: 'tok_short_001',
    deviceId: 'dev_iphone_1',
    accountId: 'acct_personal',
    nonce: 'nonce_fresh_11',
    clientSeq: 11,
    sentAtMs: NOW - 1_000,
    resourceType: 'room',
    resourceId: 'conv_board_01',
    action: 'sync',
    payloadHash: 'sha256_abc',
    ...overrides
  }
}

describe('syncSecurityGuard — release-blocking Hub security controls', () => {
  it('allows a valid TLS, non-expired, non-replayed, in-scope request and redacts secrets in audit summary', () => {
    const { state } = makeBaseState()
    const verdict = evaluateSyncSecurityGate(
      makeEnvelope({ rawSummary: 'sync room with bearer leakedToken123456' }),
      TLS_REMOTE,
      state
    )
    expect(verdict.decision).toBe('allow')
    if (verdict.decision === 'allow') {
      expect(verdict.nextClientSeq).toBe(11)
      expect(verdict.nextNonceKey).toBe('dev_iphone_1:nonce_fresh_11')
      expect(verdict.audit.redactedSecretCount).toBe(1)
      expect(verdict.audit.redactedSummary).not.toContain('leakedToken123456')
      expect(verdict.audit.redactedSummary).toContain('[REDACTED]')
    }
  })

  it('forbids plaintext exposure on non-loopback networks (TLS required)', () => {
    const { state } = makeBaseState()
    const plaintextRemote: HubTransportContext = { isTls: false, isLoopback: false }
    const verdict = evaluateSyncSecurityGate(makeEnvelope(), plaintextRemote, state)
    expect(verdict.decision).toBe('deny')
    if (verdict.decision === 'deny') {
      expect(verdict.denyCode).toBe('tls_required_for_non_loopback')
    }
  })

  it('rejects unauthorized access across all 5 dimensions: room, account, device, tool, attachment', () => {
    const { state } = makeBaseState()

    const cases: Array<[SignedSyncEnvelope['resourceType'], string, string]> = [
      ['room', 'conv_secret_99', 'room_unauthorized'],
      ['account', 'acct_other_org', 'account_unauthorized'],
      ['device', 'dev_mac_bridge', 'device_unauthorized'],
      ['tool', 'delegate_task', 'tool_unauthorized'],
      ['attachment', 'art_private_key_dump', 'attachment_unauthorized']
    ]

    for (const [resourceType, resourceId, expectedCode] of cases) {
      const verdict = evaluateSyncSecurityGate(
        makeEnvelope({ resourceType, resourceId }),
        TLS_REMOTE,
        state
      )
      expect(verdict.decision).toBe('deny')
      if (verdict.decision === 'deny') {
        expect(verdict.denyCode).toBe(expectedCode)
      }
    }
  })

  it('rejects expired and revoked short-lived credentials', () => {
    const { credentials, state } = makeBaseState()

    // Expired credential
    const expiredCred = { ...credentials.get('tok_short_001')!, expiresAtMs: NOW - 1 }
    const expiredVerdict = evaluateSyncSecurityGate(makeEnvelope(), TLS_REMOTE, {
      ...state,
      credentials: new Map([['tok_short_001', expiredCred]])
    })
    expect(expiredVerdict.decision).toBe('deny')
    if (expiredVerdict.decision === 'deny') {
      expect(expiredVerdict.denyCode).toBe('credential_expired')
    }

    // Revoked credential
    const revokedCred = { ...credentials.get('tok_short_001')!, revokedAtMs: NOW - 100 }
    const revokedVerdict = evaluateSyncSecurityGate(makeEnvelope(), TLS_REMOTE, {
      ...state,
      credentials: new Map([['tok_short_001', revokedCred]])
    })
    expect(revokedVerdict.decision).toBe('deny')
    if (revokedVerdict.decision === 'deny') {
      expect(revokedVerdict.denyCode).toBe('credential_revoked')
    }
  })

  it('blocks replay attacks: reused nonce, timestamp skew, and regressed clientSeq', () => {
    const { state } = makeBaseState()

    const reusedNonce = evaluateSyncSecurityGate(
      makeEnvelope({ nonce: 'nonce_already_used' }),
      TLS_REMOTE,
      state
    )
    expect(reusedNonce.decision).toBe('deny')
    if (reusedNonce.decision === 'deny') expect(reusedNonce.denyCode).toBe('replay_nonce_reused')

    const staleTimestamp = evaluateSyncSecurityGate(
      makeEnvelope({ sentAtMs: NOW - 120_000 }),
      TLS_REMOTE,
      state
    )
    expect(staleTimestamp.decision).toBe('deny')
    if (staleTimestamp.decision === 'deny') expect(staleTimestamp.denyCode).toBe('replay_timestamp_skew')

    const seqRegression = evaluateSyncSecurityGate(
      makeEnvelope({ clientSeq: 10 }),
      TLS_REMOTE,
      state
    )
    expect(seqRegression.decision).toBe('deny')
    if (seqRegression.decision === 'deny') expect(seqRegression.denyCode).toBe('replay_seq_regression')
  })

  it('prevents cross-account leakage and device-credential hijacking', () => {
    const { state } = makeBaseState()

    const crossAccount = evaluateSyncSecurityGate(
      makeEnvelope({ accountId: 'acct_victim_corp' }),
      TLS_REMOTE,
      state
    )
    expect(crossAccount.decision).toBe('deny')
    if (crossAccount.decision === 'deny') {
      expect(crossAccount.denyCode).toBe('cross_account_access_denied')
    }

    // Stolen token from iPhone used by Mac device
    const stolenDeviceToken = evaluateSyncSecurityGate(
      makeEnvelope({ deviceId: 'dev_mac_bridge', sessionTokenId: 'tok_short_001' }),
      TLS_REMOTE,
      state
    )
    expect(stolenDeviceToken.decision).toBe('deny')
    if (stolenDeviceToken.decision === 'deny') {
      expect(stolenDeviceToken.denyCode).toBe('device_credential_mismatch')
    }
  })

  it('immediately invalidates a lost device, its exposed bots, and all its credentials on revocation', () => {
    const { devices, credentials, state } = makeBaseState()

    // Also revoke the Mac bridge to verify exposedBotIds are cleared
    const macRevoked = revokeDeviceAndCredentials('dev_mac_bridge', devices, credentials, NOW)
    expect(macRevoked.devices.get('dev_mac_bridge')?.exposedBotIds).toEqual([])
    expect(macRevoked.devices.get('dev_mac_bridge')?.online).toBe(false)

    // Revoke lost iPhone
    const phoneRevoked = revokeDeviceAndCredentials('dev_iphone_1', devices, credentials, NOW)
    expect(phoneRevoked.revokedCredentialCount).toBe(1)
    expect(phoneRevoked.credentials.get('tok_short_001')?.revokedAtMs).toBe(NOW)

    const afterLoss = evaluateSyncSecurityGate(makeEnvelope(), TLS_REMOTE, {
      ...state,
      devices: phoneRevoked.devices,
      credentials: phoneRevoked.credentials
    })
    expect(afterLoss.decision).toBe('deny')
    if (afterLoss.decision === 'deny') {
      expect(afterLoss.denyCode).toBe('device_revoked')
    }
  })

  it('enforces rolling-window rate limiting', () => {
    const { state } = makeBaseState()
    const rateLimited = evaluateSyncSecurityGate(makeEnvelope(), TLS_REMOTE, {
      ...state,
      rateLimitMaxRequests: 2,
      rateLimitWindowMs: 60_000
    })
    expect(rateLimited.decision).toBe('deny')
    if (rateLimited.decision === 'deny') {
      expect(rateLimited.denyCode).toBe('rate_limit_exceeded')
    }
  })

  it('resolves offline conflicts deterministically (dedupe, CAS version mismatch, tombstone-wins)', () => {
    const serverMsg: Message = {
      id: 'msg_10',
      conversationId: 'conv_board_01',
      seq: 10,
      kind: 'text',
      authorKind: 'human',
      authorId: 'user_lthero',
      authorDisplayName: 'Lthero',
      version: 2,
      text: 'Server latest v2 text',
      visibility: { scope: 'all' },
      idempotencyKey: 'idem_origin',
      createdAtMs: NOW - 5_000,
      updatedAtMs: NOW - 1_000
    }

    // 1. Stale offline edit (baseVersion 1 vs server version 2) -> explicit conflict
    const mismatch = resolveOfflineMutationConflict(
      serverMsg,
      {
        mutationId: 'mut_1',
        idempotencyKey: 'idem_mut_1',
        conversationId: serverMsg.conversationId,
        messageId: serverMsg.id,
        kind: 'edit',
        baseVersion: 1,
        nextText: 'Offline stale edit',
        actorId: 'user_lthero',
        clientAtMs: NOW
      },
      new Set()
    )
    expect(mismatch.status).toBe('conflict_version_mismatch')

    // 2. Matching baseVersion -> applied
    const applied = resolveOfflineMutationConflict(
      serverMsg,
      {
        mutationId: 'mut_2',
        idempotencyKey: 'idem_mut_2',
        conversationId: serverMsg.conversationId,
        messageId: serverMsg.id,
        kind: 'edit',
        baseVersion: 2,
        nextText: 'Clean v3 edit',
        actorId: 'user_lthero',
        clientAtMs: NOW
      },
      new Set()
    )
    expect(applied).toEqual({ status: 'applied', nextVersion: 3 })

    // 3. Replayed mutation idempotencyKey -> deduplicated
    const dedup = resolveOfflineMutationConflict(
      serverMsg,
      {
        mutationId: 'mut_2',
        idempotencyKey: 'idem_mut_2',
        conversationId: serverMsg.conversationId,
        messageId: serverMsg.id,
        kind: 'edit',
        baseVersion: 2,
        nextText: 'Clean v3 edit',
        actorId: 'user_lthero',
        clientAtMs: NOW
      },
      new Set(['idem_mut_2'])
    )
    expect(dedup).toEqual({ status: 'deduplicated', currentVersion: 2 })

    // 4. Tombstone wins over offline edit
    const retractedMsg: Message = {
      ...serverMsg,
      text: '',
      redaction: { deletedAtMs: NOW - 500, deletedBy: 'user_lthero', mode: 'retracted', auditHash: 'h1' }
    }
    const tombstoned = resolveOfflineMutationConflict(
      retractedMsg,
      {
        mutationId: 'mut_3',
        idempotencyKey: 'idem_mut_3',
        conversationId: serverMsg.conversationId,
        messageId: serverMsg.id,
        kind: 'edit',
        baseVersion: 2,
        nextText: 'Edit after retract',
        actorId: 'user_lthero',
        clientAtMs: NOW
      },
      new Set()
    )
    expect(tombstoned.status).toBe('rejected_tombstoned')
  })
})
