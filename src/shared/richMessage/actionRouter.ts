/**
 * Hub-mediated InteractiveActionRouter:
 * - Strict (hubId, accountId) isolation & ownership enforcement
 * - Strict schema & anti-script/HTML validation
 * - Idempotency deduplication by (hubId, accountId, idempotencyKey)
 * - Optimistic concurrency (`expectedVersion`) against multi-device races
 * - Expiry auto-transition (`expiresAtMs`) & responded/disabled guards
 * - Sensitive / external-side-effect confirmation gate (`confirmationAccepted`)
 * - Offline safe queue (`offline_pending`) with user edit & revoke before send
 * - Honest anti-forgery enforcement: unsupported actions NEVER synthesize plain text
 */

import type {
  ActionDispatchMode,
  BotRouteTuple,
  InteractiveActionPayload,
  InteractiveActionRequest,
  InteractiveActionResult,
  OfflinePendingAction,
  RichMessageEnvelope,
  RichMessagePlatformId,
  RichStateSyncEvent
} from './types'
import {
  validateInteractiveActionRequest,
  validateRichMessageEnvelope
} from './validator'

export interface ActionExecutionContext {
  readonly authorizedHubId: string
  readonly authorizedAccountId: string
  /** Optional provider lock for strict 4-tuple authorization. */
  readonly authorizedProviderId?: RichMessagePlatformId
  /** Optional bot lock for strict 4-tuple authorization. */
  readonly authorizedBotId?: string
  readonly allowNativeActions?: boolean
  readonly networkStatus?: 'online' | 'offline'
  readonly nowMs?: number
}

export interface NativeDispatchReceipt {
  readonly accepted: boolean
  readonly summary?: string
  readonly errorMessage?: string
}

/**
 * Injected adapter bridge invoked ONLY when an action has verified `native_rpc`
 * or `native_oauth_link` dispatch mode and has passed all security/concurrency gates.
 */
export type NativeActionExecutor = (
  envelope: RichMessageEnvelope,
  request: InteractiveActionRequest
) => Promise<NativeDispatchReceipt>

export type RichStateSyncListener = (event: RichStateSyncEvent) => void

/**
 * Canonical 4-tuple routing key `(hubId, providerId, accountId, botId)` + entity ID.
 * Guarantees duplicate-name bots across accounts or Hubs can never collide or bleed state.
 */
export function buildBotRouteKey(tuple: BotRouteTuple): string {
  return `${tuple.hubId}::${tuple.providerId}::${tuple.accountId}::${tuple.botId}`
}

export interface AccountCollaborationPeer {
  readonly hubId: string
  readonly accountId: string
  readonly workspaceMode: 'shared_workspace' | 'isolated_account'
  readonly workspaceId?: string
}

/**
 * Evaluates whether two accounts' Bots may discover/contact/delegate to each other
 * within a shared collaboration workspace, while keeping credentials, sessions,
 * private memories, quotas, and native action execution strictly isolated per 4-tuple.
 */
export function canCollaborateBetweenAccounts(
  source: AccountCollaborationPeer,
  target: AccountCollaborationPeer
): {
  readonly allowed: boolean
  readonly reason:
    | 'same_account'
    | 'shared_workspace_authorized'
    | 'cross_hub_blocked'
    | 'isolated_account_blocked'
    | 'different_workspace_blocked'
} {
  if (source.hubId !== target.hubId) {
    return { allowed: false, reason: 'cross_hub_blocked' }
  }
  if (source.accountId === target.accountId) {
    return { allowed: true, reason: 'same_account' }
  }
  if (
    source.workspaceMode === 'isolated_account' ||
    target.workspaceMode === 'isolated_account'
  ) {
    return { allowed: false, reason: 'isolated_account_blocked' }
  }
  if (!source.workspaceId || source.workspaceId !== target.workspaceId) {
    return { allowed: false, reason: 'different_workspace_blocked' }
  }
  return { allowed: true, reason: 'shared_workspace_authorized' }
}

function scopedEntityKey(tuple: BotRouteTuple, entityId: string): string {
  return `${buildBotRouteKey(tuple)}::${entityId}`
}

function resolveDispatchModeAndConfirmation(
  envelope: RichMessageEnvelope,
  payload: InteractiveActionPayload
): {
  dispatchMode: ActionDispatchMode
  requiresConfirmation: boolean
  summaryLabel: string
  validationError?: string
} {
  const c = envelope.component

  if (payload.kind === 'open_native_session') {
    return {
      dispatchMode: 'native_web_handoff',
      requiresConfirmation: false,
      summaryLabel: envelope.nativeFallback.label
    }
  }

  switch (c.kind) {
    case 'choice_single': {
      if (payload.kind !== 'choice_select') {
        return {
          dispatchMode: 'display_only',
          requiresConfirmation: false,
          summaryLabel: '',
          validationError: 'Payload kind mismatch for choice_single'
        }
      }
      if (!payload.isCustomInput) {
        const opt = c.options.find((o) => o.optionId === payload.optionId)
        if (!opt || opt.disabled) {
          return {
            dispatchMode: 'display_only',
            requiresConfirmation: false,
            summaryLabel: '',
            validationError: 'Selected option is invalid or disabled'
          }
        }
      } else if (!c.allowCustomInput) {
        return {
          dispatchMode: 'display_only',
          requiresConfirmation: false,
          summaryLabel: '',
          validationError: 'Custom input is not allowed for this widget'
        }
      }
      return {
        dispatchMode: c.dispatchMode,
        requiresConfirmation: Boolean(
          c.requiresConfirmation ||
            c.riskLevel === 'external_side_effect' ||
            c.riskLevel === 'secret_credential'
        ),
        summaryLabel: payload.selectedText
      }
    }
    case 'choice_multi': {
      if (payload.kind !== 'multi_choice_select') {
        return {
          dispatchMode: 'display_only',
          requiresConfirmation: false,
          summaryLabel: '',
          validationError: 'Payload kind mismatch for choice_multi'
        }
      }
      const allowedIds = new Set(c.options.filter((o) => !o.disabled).map((o) => o.optionId))
      const uniqueIds = [...new Set(payload.optionIds)]
      if (uniqueIds.some((id) => !allowedIds.has(id))) {
        return {
          dispatchMode: 'display_only',
          requiresConfirmation: false,
          summaryLabel: '',
          validationError: 'Selection contains invalid or disabled options'
        }
      }
      if (c.minSelect !== undefined && uniqueIds.length < c.minSelect) {
        return {
          dispatchMode: 'display_only',
          requiresConfirmation: false,
          summaryLabel: '',
          validationError: `Select at least ${c.minSelect} option(s)`
        }
      }
      if (c.maxSelect !== undefined && uniqueIds.length > c.maxSelect) {
        return {
          dispatchMode: 'display_only',
          requiresConfirmation: false,
          summaryLabel: '',
          validationError: `Select at most ${c.maxSelect} option(s)`
        }
      }
      const labels = c.options.filter((o) => uniqueIds.includes(o.optionId)).map((o) => o.label)
      return {
        dispatchMode: c.dispatchMode,
        requiresConfirmation: Boolean(
          c.requiresConfirmation ||
            c.riskLevel === 'external_side_effect' ||
            c.riskLevel === 'secret_credential'
        ),
        summaryLabel: labels.join(', ')
      }
    }
    case 'action_buttons': {
      if (payload.kind !== 'button_click') {
        return {
          dispatchMode: 'display_only',
          requiresConfirmation: false,
          summaryLabel: '',
          validationError: 'Payload kind mismatch for action_buttons'
        }
      }
      const btn = c.buttons.find((b) => b.actionId === payload.buttonActionId)
      if (!btn || btn.disabled) {
        return {
          dispatchMode: 'display_only',
          requiresConfirmation: false,
          summaryLabel: '',
          validationError: 'Action button not found or disabled'
        }
      }
      return {
        dispatchMode: btn.dispatchMode,
        requiresConfirmation: Boolean(
          btn.requiresConfirmation ||
            btn.riskLevel === 'external_side_effect' ||
            btn.riskLevel === 'secret_credential'
        ),
        summaryLabel: btn.label
      }
    }
    case 'approval': {
      if (payload.kind !== 'approval_decide') {
        return {
          dispatchMode: 'display_only',
          requiresConfirmation: false,
          summaryLabel: '',
          validationError: 'Payload kind mismatch for approval'
        }
      }
      const opt = c.options.find(
        (o) => o.optionId === payload.optionId && o.decision === payload.decision
      )
      if (!opt) {
        return {
          dispatchMode: 'display_only',
          requiresConfirmation: false,
          summaryLabel: '',
          validationError: 'Approval option is not allowlisted'
        }
      }
      const isPersistent = opt.decision === 'allow_always' || opt.decision === 'deny_always'
      return {
        dispatchMode: c.dispatchMode,
        requiresConfirmation: Boolean(
          opt.requiresConfirmation ||
            isPersistent ||
            opt.riskLevel === 'external_side_effect' ||
            opt.riskLevel === 'secret_credential'
        ),
        summaryLabel: opt.label
      }
    }
    case 'form': {
      if (payload.kind !== 'form_submit') {
        return {
          dispatchMode: 'display_only',
          requiresConfirmation: false,
          summaryLabel: '',
          validationError: 'Payload kind mismatch for form'
        }
      }
      for (const field of c.fields) {
        const val = payload.values[field.fieldId] ?? ''
        if (field.required && !val.trim()) {
          return {
            dispatchMode: 'display_only',
            requiresConfirmation: false,
            summaryLabel: '',
            validationError: `Missing required form field: ${field.label}`
          }
        }
        if (field.options?.length && val && !field.options.some((o) => o.id === val)) {
          return {
            dispatchMode: 'display_only',
            requiresConfirmation: false,
            summaryLabel: '',
            validationError: `Disallowed option value for field: ${field.label}`
          }
        }
      }
      const hasSecret = c.riskLevel === 'secret_credential' || c.fields.some((f) => f.secret)
      return {
        dispatchMode: c.dispatchMode,
        requiresConfirmation: Boolean(c.requiresConfirmation || hasSecret),
        // Never leak raw secret values into cross-device sync summaries.
        summaryLabel: hasSecret ? `${c.title}（已安全提交，凭据已脱敏）` : `${c.title}（已提交）`
      }
    }
    case 'artifact_card':
    case 'session_handoff':
    case 'unknown':
      return {
        dispatchMode: c.dispatchMode,
        requiresConfirmation: false,
        summaryLabel: envelope.nativeFallback.label
      }
  }
}

export class RichActionRouter {
  private readonly envelopes = new Map<string, RichMessageEnvelope>()
  private readonly idempotencyReceipts = new Map<string, InteractiveActionResult>()
  private readonly offlineQueue = new Map<string, OfflinePendingAction>()
  private readonly listeners = new Set<RichStateSyncListener>()
  private readonly executor: NativeActionExecutor
  private draftCounter = 0

  constructor(executor: NativeActionExecutor) {
    this.executor = executor
  }

  subscribe(listener: RichStateSyncListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitSync(envelope: RichMessageEnvelope): void {
    const event: RichStateSyncEvent = {
      type: 'rich_message_state_changed',
      hubId: envelope.hubId,
      providerId: envelope.providerId,
      accountId: envelope.accountId,
      botId: envelope.botId,
      conversationId: envelope.conversationId,
      messageId: envelope.messageId,
      envelopeId: envelope.envelopeId,
      version: envelope.version,
      state: envelope.state,
      selectedSummary: envelope.selectedSummary,
      respondedByDeviceId: envelope.respondedByDeviceId,
      updatedAtMs: envelope.updatedAtMs
    }
    for (const listener of this.listeners) {
      listener(event)
    }
  }

  /** Registers an envelope keyed by strict 4-tuple `(hubId, providerId, accountId, botId)` + `envelopeId`. */
  registerEnvelope(envelope: RichMessageEnvelope): { ok: boolean; errorMessage?: string } {
    const check = validateRichMessageEnvelope(envelope)
    if (!check.ok) {
      return {
        ok: false,
        errorMessage: check.issues.map((i) => `${i.code}@${i.path}: ${i.message}`).join('; ')
      }
    }
    this.envelopes.set(scopedEntityKey(envelope, envelope.envelopeId), envelope)
    return { ok: true }
  }

  getEnvelope(tuple: BotRouteTuple, envelopeId: string): RichMessageEnvelope | undefined {
    return this.envelopes.get(scopedEntityKey(tuple, envelopeId))
  }

  listOfflineActions(tuple: Pick<BotRouteTuple, 'hubId' | 'accountId'> & Partial<Pick<BotRouteTuple, 'providerId' | 'botId'>>): readonly OfflinePendingAction[] {
    return [...this.offlineQueue.values()].filter(
      (item) =>
        item.status === 'pending' &&
        item.request.hubId === tuple.hubId &&
        item.request.accountId === tuple.accountId &&
        (!tuple.providerId || item.request.providerId === tuple.providerId) &&
        (!tuple.botId || item.request.botId === tuple.botId)
    )
  }

  /**
   * Dispatches a user interactive action through strict validation, scope isolation,
   * idempotency, version conflict, expiry, confirmation gate, and offline queueing.
   */
  async dispatchAction(
    request: InteractiveActionRequest,
    context: ActionExecutionContext
  ): Promise<InteractiveActionResult> {
    return this.dispatchInternal(request, context, false)
  }

  private async dispatchInternal(
    request: InteractiveActionRequest,
    context: ActionExecutionContext,
    isOfflineFlush: boolean
  ): Promise<InteractiveActionResult> {
    const nowMs = context.nowMs ?? Date.now()
    const base = {
      envelopeId: request.envelopeId,
      actionId: request.actionId,
      idempotencyKey: request.idempotencyKey
    }

    // 1. Strict schema & anti-script/HTML check
    const reqCheck = validateInteractiveActionRequest(request)
    if (!reqCheck.ok) {
      const first = reqCheck.issues[0]!
      return {
        ...base,
        ok: false,
        status: 'rejected',
        errorCode: first.code,
        errorMessage: first.message
      }
    }

    // 2. Strict 4-tuple `(hubId, providerId, accountId, botId)` scope authorization check
    if (
      request.hubId !== context.authorizedHubId ||
      request.accountId !== context.authorizedAccountId ||
      (context.authorizedProviderId !== undefined &&
        request.providerId !== context.authorizedProviderId) ||
      (context.authorizedBotId !== undefined && request.botId !== context.authorizedBotId)
    ) {
      return {
        ...base,
        ok: false,
        status: 'rejected',
        errorCode: 'UNAUTHORIZED_SCOPE',
        errorMessage: 'Cross-Hub, cross-provider, cross-account, or cross-bot action dispatch denied'
      }
    }

    if (context.allowNativeActions === false) {
      return {
        ...base,
        ok: false,
        status: 'rejected',
        errorCode: 'UNAUTHORIZED_SCOPE',
        errorMessage: 'Native interactive actions are disabled by policy'
      }
    }

    // 3. Idempotency check scoped strictly to 4-tuple `(hubId, providerId, accountId, botId)`
    const idemKey = scopedEntityKey(request, request.idempotencyKey)
    const cached = this.idempotencyReceipts.get(idemKey)
    if (cached) {
      return {
        ...cached,
        status: 'duplicate_idempotent'
      }
    }

    const envKey = scopedEntityKey(request, request.envelopeId)
    const envelope = this.envelopes.get(envKey)
    if (!envelope) {
      return {
        ...base,
        ok: false,
        status: 'rejected',
        errorCode: 'NOT_FOUND',
        errorMessage: 'Target rich message envelope not found in authorized 4-tuple scope'
      }
    }

    // Verify exact 4-tuple + Conversation / Message binding
    if (
      envelope.hubId !== request.hubId ||
      envelope.providerId !== request.providerId ||
      envelope.accountId !== request.accountId ||
      envelope.botId !== request.botId ||
      envelope.platformId !== request.platformId ||
      envelope.conversationId !== request.conversationId ||
      envelope.messageId !== request.messageId
    ) {
      return {
        ...base,
        ok: false,
        status: 'rejected',
        errorCode: 'UNAUTHORIZED_SCOPE',
        errorMessage: 'Action target binding mismatch (4-tuple / conversation / message)'
      }
    }

    // 4. Resolve semantic dispatch mode & confirm anti-forgery
    const resolved = resolveDispatchModeAndConfirmation(envelope, request.payload)
    if (resolved.validationError) {
      return {
        ...base,
        ok: false,
        status: 'rejected',
        errorCode: 'INVALID_SCHEMA',
        errorMessage: resolved.validationError
      }
    }

    if (
      resolved.dispatchMode === 'display_only' ||
      resolved.dispatchMode === 'native_web_handoff' ||
      envelope.component.kind === 'unknown'
    ) {
      return {
        ...base,
        ok: false,
        status: 'fallback_native_required',
        errorCode:
          envelope.component.kind === 'unknown'
            ? 'UNKNOWN_COMPONENT_FALLBACK'
            : 'UNSUPPORTED_NATIVE_ACTION',
        errorMessage:
          'Provider does not expose native write-back for this card; open native session instead (never forged as plain text)',
        nativeFallback: envelope.nativeFallback
      }
    }

    // 5. Lifecycle state, expiry, and optimistic concurrency checks
    if (envelope.state === 'disabled') {
      return {
        ...base,
        ok: false,
        status: 'rejected',
        errorCode: 'DISABLED',
        errorMessage: 'Interactive card is disabled'
      }
    }

    if (envelope.state === 'responded') {
      return {
        ...base,
        ok: false,
        status: 'rejected',
        errorCode: 'ALREADY_RESPONDED',
        errorMessage: 'Interactive card has already been responded to',
        newVersion: envelope.version,
        newState: envelope.state
      }
    }

    // Block concurrent async in-flight submissions immediately before `await this.executor(...)`
    if (envelope.state === 'submitting') {
      return {
        ...base,
        ok: false,
        status: 'rejected',
        errorCode: 'VERSION_CONFLICT',
        errorMessage: 'Concurrent action is already submitting for this card',
        newVersion: envelope.version,
        newState: envelope.state
      }
    }

    // Prevent non-flush online actions from colliding silently with a queued offline draft
    if (envelope.state === 'offline_pending' && !isOfflineFlush) {
      return {
        ...base,
        ok: false,
        status: 'rejected',
        errorCode: 'VERSION_CONFLICT',
        errorMessage: 'An offline draft is pending for this card; edit, revoke, or flush it first',
        newVersion: envelope.version,
        newState: envelope.state
      }
    }

    if (envelope.expiresAtMs !== undefined && nowMs >= envelope.expiresAtMs) {
      if (envelope.state !== 'expired') {
        const expiredEnv: RichMessageEnvelope = {
          ...envelope,
          state: 'expired',
          version: envelope.version + 1,
          updatedAtMs: nowMs
        }
        this.envelopes.set(envKey, expiredEnv)
        this.emitSync(expiredEnv)
      }
      return {
        ...base,
        ok: false,
        status: 'rejected',
        errorCode: 'EXPIRED',
        errorMessage: 'Interactive card has expired',
        newState: 'expired'
      }
    }

    if (request.expectedVersion !== envelope.version) {
      return {
        ...base,
        ok: false,
        status: 'rejected',
        errorCode: 'VERSION_CONFLICT',
        errorMessage: `Concurrent modification detected: expected v${request.expectedVersion}, actual v${envelope.version}`,
        newVersion: envelope.version,
        newState: envelope.state
      }
    }

    // 6. Sensitive / external-side-effect confirmation gate
    if (resolved.requiresConfirmation && request.confirmationAccepted !== true) {
      return {
        ...base,
        ok: false,
        status: 'confirmation_required',
        errorCode: 'CONFIRMATION_REQUIRED',
        errorMessage: 'Explicit user confirmation required before executing sensitive or external-side-effect action'
      }
    }

    // 7. Offline safe queueing (editable & revocable until reconnected)
    if (context.networkStatus === 'offline') {
      const draftId = `draft_${++this.draftCounter}_${request.actionId}`
      const queuedEnv: RichMessageEnvelope = {
        ...envelope,
        state: 'offline_pending',
        version: envelope.version + 1,
        selectedSummary: resolved.summaryLabel,
        updatedAtMs: nowMs
      }
      this.envelopes.set(envKey, queuedEnv)
      this.offlineQueue.set(draftId, {
        draftId,
        request: {
          ...request,
          expectedVersion: queuedEnv.version
        },
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        status: 'pending'
      })
      this.emitSync(queuedEnv)
      return {
        ...base,
        ok: true,
        status: 'queued_offline',
        errorCode: 'OFFLINE_QUEUED',
        newVersion: queuedEnv.version,
        newState: 'offline_pending',
        selectedSummary: resolved.summaryLabel,
        pendingDraftId: draftId
      }
    }

    // 8. Online native dispatch with optimistic submitting transition
    const submittingEnv: RichMessageEnvelope = {
      ...envelope,
      state: 'submitting',
      updatedAtMs: nowMs
    }
    this.envelopes.set(envKey, submittingEnv)

    try {
      const receipt = await this.executor(envelope, request)
      if (!receipt.accepted) {
        this.envelopes.set(envKey, envelope)
        return {
          ...base,
          ok: false,
          status: 'rejected',
          errorCode: 'DISPATCH_FAILED',
          errorMessage: receipt.errorMessage || 'Provider rejected interactive action'
        }
      }

      const finalSummary = receipt.summary ?? resolved.summaryLabel
      const respondedEnv: RichMessageEnvelope = {
        ...envelope,
        state: 'responded',
        version: envelope.version + 1,
        respondedAtMs: nowMs,
        respondedByDeviceId: request.deviceId,
        selectedSummary: finalSummary,
        updatedAtMs: nowMs
      }
      this.envelopes.set(envKey, respondedEnv)
      this.emitSync(respondedEnv)

      const result: InteractiveActionResult = {
        ...base,
        ok: true,
        status: 'applied',
        newVersion: respondedEnv.version,
        newState: 'responded',
        selectedSummary: finalSummary
      }
      this.idempotencyReceipts.set(idemKey, result)
      return result
    } catch (err) {
      // Revert to pre-dispatch active state on transport error so user can retry safely
      this.envelopes.set(envKey, envelope)
      return {
        ...base,
        ok: false,
        status: 'rejected',
        errorCode: 'DISPATCH_FAILED',
        errorMessage: err instanceof Error ? err.message : String(err)
      }
    }
  }

  /** Allows users to edit an unsent offline action before reconnect (full 4-tuple check). */
  editOfflineAction(
    draftId: string,
    patch: {
      readonly payload: InteractiveActionPayload
      readonly confirmationAccepted?: boolean
    },
    context: Pick<
      ActionExecutionContext,
      'authorizedHubId' | 'authorizedAccountId' | 'authorizedProviderId' | 'authorizedBotId' | 'nowMs'
    >
  ): { ok: boolean; draft?: OfflinePendingAction; errorMessage?: string } {
    const nowMs = context.nowMs ?? Date.now()
    const existing = this.offlineQueue.get(draftId)
    if (!existing || existing.status !== 'pending') {
      return { ok: false, errorMessage: 'Offline draft not found or already finalized' }
    }
    if (
      existing.request.hubId !== context.authorizedHubId ||
      existing.request.accountId !== context.authorizedAccountId ||
      (context.authorizedProviderId !== undefined &&
        existing.request.providerId !== context.authorizedProviderId) ||
      (context.authorizedBotId !== undefined &&
        existing.request.botId !== context.authorizedBotId)
    ) {
      return { ok: false, errorMessage: 'Unauthorized 4-tuple scope for offline draft edit' }
    }
    const nextRequest: InteractiveActionRequest = {
      ...existing.request,
      payload: patch.payload,
      confirmationAccepted: patch.confirmationAccepted ?? existing.request.confirmationAccepted
    }
    const check = validateInteractiveActionRequest(nextRequest)
    if (!check.ok) {
      return { ok: false, errorMessage: check.issues[0]?.message ?? 'Invalid edited payload' }
    }
    const envKey = scopedEntityKey(nextRequest, nextRequest.envelopeId)
    const envelope = this.envelopes.get(envKey)
    if (!envelope) {
      return { ok: false, errorMessage: 'Target envelope no longer exists' }
    }
    const resolved = resolveDispatchModeAndConfirmation(envelope, nextRequest.payload)
    if (resolved.validationError) {
      return { ok: false, errorMessage: resolved.validationError }
    }

    const updatedEnv: RichMessageEnvelope = {
      ...envelope,
      version: envelope.version + 1,
      selectedSummary: resolved.summaryLabel,
      updatedAtMs: nowMs
    }
    this.envelopes.set(envKey, updatedEnv)

    const updatedDraft: OfflinePendingAction = {
      ...existing,
      request: {
        ...nextRequest,
        expectedVersion: updatedEnv.version
      },
      updatedAtMs: nowMs
    }
    this.offlineQueue.set(draftId, updatedDraft)
    this.emitSync(updatedEnv)
    return { ok: true, draft: updatedDraft }
  }

  /** Allows users to cancel/revoke an unsent offline action, restoring the card to `active` (full 4-tuple check). */
  revokeOfflineAction(
    draftId: string,
    context: Pick<
      ActionExecutionContext,
      'authorizedHubId' | 'authorizedAccountId' | 'authorizedProviderId' | 'authorizedBotId' | 'nowMs'
    >
  ): { ok: boolean; newState?: RichMessageEnvelope['state']; errorMessage?: string } {
    const nowMs = context.nowMs ?? Date.now()
    const existing = this.offlineQueue.get(draftId)
    if (!existing || existing.status !== 'pending') {
      return { ok: false, errorMessage: 'Offline draft not found or already finalized' }
    }
    if (
      existing.request.hubId !== context.authorizedHubId ||
      existing.request.accountId !== context.authorizedAccountId ||
      (context.authorizedProviderId !== undefined &&
        existing.request.providerId !== context.authorizedProviderId) ||
      (context.authorizedBotId !== undefined &&
        existing.request.botId !== context.authorizedBotId)
    ) {
      return { ok: false, errorMessage: 'Unauthorized 4-tuple scope for offline draft revoke' }
    }

    this.offlineQueue.set(draftId, {
      ...existing,
      status: 'revoked',
      updatedAtMs: nowMs
    })

    const envKey = scopedEntityKey(existing.request, existing.request.envelopeId)
    const envelope = this.envelopes.get(envKey)
    if (!envelope) {
      return { ok: true }
    }

    const nextState: RichMessageEnvelope['state'] =
      envelope.expiresAtMs !== undefined && nowMs >= envelope.expiresAtMs ? 'expired' : 'active'

    const restoredEnv: RichMessageEnvelope = {
      ...envelope,
      state: nextState,
      version: envelope.version + 1,
      selectedSummary: undefined,
      updatedAtMs: nowMs
    }
    this.envelopes.set(envKey, restoredEnv)
    this.emitSync(restoredEnv)
    return { ok: true, newState: nextState }
  }

  /**
   * Replays all pending offline drafts for an authorized scope once connectivity resumes.
   * - Retryable failures (`DISPATCH_FAILED`, `CONFIRMATION_REQUIRED`) keep the draft `pending`
   *   so the user can still edit, revoke, or retry without getting stuck in `offline_pending`.
   * - Terminal failures release `offline_pending` back to the true envelope state (`expired` / `active` / etc.).
   */
  async flushOfflineActions(
    context: ActionExecutionContext
  ): Promise<ReadonlyArray<{ readonly draftId: string; readonly result: InteractiveActionResult }>> {
    const nowMs = context.nowMs ?? Date.now()
    const results: Array<{ readonly draftId: string; readonly result: InteractiveActionResult }> = []
    const drafts = this.listOfflineActions({
      hubId: context.authorizedHubId,
      accountId: context.authorizedAccountId,
      providerId: context.authorizedProviderId,
      botId: context.authorizedBotId
    })
    for (const draft of drafts) {
      const result = await this.dispatchInternal(
        draft.request,
        {
          ...context,
          networkStatus: 'online'
        },
        true
      )
      const isRetryableFailure =
        !result.ok &&
        (result.errorCode === 'DISPATCH_FAILED' || result.errorCode === 'CONFIRMATION_REQUIRED')

      if (result.ok) {
        this.offlineQueue.set(draft.draftId, {
          ...draft,
          status: 'flushed',
          updatedAtMs: nowMs
        })
      } else if (isRetryableFailure) {
        // Keep draft editable, revocable, and retryable on transient transport / confirmation failures
        this.offlineQueue.set(draft.draftId, {
          ...draft,
          status: 'pending',
          updatedAtMs: nowMs
        })
      } else {
        this.offlineQueue.set(draft.draftId, {
          ...draft,
          status: 'failed',
          updatedAtMs: nowMs
        })
        const envKey = scopedEntityKey(draft.request, draft.request.envelopeId)
        const currentEnv = this.envelopes.get(envKey)
        if (currentEnv && currentEnv.state === 'offline_pending') {
          const nextState: RichMessageEnvelope['state'] =
            currentEnv.expiresAtMs !== undefined && nowMs >= currentEnv.expiresAtMs
              ? 'expired'
              : 'active'
          const releasedEnv: RichMessageEnvelope = {
            ...currentEnv,
            state: nextState,
            version: currentEnv.version + 1,
            selectedSummary: undefined,
            updatedAtMs: nowMs
          }
          this.envelopes.set(envKey, releasedEnv)
          this.emitSync(releasedEnv)
        }
      }
      results.push({ draftId: draft.draftId, result })
    }
    return results
  }
}
