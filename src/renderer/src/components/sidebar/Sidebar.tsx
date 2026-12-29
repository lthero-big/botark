import { hubSessionLabel } from '@/services/hubSessionView'
import { hubRealtimeLabel } from '@/lib/hubRealtimeLabel'
import { RoomDndNotice } from '@/rooms/RoomSidebarList'
import { useMemo, useState, type KeyboardEvent } from 'react'
import {
  MonitorOff,
  Moon,
  Plus,
  Search,
  Server,
  Settings,
  Sun,
  Users,
  Wifi,
  WifiOff,
  X
} from 'lucide-react'
import { hasSeenOnboarding } from '@/components/onboarding/onboardingState'
import {
  ArkDrawerToggleSvg,
  ArkPromptSparkSvg
} from '@/components/ui/ArkGlyphs'
import { GrokBotMark } from '@/components/ui/GrokBotMark'
import { IconButton } from '@/components/ui/IconButton'
import { t, useT } from '@/lib/i18n'
import { isElectron, runtimePlatform } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { isGroupChatBot } from '@/lib/sidebarSections'
import { shortcutLabel } from '@/lib/shortcuts'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { WorkspaceNavButton } from '@/components/sidebar/WorkspaceNavButton'
import { LiveRunsNavButton } from '@/components/sidebar/LiveRunsNavButton'
import { defaultSettingsTabForPlatform } from '@/components/settings/settingsTabs'
import { BotList, type SidebarKindFilter } from './BotList'
import { PeerList } from '@/components/peers/PeerList'

interface SidebarProps {
  onAddBot: () => void
}

function BrandMark() {
  return (
    <span className="grid size-6 place-items-center" aria-hidden>
      <GrokBotMark seed="bothub-brand" shape="blob" color="black" sizePx={22} followPointer />
    </span>
  )
}

function HubStatusStrip({ compact = false }: { compact?: boolean }) {
  const profiles = useHubConnectionStore((s) => s.profiles)
  const activeProfileId = useHubConnectionStore((s) => s.activeProfileId)
  const activeAccountId = useHubConnectionStore((s) => s.activeAccountId)
  const scopedData = useHubConnectionStore((s) => s.scopedData)
  const wsStatus = useHubConnectionStore((s) => s.wsStatus)
  const openHubOpsDrawer = useUnifiedSurfaceStore((s) => s.openHubOpsDrawer)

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

  const statusLabel = hubSessionLabel(activeProfile, Boolean(activeSession), wsStatus)
  const connected = !statusLabel
  const userLabel =
    activeScope?.authMe?.user?.displayName ||
    activeScope?.authMe?.user?.username ||
    activeSession?.user?.displayName ||
    activeSession?.accountId ||
    null

  const nodes = activeScope?.nodes ?? []
  const offlineNodes = nodes.filter((n) => n.status !== 'online')

  if (compact) {
    return (
      <div className="no-drag mb-1.5 flex flex-col items-center gap-1">
        <button
          type="button"
          data-testid="sidebar-hub-status-compact"
          title={
            connected && activeProfile
              ? `${activeProfile.displayName} (${activeProfile.hubId}) · ${userLabel ?? ''}`
              : statusLabel ?? '连接中央服务器'
          }
          aria-label="连接服务器与安全"
          onClick={() => openHubOpsDrawer('server')}
          className="press relative grid size-10 place-items-center rounded-full text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
        >
          <Server className="size-[17px]" aria-hidden />
          {connected && wsStatus !== 'connected' && (
            <span
              aria-hidden
              className="absolute top-1.5 right-1.5 size-2 rounded-full bg-status-attention ring-2 ring-canvas"
            />
          )}
        </button>
        <button
          type="button"
          data-testid="sidebar-directory-compact"
          title="好友关系与隔离"
          aria-label="好友关系与隔离"
          onClick={() => openHubOpsDrawer('directory')}
          className="press grid size-9 place-items-center rounded-full text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
        >
          <Users className="size-4" aria-hidden />
        </button>
      </div>
    )
  }

  return (
    <div className="no-drag px-2 pb-1.5" data-testid="sidebar-hub-status-strip">
      <div className="flex items-center gap-1">
        <button
          type="button"
          data-testid="sidebar-connect-server-btn"
          title={
            connected && activeProfile
              ? `${activeProfile.displayName} (${activeProfile.hubId}) · ${userLabel ?? '已连接'}`
              : statusLabel ?? '连接服务器'
          }
          onClick={() => openHubOpsDrawer('server')}
          className={cn(
            'press flex min-w-0 flex-1 items-center gap-2 rounded-xl border px-2.5 py-1.5 text-left transition-colors',
            connected
              ? 'border-line bg-main/80 hover:bg-main'
              : 'border-dashed border-line-strong bg-surface/60 hover:bg-hover'
          )}
        >
          <span className="grid size-6 shrink-0 place-items-center rounded-lg bg-sunken text-ink-secondary">
            {connected ? <Wifi className="size-3.5 text-status-online-ink" aria-hidden /> : <WifiOff className="size-3.5" aria-hidden />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="truncate text-[12px] font-semibold text-ink">
                {activeProfile?.displayName ?? '连接服务器'}
              </span>
              {connected && wsStatus !== 'connected' && (
                <span
                  data-testid="sidebar-ws-pill"
                  className="shrink-0 rounded-full bg-status-attention/15 px-1.5 py-0.2 text-[9.5px] font-medium text-status-attention-ink"
                >
                  {hubRealtimeLabel(wsStatus)}
                </span>
              )}
            </span>
            <span className="mt-0.5 flex items-center gap-1.5 truncate text-[10.5px] text-ink-muted">
              {connected && activeProfile?.hubId ? (
                <span className="truncate">{userLabel ?? '已连接'}</span>
              ) : (
                <span>{statusLabel}</span>
              )}
            </span>
          </span>
        </button>

        <button
          type="button"
          data-testid="sidebar-open-directory-btn"
          title="好友关系与隔离"
          aria-label="好友关系与隔离"
          onClick={() => openHubOpsDrawer('directory')}
          className="press-icon grid size-9 shrink-0 place-items-center rounded-xl border border-line bg-main/80 text-ink-secondary hover:bg-hover hover:text-ink"
        >
          <Users className="size-4" aria-hidden />
        </button>
      </div>

      {/* Exception-only execution-node offline notice */}
      {connected && offlineNodes.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1 px-0.5" data-testid="sidebar-node-badges">
          <span className="inline-flex items-center gap-1 rounded-full bg-status-error/10 px-2 py-0.5 text-[10px] font-medium text-status-error-ink">
            <MonitorOff className="size-2.5" aria-hidden />
            节点离线 {offlineNodes.length} · {hubRealtimeLabel(wsStatus)}
          </span>
        </div>
      )}
    </div>
  )
}

export function Sidebar({ onAddBot }: SidebarProps) {
  const tr = useT()
  const openPalette = useBotStore((s) => s.openPalette)
  const sidebarCollapsed = useBotStore((s) => s.sidebarCollapsed)
  const toggleSidebarCollapsed = useBotStore((s) => s.toggleSidebarCollapsed)
  const settingsOpen = useBotStore((s) => s.settingsOpen)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const onboardingOpen = useBotStore((s) => s.onboardingOpen)
  const setOnboardingOpen = useBotStore((s) => s.setOnboardingOpen)
  const theme = usePrefsStore((s) => s.theme)
  const setTheme = usePrefsStore((s) => s.setTheme)
  const sidebarQuery = useUnifiedSurfaceStore((s) => s.sidebarQuery)
  const setSidebarQuery = useUnifiedSurfaceStore((s) => s.setSidebarQuery)
  const bots = useBotStore((s) => s.bots)
  const localRooms = useRooms((s) => s.rooms)
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const [kindFilter, setKindFilter] = useState<SidebarKindFilter>('all')

  const filterUnread = useMemo(() => {
    let dm = 0
    let group = 0
    for (const bot of bots) {
      if (isGroupChatBot(bot)) group += bot.unread ?? 0
      else dm += bot.unread ?? 0
    }
    for (const preview of hubScope?.previews ?? []) {
      if (preview.kind === 'dm') dm += preview.unreadCount ?? 0
      else if (preview.kind === 'group') group += preview.unreadCount ?? 0
    }
    return { all: dm + group, dm, group, hasGroups: localRooms.length > 0 || (hubScope?.previews ?? []).some((p) => p.kind === 'group') || bots.some(isGroupChatBot) }
  }, [bots, localRooms.length, hubScope?.previews])

  const selectedPlatformId = useBotStore(
    (s) => s.bots.find((b) => b.id === s.selectedBotId)?.platformId
  )
  const peerState = usePeerSyncState()
  const showLegacyPeers =
    isElectron && ((peerState?.peers?.length ?? 0) > 0 || (peerState?.rooms?.length ?? 0) > 0)
  const unseenGuide = !onboardingOpen && !hasSeenOnboarding()

  const defaultSettingsTab = defaultSettingsTabForPlatform(selectedPlatformId)
  const isDark = theme === 'dark'

  // Typing while the sidebar has focus starts a search.
  const typeToSearch = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return
    if (event.key.length !== 1 || event.key === ' ' || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.target instanceof HTMLElement && event.target.closest('input, textarea')) return
    event.preventDefault()
    openPalette(event.key)
  }

  if (sidebarCollapsed) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center" onKeyDown={typeToSearch}>
        <div className="drag-region h-[42px] w-full shrink-0" />
        <div className="flex min-h-0 w-full flex-1 flex-col items-center px-1.5 pt-1 pb-2">
          <HubStatusStrip compact />
          <WorkspaceNavButton compact />
          <LiveRunsNavButton compact />
          <BotList />
          {showLegacyPeers && <PeerList compact />}
          <RoomDndNotice />
        </div>
        <div className="no-drag flex shrink-0 flex-col items-center gap-1.5 pb-3 pt-1">
          <IconButton
            round
            label={t('Expand sidebar')}
            onClick={toggleSidebarCollapsed}
          >
            <ArkDrawerToggleSvg side="left" />
          </IconButton>
          <IconButton round label={t('New bot')} shortcut={shortcutLabel('N')} onClick={onAddBot}>
            <Plus />
          </IconButton>
          <IconButton
            round
            label={isDark ? '切换浅色主题' : '切换深色主题'}
            onClick={() => setTheme(isDark ? 'light' : 'dark')}
          >
            {isDark ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </IconButton>
          <span className="relative">
            <IconButton
              round
              active={onboardingOpen}
              label={tr("Open onboarding guide")}
              onClick={() => setOnboardingOpen(true)}
            >
              <ArkPromptSparkSvg />
            </IconButton>
            {unseenGuide && (
              <span
                aria-hidden
                className="pointer-events-none absolute top-0.5 right-0.5 size-2 rounded-full bg-accent-600 ring-2 ring-surface"
              />
            )}
          </span>
          <IconButton
            round
            active={settingsOpen}
            label={tr("Settings & accounts")}
            onClick={() => setSettingsOpen(!settingsOpen, settingsOpen ? undefined : defaultSettingsTab)}
          >
            <Settings />
          </IconButton>
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={typeToSearch} data-testid="unified-sidebar">
      <header
        className={cn(
          'drag-region flex h-[50px] shrink-0 items-center gap-1.5 px-3 pt-1',
          runtimePlatform === 'darwin' && 'pl-[78px]'
        )}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <BrandMark />
          <span className="truncate text-[14px] font-semibold tracking-tight text-ink">BotArk</span>
        </div>
        <div className="no-drag ml-auto flex shrink-0 items-center gap-0.5">
          <IconButton
            round
            label={t('Collapse sidebar')}
            onClick={toggleSidebarCollapsed}
          >
            <ArkDrawerToggleSvg side="left" active />
          </IconButton>
          <IconButton round label={t('Search')} shortcut={shortcutLabel('K')} onClick={() => openPalette()}>
            <Search />
          </IconButton>
          <IconButton round label={t('New bot')} shortcut={shortcutLabel('N')} onClick={onAddBot}>
            <Plus />
          </IconButton>
        </div>
      </header>

      <HubStatusStrip />

      {/* Inline unified session & bot search + compact DM/Group filter (reusing RHEA-616 pill pattern) */}
      <div className="no-drag space-y-1.5 px-2 pb-1.5">
        <div className="relative flex items-center">
          <Search
            className="pointer-events-none absolute left-2.5 size-3.5 text-ink-muted"
            aria-hidden
          />
          <input
            type="search"
            value={sidebarQuery}
            onChange={(e) => setSidebarQuery(e.target.value)}
            placeholder="搜索私聊或群聊…"
            aria-label="筛选会话与 Bot"
            data-testid="sidebar-search-input"
            className="h-8 w-full rounded-xl border border-line bg-main/85 pl-8 pr-7 text-[12.5px] text-ink placeholder:text-ink-faint outline-none focus:border-accent-500"
          />
          {sidebarQuery && (
            <button
              type="button"
              onClick={() => setSidebarQuery('')}
              aria-label="清空搜索"
              className="absolute right-2 text-ink-muted hover:text-ink"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          )}
        </div>

        <div
          className="grid grid-cols-3 gap-1 rounded-xl bg-sunken/70 p-0.5"
          role="tablist"
          aria-label="会话类型筛选"
          data-testid="sidebar-kind-filter"
        >
          {(
            [
              { value: 'all', label: '全部', unread: filterUnread.all },
              { value: 'dm', label: '私聊', unread: filterUnread.dm },
              { value: 'group', label: '群聊', unread: filterUnread.group }
            ] as const
          ).map((opt) => {
            const active = kindFilter === opt.value
            return (
              <button
                key={opt.value}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`sidebar-filter-${opt.value}`}
                onClick={() => setKindFilter(opt.value)}
                className={cn(
                  'press flex h-7 items-center justify-center gap-1 rounded-lg text-[11.5px] font-medium transition-colors',
                  active
                    ? 'bg-main text-ink shadow-hairline'
                    : 'text-ink-secondary hover:text-ink'
                )}
              >
                <span>{opt.label}</span>
                {opt.unread > 0 && (
                  <span className="text-[10px] tabular-nums text-ink-muted">
                    {opt.unread}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pt-0.5 pb-2">
        <WorkspaceNavButton />
        <LiveRunsNavButton />
        <BotList kindFilter={kindFilter} />
        {showLegacyPeers && <PeerList />}
        <RoomDndNotice />
      </div>

      <footer className="no-drag flex shrink-0 items-center justify-between gap-1 border-t border-ink/[0.06] px-2.5 py-2">
        <button
          type="button"
          onClick={() => setSettingsOpen(!settingsOpen, settingsOpen ? undefined : defaultSettingsTab)}
          className={cn(
            'press flex h-9 min-w-0 flex-1 items-center gap-2 rounded-full px-2 text-left transition-colors',
            settingsOpen ? 'bg-active text-ink' : 'hover:bg-hover text-ink'
          )}
        >
          <BrandMark />
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold tracking-tight text-ink">
            {tr("Settings & accounts")}
          </span>
          <Settings className="size-4 shrink-0 text-ink-secondary" aria-hidden />
        </button>
        <IconButton
          round
          label={isDark ? '切换浅色主题' : '切换深色主题'}
          onClick={() => setTheme(isDark ? 'light' : 'dark')}
        >
          {isDark ? <Sun className="size-4" /> : <Moon className="size-4" />}
        </IconButton>
        {showLegacyPeers && (
          <IconButton
            round
            label={tr("Peer sync")}
            onClick={() => setSettingsOpen(true, 'peer-sync')}
          >
            <span className="text-[11px] font-semibold">P</span>
          </IconButton>
        )}
        <span className="relative shrink-0">
          <IconButton
            round
            active={onboardingOpen}
            label={tr("Open onboarding guide")}
            onClick={() => setOnboardingOpen(true)}
          >
            <ArkPromptSparkSvg />
          </IconButton>
          {unseenGuide && (
            <span
              aria-hidden
              className="pointer-events-none absolute top-0.5 right-0.5 size-2 rounded-full bg-accent-600 ring-2 ring-surface"
            />
          )}
        </span>
      </footer>
    </div>
  )
}
