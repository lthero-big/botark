/**
 * Pure-logic mobile Hub security state machine, strict TLS 1.3 validator,
 * fail-closed secure storage policy, per-device sliding-window replay guard,
 * single-flight refresh rotation with short idempotency grace window, and
 * re-entrancy-safe dual-locality outbox prototype.
 *
 * Strictly aligned with RHEA-615 (PR #6 SSOT) & RHEA-622 (PR #5 security audit):
 * - `ShortLivedSessionCredential`: bound to `(principalId, accountId, deviceId, publicKeyFingerprint)`,
 *   short-lived TTL capped at 15 minutes (`900_000ms`), paired with 2D authorization
 *   (`MobileCapabilityScope` action scope × `HubSessionScopes` resource ACL).
 * - Error codes directly imported from RHEA-615 SSOT `HubSyncSecurityDenyCode`
 *   (`tls_required_for_non_loopback`, `device_not_registered`, `device_revoked`,
 *   `credential_expired`, `credential_ttl_exceeded`, `credential_missing_or_invalid`,
 *   `device_credential_mismatch`, `cross_tenant_or_account_denied`, `replay_nonce_reused`,
 *   `replay_timestamp_skew`, `replay_seq_duplicate`, `replay_seq_out_of_window`,
 *   and resource `*_unauthorized`).
 * - TLS 1.3 default enforcement on non-loopback endpoints (even when `minTlsVersion` is omitted).
 *   Native client stacks MUST mirror this at transport init:
 *   - Android OkHttp: `ConnectionSpec.Builder(ConnectionSpec.RESTRICTED_TLS).tlsVersions(TlsVersion.TLS_1_3).build()`
 *   - iOS URLSession: `URLSessionConfiguration.tlsMinimumSupportedProtocolVersion = .TLSv13`
 * - Per-device sliding-bitmap sequence window + ±60s timestamp + unique Nonce + Idempotency-Key
 *   to tolerate mobile HTTP/2 + WSS weak-network concurrency while blocking true replays.
 * - Single-flight refresh mutex + 10–15s same-device-key grace window so weak-network
 *   packet loss during token rotation never triggers false self-destruct revocation.
 *
 * Pure ES2023 module (no Node-only imports) so it passes both tsconfig.node
 * and tsconfig.web cleanly.
 */

import {
  DEFAULT_MAX_CLOCK_SKEW_MS,
  DEFAULT_MAX_CREDENTIAL_TTL_MS,
  DEFAULT_REFRESH_GRACE_WINDOW_MS,
  DEFAULT_REPLAY_WINDOW_SIZE
} from '../hub/syncSecurityGuard'
import type { HubSyncSecurityDenyCode } from '../hub/types'
import {
  evaluateResourceAcl,
  type HubSessionScopes,
  type MobileCapabilityScope,
  type MobileResourceTarget,
  type ResourceAclDenyCode
} from './capabilityMatrix'

/* -------------------------------------------------------------------------- */
/* 1. Strict TLS 1.3 & Hub Endpoint Validation                                */
/* -------------------------------------------------------------------------- */

export interface HubEndpointTlsOptions {
  /** Must NEVER be true; present only so callers cannot smuggle an insecure override. */
  readonly allowInsecureTls?: boolean
  /** Must NEVER be false; rejects Node-style TLS verification bypass flags. */
  readonly rejectUnauthorized?: boolean
  /**
   * Minimum TLS protocol version for non-loopback endpoints.
   * Defaults explicitly to `'TLSv1.3'` when omitted (RHEA-615).
   * Native stacks must enforce via OkHttp `ConnectionSpec` (`TlsVersion.TLS_1_3`)
   * and iOS `URLSessionConfiguration.tlsMinimumSupportedProtocolVersion = .TLSv13`.
   */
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
  | 'tls_required_for_non_loopback'
  | 'cleartext_loopback_not_opted_in'

export type HubEndpointValidationResult =
  | {
      readonly ok: true
      readonly normalizedOrigin: string
      readonly isLoopback: boolean
      readonly enforcedMinTlsVersion: 'TLSv1.3' | 'loopback_cleartext'
    }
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

export const REQUIRED_NON_LOOPBACK_MIN_TLS = 'TLSv1.3' as const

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
        code: 'tls_required_for_non_loopback',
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
    return {
      ok: true,
      normalizedOrigin: `${protocol}//${parsed.host}`,
      isLoopback: true,
      enforcedMinTlsVersion: 'loopback_cleartext'
    }
  }

  // Explicitly default omitted `minTlsVersion` to TLSv1.3 (fail-closed, never downgrade to TLSv1.2).
  const effectiveMinTls = options.minTlsVersion ?? REQUIRED_NON_LOOPBACK_MIN_TLS
  if (!isLoopback && effectiveMinTls !== REQUIRED_NON_LOOPBACK_MIN_TLS) {
    return {
      ok: false,
      code: 'tls_version_too_low',
      message: `Non-loopback Hub endpoints require ${REQUIRED_NON_LOOPBACK_MIN_TLS} (received "${effectiveMinTls}").`
    }
  }

  return {
    ok: true,
    normalizedOrigin: `${protocol}//${parsed.host}`,
    isLoopback,
    enforcedMinTlsVersion: REQUIRED_NON_LOOPBACK_MIN_TLS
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
  /** True when native write APIs surface errors (`throws`) instead of silently ignoring OSStatus/IO failure. */
  readonly verifyPersistErrors?: boolean
}

export type SecureStoragePolicyResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly code:
        | 'plaintext_fallback_forbidden'
        | 'hardware_vault_unavailable'
        | 'unencrypted_cache_forbidden'
        | 'unverified_persist_forbidden'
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
  if (config.verifyPersistErrors === false) {
    return {
      ok: false,
      code: 'unverified_persist_forbidden',
      message: `Secure storage on ${config.platform} must propagate write failures (e.g. iOS Keychain OSStatus throws) before retiring old credentials.`
    }
  }
  return { ok: true }
}

/* -------------------------------------------------------------------------- */
/* 2. Trusted Device Session State Machine (RHEA-615 SSOT Aligned)            */
/* -------------------------------------------------------------------------- */

export type DeviceSessionStatus = 'unregistered' | 'active' | 'expired' | 'revoked'

/**
 * Aligns with RHEA-615 (PR #6) `ShortLivedSessionCredential`:
 * - Bound to `(principalId, accountId, deviceId, publicKeyFingerprint)`.
 * - Short-lived TTL strictly capped at 15 minutes (`900_000ms`).
 * - Two-dimensional authorization: Action Scope (`actionScopes`) × Resource ACL (`resourceScopes`).
 */
export interface TrustedDeviceRegistration {
  readonly sessionTokenId: string
  readonly principalId: string
  readonly accountId: string
  readonly deviceId: string
  readonly publicKeyFingerprint: string
  readonly accessToken: string
  readonly refreshTokenId: string
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  readonly rotatedFromTokenId?: string
  /** Dimension 1: Action scopes (`MobileCapabilityScope`). */
  readonly actionScopes: readonly MobileCapabilityScope[]
  /** Dimension 2: Resource ACL (`HubSessionScopes`, aligned with RHEA-615). */
  readonly resourceScopes: HubSessionScopes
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
  | Extract<
      HubSyncSecurityDenyCode,
      | 'device_not_registered'
      | 'device_revoked'
      | 'credential_revoked'
      | 'credential_expired'
      | 'credential_ttl_exceeded'
      | 'credential_missing_or_invalid'
      | 'device_credential_mismatch'
      | 'cross_tenant_or_account_denied'
      | 'refresh_token_reused'
    >
  | 'insufficient_scope'
  | 'refresh_token_mismatch'
  | 'plaintext_fallback_forbidden'
  | 'hardware_vault_unavailable'
  | 'unencrypted_cache_forbidden'
  | 'unverified_persist_forbidden'
  | ResourceAclDenyCode
  | HubEndpointErrorCode

export type SessionAuthResult =
  | {
      readonly ok: true
      readonly sessionTokenId: string
      readonly refreshTokenId?: string
      readonly sessionExpiresAtMs?: number
      readonly principalId: string
      readonly accountId: string
      readonly deviceId: string
      readonly idempotentGraceRetry?: boolean
    }
  | {
      readonly ok: false
      readonly code: SessionAuthErrorCode
      readonly message: string
      readonly cleanupDirective?: LocalCleanupDirective
    }

export interface SessionGuardOptions {
  /** Maximum allowed lifetime for short-lived access tokens. Aligned to RHEA-615 SSOT: 15 minutes (`900_000ms`). */
  readonly maxAccessTokenTtlMs?: number
  /** Clock skew leeway when checking expiry. Defaults to 5 seconds. */
  readonly clockSkewToleranceMs?: number
  /**
   * Short idempotency grace window (default from RHEA-615 SSOT: 15s) for weak-network retries of
   * the immediately preceding refresh token under the same verified `publicKeyFingerprint`.
   */
  readonly refreshGraceWindowMs?: number
}

/** RHEA-615 SSOT constants re-exported directly (zero manual duplication). */
export const DEFAULT_MAX_ACCESS_TOKEN_TTL_MS = DEFAULT_MAX_CREDENTIAL_TTL_MS
export const DEFAULT_CLOCK_SKEW_TOLERANCE_MS = 5 * 1_000
export { DEFAULT_REFRESH_GRACE_WINDOW_MS }

interface GraceRotationRecord {
  readonly retiredRefreshTokenId: string
  readonly replacementSessionTokenId: string
  readonly replacementAccessToken: string
  readonly replacementRefreshTokenId: string
  readonly replacementExpiresAtMs: number
  readonly graceExpiresAtMs: number
  readonly boundPublicKeyFingerprint: string
}

export interface RotateAccessTokenParams {
  readonly presentedRefreshTokenId: string
  /** Device proof binding the retry to the same hardware key. Defaults to active device fingerprint when caller is local single-device client. */
  readonly presentedPublicKeyFingerprint?: string
  readonly nextSessionTokenId: string
  readonly nextAccessToken: string
  readonly nextRefreshTokenId: string
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  readonly nowMs?: number
}

export class MobileHubSessionGuard {
  private status: DeviceSessionStatus = 'unregistered'
  private sessionTokenId: string | null = null
  private principalId: string | null = null
  private accountId: string | null = null
  private deviceId: string | null = null
  private publicKeyFingerprint: string | null = null
  private accessToken: string | null = null
  private activeRefreshTokenId: string | null = null
  private readonly retiredRefreshTokenIds = new Set<string>()
  private recentGraceRotation: GraceRotationRecord | null = null
  private inFlightRefreshPromise: Promise<SessionAuthResult> | null = null
  private expiresAtMs = 0
  private actionScopes = new Set<MobileCapabilityScope>()
  private resourceScopes: HubSessionScopes | null = null
  private lastCleanupDirective: LocalCleanupDirective | null = null
  private readonly maxAccessTokenTtlMs: number
  private readonly clockSkewToleranceMs: number
  private readonly refreshGraceWindowMs: number

  constructor(options: SessionGuardOptions = {}) {
    this.maxAccessTokenTtlMs = options.maxAccessTokenTtlMs ?? DEFAULT_MAX_ACCESS_TOKEN_TTL_MS
    this.clockSkewToleranceMs = options.clockSkewToleranceMs ?? DEFAULT_CLOCK_SKEW_TOLERANCE_MS
    this.refreshGraceWindowMs = options.refreshGraceWindowMs ?? DEFAULT_REFRESH_GRACE_WINDOW_MS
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

  getPublicKeyFingerprint(): string | null {
    return this.publicKeyFingerprint
  }

  getActiveSessionTokenId(): string | null {
    return this.sessionTokenId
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
      !registration.sessionTokenId.trim() ||
      !registration.principalId.trim() ||
      !registration.accountId.trim() ||
      !registration.deviceId.trim() ||
      !registration.publicKeyFingerprint.trim() ||
      !registration.accessToken.trim() ||
      !registration.refreshTokenId.trim()
    ) {
      return {
        ok: false,
        code: 'credential_missing_or_invalid',
        message:
          'ShortLivedSessionCredential requires sessionTokenId, principalId, accountId, deviceId, publicKeyFingerprint, accessToken, and refreshTokenId.'
      }
    }

    const ttl = registration.expiresAtMs - registration.issuedAtMs
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > this.maxAccessTokenTtlMs) {
      return {
        ok: false,
        code: 'credential_ttl_exceeded',
        message: `Access token TTL must be short-lived (1ms to ${this.maxAccessTokenTtlMs}ms, max 15 minutes).`
      }
    }

    if (nowMs >= registration.expiresAtMs) {
      return {
        ok: false,
        code: 'credential_expired',
        message: 'Cannot register a device with an already-expired access token.'
      }
    }

    this.status = 'active'
    this.sessionTokenId = registration.sessionTokenId.trim()
    this.principalId = registration.principalId.trim()
    this.accountId = registration.accountId.trim()
    this.deviceId = registration.deviceId.trim()
    this.publicKeyFingerprint = registration.publicKeyFingerprint.trim()
    this.accessToken = registration.accessToken
    this.activeRefreshTokenId = registration.refreshTokenId
    this.retiredRefreshTokenIds.clear()
    this.recentGraceRotation = null
    this.inFlightRefreshPromise = null
    this.expiresAtMs = registration.expiresAtMs
    this.actionScopes = new Set(registration.actionScopes)
    this.resourceScopes = registration.resourceScopes
    this.lastCleanupDirective = null

    return {
      ok: true,
      sessionTokenId: this.sessionTokenId,
      principalId: this.principalId,
      accountId: this.accountId,
      deviceId: this.deviceId
    }
  }

  /**
   * Single-flight refresh mutex for concurrent mobile callers (e.g. parallel API calls
   * hitting 401 simultaneously on weak networks). Only one network rotation executes at
   * a time; concurrent callers await the same in-flight promise instead of triggering
   * duplicate rotations or false `refresh_token_reused` self-destruction.
   */
  refreshWithSingleFlight(
    fetcher: (activeRefreshTokenId: string, publicKeyFingerprint: string) => Promise<RotateAccessTokenParams>
  ): Promise<SessionAuthResult> {
    if (this.inFlightRefreshPromise) {
      return this.inFlightRefreshPromise
    }

    if (this.status === 'unregistered') {
      return Promise.resolve({
        ok: false,
        code: 'device_not_registered',
        message: 'Device is not registered.'
      })
    }
    if (this.status === 'revoked') {
      return Promise.resolve({
        ok: false,
        code: 'device_revoked',
        message: 'Device has been revoked and cannot rotate tokens.',
        cleanupDirective: this.lastCleanupDirective ?? undefined
      })
    }

    const activeRefresh = this.activeRefreshTokenId!
    const fingerprint = this.publicKeyFingerprint!

    const run = fetcher(activeRefresh, fingerprint).then((nextParams) => this.rotateAccessToken(nextParams))
    const tracked = run.finally(() => {
      if (this.inFlightRefreshPromise === tracked) {
        this.inFlightRefreshPromise = null
      }
    })

    this.inFlightRefreshPromise = tracked
    return tracked
  }

  /**
   * Rotates a short-lived access token using the single-use refresh token ID.
   *
   * Weak-network safety (RHEA-624 review fix):
   * - If the immediately retired refresh token is re-presented within `refreshGraceWindowMs`
   *   (10–15s) WITH the matching `publicKeyFingerprint`, returns an idempotent retry success
   *   with the replacement credential instead of revoking the device.
   * - Outside the grace window OR with a mismatched device fingerprint, reuse immediately
   *   triggers `refresh_token_reused` revocation and local wipe directive.
   */
  rotateAccessToken(params: RotateAccessTokenParams): SessionAuthResult {
    if (this.status === 'unregistered') {
      return { ok: false, code: 'device_not_registered', message: 'Device is not registered.' }
    }
    if (this.status === 'revoked') {
      return {
        ok: false,
        code: 'device_revoked',
        message: 'Device has been revoked and cannot rotate tokens.',
        cleanupDirective: this.lastCleanupDirective ?? undefined
      }
    }

    const nowMs = params.nowMs ?? params.issuedAtMs
    const presentedFingerprint = params.presentedPublicKeyFingerprint ?? this.publicKeyFingerprint

    if (this.retiredRefreshTokenIds.has(params.presentedRefreshTokenId)) {
      const grace = this.recentGraceRotation
      if (
        grace &&
        grace.retiredRefreshTokenId === params.presentedRefreshTokenId &&
        nowMs <= grace.graceExpiresAtMs &&
        presentedFingerprint === grace.boundPublicKeyFingerprint
      ) {
        return {
          ok: true,
          sessionTokenId: grace.replacementSessionTokenId,
          refreshTokenId: grace.replacementRefreshTokenId,
          sessionExpiresAtMs: grace.replacementExpiresAtMs,
          principalId: this.principalId!,
          accountId: this.accountId!,
          deviceId: this.deviceId!,
          idempotentGraceRetry: true
        }
      }

      const cleanup = this.revoke('refresh_token_reuse_detected')
      return {
        ok: false,
        code: 'refresh_token_reused',
        message: 'Refresh token reuse detected outside grace window or with mismatched device key; device revoked immediately.',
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

    if (presentedFingerprint !== this.publicKeyFingerprint) {
      return {
        ok: false,
        code: 'device_credential_mismatch',
        message: 'Device publicKeyFingerprint proof mismatch during token rotation.'
      }
    }

    const ttl = params.expiresAtMs - params.issuedAtMs
    if (
      !params.nextSessionTokenId.trim() ||
      !params.nextAccessToken.trim() ||
      !params.nextRefreshTokenId.trim() ||
      params.nextRefreshTokenId === this.activeRefreshTokenId ||
      !Number.isFinite(ttl) ||
      ttl <= 0 ||
      ttl > this.maxAccessTokenTtlMs
    ) {
      return {
        ok: false,
        code: 'credential_ttl_exceeded',
        message: `Rotated token must be short-lived (max ${this.maxAccessTokenTtlMs}ms) and use a fresh refreshTokenId.`
      }
    }

    const previousRefresh = this.activeRefreshTokenId
    this.retiredRefreshTokenIds.add(previousRefresh)
    this.sessionTokenId = params.nextSessionTokenId.trim()
    this.accessToken = params.nextAccessToken
    this.activeRefreshTokenId = params.nextRefreshTokenId
    this.expiresAtMs = params.expiresAtMs
    this.status = 'active'
    this.recentGraceRotation = {
      retiredRefreshTokenId: previousRefresh,
      replacementSessionTokenId: this.sessionTokenId,
      replacementAccessToken: this.accessToken,
      replacementRefreshTokenId: this.activeRefreshTokenId,
      replacementExpiresAtMs: this.expiresAtMs,
      graceExpiresAtMs: nowMs + this.refreshGraceWindowMs,
      boundPublicKeyFingerprint: this.publicKeyFingerprint!
    }

    return {
      ok: true,
      sessionTokenId: this.sessionTokenId,
      refreshTokenId: this.activeRefreshTokenId,
      sessionExpiresAtMs: this.expiresAtMs,
      principalId: this.principalId!,
      accountId: this.accountId!,
      deviceId: this.deviceId!
    }
  }

  /**
   * Permanently revokes the current device session, wipes in-memory token material,
   * and returns the mandatory local cleanup directive for native clients.
   */
  revoke(reason: LocalCleanupDirective['reason'] = 'server_revoked'): LocalCleanupDirective {
    this.status = 'revoked'
    this.sessionTokenId = null
    this.accessToken = null
    this.activeRefreshTokenId = null
    this.publicKeyFingerprint = null
    this.recentGraceRotation = null
    this.inFlightRefreshPromise = null
    this.expiresAtMs = 0
    this.actionScopes.clear()
    this.resourceScopes = null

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

  /**
   * Authorizes an outbound mobile request with full 2D joint validation:
   * TLS 1.3 endpoint check + device/account/key binding + short-lived expiry +
   * Dimension 1 (`requiredScopes` action scopes) × Dimension 2 (`resourceTarget` against `HubSessionScopes`).
   */
  authorizeRequest(params: {
    readonly endpointUrl: string
    readonly tlsOptions?: HubEndpointTlsOptions
    readonly presentedAccessToken?: string
    readonly expectedPrincipalId?: string
    readonly expectedAccountId?: string
    readonly expectedDeviceId?: string
    readonly expectedPublicKeyFingerprint?: string
    readonly requiredScopes?: readonly MobileCapabilityScope[]
    readonly resourceTarget?: MobileResourceTarget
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
        code: 'device_not_registered',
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
        code: 'credential_expired',
        message: 'Short-lived session credential has expired; rotate token before retrying.'
      }
    }

    if (params.presentedAccessToken !== undefined && params.presentedAccessToken !== this.accessToken) {
      return {
        ok: false,
        code: 'credential_missing_or_invalid',
        message: 'Presented access token is invalid for this device session.'
      }
    }

    if (params.expectedAccountId !== undefined && params.expectedAccountId !== this.accountId) {
      return {
        ok: false,
        code: 'cross_tenant_or_account_denied',
        message: 'Cross-account access denied: credential accountId does not match target account.'
      }
    }

    if (
      (params.expectedPrincipalId !== undefined && params.expectedPrincipalId !== this.principalId) ||
      (params.expectedDeviceId !== undefined && params.expectedDeviceId !== this.deviceId) ||
      (params.expectedPublicKeyFingerprint !== undefined &&
        params.expectedPublicKeyFingerprint !== this.publicKeyFingerprint)
    ) {
      return {
        ok: false,
        code: 'device_credential_mismatch',
        message: 'Credential binding mismatch against (principalId, deviceId, publicKeyFingerprint).'
      }
    }

    // Dimension 1: Action scope check.
    for (const scope of params.requiredScopes ?? []) {
      if (!this.actionScopes.has(scope)) {
        return {
          ok: false,
          code: 'insufficient_scope',
          message: `Device session lacks required action scope "${scope}".`
        }
      }
    }

    // Dimension 2: Resource ACL check (joint with action scopes; no single-sided bypass).
    if (params.resourceTarget) {
      const acl = evaluateResourceAcl(params.resourceTarget, this.resourceScopes ?? undefined)
      if (!acl.ok) {
        return { ok: false, code: acl.code, message: acl.message }
      }
    }

    return {
      ok: true,
      sessionTokenId: this.sessionTokenId!,
      principalId: this.principalId!,
      accountId: this.accountId!,
      deviceId: this.deviceId!
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 3. Per-Device Sliding-Bitmap Replay Guard (±60s + Nonce + Idempotency)     */
/* -------------------------------------------------------------------------- */

export interface ReplayCheckRequest {
  /** Device bucket key so multiple devices never contend on sequence numbers. */
  readonly deviceId: string
  readonly idempotencyKey: string
  readonly nonce: string
  readonly timestampMs: number
  /** Per-device positive integer sequence number checked via sliding bitmap window. */
  readonly clientSeq: number
  readonly payloadFingerprint: string
  readonly nowMs?: number
}

export type ReplayErrorCode =
  | Extract<
      HubSyncSecurityDenyCode,
      | 'replay_timestamp_skew'
      | 'replay_nonce_reused'
      | 'replay_seq_duplicate'
      | 'replay_seq_out_of_window'
    >
  | 'invalid_replay_headers'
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

interface DeviceSeqWindowState {
  highestSeq: number
  /** Bit i (0 <= i < seqWindowSize) indicates whether `highestSeq - i` has been accepted. */
  bitmap: bigint
}

/** Matches RHEA-615 SSOT 60-second anti-replay window and 64-wide sliding sequence bitmap. */
export const DEFAULT_REPLAY_WINDOW_MS = DEFAULT_MAX_CLOCK_SKEW_MS
export const DEFAULT_IDEMPOTENCY_TTL_MS = 10 * 60 * 1_000
export const DEFAULT_SEQ_WINDOW_SIZE = DEFAULT_REPLAY_WINDOW_SIZE

const SAFE_TOKEN_RE = /^[A-Za-z0-9._:-]{8,128}$/
const SAFE_DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

export class ReplayWindowGuard<TResult = unknown> {
  private readonly seenNoncesByDevice = new Map<string, Map<string, number>>()
  private readonly seqWindowByDevice = new Map<string, DeviceSeqWindowState>()
  private readonly idempotencyRecords = new Map<string, IdempotencyRecord<TResult>>()
  private readonly replayWindowMs: number
  private readonly idempotencyTtlMs: number
  private readonly seqWindowSize: number
  private readonly seqWindowMask: bigint

  constructor(options?: {
    readonly replayWindowMs?: number
    readonly idempotencyTtlMs?: number
    readonly seqWindowSize?: number
  }) {
    this.replayWindowMs = options?.replayWindowMs ?? DEFAULT_REPLAY_WINDOW_MS
    this.idempotencyTtlMs = options?.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS
    this.seqWindowSize = Math.max(1, Math.min(256, Math.floor(options?.seqWindowSize ?? DEFAULT_SEQ_WINDOW_SIZE)))
    this.seqWindowMask = (1n << BigInt(this.seqWindowSize)) - 1n
  }

  private prune(nowMs: number): void {
    for (const [deviceId, nonceMap] of this.seenNoncesByDevice) {
      for (const [nonce, expiresAt] of nonceMap) {
        if (expiresAt <= nowMs) nonceMap.delete(nonce)
      }
      if (nonceMap.size === 0) this.seenNoncesByDevice.delete(deviceId)
    }
    for (const [key, record] of this.idempotencyRecords) {
      if (record.expiresAtMs <= nowMs) this.idempotencyRecords.delete(key)
    }
  }

  private checkSeqWindow(
    deviceId: string,
    clientSeq: number
  ): { ok: true; commit: () => void } | { ok: false; code: 'replay_seq_duplicate' | 'replay_seq_out_of_window' } {
    const state = this.seqWindowByDevice.get(deviceId)
    if (!state) {
      return {
        ok: true,
        commit: () => {
          this.seqWindowByDevice.set(deviceId, { highestSeq: clientSeq, bitmap: 1n })
        }
      }
    }

    if (clientSeq > state.highestSeq) {
      const shift = clientSeq - state.highestSeq
      return {
        ok: true,
        commit: () => {
          if (shift >= this.seqWindowSize) {
            state.bitmap = 1n
          } else {
            state.bitmap = ((state.bitmap << BigInt(shift)) | 1n) & this.seqWindowMask
          }
          state.highestSeq = clientSeq
        }
      }
    }

    const offset = state.highestSeq - clientSeq
    if (offset >= this.seqWindowSize) {
      return { ok: false, code: 'replay_seq_out_of_window' }
    }

    const bit = 1n << BigInt(offset)
    if ((state.bitmap & bit) !== 0n) {
      return { ok: false, code: 'replay_seq_duplicate' }
    }

    return {
      ok: true,
      commit: () => {
        state.bitmap |= bit
      }
    }
  }

  verifyAndRecord(req: ReplayCheckRequest): ReplayCheckResult<TResult> {
    const nowMs = req.nowMs ?? Date.now()
    this.prune(nowMs)

    if (
      !SAFE_DEVICE_ID_RE.test(req.deviceId) ||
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
        message:
          'Request must include valid deviceId, idempotencyKey, nonce (8-128 safe chars), positive integer clientSeq, timestampMs, and payloadFingerprint.'
      }
    }

    if (Math.abs(nowMs - req.timestampMs) > this.replayWindowMs) {
      return {
        ok: false,
        code: 'replay_timestamp_skew',
        message: `Request timestamp is outside the allowed ±${this.replayWindowMs}ms replay window.`
      }
    }

    let deviceNonces = this.seenNoncesByDevice.get(req.deviceId)
    if (deviceNonces?.has(req.nonce)) {
      return {
        ok: false,
        code: 'replay_nonce_reused',
        message: 'Replay detected: duplicate request nonce for this device.'
      }
    }

    const seqCheck = this.checkSeqWindow(req.deviceId, req.clientSeq)
    if (!seqCheck.ok) {
      return {
        ok: false,
        code: seqCheck.code,
        message:
          seqCheck.code === 'replay_seq_out_of_window'
            ? `Sequence number ${req.clientSeq} for device "${req.deviceId}" fell behind the ${this.seqWindowSize}-frame sliding window.`
            : `Sequence number ${req.clientSeq} for device "${req.deviceId}" was already seen.`
      }
    }

    const idempotencyBucketKey = `${req.deviceId}\u001F${req.idempotencyKey}`
    const existing = this.idempotencyRecords.get(idempotencyBucketKey)
    if (existing) {
      if (existing.payloadFingerprint !== req.payloadFingerprint) {
        return {
          ok: false,
          code: 'idempotency_conflict',
          message: 'Idempotency key was already used for a different payload.'
        }
      }
      if (!deviceNonces) {
        deviceNonces = new Map()
        this.seenNoncesByDevice.set(req.deviceId, deviceNonces)
      }
      deviceNonces.set(req.nonce, nowMs + this.replayWindowMs)
      seqCheck.commit()
      return {
        ok: true,
        deduplicated: true,
        cachedResult: existing.cachedResult
      }
    }

    if (!deviceNonces) {
      deviceNonces = new Map()
      this.seenNoncesByDevice.set(req.deviceId, deviceNonces)
    }
    deviceNonces.set(req.nonce, nowMs + this.replayWindowMs)
    seqCheck.commit()
    this.idempotencyRecords.set(idempotencyBucketKey, {
      payloadFingerprint: req.payloadFingerprint,
      expiresAtMs: nowMs + this.idempotencyTtlMs
    })

    return { ok: true, deduplicated: false }
  }

  recordOutcome(deviceId: string, idempotencyKey: string, result: TResult): void {
    const entry = this.idempotencyRecords.get(`${deviceId}\u001F${idempotencyKey}`)
    if (entry) {
      entry.cachedResult = result
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 4. Offline Queue & Dual-Locality Routing (Re-entrancy & Revoke Safe)       */
/* -------------------------------------------------------------------------- */

export type OutboundTargetLocality = 'cloud_bot' | 'desktop_local_node'

export type OutboxEntryState =
  | 'ready_to_send'
  | 'in_flight'
  | 'queued_offline'
  | 'queued_waiting_desktop'
  | 'delivered'
  | 'failed_permanent'

export interface MobileOutboundIntent {
  readonly idempotencyKey: string
  /** Unified conversation identifier (DM or Room, aligned with RHEA-615). */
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
  | { readonly status: 'rejected'; readonly errorCode: 'device_not_registered' | 'device_revoked' | 'idempotency_conflict'; readonly message: string }

export type OutboxTransportDispatchResult =
  | { readonly ok: true; readonly serverMessageId: string }
  | { readonly ok: false; readonly retryable: boolean; readonly errorCode: string; readonly message: string }

export interface OutboxFlushSummary {
  readonly deliveredKeys: string[]
  readonly skippedDesktopOfflineKeys: string[]
  readonly failedRetryableKeys: string[]
  readonly failedPermanentKeys: string[]
  /** True when the server reported `device_revoked` / `credential_revoked`, aborting the loop and purging local queue. */
  readonly abortedByRevocation: boolean
  /** True when this flush call was coalesced into an already-running flush mutex. */
  readonly coalesced?: boolean
}

export class MobileOfflineOutbox {
  private readonly records = new Map<string, QueuedOutboxRecord>()
  private activeFlushPromise: Promise<OutboxFlushSummary> | null = null

  listPending(): readonly QueuedOutboxRecord[] {
    return [...this.records.values()].filter(
      (r) =>
        r.state === 'ready_to_send' ||
        r.state === 'in_flight' ||
        r.state === 'queued_offline' ||
        r.state === 'queued_waiting_desktop'
    )
  }

  getRecord(idempotencyKey: string): QueuedOutboxRecord | undefined {
    return this.records.get(idempotencyKey)
  }

  purgeAll(): void {
    this.records.clear()
  }

  submit(intent: MobileOutboundIntent, env: MobileRoutingEnvironment): OutboxSubmitResult {
    if (env.sessionStatus === 'unregistered') {
      return {
        status: 'rejected',
        errorCode: 'device_not_registered',
        message: 'Cannot send or queue messages while device is unregistered.'
      }
    }
    if (env.sessionStatus === 'revoked') {
      this.purgeAll()
      return {
        status: 'rejected',
        errorCode: 'device_revoked',
        message: 'Device is revoked; local queue purged and outbound messages rejected.'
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
      if (
        existing.state === 'ready_to_send' ||
        existing.state === 'in_flight' ||
        existing.state === 'queued_offline' ||
        existing.state === 'queued_waiting_desktop'
      ) {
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
        state: 'ready_to_send',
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
      state: 'ready_to_send',
      attemptCount: 0
    })
    return {
      status: 'ready_to_send',
      idempotencyKey: intent.idempotencyKey,
      route: 'hub_to_desktop_node'
    }
  }

  /**
   * Flushes eligible outbound messages in FIFO order with a re-entrancy mutex:
   * - Concurrent `flush()` calls coalesce onto the active flush instead of double-sending.
   * - Each record transitions to `'in_flight'` before awaiting transport dispatch.
   * - On `device_revoked` / `credential_revoked`, immediately breaks the loop and calls `purgeAll()`.
   */
  flush(
    env: MobileRoutingEnvironment,
    dispatch: (intent: MobileOutboundIntent) => Promise<OutboxTransportDispatchResult>
  ): Promise<OutboxFlushSummary> {
    if (this.activeFlushPromise) {
      return this.activeFlushPromise.then((res) => ({ ...res, coalesced: true }))
    }

    const run = this.executeFlush(env, dispatch)
    this.activeFlushPromise = run
    return run.finally(() => {
      if (this.activeFlushPromise === run) {
        this.activeFlushPromise = null
      }
    })
  }

  private async executeFlush(
    env: MobileRoutingEnvironment,
    dispatch: (intent: MobileOutboundIntent) => Promise<OutboxTransportDispatchResult>
  ): Promise<OutboxFlushSummary> {
    const summary: OutboxFlushSummary = {
      deliveredKeys: [],
      skippedDesktopOfflineKeys: [],
      failedRetryableKeys: [],
      failedPermanentKeys: [],
      abortedByRevocation: false
    }

    if (env.sessionStatus === 'revoked') {
      this.purgeAll()
      return { ...summary, abortedByRevocation: true }
    }

    if (!env.hubOnline || env.sessionStatus !== 'active') {
      return summary
    }

    const snapshotRecords = [...this.records.values()]
    for (const record of snapshotRecords) {
      // Skip items already dispatched or actively in_flight.
      if (
        record.state !== 'ready_to_send' &&
        record.state !== 'queued_offline' &&
        record.state !== 'queued_waiting_desktop'
      ) {
        continue
      }

      if (record.intent.targetLocality === 'desktop_local_node' && !env.desktopNodeOnline) {
        record.state = 'queued_waiting_desktop'
        record.lastError = 'Desktop execution node is offline.'
        summary.skippedDesktopOfflineKeys.push(record.intent.idempotencyKey)
        continue
      }

      record.state = 'in_flight'
      record.attemptCount += 1

      let outcome: OutboxTransportDispatchResult
      try {
        outcome = await dispatch(record.intent)
      } catch (err) {
        outcome = {
          ok: false,
          retryable: true,
          errorCode: 'transport_exception',
          message: err instanceof Error ? err.message : String(err)
        }
      }

      // Guard if `purgeAll()` ran concurrently while dispatch was awaiting.
      if (!this.records.has(record.intent.idempotencyKey)) {
        continue
      }

      if (outcome.ok) {
        record.state = 'delivered'
        record.serverMessageId = outcome.serverMessageId
        record.lastError = undefined
        summary.deliveredKeys.push(record.intent.idempotencyKey)
      } else if (outcome.errorCode === 'device_revoked' || outcome.errorCode === 'credential_revoked') {
        this.purgeAll()
        return {
          ...summary,
          failedPermanentKeys: [...summary.failedPermanentKeys, record.intent.idempotencyKey],
          abortedByRevocation: true
        }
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
