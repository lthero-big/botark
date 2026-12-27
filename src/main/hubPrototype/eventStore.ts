/**
 * Standalone Hub Storage, Event Log & Security Engine Prototype (RHEA-614).
 *
 * Adversarial-review-hardened architecture (zero SQL/DB lock-in, zero external deps):
 * - Three separated minimal storage abstractions:
 *   1. `EventLogStore`: append-only event metadata (NEVER embeds erasable message plaintext)
 *   2. `ErasableContentStore`: physically erasable content slots (`put`/`get`/`shred`)
 *   3. `SecurityStateStore`: durable devices, revocations, pairing tickets, seen nonces,
 *      64-wide replay windows, idempotency ledger, resource grants, and structured audit log
 * - 64-wide sliding-window bitmap + persisted time-window nonce dedup (allows concurrent
 *   mobile HTTP/2 out-of-order `clientSeq` while blocking replays across restarts)
 * - Cryptographic HMAC-SHA256 `SignedSyncEnvelope` + `deviceKeyFingerprint` verification
 * - Multi-tenant `(tenantId, accountId)` same-name isolation + real-time membership checks
 * - Authorize-before-project + principal/scope-bound HMAC opaque cursors
 * - Live push stream subscriptions with instant cut-off on device revoke or room leave
 * - Visibility-gated offline conflict resolution (idempotency + CAS + tombstone-wins)
 * - Strictly allowlisted structured audit log (zero raw/truncated text)
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  HubError,
  type AccountCollaborationImpact,
  type AccountCollaborationMode,
  type AccountCollaborationModeInput,
  type AckCursorInput,
  type BotCapabilityTag,
  type BotExecutionLocality,
  type BotOnlineStatus,
  type BotRouteTuple,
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
  type ExecutionNodeOnlineStatus,
  type GlobalSyncPullResult,
  type HubAccountCollaborationPolicy,
  type HubAttachmentRecord,
  type HubAttachmentView,
  type HubAuthAction,
  type HubBotDirectoryItem,
  type HubBotRouteReceipt,
  type HubConversation,
  type HubDelegationRecord,
  type HubEvent,
  type HubEventStoreContract,
  type HubExecutionNodeStatus,
  type HubGroupMode,
  type HubMessage,
  type HubMessageRecord,
  type HubParticipant,
  type HubPlatformId,
  type HubPushStream,
  type InternalBotAuthor,
  type LightweightConversationPreview,
  type MessageVisibility,
  type MutationResult,
  type OfflineConflictOutcome,
  type OfflineMessageMutation,
  type OfflineQueueReplayItem,
  type OfflineQueueReplayItemOutcome,
  type OfflineQueueReplayResult,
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
  type SyncCursorResponse,
  type WorkspaceActionResult,
  type WorkspaceContactAction,
  type WorkspaceContactGrant,
  type WsTicketView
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
import type {
  BotConversationCursor,
  DelegationResponse,
  DelegationTraceHop
} from '../../shared/hub/types.ts'
import {
  computeKeyFingerprint,
  createFileHubStores,
  createInitialReplayWindow,
  createInMemoryHubStores,
  normalizeAuditAction,
  normalizeAuditReason,
  ReplayGuard,
  sealBoundCursor,
  unsealBoundCursor,
  verifyAndAdvanceReplayWindow,
  verifySyncEnvelopeSignature,
  type EventLogSnapshot,
  type HubStorageBundle,
  type PersistedDelegationApproval,
  type PersistedDelegationGuardState,
  type PersistedDelegationIdempotencyEntry,
  type PersistedHubRoomMemory,
  type SecurityAuditAction,
  type SecurityAuditEntry,
  type SecurityAuditReason,
  type SecurityStateSnapshot
} from './security.ts'

const DEFAULT_TENANT_ID = 'default'
const DEFAULT_HUB_ID = 'hub-local-default'
const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_MAX_IDEMPOTENCY_ENTRIES = 4096
const DEFAULT_HTTP_REPLAY_SKEW_MS = 60 * 1000
const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000
const DEFAULT_ACCESS_TTL_MS = 15 * 60 * 1000
const DEFAULT_REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000
const DEFAULT_WS_TICKET_TTL_MS = 30 * 1000
const DEFAULT_PULL_LIMIT = 50
const MAX_PULL_LIMIT = 200
const MAX_TEXT_CHARS = 64 * 1024
const MAX_AUDIT_ENTRIES = 4096
const ALLOWED_PLATFORMS = new Set(['mac', 'windows', 'linux', 'ios', 'android', 'web', 'cli'])
const ALLOWED_NODE_PLATFORMS = new Set(['mac', 'windows', 'linux'])
const ALLOWED_BOT_PLATFORMS = new Set<HubPlatformId>([
  'meta-muse',
  'grok',
  'hark',
  'dot',
  'hermes',
  'antigravity',
  'cue',
  'ds-bot',
  'gemini',
  'gemini-web',
  'qwen',
  'doubao',
  'orca',
  'today'
])

export interface HubStoreOptions {
  /** Stable identifier of this standalone Hub instance (bound into 4-tuple bot routes & handshake). */
  hubId?: string
  /** Inject custom `EventLogStore` + `ErasableContentStore` + `SecurityStateStore`. */
  stores?: HubStorageBundle
  /** Directory path shorthand creating the 3 separated atomic `0600` file stores. */
  dirPath?: string
  /** Optional 32-byte base64url AES-256-GCM key encrypting all 3 file stores at rest. */
  encryptionKeyBase64Url?: string
  now?: () => number
  idempotencyTtlMs?: number
  maxIdempotencyEntries?: number
  accessTtlMs?: number
  refreshTtlMs?: number
  pairingTtlMs?: number
}

export interface StreamEventCallbacks {
  onFrame?: (frame: StreamDeliveryFrame) => void
  onClose?: (reason: string) => void
}

export interface DeviceRevocationNotification {
  tenantId: string
  deviceId: string
  reason: 'device_revoked' | 'token_expired'
  occurredAtMs: number
}

export interface SetAccountCollaborationInput {
  accountId?: string
  accountAlias?: string
  providerId?: HubPlatformId
  collaborationMode?: AccountCollaborationModeInput
  workspaceMode?: AccountCollaborationModeInput
  workspaceId?: string | null
  revision?: string
  denied?: readonly WorkspaceContactAction[]
  idempotencyKey?: string
}

export interface ExecuteWorkspaceActionInput {
  requestId: string
  workspaceId: string
  grantId: string
  source: BotRouteTuple
  target: BotRouteTuple
  action: WorkspaceContactAction
  request?: string
  conversationId?: string
}

export interface RegisterHubBotInput {
  providerId: HubPlatformId
  botId: string
  displayName: string
  locality?: BotExecutionLocality
  executionNodeId?: string
  onlineStatus?: BotOnlineStatus
  capabilities?: readonly BotCapabilityTag[]
  acceptsDelegation?: boolean
  enabled?: boolean
}

export interface ReportExecutionNodeInput {
  nodeId: string
  displayName: string
  platform: 'mac' | 'windows' | 'linux'
  status: ExecutionNodeOnlineStatus
  exposedBotKeys?: readonly string[]
  offlineReason?: string
}

export interface CreateDelegationInput {
  sourceConversationId: string
  targetRoute: BotRouteTuple
  callerRoute?: BotRouteTuple
  instruction: string
  idempotencyKey?: string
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
  _accountId?: string
  _onFrame?: (frame: StreamDeliveryFrame) => void
  _onClose?: (reason: string) => void
}

const ALLOWED_WORKSPACE_ACTIONS = new Set<WorkspaceContactAction>([
  'DIRECTORY',
  'MESSAGE',
  'GROUP',
  'DELEGATE'
])
const DEFAULT_WORKSPACE_GRANT_TTL_MS = 5 * 60 * 1000

function normalizeCollaborationMode(
  raw: unknown
): AccountCollaborationMode {
  if (raw === 'shared_workspace') return 'shared_workspace'
  if (raw === 'isolated_account' || raw === 'isolated') return 'isolated_account'
  throw new HubError(
    'INVALID_INPUT',
    `Invalid workspaceMode/collaborationMode: ${String(raw)} (expected "shared_workspace" | "isolated_account" | "isolated")`,
    400
  )
}

function normalizeDeniedActions(raw: unknown): WorkspaceContactAction[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new HubError('INVALID_INPUT', 'denied must be an array of ContactAction values', 400)
  }
  const out = new Set<WorkspaceContactAction>()
  for (const item of raw) {
    if (typeof item !== 'string' || !ALLOWED_WORKSPACE_ACTIONS.has(item as WorkspaceContactAction)) {
      throw new HubError('INVALID_INPUT', `Unsupported workspace ContactAction: ${String(item)}`, 400)
    }
    out.add(item as WorkspaceContactAction)
  }
  return [...out]
}

function buildBotRouteKey(tuple: BotRouteTuple): string {
  return `${tuple.hubId}::${tuple.providerId}::${tuple.accountId}::${tuple.botId}`
}

function normalizeRouteTuple(raw: unknown, expectedHubId: string): BotRouteTuple {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HubError(
      'AMBIGUOUS_NAME_ROUTING_FORBIDDEN',
      'Bot routing requires an explicit 4-tuple (hubId, providerId, accountId, botId)',
      400
    )
  }
  const obj = raw as Record<string, unknown>
  const hubId = typeof obj['hubId'] === 'string' ? obj['hubId'].trim() : ''
  const providerId = typeof obj['providerId'] === 'string' ? obj['providerId'].trim() : ''
  const accountId = typeof obj['accountId'] === 'string' ? obj['accountId'].trim() : ''
  const botId = typeof obj['botId'] === 'string' ? obj['botId'].trim() : ''
  if (!hubId || !providerId || !accountId || !botId) {
    throw new HubError(
      'AMBIGUOUS_NAME_ROUTING_FORBIDDEN',
      'Bot routing MUST specify full 4-tuple (hubId, providerId, accountId, botId); name-only routing is forbidden',
      400
    )
  }
  if ([hubId, providerId, accountId, botId].some((s) => s.includes('::'))) {
    throw new HubError('INVALID_INPUT', 'Bot route tuple segments must not contain "::"', 400)
  }
  if (!ALLOWED_BOT_PLATFORMS.has(providerId as HubPlatformId)) {
    throw new HubError('INVALID_INPUT', `Unsupported providerId: ${providerId}`, 400)
  }
  if (hubId !== expectedHubId) {
    throw new HubError(
      'FORBIDDEN',
      `Bot route hubId "${hubId}" does not match this Hub "${expectedHubId}"`,
      403
    )
  }
  return {
    hubId,
    providerId: providerId as HubPlatformId,
    accountId,
    botId
  }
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

function createEmptyEventLog(): EventLogSnapshot {
  return {
    schemaVersion: 1,
    latestLogSeq: 0,
    minRetainedLogSeq: 0,
    conversations: [],
    minRetainedSeqByConversation: {},
    messagesByConversation: {},
    attachments: [],
    events: [],
    cursors: [],
    accountPolicies: [],
    bots: [],
    executionNodes: [],
    delegations: [],
    workspaceGrants: [],
    botCursors: {},
    roomMemories: {}
  }
}

function createEmptySecurityState(): SecurityStateSnapshot {
  return {
    schemaVersion: 1,
    cursorSecretBase64Url: randomBytes(32).toString('base64url'),
    devices: [],
    pairingChallenges: [],
    wsTickets: [],
    resourceGrants: [],
    idempotency: [],
    seenNonces: [],
    auditLog: []
  }
}

function canActorSeeVisibility(actorId: string, visibility: MessageVisibility): boolean {
  if (visibility.mode === 'all') return true
  return visibility.allowedParticipantIds.includes(actorId)
}

type StoredDeviceGrantRecord = DeviceGrantRecord & {
  archivedAtMs?: number
  archivedBy?: string
}

export interface ManagedDeviceGrantView extends DeviceGrantView {
  archivedAtMs?: number
  archivedBy?: string
}

function toDeviceView(record: StoredDeviceGrantRecord): ManagedDeviceGrantView {
  return {
    deviceId: record.deviceId,
    tenantId: record.tenantId,
    accountId: record.accountId,
    ownerId: record.ownerId,
    deviceName: record.deviceName,
    platform: record.platform,
    ...(record.boundPeerId ? { boundPeerId: record.boundPeerId } : {}),
    deviceKeyFingerprint: record.deviceKeyFingerprint,
    sessionId: record.sessionId,
    accessExpiresAtMs: record.accessExpiresAtMs,
    refreshExpiresAtMs: record.refreshExpiresAtMs,
    scopes: [...record.scopes],
    createdAtMs: record.createdAtMs,
    lastSeenAtMs: record.lastSeenAtMs,
    ...(record.revokedAtMs !== undefined ? { revokedAtMs: record.revokedAtMs } : {}),
    ...(record.archivedAtMs !== undefined ? { archivedAtMs: record.archivedAtMs } : {}),
    ...(record.archivedBy ? { archivedBy: record.archivedBy } : {})
  }
}

function toSessionCredential(record: DeviceGrantRecord): ShortLivedSessionCredential {
  return {
    sessionTokenId: record.sessionId,
    tenantId: record.tenantId,
    accountId: record.accountId,
    principalId: record.ownerId,
    deviceId: record.deviceId,
    deviceKeyFingerprint: record.deviceKeyFingerprint,
    issuedAtMs: record.lastSeenAtMs,
    expiresAtMs: record.accessExpiresAtMs,
    ...(record.revokedAtMs !== undefined ? { revokedAtMs: record.revokedAtMs } : {}),
    scopes: [...record.scopes]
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

export interface WorkspaceBroadcastEvent {
  readonly tenantId: string
  readonly accountId: string
  /** Optional strict participant actor allowlist (for conversation-scoped events). */
  readonly allowedActorIds?: ReadonlySet<string>
  readonly conversationId: string
  readonly event: ProjectedHubEvent
}

export class HubStore {
  readonly hubId: string
  readonly stores: HubStorageBundle
  private readonly now: () => number
  private readonly idempotencyTtlMs: number
  private readonly maxIdempotencyEntries: number
  private readonly accessTtlMs: number
  private readonly refreshTtlMs: number
  private readonly pairingTtlMs: number
  private readonly envelopeReplayGuard: ReplayGuard
  private readonly activeStreams = new Map<string, InternalStreamSubscription>()
  private readonly revocationListeners = new Set<(info: DeviceRevocationNotification) => void>()
  private readonly workspaceEventListeners = new Set<(ev: WorkspaceBroadcastEvent) => void>()
  private logState: EventLogSnapshot
  private secState: SecurityStateSnapshot

  constructor(options: HubStoreOptions = {}) {
    this.hubId = options.hubId?.trim() || DEFAULT_HUB_ID
    this.stores =
      options.stores ??
      (options.dirPath
        ? createFileHubStores(options.dirPath, options.encryptionKeyBase64Url)
        : createInMemoryHubStores())
    this.now = options.now ?? Date.now
    this.idempotencyTtlMs = options.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS
    this.maxIdempotencyEntries = options.maxIdempotencyEntries ?? DEFAULT_MAX_IDEMPOTENCY_ENTRIES
    this.accessTtlMs = options.accessTtlMs ?? DEFAULT_ACCESS_TTL_MS
    this.refreshTtlMs = options.refreshTtlMs ?? DEFAULT_REFRESH_TTL_MS
    this.pairingTtlMs = options.pairingTtlMs ?? DEFAULT_PAIRING_TTL_MS
    this.logState = this.loadEventLog()
    this.secState = this.loadSecurityState()
    this.envelopeReplayGuard = new ReplayGuard({
      now: this.now,
      maxClockSkewMs: DEFAULT_HTTP_REPLAY_SKEW_MS,
      initialEntries: this.secState.seenNonces
    })
  }

  onDeviceRevoked(listener: (info: DeviceRevocationNotification) => void): () => void {
    this.revocationListeners.add(listener)
    return () => {
      this.revocationListeners.delete(listener)
    }
  }

  private emitDeviceRevoked(info: DeviceRevocationNotification): void {
    for (const listener of this.revocationListeners) {
      try {
        listener(info)
      } catch {
        /* isolate listener failures */
      }
    }
  }

  onWorkspaceEvent(listener: (ev: WorkspaceBroadcastEvent) => void): () => void {
    this.workspaceEventListeners.add(listener)
    return () => {
      this.workspaceEventListeners.delete(listener)
    }
  }

  private emitWorkspaceEvent(ev: WorkspaceBroadcastEvent): void {
    for (const listener of this.workspaceEventListeners) {
      try {
        listener(ev)
      } catch {
        /* isolate listener failures */
      }
    }
  }

  canAccountsCollaboratePublic(tenantId: string, accountA: string, accountB: string): boolean {
    if (accountA === accountB) return true
    return this.canAccountsCollaborate(normalizeTenant(tenantId), accountA, accountB)
  }

  private get cursorSecret(): Buffer {
    return Buffer.from(this.secState.cursorSecretBase64Url, 'base64url')
  }

  private loadEventLog(): EventLogSnapshot {
    const raw = this.stores.eventLog.load()
    if (!raw) return createEmptyEventLog()
    if (raw.schemaVersion !== 1) {
      throw new HubError('INVALID_INPUT', 'Unsupported EventLogStore schema version', 500)
    }
    return {
      schemaVersion: 1,
      latestLogSeq: typeof raw.latestLogSeq === 'number' ? raw.latestLogSeq : 0,
      minRetainedLogSeq: typeof raw.minRetainedLogSeq === 'number' ? raw.minRetainedLogSeq : 0,
      conversations: Array.isArray(raw.conversations) ? raw.conversations : [],
      minRetainedSeqByConversation: raw.minRetainedSeqByConversation ?? {},
      messagesByConversation: raw.messagesByConversation ?? {},
      attachments: Array.isArray(raw.attachments) ? raw.attachments : [],
      events: Array.isArray(raw.events) ? raw.events : [],
      cursors: Array.isArray(raw.cursors) ? raw.cursors : [],
      accountPolicies: Array.isArray(raw.accountPolicies) ? raw.accountPolicies : [],
      bots: Array.isArray(raw.bots) ? raw.bots : [],
      executionNodes: Array.isArray(raw.executionNodes) ? raw.executionNodes : [],
      delegations: Array.isArray(raw.delegations) ? raw.delegations : [],
      workspaceGrants: Array.isArray(raw.workspaceGrants) ? raw.workspaceGrants : [],
      delegationGuardState:
        raw.delegationGuardState && typeof raw.delegationGuardState === 'object'
          ? {
              traceByCorrelation: raw.delegationGuardState.traceByCorrelation ?? {},
              hopsByCorrelation: raw.delegationGuardState.hopsByCorrelation ?? {},
              idempotencyRecords: raw.delegationGuardState.idempotencyRecords ?? {}
            }
          : { traceByCorrelation: {}, hopsByCorrelation: {}, idempotencyRecords: {} },
      botCursors:
        raw.botCursors && typeof raw.botCursors === 'object' ? raw.botCursors : {},
      roomMemories:
        raw.roomMemories && typeof raw.roomMemories === 'object' ? raw.roomMemories : {}
    }
  }

  private loadSecurityState(): SecurityStateSnapshot {
    const raw = this.stores.security.load()
    if (!raw) return createEmptySecurityState()
    if (raw.schemaVersion !== 1) {
      throw new HubError('INVALID_INPUT', 'Unsupported SecurityStateStore schema version', 500)
    }
    return {
      schemaVersion: 1,
      cursorSecretBase64Url:
        typeof raw.cursorSecretBase64Url === 'string' && raw.cursorSecretBase64Url.length >= 16
          ? raw.cursorSecretBase64Url
          : randomBytes(32).toString('base64url'),
      devices: Array.isArray(raw.devices) ? raw.devices : [],
      pairingChallenges: Array.isArray(raw.pairingChallenges) ? raw.pairingChallenges : [],
      wsTickets: Array.isArray(raw.wsTickets) ? raw.wsTickets : [],
      resourceGrants: Array.isArray(raw.resourceGrants) ? raw.resourceGrants : [],
      idempotency: Array.isArray(raw.idempotency) ? raw.idempotency : [],
      seenNonces: Array.isArray(raw.seenNonces) ? raw.seenNonces : [],
      auditLog: Array.isArray(raw.auditLog) ? raw.auditLog : [],
      delegationApprovals: Array.isArray(raw.delegationApprovals) ? raw.delegationApprovals : []
    }
  }

  private persistEventLog(): void {
    this.stores.eventLog.save(this.logState)
  }

  private persistSecurityState(): void {
    this.secState.seenNonces = this.envelopeReplayGuard.exportEntries()
    this.stores.security.save(this.secState)
  }

  private persistAll(): void {
    this.persistEventLog()
    this.persistSecurityState()
  }

  private hydrateMessage(rec: HubMessageRecord): HubMessage {
    const text = rec.status === 'deleted' ? '' : (this.stores.content.get(rec.currentContentSlotId) ?? '')
    return {
      tenantId: rec.tenantId,
      messageId: rec.messageId,
      conversationId: rec.conversationId,
      seq: rec.seq,
      ...(rec.threadId ? { threadId: rec.threadId } : {}),
      ...(rec.parentMessageId ? { parentMessageId: rec.parentMessageId } : {}),
      ...(rec.replyToMessageId ? { replyToMessageId: rec.replyToMessageId } : {}),
      authorId: rec.authorId,
      authorKind: rec.authorKind,
      ...(rec.authorDisplayName ? { authorDisplayName: rec.authorDisplayName } : {}),
      ...(rec.authorRoute ? { authorRoute: clone(rec.authorRoute) } : {}),
      authorDeviceId: rec.authorDeviceId,
      text,
      version: rec.version,
      status: rec.status,
      visibility: clone(rec.visibility),
      ...(rec.metadata ? { metadata: clone(rec.metadata) } : {}),
      createdAtMs: rec.createdAtMs,
      updatedAtMs: rec.updatedAtMs,
      ...(rec.deletedAtMs !== undefined ? { deletedAtMs: rec.deletedAtMs } : {}),
      ...(rec.deletedBy ? { deletedBy: rec.deletedBy } : {}),
      revisions: rec.revisions.map((r) => ({
        version: r.version,
        text: rec.status === 'deleted' ? '' : (this.stores.content.get(r.contentSlotId) ?? ''),
        editedBy: r.editedBy,
        editedAtMs: r.editedAtMs,
        deviceId: r.deviceId
      })),
      audit: clone(rec.audit),
      ...(rec.externalRef ? { externalRef: clone(rec.externalRef) } : {})
    }
  }

  private projectEventForPrincipal(event: HubEvent, visibleSeq: number): ProjectedHubEvent {
    const safePayload: Record<string, unknown> = {}
    const allowKeysByType: Record<HubEvent['type'], readonly string[]> = {
      'conversation.created': ['kind', 'title', 'participantIds', 'groupMode', 'maxTurns'],
      'conversation.updated': [
        'conversationId',
        'title',
        'titleCustomized',
        'pinned',
        'updatedBotRoute',
        'updatedBotDisplayName'
      ],
      'bot.updated': ['route', 'routeKey', 'displayName', 'previousDisplayName', 'accountAlias'],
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
        'authorDisplayName',
        'authorRoute',
        'version',
        'contentSha256',
        'metadata',
        'externalRef',
        'mentions',
        'routingReceipts'
      ],
      'message.edited': ['messageId', 'previousVersion', 'version', 'contentSha256', 'metadata'],
      'message.deleted': ['messageId', 'deletedBy', 'reason'],
      'attachment.attached': ['attachmentId', 'parentMessageId', 'name', 'mimeType', 'sizeBytes'],
      'cursor.acked': ['deviceId', 'lastAckedSeq', 'lastReadSeq'],
      'device.registered': ['deviceId', 'sessionId', 'deviceName', 'platform', 'scopes'],
      'device.revoked': ['revokedDeviceId', 'reason'],
      'delegation.created': [
        'delegationId',
        'delegationConversationId',
        'targetRoute',
        'targetDisplayName',
        'targetAccountAlias',
        'targetProviderId',
        'locality',
        'status'
      ],
      'delegation.revoked': ['delegationId', 'targetRoute', 'reason'],
      'account.collaboration_updated': ['accountId', 'collaborationMode', 'workspaceId'],
      'node.status_updated': ['nodeId', 'accountId', 'status', 'offlineReason']
    }
    for (const key of allowKeysByType[event.type]) {
      if (event.payload[key] !== undefined) {
        safePayload[key] = clone(event.payload[key])
      }
    }
    // Resolve erasable content slot at projection time (returns "" once physically shredded!).
    if ((event.type === 'message.created' || event.type === 'message.edited') && event.contentSlotId) {
      safePayload['text'] = this.stores.content.get(event.contentSlotId) ?? ''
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

  /** Strictly allowlisted structured audit recorder (ZERO raw/truncated text). */
  recordAudit(entry: {
    action: SecurityAuditAction | string
    outcome: 'allow' | 'deny'
    tenantId?: string
    actorId?: string
    deviceId?: string
    conversationId?: string
    resourceKind?: SecurityAuditEntry['resourceKind']
    resourceId?: string
    reasonCode?: SecurityAuditReason | string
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
      ...(entry.resourceKind ? { resourceKind: entry.resourceKind } : {}),
      ...(entry.resourceId ? { resourceId: entry.resourceId } : {}),
      reasonCode: normalizeAuditReason(entry.reasonCode)
    }
    this.secState.auditLog.push(full)
    if (this.secState.auditLog.length > MAX_AUDIT_ENTRIES) {
      this.secState.auditLog = this.secState.auditLog.slice(-MAX_AUDIT_ENTRIES)
    }
    this.persistSecurityState()
    return clone(full)
  }

  listAuditEntries(filter?: { tenantId?: string; actorId?: string }): SecurityAuditEntry[] {
    let entries = this.secState.auditLog
    if (filter?.tenantId) entries = entries.filter((e) => e.tenantId === filter.tenantId)
    if (filter?.actorId) entries = entries.filter((e) => e.actorId === filter.actorId)
    return entries.map(clone)
  }

  getAuditEntryCount(filter?: { tenantId?: string; actorId?: string }): number {
    let entries = this.secState.auditLog
    if (filter?.tenantId) entries = entries.filter((e) => e.tenantId === filter.tenantId)
    if (filter?.actorId) entries = entries.filter((e) => e.actorId === filter.actorId)
    return entries.length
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
        resourceKind: 'message',
        reasonCode: 'SECRET_REJECTED'
      })
      throw error
    }
  }

  private pruneIdempotency(nowMs: number): void {
    if (this.secState.idempotency.length === 0) return
    this.secState.idempotency = this.secState.idempotency.filter((entry) => entry.expiresAtMs > nowMs)
    if (this.secState.idempotency.length > this.maxIdempotencyEntries) {
      this.secState.idempotency = this.secState.idempotency.slice(-this.maxIdempotencyEntries)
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
    const entry = this.secState.idempotency.find((candidate) => candidate.key === ledgerKey)
    if (!entry) return null
    if (entry.payloadHash !== payloadHash) {
      throw new HubError(
        'IDEMPOTENCY_CONFLICT',
        'Idempotency key was already used with a different payload',
        409
      )
    }
    const event = this.logState.events.find((candidate) => candidate.eventId === entry.eventId)
    return {
      data: clone(entry.response as T),
      event: event
        ? clone(event)
        : {
            eventId: entry.eventId,
            tenantId: DEFAULT_TENANT_ID,
            logSeq: this.logState.minRetainedLogSeq,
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
    this.secState.idempotency.push({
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

      const dev = this.secState.devices.find((d) => d.deviceId === stream.deviceId)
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
      const projected = this.projectEventForPrincipal(event, stream._visiblePos)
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
      const frame: StreamDeliveryFrame = {
        kind: event.type === 'message.edited' || event.type === 'message.deleted' ? 'patch' : 'event',
        conversationId: event.conversationId,
        opaqueCursor,
        event: projected
      }
      stream._delivered.push(frame)
      try {
        stream._onFrame?.(frame)
      } catch {
        /* isolate stream callback errors */
      }
    }
  }

  private terminateStreams(
    predicate: (stream: InternalStreamSubscription) => boolean,
    reason: SecurityAuditReason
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
      contentSlotId?: string
      payload: Record<string, unknown>
    },
    convForFanout?: HubConversation
  ): HubEvent {
    this.logState.latestLogSeq += 1
    const event: HubEvent = {
      eventId: createEventId(input.occurredAtMs),
      tenantId: input.tenantId,
      logSeq: this.logState.latestLogSeq,
      conversationId: input.conversationId,
      conversationSeq: input.conversationSeq,
      type: input.type,
      actorId: input.actorId,
      deviceId: input.deviceId,
      occurredAtMs: input.occurredAtMs,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      visibility: clone(input.visibility),
      ...(input.contentSlotId ? { contentSlotId: input.contentSlotId } : {}),
      payload: clone(input.payload)
    }
    this.logState.events.push(event)
    this.fanoutEventToStreams(event, convForFanout)
    return event
  }

  private getConversationMutable(tenantId: string, conversationId: string): HubConversation {
    const conv = this.logState.conversations.find(
      (c) => c.tenantId === tenantId && c.conversationId === conversationId
    )
    if (!conv) {
      throw new HubError('NOT_FOUND', `Conversation not found: ${conversationId}`, 404)
    }
    return conv
  }

  private requireActiveParticipant(
    conv: HubConversation,
    actorId: string,
    deviceId?: string,
    accountId?: string
  ): HubParticipant {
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
        resourceKind: 'room',
        resourceId: conv.conversationId,
        reasonCode: 'FORBIDDEN'
      })
      throw new HubError('FORBIDDEN', 'Not an active conversation participant', 403)
    }
    // Strict DM account boundary: DM history is NEVER shared across accounts even in shared_workspace.
    if (conv.kind === 'dm' && accountId && conv.accountId !== accountId) {
      this.recordAudit({
        action: 'acl.denied',
        outcome: 'deny',
        tenantId: conv.tenantId,
        actorId,
        deviceId,
        conversationId: conv.conversationId,
        resourceKind: 'room',
        resourceId: conv.conversationId,
        reasonCode: 'ACCOUNT_ISOLATED'
      })
      throw new HubError('FORBIDDEN', 'DM conversation belongs to a different account', 403)
    }
    // Cross-account group access requires active shared_workspace collaboration whenever
    // either account is governed by a HubAccountCollaborationPolicy.
    if (
      conv.kind === 'group' &&
      accountId &&
      conv.accountId !== accountId &&
      (this.findAccountPolicy(conv.tenantId, accountId) !== undefined ||
        this.findAccountPolicy(conv.tenantId, conv.accountId) !== undefined) &&
      !this.canAccountsCollaborate(conv.tenantId, accountId, conv.accountId)
    ) {
      this.recordAudit({
        action: 'acl.denied',
        outcome: 'deny',
        tenantId: conv.tenantId,
        actorId,
        deviceId,
        conversationId: conv.conversationId,
        resourceKind: 'room',
        resourceId: conv.conversationId,
        reasonCode: 'ACCOUNT_ISOLATED'
      })
      throw new HubError('FORBIDDEN', 'Cross-account group access revoked or account isolated', 403)
    }
    return participant
  }

  private ensureDeviceActiveIfRegistered(ctx: RequestContext): void {
    const existing = this.secState.devices.find((d) => d.deviceId === ctx.deviceId)
    if (!existing) return
    const tenantId = normalizeTenant(ctx.tenantId)
    if (existing.tenantId !== tenantId || existing.ownerId !== ctx.actorId) {
      this.recordAudit({
        action: 'acl.denied',
        outcome: 'deny',
        tenantId,
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        resourceKind: 'device',
        resourceId: ctx.deviceId,
        reasonCode: 'FORBIDDEN'
      })
      throw new HubError('FORBIDDEN', 'Device does not belong to caller tenant/account', 403)
    }
    if (ctx.accountId && existing.accountId !== ctx.accountId) {
      throw new HubError('FORBIDDEN', 'Account mismatch for device session', 403)
    }
    if (existing.boundPeerId && ctx.peerId && existing.boundPeerId !== ctx.peerId) {
      throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
    }
    if (existing.revokedAtMs !== undefined) {
      this.recordAudit({
        action: 'auth.revoked',
        outcome: 'deny',
        tenantId: existing.tenantId,
        actorId: existing.ownerId,
        deviceId: ctx.deviceId,
        resourceKind: 'device',
        resourceId: ctx.deviceId,
        reasonCode: 'DEVICE_REVOKED'
      })
      throw new HubError('DEVICE_REVOKED', 'Authentication failed', 401)
    }
    if (this.now() >= existing.accessExpiresAtMs) {
      throw new HubError('TOKEN_EXPIRED', 'Authentication failed', 401)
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

    this.secState.pairingChallenges.push({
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
      resourceKind: 'pairing',
      resourceId: challengeId,
      reasonCode: 'OK'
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
    peerId?: string
    requestedScopes?: DeviceScope[]
  }): IssuedDeviceCredentials {
    const clean = input.pairingToken.trim()
    const hash = sha256Hex(clean)
    const nowMs = this.now()
    const challenge = this.secState.pairingChallenges.find((c) => safeEqualHex(c.tokenHash, hash))
    if (!challenge) {
      this.recordAudit({
        action: 'pairing.rejected',
        outcome: 'deny',
        resourceKind: 'pairing',
        reasonCode: 'UNAUTHORIZED'
      })
      throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
    }
    if (challenge.boundPeerId && challenge.boundPeerId !== input.peerId) {
      this.recordAudit({
        action: 'pairing.rejected',
        outcome: 'deny',
        tenantId: challenge.tenantId,
        actorId: challenge.ownerId,
        resourceKind: 'pairing',
        resourceId: challenge.challengeId,
        reasonCode: 'PEER_MISMATCH'
      })
      throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
    }
    if (challenge.consumedAtMs !== undefined) {
      this.recordAudit({
        action: 'pairing.rejected',
        outcome: 'deny',
        tenantId: challenge.tenantId,
        actorId: challenge.ownerId,
        resourceKind: 'pairing',
        resourceId: challenge.challengeId,
        reasonCode: 'REPLAY_DETECTED'
      })
      throw new HubError('REPLAY_DETECTED', 'Authentication failed', 401)
    }
    if (nowMs >= challenge.expiresAtMs) {
      this.recordAudit({
        action: 'pairing.rejected',
        outcome: 'deny',
        tenantId: challenge.tenantId,
        actorId: challenge.ownerId,
        resourceKind: 'pairing',
        resourceId: challenge.challengeId,
        reasonCode: 'TOKEN_EXPIRED'
      })
      throw new HubError('TOKEN_EXPIRED', 'Authentication failed', 401)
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
        resourceKind: 'pairing',
        resourceId: challenge.challengeId,
        reasonCode: 'FORBIDDEN'
      })
      throw new HubError('FORBIDDEN', 'Requested scopes exceed pairing allowance', 403)
    }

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
      resourceKind: 'pairing',
      resourceId: challenge.challengeId,
      reasonCode: 'OK'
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
    const deviceKeyFingerprint = computeKeyFingerprint(signingKeyBase64Url)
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
      deviceKeyFingerprint,
      accessTokenHash: sha256Hex(accessToken),
      accessExpiresAtMs: nowMs + this.accessTtlMs,
      refreshTokenHash: sha256Hex(refreshToken),
      refreshExpiresAtMs: nowMs + this.refreshTtlMs,
      usedRefreshTokenHashes: [],
      signingKeyBase64Url,
      replayWindow: createInitialReplayWindow(),
      sessionId,
      scopes,
      createdAtMs: nowMs,
      lastSeenAtMs: nowMs
    }
    this.secState.devices.push(record)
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
    this.persistAll()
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
      throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
    }
    const incomingHash = sha256Hex(clean)
    const nowMs = this.now()
    for (const record of this.secState.devices) {
      if (safeEqualHex(record.accessTokenHash, incomingHash)) {
        if (record.boundPeerId && peerId !== undefined && record.boundPeerId !== peerId) {
          this.recordAudit({
            action: 'auth.failed',
            outcome: 'deny',
            tenantId: record.tenantId,
            actorId: record.ownerId,
            deviceId: record.deviceId,
            resourceKind: 'device',
            resourceId: record.deviceId,
            reasonCode: 'PEER_MISMATCH'
          })
          throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
        }
        if (record.revokedAtMs !== undefined) {
          this.recordAudit({
            action: 'auth.revoked',
            outcome: 'deny',
            tenantId: record.tenantId,
            actorId: record.ownerId,
            deviceId: record.deviceId,
            resourceKind: 'device',
            resourceId: record.deviceId,
            reasonCode: 'DEVICE_REVOKED'
          })
          throw new HubError('DEVICE_REVOKED', 'Authentication failed', 401)
        }
        if (nowMs >= record.accessExpiresAtMs) {
          this.recordAudit({
            action: 'auth.expired',
            outcome: 'deny',
            tenantId: record.tenantId,
            actorId: record.ownerId,
            deviceId: record.deviceId,
            resourceKind: 'device',
            resourceId: record.deviceId,
            reasonCode: 'TOKEN_EXPIRED'
          })
          throw new HubError('TOKEN_EXPIRED', 'Authentication failed', 401)
        }
        if (requiredScope && !record.scopes.includes(requiredScope)) {
          this.recordAudit({
            action: 'acl.denied',
            outcome: 'deny',
            tenantId: record.tenantId,
            actorId: record.ownerId,
            deviceId: record.deviceId,
            resourceKind: 'device',
            resourceId: record.deviceId,
            reasonCode: 'FORBIDDEN'
          })
          throw new HubError('FORBIDDEN', 'Insufficient device scope', 403)
        }
        record.lastSeenAtMs = nowMs
        this.persistSecurityState()
        return toDeviceView(record)
      }
    }
    this.recordAudit({
      action: 'auth.failed',
      outcome: 'deny',
      resourceKind: 'device',
      reasonCode: 'UNAUTHORIZED'
    })
    throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
  }

  /**
   * Cryptographically verifies `SignedSyncEnvelope`:
   * - Active session + `deviceKeyFingerprint` + HMAC-SHA256 signature
   * - Time-window persisted nonce dedup + 64-wide sliding-window replay bitmap
   *   (allows concurrent out-of-order HTTP/2 mobile requests while blocking replays!)
   * - Action-scoped read/write/execute/sync permission + real-time room membership check
   */
  verifySignedEnvelope(envelope: SignedSyncEnvelope, peerId?: string): DeviceGrantView {
    const record = this.secState.devices.find((d) => d.deviceId === envelope.deviceId)
    if (!record) {
      this.recordAudit({
        action: 'envelope.rejected',
        outcome: 'deny',
        tenantId: envelope.tenantId,
        resourceKind: 'envelope',
        resourceId: envelope.envelopeId,
        reasonCode: 'UNAUTHORIZED'
      })
      throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
    }
    if (record.revokedAtMs !== undefined) {
      this.recordAudit({
        action: 'envelope.rejected',
        outcome: 'deny',
        tenantId: record.tenantId,
        actorId: record.ownerId,
        deviceId: record.deviceId,
        resourceKind: 'envelope',
        resourceId: envelope.envelopeId,
        reasonCode: 'DEVICE_REVOKED'
      })
      throw new HubError('DEVICE_REVOKED', 'Authentication failed', 401)
    }
    if (this.now() >= record.accessExpiresAtMs) {
      this.recordAudit({
        action: 'envelope.rejected',
        outcome: 'deny',
        tenantId: record.tenantId,
        actorId: record.ownerId,
        deviceId: record.deviceId,
        resourceKind: 'envelope',
        resourceId: envelope.envelopeId,
        reasonCode: 'TOKEN_EXPIRED'
      })
      throw new HubError('TOKEN_EXPIRED', 'Authentication failed', 401)
    }
    if (record.sessionId !== envelope.sessionId) {
      throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
    }
    if (record.boundPeerId && peerId !== undefined && record.boundPeerId !== peerId) {
      throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
    }
    if (!safeEqualHex(record.deviceKeyFingerprint, envelope.deviceKeyFingerprint)) {
      this.recordAudit({
        action: 'envelope.rejected',
        outcome: 'deny',
        tenantId: record.tenantId,
        actorId: record.ownerId,
        deviceId: record.deviceId,
        resourceKind: 'envelope',
        resourceId: envelope.envelopeId,
        reasonCode: 'FINGERPRINT_MISMATCH'
      })
      throw new HubError('SIGNATURE_INVALID', 'Authentication failed', 401)
    }
    if (!verifySyncEnvelopeSignature(envelope, record.signingKeyBase64Url)) {
      this.recordAudit({
        action: 'envelope.rejected',
        outcome: 'deny',
        tenantId: record.tenantId,
        actorId: record.ownerId,
        deviceId: record.deviceId,
        resourceKind: 'envelope',
        resourceId: envelope.envelopeId,
        reasonCode: 'SIGNATURE_INVALID'
      })
      throw new HubError('SIGNATURE_INVALID', 'Authentication failed', 401)
    }
    if (record.tenantId !== envelope.tenantId || record.accountId !== envelope.accountId) {
      this.recordAudit({
        action: 'acl.denied',
        outcome: 'deny',
        tenantId: record.tenantId,
        actorId: record.ownerId,
        deviceId: record.deviceId,
        resourceKind: 'envelope',
        resourceId: envelope.envelopeId,
        reasonCode: 'FORBIDDEN'
      })
      throw new HubError('FORBIDDEN', 'Envelope tenant or account does not match session', 403)
    }

    // 1. Time-window nonce dedup + 2. 64-wide sliding window bitmap (HTTP/2 concurrent friendly!)
    try {
      this.envelopeReplayGuard.verifyAndConsume(
        `env:${record.tenantId}:${record.deviceId}`,
        envelope.sentAtMs,
        envelope.nonce
      )
      record.replayWindow = verifyAndAdvanceReplayWindow(record.replayWindow, envelope.clientSeq)
    } catch (error) {
      this.recordAudit({
        action: 'replay.blocked',
        outcome: 'deny',
        tenantId: record.tenantId,
        actorId: record.ownerId,
        deviceId: record.deviceId,
        resourceKind: 'envelope',
        resourceId: envelope.envelopeId,
        reasonCode: 'REPLAY_DETECTED'
      })
      throw error
    }

    const requiredScope = requiredScopeForAction(envelope.resourceType, envelope.action)
    if (!record.scopes.includes(requiredScope)) {
      this.recordAudit({
        action: 'acl.denied',
        outcome: 'deny',
        tenantId: record.tenantId,
        actorId: record.ownerId,
        deviceId: record.deviceId,
        resourceKind: envelope.resourceType === 'room' ? 'room' : envelope.resourceType === 'tool' ? 'tool' : 'envelope',
        resourceId: envelope.resourceId,
        reasonCode: 'FORBIDDEN'
      })
      throw new HubError('FORBIDDEN', 'Insufficient device scope for requested action', 403)
    }

    if (envelope.resourceType === 'room') {
      const conv = this.getConversationMutable(record.tenantId, envelope.resourceId)
      this.requireActiveParticipant(conv, record.ownerId, record.deviceId)
    }

    record.lastSeenAtMs = this.now()
    this.recordAudit({
      action: 'envelope.verified',
      outcome: 'allow',
      tenantId: record.tenantId,
      actorId: record.ownerId,
      deviceId: record.deviceId,
      resourceKind: 'envelope',
      resourceId: envelope.envelopeId,
      reasonCode: 'OK'
    })
    return toDeviceView(record)
  }

  refreshDeviceSession(
    rawRefreshToken: string,
    binding?: { deviceId?: string; publicKeyFingerprint?: string }
  ): IssuedDeviceCredentials {
    const clean = rawRefreshToken.trim()
    if (!clean) {
      throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
    }
    const incomingHash = sha256Hex(clean)
    const nowMs = this.now()

    for (const record of this.secState.devices) {
      if (record.usedRefreshTokenHashes.some((oldHash) => safeEqualHex(oldHash, incomingHash))) {
        if (record.revokedAtMs === undefined) {
          record.revokedAtMs = nowMs
          this.terminateStreams((s) => s.deviceId === record.deviceId, 'DEVICE_REVOKED')
          this.emitDeviceRevoked({
            tenantId: record.tenantId,
            deviceId: record.deviceId,
            reason: 'device_revoked',
            occurredAtMs: nowMs
          })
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
          this.persistEventLog()
        }
        this.recordAudit({
          action: 'session.replay_revoked',
          outcome: 'deny',
          tenantId: record.tenantId,
          actorId: record.ownerId,
          deviceId: record.deviceId,
          resourceKind: 'device',
          resourceId: record.deviceId,
          reasonCode: 'REPLAY_DETECTED'
        })
        throw new HubError('REPLAY_DETECTED', 'Authentication failed', 401)
      }

      if (safeEqualHex(record.refreshTokenHash, incomingHash)) {
        if (binding?.deviceId && binding.deviceId !== record.deviceId) {
          this.recordAudit({
            action: 'auth.failed',
            outcome: 'deny',
            tenantId: record.tenantId,
            actorId: record.ownerId,
            deviceId: record.deviceId,
            resourceKind: 'device',
            resourceId: record.deviceId,
            reasonCode: 'PEER_MISMATCH'
          })
          throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
        }
        if (
          binding?.publicKeyFingerprint &&
          !safeEqualHex(record.deviceKeyFingerprint, binding.publicKeyFingerprint)
        ) {
          this.recordAudit({
            action: 'auth.failed',
            outcome: 'deny',
            tenantId: record.tenantId,
            actorId: record.ownerId,
            deviceId: record.deviceId,
            resourceKind: 'device',
            resourceId: record.deviceId,
            reasonCode: 'FINGERPRINT_MISMATCH'
          })
          throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
        }
        if (record.revokedAtMs !== undefined) {
          throw new HubError('DEVICE_REVOKED', 'Authentication failed', 401)
        }
        if (nowMs >= record.refreshExpiresAtMs) {
          this.recordAudit({
            action: 'auth.expired',
            outcome: 'deny',
            tenantId: record.tenantId,
            actorId: record.ownerId,
            deviceId: record.deviceId,
            resourceKind: 'device',
            resourceId: record.deviceId,
            reasonCode: 'TOKEN_EXPIRED'
          })
          throw new HubError('TOKEN_EXPIRED', 'Authentication failed', 401)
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
        // Preserve pinned device identity fingerprint across token refreshes (Android HubClient contract).
        record.lastSeenAtMs = nowMs

        this.recordAudit({
          action: 'session.refreshed',
          outcome: 'allow',
          tenantId: record.tenantId,
          actorId: record.ownerId,
          deviceId: record.deviceId,
          resourceKind: 'device',
          resourceId: record.deviceId,
          reasonCode: 'OK'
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
      resourceKind: 'device',
      reasonCode: 'UNAUTHORIZED'
    })
    throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
  }

  revokeDevice(
    ownerId: string,
    deviceId: string,
    actorDeviceId = 'hub-admin',
    tenantId?: string
  ): DeviceGrantView {
    const record = this.secState.devices.find((d) => d.deviceId === deviceId)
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
        resourceKind: 'device',
        resourceId: deviceId,
        reasonCode: 'FORBIDDEN'
      })
      throw new HubError('FORBIDDEN', 'Only the device owner may revoke this device', 403)
    }
    if (record.revokedAtMs === undefined) {
      const nowMs = this.now()
      record.revokedAtMs = nowMs
      this.terminateStreams((s) => s.deviceId === deviceId, 'DEVICE_REVOKED')
      this.emitDeviceRevoked({
        tenantId: record.tenantId,
        deviceId,
        reason: 'device_revoked',
        occurredAtMs: nowMs
      })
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
      this.persistEventLog()
      this.recordAudit({
        action: 'device.revoked',
        outcome: 'allow',
        tenantId: record.tenantId,
        actorId: ownerId,
        deviceId: actorDeviceId,
        resourceKind: 'device',
        resourceId: deviceId,
        reasonCode: 'DEVICE_REVOKED'
      })
    }
    return toDeviceView(record)
  }

  listDevices(ownerId: string, tenantId?: string): ManagedDeviceGrantView[] {
    const t = normalizeTenant(tenantId)
    return (this.secState.devices as StoredDeviceGrantRecord[])
      .filter((d) => d.ownerId === ownerId && d.tenantId === t)
      .map(toDeviceView)
  }

  hasActiveStreamForDevice(deviceId: string, tenantId?: string): boolean {
    const t = tenantId ? normalizeTenant(tenantId) : undefined
    for (const stream of this.activeStreams.values()) {
      if (stream._closed) continue
      if (stream.deviceId !== deviceId) continue
      if (t && stream.tenantId !== t) continue
      return true
    }
    return false
  }

  getActiveStreamDeviceIds(tenantId?: string): Set<string> {
    const t = tenantId ? normalizeTenant(tenantId) : undefined
    const active = new Set<string>()
    for (const stream of this.activeStreams.values()) {
      if (stream._closed) continue
      if (t && stream.tenantId !== t) continue
      active.add(stream.deviceId)
    }
    return active
  }

  /**
   * Pure read-only lookup used by `UserAuthGatewayServer` during WS upgrades to track live
   * per-device WS connections without consuming one-time tickets or mutating device state.
   */
  peekDeviceIdFromWsHeaders(headers: {
    authorization?: string
    wsTicket?: string
    wsProtocol?: string
  }): string | null {
    const nowMs = this.now()
    if (typeof headers.authorization === 'string' && headers.authorization.startsWith('Bearer ')) {
      const token = headers.authorization.slice(7).trim()
      if (token) {
        const incomingHash = sha256Hex(token)
        for (const record of this.secState.devices) {
          if (
            record.revokedAtMs === undefined &&
            nowMs < record.accessExpiresAtMs &&
            safeEqualHex(record.accessTokenHash, incomingHash)
          ) {
            return record.deviceId
          }
        }
      }
    }

    let rawTicket = typeof headers.wsTicket === 'string' ? headers.wsTicket.trim() : ''
    if (!rawTicket && typeof headers.wsProtocol === 'string') {
      const protos = headers.wsProtocol.split(',').map((p) => p.trim())
      const ticketProto = protos.find((p) => p.startsWith('botark-ticket.'))
      if (ticketProto) {
        rawTicket = ticketProto.slice('botark-ticket.'.length).trim()
      }
    }
    if (rawTicket) {
      const ticketHash = sha256Hex(rawTicket)
      for (const ticket of this.secState.wsTickets ?? []) {
        if (
          ticket.consumedAtMs === undefined &&
          nowMs < ticket.expiresAtMs &&
          safeEqualHex(ticket.tokenHash, ticketHash)
        ) {
          const rec = this.secState.devices.find(
            (d) => d.deviceId === ticket.deviceId && d.tenantId === ticket.tenantId
          )
          if (rec && rec.revokedAtMs === undefined && nowMs < rec.accessExpiresAtMs) {
            return rec.deviceId
          }
        }
      }
    }
    return null
  }

  /**
   * Archives a single ALREADY-REVOKED device so it is hidden from default device lists while
   * preserving immutable security audit entries (`auditLog` is NEVER deleted or truncated).
   */
  archiveRevokedDevice(
    ownerId: string,
    deviceId: string,
    actorDeviceId = 'hub-admin',
    tenantId?: string
  ): ManagedDeviceGrantView {
    const record = (this.secState.devices as StoredDeviceGrantRecord[]).find(
      (d) => d.deviceId === deviceId
    )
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
        resourceKind: 'device',
        resourceId: deviceId,
        reasonCode: 'FORBIDDEN'
      })
      throw new HubError('FORBIDDEN', 'Only the device owner may archive this device', 403)
    }
    if (record.deviceId === actorDeviceId || record.revokedAtMs === undefined) {
      this.recordAudit({
        action: 'acl.denied',
        outcome: 'deny',
        tenantId: record.tenantId,
        actorId: ownerId,
        deviceId: actorDeviceId,
        resourceKind: 'device',
        resourceId: deviceId,
        reasonCode: 'FORBIDDEN'
      })
      throw new HubError(
        'CONFLICT',
        'Only revoked remote devices can be archived; active or current devices cannot be archived',
        409
      )
    }
    if (record.archivedAtMs === undefined) {
      record.archivedAtMs = this.now()
      record.archivedBy = ownerId
      this.recordAudit({
        action: 'device.revoked',
        outcome: 'allow',
        tenantId: record.tenantId,
        actorId: ownerId,
        deviceId: actorDeviceId,
        resourceKind: 'device',
        resourceId: deviceId,
        reasonCode: 'DEVICE_REVOKED'
      })
    }
    return toDeviceView(record)
  }

  /**
   * Archives all unarchived ALREADY-REVOKED devices belonging to `(ownerId, tenantId)`.
   * Never archives active/current/offline devices and NEVER deletes any `auditLog` entry.
   */
  archiveAllRevokedDevices(
    ownerId: string,
    actorDeviceId = 'hub-admin',
    tenantId?: string
  ): { archivedCount: number; archivedDeviceIds: string[]; auditEntryCount: number } {
    const t = normalizeTenant(tenantId)
    const nowMs = this.now()
    const archivedDeviceIds: string[] = []
    for (const record of this.secState.devices as StoredDeviceGrantRecord[]) {
      if (record.ownerId !== ownerId || record.tenantId !== t) continue
      if (record.deviceId === actorDeviceId) continue
      if (record.revokedAtMs === undefined) continue
      if (record.archivedAtMs !== undefined) continue
      record.archivedAtMs = nowMs
      record.archivedBy = ownerId
      archivedDeviceIds.push(record.deviceId)
    }
    if (archivedDeviceIds.length > 0) {
      this.recordAudit({
        action: 'device.revoked',
        outcome: 'allow',
        tenantId: t,
        actorId: ownerId,
        deviceId: actorDeviceId,
        resourceKind: 'device',
        resourceId: archivedDeviceIds[0],
        reasonCode: 'DEVICE_REVOKED'
      })
    }
    return {
      archivedCount: archivedDeviceIds.length,
      archivedDeviceIds,
      auditEntryCount: this.getAuditEntryCount({ tenantId: t })
    }
  }

  /**
   * Issues a short-lived, single-use WebSocket handshake ticket bound to an authenticated device
   * so Web/mobile clients never pass Bearer tokens in URL query parameters (`?token=`).
   */
  issueWsTicket(ctx: RequestContext, ttlMs = DEFAULT_WS_TICKET_TTL_MS): WsTicketView {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const accountId = ctx.accountId?.trim() || ctx.actorId
    const nowMs = this.now()
    const boundedTtl = Math.min(60_000, Math.max(1_000, Math.floor(ttlMs)))
    const ticketId = `wst_${generateUuidV7(nowMs)}`
    const ticket = `hubwst_${randomBytes(24).toString('base64url')}`
    const expiresAtMs = nowMs + boundedTtl

    const tickets = (this.secState.wsTickets ??= [])
    // Prune expired/consumed tickets to keep state compact.
    this.secState.wsTickets = tickets.filter((t) => t.consumedAtMs === undefined && t.expiresAtMs > nowMs)
    this.secState.wsTickets.push({
      ticketId,
      tenantId,
      accountId,
      ownerId: ctx.actorId,
      deviceId: ctx.deviceId,
      tokenHash: sha256Hex(ticket),
      createdAtMs: nowMs,
      expiresAtMs
    })
    this.recordAudit({
      action: 'ws.ticket_issued',
      outcome: 'allow',
      tenantId,
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      resourceKind: 'stream',
      resourceId: ticketId,
      reasonCode: 'OK'
    })
    return {
      ticketId,
      ticket,
      deviceId: ctx.deviceId,
      tenantId,
      accountId,
      expiresAtMs,
      wsPath: '/api/hub/v1/ws'
    }
  }

  consumeWsTicket(rawTicket: string, requiredScope: DeviceScope = 'sync:read'): DeviceGrantView {
    const clean = rawTicket.trim()
    if (!clean) {
      throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
    }
    const incomingHash = sha256Hex(clean)
    const nowMs = this.now()
    const tickets = (this.secState.wsTickets ??= [])
    const match = tickets.find((t) => safeEqualHex(t.tokenHash, incomingHash))
    if (!match) {
      this.recordAudit({
        action: 'auth.failed',
        outcome: 'deny',
        resourceKind: 'stream',
        reasonCode: 'UNAUTHORIZED'
      })
      throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
    }
    if (match.consumedAtMs !== undefined) {
      this.recordAudit({
        action: 'replay.blocked',
        outcome: 'deny',
        tenantId: match.tenantId,
        actorId: match.ownerId,
        deviceId: match.deviceId,
        resourceKind: 'stream',
        resourceId: match.ticketId,
        reasonCode: 'REPLAY_DETECTED'
      })
      throw new HubError('REPLAY_DETECTED', 'Authentication failed', 401)
    }
    if (nowMs >= match.expiresAtMs) {
      this.recordAudit({
        action: 'auth.expired',
        outcome: 'deny',
        tenantId: match.tenantId,
        actorId: match.ownerId,
        deviceId: match.deviceId,
        resourceKind: 'stream',
        resourceId: match.ticketId,
        reasonCode: 'TOKEN_EXPIRED'
      })
      throw new HubError('TOKEN_EXPIRED', 'Authentication failed', 401)
    }
    match.consumedAtMs = nowMs

    const device = this.secState.devices.find(
      (d) =>
        d.deviceId === match.deviceId &&
        d.tenantId === match.tenantId &&
        d.accountId === match.accountId &&
        d.ownerId === match.ownerId
    )
    if (!device) {
      this.persistSecurityState()
      throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
    }
    if (device.revokedAtMs !== undefined) {
      this.recordAudit({
        action: 'auth.revoked',
        outcome: 'deny',
        tenantId: device.tenantId,
        actorId: device.ownerId,
        deviceId: device.deviceId,
        resourceKind: 'stream',
        resourceId: match.ticketId,
        reasonCode: 'DEVICE_REVOKED'
      })
      throw new HubError('DEVICE_REVOKED', 'Authentication failed', 401)
    }
    if (nowMs >= device.accessExpiresAtMs) {
      this.recordAudit({
        action: 'auth.expired',
        outcome: 'deny',
        tenantId: device.tenantId,
        actorId: device.ownerId,
        deviceId: device.deviceId,
        resourceKind: 'stream',
        resourceId: match.ticketId,
        reasonCode: 'TOKEN_EXPIRED'
      })
      throw new HubError('TOKEN_EXPIRED', 'Authentication failed', 401)
    }
    if (!device.scopes.includes(requiredScope)) {
      this.recordAudit({
        action: 'acl.denied',
        outcome: 'deny',
        tenantId: device.tenantId,
        actorId: device.ownerId,
        deviceId: device.deviceId,
        resourceKind: 'stream',
        resourceId: match.ticketId,
        reasonCode: 'FORBIDDEN'
      })
      throw new HubError('FORBIDDEN', 'Insufficient device scope', 403)
    }
    device.lastSeenAtMs = nowMs
    this.persistSecurityState()
    return toDeviceView(device)
  }

  // ---------------------------------------------------------------------------
  // Live Push Stream Subscriptions (Instant Cut-Off on Revoke / Leave)
  // ---------------------------------------------------------------------------

  openStream(
    ctx: RequestContext,
    conversationId: string,
    callbacks?: StreamEventCallbacks
  ): HubPushStream {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId, ctx.accountId)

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
      _accountId: ctx.accountId,
      _onFrame: callbacks?.onFrame,
      _onClose: callbacks?.onClose,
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
        try {
          this._onClose?.(reason)
        } catch {
          /* isolate close callback errors */
        }
        recordAudit({
          action: 'stream.closed',
          outcome: 'allow',
          tenantId,
          actorId: ctx.actorId,
          deviceId: ctx.deviceId,
          conversationId,
          resourceKind: 'stream',
          resourceId: streamId,
          reasonCode: normalizeAuditReason(reason)
        })
      }
    }
    this.activeStreams.set(streamId, sub)
    return sub
  }

  // ---------------------------------------------------------------------------
  // Attachments (Stored in `ErasableContentStore`, Inherit Parent Audience)
  // ---------------------------------------------------------------------------

  attachToMessage(ctx: RequestContext, input: AttachToMessageInput): HubAttachmentView {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, input.conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)
    this.enforceSecretGuard(ctx, input.name, undefined, input.conversationId)

    const key = convCompositeKey(tenantId, input.conversationId)
    const messages = this.logState.messagesByConversation[key] ?? []
    const parent = messages.find((m) => m.messageId === input.parentMessageId)
    if (!parent || parent.status === 'deleted') {
      throw new HubError('NOT_FOUND', `Parent message not found or deleted: ${input.parentMessageId}`, 404)
    }

    const nowMs = this.now()
    const attachmentId = input.attachmentId ?? `att_${generateUuidV7(nowMs)}`
    if (this.logState.attachments.some((a) => a.tenantId === tenantId && a.attachmentId === attachmentId)) {
      throw new HubError('CONFLICT', `Attachment already exists: ${attachmentId}`, 409)
    }

    const contentSlotId = `slot_att_${generateUuidV7(nowMs)}`
    this.stores.content.put(contentSlotId, input.data)

    const record: HubAttachmentRecord = {
      attachmentId,
      tenantId,
      accountId: conv.accountId,
      conversationId: conv.conversationId,
      parentMessageId: parent.messageId,
      name: input.name.trim() || 'attachment',
      mimeType: input.mimeType.trim() || 'application/octet-stream',
      sizeBytes: Buffer.byteLength(input.data, 'utf8'),
      contentSlotId,
      createdAtMs: nowMs,
      createdBy: ctx.actorId
    }
    this.logState.attachments.push(record)
    conv.latestSeq += 1
    conv.updatedAtMs = nowMs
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
    this.persistEventLog()
    return {
      attachmentId: record.attachmentId,
      tenantId: record.tenantId,
      accountId: record.accountId,
      conversationId: record.conversationId,
      parentMessageId: record.parentMessageId,
      name: record.name,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      data: input.data,
      createdAtMs: record.createdAtMs,
      createdBy: record.createdBy
    }
  }

  fetchAttachment(
    ctx: RequestContext,
    conversationId: string,
    attachmentId: string,
    options: { requireExplicitGrant?: boolean } = {}
  ): HubAttachmentView {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId)

    const attachment = this.logState.attachments.find(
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
        resourceKind: 'attachment',
        resourceId: attachmentId,
        reasonCode: 'FORBIDDEN'
      })
      throw new HubError('FORBIDDEN', `Not authorized to access attachment "${attachmentId}"`, 403)
    }

    const key = convCompositeKey(tenantId, conversationId)
    const parent = (this.logState.messagesByConversation[key] ?? []).find(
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
        resourceKind: 'attachment',
        resourceId: attachmentId,
        reasonCode: 'FORBIDDEN'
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
        resourceKind: 'attachment',
        resourceId: attachmentId,
        reasonCode: 'OK'
      })
    }
    const data = this.stores.content.get(attachment.contentSlotId) ?? ''
    return {
      attachmentId: attachment.attachmentId,
      tenantId: attachment.tenantId,
      accountId: attachment.accountId,
      conversationId: attachment.conversationId,
      parentMessageId: attachment.parentMessageId,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      data,
      createdAtMs: attachment.createdAtMs,
      createdBy: attachment.createdBy
    }
  }

  // ---------------------------------------------------------------------------
  // Server-Side Tool & Attachment Grants (`agent + tool` Dual-Factor Auth)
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
    this.secState.resourceGrants.push(grant)
    this.persistSecurityState()
    return clone(grant)
  }

  revokeResourcePermission(ctx: RequestContext, grantId: string): ResourcePermissionGrant {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const grant = this.secState.resourceGrants.find((g) => g.tenantId === tenantId && g.grantId === grantId)
    if (!grant) {
      throw new HubError('NOT_FOUND', `Permission grant not found: ${grantId}`, 404)
    }
    if (grant.ownerId !== ctx.actorId) {
      throw new HubError('FORBIDDEN', 'Only grant owner may revoke this permission', 403)
    }
    grant.revokedAtMs = this.now()
    this.persistSecurityState()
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
    const matching = this.secState.resourceGrants.find(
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
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        reasonCode: 'FORBIDDEN'
      })
      throw new HubError(
        'FORBIDDEN',
        `Not authorized to access ${input.resourceKind} "${input.resourceId}"`,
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
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      reasonCode: 'OK'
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
      let normalizedRoute: BotRouteTuple | undefined
      let participantId = p.participantId
      let participantAccountId = p.accountId
      let participantPlatformId = p.platformId
      let participantAccountAlias = p.accountAlias

      if (p.route) {
        normalizedRoute = normalizeRouteTuple(p.route, this.hubId)
        const routeKey = buildBotRouteKey(normalizedRoute)
        const registered = this.findBotRecord(tenantId, routeKey)
        if (!registered || !registered.enabled) {
          throw new HubError('NOT_FOUND', `Bot route not registered or disabled: ${routeKey}`, 404)
        }
        participantAccountId = normalizedRoute.accountId
        participantPlatformId = normalizedRoute.providerId
        participantAccountAlias = registered.accountAlias
        if (!participantId || !participantId.trim()) {
          participantId = routeKey
        }
      }

      if (!isValidEntityId(participantId) && !normalizedRoute) {
        throw new HubError('INVALID_INPUT', `Invalid participantId: ${participantId}`, 400)
      }
      if (
        participantAccountId &&
        participantAccountId !== accountId &&
        (normalizedRoute !== undefined ||
          this.findAccountPolicy(tenantId, accountId) !== undefined ||
          this.findAccountPolicy(tenantId, participantAccountId) !== undefined)
      ) {
        if (input.kind === 'dm') {
          throw new HubError('FORBIDDEN', 'DM conversations cannot include cross-account participants', 403)
        }
        if (!this.canAccountsCollaborate(tenantId, accountId, participantAccountId)) {
          this.recordAudit({
            action: 'acl.denied',
            outcome: 'deny',
            tenantId,
            actorId: ctx.actorId,
            deviceId: ctx.deviceId,
            resourceKind: 'room',
            reasonCode: 'ACCOUNT_ISOLATED'
          })
          throw new HubError(
            'FORBIDDEN',
            `Account "${participantAccountId}" is isolated or not in the same shared workspace`,
            403
          )
        }
      }
      if (seenIds.has(participantId)) continue
      seenIds.add(participantId)
      participants.push({
        participantId,
        kind: p.kind,
        role: p.role,
        displayName: p.displayName.trim() || participantId,
        ...(participantPlatformId ? { platformId: participantPlatformId } : {}),
        ...(participantAccountId ? { accountId: participantAccountId } : {}),
        ...(participantAccountAlias ? { accountAlias: participantAccountAlias } : {}),
        ...(normalizedRoute ? { route: normalizedRoute } : {}),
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
      this.logState.conversations.some(
        (c) => c.tenantId === tenantId && c.conversationId === conversationId
      )
    ) {
      throw new HubError('CONFLICT', `Conversation already exists: ${conversationId}`, 409)
    }

    let normalizedGroupMode: HubGroupMode | undefined
    let normalizedMaxTurns: number | undefined
    if (input.kind === 'group') {
      if (input.groupMode !== undefined) {
        if (input.groupMode !== 'auto' && input.groupMode !== 'manual') {
          throw new HubError('INVALID_INPUT', 'groupMode must be "auto" or "manual"', 400)
        }
        normalizedGroupMode = input.groupMode
      } else {
        normalizedGroupMode = 'auto'
      }
      if (input.maxTurns !== undefined) {
        if (!Number.isInteger(input.maxTurns) || input.maxTurns < 1 || input.maxTurns > 24) {
          throw new HubError('INVALID_INPUT', 'maxTurns must be an integer between 1 and 24', 400)
        }
        normalizedMaxTurns = input.maxTurns
      } else {
        normalizedMaxTurns = 8
      }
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
      ...(normalizedGroupMode ? { groupMode: normalizedGroupMode } : {}),
      ...(normalizedMaxTurns !== undefined ? { maxTurns: normalizedMaxTurns } : {}),
      ...(input.parentConversationId ? { parentConversationId: input.parentConversationId } : {}),
      ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
      participants
    }

    const key = convCompositeKey(tenantId, conversationId)
    this.logState.conversations.push(conv)
    this.logState.messagesByConversation[key] = []
    this.logState.minRetainedSeqByConversation[key] = 0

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
          participantIds: conv.participants.map((p) => p.participantId),
          ...(conv.groupMode ? { groupMode: conv.groupMode } : {}),
          ...(conv.maxTurns !== undefined ? { maxTurns: conv.maxTurns } : {})
        }
      },
      conv
    )
    this.recordIdempotent(ledgerKey, payloadHash, event.eventId, conv, nowMs)
    this.persistAll()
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
      accountAlias?: string
      route?: BotRouteTuple
    }
  ): MutationResult<HubParticipant> {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const callerAccountId = ctx.accountId?.trim() || ctx.actorId
    const conv = this.getConversationMutable(tenantId, conversationId)
    const caller = this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId, ctx.accountId)
    if (caller.role !== 'owner' && caller.role !== 'admin') {
      throw new HubError('FORBIDDEN', 'Only owner/admin may add participants', 403)
    }
    if (conv.kind === 'dm') {
      throw new HubError('CONFLICT', 'Cannot add a third participant to a DM conversation', 409)
    }
    let normalizedRoute: BotRouteTuple | undefined
    let targetId = participant.participantId
    let targetAccountId = participant.accountId
    let targetPlatformId = participant.platformId
    let targetAccountAlias = participant.accountAlias

    if (participant.route) {
      normalizedRoute = normalizeRouteTuple(participant.route, this.hubId)
      const routeKey = buildBotRouteKey(normalizedRoute)
      const registered = this.findBotRecord(tenantId, routeKey)
      if (!registered || !registered.enabled) {
        throw new HubError('NOT_FOUND', `Bot route not registered or disabled: ${routeKey}`, 404)
      }
      targetAccountId = normalizedRoute.accountId
      targetPlatformId = normalizedRoute.providerId
      targetAccountAlias = registered.accountAlias
      if (!targetId || !targetId.trim()) targetId = routeKey
    }

    if (
      targetAccountId &&
      targetAccountId !== callerAccountId &&
      (normalizedRoute !== undefined ||
        this.findAccountPolicy(tenantId, callerAccountId) !== undefined ||
        this.findAccountPolicy(tenantId, targetAccountId) !== undefined)
    ) {
      if (!this.canAccountsCollaborate(tenantId, callerAccountId, targetAccountId)) {
        this.recordAudit({
          action: 'acl.denied',
          outcome: 'deny',
          tenantId,
          actorId: ctx.actorId,
          deviceId: ctx.deviceId,
          conversationId,
          resourceKind: 'room',
          resourceId: conversationId,
          reasonCode: 'ACCOUNT_ISOLATED'
        })
        throw new HubError(
          'FORBIDDEN',
          `Account "${targetAccountId}" is isolated or not in the same shared workspace`,
          403
        )
      }
    }

    const existing = conv.participants.find(
      (p) => p.participantId === targetId && p.leftAtMs === undefined
    )
    if (existing) {
      throw new HubError('CONFLICT', `Participant already active: ${targetId}`, 409)
    }
    const nowMs = this.now()
    const added: HubParticipant = {
      participantId: targetId,
      kind: participant.kind,
      role: participant.role,
      displayName: participant.displayName.trim() || targetId,
      ...(targetPlatformId ? { platformId: targetPlatformId } : {}),
      ...(targetAccountId ? { accountId: targetAccountId } : {}),
      ...(targetAccountAlias ? { accountAlias: targetAccountAlias } : {}),
      ...(normalizedRoute ? { route: normalizedRoute } : {}),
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
    this.persistEventLog()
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
    this.persistEventLog()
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
    this.persistEventLog()
    return { data: clone(target), event: clone(event), deduplicated: false }
  }

  // ---------------------------------------------------------------------------
  // Messages: Post, Edit (CAS + Delete-Wins), Physical Erasure & Offline CAS
  // ---------------------------------------------------------------------------

  postMessage(
    ctx: RequestContext,
    input: PostMessageInput,
    internalOptions?: { botAuthor?: InternalBotAuthor }
  ): MutationResult<HubMessage> & { routingReceipts?: HubBotRouteReceipt[] } {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, input.conversationId)
    const caller = this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId, ctx.accountId)
    if (caller.role === 'observer') {
      throw new HubError('FORBIDDEN', 'Observer participants cannot post messages', 403)
    }
    if (caller.muted) {
      throw new HubError('FORBIDDEN', 'Muted participants cannot post messages', 403)
    }

    let effectiveAuthorId = ctx.actorId
    let effectiveAuthorKind: ParticipantKind = caller.kind
    let effectiveAuthorDisplayName: string | undefined = caller.displayName
    let effectiveAuthorRoute: BotRouteTuple | undefined = caller.route
    let effectiveAuthorDeviceId = ctx.deviceId

    if (internalOptions?.botAuthor) {
      const ba = internalOptions.botAuthor
      const normalizedBotRoute = normalizeRouteTuple(ba.authorRoute, this.hubId)
      const cleanAuthorId = (ba.authorId ?? '').trim() || buildBotRouteKey(normalizedBotRoute)
      const cleanDisplayName = (ba.authorDisplayName ?? '').trim() || normalizedBotRoute.botId
      effectiveAuthorId = cleanAuthorId
      effectiveAuthorKind = 'bot'
      effectiveAuthorDisplayName = cleanDisplayName
      effectiveAuthorRoute = normalizedBotRoute
      effectiveAuthorDeviceId = `hub-bot:${normalizedBotRoute.providerId}:${normalizedBotRoute.botId}`
    }

    const text = input.text
    if (typeof text !== 'string' || text.trim().length === 0 || text.length > MAX_TEXT_CHARS) {
      throw new HubError('INVALID_INPUT', 'Message text must be non-empty and within 64 KiB', 400)
    }
    this.enforceSecretGuard(ctx, text, input.metadata, input.conversationId)

    let normalizedMentions: BotRouteTuple[] | undefined
    let routingReceipts: HubBotRouteReceipt[] | undefined
    if (input.mentions && input.mentions.length > 0) {
      const resolved = this.resolveAndRouteConversationMentions(ctx, conv, input.mentions)
      normalizedMentions = resolved.mentions
      routingReceipts = resolved.receipts
    }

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
        authorId: effectiveAuthorId,
        authorKind: effectiveAuthorKind,
        threadId: input.threadId ?? null,
        parentMessageId: input.parentMessageId ?? null,
        replyToMessageId: input.replyToMessageId ?? null,
        visibility,
        mentions: normalizedMentions ?? null,
        externalRef: input.externalRef ?? null
      })
    )
    const existing = this.lookupIdempotent<HubMessage>(ledgerKey, payloadHash, nowMs)
    if (existing) return existing

    const key = convCompositeKey(tenantId, input.conversationId)
    const convMessages = (this.logState.messagesByConversation[key] ??= [])
    const contentSha256 = sha256Hex(text)

    // Strict Message-ID idempotent deduplication (handles disconnect/retry with client-chosen messageId)
    let explicitMessageId: string | undefined
    if (input.messageId !== undefined) {
      const trimmedId = input.messageId.trim()
      if (!isValidEntityId(trimmedId)) {
        throw new HubError('INVALID_INPUT', 'Invalid messageId format', 400)
      }
      explicitMessageId = trimmedId
      const existingById = convMessages.find((m) => m.messageId === trimmedId)
      if (existingById) {
        const sameAuthor = existingById.authorId === effectiveAuthorId
        const initialRevSlot = existingById.revisions[0]?.contentSlotId
        const initialRevText = initialRevSlot ? this.stores.content.get(initialRevSlot) : null
        const matchesCurrentOrInitialContent =
          existingById.audit.contentSha256 === contentSha256 ||
          (initialRevText !== null && sha256Hex(initialRevText) === contentSha256)
        const samePayload =
          matchesCurrentOrInitialContent &&
          (existingById.threadId ?? null) === (input.threadId ?? null) &&
          (existingById.parentMessageId ?? null) === (input.parentMessageId ?? null) &&
          (existingById.replyToMessageId ?? null) === (input.replyToMessageId ?? null)
        if (!sameAuthor || !samePayload) {
          throw new HubError(
            'IDEMPOTENCY_CONFLICT',
            `messageId "${trimmedId}" was already committed with different content or author`,
            409
          )
        }
        const origEvent = this.logState.events.find((e) => e.eventId === existingById.audit.createdEventId)
        const hydratedExisting = this.hydrateMessage(existingById)
        return {
          data: hydratedExisting,
          event: origEvent
            ? clone(origEvent)
            : {
                eventId: existingById.audit.createdEventId,
                tenantId,
                logSeq: this.logState.latestLogSeq,
                conversationId: conv.conversationId,
                conversationSeq: existingById.seq,
                type: 'message.created',
                actorId: existingById.authorId,
                deviceId: existingById.authorDeviceId,
                occurredAtMs: existingById.createdAtMs,
                visibility: clone(existingById.visibility),
                payload: { messageId: existingById.messageId }
              },
          deduplicated: true,
          ...(routingReceipts ? { routingReceipts } : {})
        }
      }
    }

    if (input.replyToMessageId && !convMessages.some((m) => m.messageId === input.replyToMessageId)) {
      throw new HubError('NOT_FOUND', `replyToMessageId not found: ${input.replyToMessageId}`, 404)
    }
    if (input.parentMessageId && !convMessages.some((m) => m.messageId === input.parentMessageId)) {
      throw new HubError('NOT_FOUND', `parentMessageId not found: ${input.parentMessageId}`, 404)
    }

    conv.latestSeq += 1
    conv.updatedAtMs = nowMs
    const messageId = explicitMessageId ?? createMessageId(nowMs)
    const contentSlotId = `slot_msg_${generateUuidV7(nowMs)}`

    // Store raw body strictly in `ErasableContentStore`; `EventLogStore` holds slot ID only!
    this.stores.content.put(contentSlotId, text)

    const safeMeta =
      input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
        ? clone(input.metadata)
        : undefined

    const event = this.appendEvent(
      {
        tenantId,
        conversationId: conv.conversationId,
        conversationSeq: conv.latestSeq,
        type: 'message.created',
        actorId: effectiveAuthorId,
        deviceId: effectiveAuthorDeviceId,
        occurredAtMs: nowMs,
        idempotencyKey: input.idempotencyKey,
        visibility,
        contentSlotId,
        payload: {
          messageId,
          threadId: input.threadId,
          parentMessageId: input.parentMessageId,
          replyToMessageId: input.replyToMessageId,
          authorId: effectiveAuthorId,
          authorKind: effectiveAuthorKind,
          ...(effectiveAuthorDisplayName ? { authorDisplayName: effectiveAuthorDisplayName } : {}),
          ...(effectiveAuthorRoute ? { authorRoute: clone(effectiveAuthorRoute) } : {}),
          version: 1,
          contentSha256,
          ...(safeMeta ? { metadata: safeMeta } : {}),
          ...(normalizedMentions ? { mentions: normalizedMentions } : {}),
          ...(routingReceipts ? { routingReceipts } : {}),
          ...(input.externalRef ? { externalRef: input.externalRef } : {})
        }
      },
      conv
    )

    const record: HubMessageRecord = {
      tenantId,
      messageId,
      conversationId: conv.conversationId,
      seq: conv.latestSeq,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
      ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
      authorId: effectiveAuthorId,
      authorKind: effectiveAuthorKind,
      ...(effectiveAuthorDisplayName ? { authorDisplayName: effectiveAuthorDisplayName } : {}),
      ...(effectiveAuthorRoute ? { authorRoute: clone(effectiveAuthorRoute) } : {}),
      authorDeviceId: effectiveAuthorDeviceId,
      currentContentSlotId: contentSlotId,
      version: 1,
      status: 'active',
      visibility,
      ...(safeMeta ? { metadata: safeMeta } : {}),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      revisions: [
        {
          version: 1,
          contentSlotId,
          editedBy: effectiveAuthorId,
          editedAtMs: nowMs,
          deviceId: effectiveAuthorDeviceId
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

    convMessages.push(record)
    const hydrated = this.hydrateMessage(record)
    this.recordIdempotent(ledgerKey, payloadHash, event.eventId, hydrated, nowMs)
    this.persistAll()
    return {
      data: hydrated,
      event: clone(event),
      deduplicated: false,
      ...(routingReceipts ? { routingReceipts } : {})
    }
  }

  editMessage(
    ctx: RequestContext,
    input: EditMessageInput,
    internalOptions?: { botAuthor?: InternalBotAuthor }
  ): MutationResult<HubMessage> {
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
    const convMessages = this.logState.messagesByConversation[key] ?? []
    const record = convMessages.find((m) => m.messageId === input.messageId)
    if (!record) {
      throw new HubError('NOT_FOUND', `Message not found: ${input.messageId}`, 404)
    }
    const isInternalBotAuthor =
      Boolean(internalOptions?.botAuthor) &&
      record.authorKind === 'bot' &&
      record.authorId === internalOptions!.botAuthor!.authorId
    if (
      !isInternalBotAuthor &&
      record.authorId !== ctx.actorId &&
      caller.role !== 'owner' &&
      caller.role !== 'admin'
    ) {
      throw new HubError('FORBIDDEN', 'Only author or owner/admin may edit this message', 403)
    }
    if (record.status === 'deleted') {
      throw new HubError('DELETED_CONFLICT', 'Cannot edit a deleted message (delete-wins)', 409, {
        messageId: record.messageId,
        deletedAtMs: record.deletedAtMs,
        deletedBy: record.deletedBy
      })
    }
    if (record.version !== input.expectedVersion) {
      const visibleToCaller = canActorSeeVisibility(ctx.actorId, record.visibility)
      throw new HubError(
        'VERSION_CONFLICT',
        `Version conflict: expected ${input.expectedVersion}, current is ${record.version}`,
        409,
        {
          messageId: record.messageId,
          expectedVersion: input.expectedVersion,
          currentVersion: record.version,
          ...(visibleToCaller
            ? { currentText: this.stores.content.get(record.currentContentSlotId) ?? '' }
            : {}),
          updatedAtMs: record.updatedAtMs
        }
      )
    }

    conv.latestSeq += 1
    conv.updatedAtMs = nowMs
    const nextVersion = record.version + 1
    const contentSlotId = `slot_msg_${generateUuidV7(nowMs)}`
    const contentSha256 = sha256Hex(text)
    this.stores.content.put(contentSlotId, text)

    const safeMeta =
      input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
        ? clone(input.metadata)
        : undefined
    const effectiveActorId = isInternalBotAuthor ? record.authorId : ctx.actorId
    const effectiveDeviceId = isInternalBotAuthor ? record.authorDeviceId : ctx.deviceId

    const event = this.appendEvent(
      {
        tenantId,
        conversationId: conv.conversationId,
        conversationSeq: conv.latestSeq,
        type: 'message.edited',
        actorId: effectiveActorId,
        deviceId: effectiveDeviceId,
        occurredAtMs: nowMs,
        idempotencyKey: input.idempotencyKey,
        visibility: record.visibility,
        contentSlotId,
        payload: {
          messageId: record.messageId,
          previousVersion: record.version,
          version: nextVersion,
          contentSha256,
          ...(safeMeta ? { metadata: safeMeta } : {})
        }
      },
      conv
    )

    record.currentContentSlotId = contentSlotId
    record.version = nextVersion
    record.updatedAtMs = nowMs
    if (safeMeta) {
      record.metadata = safeMeta
    }
    record.revisions.push({
      version: nextVersion,
      contentSlotId,
      editedBy: effectiveActorId,
      editedAtMs: nowMs,
      deviceId: effectiveDeviceId
    })
    record.audit.lastEventId = event.eventId
    record.audit.contentSha256 = contentSha256

    const hydrated = this.hydrateMessage(record)
    this.recordIdempotent(ledgerKey, payloadHash, event.eventId, hydrated, nowMs)
    this.persistAll()
    return { data: hydrated, event: clone(event), deduplicated: false }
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
    const convMessages = this.logState.messagesByConversation[key] ?? []
    const record = convMessages.find((m) => m.messageId === input.messageId)
    if (!record) {
      throw new HubError('NOT_FOUND', `Message not found: ${input.messageId}`, 404)
    }
    if (record.authorId !== ctx.actorId && caller.role !== 'owner' && caller.role !== 'admin') {
      throw new HubError('FORBIDDEN', 'Only author or owner/admin may delete this message', 403)
    }

    if (record.status === 'deleted') {
      const priorDeleteEvent = this.logState.events.find(
        (e) => e.eventId === record.audit.lastEventId
      )
      return {
        data: this.hydrateMessage(record),
        event: priorDeleteEvent
          ? clone(priorDeleteEvent)
          : {
              eventId: record.audit.lastEventId,
              tenantId,
              logSeq: this.logState.minRetainedLogSeq,
              conversationId: conv.conversationId,
              conversationSeq: record.seq,
              type: 'message.deleted',
              actorId: record.deletedBy ?? ctx.actorId,
              deviceId: ctx.deviceId,
              occurredAtMs: record.deletedAtMs ?? nowMs,
              visibility: clone(record.visibility),
              payload: { messageId: record.messageId }
            },
        deduplicated: true
      }
    }

    // Physically shred all revision content slots AND any child attachment slots in `ErasableContentStore`!
    // `EventLogStore` remains append-only with ZERO retained plaintext!
    for (const rev of record.revisions) {
      this.stores.content.shred(rev.contentSlotId)
    }
    this.stores.content.shred(record.currentContentSlotId)
    for (const att of this.logState.attachments) {
      if (att.tenantId === tenantId && att.parentMessageId === record.messageId) {
        this.stores.content.shred(att.contentSlotId)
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
        visibility: record.visibility,
        payload: {
          messageId: record.messageId,
          deletedBy: ctx.actorId,
          ...(reason ? { reason } : {})
        }
      },
      conv
    )

    record.status = 'deleted'
    record.deletedAtMs = nowMs
    record.deletedBy = ctx.actorId
    record.updatedAtMs = nowMs
    record.audit.lastEventId = event.eventId
    if (reason) record.audit.deletedAuditReason = reason

    const hydrated = this.hydrateMessage(record)
    this.recordIdempotent(ledgerKey, payloadHash, event.eventId, hydrated, nowMs)
    this.persistEventLog()
    this.recordAudit({
      action: 'message.deleted',
      outcome: 'allow',
      tenantId,
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      conversationId: conv.conversationId,
      resourceKind: 'message',
      resourceId: record.messageId,
      reasonCode: 'CONTENT_SHREDDED'
    })
    return { data: hydrated, event: clone(event), deduplicated: false }
  }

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
        const serverText =
          typeof error.details?.['currentText'] === 'string' ? error.details['currentText'] : undefined
        return {
          status: 'conflict_version_mismatch',
          expectedBaseVersion: mutation.baseVersion,
          currentVersion: Number(error.details?.['currentVersion'] ?? 0),
          ...(serverText !== undefined ? { serverText } : {})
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
    for (const event of this.logState.events) {
      if (event.tenantId !== tenantId || event.conversationId !== conversationId) continue
      if (canActorSeeVisibility(actorId, event.visibility)) count += 1
    }
    return count
  }

  private buildWatermark(conv: HubConversation, ctx: RequestContext): ConversationReadWatermark {
    const key = convCompositeKey(conv.tenantId, conv.conversationId)
    const visibleMessages = (this.logState.messagesByConversation[key] ?? []).filter((m) =>
      canActorSeeVisibility(ctx.actorId, m.visibility)
    )
    const cursor = this.logState.cursors.find(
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
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId, ctx.accountId)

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
    const minRetainedSeq = this.logState.minRetainedSeqByConversation[key] ?? 0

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

    for (const event of this.logState.events) {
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
      visible.push(this.projectEventForPrincipal(event, visiblePos))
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

    if (afterLogSeq < this.logState.minRetainedLogSeq) {
      return {
        opaqueCursor: sealBoundCursor(
          {
            v: 1,
            tenantId,
            actorId: ctx.actorId,
            deviceId: ctx.deviceId,
            scope,
            visiblePos,
            internalSeq: this.logState.latestLogSeq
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
    for (const conv of this.logState.conversations) {
      if (conv.tenantId !== tenantId) continue
      if (!conv.participants.some((p) => p.participantId === ctx.actorId && p.leftAtMs === undefined)) {
        continue
      }
      if (conv.kind === 'dm' && ctx.accountId && conv.accountId !== ctx.accountId) continue
      if (
        conv.kind === 'group' &&
        ctx.accountId &&
        conv.accountId !== ctx.accountId &&
        (this.findAccountPolicy(tenantId, ctx.accountId) !== undefined ||
          this.findAccountPolicy(tenantId, conv.accountId) !== undefined) &&
        !this.canAccountsCollaborate(tenantId, ctx.accountId, conv.accountId)
      ) {
        continue
      }
      memberConvIds.add(conv.conversationId)
    }

    const visible: ProjectedHubEvent[] = []
    let nextLogSeq = afterLogSeq
    let hasMore = false

    for (const event of this.logState.events) {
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
      visible.push(this.projectEventForPrincipal(event, visiblePos))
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
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId, ctx.accountId)

    const key = convCompositeKey(tenantId, conversationId)
    const messages = (this.logState.messagesByConversation[key] ?? [])
      .filter((msg) => canActorSeeVisibility(ctx.actorId, msg.visibility))
      .map((msg) => this.hydrateMessage(msg))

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

  listConversationPreviews(ctx: RequestContext): LightweightConversationPreview[] {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const previews: LightweightConversationPreview[] = []

    for (const conv of this.logState.conversations) {
      if (conv.tenantId !== tenantId) continue
      const active = conv.participants.some(
        (p) => p.participantId === ctx.actorId && p.leftAtMs === undefined
      )
      if (!active) continue
      if (conv.kind === 'dm' && ctx.accountId && conv.accountId !== ctx.accountId) continue
      if (
        conv.kind === 'group' &&
        ctx.accountId &&
        conv.accountId !== ctx.accountId &&
        (this.findAccountPolicy(tenantId, ctx.accountId) !== undefined ||
          this.findAccountPolicy(tenantId, conv.accountId) !== undefined) &&
        !this.canAccountsCollaborate(tenantId, ctx.accountId, conv.accountId)
      ) {
        continue
      }

      const key = convCompositeKey(tenantId, conv.conversationId)
      const visibleMessages = (this.logState.messagesByConversation[key] ?? []).filter(
        (m) => m.status === 'active' && canActorSeeVisibility(ctx.actorId, m.visibility)
      )
      const lastVisible = visibleMessages[visibleMessages.length - 1]
      const lastText = lastVisible ? (this.stores.content.get(lastVisible.currentContentSlotId) ?? '') : undefined
      const watermark = this.buildWatermark(conv, ctx)

      const primaryBotRoute =
        conv.kind === 'dm'
          ? (conv.primaryBotRoute ?? conv.participants.find((p) => p.kind === 'bot' && p.route)?.route)
          : undefined

      previews.push({
        conversationId: conv.conversationId,
        kind: conv.kind,
        title: conv.title,
        ...(conv.titleCustomized ? { titleCustomized: true } : {}),
        ...(primaryBotRoute ? { primaryBotRoute: clone(primaryBotRoute) } : {}),
        lastVisibleSeq: visibleMessages.length,
        ...(lastVisible && lastText !== undefined
          ? {
              lastMessagePreview: lastText.slice(0, 140),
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

  createEventStoreContractAdapter(ctx: RequestContext): HubEventStoreContract {
    return {
      readEventsSince: async (request: SyncCursorRequest): Promise<SyncCursorResponse> => {
        const res = this.pullGlobalEvents(ctx, {
          afterCursor: request.afterCursor,
          conversationIds: request.conversationIds,
          limit: request.limit
        })
        const tenantId = normalizeTenant(ctx.tenantId)
        const watermarks = this.logState.conversations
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

    let state = this.logState.cursors.find(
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
      this.logState.cursors.push(state)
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
    this.persistEventLog()
    return clone(state)
  }

  compactEventsUpTo(upToLogSeq: number): { prunedCount: number; minRetainedLogSeq: number } {
    const target = Math.min(this.logState.latestLogSeq, Math.max(0, Math.floor(upToLogSeq)))
    if (target <= this.logState.minRetainedLogSeq) {
      return { prunedCount: 0, minRetainedLogSeq: this.logState.minRetainedLogSeq }
    }

    let prunedCount = 0
    const kept: HubEvent[] = []
    for (const event of this.logState.events) {
      if (event.logSeq <= target) {
        prunedCount += 1
        if (event.conversationId !== '__hub__') {
          const key = convCompositeKey(event.tenantId, event.conversationId)
          const prev = this.logState.minRetainedSeqByConversation[key] ?? 0
          if (event.conversationSeq > prev) {
            this.logState.minRetainedSeqByConversation[key] = event.conversationSeq
          }
        }
      } else {
        kept.push(event)
      }
    }
    this.logState.events = kept
    this.logState.minRetainedLogSeq = target
    this.persistEventLog()
    return { prunedCount, minRetainedLogSeq: this.logState.minRetainedLogSeq }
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
      latestLogSeq: this.logState.latestLogSeq,
      minRetainedLogSeq: this.logState.minRetainedLogSeq,
      conversationCount: this.logState.conversations.length,
      retainedEventCount: this.logState.events.length,
      deviceCount: this.secState.devices.length,
      auditEntryCount: this.secState.auditLog.length,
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

  // ---------------------------------------------------------------------------
  // Multi-Account Shared Workspace vs Isolated Account, 4-Tuple Bot Directory,
  // Execution Node Locality & AC-8A Workspace Contacts / Actions / Delegations
  // ---------------------------------------------------------------------------

  private findAccountPolicy(tenantId: string, accountId: string): HubAccountCollaborationPolicy | undefined {
    const policies = (this.logState.accountPolicies ??= [])
    return policies.find((p) => p.tenantId === tenantId && p.accountId === accountId)
  }

  private findBotRecord(tenantId: string, routeKey: string): HubBotDirectoryItem | undefined {
    const bots = (this.logState.bots ??= [])
    return bots.find((b) => b.tenantId === tenantId && b.routeKey === routeKey)
  }

  private resolveExecutionNode(tenantId: string, nodeId?: string): HubExecutionNodeStatus | undefined {
    if (!nodeId) return undefined
    const nodes = (this.logState.executionNodes ??= [])
    return nodes.find((n) => n.tenantId === tenantId && n.nodeId === nodeId)
  }

  private resolveBotOnlineStatus(tenantId: string, bot: HubBotDirectoryItem): BotOnlineStatus {
    if (bot.locality === 'cloud_bot') {
      return bot.enabled ? bot.onlineStatus : 'offline'
    }
    const node = this.resolveExecutionNode(tenantId, bot.executionNodeId)
    if (!node || node.status === 'offline') return 'offline'
    if (node.status === 'degraded') return 'busy'
    return bot.enabled ? 'online' : 'offline'
  }

  canAccountsCollaborate(tenantId: string, accountA: string, accountB: string): boolean {
    if (accountA === accountB) return true
    const policyA = this.findAccountPolicy(tenantId, accountA)
    const policyB = this.findAccountPolicy(tenantId, accountB)
    if (!policyA || !policyB) return false
    if (policyA.collaborationMode !== 'shared_workspace' || policyB.collaborationMode !== 'shared_workspace') {
      return false
    }
    if (!policyA.workspaceId || !policyB.workspaceId) return false
    return policyA.workspaceId === policyB.workspaceId
  }

  getAccountCollaborationPolicy(ctx: RequestContext, accountId?: string): HubAccountCollaborationPolicy | null {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const callerAccountId = ctx.accountId?.trim() || ctx.actorId
    const targetAccountId = accountId?.trim() || callerAccountId
    if (targetAccountId !== callerAccountId) {
      throw new HubError('FORBIDDEN', 'Cannot read another account collaboration policy directly', 403)
    }
    const found = this.findAccountPolicy(tenantId, targetAccountId)
    return found ? clone(found) : null
  }

  /**
   * Internal server-only policy lookup for fail-closed cross-account ACL evaluation
   * (never exposed directly over HTTP). Defaults to `isolated_account` when unset.
   */
  getAccountCollaborationStatusInternal(
    tenantIdRaw: string | undefined,
    accountId: string
  ): {
    mode: 'shared_workspace' | 'isolated_account'
    workspaceId?: string
    denied: readonly WorkspaceContactAction[]
  } {
    const tenantId = normalizeTenant(tenantIdRaw)
    const found = this.findAccountPolicy(tenantId, accountId)
    if (!found) {
      return { mode: 'isolated_account', denied: [] }
    }
    return {
      mode: found.collaborationMode,
      ...(found.workspaceId ? { workspaceId: found.workspaceId } : {}),
      denied: [...found.denied]
    }
  }

  /**
   * Persisted HTTP replay protection backed by `SecurityStateStore`:
   * - Unified 60s clock skew window (`envelopeReplayGuard` persisted in `seenNonces`)
   * - Persisted nonce deduplication surviving Hub restarts
   * - Optional 64-wide `X-Hub-Client-Seq` sliding bitmap bound to the authenticated device
   */
  verifyHttpReplayProtection(
    ctx: RequestContext,
    params: { scopeKey: string; timestampMs: number; nonce: string; clientSeq?: number }
  ): void {
    const tenantId = normalizeTenant(ctx.tenantId)
    try {
      this.envelopeReplayGuard.verifyAndConsume(params.scopeKey, params.timestampMs, params.nonce)
      if (params.clientSeq !== undefined) {
        const device = this.secState.devices.find(
          (d) => d.tenantId === tenantId && d.deviceId === ctx.deviceId
        )
        if (!device) {
          throw new HubError('UNAUTHORIZED', 'Device not registered for replay window tracking', 401)
        }
        device.replayWindow = verifyAndAdvanceReplayWindow(device.replayWindow, params.clientSeq)
      }
      this.persistSecurityState()
    } catch (error) {
      if (error instanceof HubError && error.code === 'REPLAY_DETECTED') {
        this.recordAudit({
          action: 'replay.blocked',
          outcome: 'deny',
          tenantId,
          actorId: ctx.actorId,
          deviceId: ctx.deviceId,
          resourceKind: 'envelope',
          reasonCode: 'REPLAY_DETECTED'
        })
      }
      throw error
    }
  }

  /**
   * Loads persisted anti-loop trace, correlation hop counters, and delegation
   * idempotency records from `EventLogStore` so restart preserves all guardrails.
   */
  getPersistedDelegationGuardState(): {
    traceByCorrelation: Map<string, DelegationTraceHop[]>
    hopsByCorrelation: Map<string, number>
    idempotencyRecords: Map<string, { requestId: string; payloadFingerprint: string; response: DelegationResponse }>
    cachedResults: Map<string, Record<string, unknown>>
  } {
    const state: PersistedDelegationGuardState = (this.logState.delegationGuardState ??= {
      traceByCorrelation: {},
      hopsByCorrelation: {},
      idempotencyRecords: {}
    })
    const traceByCorrelation = new Map<string, DelegationTraceHop[]>()
    for (const [k, v] of Object.entries(state.traceByCorrelation)) {
      traceByCorrelation.set(k, clone(v))
    }
    const hopsByCorrelation = new Map<string, number>()
    for (const [k, v] of Object.entries(state.hopsByCorrelation)) {
      hopsByCorrelation.set(k, v)
    }
    const idempotencyRecords = new Map<
      string,
      { requestId: string; payloadFingerprint: string; response: DelegationResponse }
    >()
    const cachedResults = new Map<string, Record<string, unknown>>()
    for (const [k, entry] of Object.entries(state.idempotencyRecords)) {
      idempotencyRecords.set(k, {
        requestId: entry.requestId,
        payloadFingerprint: entry.payloadFingerprint,
        response: clone(entry.response)
      })
      if (entry.cachedResult) {
        cachedResults.set(k, clone(entry.cachedResult))
      }
    }
    return { traceByCorrelation, hopsByCorrelation, idempotencyRecords, cachedResults }
  }

  recordPersistedDelegationGuardState(params: {
    correlationId: string
    nextTrace: readonly DelegationTraceHop[]
    nextChainHopCount: number
    scopedIdempotencyKey?: string
    idempotencyRecord?: PersistedDelegationIdempotencyEntry
  }): void {
    const state: PersistedDelegationGuardState = (this.logState.delegationGuardState ??= {
      traceByCorrelation: {},
      hopsByCorrelation: {},
      idempotencyRecords: {}
    })
    state.traceByCorrelation[params.correlationId] = clone([...params.nextTrace])
    state.hopsByCorrelation[params.correlationId] = params.nextChainHopCount
    if (params.scopedIdempotencyKey && params.idempotencyRecord) {
      state.idempotencyRecords[params.scopedIdempotencyKey] = clone(params.idempotencyRecord)
    }
    this.persistEventLog()
  }

  createDelegationApprovalTicket(
    ctx: RequestContext,
    input: {
      sourceConversationId: string
      targetRouteKey: string
      callerRouteKey?: string
      instructionHash: string
      reasons: readonly string[]
      ttlMs?: number
    }
  ): PersistedDelegationApproval {
    const tenantId = normalizeTenant(ctx.tenantId)
    const accountId = ctx.accountId?.trim() || ctx.actorId
    const nowMs = this.now()
    const approvalId = `appr_${generateUuidV7(nowMs)}`
    const ticket: PersistedDelegationApproval = {
      approvalId,
      tenantId,
      accountId,
      requestedByActorId: ctx.actorId,
      sourceConversationId: input.sourceConversationId,
      targetRouteKey: input.targetRouteKey,
      ...(input.callerRouteKey ? { callerRouteKey: input.callerRouteKey } : {}),
      instructionHash: input.instructionHash,
      reasons: [...input.reasons],
      status: 'pending',
      createdAtMs: nowMs,
      expiresAtMs: nowMs + Math.max(30_000, Math.min(30 * 60 * 1000, input.ttlMs ?? DEFAULT_APPROVAL_TTL_MS))
    }
    const approvals = (this.secState.delegationApprovals ??= [])
    approvals.push(ticket)
    this.recordAudit({
      action: 'delegation.denied',
      outcome: 'deny',
      tenantId,
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      resourceKind: 'delegation',
      resourceId: approvalId,
      reasonCode: 'APPROVAL_REQUIRED'
    })
    this.persistSecurityState()
    return clone(ticket)
  }

  decideDelegationApprovalTicket(
    ctx: RequestContext,
    approvalId: string,
    decision: 'approved' | 'rejected'
  ): PersistedDelegationApproval {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const accountId = ctx.accountId?.trim() || ctx.actorId
    const approvals = (this.secState.delegationApprovals ??= [])
    const ticket = approvals.find((t) => t.tenantId === tenantId && t.approvalId === approvalId)
    if (!ticket) {
      throw new HubError('NOT_FOUND', 'Approval ticket not found', 404)
    }
    if (ticket.accountId !== accountId) {
      throw new HubError('FORBIDDEN', 'Cannot decide an approval ticket belonging to another account', 403)
    }
    const nowMs = this.now()
    if (ticket.expiresAtMs <= nowMs) {
      throw new HubError('FORBIDDEN', 'Approval ticket has expired', 403)
    }
    if (ticket.status !== 'pending') {
      throw new HubError('CONFLICT', `Approval ticket is already ${ticket.status}`, 409)
    }
    ticket.status = decision
    ticket.decidedAtMs = nowMs
    ticket.decidedByActorId = ctx.actorId
    this.recordAudit({
      action: decision === 'approved' ? 'acl.allowed' : 'acl.denied',
      outcome: decision === 'approved' ? 'allow' : 'deny',
      tenantId,
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      resourceKind: 'delegation',
      resourceId: approvalId,
      reasonCode: decision === 'approved' ? 'APPROVAL_GRANTED' : 'APPROVAL_REJECTED'
    })
    this.persistSecurityState()
    return clone(ticket)
  }

  consumeApprovedDelegationTicket(
    ctx: RequestContext,
    input: {
      approvalId: string
      sourceConversationId: string
      targetRouteKey: string
      callerRouteKey?: string
      instructionHash: string
    }
  ): PersistedDelegationApproval {
    const tenantId = normalizeTenant(ctx.tenantId)
    const accountId = ctx.accountId?.trim() || ctx.actorId
    const approvals = (this.secState.delegationApprovals ??= [])
    const ticket = approvals.find((t) => t.tenantId === tenantId && t.approvalId === input.approvalId)
    if (!ticket) {
      throw new HubError('FORBIDDEN', 'Approval ticket not found or invalid', 403)
    }
    if (ticket.accountId !== accountId) {
      throw new HubError('FORBIDDEN', 'Approval ticket does not belong to authenticated account', 403)
    }
    const nowMs = this.now()
    if (ticket.expiresAtMs <= nowMs) {
      throw new HubError('FORBIDDEN', 'Approval ticket has expired', 403)
    }
    if (ticket.status !== 'approved') {
      throw new HubError(
        'FORBIDDEN',
        `Approval ticket cannot be used (status=${ticket.status})`,
        403
      )
    }
    if (
      ticket.sourceConversationId !== input.sourceConversationId ||
      ticket.targetRouteKey !== input.targetRouteKey ||
      (ticket.callerRouteKey ?? '') !== (input.callerRouteKey ?? '') ||
      ticket.instructionHash !== input.instructionHash
    ) {
      throw new HubError(
        'FORBIDDEN',
        'Approval ticket binding mismatch (conversation, target, caller, or instruction changed)',
        403
      )
    }
    ticket.status = 'consumed'
    ticket.consumedAtMs = nowMs
    this.persistSecurityState()
    return clone(ticket)
  }

  setAccountCollaborationPolicy(
    ctx: RequestContext,
    input: SetAccountCollaborationInput
  ): { policy: HubAccountCollaborationPolicy; impact: AccountCollaborationImpact; deduplicated: boolean } {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const callerAccountId = ctx.accountId?.trim() || ctx.actorId
    const targetAccountId = input.accountId?.trim() || callerAccountId
    if (targetAccountId !== callerAccountId) {
      this.recordAudit({
        action: 'acl.denied',
        outcome: 'deny',
        tenantId,
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        resourceKind: 'account',
        resourceId: targetAccountId,
        reasonCode: 'FORBIDDEN'
      })
      throw new HubError('FORBIDDEN', 'Account may only update its own collaboration policy', 403)
    }

    const rawMode = input.workspaceMode ?? input.collaborationMode
    const mode = normalizeCollaborationMode(rawMode)
    const rawWs = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
    if (mode === 'shared_workspace' && !rawWs) {
      throw new HubError('INVALID_INPUT', 'workspaceId is required when workspaceMode is "shared_workspace"', 400)
    }
    if (rawWs && !/^[a-zA-Z0-9_.-]{1,128}$/.test(rawWs)) {
      throw new HubError('INVALID_INPUT', 'Invalid workspaceId format', 400)
    }
    const workspaceId = mode === 'shared_workspace' ? rawWs : undefined
    const denied = mode === 'shared_workspace' ? normalizeDeniedActions(input.denied) : []

    const policies = (this.logState.accountPolicies ??= [])
    const existingIdx = policies.findIndex(
      (p) => p.tenantId === tenantId && p.accountId === targetAccountId
    )
    const previous = existingIdx >= 0 ? policies[existingIdx]! : undefined

    const nowMs = this.now()
    const revision =
      typeof input.revision === 'string' && input.revision.trim()
        ? input.revision.trim()
        : `rev_${generateUuidV7(nowMs)}`

    // Idempotent retry on identical revision + payload
    const idempotencyKey = input.idempotencyKey?.trim() || (input.revision ? `wsrev:${revision}` : undefined)
    const ledgerKey = idempotencyKey
      ? this.makeIdempotencyLedgerKey('setAccountCollaborationPolicy', ctx, targetAccountId, idempotencyKey)
      : undefined
    const payloadHash = sha256Hex(
      JSON.stringify({
        tenantId,
        accountId: targetAccountId,
        mode,
        workspaceId: workspaceId ?? null,
        revision,
        denied: [...denied].sort(),
        accountAlias: input.accountAlias?.trim() ?? null,
        providerId: input.providerId ?? null
      })
    )
    const dedup = this.lookupIdempotent<{
      policy: HubAccountCollaborationPolicy
      impact: AccountCollaborationImpact
    }>(ledgerKey, payloadHash, nowMs)
    if (dedup) {
      return { ...dedup.data, deduplicated: true }
    }

    const providerId: HubPlatformId = input.providerId ?? previous?.providerId ?? 'grok'
    if (!ALLOWED_BOT_PLATFORMS.has(providerId)) {
      throw new HubError('INVALID_INPUT', `Unsupported providerId: ${String(providerId)}`, 400)
    }
    const accountAlias = input.accountAlias?.trim() || previous?.accountAlias || targetAccountId
    this.enforceSecretGuard(ctx, accountAlias)

    const nextPolicy: HubAccountCollaborationPolicy = {
      hubId: this.hubId,
      tenantId,
      accountId: targetAccountId,
      accountAlias,
      providerId,
      ownerId: ctx.actorId,
      collaborationMode: mode,
      workspaceMode: mode,
      ...(workspaceId ? { workspaceId } : {}),
      revision,
      denied,
      updatedAtMs: nowMs
    }

    if (existingIdx >= 0) {
      policies[existingIdx] = nextPolicy
    } else {
      policies.push(nextPolicy)
    }

    // Keep registered bots under this account synced with updated alias/mode/workspace.
    const bots = (this.logState.bots ??= [])
    for (let i = 0; i < bots.length; i++) {
      const bot = bots[i]!
      if (bot.tenantId === tenantId && bot.route.accountId === targetAccountId) {
        bots[i] = {
          ...bot,
          accountAlias,
          collaborationMode: mode,
          ...(workspaceId ? { workspaceId } : { workspaceId: undefined }),
          disambiguationLabel: `${bot.displayName} · ${accountAlias} (${bot.providerId})`
        }
      }
    }

    // Immediately invalidate ALL previously issued workspace contact grants involving this account
    // (old revision MUST NEVER be reused even after leaving & rejoining the same workspace!).
    const grants = (this.logState.workspaceGrants ??= [])
    const revokedGrantIds: string[] = []
    for (const grant of grants) {
      if (grant.tenantId !== tenantId || grant.revokedAtMs !== undefined) continue
      const touchesAccount =
        grant.source.accountId === targetAccountId || grant.target.accountId === targetAccountId
      if (!touchesAccount) continue
      const matchesRevision =
        (grant.source.accountId !== targetAccountId || grant.sourceRevision === revision) &&
        (grant.target.accountId !== targetAccountId || grant.targetRevision === revision)
      if (!matchesRevision || mode !== 'shared_workspace' || grant.workspace !== workspaceId) {
        grant.revokedAtMs = nowMs
        revokedGrantIds.push(grant.grantId)
      }
    }

    // Immediately revoke cross-account group memberships, streams, and active delegations when leaving
    // a shared workspace, switching to isolated_account, or denying DIRECTORY/GROUP/DELEGATE.
    const revokedGroupConversationIds: string[] = []
    const revokedDelegationIds: string[] = []
    let closedStreamCount = 0

    const groupDisallowed =
      mode !== 'shared_workspace' || denied.includes('DIRECTORY') || denied.includes('GROUP')
    const delegateDisallowed =
      mode !== 'shared_workspace' || denied.includes('DIRECTORY') || denied.includes('DELEGATE')

    for (const conv of this.logState.conversations) {
      if (conv.tenantId !== tenantId || conv.kind !== 'group') continue
      let convTouched = false

      if (conv.accountId !== targetAccountId) {
        const stillCollaborating =
          !groupDisallowed && this.canAccountsCollaborate(tenantId, targetAccountId, conv.accountId)
        if (!stillCollaborating) {
          for (const p of conv.participants) {
            if (p.leftAtMs === undefined && p.accountId === targetAccountId) {
              p.leftAtMs = nowMs
              convTouched = true
              conv.latestSeq += 1
              conv.updatedAtMs = nowMs
              this.appendEvent(
                {
                  tenantId,
                  conversationId: conv.conversationId,
                  conversationSeq: conv.latestSeq,
                  type: 'participant.removed',
                  actorId: ctx.actorId,
                  deviceId: ctx.deviceId,
                  occurredAtMs: nowMs,
                  visibility: { mode: 'all' },
                  payload: { participantId: p.participantId }
                },
                conv
              )
            }
          }
          const closed = this.terminateStreams(
            (s) =>
              s.tenantId === tenantId &&
              s.conversationId === conv.conversationId &&
              s._accountId === targetAccountId,
            'MEMBERSHIP_REVOKED'
          )
          if (closed > 0) {
            closedStreamCount += closed
            convTouched = true
          }
        }
      } else {
        // Group owned by targetAccountId: revoke cross-account participants no longer authorized.
        for (const p of conv.participants) {
          if (p.leftAtMs !== undefined || !p.accountId || p.accountId === targetAccountId) continue
          const stillCollaborating =
            !groupDisallowed && this.canAccountsCollaborate(tenantId, targetAccountId, p.accountId)
          if (!stillCollaborating) {
            p.leftAtMs = nowMs
            convTouched = true
            conv.latestSeq += 1
            conv.updatedAtMs = nowMs
            this.appendEvent(
              {
                tenantId,
                conversationId: conv.conversationId,
                conversationSeq: conv.latestSeq,
                type: 'participant.removed',
                actorId: ctx.actorId,
                deviceId: ctx.deviceId,
                occurredAtMs: nowMs,
                visibility: { mode: 'all' },
                payload: { participantId: p.participantId }
              },
              conv
            )
            closedStreamCount += this.terminateStreams(
              (s) =>
                s.tenantId === tenantId &&
                s.conversationId === conv.conversationId &&
                s._accountId === p.accountId,
              'MEMBERSHIP_REVOKED'
            )
          }
        }
      }

      if (convTouched) {
        revokedGroupConversationIds.push(conv.conversationId)
      }
    }

    const delegations = (this.logState.delegations ??= [])
    for (const del of delegations) {
      if (del.tenantId !== tenantId || del.status === 'revoked') continue
      if (del.callerAccountId === del.targetRoute.accountId) continue
      const touches =
        del.callerAccountId === targetAccountId || del.targetRoute.accountId === targetAccountId
      if (!touches) continue
      const stillAllowed =
        !delegateDisallowed &&
        this.canAccountsCollaborate(tenantId, del.callerAccountId, del.targetRoute.accountId)
      if (!stillAllowed) {
        del.status = 'revoked'
        del.revokedAtMs = nowMs
        del.updatedAtMs = nowMs
        del.revokedReason = 'collaboration_mode_revoked'
        revokedDelegationIds.push(del.delegationId)
        this.appendEvent({
          tenantId,
          conversationId: del.delegationConversationId,
          conversationSeq: 0,
          type: 'delegation.revoked',
          actorId: ctx.actorId,
          deviceId: ctx.deviceId,
          occurredAtMs: nowMs,
          visibility: { mode: 'all' },
          payload: {
            delegationId: del.delegationId,
            targetRoute: del.targetRoute,
            reason: 'collaboration_mode_revoked'
          }
        })
        this.recordAudit({
          action: 'delegation.revoked',
          outcome: 'allow',
          tenantId,
          actorId: ctx.actorId,
          deviceId: ctx.deviceId,
          resourceKind: 'delegation',
          resourceId: del.delegationId,
          reasonCode: 'ACCOUNT_ISOLATED'
        })
      }
    }

    const event = this.appendEvent({
      tenantId,
      conversationId: '__hub__',
      conversationSeq: 0,
      type: 'account.collaboration_updated',
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      occurredAtMs: nowMs,
      visibility: { mode: 'restricted', allowedParticipantIds: [ctx.actorId] },
      payload: {
        accountId: targetAccountId,
        collaborationMode: mode,
        workspaceId: workspaceId ?? null
      }
    })

    const impact: AccountCollaborationImpact = {
      ...(previous ? { previousMode: previous.collaborationMode } : {}),
      ...(previous?.workspaceId ? { previousWorkspaceId: previous.workspaceId } : {}),
      ...(previous?.revision ? { previousRevision: previous.revision } : {}),
      nextMode: mode,
      ...(workspaceId ? { nextWorkspaceId: workspaceId } : {}),
      nextRevision: revision,
      revokedGroupConversationIds,
      revokedDelegationIds,
      revokedGrantIds,
      closedStreamCount,
      dmHistoryMigrated: false,
      credentialsIsolated: true
    }

    this.recordAudit({
      action: 'account.policy_updated',
      outcome: 'allow',
      tenantId,
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      resourceKind: 'account',
      resourceId: targetAccountId,
      reasonCode: 'OK'
    })

    const response = { policy: clone(nextPolicy), impact }
    this.recordIdempotent(ledgerKey, payloadHash, event.eventId, response, nowMs)
    this.persistAll()
    return { ...response, deduplicated: false }
  }

  updateConversation(
    ctx: RequestContext,
    conversationId: string,
    input: { readonly title?: string; readonly pinned?: boolean; readonly idempotencyKey?: string }
  ): HubConversation {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId, ctx.accountId)
    const nowMs = this.now()
    const idem = input.idempotencyKey?.trim()
    const ledgerKey = idem
      ? `${tenantId}:${ctx.actorId}:updateConversation:${conversationId}:${idem}`
      : undefined
    const payloadHash = ledgerKey
      ? sha256Hex(JSON.stringify({ title: input.title ?? null, pinned: input.pinned ?? null }))
      : ''

    if (ledgerKey) {
      const existing = this.lookupIdempotent<HubConversation>(ledgerKey, payloadHash, nowMs)
      if (existing) {
        return clone(existing.data)
      }
    }

    let changed = false
    if (typeof input.title === 'string') {
      const cleanTitle = input.title.trim()
      if (!cleanTitle || cleanTitle.length > 120) {
        throw new HubError('INVALID_INPUT', 'Conversation title must be 1-120 characters', 400)
      }
      this.enforceSecretGuard(ctx, cleanTitle)
      conv.title = cleanTitle
      conv.titleCustomized = true
      changed = true
    }
    if (typeof input.pinned === 'boolean') {
      conv.pinned = input.pinned
      changed = true
    }

    if (changed) {
      conv.updatedAtMs = nowMs
      conv.latestSeq += 1
      const event = this.appendEvent(
        {
          tenantId,
          conversationId: conv.conversationId,
          conversationSeq: conv.latestSeq,
          type: 'conversation.updated',
          actorId: ctx.actorId,
          deviceId: ctx.deviceId,
          occurredAtMs: nowMs,
          idempotencyKey: idem,
          visibility: { mode: 'all' },
          payload: {
            conversationId: conv.conversationId,
            title: conv.title,
            titleCustomized: Boolean(conv.titleCustomized),
            pinned: Boolean(conv.pinned)
          }
        },
        conv
      )
      const allowedActorIds = new Set(
        conv.participants
          .filter((p) => p.kind === 'human' && p.leftAtMs === undefined)
          .map((p) => p.participantId)
      )
      this.emitWorkspaceEvent({
        tenantId,
        accountId: conv.accountId,
        allowedActorIds,
        conversationId: conv.conversationId,
        event: {
          eventId: event.eventId,
          conversationId: conv.conversationId,
          visibleSeq: event.conversationSeq,
          type: 'conversation.updated',
          actorId: ctx.actorId,
          occurredAtMs: nowMs,
          payload: clone(event.payload)
        }
      })
      this.persistAll()
      if (ledgerKey) {
        this.recordIdempotent(ledgerKey, payloadHash, event.eventId, clone(conv), nowMs)
      }
    }
    return clone(conv)
  }

  registerBot(ctx: RequestContext, input: RegisterHubBotInput): HubBotDirectoryItem {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const accountId = ctx.accountId?.trim() || ctx.actorId
    const displayName = input.displayName.trim()
    if (!displayName || displayName.length > 120) {
      throw new HubError('INVALID_INPUT', 'Bot displayName must be 1-120 characters', 400)
    }
    this.enforceSecretGuard(ctx, displayName)
    if (!ALLOWED_BOT_PLATFORMS.has(input.providerId)) {
      throw new HubError('INVALID_INPUT', `Unsupported providerId: ${String(input.providerId)}`, 400)
    }
    const botId = input.botId.trim()
    if (!botId || botId.includes('::') || botId.length > 128) {
      throw new HubError('INVALID_INPUT', 'Invalid botId', 400)
    }

    const locality: BotExecutionLocality = input.locality ?? 'cloud_bot'
    if (locality !== 'cloud_bot' && locality !== 'desktop_local_node') {
      throw new HubError('INVALID_INPUT', `Unsupported bot locality: ${String(locality)}`, 400)
    }
    if (locality === 'desktop_local_node' && (!input.executionNodeId || !input.executionNodeId.trim())) {
      throw new HubError('INVALID_INPUT', 'executionNodeId is required for desktop_local_node bots', 400)
    }

    const policy = this.findAccountPolicy(tenantId, accountId)
    const accountAlias = policy?.accountAlias ?? accountId
    const collaborationMode: AccountCollaborationMode = policy?.collaborationMode ?? 'isolated_account'
    const workspaceId = policy?.workspaceId

    const route: BotRouteTuple = {
      hubId: this.hubId,
      providerId: input.providerId,
      accountId,
      botId
    }
    const routeKey = buildBotRouteKey(route)
    const record: HubBotDirectoryItem = {
      route,
      routeKey,
      tenantId,
      displayName,
      accountAlias,
      providerId: input.providerId,
      collaborationMode,
      ...(workspaceId ? { workspaceId } : {}),
      locality,
      ...(input.executionNodeId?.trim() ? { executionNodeId: input.executionNodeId.trim() } : {}),
      onlineStatus: input.onlineStatus ?? 'online',
      capabilities: input.capabilities ? [...new Set(input.capabilities)] : ['reasoning'],
      acceptsDelegation: input.acceptsDelegation ?? true,
      enabled: input.enabled ?? true,
      disambiguationLabel: `${displayName} · ${accountAlias} (${input.providerId})`
    }

    const bots = (this.logState.bots ??= [])
    const idx = bots.findIndex((b) => b.tenantId === tenantId && b.routeKey === routeKey)
    const prevDisplayName = idx >= 0 ? bots[idx]?.displayName : undefined
    if (idx >= 0) bots[idx] = record
    else bots.push(record)

    const nowMs = this.now()
    const renamed = prevDisplayName !== undefined && prevDisplayName !== displayName
    const affectedConversations: HubConversation[] = []

    if (renamed) {
      for (const conv of this.logState.conversations) {
        if (conv.tenantId !== tenantId) continue
        let convChanged = false
        for (const p of conv.participants) {
          if (p.kind === 'bot' && p.route && buildBotRouteKey(p.route) === routeKey) {
            if (p.displayName !== displayName) {
              p.displayName = displayName
              convChanged = true
            }
          }
        }
        if (conv.kind === 'dm' && conv.accountId === accountId && !conv.titleCustomized) {
          const dmBot = conv.participants.find((p) => p.kind === 'bot' && p.route)
          const dmRouteKey = dmBot?.route
            ? buildBotRouteKey(dmBot.route)
            : conv.primaryBotRoute
              ? buildBotRouteKey(conv.primaryBotRoute)
              : null
          if (dmRouteKey === routeKey && conv.title !== displayName) {
            conv.title = displayName
            conv.primaryBotRoute = clone(route)
            convChanged = true
          }
        }
        if (convChanged) {
          conv.updatedAtMs = nowMs
          affectedConversations.push(conv)
        }
      }
    }

    this.persistEventLog()

    if (renamed) {
      this.emitWorkspaceEvent({
        tenantId,
        accountId,
        conversationId: '__workspace__',
        event: {
          eventId: `evt_bot_${nowMs}_${Math.random().toString(36).slice(2, 8)}`,
          conversationId: '__workspace__',
          visibleSeq: 0,
          type: 'bot.updated',
          actorId: ctx.actorId,
          occurredAtMs: nowMs,
          payload: {
            route: clone(route),
            routeKey,
            displayName,
            previousDisplayName: prevDisplayName,
            accountAlias
          }
        }
      })

      for (const conv of affectedConversations) {
        conv.latestSeq += 1
        const event = this.appendEvent(
          {
            tenantId,
            conversationId: conv.conversationId,
            conversationSeq: conv.latestSeq,
            type: 'conversation.updated',
            actorId: ctx.actorId,
            deviceId: ctx.deviceId,
            occurredAtMs: nowMs,
            visibility: { mode: 'all' },
            payload: {
              conversationId: conv.conversationId,
              title: conv.title,
              titleCustomized: Boolean(conv.titleCustomized),
              updatedBotRoute: clone(route),
              updatedBotDisplayName: displayName
            }
          },
          conv
        )
        const allowedActorIds = new Set(
          conv.participants
            .filter((p) => p.kind === 'human' && p.leftAtMs === undefined)
            .map((p) => p.participantId)
        )
        this.emitWorkspaceEvent({
          tenantId,
          accountId: conv.accountId,
          allowedActorIds,
          conversationId: conv.conversationId,
          event: {
            eventId: event.eventId,
            conversationId: conv.conversationId,
            visibleSeq: event.conversationSeq,
            type: 'conversation.updated',
            actorId: ctx.actorId,
            occurredAtMs: nowMs,
            payload: clone(event.payload)
          }
        })
      }
      if (affectedConversations.length > 0) {
        this.persistEventLog()
      }
    }

    return clone({ ...record, onlineStatus: this.resolveBotOnlineStatus(tenantId, record) })
  }

  listVisibleBots(
    ctx: RequestContext,
    filter?: { providerId?: HubPlatformId; displayName?: string }
  ): HubBotDirectoryItem[] {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const callerAccountId = ctx.accountId?.trim() || ctx.actorId
    const callerPolicy = this.findAccountPolicy(tenantId, callerAccountId)
    const callerDeniesDir = callerPolicy?.denied.includes('DIRECTORY') ?? false

    const bots = (this.logState.bots ??= [])
    const out: HubBotDirectoryItem[] = []
    for (const bot of bots) {
      if (bot.tenantId !== tenantId || !bot.enabled) continue
      const isSelf = bot.route.accountId === callerAccountId
      if (!isSelf) {
        if (callerDeniesDir) continue
        if (!this.canAccountsCollaborate(tenantId, callerAccountId, bot.route.accountId)) continue
        const targetPolicy = this.findAccountPolicy(tenantId, bot.route.accountId)
        if (targetPolicy?.denied.includes('DIRECTORY')) continue
      }
      if (filter?.providerId && bot.providerId !== filter.providerId) continue
      if (filter?.displayName && bot.displayName !== filter.displayName) continue
      out.push(clone({ ...bot, onlineStatus: this.resolveBotOnlineStatus(tenantId, bot) }))
    }
    return out
  }

  reportExecutionNodeStatus(ctx: RequestContext, input: ReportExecutionNodeInput): HubExecutionNodeStatus {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const accountId = ctx.accountId?.trim() || ctx.actorId
    const nodeId = input.nodeId.trim()
    if (!isValidEntityId(nodeId)) {
      throw new HubError('INVALID_INPUT', 'Invalid execution nodeId', 400)
    }
    if (!ALLOWED_NODE_PLATFORMS.has(input.platform)) {
      throw new HubError('INVALID_INPUT', `Unsupported node platform: ${String(input.platform)}`, 400)
    }
    if (!['online', 'offline', 'degraded'].includes(input.status)) {
      throw new HubError('INVALID_INPUT', `Unsupported node status: ${String(input.status)}`, 400)
    }
    const displayName = input.displayName.trim() || nodeId
    this.enforceSecretGuard(ctx, displayName)
    if (input.offlineReason) this.enforceSecretGuard(ctx, input.offlineReason)

    const nowMs = this.now()
    const record: HubExecutionNodeStatus = {
      hubId: this.hubId,
      tenantId,
      nodeId,
      accountId,
      ownerId: ctx.actorId,
      displayName,
      platform: input.platform,
      status: input.status,
      exposedBotKeys: input.exposedBotKeys ? [...new Set(input.exposedBotKeys)] : [],
      lastHeartbeatAtMs: nowMs,
      ...(input.offlineReason ? { offlineReason: input.offlineReason } : {})
    }

    const nodes = (this.logState.executionNodes ??= [])
    const idx = nodes.findIndex((n) => n.tenantId === tenantId && n.nodeId === nodeId)
    if (idx >= 0) {
      if (nodes[idx]!.accountId !== accountId && nodes[idx]!.ownerId !== ctx.actorId) {
        throw new HubError('FORBIDDEN', 'Cannot update execution node owned by another account', 403)
      }
      nodes[idx] = record
    } else {
      nodes.push(record)
    }

    this.appendEvent({
      tenantId,
      conversationId: '__hub__',
      conversationSeq: 0,
      type: 'node.status_updated',
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      occurredAtMs: nowMs,
      visibility: { mode: 'restricted', allowedParticipantIds: [ctx.actorId] },
      payload: {
        nodeId: record.nodeId,
        accountId: record.accountId,
        status: record.status,
        ...(record.offlineReason ? { offlineReason: record.offlineReason } : {})
      }
    })
    this.recordAudit({
      action: 'node.status_updated',
      outcome: 'allow',
      tenantId,
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      resourceKind: 'node',
      resourceId: nodeId,
      reasonCode: record.status === 'offline' ? 'EXECUTION_NODE_OFFLINE' : 'OK'
    })
    this.persistAll()
    return clone(record)
  }

  listExecutionNodes(ctx: RequestContext): HubExecutionNodeStatus[] {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const callerAccountId = ctx.accountId?.trim() || ctx.actorId
    const nodes = (this.logState.executionNodes ??= [])
    return nodes
      .filter(
        (n) =>
          n.tenantId === tenantId &&
          this.canAccountsCollaborate(tenantId, callerAccountId, n.accountId)
      )
      .map(clone)
  }

  private buildRoutingReceipt(
    ctx: RequestContext,
    tenantId: string,
    bot: HubBotDirectoryItem
  ): HubBotRouteReceipt {
    if (bot.locality === 'cloud_bot') {
      return {
        route: clone(bot.route),
        routeKey: bot.routeKey,
        displayName: bot.displayName,
        accountAlias: bot.accountAlias,
        providerId: bot.providerId,
        locality: 'cloud_bot',
        deliveryStatus: 'routed_cloud',
        queueable: false
      }
    }
    const node = this.resolveExecutionNode(tenantId, bot.executionNodeId)
    if (node && node.status === 'online') {
      return {
        route: clone(bot.route),
        routeKey: bot.routeKey,
        displayName: bot.displayName,
        accountAlias: bot.accountAlias,
        providerId: bot.providerId,
        locality: 'desktop_local_node',
        executionNodeId: bot.executionNodeId,
        deliveryStatus: 'routed_local_node',
        queueable: false
      }
    }
    this.recordAudit({
      action: 'dispatch.node_offline',
      outcome: 'deny',
      tenantId,
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      resourceKind: 'node',
      resourceId: bot.executionNodeId ?? bot.routeKey,
      reasonCode: 'EXECUTION_NODE_OFFLINE'
    })
    return {
      route: clone(bot.route),
      routeKey: bot.routeKey,
      displayName: bot.displayName,
      accountAlias: bot.accountAlias,
      providerId: bot.providerId,
      locality: 'desktop_local_node',
      ...(bot.executionNodeId ? { executionNodeId: bot.executionNodeId } : {}),
      deliveryStatus: 'node_offline_queueable',
      queueable: true,
      errorCode: 'EXECUTION_NODE_OFFLINE',
      errorMessage:
        node?.offlineReason ??
        `Desktop execution node "${bot.executionNodeId ?? 'unknown'}" is offline; message can be queued`
    }
  }

  private resolveAndRouteConversationMentions(
    ctx: RequestContext,
    conv: HubConversation,
    rawMentions: readonly BotRouteTuple[]
  ): { mentions: BotRouteTuple[]; receipts: HubBotRouteReceipt[] } {
    const tenantId = conv.tenantId
    const callerAccountId = ctx.accountId?.trim() || ctx.actorId
    const mentions: BotRouteTuple[] = []
    const receipts: HubBotRouteReceipt[] = []

    for (const raw of rawMentions) {
      const tuple = normalizeRouteTuple(raw, this.hubId)
      const routeKey = buildBotRouteKey(tuple)
      const bot = this.findBotRecord(tenantId, routeKey)
      if (!bot || !bot.enabled) {
        throw new HubError('NOT_FOUND', `Mentioned bot route not found: ${routeKey}`, 404)
      }
      if (!this.canAccountsCollaborate(tenantId, callerAccountId, bot.route.accountId)) {
        this.recordAudit({
          action: 'acl.denied',
          outcome: 'deny',
          tenantId,
          actorId: ctx.actorId,
          deviceId: ctx.deviceId,
          conversationId: conv.conversationId,
          resourceKind: 'room',
          resourceId: routeKey,
          reasonCode: 'ACCOUNT_ISOLATED'
        })
        throw new HubError('FORBIDDEN', `Cannot mention bot in isolated account: ${routeKey}`, 403)
      }
      const inRoom = conv.participants.some(
        (p) =>
          p.leftAtMs === undefined &&
          (p.participantId === routeKey ||
            (p.route && buildBotRouteKey(p.route) === routeKey))
      )
      if (!inRoom) {
        throw new HubError(
          'FORBIDDEN',
          `Mentioned bot is not an active participant in conversation "${conv.conversationId}": ${routeKey}`,
          403
        )
      }
      mentions.push(tuple)
      receipts.push(this.buildRoutingReceipt(ctx, tenantId, bot))
    }

    return { mentions, receipts }
  }

  dispatchToBots(
    ctx: RequestContext,
    input: {
      conversationId: string
      targetRoutes: readonly BotRouteTuple[]
      text?: string
      failOnAllOffline?: boolean
    }
  ): { receipts: HubBotRouteReceipt[]; anyNodeOffline: boolean } {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, input.conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId, ctx.accountId)
    if (!Array.isArray(input.targetRoutes) || input.targetRoutes.length === 0) {
      throw new HubError(
        'AMBIGUOUS_NAME_ROUTING_FORBIDDEN',
        'targetRoutes must contain at least one explicit 4-tuple (hubId, providerId, accountId, botId)',
        400
      )
    }
    if (input.text) this.enforceSecretGuard(ctx, input.text, undefined, input.conversationId)

    const { receipts } = this.resolveAndRouteConversationMentions(ctx, conv, input.targetRoutes)
    const anyNodeOffline = receipts.some((r) => r.deliveryStatus === 'node_offline_queueable')
    const allOffline = receipts.every((r) => r.deliveryStatus === 'node_offline_queueable')
    if (allOffline && (input.failOnAllOffline ?? true)) {
      throw new HubError(
        'EXECUTION_NODE_OFFLINE',
        receipts[0]?.errorMessage ?? 'Target desktop execution node is offline',
        503,
        {
          queueable: true,
          locality: 'desktop_local_node',
          receipts
        }
      )
    }
    return { receipts, anyNodeOffline }
  }

  createDelegation(
    ctx: RequestContext,
    input: CreateDelegationInput
  ): { delegation: HubDelegationRecord; routingReceipt: HubBotRouteReceipt; deduplicated: boolean } {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const callerAccountId = ctx.accountId?.trim() || ctx.actorId
    const sourceConv = this.getConversationMutable(tenantId, input.sourceConversationId)
    this.requireActiveParticipant(sourceConv, ctx.actorId, ctx.deviceId, ctx.accountId)

    const targetRoute = normalizeRouteTuple(input.targetRoute, this.hubId)
    const callerRoute = input.callerRoute ? normalizeRouteTuple(input.callerRoute, this.hubId) : undefined
    if (callerRoute && callerRoute.accountId !== callerAccountId) {
      throw new HubError('FORBIDDEN', 'callerRoute.accountId does not match authenticated account', 403)
    }

    const instruction = input.instruction.trim()
    if (!instruction || instruction.length > MAX_TEXT_CHARS) {
      throw new HubError('INVALID_INPUT', 'Delegation instruction must be 1-65536 characters', 400)
    }
    this.enforceSecretGuard(ctx, instruction, undefined, input.sourceConversationId)

    const targetRouteKey = buildBotRouteKey(targetRoute)
    const targetBot = this.findBotRecord(tenantId, targetRouteKey)
    if (!targetBot || !targetBot.enabled || !targetBot.acceptsDelegation) {
      this.recordAudit({
        action: 'delegation.denied',
        outcome: 'deny',
        tenantId,
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        resourceKind: 'delegation',
        resourceId: targetRouteKey,
        reasonCode: 'FORBIDDEN'
      })
      throw new HubError('FORBIDDEN', `Target bot not available for delegation: ${targetRouteKey}`, 403)
    }

    if (callerAccountId !== targetRoute.accountId) {
      const callerPolicy = this.findAccountPolicy(tenantId, callerAccountId)
      const targetPolicy = this.findAccountPolicy(tenantId, targetRoute.accountId)
      const allowed =
        this.canAccountsCollaborate(tenantId, callerAccountId, targetRoute.accountId) &&
        !callerPolicy?.denied.includes('DIRECTORY') &&
        !callerPolicy?.denied.includes('DELEGATE') &&
        !targetPolicy?.denied.includes('DIRECTORY') &&
        !targetPolicy?.denied.includes('DELEGATE')
      if (!allowed) {
        this.recordAudit({
          action: 'delegation.denied',
          outcome: 'deny',
          tenantId,
          actorId: ctx.actorId,
          deviceId: ctx.deviceId,
          resourceKind: 'delegation',
          resourceId: targetRouteKey,
          reasonCode: 'ACCOUNT_ISOLATED'
        })
        throw new HubError(
          'FORBIDDEN',
          `Cross-account delegation denied (account isolated or DELEGATE restricted): ${targetRouteKey}`,
          403
        )
      }
    }

    const nowMs = this.now()
    const ledgerKey = input.idempotencyKey
      ? this.makeIdempotencyLedgerKey('createDelegation', ctx, targetRouteKey, input.idempotencyKey)
      : undefined
    const payloadHash = sha256Hex(
      JSON.stringify({
        tenantId,
        sourceConversationId: input.sourceConversationId,
        targetRouteKey,
        callerRoute: callerRoute ? buildBotRouteKey(callerRoute) : null,
        instruction
      })
    )
    const existing = this.lookupIdempotent<{
      delegation: HubDelegationRecord
      routingReceipt: HubBotRouteReceipt
    }>(ledgerKey, payloadHash, nowMs)
    if (existing) return { ...existing.data, deduplicated: true }

    const receipt = this.buildRoutingReceipt(ctx, tenantId, targetBot)
    if (receipt.deliveryStatus === 'node_offline_queueable') {
      throw new HubError('EXECUTION_NODE_OFFLINE', receipt.errorMessage ?? 'Target node offline', 503, {
        queueable: true,
        locality: 'desktop_local_node',
        nodeId: targetBot.executionNodeId,
        targetRoute
      })
    }

    // Isolated traceable delegation sub-conversation (never pollutes private DMs!)
    const delegationConv = this.createConversation(ctx, {
      kind: 'delegation',
      title: `Delegation → ${targetBot.disambiguationLabel}`,
      participants: [
        { participantId: ctx.actorId, kind: 'human', role: 'owner', displayName: ctx.actorId, accountId: callerAccountId },
        {
          participantId: targetRouteKey,
          kind: 'bot',
          role: 'bot',
          displayName: targetBot.displayName,
          platformId: targetBot.providerId,
          accountId: targetBot.route.accountId,
          accountAlias: targetBot.accountAlias,
          route: targetRoute
        }
      ],
      parentConversationId: input.sourceConversationId
    }).data

    this.postMessage(ctx, {
      conversationId: delegationConv.conversationId,
      text: instruction
    })

    const delegationId = `del_${generateUuidV7(nowMs)}`
    const record: HubDelegationRecord = {
      delegationId,
      tenantId,
      hubId: this.hubId,
      sourceConversationId: input.sourceConversationId,
      delegationConversationId: delegationConv.conversationId,
      callerAccountId,
      callerActorId: ctx.actorId,
      ...(callerRoute ? { callerRoute } : {}),
      targetRoute,
      targetRouteKey,
      targetDisplayName: targetBot.displayName,
      targetAccountAlias: targetBot.accountAlias,
      targetProviderId: targetBot.providerId,
      locality: targetBot.locality,
      ...(targetBot.executionNodeId ? { executionNodeId: targetBot.executionNodeId } : {}),
      instruction,
      status: 'completed',
      replyText: `[${targetBot.disambiguationLabel}] Routed delegation accepted via ${receipt.deliveryStatus}`,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      provenance: {
        hubId: targetRoute.hubId,
        providerId: targetRoute.providerId,
        accountId: targetRoute.accountId,
        botId: targetRoute.botId,
        accountAlias: targetBot.accountAlias,
        displayName: targetBot.displayName,
        impersonationForbidden: true
      }
    }

    const delegations = (this.logState.delegations ??= [])
    delegations.push(record)
    const event = this.appendEvent({
      tenantId,
      conversationId: delegationConv.conversationId,
      conversationSeq: 0,
      type: 'delegation.created',
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      occurredAtMs: nowMs,
      visibility: { mode: 'all' },
      payload: {
        delegationId: record.delegationId,
        delegationConversationId: record.delegationConversationId,
        targetRoute: record.targetRoute,
        targetDisplayName: record.targetDisplayName,
        targetAccountAlias: record.targetAccountAlias,
        targetProviderId: record.targetProviderId,
        locality: record.locality,
        status: record.status
      }
    })
    this.recordAudit({
      action: 'delegation.created',
      outcome: 'allow',
      tenantId,
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      resourceKind: 'delegation',
      resourceId: delegationId,
      reasonCode: 'OK'
    })
    const result = { delegation: clone(record), routingReceipt: receipt }
    this.recordIdempotent(ledgerKey, payloadHash, event.eventId, result, nowMs)
    this.persistAll()
    return { ...result, deduplicated: false }
  }

  listDelegations(ctx: RequestContext): HubDelegationRecord[] {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const callerAccountId = ctx.accountId?.trim() || ctx.actorId
    const delegations = (this.logState.delegations ??= [])
    return delegations
      .filter(
        (d) =>
          d.tenantId === tenantId &&
          (d.callerAccountId === callerAccountId ||
            (d.targetRoute.accountId === callerAccountId &&
              d.status !== 'revoked' &&
              this.canAccountsCollaborate(tenantId, callerAccountId, d.callerAccountId)))
      )
      .map(clone)
  }

  updateDelegationResult(
    ctx: RequestContext,
    delegationId: string,
    update: { replyText?: string; status?: HubDelegationRecord['status'] }
  ): HubDelegationRecord | null {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const callerAccountId = ctx.accountId?.trim() || ctx.actorId
    const delegations = (this.logState.delegations ??= [])
    const target = delegations.find(
      (d) =>
        d.tenantId === tenantId &&
        d.delegationId === delegationId &&
        d.callerAccountId === callerAccountId
    )
    if (!target) return null
    if (typeof update.replyText === 'string' && update.replyText.trim()) {
      target.replyText = update.replyText
    }
    if (update.status) {
      target.status = update.status
    }
    target.updatedAtMs = this.now()
    this.persistAll()
    return clone(target)
  }

  // ---------------------------------------------------------------------------
  // AC-8A Android-Aligned Workspace Contacts & Actions (`workspace/contacts`, `workspace/actions`)
  // ---------------------------------------------------------------------------

  listWorkspaceContactGrants(ctx: RequestContext): WorkspaceContactGrant[] {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const callerAccountId = ctx.accountId?.trim() || ctx.actorId
    const callerPolicy = this.findAccountPolicy(tenantId, callerAccountId)
    if (
      !callerPolicy ||
      callerPolicy.collaborationMode !== 'shared_workspace' ||
      !callerPolicy.workspaceId ||
      !callerPolicy.revision ||
      callerPolicy.denied.includes('DIRECTORY')
    ) {
      return []
    }

    const nowMs = this.now()
    const bots = (this.logState.bots ??= []).filter((b) => b.tenantId === tenantId && b.enabled)
    const sourceBots = bots.filter((b) => b.route.accountId === callerAccountId)
    if (sourceBots.length === 0) return []

    const grantsStore = (this.logState.workspaceGrants ??= [])
    const out: WorkspaceContactGrant[] = []
    let mutated = false

    for (const targetBot of bots) {
      if (targetBot.route.accountId === callerAccountId) continue
      const targetPolicy = this.findAccountPolicy(tenantId, targetBot.route.accountId)
      if (
        !targetPolicy ||
        targetPolicy.collaborationMode !== 'shared_workspace' ||
        targetPolicy.workspaceId !== callerPolicy.workspaceId ||
        !targetPolicy.revision ||
        targetPolicy.denied.includes('DIRECTORY')
      ) {
        continue
      }

      const actions: WorkspaceContactAction[] = ['DIRECTORY', 'MESSAGE', 'GROUP', 'DELEGATE'].filter(
        (a): a is WorkspaceContactAction => {
          const action = a as WorkspaceContactAction
          if (callerPolicy.denied.includes(action) || targetPolicy.denied.includes(action)) return false
          if (action === 'DELEGATE' && !targetBot.acceptsDelegation) return false
          return true
        }
      )
      if (!actions.includes('DIRECTORY')) continue

      for (const sourceBot of sourceBots) {
        const existing = grantsStore.find(
          (g) =>
            g.tenantId === tenantId &&
            g.revokedAtMs === undefined &&
            g.expiresAtMs > nowMs &&
            g.workspace === callerPolicy.workspaceId &&
            buildBotRouteKey(g.source) === sourceBot.routeKey &&
            buildBotRouteKey(g.target) === targetBot.routeKey &&
            g.sourceRevision === callerPolicy.revision &&
            g.targetRevision === targetPolicy.revision &&
            g.actions.length === actions.length &&
            actions.every((a) => g.actions.includes(a))
        )
        if (existing) {
          out.push({
            source: clone(existing.source),
            target: clone(existing.target),
            workspace: existing.workspace,
            actions: [...existing.actions],
            grantId: existing.grantId,
            expiresAtMs: existing.expiresAtMs,
            botDisplayName: existing.botDisplayName,
            sourceName: existing.sourceName,
            sourceRevision: existing.sourceRevision,
            targetRevision: existing.targetRevision
          })
          continue
        }

        const created: WorkspaceContactGrant & { tenantId: string } = {
          tenantId,
          source: clone(sourceBot.route),
          target: clone(targetBot.route),
          workspace: callerPolicy.workspaceId,
          actions,
          grantId: `wgrt_${generateUuidV7(nowMs)}`,
          expiresAtMs: nowMs + DEFAULT_WORKSPACE_GRANT_TTL_MS,
          botDisplayName: targetBot.displayName,
          sourceName: sourceBot.displayName,
          sourceRevision: callerPolicy.revision,
          targetRevision: targetPolicy.revision
        }
        grantsStore.push(created)
        mutated = true
        out.push({
          source: clone(created.source),
          target: clone(created.target),
          workspace: created.workspace,
          actions: [...created.actions],
          grantId: created.grantId,
          expiresAtMs: created.expiresAtMs,
          botDisplayName: created.botDisplayName,
          sourceName: created.sourceName,
          sourceRevision: created.sourceRevision,
          targetRevision: created.targetRevision
        })
      }
    }

    if (mutated) this.persistEventLog()
    return out
  }

  executeWorkspaceAction(
    ctx: RequestContext,
    input: ExecuteWorkspaceActionInput
  ): WorkspaceActionResult {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const callerAccountId = ctx.accountId?.trim() || ctx.actorId
    const requestId = input.requestId.trim()
    if (!requestId || !isValidIdempotencyKey(requestId)) {
      throw new HubError('INVALID_INPUT', 'Valid requestId / Idempotency-Key is required', 400)
    }

    const source = normalizeRouteTuple(input.source, this.hubId)
    const target = normalizeRouteTuple(input.target, this.hubId)
    if (source.accountId !== callerAccountId) {
      throw new HubError('FORBIDDEN', 'source.accountId must match authenticated caller account', 403)
    }
    if (source.accountId === target.accountId) {
      throw new HubError('INVALID_INPUT', 'Workspace cross-account action requires distinct source and target accounts', 400)
    }
    if (input.action !== 'MESSAGE' && input.action !== 'GROUP' && input.action !== 'DELEGATE') {
      throw new HubError('INVALID_INPUT', `Unsupported workspace action: ${String(input.action)}`, 400)
    }

    const workspaceId = input.workspaceId.trim()
    const grantId = input.grantId.trim()
    if (!workspaceId || !grantId) {
      throw new HubError('INVALID_INPUT', 'workspaceId and grantId are required', 400)
    }

    const payloadInput = input.action === 'GROUP' ? (input.conversationId ?? '').trim() : (input.request ?? '').trim()
    if (!payloadInput || payloadInput.length > MAX_TEXT_CHARS) {
      throw new HubError(
        'INVALID_INPUT',
        input.action === 'GROUP' ? 'conversationId is required for GROUP action' : 'request text is required',
        400
      )
    }
    this.enforceSecretGuard(ctx, payloadInput)

    const nowMs = this.now()
    const ledgerKey = this.makeIdempotencyLedgerKey(
      'executeWorkspaceAction',
      ctx,
      `${workspaceId}:${grantId}`,
      requestId
    )
    const payloadHash = sha256Hex(
      JSON.stringify({
        tenantId,
        workspaceId,
        grantId,
        source: buildBotRouteKey(source),
        target: buildBotRouteKey(target),
        action: input.action,
        payloadInput
      })
    )
    const dedup = this.lookupIdempotent<WorkspaceActionResult>(ledgerKey, payloadHash, nowMs)
    if (dedup) {
      return { ...dedup.data, deduplicated: true }
    }

    // Independent server-side re-verification of grant, revisions, 4-tuples, actions, and expiry!
    const grantsStore = (this.logState.workspaceGrants ??= [])
    const grant = grantsStore.find((g) => g.tenantId === tenantId && g.grantId === grantId)
    const sourcePolicy = this.findAccountPolicy(tenantId, source.accountId)
    const targetPolicy = this.findAccountPolicy(tenantId, target.accountId)

    const grantValid =
      Boolean(grant) &&
      grant!.revokedAtMs === undefined &&
      grant!.expiresAtMs > nowMs &&
      grant!.workspace === workspaceId &&
      buildBotRouteKey(grant!.source) === buildBotRouteKey(source) &&
      buildBotRouteKey(grant!.target) === buildBotRouteKey(target) &&
      Boolean(sourcePolicy) &&
      Boolean(targetPolicy) &&
      sourcePolicy!.collaborationMode === 'shared_workspace' &&
      targetPolicy!.collaborationMode === 'shared_workspace' &&
      sourcePolicy!.workspaceId === workspaceId &&
      targetPolicy!.workspaceId === workspaceId &&
      sourcePolicy!.revision === grant!.sourceRevision &&
      targetPolicy!.revision === grant!.targetRevision &&
      grant!.actions.includes('DIRECTORY') &&
      grant!.actions.includes(input.action) &&
      !sourcePolicy!.denied.includes('DIRECTORY') &&
      !targetPolicy!.denied.includes('DIRECTORY') &&
      !sourcePolicy!.denied.includes(input.action) &&
      !targetPolicy!.denied.includes(input.action)

    if (!grantValid) {
      this.recordAudit({
        action: 'delegation.denied',
        outcome: 'deny',
        tenantId,
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        resourceKind: 'delegation',
        resourceId: grantId,
        reasonCode: 'ACCOUNT_ISOLATED'
      })
      throw new HubError(
        'FORBIDDEN',
        'Workspace contact grant is invalid, expired, superseded by newer revision, or action denied',
        403
      )
    }

    const targetRouteKey = buildBotRouteKey(target)
    const targetBot = this.findBotRecord(tenantId, targetRouteKey)
    if (!targetBot || !targetBot.enabled) {
      throw new HubError('NOT_FOUND', `Target bot not registered or disabled: ${targetRouteKey}`, 404)
    }

    const receipt = this.buildRoutingReceipt(ctx, tenantId, targetBot)
    if (receipt.deliveryStatus === 'node_offline_queueable') {
      throw new HubError('EXECUTION_NODE_OFFLINE', receipt.errorMessage ?? 'Target execution node offline', 503, {
        queueable: true,
        locality: 'desktop_local_node',
        nodeId: targetBot.executionNodeId,
        target
      })
    }

    let status: 'accepted' | 'completed' = 'accepted'
    let delegationId: string | undefined
    let delegationConversationId: string | undefined
    let conversationId: string | undefined

    if (input.action === 'GROUP') {
      conversationId = payloadInput
      const existingConv = this.logState.conversations.find(
        (c) => c.tenantId === tenantId && c.conversationId === conversationId
      )
      if (existingConv) {
        this.requireActiveParticipant(existingConv, ctx.actorId, ctx.deviceId, ctx.accountId)
        const alreadyIn = existingConv.participants.some(
          (p) =>
            p.leftAtMs === undefined &&
            (p.participantId === targetRouteKey ||
              (p.route && buildBotRouteKey(p.route) === targetRouteKey))
        )
        if (!alreadyIn) {
          this.addParticipant(ctx, conversationId, {
            participantId: targetRouteKey,
            kind: 'bot',
            role: 'bot',
            displayName: targetBot.displayName,
            platformId: targetBot.providerId,
            accountId: targetBot.route.accountId,
            accountAlias: targetBot.accountAlias,
            route: target
          })
        }
      }
      status = 'completed'
    } else if (input.action === 'DELEGATE') {
      // Isolated delegation sub-conversation; zero DM history or credentials attached!
      const delConv = this.createConversation(ctx, {
        kind: 'delegation',
        title: `Workspace Delegation → ${targetBot.disambiguationLabel}`,
        participants: [
          {
            participantId: ctx.actorId,
            kind: 'human',
            role: 'owner',
            displayName: ctx.actorId,
            accountId: callerAccountId
          },
          {
            participantId: targetRouteKey,
            kind: 'bot',
            role: 'bot',
            displayName: targetBot.displayName,
            platformId: targetBot.providerId,
            accountId: targetBot.route.accountId,
            accountAlias: targetBot.accountAlias,
            route: target
          }
        ]
      }).data
      this.postMessage(ctx, { conversationId: delConv.conversationId, text: payloadInput })
      delegationId = `del_${generateUuidV7(nowMs)}`
      delegationConversationId = delConv.conversationId
      const delRec: HubDelegationRecord = {
        delegationId,
        tenantId,
        hubId: this.hubId,
        sourceConversationId: delConv.conversationId,
        delegationConversationId: delConv.conversationId,
        callerAccountId,
        callerActorId: ctx.actorId,
        callerRoute: source,
        targetRoute: target,
        targetRouteKey,
        targetDisplayName: targetBot.displayName,
        targetAccountAlias: targetBot.accountAlias,
        targetProviderId: targetBot.providerId,
        locality: targetBot.locality,
        ...(targetBot.executionNodeId ? { executionNodeId: targetBot.executionNodeId } : {}),
        instruction: payloadInput,
        status: 'completed',
        replyText: `[${targetBot.disambiguationLabel}] Workspace delegation routed via ${receipt.deliveryStatus}`,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        provenance: {
          hubId: target.hubId,
          providerId: target.providerId,
          accountId: target.accountId,
          botId: target.botId,
          accountAlias: targetBot.accountAlias,
          displayName: targetBot.displayName,
          impersonationForbidden: true
        }
      }
      ;(this.logState.delegations ??= []).push(delRec)
      status = 'completed'
    } else {
      // MESSAGE: direct cross-account contact delivery without attaching any DM history/credentials.
      status = 'accepted'
    }

    const event = this.appendEvent({
      tenantId,
      conversationId: delegationConversationId ?? conversationId ?? '__hub__',
      conversationSeq: 0,
      type: 'delegation.created',
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      occurredAtMs: nowMs,
      idempotencyKey: requestId,
      visibility: { mode: 'restricted', allowedParticipantIds: [ctx.actorId] },
      payload: {
        delegationId: delegationId ?? requestId,
        delegationConversationId: delegationConversationId ?? conversationId ?? '__hub__',
        targetRoute: target,
        targetDisplayName: targetBot.displayName,
        targetAccountAlias: targetBot.accountAlias,
        targetProviderId: targetBot.providerId,
        locality: targetBot.locality,
        status
      }
    })

    const result: WorkspaceActionResult = {
      requestId,
      workspaceId,
      grantId,
      source,
      target,
      action: input.action,
      status,
      deduplicated: false,
      routingReceipt: receipt,
      ...(delegationId ? { delegationId } : {}),
      ...(delegationConversationId ? { delegationConversationId } : {}),
      ...(conversationId ? { conversationId } : {})
    }
    this.recordIdempotent(ledgerKey, payloadHash, event.eventId, result, nowMs)
    this.recordAudit({
      action: 'delegation.created',
      outcome: 'allow',
      tenantId,
      actorId: ctx.actorId,
      deviceId: ctx.deviceId,
      resourceKind: 'delegation',
      resourceId: grantId,
      reasonCode: 'OK'
    })
    this.persistAll()
    return result
  }

  // ---------------------------------------------------------------------------
  // Per-Bot Incremental Cursors, Persisted Hub RoomMemory & Offline Queue Replay
  // ---------------------------------------------------------------------------

  getBotConversationCursor(
    ctx: RequestContext,
    conversationId: string,
    botRouteKey: string
  ): BotConversationCursor | null {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId, ctx.accountId)
    const composite = `${tenantId}::${conversationId}::${botRouteKey}`
    const existing = this.logState.botCursors?.[composite]
    return existing ? clone(existing) : null
  }

  saveBotConversationCursor(
    ctx: RequestContext,
    conversationId: string,
    botRouteKey: string,
    cursor: BotConversationCursor
  ): BotConversationCursor {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId, ctx.accountId)
    const composite = `${tenantId}::${conversationId}::${botRouteKey}`
    const storeMap = (this.logState.botCursors ??= {})
    storeMap[composite] = clone(cursor)
    this.persistEventLog()
    return clone(cursor)
  }

  getPersistedRoomMemory(
    ctx: RequestContext,
    conversationId: string
  ): PersistedHubRoomMemory | null {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId, ctx.accountId)
    const composite = convCompositeKey(tenantId, conversationId)
    const existing = this.logState.roomMemories?.[composite]
    return existing ? clone(existing) : null
  }

  savePersistedRoomMemory(
    ctx: RequestContext,
    conversationId: string,
    memory: PersistedHubRoomMemory
  ): PersistedHubRoomMemory {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId, ctx.accountId)
    const composite = convCompositeKey(tenantId, conversationId)
    const map = (this.logState.roomMemories ??= {})
    map[composite] = clone(memory)
    this.persistEventLog()
    return clone(memory)
  }

  /**
   * Replays an offline client mutation queue (message creates, edits, retracts)
   * idempotently in order, returning per-item outcomes and a fresh opaque `resumeCursor`
   * so disconnected DM & group clients recover cleanly with zero duplicate messages.
   */
  replayOfflineQueue(
    ctx: RequestContext,
    conversationId: string,
    items: readonly OfflineQueueReplayItem[]
  ): OfflineQueueReplayResult {
    this.ensureDeviceActiveIfRegistered(ctx)
    const tenantId = normalizeTenant(ctx.tenantId)
    const conv = this.getConversationMutable(tenantId, conversationId)
    this.requireActiveParticipant(conv, ctx.actorId, ctx.deviceId, ctx.accountId)

    const outcomes: OfflineQueueReplayItemOutcome[] = []

    for (const item of items) {
      try {
        if (item.kind === 'create') {
          const posted = this.postMessage(ctx, {
            conversationId,
            ...(item.messageId ? { messageId: item.messageId } : {}),
            idempotencyKey: item.idempotencyKey,
            text: item.text,
            ...(item.threadId ? { threadId: item.threadId } : {}),
            ...(item.parentMessageId ? { parentMessageId: item.parentMessageId } : {}),
            ...(item.replyToMessageId ? { replyToMessageId: item.replyToMessageId } : {}),
            ...(item.visibility ? { visibility: item.visibility } : {})
          })
          outcomes.push({
            mutationId: item.mutationId,
            kind: 'create',
            status: posted.deduplicated ? 'deduplicated' : 'applied',
            messageId: posted.data.messageId,
            seq: posted.data.seq,
            version: posted.data.version
          })
        } else {
          const res = this.applyOfflineMutation(ctx, {
            mutationId: item.mutationId,
            idempotencyKey: item.idempotencyKey,
            conversationId,
            messageId: item.messageId,
            kind: item.kind,
            baseVersion: item.baseVersion,
            ...(item.kind === 'edit' ? { nextText: item.nextText } : {}),
            ...(item.kind === 'retract' && item.reason ? { reason: item.reason } : {})
          })
          if (res.status === 'applied') {
            outcomes.push({
              mutationId: item.mutationId,
              kind: item.kind,
              status: 'applied',
              messageId: item.messageId,
              version: res.nextVersion
            })
          } else if (res.status === 'deduplicated') {
            outcomes.push({
              mutationId: item.mutationId,
              kind: item.kind,
              status: 'deduplicated',
              messageId: item.messageId,
              version: res.currentVersion
            })
          } else if (res.status === 'rejected_tombstoned') {
            outcomes.push({
              mutationId: item.mutationId,
              kind: item.kind,
              status: 'rejected_tombstoned',
              messageId: item.messageId,
              errorCode: 'DELETED_CONFLICT',
              errorMessage: res.reason
            })
          } else {
            outcomes.push({
              mutationId: item.mutationId,
              kind: item.kind,
              status: 'conflict_version_mismatch',
              messageId: item.messageId,
              currentVersion: res.currentVersion,
              ...(res.serverText !== undefined ? { serverText: res.serverText } : {}),
              errorCode: 'VERSION_CONFLICT'
            })
          }
        }
      } catch (error) {
        if (error instanceof HubError && error.code === 'IDEMPOTENCY_CONFLICT') {
          outcomes.push({
            mutationId: item.mutationId,
            kind: item.kind,
            status: 'idempotency_conflict',
            ...(item.kind === 'create' && item.messageId ? { messageId: item.messageId } : {}),
            errorCode: error.code,
            errorMessage: error.message
          })
        } else {
          outcomes.push({
            mutationId: item.mutationId,
            kind: item.kind,
            status: 'error',
            errorCode: error instanceof HubError ? error.code : 'INTERNAL_ERROR',
            errorMessage: error instanceof Error ? error.message : String(error)
          })
        }
      }
    }

    const snap = this.getConversationSnapshot(ctx, conversationId)
    return {
      conversationId,
      resumeCursor: snap.resumeCursor,
      latestSeq: snap.conversation.latestSeq,
      outcomes
    }
  }
}
