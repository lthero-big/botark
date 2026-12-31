/**
 * RHEA-680 Background Friend Collaboration & Persistent Internal Collab Thread
 * Shared TypeScript Contract Types (`rhea-680-collab-contract/v1`, Rust-First).
 *
 * Strictly aligned 1:1 (camelCase) with:
 * - `docs/architecture/rhea-680-background-friend-collab-contract.md`
 * - `docs/architecture/rhea-680-test-vectors.json`
 * - `rust/botark-hub/src/{models,hub_state,delegation,context_governance,server}.rs`
 *
 * Pure shared type & constant declarations for Web/Desktop/Mobile clients.
 * Targets Rust Hub (`/api/hub/v1/collab/*`) as the sole backend authority.
 */

import type { BotRouteTuple, ConversationKind, LightweightConversationPreview } from './types'

/* -------------------------------------------------------------------------- */
/* §1. Session Surface Layering                                               */
/* -------------------------------------------------------------------------- */

export type ConversationSurface = 'inbox' | 'internal_collab'
export type ConversationSurfaceFilter = ConversationSurface | 'all'

/**
 * Deterministic surface resolution matching Rust `resolve_conversation_surface`.
 */
export function resolveConversationSurface(
  kind: ConversationKind | string,
  surface?: ConversationSurface | string | null
): ConversationSurface {
  if (surface === 'inbox' || surface === 'internal_collab') {
    return surface
  }
  return kind === 'delegation' ? 'internal_collab' : 'inbox'
}

/* -------------------------------------------------------------------------- */
/* §2. Persistent Internal Collaboration Thread (`FriendCollabThread`)        */
/* -------------------------------------------------------------------------- */

export type FriendCollabThreadStatus = 'active' | 'archived' | 'closed_revoked'

export interface FriendCollabThread {
  /** `"cth_<uuidv7>"` (or `"cth_legacy_<conversationId>"` for legacy read-only projections) */
  collabThreadId: string
  tenantId: string
  hubId: string
  /** 64-char lowercase hex SHA-256 */
  collabScopeKey: string
  /** Origin DM or Group conversation ID (`surface='inbox'`) */
  sourceConversationId: string
  /** Backing internal archive conversation ID (`surface='internal_collab'`) */
  backingConversationId: string
  callerRoute: BotRouteTuple
  callerRouteKey: string
  callerDisplayName: string
  targetRoute: BotRouteTuple
  targetRouteKey: string
  targetDisplayName: string
  targetAccountAlias?: string
  /** Normalized topic key, default `"default"` */
  topicKey: string
  /** Optional human-readable topic title (max 80 chars) */
  topicLabel?: string
  /** 64-char lowercase hex SHA-256 */
  permissionBoundaryHash: string
  status: FriendCollabThreadStatus
  turnCount: number
  memoryVersion: number
  lastRunId?: string
  /** Stateful provider session bound exclusively to this collab thread (never user DM session) */
  collabProviderSessionId?: string
  /** True only for read-only projections of legacy `kind='delegation'` conversations */
  legacyDelegation?: boolean
  createdByActorId: string
  createdAtMs: number
  updatedAtMs: number
  archivedAtMs?: number
  revokedAtMs?: number
  revokedReason?: string
}

/* -------------------------------------------------------------------------- */
/* §3. Background Friend Task Run (`FriendCollabRun`) & 12-State FSM          */
/* -------------------------------------------------------------------------- */

export type FriendCollabActiveState =
  | 'queued'
  | 'compiling_context'
  | 'waiting_approval'
  | 'dispatching'
  | 'waiting_reply'
  | 'synthesizing'

export type FriendCollabTerminalState =
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'cancelled'
  | 'revoked_cancelled'
  | 'node_offline'

export type FriendCollabRunState = FriendCollabActiveState | FriendCollabTerminalState

export const FRIEND_COLLAB_ACTIVE_STATES: readonly FriendCollabActiveState[] = Object.freeze([
  'queued',
  'compiling_context',
  'waiting_approval',
  'dispatching',
  'waiting_reply',
  'synthesizing'
])

export const FRIEND_COLLAB_TERMINAL_STATES: readonly FriendCollabTerminalState[] = Object.freeze([
  'completed',
  'failed',
  'timeout',
  'cancelled',
  'revoked_cancelled',
  'node_offline'
])

export function isFriendCollabRunActive(state: FriendCollabRunState): state is FriendCollabActiveState {
  return (FRIEND_COLLAB_ACTIVE_STATES as readonly string[]).includes(state)
}

export type FriendCollabRecoveryAction =
  | 'retry_turn'
  | 'wait_desktop_node'
  | 'reauthorize_connector'
  | 'manual_review'

/* -------------------------------------------------------------------------- */
/* §3B. Multimodal Attachment & Output Artifact References (`RHEA-731`)       */
/* -------------------------------------------------------------------------- */

export type CollabMediaDeliveryStatus =
  | 'none'
  | 'forwarded'
  | 'forwarded_scoped_read'
  | 'unsupported_target'
  | 'relay_unsupported'
  | 'source_deleted'
  | 'denied'

export const COLLAB_MEDIA_DELIVERY_STATUSES: readonly CollabMediaDeliveryStatus[] = Object.freeze([
  'none',
  'forwarded',
  'forwarded_scoped_read',
  'unsupported_target',
  'relay_unsupported',
  'source_deleted',
  'denied'
])

export type CollabMediaDeliveryMode = 'inline_ephemeral' | 'scoped_relay_grant'

export const COLLAB_MEDIA_DELIVERY_MODES: readonly CollabMediaDeliveryMode[] = Object.freeze([
  'inline_ephemeral',
  'scoped_relay_grant'
])

/**
 * Desensitized attachment/artifact reference carried by `FriendCollabRun` and
 * `FriendDmExchangeRecord` (frozen by `rhea-731-multimodal-collab-contract/v1` §6.1).
 * NEVER carries raw bytes, base64 payloads, local filesystem paths, or tokens.
 */
export interface CollabMediaRefSummary {
  /** Present for forwarded inbound attachments (`att_<hex>`) */
  attachmentId?: string
  /** Present for returned generated artifacts (`art_<hex>`) */
  artifactId?: string
  kind: 'attachment' | 'artifact'
  name: string
  mimeType: string
  sizeBytes: number
  sha256: string
  width?: number
  height?: number
  /** Cloud ephemeral inline forward vs Local Relay short-lived scoped read */
  deliveryMode?: CollabMediaDeliveryMode
  /** Present for generated output artifacts: producer bot route key */
  producedByRouteKey?: string
}

/**
 * Optional node-declared Local Relay media capabilities (`rhea-731` §3.2).
 * Missing/omitted means default-deny (fail-closed).
 */
export interface RelayMediaBotCapabilityOverride {
  supportsInboundAttachments?: boolean
  allowedInboundMimes?: string[]
  maxInboundBytesPerFile?: number
  maxInboundFilesPerRun?: number
  supportsOutboundArtifacts?: boolean
  allowedOutboundMimes?: string[]
  maxOutboundBytesPerFile?: number
  maxOutboundArtifactsPerRun?: number
}

export interface RelayMediaCapabilities {
  version: number
  supportsInboundAttachments: boolean
  allowedInboundMimes: string[]
  maxInboundBytesPerFile: number
  maxInboundFilesPerRun: number
  supportsOutboundArtifacts: boolean
  allowedOutboundMimes: string[]
  maxOutboundBytesPerFile: number
  maxOutboundArtifactsPerRun: number
  perBotOverrides?: Record<string, RelayMediaBotCapabilityOverride>
}

export interface CollabContextAudit {
  modeUsed: 'stateful_collab_delta' | 'stateless_collab_rebuilt'
  includedRunIds: string[]
  memoryVersion: number
  recentTurnsIncluded: number
  estimatedTokens: number
  transmittedBytes: number
  droppedExcerptCount: number
  droppedArtifactCount: number
  redactedSecretCount: number
  /** Hard invariant: always false */
  includesFullUserDm: false
  /** RHEA-731 optional backward-compatible multimodal audit fields */
  forwardedAttachmentIds?: string[]
  forwardedAttachmentCount?: number
  forwardedAttachmentBytes?: number
  outputArtifactIds?: string[]
  outputArtifactCount?: number
  zeroCopyBlobReused?: boolean
}

export interface FriendCollabRun {
  /** `"fcr_<uuidv7>"` */
  runId: string
  tenantId: string
  hubId: string
  collabThreadId: string
  collabScopeKey: string
  batchId?: string
  correlationId: string
  sourceConversationId: string
  sourceMessageId: string
  callerRoute: BotRouteTuple
  callerRouteKey: string
  callerDisplayName: string
  targetRoute: BotRouteTuple
  targetRouteKey: string
  targetDisplayName: string
  targetAccountAlias?: string
  initiatedByActorId: string
  topicKey: string
  turnIndex: number
  state: FriendCollabRunState
  stageLabel: string
  idempotencyKey: string
  dedupKey: string
  retryOfRunId?: string
  retryable: boolean
  errorCode?: string
  errorMessage?: string
  recoveryAction?: FriendCollabRecoveryAction
  nativeWebUrl?: string
  coreQuestion: string
  replySummary?: string
  outboundMessageId?: string
  inboundMessageId?: string
  contextAudit?: CollabContextAudit
  /** RHEA-731 optional backward-compatible multimodal fields */
  forwardedAttachmentCount?: number
  forwardedAttachments?: CollabMediaRefSummary[]
  outputArtifactCount?: number
  outputArtifacts?: CollabMediaRefSummary[]
  mediaDeliveryStatus?: CollabMediaDeliveryStatus
  unsupportedMediaReason?: string
  createdAtMs: number
  startedAtMs?: number
  updatedAtMs: number
  completedAtMs?: number
  /**
   * Client only. Live events omit `outboundMessageId`, so after one ends a run it is not yet known
   * whether the request went out. A full read from the Hub replaces the run and clears this.
   */
  deliveryUnverified?: boolean
}

/** Same list as `definitely_not_accepted` in `rust/botark-hub/src/hub_state/relay_consult.rs`. */
const NOT_ACCEPTED_ERROR_CODES: ReadonlySet<string> = new Set([
  'UPSTREAM_HTTP_401',
  'UPSTREAM_HTTP_403',
  'UPSTREAM_HTTP_404',
  'UPSTREAM_HTTP_429',
  'CONNECTOR_NOT_ENROLLED',
  'PROVIDER_UNSUPPORTED_ATTACHMENT',
  'DISPATCH_NOT_SENT'
])

type RunOutcomeFields = Pick<
  FriendCollabRun,
  'state' | 'errorCode' | 'outboundMessageId' | 'retryable' | 'deliveryUnverified'
>

/** The target certainly did not accept the request. */
export function isCollabRunRefused(run: Pick<FriendCollabRun, 'state' | 'errorCode'>): boolean {
  return run.state === 'failed' && NOT_ACCEPTED_ERROR_CODES.has(run.errorCode ?? '')
}

/** The target may have received the request, so sending it again could ask twice. */
export function isCollabRunResultUnknown(run: RunOutcomeFields): boolean {
  if (run.errorCode === 'CONSULT_RESULT_UNKNOWN') return true
  if (isFriendCollabRunActive(run.state) || run.state === 'completed') return false
  return Boolean(run.outboundMessageId) && !isCollabRunRefused(run)
}

/** Topic of the runs and threads behind a consultation card (RHEA-885). The card already tells their story. */
export const HUB_CONSULT_TOPIC = 'hub-consult'

/** Each consultation has its own topic: `hub-consult:<id>`. */
export function isHubConsultTopic(topicKey: string | undefined): boolean {
  return topicKey === HUB_CONSULT_TOPIC || topicKey?.startsWith(`${HUB_CONSULT_TOPIC}:`) === true
}

export function canRetryCollabRun(run: RunOutcomeFields & { readonly topicKey?: string }): boolean {
  return (
    run.retryable &&
    // The Hub asks a consultation again only on a new message of the user.
    !isHubConsultTopic(run.topicKey) &&
    !run.deliveryUnverified &&
    !isFriendCollabRunActive(run.state) &&
    !isCollabRunResultUnknown(run)
  )
}

/**
 * Single-turn friend DM exchange summary aligned 1:1 with Rust `FriendDmExchangeRecord`
 * (`rust/botark-hub/src/delegation.rs:235-272`, `rhea-731-multimodal-collab-contract/v1` §6.2).
 * All multimodal fields are optional for backward compatibility.
 */
export interface FriendDmExchangeRecord {
  taskId?: string
  runId?: string
  collabRunId?: string
  collabThreadId?: string
  friendDmConversationId?: string
  topicKey?: string
  turnIndex?: number
  deduplicated?: boolean
  outboundMessageId?: string
  inboundMessageId?: string
  targetRoute: BotRouteTuple
  targetRouteKey?: string
  targetDisplayName: string
  targetAccountAlias?: string
  status: string
  statusCode?: number
  rawResponse?: string
  errorCode?: string
  errorMessage?: string
  forwardedAttachmentCount?: number
  forwardedAttachments?: CollabMediaRefSummary[]
  outputArtifactCount?: number
  outputArtifacts?: CollabMediaRefSummary[]
  mediaDeliveryStatus?: CollabMediaDeliveryStatus
  unsupportedMediaReason?: string
}

/* -------------------------------------------------------------------------- */
/* §4. Incremental Thread Memory (`CollabThreadMemory`)                       */
/* -------------------------------------------------------------------------- */

export interface CollabThreadMemoryEntry {
  entryId: string
  collabThreadId: string
  runId: string
  turnIndex: number
  coreQuestion: string
  coreAnswer: string
  constraints: string[]
  decisions: string[]
  sourceMessageIds: string[]
  coveredSeqRange: [number, number]
  version: number
  updatedAtMs: number
}

export interface CollabThreadMemoryArtifactRef {
  ref: string
  kind: 'file' | 'url' | 'reference'
  runId: string
  messageId: string
  seq: number
}

export interface CollabThreadMemory {
  version: number
  collabThreadId: string
  collabScopeKey: string
  coveredTurnCount: number
  coveredSeq: number
  entries: CollabThreadMemoryEntry[]
  artifactRefs: CollabThreadMemoryArtifactRef[]
  updatedAtMs: number
}

/* -------------------------------------------------------------------------- */
/* §5. WS Projection Whitelists & Event Payloads                              */
/* -------------------------------------------------------------------------- */

export const COLLAB_RUN_WS_ALLOWLIST_KEYS = Object.freeze([
  'runId',
  'collabThreadId',
  'collabScopeKey',
  'batchId',
  'sourceConversationId',
  'sourceMessageId',
  'callerRoute',
  'callerDisplayName',
  'targetRoute',
  'targetDisplayName',
  'targetAccountAlias',
  'topicKey',
  'turnIndex',
  'state',
  'stageLabel',
  'isActive',
  'retryable',
  'errorCode',
  'recoveryAction',
  'forwardedAttachmentCount',
  'outputArtifactCount',
  'mediaDeliveryStatus',
  'unsupportedMediaReason',
  'startedAtMs',
  'updatedAtMs',
  'completedAtMs'
] as const)

export const COLLAB_THREAD_WS_ALLOWLIST_KEYS = Object.freeze([
  'collabThreadId',
  'collabScopeKey',
  'sourceConversationId',
  'callerRoute',
  'targetRoute',
  'topicKey',
  'topicLabel',
  'status',
  'turnCount',
  'lastRunId',
  'memoryVersion',
  'updatedAtMs',
  'archivedAtMs',
  'revokedAtMs'
] as const)

export interface CollabRunUpdatedPayload {
  runId: string
  collabThreadId: string
  collabScopeKey: string
  batchId?: string
  sourceConversationId: string
  sourceMessageId: string
  callerRoute: BotRouteTuple
  callerDisplayName: string
  targetRoute: BotRouteTuple
  targetDisplayName: string
  targetAccountAlias?: string
  topicKey: string
  turnIndex: number
  state: FriendCollabRunState
  stageLabel: string
  isActive: boolean
  retryable: boolean
  errorCode?: string
  recoveryAction?: FriendCollabRecoveryAction
  /** RHEA-731 frozen WS scalar keys (NEVER binary bytes or large arrays) */
  forwardedAttachmentCount?: number
  outputArtifactCount?: number
  mediaDeliveryStatus?: CollabMediaDeliveryStatus
  unsupportedMediaReason?: string
  startedAtMs?: number
  updatedAtMs: number
  completedAtMs?: number
}

export interface CollabThreadUpdatedPayload {
  collabThreadId: string
  collabScopeKey: string
  sourceConversationId: string
  callerRoute: BotRouteTuple
  targetRoute: BotRouteTuple
  topicKey: string
  topicLabel?: string
  status: FriendCollabThreadStatus
  turnCount: number
  lastRunId?: string
  memoryVersion: number
  updatedAtMs: number
  archivedAtMs?: number
  revokedAtMs?: number
}

/* -------------------------------------------------------------------------- */
/* §6. HTTP API Request / Response Contracts & Error Codes                    */
/* -------------------------------------------------------------------------- */

export type FriendCollabErrorCode =
  | 'FULL_HISTORY_FORBIDDEN'
  | 'ISOLATED_ACCOUNT_DENIED'
  | 'FRIEND_RELATIONSHIP_ISOLATED'
  | 'DELEGATION_GUARD_BLOCKED'
  | 'COLLAB_PERMISSION_REVOKED'
  | 'SECRET_REJECTED'
  | 'RUN_ALREADY_TERMINAL'
  | 'RUN_NOT_RETRYABLE'
  | 'THREAD_HAS_ACTIVE_RUNS'
  | 'LEGACY_THREAD_READ_ONLY'
  | 'IDEMPOTENCY_CONFLICT'
  | 'CONCURRENCY_LIMIT_EXCEEDED'
  | 'EXECUTION_NODE_OFFLINE'
  | 'HUB_RESTART_INTERRUPTED'
  | 'UPSTREAM_TIMEOUT'
  | 'ISOLATED_RUN_ATTACHMENT_FORBIDDEN'
  | 'ATTACHMENT_UNAUTHORIZED'
  | 'INVALID_ATTACHMENT_ID'
  | 'INVALID_ARTIFACT_ID'
  | 'ATTACHMENT_SHREDDED'
  | 'TOO_MANY_ATTACHMENTS'
  | 'TOO_MANY_ARTIFACTS'
  | 'ATTACHMENT_TOO_LARGE'
  | 'COLLAB_ATTACHMENT_BUDGET_EXCEEDED'
  | 'MIME_MISMATCH'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'PROVIDER_UNSUPPORTED_ATTACHMENT'
  | 'TARGET_NO_ISOLATED_SESSION'
  | 'RELAY_MEDIA_CAPABILITY_UNSUPPORTED'
  | 'RELAY_OUTBOUND_ARTIFACT_FORBIDDEN'
  | 'RELAY_GRANT_INVALID'
  | 'RELAY_GRANT_EXPIRED'
  | 'ATTACHMENT_INTEGRITY_MISMATCH'
  | 'OUTPUT_ARTIFACT_TOO_LARGE'
  | 'TOO_MANY_OUTPUT_ARTIFACTS'

export interface ConversationPreviewsResponse {
  ok: true
  surfaceFilter: ConversationSurfaceFilter
  previews: LightweightConversationPreview[]
}

export interface ListCollabRunsResponse {
  ok: true
  activeCount: number
  runs: FriendCollabRun[]
  serverTimeMs: number
}

export interface CancelCollabRunRequest {
  reason?: string
  idempotencyKey?: string
}

export interface CancelCollabRunResponse {
  ok: true
  run: FriendCollabRun
  alreadyTerminal: boolean
  abortedUpstream: boolean
}

export interface RetryCollabRunRequest {
  retryIdempotencyKey: string
  topicKey?: string
}

export interface RetryCollabRunResponse {
  ok: true
  deduplicated: boolean
  run: FriendCollabRun
  retriedFromRunId: string
}

export interface ListCollabThreadsResponse {
  ok: true
  threads: FriendCollabThread[]
}

export interface GetCollabThreadDetailResponse {
  ok: true
  thread: FriendCollabThread
  memory: CollabThreadMemory | null
  runs: FriendCollabRun[]
  messages?: unknown[]
}

export interface CreateCollabThreadRequest {
  sourceConversationId: string
  callerRoute: BotRouteTuple
  targetRoute: BotRouteTuple
  topicKey?: string
  topicLabel?: string
  idempotencyKey?: string
}

export interface CreateCollabThreadResponse {
  ok: true
  created: boolean
  thread: FriendCollabThread
}

export interface MutateCollabThreadStatusRequest {
  reason?: string
  idempotencyKey?: string
}

export interface MutateCollabThreadStatusResponse {
  ok: true
  thread: FriendCollabThread
  changed: boolean
}

/* -------------------------------------------------------------------------- */
/* §8. Persisted EventLogSnapshot Delta Schema                                */
/* -------------------------------------------------------------------------- */

export interface PersistedCollabDedupEntry {
  dedupKey: string
  payloadHash: string
  runId: string
  collabThreadId: string
  expiresAtMs: number
}

export interface EventLogSnapshotCollabDelta {
  collabThreads?: FriendCollabThread[]
  collabRuns?: FriendCollabRun[]
  /** Keyed by `${tenantId}::${collabThreadId}` */
  collabThreadMemories?: Record<string, CollabThreadMemory>
  /** Keyed by `dedupKey` (64-char hex) */
  collabDedupLedger?: Record<string, PersistedCollabDedupEntry>
}
