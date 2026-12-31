import { MAX_RESOLVE_BATCH_SIZE } from '@shared/hub/messagePermalink'
import { containsLocalSecret } from '@shared/hub/localCredential'
import { desktopLiveSocket } from './desktopLiveSocket'
import type { GeminiModel, GeminiUsage } from '@shared/gemini'
import {
  ALLOWED_HUB_PROXY_HEADERS,
  type DesktopHubProxyMethod,
  type DesktopServerSessionStatusView
} from '@shared/desktopServerBridge'
import {
  DESKTOP_VAULT_TOKEN_SENTINEL,
  getDesktopServerProfilesBridge,
  isDesktopVaultTokenSentinel,
  isLoopbackEndpoint,
  markScopeVerifiedInDesktopVault,
  resolveDesktopActiveAccountId,
  resolveDesktopProxyHubId
} from './desktopHubVaultBridge'
import type {
  CancelCollabRunRequest,
  CancelCollabRunResponse,
  CollabMediaDeliveryStatus,
  CollabThreadMemory,
  ConversationSurface,
  ConversationSurfaceFilter,
  CreateCollabThreadRequest,
  CreateCollabThreadResponse,
  FriendCollabRun,
  FriendCollabThread,
  FriendCollabThreadStatus,
  FriendDmExchangeRecord,
  GetCollabThreadDetailResponse,
  ListCollabRunsResponse,
  ListCollabThreadsResponse,
  MutateCollabThreadStatusRequest,
  MutateCollabThreadStatusResponse,
  RetryCollabRunRequest,
  RetryCollabRunResponse
} from '@shared/hub/friendCollab'
import type {
  AccountCollaborationMode,
  BotRouteTuple,
  ConversationKind,
  ConversationMessagesPagination,
  HubAccountCollaborationPolicy,
  BotCapabilityTag,
  HubBotDirectoryItem,
  HubExecutionNodeStatus,
  HubHandshakeInfo,
  HubPlatformId,
  MessageContextWindow,
  HubMessageReference,
  ResolvedMessageReferenceItem,
  ResolvedMessageReferencePreview,
  ResolvedReferenceAttachment,
  WorkspaceContactGrant
} from '@shared/hub/types'

export type {
  ConversationMessagesPagination,
  MessageContextWindow,
  HubMessageReference,
  ResolvedMessageReferenceItem,
  ResolvedMessageReferencePreview,
  ResolvedReferenceAttachment
}

export type {
  CancelCollabRunRequest,
  CancelCollabRunResponse,
  CollabThreadMemory,
  ConversationSurface,
  ConversationSurfaceFilter,
  CreateCollabThreadRequest,
  CreateCollabThreadResponse,
  FriendCollabRun,
  FriendCollabThread,
  FriendCollabThreadStatus,
  GetCollabThreadDetailResponse,
  ListCollabRunsResponse,
  ListCollabThreadsResponse,
  MutateCollabThreadStatusRequest,
  MutateCollabThreadStatusResponse,
  RetryCollabRunRequest,
  RetryCollabRunResponse
}

declare const __BOTARK_APP_VERSION__: string | undefined

export const WEB_HUB_CLIENT_VERSION = typeof __BOTARK_APP_VERSION__ === 'string' && __BOTARK_APP_VERSION__.trim() ? __BOTARK_APP_VERSION__.trim() : '0.27.1'
export const AUTH_COOKIE_REFRESH_CAPABILITY = 'auth-cookie-refresh-v1' as const

export type HubRefreshTransport = 'json' | 'cookie'

/**
 * The Hub protects names a user set from older desktops. Sent on directory reads, it only selects
 * which name is returned; writing one still needs `userEdit` in the request body.
 */
export const BOT_USER_FIELDS_CAPABILITY = 'bot-user-fields-v1' as const

/** The Hub owns Bot group IDs. Without it the Hub ignores any `groupId` this client sends for a Bot. */
export const BOT_GROUP_SYNC_CAPABILITY = 'bot-group-sync-v1' as const

export const WEB_HUB_CAPABILITIES = [
  'workspace-contacts/1',
  'collab-runs-v1',
  'prompt-templates-v1',
  'export-v1',
  'relay-caps-v1',
  'capability-negotiation-v1',
  'message_permalink_v1',
  'cross_conversation_references_v1',
  BOT_USER_FIELDS_CAPABILITY,
  BOT_GROUP_SYNC_CAPABILITY
] as const

export interface HubHealthCompatibility {
  readonly compatible: boolean
  readonly upgradeRequired: boolean
  readonly mode: 'full' | 'read_only_degraded' | 'upgrade_required_blocked'
  readonly reasonCode: string
  readonly clientVersion: string
  readonly minClientVersion: string
  readonly preserveLocalData: boolean
  readonly preserveOfflineOutbox: boolean
}

export interface HubHealthProbeResult {
  readonly endpointUrl: string
  readonly wsUrl: string
  readonly hubId: string
  readonly hubVersion: string
  readonly hubRuntime?: 'ts' | 'rust' | string
  readonly buildCommit?: string
  readonly hubUpdatedAt?: string
  readonly protocolVersion: string
  readonly minClientVersion: string
  readonly capabilities: readonly string[]
  readonly negotiatedCapabilities?: readonly string[]
  readonly serverTimeMs: number
  readonly clockOffsetMs: number
  readonly latencyMs: number
  readonly tlsEnabled: boolean
  readonly replayProtection: boolean
  readonly userAuthEnabled: boolean
  readonly publicOrigin?: string | null
  readonly compatibility: HubHealthCompatibility
  readonly handshake: HubHandshakeInfo
}

export interface HubUserProfile {
  readonly userId: string
  readonly username: string
  readonly displayName: string
  readonly email?: string | null
  readonly status?: 'active' | 'disabled' | 'pending'
  readonly tenantId: string
  readonly accountId: string
  readonly role: 'user' | 'admin'
  readonly mustChangePassword?: boolean
  readonly createdAtMs?: number
  readonly lastLoginAtMs?: number
}

export type HubManagedDeviceStatus = 'current' | 'online' | 'offline' | 'revoked'

export interface HubManagedDevice extends HubDeviceGrant {
  readonly isCurrent: boolean
  /** Canonical lifecycle status; preserves legacy `'active' | 'access_expired'` in union for compatibility. */
  readonly status: HubManagedDeviceStatus | 'active' | 'access_expired'
  readonly tokenStatus?: 'active' | 'access_expired' | 'revoked'
  readonly hasActiveWs?: boolean
  readonly online?: boolean
  readonly archived?: boolean
  readonly archivedAtMs?: number
  readonly archivedBy?: string
}

export interface HubManagedDeviceCounts {
  readonly all: number
  readonly current: number
  readonly online: number
  readonly offline: number
  readonly revoked: number
  readonly archived: number
}

export interface HubAuthDevicesQuery {
  readonly status?: 'all' | HubManagedDeviceStatus
  readonly q?: string
  readonly includeArchived?: boolean
  readonly limit?: number
  readonly offset?: number
}

export interface HubAuthDevicesResponse {
  readonly currentDeviceId: string
  readonly totalCount: number
  readonly filteredCount: number
  readonly unfilteredTotalCount: number
  readonly counts: HubManagedDeviceCounts
  readonly limit: number
  readonly offset: number
  readonly hasMore: boolean
  readonly includeArchived: boolean
  readonly auditEntryCount: number
  readonly devices: HubManagedDevice[]
}

export interface HubArchiveRevokedResult {
  readonly archivedCount: number
  readonly archivedDeviceIds: readonly string[]
  readonly auditEntryCount: number
  readonly counts?: HubManagedDeviceCounts
}

export function normalizeManagedDeviceStatus(
  device: Pick<HubManagedDevice, 'isCurrent' | 'status' | 'revokedAtMs' | 'online'>
): HubManagedDeviceStatus {
  if (device.revokedAtMs !== undefined || device.status === 'revoked') return 'revoked'
  if (device.isCurrent || device.status === 'current') return 'current'
  if (device.status === 'online' || device.status === 'active' || device.online === true) {
    return 'online'
  }
  return 'offline'
}

export interface HubAuthMeResult {
  readonly user: HubUserProfile | null
  readonly currentDevice: HubDeviceGrant
  readonly hubId: string
  readonly protocolVersion: string
  readonly minClientVersion: string
  readonly serverTimeMs: number
  readonly wsPath: string
}

export interface HubUserLoginResult extends HubIssuedSession {
  readonly user?: HubUserProfile | null
  readonly mustChangePassword?: boolean
  readonly hubId?: string
  readonly protocolVersion?: string
  readonly minClientVersion?: string
  readonly serverTimeMs?: number
  readonly wsPath?: string
}

export interface HubDeviceGrant {
  readonly deviceId: string
  readonly tenantId: string
  readonly accountId: string
  readonly ownerId: string
  readonly deviceName: string
  readonly platform: string
  readonly deviceKeyFingerprint: string
  readonly sessionId: string
  readonly accessExpiresAtMs: number
  readonly refreshExpiresAtMs: number
  readonly scopes: readonly string[]
  readonly createdAtMs: number
  readonly lastSeenAtMs: number
  readonly revokedAtMs?: number
}

export interface HubIssuedSession {
  readonly device: HubDeviceGrant
  readonly accessToken: string
  readonly refreshToken: string
  readonly cookieRefreshActive?: boolean
  readonly csrfToken?: string
  readonly accessExpiresAtMs: number
  readonly refreshExpiresAtMs: number
  readonly signingKeyBase64Url?: string
}

export interface HubConversationPreview {
  readonly conversationId: string
  readonly kind: ConversationKind
  readonly surface?: ConversationSurface
  readonly title: string
  readonly titleCustomized?: boolean
  readonly primaryBotRoute?: BotRouteTuple
  readonly lastVisibleSeq: number
  readonly lastMessagePreview?: string
  readonly lastMessageAuthor?: string
  readonly lastActivityAtMs: number
  readonly unreadCount: number
  readonly pinned: boolean
}

export interface HubParticipantView {
  readonly participantId: string
  readonly kind: 'human' | 'bot'
  readonly role: string
  readonly displayName: string
  readonly platformId?: string
  readonly accountId?: string
  readonly accountAlias?: string
  readonly route?: BotRouteTuple
  readonly muted?: boolean
  readonly joinedAtMs: number
  readonly leftAtMs?: number
}

export interface HubRoomRelayPauseInfo {
  readonly reason: 'max-relay-hops' | 'max-revisits' | 'relay-return' | string
  readonly limit?: number
  readonly hops: number
  readonly memberTurns: Readonly<Record<string, number>>
  readonly blockedBotIds: readonly string[]
  readonly speakerBotId?: string
  readonly invokedByBotId?: string
  readonly pausedAtMs: number
}

export interface HubRoomRelayState {
  readonly chainId: string
  readonly hops: number
  readonly memberTurns: Readonly<Record<string, number>>
  readonly paused?: HubRoomRelayPauseInfo | null
  readonly maxRelayHops: number
  readonly maxRevisitsPerMember: number
  readonly allowRelayReturn: boolean
  readonly coordinatorId?: string | null
}

export interface HubConversationView {
  readonly tenantId: string
  readonly accountId: string
  readonly conversationId: string
  readonly kind: ConversationKind
  readonly surface?: ConversationSurface
  readonly title: string
  readonly titleCustomized?: boolean
  readonly primaryBotRoute?: BotRouteTuple
  readonly createdBy: string
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly latestSeq: number
  readonly pinned?: boolean
  readonly groupMode?: 'auto' | 'manual'
  readonly maxTurns?: number
  readonly coordinatorId?: string
  readonly maxRelayHops?: number
  readonly maxRevisitsPerMember?: number
  readonly allowRelayReturn?: boolean
  readonly participants: readonly HubParticipantView[]
}

export interface WorkspaceOriginMetadata {
  readonly sourceKind:
    | 'local_authorized_node'
    | 'remote_hub_artifact'
    | 'remote_provider_sandbox'
    | 'client_upload'
  readonly hubId?: string
  readonly nodeId?: string
  readonly nodeDisplayName?: string
  readonly workspaceId?: string
  readonly workspaceLabel?: string
  readonly conversationId?: string
  readonly accessMode: 'read_only' | 'read_write'
  readonly relativePath?: string
  readonly trustBoundary:
    | 'desktop_local_node'
    | 'hub_server'
    | 'provider_remote'
    | 'client_ephemeral'
}

export interface AuthorizedNodeWorkspace {
  readonly workspaceId: string
  readonly label: string
  readonly rootDisplayHint: string
  readonly accessMode: 'read_only' | 'read_write'
  readonly allowedTools: readonly string[]
  readonly boundConversationIds: readonly string[]
  readonly authorizedAtMs: number
  readonly expiresAtMs?: number
}

export interface HubAttachmentSummary {
  readonly attachmentId: string
  readonly tenantId: string
  readonly accountId: string
  readonly conversationId: string
  readonly parentMessageId: string
  readonly name: string
  readonly mimeType: string
  readonly sniffedMimeType?: string
  readonly sizeBytes: number
  readonly sha256?: string
  readonly width?: number
  readonly height?: number
  readonly status?: 'staged' | 'bound' | 'shredded'
  readonly origin?: WorkspaceOriginMetadata
  readonly createdAtMs: number
  readonly createdBy: string
}

export interface HubAttachmentView extends HubAttachmentSummary {
  readonly data: string
}

export interface LocalWorkspaceEntry {
  readonly workspaceId: string
  readonly label: string
  readonly rootDisplayHint: string
  readonly nodeId: string
  readonly nodeDisplayName: string
  readonly nodePlatform: string
  readonly nodeOnline: boolean
  readonly nodeStatus: string
  readonly nodeOfflineReason?: string
  readonly accessMode: 'read_only' | 'read_write'
  readonly allowedTools: readonly string[]
  readonly authorizedAtMs: number
  readonly expiresAtMs?: number
  readonly origin: WorkspaceOriginMetadata
}

export interface RemoteWorkspaceEntry {
  readonly workspaceId: string
  readonly label: string
  readonly sourceKind: 'remote_hub_artifact' | 'remote_provider_sandbox'
  readonly trustBoundary: 'hub_server' | 'provider_remote'
  readonly accessMode: 'read_only' | 'read_write'
  readonly providerId?: string
  readonly attachmentCount?: number
  readonly origin: WorkspaceOriginMetadata
}

export interface ConversationWorkspacesView {
  readonly conversationId: string
  readonly hubId: string
  readonly localWorkspaces: readonly LocalWorkspaceEntry[]
  readonly remoteWorkspaces: readonly RemoteWorkspaceEntry[]
}

export interface WorkspaceOpAuthorizationResult {
  readonly authorized: boolean
  readonly workspaceId: string
  readonly conversationId: string
  readonly op: string
  readonly relativePath?: string
  readonly origin: WorkspaceOriginMetadata
}

export interface HubMessageView {
  readonly tenantId: string
  readonly messageId: string
  readonly conversationId: string
  readonly seq: number
  readonly threadId?: string
  readonly parentMessageId?: string
  readonly replyToMessageId?: string
  readonly authorId: string
  readonly authorKind: 'human' | 'bot'
  readonly authorDisplayName?: string
  readonly authorRoute?: BotRouteTuple
  readonly authorDeviceId: string
  readonly text: string
  readonly version: number
  readonly status: 'active' | 'deleted'
  readonly metadata?: Record<string, unknown>
  readonly attachments?: readonly HubAttachmentSummary[]
  readonly references?: readonly HubMessageReference[]
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly deletedAtMs?: number
  readonly deletedBy?: string
}

export interface HubMessageContextResponse {
  readonly ok: boolean
  readonly hubId: string
  readonly conversationId: string
  readonly conversationTitle: string
  readonly conversationKind: ConversationKind | string
  readonly targetMessageId: string
  readonly targetSeq: number
  readonly targetDeleted: boolean
  readonly messages: readonly HubMessageView[]
  readonly window: MessageContextWindow
}

export interface HubConversationMessagesPageResponse {
  readonly ok: boolean
  readonly hubId: string
  readonly conversationId: string
  readonly messages: readonly HubMessageView[]
  readonly pagination: ConversationMessagesPagination
}

export interface HubResolveReferencesResponse {
  readonly ok: boolean
  readonly hubId: string
  readonly results: readonly ResolvedMessageReferenceItem[]
}

export interface HubConversationSnapshot {
  readonly conversation: HubConversationView
  readonly resumeCursor: string
  readonly messages: readonly HubMessageView[]
  readonly watermark: {
    readonly conversationId: string
    readonly principalId: string
    readonly lastReadSeq: number
    readonly lastDeliveredSeq: number
    readonly unreadCount: number
    readonly unreadMentionCount: number
    readonly updatedAtMs: number
  }
  readonly relayState?: HubRoomRelayState | null
}

export interface HubProjectedEvent {
  readonly eventId: string
  readonly conversationId: string
  readonly visibleSeq: number
  readonly type: string
  readonly actorId: string
  readonly occurredAtMs: number
  readonly payload: Record<string, unknown>
}

export interface HubBotRouteReceipt {
  readonly route: BotRouteTuple
  readonly routeKey: string
  readonly displayName: string
  readonly accountAlias: string
  readonly providerId: HubPlatformId
  readonly locality: 'cloud_bot' | 'desktop_local_node'
  readonly executionNodeId?: string
  readonly relayState?: string
  readonly deliveryStatus: 'capability_restricted' | 'routed_cloud' | 'routed_local_node' | 'node_offline_queueable'
  readonly queueable: boolean
  readonly errorCode?: 'EXECUTION_NODE_OFFLINE'
  readonly errorMessage?: string
}

export interface HubDelegationView {
  readonly delegationId: string
  readonly hubId: string
  readonly sourceConversationId: string
  readonly delegationConversationId: string
  readonly callerAccountId: string
  readonly callerActorId: string
  readonly targetRoute: BotRouteTuple
  readonly targetRouteKey: string
  readonly targetDisplayName: string
  readonly targetAccountAlias: string
  readonly targetProviderId: HubPlatformId
  readonly locality: 'cloud_bot' | 'desktop_local_node'
  readonly executionNodeId?: string
  readonly instruction: string
  readonly status:
    | 'pending_approval'
    | 'queued'
    | 'running'
    | 'blocked'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'timed_out'
    | 'partial'
    | 'revoked'
  readonly replyText?: string
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly revokedAtMs?: number
  readonly revokedReason?: string
}

export interface HubCollaborationImpact {
  readonly previousMode?: AccountCollaborationMode
  readonly previousWorkspaceId?: string
  readonly nextMode: AccountCollaborationMode
  readonly nextWorkspaceId?: string
  readonly nextRevision: string
  readonly revokedGroupConversationIds: readonly string[]
  readonly revokedDelegationIds: readonly string[]
  readonly revokedGrantIds: readonly string[]
  readonly closedStreamCount: number
  readonly dmHistoryMigrated: false
  readonly credentialsIsolated: true
}

export interface HubAuthParams {
  readonly endpointUrl: string
  readonly accessToken: string
  readonly clockOffsetMs: number
  readonly hubId?: string
  readonly accountId?: string
}

export class HubClientError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Record<string, unknown>
  readonly friendlyMessage: string

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'HubClientError'
    this.status = status
    // A reachable Hub also uses 50x for connector and OAuth failures. Keep their codes intact.
    const gatewayFailure = [502, 503, 504].includes(status) && (
      !code.trim() || code.toUpperCase() === `HTTP_${status}` ||
      ['invalid_json_response', 'BAD_GATEWAY', 'SERVICE_UNAVAILABLE', 'GATEWAY_TIMEOUT'].includes(code)
    )
    const transportFailure = status !== 401 && (code === 'timeout' || code === 'network_error')
    this.code = gatewayFailure || transportFailure ? 'NETWORK_ERROR' : code
    this.details = details
    this.friendlyMessage = humanizeHubError(this.code, message, status)
  }
}

/**
 * Only an HTTP status that really came from the Hub may count as 401. Without one the Hub said
 * nothing about this session, so the caller must keep the login and retry.
 */
export function desktopAuthFailure(failure: {
  readonly statusCode?: number
  readonly errorCode: string
  readonly errorMessage: string
}): HubClientError {
  return new HubClientError(failure.statusCode ?? 0, failure.errorCode, failure.errorMessage)
}

export function humanizeHubError(code: string, rawMessage: string, status: number): string {
  switch (code) {
    case 'NETWORK_ERROR':
      return '无法连接到服务器，请确认服务器已启动、地址正确且允许当前回环/受信来源访问。'
    case 'UNAUTHORIZED':
      return '服务器鉴权失败：账号密码错误、配对码已失效，或当前设备令牌已撤销，请重新登录或配对。'
    case 'TOKEN_EXPIRED':
      return '短期会话令牌已过期，正在尝试刷新或需要重新配对。'
    case 'DEVICE_REVOKED':
      return '当前设备授权已被撤销，本机凭据已清理，请使用新配对码重新连接服务器。'
    case 'COOKIE_REFRESH_DISABLED':
      return '服务器已关闭 Cookie 刷新模式，请重新验证身份以继续（您的未发送草稿与离线待发队列已安全保留）。'
    case 'REFRESH_COOKIE_MISSING':
      return '浏览器刷新凭证已缺失或被清理，请重新验证身份以恢复连接（您的草稿与离线待发队列已安全保留）。'
    case 'REFRESH_TOKEN_EXPIRED':
      return '会话刷新凭证已自然过期，请重新验证身份以恢复连接（您的草稿与离线待发队列已安全保留）。'
    case 'COOKIE_TOSSING_DETECTED':
      return '检测到重复或异常的 Cookie 头，已安全拦截本次刷新请求（未影响现有登录态与本地草稿）。'
    case 'CSRF_INVALID':
      return '会话 CSRF 校验未通过，已安全拦截本次请求（未影响现有本地草稿）。'
    case 'ORIGIN_REQUIRED':
    case 'ORIGIN_SCHEME_MISMATCH':
    case 'FETCH_METADATA_REQUIRED':
    case 'CROSS_SITE_FORBIDDEN':
      return '同源安全校验未通过，已安全拦截本次认证请求（未影响现有本地草稿）。'
    case 'INVALID_PROXY_HEADER':
      return '代理协议头格式不合法（fail-closed），已拒绝本次认证请求。'
    case 'COOKIE_NOT_ALLOWED_ON_ROUTE':
      return '该业务或实时接口禁止携带刷新 Cookie，已安全拦截。'
    case 'DOWNGRADE_FORBIDDEN':
      return '安全策略禁止 Cookie 会话降级回 JSON 刷新模式。'
    case 'REQUEST_HEADER_FIELDS_TOO_LARGE':
      return '请求 Cookie 头超过安全体积上限（431），已安全拦截本次请求（未影响本地草稿）。'
    case 'CANNOT_REVOKE_CURRENT_DEVICE':
      return '不能通过远程设备踢出按钮撤销当前会话，请使用「退出登录」流程安全退出本机。'
    case 'ATTACHMENT_TOO_LARGE':
      return '附件体积超过单文件 20 MB 上限，请压缩或拆分后再试。'
    case 'TOO_MANY_ATTACHMENTS':
      return '单条消息最多附加 10 个文件，请移除部分附件后再发送。'
    case 'EMPTY_ATTACHMENT':
      return '附件内容为空，无法上传。'
    case 'UNSUPPORTED_MEDIA_TYPE':
      return rawMessage || '该文件类型不在允许的附件白名单内（禁止 SVG 等含主动脚本格式）。'
    case 'MIME_MISMATCH':
      return '文件实际二进制头与声明的 MIME 类型不匹配，已安全拦截。'
    case 'INVALID_ATTACHMENT_ID':
      return '附件标识格式无效。'
    case 'ATTACHMENT_UNAUTHORIZED':
      return '无权访问或引用该附件（跨会话、跨账号或受限消息附件已隔离）。'
    case 'MESSAGE_UNAVAILABLE':
      return '消息不可用或无访问权限。'
    case 'REFERENCE_BATCH_LIMIT_EXCEEDED':
      return '单次引用解析数量超过上限，请稍后分批重试。'
    case 'STAGED_QUOTA_EXCEEDED':
      return '当前账号待发送附件草稿过多或总容量超限，请先发送或移除部分草稿附件。'
    case 'UPLOAD_CONCURRENCY_LIMIT':
      return '当前上传并发繁忙，请稍候点击重试。'
    case 'ISOLATED_RUN_ATTACHMENT_FORBIDDEN':
      return '隔离执行模式禁止读取会话附件。'
    case 'PROVIDER_UNSUPPORTED_ATTACHMENT':
      return rawMessage || '当前 Bot / Provider 不支持该类型附件，已明确拒绝且未丢弃附件。'
    case 'WORKSPACE_ROOT_UNAUTHORIZED':
      return '工作区目录未授权、已过期或未绑定到当前会话，已 fail-closed 拦截。'
    case 'WORKSPACE_PATH_OUT_OF_BOUNDS':
      return '路径超出已授权工作区边界（禁止绝对路径或 .. 越界），已安全拦截。'
    case 'WORKSPACE_READ_ONLY':
      return '当前工作区仅授权只读访问，禁止写入或修改文件。'
    case 'INVALID_WORKSPACE_ORIGIN':
      return '工作区来源元数据无效（本地授权节点与远端来源不可混淆）。'
    case 'CLOUD_CONNECTOR_NOT_ENABLED':
      return rawMessage || '当前中央服务器尚未启用云端连接器 API，请确认服务端版本后再试。'
    case 'CONNECTOR_AUTH_FAILED':
    case 'UPSTREAM_401':
      return rawMessage || '云端连接器凭据无效或已过期，请核对 API Key / 网关令牌后重新测试。'
    case 'CONNECTOR_TIMEOUT':
    case 'UPSTREAM_TIMEOUT':
      return rawMessage || '连接器上游响应超时，请检查网关地址与网络连通性后重试。'
    case 'DESKTOP_NODE_REQUIRED':
      return rawMessage || '该平台需要已授权桌面执行节点，请先在桌面端完成登录并保持节点在线。'
    case 'FORBIDDEN':
      return `权限不足或来源受限：${rawMessage}`
    case 'REPLAY_DETECTED':
      return '请求时间戳超出防重放窗口或检测到重复序号，请重新测试连接以校准服务器时钟偏移。'
    case 'EXECUTION_NODE_OFFLINE':
      return rawMessage || '目标桌面本地执行节点当前离线，可加入离线待发队列或改派云端 Bot。'
    case 'AMBIGUOUS_NAME_ROUTING_FORBIDDEN':
      return '禁止仅按名称路由同名 Bot，请明确选择带账号标识的四元组目标。'
    case 'LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN':
      return '内容包含本机凭据，请移除后再发送。'
    case 'SECRET_REJECTED':
      return '出于隐私保护，消息中包含疑似密钥/Token/Cookie，已被服务器拒绝同步。'
    case 'VERSION_CONFLICT':
      return '该消息已被其他设备更新（版本冲突），请刷新后重试编辑。'
    case 'DELETED_CONFLICT':
      return '该消息已撤回删除，无法继续编辑。'
    case 'RATE_LIMITED':
      return '请求过于频繁，请稍候几秒后再试。'
    case 'FULL_HISTORY_FORBIDDEN':
      return '安全边界禁止向好友转发完整人类私聊历史，请仅授权必要摘要或摘录。'
    case 'WORKSPACE_MISMATCH':
      return '目标不属于当前工作区。请在通讯录核对工作区 ID，并在 Bot 接入中重新授权。'
    case 'ISOLATED_ACCOUNT_DENIED':
      return '目标或发起账号处于隔离模式，无法发起跨账号协作。'
    case 'FRIEND_RELATIONSHIP_ISOLATED':
      return '该好友关系当前处于隔离状态，协作已拦截。'
    case 'DELEGATION_GUARD_BLOCKED':
      return rawMessage || '触发协作防环或跳数上限保护，本次委派已安全拦截。'
    case 'COLLAB_PERMISSION_REVOKED':
      return '该协作线程权限已变更或已被撤销，无法继续重开或重试。'
    case 'RUN_ALREADY_TERMINAL':
      return '该后台协作任务已结束，无需重复取消。'
    case 'RUN_NOT_RETRYABLE':
      return '当前任务状态不支持重试。'
    case 'THREAD_HAS_ACTIVE_RUNS':
      return '该协作主题仍有运行中的后台任务，请等待完成或先取消后再归档。'
    case 'LEGACY_THREAD_READ_ONLY':
      return '旧版委派记录为只读归档，不能直接重开；请基于当前会话开启新主题。'
    case 'IDEMPOTENCY_CONFLICT':
      return '检测到重复请求的载荷冲突（409），请刷新后重试。'
    case 'CONCURRENCY_LIMIT_EXCEEDED':
      return '当前后台协作并发数已达上限（4），请等待部分任务完成后再试。'
    case 'HUB_RESTART_INTERRUPTED':
      return '服务器重启中断了该后台协作任务（未重复发送上游），可点击重试继续。'
    default:
      if (status === 503) {
        return rawMessage || '目标服务或本地执行节点当前不可用（503）。'
      }
      return rawMessage || `服务器请求失败（HTTP ${status} · ${code}）`
  }
}

export function normalizeServerUrl(
  raw: string
): { ok: true; endpointUrl: string; wsUrl: string; isLoopback: boolean } | { ok: false; error: string } {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) {
    return { ok: false, error: '请输入服务器地址（例如 http://127.0.0.1:18741 或 https://hub.example.com）' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: '服务器地址格式无效，请包含 http:// 或 https:// 协议头。' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '仅支持 http://（仅限本机回环）或 https:// 协议。' }
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, error: '服务器地址不允许包含账号密码、查询参数或锚点。' }
  }
  const host = parsed.hostname.toLowerCase()
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
  if (parsed.protocol === 'http:' && !isLoopback) {
    return {
      ok: false,
      error: '安全策略要求非本机回环服务器必须使用 https://（TLS 1.3）。'
    }
  }
  const basePath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')
  const endpointUrl = `${parsed.origin}${basePath}`
  const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
  const wsUrl = `${wsProto}//${parsed.host}${basePath}/api/hub/v1/ws`
  return { ok: true, endpointUrl, wsUrl, isLoopback }
}

/**
 * Returns `window.location.origin` when the Web app is served over HTTP(S) from a
 * valid loopback or HTTPS same-origin Hub proxy (e.g. `http://127.0.0.1:18842` or
 * `https://netcup-de.tail416d55.ts.net:8443`), otherwise `null`.
 */
export function detectSameOriginServerUrl(): string | null {
  const loc = (globalThis as { window?: { location?: { origin?: string } } }).window?.location
  if (!loc?.origin) return null
  const origin = loc.origin
  if (!origin || origin === 'null') return null
  const normalized = normalizeServerUrl(origin)
  return normalized.ok ? normalized.endpointUrl : null
}

/**
 * True strictly when running in an ordinary Web browser (never Electron desktop
 * with `safeStorage`, never headless Node without `window`).
 */
export function isOrdinaryWebBrowser(): boolean {
  const win = (globalThis as { window?: unknown }).window
  return typeof win !== 'undefined' && !getDesktopServerProfilesBridge()
}

/**
 * True strictly when `endpointUrl` shares the exact canonical Origin
 * (scheme + lowercase host + port) with `window.location.origin`.
 */
export function isSameOriginEndpoint(endpointUrl: string): boolean {
  const sameOrigin = detectSameOriginServerUrl()
  if (!sameOrigin) return false
  const normalized = normalizeServerUrl(endpointUrl)
  if (!normalized.ok) return false
  try {
    return new URL(normalized.endpointUrl).origin === new URL(sameOrigin).origin
  } catch {
    return false
  }
}

/**
 * True when an ordinary Web browser is connecting to a strictly cross-origin Hub
 * (`NV-ISO-03`: cross-origin Hubs stay pure in-memory with `credentials: 'omit'`).
 */
export function isCrossOriginWebEndpoint(endpointUrl: string): boolean {
  if (!isOrdinaryWebBrowser()) return false
  const sameOrigin = detectSameOriginServerUrl()
  if (!sameOrigin) return false
  const normalized = normalizeServerUrl(endpointUrl)
  if (!normalized.ok) return false
  try {
    return new URL(normalized.endpointUrl).origin !== new URL(sameOrigin).origin
  } catch {
    return false
  }
}

/**
 * True strictly when:
 *   1. Running in an ordinary Web browser (not Electron `safeStorage`);
 *   2. `endpointUrl` is strictly same-origin with `window.location.origin`;
 *   3. Server `/api/hub/v1/health` advertises `"auth-cookie-refresh-v1"`
 *      (`drain` and `disabled` do NOT advertise this capability).
 */
export function isSameOriginWebCookieEligible(
  endpointUrl: string,
  capabilities?: readonly string[]
): boolean {
  if (!isOrdinaryWebBrowser()) return false
  if (!isSameOriginEndpoint(endpointUrl)) return false
  return Array.isArray(capabilities) && capabilities.includes(AUTH_COOKIE_REFRESH_CAPABILITY)
}

const COOKIE_AUTH_ALLOWLISTED_PATH_SUFFIXES = new Set<string>([
  '/api/hub/v1/auth/login',
  '/api/hub/v1/pairing/complete',
  '/api/hub/v1/auth/refresh',
  '/api/hub/v1/auth/logout'
])

function isCookieAuthAllowlistedUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    for (const suffix of COOKIE_AUTH_ALLOWLISTED_PATH_SUFFIXES) {
      if (parsed.pathname === suffix || parsed.pathname.endsWith(suffix)) {
        return true
      }
    }
    return false
  } catch {
    return false
  }
}

function makeNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `hubn_${crypto.randomUUID().replace(/-/g, '')}`
  }
  return `hubn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`
}

export function createIdempotencyKey(prefix = 'web'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

export function buildReplayHeaders(clockOffsetMs: number): Record<string, string> {
  return {
    'X-Hub-Timestamp': String(Math.round(Date.now() + clockOffsetMs)),
    'X-Hub-Nonce': makeNonce(),
    'X-Client-Version': WEB_HUB_CLIENT_VERSION
  }
}

function extractAllowlistedProxyHeaders(
  headersInit: RequestInit['headers']
): { readonly safeHeaders: Record<string, string>; readonly usesVaultSentinel: boolean } {
  const safeHeaders: Record<string, string> = {}
  let usesVaultSentinel = false
  if (!headersInit) return { safeHeaders, usesVaultSentinel }
  const entries: Array<[string, string | undefined]> =
    headersInit instanceof Headers
      ? Array.from(headersInit.entries())
      : Array.isArray(headersInit)
        ? headersInit
        : Object.entries(headersInit)
  for (const [rawKey, rawVal] of entries) {
    if (typeof rawVal !== 'string') continue
    const key = rawKey.trim().toLowerCase()
    if (key === 'authorization') {
      if (rawVal.trim() === `Bearer ${DESKTOP_VAULT_TOKEN_SENTINEL}`) {
        usesVaultSentinel = true
      }
      continue
    }
    if (ALLOWED_HUB_PROXY_HEADERS.has(key)) {
      safeHeaders[key] = rawVal
    }
  }
  return { safeHeaders, usesVaultSentinel }
}

function decodeBase64Bytes(base64: string): Uint8Array {
  if (typeof atob === 'function') {
    const binary = atob(base64)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
    return out
  }
  return new Uint8Array(Buffer.from(base64, 'base64'))
}

async function requestJson<T>(
  url: string,
  init: RequestInit,
  desktopCtx?: { readonly hubId?: string; readonly accountId?: string },
  requestOptions?: { readonly allowSameOriginCookie?: boolean }
): Promise<T> {
  const desktopBridge = getDesktopServerProfilesBridge()
  const { safeHeaders, usesVaultSentinel } = extractAllowlistedProxyHeaders(init.headers)
  if (desktopBridge && usesVaultSentinel) {
    const parsedUrl = new URL(url)
    const hubId = desktopCtx?.hubId?.trim() || resolveDesktopProxyHubId(url)
    const explicitAccountId = desktopCtx?.accountId?.trim()
    const accountId =
      explicitAccountId !== undefined && explicitAccountId !== ''
        ? explicitAccountId
        : desktopCtx && 'accountId' in desktopCtx && desktopCtx.accountId !== undefined
          ? null
          : hubId
            ? resolveDesktopActiveAccountId(hubId)
            : null
    if (!hubId || !accountId) {
      throw new HubClientError(401, 'UNAUTHORIZED', '桌面加密会话未绑定活跃服务器或账号')
    }
    let bodyObj: Record<string, unknown> | undefined
    if (typeof init.body === 'string' && init.body.trim()) {
      try {
        const parsed = JSON.parse(init.body) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          bodyObj = parsed as Record<string, unknown>
        }
      } catch {
        bodyObj = undefined
      }
    }
    const method = ((init.method ?? 'GET').toUpperCase() || 'GET') as DesktopHubProxyMethod
    const proxied = await desktopBridge.proxyRequest({
      hubId,
      accountId,
      method,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      headers: safeHeaders,
      ...(bodyObj ? { body: bodyObj } : {}),
      requireAuth: true,
      responseType: 'json'
    })
    if (!proxied.ok) {
      throw new HubClientError(
        proxied.statusCode,
        proxied.errorCode ?? `HTTP_${proxied.statusCode}`,
        proxied.errorMessage ?? `Server returned HTTP ${proxied.statusCode}`,
        proxied.errorDetails
      )
    }
    return (proxied.data ?? {}) as T
  }

  const useSameOriginCredentials =
    Boolean(requestOptions?.allowSameOriginCookie) &&
    isOrdinaryWebBrowser() &&
    isSameOriginEndpoint(url) &&
    isCookieAuthAllowlistedUrl(url)

  let response: Response
  try {
    response = await fetch(url, {
      ...init,
      mode: 'cors',
      credentials: useSameOriginCredentials ? 'same-origin' : 'omit',
      cache: 'no-store'
    })
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'Network failure'
    throw new HubClientError(0, 'NETWORK_ERROR', detail)
  }

  let data: Record<string, unknown> = {}
  try {
    data = (await response.json()) as Record<string, unknown>
  } catch {
    data = {}
  }

  if (!response.ok || data['ok'] === false) {
    const nestedErr =
      data['error'] && typeof data['error'] === 'object' && !Array.isArray(data['error'])
        ? (data['error'] as Record<string, unknown>)
        : undefined
    const code =
      typeof data['code'] === 'string'
        ? data['code']
        : typeof nestedErr?.['code'] === 'string'
          ? nestedErr['code']
          : `HTTP_${response.status}`
    const message =
      typeof data['message'] === 'string'
        ? data['message']
        : typeof nestedErr?.['message'] === 'string'
          ? nestedErr['message']
          : `Server returned HTTP ${response.status}`
    const details =
      data['details'] && typeof data['details'] === 'object'
        ? (data['details'] as Record<string, unknown>)
        : nestedErr?.['details'] && typeof nestedErr['details'] === 'object'
          ? (nestedErr['details'] as Record<string, unknown>)
          : undefined
    throw new HubClientError(response.status, code, message, details)
  }

  return data as T
}

function requestAuthedJson<T>(
  auth: HubAuthParams,
  url: string,
  init: RequestInit
): Promise<T> {
  return requestJson<T>(url, init, {
    hubId: auth.hubId,
    accountId: auth.accountId
  })
}

export async function probeHubHealth(rawEndpointUrl: string): Promise<HubHealthProbeResult> {
  const normalized = normalizeServerUrl(rawEndpointUrl)
  if (!normalized.ok) {
    throw new HubClientError(400, 'INVALID_INPUT', normalized.error)
  }

  // In Electron desktop mode, probe via main process `testConnection` so first-time
  // connections to unregistered Hubs (e.g. 127.0.0.1:18852 or private-net HTTPS)
  // are never blocked by the main window's dynamic CSP allowlist and enforce TLS 1.3.
  const desktopBridge = getDesktopServerProfilesBridge()
  if (desktopBridge) {
    const tested = await desktopBridge.testConnection({
      endpointUrl: normalized.endpointUrl,
      allowIsolatedLoopback: isLoopbackEndpoint(normalized.endpointUrl),
      clientVersion: WEB_HUB_CLIENT_VERSION,
      capabilities: WEB_HUB_CAPABILITIES
    })
    if (!tested.ok || !tested.handshake) {
      throw new HubClientError(
        0,
        tested.errorCode ?? 'NETWORK_ERROR',
        tested.errorMessage ?? '桌面主进程探测服务器失败'
      )
    }
    const handshake = tested.handshake
    const serverTimeMs =
      typeof tested.serverTimeMs === 'number'
        ? tested.serverTimeMs
        : typeof handshake.serverTimeMs === 'number'
          ? handshake.serverTimeMs
          : Date.now()
    const clockOffsetMs =
      typeof tested.clockSkewMs === 'number' ? tested.clockSkewMs : serverTimeMs - Date.now()
    const wsPath = handshake.wsPath || '/api/hub/v1/ws'
    const parsed = new URL(normalized.endpointUrl)
    const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
    const wsUrl = tested.wsUrl || `${wsProto}//${parsed.host}${wsPath}`
    const compatibility: HubHealthCompatibility = tested.compatibility
      ? {
          compatible: tested.compatibility.compatible,
          upgradeRequired: tested.compatibility.upgradeRequired,
          mode:
            tested.compatibility.mode === 'read_only_degraded' ||
            tested.compatibility.mode === 'upgrade_required_blocked'
              ? tested.compatibility.mode
              : 'full',
          reasonCode: tested.compatibility.reasonCode,
          clientVersion: WEB_HUB_CLIENT_VERSION,
          minClientVersion: tested.compatibility.minClientVersion,
          preserveLocalData: true,
          preserveOfflineOutbox: true
        }
      : {
          compatible: true,
          upgradeRequired: false,
          mode: 'full',
          reasonCode: 'ok',
          clientVersion: WEB_HUB_CLIENT_VERSION,
          minClientVersion: handshake.minClientVersion ?? '0.27.0',
          preserveLocalData: true,
          preserveOfflineOutbox: true
        }
    return {
      endpointUrl: normalized.endpointUrl,
      wsUrl,
      hubId: handshake.hubId,
      hubVersion: tested.hubVersion ?? handshake.hubVersion,
      ...(tested.hubRuntime ? { hubRuntime: tested.hubRuntime } : {}),
      ...(tested.buildCommit ? { buildCommit: tested.buildCommit } : {}),
      ...(tested.hubUpdatedAt ? { hubUpdatedAt: tested.hubUpdatedAt } : {}),
      protocolVersion: handshake.protocolVersion,
      minClientVersion: handshake.minClientVersion,
      capabilities: tested.capabilities ?? handshake.capabilities ?? [],
      ...(tested.negotiatedCapabilities ? { negotiatedCapabilities: tested.negotiatedCapabilities } : {}),
      serverTimeMs,
      clockOffsetMs,
      latencyMs: Math.max(1, Math.round(tested.latencyMs ?? 1)),
      tlsEnabled: tested.tlsEnabled ?? normalized.endpointUrl.startsWith('https://'),
      replayProtection: tested.replayProtection !== false,
      userAuthEnabled: Boolean(tested.userAuthEnabled),
      publicOrigin:
        typeof handshake.publicOrigin === 'string'
          ? handshake.publicOrigin
          : handshake.publicOrigin === null
            ? null
            : undefined,
      compatibility,
      handshake
    }
  }

  const started = performance.now ? performance.now() : Date.now()
  const raw = await requestJson<Record<string, unknown>>(
    `${normalized.endpointUrl}/api/hub/v1/health?clientVersion=${encodeURIComponent(WEB_HUB_CLIENT_VERSION)}`,
    {
      method: 'GET',
      headers: {
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        'X-Hub-Capabilities': WEB_HUB_CAPABILITIES.join(',')
      }
    }
  )
  const ended = performance.now ? performance.now() : Date.now()
  const latencyMs = Math.max(1, Math.round(ended - started))
  const handshake = (raw['handshake'] ?? raw) as HubHandshakeInfo
  const serverTimeMs =
    typeof handshake.serverTimeMs === 'number' ? handshake.serverTimeMs : Date.now()
  const clockOffsetMs = serverTimeMs - Date.now()
  const compatibility = (raw['compatibility'] as HubHealthCompatibility | undefined) ?? {
    compatible: true,
    upgradeRequired: false,
    mode: 'full',
    reasonCode: 'ok',
    clientVersion: WEB_HUB_CLIENT_VERSION,
    minClientVersion: handshake.minClientVersion ?? '0.27.0',
    preserveLocalData: true,
    preserveOfflineOutbox: true
  }
  const wsPath = handshake.wsPath || '/api/hub/v1/ws'
  const parsed = new URL(normalized.endpointUrl)
  const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
  const wsUrl = `${wsProto}//${parsed.host}${wsPath}`

  const authMeta =
    raw['auth'] && typeof raw['auth'] === 'object'
      ? (raw['auth'] as Record<string, unknown>)
      : undefined
  const userAuthEnabled = Boolean(authMeta?.['enabled'])

  const buildCommit =
    typeof raw['buildCommit'] === 'string' && raw['buildCommit'].trim()
      ? raw['buildCommit'].trim()
      : undefined
  const hubRuntime =
    typeof raw['runtime'] === 'string' && raw['runtime'].trim()
      ? raw['runtime'].trim()
      : undefined
  const hubUpdatedAt =
    typeof raw['updatedAt'] === 'string' && raw['updatedAt'].trim()
      ? raw['updatedAt'].trim()
      : typeof raw['builtAt'] === 'string' && raw['builtAt'].trim()
        ? raw['builtAt'].trim()
        : undefined

  const negotiatedCapabilities = Array.isArray(raw['negotiatedCapabilities'])
    ? (raw['negotiatedCapabilities'] as unknown[]).filter((v): v is string => typeof v === 'string')
    : undefined

  const publicOrigin =
    typeof handshake.publicOrigin === 'string'
      ? handshake.publicOrigin
      : typeof raw['publicOrigin'] === 'string'
        ? raw['publicOrigin']
        : handshake.publicOrigin === null || raw['publicOrigin'] === null
          ? null
          : undefined

  return {
    endpointUrl: normalized.endpointUrl,
    wsUrl,
    hubId: handshake.hubId,
    hubVersion: handshake.hubVersion,
    ...(hubRuntime ? { hubRuntime } : {}),
    ...(buildCommit ? { buildCommit } : {}),
    ...(hubUpdatedAt ? { hubUpdatedAt } : {}),
    protocolVersion: handshake.protocolVersion,
    minClientVersion: handshake.minClientVersion,
    capabilities: handshake.capabilities ?? [],
    ...(negotiatedCapabilities ? { negotiatedCapabilities } : {}),
    serverTimeMs,
    clockOffsetMs,
    latencyMs,
    tlsEnabled: Boolean(raw['tlsEnabled']),
    replayProtection: raw['replayProtection'] !== false,
    userAuthEnabled,
    ...(publicOrigin !== undefined ? { publicOrigin } : {}),
    compatibility,
    handshake
  }
}

interface DesktopHubOAuthBridge {
  start(hubId: string, provider: 'google' | 'github', invite?: string): Promise<
    { ok: true; session: DesktopServerSessionStatusView; device: HubDeviceGrant } | { ok: false; errorCode: string }
  >
  cancel(hubId: string): Promise<void>
}

// Only the registered Hub ID, provider and optional invite cross into main. No renderer-supplied redirect URL.
export async function loginWithDesktopOAuth(
  hubId: string,
  provider: 'google' | 'github',
  signal?: AbortSignal,
  invite?: string
): Promise<HubUserLoginResult> {
  const bridge = (globalThis as { window?: { desktopHubOAuth?: DesktopHubOAuthBridge } }).window?.desktopHubOAuth
  if (!bridge || !getDesktopServerProfilesBridge()) {
    throw new HubClientError(403, 'OAUTH_DISABLED', '桌面 OAuth 不可用。')
  }
  if (signal?.aborted) throw new HubClientError(400, 'OAUTH_CANCELLED', '登录已取消。')
  const cancel = (): void => { void bridge.cancel(hubId).catch(() => undefined) }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    const result = invite === undefined
      ? await bridge.start(hubId, provider)
      : await bridge.start(hubId, provider, invite)
    if (signal?.aborted) throw new HubClientError(400, 'OAUTH_CANCELLED', '登录已取消。')
    if (!result.ok) throw new HubClientError(403, result.errorCode, '桌面 OAuth 登录失败。')
    const { session, device } = result
    if (!device || !device.deviceId || device.deviceId !== session?.deviceId ||
        !device.sessionId || device.sessionId !== session.sessionId || device.accountId !== session.accountId ||
        !session?.hasSession || !session.encryptedAtRest || session.hubId !== hubId || !session.accountId) {
      throw new HubClientError(502, 'INVALID_AUTH_RESPONSE', '未找到当前服务器的加密会话。')
    }
    markScopeVerifiedInDesktopVault(hubId, session.accountId)
    return {
      device,
      accessExpiresAtMs: session.accessExpiresAtMs ?? device.accessExpiresAtMs,
      refreshExpiresAtMs: session.refreshExpiresAtMs ?? device.refreshExpiresAtMs,
      accessToken: DESKTOP_VAULT_TOKEN_SENTINEL,
      refreshToken: DESKTOP_VAULT_TOKEN_SENTINEL
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}

export async function loginWithHubUser(
  endpointUrl: string,
  clockOffsetMs: number,
  input: {
    readonly username: string
    readonly password: string
    readonly deviceName: string
    readonly platform?: 'web' | 'mac' | 'windows' | 'linux'
    readonly tenantId?: string
    readonly refreshTransport?: HubRefreshTransport
  },
  desktopHubId?: string
): Promise<HubUserLoginResult> {
  const desktopBridge = getDesktopServerProfilesBridge()
  const useCookieTransport = !desktopBridge && input.refreshTransport === 'cookie'
  const payload = {
    username: input.username.trim(),
    password: input.password,
    deviceName: input.deviceName.trim() || (desktopBridge ? 'BotArk 桌面客户端' : 'BotArk Web 客户端'),
    platform: input.platform ?? 'web',
    ...(input.tenantId ? { tenantId: input.tenantId } : {}),
    ...(useCookieTransport ? { refreshTransport: 'cookie' as const } : {})
  }
  if (desktopBridge) {
    const health = await desktopBridge.getStorageHealth()
    if (!health.available) {
      throw new HubClientError(
        500,
        'SAFE_STORAGE_UNAVAILABLE',
        health.reason ?? '系统钥匙串加密（safeStorage）当前不可用，已拒绝明文落盘新登录凭据。'
      )
    }
    const hubId = desktopHubId?.trim() || resolveDesktopProxyHubId(endpointUrl)
    if (!hubId) {
      throw new HubClientError(400, 'HUB_NOT_AUTHORIZED', '请先探测并注册服务器后再登录。')
    }
    const replay = buildReplayHeaders(clockOffsetMs)
    const proxied = await desktopBridge.proxyRequest({
      hubId,
      method: 'POST',
      path: '/api/hub/v1/auth/login',
      headers: {
        'content-type': 'application/json',
        'x-hub-timestamp': replay['X-Hub-Timestamp']!,
        'x-hub-nonce': replay['X-Hub-Nonce']!,
        'x-client-version': replay['X-Client-Version']!
      },
      body: payload,
      requireAuth: false,
      responseType: 'json'
    })
    if (!proxied.ok) {
      throw new HubClientError(
        proxied.statusCode,
        proxied.errorCode ?? `HTTP_${proxied.statusCode}`,
        proxied.errorMessage ?? `登录失败（HTTP ${proxied.statusCode}）`,
        proxied.errorDetails
      )
    }
    const data = proxied.data ?? {}
    const device = data['device'] as HubDeviceGrant | undefined
    if (!device || !proxied.sessionUpdated?.hasSession) {
      throw new HubClientError(
        502,
        'INVALID_AUTH_RESPONSE',
        '服务器登录响应缺少设备会话字段，安全存储已拒绝落盘。'
      )
    }
    markScopeVerifiedInDesktopVault(hubId, device.accountId)
    return {
      ...(data as unknown as HubUserLoginResult),
      device,
      accessToken: DESKTOP_VAULT_TOKEN_SENTINEL,
      refreshToken: DESKTOP_VAULT_TOKEN_SENTINEL,
      accessExpiresAtMs: proxied.sessionUpdated.accessExpiresAtMs ?? device.accessExpiresAtMs,
      refreshExpiresAtMs: proxied.sessionUpdated.refreshExpiresAtMs ?? device.refreshExpiresAtMs
    }
  }

  const res = await requestJson<HubUserLoginResult>(
    `${endpointUrl}/api/hub/v1/auth/login`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...buildReplayHeaders(clockOffsetMs)
      },
      body: JSON.stringify(payload)
    },
    undefined,
    useCookieTransport ? { allowSameOriginCookie: true } : undefined
  )
  return {
    ...res,
    refreshToken: res.cookieRefreshActive ? '' : (typeof res.refreshToken === 'string' ? res.refreshToken : '')
  }
}

export async function fetchHubAuthMe(auth: HubAuthParams): Promise<HubAuthMeResult> {
  return requestAuthedJson<HubAuthMeResult>(auth, `${auth.endpointUrl}/api/hub/v1/auth/me`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${auth.accessToken}`,
      'X-Client-Version': WEB_HUB_CLIENT_VERSION
    }
  })
}

export async function fetchHubAuthDevices(
  auth: HubAuthParams,
  query: HubAuthDevicesQuery = {}
): Promise<HubAuthDevicesResponse> {
  const params = new URLSearchParams()
  if (query.status && query.status !== 'all') params.set('status', query.status)
  if (query.q && query.q.trim()) params.set('q', query.q.trim())
  if (query.includeArchived) params.set('includeArchived', 'true')
  if (typeof query.limit === 'number' && Number.isFinite(query.limit)) {
    params.set('limit', String(Math.max(1, Math.floor(query.limit))))
  }
  if (typeof query.offset === 'number' && Number.isFinite(query.offset)) {
    params.set('offset', String(Math.max(0, Math.floor(query.offset))))
  }
  const qs = params.toString()
  const res = await requestAuthedJson<Partial<HubAuthDevicesResponse> & { currentDeviceId: string; devices?: HubManagedDevice[] }>(
    auth,
    `${auth.endpointUrl}/api/hub/v1/auth/devices${qs ? `?${qs}` : ''}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
  const devices = res.devices ?? []
  const fallbackCounts = computeFallbackDeviceCounts(devices)
  const counts = res.counts ?? fallbackCounts
  const totalCount = typeof res.totalCount === 'number' ? res.totalCount : devices.length
  const limit = typeof res.limit === 'number' ? res.limit : query.limit ?? 50
  const offset = typeof res.offset === 'number' ? res.offset : query.offset ?? 0
  return {
    currentDeviceId: res.currentDeviceId,
    totalCount,
    filteredCount: typeof res.filteredCount === 'number' ? res.filteredCount : totalCount,
    unfilteredTotalCount:
      typeof res.unfilteredTotalCount === 'number' ? res.unfilteredTotalCount : counts.all,
    counts,
    limit,
    offset,
    hasMore:
      typeof res.hasMore === 'boolean' ? res.hasMore : offset + devices.length < totalCount,
    includeArchived: Boolean(res.includeArchived ?? query.includeArchived),
    auditEntryCount: typeof res.auditEntryCount === 'number' ? res.auditEntryCount : 0,
    devices
  }
}

function computeFallbackDeviceCounts(devices: readonly HubManagedDevice[]): HubManagedDeviceCounts {
  let current = 0
  let online = 0
  let offline = 0
  let revoked = 0
  let archived = 0
  for (const d of devices) {
    if (d.archived) archived += 1
    const st = normalizeManagedDeviceStatus(d)
    if (st === 'current') current += 1
    else if (st === 'online') online += 1
    else if (st === 'offline') offline += 1
    else revoked += 1
  }
  return {
    all: devices.length,
    current,
    online,
    offline,
    revoked,
    archived
  }
}

export async function revokeHubAuthDevice(
  auth: HubAuthParams,
  deviceId: string,
  options: { readonly forbidSelf?: boolean } = {}
): Promise<{ device: HubDeviceGrant }> {
  return requestAuthedJson<{ device: HubDeviceGrant }>(auth, 
    `${auth.endpointUrl}/api/hub/v1/auth/devices/${encodeURIComponent(deviceId)}/revoke`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({ forbidSelf: options.forbidSelf ?? true })
    }
  )
}

export async function archiveHubAuthDevice(
  auth: HubAuthParams,
  deviceId: string
): Promise<{ device: HubManagedDevice; auditEntryCount: number; counts?: HubManagedDeviceCounts }> {
  return requestAuthedJson<{
    device: HubManagedDevice
    auditEntryCount: number
    counts?: HubManagedDeviceCounts
  }>(auth, `${auth.endpointUrl}/api/hub/v1/auth/devices/${encodeURIComponent(deviceId)}/archive`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.accessToken}`,
      ...buildReplayHeaders(auth.clockOffsetMs)
    },
    body: JSON.stringify({})
  })
}

export async function archiveRevokedHubAuthDevices(
  auth: HubAuthParams
): Promise<HubArchiveRevokedResult> {
  return requestAuthedJson<HubArchiveRevokedResult>(auth, 
    `${auth.endpointUrl}/api/hub/v1/auth/devices/archive-revoked`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({})
    }
  )
}

export interface ConnectorErrorDiagnosis {
  readonly code: string
  readonly summary: string
  readonly recoverySteps: readonly string[]
}

export function diagnoseConnectorError(
  code?: string,
  fallbackMessage?: string
): ConnectorErrorDiagnosis {
  const normalized = (code || 'UNKNOWN_ERROR').trim().toUpperCase()
  if (normalized.includes('429') || normalized.includes('RATE_LIMIT')) {
    return {
      code: normalized,
      summary: '上游触发频率限制或额度配额耗尽（HTTP 429）。',
      recoverySteps: [
        '稍候几秒后点击「刷新模型列表」或「测试连通」重试',
        '前往官方控制台检查 API Key 的配额与计费状态，或切换至 Flash/Lite 等低配额模型'
      ]
    }
  }
  if (normalized.includes('401') || normalized.includes('UNAUTHORIZED') || normalized.includes('AUTH')) {
    return {
      code: normalized,
      summary: '凭据鉴权未通过，上游拒绝了当前 API Key 或网关令牌（HTTP 401）。',
      recoverySteps: [
        '核对 API Key / 网关 Token 是否完整且未过期',
        '填写新 Key 并点击「测试并拉取模型列表」，或撤销连接器后重新录入'
      ]
    }
  }
  if (normalized.includes('403') || normalized.includes('FORBIDDEN') || normalized.includes('QUOTA')) {
    return {
      code: normalized,
      summary: '账号权限、地区策略或配额不足，上游拒绝访问目标模型或接口（HTTP 403）。',
      recoverySteps: [
        '前往官方控制台检查该 Key 的模型权限、计费与地区可用性',
        '必要时切换可用默认模型或配置合规代理节点后重新测试'
      ]
    }
  }
  if (normalized.includes('REVOKED')) {
    return {
      code: normalized,
      summary: '该连接器已被撤销，服务端已物理擦除其密钥。',
      recoverySteps: ['点击「重新授权」录入新凭据并完成模型拉取验证']
    }
  }
  if (normalized.includes('EXPIRED')) {
    return {
      code: normalized,
      summary: '该连接器或平台登录态已过期，需要重新授权。',
      recoverySteps: ['点击「重新授权」刷新凭据后重新拉取状态']
    }
  }
  if (normalized.includes('TIMEOUT') || normalized.includes('502') || normalized.includes('504') || normalized.includes('NETWORK')) {
    return {
      code: normalized,
      summary: '中央服务器无法及时连通目标上游或私网网关。',
      recoverySteps: [
        '确认 Base URL / 网关地址可达且使用有效 HTTPS 证书',
        '稍后点击「测试连通」复测，或检查私网网关运行状态'
      ]
    }
  }
  if (normalized === 'CLOUD_CONNECTOR_NOT_ENABLED') {
    return {
      code: normalized,
      summary: fallbackMessage || '当前中央服务器尚未启用云端连接器 API。',
      recoverySteps: ['升级并启用 Hub 云端连接器网关后重试']
    }
  }
  if (normalized === 'SECRET_REJECTED' || normalized === 'INVALID_INPUT') {
    return {
      code: normalized,
      summary: fallbackMessage || '连接器参数校验未通过，请检查地址协议与必填项。',
      recoverySteps: ['确认非回环网关地址使用 https://', '切勿将浏览器 Cookie 或私钥填入配置字段']
    }
  }
  return {
    code: normalized,
    summary: fallbackMessage || `连接器异常（${normalized}）`,
    recoverySteps: ['点击「测试连通」复现错误，或撤销连接器后重新配置']
  }
}

export async function logoutHubUser(
  auth: HubAuthParams,
  cookieAuth?: {
    readonly csrfToken?: string
    readonly accountId: string
    readonly deviceId: string
  }
): Promise<{ loggedOut: boolean; device?: HubDeviceGrant }> {
  if (cookieAuth && isOrdinaryWebBrowser()) {
    return requestJson<{ loggedOut: boolean; device?: HubDeviceGrant }>(
      `${auth.endpointUrl}/api/hub/v1/auth/logout`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.accessToken}`,
          ...(cookieAuth.csrfToken ? { 'X-Hub-Csrf-Token': cookieAuth.csrfToken } : {}),
          'X-Hub-Account-Id': cookieAuth.accountId,
          'X-Hub-Device-Id': cookieAuth.deviceId,
          ...buildReplayHeaders(auth.clockOffsetMs)
        },
        body: JSON.stringify({})
      },
      { hubId: auth.hubId, accountId: auth.accountId },
      { allowSameOriginCookie: true }
    )
  }
  return requestAuthedJson<{ loggedOut: boolean; device?: HubDeviceGrant }>(
    auth,
    `${auth.endpointUrl}/api/hub/v1/auth/logout`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({})
    }
  )
}

export async function completeHubPairing(
  endpointUrl: string,
  clockOffsetMs: number,
  input: {
    readonly pairingToken: string
    readonly deviceName: string
    readonly platform?: 'web' | 'mac' | 'windows' | 'linux'
    readonly refreshTransport?: HubRefreshTransport
  },
  desktopHubId?: string
): Promise<HubIssuedSession> {
  const desktopBridge = getDesktopServerProfilesBridge()
  const useCookieTransport = !desktopBridge && input.refreshTransport === 'cookie'
  const payload = {
    pairingToken: input.pairingToken.trim(),
    deviceName: input.deviceName.trim() || (desktopBridge ? 'BotArk 桌面客户端' : 'BotArk Web 客户端'),
    platform: input.platform ?? 'web',
    ...(useCookieTransport ? { refreshTransport: 'cookie' as const } : {})
  }
  if (desktopBridge) {
    const health = await desktopBridge.getStorageHealth()
    if (!health.available) {
      throw new HubClientError(
        500,
        'SAFE_STORAGE_UNAVAILABLE',
        health.reason ?? '系统钥匙串加密（safeStorage）当前不可用，已拒绝明文落盘新配对凭据。'
      )
    }
    const hubId = desktopHubId?.trim() || resolveDesktopProxyHubId(endpointUrl)
    if (!hubId) {
      throw new HubClientError(400, 'HUB_NOT_AUTHORIZED', '请先探测并注册服务器后再配对。')
    }
    const replay = buildReplayHeaders(clockOffsetMs)
    const proxied = await desktopBridge.proxyRequest({
      hubId,
      method: 'POST',
      path: '/api/hub/v1/pairing/complete',
      headers: {
        'content-type': 'application/json',
        'x-hub-timestamp': replay['X-Hub-Timestamp']!,
        'x-hub-nonce': replay['X-Hub-Nonce']!,
        'x-client-version': replay['X-Client-Version']!
      },
      body: payload,
      requireAuth: false,
      responseType: 'json'
    })
    if (!proxied.ok) {
      throw new HubClientError(
        proxied.statusCode,
        proxied.errorCode ?? `HTTP_${proxied.statusCode}`,
        proxied.errorMessage ?? `设备配对失败（HTTP ${proxied.statusCode}）`,
        proxied.errorDetails
      )
    }
    const data = proxied.data ?? {}
    const device = data['device'] as HubDeviceGrant | undefined
    if (!device || !proxied.sessionUpdated?.hasSession) {
      throw new HubClientError(
        502,
        'INVALID_AUTH_RESPONSE',
        '服务器配对响应缺少设备会话字段，安全存储已拒绝落盘。'
      )
    }
    markScopeVerifiedInDesktopVault(hubId, device.accountId)
    return {
      ...(data as unknown as HubIssuedSession),
      device,
      accessToken: DESKTOP_VAULT_TOKEN_SENTINEL,
      refreshToken: DESKTOP_VAULT_TOKEN_SENTINEL,
      accessExpiresAtMs: proxied.sessionUpdated.accessExpiresAtMs ?? device.accessExpiresAtMs,
      refreshExpiresAtMs: proxied.sessionUpdated.refreshExpiresAtMs ?? device.refreshExpiresAtMs
    }
  }

  const res = await requestJson<HubIssuedSession>(
    `${endpointUrl}/api/hub/v1/pairing/complete`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...buildReplayHeaders(clockOffsetMs)
      },
      body: JSON.stringify(payload)
    },
    undefined,
    useCookieTransport ? { allowSameOriginCookie: true } : undefined
  )
  return {
    ...res,
    refreshToken: res.cookieRefreshActive ? '' : (typeof res.refreshToken === 'string' ? res.refreshToken : '')
  }
}

export async function refreshHubSession(
  endpointUrl: string,
  clockOffsetMs: number,
  input: {
    readonly refreshToken?: string
    readonly refreshTransport?: HubRefreshTransport
    readonly deviceId: string
    readonly publicKeyFingerprint?: string
    readonly accountId?: string
    readonly csrfToken?: string
    readonly idempotencyKey?: string
  },
  useUserAuthEndpoint = false
): Promise<HubUserLoginResult> {
  if (input.refreshTransport === 'cookie') {
    const hasRefreshToken = typeof input.refreshToken === 'string' && input.refreshToken.trim() !== ''
    const hasCsrfToken = typeof input.csrfToken === 'string' && input.csrfToken.trim() !== ''
    if (hasRefreshToken && hasCsrfToken) {
      throw new HubClientError(
        400,
        'INVALID_INPUT',
        'Regular cookie refresh must not include refreshToken in the JSON body'
      )
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...buildReplayHeaders(clockOffsetMs),
      'X-Hub-Device-Id': input.deviceId
    }
    if (input.accountId?.trim()) {
      headers['X-Hub-Account-Id'] = input.accountId.trim()
    }
    if (hasCsrfToken) {
      headers['X-Hub-Csrf-Token'] = input.csrfToken!.trim()
    }
    if (input.idempotencyKey?.trim()) {
      headers['Idempotency-Key'] = input.idempotencyKey.trim()
    }
    const body: Record<string, unknown> = {
      refreshTransport: 'cookie',
      deviceId: input.deviceId,
      ...(input.publicKeyFingerprint ? { publicKeyFingerprint: input.publicKeyFingerprint } : {}),
      // ONLY attach refreshToken for one-way Json -> Cookie hot migration (never regular cookie refresh)
      ...(hasRefreshToken ? { refreshToken: input.refreshToken!.trim() } : {})
    }
    const res = await requestJson<HubUserLoginResult>(
      `${endpointUrl}/api/hub/v1/auth/refresh`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
      },
      undefined,
      { allowSameOriginCookie: true }
    )
    return {
      ...res,
      refreshToken: res.cookieRefreshActive ? '' : (typeof res.refreshToken === 'string' ? res.refreshToken : '')
    }
  }

  const path = useUserAuthEndpoint ? '/api/hub/v1/auth/refresh' : '/api/hub/v1/sessions/refresh'
  const jsonBody: Record<string, unknown> = {
    refreshToken: input.refreshToken ?? '',
    deviceId: input.deviceId,
    ...(input.publicKeyFingerprint ? { publicKeyFingerprint: input.publicKeyFingerprint } : {})
  }
  return requestJson<HubUserLoginResult>(`${endpointUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...buildReplayHeaders(clockOffsetMs)
    },
    body: JSON.stringify(jsonBody)
  })
}

export async function revokeHubDevice(
  auth: HubAuthParams,
  deviceId: string
): Promise<{ device: HubDeviceGrant }> {
  return requestAuthedJson<{ device: HubDeviceGrant }>(auth, 
    `${auth.endpointUrl}/api/hub/v1/devices/${encodeURIComponent(deviceId)}/revoke`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({})
    }
  )
}

export async function issueHubWsTicket(
  auth: HubAuthParams
): Promise<{ desktopSocketId: string } | { ticketId: string; ticket: string; expiresAtMs: number; wsPath: string }> {
  const desktopBridge = getDesktopServerProfilesBridge()
  if (desktopBridge) {
    const hubId = auth.hubId?.trim() || resolveDesktopProxyHubId(auth.endpointUrl)
    const accountId = auth.accountId?.trim() || (hubId ? resolveDesktopActiveAccountId(hubId) : null)
    if (!hubId || !accountId || !isDesktopVaultTokenSentinel(auth.accessToken)) {
      throw new HubClientError(401, 'VAULT_SESSION_UNAVAILABLE', '桌面加密会话未绑定活跃服务器或账号')
    }
    const res = await desktopBridge.issueWsTicket({ hubId, accountId })
    if (!res.ok) {
      throw desktopAuthFailure(res)
    }
    return { desktopSocketId: res.id }
  }
  return requestAuthedJson(auth, `${auth.endpointUrl}/api/hub/v1/ws/tickets`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.accessToken}`,
      ...buildReplayHeaders(auth.clockOffsetMs)
    },
    body: JSON.stringify({})
  })
}

export async function fetchConversationPreviews(
  auth: HubAuthParams,
  options?: {
    readonly surface?: ConversationSurfaceFilter
    readonly includeInternal?: boolean
  }
): Promise<HubConversationPreview[]> {
  const params = new URLSearchParams()
  if (options?.surface) {
    params.set('surface', options.surface)
  }
  if (typeof options?.includeInternal === 'boolean') {
    params.set('includeInternal', options.includeInternal ? 'true' : 'false')
  }
  const qs = params.toString()
  const res = await requestAuthedJson<{ previews: HubConversationPreview[] }>(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/previews${qs ? `?${qs}` : ''}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
  return res.previews ?? []
}

export async function pinHubConversation(
  auth: HubAuthParams,
  conversationId: string,
  pinned: boolean
): Promise<{ ok: boolean; conversation?: HubConversationView }> {
  return requestAuthedJson<{ ok: boolean; conversation?: HubConversationView }>(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/pin`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({ pinned })
    }
  )
}

export async function patchHubConversation(
  auth: HubAuthParams,
  conversationId: string,
  patch: { readonly title?: string; readonly pinned?: boolean; readonly idempotencyKey?: string }
): Promise<{ ok: boolean; conversation?: HubConversationView }> {
  const idem = patch.idempotencyKey ?? createIdempotencyKey('conv_ren')
  return requestAuthedJson<{ ok: boolean; conversation?: HubConversationView }>(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'Idempotency-Key': idem,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({ ...patch, idempotencyKey: idem })
    }
  )
}

export async function deleteHubConversation(
  auth: HubAuthParams,
  conversationId: string,
  reason = 'user_deleted'
): Promise<{ ok: boolean }> {
  const idem = createIdempotencyKey('conv_del')
  return requestAuthedJson<{ ok: boolean }>(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}`,
    {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'Idempotency-Key': idem,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({ reason, idempotencyKey: idem })
    }
  )
}

export async function fetchConversationSnapshot(
  auth: HubAuthParams,
  conversationId: string
): Promise<HubConversationSnapshot> {
  return requestAuthedJson<HubConversationSnapshot>(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/snapshot`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
}

export async function pullConversationEvents(
  auth: HubAuthParams,
  conversationId: string,
  afterCursor?: string
): Promise<{
  conversationId: string
  opaqueCursor: string
  requiresSnapshot: boolean
  hasMore: boolean
  events: HubProjectedEvent[]
}> {
  const qs = afterCursor ? `?afterCursor=${encodeURIComponent(afterCursor)}&limit=100` : '?limit=100'
  return requestAuthedJson(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/events${qs}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
}

export async function createHubConversation(
  auth: HubAuthParams,
  input: {
    readonly kind: ConversationKind
    readonly title: string
    readonly participants: ReadonlyArray<{
      readonly participantId: string
      readonly kind: 'human' | 'bot'
      readonly role: string
      readonly displayName: string
      readonly platformId?: string
      readonly accountId?: string
      readonly accountAlias?: string
      readonly route?: BotRouteTuple
    }>
    readonly groupMode?: 'auto' | 'manual'
    readonly maxTurns?: number
    readonly idempotencyKey?: string
  }
): Promise<{ data: HubConversationView; deduplicated: boolean }> {
  const idem = input.idempotencyKey ?? createIdempotencyKey('conv')
  return requestAuthedJson(auth, `${auth.endpointUrl}/api/hub/v1/conversations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.accessToken}`,
      'Idempotency-Key': idem,
      ...buildReplayHeaders(auth.clockOffsetMs)
    },
    body: JSON.stringify({ ...input, idempotencyKey: idem })
  })
}

export interface HubDirectDmResponse {
  readonly ok: boolean
  readonly created: boolean
  readonly deduplicated: boolean
  readonly conversation: HubConversationView
  readonly data: HubConversationView
  readonly directDmCapability?: string
  readonly providerSessionId?: string | null
}

/**
 * RHEA-769 / RHEA-770 idempotent canonical Direct DM endpoint (`POST /api/hub/v1/conversations/direct`).
 * Resolves or creates the single canonical DM for `(tenantId, accountId, kind="dm", targetRouteKey)`.
 */
export async function openOrCreateDirectDm(
  auth: HubAuthParams,
  input: {
    readonly targetRouteKey?: string
    readonly targetRoute?: BotRouteTuple
    readonly title?: string
  }
): Promise<HubDirectDmResponse> {
  const idem = createIdempotencyKey('direct-dm')
  return requestAuthedJson<HubDirectDmResponse>(auth, `${auth.endpointUrl}/api/hub/v1/conversations/direct`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.accessToken}`,
      'Idempotency-Key': idem,
      ...buildReplayHeaders(auth.clockOffsetMs)
    },
    body: JSON.stringify({
      ...(input.targetRouteKey ? { targetRouteKey: input.targetRouteKey } : {}),
      ...(input.targetRoute ? { targetRoute: input.targetRoute } : {}),
      ...(input.title ? { title: input.title } : {})
    })
  })
}

export interface HubRelayJobReceipt {
  readonly jobId: string
  readonly relayJobId?: string
  readonly targetRouteKey?: string
  readonly targetDisplayName?: string
  readonly status?: string
  readonly state?: string
  readonly jobPurpose?: 'direct_dm' | 'group_chat_relay' | 'auto_friend_collab'
  readonly sessionKind?: 'named' | 'main'
  readonly expiresAtMs?: number
  readonly deadlineAtMs?: number
  readonly createdAtMs?: number
  readonly updatedAtMs?: number
  readonly errorCode?: string
  readonly errorMessage?: string
}

export async function postHubMessage(
  auth: HubAuthParams,
  conversationId: string,
  input: {
    readonly text: string
    readonly replyToMessageId?: string
    readonly mentions?: readonly BotRouteTuple[]
    readonly attachmentIds?: readonly string[]
    readonly references?: readonly HubMessageReference[]
    readonly offlineQueuePolicy?: 'fail_closed' | 'queue_cancellable'
    readonly offlineQueueTtlMs?: number
    readonly idempotencyKey?: string
    /** routeKeys that the Hub asks instead of the chat's own bot (`hub-consult-v1`). */
    readonly consultTargets?: readonly string[]
  }
): Promise<{
  data: HubMessageView
  /** The Hub's card, when the message was a consultation. */
  hubConsult?: HubMessageView
  deduplicated: boolean
  routingReceipts?: readonly HubBotRouteReceipt[]
  relayJobs?: readonly HubRelayJobReceipt[]
}> {
  rejectLocalCredentials(input.text)
  for (const { selection } of input.references ?? []) {
    if (selection?.exact) {
      rejectLocalCredentials(selection.exact)
      rejectLocalCredentials(selection.prefix)
      rejectLocalCredentials(selection.suffix)
    }
  }
  const idem = input.idempotencyKey ?? createIdempotencyKey('msg')
  return requestAuthedJson(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'Idempotency-Key': idem,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({
        text: input.text,
        ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
        ...(input.mentions && input.mentions.length > 0 ? { mentions: input.mentions } : {}),
        ...(input.attachmentIds && input.attachmentIds.length > 0
          ? { attachmentIds: input.attachmentIds }
          : {}),
        ...(input.references && input.references.length > 0
          ? { references: input.references }
          : {}),
        ...(input.offlineQueuePolicy ? { offlineQueuePolicy: input.offlineQueuePolicy } : {}),
        ...(typeof input.offlineQueueTtlMs === 'number' ? { offlineQueueTtlMs: input.offlineQueueTtlMs } : {}),
        ...(input.consultTargets?.length ? { consultTargets: input.consultTargets } : {}),
        idempotencyKey: idem
      })
    }
  )
}

interface RelayCancellation {
  readonly state?: string
  readonly cancellationOutcome?: 'queued_cancelled' | 'remote_interrupted' | 'local_wait_aborted' | 'revoked_cancelled'
}

export interface HubConversationRelayJobRecord {
  readonly jobId: string
  readonly conversationId?: string
  readonly sourceMessageId?: string
  readonly replyMessageId?: string
  readonly targetRouteKey?: string
  readonly targetDisplayName?: string
  readonly state: string
  readonly jobPurpose?: 'direct_dm' | 'group_chat_relay' | 'auto_friend_collab'
  readonly sessionKind?: 'named' | 'main'
  readonly platformApprovalRef?: string
  readonly acceptedAtMs?: number
  readonly expiresAtMs?: number
  readonly deadlineAtMs?: number
  readonly leaseExpiresAtMs?: number
  readonly createdAtMs?: number
  readonly updatedAtMs?: number
  readonly completedAtMs?: number
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly cancellationOutcome?: 'queued_cancelled' | 'remote_interrupted' | 'local_wait_aborted' | 'revoked_cancelled'
}

export async function fetchHubConversationRelayJobs(
  auth: HubAuthParams,
  conversationId: string
): Promise<readonly HubConversationRelayJobRecord[]> {
  const response = await requestAuthedJson<{ ok?: boolean; jobs?: unknown }>(
    auth,
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/relay-jobs`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
  if (!response || typeof response !== 'object' || !Array.isArray(response.jobs)) {
    throw new HubClientError(502, 'INVALID_RELAY_JOBS_RESPONSE', '任务状态响应格式异常')
  }
  for (const item of response.jobs) {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof (item as { jobId?: unknown }).jobId !== 'string' ||
      !(item as { jobId: string }).jobId.trim() ||
      typeof (item as { state?: unknown }).state !== 'string' ||
      !(item as { state: string }).state.trim()
    ) {
      throw new HubClientError(502, 'INVALID_RELAY_JOBS_RESPONSE', '任务状态条目格式异常')
    }
    const itemConvId = (item as { conversationId?: unknown }).conversationId
    if (
      itemConvId !== undefined &&
      (typeof itemConvId !== 'string' || itemConvId.trim() !== conversationId)
    ) {
      throw new HubClientError(502, 'INVALID_RELAY_JOBS_RESPONSE', '任务状态会话标识不匹配')
    }
  }
  return response.jobs as HubConversationRelayJobRecord[]
}

export async function cancelHubRelayJob(
  auth: HubAuthParams,
  conversationId: string,
  jobId: string
): Promise<RelayCancellation & { readonly ok: boolean }> {
  const response = await requestAuthedJson<RelayCancellation & { ok: boolean; job?: RelayCancellation }>(
    auth,
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/relay-jobs/${encodeURIComponent(jobId)}/cancel`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'Idempotency-Key': createIdempotencyKey('cancel-relay'),
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({})
    }
  )
  const { state, cancellationOutcome } = response.job ?? response
  return { ok: response.ok, state, cancellationOutcome }
}

/**
 * RHEA-736 Endpoint 1: Load a message context window around a target messageId.
 * Returns `404 MESSAGE_UNAVAILABLE` uniformly across all unauthorized/non-existent cases.
 */
export async function fetchHubMessageContext(
  auth: HubAuthParams,
  conversationId: string,
  messageId: string,
  options?: { readonly before?: number; readonly after?: number }
): Promise<HubMessageContextResponse> {
  const params = new URLSearchParams()
  if (typeof options?.before === 'number') {
    params.set('before', String(Math.max(0, Math.min(100, Math.floor(options.before)))))
  }
  if (typeof options?.after === 'number') {
    params.set('after', String(Math.max(0, Math.min(100, Math.floor(options.after)))))
  }
  const qs = params.toString()
  const url = `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/context${qs ? `?${qs}` : ''}`
  return requestAuthedJson<HubMessageContextResponse>(auth, url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${auth.accessToken}`,
      'X-Client-Version': WEB_HUB_CLIENT_VERSION
    }
  })
}

/**
 * RHEA-736 Endpoint 2: Bidirectional cursor pagination (`beforeSeq` or `afterSeq`, mutually exclusive).
 */
export async function fetchHubConversationMessagesPage(
  auth: HubAuthParams,
  conversationId: string,
  options?: {
    readonly beforeSeq?: number
    readonly afterSeq?: number
    readonly limit?: number
  }
): Promise<HubConversationMessagesPageResponse> {
  const params = new URLSearchParams()
  if (typeof options?.beforeSeq === 'number') {
    params.set('beforeSeq', String(Math.max(0, Math.floor(options.beforeSeq))))
  } else if (typeof options?.afterSeq === 'number') {
    params.set('afterSeq', String(Math.max(0, Math.floor(options.afterSeq))))
  }
  if (typeof options?.limit === 'number') {
    params.set('limit', String(Math.max(1, Math.min(100, Math.floor(options.limit)))))
  }
  const qs = params.toString()
  const url = `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/messages${qs ? `?${qs}` : ''}`
  return requestAuthedJson<HubConversationMessagesPageResponse>(auth, url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${auth.accessToken}`,
      'X-Client-Version': WEB_HUB_CLIENT_VERSION
    }
  })
}

/**
 * RHEA-736 Endpoint 3: Batch authorize-before-project cross-conversation reference resolution.
 */
export async function resolveHubMessageReferences(
  auth: HubAuthParams,
  references: readonly HubMessageReference[],
  maxPreviewChars = 240
): Promise<HubResolveReferencesResponse> {
  return requestAuthedJson<HubResolveReferencesResponse>(
    auth,
    `${auth.endpointUrl}/api/hub/v1/messages/references/resolve`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      },
      body: JSON.stringify({
        references,
        maxPreviewChars
      })
    }
  )
}

export async function uploadHubAttachment(
  auth: HubAuthParams,
  conversationId: string,
  input: {
    readonly name: string
    readonly mimeType: string
    readonly dataBase64: string
    readonly width?: number
    readonly height?: number
    readonly origin?: WorkspaceOriginMetadata
    readonly idempotencyKey?: string
  }
): Promise<{ ok: boolean; deduplicated: boolean; attachment: HubAttachmentSummary }> {
  const idem = input.idempotencyKey ?? createIdempotencyKey('att')
  return requestAuthedJson<{ ok: boolean; deduplicated: boolean; attachment: HubAttachmentSummary }>(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/attachments`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'Idempotency-Key': idem,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({
        name: input.name,
        mimeType: input.mimeType,
        dataBase64: input.dataBase64,
        ...(typeof input.width === 'number' ? { width: input.width } : {}),
        ...(typeof input.height === 'number' ? { height: input.height } : {}),
        ...(input.origin ? { origin: input.origin } : {}),
        idempotencyKey: idem
      })
    }
  )
}

export async function fetchHubAttachment(
  auth: HubAuthParams,
  conversationId: string,
  attachmentId: string
): Promise<HubAttachmentView> {
  const res = await requestAuthedJson<{ ok: boolean; attachment: HubAttachmentView }>(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
  return res.attachment
}

/**
 * Fetches raw attachment binary via Authorization header (NEVER URL query token)
 * and returns a Blob for safe objectURL rendering / download.
 */
export async function fetchHubAttachmentBlob(
  auth: HubAuthParams,
  conversationId: string,
  attachmentId: string
): Promise<{ blob: Blob; contentType: string }> {
  const desktopBridge = getDesktopServerProfilesBridge()
  if (desktopBridge && isDesktopVaultTokenSentinel(auth.accessToken)) {
    const hubId = auth.hubId?.trim() || resolveDesktopProxyHubId(auth.endpointUrl)
    const accountId = auth.accountId?.trim() || (hubId ? resolveDesktopActiveAccountId(hubId) : null)
    if (!hubId || !accountId) {
      throw new HubClientError(401, 'UNAUTHORIZED', '桌面加密会话未绑定活跃服务器或账号')
    }
    const proxied = await desktopBridge.proxyRequest({
      hubId,
      accountId,
      method: 'GET',
      path: `/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}?download=1`,
      headers: { 'x-client-version': WEB_HUB_CLIENT_VERSION },
      requireAuth: true,
      responseType: 'binary'
    })
    if (!proxied.ok || !proxied.binaryBase64) {
      throw new HubClientError(
        proxied.statusCode,
        proxied.errorCode ?? `HTTP_${proxied.statusCode}`,
        proxied.errorMessage ?? 'Attachment download failed'
      )
    }
    const contentType = proxied.contentType ?? 'application/octet-stream'
    const bytes = decodeBase64Bytes(proxied.binaryBase64)
    const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    return { blob: new Blob([arrayBuffer], { type: contentType }), contentType }
  }

  let response: Response
  try {
    response = await fetch(
      `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}?download=1`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
          'X-Client-Version': WEB_HUB_CLIENT_VERSION
        }
      }
    )
  } catch (err) {
    throw new HubClientError(
      0,
      'NETWORK_ERROR',
      err instanceof Error ? err.message : 'Network error'
    )
  }
  if (!response.ok) {
    const raw = await response.text().catch(() => '')
    let code = `HTTP_${response.status}`
    let message = response.statusText || 'Attachment download failed'
    try {
      const parsed = JSON.parse(raw) as { error?: { code?: string; message?: string }; code?: string; message?: string }
      code = parsed.error?.code ?? parsed.code ?? code
      message = parsed.error?.message ?? parsed.message ?? message
    } catch {
      /* keep fallback */
    }
    throw new HubClientError(response.status, code, message)
  }
  const contentType = response.headers.get('content-type') || 'application/octet-stream'
  const blob = await response.blob()
  return { blob, contentType }
}

export async function fetchConversationWorkspaces(
  auth: HubAuthParams,
  conversationId: string
): Promise<ConversationWorkspacesView> {
  return requestAuthedJson<ConversationWorkspacesView>(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/workspaces`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
}

export async function authorizeHubWorkspaceOp(
  auth: HubAuthParams,
  conversationId: string,
  workspaceId: string,
  input: {
    readonly op: 'list' | 'read' | 'search' | 'write' | 'patch'
    readonly relativePath?: string
    readonly origin?: WorkspaceOriginMetadata
  }
): Promise<WorkspaceOpAuthorizationResult> {
  return requestAuthedJson<WorkspaceOpAuthorizationResult>(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/workspaces/${encodeURIComponent(workspaceId)}/authorize-op`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify(input)
    }
  )
}

export async function editHubMessage(
  auth: HubAuthParams,
  conversationId: string,
  messageId: string,
  input: { readonly text: string; readonly expectedVersion: number; readonly idempotencyKey?: string }
): Promise<{ data: HubMessageView; deduplicated: boolean }> {
  const idem = input.idempotencyKey ?? createIdempotencyKey('edit')
  return requestAuthedJson(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'Idempotency-Key': idem,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({
        text: input.text,
        expectedVersion: input.expectedVersion,
        idempotencyKey: idem
      })
    }
  )
}

export async function deleteHubMessage(
  auth: HubAuthParams,
  conversationId: string,
  messageId: string,
  reason = 'user_retracted'
): Promise<{ data: HubMessageView; deduplicated: boolean }> {
  const idem = createIdempotencyKey('del')
  return requestAuthedJson(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`,
    {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'Idempotency-Key': idem,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({ reason, idempotencyKey: idem })
    }
  )
}

export async function ackHubCursor(
  auth: HubAuthParams,
  conversationId: string,
  lastAckedSeq: number,
  lastReadSeq?: number
): Promise<void> {
  await requestAuthedJson(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/cursor`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({
        lastAckedSeq,
        ...(lastReadSeq !== undefined ? { lastReadSeq } : {})
      })
    }
  )
}

export async function fetchDirectoryBots(auth: HubAuthParams): Promise<HubBotDirectoryItem[]> {
  const url = auth.endpointUrl + '/api/hub/v1/directory/bots'
  const init = { method: 'GET', headers: {
    Authorization: 'Bearer ' + auth.accessToken,
    'X-Client-Version': WEB_HUB_CLIENT_VERSION,
    'X-Hub-Capabilities': WEB_HUB_CAPABILITIES.join(',')
  } }
  try {
    const res = await requestAuthedJson<{ bots: { bot: HubBotDirectoryItem; availability: HubBotDirectoryItem['availability'] }[] }>(
      auth, url + '/availability', init)
    return res.bots.map(({ bot, availability }) => ({ ...bot, availability }))
  } catch (error) {
    // Older servers only expose the base directory. Never synthesize local readiness.
    if (!(error instanceof HubClientError) || error.status !== 404) throw error
    const res = await requestAuthedJson<{ bots: HubBotDirectoryItem[] }>(auth, url, init)
    return res.bots ?? []
  }
}

export async function fetchExecutionNodes(
  auth: HubAuthParams
): Promise<HubExecutionNodeStatus[]> {
  const res = await requestAuthedJson<{ nodes: HubExecutionNodeStatus[] }>(auth, 
    `${auth.endpointUrl}/api/hub/v1/nodes/status`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
  return res.nodes ?? []
}

export async function dispatchToHubBots(
  auth: HubAuthParams,
  conversationId: string,
  input: {
    readonly targetRoutes: readonly BotRouteTuple[]
    readonly text?: string
    readonly prompt?: string
    readonly sourceMessageId?: string
    readonly failOnAllOffline?: boolean
  }
): Promise<{ receipts: readonly HubBotRouteReceipt[]; anyNodeOffline: boolean }> {
  return requestAuthedJson(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/dispatch`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify(input)
    }
  )
}

export async function fetchAccountPolicy(
  auth: HubAuthParams
): Promise<HubAccountCollaborationPolicy> {
  const res = await requestAuthedJson<{ policy: HubAccountCollaborationPolicy }>(auth, 
    `${auth.endpointUrl}/api/hub/v1/accounts/policy`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
  return res.policy
}

export async function updateWorkspaceMembership(
  auth: HubAuthParams,
  input: {
    readonly workspaceMode: AccountCollaborationMode
    readonly workspaceId?: string | null
    readonly accountAlias?: string
  }
): Promise<{
  policy: HubAccountCollaborationPolicy
  impact: HubCollaborationImpact
  deduplicated: boolean
}> {
  const idem = createIdempotencyKey('ws_mode')
  return requestAuthedJson(auth, `${auth.endpointUrl}/api/hub/v1/workspace/membership`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.accessToken}`,
      'Idempotency-Key': idem,
      ...buildReplayHeaders(auth.clockOffsetMs)
    },
    body: JSON.stringify({
      workspaceMode: input.workspaceMode,
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.accountAlias ? { accountAlias: input.accountAlias } : {}),
      idempotencyKey: idem
    })
  })
}

export async function fetchWorkspaceContacts(
  auth: HubAuthParams
): Promise<WorkspaceContactGrant[]> {
  const res = await requestAuthedJson<{ grants: WorkspaceContactGrant[] }>(auth, 
    `${auth.endpointUrl}/api/hub/v1/workspace/contacts`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
  return res.grants ?? []
}

export async function createHubDelegation(
  auth: HubAuthParams,
  input: {
    readonly sourceConversationId: string
    readonly targetRoute: BotRouteTuple
    readonly instruction: string
    readonly authorizedAttachmentIds?: readonly string[]
    readonly authorizedArtifactIds?: readonly string[]
    readonly idempotencyKey?: string
    readonly requestId?: string
    readonly correlationId?: string
    readonly approvalId?: string
  }
): Promise<{
  delegation: HubDelegationView
  routingReceipt: HubBotRouteReceipt
  deduplicated: boolean
  delegationId?: string
  requestId?: string
  correlationId?: string
  status?: string
  responseText?: string
  replyMessageId?: string
  transmittedBytes?: number
  droppedExcerptCount?: number
  redactedSecretCount?: number
  auditId?: string
  forwardedAttachmentCount?: number
  outputArtifactCount?: number
  mediaDeliveryStatus?: CollabMediaDeliveryStatus
  unsupportedMediaReason?: string
}> {
  const idem = input.idempotencyKey ?? createIdempotencyKey('delg')
  return requestAuthedJson(auth, `${auth.endpointUrl}/api/hub/v1/delegations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.accessToken}`,
      'Idempotency-Key': idem,
      ...buildReplayHeaders(auth.clockOffsetMs)
    },
    body: JSON.stringify({
      ...input,
      idempotencyKey: idem
    })
  })
}

export async function decideHubApproval(
  auth: HubAuthParams,
  approvalId: string,
  decision: 'approved' | 'rejected',
  /** Consultation cards only: the signature of the content that was on screen. */
  binding?: string
): Promise<{
  message?: HubMessageView
  approval: {
    approvalId: string
    status: 'pending' | 'approved' | 'rejected' | 'consumed'
    decidedAtMs?: number
    decidedByActorId?: string
  }
}> {
  return requestAuthedJson(auth, `${auth.endpointUrl}/api/hub/v1/approvals/${encodeURIComponent(approvalId)}/decide`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.accessToken}`,
      ...buildReplayHeaders(auth.clockOffsetMs)
    },
    body: JSON.stringify({ decision, ...(binding ? { binding } : {}) })
  })
}

export async function fetchHubDelegations(auth: HubAuthParams): Promise<HubDelegationView[]> {
  const res = await requestAuthedJson<{ delegations: HubDelegationView[] }>(auth, 
    `${auth.endpointUrl}/api/hub/v1/delegations`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
  return res.delegations ?? []
}

/* -------------------------------------------------------------------------- */
/* RHEA-680 / RHEA-686 Rust Hub Background Friend Collaboration Client API    */
/* -------------------------------------------------------------------------- */

export async function fetchCollabRuns(
  auth: HubAuthParams,
  query: {
    readonly activeOnly?: boolean
    readonly sourceConversationId?: string
    readonly collabThreadId?: string
    readonly limit?: number
  } = {}
): Promise<ListCollabRunsResponse> {
  const params = new URLSearchParams()
  if (typeof query.activeOnly === 'boolean') {
    params.set('activeOnly', query.activeOnly ? 'true' : 'false')
  }
  if (query.sourceConversationId) {
    params.set('sourceConversationId', query.sourceConversationId)
  }
  if (query.collabThreadId) {
    params.set('collabThreadId', query.collabThreadId)
  }
  if (typeof query.limit === 'number' && Number.isFinite(query.limit) && query.limit > 0) {
    params.set('limit', String(Math.min(200, Math.floor(query.limit))))
  }
  const qs = params.toString()
  return requestAuthedJson<ListCollabRunsResponse>(auth, 
    `${auth.endpointUrl}/api/hub/v1/collab/runs${qs ? `?${qs}` : ''}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
}

export async function cancelCollabRun(
  auth: HubAuthParams,
  runId: string,
  input: CancelCollabRunRequest = {}
): Promise<CancelCollabRunResponse> {
  const idem = input.idempotencyKey ?? createIdempotencyKey('fcr_cancel')
  return requestAuthedJson<CancelCollabRunResponse>(auth, 
    `${auth.endpointUrl}/api/hub/v1/collab/runs/${encodeURIComponent(runId)}/cancel`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'Idempotency-Key': idem,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({
        ...(input.reason ? { reason: input.reason } : {}),
        idempotencyKey: idem
      })
    }
  )
}

export async function retryCollabRun(
  auth: HubAuthParams,
  runId: string,
  input: {
    readonly retryIdempotencyKey?: string
    readonly topicKey?: string
  } = {}
): Promise<RetryCollabRunResponse> {
  const retryIdempotencyKey = input.retryIdempotencyKey ?? createIdempotencyKey('fcr_retry')
  return requestAuthedJson<RetryCollabRunResponse>(auth, 
    `${auth.endpointUrl}/api/hub/v1/collab/runs/${encodeURIComponent(runId)}/retry`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'Idempotency-Key': retryIdempotencyKey,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({
        retryIdempotencyKey,
        ...(input.topicKey ? { topicKey: input.topicKey } : {})
      })
    }
  )
}

export async function fetchCollabThreads(
  auth: HubAuthParams,
  query: {
    readonly sourceConversationId?: string
    readonly status?: FriendCollabThreadStatus | 'all'
    readonly includeLegacy?: boolean
    readonly limit?: number
  } = {}
): Promise<ListCollabThreadsResponse> {
  const params = new URLSearchParams()
  if (query.sourceConversationId) {
    params.set('sourceConversationId', query.sourceConversationId)
  }
  if (query.status) {
    params.set('status', query.status)
  }
  if (typeof query.includeLegacy === 'boolean') {
    params.set('includeLegacy', query.includeLegacy ? 'true' : 'false')
  }
  if (typeof query.limit === 'number' && Number.isFinite(query.limit) && query.limit > 0) {
    params.set('limit', String(Math.min(200, Math.floor(query.limit))))
  }
  const qs = params.toString()
  return requestAuthedJson<ListCollabThreadsResponse>(auth, 
    `${auth.endpointUrl}/api/hub/v1/collab/threads${qs ? `?${qs}` : ''}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
}

export async function fetchCollabThreadDetail(
  auth: HubAuthParams,
  collabThreadId: string,
  query: {
    readonly includeTurns?: boolean
    readonly runsLimit?: number
  } = {}
): Promise<GetCollabThreadDetailResponse> {
  const params = new URLSearchParams()
  if (typeof query.includeTurns === 'boolean') {
    params.set('includeTurns', query.includeTurns ? 'true' : 'false')
  }
  if (typeof query.runsLimit === 'number' && Number.isFinite(query.runsLimit) && query.runsLimit > 0) {
    params.set('runsLimit', String(Math.min(200, Math.floor(query.runsLimit))))
  }
  const qs = params.toString()
  return requestAuthedJson<GetCollabThreadDetailResponse>(auth, 
    `${auth.endpointUrl}/api/hub/v1/collab/threads/${encodeURIComponent(collabThreadId)}${qs ? `?${qs}` : ''}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
}

export async function createCollabThread(
  auth: HubAuthParams,
  input: CreateCollabThreadRequest
): Promise<CreateCollabThreadResponse> {
  const idem = input.idempotencyKey ?? createIdempotencyKey('cth_new')
  return requestAuthedJson<CreateCollabThreadResponse>(auth, 
    `${auth.endpointUrl}/api/hub/v1/collab/threads`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'Idempotency-Key': idem,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({
        sourceConversationId: input.sourceConversationId,
        callerRoute: input.callerRoute,
        targetRoute: input.targetRoute,
        ...(input.topicKey ? { topicKey: input.topicKey } : {}),
        ...(input.topicLabel ? { topicLabel: input.topicLabel } : {}),
        idempotencyKey: idem
      })
    }
  )
}

export async function archiveCollabThread(
  auth: HubAuthParams,
  collabThreadId: string,
  input: MutateCollabThreadStatusRequest = {}
): Promise<MutateCollabThreadStatusResponse> {
  const idem = input.idempotencyKey ?? createIdempotencyKey('cth_arch')
  return requestAuthedJson<MutateCollabThreadStatusResponse>(auth, 
    `${auth.endpointUrl}/api/hub/v1/collab/threads/${encodeURIComponent(collabThreadId)}/archive`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'Idempotency-Key': idem,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({
        ...(input.reason ? { reason: input.reason } : {}),
        idempotencyKey: idem
      })
    }
  )
}

export async function reopenCollabThread(
  auth: HubAuthParams,
  collabThreadId: string,
  input: MutateCollabThreadStatusRequest = {}
): Promise<MutateCollabThreadStatusResponse> {
  const idem = input.idempotencyKey ?? createIdempotencyKey('cth_reopen')
  return requestAuthedJson<MutateCollabThreadStatusResponse>(auth, 
    `${auth.endpointUrl}/api/hub/v1/collab/threads/${encodeURIComponent(collabThreadId)}/reopen`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'Idempotency-Key': idem,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({
        ...(input.reason ? { reason: input.reason } : {}),
        idempotencyKey: idem
      })
    }
  )
}

export interface HubConfigEventsPullResult {
  readonly ok: boolean
  readonly latestConfigSeq: number
  readonly minRetainedConfigSeq: number
  readonly requiresFullRefresh: boolean
  readonly hasMore: boolean
  readonly events: readonly HubProjectedEvent[]
}

export async function fetchHubConfigEvents(
  auth: HubAuthParams,
  afterConfigSeq: number,
  limit?: number
): Promise<HubConfigEventsPullResult> {
  const params = new URLSearchParams({ afterConfigSeq: String(Math.max(0, afterConfigSeq)) })
  if (typeof limit === 'number' && limit > 0) {
    params.set('limit', String(limit))
  }
  return requestAuthedJson<HubConfigEventsPullResult>(auth, 
    `${auth.endpointUrl}/api/hub/v1/config/events?${params.toString()}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
}

export interface LiveHubWsHandle {
  readonly subscribe: (conversationId: string, afterCursor?: string) => void
  readonly syncConfig: (afterConfigSeq: number) => void
  readonly advertiseCapabilities: (capabilities: readonly string[]) => void
  readonly sendMessage: (input: {
    readonly conversationId: string
    readonly text: string
    readonly idempotencyKey: string
    readonly replyToMessageId?: string
    readonly mentions?: readonly BotRouteTuple[]
  }) => void
  readonly ping: () => void
  readonly close: (code?: number, reason?: string) => void
}

export function connectHubWebSocket(options: {
  readonly wsUrl: string
  readonly ticket?: string
  readonly desktopSocketId?: string
  readonly conversationId?: string
  readonly afterCursor?: string
  readonly onReady?: (frame: Record<string, unknown>) => void
  readonly onConfigSynced?: (frame: Record<string, unknown>) => void
  readonly onSubscribed?: (frame: Record<string, unknown>) => void
  readonly onEvent?: (frame: {
    readonly kind: 'event' | 'patch'
    readonly hubId: string
    readonly conversationId: string
    readonly opaqueCursor: string
    readonly event: HubProjectedEvent
  }) => void
  readonly onAck?: (frame: Record<string, unknown>) => void
  readonly onRevoked?: (info: { readonly code: number; readonly reason: string; readonly conversationId?: string }) => void
  readonly onClose?: (info: { readonly code: number; readonly reason: string }) => void
  readonly onError?: () => void
}): LiveHubWsHandle {
  const bridge = getDesktopServerProfilesBridge()
  const ws = (() => {
    if (bridge) {
      if (!options.desktopSocketId) throw new Error('Missing native socket handle')
      return desktopLiveSocket(bridge, options.desktopSocketId, options.conversationId, options.afterCursor)
    }
    if (!options.ticket) throw new Error('Missing Hub ticket')
    const url = new URL(options.wsUrl)
    if (options.conversationId) url.searchParams.set('conversationId', options.conversationId)
    if (options.afterCursor) url.searchParams.set('afterCursor', options.afterCursor)
    return new WebSocket(url.toString(), ['botark-hub-v1', `botark-ticket.${options.ticket}`])
  })()
  let revokedNotified = false
  const pendingFrames: string[] = []
  const flushPendingFrames = () => {
    if (ws.readyState !== WebSocket.OPEN || pendingFrames.length === 0) return
    while (pendingFrames.length > 0 && ws.readyState === WebSocket.OPEN) {
      const next = pendingFrames.shift()
      if (next !== undefined) ws.send(next)
    }
  }

  if ('onopen' in ws) {
    ;(ws as WebSocket).onopen = () => {
      flushPendingFrames()
    }
  }

  ws.onmessage = (ev: { data: unknown }) => {
    if (typeof ev.data !== 'string') return
    let frame: Record<string, unknown>
    try {
      frame = JSON.parse(ev.data) as Record<string, unknown>
    } catch {
      return
    }
    const type = typeof frame['type'] === 'string' ? frame['type'] : ''
    if (type === 'ws.ready') {
      flushPendingFrames()
      options.onReady?.(frame)
    } else if (type === 'config.synced') {
      options.onConfigSynced?.(frame)
    } else if (type === 'subscribed') {
      options.onSubscribed?.(frame)
    } else if (type === 'event') {
      options.onEvent?.({
        kind: frame['kind'] === 'patch' ? 'patch' : 'event',
        hubId: String(frame['hubId'] ?? ''),
        conversationId: String(frame['conversationId'] ?? ''),
        opaqueCursor: String(frame['opaqueCursor'] ?? ''),
        event: frame['event'] as HubProjectedEvent
      })
    } else if (type === 'ack') {
      options.onAck?.(frame)
    } else if (type === 'session.revoked') {
      if (!revokedNotified) {
        revokedNotified = true
        const reason = String(frame['reason'] ?? frame['code'] ?? 'device_revoked')
        const closeCode =
          reason === 'membership_revoked' || reason === 'account_isolated' ? 4403 : 4401
        options.onRevoked?.({
          code: closeCode,
          reason,
          conversationId:
            typeof frame['conversationId'] === 'string' ? frame['conversationId'] : undefined
        })
      }
    }
  }

  ws.onerror = () => {
    options.onError?.()
  }

  ws.onclose = (ev: { code: number; reason: string }) => {
    if ((ev.code === 4401 || ev.code === 4403) && !revokedNotified) {
      revokedNotified = true
      options.onRevoked?.({
        code: ev.code,
        reason: ev.reason || (ev.code === 4403 ? 'membership_revoked' : 'device_revoked')
      })
    }
    options.onClose?.({ code: ev.code, reason: ev.reason || '' })
  }

  const sendJson = (payload: Record<string, unknown>) => {
    const serialized = JSON.stringify(payload)
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(serialized)
    } else if (ws.readyState === WebSocket.CONNECTING && pendingFrames.length < 32) {
      pendingFrames.push(serialized)
    }
  }

  return {
    subscribe: (conversationId, afterCursor) =>
      sendJson({
        type: 'subscribe',
        conversationId,
        ...(afterCursor ? { afterCursor } : {})
      }),
    syncConfig: (afterConfigSeq) =>
      sendJson({
        type: 'config.sync',
        afterConfigSeq: Math.max(0, afterConfigSeq)
      }),
    advertiseCapabilities: (capabilities) =>
      sendJson({
        type: 'client.capabilities',
        capabilities: [...capabilities]
      }),
    sendMessage: (input) =>
      sendJson({
        type: 'message.send',
        conversationId: input.conversationId,
        text: input.text,
        idempotencyKey: input.idempotencyKey,
        ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
        ...(input.mentions && input.mentions.length > 0 ? { mentions: input.mentions } : {})
      }),
    ping: () => sendJson({ type: 'ping' }),
    close: (code = 1000, reason = 'client_close') => {
      // Ignore a superseded desktop socket's late 4401 after a new login.
      if (reason === 'client_switch_or_disconnect' && getDesktopServerProfilesBridge()) {
        ws.onmessage = ws.onclose = ws.onerror = null
      }
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(code, reason)
      }
    }
  }
}

export interface HubCloudConnectorCreateInput {
  readonly providerId: 'gemini' | 'qwen' | 'doubao' | 'hermes' | 'ds-bot'
  readonly displayName: string
  readonly alias?: string
  readonly botId?: string
  readonly locality: 'hub_cloud_connector' | 'hub_private_gateway'
  readonly binding: 'server_key' | 'private_token'
  readonly idempotencyKey?: string
  readonly secret?: {
    readonly apiKey?: string
    readonly token?: string
  }
  readonly config?: {
    /** Deprecated legacy location; automatically moved into `secret` before wire transmission. */
    readonly apiKey?: string
    /** Deprecated legacy location; automatically moved into `secret` before wire transmission. */
    readonly token?: string
    readonly baseUrl?: string
    readonly gatewayUrl?: string
    readonly endpointUrl?: string
    readonly region?: string
    readonly model?: string
    readonly transportMode?: string
    readonly agentId?: string
    readonly systemInstruction?: string
    readonly temperature?: number
    readonly enableSearchGrounding?: boolean
    readonly showThinking?: boolean
    readonly thinkingLevel?: 'low' | 'medium' | 'high'
    readonly models?: readonly GeminiModel[]
  }
}

export interface HubCloudConnectorConfigView {
  readonly baseUrl?: string
  readonly gatewayUrl?: string
  readonly region?: string
  readonly model?: string
  readonly transportMode?: string
  readonly agentId?: string
  readonly systemInstruction?: string
  readonly temperature?: number
  readonly enableSearchGrounding?: boolean
  readonly showThinking?: boolean
  readonly thinkingLevel?: 'low' | 'medium' | 'high'
  readonly models?: readonly GeminiModel[]
  readonly [key: string]: unknown
}

export interface HubCloudConnectorView {
  readonly id: string
  readonly connectorId: string
  readonly providerId: string
  readonly accountId?: string
  readonly botId?: string
  readonly alias?: string
  readonly tier?: string
  readonly locality: string
  readonly state: string
  readonly hasCredential?: boolean
  readonly keyVersion?: number
  readonly keyFingerprint?: string
  readonly configVersion?: number
  /**
   * The version at which this client last read the whole configuration. Live `bot.updated` events raise
   * `configVersion` but leave out fields such as the system instruction, so edits must be based on this one.
   */
  readonly configReadVersion?: number
  readonly revoked?: boolean
  readonly lastTestedAtMs?: number
  readonly updatedAtMs?: number
  readonly lastTestStatus?: 'untested' | 'ok' | 'failed'
  readonly lastTestErrorCode?: string
  readonly config?: HubCloudConnectorConfigView
}

export interface HubCloudConnectorCreateResult extends HubCloudConnectorView {
  readonly conversationId?: string
}

export type HubProviderModelListMode = 'dynamic' | 'manual_or_preset' | 'manual_required'

export interface HubGeminiModelsFetchResult {
  readonly ok: true
  readonly providerId: 'gemini' | 'qwen' | 'doubao'
  readonly connectorId?: string
  readonly baseUrl: string
  readonly modelListMode?: HubProviderModelListMode
  readonly models: readonly GeminiModel[]
  readonly notice?: string
  readonly fetchedAtMs: number
}

export interface HubCloudConnectorConfigPatchInput {
  /** The Hub answers 409 `VERSION_CONFLICT` when the configuration has moved on. */
  readonly expectedConfigVersion?: number
  readonly displayName?: string
  readonly alias?: string
  readonly secret?: {
    readonly apiKey?: string
    readonly token?: string
  }
  readonly config?: {
    readonly baseUrl?: string
    readonly gatewayUrl?: string
    readonly endpointUrl?: string
    readonly region?: string
    readonly model?: string
    readonly transportMode?: string
    readonly agentId?: string
    readonly systemInstruction?: string
    readonly temperature?: number | null
    readonly enableSearchGrounding?: boolean
    readonly showThinking?: boolean
    readonly thinkingLevel?: 'low' | 'medium' | 'high' | null
    readonly models?: readonly GeminiModel[]
  }
}

export interface HubConnectorRunResult {
  readonly ok: boolean
  readonly requestId: string
  readonly connectorId: string
  readonly messageId?: string
  readonly finalText: string
  readonly state: 'completed' | 'cancelled'
  readonly model?: string
  readonly thought?: string
  readonly usage?: GeminiUsage
  readonly collabThreadId?: string
  readonly collabRunId?: string
  readonly topicKey?: string
  readonly turnIndex?: number
  readonly autonomousFriendCollaboration?: {
    readonly batchId?: string
    readonly triggerMode?: string
    readonly compactSummaryLine?: string
    readonly collabThreadId?: string
    readonly collabRunId?: string
    readonly topicKey?: string
    readonly turnIndex?: number
    readonly deduplicated?: boolean
    readonly forwardedAttachmentCount?: number
    readonly outputArtifactCount?: number
    readonly mediaDeliveryStatus?: CollabMediaDeliveryStatus
    readonly friendDmExchanges?: readonly FriendDmExchangeRecord[]
  }
}

export interface HubConnectorCatalogItem {
  readonly providerId: string
  readonly displayName: string
  readonly tier: string
  readonly canEnrollInHub: boolean
  readonly requiresDesktopNode: boolean
  readonly defaultLocality: string
  readonly hubRejectReason?: string
  readonly nativeWebUrl?: string
}

export interface HubCloudConnectorTestResult {
  readonly ok: boolean
  readonly connector: HubCloudConnectorView
  readonly latencyMs: number
  readonly errorCode?: string
  readonly modelCount?: number
  readonly models?: readonly GeminiModel[]
}

function parseConnectorView(
  raw: Record<string, unknown>,
  fallback?: { providerId?: string; locality?: string }
): HubCloudConnectorView {
  const nested =
    raw['connector'] && typeof raw['connector'] === 'object' && !Array.isArray(raw['connector'])
      ? (raw['connector'] as Record<string, unknown>)
      : raw
  const connectorId = String(
    nested['id'] ??
      nested['connectorId'] ??
      raw['connectorId'] ??
      raw['id'] ??
      `conn_${fallback?.providerId ?? 'cloud'}`
  )
  return {
    id: connectorId,
    connectorId,
    providerId: String(nested['providerId'] ?? raw['providerId'] ?? fallback?.providerId ?? ''),
    accountId: typeof nested['accountId'] === 'string' ? nested['accountId'] : undefined,
    botId: typeof nested['botId'] === 'string' ? nested['botId'] : undefined,
    alias: typeof nested['alias'] === 'string' ? nested['alias'] : undefined,
    tier: typeof nested['tier'] === 'string' ? nested['tier'] : undefined,
    locality: String(nested['locality'] ?? raw['locality'] ?? fallback?.locality ?? 'hub_cloud_connector'),
    state: String(nested['state'] ?? raw['state'] ?? 'ready'),
    hasCredential: typeof nested['hasCredential'] === 'boolean' ? nested['hasCredential'] : undefined,
    keyVersion: typeof nested['keyVersion'] === 'number' ? nested['keyVersion'] : undefined,
    keyFingerprint: typeof nested['keyFingerprint'] === 'string' ? nested['keyFingerprint'] : undefined,
    configVersion: typeof nested['configVersion'] === 'number' ? nested['configVersion'] : undefined,
    configReadVersion: typeof nested['configVersion'] === 'number' ? nested['configVersion'] : undefined,
    revoked: typeof nested['revoked'] === 'boolean' ? nested['revoked'] : undefined,
    lastTestedAtMs:
      typeof nested['lastTestedAtMs'] === 'number' ? nested['lastTestedAtMs'] : undefined,
    updatedAtMs:
      typeof nested['updatedAtMs'] === 'number' ? nested['updatedAtMs'] : undefined,
    lastTestStatus:
      nested['lastTestStatus'] === 'ok' ||
      nested['lastTestStatus'] === 'failed' ||
      nested['lastTestStatus'] === 'untested'
        ? nested['lastTestStatus']
        : undefined,
    lastTestErrorCode:
      typeof nested['lastTestErrorCode'] === 'string' ? nested['lastTestErrorCode'] : undefined,
    config:
      nested['config'] && typeof nested['config'] === 'object' && !Array.isArray(nested['config'])
        ? (nested['config'] as HubCloudConnectorConfigView)
        : undefined
  }
}

/**
 * Registers a T1 cloud API or T3 private gateway connector directly on the
 * authorized BotArk Hub (Stage 6B contract). Credentials are placed strictly
 * inside `secret`, non-secret settings inside `config`, and nothing is ever
 * stored in browser storage.
 */
export async function registerHubCloudConnector(
  auth: HubAuthParams,
  input: HubCloudConnectorCreateInput
): Promise<HubCloudConnectorCreateResult> {
  const normalized = normalizeServerUrl(auth.endpointUrl)
  if (!normalized.ok) {
    throw new HubClientError(400, 'INVALID_SERVER_URL', normalized.error)
  }
  const base = normalized.endpointUrl
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey('conn')

  // Strictly separate sensitive secret fields from non-secret config before wire transmission
  const apiKey = input.secret?.apiKey ?? input.config?.apiKey
  const token = input.secret?.token ?? input.config?.token
  const secretPayload: Record<string, string> = {}
  if (apiKey && apiKey.trim()) secretPayload['apiKey'] = apiKey.trim()
  if (token && token.trim()) secretPayload['token'] = token.trim()

  const configPayload: Record<string, unknown> = {}
  if (input.config?.baseUrl?.trim()) configPayload['baseUrl'] = input.config.baseUrl.trim()
  if (input.config?.gatewayUrl?.trim()) configPayload['gatewayUrl'] = input.config.gatewayUrl.trim()
  if (input.config?.endpointUrl?.trim()) configPayload['endpointUrl'] = input.config.endpointUrl.trim()
  if (input.config?.region?.trim()) configPayload['region'] = input.config.region.trim()
  if (input.config?.model?.trim()) configPayload['model'] = input.config.model.trim()
  if (input.config?.transportMode?.trim()) configPayload['transportMode'] = input.config.transportMode.trim()
  if (input.config?.agentId?.trim()) configPayload['agentId'] = input.config.agentId.trim()
  if (input.config?.systemInstruction !== undefined && input.config.systemInstruction.trim()) {
    configPayload['systemInstruction'] = input.config.systemInstruction.trim()
  }
  if (typeof input.config?.temperature === 'number') {
    configPayload['temperature'] = input.config.temperature
  }
  if (typeof input.config?.enableSearchGrounding === 'boolean') {
    configPayload['enableSearchGrounding'] = input.config.enableSearchGrounding
  }
  if (typeof input.config?.showThinking === 'boolean') {
    configPayload['showThinking'] = input.config.showThinking
  }
  if (input.config?.thinkingLevel) {
    configPayload['thinkingLevel'] = input.config.thinkingLevel
  }
  if (Array.isArray(input.config?.models) && input.config.models.length > 0) {
    configPayload['models'] = input.config.models
  }

  const connectorPayload = {
    providerId: input.providerId,
    alias: (input.alias ?? input.displayName).trim(),
    displayName: input.displayName.trim(),
    ...(input.botId ? { botId: input.botId } : {}),
    locality: input.locality,
    binding: input.binding,
    idempotencyKey,
    secret: secretPayload,
    config: configPayload
  }
  const desktopBridge = getDesktopServerProfilesBridge()
  if (desktopBridge && isDesktopVaultTokenSentinel(auth.accessToken)) {
    const hubId = auth.hubId?.trim() || resolveDesktopProxyHubId(base)
    const accountId = auth.accountId?.trim() || (hubId ? resolveDesktopActiveAccountId(hubId) : null)
    if (!hubId || !accountId) {
      throw new HubClientError(401, 'UNAUTHORIZED', '桌面加密会话未绑定活跃服务器或账号')
    }
    const proxied = await desktopBridge.proxyRequest({
      hubId,
      accountId,
      method: 'POST',
      path: '/api/hub/v1/connectors',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
        ...Object.fromEntries(
          Object.entries(buildReplayHeaders(auth.clockOffsetMs)).map(([k, v]) => [k.toLowerCase(), v])
        )
      },
      body: connectorPayload,
      requireAuth: true,
      responseType: 'json'
    })
    if (!proxied.ok) {
      throw new HubClientError(
        proxied.statusCode,
        proxied.errorCode ?? `HTTP_${proxied.statusCode}`,
        proxied.errorMessage ?? `创建云端连接器失败（HTTP ${proxied.statusCode}）`,
        proxied.errorDetails
      )
    }
    const data = proxied.data ?? {}
    const view = parseConnectorView(data, { providerId: input.providerId, locality: input.locality })
    const conversationId =
      typeof data['conversationId'] === 'string' && data['conversationId'].trim()
        ? data['conversationId'].trim()
        : undefined
    return {
      ...view,
      ...(conversationId ? { conversationId } : {})
    }
  }

  const res = await fetch(`${base}/api/hub/v1/connectors`, {
    method: 'POST',
    mode: 'cors',
    credentials: 'omit',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.accessToken}`,
      'Idempotency-Key': idempotencyKey,
      ...buildReplayHeaders(auth.clockOffsetMs)
    },
    body: JSON.stringify(connectorPayload)
  })
  const text = await res.text()
  let data: Record<string, unknown> = {}
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>
    } catch {
      data = { message: text }
    }
  }
  if (!res.ok) {
    const code =
      typeof data['code'] === 'string'
        ? data['code']
        : res.status === 404 || res.status === 501
          ? 'CLOUD_CONNECTOR_NOT_ENABLED'
          : `HTTP_${res.status}`
    const message =
      res.status === 404 || res.status === 501
        ? '当前中央服务器尚未启用云端连接器 API（Stage 6B），表单参数已按契约校验，升级 Hub 后端后即可直连生效。'
        : typeof data['message'] === 'string'
          ? data['message']
          : `注册云端连接器失败（HTTP ${res.status}）`
    throw new HubClientError(res.status, code, message, data)
  }
  const view = parseConnectorView(data, { providerId: input.providerId, locality: input.locality })
  const conversationId =
    typeof data['conversationId'] === 'string' && data['conversationId'].trim()
      ? data['conversationId'].trim()
      : undefined
  return {
    ...view,
    ...(conversationId ? { conversationId } : {})
  }
}

export async function fetchConnectorCatalog(
  auth: HubAuthParams
): Promise<{ hubId: string; platforms: HubConnectorCatalogItem[] }> {
  const res = await requestAuthedJson<{ hubId: string; platforms: HubConnectorCatalogItem[] }>(auth, 
    `${auth.endpointUrl}/api/hub/v1/connectors/catalog`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
  return {
    hubId: res.hubId,
    platforms: res.platforms ?? []
  }
}

export async function listHubCloudConnectors(
  auth: HubAuthParams,
  includeRevoked = false
): Promise<HubCloudConnectorView[]> {
  const qs = includeRevoked ? '?includeRevoked=true' : ''
  const res = await requestAuthedJson<{ connectors?: Record<string, unknown>[] }>(
    auth,
    `${auth.endpointUrl}/api/hub/v1/connectors${qs}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION
      }
    }
  )
  return (res.connectors ?? []).map((item) => parseConnectorView(item))
}

export async function testHubCloudConnector(
  auth: HubAuthParams,
  connectorId: string
): Promise<HubCloudConnectorTestResult> {
  const normalized = normalizeServerUrl(auth.endpointUrl)
  if (!normalized.ok) {
    throw new HubClientError(400, 'INVALID_SERVER_URL', normalized.error)
  }
  const desktopBridge = getDesktopServerProfilesBridge()
  if (desktopBridge && isDesktopVaultTokenSentinel(auth.accessToken)) {
    const hubId = auth.hubId?.trim() || resolveDesktopProxyHubId(normalized.endpointUrl)
    const accountId = auth.accountId?.trim() || (hubId ? resolveDesktopActiveAccountId(hubId) : null)
    if (!hubId || !accountId) {
      throw new HubClientError(401, 'UNAUTHORIZED', '桌面加密会话未绑定活跃服务器或账号')
    }
    const proxied = await desktopBridge.proxyRequest({
      hubId,
      accountId,
      method: 'POST',
      path: `/api/hub/v1/connectors/${encodeURIComponent(connectorId)}/test`,
      headers: {
        'content-type': 'application/json',
        ...Object.fromEntries(
          Object.entries(buildReplayHeaders(auth.clockOffsetMs)).map(([k, v]) => [k.toLowerCase(), v])
        )
      },
      body: {},
      requireAuth: true,
      responseType: 'json'
    })
    if (!proxied.ok) {
      throw new HubClientError(
        proxied.statusCode,
        proxied.errorCode ?? `HTTP_${proxied.statusCode}`,
        proxied.errorMessage ?? `连通测试失败（HTTP ${proxied.statusCode}）`,
        proxied.errorDetails
      )
    }
    const data = proxied.data ?? {}
    return {
      ok: data['ok'] === true,
      connector: parseConnectorView(data),
      latencyMs: typeof data['latencyMs'] === 'number' ? data['latencyMs'] : 0,
      ...(typeof data['model'] === 'string' ? { model: data['model'] } : {}),
      ...(typeof data['errorCode'] === 'string' ? { errorCode: data['errorCode'] } : {}),
      ...(typeof data['errorMessage'] === 'string' ? { errorMessage: data['errorMessage'] } : {})
    }
  }

  const res = await fetch(
    `${normalized.endpointUrl}/api/hub/v1/connectors/${encodeURIComponent(connectorId)}/test`,
    {
      method: 'POST',
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({})
    }
  )
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) {
    throw new HubClientError(
      res.status,
      typeof data['code'] === 'string' ? data['code'] : `HTTP_${res.status}`,
      typeof data['message'] === 'string' ? data['message'] : `连通测试失败（HTTP ${res.status}）`,
      data
    )
  }
  return {
    ok: data['ok'] === true,
    connector: parseConnectorView(data),
    latencyMs: typeof data['latencyMs'] === 'number' ? data['latencyMs'] : 0,
    errorCode: typeof data['errorCode'] === 'string' ? data['errorCode'] : undefined,
    modelCount: typeof data['modelCount'] === 'number' ? data['modelCount'] : undefined,
    models: Array.isArray(data['models']) ? (data['models'] as GeminiModel[]) : undefined
  }
}

export async function fetchHubProviderModels(
  auth: HubAuthParams,
  input: {
    readonly providerId?: 'gemini' | 'qwen' | 'doubao'
    readonly connectorId?: string
    readonly apiKey?: string
    readonly baseUrl?: string
    readonly region?: string
    readonly model?: string
  } = {}
): Promise<HubGeminiModelsFetchResult> {
  const normalized = normalizeServerUrl(auth.endpointUrl)
  if (!normalized.ok) {
    throw new HubClientError(400, 'INVALID_SERVER_URL', normalized.error)
  }
  const connectorId = input.connectorId?.trim()
  const provider = input.providerId ?? 'gemini'
  const url = connectorId
    ? `${normalized.endpointUrl}/api/hub/v1/connectors/${encodeURIComponent(connectorId)}/models`
    : `${normalized.endpointUrl}/api/hub/v1/connectors/${encodeURIComponent(provider)}/models`
  const payload: Record<string, unknown> = {}
  if (input.apiKey?.trim()) {
    payload['secret'] = { apiKey: input.apiKey.trim() }
  }
  const config: Record<string, unknown> = {}
  if (input.baseUrl?.trim()) config['baseUrl'] = input.baseUrl.trim()
  if (input.region?.trim()) config['region'] = input.region.trim()
  if (input.model?.trim()) config['model'] = input.model.trim()
  if (Object.keys(config).length > 0) {
    payload['config'] = config
  }
  return requestAuthedJson<HubGeminiModelsFetchResult>(auth, url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.accessToken}`,
      ...buildReplayHeaders(auth.clockOffsetMs)
    },
    body: JSON.stringify(payload)
  })
}

export async function fetchHubGeminiModels(
  auth: HubAuthParams,
  input: {
    readonly connectorId?: string
    readonly apiKey?: string
    readonly baseUrl?: string
  } = {}
): Promise<HubGeminiModelsFetchResult> {
  return fetchHubProviderModels(auth, { ...input, providerId: 'gemini' })
}

export async function updateHubCloudConnectorConfig(
  auth: HubAuthParams,
  connectorId: string,
  patch: HubCloudConnectorConfigPatchInput
): Promise<HubCloudConnectorView> {
  const normalized = normalizeServerUrl(auth.endpointUrl)
  if (!normalized.ok) {
    throw new HubClientError(400, 'INVALID_SERVER_URL', normalized.error)
  }
  const body: Record<string, unknown> = {}
  if (patch.displayName !== undefined) body['displayName'] = patch.displayName
  if (patch.alias !== undefined) body['alias'] = patch.alias
  if (patch.expectedConfigVersion !== undefined) body['expectedConfigVersion'] = patch.expectedConfigVersion
  if (patch.secret && (patch.secret.apiKey?.trim() || patch.secret.token?.trim())) {
    body['secret'] = {
      ...(patch.secret.apiKey?.trim() ? { apiKey: patch.secret.apiKey.trim() } : {}),
      ...(patch.secret.token?.trim() ? { token: patch.secret.token.trim() } : {})
    }
  }
  if (patch.config) {
    body['config'] = patch.config
  }
  const res = await requestAuthedJson<Record<string, unknown>>(
    auth,
    `${normalized.endpointUrl}/api/hub/v1/connectors/${encodeURIComponent(connectorId)}/config`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify(body)
    }
  )
  return parseConnectorView(res)
}

export async function executeHubConnectorRun(
  auth: HubAuthParams,
  input: {
    readonly connectorId?: string
    readonly providerId: HubPlatformId
    readonly accountId: string
    readonly botId: string
    readonly conversationId: string
    readonly prompt: string
    readonly requestId?: string
    readonly messageId?: string
    readonly replyToMessageId?: string
    readonly attachmentIds?: readonly string[]
    readonly isolatedRun?: boolean
    readonly topicKey?: string
    readonly topicLabel?: string
    readonly relayMeta?: {
      readonly isRelay?: boolean
      readonly parentRequestId?: string
      readonly parentMessageId?: string
      readonly speakerBotId?: string
      readonly speakerDepth?: number
      readonly invokedByBotId?: string
      readonly isCoordinatorReport?: boolean
      readonly isToolContinuation?: boolean
    }
  }
): Promise<HubConnectorRunResult> {
  const normalized = normalizeServerUrl(auth.endpointUrl)
  if (!normalized.ok) {
    throw new HubClientError(400, 'INVALID_SERVER_URL', normalized.error)
  }
  return requestAuthedJson<HubConnectorRunResult>(auth, `${normalized.endpointUrl}/api/hub/v1/connector-runs`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.accessToken}`,
      ...buildReplayHeaders(auth.clockOffsetMs)
    },
    body: JSON.stringify({
      action: 'execute',
      ...input
    })
  })
}

export async function cancelHubConnectorRun(
  auth: HubAuthParams,
  requestId: string
): Promise<{ ok: boolean; accepted: boolean; cancelled: boolean; alreadyFinished: boolean }> {
  const normalized = normalizeServerUrl(auth.endpointUrl)
  if (!normalized.ok) {
    throw new HubClientError(400, 'INVALID_SERVER_URL', normalized.error)
  }
  return requestAuthedJson(auth, `${normalized.endpointUrl}/api/hub/v1/connector-runs`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.accessToken}`,
      ...buildReplayHeaders(auth.clockOffsetMs)
    },
    body: JSON.stringify({
      action: 'cancel',
      requestId
    })
  })
}

export async function deleteHubCloudConnector(
  auth: HubAuthParams,
  connectorId: string
): Promise<{ revoked: boolean; connector: HubCloudConnectorView }> {
  const res = await requestAuthedJson<Record<string, unknown>>(
    auth,
    `${auth.endpointUrl}/api/hub/v1/connectors/${encodeURIComponent(connectorId)}`,
    {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        ...buildReplayHeaders(auth.clockOffsetMs)
      }
    }
  )
  return {
    revoked: res['revoked'] === true,
    connector: parseConnectorView(res)
  }
}

/* -------------------------------------------------------------------------- */
/* RHEA-698: Relay Continue, Prompt Templates Sync & Server Whitelisted Export */
/* -------------------------------------------------------------------------- */

export async function continueHubConversationRelay(
  auth: HubAuthParams,
  conversationId: string
): Promise<{ ok: boolean; conversationId: string; relayState: HubRoomRelayState }> {
  return requestAuthedJson(auth, 
    `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/relay/continue`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        'X-Hub-Capabilities': WEB_HUB_CAPABILITIES.join(','),
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify({})
    }
  )
}

export interface HubPromptTemplatesResponse {
  readonly ok: boolean
  readonly seeded: boolean
  readonly templates: readonly {
    readonly id: string
    readonly title: string
    readonly description?: string
    readonly body: string
    readonly trigger?: string
    readonly category?: string
    readonly pinned?: boolean
    readonly usageCount?: number
    readonly builtIn?: boolean
    readonly createdAt: number
    readonly updatedAt: number
  }[]
  readonly configSeq: number
}

export async function fetchHubPromptTemplates(
  auth: HubAuthParams
): Promise<HubPromptTemplatesResponse> {
  return requestAuthedJson<HubPromptTemplatesResponse>(auth, 
    `${auth.endpointUrl}/api/hub/v1/prompt-templates`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        'X-Hub-Capabilities': WEB_HUB_CAPABILITIES.join(',')
      }
    }
  )
}

export async function upsertHubPromptTemplate(
  auth: HubAuthParams,
  payload: {
    readonly id?: string
    readonly title: string
    readonly body: string
    readonly description?: string
    readonly trigger?: string
    readonly category?: string
    readonly pinned?: boolean
    readonly builtIn?: boolean
    readonly usageCount?: number
  }
): Promise<HubPromptTemplatesResponse & { readonly template: HubPromptTemplatesResponse['templates'][number] }> {
  return requestAuthedJson(auth, 
    `${auth.endpointUrl}/api/hub/v1/prompt-templates`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        'X-Hub-Capabilities': WEB_HUB_CAPABILITIES.join(','),
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify(payload)
    }
  )
}

export async function updateHubPromptTemplate(
  auth: HubAuthParams,
  templateId: string,
  patch: {
    readonly title?: string
    readonly body?: string
    readonly description?: string | null
    readonly trigger?: string | null
    readonly category?: string | null
    readonly pinned?: boolean
    readonly recordUse?: boolean
  }
): Promise<HubPromptTemplatesResponse & { readonly template: HubPromptTemplatesResponse['templates'][number] }> {
  return requestAuthedJson(auth, 
    `${auth.endpointUrl}/api/hub/v1/prompt-templates/${encodeURIComponent(templateId)}`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        'X-Hub-Capabilities': WEB_HUB_CAPABILITIES.join(','),
        ...buildReplayHeaders(auth.clockOffsetMs)
      },
      body: JSON.stringify(patch)
    }
  )
}

export async function deleteHubPromptTemplate(
  auth: HubAuthParams,
  templateId: string
): Promise<HubPromptTemplatesResponse & { readonly deleted: boolean; readonly templateId: string }> {
  return requestAuthedJson(auth, 
    `${auth.endpointUrl}/api/hub/v1/prompt-templates/${encodeURIComponent(templateId)}`,
    {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        'X-Hub-Capabilities': WEB_HUB_CAPABILITIES.join(','),
        ...buildReplayHeaders(auth.clockOffsetMs)
      }
    }
  )
}

export interface HubConversationExportResult {
  readonly content: string
  readonly filename: string
  readonly contentType: string
  readonly truncated: boolean
  readonly limitBytes: number
}

function parseContentDispositionFilename(headerValue: string | null, fallbackExt: 'md' | 'json'): string {
  if (headerValue) {
    const starMatch = /filename\*=UTF-8''([^;\s]+)/i.exec(headerValue)
    if (starMatch?.[1]) {
      try {
        const decoded = decodeURIComponent(starMatch[1]).replace(/[\r\n/\\]+/g, '-')
        if (decoded.trim()) return decoded.trim()
      } catch {
        /* fall through to ASCII filename */
      }
    }
    const plainMatch = /filename="([^"]+)"/i.exec(headerValue)
    if (plainMatch?.[1]?.trim()) {
      return plainMatch[1].trim().replace(/[\r\n/\\]+/g, '-')
    }
  }
  return `conversation.${fallbackExt}`
}

export async function exportHubConversation(
  auth: HubAuthParams,
  conversationId: string,
  format: 'md' | 'json'
): Promise<HubConversationExportResult> {
  const desktopBridge = getDesktopServerProfilesBridge()
  if (desktopBridge && isDesktopVaultTokenSentinel(auth.accessToken)) {
    const hubId = auth.hubId?.trim() || resolveDesktopProxyHubId(auth.endpointUrl)
    const accountId = auth.accountId?.trim() || (hubId ? resolveDesktopActiveAccountId(hubId) : null)
    if (!hubId || !accountId) {
      throw new HubClientError(401, 'UNAUTHORIZED', '桌面加密会话未绑定活跃服务器或账号')
    }
    const proxied = await desktopBridge.proxyRequest({
      hubId,
      accountId,
      method: 'GET',
      path: `/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/export?format=${format}`,
      headers: {
        'x-client-version': WEB_HUB_CLIENT_VERSION,
        'x-hub-capabilities': WEB_HUB_CAPABILITIES.join(',')
      },
      requireAuth: true,
      responseType: 'binary'
    })
    if (!proxied.ok || !proxied.binaryBase64) {
      throw new HubClientError(
        proxied.statusCode,
        proxied.errorCode ?? 'HTTP_ERROR',
        proxied.errorMessage ?? `HTTP ${proxied.statusCode}`
      )
    }
    const bytes = decodeBase64Bytes(proxied.binaryBase64)
    const content = new TextDecoder('utf-8').decode(bytes)
    const contentType =
      proxied.contentType ??
      (format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8')
    return {
      content,
      filename: `conversation.${format}`,
      contentType,
      truncated: false,
      limitBytes: 2 * 1024 * 1024
    }
  }

  let response: Response
  try {
    response = await fetch(
      `${auth.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}/export?format=${format}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
          'X-Client-Version': WEB_HUB_CLIENT_VERSION,
          'X-Hub-Capabilities': WEB_HUB_CAPABILITIES.join(',')
        }
      }
    )
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'Network error'
    throw new HubClientError(0, 'NETWORK_ERROR', rawMsg)
  }
  const text = await response.text()
  if (!response.ok) {
    let code = 'HTTP_ERROR'
    let message = response.statusText || `HTTP ${response.status}`
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      if (typeof parsed['code'] === 'string') code = parsed['code']
      if (typeof parsed['message'] === 'string') message = parsed['message']
    } catch {
      /* non-JSON error body */
    }
    throw new HubClientError(response.status, code, message)
  }
  const filename = parseContentDispositionFilename(
    response.headers.get('content-disposition'),
    format
  )
  const truncated = response.headers.get('x-export-truncated') === 'true'
  const limitBytes = Number(response.headers.get('x-export-limit-bytes')) || 2 * 1024 * 1024
  return {
    content: text,
    filename,
    contentType:
      response.headers.get('content-type') ||
      (format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8'),
    truncated,
    limitBytes
  }
}

interface Invite {
  inviteId: string
  workspaceName: string
  inviterDisplayName: string
  targetUsername?: string
  expiresAtMs: number
}

export interface WorkspaceList {
  pendingInvites: Invite[]
  workspaces: {
    workspaceId: string
    name: string
    myRole: string
    isActive: boolean
    members: { accountId: string; username?: string; role: string }[]
    pendingInvites: Invite[]
  }[]
}

export type WorkspaceAction =
  | { kind: 'create'; name: string }
  | { kind: 'invite'; workspaceId: string; targetUsername: string }
  | { kind: 'accept' | 'decline' | 'revoke'; inviteId: string }
  | { kind: 'leave'; workspaceId: string }
  | { kind: 'remove'; workspaceId: string; accountId: string }

function directoryRequest<T>(auth: HubAuthParams, path: string, body?: object, method = body ? 'POST' : 'GET') {
  return requestAuthedJson<T>(auth, auth.endpointUrl + '/api/hub/v1/' + path, {
    method,
    headers: { Authorization: 'Bearer ' + auth.accessToken, 'Content-Type': 'application/json',
      'X-Hub-Capabilities': WEB_HUB_CAPABILITIES.join(','),
      // Every write needs them, including a DELETE without a body.
      ...(method === 'GET' ? {} : buildReplayHeaders(auth.clockOffsetMs)) },
    body: JSON.stringify(body)
  })
}

export function listWorkspaces(auth: HubAuthParams) {
  return directoryRequest<WorkspaceList>(auth, 'workspaces')
}

export function manageWorkspace(auth: HubAuthParams, action: WorkspaceAction) {
  const post = (suffix: string, body: object = {}) => directoryRequest(auth, 'workspaces' + suffix, body)
  const id = encodeURIComponent
  switch (action.kind) {
    case 'create': return post('', { name: action.name, activate: false })
    case 'invite': return post('/' + id(action.workspaceId) + '/invites', { targetUsername: action.targetUsername })
    case 'remove': return post('/' + id(action.workspaceId) + '/members/' + id(action.accountId) + '/revoke')
    case 'leave': return post('/' + id(action.workspaceId) + '/leave')
    default: return post('/invites/' + id(action.inviteId) + '/' + action.kind, { activate: false })
  }
}

function rejectLocalCredentials(text: string): void {
  if (containsLocalSecret(text) || /"(?:cookies?|electronPartition|accessToken|refreshToken|privateKey|apiKey|storageState)"\s*:/i.test(text)) {
    throw new HubClientError(403, 'LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN', '内容包含本机凭据，请移除后再发送。')
  }
}

export async function registerLocalBots(auth: HubAuthParams, bots: readonly object[]) {
  rejectLocalCredentials(JSON.stringify(bots))
  return directoryRequest<{ bots: HubBotDirectoryItem[]; failedCount: number }>(auth, 'directory/bots/batch', { bots, atomic: true })
}

export interface LocalBotPatch {
  displayName?: string
  avatar?: { kind: string; value: string; color?: string } | null
  role?: string | null
  groupId?: string | null
  capabilities?: readonly BotCapabilityTag[]
  expectedConfigVersion?: number
  connectorState?: HubBotDirectoryItem['connectorState']
  visibilityScope?: HubBotDirectoryItem['visibilityScope']
  workspaceId?: string
  /** Per-bot explicit Grok main-session direct DM authorization toggle (Scheme B). */
  mainSessionDirectDmAuthorized?: boolean
  /** The user made this rename themselves. Automatic sync must not set it for platform-supplied names. */
  userEdit?: boolean
}

export interface LocalBotPatchResult {
  readonly bot?: HubBotDirectoryItem
  /** The Hub stored the name as user-set, so older desktops cannot change it back. */
  readonly nameProtected?: boolean
}

export async function patchLocalBot(auth: HubAuthParams, key: string, change: LocalBotPatch) {
  rejectLocalCredentials(JSON.stringify(change))
  return directoryRequest<LocalBotPatchResult>(auth, 'directory/bots/' + encodeURIComponent(key), change, 'PATCH')
}

export function tombstoneLocalBot(auth: HubAuthParams, key: string, callerNodeId: string) {
  return directoryRequest(
    auth,
    'directory/bots/' + encodeURIComponent(key),
    { tombstone: true, callerNodeId },
    'DELETE'
  )
}

export function revokeLocalBots(auth: HubAuthParams, routeKeys: string[]) {
  return directoryRequest(auth, 'directory/bots/batch-revoke', { routeKeys })
}

export interface HubBotGroupRecord {
  readonly groupId: string
  readonly name: string
  readonly sortOrder: number
  readonly configVersion?: number
  /** Chosen by the client that created the group. */
  readonly creationKey?: string
}

/** Strictly reuses existing Rust Hub `/api/hub/v1/bot-groups*` endpoints (`RHEA-768 P1-1`). */
export function fetchHubBotGroups(auth: HubAuthParams) {
  return directoryRequest<{ groups: readonly HubBotGroupRecord[] }>(auth, 'bot-groups', undefined, 'GET')
}

/** Repeating a request with the same `creationKey` returns the group it created the first time. */
export function createHubBotGroup(
  auth: HubAuthParams,
  input: { name: string; sortOrder?: number; creationKey?: string }
) {
  return directoryRequest<{ group: HubBotGroupRecord }>(auth, 'bot-groups', input, 'POST')
}

export function updateHubBotGroup(
  auth: HubAuthParams,
  groupId: string,
  input: { name?: string; sortOrder?: number; expectedConfigVersion?: number }
) {
  return directoryRequest<{ group: HubBotGroupRecord }>(
    auth,
    'bot-groups/' + encodeURIComponent(groupId),
    input,
    'PATCH'
  )
}

export function reorderHubBotGroups(
  auth: HubAuthParams,
  orders: readonly { groupId: string; sortOrder: number }[]
) {
  return directoryRequest<{ groups: readonly HubBotGroupRecord[] }>(
    auth,
    'bot-groups/reorder',
    { orders },
    'PUT'
  )
}

export interface HubBotGroupDeletion {
  readonly ok: boolean
  /** The group that received the deleted group's Bots. */
  readonly movedToGroupId: string
  readonly movedBotRouteKeys: readonly string[]
}

export function deleteHubBotGroup(auth: HubAuthParams, groupId: string) {
  return directoryRequest<HubBotGroupDeletion>(auth, 'bot-groups/' + encodeURIComponent(groupId), undefined, 'DELETE')
}

// Resolve mounted quotes together, preserving request order even when two
// selections point to the same message. Never cache excerpts under message IDs.
type QuoteRequest = { ref: HubMessageReference; finish: (item?: ResolvedMessageReferenceItem) => void }
const quoteBatches = new WeakMap<HubAuthParams, QuoteRequest[]>()
export function resolveSelection(auth: HubAuthParams, ref: HubMessageReference) {
  return new Promise<ResolvedMessageReferenceItem | undefined>((finish) => {
    const pending = quoteBatches.get(auth)
    if (pending) {
      pending.push({ ref, finish })
      return
    }
    const batch: QuoteRequest[] = [{ ref, finish }]
    quoteBatches.set(auth, batch)
    queueMicrotask(async () => {
      quoteBatches.delete(auth)
      while (batch.length) {
        const chunk = batch.splice(0, MAX_RESOLVE_BATCH_SIZE)
        const response = await resolveHubMessageReferences(auth, chunk.map(({ ref }) => ({
          sourceHubId: ref.sourceHubId,
          sourceConversationId: ref.sourceConversationId,
          sourceMessageId: ref.sourceMessageId,
          selection: ref.selection
        }))).catch(() => undefined)
        chunk.forEach(({ ref, finish }, index) => {
          const item = response?.results?.[index]
          finish(item?.ref.sourceHubId === ref.sourceHubId &&
            item.ref.sourceConversationId === ref.sourceConversationId &&
            item.ref.sourceMessageId === ref.sourceMessageId ? item : undefined)
        })
      }
    })
  })
}
