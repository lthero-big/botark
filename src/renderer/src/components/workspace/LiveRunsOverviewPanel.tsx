import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import * as RadixDialog from '@radix-ui/react-dialog'
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Coffee,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Square,
  WifiOff,
  Wrench
} from 'lucide-react'
import { isFriendCollabRunActive, type FriendCollabRun } from '@shared/hub/friendCollab'
import type { DesktopLiveRunStopResult, DesktopLiveRunView } from '@shared/dispatchMcp'
import { OpenSidebarButton } from '@/components/layout/OpenSidebarButton'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { IconButton } from '@/components/ui/IconButton'
import {
  CancelCollabRunButton,
  formatCollabDuration,
  formatCollabIdleLabel,
  formatFriendCollabStageLabel
} from '@/components/hub-client/FriendCollabUI'
import { CollabMediaDeliveryBadges } from '@/components/hub-client/CollabMediaAttachments'
import { cn } from '@/lib/cn'
import { useLocale, useT } from '@/lib/i18n'
import { isKnownPlatformId } from '@/lib/platformCapabilities'
import { RoomAvatarCluster } from '@/rooms/RoomAvatarCluster'
import { useRooms } from '@/rooms/roomStore'
import {
  acquireDesktopLiveRunsSync,
  refreshDesktopLiveRuns,
  stopDesktopLiveRun,
  useDesktopLiveRunsStore
} from '@/services/desktopLiveRunsSync'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import type { Bot } from '@/types'
import {
  FRIEND_COLLAB_STUCK_THRESHOLD_MS,
  getFriendCollabRunIdleMs,
  isFriendCollabRunStuck
} from '@/workspace/liveRunsModel'
import {
  desktopRunPhaseKey,
  desktopRunPlatformLabel,
  formatDesktopRunElapsed,
  isDesktopRunStuck,
  jumpToDesktopLiveRun,
  resolveDesktopRunTarget,
  sortDesktopLiveRuns
} from '@/workspace/desktopLiveRunsModel'

const PHASE_TONE: Record<DesktopLiveRunView['phase'], string> = {
  queued: 'bg-sunken text-ink-secondary',
  connecting: 'bg-status-busy/12 text-status-busy-ink',
  streaming: 'bg-status-online/10 text-status-online-ink',
  waiting_tool: 'bg-status-busy/12 text-status-busy-ink',
  waiting_approval: 'bg-status-attention/12 text-status-attention-ink',
  retrying: 'bg-status-attention/12 text-status-attention-ink'
}

function PhaseIcon({ phase }: { phase: DesktopLiveRunView['phase'] }) {
  const cls = 'size-3 shrink-0'
  switch (phase) {
    case 'waiting_approval':
      return <ShieldAlert className={cls} aria-hidden />
    case 'waiting_tool':
      return <Wrench className={cls} aria-hidden />
    case 'retrying':
      return <WifiOff className={cls} aria-hidden />
    case 'queued':
      return <Activity className={cls} aria-hidden />
    default:
      return <Loader2 className={cn(cls, 'animate-spin')} aria-hidden />
  }
}

/** 1s ticking clock for live elapsed/stuck updates; pauses while the window is hidden and cleans up on unmount. */
function useTickingClock(enabled: boolean, intervalMs = 1000): number {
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
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [enabled, intervalMs])
  return now
}

export interface StopLiveRunDialogProps {
  run: DesktopLiveRunView | undefined
  open: boolean
  /** False when the run already left the registry while the confirmation was open. */
  stillActive: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: (run: DesktopLiveRunView) => Promise<DesktopLiveRunStopResult>
  /** The Stop button that opened the dialog; focus returns here on close when it is still mounted. */
  returnFocusRef?: RefObject<HTMLElement | null>
  /** Focused on close when the originating Stop button is no longer mounted. */
  fallbackFocusRef?: RefObject<HTMLElement | null>
}

export function StopLiveRunDialog({
  run,
  open,
  stillActive,
  onOpenChange,
  onConfirm,
  returnFocusRef,
  fallbackFocusRef
}: StopLiveRunDialogProps) {
  const t = useT()
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState('')
  const cancelRef = useRef<HTMLButtonElement>(null)
  // Radix keeps the dialog mounted during its exit animation with pointer-events re-enabled,
  // so guard synchronously against rapid double-clicks dispatching stop twice (#272 pattern).
  const sentRef = useRef(false)

  useEffect(() => {
    if (!open) return
    sentRef.current = false
    setStopping(false)
    setError('')
  }, [open, run?.runId])

  const name = run?.botName ?? ''

  const confirm = () => {
    if (!open || !run || !stillActive || sentRef.current) return
    sentRef.current = true
    setStopping(true)
    setError('')
    void onConfirm(run)
      .then((result) => {
        if (result.ok || result.code === 'not_found') {
          onOpenChange(false)
          return
        }
        sentRef.current = false
        setStopping(false)
        setError(t('liveRunsOverview.stopFailed'))
      })
      .catch(() => {
        sentRef.current = false
        setStopping(false)
        setError(t('liveRunsOverview.stopFailed'))
      })
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && stopping) return
        onOpenChange(next)
      }}
      title={t('liveRunsOverview.stopTitle')}
      description={t('liveRunsOverview.stopDescription', { name })}
      showDescription
      className="w-[min(92vw,420px)]"
      onOpenAutoFocus={(event) => {
        event.preventDefault()
        cancelRef.current?.focus()
      }}
      onCloseAutoFocus={(event) => {
        const trigger = returnFocusRef?.current
        if (trigger && trigger.isConnected !== false) {
          event.preventDefault()
          trigger.focus()
          return
        }
        const fallback = fallbackFocusRef?.current
        if (fallback) {
          event.preventDefault()
          fallback.focus()
        }
      }}
      footer={
        <>
          <RadixDialog.Close asChild>
            <Button ref={cancelRef} variant="secondary" disabled={stopping} data-testid="live-run-cancel-stop">
              {t('liveRunsOverview.stopCancel')}
            </Button>
          </RadixDialog.Close>
          <Button
            variant="danger-confirm"
            data-testid="live-run-confirm-stop"
            disabled={!run || !stillActive || stopping}
            aria-label={t('liveRunsOverview.stopRun', { name })}
            onClick={confirm}
          >
            <Square className="size-3.5" aria-hidden />
            {stopping ? t('liveRunsOverview.stopping') : t('liveRunsOverview.stopConfirm')}
          </Button>
        </>
      }
    >
      <div className="rounded-xl border border-line bg-surface px-3 py-2.5">
        <p className="truncate text-[13px] font-medium text-ink">{name}</p>
        {run && (
          <p className="mt-0.5 truncate text-[11.5px] text-ink-muted">
            {desktopRunPlatformLabel(run.platformId)} · {t(desktopRunPhaseKey(run.phase))}
          </p>
        )}
      </div>
      {run && !stillActive && (
        <p role="status" className="mt-2.5 text-[12px] text-ink-muted">
          {t('liveRunsOverview.alreadyFinished')}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2.5 text-[12px] text-status-error-ink">
          {error}
        </p>
      )}
    </Dialog>
  )
}

interface LiveRunOverviewRowProps {
  run: DesktopLiveRunView
  bot?: Bot
  roomTitle?: string
  roomExists: boolean
  targetExists: boolean
  now: number
  stuckThresholdMs: number
  stopping: boolean
  onRequestStop: (run: DesktopLiveRunView, trigger: HTMLElement | null) => void
  onJump: (run: DesktopLiveRunView) => void
}

const LiveRunOverviewRow = memo(function LiveRunOverviewRow({
  run,
  bot,
  roomTitle,
  roomExists,
  targetExists,
  now,
  stuckThresholdMs,
  stopping,
  onRequestStop,
  onJump
}: LiveRunOverviewRowProps) {
  const t = useT()
  const locale = useLocale()
  const room = useRooms((s) => (run.kind === 'room' && run.roomId ? s.rooms.find((r) => r.id === run.roomId) : undefined))
  const stuck = isDesktopRunStuck(run, now, stuckThresholdMs)
  const elapsed = formatDesktopRunElapsed(run, now, locale)
  const platform = desktopRunPlatformLabel(run.platformId)
  const contextLabel =
    run.kind === 'room'
      ? roomExists && roomTitle
        ? t('liveRunsOverview.room', { name: roomTitle })
        : t('liveRunsOverview.deletedRoom')
      : t('liveRunsOverview.directChat')
  const jumpName = run.kind === 'room' ? roomTitle || run.botName : run.botName

  return (
    <li
      data-testid={`live-run-${run.runId}`}
      data-phase={run.phase}
      data-stuck={stuck ? 'true' : 'false'}
      className={cn(
        'rounded-2xl border bg-surface p-3.5 shadow-soft',
        stuck ? 'border-status-attention/40' : 'border-line'
      )}
    >
      <div className="flex items-start gap-2.5">
        {run.kind === 'room' && room ? (
          <RoomAvatarCluster members={room.members} size="md" />
        ) : (
          <BotAvatar
            seed={run.botId || run.runId}
            avatar={bot?.avatar}
            avatarShape={bot?.avatarShape}
            avatarColor={bot?.avatarColor}
            platformId={bot?.platformId ?? (run.platformId as Bot['platformId'])}
            size="md"
            isWorking={!stuck}
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <p className="truncate text-[13.5px] leading-5 font-medium text-ink">{run.botName}</p>
              <span
                data-testid="live-run-platform"
                className="shrink-0 rounded-full bg-sunken px-1.5 py-0.5 text-[10.5px] leading-3.5 font-medium text-ink-secondary"
              >
                {platform}
              </span>
            </div>
            <span
              data-testid="live-run-elapsed"
              className="shrink-0 text-[11px] text-ink-muted tabular-nums"
              aria-label={t('liveRunsOverview.elapsed', { elapsed })}
            >
              {elapsed}
            </span>
          </div>

          <p className="mt-0.5 truncate text-[11.5px] text-ink-muted" data-testid="live-run-context">
            {contextLabel}
          </p>

          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span
              data-testid="live-run-phase"
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10.5px] leading-3.5 font-medium',
                PHASE_TONE[run.phase]
              )}
            >
              <PhaseIcon phase={run.phase} />
              {t(desktopRunPhaseKey(run.phase))}
            </span>
            {stuck && (
              <span
                role="status"
                data-testid="live-run-stuck"
                className="inline-flex items-center gap-1 rounded-full bg-status-attention/15 px-1.5 py-0.5 text-[10.5px] leading-3.5 font-semibold text-status-attention-ink"
              >
                <AlertTriangle className="size-3 shrink-0" aria-hidden />
                {t('liveRunsOverview.stuck')}
              </span>
            )}
          </div>

          {run.lastSummary && (
            <p data-testid="live-run-summary" className="mt-1.5 line-clamp-2 text-[12px] leading-4 text-ink-secondary">
              {run.lastSummary}
            </p>
          )}

          <div className="mt-2.5 flex items-center justify-end gap-1.5">
            <Button
              size="sm"
              variant="ghost"
              disabled={stopping}
              data-testid={`live-run-stop-${run.runId}`}
              aria-label={t('liveRunsOverview.stopRun', { name: run.botName })}
              onClick={(event) => onRequestStop(run, event.currentTarget)}
            >
              <Square className="size-3" aria-hidden />
              {t('liveRunsOverview.stop')}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              data-testid={`live-run-jump-${run.runId}`}
              aria-label={t('liveRunsOverview.jumpTo', { name: jumpName })}
              aria-disabled={!targetExists || undefined}
              onClick={() => onJump(run)}
            >
              {t('liveRunsOverview.jump')}
              <ArrowRight className="size-3.5" aria-hidden />
            </Button>
          </div>
        </div>
      </div>
    </li>
  )
})

export interface LiveRunsOverviewPanelProps {
  /** Injected clock for deterministic tests; production ticks every second while runs are active. */
  now?: number
  onStop?: (run: DesktopLiveRunView) => Promise<DesktopLiveRunStopResult>
  onJump?: (run: DesktopLiveRunView) => boolean | void
  onRefresh?: () => Promise<void> | void
  /** Set false in tests that drive the store directly without an IPC subscription. */
  sync?: boolean
}

export function LiveRunsOverviewPanel(props: LiveRunsOverviewPanelProps) {
  const { now: nowProp, onStop, onJump, onRefresh, sync = true } = props
  const t = useT()
  const runs = useDesktopLiveRunsStore((s) => s.runs)
  const stuckThresholdMs = useDesktopLiveRunsStore((s) => s.stuckThresholdMs)
  const activeHubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const cancelFriendCollabRun = useHubConnectionStore((s) => s.cancelFriendCollabRun)
  const refreshCollabState = useHubConnectionStore((s) => s.refreshCollabState)
  const selectHubConversation = useHubConnectionStore((s) => s.selectConversation)
  const setActiveSurface = useUnifiedSurfaceStore((s) => s.setActiveSurface)
  const bots = useBotStore((s) => s.bots)
  const rooms = useRooms((s) => s.rooms)
  const [pendingStop, setPendingStop] = useState<DesktopLiveRunView | undefined>(undefined)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [notice, setNotice] = useState('')
  const triggerRef = useRef<HTMLElement | null>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)

  const activeCollabRuns = useMemo<FriendCollabRun[]>(
    () => (activeHubScope?.collabRuns ?? []).filter((r) => isFriendCollabRunActive(r.state)),
    [activeHubScope?.collabRuns]
  )
  const collabThreadsById = useMemo(
    () => new Map((activeHubScope?.collabThreads ?? []).map((t) => [t.collabThreadId, t])),
    [activeHubScope?.collabThreads]
  )

  useEffect(() => {
    if (!sync) return
    return acquireDesktopLiveRunsSync()
  }, [sync])

  const tickNow = useTickingClock(
    nowProp === undefined && (runs.length > 0 || activeCollabRuns.length > 0)
  )
  const now = nowProp ?? tickNow

  const sortedRuns = useMemo(() => sortDesktopLiveRuns(runs, now, stuckThresholdMs), [runs, now, stuckThresholdMs])
  const totalRunCount = sortedRuns.length + activeCollabRuns.length
  const collabStuckThreshold = stuckThresholdMs || FRIEND_COLLAB_STUCK_THRESHOLD_MS
  const stuckCount = useMemo(
    () =>
      sortedRuns.filter((run) => isDesktopRunStuck(run, now, stuckThresholdMs)).length +
      activeCollabRuns.filter((run) => isFriendCollabRunStuck(run, now, collabStuckThreshold))
        .length,
    [sortedRuns, activeCollabRuns, now, stuckThresholdMs, collabStuckThreshold]
  )
  const botsById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots])

  const handleJumpCollabRun = useCallback(
    (run: FriendCollabRun) => {
      setNotice('')
      useBotStore.setState({
        settingsOpen: false,
        canvasOpen: false,
        liveRunsOpen: false,
        webSessionOpen: false,
        webSessionTargetUrl: null
      })
      setActiveSurface('hub-conversation')
      void selectHubConversation(run.sourceConversationId)
    },
    [selectHubConversation, setActiveSurface]
  )

  const handleCancelCollabRun = useCallback(
    async (runId: string) => {
      await cancelFriendCollabRun(runId, 'user_stopped_from_live_runs_overview')
    },
    [cancelFriendCollabRun]
  )

  const handleRequestStop = useCallback((run: DesktopLiveRunView, trigger: HTMLElement | null) => {
    triggerRef.current = trigger
    setNotice('')
    setPendingStop(run)
    setDialogOpen(true)
  }, [])

  const handleConfirmStop = useCallback(
    async (run: DesktopLiveRunView): Promise<DesktopLiveRunStopResult> => {
      setStoppingIds((prev) => new Set(prev).add(run.runId))
      try {
        return await (onStop ?? ((target: DesktopLiveRunView) => stopDesktopLiveRun(target.runId)))(run)
      } finally {
        setStoppingIds((prev) => {
          if (!prev.has(run.runId)) return prev
          const next = new Set(prev)
          next.delete(run.runId)
          return next
        })
      }
    },
    [onStop]
  )

  const handleJump = useCallback(
    (run: DesktopLiveRunView) => {
      setNotice('')
      const result = (onJump ?? ((target: DesktopLiveRunView) => jumpToDesktopLiveRun(target)))(run)
      if (result === false) setNotice(t('liveRunsOverview.targetMissing'))
    },
    [onJump, t]
  )

  const pendingStillActive = Boolean(pendingStop && runs.some((run) => run.runId === pendingStop.runId))

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-main">
      <PaneHeader className="justify-between border-b border-line px-4">
        <div className="flex min-w-0 items-center gap-2">
          <OpenSidebarButton />
          <Activity className="size-[18px] shrink-0 text-status-busy-ink" aria-hidden />
          <h1 ref={headingRef} tabIndex={-1} className="truncate text-[15px] font-semibold tracking-tight text-ink outline-none">
            {t('liveRunsOverview.title')}
          </h1>
          <span
            data-testid="live-runs-count"
            className="rounded-full bg-sunken px-1.5 py-0.5 text-[11px] leading-3.5 font-medium text-ink-secondary tabular-nums"
          >
            {totalRunCount}
          </span>
          {stuckCount > 0 && (
            <span
              data-testid="live-runs-stuck-count"
              className="rounded-full bg-status-attention/15 px-1.5 py-0.5 text-[11px] leading-3.5 font-semibold text-status-attention-ink tabular-nums"
            >
              {t('liveRunsOverview.stuckCount', { count: stuckCount })}
            </span>
          )}
        </div>
        <IconButton
          label={t('liveRunsOverview.refresh')}
          data-testid="live-runs-refresh"
          onClick={() => {
            void (onRefresh ?? refreshDesktopLiveRuns)()
            if (activeHubScope?.collabSupported !== false) {
              void refreshCollabState()
            }
          }}
        >
          <RefreshCw />
        </IconButton>
      </PaneHeader>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
        <div className="mx-auto flex max-w-[760px] flex-col gap-3">
          {notice && (
            <p
              role="status"
              data-testid="live-runs-notice"
              className="rounded-xl bg-status-attention/10 px-3 py-2 text-[12px] text-status-attention-ink"
            >
              {notice}
            </p>
          )}
          {totalRunCount === 0 ? (
            <div
              data-testid="live-runs-empty"
              className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-line bg-surface/60 px-4 py-12 text-center"
            >
              <span className="grid size-10 place-items-center rounded-full bg-sunken text-ink-muted">
                <Coffee className="size-5" aria-hidden />
              </span>
              <p className="mt-2.5 text-[13.5px] font-medium text-ink">{t('liveRunsOverview.empty')}</p>
              <p className="mt-0.5 max-w-[340px] text-[12px] leading-5 text-ink-muted">
                {t('liveRunsOverview.emptyHint')}
              </p>
            </div>
          ) : (
            <ul aria-label={t('liveRunsOverview.listLabel')} className="flex list-none flex-col gap-2.5 p-0">
              {activeCollabRuns.map((run) => {
                const thread = collabThreadsById.get(run.collabThreadId)
                const topicDisplay = thread?.topicLabel || run.topicKey
                const idleMs = getFriendCollabRunIdleMs(run, now)
                const stuck = isFriendCollabRunStuck(run, now, collabStuckThreshold)
                const elapsed = formatCollabDuration(run.startedAtMs ?? run.createdAtMs, now) ?? '0s'
                const stageText = formatFriendCollabStageLabel(run.state, run.stageLabel)
                const targetPlatform = isKnownPlatformId(run.targetRoute?.providerId)
                  ? run.targetRoute.providerId
                  : 'gemini'
                const runLabel = `${run.callerDisplayName} → ${run.targetDisplayName}`
                return (
                  <li
                    key={`collab:${run.runId}`}
                    data-testid={`live-run-collab-${run.runId}`}
                    data-phase={run.state}
                    data-stuck={stuck ? 'true' : 'false'}
                    className={cn(
                      'rounded-2xl border bg-surface p-3.5 shadow-soft',
                      stuck ? 'border-status-attention/40' : 'border-line'
                    )}
                  >
                    <div className="flex items-start gap-2.5">
                      <BotAvatar
                        seed={run.targetRouteKey || run.runId}
                        platformId={targetPlatform}
                        size="md"
                        isWorking={!stuck}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <p className="truncate text-[13.5px] leading-5 font-medium text-ink">
                              {run.callerDisplayName} → {run.targetDisplayName}
                              {run.targetAccountAlias ? `（${run.targetAccountAlias}）` : ''}
                            </p>
                            <span className="shrink-0 rounded-full bg-sunken px-1.5 py-0.5 text-[10.5px] leading-3.5 font-medium text-ink-secondary">
                              后台好友协作
                            </span>
                          </div>
                          <span className="shrink-0 text-[11px] text-ink-muted tabular-nums">
                            {elapsed}
                          </span>
                        </div>
                        <p className="mt-0.5 truncate text-[11.5px] text-ink-muted">
                          主题：{topicDisplay} · 第 {run.turnIndex} 轮
                        </p>
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          <span className="inline-flex items-center gap-1 rounded-full bg-status-busy/12 px-1.5 py-0.5 text-[10.5px] leading-3.5 font-medium text-status-busy-ink">
                            <Loader2
                              className="size-3 shrink-0 animate-spin motion-reduce:animate-none"
                              aria-hidden
                            />
                            {stageText}
                          </span>
                          <CollabMediaDeliveryBadges
                            run={run}
                            testIdPrefix="live-run-collab-media"
                          />
                          {stuck && (
                            <span
                              role="status"
                              data-testid={`live-run-collab-stuck-${run.runId}`}
                              className="inline-flex items-center gap-1 rounded-full bg-status-attention/15 px-1.5 py-0.5 text-[10.5px] leading-3.5 font-semibold text-status-attention-ink"
                            >
                              <AlertTriangle className="size-3 shrink-0" aria-hidden />
                              已无进展 {formatCollabIdleLabel(idleMs)}
                            </span>
                          )}
                        </div>
                        {run.coreQuestion && (
                          <p className="mt-1.5 line-clamp-2 text-[12px] leading-4 text-ink-secondary">
                            {run.coreQuestion}
                          </p>
                        )}
                        <div className="mt-2.5 flex items-center justify-end gap-1.5">
                          <CancelCollabRunButton
                            runId={run.runId}
                            runLabel={runLabel}
                            onCancel={handleCancelCollabRun}
                            compact
                          />
                          <Button
                            size="sm"
                            variant="secondary"
                            data-testid={`live-run-collab-jump-${run.runId}`}
                            onClick={() => handleJumpCollabRun(run)}
                          >
                            {t('liveRunsOverview.jump')}
                            <ArrowRight className="size-3.5" aria-hidden />
                          </Button>
                        </div>
                      </div>
                    </div>
                  </li>
                )
              })}
              {sortedRuns.map((run) => {
                const target = resolveDesktopRunTarget(run, { bots, rooms })
                return (
                  <LiveRunOverviewRow
                    key={run.runId}
                    run={run}
                    bot={botsById.get(run.botId)}
                    roomTitle={target.kind === 'room' ? target.room?.title : undefined}
                    roomExists={target.kind === 'room' && target.exists}
                    targetExists={target.exists}
                    now={now}
                    stuckThresholdMs={stuckThresholdMs}
                    stopping={stoppingIds.has(run.runId)}
                    onRequestStop={handleRequestStop}
                    onJump={handleJump}
                  />
                )
              })}
            </ul>
          )}
        </div>
      </div>

      <StopLiveRunDialog
        run={pendingStop}
        open={dialogOpen}
        stillActive={pendingStillActive}
        onOpenChange={setDialogOpen}
        onConfirm={handleConfirmStop}
        returnFocusRef={triggerRef}
        fallbackFocusRef={headingRef}
      />
    </div>
  )
}
