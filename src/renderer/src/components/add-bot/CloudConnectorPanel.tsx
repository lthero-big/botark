import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { ExternalLink, Lock, RefreshCw, Server, ShieldCheck, Trash2 } from 'lucide-react'
import { getPlatform } from '@adapters/platforms'
import type { PlatformId } from '@adapters/types'
import { GEMINI_BASE_URL, GEMINI_MODEL } from '@shared/gemini'
import { QWEN_MODEL } from '@shared/qwen'
import { DOUBAO_MODEL, DOUBAO_MODELS } from '@shared/doubao'
import { resolveBotAvailability, type ProviderAuthState } from '@shared/hub/botAvailability'
import { BotAvailabilityBadge } from '@/components/hub-client/BotAvailabilityBadge'
import { getPlatformInspector } from '@/components/info/platformInspector'
import { Button } from '@/components/ui/Button'
import { PlatformGlyph } from '@/components/ui/PlatformGlyph'
import { getPlatformCapability } from '@/lib/platformCapabilities'
import {
  deleteHubCloudConnector,
  diagnoseConnectorError,
  HubClientError,
  listHubCloudConnectors,
  registerHubCloudConnector,
  testHubCloudConnector,
  type ConnectorErrorDiagnosis,
  type HubCloudConnectorView
} from '@/services/hubClient'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'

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
}

/**
 * Authoritative connector & fallback guide aligned for Grok and priority common platforms
 * (Grok / Muse / Codex-Dot / Gemini / Gemini Web / Antigravity) plus T1/T3 cloud connectors.
 */
export const PRIORITY_BOT_CONNECTOR_GUIDES: Readonly<Partial<Record<PlatformId, PriorityBotConnectorGuide>>> = {
  grok: {
    platformId: 'grok',
    displayLabel: 'Grok Bot',
    tier: 'T2',
    executionMode: 'desktop_local_node',
    authPathSummary: 'Grok 尚未开放官方 OAuth 云连接器，需通过已授权桌面执行节点完成原生登录，绝不伪造云端在线。',
    steps: [
      '在桌面端 BotArk 打开 Grok 隔离登录窗口并完成真实账号授权',
      '保持桌面执行节点在线并上报正常心跳，Web/移动端即可通过 Hub 安全转发',
      '若桌面节点离线或登录态失效，可直接回退至官方原生网页继续对话'
    ],
    fallbackLabel: '打开 Grok 官方原生会话',
    officialNativeUrl: 'https://x.ai/bot',
    securityBoundaryNote: 'Grok 浏览器会话与 Cookie 仅存桌面加密分区，绝不上传至中央服务器或云端。'
  },
  'meta-muse': {
    platformId: 'meta-muse',
    displayLabel: 'Meta Muse',
    tier: 'T4',
    executionMode: 'desktop_local_node',
    authPathSummary: 'Meta Muse 依赖桌面端隔离会话与 Library/Computer/Sharing 专属能力，由已授权桌面执行节点承载。',
    steps: [
      '在桌面端 BotArk 完成 Meta Muse 真实账号登录',
      '保持桌面执行节点在线以响应跨端私聊与好友委派请求',
      '节点离线时按明确错误提示启动桌面端，或一键打开官方原生网页'
    ],
    fallbackLabel: '打开 Meta Muse 官方原生会话',
    officialNativeUrl: 'https://muse.ai/',
    securityBoundaryNote: '本地登录态与工作区文件仅在受权桌面节点处理，绝不绕过平台限制或上传私密凭据。'
  },
  dot: {
    platformId: 'dot',
    displayLabel: 'Codex / Dot',
    tier: 'T2',
    executionMode: 'desktop_local_node',
    authPathSummary: 'Codex / Dot 依赖桌面端真实会话凭据与原生 App-Server 通道，需通过已授权桌面执行节点接入。',
    steps: [
      '在桌面端 BotArk 导入 Codex/Dot 凭据或完成 ChatGPT Dots 真实登录',
      '确认桌面执行节点在线且心跳正常后即可发起私聊与受权好友协作',
      '授权过期或节点离线时在桌面端重新登录，或直接跳转官方网页'
    ],
    fallbackLabel: '打开 ChatGPT Dots / Codex 官方会话',
    officialNativeUrl: 'https://chatgpt.com/dots',
    securityBoundaryNote: 'Codex/Dot 会话凭据仅保留在桌面本地加密存储，不向 Hub 上传本地 Cookie 或私钥。'
  },
  gemini: {
    platformId: 'gemini',
    displayLabel: 'Google Gemini (API)',
    tier: 'T1',
    executionMode: 'cloud_direct',
    authPathSummary: '支持通过中央服务器云端连接器直接录入 API Key、连通测试、诊断与物理擦除撤销，桌面离线时仍可用。',
    steps: [
      '从 Google AI Studio 获取受限 API Key 并提交至当前中央服务器加密凭据库',
      '点击「测试连通」验证上游模型可用性与延迟',
      '不再使用时可一键物理撤销并擦除服务端密钥'
    ],
    fallbackLabel: '前往 Google AI Studio',
    officialNativeUrl: 'https://aistudio.google.com/apikey',
    securityBoundaryNote: 'API Key 仅加密落盘于 Hub Trust Zone 2B 凭据库，绝不写入浏览器 localStorage。'
  },
  'gemini-web': {
    platformId: 'gemini-web',
    displayLabel: 'Gemini Web (网页版)',
    tier: 'T4',
    executionMode: 'desktop_local_node',
    authPathSummary: 'Gemini Web 依赖桌面端 Google 隔离浏览器分区（支持 Gems 与网页会话），纯浏览器模式需在线桌面节点。',
    steps: [
      '在桌面端 BotArk 使用 Google 账号登录 Gemini Web 隔离分区',
      '确认桌面执行节点在线后，可从 Web/移动端安全路由会话',
      '节点离线时可使用官方网页回退，或改用 Gemini API（T1）云端直连'
    ],
    fallbackLabel: '打开 Gemini Web 官方原生会话',
    officialNativeUrl: 'https://gemini.google.com/app',
    securityBoundaryNote: 'Google 网页 Cookie 严禁上传中央服务器；纯云端场景请配置 Gemini (API Key)。'
  },
  antigravity: {
    platformId: 'antigravity',
    displayLabel: 'Antigravity',
    tier: 'T4',
    executionMode: 'desktop_local_node',
    authPathSummary: 'Antigravity 依赖桌面端真实账号登录与云端沙盒控制链路，纯 Web 下通过已授权桌面执行节点协同。',
    steps: [
      '在桌面端 BotArk 登录 Antigravity 并确认账号健康',
      '保持桌面执行节点在线以同步对话状态与模型切换能力',
      '若节点离线或会话失效，请唤醒桌面端或直接打开 Antigravity 官方网页'
    ],
    fallbackLabel: '打开 Antigravity 官方原生会话',
    officialNativeUrl: 'https://antigravity.google.com/',
    securityBoundaryNote: '本地授权会话与沙盒令牌留在桌面隔离分区，不向 Hub 自动上传。'
  }
}

export function getPriorityConnectorGuide(platformId: PlatformId): PriorityBotConnectorGuide | null {
  return PRIORITY_BOT_CONNECTOR_GUIDES[platformId] ?? null
}

export function isCloudDirectPlatform(id: PlatformId): id is CloudDirectPlatformId {
  return id === 'gemini' || id === 'qwen' || id === 'doubao' || id === 'hermes' || id === 'ds-bot'
}

/**
 * Pure Web browser form for T1 (gemini / qwen / doubao) and T3 (hermes / ds-bot)
 * platforms. Submits credentials directly to the authenticated BotArk Hub Cloud
 * Connector API (Stage 6B contract) without transporting desktop local secrets
 * or writing API keys into browser localStorage.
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
  const openHubOpsDrawer = useUnifiedSurfaceStore((s) => s.openHubOpsDrawer)
  const profile = useHubConnectionStore((s) => s.getActiveProfile())
  const session = useHubConnectionStore((s) => s.getActiveSession())
  const syncActiveHub = useHubConnectionStore((s) => s.syncActiveHub)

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
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [diagnosis, setDiagnosis] = useState<ConnectorErrorDiagnosis | null>(null)
  const [resultMsg, setResultMsg] = useState<string | null>(null)
  const [enrolled, setEnrolled] = useState<HubCloudConnectorView[]>([])
  const [connectorActionId, setConnectorActionId] = useState<string | null>(null)

  const isT3 = cap.tier === 'T3'
  const connected = Boolean(profile?.hubId && session)
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const primaryConnector = enrolled[0] ?? null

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

  const refreshConnectors = useCallback(async () => {
    if (!profile?.hubId || !session) return
    try {
      const list = await listHubCloudConnectors({
        endpointUrl: profile.endpointUrl,
        accessToken: session.accessToken,
        clockOffsetMs: profile.clockOffsetMs
      })
      setEnrolled(list.filter((c) => c.providerId === platformId && !c.revoked))
    } catch {
      /* optional refresh if server does not expose connectors yet */
    }
  }, [profile?.hubId, profile?.endpointUrl, profile?.clockOffsetMs, session?.accessToken, platformId])

  useEffect(() => {
    void refreshConnectors()
  }, [refreshConnectors])

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!profile || !session || busy) return
    setBusy(true)
    setError(null)
    setDiagnosis(null)
    setResultMsg(null)
    try {
      const res = await registerHubCloudConnector(
        {
          endpointUrl: profile.endpointUrl,
          accessToken: session.accessToken,
          clockOffsetMs: profile.clockOffsetMs
        },
        {
          providerId: platformId,
          displayName: displayName.trim() || platform.name,
          locality: isT3 ? 'hub_private_gateway' : 'hub_cloud_connector',
          binding: isT3 ? 'private_token' : 'server_key',
          secret: isT3
            ? { token: secret.trim() || undefined }
            : { apiKey: secret.trim() },
          config: isT3
            ? {
                gatewayUrl: endpointUrl.trim(),
                endpointUrl: endpointUrl.trim(),
                ...(platformId === 'ds-bot' ? { transportMode: endpointUrl.includes('/mcp') ? 'mcp' : 'channel' } : {})
              }
            : {
                ...(platformId === 'gemini' && endpointUrl.trim() ? { baseUrl: endpointUrl.trim() } : {}),
                ...(platformId === 'qwen' ? { region } : {}),
                ...(model.trim() ? { model: model.trim() } : {})
              }
        }
      )
      setSecret('')
      setResultMsg(`已提交至中央服务器（${res.connectorId} · 状态 ${res.state} · 指纹 ${res.keyFingerprint ?? '已加密'}）`)
      await Promise.all([syncActiveHub(), refreshConnectors()])
    } catch (err) {
      const msg = err instanceof HubClientError ? err.friendlyMessage : err instanceof Error ? err.message : String(err)
      const code = err instanceof HubClientError ? err.code : 'CONNECTOR_ENROLL_ERROR'
      setError(msg)
      setDiagnosis(diagnoseConnectorError(code, msg))
    } finally {
      setBusy(false)
    }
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
      const msg = err instanceof HubClientError ? err.friendlyMessage : err instanceof Error ? err.message : String(err)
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
      setResultMsg(`已物理撤销并擦除连接器密钥（${connectorId}）`)
      await Promise.all([syncActiveHub(), refreshConnectors()])
    } catch (err) {
      const msg = err instanceof HubClientError ? err.friendlyMessage : err instanceof Error ? err.message : String(err)
      const code = err instanceof HubClientError ? err.code : 'CONNECTOR_REVOKE_ERROR'
      setError(msg)
      setDiagnosis(diagnoseConnectorError(code, msg))
    } finally {
      setConnectorActionId(null)
    }
  }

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
            {cap.webLimitationSummary}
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
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3 text-[12.5px]">
          <div className="flex items-center justify-between rounded-xl bg-sunken/70 px-3 py-2 text-[11.5px] text-ink-secondary">
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="size-3.5 text-status-online-ink" aria-hidden />
              目标服务器：{profile?.displayName} ({profile?.hubId})
            </span>
            <span className="font-mono text-[10.5px] text-ink-muted">{session?.accountId}</span>
          </div>

          <label className="block space-y-1">
            <span className="font-medium text-ink-secondary">显示名称</span>
            <input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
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
                  required
                  autoComplete="off"
                  spellCheck={false}
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  placeholder="粘贴网关 Token（必填，仅提交至已授权 Hub）"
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
                  required
                  autoComplete="off"
                  spellCheck={false}
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  placeholder={`输入 ${platform.name} API Key`}
                  className="h-9 w-full rounded-xl border border-line bg-surface px-3 text-[13px] text-ink outline-none focus:border-accent-500"
                />
              </label>
              {platformId === 'gemini' && (
                <label className="block space-y-1">
                  <span className="font-medium text-ink-secondary">Base URL（可选）</span>
                  <input
                    type="url"
                    value={endpointUrl}
                    onChange={(e) => setEndpointUrl(e.target.value)}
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
                    onChange={(e) => setRegion(e.target.value as 'cn' | 'intl')}
                    className="h-9 w-full rounded-xl border border-line bg-surface px-3 text-[13px] text-ink outline-none focus:border-accent-500"
                  >
                    <option value="cn">中国大陆（dashscope.aliyuncs.com）</option>
                    <option value="intl">国际版（dashscope-intl.aliyuncs.com）</option>
                  </select>
                </label>
              )}
              <label className="block space-y-1">
                <span className="font-medium text-ink-secondary">默认模型</span>
                {platformId === 'doubao' ? (
                  <select
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    className="h-9 w-full rounded-xl border border-line bg-surface px-3 text-[13px] text-ink outline-none focus:border-accent-500"
                  >
                    {DOUBAO_MODELS.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label} ({m.id})
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    className="h-9 w-full rounded-xl border border-line bg-surface px-3 font-mono text-[12.5px] text-ink outline-none focus:border-accent-500"
                  />
                )}
              </label>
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
            <p role="status" className="rounded-xl border border-line bg-canvas px-3 py-2 text-[12px] text-ink-secondary">
              {resultMsg}
            </p>
          )}

          <div className="flex items-center justify-between gap-2 pt-1">
            {cap.officialHttpsUrl ? (
              <a
                href={cap.officialHttpsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[12px] text-accent-600 hover:underline"
              >
                <ExternalLink className="size-3.5" aria-hidden />
                前往官方控制台
              </a>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-2">
              {enrolled.length > 0 && (
                <Button type="button" size="sm" variant="secondary" onClick={onSuccess}>
                  完成关闭
                </Button>
              )}
              <Button
                type="submit"
                variant="primary"
                disabled={busy || !secret.trim() || (isT3 && !endpointUrl.trim())}
                data-testid={`submit-cloud-connector-${platformId}`}
              >
                {busy ? '提交授权中…' : '通过中央服务器连接'}
              </Button>
            </div>
          </div>

          {enrolled.length > 0 && (
            <div
              className="space-y-2 rounded-2xl border border-line bg-canvas/70 p-3"
              data-testid={`enrolled-connectors-list-${platformId}`}
            >
              <p className="text-[11.5px] font-semibold text-ink">
                当前服务器已托管的 {platform.name} 连接器（{enrolled.length}）
              </p>
              <ul className="space-y-1.5">
                {enrolled.map((conn) => (
                  <li
                    key={conn.connectorId}
                    data-testid={`enrolled-connector-${conn.connectorId}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-main px-2.5 py-2 text-[11.5px]"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-semibold text-ink">
                        {conn.alias || conn.connectorId}
                      </p>
                      <p className="truncate font-mono text-[10.5px] text-ink-muted">
                        {conn.connectorId} · 状态 {conn.state}
                        {conn.lastTestStatus ? ` · 测试 ${conn.lastTestStatus}` : ''}
                        {conn.keyFingerprint ? ` · 指纹 ${conn.keyFingerprint}` : ''}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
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
                ))}
              </ul>
            </div>
          )}
        </form>
      )}
    </div>
  )
}

/**
 * Honest capability card for T2 / T4 desktop-native platforms in pure Web
 * browser mode: displays the platform's real exclusive inspector capabilities,
 * live online/offline status of authorized Desktop Execution Nodes, and an
 * official HTTPS web console link — never fabricating a mock login.
 */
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
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const nodes = hubScope?.nodes ?? []
  const matchedBot = hubScope?.bots.find((b) => b.providerId === platformId)
  const matchedNode =
    (matchedBot?.executionNodeId
      ? nodes.find((n) => n.nodeId === matchedBot.executionNodeId)
      : undefined) ??
    nodes.find((n) => n.status === 'online') ??
    nodes[0]

  const providerAuthState: ProviderAuthState = !matchedBot
    ? 'unauthenticated'
    : matchedBot.enabled === false
      ? 'revoked'
      : matchedBot.onlineStatus === 'error'
        ? 'error'
        : 'authenticated'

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

      {/* Authoritative orthogonal status + recovery card (never claims online + local node offline) */}
      <BotAvailabilityBadge
        resolution={availability}
        variant="detailed"
        onRecover={() => openHubOpsDrawer('server')}
        onOpenOfficialWeb={(url) => window.open(url, '_blank', 'noopener,noreferrer')}
      />

      {/* Explicit authorization steps for desktop execution node platforms */}
      <div className="rounded-xl border border-line bg-canvas/70 p-3 text-[12px]">
        <p className="font-medium text-ink">
          需通过已授权桌面执行节点操作
          {matchedNode ? `（节点「${matchedNode.displayName}」）` : ''}
        </p>
        {guide ? (
          <ol className="mt-1.5 list-decimal space-y-1 pl-4 text-[11.5px] leading-relaxed text-ink-secondary">
            {guide.steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        ) : (
          <p className="mt-1 text-[11.5px] leading-relaxed text-ink-secondary">
            {cap.webLimitationSummary}
          </p>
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

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {officialFallbackUrl && (
          <Button
            size="sm"
            variant="secondary"
            data-testid={`open-official-native-${platformId}`}
            onClick={() => window.open(officialFallbackUrl, '_blank', 'noopener,noreferrer')}
          >
            <ExternalLink className="size-3.5" aria-hidden />
            打开官方网页
          </Button>
        )}
        <Button size="sm" variant="primary" onClick={() => openHubOpsDrawer('server')}>
          <Server className="size-3.5" aria-hidden />
          管理服务器与执行节点
        </Button>
      </div>
    </div>
  )
}
