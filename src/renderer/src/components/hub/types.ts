import type { ConnectionStatus, PlatformId } from '@adapters/types'

/**
 * Pure frontend view-model types for the BotArk Hub UI components.
 *
 * Intentionally decoupled from `botStore`, `roomStore`, and backend transport
 * schemas so components can render and test standalone in Stage 1 and bind
 * cleanly to `src/shared/hub/types.ts` via thin adapters in Stage 2.
 */

export type HubPresenceStatus = ConnectionStatus

export type BotCapabilityTag = 'search' | 'design' | 'coding' | 'analysis' | 'execution'

/** Controls how other authorized bots may discover and delegate to this bot. */
export type BotCallableScope = 'none' | 'ask' | 'allowlist' | 'authorized'

export type ContextItemKind =
  | 'system'
  | 'constraint'
  | 'decision'
  | 'summary'
  | 'raw_message'
  | 'quote'
  | 'artifact_ref'

export type ContextExcludedReason =
  | 'permission_denied'
  | 'budget_trimmed'
  | 'already_consumed_by_cursor'
  | 'sensitive_redacted'
  | 'branch_isolated'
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
}

export type DelegationStatus =
  | 'running'
  | 'partial'
  | 'completed'
  | 'failed'
  | 'needs_approval'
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
