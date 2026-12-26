/**
 * Hub Sync Security Gate, Pairing/Refresh Rotation & Offline Conflict Guard (v1.1)
 *
 * Release-blocking security verification aligned with PR #5 (RHEA-622) and RHEA-621:
 * 1. Pre-auth IP/connection rate limiting (runs BEFORE device/credential lookup)
 * 2. Mandatory TLS 1.3 for all non-loopback traffic (blocks plaintext & TLS 1.2 downgrade)
 * 3. Opaque 401 auth failure (eliminates device-ID enumeration oracle)
 * 4. Short-lived credential TTL ceiling (`<= 15m`), device/tenant/account/principal/key binding,
 *    HMAC-SHA256 / Ed25519 envelope signature & `payloadHash` verification
 * 5. Sliding-window (64-wide) anti-replay + Nonce uniqueness + 60s skew window
 *    (allows concurrent out-of-order mobile HTTP/2 delivery without false replay denials)
 * 6. 2D server-side real-time authorization: Resource ACL × Action + live room membership +
 *    joint `agent + tool` binding + attachment parent-message audience inheritance
 * 7. One-time PairingTicket consumption & RefreshToken rotation with 15s weak-network
 *    same-device PoP idempotent retry grace window + reuse-detection full-device revocation
 * 8. Atomic lost-device revocation returning `DeviceRevocationEffect` (`session.revoked` event
 *    + WSS/SSE teardown + Desktop Bridge run abort directives)
 * 9. Whitelist-only structured audit records (zero free-text `rawSummary`)
 * 10. Hardened offline conflict resolver (target ownership + author/admin auth + ACL-gated `serverText`)
 */

import { constantTimeEqual, hmacSha256Hex, sha256Hex } from './crypto'
import type {
  Artifact,
  DeviceRevocationEffect,
  HubAuthAction,
  HubAuthResourceType,
  HubSyncSecurityDenyCode,
  HubTransportContext,
  Message,
  OfflineConflictOutcome,
  OfflineMessageMutation,
  PairingTicket,
  PublicSyncErrorCode,
  RefreshTokenRecord,
  RegisteredDevice,
  ReplaySequenceWindow,
  ShortLivedSessionCredential,
  SignedSyncEnvelope,
  SyncSecurityAuditRecord
} from './types'

export const DEFAULT_MAX_CLOCK_SKEW_MS = 60_000
export const DEFAULT_MAX_CREDENTIAL_TTL_MS = 15 * 60 * 1_000
export const DEFAULT_REPLAY_WINDOW_SIZE = 64
export const DEFAULT_REFRESH_GRACE_WINDOW_MS = 15_000
export const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 120
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000
export const DEFAULT_PREAUTH_IP_MAX_REQUESTS = 60

/* -------------------------------------------------------------------------- */
/* Canonical Envelope Signing & Verification                                  */
/* -------------------------------------------------------------------------- */

export function canonicalSyncEnvelopeSigningInput(
  envelope: Pick<
    SignedSyncEnvelope,
    | 'envelopeId'
    | 'tenantId'
    | 'accountId'
    | 'sessionTokenId'
    | 'deviceId'
    | 'publicKeyFingerprint'
    | 'nonce'
    | 'clientSeq'
    | 'sentAtMs'
    | 'resourceType'
    | 'resourceId'
    | 'action'
    | 'agentId'
    | 'payloadHash'
  >
): string {
  return [
    'botark/hub-sync-envelope/v1',
    envelope.envelopeId,
    envelope.tenantId,
    envelope.accountId,
    envelope.sessionTokenId,
    envelope.deviceId,
    envelope.publicKeyFingerprint,
    envelope.nonce,
    String(envelope.clientSeq),
    String(envelope.sentAtMs),
    envelope.resourceType,
    envelope.resourceId,
    envelope.action,
    envelope.agentId ?? '',
    envelope.payloadHash
  ].join('|')
}

/** Signs a sync envelope with a per-device symmetric MAC key (or test fixture key). */
export function signSyncEnvelopeHmac(
  envelope: Parameters<typeof canonicalSyncEnvelopeSigningInput>[0],
  deviceMacKey: string
): string {
  return hmacSha256Hex(deviceMacKey, canonicalSyncEnvelopeSigningInput(envelope))
}

/* -------------------------------------------------------------------------- */
/* Sliding-Window Replay Protection (64-wide, supports out-of-order HTTP/2)   */
/* -------------------------------------------------------------------------- */

export function checkAndAdvanceReplayWindow(
  window: ReplaySequenceWindow,
  clientSeq: number,
  windowSize = DEFAULT_REPLAY_WINDOW_SIZE
):
  | { ok: true; nextWindow: ReplaySequenceWindow }
  | { ok: false; denyCode: 'replay_seq_duplicate' | 'replay_seq_out_of_window' } {
  if (!Number.isSafeInteger(clientSeq) || clientSeq < 1) {
    return { ok: false, denyCode: 'replay_seq_out_of_window' }
  }
  const { highestSeq, seenInWindow } = window
  if (clientSeq > highestSeq) {
    const floor = clientSeq - windowSize + 1
    const nextSeen = new Set<number>()
    for (const seq of seenInWindow) {
      if (seq >= floor) nextSeen.add(seq)
    }
    nextSeen.add(clientSeq)
    return { ok: true, nextWindow: { highestSeq: clientSeq, seenInWindow: nextSeen } }
  }
  const floor = highestSeq - windowSize + 1
  if (clientSeq < floor) {
    return { ok: false, denyCode: 'replay_seq_out_of_window' }
  }
  if (seenInWindow.has(clientSeq)) {
    return { ok: false, denyCode: 'replay_seq_duplicate' }
  }
  const nextSeen = new Set<number>(seenInWindow)
  nextSeen.add(clientSeq)
  return { ok: true, nextWindow: { highestSeq, seenInWindow: nextSeen } }
}

/* -------------------------------------------------------------------------- */
/* Hub Sync Security Gate                                                     */
/* -------------------------------------------------------------------------- */

export interface HubSyncSecurityState {
  devices: ReadonlyMap<string, RegisteredDevice>
  credentials: ReadonlyMap<string, ShortLivedSessionCredential>
  /** Per-device MAC keys for HMAC-SHA256 verification (or supply `verifySignature` for Ed25519). */
  deviceMacKeys?: ReadonlyMap<string, string>
  /** Optional custom asymmetric verifier (e.g. Ed25519 using `device.publicKeyFingerprint`). */
  verifySignature?: (envelope: SignedSyncEnvelope, device: RegisteredDevice, signingInput: string) => boolean
  /**
   * Real-time server room membership lookup (`${tenantId}:${conversationId}` -> Set of active `principalId`).
   * Enforces immediate access revocation on room removal without waiting for token TTL.
   */
  liveRoomMembers?: ReadonlyMap<string, ReadonlySet<string>>
  /** Artifact lookup for attachment parent-message audience & retraction verification. */
  artifacts?: ReadonlyMap<string, Artifact>
  /** Nonces already observed within the replay window (keyed by `${deviceId}:${nonce}`). */
  seenNonces: ReadonlySet<string>
  /** 64-wide sliding sequence windows per deviceId. */
  replayWindowsByDevice: ReadonlyMap<string, ReplaySequenceWindow>
  /** Pre-auth IP rolling request timestamps (rate-limited BEFORE auth to block probing). */
  preAuthRequestsByIp?: ReadonlyMap<string, readonly number[]>
  /** Post-auth device rolling request timestamps. */
  recentRequestTimestampsByDevice?: ReadonlyMap<string, readonly number[]>
  maxClockSkewMs?: number
  maxCredentialTtlMs?: number
  replayWindowSize?: number
  preAuthIpMaxRequests?: number
  rateLimitMaxRequests?: number
  rateLimitWindowMs?: number
  nowMs?: number
}

export type HubSyncSecurityVerdict =
  | {
      decision: 'allow'
      httpStatus: 200
      device: RegisteredDevice
      credential: ShortLivedSessionCredential
      nextNonceKey: string
      nextReplayWindow: ReplaySequenceWindow
      audit: SyncSecurityAuditRecord
    }
  | {
      decision: 'deny'
      httpStatus: 401 | 403 | 429
      publicErrorCode: PublicSyncErrorCode
      denyCode: HubSyncSecurityDenyCode
      message: string
      audit: SyncSecurityAuditRecord
    }

function isActionAllowedForResource(
  credential: ShortLivedSessionCredential,
  resourceType: HubAuthResourceType,
  resourceId: string,
  action: HubAuthAction,
  agentId?: string
): boolean {
  if (!credential.scopes.allowedActions.includes(action)) return false
  const overrides = credential.scopes.resourcePermissions
  if (!overrides?.length) return true
  const matched = overrides.filter((p) => p.resourceType === resourceType && p.resourceId === resourceId)
  if (matched.length === 0) return true
  return matched.some(
    (p) =>
      p.allowedActions.includes(action) &&
      (resourceType !== 'tool' || !p.boundAgentId || p.boundAgentId === agentId)
  )
}

function isPrincipalInLiveRoom(
  liveRoomMembers: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  tenantId: string,
  conversationId: string,
  principalId: string
): boolean {
  if (!liveRoomMembers) return true
  const members = liveRoomMembers.get(`${tenantId}:${conversationId}`)
  return Boolean(members?.has(principalId))
}

function authorizeResource2D(
  credential: ShortLivedSessionCredential,
  envelope: SignedSyncEnvelope,
  state: HubSyncSecurityState
): HubSyncSecurityDenyCode | null {
  const { scopes } = credential
  const { resourceType, resourceId, action, agentId } = envelope

  // 1. Check 2D Action permission first (prevents read-only device from writing/executing)
  if (!isActionAllowedForResource(credential, resourceType, resourceId, action, agentId)) {
    return 'action_unauthorized'
  }

  // 2. Check Resource ACL + real-time server state
  switch (resourceType) {
    case 'room': {
      if (!scopes.allowedConversationIds.includes(resourceId)) return 'room_unauthorized'
      if (!isPrincipalInLiveRoom(state.liveRoomMembers, credential.tenantId, resourceId, credential.principalId)) {
        return 'room_membership_revoked'
      }
      return null
    }
    case 'account':
      return scopes.allowedAccountIds.includes(resourceId) ? null : 'account_unauthorized'
    case 'device':
      return scopes.allowedDeviceIds.includes(resourceId) ? null : 'device_unauthorized'
    case 'tool': {
      // Joint `agent + tool` authorization (PR #5): agentId is mandatory!
      if (!agentId?.trim()) return 'tool_unauthorized'
      const binding = `${agentId.trim()}:${resourceId}`
      return scopes.allowedAgentTools.includes(binding) ? null : 'tool_unauthorized'
    }
    case 'attachment': {
      if (!scopes.allowedArtifactIds.includes(resourceId)) return 'attachment_unauthorized'
      const artifact = state.artifacts?.get(resourceId)
      if (artifact) {
        if (artifact.tenantId !== credential.tenantId || artifact.accountId !== credential.accountId) {
          return 'cross_tenant_or_account_denied'
        }
        if (artifact.parentMessageRetracted) return 'attachment_parent_inaccessible'
        if (!scopes.allowedConversationIds.includes(artifact.conversationId)) {
          return 'attachment_parent_inaccessible'
        }
        if (
          !isPrincipalInLiveRoom(
            state.liveRoomMembers,
            credential.tenantId,
            artifact.conversationId,
            credential.principalId
          )
        ) {
          return 'attachment_parent_inaccessible'
        }
      }
      return null
    }
    default:
      return 'room_unauthorized'
  }
}

/**
 * Evaluates a Hub sync/RPC envelope against all release-blocking security controls.
 */
export function evaluateSyncSecurityGate(
  envelope: SignedSyncEnvelope,
  transport: HubTransportContext,
  state: HubSyncSecurityState
): HubSyncSecurityVerdict {
  const nowMs = state.nowMs ?? Date.now()
  const maxClockSkewMs = state.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS
  const maxCredentialTtlMs = state.maxCredentialTtlMs ?? DEFAULT_MAX_CREDENTIAL_TTL_MS
  const replayWindowSize = state.replayWindowSize ?? DEFAULT_REPLAY_WINDOW_SIZE
  const rateLimitWindowMs = state.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS
  const preAuthIpMax = state.preAuthIpMaxRequests ?? DEFAULT_PREAUTH_IP_MAX_REQUESTS
  const rateLimitMax = state.rateLimitMaxRequests ?? DEFAULT_RATE_LIMIT_MAX_REQUESTS

  const tokenHashPrefix = sha256Hex(envelope.sessionTokenId || 'missing').slice(0, 16)

  const makeAudit = (
    decision: 'allow' | 'deny',
    httpStatus: 200 | 401 | 403 | 429,
    opts: {
      principalId?: string
      publicErrorCode?: PublicSyncErrorCode
      denyCode?: HubSyncSecurityDenyCode
    } = {}
  ): SyncSecurityAuditRecord => ({
    auditId: `sec_${sha256Hex(`${envelope.tenantId}:${envelope.envelopeId}:${envelope.deviceId}:${nowMs}`).slice(0, 24)}`,
    envelopeId: envelope.envelopeId,
    tenantId: envelope.tenantId,
    accountId: envelope.accountId,
    deviceId: envelope.deviceId,
    ...(opts.principalId ? { principalId: opts.principalId } : {}),
    sessionTokenHashPrefix: tokenHashPrefix,
    resourceType: envelope.resourceType,
    resourceId: envelope.resourceId,
    action: envelope.action,
    decision,
    httpStatus,
    ...(opts.publicErrorCode ? { publicErrorCode: opts.publicErrorCode } : {}),
    ...(opts.denyCode ? { denyCode: opts.denyCode } : {}),
    timestampMs: nowMs
  })

  const deny = (
    httpStatus: 401 | 403 | 429,
    publicErrorCode: PublicSyncErrorCode,
    denyCode: HubSyncSecurityDenyCode,
    message: string,
    principalId?: string
  ): HubSyncSecurityVerdict => ({
    decision: 'deny',
    httpStatus,
    publicErrorCode,
    denyCode,
    message,
    audit: makeAudit('deny', httpStatus, { principalId, publicErrorCode, denyCode })
  })

  // 1. Pre-auth IP/connection rate limiting (blocks unauthenticated brute-force probing!)
  if (transport.clientIp && state.preAuthRequestsByIp) {
    const ipTimestamps = state.preAuthRequestsByIp.get(transport.clientIp) ?? []
    const ipCutoff = nowMs - rateLimitWindowMs
    if (ipTimestamps.filter((ts) => ts > ipCutoff).length >= preAuthIpMax) {
      return deny(
        429,
        'rate_limit_exceeded',
        'rate_limit_exceeded',
        'Pre-authentication rate limit exceeded for source IP'
      )
    }
  }

  // 2. Transport security: strict TLS 1.3 for all non-loopback connections
  if (!transport.isLoopback) {
    if (!transport.isTls) {
      return deny(
        403,
        'tls_required',
        'tls_required_for_non_loopback',
        'TLS 1.3 is mandatory for all non-loopback Hub connections'
      )
    }
    if (transport.tlsVersion !== '1.3') {
      return deny(
        403,
        'tls_required',
        'tls_version_unsupported',
        `Unsupported TLS version '${transport.tlsVersion ?? 'unknown'}'; TLS 1.3 is required`
      )
    }
  }

  // 3. Device + Credential authentication with opaque 401 anti-enumeration
  const device = state.devices.get(envelope.deviceId)
  const credential = state.credentials.get(envelope.sessionTokenId)

  if (!device) {
    return deny(401, 'authentication_failed', 'device_not_registered', 'Authentication failed')
  }
  if (!credential) {
    return deny(401, 'authentication_failed', 'credential_missing_or_invalid', 'Authentication failed')
  }
  if (
    credential.deviceId !== envelope.deviceId ||
    device.tenantId !== credential.tenantId ||
    device.accountId !== credential.accountId ||
    device.principalId !== credential.principalId
  ) {
    return deny(401, 'authentication_failed', 'device_credential_mismatch', 'Authentication failed')
  }
  if (
    !device.publicKeyFingerprint ||
    device.publicKeyFingerprint !== credential.publicKeyFingerprint ||
    envelope.publicKeyFingerprint !== device.publicKeyFingerprint
  ) {
    return deny(401, 'authentication_failed', 'device_key_fingerprint_mismatch', 'Authentication failed')
  }

  // Verify payloadHash integrity when payloadBody is supplied
  if (envelope.payloadBody !== undefined) {
    const computedPayloadHash = sha256Hex(envelope.payloadBody)
    if (!constantTimeEqual(computedPayloadHash, envelope.payloadHash)) {
      return deny(401, 'authentication_failed', 'payload_hash_mismatch', 'Authentication failed', credential.principalId)
    }
  }

  // Verify cryptographic envelope signature (HMAC-SHA256 or custom Ed25519 verifier)
  const signingInput = canonicalSyncEnvelopeSigningInput(envelope)
  let sigValid = false
  if (state.verifySignature) {
    sigValid = state.verifySignature(envelope, device, signingInput)
  } else {
    const macKey = state.deviceMacKeys?.get(device.deviceId)
    if (macKey && envelope.signature) {
      const expectedMac = hmacSha256Hex(macKey, signingInput)
      sigValid = constantTimeEqual(expectedMac, envelope.signature)
    }
  }
  if (!sigValid) {
    return deny(401, 'authentication_failed', 'envelope_signature_invalid', 'Authentication failed', credential.principalId)
  }

  // Now that signature is verified, check revocation & TTL ceiling & expiry
  if (device.revokedAtMs !== undefined && device.revokedAtMs <= nowMs) {
    return deny(401, 'device_revoked', 'device_revoked', 'Device has been revoked', credential.principalId)
  }
  if (credential.revokedAtMs !== undefined && credential.revokedAtMs <= nowMs) {
    return deny(401, 'authentication_failed', 'credential_revoked', 'Session credential revoked', credential.principalId)
  }
  const credentialTtlMs = credential.expiresAtMs - credential.issuedAtMs
  if (!Number.isFinite(credentialTtlMs) || credentialTtlMs <= 0 || credentialTtlMs > maxCredentialTtlMs) {
    return deny(
      401,
      'authentication_failed',
      'credential_ttl_exceeded',
      `Credential TTL (${credentialTtlMs}ms) exceeds maximum allowed (${maxCredentialTtlMs}ms)`,
      credential.principalId
    )
  }
  if (credential.expiresAtMs <= nowMs) {
    return deny(401, 'credential_expired', 'credential_expired', 'Short-lived session credential expired', credential.principalId)
  }

  // 4. Cross-tenant & cross-account isolation
  if (
    credential.tenantId !== envelope.tenantId ||
    credential.accountId !== envelope.accountId ||
    credential.scopes.tenantId !== envelope.tenantId
  ) {
    return deny(
      403,
      'forbidden',
      'cross_tenant_or_account_denied',
      'Cross-tenant or cross-account access denied',
      credential.principalId
    )
  }

  // 5. Anti-replay: timestamp skew + nonce uniqueness + 64-wide sliding sequence window
  if (!Number.isFinite(envelope.sentAtMs) || Math.abs(nowMs - envelope.sentAtMs) > maxClockSkewMs) {
    return deny(
      403,
      'replay_rejected',
      'replay_timestamp_skew',
      `Envelope timestamp skew exceeds allowed window (${maxClockSkewMs}ms)`,
      credential.principalId
    )
  }
  const nonceKey = `${envelope.deviceId}:${envelope.nonce}`
  if (!envelope.nonce.trim() || state.seenNonces.has(nonceKey)) {
    return deny(
      403,
      'replay_rejected',
      'replay_nonce_reused',
      'Replay detected: nonce already consumed or empty',
      credential.principalId
    )
  }
  const currentWindow = state.replayWindowsByDevice.get(envelope.deviceId) ?? {
    highestSeq: 0,
    seenInWindow: new Set<number>()
  }
  const seqResult = checkAndAdvanceReplayWindow(currentWindow, envelope.clientSeq, replayWindowSize)
  if (!seqResult.ok) {
    return deny(
      403,
      'replay_rejected',
      seqResult.denyCode,
      `Replay sequence check failed (${seqResult.denyCode}) for clientSeq ${envelope.clientSeq}`,
      credential.principalId
    )
  }

  // 6. Post-auth per-device rolling-window rate limit
  const deviceTimestamps = state.recentRequestTimestampsByDevice?.get(envelope.deviceId) ?? []
  const cutoff = nowMs - rateLimitWindowMs
  if (deviceTimestamps.filter((ts) => ts > cutoff).length >= rateLimitMax) {
    return deny(
      429,
      'rate_limit_exceeded',
      'rate_limit_exceeded',
      `Device '${envelope.deviceId}' exceeded rate limit`,
      credential.principalId
    )
  }

  // 7. 2D Server-side real-time authorization (Resource ACL × Action + live membership + joint agent+tool)
  const scopeDeny = authorizeResource2D(credential, envelope, state)
  if (scopeDeny) {
    return deny(
      403,
      'forbidden',
      scopeDeny,
      `Access denied (${scopeDeny}) for ${envelope.resourceType} '${envelope.resourceId}' action '${envelope.action}'`,
      credential.principalId
    )
  }

  return {
    decision: 'allow',
    httpStatus: 200,
    device,
    credential,
    nextNonceKey: nonceKey,
    nextReplayWindow: seqResult.nextWindow,
    audit: makeAudit('allow', 200, { principalId: credential.principalId })
  }
}

/* -------------------------------------------------------------------------- */
/* One-Time Pairing Ticket & Refresh Rotation (with 15s Weak-Network Grace)   */
/* -------------------------------------------------------------------------- */

export type ConsumePairingResult =
  | { ok: true; consumedTicket: PairingTicket }
  | { ok: false; denyCode: 'pairing_ticket_invalid_or_expired' | 'pairing_ticket_already_used' }

export function consumePairingTicket(
  ticket: PairingTicket | undefined,
  deviceId: string,
  nowMs: number
): ConsumePairingResult {
  if (!ticket || !deviceId.trim() || ticket.expiresAtMs <= nowMs) {
    return { ok: false, denyCode: 'pairing_ticket_invalid_or_expired' }
  }
  if (ticket.consumedAtMs !== undefined) {
    return { ok: false, denyCode: 'pairing_ticket_already_used' }
  }
  return {
    ok: true,
    consumedTicket: {
      ...ticket,
      consumedAtMs: nowMs,
      consumedByDeviceId: deviceId
    }
  }
}

export interface TokenRefreshRequest {
  refreshTokenId: string
  deviceId: string
  publicKeyFingerprint: string
  nowMs: number
  newRefreshTokenId: string
  newSessionTokenId: string
  newSessionTtlMs?: number
  graceWindowMs?: number
}

export type TokenRefreshVerdict =
  | {
      ok: true
      idempotentGraceReplay: boolean
      updatedPreviousRecord: RefreshTokenRecord
      nextRefreshRecord?: RefreshTokenRecord
      /** Authoritative next refresh token ID (returned on both fresh rotation and grace replay). */
      refreshTokenId: string
      sessionTokenId: string
      /** Expiry timestamp of `sessionTokenId` (cached on `RefreshTokenRecord` for verbatim grace replay). */
      sessionExpiresAtMs: number
    }
  | {
      ok: false
      denyCode: 'refresh_token_invalid_or_expired' | 'refresh_token_reused' | 'device_revoked'
      /** When true, caller MUST immediately execute `revokeDeviceAndCredentials` (reuse detected!). */
      triggerFullDeviceRevocation: boolean
    }

/**
 * Rotates a short-lived session credential via Refresh Token:
 * - Same-device PoP retry within `graceWindowMs` (default 15s) returns the already-rotated
 *   session idempotently (`idempotentGraceReplay: true`) so mobile weak-network packet loss
 *   does not self-destruct the device session.
 * - Replay of a rotated token OUTSIDE the grace window OR with a mismatched device/key
 *   triggers `refresh_token_reused` with `triggerFullDeviceRevocation: true`.
 */
export function evaluateRefreshTokenRotation(
  req: TokenRefreshRequest,
  device: RegisteredDevice | undefined,
  record: RefreshTokenRecord | undefined
): TokenRefreshVerdict {
  if (!device || (device.revokedAtMs !== undefined && device.revokedAtMs <= req.nowMs)) {
    return { ok: false, denyCode: 'device_revoked', triggerFullDeviceRevocation: false }
  }
  if (!record || record.revokedAtMs !== undefined || record.expiresAtMs <= req.nowMs) {
    return { ok: false, denyCode: 'refresh_token_invalid_or_expired', triggerFullDeviceRevocation: false }
  }

  const sameDeviceAndKey =
    record.deviceId === req.deviceId &&
    device.deviceId === req.deviceId &&
    Boolean(device.publicKeyFingerprint) &&
    record.publicKeyFingerprint === device.publicKeyFingerprint &&
    req.publicKeyFingerprint === device.publicKeyFingerprint

  // Already rotated: allow idempotent retry ONLY within short weak-network grace window with same device PoP!
  if (record.rotatedAtMs !== undefined) {
    if (
      sameDeviceAndKey &&
      record.graceUntilMs !== undefined &&
      req.nowMs <= record.graceUntilMs &&
      record.replacedByRefreshTokenId &&
      record.cachedRotatedSessionTokenId &&
      record.cachedRotatedSessionExpiresAtMs !== undefined
    ) {
      return {
        ok: true,
        idempotentGraceReplay: true,
        updatedPreviousRecord: record,
        refreshTokenId: record.replacedByRefreshTokenId,
        sessionTokenId: record.cachedRotatedSessionTokenId,
        sessionExpiresAtMs: record.cachedRotatedSessionExpiresAtMs
      }
    }
    return { ok: false, denyCode: 'refresh_token_reused', triggerFullDeviceRevocation: true }
  }

  if (!sameDeviceAndKey) {
    return { ok: false, denyCode: 'refresh_token_invalid_or_expired', triggerFullDeviceRevocation: false }
  }

  const graceWindowMs = Math.min(30_000, Math.max(5_000, req.graceWindowMs ?? DEFAULT_REFRESH_GRACE_WINDOW_MS))
  const ttlMs = Math.min(DEFAULT_MAX_CREDENTIAL_TTL_MS, Math.max(60_000, req.newSessionTtlMs ?? DEFAULT_MAX_CREDENTIAL_TTL_MS))
  const sessionExpiresAtMs = req.nowMs + ttlMs

  const updatedPreviousRecord: RefreshTokenRecord = {
    ...record,
    rotatedAtMs: req.nowMs,
    graceUntilMs: req.nowMs + graceWindowMs,
    replacedByRefreshTokenId: req.newRefreshTokenId,
    cachedRotatedSessionTokenId: req.newSessionTokenId,
    cachedRotatedSessionExpiresAtMs: sessionExpiresAtMs
  }

  const nextRefreshRecord: RefreshTokenRecord = {
    refreshTokenId: req.newRefreshTokenId,
    tenantId: record.tenantId,
    accountId: record.accountId,
    principalId: record.principalId,
    deviceId: record.deviceId,
    publicKeyFingerprint: record.publicKeyFingerprint,
    issuedAtMs: req.nowMs,
    expiresAtMs: record.expiresAtMs
  }

  return {
    ok: true,
    idempotentGraceReplay: false,
    updatedPreviousRecord,
    nextRefreshRecord,
    refreshTokenId: req.newRefreshTokenId,
    sessionTokenId: req.newSessionTokenId,
    sessionExpiresAtMs
  }
}

/* -------------------------------------------------------------------------- */
/* Atomic Lost-Device Revocation + Stream & Bridge Teardown Directive         */
/* -------------------------------------------------------------------------- */

export function revokeDeviceAndCredentials(
  deviceId: string,
  devices: ReadonlyMap<string, RegisteredDevice>,
  credentials: ReadonlyMap<string, ShortLivedSessionCredential>,
  revokedAtMs: number,
  refreshTokens?: ReadonlyMap<string, RefreshTokenRecord>
): {
  devices: Map<string, RegisteredDevice>
  credentials: Map<string, ShortLivedSessionCredential>
  refreshTokens: Map<string, RefreshTokenRecord>
  revokedCredentialCount: number
  revokedRefreshCount: number
  effect: DeviceRevocationEffect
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
  const revokedCredentialIds: string[] = []
  for (const [tokenId, cred] of nextCredentials) {
    if (cred.deviceId === deviceId && cred.revokedAtMs === undefined) {
      nextCredentials.set(tokenId, { ...cred, revokedAtMs })
      revokedCredentialIds.push(tokenId)
    }
  }

  const nextRefreshTokens = new Map(refreshTokens ?? [])
  const revokedRefreshTokenIds: string[] = []
  for (const [refreshId, rec] of nextRefreshTokens) {
    if (rec.deviceId === deviceId && rec.revokedAtMs === undefined) {
      nextRefreshTokens.set(refreshId, { ...rec, revokedAtMs, graceUntilMs: undefined })
      revokedRefreshTokenIds.push(refreshId)
    }
  }

  const tenantId = existingDevice?.tenantId ?? 'unknown'
  const accountId = existingDevice?.accountId ?? 'unknown'
  const principalId = existingDevice?.principalId ?? 'system'

  const effect: DeviceRevocationEffect = {
    deviceId,
    revokedAtMs,
    revokedCredentialIds,
    revokedRefreshTokenIds,
    sessionRevokedEvent: {
      eventId: `evt_rev_${sha256Hex(`${tenantId}:${deviceId}:${revokedAtMs}`).slice(0, 20)}`,
      tenantId,
      accountId,
      hubSeq: 0,
      conversationId: '__system__',
      conversationSeq: 0,
      type: 'session.revoked',
      actorKind: 'system',
      actorId: principalId,
      deviceId,
      visibility: { scope: 'human_only' },
      idempotencyKey: `revoke:${deviceId}:${revokedAtMs}`,
      occurredAtMs: revokedAtMs,
      payload: {
        deviceId,
        revokedAtMs,
        terminateStreams: 'all_wss_and_sse',
        abortDesktopBridgeRuns: true
      }
    }
  }

  return {
    devices: nextDevices,
    credentials: nextCredentials,
    refreshTokens: nextRefreshTokens,
    revokedCredentialCount: revokedCredentialIds.length,
    revokedRefreshCount: revokedRefreshTokenIds.length,
    effect
  }
}

/* -------------------------------------------------------------------------- */
/* Hardened Offline Mutation Conflict Resolver                                */
/* -------------------------------------------------------------------------- */

const MODERATOR_ROLES = new Set(['owner', 'admin', 'moderator'])

/**
 * Deterministic offline conflict resolver with strict ownership & ACL checks:
 * 1. Verifies `conversationId` and `messageId` match the target `serverMessage`
 * 2. Verifies `actorId === serverMessage.authorId` (or moderator/admin for retract)
 * 3. Deduplicates replayed `idempotencyKey`
 * 4. Tombstone/retraction always wins over stale offline edits
 * 5. Optimistic CAS version check only returns `serverText` when `actorStillCanRead === true`
 */
export function resolveOfflineMutationConflict(
  serverMessage: Message,
  mutation: OfflineMessageMutation,
  appliedMutationKeys: ReadonlySet<string>
): OfflineConflictOutcome {
  if (
    mutation.conversationId !== serverMessage.conversationId ||
    mutation.messageId !== serverMessage.id
  ) {
    return {
      status: 'rejected_target_mismatch',
      reason: `Mutation targets (${mutation.conversationId}/${mutation.messageId}) which does not match server message (${serverMessage.conversationId}/${serverMessage.id})`
    }
  }

  const isAuthor = mutation.actorId === serverMessage.authorId
  const canModerateRetract = mutation.kind === 'retract' && MODERATOR_ROLES.has(mutation.actorRole)
  if (!isAuthor && !canModerateRetract) {
    return {
      status: 'rejected_unauthorized',
      reason: `Actor '${mutation.actorId}' (${mutation.actorRole}) is not authorized to ${mutation.kind} message '${serverMessage.id}' authored by '${serverMessage.authorId}'`
    }
  }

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
    return { status: 'applied', nextVersion: serverMessage.version + 1 }
  }
  if (mutation.baseVersion !== serverMessage.version) {
    return {
      status: 'conflict_version_mismatch',
      expectedBaseVersion: mutation.baseVersion,
      currentVersion: serverMessage.version,
      ...(mutation.actorStillCanRead ? { serverText: serverMessage.text } : {}),
      serverTextRedacted: !mutation.actorStillCanRead
    }
  }
  return { status: 'applied', nextVersion: serverMessage.version + 1 }
}
