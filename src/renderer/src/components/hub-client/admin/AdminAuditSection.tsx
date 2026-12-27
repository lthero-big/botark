import { useCallback, useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, RefreshCw, Shield } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import {
  defaultHubAdminClient,
  extractAuthErrorFromUnknown,
  type HubAdminApiClient,
  type HubAdminAuditResponse,
  type HubAuditCategory,
  type HubAuthErrorDescriptor
} from '@/services/hubAdminClient'
import type { HubAuthParams } from '@/services/hubClient'
import { AuthErrorNotice, AuthStatusPill } from '../auth'

export interface AdminAuditSectionProps {
  readonly auth: HubAuthParams
  readonly pageSize?: number
  readonly client?: Pick<HubAdminApiClient, 'fetchAdminAuditEvents'>
}

const CATEGORIES: ReadonlyArray<{ readonly id: HubAuditCategory; readonly label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'auth', label: '登录认证' },
  { id: 'oauth', label: 'OAuth' },
  { id: 'invite', label: '邀请' },
  { id: 'admin', label: '账号治理' },
  { id: 'revocation', label: '撤权与下线' }
]

function formatAuditTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '-'
  try {
    return new Date(ms).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
  } catch {
    return String(ms)
  }
}

export function AdminAuditSection({
  auth,
  pageSize = 10,
  client = defaultHubAdminClient
}: AdminAuditSectionProps) {
  const [category, setCategory] = useState<HubAuditCategory>('all')
  const [offset, setOffset] = useState(0)
  const [loading, setLoading] = useState(true)
  const [data, setData] = useState<HubAdminAuditResponse | null>(null)
  const [error, setError] = useState<HubAuthErrorDescriptor | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await client.fetchAdminAuditEvents(auth, {
        limit: pageSize,
        offset,
        category
      })
      setData(res)
    } catch (caught) {
      setError(extractAuthErrorFromUnknown(caught))
    } finally {
      setLoading(false)
    }
  }, [auth, category, client, offset, pageSize])

  useEffect(() => {
    void load()
  }, [load])

  const events = data?.events ?? []
  const total = data?.total ?? 0
  const hasPrev = offset > 0
  const hasNext = Boolean(data?.hasMore)
  const pageStart = total === 0 ? 0 : offset + 1
  const pageEnd = Math.min(total, offset + events.length)

  return (
    <div className="space-y-3.5" data-testid="admin-audit-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[14px] font-semibold text-ink">安全审计日志</h3>
          <p className="mt-0.5 text-[11.5px] text-ink-muted">
            记录登录成败、OAuth 拒绝、邀请签发与撤销、角色启停及全设备强制下线（已脱敏，不含任何密钥或明文令牌）。
          </p>
        </div>
        <Button size="sm" variant="secondary" disabled={loading} onClick={() => void load()}>
          <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} aria-hidden />
          刷新
        </Button>
      </div>

      {/* Category Filter Strip */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5" role="tablist" aria-label="审计事件分类">
        {CATEGORIES.map((item) => {
          const active = category === item.id
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`audit-filter-${item.id}`}
              onClick={() => {
                setCategory(item.id)
                setOffset(0)
              }}
              className={cn(
                'press h-7 shrink-0 rounded-full px-3 text-[11.5px] font-medium transition-colors',
                active
                  ? 'bg-ink text-main'
                  : 'border border-line bg-main text-ink-secondary hover:bg-hover hover:text-ink'
              )}
            >
              {item.label}
            </button>
          )
        })}
      </div>

      {error && <AuthErrorNotice error={error} testId="admin-audit-error" />}

      <section className="overflow-hidden rounded-2xl border border-line bg-main shadow-soft">
        {loading && events.length === 0 ? (
          <p className="px-4 py-6 text-center text-[12px] text-ink-muted">正在加载安全审计事件…</p>
        ) : events.length === 0 ? (
          <div className="flex flex-col items-center gap-1.5 px-4 py-8 text-center">
            <Shield className="size-5 text-ink-faint" aria-hidden />
            <p className="text-[12.5px] text-ink-muted">当前筛选下暂无审计记录</p>
          </div>
        ) : (
          <ul className="divide-y divide-line" role="list" data-testid="admin-audit-list">
            {events.map((evt) => {
              const outcomeTone =
                evt.outcome === 'success'
                  ? 'good'
                  : evt.outcome === 'denied'
                    ? 'warn'
                    : 'error'
              const outcomeLabel =
                evt.outcome === 'success'
                  ? '成功'
                  : evt.outcome === 'denied'
                    ? '已拦截'
                    : '异常'
              return (
                <li
                  key={evt.eventId}
                  data-testid={`admin-audit-row-${evt.eventId}`}
                  className="space-y-1 px-4 py-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <AuthStatusPill tone={outcomeTone}>{outcomeLabel}</AuthStatusPill>
                      <code className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[11px] text-ink">
                        {evt.action}
                      </code>
                      {evt.reasonCode && (
                        <code className="rounded bg-status-attention/10 px-1.5 py-0.5 font-mono text-[10.5px] text-status-attention-ink">
                          {evt.reasonCode}
                        </code>
                      )}
                    </div>
                    <time className="text-[11px] tabular-nums text-ink-muted">
                      {formatAuditTime(evt.occurredAtMs)}
                    </time>
                  </div>
                  <p className="text-[12.5px] text-ink">{evt.summary}</p>
                  {(evt.actorLabel || evt.targetLabel) && (
                    <p className="text-[11px] text-ink-muted">
                      {evt.actorLabel ? `操作者：${evt.actorLabel}` : ''}
                      {evt.actorLabel && evt.targetLabel ? ' · ' : ''}
                      {evt.targetLabel ? `目标：${evt.targetLabel}` : ''}
                    </p>
                  )}
                </li>
              )
            })}
          </ul>
        )}

        {/* Pagination Footer */}
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-canvas/60 px-4 py-2.5 text-[11.5px] text-ink-muted">
          <span className="tabular-nums" data-testid="admin-audit-page-info">
            显示 {pageStart}–{pageEnd} / 共 {total} 条
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              disabled={!hasPrev || loading}
              data-testid="admin-audit-prev-btn"
              onClick={() => setOffset((v) => Math.max(0, v - pageSize))}
            >
              <ChevronLeft className="size-3.5" aria-hidden />
              上一页
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={!hasNext || loading}
              data-testid="admin-audit-next-btn"
              onClick={() => setOffset((v) => v + pageSize)}
            >
              下一页
              <ChevronRight className="size-3.5" aria-hidden />
            </Button>
          </div>
        </footer>
      </section>
    </div>
  )
}
