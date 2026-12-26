import { randomUUID } from 'node:crypto'
import { createServer, type IncomingHttpHeaders, type Server as HttpServer, type ServerResponse } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { sharedMcpJsonSchemaValidator } from '../mcpValidator'
import type { ExternalBotAdapterRouter } from './mockAdapters'
import {
  canonicalExternalBotId,
  checkTransportSecurity,
  ExternalApprovalCoordinator,
  ExternalAuditLog,
  ExternalIdempotencyStore,
  ExternalScopedTokenStore,
  ExternalSlidingWindowRateLimiter,
  redactExternalSummary,
  resolveActionPolicy,
  resolveAllowedExternalBot,
  sha256Hex,
  validateAndTrimExternalContext,
  validateCorrelationChain
} from './security'
import {
  EXTERNAL_MCP_PROTOCOL_VERSION,
  EXTERNAL_MCP_SCOPES,
  EXTERNAL_MCP_SERVICE_NAME,
  EXTERNAL_MCP_UNTRUSTED_NOTICE,
  type ExternalActionPolicies,
  type ExternalBotDescriptor,
  type ExternalBotPublicView,
  type ExternalBotTarget,
  type ExternalCancellationMode,
  type ExternalCorrelationChain,
  type ExternalDelegationRecord,
  type ExternalDelegationStatus,
  type ExternalDeliveryMode,
  type ExternalDmDeliveryRecord,
  type ExternalMcpAuditInput,
  type ExternalMcpPrincipal,
  type ExternalMcpScope,
  type OAuthProtectedResourceMetadata
} from './types'

const LOOPBACK_HOST = '127.0.0.1'
const MAX_REQUEST_BODY_BYTES = 256 * 1024
const DEFAULT_WAIT_MS = 15_000
const MAX_WAIT_MS = 60_000
const DEFAULT_EXECUTION_TIMEOUT_MS = 120_000
const DEFAULT_RECORD_TTL_MS = 60 * 60 * 1000
const DEFAULT_MAX_FOLLOW_UPS = 3
const MAX_RESULT_CHARS = 100_000

const EXTERNAL_SERVER_INFO = {
  name: EXTERNAL_MCP_SERVICE_NAME,
  version: '2.0.0'
} as const

export const EXTERNAL_MCP_TOOLS: Tool[] = [
  {
    name: 'discover_bots',
    description:
      'Discover BotArk bots that this OAuth/scoped token is explicitly authorized to view and delegate to. ' +
      'Returns capabilities, follow-up/partial/cancel support, and explicit platform limitations. Never enumerates unauthorized bots.',
    inputSchema: {
      type: 'object',
      properties: {
        capability: { type: 'string', description: 'Optional capability tag filter (e.g. search, coding, design, analysis).' },
        platform_id: { type: 'string', description: 'Optional platform_id filter (e.g. grok, dot, meta-muse, gemini, gemini-web).' },
        online_only: { type: 'boolean', description: 'When true, return only currently online bots.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'delegate_to_bot',
    description:
      'Delegate a self-contained task to one authorized BotArk target bot without sharing full private chat history. ' +
      'Supports async long-running execution, streaming partial results, private DM return recording, idempotency_key, and loop guards.',
    inputSchema: {
      type: 'object',
      properties: {
        bot_id: { type: 'string', description: 'Canonical bot_id returned by discover_bots (platformId:accountId:agentId).' },
        task: { type: 'string', description: 'Minimal self-contained task instruction. Never include credentials or full private chat logs.' },
        idempotency_key: { type: 'string', description: 'Optional caller idempotency key to prevent duplicate execution on retries.' },
        wait_ms: { type: 'integer', minimum: 0, maximum: MAX_WAIT_MS, description: 'Inline wait ceiling in ms before returning status=running.' },
        delivery_mode: { type: 'string', enum: ['inline', 'dm_return'], description: 'Return inline only or also archive to private DM thread.' },
        reply_channel: { type: 'string', description: 'Optional caller private thread/channel identifier for dm_return archiving.' },
        context_snippets: {
          type: 'array',
          description: 'Optional bounded list of excerpts explicitly authorized by the user (each item must set explicitly_authorized=true).',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              source_label: { type: 'string' },
              text: { type: 'string' },
              explicitly_authorized: { type: 'boolean' }
            },
            required: ['text', 'explicitly_authorized'],
            additionalProperties: false
          }
        },
        correlation_chain: {
          type: 'object',
          description: 'Optional anti-loop correlation chain propagated across multi-bot hops.',
          properties: {
            root_correlation_id: { type: 'string' },
            visited_bot_ids: { type: 'array', items: { type: 'string' } },
            depth: { type: 'integer', minimum: 0 },
            max_depth: { type: 'integer', minimum: 1 }
          },
          additionalProperties: false
        }
      },
      required: ['bot_id', 'task'],
      additionalProperties: false
    }
  },
  {
    name: 'get_delegation_status',
    description:
      'Check status, execution phase, approval state, partial result preview, and follow-up eligibility for a delegation owned by this caller.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'The request_id returned by delegate_to_bot or follow_up_delegation.' }
      },
      required: ['request_id'],
      additionalProperties: false
    }
  },
  {
    name: 'get_delegation_result',
    description:
      'Retrieve the final (or latest partial) result, verified source attribution, and private DM delivery record for a caller-owned delegation.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'The request_id returned by delegate_to_bot or follow_up_delegation.' },
        include_partial: { type: 'boolean', description: 'Include partial_result when the delegation is still running.' }
      },
      required: ['request_id'],
      additionalProperties: false
    }
  },
  {
    name: 'cancel_delegation',
    description:
      'Cancel a pending-approval or in-flight delegation owned by this caller. Honestly reports remote_cancelled vs local_wait_aborted.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'The request_id to cancel.' },
        reason: { type: 'string', description: 'Optional short cancellation reason.' }
      },
      required: ['request_id'],
      additionalProperties: false
    }
  },
  {
    name: 'follow_up_delegation',
    description:
      'Send a bounded follow-up question on a completed delegation owned by this caller (subject to max_follow_ups, live scope, and approval policy).',
    inputSchema: {
      type: 'object',
      properties: {
        parent_request_id: { type: 'string', description: 'Completed parent request_id.' },
        question: { type: 'string', description: 'Focused follow-up question.' },
        idempotency_key: { type: 'string', description: 'Optional idempotency key for safe retries.' },
        wait_ms: { type: 'integer', minimum: 0, maximum: MAX_WAIT_MS }
      },
      required: ['parent_request_id', 'question'],
      additionalProperties: false
    }
  },
  {
    name: 'get_bridge_status',
    description:
      'Read-only bridge health, protocol version, in-flight count, and caller scope count. Contains no secrets, credentials, or private messages.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  }
]

const TOOL_SCOPE_MAP: Readonly<Record<string, ExternalMcpScope>> = {
  discover_bots: 'bots:discover',
  delegate_to_bot: 'bots:delegate',
  get_delegation_status: 'delegations:read',
  get_delegation_result: 'delegations:read',
  cancel_delegation: 'delegations:cancel',
  follow_up_delegation: 'delegations:follow_up',
  get_bridge_status: 'bridge:status'
}

export interface ExternalMcpServerDeps {
  tokenStore: ExternalScopedTokenStore
  router: ExternalBotAdapterRouter
  /** Canonical public HTTPS resource URL (RFC 9728 / RFC 8707), e.g. `https://hub.example.test/mcp`. */
  publicResourceUrl: string
  /** OAuth 2.1 authorization server issuer URL(s) advertised in `/.well-known/oauth-protected-resource`. */
  authorizationServers: readonly string[]
  policies?: Partial<ExternalActionPolicies>
  approvals?: ExternalApprovalCoordinator
  auditLog?: ExternalAuditLog
  rateLimiter?: ExternalSlidingWindowRateLimiter
  idempotency?: ExternalIdempotencyStore
  verifyAccess?: (headers: IncomingHttpHeaders) => Promise<{ ok: true; identity?: string } | { ok: false; reason: string }>
  onDmDelivered?: (record: ExternalDmDeliveryRecord, resultPreview: string) => void
  requireHttpsForRemote?: boolean
  defaultWaitMs?: number
  executionTimeoutMs?: number
  recordTtlMs?: number
  maxFollowUps?: number
  maxLoopDepth?: number
  host?: string
  port?: number
}

export interface RunningExternalMcpServer {
  readonly localUrl: string
  readonly mcpUrl: string
  readonly healthUrl: string
  readonly protectedResourceMetadataUrl: string
  readonly port: number
  readonly approvals: ExternalApprovalCoordinator
  readonly auditLog: ExternalAuditLog
  readonly dmDeliveries: readonly ExternalDmDeliveryRecord[]
  abortCredential(credentialId: string): void
  abortDevice(tenantId: string, deviceId: string): void
  close(): Promise<void>
}

function normalizeClientAddress(raw: string | undefined): string {
  if (!raw) return 'unknown'
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw
}

function jsonToolResult(payload: unknown, isError = false): CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(payload) }]
  }
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(payload.byteLength),
    'Cache-Control': 'no-store',
    ...headers
  })
  res.end(payload)
}

function toPublicBotView(bot: ExternalBotDescriptor): ExternalBotPublicView {
  return {
    bot_id: bot.botId,
    name: bot.name,
    description: bot.description,
    platform_id: bot.target.platformId,
    account_label: bot.accountLabel,
    online: bot.online,
    capabilities: [...bot.capabilities],
    supports_follow_up: bot.supportsFollowUp,
    supports_partial_result: bot.supportsPartialResult,
    supports_remote_cancel: bot.supportsRemoteCancel,
    supports_dm_return: bot.supportsDmReturn,
    approval_required: bot.approvalRequired,
    connector_mode: bot.connectorMode,
    limitations: [...bot.limitations]
  }
}

function normalizeSnippetsArg(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw
  return raw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    const rec = item as Record<string, unknown>
    return {
      id: rec['id'],
      sourceLabel: rec['source_label'] ?? rec['sourceLabel'],
      text: rec['text'],
      explicitlyAuthorized: rec['explicitly_authorized'] ?? rec['explicitlyAuthorized']
    }
  })
}

function normalizeChainArg(raw: unknown): Partial<ExternalCorrelationChain> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  return {
    ...(typeof rec['root_correlation_id'] === 'string' ? { rootCorrelationId: rec['root_correlation_id'] } : {}),
    ...(Array.isArray(rec['visited_bot_ids']) ? { visitedBotIds: rec['visited_bot_ids'] as string[] } : {}),
    ...(typeof rec['depth'] === 'number' ? { depth: rec['depth'] } : {}),
    ...(typeof rec['max_depth'] === 'number' ? { maxDepth: rec['max_depth'] } : {})
  }
}

export async function startExternalMcpDelegationServer(
  deps: ExternalMcpServerDeps
): Promise<RunningExternalMcpServer> {
  const host = deps.host?.trim() || LOOPBACK_HOST
  const port = deps.port ?? 0
  const startedAtMs = Date.now()
  const defaultWaitMs = Math.min(MAX_WAIT_MS, Math.max(0, deps.defaultWaitMs ?? DEFAULT_WAIT_MS))
  const executionTimeoutMs = Math.max(100, deps.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS)
  const recordTtlMs = Math.max(1_000, deps.recordTtlMs ?? DEFAULT_RECORD_TTL_MS)
  const maxFollowUps = Math.max(0, deps.maxFollowUps ?? DEFAULT_MAX_FOLLOW_UPS)
  const maxLoopDepth = Math.max(1, deps.maxLoopDepth ?? 3)

  const approvals = deps.approvals ?? new ExternalApprovalCoordinator()
  const auditLog = deps.auditLog ?? new ExternalAuditLog()
  const rateLimiter = deps.rateLimiter ?? new ExternalSlidingWindowRateLimiter()
  const idempotency = deps.idempotency ?? new ExternalIdempotencyStore()

  const records = new Map<string, ExternalDelegationRecord>()
  /** Tree-wide follow-up counter keyed by `rootRequestId` to block chained follow-up cap bypass. */
  const rootFollowUpCounts = new Map<string, number>()
  const dmDeliveries: ExternalDmDeliveryRecord[] = []
  const inFlight = new Map<
    string,
    {
      controller: AbortController
      tenantId: string
      credentialId: string
      deviceId: string
      cancelledByCaller: boolean
    }
  >()
  const revokedCredentials = new Set<string>()
  const revokedDevices = new Set<string>()
  const revocationWaiters = new Map<string, Set<() => void>>()
  let closed = false

  const tenantDeviceKey = (tenantId: string, deviceId: string): string => `${tenantId.trim()}\0${deviceId.trim()}`
  const followUpCountForRoot = (rootRequestId: string): number => rootFollowUpCounts.get(rootRequestId) ?? 0

  const emitAudit = (entry: ExternalMcpAuditInput): void => {
    try {
      auditLog.record(entry)
    } catch {
      /* audit failure must not crash request handling */
    }
  }

  const isPrincipalRevoked = (p: ExternalMcpPrincipal): boolean => {
    return (
      revokedCredentials.has(p.credentialId) ||
      revokedDevices.has(tenantDeviceKey(p.tenantId, p.deviceId)) ||
      !deps.tokenStore.isPrincipalActive(p.tokenId, p.credentialId)
    )
  }

  const liveScopeFor = (p: ExternalMcpPrincipal): ExternalBotTarget[] => {
    return deps.tokenStore.getLiveEffectiveScope(p.tokenId, p.credentialId)
  }

  const notifyRevocationKey = (key: string): void => {
    const waiters = revocationWaiters.get(key)
    if (!waiters) return
    for (const wake of waiters) wake()
    revocationWaiters.delete(key)
  }

  const abortCredential = (credentialId: string): void => {
    revokedCredentials.add(credentialId)
    approvals.cancelForCredential(credentialId)
    for (const [reqId, flight] of inFlight) {
      if (flight.credentialId !== credentialId) continue
      flight.controller.abort()
      const rec = records.get(reqId)
      if (rec && (rec.status === 'running' || rec.status === 'queued' || rec.status === 'pending_approval')) {
        rec.status = 'failed'
        rec.phase = 'revoked'
        rec.error = 'Access token was revoked.'
        rec.updatedAtMs = Date.now()
      }
    }
    notifyRevocationKey(`cred:${credentialId}`)
  }

  const abortDevice = (tenantId: string, deviceId: string): void => {
    const normalizedTenant = tenantId.trim()
    const normalizedDevice = deviceId.trim()
    const compositeKey = tenantDeviceKey(normalizedTenant, normalizedDevice)
    revokedDevices.add(compositeKey)
    approvals.cancelForDevice(normalizedTenant, normalizedDevice)
    for (const [reqId, flight] of inFlight) {
      if (flight.tenantId !== normalizedTenant || flight.deviceId !== normalizedDevice) continue
      flight.controller.abort()
      const rec = records.get(reqId)
      if (rec && (rec.status === 'running' || rec.status === 'queued' || rec.status === 'pending_approval')) {
        rec.status = 'failed'
        rec.phase = 'revoked'
        rec.error = 'Device session was revoked.'
        rec.updatedAtMs = Date.now()
      }
    }
    notifyRevocationKey(`dev:${compositeKey}`)
  }

  const getOwnedRecord = (
    requestId: string,
    principal: ExternalMcpPrincipal,
    scope: readonly ExternalBotTarget[]
  ): ExternalDelegationRecord | undefined => {
    const rec = records.get(requestId)
    if (!rec) return undefined
    if (rec.expiresAtMs <= Date.now()) {
      records.delete(requestId)
      return undefined
    }
    if (
      rec.owner.tenantId !== principal.tenantId ||
      rec.owner.accountId !== principal.accountId ||
      rec.owner.deviceId !== principal.deviceId ||
      rec.owner.credentialId !== principal.credentialId
    ) {
      return undefined
    }
    if (!resolveAllowedExternalBot(rec.botId, scope)) {
      return undefined
    }
    return rec
  }

  const executeDelegation = async (params: {
    principal: ExternalMcpPrincipal
    clientAddress: string
    accessIdentity?: string
    tool: 'delegate_to_bot' | 'follow_up_delegation'
    scope: ExternalMcpScope
    target: ExternalBotTarget
    botDescriptor: ExternalBotDescriptor
    task: string
    snippets: readonly { id: string; sourceLabel: string; text: string }[]
    chain: ExternalCorrelationChain
    deliveryMode: ExternalDeliveryMode
    replyChannel: string
    waitMs: number
    parentRecord?: ExternalDelegationRecord
    idempotencyScopeKey?: string
    idempotencyPayloadHash?: string
    onRevokedMidFlight: () => void
  }): Promise<CallToolResult> => {
    const {
      principal,
      clientAddress,
      accessIdentity,
      tool,
      scope,
      target,
      botDescriptor,
      task,
      snippets,
      chain,
      deliveryMode,
      replyChannel,
      waitMs,
      parentRecord,
      idempotencyScopeKey,
      idempotencyPayloadHash,
      onRevokedMidFlight
    } = params

    const botId = canonicalExternalBotId(target)
    const requestId = `req_${randomUUID()}`
    const now = Date.now()
    const attribution = {
      bot_id: botId,
      bot_name: botDescriptor.name,
      platform_id: target.platformId,
      account_label: botDescriptor.accountLabel,
      connector_mode: botDescriptor.connectorMode,
      verified_source: true as const
    }
    const delivery: ExternalDmDeliveryRecord = {
      delivery_id: `dm_${randomUUID().slice(0, 12)}`,
      mode: deliveryMode,
      channel: deliveryMode === 'dm_return' ? replyChannel || `dm:${principal.accountId}` : 'inline',
      status: deliveryMode === 'dm_return' ? 'queued' : 'not_requested',
      target_bot_id: botId,
      attribution_label: `${botDescriptor.name} (${target.platformId})`
    }

    const rootRequestId = parentRecord ? parentRecord.rootRequestId : requestId
    const record: ExternalDelegationRecord = {
      requestId,
      rootRequestId,
      ...(parentRecord ? { parentRequestId: parentRecord.requestId } : {}),
      followUpCount: followUpCountForRoot(rootRequestId),
      maxFollowUps,
      owner: {
        tenantId: principal.tenantId,
        accountId: principal.accountId,
        deviceId: principal.deviceId,
        credentialId: principal.credentialId,
        tokenId: principal.tokenId
      },
      botId,
      target,
      status: 'queued',
      phase: 'queued',
      createdAtMs: now,
      updatedAtMs: now,
      expiresAtMs: now + recordTtlMs,
      approvalGranted: false,
      ...(parentRecord?.providerSessionId ? { providerSessionId: parentRecord.providerSessionId } : {}),
      attribution,
      delivery,
      correlationChain: chain,
      truncated: false
    }
    records.set(requestId, record)
    if (idempotencyScopeKey && idempotencyPayloadHash) {
      idempotency.save(idempotencyScopeKey, idempotencyPayloadHash, requestId)
    }

    const auditBase = {
      tenantId: principal.tenantId,
      accountId: principal.accountId,
      deviceId: principal.deviceId,
      tokenId: principal.tokenId,
      tokenLabel: principal.tokenLabel,
      ...(accessIdentity ? { accessIdentity } : {}),
      clientAddress,
      tool,
      scope,
      targetBotId: botId,
      requestId,
      correlationId: chain.rootCorrelationId
    }

    const policy = resolveActionPolicy(deps.policies, scope)
    const needsApproval = policy === 'ask' || botDescriptor.approvalRequired
    let auditDecision: 'allow' | 'approved' = 'allow'

    if (needsApproval) {
      record.status = 'pending_approval'
      record.phase = 'waiting_approval'
      record.updatedAtMs = Date.now()
      const { approvalId, promise } = approvals.requestApproval({
        requestId,
        tenantId: principal.tenantId,
        accountId: principal.accountId,
        deviceId: principal.deviceId,
        tokenId: principal.tokenId,
        credentialId: principal.credentialId,
        tokenLabel: principal.tokenLabel,
        clientAddress,
        tool,
        scope,
        targetBotId: botId,
        botName: botDescriptor.name,
        summary: `${tool} -> ${botDescriptor.name} (${task.length} chars, ${snippets.length} snippet(s))`
      })
      record.approvalId = approvalId
      const resolution = await promise

      if (closed) {
        record.status = 'failed'
        record.error = 'Bridge server stopped before approval completed.'
        record.updatedAtMs = Date.now()
        return jsonToolResult({ request_id: requestId, error: 'server_closed', message: record.error }, true)
      }
      if (resolution === 'timeout') {
        record.status = 'timed_out'
        record.phase = 'approval_timeout'
        record.error = 'Approval timed out and was automatically denied.'
        record.updatedAtMs = Date.now()
        if (idempotencyScopeKey) idempotency.remove(idempotencyScopeKey)
        emitAudit({ ...auditBase, summary: 'Approval timed out', decision: 'timeout', outcome: 'error', errorCode: 'approval_timeout' })
        return jsonToolResult(
          { request_id: requestId, status: record.status, error: 'approval_timeout', message: record.error },
          true
        )
      }
      if (resolution === 'revoked' || isPrincipalRevoked(principal)) {
        onRevokedMidFlight()
        record.status = 'failed'
        record.phase = 'revoked'
        record.error = 'Caller token or device was revoked during approval.'
        record.updatedAtMs = Date.now()
        if (idempotencyScopeKey) idempotency.remove(idempotencyScopeKey)
        emitAudit({ ...auditBase, summary: 'Revoked during approval', decision: 'revoked', outcome: 'error', errorCode: 'token_revoked' })
        return jsonToolResult({ request_id: requestId, error: 'token_revoked', message: record.error }, true)
      }
      if (resolution !== 'approved') {
        const currentStatus = (records.get(requestId)?.status ?? record.status) as ExternalDelegationStatus
        record.status = currentStatus === 'cancelled' ? 'cancelled' : 'denied'
        record.phase = record.status
        record.error = 'Delegation request was declined.'
        record.updatedAtMs = Date.now()
        if (idempotencyScopeKey) idempotency.remove(idempotencyScopeKey)
        emitAudit({ ...auditBase, summary: 'Declined by user', decision: 'denied', outcome: 'error', errorCode: 'approval_declined' })
        return jsonToolResult(
          { request_id: requestId, status: record.status, error: 'approval_declined', message: record.error },
          true
        )
      }

      // Post-approval fail-closed live scope & policy re-check (Hub rev6).
      if (resolveActionPolicy(deps.policies, scope) === 'deny') {
        record.status = 'denied'
        record.error = 'Action policy was changed to Deny during approval.'
        record.updatedAtMs = Date.now()
        if (idempotencyScopeKey) idempotency.remove(idempotencyScopeKey)
        emitAudit({ ...auditBase, summary: 'Policy changed to deny', decision: 'denied', outcome: 'error', errorCode: 'policy_denied' })
        return jsonToolResult({ request_id: requestId, error: 'policy_denied', message: record.error }, true)
      }
      if (!resolveAllowedExternalBot(botId, liveScopeFor(principal))) {
        record.status = 'denied'
        record.error = 'Target bot was removed from caller allowlist during approval.'
        record.updatedAtMs = Date.now()
        if (idempotencyScopeKey) idempotency.remove(idempotencyScopeKey)
        emitAudit({ ...auditBase, summary: 'Scope narrowed during approval', decision: 'out_of_scope', outcome: 'error', errorCode: 'out_of_scope' })
        return jsonToolResult({ request_id: requestId, error: 'bot_not_allowed', message: record.error }, true)
      }

      record.approvalGranted = true
      auditDecision = 'approved'
    } else {
      record.approvalGranted = true
    }

    if (parentRecord) {
      const currentTreeCount = followUpCountForRoot(parentRecord.rootRequestId)
      if (currentTreeCount >= parentRecord.maxFollowUps) {
        record.status = 'denied'
        record.phase = 'denied'
        record.error = `Reached the maximum of ${parentRecord.maxFollowUps} follow-up(s) for delegation tree ${parentRecord.rootRequestId}.`
        record.updatedAtMs = Date.now()
        if (idempotencyScopeKey) idempotency.remove(idempotencyScopeKey)
        emitAudit({
          ...auditBase,
          summary: 'Follow-up limit reached during concurrent or chained approval',
          decision: 'rate_limited',
          outcome: 'error',
          errorCode: 'follow_up_limit_reached'
        })
        return jsonToolResult(
          {
            request_id: requestId,
            error: 'follow_up_limit_reached',
            max_follow_ups: parentRecord.maxFollowUps,
            message: record.error
          },
          true
        )
      }
      const nextCount = currentTreeCount + 1
      rootFollowUpCounts.set(parentRecord.rootRequestId, nextCount)
      parentRecord.followUpCount = nextCount
      parentRecord.updatedAtMs = Date.now()
      record.followUpCount = nextCount
      const rootRec = records.get(parentRecord.rootRequestId)
      if (rootRec) {
        rootRec.followUpCount = nextCount
        rootRec.updatedAtMs = Date.now()
      }
    }

    record.status = 'running'
    record.phase = 'connecting'
    record.updatedAtMs = Date.now()

    const controller = new AbortController()
    const flight = {
      controller,
      tenantId: principal.tenantId,
      credentialId: principal.credentialId,
      deviceId: principal.deviceId,
      cancelledByCaller: false
    }
    inFlight.set(requestId, flight)

    let wakeRevoked!: () => void
    const revokedPromise = new Promise<void>((resolve) => {
      wakeRevoked = resolve
    })
    const credKey = `cred:${principal.credentialId}`
    const devKey = `dev:${tenantDeviceKey(principal.tenantId, principal.deviceId)}`
    for (const k of [credKey, devKey]) {
      let set = revocationWaiters.get(k)
      if (!set) {
        set = new Set()
        revocationWaiters.set(k, set)
      }
      set.add(wakeRevoked)
    }

    const execTimeout = setTimeout(() => {
      controller.abort()
    }, executionTimeoutMs)
    execTimeout.unref?.()

    const execution = deps.router
      .dispatch({
        requestId,
        target,
        task,
        authorizedSnippets: snippets,
        ...(record.providerSessionId ? { providerSessionId: record.providerSessionId } : {}),
        isFollowUp: Boolean(parentRecord),
        signal: controller.signal,
        onPartialResult: (partialText, phase) => {
          if (record.status !== 'running') return
          record.partialResult = partialText.slice(0, MAX_RESULT_CHARS)
          if (phase) record.phase = phase
          record.updatedAtMs = Date.now()
        },
        onProviderApprovalRequired: (reason) => {
          record.phase = 'provider_approval_required'
          record.error = redactExternalSummary(reason, 200)
          record.updatedAtMs = Date.now()
        }
      })
      .then((output) => {
        if (isPrincipalRevoked(principal)) {
          record.status = 'failed'
          record.phase = 'revoked'
          record.error = 'Access token or device was revoked before completion.'
          record.updatedAtMs = Date.now()
          return
        }
        if (flight.cancelledByCaller) {
          record.status = 'cancelled'
          record.phase = 'cancelled'
          record.updatedAtMs = Date.now()
          return
        }
        if (controller.signal.aborted || closed) {
          record.status = 'timed_out'
          record.phase = 'timed_out'
          record.error = 'Execution timed out before target bot completed.'
          record.updatedAtMs = Date.now()
          return
        }
        const truncated = Boolean(output.truncated) || output.text.length > MAX_RESULT_CHARS
        const finalText = output.text.length > MAX_RESULT_CHARS ? `${output.text.slice(0, MAX_RESULT_CHARS)}\n… (truncated)` : output.text
        record.status = 'completed'
        record.phase = 'completed'
        record.result = finalText
        record.truncated = truncated
        record.continuationMode = output.continuationMode
        if (output.providerSessionId) record.providerSessionId = output.providerSessionId
        record.lastSummaryForFollowUp = redactExternalSummary(finalText, 300)
        if (record.delivery.mode === 'dm_return') {
          record.delivery.status = 'delivered'
          record.delivery.delivered_at_ms = Date.now()
          dmDeliveries.push({ ...record.delivery })
          deps.onDmDelivered?.({ ...record.delivery }, redactExternalSummary(finalText, 120))
        }
        record.updatedAtMs = Date.now()
      })
      .catch((error: unknown) => {
        if (flight.cancelledByCaller) {
          record.status = 'cancelled'
          record.phase = 'cancelled'
        } else if (isPrincipalRevoked(principal)) {
          record.status = 'failed'
          record.phase = 'revoked'
          record.error = 'Access token or device was revoked.'
        } else if (controller.signal.aborted) {
          record.status = 'timed_out'
          record.phase = 'timed_out'
          record.error = 'Timed out waiting for target bot reply.'
        } else {
          record.status = 'failed'
          record.phase = 'failed'
          record.error = error instanceof Error ? error.message : String(error)
        }
        record.updatedAtMs = Date.now()
      })
      .finally(() => {
        clearTimeout(execTimeout)
        inFlight.delete(requestId)
        for (const k of [credKey, devKey]) {
          const set = revocationWaiters.get(k)
          set?.delete(wakeRevoked)
          if (set && set.size === 0) revocationWaiters.delete(k)
        }
      })

    let inlineTimer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      execution,
      revokedPromise,
      new Promise<void>((resolve) => {
        inlineTimer = setTimeout(resolve, waitMs)
        inlineTimer.unref?.()
      })
    ])
    clearTimeout(inlineTimer)
    for (const k of [credKey, devKey]) {
      const set = revocationWaiters.get(k)
      set?.delete(wakeRevoked)
      if (set && set.size === 0) revocationWaiters.delete(k)
    }

    if (isPrincipalRevoked(principal)) {
      onRevokedMidFlight()
      emitAudit({ ...auditBase, summary: 'Revoked mid-flight', decision: 'revoked', outcome: 'error', errorCode: 'token_revoked' })
      return jsonToolResult({ request_id: requestId, error: 'token_revoked', message: 'Caller credential was revoked while executing.' }, true)
    }

    const currentStatus = (records.get(requestId)?.status ?? record.status) as ExternalDelegationStatus
    emitAudit({
      ...auditBase,
      summary: `${tool} -> ${currentStatus} (${target.platformId})`,
      decision: auditDecision,
      outcome: currentStatus === 'completed' ? 'ok' : currentStatus === 'running' ? 'pending' : 'error',
      ...(currentStatus === 'failed' || currentStatus === 'timed_out' ? { errorCode: record.phase } : {})
    })

    return jsonToolResult(
      {
        request_id: record.requestId,
        root_request_id: record.rootRequestId,
        ...(record.parentRequestId ? { parent_request_id: record.parentRequestId } : {}),
        status: currentStatus,
        phase: record.phase,
        attribution: record.attribution,
        delivery: record.delivery,
        correlation_chain: {
          root_correlation_id: record.correlationChain.rootCorrelationId,
          depth: record.correlationChain.depth,
          max_depth: record.correlationChain.maxDepth
        },
        ...(record.partialResult !== undefined ? { partial_result: record.partialResult } : {}),
        ...(record.result !== undefined ? { result: record.result } : {}),
        ...(record.continuationMode ? { continuation_mode: record.continuationMode } : {}),
        ...(record.error ? { error: record.error } : {}),
        ...(record.truncated ? { truncated: true } : {}),
        untrusted_data_notice: EXTERNAL_MCP_UNTRUSTED_NOTICE
      },
      currentStatus === 'failed' || currentStatus === 'timed_out'
    )
  }

  const handleToolCall = async (
    principal: ExternalMcpPrincipal,
    clientAddress: string,
    name: string,
    args: Record<string, unknown>,
    onRevokedMidFlight: () => void,
    accessIdentity?: string
  ): Promise<CallToolResult> => {
    const requiredScope = TOOL_SCOPE_MAP[name]
    const auditBase = {
      tenantId: principal.tenantId,
      accountId: principal.accountId,
      deviceId: principal.deviceId,
      tokenId: principal.tokenId,
      tokenLabel: principal.tokenLabel,
      ...(accessIdentity ? { accessIdentity } : {}),
      clientAddress,
      tool: name,
      ...(requiredScope ? { scope: requiredScope } : {})
    }

    if (!requiredScope) {
      emitAudit({ ...auditBase, decision: 'denied', outcome: 'error', errorCode: 'unknown_tool' })
      return jsonToolResult({ error: 'unknown_tool', message: `Unknown tool: ${name}` }, true)
    }

    // Fail-closed OAuth scope check.
    if (!principal.scopes.includes(requiredScope)) {
      emitAudit({
        ...auditBase,
        summary: `Missing required scope ${requiredScope}`,
        decision: 'out_of_scope',
        outcome: 'error',
        errorCode: 'insufficient_scope'
      })
      return jsonToolResult(
        { error: 'insufficient_scope', required_scope: requiredScope, message: `Caller token lacks required scope "${requiredScope}".` },
        true
      )
    }

    const policy = resolveActionPolicy(deps.policies, requiredScope)
    if (policy === 'deny') {
      emitAudit({ ...auditBase, decision: 'denied', outcome: 'error', errorCode: 'policy_denied' })
      return jsonToolResult({ error: 'policy_denied', message: `Action "${requiredScope}" is denied by Hub policy.` }, true)
    }

    const scopeTargets = liveScopeFor(principal)

    if (name === 'get_bridge_status') {
      emitAudit({ ...auditBase, summary: 'Read bridge status', decision: 'allow', outcome: 'ok' })
      return jsonToolResult({
        ok: true,
        service: EXTERNAL_MCP_SERVICE_NAME,
        protocol_version: EXTERNAL_MCP_PROTOCOL_VERSION,
        uptime_ms: Math.max(0, Date.now() - startedAtMs),
        in_flight: inFlight.size,
        registered_platforms: deps.router.listRegisteredPlatforms(),
        caller_scope: {
          account_id: principal.accountId,
          device_id: principal.deviceId,
          authorized_bot_count: scopeTargets.length,
          granted_scopes: [...principal.scopes]
        },
        security_posture: {
          fail_closed: true,
          https_required_for_remote: deps.requireHttpsForRemote !== false,
          query_token_forbidden: true,
          default_public_exposure: false
        }
      })
    }

    if (name === 'discover_bots') {
      const capabilityFilter = typeof args['capability'] === 'string' ? args['capability'].trim().toLowerCase() : ''
      const platformFilter = typeof args['platform_id'] === 'string' ? args['platform_id'].trim().toLowerCase() : ''
      const onlineOnly = args['online_only'] === true

      const bots = await deps.router.listBots(scopeTargets)
      if (isPrincipalRevoked(principal)) {
        onRevokedMidFlight()
        emitAudit({ ...auditBase, decision: 'revoked', outcome: 'error', errorCode: 'token_revoked' })
        return jsonToolResult({ error: 'token_revoked', message: 'Caller credential was revoked.' }, true)
      }
      const filtered = bots
        .filter((bot) => (!capabilityFilter || (bot.capabilities as readonly string[]).includes(capabilityFilter)))
        .filter((bot) => (!platformFilter || bot.target.platformId === platformFilter))
        .filter((bot) => (!onlineOnly || bot.online))
        .map(toPublicBotView)

      emitAudit({ ...auditBase, summary: `Discovered ${filtered.length} authorized bot(s)`, decision: 'allow', outcome: 'ok' })
      return jsonToolResult({
        bots: filtered,
        total: filtered.length,
        caller_client: principal.clientName
      })
    }

    if (name === 'delegate_to_bot') {
      if (closed) return jsonToolResult({ error: 'server_closed', message: 'Bridge server is stopped.' }, true)

      const target = resolveAllowedExternalBot(args['bot_id'], scopeTargets)
      if (!target) {
        emitAudit({
          ...auditBase,
          targetBotId: typeof args['bot_id'] === 'string' ? args['bot_id'] : undefined,
          decision: 'out_of_scope',
          outcome: 'error',
          errorCode: 'bot_not_allowed'
        })
        return jsonToolResult(
          { error: 'bot_not_allowed', message: 'Requested bot_id is outside this caller\'s authorized bot allowlist.' },
          true
        )
      }
      const botId = canonicalExternalBotId(target)

      const ctx = validateAndTrimExternalContext(args['task'], normalizeSnippetsArg(args['context_snippets']))
      if (!ctx.ok) {
        emitAudit({
          ...auditBase,
          targetBotId: botId,
          summary: ctx.message,
          decision: ctx.code === 'secret_payload_rejected' ? 'secret_blocked' : 'denied',
          outcome: 'error',
          errorCode: ctx.code
        })
        return jsonToolResult({ error: ctx.code, message: ctx.message }, true)
      }

      const loopCheck = validateCorrelationChain(
        principal.callerBotId,
        botId,
        normalizeChainArg(args['correlation_chain']),
        maxLoopDepth
      )
      if (!loopCheck.ok) {
        emitAudit({
          ...auditBase,
          targetBotId: botId,
          summary: loopCheck.message,
          decision: 'loop_blocked',
          outcome: 'error',
          errorCode: loopCheck.code
        })
        return jsonToolResult({ error: loopCheck.code, message: loopCheck.message }, true)
      }

      const deliveryMode: ExternalDeliveryMode = args['delivery_mode'] === 'dm_return' ? 'dm_return' : 'inline'
      const replyChannel = typeof args['reply_channel'] === 'string' ? args['reply_channel'].trim().slice(0, 128) : ''
      const waitMs =
        typeof args['wait_ms'] === 'number' && Number.isFinite(args['wait_ms'])
          ? Math.max(0, Math.min(MAX_WAIT_MS, Math.floor(args['wait_ms'])))
          : defaultWaitMs

      const rawIdemKey = typeof args['idempotency_key'] === 'string' ? args['idempotency_key'].trim().slice(0, 128) : ''
      let idemScopeKey: string | undefined
      let idemPayloadHash: string | undefined
      if (rawIdemKey) {
        idemScopeKey = `${principal.tenantId}:${principal.accountId}:${principal.credentialId}:${botId}:${rawIdemKey}`
        idemPayloadHash = sha256Hex(
          JSON.stringify({
            botId,
            task: ctx.task,
            snippets: ctx.snippets,
            deliveryMode,
            replyChannel
          })
        )
        const idemCheck = idempotency.check(idemScopeKey, idemPayloadHash)
        if (idemCheck.status === 'conflict') {
          emitAudit({
            ...auditBase,
            targetBotId: botId,
            summary: 'Idempotency key reused with different payload',
            decision: 'denied',
            outcome: 'error',
            errorCode: 'idempotency_conflict'
          })
          return jsonToolResult(
            {
              error: 'idempotency_conflict',
              message: 'idempotency_key was already used with a different delegation payload.'
            },
            true
          )
        }
        if (idemCheck.status === 'hit') {
          const existing = getOwnedRecord(idemCheck.requestId, principal, scopeTargets)
          if (existing) {
            emitAudit({
              ...auditBase,
              targetBotId: botId,
              requestId: existing.requestId,
              summary: 'Idempotent replay returned existing request',
              decision: 'idempotent_replay',
              outcome: 'ok'
            })
            return jsonToolResult({
              request_id: existing.requestId,
              status: existing.status,
              phase: existing.phase,
              idempotent_replay: true,
              attribution: existing.attribution,
              delivery: existing.delivery,
              ...(existing.partialResult !== undefined ? { partial_result: existing.partialResult } : {}),
              ...(existing.result !== undefined ? { result: existing.result } : {}),
              untrusted_data_notice: EXTERNAL_MCP_UNTRUSTED_NOTICE
            })
          }
        }
      }

      const rateKey = `${principal.tenantId}:${principal.credentialId}:${principal.deviceId}`
      const rateCheck = rateLimiter.consume(rateKey, ctx.totalChars)
      if (!rateCheck.ok) {
        emitAudit({
          ...auditBase,
          targetBotId: botId,
          summary: `Blocked by ${rateCheck.code}`,
          decision: 'rate_limited',
          outcome: 'error',
          errorCode: rateCheck.code
        })
        return jsonToolResult(
          { error: rateCheck.code, retry_after_ms: rateCheck.retryAfterMs, message: 'Caller exceeded delegation rate or character budget limit.' },
          true
        )
      }

      const [descriptor] = await deps.router.listBots([target])
      if (!descriptor) {
        emitAudit({ ...auditBase, targetBotId: botId, decision: 'denied', outcome: 'error', errorCode: 'bot_unavailable' })
        return jsonToolResult({ error: 'bot_unavailable', message: 'Target bot descriptor could not be resolved.' }, true)
      }

      return executeDelegation({
        principal,
        clientAddress,
        ...(accessIdentity ? { accessIdentity } : {}),
        tool: 'delegate_to_bot',
        scope: 'bots:delegate',
        target,
        botDescriptor: descriptor,
        task: ctx.task,
        snippets: ctx.snippets,
        chain: loopCheck.nextChain,
        deliveryMode,
        replyChannel,
        waitMs,
        ...(idemScopeKey ? { idempotencyScopeKey: idemScopeKey } : {}),
        ...(idemPayloadHash ? { idempotencyPayloadHash: idemPayloadHash } : {}),
        onRevokedMidFlight
      })
    }

    if (name === 'get_delegation_status') {
      const requestId = typeof args['request_id'] === 'string' ? args['request_id'].trim() : ''
      if (!requestId || requestId.length > 128) {
        return jsonToolResult({ error: 'invalid_request_id', message: 'request_id must be a non-empty string.' }, true)
      }
      const record = getOwnedRecord(requestId, principal, scopeTargets)
      if (!record) {
        emitAudit({ ...auditBase, requestId, decision: 'out_of_scope', outcome: 'error', errorCode: 'not_found' })
        return jsonToolResult({ request_id: requestId, status: 'not_found', error: 'Delegation not found or outside caller scope.' }, true)
      }
      const followUpsUsed = followUpCountForRoot(record.rootRequestId)
      emitAudit({ ...auditBase, requestId, targetBotId: record.botId, decision: 'allow', outcome: 'ok' })
      return jsonToolResult({
        request_id: record.requestId,
        root_request_id: record.rootRequestId,
        status: record.status,
        phase: record.phase,
        attribution: record.attribution,
        delivery: record.delivery,
        has_partial_result: Boolean(record.partialResult),
        ...(record.partialResult ? { partial_result: record.partialResult } : {}),
        follow_ups_used: followUpsUsed,
        max_follow_ups: record.maxFollowUps,
        can_follow_up: record.status === 'completed' && record.approvalGranted && followUpsUsed < record.maxFollowUps,
        ...(record.cancellationMode ? { cancellation_mode: record.cancellationMode } : {}),
        ...(record.error ? { error: record.error } : {}),
        updated_at_ms: record.updatedAtMs
      })
    }

    if (name === 'get_delegation_result') {
      const requestId = typeof args['request_id'] === 'string' ? args['request_id'].trim() : ''
      const includePartial = args['include_partial'] !== false
      if (!requestId || requestId.length > 128) {
        return jsonToolResult({ error: 'invalid_request_id', message: 'request_id must be a non-empty string.' }, true)
      }
      const record = getOwnedRecord(requestId, principal, scopeTargets)
      if (!record) {
        emitAudit({ ...auditBase, requestId, decision: 'out_of_scope', outcome: 'error', errorCode: 'not_found' })
        return jsonToolResult({ request_id: requestId, status: 'not_found', error: 'Delegation not found or outside caller scope.' }, true)
      }
      emitAudit({ ...auditBase, requestId, targetBotId: record.botId, decision: 'allow', outcome: 'ok' })
      return jsonToolResult({
        request_id: record.requestId,
        status: record.status,
        phase: record.phase,
        attribution: record.attribution,
        delivery: record.delivery,
        ...(record.result !== undefined ? { result: record.result } : {}),
        ...(includePartial && record.result === undefined && record.partialResult !== undefined
          ? { partial_result: record.partialResult }
          : {}),
        ...(record.continuationMode ? { continuation_mode: record.continuationMode } : {}),
        ...(record.error ? { error: record.error } : {}),
        truncated: record.truncated,
        untrusted_data_notice: EXTERNAL_MCP_UNTRUSTED_NOTICE
      })
    }

    if (name === 'cancel_delegation') {
      const requestId = typeof args['request_id'] === 'string' ? args['request_id'].trim() : ''
      if (!requestId || requestId.length > 128) {
        return jsonToolResult({ error: 'invalid_request_id', message: 'request_id must be a non-empty string.' }, true)
      }
      const record = getOwnedRecord(requestId, principal, scopeTargets)
      if (!record) {
        emitAudit({ ...auditBase, requestId, decision: 'out_of_scope', outcome: 'error', errorCode: 'not_found' })
        return jsonToolResult({ error: 'not_found', message: 'Delegation not found or outside caller scope.' }, true)
      }

      if (record.status === 'pending_approval') {
        record.status = 'cancelled'
        record.phase = 'cancelled'
        record.cancellationMode = 'not_applicable'
        record.updatedAtMs = Date.now()
        approvals.cancelByRequestId(requestId)
        emitAudit({ ...auditBase, requestId, targetBotId: record.botId, summary: 'Cancelled pending approval', decision: 'allow', outcome: 'ok' })
        return jsonToolResult({
          ok: true,
          request_id: requestId,
          status: 'cancelled',
          cancellation_mode: 'not_applicable',
          message: 'Pending approval cancelled before dispatch.'
        })
      }

      if (record.status !== 'running' && record.status !== 'queued') {
        emitAudit({ ...auditBase, requestId, targetBotId: record.botId, summary: `Already terminal (${record.status})`, decision: 'allow', outcome: 'error', errorCode: 'already_terminal' })
        return jsonToolResult(
          { ok: false, request_id: requestId, status: record.status, error: 'already_terminal', message: `Delegation is already ${record.status}.` },
          true
        )
      }

      const flight = inFlight.get(requestId)
      if (flight) {
        flight.cancelledByCaller = true
        flight.controller.abort()
      }
      const remoteCancelled = await deps.router
        .cancelRemote(requestId, record.target, record.providerSessionId)
        .catch(() => false)
      const cancellationMode: ExternalCancellationMode = remoteCancelled ? 'remote_cancelled' : 'local_wait_aborted'
      record.status = 'cancelled'
      record.phase = 'cancelled'
      record.cancellationMode = cancellationMode
      record.updatedAtMs = Date.now()

      emitAudit({
        ...auditBase,
        requestId,
        targetBotId: record.botId,
        summary: `Cancelled (${cancellationMode})`,
        decision: 'allow',
        outcome: 'ok'
      })
      return jsonToolResult({
        ok: true,
        request_id: requestId,
        status: 'cancelled',
        cancellation_mode: cancellationMode,
        message: remoteCancelled
          ? 'Delegation cancelled remotely on the target provider.'
          : 'Target provider does not support remote cancellation; BotArk aborted local waiting only.'
      })
    }

    if (name === 'follow_up_delegation') {
      const parentRequestId = typeof args['parent_request_id'] === 'string' ? args['parent_request_id'].trim() : ''
      if (!parentRequestId || parentRequestId.length > 128) {
        return jsonToolResult({ error: 'invalid_request_id', message: 'parent_request_id must be a non-empty string.' }, true)
      }
      const parent = getOwnedRecord(parentRequestId, principal, scopeTargets)
      if (!parent) {
        emitAudit({ ...auditBase, requestId: parentRequestId, decision: 'out_of_scope', outcome: 'error', errorCode: 'not_found' })
        return jsonToolResult({ error: 'not_found', message: 'Parent delegation not found or outside caller scope.' }, true)
      }
      // Fail-closed: follow-ups are only allowed on completed, approved parent delegations.
      if (parent.status !== 'completed' || !parent.approvalGranted) {
        emitAudit({
          ...auditBase,
          requestId: parentRequestId,
          targetBotId: parent.botId,
          summary: `Blocked follow-up on parent status=${parent.status}`,
          decision: 'denied',
          outcome: 'error',
          errorCode: 'parent_not_completed'
        })
        return jsonToolResult(
          {
            error: 'parent_not_completed',
            parent_status: parent.status,
            message: `Cannot follow up on a delegation in "${parent.status}" state; only completed delegations allow follow-up.`
          },
          true
        )
      }
      const [descriptor] = await deps.router.listBots([parent.target])
      if (!descriptor) {
        return jsonToolResult({ error: 'bot_unavailable', message: 'Target bot is no longer available.' }, true)
      }
      if (!descriptor.supportsFollowUp) {
        emitAudit({
          ...auditBase,
          requestId: parentRequestId,
          targetBotId: parent.botId,
          summary: 'Target bot does not support follow-up',
          decision: 'denied',
          outcome: 'error',
          errorCode: 'follow_up_unsupported'
        })
        return jsonToolResult(
          { error: 'follow_up_unsupported', message: `Target bot "${descriptor.name}" does not support follow-up turns.` },
          true
        )
      }

      const ctx = validateAndTrimExternalContext(args['question'], undefined)
      if (!ctx.ok) {
        emitAudit({
          ...auditBase,
          requestId: parentRequestId,
          targetBotId: parent.botId,
          decision: ctx.code === 'secret_payload_rejected' ? 'secret_blocked' : 'denied',
          outcome: 'error',
          errorCode: ctx.code
        })
        return jsonToolResult({ error: ctx.code, message: ctx.message }, true)
      }

      const waitMs =
        typeof args['wait_ms'] === 'number' && Number.isFinite(args['wait_ms'])
          ? Math.max(0, Math.min(MAX_WAIT_MS, Math.floor(args['wait_ms'])))
          : defaultWaitMs

      // Check idempotency BEFORE follow-up cap and rate-limit quota so safe retries always replay cleanly.
      const rawIdemKey = typeof args['idempotency_key'] === 'string' ? args['idempotency_key'].trim().slice(0, 128) : ''
      let idemScopeKey: string | undefined
      let idemPayloadHash: string | undefined
      if (rawIdemKey) {
        idemScopeKey = `${principal.tenantId}:${principal.accountId}:${principal.credentialId}:${parent.botId}:fu:${rawIdemKey}`
        idemPayloadHash = sha256Hex(JSON.stringify({ parentRequestId, question: ctx.task }))
        const idemCheck = idempotency.check(idemScopeKey, idemPayloadHash)
        if (idemCheck.status === 'conflict') {
          emitAudit({
            ...auditBase,
            requestId: parentRequestId,
            targetBotId: parent.botId,
            summary: 'Follow-up idempotency key reused with different payload',
            decision: 'denied',
            outcome: 'error',
            errorCode: 'idempotency_conflict'
          })
          return jsonToolResult({ error: 'idempotency_conflict', message: 'idempotency_key reused with different follow-up payload.' }, true)
        }
        if (idemCheck.status === 'hit') {
          const existing = getOwnedRecord(idemCheck.requestId, principal, scopeTargets)
          if (existing) {
            emitAudit({
              ...auditBase,
              requestId: existing.requestId,
              targetBotId: parent.botId,
              summary: 'Follow-up idempotent replay returned existing request',
              decision: 'idempotent_replay',
              outcome: 'ok'
            })
            return jsonToolResult({
              request_id: existing.requestId,
              parent_request_id: parentRequestId,
              status: existing.status,
              idempotent_replay: true,
              attribution: existing.attribution,
              ...(existing.result !== undefined ? { result: existing.result } : {}),
              untrusted_data_notice: EXTERNAL_MCP_UNTRUSTED_NOTICE
            })
          }
        }
      }

      const treeFollowUpsUsed = followUpCountForRoot(parent.rootRequestId)
      if (treeFollowUpsUsed >= parent.maxFollowUps) {
        emitAudit({
          ...auditBase,
          requestId: parentRequestId,
          targetBotId: parent.botId,
          summary: 'Follow-up limit reached for delegation tree',
          decision: 'rate_limited',
          outcome: 'error',
          errorCode: 'follow_up_limit_reached'
        })
        return jsonToolResult(
          {
            error: 'follow_up_limit_reached',
            max_follow_ups: parent.maxFollowUps,
            message: `Reached the maximum of ${parent.maxFollowUps} follow-up(s) for delegation tree ${parent.rootRequestId}.`
          },
          true
        )
      }

      const rateKey = `${principal.tenantId}:${principal.credentialId}:${principal.deviceId}`
      const rateCheck = rateLimiter.consume(rateKey, ctx.totalChars)
      if (!rateCheck.ok) {
        emitAudit({
          ...auditBase,
          requestId: parentRequestId,
          targetBotId: parent.botId,
          decision: 'rate_limited',
          outcome: 'error',
          errorCode: rateCheck.code
        })
        return jsonToolResult(
          { error: rateCheck.code, retry_after_ms: rateCheck.retryAfterMs, message: 'Caller exceeded follow-up rate or budget limit.' },
          true
        )
      }

      const followUpSnippets = parent.lastSummaryForFollowUp
        ? [{ id: `parent_${parent.requestId}`, sourceLabel: 'previous_delegation_summary', text: parent.lastSummaryForFollowUp }]
        : []

      return executeDelegation({
        principal,
        clientAddress,
        ...(accessIdentity ? { accessIdentity } : {}),
        tool: 'follow_up_delegation',
        scope: 'delegations:follow_up',
        target: parent.target,
        botDescriptor: descriptor,
        task: ctx.task,
        snippets: followUpSnippets,
        chain: parent.correlationChain,
        deliveryMode: parent.delivery.mode,
        replyChannel: parent.delivery.channel,
        waitMs,
        parentRecord: parent,
        ...(idemScopeKey ? { idempotencyScopeKey: idemScopeKey } : {}),
        ...(idemPayloadHash ? { idempotencyPayloadHash: idemPayloadHash } : {}),
        onRevokedMidFlight
      })
    }

    return jsonToolResult({ error: 'unknown_tool', message: `Unknown tool: ${name}` }, true)
  }

  const protectedResourceMetadata: OAuthProtectedResourceMetadata = {
    resource: deps.publicResourceUrl,
    authorization_servers: [...deps.authorizationServers],
    scopes_supported: [...EXTERNAL_MCP_SCOPES],
    bearer_methods_supported: ['header']
  }

  const metadataUrlForChallenge = (): string => {
    try {
      const origin = new URL(deps.publicResourceUrl).origin
      return `${origin}/.well-known/oauth-protected-resource`
    } catch {
      return '/.well-known/oauth-protected-resource'
    }
  }

  const http: HttpServer = createServer((req, res) => {
    void (async () => {
      const pathname = (req.url ?? '/').split('?')[0]?.replace(/\/+$/, '') || '/'
      const clientAddress = normalizeClientAddress(req.socket.remoteAddress)

      if (pathname === '/healthz') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          writeJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' })
          return
        }
        const body = {
          ok: true,
          service: EXTERNAL_MCP_SERVICE_NAME,
          protocol_version: EXTERNAL_MCP_PROTOCOL_VERSION,
          uptime_ms: Math.max(0, Date.now() - startedAtMs),
          in_flight: inFlight.size
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
          res.end()
          return
        }
        writeJson(res, 200, body)
        return
      }

      // RFC 9728 OAuth 2.0 Protected Resource Metadata discovery endpoint.
      if (pathname === '/.well-known/oauth-protected-resource') {
        if (req.method !== 'GET') {
          writeJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET' })
          return
        }
        writeJson(res, 200, protectedResourceMetadata)
        return
      }

      const transportCheck = checkTransportSecurity(req, {
        requireHttpsForRemote: deps.requireHttpsForRemote
      })
      if (!transportCheck.ok) {
        emitAudit({
          tenantId: 'unknown',
          accountId: 'unknown',
          deviceId: 'unknown',
          tokenId: 'unknown',
          tokenLabel: 'Transport blocked',
          clientAddress,
          tool: 'http_request',
          summary: transportCheck.message,
          decision: 'denied',
          outcome: 'error',
          errorCode: transportCheck.code
        })
        writeJson(res, transportCheck.status, { error: transportCheck.code, message: transportCheck.message })
        return
      }

      let accessIdentity: string | undefined
      if (deps.verifyAccess) {
        const access = await deps.verifyAccess(req.headers)
        if (!access.ok) {
          emitAudit({
            tenantId: 'unknown',
            accountId: 'unknown',
            deviceId: 'unknown',
            tokenId: 'unknown',
            tokenLabel: 'Access rejected',
            clientAddress,
            tool: 'http_request',
            decision: 'denied',
            outcome: 'error',
            errorCode: access.reason
          })
          writeJson(res, 403, { error: 'access_forbidden' })
          return
        }
        accessIdentity = access.identity
      }

      const auth = deps.tokenStore.authenticate(req.headers.authorization)
      if (auth.status !== 'ok') {
        const errorCode =
          auth.status === 'revoked'
            ? auth.reason
            : auth.status === 'expired'
              ? 'token_expired'
              : auth.status === 'invalid_audience'
                ? 'invalid_audience'
                : 'unauthorized'
        emitAudit({
          tenantId: 'unknown',
          accountId: 'unknown',
          deviceId: 'unknown',
          tokenId: auth.status === 'unauthorized' ? 'unknown' : auth.tokenId,
          tokenLabel: auth.status === 'unauthorized' ? 'Unknown token' : auth.tokenLabel,
          ...(accessIdentity ? { accessIdentity } : {}),
          clientAddress,
          tool: 'http_request',
          decision: auth.status === 'revoked' ? 'revoked' : auth.status === 'expired' ? 'expired' : 'denied',
          outcome: 'error',
          errorCode
        })
        writeJson(
          res,
          401,
          { error: errorCode },
          {
            'WWW-Authenticate': `Bearer resource_metadata="${metadataUrlForChallenge()}", error="invalid_token", scope="${EXTERNAL_MCP_SCOPES.join(' ')}"`
          }
        )
        return
      }

      const principal = auth.principal
      if (pathname !== '/mcp') {
        writeJson(res, 404, { error: 'not_found' })
        return
      }
      const contentLength = Number(req.headers['content-length'] ?? 0)
      if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_BYTES) {
        writeJson(res, 413, { error: 'payload_too_large' })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })
        return
      }

      // Upgrade any HTTP 2xx to 401 if the caller's token or device is revoked mid-request.
      const revokedBody = Buffer.from(JSON.stringify({ error: 'token_revoked' }), 'utf8')
      let revokedMidFlight = false
      const rawWriteHead = res.writeHead as unknown as (this: ServerResponse, ...args: unknown[]) => ServerResponse
      const rawWrite = res.write as unknown as (this: ServerResponse, ...args: unknown[]) => boolean
      const rawEnd = res.end as unknown as (this: ServerResponse, ...args: unknown[]) => ServerResponse
      res.writeHead = function (this: ServerResponse, ...args: unknown[]): ServerResponse {
        const statusCode = typeof args[0] === 'number' ? args[0] : 200
        if (revokedMidFlight && statusCode < 400) {
          return rawWriteHead.call(this, 401, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': String(revokedBody.byteLength),
            'Cache-Control': 'no-store',
            'WWW-Authenticate': `Bearer resource_metadata="${metadataUrlForChallenge()}", error="invalid_token"`
          })
        }
        return rawWriteHead.apply(this, args)
      } as typeof res.writeHead
      res.write = function (this: ServerResponse, ...chunks: unknown[]): boolean {
        if (revokedMidFlight) return true
        return rawWrite.apply(this, chunks)
      } as typeof res.write
      res.end = function (this: ServerResponse, ...chunks: unknown[]): ServerResponse {
        if (revokedMidFlight) return rawEnd.call(this, revokedBody)
        return rawEnd.apply(this, chunks)
      } as typeof res.end

      const mcpServer = new Server(EXTERNAL_SERVER_INFO, {
        capabilities: { tools: {} },
        jsonSchemaValidator: sharedMcpJsonSchemaValidator()
      })
      mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: EXTERNAL_MCP_TOOLS
      }))
      mcpServer.setRequestHandler(CallToolRequestSchema, async (call) => {
        try {
          return await handleToolCall(
            principal,
            clientAddress,
            call.params.name,
            call.params.arguments ?? {},
            () => {
              revokedMidFlight = true
            },
            accessIdentity
          )
        } catch (error) {
          if (isPrincipalRevoked(principal)) revokedMidFlight = true
          emitAudit({
            tenantId: principal.tenantId,
            accountId: principal.accountId,
            deviceId: principal.deviceId,
            tokenId: principal.tokenId,
            tokenLabel: principal.tokenLabel,
            ...(accessIdentity ? { accessIdentity } : {}),
            clientAddress,
            tool: call.params.name,
            decision: revokedMidFlight ? 'revoked' : 'denied',
            outcome: 'error',
            errorCode: revokedMidFlight ? 'token_revoked' : 'internal_error'
          })
          return jsonToolResult(
            { error: 'dispatch_failed', message: error instanceof Error ? error.message : String(error) },
            true
          )
        }
      })

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true
      })
      res.on('close', () => {
        void mcpServer.close()
      })
      try {
        await mcpServer.connect(transport)
        await transport.handleRequest(req, res)
      } catch {
        if (!res.headersSent) writeJson(res, 500, { error: 'internal_error' })
        else res.end()
      }
    })()
  })

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject)
    http.listen(port, host, resolve)
  })
  const addr = http.address()
  if (!addr || typeof addr === 'string') {
    http.close()
    throw new Error('External MCP delegation listener unavailable')
  }
  const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const localUrl = `http://${urlHost}:${addr.port}`

  return {
    localUrl,
    mcpUrl: `${localUrl}/mcp`,
    healthUrl: `${localUrl}/healthz`,
    protectedResourceMetadataUrl: `${localUrl}/.well-known/oauth-protected-resource`,
    port: addr.port,
    approvals,
    auditLog,
    dmDeliveries,
    abortCredential,
    abortDevice,
    async close(): Promise<void> {
      closed = true
      approvals.cancelAll()
      for (const flight of inFlight.values()) flight.controller.abort()
      inFlight.clear()
      for (const waiters of revocationWaiters.values()) {
        for (const wake of waiters) wake()
      }
      revocationWaiters.clear()
      await new Promise<void>((resolve) => http.close(() => resolve()))
    }
  }
}
