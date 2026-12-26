import { useCallback, useMemo, useState } from 'react'
import {
  AlertCircle,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock3,
  ExternalLink,
  GitCompareArrows,
  Loader2,
  MessageSquarePlus,
  RotateCw,
  ShieldAlert,
  Square,
  TimerOff,
  XCircle
} from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import type {
  DelegationMode,
  DelegationStatus,
  DelegationTargetResult,
  DelegationTrace
} from './types'

export interface DelegationTraceCardProps {
  trace: DelegationTrace
  defaultExpandedTargetIds?: readonly string[]
  onCancel?: (requestId: string, targetBotId?: string) => void
  onRetry?: (requestId: string, targetBotId?: string) => void
  onFollowUp?: (requestId: string, targetBotId?: string) => void
  onApprove?: (requestId: string, targetBotId?: string) => void
  onReject?: (requestId: string, targetBotId?: string) => void
  onOpenTraceConversation?: (traceConversationId: string, targetBotId: string) => void
  className?: string
}

const MODE_LABEL: Record<DelegationMode, string> = {
  sync: '同步委派',
  async: '异步委派',
  parallel_compare: '多 Bot 并行比较'
}

export interface DelegationStatusPresentation {
  status: DelegationStatus
  label: string
  pill: string
  dot: string
  cancellable: boolean
  retryable: boolean
  followUpAllowed: boolean
  awaitingApproval: boolean
}

/**
 * Lossless 1:1 presentation mapping for all 9 canonical `DelegationStatus`
 * values shared with `src/shared/hub/types.ts`.
 */
export const DELEGATION_STATUS_META: Readonly<Record<DelegationStatus, DelegationStatusPresentation>> = {
  queued: {
    status: 'queued',
    label: '排队中',
    pill: 'bg-sunken text-ink-secondary',
    dot: 'bg-ink-muted',
    cancellable: true,
    retryable: false,
    followUpAllowed: false,
    awaitingApproval: false
  },
  pending_approval: {
    status: 'pending_approval',
    label: '待审批',
    pill: 'bg-status-attention/12 text-status-attention-ink',
    dot: 'bg-status-attention',
    cancellable: true,
    retryable: false,
    followUpAllowed: false,
    awaitingApproval: true
  },
  running: {
    status: 'running',
    label: '运行中',
    pill: 'bg-status-busy/12 text-status-busy-ink',
    dot: 'bg-status-busy',
    cancellable: true,
    retryable: false,
    followUpAllowed: false,
    awaitingApproval: false
  },
  partial: {
    status: 'partial',
    label: '部分成功',
    pill: 'bg-status-attention/12 text-status-attention-ink',
    dot: 'bg-status-attention',
    cancellable: false,
    retryable: true,
    followUpAllowed: true,
    awaitingApproval: false
  },
  completed: {
    status: 'completed',
    label: '已完成',
    pill: 'bg-status-online/10 text-status-online-ink',
    dot: 'bg-status-online',
    cancellable: false,
    retryable: false,
    followUpAllowed: true,
    awaitingApproval: false
  },
  failed: {
    status: 'failed',
    label: '失败',
    pill: 'bg-status-error/10 text-status-error-ink',
    dot: 'bg-status-error',
    cancellable: false,
    retryable: true,
    followUpAllowed: false,
    awaitingApproval: false
  },
  timed_out: {
    status: 'timed_out',
    label: '已超时',
    pill: 'bg-status-error/10 text-status-error-ink',
    dot: 'bg-status-error',
    cancellable: false,
    retryable: true,
    followUpAllowed: false,
    awaitingApproval: false
  },
  blocked: {
    status: 'blocked',
    label: '已阻断',
    pill: 'bg-status-error/10 text-status-error-ink',
    dot: 'bg-status-error',
    cancellable: false,
    retryable: false,
    followUpAllowed: false,
    awaitingApproval: false
  },
  cancelled: {
    status: 'cancelled',
    label: '已取消',
    pill: 'bg-sunken text-status-offline-ink',
    dot: 'bg-status-offline',
    cancellable: false,
    retryable: true,
    followUpAllowed: false,
    awaitingApproval: false
  }
}

export function describeDelegationStatus(status: DelegationStatus): DelegationStatusPresentation {
  return DELEGATION_STATUS_META[status]
}

function StatusIcon({ status }: { status: DelegationStatus }) {
  const cls = 'size-3 shrink-0'
  switch (status) {
    case 'queued':
      return <Clock3 className={cls} aria-hidden />
    case 'running':
      return <Loader2 className={cn(cls, 'animate-spin')} aria-hidden />
    case 'completed':
      return <CheckCircle2 className={cls} aria-hidden />
    case 'pending_approval':
      return <ShieldAlert className={cls} aria-hidden />
    case 'failed':
      return <AlertCircle className={cls} aria-hidden />
    case 'timed_out':
      return <TimerOff className={cls} aria-hidden />
    case 'blocked':
      return <Ban className={cls} aria-hidden />
    case 'cancelled':
      return <XCircle className={cls} aria-hidden />
    case 'partial':
      return <GitCompareArrows className={cls} aria-hidden />
  }
}

function formatLatency(ms?: number): string | null {
  if (ms === undefined || !Number.isFinite(ms)) return null
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function TargetPanel({
  requestId,
  target,
  expanded,
  onToggleExpand,
  onCancel,
  onRetry,
  onFollowUp,
  onApprove,
  onReject,
  onOpenTraceConversation
}: {
  requestId: string
  target: DelegationTargetResult
  expanded: boolean
  onToggleExpand: (targetBotId: string) => void
  onCancel?: (requestId: string, targetBotId?: string) => void
  onRetry?: (requestId: string, targetBotId?: string) => void
  onFollowUp?: (requestId: string, targetBotId?: string) => void
  onApprove?: (requestId: string, targetBotId?: string) => void
  onReject?: (requestId: string, targetBotId?: string) => void
  onOpenTraceConversation?: (traceConversationId: string, targetBotId: string) => void
}) {
  const meta = describeDelegationStatus(target.status)
  const latency = formatLatency(target.latencyMs)
  const rawId = `delegation-raw-${requestId}-${target.targetBotId}`

  return (
    <article
      data-testid={`delegation-target-${target.targetBotId}`}
      className="flex flex-col gap-2 rounded-xl border border-line bg-main p-3"
    >
      {/* Explicit Provenance Header — never impersonates target bot inline */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-ink-muted">来源归属</span>
            <h4 className="truncate text-[13px] font-semibold text-ink">{target.targetBotName}</h4>
            <span
              data-testid={`delegation-target-status-${target.targetBotId}`}
              className={cn(
                'inline-flex h-5 items-center gap-1 rounded-full px-2 text-[11px] font-medium',
                meta.pill
              )}
            >
              <StatusIcon status={target.status} />
              {meta.label}
            </span>
          </div>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-ink-secondary">
            <span>{target.platformName}</span>
            <span aria-hidden className="text-ink-faint">·</span>
            <span className="font-mono text-[10.5px]">
              {target.accountLabel} ({target.accountHandle})
            </span>
            {target.model && (
              <>
                <span aria-hidden className="text-ink-faint">·</span>
                <span className="font-mono text-[10.5px] text-ink-muted">{target.model}</span>
              </>
            )}
            {latency && (
              <>
                <span aria-hidden className="text-ink-faint">·</span>
                <span className="text-ink-muted tabular-nums">{latency}</span>
              </>
            )}
          </p>
        </div>

        {target.traceConversationId && onOpenTraceConversation && (
          <button
            type="button"
            data-testid={`delegation-open-trace-${target.targetBotId}`}
            onClick={() => onOpenTraceConversation(target.traceConversationId!, target.targetBotId)}
            className="press inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] text-accent-700 hover:bg-accent-50"
          >
            独立会话
            <ExternalLink className="size-3" aria-hidden />
          </button>
        )}
      </div>

      {/* Approval Confirmation Gate */}
      {meta.awaitingApproval && target.approvalContext && (
        <div
          role="region"
          aria-label={`${target.targetBotName} 委派审批`}
          data-testid={`delegation-approval-${target.targetBotId}`}
          className="rounded-xl border border-status-attention/30 bg-status-attention/10 p-2.5 text-[12px]"
        >
          <div className="flex items-start gap-2">
            <ShieldAlert className="mt-0.5 size-4 shrink-0 text-status-attention-ink" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="font-medium text-status-attention-ink">{target.approvalContext.reason}</p>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-secondary">
                {target.approvalContext.isNewRecipient && (
                  <span className="rounded-full bg-surface px-2 py-0.5 font-medium text-status-attention-ink">
                    首次向该接收方委派
                  </span>
                )}
                {target.approvalContext.hasSensitiveContext && (
                  <span className="rounded-full bg-status-error/10 px-2 py-0.5 font-medium text-status-error-ink">
                    含敏感上下文
                  </span>
                )}
                <span className="tabular-nums">
                  将发送 {target.approvalContext.sharedChars} 字符
                </span>
                {target.approvalContext.excludedPrivateCount !== undefined && (
                  <span className="tabular-nums">
                    · 已隔离 {target.approvalContext.excludedPrivateCount} 条私密历史
                  </span>
                )}
              </div>
              <p className="mt-1.5 rounded-lg bg-surface/80 px-2.5 py-1.5 text-[11.5px] leading-4 text-ink-secondary">
                {target.approvalContext.sharedSummary}
              </p>
              <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
                {onReject && (
                  <Button
                    size="sm"
                    variant="ghost"
                    data-testid={`delegation-reject-${target.targetBotId}`}
                    onClick={() => onReject(requestId, target.targetBotId)}
                    className="h-7 px-2.5 text-[11.5px]"
                  >
                    拒绝
                  </Button>
                )}
                {onApprove && (
                  <Button
                    size="sm"
                    variant="primary"
                    data-testid={`delegation-approve-${target.targetBotId}`}
                    onClick={() => onApprove(requestId, target.targetBotId)}
                    className="h-7 px-3 text-[11.5px]"
                  >
                    批准本次发送
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Target Error / Block / Timeout Detail */}
      {target.error && (
        <p
          role="alert"
          data-testid={`delegation-target-error-${target.targetBotId}`}
          className="rounded-lg border border-status-error/25 bg-status-error/5 px-2.5 py-1.5 text-[12px] text-status-error-ink"
        >
          {target.error}
        </p>
      )}

      {/* Concise Summary */}
      {target.summary && (
        <p className="text-[12.5px] leading-5 text-ink">{target.summary}</p>
      )}

      {/* Collapsible Verbatim Raw Reply */}
      {target.rawReply && (
        <div>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={rawId}
            data-testid={`delegation-toggle-raw-${target.targetBotId}`}
            onClick={() => onToggleExpand(target.targetBotId)}
            className="press inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-[11.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
          >
            {expanded ? (
              <ChevronDown className="size-3.5" aria-hidden />
            ) : (
              <ChevronRight className="size-3.5" aria-hidden />
            )}
            {expanded ? '收起原始回复' : '展开原始回复'}
          </button>

          {expanded && (
            <div
              id={rawId}
              data-testid={`delegation-raw-reply-${target.targetBotId}`}
              className="mt-1.5 rounded-xl border border-line bg-sunken px-3 py-2"
            >
              <p className="mb-1 text-[10.5px] font-medium text-ink-muted">
                来自 {target.targetBotName}（{target.accountHandle}）的独立会话原始回复
                {target.traceConversationId ? ` · ${target.traceConversationId}` : ''}
              </p>
              <pre className="max-h-60 overflow-auto font-sans text-[12px] leading-5 whitespace-pre-wrap text-ink-secondary">
                {target.rawReply}
              </pre>
            </div>
          )}
        </div>
      )}

      {/* Per-target Action Row */}
      <div className="flex flex-wrap items-center justify-end gap-1.5 pt-0.5">
        {meta.cancellable && onCancel && (
          <Button
            size="sm"
            variant="ghost"
            data-testid={`delegation-cancel-${target.targetBotId}`}
            onClick={() => onCancel(requestId, target.targetBotId)}
            className="h-6 px-2.5 text-[11px]"
          >
            <Square className="size-3" aria-hidden />
            取消
          </Button>
        )}
        {meta.retryable && onRetry && (
          <Button
            size="sm"
            variant="secondary"
            data-testid={`delegation-retry-${target.targetBotId}`}
            onClick={() => onRetry(requestId, target.targetBotId)}
            className="h-6 px-2.5 text-[11px]"
          >
            <RotateCw className="size-3" aria-hidden />
            重试
          </Button>
        )}
        {meta.followUpAllowed && onFollowUp && (
          <Button
            size="sm"
            variant="secondary"
            data-testid={`delegation-followup-${target.targetBotId}`}
            onClick={() => onFollowUp(requestId, target.targetBotId)}
            className="h-6 px-2.5 text-[11px]"
          >
            <MessageSquarePlus className="size-3" aria-hidden />
            追问
          </Button>
        )}
      </div>
    </article>
  )
}

/**
 * Message-stream card tracking single or multi-bot parallel cross-bot
 * delegations across all 9 canonical `DelegationStatus` states with strict
 * source attribution, approval gates, collapsible raw replies, and
 * cancel/retry/follow-up callbacks.
 */
export function DelegationTraceCard({
  trace,
  defaultExpandedTargetIds = [],
  onCancel,
  onRetry,
  onFollowUp,
  onApprove,
  onReject,
  onOpenTraceConversation,
  className
}: DelegationTraceCardProps) {
  const [expandedTargets, setExpandedTargets] = useState<ReadonlySet<string>>(
    () => new Set(defaultExpandedTargetIds)
  )
  const [selectedTargetId, setSelectedTargetId] = useState<string>('all')

  const toggleExpand = useCallback((targetBotId: string) => {
    setExpandedTargets((prev) => {
      const next = new Set(prev)
      if (next.has(targetBotId)) next.delete(targetBotId)
      else next.add(targetBotId)
      return next
    })
  }, [])

  const isMultiTarget = trace.targets.length > 1
  const statusMeta = describeDelegationStatus(trace.status)

  const completedCount = useMemo(
    () => trace.targets.filter((t) => t.status === 'completed').length,
    [trace.targets]
  )

  const visibleTargets = useMemo(() => {
    if (!isMultiTarget || selectedTargetId === 'all') return trace.targets
    return trace.targets.filter((t) => t.targetBotId === selectedTargetId)
  }, [isMultiTarget, selectedTargetId, trace.targets])

  return (
    <section
      role="region"
      aria-label={`跨 Bot 委派追踪 · ${trace.requestId}`}
      data-testid="delegation-trace-card"
      className={cn(
        'w-full max-w-[720px] rounded-2xl border border-line-strong bg-surface p-3.5 text-ink shadow-card',
        className
      )}
    >
      {/* Header */}
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 rounded-full bg-accent-50 px-2 py-0.5 text-[11px] font-medium text-accent-700">
              <GitCompareArrows className="size-3" aria-hidden />
              {MODE_LABEL[trace.mode]}
            </span>
            <span className="text-[12.5px] font-medium text-ink">
              由 {trace.initiatorBotName} 发起委派
            </span>
            <span
              aria-live="polite"
              data-testid="delegation-status-badge"
              className={cn(
                'inline-flex h-5 items-center gap-1 rounded-full px-2 text-[11px] font-medium',
                statusMeta.pill
              )}
            >
              <StatusIcon status={trace.status} />
              {statusMeta.label}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-muted">
            <span data-testid="delegation-request-id" className="font-mono">
              req: {trace.requestId}
            </span>
            {trace.targets.length > 0 && (
              <span className="tabular-nums">
                进度 {completedCount}/{trace.targets.length}
              </span>
            )}
            {trace.depth !== undefined && trace.maxDepth !== undefined && (
              <span className="tabular-nums">
                调用链深度 {trace.depth}/{trace.maxDepth}
              </span>
            )}
          </div>
        </div>
      </header>

      {/* Delegated Prompt */}
      <p
        data-testid="delegation-prompt"
        className="mt-2.5 rounded-xl bg-sunken/70 px-3 py-2 text-[12.5px] leading-5 text-ink-secondary"
      >
        {trace.prompt}
      </p>

      {/* Trace-level Error */}
      {trace.error && (
        <div
          role="alert"
          data-testid="delegation-error-banner"
          className="mt-2.5 flex items-start gap-2 rounded-xl border border-status-error/25 bg-status-error/5 px-3 py-2 text-[12px] text-status-error-ink"
        >
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p className="min-w-0 flex-1 leading-4">{trace.error}</p>
        </div>
      )}

      {/* Parallel Compare Filter Tabs */}
      {isMultiTarget && (
        <div
          role="tablist"
          aria-label="委派目标比较视图"
          className="mt-3 flex flex-wrap items-center gap-1 rounded-[11px] bg-hover p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={selectedTargetId === 'all'}
            data-testid="delegation-compare-all"
            onClick={() => setSelectedTargetId('all')}
            className={cn(
              'press h-7 rounded-[9px] px-2.5 text-[11.5px] font-medium transition-colors',
              selectedTargetId === 'all'
                ? 'bg-surface text-ink shadow-float'
                : 'text-ink-secondary hover:text-ink'
            )}
          >
            并行比较 ({trace.targets.length})
          </button>
          {trace.targets.map((target) => {
            const active = selectedTargetId === target.targetBotId
            const dot = describeDelegationStatus(target.status).dot
            return (
              <button
                key={target.targetBotId}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`delegation-compare-tab-${target.targetBotId}`}
                onClick={() => setSelectedTargetId(target.targetBotId)}
                className={cn(
                  'press inline-flex h-7 items-center gap-1.5 rounded-[9px] px-2.5 text-[11.5px] font-medium transition-colors',
                  active
                    ? 'bg-surface text-ink shadow-float'
                    : 'text-ink-secondary hover:text-ink'
                )}
              >
                <span aria-hidden className={cn('size-1.5 rounded-full', dot)} />
                {target.targetBotName}
              </button>
            )
          })}
        </div>
      )}

      {/* Targets Body */}
      {trace.targets.length === 0 ? (
        <p
          data-testid="delegation-empty-targets"
          className="mt-3 rounded-xl border border-dashed border-line-strong bg-sunken/40 px-3 py-4 text-center text-[12px] text-ink-muted"
        >
          暂无目标 Bot 执行记录。
        </p>
      ) : (
        <div
          className={cn(
            'mt-3 grid gap-2.5',
            isMultiTarget && selectedTargetId === 'all' ? 'grid-cols-1 md:grid-cols-2' : 'grid-cols-1'
          )}
        >
          {visibleTargets.map((target) => (
            <TargetPanel
              key={target.targetBotId}
              requestId={trace.requestId}
              target={target}
              expanded={expandedTargets.has(target.targetBotId)}
              onToggleExpand={toggleExpand}
              onCancel={onCancel}
              onRetry={onRetry}
              onFollowUp={onFollowUp}
              onApprove={onApprove}
              onReject={onReject}
              onOpenTraceConversation={onOpenTraceConversation}
            />
          ))}
        </div>
      )}

      {/* Footer Trace-level Actions */}
      <footer className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
        <span className="text-[11px] text-ink-muted">
          所有目标 Bot 均在隔离会话中执行，原始回复与主 Bot 总结严格区分。
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          {statusMeta.cancellable && onCancel && (
            <Button
              size="sm"
              variant="danger"
              data-testid="delegation-cancel-all"
              onClick={() => onCancel(trace.requestId)}
              className="h-7 px-2.5 text-[11.5px]"
            >
              <Square className="size-3" aria-hidden />
              取消委派
            </Button>
          )}
          {statusMeta.retryable && onRetry && (
            <Button
              size="sm"
              variant="secondary"
              data-testid="delegation-retry-all"
              onClick={() => onRetry(trace.requestId)}
              className="h-7 px-2.5 text-[11.5px]"
            >
              <RotateCw className="size-3" aria-hidden />
              {trace.status === 'partial' ? '重试失败项' : '重新委派'}
            </Button>
          )}
          {statusMeta.followUpAllowed && onFollowUp && (
            <Button
              size="sm"
              variant="primary"
              data-testid="delegation-followup-all"
              onClick={() => onFollowUp(trace.requestId)}
              className="h-7 px-3 text-[11.5px]"
            >
              <MessageSquarePlus className="size-3" aria-hidden />
              继续追问
            </Button>
          )}
        </div>
      </footer>
    </section>
  )
}
