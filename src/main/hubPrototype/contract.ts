/**
 * Temporary minimal Hub & Event Protocol contract for the standalone RHEA-614 prototype.
 *
 * PARALLEL WORK BOUNDARY:
 * - RHEA-615 (PR #6 `d4bee77`) owns the formal shared protocol package (`src/shared/hub/types.ts`).
 * - RHEA-622 (PR #5 `c2a3ac5`) owns the independent security harness (`tests/hub-security/`).
 * - This file mirrors the exact RHEA-615 contract semantics (`HubEventStoreContract`,
 *   `SyncCursorRequest`/`Response`, `LightweightConversationPreview`, `ConversationReadWatermark`,
 *   `ShortLivedSessionCredential`, `SignedSyncEnvelope`, `OfflineMessageMutation`) inside our
 *   isolated `src/main/hubPrototype/` module so PR #5, PR #6, and this PR merge with zero conflicts.
 */

export type ConversationKind = 'dm' | 'group' | 'delegation'

export type ParticipantKind = 'human' | 'bot'

export type ParticipantRole = 'owner' | 'admin' | 'member' | 'bot' | 'observer'

export interface HubParticipant {
  participantId: string
  kind: ParticipantKind
  role: ParticipantRole
  displayName: string
  platformId?: string
  accountId?: string
  muted?: boolean
  joinedAtMs: number
  leftAtMs?: number
}

export interface HubConversation {
  tenantId: string
  accountId: string
  conversationId: string
  kind: ConversationKind
  title: string
  createdBy: string
  createdAtMs: number
  updatedAtMs: number
  latestSeq: number
  pinned?: boolean
  parentConversationId?: string
  parentMessageId?: string
  participants: HubParticipant[]
}

export type MessageVisibility =
  | { mode: 'all' }
  | { mode: 'restricted'; allowedParticipantIds: readonly string[] }

export type MessageStatus = 'active' | 'deleted'

export interface MessageRevision {
  version: number
  /** Scrubbed to `""` when soft-deleted; immutable audit digest remains intact. */
  text: string
  editedBy: string
  editedAtMs: number
  deviceId: string
}

export interface MessageAuditMeta {
  createdEventId: string
  createdBy: string
  createdDeviceId: string
  idempotencyKey?: string
  lastEventId: string
  contentSha256: string
  deletedAuditReason?: string
}

export interface ExternalTaskLink {
  provider: 'multica' | 'external'
  externalId: string
  url?: string
  revision?: number
  status?: string
}

export interface HubAttachmentRecord {
  attachmentId: string
  tenantId: string
  accountId: string
  conversationId: string
  parentMessageId: string
  name: string
  mimeType: string
  sizeBytes: number
  /** Synthetic content payload or opaque URI reference (never returned without parent+room auth). */
  data: string
  createdAtMs: number
  createdBy: string
}

export interface HubMessage {
  tenantId: string
  messageId: string
  conversationId: string
  /** Server-assigned monotonic per-conversation sequence number (>= 1). */
  seq: number
  threadId?: string
  parentMessageId?: string
  replyToMessageId?: string
  authorId: string
  authorKind: ParticipantKind
  authorDeviceId: string
  text: string
  version: number
  status: MessageStatus
  visibility: MessageVisibility
  createdAtMs: number
  updatedAtMs: number
  deletedAtMs?: number
  deletedBy?: string
  revisions: MessageRevision[]
  audit: MessageAuditMeta
  externalRef?: ExternalTaskLink
}

export type HubEventType =
  | 'conversation.created'
  | 'participant.added'
  | 'participant.updated'
  | 'participant.removed'
  | 'message.created'
  | 'message.edited'
  | 'message.deleted'
  | 'attachment.attached'
  | 'cursor.acked'
  | 'device.registered'
  | 'device.revoked'

export interface HubEvent {
  eventId: string
  tenantId: string
  /** Server-assigned global monotonic Hub log sequence number (>= 1). */
  logSeq: number
  conversationId: string
  /** Per-conversation monotonic sequence number (0 for device-level events). */
  conversationSeq: number
  type: HubEventType
  actorId: string
  deviceId: string
  occurredAtMs: number
  idempotencyKey?: string
  visibility: MessageVisibility
  payload: Record<string, unknown>
}

/** Projected event delivered to a client after authorize-before-project filtering. */
export interface ProjectedHubEvent {
  eventId: string
  conversationId: string
  /** Monotonic per-principal visible index (never leaks count of hidden/restricted events). */
  visibleSeq: number
  type: HubEventType
  actorId: string
  occurredAtMs: number
  payload: Record<string, unknown>
}

export type DeviceScope =
  | 'sync:read'
  | 'sync:write'
  | 'device:manage'
  | 'tool:invoke'
  | 'attachment:read'

export type HubAuthAction = 'read' | 'write' | 'execute' | 'sync'

export interface DeviceGrantRecord {
  deviceId: string
  tenantId: string
  accountId: string
  ownerId: string
  deviceName: string
  platform: 'mac' | 'windows' | 'linux' | 'ios' | 'android' | 'web' | 'cli'
  /** Optional connection/peer identity bound during pairing (prevents cross-peer token theft). */
  boundPeerId?: string
  accessTokenHash: string
  accessExpiresAtMs: number
  refreshTokenHash: string
  refreshExpiresAtMs: number
  usedRefreshTokenHashes: string[]
  /** Per-session HMAC-SHA256 signing key (base64url) for `SignedSyncEnvelope` verification. */
  signingKeyBase64Url: string
  lastClientSeq: number
  sessionId: string
  scopes: DeviceScope[]
  createdAtMs: number
  lastSeenAtMs: number
  revokedAtMs?: number
}

export interface DeviceGrantView {
  deviceId: string
  tenantId: string
  accountId: string
  ownerId: string
  deviceName: string
  platform: DeviceGrantRecord['platform']
  boundPeerId?: string
  sessionId: string
  accessExpiresAtMs: number
  refreshExpiresAtMs: number
  scopes: DeviceScope[]
  createdAtMs: number
  lastSeenAtMs: number
  revokedAtMs?: number
}

/** RHEA-615 aligned short-lived session credential view. */
export interface ShortLivedSessionCredential {
  sessionTokenId: string
  tenantId: string
  accountId: string
  principalId: string
  deviceId: string
  issuedAtMs: number
  expiresAtMs: number
  revokedAtMs?: number
  scopes: readonly DeviceScope[]
}

/** RHEA-615 + RHEA-622 aligned cryptographically signed sync/RPC envelope. */
export interface SignedSyncEnvelope {
  envelopeId: string
  tenantId: string
  accountId: string
  deviceId: string
  sessionId: string
  nonce: string
  clientSeq: number
  sentAtMs: number
  resourceType: 'room' | 'account' | 'device' | 'tool' | 'attachment'
  resourceId: string
  action: HubAuthAction
  payloadHash: string
  /** Hex-encoded HMAC-SHA256 computed with the device's active session `signingKeyBase64Url`. */
  hmacSignature: string
}

export interface PairingChallengeView {
  challengeId: string
  tenantId: string
  accountId: string
  ownerId: string
  boundPeerId?: string
  pairingToken: string
  expiresAtMs: number
  allowedScopes: DeviceScope[]
}

export interface ResourcePermissionGrant {
  grantId: string
  tenantId: string
  accountId: string
  ownerId: string
  conversationId: string
  participantId: string
  deviceId?: string
  /** Optional agent identifier required for tool dispatch (e.g., `reader`). */
  agentId?: string
  resourceKind: 'tool' | 'attachment'
  resourceId: string
  createdAtMs: number
  expiresAtMs?: number
  revokedAtMs?: number
}

export interface DeviceCursorState {
  tenantId: string
  deviceId: string
  participantId: string
  conversationId: string
  lastAckedSeq: number
  lastReadSeq: number
  updatedAtMs: number
}

/** RHEA-615 aligned per-principal read watermark. */
export interface ConversationReadWatermark {
  conversationId: string
  principalId: string
  lastReadSeq: number
  lastDeliveredSeq: number
  unreadCount: number
  unreadMentionCount: number
  updatedAtMs: number
}

/** RHEA-615 aligned lightweight conversation preview (authorize-before-project). */
export interface LightweightConversationPreview {
  conversationId: string
  kind: ConversationKind
  title: string
  lastVisibleSeq: number
  lastMessagePreview?: string
  lastMessageAuthor?: string
  lastActivityAtMs: number
  unreadCount: number
  pinned: boolean
}

export interface ConversationSyncPullResult {
  conversationId: string
  /** Principal- and scope-bound HMAC opaque cursor (prevents leaking hidden event counts). */
  opaqueCursor: string
  requiresSnapshot: boolean
  hasMore: boolean
  events: ProjectedHubEvent[]
}

export interface GlobalSyncPullResult {
  /** Principal- and scope-bound HMAC opaque global cursor. */
  opaqueCursor: string
  requiresSnapshot: boolean
  hasMore: boolean
  events: ProjectedHubEvent[]
}

/** RHEA-615 aligned SyncCursorRequest / SyncCursorResponse + HubEventStoreContract. */
export interface SyncCursorRequest {
  afterCursor?: string
  conversationIds?: readonly string[]
  limit?: number
}

export interface SyncCursorResponse {
  events: readonly ProjectedHubEvent[]
  nextCursor: string
  hasMore: boolean
  watermarks: readonly ConversationReadWatermark[]
  requiresFullResync?: boolean
  resyncReason?: string
}

export interface HubEventStoreContract {
  readEventsSince(request: SyncCursorRequest): Promise<SyncCursorResponse>
  listConversationPreviews(): Promise<readonly LightweightConversationPreview[]>
  getLatestVisibleCursor(): Promise<string>
}

/** RHEA-615 aligned OfflineMessageMutation & deterministic conflict outcomes. */
export interface OfflineMessageMutation {
  mutationId: string
  idempotencyKey: string
  conversationId: string
  messageId: string
  kind: 'edit' | 'retract'
  baseVersion: number
  nextText?: string
  reason?: string
}

export type OfflineConflictOutcome =
  | { status: 'applied'; nextVersion: number; eventId: string }
  | { status: 'deduplicated'; currentVersion: number; eventId: string }
  | { status: 'rejected_tombstoned'; reason: string }
  | { status: 'conflict_version_mismatch'; expectedBaseVersion: number; currentVersion: number; serverText: string }

export interface ConversationSnapshot {
  conversation: HubConversation
  /** Principal- and scope-bound opaque cursor to resume incremental sync after this snapshot. */
  resumeCursor: string
  messages: HubMessage[]
  watermark: ConversationReadWatermark
}

export interface StreamDeliveryFrame {
  kind: 'event' | 'patch'
  conversationId: string
  opaqueCursor: string
  event: ProjectedHubEvent
}

export interface HubPushStream {
  readonly streamId: string
  readonly tenantId: string
  readonly conversationId: string
  readonly actorId: string
  readonly deviceId: string
  readonly closed: boolean
  readonly closeReason?: string
  readonly delivered: readonly StreamDeliveryFrame[]
  close(reason?: string): void
}

export type HubErrorCode =
  | 'UNAUTHORIZED'
  | 'TOKEN_EXPIRED'
  | 'URL_TOKEN_FORBIDDEN'
  | 'FORBIDDEN'
  | 'DEVICE_REVOKED'
  | 'REPLAY_DETECTED'
  | 'SIGNATURE_INVALID'
  | 'INVALID_CURSOR'
  | 'RATE_LIMITED'
  | 'TLS_REQUIRED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'VERSION_CONFLICT'
  | 'DELETED_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'SECRET_REJECTED'
  | 'INVALID_INPUT'
  | 'CURSOR_EXPIRED'

export class HubError extends Error {
  readonly code: HubErrorCode
  readonly status: number
  readonly details?: Record<string, unknown>

  constructor(code: HubErrorCode, message: string, status: number, details?: Record<string, unknown>) {
    super(message)
    this.name = 'HubError'
    this.code = code
    this.status = status
    this.details = details
  }
}

export interface RequestContext {
  tenantId?: string
  accountId?: string
  actorId: string
  deviceId: string
  peerId?: string
}

export interface CreateConversationInput {
  conversationId?: string
  kind: ConversationKind
  title: string
  participants: Array<{
    participantId: string
    kind: ParticipantKind
    role: ParticipantRole
    displayName: string
    platformId?: string
    accountId?: string
  }>
  parentConversationId?: string
  parentMessageId?: string
  idempotencyKey?: string
}

export interface PostMessageInput {
  conversationId: string
  text: string
  threadId?: string
  parentMessageId?: string
  replyToMessageId?: string
  visibility?: MessageVisibility
  metadata?: Record<string, unknown>
  externalRef?: ExternalTaskLink
  idempotencyKey?: string
}

export interface EditMessageInput {
  conversationId: string
  messageId: string
  text: string
  expectedVersion: number
  metadata?: Record<string, unknown>
  idempotencyKey?: string
}

export interface DeleteMessageInput {
  conversationId: string
  messageId: string
  reason?: string
  idempotencyKey?: string
}

export interface AckCursorInput {
  conversationId: string
  lastAckedSeq: number
  lastReadSeq?: number
}

export interface MutationResult<T> {
  data: T
  event: HubEvent
  deduplicated: boolean
}
