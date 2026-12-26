import { useState, type FormEvent } from 'react'
import { CheckCircle2, Cloud, ExternalLink, Lock, MonitorOff, Server, ShieldCheck } from 'lucide-react'
import { getPlatform } from '@adapters/platforms'
import type { PlatformId } from '@adapters/types'
import { GEMINI_BASE_URL, GEMINI_MODEL } from '@shared/gemini'
import { QWEN_MODEL } from '@shared/qwen'
import { DOUBAO_MODEL, DOUBAO_MODELS } from '@shared/doubao'
import { getPlatformInspector } from '@/components/info/platformInspector'
import { Button } from '@/components/ui/Button'
import { PlatformGlyph } from '@/components/ui/PlatformGlyph'
import { cn } from '@/lib/cn'
import { getPlatformCapability } from '@/lib/platformCapabilities'
import { registerHubCloudConnector } from '@/services/hubClient'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'

export type CloudDirectPlatformId = 'gemini' | 'qwen' | 'doubao' | 'hermes' | 'ds-bot'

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
        ? 'http://127.0.0.1:8642'
        : platformId === 'ds-bot'
          ? 'http://127.0.0.1:8797/mcp'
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
  const [resultMsg, setResultMsg] = useState<string | null>(null)

  const isT3 = cap.tier === 'T3'
  const connected = Boolean(profile?.hubId && session)

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!profile || !session || busy) return
    setBusy(true)
    setError(null)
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
          config: isT3
            ? {
                endpointUrl: endpointUrl.trim(),
                token: secret.trim() || undefined
              }
            : {
                apiKey: secret.trim(),
                ...(platformId === 'gemini' && endpointUrl.trim() ? { baseUrl: endpointUrl.trim() } : {}),
                ...(platformId === 'qwen' ? { region } : {}),
                ...(model.trim() ? { model: model.trim() } : {})
              }
        }
      )
      setSecret('')
      setResultMsg(`已提交至中央服务器（${res.connectorId} · 状态 ${res.state}）`)
      await syncActiveHub()
      onSuccess()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3.5 py-1" data-testid={`web-cloud-connector-${platformId}`}>
      <div className="flex items-start gap-3 rounded-2xl border border-line bg-surface p-3">
        <PlatformGlyph platform={platform} size="md" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[13.5px] font-semibold text-ink">{platform.name}</span>
            <span className="inline-flex items-center gap-1 rounded-full bg-status-online/10 px-2 py-0.5 text-[10.5px] font-medium text-status-online-ink">
              <Cloud className="size-3" aria-hidden />
              {cap.tierBadgeLabel}
            </span>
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
                <span className="font-medium text-ink-secondary">私网网关地址（Endpoint URL）</span>
                <input
                  type="url"
                  required
                  value={endpointUrl}
                  onChange={(e) => setEndpointUrl(e.target.value)}
                  placeholder={platformId === 'hermes' ? 'http://127.0.0.1:8642' : 'http://127.0.0.1:8797/mcp'}
                  className="h-9 w-full rounded-xl border border-line bg-surface px-3 font-mono text-[12.5px] text-ink outline-none focus:border-accent-500"
                />
              </label>
              <label className="block space-y-1">
                <span className="font-medium text-ink-secondary">访问令牌（Token）</span>
                <input
                  type="password"
                  autoComplete="off"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  placeholder="粘贴网关 Token（仅提交至已授权 Hub）"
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
            <p role="alert" className="rounded-xl border border-status-error/30 bg-status-error/8 px-3 py-2 text-[12px] text-status-error-ink">
              {error}
            </p>
          )}
          {resultMsg && (
            <p role="status" className="rounded-xl border border-status-online/30 bg-status-online/10 px-3 py-2 text-[12px] text-status-online-ink">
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
            <Button
              type="submit"
              variant="primary"
              disabled={busy || (isT3 ? !endpointUrl.trim() : !secret.trim())}
            >
              {busy ? '提交授权中…' : '通过中央服务器连接'}
            </Button>
          </div>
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
  const openHubOpsDrawer = useUnifiedSurfaceStore((s) => s.openHubOpsDrawer)
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const nodes = hubScope?.nodes ?? []
  const onlineNode = nodes.find((n) => n.status === 'online')
  const offlineNode = nodes.find((n) => n.status !== 'online')

  return (
    <div className="space-y-3.5 py-1" data-testid={`web-desktop-node-step-${platformId}`}>
      <div className="flex items-start gap-3 rounded-2xl border border-line bg-surface p-3.5">
        <PlatformGlyph platform={platform} size="md" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[14px] font-semibold text-ink">{platform.name}</span>
            <span className="rounded-full bg-status-attention/15 px-2 py-0.5 text-[10.5px] font-medium text-status-attention-ink">
              {cap.tier} · {cap.tierBadgeLabel}
            </span>
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">
            {platform.description}
          </p>
        </div>
      </div>

      {/* Honest Desktop Execution Node status */}
      <div
        className={cn(
          'rounded-2xl border p-3.5 text-[12px]',
          onlineNode
            ? 'border-status-online/30 bg-status-online/8'
            : 'border-status-attention/35 bg-status-attention/10'
        )}
      >
        <div className="flex items-center gap-2 font-semibold text-ink">
          {onlineNode ? (
            <CheckCircle2 className="size-4 shrink-0 text-status-online-ink" aria-hidden />
          ) : (
            <MonitorOff className="size-4 shrink-0 text-status-attention-ink" aria-hidden />
          )}
          <span>
            {onlineNode
              ? `需通过已授权桌面执行节点操作 · 节点「${onlineNode.displayName}」在线`
              : '需通过已授权桌面执行节点操作（当前无在线桌面节点）'}
          </span>
        </div>
        <p className="mt-1.5 leading-relaxed text-ink-secondary">
          {cap.webLimitationSummary}
        </p>
        {!onlineNode && offlineNode && (
          <p className="mt-1 text-[11.5px] text-status-error-ink">
            最近节点「{offlineNode.displayName}」离线：{offlineNode.offlineReason || '请打开桌面端 BotArk 以恢复原生会话执行。'}
          </p>
        )}
      </div>

      {/* Platform-specific authentic panels & capabilities preserved */}
      <div className="rounded-2xl border border-line bg-canvas/70 p-3 text-[12px]">
        <p className="font-semibold text-ink">该平台专属能力与面板（桌面执行节点提供）</p>
        <p className="mt-0.5 text-[11.5px] text-ink-muted">协议栈：{inspector.protocolLabel}</p>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {inspector.tabs.map((tab) => (
            <span
              key={tab.id}
              className="rounded-full border border-line bg-main px-2.5 py-0.5 text-[11px] font-medium text-ink-secondary"
            >
              {tab.label}
            </span>
          ))}
        </div>
        <p className="mt-2 inline-flex items-center gap-1 text-[11px] text-ink-muted">
          <Lock className="size-3 shrink-0" aria-hidden />
          Cookie 与本地会话凭证仅留存桌面加密分区，绝不自动上传或伪造模拟登录。
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {cap.officialHttpsUrl && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => window.open(cap.officialHttpsUrl!, '_blank', 'noopener,noreferrer')}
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
