import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  CheckCircle2,
  Cpu,
  ExternalLink,
  Lock,
  Pencil,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserCheck
} from 'lucide-react'
import { getPlatform } from '@adapters/platforms'
import type { PlatformId } from '@adapters/types'
import { GEMINI_BASE_URL, GEMINI_MODEL, type GeminiModel } from '@shared/gemini'
import { QWEN_MODEL } from '@shared/qwen'
import { DOUBAO_MODEL, DOUBAO_MODELS } from '@shared/doubao'
import { resolveBotAvailability, type ProviderAuthState } from '@shared/hub/botAvailability'
import { BotAvailabilityBadge } from '@/components/hub-client/BotAvailabilityBadge'
import { getPlatformInspector } from '@/components/info/platformInspector'
import { Button } from '@/components/ui/Button'
import { PlatformGlyph } from '@/components/ui/PlatformGlyph'
import { Select } from '@/components/ui/Select'
import { isElectron } from '@/lib/bridge'
import { getPlatformCapability } from '@/lib/platformCapabilities'
import {
  createIdempotencyKey,
  deleteHubCloudConnector,
  diagnoseConnectorError,
  fetchHubProviderModels,
  HubClientError,
  listHubCloudConnectors,
  registerHubCloudConnector,
  testHubCloudConnector,
  updateHubCloudConnectorConfig,
  type HubCloudConnectorConfigPatchInput,
  type ConnectorErrorDiagnosis,
  type HubCloudConnectorView,
  type HubProviderModelListMode
} from '@/services/hubClient'
import {
  DELETED_CONNECTOR_MESSAGE,
  saveConnectorConfig,
  withoutConflicts,
  type ConnectorChanges,
  type ConnectorConflict,
  type ConnectorSecret
} from '@/services/connectorConfigSave'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { ConnectorConflictNotice } from './ConnectorConflictNotice'

/** The form as the user sees it, with defaults filled in for unset fields. */
interface ConnectorForm {
  readonly name: string
  readonly endpointUrl: string
  readonly region: 'cn' | 'intl'
  readonly model: string
  readonly systemInstruction: string
  readonly enableSearchGrounding: boolean
  readonly showThinking: boolean
  readonly thinkingLevel: 'default' | 'low' | 'medium' | 'high'
}

export type CloudDirectPlatformId = 'gemini' | 'qwen' | 'doubao' | 'hermes' | 'ds-bot'

export interface PriorityBotConnectorGuide {
  readonly platformId: PlatformId
  readonly displayLabel: string
  readonly tier: 'T1' | 'T2' | 'T3' | 'T4'
  readonly executionMode: 'cloud_direct' | 'private_gateway' | 'desktop_local_node'
  readonly authPathSummary: string
  readonly steps: readonly string[]
  readonly fallbackLabel: string
  readonly officialNativeUrl: string | null
  readonly securityBoundaryNote: string
  readonly returnCallbackSummary: string
}

/**
 * Authoritative connector & fallback guide aligned for ALL 14 platforms,
 * distinguishing T1 cloud API consoles, T3 private gateways, and T2/T4
 * desktop native login / Mac mini resident execution node binding.
 */
export const PRIORITY_BOT_CONNECTOR_GUIDES: Readonly<Partial<Record<PlatformId, PriorityBotConnectorGuide>>> = {
  grok: {
    platformId: 'grok',
    displayLabel: 'Grok Bot',
    tier: 'T2',
    executionMode: 'desktop_local_node',
    authPathSummary:
      'Grok 尚未开放官方服务端 OAuth 云连接器，需通过桌面端 BotArk 原生登录授权，或绑定常驻 Mac mini 桌面执行节点运行，绝不强行云化或伪造云端在线。',
    steps: [
      '在桌面端 BotArk（推荐常驻 Mac mini 桌面执行节点）打开 Grok 原生隔离登录窗口完成真实账号授权',
      '登录完成后桌面节点自动向中央服务器回传账号身份（handle/别名）与在线心跳，回到本页点击「刷新授权状态」即可生效',
      '若登录态过期或撤销，可在桌面端一键重新授权并自动回刷；临时只读访问可打开官方网页（不会回传 BotArk 登录态）'
    ],
    fallbackLabel: '打开 Grok 官方网页（仅临时访问）',
    officialNativeUrl: 'https://x.ai/bot',
    securityBoundaryNote: 'Grok 浏览器会话与 Cookie 仅存桌面加密分区，绝不上传至中央服务器或云端。',
    returnCallbackSummary: '桌面端完成授权后自动通过执行节点心跳回刷 Hub，点击下方「刷新授权状态」立即同步身份。'
  },
  'meta-muse': {
    platformId: 'meta-muse',
    displayLabel: 'Meta Muse',
    tier: 'T4',
    executionMode: 'desktop_local_node',
    authPathSummary:
      'Meta Muse 依赖桌面端隔离会话与 Library/Computer/Sharing 专属能力，由已授权桌面执行节点（支持 Mac mini 常驻）承载。',
    steps: [
      '在桌面端 BotArk（或常驻 Mac mini 执行节点）完成 Meta Muse 真实账号登录',
      '登录成功后执行节点自动上报真实账号身份与托管连接器状态至 Hub，点击「刷新授权状态」即同步到当前端',
      '会话过期或节点离线时在桌面端重新登录授权；如需临时查看可打开官方网页（不回传 BotArk 登录态）'
    ],
    fallbackLabel: '打开 Meta Muse 官方网页（仅临时访问）',
    officialNativeUrl: 'https://muse.ai/',
    securityBoundaryNote: '本地登录态与工作区文件仅在受权桌面节点处理，绝不绕过平台限制或上传私密凭据。',
    returnCallbackSummary: '桌面节点登录成功后自动上报账号身份，点击「刷新授权状态」即可回刷当前界面。'
  },
  dot: {
    platformId: 'dot',
    displayLabel: 'Codex / Dot',
    tier: 'T2',
    executionMode: 'desktop_local_node',
    authPathSummary:
      'Codex / Dot 依赖桌面端真实会话凭据与原生 App-Server 通道，需通过已授权桌面执行节点（支持 Mac mini 常驻）接入。',
    steps: [
      '在桌面端 BotArk（或常驻 Mac mini 执行节点）完成 ChatGPT Dots 原生登录或导入受保护凭据',
      '桌面节点自动将账号身份（邮箱/句柄）与状态回传 Hub，回到本页点击「刷新授权状态」即可查看已登录身份',
      '若令牌过期或被撤销，请在桌面节点点击重新授权；临时网页访问请使用官方网页入口'
    ],
    fallbackLabel: '打开 ChatGPT Dots 官方网页（仅临时访问）',
    officialNativeUrl: 'https://chatgpt.com/dots',
    securityBoundaryNote: 'Codex/Dot 会话凭据仅保留在桌面本地加密存储，不向 Hub 上传本地 Cookie 或私钥。',
    returnCallbackSummary: '桌面节点完成登录或令牌刷新后自动同步身份到 Hub，点击「刷新授权状态」立即回刷。'
  },
  gemini: {
    platformId: 'gemini',
    displayLabel: 'Google Gemini (API)',
    tier: 'T1',
    executionMode: 'cloud_direct',
    authPathSummary:
      '支持在 Web 与桌面端直接配置 API Key、Base URL、实时拉取/刷新模型列表、选择模型、设置每 Bot 系统提示词、Google Search 联网检索与思考摘要（不搬运桌面本地密钥，桌面离线仍可用）。',
    steps: [
      '前往 Google AI Studio 获取受限 API Key，回到本页粘贴并填写 Base URL（可选）',
      '点击「测试并拉取模型列表」由 Hub 服务端真实拉取可用模型，选择目标模型并配置每 Bot 系统提示词',
      '保存后加密落盘于 Hub Trust Zone 2B，后续可保留已存密钥随时切换模型或更新提示词，亦可一键撤销擦除'
    ],
    fallbackLabel: '前往 Google AI Studio 获取 API Key',
    officialNativeUrl: 'https://aistudio.google.com/apikey',
    securityBoundaryNote: 'API Key 仅加密落盘于 Hub Trust Zone 2B 凭据库（0600），绝不写入浏览器 localStorage 或日志。',
    returnCallbackSummary: '在 Google AI Studio 创建 Key 后返回本页填入并点击「测试并拉取模型列表」。'
  },
  'gemini-web': {
    platformId: 'gemini-web',
    displayLabel: 'Gemini Web (网页版)',
    tier: 'T4',
    executionMode: 'desktop_local_node',
    authPathSummary:
      'Gemini Web 依赖桌面端 Google 隔离浏览器分区（支持 Gems 与网页会话），由已授权桌面执行节点（推荐 Mac mini 常驻）提供，纯云端场景请使用 Gemini API（T1）。',
    steps: [
      '在桌面端 BotArk（或常驻 Mac mini 节点）使用 Google 账号登录 Gemini Web 隔离分区',
      '桌面执行节点自动上报真实 Google 账号身份与在线心跳，点击「刷新授权状态」即可同步',
      '节点离线或会话过期时在桌面节点重新登录，或临时打开官方网页 / 改用 Gemini (API Key)'
    ],
    fallbackLabel: '打开 Gemini Web 官方网页（仅临时访问）',
    officialNativeUrl: 'https://gemini.google.com/app',
    securityBoundaryNote: 'Google 网页 Cookie 严禁上传中央服务器；纯云端场景请配置 Gemini (API Key)。',
    returnCallbackSummary: '桌面端完成 Google 分区登录后自动回传状态，点击「刷新授权状态」即可查看身份。'
  },
  antigravity: {
    platformId: 'antigravity',
    displayLabel: 'Antigravity',
    tier: 'T4',
    executionMode: 'desktop_local_node',
    authPathSummary:
      'Antigravity 依赖桌面端真实账号登录与云端沙盒控制链路，通过已授权桌面执行节点（支持 Mac mini 常驻）向 Web/移动端安全协同。',
    steps: [
      '在桌面端 BotArk（或常驻 Mac mini 执行节点）完成 Antigravity 原生登录并确认账号健康',
      '节点在线后自动回传账号身份与托管连接器列表，点击「刷新授权状态」同步至当前端',
      '若会话过期或节点离线，请在桌面端重新授权，或临时打开 Antigravity 官方网页'
    ],
    fallbackLabel: '打开 Antigravity 官方网页（仅临时访问）',
    officialNativeUrl: 'https://antigravity.google.com/',
    securityBoundaryNote: '本地授权会话与沙盒令牌留在桌面隔离分区，不向 Hub 自动上传。',
    returnCallbackSummary: '桌面端登录完成后由执行节点回刷账号身份与在线状态。'
  },
  hark: {
    platformId: 'hark',
    displayLabel: 'Hark',
    tier: 'T4',
    executionMode: 'desktop_local_node',
    authPathSummary: 'Hark 依赖桌面端隔离登录窗口与 Cookie 探测，由已授权桌面执行节点（支持 Mac mini 常驻）运行。',
    steps: [
      '在桌面端 BotArk（或常驻 Mac mini 节点）打开 Hark 登录窗口完成授权',
      '登录完成后执行节点回传账号身份，回到本页点击「刷新授权状态」确认在线',
      '会话过期或撤销时在桌面端重新登录授权'
    ],
    fallbackLabel: '打开 Hark 官方网页（仅临时访问）',
    officialNativeUrl: 'https://app.hark.com/',
    securityBoundaryNote: 'Hark 会话 Cookie 严格保留在桌面执行节点加密分区，绝不上传 Hub。',
    returnCallbackSummary: '桌面端完成授权后自动回刷节点托管连接器身份。'
  },
  cue: {
    platformId: 'cue',
    displayLabel: 'Cue (Manus)',
    tier: 'T2',
    executionMode: 'desktop_local_node',
    authPathSummary: 'Cue 当前通过桌面端原生协议与隔离窗口授权，由已授权桌面执行节点（支持 Mac mini 常驻）承载。',
    steps: [
      '在桌面端 BotArk（或常驻 Mac mini 节点）完成 Cue 原生登录并同步 Agent 列表',
      '桌面节点自动上报已验证账号身份，点击「刷新授权状态」回刷 Web 视图',
      '授权失效时在桌面端重新登录或更新凭据'
    ],
    fallbackLabel: '打开 Cue 官方网页（仅临时访问）',
    officialNativeUrl: 'https://cue.im/',
    securityBoundaryNote: 'Cue 会话凭据与沙盒上下文仅留桌面执行节点，不上传至中央服务器。',
    returnCallbackSummary: '桌面端完成 Cue 登录与同步后自动回刷至当前服务器。'
  },
  today: {
    platformId: 'today',
    displayLabel: 'Today',
    tier: 'T4',
    executionMode: 'desktop_local_node',
    authPathSummary: 'Today 依赖桌面本机凭据文件与粘性个人轮询线程，仅通过已授权桌面执行节点（支持 Mac mini 常驻）运行。',
    steps: [
      '在桌面端 BotArk（或常驻 Mac mini 节点）导入并验证 Today 本机凭据',
      '桌面节点保持在线并上报身份状态，点击「刷新授权状态」回刷',
      '凭据过期时在桌面端重新导入授权'
    ],
    fallbackLabel: '打开 Today 官方网页（仅临时访问）',
    officialNativeUrl: 'https://today.ai/',
    securityBoundaryNote: 'Today 本机凭据严禁上传至 Hub 或浏览器存储。',
    returnCallbackSummary: '桌面端验证凭据后通过执行节点心跳同步状态。'
  },
  orca: {
    platformId: 'orca',
    displayLabel: 'Orca',
    tier: 'T4',
    executionMode: 'desktop_local_node',
    authPathSummary: 'Orca 依赖本机 `orca` CLI 与运行时认证，由已授权桌面执行节点（支持 Mac mini 常驻）执行。',
    steps: [
      '在桌面端 BotArk（或常驻 Mac mini 节点）确认本机 `orca` CLI 已完成登录认证',
      '桌面节点自动暴露已授权 Orca Bot 清单与账号身份，点击「刷新授权状态」回刷',
      'CLI 认证过期时在桌面宿主终端重新登录后刷新节点状态'
    ],
    fallbackLabel: '查看 Orca 官方文档',
    officialNativeUrl: 'https://orca.dev/docs/bots',
    securityBoundaryNote: '本机 CLI 凭据与执行权限严格限定在受权桌面执行节点。',
    returnCallbackSummary: '桌面宿主机完成 CLI 认证后由执行节点自动同步。'
  }
}

export function getPriorityConnectorGuide(platformId: PlatformId): PriorityBotConnectorGuide | null {
  return PRIORITY_BOT_CONNECTOR_GUIDES[platformId] ?? null
}

export function isCloudDirectPlatform(id: PlatformId): id is CloudDirectPlatformId {
  return id === 'gemini' || id === 'qwen' || id === 'doubao' || id === 'hermes' || id === 'ds-bot'
}

export function formatHeartbeatAge(lastHeartbeatAtMs?: number | null, nowMs = Date.now()): string {
  if (!lastHeartbeatAtMs || !Number.isFinite(lastHeartbeatAtMs)) return '无心跳记录'
  const deltaSec = Math.max(0, Math.round((nowMs - lastHeartbeatAtMs) / 1000))
  if (deltaSec < 10) return '刚刚'
  if (deltaSec < 60) return `${deltaSec} 秒前`
  const mins = Math.round(deltaSec / 60)
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.round(mins / 60)
  return `${hours} 小时前`
}

export function formatNodePlatformLabel(platform?: string, displayName?: string): string {
  const lowerName = (displayName || '').toLowerCase()
  const lowerPlatform = (platform || '').toLowerCase()
  if (lowerName.includes('mac mini')) return 'Mac mini 常驻节点 (macOS)'
  if (lowerPlatform === 'mac' || lowerPlatform === 'macos' || lowerPlatform === 'darwin') {
    return 'macOS 桌面节点（支持 Mac mini 常驻）'
  }
  if (lowerPlatform === 'windows' || lowerPlatform === 'win32') return 'Windows 桌面节点'
  if (lowerPlatform === 'linux') return 'Linux 桌面节点'
  return platform ? `${platform} 桌面节点` : '桌面执行节点'
}

/**
 * Pure Web / Unified Hub form for T1 (`gemini`, `qwen`, `doubao`) and T3 (`hermes`, `ds-bot`).
 * For Gemini, restores full original Desktop capabilities:
 * - Keep saved API key when editing existing connector
 * - Base URL + live "Test and load models / Refresh models" calling Hub server (`v1beta/models`)
 * - Real `<Select>` model picker from fetched `GeminiModel[]`
 * - Per-Bot `systemInstruction` multiline editor
 * - `enableSearchGrounding` & `showThinking` toggles
 * - Structured real error diagnosis (`401` / `403` / `429` / timeout / network), ZERO secret leakage
 */
export function WebCloudConnectorStep({
  platformId,
  onSuccess
}: {
  platformId: CloudDirectPlatformId
  onSuccess: () => void
}) {
  const platform = getPlatform(platformId)
  const cap = getPlatformCapability(platformId)
  const guide = getPriorityConnectorGuide(platformId)
  const openHubOpsDrawer = useUnifiedSurfaceStore((s) => s.openHubOpsDrawer)
  const setActiveSurface = useUnifiedSurfaceStore((s) => s.setActiveSurface)
  const profile = useHubConnectionStore((s) => s.getActiveProfile())
  const session = useHubConnectionStore((s) => s.getActiveSession())
  const syncActiveHub = useHubConnectionStore((s) => s.syncActiveHub)
  const selectConversation = useHubConnectionStore((s) => s.selectConversation)

  const submitIdempotencyKeyRef = useRef<string>(createIdempotencyKey(`conn_${platformId}`))
  const [editingConnectorId, setEditingConnectorId] = useState<string | null>(null)
  /** For answers that arrive later: the form may show another Bot by then. */
  const editingIdRef = useRef(editingConnectorId)
  editingIdRef.current = editingConnectorId
  /** What the form showed when this edit started. */
  const [editBase, setEditBase] = useState<{ connector: HubCloudConnectorView; form: ConnectorForm } | null>(null)
  const [conflict, setConflict] = useState<ConnectorConflict | null>(null)
  /** A model list loaded during this edit. */
  const [fetchedModels, setFetchedModels] = useState<GeminiModel[] | null>(null)
  const [createdConversationId, setCreatedConversationId] = useState<string | null>(null)
  const [displayName, setDisplayName] = useState(platform.name)
  const [secret, setSecret] = useState('')
  const [endpointUrl, setEndpointUrl] = useState(
    platformId === 'gemini'
      ? GEMINI_BASE_URL
      : platformId === 'hermes'
        ? 'https://your-gateway.example.com'
        : platformId === 'ds-bot'
          ? 'https://your-gateway.example.com/mcp'
          : ''
  )
  const [region, setRegion] = useState<'cn' | 'intl'>('cn')
  const [model, setModel] = useState(
    platformId === 'gemini'
      ? GEMINI_MODEL
      : platformId === 'qwen'
        ? QWEN_MODEL
        : platformId === 'doubao'
          ? DOUBAO_MODEL
          : ''
  )
  const [providerModels, setProviderModels] = useState<GeminiModel[]>(() =>
    platformId === 'doubao'
      ? DOUBAO_MODELS.map((m) => ({ id: m.id, label: m.label, thinking: true }))
      : []
  )
  const [modelListMode, setModelListMode] = useState<HubProviderModelListMode | null>(
    platformId === 'doubao' ? 'manual_required' : null
  )
  const [modelListNotice, setModelListNotice] = useState<string | null>(
    platformId === 'doubao'
      ? '火山方舟豆包不支持动态拉取账号模型列表，请选择预设模型或手动填写已在方舟控制台开通的模型/推理接入点 ID。'
      : null
  )
  const [modelsFetchedAtMs, setModelsFetchedAtMs] = useState<number | null>(null)
  const [loadingModels, setLoadingModels] = useState(false)
  const [systemInstruction, setSystemInstruction] = useState('')
  const [enableSearchGrounding, setEnableSearchGrounding] = useState(false)
  const [showThinking, setShowThinking] = useState(false)
  const [thinkingLevel, setThinkingLevel] = useState<'default' | 'low' | 'medium' | 'high'>('default')

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [diagnosis, setDiagnosis] = useState<ConnectorErrorDiagnosis | null>(null)
  const [resultMsg, setResultMsg] = useState<string | null>(null)
  const [enrolled, setEnrolled] = useState<HubCloudConnectorView[]>([])
  const [revokedList, setRevokedList] = useState<HubCloudConnectorView[]>([])
  const [connectorActionId, setConnectorActionId] = useState<string | null>(null)

  const isT3 = cap.tier === 'T3'
  const isGemini = platformId === 'gemini'
  const isT1ApiKey = platformId === 'gemini' || platformId === 'qwen' || platformId === 'doubao'
  const connected = Boolean(profile?.hubId && session)
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const primaryConnector = enrolled[0] ?? revokedList[0] ?? null
  const editingConnector = useMemo(
    () => (editingConnectorId ? enrolled.find((c) => c.connectorId === editingConnectorId) ?? null : null),
    [editingConnectorId, enrolled]
  )

  const availability = useMemo(() => {
    let providerAuthState: ProviderAuthState = 'unauthenticated'
    let errorCode: string | undefined
    if (primaryConnector) {
      if (primaryConnector.revoked) {
        providerAuthState = 'revoked'
        errorCode = 'CONNECTOR_REVOKED'
      } else if (primaryConnector.lastTestStatus === 'failed' || primaryConnector.state === 'error') {
        providerAuthState = 'error'
        errorCode = primaryConnector.lastTestErrorCode || 'CONNECTOR_TEST_FAILED'
      } else {
        providerAuthState = 'authenticated'
      }
    }
    const desktopNode = hubScope?.nodes?.[0]
    return resolveBotAvailability({
      providerId: platformId,
      tier: cap.tier,
      locality: isT3 ? 'hub_private_gateway' : 'hub_cloud_connector',
      providerAuthState,
      nodeHealth: desktopNode?.status ?? 'offline',
      lastHeartbeatAtMs: desktopNode?.lastHeartbeatAtMs ?? null,
      errorCode
    })
  }, [primaryConnector, hubScope?.nodes, platformId, cap.tier, isT3])

  const formOf = useCallback((conn: HubCloudConnectorView): ConnectorForm => ({
    name: conn.alias || platform.name,
    endpointUrl: conn.config?.baseUrl || conn.config?.gatewayUrl || (platformId === 'gemini' ? GEMINI_BASE_URL : ''),
    region: conn.config?.region === 'intl' ? 'intl' : 'cn',
    model:
      conn.config?.model ||
      (platformId === 'gemini'
        ? GEMINI_MODEL
        : platformId === 'qwen'
          ? QWEN_MODEL
          : platformId === 'doubao'
            ? DOUBAO_MODEL
            : ''),
    systemInstruction: conn.config?.systemInstruction ?? '',
    enableSearchGrounding: conn.config?.enableSearchGrounding === true,
    showThinking: conn.config?.showThinking === true,
    thinkingLevel:
      conn.config?.thinkingLevel === 'low' ||
      conn.config?.thinkingLevel === 'medium' ||
      conn.config?.thinkingLevel === 'high'
        ? conn.config.thinkingLevel
        : 'default'
  }), [platform.name, platformId])

  const fillForm = useCallback((form: ConnectorForm) => {
    setDisplayName(form.name)
    setEndpointUrl(form.endpointUrl)
    setRegion(form.region)
    setModel(form.model)
    setSystemInstruction(form.systemInstruction)
    setEnableSearchGrounding(form.enableSearchGrounding)
    setShowThinking(form.showThinking)
    setThinkingLevel(form.thinkingLevel)
  }, [])

  /** Starts editing from this copy. Refreshing the list later must not move this starting point. */
  const startEditing = useCallback((conn: HubCloudConnectorView) => {
    setEditingConnectorId(conn.connectorId)
    setEditBase({ connector: conn, form: formOf(conn) })
    setConflict(null)
    setSecret('')
    fillForm(formOf(conn))
    const models = conn.config?.models?.length
      ? [...conn.config.models]
      : platformId === 'doubao'
        ? DOUBAO_MODELS.map((m) => ({ id: m.id, label: m.label, thinking: true }))
        : []
    setProviderModels(models)
    setFetchedModels(null)
  }, [fillForm, formOf, platformId])

  const loadConnectorIntoForm = useCallback((conn: HubCloudConnectorView) => {
    startEditing(conn)
    setCreatedConversationId(null)
    setError(null)
    setDiagnosis(null)
  }, [startEditing])

  const resetToCreateMode = useCallback(() => {
    submitIdempotencyKeyRef.current = createIdempotencyKey(`conn_${platformId}`)
    setEditingConnectorId(null)
    setEditBase(null)
    setConflict(null)
    setFetchedModels(null)
    setCreatedConversationId(null)
    setDisplayName(
      enrolled.length > 0 ? `${platform.name} ${enrolled.length + 1}` : platform.name
    )
    setSecret('')
    setEndpointUrl(
      platformId === 'gemini'
        ? GEMINI_BASE_URL
        : platformId === 'hermes'
          ? 'https://your-gateway.example.com'
          : platformId === 'ds-bot'
            ? 'https://your-gateway.example.com/mcp'
            : ''
    )
    setModel(
      platformId === 'gemini'
        ? GEMINI_MODEL
        : platformId === 'qwen'
          ? QWEN_MODEL
          : platformId === 'doubao'
            ? DOUBAO_MODEL
            : ''
    )
    setProviderModels(
      platformId === 'doubao'
        ? DOUBAO_MODELS.map((m) => ({ id: m.id, label: m.label, thinking: true }))
        : []
    )
    setModelListMode(platformId === 'doubao' ? 'manual_required' : null)
    setModelListNotice(
      platformId === 'doubao'
        ? '火山方舟豆包不支持动态拉取账号模型列表，请选择预设模型或手动填写已在方舟控制台开通的模型/推理接入点 ID。'
        : null
    )
    setModelsFetchedAtMs(null)
    setSystemInstruction('')
    setEnableSearchGrounding(false)
    setShowThinking(false)
    setThinkingLevel('default')
    setError(null)
    setDiagnosis(null)
  }, [enrolled.length, platform.name, platformId])

  const refreshConnectors = useCallback(async () => {
    if (!profile?.hubId || !session) return
    try {
      const list = await listHubCloudConnectors(
        {
          endpointUrl: profile.endpointUrl,
          accessToken: session.accessToken,
          clockOffsetMs: profile.clockOffsetMs
        },
        true
      )
      const active = list.filter((c) => c.providerId === platformId && !c.revoked)
      const revoked = list.filter((c) => c.providerId === platformId && c.revoked)
      setEnrolled(active)
      setRevokedList(revoked)
    } catch {
      /* optional refresh if server does not expose connectors yet */
    }
  }, [profile?.hubId, profile?.endpointUrl, profile?.clockOffsetMs, session?.accessToken, platformId])

  useEffect(() => {
    void refreshConnectors()
  }, [refreshConnectors])

  /** From the list, `saved` is that Bot: its form was only just opened, so the input here is still the old one. */
  const handleLoadProviderModels = async (saved?: HubCloudConnectorView) => {
    if (!profile || !session || loadingModels || !isT1ApiKey) return
    const targetConnectorId = saved?.connectorId ?? editingConnectorId ?? undefined
    const newKey = saved ? '' : secret.trim()
    const stillShown = () => (editingIdRef.current ?? undefined) === targetConnectorId
    if (!newKey && !targetConnectorId) {
      setError(`请先输入 ${platform.name} API Key，或选择已保存的连接器以验证并拉取模型列表。`)
      return
    }
    setLoadingModels(true)
    setError(null)
    setDiagnosis(null)
    setResultMsg(null)
    try {
      const res = await fetchHubProviderModels(
        {
          endpointUrl: profile.endpointUrl,
          accessToken: session.accessToken,
          clockOffsetMs: profile.clockOffsetMs
        },
        {
          providerId: platformId,
          connectorId: targetConnectorId,
          // Left out for a saved Bot, so that the Hub uses what it has.
          apiKey: newKey || undefined,
          baseUrl: isGemini && !saved ? endpointUrl.trim() || undefined : undefined,
          region: platformId === 'qwen' && !saved ? region : undefined,
          model: saved ? undefined : model.trim() || undefined
        }
      )
      if (!stillShown()) {
        if (targetConnectorId) await refreshConnectors()
        return
      }
      const fetched = [...res.models]
      setProviderModels(fetched)
      setFetchedModels(fetched)
      setModelListMode(res.modelListMode ?? 'dynamic')
      setModelListNotice(res.notice ?? null)
      setModelsFetchedAtMs(res.fetchedAtMs)
      // While editing, keep the saved model unless the list belongs to a newly entered key.
      if ((!targetConnectorId || newKey) && fetched.length > 0) {
        setModel((current) => (fetched.some((m) => m.id === current) ? current : fetched[0]!.id))
      }
      setResultMsg(
        res.modelListMode === 'dynamic'
          ? `已从上游实时拉取 ${fetched.length} 个可用模型（${res.baseUrl}）`
          : `API Key 校验通过，已载入 ${fetched.length} 个预设模型（支持手动输入自定义模型 ID）`
      )
      if (targetConnectorId) {
        await refreshConnectors()
      }
    } catch (err) {
      if (!stillShown()) return
      const msg =
        err instanceof HubClientError
          ? err.friendlyMessage
          : err instanceof Error
            ? err.message
            : String(err)
      const code = err instanceof HubClientError ? err.code : 'UPSTREAM_UNAVAILABLE'
      setError(msg)
      setDiagnosis(diagnoseConnectorError(code, msg))
    } finally {
      setLoadingModels(false)
    }
  }

  const enteredSecret = (): ConnectorSecret | undefined =>
    secret.trim() ? (isT3 ? { token: secret.trim() } : { apiKey: secret.trim() }) : undefined

  /** Only what the user changed since the edit started, so that nobody else's changes are sent back. */
  const collectChanges = (base: ConnectorForm): ConnectorChanges => {
    const name = displayName.trim() || platform.name
    const endpoint = endpointUrl.trim() || (isGemini ? GEMINI_BASE_URL : '')
    const nextModel = model.trim() || (isGemini ? GEMINI_MODEL : '')
    return {
      ...(name !== base.name ? { name } : {}),
      ...(endpoint && endpoint !== base.endpointUrl
        ? isGemini ? { baseUrl: endpoint } : isT3 ? { gatewayUrl: endpoint } : {}
        : {}),
      ...(platformId === 'qwen' && region !== base.region ? { region } : {}),
      ...(nextModel && nextModel !== base.model ? { model: nextModel } : {}),
      ...(isT1ApiKey && systemInstruction !== base.systemInstruction ? { systemInstruction } : {}),
      ...(isGemini && enableSearchGrounding !== base.enableSearchGrounding ? { enableSearchGrounding } : {}),
      ...(isGemini && showThinking !== base.showThinking ? { showThinking } : {}),
      ...(isGemini && thinkingLevel !== base.thinkingLevel
        ? { thinkingLevel: thinkingLevel === 'default' ? null : thinkingLevel }
        : {})
    }
  }

  const saveEdit = async (opened: HubCloudConnectorView, changes: ConnectorChanges, nextSecret?: ConnectorSecret) => {
    if (!profile || !session) return
    if (Object.keys(changes).length === 0 && !nextSecret) {
      setResultMsg('没有需要保存的更改')
      return
    }
    const auth = {
      endpointUrl: profile.endpointUrl,
      accessToken: session.accessToken,
      clockOffsetMs: profile.clockOffsetMs
    }
    const scopeKey = useHubConnectionStore.getState().getActiveScopeKey()
    const send = async (patch: HubCloudConnectorConfigPatchInput) => {
      const store = useHubConnectionStore.getState()
      if (store.getActiveScopeKey() !== scopeKey) throw new Error('服务器账号已切换，未保存。')
      const { displayName: nextDisplayName, alias: _alias, ...rest } = patch
      if (nextDisplayName === undefined || !profile.hubId || !opened.accountId || !opened.botId) {
        return updateHubCloudConnectorConfig(auth, opened.connectorId, patch)
      }
      const renamed = await store.renameHubBotConnector({
        connectorId: opened.connectorId,
        route: { hubId: profile.hubId, providerId: platformId, accountId: opened.accountId, botId: opened.botId },
        nextDisplayName,
        patch: rest
      })
      if (!renamed.ok) throw renamed.cause instanceof HubClientError ? renamed.cause : new Error(renamed.error)
      return renamed.connector
    }
    const result = await saveConnectorConfig({
      opened,
      changes,
      secret: nextSecret,
      models: fetchedModels?.length && providerModels.length ? fetchedModels : undefined,
      send,
      read: () => listHubCloudConnectors(auth, false)
    })
    if (useHubConnectionStore.getState().getActiveScopeKey() !== scopeKey) return
    if (result.status === 'conflict') {
      setConflict(result.conflict)
      return
    }
    if (result.status === 'missing') {
      setError(DELETED_CONNECTOR_MESSAGE)
      setDiagnosis(null)
      await Promise.all([syncActiveHub(), refreshConnectors()])
      return
    }
    const updated = result.connector
    startEditing(updated)
    setResultMsg(
      `已保存配置并加密落盘（${updated.alias || updated.connectorId} · 模型 ${updated.config?.model ?? '默认'} · 指纹 ${updated.keyFingerprint ?? '已保留'}）` +
        (result.merged ? '。另一台设备的其他修改已保留。' : '')
    )
    await Promise.all([syncActiveHub(), refreshConnectors()])
  }

  const runSave = async (save: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    setDiagnosis(null)
    setResultMsg(null)
    try {
      await save()
    } catch (err) {
      const msg =
        err instanceof HubClientError
          ? err.friendlyMessage
          : err instanceof Error
            ? err.message
            : String(err)
      const code = err instanceof HubClientError ? err.code : 'CONNECTOR_ENROLL_ERROR'
      setError(msg)
      setDiagnosis(diagnoseConnectorError(code, msg))
    } finally {
      setBusy(false)
    }
  }

  const resolveConflict = (keepMine: boolean) => {
    if (!conflict || !editBase || busy) return
    const { current } = conflict
    const mine = collectChanges(editBase.form)
    const rest = keepMine
      ? { changes: mine, secret: enteredSecret() }
      : withoutConflicts(conflict, mine, enteredSecret())
    // Continue from the Hub's copy, with what is still unsaved on top of it.
    const form = formOf(current)
    const { name, baseUrl, gatewayUrl, thinkingLevel: level, ...others } = rest.changes
    setEditBase({ connector: current, form })
    fillForm({
      ...form,
      ...(others as Partial<ConnectorForm>),
      ...(name !== undefined ? { name: String(name) } : {}),
      ...(baseUrl ?? gatewayUrl ? { endpointUrl: String(baseUrl ?? gatewayUrl) } : {}),
      ...(level !== undefined ? { thinkingLevel: (level ?? 'default') as ConnectorForm['thinkingLevel'] } : {})
    })
    if (!rest.secret) setSecret('')
    setConflict(null)
    if (Object.keys(rest.changes).length === 0 && !rest.secret) {
      startEditing(current)
      setResultMsg('已采用云端的配置')
      void refreshConnectors()
      return
    }
    void runSave(() => saveEdit(current, rest.changes, rest.secret))
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!profile || !session || busy || conflict) return
    await runSave(async () => {
      const auth = {
        endpointUrl: profile.endpointUrl,
        accessToken: session.accessToken,
        clockOffsetMs: profile.clockOffsetMs
      }

      if (editBase) {
        await saveEdit(editBase.connector, collectChanges(editBase.form), enteredSecret())
      } else {
        const res = await registerHubCloudConnector(auth, {
          providerId: platformId,
          displayName: displayName.trim() || platform.name,
          locality: isT3 ? 'hub_private_gateway' : 'hub_cloud_connector',
          binding: isT3 ? 'private_token' : 'server_key',
          idempotencyKey: submitIdempotencyKeyRef.current,
          secret: isT3
            ? { token: secret.trim() || undefined }
            : { apiKey: secret.trim() },
          config: isT3
            ? {
                gatewayUrl: endpointUrl.trim(),
                endpointUrl: endpointUrl.trim(),
                ...(platformId === 'ds-bot'
                  ? { transportMode: endpointUrl.includes('/mcp') ? 'mcp' : 'channel' }
                  : {})
              }
            : {
                ...(isGemini && endpointUrl.trim() ? { baseUrl: endpointUrl.trim() } : {}),
                ...(platformId === 'qwen' ? { region } : {}),
                ...(model.trim() ? { model: model.trim() } : {}),
                ...(systemInstruction.trim() ? { systemInstruction: systemInstruction.trim() } : {}),
                ...(providerModels.length > 0 ? { models: providerModels } : {}),
                ...(isGemini
                  ? {
                      enableSearchGrounding,
                      showThinking,
                      ...(thinkingLevel !== 'default' ? { thinkingLevel } : {})
                    }
                  : {})
              }
        })
        startEditing(res)
        if (res.conversationId) {
          setCreatedConversationId(res.conversationId)
        }
        setResultMsg(
          `已创建 Bot「${res.alias || displayName}」并加密落盘（模型 ${res.config?.model ?? model} · 指纹 ${res.keyFingerprint ?? '已加密'}）`
        )
        await Promise.all([syncActiveHub(), refreshConnectors()])
        if (res.conversationId) {
          await selectConversation(res.conversationId)
          setActiveSurface('hub-conversation')
        }
      }
    })
  }

  const handleTestConnector = async (connectorId: string) => {
    if (!profile || !session || connectorActionId) return
    setConnectorActionId(connectorId)
    setError(null)
    setDiagnosis(null)
    try {
      const res = await testHubCloudConnector(
        {
          endpointUrl: profile.endpointUrl,
          accessToken: session.accessToken,
          clockOffsetMs: profile.clockOffsetMs
        },
        connectorId
      )
      if (res.ok) {
        if (Array.isArray(res.models) && res.models.length > 0 && editingIdRef.current === connectorId) {
          setProviderModels([...res.models])
        }
        setResultMsg(
          `连通测试通过（${connectorId} · ${res.latencyMs}ms${res.modelCount !== undefined ? ` · ${res.modelCount} 个模型` : ''}）`
        )
      } else {
        const errCode = res.errorCode ?? 'UPSTREAM_ERROR'
        const diag = diagnoseConnectorError(errCode)
        setError(`连通测试失败（${errCode}）：${diag.summary}`)
        setDiagnosis(diag)
      }
      await refreshConnectors()
    } catch (err) {
      const msg =
        err instanceof HubClientError
          ? err.friendlyMessage
          : err instanceof Error
            ? err.message
            : String(err)
      const code = err instanceof HubClientError ? err.code : 'CONNECTOR_TEST_ERROR'
      setError(msg)
      setDiagnosis(diagnoseConnectorError(code, msg))
    } finally {
      setConnectorActionId(null)
    }
  }

  const handleDeleteConnector = async (connectorId: string) => {
    if (!profile || !session || connectorActionId) return
    setConnectorActionId(connectorId)
    setError(null)
    setDiagnosis(null)
    try {
      await deleteHubCloudConnector(
        {
          endpointUrl: profile.endpointUrl,
          accessToken: session.accessToken,
          clockOffsetMs: profile.clockOffsetMs
        },
        connectorId
      )
      if (editingConnectorId === connectorId) {
        resetToCreateMode()
      }
      setResultMsg(`已物理撤销并擦除连接器密钥（${connectorId}）`)
      await Promise.all([syncActiveHub(), refreshConnectors()])
    } catch (err) {
      const msg =
        err instanceof HubClientError
          ? err.friendlyMessage
          : err instanceof Error
            ? err.message
            : String(err)
      const code = err instanceof HubClientError ? err.code : 'CONNECTOR_REVOKE_ERROR'
      setError(msg)
      setDiagnosis(diagnoseConnectorError(code, msg))
    } finally {
      setConnectorActionId(null)
    }
  }

  const modelOptions = useMemo(() => {
    if (!isT1ApiKey) return []
    const map = new Map<string, { value: string; label: string; description: string }>()
    for (const m of providerModels) {
      map.set(m.id, {
        value: m.id,
        label: isGemini && m.thinking ? `${m.label} · Thinking` : m.label,
        description: m.id
      })
    }
    if (model && !map.has(model)) {
      map.set(model, { value: model, label: model, description: '当前已选模型' })
    }
    return [...map.values()]
  }, [isT1ApiKey, isGemini, providerModels, model])

  const consoleUrl = guide?.officialNativeUrl ?? cap.officialHttpsUrl

  return (
    <div className="space-y-3 py-1" data-testid={`web-cloud-connector-${platformId}`}>
      <div className="flex items-start gap-3 rounded-xl border border-line bg-surface p-3">
        <PlatformGlyph platform={platform} size="md" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13.5px] font-medium text-ink">{platform.name}</span>
              <span className="font-mono text-[11px] text-ink-muted">{cap.tierBadgeLabel}</span>
            </div>
            <BotAvailabilityBadge resolution={availability} variant="inline" />
          </div>
          <p className="mt-1 text-[11.5px] leading-relaxed text-ink-secondary">
            {guide?.authPathSummary ?? cap.webLimitationSummary}
          </p>
        </div>
      </div>

      {!connected ? (
        <div className="space-y-2.5 rounded-2xl border border-dashed border-line-strong bg-canvas/70 p-4 text-center">
          <p className="text-[12.5px] font-medium text-ink">请先连接并登录您的中央服务器</p>
          <p className="text-[11.5px] text-ink-muted">
            浏览器端不持久化明文 API Key；连接中央服务器后，授权凭据将直接写入服务端安全连接器。
          </p>
          <Button size="sm" variant="primary" onClick={() => openHubOpsDrawer('server')}>
            <Server className="size-3.5" aria-hidden />
            连接中央服务器
          </Button>
        </div>
      ) : (
        <>
        {conflict && editBase && (
          <ConnectorConflictNotice
            conflict={conflict}
            changes={collectChanges(editBase.form)}
            busy={busy}
            onKeepMine={() => resolveConflict(true)}
            onUseCloud={() => resolveConflict(false)}
          />
        )}
        {/* Nothing may change while a save is running or a conflict is open. */}
        <form inert={busy || conflict !== null} onSubmit={(e) => void handleSubmit(e)} className="space-y-3 text-[12.5px]">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-sunken/70 px-3 py-2 text-[11.5px] text-ink-secondary">
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="size-3.5 text-status-online-ink" aria-hidden />
              目标服务器：{profile?.displayName} ({profile?.hubId})
            </span>
            <div className="flex items-center gap-2">
              <span className="font-mono text-[10.5px] text-ink-muted">{session?.accountId}</span>
              {editingConnector && (
                <button
                  type="button"
                  onClick={resetToCreateMode}
                  className="text-[11px] font-medium text-accent-600 hover:underline"
                >
                  + 新建独立连接器
                </button>
              )}
            </div>
          </div>

          {editingConnector && (
            <div
              data-testid="editing-connector-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent-300/60 bg-accent-50/60 px-3 py-2 text-[11.5px] text-ink"
            >
              <span>
                正在编辑已保存连接器 <strong>{editingConnector.alias || editingConnector.connectorId}</strong>
                （密钥指纹 <code className="font-mono">{editingConnector.keyFingerprint ?? '已加密'}</code> · 留空 API Key 将保留已存密钥）
              </span>
            </div>
          )}

          <label className="block space-y-1">
            <span className="font-medium text-ink-secondary">Bot 显示名称 / 别名</span>
            <input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              data-testid={`connector-display-name-${platformId}`}
              className="h-9 w-full rounded-xl border border-line bg-surface px-3 text-[13px] text-ink outline-none focus:border-accent-500"
            />
          </label>

          {isT3 ? (
            <>
              <label className="block space-y-1">
                <span className="font-medium text-ink-secondary">私网网关地址（Endpoint URL · 需 HTTPS）</span>
                <input
                  type="url"
                  required
                  value={endpointUrl}
                  onChange={(e) => setEndpointUrl(e.target.value)}
                  placeholder={
                    platformId === 'hermes'
                      ? 'https://your-gateway.example.com'
                      : 'https://your-gateway.example.com/mcp'
                  }
                  className="h-9 w-full rounded-xl border border-line bg-surface px-3 font-mono text-[12.5px] text-ink outline-none focus:border-accent-500"
                />
              </label>
              <label className="block space-y-1">
                <span className="font-medium text-ink-secondary">访问令牌（Token）</span>
                <input
                  type="password"
                  required={!editingConnectorId}
                  autoComplete="off"
                  spellCheck={false}
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  placeholder={
                    editingConnectorId
                      ? '保留已保存网关令牌（留空则不修改）'
                      : '粘贴网关 Token（必填，仅提交至已授权 Hub）'
                  }
                  className="h-9 w-full rounded-xl border border-line bg-surface px-3 text-[13px] text-ink outline-none focus:border-accent-500"
                />
              </label>
            </>
          ) : (
            <>
              <label className="block space-y-1">
                <span className="font-medium text-ink-secondary">API Key</span>
                <input
                  type="password"
                  required={!editingConnectorId}
                  autoComplete="off"
                  spellCheck={false}
                  value={secret}
                  onChange={(e) => {
                    setSecret(e.target.value)
                    if (isGemini || platformId === 'qwen') setProviderModels([])
                  }}
                  data-testid={`connector-api-key-${platformId}`}
                  placeholder={
                    editingConnectorId
                      ? '保留已保存 API Key（留空则沿用服务端加密密钥）'
                      : `输入 ${platform.name} API Key`
                  }
                  className="h-9 w-full rounded-xl border border-line bg-surface px-3 text-[13px] text-ink outline-none focus:border-accent-500"
                />
              </label>

              {isGemini && (
                <label className="block space-y-1">
                  <span className="font-medium text-ink-secondary">Base URL</span>
                  <input
                    type="url"
                    value={endpointUrl}
                    onChange={(e) => {
                      setEndpointUrl(e.target.value)
                      setProviderModels([])
                    }}
                    data-testid="gemini-base-url-input"
                    placeholder={GEMINI_BASE_URL}
                    className="h-9 w-full rounded-xl border border-line bg-surface px-3 font-mono text-[12.5px] text-ink outline-none focus:border-accent-500"
                  />
                </label>
              )}

              {platformId === 'qwen' && (
                <label className="block space-y-1">
                  <span className="font-medium text-ink-secondary">DashScope 区域</span>
                  <select
                    value={region}
                    onChange={(e) => {
                      setRegion(e.target.value as 'cn' | 'intl')
                      setProviderModels([])
                    }}
                    data-testid="qwen-region-select"
                    className="h-9 w-full rounded-xl border border-line bg-surface px-3 text-[13px] text-ink outline-none focus:border-accent-500"
                  >
                    <option value="cn">中国大陆（dashscope.aliyuncs.com）</option>
                    <option value="intl">国际版（dashscope-intl.aliyuncs.com）</option>
                  </select>
                </label>
              )}

              {isT1ApiKey && (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-canvas/70 px-3 py-2">
                    <div className="min-w-0 flex-1 text-[11.5px] text-ink-secondary">
                      {providerModels.length > 0 && modelsFetchedAtMs ? (
                        <span>
                          已加载 <strong>{providerModels.length}</strong> 个模型
                          {modelListMode === 'dynamic' ? '（上游实时列表）' : '（已校验预设，支持手填）'}
                        </span>
                      ) : platformId === 'doubao' ? (
                        <span>点击验证火山方舟 API Key 连通性；不支持动态拉取列表，可从预设选择或手填模型 ID</span>
                      ) : (
                        <span>点击由 Hub 服务端校验 Key 并实时拉取当前账号可用模型列表</span>
                      )}
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={loadingModels || (!secret.trim() && !editingConnectorId)}
                      data-testid={isGemini ? 'gemini-load-models-btn' : `${platformId}-load-models-btn`}
                      onClick={() => void handleLoadProviderModels()}
                    >
                      <RefreshCw
                        className={`size-3.5 ${loadingModels ? 'animate-spin' : ''}`}
                        aria-hidden
                      />
                      {loadingModels
                        ? '正在验证拉取…'
                        : platformId === 'doubao'
                          ? '验证 Key 并核对模型'
                          : providerModels.length > 0 && modelsFetchedAtMs
                            ? '刷新模型列表'
                            : '测试并拉取模型列表'}
                    </Button>
                  </div>

                  {modelListNotice && (
                    <p className="text-[11px] leading-relaxed text-ink-muted">{modelListNotice}</p>
                  )}

                  <div className="space-y-1.5" data-testid={`${platformId}-model-picker-wrapper`}>
                    <span className="block font-medium text-ink-secondary">模型选择（Model）</span>
                    {modelOptions.length > 0 && (
                      <Select
                        aria-label={`${platform.name} 模型`}
                        value={model}
                        onValueChange={setModel}
                        options={modelOptions}
                      />
                    )}
                    {(platformId !== 'gemini' || modelOptions.length === 0) && (
                      <input
                        type="text"
                        value={model}
                        onChange={(e) => setModel(e.target.value)}
                        data-testid={`${platformId}-model-manual-input`}
                        placeholder={
                          platformId === 'doubao'
                            ? '或手动输入已在方舟开通的模型 / 推理接入点 ID（如 ep-...）'
                            : platformId === 'qwen'
                              ? '或手动输入其他 DashScope 模型 ID（如 qwen-plus）'
                              : GEMINI_MODEL
                        }
                        className="h-9 w-full rounded-xl border border-line bg-surface px-3 font-mono text-[12.5px] text-ink outline-none focus:border-accent-500"
                      />
                    )}
                  </div>

                  {isGemini && (
                    <div className="space-y-2 rounded-xl border border-line bg-canvas/60 px-3 py-2.5 text-[12px]">
                      <label className="flex items-center gap-2 text-ink">
                        <input
                          type="checkbox"
                          checked={enableSearchGrounding}
                          onChange={(e) => setEnableSearchGrounding(e.target.checked)}
                          data-testid="gemini-search-grounding-checkbox"
                        />
                        <span>使用 Google Search 联网检索（Search Grounding）</span>
                      </label>
                      <label className="flex items-center gap-2 text-ink">
                        <input
                          type="checkbox"
                          checked={showThinking}
                          onChange={(e) => setShowThinking(e.target.checked)}
                          data-testid="gemini-show-thinking-checkbox"
                        />
                        <span>显示思考摘要（Thought Summaries）</span>
                      </label>
                      <label className="flex items-center justify-between gap-2 text-ink">
                        <span>思考强度（Thinking Level）</span>
                        <select
                          value={thinkingLevel}
                          onChange={(e) =>
                            setThinkingLevel(e.target.value as 'default' | 'low' | 'medium' | 'high')
                          }
                          data-testid="gemini-thinking-level-select"
                          className="h-7 rounded-lg border border-line bg-surface px-2 text-[11.5px] text-ink outline-none focus:border-accent-500"
                        >
                          <option value="default">模型默认</option>
                          <option value="low">Low（推荐 · 低开销）</option>
                          <option value="medium">Medium（均衡）</option>
                          <option value="high">High（深度推理）</option>
                        </select>
                      </label>
                    </div>
                  )}

                  <label className="block space-y-1">
                    <span className="font-medium text-ink-secondary">每 Bot 系统提示词（System Instruction）</span>
                    <textarea
                      rows={3}
                      value={systemInstruction}
                      onChange={(e) => setSystemInstruction(e.target.value)}
                      data-testid={
                        isGemini
                          ? 'gemini-system-instruction-input'
                          : `${platformId}-system-instruction-input`
                      }
                      placeholder={`为该 ${platform.name} Bot 设定专属角色、输出格式或约束规则（每次真实请求将注入 systemInstruction）…`}
                      className="w-full rounded-xl border border-line bg-surface px-3 py-2 text-[12.5px] leading-relaxed text-ink outline-none focus:border-accent-500"
                    />
                  </label>
                </>
              )}
            </>
          )}

          {error && (
            <div
              role="alert"
              data-testid={`connector-error-diagnosis-${platformId}`}
              className="space-y-1.5 rounded-xl border border-status-error/30 bg-status-error/8 px-3 py-2 text-[12px] text-status-error-ink"
            >
              <p className="font-medium">{error}</p>
              {diagnosis && (
                <ul className="list-disc space-y-0.5 pl-4 text-[11.5px] text-ink-secondary">
                  {diagnosis.recoverySteps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {resultMsg && (
            <p
              role="status"
              data-testid={`connector-status-msg-${platformId}`}
              className="rounded-xl border border-line bg-canvas px-3 py-2 text-[12px] text-ink-secondary"
            >
              {resultMsg}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            {consoleUrl ? (
              <a
                href={consoleUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid={`connector-console-link-${platformId}`}
                className="inline-flex items-center gap-1 text-[12px] text-accent-600 hover:underline"
              >
                <ExternalLink className="size-3.5" aria-hidden />
                {isGemini ? '前往 Google AI Studio 获取 API Key' : '前往官方控制台获取凭据'}
              </a>
            ) : (
              <span />
            )}
            <div className="flex flex-wrap items-center gap-2">
              {enrolled.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  data-testid={`finish-cloud-connector-${platformId}`}
                  onClick={async () => {
                    if (createdConversationId) {
                      await selectConversation(createdConversationId)
                      setActiveSurface('hub-conversation')
                    }
                    onSuccess()
                  }}
                >
                  {createdConversationId ? '进入对话（完成）' : '完成'}
                </Button>
              )}
              <Button
                type="submit"
                variant="primary"
                disabled={
                  busy ||
                  (!editingConnectorId && !secret.trim()) ||
                  (isT3 && !endpointUrl.trim())
                }
                data-testid={`submit-cloud-connector-${platformId}`}
              >
                {busy
                  ? '保存并绑定中…'
                  : editingConnectorId
                    ? '保存配置更改'
                    : '保存并创建 Bot'}
              </Button>
            </div>
          </div>

          {(enrolled.length > 0 || revokedList.length > 0) && (
            <div
              className="space-y-2 rounded-2xl border border-line bg-canvas/70 p-3"
              data-testid={`enrolled-connectors-list-${platformId}`}
            >
              <p className="text-[11.5px] font-semibold text-ink">
                当前服务器已托管的 {platform.name} 连接器（生效 {enrolled.length}
                {revokedList.length > 0 ? ` · 已撤销 ${revokedList.length}` : ''}）
              </p>
              <ul className="space-y-1.5">
                {enrolled.map((conn) => {
                  const hasError = conn.lastTestStatus === 'failed' || conn.state === 'error'
                  return (
                    <li
                      key={conn.connectorId}
                      data-testid={`enrolled-connector-${conn.connectorId}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-main px-2.5 py-2 text-[11.5px]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <UserCheck className="size-3.5 text-status-online-ink" aria-hidden />
                          <p className="truncate font-semibold text-ink">
                            {conn.alias || conn.connectorId}
                          </p>
                          <span className="rounded bg-sunken px-1.5 py-0.2 font-mono text-[10px] text-ink-secondary">
                            {conn.accountId ?? session?.accountId}
                          </span>
                          {hasError && (
                            <span className="rounded bg-status-error/12 px-1.5 py-0.2 text-[10px] font-medium text-status-error-ink">
                              异常 · {conn.lastTestErrorCode || '需重新授权'}
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 truncate font-mono text-[10.5px] text-ink-muted">
                          模型 {conn.config?.model ?? '-'}
                          {conn.config?.systemInstruction ? ' · 已设系统提示词' : ''}
                          {conn.config?.enableSearchGrounding ? ' · Search' : ''}
                          {conn.config?.showThinking ? ' · Thinking' : ''}
                          {conn.keyFingerprint ? ` · 指纹 ${conn.keyFingerprint}` : ''}
                        </p>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          data-testid={`edit-connector-btn-${conn.connectorId}`}
                          onClick={() => loadConnectorIntoForm(conn)}
                        >
                          <Pencil className="size-3" aria-hidden />
                          配置
                        </Button>
                        {isT1ApiKey && (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={loadingModels}
                            data-testid={`refresh-models-btn-${conn.connectorId}`}
                            onClick={() => {
                              loadConnectorIntoForm(conn)
                              void handleLoadProviderModels(conn)
                            }}
                          >
                            <Sparkles className="size-3" aria-hidden />
                            {platformId === 'doubao' ? '核对模型' : '拉取模型'}
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={connectorActionId === conn.connectorId}
                          data-testid={`test-connector-btn-${conn.connectorId}`}
                          onClick={() => void handleTestConnector(conn.connectorId)}
                        >
                          <RefreshCw className="size-3" aria-hidden />
                          测试连通
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={connectorActionId === conn.connectorId}
                          data-testid={`revoke-connector-btn-${conn.connectorId}`}
                          onClick={() => void handleDeleteConnector(conn.connectorId)}
                        >
                          <Trash2 className="size-3" aria-hidden />
                          撤销删除
                        </Button>
                      </div>
                    </li>
                  )
                })}
                {revokedList.map((conn) => (
                  <li
                    key={conn.connectorId}
                    data-testid={`revoked-connector-${conn.connectorId}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-error/25 bg-status-error/5 px-2.5 py-2 text-[11.5px]"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium text-ink">
                        {conn.alias || conn.connectorId}{' '}
                        <span className="rounded bg-status-error/12 px-1.5 py-0.2 text-[10px] text-status-error-ink">
                          已撤销（revoked）
                        </span>
                      </p>
                      <p className="truncate font-mono text-[10.5px] text-ink-muted">
                        账号 {conn.accountId ?? session?.accountId} · 密钥已物理擦除
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      data-testid={`reauthorize-connector-btn-${conn.connectorId}`}
                      onClick={() => {
                        setEditingConnectorId(null)
                        setDisplayName(conn.alias || platform.name)
                        setEndpointUrl(conn.config?.baseUrl || GEMINI_BASE_URL)
                        setModel(conn.config?.model || GEMINI_MODEL)
                        setSystemInstruction(conn.config?.systemInstruction ?? '')
                        setEnableSearchGrounding(conn.config?.enableSearchGrounding === true)
                        setShowThinking(conn.config?.showThinking === true)
                        setSecret('')
                        setResultMsg('已载入历史非密钥配置，请重新输入新 API Key 并点击「测试并拉取模型列表」完成重新授权。')
                      }}
                    >
                      <RotateCcw className="size-3" aria-hidden />
                      重新授权
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </form>
        </>
      )}
    </div>
  )
}

/**
 * Honest capability, verified identity, re-authorization, and Mac mini resident
 * desktop execution node panel for T2 / T4 local connectors.
 *
 * Explicitly covers:
 * - Unauthenticated: real native desktop login flow + return/refresh loop + Mac mini node binding
 * - Authenticated: real verified identity (accountAlias / accountId / platform / host node / botId)
 * - Expired / Revoked / Error: explicit reason + one-click Re-authorize + status refresh callback
 * - Resident Mac mini desktop execution nodes: live node status, heartbeat age, hosted connectors
 */
export function resolveLocalConnectorAuthState(
  matchedBot?: {
    readonly enabled?: boolean
    readonly onlineStatus?: string
    readonly displayName?: string
  },
  matchedNode?: {
    readonly offlineReason?: string
  }
): ProviderAuthState {
  if (!matchedBot) return 'unauthenticated'
  if (matchedBot.enabled === false) return 'revoked'
  const reason = `${matchedNode?.offlineReason ?? ''} ${matchedBot.displayName ?? ''}`.toLowerCase()
  if (reason.includes('expired') || reason.includes('过期')) return 'expired'
  if (matchedBot.onlineStatus === 'error') return 'error'
  if (reason.includes('pending auth') || reason.includes('未登录')) return 'unauthenticated'
  return 'authenticated'
}

export function WebDesktopNodeRequirementStep({
  platformId
}: {
  platformId: PlatformId
}) {
  const platform = getPlatform(platformId)
  const cap = getPlatformCapability(platformId)
  const inspector = getPlatformInspector(platformId)
  const guide = getPriorityConnectorGuide(platformId)
  const openHubOpsDrawer = useUnifiedSurfaceStore((s) => s.openHubOpsDrawer)
  const session = useHubConnectionStore((s) => s.getActiveSession())
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const syncActiveHub = useHubConnectionStore((s) => s.syncActiveHub)
  const syncing = useHubConnectionStore((s) => s.syncing)
  const [refreshMsg, setRefreshMsg] = useState<string | null>(null)

  const nodes = hubScope?.nodes ?? []
  const platformBots = useMemo(() => {
    const all = (hubScope?.bots ?? []).filter((b) => b.providerId === platformId)
    return [...all].sort((a, b) => {
      const aOwn = a.route.accountId === session?.accountId ? 1 : 0
      const bOwn = b.route.accountId === session?.accountId ? 1 : 0
      if (aOwn !== bOwn) return bOwn - aOwn
      const aOnline = a.onlineStatus === 'online' ? 1 : 0
      const bOnline = b.onlineStatus === 'online' ? 1 : 0
      return bOnline - aOnline
    })
  }, [hubScope?.bots, platformId, session?.accountId])
  const matchedBot = platformBots[0]
  const matchedNode =
    (matchedBot?.executionNodeId
      ? nodes.find((n) => n.nodeId === matchedBot.executionNodeId)
      : undefined) ??
    nodes.find((n) => n.status === 'online') ??
    nodes[0]

  const providerAuthState: ProviderAuthState = resolveLocalConnectorAuthState(
    matchedBot,
    matchedNode
  )

  const availability = resolveBotAvailability({
    providerId: platformId,
    tier: cap.tier,
    locality: 'desktop_local_node',
    providerAuthState,
    nodeHealth: matchedNode?.status ?? 'offline',
    nodeId: matchedNode?.nodeId,
    nodeDisplayName: matchedNode?.displayName,
    nodeOfflineReason: matchedNode?.offlineReason,
    lastHeartbeatAtMs: matchedNode?.lastHeartbeatAtMs ?? null
  })

  const officialFallbackUrl = guide?.officialNativeUrl ?? cap.officialHttpsUrl
  const isNeedsReauth =
    providerAuthState === 'expired' ||
    providerAuthState === 'revoked' ||
    providerAuthState === 'error'

  const handleRefreshAuthStatus = async () => {
    setRefreshMsg(null)
    await syncActiveHub()
    setRefreshMsg('已从中央服务器刷新执行节点心跳与连接器授权身份状态。')
  }

  const handleTriggerReauthorize = () => {
    if (isElectron) {
      useBotStore.getState().setAddBotOpen(true, platformId)
      return
    }
    setRefreshMsg(
      `请在桌面端 BotArk（推荐常驻 Mac mini 节点）重新登录 ${platform.name}，完成后点击「刷新授权状态」回刷已验证身份。`
    )
    openHubOpsDrawer('server')
  }

  return (
    <div className="space-y-3 py-1" data-testid={`web-desktop-node-step-${platformId}`}>
      <div className="flex items-start gap-3 rounded-xl border border-line bg-surface p-3">
        <PlatformGlyph platform={platform} size="md" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[14px] font-medium text-ink">{platform.name}</span>
              <span className="font-mono text-[11px] text-ink-muted">
                {cap.tier} · {cap.tierBadgeLabel}
              </span>
            </div>
            <BotAvailabilityBadge resolution={availability} variant="inline" />
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">
            {guide?.authPathSummary ?? platform.description}
          </p>
        </div>
      </div>

      {/* Single unified Auth/Identity/Re-auth Card (no duplicate status banners) */}
      {providerAuthState === 'authenticated' && matchedBot ? (
        <div
          data-testid={`connector-verified-identity-${platformId}`}
          className="space-y-2 rounded-xl border border-status-online/30 bg-status-online/5 p-3 text-[12px]"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
              <CheckCircle2 className="size-4 text-status-online-ink" aria-hidden />
              已验证账号身份（非泛化“已连接”）
            </span>
            <span className="font-mono text-[11px] text-ink-muted">{matchedBot.route.botId}</span>
          </div>
          <dl className="grid grid-cols-1 gap-1 text-[11.5px] sm:grid-cols-2">
            <div>
              <dt className="inline text-ink-muted">账号别名 / 身份：</dt>
              <dd className="inline font-medium text-ink">
                {matchedBot.accountAlias || matchedBot.route.accountId}
              </dd>
            </div>
            <div>
              <dt className="inline text-ink-muted">所属账号 ID：</dt>
              <dd className="inline font-mono text-ink">{matchedBot.route.accountId}</dd>
            </div>
            <div>
              <dt className="inline text-ink-muted">所属平台：</dt>
              <dd className="inline font-medium text-ink">{platform.name} ({platformId})</dd>
            </div>
            <div>
              <dt className="inline text-ink-muted">宿主机执行节点：</dt>
              <dd className="inline font-medium text-ink">
                {matchedNode
                  ? `${matchedNode.displayName} · ${formatNodePlatformLabel(matchedNode.platform, matchedNode.displayName)}`
                  : matchedBot.executionNodeId || '待绑定桌面节点'}
              </dd>
            </div>
          </dl>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/60 pt-2">
            <span className="text-[11px] text-ink-muted">
              心跳状态：{matchedNode?.status === 'online' ? '在线' : '离线'} ·{' '}
              {formatHeartbeatAge(matchedNode?.lastHeartbeatAtMs)}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={syncing}
                data-testid={`connector-refresh-auth-btn-${platformId}`}
                onClick={() => void handleRefreshAuthStatus()}
              >
                <RefreshCw className={`size-3 ${syncing ? 'animate-spin' : ''}`} aria-hidden />
                刷新授权状态
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                data-testid={`connector-reauthorize-btn-${platformId}`}
                onClick={handleTriggerReauthorize}
              >
                <RotateCcw className="size-3" aria-hidden />
                切换 / 重新授权
              </Button>
            </div>
          </div>
        </div>
      ) : isNeedsReauth ? (
        <div
          data-testid={`connector-reauth-required-${platformId}`}
          className="space-y-2 rounded-xl border border-status-error/30 bg-status-error/8 p-3 text-[12px]"
        >
          <div className="flex items-center gap-1.5 font-semibold text-status-error-ink">
            <ShieldAlert className="size-4 shrink-0" aria-hidden />
            授权状态异常：{providerAuthState === 'revoked' ? '已撤销 (revoked)' : providerAuthState === 'expired' ? '已过期 (expired)' : '授权异常 (error)'}
          </div>
          <p className="text-[11.5px] leading-relaxed text-ink-secondary">
            {matchedBot
              ? `账号「${matchedBot.accountAlias || matchedBot.route.accountId}」在节点「${matchedNode?.displayName ?? '桌面执行节点'}」上的授权已不可用，请重新完成原生登录授权后回刷状态。`
              : '请重新在已授权桌面执行节点完成原生登录，并点击下方按钮回刷连接器身份。'}
          </p>
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Button
              type="button"
              size="sm"
              variant="primary"
              data-testid={`connector-reauthorize-btn-${platformId}`}
              onClick={handleTriggerReauthorize}
            >
              <RotateCcw className="size-3.5" aria-hidden />
              重新授权（Re-authorize）
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={syncing}
              data-testid={`connector-refresh-auth-btn-${platformId}`}
              onClick={() => void handleRefreshAuthStatus()}
            >
              <RefreshCw className={`size-3.5 ${syncing ? 'animate-spin' : ''}`} aria-hidden />
              刷新授权状态
            </Button>
          </div>
        </div>
      ) : (
        <div
          data-testid={`connector-unauthenticated-flow-${platformId}`}
          className="space-y-2 rounded-xl border border-line bg-canvas/70 p-3 text-[12px]"
        >
          <p className="font-semibold text-ink">
            需通过已授权桌面执行节点操作 · 未登录授权流程与回刷路径（不强行云化本地平台）
          </p>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="rounded-lg border border-line bg-main p-2.5 text-[11.5px]">
              <p className="font-medium text-ink">路径 A：桌面端原生登录授权</p>
              <p className="mt-1 leading-relaxed text-ink-secondary">
                在桌面端 BotArk 内打开 {platform.name} 隔离登录窗口完成授权，节点将自动回调上报真实账号身份与状态。
              </p>
            </div>
            <div className="rounded-lg border border-line bg-main p-2.5 text-[11.5px]">
              <p className="font-medium text-ink">路径 B：Mac mini 常驻桌面执行节点</p>
              <p className="mt-1 leading-relaxed text-ink-secondary">
                在 Mac mini 常驻运行 BotArk Desktop 并登录同一 Hub，本机隔离会话 24h 在线，手机与 Web 安全复用。
              </p>
            </div>
          </div>
          {guide && (
            <ol className="list-decimal space-y-1 pl-4 text-[11.5px] leading-relaxed text-ink-secondary">
              {guide.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-[11px] text-ink-muted">
              {guide?.returnCallbackSummary ?? '在桌面节点完成登录后点击右侧按钮回刷身份。'}
            </span>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={syncing}
              data-testid={`connector-refresh-auth-btn-${platformId}`}
              onClick={() => void handleRefreshAuthStatus()}
            >
              <RefreshCw className={`size-3 ${syncing ? 'animate-spin' : ''}`} aria-hidden />
              刷新授权状态
            </Button>
          </div>
        </div>
      )}

      {/* Mac mini / Resident Desktop Execution Nodes Visibility */}
      <div
        data-testid="resident-desktop-nodes-panel"
        className="space-y-2 rounded-xl border border-line bg-canvas/70 p-3 text-[12px]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-medium text-ink">
            <Cpu className="size-3.5 text-ink-secondary" aria-hidden />
            常驻桌面执行节点（支持 Mac mini 常驻 · {nodes.length}）
          </span>
          <span className="text-[11px] text-ink-muted">本地凭据不上传云端</span>
        </div>
        {nodes.length === 0 ? (
          <p className="text-[11.5px] leading-relaxed text-ink-muted">
            当前 Hub 尚未绑定常驻桌面执行节点。可在 Mac mini（或本机桌面端）登录同一 Hub 账号并开启常驻执行节点，托管全部本地连接器。
          </p>
        ) : (
          <ul className="space-y-1.5">
            {nodes.map((node) => {
              const hostedBots = (hubScope?.bots ?? []).filter(
                (b) =>
                  b.executionNodeId === node.nodeId ||
                  node.exposedBotKeys.includes(b.routeKey)
              )
              return (
                <li
                  key={node.nodeId}
                  data-testid={`resident-node-${node.nodeId}`}
                  className="rounded-lg border border-line bg-main px-2.5 py-2 text-[11.5px]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="font-semibold text-ink">
                      {node.displayName}{' '}
                      <span className="font-normal text-ink-muted">
                        · {formatNodePlatformLabel(node.platform, node.displayName)}
                      </span>
                    </span>
                    <span
                      className={
                        node.status === 'online'
                          ? 'rounded-full bg-status-online/12 px-2 py-0.5 text-[10.5px] font-medium text-status-online-ink'
                          : 'rounded-full bg-status-error/12 px-2 py-0.5 text-[10.5px] font-medium text-status-error-ink'
                      }
                    >
                      {node.status === 'online' ? '在线' : '离线'} · 心跳 {formatHeartbeatAge(node.lastHeartbeatAtMs)}
                    </span>
                  </div>
                  {hostedBots.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {hostedBots.map((hb) => (
                        <span
                          key={hb.routeKey}
                          className="rounded-md border border-line bg-canvas px-1.5 py-0.5 text-[10.5px] text-ink-secondary"
                        >
                          {hb.providerId} · {hb.accountAlias || hb.route.accountId} ({hb.displayName})
                        </span>
                      ))}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {/* Platform-specific authentic panels & security boundary */}
      <div className="rounded-xl border border-line bg-canvas/70 p-3 text-[12px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-medium text-ink">该平台专属能力与面板（桌面执行节点提供）</p>
          <span className="font-mono text-[11px] text-ink-muted">{inspector.protocolLabel}</span>
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {inspector.tabs.map((tab) => (
            <span
              key={tab.id}
              className="rounded-md border border-line bg-main px-2 py-0.5 text-[11px] text-ink-secondary"
            >
              {tab.label}
            </span>
          ))}
        </div>
        <p className="mt-2 inline-flex items-center gap-1.5 text-[11px] text-ink-muted">
          <Lock className="size-3.5 shrink-0" aria-hidden />
          {guide?.securityBoundaryNote ??
            'Cookie 与本地会话凭证仅留存桌面加密分区，绝不自动上传或伪造模拟登录。'}
        </p>
      </div>

      {refreshMsg && (
        <p role="status" className="rounded-xl border border-line bg-canvas px-3 py-2 text-[11.5px] text-ink-secondary">
          {refreshMsg}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {officialFallbackUrl && (
          <Button
            size="sm"
            variant="secondary"
            data-testid={`open-official-native-${platformId}`}
            title="仅在浏览器新标签页临时打开官方网页，不会自动同步 BotArk 登录态"
            onClick={() => window.open(officialFallbackUrl, '_blank', 'noopener,noreferrer')}
          >
            <ExternalLink className="size-3.5" aria-hidden />
            打开官方网页（仅临时访问）
          </Button>
        )}
        <Button size="sm" variant="primary" onClick={() => openHubOpsDrawer('server')}>
          <Server className="size-3.5" aria-hidden />
          管理常驻执行节点与安全
        </Button>
      </div>
    </div>
  )
}
