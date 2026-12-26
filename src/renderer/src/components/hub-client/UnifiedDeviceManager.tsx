import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Archive,
  ChevronLeft,
  ChevronRight,
  LogOut,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  ShieldOff,
  Smartphone
} from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import {
  archiveHubAuthDevice,
  archiveRevokedHubAuthDevices,
  fetchHubAuthDevices,
  HubClientError,
  normalizeManagedDeviceStatus,
  revokeHubAuthDevice,
  type HubAuthDevicesQuery,
  type HubAuthDevicesResponse,
  type HubAuthParams,
  type HubManagedDevice,
  type HubManagedDeviceCounts,
  type HubManagedDeviceStatus
} from '@/services/hubClient'
import { useHubConnectionStore } from '@/store/hubConnectionStore'

export type DeviceStatusFilter = 'all' | HubManagedDeviceStatus

export interface UnifiedDeviceManagerProps {
  /** Page size per request (defaults to 25; never truncates to 6). */
  readonly pageSize?: number
  /** Optional explicit Hub auth override for standalone / test rendering outside Zustand. */
  readonly authOverride?: HubAuthParams | null
  /** Optional server identity header override when using `authOverride`. */
  readonly serverLabelOverride?: {
    readonly displayName: string
    readonly endpointUrl: string
    readonly hubId?: string | null
  } | null
  /** Optional callback invoked when the user clicks "退出登录" on the current device. */
  readonly onLogoutCurrent?: () => void | Promise<void>
  readonly compact?: boolean
  readonly className?: string
}

const FILTER_TABS: ReadonlyArray<{ readonly id: DeviceStatusFilter; readonly label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'current', label: '当前' },
  { id: 'online', label: '在线' },
  { id: 'offline', label: '离线' },
  { id: 'revoked', label: '已撤销' }
]

const EMPTY_COUNTS: HubManagedDeviceCounts = {
  all: 0,
  current: 0,
  online: 0,
  offline: 0,
  revoked: 0,
  archived: 0
}

function formatRelativeTime(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '未知'
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000))
  if (diffSec < 60) return `${diffSec}s 前`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m 前`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h 前`
  return `${Math.floor(diffHr / 24)}d 前`
}

function statusDisplayLabel(status: HubManagedDeviceStatus, archived?: boolean): string {
  if (archived) return '已归档'
  switch (status) {
    case 'current':
      return '当前会话'
    case 'online':
      return '在线'
    case 'offline':
      return '离线'
    case 'revoked':
      return '已撤销'
  }
}

/**
 * Single authoritative Server Identity + 22+ Authorized Device Lifecycle Manager (RHEA-658).
 *
 * Mountable in <= 5 lines inside Settings or Hub Ops Drawer:
 *   `<UnifiedDeviceManager />`
 *
 * Design guarantees:
 * - Zero `.slice(0, 6)` truncation: full pagination, search, and server-side status filtering.
 * - Safe remote revocation: current device cannot be kicked via remote revoke (routes to logout).
 * - Audit-preserving archive: hides revoked records from the regular list while keeping 100% of
 *   security audit entries and offering an explicit `includeArchived` toggle for traceability.
 * - `unslop-ui` restraint: quiet neutral text for normal states; semantic badges ONLY on revoked/error states.
 */
export function UnifiedDeviceManager({
  pageSize: initialPageSize = 25,
  authOverride,
  serverLabelOverride,
  onLogoutCurrent,
  compact = false,
  className
}: UnifiedDeviceManagerProps) {
  const activeProfile = useHubConnectionStore((s) => s.getActiveProfile())
  const activeSession = useHubConnectionStore((s) => s.getActiveSession())
  const logoutCurrentUser = useHubConnectionStore((s) => s.logoutCurrentUser)
  const refreshAuthDirectory = useHubConnectionStore((s) => s.refreshAuthDirectory)

  const resolvedAuth: HubAuthParams | null = useMemo(() => {
    if (authOverride !== undefined) return authOverride
    if (!activeProfile || !activeSession) return null
    return {
      endpointUrl: activeProfile.endpointUrl,
      accessToken: activeSession.accessToken,
      clockOffsetMs: activeProfile.clockOffsetMs
    }
  }, [authOverride, activeProfile, activeSession])

  const serverLabel = useMemo(() => {
    if (serverLabelOverride) return serverLabelOverride
    if (!activeProfile) return null
    return {
      displayName: activeProfile.displayName,
      endpointUrl: activeProfile.endpointUrl,
      hubId: activeProfile.hubId
    }
  }, [serverLabelOverride, activeProfile])

  const [statusFilter, setStatusFilter] = useState<DeviceStatusFilter>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [includeArchived, setIncludeArchived] = useState(false)
  const [pageSize, setPageSize] = useState(Math.max(10, initialPageSize))
  const [pageIndex, setPageIndex] = useState(0)

  const [response, setResponse] = useState<HubAuthDevicesResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [busyDeviceId, setBusyDeviceId] = useState<string | null>(null)
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null)
  const [archivingAll, setArchivingAll] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'info' | 'error'; text: string } | null>(null)

  const loadDevices = useCallback(
    async (override?: Partial<HubAuthDevicesQuery>) => {
      if (!resolvedAuth) {
        setResponse(null)
        return
      }
      setLoading(true)
      try {
        const nextQuery: HubAuthDevicesQuery = {
          status: override?.status ?? statusFilter,
          q: override?.q ?? searchQuery,
          includeArchived: override?.includeArchived ?? includeArchived,
          limit: override?.limit ?? pageSize,
          offset: override?.offset ?? pageIndex * pageSize
        }
        const data = await fetchHubAuthDevices(resolvedAuth, nextQuery)
        setResponse(data)
        setFeedback((prev) => (prev?.kind === 'error' ? null : prev))
      } catch (err) {
        const text =
          err instanceof HubClientError ? err.friendlyMessage : '加载授权设备列表失败，请稍后重试。'
        setFeedback({ kind: 'error', text })
      } finally {
        setLoading(false)
      }
    },
    [resolvedAuth, statusFilter, searchQuery, includeArchived, pageSize, pageIndex]
  )

  useEffect(() => {
    void loadDevices()
  }, [loadDevices])

  const handleFilterChange = (next: DeviceStatusFilter) => {
    setStatusFilter(next)
    setPageIndex(0)
    setConfirmRevokeId(null)
  }

  const handleSearchChange = (value: string) => {
    setSearchQuery(value)
    setPageIndex(0)
  }

  const handleToggleArchived = () => {
    setIncludeArchived((prev) => !prev)
    setPageIndex(0)
  }

  const handleRemoteRevoke = async (device: HubManagedDevice) => {
    if (!resolvedAuth || busyDeviceId) return
    if (device.isCurrent) {
      setFeedback({
        kind: 'error',
        text: '不能通过远程设备踢出按钮撤销当前会话，请使用「退出登录」流程。'
      })
      return
    }
    setBusyDeviceId(device.deviceId)
    setFeedback(null)
    try {
      await revokeHubAuthDevice(resolvedAuth, device.deviceId, { forbidSelf: true })
      setConfirmRevokeId(null)
      setFeedback({
        kind: 'info',
        text: `已安全撤销设备「${device.deviceName}」，其活跃 WS 与令牌已立即失效。`
      })
      await loadDevices()
      if (!authOverride) void refreshAuthDirectory()
    } catch (err) {
      const text =
        err instanceof HubClientError ? err.friendlyMessage : '远程撤销设备失败，请重试。'
      setFeedback({ kind: 'error', text })
    } finally {
      setBusyDeviceId(null)
    }
  }

  const handleArchiveSingle = async (device: HubManagedDevice) => {
    if (!resolvedAuth || busyDeviceId) return
    setBusyDeviceId(device.deviceId)
    setFeedback(null)
    try {
      const res = await archiveHubAuthDevice(resolvedAuth, device.deviceId)
      setFeedback({
        kind: 'info',
        text: `已归档已撤销设备「${device.deviceName}」，安全审计日志保留 ${res.auditEntryCount} 条。`
      })
      await loadDevices()
      if (!authOverride) void refreshAuthDirectory()
    } catch (err) {
      const text =
        err instanceof HubClientError ? err.friendlyMessage : '归档设备记录失败。'
      setFeedback({ kind: 'error', text })
    } finally {
      setBusyDeviceId(null)
    }
  }

  const handleArchiveAllRevoked = async () => {
    if (!resolvedAuth || archivingAll) return
    setArchivingAll(true)
    setFeedback(null)
    try {
      const res = await archiveRevokedHubAuthDevices(resolvedAuth)
      setPageIndex(0)
      setFeedback({
        kind: 'info',
        text:
          res.archivedCount > 0
            ? `已归档 ${res.archivedCount} 条已撤销记录，安全审计日志保留 ${res.auditEntryCount} 条未删减。`
            : '当前没有可归档的已撤销记录。'
      })
      await loadDevices({ offset: 0 })
      if (!authOverride) void refreshAuthDirectory()
    } catch (err) {
      const text =
        err instanceof HubClientError ? err.friendlyMessage : '清理已撤销记录失败。'
      setFeedback({ kind: 'error', text })
    } finally {
      setArchivingAll(false)
    }
  }

  const handleLogout = async () => {
    if (onLogoutCurrent) {
      await onLogoutCurrent()
      return
    }
    await logoutCurrentUser()
  }

  const counts = response?.counts ?? EMPTY_COUNTS
  const devices = response?.devices ?? []
  const totalCount = response?.totalCount ?? 0
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize))
  const currentPage = Math.min(pageIndex + 1, totalPages)
  const unarchivedRevokedCount = includeArchived
    ? Math.max(0, counts.revoked - counts.archived)
    : counts.revoked

  if (!resolvedAuth) {
    return (
      <section
        data-testid="unified-device-manager"
        className={cn(
          'rounded-xl border border-line bg-surface p-4 text-[12.5px] text-ink-secondary',
          className
        )}
      >
        <div className="flex items-center gap-2 font-medium text-ink">
          <Smartphone className="size-4 text-ink-muted" aria-hidden />
          <span>授权设备管理</span>
        </div>
        <p className="mt-1.5 text-[12px] text-ink-muted">
          尚未登录中央服务器，连接并登录后可在此查看、筛选、远程撤权与归档全部授权设备。
        </p>
      </section>
    )
  }

  return (
    <section
      data-testid="unified-device-manager"
      className={cn(
        'space-y-3 rounded-xl border border-line bg-surface p-4 text-[12.5px]',
        compact && 'p-3',
        className
      )}
    >
      {/* Single authoritative server identity + total device counter */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <Server className="size-4 shrink-0 text-ink-muted" aria-hidden />
            <h3 className="truncate text-[13.5px] font-medium text-ink">
              {serverLabel?.displayName || '中央服务器'}
            </h3>
            <span
              data-testid="udm-total-count"
              className="font-mono text-[11.5px] text-ink-muted tabular-nums"
            >
              共 {counts.all} 台设备
            </span>
          </div>
          {serverLabel && (
            <p className="truncate font-mono text-[11px] text-ink-muted">
              {serverLabel.endpointUrl}
              {serverLabel.hubId ? ` · ${serverLabel.hubId}` : ''}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={loading}
            data-testid="udm-refresh-btn"
            onClick={() => void loadDevices()}
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} aria-hidden />
            刷新
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={archivingAll || unarchivedRevokedCount === 0}
            data-testid="udm-archive-revoked-btn"
            onClick={() => void handleArchiveAllRevoked()}
          >
            <Archive className="size-3.5" aria-hidden />
            清理已撤销记录（保留审计）
          </Button>
        </div>
      </div>

      {/* Search + Status filter tabs + Archived toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative min-w-[200px] flex-1">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-muted"
            aria-hidden
          />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => handleSearchChange(e.target.value)}
            placeholder="搜索设备名称、ID 或平台"
            aria-label="搜索授权设备"
            data-testid="udm-search-input"
            className="h-8 w-full rounded-lg border border-line bg-canvas pl-8 pr-3 text-[12px] text-ink outline-none focus:border-accent-500"
          />
        </div>

        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-ink-secondary select-none">
          <input
            type="checkbox"
            checked={includeArchived}
            onChange={handleToggleArchived}
            data-testid="udm-include-archived-toggle"
            className="size-3.5 rounded border-line accent-accent-600"
          />
          <span className="tabular-nums">显示已归档（{counts.archived}）</span>
        </label>
      </div>

      <div
        role="tablist"
        aria-label="设备状态筛选"
        className="flex flex-wrap items-center gap-1.5"
        data-testid="udm-filter-tabs"
      >
        {FILTER_TABS.map((tab) => {
          const count = counts[tab.id]
          const active = statusFilter === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`udm-filter-${tab.id}`}
              onClick={() => handleFilterChange(tab.id)}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] transition-colors tabular-nums',
                active
                  ? 'border-line-strong bg-hover font-medium text-ink'
                  : 'border-transparent bg-transparent text-ink-secondary hover:bg-hover/60 hover:text-ink'
              )}
            >
              <span>{tab.label}</span>
              <span className="font-mono text-[11px] text-ink-muted">{count}</span>
            </button>
          )
        })}
      </div>

      {feedback && (
        <div
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          data-testid="udm-feedback"
          className={cn(
            'rounded-lg border px-3 py-2 text-[12px]',
            feedback.kind === 'error'
              ? 'border-status-error/30 bg-status-error/8 text-status-error-ink'
              : 'border-line bg-canvas text-ink-secondary'
          )}
        >
          {feedback.text}
        </div>
      )}

      {/* Full paginated device list (ZERO `.slice(0, 6)` truncation) */}
      <div className="max-h-[420px] overflow-y-auto rounded-lg border border-line bg-canvas/50">
        {devices.length === 0 ? (
          <div
            data-testid="udm-empty"
            className="px-4 py-6 text-center text-[12px] text-ink-muted"
          >
            {loading ? '正在加载设备列表…' : '当前筛选条件下没有匹配的授权设备'}
          </div>
        ) : (
          <ul className="divide-y divide-line" data-testid="udm-device-list">
            {devices.map((dev) => {
              const st = normalizeManagedDeviceStatus(dev)
              const isRevoked = st === 'revoked'
              const isConfirming = confirmRevokeId === dev.deviceId
              const isBusy = busyDeviceId === dev.deviceId
              return (
                <li
                  key={dev.deviceId}
                  data-testid={`udm-device-row-${dev.deviceId}`}
                  data-device-status={st}
                  data-device-archived={dev.archived ? 'true' : 'false'}
                  className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5 transition-colors hover:bg-hover/40"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-medium text-ink">{dev.deviceName}</span>
                      <span className="font-mono text-[11px] text-ink-muted">{dev.platform}</span>

                      {/* unslop-ui: normal states use quiet neutral text; semantic badge ONLY for revoked/archived */}
                      {isRevoked ? (
                        <span
                          className={cn(
                            'rounded-md px-1.5 py-0.5 text-[11px] font-medium',
                            dev.archived
                              ? 'bg-sunken text-ink-muted'
                              : 'bg-status-error/10 text-status-error-ink'
                          )}
                        >
                          {statusDisplayLabel(st, dev.archived)}
                        </span>
                      ) : (
                        <span className="text-[11.5px] text-ink-secondary">
                          {statusDisplayLabel(st)}
                          {dev.hasActiveWs ? ' · WS 实时' : ''}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-3 font-mono text-[10.5px] text-ink-muted tabular-nums">
                      <span className="truncate">{dev.deviceId}</span>
                      <span>活跃 {formatRelativeTime(dev.lastSeenAtMs)}</span>
                      {dev.tokenStatus === 'access_expired' && !isRevoked && (
                        <span>令牌待刷新</span>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {dev.isCurrent ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        data-testid={`udm-logout-current-${dev.deviceId}`}
                        onClick={() => void handleLogout()}
                      >
                        <LogOut className="size-3.5" aria-hidden />
                        退出登录
                      </Button>
                    ) : !isRevoked ? (
                      isConfirming ? (
                        <>
                          <Button
                            size="sm"
                            variant="danger-confirm"
                            disabled={isBusy}
                            data-testid={`udm-confirm-revoke-${dev.deviceId}`}
                            onClick={() => void handleRemoteRevoke(dev)}
                          >
                            确认撤权
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={isBusy}
                            onClick={() => setConfirmRevokeId(null)}
                          >
                            取消
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={isBusy}
                          data-testid={`udm-revoke-btn-${dev.deviceId}`}
                          onClick={() => setConfirmRevokeId(dev.deviceId)}
                        >
                          <ShieldOff className="size-3.5" aria-hidden />
                          安全撤权
                        </Button>
                      )
                    ) : !dev.archived ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={isBusy}
                        data-testid={`udm-archive-btn-${dev.deviceId}`}
                        onClick={() => void handleArchiveSingle(dev)}
                      >
                        <Archive className="size-3.5" aria-hidden />
                        归档
                      </Button>
                    ) : (
                      <span className="text-[11px] text-ink-muted">已归档留审</span>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {/* Pagination & immutable audit trail footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11.5px] text-ink-muted tabular-nums">
        <span className="inline-flex items-center gap-1.5" data-testid="udm-audit-footer">
          <ShieldCheck className="size-3.5 shrink-0" aria-hidden />
          显示 {devices.length} / {totalCount} 台 · 安全审计留存 {response?.auditEntryCount ?? 0} 条
        </span>

        <div className="flex items-center gap-2">
          <label className="inline-flex items-center gap-1">
            <span>每页</span>
            <select
              value={pageSize}
              onChange={(e) => {
                setPageSize(Number(e.target.value))
                setPageIndex(0)
              }}
              data-testid="udm-page-size-select"
              className="h-7 rounded-md border border-line bg-canvas px-1.5 text-[11.5px] text-ink outline-none"
            >
              <option value={10}>10</option>
              <option value={25}>25</option>
              <option value={50}>50</option>
            </select>
          </label>

          <Button
            size="sm"
            variant="secondary"
            disabled={pageIndex <= 0 || loading}
            data-testid="udm-prev-page-btn"
            onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
          >
            <ChevronLeft className="size-3.5" aria-hidden />
            上一页
          </Button>
          <span data-testid="udm-page-indicator" className="font-mono text-[11px] text-ink-secondary">
            {currentPage} / {totalPages}
          </span>
          <Button
            size="sm"
            variant="secondary"
            disabled={!response?.hasMore || loading}
            data-testid="udm-next-page-btn"
            onClick={() => setPageIndex((p) => p + 1)}
          >
            下一页
            <ChevronRight className="size-3.5" aria-hidden />
          </Button>
        </div>
      </div>
    </section>
  )
}
