/**
 * Pure TypeScript reading-state & long-message display policy store (AC-8B).
 *
 * Key invariants:
 * - Default policy is full inline expansion (`mode: 'always_expand'`), inspired by
 *   ChatGPT's inline conversation reading flow — never forces 340px truncation or Canvas redirect.
 * - Optional global or per-conversation auto-collapse threshold + per-message manual override.
 * - Persists manual expand/collapse state, scroll anchor ID/offset, and explicit private reveal
 *   keyed strictly by 4-tuple `(hubId, providerId, accountId, botId)` + `conversationId` + `messageId`.
 * - Never auto-loads unauthorized external attachments/images by default.
 */

import { buildBotRouteKey } from './actionRouter'
import type {
  BotRouteTuple,
  LongMessageDisplayPolicy,
  PersistedMessageReadingState
} from './types'

export const DEFAULT_LONG_MESSAGE_POLICY: Readonly<LongMessageDisplayPolicy> = Object.freeze({
  mode: 'always_expand',
  autoCollapseThresholdChars: undefined,
  fontSize: 'md',
  contentWidth: 'comfortable',
  autoLoadAuthorizedExternalMedia: false
})

export interface ResolvedInlineCollapseState {
  readonly isExpanded: boolean
  readonly canToggleCollapse: boolean
  readonly reason: 'default_inline_expanded' | 'manual_override' | 'below_threshold' | 'threshold_collapsed'
}

export function resolveInlineExpansion(args: {
  readonly textLength: number
  readonly policy: LongMessageDisplayPolicy
  readonly manualExpanded?: boolean
  readonly isStreaming?: boolean
}): ResolvedInlineCollapseState {
  // Never abruptly collapse a message while it is actively streaming.
  if (args.isStreaming) {
    return {
      isExpanded: true,
      canToggleCollapse: false,
      reason: 'default_inline_expanded'
    }
  }

  const threshold = args.policy.autoCollapseThresholdChars
  const exceedsThreshold =
    args.policy.mode === 'threshold' &&
    typeof threshold === 'number' &&
    threshold > 0 &&
    args.textLength > threshold

  if (typeof args.manualExpanded === 'boolean') {
    return {
      isExpanded: args.manualExpanded,
      canToggleCollapse: true,
      reason: 'manual_override'
    }
  }

  if (exceedsThreshold) {
    return {
      isExpanded: false,
      canToggleCollapse: true,
      reason: 'threshold_collapsed'
    }
  }

  return {
    isExpanded: true,
    canToggleCollapse: args.textLength > 480,
    reason: args.policy.mode === 'threshold' ? 'below_threshold' : 'default_inline_expanded'
  }
}

/**
 * Isolated reading state & policy store keyed by 4-tuple + conversation + message.
 * Works identically in memory, localStorage adapter, or Hub sync persistence.
 */
export class LongMessageReadingStore {
  private globalPolicy: LongMessageDisplayPolicy
  private readonly conversationPolicies = new Map<string, Partial<LongMessageDisplayPolicy>>()
  private readonly messageStates = new Map<string, PersistedMessageReadingState>()

  constructor(initialGlobalPolicy: LongMessageDisplayPolicy = DEFAULT_LONG_MESSAGE_POLICY) {
    this.globalPolicy = { ...initialGlobalPolicy }
  }

  private convKey(tuple: BotRouteTuple, conversationId: string): string {
    return `${buildBotRouteKey(tuple)}::conv:${conversationId}`
  }

  private msgKey(tuple: BotRouteTuple, conversationId: string, messageId: string): string {
    return `${this.convKey(tuple, conversationId)}::msg:${messageId}`
  }

  setGlobalPolicy(patch: Partial<LongMessageDisplayPolicy>): LongMessageDisplayPolicy {
    this.globalPolicy = { ...this.globalPolicy, ...patch }
    return this.globalPolicy
  }

  setConversationPolicy(
    tuple: BotRouteTuple,
    conversationId: string,
    patch: Partial<LongMessageDisplayPolicy>
  ): LongMessageDisplayPolicy {
    const key = this.convKey(tuple, conversationId)
    const next = { ...(this.conversationPolicies.get(key) ?? {}), ...patch }
    this.conversationPolicies.set(key, next)
    return this.getEffectivePolicy(tuple, conversationId)
  }

  getEffectivePolicy(tuple: BotRouteTuple, conversationId: string): LongMessageDisplayPolicy {
    const override = this.conversationPolicies.get(this.convKey(tuple, conversationId))
    return override ? { ...this.globalPolicy, ...override } : { ...this.globalPolicy }
  }

  getMessageState(
    tuple: BotRouteTuple,
    conversationId: string,
    messageId: string
  ): PersistedMessageReadingState | undefined {
    return this.messageStates.get(this.msgKey(tuple, conversationId, messageId))
  }

  setManualExpanded(
    tuple: BotRouteTuple,
    conversationId: string,
    messageId: string,
    expanded: boolean,
    nowMs = Date.now()
  ): PersistedMessageReadingState {
    const key = this.msgKey(tuple, conversationId, messageId)
    const prev = this.messageStates.get(key)
    const next: PersistedMessageReadingState = {
      routeKey: buildBotRouteKey(tuple),
      messageId,
      ...(prev ?? {}),
      manualExpanded: expanded,
      updatedAtMs: nowMs
    }
    this.messageStates.set(key, next)
    return next
  }

  saveScrollAnchor(
    tuple: BotRouteTuple,
    conversationId: string,
    messageId: string,
    anchor: { readonly scrollAnchorId?: string; readonly scrollOffsetPx?: number },
    nowMs = Date.now()
  ): PersistedMessageReadingState {
    const key = this.msgKey(tuple, conversationId, messageId)
    const prev = this.messageStates.get(key)
    const next: PersistedMessageReadingState = {
      routeKey: buildBotRouteKey(tuple),
      messageId,
      ...(prev ?? {}),
      ...(anchor.scrollAnchorId !== undefined ? { scrollAnchorId: anchor.scrollAnchorId } : {}),
      ...(anchor.scrollOffsetPx !== undefined ? { scrollOffsetPx: anchor.scrollOffsetPx } : {}),
      updatedAtMs: nowMs
    }
    this.messageStates.set(key, next)
    return next
  }

  setPrivateRevealed(
    tuple: BotRouteTuple,
    conversationId: string,
    messageId: string,
    revealed: boolean,
    nowMs = Date.now()
  ): PersistedMessageReadingState {
    const key = this.msgKey(tuple, conversationId, messageId)
    const prev = this.messageStates.get(key)
    const next: PersistedMessageReadingState = {
      routeKey: buildBotRouteKey(tuple),
      messageId,
      ...(prev ?? {}),
      privateRevealed: revealed,
      updatedAtMs: nowMs
    }
    this.messageStates.set(key, next)
    return next
  }

  /** Serializes persisted states for cross-session re-entry restoration. */
  exportSnapshot(): readonly PersistedMessageReadingState[] {
    return [...this.messageStates.values()]
  }
}
