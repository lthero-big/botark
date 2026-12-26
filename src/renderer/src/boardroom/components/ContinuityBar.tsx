import { useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Cpu,
  Download,
  Fingerprint,
  Laptop,
  Link2,
  Plus,
  QrCode,
  RefreshCw,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  WifiOff,
  X
} from 'lucide-react'
import { cn } from '@/lib/cn'
import type {
  AppUpdateState,
  ContinuityStatus,
  HubConnectionMode,
  HubProfile,
  MobileSecuritySettings,
  UnifiedConversation
} from '../types'

interface ContinuityBarProps {
  continuity: ContinuityStatus
  activeHub: HubProfile | undefined
  appUpdate: AppUpdateState
  activeConversation: UnifiedConversation | undefined
  onOpenSheet: (initialTab?: SheetTab) => void
  onToggleDesktopNode: () => void
  onDismissBanner: () => void
}

export type SheetTab = 'hubs' | 'handoff' | 'pairing' | 'quota' | 'updates' | 'onboarding'

export function ContinuityBar({
  continuity,
  activeHub,
  appUpdate,
  activeConversation,
  onOpenSheet,
  onToggleDesktopNode,
  onDismissBanner
}: ContinuityBarProps) {
  return (
    <div className="shrink-0 border-b border-line bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-1.5 px-3 py-1.5 text-[11.5px]">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => onOpenSheet('hubs')}
            data-testid="active-hub-pill"
            className={cn(
              'press inline-flex min-h-[26px] max-w-[190px] items-center gap-1.5 rounded-full px-2 py-0.5 font-medium',
              continuity.desktopNodeOnline
                ? 'bg-status-online/10 text-status-online-ink'
                : 'bg-status-attention/15 text-status-attention-ink'
            )}
            title="点击切换多 Hub 配置或检查协议延迟"
          >
            <span
              aria-hidden
              className={cn(
                'size-1.5 shrink-0 rounded-full',
                continuity.desktopNodeOnline ? 'bg-status-online' : 'bg-status-attention'
              )}
            />
            <span className="truncate">
              {activeHub ? activeHub.displayName.split(' · ')[0] : 'Hub'}
              {activeHub?.latencyMs ? ` ${activeHub.latencyMs}ms` : ''}
            </span>
          </button>

          <span className="hidden truncate text-ink-muted tabular-nums sm:inline">
            {continuity.desktopNodeOnline ? '桌面在线' : '桌面休眠'} · 游标 #{continuity.syncedCursorSeq}
            {continuity.offlineQueueCount > 0 ? ` · 待发 ${continuity.offlineQueueCount}` : ''}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleDesktopNode}
            data-testid="toggle-desktop-node"
            className="press inline-flex min-h-[28px] items-center gap-1 rounded-full border border-line bg-main px-2 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
            title="模拟桌面主节点在线或休眠，验证手机离线队列与恢复"
          >
            {continuity.desktopNodeOnline ? (
              <>
                <WifiOff className="size-3" aria-hidden />
                模拟断连
              </>
            ) : (
              <>
                <RefreshCw className="size-3 text-accent-600" aria-hidden />
                恢复补发
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => onOpenSheet('hubs')}
            data-testid="open-continuity-sheet"
            className="press relative inline-flex min-h-[28px] items-center gap-1 rounded-full bg-ink px-2.5 text-[11px] font-medium text-main hover:opacity-90"
          >
            <Server className="size-3" aria-hidden />
            Hub · 更新
            {appUpdate.status === 'available' && (
              <span
                aria-label="有可用更新"
                className="size-1.5 rounded-full bg-accent-400"
              />
            )}
          </button>
        </div>
      </div>

      {/* Hub compatibility mismatch guard (Flow 10) */}
      {appUpdate.hubIncompatible && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-t border-line bg-status-error/10 px-3 py-1.5 text-[11px] text-status-error-ink"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">
              当前客户端 v{appUpdate.currentVersion} 低于 Hub 最低要求 v{appUpdate.hubMinRequiredVersion}，已进入只读保护（本地数据不丢失）
            </span>
          </span>
          <button
            type="button"
            onClick={() => onOpenSheet('updates')}
            className="shrink-0 font-semibold underline"
          >
            前往升级
          </button>
        </div>
      )}

      {continuity.activeHandoffBanner && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 border-t border-line bg-accent-50 px-3 py-1.5 text-[11.5px] text-accent-700"
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            <ArrowUpRight className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{continuity.activeHandoffBanner}</span>
          </span>
          <button
            type="button"
            onClick={onDismissBanner}
            aria-label="关闭桌面接力提示"
            className="press-icon grid size-6 shrink-0 place-items-center rounded-full hover:bg-accent-100"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      )}

      {!continuity.desktopNodeOnline && activeConversation && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 border-t border-line bg-status-attention/10 px-3 py-1 text-[11px] text-status-attention-ink"
        >
          <span className="truncate">
            桌面节点休眠中：云端 Bot 照常对话，本地工具消息将自动入 Outbox 队列（待发 {continuity.offlineQueueCount}）
          </span>
          <button
            type="button"
            onClick={onToggleDesktopNode}
            className="shrink-0 font-semibold underline underline-offset-2"
          >
            立即重连
          </button>
        </div>
      )}
    </div>
  )
}

interface ContinuitySheetProps {
  open: boolean
  initialTab: SheetTab
  continuity: ContinuityStatus
  hubProfiles: HubProfile[]
  activeHubId: string
  pendingSwitchHubId: string | null
  appUpdate: AppUpdateState
  securitySettings: MobileSecuritySettings
  activeConversation: UnifiedConversation | undefined
  onClose: () => void
  onTriggerHandoff: () => void
  onToggleDesktopNode: () => void
  onAddHub: (draft: { displayName: string; endpointUrl: string; connectionMode: HubConnectionMode }) => void
  onDeleteHub: (hubId: string) => void
  onTestHub: (hubId: string) => void
  onRequestHubSwitch: (hubId: string) => void
  onConfirmHubSwitch: (hubId: string) => void
  onCancelHubSwitch: () => void
  onAppUpdateAction: (
    action: 'check' | 'download' | 'fail' | 'retry' | 'dismiss' | 'toggle-platform' | 'toggle-hub-mismatch'
  ) => void
  onUpdateSecurity: (patch: Partial<Pick<MobileSecuritySettings, 'biometricLockEnabled' | 'offlineCacheTtlHours'>>) => void
  onNotify: (msg: string) => void
}

export function ContinuitySheet({
  open,
  initialTab,
  continuity,
  hubProfiles,
  activeHubId,
  pendingSwitchHubId,
  appUpdate,
  securitySettings,
  activeConversation,
  onClose,
  onTriggerHandoff,
  onToggleDesktopNode,
  onAddHub,
  onDeleteHub,
  onTestHub,
  onRequestHubSwitch,
  onConfirmHubSwitch,
  onCancelHubSwitch,
  onAppUpdateAction,
  onUpdateSecurity,
  onNotify
}: ContinuitySheetProps) {
  const [tab, setTab] = useState<SheetTab>(initialTab)
  const [monthlyTokenCap, setMonthlyTokenCap] = useState(120)
  const [maxDelegationDepth, setMaxDelegationDepth] = useState(2)
  const [selectedBindPlatform, setSelectedBindPlatform] = useState<'Dot' | 'Grok' | 'Muse' | 'Gemini'>('Dot')
  const [bindConsent, setBindConsent] = useState(true)
  const [bindDone, setBindDone] = useState(false)

  // Flow 9 add hub draft
  const [newHubName, setNewHubName] = useState('')
  const [newHubUrl, setNewHubUrl] = useState('')
  const [newHubMode, setNewHubMode] = useState<HubConnectionMode>('standalone_hub')

  if (!open) return null

  const activeHub = hubProfiles.find((h) => h.hubId === activeHubId)
  const pendingHub = pendingSwitchHubId
    ? hubProfiles.find((h) => h.hubId === pendingSwitchHubId)
    : undefined

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-[rgb(18_20_28/0.36)] sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="多 Hub 切换、手机桌面衔接、设备配对、更新与安全中心"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="flex max-h-[88vh] w-full max-w-[520px] flex-col overflow-hidden rounded-t-[18px] border border-line bg-main shadow-dialog sm:rounded-2xl">
        {/* Folio motion-mp-bottom-sheet-051 inspired grab handle */}
        <div className="flex justify-center pt-2.5 pb-1 sm:hidden" aria-hidden>
          <span className="h-[5px] w-[52px] rounded-full bg-line-strong" />
        </div>

        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <div>
            <h2 className="text-[15px] font-semibold text-ink">Hub 切换 · 更新安全 · 跨端衔接</h2>
            <p className="text-[11.5px] text-ink-muted">
              覆盖全部 10 条移动端核心 Flow（虚拟合成数据，未连接真实服务）
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭面板"
            className="press-icon grid size-9 place-items-center rounded-full text-ink-secondary hover:bg-hover hover:text-ink"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>

        {/* Sub-flow switcher */}
        <div className="flex gap-1 overflow-x-auto border-b border-line bg-canvas/60 px-3 py-2" role="tablist">
          {(
            [
              { id: 'hubs', label: '多 Hub 切换', icon: Server },
              { id: 'updates', label: '更新与安全', icon: Download },
              { id: 'handoff', label: '桌面衔接', icon: Laptop },
              { id: 'pairing', label: '扫码配对', icon: QrCode },
              { id: 'quota', label: '调度配额', icon: SlidersHorizontal },
              { id: 'onboarding', label: '初次接入', icon: Link2 }
            ] as const
          ).map((item) => {
            const Icon = item.icon
            const active = tab === item.id
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`continuity-tab-${item.id}`}
                onClick={() => setTab(item.id)}
                className={cn(
                  'press inline-flex min-h-[34px] shrink-0 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium',
                  active
                    ? 'bg-ink text-main'
                    : 'border border-line bg-main text-ink-secondary hover:bg-hover hover:text-ink'
                )}
              >
                <Icon className="size-3.5" aria-hidden />
                {item.label}
              </button>
            )
          })}
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-4 text-[13px]">
          {/* Flow 9: Multi-Hub Configuration & Isolated Switching */}
          {tab === 'hubs' && (
            <div className="space-y-3">
              <div className="rounded-xl border border-line bg-canvas/70 p-3 text-[12px] text-ink-secondary">
                <p className="font-semibold text-ink">不硬编码默认主机 · 按 (hubId, accountId) 严格隔离</p>
                <p className="mt-0.5 text-[11.5px] text-ink-muted">
                  切换 Hub 时绝不自动迁移私聊历史、凭据、设备身份或未发队列；现有 LAN 直连仅保留为高风险可选方式。
                </p>
              </div>

              {/* Pre-switch explicit confirmation gate */}
              {pendingHub && activeHub && (
                <div
                  role="alert"
                  data-testid="hub-switch-confirm-gate"
                  className="rounded-xl border border-status-attention/50 bg-status-attention/10 p-3 text-[12px]"
                >
                  <p className="flex items-center gap-1.5 font-semibold text-status-attention-ink">
                    <AlertTriangle className="size-4 shrink-0" aria-hidden />
                    切换前隔离确认：{activeHub.displayName} → {pendingHub.displayName}
                  </p>
                  <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[11.5px] text-ink-secondary">
                    <li>
                      原 Hub（<span className="font-mono">{activeHub.hubId}/{activeHub.accountId}</span>）当前有{' '}
                      <strong>{activeHub.unsyncedOutboxCount} 条待发送队列</strong>，将滞留原分区待切回续传。
                    </li>
                    <li>
                      目标 Hub（<span className="font-mono">{pendingHub.hubId}/{pendingHub.accountId}</span>）使用独立登录与设备身份，<strong>不会带入任何旧私聊或凭据</strong>。
                    </li>
                  </ul>
                  <div className="mt-2.5 flex gap-2">
                    <button
                      type="button"
                      onClick={() => onConfirmHubSwitch(pendingHub.hubId)}
                      data-testid="confirm-hub-switch-btn"
                      className="press inline-flex min-h-[36px] items-center rounded-lg bg-accent-500 px-3 text-[12px] font-medium text-white hover:bg-accent-600"
                    >
                      确认隔离并切换
                    </button>
                    <button
                      type="button"
                      onClick={onCancelHubSwitch}
                      className="press inline-flex min-h-[36px] items-center rounded-lg border border-line bg-main px-3 text-[12px] font-medium text-ink-secondary"
                    >
                      取消
                    </button>
                  </div>
                </div>
              )}

              {/* Hub profile cards */}
              <div className="space-y-2">
                {hubProfiles.map((hub) => {
                  const isCurrent = hub.hubId === activeHubId
                  return (
                    <div
                      key={hub.hubId}
                      data-testid={`hub-profile-${hub.hubId}`}
                      className={cn(
                        'rounded-xl border p-3 text-[12px]',
                        isCurrent ? 'border-accent-500 bg-accent-50/40' : 'border-line bg-main'
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate font-semibold text-ink">{hub.displayName}</p>
                          <p className="mt-0.5 truncate font-mono text-[11px] text-ink-muted">
                            {hub.endpointUrl}
                          </p>
                          <p className="mt-1 text-[11px] text-ink-secondary">
                            协议 {hub.protocolVersion} · 分区 <span className="font-mono">{hub.accountId}</span>
                            {hub.latencyMs !== null ? ` · ${hub.latencyMs}ms` : ''}
                            {hub.unsyncedOutboxCount > 0 ? ` · 待发 ${hub.unsyncedOutboxCount}` : ''}
                          </p>
                        </div>
                        <span
                          className={cn(
                            'shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                            isCurrent
                              ? 'bg-status-online/12 text-status-online-ink'
                              : hub.tlsVerified && hub.status !== 'incompatible'
                                ? 'bg-sunken text-ink-secondary'
                                : 'bg-status-error/12 text-status-error-ink'
                          )}
                        >
                          {isCurrent
                            ? '当前连接'
                            : hub.connectionMode === 'lan_pair'
                              ? 'LAN 高风险/不兼容'
                              : hub.tlsVerified
                                ? 'TLS 有效'
                                : '未校验 TLS'}
                        </span>
                      </div>

                      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onTestHub(hub.hubId)}
                          className="press inline-flex min-h-[32px] items-center rounded-lg border border-line bg-main px-2.5 text-[11.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
                        >
                          测试连接
                        </button>
                        {!isCurrent && (
                          <button
                            type="button"
                            onClick={() => onRequestHubSwitch(hub.hubId)}
                            data-testid={`switch-hub-${hub.hubId}`}
                            className="press inline-flex min-h-[32px] items-center rounded-lg bg-ink px-2.5 text-[11.5px] font-medium text-main"
                          >
                            切换至此 Hub
                          </button>
                        )}
                        {!isCurrent && (
                          <button
                            type="button"
                            onClick={() => onDeleteHub(hub.hubId)}
                            aria-label={`删除 ${hub.displayName}`}
                            className="press ml-auto inline-flex min-h-[32px] items-center gap-1 rounded-lg px-2 text-[11.5px] text-status-error-ink hover:bg-status-error/10"
                          >
                            <Trash2 className="size-3.5" aria-hidden />
                            删除
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>

              {/* Add new Hub profile form */}
              <div className="space-y-2 rounded-xl border border-line bg-canvas/60 p-3 text-[12px]">
                <p className="font-semibold text-ink">新增自定义 Hub 配置</p>
                <input
                  type="text"
                  value={newHubName}
                  onChange={(e) => setNewHubName(e.target.value)}
                  placeholder="显示名称（如：团队自建 Hub）"
                  className="h-9 w-full rounded-lg border border-line bg-main px-2.5 text-[12.5px] text-ink"
                />
                <input
                  type="url"
                  value={newHubUrl}
                  onChange={(e) => setNewHubUrl(e.target.value)}
                  placeholder="https://your-hub.example.invalid"
                  className="h-9 w-full rounded-lg border border-line bg-main px-2.5 font-mono text-[12px] text-ink"
                />
                <div className="flex items-center justify-between gap-2">
                  <select
                    value={newHubMode}
                    onChange={(e) => setNewHubMode(e.target.value as HubConnectionMode)}
                    aria-label="连接模式"
                    className="h-9 rounded-lg border border-line bg-main px-2 text-[12px] text-ink"
                  >
                    <option value="standalone_hub">独立 Hub (HTTPS/WSS)</option>
                    <option value="overlay">Overlay 安全组网</option>
                    <option value="lan_pair">旧 LAN 配对（高风险可选）</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => {
                      onAddHub({
                        displayName: newHubName,
                        endpointUrl: newHubUrl,
                        connectionMode: newHubMode
                      })
                      if (newHubName.trim() && newHubUrl.trim()) {
                        setNewHubName('')
                        setNewHubUrl('')
                      }
                    }}
                    className="press inline-flex h-9 items-center gap-1 rounded-lg bg-accent-500 px-3 text-[12px] font-medium text-white hover:bg-accent-600"
                  >
                    <Plus className="size-3.5" aria-hidden />
                    添加 Hub
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Flow 10: Auto Update Check, Safe Upgrade, Hub Compatibility + Security & Push Option C */}
          {tab === 'updates' && (
            <div className="space-y-3 text-[12px]">
              <div className="rounded-xl border border-line bg-main p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="font-semibold text-ink">
                      自动版本检测 · 当前 v{appUpdate.currentVersion} ({appUpdate.channel})
                    </p>
                    <p className="mt-0.5 text-[11px] text-ink-muted">
                      平台模式：{appUpdate.platformMode === 'android' ? 'Android（验签后系统确认安装）' : 'iOS（引导 TestFlight / App Store）'}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onAppUpdateAction('toggle-platform')}
                      data-testid="toggle-update-platform"
                      className="press rounded-full border border-line bg-canvas px-2.5 py-1 text-[11px] font-medium text-ink-secondary hover:text-ink"
                    >
                      切至 {appUpdate.platformMode === 'android' ? 'iOS' : 'Android'}
                    </button>
                    <button
                      type="button"
                      onClick={() => onAppUpdateAction('check')}
                      className="press rounded-full bg-ink px-2.5 py-1 text-[11px] font-medium text-main"
                    >
                      手动检查
                    </button>
                  </div>
                </div>

                {appUpdate.status !== 'dismissed' && (
                  <div className="mt-3 rounded-lg border border-accent-200 bg-accent-50/50 p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-ink">
                        发现新版 v{appUpdate.latestVersion}
                      </span>
                      <span className="font-mono text-[11px] tabular-nums text-accent-700">
                        {appUpdate.status === 'ready'
                          ? '已验签就绪 100%'
                          : appUpdate.status === 'failed'
                            ? `下载中断 ${appUpdate.downloadProgress}%`
                            : '可下载'}
                      </span>
                    </div>
                    <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-[11.5px] text-ink-secondary">
                      {appUpdate.releaseNotes.map((n) => (
                        <li key={n}>{n}</li>
                      ))}
                    </ul>

                    {(appUpdate.downloadProgress > 0 || appUpdate.status === 'failed') && (
                      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-main">
                        <div
                          className={cn(
                            'h-full rounded-full transition-[width] duration-300',
                            appUpdate.status === 'failed' ? 'bg-status-error' : 'bg-accent-500'
                          )}
                          style={{ width: `${appUpdate.downloadProgress}%` }}
                        />
                      </div>
                    )}

                    <p className="mt-2 text-[11px] text-ink-muted">
                      {appUpdate.platformMode === 'android'
                        ? 'Android 安全说明：下载后先校验 SHA-256 与签名，再交由系统安装器确认，绝不静默覆盖。'
                        : 'iOS 诚实边界：不支持应用内静默热更，将跳转 TestFlight / App Store 官方渠道更新。'}
                    </p>

                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {appUpdate.status === 'failed' ? (
                        <button
                          type="button"
                          onClick={() => onAppUpdateAction('retry')}
                          className="press inline-flex min-h-[34px] items-center gap-1 rounded-lg bg-accent-500 px-3 text-[11.5px] font-medium text-white"
                        >
                          <RefreshCw className="size-3.5" aria-hidden />
                          断点重试下载
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => onAppUpdateAction('download')}
                          data-testid="trigger-update-download"
                          className="press inline-flex min-h-[34px] items-center gap-1 rounded-lg bg-accent-500 px-3 text-[11.5px] font-medium text-white"
                        >
                          <Download className="size-3.5" aria-hidden />
                          {appUpdate.platformMode === 'android' ? '下载并验签 APK' : '前往 TestFlight / Store'}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onAppUpdateAction('fail')}
                        className="press inline-flex min-h-[34px] items-center rounded-lg border border-line bg-main px-2.5 text-[11px] text-ink-secondary"
                      >
                        模拟下载失败
                      </button>
                      <button
                        type="button"
                        onClick={() => onAppUpdateAction('dismiss')}
                        className="press inline-flex min-h-[34px] items-center rounded-lg px-2 text-[11px] text-ink-muted hover:text-ink"
                      >
                        稍后提醒
                      </button>
                    </div>
                  </div>
                )}

                <div className="mt-3 flex items-center justify-between gap-2 border-t border-line pt-2.5">
                  <span className="text-[11.5px] text-ink-secondary">
                    Hub 最低兼容版本检测（当前要求 v{appUpdate.hubMinRequiredVersion}）
                  </span>
                  <button
                    type="button"
                    onClick={() => onAppUpdateAction('toggle-hub-mismatch')}
                    data-testid="toggle-hub-mismatch"
                    className="press rounded-lg border border-line bg-canvas px-2.5 py-1 text-[11px] font-medium text-ink"
                  >
                    {appUpdate.hubIncompatible ? '恢复兼容' : '模拟不匹配降级'}
                  </button>
                </div>
              </div>

              {/* Mobile Security: Biometric Lock + Cache TTL + Push Option C */}
              <div className="space-y-2.5 rounded-xl border border-line bg-canvas/70 p-3">
                <p className="flex items-center gap-1.5 font-semibold text-ink">
                  <Fingerprint className="size-4 text-accent-600" aria-hidden />
                  移动端安全锁、离线缓存 TTL 与推送边界
                </p>

                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="font-medium text-ink">生物识别应用锁（Face ID / 指纹）</p>
                    <p className="text-[11px] text-ink-muted">启动与切回前台时验证，保护本地缓存会话</p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={securitySettings.biometricLockEnabled}
                    onClick={() =>
                      onUpdateSecurity({
                        biometricLockEnabled: !securitySettings.biometricLockEnabled
                      })
                    }
                    className={cn(
                      'press rounded-full px-3 py-1 text-[11.5px] font-medium',
                      securitySettings.biometricLockEnabled
                        ? 'bg-status-online/15 text-status-online-ink'
                        : 'border border-line bg-main text-ink-muted'
                    )}
                  >
                    {securitySettings.biometricLockEnabled ? '已开启' : '已关闭'}
                  </button>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-ink-secondary">离线缓存 TTL 自动清理</span>
                  <div className="flex gap-1">
                    {[24, 72, 168].map((hrs) => (
                      <button
                        key={hrs}
                        type="button"
                        onClick={() => onUpdateSecurity({ offlineCacheTtlHours: hrs })}
                        className={cn(
                          'press rounded-lg px-2 py-1 font-mono text-[11px]',
                          securitySettings.offlineCacheTtlHours === hrs
                            ? 'bg-ink text-main'
                            : 'border border-line bg-main text-ink-secondary'
                        )}
                      >
                        {hrs}h
                      </button>
                    ))}
                  </div>
                </div>

                <div className="rounded-lg border border-line bg-main p-2.5 text-[11px] text-ink-secondary">
                  <strong className="text-ink">推送诚实口径：</strong>
                  {securitySettings.pushBoundaryNote}
                </div>
              </div>
            </div>
          )}

          {tab === 'handoff' && (
            <>
              <div className="rounded-xl border border-line bg-canvas/70 p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Cpu className="size-4 text-accent-600" aria-hidden />
                    <span className="font-semibold text-ink">{continuity.desktopNodeName}</span>
                  </div>
                  <span
                    className={cn(
                      'rounded-full px-2 py-0.5 text-[11px] font-medium',
                      continuity.desktopNodeOnline
                        ? 'bg-status-online/10 text-status-online-ink'
                        : 'bg-status-attention/15 text-status-attention-ink'
                    )}
                  >
                    {continuity.desktopNodeOnline ? '在线桥接' : '休眠 · 离线排队'}
                  </span>
                </div>
                <p className="mt-1.5 text-[12px] text-ink-secondary">
                  同步游标：<span className="font-mono tabular-nums text-ink">seq #{continuity.syncedCursorSeq}</span>
                  {' · '}离线队列：<span className="font-mono tabular-nums text-ink">{continuity.offlineQueueCount}</span> 条
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={onTriggerHandoff}
                    className="press inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-accent-500 px-3 text-[12.5px] font-medium text-white hover:bg-accent-600"
                  >
                    <ArrowUpRight className="size-4" aria-hidden />
                    携带当前会话转桌面继续
                  </button>
                  <button
                    type="button"
                    onClick={onToggleDesktopNode}
                    className="press inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-line bg-main px-3 text-[12px] font-medium text-ink hover:bg-hover"
                  >
                    {continuity.desktopNodeOnline ? '模拟休眠' : '恢复在线'}
                  </button>
                </div>
              </div>

              {activeConversation && (
                <div className="rounded-xl border border-line bg-main p-3 text-[12px] text-ink-secondary">
                  <p className="font-medium text-ink">当前接力锚点预览</p>
                  <p className="mt-1">
                    会话：{activeConversation.title}（游标 <span className="font-mono tabular-nums">#{activeConversation.syncCursorSeq}</span>）
                  </p>
                  <p className="mt-1 text-ink-muted">
                    桌面端将直接定位到当前话题与未读分割线，并解锁本地文件、终端与完整上下文透视器（RHEA-620）。
                  </p>
                </div>
              )}
            </>
          )}

          {tab === 'pairing' && (
            <div className="space-y-3">
              <div className="rounded-xl border border-line bg-canvas/70 p-4 text-center">
                <div
                  aria-hidden
                  className="mx-auto grid size-32 place-items-center rounded-2xl border-2 border-dashed border-accent-500/60 bg-main"
                >
                  <QrCode className="size-14 text-ink" />
                </div>
                <p className="mt-3 text-[13px] font-semibold text-ink">扫描桌面端 BotArk 二维码配对</p>
                <p className="mt-1 text-[12px] text-ink-muted">
                  参考 Telegram 3 步极简配对流：仅交换端到端设备密钥，不向云端明文上传浏览器 Cookie 或账号密钥。
                </p>
                <button
                  type="button"
                  onClick={() => onNotify('模拟扫码配对成功：已绑定 MacBook Pro 桌面节点（虚拟演示）')}
                  className="press mt-3 inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-ink px-4 text-[12.5px] font-medium text-main"
                >
                  <CheckCircle2 className="size-4" aria-hidden />
                  模拟完成扫码配对
                </button>
              </div>
              <ol className="space-y-1.5 rounded-xl border border-line bg-main p-3 text-[12px] text-ink-secondary">
                <li>1. 在桌面端打开 BotArk → 设置 → 设备同步</li>
                <li>2. 手机扫码并核对 6 位安全指纹（可随时撤销）</li>
                <li>3. 配对后自动同步会话游标与离线 Outbox 队列</li>
              </ol>
            </div>
          )}

          {tab === 'quota' && (
            <div className="space-y-3">
              <div className="rounded-xl border border-line bg-main p-3">
                <div className="flex items-center justify-between text-[12.5px]">
                  <span className="font-medium text-ink">本月增量上下文估算用量（虚拟演示，非真实账单）</span>
                  <span className="font-mono tabular-nums text-ink-secondary">
                    42k / {monthlyTokenCap}k
                  </span>
                </div>
                <div className="mt-2 h-2 overflow-hidden rounded-full bg-sunken">
                  <div
                    className="h-full rounded-full bg-accent-500 transition-[width] duration-300"
                    style={{ width: `${Math.min(100, Math.round((42 / monthlyTokenCap) * 100))}%` }}
                  />
                </div>
                <div className="mt-3 flex items-center justify-between gap-2 text-[12px]">
                  <span className="text-ink-secondary">预算上限（参考 Notion/Gemini 额度页）</span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setMonthlyTokenCap((v) => Math.max(60, v - 20))}
                      className="press grid size-8 place-items-center rounded-lg border border-line bg-canvas text-ink"
                      aria-label="降低月度 Token 上限"
                    >
                      −
                    </button>
                    <span className="w-12 text-center font-mono tabular-nums">{monthlyTokenCap}k</span>
                    <button
                      type="button"
                      onClick={() => setMonthlyTokenCap((v) => Math.min(300, v + 20))}
                      className="press grid size-8 place-items-center rounded-lg border border-line bg-canvas text-ink"
                      aria-label="提高月度 Token 上限"
                    >
                      +
                    </button>
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-line bg-main p-3">
                <div className="flex items-center justify-between text-[12.5px]">
                  <span className="font-medium text-ink">跨 Bot 委派防循环最大深度</span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setMaxDelegationDepth((d) => Math.max(1, d - 1))}
                      className="press grid size-8 place-items-center rounded-lg border border-line bg-canvas text-ink"
                      aria-label="减少最大深度"
                    >
                      −
                    </button>
                    <span className="w-10 text-center font-mono tabular-nums">{maxDelegationDepth} 层</span>
                    <button
                      type="button"
                      onClick={() => setMaxDelegationDepth((d) => Math.min(4, d + 1))}
                      className="press grid size-8 place-items-center rounded-lg border border-line bg-canvas text-ink"
                      aria-label="增加最大深度"
                    >
                      +
                    </button>
                  </div>
                </div>
                <p className="mt-1.5 text-[11.5px] text-ink-muted">
                  无公开额度接口的第三方平台显式标注“不支持远程查询”，不虚构配额数字、不展示原始密钥。
                </p>
              </div>
            </div>
          )}

          {tab === 'onboarding' && (
            <div className="space-y-3">
              <p className="text-[12px] text-ink-secondary">
                参考 Denim #5907 外部授权流程：先选平台，再显式确认隐私与本地凭据边界，最后进入统一收件箱。
              </p>
              <div className="grid grid-cols-2 gap-2">
                {(['Dot', 'Grok', 'Muse', 'Gemini'] as const).map((plat) => (
                  <button
                    key={plat}
                    type="button"
                    onClick={() => {
                      setSelectedBindPlatform(plat)
                      setBindDone(false)
                    }}
                    className={cn(
                      'press flex min-h-[44px] items-center justify-between rounded-xl border px-3 text-[12.5px] font-medium',
                      selectedBindPlatform === plat
                        ? 'border-accent-500 bg-accent-50 text-accent-700'
                        : 'border-line bg-main text-ink hover:bg-hover'
                    )}
                  >
                    <span>{plat}</span>
                    <span className="text-[11px] text-ink-muted">
                      {plat === 'Gemini' ? 'API/OAuth' : '受权接入'}
                    </span>
                  </button>
                ))}
              </div>

              <label className="flex items-start gap-2 rounded-xl border border-line bg-canvas/70 p-3 text-[12px] text-ink-secondary">
                <input
                  type="checkbox"
                  checked={bindConsent}
                  onChange={(e) => setBindConsent(e.target.checked)}
                  className="mt-0.5 size-4 accent-[var(--color-accent-500)]"
                />
                <span>
                  已知晓隐私边界：账号凭据与浏览器 Cookie 保留在本地加密库，不默认上传云端或向其他 Bot 转发私聊历史。
                </span>
              </label>

              <button
                type="button"
                disabled={!bindConsent}
                onClick={() => {
                  setBindDone(true)
                  onNotify(`已完成 ${selectedBindPlatform} 模拟账号绑定（原型演示，未连接真实服务）`)
                }}
                className="press inline-flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-xl bg-accent-500 px-4 text-[13px] font-medium text-white hover:bg-accent-600 disabled:opacity-40"
              >
                <ShieldCheck className="size-4" aria-hidden />
                {bindDone ? `${selectedBindPlatform} 已完成模拟绑定` : `绑定 ${selectedBindPlatform}（原型演示）`}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
