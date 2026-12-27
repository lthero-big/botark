/**
 * Hub Cloud Connector Runtime, Controlled Cross-Bot Delegation & Zero-Conflict Gateway (RHEA-653).
 *
 * Implements:
 * 1. Real T1 (`gemini`, `qwen`, `doubao`) pure HTTPS SSE execution via extracted cores
 *    (`geminiHttpCore.ts`, `qwenHttpCore.ts`, `doubaoHttpCore.ts` — zero Electron deps)
 *    and T3 (`hermes`, `ds-bot` private `channel`/`mcp`) gateway forwarding with `AbortSignal`.
 * 2. Live streaming into `HubStore` conversation event log + `/api/hub/v1/ws` push,
 *    with every outbound `Status` / `RunEvent` validated via `isPublicFrame()` from
 *    `src/shared/hub/cloudConnectorContract.ts` to block secret leakage.
 * 3. Honest desktop execution node health & offline degradation (`503 EXECUTION_NODE_OFFLINE`
 *    + `nativeWebUrl` guidance) for T4 & unapproved T2 platforms — never fakes online,
 *    never uploads desktop cookies/keys.
 * 4. Unified Hub friend network (`shared_workspace` discoverable via `/api/hub/v1/workspace/contacts`
 *    and `/api/hub/v1/directory/bots`; `isolated_account` strictly invisible) + controlled
 *    cross-Bot delegation (`POST /api/hub/v1/delegations`) reusing `src/shared/hub/delegationGuard.ts`
 *    for minimal authorized context, downward-only budgets, anti-loop trace checks, scoped
 *    idempotency, T1/T3 execution, and traceable result write-back to the origin conversation.
 * 5. Both a composable HTTP route handler (`createCloudConnectorRouteHandler`) and a
 *    zero-conflict `CloudConnectorGatewayServer` wrapper (aligned with `UserAuthGatewayServer`
 *    in `userAuth.ts`, keeping `httpServer.ts` & `userAuth.ts` untouched).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse
} from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { connect as netConnect } from 'node:net'
import type { Duplex } from 'node:stream'
import type {
  AutonomousDelegationToolsEngine,
  CancelParallelBatchInput,
  CancelParallelTaskInput,
  DelegateParallelToolInput,
  RetryParallelTaskInput
} from './autonomousDelegationTools.ts'
import {
  buildControlledFriendDirectoryPrompt,
  executeAutonomousFriendDmTurn,
  parseStructuredFriendDmDirective,
  resolveAuthorizedDirectiveTargets,
  type AutonomousFriendDmTurnResult
} from './autonomousFriendDm.ts'
import {
  HubContextGovernanceEngine,
  type CompiledHubTurnPackage,
  type CorrectRoomMemoryInput
} from './hubContextGovernance.ts'
import {
  CODEX_APP_SERVER_DOCS_URL,
  CODEX_PLATFORM_INFERENCE_GUARD,
  CODEX_WINDOWS_WSL_REFRESH_ISSUE_URL,
  HONEST_SIMULATION_NOTICE,
  OFFICIAL_SESSION_ADAPTER_CONTRACTS
} from './officialSessionAdapterContract.ts'
import { ADAPTER_CAPABILITIES } from '../../adapters/capabilities.ts'
import {
  evaluateCommand,
  isPublicFrame,
  tiers,
  type Command,
  type Policy,
  type RunEvent,
  type Status
} from '../../shared/hub/cloudConnectorContract.ts'
import {
  evaluateDelegationGuard,
  redactSecretsInText,
  resolveDelegationBudget,
  scopedIdempotencyKey,
  type DelegationGuardState
} from '../../shared/hub/delegationGuard.ts'
import {
  formatBotRouteKey,
  type BotDirectoryEntry,
  type DelegationBudget,
  type DelegationContextExcerpt,
  type DelegationRequest,
  type DelegationResponse,
  type DelegationSensitivityLevel,
  type DelegationTraceHop,
  type HubPlatformId
} from '../../shared/hub/types.ts'
import { GEMINI_BASE_URL, GEMINI_MODEL, type GeminiModel, type GeminiUsage } from '../../shared/gemini.ts'
import { QWEN_MODEL, QWEN_MODELS, type QwenRegion } from '../../shared/qwen.ts'
import { DOUBAO_MODEL, DOUBAO_MODELS } from '../../shared/doubao.ts'
import {
  buildGeminiUserContent,
  geminiFetchModels,
  geminiStreamGenerate,
  type GeminiContent
} from '../gemini/geminiHttpCore.ts'
import { qwenStreamChat, qwenVerifyConnection, type QwenChatTurn } from '../qwen/qwenHttpCore.ts'
import { doubaoStreamChat, doubaoVerifyConnection, type DoubaoChatTurn } from '../doubao/doubaoHttpCore.ts'
import { SseParser } from '../sseParser.ts'
import {
  HubError,
  type BotCapabilityTag,
  type BotRouteTuple,
  type DeviceGrantView,
  type DeviceScope,
  type HubBotRouteReceipt,
  type HubDelegationRecord,
  type HubExecutionNodeStatus,
  type InternalBotAuthor,
  type OfflineQueueReplayItem,
  type RequestContext
} from './contract.ts'
import type { HubStore } from './eventStore.ts'
import {
  CORS_ALLOWED_HEADERS,
  CORS_ALLOWED_METHODS,
  resolveAllowedCorsOrigin
} from './httpServer.ts'
import {
  assertNoUrlQueryToken,
  assertSafeBindPolicy,
  RateLimiter,
  type HubTlsConfig
} from './security.ts'
import { writeHttpUpgradeRejection } from './wsTransport.ts'
import {
  assertSafeOutboundEndpointDns,
  CloudConnectorError,
  CloudConnectorVault,
  getCatalogEntry,
  listConnectorCatalog,
  type CloudConnectorNonSecretConfig,
  type CloudConnectorPublicView,
  type CloudConnectorSecretPayload,
  type DnsLookupFn,
  type EnrollConnectorInput,
  type UpdateConnectorConfigInput,
  type VaultActorContext
} from './cloudConnectorVault.ts'

const MAX_BODY_BYTES = 1024 * 1024
const DEFAULT_DESKTOP_NODE_TTL_MS = 90_000
const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000
const MAX_T3_RESPONSE_BYTES = 2 * 1024 * 1024

export type RuntimeFetchFn = (url: string, init: RequestInit) => Promise<Response>

export interface CloudConnectorTestResult {
  ok: boolean
  connector: CloudConnectorPublicView
  latencyMs: number
  errorCode?: string
  modelCount?: number
  models?: GeminiModel[]
}

export interface FetchGeminiModelsInput {
  providerId?: 'gemini' | 'qwen' | 'doubao'
  connectorId?: string
  secret?: { apiKey?: string }
  config?: { baseUrl?: string; region?: string; model?: string; loopbackEndpointOverride?: string }
  apiKey?: string
  baseUrl?: string
  region?: string
  model?: string
}

export type ProviderModelListMode = 'dynamic' | 'manual_or_preset' | 'manual_required'

export interface FetchGeminiModelsResult {
  providerId: 'gemini' | 'qwen' | 'doubao'
  connectorId?: string
  baseUrl: string
  modelListMode: ProviderModelListMode
  models: GeminiModel[]
  notice?: string
  fetchedAtMs: number
}

export interface DesktopNodeAvailabilityResult {
  online: boolean
  providerId: HubPlatformId
  tier: (typeof tiers)[HubPlatformId]
  locality: 'desktop_local_node'
  state: 'ready' | 'desktop_offline'
  node?: HubExecutionNodeStatus
  nativeWebUrl?: string
  guidance?: string
}

export interface ExecuteConnectorRunInput {
  connectorId?: string
  providerId: HubPlatformId
  accountId: string
  botId: string
  conversationId: string
  requestId?: string
  messageId?: string
  replyToMessageId?: string
  prompt: string
  isolatedRun?: boolean
  /** Optional caller collaboration info for cross-account shared workspace execution. */
  callerRoute?: BotRouteTuple
  signal?: AbortSignal
}

export interface ConnectorRunChunk {
  requestId: string
  chunkId: string
  sequence: number
  text: string
  ownerId: string
  tenantId: string
  conversationId: string
}

export interface ExecuteConnectorRunResult {
  requestId: string
  connectorId: string
  status: Status
  events: RunEvent[]
  messageId?: string
  finalText: string
  state: 'completed' | 'cancelled'
  model?: string
  thought?: string
  usage?: GeminiUsage
  contextMetrics?: {
    modeUsed: CompiledHubTurnPackage['report']['modeUsed']
    cursorSeqAfter: number
    estimatedTokens: number
    duplicateBytes: number
    preservedConstraintCount: number
    roomMemoryVersion: number
  }
  autonomousFriendCollaboration?: {
    batchId: string
    triggerMode: AutonomousFriendDmTurnResult['triggerMode']
    compactSummaryLine?: string
    friendDmExchanges: AutonomousFriendDmTurnResult['friendDmExchanges']
  }
}

export interface ControlledDelegationInput {
  sourceConversationId: string
  targetRoute: BotRouteTuple
  callerRoute?: BotRouteTuple
  instruction: string
  requestId?: string
  correlationId?: string
  excerpts?: readonly DelegationContextExcerpt[]
  authorizedExcerptIds?: readonly string[]
  authorizedArtifactIds?: readonly string[]
  budget?: Partial<DelegationBudget>
  trace?: readonly DelegationTraceHop[]
  allowPrimaryThreadPollution?: boolean
  /** Server-issued single-use approval ticket ID obtained via `POST /api/hub/v1/approvals/:id/decide`. */
  approvalId?: string
  idempotencyKey?: string
}

export interface ControlledDelegationResult {
  delegation: HubDelegationRecord
  routingReceipt: HubBotRouteReceipt
  delegationId: string
  requestId: string
  correlationId: string
  status: 'completed' | 'failed' | 'desktop_node_dispatched'
  deduplicated: boolean
  targetRoute: BotRouteTuple
  responseText?: string
  replyMessageId?: string
  transmittedBytes: number
  droppedExcerptCount: number
  redactedSecretCount: number
  auditId: string
}

interface ActiveConnectorRun {
  requestId: string
  tenantId: string
  ownerId: string
  accountId: string
  connectorId: string
  conversationId: string
  controller: AbortController
  cancelled: boolean
}

export interface CloudConnectorRuntimeOptions {
  store: HubStore
  vault: CloudConnectorVault
  autonomousDelegation?: AutonomousDelegationToolsEngine
  fetchImpl?: RuntimeFetchFn
  /** Optional DNS lookup override for testing DNS-rebinding protection. */
  dnsLookup?: DnsLookupFn
  /** Explicit isolated lab toggle for synthetic T1/T3 friend relay. Default `false` (fail-closed). */
  allowSyntheticRelay?: boolean
  desktopNodeTtlMs?: number
  now?: () => number
  onRunEvent?: (event: RunEvent) => void
}

function sanitizeUpstreamErrorCode(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error)
  if (/401/.test(msg)) return 'UPSTREAM_HTTP_401'
  if (/403/.test(msg)) return 'UPSTREAM_HTTP_403'
  if (/404/.test(msg)) return 'UPSTREAM_HTTP_404'
  if (/429/.test(msg)) return 'UPSTREAM_HTTP_429'
  if (/5\d\d/.test(msg)) return 'UPSTREAM_HTTP_5XX'
  if (/abort|cancel/i.test(msg)) return 'CANCELLED'
  if (/timeout|超时/i.test(msg)) return 'UPSTREAM_TIMEOUT'
  return 'UPSTREAM_UNAVAILABLE'
}

function mapGeminiUpstreamError(error: unknown): CloudConnectorError {
  if (error instanceof CloudConnectorError) return error
  const code = sanitizeUpstreamErrorCode(error)
  if (code === 'UPSTREAM_HTTP_401') {
    return new CloudConnectorError(
      'UPSTREAM_HTTP_401',
      'Gemini API Key 无效或已失效（HTTP 401）',
      401
    )
  }
  if (code === 'UPSTREAM_HTTP_403') {
    return new CloudConnectorError(
      'UPSTREAM_HTTP_403',
      'Gemini API 权限不足、未启用服务或地区受限（HTTP 403）',
      403
    )
  }
  if (code === 'UPSTREAM_HTTP_429') {
    return new CloudConnectorError(
      'UPSTREAM_HTTP_429',
      'Gemini API 触发限流或配额不足（HTTP 429），请稍后重试',
      429
    )
  }
  if (code === 'UPSTREAM_HTTP_404') {
    return new CloudConnectorError(
      'UPSTREAM_HTTP_404',
      'Gemini 接口路径或所选模型不存在（HTTP 404），请检查 Base URL 与模型 ID',
      502
    )
  }
  if (code === 'UPSTREAM_TIMEOUT') {
    return new CloudConnectorError(
      'UPSTREAM_TIMEOUT',
      'Gemini 上游响应超时，请检查网络连通性或 Base URL 后重试',
      504
    )
  }
  if (code === 'UPSTREAM_HTTP_5XX') {
    return new CloudConnectorError(
      'UPSTREAM_HTTP_5XX',
      'Gemini 上游服务暂时异常（HTTP 5xx），请稍后重试',
      502
    )
  }
  return new CloudConnectorError(
    'UPSTREAM_UNAVAILABLE',
    '无法连接 Gemini 上游服务，请检查 Base URL 与网络连通性',
    502
  )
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

function defaultCapabilitiesForProvider(providerId: HubPlatformId): BotCapabilityTag[] {
  const cap = ADAPTER_CAPABILITIES[providerId]
  const tags: BotCapabilityTag[] = ['writing']
  if (cap.isolatedDelegation !== 'none') tags.push('analysis')
  if (providerId === 'gemini' || providerId === 'qwen' || providerId === 'doubao') tags.push('search', 'reasoning')
  if (providerId === 'hermes' || providerId === 'ds-bot') tags.push('coding', 'execution')
  return tags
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

export class CloudConnectorRuntime {
  readonly store: HubStore
  readonly vault: CloudConnectorVault
  readonly contextGovernance: HubContextGovernanceEngine
  private autonomousDelegation?: AutonomousDelegationToolsEngine
  private readonly fetchImpl: RuntimeFetchFn
  private readonly dnsLookup?: DnsLookupFn
  private readonly allowSyntheticRelay: boolean
  private readonly desktopNodeTtlMs: number
  private readonly now: () => number
  private readonly onRunEvent?: (event: RunEvent) => void

  private readonly activeRuns = new Map<string, ActiveConnectorRun>()
  private readonly chunksByKey = new Map<string, ConnectorRunChunk>()
  private readonly botReplyMessageIds = new Set<string>()

  constructor(options: CloudConnectorRuntimeOptions) {
    this.store = options.store
    this.vault = options.vault
    this.autonomousDelegation = options.autonomousDelegation
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.dnsLookup = options.dnsLookup
    this.allowSyntheticRelay = options.allowSyntheticRelay === true
    this.desktopNodeTtlMs = Math.max(5_000, options.desktopNodeTtlMs ?? DEFAULT_DESKTOP_NODE_TTL_MS)
    this.now = options.now ?? (() => Date.now())
    this.onRunEvent = options.onRunEvent
    this.contextGovernance = new HubContextGovernanceEngine({
      store: this.store,
      now: this.now
    })
  }

  attachAutonomousDelegation(engine: AutonomousDelegationToolsEngine): void {
    this.autonomousDelegation = engine
  }

  private async verifyOutboundTargetUrl(url: string, label: string): Promise<void> {
    await assertSafeOutboundEndpointDns(url, {
      allowLoopback: this.vault.loopbackEndpointsAllowed,
      label,
      dnsLookup: this.dnsLookup
    })
  }

  private toActor(ctx: RequestContext): VaultActorContext {
    return {
      tenantId: ctx.tenantId?.trim() || 'default',
      ownerId: ctx.actorId,
      accountId: ctx.accountId?.trim() || ctx.actorId,
      deviceId: ctx.deviceId
    }
  }

  /**
   * Enrolls a T1/T3 cloud connector into Trust Zone 2B, registers its stable
   * 4-tuple `(hubId, providerId, accountId, botId)` into `HubStore`, and
   * idempotently ensures a DM conversation exists so Web/Mobile sidebars show
   * the newly created Bot immediately and persist across reloads.
   */
  enrollConnectorWithConversation(
    ctx: RequestContext,
    input: EnrollConnectorInput
  ): { connector: CloudConnectorPublicView; conversationId?: string } {
    const actor = this.toActor(ctx)
    const view = this.vault.enrollConnector(actor, input)
    const catalog = getCatalogEntry(view.providerId)
    this.store.registerBot(ctx, {
      providerId: view.providerId,
      botId: view.botId,
      displayName: view.alias,
      locality: view.locality === 'desktop_local_node' ? 'desktop_local_node' : 'cloud_bot',
      onlineStatus: 'online',
      acceptsDelegation: catalog ? catalog.isolatedDelegation !== 'none' : false,
      enabled: true,
      capabilities: defaultCapabilitiesForProvider(view.providerId)
    })

    let conversationId: string | undefined
    try {
      const botRoute: BotRouteTuple = {
        hubId: view.hubId,
        providerId: view.providerId,
        accountId: view.accountId,
        botId: view.botId
      }
      const dm = this.store.createConversation(ctx, {
        kind: 'dm',
        title: view.alias,
        participants: [
          {
            participantId: actor.ownerId,
            kind: 'human',
            role: 'owner',
            displayName: actor.ownerId
          },
          {
            participantId: `${view.hubId}::${view.providerId}::${view.accountId}::${view.botId}`,
            kind: 'bot',
            role: 'bot',
            displayName: view.alias,
            platformId: view.providerId,
            accountId: view.accountId,
            route: botRoute
          }
        ],
        idempotencyKey: `connector_dm_${view.connectorId}`
      })
      conversationId = dm.data.conversationId
    } catch {
      /* best-effort DM creation when caller lacks conversation write scope */
    }
    return { connector: view, ...(conversationId ? { conversationId } : {}) }
  }

  enrollConnector(ctx: RequestContext, input: EnrollConnectorInput): CloudConnectorPublicView {
    return this.enrollConnectorWithConversation(ctx, input).connector
  }

  listConnectors(ctx: RequestContext, includeRevoked = false): CloudConnectorPublicView[] {
    return this.vault.listConnectors(this.toActor(ctx), { includeRevoked })
  }

  getConnector(ctx: RequestContext, connectorId: string): CloudConnectorPublicView {
    return this.vault.getConnectorView(this.toActor(ctx), connectorId)
  }

  updateConnectorConfig(
    ctx: RequestContext,
    connectorId: string,
    input: UpdateConnectorConfigInput
  ): CloudConnectorPublicView {
    const actor = this.toActor(ctx)
    const view = this.vault.updateConnectorConfig(actor, connectorId, input)
    const catalog = getCatalogEntry(view.providerId)
    try {
      this.store.registerBot(ctx, {
        providerId: view.providerId,
        botId: view.botId,
        displayName: view.alias,
        locality: view.locality === 'desktop_local_node' ? 'desktop_local_node' : 'cloud_bot',
        onlineStatus: view.revoked ? 'offline' : 'online',
        acceptsDelegation: catalog ? catalog.isolatedDelegation !== 'none' : false,
        enabled: !view.revoked,
        capabilities: defaultCapabilitiesForProvider(view.providerId)
      })
    } catch {
      /* best-effort directory alias sync */
    }
    return view
  }

  async fetchGeminiModels(
    ctx: RequestContext,
    input: FetchGeminiModelsInput
  ): Promise<FetchGeminiModelsResult> {
    const actor = this.toActor(ctx)
    const rawConfig =
      input.config && typeof input.config === 'object' && !Array.isArray(input.config)
        ? (input.config as Record<string, unknown>)
        : undefined
    if (rawConfig && (rawConfig['apiKey'] !== undefined || rawConfig['token'] !== undefined)) {
      throw new CloudConnectorError(
        'INVALID_INPUT',
        'Sensitive credentials (apiKey/token) must be placed in `secret`, never inside `config`',
        400
      )
    }

    const connectorId = input.connectorId?.trim() || undefined
    const rawSecret =
      input.secret && typeof input.secret === 'object' && !Array.isArray(input.secret)
        ? input.secret
        : undefined
    const rawDraftKey = (rawSecret?.apiKey ?? input.apiKey ?? '').trim()
    const rawBaseUrl = (input.config?.baseUrl ?? input.baseUrl ?? '').trim()

    let opened: ReturnType<CloudConnectorVault['openSecretForExecution']> | null = null
    if (connectorId) {
      opened = this.vault.openSecretForExecution(actor.tenantId, connectorId, {
        expectedOwnerId: actor.ownerId,
        expectedAccountId: actor.accountId
      })
    }

    const providerId = (opened?.record.providerId ?? input.providerId ?? 'gemini') as
      | 'gemini'
      | 'qwen'
      | 'doubao'
      | string
    if (providerId !== 'gemini' && providerId !== 'qwen' && providerId !== 'doubao') {
      throw new CloudConnectorError(
        'INVALID_INPUT',
        `Model discovery is supported for T1 API Key providers (gemini, qwen, doubao); got ${providerId}`,
        400
      )
    }

    const apiKey = rawDraftKey
      ? this.vault.validateDraftSecret(rawDraftKey, `${providerId} apiKey`)
      : opened?.secret.apiKey

    if (!apiKey) {
      throw new CloudConnectorError(
        'INVALID_INPUT',
        `请提供 ${providerId} API Key 或指定已保存的连接器 ID`,
        400
      )
    }

    const signal = AbortSignal.timeout(DEFAULT_UPSTREAM_TIMEOUT_MS)

    if (providerId === 'gemini') {
      const storedBaseUrl = (opened?.config.baseUrl || GEMINI_BASE_URL).replace(/\/v1beta$/, '')
      const baseUrl = this.vault
        .validateEndpointUrl(rawBaseUrl || storedBaseUrl, 'Gemini baseUrl')
        .replace(/\/v1beta$/, '')

      if (opened && !rawDraftKey && baseUrl !== storedBaseUrl) {
        throw new CloudConnectorError(
          'INVALID_INPUT',
          '更改 Gemini Base URL 时请重新输入对应的 API Key',
          400
        )
      }

      await this.verifyOutboundTargetUrl(baseUrl, 'Gemini baseUrl')

      try {
        const models = await geminiFetchModels(
          { baseUrl, apiKey },
          { signal, fetchImpl: this.fetchImpl }
        )
        if (opened && !rawDraftKey) {
          this.vault.saveConnectorModelsCache(actor, opened.record.connectorId, models)
        }
        return {
          providerId: 'gemini',
          ...(opened ? { connectorId: opened.record.connectorId } : {}),
          baseUrl,
          modelListMode: 'dynamic',
          models,
          fetchedAtMs: this.now()
        }
      } catch (error) {
        throw mapGeminiUpstreamError(error)
      }
    }

    if (providerId === 'qwen') {
      const region = ((input.config?.region ?? input.region ?? opened?.config.region ?? 'cn').trim() ||
        'cn') as QwenRegion
      if (region !== 'cn' && region !== 'intl') {
        throw new CloudConnectorError('INVALID_INPUT', 'Qwen region must be cn or intl', 400)
      }
      const modelsBase =
        region === 'intl'
          ? 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'
          : 'https://dashscope.aliyuncs.com/compatible-mode/v1'
      const modelsUrl = `${modelsBase}/models`
      const chatUrl = `${modelsBase}/chat/completions`
      await this.verifyOutboundTargetUrl(modelsUrl, 'Qwen endpoint')

      try {
        const res = await this.fetchImpl(modelsUrl, {
          method: 'GET',
          redirect: 'error',
          signal,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json'
          }
        })
        if (res.ok) {
          const payload = (await res.json()) as { data?: Array<{ id?: string }> }
          const dynamicModels: GeminiModel[] = (payload.data ?? [])
            .map((item) => (typeof item?.id === 'string' ? item.id.trim() : ''))
            .filter((id) => Boolean(id) && /^[\w.-]+$/.test(id))
            .map((id) => ({ id, label: id, thinking: /qwq|thinking|qwen3/i.test(id) }))
          if (dynamicModels.length > 0) {
            if (opened && !rawDraftKey) {
              this.vault.saveConnectorModelsCache(actor, opened.record.connectorId, dynamicModels)
            }
            return {
              providerId: 'qwen',
              ...(opened ? { connectorId: opened.record.connectorId } : {}),
              baseUrl: modelsBase,
              modelListMode: 'dynamic',
              models: dynamicModels,
              fetchedAtMs: this.now()
            }
          }
        } else if (res.status === 401 || res.status === 403 || res.status === 429) {
          await res.body?.cancel().catch(() => undefined)
          throw new Error(`Qwen HTTP ${res.status}`)
        } else {
          await res.body?.cancel().catch(() => undefined)
        }

        // Fallback when DashScope region does not expose /models: verify key via chat probe & return presets
        const probeModel = (input.config?.model ?? input.model ?? opened?.config.model ?? QWEN_MODEL).trim()
        await this.verifyOutboundTargetUrl(chatUrl, 'Qwen chat endpoint')
        const verified = await qwenVerifyConnection(
          { region, apiKey, loopbackEndpointOverride: opened?.config.loopbackEndpointOverride },
          probeModel,
          { signal, fetchImpl: this.fetchImpl }
        )
        const presetModels: GeminiModel[] = verified.map((m) => ({
          id: m.id,
          label: m.label,
          thinking: false
        }))
        if (opened && !rawDraftKey) {
          this.vault.saveConnectorModelsCache(actor, opened.record.connectorId, presetModels)
        }
        return {
          providerId: 'qwen',
          ...(opened ? { connectorId: opened.record.connectorId } : {}),
          baseUrl: modelsBase,
          modelListMode: 'manual_or_preset',
          models: presetModels.length > 0 ? presetModels : QWEN_MODELS.map((m) => ({ ...m, thinking: false })),
          notice: '当前 DashScope 接口未返回动态模型目录，已校验 API Key 并加载官方预设列表，也支持手动输入其他模型 ID。',
          fetchedAtMs: this.now()
        }
      } catch (error) {
        throw mapGeminiUpstreamError(error)
      }
    }

    // Doubao (Volcengine Ark): does not provide dynamic unactivated model listing; verify key + return presets with manual hint
    const arkEndpoint =
      opened?.config.loopbackEndpointOverride ||
      'https://ark.cn-beijing.volces.com/api/v3/chat/completions'
    const probeModel = (input.config?.model ?? input.model ?? opened?.config.model ?? DOUBAO_MODEL).trim()
    await this.verifyOutboundTargetUrl(arkEndpoint, 'Doubao endpoint')
    try {
      await doubaoVerifyConnection(
        { apiKey, loopbackEndpointOverride: opened?.config.loopbackEndpointOverride },
        probeModel,
        { signal, fetchImpl: this.fetchImpl }
      )
      const presetModels: GeminiModel[] = DOUBAO_MODELS.map((m) => ({
        id: m.id,
        label: m.label,
        thinking: true
      }))
      if (opened && !rawDraftKey) {
        this.vault.saveConnectorModelsCache(actor, opened.record.connectorId, presetModels)
      }
      return {
        providerId: 'doubao',
        ...(opened ? { connectorId: opened.record.connectorId } : {}),
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        modelListMode: 'manual_required',
        models: presetModels,
        notice: '火山方舟豆包不支持动态拉取账号模型列表；API Key 连通测试已通过，请选择已在方舟控制台开通的预设模型或手动填写模型/接入点 ID。',
        fetchedAtMs: this.now()
      }
    } catch (error) {
      throw mapGeminiUpstreamError(error)
    }
  }

  revokeConnector(ctx: RequestContext, connectorId: string): CloudConnectorPublicView {
    const actor = this.toActor(ctx)
    const view = this.vault.revokeConnector(actor, connectorId)

    // Immediately abort any in-flight runs using this connector
    for (const run of this.activeRuns.values()) {
      if (run.tenantId === actor.tenantId && run.connectorId === connectorId) {
        run.cancelled = true
        run.controller.abort()
      }
    }

    // Reflect revocation immediately in Hub bot directory
    try {
      this.store.registerBot(ctx, {
        providerId: view.providerId,
        botId: view.botId,
        displayName: view.alias,
        locality: view.locality === 'desktop_local_node' ? 'desktop_local_node' : 'cloud_bot',
        onlineStatus: 'offline',
        acceptsDelegation: false,
        enabled: false,
        capabilities: defaultCapabilitiesForProvider(view.providerId)
      })
    } catch {
      /* directory sync is best-effort if caller lacks directory scope */
    }

    return view
  }

  async testConnector(ctx: RequestContext, connectorId: string): Promise<CloudConnectorTestResult> {
    const actor = this.toActor(ctx)
    const opened = this.vault.openSecretForExecution(actor.tenantId, connectorId, {
      expectedOwnerId: actor.ownerId,
      expectedAccountId: actor.accountId
    })
    const startedAt = this.now()
    const signal = AbortSignal.timeout(DEFAULT_UPSTREAM_TIMEOUT_MS)

    try {
      let modelCount: number | undefined
      let fetchedModels: GeminiModel[] | undefined
      if (opened.record.providerId === 'gemini') {
        const baseUrl = opened.config.baseUrl || GEMINI_BASE_URL
        await this.verifyOutboundTargetUrl(baseUrl, 'Gemini baseUrl')
        const models = await geminiFetchModels(
          {
            baseUrl,
            apiKey: opened.secret.apiKey!
          },
          { signal, fetchImpl: this.fetchImpl }
        )
        modelCount = models.length
        fetchedModels = models
        this.vault.saveConnectorModelsCache(actor, connectorId, models)
      } else if (opened.record.providerId === 'qwen') {
        const endpointUrl =
          opened.config.loopbackEndpointOverride ||
          (opened.config.region === 'intl'
            ? 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions'
            : 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions')
        await this.verifyOutboundTargetUrl(endpointUrl, 'Qwen endpoint')
        const models = await qwenVerifyConnection(
          {
            region: opened.config.region || 'cn',
            apiKey: opened.secret.apiKey!,
            loopbackEndpointOverride: opened.config.loopbackEndpointOverride
          },
          opened.config.model || QWEN_MODEL,
          { signal, fetchImpl: this.fetchImpl }
        )
        modelCount = models.length
      } else if (opened.record.providerId === 'doubao') {
        const endpointUrl =
          opened.config.loopbackEndpointOverride ||
          'https://ark.cn-beijing.volces.com/api/v3/chat/completions'
        await this.verifyOutboundTargetUrl(endpointUrl, 'Doubao endpoint')
        const models = await doubaoVerifyConnection(
          {
            apiKey: opened.secret.apiKey!,
            loopbackEndpointOverride: opened.config.loopbackEndpointOverride
          },
          opened.config.model || DOUBAO_MODEL,
          { signal, fetchImpl: this.fetchImpl }
        )
        modelCount = models.length
      } else if (opened.record.providerId === 'hermes') {
        await this.verifyOutboundTargetUrl(opened.config.gatewayUrl || '', 'Hermes gatewayUrl')
        await this.probeHermesGateway(opened.config, opened.secret, signal)
      } else if (opened.record.providerId === 'ds-bot') {
        await this.verifyOutboundTargetUrl(opened.config.gatewayUrl || '', 'DS-Bot gatewayUrl')
        await this.probeDsBotGateway(opened.config, opened.secret, signal)
      } else {
        throw new CloudConnectorError('LOCAL_NODE_ONLY', 'Platform cannot be tested from Hub cloud', 403)
      }

      const updated = this.vault.recordTestResult(actor, connectorId, { ok: true })
      return {
        ok: true,
        connector: updated,
        latencyMs: Math.max(0, this.now() - startedAt),
        ...(modelCount !== undefined ? { modelCount } : {}),
        ...(fetchedModels ? { models: fetchedModels } : {})
      }
    } catch (error) {
      if (error instanceof CloudConnectorError && error.code === 'UNSAFE_ENDPOINT') {
        throw error
      }
      const errorCode = sanitizeUpstreamErrorCode(error)
      const updated = this.vault.recordTestResult(actor, connectorId, { ok: false, errorCode })
      return {
        ok: false,
        connector: updated,
        latencyMs: Math.max(0, this.now() - startedAt),
        errorCode
      }
    }
  }

  /**
   * Checks whether an authorized desktop execution node is currently online and fresh
   * (heartbeat within `desktopNodeTtlMs`) for T4 / unapproved T2 platforms.
   */
  checkDesktopExecutionNode(
    ctx: RequestContext,
    providerId: HubPlatformId,
    targetBotKey?: string
  ): DesktopNodeAvailabilityResult {
    const catalog = getCatalogEntry(providerId)
    const tier = tiers[providerId]
    const nodes = this.store.listExecutionNodes(ctx)
    const nowMs = this.now()

    const liveNode = nodes.find((node) => {
      if (node.status !== 'online') return false
      if (nowMs - node.lastHeartbeatAtMs > this.desktopNodeTtlMs) return false
      if (targetBotKey && node.exposedBotKeys.length > 0 && !node.exposedBotKeys.includes(targetBotKey)) {
        return false
      }
      return true
    })

    if (liveNode) {
      return {
        online: true,
        providerId,
        tier,
        locality: 'desktop_local_node',
        state: 'ready',
        node: liveNode,
        ...(catalog?.nativeWebUrl ? { nativeWebUrl: catalog.nativeWebUrl } : {})
      }
    }

    return {
      online: false,
      providerId,
      tier,
      locality: 'desktop_local_node',
      state: 'desktop_offline',
      ...(catalog?.nativeWebUrl ? { nativeWebUrl: catalog.nativeWebUrl } : {}),
      guidance: catalog?.nativeWebUrl
        ? `Desktop execution node is offline for ${providerId}. Start BotArk Desktop to execute locally, or open the official web app at ${catalog.nativeWebUrl}.`
        : `Desktop execution node is offline for ${providerId}. Start BotArk Desktop to execute locally.`
    }
  }

  private assertDesktopExecutionNodeOnline(
    ctx: RequestContext,
    providerId: HubPlatformId,
    targetBotKey?: string
  ): DesktopNodeAvailabilityResult {
    const check = this.checkDesktopExecutionNode(ctx, providerId, targetBotKey)
    if (!check.online) {
      throw new CloudConnectorError(
        'EXECUTION_NODE_OFFLINE',
        check.guidance || `Desktop execution node is offline for ${providerId}`,
        503,
        {
          providerId,
          tier: check.tier,
          locality: 'desktop_local_node',
          state: 'desktop_offline',
          ...(check.nativeWebUrl ? { nativeWebUrl: check.nativeWebUrl } : {}),
          guidance: check.guidance
        }
      )
    }
    return check
  }

  cancelRun(
    ctx: RequestContext,
    input: { requestId: string; connectorId?: string; conversationId?: string }
  ): { accepted: boolean; requestId: string; alreadyFinished: boolean } {
    const tenantId = ctx.tenantId?.trim() || 'default'
    const run = this.activeRuns.get(input.requestId)
    if (!run || run.tenantId !== tenantId) {
      return { accepted: true, requestId: input.requestId, alreadyFinished: true }
    }
    const callerOwnerId = ctx.actorId?.trim() || ''
    const callerAccountId = ctx.accountId?.trim() || ''
    if (
      !callerOwnerId ||
      !callerAccountId ||
      run.ownerId !== callerOwnerId ||
      run.accountId !== callerAccountId
    ) {
      throw new CloudConnectorError('FORBIDDEN', 'Cannot cancel a run owned by another principal', 403)
    }
    if (input.connectorId && run.connectorId !== input.connectorId) {
      throw new CloudConnectorError('FORBIDDEN', 'connectorId does not match active run', 403)
    }
    if (input.conversationId && run.conversationId !== input.conversationId) {
      throw new CloudConnectorError('FORBIDDEN', 'conversationId does not match active run', 403)
    }
    run.cancelled = true
    run.controller.abort()
    return { accepted: true, requestId: input.requestId, alreadyFinished: false }
  }

  getChunk(ctx: RequestContext, requestId: string, chunkId: string): ConnectorRunChunk {
    const tenantId = ctx.tenantId?.trim() || 'default'
    const chunk = this.chunksByKey.get(`${requestId}:${chunkId}`)
    if (!chunk || chunk.tenantId !== tenantId) {
      throw new CloudConnectorError('NOT_FOUND', 'Run chunk not found', 404)
    }
    // Verify caller still has read access to the conversation
    this.store.getConversationSnapshot(ctx, chunk.conversationId)
    return chunk
  }

  /**
   * Executes a real streaming turn against an enrolled T1/T3 cloud connector,
   * writing progressive deltas into `HubStore` (which pushes live frames over
   * `/api/hub/v1/ws` to subscribed clients) while checking every outbound frame
   * through `isPublicFrame()`.
   *
   * For T4 / unapproved T2 targets, performs honest desktop node availability
   * check and throws `503 EXECUTION_NODE_OFFLINE` when offline.
   */
  async executeConnectorRun(
    ctx: RequestContext,
    input: ExecuteConnectorRunInput
  ): Promise<ExecuteConnectorRunResult> {
    const actor = this.toActor(ctx)
    const prompt = input.prompt.trim()
    if (!prompt) {
      throw new CloudConnectorError('INVALID_INPUT', 'Prompt text must not be empty', 400)
    }
    const conversationId = input.conversationId?.trim() || ''
    if (!conversationId) {
      throw new CloudConnectorError('INVALID_INPUT', 'conversationId is required', 400)
    }

    const catalog = getCatalogEntry(input.providerId)
    if (!catalog) {
      throw new CloudConnectorError('INVALID_INPUT', `Unknown providerId: ${input.providerId}`, 400)
    }

    // Verify caller is an active member of conversationId BEFORE unsealing secrets or making upstream calls
    const conversationSnapshot = this.store.getConversationSnapshot(ctx, conversationId)

    // T4 and unapproved T2 platforms MUST route to an online authorized desktop node (never cloud)
    if (!catalog.canEnrollInHub) {
      const botKey = `${this.vault.hubId}::${input.providerId}::${input.accountId}::${input.botId}`
      this.assertDesktopExecutionNodeOnline(ctx, input.providerId, botKey)
      throw new CloudConnectorError(
        'LOCAL_NODE_ONLY',
        `Platform "${input.providerId}" executes on the authorized online desktop node; Hub server does not hold its credentials.`,
        403,
        {
          providerId: input.providerId,
          tier: catalog.tier,
          locality: 'desktop_local_node',
          desktopNodeOnline: true,
          ...(catalog.nativeWebUrl ? { nativeWebUrl: catalog.nativeWebUrl } : {})
        }
      )
    }

    // Resolve enrolled cloud connector via authoritative non-unsealing lookup first
    // (prevents Confused Deputy attacks where caller pairs a victim connectorId with a forged partner route shell)
    let connectorId = input.connectorId?.trim()
    let authoritative: CloudConnectorPublicView | null = null
    if (connectorId) {
      authoritative = this.vault.inspectConnectorRecord(actor.tenantId, connectorId)
      if (!authoritative) {
        throw new CloudConnectorError('NOT_FOUND', 'Connector not found', 404)
      }
      if (
        authoritative.providerId !== input.providerId ||
        authoritative.accountId !== input.accountId ||
        authoritative.botId !== input.botId
      ) {
        throw new CloudConnectorError(
          'FORBIDDEN',
          'connectorId does not match authoritative target route (providerId/accountId/botId)',
          403
        )
      }
    } else {
      authoritative = this.vault.findActiveConnectorByRoute(actor.tenantId, {
        hubId: this.vault.hubId,
        providerId: input.providerId,
        accountId: input.accountId,
        botId: input.botId
      })
      if (!authoritative) {
        throw new CloudConnectorError(
          'NOT_FOUND',
          `No active Hub cloud connector enrolled for ${input.providerId}/${input.accountId}/${input.botId}`,
          404
        )
      }
      connectorId = authoritative.connectorId
    }

    const targetAccountId = authoritative.accountId
    const sameAccount = actor.accountId === targetAccountId
    const callerStatus = this.store.getAccountCollaborationStatusInternal(actor.tenantId, actor.accountId)
    const targetStatus = this.store.getAccountCollaborationStatusInternal(actor.tenantId, targetAccountId)

    let allowSharedWorkspace = false
    if (!sameAccount) {
      const canCollaborate =
        this.store.canAccountsCollaborate(actor.tenantId, actor.accountId, targetAccountId) &&
        callerStatus.mode === 'shared_workspace' &&
        targetStatus.mode === 'shared_workspace' &&
        Boolean(callerStatus.workspaceId) &&
        callerStatus.workspaceId === targetStatus.workspaceId &&
        !callerStatus.denied.includes('DIRECTORY') &&
        !targetStatus.denied.includes('DIRECTORY') &&
        !callerStatus.denied.includes('DELEGATE') &&
        !targetStatus.denied.includes('DELEGATE')

      const visibleForCaller = this.store
        .listVisibleBots(ctx, { providerId: authoritative.providerId })
        .some(
          (b) =>
            b.route.hubId === this.vault.hubId &&
            b.route.providerId === authoritative.providerId &&
            b.route.accountId === targetAccountId &&
            b.route.botId === authoritative.botId &&
            b.enabled &&
            b.acceptsDelegation === true
        )

      if (!canCollaborate || !visibleForCaller) {
        throw new CloudConnectorError(
          'FORBIDDEN',
          'Cross-account connector execution denied (target account is isolated, DELEGATE denied, or bot does not accept delegation)',
          403
        )
      }
      allowSharedWorkspace = true
    }

    const opened = this.vault.openSecretForExecution(actor.tenantId, connectorId, {
      expectedOwnerId: actor.ownerId,
      expectedAccountId: actor.accountId,
      allowSharedWorkspace,
      ...(allowSharedWorkspace ? { expectedTargetAccountId: targetAccountId } : {})
    })

    // Authorize with frozen RHEA-649 contract (`evaluateCommand`) using truthful per-account policies
    const requestId = input.requestId?.trim() || `run_${randomBytes(8).toString('hex')}`
    const messageId = input.messageId?.trim() || `msg_${randomBytes(6).toString('hex')}`
    const nowMs = this.now()
    const command: Command = {
      hubId: opened.registration.hubId,
      providerId: opened.registration.providerId,
      accountId: opened.registration.accountId,
      botId: opened.registration.botId,
      connectorId: opened.registration.connectorId,
      requestId,
      conversationId: input.conversationId,
      action: 'execute',
      messageId
    }

    const contractPolicy: Policy = {
      grant: command,
      caller: {
        hubId: opened.registration.hubId,
        providerId: input.callerRoute?.providerId ?? opened.registration.providerId,
        accountId: actor.accountId,
        botId: input.callerRoute?.botId ?? opened.registration.botId,
        mode: callerStatus.mode === 'shared_workspace' ? 'shared' : 'isolated',
        workspaceId: callerStatus.workspaceId || 'default'
      },
      target: {
        mode: targetStatus.mode === 'shared_workspace' ? 'shared' : 'isolated',
        workspaceId: targetStatus.workspaceId || 'default'
      },
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + 600_000,
      nowMs,
      revoked: opened.record.revoked,
      binding: opened.record.binding,
      approved: opened.record.approved,
      desktopOnline: false,
      gatewayOnline: opened.record.locality === 'hub_private_gateway' && opened.record.state === 'ready',
      cloudOnline: opened.record.locality === 'hub_cloud_connector' && opened.record.state === 'ready'
    }

    const decision = evaluateCommand(command, opened.registration, contractPolicy)
    if (decision === 'denied') {
      throw new CloudConnectorError('FORBIDDEN', 'Connector execution denied by contract policy', 403)
    }
    if (decision !== 'ready') {
      throw new CloudConnectorError(
        'EXECUTION_NODE_OFFLINE',
        `Connector is not ready (state=${decision})`,
        503,
        { state: decision, connectorId }
      )
    }

    const statusFrame: Status = { ...opened.registration, state: 'ready' }
    if (!isPublicFrame(statusFrame, opened.sensitiveValues)) {
      throw new CloudConnectorError('SECRET_LEAK_BLOCKED', 'Blocked unsafe status frame', 500)
    }

    const controller = new AbortController()
    const runState: ActiveConnectorRun = {
      requestId,
      tenantId: actor.tenantId,
      ownerId: actor.ownerId,
      accountId: actor.accountId,
      connectorId,
      conversationId: input.conversationId,
      controller,
      cancelled: false
    }
    this.activeRuns.set(requestId, runState)
    const combinedSignal = input.signal
      ? AbortSignal.any([controller.signal, input.signal])
      : controller.signal

    const events: RunEvent[] = []
    let sequence = 0
    let postedMessageId: string | undefined
    let messageVersion = 0
    let accumulatedText = ''

    const emitRunEvent = (event: RunEvent): void => {
      if (!isPublicFrame(event, opened.sensitiveValues)) {
        throw new CloudConnectorError('SECRET_LEAK_BLOCKED', 'Blocked unsafe RunEvent frame', 500)
      }
      events.push(event)
      this.onRunEvent?.(event)
    }

    const botRoute: BotRouteTuple = {
      hubId: opened.registration.hubId,
      providerId: opened.registration.providerId,
      accountId: opened.registration.accountId,
      botId: opened.registration.botId
    }
    const botRouteKey = formatBotRouteKey(botRoute)
    const botAuthor: InternalBotAuthor = {
      authorId: botRouteKey,
      authorKind: 'bot',
      authorDisplayName: opened.record.alias,
      authorRoute: botRoute
    }

    const pushDeltaToConversation = (delta: string, fullText: string): void => {
      if (!delta && !fullText) return
      assertTextContainsNoSecrets(fullText, opened.sensitiveValues)
      accumulatedText = fullText
      const chunkId = `chk_${++sequence}_${randomBytes(3).toString('hex')}`
      this.chunksByKey.set(`${requestId}:${chunkId}`, {
        requestId,
        chunkId,
        sequence,
        text: delta || fullText,
        ownerId: actor.ownerId,
        tenantId: actor.tenantId,
        conversationId: input.conversationId
      })
      emitRunEvent({ requestId, sequence, kind: 'delta', chunkId })

      // Stream live progress into HubStore -> triggers immediate `/api/hub/v1/ws` push
      if (input.conversationId) {
        if (!postedMessageId) {
          const created = this.store.postMessage(
            ctx,
            {
              conversationId: input.conversationId,
              text: fullText,
              metadata: {
                sourceConnectorId: connectorId,
                providerId: opened.record.providerId,
                botId: opened.record.botId,
                requestId,
                streaming: true
              }
            },
            { botAuthor }
          )
          postedMessageId = created.data.messageId
          messageVersion = created.data.version
          this.botReplyMessageIds.add(postedMessageId)
        } else {
          const edited = this.store.editMessage(
            ctx,
            {
              conversationId: input.conversationId,
              messageId: postedMessageId,
              text: fullText,
              expectedVersion: messageVersion,
              metadata: {
                sourceConnectorId: connectorId,
                providerId: opened.record.providerId,
                botId: opened.record.botId,
                requestId,
                streaming: true
              }
            },
            { botAuthor }
          )
          messageVersion = edited.data.version
        }
      }
    }

    // Compile incremental per-Bot context + traceable RoomMemory (eliminating raw slice(-24) & quote accumulation)
    let compiledTurn: CompiledHubTurnPackage | undefined
    let geminiHistory: GeminiContent[] = []
    let openAiHistory: Array<{ role: 'user' | 'assistant'; content: string }> = []
    let effectivePrompt = prompt
    let effectiveSystemInstruction = opened.config.systemInstruction

    if (!input.isolatedRun) {
      compiledTurn = this.contextGovernance.compileTurnForBot(ctx, {
        conversationId,
        botRouteKey,
        botDisplayName: opened.record.alias,
        providerId: opened.record.providerId,
        currentPrompt: prompt,
        ...(input.messageId ? { triggerMessageId: input.messageId } : {}),
        ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
        extraBotReplyMessageIds: this.botReplyMessageIds
      })
      geminiHistory = compiledTurn.geminiHistory
      openAiHistory = compiledTurn.openAiHistory
      const hasEvictedSummary = compiledTurn.report.excludedReasons.some(
        (r) => r.reason === 'budget_evicted_to_summary'
      )
      // Merge RoomMemory prefix whenever constraints/decisions, humanNotes, preserved binding facts, or evicted summaries exist
      if (
        compiledTurn.systemPrefix.trim().length > 0 &&
        (compiledTurn.roomMemory.entries.some((e) => e.kind === 'constraint' || e.kind === 'decision') ||
          Boolean(compiledTurn.roomMemory.humanNotes) ||
          compiledTurn.report.preservedConstraintIds.length > 0 ||
          hasEvictedSummary)
      ) {
        effectiveSystemInstruction = [
          opened.config.systemInstruction?.trim(),
          compiledTurn.systemPrefix
        ]
          .filter(Boolean)
          .join('\n\n')
      }

      // Group reply scoping (G4): when explicitly replying to an earlier message in a group chat,
      // instruct the Bot to address ONLY the current request and its referenced message.
      const triggerMsgRecord = input.messageId
        ? conversationSnapshot.messages.find((m) => m.messageId === input.messageId)
        : undefined
      const effectiveReplyToId = input.replyToMessageId ?? triggerMsgRecord?.replyToMessageId
      if (conversationSnapshot.conversation.kind === 'group' && effectiveReplyToId) {
        const quoted = conversationSnapshot.messages.find((m) => m.messageId === effectiveReplyToId)
        if (quoted && quoted.status === 'active') {
          effectivePrompt = [
            `[Reply Scope: The user explicitly replied to message #${quoted.seq} (${quoted.authorDisplayName ?? quoted.authorId}): "${quoted.text.slice(0, 400)}"]`,
            'Answer ONLY the user\'s current message below and the referenced message above. Do NOT respond to earlier unrelated or unanswered group messages.',
            '',
            prompt
          ].join('\n')
        }
      }
    }

    // Relationship-driven autonomous parallel friend DM collaboration in normal 1:1 DM turns
    let friendDmResult: AutonomousFriendDmTurnResult | undefined
    const baseSystemInstructionWithoutFriendDir = effectiveSystemInstruction
    let visibleFriendsForLoopback: ReturnType<AutonomousDelegationToolsEngine['discoverFriends']>['friends'] = []
    let loopbackDirectiveEnabled = false

    if (
      !input.isolatedRun &&
      conversationSnapshot.conversation.kind === 'dm' &&
      this.autonomousDelegation
    ) {
      visibleFriendsForLoopback = this.autonomousDelegation.discoverFriends(ctx, botRoute, {
        onlyDelegatable: true
      }).friends
      const candidate = await executeAutonomousFriendDmTurn(this.autonomousDelegation, ctx, {
        sourceConversationId: conversationId,
        sourceMessageId: input.messageId,
        callerRoute: botRoute,
        callerDisplayName: opened.record.alias,
        userPrompt: prompt,
        postRawBatchSummaryMessage: false,
        verifiedHumanTurnTrigger: true
      })
      if (candidate.triggered && candidate.synthesisPromptBlock) {
        friendDmResult = candidate
        effectivePrompt = `${prompt}\n\n${candidate.synthesisPromptBlock}`
      } else if (visibleFriendsForLoopback.length > 0) {
        const friendDirBlock = buildControlledFriendDirectoryPrompt(visibleFriendsForLoopback)
        if (friendDirBlock) {
          effectiveSystemInstruction = [effectiveSystemInstruction?.trim(), friendDirBlock]
            .filter(Boolean)
            .join('\n\n')
          loopbackDirectiveEnabled = true
        }
      }
    }

    const looksLikeFriendDirectivePrefix = (text: string): boolean => {
      const lead = text.trimStart()
      if (!lead) return true
      const markers = ['[[BOTARK_FRIEND_DM]]', '```botark_friend_dm']
      for (const marker of markers) {
        if (lead.toLowerCase().startsWith(marker.toLowerCase())) return true
        if (lead.length < marker.length && marker.toLowerCase().startsWith(lead.toLowerCase())) {
          return true
        }
      }
      return false
    }

    try {
      let outcome = await this.invokeUpstreamStreaming({
        providerId: opened.record.providerId,
        config: {
          ...opened.config,
          ...(effectiveSystemInstruction ? { systemInstruction: effectiveSystemInstruction } : {})
        },
        secret: opened.secret,
        requestId,
        prompt: effectivePrompt,
        history: geminiHistory,
        openAiHistory,
        isolatedRun: input.isolatedRun === true,
        signal: combinedSignal,
        onDelta: (delta, fullText) => {
          if (loopbackDirectiveEnabled && looksLikeFriendDirectivePrefix(fullText)) {
            return
          }
          pushDeltaToConversation(delta, fullText)
        }
      })

      // Single-hop structured friend-DM loopback when heuristic did not pre-trigger
      // and Bot A explicitly emitted a `[[BOTARK_FRIEND_DM]]` directive for authorized friends
      if (loopbackDirectiveEnabled && this.autonomousDelegation) {
        const directive = parseStructuredFriendDmDirective(outcome.text)
        if (directive) {
          const resolved = resolveAuthorizedDirectiveTargets(
            directive.targets,
            visibleFriendsForLoopback
          )
          let loopbackPrompt: string
          if (resolved.matchedFriends.length > 0) {
            const loopbackRes = await executeAutonomousFriendDmTurn(
              this.autonomousDelegation,
              ctx,
              {
                sourceConversationId: conversationId,
                sourceMessageId: input.messageId,
                callerRoute: botRoute,
                callerDisplayName: opened.record.alias,
                userPrompt: directive.question,
                explicitTargetRoutes: resolved.matchedFriends.map((f) => f.route),
                postRawBatchSummaryMessage: false,
                verifiedHumanTurnTrigger: true,
                triggerModeOverride: 'natural_language'
              }
            )
            if (loopbackRes.triggered && loopbackRes.synthesisPromptBlock) {
              friendDmResult = loopbackRes
              loopbackPrompt = `${prompt}\n\n${loopbackRes.synthesisPromptBlock}`
            } else {
              loopbackPrompt = `${prompt}\n\n[好友协作提示] 未能找到可调用的已授权好友，请如实回复用户，不要编造好友回复。`
            }
          } else {
            const ambiguityNote =
              resolved.ambiguousNames.length > 0
                ? `检测到同名好友歧义（${resolved.ambiguousNames.join('、')}），请提示用户明确账号/标识。`
                : '所请求的目标不在当前已授权可见好友目录中（严禁泄露或猜测隔离账号是否存在）。'
            loopbackPrompt = `${prompt}\n\n[好友协作提示] ${ambiguityNote} 请直接如实回复用户，不要输出指令块，也不要编造任何好友回复。`
          }

          outcome = await this.invokeUpstreamStreaming({
            providerId: opened.record.providerId,
            config: {
              ...opened.config,
              ...(baseSystemInstructionWithoutFriendDir
                ? { systemInstruction: baseSystemInstructionWithoutFriendDir }
                : {})
            },
            secret: opened.secret,
            requestId,
            prompt: loopbackPrompt,
            history: geminiHistory,
            openAiHistory,
            isolatedRun: input.isolatedRun === true,
            signal: combinedSignal,
            onDelta: (delta, fullText) => pushDeltaToConversation(delta, fullText)
          })
        }
      }

      const finalText = outcome.text
      const safeThought =
        outcome.thought && !opened.sensitiveValues.some((s) => s && outcome.thought!.includes(s))
          ? outcome.thought
          : undefined

      assertTextContainsNoSecrets(finalText, opened.sensitiveValues)
      accumulatedText = finalText

      const autonomousCollabSummary =
        friendDmResult?.triggered && friendDmResult.batch
          ? {
              batchId: friendDmResult.batch.batchId,
              triggerMode: friendDmResult.triggerMode,
              ...(friendDmResult.compactSummaryLine
                ? { compactSummaryLine: friendDmResult.compactSummaryLine }
                : {}),
              friendDmExchanges: friendDmResult.friendDmExchanges
            }
          : undefined

      if (input.conversationId) {
        const completionMeta: Record<string, unknown> = {
          sourceConnectorId: connectorId,
          providerId: opened.record.providerId,
          botId: opened.record.botId,
          ...(opened.config.model ? { model: opened.config.model } : {}),
          ...(safeThought ? { thought: safeThought } : {}),
          ...(outcome.usage ? { usage: outcome.usage } : {}),
          ...(autonomousCollabSummary ? { autonomousFriendCollaboration: autonomousCollabSummary } : {}),
          requestId,
          streaming: false,
          completed: true
        }
        if (!postedMessageId) {
          const created = this.store.postMessage(
            ctx,
            {
              conversationId: input.conversationId,
              text: finalText,
              metadata: completionMeta
            },
            { botAuthor }
          )
          postedMessageId = created.data.messageId
          messageVersion = created.data.version
          this.botReplyMessageIds.add(postedMessageId)
        } else {
          const edited = this.store.editMessage(
            ctx,
            {
              conversationId: input.conversationId,
              messageId: postedMessageId,
              text: finalText,
              expectedVersion: messageVersion,
              metadata: completionMeta
            },
            { botAuthor }
          )
          messageVersion = edited.data.version
        }
      }

      // Commit per-Bot incremental cursor ONLY after verified upstream delivery succeeded!
      let contextMetrics: ExecuteConnectorRunResult['contextMetrics']
      if (compiledTurn) {
        const committedCursor = this.contextGovernance.commitBotTurnSuccess(ctx, compiledTurn)
        contextMetrics = {
          modeUsed: compiledTurn.report.modeUsed,
          cursorSeqAfter: committedCursor.lastProcessedSeq,
          estimatedTokens: compiledTurn.report.estimatedTokens,
          duplicateBytes: compiledTurn.report.duplicateBytes,
          preservedConstraintCount: compiledTurn.report.preservedConstraintIds.length,
          roomMemoryVersion: compiledTurn.roomMemory.version
        }
      }

      emitRunEvent({ requestId, sequence: ++sequence, kind: 'completed' })
      return {
        requestId,
        connectorId,
        status: statusFrame,
        events,
        ...(postedMessageId ? { messageId: postedMessageId } : {}),
        finalText,
        state: 'completed',
        ...(opened.config.model ? { model: opened.config.model } : {}),
        ...(safeThought ? { thought: safeThought } : {}),
        ...(outcome.usage ? { usage: outcome.usage } : {}),
        ...(contextMetrics ? { contextMetrics } : {}),
        ...(autonomousCollabSummary ? { autonomousFriendCollaboration: autonomousCollabSummary } : {})
      }
    } catch (error) {
      const wasCancelled = runState.cancelled || combinedSignal.aborted
      if (wasCancelled) {
        emitRunEvent({ requestId, sequence: ++sequence, kind: 'cancelled' })
        return {
          requestId,
          connectorId,
          status: statusFrame,
          events,
          ...(postedMessageId ? { messageId: postedMessageId } : {}),
          finalText: accumulatedText,
          state: 'cancelled'
        }
      }
      const errCode =
        error instanceof CloudConnectorError
          ? error.code
          : sanitizeUpstreamErrorCode(error)
      if (compiledTurn) {
        this.contextGovernance.recordBotTurnFailure(
          ctx,
          compiledTurn,
          errCode,
          error instanceof Error ? error.message : String(error)
        )
      }
      emitRunEvent({ requestId, sequence: ++sequence, kind: 'failed' })
      if (error instanceof CloudConnectorError || error instanceof HubError) throw error
      throw new CloudConnectorError(
        'UPSTREAM_ERROR',
        `Cloud connector execution failed (${errCode})`,
        502,
        {
          errorCode: errCode,
          connectorId,
          ...(compiledTurn
            ? { recovery: this.contextGovernance.getRecoveryState(ctx, conversationId, botRouteKey) }
            : {})
        }
      )
    } finally {
      this.activeRuns.delete(requestId)
    }
  }

  /**
   * Controlled Cross-Bot Delegation Execution Loop (Item #3):
   * 1. Enforces `shared_workspace` visibility (`isolated_account` strictly forbidden).
   * 2. Validates via `evaluateDelegationGuard()` (`src/shared/hub/delegationGuard.ts`):
   *    minimal authorized context trimming, downward-only budgets, anti-loop cycle/depth/hops,
   *    secret redaction, and scoped idempotency.
   * 3. Records delegation in `HubStore.createDelegation()`.
   * 4. Executes target T1/T3 cloud connector (isolated, no full DM history) OR checks T4/T2
   *    desktop node availability (honest `503 EXECUTION_NODE_OFFLINE` if offline).
   * 5. Writes traceable result + metadata back into the origin conversation (`HubStore.postMessage`
   *    -> live `/api/hub/v1/ws` delivery).
   */
  async executeControlledDelegation(
    ctx: RequestContext,
    input: ControlledDelegationInput
  ): Promise<ControlledDelegationResult> {
    const actor = this.toActor(ctx)
    const requestId = input.requestId?.trim() || input.idempotencyKey?.trim() || `delreq_${randomBytes(6).toString('hex')}`
    const correlationId = input.correlationId?.trim() || `corr_${randomBytes(6).toString('hex')}`

    // Build Hub-authoritative visible BotDirectoryEntry list + genuine caller authorization
    const visibleBots = this.store.listVisibleBots(ctx)
    const workspaceGrants = this.store.listWorkspaceContactGrants(ctx)
    const callerBotKey = input.callerRoute
      ? `${input.callerRoute.hubId}::${input.callerRoute.providerId}::${input.callerRoute.accountId}::${input.callerRoute.botId}`
      : undefined
    const targetBotKey = `${input.targetRoute.hubId}::${input.targetRoute.providerId}::${input.targetRoute.accountId}::${input.targetRoute.botId}`

    // Pre-validate callerRoute ownership when Bot-to-Bot delegation is requested
    if (input.callerRoute && input.callerRoute.accountId !== actor.accountId) {
      throw new CloudConnectorError(
        'FORBIDDEN',
        'callerRoute.accountId does not match authenticated account',
        403
      )
    }

    const sameAccountBotKeys = visibleBots
      .filter((b) => b.route.accountId === actor.accountId && b.enabled)
      .map((b) => `${b.route.hubId}::${b.route.providerId}::${b.route.accountId}::${b.route.botId}`)

    const directoryEntries: BotDirectoryEntry[] = visibleBots.map((bot) => {
      const botKey = `${bot.route.hubId}::${bot.route.providerId}::${bot.route.accountId}::${bot.route.botId}`
      const caps = ADAPTER_CAPABILITIES[bot.route.providerId]

      // Truthfully derive allowedCallerBotIds ONLY from HubStore ownership or explicit DELEGATE grants
      const grantedCallerKeys = workspaceGrants
        .filter(
          (g) =>
            g.actions.includes('DELEGATE') &&
            `${g.target.hubId}::${g.target.providerId}::${g.target.accountId}::${g.target.botId}` === botKey
        )
        .map((g) => `${g.source.hubId}::${g.source.providerId}::${g.source.accountId}::${g.source.botId}`)

      const allowedCallerBotIds = Array.from(
        new Set([
          ...(bot.route.accountId === actor.accountId ? sameAccountBotKeys.filter((k) => k !== botKey) : []),
          ...grantedCallerKeys
        ])
      )

      return {
        botId: botKey,
        tenantId: actor.tenantId,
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
          requireApprovalForNewCallers: Boolean(input.callerRoute)
        }
      }
    })

    // Server-derived sensitivity classification (client can NEVER downgrade)
    const callerStatus = this.store.getAccountCollaborationStatusInternal(actor.tenantId, actor.accountId)
    const targetStatus = this.store.getAccountCollaborationStatusInternal(
      actor.tenantId,
      input.targetRoute.accountId
    )
    const isCrossWorkspace =
      input.targetRoute.accountId !== actor.accountId &&
      !(
        callerStatus.mode === 'shared_workspace' &&
        targetStatus.mode === 'shared_workspace' &&
        Boolean(callerStatus.workspaceId) &&
        callerStatus.workspaceId === targetStatus.workspaceId
      )
    const hasSecretInPayload =
      redactSecretsInText(input.instruction).redactedCount > 0 ||
      (input.excerpts ?? []).some((ex) => redactSecretsInText(ex.text).redactedCount > 0)
    const serverSensitivityLevel: DelegationSensitivityLevel = isCrossWorkspace
      ? 'cross_workspace'
      : hasSecretInPayload
        ? 'sensitive'
        : 'normal'

    const effectiveBudget = resolveDelegationBudget(undefined, input.budget)
    const callerKey = input.callerRoute ? `bot:${callerBotKey!}` : `human:${actor.ownerId}`
    const idemKey = scopedIdempotencyKey(actor.tenantId, actor.accountId, callerKey, requestId)

    const persistedGuard = this.store.getPersistedDelegationGuardState()

    const delegationReq: DelegationRequest = {
      requestId,
      correlationId,
      tenantId: actor.tenantId,
      accountId: actor.accountId,
      sourceConversationId: input.sourceConversationId,
      callerKind: input.callerRoute ? 'bot' : 'human',
      ...(input.callerRoute ? { callerBotId: callerBotKey } : { callerPrincipalId: actor.ownerId }),
      targetBotId: targetBotKey,
      mode: 'sync',
      context: {
        explicitInstruction: input.instruction,
        sensitivityLevel: serverSensitivityLevel,
        userExplicitlyRequested: !input.callerRoute,
        ...(input.excerpts ? { excerpts: input.excerpts } : {}),
        ...(input.authorizedExcerptIds ? { authorizedExcerptIds: input.authorizedExcerptIds } : {}),
        ...(input.authorizedArtifactIds ? { authorizedArtifactIds: input.authorizedArtifactIds } : {})
      },
      ...(input.budget ? { budget: input.budget } : {}),
      trace: input.trace ?? [],
      ...(input.allowPrimaryThreadPollution ? { allowPrimaryThreadPollution: true } : {}),
      createdAtMs: this.now()
    }

    const guardState: DelegationGuardState = {
      directory: directoryEntries,
      authenticatedPrincipalId: actor.ownerId,
      verifiedHumanTurnTrigger: !input.callerRoute,
      serverSensitivityLevel,
      serverTraceByCorrelationId: persistedGuard.traceByCorrelation,
      chainHopCountByCorrelationId: persistedGuard.hopsByCorrelation,
      idempotencyRecords: persistedGuard.idempotencyRecords,
      nowMs: this.now()
    }

    const verdict = evaluateDelegationGuard(delegationReq, guardState)
    if (verdict.decision === 'deduplicated') {
      const cached = persistedGuard.cachedResults.get(idemKey) as ControlledDelegationResult | undefined
      if (cached && cached.delegation && cached.routingReceipt) {
        return { ...cached, deduplicated: true }
      }
      const existingDelegation = this.store
        .listDelegations(ctx)
        .find((d) => d.delegationId === verdict.existingResponse.requestId || d.targetRouteKey === targetBotKey)
      const fallbackDelegation: HubDelegationRecord = existingDelegation ?? {
        delegationId: verdict.existingResponse.requestId,
        tenantId: actor.tenantId,
        hubId: this.vault.hubId,
        sourceConversationId: input.sourceConversationId,
        delegationConversationId: verdict.existingResponse.delegationConversationId,
        callerAccountId: actor.accountId,
        callerActorId: actor.ownerId,
        targetRoute: input.targetRoute,
        targetRouteKey: targetBotKey,
        targetDisplayName: verdict.existingResponse.provenance.attributedDisplayName,
        targetAccountAlias: verdict.existingResponse.provenance.attributedAccountLabel,
        targetProviderId: input.targetRoute.providerId,
        locality: 'cloud_bot',
        instruction: input.instruction,
        status: 'completed',
        replyText: verdict.existingResponse.rawReply ?? verdict.existingResponse.summary,
        createdAtMs: this.now(),
        updatedAtMs: this.now(),
        provenance: {
          hubId: input.targetRoute.hubId,
          providerId: input.targetRoute.providerId,
          accountId: input.targetRoute.accountId,
          botId: input.targetRoute.botId,
          accountAlias: verdict.existingResponse.provenance.attributedAccountLabel,
          displayName: verdict.existingResponse.provenance.attributedDisplayName,
          impersonationForbidden: true
        }
      }
      const fallbackReceipt: HubBotRouteReceipt = {
        route: input.targetRoute,
        routeKey: targetBotKey,
        displayName: fallbackDelegation.targetDisplayName,
        accountAlias: fallbackDelegation.targetAccountAlias,
        providerId: input.targetRoute.providerId,
        locality: fallbackDelegation.locality,
        deliveryStatus: fallbackDelegation.locality === 'desktop_local_node' ? 'routed_local_node' : 'routed_cloud',
        queueable: false
      }
      return {
        delegation: fallbackDelegation,
        routingReceipt: fallbackReceipt,
        delegationId: fallbackDelegation.delegationId,
        requestId,
        correlationId,
        status: verdict.existingResponse.status === 'completed' ? 'completed' : 'failed',
        deduplicated: true,
        targetRoute: input.targetRoute,
        responseText: verdict.existingResponse.rawReply ?? verdict.existingResponse.summary,
        transmittedBytes: verdict.audit.transmittedBytes,
        droppedExcerptCount: verdict.audit.droppedExcerptCount,
        redactedSecretCount: verdict.audit.redactedSecretCount,
        auditId: verdict.audit.auditId
      }
    }

    if (verdict.decision === 'deny') {
      const status =
        verdict.denyCode === 'idempotency_conflict'
          ? 409
          : verdict.denyCode === 'invalid_request'
            ? 400
            : 403
      throw new CloudConnectorError('DELEGATION_DENIED', verdict.message, status, {
        denyCode: verdict.denyCode,
        auditId: verdict.audit.auditId
      })
    }

    // Build minimal authorized prompt (NEVER full DM history!)
    const minimalPromptParts = [verdict.trimmedContext.explicitInstruction]
    for (const excerpt of verdict.trimmedContext.excerpts) {
      minimalPromptParts.push(`[Excerpt ${excerpt.messageId} by ${excerpt.author}] ${excerpt.text}`)
    }
    const minimalPrompt = minimalPromptParts.join('\n\n')

    // Unconditional desktop execution node honesty for ALL T4 & unapproved T2 (`!catalog.canEnrollInHub`)
    // regardless of what `locality` the directory record advertises!
    const targetBot = visibleBots.find(
      (b) =>
        `${b.route.hubId}::${b.route.providerId}::${b.route.accountId}::${b.route.botId}` === targetBotKey
    )
    const catalog = getCatalogEntry(input.targetRoute.providerId)
    const requiresDesktopNode =
      !catalog || !catalog.canEnrollInHub || targetBot?.locality === 'desktop_local_node'

    if (requiresDesktopNode) {
      this.assertDesktopExecutionNodeOnline(ctx, input.targetRoute.providerId, targetBotKey)
    }

    // Unforgeable server-side approval ticket gate (NEVER trusts client-supplied `humanApproved`!)
    if (verdict.decision === 'require_approval') {
      const instructionHash = createHash('sha256')
        .update(
          JSON.stringify({
            sourceConversationId: input.sourceConversationId,
            targetRouteKey: targetBotKey,
            callerRouteKey: callerBotKey ?? '',
            instruction: minimalPrompt,
            excerpts: verdict.trimmedContext.excerpts,
            artifacts: verdict.trimmedContext.authorizedArtifactIds
          }),
          'utf8'
        )
        .digest('hex')

      const approvalId = input.approvalId?.trim()
      if (approvalId) {
        try {
          this.store.consumeApprovedDelegationTicket(ctx, {
            approvalId,
            sourceConversationId: input.sourceConversationId,
            targetRouteKey: targetBotKey,
            callerRouteKey: callerBotKey,
            instructionHash
          })
        } catch (err) {
          throw new CloudConnectorError(
            'APPROVAL_REQUIRED',
            err instanceof Error ? err.message : 'Approval ticket invalid or already consumed',
            403,
            {
              approvalRequired: true,
              approvalId,
              reasons: verdict.approvalReasons,
              auditId: verdict.audit.auditId
            }
          )
        }
      } else {
        const ticket = this.store.createDelegationApprovalTicket(ctx, {
          sourceConversationId: input.sourceConversationId,
          targetRouteKey: targetBotKey,
          callerRouteKey: callerBotKey,
          instructionHash,
          reasons: verdict.approvalReasons
        })
        throw new CloudConnectorError(
          'APPROVAL_REQUIRED',
          `Delegation requires server-verified human approval (${verdict.approvalReasons.join(', ')})`,
          403,
          {
            approvalRequired: true,
            approvalId: ticket.approvalId,
            expiresAtMs: ticket.expiresAtMs,
            reasons: verdict.approvalReasons,
            auditId: verdict.audit.auditId
          }
        )
      }
    }

    // Check cloud connector readiness BEFORE creating delegation record so unenrolled targets fail cleanly
    let connector: CloudConnectorPublicView | null = null
    if (!requiresDesktopNode) {
      connector = this.vault.findActiveConnectorByRoute(actor.tenantId, input.targetRoute)
      if (!connector) {
        if (this.vault.hasRevokedConnectorForRoute(actor.tenantId, input.targetRoute)) {
          throw new CloudConnectorError(
            'REVOKED',
            `Target cloud connector has been revoked (${targetBotKey})`,
            403
          )
        }
        const canUseSyntheticRelay =
          this.allowSyntheticRelay === true &&
          catalog.canEnrollInHub &&
          targetBot?.locality === 'cloud_bot' &&
          targetBot.onlineStatus === 'online'
        if (!canUseSyntheticRelay) {
          throw new CloudConnectorError(
            'CONNECTOR_NOT_ENROLLED',
            `Target cloud connector is not enrolled in Hub vault (${targetBotKey})`,
            503,
            { targetRoute: input.targetRoute, providerId: input.targetRoute.providerId }
          )
        }
      }
    }

    // Persist delegation record in HubStore (also enforces HubStore workspace & secret guards)
    const created = this.store.createDelegation(ctx, {
      sourceConversationId: input.sourceConversationId,
      targetRoute: input.targetRoute,
      callerRoute: input.callerRoute,
      instruction: minimalPrompt,
      idempotencyKey: requestId
    })

    // Persist authoritative trace hop for anti-loop enforcement across Hub restarts
    this.store.recordPersistedDelegationGuardState({
      correlationId,
      nextTrace: verdict.nextTrace,
      nextChainHopCount: verdict.nextChainHopCount
    })

    if (requiresDesktopNode) {
      const dispatchedResult: ControlledDelegationResult = {
        delegation: created.delegation,
        routingReceipt: created.routingReceipt,
        delegationId: created.delegation.delegationId,
        requestId,
        correlationId,
        status: 'desktop_node_dispatched',
        deduplicated: created.deduplicated,
        targetRoute: input.targetRoute,
        transmittedBytes: verdict.trimmedContext.transmittedBytes,
        droppedExcerptCount: verdict.trimmedContext.droppedExcerptCount,
        redactedSecretCount: verdict.trimmedContext.redactedSecretCount,
        auditId: verdict.audit.auditId
      }
      const dispatchedAtMs = this.now()
      const dispatchedResponse: DelegationResponse = {
        requestId,
        correlationId,
        delegationConversationId: input.sourceConversationId,
        status: 'queued',
        targetBotId: targetBotKey,
        summary: `Dispatched to authorized desktop execution node (${input.targetRoute.providerId})`,
        completedAtMs: dispatchedAtMs,
        provenance: {
          attributedToBotId: targetBotKey,
          attributedDisplayName: created.delegation.targetDisplayName,
          attributedPlatformId: input.targetRoute.providerId,
          attributedAccountLabel: input.targetRoute.accountId,
          impersonationForbidden: true,
          verifiedAtMs: dispatchedAtMs
        }
      }
      this.store.recordPersistedDelegationGuardState({
        correlationId,
        nextTrace: verdict.nextTrace,
        nextChainHopCount: verdict.nextChainHopCount,
        scopedIdempotencyKey: verdict.scopedIdempotencyKey,
        idempotencyRecord: {
          requestId,
          payloadFingerprint: verdict.taskFingerprint,
          response: dispatchedResponse,
          cachedResult: dispatchedResult as unknown as Record<string, unknown>
        }
      })
      return dispatchedResult
    }

    let outputText: string
    let attributionName: string
    let resolvedConnectorId: string | undefined

    if (connector) {
      const isCrossAccount = input.targetRoute.accountId !== actor.accountId
      const opened = this.vault.openSecretForExecution(actor.tenantId, connector.connectorId, {
        expectedOwnerId: actor.ownerId,
        expectedAccountId: actor.accountId,
        allowSharedWorkspace: isCrossAccount,
        ...(isCrossAccount ? { expectedTargetAccountId: input.targetRoute.accountId } : {})
      })

      const delegationOutcome = await this.invokeUpstreamStreaming({
        providerId: opened.record.providerId,
        config: opened.config,
        secret: opened.secret,
        requestId,
        prompt: minimalPrompt,
        isolatedRun: true,
        signal: AbortSignal.timeout(effectiveBudget.timeoutMs)
      })
      outputText = delegationOutcome.text
      assertTextContainsNoSecrets(outputText, opened.sensitiveValues)
      attributionName = opened.record.alias
      resolvedConnectorId = connector.connectorId
    } else {
      // Explicit lab-only synthetic relay (only reachable when allowSyntheticRelay=true & T1/T3)
      attributionName = `${targetBot!.displayName} · ${targetBot!.accountAlias}`
      outputText = `[Synthetic Hub Relay] 已接收共享空间受控委派（最小上下文 ${verdict.trimmedContext.transmittedBytes}B，已隔离原私聊历史与密钥），指令摘要：${minimalPrompt.slice(0, 220)}`
    }

    // Persist final delegation replyText into HubStore so GET /api/hub/v1/delegations & DelegationTraceCard reflect it
    const updatedDelegation =
      this.store.updateDelegationResult(ctx, created.delegation.delegationId, {
        replyText: outputText,
        status: 'completed'
      }) ?? {
        ...created.delegation,
        replyText: outputText,
        status: 'completed' as const
      }

    // Write traceable delegation result back into the origin conversation
    const reply = this.store.postMessage(
      ctx,
      {
        conversationId: input.sourceConversationId,
        text: `[Delegation · ${attributionName}] ${outputText}`,
        metadata: {
          kind: 'delegation_result',
          delegationId: updatedDelegation.delegationId,
          requestId,
          correlationId,
          targetProviderId: input.targetRoute.providerId,
          targetAccountId: input.targetRoute.accountId,
          targetBotId: input.targetRoute.botId,
          ...(resolvedConnectorId ? { connectorId: resolvedConnectorId } : {}),
          transmittedBytes: verdict.trimmedContext.transmittedBytes,
          droppedExcerptCount: verdict.trimmedContext.droppedExcerptCount,
          redactedSecretCount: verdict.trimmedContext.redactedSecretCount,
          auditId: verdict.audit.auditId,
          status: 'completed'
        }
      },
      {
        botAuthor: {
          authorId: targetBotKey,
          authorKind: 'bot',
          authorDisplayName: attributionName,
          authorRoute: input.targetRoute
        }
      }
    )

    const result: ControlledDelegationResult = {
      delegation: updatedDelegation,
      routingReceipt: created.routingReceipt,
      delegationId: updatedDelegation.delegationId,
      requestId,
      correlationId,
      status: 'completed',
      deduplicated: false,
      targetRoute: input.targetRoute,
      responseText: outputText,
      replyMessageId: reply.data.messageId,
      transmittedBytes: verdict.trimmedContext.transmittedBytes,
      droppedExcerptCount: verdict.trimmedContext.droppedExcerptCount,
      redactedSecretCount: verdict.trimmedContext.redactedSecretCount,
      auditId: verdict.audit.auditId
    }

    const completedAtMs = this.now()
    const responseRecord: DelegationResponse = {
      requestId,
      correlationId,
      delegationConversationId: input.sourceConversationId,
      status: 'completed',
      targetBotId: targetBotKey,
      summary: outputText.slice(0, 240),
      rawReply: outputText,
      completedAtMs,
      provenance: {
        attributedToBotId: targetBotKey,
        attributedDisplayName: attributionName,
        attributedPlatformId: input.targetRoute.providerId,
        attributedAccountLabel: input.targetRoute.accountId,
        impersonationForbidden: true,
        verifiedAtMs: completedAtMs
      }
    }
    this.store.recordPersistedDelegationGuardState({
      correlationId,
      nextTrace: verdict.nextTrace,
      nextChainHopCount: verdict.nextChainHopCount,
      scopedIdempotencyKey: verdict.scopedIdempotencyKey,
      idempotencyRecord: {
        requestId,
        payloadFingerprint: verdict.taskFingerprint,
        response: responseRecord,
        cachedResult: result as unknown as Record<string, unknown>
      }
    })
    return result
  }

  private async invokeUpstreamStreaming(params: {
    providerId: HubPlatformId
    config: CloudConnectorNonSecretConfig
    secret: CloudConnectorSecretPayload
    requestId: string
    prompt: string
    history?: GeminiContent[]
    openAiHistory?: Array<{ role: 'user' | 'assistant'; content: string }>
    isolatedRun: boolean
    signal: AbortSignal
    onDelta?: (delta: string, fullText: string) => void
  }): Promise<{ text: string; thought?: string; usage?: GeminiUsage }> {
    if (params.providerId === 'gemini') {
      const baseUrl = params.config.baseUrl || GEMINI_BASE_URL
      await this.verifyOutboundTargetUrl(baseUrl, 'Gemini baseUrl')
      const selectedModel = params.config.model || GEMINI_MODEL
      const cachedModel = params.config.models?.find((m) => m.id === selectedModel)
      const modelSupportsThinking = cachedModel
        ? cachedModel.thinking
        : /^gemini-(2\.5|3[.-]|4[.-])/.test(selectedModel)
      const userTurn = buildGeminiUserContent(params.prompt)
      const contents: GeminiContent[] =
        !params.isolatedRun && params.history && params.history.length > 0
          ? [...params.history, userTurn]
          : [userTurn]
      const outcome = await geminiStreamGenerate({
        endpoint: {
          baseUrl,
          apiKey: params.secret.apiKey!
        },
        model: selectedModel,
        contents,
        systemInstruction: params.config.systemInstruction,
        temperature: params.config.temperature,
        showThinking: params.config.showThinking,
        thinkingLevel: params.config.thinkingLevel,
        modelSupportsThinking,
        enableSearchGrounding: params.config.enableSearchGrounding,
        isolatedRun: params.isolatedRun,
        requestId: params.requestId,
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        onProgress: ({ delta, text }) => params.onDelta?.(delta, text)
      })
      return {
        text: outcome.text,
        ...(outcome.thought ? { thought: outcome.thought } : {}),
        ...(outcome.usage ? { usage: outcome.usage } : {})
      }
    }

    if (params.providerId === 'qwen') {
      const endpointUrl =
        params.config.loopbackEndpointOverride ||
        (params.config.region === 'intl'
          ? 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions'
          : 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions')
      await this.verifyOutboundTargetUrl(endpointUrl, 'Qwen endpoint')
      const messages: QwenChatTurn[] = [
        ...(!params.isolatedRun && params.config.systemInstruction
          ? [{ role: 'system' as const, content: params.config.systemInstruction }]
          : []),
        ...(!params.isolatedRun && params.openAiHistory ? params.openAiHistory : []),
        { role: 'user' as const, content: params.prompt }
      ]
      const outcome = await qwenStreamChat({
        endpoint: {
          region: params.config.region || 'cn',
          apiKey: params.secret.apiKey!,
          loopbackEndpointOverride: params.config.loopbackEndpointOverride
        },
        model: params.config.model || QWEN_MODEL,
        messages,
        temperature: params.config.temperature,
        isolatedRun: params.isolatedRun,
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        onProgress: ({ delta, text }) => params.onDelta?.(delta, text)
      })
      return { text: outcome.text }
    }

    if (params.providerId === 'doubao') {
      const endpointUrl =
        params.config.loopbackEndpointOverride ||
        'https://ark.cn-beijing.volces.com/api/v3/chat/completions'
      await this.verifyOutboundTargetUrl(endpointUrl, 'Doubao endpoint')
      const messages: DoubaoChatTurn[] = [
        ...(!params.isolatedRun && params.config.systemInstruction
          ? [{ role: 'system' as const, content: params.config.systemInstruction }]
          : []),
        ...(!params.isolatedRun && params.openAiHistory ? params.openAiHistory : []),
        { role: 'user' as const, content: params.prompt }
      ]
      const outcome = await doubaoStreamChat({
        endpoint: {
          apiKey: params.secret.apiKey!,
          loopbackEndpointOverride: params.config.loopbackEndpointOverride
        },
        model: params.config.model || DOUBAO_MODEL,
        messages,
        temperature: params.config.temperature,
        isolatedRun: params.isolatedRun,
        signal: params.signal,
        fetchImpl: this.fetchImpl,
        onProgress: ({ delta, text }) => params.onDelta?.(delta, text)
      })
      return { text: outcome.text }
    }

    if (params.providerId === 'hermes') {
      await this.verifyOutboundTargetUrl(params.config.gatewayUrl || '', 'Hermes gatewayUrl')
      return {
        text: await this.streamHermesGateway(
          params.config,
          params.secret,
          params.prompt,
          params.signal,
          params.onDelta
        )
      }
    }

    if (params.providerId === 'ds-bot') {
      await this.verifyOutboundTargetUrl(params.config.gatewayUrl || '', 'DS-Bot gatewayUrl')
      return {
        text: await this.streamDsBotGateway(
          params.config,
          params.secret,
          params.prompt,
          params.signal,
          params.onDelta
        )
      }
    }

    throw new CloudConnectorError('LOCAL_NODE_ONLY', `Unsupported cloud provider: ${params.providerId}`, 403)
  }

  private async probeHermesGateway(
    config: CloudConnectorNonSecretConfig,
    secret: CloudConnectorSecretPayload,
    signal: AbortSignal
  ): Promise<void> {
    const base = (config.gatewayUrl ?? '').replace(/\/+$/, '')
    const response = await this.fetchImpl(`${base}/health`, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${secret.token!}`
      }
    })
    await response.body?.cancel().catch(() => undefined)
    if (!response.ok) {
      throw new Error(`Hermes HTTP ${response.status}`)
    }
  }

  private async streamHermesGateway(
    config: CloudConnectorNonSecretConfig,
    secret: CloudConnectorSecretPayload,
    prompt: string,
    signal: AbortSignal,
    onDelta?: (delta: string, fullText: string) => void
  ): Promise<string> {
    const base = (config.gatewayUrl ?? '').replace(/\/+$/, '')
    const response = await this.fetchImpl(`${base}/v1/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        Accept: 'text/event-stream, application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secret.token!}`
      },
      body: JSON.stringify({
        model: config.model || 'hermes-agent',
        messages: [{ role: 'user', content: prompt }],
        stream: true
      })
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`Hermes HTTP ${response.status}`)
    }
    return this.consumePrivateGatewayStream(response, signal, onDelta)
  }

  private async probeDsBotGateway(
    config: CloudConnectorNonSecretConfig,
    secret: CloudConnectorSecretPayload,
    signal: AbortSignal
  ): Promise<void> {
    const base = (config.gatewayUrl ?? '').replace(/\/+$/, '')
    if (config.transportMode === 'mcp') {
      const response = await this.fetchImpl(base, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secret.token!}`
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: randomUUID(),
          method: 'tools/list',
          params: {}
        })
      })
      await response.body?.cancel().catch(() => undefined)
      if (!response.ok) throw new Error(`DS-Bot HTTP ${response.status}`)
      return
    }
    const response = await this.fetchImpl(`${base}/api/bot`, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${secret.token!}`
      }
    })
    await response.body?.cancel().catch(() => undefined)
    if (!response.ok) throw new Error(`DS-Bot HTTP ${response.status}`)
  }

  private async streamDsBotGateway(
    config: CloudConnectorNonSecretConfig,
    secret: CloudConnectorSecretPayload,
    prompt: string,
    signal: AbortSignal,
    onDelta?: (delta: string, fullText: string) => void
  ): Promise<string> {
    const base = (config.gatewayUrl ?? '').replace(/\/+$/, '')
    const isMcp = config.transportMode === 'mcp'
    const url = isMcp ? base : `${base}/api/bot`
    const payload = isMcp
      ? {
          jsonrpc: '2.0',
          id: randomUUID(),
          method: 'tools/call',
          params: {
            name: 'send_message',
            arguments: {
              ...(config.agentId ? { agent_id: config.agentId } : {}),
              text: prompt
            }
          }
        }
      : {
          ...(config.agentId ? { agentId: config.agentId } : {}),
          text: prompt,
          stream: true
        }

    const response = await this.fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        Accept: 'text/event-stream, application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secret.token!}`
      },
      body: JSON.stringify(payload)
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`DS-Bot HTTP ${response.status}`)
    }
    return this.consumePrivateGatewayStream(response, signal, onDelta)
  }

  private async consumePrivateGatewayStream(
    response: Response,
    signal: AbortSignal,
    onDelta?: (delta: string, fullText: string) => void
  ): Promise<string> {
    const contentType = response.headers.get('content-type') || ''
    if (!contentType.includes('text/event-stream')) {
      const raw = await readBoundedText(response, MAX_T3_RESPONSE_BYTES, signal)
      const parsed = JSON.parse(raw) as {
        text?: string
        reply?: string
        choices?: Array<{ message?: { content?: string } }>
        result?: { content?: Array<{ text?: string }>; text?: string }
      }
      const text =
        parsed.text ??
        parsed.reply ??
        parsed.choices?.[0]?.message?.content ??
        parsed.result?.text ??
        parsed.result?.content?.map((c) => c.text ?? '').join('') ??
        ''
      if (!text.trim()) throw new Error('Private gateway returned an empty reply')
      onDelta?.(text, text)
      return text
    }

    if (!response.body) throw new Error('Private gateway returned an empty stream')
    const reader = response.body.getReader()
    const cancel = () => {
      void reader.cancel().catch(() => undefined)
    }
    signal.addEventListener('abort', cancel, { once: true })
    const parser = new SseParser()
    const decoder = new TextDecoder()
    let totalBytes = 0
    let text = ''
    let done = false

    const applyFrame = (data: string): void => {
      const trimmed = data.trim()
      if (!trimmed) return
      if (trimmed === '[DONE]') {
        done = true
        return
      }
      const parsed = JSON.parse(trimmed) as {
        delta?: string
        text?: string
        choices?: Array<{ delta?: { content?: string } }>
      }
      const piece = parsed.choices?.[0]?.delta?.content ?? parsed.delta ?? parsed.text ?? ''
      if (piece) {
        text += piece
        onDelta?.(piece, text)
      }
    }

    try {
      while (!done) {
        signal.throwIfAborted()
        const chunk = await reader.read()
        if (chunk.done) break
        totalBytes += chunk.value.byteLength
        if (totalBytes > MAX_T3_RESPONSE_BYTES) {
          throw new CloudConnectorError('UPSTREAM_ERROR', 'Private gateway stream exceeded 2 MiB limit', 502)
        }
        for (const frame of parser.frames(decoder.decode(chunk.value, { stream: true }))) {
          applyFrame(frame.data)
          if (done) break
        }
      }
      if (!done) {
        for (const frame of [...parser.feed(decoder.decode()), ...parser.flush()]) {
          applyFrame(frame.data)
          if (done) break
        }
      }
      signal.throwIfAborted()
    } finally {
      signal.removeEventListener('abort', cancel)
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }

    if (!text.trim()) throw new Error('Private gateway stream returned no text')
    return text
  }
}

// ---------------------------------------------------------------------------
// Composable HTTP Route Handler & Zero-Conflict CloudConnectorGatewayServer
// ---------------------------------------------------------------------------

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(JSON.stringify(body))
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > MAX_BODY_BYTES) {
        reject(new CloudConnectorError('INVALID_INPUT', 'Request body exceeds 1 MiB limit', 413))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new CloudConnectorError('INVALID_INPUT', 'JSON body must be an object', 400))
          return
        }
        resolve(parsed as Record<string, unknown>)
      } catch {
        reject(new CloudConnectorError('INVALID_INPUT', 'Malformed JSON body', 400))
      }
    })
    req.on('error', (err) => reject(err))
  })
}

function parseBearerToken(req: IncomingMessage): string {
  const header = req.headers['authorization']
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
  }
  return header.slice(7).trim()
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new CloudConnectorError('INVALID_INPUT', 'Malformed URL path segment', 400)
  }
}

export interface CloudConnectorRouteHandlerOptions {
  store: HubStore
  runtime: CloudConnectorRuntime
  autonomousDelegation?: AutonomousDelegationToolsEngine
  requireReplayHeaders?: boolean
  now?: () => number
}

export type ComposableHubRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
) => Promise<boolean>

/**
 * Pure composable HTTP route handler for all RHEA-653 cloud connector,
 * run execution/cancellation, chunk retrieval, human approval decisions,
 * and controlled delegation routes.
 * Returns `true` if handled, `false` to fall through to the wrapped Hub server.
 */
export function createCloudConnectorRouteHandler(
  options: CloudConnectorRouteHandlerOptions
): ComposableHubRouteHandler {
  const { store, runtime } = options
  if (options.autonomousDelegation) {
    runtime.attachAutonomousDelegation(options.autonomousDelegation)
  }
  const requireReplay = options.requireReplayHeaders ?? false

  const authenticate = (req: IncomingMessage, scope: DeviceScope): { device: DeviceGrantView; ctx: RequestContext } => {
    const token = parseBearerToken(req)
    const device = store.authenticateDeviceToken(token, scope)
    return {
      device,
      ctx: {
        tenantId: device.tenantId,
        accountId: device.accountId,
        actorId: device.ownerId,
        deviceId: device.deviceId,
        peerId: device.boundPeerId
      }
    }
  }

  const enforceReplay = (req: IncomingMessage, ctx: RequestContext): void => {
    const tsRaw = req.headers['x-hub-timestamp']
    const nonce = req.headers['x-hub-nonce']
    const seqRaw = req.headers['x-hub-client-seq']
    const hasAnyReplayHeader = tsRaw !== undefined || nonce !== undefined || seqRaw !== undefined
    if (!requireReplay && !hasAnyReplayHeader) return
    if (typeof tsRaw !== 'string' || typeof nonce !== 'string') {
      throw new HubError('REPLAY_DETECTED', 'Missing replay protection headers', 401)
    }
    const tsMs = Number(tsRaw)
    let clientSeq: number | undefined
    if (seqRaw !== undefined) {
      if (typeof seqRaw !== 'string' || !/^\d+$/.test(seqRaw.trim())) {
        throw new HubError('REPLAY_DETECTED', 'Invalid X-Hub-Client-Seq header', 401)
      }
      clientSeq = Number(seqRaw.trim())
    }
    store.verifyHttpReplayProtection(ctx, {
      scopeKey: `conn:${ctx.deviceId}`,
      timestampMs: tsMs,
      nonce: nonce.trim(),
      ...(clientSeq !== undefined ? { clientSeq } : {})
    })
  }

  return async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    const method = (req.method ?? 'GET').toUpperCase()
    const pathname = url.pathname

    // 1. GET /api/hub/v1/connectors/catalog
    if (method === 'GET' && pathname === '/api/hub/v1/connectors/catalog') {
      authenticate(req, 'sync:read')
      sendJson(res, 200, {
        ok: true,
        hubId: runtime.vault.hubId,
        platforms: listConnectorCatalog()
      })
      return true
    }

    // 2. GET /api/hub/v1/connectors
    if (method === 'GET' && pathname === '/api/hub/v1/connectors') {
      const { ctx } = authenticate(req, 'sync:read')
      const includeRevoked = url.searchParams.get('includeRevoked') === 'true'
      const connectors = runtime.listConnectors(ctx, includeRevoked)
      sendJson(res, 200, { ok: true, connectors })
      return true
    }

    // 3. POST /api/hub/v1/connectors (idempotent enrollment + automatic DM conversation creation)
    if (method === 'POST' && pathname === '/api/hub/v1/connectors') {
      const { ctx } = authenticate(req, 'sync:write')
      enforceReplay(req, ctx)
      const body = await readJsonBody(req)
      const headerIdem =
        typeof req.headers['idempotency-key'] === 'string' && req.headers['idempotency-key'].trim()
          ? req.headers['idempotency-key'].trim()
          : undefined
      const enrollInput = body as unknown as EnrollConnectorInput
      const { connector, conversationId } = runtime.enrollConnectorWithConversation(ctx, {
        ...enrollInput,
        ...(headerIdem && !enrollInput.idempotencyKey ? { idempotencyKey: headerIdem } : {})
      })
      sendJson(res, 201, {
        ok: true,
        connector,
        ...(conversationId ? { conversationId } : {})
      })
      return true
    }

    // 3b. POST /api/hub/v1/connectors/:provider/models (live model discovery for gemini / qwen / doubao)
    const providerModelsMatch = /^\/api\/hub\/v1\/connectors\/(gemini|qwen|doubao)\/models$/.exec(
      pathname
    )
    if (method === 'POST' && providerModelsMatch) {
      const { ctx } = authenticate(req, 'sync:write')
      enforceReplay(req, ctx)
      const body = await readJsonBody(req)
      const result = await runtime.fetchGeminiModels(ctx, {
        ...(body as unknown as FetchGeminiModelsInput),
        providerId: providerModelsMatch[1] as 'gemini' | 'qwen' | 'doubao'
      })
      sendJson(res, 200, { ok: true, ...result })
      return true
    }

    // 3c. POST /api/hub/v1/connectors/:id/models (live model discovery bound to saved connector)
    const modelsMatch = /^\/api\/hub\/v1\/connectors\/([^/]+)\/models$/.exec(pathname)
    if (method === 'POST' && modelsMatch) {
      const { ctx } = authenticate(req, 'sync:write')
      enforceReplay(req, ctx)
      const connectorId = decodeSegment(modelsMatch[1]!)
      const body = await readJsonBody(req)
      const result = await runtime.fetchGeminiModels(ctx, {
        ...(body as unknown as FetchGeminiModelsInput),
        connectorId
      })
      sendJson(res, 200, { ok: true, ...result })
      return true
    }

    // 3d. PATCH /api/hub/v1/connectors/:id/config (update non-secret config while preserving sealed key)
    const configMatch = /^\/api\/hub\/v1\/connectors\/([^/]+)\/config$/.exec(pathname)
    if (method === 'PATCH' && configMatch) {
      const { ctx } = authenticate(req, 'sync:write')
      enforceReplay(req, ctx)
      const connectorId = decodeSegment(configMatch[1]!)
      const body = await readJsonBody(req)
      const connector = runtime.updateConnectorConfig(
        ctx,
        connectorId,
        body as unknown as UpdateConnectorConfigInput
      )
      sendJson(res, 200, { ok: true, connector })
      return true
    }

    // 4. POST /api/hub/v1/connectors/:id/test
    const testMatch = /^\/api\/hub\/v1\/connectors\/([^/]+)\/test$/.exec(pathname)
    if (method === 'POST' && testMatch) {
      const { ctx } = authenticate(req, 'sync:write')
      enforceReplay(req, ctx)
      const connectorId = decodeSegment(testMatch[1]!)
      const result = await runtime.testConnector(ctx, connectorId)
      sendJson(res, 200, result)
      return true
    }

    // 5. GET /api/hub/v1/connectors/:id
    const singleConnectorMatch = /^\/api\/hub\/v1\/connectors\/([^/]+)$/.exec(pathname)
    if (method === 'GET' && singleConnectorMatch) {
      const { ctx } = authenticate(req, 'sync:read')
      const connectorId = decodeSegment(singleConnectorMatch[1]!)
      const connector = runtime.getConnector(ctx, connectorId)
      sendJson(res, 200, { ok: true, connector })
      return true
    }

    // 6. DELETE /api/hub/v1/connectors/:id
    if (method === 'DELETE' && singleConnectorMatch) {
      const { ctx } = authenticate(req, 'device:manage')
      enforceReplay(req, ctx)
      const connectorId = decodeSegment(singleConnectorMatch[1]!)
      const connector = runtime.revokeConnector(ctx, connectorId)
      sendJson(res, 200, { ok: true, revoked: true, connector })
      return true
    }

    // 7. POST /api/hub/v1/connector-runs (execute / cancel)
    if (method === 'POST' && pathname === '/api/hub/v1/connector-runs') {
      const { ctx } = authenticate(req, 'sync:write')
      enforceReplay(req, ctx)
      const body = await readJsonBody(req)
      const action = String(body['action'] ?? 'execute')
      if (action === 'cancel') {
        const result = runtime.cancelRun(ctx, {
          requestId: String(body['requestId'] ?? ''),
          connectorId: typeof body['connectorId'] === 'string' ? body['connectorId'] : undefined,
          conversationId: typeof body['conversationId'] === 'string' ? body['conversationId'] : undefined
        })
        sendJson(res, 202, { ok: true, ...result })
        return true
      }
      if (action !== 'execute') {
        throw new CloudConnectorError('INVALID_INPUT', `Unsupported run action: ${action}`, 400)
      }
      const result = await runtime.executeConnectorRun(ctx, {
        connectorId: typeof body['connectorId'] === 'string' ? body['connectorId'] : undefined,
        providerId: String(body['providerId'] ?? '') as HubPlatformId,
        accountId: typeof body['accountId'] === 'string' ? body['accountId'] : (ctx.accountId || ctx.actorId),
        botId: String(body['botId'] ?? ''),
        conversationId: String(body['conversationId'] ?? ''),
        requestId: typeof body['requestId'] === 'string' ? body['requestId'] : undefined,
        messageId: typeof body['messageId'] === 'string' ? body['messageId'] : undefined,
        replyToMessageId:
          typeof body['replyToMessageId'] === 'string' ? body['replyToMessageId'] : undefined,
        prompt: String(body['prompt'] ?? body['text'] ?? ''),
        isolatedRun: body['isolatedRun'] === true,
        callerRoute: body['callerRoute'] as BotRouteTuple | undefined
      })
      sendJson(res, result.state === 'cancelled' ? 200 : 202, { ok: true, ...result })
      return true
    }

    // 8. GET /api/hub/v1/connector-runs/:requestId/chunks/:chunkId
    const chunkMatch = /^\/api\/hub\/v1\/connector-runs\/([^/]+)\/chunks\/([^/]+)$/.exec(pathname)
    if (method === 'GET' && chunkMatch) {
      const { ctx } = authenticate(req, 'sync:read')
      const requestId = decodeSegment(chunkMatch[1]!)
      const chunkId = decodeSegment(chunkMatch[2]!)
      const chunk = runtime.getChunk(ctx, requestId, chunkId)
      sendJson(res, 200, { ok: true, chunk })
      return true
    }

    // 9. GET /api/hub/v1/execution-nodes/check?providerId=...
    if (method === 'GET' && pathname === '/api/hub/v1/execution-nodes/check') {
      const { ctx } = authenticate(req, 'sync:read')
      const providerId = url.searchParams.get('providerId')?.trim() as HubPlatformId | undefined
      if (!providerId || !getCatalogEntry(providerId)) {
        throw new CloudConnectorError('INVALID_INPUT', 'Valid providerId query parameter is required', 400)
      }
      const targetBotKey = url.searchParams.get('botKey')?.trim() || undefined
      const availability = runtime.checkDesktopExecutionNode(ctx, providerId, targetBotKey)
      sendJson(res, availability.online ? 200 : 503, {
        ok: availability.online,
        code: availability.online ? 'OK' : 'EXECUTION_NODE_OFFLINE',
        ...availability
      })
      return true
    }

    // 10. POST /api/hub/v1/approvals/:id/decide (authenticated human approval decision)
    const approvalMatch = /^\/api\/hub\/v1\/approvals\/([^/]+)\/decide$/.exec(pathname)
    if (method === 'POST' && approvalMatch) {
      const { device, ctx } = authenticate(req, 'sync:write')
      enforceReplay(req, ctx)
      if (!device.ownerId || device.ownerId.startsWith('bot:') || device.ownerId.startsWith('service:')) {
        throw new CloudConnectorError(
          'FORBIDDEN',
          'Only an authenticated human session may decide delegation approvals',
          403
        )
      }
      const approvalId = decodeSegment(approvalMatch[1]!)
      const body = await readJsonBody(req)
      const decision = body['decision']
      if (decision !== 'approved' && decision !== 'rejected') {
        throw new CloudConnectorError(
          'INVALID_INPUT',
          'decision must be "approved" or "rejected"',
          400
        )
      }
      const approval = store.decideDelegationApprovalTicket(ctx, approvalId, decision)
      sendJson(res, 200, { ok: true, approval })
      return true
    }

    // 11. POST /api/hub/v1/delegations (controlled cross-bot delegation loop)
    if (method === 'POST' && pathname === '/api/hub/v1/delegations') {
      const { ctx } = authenticate(req, 'sync:write')
      enforceReplay(req, ctx)
      const body = await readJsonBody(req)
      const idempotencyHeader =
        typeof req.headers['idempotency-key'] === 'string' && req.headers['idempotency-key'].trim()
          ? req.headers['idempotency-key'].trim()
          : undefined
      const result = await runtime.executeControlledDelegation(ctx, {
        sourceConversationId: String(body['sourceConversationId'] ?? ''),
        targetRoute: body['targetRoute'] as BotRouteTuple,
        callerRoute: body['callerRoute'] as BotRouteTuple | undefined,
        instruction: String(body['instruction'] ?? ''),
        requestId: typeof body['requestId'] === 'string' ? body['requestId'] : idempotencyHeader,
        correlationId: typeof body['correlationId'] === 'string' ? body['correlationId'] : undefined,
        excerpts: Array.isArray(body['excerpts'])
          ? (body['excerpts'] as DelegationContextExcerpt[])
          : undefined,
        authorizedExcerptIds: Array.isArray(body['authorizedExcerptIds'])
          ? (body['authorizedExcerptIds'] as string[])
          : undefined,
        authorizedArtifactIds: Array.isArray(body['authorizedArtifactIds'])
          ? (body['authorizedArtifactIds'] as string[])
          : undefined,
        budget:
          body['budget'] && typeof body['budget'] === 'object'
            ? (body['budget'] as Partial<DelegationBudget>)
            : undefined,
        trace: Array.isArray(body['trace']) ? (body['trace'] as DelegationTraceHop[]) : undefined,
        allowPrimaryThreadPollution: body['allowPrimaryThreadPollution'] === true,
        approvalId: typeof body['approvalId'] === 'string' ? body['approvalId'] : undefined,
        idempotencyKey: idempotencyHeader
      })
      sendJson(res, result.deduplicated ? 200 : 201, { ok: true, ...result })
      return true
    }

    // 12. Autonomous Friend Discovery & Parallel Collaboration Tool Routes (RHEA-656 + RHEA-660)
    const autonomous = options.autonomousDelegation
    if (autonomous) {
      if (method === 'GET' && pathname === '/api/hub/v1/friends/discover') {
        const { ctx } = authenticate(req, 'sync:read')
        const rawCallerProvider = url.searchParams.get('callerProviderId')?.trim() || 'dot'
        if (!Object.hasOwn(tiers, rawCallerProvider)) {
          throw new HubError('INVALID_INPUT', `Unsupported callerProviderId: ${rawCallerProvider}`, 400)
        }
        const rawFilterProvider = url.searchParams.get('providerId')?.trim() || undefined
        if (rawFilterProvider && !Object.hasOwn(tiers, rawFilterProvider)) {
          throw new HubError('INVALID_INPUT', `Unsupported providerId filter: ${rawFilterProvider}`, 400)
        }
        const callerBotId = url.searchParams.get('callerBotId')?.trim() || ctx.actorId
        const callerRoute: BotRouteTuple = {
          hubId: runtime.vault.hubId,
          providerId: rawCallerProvider as HubPlatformId,
          accountId: ctx.accountId ?? ctx.actorId,
          botId: callerBotId
        }
        const rawCapability = url.searchParams.get('capability')?.trim() || undefined
        const discovered = autonomous.discoverFriends(ctx, callerRoute, {
          query: url.searchParams.get('query') ?? undefined,
          providerId: rawFilterProvider as HubPlatformId | undefined,
          capability: rawCapability as Parameters<AutonomousDelegationToolsEngine['discoverFriends']>[2] extends infer T
            ? T extends { capability?: infer C }
              ? C
              : never
            : never,
          onlyOnline: url.searchParams.get('onlyOnline') === 'true',
          onlyDelegatable: url.searchParams.get('onlyDelegatable') === 'true'
        })
        sendJson(res, 200, { ok: true, ...discovered })
        return true
      }

      if (method === 'POST' && pathname === '/api/hub/v1/friends/delegate-parallel') {
        const { ctx } = authenticate(req, 'sync:write')
        enforceReplay(req, ctx)
        const body = await readJsonBody(req)
        const snapshot = await autonomous.delegateParallel(
          ctx,
          body as unknown as DelegateParallelToolInput,
          { verifiedHumanTurnTrigger: true }
        )
        sendJson(res, 201, { ok: true, batch: snapshot })
        return true
      }

      const batchStatusMatch = /^\/api\/hub\/v1\/friends\/batches\/([^/]+)$/.exec(pathname)
      if (method === 'GET' && batchStatusMatch) {
        const { ctx } = authenticate(req, 'sync:read')
        const batchId = decodeURIComponent(batchStatusMatch[1]!)
        const snapshot = autonomous.getBatchStatus(ctx, batchId)
        sendJson(res, 200, { ok: true, batch: snapshot })
        return true
      }

      const taskRetryMatch = /^\/api\/hub\/v1\/friends\/batches\/([^/]+)\/tasks\/([^/]+)\/retry$/.exec(pathname)
      if (method === 'POST' && taskRetryMatch) {
        const { ctx } = authenticate(req, 'sync:write')
        enforceReplay(req, ctx)
        const body = await readJsonBody(req)
        const snapshot = await autonomous.retryTask(ctx, {
          ...(body as unknown as Omit<RetryParallelTaskInput, 'batchId' | 'taskId'>),
          batchId: decodeURIComponent(taskRetryMatch[1]!),
          taskId: decodeURIComponent(taskRetryMatch[2]!)
        })
        sendJson(res, 200, { ok: true, batch: snapshot })
        return true
      }

      const taskCancelMatch = /^\/api\/hub\/v1\/friends\/batches\/([^/]+)\/tasks\/([^/]+)\/cancel$/.exec(pathname)
      if (method === 'POST' && taskCancelMatch) {
        const { ctx } = authenticate(req, 'sync:write')
        enforceReplay(req, ctx)
        const body = await readJsonBody(req)
        const snapshot = autonomous.cancelTask(ctx, {
          ...(body as unknown as Omit<CancelParallelTaskInput, 'batchId' | 'taskId'>),
          batchId: decodeURIComponent(taskCancelMatch[1]!),
          taskId: decodeURIComponent(taskCancelMatch[2]!)
        })
        sendJson(res, 200, { ok: true, batch: snapshot })
        return true
      }

      const batchCancelMatch = /^\/api\/hub\/v1\/friends\/batches\/([^/]+)\/cancel$/.exec(pathname)
      if (method === 'POST' && batchCancelMatch) {
        const { ctx } = authenticate(req, 'sync:write')
        enforceReplay(req, ctx)
        const body = await readJsonBody(req)
        const snapshot = autonomous.cancelBatch(ctx, {
          ...(body as unknown as Omit<CancelParallelBatchInput, 'batchId'>),
          batchId: decodeURIComponent(batchCancelMatch[1]!)
        })
        sendJson(res, 200, { ok: true, batch: snapshot })
        return true
      }

      // 12b. Single-entry Friend Relationship & Isolation Policy + Autonomous Friend-DM Route (RHEA-668)
      if (method === 'GET' && pathname === '/api/hub/v1/friends/relationships') {
        const { ctx } = authenticate(req, 'sync:read')
        const rawCallerProvider = url.searchParams.get('callerProviderId')?.trim() || 'gemini'
        if (!Object.hasOwn(tiers, rawCallerProvider)) {
          throw new HubError('INVALID_INPUT', `Unsupported callerProviderId: ${rawCallerProvider}`, 400)
        }
        const callerBotId = url.searchParams.get('callerBotId')?.trim() || ctx.actorId
        const callerRoute: BotRouteTuple = {
          hubId: runtime.vault.hubId,
          providerId: rawCallerProvider as HubPlatformId,
          accountId: ctx.accountId ?? ctx.actorId,
          botId: callerBotId
        }
        const relationships = autonomous.listFriendRelationships(ctx, callerRoute)
        sendJson(res, 200, { ok: true, callerRoute, relationships })
        return true
      }

      if (method === 'PATCH' && pathname === '/api/hub/v1/friends/relationships') {
        const { ctx } = authenticate(req, 'sync:write')
        enforceReplay(req, ctx)
        const body = await readJsonBody(req)
        const callerRoute = body['callerRoute'] as BotRouteTuple | undefined
        const targetRoute = body['targetRoute'] as BotRouteTuple | undefined
        if (!callerRoute || !targetRoute || typeof body['isolated'] !== 'boolean') {
          throw new CloudConnectorError(
            'INVALID_INPUT',
            'callerRoute, targetRoute, and boolean isolated are required',
            400
          )
        }
        const updated = autonomous.setFriendPairIsolation(ctx, {
          callerRoute,
          targetRoute,
          isolated: body['isolated']
        })
        sendJson(res, 200, { ok: true, ...updated })
        return true
      }

      if (method === 'POST' && pathname === '/api/hub/v1/friends/autonomous-dm') {
        const { ctx } = authenticate(req, 'sync:write')
        enforceReplay(req, ctx)
        const body = await readJsonBody(req)
        const callerRoute = body['callerRoute'] as BotRouteTuple | undefined
        const sourceConversationId = String(body['sourceConversationId'] ?? '').trim()
        const userPrompt = String(body['userPrompt'] ?? body['prompt'] ?? '')
        if (!callerRoute || !sourceConversationId || !userPrompt.trim()) {
          throw new CloudConnectorError(
            'INVALID_INPUT',
            'callerRoute, sourceConversationId, and userPrompt are required',
            400
          )
        }
        const result = await executeAutonomousFriendDmTurn(autonomous, ctx, {
          sourceConversationId,
          sourceMessageId: typeof body['sourceMessageId'] === 'string' ? body['sourceMessageId'] : undefined,
          callerRoute,
          callerDisplayName: typeof body['callerDisplayName'] === 'string' ? body['callerDisplayName'] : undefined,
          userPrompt,
          explicitTargetRoutes: Array.isArray(body['explicitTargetRoutes'])
            ? (body['explicitTargetRoutes'] as BotRouteTuple[])
            : undefined,
          trace: Array.isArray(body['trace']) ? (body['trace'] as DelegationTraceHop[]) : undefined,
          defaultTimeoutMs: typeof body['defaultTimeoutMs'] === 'number' ? body['defaultTimeoutMs'] : undefined,
          maxRetries: typeof body['maxRetries'] === 'number' ? body['maxRetries'] : undefined,
          postRawBatchSummaryMessage: body['postRawBatchSummaryMessage'] !== false,
          verifiedHumanTurnTrigger: true
        })
        sendJson(res, result.triggered ? 201 : 200, { ok: true, ...result })
        return true
      }
    }

    // 13. Incremental Context Preview, Traceable RoomMemory & Offline Replay Routes (RHEA-668 Item #3)
    const contextPreviewMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/context-preview$/.exec(pathname)
    if (method === 'GET' && contextPreviewMatch) {
      const { ctx } = authenticate(req, 'sync:read')
      const conversationId = decodeSegment(contextPreviewMatch[1]!)
      const botKey = url.searchParams.get('botKey')?.trim() || ''
      const providerId = (url.searchParams.get('providerId')?.trim() || 'gemini') as HubPlatformId
      if (!botKey || !Object.hasOwn(tiers, providerId)) {
        throw new CloudConnectorError('INVALID_INPUT', 'Valid botKey and providerId query params are required', 400)
      }
      const botDisplayName = url.searchParams.get('botDisplayName')?.trim() || botKey
      const compiled = runtime.contextGovernance.compileTurnForBot(ctx, {
        conversationId,
        botRouteKey: botKey,
        botDisplayName,
        providerId
      })
      sendJson(res, 200, {
        ok: true,
        conversationId,
        botRouteKey: botKey,
        providerId,
        report: compiled.report,
        roomMemory: compiled.roomMemory,
        ...(compiled.pendingRecovery ? { pendingRecovery: compiled.pendingRecovery } : {})
      })
      return true
    }

    const memoryMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/memory$/.exec(pathname)
    if (method === 'GET' && memoryMatch) {
      const { ctx } = authenticate(req, 'sync:read')
      const conversationId = decodeSegment(memoryMatch[1]!)
      const memory = runtime.contextGovernance.syncRoomMemory(ctx, conversationId)
      sendJson(res, 200, { ok: true, memory })
      return true
    }
    if (method === 'PATCH' && memoryMatch) {
      const { ctx } = authenticate(req, 'sync:write')
      enforceReplay(req, ctx)
      const conversationId = decodeSegment(memoryMatch[1]!)
      const body = await readJsonBody(req)
      const memory = runtime.contextGovernance.correctRoomMemory(
        ctx,
        conversationId,
        body as unknown as CorrectRoomMemoryInput
      )
      sendJson(res, 200, { ok: true, memory })
      return true
    }

    const offlineReplayMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/offline-replay$/.exec(pathname)
    if (method === 'POST' && offlineReplayMatch) {
      const { ctx } = authenticate(req, 'sync:write')
      enforceReplay(req, ctx)
      const conversationId = decodeSegment(offlineReplayMatch[1]!)
      const body = await readJsonBody(req)
      const items = Array.isArray(body['items']) ? (body['items'] as OfflineQueueReplayItem[]) : null
      if (!items) {
        throw new CloudConnectorError('INVALID_INPUT', 'items array is required for offline replay', 400)
      }
      const result = store.replayOfflineQueue(ctx, conversationId, items)
      sendJson(res, 200, { ok: true, ...result })
      return true
    }

    // 14. Official Session Bidirectional Adapter Contract Metadata (Honest Pending-Auth Boundary)
    if (method === 'GET' && pathname === '/api/hub/v1/adapters/bidirectional-contracts') {
      authenticate(req, 'sync:read')
      sendJson(res, 200, {
        ok: true,
        simulatedOnly: true,
        realLoginStatus: 'pending_user_authorization',
        honestNotice: HONEST_SIMULATION_NOTICE,
        codexAppServerReference: {
          docsUrl: CODEX_APP_SERVER_DOCS_URL,
          windowsWslIssueUrl: CODEX_WINDOWS_WSL_REFRESH_ISSUE_URL,
          platformInferenceGuard: CODEX_PLATFORM_INFERENCE_GUARD,
          realAuthorizedBlankMacThreadVerified: false
        },
        contracts: OFFICIAL_SESSION_ADAPTER_CONTRACTS
      })
      return true
    }

    return false
  }
}

export interface UpstreamHubTarget {
  readonly port?: number | null
  start(): Promise<{ host: string; port: number; baseUrl: string; wsUrl: string }>
  stop(): Promise<void>
}

export interface CloudConnectorGatewayServerOptions {
  store: HubStore
  runtime: CloudConnectorRuntime
  autonomousDelegation?: AutonomousDelegationToolsEngine
  /** Underlying `StandaloneHubServer` or `UserAuthGatewayServer` to wrap without modifying it. */
  upstreamHub: UpstreamHubTarget
  host?: string
  port?: number
  tls?: HubTlsConfig
  allowedOrigins?: readonly string[]
  requireReplayHeaders?: boolean
  now?: () => number
  preAuthRateLimit?: { maxRequests: number; windowMs: number }
}

/**
 * Zero-conflict HTTP/HTTPS + RFC 6455 WS/WSS gateway wrapper mounting all
 * Trust Zone 2B cloud connector & controlled delegation routes in front of
 * `UserAuthGatewayServer` or `StandaloneHubServer` WITHOUT touching `httpServer.ts`
 * or `userAuth.ts`.
 */
export class CloudConnectorGatewayServer {
  private readonly upstreamHub: UpstreamHubTarget
  private readonly host: string
  private readonly requestedPort: number
  private readonly tls?: HubTlsConfig
  private readonly allowedOrigins: readonly string[]
  private readonly routeHandler: ComposableHubRouteHandler
  private readonly preAuthRateLimiter: RateLimiter
  private readonly openUpgradeSockets = new Set<Duplex>()

  private server: HttpServer | HttpsServer | null = null
  private listeningPort: number | null = null
  private upstreamPort: number | null = null

  constructor(options: CloudConnectorGatewayServerOptions) {
    this.upstreamHub = options.upstreamHub
    this.host = options.host ?? '127.0.0.1'
    this.requestedPort = options.port ?? 0
    this.tls = options.tls
    this.allowedOrigins = options.allowedOrigins ?? []
    const now = options.now ?? (() => Date.now())
    this.preAuthRateLimiter = new RateLimiter({
      maxRequests: options.preAuthRateLimit?.maxRequests ?? 240,
      windowMs: options.preAuthRateLimit?.windowMs ?? 60_000,
      now
    })
    this.routeHandler = createCloudConnectorRouteHandler({
      store: options.store,
      runtime: options.runtime,
      autonomousDelegation: options.autonomousDelegation,
      requireReplayHeaders: options.requireReplayHeaders ?? false,
      now
    })
  }

  get baseUrl(): string {
    if (this.listeningPort === null) throw new Error('CloudConnectorGatewayServer is not started')
    const proto = this.tls ? 'https' : 'http'
    const hostLabel = this.host.includes(':') ? `[${this.host}]` : this.host
    return `${proto}://${hostLabel}:${this.listeningPort}`
  }

  get wsUrl(): string {
    if (this.listeningPort === null) throw new Error('CloudConnectorGatewayServer is not started')
    const proto = this.tls ? 'wss' : 'ws'
    const hostLabel = this.host.includes(':') ? `[${this.host}]` : this.host
    return `${proto}://${hostLabel}:${this.listeningPort}/api/hub/v1/ws`
  }

  async start(): Promise<{ host: string; port: number; baseUrl: string; wsUrl: string }> {
    assertSafeBindPolicy(this.host, this.tls)
    if (this.upstreamHub.port == null) {
      const started = await this.upstreamHub.start()
      this.upstreamPort = started.port
    } else {
      this.upstreamPort = this.upstreamHub.port
    }

    const requestHandler = (req: IncomingMessage, res: ServerResponse) => {
      void this.handleHttp(req, res)
    }

    this.server = this.tls
      ? createHttpsServer(
          {
            cert: this.tls.cert,
            key: this.tls.key,
            minVersion: 'TLSv1.3'
          },
          requestHandler
        )
      : createHttpServer(requestHandler)

    this.server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head)
    })

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(this.requestedPort, this.host, () => {
        this.server!.off('error', reject)
        resolve()
      })
    })
    const addr = this.server.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to resolve CloudConnectorGatewayServer listening address')
    }
    this.listeningPort = addr.port
    return { host: this.host, port: addr.port, baseUrl: this.baseUrl, wsUrl: this.wsUrl }
  }

  async stop(): Promise<void> {
    for (const sock of this.openUpgradeSockets) {
      if (!sock.destroyed) sock.destroy()
    }
    this.openUpgradeSockets.clear()
    if (this.server) {
      const srv = this.server
      this.server = null
      this.listeningPort = null
      await new Promise<void>((resolve) => {
        srv.close(() => resolve())
        srv.closeAllConnections?.()
      })
    }
    await this.upstreamHub.stop()
    this.upstreamPort = null
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = (req.method ?? 'GET').toUpperCase()
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')

      const allowedOrigin = resolveAllowedCorsOrigin(req.headers['origin'], this.allowedOrigins)
      if (allowedOrigin) {
        res.setHeader('Access-Control-Allow-Origin', allowedOrigin)
        res.setHeader('Vary', 'Origin')
      }

      const clientIp = req.socket?.remoteAddress || 'unknown'
      this.preAuthRateLimiter.consume(`preauth:${clientIp}`)
      assertNoUrlQueryToken(url.searchParams)

      if (method === 'OPTIONS') {
        if (!allowedOrigin) {
          sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: 'Origin not allowed' })
          return
        }
        res.writeHead(204, {
          'Access-Control-Allow-Origin': allowedOrigin,
          Vary: 'Origin',
          'Access-Control-Allow-Methods': CORS_ALLOWED_METHODS,
          'Access-Control-Allow-Headers': CORS_ALLOWED_HEADERS,
          'Access-Control-Max-Age': '600',
          'Cache-Control': 'no-store'
        })
        res.end()
        return
      }

      const handled = await this.routeHandler(req, res, url)
      if (handled) return

      this.proxyHttpToUpstream(req, res)
    } catch (error) {
      this.handleError(res, error)
    }
  }

  private proxyHttpToUpstream(req: IncomingMessage, res: ServerResponse): void {
    if (this.upstreamPort === null) {
      sendJson(res, 503, { ok: false, code: 'INTERNAL_ERROR', message: 'Upstream Hub not ready' })
      return
    }
    const headers: Record<string, string | string[] | undefined> = {
      ...req.headers,
      host: `127.0.0.1:${this.upstreamPort}`
    }
    const proxyReq = httpRequest(
      {
        hostname: '127.0.0.1',
        port: this.upstreamPort,
        method: req.method,
        path: req.url,
        headers,
        agent: false
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers)
        proxyRes.pipe(res)
      }
    )
    proxyReq.on('error', () => {
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, code: 'INTERNAL_ERROR', message: 'Upstream Hub unavailable' })
      } else {
        res.end()
      }
    })
    req.pipe(proxyReq)
  }

  private handleUpgrade(req: IncomingMessage, clientSocket: Duplex, head: Buffer): void {
    try {
      const clientIp = req.socket?.remoteAddress || 'unknown'
      this.preAuthRateLimiter.consume(`preauth:${clientIp}`)
      const rawOrigin = req.headers['origin']
      if (rawOrigin !== undefined && !resolveAllowedCorsOrigin(rawOrigin, this.allowedOrigins)) {
        writeHttpUpgradeRejection(clientSocket, 403, 'Forbidden', {
          ok: false,
          code: 'FORBIDDEN',
          message: 'WebSocket Origin not allowed'
        })
        return
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      assertNoUrlQueryToken(url.searchParams)
      if (this.upstreamPort === null) {
        writeHttpUpgradeRejection(clientSocket, 503, 'Service Unavailable', {
          ok: false,
          code: 'INTERNAL_ERROR',
          message: 'Upstream Hub not ready'
        })
        return
      }

      const upstream = netConnect(this.upstreamPort, '127.0.0.1')
      this.openUpgradeSockets.add(upstream)
      this.openUpgradeSockets.add(clientSocket)

      let connected = false
      upstream.once('connect', () => {
        connected = true
        const lines: string[] = [`GET ${req.url ?? '/api/hub/v1/ws'} HTTP/1.1`]
        const raw = req.rawHeaders
        let sawHost = false
        for (let i = 0; i < raw.length; i += 2) {
          const name = raw[i]!
          const val = raw[i + 1] ?? ''
          if (name.toLowerCase() === 'host') {
            lines.push(`Host: 127.0.0.1:${this.upstreamPort}`)
            sawHost = true
          } else {
            lines.push(`${name}: ${val}`)
          }
        }
        if (!sawHost) lines.push(`Host: 127.0.0.1:${this.upstreamPort}`)
        upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
        if (head.length > 0) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })
      upstream.on('error', () => {
        this.openUpgradeSockets.delete(upstream)
        if (!connected && !clientSocket.destroyed) {
          writeHttpUpgradeRejection(clientSocket, 502, 'Bad Gateway', {
            ok: false,
            code: 'INTERNAL_ERROR',
            message: 'Upstream WebSocket unavailable'
          })
          return
        }
        if (!clientSocket.destroyed) clientSocket.destroy()
      })
      clientSocket.on('error', () => {
        this.openUpgradeSockets.delete(clientSocket)
        if (!upstream.destroyed) upstream.destroy()
      })
      upstream.on('close', () => {
        this.openUpgradeSockets.delete(upstream)
        if (!clientSocket.destroyed) clientSocket.destroy()
      })
      clientSocket.on('close', () => {
        this.openUpgradeSockets.delete(clientSocket)
        if (!upstream.destroyed) upstream.destroy()
      })
    } catch (error) {
      if (error instanceof HubError) {
        writeHttpUpgradeRejection(clientSocket, error.status, 'Error', {
          ok: false,
          code: error.code,
          message: error.message
        })
        return
      }
      writeHttpUpgradeRejection(clientSocket, 500, 'Internal Server Error', {
        ok: false,
        code: 'INTERNAL_ERROR',
        message: 'Unexpected WebSocket error'
      })
    }
  }

  private handleError(res: ServerResponse, error: unknown): void {
    if (res.headersSent) {
      res.end()
      return
    }
    if (error instanceof CloudConnectorError) {
      sendJson(res, error.status, {
        ok: false,
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {})
      })
      return
    }
    if (error instanceof HubError) {
      if (error.status === 401 && error.code !== 'URL_TOKEN_FORBIDDEN') {
        sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: 'Authentication failed' })
        return
      }
      sendJson(res, error.status, {
        ok: false,
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {})
      })
      return
    }
    sendJson(res, 500, {
      ok: false,
      code: 'INTERNAL_ERROR',
      message: 'Unexpected cloud connector error'
    })
  }
}
