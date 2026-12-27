import { useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  AlertTriangle,
  Laptop,
  MessageSquare,
  MonitorOff,
  Moon,
  Pin,
  Plus,
  Search,
  Server,
  Settings,
  ShieldAlert,
  Sparkles,
  Sun,
  Users,
  Wifi,
  WifiOff,
  X
} from 'lucide-react'
import { resolveConversationSurface } from '@shared/hub/friendCollab'
import type { BotRouteTuple, ConversationKind } from '@shared/hub/types'
import { buildBotRouteKey } from '@shared/richMessage'
import { GrokBotMark } from '@/components/ui/GrokBotMark'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { formatConversationPreviewText } from '@/lib/hubMessageParser'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { usePrefsStore } from '@/store/prefsStore'
import { LunaChatPane } from './LunaChatPane'
import { LunaGovernanceInspector } from './LunaGovernanceInspector'
import { ServerConnectionPanel } from './ServerConnectionPanel'

export interface LunaHubWorkspaceProps {
  readonly onSwitchToLocalWorkbench?: () => void
  readonly showLocalWorkbenchEntry?: boolean
}

type InboxFilter = 'all' | 'dm' | 'group' | 'delegation'
type MobileTab = 'chats' | 'contacts' | 'server'

function formatShortTime(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function LunaHubWorkspace({
  onSwitchToLocalWorkbench,
  showLocalWorkbenchEntry = true
}: LunaHubWorkspaceProps) {
  const theme = usePrefsStore((s) => s.theme)
  const setTheme = usePrefsStore((s) => s.setTheme)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)

  const profiles = useHubConnectionStore((s) => s.profiles)
  const activeProfileId = useHubConnectionStore((s) => s.activeProfileId)
  const activeAccountId = useHubConnectionStore((s) => s.activeAccountId)
  const scopedData = useHubConnectionStore((s) => s.scopedData)
  const wsStatus = useHubConnectionStore((s) => s.wsStatus)
  const wsLastRevokeReason = useHubConnectionStore((s) => s.wsLastRevokeReason)
  const notice = useHubConnectionStore((s) => s.notice)

  const syncActiveHub = useHubConnectionStore((s) => s.syncActiveHub)
  const connectActiveWs = useHubConnectionStore((s) => s.connectActiveWs)
  const selectConversation = useHubConnectionStore((s) => s.selectConversation)
  const createConversation = useHubConnectionStore((s) => s.createConversation)
  const reconnectActive = useHubConnectionStore((s) => s.reconnectActive)
  const clearReauthScopeAndSwitch = useHubConnectionStore((s) => s.clearReauthScopeAndSwitch)
  const clearNotice = useHubConnectionStore((s) => s.clearNotice)

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === activeProfileId) ?? null,
    [profiles, activeProfileId]
  )
  const activeSession = useMemo(
    () => activeProfile?.accounts.find((a) => a.accountId === activeAccountId) ?? null,
    [activeProfile, activeAccountId]
  )
  const activeScope = useMemo(() => {
    if (!activeProfile?.hubId || !activeSession) return null
    return scopedData[`${activeProfile.hubId}::${activeSession.accountId}`] ?? null
  }, [activeProfile, activeSession, scopedData])

  const [inboxFilter, setInboxFilter] = useState<InboxFilter>('all')
  const [inboxQuery, setInboxQuery] = useState('')
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const [desktopInspectorTab, setDesktopInspectorTab] = useState<'contacts' | 'security'>('contacts')
  const [serverModalOpen, setServerModalOpen] = useState(false)
  const [newConvOpen, setNewConvOpen] = useState(false)
  const [newConvKind, setNewConvKind] = useState<ConversationKind>('group')
  const [newConvTitle, setNewConvTitle] = useState('')
  const [newConvSelectedRoutes, setNewConvSelectedRoutes] = useState<BotRouteTuple[]>([])
  const [newConvBusy, setNewConvBusy] = useState(false)

  // Responsive mobile navigation state
  const [mobileTab, setMobileTab] = useState<MobileTab>('chats')
  const [mobileScreen, setMobileScreen] = useState<'list' | 'chat'>('list')

  // Reset mobile view back to unified inbox when switching servers or re-pairing
  useEffect(() => {
    setMobileTab('chats')
    setMobileScreen('list')
  }, [activeProfile?.id, activeSession?.accountId])

  // Auto-sync + live WS when reopening browser with an already-paired session
  useEffect(() => {
    if (!activeProfile?.hubId || !activeSession) return
    if (
      activeProfile.connectionState === 'offline' ||
      activeProfile.connectionState === 'revoked' ||
      activeProfile.connectionState === 'reauth_required' ||
      activeSession.authState === 'reauth_required'
    ) {
      return
    }
    void syncActiveHub().then(() => {
      const convId = useHubConnectionStore.getState().getActiveScopedData()?.activeConversationId ?? undefined
      return connectActiveWs(convId)
    })
  }, [activeProfile?.id, activeSession?.accountId])

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => clearNotice(), 5000)
    return () => clearTimeout(timer)
  }, [notice, clearNotice])

  const filteredPreviews = useMemo(() => {
    const list = activeScope?.previews ?? []
    const q = inboxQuery.trim().toLowerCase()
    return list.filter((p) => {
      const surface = resolveConversationSurface(p.kind, p.surface)
      // Ordinary inbox tabs (`all`/`dm`/`group`) NEVER display internal_collab/delegation clutter.
      if (inboxFilter === 'delegation') {
        if (surface !== 'internal_collab') return false
      } else {
        if (surface !== 'inbox') return false
        if (inboxFilter !== 'all' && p.kind !== inboxFilter) return false
      }
      if (!q) return true
      return (
        p.title.toLowerCase().includes(q) ||
        (p.lastMessagePreview ?? '').toLowerCase().includes(q)
      )
    })
  }, [activeScope?.previews, inboxFilter, inboxQuery])

  const totalUnread = useMemo(
    () => (activeScope?.previews ?? []).reduce((sum, p) => sum + p.unreadCount, 0),
    [activeScope?.previews]
  )

  const offlineNodes = useMemo(
    () => (activeScope?.nodes ?? []).filter((n) => n.status !== 'online'),
    [activeScope?.nodes]
  )

  const isDark = theme === 'dark'
  const toggleTheme = () => setTheme(isDark ? 'light' : 'dark')

  const handleCreateConversation = async (e: FormEvent) => {
    e.preventDefault()
    if (!newConvTitle.trim()) return
    setNewConvBusy(true)
    const res = await createConversation({
      kind: newConvKind,
      title: newConvTitle.trim(),
      botRoutes: newConvSelectedRoutes
    })
    setNewConvBusy(false)
    if (res.ok) {
      setNewConvOpen(false)
      setNewConvTitle('')
      setNewConvSelectedRoutes([])
      setMobileTab('chats')
      setMobileScreen('chat')
    }
  }

  // -----------------------------------------------------------------------
  // First-Launch / Unpaired / Revoked Experience: Real 「连接服务器」 Screen
  // -----------------------------------------------------------------------
  if (!activeProfile || !activeSession || !activeScope) {
    return (
      <div
        className="flex h-full w-full flex-col overflow-hidden bg-canvas text-ink"
        data-testid="luna-connect-welcome"
      >
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-main px-4 py-3">
          <div className="flex items-center gap-2.5">
            <span className="grid size-8 place-items-center rounded-xl bg-sunken">
              <GrokBotMark seed="botark-luna" shape="blob" color="black" sizePx={22} />
            </span>
            <h1 className="text-[15px] font-semibold tracking-tight text-ink">BotArk</h1>
          </div>

          <div className="flex items-center gap-1.5">
            {showLocalWorkbenchEntry && onSwitchToLocalWorkbench && (
              <Button size="sm" variant="secondary" onClick={onSwitchToLocalWorkbench}>
                <Laptop className="size-3.5" aria-hidden />
                本地工作台
              </Button>
            )}
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setSettingsOpen(true, 'server-connection')}
            >
              <Settings className="size-3.5" aria-hidden />
              设置
            </Button>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={isDark ? '切换浅色主题' : '切换深色主题'}
              className="press-icon grid size-8 place-items-center rounded-full border border-line bg-surface text-ink-secondary hover:bg-hover hover:text-ink"
            >
              {isDark ? <Sun className="size-4" aria-hidden /> : <Moon className="size-4" aria-hidden />}
            </button>
          </div>
        </header>

        <main className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6 sm:py-8">
          <div className="mx-auto max-w-[820px] space-y-5">
            {wsStatus === 'revoked' && (
              <div
                role="alert"
                data-testid="session-revoked-banner"
                className="flex items-start gap-3 rounded-2xl border border-status-error/35 bg-status-error/10 p-4"
              >
                <ShieldAlert className="mt-0.5 size-5 shrink-0 text-status-error-ink" aria-hidden />
                <div className="space-y-1">
                  <p className="text-[13.5px] font-semibold text-status-error-ink">
                    当前设备授权已被撤销并清退（{wsLastRevokeReason ?? 'device_revoked'}）
                  </p>
                  <p className="text-[12px] leading-relaxed text-ink-secondary">
                    实时 WebSocket 连接已即时中断，本机短期令牌与该账号敏感会话缓存已安全擦除。请使用新的一次性配对码重新连接服务器。
                  </p>
                </div>
              </div>
            )}

            <h2 className="text-[20px] font-semibold tracking-tight text-ink">连接服务器</h2>

            <ServerConnectionPanel />
          </div>
        </main>

        {notice && (
          <div
            role="status"
            aria-live="polite"
            data-testid="hub-live-toast"
            className="pointer-events-none fixed top-16 right-4 z-50 max-w-[90vw] rounded-2xl bg-ink px-4 py-2 text-[12px] font-medium text-main shadow-toast"
          >
            {notice.text}
          </div>
        )}
      </div>
    )
  }

  // -----------------------------------------------------------------------
  // Connected Production Luna Shared Client (3-Pane Desktop + Responsive Mobile)
  // -----------------------------------------------------------------------
  const sessionListView = (
    <section
      aria-label="统一会话列表"
      className="flex h-full min-h-0 flex-col bg-canvas"
      data-testid="luna-session-list"
    >
      <div className="shrink-0 space-y-2 border-b border-line bg-canvas px-3 pt-3 pb-2.5">
        <div className="flex items-center gap-1.5">
          <div className="relative flex flex-1 items-center">
            <Search
              className="pointer-events-none absolute left-3 size-3.5 text-ink-muted"
              aria-hidden
            />
            <input
              type="search"
              value={inboxQuery}
              onChange={(e) => setInboxQuery(e.target.value)}
              placeholder="搜索私聊、群聊或委派…"
              aria-label="搜索会话"
              className="h-9 w-full rounded-full border border-line bg-main pl-8 pr-7 text-[13px] text-ink placeholder:text-ink-faint focus:border-accent-500"
            />
            {inboxQuery && (
              <button
                type="button"
                onClick={() => setInboxQuery('')}
                aria-label="清除搜索"
                className="absolute right-2 text-ink-muted hover:text-ink"
              >
                <X className="size-3.5" aria-hidden />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => setNewConvOpen(true)}
            aria-label="新建私聊或群聊"
            data-testid="new-conversation-btn"
            className="press-icon grid size-9 shrink-0 place-items-center rounded-full bg-ink text-main hover:opacity-90"
          >
            <Plus className="size-4" aria-hidden />
          </button>
        </div>

        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5" role="tablist">
          {(
            [
              { id: 'all', label: '全部' },
              { id: 'dm', label: '私聊' },
              { id: 'group', label: '群聊' },
              { id: 'delegation', label: '委派' }
            ] as const
          ).map((tab) => {
            const active = inboxFilter === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setInboxFilter(tab.id)}
                className={cn(
                  'press min-h-[30px] shrink-0 rounded-full px-3 text-[12px] font-medium transition-colors',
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
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {filteredPreviews.length === 0 ? (
          <div className="px-4 py-10 text-center">
            <p className="text-[13px] text-ink-muted">暂无匹配的会话</p>
          </div>
        ) : (
          <ul className="space-y-1" role="list">
            {filteredPreviews.map((conv) => {
              const selected = conv.conversationId === activeScope.activeConversationId
              return (
                <li key={conv.conversationId}>
                  <button
                    type="button"
                    data-testid={`hub-conv-row-${conv.conversationId}`}
                    onClick={() => {
                      void selectConversation(conv.conversationId)
                      setMobileScreen('chat')
                    }}
                    className={cn(
                      'press flex min-h-[66px] w-full items-start gap-3 rounded-xl px-2.5 py-2.5 text-left transition-colors',
                      selected
                        ? 'bg-main shadow-soft ring-1 ring-line-strong'
                        : 'hover:bg-hover'
                    )}
                  >
                    <span
                      className={cn(
                        'grid size-10 shrink-0 place-items-center rounded-full text-[13px] font-semibold text-white',
                        conv.kind === 'group'
                          ? 'bg-accent-600'
                          : conv.kind === 'delegation'
                            ? 'bg-status-attention'
                            : 'bg-ink'
                      )}
                      aria-hidden
                    >
                      {conv.kind === 'group' ? (
                        <Users className="size-4" />
                      ) : conv.kind === 'delegation' ? (
                        <Sparkles className="size-4" />
                      ) : (
                        conv.title.slice(0, 1)
                      )}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-1">
                          {conv.pinned && <Pin className="size-3 shrink-0 text-ink-muted" aria-hidden />}
                          <span className="truncate text-[13.5px] font-semibold text-ink">
                            {conv.title}
                          </span>
                        </span>
                        <span className="shrink-0 text-[11px] tabular-nums text-ink-muted">
                          {formatShortTime(conv.lastActivityAtMs)}
                        </span>
                      </div>

                      <div className="mt-1 flex items-center justify-between gap-2">
                        <p className="min-w-0 flex-1 truncate text-[12px] text-ink-secondary">
                          {formatConversationPreviewText(conv.lastMessagePreview)}
                        </p>
                        {conv.unreadCount > 0 && (
                          <span className="grid min-w-[20px] place-items-center rounded-full bg-accent-500 px-1.5 py-0.5 text-[10.5px] font-semibold tabular-nums text-white">
                            {conv.unreadCount}
                          </span>
                        )}
                      </div>
                    </div>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {/* Bottom quick entry: 连接服务器 / 设置 / 本地工作台 */}
      <footer className="flex shrink-0 items-center justify-between gap-1.5 border-t border-line bg-canvas px-2.5 py-2">
        <button
          type="button"
          onClick={() => setServerModalOpen(true)}
          data-testid="sidebar-connect-server-btn"
          className="press flex min-h-[36px] min-w-0 flex-1 items-center gap-2 rounded-xl px-2.5 text-left text-[12.5px] font-medium text-ink hover:bg-hover"
        >
          <Server className="size-4 shrink-0 text-accent-600" aria-hidden />
          <span className="truncate">连接服务器</span>
        </button>
        <button
          type="button"
          onClick={() => setSettingsOpen(true, 'server-connection')}
          aria-label="打开设置与账号"
          className="press-icon grid size-9 shrink-0 place-items-center rounded-xl text-ink-secondary hover:bg-hover hover:text-ink"
        >
          <Settings className="size-4" aria-hidden />
        </button>
      </footer>
    </section>
  )

  return (
    <div
      className="flex h-full w-full flex-col overflow-hidden bg-canvas text-ink"
      data-testid="luna-hub-workspace"
    >
      {/* Top Real Server Status & Quick Controls Bar */}
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-surface px-3 py-1.5 text-[12px]">
        <div className="flex min-w-0 items-center gap-2">
          <span className="hidden size-6 place-items-center sm:grid" aria-hidden>
            <GrokBotMark seed="botark-top" shape="blob" color="black" sizePx={20} />
          </span>

          <button
            type="button"
            onClick={() => setServerModalOpen(true)}
            data-testid="active-server-pill"
            className={cn(
              'press inline-flex min-h-[30px] max-w-[180px] items-center gap-1.5 rounded-full px-2.5 py-0.5 font-medium sm:max-w-[260px]',
              activeProfile.connectionState === 'connected'
                ? 'border border-line bg-main text-ink hover:bg-hover'
                : 'bg-status-attention/15 text-status-attention-ink'
            )}
          >
            {activeProfile.connectionState === 'connected' ? (
              <Wifi className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
            ) : (
              <WifiOff className="size-3.5 shrink-0" aria-hidden />
            )}
            <span className="truncate">
              {activeProfile.displayName} · {activeSession.accountId}
            </span>
            {activeProfile.latencyMs !== null && (
              <span className="shrink-0 tabular-nums opacity-80">{activeProfile.latencyMs}ms</span>
            )}
          </button>

          {offlineNodes.length > 0 && (
            <span
              data-testid="topbar-offline-node-badge"
              className="hidden items-center gap-1 rounded-full bg-status-error/10 px-2 py-0.5 text-[11px] font-medium text-status-error-ink lg:inline-flex"
            >
              <MonitorOff className="size-3" aria-hidden />
              {offlineNodes[0]!.displayName} 节点离线 · 云端 Bot 正常
            </span>
          )}

          {activeScope.offlineOutbox.length > 0 && (
            <button
              type="button"
              onClick={() => void reconnectActive()}
              className="inline-flex items-center gap-1 rounded-full bg-status-attention/15 px-2 py-0.5 text-[11px] font-medium text-status-attention-ink hover:bg-status-attention/25"
            >
              <AlertTriangle className="size-3" aria-hidden />
              待发 {activeScope.offlineOutbox.length}
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setServerModalOpen(true)}
            data-testid="topbar-connect-server-btn"
            className="press inline-flex min-h-[30px] items-center gap-1.5 rounded-full bg-ink px-3 text-[11.5px] font-medium text-main hover:opacity-90"
          >
            <Server className="size-3.5" aria-hidden />
            连接服务器
          </button>

          {showLocalWorkbenchEntry && onSwitchToLocalWorkbench && (
            <button
              type="button"
              onClick={onSwitchToLocalWorkbench}
              className="press hidden min-h-[30px] items-center gap-1 rounded-full border border-line bg-main px-2.5 text-[11.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink md:inline-flex"
            >
              <Laptop className="size-3.5" aria-hidden />
              本地工作台
            </button>
          )}

          <button
            type="button"
            onClick={() => setSettingsOpen(true, 'server-connection')}
            aria-label="设置与账号"
            className="press-icon grid size-8 place-items-center rounded-full border border-line bg-main text-ink-secondary hover:bg-hover hover:text-ink"
          >
            <Settings className="size-3.5" aria-hidden />
          </button>

          <button
            type="button"
            onClick={toggleTheme}
            aria-label={isDark ? '切换浅色主题' : '切换深色主题'}
            className="press-icon grid size-8 place-items-center rounded-full border border-line bg-main text-ink-secondary hover:bg-hover hover:text-ink"
          >
            {isDark ? <Sun className="size-3.5" aria-hidden /> : <Moon className="size-3.5" aria-hidden />}
          </button>
        </div>
      </header>

      {(activeSession.authState === 'reauth_required' ||
        activeProfile.connectionState === 'reauth_required') && (
        <div
          role="alert"
          data-testid="workspace-reauth-required-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-attention/35 bg-status-attention/10 px-4 py-2 text-[12px]"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="size-4 shrink-0 text-status-attention-ink" aria-hidden />
            <p className="text-ink">
              <span className="font-semibold text-status-attention-ink">
                需要重新验证身份（{activeSession.reauthReason ?? 'REAUTH_REQUIRED'}）
              </span>
              <span className="ml-1.5 text-ink-secondary">
                草稿、阅读位置与 {activeScope.offlineOutbox.length} 条离线待发消息已安全保留（当前锁定只读，同账号重登后自动幂等补发）。
              </span>
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="sm"
              data-testid="workspace-reauth-login-btn"
              onClick={() => setServerModalOpen(true)}
            >
              重新验证身份
            </Button>
            <Button
              size="sm"
              variant="secondary"
              data-testid="workspace-reauth-clear-switch-btn"
              onClick={() => {
                clearReauthScopeAndSwitch(activeProfile.id, activeSession.accountId)
                setServerModalOpen(true)
              }}
            >
              切换账号并清除本机数据
            </Button>
          </div>
        </div>
      )}

      {/* Desktop 3-Pane Luna Layout (>= md) */}
      <div className="hidden min-h-0 flex-1 overflow-hidden md:flex">
        <div className="w-[304px] shrink-0 border-r border-line">{sessionListView}</div>
        <main className="min-w-0 flex-1">
          <LunaChatPane
            viewport="desktop"
            inspectorOpen={inspectorOpen}
            onToggleInspector={() => setInspectorOpen((v) => !v)}
          />
        </main>
        {inspectorOpen && (
          <div className="w-[344px] shrink-0 border-l border-line">
            <LunaGovernanceInspector
              activeTab={desktopInspectorTab}
              onTabChange={setDesktopInspectorTab}
              onOpenServerManager={() => setServerModalOpen(true)}
              viewport="desktop"
            />
          </div>
        )}
      </div>

      {/* Mobile Responsive Layout (< md, verified at 375x812) */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:hidden">
        <div className="min-h-0 flex-1 overflow-hidden">
          {mobileTab === 'chats' &&
            (mobileScreen === 'list' ? (
              sessionListView
            ) : (
              <LunaChatPane
                viewport="mobile"
                onBackMobile={() => setMobileScreen('list')}
              />
            ))}
          {mobileTab === 'contacts' && (
            <LunaGovernanceInspector
              activeTab="contacts"
              onTabChange={() => undefined}
              onOpenServerManager={() => setServerModalOpen(true)}
              viewport="mobile"
            />
          )}
          {mobileTab === 'server' && (
            <div className="h-full overflow-y-auto bg-canvas p-3">
              <LunaGovernanceInspector
                activeTab="security"
                onTabChange={() => undefined}
                onOpenServerManager={() => setServerModalOpen(true)}
                viewport="mobile"
              />
            </div>
          )}
        </div>

        {(mobileTab !== 'chats' || mobileScreen === 'list') && (
          <nav
            aria-label="移动端主导航"
            className="flex shrink-0 items-center justify-around border-t border-line bg-main px-2 pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))]"
          >
            {(
              [
                { id: 'chats', label: '消息', icon: MessageSquare, badge: totalUnread },
                { id: 'contacts', label: '通讯录', icon: Users, badge: 0 },
                { id: 'server', label: '服务器', icon: Server, badge: 0 }
              ] as const
            ).map((item) => {
              const Icon = item.icon
              const active = mobileTab === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`mobile-nav-${item.id}`}
                  onClick={() => setMobileTab(item.id)}
                  className={cn(
                    'press relative flex min-h-[46px] min-w-[78px] flex-col items-center justify-center gap-0.5 rounded-xl px-3 text-[11px] font-medium',
                    active ? 'text-accent-600' : 'text-ink-muted hover:text-ink'
                  )}
                >
                  <span className="relative">
                    <Icon className="size-5" aria-hidden />
                    {item.badge > 0 && (
                      <span className="absolute -top-1.5 -right-2.5 grid min-w-[16px] place-items-center rounded-full bg-accent-500 px-1 text-[9.5px] font-semibold text-white">
                        {item.badge}
                      </span>
                    )}
                  </span>
                  <span>{item.label}</span>
                </button>
              )
            })}
          </nav>
        )}
      </div>

      {/* 「连接服务器」 Modal Drawer */}
      {serverModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="连接服务器管理"
          data-testid="server-manager-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 sm:p-6"
          onClick={(e) => {
            if (e.target === e.currentTarget) setServerModalOpen(false)
          }}
        >
          <div className="flex max-h-[90vh] w-full max-w-[760px] flex-col overflow-hidden rounded-3xl border border-line bg-canvas shadow-dialog">
            <div className="flex shrink-0 items-center justify-between border-b border-line bg-main px-5 py-3.5">
              <h2 className="text-[15px] font-semibold text-ink">连接服务器</h2>
              <button
                type="button"
                aria-label="关闭连接服务器弹窗"
                data-testid="close-server-modal-btn"
                onClick={() => setServerModalOpen(false)}
                className="press-icon grid size-8 place-items-center rounded-full border border-line text-ink-secondary hover:bg-hover hover:text-ink"
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
              <ServerConnectionPanel onConnected={() => setServerModalOpen(false)} />
            </div>
          </div>
        </div>
      )}

      {/* New DM / Group Conversation Modal */}
      {newConvOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="新建私聊或群聊"
          data-testid="new-conversation-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3"
          onClick={(e) => {
            if (e.target === e.currentTarget) setNewConvOpen(false)
          }}
        >
          <form
            onSubmit={(e) => void handleCreateConversation(e)}
            className="w-full max-w-[480px] space-y-4 rounded-3xl border border-line bg-main p-5 shadow-dialog"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-[15px] font-semibold text-ink">新建会话</h2>
              <button
                type="button"
                onClick={() => setNewConvOpen(false)}
                className="grid size-8 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink"
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2">
              {(['dm', 'group'] as const).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  onClick={() => setNewConvKind(kind)}
                  className={cn(
                    'press min-h-[38px] rounded-xl border text-[12.5px] font-medium',
                    newConvKind === kind
                      ? 'border-ink bg-ink text-main'
                      : 'border-line bg-canvas text-ink-secondary hover:bg-hover'
                  )}
                >
                  {kind === 'dm' ? '私聊会话' : '多 Bot 群聊'}
                </button>
              ))}
            </div>

            <label className="block space-y-1">
              <span className="text-[12px] font-medium text-ink-secondary">会话标题</span>
              <input
                type="text"
                required
                value={newConvTitle}
                onChange={(e) => setNewConvTitle(e.target.value)}
                placeholder={newConvKind === 'group' ? '例如：发布前架构复核群' : '例如：与 Dot 深入讨论'}
                className="h-10 w-full rounded-xl border border-line bg-canvas px-3 text-[13px] text-ink focus:border-accent-500"
              />
            </label>

            <div className="space-y-1.5">
              <span className="text-[12px] font-medium text-ink-secondary">
                选择参与 Bot
              </span>
              <div className="max-h-[180px] space-y-1.5 overflow-y-auto rounded-xl border border-line bg-canvas p-2">
                {activeScope.bots.map((bot) => {
                  const key = buildBotRouteKey(bot.route)
                  const checked = newConvSelectedRoutes.some((r) => buildBotRouteKey(r) === key)
                  return (
                    <label
                      key={key}
                      className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-hover"
                    >
                      <span className="flex items-center gap-2 text-[12.5px] text-ink">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setNewConvSelectedRoutes((prev) =>
                              checked
                                ? prev.filter((r) => buildBotRouteKey(r) !== key)
                                : [...prev, bot.route]
                            )
                          }
                        />
                        <span className="font-medium">{bot.displayName}</span>
                        <span className="rounded bg-sunken px-1.5 py-0.5 text-[10.5px] text-ink-muted">
                          {bot.accountAlias} · {bot.route.providerId}
                        </span>
                      </span>
                    </label>
                  )
                })}
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setNewConvOpen(false)}>
                取消
              </Button>
              <Button type="submit" disabled={newConvBusy || !newConvTitle.trim()}>
                {newConvBusy ? '创建中…' : '创建会话'}
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* Live Accessible Toast (top-right so composer is never obstructed) */}
      {notice && (
        <div
          role="status"
          aria-live="polite"
          data-testid="hub-live-toast"
          className={cn(
            'pointer-events-none fixed top-14 right-3 z-[60] max-w-[min(460px,92vw)] rounded-2xl px-4 py-2 text-[12px] font-medium shadow-toast',
            notice.kind === 'error'
              ? 'bg-status-error text-white'
              : notice.kind === 'warning'
                ? 'bg-[#1c1c1c] text-white'
                : 'bg-ink text-main'
          )}
        >
          {notice.text}
        </div>
      )}
    </div>
  )
}
