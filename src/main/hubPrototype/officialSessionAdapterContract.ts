/**
 * Official Session Bidirectional Message Adapter Contract & Honest Simulator
 * across All 14 Authorized BotArk Adapters + Codex App-Server Specific Acceptance
 * (RHEA-668 / Item #3 + Lthero Codex App-Server Guidance).
 *
 * HONEST BOUNDARY (HARD INVARIANT):
 * - Every contract descriptor and simulated receipt explicitly carries:
 *   `simulatedOnly: true`, `realLoginStatus: 'pending_user_authorization'`, and
 *   an honest notice stating real login awaits user authorization (NEVER claims
 *   real authenticated upstream calls were executed).
 * - Local cookies, browser partitions (`persist:*`), OSID/`__Secure-1PSID`,
 *   PKCE refresh tokens, Noise keys, and local CLI credentials stay strictly on
 *   the user's local desktop / Mac mini resident execution node — NEVER uploaded
 *   to Hub (`403 LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN`).
 * - Codex App-Server (`https://learn.chatgpt.com/docs/app-server#threads`, aligned
 *   with `src/main/dot/dotClient.ts`) separately verifies:
 *   1) Same `threadId` / `turnId` / `itemId` persistence;
 *   2) Live refresh on already-open Desktop (explicitly distinguishing Windows/WSL
 *      `openai/codex#21743` without extrapolating to macOS);
 *   3) Refresh after reopen (`thread/read` & `thread/resume`);
 *   4) Reverse server-initiated events (`turn/started`, `item/started`, `item/agentMessage/delta`,
 *      `item/completed`, `turn/completed`);
 *   5) Reconnect deduplication by `(threadId, turnId, itemId)`;
 *   6) Reconcile-before-retry (`thread/read` before retrying `turn/start`) on unknown write outcome.
 */

import { randomBytes } from 'node:crypto'
import {
  ADAPTER_CAPABILITIES,
  type AdapterCapabilities
} from '../../adapters/capabilities.ts'
import { tiers } from '../../shared/hub/cloudConnectorContract.ts'
import {
  HUB_PLATFORM_IDS,
  type HubPlatformId
} from '../../shared/hub/types.ts'
import type { RequestContext } from './contract.ts'
import type { HubStore } from './eventStore.ts'
import { CloudConnectorError, getCatalogEntry } from './cloudConnectorVault.ts'

export const HONEST_SIMULATION_NOTICE =
  '真实登录待用户授权，当前仅为官方原会话双向消息契约模拟，严禁假称已实现真实登录调用'

export const CODEX_APP_SERVER_DOCS_URL = 'https://learn.chatgpt.com/docs/app-server#threads'
export const CODEX_WINDOWS_WSL_REFRESH_ISSUE_URL = 'https://github.com/openai/codex/issues/21743'
export const CODEX_PLATFORM_INFERENCE_GUARD =
  'openai/codex#21743 仅记录 Windows/WSL 持久化成功但已打开 Desktop 不即时刷新，不得由此推断 macOS 行为；真实 Mac 行为仅能在用户明确授权的空白 Mac 测试线程上验证'

export type CredentialLocalityBoundary =
  | 'local_desktop_only'
  | 'private_gateway_token_only'
  | 'api_key_vault_only'

export type OfficialInboundTransportMode =
  | 'sse_stream'
  | 'ws_push'
  | 'http_poll'
  | 'cli_stdout'

export type AdapterTier = (typeof tiers)[HubPlatformId]

export interface OfficialSessionAdapterContract {
  readonly platformId: HubPlatformId
  readonly tier: AdapterTier
  readonly authMode: AdapterCapabilities['authMode']
  readonly protocolFamily: string
  readonly inboundTransport: OfficialInboundTransportMode
  readonly executionLocality: 'hub_cloud_connector' | 'hub_private_gateway' | 'desktop_local_node'
  readonly cookieLocality: CredentialLocalityBoundary
  readonly allowsCloudCookieUpload: false
  readonly supportsMacMiniResidentNode: boolean
  readonly nativeWebUrl?: string
  readonly realLoginStatus: 'pending_user_authorization'
  readonly simulatedOnly: true
  readonly honestNotice: string
  readonly capabilities: {
    readonly directChat: boolean
    readonly groupChat: boolean
    readonly refusesRoomFrame: boolean
    readonly sessionPersistence: AdapterCapabilities['sessionPersistence']
    readonly returnsStableSessionId: boolean
    readonly canRotateSession: boolean
    readonly streaming: boolean
    readonly cancellationMode: AdapterCapabilities['cancellationMode']
    readonly replyQuote: boolean
    readonly attachments: AdapterCapabilities['attachments']
    readonly toolApprovals: boolean
    readonly isolatedDelegation: AdapterCapabilities['isolatedDelegation']
    readonly autonomousToolCalling: AdapterCapabilities['autonomousToolCalling']
  }
}

const PROTOCOL_METADATA: Readonly<
  Record<
    HubPlatformId,
    {
      protocolFamily: string
      inboundTransport: OfficialInboundTransportMode
      cookieLocality: CredentialLocalityBoundary
      executionLocality: OfficialSessionAdapterContract['executionLocality']
      supportsMacMiniResidentNode: boolean
    }
  >
> = Object.freeze({
  antigravity: {
    protocolFamily: 'google-partition-rpc (JetskiRemoteAgentProxyService)',
    inboundTransport: 'sse_stream',
    cookieLocality: 'local_desktop_only',
    executionLocality: 'desktop_local_node',
    supportsMacMiniResidentNode: true
  },
  'meta-muse': {
    protocolFamily: 'noise-xx-wss (hatch.metaaivm.com/v1/noise)',
    inboundTransport: 'ws_push',
    cookieLocality: 'local_desktop_only',
    executionLocality: 'desktop_local_node',
    supportsMacMiniResidentNode: true
  },
  grok: {
    protocolFamily: 'connect-rpc-pkce (aiserver.v1.*)',
    inboundTransport: 'ws_push',
    cookieLocality: 'local_desktop_only',
    executionLocality: 'desktop_local_node',
    supportsMacMiniResidentNode: true
  },
  dot: {
    protocolFamily: 'codex-app-server-ws + calpico (wss://codex-cloud-backend.chatgpt.com/)',
    inboundTransport: 'ws_push',
    cookieLocality: 'local_desktop_only',
    executionLocality: 'desktop_local_node',
    supportsMacMiniResidentNode: true
  },
  hark: {
    protocolFamily: 'google-partition-rest-sse',
    inboundTransport: 'sse_stream',
    cookieLocality: 'local_desktop_only',
    executionLocality: 'desktop_local_node',
    supportsMacMiniResidentNode: true
  },
  gemini: {
    protocolFamily: 'gemini-v1beta-sse (x-goog-api-key)',
    inboundTransport: 'sse_stream',
    cookieLocality: 'api_key_vault_only',
    executionLocality: 'hub_cloud_connector',
    supportsMacMiniResidentNode: true
  },
  qwen: {
    protocolFamily: 'dashscope-openai-compatible-sse',
    inboundTransport: 'sse_stream',
    cookieLocality: 'api_key_vault_only',
    executionLocality: 'hub_cloud_connector',
    supportsMacMiniResidentNode: true
  },
  doubao: {
    protocolFamily: 'volcengine-ark-openai-compatible-sse',
    inboundTransport: 'sse_stream',
    cookieLocality: 'api_key_vault_only',
    executionLocality: 'hub_cloud_connector',
    supportsMacMiniResidentNode: true
  },
  'gemini-web': {
    protocolFamily: 'bard-chat-ui-batchexecute (host-only OSID cookie)',
    inboundTransport: 'sse_stream',
    cookieLocality: 'local_desktop_only',
    executionLocality: 'desktop_local_node',
    supportsMacMiniResidentNode: true
  },
  hermes: {
    protocolFamily: 'hermes-http-sse (/api/sessions/{id}/chat/stream)',
    inboundTransport: 'sse_stream',
    cookieLocality: 'private_gateway_token_only',
    executionLocality: 'hub_private_gateway',
    supportsMacMiniResidentNode: true
  },
  cue: {
    protocolFamily: 'cue-connect-ws + manus-openapi',
    inboundTransport: 'ws_push',
    cookieLocality: 'local_desktop_only',
    executionLocality: 'desktop_local_node',
    supportsMacMiniResidentNode: true
  },
  'ds-bot': {
    protocolFamily: 'dsbot-channel-sse / mcp / noise-ik-relay',
    inboundTransport: 'sse_stream',
    cookieLocality: 'private_gateway_token_only',
    executionLocality: 'hub_private_gateway',
    supportsMacMiniResidentNode: true
  },
  today: {
    protocolFamily: 'today-http-poll (1.5s /v1/messages)',
    inboundTransport: 'http_poll',
    cookieLocality: 'local_desktop_only',
    executionLocality: 'desktop_local_node',
    supportsMacMiniResidentNode: true
  },
  orca: {
    protocolFamily: 'orca-local-cli (execFile --json)',
    inboundTransport: 'cli_stdout',
    cookieLocality: 'local_desktop_only',
    executionLocality: 'desktop_local_node',
    supportsMacMiniResidentNode: true
  }
})

export function buildOfficialSessionAdapterContracts(): readonly OfficialSessionAdapterContract[] {
  return HUB_PLATFORM_IDS.map((platformId) => {
    const caps = ADAPTER_CAPABILITIES[platformId]
    const meta = PROTOCOL_METADATA[platformId]
    const catalog = getCatalogEntry(platformId)
    return Object.freeze({
      platformId,
      tier: tiers[platformId],
      authMode: caps.authMode,
      protocolFamily: meta.protocolFamily,
      inboundTransport: meta.inboundTransport,
      executionLocality: meta.executionLocality,
      cookieLocality: meta.cookieLocality,
      allowsCloudCookieUpload: false as const,
      supportsMacMiniResidentNode: meta.supportsMacMiniResidentNode,
      ...(catalog?.nativeWebUrl ? { nativeWebUrl: catalog.nativeWebUrl } : {}),
      realLoginStatus: 'pending_user_authorization' as const,
      simulatedOnly: true as const,
      honestNotice: HONEST_SIMULATION_NOTICE,
      capabilities: Object.freeze({
        directChat: caps.directChat,
        groupChat: caps.groupChat,
        refusesRoomFrame: caps.refusesRoomFrame,
        sessionPersistence: caps.sessionPersistence,
        returnsStableSessionId: caps.returnsStableSessionId,
        canRotateSession: caps.canRotateSession,
        streaming: caps.streaming,
        cancellationMode: caps.cancellationMode,
        replyQuote: caps.replyQuote,
        attachments: caps.attachments,
        toolApprovals: caps.toolApprovals,
        isolatedDelegation: caps.isolatedDelegation,
        autonomousToolCalling: caps.autonomousToolCalling
      })
    })
  })
}

export const OFFICIAL_SESSION_ADAPTER_CONTRACTS: readonly OfficialSessionAdapterContract[] =
  Object.freeze(buildOfficialSessionAdapterContracts())

export function getOfficialSessionAdapterContract(
  platformId: HubPlatformId
): OfficialSessionAdapterContract {
  const found = OFFICIAL_SESSION_ADAPTER_CONTRACTS.find((c) => c.platformId === platformId)
  if (!found) {
    throw new CloudConnectorError('INVALID_INPUT', `Unknown platformId: ${platformId}`, 400)
  }
  return found
}

/* -------------------------------------------------------------------------- */
/* Local Cookie / Credential Zero-Upload Guard                                */
/* -------------------------------------------------------------------------- */

const FORBIDDEN_LOCAL_CREDENTIAL_KEYS = new Set([
  'cookie',
  'cookies',
  'storageState',
  'electronPartition',
  'localCliCredentials',
  'refreshToken',
  'notary',
  'noisePrivateKey',
  'osid',
  '__Secure-1PSID'
])

const FORBIDDEN_CREDENTIAL_VALUE_RE =
  /(?:__Secure-1PSID|__Secure-3PSID|OSID=|persist:[a-z0-9_-]+|session_cookie=|refresh_token=)/i

export function assertNoLocalCredentialUpload(payload: unknown): void {
  const visit = (node: unknown, depth: number): void => {
    if (depth > 8 || node === null || node === undefined) return
    if (typeof node === 'string') {
      if (FORBIDDEN_CREDENTIAL_VALUE_RE.test(node)) {
        throw new CloudConnectorError(
          'FORBIDDEN',
          'Blocked upload of local cookies/browser partition/session credentials to Hub (cookies must stay strictly on local desktop / Mac mini node)',
          403,
          { errorCode: 'LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN' }
        )
      }
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1)
      return
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (FORBIDDEN_LOCAL_CREDENTIAL_KEYS.has(k) && v !== undefined && v !== null && v !== '') {
          throw new CloudConnectorError(
            'FORBIDDEN',
            `Blocked upload of forbidden local credential field "${k}" to Hub`,
            403,
            { errorCode: 'LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN', field: k }
          )
        }
        visit(v, depth + 1)
      }
    }
  }
  visit(payload, 0)
}

/* -------------------------------------------------------------------------- */
/* Generic 14-Platform Bidirectional Official Session Contract Simulator      */
/* -------------------------------------------------------------------------- */

export interface SimulatedOfficialAttachment {
  readonly kind: 'image' | 'file'
  readonly name: string
  readonly mimeType: string
}

export interface SimulatedOutboundSendInput {
  readonly platformId: HubPlatformId
  readonly conversationId: string
  readonly conversationKind: 'dm' | 'group' | 'delegation'
  readonly text: string
  readonly clientMessageId: string
  readonly idempotencyKey: string
  readonly officialSessionId?: string
  readonly replyToOfficialMessageId?: string
  readonly attachments?: readonly SimulatedOfficialAttachment[]
  readonly transportMode?: 'channel' | 'mcp' | 'relay'
  readonly simulateSessionRotation?: boolean
  /** Safety tripwire for negative tests attempting to upload local cookies/partitions. */
  readonly extraPayload?: Record<string, unknown>
}

export interface SimulatedOutboundSendReceipt {
  readonly ok: true
  readonly simulatedOnly: true
  readonly realLoginStatus: 'pending_user_authorization'
  readonly honestNotice: string
  readonly platformId: HubPlatformId
  readonly executionLocality: OfficialSessionAdapterContract['executionLocality']
  readonly cookieLocality: CredentialLocalityBoundary
  readonly executedOnNodeId?: string
  readonly officialSessionId?: string
  readonly officialMessageId: string
  readonly hubMessageId: string
  readonly deduplicated: boolean
  readonly sessionRotated: boolean
  readonly roomFrameDegraded: boolean
  readonly returnedStableSessionId: boolean
  readonly effectiveTextSent: string
}

export interface SimulatedInboundEventInput {
  readonly platformId: HubPlatformId
  readonly conversationId: string
  readonly officialSessionId: string
  readonly officialMessageId: string
  readonly text: string
  readonly replyToOfficialMessageId?: string
  readonly cursorSeq: number
  readonly extraPayload?: Record<string, unknown>
}

export interface SimulatedInboundEventReceipt {
  readonly ok: true
  readonly simulatedOnly: true
  readonly realLoginStatus: 'pending_user_authorization'
  readonly platformId: HubPlatformId
  readonly officialSessionId: string
  readonly officialMessageId: string
  readonly hubMessageId: string
  readonly mappedReplyToHubMessageId?: string
  readonly inboundCursor: number
  readonly deduplicated: boolean
}

export class OfficialSessionBidirectionalSimulator {
  readonly store: HubStore
  private readonly desktopNodeTtlMs: number
  private readonly now: () => number
  private readonly outboundByIdem = new Map<string, SimulatedOutboundSendReceipt>()
  private readonly inboundByOfficialId = new Map<string, SimulatedInboundEventReceipt>()
  private readonly officialToHubMessageId = new Map<string, string>()
  private readonly inboundCursorBySession = new Map<string, number>()

  constructor(options: { store: HubStore; desktopNodeTtlMs?: number; now?: () => number }) {
    this.store = options.store
    this.desktopNodeTtlMs = options.desktopNodeTtlMs ?? 90_000
    this.now = options.now ?? (() => Date.now())
  }

  private findOnlineDesktopNode(ctx: RequestContext) {
    const nowMs = this.now()
    const nodes = this.store.listExecutionNodes(ctx)
    return nodes.find((n) => n.status === 'online' && nowMs - n.lastHeartbeatAtMs <= this.desktopNodeTtlMs)
  }

  sendToOfficialSession(
    ctx: RequestContext,
    input: SimulatedOutboundSendInput
  ): SimulatedOutboundSendReceipt {
    // 1. Hard local cookie/credential zero-upload guard
    assertNoLocalCredentialUpload({ text: input.text, extra: input.extraPayload })

    const contract = getOfficialSessionAdapterContract(input.platformId)

    // 2. Enforce desktop / Mac mini resident execution node requirement for T2/T4 & ds-bot relay
    const requiresDesktopNode =
      contract.executionLocality === 'desktop_local_node' ||
      (input.platformId === 'ds-bot' && input.transportMode === 'relay')

    let executedOnNodeId: string | undefined
    if (requiresDesktopNode) {
      const onlineNode = this.findOnlineDesktopNode(ctx)
      if (!onlineNode) {
        throw new CloudConnectorError(
          'EXECUTION_NODE_OFFLINE',
          `Platform "${input.platformId}" requires an online local desktop / Mac mini execution node (local cookies never leave desktop).`,
          503,
          {
            errorCode: 'EXECUTION_NODE_OFFLINE',
            platformId: input.platformId,
            cookieLocality: contract.cookieLocality,
            ...(contract.nativeWebUrl ? { nativeWebUrl: contract.nativeWebUrl } : {})
          }
        )
      }
      executedOnNodeId = onlineNode.nodeId
    }

    // 3. Enforce honest per-platform capability boundaries
    if (input.conversationKind === 'group' && !contract.capabilities.groupChat) {
      throw new CloudConnectorError(
        'INVALID_INPUT',
        `Platform "${input.platformId}" does not support multi-bot group chats (groupChat=false)`,
        400,
        { errorCode: 'GROUP_CHAT_UNSUPPORTED', platformId: input.platformId }
      )
    }
    if (input.conversationKind === 'delegation' && contract.capabilities.isolatedDelegation === 'none') {
      throw new CloudConnectorError(
        'FORBIDDEN',
        `Platform "${input.platformId}" lacks isolated delegation (isolatedDelegation=none) to avoid polluting sticky primary DM`,
        403,
        { errorCode: 'ISOLATED_DELEGATION_UNSUPPORTED', platformId: input.platformId }
      )
    }
    if (input.attachments && input.attachments.length > 0) {
      if (contract.capabilities.attachments === 'none') {
        throw new CloudConnectorError(
          'INVALID_INPUT',
          `Platform "${input.platformId}" does not support outgoing attachments`,
          400,
          { errorCode: 'ATTACHMENT_UNSUPPORTED', platformId: input.platformId }
        )
      }
      if (
        contract.capabilities.attachments === 'images-only' &&
        input.attachments.some((a) => a.kind !== 'image')
      ) {
        throw new CloudConnectorError(
          'INVALID_INPUT',
          `Platform "${input.platformId}" only supports image attachments (never implicitly falls back to another API)`,
          400,
          { errorCode: 'ATTACHMENT_UNSUPPORTED', platformId: input.platformId }
        )
      }
    }

    // 4. Outbound idempotency deduplication
    const idemScope = `${ctx.tenantId ?? 'default'}::${input.platformId}::${input.conversationId}::${input.idempotencyKey}`
    const cached = this.outboundByIdem.get(idemScope)
    if (cached) {
      return { ...cached, deduplicated: true }
    }

    // 5. Hark `refusesRoomFrame=true` automatic plain-assistant frame degradation
    let effectiveTextSent = input.text
    let roomFrameDegraded = false
    if (contract.capabilities.refusesRoomFrame && /\[(?:HANDOFF|TOOL|FINAL)\]/i.test(effectiveTextSent)) {
      effectiveTextSent = effectiveTextSent
        .replace(/^\s*\[(?:HANDOFF|TOOL|FINAL)\][^\r\n]*(?:\r?\n|$)/gimu, '')
        .trim()
      roomFrameDegraded = true
    }

    // 6. Session persistence & rotation honesty
    const sessionRotated = Boolean(input.simulateSessionRotation && contract.capabilities.canRotateSession)
    const returnedStableSessionId = contract.capabilities.returnsStableSessionId
    const officialSessionId = returnedStableSessionId
      ? sessionRotated
        ? `sim_${input.platformId}_sess_rot_${randomBytes(4).toString('hex')}`
        : input.officialSessionId || `sim_${input.platformId}_sess_${randomBytes(4).toString('hex')}`
      : undefined
    const officialMessageId = `sim_${input.platformId}_out_${randomBytes(5).toString('hex')}`

    const mappedReplyTo = input.replyToOfficialMessageId
      ? this.officialToHubMessageId.get(`${input.platformId}::${input.replyToOfficialMessageId}`)
      : undefined

    const posted = this.store.postMessage(ctx, {
      conversationId: input.conversationId,
      messageId: input.clientMessageId,
      idempotencyKey: input.idempotencyKey,
      text: effectiveTextSent,
      ...(mappedReplyTo ? { replyToMessageId: mappedReplyTo } : {}),
      metadata: {
        simulatedOnly: true,
        realLoginStatus: 'pending_user_authorization',
        platformId: input.platformId,
        officialMessageId,
        ...(officialSessionId ? { officialSessionId } : {})
      }
    })

    this.officialToHubMessageId.set(`${input.platformId}::${officialMessageId}`, posted.data.messageId)

    const receipt: SimulatedOutboundSendReceipt = {
      ok: true,
      simulatedOnly: true,
      realLoginStatus: 'pending_user_authorization',
      honestNotice: HONEST_SIMULATION_NOTICE,
      platformId: input.platformId,
      executionLocality: contract.executionLocality,
      cookieLocality: contract.cookieLocality,
      ...(executedOnNodeId ? { executedOnNodeId } : {}),
      ...(officialSessionId ? { officialSessionId } : {}),
      officialMessageId,
      hubMessageId: posted.data.messageId,
      deduplicated: posted.deduplicated,
      sessionRotated,
      roomFrameDegraded,
      returnedStableSessionId,
      effectiveTextSent
    }
    this.outboundByIdem.set(idemScope, receipt)
    return receipt
  }

  ingestOfficialInboundEvent(
    ctx: RequestContext,
    input: SimulatedInboundEventInput
  ): SimulatedInboundEventReceipt {
    assertNoLocalCredentialUpload({ text: input.text, extra: input.extraPayload })
    getOfficialSessionAdapterContract(input.platformId)

    const key = `${ctx.tenantId ?? 'default'}::${input.platformId}::${input.officialSessionId}::${input.officialMessageId}`
    const existing = this.inboundByOfficialId.get(key)
    if (existing) {
      return { ...existing, deduplicated: true }
    }

    const mappedReplyTo = input.replyToOfficialMessageId
      ? this.officialToHubMessageId.get(`${input.platformId}::${input.replyToOfficialMessageId}`)
      : undefined

    const posted = this.store.postMessage(ctx, {
      conversationId: input.conversationId,
      messageId: `in_${input.platformId}_${input.officialMessageId}`.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64),
      idempotencyKey: `inbound:${input.platformId}:${input.officialSessionId}:${input.officialMessageId}`,
      text: input.text,
      ...(mappedReplyTo ? { replyToMessageId: mappedReplyTo } : {}),
      metadata: {
        simulatedOnly: true,
        realLoginStatus: 'pending_user_authorization',
        direction: 'inbound',
        platformId: input.platformId,
        officialSessionId: input.officialSessionId,
        officialMessageId: input.officialMessageId
      }
    })

    this.officialToHubMessageId.set(`${input.platformId}::${input.officialMessageId}`, posted.data.messageId)
    const sessKey = `${input.platformId}::${input.officialSessionId}`
    const prevCursor = this.inboundCursorBySession.get(sessKey) ?? 0
    const nextCursor = Math.max(prevCursor, input.cursorSeq)
    this.inboundCursorBySession.set(sessKey, nextCursor)

    const receipt: SimulatedInboundEventReceipt = {
      ok: true,
      simulatedOnly: true,
      realLoginStatus: 'pending_user_authorization',
      platformId: input.platformId,
      officialSessionId: input.officialSessionId,
      officialMessageId: input.officialMessageId,
      hubMessageId: posted.data.messageId,
      ...(mappedReplyTo ? { mappedReplyToHubMessageId: mappedReplyTo } : {}),
      inboundCursor: nextCursor,
      deduplicated: posted.deduplicated
    }
    this.inboundByOfficialId.set(key, receipt)
    return receipt
  }

  getInboundCursor(platformId: HubPlatformId, officialSessionId: string): number {
    return this.inboundCursorBySession.get(`${platformId}::${officialSessionId}`) ?? 0
  }
}

/* -------------------------------------------------------------------------- */
/* Codex App-Server Specific Bidirectional Acceptance Simulator               */
/* Ref: https://learn.chatgpt.com/docs/app-server#threads                     */
/* Ref: https://github.com/openai/codex/issues/21743 (Windows/WSL only!)      */
/* -------------------------------------------------------------------------- */

export type CodexDesktopHostProfile = 'windows_wsl_lag_simulated' | 'mac_simulated'

export interface CodexAppServerItem {
  readonly itemId: string
  readonly turnId: string
  readonly threadId: string
  readonly type: 'userMessage' | 'agentMessage'
  readonly text: string
  readonly clientMutationId?: string
  readonly createdAtMs: number
}

export interface CodexAppServerTurn {
  readonly turnId: string
  readonly threadId: string
  readonly status: 'in_progress' | 'completed' | 'failed' | 'interrupted'
  readonly clientMutationId?: string
  readonly items: CodexAppServerItem[]
  readonly createdAtMs: number
}

export interface CodexAppServerThread {
  readonly threadId: string
  readonly turns: CodexAppServerTurn[]
  readonly updatedAtMs: number
}

export interface CodexReverseEventFrame {
  readonly method:
    | 'turn/started'
    | 'item/started'
    | 'item/agentMessage/delta'
    | 'item/completed'
    | 'turn/completed'
  readonly threadId: string
  readonly turnId: string
  readonly itemId?: string
  readonly delta?: string
  readonly text?: string
  readonly status?: 'completed' | 'failed'
}

export interface CodexBidirectionalWriteOutcome {
  readonly simulatedOnly: true
  readonly realLoginStatus: 'pending_user_authorization'
  readonly realAuthorizedBlankMacThreadVerified: false
  readonly docsRef: string
  readonly windowsWslIssueRef: string
  readonly platformInferenceGuard: string
  readonly threadId: string
  readonly turnId: string
  readonly itemId: string
  readonly persisted: boolean
  readonly reconciledViaThreadRead: boolean
  readonly retriedTurnStart: boolean
  readonly liveRefreshedOnOpenDesktop: boolean
  readonly desktopHostProfile: CodexDesktopHostProfile
  readonly totalPersistedTurnsForMutation: number
}

export interface CodexReopenRefreshOutcome {
  readonly simulatedOnly: true
  readonly threadId: string
  readonly resumedViaThreadResume: boolean
  readonly readViaThreadRead: boolean
  readonly visibleTurnIds: readonly string[]
  readonly visibleItemIds: readonly string[]
  readonly visibleAfterReopen: boolean
}

export interface CodexReverseIngestOutcome {
  readonly simulatedOnly: true
  readonly threadId: string
  readonly turnId: string
  readonly itemId: string
  readonly hubMessageId?: string
  readonly appliedFrames: number
  readonly deduplicatedFrames: number
  readonly finalText: string
}

/**
 * Contract-faithful simulator for Codex App-Server bidirectional sync (`src/main/dot/dotClient.ts`):
 * - Supports `thread/read`, `thread/resume`, `turn/start` on an existing `threadId`
 * - Enforces zero cookie upload (reuses local Adapter / Mac mini resident execution node)
 * - Independently verifies:
 *   1) Persistence of exact `(threadId, turnId, itemId)`
 *   2) Live refresh on already-open Desktop (distinguishing Windows/WSL #21743 from macOS)
 *   3) Refresh after reopen (`thread/read` + `thread/resume`)
 *   4) Reverse server-initiated events (`turn/started`, `item/started`, `item/agentMessage/delta`, `item/completed`, `turn/completed`)
 *   5) Reconnect deduplication on replayed `(threadId, turnId, itemId)` frames
 *   6) Unknown write outcome -> reconcile via `thread/read` BEFORE retrying `turn/start`
 */
export class CodexAppServerBidirectionalSimulator {
  readonly store: HubStore
  private readonly hostProfile: CodexDesktopHostProfile
  private readonly now: () => number
  private readonly persistedThreads = new Map<string, CodexAppServerThread>()
  /** Simulates the in-memory view of an already-open Desktop app window. */
  private readonly openDesktopCache = new Map<string, Set<string>>()
  /** Tracks ingested reverse `(threadId, turnId, itemId)` -> Hub messageId for reconnect dedup. */
  private readonly reverseIngestedByItemKey = new Map<string, { hubMessageId: string; text: string }>()
  private readonly reverseFrameDedup = new Set<string>()
  readonly rpcLog: Array<{ method: string; threadId: string; atMs: number }> = []

  constructor(options: {
    store: HubStore
    hostProfile?: CodexDesktopHostProfile
    now?: () => number
  }) {
    this.store = options.store
    this.hostProfile = options.hostProfile ?? 'windows_wsl_lag_simulated'
    this.now = options.now ?? (() => Date.now())
  }

  /** Seeds an existing synthetic blank test thread (never touches real user threads). */
  seedBlankTestThread(threadId: string): CodexAppServerThread {
    const existing = this.persistedThreads.get(threadId)
    if (existing) return structuredClone(existing)
    const thread: CodexAppServerThread = {
      threadId,
      turns: [],
      updatedAtMs: this.now()
    }
    this.persistedThreads.set(threadId, thread)
    this.openDesktopCache.set(threadId, new Set())
    return structuredClone(thread)
  }

  /** Mirrors `call('thread/read', { threadId })` in `src/main/dot/dotClient.ts:1768`. */
  threadRead(threadId: string): CodexAppServerThread | null {
    this.rpcLog.push({ method: 'thread/read', threadId, atMs: this.now() })
    const found = this.persistedThreads.get(threadId)
    return found ? structuredClone(found) : null
  }

  /** Mirrors `call('thread/resume', { threadId })` in `src/main/dot/dotClient.ts:1759`. */
  threadResume(threadId: string): CodexAppServerThread {
    this.rpcLog.push({ method: 'thread/resume', threadId, atMs: this.now() })
    const found = this.persistedThreads.get(threadId)
    if (!found) {
      throw new CloudConnectorError('NOT_FOUND', `Codex thread not found: ${threadId}`, 404)
    }
    return structuredClone(found)
  }

  /**
   * Simulates `turn/start` on an existing `threadId` with optional unknown-write-outcome
   * injection (`unknownWriteMode`), enforcing **reconcile-before-retry** (`thread/read` first!).
   */
  sendTurnWithUnknownOutcomeRecovery(input: {
    threadId: string
    text: string
    clientMutationId: string
    /**
     * - `'normal'`: immediate ACK with persisted `{ threadId, turnId, itemId }`.
     * - `'drop_after_persist'`: transport drops AFTER server persisted the turn -> adapter MUST
     *   reconcile via `thread/read`, discover the persisted `turnId`/`itemId`, and NOT re-send `turn/start`!
     * - `'drop_before_persist'`: transport drops BEFORE server persisted -> adapter reconciles
     *   via `thread/read`, sees it absent, and safely retries `turn/start` once!
     */
    unknownWriteMode?: 'normal' | 'drop_after_persist' | 'drop_before_persist'
    extraPayload?: Record<string, unknown>
  }): CodexBidirectionalWriteOutcome {
    assertNoLocalCredentialUpload({ text: input.text, extra: input.extraPayload })

    const thread = this.persistedThreads.get(input.threadId)
    if (!thread) {
      throw new CloudConnectorError('NOT_FOUND', `Codex thread not found: ${input.threadId}`, 404)
    }

    const persistTurn = (): { turnId: string; itemId: string } => {
      const turnId = `turn_${randomBytes(4).toString('hex')}`
      const itemId = `item_${randomBytes(4).toString('hex')}`
      const nowMs = this.now()
      const item: CodexAppServerItem = {
        itemId,
        turnId,
        threadId: input.threadId,
        type: 'userMessage',
        text: input.text,
        clientMutationId: input.clientMutationId,
        createdAtMs: nowMs
      }
      thread.turns.push({
        turnId,
        threadId: input.threadId,
        status: 'completed',
        clientMutationId: input.clientMutationId,
        items: [item],
        createdAtMs: nowMs
      })
      // Simulate Desktop live-refresh behavior cleanly by hostProfile:
      // Windows/WSL #21743: persisted to backend store, but already-open Desktop UI misses live push!
      // mac_simulated: simulated live push updates open Desktop view (never inferred from Windows/WSL).
      if (this.hostProfile === 'mac_simulated') {
        const cache = this.openDesktopCache.get(input.threadId) ?? new Set<string>()
        cache.add(`${turnId}:${itemId}`)
        this.openDesktopCache.set(input.threadId, cache)
      }
      return { turnId, itemId }
    }

    // Step 1: resume existing thread (`thread/resume`)
    this.threadResume(input.threadId)

    const mode = input.unknownWriteMode ?? 'normal'
    this.rpcLog.push({ method: 'turn/start', threadId: input.threadId, atMs: this.now() })

    let resolvedTurnId = ''
    let resolvedItemId = ''
    let reconciledViaThreadRead = false
    let retriedTurnStart = false

    if (mode === 'normal') {
      const committed = persistTurn()
      resolvedTurnId = committed.turnId
      resolvedItemId = committed.itemId
    } else {
      // Simulate transport drop with unknown write outcome
      if (mode === 'drop_after_persist') {
        persistTurn()
      }
      // MANDATORY RULE: On unknown write outcome, ALWAYS reconcile via `thread/read` BEFORE retrying!
      const readSnapshot = this.threadRead(input.threadId)
      reconciledViaThreadRead = true
      const alreadyPersistedTurn = readSnapshot?.turns.find(
        (t) => t.clientMutationId === input.clientMutationId
      )
      if (alreadyPersistedTurn && alreadyPersistedTurn.items[0]) {
        // Already persisted on server -> adopt exact existing IDs with ZERO duplicate retry!
        resolvedTurnId = alreadyPersistedTurn.turnId
        resolvedItemId = alreadyPersistedTurn.items[0].itemId
        retriedTurnStart = false
      } else {
        // Verified absent via `thread/read` -> safe to retry `turn/start` once!
        this.rpcLog.push({ method: 'turn/start', threadId: input.threadId, atMs: this.now() })
        const committed = persistTurn()
        resolvedTurnId = committed.turnId
        resolvedItemId = committed.itemId
        retriedTurnStart = true
      }
    }

    const totalPersistedTurnsForMutation = thread.turns.filter(
      (t) => t.clientMutationId === input.clientMutationId
    ).length
    const openCache = this.openDesktopCache.get(input.threadId) ?? new Set<string>()
    const liveRefreshedOnOpenDesktop = openCache.has(`${resolvedTurnId}:${resolvedItemId}`)

    return {
      simulatedOnly: true,
      realLoginStatus: 'pending_user_authorization',
      realAuthorizedBlankMacThreadVerified: false,
      docsRef: CODEX_APP_SERVER_DOCS_URL,
      windowsWslIssueRef: CODEX_WINDOWS_WSL_REFRESH_ISSUE_URL,
      platformInferenceGuard: CODEX_PLATFORM_INFERENCE_GUARD,
      threadId: input.threadId,
      turnId: resolvedTurnId,
      itemId: resolvedItemId,
      persisted: totalPersistedTurnsForMutation === 1,
      reconciledViaThreadRead,
      retriedTurnStart,
      liveRefreshedOnOpenDesktop,
      desktopHostProfile: this.hostProfile,
      totalPersistedTurnsForMutation
    }
  }

  /**
   * Simulates closing & reopening the Desktop client, which calls `thread/read` + `thread/resume`
   * on the exact same `threadId` to confirm persisted `turnId`/`itemId` are refreshed after reopen.
   */
  reopenDesktopAndRefresh(
    threadId: string,
    expectedTurnId: string,
    expectedItemId: string
  ): CodexReopenRefreshOutcome {
    const readSnap = this.threadRead(threadId)
    const resumedSnap = this.threadResume(threadId)
    const visibleTurnIds = resumedSnap.turns.map((t) => t.turnId)
    const visibleItemIds = resumedSnap.turns.flatMap((t) => t.items.map((i) => i.itemId))

    // Reopening repopulates the Desktop cache from persisted backend state
    const freshCache = new Set<string>()
    for (const t of resumedSnap.turns) {
      for (const item of t.items) {
        freshCache.add(`${t.turnId}:${item.itemId}`)
      }
    }
    this.openDesktopCache.set(threadId, freshCache)

    return {
      simulatedOnly: true,
      threadId,
      resumedViaThreadResume: Boolean(resumedSnap),
      readViaThreadRead: Boolean(readSnap),
      visibleTurnIds,
      visibleItemIds,
      visibleAfterReopen:
        visibleTurnIds.includes(expectedTurnId) && visibleItemIds.includes(expectedItemId)
    }
  }

  /**
   * Simulates reverse server-initiated Codex App-Server events (`turn/started`, `item/started`,
   * `item/agentMessage/delta`, `item/completed`, `turn/completed`) flowing back into BotArk Hub,
   * including reconnect replay deduplication by `(threadId, turnId, itemId)`.
   */
  ingestReverseAppServerEvents(
    ctx: RequestContext,
    conversationId: string,
    frames: readonly CodexReverseEventFrame[]
  ): CodexReverseIngestOutcome {
    assertNoLocalCredentialUpload(frames)
    let threadId = ''
    let turnId = ''
    let itemId = ''
    let appliedFrames = 0
    let deduplicatedFrames = 0
    let accumulatedText = ''
    let hubMessageId: string | undefined

    for (const frame of frames) {
      threadId = frame.threadId
      turnId = frame.turnId
      if (frame.itemId) itemId = frame.itemId

      const frameKey = `${frame.threadId}::${frame.turnId}::${frame.itemId ?? ''}::${frame.method}::${frame.delta ?? frame.text ?? frame.status ?? ''}`
      if (this.reverseFrameDedup.has(frameKey)) {
        deduplicatedFrames += 1
        continue
      }
      this.reverseFrameDedup.add(frameKey)
      appliedFrames += 1

      if (frame.method === 'item/agentMessage/delta' && frame.delta) {
        accumulatedText += frame.delta
      } else if (frame.method === 'item/completed' && frame.text) {
        accumulatedText = frame.text
      }
    }

    const itemKey = `${threadId}::${turnId}::${itemId}`
    const existingItem = this.reverseIngestedByItemKey.get(itemKey)
    if (existingItem) {
      hubMessageId = existingItem.hubMessageId
      accumulatedText = existingItem.text
    } else if (accumulatedText.trim()) {
      const stableMessageId = `codex_${threadId}_${turnId}_${itemId}`
        .replace(/[^A-Za-z0-9_.-]/g, '_')
        .slice(0, 64)
      const posted = this.store.postMessage(ctx, {
        conversationId,
        messageId: stableMessageId,
        idempotencyKey: `codex-reverse:${itemKey}`,
        text: accumulatedText,
        metadata: {
          simulatedOnly: true,
          realLoginStatus: 'pending_user_authorization',
          direction: 'reverse_app_server_event',
          codexThreadId: threadId,
          codexTurnId: turnId,
          codexItemId: itemId
        }
      })
      hubMessageId = posted.data.messageId
      this.reverseIngestedByItemKey.set(itemKey, {
        hubMessageId,
        text: accumulatedText
      })

      // Also persist the assistant item into the simulated Codex thread store
      const thread = this.persistedThreads.get(threadId)
      if (thread) {
        let turn = thread.turns.find((t) => t.turnId === turnId)
        if (!turn) {
          turn = {
            turnId,
            threadId,
            status: 'completed',
            items: [],
            createdAtMs: this.now()
          }
          thread.turns.push(turn)
        }
        if (!turn.items.some((i) => i.itemId === itemId)) {
          turn.items.push({
            itemId,
            turnId,
            threadId,
            type: 'agentMessage',
            text: accumulatedText,
            createdAtMs: this.now()
          })
        }
      }
    }

    return {
      simulatedOnly: true,
      threadId,
      turnId,
      itemId,
      ...(hubMessageId ? { hubMessageId } : {}),
      appliedFrames,
      deduplicatedFrames,
      finalText: accumulatedText
    }
  }
}
