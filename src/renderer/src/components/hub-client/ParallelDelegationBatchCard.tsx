import { useState } from 'react'
import {
  AlertCircle,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  MonitorOff,
  RotateCcw,
  ShieldAlert,
  X
} from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import {
  ABNORMAL_PARALLEL_TASK_STATUSES,
  formatInlineCollaborationSummary,
  RETRYABLE_PARALLEL_TASK_STATUSES,
  type ParallelDelegationBatchSnapshot,
  type ParallelDelegationTaskSnapshot,
  type ParallelDelegationTaskStatus
} from '@shared/botDelegation/parallelBatch'
import { HubBotAvatar } from '@/components/unified-bot/HubBotAvatar'
import { CollapsibleSection } from '@/components/ui/CollapsibleSection'
import { cn } from '@/lib/cn'
import { isKnownPlatformId } from '@/lib/platformCapabilities'
import {
  makeParallelTaskKey,
  selectBatchesForConversation,
  selectBatchesForMessage,
  selectUnboundBatchesForConversation,
  useParallelDelegationStore,
  type ParallelDelegationActionHandlers
} from '@/store/parallelDelegationStore'

export interface ParallelDelegationBatchCardProps {
  readonly batch: ParallelDelegationBatchSnapshot
  /**
   * - `'inline'` (default): Quiet single-line status embedded inside the relevant message
   *   (e.g. `正在咨询 Gemini、Muse` / `已咨询 Gemini、Muse · 查看详情`). Keeps normal chat area maximal.
   * - `'inspector'`: Detailed multi-target trace view for the collapsible right sidebar or workbench.
   */
  readonly variant?: 'inline' | 'inspector'
  readonly onRetryTask?: ParallelDelegationActionHandlers['onRetryTask']
  readonly onCancelTask?: ParallelDelegationActionHandlers['onCancelTask']
  readonly onCancelBatch?: ParallelDelegationActionHandlers['onCancelBatch']
  readonly onOpenInspector?: (batchId: string) => void
  readonly className?: string
}

function formatLatency(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1_000) return `${Math.round(ms)}ms`
  return `${(ms / 1_000).toFixed(1)}s`
}

function taskStatusLabel(status: ParallelDelegationTaskStatus): string {
  switch (status) {
    case 'queued':
      return '排队中'
    case 'running':
      return '咨询中'
    case 'completed':
      return '已完成'
    case 'timeout':
      return '超时'
    case 'node_offline':
      return '节点离线'
    case 'approval_required':
      return '待审批'
    case 'cancelled':
      return '已取消'
    case 'failed':
      return '失败'
  }
}

/**
 * Unslop-UI status discipline:
 * - Normal states (`queued`, `running`, `completed`) use calm monochrome neutral text (zero colored badges).
 * - Colored badges are strictly reserved for abnormal / risk states (`timeout`, `failed`, `node_offline`,
 *   `approval_required`, `cancelled`).
 */
function TaskStatusIndicator({ status }: { readonly status: ParallelDelegationTaskStatus }) {
  const label = taskStatusLabel(status)
  const isAbnormal = ABNORMAL_PARALLEL_TASK_STATUSES.has(status)

  if (!isAbnormal) {
    return (
      <span
        data-status={status}
        data-status-tone="neutral"
        className="inline-flex items-center gap-1.5 text-[11px] font-medium text-ink-muted"
      >
        <span
          className={cn(
            'size-1.5 rounded-full',
            status === 'running' ? 'bg-ink-secondary' : 'bg-ink-faint'
          )}
          aria-hidden
        />
        {label}
      </span>
    )
  }

  const toneClass =
    status === 'approval_required' || status === 'node_offline' || status === 'timeout'
      ? 'bg-status-attention/14 text-status-attention-ink'
      : status === 'cancelled'
        ? 'bg-sunken text-ink-secondary'
        : 'bg-status-error/14 text-status-error-ink'

  const Icon =
    status === 'node_offline'
      ? MonitorOff
      : status === 'approval_required'
        ? ShieldAlert
        : status === 'timeout'
          ? Clock
          : AlertCircle

  return (
    <span
      data-status={status}
      data-status-tone="abnormal"
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium',
        toneClass
      )}
    >
      <Icon className="size-3 shrink-0" aria-hidden />
      {label}
    </span>
  )
}

function TaskDetailRow({
  batchId,
  task,
  compact,
  onRetryTask,
  onCancelTask
}: {
  readonly batchId: string
  readonly task: ParallelDelegationTaskSnapshot
  readonly compact: boolean
  readonly onRetryTask?: ParallelDelegationActionHandlers['onRetryTask']
  readonly onCancelTask?: ParallelDelegationActionHandlers['onCancelTask']
}) {
  const [replyOpen, setReplyOpen] = useState(false)
  const taskKey = makeParallelTaskKey(batchId, task.taskId)
  const busyKind = useParallelDelegationStore((s) => s.taskBusyByKey[taskKey])
  const actionError = useParallelDelegationStore((s) => s.taskActionErrorByKey[taskKey])
  const retryTaskAction = useParallelDelegationStore((s) => s.retryTask)
  const cancelTaskAction = useParallelDelegationStore((s) => s.cancelTask)

  const canRetry =
    RETRYABLE_PARALLEL_TASK_STATUSES.has(task.status) &&
    task.retryable &&
    task.attempts <= task.maxRetries
  const canCancel =
    task.status === 'queued' || task.status === 'running' || task.status === 'approval_required'
  const latency = formatLatency(task.latencyMs)

  return (
    <div
      data-testid={`parallel-task-row-${task.taskId}`}
      data-task-status={task.status}
      className={cn(
        'border-t border-line/70 first:border-t-0',
        compact ? 'py-2' : 'py-2.5'
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[12px] font-medium text-ink">
            {task.targetDisplayName}
          </span>
          <span className="truncate text-[11px] text-ink-faint">
            {task.targetAccountAlias}
          </span>
          {!compact && (
            <span className="text-[10.5px] text-ink-faint">
              · {task.targetProviderId}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {latency && (
            <span className="text-[10.5px] tabular-nums text-ink-faint">{latency}</span>
          )}
          {!compact && task.attempts > 1 && (
            <span className="text-[10.5px] tabular-nums text-ink-faint">
              第 {task.attempts} 次
            </span>
          )}
          <TaskStatusIndicator status={task.status} />
        </div>
      </div>

      {/* Abnormal / Risk Reason Notice */}
      {task.status === 'approval_required' && (
        <p className="mt-1 text-[11px] text-status-attention-ink">
          需要人工审批后才能继续{task.approvalId ? `（审批单 ${task.approvalId}）` : ''}。
        </p>
      )}
      {task.status === 'node_offline' && (
        <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-status-attention-ink">
          <span>本机执行节点当前离线，本地凭据未上传至服务器。</span>
          {task.nativeWebUrl && (
            <a
              href={task.nativeWebUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-0.5 underline underline-offset-2 hover:opacity-80"
            >
              打开原生网页
              <ExternalLink className="size-2.5" aria-hidden />
            </a>
          )}
        </div>
      )}
      {(task.status === 'timeout' || task.status === 'failed') && task.errorMessage && (
        <p className="mt-1 text-[11px] text-ink-muted">{task.errorMessage}</p>
      )}
      {actionError && (
        <p className="mt-1 text-[11px] text-status-error-ink">{actionError}</p>
      )}

      {/* Actions & Expandable Source-Attributed Reply */}
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        {task.rawResponse && (
          <button
            type="button"
            data-testid={`parallel-task-toggle-reply-${task.taskId}`}
            onClick={() => setReplyOpen((v) => !v)}
            className="inline-flex items-center gap-1 text-[11px] text-ink-secondary hover:text-ink"
          >
            {replyOpen ? (
              <ChevronDown className="size-3" aria-hidden />
            ) : (
              <ChevronRight className="size-3" aria-hidden />
            )}
            {replyOpen ? '收起原回复' : '查看原回复'}
          </button>
        )}

        {canRetry && (
          <button
            type="button"
            data-testid={`parallel-task-retry-${task.taskId}`}
            disabled={Boolean(busyKind)}
            onClick={() => {
              void retryTaskAction(batchId, task.taskId, { handler: onRetryTask })
            }}
            className="inline-flex items-center gap-1 rounded-md border border-line px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink disabled:opacity-50"
          >
            <RotateCcw className="size-3" aria-hidden />
            {busyKind === 'retrying' ? '重试中…' : '重试'}
          </button>
        )}

        {canCancel && (
          <button
            type="button"
            data-testid={`parallel-task-cancel-${task.taskId}`}
            disabled={Boolean(busyKind)}
            onClick={() => {
              void cancelTaskAction(batchId, task.taskId, { handler: onCancelTask })
            }}
            className="inline-flex items-center gap-1 rounded-md border border-line px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink disabled:opacity-50"
          >
            <X className="size-3" aria-hidden />
            {busyKind === 'cancelling' ? '取消中…' : '取消'}
          </button>
        )}
      </div>

      {replyOpen && task.rawResponse && (
        <div
          data-testid={`parallel-task-reply-${task.taskId}`}
          className="mt-1.5 rounded-lg bg-sunken/70 px-2.5 py-2 text-[11.5px] leading-relaxed text-ink-secondary whitespace-pre-wrap"
        >
          <div className="mb-1 text-[10.5px] text-ink-faint">
            来源：{task.attribution.displayName} · {task.attribution.accountAlias}（{task.attribution.providerId}）
          </div>
          {task.rawResponse}
        </div>
      )}
    </div>
  )
}

/**
 * Dual-view parallel collaboration component (`variant="inline"` | `variant="inspector"`).
 * Follows `unslop-ui`: quiet single-line inline summary by default, zero colored badges
 * for normal states, no left vertical colored stripes, and independent per-task controls.
 */
export function ParallelDelegationBatchCard({
  batch,
  variant = 'inline',
  onRetryTask,
  onCancelTask,
  onCancelBatch,
  onOpenInspector,
  className
}: ParallelDelegationBatchCardProps) {
  const expanded = useParallelDelegationStore((s) => Boolean(s.inlineExpandedByBatchId[batch.batchId]))
  const toggleInlineExpanded = useParallelDelegationStore((s) => s.toggleInlineExpanded)
  const cancelBatchAction = useParallelDelegationStore((s) => s.cancelBatch)

  const summary = formatInlineCollaborationSummary(batch)
  const hasActiveTasks = batch.runningCount > 0 || batch.queuedCount > 0

  if (variant === 'inline') {
    const firstTask = batch.tasks[0]
    const firstTargetPlatform: PlatformId = isKnownPlatformId(firstTask?.targetProviderId)
      ? firstTask.targetProviderId
      : 'gemini'
    return (
      <div
        data-testid={`parallel-batch-inline-${batch.batchId}`}
        data-variant="inline"
        className={cn('my-1.5 text-[12px]', className)}
      >
        <CollapsibleSection
          id={`collab-detail:parallel:${batch.batchId}`}
          variant="inline"
          open={expanded}
          onOpenChange={() => toggleInlineExpanded(batch.batchId)}
          keepMounted={false}
          headerTestId={`parallel-batch-inline-toggle-${batch.batchId}`}
          leading={
            <span className="inline-flex items-center gap-1" aria-hidden>
              <span
                className={cn(
                  'size-1.5 shrink-0 rounded-full',
                  summary.hasAbnormalState
                    ? 'bg-status-attention'
                    : hasActiveTasks
                      ? 'bg-status-online animate-pulse motion-reduce:animate-none'
                      : 'bg-ink-faint'
                )}
              />
              {firstTask && (
                <span className="inline-flex items-center gap-0.5">
                  <ArrowRight className="size-2.5 text-ink-faint" />
                  <HubBotAvatar
                    emoji=""
                    seed={firstTask.targetRouteKey}
                    platformId={firstTargetPlatform}
                    size="xs"
                    ringClassName="ring-surface"
                  />
                </span>
              )}
            </span>
          }
          title={
            <span
              data-testid={`parallel-batch-inline-summary-${batch.batchId}`}
              className={cn(
                'truncate text-[12px]',
                summary.hasAbnormalState ? 'font-medium text-status-attention-ink' : 'text-ink-muted'
              )}
            >
              {summary.text}
            </span>
          }
          exceptionSummary={
            summary.hasAbnormalState ? (
              <span className="rounded-full bg-status-attention/15 px-1.5 py-0.2 text-[10px] font-medium text-status-attention-ink">
                需关注
              </span>
            ) : undefined
          }
          badge={
            <span className="text-[11px] text-ink-faint">
              {expanded ? '收起' : '查看详情'}
            </span>
          }
          bodyClassName="bg-main"
        >
          <div data-testid={`parallel-batch-inline-details-${batch.batchId}`}>
            {batch.tasks.map((task) => (
              <TaskDetailRow
                key={task.taskId}
                batchId={batch.batchId}
                task={task}
                compact
                onRetryTask={onRetryTask}
                onCancelTask={onCancelTask}
              />
            ))}

            {onOpenInspector && (
              <div className="flex justify-end border-t border-line/60 pt-1.5 pb-0.5">
                <button
                  type="button"
                  onClick={() => onOpenInspector(batch.batchId)}
                  className="text-[11px] text-ink-muted hover:text-ink"
                >
                  在侧栏查看完整轨迹
                </button>
              </div>
            )}
          </div>
        </CollapsibleSection>
      </div>
    )
  }

  /* Inspector / Workbench Variant */
  return (
    <section
      data-testid={`parallel-batch-inspector-${batch.batchId}`}
      data-variant="inspector"
      aria-label={`协作轨迹 ${summary.text}`}
      className={cn('rounded-xl border border-line bg-main p-3', className)}
    >
      <div className="flex items-start justify-between gap-2 pb-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h4 className="truncate text-[12.5px] font-medium text-ink">{summary.text}</h4>
            <span className="text-[11px] tabular-nums text-ink-faint">
              {batch.completedCount}/{batch.totalTasks}
            </span>
          </div>
          {batch.userIntent && (
            <p className="mt-0.5 line-clamp-2 text-[11.5px] text-ink-muted">{batch.userIntent}</p>
          )}
        </div>

        {hasActiveTasks && (
          <button
            type="button"
            data-testid={`parallel-batch-cancel-all-${batch.batchId}`}
            onClick={() => {
              void cancelBatchAction(batch.batchId, { handler: onCancelBatch })
            }}
            className="shrink-0 rounded-md border border-line px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
          >
            取消全部
          </button>
        )}
      </div>

      <div className="border-t border-line/70">
        {batch.tasks.map((task) => (
          <TaskDetailRow
            key={task.taskId}
            batchId={batch.batchId}
            task={task}
            compact={false}
            onRetryTask={onRetryTask}
            onCancelTask={onCancelTask}
          />
        ))}
      </div>
    </section>
  )
}

/* -------------------------------------------------------------------------- */
/* Clean 5-Line Merge-Train Integration Slots                                 */
/* -------------------------------------------------------------------------- */

export interface ParallelDelegationInlineSlotProps {
  readonly conversationId: string
  /** Bind strictly to one message bubble so each batchId renders once inside its own message. */
  readonly messageId?: string
  /**
   * When rendering a fallback container without `messageId`, set `unboundOnly` (defaults to `true`)
   * so message-bound batches are NEVER duplicated across the message stream and a top banner.
   */
  readonly unboundOnly?: boolean
  readonly renderedMessageIds?: ReadonlySet<string>
  readonly onRetryTask?: ParallelDelegationActionHandlers['onRetryTask']
  readonly onCancelTask?: ParallelDelegationActionHandlers['onCancelTask']
  readonly onOpenInspector?: (batchId: string) => void
}

/**
 * Drop-in slot for `LunaChatPane` message bubble (<= 5 lines wiring at batch merge).
 * Enforces strict single-render ownership:
 * - Inside a message bubble (`messageId` set): renders only batches owned by that message.
 * - Outside a message bubble (`messageId` omitted): defaults to `unboundOnly=true` so
 *   message-owned batches are never duplicated at the top of the chat pane.
 */
export function ParallelDelegationInlineSlot({
  conversationId,
  messageId,
  unboundOnly = true,
  renderedMessageIds,
  onRetryTask,
  onCancelTask,
  onOpenInspector
}: ParallelDelegationInlineSlotProps) {
  const batchesById = useParallelDelegationStore((s) => s.batchesById)
  const batchIdsByConversation = useParallelDelegationStore((s) => s.batchIdsByConversation)
  const batches = messageId
    ? selectBatchesForMessage({ batchesById, batchIdsByConversation }, conversationId, messageId)
    : unboundOnly
      ? selectUnboundBatchesForConversation(
          { batchesById, batchIdsByConversation },
          conversationId,
          renderedMessageIds
        ).filter((b) => b.runningCount > 0 || b.queuedCount > 0 || b.status !== 'completed')
      : selectBatchesForConversation({ batchesById, batchIdsByConversation }, conversationId)

  if (batches.length === 0) return null

  return (
    <div
      data-testid={
        messageId ? `parallel-delegation-inline-slot-${messageId}` : 'parallel-delegation-inline-slot'
      }
    >
      {batches.map((batch) => (
        <ParallelDelegationBatchCard
          key={batch.batchId}
          batch={batch}
          variant="inline"
          onRetryTask={onRetryTask}
          onCancelTask={onCancelTask}
          onOpenInspector={onOpenInspector}
        />
      ))}
    </div>
  )
}

export interface ParallelDelegationInspectorSectionProps {
  readonly conversationId: string
  readonly onRetryTask?: ParallelDelegationActionHandlers['onRetryTask']
  readonly onCancelTask?: ParallelDelegationActionHandlers['onCancelTask']
  readonly onCancelBatch?: ParallelDelegationActionHandlers['onCancelBatch']
}

/**
 * Drop-in section for `HubConversationInspector` or workbench (<= 5 lines wiring at batch merge).
 */
export function ParallelDelegationInspectorSection({
  conversationId,
  onRetryTask,
  onCancelTask,
  onCancelBatch
}: ParallelDelegationInspectorSectionProps) {
  const batchesById = useParallelDelegationStore((s) => s.batchesById)
  const batchIdsByConversation = useParallelDelegationStore((s) => s.batchIdsByConversation)
  const batches = selectBatchesForConversation(
    { batchesById, batchIdsByConversation },
    conversationId
  )

  if (batches.length === 0) return null

  return (
    <div data-testid="parallel-delegation-inspector-section" className="space-y-2.5">
      {batches.map((batch) => (
        <ParallelDelegationBatchCard
          key={batch.batchId}
          batch={batch}
          variant="inspector"
          onRetryTask={onRetryTask}
          onCancelTask={onCancelTask}
          onCancelBatch={onCancelBatch}
        />
      ))}
    </div>
  )
}
