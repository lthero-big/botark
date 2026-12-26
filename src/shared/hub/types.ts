/**
 * Shared Hub Protocol & Domain Contracts (v1)
 *
 * Pure, runtime-agnostic TypeScript contracts shared across BotArk Hub server,
 * Electron main process, Web/Desktop renderer, and mobile sync clients.
 *
 * Zero dependencies on Node, DOM, Electron, or renderer stores so this module
 * compiles cleanly under both `tsconfig.node.json` and `tsconfig.web.json`.
 */

/* -------------------------------------------------------------------------- */
/* Platform & Principal Primitives                                            */
/* -------------------------------------------------------------------------- */

export const HUB_PLATFORM_IDS = [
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
] as const

export type HubPlatformId = (typeof HUB_PLATFORM_IDS)[number]

/** Monotonic per-conversation sequence number (1-based). */
export type ConversationSeq = number

/** Global monotonic event sequence number issued by a Hub instance (1-based). */
export type HubSeq = number

export type HubPrincipalKind = 'human' | 'bot' | 'system'

export type VisibilityScope = 'all' | 'human_only' | 'allowlist' | 'denylist'

/**
 * Per-message or per-artifact visibility ACL.
 * Prohibits default full-history broadcast to unauthorized bots.
 */
export interface VisibilityAcl {
  scope: VisibilityScope
  /** Required when `scope === 'allowlist'`: only these bot IDs may read this item. */
  allowedBotIds?: readonly string[]
  /** Required when `scope === 'denylist'`: all conversation bots except these may read this item. */
  deniedBotIds?: readonly string[]
}

/* -------------------------------------------------------------------------- */
/* Unified Messaging Domain Model                                             */
/* -------------------------------------------------------------------------- */

/**
 * Unified conversation model:
 * - `dm`: 2-party conversation (1 human + 1 bot, or 2 principals) — no separate data model.
 * - `group`: multi-participant collaboration room.
 * - `boardroom`: multi-bot advisory discussion oriented toward converging a DecisionDocument.
 * - `delegation`: isolated, traceable sub-conversation created by cross-bot delegation.
 */
export type ConversationKind = 'dm' | 'group' | 'boardroom' | 'delegation'

export type ConversationStatus = 'active' | 'paused' | 'archived' | 'closed'

export interface ConversationGovernance {
  /** Max autonomous bot turns per user trigger before requiring human continuation. */
  maxBotTurnsPerTrigger: number
  /** Max bot messages per rolling minute per bot. */
  maxBotMessagesPerMinute: number
  /** Whether bots may hand off to other bots via @mentions / [HANDOFF]. */
  allowBotHandoffs: boolean
  /** Hard human pause flag: stops all automated bot dispatch while preserving reads. */
  humanStopped: boolean
  /** If true, bot-authored content is always marked untrusted relative to human instructions. */
  isolateUntrustedBotPrompts: boolean
}

export interface Conversation {
  id: string
  kind: ConversationKind
  title: string
  topic?: string
  status: ConversationStatus
  createdBy: string
  createdAtMs: number
  updatedAtMs: number
  /** Latest assigned per-conversation message sequence number. */
  lastSeq: ConversationSeq
  /** Optional parent conversation when branched or spawned via delegation. */
  parentConversationId?: string
  /** Optional parent message ID where this branch or delegation originated. */
  branchFromMessageId?: string
  /** Default visibility policy applied to newly posted messages unless overridden. */
  defaultVisibility: VisibilityAcl
  governance: ConversationGovernance
  pinnedMessageIds: readonly string[]
  /** Active DecisionDocument being converged in this conversation, if any. */
  activeDecisionDocId?: string
  /** External execution references (e.g. Multica issues) linked to this conversation. */
  linkedExternalTaskIds?: readonly string[]
  /** Current human brief / goal statement for group/boardroom rooms. */
  brief?: string
  briefVersion?: number
}

export type ParticipantRole =
  | 'owner'
  | 'admin'
  | 'moderator'
  | 'member'
  | 'observer'
  | 'coordinator'
  | 'bot'

export type ParticipantStatus = 'active' | 'muted' | 'blocked' | 'left' | 'removed'

export interface Participant {
  id: string
  conversationId: string
  principalKind: HubPrincipalKind
  /** Human user ID or stable Hub `botId`. */
  principalId: string
  displayName: string
  role: ParticipantRole
  status: ParticipantStatus
  platformId?: HubPlatformId
  accountId?: string
  agentId?: string
  joinedAtMs: number
  joinedAtSeq: ConversationSeq
  leftAtMs?: number
  canSend: boolean
  /** Earliest sequence this participant is permitted to inspect (prevents retroactive leakage). */
  visibleFromSeq: ConversationSeq
  mutedUntilMs?: number
}

export type ThreadStatus = 'open' | 'resolved' | 'archived'
export type ThreadContextIsolation = 'inherit' | 'thread_only'

export interface Thread {
  id: string
  conversationId: string
  rootMessageId: string
  title?: string
  status: ThreadStatus
  contextIsolation: ThreadContextIsolation
  replyCount: number
  lastReplySeq: ConversationSeq
  createdBy: string
  createdAtMs: number
  updatedAtMs: number
}

export type MessageKind =
  | 'text'
  | 'system'
  | 'notice'
  | 'tool_call'
  | 'tool_result'
  | 'delegation_card'
  | 'decision_card'
  | 'external_task_card'
  | 'approval_card'

export type MessageTag =
  | 'constraint'
  | 'decision'
  | 'open_task'
  | 'dissent'
  | 'evidence'
  | 'question'
  | 'answer'

export type ConstraintPriority = 'human_binding' | 'bot_proposed'

export interface MessageRevision {
  version: number
  text: string
  editedAtMs: number
  editedBy: string
  reason?: string
}

export type MessageReferenceKind =
  | 'reply'
  | 'quote'
  | 'forward'
  | 'artifact'
  | 'decision_revision'
  | 'external_task'

export interface MessageReference {
  kind: MessageReferenceKind
  targetConversationId?: string
  targetMessageId?: string
  artifactId?: string
  decisionDocId?: string
  decisionRevision?: number
  externalTaskId?: string
  snippet?: string
  label?: string
}

export interface MessageReaction {
  emoji: string
  principalIds: readonly string[]
  updatedAtMs: number
}

/**
 * Separates deletable user content from retained compliance/audit metadata.
 * When `redaction` is present, `Message.text` MUST be emptied/scrubbed before sync or prompt compile.
 */
export interface MessageRedaction {
  deletedAtMs: number
  deletedBy: string
  mode: 'retracted' | 'tombstoned' | 'purged'
  /** Cryptographic digest of the original payload retained strictly for audit integrity. */
  auditHash: string
  reason?: string
}

export interface Message {
  id: string
  conversationId: string
  seq: ConversationSeq
  threadId?: string
  parentMessageId?: string
  kind: MessageKind
  authorKind: HubPrincipalKind
  /** Human user ID, stable `botId`, or `'system'`. */
  authorId: string
  authorDisplayName: string
  platformId?: HubPlatformId
  accountId?: string
  /** Starts at 1 and increments on every edit. */
  version: number
  text: string
  revisions?: readonly MessageRevision[]
  references?: readonly MessageReference[]
  artifactIds?: readonly string[]
  reactions?: readonly MessageReaction[]
  pinned?: boolean
  visibility: VisibilityAcl
  tags?: readonly MessageTag[]
  constraintPriority?: ConstraintPriority
  /** Client-generated idempotency key for multi-device deduplication. */
  idempotencyKey: string
  causedByEventId?: string
  runId?: string
  delegationRequestId?: string
  redaction?: MessageRedaction
  createdAtMs: number
  updatedAtMs: number
}

export type ArtifactKind =
  | 'file'
  | 'image'
  | 'code_snippet'
  | 'log'
  | 'url'
  | 'transcript'
  | 'decision_brief'
  | 'media'

export type ArtifactStorageMode = 'hub_blob' | 'local_desktop_ref' | 'external_url'

export interface Artifact {
  id: string
  conversationId: string
  messageId?: string
  kind: ArtifactKind
  title: string
  mimeType?: string
  sizeBytes?: number
  sha256?: string
  storageMode: ArtifactStorageMode
  /** Safe reference URI (never an unredacted local absolute filesystem path on untrusted links). */
  uriRef: string
  ownerDeviceId?: string
  acl: VisibilityAcl
  createdBy: string
  createdAtMs: number
  expiresAtMs?: number
}

export type RunStatus =
  | 'queued'
  | 'connecting'
  | 'streaming'
  | 'waiting_tool'
  | 'waiting_approval'
  | 'retrying'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed_out'

export interface Run {
  runId: string
  conversationId: string
  threadId?: string
  botId: string
  platformId: HubPlatformId
  accountId?: string
  providerSessionId?: string
  triggeredByMessageId?: string
  delegationRequestId?: string
  status: RunStatus
  /** Short sanitized phase/tool label; never prompt text or secrets. */
  phaseDetail?: string
  startedAtMs: number
  lastActivityAtMs: number
  completedAtMs?: number
  inputTokensEstimated?: number
  outputTokensEstimated?: number
  errorCode?: string
  errorMessage?: string
}

export type DeliveryStatus =
  | 'queued'
  | 'sending'
  | 'accepted'
  | 'delivered'
  | 'read'
  | 'failed'
  | 'no_reply'
  | 'superseded'
  | 'cancelled'

export interface Delivery {
  id: string
  conversationId: string
  messageId: string
  recipientKind: HubPrincipalKind
  recipientId: string
  deviceId?: string
  status: DeliveryStatus
  attemptCount: number
  idempotencyKey: string
  platformMessageId?: string
  lastError?: string
  queuedAtMs: number
  acceptedAtMs?: number
  deliveredAtMs?: number
  readAtMs?: number
  updatedAtMs: number
}

/* -------------------------------------------------------------------------- */
/* Incremental Event Stream & Standalone Hub Sync                             */
/* -------------------------------------------------------------------------- */

export type HubEventType =
  | 'conversation.created'
  | 'conversation.updated'
  | 'participant.joined'
  | 'participant.updated'
  | 'participant.left'
  | 'message.created'
  | 'message.edited'
  | 'message.retracted'
  | 'message.reaction_updated'
  | 'message.pinned'
  | 'message.visibility_changed'
  | 'thread.created'
  | 'thread.updated'
  | 'artifact.attached'
  | 'delivery.updated'
  | 'run.updated'
  | 'cursor.advanced'
  | 'delegation.updated'
  | 'decision.revision_created'
  | 'decision.approved'
  | 'external_task.synced'

export interface HubEvent<TPayload = unknown> {
  eventId: string
  hubSeq: HubSeq
  conversationId: string
  conversationSeq: ConversationSeq
  type: HubEventType
  actorKind: HubPrincipalKind
  actorId: string
  deviceId?: string
  idempotencyKey: string
  causedByEventId?: string
  occurredAtMs: number
  payload: TPayload
}

export type DeviceKind =
  | 'desktop_mac'
  | 'desktop_win'
  | 'desktop_linux'
  | 'web'
  | 'ios'
  | 'android'

export type DeviceCapability =
  | 'local_adapters'
  | 'local_files'
  | 'local_mcp'
  | 'push_notifications'
  | 'offline_queue'

export interface RegisteredDevice {
  deviceId: string
  name: string
  kind: DeviceKind
  publicKeyFingerprint: string
  capabilities: readonly DeviceCapability[]
  /** Bot IDs this device is authorized to execute locally via bridge. */
  exposedBotIds: readonly string[]
  online: boolean
  lastSeenAtMs: number
  pairedAtMs: number
  revokedAtMs?: number
}

export interface SyncCursorRequest {
  afterHubSeq: HubSeq
  conversationIds?: readonly string[]
  limit?: number
  includeRedactedAudit?: boolean
  /** Mobile/web light mode: omit heavy artifact inline payloads and return lazy URI refs only. */
  lightweightMedia?: boolean
}

/** Per-device / per-principal read watermark for Telegram-grade unread & multi-device read sync. */
export interface ConversationReadWatermark {
  conversationId: string
  principalId: string
  lastReadSeq: ConversationSeq
  lastDeliveredSeq: ConversationSeq
  unreadCount: number
  unreadMentionCount: number
  updatedAtMs: number
}

/** Compact conversation list projection for mobile/web cold-start and incremental sidebar updates. */
export interface LightweightConversationPreview {
  conversationId: string
  kind: ConversationKind
  title: string
  lastSeq: ConversationSeq
  lastMessagePreview?: string
  lastMessageAuthor?: string
  lastActivityAtMs: number
  unreadCount: number
  unreadMentionCount: number
  pinned: boolean
  activeRunCount: number
  pendingApprovalCount: number
  linkedExternalTaskCount: number
}

export interface SyncCursorResponse {
  events: readonly HubEvent[]
  nextHubSeq: HubSeq
  latestHubSeq: HubSeq
  hasMore: boolean
  /** Updated read watermarks since `afterHubSeq` for mobile/desktop badge parity. */
  watermarks?: readonly ConversationReadWatermark[]
  /** True when the requested cursor predates the Hub's retained log window. */
  requiresFullResync?: boolean
  resyncReason?: string
}

/* -------------------------------------------------------------------------- */
/* 4-Layer Context Isolation & Context Compiler Contracts                     */
/* -------------------------------------------------------------------------- */

export type ProviderSessionMode = 'stateful' | 'stateless' | 'ephemeral'

export interface BotConversationCursor {
  conversationId: string
  botId: string
  lastProcessedSeq: ConversationSeq
  lastProcessedMessageId?: string
  providerSessionId?: string
  providerSessionGeneration: number
  sessionMode: ProviderSessionMode
  briefVersionSeen?: number
  lastCompiledAtMs?: number
  /** Map of messageId -> version previously delivered to this bot's active session. */
  deliveredVersions?: Readonly<Record<string, number>>
}

export type TraceableSummaryKind = 'summary' | 'constraint' | 'decision' | 'open_task' | 'dissent'

/**
 * Traceable, human-correctable summary entry.
 * Every entry MUST link back to source message IDs and covered sequence range.
 */
export interface TraceableSummaryEntry {
  id: string
  conversationId: string
  kind: TraceableSummaryKind
  source: 'human' | 'bot'
  text: string
  sourceMessageIds: readonly string[]
  coveredSeqRange: readonly [ConversationSeq, ConversationSeq]
  version: number
  humanVerified?: boolean
  humanCorrectionNote?: string
  supersededById?: string
  updatedAtMs: number
}

/**
 * Layer 4 cross-session memory reference.
 * Strictly isolated by conversation/room by default; requires explicit authorization to inject.
 */
export interface LongTermMemoryRef {
  memoryId: string
  scope: 'conversation' | 'user_explicit_global'
  text: string
  sourceConversationId: string
  sourceMessageIds: readonly string[]
  explicitlyAuthorized: boolean
}

export interface ContextBudget {
  /** Hard ceiling on total compiled prompt tokens (estimated). */
  maxTokens: number
  /** Hard ceiling on total compiled prompt UTF-16 chars. */
  maxChars: number
  /** Reserved budget for framing and binding constraints/decisions. */
  reservedConstraintTokens: number
  /** Maximum number of raw messages in the stateless recent window. */
  maxRecentMessages: number
  /** Per-message truncation cap in chars. */
  maxMessageChars: number
  /** Maximum chars allocated to traceable summaries. */
  maxSummaryChars: number
}

export type ContextExclusionReasonCode =
  | 'visibility_acl_denied'
  | 'before_cursor_already_seen'
  | 'retracted_message'
  | 'thread_out_of_scope'
  | 'budget_evicted_to_summary'
  | 'system_or_internal_excluded'
  | 'before_participant_join'
  | 'cross_room_memory_blocked'

export interface ContextExclusionEntry {
  messageId: string
  seq: ConversationSeq
  reason: ContextExclusionReasonCode
  detail?: string
}

export type ContextInclusionRole =
  | 'delta'
  | 'edited_delta'
  | 'pinned_constraint'
  | 'quoted_reference'
  | 'recent_window'
  | 'trigger'

export interface ContextInclusionEntry {
  messageId: string
  seq: ConversationSeq
  role: ContextInclusionRole
  bytes: number
  replayed: boolean
}

export interface ContextCompileInput {
  conversation: Conversation
  targetBotId: string
  targetBotName: string
  participants: readonly Participant[]
  /** Layer 1: complete human conversation history (ordered by ascending `seq`). */
  messages: readonly Message[]
  cursor: BotConversationCursor
  summaries?: readonly TraceableSummaryEntry[]
  longTermMemories?: readonly LongTermMemoryRef[]
  thread?: Thread
  triggerMessageId?: string
  /** True when the upstream provider rotated/reset its server-side session. */
  sessionRotated?: boolean
  budget?: Partial<ContextBudget>
  /**
   * Optional telemetry input: map of `messageId -> last sent text` across earlier turns
   * for this bot so the compiler can report exact re-transmitted duplicate bytes.
   */
  previouslySentTextById?: Readonly<Record<string, string>>
  nowMs?: number
}

export type ContextCompileMode = 'stateful_delta' | 'stateless_prefix_rebuild'

export interface ContextLayerStats {
  layer1TotalMessages: number
  layer2VisibleMessages: number
  layer3IncludedMessages: number
  layer4AuthorizedMemories: number
  layer4BlockedMemories: number
}

export interface CompiledContextReport {
  modeUsed: ContextCompileMode
  /** Deterministic, cache-friendly prefix (identity + binding constraints + verified summary). */
  stablePrefix: string
  /** Turn-specific dynamic content (delta / recent window / quotes / trigger). */
  dynamicSuffix: string
  /** Final prompt string sent to the provider adapter. */
  compiledPrompt: string
  /** Deterministic FNV-1a hex hash of `stablePrefix` for prompt-cache hit verification. */
  prefixHash: string
  estimatedTokens: number
  totalBytes: number
  /** Exact UTF-8 bytes of message bodies that were already sent in an earlier turn. */
  duplicateBytes: number
  /** Ratio `duplicateBytes / totalBytes` in `[0, 1]`. */
  duplicateRate: number
  includedIds: readonly string[]
  includedDetails: readonly ContextInclusionEntry[]
  excludedReasons: readonly ContextExclusionEntry[]
  preservedConstraintIds: readonly string[]
  /** Must be empty for all human-binding constraints; non-empty signals a budget violation. */
  droppedConstraintIds: readonly string[]
  nextCursor: BotConversationCursor
  layerStats: ContextLayerStats
}

/* -------------------------------------------------------------------------- */
/* Bot Friends Directory & Cross-Bot Private Delegation                       */
/* -------------------------------------------------------------------------- */

export type BotCapabilityTag =
  | 'search'
  | 'design'
  | 'coding'
  | 'analysis'
  | 'execution'
  | 'reasoning'
  | 'multimodal'
  | 'mcp_native'

export type BotOnlineStatus = 'online' | 'busy' | 'offline' | 'error'

export interface BotFriendVisibilityPolicy {
  /** Bot IDs permitted to discover and delegate to this bot. Empty = no bot-to-bot calls. */
  allowedCallerBotIds: readonly string[]
  /** Whether the human owner may directly delegate to this bot from any conversation. */
  allowHumanDirect: boolean
  /** Require explicit human confirmation when a caller delegates to this bot for the first time. */
  requireApprovalForNewCallers: boolean
}

export interface BotDirectoryEntry {
  /** Stable Hub-scoped Bot ID (never reused across accounts). */
  botId: string
  displayName: string
  avatar?: string
  platformId: HubPlatformId
  accountId: string
  /** Disambiguates same-name bots across accounts (e.g. email/handle/workspace). */
  accountLabel: string
  model?: string
  modelVersion?: string
  onlineStatus: BotOnlineStatus
  capabilities: readonly BotCapabilityTag[]
  groups: readonly string[]
  enabled: boolean
  acceptsDelegation: boolean
  sessionMode: ProviderSessionMode
  ownerDeviceId?: string
  visibilityPolicy: BotFriendVisibilityPolicy
}

export type DelegationMode = 'sync' | 'async' | 'parallel_compare'

export type DelegationStatus =
  | 'pending_approval'
  | 'queued'
  | 'running'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'blocked'

export interface DelegationBudget {
  /** Maximum call-chain depth (default 3). */
  maxDepth: number
  /** Maximum total hops across a correlation chain (default 8). */
  maxTotalHops: number
  /** Maximum conversational rounds within one delegation chain (default 6). */
  maxRoundsPerChain: number
  /** Maximum estimated input tokens per delegated request (default 4,000). */
  maxTokensPerRequest: number
  /** Maximum characters of authorized context excerpts (default 8,000). */
  maxContextChars: number
  /** Maximum artifact references per delegation request (default 4). */
  maxAttachments: number
  /** Execution timeout in milliseconds (default 90,000). */
  timeoutMs: number
}

export interface DelegationTraceHop {
  requestId: string
  callerBotId: string
  targetBotId: string
  taskFingerprint: string
  depth: number
  startedAtMs: number
}

export interface DelegationContextExcerpt {
  messageId: string
  author: string
  text: string
}

export type DelegationSensitivityLevel = 'normal' | 'sensitive' | 'cross_workspace'

export interface DelegationContextSlice {
  /** The specific question or task to ask the target bot. */
  explicitInstruction: string
  /** Explicit allowlist of source message IDs authorized to be shared. */
  authorizedExcerptIds?: readonly string[]
  /** Candidate excerpts supplied by caller; guard filters strictly against `authorizedExcerptIds`. */
  excerpts?: readonly DelegationContextExcerpt[]
  /** Explicit allowlist of artifact IDs authorized for read-only reference. */
  authorizedArtifactIds?: readonly string[]
  sensitivityLevel: DelegationSensitivityLevel
  /** Distinguishes explicit user-initiated consultation from autonomous bot forwarding. */
  userExplicitlyRequested: boolean
}

export interface DelegationRequest {
  /** Globally unique idempotency key for this delegation call. */
  requestId: string
  /** Shared correlation ID across a multi-hop or parallel comparison chain. */
  correlationId: string
  parentRequestId?: string
  sourceConversationId: string
  sourceThreadId?: string
  sourceMessageId?: string
  callerKind: HubPrincipalKind
  /** Required when `callerKind === 'bot'`. */
  callerBotId?: string
  targetBotId: string
  mode: DelegationMode
  context: DelegationContextSlice
  /** Ordered ancestor hops leading to this request. */
  trace: readonly DelegationTraceHop[]
  /** Current round count within this correlation chain (1-based). */
  roundNumber?: number
  budget?: Partial<DelegationBudget>
  createdAtMs: number
}

export interface DelegationProvenance {
  attributedToBotId: string
  attributedDisplayName: string
  attributedPlatformId: HubPlatformId
  attributedAccountLabel: string
  /** Structural invariant: callers may never impersonate the target bot. */
  impersonationForbidden: true
  verifiedAtMs: number
}

export interface DelegationResponse {
  requestId: string
  correlationId: string
  /** Isolated, traceable Hub conversation where the target bot worked. */
  delegationConversationId: string
  targetBotId: string
  status: DelegationStatus
  summary?: string
  rawReply?: string
  citations?: readonly MessageReference[]
  provenance: DelegationProvenance
  errorCode?: string
  errorMessage?: string
  approvalRequired?: boolean
  approvalReason?: string
  deduplicated?: boolean
  completedAtMs?: number
}

export type DelegationGuardDenyCode =
  | 'target_not_found_or_unauthorized'
  | 'target_disabled_or_not_accepting'
  | 'self_delegation_forbidden'
  | 'cycle_detected'
  | 'duplicate_hop_in_chain'
  | 'max_depth_exceeded'
  | 'max_hops_exceeded'
  | 'max_rounds_exceeded'
  | 'token_budget_exceeded'
  | 'idempotency_conflict'
  | 'invalid_request'

export interface DelegationAuditRecord {
  auditId: string
  requestId: string
  correlationId: string
  callerKind: HubPrincipalKind
  callerId: string
  targetBotId: string
  decision: 'allow' | 'require_approval' | 'deny' | 'deduplicated'
  denyCode?: DelegationGuardDenyCode
  approvalReasons?: readonly string[]
  transmittedBytes: number
  transmittedExcerptCount: number
  droppedExcerptCount: number
  redactedSecretCount: number
  timestampMs: number
}

/* -------------------------------------------------------------------------- */
/* AI Boardroom -> Versioned Decision Document -> Multica External Task Ref   */
/* -------------------------------------------------------------------------- */

export type DecisionDocumentStatus =
  | 'draft'
  | 'in_review'
  | 'approved'
  | 'submitted'
  | 'superseded'
  | 'archived'

export interface DecisionDissentRecord {
  id: string
  botId: string
  botName: string
  summary: string
  sourceMessageId: string
  resolved?: boolean
}

export interface DecisionRevision {
  revisionNumber: number
  createdAtMs: number
  createdBy: string
  changeSummary?: string
  background: string
  goals: readonly string[]
  decisions: readonly string[]
  scopeIn: readonly string[]
  scopeOut: readonly string[]
  requirements: readonly string[]
  technicalConstraints: readonly string[]
  acceptanceCriteria: readonly string[]
  risks: readonly string[]
  dependencies: readonly string[]
  openQuestions: readonly string[]
  /** Traceable references back to originating boardroom/DM messages. */
  sourceCitations: readonly MessageReference[]
  /** Preserved minority / opposing bot viewpoints. */
  dissents: readonly DecisionDissentRecord[]
  /** Immutable content digest binding approval to this exact revision. */
  contentHash: string
}

export type DecisionShareScope = 'brief_only' | 'brief_and_cited_excerpts'

export interface DecisionApprovalRecord {
  approvedBy: string
  approvedAtMs: number
  approvedRevision: number
  approvedContentHash: string
  targetSystem: 'multica'
  targetProjectId?: string
  targetAssigneeOrSquad?: string
  /** Never allows forwarding raw private DM transcripts. */
  shareScope: DecisionShareScope
}

export interface DecisionDocument {
  id: string
  conversationId: string
  threadId?: string
  title: string
  status: DecisionDocumentStatus
  currentRevision: number
  revisions: readonly DecisionRevision[]
  approval?: DecisionApprovalRecord
  createdAtMs: number
  updatedAtMs: number
}

/**
 * Authoritative execution statuses mirrored from Multica (read-only in BotArk).
 * BotArk MUST NEVER fabricate `done` locally; status always originates from Multica MCP.
 */
export type ExternalTaskAuthorityStatus =
  | 'backlog'
  | 'todo'
  | 'in_progress'
  | 'in_review'
  | 'blocked'
  | 'done'
  | 'cancelled'

export interface ExternalTaskMilestone {
  id: string
  title: string
  status: 'pending' | 'in_progress' | 'completed' | 'blocked'
  updatedAtMs: number
}

export interface ExternalTaskDeliverable {
  kind: 'pr' | 'commit' | 'test_report' | 'doc' | 'build' | 'other'
  label: string
  url: string
  status?: string
}

export interface ExternalTaskBlocker {
  id: string
  summary: string
  requiresHumanDecision: boolean
  deepLinkUrl: string
  raisedAtMs: number
}

/**
 * Lightweight external execution reference card displayed inside BotArk chat streams.
 * Prevents duplicate Multica issue creation via `idempotencyKey` and binds execution
 * strictly to an approved `DecisionRevision`.
 */
export interface ExternalTaskRef {
  id: string
  provider: 'multica'
  externalTaskId: string
  externalIdentifier: string
  externalProjectId: string
  deepLinkUrl: string
  sourceConversationId: string
  sourceThreadId?: string
  decisionDocumentId: string
  submittedRevision: number
  submittedContentHash: string
  submittedBy: string
  /** Deterministic idempotency key (e.g. `${decisionDocumentId}:rev${submittedRevision}:${targetProjectId}`). */
  idempotencyKey: string
  deliveryTarget?: string
  authorityStatus: ExternalTaskAuthorityStatus
  milestones: readonly ExternalTaskMilestone[]
  blockers: readonly ExternalTaskBlocker[]
  deliverables: readonly ExternalTaskDeliverable[]
  resultSummary?: string
  acceptanceEvidence?: readonly string[]
  nextSteps?: readonly string[]
  lastSyncedAtMs: number
  authoritySource: 'multica_mcp'
}

/* -------------------------------------------------------------------------- */
/* Hub Sync Security, Trust Boundaries & Storage Abstraction (Release Blocker)*/
/* -------------------------------------------------------------------------- */

export type HubTrustZone =
  | 'client_device'
  | 'hub_core'
  | 'desktop_bridge_node'
  | 'third_party_provider'

export interface HubTransportContext {
  /** True when transport is protected by TLS 1.3 (or mTLS). */
  isTls: boolean
  /** True only for strictly local loopback (`127.0.0.1` / `::1`) development/IPC. */
  isLoopback: boolean
  tlsVersion?: '1.2' | '1.3'
  clientCertFingerprint?: string
}

/**
 * Fine-grained server-side authorization scopes enforced on every Hub request.
 * Default-deny across all five resource dimensions.
 */
export interface HubSessionScopes {
  allowedConversationIds: readonly string[]
  allowedAccountIds: readonly string[]
  allowedDeviceIds: readonly string[]
  allowedToolNames: readonly string[]
  allowedArtifactIds: readonly string[]
}

/**
 * Short-lived session credential bound to one registered device and one account.
 * Indefinite static bearer tokens are forbidden for remote Hub sync.
 */
export interface ShortLivedSessionCredential {
  sessionTokenId: string
  deviceId: string
  principalId: string
  accountId: string
  issuedAtMs: number
  expiresAtMs: number
  rotatedFromTokenId?: string
  revokedAtMs?: number
  scopes: HubSessionScopes
}

export type HubAuthResourceType = 'room' | 'account' | 'device' | 'tool' | 'attachment'
export type HubAuthAction = 'read' | 'write' | 'execute' | 'sync'

/** Replay-protected sync or RPC request envelope validated by the Hub security gate. */
export interface SignedSyncEnvelope {
  envelopeId: string
  sessionTokenId: string
  deviceId: string
  accountId: string
  /** Single-use cryptographically random nonce within the replay window. */
  nonce: string
  /** Strictly monotonic per-device sequence number to block out-of-order replays. */
  clientSeq: number
  sentAtMs: number
  resourceType: HubAuthResourceType
  resourceId: string
  action: HubAuthAction
  payloadHash: string
  /** Optional raw summary for audit trail (always redacted before persistence). */
  rawSummary?: string
}

export type HubSyncSecurityDenyCode =
  | 'tls_required_for_non_loopback'
  | 'credential_missing_or_invalid'
  | 'credential_expired'
  | 'credential_revoked'
  | 'device_not_registered'
  | 'device_revoked'
  | 'device_credential_mismatch'
  | 'cross_account_access_denied'
  | 'room_unauthorized'
  | 'account_unauthorized'
  | 'device_unauthorized'
  | 'tool_unauthorized'
  | 'attachment_unauthorized'
  | 'replay_nonce_reused'
  | 'replay_timestamp_skew'
  | 'replay_seq_regression'
  | 'rate_limit_exceeded'

export interface SyncSecurityAuditRecord {
  auditId: string
  envelopeId: string
  deviceId: string
  accountId: string
  sessionTokenId: string
  resourceType: HubAuthResourceType
  resourceId: string
  action: HubAuthAction
  decision: 'allow' | 'deny'
  denyCode?: HubSyncSecurityDenyCode
  redactedSummary?: string
  redactedSecretCount: number
  timestampMs: number
}

export interface OfflineMessageMutation {
  mutationId: string
  idempotencyKey: string
  conversationId: string
  messageId: string
  kind: 'edit' | 'retract'
  /** Message version observed by the offline client before mutating. */
  baseVersion: number
  nextText?: string
  actorId: string
  clientAtMs: number
}

export type OfflineConflictOutcome =
  | { status: 'applied'; nextVersion: number }
  | { status: 'deduplicated'; currentVersion: number }
  | { status: 'rejected_tombstoned'; reason: string }
  | { status: 'conflict_version_mismatch'; expectedBaseVersion: number; currentVersion: number; serverText: string }

/**
 * Storage-engine-agnostic repository contract (SQL/DB choice intentionally deferred).
 * Allows in-memory synthetic verification today and pluggable durable engines later.
 */
export interface HubEventStoreContract {
  appendEvent(event: HubEvent): Promise<{ hubSeq: HubSeq; deduplicated: boolean }>
  readEventsSince(request: SyncCursorRequest): Promise<SyncCursorResponse>
  getLatestHubSeq(): Promise<HubSeq>
}
