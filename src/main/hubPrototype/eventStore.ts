/**
 * Standalone Hub Storage, Event Log & Security Engine Prototype (RHEA-614).
 *
 * Aligns with:
 * - RHEA-615 (PR #6 `d4bee77`): `HubEventStoreContract`, `SyncCursorRequest`/`Response`,
 *   `LightweightConversationPreview`, `ConversationReadWatermark`, `ShortLivedSessionCredential`,
 *   `SignedSyncEnvelope`, `OfflineMessageMutation` (idempotency + CAS + tombstone-wins).
 * - RHEA-622 (PR #5 `c2a3ac5`) & Project Overview rev 6 release-blocker security gates:
 *   - Multi-tenant `(tenantId, accountId)` same-name resource isolation
 *   - Peer-bound single-use expiring pairing tickets (atomic under concurrency)
 *   - Short-lived session tokens + single-use rotatable refresh tokens (reuse -> auto-revoke)
 *   - Cryptographic HMAC-SHA256 `SignedSyncEnvelope` + monotonic `clientSeq` + action-scoped auth
 *   - Authorize-before-project across snapshot, incremental pull, preview, and live push streams
 *   - Principal- & scope-bound HMAC opaque cursors (never leaks hidden/restricted event count)
 *   - Attachment inheritance of parent message audience + independent room/tenant verification
 *   - Instant cut-off of live streams, pending patches, and reconnects on device revoke or room leave
 *   - Pluggable storage abstraction (no SQL/DB lock-in) with optional AES-256-GCM at-rest encryption
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  HubError,
  type AckCursorInput,
  type ConversationReadWatermark,
  type ConversationSnapshot,
  type ConversationSyncPullResult,
  type CreateConversationInput,
  type DeleteMessageInput,
  type DeviceCursorState,
  type DeviceGrantRecord,
  type DeviceGrantView,
  type DeviceScope,
  type EditMessageInput,
  type GlobalSyncPullResult,
  type HubAttachmentRecord,
  type HubAuthAction,
  type HubConversation,
  type HubEvent,
  type HubEventStoreContract,
  type HubMessage,
  type HubParticipant,
  type HubPushStream,
  type LightweightConversationPreview,
  type MessageVisibility,
  type MutationResult,
  type OfflineConflictOutcome,
  type OfflineMessageMutation,
  type PairingChallengeView,
  type ParticipantKind,
  type ParticipantRole,
  type PostMessageInput,
  type ProjectedHubEvent,
  type RequestContext,
  type ResourcePermissionGrant,
  type ShortLivedSessionCredential,
  type SignedSyncEnvelope,
  type StreamDeliveryFrame,
  type SyncCursorRequest,
  type SyncCursorResponse
} from './contract.ts'
import {
  createConversationId,
  createDeviceId,
  createEventId,
  createMessageId,
  generateUuidV7,
  isValidEntityId,
  isValidIdempotencyKey
} from './id.ts'
import { assertNoSecrets } from './secretGuard.ts'
import {
  FileHubStorage,
  InMemoryHubStorage,
  normalizeAuditAction,
  ReplayGuard,
  sanitizeAuditSummary,
  sealBoundCursor,
  unsealBoundCursor,
  verifySyncEnvelopeSignature,
  type HubStorageBackend,
  type SecurityAuditAction,
  type SecurityAuditEntry
} from './security.ts'

const DEFAULT_TENANT_ID = 'default'
const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_MAX_IDEMPOTENCY_ENTRIES = 4096
const DEFAULT_ACCESS_TTL_MS = 15 * 60 * 1000
const DEFAULT_REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000
const DEFAULT_PULL_LIMIT = 50
const MAX_PULL_LIMIT = 200
const MAX_TEXT_CHARS = 64 * 1024
const MAX_AUDIT_ENTRIES = 4096
const ALLOWED_PLATFORMS = new Set(['mac', 'windows', 'linux', 'ios', 'android', 'web', 'cli'])

interface IdempotencyEntry {
  key: string
  payloadHash: string
  eventId: string
  response: unknown
  expiresAtMs: number
}

interface PairingChallengeRecord {
  challengeId: string
  tenantId: string
  accountId: string
  ownerId: string
  boundPeerId?: string
  tokenHash: string
  allowedScopes: DeviceScope[]
  createdAtMs: number
  expiresAtMs: number
  consumedAtMs?: number
}

export interface PersistedHubDocument {
  schemaVersion: 1
  cursorSecretBase64Url: string
  latestLogSeq: number
  minRetainedLogSeq: number
  conversations: HubConversation[]
  /** Keyed by composite `${tenantId}::${conversationId}`. */
  minRetainedSeqByConversation: Record<string, number>
  /** Keyed by composite `${tenantId}::${conversationId}`. */
  messagesByConversation: Record<string, HubMessage[]>
  attachments: HubAttachmentRecord[]
  events: HubEvent[]
  devices: DeviceGrantRecord[]
  pairingChallenges: PairingChallengeRecord[]
  resourceGrants: ResourcePermissionGrant[]
  cursors: DeviceCursorState[]
  idempotency: IdempotencyEntry[]
  auditLog: SecurityAuditEntry[]
}

export interface HubStoreOptions {
  storage?: HubStorageBackend<PersistedHubDocument>
  filePath?: string
  encryptionKeyBase64Url?: string
  now?: () => number
  idempotencyTtlMs?: number
  maxIdempotencyEntries?: number
  accessTtlMs?: number
  refreshTtlMs?: number
  pairingTtlMs?: number
}

export interface RegisterDeviceInput {
  tenantId?: string
  accountId?: string
  ownerId: string
  deviceName: string
  platform: DeviceGrantRecord['platform']
  boundPeerId?: string
  scopes?: DeviceScope[]
}

export interface IssuedDeviceCredentials {
  device: DeviceGrantView
  accessToken: string
  refreshToken: string
  /** Per-session HMAC-SHA256 signing key for `SignedSyncEnvelope` requests. */
  signingKeyBase64Url: string
  credential: ShortLivedSessionCredential
}

export interface GrantResourceInput {
  conversationId: string
  participantId: string
  deviceId?: string
  agentId?: string
  resourceKind: 'tool' | 'attachment'
  resourceId: string
  ttlMs?: number
}

export interface AttachToMessageInput {
  conversationId: string
  parentMessageId: string
  attachmentId?: string
  name: string
  mimeType: string
  data: string
}

interface InternalStreamSubscription extends HubPushStream {
  _closed: boolean
  _closeReason?: string
  _delivered: StreamDeliveryFrame[]
  _visiblePos: number
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function normalizeTenant(tenantId?: string): string {
  return tenantId && tenantId.trim() ? tenantId.trim() : DEFAULT_TENANT_ID
}

function convCompositeKey(tenantId: string, conversationId: string): string {
  return `${tenantId}::${conversationId}`
}

function createEmptyDoc(): PersistedHubDocument {
  return {
    schemaVersion: 1,
    cursorSecretBase64Url: randomBytes(32).toString('base64url'),
    latestLogSeq: 0,
    minRetainedLogSeq: 0,
    conversations: [],
    minRetainedSeqByConversation: {},
    messagesByConversation: {},
    attachments: [],
    events: [],
    devices: [],
    pairingChallenges: [],
    resourceGrants: [],
    cursors: [],
    idempotency: [],
    auditLog: []
  }
}

function canActorSeeVisibility(actorId: string, visibility: MessageVisibility): boolean {
  if (visibility.mode === 'all') return true
  return visibility.allowedParticipantIds.includes(actorId)
}

function toDeviceView(record: DeviceGrantRecord): DeviceGrantView {
  return {
    deviceId: record.deviceId,
    tenantId: record.tenantId,
    accountId: record.accountId,
    ownerId: record.ownerId,
    deviceName: record.deviceName,
    platform: record.platform,
    ...(record.boundPeerId ? { boundPeerId: record.boundPeerId } : {}),
    sessionId: record.sessionId,
    accessExpiresAtMs: record.accessExpiresAtMs,
    refreshExpiresAtMs: record.refreshExpiresAtMs,
    scopes: [...record.scopes],
    createdAtMs: record.createdAtMs,
    lastSeenAtMs: record.lastSeenAtMs,
    ...(record.revokedAtMs !== undefined ? { revokedAtMs: record.revokedAtMs } : {})
  }
}

function toSessionCredential(record: DeviceGrantRecord): ShortLivedSessionCredential {
  return {
    sessionTokenId: record.sessionId,
    tenantId: record.tenantId,
    accountId: record.accountId,
    principalId: record.ownerId,
    deviceId: record.deviceId,
    issuedAtMs: record.lastSeenAtMs,
    expiresAtMs: record.accessExpiresAtMs,
    ...(record.revokedAtMs !== undefined ? { revokedAtMs: record.revokedAtMs } : {}),
    scopes: [...record.scopes]
  }
}

/**
 * Authorize-before-project serializer: strips any unallowlisted/internal properties
 * so projected events sent to clients only contain approved fields.
 */
function projectEventForPrincipal(event: HubEvent, visibleSeq: number): ProjectedHubEvent {
  const safePayload: Record<string, unknown> = {}
  const allowKeysByType: Record<HubEvent['type'], readonly string[]> = {
    'conversation.created': ['kind', 'title', 'participantIds'],
    'participant.added': ['participant'],
    'participant.updated': ['participantId', 'patch'],
    'participant.removed': ['participantId'],
    'message.created': [
      'messageId',
      'threadId',
      'parentMessageId',
      'replyToMessageId',
      'authorId',
      'authorKind',
      'text',
      'version',
      'contentSha256',
      'externalRef'
    ],
    'message.edited': ['messageId', 'previousVersion', 'version', 'text', 'contentSha256'],
    'message.deleted': ['messageId', 'deletedBy', 'reason'],
    'attachment.attached': ['attachmentId', 'parentMessageId', 'name', 'mimeType', 'sizeBytes'],
    'cursor.acked': ['deviceId', 'lastAckedSeq', 'lastReadSeq'],
    'device.registered': ['deviceId', 'sessionId', 'deviceName', 'platform', 'scopes'],
    'device.revoked': ['revokedDeviceId', 'reason']
  }
  for (const key of allowKeysByType[event.type]) {
    if (event.payload[key] !== undefined) {
      safePayload[key] = clone(event.payload[key])
    }
  }
  return {
    eventId: event.eventId,
    conversationId: event.conversationId,
    visibleSeq,
    type: event.type,
    actorId: event.actorId,
    occurredAtMs: event.occurredAtMs,
    payload: safePayload
  }
}

function requiredScopeForAction(
  resourceType: SignedSyncEnvelope['resourceType'],
  action: HubAuthAction
): DeviceScope {
  if (resourceType === 'tool' || action === 'execute') return 'tool:invoke'
  if (resourceType === 'attachment') return 'attachment:read'
  if (resourceType === 'device' && action === 'write') return 'device:manage'
  if (action === 'write') return 'sync:write'
  return 'sync:read'
}

export class HubStore {
  private readonly storage: HubStorageBackend<PersistedHubDocument>
  private readonly now: () => number
  private readonly idempotencyTtlMs: number
  private readonly maxIdempotencyEntries: number
  private readonly accessTtlMs: number
  private readonly refreshTtlMs: number
  private readonly pairingTtlMs: number
  private readonly envelopeReplayGuard: ReplayGuard
  private readonly activeStreams = new Map<string, InternalStreamSubscription>()
  private doc: PersistedHubDocument

  constructor(options: HubStoreOptions = {}) {
    this.storage =
      options.storage ??
      (options.filePath
        ? new FileHubStorage<PersistedHubDocument>({
            filePath: options.filePath,
            encryptionKeyBase64Url: options.encryptionKeyBase64Url
          })
        : new InMemoryHubStorage<PersistedHubDocument>())
    this.now = options.now ?? Date.now
    this.idempotencyTtlMs = options.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS
    this.maxIdempotencyEntries = options.maxIdempotencyEntries ?? DEFAULT_MAX_IDEMPOTENCY_ENTRIES
    this.accessTtlMs = options.accessTtlMs ?? DEFAULT_ACCESS_TTL_MS
    this.refreshTtlMs = options.refreshTtlMs ?? DEFAULT_REFRESH_TTL_MS
    this.pairingTtlMs = options.pairingTtlMs ?? DEFAULT_PAIRING_TTL_MS
    this.envelopeReplayGuard = new ReplayGuard({ now: this.now })
    this.doc = this.load()
  }

  private get cursorSecret(): Buffer {
    return Buffer.from(this.doc.cursorSecretBase64Url, 'base64url')
  }

  private load(): PersistedHubDocument {
    const raw = this.storage.load()
    if (!raw) return createEmptyDoc()
    if (raw.schemaVersion !== 1) {
      throw new HubError('INVALID_INPUT', 'Unsupported Hub store schema version', 500)
    }
    return {
      schemaVersion: 1,
      cursorSecretBase64Url:
        typeof raw.cursorSecretBase64Url === 'string' && raw.cursorSecretBase64Url.length >= 16
          ? raw.cursorSecretBase64Url
          : randomBytes(32).toString('base64url'),
      latestLogSeq: typeof raw.latestLogSeq === 'number' ? raw.latestLogSeq : 0,
      minRetainedLogSeq: typeof raw.minRetainedLogSeq === 'number' ? raw.minRetainedLogSeq : 0,
      conversations: Array.isArray(raw.conversations) ? raw.conversations : [],
      minRetainedSeqByConversation: raw.minRetainedSeqByConversation ?? {},
      messagesByConversation: raw.messagesByConversation ?? {},
      attachments: Array.isArray(raw.attachments) ? raw.attachments : [],
      events: Array.isArray(raw.events) ? raw.events : [],
      devices: Array.isArray(raw.devices) ? raw.devices : [],
      pairingChallenges: Array.isArray(raw.pairingChallenges) ? raw.pairingChallenges : [],
      resourceGrants: Array.isArray(raw.resourceGrants) ? raw.resourceGrants : [],
      cursors: Array.isArray(raw.cursors) ? raw.cursors : [],
      idempotency: Array.isArray(raw.idempotency) ? raw.idempotency : [],
      auditLog: Array.isArray(raw.auditLog) ? raw.auditLog : []
    }
  }

  private persist(): void {
    this.storage.save(this.doc)
  }

  recordAudit(entry: {
    action: SecurityAuditAction | string
    outcome: 'allow' | 'deny'
    tenantId?: string
    actorId?: string
    deviceId?: string
    conversationId?: string
    resourceId?: string
    reasonCode?: string
    summary: string
  }): SecurityAuditEntry {
    const nowMs = this.now()
    const full: SecurityAuditEntry = {
      auditId: `aud_${generateUuidV7(nowMs)}`,
      atMs: nowMs,
      action: normalizeAuditAction(entry.action),
      outcome: entry.outcome,
      ...(entry.tenantId ? { tenantId: entry.tenantId } : {}),
      ...(entry.actorId ? { actorId: entry.actorId } : {}),
      ...(entry.deviceId ? { deviceId: entry.deviceId } : {}),
      ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
      ...(entry.resourceId ? { resourceId: entry.resourceId } : {}),
      ...(entry.reasonCode ? { reasonCode: entry.reasonCode } : {}),
      summary: sanitizeAuditSummary(entry.summary)
    }
    this.doc.auditLog.push(full)
    if (this.doc.auditLog.length > MAX_AUDIT_ENTRIES) {
      this.doc.auditLog = this.doc.auditLog.slice(-MAX_AUDIT_ENTRIES)
    }
    this.persist()
    return clone(full)
  }

  listAuditEntries(filter?: { tenantId?: string; actorId?: string }): SecurityAuditEntry[] {
    let entries = this.doc.auditLog
    if (filter?.tenantId) entries = entries.filter((e) => e.tenantId === filter.tenantId)
    if (filter?.actorId) entries = entries.filter((e) => e.actorId === filter.actorId)
    return entries.map(clone)
  }

  private enforceSecretGuard(
    ctx: RequestContext,
    text: string,
    metadata?: Record<string, unknown>,
    conversationId?: string
  ): void {
    try {
      assertNoSecrets(text, metadata)
    } catch (error) {
      this.recordAudit({
        action: 'secret.blocked',
        outcome: 'deny',
        tenantId: normalizeTenant(ctx.tenantId),
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        ...(conversationId ? { conversationId } : {}),
        reasonCode: 'SECRET_REJECTED',
        summary: `Blocked secret material on ${conversationId ?? 'hub'} write`
      })
      throw error
    }
  }

  private pruneIdempotency(nowMs: number): void {
    if (this.doc.idempotency.length === 0) return
    this.doc.idempotency = this.doc.idempotency.filter((entry) => entry.expiresAtMs > nowMs)
    if (this.doc.idempotency.length > this.maxIdempotencyEntries) {
      this.doc.idempotency = this.doc.idempotency.slice(-this.maxIdempotencyEntries)
    }
  }

  private makeIdempotencyLedgerKey(
    op: string,
    ctx: RequestContext,
    conversationId: string,
    idempotencyKey: string
  ): string {
    if (!isValidIdempotencyKey(idempotencyKey)) {
      throw new HubError('INVALID_INPUT', 'Invalid idempotencyKey format', 400)
    }
    return JSON.stringify([
      op,
      normalizeTenant(ctx.tenantId),
      ctx.actorId,
      ctx.deviceId,
      conversationId,
      idempotencyKey
    ])
  }

  private lookupIdempotent<T>(
    ledgerKey: string | undefined,
    payloadHash: string,
    nowMs: number
  ): MutationResult<T> | null {
    if (!ledgerKey) return null
    this.pruneIdempotency(nowMs)
    const entry = this.doc.idempotency.find((candidate) => candidate.key === ledgerKey)
    if (!entry) return null
    if (entry.payloadHash !== payloadHash) {
      throw new HubError(
        'IDEMPOTENCY_CONFLICT',
        'Idempotency key was already used with a different payload',
        409
      )
    }
    const event = this.doc.events.find((candidate) => candidate.eventId === entry.eventId)
    return {
      data: clone(entry.response as T),
      event: event
        ? clone(event)
        : {
            eventId: entry.eventId,
            tenantId: DEFAULT_TENANT_ID,
            logSeq: this.doc.minRetainedLogSeq,
            conversationId: '',
            conversationSeq: 0,
            type: 'message.created',
            actorId: '',
            deviceId: '',
            occurredAtMs: nowMs,
            visibility: { mode: 'all' },
            payload: { compacted: true }
          },
      deduplicated: true
    }
  }

  private recordIdempotent(
    ledgerKey: string | undefined,
    payloadHash: string,
    eventId: string,
    response: unknown,
    nowMs: number
  ): void {
    if (!ledgerKey) return
    this.pruneIdempotency(nowMs)
    this.doc.idempotency.push({
      key: ledgerKey,
      payloadHash,
      eventId,
      response: clone(response),
      expiresAtMs: nowMs + this.idempotencyTtlMs
    })
  }

  private fanoutEventToStreams(event: HubEvent, conv: HubConversation | undefined): void {
    if (!conv || this.activeStreams.size === 0) return
    for (const stream of this.activeStreams.values()) {
      if (stream._closed) continue
      if (stream.tenantId !== event.tenantId || stream.conversationId !== event.conversationId) continue

      // Re-verify device & active membership BEFORE projecting anything onto the wire!
      const dev = this.doc.devices.find((d) => d.deviceId === stream.deviceId)
      if (dev && (dev.revokedAtMs !== undefined || this.now() >= dev.accessExpiresAtMs)) {
        stream.close(dev.revokedAtMs !== undefined ? 'DEVICE_REVOKED' : 'TOKEN_EXPIRED')
        continue
      }
      const member = conv.participants.find(
        (p) => p.participantId === stream.actorId && p.leftAtMs === undefined
      )
      if (!member) {
        stream.close('MEMBERSHIP_REVOKED')
        continue
      }
      if (!canActorSeeVisibility(stream.actorId, event.visibility)) {
        continue
      }

      stream._visiblePos += 1
      const projected = projectEventForPrincipal(event, stream._visiblePos)
      const opaqueCursor = sealBoundCursor(
        {
          v: 1,
          tenantId: stream.tenantId,
          actorId: stream.actorId,
          deviceId: stream.deviceId,
          scope: `conv:${stream.conversationId}`,
          visiblePos: stream._visiblePos,
          internalSeq: event.conversationSeq
        },
        this.cursorSecret
      )
      stream._delivered.push({
        kind: event.type === 'message.edited' || event.type === 'message.deleted' ? 'patch' : 'event',
        conversationId: event.conversationId,
        opaqueCursor,
        event: projected
      })
    }
  }

  private terminateStreams(
    predicate: (stream: InternalStreamSubscription) => boolean,
    reason: string
  ): number {
    let closedCount = 0
    for (const stream of this.activeStreams.values()) {
      if (!stream._closed && predicate(stream)) {
        stream.close(reason)
        closedCount += 1
      }
    }
    return closedCount
  }

  private appendEvent(
    input: {
      tenantId: string
      conversationId: string
      conversationSeq: number
      type: HubEvent['type']
      actorId: string
      deviceId: string
      occurredAtMs: number
      idempotencyKey?: string
      visibility: MessageVisibility
      payload: Record<string, unknown>
    },
    convForFanout?: HubConversation
  ): HubEvent {
    this.doc.latestLogSeq += 1
    const event: HubEvent = {
      eventId: createEventId(input.occurredAtMs),
      tenantId: input.tenantId,
      logSeq: this.doc.latestLogSeq,
      conversationId: input.conversationId,
      conversationSeq: input.conversationSeq,
      type: input.type,
      actorId: input.actorId,
      deviceId: input.deviceId,
      occurredAtMs: input.occurredAtMs,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      visibility: clone(input.visibility),
      payload: clone(input.payload)
    }
    this.doc.events.push(event)
    this.fanoutEventToStreams(event, convForFanout)
    return event
  }

  private getConversationMutable(tenantId: string, conversationId: string): HubConversation {
    const conv = this.doc.conversations.find(
      (c) => c.tenantId === tenantId && c.conversationId === conversationId
    )
    if (!conv) {
      throw new HubError('NOT_FOUND', `Conversation not found: ${conversationId}`, 404)
    }
    return conv
  }

  private requireActiveParticipant(conv: HubConversation, actorId: string, deviceId?: string): HubParticipant {
    const participant = conv.participants.find(
      (p) => p.participantId === actorId && p.leftAtMs === undefined
    )
    if (!participant) {
      this.recordAudit({
        action: 'acl.denied',
        outcome: 'deny',
        tenantId: conv.tenantId,
        actorId,
        deviceId,
        conversationId: conv.conversationId,
        reasonCode: 'FORBIDDEN',
        summary: `Non-member access blocked on conversation ${conv.conversationId}`
      })
      throw new HubError('FORBIDDEN', `Actor ${actorId} is not an active participant`, 403)
    }
    return participant
  }

  private ensureDeviceActiveIfRegistered(ctx: RequestContext): void {
    const existing = this.doc.devices.find((d) => d.deviceId === ctx.deviceId)
    if (!existing) return
    const tenantId = normalizeTenant(ctx.tenantId)
    if (existing.tenantId !== tenantId || existing.ownerId !== ctx.actorId) {
      this.recordAudit({
        action: 'acl.denied',
        outcome: 'deny',
        tenantId,
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        reasonCode: 'FORBIDDEN',
        summary: `Cross-tenant/account device impersonation blocked for device ${ctx.deviceId}`
      })
      throw new HubError('FORBIDDEN', 'Device does not belong to caller tenant/account', 403)
    }
    if (ctx.accountId && existing.accountId !== ctx.accountId) {
      throw new HubError('FORBIDDEN', 'Account mismatch for device session', 403)
    }
    if (existing.boundPeerId && ctx.peerId && existing.boundPeerId !== ctx.peerId) {
      throw new HubError('UNAUTHORIZED', 'Transport peer does not match bound device identity', 401)
    }
    if (existing.revokedAtMs !== undefined) {
      this.recordAudit({
        action: 'auth.revoked',
        outcome: 'deny',
        tenantId: existing.tenantId,
        actorId: existing.ownerId,
        deviceId: ctx.deviceId,
        reasonCode: 'DEVICE_REVOKED',
        summary: `Revoked device ${ctx.deviceId} attempted access`
      })
      throw new HubError('DEVICE_REVOKED', `Device ${ctx.deviceId} has been revoked`, 401)
    }
    if (this.now() >= existing.accessExpiresAtMs) {
      throw new HubError('TOKEN_EXPIRED', 'Device session has expired', 401)
    }
  }

  // ---------------------------------------------------------------------------
  // Single-Use Peer-Bound Pairing, Short-Lived Sessions, Refresh & Revocation
  // ---------------------------------------------------------------------------

  issuePairingChallenge(input: {
    tenantId?: string
    accountId?: string
    ownerId: string
    boundPeerId?: string
    allowedScopes?: DeviceScope[]
    ttlMs?: number
    /** Optional deterministic synthetic ticket string for isolated test harnesses. */
    explicitPairingToken?: string
  }): PairingChallengeView {
    if (!isValidEntityId(input.ownerId)) {
      throw new HubError('INVALID_INPUT', 'Invalid ownerId', 400)
    }
    const tenantId = normalizeTenant(input.tenantId)
    const accountId = input.accountId?.trim() || input.ownerId
    const nowMs = this.now()
    const challengeId = `pair_${generateUuidV7(nowMs)}`
    const pairingToken =
      input.explicitPairingToken ?? `hubpair_${randomBytes(24).toString('base64url')}`
    const allowedScopes: DeviceScope[] =
      input.allowedScopes && input.allowedScopes.length > 0
        ? [...new Set(input.allowedScopes)]
        : ['sync:read', 'sync:write']
    const expiresAtMs = nowMs + (input.ttlMs ?? this.pairingTtlMs)

    this.doc.pairingChallenges.push({
      challengeId,
      tenantId,
      accountId,
      ownerId: input.ownerId,
      ...(input.boundPeerId ? { boundPeerId: input.boundPeerId } : {}),
      tokenHash: sha256Hex(pairingToken),
      allowedScopes,
      createdAtMs: nowMs,
      expiresAtMs
    })
    this.recordAudit({
      action: 'pairing.issued',
      outcome: 'allow',
      tenantId,
      actorId: input.ownerId,
      resourceId: challengeId,
      summary: `Issued single-use pairing challenge ${challengeId}`
    })
    return {
      challengeId,
      tenantId,
      accountId,
      ownerId: input.ownerId,
      ...(input.boundPeerId ? { boundPeerId: input.boundPeerId } : {}),
      pairingToken,
      expiresAtMs,
      allowedScopes
    }
  }

  completePairing(input: {
    pairingToken: string
    deviceName: string
    platform: DeviceGrantRecord['platform']
    /** Connection/transport peer identity (e.g. mTLS cert fingerprint or device peer ID). */
    peerId?: string
    requestedScopes?: DeviceScope[]
  }): IssuedDeviceCredentials {
    const clean = input.pairingToken.trim()
    const hash = sha256Hex(clean)
    const nowMs = this.now()
    const challenge = this.doc.pairingChallenges.find((c) => safeEqualHex(c.tokenHash, hash))
    if (!challenge) {
      this.recordAudit({
        action: 'pairing.rejected',
        outcome: 'deny',
        reasonCode: 'UNAUTHORIZED',
        summary: 'Unknown pairing token rejected'
      })
      throw new HubError('UNAUTHORIZED', 'Invalid pairing token', 401)
    }
    if (challenge.boundPeerId && challenge.boundPeerId !== input.peerId) {
      this.recordAudit({
        action: 'pairing.rejected',
        outcome: 'deny',
        tenantId: challenge.tenantId,
        actorId: challenge.ownerId,
        resourceId: challenge.challengeId,
        reasonCode: 'UNAUTHORIZED',
        summary: `Pairing peer mismatch rejected on challenge ${challenge.challengeId}`
      })
      throw new HubError('UNAUTHORIZED', 'Pairing peer does not match bound challenge target', 401)
    }
    if (challenge.consumedAtMs !== undefined) {
      this.recordAudit({
        action: 'pairing.rejected',
        outcome: 'deny',
        tenantId: challenge.tenantId,
        actorId: challenge.ownerId,
        resourceId: challenge.challengeId,
        reasonCode: 'REPLAY_DETECTED',
        summary: `Replayed pairing challenge ${challenge.challengeId} blocked`
      })
      throw new HubError('REPLAY_DETECTED', 'Pairing challenge was already consumed', 401)
    }
    if (nowMs >= challenge.expiresAtMs) {
      this.recordAudit({
        action: 'pairing.rejected',
        outcome: 'deny',
        tenantId: challenge.tenantId,
        actorId: challenge.ownerId,
        resourceId: challenge.challengeId,
        reasonCode: 'TOKEN_EXPIRED',
        summary: `Expired pairing challenge ${challenge.challengeId} rejected`
      })
      throw new HubError('TOKEN_EXPIRED', 'Pairing challenge has expired', 401)
    }

    if (
      input.requestedScopes &&
      input.requestedScopes.some((s) => !challenge.allowedScopes.includes(s))
    ) {
      this.recordAudit({
        action: 'pairing.rejected',
        outcome: 'deny',
        tenantId: challenge.tenantId,
        actorId: challenge.ownerId,
        resourceId: challenge.challengeId,
        reasonCode: 'FORBIDDEN',
        summary: 'Pairing requested scopes exceeding challenge allowance'
      })
      throw new HubError('FORBIDDEN', 'Requested scopes exceed pairing challenge allowance', 403)
    }

    // Synchronous single-use consumption BEFORE issuing credentials (atomic under JS event loop).
    challenge.consumedAtMs = nowMs
    const scopes =
      input.requestedScopes && input.requestedScopes.length > 0
        ? [...new Set(input.requestedScopes)]
        : [...challenge.allowedScopes]

    const issued = this.registerDevice({
      tenantId: challenge.tenantId,
      accountId: challenge.accountId,
      ownerId: challenge.ownerId,
      deviceName: input.deviceName,
      platform: input.platform,
      boundPeerId: input.peerId ?? challenge.boundPeerId,
      scopes
    })
    this.recordAudit({
      action: 'pairing.completed',
      outcome: 'allow',
      tenantId: challenge.tenantId,
      actorId: challenge.ownerId,
      deviceId: issued.device.deviceId,
      resourceId: challenge.challengeId,
      summary: `Device ${issued.device.deviceId} paired via challenge ${challenge.challengeId}`
    })
    return issued
  }

  registerDevice(input: RegisterDeviceInput): IssuedDeviceCredentials {
    if (!isValidEntityId(input.ownerId)) {
      throw new HubError('INVALID_INPUT', 'Invalid ownerId', 400)
    }
    const deviceName = input.deviceName.trim()
    if (!deviceName || deviceName.length > 80) {
      throw new HubError('INVALID_INPUT', 'Device name must be 1-80 characters', 400)
    }
    if (!ALLOWED_PLATFORMS.has(input.platform)) {
      throw new HubError('INVALID_INPUT', `Unsupported device platform: ${String(input.platform)}`, 400)
    }
    const tenantId = normalizeTenant(input.tenantId)
    const accountId = input.accountId?.trim() || input.ownerId
    const nowMs = this.now()
    const deviceId = createDeviceId(nowMs)
    const sessionId = `sess_${generateUuidV7(nowMs)}`
    const accessToken = `hubacc_${randomBytes(32).toString('base64url')}`
    const refreshToken = `hubref_${randomBytes(32).toString('base64url')}`
    const signingKeyBase64Url = randomBytes(32).toString('base64url')
    const scopes: DeviceScope[] =
      input.scopes && input.scopes.length > 0 ? [...new Set(input.scopes)] : ['sync:read', 'sync:write']

    const record: DeviceGrantRecord = {
      deviceId,
      tenantId,
      accountId,
      ownerId: input.ownerId,
      deviceName,
      platform: input.platform,
      ...(input.boundPeerId ? { boundPeerId: input.boundPeerId } : {}),
      accessTokenHash: sha256Hex(accessToken),
      accessExpiresAtMs: nowMs + this.accessTtlMs,
      refreshTokenHash: sha256Hex(refreshToken),
      refreshExpiresAtMs: nowMs + this.refreshTtlMs,
      usedRefreshTokenHashes: [],
      signingKeyBase64Url,
      lastClientSeq: 0,
      sessionId,
      scopes,
      createdAtMs: nowMs,
      lastSeenAtMs: nowMs
    }
    this.doc.devices.push(record)
    this.appendEvent({
      tenantId,
      conversationId: '__hub__',
      conversationSeq: 0,
      type: 'device.registered',
      actorId: input.ownerId,
      deviceId,
      occurredAtMs: nowMs,
      visibility: { mode: 'restricted', allowedParticipantIds: [input.ownerId] },
      payload: { deviceId, sessionId, deviceName, platform: input.platform, scopes }
    })
    this.persist()
    return {
      device: toDeviceView(record),
      accessToken,
      refreshToken,
      signingKeyBase64Url,
      credential: toSessionCredential(record)
    }
  }

  authenticateDeviceToken(
    rawToken: string,
    requiredScope?: DeviceScope,
    peerId?: string
  ): DeviceGrantView {
    const clean = rawToken.trim()
    if (!clean) {
      throw new HubError('UNAUTHORIZED', 'Missing device Bearer token', 401)
    }
    const incomingHash = sha256Hex(clean)
    const nowMs = this.now()
    for (const record of this.doc.devices) {
      if (safeEqualHex(record.accessTokenHash, incomingHash)) {
        if (record.boundPeerId && peerId !== undefined && record.boundPeerId !== peerId) {
          this.recordAudit({
            action: 'auth.failed',
            outcome: 'deny',
            tenantId: record.tenantId,
            actorId: record.ownerId,
            deviceId: record.deviceId,
            reasonCode: 'UNAUTHORIZED',
            summary: `Session peer mismatch rejected for device ${record.deviceId}`
          })
          throw new HubError('UNAUTHORIZED', 'Transport peer mismatch for session token', 401)
        }
        if (record.revokedAtMs !== undefined) {
          this.recordAudit({
            action: 'auth.revoked',
            outcome: 'deny',
            tenantId: record.tenantId,
            actorId: record.ownerId,
            deviceId: record.deviceId,
            reasonCode: 'DEVICE_REVOKED',
            summary: `Revoked device ${record.deviceId} access token rejected`
          })
          throw new HubError('DEVICE_REVOKED', `Device ${record.deviceId} has been revoked`, 401)
        }
        if (nowMs >= record.accessExpiresAtMs) {
          this.recordAudit({
            action: 'auth.expired',
            outcome: 'deny',
            tenantId: record.tenantId,
            actorId: record.ownerId,
            deviceId: record.deviceId,
            reasonCode: 'TOKEN_EXPIRED',
            summary: `Expired short-lived access token rejected for device ${record.deviceId}`
          })
          throw new HubError('TOKEN_EXPIRED', 'Access token has expired; refresh session required', 401)
        }
        if (requiredScope && !record.scopes.includes(requiredScope)) {
          this.recordAudit({
            action: 'acl.denied',
            outcome: 'deny',
            tenantId: record.tenantId,
            actorId: record.ownerId,
            deviceId: record.deviceId,
            reasonCode: 'FORBIDDEN',
            summary: `Device ${record.deviceId} missing scope ${requiredScope}`
          })
          throw new HubError('FORBIDDEN', `Device lacks required scope: ${requiredScope}`, 403)
        }
        record.lastSeenAtMs = nowMs
        this.persist()
        return toDeviceView(record)
      }
    }
    this.recordAudit({
      action: 'auth.failed',
      outcome: 'deny',
      reasonCode: 'UNAUTHORIZED',
      summary: 'Unknown access token rejected'
    })
    throw new HubError('UNAUTHORIZED', 'Invalid device Bearer token', 401)
  }

  /**
   * Cryptographically verifies a RHEA-615/622 `SignedSyncEnvelope`:
   * HMAC-SHA256 signature + tenant/account/device binding + replay nonce + monotonic `clientSeq`
   * + action-scoped read/write/execute/sync permission check.
   */
  verifySignedEnvelope(envelope: SignedSyncEnvelope, peerId?: string): DeviceGrantView {
    const record = this.doc.devices.find((d) => d.deviceId === envelope.deviceId)
    if (!record) {
      this.recordAudit({
        action: 'envelope.rejected',
        outcome: 'deny',
        tenantId: envelope.tenantId,
        deviceId: envelope.deviceId,
        reasonCode: 'UNAUTHORIZED',
        summary: `Unknown device ${envelope.deviceId} on signed envelope`
      })
      throw new HubError('UNAUTHORIZED', 'Device is not registered', 401)
    }
    if (record.revokedAtMs !== undefined) {
      throw new HubError('DEVICE_REVOKED', `Device ${record.deviceId} has been revoked`, 401)
    }
    if (this.now() >= record.accessExpiresAtMs) {
      throw new HubError('TOKEN_EXPIRED', 'Session credential has expired', 401)
    }
    if (record.sessionId !== envelope.sessionId) {
      throw new HubError('UNAUTHORIZED', 'Envelope sessionId does not match active device session', 401)
    }
    if (record.boundPeerId && peerId !== undefined && record.boundPeerId !== peerId) {
      throw new HubError('UNAUTHORIZED', 'Transport peer does not match device session', 401)
    }
    if (!verifySyncEnvelopeSignature(envelope, record.signingKeyBase64Url)) {
      this.recordAudit({
        action: 'envelope.rejected',
        outcome: 'deny',
        tenantId: record.tenantId,
        actorId: record.ownerId,
        deviceId: record.deviceId,
        reasonCode: 'SIGNATURE_INVALID',
        summary: `HMAC signature verification failed on envelope ${envelope.envelopeId}`
      })
      throw new HubError('SIGNATURE_INVALID', 'Envelope HMAC signature is invalid', 401)
    }
    if (record.tenantId !== envelope.tenantId || record.accountId !== envelope.accountId) {
      this.recordAudit({
        action: 'acl.denied',
        outcome: 'deny',
        tenantId: record.tenantId,
        actorId: record.ownerId,
        deviceId: record.deviceId,
        reasonCode: 'FORBIDDEN',
        summary: `Cross-tenant/account envelope rejected (${envelope.tenantId}/${envelope.accountId})`
      })
      throw new HubError('FORBIDDEN', 'Envelope tenant or account does not match session', 403)
    }

    // Anti-replay: timestamp window + unique nonce + strictly monotonic clientSeq
    this.envelopeReplayGuard.verifyAndConsume(
      `env:${record.tenantId}:${record.deviceId}`,
      envelope.sentAtMs,
      envelope.nonce
    )
    if (!Number.isSafeInteger(envelope.clientSeq) || envelope.clientSeq <= record.lastClientSeq) {
      this.recordAudit({
        action: 'replay.blocked',
        outcome: 'deny',
        tenantId: record.tenantId,
        actorId: record.ownerId,
        deviceId: record.deviceId,
        reasonCode: 'REPLAY_DETECTED',
        summary: `Monotonic clientSeq regression rejected (${envelope.clientSeq} <= ${record.lastClientSeq})`
      })
      throw new HubError('REPLAY_DETECTED', 'Out-of-order or replayed clientSeq rejected', 401)
    }

    // Action-scoped read/write/execute/sync authorization
    const requiredScope = requiredScopeForAction(envelope.resourceType, envelope.action)
    if (!record.scopes.includes(requiredScope)) {
      this.recordAudit({
        action: 'acl.denied',
        outcome: 'deny',
        tenantId: record.tenantId,
        actorId: record.ownerId,
        deviceId: record.deviceId,
        resourceId: envelope.resourceId,
        reasonCode: 'FORBIDDEN',
        summary: `Action ${envelope.action} on ${envelope.resourceType} denied (needs ${requiredScope})`
      })
      throw new HubError('FORBIDDEN', `Device lacks scope "${requiredScope}" for action "${envelope.action}"`, 403)
    }

    // Room membership check when resourceType === 'room'
    if (envelope.resourceType === 'room') {
      const conv = this.getConversationMutable(record.tenantId, envelope.resourceId)
      this.requireActiveParticipant(conv, record.ownerId, record.deviceId)
    }

    record.lastClientSeq = envelope.clientSeq
    record.lastSeenAtMs = this.now()
    this.recordAudit({
      action: 'envelope.verified',
      outcome: 'allow',
      tenantId: record.tenantId,
      actorId: record.ownerId,
      deviceId: record.deviceId,
      resourceId: envelope.resourceId,
      summary: `Verified signed envelope ${envelope.envelopeId} (${envelope.action} ${envelope.resourceType})`
    })
    return toDeviceView(record)
  }

  refreshDeviceSession(rawRefreshToken: string): IssuedDeviceCredentials {
    const clean = rawRefreshToken.trim()
    if (!clean) {
      throw new HubError('UNAUTHORIZED', 'Missing refresh token', 401)
    }
    const incomingHash = sha256Hex(clean)
    const nowMs = this.now()

    for (const record of this.doc.devices) {
      if (record.usedRefreshTokenHashes.some((oldHash) => safeEqualHex(oldHash, incomingHash))) {
        if (record.revokedAtMs === undefined) {
          record.revokedAtMs = nowMs
          this.terminateStreams((s) => s.deviceId === record.deviceId, 'DEVICE_REVOKED')
          this.appendEvent({
            tenantId: record.tenantId,
            conversationId: '__hub__',
            conversationSeq: 0,
            type: 'device.revoked',
            actorId: record.ownerId,
            deviceId: record.deviceId,
            occurredAtMs: nowMs,
            visibility: { mode: 'restricted', allowedParticipantIds: [record.ownerId] },
            payload: { revokedDeviceId: record.deviceId, reason: 'refresh_token_reuse' }
          })
        }
        this.recordAudit({
          action: 'session.replay_revoked',
          outcome: 'deny',
          tenantId: record.tenantId,
          actorId: record.ownerId,
          deviceId: record.deviceId,
          reasonCode: 'REPLAY_DETECTED',
          summary: `Replayed refresh token detected; device ${record.deviceId} auto-revoked`
        })
        throw new HubError(
          'REPLAY_DETECTED',
          'Refresh token reuse detected; device grant has been revoked',
          401
        )
      }

      if (safeEqualHex(record.refreshTokenHash, incomingHash)) {
        if (record.revokedAtMs !== undefined) {
          throw new HubError('DEVICE_REVOKED', `Device ${record.deviceId} has been revoked`, 401)
        }
        if (nowMs >= record.refreshExpiresAtMs) {
          this.recordAudit({
            action: 'auth.expired',
            outcome: 'deny',
            tenantId: record.tenantId,
            actorId: record.ownerId,
            deviceId: record.deviceId,
            reasonCode: 'TOKEN_EXPIRED',
            summary: `Expired refresh token rejected for device ${record.deviceId}`
          })
          throw new HubError('TOKEN_EXPIRED', 'Refresh token has expired; re-pair device', 401)
        }

        const nextAccessToken = `hubacc_${randomBytes(32).toString('base64url')}`
        const nextRefreshToken = `hubref_${randomBytes(32).toString('base64url')}`
        const nextSigningKey = randomBytes(32).toString('base64url')
        record.usedRefreshTokenHashes.push(record.refreshTokenHash)
        if (record.usedRefreshTokenHashes.length > 32) {
          record.usedRefreshTokenHashes = record.usedRefreshTokenHashes.slice(-32)
        }
        record.sessionId = `sess_${generateUuidV7(nowMs)}`
        record.accessTokenHash = sha256Hex(nextAccessToken)
        record.accessExpiresAtMs = nowMs + this.accessTtlMs
        record.refreshTokenHash = sha256Hex(nextRefreshToken)
        record.refreshExpiresAtMs = nowMs + this.refreshTtlMs
        record.signingKeyBase64Url = nextSigningKey
        record.lastSeenAtMs = nowMs

        this.recordAudit({
          action: 'session.refreshed',
          outcome: 'allow',
          tenantId: record.tenantId,
          actorId: record.ownerId,
          deviceId: record.deviceId,
          summary: `Rotated session credentials for device ${record.deviceId}`
        })
        return {
          device: toDeviceView(record),
          accessToken: nextAccessToken,
          refreshToken: nextRefreshToken,
          signingKeyBase64Url: nextSigningKey,
          credential: toSessionCredential(record)
        }
      }
    }

    this.recordAudit({
      action: 'auth.failed',
      outcome: 'deny',
      reasonCode: 'UNAUTHORIZED',
      summary: 'Unknown refresh token rejected'
    })
    throw new HubError('UNAUTHORIZED', 'Invalid refresh token', 401)
  }

  revokeDevice(
    ownerId: string,
    deviceId: string,
    actorDeviceId = 'hub-admin',
    tenantId?: string
  ): DeviceGrantView {
    const record = this.doc.devices.find((d) => d.deviceId === deviceId)
    if (!record) {
      throw new HubError('NOT_FOUND', `Device not found: ${deviceId}`, 404)
    }
    const expectedTenant = tenantId ? normalizeTenant(tenantId) : record.tenantId
    if (record.ownerId !== ownerId || record.tenantId !== expectedTenant) {
      this.recordAudit({
        action: 'acl.denied',
        outcome: 'deny',
        tenantId: expectedTenant,
        actorId: ownerId,
        deviceId: actorDeviceId,
        resourceId: deviceId,
        reasonCode: 'FORBIDDEN',
        summary: `Cross-account device revoke denied for target ${deviceId}`
      })
      throw new HubError('FORBIDDEN', 'Only the device owner may revoke this device', 403)
    }
    if (record.revokedAtMs === undefined) {
      const nowMs = this.now()
      record.revokedAtMs = nowMs
      const closedStreams = this.terminateStreams(
        (s) => s.deviceId === deviceId,
        'DEVICE_REVOKED'
      )
      this.appendEvent({
        tenantId: record.tenantId,
        conversationId: '__hub__',
        conversationSeq: 0,
        type: 'device.revoked',
        actorId: ownerId,
        deviceId: actorDeviceId,
        occurredAtMs: nowMs,
        visibility: { mode: 'restricted', allowedParticipantIds: [ownerId] },
        payload: { revokedDeviceId: deviceId }
      })
      this.recordAudit({
        action: 'device.revoked',
        outcome: 'allow',
        tenantId: record.tenantId,
        actorId: ownerId,
        deviceId: actorDeviceId,
        resourceId: deviceId,
        summary: `Revoked device ${deviceId} (terminated ${closedStreams} active streams)`
      })
    }
    return toDeviceView(record)
  }

  listDevices(ownerId: string, tenantId?: string): DeviceGrantView[] {
    const t = normalizeTenant(tenantId)
    return this.doc.devices
      .filter((d) => d.ownerId === ownerId && d.tenantId === t)
      .map(toDeviceView)
  }

  // ---------------------------------------------------------------------------
  // Live Push Stream Subscriptions (Instant Cut-Off on Revoke / Leave)
  // ---------------------------------------------------------------------------

  openStream(ctx: RequestContext, conversationId: string): HubPushStream {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)

    const streamId = `str_${generateUuidV7(this.now())}`
    const visiblePos = this.countVisibleEvents(tenantId, conversationId, ctx.actorId)
    const activeStreams = this.activeStreams
    const recordAudit = this.recordAudit.bind(this)

    const sub: InternalStreamSubscription = {
      streamId,
      tenantId,
      conversationId,
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      _closed: false,
      _closeReason: undefined,
      _delivered: [],
      _visiblePos: visiblePos,
      get closed() {
        return this._closed
      },
      get closeReason() {
        return this._closeReason
      },
      get delivered() {
        return this._delivered
      },
      close(reason = 'CLIENT_CLOSED') {
        if (this._closed) return
        this._closed = true
        this._closeReason = reason
        activeStreams.delete(streamId)
        recordAudit({
          action: 'stream.closed',
          outcome: 'allow',
          tenantId,
          actorId: ctx.actorId,
          deviceId: ctx.deviceId,
          conversationId,
          resourceId: streamId,
          reasonCode: reason,
          summary: `Closed live sync stream ${streamId}: ${reason}`
        })
      }
    }
    this.activeStreams.set(streamId, sub)
    return sub
  }

  // ---------------------------------------------------------------------------
  // Attachments (Inherit Parent Message Audience + Room/Tenant Isolation)
  // ---------------------------------------------------------------------------

  attachToMessage(ctx: RequestContext, input: AttachToMessageInput): HubAttachmentRecord {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, input.conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)
    this.enforceSecretGuard(ctx, input.name, undefined, input.conversationId)

    const key = convCompositeKey(tenantId, input.conversationId)
    const messages = this.doc.messagesByConversation[key] ?? []
    const parent = messages.find((m) => m.messageId === input.parentMessageId)
    if (!parent || parent.status === 'deleted') {
      throw new HubError('NOT_FOUND', `Parent message not found or deleted: ${input.parentMessageId}`, 404)
    }

    const nowMs = this.now()
    const attachmentId = input.attachmentId ?? `att_${generateUuidV7(nowMs)}`
    if (this.doc.attachments.some((a) => a.tenantId === tenantId && a.attachmentId === attachmentId)) {
      throw new HubError('CONFLICT', `Attachment already exists: ${attachmentId}`, 409)
    }

    const record: HubAttachmentRecord = {
      attachmentId,
      tenantId,
      accountId: conv.accountId,
      conversationId: conv.conversationId,
      parentMessageId: parent.messageId,
      name: input.name.trim() || 'attachment',
      mimeType: input.mimeType.trim() || 'application/octet-stream',
      sizeBytes: Buffer.byteLength(input.data, 'utf8'),
      data: input.data,
      createdAtMs: nowMs,
      createdBy: ctx.actorId
    }
    this.doc.attachments.push(record)
    conv.latestSeq += 1
    conv.updatedAtMs = nowMs
    // Attachment event inherits parent message visibility!
    this.appendEvent(
      {
        tenantId,
        conversationId: conv.conversationId,
        conversationSeq: conv.latestSeq,
        type: 'attachment.attached',
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        occurredAtMs: nowMs,
        visibility: parent.visibility,
        payload: {
          attachmentId: record.attachmentId,
          parentMessageId: record.parentMessageId,
          name: record.name,
          mimeType: record.mimeType,
          sizeBytes: record.sizeBytes
        }
      },
      conv
    )
    this.persist()
    return clone(record)
  }

  /**
   * Authorizes & fetches an attachment:
   * - Verifies tenant, room membership, attachment room ownership, AND parent message visibility!
   * - Raw attachment ID alone NEVER grants cross-room, cross-tenant, or restricted-parent access.
   */
  fetchAttachment(
    ctx: RequestContext,
    conversationId: string,
    attachmentId: string,
    options: { requireExplicitGrant?: boolean } = {}
  ): HubAttachmentRecord {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)

    const attachment = this.doc.attachments.find(
      (a) =>
        a.tenantId === tenantId &&
        a.conversationId === conversationId &&
        a.attachmentId === attachmentId
    )
    if (!attachment) {
      this.recordAudit({
        action: 'attachment.denied',
        outcome: 'deny',
        tenantId,
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        conversationId,
        resourceId: attachmentId,
        reasonCode: 'FORBIDDEN',
        summary: `Attachment ${attachmentId} not found in authorized tenant/room`
      })
      throw new HubError('FORBIDDEN', `Not authorized to access attachment "${attachmentId}"`, 403)
    }

    const key = convCompositeKey(tenantId, conversationId)
    const parent = (this.doc.messagesByConversation[key] ?? []).find(
      (m) => m.messageId === attachment.parentMessageId
    )
    if (!parent || parent.status === 'deleted' || !canActorSeeVisibility(ctx.actorId, parent.visibility)) {
      this.recordAudit({
        action: 'attachment.denied',
        outcome: 'deny',
        tenantId,
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        conversationId,
        resourceId: attachmentId,
        reasonCode: 'FORBIDDEN',
        summary: `Attachment ${attachmentId} blocked by parent message audience restriction`
      })
      throw new HubError('FORBIDDEN', 'Not authorized to access attachment for restricted parent message', 403)
    }

    if (options.requireExplicitGrant) {
      this.authorizeResourceAccess(ctx, {
        conversationId,
        resourceKind: 'attachment',
        resourceId: attachmentId
      })
    } else {
      this.recordAudit({
        action: 'attachment.authorized',
        outcome: 'allow',
        tenantId,
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        conversationId,
        resourceId: attachmentId,
        summary: `Authorized attachment ${attachmentId} via parent message audience`
      })
    }
    return clone(attachment)
  }

  // ---------------------------------------------------------------------------
  // Server-Side Tool & Attachment Grants
  // ---------------------------------------------------------------------------

  grantResourcePermission(ctx: RequestContext, input: GrantResourceInput): ResourcePermissionGrant {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, input.conversationId)
    const caller = this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)
    if (caller.role !== 'owner' && caller.role !== 'admin') {
      throw new HubError('FORBIDDEN', 'Only owner/admin may grant tool or attachment permissions', 403)
    }
    if (!conv.participants.some((p) => p.participantId === input.participantId && p.leftAtMs === undefined)) {
      throw new HubError('INVALID_INPUT', 'Grant target must be an active participant in the conversation', 400)
    }
    const nowMs = this.now()
    const grant: ResourcePermissionGrant = {
      grantId: `grt_${generateUuidV7(nowMs)}`,
      tenantId,
      accountId: conv.accountId,
      ownerId: ctx.actorId,
      conversationId: input.conversationId,
      participantId: input.participantId,
      ...(input.deviceId ? { deviceId: input.deviceId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      resourceKind: input.resourceKind,
      resourceId: input.resourceId.trim(),
      createdAtMs: nowMs,
      ...(input.ttlMs !== undefined ? { expiresAtMs: nowMs + Math.max(1, input.ttlMs) } : {})
    }
    this.doc.resourceGrants.push(grant)
    this.persist()
    return clone(grant)
  }

  revokeResourcePermission(ctx: RequestContext, grantId: string): ResourcePermissionGrant {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const grant = this.doc.resourceGrants.find((g) => g.tenantId === tenantId && g.grantId === grantId)
    if (!grant) {
      throw new HubError('NOT_FOUND', `Permission grant not found: ${grantId}`, 404)
    }
    if (grant.ownerId !== ctx.actorId) {
      throw new HubError('FORBIDDEN', 'Only grant owner may revoke this permission', 403)
    }
    grant.revokedAtMs = this.now()
    this.persist()
    return clone(grant)
  }

  authorizeResourceAccess(
    ctx: RequestContext,
    input: {
      conversationId: string
      resourceKind: 'tool' | 'attachment'
      resourceId: string
      agentId?: string
    }
  ): ResourcePermissionGrant {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, input.conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)

    const nowMs = this.now()
    const matching = this.doc.resourceGrants.find(
      (g) =>
        g.tenantId === tenantId &&
        g.conversationId === input.conversationId &&
        g.participantId === ctx.actorId &&
        g.resourceKind === input.resourceKind &&
        g.resourceId === input.resourceId &&
        g.revokedAtMs === undefined &&
        (g.expiresAtMs === undefined || nowMs <= g.expiresAtMs) &&
        (g.deviceId === undefined || g.deviceId === ctx.deviceId) &&
        (g.agentId === undefined || g.agentId === input.agentId)
    )

    if (!matching) {
      this.recordAudit({
        action: input.resourceKind === 'tool' ? 'tool.denied' : 'attachment.denied',
        outcome: 'deny',
        tenantId,
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        conversationId: input.conversationId,
        resourceId: input.resourceId,
        reasonCode: 'FORBIDDEN',
        summary: `Unauthorized ${input.resourceKind} access blocked: ${input.resourceId}`
      })
      throw new HubError(
        'FORBIDDEN',
        `Not authorized to access ${input.resourceKind} "${input.resourceId}" in conversation ${input.conversationId}`,
        403
      )
    }

    this.recordAudit({
      action: input.resourceKind === 'tool' ? 'tool.authorized' : 'attachment.authorized',
      outcome: 'allow',
      tenantId,
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      conversationId: input.conversationId,
      resourceId: input.resourceId,
      summary: `Authorized ${input.resourceKind} access via grant ${matching.grantId}`
    })
    return clone(matching)
  }

  // ---------------------------------------------------------------------------
  // Conversations & Membership ACL
  // ---------------------------------------------------------------------------

  createConversation(
    ctx: RequestContext,
    input: CreateConversationInput
  ): MutationResult<HubConversation> {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const accountId = ctx.accountId?.trim() || ctx.actorId
    const nowMs = this.now()
    const title = input.title.trim()
    if (!title || title.length > 160) {
      throw new HubError('INVALID_INPUT', 'Conversation title must be 1-160 characters', 400)
    }
    this.enforceSecretGuard(ctx, title)

    const seenIds = new Set<string>()
    const participants: HubParticipant[] = []
    for (const p of input.participants) {
      if (!isValidEntityId(p.participantId)) {
        throw new HubError('INVALID_INPUT', `Invalid participantId: ${p.participantId}`, 400)
      }
      if (seenIds.has(p.participantId)) continue
      seenIds.add(p.participantId)
      participants.push({
        participantId: p.participantId,
        kind: p.kind,
        role: p.role,
        displayName: p.displayName.trim() || p.participantId,
        ...(p.platformId ? { platformId: p.platformId } : {}),
        ...(p.accountId ? { accountId: p.accountId } : {}),
        joinedAtMs: nowMs
      })
    }
    if (!seenIds.has(ctx.actorId)) {
      throw new HubError('INVALID_INPUT', 'Conversation creator must be included in participants', 400)
    }
    if (input.kind === 'dm' && participants.length !== 2) {
      throw new HubError('INVALID_INPUT', 'DM conversations must have exactly 2 participants', 400)
    }

    const ledgerKey = input.idempotencyKey
      ? this.makeIdempotencyLedgerKey(
          'createConversation',
          ctx,
          input.conversationId ?? '__new__',
          input.idempotencyKey
        )
      : undefined
    const payloadHash = sha256Hex(
      JSON.stringify({
        tenantId,
        conversationId: input.conversationId ?? null,
        kind: input.kind,
        title,
        participants: participants.map((p) => [p.participantId, p.kind, p.role, p.displayName]),
        parentConversationId: input.parentConversationId ?? null,
        parentMessageId: input.parentMessageId ?? null
      })
    )
    const existing = this.lookupIdempotent<HubConversation>(ledgerKey, payloadHash, nowMs)
    if (existing) return existing

    const conversationId = input.conversationId ?? createConversationId(nowMs)
    if (
      this.doc.conversations.some(
        (c) => c.tenantId === tenantId && c.conversationId === conversationId
      )
    ) {
      throw new HubError('CONFLICT', `Conversation already exists: ${conversationId}`, 409)
    }

    const conv: HubConversation = {
      tenantId,
      accountId,
      conversationId,
      kind: input.kind,
      title,
      createdBy: ctx.actorId,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      latestSeq: 1,
      ...(input.parentConversationId ? { parentConversationId: input.parentConversationId } : {}),
      ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
      participants
    }

    const key = convCompositeKey(tenantId, conversationId)
    this.doc.conversations.push(conv)
    this.doc.messagesByConversation[key] = []
    this.doc.minRetainedSeqByConversation[key] = 0

    const event = this.appendEvent(
      {
        tenantId,
        conversationId,
        conversationSeq: 1,
        type: 'conversation.created',
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        occurredAtMs: nowMs,
        idempotencyKey: input.idempotencyKey,
        visibility: { mode: 'all' },
        payload: {
          kind: conv.kind,
          title: conv.title,
          participantIds: conv.participants.map((p) => p.participantId)
        }
      },
      conv
    )
    this.recordIdempotent(ledgerKey, payloadHash, event.eventId, conv, nowMs)
    this.persist()
    return { data: clone(conv), event: clone(event), deduplicated: false }
  }

  addParticipant(
    ctx: RequestContext,
    conversationId: string,
    participant: {
      participantId: string
      kind: ParticipantKind
      role: ParticipantRole
      displayName: string
      platformId?: string
      accountId?: string
    }
  ): MutationResult<HubParticipant> {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, conversationId)
    const caller = this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)
    if (caller.role !== 'owner' && caller.role !== 'admin') {
      throw new HubError('FORBIDDEN', 'Only owner/admin may add participants', 403)
    }
    if (conv.kind === 'dm') {
      throw new HubError('CONFLICT', 'Cannot add a third participant to a DM conversation', 409)
    }
    const existing = conv.participants.find(
      (p) => p.participantId === participant.participantId && p.leftAtMs === undefined
    )
    if (existing) {
      throw new HubError('CONFLICT', `Participant already active: ${participant.participantId}`, 409)
    }
    const nowMs = this.now()
    const added: HubParticipant = {
      participantId: participant.participantId,
      kind: participant.kind,
      role: participant.role,
      displayName: participant.displayName.trim() || participant.participantId,
      ...(participant.platformId ? { platformId: participant.platformId } : {}),
      ...(participant.accountId ? { accountId: participant.accountId } : {}),
      joinedAtMs: nowMs
    }
    conv.participants.push(added)
    conv.latestSeq += 1
    conv.updatedAtMs = nowMs
    const event = this.appendEvent(
      {
        tenantId,
        conversationId,
        conversationSeq: conv.latestSeq,
        type: 'participant.added',
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        occurredAtMs: nowMs,
        visibility: { mode: 'all' },
        payload: { participant: added }
      },
      conv
    )
    this.persist()
    return { data: clone(added), event: clone(event), deduplicated: false }
  }

  updateParticipant(
    ctx: RequestContext,
    conversationId: string,
    participantId: string,
    patch: { role?: ParticipantRole; muted?: boolean }
  ): MutationResult<HubParticipant> {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, conversationId)
    const caller = this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)
    if (caller.role !== 'owner' && caller.role !== 'admin') {
      throw new HubError('FORBIDDEN', 'Only owner/admin may update participant roles or mute state', 403)
    }
    const target = conv.participants.find(
      (p) => p.participantId === participantId && p.leftAtMs === undefined
    )
    if (!target) {
      throw new HubError('NOT_FOUND', `Active participant not found: ${participantId}`, 404)
    }
    if (patch.role !== undefined) target.role = patch.role
    if (patch.muted !== undefined) target.muted = patch.muted
    const nowMs = this.now()
    conv.latestSeq += 1
    conv.updatedAtMs = nowMs
    const event = this.appendEvent(
      {
        tenantId,
        conversationId,
        conversationSeq: conv.latestSeq,
        type: 'participant.updated',
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        occurredAtMs: nowMs,
        visibility: { mode: 'all' },
        payload: { participantId, patch }
      },
      conv
    )
    this.persist()
    return { data: clone(target), event: clone(event), deduplicated: false }
  }

  removeParticipant(
    ctx: RequestContext,
    conversationId: string,
    participantId: string
  ): MutationResult<HubParticipant> {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, conversationId)
    const caller = this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)
    if (ctx.actorId !== participantId && caller.role !== 'owner' && caller.role !== 'admin') {
      throw new HubError('FORBIDDEN', 'Only owner/admin or self may remove a participant', 403)
    }
    const target = conv.participants.find(
      (p) => p.participantId === participantId && p.leftAtMs === undefined
    )
    if (!target) {
      throw new HubError('NOT_FOUND', `Active participant not found: ${participantId}`, 404)
    }
    const nowMs = this.now()
    target.leftAtMs = nowMs
    // Immediately terminate active push streams for the removed/departing member!
    this.terminateStreams(
      (s) =>
        s.tenantId === tenantId &&
        s.conversationId === conversationId &&
        s.actorId === participantId,
      'MEMBERSHIP_REVOKED'
    )
    conv.latestSeq += 1
    conv.updatedAtMs = nowMs
    const event = this.appendEvent(
      {
        tenantId,
        conversationId,
        conversationSeq: conv.latestSeq,
        type: 'participant.removed',
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        occurredAtMs: nowMs,
        visibility: { mode: 'all' },
        payload: { participantId }
      },
      conv
    )
    this.persist()
    return { data: clone(target), event: clone(event), deduplicated: false }
  }

  // ---------------------------------------------------------------------------
  // Messages: Post, Edit (OCC + Delete-Wins), Soft-Delete & Offline Mutation
  // ---------------------------------------------------------------------------

  postMessage(ctx: RequestContext, input: PostMessageInput): MutationResult<HubMessage> {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, input.conversationId)
    const caller = this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)
    if (caller.role === 'observer') {
      throw new HubError('FORBIDDEN', 'Observer participants cannot post messages', 403)
    }
    if (caller.muted) {
      throw new HubError('FORBIDDEN', 'Muted participants cannot post messages', 403)
    }

    const text = input.text
    if (typeof text !== 'string' || text.trim().length === 0 || text.length > MAX_TEXT_CHARS) {
      throw new HubError('INVALID_INPUT', 'Message text must be non-empty and within 64 KiB', 400)
    }
    this.enforceSecretGuard(ctx, text, input.metadata, input.conversationId)

    const visibility = this.normalizeVisibility(conv, ctx.actorId, input.visibility)
    const nowMs = this.now()
    const ledgerKey = input.idempotencyKey
      ? this.makeIdempotencyLedgerKey('postMessage', ctx, input.conversationId, input.idempotencyKey)
      : undefined
    const payloadHash = sha256Hex(
      JSON.stringify({
        tenantId,
        conversationId: input.conversationId,
        text,
        threadId: input.threadId ?? null,
        parentMessageId: input.parentMessageId ?? null,
        replyToMessageId: input.replyToMessageId ?? null,
        visibility,
        externalRef: input.externalRef ?? null
      })
    )
    const existing = this.lookupIdempotent<HubMessage>(ledgerKey, payloadHash, nowMs)
    if (existing) return existing

    const key = convCompositeKey(tenantId, input.conversationId)
    const convMessages = (this.doc.messagesByConversation[key] ??= [])
    if (input.replyToMessageId && !convMessages.some((m) => m.messageId === input.replyToMessageId)) {
      throw new HubError('NOT_FOUND', `replyToMessageId not found: ${input.replyToMessageId}`, 404)
    }
    if (input.parentMessageId && !convMessages.some((m) => m.messageId === input.parentMessageId)) {
      throw new HubError('NOT_FOUND', `parentMessageId not found: ${input.parentMessageId}`, 404)
    }

    conv.latestSeq += 1
    conv.updatedAtMs = nowMs
    const messageId = createMessageId(nowMs)
    const contentSha256 = sha256Hex(text)

    const event = this.appendEvent(
      {
        tenantId,
        conversationId: conv.conversationId,
        conversationSeq: conv.latestSeq,
        type: 'message.created',
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        occurredAtMs: nowMs,
        idempotencyKey: input.idempotencyKey,
        visibility,
        payload: {
          messageId,
          threadId: input.threadId,
          parentMessageId: input.parentMessageId,
          replyToMessageId: input.replyToMessageId,
          authorId: ctx.actorId,
          authorKind: caller.kind,
          text,
          version: 1,
          contentSha256,
          ...(input.externalRef ? { externalRef: input.externalRef } : {})
        }
      },
      conv
    )

    const message: HubMessage = {
      tenantId,
      messageId,
      conversationId: conv.conversationId,
      seq: conv.latestSeq,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
      ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
      authorId: ctx.actorId,
      authorKind: caller.kind,
      authorDeviceId: ctx.deviceId,
      text,
      version: 1,
      status: 'active',
      visibility,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      revisions: [
        {
          version: 1,
          text,
          editedBy: ctx.actorId,
          editedAtMs: nowMs,
          deviceId: ctx.deviceId
        }
      ],
      audit: {
        createdEventId: event.eventId,
        createdBy: ctx.actorId,
        createdDeviceId: ctx.deviceId,
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        lastEventId: event.eventId,
        contentSha256
      },
      ...(input.externalRef ? { externalRef: clone(input.externalRef) } : {})
    }

    convMessages.push(message)
    this.recordIdempotent(ledgerKey, payloadHash, event.eventId, message, nowMs)
    this.persist()
    return { data: clone(message), event: clone(event), deduplicated: false }
  }

  editMessage(ctx: RequestContext, input: EditMessageInput): MutationResult<HubMessage> {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, input.conversationId)
    const caller = this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)
    const text = input.text
    if (typeof text !== 'string' || text.trim().length === 0 || text.length > MAX_TEXT_CHARS) {
      throw new HubError('INVALID_INPUT', 'Edited message text must be non-empty and within 64 KiB', 400)
    }
    if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw new HubError('INVALID_INPUT', 'expectedVersion must be a positive integer', 400)
    }
    this.enforceSecretGuard(ctx, text, input.metadata, input.conversationId)

    const nowMs = this.now()
    const ledgerKey = input.idempotencyKey
      ? this.makeIdempotencyLedgerKey('editMessage', ctx, input.conversationId, input.idempotencyKey)
      : undefined
    const payloadHash = sha256Hex(
      JSON.stringify({
        tenantId,
        conversationId: input.conversationId,
        messageId: input.messageId,
        text,
        expectedVersion: input.expectedVersion
      })
    )
    const existing = this.lookupIdempotent<HubMessage>(ledgerKey, payloadHash, nowMs)
    if (existing) return existing

    const key = convCompositeKey(tenantId, input.conversationId)
    const convMessages = this.doc.messagesByConversation[key] ?? []
    const message = convMessages.find((m) => m.messageId === input.messageId)
    if (!message) {
      throw new HubError('NOT_FOUND', `Message not found: ${input.messageId}`, 404)
    }
    if (message.authorId !== ctx.actorId && caller.role !== 'owner' && caller.role !== 'admin') {
      throw new HubError('FORBIDDEN', 'Only author or owner/admin may edit this message', 403)
    }
    if (message.status === 'deleted') {
      throw new HubError('DELETED_CONFLICT', 'Cannot edit a deleted message (delete-wins)', 409, {
        messageId: message.messageId,
        deletedAtMs: message.deletedAtMs,
        deletedBy: message.deletedBy
      })
    }
    if (message.version !== input.expectedVersion) {
      throw new HubError(
        'VERSION_CONFLICT',
        `Version conflict: expected ${input.expectedVersion}, current is ${message.version}`,
        409,
        {
          messageId: message.messageId,
          expectedVersion: input.expectedVersion,
          currentVersion: message.version,
          currentText: message.text,
          updatedAtMs: message.updatedAtMs
        }
      )
    }

    conv.latestSeq += 1
    conv.updatedAtMs = nowMs
    const nextVersion = message.version + 1
    const contentSha256 = sha256Hex(text)

    const event = this.appendEvent(
      {
        tenantId,
        conversationId: conv.conversationId,
        conversationSeq: conv.latestSeq,
        type: 'message.edited',
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        occurredAtMs: nowMs,
        idempotencyKey: input.idempotencyKey,
        visibility: message.visibility,
        payload: {
          messageId: message.messageId,
          previousVersion: message.version,
          version: nextVersion,
          text,
          contentSha256
        }
      },
      conv
    )

    message.text = text
    message.version = nextVersion
    message.updatedAtMs = nowMs
    message.revisions.push({
      version: nextVersion,
      text,
      editedBy: ctx.actorId,
      editedAtMs: nowMs,
      deviceId: ctx.deviceId
    })
    message.audit.lastEventId = event.eventId
    message.audit.contentSha256 = contentSha256

    this.recordIdempotent(ledgerKey, payloadHash, event.eventId, message, nowMs)
    this.persist()
    return { data: clone(message), event: clone(event), deduplicated: false }
  }

  deleteMessage(ctx: RequestContext, input: DeleteMessageInput): MutationResult<HubMessage> {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, input.conversationId)
    const caller = this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)
    const reason = input.reason?.trim()
    if (reason) this.enforceSecretGuard(ctx, reason, undefined, input.conversationId)

    const nowMs = this.now()
    const ledgerKey = input.idempotencyKey
      ? this.makeIdempotencyLedgerKey('deleteMessage', ctx, input.conversationId, input.idempotencyKey)
      : undefined
    const payloadHash = sha256Hex(
      JSON.stringify({
        tenantId,
        conversationId: input.conversationId,
        messageId: input.messageId,
        reason: reason ?? null
      })
    )
    const existing = this.lookupIdempotent<HubMessage>(ledgerKey, payloadHash, nowMs)
    if (existing) return existing

    const key = convCompositeKey(tenantId, input.conversationId)
    const convMessages = this.doc.messagesByConversation[key] ?? []
    const message = convMessages.find((m) => m.messageId === input.messageId)
    if (!message) {
      throw new HubError('NOT_FOUND', `Message not found: ${input.messageId}`, 404)
    }
    if (message.authorId !== ctx.actorId && caller.role !== 'owner' && caller.role !== 'admin') {
      throw new HubError('FORBIDDEN', 'Only author or owner/admin may delete this message', 403)
    }

    if (message.status === 'deleted') {
      const priorDeleteEvent = this.doc.events.find(
        (e) => e.eventId === message.audit.lastEventId
      )
      return {
        data: clone(message),
        event: priorDeleteEvent
          ? clone(priorDeleteEvent)
          : {
              eventId: message.audit.lastEventId,
              tenantId,
              logSeq: this.doc.minRetainedLogSeq,
              conversationId: conv.conversationId,
              conversationSeq: message.seq,
              type: 'message.deleted',
              actorId: message.deletedBy ?? ctx.actorId,
              deviceId: ctx.deviceId,
              occurredAtMs: message.deletedAtMs ?? nowMs,
              visibility: clone(message.visibility),
              payload: { messageId: message.messageId }
            },
        deduplicated: true
      }
    }

    conv.latestSeq += 1
    conv.updatedAtMs = nowMs

    const event = this.appendEvent(
      {
        tenantId,
        conversationId: conv.conversationId,
        conversationSeq: conv.latestSeq,
        type: 'message.deleted',
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        occurredAtMs: nowMs,
        idempotencyKey: input.idempotencyKey,
        visibility: message.visibility,
        payload: {
          messageId: message.messageId,
          deletedBy: ctx.actorId,
          ...(reason ? { reason } : {})
        }
      },
      conv
    )

    message.status = 'deleted'
    message.text = ''
    message.deletedAtMs = nowMs
    message.deletedBy = ctx.actorId
    message.updatedAtMs = nowMs
    message.revisions = message.revisions.map((rev) => ({ ...rev, text: '' }))
    message.audit.lastEventId = event.eventId
    if (reason) message.audit.deletedAuditReason = reason

    this.recordIdempotent(ledgerKey, payloadHash, event.eventId, message, nowMs)
    this.recordAudit({
      action: 'message.deleted',
      outcome: 'allow',
      tenantId,
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      conversationId: conv.conversationId,
      resourceId: message.messageId,
      summary: `Soft-deleted message ${message.messageId} (content scrubbed, audit retained)`
    })
    return { data: clone(message), event: clone(event), deduplicated: false }
  }

  /** RHEA-615 aligned deterministic offline conflict resolver (idempotency + CAS + tombstone-wins). */
  applyOfflineMutation(ctx: RequestContext, mutation: OfflineMessageMutation): OfflineConflictOutcome {
    if (mutation.kind === 'retract') {
      const result = this.deleteMessage(ctx, {
        conversationId: mutation.conversationId,
        messageId: mutation.messageId,
        reason: mutation.reason,
        idempotencyKey: mutation.idempotencyKey
      })
      return result.deduplicated
        ? { status: 'deduplicated', currentVersion: result.data.version, eventId: result.event.eventId }
        : { status: 'applied', nextVersion: result.data.version, eventId: result.event.eventId }
    }
    try {
      const result = this.editMessage(ctx, {
        conversationId: mutation.conversationId,
        messageId: mutation.messageId,
        text: mutation.nextText ?? '',
        expectedVersion: mutation.baseVersion,
        idempotencyKey: mutation.idempotencyKey
      })
      return result.deduplicated
        ? { status: 'deduplicated', currentVersion: result.data.version, eventId: result.event.eventId }
        : { status: 'applied', nextVersion: result.data.version, eventId: result.event.eventId }
    } catch (error) {
      if (error instanceof HubError && error.code === 'DELETED_CONFLICT') {
        return { status: 'rejected_tombstoned', reason: error.message }
      }
      if (error instanceof HubError && error.code === 'VERSION_CONFLICT') {
        return {
          status: 'conflict_version_mismatch',
          expectedBaseVersion: mutation.baseVersion,
          currentVersion: Number(error.details?.['currentVersion'] ?? 0),
          serverText: String(error.details?.['currentText'] ?? '')
        }
      }
      throw error
    }
  }

  // ---------------------------------------------------------------------------
  // Authorize-Before-Project Sync, Bound Opaque Cursors & Previews
  // ---------------------------------------------------------------------------

  private countVisibleEvents(tenantId: string, conversationId: string, actorId: string): number {
    let count = 0
    for (const event of this.doc.events) {
      if (event.tenantId !== tenantId || event.conversationId !== conversationId) continue
      if (canActorSeeVisibility(actorId, event.visibility)) count += 1
    }
    return count
  }

  private buildWatermark(
    conv: HubConversation,
    ctx: RequestContext
  ): ConversationReadWatermark {
    const key = convCompositeKey(conv.tenantId, conv.conversationId)
    const visibleMessages = (this.doc.messagesByConversation[key] ?? []).filter((m) =>
      canActorSeeVisibility(ctx.actorId, m.visibility)
    )
    const cursor = this.doc.cursors.find(
      (c) =>
        c.tenantId === conv.tenantId &&
        c.deviceId === ctx.deviceId &&
        c.participantId === ctx.actorId &&
        c.conversationId === conv.conversationId
    )
    const lastReadSeq = cursor?.lastReadSeq ?? 0
    const lastDeliveredSeq = cursor?.lastAckedSeq ?? 0
    const unreadCount = visibleMessages.filter(
      (m) => m.status === 'active' && m.seq > lastReadSeq && m.authorId !== ctx.actorId
    ).length
    return {
      conversationId: conv.conversationId,
      principalId: ctx.actorId,
      lastReadSeq,
      lastDeliveredSeq,
      unreadCount,
      unreadMentionCount: 0,
      updatedAtMs: cursor?.updatedAtMs ?? conv.updatedAtMs
    }
  }

  pullConversationEvents(
    ctx: RequestContext,
    conversationId: string,
    options: { afterCursor?: string; limit?: number } = {}
  ): ConversationSyncPullResult {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)

    const scope = `conv:${conversationId}`
    let afterInternalSeq = 0
    let visiblePos = 0
    if (options.afterCursor) {
      const parsed = unsealBoundCursor(
        options.afterCursor,
        { tenantId, actorId: ctx.actorId, deviceId: ctx.deviceId, scope },
        this.cursorSecret
      )
      afterInternalSeq = parsed.internalSeq
      visiblePos = parsed.visiblePos
    }

    const limit = Math.min(MAX_PULL_LIMIT, Math.max(1, Math.floor(options.limit ?? DEFAULT_PULL_LIMIT)))
    const key = convCompositeKey(tenantId, conversationId)
    const minRetainedSeq = this.doc.minRetainedSeqByConversation[key] ?? 0

    if (afterInternalSeq < minRetainedSeq) {
      return {
        conversationId,
        opaqueCursor: sealBoundCursor(
          {
            v: 1,
            tenantId,
            actorId: ctx.actorId,
            deviceId: ctx.deviceId,
            scope,
            visiblePos,
            internalSeq: conv.latestSeq
          },
          this.cursorSecret
        ),
        requiresSnapshot: true,
        hasMore: false,
        events: []
      }
    }

    const visible: ProjectedHubEvent[] = []
    let nextInternalSeq = afterInternalSeq
    let hasMore = false

    for (const event of this.doc.events) {
      if (event.tenantId !== tenantId || event.conversationId !== conversationId) continue
      if (event.conversationSeq <= afterInternalSeq) continue

      if (!canActorSeeVisibility(ctx.actorId, event.visibility)) {
        if (visible.length < limit) {
          nextInternalSeq = event.conversationSeq
        }
        continue
      }

      if (visible.length >= limit) {
        hasMore = true
        break
      }
      visiblePos += 1
      visible.push(projectEventForPrincipal(event, visiblePos))
      nextInternalSeq = event.conversationSeq
    }

    return {
      conversationId,
      opaqueCursor: sealBoundCursor(
        {
          v: 1,
          tenantId,
          actorId: ctx.actorId,
          deviceId: ctx.deviceId,
          scope,
          visiblePos,
          internalSeq: nextInternalSeq
        },
        this.cursorSecret
      ),
      requiresSnapshot: false,
      hasMore,
      events: visible
    }
  }

  pullGlobalEvents(
    ctx: RequestContext,
    options: { afterCursor?: string; conversationIds?: readonly string[]; limit?: number } = {}
  ): GlobalSyncPullResult {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const scope = 'global'
    let afterLogSeq = 0
    let visiblePos = 0
    if (options.afterCursor) {
      const parsed = unsealBoundCursor(
        options.afterCursor,
        { tenantId, actorId: ctx.actorId, deviceId: ctx.deviceId, scope },
        this.cursorSecret
      )
      afterLogSeq = parsed.internalSeq
      visiblePos = parsed.visiblePos
    }
    const limit = Math.min(MAX_PULL_LIMIT, Math.max(1, Math.floor(options.limit ?? DEFAULT_PULL_LIMIT)))

    if (afterLogSeq < this.doc.minRetainedLogSeq) {
      return {
        opaqueCursor: sealBoundCursor(
          {
            v: 1,
            tenantId,
            actorId: ctx.actorId,
            deviceId: ctx.deviceId,
            scope,
            visiblePos,
            internalSeq: this.doc.latestLogSeq
          },
          this.cursorSecret
        ),
        requiresSnapshot: true,
        hasMore: false,
        events: []
      }
    }

    const filterConvIds = options.conversationIds ? new Set(options.conversationIds) : null
    const memberConvIds = new Set<string>()
    for (const conv of this.doc.conversations) {
      if (conv.tenantId !== tenantId) continue
      if (conv.participants.some((p) => p.participantId === ctx.actorId && p.leftAtMs === undefined)) {
        memberConvIds.add(conv.conversationId)
      }
    }

    const visible: ProjectedHubEvent[] = []
    let nextLogSeq = afterLogSeq
    let hasMore = false

    for (const event of this.doc.events) {
      if (event.logSeq <= afterLogSeq) continue
      const sameTenant = event.tenantId === tenantId
      const inScope =
        sameTenant &&
        (event.conversationId === '__hub__' || memberConvIds.has(event.conversationId)) &&
        (!filterConvIds || filterConvIds.has(event.conversationId))
      const allowed = inScope && canActorSeeVisibility(ctx.actorId, event.visibility)
      if (!allowed) {
        if (visible.length < limit) {
          nextLogSeq = event.logSeq
        }
        continue
      }
      if (visible.length >= limit) {
        hasMore = true
        break
      }
      visiblePos += 1
      visible.push(projectEventForPrincipal(event, visiblePos))
      nextLogSeq = event.logSeq
    }

    return {
      opaqueCursor: sealBoundCursor(
        {
          v: 1,
          tenantId,
          actorId: ctx.actorId,
          deviceId: ctx.deviceId,
          scope,
          visiblePos,
          internalSeq: nextLogSeq
        },
        this.cursorSecret
      ),
      requiresSnapshot: false,
      hasMore,
      events: visible
    }
  }

  getConversationSnapshot(ctx: RequestContext, conversationId: string): ConversationSnapshot {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)

    const key = convCompositeKey(tenantId, conversationId)
    const messages = (this.doc.messagesByConversation[key] ?? [])
      .filter((msg) => canActorSeeVisibility(ctx.actorId, msg.visibility))
      .map(clone)

    const visiblePos = this.countVisibleEvents(tenantId, conversationId, ctx.actorId)
    const resumeCursor = sealBoundCursor(
      {
        v: 1,
        tenantId,
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        scope: `conv:${conversationId}`,
        visiblePos,
        internalSeq: conv.latestSeq
      },
      this.cursorSecret
    )

    return {
      conversation: clone(conv),
      resumeCursor,
      messages,
      watermark: this.buildWatermark(conv, ctx)
    }
  }

  /** RHEA-615 aligned lightweight conversation list preview (authorize-before-project). */
  listConversationPreviews(ctx: RequestContext): LightweightConversationPreview[] {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const previews: LightweightConversationPreview[] = []

    for (const conv of this.doc.conversations) {
      if (conv.tenantId !== tenantId) continue
      const active = conv.participants.some(
        (p) => p.participantId === ctx.actorId && p.leftAtMs === undefined
      )
      if (!active) continue

      const key = convCompositeKey(tenantId, conv.conversationId)
      const visibleMessages = (this.doc.messagesByConversation[key] ?? []).filter(
        (m) => m.status === 'active' && canActorSeeVisibility(ctx.actorId, m.visibility)
      )
      const lastVisible = visibleMessages[visibleMessages.length - 1]
      const watermark = this.buildWatermark(conv, ctx)

      previews.push({
        conversationId: conv.conversationId,
        kind: conv.kind,
        title: conv.title,
        lastVisibleSeq: visibleMessages.length,
        ...(lastVisible
          ? {
              lastMessagePreview: lastVisible.text.slice(0, 140),
              lastMessageAuthor: lastVisible.authorId
            }
          : {}),
        lastActivityAtMs: lastVisible?.updatedAtMs ?? conv.updatedAtMs,
        unreadCount: watermark.unreadCount,
        pinned: Boolean(conv.pinned)
      })
    }

    return previews.sort((a, b) => b.lastActivityAtMs - a.lastActivityAtMs)
  }

  /** RHEA-615 aligned `HubEventStoreContract` adapter scoped to an authenticated principal. */
  createEventStoreContractAdapter(ctx: RequestContext): HubEventStoreContract {
    return {
      readEventsSince: async (request: SyncCursorRequest): Promise<SyncCursorResponse> => {
        const res = this.pullGlobalEvents(ctx, {
          afterCursor: request.afterCursor,
          conversationIds: request.conversationIds,
          limit: request.limit
        })
        const tenantId = normalizeTenant(ctx.tenantId)
        const watermarks = this.doc.conversations
          .filter(
            (c) =>
              c.tenantId === tenantId &&
              c.participants.some((p) => p.participantId === ctx.actorId && p.leftAtMs === undefined)
          )
          .map((c) => this.buildWatermark(c, ctx))
        return {
          events: res.events,
          nextCursor: res.opaqueCursor,
          hasMore: res.hasMore,
          watermarks,
          ...(res.requiresSnapshot
            ? { requiresFullResync: true, resyncReason: 'cursor_compacted' }
            : {})
        }
      },
      listConversationPreviews: async () => this.listConversationPreviews(ctx),
      getLatestVisibleCursor: async () => {
        const res = this.pullGlobalEvents(ctx, { limit: 200 })
        return res.opaqueCursor
      }
    }
  }

  ackCursor(ctx: RequestContext, input: AckCursorInput): DeviceCursorState {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, input.conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)

    const clampedAck = Math.min(conv.latestSeq, Math.max(0, Math.floor(input.lastAckedSeq)))
    const clampedRead =
      input.lastReadSeq !== undefined
        ? Math.min(clampedAck, Math.max(0, Math.floor(input.lastReadSeq)))
        : undefined
    const nowMs = this.now()

    let state = this.doc.cursors.find(
      (c) =>
        c.tenantId === tenantId &&
        c.deviceId === ctx.deviceId &&
        c.participantId === ctx.actorId &&
        c.conversationId === input.conversationId
    )
    if (!state) {
      state = {
        tenantId,
        deviceId: ctx.deviceId,
        participantId: ctx.actorId,
        conversationId: input.conversationId,
        lastAckedSeq: clampedAck,
        lastReadSeq: clampedRead ?? 0,
        updatedAtMs: nowMs
      }
      this.doc.cursors.push(state)
    } else {
      state.lastAckedSeq = Math.max(state.lastAckedSeq, clampedAck)
      if (clampedRead !== undefined) {
        state.lastReadSeq = Math.max(state.lastReadSeq, clampedRead)
      }
      state.updatedAtMs = nowMs
    }

    this.appendEvent(
      {
        tenantId,
        conversationId: conv.conversationId,
        conversationSeq: conv.latestSeq,
        type: 'cursor.acked',
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        occurredAtMs: nowMs,
        visibility: { mode: 'restricted', allowedParticipantIds: [ctx.actorId] },
        payload: {
          deviceId: ctx.deviceId,
          lastAckedSeq: state.lastAckedSeq,
          lastReadSeq: state.lastReadSeq
        }
      },
      conv
    )
    this.persist()
    return clone(state)
  }

  compactEventsUpTo(upToLogSeq: number): { prunedCount: number; minRetainedLogSeq: number } {
    const target = Math.min(this.doc.latestLogSeq, Math.max(0, Math.floor(upToLogSeq)))
    if (target <= this.doc.minRetainedLogSeq) {
      return { prunedCount: 0, minRetainedLogSeq: this.doc.minRetainedLogSeq }
    }

    let prunedCount = 0
    const kept: HubEvent[] = []
    for (const event of this.doc.events) {
      if (event.logSeq <= target) {
        prunedCount += 1
        if (event.conversationId !== '__hub__') {
          const key = convCompositeKey(event.tenantId, event.conversationId)
          const prev = this.doc.minRetainedSeqByConversation[key] ?? 0
          if (event.conversationSeq > prev) {
            this.doc.minRetainedSeqByConversation[key] = event.conversationSeq
          }
        }
      } else {
        kept.push(event)
      }
    }
    this.doc.events = kept
    this.doc.minRetainedLogSeq = target
    this.persist()
    return { prunedCount, minRetainedLogSeq: this.doc.minRetainedLogSeq }
  }

  getStats(): {
    latestLogSeq: number
    minRetainedLogSeq: number
    conversationCount: number
    retainedEventCount: number
    deviceCount: number
    auditEntryCount: number
    activeStreamCount: number
  } {
    return {
      latestLogSeq: this.doc.latestLogSeq,
      minRetainedLogSeq: this.doc.minRetainedLogSeq,
      conversationCount: this.doc.conversations.length,
      retainedEventCount: this.doc.events.length,
      deviceCount: this.doc.devices.length,
      auditEntryCount: this.doc.auditLog.length,
      activeStreamCount: this.activeStreams.size
    }
  }

  private normalizeVisibility(
    conv: HubConversation,
    actorId: string,
    raw?: MessageVisibility
  ): MessageVisibility {
    if (!raw || raw.mode === 'all') return { mode: 'all' }
    const activeIds = new Set(
      conv.participants.filter((p) => p.leftAtMs === undefined).map((p) => p.participantId)
    )
    const allowed = new Set<string>([actorId])
    for (const id of raw.allowedParticipantIds) {
      if (!activeIds.has(id)) {
        throw new HubError(
          'INVALID_INPUT',
          `Visibility target is not an active participant: ${id}`,
          400
        )
      }
      allowed.add(id)
    }
    return { mode: 'restricted', allowedParticipantIds: [...allowed] }
  }
}
