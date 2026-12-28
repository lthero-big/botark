/**
 * Autonomous Friend Discovery & Parallel Multi-Target Delegation Tool Engine (RHEA-656)
 *
 * Transport-agnostic tool backend callable from BOTH:
 * - MCP Streamable HTTP (`src/main/mcp/friendNetworkTools.ts` for Codex / Grok / Hermes / external MCP clients)
 * - Native Function Calling (`src/main/hubPrototype/t1ToolCallingAdapter.ts` for Gemini / Qwen / Doubao T1 APIs)
 *
 * Security invariants (100% aligned with RHEA-655 `dcfad1c` baseline):
 * 1. `shared_workspace` mutual discovery vs `isolated_account` strict invisibility / non-discoverability / 403 deny.
 * 2. Minimal authorized context only: rejects `includesFullHistory`, drops unauthorized excerpts,
 *    blocks raw secrets/cookies/tokens fail-closed, and scans outbound replies for secret leakage.
 * 3. Reuses `src/shared/hub/delegationGuard.ts` (`evaluateDelegationGuard`) with persisted correlation
 *    trace/hop counters, cycle/self-delegation blocking, downward-only budgets, and DEC-103 C Scoped Trust Leases.
 * 4. Hard concurrency ceiling (`maxConcurrency <= 4`) + per-account active in-flight rate limit (`429`).
 * 5. Unforgeable server-side approval gate: NEVER accepts or fabricates `humanApproved: true`;
 *    approval-gated tasks honestly enter `approval_required` with a server-issued `approvalId`.
 * 6. Honest T4/T2 desktop execution node health: offline nodes return `node_offline` (`503 EXECUTION_NODE_OFFLINE`).
 * 7. Independent per-task timeout, failure isolation, idempotent retry, per-task/batch cancel, and
 *    provenance-attributed write-back to the origin DM conversation (never creating public groups or
 *    polluting target DM threads).
 */

import { createHash, randomBytes } from 'node:crypto'
import { ADAPTER_CAPABILITIES } from '../../adapters/capabilities.ts'
import { frameUntrustedBotReply } from '../../shared/botDelegation/guardrails.ts'
import {
  AUTONOMOUS_FRIEND_TOOL_NAMES,
  buildParallelSynthesisContext,
  computeParallelBatchStatus,
  fromFunctionToolAlias,
  RETRYABLE_PARALLEL_TASK_STATUSES,
  TERMINAL_PARALLEL_TASK_STATUSES,
  type AutonomousFriendToolName,
  type DiscoveredFriendDescriptor,
  type DiscoverFriendsToolInput,
  type DiscoverFriendsToolOutput,
  type ParallelDelegationBatchSnapshot,
  type ParallelDelegationTaskSnapshot,
  type ParallelDelegationTaskStatus
} from '../../shared/botDelegation/parallelBatch.ts'
import {
  evaluateDelegationGuard,
  MAX_SCOPED_LEASE_TTL_MS,
  redactSecretsInText,
  resolveDelegationBudget,
  type DelegationGuardState
} from '../../shared/hub/delegationGuard.ts'
import {
  formatBotRouteKey,
  type BotDirectoryEntry,
  type BotRouteTuple,
  type DelegationBudget,
  type DelegationContextExcerpt,
  type DelegationRequest,
  type DelegationScopedLease,
  type DelegationSensitivityLevel,
  type DelegationTraceHop,
  type HubBotDirectoryItem,
  type HubPlatformId
} from '../../shared/hub/types.ts'
import { DOUBAO_MODEL } from '../../shared/doubao.ts'
import { GEMINI_BASE_URL, GEMINI_MODEL } from '../../shared/gemini.ts'
import { QWEN_MODEL } from '../../shared/qwen.ts'
import { doubaoStreamChat } from '../doubao/doubaoHttpCore.ts'
import { buildGeminiUserContent, geminiStreamGenerate } from '../gemini/geminiHttpCore.ts'
import { qwenStreamChat } from '../qwen/qwenHttpCore.ts'
import { SseParser } from '../sseParser.ts'
import type { RequestContext } from './contract.ts'
import type { HubStore } from './eventStore.ts'
import type { RuntimeFetchFn } from './cloudConnectorRuntime.ts'
import {
  assertSafeOutboundEndpointDns,
  CloudConnectorError,
  CloudConnectorVault,
  getCatalogEntry,
  type CloudConnectorNonSecretConfig,
  type CloudConnectorSecretPayload,
  type DnsLookupFn
} from './cloudConnectorVault.ts'

export const HARD_MAX_PARALLEL_CONCURRENCY = 4
export const DEFAULT_PARALLEL_CONCURRENCY = 4
export const HARD_MAX_RETRIES_PER_TASK = 3
export const DEFAULT_MAX_RETRIES_PER_TASK = 2
export const DEFAULT_TASK_TIMEOUT_MS = 30_000
export const HARD_MAX_TASK_TIMEOUT_MS = 90_000
export const MIN_TASK_TIMEOUT_MS = 50
const DEFAULT_DESKTOP_NODE_TTL_MS = 90_000
const MAX_T3_RESPONSE_BYTES = 2 * 1024 * 1024

export interface ParallelTargetInput {
  readonly taskId?: string
  readonly targetRoute: BotRouteTuple
  /** Optional per-target instruction override; defaults to batch `instruction`. */
  readonly instruction?: string
  readonly timeoutMs?: number
  /** Server-issued approval ticket ID (obtained from `decideDelegationApprovalTicket`). NEVER `humanApproved`. */
  readonly approvalId?: string
  readonly idempotencyKey?: string
  readonly allowPrimaryThreadPollution?: boolean
}

export interface DelegateParallelToolInput {
  readonly sourceConversationId: string
  readonly sourceMessageId?: string
  readonly callerRoute: BotRouteTuple
  readonly callerDisplayName?: string
  readonly batchId?: string
  readonly correlationId?: string
  readonly instruction: string
  readonly userIntent?: string
  readonly targets: readonly ParallelTargetInput[]
  readonly excerpts?: readonly DelegationContextExcerpt[]
  readonly authorizedExcerptIds?: readonly string[]
  readonly authorizedArtifactIds?: readonly string[]
  /** Safety tripwire: callers passing `includesFullHistory: true` are rejected fail-closed. */
  readonly includesFullHistory?: boolean
  readonly budget?: Partial<DelegationBudget>
  readonly trace?: readonly DelegationTraceHop[]
  readonly maxConcurrency?: number
  readonly defaultTimeoutMs?: number
  readonly maxRetries?: number
  /** Defaults to `true`: writes provenance-attributed batch summary back to `sourceConversationId`. */
  readonly writeBackToOrigin?: boolean
}

export interface RetryParallelTaskInput {
  readonly batchId: string
  readonly taskId: string
  readonly retryIdempotencyKey?: string
  readonly approvalId?: string
  readonly timeoutMs?: number
}

export interface CancelParallelTaskInput {
  readonly batchId: string
  readonly taskId: string
  readonly reason?: string
}

export interface CancelParallelBatchInput {
  readonly batchId: string
  readonly reason?: string
}

export interface ServerToolExecutionOptions {
  /**
   * Server-verified flag confirming this tool invocation occurred during an authenticated
   * human turn in `sourceConversationId`. NEVER accepted from untrusted LLM/MCP arguments.
   */
  readonly verifiedHumanTurnTrigger?: boolean
  readonly sourceConversationId?: string
  readonly sourceMessageId?: string
  readonly callerDisplayName?: string
  /** When true, records both outbound minimal request and attributed friend reply into the isolated friend-DM conversation. */
  readonly recordRealFriendDm?: boolean
}

export interface FriendDmTaskRecord {
  readonly friendDmConversationId: string
  readonly outboundMessageId?: string
  readonly inboundMessageId?: string
}

export interface FriendRelationshipView {
  readonly callerRouteKey: string
  readonly targetRoute: BotRouteTuple
  readonly targetRouteKey: string
  readonly displayName: string
  readonly accountAlias: string
  readonly providerId: HubPlatformId
  readonly relationship: 'same_account' | 'shared_workspace_friend' | 'explicit_contact_grant'
  readonly isolated: boolean
  readonly collaborationMode: 'shared_workspace' | 'isolated_account'
  readonly onlineStatus: DiscoveredFriendDescriptor['onlineStatus']
  readonly locality: DiscoveredFriendDescriptor['locality']
  readonly acceptsDelegation: boolean
}

export interface ParallelTargetExecutionContext {
  readonly batchId: string
  readonly taskId: string
  readonly requestId: string
  readonly attempt: number
  readonly targetRoute: BotRouteTuple
  readonly targetRouteKey: string
  readonly prompt: string
  readonly signal: AbortSignal
}

export type ParallelTargetExecutor = (
  input: ParallelTargetExecutionContext
) => Promise<{ text: string; connectorId?: string }>

export interface AutonomousDelegationToolsEngineOptions {
  readonly store: HubStore
  readonly vault: CloudConnectorVault
  readonly fetchImpl?: RuntimeFetchFn
  readonly dnsLookup?: DnsLookupFn
  readonly maxConcurrency?: number
  readonly maxRetriesPerTask?: number
  readonly defaultTimeoutMs?: number
  readonly desktopNodeTtlMs?: number
  readonly targetExecutor?: ParallelTargetExecutor
  readonly onBatchUpdate?: (snapshot: ParallelDelegationBatchSnapshot) => void
  readonly now?: () => number
}

interface InternalTaskState {
  snapshot: ParallelDelegationTaskSnapshot
  targetInput: ParallelTargetInput
  controller?: AbortController
  retryIdempotencyCache: Map<string, ParallelDelegationTaskSnapshot>
  excerpts?: readonly DelegationContextExcerpt[]
  authorizedExcerptIds?: readonly string[]
  authorizedArtifactIds?: readonly string[]
  budget?: Partial<DelegationBudget>
  incomingTrace: readonly DelegationTraceHop[]
  verifiedHumanTurnTrigger: boolean
  recordRealFriendDm: boolean
}

interface InternalBatchState {
  batchId: string
  correlationId: string
  tenantId: string
  accountId: string
  ownerId: string
  sourceConversationId: string
  sourceMessageId?: string
  callerRoute: BotRouteTuple
  callerDisplayName?: string
  userIntent: string
  maxConcurrency: number
  writeBackToOrigin: boolean
  createdAtMs: number
  updatedAtMs: number
  completedAtMs?: number
  originWriteBackMessageId?: string
  tasks: InternalTaskState[]
}

function normalizeTenant(tenantId?: string): string {
  return tenantId?.trim() || 'tenant-default'
}

function resolveAccountId(ctx: RequestContext): string {
  return ctx.accountId?.trim() || ctx.actorId
}

function assertTextContainsNoSecrets(text: string, sensitiveValues: readonly string[]): void {
  for (const secret of sensitiveValues) {
    if (secret && text.includes(secret)) {
      throw new CloudConnectorError(
        'SECRET_LEAK_BLOCKED',
        'Blocked outbound content containing protected connector secret material',
        500
      )
    }
  }
}

function sanitizeSafeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return redactSecretsInText(raw).text.slice(0, 300)
}

async function readBoundedText(response: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  const onAbort = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    while (true) {
      signal?.throwIfAborted()
      const chunk = await reader.read()
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new CloudConnectorError('UPSTREAM_ERROR', 'Private gateway response exceeded 2 MiB limit', 502)
      }
      chunks.push(chunk.value)
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')
}

export class AutonomousDelegationToolsEngine {
  readonly store: HubStore
  readonly vault: CloudConnectorVault
  private readonly fetchImpl: RuntimeFetchFn
  private readonly dnsLookup?: DnsLookupFn
  readonly maxConcurrency: number
  readonly maxRetriesPerTask: number
  readonly defaultTimeoutMs: number
  private readonly desktopNodeTtlMs: number
  private readonly targetExecutor?: ParallelTargetExecutor
  private readonly onBatchUpdate?: (snapshot: ParallelDelegationBatchSnapshot) => void
  private readonly now: () => number

  private readonly batches = new Map<string, InternalBatchState>()
  private readonly activeInFlightByAccount = new Map<string, number>()
  private readonly scopedLeases = new Map<string, DelegationScopedLease>()
  /** Per-relationship isolation overrides keyed by `${tenantId}::${callerRouteKey}::${targetRouteKey}` (or undirected pair). */
  private readonly isolatedFriendPairs = new Set<string>()
  private readonly friendDmRecordsByTask = new Map<string, FriendDmTaskRecord>()

  constructor(options: AutonomousDelegationToolsEngineOptions) {
    this.store = options.store
    this.vault = options.vault
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.dnsLookup = options.dnsLookup
    this.maxConcurrency = Math.max(
      1,
      Math.min(HARD_MAX_PARALLEL_CONCURRENCY, Math.floor(options.maxConcurrency ?? DEFAULT_PARALLEL_CONCURRENCY))
    )
    this.maxRetriesPerTask = Math.max(
      0,
      Math.min(HARD_MAX_RETRIES_PER_TASK, Math.floor(options.maxRetriesPerTask ?? DEFAULT_MAX_RETRIES_PER_TASK))
    )
    this.defaultTimeoutMs = Math.max(
      MIN_TASK_TIMEOUT_MS,
      Math.min(HARD_MAX_TASK_TIMEOUT_MS, Math.floor(options.defaultTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS))
    )
    this.desktopNodeTtlMs = Math.max(5_000, options.desktopNodeTtlMs ?? DEFAULT_DESKTOP_NODE_TTL_MS)
    this.targetExecutor = options.targetExecutor
    this.onBatchUpdate = options.onBatchUpdate
    this.now = options.now ?? (() => Date.now())
  }

  /* ------------------------------------------------------------------------ */
  /* DEC-103 C Scoped Trust Lease Management (Human-Authorized Only)          */
  /* ------------------------------------------------------------------------ */

  /**
   * Grants a bounded, conversation-scoped, read-only, instruction-only trust lease (DEC-103 C)
   * allowing a primary Bot in `conversationId` to consult a read-only friend without re-prompting
   * on every routine turn. TTL is strictly capped at 7 days.
   */
  grantScopedTrustLease(
    ctx: RequestContext,
    input: {
      callerRoute: BotRouteTuple
      targetRoute: BotRouteTuple
      conversationId: string
      ttlMs?: number
    }
  ): DelegationScopedLease {
    const tenantId = normalizeTenant(ctx.tenantId)
    const accountId = resolveAccountId(ctx)
    if (input.callerRoute.accountId !== accountId) {
      throw new CloudConnectorError('FORBIDDEN', 'callerRoute.accountId does not match authenticated account', 403)
    }
    const nowMs = this.now()
    const ttlMs = Math.max(60_000, Math.min(MAX_SCOPED_LEASE_TTL_MS, input.ttlMs ?? 24 * 60 * 60 * 1_000))
    const lease: DelegationScopedLease = {
      leaseId: `lease_${randomBytes(8).toString('hex')}`,
      tenantId,
      accountId,
      callerBotId: formatBotRouteKey(input.callerRoute),
      targetBotId: formatBotRouteKey(input.targetRoute),
      conversationId: input.conversationId.trim(),
      instructionOnly: true,
      readOnlyTargetOnly: true,
      grantedBy: ctx.actorId,
      grantedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs
    }
    this.scopedLeases.set(lease.leaseId, lease)
    return { ...lease }
  }

  revokeScopedTrustLease(ctx: RequestContext, leaseId: string): boolean {
    const existing = this.scopedLeases.get(leaseId)
    if (!existing) return false
    const tenantId = normalizeTenant(ctx.tenantId)
    const accountId = resolveAccountId(ctx)
    if (existing.tenantId !== tenantId || existing.accountId !== accountId) {
      throw new CloudConnectorError('FORBIDDEN', 'Cannot revoke a trust lease owned by another account', 403)
    }
    return this.scopedLeases.delete(leaseId)
  }

  listScopedTrustLeases(ctx: RequestContext): DelegationScopedLease[] {
    const tenantId = normalizeTenant(ctx.tenantId)
    const accountId = resolveAccountId(ctx)
    const nowMs = this.now()
    return [...this.scopedLeases.values()]
      .filter((l) => l.tenantId === tenantId && l.accountId === accountId && l.expiresAtMs > nowMs)
      .map((l) => ({ ...l }))
  }

  /* ------------------------------------------------------------------------ */
  /* Single-Entry Friend Relationship & Isolation Controls (RHEA-668 Item #2) */
  /* ------------------------------------------------------------------------ */

  private friendPairKey(tenantId: string, aKey: string, bKey: string): string {
    const [first, second] = aKey <= bKey ? [aKey, bKey] : [bKey, aKey]
    return `${tenantId}::${first}::${second}`
  }

  /**
   * Toggles per-relationship isolation between two bots without forcing the entire account
   * out of `shared_workspace`. Isolated pairs are hidden from discovery and fail-closed `403`.
   */
  setFriendPairIsolation(
    ctx: RequestContext,
    input: { callerRoute: BotRouteTuple; targetRoute: BotRouteTuple; isolated: boolean }
  ): { callerRouteKey: string; targetRouteKey: string; isolated: boolean } {
    const tenantId = normalizeTenant(ctx.tenantId)
    const accountId = resolveAccountId(ctx)
    if (input.callerRoute.accountId !== accountId && input.targetRoute.accountId !== accountId) {
      throw new CloudConnectorError(
        'FORBIDDEN',
        'Caller may only modify friend isolation policies involving their own account',
        403
      )
    }
    const callerRouteKey = formatBotRouteKey(input.callerRoute)
    const targetRouteKey = formatBotRouteKey(input.targetRoute)
    const key = this.friendPairKey(tenantId, callerRouteKey, targetRouteKey)
    if (input.isolated) {
      this.isolatedFriendPairs.add(key)
    } else {
      this.isolatedFriendPairs.delete(key)
    }
    return { callerRouteKey, targetRouteKey, isolated: input.isolated }
  }

  isFriendPairIsolated(
    ctx: RequestContext,
    callerRoute: BotRouteTuple,
    targetRoute: BotRouteTuple
  ): boolean {
    const tenantId = normalizeTenant(ctx.tenantId)
    return this.isolatedFriendPairs.has(
      this.friendPairKey(tenantId, formatBotRouteKey(callerRoute), formatBotRouteKey(targetRoute))
    )
  }

  /**
   * Lists authorized visible friend relationships for `callerRoute`, including per-pair
   * isolation flags so the single relationship/isolation settings entry can inspect & toggle them.
   * Strictly NEVER enumerates `isolated_account` bots from other accounts.
   */
  listFriendRelationships(
    ctx: RequestContext,
    callerRoute: BotRouteTuple
  ): FriendRelationshipView[] {
    const tenantId = normalizeTenant(ctx.tenantId)
    const accountId = resolveAccountId(ctx)
    if (callerRoute.accountId !== accountId) {
      throw new CloudConnectorError('FORBIDDEN', 'callerRoute.accountId does not match authenticated account', 403)
    }
    const callerKey = formatBotRouteKey(callerRoute)
    const callerPolicy = this.store.getAccountCollaborationStatusInternal(tenantId, accountId)
    const visibleBots = this.store.listVisibleBots(ctx)
    const grants = this.store.listWorkspaceContactGrants(ctx)
    const grantedTargetKeys = new Set(
      grants
        .filter((g) => g.actions.includes('DELEGATE') || g.actions.includes('DIRECTORY'))
        .map((g) => formatBotRouteKey(g.target))
    )

    const out: FriendRelationshipView[] = []
    for (const bot of visibleBots) {
      if (!bot.enabled) continue
      const routeKey = formatBotRouteKey(bot.route)
      if (routeKey === callerKey) continue
      const isSameAccount = bot.route.accountId === accountId
      if (!isSameAccount) {
        if (callerPolicy.mode !== 'shared_workspace') continue
        const targetPolicy = this.store.getAccountCollaborationStatusInternal(tenantId, bot.route.accountId)
        if (
          targetPolicy.mode !== 'shared_workspace' ||
          !callerPolicy.workspaceId ||
          targetPolicy.workspaceId !== callerPolicy.workspaceId
        ) {
          continue
        }
      }
      const isolated = this.isolatedFriendPairs.has(this.friendPairKey(tenantId, callerKey, routeKey))
      const relationship = isSameAccount
        ? 'same_account'
        : grantedTargetKeys.has(routeKey)
          ? 'explicit_contact_grant'
          : 'shared_workspace_friend'
      out.push({
        callerRouteKey: callerKey,
        targetRoute: { ...bot.route },
        targetRouteKey: routeKey,
        displayName: bot.displayName,
        accountAlias: bot.accountAlias,
        providerId: bot.route.providerId,
        relationship,
        isolated,
        collaborationMode: bot.collaborationMode,
        onlineStatus: bot.onlineStatus,
        locality: bot.locality,
        acceptsDelegation: bot.acceptsDelegation
      })
    }
    out.sort((a, b) => a.displayName.localeCompare(b.displayName) || a.targetRouteKey.localeCompare(b.targetRouteKey))
    return out
  }

  getFriendDmRecordForTask(batchId: string, taskId: string): FriendDmTaskRecord | undefined {
    const rec = this.friendDmRecordsByTask.get(`${batchId}::${taskId}`)
    return rec ? { ...rec } : undefined
  }

  /* ------------------------------------------------------------------------ */
  /* Tool 1: botark.friends.discover                                          */
  /* ------------------------------------------------------------------------ */

  discoverFriends(
    ctx: RequestContext,
    callerRoute: BotRouteTuple,
    input: DiscoverFriendsToolInput = {}
  ): DiscoverFriendsToolOutput {
    const tenantId = normalizeTenant(ctx.tenantId)
    const accountId = resolveAccountId(ctx)
    if (callerRoute.accountId !== accountId) {
      throw new CloudConnectorError('FORBIDDEN', 'callerRoute.accountId does not match authenticated account', 403)
    }

    const callerKey = formatBotRouteKey(callerRoute)
    const callerPolicy = this.store.getAccountCollaborationStatusInternal(tenantId, accountId)
    const visibleBots = this.store.listVisibleBots(ctx)
    const grants = this.store.listWorkspaceContactGrants(ctx)
    const grantedTargetKeys = new Set(
      grants
        .filter((g) => g.actions.includes('DELEGATE') || g.actions.includes('DIRECTORY'))
        .map((g) => formatBotRouteKey(g.target))
    )

    const queryLower = input.query?.trim().toLowerCase()
    const friends: DiscoveredFriendDescriptor[] = []

    for (const bot of visibleBots) {
      if (!bot.enabled) continue
      const routeKey = formatBotRouteKey(bot.route)
      if (routeKey === callerKey) continue
      // Respect per-relationship isolation toggle (hidden from autonomous friend discovery)
      if (this.isolatedFriendPairs.has(this.friendPairKey(tenantId, callerKey, routeKey))) {
        continue
      }

      const isSameAccount = bot.route.accountId === accountId
      if (!isSameAccount) {
        // Strict defense-in-depth: isolated_account bots are NEVER discoverable cross-account
        if (callerPolicy.mode !== 'shared_workspace') continue
        const targetPolicy = this.store.getAccountCollaborationStatusInternal(tenantId, bot.route.accountId)
        if (
          targetPolicy.mode !== 'shared_workspace' ||
          !callerPolicy.workspaceId ||
          targetPolicy.workspaceId !== callerPolicy.workspaceId
        ) {
          continue
        }
      }

      if (input.providerId && bot.route.providerId !== input.providerId) continue
      if (input.onlyOnline && bot.onlineStatus !== 'online') continue
      if (input.onlyDelegatable && !bot.acceptsDelegation) continue
      if (input.capability && !bot.capabilities.includes(input.capability)) continue

      if (queryLower) {
        const haystack = [
          bot.displayName,
          bot.accountAlias,
          bot.route.providerId,
          bot.route.botId,
          bot.disambiguationLabel,
          ...bot.capabilities
        ]
          .join(' ')
          .toLowerCase()
        if (!haystack.includes(queryLower)) continue
      }

      const caps = ADAPTER_CAPABILITIES[bot.route.providerId]
      const relationship = isSameAccount
        ? 'same_account'
        : grantedTargetKeys.has(routeKey)
          ? 'explicit_contact_grant'
          : 'shared_workspace_friend'

      friends.push({
        route: { ...bot.route },
        routeKey,
        displayName: bot.displayName,
        accountAlias: bot.accountAlias,
        providerId: bot.route.providerId,
        capabilities: [...bot.capabilities],
        onlineStatus: bot.onlineStatus,
        locality: bot.locality,
        ...(bot.executionNodeId ? { executionNodeId: bot.executionNodeId } : {}),
        collaborationMode: bot.collaborationMode,
        ...(bot.workspaceId ? { workspaceId: bot.workspaceId } : {}),
        acceptsDelegation: bot.acceptsDelegation,
        autonomousToolCalling: caps.autonomousToolCalling,
        autonomousToolCallingReason: caps.autonomousToolCallingReason,
        disambiguationLabel: bot.disambiguationLabel,
        relationship
      })
    }

    friends.sort((a, b) => a.displayName.localeCompare(b.displayName) || a.routeKey.localeCompare(b.routeKey))

    return {
      workspaceMode: callerPolicy.mode,
      ...(callerPolicy.workspaceId ? { workspaceId: callerPolicy.workspaceId } : {}),
      totalVisible: friends.length,
      friends
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Tool 2: botark.friends.delegate_parallel                                 */
  /* ------------------------------------------------------------------------ */

  async delegateParallel(
    ctx: RequestContext,
    input: DelegateParallelToolInput,
    serverOpts: ServerToolExecutionOptions = {}
  ): Promise<ParallelDelegationBatchSnapshot> {
    const tenantId = normalizeTenant(ctx.tenantId)
    const accountId = resolveAccountId(ctx)

    if (input.callerRoute.accountId !== accountId) {
      throw new CloudConnectorError('FORBIDDEN', 'callerRoute.accountId does not match authenticated account', 403)
    }
    if (!input.sourceConversationId?.trim()) {
      throw new CloudConnectorError('INVALID_INPUT', 'sourceConversationId is required', 400)
    }
    if (!Array.isArray(input.targets) || input.targets.length === 0) {
      throw new CloudConnectorError('INVALID_INPUT', 'targets must be a non-empty array', 400)
    }

    // Fail-closed: NEVER allow full private history forwarding
    if (input.includesFullHistory === true) {
      throw new CloudConnectorError(
        'DELEGATION_DENIED',
        'Cross-bot delegation cannot forward full private chat history',
        403,
        { denyCode: 'private_history_forbidden' }
      )
    }

    const baseInstruction = typeof input.instruction === 'string' ? input.instruction.trim() : ''
    if (!baseInstruction && input.targets.some((t) => !t.instruction?.trim())) {
      throw new CloudConnectorError('INVALID_INPUT', 'instruction is required', 400)
    }

    // Fail-closed: block secrets/cookies/API keys in prompt or excerpts BEFORE dispatching to any target
    const secretCheckTexts = [
      baseInstruction,
      ...input.targets.map((t) => t.instruction?.trim() ?? ''),
      ...(input.excerpts ?? []).map((e) => e.text)
    ]
    for (const candidate of secretCheckTexts) {
      if (candidate && redactSecretsInText(candidate).redactedCount > 0) {
        throw new CloudConnectorError(
          'DELEGATION_DENIED',
          'Blocked parallel delegation: detected secret/credential pattern in outgoing context',
          403,
          { denyCode: 'secret_detected_in_payload' }
        )
      }
    }

    // Hard concurrency cap & per-account in-flight rate limit (429)
    const effectiveMaxConcurrency = Math.max(
      1,
      Math.min(
        this.maxConcurrency,
        typeof input.maxConcurrency === 'number' && Number.isFinite(input.maxConcurrency)
          ? Math.floor(input.maxConcurrency)
          : this.maxConcurrency
      )
    )
    const accountSlotKey = `${tenantId}:${accountId}`
    const currentInFlight = this.activeInFlightByAccount.get(accountSlotKey) ?? 0
    if (
      input.targets.length > effectiveMaxConcurrency ||
      currentInFlight + input.targets.length > this.maxConcurrency
    ) {
      throw new CloudConnectorError(
        'DELEGATION_DENIED',
        `Parallel delegation exceeded concurrency limit (requested=${input.targets.length}, active=${currentInFlight}, maxConcurrency=${effectiveMaxConcurrency})`,
        429,
        {
          errorCode: 'CONCURRENCY_LIMIT_EXCEEDED',
          maxConcurrency: effectiveMaxConcurrency,
          requestedTargets: input.targets.length,
          activeInFlight: currentInFlight
        }
      )
    }

    const batchId = input.batchId?.trim() || `batch_${randomBytes(6).toString('hex')}`
    const correlationId = input.correlationId?.trim() || `corr_${randomBytes(6).toString('hex')}`
    const nowMs = this.now()
    const maxRetries = Math.max(
      0,
      Math.min(
        this.maxRetriesPerTask,
        typeof input.maxRetries === 'number' && Number.isFinite(input.maxRetries)
          ? Math.floor(input.maxRetries)
          : this.maxRetriesPerTask
      )
    )
    const batchDefaultTimeoutMs = Math.max(
      MIN_TASK_TIMEOUT_MS,
      Math.min(
        HARD_MAX_TASK_TIMEOUT_MS,
        Math.floor(input.defaultTimeoutMs ?? this.defaultTimeoutMs)
      )
    )

    const visibleBots = this.store.listVisibleBots(ctx)
    const visibleByKey = new Map<string, HubBotDirectoryItem>()
    for (const bot of visibleBots) {
      visibleByKey.set(formatBotRouteKey(bot.route), bot)
    }

    const verifiedHumanTurnTrigger = serverOpts.verifiedHumanTurnTrigger === true
    const recordRealFriendDm = serverOpts.recordRealFriendDm === true
    const incomingTrace = input.trace ? [...input.trace] : []

    const tasks: InternalTaskState[] = input.targets.map((targetInput, index) => {
      const targetRouteKey = formatBotRouteKey(targetInput.targetRoute)
      const visible = visibleByKey.get(targetRouteKey)
      const taskId = targetInput.taskId?.trim() || `task_${index + 1}_${randomBytes(3).toString('hex')}`
      const requestId = `preq_${batchId}_${taskId}`
      const idempotencyKey = targetInput.idempotencyKey?.trim() || `${batchId}:${taskId}:attempt:1`
      const instruction = (targetInput.instruction ?? baseInstruction).trim()
      const timeoutMs = Math.max(
        MIN_TASK_TIMEOUT_MS,
        Math.min(HARD_MAX_TASK_TIMEOUT_MS, Math.floor(targetInput.timeoutMs ?? batchDefaultTimeoutMs))
      )
      const displayName = visible?.displayName ?? targetInput.targetRoute.botId
      const accountAlias = visible?.accountAlias ?? targetInput.targetRoute.accountId
      const locality = visible?.locality ?? (getCatalogEntry(targetInput.targetRoute.providerId)?.canEnrollInHub ? 'cloud_bot' : 'desktop_local_node')

      const snapshot: ParallelDelegationTaskSnapshot = {
        taskId,
        batchId,
        requestId,
        idempotencyKey,
        targetRoute: { ...targetInput.targetRoute },
        targetRouteKey,
        targetDisplayName: displayName,
        targetAccountAlias: accountAlias,
        targetProviderId: targetInput.targetRoute.providerId,
        locality,
        ...(visible?.executionNodeId ? { executionNodeId: visible.executionNodeId } : {}),
        instruction,
        status: 'queued',
        attempts: 0,
        maxRetries,
        retryable: false,
        timeoutMs,
        transmittedBytes: 0,
        droppedExcerptCount: 0,
        redactedSecretCount: 0,
        deduplicated: false,
        attribution: {
          route: { ...targetInput.targetRoute },
          routeKey: targetRouteKey,
          displayName,
          accountAlias,
          providerId: targetInput.targetRoute.providerId,
          locality,
          ...(visible?.executionNodeId ? { executionNodeId: visible.executionNodeId } : {}),
          impersonationForbidden: true
        }
      }

      return {
        snapshot,
        targetInput,
        retryIdempotencyCache: new Map(),
        excerpts: input.excerpts,
        authorizedExcerptIds: input.authorizedExcerptIds,
        authorizedArtifactIds: input.authorizedArtifactIds,
        budget: input.budget,
        incomingTrace,
        verifiedHumanTurnTrigger,
        recordRealFriendDm
      }
    })

    const batchState: InternalBatchState = {
      batchId,
      correlationId,
      tenantId,
      accountId,
      ownerId: ctx.actorId,
      sourceConversationId: input.sourceConversationId.trim(),
      sourceMessageId: input.sourceMessageId ?? serverOpts.sourceMessageId,
      callerRoute: { ...input.callerRoute },
      callerDisplayName: input.callerDisplayName ?? serverOpts.callerDisplayName,
      userIntent: (input.userIntent ?? baseInstruction).trim(),
      maxConcurrency: effectiveMaxConcurrency,
      writeBackToOrigin: input.writeBackToOrigin !== false,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      tasks
    }

    this.batches.set(batchId, batchState)
    this.emitBatchUpdate(batchState)

    // Reserve in-flight slots atomically and dispatch ALL targets truly concurrently
    this.activeInFlightByAccount.set(accountSlotKey, currentInFlight + tasks.length)
    try {
      await Promise.all(
        batchState.tasks.map((taskState) =>
          this.executeSingleTask(ctx, batchState, taskState, {
            approvalId: taskState.targetInput.approvalId,
            attemptNumber: 1,
            requestId: taskState.snapshot.requestId
          })
        )
      )
    } finally {
      const remaining = (this.activeInFlightByAccount.get(accountSlotKey) ?? tasks.length) - tasks.length
      if (remaining <= 0) this.activeInFlightByAccount.delete(accountSlotKey)
      else this.activeInFlightByAccount.set(accountSlotKey, remaining)
    }

    batchState.updatedAtMs = this.now()
    batchState.completedAtMs = this.now()
    this.writeBatchSummaryToOriginIfEnabled(ctx, batchState)

    const finalSnapshot = this.toBatchSnapshot(batchState)
    this.emitBatchUpdate(batchState)
    return finalSnapshot
  }

  /* ------------------------------------------------------------------------ */
  /* Tool 3: botark.friends.get_batch_status                                  */
  /* ------------------------------------------------------------------------ */

  getBatchStatus(ctx: RequestContext, batchId: string): ParallelDelegationBatchSnapshot {
    const batch = this.requireOwnedBatch(ctx, batchId)
    return this.toBatchSnapshot(batch)
  }

  /* ------------------------------------------------------------------------ */
  /* Tool 4: botark.friends.retry_task                                        */
  /* ------------------------------------------------------------------------ */

  async retryTask(
    ctx: RequestContext,
    input: RetryParallelTaskInput
  ): Promise<ParallelDelegationBatchSnapshot> {
    const batch = this.requireOwnedBatch(ctx, input.batchId)
    const taskState = batch.tasks.find((t) => t.snapshot.taskId === input.taskId)
    if (!taskState) {
      throw new CloudConnectorError('NOT_FOUND', `Task '${input.taskId}' not found in batch '${input.batchId}'`, 404)
    }

    const retryKey =
      input.retryIdempotencyKey?.trim() ||
      `${batch.batchId}:${taskState.snapshot.taskId}:retry:${taskState.snapshot.attempts + 1}`

    // Stable idempotency deduplication: re-submitting the same retryIdempotencyKey NEVER double-sends
    const cachedRetry = taskState.retryIdempotencyCache.get(retryKey)
    if (cachedRetry) {
      taskState.snapshot = { ...cachedRetry, deduplicated: true }
      batch.updatedAtMs = this.now()
      return this.toBatchSnapshot(batch)
    }

    if (!RETRYABLE_PARALLEL_TASK_STATUSES.has(taskState.snapshot.status)) {
      throw new CloudConnectorError(
        'CONFLICT',
        `Task '${input.taskId}' in status '${taskState.snapshot.status}' is not retryable`,
        409
      )
    }

    // Initial attempt is 1; retries allowed up to `1 + maxRetries`
    const nextAttempt = taskState.snapshot.attempts + 1
    if (nextAttempt > 1 + taskState.snapshot.maxRetries) {
      throw new CloudConnectorError(
        'DELEGATION_DENIED',
        `Retry limit exceeded for task '${input.taskId}' (maxRetries=${taskState.snapshot.maxRetries})`,
        429,
        { errorCode: 'RETRY_LIMIT_EXCEEDED', maxRetries: taskState.snapshot.maxRetries }
      )
    }

    const accountSlotKey = `${batch.tenantId}:${batch.accountId}`
    const currentInFlight = this.activeInFlightByAccount.get(accountSlotKey) ?? 0
    if (currentInFlight + 1 > this.maxConcurrency) {
      throw new CloudConnectorError(
        'DELEGATION_DENIED',
        `Cannot retry task: active in-flight concurrency limit reached (${this.maxConcurrency})`,
        429,
        { errorCode: 'CONCURRENCY_LIMIT_EXCEEDED', maxConcurrency: this.maxConcurrency }
      )
    }

    if (typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)) {
      taskState.snapshot = {
        ...taskState.snapshot,
        timeoutMs: Math.max(MIN_TASK_TIMEOUT_MS, Math.min(HARD_MAX_TASK_TIMEOUT_MS, Math.floor(input.timeoutMs)))
      }
    }

    this.activeInFlightByAccount.set(accountSlotKey, currentInFlight + 1)
    try {
      await this.executeSingleTask(ctx, batch, taskState, {
        approvalId: input.approvalId,
        attemptNumber: nextAttempt,
        requestId: `${taskState.snapshot.requestId}_r${nextAttempt}`,
        retryIdempotencyKey: retryKey
      })
    } finally {
      const remaining = (this.activeInFlightByAccount.get(accountSlotKey) ?? 1) - 1
      if (remaining <= 0) this.activeInFlightByAccount.delete(accountSlotKey)
      else this.activeInFlightByAccount.set(accountSlotKey, remaining)
    }

    taskState.retryIdempotencyCache.set(retryKey, { ...taskState.snapshot })
    batch.updatedAtMs = this.now()
    if (batch.tasks.every((t) => TERMINAL_PARALLEL_TASK_STATUSES.has(t.snapshot.status))) {
      batch.completedAtMs = this.now()
    }
    this.writeBatchSummaryToOriginIfEnabled(ctx, batch)
    this.emitBatchUpdate(batch)
    return this.toBatchSnapshot(batch)
  }

  /* ------------------------------------------------------------------------ */
  /* Tool 5 & 6: botark.friends.cancel_task / cancel_batch                    */
  /* ------------------------------------------------------------------------ */

  cancelTask(ctx: RequestContext, input: CancelParallelTaskInput): ParallelDelegationBatchSnapshot {
    const batch = this.requireOwnedBatch(ctx, input.batchId)
    const taskState = batch.tasks.find((t) => t.snapshot.taskId === input.taskId)
    if (!taskState) {
      throw new CloudConnectorError('NOT_FOUND', `Task '${input.taskId}' not found in batch '${input.batchId}'`, 404)
    }
    this.cancelTaskState(taskState, input.reason)
    batch.updatedAtMs = this.now()
    this.emitBatchUpdate(batch)
    return this.toBatchSnapshot(batch)
  }

  cancelBatch(ctx: RequestContext, input: CancelParallelBatchInput): ParallelDelegationBatchSnapshot {
    const batch = this.requireOwnedBatch(ctx, input.batchId)
    for (const taskState of batch.tasks) {
      if (
        taskState.snapshot.status === 'queued' ||
        taskState.snapshot.status === 'running' ||
        taskState.snapshot.status === 'approval_required'
      ) {
        this.cancelTaskState(taskState, 'Batch cancelled by caller')
      }
    }
    batch.updatedAtMs = this.now()
    batch.completedAtMs = this.now()
    this.emitBatchUpdate(batch)
    return this.toBatchSnapshot(batch)
  }

  /* ------------------------------------------------------------------------ */
  /* Unified Transport-Agnostic Tool Dispatcher (MCP + Native Tool Calling)   */
  /* ------------------------------------------------------------------------ */

  async invokeTool(
    ctx: RequestContext,
    callerRoute: BotRouteTuple,
    rawToolName: string,
    rawArgs: Record<string, unknown> = {},
    serverOpts: ServerToolExecutionOptions = {}
  ): Promise<{ toolName: AutonomousFriendToolName; result: unknown }> {
    const toolName = fromFunctionToolAlias(rawToolName)
    if (!toolName) {
      throw new CloudConnectorError('INVALID_INPUT', `Unknown autonomous friend tool: ${rawToolName}`, 400)
    }

    switch (toolName) {
      case AUTONOMOUS_FRIEND_TOOL_NAMES.discover: {
        const result = this.discoverFriends(ctx, callerRoute, {
          ...(typeof rawArgs.query === 'string' ? { query: rawArgs.query } : {}),
          ...(typeof rawArgs.providerId === 'string'
            ? { providerId: rawArgs.providerId as HubPlatformId }
            : {}),
          ...(typeof rawArgs.capability === 'string'
            ? { capability: rawArgs.capability as DiscoverFriendsToolInput['capability'] }
            : {}),
          ...(typeof rawArgs.onlyOnline === 'boolean' ? { onlyOnline: rawArgs.onlyOnline } : {}),
          ...(typeof rawArgs.onlyDelegatable === 'boolean'
            ? { onlyDelegatable: rawArgs.onlyDelegatable }
            : {})
        })
        return { toolName, result }
      }

      case AUTONOMOUS_FRIEND_TOOL_NAMES.delegateParallel: {
        const sourceConversationId =
          serverOpts.sourceConversationId ??
          (typeof rawArgs.sourceConversationId === 'string' ? rawArgs.sourceConversationId : '')
        const rawTargets = Array.isArray(rawArgs.targets) ? rawArgs.targets : []
        const targets: ParallelTargetInput[] = rawTargets.map((entry, idx) => {
          const obj = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>
          const routeObj = (obj.targetRoute && typeof obj.targetRoute === 'object'
            ? obj.targetRoute
            : obj.route && typeof obj.route === 'object'
              ? obj.route
              : {}) as Record<string, unknown>
          return {
            ...(typeof obj.taskId === 'string' ? { taskId: obj.taskId } : { taskId: `task_${idx + 1}` }),
            targetRoute: {
              hubId: String(routeObj.hubId ?? callerRoute.hubId),
              providerId: String(routeObj.providerId ?? '') as HubPlatformId,
              accountId: String(routeObj.accountId ?? ''),
              botId: String(routeObj.botId ?? '')
            },
            ...(typeof obj.instruction === 'string' ? { instruction: obj.instruction } : {}),
            ...(typeof obj.timeoutMs === 'number' ? { timeoutMs: obj.timeoutMs } : {}),
            ...(typeof obj.approvalId === 'string' ? { approvalId: obj.approvalId } : {}),
            ...(typeof obj.idempotencyKey === 'string' ? { idempotencyKey: obj.idempotencyKey } : {}),
            ...(obj.allowPrimaryThreadPollution === true ? { allowPrimaryThreadPollution: true } : {})
          }
        })

        // IMPORTANT SECURITY INVARIANT:
        // Never read `humanApproved` or `verifiedHumanTurnTrigger` from untrusted LLM/MCP args!
        const result = await this.delegateParallel(
          ctx,
          {
            sourceConversationId,
            sourceMessageId: serverOpts.sourceMessageId,
            callerRoute,
            callerDisplayName: serverOpts.callerDisplayName,
            ...(typeof rawArgs.batchId === 'string' ? { batchId: rawArgs.batchId } : {}),
            ...(typeof rawArgs.correlationId === 'string' ? { correlationId: rawArgs.correlationId } : {}),
            instruction: typeof rawArgs.instruction === 'string' ? rawArgs.instruction : '',
            ...(typeof rawArgs.userIntent === 'string' ? { userIntent: rawArgs.userIntent } : {}),
            targets,
            ...(Array.isArray(rawArgs.excerpts)
              ? { excerpts: rawArgs.excerpts as DelegationContextExcerpt[] }
              : {}),
            ...(Array.isArray(rawArgs.authorizedExcerptIds)
              ? { authorizedExcerptIds: rawArgs.authorizedExcerptIds as string[] }
              : {}),
            ...(Array.isArray(rawArgs.authorizedArtifactIds)
              ? { authorizedArtifactIds: rawArgs.authorizedArtifactIds as string[] }
              : {}),
            ...(rawArgs.includesFullHistory === true ? { includesFullHistory: true } : {}),
            ...(typeof rawArgs.maxConcurrency === 'number' ? { maxConcurrency: rawArgs.maxConcurrency } : {}),
            ...(typeof rawArgs.defaultTimeoutMs === 'number'
              ? { defaultTimeoutMs: rawArgs.defaultTimeoutMs }
              : {}),
            ...(typeof rawArgs.maxRetries === 'number' ? { maxRetries: rawArgs.maxRetries } : {}),
            ...(Array.isArray(rawArgs.trace) ? { trace: rawArgs.trace as DelegationTraceHop[] } : {}),
            ...(typeof rawArgs.writeBackToOrigin === 'boolean'
              ? { writeBackToOrigin: rawArgs.writeBackToOrigin }
              : {})
          },
          serverOpts
        )
        return { toolName, result }
      }

      case AUTONOMOUS_FRIEND_TOOL_NAMES.getBatchStatus: {
        const batchId = typeof rawArgs.batchId === 'string' ? rawArgs.batchId : ''
        return { toolName, result: this.getBatchStatus(ctx, batchId) }
      }

      case AUTONOMOUS_FRIEND_TOOL_NAMES.retryTask: {
        const result = await this.retryTask(ctx, {
          batchId: typeof rawArgs.batchId === 'string' ? rawArgs.batchId : '',
          taskId: typeof rawArgs.taskId === 'string' ? rawArgs.taskId : '',
          ...(typeof rawArgs.retryIdempotencyKey === 'string'
            ? { retryIdempotencyKey: rawArgs.retryIdempotencyKey }
            : {}),
          ...(typeof rawArgs.approvalId === 'string' ? { approvalId: rawArgs.approvalId } : {}),
          ...(typeof rawArgs.timeoutMs === 'number' ? { timeoutMs: rawArgs.timeoutMs } : {})
        })
        return { toolName, result }
      }

      case AUTONOMOUS_FRIEND_TOOL_NAMES.cancelTask: {
        const result = this.cancelTask(ctx, {
          batchId: typeof rawArgs.batchId === 'string' ? rawArgs.batchId : '',
          taskId: typeof rawArgs.taskId === 'string' ? rawArgs.taskId : '',
          ...(typeof rawArgs.reason === 'string' ? { reason: rawArgs.reason } : {})
        })
        return { toolName, result }
      }

      case AUTONOMOUS_FRIEND_TOOL_NAMES.cancelBatch: {
        const result = this.cancelBatch(ctx, {
          batchId: typeof rawArgs.batchId === 'string' ? rawArgs.batchId : ''
        })
        return { toolName, result }
      }
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Per-Task Execution Core (Independent Isolation, Guard, Timeout, Vault)   */
  /* ------------------------------------------------------------------------ */

  private async executeSingleTask(
    ctx: RequestContext,
    batch: InternalBatchState,
    taskState: InternalTaskState,
    opts: {
      approvalId?: string
      attemptNumber: number
      requestId: string
      retryIdempotencyKey?: string
    }
  ): Promise<void> {
    const startedAtMs = this.now()
    const targetRoute = taskState.snapshot.targetRoute
    const targetRouteKey = taskState.snapshot.targetRouteKey
    const callerRouteKey = formatBotRouteKey(batch.callerRoute)

    const markTerminal = (
      status: ParallelDelegationTaskStatus,
      patch: Partial<ParallelDelegationTaskSnapshot>
    ) => {
      const completedAtMs = this.now()
      taskState.snapshot = {
        ...taskState.snapshot,
        ...patch,
        status,
        attempts: opts.attemptNumber,
        startedAtMs,
        completedAtMs,
        latencyMs: Math.max(0, completedAtMs - startedAtMs),
        retryable:
          RETRYABLE_PARALLEL_TASK_STATUSES.has(status) &&
          opts.attemptNumber <= taskState.snapshot.maxRetries
      }
      batch.updatedAtMs = completedAtMs
      this.emitBatchUpdate(batch)
    }

    // Mark running immediately
    taskState.snapshot = {
      ...taskState.snapshot,
      status: 'running',
      attempts: opts.attemptNumber,
      startedAtMs,
      errorCode: undefined,
      errorMessage: undefined,
      statusCode: undefined,
      deduplicated: false
    }
    batch.updatedAtMs = startedAtMs
    this.emitBatchUpdate(batch)

    // 1. Strict isolated_account boundary check (403)
    const callerPolicy = this.store.getAccountCollaborationStatusInternal(batch.tenantId, batch.accountId)
    const targetPolicy = this.store.getAccountCollaborationStatusInternal(batch.tenantId, targetRoute.accountId)
    const isCrossAccount = targetRoute.accountId !== batch.accountId
    const isSharedWorkspace =
      !isCrossAccount ||
      (callerPolicy.mode === 'shared_workspace' &&
        targetPolicy.mode === 'shared_workspace' &&
        Boolean(callerPolicy.workspaceId) &&
        callerPolicy.workspaceId === targetPolicy.workspaceId)

    if (isCrossAccount && !isSharedWorkspace) {
      markTerminal('failed', {
        statusCode: 403,
        errorCode: 'ISOLATED_ACCOUNT_DENIED',
        errorMessage: `Target account '${targetRoute.accountId}' is isolated and cannot be discovered or delegated to`
      })
      return
    }

    if (this.isolatedFriendPairs.has(this.friendPairKey(batch.tenantId, callerRouteKey, targetRouteKey))) {
      markTerminal('failed', {
        statusCode: 403,
        errorCode: 'FRIEND_RELATIONSHIP_ISOLATED',
        errorMessage: `Friend relationship between '${callerRouteKey}' and '${targetRouteKey}' is isolated`
      })
      return
    }

    // 2. Build Hub-authoritative directory & evaluate `delegationGuard.ts`
    const visibleBots = this.store.listVisibleBots(ctx)
    const workspaceGrants = this.store.listWorkspaceContactGrants(ctx)
    const sameAccountBotKeys = visibleBots
      .filter((b) => b.route.accountId === batch.accountId && b.enabled)
      .map((b) => formatBotRouteKey(b.route))

    const directoryEntries: BotDirectoryEntry[] = visibleBots.map((bot) => {
      const botKey = formatBotRouteKey(bot.route)
      const caps = ADAPTER_CAPABILITIES[bot.route.providerId]
      const grantedCallerKeys = workspaceGrants
        .filter((g) => g.actions.includes('DELEGATE') && formatBotRouteKey(g.target) === botKey)
        .map((g) => formatBotRouteKey(g.source))

      const allowedCallerBotIds = Array.from(
        new Set([
          ...(bot.route.accountId === batch.accountId ? sameAccountBotKeys.filter((k) => k !== botKey) : []),
          ...(isSharedWorkspace && bot.collaborationMode === 'shared_workspace' && bot.workspaceId === callerPolicy.workspaceId
            ? [callerRouteKey]
            : []),
          ...grantedCallerKeys
        ])
      )

      return {
        botId: botKey,
        tenantId: batch.tenantId,
        accountId: bot.route.accountId,
        accountLabel: bot.accountAlias || bot.route.accountId,
        platformId: bot.route.providerId,
        displayName: bot.displayName,
        onlineStatus: bot.onlineStatus,
        enabled: bot.enabled,
        acceptsDelegation: bot.acceptsDelegation,
        isReadOnly: caps.isolatedDelegation === 'ephemeral-stateless',
        groups: [],
        sessionMode: caps.sessionPersistence,
        capabilities: [...bot.capabilities],
        adapterCapabilities: caps,
        visibilityPolicy: {
          allowHumanDirect: true,
          allowedCallerBotIds,
          requireApprovalForNewCallers: true
        }
      }
    })

    const serverSensitivityLevel: DelegationSensitivityLevel = !isSharedWorkspace
      ? 'cross_workspace'
      : 'normal'

    const persistedGuard = this.store.getPersistedDelegationGuardState()
    // For parallel siblings inside the same batch, use incomingTrace for cycle checks
    // while reading server-authoritative persisted trace if a previous hop already exists.
    const existingPersistedTrace = persistedGuard.traceByCorrelation.get(batch.correlationId)
    const effectiveTraceForGuard =
      taskState.incomingTrace.length > 0
        ? taskState.incomingTrace
        : existingPersistedTrace ?? []

    const delegationReq: DelegationRequest = {
      requestId: opts.requestId,
      correlationId: batch.correlationId,
      tenantId: batch.tenantId,
      accountId: batch.accountId,
      sourceConversationId: batch.sourceConversationId,
      callerKind: 'bot',
      callerBotId: callerRouteKey,
      targetBotId: targetRouteKey,
      mode: 'sync',
      context: {
        explicitInstruction: taskState.snapshot.instruction,
        sensitivityLevel: serverSensitivityLevel,
        userExplicitlyRequested: taskState.verifiedHumanTurnTrigger,
        ...(taskState.excerpts ? { excerpts: taskState.excerpts } : {}),
        ...(taskState.authorizedExcerptIds ? { authorizedExcerptIds: taskState.authorizedExcerptIds } : {}),
        ...(taskState.authorizedArtifactIds ? { authorizedArtifactIds: taskState.authorizedArtifactIds } : {})
      },
      ...(taskState.budget ? { budget: taskState.budget } : {}),
      trace: effectiveTraceForGuard,
      ...(taskState.targetInput.allowPrimaryThreadPollution ? { allowPrimaryThreadPollution: true } : {}),
      createdAtMs: startedAtMs
    }

    const guardState: DelegationGuardState = {
      directory: directoryEntries,
      authenticatedPrincipalId: batch.ownerId,
      verifiedHumanTurnTrigger: taskState.verifiedHumanTurnTrigger,
      serverSensitivityLevel,
      serverTraceByCorrelationId:
        taskState.incomingTrace.length > 0
          ? new Map([[batch.correlationId, taskState.incomingTrace]])
          : persistedGuard.traceByCorrelation,
      chainHopCountByCorrelationId: persistedGuard.hopsByCorrelation,
      idempotencyRecords: persistedGuard.idempotencyRecords,
      scopedLeases: this.listScopedTrustLeases(ctx),
      nowMs: startedAtMs
    }

    const verdict = evaluateDelegationGuard(delegationReq, guardState)

    if (verdict.decision === 'deny') {
      const statusCode =
        verdict.denyCode === 'idempotency_conflict'
          ? 409
          : verdict.denyCode === 'invalid_request'
            ? 400
            : 403
      markTerminal('failed', {
        statusCode,
        errorCode:
          verdict.denyCode === 'cycle_detected' ||
          verdict.denyCode === 'self_delegation_forbidden' ||
          verdict.denyCode === 'max_depth_exceeded' ||
          verdict.denyCode === 'max_hops_exceeded' ||
          verdict.denyCode === 'duplicate_hop_in_chain'
            ? 'DELEGATION_GUARD_BLOCKED'
            : verdict.denyCode.toUpperCase(),
        errorMessage: verdict.message,
        auditId: verdict.audit.auditId
      })
      return
    }

    if (verdict.decision === 'deduplicated') {
      const existingReply = verdict.existingResponse.rawReply ?? verdict.existingResponse.summary ?? ''
      markTerminal('completed', {
        rawResponse: existingReply,
        quotedForCaller: frameUntrustedBotReply(
          `${taskState.snapshot.targetDisplayName} (${taskState.snapshot.targetProviderId} · ${taskState.snapshot.targetAccountAlias})`,
          existingReply
        ),
        deduplicated: true,
        auditId: verdict.audit.auditId
      })
      return
    }

    // Build minimal authorized prompt (NEVER full DM history)
    const minimalParts = [verdict.trimmedContext.explicitInstruction]
    for (const excerpt of verdict.trimmedContext.excerpts) {
      minimalParts.push(`[Excerpt ${excerpt.messageId} by ${excerpt.author}] ${excerpt.text}`)
    }
    const minimalPrompt = minimalParts.join('\n\n')

    // 3. Honest Desktop Execution Node Check for T4 / unapproved T2 (503 EXECUTION_NODE_OFFLINE)
    const targetBot = visibleBots.find((b) => formatBotRouteKey(b.route) === targetRouteKey)
    const catalog = getCatalogEntry(targetRoute.providerId)
    const requiresDesktopNode =
      !catalog || !catalog.canEnrollInHub || targetBot?.locality === 'desktop_local_node'

    if (requiresDesktopNode) {
      const onlineNode = this.findOnlineDesktopNode(ctx, targetRouteKey)
      if (!onlineNode) {
        markTerminal('node_offline', {
          statusCode: 503,
          errorCode: 'EXECUTION_NODE_OFFLINE',
          errorMessage: `Desktop execution node for ${targetRoute.providerId} is offline; local credentials are never uploaded to Hub`,
          ...(catalog?.nativeWebUrl ? { nativeWebUrl: catalog.nativeWebUrl } : {}),
          transmittedBytes: verdict.trimmedContext.transmittedBytes,
          droppedExcerptCount: verdict.trimmedContext.droppedExcerptCount,
          redactedSecretCount: verdict.trimmedContext.redactedSecretCount,
          auditId: verdict.audit.auditId
        })
        return
      }
    }

    // 4. Unforgeable Server-Side Approval Ticket Gate (NEVER fabricates `humanApproved: true`!)
    if (verdict.decision === 'require_approval') {
      const instructionHash = createHash('sha256')
        .update(
          JSON.stringify({
            sourceConversationId: batch.sourceConversationId,
            targetRouteKey,
            callerRouteKey,
            instruction: minimalPrompt,
            excerpts: verdict.trimmedContext.excerpts,
            artifacts: verdict.trimmedContext.authorizedArtifactIds
          }),
          'utf8'
        )
        .digest('hex')

      const suppliedApprovalId = opts.approvalId?.trim()
      if (suppliedApprovalId) {
        try {
          this.store.consumeApprovedDelegationTicket(ctx, {
            approvalId: suppliedApprovalId,
            sourceConversationId: batch.sourceConversationId,
            targetRouteKey,
            callerRouteKey,
            instructionHash
          })
        } catch (err) {
          markTerminal('approval_required', {
            statusCode: 403,
            errorCode: 'APPROVAL_REQUIRED',
            errorMessage: sanitizeSafeErrorMessage(err),
            approvalId: suppliedApprovalId,
            approvalReasons: [...verdict.approvalReasons],
            transmittedBytes: verdict.trimmedContext.transmittedBytes,
            droppedExcerptCount: verdict.trimmedContext.droppedExcerptCount,
            redactedSecretCount: verdict.trimmedContext.redactedSecretCount,
            auditId: verdict.audit.auditId
          })
          return
        }
      } else {
        const ticket = this.store.createDelegationApprovalTicket(ctx, {
          sourceConversationId: batch.sourceConversationId,
          targetRouteKey,
          callerRouteKey,
          instructionHash,
          reasons: verdict.approvalReasons
        })
        markTerminal('approval_required', {
          statusCode: 403,
          errorCode: 'APPROVAL_REQUIRED',
          errorMessage: `Delegation requires server-verified human approval (${verdict.approvalReasons.join('; ')})`,
          approvalId: ticket.approvalId,
          approvalExpiresAtMs: ticket.expiresAtMs,
          approvalReasons: [...verdict.approvalReasons],
          transmittedBytes: verdict.trimmedContext.transmittedBytes,
          droppedExcerptCount: verdict.trimmedContext.droppedExcerptCount,
          redactedSecretCount: verdict.trimmedContext.redactedSecretCount,
          auditId: verdict.audit.auditId
        })
        return
      }
    }

    // 5. Execute target with independent per-task AbortController & timeout
    const controller = new AbortController()
    taskState.controller = controller
    let timedOut = false
    const effectiveBudget = resolveDelegationBudget(undefined, taskState.budget)
    const effectiveTimeoutMs = Math.min(taskState.snapshot.timeoutMs, effectiveBudget.timeoutMs)
    const timeoutHandle = setTimeout(() => {
      timedOut = true
      controller.abort(new Error(`Task timed out after ${effectiveTimeoutMs}ms`))
    }, effectiveTimeoutMs)

    try {
      let outputText: string
      let resolvedConnectorId: string | undefined

      if (this.targetExecutor) {
        const execResult = await this.targetExecutor({
          batchId: batch.batchId,
          taskId: taskState.snapshot.taskId,
          requestId: opts.requestId,
          attempt: opts.attemptNumber,
          targetRoute,
          targetRouteKey,
          prompt: minimalPrompt,
          signal: controller.signal
        })
        outputText = execResult.text
        resolvedConnectorId = execResult.connectorId
      } else {
        const execResult = await this.executeViaCloudConnectorVault(ctx, batch, targetRoute, {
          requestId: opts.requestId,
          prompt: minimalPrompt,
          signal: controller.signal
        })
        outputText = execResult.text
        resolvedConnectorId = execResult.connectorId
      }

      if (controller.signal.aborted) {
        if (timedOut) {
          markTerminal('timeout', {
            statusCode: 504,
            errorCode: 'TASK_TIMEOUT',
            errorMessage: `Target '${taskState.snapshot.targetDisplayName}' timed out after ${effectiveTimeoutMs}ms`,
            transmittedBytes: verdict.trimmedContext.transmittedBytes,
            droppedExcerptCount: verdict.trimmedContext.droppedExcerptCount,
            redactedSecretCount: verdict.trimmedContext.redactedSecretCount,
            auditId: verdict.audit.auditId
          })
        } else {
          markTerminal('cancelled', {
            statusCode: 499,
            errorCode: 'TASK_CANCELLED',
            errorMessage: 'Task cancelled by caller',
            auditId: verdict.audit.auditId
          })
        }
        return
      }

      // Persist delegation record & guard hop trace in HubStore
      const created = this.store.createDelegation(ctx, {
        sourceConversationId: batch.sourceConversationId,
        targetRoute,
        callerRoute: batch.callerRoute,
        instruction: minimalPrompt,
        idempotencyKey: opts.retryIdempotencyKey ?? opts.requestId
      })
      const updatedDelegation =
        this.store.updateDelegationResult(ctx, created.delegation.delegationId, {
          replyText: outputText,
          status: 'completed'
        }) ?? {
          ...created.delegation,
          replyText: outputText,
          status: 'completed' as const
        }

      this.store.recordPersistedDelegationGuardState({
        correlationId: batch.correlationId,
        nextTrace: verdict.nextTrace,
        nextChainHopCount: verdict.nextChainHopCount
      })

      if (taskState.recordRealFriendDm && updatedDelegation.delegationConversationId) {
        const dmSnap = this.store.getConversationSnapshot(ctx, updatedDelegation.delegationConversationId)
        const outboundMsg = dmSnap.messages[dmSnap.messages.length - 1]
        const replyPosted = this.store.postMessage(
          ctx,
          {
            conversationId: updatedDelegation.delegationConversationId,
            text: `[${taskState.snapshot.targetDisplayName} · ${taskState.snapshot.targetAccountAlias}] ${outputText}`,
            metadata: {
              kind: 'friend_dm_reply',
              batchId: batch.batchId,
              taskId: taskState.snapshot.taskId,
              delegationId: updatedDelegation.delegationId,
              targetRouteKey
            }
          },
          {
            botAuthor: {
              authorId: targetRouteKey,
              authorKind: 'bot',
              authorDisplayName: taskState.snapshot.targetDisplayName,
              authorRoute: targetRoute
            }
          }
        )
        this.friendDmRecordsByTask.set(`${batch.batchId}::${taskState.snapshot.taskId}`, {
          friendDmConversationId: updatedDelegation.delegationConversationId,
          ...(outboundMsg ? { outboundMessageId: outboundMsg.messageId } : {}),
          inboundMessageId: replyPosted.data.messageId
        })
      }

      const label = `${taskState.snapshot.targetDisplayName} (${targetRoute.providerId} · ${taskState.snapshot.targetAccountAlias})`
      markTerminal('completed', {
        rawResponse: outputText,
        quotedForCaller: frameUntrustedBotReply(label, outputText),
        delegationId: updatedDelegation.delegationId,
        transmittedBytes: verdict.trimmedContext.transmittedBytes,
        droppedExcerptCount: verdict.trimmedContext.droppedExcerptCount,
        redactedSecretCount: verdict.trimmedContext.redactedSecretCount,
        auditId: verdict.audit.auditId,
        ...(resolvedConnectorId ? {} : {})
      })
    } catch (error) {
      if (timedOut) {
        markTerminal('timeout', {
          statusCode: 504,
          errorCode: 'TASK_TIMEOUT',
          errorMessage: `Target '${taskState.snapshot.targetDisplayName}' timed out after ${effectiveTimeoutMs}ms`,
          transmittedBytes: verdict.trimmedContext.transmittedBytes,
          droppedExcerptCount: verdict.trimmedContext.droppedExcerptCount,
          redactedSecretCount: verdict.trimmedContext.redactedSecretCount,
          auditId: verdict.audit.auditId
        })
      } else if (controller.signal.aborted) {
        markTerminal('cancelled', {
          statusCode: 499,
          errorCode: 'TASK_CANCELLED',
          errorMessage: taskState.snapshot.errorMessage || 'Task cancelled by caller',
          auditId: verdict.audit.auditId
        })
      } else if (error instanceof CloudConnectorError) {
        markTerminal(error.code === 'EXECUTION_NODE_OFFLINE' ? 'node_offline' : 'failed', {
          statusCode: error.status,
          errorCode: error.code,
          errorMessage: sanitizeSafeErrorMessage(error),
          auditId: verdict.audit.auditId
        })
      } else {
        markTerminal('failed', {
          statusCode: 502,
          errorCode: 'UPSTREAM_ERROR',
          errorMessage: sanitizeSafeErrorMessage(error),
          auditId: verdict.audit.auditId
        })
      }
    } finally {
      clearTimeout(timeoutHandle)
      taskState.controller = undefined
    }
  }

  private async executeViaCloudConnectorVault(
    ctx: RequestContext,
    batch: InternalBatchState,
    targetRoute: BotRouteTuple,
    opts: { requestId: string; prompt: string; signal: AbortSignal }
  ): Promise<{ text: string; connectorId: string }> {
    const connector = this.vault.findActiveConnectorByRoute(batch.tenantId, targetRoute)
    if (!connector) {
      const targetKey = formatBotRouteKey(targetRoute)
      if (this.vault.hasRevokedConnectorForRoute(batch.tenantId, targetRoute)) {
        throw new CloudConnectorError('REVOKED', `Target cloud connector has been revoked (${targetKey})`, 403)
      }
      throw new CloudConnectorError(
        'CONNECTOR_NOT_ENROLLED',
        `Target cloud connector is not enrolled in Hub vault (${targetKey})`,
        503
      )
    }

    const isCrossAccount = targetRoute.accountId !== batch.accountId
    const opened = this.vault.openSecretForExecution(batch.tenantId, connector.connectorId, {
      expectedOwnerId: ctx.actorId,
      expectedAccountId: batch.accountId,
      allowSharedWorkspace: isCrossAccount,
      ...(isCrossAccount ? { expectedTargetAccountId: targetRoute.accountId } : {})
    })

    const text = await this.invokeUpstreamIsolated({
      providerId: opened.record.providerId,
      config: opened.config,
      secret: opened.secret,
      requestId: opts.requestId,
      prompt: opts.prompt,
      signal: opts.signal
    })
    assertTextContainsNoSecrets(text, opened.sensitiveValues)
    return { text, connectorId: connector.connectorId }
  }

  private async invokeUpstreamIsolated(params: {
    providerId: HubPlatformId
    config: CloudConnectorNonSecretConfig
    secret: CloudConnectorSecretPayload
    requestId: string
    prompt: string
    signal: AbortSignal
  }): Promise<string> {
    if (params.providerId === 'gemini') {
      const baseUrl = params.config.baseUrl || GEMINI_BASE_URL
      await assertSafeOutboundEndpointDns(baseUrl, {
        allowLoopback: this.vault.loopbackEndpointsAllowed,
        label: 'Gemini baseUrl',
        dnsLookup: this.dnsLookup
      })
      const outcome = await geminiStreamGenerate({
        endpoint: { baseUrl, apiKey: params.secret.apiKey! },
        model: params.config.model || GEMINI_MODEL,
        contents: [buildGeminiUserContent(params.prompt)],
        temperature: params.config.temperature,
        isolatedRun: true,
        requestId: params.requestId,
        signal: params.signal,
        fetchImpl: this.fetchImpl
      })
      return outcome.text
    }

    if (params.providerId === 'qwen') {
      const endpointUrl =
        params.config.loopbackEndpointOverride ||
        (params.config.region === 'intl'
          ? 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions'
          : 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions')
      await assertSafeOutboundEndpointDns(endpointUrl, {
        allowLoopback: this.vault.loopbackEndpointsAllowed,
        label: 'Qwen endpoint',
        dnsLookup: this.dnsLookup
      })
      const outcome = await qwenStreamChat({
        endpoint: {
          region: params.config.region || 'cn',
          apiKey: params.secret.apiKey!,
          loopbackEndpointOverride: params.config.loopbackEndpointOverride
        },
        model: params.config.model || QWEN_MODEL,
        messages: [{ role: 'user', content: params.prompt }],
        temperature: params.config.temperature,
        isolatedRun: true,
        signal: params.signal,
        fetchImpl: this.fetchImpl
      })
      return outcome.text
    }

    if (params.providerId === 'doubao') {
      const endpointUrl =
        params.config.loopbackEndpointOverride ||
        'https://ark.cn-beijing.volces.com/api/v3/chat/completions'
      await assertSafeOutboundEndpointDns(endpointUrl, {
        allowLoopback: this.vault.loopbackEndpointsAllowed,
        label: 'Doubao endpoint',
        dnsLookup: this.dnsLookup
      })
      const outcome = await doubaoStreamChat({
        endpoint: {
          apiKey: params.secret.apiKey!,
          loopbackEndpointOverride: params.config.loopbackEndpointOverride
        },
        model: params.config.model || DOUBAO_MODEL,
        messages: [{ role: 'user', content: params.prompt }],
        temperature: params.config.temperature,
        isolatedRun: true,
        signal: params.signal,
        fetchImpl: this.fetchImpl
      })
      return outcome.text
    }

    if (params.providerId === 'hermes' || params.providerId === 'ds-bot') {
      const gatewayUrl = (params.config.gatewayUrl ?? '').replace(/\/+$/, '')
      await assertSafeOutboundEndpointDns(gatewayUrl, {
        allowLoopback: this.vault.loopbackEndpointsAllowed,
        label: `${params.providerId} gatewayUrl`,
        dnsLookup: this.dnsLookup
      })
      const targetUrl =
        params.providerId === 'hermes'
          ? `${gatewayUrl}/v1/chat/completions`
          : params.config.transportMode === 'mcp'
            ? gatewayUrl
            : `${gatewayUrl}/api/bot`
      const body =
        params.providerId === 'hermes'
          ? { model: params.config.model || 'hermes-agent', messages: [{ role: 'user', content: params.prompt }], stream: false }
          : { ...(params.config.agentId ? { agentId: params.config.agentId } : {}), text: params.prompt, stream: false }
      const response = await this.fetchImpl(targetUrl, {
        method: 'POST',
        redirect: 'error',
        signal: params.signal,
        headers: {
          Accept: 'text/event-stream, application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.secret.token!}`
        },
        body: JSON.stringify(body)
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error(`${params.providerId} HTTP ${response.status}`)
      }
      const contentType = response.headers.get('content-type') || ''
      if (contentType.includes('text/event-stream') && response.body) {
        const raw = await readBoundedText(response, MAX_T3_RESPONSE_BYTES, params.signal)
        const parser = new SseParser()
        let text = ''
        for (const frame of [...parser.feed(raw), ...parser.flush()]) {
          if (!frame.data || frame.data.trim() === '[DONE]') continue
          const parsed = JSON.parse(frame.data) as {
            delta?: string
            text?: string
            choices?: Array<{ delta?: { content?: string } }>
          }
          text += parsed.choices?.[0]?.delta?.content ?? parsed.delta ?? parsed.text ?? ''
        }
        if (!text.trim()) throw new Error(`${params.providerId} returned empty stream`)
        return text
      }
      const raw = await readBoundedText(response, MAX_T3_RESPONSE_BYTES, params.signal)
      const parsed = JSON.parse(raw) as {
        text?: string
        reply?: string
        choices?: Array<{ message?: { content?: string } }>
      }
      const text = parsed.text ?? parsed.reply ?? parsed.choices?.[0]?.message?.content ?? ''
      if (!text.trim()) throw new Error(`${params.providerId} returned empty reply`)
      return text
    }

    throw new CloudConnectorError('LOCAL_NODE_ONLY', `Unsupported cloud provider: ${params.providerId}`, 403)
  }

  private findOnlineDesktopNode(ctx: RequestContext, targetRouteKey: string) {
    const nowMs = this.now()
    const nodes = this.store.listExecutionNodes(ctx)
    return nodes.find(
      (n) =>
        n.status === 'online' &&
        nowMs - n.lastHeartbeatAtMs <= this.desktopNodeTtlMs &&
        (n.exposedBotKeys.length === 0 || n.exposedBotKeys.includes(targetRouteKey))
    )
  }

  private cancelTaskState(taskState: InternalTaskState, reason?: string): void {
    if (
      taskState.snapshot.status === 'completed' ||
      taskState.snapshot.status === 'cancelled'
    ) {
      return
    }
    taskState.controller?.abort(new Error(reason || 'Task cancelled by caller'))
    const nowMs = this.now()
    taskState.snapshot = {
      ...taskState.snapshot,
      status: 'cancelled',
      completedAtMs: nowMs,
      latencyMs: taskState.snapshot.startedAtMs ? Math.max(0, nowMs - taskState.snapshot.startedAtMs) : 0,
      retryable: false,
      errorCode: 'TASK_CANCELLED',
      errorMessage: reason || 'Task cancelled by caller'
    }
  }

  private writeBatchSummaryToOriginIfEnabled(ctx: RequestContext, batch: InternalBatchState): void {
    if (!batch.writeBackToOrigin) return
    const snapshot = this.toBatchSnapshot(batch)
    const lines = snapshot.tasks.map((t) => {
      if (t.status === 'completed' && t.rawResponse) {
        return `- [${t.targetDisplayName} · ${t.targetAccountAlias}] ${t.rawResponse}`
      }
      if (t.status === 'approval_required') {
        return `- [${t.targetDisplayName} · ${t.targetAccountAlias}] 待审批（approvalId: ${t.approvalId ?? 'unknown'}）`
      }
      if (t.status === 'node_offline') {
        return `- [${t.targetDisplayName} · ${t.targetAccountAlias}] 执行节点离线（503 EXECUTION_NODE_OFFLINE）`
      }
      return `- [${t.targetDisplayName} · ${t.targetAccountAlias}] ${t.status}: ${t.errorCode ?? 'ERROR'}`
    })

    const posted = this.store.postMessage(
      ctx,
      {
        conversationId: batch.sourceConversationId,
        text: `[Parallel Collaboration · ${batch.batchId}]\n${lines.join('\n')}`,
        metadata: {
          kind: 'parallel_delegation_batch',
          batchId: batch.batchId,
          correlationId: batch.correlationId,
          status: snapshot.status,
          tasks: snapshot.tasks.map((t) => ({
            taskId: t.taskId,
            targetRouteKey: t.targetRouteKey,
            targetDisplayName: t.targetDisplayName,
            targetAccountAlias: t.targetAccountAlias,
            targetProviderId: t.targetProviderId,
            status: t.status,
            attempts: t.attempts,
            latencyMs: t.latencyMs,
            delegationId: t.delegationId,
            approvalId: t.approvalId,
            errorCode: t.errorCode
          }))
        }
      },
      {
        botAuthor: {
          authorId: formatBotRouteKey(batch.callerRoute),
          authorKind: 'bot',
          authorDisplayName: batch.callerDisplayName || batch.callerRoute.botId,
          authorRoute: batch.callerRoute
        }
      }
    )
    batch.originWriteBackMessageId = posted.data.messageId
  }

  private requireOwnedBatch(ctx: RequestContext, batchId: string): InternalBatchState {
    const batch = this.batches.get(batchId)
    if (!batch) {
      throw new CloudConnectorError('NOT_FOUND', `Parallel delegation batch '${batchId}' not found`, 404)
    }
    const tenantId = normalizeTenant(ctx.tenantId)
    const accountId = resolveAccountId(ctx)
    if (batch.tenantId !== tenantId || batch.accountId !== accountId) {
      throw new CloudConnectorError(
        'FORBIDDEN',
        `Batch '${batchId}' is not accessible to the authenticated account`,
        403
      )
    }
    return batch
  }

  private toBatchSnapshot(batch: InternalBatchState): ParallelDelegationBatchSnapshot {
    const tasks = batch.tasks.map((t) => ({ ...t.snapshot }))
    const status = computeParallelBatchStatus(tasks)
    const base: ParallelDelegationBatchSnapshot = {
      batchId: batch.batchId,
      correlationId: batch.correlationId,
      sourceConversationId: batch.sourceConversationId,
      ...(batch.sourceMessageId ? { sourceMessageId: batch.sourceMessageId } : {}),
      callerRoute: { ...batch.callerRoute },
      ...(batch.callerDisplayName ? { callerDisplayName: batch.callerDisplayName } : {}),
      userIntent: batch.userIntent,
      status,
      maxConcurrency: batch.maxConcurrency,
      createdAtMs: batch.createdAtMs,
      updatedAtMs: batch.updatedAtMs,
      ...(batch.completedAtMs ? { completedAtMs: batch.completedAtMs } : {}),
      totalTasks: tasks.length,
      completedCount: tasks.filter((t) => t.status === 'completed').length,
      runningCount: tasks.filter((t) => t.status === 'running').length,
      queuedCount: tasks.filter((t) => t.status === 'queued').length,
      failedCount: tasks.filter((t) => t.status === 'failed').length,
      timeoutCount: tasks.filter((t) => t.status === 'timeout').length,
      cancelledCount: tasks.filter((t) => t.status === 'cancelled').length,
      approvalRequiredCount: tasks.filter((t) => t.status === 'approval_required').length,
      nodeOfflineCount: tasks.filter((t) => t.status === 'node_offline').length,
      ...(batch.originWriteBackMessageId ? { originWriteBackMessageId: batch.originWriteBackMessageId } : {}),
      tasks
    }
    return {
      ...base,
      synthesisContext: buildParallelSynthesisContext(base)
    }
  }

  private emitBatchUpdate(batch: InternalBatchState): void {
    if (!this.onBatchUpdate) return
    this.onBatchUpdate(this.toBatchSnapshot(batch))
  }
}
