import type { ConnectionStatus, PlatformId } from '@adapters/types'

/**
 * Pure frontend view-model types for the BotArk Hub UI components.
 *
 * Intentionally decoupled from `botStore`, `roomStore`, and backend transport
 * modules so components can render and test standalone in Stage 1, while
 * keeping enum names and values 1:1 aligned with `src/shared/hub/types.ts`
 * (PR #6 / RHEA-615) so Stage 2 binding requires zero lossy translation.
 */

export type HubPresenceStatus = ConnectionStatus

/** Aligned 1:1 with `BotCapabilityTag` in `src/shared/hub/types.ts`. */
export type BotCapabilityTag =
  | 'search'
  | 'design'
  | 'coding'
  | 'analysis'
  | 'execution'
  | 'reasoning'
  | 'multimodal'
  | 'mcp_native'

/** Controls how other authorized bots may discover and delegate to this bot. */
export type BotCallableScope = 'none' | 'ask' | 'allowlist' | 'authorized'

/** Indicates whether a bot executes via cloud API/Hub or requires a local desktop bridge node. */
export type BotTargetLocality = 'cloud' | 'desktop_local'

/** Reachability of the desktop bridge device owning a `desktop_local` bot. */
export type DesktopNodeStatus = 'online' | 'offline'

export type ContextItemKind =
  | 'system'
  | 'constraint'
  | 'decision'
  | 'summary'
  | 'raw_message'
  | 'quote'
  | 'artifact_ref'

/**
 * Authoritative exclusion reason codes aligned 1:1 with
 * `ContextExclusionReasonCode` in `src/shared/hub/types.ts`.
 */
export type ContextExclusionReasonCode =
  | 'visibility_acl_denied'
  | 'before_cursor_already_seen'
  | 'retracted_message'
  | 'thread_out_of_scope'
  | 'budget_evicted_to_summary'
  | 'system_or_internal_excluded'
  | 'before_participant_join'
  | 'cross_room_memory_blocked'

/**
 * Full UI exclusion reason union: includes all 8 canonical backend codes plus
 * 2 presentation-layer security/lazy-loading reasons without renaming any backend code.
 */
export type ContextExcludedReason =
  | ContextExclusionReasonCode
  | 'sensitive_redacted'
  | 'attachment_on_demand'

export interface ContextIncludedItem {
  id: string
  kind: ContextItemKind
  title: string
  author?: string
  preview: string
  chars: number
  estimatedTokens: number
  /** Marks constraints/decisions that must not be silently dropped during compaction. */
  pinned?: boolean
  /** Original message IDs backing a summary or quoted segment for traceability. */
  sourceMessageIds?: readonly string[]
  summaryVersion?: number
  sensitive?: boolean
}

export interface ContextExcludedItem {
  id: string
  label: string
  reason: ContextExcludedReason
  detail: string
  charsSaved: number
  author?: string
}

export interface ContextSensitivityAlert {
  id: string
  severity: 'warning' | 'blocked'
  message: string
  redactionApplied: boolean
  fieldHint?: string
}

export interface ContextCursorState {
  mode: 'stateful' | 'stateless'
  providerSessionId?: string
  sessionRotated?: boolean
  cursorPosition: number
  totalMessages: number
  /** 0..1 ratio when prefix caching is active for stateless compilation. */
  prefixCacheHitRate?: number
}

export interface BotContextInspection {
  turnId: string
  botId: string
  botName: string
  platformId: PlatformId
  platformName: string
  accountLabel: string
  model?: string
  compiledAt: number
  estimatedTokens: number
  tokenBudget?: number
  totalChars: number
  /** Optional baseline char count for naive full-history replay comparison. */
  baselineFullReplayChars?: number
  duplicateBytes: number
  /** 0..1 ratio of duplicated historical payload bytes in this turn. */
  duplicateRate: number
  compiledPrompt: string
  cursor: ContextCursorState
  includedItems: readonly ContextIncludedItem[]
  excludedItems: readonly ContextExcludedItem[]
  sensitivityAlerts: readonly ContextSensitivityAlert[]
  error?: string
}

export interface BotDirectoryGroup {
  id: string
  name: string
}

export interface BotDirectoryEntry {
  botId: string
  name: string
  emoji?: string
  avatar?: string
  avatarShape?: string
  avatarColor?: string
  platformId: PlatformId
  platformName: string
  accountId: string
  accountLabel: string
  accountHandle: string
  model?: string
  status: HubPresenceStatus
  groupId: string
  groupName: string
  capabilities: readonly BotCapabilityTag[]
  enabled: boolean
  acceptsDelegation: boolean
  callableScope: BotCallableScope
  allowedCallerCount?: number
  description?: string
  /** True when the platform supports native MCP/tool invocation without explicit bridging. */
  supportsMcpNative?: boolean
  /** Registered desktop device ID owning a `desktop_local` bot (aligned with `src/shared/hub/types.ts`). */
  ownerDeviceId?: string
  /** Whether this bot runs in cloud/Hub or relies on a paired desktop bridge node. */
  targetLocality?: BotTargetLocality
  /** Live reachability of the paired desktop node when `targetLocality === 'desktop_local'`. */
  desktopNodeStatus?: DesktopNodeStatus
}

/**
 * Authoritative 9-state delegation lifecycle aligned 1:1 with
 * `DelegationStatus` in `src/shared/hub/types.ts`.
 */
export type DelegationStatus =
  | 'queued'
  | 'pending_approval'
  | 'running'
  | 'partial'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'blocked'
  | 'cancelled'

export type DelegationMode = 'sync' | 'async' | 'parallel_compare'

export interface DelegationApprovalContext {
  reason: string
  isNewRecipient?: boolean
  hasSensitiveContext?: boolean
  sharedSummary: string
  sharedChars: number
  excludedPrivateCount?: number
}

export interface DelegationTargetResult {
  targetBotId: string
  targetBotName: string
  platformId: PlatformId
  platformName: string
  accountLabel: string
  accountHandle: string
  model?: string
  status: DelegationStatus
  startedAt?: number
  finishedAt?: number
  latencyMs?: number
  /** Concise summary of the target bot's response or current step. */
  summary?: string
  /** Verbatim reply from the target bot's isolated session (never impersonates inline). */
  rawReply?: string
  error?: string
  approvalContext?: DelegationApprovalContext
  traceConversationId?: string
}

export interface DelegationTrace {
  requestId: string
  parentMessageId?: string
  conversationId?: string
  mode: DelegationMode
  status: DelegationStatus
  initiatorBotId: string
  initiatorBotName: string
  prompt: string
  createdAt: number
  /** Current delegation hop depth for loop-prevention visibility. */
  depth?: number
  maxDepth?: number
  targets: readonly DelegationTargetResult[]
  error?: string
}
