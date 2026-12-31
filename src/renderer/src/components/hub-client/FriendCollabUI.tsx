import { relayReady } from '@/lib/workspaceDirectory'
import { summarizeHubBotAvailability } from '@/lib/botRouteMapping'
import { UnifiedBotPicker, type UnifiedBotPickerOption } from '@/components/unified-bot/UnifiedBotPicker'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowRight,
  Clock,
  ExternalLink,
  History,
  Layers,
  Loader2,
  Plus,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Square,
  X
} from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import {
  canRetryCollabRun,
  isCollabRunResultUnknown,
  isFriendCollabRunActive,
  isHubConsultTopic,
  type FriendCollabRun,
  type FriendCollabRunState,
  type FriendCollabThread,
  type GetCollabThreadDetailResponse
} from '@shared/hub/friendCollab'
import type { BotRouteTuple } from '@shared/hub/types'
import { buildBotRouteKey, isSafeActionUrl } from '@shared/richMessage'
import { MarkdownText } from '@/components/chat/MarkdownText'
import {
  CollabMediaDeliveryBadges,
  CollabMediaDetailsSection,
  resolveCollabMediaPresentation,
  type FetchCollabMediaBlobFn
} from '@/components/hub-client/CollabMediaAttachments'
import { HubBotAvatar } from '@/components/unified-bot/HubBotAvatar'
import { Button } from '@/components/ui/Button'
import { CollapsibleSection } from '@/components/ui/CollapsibleSection'
import { cn } from '@/lib/cn'
import { platformDisplayName } from '@/lib/conversationExport'
import { formatBytes } from '@/lib/format'
import { describeUnknownResult } from '@/lib/hubConsultation'
import { isKnownPlatformId } from '@/lib/platformCapabilities'
import { fetchHubAttachmentBlob } from '@/services/hubClient'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import {
  FRIEND_COLLAB_STUCK_THRESHOLD_MS,
  getFriendCollabRunIdleMs,
  isFriendCollabRunStuck
} from '@/workspace/liveRunsModel'

/* -------------------------------------------------------------------------- */
/* Formatting & Label Helpers                                                 */
/* -------------------------------------------------------------------------- */

export function formatFriendCollabStageLabel(
  state: FriendCollabRunState,
  stageLabel?: string
): string {
  switch (state) {
    case 'queued':
      return '排队中'
    case 'compiling_context':
      return '整理上下文'
    case 'waiting_approval':
      return '等待审批'
    case 'dispatching':
      return '发送请求中'
    case 'waiting_reply':
      return '等待回复'
    case 'synthesizing':
      return '汇总结果'
    case 'completed':
      return '已完成'
    case 'failed':
      return '失败'
    case 'timeout':
      return '已超时'
    case 'cancelled':
      return '已取消'
    case 'revoked_cancelled':
      return '已撤权中止'
    case 'node_offline':
      return '节点离线'
    default:
      return stageLabel || state
  }
}

export function formatCollabDuration(
  startedAtMs: number | undefined,
  endedAtMs: number | undefined
): string | null {
  if (!startedAtMs || !endedAtMs || endedAtMs < startedAtMs) return null
  const diffMs = endedAtMs - startedAtMs
  if (diffMs < 1000) return `${diffMs}ms`
  const sec = diffMs / 1000
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`
  const min = Math.floor(sec / 60)
  const rem = Math.round(sec % 60)
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`
}

export function formatCollabIdleLabel(idleMs: number): string {
  const sec = Math.max(0, Math.floor(idleMs / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  return `${min} 分钟`
}

function formatClockTime(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function resolvePlatform(providerId?: string): PlatformId {
  return isKnownPlatformId(providerId) ? providerId : 'gemini'
}

export function useCollabTickClock(enabled: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!enabled) return
    setNow(Date.now())
    const tick = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      setNow(Date.now())
    }
    const timer = setInterval(tick, intervalMs)
    const onVisibility = () => tick()
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility)
    }
    return () => {
      clearInterval(timer)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [enabled, intervalMs])
  return now
}

/* -------------------------------------------------------------------------- */
/* Confirmed + Double-Click Protected Cancel Button (RHEA-690 #303/#306)      */
/* -------------------------------------------------------------------------- */

export interface CancelCollabRunButtonProps {
  readonly runId: string
  readonly runLabel: string
  readonly onCancel: (runId: string) => Promise<void>
  readonly compact?: boolean
}

export function CancelCollabRunButton({
  runId,
  runLabel,
  onCancel,
  compact = false
}: CancelCollabRunButtonProps) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const sentRef = useRef(false)

  useEffect(() => {
    sentRef.current = false
    setBusy(false)
    setConfirming(false)
  }, [runId])

  const handleConfirm = async () => {
    if (sentRef.current || busy) return
    sentRef.current = true
    setBusy(true)
    try {
      await onCancel(runId)
    } finally {
      sentRef.current = false
      setBusy(false)
      setConfirming(false)
    }
  }

  if (confirming) {
    return (
      <span
        className="inline-flex items-center gap-1"
        data-testid={`collab-cancel-confirm-group-${runId}`}
      >
        <button
          type="button"
          disabled={busy}
          data-testid={`collab-cancel-confirm-${runId}`}
          aria-label={`确认取消 ${runLabel}`}
          onClick={() => void handleConfirm()}
          className="inline-flex min-h-[28px] items-center gap-1 rounded-lg bg-status-error px-2 py-0.5 text-[11px] font-medium text-white transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500 disabled:opacity-50"
        >
          {busy ? (
            <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
          ) : (
            <Square className="size-2.5 fill-current" aria-hidden />
          )}
          {busy ? '取消中…' : '确认取消'}
        </button>
        <button
          type="button"
          disabled={busy}
          data-testid={`collab-cancel-dismiss-${runId}`}
          onClick={() => setConfirming(false)}
          className="inline-flex min-h-[28px] items-center rounded-lg border border-line bg-main px-2 py-0.5 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500 disabled:opacity-50"
        >
          返回
        </button>
      </span>
    )
  }

  return (
    <button
      type="button"
      disabled={busy}
      data-testid={`collab-cancel-trigger-${runId}`}
      aria-label={`取消 ${runLabel}`}
      onClick={() => setConfirming(true)}
      className={cn(
        'inline-flex items-center gap-1 rounded-lg border border-line bg-main font-medium text-ink-secondary transition-colors hover:border-status-error/40 hover:bg-status-error/8 hover:text-status-error-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500 disabled:opacity-50',
        compact ? 'min-h-[28px] px-2 py-0.5 text-[11px]' : 'min-h-[30px] px-2.5 py-1 text-[11.5px]'
      )}
    >
      <Square className="size-2.5" aria-hidden />
      取消
    </button>
  )
}

/* -------------------------------------------------------------------------- */
/* Restrained In-Conversation Active Runs Strip                               */
/* -------------------------------------------------------------------------- */

export interface ActiveCollabRunsStripProps {
  readonly runs: readonly FriendCollabRun[]
  readonly threadsById?: ReadonlyMap<string, FriendCollabThread>
  readonly now?: number
  readonly stuckThresholdMs?: number
  readonly onCancelRun: (runId: string) => Promise<void>
  readonly onOpenHistory?: (collabThreadId?: string) => void
}

/**
 * Restrained Active Runs strip shown ONLY while at least one background friend
 * collaboration run is active. Immediately disappears when all runs finish.
 */
export function ActiveCollabRunsStrip({
  runs,
  threadsById,
  now: nowProp,
  stuckThresholdMs = FRIEND_COLLAB_STUCK_THRESHOLD_MS,
  onCancelRun,
  onOpenHistory
}: ActiveCollabRunsStripProps) {
  const activeRuns = useMemo(
    () => runs.filter((r) => isFriendCollabRunActive(r.state)),
    [runs]
  )
  const tickNow = useCollabTickClock(nowProp === undefined && activeRuns.length > 0)
  const now = nowProp ?? tickNow

  if (activeRuns.length === 0) return null

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="运行中的后台好友协作"
      data-testid="active-collab-runs-strip"
      className="mx-3 mt-2.5 shrink-0 rounded-2xl border border-line bg-surface/90 px-3 py-2 shadow-soft sm:mx-4"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-ink">
          <Activity className="size-3.5 text-status-busy-ink" aria-hidden />
          <span>后台好友协作中</span>
          <span
            data-testid="active-collab-runs-count"
            className="rounded-full bg-sunken px-1.5 py-0.2 text-[10.5px] font-medium text-ink-secondary tabular-nums"
          >
            {activeRuns.length}
          </span>
        </span>
        {onOpenHistory && (
          <button
            type="button"
            data-testid="active-collab-open-history"
            onClick={() => onOpenHistory(activeRuns[0]?.collabThreadId)}
            className="inline-flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-[11px] font-medium text-ink-muted transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500"
          >
            <History className="size-3" aria-hidden />
            协作历史
          </button>
        )}
      </div>

      <ul className="divide-y divide-line/70" role="list">
        {activeRuns.map((run) => {
          const thread = threadsById?.get(run.collabThreadId)
          const topicDisplay = thread?.topicLabel || run.topicKey
          const idleMs = getFriendCollabRunIdleMs(run, now)
          const stuck = isFriendCollabRunStuck(run, now, stuckThresholdMs)
          const elapsed = formatCollabDuration(run.startedAtMs ?? run.createdAtMs, now)
          const stageText = formatFriendCollabStageLabel(run.state, run.stageLabel)
          const runLabel = `${run.callerDisplayName} → ${run.targetDisplayName}`

          return (
            <li
              key={run.runId}
              data-testid={`active-collab-run-${run.runId}`}
              data-collab-state={run.state}
              data-collab-stuck={stuck ? 'true' : 'false'}
              className="flex flex-wrap items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="inline-flex shrink-0 items-center gap-1" aria-hidden>
                  <HubBotAvatar
                    emoji=""
                    seed={run.callerRouteKey || run.callerDisplayName}
                    platformId={resolvePlatform(run.callerRoute?.providerId)}
                    size="xs"
                    ringClassName="ring-surface"
                  />
                  <ArrowRight className="size-3 text-ink-faint" />
                  <HubBotAvatar
                    emoji=""
                    seed={run.targetRouteKey || run.targetDisplayName}
                    platformId={resolvePlatform(run.targetRoute?.providerId)}
                    isWorking={!stuck}
                    size="xs"
                    ringClassName="ring-surface"
                  />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[12.5px] font-medium text-ink">
                      {run.callerDisplayName} → {run.targetDisplayName}
                      {run.targetAccountAlias ? `（${run.targetAccountAlias}）` : ''}
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-sunken px-1.5 py-0.2 text-[10px] font-medium text-ink-secondary">
                      {topicDisplay} · 第 {run.turnIndex} 轮
                    </span>
                    <span
                      data-testid={`active-collab-stage-${run.runId}`}
                      className={cn(
                        'inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.2 text-[10px] font-medium',
                        run.state === 'waiting_approval'
                          ? 'bg-status-attention/15 text-status-attention-ink'
                          : 'bg-status-busy/12 text-status-busy-ink'
                      )}
                    >
                      {run.state === 'waiting_approval' ? (
                        <ShieldAlert className="size-2.5" aria-hidden />
                      ) : (
                        <Loader2
                          className="size-2.5 animate-spin motion-reduce:animate-none"
                          aria-hidden
                        />
                      )}
                      {stageText}
                    </span>
                    <CollabMediaDeliveryBadges
                      run={run}
                      testIdPrefix="active-collab-media"
                    />
                    {stuck && (
                      <span
                        data-testid={`active-collab-stuck-${run.runId}`}
                        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-attention/15 px-1.5 py-0.2 text-[10px] font-semibold text-status-attention-ink"
                      >
                        <AlertTriangle className="size-2.5" aria-hidden />
                        等待较久 · {formatCollabIdleLabel(idleMs)}无进展
                      </span>
                    )}
                    {elapsed && (
                      <span className="shrink-0 text-[10.5px] tabular-nums text-ink-faint">
                        {elapsed}
                      </span>
                    )}
                  </div>
                  {run.coreQuestion && (
                    <p className="mt-0.5 truncate text-[11.5px] text-ink-muted">
                      {run.coreQuestion}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <CancelCollabRunButton
                  runId={run.runId}
                  runLabel={runLabel}
                  onCancel={onCancelRun}
                  compact
                />
              </div>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Upgraded RHEA-677 Collapsible Collaboration Card (`FriendCollabRunCard`)   */
/* -------------------------------------------------------------------------- */

export interface FriendCollabRunCardProps {
  readonly run: FriendCollabRun
  readonly thread?: FriendCollabThread
  readonly fallbackQuestion?: string
  readonly fallbackReply?: string
  readonly defaultOpen?: boolean
  readonly onCancelRun?: (runId: string) => Promise<void>
  readonly onRetryRun?: (runId: string) => Promise<void>
  readonly onOpenHistory?: (collabThreadId: string) => void
  readonly onFetchMediaBlob?: FetchCollabMediaBlobFn
  readonly testIdPrefix?: string
}

/**
 * Reuses RHEA-677's `CollapsibleSection` (`variant="inline"`) as the single
 * collaboration card primitive across origin conversations and history archive.
 */
export function FriendCollabRunCard({
  run,
  thread,
  fallbackQuestion,
  fallbackReply,
  defaultOpen = false,
  onCancelRun,
  onRetryRun,
  onOpenHistory,
  onFetchMediaBlob,
  testIdPrefix = 'collab-run-card'
}: FriendCollabRunCardProps) {
  const [retrying, setRetrying] = useState(false)
  const retrySentRef = useRef(false)

  const mediaPresentation = resolveCollabMediaPresentation(run)
  const isActive = isFriendCollabRunActive(run.state)
  const resultUnknown = isCollabRunResultUnknown(run)
  const checkingDelivery = !resultUnknown && run.deliveryUnverified === true
  const isError =
    !checkingDelivery &&
    (resultUnknown ||
      run.state === 'failed' ||
      run.state === 'timeout' ||
      run.state === 'revoked_cancelled' ||
      run.state === 'node_offline' ||
      mediaPresentation.isErrorStatus)
  const statusText = resultUnknown
    ? '结果未知'
    : checkingDelivery
      ? '正在核对送达状态'
      : mediaPresentation.isErrorStatus && run.state === 'completed'
      ? mediaPresentation.status === 'source_deleted'
        ? '源附件已失效'
        : mediaPresentation.status === 'denied'
          ? '媒体权限受限'
          : '媒体未支持'
      : formatFriendCollabStageLabel(run.state, run.stageLabel)
  const durationText = formatCollabDuration(
    run.startedAtMs ?? run.createdAtMs,
    run.completedAtMs
  )
  const topicDisplay = thread?.topicLabel || run.topicKey || 'default'
  const callerPlatform = resolvePlatform(run.callerRoute?.providerId)
  const targetPlatform = resolvePlatform(run.targetRoute?.providerId)
  const questionText = run.coreQuestion?.trim() || fallbackQuestion?.trim()
  const replyText = run.replySummary?.trim() || fallbackReply?.trim()
  const runLabel = `${run.callerDisplayName} → ${run.targetDisplayName}`
  const hasContinuousContext =
    run.turnIndex > 1 || (run.contextAudit?.recentTurnsIncluded ?? 0) > 0
  const safeNativeUrl =
    run.nativeWebUrl && isSafeActionUrl(run.nativeWebUrl, targetPlatform)
      ? run.nativeWebUrl
      : null

  const handleRetry = async () => {
    if (!onRetryRun || retrySentRef.current || retrying) return
    retrySentRef.current = true
    setRetrying(true)
    try {
      await onRetryRun(run.runId)
    } finally {
      retrySentRef.current = false
      setRetrying(false)
    }
  }

  return (
    <div
      data-testid={`${testIdPrefix}-${run.runId}`}
      data-collab-run-id={run.runId}
      data-collab-thread-id={run.collabThreadId}
      data-collab-state={run.state}
      data-collab-turn={String(run.turnIndex)}
      data-media-delivery-status={mediaPresentation.status}
      className="mx-auto max-w-[740px]"
    >
      <CollapsibleSection
        id={`collab-detail:run:${run.runId}`}
        variant="inline"
        defaultOpen={defaultOpen}
        keepMounted={false}
        headerTestId={`${testIdPrefix}-toggle-${run.runId}`}
        leading={
          <span className="inline-flex items-center gap-1" aria-hidden>
            <HubBotAvatar
              emoji=""
              seed={run.callerRouteKey || run.callerDisplayName}
              platformId={callerPlatform}
              size="xs"
              ringClassName="ring-surface"
            />
            <ArrowRight className="size-3 text-ink-faint" />
            <HubBotAvatar
              emoji=""
              seed={run.targetRouteKey || run.targetDisplayName}
              platformId={targetPlatform}
              size="xs"
              ringClassName="ring-surface"
            />
          </span>
        }
        title={
          <span className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 whitespace-normal">
            <span className="min-w-0 max-w-full break-words font-medium text-ink">
              {run.callerDisplayName} → {run.targetDisplayName}
              {run.targetAccountAlias ? `（${run.targetAccountAlias}）` : ''}
            </span>
            <span
              data-testid={`${testIdPrefix}-topic-${run.runId}`}
              className="shrink-0 rounded-full bg-sunken px-1.5 py-0.2 text-[10px] font-medium text-ink-secondary"
            >
              {topicDisplay} · 第 {run.turnIndex} 轮
            </span>
            <CollabMediaDeliveryBadges
              run={run}
              testIdPrefix={`${testIdPrefix}-media`}
            />
            <span className="shrink-0 text-[11px] text-ink-muted">· {statusText}</span>
          </span>
        }
        exceptionSummary={
          isError ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-status-error/12 px-2 py-0.2 text-[10.5px] font-medium text-status-error-ink">
              <AlertCircle className="size-3" aria-hidden />
              {statusText}
            </span>
          ) : isActive ? (
            <Loader2
              className="size-3 animate-spin text-ink-muted motion-reduce:animate-none"
              aria-hidden
            />
          ) : undefined
        }
        badge={
          <span className="text-[10.5px] tabular-nums text-ink-faint">
            {durationText ? `${durationText} · ` : ''}
            {formatClockTime(run.completedAtMs ?? run.updatedAtMs ?? run.createdAtMs)}
          </span>
        }
        bodyClassName="space-y-2.5 bg-main text-[12px]"
      >
        <div data-testid={`${testIdPrefix}-details-${run.runId}`} className="space-y-2.5">
          {/* Participants & Continuous Context Clue */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-ink-secondary">
            <span>
              参与人：
              <strong className="font-medium text-ink">{run.callerDisplayName}</strong>
              {' → '}
              <strong className="font-medium text-ink">{run.targetDisplayName}</strong>
              {run.targetAccountAlias ? `（${run.targetAccountAlias}）` : ''}
              {run.targetRoute?.providerId
                ? ` · ${platformDisplayName(targetPlatform)}`
                : ''}
            </span>
            <span className="inline-flex items-center gap-1 rounded-full bg-sunken px-2 py-0.5 text-[10.5px] text-ink-secondary">
              <Layers className="size-3 text-ink-muted" aria-hidden />
              主题：{topicDisplay} · 第 {run.turnIndex} 轮
            </span>
          </div>

          {hasContinuousContext && (
            <div
              data-testid={`${testIdPrefix}-context-clue-${run.runId}`}
              className="flex flex-wrap items-center gap-1.5 rounded-lg border border-line/70 bg-surface/70 px-2.5 py-1.5 text-[11px] text-ink-secondary"
            >
              <Sparkles className="size-3 shrink-0 text-accent-600" aria-hidden />
              <span>
                连续上下文线程：已衔接本主题前{' '}
                <strong className="font-medium text-ink">
                  {run.contextAudit?.recentTurnsIncluded ?? Math.max(1, run.turnIndex - 1)}
                </strong>{' '}
                轮核心摘要（零全量私聊转发）
              </span>
            </div>
          )}

          {questionText && (
            <div className="rounded-lg bg-sunken/60 px-2.5 py-1.5">
              <span className="block text-[10.5px] font-medium text-ink-muted">核心问题</span>
              <p className="mt-0.5 whitespace-pre-wrap text-ink">{questionText}</p>
            </div>
          )}

          <CollabMediaDetailsSection
            run={run}
            onFetchMediaBlob={onFetchMediaBlob}
            testIdPrefix={`${testIdPrefix}-media`}
          />

          {replyText && (
            <div className="rounded-lg border border-line/70 bg-surface px-2.5 py-1.5">
              <span className="block text-[10.5px] font-medium text-ink-muted">
                原始答复（来源：{run.targetDisplayName}）
              </span>
              <div className="mt-0.5 text-ink">
                <MarkdownText text={replyText} />
              </div>
            </div>
          )}

          {resultUnknown && (
            <p
              role="alert"
              className="rounded-lg bg-status-attention/10 px-2.5 py-1.5 text-[11.5px] text-status-attention-ink"
            >
              {describeUnknownResult(run.state)}
            </p>
          )}

          {!resultUnknown && !checkingDelivery && (run.errorMessage || run.errorCode) && (
            <div
              role="alert"
              className="space-y-1 rounded-lg bg-status-error/10 px-2.5 py-1.5 text-[11.5px] text-status-error-ink"
            >
              <p className="font-medium">
                {run.errorMessage || `协作异常（${run.errorCode}）`}
              </p>
              {run.errorCode && (
                <p className="font-mono text-[10.5px] opacity-80">code: {run.errorCode}</p>
              )}
              {safeNativeUrl && (
                <a
                  href={safeNativeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-medium underline underline-offset-2"
                >
                  <ExternalLink className="size-3" aria-hidden />
                  打开官方网页入口
                </a>
              )}
            </div>
          )}

          {run.contextAudit && (
            <div
              data-testid={`${testIdPrefix}-audit-summary-${run.runId}`}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-sunken/40 px-2.5 py-1.5 text-[10.5px] text-ink-muted"
            >
              <span>
                上下文模式：
                {run.contextAudit.modeUsed === 'stateful_collab_delta'
                  ? '有状态增量'
                  : '无状态摘要重建'}
              </span>
              <span>记忆版本：v{run.contextAudit.memoryVersion}</span>
              <span>估算 Token：{run.contextAudit.estimatedTokens}</span>
              {(run.contextAudit.forwardedAttachmentCount ?? 0) > 0 && (
                <span>
                  携带附件：{run.contextAudit.forwardedAttachmentCount}
                  {typeof run.contextAudit.forwardedAttachmentBytes === 'number'
                    ? `（${formatBytes(run.contextAudit.forwardedAttachmentBytes)}）`
                    : ''}
                </span>
              )}
              {(run.contextAudit.outputArtifactCount ?? 0) > 0 && (
                <span>回传产物：{run.contextAudit.outputArtifactCount}</span>
              )}
              {run.contextAudit.zeroCopyBlobReused && <span>零副本引用复用</span>}
              <span>隔离不变量：不转发完整私聊</span>
            </div>
          )}

          {/* Action Row: Cancel / Retry / Open Collaboration History */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {isActive && onCancelRun && (
                <CancelCollabRunButton
                  runId={run.runId}
                  runLabel={runLabel}
                  onCancel={onCancelRun}
                  compact
                />
              )}
              {canRetryCollabRun(run) && onRetryRun && (
                <button
                  type="button"
                  disabled={retrying}
                  data-testid={`collab-retry-btn-${run.runId}`}
                  onClick={() => void handleRetry()}
                  className="inline-flex min-h-[28px] items-center gap-1 rounded-lg border border-line bg-surface px-2.5 py-0.5 text-[11px] font-medium text-ink transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500 disabled:opacity-50"
                >
                  <RotateCcw
                    className={cn(
                      'size-3',
                      retrying && 'animate-spin motion-reduce:animate-none'
                    )}
                    aria-hidden
                  />
                  {retrying ? '重试中…' : '重试本轮'}
                </button>
              )}
            </div>

            {onOpenHistory && (
              <button
                type="button"
                data-testid={`collab-open-history-btn-${run.runId}`}
                onClick={() => onOpenHistory(run.collabThreadId)}
                className="inline-flex min-h-[28px] items-center gap-1 rounded-lg border border-line bg-surface px-2.5 py-0.5 text-[11px] font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500"
              >
                <History className="size-3" aria-hidden />
                查看协作历史
              </button>
            )}
          </div>

          {!resultUnknown && !checkingDelivery && (
            <dl className="flex flex-wrap gap-x-3 gap-y-1 border-t border-line/60 pt-1.5 font-mono text-[10px] text-ink-faint">
              <span>runId: {run.runId}</span>
              <span>threadId: {run.collabThreadId}</span>
              {run.correlationId && <span>correlationId: {run.correlationId}</span>}
              {run.retryOfRunId && <span>retryOf: {run.retryOfRunId}</span>}
            </dl>
          )}
        </div>
      </CollapsibleSection>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Collaboration History & Archive Drawer (`CollabHistoryDrawer`)             */
/* -------------------------------------------------------------------------- */

export interface CollabHistoryDrawerProps {
  readonly open: boolean
  readonly sourceConversationId: string
  readonly initialThreadId?: string | null
  readonly defaultCallerRoute?: BotRouteTuple | null
  readonly onClose: () => void
}

type ThreadFilterTab = 'all' | 'active' | 'archived' | 'closed_revoked'

export function CollabHistoryDrawer({
  open,
  sourceConversationId,
  initialThreadId,
  defaultCallerRoute,
  onClose
}: CollabHistoryDrawerProps) {
  const profile = useHubConnectionStore((s) => s.getActiveProfile())
  const session = useHubConnectionStore((s) => s.getActiveSession())
  const scoped = useHubConnectionStore((s) => s.getActiveScopedData())
  const refreshCollabState = useHubConnectionStore((s) => s.refreshCollabState)
  const fetchCollabThreadDetailById = useHubConnectionStore((s) => s.fetchCollabThreadDetailById)
  const createFriendCollabThread = useHubConnectionStore((s) => s.createFriendCollabThread)
  const archiveFriendCollabThread = useHubConnectionStore((s) => s.archiveFriendCollabThread)
  const reopenFriendCollabThread = useHubConnectionStore((s) => s.reopenFriendCollabThread)
  const cancelFriendCollabRun = useHubConnectionStore((s) => s.cancelFriendCollabRun)
  const retryFriendCollabRun = useHubConnectionStore((s) => s.retryFriendCollabRun)
  const setConversationCollabTopic = useHubConnectionStore((s) => s.setConversationCollabTopic)

  const [filterTab, setFilterTab] = useState<ThreadFilterTab>('all')
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(initialThreadId ?? null)
  const [detail, setDetail] = useState<GetCollabThreadDetailResponse | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [mutatingThreadId, setMutatingThreadId] = useState<string | null>(null)

  // New topic inline composer state
  const [newTopicOpen, setNewTopicOpen] = useState(false)
  const [callerRouteKey, setCallerRouteKey] = useState('')
  const [targetRouteKey, setTargetRouteKey] = useState('')
  const [topicLabelInput, setTopicLabelInput] = useState('')
  const [creatingTopic, setCreatingTopic] = useState(false)
  const [createTopicError, setCreateTopicError] = useState<string | null>(null)

  const convThreads = useMemo(() => {
    const all = scoped?.collabThreads ?? []
    return all.filter((t) => t.sourceConversationId === sourceConversationId && !isHubConsultTopic(t.topicKey))
  }, [scoped?.collabThreads, sourceConversationId])

  const filteredThreads = useMemo(() => {
    if (filterTab === 'all') return convThreads
    return convThreads.filter((t) => t.status === filterTab)
  }, [convThreads, filterTab])

  const connected = useHubConnectionStore(s => s.wsStatus === 'connected' && s.getActiveProfile()?.connectionState === 'connected')
  const availableBots = useMemo(() => scoped?.bots ?? [], [scoped?.bots])
  const activeTopic = scoped?.activeTopicByConversationId?.[sourceConversationId] ?? null

  useEffect(() => {
    if (!open) return
    void refreshCollabState({ sourceConversationId })
  }, [open, sourceConversationId, refreshCollabState])

  useEffect(() => {
    if (!open) return
    if (initialThreadId) {
      setSelectedThreadId(initialThreadId)
    }
  }, [open, initialThreadId])

  useEffect(() => {
    if (!open || selectedThreadId) return
    if (convThreads[0]) {
      setSelectedThreadId(convThreads[0].collabThreadId)
    }
  }, [open, selectedThreadId, convThreads])

  useEffect(() => {
    if (!open) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  // Initialize default caller/target for "开启新主题"
  useEffect(() => {
    if (!newTopicOpen) return
    const defaultCallerKey = defaultCallerRoute
      ? buildBotRouteKey(defaultCallerRoute)
      : availableBots[0]
        ? buildBotRouteKey(availableBots[0].route)
        : ''
    if (!callerRouteKey && defaultCallerKey) {
      setCallerRouteKey(defaultCallerKey)
    }
    const effectiveCaller = callerRouteKey || defaultCallerKey
    if (!targetRouteKey || targetRouteKey === effectiveCaller) {
      const firstOther = availableBots.find(
        (b) => buildBotRouteKey(b.route) !== effectiveCaller
      )
      setTargetRouteKey(firstOther ? buildBotRouteKey(firstOther.route) : '')
    }
  }, [newTopicOpen, defaultCallerRoute, availableBots, callerRouteKey, targetRouteKey])

  const loadDetail = useCallback(
    async (threadId: string) => {
      setDetailLoading(true)
      setDetailError(null)
      const res = await fetchCollabThreadDetailById(threadId)
      setDetailLoading(false)
      if (res.ok) {
        setDetail(res.data)
      } else {
        setDetail(null)
        setDetailError(res.error)
      }
    },
    [fetchCollabThreadDetailById]
  )

  useEffect(() => {
    if (!open || !selectedThreadId) {
      setDetail(null)
      return
    }
    void loadDetail(selectedThreadId)
  }, [open, selectedThreadId, loadDetail])

  const handleFetchArtifactFromDrawer = useMemo<FetchCollabMediaBlobFn | undefined>(() => {
    if (!profile?.endpointUrl || !session?.accessToken) return undefined
    const auth = {
      endpointUrl: profile.endpointUrl,
      accessToken: session.accessToken,
      clockOffsetMs: profile.clockOffsetMs ?? 0,
      hubId: profile.hubId ?? undefined,
      accountId: session.accountId
    }
    return ({ conversationId, attachmentId }) =>
      fetchHubAttachmentBlob(auth, conversationId, attachmentId)
  }, [
    profile?.endpointUrl,
    profile?.clockOffsetMs,
    profile?.hubId,
    session?.accessToken,
    session?.accountId
  ])

  if (!open) return null

  const selectedThread =
    convThreads.find((t) => t.collabThreadId === selectedThreadId) ?? detail?.thread ?? null

  const handleArchive = async (thread: FriendCollabThread) => {
    setMutatingThreadId(thread.collabThreadId)
    const res = await archiveFriendCollabThread(thread.collabThreadId, 'user_archived')
    setMutatingThreadId(null)
    if (res.ok) {
      await loadDetail(thread.collabThreadId)
    }
  }

  const handleReopen = async (thread: FriendCollabThread) => {
    setMutatingThreadId(thread.collabThreadId)
    const res = await reopenFriendCollabThread(thread.collabThreadId)
    setMutatingThreadId(null)
    if (res.ok) {
      await loadDetail(thread.collabThreadId)
    }
  }

  const handleCreateTopic = async (e: FormEvent) => {
    e.preventDefault()
    setCreateTopicError(null)
    const callerBot = availableBots.find((b) => buildBotRouteKey(b.route) === callerRouteKey)
    const targetBot = availableBots.find((b) => buildBotRouteKey(b.route) === targetRouteKey)
    const callerRoute = callerBot?.route
    if (!callerRoute || !targetBot || !targetBot.acceptsDelegation ||
        !relayReady(targetBot, scoped?.nodes ?? [], connected)) {
      setCreateTopicError('请选择发起方 Bot 与目标好友 Bot')
      return
    }
    if (buildBotRouteKey(callerRoute) === buildBotRouteKey(targetBot.route)) {
      setCreateTopicError('发起方与目标好友不能为同一个 Bot')
      return
    }
    const cleanLabel = topicLabelInput.trim().slice(0, 80)
    const generatedKey = `topic_${Date.now().toString(36)}`
    setCreatingTopic(true)
    const res = await createFriendCollabThread({
      sourceConversationId,
      callerRoute,
      targetRoute: targetBot.route,
      topicKey: generatedKey,
      ...(cleanLabel ? { topicLabel: cleanLabel } : {})
    })
    setCreatingTopic(false)
    if (res.ok) {
      setNewTopicOpen(false)
      setTopicLabelInput('')
      setSelectedThreadId(res.thread.collabThreadId)
      await loadDetail(res.thread.collabThreadId)
    } else {
      setCreateTopicError(res.error)
    }
  }

  const handleCancelFromDrawer = async (runId: string) => {
    await cancelFriendCollabRun(runId, 'user_cancelled_from_history')
    if (selectedThreadId) await loadDetail(selectedThreadId)
  }

  const handleRetryFromDrawer = async (runId: string) => {
    await retryFriendCollabRun(runId, undefined, selectedThreadId ?? undefined)
    if (selectedThreadId) await loadDetail(selectedThreadId)
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="协作历史与归档"
      data-testid="collab-history-drawer"
      className="fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-[1px]"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="flex h-full w-full max-w-[540px] flex-col border-l border-line bg-canvas text-ink shadow-dialog">
        {/* Drawer Header */}
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-main px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <History className="size-4 shrink-0 text-ink-secondary" aria-hidden />
            <h2 className="truncate text-[14.5px] font-semibold tracking-tight text-ink">
              协作历史与归档
            </h2>
            <span className="rounded-full bg-sunken px-1.5 py-0.2 text-[11px] tabular-nums text-ink-secondary">
              {convThreads.length}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="sm"
              variant={newTopicOpen ? 'secondary' : 'primary'}
              data-testid="collab-new-topic-toggle"
              onClick={() => {
                setCreateTopicError(null)
                setNewTopicOpen((v) => !v)
              }}
            >
              <Plus className="size-3.5" aria-hidden />
              开启新主题
            </Button>
            <button
              type="button"
              aria-label="关闭协作历史抽屉"
              data-testid="collab-history-close-btn"
              onClick={onClose}
              className="grid size-8 place-items-center rounded-full border border-line text-ink-secondary hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500"
            >
              <X className="size-4" aria-hidden />
            </button>
          </div>
        </header>

        {/* New Topic Creation Form — native <select> replaced by UnifiedBotPicker (`RHEA-768 P1-5`) */}
        {newTopicOpen && (
          <form
            onSubmit={(e) => void handleCreateTopic(e)}
            data-testid="collab-new-topic-form"
            className="shrink-0 space-y-2.5 border-b border-line bg-surface px-4 py-3 text-[12px]"
          >
            <p className="text-[12px] font-medium text-ink">
              开启独立协作主题
            </p>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="space-y-1">
                <span className="block text-[11px] font-medium text-ink-muted">发起方 Bot</span>
                <UnifiedBotPicker
                  testId="collab-new-topic-caller"
                  mode="single"
                  maxHeightClass="max-h-[140px]"
                  selectedIds={callerRouteKey ? [callerRouteKey] : []}
                  options={availableBots.map<UnifiedBotPickerOption>((b) => ({
                    id: buildBotRouteKey(b.route),
                    routeKey: buildBotRouteKey(b.route),
                    displayName: b.displayName,
                    platformId: b.providerId as PlatformId,
                    shortAlias: b.accountAlias || undefined,
                    selectable: true
                  }))}
                  onChange={(next) => setCallerRouteKey(next[0] ?? '')}
                />
              </div>
              <div className="space-y-1">
                <span className="block text-[11px] font-medium text-ink-muted">目标好友 Bot</span>
                <UnifiedBotPicker
                  testId="collab-new-topic-target"
                  mode="single"
                  maxHeightClass="max-h-[140px]"
                  selectedIds={targetRouteKey ? [targetRouteKey] : []}
                  options={availableBots
                    .filter((b) => buildBotRouteKey(b.route) !== callerRouteKey)
                    .map<UnifiedBotPickerOption>((b) => {
                      const summary = summarizeHubBotAvailability(
                        b,
                        scoped?.nodes ?? [],
                        connected,
                        'group_or_collab'
                      )
                      const canSelect = Boolean(b.acceptsDelegation && relayReady(b, scoped?.nodes ?? [], connected))
                      return {
                        id: buildBotRouteKey(b.route),
                        routeKey: buildBotRouteKey(b.route),
                        displayName: b.displayName,
                        platformId: b.providerId as PlatformId,
                        shortAlias: b.accountAlias || undefined,
                        selectable: canSelect,
                        disabledReason: canSelect ? undefined : (summary.shortReason ?? '暂不支持协作'),
                        exceptionTone: summary.exceptionTone
                      }
                    })}
                  onChange={(next) => setTargetRouteKey(next[0] ?? '')}
                />
              </div>
            </div>
            <label className="block space-y-1">
              <span className="block text-[11px] text-ink-muted">主题名称（可选）</span>
              <input
                type="text"
                maxLength={80}
                value={topicLabelInput}
                data-testid="collab-new-topic-label"
                onChange={(e) => setTopicLabelInput(e.target.value)}
                placeholder="例如：定价方案评审 / 架构对比"
                className="h-9 w-full rounded-xl border border-line bg-main px-3 text-[12.5px] text-ink placeholder:text-ink-faint"
              />
            </label>
            {createTopicError && (
              <p role="alert" className="text-[11.5px] text-status-error-ink">
                {createTopicError}
              </p>
            )}
            <div className="sticky bottom-0 flex items-center justify-end gap-1.5 border-t border-line/70 bg-surface pt-2">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => setNewTopicOpen(false)}
              >
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={creatingTopic || !callerRouteKey || !targetRouteKey}
                data-testid="collab-new-topic-submit"
              >
                {creatingTopic ? '创建中…' : '创建并启用主题'}
              </Button>
            </div>
          </form>
        )}

        {/* Filter Tabs */}
        <div
          className="flex shrink-0 items-center gap-1 border-b border-line bg-canvas px-4 py-2"
          role="tablist"
          aria-label="筛选协作线程状态"
        >
          {(
            [
              { id: 'all', label: '全部' },
              { id: 'active', label: '活跃' },
              { id: 'archived', label: '已归档' },
              { id: 'closed_revoked', label: '已撤权' }
            ] as const
          ).map((tab) => {
            const active = filterTab === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`collab-filter-${tab.id}`}
                onClick={() => setFilterTab(tab.id)}
                className={cn(
                  'min-h-[28px] rounded-full px-2.5 text-[11.5px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500',
                  active
                    ? 'bg-ink text-main'
                    : 'border border-line bg-main text-ink-secondary hover:bg-hover hover:text-ink'
                )}
              >
                {tab.label}
              </button>
            )
          })}
        </div>

        {/* Scrollable Content: Thread List + Selected Thread Detail */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
          {filteredThreads.length === 0 ? (
            <div
              data-testid="collab-history-empty"
              className="rounded-2xl border border-dashed border-line bg-surface/60 px-4 py-8 text-center"
            >
              <p className="text-[13px] font-medium text-ink-secondary">暂无协作线程记录</p>
              <p className="mt-1 text-[11.5px] text-ink-muted">
                在当前会话触发后台好友咨询后，协作主题与连续上下文归档会集中保存在这里，不再污染普通聊天列表。
              </p>
            </div>
          ) : (
            <ul className="space-y-2" role="list" data-testid="collab-thread-list">
              {filteredThreads.map((thread) => {
                const isSelected = thread.collabThreadId === selectedThread?.collabThreadId
                const isActiveTopic = activeTopic?.topicKey === thread.topicKey
                const topicTitle = thread.topicLabel || thread.topicKey
                return (
                  <li key={thread.collabThreadId}>
                    <button
                      type="button"
                      data-testid={`collab-thread-item-${thread.collabThreadId}`}
                      data-thread-status={thread.status}
                      onClick={() => setSelectedThreadId(thread.collabThreadId)}
                      className={cn(
                        'flex w-full items-start justify-between gap-2.5 rounded-2xl border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500',
                        isSelected
                          ? 'border-accent-500/70 bg-main shadow-soft'
                          : 'border-line bg-surface/80 hover:bg-main'
                      )}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-[13px] font-semibold text-ink">
                            {thread.callerDisplayName} → {thread.targetDisplayName}
                            {thread.targetAccountAlias ? `（${thread.targetAccountAlias}）` : ''}
                          </span>
                          {thread.legacyDelegation && (
                            <span
                              data-testid={`collab-thread-legacy-${thread.collabThreadId}`}
                              className="rounded-full bg-sunken px-1.5 py-0.2 text-[10px] font-medium text-ink-muted"
                            >
                              旧版只读归档
                            </span>
                          )}
                          {isActiveTopic && thread.status === 'active' && (
                            <span className="rounded-full bg-accent-500/12 px-1.5 py-0.2 text-[10px] font-medium text-accent-600">
                              当前主题
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-ink-muted">
                          <span className="truncate font-medium text-ink-secondary">
                            主题：{topicTitle}
                          </span>
                          <span>·</span>
                          <span className="tabular-nums">{thread.turnCount} 轮</span>
                          <span>·</span>
                          <span className="tabular-nums">记忆 v{thread.memoryVersion}</span>
                        </div>
                      </div>
                      <span
                        className={cn(
                          'shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                          thread.status === 'active'
                            ? 'bg-status-online/12 text-status-online-ink'
                            : thread.status === 'closed_revoked'
                              ? 'bg-status-error/10 text-status-error-ink'
                              : 'bg-sunken text-ink-secondary'
                        )}
                      >
                        {thread.status === 'active'
                          ? '活跃'
                          : thread.status === 'closed_revoked'
                            ? '已撤权'
                            : '已归档'}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}

          {/* Selected Thread Detail Panel */}
          {selectedThread && (
            <section
              aria-label="协作线程详情"
              data-testid={`collab-thread-detail-${selectedThread.collabThreadId}`}
              className="space-y-3 rounded-2xl border border-line bg-main p-3.5 shadow-soft"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <h3 className="truncate text-[13.5px] font-semibold text-ink">
                    {selectedThread.topicLabel || selectedThread.topicKey}
                  </h3>
                  <p className="mt-0.5 text-[11.5px] text-ink-muted">
                    {selectedThread.callerDisplayName} → {selectedThread.targetDisplayName} ·{' '}
                    {selectedThread.turnCount} 轮 · 记忆 v{selectedThread.memoryVersion}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {selectedThread.status === 'active' && !selectedThread.legacyDelegation && (
                    <>
                      <Button
                        size="sm"
                        variant="secondary"
                        data-testid={`collab-thread-use-topic-${selectedThread.collabThreadId}`}
                        onClick={() => {
                          setConversationCollabTopic(sourceConversationId, {
                            topicKey: selectedThread.topicKey,
                            ...(selectedThread.topicLabel
                              ? { topicLabel: selectedThread.topicLabel }
                              : {})
                          })
                        }}
                      >
                        用于本会话
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={mutatingThreadId === selectedThread.collabThreadId}
                        data-testid={`collab-thread-archive-btn-${selectedThread.collabThreadId}`}
                        onClick={() => void handleArchive(selectedThread)}
                      >
                        <Archive className="size-3.5" aria-hidden />
                        {mutatingThreadId === selectedThread.collabThreadId ? '归档中…' : '归档主题'}
                      </Button>
                    </>
                  )}
                  {selectedThread.status === 'archived' && !selectedThread.legacyDelegation && (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={mutatingThreadId === selectedThread.collabThreadId}
                      data-testid={`collab-thread-reopen-btn-${selectedThread.collabThreadId}`}
                      onClick={() => void handleReopen(selectedThread)}
                    >
                      <RotateCcw className="size-3.5" aria-hidden />
                      {mutatingThreadId === selectedThread.collabThreadId ? '重开中…' : '重开主题'}
                    </Button>
                  )}
                </div>
              </div>

              {selectedThread.legacyDelegation && (
                <p
                  data-testid="collab-legacy-readonly-notice"
                  className="rounded-xl bg-sunken/70 px-3 py-2 text-[11.5px] text-ink-secondary"
                >
                  此记录为旧版委派会话的只读归档，不可直接重开；如需继续讨论，请点击右上角「开启新主题」。
                </p>
              )}

              {selectedThread.status === 'closed_revoked' && (
                <p className="inline-flex items-center gap-1.5 rounded-xl bg-status-error/10 px-3 py-2 text-[11.5px] text-status-error-ink">
                  <ShieldAlert className="size-3.5 shrink-0" aria-hidden />
                  <span>
                    该协作线程已因权限变更或隔离被永久关闭（只读留档）
                    {selectedThread.revokedReason ? `：${selectedThread.revokedReason}` : ''}
                  </span>
                </p>
              )}

              {detailLoading ? (
                <div className="flex items-center gap-2 py-4 text-[12px] text-ink-muted">
                  <Loader2
                    className="size-3.5 animate-spin motion-reduce:animate-none"
                    aria-hidden
                  />
                  加载线程上下文与轮次记录…
                </div>
              ) : detailError ? (
                <p role="alert" className="text-[12px] text-status-error-ink">
                  {detailError}
                </p>
              ) : detail ? (
                <div className="space-y-3">
                  {/* Thread Memory Summary */}
                  {detail.memory && detail.memory.entries.length > 0 && (
                    <CollapsibleSection
                      id={`collab-memory:${selectedThread.collabThreadId}`}
                      variant="inline"
                      defaultOpen={true}
                      keepMounted={false}
                      title={`连续上下文摘要（v${detail.memory.version} · ${detail.memory.entries.length} 轮）`}
                      bodyClassName="space-y-2 bg-surface/60 text-[11.5px]"
                    >
                      <ul className="space-y-2">
                        {detail.memory.entries.map((entry) => (
                          <li
                            key={entry.entryId}
                            data-testid={`collab-memory-entry-${entry.turnIndex}`}
                            className="rounded-lg border border-line/70 bg-main p-2"
                          >
                            <div className="flex items-center justify-between text-[10.5px] text-ink-muted">
                              <span className="font-medium text-ink-secondary">
                                第 {entry.turnIndex} 轮
                              </span>
                              <span className="font-mono">{entry.runId}</span>
                            </div>
                            <p className="mt-1 text-ink">
                              <span className="text-ink-muted">问：</span>
                              {entry.coreQuestion}
                            </p>
                            <p className="mt-0.5 text-ink-secondary">
                              <span className="text-ink-muted">答：</span>
                              {entry.coreAnswer}
                            </p>
                            {entry.constraints.length > 0 && (
                              <p className="mt-1 text-[10.5px] text-ink-muted">
                                约束：{entry.constraints.join('；')}
                              </p>
                            )}
                            {entry.decisions.length > 0 && (
                              <p className="mt-0.5 text-[10.5px] text-ink-muted">
                                结论：{entry.decisions.join('；')}
                              </p>
                            )}
                          </li>
                        ))}
                      </ul>
                    </CollapsibleSection>
                  )}

                  {/* Chronological Run Turns */}
                  <div className="space-y-2">
                    <h4 className="flex items-center gap-1.5 text-[11.5px] font-semibold text-ink-secondary">
                      <Clock className="size-3.5" aria-hidden />
                      轮次记录（{detail.runs.length}）
                    </h4>
                    {detail.runs.length === 0 ? (
                      <p className="text-[11.5px] text-ink-muted">该主题尚无运行记录。</p>
                    ) : (
                      <div className="space-y-2">
                        {detail.runs.map((r) => (
                          <FriendCollabRunCard
                            key={r.runId}
                            run={r}
                            thread={detail.thread}
                            onCancelRun={handleCancelFromDrawer}
                            onRetryRun={handleRetryFromDrawer}
                            onFetchMediaBlob={handleFetchArtifactFromDrawer}
                            testIdPrefix="collab-history-run-card"
                          />
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ) : null}
            </section>
          )}
        </div>
      </div>
    </div>
  )
}
