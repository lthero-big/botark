import type { MessageTextQuoteSelector, QuoteSelectionStatus } from './quoteSelection'
/**
 * Shared Hub Protocol & Domain Contracts (v1.1 — Post Adversarial & Mobile Review)
 *
 * Pure, runtime-agnostic TypeScript contracts shared across BotArk Hub server,
 * Electron main process, Web/Desktop renderer, and iOS/Android mobile clients.
 *
 * Zero dependencies on Node, DOM, Electron, or renderer stores so this module
 * compiles cleanly under both `tsconfig.node.json` and `tsconfig.web.json`.
 *
 * Authoritative alignment:
 * - Platform capabilities mirror `src/adapters/capabilities.ts` (PR #2 / RHEA-618)
 * - Security & tenant/account/actor/device/action/attachment semantics align with
 *   `tests/hub-security/` (PR #5 / RHEA-622) and `src/shared/mobileClient/` (PR #8 / RHEA-624)
 * - Frontend view models and delegation enums align with PR #1 (RHEA-619) and PR #7 (RHEA-620)
 */

/* -------------------------------------------------------------------------- */
/* Platform & Adapter Capability Primitives (Isomorphic to PR #2)             */
/* -------------------------------------------------------------------------- */

/**
 * Exact 14-platform union isomorphic to `PlatformId` in `src/adapters/types.ts`
 * and `MobilePlatformId` in `src/shared/mobileSync.ts`. Kept local to `src/shared/`
 * because `tsconfig.node.json` does not include `src/adapters/*`.
 */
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

export type ProviderSessionMode = 'stateful' | 'stateless' | 'ephemeral'
export type IsolatedDelegationMode = 'ephemeral-stateless' | 'fresh-session' | 'none'
export type AttachmentSupport = 'none' | 'images-only' | 'full'

/**
 * Isomorphic projection of PR #2 `AdapterCapabilities` (`src/adapters/capabilities.ts`)
 * needed by the Hub context compiler and cross-bot delegation guard.
 */
export interface AdapterCapabilitySnapshot {
  readonly platformId: HubPlatformId
  readonly sessionPersistence: ProviderSessionMode
  /** True only when the adapter returns a stable `sessionId` / `hermesSessionKey` usable for delta cursors. */
  readonly returnsStableSessionId: boolean
  /** Isolation level available for cross-bot delegation without polluting primary DM history. */
  readonly isolatedDelegation: IsolatedDelegationMode
  /** True when the platform rejects BotArk's multi-agent room frame & `[TOOL]` protocol (e.g. Hark). */
  readonly refusesRoomFrame: boolean
  readonly attachments: AttachmentSupport
  /** Transport property: native external MCP client capability (kept separate from `BotCapabilityTag`). */
  readonly mcpClientNative: boolean
}

/**
 * Source-verified baseline capability table aligned with PR #2 (`src/adapters/capabilities.ts`).
 * Ensures stateless REST platforms (`gemini`, `qwen`, `doubao`) and currently unstable-receipt
 * adapters (`grok`, `ds-bot`) never falsely enter `stateful_delta`, and `isolatedDelegation: 'none'`
 * platforms (`dot`, `cue`, `ds-bot`, `orca`, `today`) never silently pollute primary user threads.
 */
export const DEFAULT_PLATFORM_CAPABILITIES: Readonly<Record<HubPlatformId, AdapterCapabilitySnapshot>> =
  Object.freeze({
    'meta-muse': {
      platformId: 'meta-muse',
      sessionPersistence: 'stateful',
      returnsStableSessionId: true,
      isolatedDelegation: 'fresh-session',
      refusesRoomFrame: false,
      attachments: 'full',
      mcpClientNative: false
    },
    grok: {
      platformId: 'grok',
      sessionPersistence: 'stateful',
      returnsStableSessionId: false,
      isolatedDelegation: 'fresh-session',
      refusesRoomFrame: false,
      attachments: 'full',
      mcpClientNative: true
    },
    hark: {
      platformId: 'hark',
      sessionPersistence: 'stateful',
      returnsStableSessionId: true,
      isolatedDelegation: 'fresh-session',
      refusesRoomFrame: true,
      attachments: 'full',
      mcpClientNative: false
    },
    dot: {
      platformId: 'dot',
      sessionPersistence: 'stateful',
      returnsStableSessionId: true,
      isolatedDelegation: 'none',
      refusesRoomFrame: false,
      attachments: 'images-only',
      mcpClientNative: true
    },
    hermes: {
      platformId: 'hermes',
      sessionPersistence: 'stateful',
      returnsStableSessionId: true,
      isolatedDelegation: 'fresh-session',
      refusesRoomFrame: false,
      attachments: 'full',
      mcpClientNative: true
    },
    antigravity: {
      platformId: 'antigravity',
      sessionPersistence: 'stateful',
      returnsStableSessionId: true,
      isolatedDelegation: 'fresh-session',
      refusesRoomFrame: false,
      attachments: 'full',
      mcpClientNative: false
    },
    cue: {
      platformId: 'cue',
      sessionPersistence: 'stateful',
      returnsStableSessionId: false,
      isolatedDelegation: 'none',
      refusesRoomFrame: false,
      attachments: 'none',
      mcpClientNative: false
    },
    'ds-bot': {
      platformId: 'ds-bot',
      sessionPersistence: 'stateful',
      returnsStableSessionId: false,
      isolatedDelegation: 'none',
      refusesRoomFrame: false,
      attachments: 'full',
      mcpClientNative: false
    },
    gemini: {
      platformId: 'gemini',
      sessionPersistence: 'stateless',
      returnsStableSessionId: false,
      isolatedDelegation: 'ephemeral-stateless',
      refusesRoomFrame: false,
      attachments: 'full',
      mcpClientNative: false
    },
    'gemini-web': {
      platformId: 'gemini-web',
      sessionPersistence: 'stateful',
      returnsStableSessionId: true,
      isolatedDelegation: 'fresh-session',
      refusesRoomFrame: false,
      attachments: 'images-only',
      mcpClientNative: false
    },
    qwen: {
      platformId: 'qwen',
      sessionPersistence: 'stateless',
      returnsStableSessionId: false,
      isolatedDelegation: 'ephemeral-stateless',
      refusesRoomFrame: false,
      attachments: 'full',
      mcpClientNative: false
    },
    doubao: {
      platformId: 'doubao',
      sessionPersistence: 'stateless',
      returnsStableSessionId: false,
      isolatedDelegation: 'ephemeral-stateless',
      refusesRoomFrame: false,
      attachments: 'full',
      mcpClientNative: false
    },
    orca: {
      platformId: 'orca',
      sessionPersistence: 'stateful',
      returnsStableSessionId: false,
      isolatedDelegation: 'none',
      refusesRoomFrame: false,
      attachments: 'none',
      mcpClientNative: false
    },
    today: {
      platformId: 'today',
      sessionPersistence: 'ephemeral',
      returnsStableSessionId: false,
      isolatedDelegation: 'none',
      refusesRoomFrame: false,
      attachments: 'none',
      mcpClientNative: false
    }
  })

/**
 * Isomorphic to `supportsStatefulCursor(platformId)` in PR #2 (`src/adapters/capabilities.ts`).
 */
export function supportsStatefulCursorForCapability(cap: Pick<AdapterCapabilitySnapshot, 'sessionPersistence' | 'returnsStableSessionId'>): boolean {
  return cap.sessionPersistence === 'stateful' && cap.returnsStableSessionId
}

export function getDefaultPlatformCapabilities(platformId: HubPlatformId): AdapterCapabilitySnapshot {
  return DEFAULT_PLATFORM_CAPABILITIES[platformId]
}

/* -------------------------------------------------------------------------- */
/* Common Sequence, Principal & ACL Primitives                                */
/* -------------------------------------------------------------------------- */

/** Monotonic per-conversation sequence number (1-based). */
export type ConversationSeq = number

/** Global monotonic event sequence number issued by a Hub instance (1-based). */
export type HubSeq = number

export type HubPrincipalKind = 'human' | 'bot' | 'system'

export type VisibilityScope = 'all' | 'human_only' | 'allowlist' | 'denylist'

/**
 * Per-message, per-summary, per-memory, or per-artifact visibility ACL.
 * Fail-closed: unknown scopes deny bot access.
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
 * Unified conversation model (converged per review):
 * - `dm`: 2-party conversation (1 human + 1 bot, or 2 principals).
 * - `group`: multi-participant collaboration room.
 * - `delegation`: isolated, traceable sub-conversation created by cross-bot delegation.
 *
 * Boardroom / decision convergence is modeled as a toggleable mode (`boardroomMode` /
 * `activeDecisionDocId`) so any DM or Group can seamlessly evolve into decision convergence
 * without migrating an immutable `kind`.
 */
export type ConversationKind = 'dm' | 'group' | 'delegation'

export type ConversationStatus = 'active' | 'paused' | 'archived' | 'closed'

export interface ConversationGovernance {
  maxBotTurnsPerTrigger: number
  maxBotMessagesPerMinute: number
  allowBotHandoffs: boolean
  humanStopped: boolean
  isolateUntrustedBotPrompts: boolean
}

export interface Conversation {
  id: string
  tenantId: string
  accountId: string
  kind: ConversationKind
  /** Session surface layering (`rhea-680-collab-contract/v1`): defaults to `'internal_collab'` for `delegation`, else `'inbox'`. */
  surface?: 'inbox' | 'internal_collab'
  title: string
  topic?: string
  status: ConversationStatus
  /** Toggleable AI Boardroom mode for converging a versioned DecisionDocument. */
  boardroomMode?: boolean
  createdBy: string
  createdAtMs: number
  updatedAtMs: number
  lastSeq: ConversationSeq
  parentConversationId?: string
  branchFromMessageId?: string
  defaultVisibility: VisibilityAcl
  governance: ConversationGovernance
  pinnedMessageIds: readonly string[]
  activeDecisionDocId?: string
  linkedExternalTaskIds?: readonly string[]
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

/** Explicit history share tier selected by human when inviting a bot into an existing room (DEC-003 C). */
export type ParticipantJoinGrantMode = 'none' | 'brief_and_constraints' | 'recent_public_n'

export interface Participant {
  id: string
  conversationId: string
  principalKind: HubPrincipalKind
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
  /** Earliest sequence this participant is permitted to inspect (default: `joinedAtSeq`). */
  visibleFromSeq: ConversationSeq
  /** Explicit human-granted join sharing mode (default `'none'`). Never overrides `human_only` or `allowlist`. */
  joinGrantMode?: ParticipantJoinGrantMode
  /** When `joinGrantMode === 'recent_public_n'`, caps how many pre-join public messages are shared. */
  joinGrantRecentCount?: number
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
  /**
   * Display cache only: projection & compiler layers MUST clear `snippet` whenever
   * `targetMessageId` is retracted or invisible to the requesting principal/bot.
   */
  snippet?: string
  label?: string
}

export interface MessageReaction {
  emoji: string
  principalIds: readonly string[]
  updatedAtMs: number
}

/**
 * Two-tier deletion/redaction state (DEC-001 C):
 * - `retracted`: bot-invisible, cascades to clear `revisions[]` / `snippet` / invalidate summaries
 *   and forces stateful session rotation; optional local 24h encrypted undo.
 * - `purged`: physical erasure of content slot in `ErasableContentStore`, retaining only
 *   server-salted HMAC-SHA256 `auditHmac` + structural metadata.
 */
export interface MessageRedaction {
  deletedAtMs: number
  deletedBy: string
  mode: 'retracted' | 'tombstoned' | 'purged'
  /** Server-salted HMAC-SHA256 digest of the original payload retained strictly for audit integrity. */
  auditHash: string
  /** Optional local-only encrypted undo expiry (only valid when `mode === 'retracted'`). */
  undoExpiresAtMs?: number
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
  authorId: string
  authorDisplayName: string
  platformId?: HubPlatformId
  accountId?: string
  version: number
  /** Empty string when `redaction` is present. */
  text: string
  /** Indirection pointer into `ErasableContentStore` so append-only events never store raw body. */
  contentRef?: string
  /** Cleared on retraction/purge to prevent body residue. */
  revisions?: readonly MessageRevision[]
  references?: readonly MessageReference[]
  artifactIds?: readonly string[]
  reactions?: readonly MessageReaction[]
  pinned?: boolean
  visibility: VisibilityAcl
  tags?: readonly MessageTag[]
  constraintPriority?: ConstraintPriority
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
  tenantId: string
  accountId: string
  conversationId: string
  messageId?: string
  kind: ArtifactKind
  title: string
  mimeType?: string
  sizeBytes?: number
  sha256?: string
  storageMode: ArtifactStorageMode
  uriRef: string
  ownerDeviceId?: string
  /** Independent artifact ACL. */
  acl: VisibilityAcl
  /** Inherited parent message ACL; server auth requires BOTH `acl` AND `parentMessageAcl` to allow. */
  parentMessageAcl?: VisibilityAcl
  /** True if the parent message was retracted/purged (blocks download immediately). */
  parentMessageRetracted?: boolean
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
/* Incremental Event Stream, Opaque Cursors & Standalone Hub Sync             */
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
  | 'collab_run.updated'
  | 'collab_thread.updated'
  | 'decision.revision_created'
  | 'decision.approved'
  | 'external_task.synced'
  | 'session.revoked'

export interface HubEvent<TPayload = unknown> {
  eventId: string
  tenantId: string
  accountId: string
  hubSeq: HubSeq
  conversationId: string
  conversationSeq: ConversationSeq
  type: HubEventType
  actorKind: HubPrincipalKind
  actorId: string
  deviceId?: string
  /** Principal/bot visibility governing who may read this event from EventLogStore. */
  visibility: VisibilityAcl
  /** Optional erasable content slot reference (append-only event never holds raw erasable body). */
  contentRef?: string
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
  tenantId: string
  accountId: string
  principalId: string
  name: string
  kind: DeviceKind
  /** Device Ed25519 / ECDSA public key fingerprint verified on every signed request & refresh. */
  publicKeyFingerprint: string
  capabilities: readonly DeviceCapability[]
  exposedBotIds: readonly string[]
  online: boolean
  lastSeenAtMs: number
  pairedAtMs: number
  revokedAtMs?: number
}

/**
 * Principal- and scope-bound opaque sync cursor.
 * Prevents leaking hidden event volume across rooms/tenants via raw global sequence gaps.
 */
export interface OpaqueSyncCursor {
  /** Signed/HMAC-protected opaque token bound to `(tenantId, accountId, principalId, scopeHash)`. */
  token: string
  issuedAtMs: number
}

export interface SyncCursorRequest {
  /** Principal-bound opaque cursor (`null` for initial sync). */
  cursor: OpaqueSyncCursor | null
  conversationIds?: readonly string[]
  limit?: number
  includeRedactedAudit?: boolean
  /** Mobile/web light mode: omit heavy artifact inline payloads and return lazy URI refs only. */
  lightweightMedia?: boolean
}

export interface ConversationReadWatermark {
  conversationId: string
  principalId: string
  lastReadSeq: ConversationSeq
  lastDeliveredSeq: ConversationSeq
  unreadCount: number
  unreadMentionCount: number
  updatedAtMs: number
}

export interface LightweightConversationPreview {
  conversationId: string
  kind: ConversationKind
  surface?: 'inbox' | 'internal_collab'
  boardroomMode?: boolean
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
  nextCursor: OpaqueSyncCursor
  hasMore: boolean
  watermarks?: readonly ConversationReadWatermark[]
  requiresFullResync?: boolean
  resyncReason?: string
}

/* -------------------------------------------------------------------------- */
/* 4-Layer Context Isolation & Context Compiler Contracts                     */
/* -------------------------------------------------------------------------- */

export type RelaySessionKind = 'named' | 'main'

export interface BotConversationCursor {
  conversationId: string
  botId: string
  /** Highest CONTIGUOUSLY delivered main-channel sequence number (never skips evicted messages). */
  lastProcessedSeq: ConversationSeq
  lastProcessedMessageId?: string
  /** Independent cursors per isolated (`thread_only`) thread so thread turns never advance main seq. */
  threadCursors?: Readonly<Record<string, ConversationSeq>>
  providerSessionId?: string
  readonly sessionKind?: RelaySessionKind
  readonly providerSessionScope?: string
  providerSessionGeneration: number
  sessionMode: ProviderSessionMode
  briefVersionSeen?: number
  lastCompiledAtMs?: number
  /** Map of messageId -> version previously delivered to this bot's active session. */
  deliveredVersions?: Readonly<Record<string, number>>
  /** Layer-4 memory IDs already delivered to this stateful session (prevents per-turn replay). */
  deliveredMemoryIds?: readonly string[]
}

export type TraceableSummaryKind = 'summary' | 'constraint' | 'decision' | 'open_task' | 'dissent'

/**
 * Immutable-chunk traceable summary entry (DEC-002 C).
 * Strictly inherits ACL from its source messages so summaries never bypass Layer-2 isolation.
 */
export interface TraceableSummaryEntry {
  id: string
  conversationId: string
  kind: TraceableSummaryKind
  source: 'human' | 'bot'
  text: string
  sourceMessageIds: readonly string[]
  coveredSeqRange: readonly [ConversationSeq, ConversationSeq]
  /** Visibility ACL derived as intersection of source message ACLs. */
  visibility: VisibilityAcl
  /** True when explicitly marked shareable with newly joined bots under `brief_and_constraints`. */
  shareableOnJoin?: boolean
  /** True for finalized immutable historical chunks (never rewritten, preserving prompt cache). */
  immutableChunk?: boolean
  version: number
  humanVerified?: boolean
  humanCorrectionNote?: string
  supersededById?: string
  updatedAtMs: number
}

/**
 * Layer 4 cross-session memory reference (DEC-004).
 * Strictly isolated by conversation/room by default; carries explicit ACL, bot allowlist,
 * and optional single-use or expiry bounds.
 */
export interface LongTermMemoryRef {
  memoryId: string
  scope: 'conversation' | 'user_explicit_global'
  text: string
  sourceConversationId: string
  sourceMessageIds: readonly string[]
  visibility: VisibilityAcl
  /** Optional explicit per-bot allowlist further restricting which bots may read this memory. */
  allowedBotIds?: readonly string[]
  explicitlyAuthorized: boolean
  singleUse?: boolean
  expiresAtMs?: number
}

export interface ContextBudget {
  maxTokens: number
  maxChars: number
  reservedConstraintTokens: number
  maxRecentMessages: number
  maxMessageChars: number
  maxSummaryChars: number
}

/**
 * Authoritative exclusion reason codes (mapped 1:1 to PR #7 `ContextExcludedReason` in ADR-002).
 */
export type ContextExclusionReasonCode =
  | 'visibility_acl_denied'
  | 'summary_acl_denied'
  | 'summary_before_participant_join'
  | 'before_cursor_already_seen'
  | 'retracted_message'
  | 'thread_out_of_scope'
  | 'budget_evicted_to_summary'
  | 'system_or_internal_excluded'
  | 'before_participant_join'
  | 'cross_room_memory_blocked'
  | 'memory_already_delivered'
  | 'memory_expired'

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
  | 'retraction_notice'

export interface ContextInclusionEntry {
  messageId: string
  seq: ConversationSeq
  role: ContextInclusionRole
  bytes: number
  replayed: boolean
}

/** Structured turn output for stateless REST providers (Gemini / Qwen / Doubao) & prompt caching. */
export interface CompiledPromptTurn {
  role: 'system' | 'user' | 'assistant'
  content: string
  sourceMessageIds: readonly string[]
  cacheable?: boolean
}

export interface ContextCompileInput {
  conversation: Conversation
  targetBotId: string
  targetBotName: string
  participants: readonly Participant[]
  messages: readonly Message[]
  cursor: BotConversationCursor
  /** Optional explicit adapter capabilities (defaults to `DEFAULT_PLATFORM_CAPABILITIES[platformId]`). */
  adapterCapabilities?: AdapterCapabilitySnapshot
  summaries?: readonly TraceableSummaryEntry[]
  longTermMemories?: readonly LongTermMemoryRef[]
  thread?: Thread
  triggerMessageId?: string
  sessionRotated?: boolean
  budget?: Partial<ContextBudget>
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
  /** Structured system prompt / stable prefix for providers with native system role & prompt caching. */
  systemPrefix: string
  /** Structured multi-turn messages for stateless REST adapters (eliminating local history double-replay). */
  turns: readonly CompiledPromptTurn[]
  /**
   * When `true`, stateless REST adapters (Gemini / Qwen / Doubao) MUST bypass their own local
   * `getContents()` history replay because this compiler owns the full budgeted turn list.
   */
  bypassAdapterLocalHistory: boolean
  /** Flattened stable prefix string (matches `systemPrefix`). */
  stablePrefix: string
  dynamicSuffix: string
  compiledPrompt: string
  /** Non-security prompt-cache stability hint (FNV-1a). */
  prefixHash: string
  estimatedTokens: number
  totalBytes: number
  duplicateBytes: number
  duplicateRate: number
  includedIds: readonly string[]
  includedDetails: readonly ContextInclusionEntry[]
  excludedReasons: readonly ContextExclusionEntry[]
  preservedConstraintIds: readonly string[]
  droppedConstraintIds: readonly string[]
  /** Telemetry flag: true when human-binding constraints alone exceed `reservedConstraintTokens`. */
  constraintBudgetExceededWarning: boolean
  /** True when a previously delivered message was retracted and upstream stateful session must rotate. */
  requiresSessionRotation: boolean
  /** Message IDs that were previously delivered to this bot and have since been retracted/purged. */
  retractedDeliveredIds: readonly string[]
  nextCursor: BotConversationCursor
  layerStats: ContextLayerStats
}

/* -------------------------------------------------------------------------- */
/* Bot Friends Directory & Cross-Bot Private Delegation                       */
/* -------------------------------------------------------------------------- */

/**
 * Authoritative Bot capability tags (transport flag `mcp_native` removed and moved to
 * `AdapterCapabilitySnapshot.mcpClientNative`; aligned with PR #1 & PR #7 in ADR-002).
 */
export type BotCapabilityTag =
  | 'search'
  | 'design'
  | 'coding'
  | 'analysis'
  | 'execution'
  | 'reasoning'
  | 'writing'
  | 'multimodal'
  | 'planning'

export type BotOnlineStatus = 'online' | 'busy' | 'offline' | 'error'

export interface BotFriendVisibilityPolicy {
  allowedCallerBotIds: readonly string[]
  allowHumanDirect: boolean
  requireApprovalForNewCallers: boolean
}

export interface BotDirectoryEntry {
  botId: string
  tenantId: string
  displayName: string
  avatar?: string
  platformId: HubPlatformId
  accountId: string
  accountLabel: string
  model?: string
  modelVersion?: string
  onlineStatus: BotOnlineStatus
  capabilities: readonly BotCapabilityTag[]
  /** Verified adapter capabilities aligned with PR #2 (`src/adapters/capabilities.ts`). */
  adapterCapabilities: AdapterCapabilitySnapshot
  /** True only when this bot has zero write/external-side-effect tools (required for Scoped Lease). */
  isReadOnly: boolean
  groups: readonly string[]
  enabled: boolean
  acceptsDelegation: boolean
  sessionMode: ProviderSessionMode
  ownerDeviceId?: string
  visibilityPolicy: BotFriendVisibilityPolicy
}

export type DelegationMode = 'sync' | 'async' | 'parallel_compare'

/**
 * Authoritative DelegationStatus enum (mapped to PR #1 & PR #7 in ADR-002).
 */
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
  maxDepth: number
  maxTotalHops: number
  maxRoundsPerChain: number
  maxTokensPerRequest: number
  maxContextChars: number
  maxAttachments: number
  timeoutMs: number
}

export interface DelegationTraceHop {
  requestId: string
  callerBotId: string
  targetBotId: string
  /** SHA-256 task fingerprint (never 32-bit FNV). */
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
  explicitInstruction: string
  authorizedExcerptIds?: readonly string[]
  excerpts?: readonly DelegationContextExcerpt[]
  authorizedArtifactIds?: readonly string[]
  sensitivityLevel: DelegationSensitivityLevel
  /** Client claim only — guard MUST require server-verified human turn trigger to treat as true. */
  userExplicitlyRequested: boolean
}

/**
 * Scoped Trust Lease (DEC-103 C): replaces unbounded pair trust.
 * Valid ONLY for `(tenantId, accountId, callerBotId, targetBotId, conversationId)`,
 * instruction-only (0 excerpts, 0 artifacts), read-only target, TTL <= 7 days.
 */
export interface DelegationScopedLease {
  leaseId: string
  tenantId: string
  accountId: string
  callerBotId: string
  targetBotId: string
  conversationId: string
  instructionOnly: true
  readOnlyTargetOnly: true
  grantedBy: string
  grantedAtMs: number
  expiresAtMs: number
}

export interface DelegationRequest {
  requestId: string
  correlationId: string
  tenantId: string
  accountId: string
  parentRequestId?: string
  sourceConversationId: string
  sourceThreadId?: string
  sourceMessageId?: string
  callerKind: HubPrincipalKind
  callerBotId?: string
  /** Authenticated human principal ID when `callerKind === 'human'`. */
  callerPrincipalId?: string
  targetBotId: string
  mode: DelegationMode
  context: DelegationContextSlice
  /** Advisory client trace; Hub guard uses server-authoritative trace when present. */
  trace: readonly DelegationTraceHop[]
  roundNumber?: number
  /** Client may only TIGHTEN budget relative to server ceiling (`Math.min`). */
  budget?: Partial<DelegationBudget>
  /** Must be true + human-approved to invoke a target whose `isolatedDelegation === 'none'`. */
  allowPrimaryThreadPollution?: boolean
  createdAtMs: number
}

export interface DelegationProvenance {
  attributedToBotId: string
  attributedDisplayName: string
  attributedPlatformId: HubPlatformId
  attributedAccountLabel: string
  impersonationForbidden: true
  verifiedAtMs: number
}

export interface DelegationResponse {
  requestId: string
  correlationId: string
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
  | 'target_lacks_isolated_delegation'
  | 'self_delegation_forbidden'
  | 'cycle_detected'
  | 'duplicate_hop_in_chain'
  | 'max_depth_exceeded'
  | 'max_hops_exceeded'
  | 'max_rounds_exceeded'
  | 'token_budget_exceeded'
  | 'artifact_acl_denied'
  | 'idempotency_conflict'
  | 'invalid_request'

export interface DelegationAuditRecord {
  auditId: string
  tenantId: string
  accountId: string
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
  droppedArtifactCount: number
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
  sourceCitations: readonly MessageReference[]
  dissents: readonly DecisionDissentRecord[]
  /** SHA-256 content digest binding approval to this exact immutable revision. */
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
 * Dual-key ExternalTaskRef (DEC-104 C):
 * - `createIdempotencyKey`: fixed `create:${decisionDocumentId}:${externalProjectId}` (prevents duplicate issue creation)
 * - `latestAmendIdempotencyKey`: `amend:${externalTaskId}:rev${submittedRevision}` (tracks amendments on open issues)
 * - `followUpOfExternalTaskId`: set when original issue is already `done`/`cancelled` and user confirms a follow-up issue.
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
  /** Fixed creation idempotency key: `create:${decisionDocumentId}:${externalProjectId}`. */
  createIdempotencyKey: string
  /** Amendment idempotency key for post-submission revisions: `amend:${externalTaskId}:rev${n}`. */
  latestAmendIdempotencyKey?: string
  /** Linked predecessor externalTaskId if spawned as a follow-up after a closed issue. */
  followUpOfExternalTaskId?: string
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
/* Hub Sync Security, Pairing/Refresh, Trust Boundaries & Minimal Storage     */
/* -------------------------------------------------------------------------- */

export type HubTrustZone =
  | 'client_device'
  | 'hub_core'
  | 'desktop_bridge_node'
  | 'third_party_provider'

export interface HubTransportContext {
  isTls: boolean
  isLoopback: boolean
  tlsVersion?: '1.2' | '1.3'
  clientCertFingerprint?: string
  /** Source IP / connection key used for pre-authentication rate limiting. */
  clientIp?: string
}

export type HubAuthResourceType = 'room' | 'account' | 'device' | 'tool' | 'attachment'
export type HubAuthAction = 'read' | 'write' | 'execute' | 'sync'

/**
 * 2D Resource × Action permission entry (RHEA-621 #2 + PR #5).
 * For `tool`, `boundAgentId` enforces joint `agent + tool` authorization.
 */
export interface HubResourcePermission {
  resourceType: HubAuthResourceType
  resourceId: string
  allowedActions: readonly HubAuthAction[]
  /** Required when `resourceType === 'tool'` to prevent unbound cross-agent tool calls. */
  boundAgentId?: string
}

export interface HubSessionScopes {
  tenantId: string
  allowedConversationIds: readonly string[]
  allowedAccountIds: readonly string[]
  allowedDeviceIds: readonly string[]
  /** Joint `agentId:toolName` allowlist (e.g. `bot_grok_work:delegate_task`). */
  allowedAgentTools: readonly string[]
  allowedArtifactIds: readonly string[]
  /** Allowed actions for this session (e.g. read-only mobile observer gets `['read', 'sync']`). */
  allowedActions: readonly HubAuthAction[]
  /** Optional fine-grained per-resource action overrides (intersection with `allowedActions`). */
  resourcePermissions?: readonly HubResourcePermission[]
}

export interface ShortLivedSessionCredential {
  sessionTokenId: string
  refreshTokenId: string
  tenantId: string
  accountId: string
  principalId: string
  deviceId: string
  /** Bound to `RegisteredDevice.publicKeyFingerprint`. */
  publicKeyFingerprint: string
  issuedAtMs: number
  expiresAtMs: number
  rotatedFromTokenId?: string
  revokedAtMs?: number
  scopes: HubSessionScopes
}

/** One-time device pairing ticket (PR #5). */
export interface PairingTicket {
  ticketId: string
  tenantId: string
  accountId: string
  principalId: string
  issuedAtMs: number
  expiresAtMs: number
  consumedAtMs?: number
  consumedByDeviceId?: string
}

/** Refresh token record with rotation, reuse detection, and 10-15s weak-network grace window (RHEA-621 #3). */
export interface RefreshTokenRecord {
  refreshTokenId: string
  tenantId: string
  accountId: string
  principalId: string
  deviceId: string
  publicKeyFingerprint: string
  issuedAtMs: number
  expiresAtMs: number
  rotatedAtMs?: number
  /** Same-device PoP idempotent retry grace window (`rotatedAtMs + 10..15s`) for flaky mobile networks. */
  graceUntilMs?: number
  replacedByRefreshTokenId?: string
  cachedRotatedSessionTokenId?: string
  /** Cached expiry of the already-rotated short-lived session returned verbatim during grace replay. */
  cachedRotatedSessionExpiresAtMs?: number
  revokedAtMs?: number
}

/** Sliding-window sequence state (64-wide) supporting out-of-order concurrent mobile HTTP/2 requests. */
export interface ReplaySequenceWindow {
  highestSeq: number
  seenInWindow: ReadonlySet<number>
}

/**
 * Cryptographically authenticated sync/RPC envelope.
 * Free-text `rawSummary` is intentionally omitted to enforce whitelist-only structured auditing.
 */
export interface SignedSyncEnvelope {
  envelopeId: string
  tenantId: string
  accountId: string
  sessionTokenId: string
  deviceId: string
  publicKeyFingerprint: string
  nonce: string
  clientSeq: number
  sentAtMs: number
  resourceType: HubAuthResourceType
  resourceId: string
  action: HubAuthAction
  /** Required when `resourceType === 'tool'` for joint `agent + tool` authorization. */
  agentId?: string
  /** SHA-256 hex hash of canonical payload body. */
  payloadHash: string
  /** Optional raw payload body; when provided, gate verifies `sha256Hex(payloadBody) === payloadHash`. */
  payloadBody?: string
  /** HMAC-SHA256 or Ed25519 signature over canonical envelope fields + `payloadHash`. */
  signature: string
}

/**
 * Authoritative Hub sync security error codes (aligned with PR #5 & PR #8 in ADR-002).
 */
export type HubSyncSecurityDenyCode =
  | 'tls_required_for_non_loopback'
  | 'tls_version_unsupported'
  | 'credential_missing_or_invalid'
  | 'credential_ttl_exceeded'
  | 'credential_expired'
  | 'credential_revoked'
  | 'device_not_registered'
  | 'device_revoked'
  | 'device_credential_mismatch'
  | 'device_key_fingerprint_mismatch'
  | 'envelope_signature_invalid'
  | 'payload_hash_mismatch'
  | 'cross_tenant_or_account_denied'
  | 'room_unauthorized'
  | 'room_membership_revoked'
  | 'account_unauthorized'
  | 'device_unauthorized'
  | 'tool_unauthorized'
  | 'attachment_unauthorized'
  | 'attachment_parent_inaccessible'
  | 'action_unauthorized'
  | 'replay_nonce_reused'
  | 'replay_timestamp_skew'
  | 'replay_seq_duplicate'
  | 'replay_seq_out_of_window'
  | 'rate_limit_exceeded'
  | 'pairing_ticket_invalid_or_expired'
  | 'pairing_ticket_already_used'
  | 'refresh_token_invalid_or_expired'
  | 'refresh_token_reused'

/**
 * External client-facing error code (hides internal device/credential existence to block enumeration oracles).
 */
export type PublicSyncErrorCode =
  | 'authentication_failed'
  | 'credential_expired'
  | 'device_revoked'
  | 'forbidden'
  | 'replay_rejected'
  | 'rate_limit_exceeded'
  | 'tls_required'
  | 'refresh_token_reused'

/**
 * Strictly whitelisted structured audit record (PR #5 compliant: zero free-text `rawSummary`).
 */
export interface SyncSecurityAuditRecord {
  auditId: string
  envelopeId: string
  tenantId: string
  accountId: string
  deviceId: string
  principalId?: string
  /** Truncated SHA-256 hash of `sessionTokenId` (never stores raw bearer token). */
  sessionTokenHashPrefix: string
  resourceType: HubAuthResourceType
  resourceId: string
  action: HubAuthAction
  decision: 'allow' | 'deny'
  httpStatus: 200 | 401 | 403 | 429
  publicErrorCode?: PublicSyncErrorCode
  denyCode?: HubSyncSecurityDenyCode
  timestampMs: number
}

export interface DeviceRevocationEffect {
  deviceId: string
  revokedAtMs: number
  revokedCredentialIds: readonly string[]
  revokedRefreshTokenIds: readonly string[]
  /** Broadcast event instructing all gateways to drop WSS/SSE streams for this device immediately. */
  sessionRevokedEvent: HubEvent<{
    deviceId: string
    revokedAtMs: number
    terminateStreams: 'all_wss_and_sse'
    abortDesktopBridgeRuns: true
  }>
}

export interface OfflineMessageMutation {
  mutationId: string
  idempotencyKey: string
  tenantId: string
  conversationId: string
  messageId: string
  kind: 'edit' | 'retract'
  baseVersion: number
  nextText?: string
  actorId: string
  actorRole: ParticipantRole
  /** Server-verified flag indicating whether `actorId` currently has read access to this message. */
  actorStillCanRead: boolean
  clientAtMs: number
}

export type OfflineConflictOutcome =
  | { status: 'applied'; nextVersion: number }
  | { status: 'deduplicated'; currentVersion: number }
  | { status: 'rejected_target_mismatch'; reason: string }
  | { status: 'rejected_unauthorized'; reason: string }
  | { status: 'rejected_tombstoned'; reason: string }
  | {
      status: 'conflict_version_mismatch'
      expectedBaseVersion: number
      currentVersion: number
      /** Included ONLY when `actorStillCanRead === true`; omitted otherwise to prevent post-revocation leakage. */
      serverText?: string
      serverTextRedacted: boolean
    }

/* -------------------------------------------------------------------------- */
/* Three Minimal Storage Abstractions (DEC-105 C — SQL/DB Choice Deferred)    */
/* -------------------------------------------------------------------------- */

export interface SyncPrincipalContext {
  tenantId: string
  accountId: string
  principalId: string
  deviceId: string
  activeConversationIds: ReadonlySet<string>
}

/** 1. Append-only event metadata log with principal-level pushdown filtering & opaque cursors. */
export interface EventLogStore {
  appendEvent(event: HubEvent): Promise<{ hubSeq: HubSeq; deduplicated: boolean }>
  readEventsForPrincipal(
    principal: SyncPrincipalContext,
    request: SyncCursorRequest
  ): Promise<SyncCursorResponse>
  getLatestHubSeq(tenantId: string): Promise<HubSeq>
}

/** 2. Physically erasable content slot store (enables true physical erasure alongside append-only event logs). */
export interface ErasableContentStore {
  putContent(contentRef: string, encryptedPayload: Uint8Array): Promise<void>
  getContent(contentRef: string): Promise<Uint8Array | null>
  eraseContent(contentRef: string): Promise<boolean>
}

/** 3. Atomic durable security state store (ensures revocations, replay windows & tickets survive restarts). */
export interface SecurityStateStore {
  getDevice(deviceId: string): Promise<RegisteredDevice | null>
  saveDevice(device: RegisteredDevice): Promise<void>
  consumePairingTicket(ticketId: string, deviceId: string, nowMs: number): Promise<PairingTicket | null>
  getRefreshToken(refreshTokenId: string): Promise<RefreshTokenRecord | null>
  saveRefreshToken(record: RefreshTokenRecord): Promise<void>
  recordNonceIfFresh(deviceId: string, nonce: string, expiresAtMs: number): Promise<boolean>
  getReplayWindow(deviceId: string): Promise<ReplaySequenceWindow>
  saveReplayWindow(deviceId: string, window: ReplaySequenceWindow): Promise<void>
}

/* -------------------------------------------------------------------------- */
/* Cross-Platform Multi-Hub Configuration & (hubId, accountId) Isolation      */
/* Language-agnostic JSON-serializable wire contracts (reusable by Rust Hub)  */
/* -------------------------------------------------------------------------- */

export type HubClientPlatform = 'windows' | 'macos' | 'linux' | 'android' | 'ios' | 'web'

export type HubProfileKind = 'standalone_hub' | 'legacy_lan'

export type HubConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'degraded'
  | 'offline'
  | 'revoked'
  | 'incompatible'

export type HubPairingImportSource = 'manual' | 'qr_scan' | 'trusted_bundle'

export interface WebBrowserSecurityNotice {
  readonly tlsManagedByBrowser: true
  readonly corsRequiredOnHub: true
  readonly hardwareKeystoreAvailable: false
  readonly warnings: readonly string[]
}

export type HubTransportCapability =
  | 'http'
  | 'https'
  | 'ws'
  | 'wss'
  | 'bearer_header_auth'
  | 'ws_ticket_auth'

export const WORKSPACE_CONTACTS_CAPABILITY = 'workspace-contacts/1' as const

export type WorkspaceContactAction = 'DIRECTORY' | 'MESSAGE' | 'GROUP' | 'DELEGATE'

/**
 * Authoritative Hub handshake metadata returned on `/api/hub/v1/health`, `/api/hub/v1/handshake`, or WS open.
 * Pure JSON object so future Rust Hub and all TS/Kotlin/Swift/Web clients share one contract.
 */
export interface HubHandshakeInfo {
  readonly hubId: string
  readonly hubVersion: string
  readonly protocolVersion: string
  readonly supportedProtocolVersions: readonly string[]
  readonly minClientVersion: string
  readonly recommendedClientVersion?: string
  readonly readOnlyDegradedSupported: boolean
  readonly capabilities?: readonly string[]
  readonly supportedTransports?: readonly HubTransportCapability[]
  readonly wsPath?: string
  readonly serverTimeMs?: number
  /** Controlled public origin configured on Hub (`BOTARK_HUB_PUBLIC_ORIGIN`), or null when unset. */
  readonly publicOrigin?: string | null
}

/**
 * Canonical 4-tuple Bot routing identity `(hubId, providerId, accountId, botId)`.
 * All directory, group `@`, and cross-bot delegation routes MUST address bots by this tuple
 * and NEVER match or merge by displayName.
 */
export interface BotRouteTuple {
  readonly hubId: string
  readonly providerId: HubPlatformId
  readonly accountId: string
  readonly botId: string
}

export function formatBotRouteKey(tuple: BotRouteTuple): string {
  const parts = [tuple.hubId, tuple.providerId, tuple.accountId, tuple.botId].map((p) => p.trim())
  if (parts.some((p) => !p || p.includes('::'))) {
    throw new Error('Invalid BotRouteTuple: all four segments (hubId, providerId, accountId, botId) must be non-empty and must not contain "::".')
  }
  return parts.join('::')
}

/** Canonical collaboration mode aligned with PR #15 / PR #16 (`'isolated'` accepted as input alias). */
export type AccountCollaborationMode = 'shared_workspace' | 'isolated_account'
export type AccountCollaborationModeInput = AccountCollaborationMode | 'isolated'

export interface HubAccountCollaborationPolicy {
  readonly hubId: string
  readonly tenantId: string
  readonly accountId: string
  readonly accountAlias: string
  readonly providerId: HubPlatformId
  readonly ownerId: string
  readonly collaborationMode: AccountCollaborationMode
  readonly workspaceMode: AccountCollaborationMode
  readonly workspaceId?: string
  readonly revision: string
  readonly denied: readonly WorkspaceContactAction[]
  readonly updatedAtMs: number
}

export interface WorkspaceContactGrant {
  readonly source: BotRouteTuple
  readonly target: BotRouteTuple
  readonly workspace: string
  readonly actions: readonly WorkspaceContactAction[]
  readonly grantId: string
  readonly expiresAtMs: number
  readonly botDisplayName: string
  readonly sourceName: string
  readonly sourceRevision: string
  readonly targetRevision: string
}

export type BotExecutionLocality = 'cloud_bot' | 'desktop_local_node'

export type ExecutionNodeOnlineStatus = 'online' | 'offline' | 'degraded'

export interface HubExecutionNodeStatus {
  readonly hubId: string
  readonly tenantId: string
  readonly nodeId: string
  readonly accountId: string
  readonly ownerId: string
  readonly displayName: string
  readonly platform: 'mac' | 'windows' | 'linux'
  readonly status: ExecutionNodeOnlineStatus
  readonly catalogBotKeys?: readonly string[]
  readonly exposedBotKeys: readonly string[]
  readonly directDmBotKeys?: readonly string[]
  readonly mainSessionDirectDmBotKeys?: readonly string[]
  readonly lastHeartbeatAtMs: number
  readonly offlineReason?: string
  readonly relayMediaCapabilities?: {
    readonly version: number
    readonly supportsInboundAttachments: boolean
    readonly allowedInboundMimes: string[]
    readonly maxInboundBytesPerFile: number
    readonly maxInboundFilesPerRun: number
    readonly supportsOutboundArtifacts: boolean
    readonly allowedOutboundMimes: string[]
    readonly maxOutboundBytesPerFile: number
    readonly maxOutboundArtifactsPerRun: number
    readonly perBotOverrides?: Record<
      string,
      {
        readonly supportsInboundAttachments?: boolean
        readonly allowedInboundMimes?: string[]
        readonly maxInboundBytesPerFile?: number
        readonly maxInboundFilesPerRun?: number
        readonly supportsOutboundArtifacts?: boolean
        readonly allowedOutboundMimes?: string[]
        readonly maxOutboundBytesPerFile?: number
        readonly maxOutboundArtifactsPerRun?: number
      }
    >
  }
}

export interface HubBotDirectoryItem {
  readonly connectorState?: 'ready' | 'login_required' | 'auth_expired' | 'error' | 'unknown'
  readonly executionCapability?: 'cloud_direct' | 'private_gateway' | 'remote_isolated_relay' | 'catalog_only_manual_bridge'
  readonly directDmCapability?: 'cloud_direct' | 'private_gateway' | 'remote_isolated_relay' | 'catalog_only_manual_bridge'
  readonly mainSessionDirectDmAuthorized?: boolean
  readonly mainSessionAuthVersion?: number
  readonly isolatedFreshSessionSupported?: boolean
  readonly nodeDisplayName?: string
  readonly effectiveLocality?: string
  readonly visibilityScope?: 'owner_only' | 'shared_workspace'
  readonly tombstonedAtMs?: number | null
  readonly availability?: import('./botAvailability').BotAvailabilityResolution
  readonly route: BotRouteTuple
  readonly routeKey: string
  readonly tenantId: string
  readonly displayName: string
  readonly accountAlias: string
  readonly providerId: HubPlatformId
  readonly collaborationMode: AccountCollaborationMode
  readonly workspaceId?: string
  readonly locality: BotExecutionLocality
  readonly executionNodeId?: string
  readonly onlineStatus: BotOnlineStatus
  readonly capabilities: readonly BotCapabilityTag[]
  readonly acceptsDelegation: boolean
  readonly enabled: boolean
  readonly disambiguationLabel: string
  readonly avatar?: {
    readonly kind: string
    readonly value: string
    readonly color?: string
  }
  readonly role?: string
  readonly groupId?: string
  readonly configVersion?: number
}

/**
 * Unified cross-platform Hub profile contract shared by PC (Windows/macOS/Linux),
 * Android, iOS, and Web clients. Never hardcodes a default host or single desktop.
 */
export interface HubProfile {
  readonly hubId: string
  readonly displayName: string
  readonly kind: HubProfileKind
  readonly endpointUrl: string
  readonly domain: string
  readonly allowIsolatedLoopback?: boolean
  /** Legacy LAN bridge is disabled by default and requires explicit user high-risk opt-in. */
  readonly legacyLanOptInConfirmed?: boolean
  readonly pairingSource?: HubPairingImportSource
  readonly trustedCertPinSha256?: string
  readonly protocolVersion?: string
  readonly minClientVersion?: string
  readonly latencyMs?: number
  readonly connectionState: HubConnectionState
  readonly lastConnectedAtMs?: number
  readonly lastErrorCode?: string
  readonly lastErrorMessage?: string
  readonly activeAccountId?: string
  /** Independent per-Hub device identity; never reused across different Hubs. */
  readonly deviceId?: string
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

/** Strict `(hubId, accountId)` isolation namespace key for local cache, outbox, cursors, and credentials. */
export type HubAccountNamespaceKey = `${string}::${string}`

export function makeHubAccountNamespace(hubId: string, accountId: string): HubAccountNamespaceKey {
  const normalizedHubId = hubId.trim()
  const normalizedAccountId = accountId.trim()
  if (!normalizedHubId || !normalizedAccountId) {
    throw new Error('Both hubId and accountId are required to construct an isolated HubAccountNamespaceKey.')
  }
  if (normalizedHubId.includes('::') || normalizedAccountId.includes('::')) {
    throw new Error('hubId and accountId must not contain the namespace delimiter "::".')
  }
  return `${normalizedHubId}::${normalizedAccountId}`
}

export interface HubProfileSwitchWarning {
  readonly previousHubId: string
  readonly previousAccountId: string
  readonly pendingOutboxCount: number
  readonly unsyncedConversationCount: number
  readonly dirtyCursorCount: number
  readonly hasUnsyncedData: boolean
  readonly migrationBlockedPolicy: 'strict_no_auto_migration'
  readonly warningMessage: string
}

export interface HubConnectionTestResult {
  readonly ok: boolean
  readonly hubId?: string
  readonly domain?: string
  readonly protocolVersion?: string
  readonly minClientVersion?: string
  readonly latencyMs?: number
  readonly enforcedMinTlsVersion?: 'TLSv1.3' | 'loopback_cleartext' | 'legacy_lan_high_risk'
  readonly browserSecurityNotice?: WebBrowserSecurityNotice
  readonly errorCode?: string
  readonly errorMessage?: string
}

/* -------------------------------------------------------------------------- */
/* Mobile Auto-Update Manifest & Hub Compatibility Handshake Contracts        */
/* Reuses GitHub Releases (.github/workflows/release.yml + updateCheck.ts)    */
/* -------------------------------------------------------------------------- */

export const EXPECTED_ANDROID_APPLICATION_ID = 'com.qybaihe.botark' as const

export type MobileReleaseChannel = 'stable' | 'beta'
export type MobileUpdatePlatform = 'android' | 'ios'

export interface AndroidApkArtifactManifest {
  readonly assetName: string
  readonly downloadUrl: string
  /** Lowercase 64-char hex SHA-256 of the signed release APK bytes. */
  readonly sha256: string
  readonly sizeBytes: number
  readonly applicationId: string
  readonly versionCode: number
  /** Stable upload/release signing certificate SHA-256 fingerprint (64 hex chars or colon-separated). */
  readonly signingCertSha256: string
  /** X.509 subject DN of the signing certificate (MUST NOT contain `CN=Android Debug`). */
  readonly signingCertSubject: string
  readonly debuggable?: boolean
}

export interface IosDistributionManifest {
  readonly distributionChannel: 'app_store' | 'testflight'
  readonly installUrl: string
  readonly bundleId: string
  /** iOS never performs silent self-updates; always redirects to allowed Apple distribution channels. */
  readonly supportsSilentSelfUpdate: false
}

/**
 * Language-agnostic `mobile-release.json` manifest attached alongside desktop/APK
 * artifacts on GitHub Releases.
 */
export interface MobileReleaseManifest {
  readonly schemaVersion: 1
  readonly version: string
  readonly channel: MobileReleaseChannel
  readonly draft: boolean
  readonly prerelease: boolean
  readonly publishedAt: string
  readonly releaseNotes: string
  readonly hubProtocolVersion: string
  readonly minClientVersion?: string
  readonly android?: AndroidApkArtifactManifest
  readonly ios?: IosDistributionManifest
}

export type HubCompatibilityMode = 'full' | 'read_only_degraded' | 'upgrade_required_blocked'

export interface HubCompatibilityVerdict {
  readonly compatible: boolean
  readonly mode: HubCompatibilityMode
  readonly currentClientVersion: string
  readonly requiredMinClientVersion: string
  readonly hubProtocolVersion: string
  readonly upgradeRequired: boolean
  readonly reasonCode: 'ok' | 'client_version_below_hub_minimum' | 'protocol_version_unsupported'
  readonly userMessage: string
  /** Hard invariant: incompatibility/degradation MUST NEVER purge local user cache or offline outbox. */
  readonly preserveLocalData: true
  readonly preserveOfflineOutbox: true
  readonly preservedOutboxCount: number
  readonly preservedCacheEntries: number
}

/* -------------------------------------------------------------------------- */
/* RHEA-736: Message Permalink, Context Pagination & Cross-Conversation Refs  */
/* Contract ID: rhea-736-message-permalink-and-cross-ref/v1                   */
/* -------------------------------------------------------------------------- */

/** Structural wire fields shared with HubMessageView. Each reference has its own ACL result. */
export interface HubMessage {
  readonly conversationId: string
  readonly messageId: string
  readonly version: number
  readonly text: string
  readonly status: 'active' | 'deleted'
  readonly references?: readonly HubMessageReference[]
}

export interface HubMessageReference {
  readonly selection?: MessageTextQuoteSelector | { exact: null; prefix: null; suffix: null } | null
  readonly selectionStatus?: QuoteSelectionStatus
  readonly resolvedSelection?: MessageTextQuoteSelector | null
  readonly sourceHubId: string
  readonly sourceConversationId: string
  readonly sourceMessageId: string
  readonly sourceAttachmentIds?: readonly string[]
}

export interface ResolvedReferenceAttachment {
  readonly attachmentId: string
  readonly name: string
  readonly mimeType: string
  readonly sniffedMimeType?: string
  readonly sizeBytes: number
  readonly sha256?: string
  readonly width?: number
  readonly height?: number
  readonly status: 'bound' | string
  readonly fetchPath: string
}

export interface ResolvedMessageReferencePreview {
  readonly selectionStatus?: QuoteSelectionStatus
  readonly resolvedSelection?: MessageTextQuoteSelector | null
  readonly hubId: string
  readonly conversationId: string
  readonly conversationTitle: string
  readonly conversationKind: ConversationKind | string
  readonly messageId: string
  readonly seq: number
  readonly authorId: string
  readonly authorKind: 'human' | 'bot' | string
  readonly authorDisplayName?: string
  readonly createdAtMs: number
  readonly textPreview: string
  readonly hasMoreText: boolean
  readonly permalink?: string | null
  readonly attachments: readonly ResolvedReferenceAttachment[]
}

export type ResolvedMessageReferenceItem =
  | {
      readonly ref: HubMessageReference
      readonly status: 'resolved'
      readonly reasonCode: 'OK' | string
      readonly preview: ResolvedMessageReferencePreview
    }
  | {
      readonly ref: HubMessageReference
      readonly status: 'deleted'
      readonly reasonCode: 'SOURCE_MESSAGE_DELETED' | string
      readonly deletedAtMs?: number | null
      readonly textPreview: null
      readonly attachments: readonly []
    }
  | {
      readonly ref: HubMessageReference
      readonly status: 'unavailable'
      readonly reasonCode: 'MESSAGE_UNAVAILABLE' | string
    }
  | {
      readonly ref: HubMessageReference
      readonly status: 'cross_hub'
      readonly reasonCode: 'CROSS_HUB_UNRESOLVED' | string
    }

export interface MessageContextWindow {
  readonly beforeRequested: number
  readonly afterRequested: number
  readonly firstSeq: number | null
  readonly lastSeq: number | null
  readonly hasBefore: boolean
  readonly hasAfter: boolean
  readonly beforeCursor: string | null
  readonly afterCursor: string | null
  readonly latestVisibleSeq: number
}

export interface ConversationMessagesPagination {
  readonly limit: number
  readonly firstSeq: number | null
  readonly lastSeq: number | null
  readonly hasBefore: boolean
  readonly hasAfter: boolean
  readonly beforeCursor: string | null
  readonly afterCursor: string | null
  readonly latestVisibleSeq: number
}
