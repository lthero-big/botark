/**
 * Hub Sync Security Gate & Offline Conflict Guard (v1 — Release Blocker)
 *
 * Pure, fail-closed verification logic covering:
 * - Mandatory TLS enforcement for all non-loopback traffic
 * - Registered device & instant lost-device revocation
 * - Short-lived session credential validation (expiry, revocation, device binding)
 * - Strict cross-account isolation
 * - Anti-replay protection (nonce uniqueness + timestamp skew + monotonic clientSeq)
 * - Rolling-window rate limiting
 * - Server-side 5-dimension authorization (room / account / device / tool / attachment)
 * - Secret-redacted security audit records
 * - Deterministic offline edit/retract conflict resolution
 */

import { fnv1aHex } from './contextCompiler'
import { redactSecretsInText } from './delegationGuard'
import type {
  HubAuthResourceType,
  HubSyncSecurityDenyCode,
  HubTransportContext,
  Message,
  OfflineConflictOutcome,
  OfflineMessageMutation,
  RegisteredDevice,
  ShortLivedSessionCredential,
  SignedSyncEnvelope,
  SyncSecurityAuditRecord
} from './types'

export const DEFAULT_MAX_CLOCK_SKEW_MS = 60_000
export const DEFAULT_MAX_CREDENTIAL_TTL_MS = 15 * 60 * 1_000
export const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 120
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000

export interface HubSyncSecurityState {
  devices: ReadonlyMap<string, RegisteredDevice>
  credentials: ReadonlyMap<string, ShortLivedSessionCredential>
  /** Nonces already observed within the replay window (keyed by `${deviceId}:${nonce}`). */
  seenNonces: ReadonlySet<string>
  /** Highest accepted `clientSeq` per deviceId. */
  lastClientSeqByDevice: ReadonlyMap<string, number>
  /** Recent request timestamps per deviceId for rolling-window rate limiting. */
  recentRequestTimestampsByDevice?: ReadonlyMap<string, readonly number[]>
  maxClockSkewMs?: number
  rateLimitMaxRequests?: number
  rateLimitWindowMs?: number
  nowMs?: number
}

export type HubSyncSecurityVerdict =
  | {
      decision: 'allow'
      device: RegisteredDevice
      credential: ShortLivedSessionCredential
      nextNonceKey: string
      nextClientSeq: number
      audit: SyncSecurityAuditRecord
    }
  | {
      decision: 'deny'
      denyCode: HubSyncSecurityDenyCode
      message: string
      audit: SyncSecurityAuditRecord
    }

function authorizeResource(
  credential: ShortLivedSessionCredential,
  resourceType: HubAuthResourceType,
  resourceId: string
): HubSyncSecurityDenyCode | null {
  const { scopes } = credential
  switch (resourceType) {
    case 'room':
      return scopes.allowedConversationIds.includes(resourceId) ? null : 'room_unauthorized'
    case 'account':
      return scopes.allowedAccountIds.includes(resourceId) ? null : 'account_unauthorized'
    case 'device':
      return scopes.allowedDeviceIds.includes(resourceId) ? null : 'device_unauthorized'
    case 'tool':
      return scopes.allowedToolNames.includes(resourceId) ? null : 'tool_unauthorized'
    case 'attachment':
      return scopes.allowedArtifactIds.includes(resourceId) ? null : 'attachment_unauthorized'
    default:
      return 'room_unauthorized'
  }
}

/**
 * Evaluates a Hub sync/RPC envelope against all release-blocking security controls.
 * Strictly fail-closed; every decision produces a redacted audit record.
 */
export function evaluateSyncSecurityGate(
  envelope: SignedSyncEnvelope,
  transport: HubTransportContext,
  state: HubSyncSecurityState
): HubSyncSecurityVerdict {
  const nowMs = state.nowMs ?? Date.now()
  const maxClockSkewMs = state.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS
  const rateLimitMax = state.rateLimitMaxRequests ?? DEFAULT_RATE_LIMIT_MAX_REQUESTS
  const rateLimitWindowMs = state.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS

  const redacted = envelope.rawSummary
    ? redactSecretsInText(envelope.rawSummary.slice(0, 240))
    : { text: '', redactedCount: 0 }

  const makeAudit = (
    decision: 'allow' | 'deny',
    denyCode?: HubSyncSecurityDenyCode
  ): SyncSecurityAuditRecord => ({
    auditId: `sec_${fnv1aHex(`${envelope.envelopeId}:${envelope.deviceId}:${nowMs}`)}`,
    envelopeId: envelope.envelopeId,
    deviceId: envelope.deviceId,
    accountId: envelope.accountId,
    sessionTokenId: envelope.sessionTokenId,
    resourceType: envelope.resourceType,
    resourceId: envelope.resourceId,
    action: envelope.action,
    decision,
    ...(denyCode ? { denyCode } : {}),
    ...(redacted.text ? { redactedSummary: redacted.text } : {}),
    redactedSecretCount: redacted.redactedCount,
    timestampMs: nowMs
  })

  const deny = (denyCode: HubSyncSecurityDenyCode, message: string): HubSyncSecurityVerdict => ({
    decision: 'deny',
    denyCode,
    message,
    audit: makeAudit('deny', denyCode)
  })

  // 1. Transport security: never allow plaintext over non-loopback network
  if (!transport.isTls && !transport.isLoopback) {
    return deny(
      'tls_required_for_non_loopback',
      'TLS is mandatory for all non-loopback Hub connections; plaintext exposure is forbidden'
    )
  }

  // 2. Registered device & instant revocation check
  const device = state.devices.get(envelope.deviceId)
  if (!device) {
    return deny('device_not_registered', `Device '${envelope.deviceId}' is not registered`)
  }
  if (device.revokedAtMs !== undefined && device.revokedAtMs <= nowMs) {
    return deny('device_revoked', `Device '${envelope.deviceId}' has been revoked`)
  }

  // 3. Short-lived session credential validation
  const credential = state.credentials.get(envelope.sessionTokenId)
  if (!credential) {
    return deny('credential_missing_or_invalid', 'Session credential not found or invalid')
  }
  if (credential.deviceId !== envelope.deviceId) {
    return deny(
      'device_credential_mismatch',
      'Session credential is bound to a different device'
    )
  }
  if (credential.revokedAtMs !== undefined && credential.revokedAtMs <= nowMs) {
    return deny('credential_revoked', 'Session credential has been revoked')
  }
  if (credential.expiresAtMs <= nowMs) {
    return deny('credential_expired', 'Short-lived session credential has expired; re-authenticate or rotate')
  }

  // 4. Cross-account isolation (prevents cross-account leakage)
  if (credential.accountId !== envelope.accountId) {
    return deny(
      'cross_account_access_denied',
      `Credential for account '${credential.accountId}' cannot access account '${envelope.accountId}'`
    )
  }

  // 5. Anti-replay protection: clock skew, nonce uniqueness, monotonic clientSeq
  if (!Number.isFinite(envelope.sentAtMs) || Math.abs(nowMs - envelope.sentAtMs) > maxClockSkewMs) {
    return deny(
      'replay_timestamp_skew',
      `Envelope timestamp skew exceeds allowed window (${maxClockSkewMs}ms)`
    )
  }
  const nonceKey = `${envelope.deviceId}:${envelope.nonce}`
  if (!envelope.nonce.trim() || state.seenNonces.has(nonceKey)) {
    return deny('replay_nonce_reused', 'Replay detected: nonce already consumed or empty')
  }
  const lastSeq = state.lastClientSeqByDevice.get(envelope.deviceId) ?? 0
  if (!Number.isSafeInteger(envelope.clientSeq) || envelope.clientSeq <= lastSeq) {
    return deny(
      'replay_seq_regression',
      `Replay or out-of-order sequence detected: clientSeq ${envelope.clientSeq} <= lastSeq ${lastSeq}`
    )
  }

  // 6. Rolling-window rate limiting
  const recentTimestamps = state.recentRequestTimestampsByDevice?.get(envelope.deviceId) ?? []
  const cutoff = nowMs - rateLimitWindowMs
  const activeInWindow = recentTimestamps.filter((ts) => ts > cutoff).length
  if (activeInWindow >= rateLimitMax) {
    return deny(
      'rate_limit_exceeded',
      `Device '${envelope.deviceId}' exceeded rate limit (${rateLimitMax} req / ${rateLimitWindowMs}ms)`
    )
  }

  // 7. Server-side 5-dimension authorization (room / account / device / tool / attachment)
  const scopeDeny = authorizeResource(credential, envelope.resourceType, envelope.resourceId)
  if (scopeDeny) {
    return deny(
      scopeDeny,
      `Session credential is not authorized for ${envelope.resourceType} '${envelope.resourceId}'`
    )
  }

  return {
    decision: 'allow',
    device,
    credential,
    nextNonceKey: nonceKey,
    nextClientSeq: envelope.clientSeq,
    audit: makeAudit('allow')
  }
}

/**
 * Pure lost-device revocation transition:
 * - Marks the device revoked and offline
 * - Clears its exposed local bridge bots immediately
 * - Revokes every short-lived session credential issued to that device
 */
export function revokeDeviceAndCredentials(
  deviceId: string,
  devices: ReadonlyMap<string, RegisteredDevice>,
  credentials: ReadonlyMap<string, ShortLivedSessionCredential>,
  revokedAtMs: number
): {
  devices: Map<string, RegisteredDevice>
  credentials: Map<string, ShortLivedSessionCredential>
  revokedCredentialCount: number
} {
  const nextDevices = new Map(devices)
  const existingDevice = nextDevices.get(deviceId)
  if (existingDevice) {
    nextDevices.set(deviceId, {
      ...existingDevice,
      online: false,
      exposedBotIds: [],
      revokedAtMs
    })
  }

  const nextCredentials = new Map(credentials)
  let revokedCredentialCount = 0
  for (const [tokenId, cred] of nextCredentials) {
    if (cred.deviceId === deviceId && cred.revokedAtMs === undefined) {
      nextCredentials.set(tokenId, { ...cred, revokedAtMs })
      revokedCredentialCount++
    }
  }

  return {
    devices: nextDevices,
    credentials: nextCredentials,
    revokedCredentialCount
  }
}

/**
 * Deterministic offline conflict resolver:
 * - Duplicate idempotencyKey -> idempotent no-op (`deduplicated`)
 * - Tombstone/retraction always wins over stale offline edits (`rejected_tombstoned`)
 * - Optimistic CAS version check prevents silent last-write-wins overwrites (`conflict_version_mismatch`)
 */
export function resolveOfflineMutationConflict(
  serverMessage: Message,
  mutation: OfflineMessageMutation,
  appliedMutationKeys: ReadonlySet<string>
): OfflineConflictOutcome {
  if (appliedMutationKeys.has(mutation.idempotencyKey)) {
    return { status: 'deduplicated', currentVersion: serverMessage.version }
  }
  if (serverMessage.redaction) {
    return {
      status: 'rejected_tombstoned',
      reason: `Message ${serverMessage.id} was already ${serverMessage.redaction.mode} at ${serverMessage.redaction.deletedAtMs}`
    }
  }
  if (mutation.kind === 'retract') {
    // Retraction takes precedence even if version advanced while offline.
    return { status: 'applied', nextVersion: serverMessage.version + 1 }
  }
  if (mutation.baseVersion !== serverMessage.version) {
    return {
      status: 'conflict_version_mismatch',
      expectedBaseVersion: mutation.baseVersion,
      currentVersion: serverMessage.version,
      serverText: serverMessage.text
    }
  }
  return { status: 'applied', nextVersion: serverMessage.version + 1 }
}
