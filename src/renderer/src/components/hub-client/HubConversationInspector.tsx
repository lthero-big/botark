import { hubRealtimeLabel } from '@/lib/hubRealtimeLabel'
import { useMemo, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Eye,
  History,
  Lock,
  Server,
  ShieldAlert,
  Sparkles,
  Users,
  X
} from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import { resolveBotAvailability, resolveHubBotAvailability } from '@shared/hub/botAvailability'
import { isFriendCollabRunActive, isHubConsultTopic } from '@shared/hub/friendCollab'
import { buildBotRouteKey } from '@shared/richMessage'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { formatHeartbeatAge, formatNodePlatformLabel } from '@/components/add-bot/CloudConnectorPanel'
import { HubGeminiConfigSection } from '@/components/gemini/GeminiInfoSections'
import { Section } from '@/components/info/Section'
import { HubBotAvatar } from '@/components/unified-bot/HubBotAvatar'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'
import {
  resolveLiveBotDisplayName,
  resolveLiveConversationTitle
} from '@/lib/botDisplayName'
import { isKnownPlatformId } from '@/lib/platformCapabilities'
import { getLocalHubConversationRenamedTitle, useHubConversationPrefsVersion } from '@/components/sidebar/BotList'
import { shortcutLabel } from '@/lib/shortcuts'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { selectBatchesForConversation, useParallelDelegationStore } from '@/store/parallelDelegationStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { BotAvailabilityBadge } from './BotAvailabilityBadge'
import { CollabHistoryDrawer } from './FriendCollabUI'
import { HubWorkspaceBoundaryContent } from './HubWorkspacePopover'
import { ParallelDelegationInspectorSection } from './ParallelDelegationBatchCard'

/**
 * Clean, collapsible right-side context inspector for Hub-synced group chats
 * and detailed delegation task traces.
 */
export function HubConversationInspector() {
  const toggleInfoPanel = useBotStore((s) => s.toggleInfoPanel)
  const openHubOpsDrawer = useUnifiedSurfaceStore((s) => s.openHubOpsDrawer)
  const setContextInspectorOpen = useUnifiedSurfaceStore((s) => s.setContextInspectorOpen)
  const profile = useHubConnectionStore((s) => s.getActiveProfile())
  const session = useHubConnectionStore((s) => s.getActiveSession())
  const scoped = useHubConnectionStore((s) => s.getActiveScopedData())
  const wsStatus = useHubConnectionStore((s) => s.wsStatus)
  const hubScopeKey = useHubConnectionStore((s) => s.getActiveScopeKey())
  const hubConvPrefsVersion = useHubConversationPrefsVersion()
  const selectConversation = useHubConnectionStore((s) => s.selectConversation)

  const [expandedDelId, setExpandedDelId] = useState<string | null>(null)
  const [expandedGeminiBotKey, setExpandedGeminiBotKey] = useState<string | null>(null)
  const [collabHistoryOpen, setCollabHistoryOpen] = useState(false)
  const [collabHistoryThreadId, setCollabHistoryThreadId] = useState<string | null>(null)

  const activeConvId = scoped?.activeConversationId ?? null
  const activeConv = activeConvId ? scoped?.conversationsById[activeConvId] : undefined
  const activePreview = scoped?.previews.find((p) => p.conversationId === activeConvId)

  const botDirectoryByKey = useMemo(() => {
    const map = new Map<string, (typeof scoped extends null ? never : NonNullable<typeof scoped>['bots'][number])>()
    for (const bot of scoped?.bots ?? []) {
      map.set(buildBotRouteKey(bot.route), bot)
    }
    return map
  }, [scoped?.bots])

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const p of activeConv?.participants ?? []) {
      const liveName =
        p.kind === 'bot' && p.route
          ? resolveLiveBotDisplayName(scoped, p.route, p.displayName)
          : p.displayName
      counts.set(liveName, (counts.get(liveName) ?? 0) + 1)
    }
    return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([name]) => name))
  }, [activeConv?.participants, scoped])

  const conversationDelegations = useMemo(() => {
    if (!activeConvId || !scoped) return []
    return scoped.delegations.filter((d) => d.sourceConversationId === activeConvId)
  }, [activeConvId, scoped])

  const collabEnabled = scoped?.collabSupported !== false
  const conversationCollabThreads = useMemo(() => {
    if (!activeConvId || !scoped || !collabEnabled) return []
    return (scoped.collabThreads ?? []).filter((t) => t.sourceConversationId === activeConvId && !isHubConsultTopic(t.topicKey))
  }, [activeConvId, scoped, collabEnabled])
  const activeCollabRunCount = useMemo(() => {
    if (!activeConvId || !scoped || !collabEnabled) return 0
    return (scoped.collabRuns ?? []).filter(
      (r) => r.sourceConversationId === activeConvId && isFriendCollabRunActive(r.state)
    ).length
  }, [activeConvId, scoped, collabEnabled])

  const parallelBatchesById = useParallelDelegationStore((s) => s.batchesById)
  const parallelBatchIdsByConv = useParallelDelegationStore((s) => s.batchIdsByConversation)
  const parallelBatches = useMemo(
    () =>
      activeConvId
        ? selectBatchesForConversation(
            { batchesById: parallelBatchesById, batchIdsByConversation: parallelBatchIdsByConv },
            activeConvId
          )
        : [],
    [activeConvId, parallelBatchesById, parallelBatchIdsByConv]
  )

  if (!profile || !session || !scoped || !activeConvId) {
    return null
  }

  void hubConvPrefsVersion
  const title = resolveLiveConversationTitle({
    scoped,
    preview: activePreview,
    conv: activeConv,
    localRenamedTitle: getLocalHubConversationRenamedTitle(hubScopeKey, activeConvId),
    fallbackTitle: activeConvId
  })
  const kind = activeConv?.kind ?? activePreview?.kind ?? 'group'
  const participants = activeConv?.participants ?? []
  const botParticipants = participants.filter((p) => p.kind === 'bot')
  const humanParticipants = participants.filter((p) => p.kind !== 'bot')
  const mode = scoped.policy?.workspaceMode ?? 'isolated_account'

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="hub-conversation-inspector">
      <PaneHeader className="pr-3">
        <IconButton
          label="关闭详情"
          shortcut={shortcutLabel('I')}
          className="no-drag ml-auto"
          onClick={toggleInfoPanel}
        >
          <X />
        </IconButton>
      </PaneHeader>

      <div className="min-h-0 flex-1 overflow-y-auto pb-5">
        {/* Conversation Hero */}
        <div className="flex items-center gap-3 px-4 pb-3">
          <span
            className={cn(
              'grid size-10 shrink-0 place-items-center rounded-full text-white',
              kind === 'delegation' ? 'bg-status-attention' : 'bg-accent-600'
            )}
            aria-hidden
          >
            {kind === 'delegation' ? <Sparkles className="size-4" /> : <Users className="size-4" />}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[15px] leading-5 font-semibold tracking-tight text-ink">
              {title}
            </p>
            <p className="mt-0.5 flex items-center gap-1.5 truncate text-[12px] text-ink-muted">
              <span>
                {kind === 'delegation' ? '协作会话' : kind === 'dm' ? '私聊' : '群聊'}
              </span>
              <span>·</span>
              <span>{participants.length || 2} 位成员</span>
              <span>·</span>
              <span className={cn(wsStatus !== 'connected' && 'font-medium text-status-attention-ink')}>
                {hubRealtimeLabel(wsStatus)}
              </span>
            </p>
          </div>
        </div>

        {/* Group/DM Members with disambiguation & exception-only badges */}
        <Section
          title={kind === 'dm' ? '会话对象与模型参数' : '当前群成员'}
          count={participants.length || undefined}
          data-testid="hub-group-members-section"
        >
          {participants.length === 0 ? (
            <p className="text-[12px] text-ink-muted">暂无成员</p>
          ) : (
            <ul className="divide-y divide-line">
              {botParticipants.map((member) => {
                const routeKey = member.route ? buildBotRouteKey(member.route) : member.participantId
                const dirEntry = member.route ? botDirectoryByKey.get(routeKey) : undefined
                const platformId: PlatformId = isKnownPlatformId(member.route?.providerId)
                  ? member.route.providerId
                  : isKnownPlatformId(member.platformId)
                    ? member.platformId
                    : 'grok'
                const availability = dirEntry
                  ? resolveHubBotAvailability({
                      bot: dirEntry,
                      nodes: scoped.nodes
                    })
                  : resolveBotAvailability({
                      providerId: platformId,
                      providerAuthState: 'unauthenticated',
                      nodeHealth: 'offline'
                    })
                const liveMemberName = member.route
                  ? resolveLiveBotDisplayName(scoped, member.route, member.displayName)
                  : member.displayName
                const isDup = duplicateNames.has(liveMemberName)
                const status = !availability.isAvailable
                  ? 'offline'
                  : dirEntry?.onlineStatus === 'busy'
                    ? 'busy'
                    : 'online'

                const matchedNode = dirEntry?.executionNodeId
                  ? scoped.nodes.find((n) => n.nodeId === dirEntry.executionNodeId)
                  : scoped.nodes.find((n) => n.exposedBotKeys.includes(routeKey))
                const isApiKeyMember =
                  platformId === 'gemini' || platformId === 'qwen' || platformId === 'doubao'
                const geminiExpanded =
                  isApiKeyMember &&
                  (expandedGeminiBotKey === routeKey ||
                    (expandedGeminiBotKey === null &&
                      botParticipants.filter((p) => {
                        const pid = p.route?.providerId ?? p.platformId
                        return pid === 'gemini' || pid === 'qwen' || pid === 'doubao'
                      }).length === 1))

                return (
                  <li
                    key={member.participantId}
                    data-testid={`group-member-${member.participantId}`}
                    data-route-key={routeKey}
                    className="space-y-2 py-2.5 first:pt-0.5 last:pb-0.5"
                  >
                    <div className="flex items-center gap-2.5">
                      <HubBotAvatar
                        emoji=""
                        seed={routeKey}
                        platformId={platformId}
                        status={status}
                        size="sm"
                        ringClassName="ring-main"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="truncate text-[13px] font-medium text-ink">
                            {liveMemberName}
                          </span>
                          <BotAvailabilityBadge
                            resolution={availability}
                            variant="compact"
                            className="shrink-0"
                          />
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-muted">
                          <span>
                            {member.accountAlias || member.accountId || '默认账号'} · {platformId}
                          </span>
                          {matchedNode && (
                            <span className="rounded bg-sunken px-1 py-0.2 text-[10px] text-ink-secondary">
                              {matchedNode.displayName} ({formatNodePlatformLabel(matchedNode.platform, matchedNode.displayName)} · {formatHeartbeatAge(matchedNode.lastHeartbeatAtMs)})
                            </span>
                          )}
                          {isDup && (
                            <span className="rounded bg-status-attention/15 px-1 py-0.2 text-[10px] font-medium text-status-attention-ink">
                              同名已消歧
                            </span>
                          )}
                        </div>
                        {member.route && (
                          <dl
                            data-testid={`inspector-bot-tuple-${member.participantId}`}
                            className="mt-1 space-y-0.5 rounded-lg bg-sunken/70 px-2.5 py-1.5 font-mono text-[10.5px] leading-4 text-ink-muted"
                          >
                            <div className="truncate" title={`hubId: ${member.route.hubId}`}>
                              <dt className="inline text-ink-faint">hubId: </dt>
                              <dd className="inline text-ink-secondary">{member.route.hubId}</dd>
                            </div>
                            <div className="truncate" title={`providerId: ${member.route.providerId}`}>
                              <dt className="inline text-ink-faint">providerId: </dt>
                              <dd className="inline text-ink-secondary">{member.route.providerId}</dd>
                            </div>
                            <div className="truncate" title={`accountId: ${member.route.accountId}`}>
                              <dt className="inline text-ink-faint">accountId: </dt>
                              <dd className="inline text-ink-secondary">{member.route.accountId}</dd>
                            </div>
                            <div className="truncate" title={`botId: ${member.route.botId}`}>
                              <dt className="inline text-ink-faint">botId: </dt>
                              <dd className="inline text-ink-secondary">{member.route.botId}</dd>
                            </div>
                          </dl>
                        )}
                      </div>
                      {isApiKeyMember && (
                        <button
                          type="button"
                          data-testid={`toggle-gemini-bot-config-${member.route?.botId ?? member.participantId}`}
                          onClick={() =>
                            setExpandedGeminiBotKey(geminiExpanded ? '__none__' : routeKey)
                          }
                          className="shrink-0 rounded-lg border border-line bg-surface px-2 py-1 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
                        >
                          {geminiExpanded ? '收起配置' : '模型 / 提示词'}
                        </button>
                      )}
                    </div>
                    {geminiExpanded && (
                      <HubGeminiConfigSection
                        providerId={platformId as 'gemini' | 'qwen' | 'doubao'}
                        botId={member.route?.botId}
                        accountId={member.route?.accountId ?? member.accountId}
                        botName={member.displayName}
                        compact
                      />
                    )}
                  </li>
                )
              })}

              {humanParticipants.map((member) => (
                <li
                  key={member.participantId}
                  className="flex items-center justify-between gap-2 py-2 text-[12px]"
                >
                  <span className="truncate font-medium text-ink">{member.displayName}</span>
                  <span className="text-[11px] text-ink-muted">{member.role || '成员'}</span>
                </li>
              ))}
            </ul>
          )}
        </Section>

        {/* Detailed Conversation-scoped Collaboration Traces (moved out of main chat header) */}
        <Section
          title="协作轨迹与归档"
          count={
            conversationCollabThreads.length +
              conversationDelegations.length +
              parallelBatches.length || undefined
          }
          data-testid="inspector-delegations-section"
        >
          {collabEnabled && (
            <div className="mb-2 space-y-1.5" data-testid="inspector-collab-threads-summary">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11.5px] text-ink-muted">
                  协作主题 {conversationCollabThreads.length}
                  {activeCollabRunCount > 0 ? ` · 运行中 ${activeCollabRunCount}` : ''}
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="inspector-open-collab-history-btn"
                  onClick={() => {
                    setCollabHistoryThreadId(conversationCollabThreads[0]?.collabThreadId ?? null)
                    setCollabHistoryOpen(true)
                  }}
                >
                  <History className="size-3.5" aria-hidden />
                  协作归档
                </Button>
              </div>
              {conversationCollabThreads.slice(0, 3).map((th) => (
                <button
                  key={th.collabThreadId}
                  type="button"
                  data-testid={`inspector-collab-thread-${th.collabThreadId}`}
                  onClick={() => {
                    setCollabHistoryThreadId(th.collabThreadId)
                    setCollabHistoryOpen(true)
                  }}
                  className="flex w-full items-center justify-between gap-2 rounded-xl border border-line bg-surface px-2.5 py-1.5 text-left text-[11.5px] hover:bg-hover"
                >
                  <span className="min-w-0 flex-1 truncate">
                    <span className="font-medium text-ink">
                      {th.callerDisplayName} → {th.targetDisplayName}
                    </span>
                    <span className="ml-1.5 text-ink-muted">
                      {th.topicLabel || th.topicKey} · {th.turnCount} 轮
                    </span>
                  </span>
                  <span className="shrink-0 text-[10.5px] text-ink-muted">
                    {th.status === 'active'
                      ? '活跃'
                      : th.status === 'closed_revoked'
                        ? '已撤权'
                        : '已归档'}
                  </span>
                </button>
              ))}
            </div>
          )}
          <ParallelDelegationInspectorSection conversationId={activeConvId} />
          {conversationDelegations.length === 0 &&
          parallelBatches.length === 0 &&
          conversationCollabThreads.length === 0 ? (
            <p className="text-[12px] text-ink-muted">暂无协作记录</p>
          ) : conversationDelegations.length === 0 ? null : (
            <ul className="divide-y divide-line">
              {conversationDelegations.map((del) => {
                const expanded = expandedDelId === del.delegationId
                const isRevoked = del.status === 'revoked'
                const isQueued = del.status !== 'completed' && del.status !== 'revoked'
                return (
                  <li key={del.delegationId} className="py-2 first:pt-0.5 last:pb-0.5">
                    <button
                      type="button"
                      onClick={() => setExpandedDelId(expanded ? null : del.delegationId)}
                      aria-expanded={expanded}
                      className="flex w-full items-start justify-between gap-2 rounded-lg py-0.5 text-left hover:bg-hover/60"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 text-[12px]">
                          <span className="truncate font-medium text-ink">
                            {del.targetDisplayName}
                          </span>
                          <span className="truncate text-[11px] text-ink-muted">
                            {del.targetAccountAlias}
                          </span>
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-[11.5px] text-ink-secondary">
                          {del.instruction}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {isRevoked ? (
                          <span className="rounded-full bg-status-error/10 px-1.5 py-0.5 text-[10px] font-medium text-status-error-ink">
                            已撤权
                          </span>
                        ) : isQueued ? (
                          <span className="rounded-full bg-status-attention/15 px-1.5 py-0.5 text-[10px] font-medium text-status-attention-ink">
                            排队中
                          </span>
                        ) : (
                          <span className="text-[11px] text-ink-muted">已完成</span>
                        )}
                        {expanded ? (
                          <ChevronDown className="size-3.5 text-ink-faint" aria-hidden />
                        ) : (
                          <ChevronRight className="size-3.5 text-ink-faint" aria-hidden />
                        )}
                      </div>
                    </button>

                    {expanded && (
                      <div className="mt-1.5 space-y-1.5 rounded-lg bg-surface px-2.5 py-2 text-[11.5px]">
                        {del.replyText && (
                          <p className="leading-relaxed text-ink">{del.replyText}</p>
                        )}
                        {del.revokedReason && (
                          <p className="inline-flex items-center gap-1 text-[11px] text-status-error-ink">
                            <ShieldAlert className="size-3" aria-hidden />
                            {del.revokedReason}
                          </p>
                        )}
                        {del.delegationConversationId && scoped.conversationsById[del.delegationConversationId] && (
                          <button
                            type="button"
                            onClick={() => void selectConversation(del.delegationConversationId)}
                            className="text-[11px] font-medium text-ink-secondary hover:text-ink"
                          >
                            打开独立会话 →
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </Section>

        {/* Local Authorized Node vs Remote Workspace Boundary (RHEA-678) */}
        <Section title="工作区与来源边界" data-testid="inspector-workspace-boundary-section">
          <HubWorkspaceBoundaryContent conversationId={activeConvId} compact />
        </Section>

        {/* Conversation Collaboration Boundary & Context */}
        <Section title="协作边界与上下文">
          <div className="space-y-2.5 text-[12px]">
            <div className="flex items-center justify-between gap-2 py-1">
              <span className="inline-flex items-center gap-1.5 text-ink-secondary">
                {mode === 'shared_workspace' ? (
                  <Users className="size-3.5 text-ink-muted" aria-hidden />
                ) : (
                  <Lock className="size-3.5 text-status-attention-ink" aria-hidden />
                )}
                隔离策略
              </span>
              {mode === 'shared_workspace' ? (
                <span className="text-[12px] font-medium text-ink">共享协作空间</span>
              ) : (
                <span className="rounded-full bg-status-attention/15 px-2 py-0.5 text-[10.5px] font-medium text-status-attention-ink">
                  隔离账号
                </span>
              )}
            </div>

            <dl className="space-y-1 text-[11.5px]">
              <div className="flex justify-between gap-2">
                <dt className="text-ink-muted">服务器</dt>
                <dd className="truncate font-mono text-ink">{profile.displayName}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-ink-muted">同步游标</dt>
                <dd className="font-mono text-ink">#{activeConv?.latestSeq ?? activePreview?.lastVisibleSeq ?? 0}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-ink-muted">凭据边界</dt>
                <dd className="text-ink-secondary">不上传本地密钥</dd>
              </div>
            </dl>

            <div className="flex flex-wrap gap-1.5 pt-1">
              <Button
                size="sm"
                variant="secondary"
                data-testid="inspector-open-context-btn"
                onClick={() => setContextInspectorOpen(true)}
              >
                <Eye className="size-3.5" aria-hidden />
                上下文透视
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => openHubOpsDrawer('directory')}
              >
                <Users className="size-3.5" aria-hidden />
                通讯录
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => openHubOpsDrawer('server')}
              >
                <Server className="size-3.5" aria-hidden />
                节点与安全
              </Button>
            </div>
          </div>
        </Section>
      </div>
      {collabEnabled && (
        <CollabHistoryDrawer
          open={collabHistoryOpen}
          sourceConversationId={activeConvId}
          initialThreadId={collabHistoryThreadId}
          defaultCallerRoute={botParticipants[0]?.route ?? null}
          onClose={() => setCollabHistoryOpen(false)}
        />
      )}
    </div>
  )
}
