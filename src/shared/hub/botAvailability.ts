/**
 * Authoritative Orthogonal Bot Availability State Machine (RHEA-658).
 *
 * Separates three strictly orthogonal dimensions so a Bot can NEVER display contradictory
 * states such as "online" + "local desktop node offline" simultaneously:
 *   1. Platform Tier & Effective Execution Locality (`hub_cloud_connector` / `hub_private_gateway` vs `desktop_local_node`)
 *   2. Real Provider Auth / Connector State (`unauthenticated | authenticated | expired | revoked | error`)
 *   3. Desktop Execution Node Health & Heartbeat Freshness (evaluated ONLY for `desktop_local_node`)
 *
 * Zero Node or DOM dependencies — compiles under `tsconfig.node.json`, `tsconfig.web.json`,
 * Vitest, and native Node 22 `--experimental-strip-types`.
 */
import { tiers as CLOUD_CONNECTOR_TIERS } from './cloudConnectorContract.ts'
import type {
  BotExecutionLocality,
  HubBotDirectoryItem,
  HubExecutionNodeStatus,
  RelaySessionKind
} from './types.ts'
import type { ProviderGatewayState } from './localAccountStatus.ts'

export type BotPlatformTier = 'T1' | 'T2' | 'T3' | 'T4'

export type ProviderAuthState =
  | 'unauthenticated'
  | 'authenticated'
  | 'expired'
  | 'revoked'
  | 'error'

export type ExecutionNodeHealth = 'online' | 'offline' | 'degraded' | 'unknown'

export type EffectiveExecutionLocality =
  | 'hub_cloud_connector'
  | 'hub_private_gateway'
  | 'desktop_local_node'

export type BotAvailabilityState =
  | 'unconnected'
  | 'cloud_ready'
  | 'local_online'
  | 'waiting_local_node'
  | 'degraded_error'
  | 'revoked'

export type BotAvailabilityDotTone = 'online' | 'offline' | 'attention' | 'error'

export function resolveAvailabilityDotTone(state: BotAvailabilityState): BotAvailabilityDotTone {
  switch (state) {
    case 'cloud_ready':
    case 'local_online':
      return 'online'
    case 'waiting_local_node':
      return 'attention'
    case 'degraded_error':
    case 'revoked':
      return 'error'
    case 'unconnected':
    default:
      return 'offline'
  }
}

export type BotRecoveryAction =
  | 'none'
  | 'configure'
  | 'reauthorize'
  | 'start_desktop_node'
  | 'retry'

export interface BotAvailabilityInput {
  readonly providerId: string
  /** Optional explicit tier override; derived canonically from `cloudConnectorContract.tiers` when omitted. */
  readonly tier?: BotPlatformTier
  /** Requested/declared locality (`cloud_bot` is treated as `hub_cloud_connector` ONLY when tier permits). */
  readonly locality?: EffectiveExecutionLocality | BotExecutionLocality
  /** Real provider account / cloud connector auth state (never fabricated). */
  readonly providerAuthState: ProviderAuthState
  /**
   * Optional live provider gateway / transport readiness (RHEA-743).
   * When provided and NOT `'ready'`, the bot MUST NOT resolve to green `cloud_ready`
   * or `local_online` even if `providerAuthState === 'authenticated'` and the desktop node is online.
   */
  readonly gatewayState?: ProviderGatewayState
  readonly gatewayDetail?: string
  /** T2 platforms (e.g. Grok / Dot / Codex) default to `false` until official OAuth is verified. */
  readonly officialOAuthVerified?: boolean
  /** Execution node health status (only relevant when `effectiveLocality === 'desktop_local_node'`). */
  readonly nodeHealth?: ExecutionNodeHealth
  readonly nodeId?: string
  readonly nodeDisplayName?: string
  readonly nodeOfflineReason?: string
  /** Timestamp of the execution node's latest heartbeat (epoch ms). */
  readonly lastHeartbeatAtMs?: number | null
  /** Maximum heartbeat age before a desktop execution node is treated as stale/offline (default 90s). */
  readonly heartbeatTimeoutMs?: number
  /** Current clock epoch ms (defaults to `Date.now()`). */
  readonly nowMs?: number
  readonly errorCode?: string
  readonly errorMessage?: string
}

export interface BotAvailabilityResolution {
  readonly connectorState?: HubBotDirectoryItem['connectorState']
  readonly executionCapability?: HubBotDirectoryItem['executionCapability']
  readonly directDmExecutionCapability?: HubBotDirectoryItem['directDmCapability']
  readonly directDmAvailable?: boolean
  readonly directDmState?: BotAvailabilityState | 'catalog_only_manual_bridge' | 'main_session_auth_required'
  readonly directDmSessionKind?: RelaySessionKind
  readonly mainSessionDirectDmAuthorized?: boolean
  readonly mainSessionAuthVersion?: number
  readonly isolatedFreshSessionSupported?: boolean
  readonly autoCollabExecutionCapability?: HubBotDirectoryItem['executionCapability']
  readonly autoCollabAvailable?: boolean
  readonly closedPlatformCollabCapability?: ClosedPlatformCollabCapability
  readonly state: BotAvailabilityState
  readonly providerId: string
  readonly tier: BotPlatformTier
  readonly effectiveLocality: EffectiveExecutionLocality
  readonly providerAuthState: ProviderAuthState
  readonly nodeHealth: ExecutionNodeHealth
  /** `null` for cloud-only execution where local desktop heartbeat is orthogonal. */
  readonly heartbeatFresh: boolean | null
  /** `true` when cloud execution does not depend on any local desktop node being online. */
  readonly localNodeIndependent: boolean
  /** `true` ONLY when the bot can actually execute requests right now (`cloud_ready` | `local_online`). */
  readonly isAvailable: boolean
  /** `true` for quiet healthy normal states (`cloud_ready` | `local_online`) — no colored pill clutter. */
  readonly isHealthyNormal: boolean
  /** Semantic health dot color decoupled from runtime activity (`online`=green, `offline`=gray, `attention`=amber, `error`=red). */
  readonly dotTone: BotAvailabilityDotTone
  readonly label: string
  readonly compactLabel: string
  readonly detail: string
  readonly errorCode?: string
  readonly recoveryAction: BotRecoveryAction
  readonly recoveryLabel?: string
  readonly recoveryHint?: string
  readonly officialWebUrl?: string
  readonly nodeId?: string
  readonly nodeDisplayName?: string
  readonly lastHeartbeatAtMs?: number | null
}

export const DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS = 90_000
const MAX_FUTURE_HEARTBEAT_SKEW_MS = 60_000

const OFFICIAL_WEB_URLS: Readonly<Record<string, string>> = {
  grok: 'https://x.ai/bot',
  'meta-muse': 'https://muse.ai/',
  dot: 'https://chatgpt.com/dots',
  codex: 'https://chatgpt.com/codex',
  gemini: 'https://aistudio.google.com/apikey',
  'gemini-web': 'https://gemini.google.com/app',
  antigravity: 'https://antigravity.google.com/',
  qwen: 'https://dashscope.console.aliyun.com/',
  doubao: 'https://ark.volcengine.com/',
  hark: 'https://app.hark.com/',
  cue: 'https://cue.im/',
  today: 'https://today.ai/',
  orca: 'https://orca.dev/docs/bots'
}

export function getOfficialWebFallbackUrl(providerId: string): string | undefined {
  const key = providerId.trim().toLowerCase()
  return OFFICIAL_WEB_URLS[key]
}

export function resolvePlatformTier(providerId: string, override?: BotPlatformTier): BotPlatformTier {
  if (override) return override
  const normalized = providerId.trim().toLowerCase()
  if (normalized === 'codex') return 'T2'
  if (Object.hasOwn(CLOUD_CONNECTOR_TIERS, normalized)) {
    return CLOUD_CONNECTOR_TIERS[normalized as keyof typeof CLOUD_CONNECTOR_TIERS]
  }
  return 'T4'
}

/**
 * Resolves the HONEST effective execution locality.
 * - T4 platforms ALWAYS execute on `desktop_local_node` (never falsely upgraded to cloud).
 * - T2 platforms without verified official OAuth (e.g. Grok, Dot/Codex) ALWAYS execute on
 *   `desktop_local_node` even if stale metadata marked them `cloud_bot`.
 * - T1 defaults to `hub_cloud_connector` unless explicitly bound to `desktop_local_node`.
 * - T3 defaults to `hub_private_gateway` unless explicitly bound to `desktop_local_node`.
 */
export function resolveEffectiveLocality(input: {
  readonly providerId: string
  readonly tier: BotPlatformTier
  readonly locality?: EffectiveExecutionLocality | BotExecutionLocality
  readonly officialOAuthVerified?: boolean
}): EffectiveExecutionLocality {
  const { tier, locality, officialOAuthVerified } = input
  if (locality === 'desktop_local_node') {
    return 'desktop_local_node'
  }
  if (tier === 'T4') {
    return 'desktop_local_node'
  }
  if (tier === 'T2') {
    if (officialOAuthVerified === true && (locality === 'hub_cloud_connector' || locality === 'cloud_bot')) {
      return 'hub_cloud_connector'
    }
    return 'desktop_local_node'
  }
  if (tier === 'T3') {
    return locality === 'hub_cloud_connector' ? 'hub_cloud_connector' : 'hub_private_gateway'
  }
  return 'hub_cloud_connector'
}

export function resolveBotAvailability(input: BotAvailabilityInput): BotAvailabilityResolution {
  const providerId = input.providerId.trim().toLowerCase()
  const tier = resolvePlatformTier(providerId, input.tier)
  const effectiveLocality = resolveEffectiveLocality({
    providerId,
    tier,
    locality: input.locality,
    officialOAuthVerified: input.officialOAuthVerified
  })
  const isCloudExecution = effectiveLocality !== 'desktop_local_node'
  const nodeHealth: ExecutionNodeHealth = input.nodeHealth ?? 'unknown'
  const nowMs = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now()
  const heartbeatTimeoutMs = Math.max(
    1_000,
    Math.floor(input.heartbeatTimeoutMs ?? DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS)
  )
  const officialWebUrl = getOfficialWebFallbackUrl(providerId)

  const heartbeatFresh: boolean | null = isCloudExecution
    ? null
    : typeof input.lastHeartbeatAtMs === 'number' && Number.isFinite(input.lastHeartbeatAtMs)
      ? nowMs - input.lastHeartbeatAtMs <= heartbeatTimeoutMs &&
        input.lastHeartbeatAtMs - nowMs <= MAX_FUTURE_HEARTBEAT_SKEW_MS
      : nodeHealth === 'online'

  const base = {
    providerId,
    tier,
    effectiveLocality,
    providerAuthState: input.providerAuthState,
    nodeHealth,
    heartbeatFresh,
    localNodeIndependent: isCloudExecution,
    ...(officialWebUrl ? { officialWebUrl } : {}),
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    ...(input.nodeDisplayName ? { nodeDisplayName: input.nodeDisplayName } : {}),
    ...(input.lastHeartbeatAtMs !== undefined ? { lastHeartbeatAtMs: input.lastHeartbeatAtMs } : {})
  }

  // Axis 1: Revoked credential / connector
  if (input.providerAuthState === 'revoked') {
    const errorCode = input.errorCode || 'PROVIDER_AUTH_REVOKED'
    return {
      ...base,
      state: 'revoked',
      dotTone: 'error',
      isAvailable: false,
      isHealthyNormal: false,
      label: '已撤销',
      compactLabel: '已撤销',
      detail:
        input.errorMessage ||
        '该平台连接器或账号授权已被撤销，需要重新完成授权后才能继续使用。',
      errorCode,
      recoveryAction: 'reauthorize',
      recoveryLabel: '重新授权',
      recoveryHint: isCloudExecution
        ? '在连接器面板重新录入有效 API Key / 网关令牌并测试连通。'
        : '在桌面端重新登录该平台账号并确认本地执行节点在线。'
    }
  }

  // Axis 2: Provider authentication / connector error or expiry
  if (input.providerAuthState === 'error' || input.providerAuthState === 'expired') {
    const isExpired = input.providerAuthState === 'expired'
    const errorCode =
      input.errorCode || (isExpired ? 'PROVIDER_AUTH_EXPIRED' : 'PROVIDER_CONNECTION_ERROR')
    return {
      ...base,
      state: 'degraded_error',
      dotTone: 'error',
      isAvailable: false,
      isHealthyNormal: false,
      label: isExpired ? '授权已过期' : '连接异常',
      compactLabel: isExpired ? '授权过期' : '连接异常',
      detail:
        input.errorMessage ||
        (isExpired
          ? '平台登录态或云端凭据已过期，请刷新或重新授权。'
          : '平台连接器测试或调用失败，请检查凭据、网关地址与网络连通性。'),
      errorCode,
      recoveryAction: isExpired ? 'reauthorize' : 'retry',
      recoveryLabel: isExpired ? '重新授权' : '诊断并重试',
      recoveryHint: isCloudExecution
        ? '检查 API Key / 网关地址并点击「测试连通」，或撤销后重新录入。'
        : '在桌面执行节点重新登录原生会话，或临时打开官方网页继续对话。'
    }
  }

  // Axis 3: Unauthenticated — NEVER reports online or conflates with local node offline!
  if (input.providerAuthState === 'unauthenticated') {
    return {
      ...base,
      state: 'unconnected',
      dotTone: 'offline',
      isAvailable: false,
      isHealthyNormal: false,
      label: '未连接',
      compactLabel: '未连接',
      detail: isCloudExecution
        ? '尚未在中央服务器配置有效云端连接器，录入并验证凭据后即可使用。'
        : '尚未在已授权桌面执行节点登录真实账号（不上传本地 Cookie/私钥）。',
      recoveryAction: 'configure',
      recoveryLabel: isCloudExecution ? '配置连接器' : '去桌面端登录',
      recoveryHint: isCloudExecution
        ? '录入该平台的 API Key 或私网网关令牌并执行连通测试。'
        : '打开桌面端 BotArk 完成真实账号登录后即可接入，也可先打开官方原生网页。'
    }
  }

  // Axis 3.5: Live provider gateway readiness (RHEA-743).
  // Even when authenticated and local desktop node is online, a connecting/reconnecting
  // or errored provider gateway MUST NEVER report green `cloud_ready` or `local_online`.
  if (input.gatewayState === 'connecting' || input.gatewayState === 'reconnecting') {
    const isReconnecting = input.gatewayState === 'reconnecting'
    return {
      ...base,
      state: 'waiting_local_node',
      dotTone: 'attention',
      isAvailable: false,
      isHealthyNormal: false,
      label: isReconnecting ? '网关重连中' : '等待网关连接',
      compactLabel: isReconnecting ? '重连中' : '连接中',
      detail:
        input.gatewayDetail ||
        input.errorMessage ||
        (isReconnecting
          ? '正在重新连接平台网关，连接确认前暂不标记为可用。'
          : '正在等待平台网关就绪，连接确认后将自动切换为可用。'),
      errorCode:
        input.errorCode ||
        (isReconnecting ? 'PROVIDER_GATEWAY_RECONNECTING' : 'PROVIDER_GATEWAY_CONNECTING'),
      recoveryAction: 'retry',
      recoveryLabel: '重新连接',
      recoveryHint: '请等待网关握手完成，如长时间停留可检查代理或网络后点击重试。'
    }
  }

  if (input.gatewayState === 'error') {
    return {
      ...base,
      state: 'degraded_error',
      dotTone: 'error',
      isAvailable: false,
      isHealthyNormal: false,
      label: '网关异常',
      compactLabel: '连接异常',
      detail:
        input.gatewayDetail ||
        input.errorMessage ||
        '平台网关连接失败或超时，请检查代理与网络状态后重试。',
      errorCode: input.errorCode || 'PROVIDER_GATEWAY_ERROR',
      recoveryAction: 'retry',
      recoveryLabel: '诊断并重试',
      recoveryHint: '检查本机网络、代理配置与平台会话状态后重新连接。'
    }
  }

  if (input.gatewayState === 'offline' || input.gatewayState === 'awaiting_auth') {
    return {
      ...base,
      state: 'unconnected',
      dotTone: 'offline',
      isAvailable: false,
      isHealthyNormal: false,
      label: input.gatewayState === 'awaiting_auth' ? '需重新登录' : '离线',
      compactLabel: input.gatewayState === 'awaiting_auth' ? '待登录' : '离线',
      detail:
        input.gatewayDetail ||
        input.errorMessage ||
        '平台会话当前未连接，请重新登录或手动重连。',
      errorCode: input.errorCode,
      recoveryAction: 'configure',
      recoveryLabel: isCloudExecution ? '配置连接器' : '去桌面端登录',
      recoveryHint: '完成平台登录后将重新建立网关连接。'
    }
  }

  // Axis 4: Authenticated — branch strictly on effective execution locality
  if (isCloudExecution) {
    // Orthogonal guarantee: T1/T3 cloud connectors stay `cloud_ready` EVEN IF local desktop node is offline!
    const isGateway = effectiveLocality === 'hub_private_gateway'
    return {
      ...base,
      state: 'cloud_ready',
      dotTone: 'online',
      isAvailable: true,
      isHealthyNormal: true,
      label: '云端可用',
      compactLabel: isGateway ? '云端网关' : '云端可用',
      detail: isGateway
        ? '已通过中央服务器私网网关授权就绪，桌面离线时仍可独立对话。'
        : '已通过中央服务器云端连接器授权就绪，不受本地桌面节点离线影响。',
      recoveryAction: 'none'
    }
  }

  // Desktop local node execution (`desktop_local_node`): require online node AND fresh heartbeat
  if (nodeHealth === 'degraded') {
    return {
      ...base,
      state: 'degraded_error',
      dotTone: 'error',
      isAvailable: false,
      isHealthyNormal: false,
      label: '节点异常',
      compactLabel: '节点异常',
      detail:
        input.errorMessage ||
        input.nodeOfflineReason ||
        '对应桌面执行节点处于异常降级状态，请检查桌面客户端日志后重试。',
      errorCode: input.errorCode || 'EXECUTION_NODE_DEGRADED',
      recoveryAction: 'start_desktop_node',
      recoveryLabel: '检查桌面节点',
      recoveryHint: '重启桌面端 BotArk 或检查本机执行节点状态，也可打开官方网页回退。'
    }
  }

  if (nodeHealth === 'online' && heartbeatFresh === true) {
    return {
      ...base,
      state: 'local_online',
      dotTone: 'online',
      isAvailable: true,
      isHealthyNormal: true,
      label: '本机在线',
      compactLabel: '本机在线',
      detail: input.nodeDisplayName
        ? `已授权并连接桌面执行节点「${input.nodeDisplayName}」，心跳正常。`
        : '已授权并连接桌面执行节点，心跳正常。',
      recoveryAction: 'none'
    }
  }

  const isHeartbeatTimeout = nodeHealth === 'online' && heartbeatFresh === false
  const nodeLabel = input.nodeDisplayName ? `「${input.nodeDisplayName}」` : ''
  return {
    ...base,
    state: 'waiting_local_node',
    dotTone: 'attention',
    isAvailable: false,
    isHealthyNormal: false,
    label: '等待本地节点',
    compactLabel: '等待本地节点',
    detail: isHeartbeatTimeout
      ? `桌面执行节点${nodeLabel}心跳已超时，暂无法路由原生会话。`
      : input.nodeOfflineReason ||
        `该平台依赖已授权桌面执行节点${nodeLabel}，当前节点离线，请启动桌面端 BotArk 恢复。`,
    errorCode:
      input.errorCode || (isHeartbeatTimeout ? 'NODE_HEARTBEAT_TIMEOUT' : 'EXECUTION_NODE_OFFLINE'),
    recoveryAction: 'start_desktop_node',
    recoveryLabel: '启动桌面节点',
    recoveryHint:
      '打开并保持桌面端 BotArk 在线以恢复原生执行，或点击打开官方网页进行临时回退。'
  }
}

export interface HubBotConnectorHint {
  readonly providerId?: string
  readonly botId?: string
  readonly state?: string
  readonly hasCredential?: boolean
  readonly revoked?: boolean
  readonly lastTestStatus?: 'untested' | 'ok' | 'failed'
  readonly lastTestErrorCode?: string
}

/**
 * Convenience adapter mapping a Hub Directory bot entry + execution nodes + optional
 * cloud connector record into a single authoritative `BotAvailabilityResolution`.
 */
export function resolveHubBotAvailability(input: {
  readonly bot: HubBotDirectoryItem
  readonly nodes?: readonly HubExecutionNodeStatus[]
  readonly connector?: HubBotConnectorHint | null
  readonly officialOAuthVerified?: boolean
  readonly nowMs?: number
  readonly heartbeatTimeoutMs?: number
}): BotAvailabilityResolution {
  const { bot, nodes = [], connector, officialOAuthVerified, nowMs, heartbeatTimeoutMs } = input
  const tier = resolvePlatformTier(bot.providerId)
  const matchedNode =
    (bot.executionNodeId ? nodes.find((n) => n.nodeId === bot.executionNodeId) : undefined) ??
    nodes.find(
      (n) =>
        n.exposedBotKeys.includes(bot.routeKey) ||
        Boolean(n.directDmBotKeys?.includes(bot.routeKey)) ||
        Boolean(n.mainSessionDirectDmBotKeys?.includes(bot.routeKey))
    )

  let providerAuthState: ProviderAuthState
  let errorCode: string | undefined
  let errorMessage: string | undefined

  if (connector) {
    if (connector.revoked) {
      providerAuthState = 'revoked'
      errorCode = 'CONNECTOR_REVOKED'
    } else if (connector.lastTestStatus === 'failed' || connector.state === 'error') {
      providerAuthState = 'error'
      errorCode = connector.lastTestErrorCode || 'CONNECTOR_TEST_FAILED'
    } else if (connector.hasCredential || connector.state === 'ready') {
      providerAuthState = 'authenticated'
    } else {
      providerAuthState = 'unauthenticated'
    }
  } else if (bot.enabled === false) {
    providerAuthState = 'revoked'
    errorCode = 'BOT_DISABLED'
  } else if (bot.onlineStatus === 'error') {
    providerAuthState = 'error'
    errorCode = 'BOT_PROVIDER_ERROR'
  } else if (tier === 'T2' && !officialOAuthVerified && bot.locality === 'cloud_bot') {
    // Stale/misconfigured T2 cloud_bot without official OAuth MUST NOT claim authenticated online
    providerAuthState = 'unauthenticated'
  } else if (
    bot.locality === 'desktop_local_node' &&
    bot.onlineStatus === 'offline' &&
    !matchedNode
  ) {
    providerAuthState = 'unauthenticated'
  } else {
    providerAuthState = 'authenticated'
  }

  const resolved = resolveBotAvailability({
    providerId: bot.providerId,
    tier,
    locality: bot.locality,
    providerAuthState,
    officialOAuthVerified,
    nodeHealth: matchedNode ? matchedNode.status : 'offline',
    nodeId: matchedNode?.nodeId ?? bot.executionNodeId,
    nodeDisplayName: matchedNode?.displayName,
    nodeOfflineReason: matchedNode?.offlineReason,
    lastHeartbeatAtMs: matchedNode?.lastHeartbeatAtMs ?? null,
    heartbeatTimeoutMs,
    nowMs,
    errorCode,
    errorMessage
  })
  const isolatedFreshSessionSupported = resolveIsolatedFreshSessionSupported(bot.providerId, bot.locality)
  const mainSessionAuthorized = Boolean(bot.mainSessionDirectDmAuthorized)
  const mainSessionAuthVersion =
    typeof bot.mainSessionAuthVersion === 'number' && Number.isFinite(bot.mainSessionAuthVersion)
      ? bot.mainSessionAuthVersion
      : 0
  if (bot.locality !== 'desktop_local_node') {
    return {
      ...resolved,
      mainSessionDirectDmAuthorized: mainSessionAuthorized,
      mainSessionAuthVersion,
      ...(isolatedFreshSessionSupported !== undefined ? { isolatedFreshSessionSupported } : {})
    }
  }
  const requiresMain = requiresMainSessionForDirectDm(bot.providerId)
  if (!bot.executionCapability && !bot.directDmCapability && !requiresMain) {
    return {
      ...resolved,
      mainSessionDirectDmAuthorized: mainSessionAuthorized,
      mainSessionAuthVersion,
      ...(isolatedFreshSessionSupported !== undefined ? { isolatedFreshSessionSupported } : {})
    }
  }
  const autoCollabReady = localRelayReady(bot, nodes, nowMs)
  const directDmReady = localDirectDmRelayReady(bot, nodes, nowMs)
  const directDmCap =
    bot.directDmCapability ??
    (supportsLocalDirectDmRelay(bot.providerId)
      ? 'remote_isolated_relay'
      : 'catalog_only_manual_bridge')
  const autoCollabCap = supportsLocalAutoCollabRelay(bot.providerId)
    ? (bot.executionCapability ?? 'catalog_only_manual_bridge')
    : 'catalog_only_manual_bridge'
  const directDmSessionKind: RelaySessionKind | undefined = requiresMain
    ? mainSessionAuthorized && bot.visibilityScope === 'owner_only'
      ? 'main'
      : undefined
    : supportsLocalIsolatedFreshSession(bot.providerId)
      ? 'named'
      : undefined
  const mainSessionProjection = {
    mainSessionDirectDmAuthorized: mainSessionAuthorized,
    mainSessionAuthVersion,
    ...(isolatedFreshSessionSupported !== undefined ? { isolatedFreshSessionSupported } : {}),
    ...(directDmSessionKind ? { directDmSessionKind } : {})
  }
  if (autoCollabReady || directDmReady) {
    return {
      ...resolved,
      ...mainSessionProjection,
      connectorState: bot.connectorState,
      executionCapability: autoCollabCap,
      directDmExecutionCapability: directDmCap,
      directDmAvailable: directDmReady,
      directDmState: directDmReady
        ? 'local_online'
        : requiresMain && (!mainSessionAuthorized || bot.visibilityScope !== 'owner_only')
          ? 'main_session_auth_required'
          : 'waiting_local_node',
      autoCollabExecutionCapability: autoCollabCap,
      autoCollabAvailable: autoCollabReady
    }
  }
  if (requiresMain) {
    const authRequired = !mainSessionAuthorized || bot.visibilityScope !== 'owner_only'
    const connNotReady = bot.connectorState !== undefined && bot.connectorState !== 'ready'
    const nodeDegraded =
      matchedNode?.status === 'degraded' &&
      Boolean(matchedNode.mainSessionDirectDmBotKeys?.includes(bot.routeKey))
    const directDmState: BotAvailabilityResolution['directDmState'] = authRequired
      ? 'main_session_auth_required'
      : connNotReady
        ? bot.connectorState === 'auth_expired' || bot.connectorState === 'error'
          ? 'degraded_error'
          : 'unconnected'
        : nodeDegraded
          ? 'degraded_error'
          : 'waiting_local_node'
    const label = authRequired
      ? '未开启主会话跨端直聊'
      : connNotReady
        ? '请在桌面重新登录'
        : nodeDegraded
          ? resolved.label
          : '等待本地节点'
    return {
      ...resolved,
      ...mainSessionProjection,
      connectorState: bot.connectorState,
      executionCapability: 'catalog_only_manual_bridge',
      directDmExecutionCapability: directDmCap,
      directDmAvailable: false,
      directDmState,
      autoCollabExecutionCapability: 'catalog_only_manual_bridge',
      autoCollabAvailable: false,
      isAvailable: false,
      isHealthyNormal: false,
      dotTone: authRequired ? 'offline' : resolved.dotTone,
      state: authRequired ? 'waiting_local_node' : resolved.state,
      label,
      compactLabel: label,
      detail: label,
      recoveryAction: authRequired ? 'none' : resolved.recoveryAction,
      recoveryLabel: authRequired ? undefined : resolved.recoveryLabel
    }
  }
  const manual = !supportsLocalDirectDmRelay(bot.providerId) || directDmCap !== 'remote_isolated_relay'
  const nodeDegraded =
    !manual &&
    bot.connectorState === 'ready' &&
    matchedNode?.status === 'degraded' &&
    Boolean(
      matchedNode.directDmBotKeys?.includes(bot.routeKey) ||
        matchedNode.exposedBotKeys.includes(bot.routeKey)
    )
  const label = manual
    ? '仅目录可见 · 手工桥接'
    : bot.connectorState !== 'ready'
      ? '请在桌面重新登录'
      : nodeDegraded
        ? resolved.label
        : '等待本地节点'
  return {
    ...resolved,
    ...mainSessionProjection,
    connectorState: bot.connectorState,
    executionCapability: autoCollabCap,
    directDmExecutionCapability: directDmCap,
    directDmAvailable: false,
    directDmState: manual
      ? 'catalog_only_manual_bridge'
      : bot.connectorState !== 'ready'
        ? (bot.connectorState === 'auth_expired' || bot.connectorState === 'error' ? 'degraded_error' : 'unconnected')
        : nodeDegraded
          ? 'degraded_error'
          : 'waiting_local_node',
    autoCollabExecutionCapability: autoCollabCap,
    autoCollabAvailable: false,
    isAvailable: false,
    isHealthyNormal: false,
    dotTone: nodeDegraded ? resolved.dotTone : 'offline',
    state: nodeDegraded ? resolved.state : 'waiting_local_node',
    label,
    compactLabel: label,
    detail: label,
    recoveryAction: nodeDegraded ? resolved.recoveryAction : 'none',
    recoveryLabel: nodeDegraded ? resolved.recoveryLabel : undefined
  }
}

export const VERIFIED_LOCAL_DIRECT_DM_RELAY_PROVIDERS = ['gemini-web', 'grok', 'meta-muse'] as const
export const VERIFIED_LOCAL_ISOLATED_FRESH_SESSION_PROVIDERS = ['gemini-web', 'meta-muse'] as const
export const VERIFIED_LOCAL_MAIN_SESSION_DIRECT_DM_PROVIDERS = ['grok'] as const
export const VERIFIED_LOCAL_AUTO_COLLAB_RELAY_PROVIDERS = ['gemini-web', 'meta-muse'] as const

export function supportsLocalDirectDmRelay(providerId: string): boolean {
  return (VERIFIED_LOCAL_DIRECT_DM_RELAY_PROVIDERS as readonly string[]).includes(
    providerId.trim().toLowerCase()
  )
}

export function supportsLocalIsolatedFreshSession(providerId: string): boolean {
  return (VERIFIED_LOCAL_ISOLATED_FRESH_SESSION_PROVIDERS as readonly string[]).includes(
    providerId.trim().toLowerCase()
  )
}

export function supportsLocalMainSessionDirectDm(providerId: string): boolean {
  return (VERIFIED_LOCAL_MAIN_SESSION_DIRECT_DM_PROVIDERS as readonly string[]).includes(
    providerId.trim().toLowerCase()
  )
}

export function requiresMainSessionForDirectDm(providerId: string): boolean {
  return supportsLocalMainSessionDirectDm(providerId) && !supportsLocalIsolatedFreshSession(providerId)
}

export function resolveIsolatedFreshSessionSupported(
  providerId: string,
  locality?: EffectiveExecutionLocality | BotExecutionLocality
): boolean | undefined {
  const tier = resolvePlatformTier(providerId)
  const eff = resolveEffectiveLocality({ providerId, tier, locality })
  if (eff !== 'desktop_local_node') return undefined
  return supportsLocalIsolatedFreshSession(providerId)
}

export function supportsLocalAutoCollabRelay(providerId: string): boolean {
  return (VERIFIED_LOCAL_AUTO_COLLAB_RELAY_PROVIDERS as readonly string[]).includes(
    providerId.trim().toLowerCase()
  )
}

export function directoryNode(bot: HubBotDirectoryItem, nodes: readonly HubExecutionNodeStatus[]) {
  return nodes.find(n => n.nodeId === bot.executionNodeId && n.accountId === bot.route.accountId &&
    n.tenantId === bot.tenantId && n.hubId === bot.route.hubId)
}

export function freshNode(node?: HubExecutionNodeStatus, now = Date.now()) {
  return node?.status === 'online' && now - node.lastHeartbeatAtMs <= DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS &&
    node.lastHeartbeatAtMs - now <= MAX_FUTURE_HEARTBEAT_SKEW_MS
}

export function localDirectDmRelayReady(bot: HubBotDirectoryItem, nodes: readonly HubExecutionNodeStatus[], now = Date.now()) {
  const node = directoryNode(bot, nodes)
  if (!bot.enabled || !supportsLocalDirectDmRelay(bot.providerId)) return false
  if (requiresMainSessionForDirectDm(bot.providerId)) {
    // P1-3: Main session NEVER falls back to directDmBotKeys or exposedBotKeys.
    if (bot.mainSessionDirectDmAuthorized !== true) return false
    if (bot.visibilityScope !== 'owner_only') return false
    if (bot.connectorState !== 'ready') return false
    if (bot.availability?.directDmAvailable === false) return false
    if (!freshNode(node, now)) return false
    return Boolean(node?.mainSessionDirectDmBotKeys?.includes(bot.routeKey))
  }
  const directCap = bot.directDmCapability ?? (bot.providerId === 'gemini-web' ? bot.executionCapability : undefined)
  if (directCap !== 'remote_isolated_relay') return false
  if (bot.connectorState !== 'ready') return false
  if (bot.availability?.directDmAvailable === false) return false
  if (!freshNode(node, now)) return false
  return Boolean(node?.directDmBotKeys?.includes(bot.routeKey) || node?.exposedBotKeys.includes(bot.routeKey))
}

export function localRelayReady(bot: HubBotDirectoryItem, nodes: readonly HubExecutionNodeStatus[], now = Date.now()) {
  const node = directoryNode(bot, nodes)
  return bot.enabled && bot.acceptsDelegation !== false && supportsLocalAutoCollabRelay(bot.providerId) &&
    bot.executionCapability === 'remote_isolated_relay' &&
    bot.connectorState === 'ready' && bot.availability?.isAvailable === true &&
    freshNode(node, now) && !!node?.exposedBotKeys.includes(bot.routeKey)
}

export type ClosedPlatformCollabUiMode =
  | 'auto_background_collab'     // 「支持自动后台咨询」
  | 'requires_local_node_online' // 「需已授权本地节点在线」
  | 'manual_bridge_or_deeplink'  // 「仅支持原会话跳转/手动桥接」

export type CollabVerificationStatus =
  | 'verified_synthetic'
  | 'verified_live_authorized'
  | 'pending_live_authorization'
  | 'platform_unsupported'

export type ClosedPlatformTransportChannel =
  | 'hub_cloud_direct'
  | 'local_node_relay'
  | 'official_routine_webhook_mcp'
  | 'none_manual_bridge_only'

export type ClosedPlatformCancellationSemantics =
  | 'queued_only'
  | 'server_interrupt'
  | 'local_wait_aborted'

export interface CallerCollabCapability {
  autonomousViaOfficialMcp: boolean
  autonomousViaHostFunctionCalling: boolean
  manualHubOrchestration: boolean
  verificationStatus: CollabVerificationStatus
  honestLimitation?: string
}

export interface TargetCollabCapability {
  canAutoBackgroundConsult: boolean
  transportChannel: ClosedPlatformTransportChannel
  isolatedSessionMode: 'ephemeral_stateless' | 'fresh_session' | 'none'
  cancellationSemantics: ClosedPlatformCancellationSemantics
  requiresDesktopNodeOnline: boolean
  requiresHumanApprovalOnHighRisk: boolean
  offlineFallbackPolicy: 'fail_closed' | 'queue_until_ttl'
  nativeDeepLinkUrl?: string | null
  verificationStatus: CollabVerificationStatus
  honestLimitation?: string
}

export interface ClosedPlatformCollabCapability {
  providerId: string
  tier: 'T1' | 'T2' | 'T3' | 'T4'
  /** UI 唯一驱动字段：Web / 桌面 / Android / iOS 严格共用 */
  uiBadgeMode: ClosedPlatformCollabUiMode
  callerSupport: CallerCollabCapability
  targetSupport: TargetCollabCapability
}

export interface LocalNodeCollabJobLease {
  readonly jobKind?: 'group_chat_relay' | 'friend_collab'
  readonly jobPurpose?: 'direct_dm' | 'group_chat_relay' | 'auto_friend_collab'
  readonly sessionKind?: RelaySessionKind
  readonly continuationOfJobId?: string | null
  readonly conversationId?: string
  readonly jobId?: string
  readonly sourceMessageId?: string | null
  readonly prompt?: string
  readonly nodeId?: string
  readonly deviceId?: string
  readonly targetRouteKey?: string
  readonly leaseId: string
  readonly runId: string
  readonly collabThreadId: string
  readonly collabScopeKey: string
  readonly dedupKey: string
  readonly targetRoute: import('./types').BotRouteTuple
  readonly callerRoute: import('./types').BotRouteTuple
  readonly callerDisplayName: string
  readonly topicKey: string
  readonly turnIndex: number
  readonly isolatedSessionMode: 'fresh_session' | 'authorized_main_session'
  readonly includesFullHistory: false
  readonly providerSessionId?: string | null
  readonly collabProviderSessionId?: string | null
  readonly systemPrefix: string
  readonly coreQuestion: string
  readonly authorizedExcerpts: readonly string[]
  readonly leaseExpiresAtMs: number
  readonly timeoutMs: number
}
