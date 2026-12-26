import { useState, type FormEvent } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  KeyRound,
  Link2,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  Server,
  ShieldCheck,
  ShieldOff,
  Trash2,
  Wifi,
  WifiOff
} from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import {
  makeHubScopeKey,
  useHubConnectionStore,
  type HubServerProfile
} from '@/store/hubConnectionStore'

export interface ServerConnectionPanelProps {
  readonly compact?: boolean
  readonly onConnected?: () => void
  readonly className?: string
}

function formatClockOffset(offsetMs: number): string {
  const abs = Math.abs(Math.round(offsetMs))
  if (abs < 200) return '已校准 (<0.2s)'
  const sign = offsetMs >= 0 ? '+' : '-'
  return `${sign}${(abs / 1000).toFixed(1)}s 已自动校准`
}

function formatExpiryCountdown(expiresAtMs: number, clockOffsetMs: number): string {
  if (!Number.isFinite(expiresAtMs)) return '短期有效'
  const remainingSec = Math.max(0, Math.round((expiresAtMs - (Date.now() + clockOffsetMs)) / 1000))
  const mins = Math.floor(remainingSec / 60)
  const secs = remainingSec % 60
  return `${mins}分${secs < 10 ? '0' : ''}${secs}秒`
}

function statusBadgeMeta(state: HubServerProfile['connectionState']): {
  label: string
  cls: string
} {
  switch (state) {
    case 'connected':
      return {
        label: '已连接',
        cls: 'bg-status-online/12 text-status-online-ink'
      }
    case 'probing':
      return {
        label: '探测中…',
        cls: 'bg-accent-50 text-accent-700'
      }
    case 'offline':
      return {
        label: '已离线',
        cls: 'bg-status-attention/15 text-status-attention-ink'
      }
    case 'revoked':
      return {
        label: '已撤权',
        cls: 'bg-status-error/12 text-status-error-ink'
      }
    case 'error':
      return {
        label: '连接异常',
        cls: 'bg-status-error/12 text-status-error-ink'
      }
    default:
      return {
        label: '待配对',
        cls: 'bg-sunken text-ink-secondary'
      }
  }
}

export function ServerConnectionPanel({
  compact = false,
  onConnected,
  className
}: ServerConnectionPanelProps) {
  const profiles = useHubConnectionStore((s) => s.profiles)
  const activeProfileId = useHubConnectionStore((s) => s.activeProfileId)
  const activeAccountId = useHubConnectionStore((s) => s.activeAccountId)
  const scopedData = useHubConnectionStore((s) => s.scopedData)
  const wsStatus = useHubConnectionStore((s) => s.wsStatus)
  const pendingSwitch = useHubConnectionStore((s) => s.pendingSwitch)

  const addOrUpdateProfile = useHubConnectionStore((s) => s.addOrUpdateProfile)
  const removeProfile = useHubConnectionStore((s) => s.removeProfile)
  const probeProfile = useHubConnectionStore((s) => s.probeProfile)
  const pairWithServer = useHubConnectionStore((s) => s.pairWithServer)
  const requestSwitchTarget = useHubConnectionStore((s) => s.requestSwitchTarget)
  const confirmPendingSwitch = useHubConnectionStore((s) => s.confirmPendingSwitch)
  const cancelPendingSwitch = useHubConnectionStore((s) => s.cancelPendingSwitch)
  const disconnectActive = useHubConnectionStore((s) => s.disconnectActive)
  const reconnectActive = useHubConnectionStore((s) => s.reconnectActive)
  const refreshActiveToken = useHubConnectionStore((s) => s.refreshActiveToken)
  const revokeCurrentDevice = useHubConnectionStore((s) => s.revokeCurrentDevice)

  const [editingId, setEditingId] = useState<string | null>(null)
  const [displayName, setDisplayName] = useState('')
  const [endpointUrl, setEndpointUrl] = useState('http://127.0.0.1:18741')
  const [formError, setFormError] = useState<string | null>(null)
  const [busyProfileId, setBusyProfileId] = useState<string | null>(null)

  const [pairingProfileId, setPairingProfileId] = useState<string | null>(null)
  const [pairingToken, setPairingToken] = useState('')
  const [deviceName, setDeviceName] = useState('BotArk Web 浏览器')
  const [pairingError, setPairingError] = useState<string | null>(null)
  const [pairingBusy, setPairingBusy] = useState(false)

  const handleSaveAndProbe = async (e: FormEvent) => {
    e.preventDefault()
    setFormError(null)
    const saved = addOrUpdateProfile({
      id: editingId ?? undefined,
      displayName: displayName.trim() || endpointUrl.trim(),
      endpointUrl
    })
    if (!saved.ok) {
      setFormError(saved.error)
      return
    }
    setEditingId(null)
    setDisplayName('')
    setBusyProfileId(saved.profileId)
    const probed = await probeProfile(saved.profileId)
    setBusyProfileId(null)
    if (probed.ok) {
      setPairingProfileId(saved.profileId)
      setPairingError(null)
    } else {
      setFormError(probed.error)
    }
  }

  const handleStartEdit = (profile: HubServerProfile) => {
    setEditingId(profile.id)
    setDisplayName(profile.displayName)
    setEndpointUrl(profile.endpointUrl)
    setFormError(null)
  }

  const handleCompletePairing = async (e: FormEvent, profileId: string) => {
    e.preventDefault()
    if (!pairingToken.trim()) {
      setPairingError('请输入服务器签发的一次性配对码（hubpair_...）')
      return
    }
    setPairingBusy(true)
    setPairingError(null)
    const res = await pairWithServer(profileId, {
      pairingToken: pairingToken.trim(),
      deviceName: deviceName.trim() || 'BotArk Web 浏览器'
    })
    setPairingBusy(false)
    if (!res.ok) {
      setPairingError(res.error)
      return
    }
    setPairingToken('')
    setPairingProfileId(null)
    onConnected?.()
  }

  return (
    <div className={cn('space-y-5', className)} data-testid="server-connection-panel">
      {/* Unsynced outbox switch confirmation banner */}
      {pendingSwitch && (
        <div
          role="alertdialog"
          aria-label="切换服务器未同步确认"
          data-testid="unsynced-switch-confirm"
          className="rounded-2xl border border-status-attention/40 bg-status-attention/10 p-4"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-attention-ink" aria-hidden />
            <div className="min-w-0 flex-1 space-y-2">
              <p className="text-[13px] font-semibold text-ink">
                当前服务器有 {pendingSwitch.unsyncedCount} 条未同步的离线待发消息
              </p>
              <p className="text-[12px] leading-relaxed text-ink-secondary">
                正在从 <strong>{pendingSwitch.fromLabel}</strong> 切换至{' '}
                <strong>{pendingSwitch.toLabel}</strong>。BotArk 严格执行按{' '}
                <code className="rounded bg-main px-1 py-0.5 font-mono text-[11px]">
                  (hubId, accountId)
                </code>{' '}
                分桶隔离策略：未发消息将安全留在原服务器队列中，绝不会自动迁移或泄漏到新服务器。
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  size="sm"
                  data-testid="confirm-switch-server"
                  onClick={() => {
                    void confirmPendingSwitch().then(() => onConnected?.())
                  }}
                >
                  确认切换（保留原队列）
                </Button>
                <Button size="sm" variant="secondary" onClick={cancelPendingSwitch}>
                  取消切换
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Add / Edit Server Form */}
      <form
        onSubmit={(e) => void handleSaveAndProbe(e)}
        className="rounded-2xl border border-line bg-surface p-4 shadow-soft"
        data-testid="add-server-form"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="grid size-8 place-items-center rounded-xl bg-accent-50 text-accent-600">
              <Server className="size-4" aria-hidden />
            </span>
            <div>
              <h2 className="text-[14px] font-semibold text-ink">
                {editingId ? '编辑服务器配置' : '连接服务器'}
              </h2>
              <p className="text-[11.5px] text-ink-muted">
                直连独立 Hub API（本机回环 http://127.0.0.1:* 或受信 https:// TLS 1.3）
              </p>
            </div>
          </div>
          {editingId && (
            <button
              type="button"
              onClick={() => {
                setEditingId(null)
                setDisplayName('')
                setEndpointUrl('http://127.0.0.1:18741')
              }}
              className="text-[12px] text-ink-muted hover:text-ink"
            >
              取消编辑
            </button>
          )}
        </div>

        <div className={cn('mt-3.5 grid gap-3', compact ? 'grid-cols-1' : 'sm:grid-cols-2')}>
          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-ink-secondary">服务器名称</span>
            <input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="例如：工作服务器 Hub A"
              data-testid="server-name-input"
              className="h-10 w-full rounded-xl border border-line bg-main px-3 text-[13px] text-ink placeholder:text-ink-faint focus:border-accent-500"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-ink-secondary">服务器地址</span>
            <input
              type="url"
              required
              value={endpointUrl}
              onChange={(e) => setEndpointUrl(e.target.value)}
              placeholder="http://127.0.0.1:18741"
              data-testid="server-url-input"
              className="h-10 w-full rounded-xl border border-line bg-main px-3 font-mono text-[12.5px] text-ink placeholder:text-ink-faint focus:border-accent-500"
            />
          </label>
        </div>

        {formError && (
          <p
            role="alert"
            data-testid="server-form-error"
            className="mt-2.5 rounded-xl border border-status-error/25 bg-status-error/8 px-3 py-2 text-[12px] text-status-error-ink"
          >
            {formError}
          </p>
        )}

        <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11.5px] text-ink-muted">
            <ShieldCheck className="size-3.5 text-status-online-ink" aria-hidden />
            短期令牌 + 时钟偏移自动校准 · 绝不上传本地密钥或 Cookie
          </span>
          <Button type="submit" size="sm" data-testid="save-and-probe-server-btn">
            <Plus className="size-3.5" aria-hidden />
            {editingId ? '更新并测试连接' : '保存并测试连接'}
          </Button>
        </div>
      </form>

      {/* Saved Servers List */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-[13px] font-semibold text-ink">
            已配置服务器（{profiles.length}）
          </h3>
          <span className="text-[11.5px] text-ink-muted">
            每个服务器与账号按 (hubId, accountId) 严格独立存储
          </span>
        </div>

        {profiles.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-line-strong bg-canvas/60 px-5 py-8 text-center">
            <Server className="mx-auto size-7 text-ink-faint" aria-hidden />
            <p className="mt-2 text-[13.5px] font-medium text-ink">尚未连接任何服务器</p>
            <p className="mt-1 text-[12px] text-ink-muted">
              在上方填写你的 BotArk 独立服务器地址并测试连接，然后使用一次性配对码完成授权。
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {profiles.map((profile) => {
              const isActiveProfile = profile.id === activeProfileId
              const badge = statusBadgeMeta(profile.connectionState)
              const isPairingOpen = pairingProfileId === profile.id
              const isProbing = busyProfileId === profile.id || profile.connectionState === 'probing'

              return (
                <article
                  key={profile.id}
                  data-testid={`server-card-${profile.hubId ?? profile.id}`}
                  className={cn(
                    'rounded-2xl border bg-main p-4 shadow-soft transition-colors',
                    isActiveProfile ? 'border-accent-400 ring-1 ring-accent-200' : 'border-line'
                  )}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h4 className="truncate text-[14px] font-semibold text-ink">
                          {profile.displayName}
                        </h4>
                        <span
                          className={cn(
                            'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                            badge.cls
                          )}
                        >
                          {profile.connectionState === 'connected' ? (
                            <Wifi className="size-3" aria-hidden />
                          ) : (
                            <WifiOff className="size-3" aria-hidden />
                          )}
                          {badge.label}
                        </span>
                        {isActiveProfile && (
                          <span className="rounded-full bg-ink px-2 py-0.5 text-[10.5px] font-medium text-main">
                            当前活跃
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 truncate font-mono text-[12px] text-ink-secondary">
                        {profile.endpointUrl}
                      </p>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={isProbing}
                        data-testid={`probe-server-${profile.hubId ?? profile.id}`}
                        onClick={() => {
                          setBusyProfileId(profile.id)
                          void probeProfile(profile.id).finally(() => setBusyProfileId(null))
                        }}
                      >
                        <RefreshCw className={cn('size-3.5', isProbing && 'animate-spin')} aria-hidden />
                        测连
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        data-testid={`open-pair-server-${profile.hubId ?? profile.id}`}
                        onClick={() => {
                          setPairingProfileId(isPairingOpen ? null : profile.id)
                          setPairingError(null)
                        }}
                      >
                        <KeyRound className="size-3.5" aria-hidden />
                        配对账号
                      </Button>
                      <button
                        type="button"
                        aria-label="编辑服务器"
                        onClick={() => handleStartEdit(profile)}
                        className="press-icon grid size-8 place-items-center rounded-lg border border-line text-ink-secondary hover:bg-hover hover:text-ink"
                      >
                        <Pencil className="size-3.5" aria-hidden />
                      </button>
                      <button
                        type="button"
                        aria-label="删除本机服务器配置"
                        data-testid={`delete-server-${profile.hubId ?? profile.id}`}
                        onClick={() => removeProfile(profile.id)}
                        className="press-icon grid size-8 place-items-center rounded-lg border border-line text-ink-secondary hover:border-status-error/40 hover:bg-status-error/8 hover:text-status-error-ink"
                      >
                        <Trash2 className="size-3.5" aria-hidden />
                      </button>
                    </div>
                  </div>

                  {/* Health & Handshake Metadata */}
                  {profile.hubId && (
                    <div className="mt-3 grid grid-cols-2 gap-2 rounded-xl bg-sunken px-3 py-2 text-[11.5px] sm:grid-cols-4">
                      <div>
                        <span className="block text-[10.5px] text-ink-muted">Hub 标识</span>
                        <span className="font-mono font-medium text-ink">{profile.hubId}</span>
                      </div>
                      <div>
                        <span className="block text-[10.5px] text-ink-muted">协议 / 延迟</span>
                        <span className="font-medium text-ink tabular-nums">
                          {profile.protocolVersion ?? '-'} · {profile.latencyMs ?? '-'}ms
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10.5px] text-ink-muted">版本兼容</span>
                        <span
                          className={cn(
                            'inline-flex items-center gap-1 font-medium',
                            profile.compatibility?.compatible !== false
                              ? 'text-status-online-ink'
                              : 'text-status-attention-ink'
                          )}
                        >
                          <CheckCircle2 className="size-3" aria-hidden />
                          {profile.compatibility?.mode === 'full'
                            ? `兼容 (>=${profile.minClientVersion})`
                            : profile.compatibility?.mode ?? `>=${profile.minClientVersion}`}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10.5px] text-ink-muted">时钟偏移校准</span>
                        <span className="inline-flex items-center gap-1 font-medium text-ink">
                          <Clock3 className="size-3 text-ink-muted" aria-hidden />
                          {formatClockOffset(profile.clockOffsetMs)}
                        </span>
                      </div>
                    </div>
                  )}

                  {profile.lastError && (
                    <p
                      role="alert"
                      className="mt-2.5 rounded-xl border border-status-error/20 bg-status-error/8 px-3 py-2 text-[12px] text-status-error-ink"
                    >
                      {profile.lastError}
                    </p>
                  )}

                  {/* Inline One-Time Pairing Form */}
                  {isPairingOpen && (
                    <form
                      onSubmit={(e) => void handleCompletePairing(e, profile.id)}
                      data-testid={`pair-form-${profile.hubId ?? profile.id}`}
                      className="mt-3 space-y-2.5 rounded-xl border border-accent-200 bg-accent-50/60 p-3"
                    >
                      <div className="flex items-center gap-1.5 text-[12px] font-semibold text-accent-700">
                        <Link2 className="size-3.5" aria-hidden />
                        一次性配对码授权（POST /api/hub/v1/pairing/complete）
                      </div>
                      <div className="grid gap-2 sm:grid-cols-2">
                        <input
                          type="text"
                          value={pairingToken}
                          onChange={(e) => setPairingToken(e.target.value)}
                          placeholder="粘贴一次性配对码（hubpair_...）"
                          data-testid="pairing-token-input"
                          className="h-9 rounded-lg border border-line bg-main px-2.5 font-mono text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
                        />
                        <input
                          type="text"
                          value={deviceName}
                          onChange={(e) => setDeviceName(e.target.value)}
                          placeholder="设备名称（如 Chrome Web）"
                          data-testid="pairing-device-name-input"
                          className="h-9 rounded-lg border border-line bg-main px-2.5 text-[12.5px] text-ink placeholder:text-ink-faint focus:border-accent-500"
                        />
                      </div>
                      {pairingError && (
                        <p role="alert" className="text-[12px] text-status-error-ink">
                          {pairingError}
                        </p>
                      )}
                      <div className="flex items-center justify-end gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => setPairingProfileId(null)}
                        >
                          取消
                        </Button>
                        <Button
                          type="submit"
                          size="sm"
                          disabled={pairingBusy}
                          data-testid="submit-pairing-btn"
                        >
                          <PlugZap className="size-3.5" aria-hidden />
                          {pairingBusy ? '配对中…' : '完成配对并连接'}
                        </Button>
                      </div>
                    </form>
                  )}

                  {/* Paired Accounts under this Server */}
                  {profile.accounts.length > 0 && (
                    <div className="mt-3 space-y-2 border-t border-line pt-3">
                      <p className="text-[11.5px] font-medium text-ink-muted">
                        已配对账号（按 ({profile.hubId ?? profile.id}, accountId) 隔离）：
                      </p>
                      {profile.accounts.map((acc) => {
                        const isCurrent = isActiveProfile && activeAccountId === acc.accountId
                        const scopeKey = profile.hubId
                          ? makeHubScopeKey(profile.hubId, acc.accountId)
                          : null
                        const outboxCount = scopeKey
                          ? (scopedData[scopeKey]?.offlineOutbox.length ?? 0)
                          : 0

                        return (
                          <div
                            key={acc.accountId}
                            data-testid={`paired-account-${profile.hubId ?? profile.id}-${acc.accountId}`}
                            className={cn(
                              'flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2',
                              isCurrent
                                ? 'border-accent-300 bg-accent-50/50'
                                : 'border-line bg-canvas/50'
                            )}
                          >
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-semibold text-ink">
                                <span>账号：{acc.accountId}</span>
                                <span className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[10.5px] font-normal text-ink-secondary">
                                  {acc.deviceId.slice(0, 14)}…
                                </span>
                                {isCurrent && (
                                  <span className="rounded-full bg-status-online/15 px-2 py-0.5 text-[10.5px] font-medium text-status-online-ink">
                                    WS: {wsStatus === 'connected' ? '实时在线' : wsStatus}
                                  </span>
                                )}
                                {outboxCount > 0 && (
                                  <span className="rounded-full bg-status-attention/15 px-2 py-0.5 text-[10.5px] font-medium text-status-attention-ink">
                                    离线待发 {outboxCount}
                                  </span>
                                )}
                              </div>
                              <p className="mt-0.5 text-[11px] text-ink-muted">
                                设备「{acc.deviceName}」· 短期令牌剩余{' '}
                                {formatExpiryCountdown(acc.accessExpiresAtMs, profile.clockOffsetMs)}
                              </p>
                            </div>

                            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                              {!isCurrent ? (
                                <Button
                                  size="sm"
                                  data-testid={`switch-to-${profile.hubId ?? profile.id}-${acc.accountId}`}
                                  onClick={() => {
                                    const switched = requestSwitchTarget(profile.id, acc.accountId)
                                    if (switched) onConnected?.()
                                  }}
                                >
                                  切换使用
                                </Button>
                              ) : (
                                <>
                                  {profile.connectionState === 'offline' ? (
                                    <Button
                                      size="sm"
                                      data-testid="reconnect-active-server-btn"
                                      onClick={() => void reconnectActive()}
                                    >
                                      重连并补发
                                    </Button>
                                  ) : (
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      data-testid="disconnect-active-server-btn"
                                      onClick={disconnectActive}
                                    >
                                      断开
                                    </Button>
                                  )}
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    data-testid="refresh-token-btn"
                                    onClick={() => void refreshActiveToken()}
                                  >
                                    刷新令牌
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    data-testid="revoke-current-device-btn"
                                    className="text-status-error-ink hover:border-status-error/40 hover:bg-status-error/10"
                                    onClick={() => void revokeCurrentDevice()}
                                  >
                                    <ShieldOff className="size-3.5" aria-hidden />
                                    撤权清退
                                  </Button>
                                </>
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
