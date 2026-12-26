import { useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CornerDownRight,
  Loader2,
  RotateCw,
  ShieldAlert,
  Sparkles,
  XCircle
} from 'lucide-react'
import { cn } from '@/lib/cn'
import type { DelegationRecord } from '../types'

interface DelegationCardProps {
  delegation: DelegationRecord
  onAction: (action: 'approve' | 'cancel' | 'retry' | 'followup') => void
}

const STATUS_META: Record<
  DelegationRecord['status'],
  { label: string; badgeClass: string }
> = {
  'pending-approval': {
    label: '待人类审批',
    badgeClass: 'bg-status-attention/15 text-status-attention-ink'
  },
  running: {
    label: '执行中',
    badgeClass: 'bg-accent-50 text-accent-700'
  },
  completed: {
    label: '已完成',
    badgeClass: 'bg-status-online/12 text-status-online-ink'
  },
  partial: {
    label: '部分成功',
    badgeClass: 'bg-status-attention/15 text-status-attention-ink'
  },
  failed: {
    label: '失败可重试',
    badgeClass: 'bg-status-error/12 text-status-error-ink'
  },
  cancelled: {
    label: '已取消',
    badgeClass: 'bg-sunken text-ink-muted'
  }
}

export function DelegationCard({ delegation, onAction }: DelegationCardProps) {
  const [selectedBotId, setSelectedBotId] = useState(delegation.targets[0]?.botId ?? '')
  const [expandedRaw, setExpandedRaw] = useState(false)

  const activeTarget =
    delegation.targets.find((t) => t.botId === selectedBotId) ?? delegation.targets[0]
  const meta = STATUS_META[delegation.status]

  return (
    <div
      data-testid={`delegation-card-${delegation.requestId}`}
      className="mt-2 overflow-hidden rounded-xl border border-line-strong bg-main shadow-soft"
    >
      {/* Header: strict source attribution, never spoofing target bot */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-canvas/70 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11.5px]">
          <Sparkles className="size-3.5 shrink-0 text-accent-600" aria-hidden />
          <span className="truncate font-semibold text-ink">
            跨 Bot 独立委派 · {delegation.originBotName} 发起
          </span>
          <span className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
            {delegation.requestId}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-[10.5px] tabular-nums text-ink-muted">
            深度 {delegation.depth}/{delegation.maxDepth}
          </span>
          <span className={cn('rounded-full px-2 py-0.5 text-[10.5px] font-medium', meta.badgeClass)}>
            {meta.label}
          </span>
        </div>
      </div>

      {/* Prompt & minimal context audit note */}
      <div className="space-y-2 p-3 text-[12px]">
        <div className="rounded-lg bg-canvas px-2.5 py-2">
          <p className="font-medium text-ink">委派问题：{delegation.prompt}</p>
          <p className="mt-1 text-[11px] text-ink-muted">{delegation.sharedContextNote}</p>
        </div>

        {/* Approval gate when new recipient or sensitive context */}
        {delegation.status === 'pending-approval' && (
          <div
            role="alert"
            className="rounded-lg border border-status-attention/40 bg-status-attention/10 p-2.5 text-[12px]"
          >
            <div className="flex items-start gap-2 text-status-attention-ink">
              <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
              <div>
                <p className="font-semibold">发送前需人工审批确认</p>
                <p className="mt-0.5 text-[11.5px]">{delegation.requiresApprovalReason}</p>
              </div>
            </div>
            <div className="mt-2.5 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => onAction('approve')}
                data-testid={`approve-delegation-${delegation.requestId}`}
                className="press inline-flex min-h-[36px] items-center gap-1 rounded-lg bg-accent-500 px-3 text-[12px] font-medium text-white hover:bg-accent-600"
              >
                <CheckCircle2 className="size-3.5" aria-hidden />
                批准发送（最小授权）
              </button>
              <button
                type="button"
                onClick={() => onAction('cancel')}
                className="press inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-line bg-main px-3 text-[12px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
              >
                <XCircle className="size-3.5" aria-hidden />
                拒绝并取消
              </button>
            </div>
          </div>
        )}

        {/* Parallel comparison target tabs (inspired by 21st.dev agent pipeline) */}
        {delegation.targets.length > 1 && (
          <div className="flex gap-1.5 overflow-x-auto pb-0.5" role="tablist" aria-label="并行委派目标对比">
            {delegation.targets.map((target) => {
              const active = target.botId === activeTarget?.botId
              return (
                <button
                  key={target.botId}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setSelectedBotId(target.botId)}
                  className={cn(
                    'press inline-flex min-h-[32px] shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-[11.5px] font-medium',
                    active
                      ? 'border-accent-500 bg-accent-50 text-accent-700'
                      : 'border-line bg-main text-ink-secondary hover:bg-hover'
                  )}
                >
                  <span>{target.botName}</span>
                  <span className="text-[10.5px] text-ink-muted">{target.accountHandle}</span>
                  {target.latencyMs && (
                    <span className="font-mono text-[10px] tabular-nums text-ink-muted">
                      {(target.latencyMs / 1000).toFixed(1)}s
                    </span>
                  )}
                </button>
              )
            })}
          </div>
        )}

        {/* Active target attributed summary + expandable raw response */}
        {activeTarget && (
          <div className="rounded-lg border border-line bg-main p-2.5">
            <div className="flex items-center justify-between gap-2 text-[11.5px]">
              <span className="flex items-center gap-1.5 font-medium text-ink">
                {activeTarget.status === 'running' ? (
                  <Loader2 className="size-3.5 animate-spin text-accent-600" aria-hidden />
                ) : activeTarget.status === 'failed' ? (
                  <AlertTriangle className="size-3.5 text-status-error-ink" aria-hidden />
                ) : activeTarget.status === 'cancelled' ? (
                  <XCircle className="size-3.5 text-ink-muted" aria-hidden />
                ) : (
                  <CheckCircle2 className="size-3.5 text-status-online-ink" aria-hidden />
                )}
                来源：{activeTarget.botName}（{activeTarget.accountHandle}）
              </span>
              {activeTarget.latencyMs && (
                <span className="font-mono text-[10.5px] tabular-nums text-ink-muted">
                  {activeTarget.latencyMs}ms
                </span>
              )}
            </div>

            <p className="mt-1.5 leading-relaxed text-ink-secondary">{activeTarget.summary}</p>
            {activeTarget.errorReason && (
              <p className="mt-1 text-[11px] font-medium text-status-error-ink">
                失败原因：{activeTarget.errorReason}
              </p>
            )}

            <button
              type="button"
              onClick={() => setExpandedRaw((v) => !v)}
              aria-expanded={expandedRaw}
              className="mt-2 inline-flex items-center gap-1 text-[11.5px] font-medium text-accent-600 hover:underline"
            >
              {expandedRaw ? (
                <>
                  <ChevronUp className="size-3.5" aria-hidden />
                  收起目标 Bot 原始回复
                </>
              ) : (
                <>
                  <ChevronDown className="size-3.5" aria-hidden />
                  展开目标 Bot 原始回复（不可伪造归属）
                </>
              )}
            </button>

            {expandedRaw && (
              <div className="mt-2 rounded-lg border border-line bg-canvas p-2.5 font-mono text-[11px] leading-relaxed text-ink-secondary">
                {activeTarget.rawReply}
              </div>
            )}
          </div>
        )}

        {/* Action row: follow-up, retry, cancel */}
        {delegation.status !== 'pending-approval' && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <button
              type="button"
              onClick={() => onAction('followup')}
              className="press inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-line bg-main px-2.5 text-[11.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
            >
              <CornerDownRight className="size-3.5" aria-hidden />
              引用并继续追问
            </button>
            {(delegation.status === 'failed' || delegation.status === 'cancelled') && (
              <button
                type="button"
                onClick={() => onAction('retry')}
                className="press inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-line bg-main px-2.5 text-[11.5px] font-medium text-accent-600 hover:bg-accent-50"
              >
                <RotateCw className="size-3.5" aria-hidden />
                按原 ID 幂等重试
              </button>
            )}
            {delegation.status === 'completed' && (
              <button
                type="button"
                onClick={() => onAction('cancel')}
                className="press inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-line bg-main px-2.5 text-[11.5px] font-medium text-ink-muted hover:bg-hover hover:text-ink"
              >
                <XCircle className="size-3.5" aria-hidden />
                中止后续跟进
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
