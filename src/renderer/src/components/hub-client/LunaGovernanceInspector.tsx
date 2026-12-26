import { useMemo, useState } from 'react'
import {
  CheckCircle2,
  Cpu,
  KeyRound,
  Lock,
  LogOut,
  MonitorOff,
  Radio,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldOff,
  Smartphone,
  Sparkles,
  UserCheck,
  Users
} from 'lucide-react'
import type { HubBotDirectoryItem } from '@shared/hub/types'
import type { BotIdentityBadge } from '@shared/richMessage'
import { BotIdentityHeader } from '@/components/rich/BotIdentityHeader'
import { Button } from '@/components/ui/Button'
import {
  evaluateDelegationSafety,
  resolveDiscoverableFriends
} from '@/lib/botFriendNetwork'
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
  const createDelegation = useHubConnectionStore((s) => s.createDelegation)
  const testBotDispatch = useHubConnectionStore((s) => s.testBotDispatch)
  const refreshActiveToken = useHubConnectionStore((s) => s.refreshActiveToken)
  const revokeCurrentDevice = useHubConnectionStore((s) => s.revokeCurrentDevice)
  const refreshAuthDirectory = useHubConnectionStore((s) => s.refreshAuthDirectory)
  const revokeManagedDevice = useHubConnectionStore((s) => s.revokeManagedDevice)
  const logoutCurrentUser = useHubConnectionStore((s) => s.logoutCurrentUser)
  const syncActiveHub = useHubConnectionStore((s) => s.syncActiveHub)

  const [modeBusy, setModeBusy] = useState(false)
  const [delegatingKey, setDelegatingKey] = useState<string | null>(null)
  const [delegationPrompt, setDelegationPrompt] = useState('')
  const [delegationBusy, setDelegationBusy] = useState(false)
  const [delegationGuardError, setDelegationGuardError] = useState<string | null>(null)

  const discovery = useMemo(() => {
    if (!session || !scoped) return null
    return resolveDiscoverableFriends({
      currentAccountId: session.accountId,
      policy: scoped.policy,
      bots: scoped.bots,
      workspaceContacts: scoped.workspaceContacts
    })
  }, [session, scoped])

  if (!profile || !session || !scoped || !discovery) {
    return null
  }

  const currentMode = discovery.workspaceMode
  const activeConversationId = scoped.activeConversationId ?? scoped.previews[0]?.conversationId ?? ''

  const handleToggleMode = async (nextMode: 'shared_workspace' | 'isolated_account') => {
    if (nextMode === currentMode) return
    setModeBusy(true)
    await switchCollaborationMode(nextMode, scoped.policy?.workspaceId ?? 'ws-boardroom-alpha')
    setModeBusy(false)
  }

  const handleSubmitDelegation = async (bot: HubBotDirectoryItem) => {
    if (!delegationPrompt.trim()) {
      setDelegationGuardError('请输入明确的跨 Bot 协作指令。')
      return
    }
    if (!activeConversationId) {
      setDelegationGuardError('请先创建或打开一个服务器会话后再发起委派。')
      return
    }
    setDelegationGuardError(null)
    const safety = evaluateDelegationSafety({
      currentAccountId: session.accountId,
      policy: scoped.policy,
      sourceConversationId: activeConversationId,
      targetRoute: bot.route,
      instruction: delegationPrompt.trim(),
      existingDelegations: scoped.delegations
    })
    if (!safety.allowed) {
      setDelegationGuardError(safety.message)
      return
    }
    setDelegationBusy(true)
    const res = await createDelegation({
      sourceConversationId: activeConversationId,
      targetRoute: bot.route,
      instruction: delegationPrompt.trim(),
      idempotencyKey: safety.idempotencyKey
    })
    setDelegationBusy(false)
    if (res.ok) {
      setDelegationPrompt('')
      setDelegatingKey(null)
      setDelegationGuardError(null)
    } else {
      setDelegationGuardError(res.error)
    }
  }

  return (
    <aside
      aria-label="Bot 好友通讯录、协同策略与设备安全"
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
          Bot 通讯录
          <span className="rounded-full bg-white/15 px-1.5 text-[10.5px] tabular-nums">
            {scoped.bots.length}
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
            {/* Real shared_workspace vs isolated_account Policy Switcher */}
            <section
              className="rounded-2xl border border-line bg-main p-3 shadow-soft"
              data-testid="collaboration-mode-card"
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[12.5px] font-semibold text-ink">多账号协同边界</h3>
                <span
                  data-testid="current-collaboration-mode"
                  className={cn(
                    'rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                    currentMode === 'shared_workspace'
                      ? 'bg-status-online/12 text-status-online-ink'
                      : 'bg-status-attention/15 text-status-attention-ink'
                  )}
                >
                  {currentMode === 'shared_workspace' ? '共享协作空间' : '隔离账号'}
                </span>
              </div>
              <p className="mt-1 text-[11.5px] leading-relaxed text-ink-muted">
                当前账号 <strong>{session.accountId}</strong>。切换为隔离账号将即时撤权跨账号群聊/委派并断开跨账号实时流，私聊历史与凭据始终隔离。
              </p>

              <div className="mt-2.5 grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={modeBusy}
                  data-testid="mode-shared-workspace-btn"
                  onClick={() => void handleToggleMode('shared_workspace')}
                  className={cn(
                    'press flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl border text-[12px] font-medium',
                    currentMode === 'shared_workspace'
                      ? 'border-status-online/40 bg-status-online/12 text-status-online-ink'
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
                    'press flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl border text-[12px] font-medium',
                    currentMode === 'isolated_account'
                      ? 'border-status-attention/40 bg-status-attention/15 text-status-attention-ink'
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
                  <p className="mt-0.5 text-status-online-ink">
                    私聊历史未迁移 · 账号凭据完全隔离
                  </p>
                </div>
              )}
            </section>

            {/* Real Discoverable Bot Friend Network (/directory/bots + /workspace/contacts) */}
            <section className="space-y-2" data-testid="bot-directory-list">
              <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
                <div className="flex items-center gap-1.5">
                  <h3 className="text-[12.5px] font-semibold text-ink">
                    可发现 Bot 好友网络（{discovery.friends.length}）
                  </h3>
                  <span
                    data-testid="workspace-contacts-grant-badge"
                    className="rounded-full bg-sunken px-2 py-0.5 text-[10px] font-medium text-ink-secondary"
                  >
                    {currentMode === 'shared_workspace'
                      ? `共享空间互为好友 · /workspace/contacts ${discovery.activeGrantCount} 条授权`
                      : '隔离账号 · 跨账号严格不可见'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void syncActiveHub()}
                  className="inline-flex items-center gap-1 text-[11px] text-ink-muted hover:text-ink"
                >
                  <RefreshCw className={cn('size-3', syncing && 'animate-spin')} aria-hidden />
                  同步好友网络
                </button>
              </div>

              {discovery.friends.map((friend) => {
                const { bot, routeKey } = friend
                const isDup = friend.isDuplicateName
                const isLocalOffline =
                  bot.locality === 'desktop_local_node' && bot.onlineStatus !== 'online'
                const identity: BotIdentityBadge = {
                  botDisplayName: bot.displayName,
                  accountAlias: bot.accountAlias || bot.route.accountId,
                  providerLabel: providerLabelOf(bot.route.providerId),
                  hubLabel: profile.displayName,
                  workspaceMode: bot.collaborationMode,
                  workspaceId: bot.workspaceId,
                  isDuplicateName: isDup
                }
                const isDelegating = delegatingKey === routeKey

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

                    <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span className="inline-flex items-center gap-1 rounded-full bg-accent-50 px-2 py-0.5 text-[10.5px] font-medium text-accent-700">
                        {friend.relationshipLabel}
                      </span>
                      {bot.locality === 'desktop_local_node' ? (
                        <span
                          className={cn(
                            'inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium',
                            isLocalOffline
                              ? 'bg-status-error/12 text-status-error-ink'
                              : 'bg-status-online/12 text-status-online-ink'
                          )}
                        >
                          <MonitorOff className="size-3" aria-hidden />
                          {isLocalOffline ? 'Desktop 节点离线' : '桌面节点在线'}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-status-online/10 px-2 py-0.5 font-medium text-status-online-ink">
                          <CheckCircle2 className="size-3" aria-hidden />
                          云端直连可用
                        </span>
                      )}
                      {bot.capabilities.map((cap) => (
                        <span
                          key={cap}
                          className="rounded-full bg-sunken px-2 py-0.5 text-[10.5px] text-ink-muted"
                        >
                          {cap}
                        </span>
                      ))}
                    </div>

                    <p className="mt-1.5 truncate font-mono text-[10.5px] text-ink-faint" title={routeKey}>
                      {routeKey}
                    </p>

                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!friend.canDelegate}
                        data-testid={`delegate-btn-${bot.route.accountId}-${bot.route.botId}`}
                        onClick={() => {
                          setDelegatingKey(isDelegating ? null : routeKey)
                          setDelegationPrompt('')
                          setDelegationGuardError(
                            !activeConversationId
                              ? '请先创建或打开一个服务器会话后再发起委派。'
                              : null
                          )
                        }}
                      >
                        <Sparkles className="size-3" aria-hidden />
                        发起委派
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        data-testid={`dispatch-test-btn-${bot.route.accountId}-${bot.route.botId}`}
                        disabled={!activeConversationId}
                        onClick={() =>
                          void testBotDispatch(
                            activeConversationId,
                            bot.route,
                            `定向四元组路由校验：${bot.displayName} (${bot.accountAlias})`
                          )
                        }
                      >
                        <Radio className="size-3" aria-hidden />
                        路由派发
                      </Button>
                    </div>

                    {isDelegating && (
                      <div className="mt-2.5 space-y-2 rounded-xl border border-accent-200 bg-accent-50/50 p-2.5">
                        <textarea
                          rows={2}
                          value={delegationPrompt}
                          onChange={(e) => {
                            setDelegationPrompt(e.target.value)
                            setDelegationGuardError(null)
                          }}
                          placeholder={`向「${bot.displayName} · ${bot.accountAlias}」下达最小上下文委派指令…`}
                          className="w-full resize-none rounded-lg border border-line bg-main p-2 text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
                        />
                        {delegationGuardError && (
                          <p role="alert" className="text-[11px] font-medium text-status-error-ink">
                            {delegationGuardError}
                          </p>
                        )}
                        <div className="flex justify-end gap-1.5">
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => setDelegatingKey(null)}
                          >
                            取消
                          </Button>
                          <Button
                            size="sm"
                            disabled={delegationBusy || !delegationPrompt.trim()}
                            onClick={() => void handleSubmitDelegation(bot)}
                          >
                            <Send className="size-3" aria-hidden />
                            {delegationBusy ? '发送中…' : '确认委派'}
                          </Button>
                        </div>
                      </div>
                    )}
                  </article>
                )
              })}
            </section>
          </>
        ) : (
          <>
            {/* Execution Nodes Status */}
            <section className="rounded-2xl border border-line bg-main p-3 shadow-soft" data-testid="execution-nodes-card">
              <div className="flex items-center justify-between">
                <h3 className="text-[12.5px] font-semibold text-ink">
                  执行节点健康（{scoped.nodes.length}）
                </h3>
                <span className="text-[11px] text-ink-muted">云端与本地分离</span>
              </div>
              {scoped.nodes.length === 0 ? (
                <p className="mt-2 text-[12px] text-ink-muted">当前服务器未绑定本地执行节点。</p>
              ) : (
                <div className="mt-2 space-y-2">
                  {scoped.nodes.map((node) => (
                    <div
                      key={node.nodeId}
                      className="rounded-xl border border-line bg-canvas/70 p-2.5 text-[12px]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-ink">
                          {node.displayName} ({node.platform})
                        </span>
                        <span
                          className={cn(
                            'rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                            node.status === 'online'
                              ? 'bg-status-online/12 text-status-online-ink'
                              : 'bg-status-error/12 text-status-error-ink'
                          )}
                        >
                          {node.status === 'online' ? '在线' : '离线'}
                        </span>
                      </div>
                      {node.offlineReason && (
                        <p className="mt-1 text-[11.5px] leading-relaxed text-ink-secondary">
                          {node.offlineReason}
                        </p>
                      )}
                    </div>
                  ))}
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
                      <UserCheck className="size-3.5 text-status-online-ink" aria-hidden />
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

            {/* Cross-Device Sessions from /api/hub/v1/auth/devices */}
            {(scoped.authDevices?.length ?? 0) > 0 && (
              <section
                className="rounded-2xl border border-line bg-main p-3 shadow-soft"
                data-testid="inspector-auth-devices-card"
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-ink">
                    <Smartphone className="size-3.5 text-ink-muted" aria-hidden />
                    跨端登录设备（{scoped.authDevices!.length}）
                  </h3>
                  <button
                    type="button"
                    onClick={() => void refreshAuthDirectory()}
                    className="inline-flex items-center gap-1 text-[11px] text-ink-muted hover:text-ink"
                  >
                    <RefreshCw className="size-3" aria-hidden />
                    刷新
                  </button>
                </div>
                <div className="mt-2 space-y-1.5">
                  {[...scoped.authDevices!]
                    .sort((a, b) => {
                      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
                      if ((a.status === 'active') !== (b.status === 'active')) {
                        return a.status === 'active' ? -1 : 1
                      }
                      return (b.lastSeenAtMs ?? 0) - (a.lastSeenAtMs ?? 0)
                    })
                    .slice(0, 6)
                    .map((dev) => (
                    <div
                      key={dev.deviceId}
                      className="flex items-center justify-between gap-2 rounded-xl border border-line bg-canvas/70 px-2.5 py-2 text-[11.5px]"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-medium text-ink">{dev.deviceName}</span>
                          {dev.isCurrent && (
                            <span className="rounded-full bg-accent-50 px-1.5 py-0.5 text-[10px] font-medium text-accent-700">
                              本机
                            </span>
                          )}
                        </div>
                        <p className="truncate font-mono text-[10px] text-ink-muted">
                          {dev.platform} · {dev.status}
                        </p>
                      </div>
                      {!dev.isCurrent && dev.status === 'active' && (
                        <Button
                          size="sm"
                          variant="secondary"
                          className="text-status-error-ink"
                          onClick={() => void revokeManagedDevice(dev.deviceId)}
                        >
                          吊销
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Cross-Bot Delegations Trace */}
            <section className="rounded-2xl border border-line bg-main p-3 shadow-soft" data-testid="delegations-trace-card">
              <h3 className="text-[12.5px] font-semibold text-ink">
                跨 Bot 委派追踪（{scoped.delegations.length}）
              </h3>
              {scoped.delegations.length === 0 ? (
                <p className="mt-1.5 text-[11.5px] text-ink-muted">
                  暂无委派记录。可在「Bot 通讯录」中选择任意四元组 Bot 发起隔离委派。
                </p>
              ) : (
                <div className="mt-2 space-y-2">
                  {scoped.delegations.map((del) => (
                    <div
                      key={del.delegationId}
                      className="rounded-xl border border-line bg-canvas/70 p-2.5 text-[11.5px]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-semibold text-ink">
                          {del.targetDisplayName} · {del.targetAccountAlias}
                        </span>
                        <span
                          className={cn(
                            'shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium',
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
                      {del.replyText && (
                        <p className="mt-1 rounded-lg bg-main px-2 py-1.5 text-[11px] leading-relaxed text-ink">
                          原始回复：{del.replyText}
                        </p>
                      )}
                      {del.revokedReason && (
                        <p className="mt-1 inline-flex items-center gap-1 text-[11px] text-status-error-ink">
                          <ShieldAlert className="size-3" aria-hidden />
                          撤权原因：{del.revokedReason}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </aside>
  )
}
