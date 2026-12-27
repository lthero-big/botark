import { WorkspaceBotSearch } from '@/components/hub/BotDirectoryPanel'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { directoryLabel, relayReady } from '@/lib/workspaceDirectory'
import { useMemo, useState } from 'react'
import {
  Cpu,
  KeyRound,
  Lock,
  LogOut,
  RefreshCw,
  ShieldOff,
  Smartphone,
  UserCheck,
  Users
} from 'lucide-react'
import { resolveHubBotAvailability } from '@shared/hub/botAvailability'
import type { BotIdentityBadge } from '@shared/richMessage'
import { BotAvailabilityBadge } from './BotAvailabilityBadge'
import { formatHeartbeatAge, formatNodePlatformLabel } from '@/components/add-bot/CloudConnectorPanel'
import { BotIdentityHeader } from '@/components/rich/BotIdentityHeader'
import { Button } from '@/components/ui/Button'
import { resolveDiscoverableFriends } from '@/lib/botFriendNetwork'
import { cn } from '@/lib/cn'
import { useHubConnectionStore } from '@/store/hubConnectionStore'

export interface LunaGovernanceInspectorProps {
  readonly activeTab: 'contacts' | 'security'
  readonly onTabChange: (tab: 'contacts' | 'security') => void
  readonly onOpenServerManager: () => void
  readonly viewport?: 'desktop' | 'mobile'
  readonly hideHeaderTabs?: boolean
}

function providerLabelOf(providerId: string): string {
  switch (providerId) {
    case 'grok':
      return 'Grok'
    case 'dot':
      return 'Dot'
    case 'meta-muse':
      return 'Meta Muse'
    case 'hermes':
      return 'Hermes'
    case 'claude':
      return 'Claude'
    default:
      return providerId
  }
}

export function LunaGovernanceInspector({
  activeTab,
  onTabChange,
  onOpenServerManager,
  viewport = 'desktop',
  hideHeaderTabs = false
}: LunaGovernanceInspectorProps) {
  const profile = useHubConnectionStore((s) => s.getActiveProfile())
  const session = useHubConnectionStore((s) => s.getActiveSession())
  const scoped = useHubConnectionStore((s) => s.getActiveScopedData())
  const wsStatus = useHubConnectionStore((s) => s.wsStatus)
  const syncing = useHubConnectionStore((s) => s.syncing)

  const switchCollaborationMode = useHubConnectionStore((s) => s.switchCollaborationMode)
  const refreshActiveToken = useHubConnectionStore((s) => s.refreshActiveToken)
  const revokeCurrentDevice = useHubConnectionStore((s) => s.revokeCurrentDevice)
  const logoutCurrentUser = useHubConnectionStore((s) => s.logoutCurrentUser)
  const syncActiveHub = useHubConnectionStore((s) => s.syncActiveHub)

  const [query, setQuery] = useState('')
  const [workspace, setWorkspace] = useState('')
  const [modeBusy, setModeBusy] = useState(false)

  const discovery = useMemo(() => {
    if (!session || !scoped) return null
    return resolveDiscoverableFriends({
      currentAccountId: session.accountId,
      policy: scoped.policy,
      bots: scoped.bots, query,
      workspaceContacts: scoped.workspaceContacts
    })
  }, [session, scoped, query])

  if (!profile || !session || !scoped || !discovery) {
    return null
  }

  const currentMode = discovery.workspaceMode

  const handleToggleMode = async (nextMode: 'shared_workspace' | 'isolated_account') => {
    if (nextMode === currentMode) return
    setModeBusy(true)
    await switchCollaborationMode(nextMode, workspace.trim() || scoped.policy?.workspaceId)
    setModeBusy(false)
  }

  return (
    <aside
      aria-label="好友关系与账号隔离设置及设备安全"
      className="flex h-full min-h-0 flex-col bg-canvas"
      data-testid="luna-governance-inspector"
    >
      {/* Top tab switcher (hidden when parent drawer/settings already provides tabs) */}
      {!hideHeaderTabs && (
      <div className="flex shrink-0 gap-1 border-b border-line bg-main p-2" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'contacts'}
          data-testid="inspector-tab-contacts"
          onClick={() => onTabChange('contacts')}
          className={cn(
            'press flex min-h-[36px] flex-1 items-center justify-center gap-1.5 rounded-xl text-[12px] font-medium',
            activeTab === 'contacts'
              ? 'bg-ink text-main'
              : 'text-ink-secondary hover:bg-hover hover:text-ink'
          )}
        >
          <Users className="size-3.5" aria-hidden />
          好友关系与隔离
          <span className="rounded-full bg-white/15 px-1.5 text-[10.5px] tabular-nums">
            {discovery.friends.length}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'security'}
          data-testid="inspector-tab-security"
          onClick={() => onTabChange('security')}
          className={cn(
            'press flex min-h-[36px] flex-1 items-center justify-center gap-1.5 rounded-xl text-[12px] font-medium',
            activeTab === 'security'
              ? 'bg-ink text-main'
              : 'text-ink-secondary hover:bg-hover hover:text-ink'
          )}
        >
          <Cpu className="size-3.5" aria-hidden />
          节点与安全
        </button>
      </div>
      )}

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {activeTab === 'contacts' ? (
          <>
            {/* Single unified Relationship & Account Isolation Policy Switcher */}
            <section
              className="rounded-2xl border border-line bg-main p-3 shadow-soft"
              data-testid="collaboration-mode-card"
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[12.5px] font-semibold text-ink">好友关系与账号隔离</h3>
                <span
                  data-testid="current-collaboration-mode"
                  className={cn(
                    'text-[11px] font-medium',
                    currentMode === 'shared_workspace'
                      ? 'text-ink-muted'
                      : 'rounded-full bg-status-attention/15 px-2 py-0.5 text-status-attention-ink'
                  )}
                >
                  {currentMode === 'shared_workspace' ? '共享协作空间' : '隔离账号'}
                </span>
              </div>
              <p className="mt-1 text-[11.5px] leading-relaxed text-ink-muted">
                共享协作空间下，已授权 Bot 默认相互认识——私聊中自然提及或 @好友即可由当前 Bot 自主私信并回传摘要。切为隔离账号将立即撤权跨账号协作并断开实时流，私聊历史与凭据始终隔离。
              </p>

              {currentMode === 'isolated_account' && <input aria-label="工作区 ID" placeholder="输入已授权的工作区 ID" value={workspace} onChange={e => setWorkspace(e.target.value)} className="mt-2 w-full rounded-lg border border-line bg-canvas p-2 text-xs" />}
              <div className="mt-2.5 grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={modeBusy || (!workspace.trim() && !scoped.policy?.workspaceId)}
                  data-testid="mode-shared-workspace-btn"
                  onClick={() => void handleToggleMode('shared_workspace')}
                  className={cn(
                    'press flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl border text-[12px] font-medium',
                    currentMode === 'shared_workspace'
                      ? 'border-ink bg-ink text-main'
                      : 'border-line bg-canvas text-ink-secondary hover:bg-hover hover:text-ink'
                  )}
                >
                  <Users className="size-3.5" aria-hidden />
                  共享协作空间
                </button>
                <button
                  type="button"
                  disabled={modeBusy}
                  data-testid="mode-isolated-account-btn"
                  onClick={() => void handleToggleMode('isolated_account')}
                  className={cn(
                    'press flex min-h-[36px] items-center justify-center gap-1.5 rounded-xl border text-[12px] font-medium',
                    currentMode === 'isolated_account'
                      ? 'border-status-attention/50 bg-status-attention/15 text-status-attention-ink'
                      : 'border-line bg-canvas text-ink-secondary hover:bg-hover hover:text-ink'
                  )}
                >
                  <Lock className="size-3.5" aria-hidden />
                  切回隔离撤权
                </button>
              </div>

              {scoped.lastCollaborationImpact && (
                <div
                  data-testid="collaboration-impact-banner"
                  className="mt-2.5 rounded-xl border border-line bg-sunken px-2.5 py-2 text-[11px] text-ink-secondary"
                >
                  <p className="font-semibold text-ink">
                    最新变更审计（{scoped.lastCollaborationImpact.nextMode === 'isolated_account' ? '已撤权隔离' : '已加入共享空间'}）
                  </p>
                  <p className="mt-0.5 tabular-nums">
                    撤权群聊 {scoped.lastCollaborationImpact.revokedGroupConversationIds.length} ·
                    撤权委派 {scoped.lastCollaborationImpact.revokedDelegationIds.length} ·
                    撤权联系人 {scoped.lastCollaborationImpact.revokedGrantIds.length} ·
                    断流 {scoped.lastCollaborationImpact.closedStreamCount}
                  </p>
                  <p className="mt-0.5 text-ink-muted">
                    私聊历史未迁移 · 凭据隔离
                  </p>
                </div>
              )}
            </section>

            {/* Real Discoverable Bot Friend Network */}
            <section className="space-y-2" data-testid="bot-directory-list">
              <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
                <div className="flex items-center gap-2">
                  <h3 className="text-[12.5px] font-semibold text-ink">
                    可发现 Bot 好友网络（{discovery.friends.length}）
                  </h3>
                  <span
                    data-testid="workspace-contacts-grant-badge"
                    className={cn(
                      'text-[11px]',
                      currentMode === 'shared_workspace'
                        ? 'text-ink-muted'
                        : 'rounded-full bg-status-attention/15 px-2 py-0.5 font-medium text-status-attention-ink'
                    )}
                  >
                    {currentMode === 'shared_workspace'
                      ? `${discovery.activeGrantCount} 条跨号授权`
                      : '隔离账号 · 跨号不可见'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void syncActiveHub()}
                  className="inline-flex items-center gap-1 text-[11px] text-ink-muted hover:text-ink"
                >
                  <RefreshCw className={cn('size-3', syncing && 'animate-spin')} aria-hidden />
                  同步
                </button>
              </div>

              <WorkspaceBotSearch value={query} onChange={setQuery} />
              {discovery.friends.map((friend) => {
                const { bot, routeKey } = friend
                const isDup = friend.isDuplicateName
                const availability = resolveHubBotAvailability({
                  bot,
                  nodes: scoped.nodes
                })
                const identity: BotIdentityBadge = {
                  botDisplayName: bot.displayName,
                  accountAlias: bot.accountAlias || bot.route.accountId,
                  providerLabel: providerLabelOf(bot.route.providerId),
                  hubLabel: profile.displayName,
                  workspaceMode: bot.collaborationMode,
                  workspaceId: bot.workspaceId,
                  isDuplicateName: isDup
                }
                return (
                  <article
                    key={routeKey}
                    data-testid={`directory-bot-${bot.route.accountId}-${bot.route.botId}`}
                    data-route-key={routeKey}
                    className="rounded-2xl border border-line bg-main p-3 shadow-soft"
                  >
                    <BotIdentityHeader
                      route={bot.route}
                      identity={identity}
                      viewport={viewport}
                    />

                    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-muted">
                      <span>{friend.relationshipLabel}</span>
                      <span aria-hidden>·</span>
                      <span className="break-all">{directoryLabel(bot, scoped.nodes, wsStatus === 'connected' && profile.connectionState === 'connected')}</span>
                      {relayReady(bot, scoped.nodes, wsStatus === 'connected' && profile.connectionState === 'connected') && <BotAvailabilityBadge resolution={availability} variant="compact" />}
                      <button type="button" className="rounded-lg border border-line px-2 py-1 disabled:opacity-50"
                        disabled={!friend.canMention || !relayReady(bot, scoped.nodes, wsStatus === 'connected' && profile.connectionState === 'connected')}
                        onClick={() => useUnifiedSurfaceStore.getState().setNewHubConversationOpen(true, routeKey)}>选入新群</button>
                    </div>
                  </article>
                )
              })}
            </section>
          </>
        ) : (
          <>
            {/* Execution Nodes Status (supports Mac mini resident desktop node) */}
            <section className="rounded-2xl border border-line bg-main p-3 shadow-soft" data-testid="execution-nodes-card">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[12.5px] font-semibold text-ink">
                  常驻桌面执行节点（{scoped.nodes.length}）
                </h3>
                <button
                  type="button"
                  onClick={() => void syncActiveHub()}
                  className="inline-flex items-center gap-1 text-[11px] text-ink-muted hover:text-ink"
                >
                  <RefreshCw className={cn('size-3', syncing && 'animate-spin')} aria-hidden />
                  刷新状态
                </button>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-ink-muted">
                支持 Mac mini 等常驻桌面执行节点托管本地连接器；本地 Cookie 与会话凭据留在节点，绝不强行云化。
              </p>
              {scoped.nodes.length === 0 ? (
                <p className="mt-2 text-[12px] text-ink-muted">未绑定本地执行节点（可在 Mac mini 或本机桌面端登录同一 Hub 绑定）</p>
              ) : (
                <div className="mt-2 space-y-2">
                  {scoped.nodes.map((node) => {
                    const hostedBots = scoped.bots.filter(
                      (b) =>
                        b.executionNodeId === node.nodeId ||
                        node.exposedBotKeys.includes(b.routeKey)
                    )
                    return (
                      <div
                        key={node.nodeId}
                        data-testid={`inspector-node-${node.nodeId}`}
                        className="rounded-xl border border-line bg-canvas/70 p-2.5 text-[12px]"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-ink">
                            {node.displayName}{' '}
                            <span className="font-normal text-[11px] text-ink-muted">
                              · {formatNodePlatformLabel(node.platform, node.displayName)}
                            </span>
                          </span>
                          {node.status === 'online' ? (
                            <span className="rounded-full bg-status-online/12 px-2 py-0.5 text-[10.5px] font-medium text-status-online-ink">
                              在线 · 心跳 {formatHeartbeatAge(node.lastHeartbeatAtMs)}
                            </span>
                          ) : (
                            <span className="rounded-full bg-status-error/12 px-2 py-0.5 text-[10.5px] font-medium text-status-error-ink">
                              离线 · {formatHeartbeatAge(node.lastHeartbeatAtMs)}
                            </span>
                          )}
                        </div>
                        <p className="mt-1 font-mono text-[10.5px] text-ink-muted">
                          节点 ID：{node.nodeId} · 托管连接器 {hostedBots.length || node.exposedBotKeys.length} 个
                        </p>
                        {hostedBots.length > 0 && (
                          <ul className="mt-1.5 space-y-1">
                            {hostedBots.map((hb) => (
                              <li
                                key={hb.routeKey}
                                className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-line bg-main px-2 py-1 text-[11px]"
                              >
                                <span className="truncate font-medium text-ink">
                                  {hb.displayName} ({hb.providerId})
                                </span>
                                <span className="truncate font-mono text-[10.5px] text-ink-muted">
                                  账号 {hb.accountAlias || hb.route.accountId}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {node.offlineReason && (
                          <p className="mt-1 text-[11.5px] leading-relaxed text-ink-secondary">
                            {node.offlineReason}
                          </p>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </section>

            {/* Current Device Session Security */}
            <section className="rounded-2xl border border-line bg-main p-3 shadow-soft" data-testid="device-security-card">
              <div className="flex items-center justify-between">
                <h3 className="text-[12.5px] font-semibold text-ink">当前设备会话与安全</h3>
                <span className="rounded-full bg-sunken px-2 py-0.5 font-mono text-[10.5px] text-ink-secondary">
                  WS: {wsStatus}
                </span>
              </div>
              {(scoped.authMe?.user ?? session.user) && (
                <div
                  data-testid="inspector-auth-me-card"
                  className="mt-2 flex items-center justify-between gap-2 rounded-xl border border-line bg-canvas/80 px-2.5 py-2 text-[11.5px]"
                >
                  <div className="min-w-0">
                      <p className="inline-flex items-center gap-1 font-semibold text-ink">
                        <UserCheck className="size-3.5 text-ink-muted" aria-hidden />
                        {(scoped.authMe?.user ?? session.user)!.displayName}
                      </p>
                    <p className="truncate font-mono text-[10.5px] text-ink-muted">
                      @{(scoped.authMe?.user ?? session.user)!.username} · {(scoped.authMe?.user ?? session.user)!.role}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    data-testid="inspector-logout-btn"
                    onClick={() => void logoutCurrentUser()}
                  >
                    <LogOut className="size-3" aria-hidden />
                    退出登录
                  </Button>
                </div>
              )}
              <dl className="mt-2 space-y-1 text-[11.5px]">
                <div className="flex justify-between gap-2">
                  <dt className="shrink-0 text-ink-muted">服务器 Hub</dt>
                  <dd className="font-mono font-medium text-ink">{profile.hubId}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="shrink-0 text-ink-muted">当前账号</dt>
                  <dd className="font-medium text-ink">{session.accountId}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="shrink-0 text-ink-muted">设备标识</dt>
                  <dd className="truncate font-mono text-ink">{session.deviceId}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="shrink-0 text-ink-muted">授权范围</dt>
                  <dd className="truncate text-right text-ink-secondary">
                    {session.scopes.join(', ')}
                  </dd>
                </div>
              </dl>

              <div className="mt-3 flex flex-wrap gap-1.5">
                <Button size="sm" variant="secondary" onClick={onOpenServerManager}>
                  连接服务器管理
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="inspector-refresh-token-btn"
                  onClick={() => void refreshActiveToken()}
                >
                  <KeyRound className="size-3.5" aria-hidden />
                  刷新短期令牌
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="inspector-revoke-device-btn"
                  className="text-status-error-ink hover:border-status-error/40 hover:bg-status-error/10"
                  onClick={() => void revokeCurrentDevice()}
                >
                  <ShieldOff className="size-3.5" aria-hidden />
                  撤权当前设备
                </Button>
              </div>
            </section>

            {/* Cross-Device Sessions live solely in ServerConnectionPanel (avoid duplicate list) */}
            {(scoped.authDevices?.length ?? 0) > 0 && (
              <section
                className="flex items-center justify-between gap-2 rounded-2xl border border-line bg-main px-3 py-2.5 shadow-soft"
                data-testid="inspector-auth-devices-link"
              >
                <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-ink">
                  <Smartphone className="size-3.5 text-ink-muted" aria-hidden />
                  跨端设备（{scoped.authDevices!.length}）
                </span>
                <button
                  type="button"
                  onClick={onOpenServerManager}
                  className="text-[11.5px] font-medium text-ink-secondary hover:text-ink"
                >
                  前往服务器与设备管理 →
                </button>
              </section>
            )}
          </>
        )}
      </div>
    </aside>
  )
}
