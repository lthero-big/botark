/**
 * Pure-logic mobile Hub security state machine, strict TLS validator,
 * idempotency + replay-window guard, and offline/dual-locality outbox prototype.
 *
 * Aligns with BotArk Project Overview (rev6) security contract and RHEA-614/615:
 * - Trusted device identity with short-lived access tokens, refresh rotation,
 *   and immediate revocation + local wipe directives.
 * - Strict HTTPS/WSS validation rejecting cleartext non-loopback endpoints,
 *   insecure TLS bypass flags, and query-string bearer tokens.
 * - Per-request idempotency key + nonce + timestamp replay protection.
 * - Dual-target offline queue routing: cloud Bots remain deliverable via Hub
 *   when the desktop node is offline; desktop-local nodes explicitly degrade
 *   or queue cleanly without silent drops or duplicate sends.
 *
 * Pure ES2023 module (no Node-only imports) so it passes both tsconfig.node
 * and tsconfig.web cleanly.
 */

import type { MobileCapabilityScope } from './capabilityMatrix'

/* -------------------------------------------------------------------------- */
/* 1. Strict TLS & Hub Endpoint Validation                                    */
/* -------------------------------------------------------------------------- */

export interface HubEndpointTlsOptions {
  /** Must NEVER be true; present only so callers cannot smuggle an insecure override. */
  readonly allowInsecureTls?: boolean
  /** Must NEVER be false; rejects Node-style TLS verification bypass flags. */
  readonly rejectUnauthorized?: boolean
  /** Minimum TLS protocol version for non-loopback endpoints. Defaults to 'TLSv1.3' (RHEA-615). */
  readonly minTlsVersion?: 'TLSv1.2' | 'TLSv1.3' | string
  /** Explicit opt-in for isolated local loopback testing (127.0.0.1 / ::1 / localhost). Defaults to false. */
  readonly allowIsolatedLoopback?: boolean
}

export type HubEndpointErrorCode =
  | 'insecure_tls_forbidden'
  | 'tls_version_too_low'
  | 'invalid_url'
  | 'unsupported_scheme'
  | 'embedded_credentials_forbidden'
  | 'token_in_query_forbidden'
  | 'cleartext_transport_forbidden'
  | 'cleartext_loopback_not_opted_in'

export type HubEndpointValidationResult =
  | { readonly ok: true; readonly normalizedOrigin: string; readonly isLoopback: boolean }
  | { readonly ok: false; readonly code: HubEndpointErrorCode; readonly message: string }

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const FORBIDDEN_QUERY_TOKEN_KEYS: ReadonlySet<string> = new Set([
  'token',
  'access_token',
  'refresh_token',
  'device_token',
  'api_key',
  'apikey',
  'auth',
  'authorization',
  'secret'
])

export function validateHubEndpoint(
  rawUrl: string,
  options: HubEndpointTlsOptions = {}
): HubEndpointValidationResult {
  if (options.allowInsecureTls === true || options.rejectUnauthorized === false) {
    return {
      ok: false,
      code: 'insecure_tls_forbidden',
      message: 'TLS certificate verification cannot be disabled (allowInsecureTls / rejectUnauthorized=false forbidden).'
    }
  }

  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    return {
      ok: false,
      code: 'invalid_url',
      message: 'Hub endpoint URL is invalid.'
    }
  }

  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'https:' && protocol !== 'wss:' && protocol !== 'http:' && protocol !== 'ws:') {
    return {
      ok: false,
      code: 'unsupported_scheme',
      message: `Unsupported transport scheme "${parsed.protocol}". Expected https:// or wss://.`
    }
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: 'embedded_credentials_forbidden',
      message: 'Credentials must not be embedded in the Hub URL.'
    }
  }

  for (const key of parsed.searchParams.keys()) {
    if (FORBIDDEN_QUERY_TOKEN_KEYS.has(key.toLowerCase())) {
      return {
        ok: false,
        code: 'token_in_query_forbidden',
        message: `Sensitive parameter "${key}" must never be passed in URL query strings.`
      }
    }
  }

  const host = parsed.hostname.toLowerCase()
  const isLoopback = LOOPBACK_HOSTS.has(host)
  const isCleartext = protocol === 'http:' || protocol === 'ws:'

  if (isCleartext) {
    if (!isLoopback) {
      return {
        ok: false,
        code: 'cleartext_transport_forbidden',
        message: `Cleartext ${protocol}// is forbidden for non-loopback host "${host}". Use HTTPS/WSS with TLS 1.3.`
      }
    }
    if (options.allowIsolatedLoopback !== true) {
      return {
        ok: false,
        code: 'cleartext_loopback_not_opted_in',
        message: 'Cleartext loopback requires explicit allowIsolatedLoopback opt-in for isolated environments.'
      }
    }
  } else if (!isLoopback && options.minTlsVersion !== undefined && options.minTlsVersion !== 'TLSv1.3') {
    return {
      ok: false,
      code: 'tls_version_too_low',
      message: `Non-loopback Hub endpoints require TLSv1.3 (received "${options.minTlsVersion}").`
    }
  }

  return {
    ok: true,
    normalizedOrigin: `${protocol}//${parsed.host}`,
    isLoopback
  }
}

/* -------------------------------------------------------------------------- */
/* 1b. Fail-Closed Local Secure Storage Policy (Android Keystore / Keychain)  */
/* -------------------------------------------------------------------------- */

export interface MobileSecureStorageConfig {
  readonly platform: 'android' | 'ios'
  /** True when hardware-backed Keystore / Keychain initialized cleanly. */
  readonly hardwareVaultReady: boolean
  /** Must NEVER be true: forbids Android `botark_vault_fallback` plaintext SharedPreferences fallback (RHEA-622). */
  readonly allowPlaintextFallback: boolean
  /** Local message cache / offline outbox must be encrypted at rest. */
  readonly encryptLocalCache: boolean
}

export type SecureStoragePolicyResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly code: 'plaintext_fallback_forbidden' | 'hardware_vault_unavailable' | 'unencrypted_cache_forbidden'
      readonly message: string
    }

export function validateSecureStorageConfig(config: MobileSecureStorageConfig): SecureStoragePolicyResult {
  if (config.allowPlaintextFallback) {
    return {
      ok: false,
      code: 'plaintext_fallback_forbidden',
      message: `Fail-closed violation on ${config.platform}: falling back to plaintext storage (e.g. SharedPreferences) is strictly forbidden.`
    }
  }
  if (!config.hardwareVaultReady) {
    return {
      ok: false,
      code: 'hardware_vault_unavailable',
      message: `Hardware secure storage is unavailable on ${config.platform}; refuse to store session credentials instead of degrading to plaintext.`
    }
  }
  if (!config.encryptLocalCache) {
    return {
      ok: false,
      code: 'unencrypted_cache_forbidden',
      message: `Local conversation cache and offline outbox must be encrypted at rest on ${config.platform}.`
    }
  }
  return { ok: true }
}

/* -------------------------------------------------------------------------- */
/* 2. Trusted Device Session State Machine (Short-lived Token + Revocation)   */
/* -------------------------------------------------------------------------- */

export type DeviceSessionStatus = 'unregistered' | 'active' | 'expired' | 'revoked'

/**
 * Aligns with RHEA-615 `ShortLivedSessionCredential`: every mobile device session
 * is strictly bound to `(principalId, accountId, deviceId)` with short-lived TTL.
 */
export interface TrustedDeviceRegistration {
  readonly principalId: string
  readonly accountId: string
  readonly deviceId: string
  readonly publicKeyThumbprint: string
  readonly accessToken: string
  readonly refreshTokenId: string
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  readonly scopes: readonly MobileCapabilityScope[]
  readonly secureStorage?: MobileSecureStorageConfig
}

export interface LocalCleanupDirective {
  readonly reason: 'user_logout' | 'server_revoked' | 'refresh_token_reuse_detected'
  readonly clearSecureVault: true
  readonly clearLocalCache: true
  readonly clearOfflineQueue: true
  readonly clearWebViewCookies: true
  readonly disconnectSockets: true
  readonly stopReconnectTimers: true
}

export type SessionAuthErrorCode =
  | 'unregistered_device'
  | 'credential_binding_mismatch'
  | 'device_revoked'
  | 'token_expired'
  | 'token_mismatch'
  | 'insufficient_scope'
  | 'invalid_token_ttl'
  | 'refresh_token_mismatch'
  | 'refresh_token_reused'
  | 'plaintext_fallback_forbidden'
  | 'hardware_vault_unavailable'
  | 'unencrypted_cache_forbidden'
  | HubEndpointErrorCode

export type SessionAuthResult =
  | { readonly ok: true; readonly principalId: string; readonly accountId: string; readonly deviceId: string }
  | {
      readonly ok: false
      readonly code: SessionAuthErrorCode
      readonly message: string
      readonly cleanupDirective?: LocalCleanupDirective
    }

export interface SessionGuardOptions {
  /** Maximum allowed lifetime for short-lived access tokens. Defaults to 60 minutes. */
  readonly maxAccessTokenTtlMs?: number
  /** Clock skew leeway when checking expiry. Defaults to 5 seconds. */
  readonly clockSkewToleranceMs?: number
}

export const DEFAULT_MAX_ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000
export const DEFAULT_CLOCK_SKEW_TOLERANCE_MS = 5 * 1000

export class MobileHubSessionGuard {
  private status: DeviceSessionStatus = 'unregistered'
  private principalId: string | null = null
  private accountId: string | null = null
  private deviceId: string | null = null
  private publicKeyThumbprint: string | null = null
  private accessToken: string | null = null
  private activeRefreshTokenId: string | null = null
  private readonly retiredRefreshTokenIds = new Set<string>()
  private expiresAtMs = 0
  private scopes = new Set<MobileCapabilityScope>()
  private lastCleanupDirective: LocalCleanupDirective | null = null
  private readonly maxAccessTokenTtlMs: number
  private readonly clockSkewToleranceMs: number

  constructor(options: SessionGuardOptions = {}) {
    this.maxAccessTokenTtlMs = options.maxAccessTokenTtlMs ?? DEFAULT_MAX_ACCESS_TOKEN_TTL_MS
    this.clockSkewToleranceMs = options.clockSkewToleranceMs ?? DEFAULT_CLOCK_SKEW_TOLERANCE_MS
  }

  getStatus(nowMs: number = Date.now()): DeviceSessionStatus {
    if (this.status === 'active' && nowMs >= this.expiresAtMs - this.clockSkewToleranceMs) {
      return 'expired'
    }
    return this.status
  }

  getDeviceId(): string | null {
    return this.deviceId
  }

  getPublicKeyThumbprint(): string | null {
    return this.publicKeyThumbprint
  }

  getLastCleanupDirective(): LocalCleanupDirective | null {
    return this.lastCleanupDirective
  }

  registerTrustedDevice(registration: TrustedDeviceRegistration, nowMs: number = Date.now()): SessionAuthResult {
    if (registration.secureStorage) {
      const storageCheck = validateSecureStorageConfig(registration.secureStorage)
      if (!storageCheck.ok) {
        return { ok: false, code: storageCheck.code, message: storageCheck.message }
      }
    }

    if (
      !registration.principalId.trim() ||
      !registration.accountId.trim() ||
      !registration.deviceId.trim() ||
      !registration.publicKeyThumbprint.trim() ||
      !registration.accessToken.trim() ||
      !registration.refreshTokenId.trim()
    ) {
      return {
        ok: false,
        code: 'unregistered_device',
        message: 'ShortLivedSessionCredential requires principalId, accountId, deviceId, publicKeyThumbprint, accessToken, and refreshTokenId.'
      }
    }

    const ttl = registration.expiresAtMs - registration.issuedAtMs
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > this.maxAccessTokenTtlMs) {
      return {
        ok: false,
        code: 'invalid_token_ttl',
        message: `Access token TTL must be short-lived (1ms to ${this.maxAccessTokenTtlMs}ms).`
      }
    }

    if (nowMs >= registration.expiresAtMs) {
      return {
        ok: false,
        code: 'token_expired',
        message: 'Cannot register a device with an already-expired access token.'
      }
    }

    this.status = 'active'
    this.principalId = registration.principalId.trim()
    this.accountId = registration.accountId.trim()
    this.deviceId = registration.deviceId.trim()
    this.publicKeyThumbprint = registration.publicKeyThumbprint.trim()
    this.accessToken = registration.accessToken
    this.activeRefreshTokenId = registration.refreshTokenId
    this.retiredRefreshTokenIds.clear()
    this.expiresAtMs = registration.expiresAtMs
    this.scopes = new Set(registration.scopes)
    this.lastCleanupDirective = null

    return { ok: true, principalId: this.principalId, accountId: this.accountId, deviceId: this.deviceId }
  }

  /**
   * Rotates a short-lived access token using the single-use refresh token ID.
   * Reusing a previously retired refresh token indicates token theft and
   * immediately revokes the entire device session.
   */
  rotateAccessToken(params: {
    readonly presentedRefreshTokenId: string
    readonly nextAccessToken: string
    readonly nextRefreshTokenId: string
    readonly issuedAtMs: number
    readonly expiresAtMs: number
  }): SessionAuthResult {
    if (this.status === 'unregistered') {
      return { ok: false, code: 'unregistered_device', message: 'Device is not registered.' }
    }
    if (this.status === 'revoked') {
      return {
        ok: false,
        code: 'device_revoked',
        message: 'Device has been revoked and cannot rotate tokens.',
        cleanupDirective: this.lastCleanupDirective ?? undefined
      }
    }

    if (this.retiredRefreshTokenIds.has(params.presentedRefreshTokenId)) {
      const cleanup = this.revoke('refresh_token_reuse_detected')
      return {
        ok: false,
        code: 'refresh_token_reused',
        message: 'Refresh token reuse detected; device session has been revoked immediately.',
        cleanupDirective: cleanup
      }
    }

    if (params.presentedRefreshTokenId !== this.activeRefreshTokenId) {
      return {
        ok: false,
        code: 'refresh_token_mismatch',
        message: 'Presented refresh token does not match the active device session.'
      }
    }

    const ttl = params.expiresAtMs - params.issuedAtMs
    if (
      !params.nextAccessToken.trim() ||
      !params.nextRefreshTokenId.trim() ||
      params.nextRefreshTokenId === this.activeRefreshTokenId ||
      !Number.isFinite(ttl) ||
      ttl <= 0 ||
      ttl > this.maxAccessTokenTtlMs
    ) {
      return {
        ok: false,
        code: 'invalid_token_ttl',
        message: 'Rotated token must be short-lived and use a fresh refreshTokenId.'
      }
    }

    this.retiredRefreshTokenIds.add(this.activeRefreshTokenId)
    this.accessToken = params.nextAccessToken
    this.activeRefreshTokenId = params.nextRefreshTokenId
    this.expiresAtMs = params.expiresAtMs
    this.status = 'active'

    return { ok: true, principalId: this.principalId!, accountId: this.accountId!, deviceId: this.deviceId! }
  }

  /**
   * Permanently revokes the current device session, wipes in-memory token material,
   * and returns the mandatory local cleanup directive for native clients.
   */
  revoke(reason: LocalCleanupDirective['reason'] = 'server_revoked'): LocalCleanupDirective {
    this.status = 'revoked'
    this.accessToken = null
    this.activeRefreshTokenId = null
    this.publicKeyThumbprint = null
    this.expiresAtMs = 0
    this.scopes.clear()

    const directive: LocalCleanupDirective = {
      reason,
      clearSecureVault: true,
      clearLocalCache: true,
      clearOfflineQueue: true,
      clearWebViewCookies: true,
      disconnectSockets: true,
      stopReconnectTimers: true
    }
    this.lastCleanupDirective = directive
    return directive
  }

  authorizeRequest(params: {
    readonly endpointUrl: string
    readonly tlsOptions?: HubEndpointTlsOptions
    readonly presentedAccessToken?: string
    readonly expectedPrincipalId?: string
    readonly expectedAccountId?: string
    readonly expectedDeviceId?: string
    readonly expectedPublicKeyThumbprint?: string
    readonly requiredScopes?: readonly MobileCapabilityScope[]
    readonly nowMs?: number
  }): SessionAuthResult {
    const tls = validateHubEndpoint(params.endpointUrl, params.tlsOptions)
    if (!tls.ok) {
      return { ok: false, code: tls.code, message: tls.message }
    }

    const nowMs = params.nowMs ?? Date.now()

    if (this.status === 'unregistered') {
      return {
        ok: false,
        code: 'unregistered_device',
        message: 'Mobile device is not registered with Hub.'
      }
    }

    if (this.status === 'revoked') {
      return {
        ok: false,
        code: 'device_revoked',
        message: 'This device session was revoked. Re-authenticate via trusted pairing.',
        cleanupDirective: this.lastCleanupDirective ?? undefined
      }
    }

    if (nowMs >= this.expiresAtMs - this.clockSkewToleranceMs) {
      this.status = 'expired'
      return {
        ok: false,
        code: 'token_expired',
        message: 'Short-lived access token has expired; rotate token before retrying.'
      }
    }

    if (params.presentedAccessToken !== undefined && params.presentedAccessToken !== this.accessToken) {
      return {
        ok: false,
        code: 'token_mismatch',
        message: 'Presented access token is invalid for this device session.'
      }
    }

    if (
      (params.expectedPrincipalId !== undefined && params.expectedPrincipalId !== this.principalId) ||
      (params.expectedAccountId !== undefined && params.expectedAccountId !== this.accountId) ||
      (params.expectedDeviceId !== undefined && params.expectedDeviceId !== this.deviceId) ||
      (params.expectedPublicKeyThumbprint !== undefined &&
        params.expectedPublicKeyThumbprint !== this.publicKeyThumbprint)
    ) {
      return {
        ok: false,
        code: 'credential_binding_mismatch',
        message: 'Credential binding mismatch against (principalId, accountId, deviceId, publicKeyThumbprint).'
      }
    }

    for (const scope of params.requiredScopes ?? []) {
      if (!this.scopes.has(scope)) {
        return {
          ok: false,
          code: 'insufficient_scope',
          message: `Device session lacks required scope "${scope}".`
        }
      }
    }

    return { ok: true, principalId: this.principalId!, accountId: this.accountId!, deviceId: this.deviceId! }
  }
}

/* -------------------------------------------------------------------------- */
/* 3. Request Idempotency + Triple Anti-Replay (Nonce + 60s Window + clientSeq) */
/* -------------------------------------------------------------------------- */

export interface ReplayCheckRequest {
  readonly idempotencyKey: string
  readonly nonce: string
  readonly timestampMs: number
  /** Strictly monotonic per-device sequence number (RHEA-615 triple anti-replay). */
  readonly clientSeq: number
  readonly payloadFingerprint: string
  readonly nowMs?: number
}

export type ReplayErrorCode =
  | 'invalid_replay_headers'
  | 'timestamp_out_of_window'
  | 'replay_detected'
  | 'client_seq_out_of_order'
  | 'idempotency_conflict'

export type ReplayCheckResult<TResult = unknown> =
  | { readonly ok: true; readonly deduplicated: false }
  | { readonly ok: true; readonly deduplicated: true; readonly cachedResult?: TResult }
  | { readonly ok: false; readonly code: ReplayErrorCode; readonly message: string }

interface IdempotencyRecord<TResult> {
  readonly payloadFingerprint: string
  readonly expiresAtMs: number
  cachedResult?: TResult
}

/** Matches RHEA-615 60-second anti-replay window. */
export const DEFAULT_REPLAY_WINDOW_MS = 60 * 1000
export const DEFAULT_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000

const SAFE_TOKEN_RE = /^[A-Za-z0-9._:-]{8,128}$/

export class ReplayWindowGuard<TResult = unknown> {
  private readonly seenNonces = new Map<string, number>()
  private readonly idempotencyRecords = new Map<string, IdempotencyRecord<TResult>>()
  private lastAcceptedSeq = 0
  private readonly replayWindowMs: number
  private readonly idempotencyTtlMs: number

  constructor(options?: { readonly replayWindowMs?: number; readonly idempotencyTtlMs?: number }) {
    this.replayWindowMs = options?.replayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS
    this.idempotencyTtlMs = options?.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS
  }

  private prune(nowMs: number): void {
    for (const [nonce, expiresAt] of this.seenNonces) {
      if (expiresAt <= nowMs) this.seenNonces.delete(nonce)
    }
    for (const [key, record] of this.idempotencyRecords) {
      if (record.expiresAtMs <= nowMs) this.idempotencyRecords.delete(key)
    }
  }

  verifyAndRecord(req: ReplayCheckRequest): ReplayCheckResult<TResult> {
    const nowMs = req.nowMs ?? Date.now()
    this.prune(nowMs)

    if (
      !SAFE_TOKEN_RE.test(req.idempotencyKey) ||
      !SAFE_TOKEN_RE.test(req.nonce) ||
      !req.payloadFingerprint.trim() ||
      !Number.isFinite(req.timestampMs) ||
      !Number.isInteger(req.clientSeq) ||
      req.clientSeq <= 0
    ) {
      return {
        ok: false,
        code: 'invalid_replay_headers',
        message: 'Request must include valid idempotencyKey, nonce (8-128 safe chars), positive integer clientSeq, timestampMs, and payloadFingerprint.'
      }
    }

    if (Math.abs(nowMs - req.timestampMs) > this.replayWindowMs) {
      return {
        ok: false,
        code: 'timestamp_out_of_window',
        message: `Request timestamp is outside the allowed ±${this.replayWindowMs}ms replay window.`
      }
    }

    // Nonce must strictly be single-use, even for retries (retries MUST mint a fresh nonce & next clientSeq while reusing idempotencyKey).
    if (this.seenNonces.has(req.nonce)) {
      return {
        ok: false,
        code: 'replay_detected',
        message: 'Duplicate request nonce detected; possible replay attack.'
      }
    }

    if (req.clientSeq <= this.lastAcceptedSeq) {
      return {
        ok: false,
        code: 'client_seq_out_of_order',
        message: `Monotonic clientSeq required (received ${req.clientSeq}, last accepted ${this.lastAcceptedSeq}).`
      }
    }

    const existing = this.idempotencyRecords.get(req.idempotencyKey)
    if (existing) {
      if (existing.payloadFingerprint !== req.payloadFingerprint) {
        return {
          ok: false,
          code: 'idempotency_conflict',
          message: 'Idempotency key was already used for a different payload.'
        }
      }
      this.seenNonces.set(req.nonce, nowMs + this.replayWindowMs)
      this.lastAcceptedSeq = req.clientSeq
      return {
        ok: true,
        deduplicated: true,
        cachedResult: existing.cachedResult
      }
    }

    this.seenNonces.set(req.nonce, nowMs + this.replayWindowMs)
    this.lastAcceptedSeq = req.clientSeq
    this.idempotencyRecords.set(req.idempotencyKey, {
      payloadFingerprint: req.payloadFingerprint,
      expiresAtMs: nowMs + this.idempotencyTtlMs
    })

    return { ok: true, deduplicated: false }
  }

  recordOutcome(idempotencyKey: string, result: TResult): void {
    const entry = this.idempotencyRecords.get(idempotencyKey)
    if (entry) {
      entry.cachedResult = result
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 4. Offline Queue & Dual-Locality Routing (Cloud Bot vs Desktop Local Node) */
/* -------------------------------------------------------------------------- */

export type OutboundTargetLocality = 'cloud_bot' | 'desktop_local_node'

export type OutboxEntryState =
  | 'queued_offline'
  | 'queued_waiting_desktop'
  | 'delivered'
  | 'failed_permanent'

export interface MobileOutboundIntent {
  readonly idempotencyKey: string
  readonly conversationId: string
  readonly targetBotId: string
  readonly targetLocality: OutboundTargetLocality
  readonly payloadFingerprint: string
  readonly text: string
  readonly createdAtMs: number
  /** When true, desktop-local messages while desktop is offline are queued instead of returning an immediate error. */
  readonly queueWhenDesktopOffline?: boolean
}

export interface MobileRoutingEnvironment {
  readonly hubOnline: boolean
  readonly desktopNodeOnline: boolean
  readonly sessionStatus: DeviceSessionStatus
}

export interface QueuedOutboxRecord {
  readonly intent: MobileOutboundIntent
  state: OutboxEntryState
  attemptCount: number
  lastError?: string
  serverMessageId?: string
}

export type OutboxSubmitResult =
  | { readonly status: 'ready_to_send'; readonly idempotencyKey: string; readonly route: 'hub_cloud' | 'hub_to_desktop_node' }
  | { readonly status: 'queued_offline'; readonly idempotencyKey: string; readonly recoverable: true; readonly message: string }
  | {
      readonly status: 'desktop_node_offline_queued'
      readonly idempotencyKey: string
      readonly errorCode: 'desktop_node_offline'
      readonly recoverable: true
      readonly message: string
    }
  | {
      readonly status: 'desktop_node_offline_error'
      readonly idempotencyKey: string
      readonly errorCode: 'desktop_node_offline'
      readonly recoverable: true
      readonly message: string
    }
  | { readonly status: 'already_delivered'; readonly idempotencyKey: string; readonly serverMessageId?: string }
  | { readonly status: 'already_queued'; readonly idempotencyKey: string }
  | { readonly status: 'rejected'; readonly errorCode: 'session_unauthorized' | 'idempotency_conflict'; readonly message: string }

export type OutboxTransportDispatchResult =
  | { readonly ok: true; readonly serverMessageId: string }
  | { readonly ok: false; readonly retryable: boolean; readonly errorCode: string; readonly message: string }

export interface OutboxFlushSummary {
  readonly deliveredKeys: string[]
  readonly skippedDesktopOfflineKeys: string[]
  readonly failedRetryableKeys: string[]
  readonly failedPermanentKeys: string[]
}

export class MobileOfflineOutbox {
  private readonly records = new Map<string, QueuedOutboxRecord>()

  listPending(): readonly QueuedOutboxRecord[] {
    return [...this.records.values()].filter(
      (r) => r.state === 'queued_offline' || r.state === 'queued_waiting_desktop'
    )
  }

  getRecord(idempotencyKey: string): QueuedOutboxRecord | undefined {
    return this.records.get(idempotencyKey)
  }

  purgeAll(): void {
    this.records.clear()
  }

  submit(intent: MobileOutboundIntent, env: MobileRoutingEnvironment): OutboxSubmitResult {
    if (env.sessionStatus === 'unregistered' || env.sessionStatus === 'revoked') {
      return {
        status: 'rejected',
        errorCode: 'session_unauthorized',
        message: 'Cannot send or queue messages while device session is unregistered or revoked.'
      }
    }

    const existing = this.records.get(intent.idempotencyKey)
    if (existing) {
      if (existing.intent.payloadFingerprint !== intent.payloadFingerprint) {
        return {
          status: 'rejected',
          errorCode: 'idempotency_conflict',
          message: 'Idempotency key already belongs to a different outbound message.'
        }
      }
      if (existing.state === 'delivered') {
        return {
          status: 'already_delivered',
          idempotencyKey: intent.idempotencyKey,
          serverMessageId: existing.serverMessageId
        }
      }
      if (existing.state === 'queued_offline' || existing.state === 'queued_waiting_desktop') {
        return {
          status: 'already_queued',
          idempotencyKey: intent.idempotencyKey
        }
      }
    }

    // Hub offline (or access token temporarily expired while offline): queue reliably without losing the message.
    if (!env.hubOnline || env.sessionStatus === 'expired') {
      this.records.set(intent.idempotencyKey, {
        intent,
        state: 'queued_offline',
        attemptCount: 0
      })
      return {
        status: 'queued_offline',
        idempotencyKey: intent.idempotencyKey,
        recoverable: true,
        message: 'Hub is unreachable; message queued locally and will send once reconnected.'
      }
    }

    // Hub is online: cloud Bots route directly through Hub even if Desktop node is offline.
    if (intent.targetLocality === 'cloud_bot') {
      this.records.set(intent.idempotencyKey, {
        intent,
        state: 'queued_offline',
        attemptCount: 0
      })
      return {
        status: 'ready_to_send',
        idempotencyKey: intent.idempotencyKey,
        route: 'hub_cloud'
      }
    }

    // Target is hosted on a Desktop local execution node.
    if (!env.desktopNodeOnline) {
      if (intent.queueWhenDesktopOffline) {
        this.records.set(intent.idempotencyKey, {
          intent,
          state: 'queued_waiting_desktop',
          attemptCount: 0,
          lastError: 'Desktop execution node is offline.'
        })
        return {
          status: 'desktop_node_offline_queued',
          idempotencyKey: intent.idempotencyKey,
          errorCode: 'desktop_node_offline',
          recoverable: true,
          message: 'Desktop execution node is offline. Message is queued and will dispatch when the desktop reconnects.'
        }
      }
      return {
        status: 'desktop_node_offline_error',
        idempotencyKey: intent.idempotencyKey,
        errorCode: 'desktop_node_offline',
        recoverable: true,
        message: 'Desktop execution node is offline. Reconnect desktop or choose a cloud Bot reachable via Hub.'
      }
    }

    this.records.set(intent.idempotencyKey, {
      intent,
      state: 'queued_offline',
      attemptCount: 0
    })
    return {
      status: 'ready_to_send',
      idempotencyKey: intent.idempotencyKey,
      route: 'hub_to_desktop_node'
    }
  }

  /**
   * Flushes eligible queued messages in FIFO order after reconnection, preserving
   * each message's original idempotencyKey so retries never create duplicates.
   */
  async flush(
    env: MobileRoutingEnvironment,
    dispatch: (intent: MobileOutboundIntent) => Promise<OutboxTransportDispatchResult>
  ): Promise<OutboxFlushSummary> {
    const summary: OutboxFlushSummary = {
      deliveredKeys: [],
      skippedDesktopOfflineKeys: [],
      failedRetryableKeys: [],
      failedPermanentKeys: []
    }

    if (!env.hubOnline || env.sessionStatus !== 'active') {
      return summary
    }

    for (const record of this.records.values()) {
      if (record.state !== 'queued_offline' && record.state !== 'queued_waiting_desktop') {
        continue
      }

      if (record.intent.targetLocality === 'desktop_local_node' && !env.desktopNodeOnline) {
        record.state = 'queued_waiting_desktop'
        record.lastError = 'Desktop execution node is offline.'
        summary.skippedDesktopOfflineKeys.push(record.intent.idempotencyKey)
        continue
      }

      record.attemptCount += 1
      const outcome = await dispatch(record.intent)
      if (outcome.ok) {
        record.state = 'delivered'
        record.serverMessageId = outcome.serverMessageId
        record.lastError = undefined
        summary.deliveredKeys.push(record.intent.idempotencyKey)
      } else if (outcome.retryable) {
        record.state =
          outcome.errorCode === 'desktop_node_offline' ? 'queued_waiting_desktop' : 'queued_offline'
        record.lastError = outcome.message
        summary.failedRetryableKeys.push(record.intent.idempotencyKey)
      } else {
        record.state = 'failed_permanent'
        record.lastError = outcome.message
        summary.failedPermanentKeys.push(record.intent.idempotencyKey)
      }
    }

    return summary
  }
}
