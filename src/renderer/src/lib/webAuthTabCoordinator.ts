/**
 * Cross-Tab Scoped Auth Refresh & Revocation/Logout Coordinator (RHEA-706 / Phase 0A).
 *
 * Responsibilities:
 *   1. Serialize same-origin multi-tab token refreshes strictly per `(hubId, accountId)`
 *      via `navigator.locks` (with safe in-memory mutex fallback when Web Locks are
 *      unavailable), preventing concurrent 401s from triggering Rust Hub Refresh
 *      Token Reuse Detection device revocation.
 *   2. Synchronize non-sensitive auth coordination events over `BroadcastChannel('botark.auth.v1')`
 *      strictly partitioned by `(hubId, accountId)`:
 *        - `auth.refreshed`: short-lived in-memory `accessToken` + `accessExpiresAtMs` + `scopeKey`
 *        - `auth.revoked` / `auth.logout`: immediate memory wipe + exact-scope local cache purge
 *   3. Hard fail-closed security guard (compile-time & runtime): NEVER allow long-lived
 *      or high-sensitivity credentials (`refreshToken`, `signingKeyBase64Url`, `masterKey`,
 *      `password`, `apiKey`, `cookie`, etc.) in cross-tab broadcast payloads.
 *   4. Unified exact-scope local cleanup helper for logout, revocation, and profile removal
 *      across `botark.hub.composerDrafts.v1`, `botark.hub.readingPositions.v1`,
 *      `botark.hub.convPrefs.v1`, and `botark.hub.botAppearance.v1`.
 */

import { clearHubBotAppearanceForScope } from './hubBotAppearance'
import { clearHubConversationPrefsForScope } from './hubConversationPrefs'

export const WEB_AUTH_BROADCAST_CHANNEL_NAME = 'botark.auth.v1' as const
export const WEB_AUTH_REFRESH_LOCK_PREFIX = 'botark.auth.refresh.v1:' as const
export const WEB_AUTH_STORAGE_SIGNAL_KEY = 'botark.auth.signal.v1' as const
export const WEB_AUTH_PENDING_REFRESH_PREFIX = 'botark.auth.pendingRefreshAttempt.v1:' as const
export const PENDING_REFRESH_ATTEMPT_TTL_MS = 15_000
export const REFRESH_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{22,128}$/
export const WEB_AUTH_PROTOCOL_VERSION = 1 as const
export const DEFAULT_ACCESS_REFRESH_LEAD_MS = 60_000
const WEB_LOCKS_PEER_BROADCAST_WAIT_THRESHOLD_MS = 5
const WEB_LOCKS_PEER_BROADCAST_SETTLE_MAX_MS = 50

export const WEB_AUTH_SCOPED_STORAGE_KEYS = {
  composerDrafts: 'botark.hub.composerDrafts.v1',
  readingPositions: 'botark.hub.readingPositions.v1',
  convPrefs: 'botark.hub.convPrefs.v1',
  botAppearance: 'botark.hub.botAppearance.v1'
} as const

export interface WebAuthScope {
  readonly hubId: string
  readonly accountId: string
}

export interface WebAuthAccessState {
  readonly accessToken: string
  readonly accessExpiresAtMs: number
}

/**
 * Type-level guard preventing long-lived or high-sensitivity credentials from
 * ever appearing in cross-tab broadcast payloads.
 */
export interface ForbiddenBroadcastCredentialFields {
  readonly refreshToken?: never
  readonly refresh_token?: never
  readonly signingKey?: never
  readonly signingKeyBase64Url?: never
  readonly signing_key?: never
  readonly signing_key_base64_url?: never
  readonly masterKey?: never
  readonly master_key?: never
  readonly privateKey?: never
  readonly private_key?: never
  readonly password?: never
  readonly passwd?: never
  readonly apiKey?: never
  readonly api_key?: never
  readonly cookie?: never
  readonly cookies?: never
  readonly setCookie?: never
  readonly set_cookie?: never
  readonly authorization?: never
  readonly secret?: never
  readonly clientSecret?: never
  readonly client_secret?: never
  readonly idempotencyKey?: never
  readonly idempotency_key?: never
  readonly refreshAttemptId?: never
  readonly refresh_attempt_id?: never
  readonly attemptId?: never
  readonly attempt_id?: never
  readonly csrfToken?: never
  readonly csrf_token?: never
  readonly csrfBindingId?: never
  readonly csrf_binding_id?: never
  readonly xHubCsrfToken?: never
}

interface WebAuthBroadcastBase extends ForbiddenBroadcastCredentialFields {
  readonly version: typeof WEB_AUTH_PROTOCOL_VERSION
  readonly senderTabId: string
  readonly hubId: string
  readonly accountId: string
  readonly scopeKey: string
  readonly sentAtMs: number
}

export interface WebAuthRefreshedEvent extends WebAuthBroadcastBase {
  readonly type: 'auth.refreshed'
  readonly accessToken: string
  readonly accessExpiresAtMs: number
}

export interface WebAuthRevokedEvent extends WebAuthBroadcastBase {
  readonly type: 'auth.revoked'
  readonly reason: string
}

export interface WebAuthLogoutEvent extends WebAuthBroadcastBase {
  readonly type: 'auth.logout'
  readonly reason?: string
}

export interface WebAuthReauthRequiredEvent extends WebAuthBroadcastBase {
  readonly type: 'auth.reauth_required'
  readonly reason: string
}

export type WebAuthBroadcastEvent =
  | WebAuthRefreshedEvent
  | WebAuthRevokedEvent
  | WebAuthLogoutEvent
  | WebAuthReauthRequiredEvent

export type WebAuthZeroCredentialSignalEvent =
  | WebAuthRevokedEvent
  | WebAuthLogoutEvent
  | WebAuthReauthRequiredEvent

export interface WebAuthRefreshedInput extends WebAuthScope, ForbiddenBroadcastCredentialFields {
  readonly accessToken: string
  readonly accessExpiresAtMs: number
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface BroadcastMessageEventLike {
  readonly data: unknown
}

export interface BroadcastChannelLike {
  postMessage(message: unknown): void
  close(): void
  addEventListener(type: 'message', listener: (event: BroadcastMessageEventLike) => void): void
  removeEventListener(type: 'message', listener: (event: BroadcastMessageEventLike) => void): void
}

export interface WebLockManagerLike {
  request<T>(
    name: string,
    options: { mode?: 'exclusive' | 'shared' },
    callback: () => Promise<T> | T
  ): Promise<T>
}

export interface ScopedLocalPurgeOptions {
  readonly storage?: StorageLike | null
  /**
   * When using the browser's default `window.localStorage`, also invoke
   * `clearHubConversationPrefsForScope` and `clearHubBotAppearanceForScope`
   * so module-level in-memory caches stay synchronized. Defaults to `true`
   * when no custom `storage` override is supplied.
   */
  readonly syncModuleCaches?: boolean
  /**
   * Optional hook for Phase 0B callers to also clear in-memory draft / reading
   * position maps for the exact purged scopeKey.
   */
  readonly onScopePurged?: (scopeKey: string) => void
}

export interface ScopedLocalPurgeResult {
  readonly hubId: string
  readonly accountId?: string
  readonly scopeKey?: string
  readonly purgedScopeKeys: readonly string[]
  readonly removedComposerDraftKeys: readonly string[]
  readonly removedReadingPositionKeys: readonly string[]
  readonly removedConvPrefScopes: readonly string[]
  readonly removedBotAppearanceScopes: readonly string[]
  readonly totalRemovedEntries: number
}

export interface WebAuthRefreshExecutionResult<TLocal = undefined> extends WebAuthAccessState {
  /**
   * Optional tab-local payload (e.g., full session object) returned to the
   * calling tab ONLY. NEVER serialized or sent over BroadcastChannel.
   */
  readonly localResult?: TLocal
}

export interface RunSerializedRefreshOptions<TLocal = undefined> extends WebAuthScope {
  /**
   * The access token that failed (e.g., triggered a 401) or is expiring.
   * When another tab completes a refresh producing a different, still-fresh
   * token while this tab waited for the lock, upstream refresh is skipped.
   */
  readonly staleAccessToken?: string | null
  /**
   * Set `true` when triggered by an HTTP 401 / forced refresh. Even when
   * `true`, if a peer tab refreshed this exact scope while we waited and
   * produced a newer token distinct from `staleAccessToken`, we reuse it
   * instead of issuing a duplicate upstream refresh.
   */
  readonly forceRefresh?: boolean
  /**
   * Minimum remaining TTL (ms) required to consider a token fresh enough to
   * reuse without refreshing. Defaults to `60_000`.
   */
  readonly minRemainingTtlMs?: number
  /**
   * Optional reader for the caller's current in-memory access state for this
   * scope (e.g., Zustand store selector).
   */
  readonly getCurrentAccessState?: () => WebAuthAccessState | null | undefined
  /**
   * Executes the actual upstream Hub refresh call when this tab holds the
   * exclusive per-scope lock and no fresh peer token is available.
   */
  readonly performRefresh: () => Promise<WebAuthRefreshExecutionResult<TLocal>>
}

export interface RunSerializedRefreshResult<TLocal = undefined> extends WebAuthAccessState {
  readonly scopeKey: string
  readonly reusedFromPeer: boolean
  readonly lockMode: 'web-locks' | 'in-memory-fallback'
  readonly localResult?: TLocal
}

export interface StorageEventLike {
  readonly key: string | null
  readonly newValue: string | null
}

export interface WebAuthScopeHandlers {
  readonly onRefreshed?: (event: WebAuthRefreshedEvent) => void
  readonly onRevoked?: (event: WebAuthRevokedEvent) => void
  readonly onLogout?: (event: WebAuthLogoutEvent) => void
  readonly onReauthRequired?: (event: WebAuthReauthRequiredEvent) => void
}

export interface CreateWebAuthTabCoordinatorOptions extends WebAuthScopeHandlers {
  readonly tabId?: string
  readonly channelName?: string
  readonly createChannel?: (name: string) => BroadcastChannelLike | null
  readonly lockManager?: WebLockManagerLike | null
  readonly storage?: StorageLike | null
  /**
   * Optional override for subscribing to cross-tab `storage` events when
   * `BroadcastChannel` is unavailable (used by tests and fallback mode).
   */
  readonly addStorageListener?: (listener: (event: StorageEventLike) => void) => () => void
  /**
   * Enable zero-credential `localStorage` fallback signal channel when
   * `BroadcastChannel` is unavailable. Defaults to `true`.
   * NEVER writes `accessToken`, `refreshToken`, `csrfToken`, or `Idempotency-Key`.
   */
  readonly enableStorageFallback?: boolean
  readonly syncModuleCaches?: boolean
  readonly autoPurgeLocalDataOnRevokeOrLogout?: boolean
  readonly onScopePurged?: (scopeKey: string) => void
  readonly onRejectedMessage?: (reason: string, raw: unknown) => void
  readonly now?: () => number
}

export interface WebAuthCoordinatorCapabilities {
  readonly tabId: string
  readonly channelName: string
  readonly broadcastAvailable: boolean
  readonly storageFallbackActive: boolean
  readonly lockMode: 'web-locks' | 'in-memory-fallback'
}

export interface WebAuthTabCoordinator {
  readonly tabId: string
  getCapabilities(): WebAuthCoordinatorCapabilities
  getCachedAccessState(scope: WebAuthScope): WebAuthAccessState | null
  runSerializedRefresh<TLocal = undefined>(
    options: RunSerializedRefreshOptions<TLocal>
  ): Promise<RunSerializedRefreshResult<TLocal>>
  broadcastRefreshed(input: WebAuthRefreshedInput): WebAuthRefreshedEvent
  broadcastEvent(event: WebAuthBroadcastEvent): WebAuthBroadcastEvent
  notifyRevoked(scope: WebAuthScope, reason: string): {
    readonly event: WebAuthRevokedEvent
    readonly purgeResult: ScopedLocalPurgeResult | null
  }
  notifyLogout(scope: WebAuthScope, reason?: string): {
    readonly event: WebAuthLogoutEvent
    readonly purgeResult: ScopedLocalPurgeResult | null
  }
  notifyReauthRequired(scope: WebAuthScope, reason: string): {
    readonly event: WebAuthReauthRequiredEvent
  }
  notifyProfileRemoved(
    hubId: string,
    accountIds?: readonly string[],
    reason?: string
  ): {
    readonly events: readonly WebAuthLogoutEvent[]
    readonly purgeResult: ScopedLocalPurgeResult
  }
  subscribeScope(scope: WebAuthScope, handlers: WebAuthScopeHandlers): () => void
  clearScopeState(scope: WebAuthScope): void
  clearAllScopeStateForTests(): void
  dispose(): void
}

export class ForbiddenAuthBroadcastCredentialError extends Error {
  readonly code = 'FORBIDDEN_BROADCAST_CREDENTIAL' as const
  readonly forbiddenKey: string
  readonly forbiddenPath: string

  constructor(forbiddenKey: string, forbiddenPath: string) {
    super(
      `Refusing to broadcast forbidden credential field "${forbiddenKey}" at "${forbiddenPath}" over ${WEB_AUTH_BROADCAST_CHANNEL_NAME}`
    )
    this.name = 'ForbiddenAuthBroadcastCredentialError'
    this.forbiddenKey = forbiddenKey
    this.forbiddenPath = forbiddenPath
  }
}

export class InvalidAuthBroadcastPayloadError extends Error {
  readonly code = 'INVALID_BROADCAST_PAYLOAD' as const

  constructor(message: string) {
    super(message)
    this.name = 'InvalidAuthBroadcastPayloadError'
  }
}

export class WebAuthScopeRevokedError extends Error {
  readonly code = 'WEB_AUTH_SCOPE_REVOKED' as const
  readonly scopeKey: string
  readonly reason: string

  constructor(scopeKey: string, reason: string) {
    super(`Auth scope "${scopeKey}" was revoked by another tab (${reason})`)
    this.name = 'WebAuthScopeRevokedError'
    this.scopeKey = scopeKey
    this.reason = reason
  }
}

export class WebAuthScopeReauthRequiredError extends Error {
  readonly code = 'WEB_AUTH_SCOPE_REAUTH_REQUIRED' as const
  readonly scopeKey: string
  readonly reason: string

  constructor(scopeKey: string, reason: string) {
    super(`Auth scope "${scopeKey}" requires re-authentication (${reason})`)
    this.name = 'WebAuthScopeReauthRequiredError'
    this.scopeKey = scopeKey
    this.reason = reason
  }
}

const FORBIDDEN_CREDENTIAL_KEY_NORMALIZED = new Set<string>([
  'refreshtoken',
  'signingkey',
  'signingkeybase64url',
  'masterkey',
  'privatekey',
  'password',
  'passwd',
  'apikey',
  'cookie',
  'cookies',
  'setcookie',
  'authorization',
  'secret',
  'clientsecret',
  'sessioncookie',
  'authcookie',
  'idempotencykey',
  'refreshattemptid',
  'attemptid',
  'csrftoken',
  'csrfbindingid',
  'xhubcsrftoken'
])

const FORBIDDEN_CREDENTIAL_KEY_PATTERN =
  /(refresh.?token|signing.?key|master.?key|private.?key|password|passwd|api.?key|cookie|client.?secret|idempotency.?key|refresh.?attempt.?id|attempt.?id|csrf.?token|csrf.?binding)/i

const ALLOWED_REFRESHED_KEYS = new Set<string>([
  'version',
  'type',
  'senderTabId',
  'hubId',
  'accountId',
  'scopeKey',
  'accessToken',
  'accessExpiresAtMs',
  'sentAtMs'
])

const ALLOWED_REVOKED_KEYS = new Set<string>([
  'version',
  'type',
  'senderTabId',
  'hubId',
  'accountId',
  'scopeKey',
  'reason',
  'sentAtMs'
])

const ALLOWED_LOGOUT_KEYS = new Set<string>([
  'version',
  'type',
  'senderTabId',
  'hubId',
  'accountId',
  'scopeKey',
  'reason',
  'sentAtMs'
])

const ALLOWED_REAUTH_REQUIRED_KEYS = new Set<string>([
  'version',
  'type',
  'senderTabId',
  'hubId',
  'accountId',
  'scopeKey',
  'reason',
  'sentAtMs'
])

function normalizeScopeSegment(value: string, fieldName: 'hubId' | 'accountId'): string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${fieldName}: expected non-empty string`)
  }
  const trimmed = value.trim()
  if (!trimmed) {
    throw new Error(`Invalid ${fieldName}: must not be empty`)
  }
  if (trimmed.includes('::')) {
    throw new Error(`Invalid ${fieldName}: must not contain scope delimiter "::"`)
  }
  return trimmed
}

/**
 * Builds the canonical `(hubId, accountId)` scope key (`hubId::accountId`)
 * matching `makeHubScopeKey` in `hubConnectionStore.ts`.
 */
export function makeWebAuthScopeKey(hubId: string, accountId: string): string {
  return `${normalizeScopeSegment(hubId, 'hubId')}::${normalizeScopeSegment(accountId, 'accountId')}`
}

/**
 * Builds a collision-free Web Locks resource name strictly scoped to `(hubId, accountId)`.
 */
export function makeWebAuthRefreshLockName(scope: WebAuthScope): string {
  const hubId = normalizeScopeSegment(scope.hubId, 'hubId')
  const accountId = normalizeScopeSegment(scope.accountId, 'accountId')
  return `${WEB_AUTH_REFRESH_LOCK_PREFIX}${encodeURIComponent(hubId)}::${encodeURIComponent(accountId)}`
}

function isForbiddenCredentialKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[_-]/g, '')
  if (FORBIDDEN_CREDENTIAL_KEY_NORMALIZED.has(normalized)) return true
  return FORBIDDEN_CREDENTIAL_KEY_PATTERN.test(key)
}

/**
 * Deeply inspects an object/array graph and throws `ForbiddenAuthBroadcastCredentialError`
 * immediately if ANY long-lived or high-sensitivity credential key is present.
 *
 * Fail-closed: rejects keys even if nested or carrying an empty/null value.
 */
export function assertNoForbiddenBroadcastCredentials(
  value: unknown,
  path = 'payload',
  seen: WeakSet<object> = new WeakSet<object>()
): void {
  if (value === null || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenBroadcastCredentials(value[i], `${path}[${i}]`, seen)
    }
    return
  }

  for (const key of Object.keys(value as Record<string, unknown>)) {
    const child = (value as Record<string, unknown>)[key]
    const childPath = `${path}.${key}`
    if (isForbiddenCredentialKey(key)) {
      throw new ForbiddenAuthBroadcastCredentialError(key, childPath)
    }
    assertNoForbiddenBroadcastCredentials(child, childPath, seen)
  }
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new InvalidAuthBroadcastPayloadError(`Field "${field}" must be a non-empty string`)
  }
  return value
}

function assertFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new InvalidAuthBroadcastPayloadError(`Field "${field}" must be a finite number`)
  }
  return value
}

function assertAllowedKeysOnly(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  eventType: string
): void {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key) && obj[key] !== undefined) {
      throw new InvalidAuthBroadcastPayloadError(
        `Unexpected field "${key}" in "${eventType}" broadcast payload`
      )
    }
  }
}

/**
 * Fail-closed runtime validator for both outbound and inbound cross-tab auth
 * broadcast messages. Rejects forbidden credential fields first, then enforces
 * strict per-event allowlists and exact `(hubId, accountId) <-> scopeKey` binding.
 */
export function assertSafeAuthBroadcastPayload(payload: unknown): WebAuthBroadcastEvent {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new InvalidAuthBroadcastPayloadError('Broadcast payload must be a plain object')
  }

  // Layer 1: Hard security guard against credential leakage (deep inspection).
  assertNoForbiddenBroadcastCredentials(payload)

  const record = payload as Record<string, unknown>
  if (record.version !== WEB_AUTH_PROTOCOL_VERSION) {
    throw new InvalidAuthBroadcastPayloadError(
      `Unsupported auth broadcast protocol version: ${String(record.version)}`
    )
  }

  const senderTabId = assertNonEmptyString(record.senderTabId, 'senderTabId')
  const hubId = assertNonEmptyString(record.hubId, 'hubId')
  const accountId = assertNonEmptyString(record.accountId, 'accountId')
  const scopeKey = assertNonEmptyString(record.scopeKey, 'scopeKey')
  const expectedScopeKey = makeWebAuthScopeKey(hubId, accountId)
  if (scopeKey !== expectedScopeKey) {
    throw new InvalidAuthBroadcastPayloadError(
      `Mismatched scopeKey "${scopeKey}" for (${hubId}, ${accountId})`
    )
  }
  const sentAtMs = assertFiniteNumber(record.sentAtMs, 'sentAtMs')

  const type = record.type
  if (type === 'auth.refreshed') {
    assertAllowedKeysOnly(record, ALLOWED_REFRESHED_KEYS, type)
    const accessToken = assertNonEmptyString(record.accessToken, 'accessToken')
    if (/^hubref_/i.test(accessToken.trim()) || /^rt1\./i.test(accessToken.trim())) {
      throw new ForbiddenAuthBroadcastCredentialError('refreshToken', 'payload.accessToken')
    }
    const accessExpiresAtMs = assertFiniteNumber(record.accessExpiresAtMs, 'accessExpiresAtMs')
    return {
      version: WEB_AUTH_PROTOCOL_VERSION,
      type: 'auth.refreshed',
      senderTabId,
      hubId: hubId.trim(),
      accountId: accountId.trim(),
      scopeKey,
      accessToken,
      accessExpiresAtMs,
      sentAtMs
    }
  }

  if (type === 'auth.revoked') {
    assertAllowedKeysOnly(record, ALLOWED_REVOKED_KEYS, type)
    const reason = assertNonEmptyString(record.reason, 'reason')
    return {
      version: WEB_AUTH_PROTOCOL_VERSION,
      type: 'auth.revoked',
      senderTabId,
      hubId: hubId.trim(),
      accountId: accountId.trim(),
      scopeKey,
      reason,
      sentAtMs
    }
  }

  if (type === 'auth.logout') {
    assertAllowedKeysOnly(record, ALLOWED_LOGOUT_KEYS, type)
    let reason: string | undefined
    if (record.reason !== undefined) {
      reason = assertNonEmptyString(record.reason, 'reason')
    }
    return {
      version: WEB_AUTH_PROTOCOL_VERSION,
      type: 'auth.logout',
      senderTabId,
      hubId: hubId.trim(),
      accountId: accountId.trim(),
      scopeKey,
      ...(reason !== undefined ? { reason } : {}),
      sentAtMs
    }
  }

  if (type === 'auth.reauth_required') {
    assertAllowedKeysOnly(record, ALLOWED_REAUTH_REQUIRED_KEYS, type)
    const reason = assertNonEmptyString(record.reason, 'reason')
    return {
      version: WEB_AUTH_PROTOCOL_VERSION,
      type: 'auth.reauth_required',
      senderTabId,
      hubId: hubId.trim(),
      accountId: accountId.trim(),
      scopeKey,
      reason,
      sentAtMs
    }
  }

  throw new InvalidAuthBroadcastPayloadError(`Unsupported auth broadcast event type: ${String(type)}`)
}

const STORAGE_SIGNAL_FORBIDDEN_VALUE_PATTERN =
  /(hubacc_|hubref_|csrf1\.|rt1\.|accessToken|refreshToken|csrfToken|idempotencyKey|signingKey)/i

/**
 * Fail-closed validator for the `localStorage` fallback signal channel (RHEA-708 v2 §3.3, NV-ISO-05).
 * ONLY zero-credential control signals (`auth.revoked`, `auth.logout`, `auth.reauth_required`)
 * are permitted; short-lived `accessToken` (`auth.refreshed`) and all long-lived credentials
 * are strictly rejected.
 */
export function assertZeroCredentialStorageSignalPayload(
  payload: unknown
): WebAuthZeroCredentialSignalEvent {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const rec = payload as Record<string, unknown>
    if ('accessToken' in rec || 'access_token' in rec) {
      throw new ForbiddenAuthBroadcastCredentialError('accessToken', 'storageSignal.accessToken')
    }
  }
  const validated = assertSafeAuthBroadcastPayload(payload)
  if (validated.type === 'auth.refreshed') {
    throw new ForbiddenAuthBroadcastCredentialError('accessToken', 'storageSignal.auth.refreshed')
  }
  const serialized = JSON.stringify(validated)
  if (STORAGE_SIGNAL_FORBIDDEN_VALUE_PATTERN.test(serialized)) {
    throw new ForbiddenAuthBroadcastCredentialError('credentialValue', 'storageSignal')
  }
  return validated
}

// ---------------------------------------------------------------------------
// CSPRNG Refresh Idempotency-Key & Tab-Local sessionStorage Slot (RHEA-708 / RHEA-710)
// ---------------------------------------------------------------------------

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!)
  }
  const base64 =
    typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(bytes).toString('base64')
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

/**
 * Generates a cryptographically strong >=128-bit CSPRNG `Idempotency-Key`
 * via `crypto.getRandomValues(new Uint8Array(16))` encoded as unpadded base64url
 * (22 chars, matching `^[A-Za-z0-9_-]{22,128}$`).
 *
 * Fail-closed: NEVER falls back to `Math.random`, timestamps, or counters.
 */
export function generateCsprngRefreshIdempotencyKey(): string {
  const cryptoObj = globalThis.crypto
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
    throw new Error(
      'Cryptographically secure RNG (crypto.getRandomValues) is required to generate refresh Idempotency-Key'
    )
  }
  const bytes = new Uint8Array(16)
  cryptoObj.getRandomValues(bytes)
  const encoded = bytesToBase64Url(bytes)
  if (!REFRESH_IDEMPOTENCY_KEY_PATTERN.test(encoded)) {
    throw new Error('Generated refresh Idempotency-Key failed format validation')
  }
  return encoded
}

export interface PendingRefreshAttemptRecord {
  readonly attemptId: string
  readonly mode: 'cookie' | 'upgrade'
  readonly deviceId: string
  readonly createdAtMs: number
  readonly reuseCount: number
}

const tabMemoryPendingRefreshSlots = new Map<string, PendingRefreshAttemptRecord>()

function resolveDefaultSessionStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null
  try {
    return window.sessionStorage ?? null
  } catch {
    return null
  }
}

export function makePendingRefreshSlotKey(scope: WebAuthScope): string {
  const scopeKey = makeWebAuthScopeKey(scope.hubId, scope.accountId)
  return `${WEB_AUTH_PENDING_REFRESH_PREFIX}${encodeURIComponent(scopeKey)}`
}

export function readPendingRefreshAttempt(
  scope: WebAuthScope,
  options?: { readonly sessionStorage?: StorageLike | null }
): PendingRefreshAttemptRecord | null {
  const slotKey = makePendingRefreshSlotKey(scope)
  const storage =
    options?.sessionStorage !== undefined
      ? options.sessionStorage
      : resolveDefaultSessionStorage()
  if (storage) {
    try {
      const raw = storage.getItem(slotKey)
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PendingRefreshAttemptRecord>
        if (
          typeof parsed.attemptId === 'string' &&
          REFRESH_IDEMPOTENCY_KEY_PATTERN.test(parsed.attemptId) &&
          (parsed.mode === 'cookie' || parsed.mode === 'upgrade') &&
          typeof parsed.deviceId === 'string' &&
          parsed.deviceId.trim() !== '' &&
          typeof parsed.createdAtMs === 'number' &&
          Number.isFinite(parsed.createdAtMs)
        ) {
          return {
            attemptId: parsed.attemptId,
            mode: parsed.mode,
            deviceId: parsed.deviceId,
            createdAtMs: parsed.createdAtMs,
            reuseCount:
              typeof parsed.reuseCount === 'number' && Number.isFinite(parsed.reuseCount)
                ? parsed.reuseCount
                : 0
          }
        }
      }
    } catch {
      /* ignore corrupted sessionStorage slot */
    }
  }
  return tabMemoryPendingRefreshSlots.get(slotKey) ?? null
}

function writePendingRefreshAttempt(
  slotKey: string,
  record: PendingRefreshAttemptRecord,
  storage: StorageLike | null
): void {
  tabMemoryPendingRefreshSlots.set(slotKey, record)
  if (storage) {
    try {
      storage.setItem(slotKey, JSON.stringify(record))
    } catch {
      /* ignore sessionStorage quota / restricted context */
    }
  }
}

/**
 * Acquires or reuses a tab-local `sessionStorage` CSPRNG `Idempotency-Key` for
 * `POST /api/hub/v1/auth/refresh` (Cookie refresh or `Json -> Cookie` upgrade).
 *
 * Reuses an existing unexpired (<=15s) key at most once after a lost-response
 * `NETWORK_ERROR`; otherwise mints a fresh CSPRNG key. NEVER persisted to
 * `localStorage` and NEVER broadcast across tabs.
 */
export function getOrCreatePendingRefreshAttempt(
  scope: WebAuthScope,
  params: {
    readonly mode: 'cookie' | 'upgrade'
    readonly deviceId: string
    readonly sessionStorage?: StorageLike | null
    readonly now?: () => number
  }
): { readonly attemptId: string; readonly isRetry: boolean } {
  const slotKey = makePendingRefreshSlotKey(scope)
  const nowMs = (params.now ?? Date.now)()
  const storage =
    params.sessionStorage !== undefined
      ? params.sessionStorage
      : resolveDefaultSessionStorage()
  const existing = readPendingRefreshAttempt(scope, { sessionStorage: storage })
  if (
    existing &&
    existing.mode === params.mode &&
    existing.deviceId === params.deviceId &&
    nowMs - existing.createdAtMs <= PENDING_REFRESH_ATTEMPT_TTL_MS &&
    existing.reuseCount < 1
  ) {
    const updated: PendingRefreshAttemptRecord = {
      ...existing,
      reuseCount: existing.reuseCount + 1
    }
    writePendingRefreshAttempt(slotKey, updated, storage)
    return { attemptId: existing.attemptId, isRetry: true }
  }

  const fresh: PendingRefreshAttemptRecord = {
    attemptId: generateCsprngRefreshIdempotencyKey(),
    mode: params.mode,
    deviceId: params.deviceId,
    createdAtMs: nowMs,
    reuseCount: 0
  }
  writePendingRefreshAttempt(slotKey, fresh, storage)
  return { attemptId: fresh.attemptId, isRetry: false }
}

/**
 * Immediately wipes the tab-local `sessionStorage` pending refresh attempt slot
 * upon HTTP 200 success or any terminal HTTP error (401/403/409/400/431).
 */
export function clearPendingRefreshAttempt(
  scope: WebAuthScope,
  options?: { readonly sessionStorage?: StorageLike | null }
): void {
  const slotKey = makePendingRefreshSlotKey(scope)
  tabMemoryPendingRefreshSlots.delete(slotKey)
  const storage =
    options?.sessionStorage !== undefined
      ? options.sessionStorage
      : resolveDefaultSessionStorage()
  if (storage) {
    try {
      storage.removeItem(slotKey)
    } catch {
      /* ignore */
    }
  }
}

export function clearAllPendingRefreshAttemptsForTests(): void {
  tabMemoryPendingRefreshSlots.clear()
}

function resolveDefaultStorage(): StorageLike | null {
  if (typeof window === 'undefined' || !window.localStorage) return null
  return window.localStorage
}

function isFlatScopedEntryForScope(entryKey: string, scopeKey: string): boolean {
  return entryKey === scopeKey || entryKey.startsWith(`${scopeKey}::`)
}

function isFlatScopedEntryForHub(entryKey: string, hubId: string): boolean {
  return entryKey === hubId || entryKey.startsWith(`${hubId}::`)
}

function extractScopeKeyFromFlatEntry(entryKey: string, hubId: string): string | null {
  if (!entryKey.startsWith(`${hubId}::`)) return null
  const rest = entryKey.slice(hubId.length + 2)
  const sep = rest.indexOf('::')
  const accountId = (sep === -1 ? rest : rest.slice(0, sep)).trim()
  if (!accountId) return null
  return `${hubId}::${accountId}`
}

function purgeJsonRecordStorageKey(
  storage: StorageLike | null,
  storageKey: string,
  shouldRemove: (key: string) => boolean
): string[] {
  if (!storage) return []
  let raw: string | null = null
  try {
    raw = storage.getItem(storageKey)
  } catch {
    return []
  }
  if (!raw) return []

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return []
  }

  const record = parsed as Record<string, unknown>
  const remaining: Record<string, unknown> = {}
  const removed: string[] = []

  for (const [k, v] of Object.entries(record)) {
    if (shouldRemove(k)) {
      removed.push(k)
    } else {
      remaining[k] = v
    }
  }

  if (removed.length === 0) return []

  try {
    if (Object.keys(remaining).length === 0) {
      storage.removeItem(storageKey)
    } else {
      storage.setItem(storageKey, JSON.stringify(remaining))
    }
  } catch {
    /* ignore storage quota / restricted storage errors */
  }
  return removed
}

/**
 * Purges local Web UI state for ONE exact `(hubId, accountId)` scope across:
 *   - `botark.hub.composerDrafts.v1`
 *   - `botark.hub.readingPositions.v1`
 *   - `botark.hub.convPrefs.v1`
 *   - `botark.hub.botAppearance.v1`
 *
 * Strictly boundary-checked (`scopeKey` or `scopeKey::...`) so sibling accounts
 * (e.g., `hub::acc` vs `hub::acc2`) and other Hubs are never affected.
 */
export function purgeScopedLocalWebState(
  scope: WebAuthScope,
  options?: ScopedLocalPurgeOptions
): ScopedLocalPurgeResult {
  const hubId = normalizeScopeSegment(scope.hubId, 'hubId')
  const accountId = normalizeScopeSegment(scope.accountId, 'accountId')
  const scopeKey = `${hubId}::${accountId}`

  const usesDefaultStorage = options?.storage === undefined
  const storage = usesDefaultStorage ? resolveDefaultStorage() : options.storage
  const shouldSyncModuleCaches = options?.syncModuleCaches ?? usesDefaultStorage

  const removedComposerDraftKeys = purgeJsonRecordStorageKey(
    storage,
    WEB_AUTH_SCOPED_STORAGE_KEYS.composerDrafts,
    (key) => isFlatScopedEntryForScope(key, scopeKey)
  )
  const removedReadingPositionKeys = purgeJsonRecordStorageKey(
    storage,
    WEB_AUTH_SCOPED_STORAGE_KEYS.readingPositions,
    (key) => isFlatScopedEntryForScope(key, scopeKey)
  )

  const removedConvPrefScopes = purgeJsonRecordStorageKey(
    storage,
    WEB_AUTH_SCOPED_STORAGE_KEYS.convPrefs,
    (key) => key === scopeKey
  )
  const removedBotAppearanceScopes = purgeJsonRecordStorageKey(
    storage,
    WEB_AUTH_SCOPED_STORAGE_KEYS.botAppearance,
    (key) => key === scopeKey
  )

  if (shouldSyncModuleCaches) {
    try {
      clearHubConversationPrefsForScope(scopeKey)
    } catch {
      /* ignore */
    }
    try {
      clearHubBotAppearanceForScope(scopeKey)
    } catch {
      /* ignore */
    }
  }

  options?.onScopePurged?.(scopeKey)

  const totalRemovedEntries =
    removedComposerDraftKeys.length +
    removedReadingPositionKeys.length +
    removedConvPrefScopes.length +
    removedBotAppearanceScopes.length

  return {
    hubId,
    accountId,
    scopeKey,
    purgedScopeKeys: [scopeKey],
    removedComposerDraftKeys,
    removedReadingPositionKeys,
    removedConvPrefScopes,
    removedBotAppearanceScopes,
    totalRemovedEntries
  }
}

/**
 * Purges local Web UI state for ALL accounts belonging to a removed Hub profile
 * (`hubId::*`), strictly respecting the `::` boundary so `hub-a` never touches
 * `hub-a2` or `hub-b`.
 */
export function purgeHubProfileLocalWebState(
  hubIdInput: string,
  accountIds: readonly string[] = [],
  options?: ScopedLocalPurgeOptions
): ScopedLocalPurgeResult {
  const hubId = normalizeScopeSegment(hubIdInput, 'hubId')
  const usesDefaultStorage = options?.storage === undefined
  const storage = usesDefaultStorage ? resolveDefaultStorage() : options.storage
  const shouldSyncModuleCaches = options?.syncModuleCaches ?? usesDefaultStorage

  const removedComposerDraftKeys = purgeJsonRecordStorageKey(
    storage,
    WEB_AUTH_SCOPED_STORAGE_KEYS.composerDrafts,
    (key) => isFlatScopedEntryForHub(key, hubId)
  )
  const removedReadingPositionKeys = purgeJsonRecordStorageKey(
    storage,
    WEB_AUTH_SCOPED_STORAGE_KEYS.readingPositions,
    (key) => isFlatScopedEntryForHub(key, hubId)
  )
  const removedConvPrefScopes = purgeJsonRecordStorageKey(
    storage,
    WEB_AUTH_SCOPED_STORAGE_KEYS.convPrefs,
    (key) => key.startsWith(`${hubId}::`)
  )
  const removedBotAppearanceScopes = purgeJsonRecordStorageKey(
    storage,
    WEB_AUTH_SCOPED_STORAGE_KEYS.botAppearance,
    (key) => key.startsWith(`${hubId}::`)
  )

  const discoveredScopes = new Set<string>()
  for (const acct of accountIds) {
    if (typeof acct === 'string' && acct.trim() && !acct.includes('::')) {
      discoveredScopes.add(`${hubId}::${acct.trim()}`)
    }
  }
  for (const key of removedConvPrefScopes) discoveredScopes.add(key)
  for (const key of removedBotAppearanceScopes) discoveredScopes.add(key)
  for (const key of removedComposerDraftKeys) {
    const scope = extractScopeKeyFromFlatEntry(key, hubId)
    if (scope) discoveredScopes.add(scope)
  }
  for (const key of removedReadingPositionKeys) {
    const scope = extractScopeKeyFromFlatEntry(key, hubId)
    if (scope) discoveredScopes.add(scope)
  }

  for (const scopeKey of discoveredScopes) {
    if (shouldSyncModuleCaches) {
      try {
        clearHubConversationPrefsForScope(scopeKey)
      } catch {
        /* ignore */
      }
      try {
        clearHubBotAppearanceForScope(scopeKey)
      } catch {
        /* ignore */
      }
    }
    options?.onScopePurged?.(scopeKey)
  }

  const totalRemovedEntries =
    removedComposerDraftKeys.length +
    removedReadingPositionKeys.length +
    removedConvPrefScopes.length +
    removedBotAppearanceScopes.length

  return {
    hubId,
    purgedScopeKeys: Array.from(discoveredScopes),
    removedComposerDraftKeys,
    removedReadingPositionKeys,
    removedConvPrefScopes,
    removedBotAppearanceScopes,
    totalRemovedEntries
  }
}

const RAW_NATIVE_SET_TIMEOUT = globalThis.setTimeout
const NATIVE_SET_TIMEOUT = RAW_NATIVE_SET_TIMEOUT.bind(globalThis)
const NATIVE_CLEAR_TIMEOUT = globalThis.clearTimeout.bind(globalThis)

/**
 * Yields one genuine macrotask turn so Chromium's IPC thread can flush an
 * outbound `BroadcastChannel.postMessage` frame before the exclusive
 * `navigator.locks` lock is released.
 *
 * Uses `MessageChannel` (posted-message macrotask source, never frozen by
 * Vitest/Sinon `vi.useFakeTimers()` and immune to 4ms nested-timer clamping),
 * closing both ports immediately on settlement to avoid open-handle leaks.
 * Falls back to the unpatched native `setTimeout(..., 0)` if `MessageChannel`
 * is unavailable.
 */
function yieldMacrotaskBeforeLockRelease(): Promise<void> {
  const MC = (
    globalThis as {
      MessageChannel?: new () => {
        port1: { onmessage: (() => void) | null; close: () => void }
        port2: { postMessage: (value: unknown) => void; close: () => void }
      }
    }
  ).MessageChannel
  if (typeof MC === 'function') {
    return new Promise<void>((resolve) => {
      const mc = new MC()
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        mc.port1.onmessage = null
        try {
          mc.port1.close()
        } catch {
          /* ignore */
        }
        try {
          mc.port2.close()
        } catch {
          /* ignore */
        }
        resolve()
      }
      mc.port1.onmessage = finish
      mc.port2.postMessage(undefined)
    })
  }
  return new Promise<void>((resolve) => {
    NATIVE_SET_TIMEOUT(resolve, 0)
  })
}

function generateTabId(): string {
  const cryptoObj = globalThis.crypto as { randomUUID?: () => string } | undefined
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return `tab_${cryptoObj.randomUUID()}`
  }
  return `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

function resolveDefaultLockManager(): WebLockManagerLike | null {
  const nav = globalThis.navigator as { locks?: WebLockManagerLike } | undefined
  if (nav?.locks && typeof nav.locks.request === 'function') {
    return nav.locks
  }
  return null
}

function createDefaultBroadcastChannel(name: string): BroadcastChannelLike | null {
  const BC = (globalThis as { BroadcastChannel?: new (channelName: string) => BroadcastChannelLike })
    .BroadcastChannel
  if (typeof BC !== 'function') return null
  try {
    return new BC(name)
  } catch {
    return null
  }
}

interface CachedPeerAccessEntry extends WebAuthAccessState {
  readonly refreshedAtMs: number
}

interface RevocationRecord {
  readonly revokedAtMs: number
  readonly reason: string
}

interface ReauthRequiredRecord {
  readonly occurredAtMs: number
  readonly reason: string
}

function subscribeDefaultStorageListener(
  listener: (event: StorageEventLike) => void
): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => undefined
  }
  const handler = (event: StorageEvent) => {
    listener({ key: event.key, newValue: event.newValue })
  }
  window.addEventListener('storage', handler)
  return () => {
    window.removeEventListener('storage', handler)
  }
}

/**
 * Creates a per-tab Web Auth Coordinator that serializes token refreshes per
 * `(hubId, accountId)` across browser tabs, propagates non-sensitive auth state
 * transitions via `BroadcastChannel('botark.auth.v1')` (or zero-credential
 * `storage` fallback signals when `BroadcastChannel` is unavailable), enforces
 * fail-closed zero-credential broadcasting, and cleans up scoped local storage
 * on revocation/logout/profile removal.
 */
export function createWebAuthTabCoordinator(
  options: CreateWebAuthTabCoordinatorOptions = {}
): WebAuthTabCoordinator {
  const tabId = options.tabId?.trim() || generateTabId()
  const channelName = options.channelName?.trim() || WEB_AUTH_BROADCAST_CHANNEL_NAME
  const now = options.now ?? Date.now
  const autoPurge = options.autoPurgeLocalDataOnRevokeOrLogout ?? true

  const lockManager: WebLockManagerLike | null =
    options.lockManager !== undefined ? options.lockManager : resolveDefaultLockManager()
  const lockMode: 'web-locks' | 'in-memory-fallback' =
    lockManager && typeof lockManager.request === 'function' ? 'web-locks' : 'in-memory-fallback'

  const channel: BroadcastChannelLike | null =
    options.createChannel !== undefined
      ? options.createChannel(channelName)
      : createDefaultBroadcastChannel(channelName)

  const resolvedStorage: StorageLike | null =
    options.storage !== undefined ? options.storage : resolveDefaultStorage()
  const storageFallbackActive =
    !channel && (options.enableStorageFallback ?? true) && Boolean(resolvedStorage)

  const cachedAccessByScope = new Map<string, CachedPeerAccessEntry>()
  const revocationByScope = new Map<string, RevocationRecord>()
  const reauthRequiredByScope = new Map<string, ReauthRequiredRecord>()
  const inTabRefreshPromises = new Map<string, Promise<RunSerializedRefreshResult<unknown>>>()
  const fallbackLockTails = new Map<string, Promise<void>>()
  const scopeListeners = new Map<string, Set<WebAuthScopeHandlers>>()
  const activeSettleCleanups = new Set<() => void>()
  let disposed = false

  function purgeOptions(): ScopedLocalPurgeOptions {
    return {
      ...(options.storage !== undefined ? { storage: options.storage } : {}),
      ...(options.syncModuleCaches !== undefined
        ? { syncModuleCaches: options.syncModuleCaches }
        : {}),
      ...(options.onScopePurged ? { onScopePurged: options.onScopePurged } : {})
    }
  }

  function dispatchInboundEvent(event: WebAuthBroadcastEvent): void {
    if (disposed) return
    if (event.senderTabId === tabId) return

    const scopedSet = scopeListeners.get(event.scopeKey)

    if (event.type === 'auth.refreshed') {
      revocationByScope.delete(event.scopeKey)
      reauthRequiredByScope.delete(event.scopeKey)
      cachedAccessByScope.set(event.scopeKey, {
        accessToken: event.accessToken,
        accessExpiresAtMs: event.accessExpiresAtMs,
        refreshedAtMs: Math.max(now(), event.sentAtMs)
      })
      options.onRefreshed?.(event)
      if (scopedSet) {
        for (const handler of scopedSet) handler.onRefreshed?.(event)
      }
      return
    }

    if (event.type === 'auth.reauth_required') {
      // Branch 1 (reauth_required): clear in-memory access token ONLY.
      // STRICTLY preserve local drafts, reading positions, convPrefs, botAppearance, and offlineOutbox.
      cachedAccessByScope.delete(event.scopeKey)
      reauthRequiredByScope.set(event.scopeKey, {
        occurredAtMs: Math.max(now(), event.sentAtMs),
        reason: event.reason
      })
      options.onReauthRequired?.(event)
      if (scopedSet) {
        for (const handler of scopedSet) handler.onReauthRequired?.(event)
      }
      return
    }

    // auth.revoked or auth.logout: immediately drop memory state and purge exact scope local data
    cachedAccessByScope.delete(event.scopeKey)
    reauthRequiredByScope.delete(event.scopeKey)
    revocationByScope.set(event.scopeKey, {
      revokedAtMs: Math.max(now(), event.sentAtMs),
      reason: event.type === 'auth.revoked' ? event.reason : (event.reason ?? 'logout')
    })

    if (autoPurge) {
      purgeScopedLocalWebState(
        { hubId: event.hubId, accountId: event.accountId },
        purgeOptions()
      )
    }

    if (event.type === 'auth.revoked') {
      options.onRevoked?.(event)
      if (scopedSet) {
        for (const handler of scopedSet) handler.onRevoked?.(event)
      }
    } else {
      options.onLogout?.(event)
      if (scopedSet) {
        for (const handler of scopedSet) handler.onLogout?.(event)
      }
    }
  }

  const handleChannelMessage = (msgEvent: BroadcastMessageEventLike): void => {
    if (disposed) return
    try {
      const validated = assertSafeAuthBroadcastPayload(msgEvent.data)
      dispatchInboundEvent(validated)
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Invalid broadcast payload'
      options.onRejectedMessage?.(reason, msgEvent.data)
    }
  }

  if (channel) {
    channel.addEventListener('message', handleChannelMessage)
  }

  let unsubscribeStorageFallback: (() => void) | null = null
  if (storageFallbackActive) {
    const handleStorageSignal = (event: StorageEventLike): void => {
      if (disposed) return
      if (event.key !== WEB_AUTH_STORAGE_SIGNAL_KEY || !event.newValue) return
      try {
        const parsed = JSON.parse(event.newValue) as unknown
        const validated = assertZeroCredentialStorageSignalPayload(parsed)
        dispatchInboundEvent(validated)
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'Invalid storage signal payload'
        options.onRejectedMessage?.(reason, event.newValue)
      }
    }
    unsubscribeStorageFallback = options.addStorageListener
      ? options.addStorageListener(handleStorageSignal)
      : subscribeDefaultStorageListener(handleStorageSignal)
  }

  async function withExclusiveScopeLock<T>(
    scope: WebAuthScope,
    fn: () => Promise<T>
  ): Promise<T> {
    const lockName = makeWebAuthRefreshLockName(scope)
    if (lockMode === 'web-locks' && lockManager) {
      return lockManager.request(lockName, { mode: 'exclusive' }, fn)
    }

    // Safe lockless fallback: serialize per-scope via FIFO promise chain.
    const previous = fallbackLockTails.get(lockName) ?? Promise.resolve()
    let releaseCurrent!: () => void
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve
    })
    const tail = previous.then(() => current)
    fallbackLockTails.set(lockName, tail)

    await previous
    try {
      return await fn()
    } finally {
      releaseCurrent()
      if (fallbackLockTails.get(lockName) === tail) {
        fallbackLockTails.delete(lockName)
      }
    }
  }

  function postValidatedEvent(rawEvent: WebAuthBroadcastEvent): WebAuthBroadcastEvent {
    const safeEvent = assertSafeAuthBroadcastPayload(rawEvent)
    if (disposed) return safeEvent
    if (channel) {
      channel.postMessage(safeEvent)
    } else if (storageFallbackActive && resolvedStorage) {
      // RHEA-708 v2 §3.3 / NV-ISO-05: `storage` fallback MUST NEVER write or
      // relay short-lived `accessToken` (`auth.refreshed`) or any credential.
      if (safeEvent.type !== 'auth.refreshed') {
        const zeroCredEvent = assertZeroCredentialStorageSignalPayload(safeEvent)
        try {
          resolvedStorage.setItem(WEB_AUTH_STORAGE_SIGNAL_KEY, JSON.stringify(zeroCredEvent))
          resolvedStorage.removeItem(WEB_AUTH_STORAGE_SIGNAL_KEY)
        } catch {
          /* ignore restricted storage errors */
        }
      }
    }
    return safeEvent
  }

  function broadcastRefreshed(input: WebAuthRefreshedInput): WebAuthRefreshedEvent {
    // Hard fail-closed guard on the raw caller object BEFORE field selection so
    // any accidental `refreshToken` / `signingKeyBase64Url` / `password` / etc.
    // is rejected loudly instead of silently stripped.
    assertNoForbiddenBroadcastCredentials(input, 'broadcastRefreshed')

    const hubId = normalizeScopeSegment(input.hubId, 'hubId')
    const accountId = normalizeScopeSegment(input.accountId, 'accountId')
    const scopeKey = `${hubId}::${accountId}`
    const sentAtMs = now()

    const event: WebAuthRefreshedEvent = {
      version: WEB_AUTH_PROTOCOL_VERSION,
      type: 'auth.refreshed',
      senderTabId: tabId,
      hubId,
      accountId,
      scopeKey,
      accessToken: input.accessToken,
      accessExpiresAtMs: input.accessExpiresAtMs,
      sentAtMs
    }

    const validated = postValidatedEvent(event) as WebAuthRefreshedEvent
    revocationByScope.delete(scopeKey)
    reauthRequiredByScope.delete(scopeKey)
    cachedAccessByScope.set(scopeKey, {
      accessToken: validated.accessToken,
      accessExpiresAtMs: validated.accessExpiresAtMs,
      refreshedAtMs: sentAtMs
    })
    return validated
  }

  function broadcastEvent(event: WebAuthBroadcastEvent): WebAuthBroadcastEvent {
    return postValidatedEvent(event)
  }

  function findReusablePeerToken(
    scopeKey: string,
    staleAccessToken: string | null | undefined,
    forceRefresh: boolean,
    minRemainingTtlMs: number,
    waitStartedAtMs: number,
    getCurrentAccessState?: () => WebAuthAccessState | null | undefined
  ): WebAuthAccessState | null {
    const currentNow = now()
    const candidates: Array<{ state: WebAuthAccessState; refreshedDuringWait: boolean }> = []

    const cached = cachedAccessByScope.get(scopeKey)
    if (cached) {
      candidates.push({
        state: {
          accessToken: cached.accessToken,
          accessExpiresAtMs: cached.accessExpiresAtMs
        },
        refreshedDuringWait: cached.refreshedAtMs >= waitStartedAtMs
      })
    }

    const external = getCurrentAccessState?.()
    if (
      external &&
      typeof external.accessToken === 'string' &&
      external.accessToken.trim() &&
      typeof external.accessExpiresAtMs === 'number' &&
      Number.isFinite(external.accessExpiresAtMs)
    ) {
      candidates.push({
        state: external,
        refreshedDuringWait: false
      })
    }

    // Prefer the candidate with the latest expiration timestamp.
    candidates.sort((a, b) => b.state.accessExpiresAtMs - a.state.accessExpiresAtMs)

    for (const { state, refreshedDuringWait } of candidates) {
      const hasSufficientTtl = state.accessExpiresAtMs - currentNow > minRemainingTtlMs
      if (!hasSufficientTtl) continue

      const isSameAsStale = Boolean(staleAccessToken && state.accessToken === staleAccessToken)
      if (isSameAsStale) continue

      if (!forceRefresh) {
        return state
      }

      // Under forceRefresh (e.g. concurrent 401), reuse only if we have proof
      // the token changed from the failed one OR was refreshed while waiting.
      if (refreshedDuringWait || (staleAccessToken && state.accessToken !== staleAccessToken)) {
        return state
      }
    }

    return null
  }

  function waitForPeerBroadcastForScope(scope: WebAuthScope, timeoutMs: number): Promise<void> {
    if (disposed || !channel || timeoutMs <= 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      let nativeGuardTimer: ReturnType<typeof setTimeout> | null = null
      let unsubscribe: (() => void) | null = null
      const finish = () => {
        if (settled) return
        settled = true
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        if (nativeGuardTimer !== null) {
          NATIVE_CLEAR_TIMEOUT(nativeGuardTimer)
          nativeGuardTimer = null
        }
        if (unsubscribe) {
          unsubscribe()
          unsubscribe = null
        }
        activeSettleCleanups.delete(finish)
        resolve()
      }
      activeSettleCleanups.add(finish)
      unsubscribe = subscribeScope(scope, {
        onRefreshed: finish,
        onRevoked: finish,
        onLogout: finish,
        onReauthRequired: finish
      })
      timer = setTimeout(finish, timeoutMs)
      // Under fake timers (`vi.useFakeTimers()`), `globalThis.setTimeout` is frozen;
      // arm a bounded native wall-clock fallback so contended waiters never deadlock.
      if (globalThis.setTimeout !== RAW_NATIVE_SET_TIMEOUT) {
        nativeGuardTimer = NATIVE_SET_TIMEOUT(finish, timeoutMs)
      }
    })
  }

  async function runSerializedRefresh<TLocal = undefined>(
    runOptions: RunSerializedRefreshOptions<TLocal>
  ): Promise<RunSerializedRefreshResult<TLocal>> {
    const hubId = normalizeScopeSegment(runOptions.hubId, 'hubId')
    const accountId = normalizeScopeSegment(runOptions.accountId, 'accountId')
    const scopeKey = `${hubId}::${accountId}`

    // Coalesce concurrent callers inside the SAME tab first.
    const existing = inTabRefreshPromises.get(scopeKey)
    if (existing) {
      return existing as Promise<RunSerializedRefreshResult<TLocal>>
    }

    const waitStartedAtMs = now()
    const waitStartedWallMs = Date.now()
    const forceRefresh = Boolean(runOptions.forceRefresh)
    const minRemainingTtlMs = runOptions.minRemainingTtlMs ?? DEFAULT_ACCESS_REFRESH_LEAD_MS

    const execution = withExclusiveScopeLock({ hubId, accountId }, async () => {
      const lockAcquiredAtMs = now()
      const lockAcquiredWallMs = Date.now()
      const lockWaitElapsedMs = Math.max(
        lockAcquiredAtMs - waitStartedAtMs,
        lockAcquiredWallMs - waitStartedWallMs
      )

      // Allow any already-queued microtask BroadcastChannel events from the
      // previous lock holder to land before inspecting cached state.
      await Promise.resolve()

      const inspectPeerState = (): RunSerializedRefreshResult<TLocal> | null => {
        const rev = revocationByScope.get(scopeKey)
        if (rev && rev.revokedAtMs >= waitStartedAtMs) {
          throw new WebAuthScopeRevokedError(scopeKey, rev.reason)
        }

        const reauth = reauthRequiredByScope.get(scopeKey)
        if (reauth && reauth.occurredAtMs >= waitStartedAtMs) {
          throw new WebAuthScopeReauthRequiredError(scopeKey, reauth.reason)
        }

        const reusable = findReusablePeerToken(
          scopeKey,
          runOptions.staleAccessToken,
          forceRefresh,
          minRemainingTtlMs,
          waitStartedAtMs,
          runOptions.getCurrentAccessState
        )
        if (reusable) {
          return {
            scopeKey,
            accessToken: reusable.accessToken,
            accessExpiresAtMs: reusable.accessExpiresAtMs,
            reusedFromPeer: true,
            lockMode
          } satisfies RunSerializedRefreshResult<TLocal>
        }
        return null
      }

      const immediatePeer = inspectPeerState()
      if (immediatePeer) {
        return immediatePeer
      }

      // Chromium dispatches `navigator.locks` handoffs and `BroadcastChannel` IPC on
      // independent queues. When this tab actually queued behind another lock holder
      // in `web-locks` mode, wait briefly (event-driven, bounded at 50ms) for the
      // holder's `BroadcastChannel` frame before issuing a redundant upstream refresh.
      // Uncontended single-tab refreshes pay 0ms overhead.
      if (
        lockMode === 'web-locks' &&
        Boolean(channel) &&
        lockWaitElapsedMs >= WEB_LOCKS_PEER_BROADCAST_WAIT_THRESHOLD_MS
      ) {
        await waitForPeerBroadcastForScope(
          { hubId, accountId },
          WEB_LOCKS_PEER_BROADCAST_SETTLE_MAX_MS
        )
        const settledPeer = inspectPeerState()
        if (settledPeer) {
          return settledPeer
        }
      }

      const refreshed = await runOptions.performRefresh()
      if (
        !refreshed ||
        typeof refreshed.accessToken !== 'string' ||
        !refreshed.accessToken.trim() ||
        typeof refreshed.accessExpiresAtMs !== 'number' ||
        !Number.isFinite(refreshed.accessExpiresAtMs)
      ) {
        throw new InvalidAuthBroadcastPayloadError(
          'performRefresh must return a valid short-lived accessToken and finite accessExpiresAtMs'
        )
      }

      // Broadcast ONLY non-sensitive short-lived access token metadata (never localResult).
      broadcastRefreshed({
        hubId,
        accountId,
        accessToken: refreshed.accessToken,
        accessExpiresAtMs: refreshed.accessExpiresAtMs
      })

      // Flush one microtask (and one macrotask turn under real `web-locks`) so the browser
      // dispatches the BroadcastChannel IPC frame before releasing the exclusive Web Lock.
      // Uses `MessageChannel` (never frozen by `vi.useFakeTimers()`).
      await Promise.resolve()
      if (lockMode === 'web-locks' && Boolean(channel)) {
        await yieldMacrotaskBeforeLockRelease()
      }

      return {
        scopeKey,
        accessToken: refreshed.accessToken,
        accessExpiresAtMs: refreshed.accessExpiresAtMs,
        reusedFromPeer: false,
        lockMode,
        ...(refreshed.localResult !== undefined ? { localResult: refreshed.localResult } : {})
      } satisfies RunSerializedRefreshResult<TLocal>
    })

    inTabRefreshPromises.set(scopeKey, execution as Promise<RunSerializedRefreshResult<unknown>>)
    void execution
      .finally(() => {
        if (inTabRefreshPromises.get(scopeKey) === execution) {
          inTabRefreshPromises.delete(scopeKey)
        }
      })
      .catch(() => undefined)

    return execution
  }

  function notifyRevoked(scope: WebAuthScope, reason: string) {
    const hubId = normalizeScopeSegment(scope.hubId, 'hubId')
    const accountId = normalizeScopeSegment(scope.accountId, 'accountId')
    const scopeKey = `${hubId}::${accountId}`
    const safeReason = assertNonEmptyString(reason, 'reason')
    const sentAtMs = now()

    cachedAccessByScope.delete(scopeKey)
    revocationByScope.set(scopeKey, { revokedAtMs: sentAtMs, reason: safeReason })

    const purgeResult = autoPurge
      ? purgeScopedLocalWebState({ hubId, accountId }, purgeOptions())
      : null

    const event = postValidatedEvent({
      version: WEB_AUTH_PROTOCOL_VERSION,
      type: 'auth.revoked',
      senderTabId: tabId,
      hubId,
      accountId,
      scopeKey,
      reason: safeReason,
      sentAtMs
    }) as WebAuthRevokedEvent

    return { event, purgeResult }
  }

  function notifyLogout(scope: WebAuthScope, reason?: string) {
    const hubId = normalizeScopeSegment(scope.hubId, 'hubId')
    const accountId = normalizeScopeSegment(scope.accountId, 'accountId')
    const scopeKey = `${hubId}::${accountId}`
    const sentAtMs = now()

    cachedAccessByScope.delete(scopeKey)
    revocationByScope.set(scopeKey, {
      revokedAtMs: sentAtMs,
      reason: reason?.trim() || 'logout'
    })

    const purgeResult = autoPurge
      ? purgeScopedLocalWebState({ hubId, accountId }, purgeOptions())
      : null

    const event = postValidatedEvent({
      version: WEB_AUTH_PROTOCOL_VERSION,
      type: 'auth.logout',
      senderTabId: tabId,
      hubId,
      accountId,
      scopeKey,
      ...(reason !== undefined ? { reason } : {}),
      sentAtMs
    }) as WebAuthLogoutEvent

    return { event, purgeResult }
  }

  function notifyReauthRequired(scope: WebAuthScope, reason: string) {
    const hubId = normalizeScopeSegment(scope.hubId, 'hubId')
    const accountId = normalizeScopeSegment(scope.accountId, 'accountId')
    const scopeKey = `${hubId}::${accountId}`
    const safeReason = assertNonEmptyString(reason, 'reason')
    const sentAtMs = now()

    cachedAccessByScope.delete(scopeKey)
    reauthRequiredByScope.set(scopeKey, { occurredAtMs: sentAtMs, reason: safeReason })

    // Branch 1 (reauth_required): NEVER purge local drafts, reading positions, or offline outbox!
    const event = postValidatedEvent({
      version: WEB_AUTH_PROTOCOL_VERSION,
      type: 'auth.reauth_required',
      senderTabId: tabId,
      hubId,
      accountId,
      scopeKey,
      reason: safeReason,
      sentAtMs
    }) as WebAuthReauthRequiredEvent

    return { event }
  }

  function notifyProfileRemoved(
    hubIdInput: string,
    accountIds: readonly string[] = [],
    reason = 'profile_removed'
  ) {
    const hubId = normalizeScopeSegment(hubIdInput, 'hubId')
    const sentAtMs = now()
    const purgeResult = purgeHubProfileLocalWebState(hubId, accountIds, purgeOptions())

    const events: WebAuthLogoutEvent[] = []
    for (const scopeKey of purgeResult.purgedScopeKeys) {
      const accountId = scopeKey.slice(hubId.length + 2)
      if (!accountId) continue
      cachedAccessByScope.delete(scopeKey)
      revocationByScope.set(scopeKey, { revokedAtMs: sentAtMs, reason })
      const event = postValidatedEvent({
        version: WEB_AUTH_PROTOCOL_VERSION,
        type: 'auth.logout',
        senderTabId: tabId,
        hubId,
        accountId,
        scopeKey,
        reason,
        sentAtMs
      }) as WebAuthLogoutEvent
      events.push(event)
    }

    return { events, purgeResult }
  }

  function subscribeScope(scope: WebAuthScope, handlers: WebAuthScopeHandlers): () => void {
    const scopeKey = makeWebAuthScopeKey(scope.hubId, scope.accountId)
    let set = scopeListeners.get(scopeKey)
    if (!set) {
      set = new Set<WebAuthScopeHandlers>()
      scopeListeners.set(scopeKey, set)
    }
    set.add(handlers)
    return () => {
      const existingSet = scopeListeners.get(scopeKey)
      if (!existingSet) return
      existingSet.delete(handlers)
      if (existingSet.size === 0) {
        scopeListeners.delete(scopeKey)
      }
    }
  }

  function getCachedAccessState(scope: WebAuthScope): WebAuthAccessState | null {
    const scopeKey = makeWebAuthScopeKey(scope.hubId, scope.accountId)
    const entry = cachedAccessByScope.get(scopeKey)
    if (!entry) return null
    return {
      accessToken: entry.accessToken,
      accessExpiresAtMs: entry.accessExpiresAtMs
    }
  }

  function getCapabilities(): WebAuthCoordinatorCapabilities {
    return {
      tabId,
      channelName,
      broadcastAvailable: Boolean(channel),
      storageFallbackActive,
      lockMode
    }
  }

  function clearScopeState(scope: WebAuthScope): void {
    const scopeKey = makeWebAuthScopeKey(scope.hubId, scope.accountId)
    cachedAccessByScope.delete(scopeKey)
    revocationByScope.delete(scopeKey)
    reauthRequiredByScope.delete(scopeKey)
  }

  function clearAllScopeStateForTests(): void {
    cachedAccessByScope.clear()
    revocationByScope.clear()
    reauthRequiredByScope.clear()
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    for (const cleanup of [...activeSettleCleanups]) {
      cleanup()
    }
    activeSettleCleanups.clear()
    if (channel) {
      channel.removeEventListener('message', handleChannelMessage)
      channel.close()
    }
    if (unsubscribeStorageFallback) {
      unsubscribeStorageFallback()
      unsubscribeStorageFallback = null
    }
    scopeListeners.clear()
    cachedAccessByScope.clear()
    revocationByScope.clear()
    reauthRequiredByScope.clear()
  }

  return {
    tabId,
    getCapabilities,
    getCachedAccessState,
    runSerializedRefresh,
    broadcastRefreshed,
    broadcastEvent,
    notifyRevoked,
    notifyLogout,
    notifyReauthRequired,
    notifyProfileRemoved,
    subscribeScope,
    clearScopeState,
    clearAllScopeStateForTests,
    dispose
  }
}
