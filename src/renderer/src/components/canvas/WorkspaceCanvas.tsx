import { useCallback, useMemo, useState, type KeyboardEvent } from 'react'
import { Check, ChevronDown, ChevronRight, Coffee, Globe, MonitorOff, Plus, Search, Send, Server, Users, Wifi, WifiOff } from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import { resolveBotAvailability, resolveHubBotAvailability } from '@shared/hub/botAvailability'
import { buildBotRouteKey } from '@shared/richMessage'
import { BotAvailabilityBadge } from '@/components/hub-client/BotAvailabilityBadge'
import { ParallelDelegationInspectorSection } from '@/components/hub-client/ParallelDelegationBatchCard'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { AccountAvatar, BotAvatar } from '@/components/ui/Avatar'
import { ArkPromptSparkSvg, ArkRelayOrbSvg, ArkWorkspaceVaultSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { SegmentedControl, type SegmentedOption } from '@/components/ui/SegmentedControl'
import { cn } from '@/lib/cn'
import { desktopCopy, desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { formatConversationPreviewText } from '@/lib/hubMessageParser'
import { isKnownPlatformId } from '@/lib/platformCapabilities'
import { shortcutLabel } from '@/lib/shortcuts'
import { submitCanvasBrief, openCanvasSource } from './canvasNavigation'
import { ArtifactsGallery } from './ArtifactsGallery'
import { NeedsYouCard } from './NeedsYouCard'
import { WorkingNowCard } from './WorkingNowCard'
import { useWorkspaceApprovals } from './useWorkspaceApprovals'
import { ScheduledPromptsCard } from '@/components/schedules/ScheduledPromptsCard'
import { LiveRunsPanel } from '@/components/workspace/LiveRunsPanel'
import { QuotaOverviewStrip } from '@/components/workspace/QuotaOverviewStrip'
import { collectWorkspaceDecisionItems, WorkspaceDecisionInbox } from '@/components/workspace/DecisionInbox'
import { WorkspaceRoomsCard } from './WorkspaceRoomsCard'
import { useNormalizedQuotas, useQuotaSnapshots } from '@/components/workspace/quotaSnapshotStore'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { useRooms } from '@/rooms/roomStore'
import {
  collectArtifacts,
  collectNeedsYou,
  collectWorkingNow,
  memoizeWorkspaceSelector,
  summarizeCanvas,
  type ArtifactItem,
  type CollectArtifactsInput,
  type CollectNeedsYouInput,
  type CollectWorkingNowInput,
  type NeedsYouItem,
  type WorkingItem
} from '@/workspace/canvasModel'
import type { BotAccount } from '@/types'
import type { DecisionItem } from '@/workspace/decisionsModel'
import {
  buildBriefTargets,
  canSubmitBrief,
  formatCanvasSummaryLine,
  needsYouSource,
  pickDefaultBriefTargetKey,
  resolveBriefTarget,
  resolveNeedsYouSourceName,
  type CanvasLens
} from './canvasView'

const selectNeedsYou = memoizeWorkspaceSelector((input: CollectNeedsYouInput) => collectNeedsYou(input))
const selectWorkingNow = memoizeWorkspaceSelector((input: CollectWorkingNowInput) => collectWorkingNow(input))
const selectArtifacts = memoizeWorkspaceSelector((input: CollectArtifactsInput) => collectArtifacts(input))
const selectSummary = memoizeWorkspaceSelector(
  (input: {
    needsYou: readonly NeedsYouItem[]
    working: readonly WorkingItem[]
    artifacts: readonly ArtifactItem[]
    accounts: Record<string, BotAccount>
  }) => summarizeCanvas(input)
)

function QuickBriefComposer() {
  useDesktopLocale()
  const bots = useBotStore((s) => s.bots)
  const rooms = useRooms((s) => s.rooms)
  const selectedBotId = useBotStore((s) => s.selectedBotId)
  const [chosenKey, setChosenKey] = useState('')
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string>()

  const targets = useMemo(() => buildBriefTargets(bots, rooms), [bots, rooms])
  const fallbackKey = pickDefaultBriefTargetKey(bots, rooms, selectedBotId) ?? ''
  const targetKey = resolveBriefTarget(chosenKey, targets) ? chosenKey : fallbackKey
  const target = resolveBriefTarget(targetKey, targets)
  const ready = canSubmitBrief(draft, target) && !sending

  const send = useCallback(async () => {
    if (!target || !draft.trim() || sending) return
    setSending(true)
    setError(undefined)
    try {
      await submitCanvasBrief(target, draft)
      setDraft('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSending(false)
    }
  }, [target, draft, sending])

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    void send()
  }

  return (
    <section className="rounded-2xl border border-line bg-surface p-3.5 shadow-soft">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink">
          <ArkPromptSparkSvg className="size-4 text-accent-600" />
          {desktopCopy('快速下达任务', 'Quick brief')}
        </span>
        <label className="relative ml-auto inline-flex items-center">
          <span className="sr-only">{desktopCopy('选择接收方', 'Choose recipient')}</span>
          <select
            value={targetKey}
            onChange={(event) => setChosenKey(event.target.value)}
            aria-label={desktopCopy('选择接收方', 'Choose recipient')}
            className="h-7 max-w-[220px] appearance-none truncate rounded-full border border-line bg-surface pr-7 pl-2.5 text-[12px] font-medium text-ink outline-none hover:bg-hover focus:border-accent-300"
          >
            {bots.length > 0 && (
              <optgroup label={desktopCopy('Bots', 'Bots')}>
                {bots.map((bot) => (
                  <option key={bot.id} value={`bot:${bot.id}`}>
                    {bot.name}
                  </option>
                ))}
              </optgroup>
            )}
            {rooms.length > 0 && (
              <optgroup label={desktopCopy('协作房间', 'Rooms')}>
                {rooms.map((room) => (
                  <option key={room.id} value={`room:${room.id}`}>
                    {room.title}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2 size-3.5 text-ink-muted" aria-hidden />
        </label>
      </div>
      <textarea
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        rows={2}
        placeholder={
          target?.kind === 'room'
            ? desktopCopy('给房间下达任务，可用 @成员名 指定协作者…', 'Brief the room; use @member to direct a collaborator…')
            : desktopCopy('想让 Bot 帮你做什么？', 'What would you like this bot to work on?')
        }
        aria-label={desktopCopy('任务内容', 'Brief message')}
        className="mt-2.5 w-full resize-none rounded-xl border border-line bg-sunken/30 px-3 py-2 text-[13px] leading-5 text-ink outline-none placeholder:text-ink-faint focus:border-accent-300 focus:bg-surface focus:ring-3 focus:ring-accent-100"
      />
      <div className="mt-2 flex items-center justify-end gap-2">
        <Button size="sm" variant="primary" disabled={!ready} onClick={() => void send()}>
          <Send className="size-3.5" aria-hidden />
          {sending ? desktopCopy('发送中…', 'Sending…') : desktopCopy('发送', 'Send')}
        </Button>
      </div>
      {error && <p className="mt-1.5 text-[12px] text-status-error-ink">{desktopNotice(error)}</p>}
    </section>
  )
}

function MultiSourceSyncOverviewCard() {
  const setAddBotOpen = useBotStore((s) => s.setAddBotOpen)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const openHubOpsDrawer = useUnifiedSurfaceStore((s) => s.openHubOpsDrawer)
  const setActiveSurface = useUnifiedSurfaceStore((s) => s.setActiveSurface)
  const hubProfile = useHubConnectionStore((s) => s.getActiveProfile())
  const hubSession = useHubConnectionStore((s) => s.getActiveSession())
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const wsStatus = useHubConnectionStore((s) => s.wsStatus)
  const selectHubConversation = useHubConnectionStore((s) => s.selectConversation)

  const connected = Boolean(hubProfile?.hubId && hubSession && hubScope)
  const nodes = hubScope?.nodes ?? []
  const offlineNodeCount = nodes.filter((n) => n.status !== 'online').length
  const recentSynced = (hubScope?.previews ?? []).slice(0, 4)
  const recentDelegations = (hubScope?.delegations ?? []).slice(0, 4)

  const openSyncedConversation = (conversationId: string) => {
    useBotStore.setState({ settingsOpen: false, canvasOpen: false, liveRunsOpen: false })
    setActiveSurface('hub-conversation')
    void selectHubConversation(conversationId)
  }

  return (
    <section
      className="rounded-2xl border border-line bg-surface p-3.5 shadow-soft"
      data-testid="workspace-sync-overview-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="grid size-7 place-items-center rounded-xl bg-sunken text-ink-secondary">
            {connected ? <Wifi className="size-3.5" aria-hidden /> : <WifiOff className="size-3.5" aria-hidden />}
          </span>
          <div>
            <h3 className="text-[13px] font-semibold text-ink">
              {desktopCopy('多来源会话与执行节点', 'Sessions & nodes')}
            </h3>
            <p className="text-[11px] text-ink-muted">
              {connected && hubProfile
                ? `${hubProfile.displayName} · ${wsStatus === 'connected' ? '实时同步' : '重连中'}`
                : desktopCopy('未连接中央服务器', 'Not connected to a central Hub')}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {connected && offlineNodeCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-status-error/10 px-2 py-0.5 text-[10.5px] font-medium text-status-error-ink">
              <MonitorOff className="size-3" aria-hidden />
              节点离线 {offlineNodeCount} · 云端可用
            </span>
          )}
          <Button size="sm" variant="secondary" onClick={() => openHubOpsDrawer('server')}>
            <Server className="size-3.5" aria-hidden />
            {connected ? desktopCopy('服务器与设备', 'Server & devices') : desktopCopy('连接中央服务器', 'Connect server')}
          </Button>
          <Button size="sm" variant="secondary" onClick={() => openHubOpsDrawer('directory')}>
            <Users className="size-3.5" aria-hidden />
            {desktopCopy('Bot 通讯录', 'Bot directory')}
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setSettingsOpen(true, 'proxy-pool')}>
            <Globe className="size-3.5" aria-hidden />
            {desktopCopy('代理处理', 'Proxy pool')}
          </Button>
          <Button size="sm" variant="primary" onClick={() => setAddBotOpen(true)}>
            <Plus className="size-3.5" aria-hidden />
            {desktopCopy('添加 Bot', 'Add Bot')}
          </Button>
        </div>
      </div>

      {recentSynced.length > 0 && hubScope && (
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          {recentSynced.map((conv) => {
            const fullConv = hubScope.conversationsById[conv.conversationId]
            const botP = fullConv?.participants.find((p) => p.kind === 'bot')
            const routeKey = botP?.route ? buildBotRouteKey(botP.route) : undefined
            const dirBot = routeKey
              ? hubScope.bots.find((b) => buildBotRouteKey(b.route) === routeKey)
              : undefined
            const platformId: PlatformId = isKnownPlatformId(botP?.route?.providerId)
              ? botP.route.providerId
              : 'grok'
            const availability =
              conv.kind === 'dm'
                ? dirBot
                  ? resolveHubBotAvailability({
                      bot: dirBot,
                      nodes
                    })
                  : resolveBotAvailability({
                      providerId: platformId,
                      providerAuthState: 'unauthenticated',
                      nodeHealth: 'offline'
                    })
                : null
            return (
              <button
                key={conv.conversationId}
                type="button"
                onClick={() => openSyncedConversation(conv.conversationId)}
                className="press flex items-center gap-2.5 rounded-xl border border-line bg-main px-3 py-2 text-left transition-colors hover:bg-hover"
              >
                <BotAvatar
                  emoji=""
                  seed={routeKey ?? conv.conversationId}
                  platformId={platformId}
                  status={availability && !availability.isAvailable ? 'offline' : 'online'}
                  size="sm"
                  ringClassName="ring-main"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[12.5px] font-semibold text-ink">{conv.title}</span>
                    {availability ? (
                      <BotAvailabilityBadge
                        resolution={availability}
                        variant="compact"
                        className="shrink-0"
                      />
                    ) : (
                      <span className="shrink-0 text-[10.5px] text-ink-muted">群聊</span>
                    )}
                  </div>
                  <p className="mt-0.5 truncate text-[11px] text-ink-muted">
                    {formatConversationPreviewText(conv.lastMessagePreview) || hubProfile?.displayName || hubScope.hubId}
                  </p>
                </div>
                <ChevronRight className="size-3.5 shrink-0 text-ink-faint" aria-hidden />
              </button>
            )
          })}
        </div>
      )}

      {/* Detailed collaboration traces moved to Workbench alongside right inspector */}
      {hubScope?.activeConversationId && (
        <div className="mt-3">
          <ParallelDelegationInspectorSection conversationId={hubScope.activeConversationId} />
        </div>
      )}
      {recentDelegations.length > 0 && (
        <div className="mt-3 border-t border-line pt-2.5" data-testid="workspace-delegations-list">
          <p className="mb-1.5 text-[11.5px] font-medium text-ink-muted">
            {desktopCopy('近期协作轨迹', 'Recent collaborations')} ({hubScope?.delegations.length ?? 0})
          </p>
          <ul className="divide-y divide-line">
            {recentDelegations.map((del) => (
              <li key={del.delegationId}>
                <button
                  type="button"
                  onClick={() => openSyncedConversation(del.sourceConversationId)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-1.5 text-left text-[12px] transition-colors hover:bg-hover"
                >
                  <div className="min-w-0 flex-1">
                    <span className="font-medium text-ink">{del.targetDisplayName}</span>
                    <span className="ml-1.5 truncate text-ink-muted">{del.instruction}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {del.status === 'completed' ? (
                      <span className="text-[11px] text-ink-muted">已完成</span>
                    ) : (
                      <span
                        className={cn(
                          'rounded-full px-1.5 py-0.5 text-[10px] font-medium',
                          del.status === 'revoked'
                            ? 'bg-status-error/10 text-status-error-ink'
                            : 'bg-status-attention/15 text-status-attention-ink'
                        )}
                      >
                        {del.status === 'revoked' ? '已撤权' : '进行中'}
                      </span>
                    )}
                    <ChevronRight className="size-3.5 text-ink-faint" aria-hidden />
                  </div>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

function AccountsHealthCard({ accounts, workingCount }: { accounts: Record<string, BotAccount>; workingCount: number }) {
  useDesktopLocale()
  const connectAccount = useBotStore((s) => s.connectAccount)
  const all = useMemo(() => Object.values(accounts), [accounts])
  const onlineCount = useMemo(
    () => all.filter((account) => account.status === 'online' || account.status === 'busy' || account.status === 'attention').length,
    [all]
  )
  const errorAccounts = useMemo(() => all.filter((account) => account.status === 'error'), [all])

  return (
    <section className="rounded-2xl border border-line bg-surface p-3.5 shadow-soft">
      <div className="flex items-center justify-between">
        <h3 className="text-[13px] font-semibold text-ink">{desktopCopy('账号状态', 'Accounts')}</h3>
        <span className="text-[11px] text-ink-muted tabular-nums">{all.length}</span>
      </div>
      <div className="mt-2.5 grid grid-cols-3 gap-2">
        <div className="rounded-xl bg-sunken/60 px-2.5 py-2">
          <div className="flex items-center gap-1.5 text-[11px] text-ink-muted">
            <span className="size-1.5 rounded-full bg-status-online" />
            {desktopCopy('在线', 'Online')}
          </div>
          <p className="mt-1 text-[16px] leading-5 font-semibold text-ink tabular-nums">{onlineCount}</p>
        </div>
        <div className="rounded-xl bg-sunken/60 px-2.5 py-2">
          <div className="flex items-center gap-1.5 text-[11px] text-ink-muted">
            <span className={cn('size-1.5 rounded-full bg-status-busy', workingCount > 0 && 'animate-pulse')} />
            {desktopCopy('工作中', 'Working')}
          </div>
          <p className="mt-1 text-[16px] leading-5 font-semibold text-ink tabular-nums">{workingCount}</p>
        </div>
        <div className="rounded-xl bg-sunken/60 px-2.5 py-2">
          <div className="flex items-center gap-1.5 text-[11px] text-ink-muted">
            <span className="size-1.5 rounded-full bg-status-error" />
            {desktopCopy('异常', 'Error')}
          </div>
          <p className="mt-1 text-[16px] leading-5 font-semibold text-ink tabular-nums">{errorAccounts.length}</p>
        </div>
      </div>
      {errorAccounts.length > 0 && (
        <ul className="mt-2.5 flex flex-col gap-1.5">
          {errorAccounts.map((account) => (
            <li key={account.id} className="flex items-center gap-2 rounded-xl border border-line px-2.5 py-2">
              <AccountAvatar name={account.displayName} size="xs" status="error" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12px] font-medium text-ink">{account.label || account.displayName}</p>
                <p className="truncate text-[11px] text-status-error-ink">
                  {desktopNotice(account.statusDetail) || account.handle}
                </p>
              </div>
              <Button
                size="sm"
                variant="secondary"
                disabled={account.pending}
                onClick={() => void connectAccount(account.id)}
              >
                {account.pending ? desktopCopy('连接中…', 'Connecting…') : desktopCopy('重连', 'Reconnect')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

export function WorkspaceCanvas() {
  useDesktopLocale()
  const locale = usePrefsStore((s) => s.locale)
  const lens = useBotStore((s) => s.canvasLens)
  const setLens = useBotStore((s) => s.setCanvasLens)

  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const messages = useBotStore((s) => s.messages)
  const typing = useBotStore((s) => s.typing)
  const activity = useBotStore((s) => s.activity)
  const webSessionByBot = useBotStore((s) => s.webSessionByBot)
  const openPalette = useBotStore((s) => s.openPalette)
  const rooms = useRooms((s) => s.rooms)
  const roomErrors = useRooms((s) => s.errors)
  const speakers = useRooms((s) => s.speakers)
  const turnProgress = useRooms((s) => s.turnProgress)
  const liveReplies = useRooms((s) => s.liveReplies)

  const { approvals, decide, busyKey, error: approvalError } = useWorkspaceApprovals(true)
  const accountList = useMemo(() => Object.values(accounts), [accounts])
  useQuotaSnapshots(accountList, lens === 'overview')
  const { list: quotaList, byAccount: quotaByAccount } = useNormalizedQuotas()

  const needsYou = useMemo(
    () => selectNeedsYou({ bots, accounts, messages, rooms, roomErrors, approvals }),
    [bots, accounts, messages, rooms, roomErrors, approvals]
  )
  const [externalDecisions, setExternalDecisions] = useState<readonly DecisionItem[]>([])
  const decisionItems = useMemo(() => {
    const mapped = collectWorkspaceDecisionItems(approvals)
    const byId = new Map<string, DecisionItem>()
    for (const item of [...mapped, ...externalDecisions]) {
      if (!byId.has(item.id)) byId.set(item.id, item)
    }
    return [...byId.values()]
  }, [approvals, externalDecisions])
  const nonApprovalNeedsYou = useMemo(() => {
    const handledApprovalKeys = new Set(
      decisionItems.map((item) => (item.approvalId ? `${item.accountId}:${item.approvalId}` : item.id))
    )
    return needsYou.filter(
      (item) => item.kind !== 'approval' || !handledApprovalKeys.has(`${item.accountId}:${item.approval.id}`)
    )
  }, [needsYou, decisionItems])
  const working = useMemo(
    () =>
      selectWorkingNow({
        bots,
        accounts,
        messages,
        typing,
        activity,
        rooms,
        speakers,
        turnProgress,
        liveReplies,
        webSessionByBot
      }),
    [bots, accounts, messages, typing, activity, rooms, speakers, turnProgress, liveReplies, webSessionByBot]
  )
  const artifacts = useMemo(() => selectArtifacts({ bots, messages, rooms }), [bots, messages, rooms])
  const summary = useMemo(
    () => selectSummary({ needsYou, working, artifacts, accounts }),
    [needsYou, working, artifacts, accounts]
  )

  const botsById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots])
  const roomsById = useMemo(() => new Map(rooms.map((room) => [room.id, room])), [rooms])

  const handleOpenNeedsYou = useCallback((item: NeedsYouItem) => {
    openCanvasSource(needsYouSource(item))
  }, [])
  const handleOpenWorking = useCallback((item: WorkingItem) => {
    openCanvasSource(item)
  }, [])

  const lensOptions: ReadonlyArray<SegmentedOption<CanvasLens>> = [
    { value: 'overview', label: desktopCopy('总览', 'Overview') },
    {
      value: 'artifacts',
      label: desktopCopy('产物', 'Artifacts'),
      badge: (
        <span className="rounded-full bg-sunken px-1.5 py-0.5 text-[10.5px] leading-3 font-semibold text-ink-secondary tabular-nums">
          {summary.artifactCount}
        </span>
      )
    }
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-main">
      <PaneHeader className="justify-between border-b border-line px-4">
        <div className="flex items-center gap-2">
          <ArkWorkspaceVaultSvg className="size-[18px] text-ink" />
          <h1 className="text-[15px] font-semibold tracking-tight text-ink">{desktopCopy('工作台', 'Workspace')}</h1>
        </div>
        <div className="flex items-center gap-2">
          <SegmentedControl
            size="sm"
            value={lens}
            onValueChange={setLens}
            options={lensOptions}
            aria-label={desktopCopy('工作台视图', 'Workspace view')}
          />
          <IconButton label={desktopCopy('搜索与命令', 'Search & commands')} shortcut={shortcutLabel('K')} onClick={() => openPalette()}>
            <Search />
          </IconButton>
        </div>
      </PaneHeader>

      {lens === 'artifacts' ? (
        <ArtifactsGallery artifacts={artifacts} />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
          <div className="mx-auto flex max-w-[1080px] flex-col gap-5">
            <p className="text-[13px] text-ink-muted">{formatCanvasSummaryLine(summary, locale)}</p>

            <QuickBriefComposer />

            <MultiSourceSyncOverviewCard />

            <WorkspaceRoomsCard />

            <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
              <section className="flex min-w-0 flex-col gap-2.5">
                <div className="flex items-center gap-2 px-0.5">
                  <ArkRelayOrbSvg className="size-4 text-status-attention-ink" />
                  <h3 className="text-[13.5px] font-semibold text-ink">{desktopCopy('待你处理', 'Needs you')}</h3>
                  <span className="rounded-full bg-sunken px-1.5 py-0.5 text-[11px] leading-3.5 font-medium text-ink-secondary tabular-nums">
                    {summary.needsYouCount + externalDecisions.filter((d) => d.status === 'pending').length}
                  </span>
                </div>
                {approvalError && (
                  <p className="rounded-lg bg-status-error/8 px-3 py-2 text-[12px] text-status-error-ink">
                    {desktopNotice(approvalError)}
                  </p>
                )}
                <WorkspaceDecisionInbox
                  approvals={approvals}
                  onExternalItemsChange={setExternalDecisions}
                  showHeader={false}
                  hideWhenEmpty
                />
                {nonApprovalNeedsYou.length === 0 && decisionItems.length === 0 ? (
                  <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-line bg-surface/60 px-4 py-8 text-center">
                    <span className="grid size-9 place-items-center rounded-full bg-sunken text-ink-muted">
                      <Check className="size-4" aria-hidden />
                    </span>
                    <p className="mt-2 text-[13px] font-medium text-ink-secondary">{desktopCopy('暂无待处理事项', 'Nothing needs attention')}</p>
                  </div>
                ) : nonApprovalNeedsYou.length > 0 ? (
                  <div className="flex flex-col gap-2.5">
                    {nonApprovalNeedsYou.map((item) => (
                      <NeedsYouCard
                        key={item.id}
                        item={item}
                        sourceName={resolveNeedsYouSourceName(item, bots, rooms)}
                        busyKey={busyKey}
                        onDecide={decide}
                        onOpen={handleOpenNeedsYou}
                      />
                    ))}
                  </div>
                ) : null}
              </section>

              <div className="flex min-w-0 flex-col gap-5">
                <LiveRunsPanel approvals={approvals} quotas={quotaByAccount} />

                <ScheduledPromptsCard />

                <section className="flex min-w-0 flex-col gap-2.5">
                  <div className="flex items-center gap-2 px-0.5">
                    <span className="size-2 animate-pulse rounded-full bg-status-busy" />
                    <h3 className="text-[13.5px] font-semibold text-ink">{desktopCopy('正在运行', 'Working now')}</h3>
                    <span className="rounded-full bg-sunken px-1.5 py-0.5 text-[11px] leading-3.5 font-medium text-ink-secondary tabular-nums">
                      {summary.workingCount}
                    </span>
                  </div>
                  {working.length === 0 ? (
                    <div className="flex items-center gap-3 rounded-2xl border border-line bg-surface px-3.5 py-3.5 text-ink-muted shadow-soft">
                      <Coffee className="size-4 shrink-0" aria-hidden />
                      <p className="text-[12.5px]">{desktopCopy('当前没有正在运行的任务。', 'No agents are running right now.')}</p>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2.5">
                      {working.map((item) => {
                        const speakerId = item.targetKind === 'bot' ? item.botId : item.speakerBotId
                        return (
                          <WorkingNowCard
                            key={item.id}
                            item={item}
                            bot={speakerId ? botsById.get(speakerId) : undefined}
                            room={item.targetKind === 'room' ? roomsById.get(item.roomId) : undefined}
                            onOpen={handleOpenWorking}
                          />
                        )
                      })}
                    </div>
                  )}
                </section>

                <QuotaOverviewStrip quotas={quotaList} />

                <AccountsHealthCard accounts={accounts} workingCount={summary.workingCount} />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
