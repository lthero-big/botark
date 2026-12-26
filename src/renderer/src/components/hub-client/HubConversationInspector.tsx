import { useMemo } from 'react'
import {
  CheckCircle2,
  Eye,
  Lock,
  MonitorOff,
  Server,
  Sparkles,
  Users,
  X
} from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import { buildBotRouteKey } from '@shared/richMessage'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { Section } from '@/components/info/Section'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'
import { isElectron } from '@/lib/bridge'
import { isKnownPlatformId, resolveExecutionBadge } from '@/lib/platformCapabilities'
import { shortcutLabel } from '@/lib/shortcuts'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'

/**
 * Clean, collapsible right-side context inspector for Hub-synced group chats
 * and cross-bot delegation conversations.
 *
 * Focuses strictly on the current conversation: members (with 4-tuple
 * disambiguation & concise online/offline execution-location badges),
 * collaboration boundary, and conversation-scoped delegations.
 * Global server/device/security & full Bot Directory live in Settings / HubOpsDrawer.
 */
export function HubConversationInspector() {
  const toggleInfoPanel = useBotStore((s) => s.toggleInfoPanel)
  const openHubOpsDrawer = useUnifiedSurfaceStore((s) => s.openHubOpsDrawer)
  const setContextInspectorOpen = useUnifiedSurfaceStore((s) => s.setContextInspectorOpen)
  const profile = useHubConnectionStore((s) => s.getActiveProfile())
  const session = useHubConnectionStore((s) => s.getActiveSession())
  const scoped = useHubConnectionStore((s) => s.getActiveScopedData())
  const wsStatus = useHubConnectionStore((s) => s.wsStatus)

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
      counts.set(p.displayName, (counts.get(p.displayName) ?? 0) + 1)
    }
    return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([name]) => name))
  }, [activeConv?.participants])

  const conversationDelegations = useMemo(() => {
    if (!activeConvId || !scoped) return []
    return scoped.delegations.filter((d) => d.sourceConversationId === activeConvId)
  }, [activeConvId, scoped])

  if (!profile || !session || !scoped || !activeConvId) {
    return null
  }

  const title = activeConv?.title ?? activePreview?.title ?? activeConvId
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
            <p className="mt-0.5 flex items-center gap-1.5 truncate text-[12px] text-ink-secondary">
              <span>{kind === 'delegation' ? '跨 Bot 委派' : '多 Bot 群聊'}</span>
              <span>·</span>
              <span>{participants.length || 2} 位成员</span>
              <span>·</span>
              <span
                className={cn(
                  'font-medium',
                  wsStatus === 'connected' ? 'text-status-online-ink' : 'text-status-attention-ink'
                )}
              >
                {wsStatus === 'connected' ? '实时同步' : '重连中'}
              </span>
            </p>
          </div>
        </div>

        {/* Group Members with 4-tuple disambiguation & concise online/offline execution badge */}
        <Section
          title="当前群成员"
          count={participants.length || undefined}
          data-testid="hub-group-members-section"
        >
          {participants.length === 0 ? (
            <p className="text-[12px] text-ink-muted">暂无成员信息</p>
          ) : (
            <ul className="space-y-2">
              {botParticipants.map((member) => {
                const routeKey = member.route ? buildBotRouteKey(member.route) : member.participantId
                const dirEntry = member.route ? botDirectoryByKey.get(routeKey) : undefined
                const platformId: PlatformId = isKnownPlatformId(member.route?.providerId)
                  ? member.route.providerId
                  : isKnownPlatformId(member.platformId)
                    ? member.platformId
                    : 'grok'
                const execBadge = resolveExecutionBadge({
                  platformId,
                  isElectron,
                  hubLocality: dirEntry?.locality,
                  hubOnlineStatus: dirEntry?.onlineStatus,
                  nodes: scoped.nodes
                })
                const isDup = duplicateNames.has(member.displayName)
                const status =
                  execBadge.kind === 'node_offline'
                    ? 'offline'
                    : dirEntry?.onlineStatus === 'busy'
                      ? 'busy'
                      : 'online'

                return (
                  <li
                    key={member.participantId}
                    data-testid={`group-member-${member.participantId}`}
                    data-route-key={routeKey}
                    className="flex items-start gap-2.5 rounded-xl border border-line bg-surface/60 px-2.5 py-2"
                  >
                    <BotAvatar
                      emoji=""
                      seed={routeKey}
                      platformId={platformId}
                      status={status}
                      size="sm"
                      ringClassName="ring-surface"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-[13px] font-medium text-ink">
                          {member.displayName}
                        </span>
                        <span
                          className={cn(
                            'inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium',
                            execBadge.toneClass
                          )}
                          title={execBadge.detail}
                        >
                          {execBadge.kind === 'node_offline' ? (
                            <MonitorOff className="size-2.5" aria-hidden />
                          ) : (
                            <CheckCircle2 className="size-2.5" aria-hidden />
                          )}
                          {execBadge.compactLabel}
                        </span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10.5px] text-ink-muted">
                        <span
                          className={cn(
                            'rounded px-1 py-0.2 font-medium',
                            isDup
                              ? 'bg-status-attention/15 text-status-attention-ink'
                              : 'bg-sunken text-ink-secondary'
                          )}
                        >
                          {member.accountAlias || member.accountId || '默认账号'} · {platformId}
                        </span>
                        {isDup && (
                          <span className="text-[10px] text-status-attention-ink">同名已消歧</span>
                        )}
                      </div>
                    </div>
                  </li>
                )
              })}

              {humanParticipants.map((member) => (
                <li
                  key={member.participantId}
                  className="flex items-center justify-between gap-2 rounded-xl border border-line bg-canvas/50 px-2.5 py-2 text-[12px]"
                >
                  <span className="truncate font-medium text-ink">{member.displayName}</span>
                  <span className="rounded-full bg-sunken px-2 py-0.5 text-[10.5px] text-ink-muted">
                    {member.role || '成员'}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Section>

        {/* Conversation Collaboration Boundary & Context */}
        <Section title="协作边界与上下文">
          <div className="space-y-2.5 text-[12px]">
            <div className="flex items-center justify-between gap-2 rounded-xl border border-line bg-surface/60 px-3 py-2">
              <span className="inline-flex items-center gap-1.5 text-ink-secondary">
                {mode === 'shared_workspace' ? (
                  <Users className="size-3.5 text-status-online-ink" aria-hidden />
                ) : (
                  <Lock className="size-3.5 text-status-attention-ink" aria-hidden />
                )}
                协作隔离策略
              </span>
              <span
                className={cn(
                  'rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                  mode === 'shared_workspace'
                    ? 'bg-status-online/12 text-status-online-ink'
                    : 'bg-status-attention/15 text-status-attention-ink'
                )}
              >
                {mode === 'shared_workspace' ? '共享协作空间' : '隔离账号'}
              </span>
            </div>

            <dl className="space-y-1 px-0.5 text-[11.5px]">
              <div className="flex justify-between gap-2">
                <dt className="text-ink-muted">来源服务器</dt>
                <dd className="truncate font-mono text-ink">{profile.displayName} ({profile.hubId})</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-ink-muted">会话序号</dt>
                <dd className="font-mono text-ink">seq #{activeConv?.latestSeq ?? activePreview?.lastVisibleSeq ?? 0}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-ink-muted">消息隔离</dt>
                <dd className="text-status-online-ink">仅同步元数据与会话，不上传本地密钥</dd>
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
                Bot 通讯录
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

        {/* Conversation-scoped Delegations */}
        <Section title="当前会话委派" count={conversationDelegations.length || undefined}>
          {conversationDelegations.length === 0 ? (
            <p className="text-[12px] text-ink-muted">
              当前会话暂无跨 Bot 委派记录，可通过顶部或通讯录按四元组发起委派。
            </p>
          ) : (
            <div className="space-y-2">
              {conversationDelegations.map((del) => (
                <div
                  key={del.delegationId}
                  className="rounded-xl border border-line bg-surface/60 p-2.5 text-[11.5px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-semibold text-ink">
                      {del.targetDisplayName} · {del.targetAccountAlias}
                    </span>
                    <span
                      className={cn(
                        'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium',
                        del.status === 'completed'
                          ? 'bg-status-online/12 text-status-online-ink'
                          : del.status === 'revoked'
                            ? 'bg-status-error/12 text-status-error-ink'
                            : 'bg-status-attention/15 text-status-attention-ink'
                      )}
                    >
                      {del.status === 'completed'
                        ? '已完成'
                        : del.status === 'revoked'
                          ? '已撤权'
                          : '离线排队'}
                    </span>
                  </div>
                  <p className="mt-1 text-ink-secondary">{del.instruction}</p>
                </div>
              ))}
            </div>
          )}
        </Section>
      </div>
    </div>
  )
}
