/**
 * Cross-Bot DM Delegation Orchestrator (RHEA-619 Prototype)
 *
 * Coordinates isolated cross-bot consultations with:
 * - BotFriendsDirectory ACL enforcement (non-enumeration)
 * - `request_id` idempotency & conflict detection
 * - Dedicated isolated `delegationConversationId` + stateful session continuation (`followUp`)
 * - Origin-thread result routing with strict source attribution (never impersonating target bot)
 * - Sync/Async execution & Parallel multi-bot fan-out with partial success + selective retry
 * - AbortSignal cancellation, timeout handling, and `onAccepted` double-send protection
 * - Anti-loop chain tracking, depth/hop/budget/rate caps, and compliant degradation
 * - Human approval workflow for new recipients / cross-workspace / sensitive / autonomous calls
 * - Secret-redacted audit trail
 */
import type { BotFriendsDirectory } from './directory'
import {
  DEFAULT_ANTI_LOOP_LIMITS,
  PairRateLimiter,
  computePromptSignature,
  evaluateApprovalReasons,
  evaluateDelegationChain,
  frameUntrustedBotReply,
  sanitizeAuditSummary,
  validateAndMinimizeContext
} from './guardrails'
import type {
  AntiLoopLimits,
  BotFriendProfile,
  BotPlatformId,
  DelegationAdapterTransport,
  DelegationApprovalRecord,
  DelegationAuditRecord,
  DelegationErrorCode,
  DelegationFollowUpRequest,
  DelegationParallelRequest,
  DelegationParallelResult,
  DelegationRecord,
  DelegationRequest,
  DelegationResultEnvelope,
  DelegationSourceAttribution,
  OriginThreadRef
} from './types'

export interface OrchestratorOptions {
  directory: BotFriendsDirectory
  /** Resolver returning a transport for a target platform/bot. */
  resolveTransport: (target: BotFriendProfile) => DelegationAdapterTransport | undefined
  /** Optional policy override for anti-loop & rate limits. */
  limits?: Partial<AntiLoopLimits>
  /** Default per-delegation timeout in ms (default 30_000). */
  defaultTimeoutMs?: number
  /** Pre-known `(callerBotId -> targetBotId)` trusted pairs so routine user-explicit calls skip new-recipient approval. */
  initialTrustedPairs?: ReadonlyArray<readonly [callerBotId: string, targetBotId: string]>
  /** Callback fired whenever an envelope is delivered back to its origin thread. */
  onOriginThreadDelivery?: (envelope: DelegationResultEnvelope) => void
  /** Injectable clock for deterministic tests. */
  now?: () => number
}

interface PendingApprovalExecution {
  approval: DelegationApprovalRecord
  request: DelegationRequest
  target: BotFriendProfile
  sanitizedPrompt: string
  authorizedSnippets: DelegationRequest['context']['authorizedSnippets']
  artifactRefs: DelegationRequest['context']['artifactRefs']
}

interface StoredIdempotencyFingerprint {
  callerBotId: string
  targetBotId: string
  originConversationId: string
  originThreadId: string
  promptSignature: string
}

interface BatchState {
  batchId: string
  origin: OriginThreadRef
  requestIds: string[]
  controller: AbortController
  lastEnvelopes: Map<string, DelegationResultEnvelope>
}

interface CorrelationLedger {
  totalHops: number
  spentChars: number
  seenPromptSignatures: Set<string>
}

export class CrossBotDelegationOrchestrator {
  private readonly directory: BotFriendsDirectory
  private readonly resolveTransport: (target: BotFriendProfile) => DelegationAdapterTransport | undefined
  private readonly limits: AntiLoopLimits
  private readonly defaultTimeoutMs: number
  private readonly onOriginThreadDelivery?: (envelope: DelegationResultEnvelope) => void
  private readonly now: () => number
  private readonly rateLimiter: PairRateLimiter

  private readonly records = new Map<string, DelegationRecord>()
  private readonly idempotencyFingerprints = new Map<string, StoredIdempotencyFingerprint>()
  private readonly inFlightControllers = new Map<string, AbortController>()
  private readonly inFlightPromises = new Map<string, Promise<DelegationResultEnvelope>>()
  private readonly pendingApprovals = new Map<string, PendingApprovalExecution>()
  private readonly trustedPairs = new Set<string>()
  private readonly originThreadDeliveries = new Map<string, DelegationResultEnvelope[]>()
  private readonly batches = new Map<string, BatchState>()
  private readonly correlationLedgers = new Map<string, CorrelationLedger>()
  private readonly auditTrail: DelegationAuditRecord[] = []
  private seq = 0

  constructor(opts: OrchestratorOptions) {
    this.directory = opts.directory
    this.resolveTransport = opts.resolveTransport
    this.limits = { ...DEFAULT_ANTI_LOOP_LIMITS, ...opts.limits }
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 30_000
    this.onOriginThreadDelivery = opts.onOriginThreadDelivery
    this.now = opts.now ?? Date.now
    this.rateLimiter = new PairRateLimiter(this.now)
    for (const [caller, target] of opts.initialTrustedPairs ?? []) {
      this.trustedPairs.add(`${caller}->${target}`)
    }
  }

  /** Primary single-target delegation entry point (sync or async). */
  async delegate(request: DelegationRequest): Promise<DelegationResultEnvelope> {
    return this.executeDelegation(request, { turnIndex: 1 })
  }

  /**
   * Continues an existing isolated delegation session (`delegationConversationId` +
   * stateful `targetSessionId`) with a new idempotent `requestId`, routing the
   * answer back to the same origin thread without polluting any DM history.
   */
  async followUpDelegation(input: DelegationFollowUpRequest): Promise<DelegationResultEnvelope> {
    const parent = this.records.get(input.parentRequestId)
    if (!parent || parent.callerBotId !== input.callerBotId) {
      return this.rejectEarly({
        requestId: input.requestId,
        callerBotId: input.callerBotId,
        targetBotId: parent?.targetBotId ?? 'unknown',
        origin: input.origin,
        errorCode: 'target_not_found_or_unauthorized',
        errorMessage: 'Parent delegation session not found or not owned by caller.'
      })
    }

    if (parent.status !== 'completed') {
      return this.rejectEarly({
        requestId: input.requestId,
        callerBotId: input.callerBotId,
        targetBotId: parent.targetBotId,
        origin: input.origin,
        errorCode: 'parent_not_completed',
        errorMessage: `Cannot follow up on parent delegation "${parent.requestId}" in status "${parent.status}"; parent must be completed.`
      })
    }

    const target = this.directory.resolveAuthorizedTarget(input.callerBotId, parent.targetBotId)
    if (!target) {
      return this.rejectEarly({
        requestId: input.requestId,
        callerBotId: input.callerBotId,
        targetBotId: parent.targetBotId,
        origin: input.origin,
        errorCode: 'target_not_found_or_unauthorized',
        errorMessage: 'Target bot is no longer authorized or accepting delegations.'
      })
    }

    if (!target.capabilities.supportsFollowUp) {
      return this.rejectEarly({
        requestId: input.requestId,
        callerBotId: input.callerBotId,
        targetBotId: parent.targetBotId,
        origin: input.origin,
        target,
        errorCode: 'follow_up_not_supported',
        errorMessage: `Target "${target.identity.displayName}" does not support follow-up turns in an isolated session.`
      })
    }

    const followUpReq: DelegationRequest = {
      requestId: input.requestId,
      callerBotId: input.callerBotId,
      callerWorkspaceId: input.callerWorkspaceId,
      targetBotId: parent.targetBotId,
      origin: input.origin,
      initiation: input.initiation,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      context: input.context,
      ...(input.explicitBridgeApproved !== undefined ? { explicitBridgeApproved: input.explicitBridgeApproved } : {})
    }

    return this.executeDelegation(followUpReq, {
      parentRequestId: parent.requestId,
      delegationConversationId: parent.delegationConversationId,
      existingSessionId: parent.targetSessionId,
      turnIndex: parent.turnIndex + 1
    })
  }

  /**
   * Parallel multi-bot inquiry (e.g. Dot asking Grok + Muse + Gemini concurrently).
   * Supports partial success, per-target errors, batch cancellation, and selective
   * retry of failed targets only.
   */
  async delegateParallel(batchRequest: DelegationParallelRequest): Promise<DelegationParallelResult> {
    const batchController = new AbortController()
    const batchSignal = composeAbortSignals([batchRequest.signal, batchController.signal])
    const requestIds: string[] = []
    const lastEnvelopes = new Map<string, DelegationResultEnvelope>()
    const sharedRootCorrelationId =
      batchRequest.chain?.rootCorrelationId ?? `corr_batch_${batchRequest.batchId}`

    const batchState: BatchState = {
      batchId: batchRequest.batchId,
      origin: batchRequest.origin,
      requestIds,
      controller: batchController,
      lastEnvelopes
    }
    this.batches.set(batchRequest.batchId, batchState)

    const promises = batchRequest.targets.map((item) => {
      const perTargetReq: DelegationRequest = {
        requestId: item.requestId,
        callerBotId: batchRequest.callerBotId,
        callerWorkspaceId: batchRequest.callerWorkspaceId,
        targetBotId: item.targetBotId,
        origin: batchRequest.origin,
        initiation: batchRequest.initiation,
        mode: 'sync',
        ...(batchRequest.timeoutMs !== undefined ? { timeoutMs: batchRequest.timeoutMs } : {}),
        signal: batchSignal.signal,
        context: {
          ...batchRequest.sharedContext,
          prompt: item.promptOverride ?? batchRequest.sharedContext.prompt
        },
        ...(batchRequest.chain ? { chain: batchRequest.chain } : {}),
        ...(item.explicitBridgeApproved !== undefined ? { explicitBridgeApproved: item.explicitBridgeApproved } : {}),
        ...(batchRequest.maxAutoRetries !== undefined ? { maxAutoRetries: batchRequest.maxAutoRetries } : {})
      }
      requestIds.push(item.requestId)
      return this.executeDelegation(perTargetReq, {
        batchId: batchRequest.batchId,
        rootCorrelationIdOverride: sharedRootCorrelationId,
        turnIndex: 1
      }).then((env) => {
        lastEnvelopes.set(item.requestId, env)
        return env
      })
    })

    try {
      const results = await Promise.all(promises)
      return summarizeBatch(batchRequest.batchId, batchRequest.origin, results)
    } finally {
      batchSignal.cleanup()
    }
  }

  /** Cancels every in-flight target inside a parallel fan-out batch. */
  cancelParallel(batchId: string): boolean {
    const batch = this.batches.get(batchId)
    if (!batch) return false
    batch.controller.abort()
    for (const reqId of batch.requestIds) {
      this.cancelDelegation(reqId)
    }
    return true
  }

  /**
   * Selectively retries ONLY failed / timed-out / cancelled targets inside a
   * parallel batch while preserving already-completed results untouched.
   */
  async retryFailedInParallel(batchId: string): Promise<DelegationParallelResult | undefined> {
    const batch = this.batches.get(batchId)
    if (!batch) return undefined

    const results = await Promise.all(
      batch.requestIds.map(async (reqId) => {
        const rec = this.records.get(reqId)
        if (!rec) {
          const fallback = batch.lastEnvelopes.get(reqId)
          if (fallback) return fallback
          throw new Error(`Missing batch record ${reqId}`)
        }
        if (rec.status === 'completed') {
          return toEnvelope(rec, true)
        }
        if (
          (rec.status === 'failed' || rec.status === 'timed_out' || rec.status === 'cancelled') &&
          (!rec.approvalRequired || rec.approvalGranted)
        ) {
          const retried = await this.retryDelegation(reqId)
          batch.lastEnvelopes.set(reqId, retried)
          return retried
        }
        return toEnvelope(rec, true)
      })
    )

    return summarizeBatch(batch.batchId, batch.origin, results)
  }

  /** Cancels a single in-flight delegation and propagates abort to its adapter transport. */
  cancelDelegation(requestId: string): boolean {
    const rec = this.records.get(requestId)
    if (!rec) return false
    if (rec.status === 'completed' || rec.status === 'denied' || rec.status === 'rejected') {
      return false
    }
    const controller = this.inFlightControllers.get(requestId)
    if (controller) {
      controller.abort()
    }
    if (rec.status === 'pending_approval' && rec.approvalId) {
      const pending = this.pendingApprovals.get(rec.approvalId)
      if (pending) {
        pending.approval.status = 'denied'
        pending.approval.resolvedAtMs = this.now()
        this.pendingApprovals.delete(rec.approvalId)
      }
    }
    rec.status = 'cancelled'
    rec.errorCode = 'cancelled'
    rec.errorMessage = 'Delegation was cancelled by caller or user.'
    rec.updatedAtMs = this.now()
    rec.completedAtMs = rec.updatedAtMs
    rec.latencyMs = rec.completedAtMs - rec.createdAtMs
    this.recordAudit(rec, 'dispatch_cancelled', 'Cancelled by caller', 'cancelled')
    this.deliverToOriginThread(toEnvelope(rec, false))
    return true
  }

  /**
   * Retries a failed/timed-out/cancelled delegation safely.
   * Refuses blind retry if the downstream provider already acknowledged receipt
   * (`providerAccepted === true`) unless caller explicitly sets `allowAfterAccept`.
   */
  async retryDelegation(
    requestId: string,
    opts: { allowAfterAccept?: boolean; timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<DelegationResultEnvelope> {
    const rec = this.records.get(requestId)
    if (!rec) {
      return this.rejectEarly({
        requestId,
        callerBotId: 'unknown',
        targetBotId: 'unknown',
        origin: { conversationId: 'unknown', threadId: 'unknown', originMessageId: 'unknown', conversationKind: 'dm' },
        errorCode: 'invalid_request',
        errorMessage: `Unknown delegation requestId "${requestId}".`
      })
    }
    if (rec.status === 'completed') {
      return toEnvelope(rec, true)
    }
    if (rec.status === 'pending_approval') {
      const msg = 'Cannot retry delegation while human approval is still pending.'
      this.recordAudit(rec, 'guardrail_blocked', msg, 'approval_required')
      return {
        ...toEnvelope(rec, false),
        errorCode: 'approval_required',
        errorMessage: msg
      }
    }
    if (rec.status === 'running' || rec.status === 'queued' || this.inFlightPromises.has(requestId)) {
      const msg = `Cannot retry delegation while it is in "${rec.status}" state.`
      this.recordAudit(rec, 'guardrail_blocked', msg, 'retry_not_allowed')
      return {
        ...toEnvelope(rec, false),
        errorCode: 'retry_not_allowed',
        errorMessage: msg
      }
    }
    if (rec.status === 'denied' || rec.status === 'rejected') {
      const msg = `Cannot retry delegation in terminal "${rec.status}" state.`
      this.recordAudit(rec, 'guardrail_blocked', msg, 'retry_not_allowed')
      return {
        ...toEnvelope(rec, false),
        errorCode: 'retry_not_allowed',
        errorMessage: msg
      }
    }
    if ((rec.approvalRequired || rec.approvalId !== undefined) && !rec.approvalGranted) {
      const msg = 'Cannot retry delegation whose required human approval was not granted.'
      this.recordAudit(rec, 'guardrail_blocked', msg, 'approval_required')
      return {
        ...toEnvelope(rec, false),
        errorCode: 'approval_required',
        errorMessage: msg
      }
    }
    if (rec.providerAccepted && !opts.allowAfterAccept) {
      rec.errorCode = 'provider_accepted_retry_unsafe'
      rec.errorMessage =
        'Target provider already accepted the previous attempt; blind retry blocked to prevent duplicate send.'
      rec.updatedAtMs = this.now()
      this.recordAudit(rec, 'guardrail_blocked', rec.errorMessage, 'provider_accepted_retry_unsafe')
      return toEnvelope(rec, false)
    }
    const target = this.directory.resolveAuthorizedTarget(rec.callerBotId, rec.targetBotId)
    if (!target) {
      rec.status = 'rejected'
      rec.errorCode = 'target_not_found_or_unauthorized'
      rec.errorMessage = 'Target bot is no longer authorized.'
      rec.updatedAtMs = this.now()
      return toEnvelope(rec, false)
    }
    const prompt = this.lastPrompts.get(requestId)
    if (!prompt) {
      const msg = 'Sanitized delegation payload is unavailable for retry.'
      this.recordAudit(rec, 'guardrail_blocked', msg, 'invalid_request')
      return {
        ...toEnvelope(rec, false),
        errorCode: 'invalid_request',
        errorMessage: msg
      }
    }
    const snippets = this.lastSnippets.get(requestId) ?? []
    const artifacts = this.lastArtifacts.get(requestId) ?? []

    this.recordAudit(rec, 'dispatch_retried', `Manual retry attempt #${rec.attempts + 1}`)
    return this.runTransportWithRetries({
      rec,
      target,
      prompt,
      authorizedSnippets: snippets,
      artifactRefs: artifacts,
      timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
      parentSignal: opts.signal,
      maxAutoRetries: 0
    })
  }

  /** Resolves a pending human approval card (`approve` resumes dispatch; `deny` terminates). */
  async resolveApproval(
    approvalId: string,
    decision: 'approve' | 'deny',
    opts: { rememberTrustedPair?: boolean } = {}
  ): Promise<DelegationResultEnvelope | undefined> {
    const pending = this.pendingApprovals.get(approvalId)
    if (!pending) return undefined
    this.pendingApprovals.delete(approvalId)

    const rec = this.records.get(pending.request.requestId)
    if (!rec) return undefined

    pending.approval.resolvedAtMs = this.now()
    if (decision === 'deny') {
      pending.approval.status = 'denied'
      rec.status = 'denied'
      rec.errorCode = 'approval_denied'
      rec.errorMessage = 'User denied cross-bot delegation approval.'
      rec.updatedAtMs = this.now()
      rec.completedAtMs = rec.updatedAtMs
      rec.latencyMs = rec.completedAtMs - rec.createdAtMs
      this.recordAudit(rec, 'approval_denied', `Denied approval ${approvalId}`, 'approval_denied')
      const env = toEnvelope(rec, false)
      this.deliverToOriginThread(env)
      return env
    }

    pending.approval.status = 'approved'
    rec.approvalGranted = true
    if (opts.rememberTrustedPair ?? true) {
      this.trustedPairs.add(`${pending.request.callerBotId}->${pending.request.targetBotId}`)
    }
    this.recordAudit(rec, 'approval_approved', `Approved ${approvalId}`)

    return this.runTransportWithRetries({
      rec,
      target: pending.target,
      prompt: pending.sanitizedPrompt,
      authorizedSnippets: pending.authorizedSnippets ?? [],
      artifactRefs: pending.artifactRefs ?? [],
      timeoutMs: pending.request.timeoutMs ?? this.defaultTimeoutMs,
      parentSignal: pending.request.signal,
      maxAutoRetries: pending.request.maxAutoRetries ?? 0
    })
  }

  getDelegation(requestId: string): DelegationRecord | undefined {
    const found = this.records.get(requestId)
    return found ? { ...found, attribution: { ...found.attribution }, chain: { ...found.chain } } : undefined
  }

  /** Awaits completion of an async delegation handle (useful in tests & callers). */
  async waitForDelegation(requestId: string): Promise<DelegationResultEnvelope | undefined> {
    const inflight = this.inFlightPromises.get(requestId)
    if (inflight) return inflight
    const rec = this.records.get(requestId)
    return rec ? toEnvelope(rec, true) : undefined
  }

  listPendingApprovals(): DelegationApprovalRecord[] {
    return [...this.pendingApprovals.values()].map((item) => ({
      ...item.approval,
      reasons: [...item.approval.reasons]
    }))
  }

  listResultsForOriginThread(conversationId: string, threadId: string): DelegationResultEnvelope[] {
    return [...(this.originThreadDeliveries.get(`${conversationId}::${threadId}`) ?? [])]
  }

  listAuditLog(): DelegationAuditRecord[] {
    return this.auditTrail.map((entry) => ({ ...entry }))
  }

  /* ------------------------------------------------------------------------ */
  /* Internal Execution Pipeline                                              */
  /* ------------------------------------------------------------------------ */

  private readonly lastPrompts = new Map<string, string>()
  private readonly lastSnippets = new Map<string, DelegationRequest['context']['authorizedSnippets']>()
  private readonly lastArtifacts = new Map<string, DelegationRequest['context']['artifactRefs']>()

  private async executeDelegation(
    request: DelegationRequest,
    meta: {
      batchId?: string
      rootCorrelationIdOverride?: string
      parentRequestId?: string
      delegationConversationId?: string
      existingSessionId?: string
      turnIndex: number
    }
  ): Promise<DelegationResultEnvelope> {
    const requestId = request.requestId.trim()
    if (!requestId) {
      return this.rejectEarly({
        requestId: 'invalid',
        callerBotId: request.callerBotId,
        targetBotId: request.targetBotId,
        origin: request.origin,
        batchId: meta.batchId,
        errorCode: 'invalid_request',
        errorMessage: 'requestId must be a non-empty string.'
      })
    }

    const promptSig = computePromptSignature(request.targetBotId, request.context.prompt ?? '')

    // 1. Idempotency check (same request_id must NEVER trigger a duplicate send)
    const existingRecord = this.records.get(requestId)
    if (existingRecord) {
      const fp = this.idempotencyFingerprints.get(requestId)
      const conflicts =
        !fp ||
        fp.callerBotId !== request.callerBotId ||
        fp.targetBotId !== request.targetBotId ||
        fp.originConversationId !== request.origin.conversationId ||
        fp.originThreadId !== request.origin.threadId ||
        fp.promptSignature !== promptSig

      if (conflicts) {
        this.recordAudit(
          existingRecord,
          'idempotency_conflict',
          `Conflicting payload reused requestId=${requestId}`,
          'idempotency_conflict'
        )
        return {
          ...toEnvelope(existingRecord, false),
          status: 'rejected',
          errorCode: 'idempotency_conflict',
          errorMessage: `requestId "${requestId}" was already used with a different target/origin/prompt.`
        }
      }

      this.recordAudit(existingRecord, 'idempotency_hit', `Reused cached delegation for requestId=${requestId}`)
      const inFlight = this.inFlightPromises.get(requestId)
      if (inFlight && (request.mode ?? 'sync') === 'sync') {
        const settled = await inFlight
        return { ...settled, reusedFromIdempotency: true }
      }
      return toEnvelope(existingRecord, true)
    }

    // 2. Authorization check (fail-closed, non-enumerating)
    const target = this.directory.resolveAuthorizedTarget(request.callerBotId, request.targetBotId)
    if (!target) {
      return this.rejectEarly({
        requestId,
        callerBotId: request.callerBotId,
        targetBotId: request.targetBotId,
        origin: request.origin,
        batchId: meta.batchId,
        errorCode: 'target_not_found_or_unauthorized',
        errorMessage: 'Target bot is not found, disabled, not accepting delegations, or not authorized for this caller.'
      })
    }

    // 3. Context minimization & secret/history tripwires
    const ctxCheck = validateAndMinimizeContext(request.context)
    if (!ctxCheck.ok) {
      return this.rejectEarly({
        requestId,
        callerBotId: request.callerBotId,
        targetBotId: request.targetBotId,
        origin: request.origin,
        batchId: meta.batchId,
        target,
        errorCode: ctxCheck.errorCode ?? 'invalid_request',
        errorMessage: ctxCheck.errorMessage ?? 'Invalid delegation context.'
      })
    }

    // 4. Compliant transport / degradation checks (never pretend non-MCP official bots auto-connect)
    if (target.capabilities.transportMode === 'unsupported') {
      return this.rejectEarly({
        requestId,
        callerBotId: request.callerBotId,
        targetBotId: request.targetBotId,
        origin: request.origin,
        batchId: meta.batchId,
        target,
        errorCode: 'unsupported_transport',
        errorMessage:
          target.capabilities.degradationReason ??
          `Platform "${target.identity.platformId}" does not support compliant cross-bot delegation.`,
        degradationNotice: target.capabilities.degradationReason
      })
    }

    // 5. Anti-loop, depth, hop, budget & duplicate-prompt guardrails (accumulated per rootCorrelationId)
    const rootCorrelationId =
      request.chain?.rootCorrelationId ?? meta.rootCorrelationIdOverride ?? `corr_${requestId}`
    const existingLedger = this.correlationLedgers.get(rootCorrelationId)
    const mergedIncomingChain = existingLedger
      ? {
          rootCorrelationId,
          visitedBotIds: request.chain?.visitedBotIds ?? [request.callerBotId],
          depth: request.chain?.depth ?? 0,
          totalHops: Math.max(request.chain?.totalHops ?? 0, existingLedger.totalHops),
          spentChars: Math.max(request.chain?.spentChars ?? 0, existingLedger.spentChars),
          seenPromptSignatures: Array.from(
            new Set([...(request.chain?.seenPromptSignatures ?? []), ...existingLedger.seenPromptSignatures])
          )
        }
      : request.chain
        ? { ...request.chain, rootCorrelationId }
        : {
            rootCorrelationId,
            visitedBotIds: [request.callerBotId],
            depth: 0,
            totalHops: 0,
            spentChars: 0,
            seenPromptSignatures: []
          }

    const chainCheck = evaluateDelegationChain({
      callerBotId: request.callerBotId,
      targetBotId: request.targetBotId,
      prompt: ctxCheck.sanitizedPrompt,
      rootCorrelationIdFallback: rootCorrelationId,
      incomingChain: mergedIncomingChain,
      limits: this.limits
    })
    if (!chainCheck.allowed) {
      return this.rejectEarly({
        requestId,
        callerBotId: request.callerBotId,
        targetBotId: request.targetBotId,
        origin: request.origin,
        batchId: meta.batchId,
        target,
        chain: chainCheck.nextChain,
        errorCode: chainCheck.errorCode ?? 'loop_cycle_detected',
        errorMessage: chainCheck.errorMessage ?? 'Delegation loop detected.'
      })
    }

    // 6. Rolling pair rate limit
    if (
      !this.rateLimiter.checkAndConsume(
        request.callerBotId,
        request.targetBotId,
        this.limits.maxCallsPerPairPerWindow,
        this.limits.rateLimitWindowMs
      )
    ) {
      return this.rejectEarly({
        requestId,
        callerBotId: request.callerBotId,
        targetBotId: request.targetBotId,
        origin: request.origin,
        batchId: meta.batchId,
        target,
        chain: chainCheck.nextChain,
        errorCode: 'rate_limit_exceeded',
        errorMessage: `Rate limit exceeded for ${request.callerBotId} -> ${request.targetBotId}.`
      })
    }

    // Atomically commit hop & budget consumption to the correlation ledger before any await
    const ledger: CorrelationLedger = existingLedger ?? {
      totalHops: 0,
      spentChars: 0,
      seenPromptSignatures: new Set<string>()
    }
    ledger.totalHops = chainCheck.nextChain.totalHops
    ledger.spentChars = chainCheck.nextChain.spentChars
    for (const sig of chainCheck.nextChain.seenPromptSignatures) {
      ledger.seenPromptSignatures.add(sig)
    }
    this.correlationLedgers.set(rootCorrelationId, ledger)

    // 7. Create isolated delegation record and register idempotency fingerprint
    const now = this.now()
    const delegationConversationId = meta.delegationConversationId ?? this.nextId('dconv')
    const attribution = buildAttribution(request.callerBotId, target)

    const record: DelegationRecord = {
      requestId,
      ...(meta.batchId ? { batchId: meta.batchId } : {}),
      ...(meta.parentRequestId ? { parentRequestId: meta.parentRequestId } : {}),
      turnIndex: meta.turnIndex,
      callerBotId: request.callerBotId,
      targetBotId: request.targetBotId,
      origin: { ...request.origin },
      delegationConversationId,
      ...(meta.existingSessionId ? { targetSessionId: meta.existingSessionId } : {}),
      status: 'queued',
      attempts: 0,
      providerAccepted: false,
      approvalRequired: false,
      approvalGranted: true,
      createdAtMs: now,
      updatedAtMs: now,
      ...(target.capabilities.degradationReason ? { degradationNotice: target.capabilities.degradationReason } : {}),
      attribution,
      chain: chainCheck.nextChain,
      contextSummary: {
        promptChars: ctxCheck.sanitizedPrompt.length,
        authorizedSnippetCount: ctxCheck.authorizedSnippets.length,
        artifactRefCount: ctxCheck.artifactRefs.length,
        redactedSecretsCount: ctxCheck.redactedSecretsCount
      }
    }

    this.records.set(requestId, record)
    this.idempotencyFingerprints.set(requestId, {
      callerBotId: request.callerBotId,
      targetBotId: request.targetBotId,
      originConversationId: request.origin.conversationId,
      originThreadId: request.origin.threadId,
      promptSignature: promptSig
    })
    this.lastPrompts.set(requestId, ctxCheck.sanitizedPrompt)
    this.lastSnippets.set(requestId, ctxCheck.authorizedSnippets)
    this.lastArtifacts.set(requestId, ctxCheck.artifactRefs)
    this.recordAudit(record, 'delegation_requested', ctxCheck.sanitizedPrompt)

    // 8. Policy / human approval gate
    const pairKey = `${request.callerBotId}->${request.targetBotId}`
    const approvalReasons = evaluateApprovalReasons({
      callerWorkspaceId: request.callerWorkspaceId,
      target,
      initiation: request.initiation,
      isNewRecipient: !this.trustedPairs.has(pairKey),
      containsSensitiveData: Boolean(request.context.containsSensitiveData),
      isHighRisk: ctxCheck.isHighRisk,
      explicitBridgeApproved: Boolean(request.explicitBridgeApproved)
    })

    if (approvalReasons.length > 0) {
      const approvalId = this.nextId('appr')
      const approval: DelegationApprovalRecord = {
        approvalId,
        requestId,
        callerBotId: request.callerBotId,
        targetBotId: request.targetBotId,
        targetDisplayName: target.identity.displayName,
        reasons: approvalReasons,
        redactedPromptPreview: sanitizeAuditSummary(ctxCheck.sanitizedPrompt, 240),
        snippetCount: ctxCheck.authorizedSnippets.length,
        artifactCount: ctxCheck.artifactRefs.length,
        status: 'pending',
        createdAtMs: now
      }
      record.status = 'pending_approval'
      record.approvalId = approvalId
      record.approvalRequired = true
      record.approvalGranted = false
      record.updatedAtMs = now
      this.pendingApprovals.set(approvalId, {
        approval,
        request,
        target,
        sanitizedPrompt: ctxCheck.sanitizedPrompt,
        authorizedSnippets: ctxCheck.authorizedSnippets,
        artifactRefs: ctxCheck.artifactRefs
      })
      this.recordAudit(record, 'approval_requested', `Approval required: ${approvalReasons.join(', ')}`)
      const env = toEnvelope(record, false)
      this.deliverToOriginThread(env)
      return env
    }

    // 9. Execute transport (sync or async)
    const runPromise = this.runTransportWithRetries({
      rec: record,
      target,
      prompt: ctxCheck.sanitizedPrompt,
      authorizedSnippets: ctxCheck.authorizedSnippets,
      artifactRefs: ctxCheck.artifactRefs,
      timeoutMs: request.timeoutMs ?? this.defaultTimeoutMs,
      parentSignal: request.signal,
      maxAutoRetries: request.maxAutoRetries ?? 0
    })

    if ((request.mode ?? 'sync') === 'async') {
      void runPromise.catch(() => undefined)
      return toEnvelope(record, false)
    }

    return runPromise
  }

  private async runTransportWithRetries(input: {
    rec: DelegationRecord
    target: BotFriendProfile
    prompt: string
    authorizedSnippets: DelegationRequest['context']['authorizedSnippets']
    artifactRefs: DelegationRequest['context']['artifactRefs']
    timeoutMs: number
    parentSignal?: AbortSignal
    maxAutoRetries: number
  }): Promise<DelegationResultEnvelope> {
    const { rec, target } = input

    if (target.onlineStatus === 'offline') {
      rec.status = 'failed'
      rec.errorCode = 'target_offline'
      rec.errorMessage = `Target bot "${target.identity.displayName}" is currently offline.`
      rec.updatedAtMs = this.now()
      rec.completedAtMs = rec.updatedAtMs
      rec.latencyMs = rec.completedAtMs - rec.createdAtMs
      this.recordAudit(rec, 'dispatch_failed', rec.errorMessage, 'target_offline')
      const env = toEnvelope(rec, false)
      this.deliverToOriginThread(env)
      return env
    }

    const transport = this.resolveTransport(target)
    if (!transport) {
      rec.status = 'failed'
      rec.errorCode = 'unsupported_transport'
      rec.errorMessage = `No adapter transport registered for "${target.identity.platformId}".`
      rec.updatedAtMs = this.now()
      rec.completedAtMs = rec.updatedAtMs
      rec.latencyMs = rec.completedAtMs - rec.createdAtMs
      this.recordAudit(rec, 'dispatch_failed', rec.errorMessage, 'unsupported_transport')
      const env = toEnvelope(rec, false)
      this.deliverToOriginThread(env)
      return env
    }

    const executeLoop = async (): Promise<DelegationResultEnvelope> => {
      const maxAttempts = Math.max(1, 1 + input.maxAutoRetries)

      for (let attemptOffset = 0; attemptOffset < maxAttempts; attemptOffset += 1) {
        if (rec.status === 'cancelled' || input.parentSignal?.aborted) {
          return this.finalizeCancelled(rec)
        }

        rec.attempts += 1
        rec.status = 'running'
        rec.errorCode = undefined
        rec.errorMessage = undefined
        rec.updatedAtMs = this.now()
        this.recordAudit(rec, 'dispatch_started', `Attempt #${rec.attempts} via ${transport.transportId}`)

        const attemptController = new AbortController()
        const timeoutController = new AbortController()
        const timer = setTimeout(() => timeoutController.abort(), input.timeoutMs)
        this.inFlightControllers.set(rec.requestId, attemptController)
        const composite = composeAbortSignals([input.parentSignal, attemptController.signal, timeoutController.signal])

        try {
          const output = await raceWithAbort(
            transport.dispatch({
              requestId: rec.requestId,
              attempt: rec.attempts,
              target,
              delegationConversationId: rec.delegationConversationId,
              ...(rec.targetSessionId ? { existingSessionId: rec.targetSessionId } : {}),
              prompt: input.prompt,
              authorizedSnippets: input.authorizedSnippets ?? [],
              artifactRefs: input.artifactRefs ?? [],
              signal: composite.signal,
              onAccepted: (sessionId?: string) => {
                rec.providerAccepted = true
                if (sessionId) rec.targetSessionId = sessionId
                rec.updatedAtMs = this.now()
                this.recordAudit(rec, 'dispatch_accepted', `Accepted by ${target.identity.platformId}`)
              }
            }),
            composite.signal
          )

          if (isRecordCancelled(rec) || input.parentSignal?.aborted || attemptController.signal.aborted) {
            return this.finalizeCancelled(rec)
          }

          rec.providerAccepted = true
          if (output.sessionId) rec.targetSessionId = output.sessionId
          rec.status = 'completed'
          rec.rawResponse = output.text
          rec.quotedForCaller = frameUntrustedBotReply(
            `${target.identity.displayName} (${target.identity.platformId})`,
            output.text
          )
          rec.updatedAtMs = this.now()
          rec.completedAtMs = rec.updatedAtMs
          rec.latencyMs = rec.completedAtMs - rec.createdAtMs
          this.recordAudit(rec, 'dispatch_completed', `Completed in ${rec.latencyMs}ms`)
          const env = toEnvelope(rec, false)
          this.deliverToOriginThread(env)
          return env
        } catch (err: unknown) {
          const timedOut = timeoutController.signal.aborted && !attemptController.signal.aborted && !input.parentSignal?.aborted
          const cancelled = isRecordCancelled(rec) || attemptController.signal.aborted || Boolean(input.parentSignal?.aborted)

          if (cancelled) {
            return this.finalizeCancelled(rec)
          }

          const message = err instanceof Error ? err.message : String(err)
          const canRetry = !rec.providerAccepted && attemptOffset + 1 < maxAttempts
          if (canRetry) {
            this.recordAudit(
              rec,
              'dispatch_retried',
              `Pre-accept failure (${timedOut ? 'timeout' : message}); retrying`,
              timedOut ? 'timeout' : 'provider_error'
            )
            continue
          }

          rec.status = timedOut ? 'timed_out' : 'failed'
          rec.errorCode = timedOut ? 'timeout' : 'provider_error'
          rec.errorMessage = timedOut
            ? `Delegation to "${target.identity.displayName}" timed out after ${input.timeoutMs}ms.`
            : message
          rec.updatedAtMs = this.now()
          rec.completedAtMs = rec.updatedAtMs
          rec.latencyMs = rec.completedAtMs - rec.createdAtMs
          this.recordAudit(
            rec,
            timedOut ? 'dispatch_timed_out' : 'dispatch_failed',
            rec.errorMessage,
            rec.errorCode
          )
          const env = toEnvelope(rec, false)
          this.deliverToOriginThread(env)
          return env
        } finally {
          clearTimeout(timer)
          composite.cleanup()
          if (this.inFlightControllers.get(rec.requestId) === attemptController) {
            this.inFlightControllers.delete(rec.requestId)
          }
        }
      }

      return toEnvelope(rec, false)
    }

    const promise = executeLoop().finally(() => {
      this.inFlightPromises.delete(rec.requestId)
    })
    this.inFlightPromises.set(rec.requestId, promise)
    return promise
  }

  private finalizeCancelled(rec: DelegationRecord): DelegationResultEnvelope {
    if (rec.status !== 'cancelled') {
      rec.status = 'cancelled'
      rec.errorCode = 'cancelled'
      rec.errorMessage = 'Delegation was cancelled.'
      rec.updatedAtMs = this.now()
      rec.completedAtMs = rec.updatedAtMs
      rec.latencyMs = rec.completedAtMs - rec.createdAtMs
      this.recordAudit(rec, 'dispatch_cancelled', 'Cancelled during execution', 'cancelled')
      this.deliverToOriginThread(toEnvelope(rec, false))
    }
    return toEnvelope(rec, false)
  }

  private rejectEarly(input: {
    requestId: string
    callerBotId: string
    targetBotId: string
    origin: OriginThreadRef
    batchId?: string
    target?: BotFriendProfile
    chain?: DelegationRecord['chain']
    errorCode: DelegationErrorCode
    errorMessage: string
    degradationNotice?: string
  }): DelegationResultEnvelope {
    const now = this.now()
    const attribution: DelegationSourceAttribution = input.target
      ? buildAttribution(input.callerBotId, input.target)
      : {
          callerBotId: input.callerBotId,
          targetBotId: input.targetBotId,
          targetDisplayName: 'Unavailable Bot',
          targetPlatformId: 'custom-mcp',
          targetAccountLabel: 'redacted',
          trustLevel: 'verified_adapter',
          impersonated: false
        }

    const rec: DelegationRecord = {
      requestId: input.requestId,
      ...(input.batchId ? { batchId: input.batchId } : {}),
      turnIndex: 1,
      callerBotId: input.callerBotId,
      targetBotId: input.targetBotId,
      origin: { ...input.origin },
      delegationConversationId: 'none',
      status: 'rejected',
      attempts: 0,
      providerAccepted: false,
      approvalRequired: false,
      approvalGranted: false,
      createdAtMs: now,
      updatedAtMs: now,
      completedAtMs: now,
      latencyMs: 0,
      errorCode: input.errorCode,
      errorMessage: input.errorMessage,
      ...(input.degradationNotice ? { degradationNotice: input.degradationNotice } : {}),
      attribution,
      chain: input.chain ?? {
        rootCorrelationId: `corr_${input.requestId}`,
        visitedBotIds: [input.callerBotId],
        depth: 0,
        totalHops: 0,
        spentChars: 0,
        seenPromptSignatures: []
      },
      contextSummary: {
        promptChars: 0,
        authorizedSnippetCount: 0,
        artifactRefCount: 0,
        redactedSecretsCount: 0
      }
    }

    const event =
      input.errorCode === 'target_not_found_or_unauthorized' ? 'access_denied' : 'guardrail_blocked'
    this.recordAudit(rec, event, input.errorMessage, input.errorCode)
    const env = toEnvelope(rec, false)
    this.deliverToOriginThread(env)
    return env
  }

  private deliverToOriginThread(envelope: DelegationResultEnvelope): void {
    const key = `${envelope.origin.conversationId}::${envelope.origin.threadId}`
    const existing = this.originThreadDeliveries.get(key) ?? []
    existing.push(envelope)
    this.originThreadDeliveries.set(key, existing)
    this.onOriginThreadDelivery?.(envelope)
  }

  private recordAudit(
    rec: DelegationRecord,
    event: DelegationAuditRecord['event'],
    rawSummary: string,
    errorCode?: DelegationErrorCode
  ): void {
    this.auditTrail.push({
      auditId: this.nextId('aud'),
      timestampMs: this.now(),
      requestId: rec.requestId,
      ...(rec.batchId ? { batchId: rec.batchId } : {}),
      callerBotId: rec.callerBotId,
      targetBotId: rec.targetBotId,
      originConversationId: rec.origin.conversationId,
      originThreadId: rec.origin.threadId,
      ...(rec.delegationConversationId !== 'none'
        ? { delegationConversationId: rec.delegationConversationId }
        : {}),
      event,
      status: rec.status,
      chainDepth: rec.chain.depth,
      totalHops: rec.chain.totalHops,
      redactedSummary: sanitizeAuditSummary(rawSummary),
      ...(errorCode ? { errorCode } : {})
    })
  }

  private nextId(prefix: string): string {
    this.seq += 1
    const uuid = typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID().slice(0, 8) : `${this.seq}`
    return `${prefix}_${this.seq}_${uuid}`
  }
}

function isRecordCancelled(rec: DelegationRecord): boolean {
  return rec.status === 'cancelled'
}

function buildAttribution(callerBotId: string, target: BotFriendProfile): DelegationSourceAttribution {
  const trustLevel: DelegationSourceAttribution['trustLevel'] =
    target.capabilities.transportMode === 'explicit_bridge_only' ? 'explicit_bridge' : 'verified_adapter'

  return {
    callerBotId,
    targetBotId: target.identity.botId,
    targetDisplayName: target.identity.displayName,
    targetPlatformId: target.identity.platformId as BotPlatformId,
    targetAccountLabel: target.identity.accountLabel,
    ...(target.identity.modelVersion ? { targetModelVersion: target.identity.modelVersion } : {}),
    trustLevel,
    impersonated: false
  }
}

function toEnvelope(rec: DelegationRecord, reusedFromIdempotency: boolean): DelegationResultEnvelope {
  return {
    requestId: rec.requestId,
    ...(rec.batchId ? { batchId: rec.batchId } : {}),
    origin: { ...rec.origin },
    delegationConversationId: rec.delegationConversationId,
    ...(rec.targetSessionId ? { targetSessionId: rec.targetSessionId } : {}),
    status: rec.status,
    reusedFromIdempotency,
    attempts: rec.attempts,
    ...(rec.latencyMs !== undefined ? { latencyMs: rec.latencyMs } : {}),
    ...(rec.rawResponse !== undefined ? { rawResponse: rec.rawResponse } : {}),
    ...(rec.quotedForCaller !== undefined ? { quotedForCaller: rec.quotedForCaller } : {}),
    ...(rec.errorCode ? { errorCode: rec.errorCode } : {}),
    ...(rec.errorMessage ? { errorMessage: rec.errorMessage } : {}),
    ...(rec.approvalId ? { approvalId: rec.approvalId } : {}),
    approvalRequired: rec.approvalRequired,
    approvalGranted: rec.approvalGranted,
    ...(rec.degradationNotice ? { degradationNotice: rec.degradationNotice } : {}),
    attribution: { ...rec.attribution }
  }
}

function summarizeBatch(
  batchId: string,
  origin: OriginThreadRef,
  results: readonly DelegationResultEnvelope[]
): DelegationParallelResult {
  const succeededCount = results.filter((r) => r.status === 'completed').length
  const pendingApprovalCount = results.filter((r) => r.status === 'pending_approval').length
  const cancelledCount = results.filter((r) => r.status === 'cancelled').length
  const failedCount = results.filter(
    (r) => r.status === 'failed' || r.status === 'timed_out' || r.status === 'rejected' || r.status === 'denied'
  ).length

  let status: DelegationParallelResult['status']
  if (succeededCount === results.length && results.length > 0) {
    status = 'completed'
  } else if (succeededCount > 0) {
    status = 'partial_success'
  } else if (pendingApprovalCount > 0) {
    status = 'pending_approval'
  } else if (cancelledCount === results.length && results.length > 0) {
    status = 'cancelled'
  } else {
    status = 'failed'
  }

  return {
    batchId,
    origin: { ...origin },
    status,
    totalTargets: results.length,
    succeededCount,
    failedCount,
    pendingApprovalCount,
    cancelledCount,
    results
  }
}

function composeAbortSignals(signals: ReadonlyArray<AbortSignal | undefined>): {
  signal: AbortSignal
  cleanup: () => void
} {
  const controller = new AbortController()
  const active = signals.filter((s): s is AbortSignal => Boolean(s))
  const listeners: Array<{ signal: AbortSignal; fn: () => void }> = []

  for (const s of active) {
    if (s.aborted) {
      controller.abort()
      return { signal: controller.signal, cleanup: () => undefined }
    }
    const fn = () => controller.abort()
    s.addEventListener('abort', fn, { once: true })
    listeners.push({ signal: s, fn })
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      for (const item of listeners) {
        item.signal.removeEventListener('abort', item.fn)
      }
    }
  }
}

function raceWithAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error('Aborted'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('Aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}
