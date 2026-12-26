/**
 * Hub Sync Security Primitives (Overview rev 6 + RHEA-622 release-blocker gate).
 *
 * Implements testable, lightweight, zero-dependency security controls:
 * 1. Pluggable storage abstraction (`HubStorageBackend`: in-memory & atomic `0600`
 *    file storage with optional AES-256-GCM at-rest encryption; no SQL DB lock-in).
 * 2. Cryptographic HMAC-SHA256 signing & verification for `SignedSyncEnvelope`
 *    and principal/scope-bound opaque sync cursors (prevents cursor forging &
 *    hidden-event-count side channels).
 * 3. Anti-replay nonce + timestamp window guard (`ReplayGuard`).
 * 4. Sliding-window rate limiter (`RateLimiter`) for pairing, auth & writes.
 * 5. Allowlisted, redacted security audit log (`SecurityAuditEntry`) — never
 *    records raw tokens, cookies, message bodies, or untrusted action strings.
 * 6. Loopback / TLS fail-closed transport guard (`assertSafeBindPolicy`) +
 *    URL query token prohibition (`assertNoUrlQueryToken`, RFC 6750 §2.3).
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { HubError, type SignedSyncEnvelope } from './contract.ts'
import { redactSecretsInText } from './secretGuard.ts'

// ---------------------------------------------------------------------------
// 1. Storage Abstraction (In-Memory + Optional AES-256-GCM Encrypted File)
// ---------------------------------------------------------------------------

export interface HubStorageBackend<TDoc> {
  load(): TDoc | null
  save(doc: TDoc): void
}

export class InMemoryHubStorage<TDoc> implements HubStorageBackend<TDoc> {
  private snapshot: TDoc | null = null

  load(): TDoc | null {
    return this.snapshot ? structuredClone(this.snapshot) : null
  }

  save(doc: TDoc): void {
    this.snapshot = structuredClone(doc)
  }
}

interface EncryptedEnvelopeV1 {
  format: 'botark-hub-enc-v1'
  cipher: 'AES-256-GCM'
  /** Standard base64 of `[12-byte IV][ciphertext][16-byte authTag]`. */
  payload: string
}

export function generateMasterKeyBase64Url(): string {
  return randomBytes(32).toString('base64url')
}

function decodeMasterKey(keyBase64Url: string): Buffer {
  const buf = Buffer.from(keyBase64Url.trim(), 'base64url')
  if (buf.length !== 32) {
    throw new HubError('INVALID_INPUT', `At-rest encryption key must be 32 bytes (got ${buf.length})`, 500)
  }
  return buf
}

export function encryptAtRest(plaintext: string, keyBase64Url: string): string {
  const key = decodeMasterKey(keyBase64Url)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const envelope: EncryptedEnvelopeV1 = {
    format: 'botark-hub-enc-v1',
    cipher: 'AES-256-GCM',
    payload: Buffer.concat([iv, ciphertext, tag]).toString('base64')
  }
  return JSON.stringify(envelope, null, 2)
}

export function decryptAtRest(rawJson: string, keyBase64Url: string): string {
  const key = decodeMasterKey(keyBase64Url)
  const parsed = JSON.parse(rawJson) as Partial<EncryptedEnvelopeV1>
  if (parsed?.format !== 'botark-hub-enc-v1' || parsed.cipher !== 'AES-256-GCM' || typeof parsed.payload !== 'string') {
    throw new HubError('INVALID_INPUT', 'Invalid encrypted Hub storage envelope', 500)
  }
  const combined = Buffer.from(parsed.payload, 'base64')
  if (combined.length < 28) {
    throw new HubError('INVALID_INPUT', 'Truncated encrypted Hub storage payload', 500)
  }
  const iv = combined.subarray(0, 12)
  const tag = combined.subarray(combined.length - 16)
  const ciphertext = combined.subarray(12, combined.length - 16)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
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

export interface FileHubStorageOptions {
  filePath: string
  encryptionKeyBase64Url?: string
}

export class FileHubStorage<TDoc> implements HubStorageBackend<TDoc> {
  private readonly filePath: string
  private readonly encryptionKeyBase64Url: string | undefined

  constructor(options: FileHubStorageOptions) {
    this.filePath = options.filePath
    this.encryptionKeyBase64Url = options.encryptionKeyBase64Url
  }

  load(): TDoc | null {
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
    const text = this.encryptionKeyBase64Url ? decryptAtRest(raw, this.encryptionKeyBase64Url) : raw
    return JSON.parse(text) as TDoc
  }

  save(doc: TDoc): void {
    const plaintext = JSON.stringify(doc, null, 2)
    const serialized = this.encryptionKeyBase64Url
      ? encryptAtRest(plaintext, this.encryptionKeyBase64Url)
      : plaintext
    writeTextAtomic0600(this.filePath, serialized)
  }
}

// ---------------------------------------------------------------------------
// 2. Cryptographic HMAC Signing (SignedSyncEnvelope & Principal-Bound Cursors)
// ---------------------------------------------------------------------------

function safeEqualText(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function canonicalSyncEnvelopeString(envelope: Omit<SignedSyncEnvelope, 'hmacSignature'>): string {
  return JSON.stringify([
    envelope.envelopeId,
    envelope.tenantId,
    envelope.accountId,
    envelope.deviceId,
    envelope.sessionId,
    envelope.nonce,
    envelope.clientSeq,
    envelope.sentAtMs,
    envelope.resourceType,
    envelope.resourceId,
    envelope.action,
    envelope.payloadHash
  ])
}

export function signSyncEnvelope(
  envelope: Omit<SignedSyncEnvelope, 'hmacSignature'>,
  signingKeyBase64Url: string
): SignedSyncEnvelope {
  const key = Buffer.from(signingKeyBase64Url, 'base64url')
  const hmacSignature = createHmac('sha256', key)
    .update(canonicalSyncEnvelopeString(envelope), 'utf8')
    .digest('hex')
  return { ...envelope, hmacSignature }
}

export function verifySyncEnvelopeSignature(
  envelope: SignedSyncEnvelope,
  signingKeyBase64Url: string
): boolean {
  if (!envelope.hmacSignature || typeof envelope.hmacSignature !== 'string') return false
  const { hmacSignature, ...unsigned } = envelope
  const key = Buffer.from(signingKeyBase64Url, 'base64url')
  const expected = createHmac('sha256', key)
    .update(canonicalSyncEnvelopeString(unsigned), 'utf8')
    .digest('hex')
  return safeEqualText(hmacSignature, expected)
}

export interface BoundCursorPayload {
  v: 1
  tenantId: string
  actorId: string
  deviceId: string
  /** Either `conv:<conversationId>` or `global`. */
  scope: string
  /** Monotonic per-principal visible event count (never reveals hidden event count). */
  visiblePos: number
  /** Internal Hub sequence watermark (encrypted/sealed inside HMAC-protected opaque token). */
  internalSeq: number
}

export function sealBoundCursor(payload: BoundCursorPayload, cursorSecret: Buffer): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const mac = createHmac('sha256', cursorSecret).update(encoded, 'utf8').digest('base64url')
  return `cur_${encoded}.${mac}`
}

export function unsealBoundCursor(
  opaqueCursor: string,
  expected: { tenantId: string; actorId: string; deviceId: string; scope: string },
  cursorSecret: Buffer
): BoundCursorPayload {
  if (typeof opaqueCursor !== 'string' || !opaqueCursor.startsWith('cur_')) {
    throw new HubError('INVALID_CURSOR', 'Malformed opaque sync cursor', 400)
  }
  const dot = opaqueCursor.indexOf('.')
  if (dot <= 4) {
    throw new HubError('INVALID_CURSOR', 'Malformed opaque sync cursor', 400)
  }
  const encoded = opaqueCursor.slice(4, dot)
  const mac = opaqueCursor.slice(dot + 1)
  const expectedMac = createHmac('sha256', cursorSecret).update(encoded, 'utf8').digest('base64url')
  if (!safeEqualText(mac, expectedMac)) {
    throw new HubError('INVALID_CURSOR', 'Sync cursor signature verification failed', 403)
  }
  let parsed: Partial<BoundCursorPayload>
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<BoundCursorPayload>
  } catch {
    throw new HubError('INVALID_CURSOR', 'Corrupt opaque sync cursor payload', 400)
  }
  if (
    parsed.v !== 1 ||
    parsed.tenantId !== expected.tenantId ||
    parsed.actorId !== expected.actorId ||
    parsed.deviceId !== expected.deviceId ||
    parsed.scope !== expected.scope ||
    !Number.isSafeInteger(parsed.internalSeq) ||
    (parsed.internalSeq ?? -1) < 0 ||
    !Number.isSafeInteger(parsed.visiblePos) ||
    (parsed.visiblePos ?? -1) < 0
  ) {
    throw new HubError(
      'INVALID_CURSOR',
      'Sync cursor does not match caller principal, device, tenant, or scope',
      403
    )
  }
  return parsed as BoundCursorPayload
}

// ---------------------------------------------------------------------------
// 3. Anti-Replay Guard (Bounded Timestamp Window + Seen Nonce Cache)
// ---------------------------------------------------------------------------

const NONCE_RE = /^[A-Za-z0-9._:-]{8,128}$/

export interface ReplayGuardOptions {
  maxClockSkewMs?: number
  maxEntries?: number
  now?: () => number
}

export class ReplayGuard {
  private readonly maxClockSkewMs: number
  private readonly maxEntries: number
  private readonly now: () => number
  private readonly seen = new Map<string, number>()

  constructor(options: ReplayGuardOptions = {}) {
    this.maxClockSkewMs = options.maxClockSkewMs ?? 5 * 60 * 1000
    this.maxEntries = options.maxEntries ?? 8192
    this.now = options.now ?? Date.now
  }

  private prune(nowMs: number): void {
    for (const [key, expiresAtMs] of this.seen) {
      if (expiresAtMs <= nowMs) this.seen.delete(key)
    }
    while (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next().value
      if (oldest === undefined) break
      this.seen.delete(oldest)
    }
  }

  verifyAndConsume(scopeKey: string, timestampMs: number, nonce: string): void {
    if (!Number.isFinite(timestampMs)) {
      throw new HubError('REPLAY_DETECTED', 'Invalid or missing request timestamp', 401)
    }
    if (!NONCE_RE.test(nonce)) {
      throw new HubError('REPLAY_DETECTED', 'Invalid or missing anti-replay nonce', 401)
    }
    const nowMs = this.now()
    if (Math.abs(nowMs - timestampMs) > this.maxClockSkewMs) {
      throw new HubError('REPLAY_DETECTED', 'Request timestamp is outside allowed replay window', 401, {
        maxClockSkewMs: this.maxClockSkewMs
      })
    }
    this.prune(nowMs)
    const composite = `${scopeKey}::${nonce}`
    if (this.seen.has(composite)) {
      throw new HubError('REPLAY_DETECTED', 'Duplicate request nonce rejected (replay detected)', 401)
    }
    this.seen.set(composite, nowMs + this.maxClockSkewMs * 2)
  }
}

// ---------------------------------------------------------------------------
// 4. Sliding-Window Rate Limiter
// ---------------------------------------------------------------------------

export interface RateLimiterOptions {
  maxRequests: number
  windowMs: number
  now?: () => number
}

export class RateLimiter {
  private readonly maxRequests: number
  private readonly windowMs: number
  private readonly now: () => number
  private readonly buckets = new Map<string, number[]>()

  constructor(options: RateLimiterOptions) {
    this.maxRequests = Math.max(1, Math.floor(options.maxRequests))
    this.windowMs = Math.max(1, Math.floor(options.windowMs))
    this.now = options.now ?? Date.now
  }

  consume(bucketKey: string): void {
    const nowMs = this.now()
    const cutoff = nowMs - this.windowMs
    const existing = this.buckets.get(bucketKey) ?? []
    const active = existing.filter((ts) => ts > cutoff)
    if (active.length >= this.maxRequests) {
      const retryAfterMs = Math.max(1, active[0]! + this.windowMs - nowMs)
      this.buckets.set(bucketKey, active)
      throw new HubError('RATE_LIMITED', 'Too many requests; rate limit exceeded', 429, {
        retryAfterMs,
        limit: this.maxRequests,
        windowMs: this.windowMs
      })
    }
    active.push(nowMs)
    this.buckets.set(bucketKey, active)
  }
}

// ---------------------------------------------------------------------------
// 5. Allowlisted, Redacted Security Audit Log
// ---------------------------------------------------------------------------

export const ALLOWED_AUDIT_ACTIONS = [
  'pairing.issued',
  'pairing.completed',
  'pairing.rejected',
  'auth.failed',
  'auth.expired',
  'auth.revoked',
  'session.refreshed',
  'session.replay_revoked',
  'device.revoked',
  'stream.closed',
  'envelope.verified',
  'envelope.rejected',
  'replay.blocked',
  'rate_limited',
  'acl.denied',
  'secret.blocked',
  'tool.authorized',
  'tool.denied',
  'attachment.authorized',
  'attachment.denied',
  'message.deleted',
  'unknown'
] as const

export type SecurityAuditAction = (typeof ALLOWED_AUDIT_ACTIONS)[number]

const ALLOWED_AUDIT_SET: ReadonlySet<string> = new Set(ALLOWED_AUDIT_ACTIONS)

export interface SecurityAuditEntry {
  auditId: string
  atMs: number
  action: SecurityAuditAction
  outcome: 'allow' | 'deny'
  tenantId?: string
  actorId?: string
  deviceId?: string
  conversationId?: string
  resourceId?: string
  reasonCode?: string
  /** Always passed through secret redaction; never stores raw tokens or message bodies. */
  summary: string
}

export function normalizeAuditAction(raw: string): SecurityAuditAction {
  return ALLOWED_AUDIT_SET.has(raw) ? (raw as SecurityAuditAction) : 'unknown'
}

export function sanitizeAuditSummary(raw: string): string {
  return redactSecretsInText(raw).text
    .replace(/\bhub(?:tok|acc|ref|pair)_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED:hub-token]')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 240)
}

// ---------------------------------------------------------------------------
// 6. Transport Safety Policy (TLS Fail-Closed + No URL Query Tokens)
// ---------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])
const FORBIDDEN_URL_TOKEN_PARAMS = ['token', 'access_token', 'auth', 'bearer', 'secret', 'api_key']

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase())
}

export interface HubTlsConfig {
  key: string | Buffer
  cert: string | Buffer
  ca?: string | Buffer
}

export function assertSafeBindPolicy(host: string, tls?: HubTlsConfig): void {
  if (!isLoopbackHost(host) && !tls) {
    throw new HubError(
      'TLS_REQUIRED',
      `Refusing to bind non-loopback host "${host}" without TLS (key + cert required)`,
      500,
      { host }
    )
  }
}

/**
 * Enforces RFC 6750 §2.3 & RHEA-622 release gate: bearer/session tokens MUST NEVER
 * travel in URL query parameters where proxies and access logs persist them.
 */
export function assertNoUrlQueryToken(searchParams: URLSearchParams): void {
  for (const param of FORBIDDEN_URL_TOKEN_PARAMS) {
    if (searchParams.has(param)) {
      throw new HubError(
        'URL_TOKEN_FORBIDDEN',
        `Credentials in URL query parameter "?${param}=" are forbidden; use Authorization header`,
        401
      )
    }
  }
}
