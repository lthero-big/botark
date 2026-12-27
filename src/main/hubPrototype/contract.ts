/**
 * Standalone Hub Prototype Contract — converged onto `src/shared/hub/types.ts` (Single SSOT).
 *
 * Canonical domain/auth primitives (`ConversationKind`, `ParticipantRole`, `HubAuthAction`,
 * `HubAuthResourceType`, `HubSyncSecurityDenyCode`, `PublicSyncErrorCode`, `HubHandshakeInfo`,
 * `HubProfile`) are imported directly from `../../shared/hub/types.ts` via type-only imports
 * so this module compiles under `tsconfig.node.json`, `vitest`, AND native Node 22 strip-types
 * (`node --test scripts/test-hub-prototype.ts`), and remains language-agnostic for future Rust Hub.
 */
import type {
  AccountCollaborationMode,
  AccountCollaborationModeInput,
  BotCapabilityTag,
  BotExecutionLocality,
  BotOnlineStatus,
  BotRouteTuple,
  ConversationKind,
  ErasableContentStore as CanonicalErasableContentStore,
  EventLogStore as CanonicalEventLogStore,
  ExecutionNodeOnlineStatus,
  HubAccountCollaborationPolicy,
  HubAuthAction,
  HubAuthResourceType,
  HubBotDirectoryItem,
  HubExecutionNodeStatus,
  HubHandshakeInfo,
  HubPlatformId,
  HubProfile,
  HubSyncSecurityDenyCode,
  HubTransportCapability,
  ParticipantRole,
  PublicSyncErrorCode,
  SecurityStateStore as CanonicalSecurityStateStore,
  WorkspaceContactAction,
  WorkspaceContactGrant
} from '../../shared/hub/types.ts'

export type {
  AccountCollaborationMode,
  AccountCollaborationModeInput,
  BotCapabilityTag,
  BotExecutionLocality,
  BotOnlineStatus,
  BotRouteTuple,
  CanonicalErasableContentStore,
  CanonicalEventLogStore,
  CanonicalSecurityStateStore,
  ConversationKind,
  ExecutionNodeOnlineStatus,
  HubAccountCollaborationPolicy,
  HubAuthAction,
  HubAuthResourceType,
  HubBotDirectoryItem,
  HubExecutionNodeStatus,
  HubHandshakeInfo,
  HubPlatformId,
  HubProfile,
  HubSyncSecurityDenyCode,
  HubTransportCapability,
  ParticipantRole,
  PublicSyncErrorCode,
  WorkspaceContactAction,
  WorkspaceContactGrant
}

export type ParticipantKind = 'human' | 'bot'

export type HubGroupMode = 'auto' | 'manual'

export interface InternalBotAuthor {
  authorId: string
  authorKind: 'bot'
  authorDisplayName: string
  authorRoute: BotRouteTuple
}

export interface HubParticipant {
  participantId: string
  kind: ParticipantKind
  role: ParticipantRole
  displayName: string
  platformId?: string
  accountId?: string
  accountAlias?: string
  /** Canonical 4-tuple `(hubId, providerId, accountId, botId)` for bot participants. */
  route?: BotRouteTuple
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
  /** `true` once a human explicitly renames this conversation; prevents auto-sync bot renames from overwriting it. */
  titleCustomized?: boolean
  /** Canonical 4-tuple of the primary bot participant in a 1:1 DM conversation. */
  primaryBotRoute?: BotRouteTuple
  createdBy: string
  createdAtMs: number
  updatedAtMs: number
  latestSeq: number
  pinned?: boolean
  /** Group conversation routing mode (`auto` autonomous handoff vs `manual` targeted only). */
  groupMode?: HubGroupMode
  /** Upper bound on autonomous relay turns for group chats (1..24, default 8). */
  maxTurns?: number
  parentConversationId?: string
  parentMessageId?: string
  participants: HubParticipant[]
}

export type MessageVisibility =
  | { mode: 'all' }
  | { mode: 'restricted'; allowedParticipantIds: readonly string[] }

export type MessageStatus = 'active' | 'deleted'

export interface MessageRevisionMeta {
  version: number
  /** Pointer into `ErasableContentStore` (physically shredded on soft-delete). */
  contentSlotId: string
  editedBy: string
  editedAtMs: number
  deviceId: string
}

export interface MessageRevision {
  version: number
  /** Resolved from `ErasableContentStore`; empty string once physically shredded. */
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
  /** Stored via `ErasableContentStore` slot so parent-message erasure shreds attachment content too. */
  contentSlotId: string
  createdAtMs: number
  createdBy: string
}

export interface HubAttachmentView {
  attachmentId: string
  tenantId: string
  accountId: string
  conversationId: string
  parentMessageId: string
  name: string
  mimeType: string
  sizeBytes: number
  data: string
  createdAtMs: number
  createdBy: string
}

/** Internal metadata record; raw bodies live strictly in `ErasableContentStore`. */
export interface HubMessageRecord {
  tenantId: string
  messageId: string
  conversationId: string
  seq: number
  threadId?: string
  parentMessageId?: string
  replyToMessageId?: string
  authorId: string
  authorKind: ParticipantKind
  authorDisplayName?: string
  authorRoute?: BotRouteTuple
  authorDeviceId: string
  currentContentSlotId: string
  version: number
  status: MessageStatus
  visibility: MessageVisibility
  metadata?: Record<string, unknown>
  createdAtMs: number
  updatedAtMs: number
  deletedAtMs?: number
  deletedBy?: string
  revisions: MessageRevisionMeta[]
  audit: MessageAuditMeta
  externalRef?: ExternalTaskLink
}

export interface HubMessage {
  tenantId: string
  messageId: string
  conversationId: string
  seq: number
  threadId?: string
  parentMessageId?: string
  replyToMessageId?: string
  authorId: string
  authorKind: ParticipantKind
  authorDisplayName?: string
  authorRoute?: BotRouteTuple
  authorDeviceId: string
  text: string
  version: number
  status: MessageStatus
  visibility: MessageVisibility
  metadata?: Record<string, unknown>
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
  | 'conversation.updated'
  | 'bot.updated'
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
  | 'delegation.created'
  | 'delegation.revoked'
  | 'account.collaboration_updated'
  | 'node.status_updated'

/**
 * Append-only event metadata stored in `EventLogStore`.
 * Never embeds erasable message plaintext directly — references `contentSlotId`
 * in `ErasableContentStore` so physical erasure never conflicts with append-only logs.
 */
export interface HubEvent {
  eventId: string
  tenantId: string
  logSeq: number
  conversationId: string
  conversationSeq: number
  type: HubEventType
  actorId: string
  deviceId: string
  occurredAtMs: number
  idempotencyKey?: string
  visibility: MessageVisibility
  /** Optional erasable slot pointer resolved at projection time (empty once shredded). */
  contentSlotId?: string
  payload: Record<string, unknown>
}

export interface ProjectedHubEvent {
  eventId: string
  conversationId: string
  /** Monotonic per-principal visible position (never leaks hidden/restricted event counts). */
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

export interface ReplayWindowState {
  highestSeq: number
  /** Hex-encoded 64-bit bitmap (bit 0 = highestSeq, bit k = highestSeq - k). */
  windowBitmapHex: string
}

export interface DeviceGrantRecord {
  deviceId: string
  tenantId: string
  accountId: string
  ownerId: string
  deviceName: string
  platform: 'mac' | 'windows' | 'linux' | 'ios' | 'android' | 'web' | 'cli'
  boundPeerId?: string
  /** SHA-256 fingerprint of the device's session/identity signing key. */
  deviceKeyFingerprint: string
  accessTokenHash: string
  accessExpiresAtMs: number
  refreshTokenHash: string
  refreshExpiresAtMs: number
  usedRefreshTokenHashes: string[]
  signingKeyBase64Url: string
  /** 64-wide sliding window bitmap allowing concurrent out-of-order HTTP/2 mobile requests. */
  replayWindow: ReplayWindowState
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
  deviceKeyFingerprint: string
  sessionId: string
  accessExpiresAtMs: number
  refreshExpiresAtMs: number
  scopes: DeviceScope[]
  createdAtMs: number
  lastSeenAtMs: number
  revokedAtMs?: number
}

export interface ShortLivedSessionCredential {
  sessionTokenId: string
  tenantId: string
  accountId: string
  principalId: string
  deviceId: string
  deviceKeyFingerprint: string
  issuedAtMs: number
  expiresAtMs: number
  revokedAtMs?: number
  scopes: readonly DeviceScope[]
}

export interface SignedSyncEnvelope {
  envelopeId: string
  tenantId: string
  accountId: string
  deviceId: string
  deviceKeyFingerprint: string
  sessionId: string
  nonce: string
  clientSeq: number
  sentAtMs: number
  resourceType: HubAuthResourceType
  resourceId: string
  action: HubAuthAction
  payloadHash: string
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

export interface ConversationReadWatermark {
  conversationId: string
  principalId: string
  lastReadSeq: number
  lastDeliveredSeq: number
  unreadCount: number
  unreadMentionCount: number
  updatedAtMs: number
}

export interface LightweightConversationPreview {
  conversationId: string
  kind: ConversationKind
  title: string
  titleCustomized?: boolean
  primaryBotRoute?: BotRouteTuple
  lastVisibleSeq: number
  lastMessagePreview?: string
  lastMessageAuthor?: string
  lastActivityAtMs: number
  unreadCount: number
  pinned: boolean
}

export interface ConversationSyncPullResult {
  conversationId: string
  opaqueCursor: string
  requiresSnapshot: boolean
  hasMore: boolean
  events: ProjectedHubEvent[]
}

export interface GlobalSyncPullResult {
  opaqueCursor: string
  requiresSnapshot: boolean
  hasMore: boolean
  events: ProjectedHubEvent[]
}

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
  | {
      status: 'conflict_version_mismatch'
      expectedBaseVersion: number
      currentVersion: number
      /** Omitted if caller no longer has visibility on the message. */
      serverText?: string
    }

export interface ConversationSnapshot {
  conversation: HubConversation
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

export interface WsTicketView {
  ticketId: string
  ticket: string
  deviceId: string
  tenantId: string
  accountId: string
  expiresAtMs: number
  wsPath: string
}

export interface HubBotRouteReceipt {
  route: BotRouteTuple
  routeKey: string
  displayName: string
  accountAlias: string
  providerId: HubPlatformId
  locality: BotExecutionLocality
  executionNodeId?: string
  deliveryStatus: 'routed_cloud' | 'routed_local_node' | 'node_offline_queueable'
  queueable: boolean
  errorCode?: 'EXECUTION_NODE_OFFLINE'
  errorMessage?: string
}

export interface HubDelegationRecord {
  delegationId: string
  tenantId: string
  hubId: string
  sourceConversationId: string
  delegationConversationId: string
  callerAccountId: string
  callerActorId: string
  callerRoute?: BotRouteTuple
  targetRoute: BotRouteTuple
  targetRouteKey: string
  targetDisplayName: string
  targetAccountAlias: string
  targetProviderId: HubPlatformId
  locality: BotExecutionLocality
  executionNodeId?: string
  instruction: string
  status: 'completed' | 'queued' | 'revoked'
  replyText?: string
  createdAtMs: number
  updatedAtMs: number
  revokedAtMs?: number
  revokedReason?: string
  provenance: {
    hubId: string
    providerId: HubPlatformId
    accountId: string
    botId: string
    accountAlias: string
    displayName: string
    impersonationForbidden: true
  }
}

export interface WorkspaceActionResult {
  requestId: string
  workspaceId: string
  grantId: string
  source: BotRouteTuple
  target: BotRouteTuple
  action: Exclude<WorkspaceContactAction, 'DIRECTORY'>
  status: 'accepted' | 'completed'
  deduplicated: boolean
  routingReceipt: HubBotRouteReceipt
  delegationId?: string
  delegationConversationId?: string
  conversationId?: string
}

export interface AccountCollaborationImpact {
  previousMode?: AccountCollaborationMode
  previousWorkspaceId?: string
  previousRevision?: string
  nextMode: AccountCollaborationMode
  nextWorkspaceId?: string
  nextRevision: string
  revokedGroupConversationIds: string[]
  revokedDelegationIds: string[]
  revokedGrantIds: string[]
  closedStreamCount: number
  dmHistoryMigrated: false
  credentialsIsolated: true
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
  | 'EXECUTION_NODE_OFFLINE'
  | 'AMBIGUOUS_NAME_ROUTING_FORBIDDEN'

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
    accountAlias?: string
    route?: BotRouteTuple
  }>
  parentConversationId?: string
  parentMessageId?: string
  groupMode?: HubGroupMode
  maxTurns?: number
  idempotencyKey?: string
}

export interface PostMessageInput {
  conversationId: string
  /** Optional client-generated stable message ID for strict message-ID idempotent deduplication. */
  messageId?: string
  text: string
  threadId?: string
  parentMessageId?: string
  replyToMessageId?: string
  visibility?: MessageVisibility
  /** Explicit 4-tuple `@` mentions `(hubId, providerId, accountId, botId)`. Name-only mentions are rejected. */
  mentions?: readonly BotRouteTuple[]
  metadata?: Record<string, unknown>
  externalRef?: ExternalTaskLink
  idempotencyKey?: string
}

export interface OfflineQueueCreateItem {
  kind: 'create'
  mutationId: string
  messageId?: string
  idempotencyKey: string
  text: string
  threadId?: string
  parentMessageId?: string
  replyToMessageId?: string
  visibility?: MessageVisibility
}

export interface OfflineQueueEditItem {
  kind: 'edit'
  mutationId: string
  idempotencyKey: string
  messageId: string
  baseVersion: number
  nextText: string
}

export interface OfflineQueueRetractItem {
  kind: 'retract'
  mutationId: string
  idempotencyKey: string
  messageId: string
  baseVersion: number
  reason?: string
}

export type OfflineQueueReplayItem =
  | OfflineQueueCreateItem
  | OfflineQueueEditItem
  | OfflineQueueRetractItem

export interface OfflineQueueReplayItemOutcome {
  mutationId: string
  kind: OfflineQueueReplayItem['kind']
  status:
    | 'applied'
    | 'deduplicated'
    | 'conflict_version_mismatch'
    | 'rejected_tombstoned'
    | 'idempotency_conflict'
    | 'error'
  messageId?: string
  seq?: number
  version?: number
  currentVersion?: number
  serverText?: string
  errorCode?: string
  errorMessage?: string
}

export interface OfflineQueueReplayResult {
  conversationId: string
  resumeCursor: string
  latestSeq: number
  outcomes: OfflineQueueReplayItemOutcome[]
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
