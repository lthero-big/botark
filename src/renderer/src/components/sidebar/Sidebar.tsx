import { RoomDndNotice } from '@/rooms/RoomSidebarList'
import { useMemo, type KeyboardEvent } from 'react'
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
import { shortcutLabel } from '@/lib/shortcuts'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { WorkspaceNavButton } from '@/components/sidebar/WorkspaceNavButton'
import { LiveRunsNavButton } from '@/components/sidebar/LiveRunsNavButton'
import { defaultSettingsTabForPlatform } from '@/components/settings/settingsTabs'
import { BotList } from './BotList'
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

  const connected = Boolean(activeProfile?.hubId && activeSession && activeProfile.connectionState === 'connected')
  const userLabel =
    activeScope?.authMe?.user?.displayName ||
    activeScope?.authMe?.user?.username ||
    activeSession?.user?.displayName ||
    activeSession?.accountId ||
    null

  const nodes = activeScope?.nodes ?? []
  const offlineNodes = nodes.filter((n) => n.status !== 'online')
  const onlineNodes = nodes.filter((n) => n.status === 'online')

  if (compact) {
    return (
      <div className="no-drag mb-1.5 flex flex-col items-center gap-1">
        <button
          type="button"
          data-testid="sidebar-hub-status-compact"
          title={
            connected && activeProfile
              ? `${activeProfile.displayName} (${activeProfile.hubId}) · ${userLabel ?? ''}`
              : '连接中央服务器'
          }
          aria-label="连接服务器与安全"
          onClick={() => openHubOpsDrawer('server')}
          className={cn(
            'press relative grid size-10 place-items-center rounded-full transition-colors',
            connected
              ? 'bg-status-online/10 text-status-online-ink hover:bg-status-online/15'
              : 'text-ink-secondary hover:bg-hover hover:text-ink'
          )}
        >
          <Server className="size-[17px]" aria-hidden />
          <span
            aria-hidden
            className={cn(
              'absolute top-1.5 right-1.5 size-2 rounded-full ring-2 ring-canvas',
              connected && wsStatus === 'connected'
                ? 'bg-status-online'
                : connected
                  ? 'bg-status-attention'
                  : 'bg-ink-faint'
            )}
          />
        </button>
        <button
          type="button"
          data-testid="sidebar-directory-compact"
          title="Bot 通讯录与跨 Bot 委派"
          aria-label="Bot 通讯录与跨 Bot 委派"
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
          onClick={() => openHubOpsDrawer('server')}
          className={cn(
            'press flex min-w-0 flex-1 items-center gap-2 rounded-xl border px-2.5 py-1.5 text-left transition-colors',
            connected
              ? 'border-line bg-main/80 hover:bg-main'
              : 'border-dashed border-line-strong bg-surface/60 hover:bg-hover'
          )}
        >
          <span
            className={cn(
              'grid size-6 shrink-0 place-items-center rounded-lg',
              connected ? 'bg-status-online/12 text-status-online-ink' : 'bg-sunken text-ink-muted'
            )}
          >
            {connected ? <Wifi className="size-3.5" aria-hidden /> : <WifiOff className="size-3.5" aria-hidden />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="truncate text-[12px] font-semibold text-ink">
                {activeProfile?.displayName ?? '连接中央服务器'}
              </span>
              {connected && (
                <span
                  data-testid="sidebar-ws-pill"
                  className={cn(
                    'shrink-0 rounded-full px-1.5 py-0.2 text-[9.5px] font-medium',
                    wsStatus === 'connected'
                      ? 'bg-status-online/12 text-status-online-ink'
                      : 'bg-status-attention/15 text-status-attention-ink'
                  )}
                >
                  {wsStatus === 'connected' ? 'WS 实时' : 'WS 重连'}
                </span>
              )}
            </span>
            <span className="mt-0.5 flex items-center gap-1.5 truncate text-[10.5px] text-ink-muted">
              {connected && activeProfile?.hubId ? (
                <>
                  <span className="truncate font-mono">{activeProfile.hubId}</span>
                  {userLabel && (
                    <>
                      <span>·</span>
                      <span className="truncate">{userLabel}</span>
                    </>
                  )}
                </>
              ) : (
                <span>登录账号或配对 Hub 同步跨端会话</span>
              )}
            </span>
          </span>
        </button>

        <button
          type="button"
          data-testid="sidebar-open-directory-btn"
          title="Bot 通讯录与跨 Bot 委派"
          aria-label="Bot 通讯录与跨 Bot 委派"
          onClick={() => openHubOpsDrawer('directory')}
          className="press-icon grid size-9 shrink-0 place-items-center rounded-xl border border-line bg-main/80 text-ink-secondary hover:bg-hover hover:text-ink"
        >
          <Users className="size-4" aria-hidden />
        </button>
      </div>

      {/* Concise execution-node online/offline badge (replaces heavy right-panel node dump) */}
      {connected && nodes.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1 px-0.5" data-testid="sidebar-node-badges">
          {onlineNodes.length > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-status-online/10 px-2 py-0.5 text-[10px] font-medium text-status-online-ink">
              <span className="size-1.5 rounded-full bg-status-online" aria-hidden />
              节点在线 {onlineNodes.length}
            </span>
          )}
          {offlineNodes.length > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-status-error/10 px-2 py-0.5 text-[10px] font-medium text-status-error-ink">
              <MonitorOff className="size-2.5" aria-hidden />
              节点离线 {offlineNodes.length} · 云端可用
            </span>
          )}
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

      {/* Inline unified session & bot search */}
      <div className="no-drag px-2 pb-1.5">
        <div className="relative flex items-center">
          <Search
            className="pointer-events-none absolute left-2.5 size-3.5 text-ink-muted"
            aria-hidden
          />
          <input
            type="search"
            value={sidebarQuery}
            onChange={(e) => setSidebarQuery(e.target.value)}
            placeholder="搜索 Bot、私聊或群聊…"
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
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pt-0.5 pb-2">
        <WorkspaceNavButton />
        <LiveRunsNavButton />
        <BotList />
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
