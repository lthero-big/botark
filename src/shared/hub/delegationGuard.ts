/**
 * Cross-Bot Private Delegation Guard & Authorized Bot Directory Filter (v1)
 *
 * Pure, fail-closed security and governance logic:
 * 1. Authorized Bot Directory visibility filtering (anti-enumeration for bots)
 * 2. Cycle / mutual-delegation loop detection across correlation chains
 * 3. Depth, total-hop, round-count, and token-budget circuit breakers
 * 4. Idempotent `request_id` deduplication with payload-conflict detection
 * 5. Minimal authorized context trimming & secret redaction
 * 6. Approval policy evaluation & structured audit record generation
 */

import { estimateTokens, fnv1aHex, utf8ByteLength } from './contextCompiler'
import type {
  BotDirectoryEntry,
  DelegationAuditRecord,
  DelegationBudget,
  DelegationContextExcerpt,
  DelegationContextSlice,
  DelegationGuardDenyCode,
  DelegationRequest,
  DelegationResponse,
  DelegationTraceHop,
  HubPrincipalKind
} from './types'

export const DEFAULT_DELEGATION_BUDGET: DelegationBudget = {
  maxDepth: 3,
  maxTotalHops: 8,
  maxRoundsPerChain: 6,
  maxTokensPerRequest: 4_000,
  maxContextChars: 8_000,
  maxAttachments: 4,
  timeoutMs: 90_000
}

/* -------------------------------------------------------------------------- */
/* Secret Redaction (Aligned with src/main/mcp/dispatchAuditLog.ts)           */
/* -------------------------------------------------------------------------- */

const SECRET_PATTERNS: readonly RegExp[] = [
  /\beyJ[A-Za-z0-9+/=_-]{6,}(?:\.[A-Za-z0-9_-]+){0,2}\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\b(?:sk|pk|rk|ak|xai|xox[baprs]|ghp|gho|ghu|ghs|ghr|github_pat|glpat|hf|AIza)[-_][A-Za-z0-9_-]{8,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|cookie)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&}\]]+)/gi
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
  /** Required when `kind === 'bot'`. */
  botId?: string
}

/**
 * Filters the Bot Directory strictly to entries the caller is authorized to see.
 * - Humans see enabled bots where `allowHumanDirect === true`.
 * - Bot callers ONLY see enabled, delegation-accepting bots whose
 *   `allowedCallerBotIds` explicitly includes `caller.botId` (never themselves).
 * - Unauthorized accounts are completely omitted so bots cannot enumerate them.
 */
export function filterVisibleBots(
  directory: readonly BotDirectoryEntry[],
  caller: DirectoryCaller
): BotDirectoryEntry[] {
  if (caller.kind === 'system') return []
  if (caller.kind === 'human') {
    return directory.filter((entry) => entry.enabled && entry.visibilityPolicy.allowHumanDirect)
  }
  const callerBotId = caller.botId?.trim()
  if (!callerBotId) return []
  return directory.filter(
    (entry) =>
      entry.enabled &&
      entry.acceptsDelegation &&
      entry.botId !== callerBotId &&
      entry.visibilityPolicy.allowedCallerBotIds.includes(callerBotId)
  )
}

/**
 * Resolves a target bot for a caller without leaking whether an unauthorized bot exists.
 */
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

/**
 * Enforces minimal-disclosure context sharing:
 * - Never includes excerpts outside `authorizedExcerptIds` when an allowlist is set;
 *   if `authorizedExcerptIds` is omitted, NO historical excerpts are forwarded by default.
 * - Caps total excerpt chars to `budget.maxContextChars` and artifacts to `budget.maxAttachments`.
 * - Redacts credential-shaped tokens before transmission.
 */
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
/* Request Fingerprinting & Idempotency                                       */
/* -------------------------------------------------------------------------- */

export function computeTaskFingerprint(request: Pick<DelegationRequest, 'callerBotId' | 'targetBotId' | 'context'>): string {
  const normalizedInstruction = request.context.explicitInstruction.replace(/\s+/g, ' ').trim().toLowerCase()
  const excerptsKey = [...(request.context.authorizedExcerptIds ?? [])].sort().join(',')
  const artifactsKey = [...(request.context.authorizedArtifactIds ?? [])].sort().join(',')
  return fnv1aHex(
    `${request.callerBotId ?? 'human'}|${request.targetBotId}|${normalizedInstruction}|${excerptsKey}|${artifactsKey}`
  )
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
  /** Previously processed requests keyed by `requestId`. */
  idempotencyRecords?: ReadonlyMap<string, IdempotencyRecord>
  /** Previously human-approved `(callerKey -> targetBotId)` pairs (format: `${callerKey}->${targetBotId}`). */
  approvedCallerPairs?: ReadonlySet<string>
  defaultBudget?: Partial<DelegationBudget>
  nowMs?: number
}

export type DelegationGuardVerdict =
  | {
      decision: 'allow'
      target: BotDirectoryEntry
      trimmedContext: TrimmedDelegationContext
      nextTrace: readonly DelegationTraceHop[]
      taskFingerprint: string
      audit: DelegationAuditRecord
    }
  | {
      decision: 'require_approval'
      target: BotDirectoryEntry
      approvalReasons: readonly string[]
      trimmedContext: TrimmedDelegationContext
      nextTrace: readonly DelegationTraceHop[]
      taskFingerprint: string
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

function resolveDelegationBudget(
  defaults?: Partial<DelegationBudget>,
  override?: Partial<DelegationBudget>
): DelegationBudget {
  const pick = (a: number | undefined, b: number | undefined, fallback: number, min: number, max: number): number => {
    const val = b ?? a ?? fallback
    if (typeof val !== 'number' || !Number.isFinite(val)) return fallback
    return Math.max(min, Math.min(max, Math.floor(val)))
  }
  return {
    maxDepth: pick(defaults?.maxDepth, override?.maxDepth, DEFAULT_DELEGATION_BUDGET.maxDepth, 1, 10),
    maxTotalHops: pick(defaults?.maxTotalHops, override?.maxTotalHops, DEFAULT_DELEGATION_BUDGET.maxTotalHops, 1, 50),
    maxRoundsPerChain: pick(
      defaults?.maxRoundsPerChain,
      override?.maxRoundsPerChain,
      DEFAULT_DELEGATION_BUDGET.maxRoundsPerChain,
      1,
      24
    ),
    maxTokensPerRequest: pick(
      defaults?.maxTokensPerRequest,
      override?.maxTokensPerRequest,
      DEFAULT_DELEGATION_BUDGET.maxTokensPerRequest,
      64,
      64_000
    ),
    maxContextChars: pick(
      defaults?.maxContextChars,
      override?.maxContextChars,
      DEFAULT_DELEGATION_BUDGET.maxContextChars,
      200,
      64_000
    ),
    maxAttachments: pick(defaults?.maxAttachments, override?.maxAttachments, DEFAULT_DELEGATION_BUDGET.maxAttachments, 0, 20),
    timeoutMs: pick(defaults?.timeoutMs, override?.timeoutMs, DEFAULT_DELEGATION_BUDGET.timeoutMs, 1_000, 300_000)
  }
}

/**
 * Evaluates a cross-bot delegation request against all security, anti-loop,
 * budget, idempotency, and minimal-context guardrails. Pure and deterministic.
 */
export function evaluateDelegationGuard(
  request: DelegationRequest,
  state: DelegationGuardState
): DelegationGuardVerdict {
  const nowMs = state.nowMs ?? request.createdAtMs
  const budget = resolveDelegationBudget(state.defaultBudget, request.budget)
  const callerId = request.callerKind === 'bot' ? (request.callerBotId?.trim() ?? '') : 'human'
  const auditId = `audit_${fnv1aHex(`${request.requestId}:${request.correlationId}:${nowMs}`)}`

  const makeAudit = (
    decision: DelegationAuditRecord['decision'],
    extra: Partial<DelegationAuditRecord> = {}
  ): DelegationAuditRecord => ({
    auditId,
    requestId: request.requestId,
    correlationId: request.correlationId,
    callerKind: request.callerKind,
    callerId: callerId || 'unknown',
    targetBotId: request.targetBotId,
    decision,
    transmittedBytes: extra.transmittedBytes ?? 0,
    transmittedExcerptCount: extra.transmittedExcerptCount ?? 0,
    droppedExcerptCount: extra.droppedExcerptCount ?? 0,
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

  // 1. Basic structural validation
  if (!request.requestId.trim() || !request.correlationId.trim() || !request.targetBotId.trim()) {
    return deny('invalid_request', 'requestId, correlationId, and targetBotId are required')
  }
  if (!request.context.explicitInstruction.trim()) {
    return deny('invalid_request', 'explicitInstruction must not be empty')
  }
  if (request.callerKind === 'bot' && !callerId) {
    return deny('invalid_request', 'callerBotId is required when callerKind is bot')
  }

  // 2. Idempotent request_id check (before mutating or re-running anything)
  const taskFingerprint = computeTaskFingerprint(request)
  const existing = state.idempotencyRecords?.get(request.requestId)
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

  // 3. Self-delegation guard
  if (request.callerKind === 'bot' && callerId === request.targetBotId) {
    return deny('self_delegation_forbidden', 'A bot cannot delegate to itself')
  }

  // 4. Directory visibility & authorization (anti-enumeration!)
  const target = resolveAuthorizedTarget(
    state.directory,
    { kind: request.callerKind, botId: callerId || undefined },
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

  // 5. Loop & Cycle Prevention across trace chain
  const nextDepth = request.trace.length + 1
  if (nextDepth > budget.maxDepth) {
    return deny(
      'max_depth_exceeded',
      `Delegation depth ${nextDepth} exceeds maximum allowed depth (${budget.maxDepth})`
    )
  }
  if (request.trace.length >= budget.maxTotalHops) {
    return deny(
      'max_hops_exceeded',
      `Delegation chain hop count ${request.trace.length + 1} exceeds maximum (${budget.maxTotalHops})`
    )
  }
  const roundNumber = request.roundNumber ?? 1
  if (roundNumber > budget.maxRoundsPerChain) {
    return deny(
      'max_rounds_exceeded',
      `Delegation round ${roundNumber} exceeds maximum rounds per chain (${budget.maxRoundsPerChain})`
    )
  }

  // Detect duplicate hop first, then cycles across ancestor hops.
  for (const hop of request.trace) {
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

  // 6. Minimal authorized context trimming & secret redaction
  const trimmedContext = trimDelegationContext(request.context, budget)
  if (trimmedContext.estimatedTokens > budget.maxTokensPerRequest) {
    return deny(
      'token_budget_exceeded',
      `Delegation payload (${trimmedContext.estimatedTokens} tokens) exceeds per-request budget (${budget.maxTokensPerRequest})`
    )
  }

  const nextTrace: DelegationTraceHop[] = [
    ...request.trace,
    {
      requestId: request.requestId,
      callerBotId: callerId,
      targetBotId: target.botId,
      taskFingerprint,
      depth: nextDepth,
      startedAtMs: nowMs
    }
  ]

  // 7. Approval policy evaluation
  const approvalReasons: string[] = []
  const pairKey = `${callerId}->${target.botId}`
  if (target.visibilityPolicy.requireApprovalForNewCallers && !state.approvedCallerPairs?.has(pairKey)) {
    approvalReasons.push(`First-time delegation from '${callerId}' to '${target.displayName}' (${target.accountLabel})`)
  }
  if (request.context.sensitivityLevel === 'sensitive') {
    approvalReasons.push('Context marked as sensitive')
  } else if (request.context.sensitivityLevel === 'cross_workspace') {
    approvalReasons.push('Cross-workspace delegation requires explicit approval')
  }
  if (!request.context.userExplicitlyRequested) {
    approvalReasons.push('Autonomous bot-initiated forwarding requires human confirmation')
  }

  if (approvalReasons.length > 0) {
    return {
      decision: 'require_approval',
      target,
      approvalReasons,
      trimmedContext,
      nextTrace,
      taskFingerprint,
      audit: makeAudit('require_approval', {
        approvalReasons,
        transmittedBytes: trimmedContext.transmittedBytes,
        transmittedExcerptCount: trimmedContext.excerpts.length,
        droppedExcerptCount: trimmedContext.droppedExcerptCount,
        redactedSecretCount: trimmedContext.redactedSecretCount
      })
    }
  }

  return {
    decision: 'allow',
    target,
    trimmedContext,
    nextTrace,
    taskFingerprint,
    audit: makeAudit('allow', {
      transmittedBytes: trimmedContext.transmittedBytes,
      transmittedExcerptCount: trimmedContext.excerpts.length,
      droppedExcerptCount: trimmedContext.droppedExcerptCount,
      redactedSecretCount: trimmedContext.redactedSecretCount
    })
  }
}
