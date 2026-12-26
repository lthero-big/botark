import {
  AlertCircle,
  CheckCircle2,
  Circle,
  ExternalLink,
  FileCode2,
  FileText,
  FlaskConical,
  Layers
} from 'lucide-react'
import { cn } from '@/lib/cn'
import type { MulticaTaskProgress } from '../types'

interface MulticaProgressCardProps {
  task: MulticaTaskProgress
  onResolveBlocker?: () => void
  onOpenDeepLink: (url: string, issueKey: string) => void
}

const STATUS_STYLE: Record<
  MulticaTaskProgress['status'],
  { label: string; cls: string }
> = {
  in_progress: { label: 'Multica 执行中', cls: 'bg-accent-50 text-accent-700' },
  in_review: { label: '待人类验收 (In Review)', cls: 'bg-status-attention/15 text-status-attention-ink' },
  blocked: { label: '存在阻塞', cls: 'bg-status-error/12 text-status-error-ink' },
  done: { label: '已完成', cls: 'bg-status-online/12 text-status-online-ink' }
}

export function MulticaProgressCard({
  task,
  onResolveBlocker,
  onOpenDeepLink
}: MulticaProgressCardProps) {
  const doneCount = task.milestones.filter((m) => m.done).length
  const totalCount = Math.max(1, task.milestones.length)
  const pct = Math.round((doneCount / totalCount) * 100)
  const badge = STATUS_STYLE[task.status]

  return (
    <div
      data-testid={`multica-card-${task.issueKey}`}
      className="mt-2 overflow-hidden rounded-xl border border-line-strong bg-main shadow-soft"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-canvas/80 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11.5px]">
          <Layers className="size-3.5 shrink-0 text-accent-600" aria-hidden />
          <span className="font-mono font-semibold text-ink">{task.issueKey}</span>
          <span className="text-ink-muted">· {task.projectName}</span>
          <span className="rounded bg-sunken px-1.5 py-0.5 text-[10px] text-ink-muted">
            决策稿 v{task.sourceDecisionVersion}
          </span>
        </div>
        <span className={cn('rounded-full px-2 py-0.5 text-[10.5px] font-medium', badge.cls)}>
          {badge.label}
        </span>
      </div>

      <div className="space-y-2.5 p-3 text-[12px]">
        <div>
          <p className="font-semibold text-ink">{task.title}</p>
          <p className="mt-0.5 text-[11px] text-ink-muted">{task.authoritativeUpdatedAt}</p>
        </div>

        {/* Milestone progress */}
        <div>
          <div className="flex items-center justify-between text-[11px] text-ink-secondary">
            <span>权威里程碑</span>
            <span className="font-mono tabular-nums">
              {doneCount}/{totalCount} ({pct}%)
            </span>
          </div>
          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-sunken">
            <div
              className="h-full rounded-full bg-accent-500 transition-[width] duration-300"
              style={{ width: `${pct}%` }}
            />
          </div>
          <ul className="mt-2 space-y-1">
            {task.milestones.map((m) => (
              <li key={m.id} className="flex items-start gap-1.5 text-[11.5px]">
                {m.done ? (
                  <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-status-online-ink" aria-hidden />
                ) : (
                  <Circle className="mt-0.5 size-3.5 shrink-0 text-ink-faint" aria-hidden />
                )}
                <span className={m.done ? 'text-ink-muted line-through' : 'text-ink'}>
                  {m.label}
                </span>
              </li>
            ))}
          </ul>
        </div>

        {/* Blocker needing human decision */}
        {task.blocker && (
          <div
            className={cn(
              'rounded-lg border p-2.5 text-[11.5px]',
              task.blocker.resolved
                ? 'border-status-online/30 bg-status-online/10 text-status-online-ink'
                : 'border-status-attention/40 bg-status-attention/10 text-status-attention-ink'
            )}
          >
            <div className="flex items-start gap-1.5">
              {task.blocker.resolved ? (
                <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              ) : (
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              )}
              <div className="min-w-0 flex-1">
                <p className="font-semibold">
                  {task.blocker.resolved ? '已确认阻塞决策' : '需人类决策的阻塞'}
                </p>
                <p className="mt-0.5">{task.blocker.summary}</p>
              </div>
            </div>
            {!task.blocker.resolved && onResolveBlocker && (
              <button
                type="button"
                onClick={onResolveBlocker}
                className="press mt-2 inline-flex min-h-[34px] items-center rounded-lg bg-ink px-3 text-[11.5px] font-medium text-main"
              >
                {task.blocker.actionLabel}
              </button>
            )}
          </div>
        )}

        {/* Artifacts chips */}
        <div className="flex flex-wrap gap-1.5">
          {task.artifacts.map((art) => {
            const Icon =
              art.kind === 'pr' ? FileCode2 : art.kind === 'test' ? FlaskConical : FileText
            return (
              <span
                key={art.id}
                className="inline-flex items-center gap-1 rounded-lg border border-line bg-canvas px-2 py-1 text-[11px] text-ink-secondary"
              >
                <Icon className="size-3 text-ink-muted" aria-hidden />
                <span className="font-medium text-ink">{art.label}</span>
                <span className="text-ink-muted">· {art.meta}</span>
              </span>
            )
          })}
        </div>

        <p className="text-[11.5px] leading-relaxed text-ink-secondary">{task.resultSummary}</p>

        <div className="flex items-center justify-between gap-2 border-t border-line pt-2">
          <span className="text-[10.5px] text-ink-muted">
            执行调度由 Multica 负责 · BotArk 仅回传高价值状态
          </span>
          <button
            type="button"
            onClick={() => onOpenDeepLink(task.deepLinkUrl, task.issueKey)}
            className="press inline-flex min-h-[32px] shrink-0 items-center gap-1 rounded-lg border border-line bg-canvas px-2.5 text-[11.5px] font-medium text-accent-600 hover:bg-accent-50"
          >
            前往 Multica
            <ExternalLink className="size-3" aria-hidden />
          </button>
        </div>
      </div>
    </div>
  )
}
