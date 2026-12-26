/**
 * Cross-Bot Private Delegation Guard & Authorized Bot Directory Filter (v1.1)
 *
 * Pure, fail-closed security and governance logic:
 * 1. Authorized Bot Directory visibility filtering (anti-enumeration for bots)
 * 2. Downward-only budget clamping (`Math.min(serverMax, requested)`) — callers can NEVER raise caps
 * 3. Server-authoritative chain hop counts & trace validation (blocks parallel fan-out storms)
 * 4. Scoped idempotency AFTER auth bound to `(tenantId, accountId, callerId, requestId)`
 * 5. Adapter capability enforcement (`isolatedDelegation === 'none'` blocked by default)
 * 6. Artifact ACL verification + minimal authorized context trimming & secret redaction
 * 7. Scoped Trust Lease (DEC-103 C) — instruction-only, read-only target, conversation-bound, TTL <= 7d
 * 8. SHA-256 fingerprints & audit IDs (zero 32-bit FNV in security paths)
 */

import { estimateTokens, isVisibleToBot, utf8ByteLength } from './contextCompiler.ts'
import { sha256Hex } from './crypto.ts'
import type {
  Artifact,
  BotDirectoryEntry,
  DelegationAuditRecord,
  DelegationBudget,
  DelegationContextExcerpt,
  DelegationContextSlice,
  DelegationGuardDenyCode,
  DelegationRequest,
  DelegationResponse,
  DelegationScopedLease,
  DelegationSensitivityLevel,
  DelegationTraceHop,
  HubPrincipalKind
} from './types.ts'

export const DEFAULT_DELEGATION_BUDGET: DelegationBudget = {
  maxDepth: 3,
  maxTotalHops: 8,
  maxRoundsPerChain: 6,
  maxTokensPerRequest: 4_000,
  maxContextChars: 8_000,
  maxAttachments: 4,
  timeoutMs: 90_000
}

/** Maximum TTL for a Scoped Trust Lease (7 days, DEC-103 C). */
export const MAX_SCOPED_LEASE_TTL_MS = 7 * 24 * 60 * 60 * 1_000

const SENSITIVITY_RANK: Record<DelegationSensitivityLevel, number> = {
  normal: 0,
  sensitive: 1,
  cross_workspace: 2
}

/* -------------------------------------------------------------------------- */
/* Secret Redaction                                                           */
/* -------------------------------------------------------------------------- */

const SECRET_PATTERNS: readonly RegExp[] = [
  /\beyJ[A-Za-z0-9+/=_-]{6,}(?:\.[A-Za-z0-9_-]+){0,2}\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\b(?:sk|pk|rk|ak|xai|xox[baprs]|ghp|gho|ghu|ghs|ghr|github_pat|glpat|hf|AIza)[-_][A-Za-z0-9_-]{8,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|cookie|__Secure-1PSID|OSID)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&}\]]+)/gi
]

export function redactSecretsInText(raw: string): { text: string; redactedCount: number } {
  let text = raw
  let redactedCount = 0
  for (const pattern of SECRET_PATTERNS) {
    const fresh = new RegExp(pattern.source, pattern.flags)
    text = text.replace(fresh, (match) => {
      if (match.includes('[REDACTED]')) return match
      redactedCount++
      return '[REDACTED]'
    })
  }
  return { text, redactedCount }
}

/* -------------------------------------------------------------------------- */
/* Authorized Bot Directory Visibility (Anti-Enumeration)                     */
/* -------------------------------------------------------------------------- */

export interface DirectoryCaller {
  kind: HubPrincipalKind
  tenantId: string
  /** Required when `kind === 'bot'`. */
  botId?: string
}

/**
 * Filters the Bot Directory strictly to entries within the caller's tenant that
 * the caller is authorized to see. Unauthorized accounts are omitted completely.
 */
export function filterVisibleBots(
  directory: readonly BotDirectoryEntry[],
  caller: DirectoryCaller
): BotDirectoryEntry[] {
  if (caller.kind === 'system') return []
  if (caller.kind === 'human') {
    return directory.filter(
      (entry) => entry.tenantId === caller.tenantId && entry.enabled && entry.visibilityPolicy.allowHumanDirect
    )
  }
  const callerBotId = caller.botId?.trim()
  if (!callerBotId) return []
  return directory.filter(
    (entry) =>
      entry.tenantId === caller.tenantId &&
      entry.enabled &&
      entry.acceptsDelegation &&
      entry.botId !== callerBotId &&
      entry.visibilityPolicy.allowedCallerBotIds.includes(callerBotId)
  )
}

export function resolveAuthorizedTarget(
  directory: readonly BotDirectoryEntry[],
  caller: DirectoryCaller,
  targetBotId: string
): BotDirectoryEntry | undefined {
  const visible = filterVisibleBots(directory, caller)
  return visible.find((entry) => entry.botId === targetBotId)
}

/* -------------------------------------------------------------------------- */
/* Minimal Authorized Context Trimming                                        */
/* -------------------------------------------------------------------------- */

export interface TrimmedDelegationContext {
  explicitInstruction: string
  excerpts: readonly DelegationContextExcerpt[]
  authorizedArtifactIds: readonly string[]
  droppedExcerptCount: number
  droppedArtifactCount: number
  redactedSecretCount: number
  transmittedBytes: number
  estimatedTokens: number
}

export function trimDelegationContext(
  context: DelegationContextSlice,
  budget: DelegationBudget
): TrimmedDelegationContext {
  let redactedSecretCount = 0
  const instrRedacted = redactSecretsInText(context.explicitInstruction.trim())
  redactedSecretCount += instrRedacted.redactedCount

  const allowSet = context.authorizedExcerptIds ? new Set(context.authorizedExcerptIds) : new Set<string>()
  const keptExcerpts: DelegationContextExcerpt[] = []
  let droppedExcerptCount = 0
  let usedExcerptChars = 0

  for (const excerpt of context.excerpts ?? []) {
    if (!allowSet.has(excerpt.messageId)) {
      droppedExcerptCount++
      continue
    }
    const clean = redactSecretsInText(excerpt.text.trim())
    redactedSecretCount += clean.redactedCount
    if (usedExcerptChars + clean.text.length > budget.maxContextChars) {
      const remaining = budget.maxContextChars - usedExcerptChars
      if (remaining < 40) {
        droppedExcerptCount++
        continue
      }
      keptExcerpts.push({
        messageId: excerpt.messageId,
        author: excerpt.author,
        text: `${clean.text.slice(0, remaining - 1).trimEnd()}…`
      })
      usedExcerptChars = budget.maxContextChars
      continue
    }
    keptExcerpts.push({
      messageId: excerpt.messageId,
      author: excerpt.author,
      text: clean.text
    })
    usedExcerptChars += clean.text.length
  }

  const allArtifacts = context.authorizedArtifactIds ?? []
  const keptArtifacts = allArtifacts.slice(0, budget.maxAttachments)
  const droppedArtifactCount = Math.max(0, allArtifacts.length - keptArtifacts.length)

  const combinedText = [
    instrRedacted.text,
    ...keptExcerpts.map((e) => `[${e.author} | ${e.messageId}] ${e.text}`)
  ].join('\n')

  return {
    explicitInstruction: instrRedacted.text,
    excerpts: keptExcerpts,
    authorizedArtifactIds: keptArtifacts,
    droppedExcerptCount,
    droppedArtifactCount,
    redactedSecretCount,
    transmittedBytes: utf8ByteLength(combinedText),
    estimatedTokens: estimateTokens(combinedText)
  }
}

/* -------------------------------------------------------------------------- */
/* SHA-256 Fingerprinting & Scoped Idempotency                                */
/* -------------------------------------------------------------------------- */

export function computeTaskFingerprint(
  request: Pick<DelegationRequest, 'tenantId' | 'accountId' | 'callerKind' | 'callerBotId' | 'callerPrincipalId' | 'targetBotId' | 'context'>
): string {
  const caller = request.callerKind === 'bot' ? (request.callerBotId ?? '') : (request.callerPrincipalId ?? '')
  const normalizedInstruction = request.context.explicitInstruction.replace(/\s+/g, ' ').trim().toLowerCase()
  const excerptsKey = [...(request.context.authorizedExcerptIds ?? [])].sort().join(',')
  const artifactsKey = [...(request.context.authorizedArtifactIds ?? [])].sort().join(',')
  return sha256Hex(
    `${request.tenantId}|${request.accountId}|${request.callerKind}:${caller}|${request.targetBotId}|${normalizedInstruction}|${excerptsKey}|${artifactsKey}`
  )
}

/** Scoped idempotency store key bound strictly to tenant, account, caller, and requestId. */
export function scopedIdempotencyKey(
  tenantId: string,
  accountId: string,
  callerKey: string,
  requestId: string
): string {
  return `${tenantId}:${accountId}:${callerKey}:${requestId}`
}

export interface IdempotencyRecord {
  requestId: string
  payloadFingerprint: string
  response: DelegationResponse
}

/* -------------------------------------------------------------------------- */
/* Guard Evaluation Engine                                                    */
/* -------------------------------------------------------------------------- */

export interface DelegationGuardState {
  directory: readonly BotDirectoryEntry[]
  /** Server-authenticated human principal ID (used when `callerKind === 'human'`; never hardcoded). */
  authenticatedPrincipalId?: string
  /**
   * Server-authoritative trace per `correlationId`. When present, overrides/supersedes
   * untrusted client-supplied `request.trace`.
   */
  serverTraceByCorrelationId?: ReadonlyMap<string, readonly DelegationTraceHop[]>
  /**
   * Server-authoritative total hop counter across the entire correlation tree (catches
   * parallel fan-out storms where linear depth stays 1).
   */
  chainHopCountByCorrelationId?: ReadonlyMap<string, number>
  /**
   * Server-verified flag confirming this delegation was triggered by an authenticated human
   * turn instruction. Client `context.userExplicitlyRequested` is ignored unless this is `true`.
   */
  verifiedHumanTurnTrigger?: boolean
  /** Server-classified minimum sensitivity (client can only escalate, never downgrade). */
  serverSensitivityLevel?: DelegationSensitivityLevel
  /** Optional artifact lookup for server-side ACL & parent-message checks on requested artifacts. */
  artifactLookup?: (artifactId: string) => Artifact | undefined
  /** Scoped idempotency cache keyed by `scopedIdempotencyKey(tenantId, accountId, callerKey, requestId)`. */
  idempotencyRecords?: ReadonlyMap<string, IdempotencyRecord>
  /** Scoped trust leases (DEC-103 C): bounded, read-only, instruction-only, TTL <= 7d. */
  scopedLeases?: readonly DelegationScopedLease[]
  /** Server-enforced ceiling budget; callers may only tighten (`Math.min`), never raise. */
  serverBudgetCeiling?: Partial<DelegationBudget>
  nowMs?: number
}

export type DelegationGuardVerdict =
  | {
      decision: 'allow'
      target: BotDirectoryEntry
      trimmedContext: TrimmedDelegationContext
      nextTrace: readonly DelegationTraceHop[]
      nextChainHopCount: number
      taskFingerprint: string
      scopedIdempotencyKey: string
      audit: DelegationAuditRecord
    }
  | {
      decision: 'require_approval'
      target: BotDirectoryEntry
      approvalReasons: readonly string[]
      trimmedContext: TrimmedDelegationContext
      nextTrace: readonly DelegationTraceHop[]
      nextChainHopCount: number
      taskFingerprint: string
      scopedIdempotencyKey: string
      audit: DelegationAuditRecord
    }
  | {
      decision: 'deduplicated'
      existingResponse: DelegationResponse
      audit: DelegationAuditRecord
    }
  | {
      decision: 'deny'
      denyCode: DelegationGuardDenyCode
      message: string
      audit: DelegationAuditRecord
    }

/**
 * Downward-only budget resolution: `Math.min(serverMax, requested)`.
 * A caller can tighten limits, NEVER exceed server ceiling.
 */
export function resolveDelegationBudget(
  serverCeiling?: Partial<DelegationBudget>,
  requested?: Partial<DelegationBudget>
): DelegationBudget {
  const clamp = (val: number | undefined, fallback: number, min: number, hardMax: number): number => {
    if (typeof val !== 'number' || !Number.isFinite(val)) return fallback
    return Math.max(min, Math.min(hardMax, Math.floor(val)))
  }
  const ceiling: DelegationBudget = {
    maxDepth: clamp(serverCeiling?.maxDepth, DEFAULT_DELEGATION_BUDGET.maxDepth, 1, 10),
    maxTotalHops: clamp(serverCeiling?.maxTotalHops, DEFAULT_DELEGATION_BUDGET.maxTotalHops, 1, 50),
    maxRoundsPerChain: clamp(serverCeiling?.maxRoundsPerChain, DEFAULT_DELEGATION_BUDGET.maxRoundsPerChain, 1, 24),
    maxTokensPerRequest: clamp(
      serverCeiling?.maxTokensPerRequest,
      DEFAULT_DELEGATION_BUDGET.maxTokensPerRequest,
      64,
      64_000
    ),
    maxContextChars: clamp(serverCeiling?.maxContextChars, DEFAULT_DELEGATION_BUDGET.maxContextChars, 200, 64_000),
    maxAttachments: clamp(serverCeiling?.maxAttachments, DEFAULT_DELEGATION_BUDGET.maxAttachments, 0, 20),
    timeoutMs: clamp(serverCeiling?.timeoutMs, DEFAULT_DELEGATION_BUDGET.timeoutMs, 1_000, 300_000)
  }
  if (!requested) return ceiling
  const tighten = (req: number | undefined, cap: number, min: number): number => {
    if (typeof req !== 'number' || !Number.isFinite(req)) return cap
    return Math.max(min, Math.min(cap, Math.floor(req)))
  }
  return {
    maxDepth: tighten(requested.maxDepth, ceiling.maxDepth, 1),
    maxTotalHops: tighten(requested.maxTotalHops, ceiling.maxTotalHops, 1),
    maxRoundsPerChain: tighten(requested.maxRoundsPerChain, ceiling.maxRoundsPerChain, 1),
    maxTokensPerRequest: tighten(requested.maxTokensPerRequest, ceiling.maxTokensPerRequest, 64),
    maxContextChars: tighten(requested.maxContextChars, ceiling.maxContextChars, 200),
    maxAttachments: tighten(requested.maxAttachments, ceiling.maxAttachments, 0),
    timeoutMs: tighten(requested.timeoutMs, ceiling.timeoutMs, 1_000)
  }
}

function hasValidScopedLease(
  leases: readonly DelegationScopedLease[] | undefined,
  params: {
    tenantId: string
    accountId: string
    callerKey: string
    target: BotDirectoryEntry
    conversationId: string
    trimmed: TrimmedDelegationContext
    effectiveUserExplicit: boolean
    effectiveSensitivity: DelegationSensitivityLevel
    nowMs: number
  }
): boolean {
  if (!leases?.length) return false
  // DEC-103 C hard invariants: instruction-only (0 excerpts, 0 artifacts), read-only target,
  // server-verified human instruction, normal sensitivity.
  if (params.trimmed.excerpts.length > 0 || params.trimmed.authorizedArtifactIds.length > 0) return false
  if (!params.target.isReadOnly) return false
  if (!params.effectiveUserExplicit || params.effectiveSensitivity !== 'normal') return false

  return leases.some(
    (lease) =>
      lease.tenantId === params.tenantId &&
      lease.accountId === params.accountId &&
      lease.callerBotId === params.callerKey &&
      lease.targetBotId === params.target.botId &&
      lease.conversationId === params.conversationId &&
      lease.instructionOnly === true &&
      lease.readOnlyTargetOnly === true &&
      lease.expiresAtMs > params.nowMs &&
      lease.expiresAtMs - lease.grantedAtMs <= MAX_SCOPED_LEASE_TTL_MS
  )
}

/**
 * Evaluates a cross-bot delegation request against all security, anti-loop,
 * budget, capability, artifact ACL, scoped-idempotency, and lease guardrails.
 */
export function evaluateDelegationGuard(
  request: DelegationRequest,
  state: DelegationGuardState
): DelegationGuardVerdict {
  const nowMs = state.nowMs ?? request.createdAtMs
  const budget = resolveDelegationBudget(state.serverBudgetCeiling, request.budget)
  const callerId =
    request.callerKind === 'bot'
      ? (request.callerBotId?.trim() ?? '')
      : (state.authenticatedPrincipalId?.trim() ?? request.callerPrincipalId?.trim() ?? '')

  const auditId = `del_audit_${sha256Hex(`${request.tenantId}:${request.requestId}:${request.correlationId}:${nowMs}`).slice(0, 24)}`

  const makeAudit = (
    decision: DelegationAuditRecord['decision'],
    extra: Partial<DelegationAuditRecord> = {}
  ): DelegationAuditRecord => ({
    auditId,
    tenantId: request.tenantId,
    accountId: request.accountId,
    requestId: request.requestId,
    correlationId: request.correlationId,
    callerKind: request.callerKind,
    callerId: callerId || 'unauthenticated',
    targetBotId: request.targetBotId,
    decision,
    transmittedBytes: extra.transmittedBytes ?? 0,
    transmittedExcerptCount: extra.transmittedExcerptCount ?? 0,
    droppedExcerptCount: extra.droppedExcerptCount ?? 0,
    droppedArtifactCount: extra.droppedArtifactCount ?? 0,
    redactedSecretCount: extra.redactedSecretCount ?? 0,
    timestampMs: nowMs,
    ...(extra.denyCode ? { denyCode: extra.denyCode } : {}),
    ...(extra.approvalReasons?.length ? { approvalReasons: extra.approvalReasons } : {})
  })

  const deny = (denyCode: DelegationGuardDenyCode, message: string): DelegationGuardVerdict => ({
    decision: 'deny',
    denyCode,
    message,
    audit: makeAudit('deny', { denyCode })
  })

  // 1. Structural & authenticated principal validation
  if (
    !request.tenantId.trim() ||
    !request.accountId.trim() ||
    !request.requestId.trim() ||
    !request.correlationId.trim() ||
    !request.targetBotId.trim()
  ) {
    return deny('invalid_request', 'tenantId, accountId, requestId, correlationId, and targetBotId are required')
  }
  if (!request.context.explicitInstruction.trim()) {
    return deny('invalid_request', 'explicitInstruction must not be empty')
  }
  if (!callerId) {
    return deny('invalid_request', 'Authenticated callerId (callerBotId or authenticatedPrincipalId) is required')
  }

  // 2. Self-delegation guard
  if (request.callerKind === 'bot' && callerId === request.targetBotId) {
    return deny('self_delegation_forbidden', 'A bot cannot delegate to itself')
  }

  // 3. Directory visibility & authorization FIRST (before idempotency lookup!)
  const target = resolveAuthorizedTarget(
    state.directory,
    { kind: request.callerKind, tenantId: request.tenantId, botId: request.callerKind === 'bot' ? callerId : undefined },
    request.targetBotId
  )
  if (!target) {
    return deny(
      'target_not_found_or_unauthorized',
      `Target bot '${request.targetBotId}' is not available or not authorized for this caller`
    )
  }
  if (!target.enabled || !target.acceptsDelegation) {
    return deny(
      'target_disabled_or_not_accepting',
      `Target bot '${target.botId}' is disabled or not accepting delegations`
    )
  }

  // 4. Adapter isolation capability guard (PR #2 alignment)
  if (target.adapterCapabilities.isolatedDelegation === 'none' && !request.allowPrimaryThreadPollution) {
    return deny(
      'target_lacks_isolated_delegation',
      `Target platform '${target.platformId}' lacks isolated delegation (isolatedDelegation='none'); requires explicit allowPrimaryThreadPollution opt-in and human approval`
    )
  }

  // 5. Scoped idempotency check AFTER auth (keyed by tenant + account + caller + requestId)
  const taskFingerprint = computeTaskFingerprint({
    ...request,
    callerBotId: request.callerKind === 'bot' ? callerId : undefined,
    callerPrincipalId: request.callerKind === 'human' ? callerId : undefined
  })
  const idemKey = scopedIdempotencyKey(request.tenantId, request.accountId, `${request.callerKind}:${callerId}`, request.requestId)
  const existing = state.idempotencyRecords?.get(idemKey)
  if (existing) {
    if (existing.payloadFingerprint !== taskFingerprint) {
      return deny(
        'idempotency_conflict',
        `request_id '${request.requestId}' was previously used with a different target or task payload`
      )
    }
    return {
      decision: 'deduplicated',
      existingResponse: { ...existing.response, deduplicated: true },
      audit: makeAudit('deduplicated')
    }
  }

  // 6. Server-authoritative trace & total correlation hop counting (prevents fan-out storms!)
  const authoritativeTrace = state.serverTraceByCorrelationId?.get(request.correlationId) ?? request.trace
  const effectiveDepth = Math.max(authoritativeTrace.length, request.trace.length) + 1
  const currentTotalHops = Math.max(
    state.chainHopCountByCorrelationId?.get(request.correlationId) ?? 0,
    authoritativeTrace.length,
    request.trace.length
  )
  const nextChainHopCount = currentTotalHops + 1

  if (effectiveDepth > budget.maxDepth) {
    return deny(
      'max_depth_exceeded',
      `Delegation depth ${effectiveDepth} exceeds server ceiling (${budget.maxDepth})`
    )
  }
  if (nextChainHopCount > budget.maxTotalHops) {
    return deny(
      'max_hops_exceeded',
      `Total correlation hop count ${nextChainHopCount} exceeds server ceiling (${budget.maxTotalHops})`
    )
  }
  const roundNumber = request.roundNumber ?? 1
  if (roundNumber > budget.maxRoundsPerChain) {
    return deny(
      'max_rounds_exceeded',
      `Delegation round ${roundNumber} exceeds server ceiling (${budget.maxRoundsPerChain})`
    )
  }

  // Check duplicate hop & cycles against authoritative trace
  for (const hop of authoritativeTrace) {
    if (
      hop.callerBotId === callerId &&
      hop.targetBotId === request.targetBotId &&
      hop.taskFingerprint === taskFingerprint
    ) {
      return deny(
        'duplicate_hop_in_chain',
        `Duplicate delegation payload to '${request.targetBotId}' already sent in chain ${request.correlationId}`
      )
    }
    if (hop.callerBotId === request.targetBotId || hop.targetBotId === request.targetBotId) {
      return deny(
        'cycle_detected',
        `Delegation cycle detected: target '${request.targetBotId}' already participated in chain ${request.correlationId}`
      )
    }
  }

  // 7. Artifact ACL verification (never trust client-asserted `authorizedArtifactIds` blindly!)
  if (request.context.authorizedArtifactIds?.length && state.artifactLookup) {
    for (const artifactId of request.context.authorizedArtifactIds) {
      const artifact = state.artifactLookup(artifactId)
      if (
        !artifact ||
        artifact.tenantId !== request.tenantId ||
        artifact.accountId !== request.accountId ||
        artifact.parentMessageRetracted
      ) {
        return deny('artifact_acl_denied', `Artifact '${artifactId}' is missing, retracted, or outside tenant/account`)
      }
      if (request.callerKind === 'bot' && !isVisibleToBot(artifact.acl, callerId)) {
        return deny('artifact_acl_denied', `Caller bot '${callerId}' is not authorized to share artifact '${artifactId}'`)
      }
      if (!isVisibleToBot(artifact.acl, target.botId)) {
        return deny('artifact_acl_denied', `Target bot '${target.botId}' is not authorized to read artifact '${artifactId}'`)
      }
      if (artifact.parentMessageAcl && !isVisibleToBot(artifact.parentMessageAcl, target.botId)) {
        return deny(
          'artifact_acl_denied',
          `Target bot '${target.botId}' is denied by parent message ACL for artifact '${artifactId}'`
        )
      }
    }
  }

  // 8. Minimal authorized context trimming & secret redaction
  const trimmedContext = trimDelegationContext(request.context, budget)
  if (trimmedContext.estimatedTokens > budget.maxTokensPerRequest) {
    return deny(
      'token_budget_exceeded',
      `Delegation payload (${trimmedContext.estimatedTokens} tokens) exceeds per-request budget (${budget.maxTokensPerRequest})`
    )
  }

  const nextTrace: DelegationTraceHop[] = [
    ...authoritativeTrace,
    {
      requestId: request.requestId,
      callerBotId: callerId,
      targetBotId: target.botId,
      taskFingerprint,
      depth: effectiveDepth,
      startedAtMs: nowMs
    }
  ]

  // 9. Server-derived trust signals & Scoped Lease approval gate (DEC-103 C)
  const effectiveUserExplicit =
    state.verifiedHumanTurnTrigger !== undefined
      ? state.verifiedHumanTurnTrigger && request.context.userExplicitlyRequested
      : request.callerKind === 'human' && request.context.userExplicitlyRequested

  const effectiveSensitivity: DelegationSensitivityLevel =
    state.serverSensitivityLevel &&
    SENSITIVITY_RANK[state.serverSensitivityLevel] > SENSITIVITY_RANK[request.context.sensitivityLevel]
      ? state.serverSensitivityLevel
      : request.context.sensitivityLevel

  const leaseValid = hasValidScopedLease(state.scopedLeases, {
    tenantId: request.tenantId,
    accountId: request.accountId,
    callerKey: callerId,
    target,
    conversationId: request.sourceConversationId,
    trimmed: trimmedContext,
    effectiveUserExplicit,
    effectiveSensitivity,
    nowMs
  })

  const approvalReasons: string[] = []
  if (target.adapterCapabilities.isolatedDelegation === 'none') {
    approvalReasons.push(
      `Primary-thread pollution warning: '${target.displayName}' (${target.platformId}) lacks isolated delegation`
    )
  }
  if (!effectiveUserExplicit) {
    approvalReasons.push('Delegation was not server-verified as an explicit human turn request')
  }
  if (effectiveSensitivity === 'sensitive') {
    approvalReasons.push('Context classified as sensitive')
  } else if (effectiveSensitivity === 'cross_workspace') {
    approvalReasons.push('Cross-workspace delegation requires explicit approval')
  }
  if (!leaseValid) {
    if (trimmedContext.excerpts.length > 0 || trimmedContext.authorizedArtifactIds.length > 0) {
      approvalReasons.push('Forwarding historical excerpts or artifacts requires human approval')
    } else if (!target.isReadOnly) {
      approvalReasons.push(`Target '${target.displayName}' has write/tool side-effect capability`)
    } else if (target.visibilityPolicy.requireApprovalForNewCallers) {
      approvalReasons.push(
        `No active Scoped Trust Lease for '${callerId}' -> '${target.displayName}' (${target.accountLabel}) in conversation '${request.sourceConversationId}'`
      )
    }
  }

  if (approvalReasons.length > 0) {
    return {
      decision: 'require_approval',
      target,
      approvalReasons,
      trimmedContext,
      nextTrace,
      nextChainHopCount,
      taskFingerprint,
      scopedIdempotencyKey: idemKey,
      audit: makeAudit('require_approval', {
        approvalReasons,
        transmittedBytes: trimmedContext.transmittedBytes,
        transmittedExcerptCount: trimmedContext.excerpts.length,
        droppedExcerptCount: trimmedContext.droppedExcerptCount,
        droppedArtifactCount: trimmedContext.droppedArtifactCount,
        redactedSecretCount: trimmedContext.redactedSecretCount
      })
    }
  }

  return {
    decision: 'allow',
    target,
    trimmedContext,
    nextTrace,
    nextChainHopCount,
    taskFingerprint,
    scopedIdempotencyKey: idemKey,
    audit: makeAudit('allow', {
      transmittedBytes: trimmedContext.transmittedBytes,
      transmittedExcerptCount: trimmedContext.excerpts.length,
      droppedExcerptCount: trimmedContext.droppedExcerptCount,
      droppedArtifactCount: trimmedContext.droppedArtifactCount,
      redactedSecretCount: trimmedContext.redactedSecretCount
    })
  }
}
