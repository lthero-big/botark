/**
 * BotArk Unified User Authentication & Isolated Gateway Wrapper (RHEA-650).
 *
 * Pure JSON, language-agnostic user auth contract aligned with future Rust Hub (`RHEA-630`),
 * wrapping `StandaloneHubServer` WITHOUT modifying `httpServer.ts`:
 * - `POST /api/hub/v1/auth/register` (admin/bootstrap or opt-in self-registration)
 * - `POST /api/hub/v1/auth/login` (scrypt timing-safe password check + brute-force rate limit +
 *   auto-binds a short-lived `<=15m` Hub device session + rotatable Refresh token + handshake info)
 * - `POST /api/hub/v1/auth/refresh` (refresh rotation with reuse auto-revocation)
 * - `GET  /api/hub/v1/auth/me` (current user + current device + handshake metadata)
 * - `GET  /api/hub/v1/auth/devices` (lists ONLY same-user, same-tenant devices)
 * - `POST /api/hub/v1/auth/devices/:deviceId/revoke` & `DELETE /api/hub/v1/auth/devices/:deviceId`
 *   (owner-only revocation triggering instant WS disconnect via shared `HubStore`)
 * - `POST /api/hub/v1/auth/logout` (revokes current device session & terminates live WS streams)
 * - `GET  /health` (canonical Hub handshake + auth capability + live stats)
 * - Transparently forwards all other `/api/hub/v1/*` HTTP requests and `/api/hub/v1/ws` +
 *   `/ws/hub/v1` RFC 6455 WebSocket upgrades to the internal `StandaloneHubServer`.
 *
 * Strictly enforces ADR-002:
 * - Zero desktop provider cookies/API keys/PEM keys accepted (`422 SECRET_REJECTED`).
 * - Encrypted atomic `0600` persistence (`users-state.json`, AES-256-GCM `botark-hub-enc-v1`).
 * - Fail-closed non-loopback TLS 1.3 bind policy & RFC 6750 URL query token prohibition.
 */
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse
} from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { connect as netConnect } from 'node:net'
import { dirname, join } from 'node:path'
import type { Duplex } from 'node:stream'
import {
  HubError,
  type DeviceGrantView,
  type DeviceScope,
  type HubHandshakeInfo
} from './contract.ts'
import type {
  HubStore,
  IssuedDeviceCredentials,
  ManagedDeviceGrantView,
  RegisterDeviceInput
} from './eventStore.ts'
import {
  CORS_ALLOWED_HEADERS,
  CORS_ALLOWED_METHODS,
  resolveAllowedCorsOrigin,
  StandaloneHubServer,
  type StandaloneHubServerOptions
} from './httpServer.ts'
import { generateUuidV7, isValidEntityId } from './id.ts'
import { assertNoSecrets, scanMetadataForSecrets, scanTextForSecrets } from './secretGuard.ts'
import {
  assertNoUrlQueryToken,
  assertSafeBindPolicy,
  decryptAtRest,
  encryptAtRest,
  RateLimiter,
  ReplayGuard,
  type HubTlsConfig,
  type PersistedNonceEntry
} from './security.ts'
import { writeHttpUpgradeRejection } from './wsTransport.ts'

const MAX_BODY_BYTES = 1024 * 1024
const DEFAULT_TENANT_ID = 'default'
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/
const ALLOWED_PLATFORMS = new Set<RegisterDeviceInput['platform']>([
  'mac',
  'windows',
  'linux',
  'ios',
  'android',
  'web',
  'cli'
])
const DEFAULT_USER_LOGIN_SCOPES: readonly DeviceScope[] = [
  'sync:read',
  'sync:write',
  'device:manage',
  'attachment:read',
  'tool:invoke'
]
const ALLOWED_SCOPES = new Set<DeviceScope>(DEFAULT_USER_LOGIN_SCOPES)
const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEYLEN = 64
const SCRYPT_MAXMEM = 32 * 1024 * 1024
const DUMMY_SALT = Buffer.from('botark-dummy-salt-constant-time!')
const DUMMY_DERIVED = scryptSync('botark-dummy-password-never-matches', DUMMY_SALT, SCRYPT_KEYLEN, {
  N: SCRYPT_N,
  r: SCRYPT_R,
  p: SCRYPT_P,
  maxmem: SCRYPT_MAXMEM
})

export const USER_AUTH_ENDPOINTS = [
  '/api/hub/v1/auth/register',
  '/api/hub/v1/auth/login',
  '/api/hub/v1/auth/refresh',
  '/api/hub/v1/auth/me',
  '/api/hub/v1/auth/devices',
  '/api/hub/v1/auth/devices/:deviceId/revoke',
  '/api/hub/v1/auth/devices/:deviceId/archive',
  '/api/hub/v1/auth/devices/archive-revoked',
  '/api/hub/v1/auth/logout'
] as const

const DEFAULT_ONLINE_HEARTBEAT_WINDOW_MS = 2 * 60 * 1000
const DEFAULT_DEVICES_PAGE_LIMIT = 50
const MAX_DEVICES_PAGE_LIMIT = 200

export type ManagedDeviceStatus = 'current' | 'online' | 'offline' | 'revoked'

export interface ManagedDeviceListItem extends ManagedDeviceGrantView {
  isCurrent: boolean
  status: ManagedDeviceStatus
  tokenStatus: 'active' | 'access_expired' | 'revoked'
  hasActiveWs: boolean
  online: boolean
  archived: boolean
}

export interface ManagedDeviceStatusCounts {
  all: number
  current: number
  online: number
  offline: number
  revoked: number
  archived: number
}

export type HubUserRole = 'user' | 'admin'

export interface HubUserRecord {
  userId: string
  username: string
  displayName: string
  tenantId: string
  accountId: string
  role: HubUserRole
  passwordHash: string
  disabled: boolean
  createdAtMs: number
  updatedAtMs: number
  lastLoginAtMs?: number
}

export interface HubUserView {
  userId: string
  username: string
  displayName: string
  tenantId: string
  accountId: string
  role: HubUserRole
  disabled: boolean
  createdAtMs: number
  updatedAtMs: number
  lastLoginAtMs?: number
}

export interface UserAuthStateSnapshot {
  schemaVersion: 1
  users: HubUserRecord[]
  seenNonces: PersistedNonceEntry[]
}

export interface UserAuthPersistenceBackend {
  load(): UserAuthStateSnapshot | null
  save(snapshot: UserAuthStateSnapshot): void
}

export interface CreateUserInput {
  userId?: string
  username: string
  password: string
  displayName?: string
  tenantId?: string
  accountId?: string
  role?: HubUserRole
}

export interface AuthenticateUserResult {
  user: HubUserView
}

export interface UserAuthStoreOptions {
  backend?: UserAuthPersistenceBackend
  /** Directory shorthand persisting encrypted `0600` `users-state.json`. */
  dirPath?: string
  /** Optional explicit file path for `users-state.json`. */
  filePath?: string
  /** Optional 32-byte base64url AES-256-GCM key encrypting `users-state.json` at rest. */
  encryptionKeyBase64Url?: string
  now?: () => number
}

function normalizeTenant(tenantId?: string): string {
  return tenantId && tenantId.trim() ? tenantId.trim() : DEFAULT_TENANT_ID
}

function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase()
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function writeTextAtomic0600(filePath: string, payload: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    if (process.platform !== 'win32') {
      try {
        chmodSync(tmp, 0o600)
      } catch {
        /* unsupported fs */
      }
    }
    renameSync(tmp, filePath)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      /* best effort */
    }
    throw error
  }
}

export class InMemoryUserAuthBackend implements UserAuthPersistenceBackend {
  private snap: UserAuthStateSnapshot | null = null
  load(): UserAuthStateSnapshot | null {
    return this.snap ? structuredClone(this.snap) : null
  }
  save(snapshot: UserAuthStateSnapshot): void {
    this.snap = structuredClone(snapshot)
  }
}

export class FileUserAuthBackend implements UserAuthPersistenceBackend {
  private readonly filePath: string
  private readonly encryptionKey: string | undefined

  constructor(filePath: string, encryptionKeyBase64Url?: string) {
    this.filePath = filePath
    this.encryptionKey = encryptionKeyBase64Url
  }

  load(): UserAuthStateSnapshot | null {
    let raw: string
    try {
      raw = readFileSync(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    if (process.platform !== 'win32') {
      try {
        chmodSync(this.filePath, 0o600)
      } catch {
        /* unsupported fs */
      }
    }
    const text = this.encryptionKey ? decryptAtRest(raw, this.encryptionKey) : raw
    return JSON.parse(text) as UserAuthStateSnapshot
  }

  save(snapshot: UserAuthStateSnapshot): void {
    const plaintext = JSON.stringify(snapshot, null, 2)
    const serialized = this.encryptionKey ? encryptAtRest(plaintext, this.encryptionKey) : plaintext
    writeTextAtomic0600(this.filePath, serialized)
  }
}

export function hashPasswordScrypt(password: string): string {
  if (typeof password !== 'string' || password.length < 10 || password.length > 128) {
    throw new HubError('INVALID_INPUT', 'Password must be 10-128 characters', 400)
  }
  if (!password.trim()) {
    throw new HubError('INVALID_INPUT', 'Password cannot be blank whitespace', 400)
  }
  const salt = randomBytes(16)
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM
  })
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${derived.toString('base64url')}`
}

export function verifyPasswordScrypt(password: string, storedHash: string): boolean {
  if (typeof password !== 'string' || password.length === 0 || password.length > 128) {
    // Still spend scrypt work so invalid length does not short-circuit timing.
    const dummy = scryptSync('invalid', DUMMY_SALT, SCRYPT_KEYLEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM
    })
    timingSafeEqual(dummy, DUMMY_DERIVED)
    return false
  }
  const parts = storedHash.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    const dummy = scryptSync(password, DUMMY_SALT, SCRYPT_KEYLEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM
    })
    timingSafeEqual(dummy, DUMMY_DERIVED)
    return false
  }
  const N = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  const salt = Buffer.from(parts[4]!, 'base64url')
  const expected = Buffer.from(parts[5]!, 'base64url')
  if (!Number.isSafeInteger(N) || !Number.isSafeInteger(r) || !Number.isSafeInteger(p) || salt.length < 8 || expected.length !== SCRYPT_KEYLEN) {
    return false
  }
  const derived = scryptSync(password, salt, expected.length, { N, r, p, maxmem: SCRYPT_MAXMEM })
  return derived.length === expected.length && timingSafeEqual(derived, expected)
}

function toUserView(record: HubUserRecord): HubUserView {
  return {
    userId: record.userId,
    username: record.username,
    displayName: record.displayName,
    tenantId: record.tenantId,
    accountId: record.accountId,
    role: record.role,
    disabled: record.disabled,
    createdAtMs: record.createdAtMs,
    updatedAtMs: record.updatedAtMs,
    ...(record.lastLoginAtMs !== undefined ? { lastLoginAtMs: record.lastLoginAtMs } : {})
  }
}

export class UserAuthStore {
  private readonly backend: UserAuthPersistenceBackend
  private readonly now: () => number
  private readonly replayGuard: ReplayGuard
  private state: UserAuthStateSnapshot

  constructor(options: UserAuthStoreOptions = {}) {
    this.now = options.now ?? Date.now
    this.backend =
      options.backend ??
      (options.filePath
        ? new FileUserAuthBackend(options.filePath, options.encryptionKeyBase64Url)
        : options.dirPath
          ? new FileUserAuthBackend(join(options.dirPath, 'users-state.json'), options.encryptionKeyBase64Url)
          : new InMemoryUserAuthBackend())
    this.state = this.loadState()
    this.replayGuard = new ReplayGuard({
      now: this.now,
      initialEntries: this.state.seenNonces
    })
  }

  private loadState(): UserAuthStateSnapshot {
    const raw = this.backend.load()
    if (!raw) {
      return { schemaVersion: 1, users: [], seenNonces: [] }
    }
    if (raw.schemaVersion !== 1) {
      throw new HubError('INVALID_INPUT', 'Unsupported users-state.json schema version', 500)
    }
    return {
      schemaVersion: 1,
      users: Array.isArray(raw.users) ? raw.users : [],
      seenNonces: Array.isArray(raw.seenNonces) ? raw.seenNonces : []
    }
  }

  private persist(): void {
    this.state.seenNonces = this.replayGuard.exportEntries()
    this.backend.save(this.state)
  }

  verifyAndConsumeAuthNonce(scopeKey: string, timestampMs: number, nonce: string): void {
    this.replayGuard.verifyAndConsume(scopeKey, timestampMs, nonce)
    this.persist()
  }

  createUser(input: CreateUserInput): HubUserView {
    const username = normalizeUsername(String(input.username ?? ''))
    if (!USERNAME_RE.test(username)) {
      throw new HubError(
        'INVALID_INPUT',
        'Username must be 3-32 lowercase alphanumeric characters (., _, - allowed after first char)',
        400
      )
    }
    const tenantId = normalizeTenant(input.tenantId)
    if (!isValidEntityId(tenantId)) {
      throw new HubError('INVALID_INPUT', 'Invalid tenantId', 400)
    }
    const displayName = (input.displayName?.trim() || username).slice(0, 64)
    assertNoSecrets(displayName, { username, tenantId })

    const existing = this.state.users.find(
      (u) => u.tenantId === tenantId && u.username === username
    )
    if (existing) {
      throw new HubError('CONFLICT', `User "${username}" already exists in tenant "${tenantId}"`, 409)
    }

    const nowMs = this.now()
    const userId = input.userId?.trim() || `usr_${generateUuidV7(nowMs)}`
    if (!isValidEntityId(userId)) {
      throw new HubError('INVALID_INPUT', 'Invalid userId', 400)
    }
    if (this.state.users.some((u) => u.tenantId === tenantId && u.userId === userId)) {
      throw new HubError('CONFLICT', `User ID "${userId}" already exists`, 409)
    }

    const accountId = input.accountId?.trim() || userId
    if (!isValidEntityId(accountId)) {
      throw new HubError('INVALID_INPUT', 'Invalid accountId', 400)
    }
    const role: HubUserRole = input.role === 'admin' ? 'admin' : 'user'
    const passwordHash = hashPasswordScrypt(input.password)

    const record: HubUserRecord = {
      userId,
      username,
      displayName,
      tenantId,
      accountId,
      role,
      passwordHash,
      disabled: false,
      createdAtMs: nowMs,
      updatedAtMs: nowMs
    }
    this.state.users.push(record)
    this.persist()
    return toUserView(record)
  }

  /** Idempotent seed helper for isolated test deployments (never overwrites an existing user). */
  ensureUser(input: CreateUserInput): { user: HubUserView; created: boolean } {
    const tenantId = normalizeTenant(input.tenantId)
    const username = normalizeUsername(input.username)
    const existing = this.state.users.find(
      (u) => u.tenantId === tenantId && u.username === username
    )
    if (existing) {
      return { user: toUserView(existing), created: false }
    }
    return { user: this.createUser(input), created: true }
  }

  authenticatePassword(
    usernameRaw: string,
    password: string,
    tenantIdRaw?: string
  ): AuthenticateUserResult {
    const username = normalizeUsername(String(usernameRaw ?? ''))
    const tenantId = normalizeTenant(tenantIdRaw)
    const record = this.state.users.find(
      (u) => u.tenantId === tenantId && u.username === username
    )

    if (!record) {
      // Constant-time work even when user does not exist (anti-enumeration).
      verifyPasswordScrypt(password, 'invalid-placeholder')
      throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
    }

    const valid = verifyPasswordScrypt(password, record.passwordHash)
    if (!valid || record.disabled) {
      throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
    }

    const nowMs = this.now()
    record.lastLoginAtMs = nowMs
    record.updatedAtMs = nowMs
    this.persist()
    return { user: toUserView(record) }
  }

  getUserById(userId: string, tenantIdRaw?: string): HubUserView | null {
    const tenantId = normalizeTenant(tenantIdRaw)
    const record = this.state.users.find(
      (u) => u.tenantId === tenantId && u.userId === userId
    )
    return record ? toUserView(record) : null
  }

  listUsers(tenantIdRaw?: string): HubUserView[] {
    const tenantId = normalizeTenant(tenantIdRaw)
    return this.state.users.filter((u) => u.tenantId === tenantId).map(toUserView)
  }

  getStats(): { userCount: number; persistedAuthNonces: number } {
    return {
      userCount: this.state.users.length,
      persistedAuthNonces: this.replayGuard.exportEntries().length
    }
  }
}

export interface UserAuthGatewayServerOptions {
  store: HubStore
  userStore: UserAuthStore
  bootstrapToken: string
  hubOptions?: Omit<
    StandaloneHubServerOptions,
    'store' | 'bootstrapToken' | 'host' | 'port' | 'tls'
  >
  host?: string
  port?: number
  tls?: HubTlsConfig
  /** Optional explicit CORS / WS Origin allowlist in addition to strict loopback origins. Never accepts `*`. */
  allowedOrigins?: readonly string[]
  /** Allow unauthenticated `POST /api/hub/v1/auth/register`. Defaults to `false` (bootstrap-token gated). */
  allowSelfRegistration?: boolean
  /** Require `X-Hub-Timestamp` + `X-Hub-Nonce` on mutating `/api/hub/v1/auth/*` calls. Defaults to `true`. */
  requireReplayHeaders?: boolean
  /** Explicit deployment label surfaced on `/health` (honest boundary marker). */
  deploymentMode?: string
  /** Real short git build commit SHA surfaced on `/health` (never fabricated). */
  buildCommit?: string
  now?: () => number
  /** Heartbeat freshness window (ms) for marking non-WS active devices as `online` vs `offline`. Default 120s. */
  onlineHeartbeatWindowMs?: number
  preAuthRateLimit?: { maxRequests: number; windowMs: number }
  loginFailureLimit?: { maxAttempts: number; windowMs: number }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(payload)
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > MAX_BODY_BYTES) {
        reject(new HubError('INVALID_INPUT', 'Request body exceeds 1 MiB limit', 413))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new HubError('INVALID_INPUT', 'JSON body must be an object', 400))
          return
        }
        resolve(parsed as Record<string, unknown>)
      } catch {
        reject(new HubError('INVALID_INPUT', 'Malformed JSON body', 400))
      }
    })
    req.on('error', (error) => reject(error))
  })
}

function parseBearerToken(req: IncomingMessage): string {
  const header = req.headers['authorization']
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
  }
  return header.slice(7).trim()
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HubError('INVALID_INPUT', 'Malformed URL path segment', 400)
  }
}

function assertNoAuthPayloadSecrets(
  body: Record<string, unknown>,
  options: { allowRefreshTokenKey?: boolean } = {}
): void {
  const toScan: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(body)) {
    if (options.allowRefreshTokenKey && key === 'refreshToken' && typeof value === 'string') {
      const textFindings = scanTextForSecrets(value, 'body.refreshToken')
      if (textFindings.length > 0) {
        throw new HubError(
          'SECRET_REJECTED',
          `Blocked secret material from entering Hub auth endpoint (${textFindings.map((f) => `${f.rule}@${f.location}`).join(', ')})`,
          422,
          { findings: textFindings }
        )
      }
      continue
    }
    toScan[key] = value
  }
  const findings = scanMetadataForSecrets(toScan, 'body')
  if (findings.length > 0) {
    throw new HubError(
      'SECRET_REJECTED',
      `Blocked secret material from entering Hub auth endpoint (${findings.map((f) => `${f.rule}@${f.location}`).join(', ')})`,
      422,
      { findings }
    )
  }
}

function resolveRequestedScopes(raw: unknown): DeviceScope[] {
  if (raw === undefined) return [...DEFAULT_USER_LOGIN_SCOPES]
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HubError('INVALID_INPUT', 'requestedScopes must be a non-empty array when provided', 400)
  }
  const out = new Set<DeviceScope>()
  for (const item of raw) {
    if (typeof item !== 'string' || !ALLOWED_SCOPES.has(item as DeviceScope)) {
      throw new HubError('INVALID_INPUT', `Unsupported device scope: ${String(item)}`, 400)
    }
    out.add(item as DeviceScope)
  }
  return [...out]
}

function normalizePlatform(raw: unknown): RegisterDeviceInput['platform'] {
  if (raw === undefined || raw === null || raw === '') return 'web'
  const s = String(raw).trim().toLowerCase() as RegisterDeviceInput['platform']
  if (!ALLOWED_PLATFORMS.has(s)) {
    throw new HubError('INVALID_INPUT', `Unsupported device platform: ${String(raw)}`, 400)
  }
  return s
}

class LoginFailureTracker {
  private readonly maxAttempts: number
  private readonly windowMs: number
  private readonly now: () => number
  private readonly failures = new Map<string, number[]>()

  constructor(options: { maxAttempts: number; windowMs: number; now: () => number }) {
    this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts))
    this.windowMs = Math.max(1, Math.floor(options.windowMs))
    this.now = options.now
  }

  private pruneKey(key: string, nowMs: number): number[] {
    const cutoff = nowMs - this.windowMs
    const active = (this.failures.get(key) ?? []).filter((ts) => ts > cutoff)
    if (active.length === 0) {
      this.failures.delete(key)
    } else {
      this.failures.set(key, active)
    }
    return active
  }

  assertNotBlocked(key: string): void {
    const nowMs = this.now()
    const active = this.pruneKey(key, nowMs)
    if (active.length >= this.maxAttempts) {
      const retryAfterMs = Math.max(1, active[0]! + this.windowMs - nowMs)
      throw new HubError('RATE_LIMITED', 'Too many failed login attempts; try again later', 429, {
        retryAfterMs,
        limit: this.maxAttempts,
        windowMs: this.windowMs
      })
    }
  }

  recordFailure(key: string): void {
    const nowMs = this.now()
    const active = this.pruneKey(key, nowMs)
    active.push(nowMs)
    this.failures.set(key, active)
  }

  clear(key: string): void {
    this.failures.delete(key)
  }
}

/**
 * Isolated gateway wrapping `StandaloneHubServer` without touching `httpServer.ts`:
 * - Intercepts `/health` and `/api/hub/v1/auth/*` directly against the shared `HubStore` + `UserAuthStore`.
 * - Transparently forwards all other `/api/hub/v1/*` HTTP requests and `/api/hub/v1/ws` + `/ws/hub/v1`
 *   WebSocket upgrades to an internal loopback `StandaloneHubServer`.
 */
export class UserAuthGatewayServer {
  readonly store: HubStore
  readonly userStore: UserAuthStore
  readonly hubServer: StandaloneHubServer
  private readonly bootstrapToken: string
  private readonly host: string
  private readonly requestedPort: number
  private readonly tls: HubTlsConfig | undefined
  private readonly allowedOrigins: readonly string[]
  private readonly allowSelfRegistration: boolean
  private readonly requireReplayHeaders: boolean
  private readonly deploymentMode: string
  private readonly buildCommit?: string
  private readonly now: () => number
  private readonly onlineHeartbeatWindowMs: number
  private readonly preAuthLimiter: RateLimiter
  private readonly loginFailureTracker: LoginFailureTracker
  private readonly openUpgradeSockets = new Set<Duplex>()
  private readonly activeWsCountByDevice = new Map<string, number>()
  private server: HttpServer | HttpsServer | null = null
  private listeningPort: number | null = null
  private internalPort: number | null = null

  constructor(options: UserAuthGatewayServerOptions) {
    const host = options.host ?? '127.0.0.1'
    assertSafeBindPolicy(host, options.tls)
    this.store = options.store
    this.userStore = options.userStore
    this.bootstrapToken = options.bootstrapToken
    this.host = host
    this.requestedPort = options.port ?? 0
    this.tls = options.tls
    this.allowedOrigins = [
      ...(options.allowedOrigins ?? []),
      ...(options.hubOptions?.allowedOrigins ?? [])
    ].filter((entry) => typeof entry === 'string' && entry.trim() !== '' && entry.trim() !== '*')
    this.allowSelfRegistration = options.allowSelfRegistration ?? false
    this.requireReplayHeaders = options.requireReplayHeaders ?? true
    this.deploymentMode = options.deploymentMode ?? 'isolated_single_user_test_lab'
    this.buildCommit = options.buildCommit?.trim() || undefined
    this.now = options.now ?? Date.now
    this.onlineHeartbeatWindowMs = Math.max(
      1_000,
      Math.floor(options.onlineHeartbeatWindowMs ?? DEFAULT_ONLINE_HEARTBEAT_WINDOW_MS)
    )
    this.preAuthLimiter = new RateLimiter({
      maxRequests: options.preAuthRateLimit?.maxRequests ?? 240,
      windowMs: options.preAuthRateLimit?.windowMs ?? 60_000,
      now: this.now
    })
    this.loginFailureTracker = new LoginFailureTracker({
      maxAttempts: options.loginFailureLimit?.maxAttempts ?? 5,
      windowMs: options.loginFailureLimit?.windowMs ?? 60_000,
      now: this.now
    })

    // Internal loopback StandaloneHubServer sharing the EXACT same HubStore instance
    // so device logins, revocations, and live WS disconnect listeners work seamlessly.
    this.hubServer = new StandaloneHubServer({
      ...options.hubOptions,
      store: this.store,
      bootstrapToken: this.bootstrapToken,
      host: '127.0.0.1',
      port: 0,
      allowedOrigins: this.allowedOrigins,
      now: this.now,
      requireReplayHeaders: options.hubOptions?.requireReplayHeaders ?? this.requireReplayHeaders,
      preAuthRateLimit: options.hubOptions?.preAuthRateLimit ?? {
        maxRequests: 2000,
        windowMs: 60_000
      }
    })
  }

  get baseUrl(): string {
    if (this.listeningPort === null) {
      throw new Error('UserAuthGatewayServer is not listening')
    }
    const scheme = this.tls ? 'https' : 'http'
    return `${scheme}://${this.host}:${this.listeningPort}`
  }

  get wsUrl(): string {
    if (this.listeningPort === null) {
      throw new Error('UserAuthGatewayServer is not listening')
    }
    const scheme = this.tls ? 'wss' : 'ws'
    return `${scheme}://${this.host}:${this.listeningPort}/api/hub/v1/ws`
  }

  get wsCompatUrl(): string {
    if (this.listeningPort === null) {
      throw new Error('UserAuthGatewayServer is not listening')
    }
    const scheme = this.tls ? 'wss' : 'ws'
    return `${scheme}://${this.host}:${this.listeningPort}/ws/hub/v1`
  }

  getHandshakeInfo(): HubHandshakeInfo {
    return this.hubServer.getHandshakeInfo()
  }

  async start(): Promise<{ host: string; port: number; baseUrl: string; wsUrl: string }> {
    if (this.server && this.listeningPort !== null) {
      return {
        host: this.host,
        port: this.listeningPort,
        baseUrl: this.baseUrl,
        wsUrl: this.wsUrl
      }
    }

    const internal = await this.hubServer.start()
    this.internalPort = internal.port

    return new Promise((resolve, reject) => {
      const handler = (req: IncomingMessage, res: ServerResponse) => {
        void this.route(req, res)
      }
      const server: HttpServer | HttpsServer = this.tls
        ? createHttpsServer(
            {
              key: this.tls.key,
              cert: this.tls.cert,
              ...(this.tls.ca ? { ca: this.tls.ca } : {}),
              minVersion: 'TLSv1.3'
            },
            handler
          )
        : createHttpServer(handler)

      server.on('upgrade', (req, socket, head) => {
        this.handleUpgrade(req, socket, head)
      })

      server.once('error', async (err) => {
        await this.hubServer.stop()
        this.internalPort = null
        reject(err)
      })

      server.listen(this.requestedPort, this.host, () => {
        const addr = server.address()
        const port = typeof addr === 'object' && addr ? addr.port : this.requestedPort
        this.server = server
        this.listeningPort = port
        resolve({ host: this.host, port, baseUrl: this.baseUrl, wsUrl: this.wsUrl })
      })
    })
  }

  async stop(): Promise<void> {
    for (const sock of [...this.openUpgradeSockets]) {
      sock.destroy()
    }
    this.openUpgradeSockets.clear()
    this.activeWsCountByDevice.clear()

    const server = this.server
    this.server = null
    this.listeningPort = null

    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    }
    this.internalPort = null
    await this.hubServer.stop()
  }

  private getClientIp(req: IncomingMessage): string {
    const remote = req.socket?.remoteAddress ?? 'unknown'
    // Only honor X-Forwarded-For from loopback reverse proxy (e.g., 127.0.0.1:18842).
    if (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') {
      const fwd = req.headers['x-forwarded-for']
      if (typeof fwd === 'string' && fwd.trim()) {
        const first = fwd.split(',')[0]?.trim()
        if (first) return first
      }
    }
    return remote
  }

  private enforcePreAuthRateLimit(req: IncomingMessage): void {
    const ip = this.getClientIp(req)
    try {
      this.preAuthLimiter.consume(`auth-pre:${ip}`)
    } catch (error) {
      if (error instanceof HubError && error.code === 'RATE_LIMITED') {
        this.store.recordAudit({
          action: 'rate_limited',
          outcome: 'deny',
          resourceKind: 'device',
          reasonCode: 'RATE_LIMITED'
        })
      }
      throw error
    }
  }

  private enforceReplayProtection(req: IncomingMessage, scopeKey: string): void {
    const rawTs = req.headers['x-hub-timestamp']
    const rawNonce = req.headers['x-hub-nonce']
    const hasEither = rawTs !== undefined || rawNonce !== undefined
    if (!this.requireReplayHeaders && !hasEither) return

    const ts = typeof rawTs === 'string' ? Number(rawTs) : Number.NaN
    const nonce = typeof rawNonce === 'string' ? rawNonce.trim() : ''
    try {
      this.userStore.verifyAndConsumeAuthNonce(scopeKey, ts, nonce)
    } catch (error) {
      if (error instanceof HubError && error.code === 'REPLAY_DETECTED') {
        this.store.recordAudit({
          action: 'replay.blocked',
          outcome: 'deny',
          resourceKind: 'envelope',
          reasonCode: 'REPLAY_DETECTED'
        })
      }
      throw error
    }
  }

  private authenticate(req: IncomingMessage, requiredScope: DeviceScope): DeviceGrantView {
    const token = parseBearerToken(req)
    return this.store.authenticateDeviceToken(token, requiredScope)
  }

  private isDeviceWsConnected(deviceId: string, tenantId: string): boolean {
    return (
      (this.activeWsCountByDevice.get(deviceId) ?? 0) > 0 ||
      this.store.hasActiveStreamForDevice(deviceId, tenantId)
    )
  }

  private classifyOwnerDevices(
    current: DeviceGrantView,
    nowMs: number,
    includeArchived: boolean
  ): {
    allClassified: ManagedDeviceListItem[]
    visiblePool: ManagedDeviceListItem[]
    counts: ManagedDeviceStatusCounts
  } {
    const raw = this.store.listDevices(current.ownerId, current.tenantId)
    const allClassified: ManagedDeviceListItem[] = raw.map((d) => {
      const isCurrent = d.deviceId === current.deviceId
      const archived = d.archivedAtMs !== undefined
      const isRevoked = d.revokedAtMs !== undefined
      const tokenStatus: ManagedDeviceListItem['tokenStatus'] = isRevoked
        ? 'revoked'
        : nowMs >= d.accessExpiresAtMs
          ? 'access_expired'
          : 'active'
      const hasActiveWs = !isRevoked && this.isDeviceWsConnected(d.deviceId, d.tenantId)
      const heartbeatFresh =
        !isRevoked &&
        tokenStatus === 'active' &&
        nowMs - d.lastSeenAtMs <= this.onlineHeartbeatWindowMs

      let status: ManagedDeviceStatus
      if (isRevoked) {
        status = 'revoked'
      } else if (isCurrent) {
        status = 'current'
      } else if (hasActiveWs || heartbeatFresh) {
        status = 'online'
      } else {
        status = 'offline'
      }

      return {
        ...d,
        isCurrent,
        status,
        tokenStatus,
        hasActiveWs,
        online: status === 'current' || status === 'online',
        archived
      }
    })

    const archivedCount = allClassified.filter((d) => d.archived).length
    const visiblePool = includeArchived
      ? allClassified
      : allClassified.filter((d) => !d.archived)

    const counts: ManagedDeviceStatusCounts = {
      all: visiblePool.length,
      current: 0,
      online: 0,
      offline: 0,
      revoked: 0,
      archived: archivedCount
    }
    for (const dev of visiblePool) {
      counts[dev.status] += 1
    }
    return { allClassified, visiblePool, counts }
  }

  private buildSessionResponse(
    user: HubUserView | null,
    issued: IssuedDeviceCredentials
  ): Record<string, unknown> {
    const handshake = this.getHandshakeInfo()
    return {
      ok: true,
      ...(user ? { user } : {}),
      device: issued.device,
      accessToken: issued.accessToken,
      refreshToken: issued.refreshToken,
      signingKeyBase64Url: issued.signingKeyBase64Url,
      credential: issued.credential,
      hubId: handshake.hubId,
      protocolVersion: handshake.protocolVersion,
      minClientVersion: handshake.minClientVersion,
      serverTimeMs: handshake.serverTimeMs,
      wsPath: handshake.wsPath,
      handshake
    }
  }

  private buildGatewayHealthPayload(req?: IncomingMessage, url?: URL): Record<string, unknown> {
    const clientVersion =
      url?.searchParams.get('clientVersion')?.trim() ||
      (typeof req?.headers['x-client-version'] === 'string'
        ? req.headers['x-client-version'].trim()
        : undefined)
    const baseHealth = this.hubServer.getHealthPayload(clientVersion)
    return {
      ...baseHealth,
      ...(this.buildCommit ? { buildCommit: this.buildCommit } : {}),
      deploymentMode: this.deploymentMode,
      tlsEnabled: Boolean(this.tls),
      replayProtection: this.requireReplayHeaders,
      auth: {
        enabled: true,
        protocol: 'botark-user-auth/1.0',
        selfRegistrationEnabled: this.allowSelfRegistration,
        endpoints: [...USER_AUTH_ENDPOINTS]
      },
      stats: {
        ...this.store.getStats(),
        ...this.userStore.getStats(),
        activeWsConnections: this.hubServer.activeWsConnectionCount
      }
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = (req.method ?? 'GET').toUpperCase()
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = url.pathname

      // Strict loopback + explicit allowlist Origin handling (never `*`).
      const rawOrigin = req.headers['origin']
      const allowedOrigin = resolveAllowedCorsOrigin(rawOrigin, this.allowedOrigins)
      if (allowedOrigin) {
        res.setHeader('Access-Control-Allow-Origin', allowedOrigin)
        res.setHeader('Vary', 'Origin')
      }

      this.enforcePreAuthRateLimit(req)
      assertNoUrlQueryToken(url.searchParams)

      if (method === 'OPTIONS') {
        if (!allowedOrigin) {
          sendJson(res, 403, {
            ok: false,
            code: 'FORBIDDEN',
            message: 'Origin not allowed by Hub CORS policy'
          })
          return
        }
        res.writeHead(204, {
          'Access-Control-Allow-Origin': allowedOrigin,
          Vary: 'Origin',
          'Access-Control-Allow-Methods': CORS_ALLOWED_METHODS,
          'Access-Control-Allow-Headers': CORS_ALLOWED_HEADERS,
          'Access-Control-Max-Age': '600',
          'Cache-Control': 'no-store'
        })
        res.end()
        return
      }

      if (method === 'GET' && (pathname === '/health' || pathname === '/api/hub/v1/health')) {
        sendJson(res, 200, this.buildGatewayHealthPayload(req, url))
        return
      }

      if (pathname.startsWith('/api/hub/v1/auth/')) {
        await this.routeAuth(method, pathname, url, req, res)
        return
      }

      this.proxyHttpToInternalHub(req, res)
    } catch (error) {
      this.handleError(res, error)
    }
  }

  private async routeAuth(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    if (method === 'POST' && pathname === '/api/hub/v1/auth/register') {
      if (!this.allowSelfRegistration) {
        const bearer = parseBearerToken(req)
        if (!safeEqualString(bearer, this.bootstrapToken)) {
          throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
        }
      }
      this.enforceReplayProtection(req, 'auth:register')
      const body = await readJsonBody(req)
      assertNoAuthPayloadSecrets(body)
      const user = this.userStore.createUser({
        userId: typeof body['userId'] === 'string' ? body['userId'] : undefined,
        username: String(body['username'] ?? ''),
        password: String(body['password'] ?? ''),
        displayName: typeof body['displayName'] === 'string' ? body['displayName'] : undefined,
        tenantId: typeof body['tenantId'] === 'string' ? body['tenantId'] : undefined,
        accountId: typeof body['accountId'] === 'string' ? body['accountId'] : undefined,
        role: body['role'] === 'admin' && !this.allowSelfRegistration ? 'admin' : 'user'
      })
      sendJson(res, 201, { ok: true, user })
      return
    }

    if (method === 'POST' && pathname === '/api/hub/v1/auth/login') {
      this.enforceReplayProtection(req, 'auth:login')
      const body = await readJsonBody(req)
      assertNoAuthPayloadSecrets(body)

      const username = normalizeUsername(String(body['username'] ?? ''))
      const password = String(body['password'] ?? '')
      const tenantId = typeof body['tenantId'] === 'string' ? body['tenantId'] : undefined
      const clientIp = this.getClientIp(req)
      const failKey = `login-fail:${clientIp}:${normalizeTenant(tenantId)}:${username || '_'}`

      try {
        this.loginFailureTracker.assertNotBlocked(failKey)
      } catch (limitErr) {
        this.store.recordAudit({
          action: 'rate_limited',
          outcome: 'deny',
          tenantId: normalizeTenant(tenantId),
          resourceKind: 'device',
          reasonCode: 'RATE_LIMITED'
        })
        throw limitErr
      }

      let authResult: AuthenticateUserResult
      try {
        authResult = this.userStore.authenticatePassword(username, password, tenantId)
      } catch (error) {
        if (error instanceof HubError && error.status === 401) {
          this.loginFailureTracker.recordFailure(failKey)
          this.store.recordAudit({
            action: 'auth.failed',
            outcome: 'deny',
            tenantId: normalizeTenant(tenantId),
            resourceKind: 'device',
            reasonCode: 'UNAUTHORIZED'
          })
        }
        throw error
      }
      this.loginFailureTracker.clear(failKey)

      const deviceName =
        typeof body['deviceName'] === 'string' && body['deviceName'].trim()
          ? body['deviceName'].trim()
          : `${normalizePlatform(body['platform'])}-client`
      const platform = normalizePlatform(body['platform'])
      const peerId = typeof body['peerId'] === 'string' && body['peerId'].trim() ? body['peerId'].trim() : undefined
      const scopes = resolveRequestedScopes(body['requestedScopes'])

      const issued = this.store.registerDevice({
        tenantId: authResult.user.tenantId,
        accountId: authResult.user.accountId,
        ownerId: authResult.user.userId,
        deviceName,
        platform,
        ...(peerId ? { boundPeerId: peerId } : {}),
        scopes
      })

      sendJson(res, 200, this.buildSessionResponse(authResult.user, issued))
      return
    }

    if (method === 'POST' && pathname === '/api/hub/v1/auth/refresh') {
      this.enforceReplayProtection(req, 'auth:refresh')
      const body = await readJsonBody(req)
      assertNoAuthPayloadSecrets(body, { allowRefreshTokenKey: true })
      const refreshed = this.store.refreshDeviceSession(String(body['refreshToken'] ?? ''), {
        deviceId: typeof body['deviceId'] === 'string' ? body['deviceId'] : undefined,
        publicKeyFingerprint:
          typeof body['publicKeyFingerprint'] === 'string' ? body['publicKeyFingerprint'] : undefined
      })
      const user = this.userStore.getUserById(refreshed.device.ownerId, refreshed.device.tenantId)
      sendJson(res, 200, this.buildSessionResponse(user, refreshed))
      return
    }

    if (method === 'GET' && pathname === '/api/hub/v1/auth/me') {
      const device = this.authenticate(req, 'sync:read')
      const user = this.userStore.getUserById(device.ownerId, device.tenantId)
      if (user && user.disabled) {
        throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
      }
      const handshake = this.getHandshakeInfo()
      sendJson(res, 200, {
        ok: true,
        user,
        currentDevice: device,
        hubId: handshake.hubId,
        protocolVersion: handshake.protocolVersion,
        minClientVersion: handshake.minClientVersion,
        serverTimeMs: handshake.serverTimeMs,
        wsPath: handshake.wsPath
      })
      return
    }

    if (method === 'GET' && pathname === '/api/hub/v1/auth/devices') {
      const current = this.authenticate(req, 'sync:read')
      const nowMs = this.now()
      const statusParam = (url.searchParams.get('status') ?? 'all').trim().toLowerCase()
      const allowedStatusFilters = new Set(['all', 'current', 'online', 'offline', 'revoked'])
      if (!allowedStatusFilters.has(statusParam)) {
        throw new HubError(
          'INVALID_INPUT',
          `Invalid status filter "${statusParam}" (expected all|current|online|offline|revoked)`,
          400
        )
      }
      const queryText = (url.searchParams.get('q') ?? '').trim().toLowerCase()
      const includeArchivedRaw = (url.searchParams.get('includeArchived') ?? 'false')
        .trim()
        .toLowerCase()
      const includeArchived = includeArchivedRaw === 'true' || includeArchivedRaw === '1'

      const rawLimit = url.searchParams.get('limit')
      const rawOffset = url.searchParams.get('offset')
      const parsedLimit = rawLimit !== null && rawLimit !== '' ? Number(rawLimit) : DEFAULT_DEVICES_PAGE_LIMIT
      const parsedOffset = rawOffset !== null && rawOffset !== '' ? Number(rawOffset) : 0
      if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
        throw new HubError('INVALID_INPUT', 'limit must be a positive integer', 400)
      }
      if (!Number.isFinite(parsedOffset) || parsedOffset < 0) {
        throw new HubError('INVALID_INPUT', 'offset must be a non-negative integer', 400)
      }
      const limit = Math.min(MAX_DEVICES_PAGE_LIMIT, Math.floor(parsedLimit))
      const offset = Math.floor(parsedOffset)

      const { visiblePool, counts } = this.classifyOwnerDevices(current, nowMs, includeArchived)

      const statusRank: Record<ManagedDeviceStatus, number> = {
        current: 0,
        online: 1,
        offline: 2,
        revoked: 3
      }

      const filtered = visiblePool
        .filter((d) => {
          if (statusParam !== 'all' && d.status !== statusParam) return false
          if (queryText) {
            const hay = `${d.deviceId} ${d.deviceName} ${d.platform}`.toLowerCase()
            if (!hay.includes(queryText)) return false
          }
          return true
        })
        .sort((a, b) => {
          if (statusRank[a.status] !== statusRank[b.status]) {
            return statusRank[a.status] - statusRank[b.status]
          }
          if (a.hasActiveWs !== b.hasActiveWs) return a.hasActiveWs ? -1 : 1
          if (a.archived !== b.archived) return a.archived ? 1 : -1
          return (b.lastSeenAtMs ?? 0) - (a.lastSeenAtMs ?? 0)
        })

      const page = filtered.slice(offset, offset + limit)
      sendJson(res, 200, {
        ok: true,
        currentDeviceId: current.deviceId,
        totalCount: filtered.length,
        filteredCount: filtered.length,
        unfilteredTotalCount: visiblePool.length,
        counts,
        limit,
        offset,
        hasMore: offset + page.length < filtered.length,
        includeArchived,
        auditEntryCount: this.store.getAuditEntryCount({ tenantId: current.tenantId }),
        devices: page
      })
      return
    }

    if (method === 'POST' && pathname === '/api/hub/v1/auth/devices/archive-revoked') {
      const current = this.authenticate(req, 'device:manage')
      this.enforceReplayProtection(req, `auth-dev:${current.deviceId}`)
      const result = this.store.archiveAllRevokedDevices(
        current.ownerId,
        current.deviceId,
        current.tenantId
      )
      const { counts } = this.classifyOwnerDevices(current, this.now(), false)
      sendJson(res, 200, {
        ok: true,
        archivedCount: result.archivedCount,
        archivedDeviceIds: result.archivedDeviceIds,
        auditEntryCount: result.auditEntryCount,
        counts
      })
      return
    }

    const archiveSingleMatch = /^\/api\/hub\/v1\/auth\/devices\/([^/]+)\/archive$/.exec(pathname)
    if (method === 'POST' && archiveSingleMatch) {
      const current = this.authenticate(req, 'device:manage')
      this.enforceReplayProtection(req, `auth-dev:${current.deviceId}`)
      const targetDeviceId = decodeSegment(archiveSingleMatch[1]!)
      const archived = this.store.archiveRevokedDevice(
        current.ownerId,
        targetDeviceId,
        current.deviceId,
        current.tenantId
      )
      const { counts } = this.classifyOwnerDevices(current, this.now(), false)
      sendJson(res, 200, {
        ok: true,
        device: archived,
        auditEntryCount: this.store.getAuditEntryCount({ tenantId: current.tenantId }),
        counts
      })
      return
    }

    const revokePostMatch = /^\/api\/hub\/v1\/auth\/devices\/([^/]+)\/revoke$/.exec(pathname)
    const revokeDeleteMatch = /^\/api\/hub\/v1\/auth\/devices\/([^/]+)$/.exec(pathname)
    if ((method === 'POST' && revokePostMatch) || (method === 'DELETE' && revokeDeleteMatch)) {
      const current = this.authenticate(req, 'device:manage')
      this.enforceReplayProtection(req, `auth-dev:${current.deviceId}`)
      const body = method === 'POST' ? await readJsonBody(req) : {}
      const targetDeviceId = decodeSegment((revokePostMatch ?? revokeDeleteMatch)![1]!)
      const forbidSelf = body['forbidSelf'] !== false
      if (forbidSelf && targetDeviceId === current.deviceId) {
        this.store.recordAudit({
          action: 'acl.denied',
          outcome: 'deny',
          tenantId: current.tenantId,
          actorId: current.ownerId,
          deviceId: current.deviceId,
          resourceKind: 'device',
          resourceId: targetDeviceId,
          reasonCode: 'FORBIDDEN'
        })
        sendJson(res, 400, {
          ok: false,
          code: 'CANNOT_REVOKE_CURRENT_DEVICE',
          message:
            '不能通过远程设备管理接口撤销当前会话设备，请改用退出登录（POST /api/hub/v1/auth/logout）流程。'
        })
        return
      }
      const revoked = this.store.revokeDevice(
        current.ownerId,
        targetDeviceId,
        current.deviceId,
        current.tenantId
      )
      sendJson(res, 200, { ok: true, device: revoked })
      return
    }

    if (method === 'POST' && pathname === '/api/hub/v1/auth/logout') {
      const current = this.authenticate(req, 'sync:read')
      this.enforceReplayProtection(req, `auth-dev:${current.deviceId}`)
      const revoked = this.store.revokeDevice(
        current.ownerId,
        current.deviceId,
        current.deviceId,
        current.tenantId
      )
      sendJson(res, 200, { ok: true, loggedOut: true, device: revoked })
      return
    }

    sendJson(res, 404, {
      ok: false,
      code: 'NOT_FOUND',
      message: `Unknown auth route: ${method} ${pathname}`
    })
  }

  private proxyHttpToInternalHub(req: IncomingMessage, res: ServerResponse): void {
    if (this.internalPort === null) {
      sendJson(res, 503, { ok: false, code: 'INTERNAL_ERROR', message: 'Internal Hub not ready' })
      return
    }
    const headers: Record<string, string | string[] | undefined> = {
      ...req.headers,
      host: `127.0.0.1:${this.internalPort}`
    }
    const proxyReq = httpRequest(
      {
        hostname: '127.0.0.1',
        port: this.internalPort,
        method: req.method,
        path: req.url,
        headers,
        agent: false
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers)
        proxyRes.pipe(res)
      }
    )

    proxyReq.on('error', () => {
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, code: 'INTERNAL_ERROR', message: 'Upstream Hub unavailable' })
      } else {
        res.end()
      }
    })
    req.pipe(proxyReq)
  }

  private handleUpgrade(req: IncomingMessage, clientSocket: Duplex, head: Buffer): void {
    try {
      this.enforcePreAuthRateLimit(req)
      const rawOrigin = req.headers['origin']
      if (rawOrigin !== undefined) {
        const allowedOrigin = resolveAllowedCorsOrigin(rawOrigin, this.allowedOrigins)
        if (!allowedOrigin) {
          writeHttpUpgradeRejection(clientSocket, 403, 'Forbidden', {
            ok: false,
            code: 'FORBIDDEN',
            message: 'WebSocket Origin not allowed by Hub CORS policy'
          })
          return
        }
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      assertNoUrlQueryToken(url.searchParams)

      if (url.pathname !== '/api/hub/v1/ws' && url.pathname !== '/ws/hub/v1') {
        writeHttpUpgradeRejection(clientSocket, 404, 'Not Found', {
          ok: false,
          code: 'NOT_FOUND',
          message: `Unknown WebSocket route: ${url.pathname}`
        })
        return
      }

      if (this.internalPort === null) {
        writeHttpUpgradeRejection(clientSocket, 503, 'Service Unavailable', {
          ok: false,
          code: 'INTERNAL_ERROR',
          message: 'Internal Hub not ready'
        })
        return
      }

      const targetPath = `/api/hub/v1/ws${url.search}`
      const peekedDeviceId = this.store.peekDeviceIdFromWsHeaders({
        authorization:
          typeof req.headers['authorization'] === 'string'
            ? req.headers['authorization']
            : undefined,
        wsTicket:
          typeof req.headers['x-hub-ws-ticket'] === 'string'
            ? req.headers['x-hub-ws-ticket']
            : undefined,
        wsProtocol:
          typeof req.headers['sec-websocket-protocol'] === 'string'
            ? req.headers['sec-websocket-protocol']
            : undefined
      })
      const upstream = netConnect(this.internalPort, '127.0.0.1')
      this.openUpgradeSockets.add(upstream)
      this.openUpgradeSockets.add(clientSocket)

      let wsCountAcquired = false
      const releaseWsCount = () => {
        if (!wsCountAcquired || !peekedDeviceId) return
        wsCountAcquired = false
        const cur = this.activeWsCountByDevice.get(peekedDeviceId) ?? 0
        if (cur <= 1) {
          this.activeWsCountByDevice.delete(peekedDeviceId)
        } else {
          this.activeWsCountByDevice.set(peekedDeviceId, cur - 1)
        }
      }

      let upstreamConnected = false
      upstream.once('connect', () => {
        upstreamConnected = true
        if (peekedDeviceId) {
          wsCountAcquired = true
          this.activeWsCountByDevice.set(
            peekedDeviceId,
            (this.activeWsCountByDevice.get(peekedDeviceId) ?? 0) + 1
          )
        }
        const headerLines: string[] = [`GET ${targetPath} HTTP/1.1`]
        const raw = req.rawHeaders
        let sawHost = false
        for (let i = 0; i < raw.length; i += 2) {
          const name = raw[i]!
          const value = raw[i + 1] ?? ''
          if (name.toLowerCase() === 'host') {
            headerLines.push(`Host: 127.0.0.1:${this.internalPort}`)
            sawHost = true
          } else {
            headerLines.push(`${name}: ${value}`)
          }
        }
        if (!sawHost) {
          headerLines.push(`Host: 127.0.0.1:${this.internalPort}`)
        }
        upstream.write(`${headerLines.join('\r\n')}\r\n\r\n`)
        if (head.length > 0) {
          upstream.write(head)
        }
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })

      upstream.on('error', () => {
        releaseWsCount()
        this.openUpgradeSockets.delete(upstream)
        if (!upstreamConnected && !clientSocket.destroyed) {
          writeHttpUpgradeRejection(clientSocket, 502, 'Bad Gateway', {
            ok: false,
            code: 'INTERNAL_ERROR',
            message: 'Upstream Hub WebSocket unavailable'
          })
          return
        }
        if (!clientSocket.destroyed) clientSocket.destroy()
      })
      clientSocket.on('error', () => {
        releaseWsCount()
        this.openUpgradeSockets.delete(clientSocket)
        if (!upstream.destroyed) upstream.destroy()
      })
      upstream.on('close', () => {
        releaseWsCount()
        this.openUpgradeSockets.delete(upstream)
        if (!clientSocket.destroyed) clientSocket.destroy()
      })
      clientSocket.on('close', () => {
        releaseWsCount()
        this.openUpgradeSockets.delete(clientSocket)
        if (!upstream.destroyed) upstream.destroy()
      })
    } catch (error) {
      if (error instanceof HubError) {
        const statusText =
          error.status === 429 ? 'Too Many Requests' : error.status === 403 ? 'Forbidden' : 'Unauthorized'
        writeHttpUpgradeRejection(clientSocket, error.status, statusText, {
          ok: false,
          code: error.code,
          message: error.message
        })
        return
      }
      writeHttpUpgradeRejection(clientSocket, 500, 'Internal Server Error', {
        ok: false,
        code: 'INTERNAL_ERROR',
        message: 'Unexpected WebSocket proxy error'
      })
    }
  }

  private handleError(res: ServerResponse, error: unknown): void {
    if (res.headersSent) {
      res.end()
      return
    }
    if (error instanceof HubError) {
      if (error.status === 401 && error.code !== 'URL_TOKEN_FORBIDDEN') {
        sendJson(res, 401, {
          ok: false,
          code: 'UNAUTHORIZED',
          message: 'Authentication failed'
        })
        return
      }
      sendJson(res, error.status, {
        ok: false,
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {})
      })
      return
    }
    sendJson(res, 500, {
      ok: false,
      code: 'INTERNAL_ERROR',
      message: 'Unexpected Hub auth error'
    })
  }
}
