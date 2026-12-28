/**
 * Hub Sync Security Primitives & Three Minimal Storage Abstractions (RHEA-614).
 *
 * Adversarial-review-hardened controls (zero SQL/DB lock-in, zero external deps):
 * 1. Three orthogonal minimal storage abstractions:
 *    - `EventLogStore`: append-only event metadata, principal-scoped queries, compaction watermarks
 *    - `ErasableContentStore`: physically erasable content slots (`put`/`get`/`shred`) solving
 *      right-to-delete vs append-only event log tension
 *    - `SecurityStateStore`: durable devices, revocations, pairing tickets, seen nonces,
 *      idempotency ledger, resource grants, and strictly allowlisted structured audit log
 * 2. 64-wide sliding-window replay bitmap (`verifyAndAdvanceReplayWindow`) + durable time-window
 *    nonce dedup (`ReplayGuard`) — supports concurrent out-of-order mobile HTTP/2 requests!
 * 3. Cryptographic HMAC-SHA256 `SignedSyncEnvelope` + `deviceKeyFingerprint` verification &
 *    principal/scope-bound opaque sync cursors.
 * 4. Sliding-window `RateLimiter` (used pre-auth and per-device).
 * 5. Strictly allowlisted structured `SecurityAuditEntry` (ZERO free-form / truncated raw text!).
 * 6. Fail-closed TLS 1.3 non-loopback bind guard (`assertSafeBindPolicy`) & URL token ban.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  BotConversationCursor,
  DelegationResponse,
  DelegationTraceHop,
  TraceableSummaryEntry
} from '../../shared/hub/types.ts'
import {
  HubError,
  type DeviceCursorState,
  type DeviceGrantRecord,
  type HubAccountCollaborationPolicy,
  type HubAttachmentRecord,
  type HubBotDirectoryItem,
  type HubConversation,
  type HubDelegationRecord,
  type HubEvent,
  type HubExecutionNodeStatus,
  type HubMessageRecord,
  type MessageVisibility,
  type ReplayWindowState,
  type ResourcePermissionGrant,
  type SignedSyncEnvelope,
  type WorkspaceContactGrant
} from './contract.ts'

// ---------------------------------------------------------------------------
// 1. Atomic Encrypted / Plain File Primitives (AES-256-GCM `[12B IV][CT][16B Tag]`)
// ---------------------------------------------------------------------------

interface EncryptedEnvelopeV1 {
  format: 'botark-hub-enc-v1'
  cipher: 'AES-256-GCM'
  payload: string
}

export function generateMasterKeyBase64Url(): string {
  return randomBytes(32).toString('base64url')
}

export function computeKeyFingerprint(keyBase64Url: string): string {
  return createHash('sha256').update(keyBase64Url, 'utf8').digest('hex').slice(0, 16)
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

function loadJsonFile<T>(filePath: string, encryptionKeyBase64Url?: string): T | null {
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (process.platform !== 'win32') {
    try {
      chmodSync(filePath, 0o600)
    } catch {
      /* unsupported fs */
    }
  }
  const text = encryptionKeyBase64Url ? decryptAtRest(raw, encryptionKeyBase64Url) : raw
  return JSON.parse(text) as T
}

function saveJsonFile<T>(filePath: string, data: T, encryptionKeyBase64Url?: string): void {
  const plaintext = JSON.stringify(data, null, 2)
  const serialized = encryptionKeyBase64Url ? encryptAtRest(plaintext, encryptionKeyBase64Url) : plaintext
  writeTextAtomic0600(filePath, serialized)
}

// ---------------------------------------------------------------------------
// 2. Three Minimal Storage Abstractions (No SQL / Heavy DB Product Lock-In)
// ---------------------------------------------------------------------------

/** Persisted state for `EventLogStore` (metadata only — ZERO erasable message bodies). */
export interface PersistedDelegationIdempotencyEntry {
  requestId: string
  payloadFingerprint: string
  response: DelegationResponse
  cachedResult?: Record<string, unknown>
}

export interface PersistedDelegationGuardState {
  traceByCorrelation: Record<string, DelegationTraceHop[]>
  hopsByCorrelation: Record<string, number>
  idempotencyRecords: Record<string, PersistedDelegationIdempotencyEntry>
}

export interface PersistedDelegationApproval {
  approvalId: string
  tenantId: string
  accountId: string
  requestedByActorId: string
  sourceConversationId: string
  targetRouteKey: string
  callerRouteKey?: string
  instructionHash: string
  reasons: string[]
  status: 'pending' | 'approved' | 'rejected' | 'consumed'
  createdAtMs: number
  expiresAtMs: number
  decidedAtMs?: number
  decidedByActorId?: string
  consumedAtMs?: number
}

export interface PersistedHubRoomMemory {
  version: number
  conversationId: string
  coveredSeq: number
  foldedCount: number
  entries: TraceableSummaryEntry[]
  artifactRefs: Array<{
    ref: string
    kind: 'file' | 'url' | 'reference'
    authorId: string
    messageId: string
    seq: number
    visibility: MessageVisibility
  }>
  humanNotes?: string
  updatedAtMs: number
}

export interface EventLogSnapshot {
  schemaVersion: 1
  latestLogSeq: number
  minRetainedLogSeq: number
  conversations: HubConversation[]
  minRetainedSeqByConversation: Record<string, number>
  messagesByConversation: Record<string, HubMessageRecord[]>
  attachments: HubAttachmentRecord[]
  events: HubEvent[]
  cursors: DeviceCursorState[]
  accountPolicies?: HubAccountCollaborationPolicy[]
  bots?: HubBotDirectoryItem[]
  executionNodes?: HubExecutionNodeStatus[]
  delegations?: HubDelegationRecord[]
  workspaceGrants?: Array<WorkspaceContactGrant & { tenantId: string; revokedAtMs?: number }>
  delegationGuardState?: PersistedDelegationGuardState
  /** Per-Bot incremental context cursors keyed by `${tenantId}::${conversationId}::${botRouteKey}`. */
  botCursors?: Record<string, BotConversationCursor>
  /** Traceable Hub RoomMemory snapshots keyed by `${tenantId}::${conversationId}`. */
  roomMemories?: Record<string, PersistedHubRoomMemory>
}

export interface EventLogStore {
  load(): EventLogSnapshot | null
  save(snapshot: EventLogSnapshot): void
}

/**
 * Physically erasable content slot store (`ErasableContentStore`).
 * Decouples erasable message/attachment payloads from the append-only `EventLogStore`.
 */
export interface ErasableContentStore {
  get(slotId: string): string | null
  put(slotId: string, content: string): void
  /** Physically removes the slot content so shredded text never remains on disk. */
  shred(slotId: string): boolean
  has(slotId: string): boolean
}

export interface PersistedIdempotencyEntry {
  key: string
  payloadHash: string
  eventId: string
  response: unknown
  expiresAtMs: number
}

export interface PersistedPairingChallenge {
  challengeId: string
  tenantId: string
  accountId: string
  ownerId: string
  boundPeerId?: string
  tokenHash: string
  allowedScopes: DeviceGrantRecord['scopes']
  createdAtMs: number
  expiresAtMs: number
  consumedAtMs?: number
}

export interface PersistedNonceEntry {
  key: string
  expiresAtMs: number
}

export interface PersistedWsTicket {
  ticketId: string
  tenantId: string
  accountId: string
  ownerId: string
  deviceId: string
  tokenHash: string
  createdAtMs: number
  expiresAtMs: number
  consumedAtMs?: number
}

/** Persisted security state surviving restarts (devices, revocations, nonces, tickets, idempotency, audit). */
export interface SecurityStateSnapshot {
  schemaVersion: 1
  cursorSecretBase64Url: string
  devices: DeviceGrantRecord[]
  pairingChallenges: PersistedPairingChallenge[]
  wsTickets?: PersistedWsTicket[]
  resourceGrants: ResourcePermissionGrant[]
  idempotency: PersistedIdempotencyEntry[]
  seenNonces: PersistedNonceEntry[]
  auditLog: SecurityAuditEntry[]
  delegationApprovals?: PersistedDelegationApproval[]
}

export interface SecurityStateStore {
  load(): SecurityStateSnapshot | null
  save(snapshot: SecurityStateSnapshot): void
}

export interface HubStorageBundle {
  eventLog: EventLogStore
  content: ErasableContentStore
  security: SecurityStateStore
}

export class InMemoryEventLogStore implements EventLogStore {
  private snap: EventLogSnapshot | null = null
  load(): EventLogSnapshot | null {
    return this.snap ? structuredClone(this.snap) : null
  }
  save(snapshot: EventLogSnapshot): void {
    this.snap = structuredClone(snapshot)
  }
}

export class InMemoryErasableContentStore implements ErasableContentStore {
  private readonly slots = new Map<string, string>()
  get(slotId: string): string | null {
    return this.slots.get(slotId) ?? null
  }
  put(slotId: string, content: string): void {
    this.slots.set(slotId, content)
  }
  shred(slotId: string): boolean {
    return this.slots.delete(slotId)
  }
  has(slotId: string): boolean {
    return this.slots.has(slotId)
  }
}

export class InMemorySecurityStateStore implements SecurityStateStore {
  private snap: SecurityStateSnapshot | null = null
  load(): SecurityStateSnapshot | null {
    return this.snap ? structuredClone(this.snap) : null
  }
  save(snapshot: SecurityStateSnapshot): void {
    this.snap = structuredClone(snapshot)
  }
}

export function createInMemoryHubStores(): HubStorageBundle {
  return {
    eventLog: new InMemoryEventLogStore(),
    content: new InMemoryErasableContentStore(),
    security: new InMemorySecurityStateStore()
  }
}

export class FileEventLogStore implements EventLogStore {
  private readonly filePath: string
  private readonly encryptionKey: string | undefined
  constructor(filePath: string, encryptionKeyBase64Url?: string) {
    this.filePath = filePath
    this.encryptionKey = encryptionKeyBase64Url
  }
  load(): EventLogSnapshot | null {
    return loadJsonFile<EventLogSnapshot>(this.filePath, this.encryptionKey)
  }
  save(snapshot: EventLogSnapshot): void {
    saveJsonFile(this.filePath, snapshot, this.encryptionKey)
  }
}

export class FileErasableContentStore implements ErasableContentStore {
  private readonly filePath: string
  private readonly encryptionKey: string | undefined
  private readonly slots: Map<string, string>

  constructor(filePath: string, encryptionKeyBase64Url?: string) {
    this.filePath = filePath
    this.encryptionKey = encryptionKeyBase64Url
    const loaded = loadJsonFile<{ schemaVersion: 1; slots: Record<string, string> }>(
      this.filePath,
      this.encryptionKey
    )
    this.slots = new Map(Object.entries(loaded?.slots ?? {}))
  }

  private flush(): void {
    saveJsonFile(
      this.filePath,
      { schemaVersion: 1, slots: Object.fromEntries(this.slots) },
      this.encryptionKey
    )
  }

  get(slotId: string): string | null {
    return this.slots.get(slotId) ?? null
  }
  put(slotId: string, content: string): void {
    this.slots.set(slotId, content)
    this.flush()
  }
  shred(slotId: string): boolean {
    const deleted = this.slots.delete(slotId)
    if (deleted) this.flush()
    return deleted
  }
  has(slotId: string): boolean {
    return this.slots.has(slotId)
  }
}

export class FileSecurityStateStore implements SecurityStateStore {
  private readonly filePath: string
  private readonly encryptionKey: string | undefined
  constructor(filePath: string, encryptionKeyBase64Url?: string) {
    this.filePath = filePath
    this.encryptionKey = encryptionKeyBase64Url
  }
  load(): SecurityStateSnapshot | null {
    return loadJsonFile<SecurityStateSnapshot>(this.filePath, this.encryptionKey)
  }
  save(snapshot: SecurityStateSnapshot): void {
    saveJsonFile(this.filePath, snapshot, this.encryptionKey)
  }
}

/**
 * Creates a directory-backed bundle of the 3 separated atomic `0600` stores
 * (`event-log.json`, `content-slots.json`, `security-state.json`) with optional
 * AES-256-GCM at-rest encryption.
 */
export function createFileHubStores(dirPath: string, encryptionKeyBase64Url?: string): HubStorageBundle {
  return {
    eventLog: new FileEventLogStore(join(dirPath, 'event-log.json'), encryptionKeyBase64Url),
    content: new FileErasableContentStore(join(dirPath, 'content-slots.json'), encryptionKeyBase64Url),
    security: new FileSecurityStateStore(join(dirPath, 'security-state.json'), encryptionKeyBase64Url)
  }
}

// ---------------------------------------------------------------------------
// 3. 64-Wide Sliding Window Replay Bitmap (Mobile Concurrent HTTP/2 Friendly)
// ---------------------------------------------------------------------------

export const REPLAY_WINDOW_WIDTH = 64
const WINDOW_MASK_64 = (1n << BigInt(REPLAY_WINDOW_WIDTH)) - 1n

export function createInitialReplayWindow(): ReplayWindowState {
  return { highestSeq: 0, windowBitmapHex: '0' }
}

/**
 * RFC 6479-style 64-wide sliding window replay check:
 * - Allows concurrent out-of-order requests within 64 sequence numbers (e.g. `seq=12` then `seq=11`).
 * - Rejects duplicate replays (`seq=11` a second time) and stale sequences older than `highestSeq - 63`.
 */
export function verifyAndAdvanceReplayWindow(
  state: ReplayWindowState,
  incomingSeq: number
): ReplayWindowState {
  if (!Number.isSafeInteger(incomingSeq) || incomingSeq < 1) {
    throw new HubError('REPLAY_DETECTED', 'clientSeq must be a positive safe integer', 401)
  }
  let highest = state.highestSeq
  let bitmap = BigInt(`0x${state.windowBitmapHex || '0'}`)

  if (incomingSeq > highest) {
    const shift = incomingSeq - highest
    bitmap = shift >= REPLAY_WINDOW_WIDTH ? 1n : ((bitmap << BigInt(shift)) | 1n) & WINDOW_MASK_64
    highest = incomingSeq
    return { highestSeq: highest, windowBitmapHex: bitmap.toString(16) }
  }

  const diff = highest - incomingSeq
  if (diff >= REPLAY_WINDOW_WIDTH) {
    throw new HubError('REPLAY_DETECTED', 'clientSeq is outside 64-wide replay window', 401)
  }
  const bit = 1n << BigInt(diff)
  if ((bitmap & bit) !== 0n) {
    throw new HubError('REPLAY_DETECTED', 'Duplicate clientSeq rejected by replay bitmap', 401)
  }
  bitmap |= bit
  return { highestSeq: highest, windowBitmapHex: bitmap.toString(16) }
}

// ---------------------------------------------------------------------------
// 4. Cryptographic HMAC Signing (SignedSyncEnvelope & Principal-Bound Cursors)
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
    envelope.deviceKeyFingerprint,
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
  scope: string
  visiblePos: number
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
// 5. Anti-Replay Guard (Persistable Nonce Cache + Bounded Timestamp Window)
// ---------------------------------------------------------------------------

const NONCE_RE = /^[A-Za-z0-9._:-]{8,128}$/

export interface ReplayGuardOptions {
  maxClockSkewMs?: number
  maxEntries?: number
  now?: () => number
  initialEntries?: readonly PersistedNonceEntry[]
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
    for (const entry of options.initialEntries ?? []) {
      this.seen.set(entry.key, entry.expiresAtMs)
    }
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
      throw new HubError('REPLAY_DETECTED', 'Request timestamp is outside allowed replay window', 401)
    }
    this.prune(nowMs)
    const composite = `${scopeKey}::${nonce}`
    if (this.seen.has(composite)) {
      throw new HubError('REPLAY_DETECTED', 'Duplicate request nonce rejected (replay detected)', 401)
    }
    this.seen.set(composite, nowMs + this.maxClockSkewMs * 2)
  }

  exportEntries(): PersistedNonceEntry[] {
    this.prune(this.now())
    return [...this.seen.entries()].map(([key, expiresAtMs]) => ({ key, expiresAtMs }))
  }
}

// ---------------------------------------------------------------------------
// 6. Sliding-Window Rate Limiter (Pre-Auth + Per-Device)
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
// 7. Strictly Allowlisted Structured Security Audit Log (NO Raw Free-Text)
// ---------------------------------------------------------------------------

export const ALLOWED_AUDIT_ACTIONS = [
  'pairing.issued',
  'pairing.completed',
  'pairing.rejected',
  'ws.ticket_issued',
  'ws.connected',
  'ws.revoked_disconnect',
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
  'account.policy_updated',
  'delegation.created',
  'delegation.denied',
  'delegation.revoked',
  'node.status_updated',
  'dispatch.node_offline',
  'unknown'
] as const

export type SecurityAuditAction = (typeof ALLOWED_AUDIT_ACTIONS)[number]

const ALLOWED_AUDIT_SET: ReadonlySet<string> = new Set(ALLOWED_AUDIT_ACTIONS)

export const ALLOWED_AUDIT_REASONS = [
  'OK',
  'UNAUTHORIZED',
  'TOKEN_EXPIRED',
  'DEVICE_REVOKED',
  'PEER_MISMATCH',
  'FINGERPRINT_MISMATCH',
  'SIGNATURE_INVALID',
  'REPLAY_DETECTED',
  'RATE_LIMITED',
  'FORBIDDEN',
  'SECRET_REJECTED',
  'MEMBERSHIP_REVOKED',
  'CLIENT_CLOSED',
  'CONTENT_SHREDDED',
  'ACCOUNT_ISOLATED',
  'EXECUTION_NODE_OFFLINE',
  'AMBIGUOUS_NAME_ROUTING'
] as const

export type SecurityAuditReason = (typeof ALLOWED_AUDIT_REASONS)[number]

const ALLOWED_REASON_SET: ReadonlySet<string> = new Set(ALLOWED_AUDIT_REASONS)

/**
 * Strictly allowlisted structured audit entry — NEVER stores free-form text,
 * truncated `rawSummary`, raw tokens, cookies, or message bodies.
 */
export interface SecurityAuditEntry {
  auditId: string
  atMs: number
  action: SecurityAuditAction
  outcome: 'allow' | 'deny'
  tenantId?: string
  actorId?: string
  deviceId?: string
  conversationId?: string
  resourceKind?: 'device' | 'room' | 'message' | 'tool' | 'attachment' | 'pairing' | 'stream' | 'envelope' | 'account' | 'delegation' | 'node'
  resourceId?: string
  reasonCode: SecurityAuditReason
}

export function normalizeAuditAction(raw: string): SecurityAuditAction {
  return ALLOWED_AUDIT_SET.has(raw) ? (raw as SecurityAuditAction) : 'unknown'
}

export function normalizeAuditReason(raw?: string): SecurityAuditReason {
  if (raw && ALLOWED_REASON_SET.has(raw)) return raw as SecurityAuditReason
  return 'OK'
}

// ---------------------------------------------------------------------------
// 8. Transport Safety Policy (TLS 1.3 Non-Loopback + No URL Query Tokens)
// ---------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])
const FORBIDDEN_URL_TOKEN_PARAMS = ['token', 'access_token', 'auth', 'bearer', 'secret', 'api_key', 'ticket', 'ws_ticket']

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase())
}

export interface HubTlsConfig {
  key: string | Buffer
  cert: string | Buffer
  ca?: string | Buffer
  /** Non-loopback bindings strictly require `'1.3'` (TLS 1.2 is rejected). */
  tlsVersion?: '1.2' | '1.3'
}

export function assertSafeBindPolicy(host: string, tls?: HubTlsConfig): void {
  if (isLoopbackHost(host)) return
  if (!tls) {
    throw new HubError(
      'TLS_REQUIRED',
      `Refusing to bind non-loopback host "${host}" without TLS 1.3 (key + cert required)`,
      500,
      { host }
    )
  }
  const version = tls.tlsVersion ?? '1.3'
  if (version !== '1.3') {
    throw new HubError(
      'TLS_REQUIRED',
      `Non-loopback Hub transport strictly requires TLS 1.3 (got TLS ${version})`,
      500,
      { host, tlsVersion: version }
    )
  }
}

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
