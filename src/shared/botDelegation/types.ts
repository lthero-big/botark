/**
 * Bot Friends Directory & Cross-Bot DM Delegation — Isolated Prototype Types (RHEA-619)
 *
 * Pure, isomorphic TypeScript contracts (zero Node/Electron/DOM dependencies).
 * Designed to align structurally with:
 * - RHEA-618 (`AdapterCapabilities` / `PlatformId`)
 * - RHEA-615 / RHEA-614 (Hub conversation/event/delegation contracts)
 * - RHEA-620 / RHEA-616 (BotDirectoryPanel & DelegationTraceCard view models)
 *
 * This prototype is strictly isolated and does not modify existing production
 * adapters, Dispatch MCP servers, Hub storage, or UI files.
 */

export type BotPlatformId =
  | 'meta-muse'
  | 'grok'
  | 'hark'
  | 'dot'
  | 'hermes'
  | 'antigravity'
  | 'cue'
  | 'ds-bot'
  | 'gemini'
  | 'gemini-web'
  | 'qwen'
  | 'doubao'
  | 'orca'
  | 'today'
  | 'custom-mcp'

export type BotOnlineStatus = 'online' | 'busy' | 'offline' | 'degraded' | 'error'

export type BotCapabilityTag =
  | 'search'
  | 'design'
  | 'coding'
  | 'analysis'
  | 'execution'
  | 'writing'
  | 'multimodal'
  | 'memory'
  | 'planning'

/**
 * How a target bot can legally receive cross-bot delegations without bypassing
 * vendor restrictions:
 * - `native_mcp`: Official MCP / tool-calling support (Streamable HTTP + OAuth/Bearer).
 * - `hub_bridge`: Official API / authorized BotArk adapter bridge (e.g. Grok RPC, Gemini API).
 * - `explicit_bridge_only`: Platform lacks native MCP; requires explicit user-approved bridge.
 * - `unsupported`: Cannot be legally delegated to; must fail closed with a clear degradation reason.
 */
export type BotTransportMode =
  | 'native_mcp'
  | 'hub_bridge'
  | 'explicit_bridge_only'
  | 'unsupported'

export type BotSessionPersistence = 'stateful' | 'stateless' | 'ephemeral'

/**
 * Lightweight capability summary consumed by the delegation router.
 * Structurally compatible with RHEA-618's AdapterCapabilities table.
 */
export interface BotCapabilityDeclaration {
  sessionPersistence: BotSessionPersistence
  supportsIsolatedSession: boolean
  supportsFollowUp: boolean
  supportsCancellation: boolean
  supportsStreaming: boolean
  supportsAttachments: boolean
  supportsNativeMcp: boolean
  transportMode: BotTransportMode
  degradationReason?: string
}

/**
 * Exact, unambiguous identity of a Bot friend.
 * Prevents collisions when multiple bots share the same display name across
 * different platforms, accounts, or workspaces.
 */
export interface BotIdentity {
  /** Stable Hub-scoped Bot ID (never reused across accounts). */
  botId: string
  displayName: string
  avatarUrl?: string
  platformId: BotPlatformId
  /** Platform account identifier (distinguishes same-name bots on two accounts). */
  accountId: string
  /** Human-readable account label (e.g. "work@example.com" or "personal-acct"). */
  accountLabel: string
  /** Optional provider-side agent/bot handle (e.g. Grok agentId, Muse bot handle). */
  remoteAgentId?: string
  /** Model or version identifier (e.g. "grok-3", "gemini-2.5-pro"). */
  modelVersion?: string
  /** Workspace / organization scope for cross-org policy checks. */
  workspaceId: string
}

export interface BotAccessRule {
  /** Master switch: whether this bot accepts incoming delegations at all. */
  acceptsDelegation: boolean
  /**
   * Caller IDs (`botId` or `user:<id>`) allowed to discover and delegate to this bot.
   * Empty array means nobody may discover/call it (fail-closed by default).
   */
  allowedCallers: readonly string[]
  /**
   * Optional explicit allowlist of caller workspaces. If omitted, only the bot's
   * own `workspaceId` is considered same-workspace; others require approval.
   */
  trustedWorkspaces?: readonly string[]
  /** Whether this bot is currently enabled in the user's directory. */
  enabled: boolean
}

export interface BotFriendProfile {
  identity: BotIdentity
  onlineStatus: BotOnlineStatus
  capabilityTags: readonly BotCapabilityTag[]
  capabilities: BotCapabilityDeclaration
  groups: readonly string[]
  access: BotAccessRule
}

/**
 * Safe public directory view returned to an authorized caller.
 * Never exposes full `allowedCallers` ACLs or credentials.
 */
export interface BotFriendPublicView {
  botId: string
  displayName: string
  /** Disambiguated label when another visible bot shares `displayName`. */
  disambiguatedName: string
  avatarUrl?: string
  platformId: BotPlatformId
  accountId: string
  accountLabel: string
  remoteAgentId?: string
  modelVersion?: string
  workspaceId: string
  onlineStatus: BotOnlineStatus
  capabilityTags: readonly BotCapabilityTag[]
  capabilities: BotCapabilityDeclaration
  groups: readonly string[]
  acceptsDelegation: boolean
}

export interface BotDiscoveryQuery {
  platformId?: BotPlatformId
  group?: string
  requiredTags?: readonly BotCapabilityTag[]
  onlyOnline?: boolean
  onlyDelegatable?: boolean
  searchText?: string
}

/* -------------------------------------------------------------------------- */
/* Origin Thread & Context Minimization                                       */
/* -------------------------------------------------------------------------- */

export interface OriginThreadRef {
  conversationId: string
  threadId: string
  originMessageId: string
  /** Whether the origin conversation is a DM or a group/boardroom. */
  conversationKind: 'dm' | 'group'
}

export interface DelegationContextSnippet {
  snippetId: string
  sourceMessageId: string
  authorLabel: string
  text: string
  /** Must be explicitly true; unapproved snippets are dropped fail-closed. */
  explicitlyAuthorized: boolean
}

export interface DelegationArtifactRef {
  artifactId: string
  name: string
  mimeType: string
  sizeBytes?: number
  explicitlyAuthorized: boolean
}

export interface DelegationContextPayload {
  /** Only the self-contained inquiry prompt for the target bot. */
  prompt: string
  /** Optional explicitly authorized context excerpts (never full DM history). */
  authorizedSnippets?: readonly DelegationContextSnippet[]
  /** Optional explicitly authorized artifact pointers (fetched by reference). */
  artifactRefs?: readonly DelegationArtifactRef[]
  /**
   * Safety tripwire: if a caller mistakenly passes full-history dump flags or
   * private transcript buffers, the guardrail rejects the request fail-closed.
   */
  includesFullHistory?: boolean
  /** Declares whether the prompt or snippets are marked sensitive by the caller. */
  containsSensitiveData?: boolean
}

/* -------------------------------------------------------------------------- */
/* Call Chain & Anti-Loop Protection                                          */
/* -------------------------------------------------------------------------- */

export interface DelegationChainContext {
  /** Root correlation ID shared across all hops of a single user inquiry. */
  rootCorrelationId: string
  /** Ordered list of botIds already visited in this chain (used for cycle detection). */
  visitedBotIds: readonly string[]
  /** Current recursion depth (0 = directly triggered by human/root bot). */
  depth: number
  /** Total delegation hops already consumed under this root correlation ID. */
  totalHops: number
  /** Total prompt characters already spent across this correlation chain. */
  spentChars: number
  /** Signatures (`targetBotId:promptHash`) already executed in this chain. */
  seenPromptSignatures: readonly string[]
}

export interface AntiLoopLimits {
  maxDepth: number
  maxTotalHops: number
  maxBudgetChars: number
  /** Rolling window rate limit per `(callerBotId -> targetBotId)` pair. */
  maxCallsPerPairPerWindow: number
  rateLimitWindowMs: number
}

/* -------------------------------------------------------------------------- */
/* Delegation Lifecycle, Request, Result & Parallel Fan-Out                   */
/* -------------------------------------------------------------------------- */

export type DelegationInitiation = 'user_explicit' | 'bot_autonomous'

export type DelegationMode = 'sync' | 'async'

export type DelegationStatus =
  | 'queued'
  | 'pending_approval'
  | 'running'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'cancelled'
  | 'denied'
  | 'rejected'

export type DelegationErrorCode =
  | 'target_not_found_or_unauthorized'
  | 'target_offline'
  | 'unsupported_transport'
  | 'bridge_consent_required'
  | 'idempotency_conflict'
  | 'private_history_forbidden'
  | 'secret_detected_in_payload'
  | 'loop_cycle_detected'
  | 'max_depth_exceeded'
  | 'max_hops_exceeded'
  | 'budget_exceeded'
  | 'duplicate_prompt_loop'
  | 'rate_limit_exceeded'
  | 'approval_required'
  | 'approval_denied'
  | 'approval_timeout'
  | 'retry_not_allowed'
  | 'parent_not_completed'
  | 'timeout'
  | 'cancelled'
  | 'provider_accepted_retry_unsafe'
  | 'provider_error'
  | 'follow_up_not_supported'
  | 'invalid_request'

export interface DelegationRequest {
  /** Client-supplied idempotency key. Re-submitting the same key never double-sends. */
  requestId: string
  callerBotId: string
  callerWorkspaceId: string
  targetBotId: string
  origin: OriginThreadRef
  initiation: DelegationInitiation
  mode?: DelegationMode
  /** Sync wait timeout in ms (defaults to orchestrator config). */
  timeoutMs?: number
  /** Optional parent AbortSignal for caller-initiated cancellation. */
  signal?: AbortSignal
  context: DelegationContextPayload
  /** Present when a bot initiates a nested delegation from inside an existing chain. */
  chain?: DelegationChainContext
  /** Explicit user consent for `explicit_bridge_only` platforms (must never be assumed). */
  explicitBridgeApproved?: boolean
  /** Optional automatic retry count for pre-acceptance transient failures (default 0). */
  maxAutoRetries?: number
}

export interface DelegationFollowUpRequest {
  /** Fresh idempotency key for the follow-up turn. */
  requestId: string
  /** Existing isolated delegation conversation to continue. */
  parentRequestId: string
  callerBotId: string
  callerWorkspaceId: string
  origin: OriginThreadRef
  initiation: DelegationInitiation
  mode?: DelegationMode
  timeoutMs?: number
  signal?: AbortSignal
  context: DelegationContextPayload
  explicitBridgeApproved?: boolean
}

export interface DelegationSourceAttribution {
  callerBotId: string
  targetBotId: string
  targetDisplayName: string
  targetPlatformId: BotPlatformId
  targetAccountLabel: string
  targetModelVersion?: string
  /** Explicitly separates bridged/untrusted replies from direct human messages. */
  trustLevel: 'verified_adapter' | 'explicit_bridge'
  /** Always false: BotArk never impersonates the target bot as a direct native reply. */
  impersonated: false
}

export interface DelegationRecord {
  requestId: string
  batchId?: string
  parentRequestId?: string
  turnIndex: number
  callerBotId: string
  targetBotId: string
  origin: OriginThreadRef
  /** Dedicated isolated conversation ID; never the origin DM or a public group chat. */
  delegationConversationId: string
  /** Provider-side session ID if the target adapter is stateful. */
  targetSessionId?: string
  status: DelegationStatus
  attempts: number
  /** True once the downstream adapter acknowledged receipt (guards against blind double-send). */
  providerAccepted: boolean
  createdAtMs: number
  updatedAtMs: number
  completedAtMs?: number
  latencyMs?: number
  /** Untrusted-framed summary safe to inject into caller bot context. */
  quotedForCaller?: string
  /** Expandable raw response text for human inspection in the origin thread. */
  rawResponse?: string
  errorCode?: DelegationErrorCode
  errorMessage?: string
  approvalId?: string
  /** True when human approval was required for this delegation before dispatch. */
  approvalRequired: boolean
  /** True when no approval was required OR the required approval was explicitly granted. */
  approvalGranted: boolean
  degradationNotice?: string
  attribution: DelegationSourceAttribution
  chain: DelegationChainContext
  /** Metadata only (never raw secrets). */
  contextSummary: {
    promptChars: number
    authorizedSnippetCount: number
    artifactRefCount: number
    redactedSecretsCount: number
  }
}

export interface DelegationResultEnvelope {
  requestId: string
  batchId?: string
  origin: OriginThreadRef
  delegationConversationId: string
  targetSessionId?: string
  status: DelegationStatus
  reusedFromIdempotency: boolean
  attempts: number
  latencyMs?: number
  rawResponse?: string
  quotedForCaller?: string
  errorCode?: DelegationErrorCode
  errorMessage?: string
  approvalId?: string
  /** True when human approval was required for this delegation before dispatch. */
  approvalRequired: boolean
  /** True when no approval was required OR the required approval was explicitly granted. */
  approvalGranted: boolean
  degradationNotice?: string
  attribution: DelegationSourceAttribution
}

export interface DelegationParallelTarget {
  requestId: string
  targetBotId: string
  /** Optional target-specific prompt override; defaults to shared prompt. */
  promptOverride?: string
  explicitBridgeApproved?: boolean
}

export interface DelegationParallelRequest {
  batchId: string
  callerBotId: string
  callerWorkspaceId: string
  origin: OriginThreadRef
  initiation: DelegationInitiation
  timeoutMs?: number
  signal?: AbortSignal
  sharedContext: DelegationContextPayload
  targets: readonly DelegationParallelTarget[]
  chain?: DelegationChainContext
  maxAutoRetries?: number
}

export type ParallelBatchStatus = 'completed' | 'partial_success' | 'failed' | 'cancelled' | 'pending_approval'

export interface DelegationParallelResult {
  batchId: string
  origin: OriginThreadRef
  status: ParallelBatchStatus
  totalTargets: number
  succeededCount: number
  failedCount: number
  pendingApprovalCount: number
  cancelledCount: number
  results: readonly DelegationResultEnvelope[]
}

/* -------------------------------------------------------------------------- */
/* Approvals & Audit Trail                                                    */
/* -------------------------------------------------------------------------- */

export type DelegationApprovalReason =
  | 'new_recipient'
  | 'cross_workspace'
  | 'sensitive_context'
  | 'autonomous_delegation'
  | 'explicit_bridge_required'
  | 'high_risk_payload'

export interface DelegationApprovalRecord {
  approvalId: string
  requestId: string
  callerBotId: string
  targetBotId: string
  targetDisplayName: string
  reasons: readonly DelegationApprovalReason[]
  redactedPromptPreview: string
  snippetCount: number
  artifactCount: number
  status: 'pending' | 'approved' | 'denied' | 'expired'
  createdAtMs: number
  resolvedAtMs?: number
}

export interface DelegationAuditRecord {
  auditId: string
  timestampMs: number
  requestId: string
  batchId?: string
  callerBotId: string
  targetBotId: string
  originConversationId: string
  originThreadId: string
  delegationConversationId?: string
  event:
    | 'delegation_requested'
    | 'idempotency_hit'
    | 'idempotency_conflict'
    | 'access_denied'
    | 'guardrail_blocked'
    | 'approval_requested'
    | 'approval_approved'
    | 'approval_denied'
    | 'dispatch_started'
    | 'dispatch_accepted'
    | 'dispatch_completed'
    | 'dispatch_failed'
    | 'dispatch_timed_out'
    | 'dispatch_cancelled'
    | 'dispatch_retried'
    | 'origin_delivered'
  status: DelegationStatus
  chainDepth: number
  totalHops: number
  redactedSummary: string
  errorCode?: DelegationErrorCode
}

/* -------------------------------------------------------------------------- */
/* Synthetic / Pluggable Adapter Transport Contract                           */
/* -------------------------------------------------------------------------- */

export interface AdapterDispatchInput {
  requestId: string
  attempt: number
  target: BotFriendProfile
  delegationConversationId: string
  existingSessionId?: string
  /** Strictly minimized prompt + authorized snippets (already validated/redacted). */
  prompt: string
  authorizedSnippets: readonly DelegationContextSnippet[]
  artifactRefs: readonly DelegationArtifactRef[]
  signal: AbortSignal
  /**
   * Must be called by the transport as soon as the downstream vendor accepts
   * the message so retries know not to blind-resend.
   */
  onAccepted: (sessionId?: string) => void
}

export interface AdapterDispatchOutput {
  text: string
  sessionId?: string
  /** Optional provider message ID for traceability. */
  providerMessageId?: string
}

export interface DelegationAdapterTransport {
  readonly transportId: string
  dispatch(input: AdapterDispatchInput): Promise<AdapterDispatchOutput>
}
