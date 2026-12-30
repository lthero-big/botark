import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { HarkProjects } from '../hark/HarkProjects'
import { Bell, BellRing, BookOpen, Check, ChevronRight, Eye, Globe, Pin, PinOff, RefreshCw } from 'lucide-react'
import { memo, useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { OpenSidebarButton } from '@/components/layout/OpenSidebarButton'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { getPlatformInspector } from '@/components/info/platformInspector'
import { ArkComposeNewSvg, ArkDrawerToggleSvg } from '@/components/ui/ArkGlyphs'
import { AccountSwitcher } from './AccountSwitcher'
import { TranscriptSearchButton } from './TranscriptSearchBar'
import { triggerShareConversation } from './ShareConversationDialog'
import { TranscriptExportMenu } from './TranscriptExportMenu'
import { BotAvatar } from '@/components/ui/Avatar'
import { IconButton } from '@/components/ui/IconButton'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '@/components/ui/Menu'
import { STATUS_LABEL } from '@/components/ui/Status'
import { resolveLocalAccountStatus } from '@shared/hub/localAccountStatus'
import { resolveBotIdentity } from '@/lib/botIdentity'
import { isLocalBotMainSessionAuthorized } from '@/lib/botRouteMapping'
import { isElectron } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { buildBotTranscript, platformDisplayName } from '@/lib/conversationExport'
import {
  resolveLongMessageAlignment,
  type ConversationCollapseMode,
  type ReadingFontSize,
  type ReadingWidth
} from '@/lib/longMessageReading'
import { resolveExecutionBadge } from '@/lib/platformCapabilities'
import { platformIcon } from '@/lib/platformIcons'
import { getBotAccounts } from '@/lib/selectors'
import { shortcutLabel } from '@/lib/shortcuts'
import { useAccountIdentityStore } from '@/store/accountIdentityStore'
import { setBotPin } from '@/services/botPinSync'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useReadingPrefsStore } from '@/store/readingPrefsStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { selectIsWatched, useWatchStore } from '@/store/watchStore'
import { toggleBotWatch } from '@/services/turnWatch'
import { adapterRegistry } from '@adapters/registry'
import type { Bot } from '@/types'
import { t } from '@/lib/i18n'

interface AgentOption {
  id: string
  name: string
}

function useEnsureGrokAgentBound(bot: Bot): void {
  const setSelectedAgent = useBotStore((s) => s.setSelectedAgent)
  const account = useBotStore((s) => s.accounts[bot.activeAccountId])

  useEffect(() => {
    if (bot.platformId !== 'grok' || !account) return
    const adapter = adapterRegistry.get('grok') as {
      listCachedAgents?: (id: string) => AgentOption[]
      refreshAgents?: (id: string) => Promise<AgentOption[]>
      bindConversationAgent?: (c: string, a: string, accId?: string) => void
    }
    if (bot.selectedAgentId) {
      adapter?.bindConversationAgent?.(bot.id, bot.selectedAgentId, account.id)
      return
    }
    let current = true
    const apply = (list: AgentOption[]) => {
      if (!current) return
      const pick = list[0]?.id
      if (!pick) return
      adapter?.bindConversationAgent?.(bot.id, pick, account.id)
      setSelectedAgent(bot.id, pick)
    }
    const cached = adapter?.listCachedAgents?.(account.id) ?? []
    if (cached.length) {
      apply(cached.map((a) => ({ id: a.id, name: a.name })))
      return
    }
    void adapter
      ?.refreshAgents?.(account.id)
      .then((list) => apply((list ?? []).map((a) => ({ id: a.id, name: a.name }))))
      .catch(() => undefined)
    return () => { current = false }
  }, [bot.id, bot.platformId, bot.selectedAgentId, account?.id, account?.status, setSelectedAgent])
}

export const ChatHeader = memo(function ChatHeader({ bot, showTranscriptSearch }: { bot: Bot; showTranscriptSearch: boolean }) {
  useDesktopLocale()
  const locale = usePrefsStore((s) => s.locale)
  const hasMessages = useBotStore((s) => (s.messages[bot.id]?.length ?? 0) > 0)
  const infoOpen = useBotStore((s) => s.infoPanelOpen)
  const toggleInfoPanel = useBotStore((s) => s.toggleInfoPanel)
  const webSessionOpen = useBotStore((s) => s.webSessionOpen)
  const toggleWebSession = useBotStore((s) => s.toggleWebSession)
  const startNewMuseSession = useBotStore((s) => s.startNewMuseSession)
  const startNewGrokSession = useBotStore((s) => s.startNewGrokSession)
  const startNewGeminiSession = useBotStore((s) => s.startNewGeminiSession)
  const startNewQwenSession = useBotStore((s) => s.startNewQwenSession)
  const startNewDoubaoSession = useBotStore((s) => s.startNewDoubaoSession)
  const startNewHermesSession = useBotStore((s) => s.startNewHermesSession)
  const startNewAntigravitySession = useBotStore((s) => s.startNewAntigravitySession)
  const startNewGeminiWebSession = useBotStore((s) => s.startNewGeminiWebSession)
  const connectAccount = useBotStore((s) => s.connectAccount)
  const setActiveAccount = useBotStore((s) => s.setActiveAccount)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const documentCanvasOpen = useBotStore((s) => Boolean(s.activeDocument))
  const typing = useBotStore((s) => s.typing[bot.id] === true)
  const activeAccount = useBotStore((s) => s.accounts[bot.activeAccountId])
  const allBots = useBotStore((s) => s.bots)
  const allAccounts = useBotStore((s) => s.accounts)
  const botAccounts = useBotStore(useShallow((s) => getBotAccounts(bot, s.accounts)))
  const identityEntries = useAccountIdentityStore((s) => s.entries)
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const hubNodes = hubScope?.nodes
  const isMainSessionGrokAuthorized =
    bot.platformId === 'grok' && isLocalBotMainSessionAuthorized(bot.id, hubScope)
  const contextInspectorOpen = useUnifiedSurfaceStore((s) => s.contextInspectorOpen)
  const toggleContextInspector = useUnifiedSurfaceStore((s) => s.toggleContextInspector)
  const globalReadingPrefs = useReadingPrefsStore((s) => s.global)
  const setGlobalReadingPrefs = useReadingPrefsStore((s) => s.setGlobalPrefs)
  const conversationReadingPref = useReadingPrefsStore((s) => s.conversationPrefs[bot.id])
  const setConversationReadingPref = useReadingPrefsStore((s) => s.setConversationPref)
  const clearConversationReadingPref = useReadingPrefsStore((s) => s.clearConversationPref)
  const inspector = getPlatformInspector(bot.platformId)
  const [startingFresh, setStartingFresh] = useState(false)
  const [newConversationError, setNewConversationError] = useState<string>()

  const identity = useMemo(
    () => resolveBotIdentity(bot, allBots, allAccounts, identityEntries),
    [bot, allBots, allAccounts, identityEntries]
  )
  const platformBadgeIcon = platformIcon(bot.platformId)
  const activeCollapseMode: ConversationCollapseMode = conversationReadingPref?.mode ?? 'inherit'
  const activeFontSize: ReadingFontSize = conversationReadingPref?.fontSize ?? globalReadingPrefs.fontSize
  const activeReadingWidth: ReadingWidth = conversationReadingPref?.readingWidth ?? globalReadingPrefs.readingWidth
  const activeLongMessageAlignment = resolveLongMessageAlignment(globalReadingPrefs.longMessageAlignment)

  const handleNewConversation = async () => {
    setStartingFresh(true)
    setNewConversationError(undefined)
    try {
      switch (bot.platformId) {
        case 'meta-muse':
          await startNewMuseSession(bot.id)
          break
        case 'gemini':
          await startNewGeminiSession(bot.id)
          break
        case 'qwen':
          await startNewQwenSession(bot.id)
          break
        case 'doubao':
          await startNewDoubaoSession(bot.id)
          break
        case 'gemini-web':
          startNewGeminiWebSession(bot.id)
          break
        case 'hermes':
          await startNewHermesSession(bot.id)
          break
        case 'antigravity':
          startNewAntigravitySession(bot.id)
          break
        case 'grok':
          await startNewGrokSession(bot.id)
          break
      }
    } catch (error) {
      setNewConversationError(error instanceof Error ? error.message : String(error))
    } finally {
      setStartingFresh(false)
    }
  }

  const status = activeAccount?.status ?? 'offline'
  const activity = useBotStore((s) => s.activity[bot.activeAccountId])
  const resolvedAccountStatus = useMemo(
    () =>
      resolveLocalAccountStatus({
        platformId: bot.platformId,
        status,
        statusDetail: activeAccount?.statusDetail,
        gatewayState: activeAccount?.gatewayState,
        runState: activeAccount?.runState,
        pending: activeAccount?.pending,
        typing,
        activityBusy: activity?.busy,
        locale
      }),
    [bot.platformId, status, activeAccount?.statusDetail, activeAccount?.gatewayState, activeAccount?.runState, activeAccount?.pending, typing, activity?.busy, locale]
  )
  const effectiveStatus = resolvedAccountStatus.connectionStatus
  const execBadge = useMemo(
    () =>
      resolveExecutionBadge({
        platformId: bot.platformId,
        isElectron,
        accountStatus: effectiveStatus,
        nodes: hubNodes
      }),
    [bot.platformId, effectiveStatus, hubNodes]
  )
  const watched = useWatchStore(selectIsWatched(`bot:${bot.id}`))
  const activityLine = activity
    ? `${activity.emoji ? activity.emoji + ' ' : ''}${activity.text || (activity.busy ? t('Working…') : '')}${
        activity.subagents && activity.subagents > 0 ? ` · ${activity.subagents} subagents` : ''
      }`.trim()
    : ''

  useEnsureGrokAgentBound(bot)

  const singleStatusLabel = useMemo(() => {
    if (!resolvedAccountStatus.isReady) {
      return resolvedAccountStatus.summaryLabel
    }
    if (effectiveStatus === 'online') return execBadge.label
    if (execBadge.kind === 'node_offline') {
      return execBadge.label
    }
    return STATUS_LABEL[effectiveStatus]
  }, [resolvedAccountStatus, effectiveStatus, execBadge])

  return (
    <>
    <PaneHeader className="grid grid-cols-[36px_minmax(0,1fr)_36px] items-center gap-2 px-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)] sm:gap-3">
      {/* Left track: optional wide-screen activity; keeps center capsule mathematically centered */}
      <div className="flex min-w-0 items-center justify-start overflow-hidden">
        <OpenSidebarButton />
        {(bot.platformId === 'hark' || Boolean(activityLine)) && !documentCanvasOpen && (
          <div className={cn('hidden min-w-0 items-center gap-2', infoOpen ? '2xl:flex' : 'xl:flex')}>
            {bot.platformId === 'hark' && <HarkProjects key={bot.activeAccountId} botId={bot.id} compact />}
            {activityLine ? (
              <span
                className="min-w-0 truncate text-[12px] text-ink-muted shimmer-text"
                title={activityLine}
                data-muse-activity
              >
                {activityLine}
              </span>
            ) : null}
          </div>
        )}
      </div>

      {/* Center track: horizontally centered Bot avatar / name / single honest status capsule */}
      <div className="flex min-w-0 max-w-full items-center justify-center">
        <button
          type="button"
          data-capsule
          data-header-centered="true"
          data-route-key={identity.routeKey}
          onClick={toggleInfoPanel}
          aria-expanded={infoOpen}
          title={`${identity.accessibleLabel} · ${singleStatusLabel}`}
          className={cn(
            'no-drag group press flex h-10 min-w-0 max-w-full shrink items-center gap-2 overflow-hidden rounded-full pr-3 pl-2 sm:pr-3.5',
            documentCanvasOpen ? 'max-w-[240px]' : 'max-w-[min(100%,340px)]',
            'border-[0.5px] border-line-strong bg-main shadow-float hover:bg-surface'
          )}
        >
          <BotAvatar
            emoji={bot.emoji}
            seed={bot.id}
            avatar={bot.avatar}
            avatarShape={bot.avatarShape}
            avatarColor={bot.avatarColor}
            platformId={bot.platformId}
            isWorking={typing || Boolean(activity?.busy)}
            followPointer
            size="xs"
            ringClassName="ring-main"
          />
          <span className="flex min-w-0 flex-col items-start">
            <span className="flex max-w-full min-w-0 items-center gap-1.5">
              <h1 className="max-w-full min-w-0 truncate text-[14px] leading-[18px] font-medium text-ink">{bot.name}</h1>
              {(identity.isDuplicateName || identity.showHubBadge) && (
                <span
                  data-testid="chat-header-disambiguate"
                  className="hidden max-w-[140px] shrink-0 items-center gap-1 rounded-full border border-status-attention/30 bg-status-attention/10 px-1.5 py-0.2 text-[10.5px] leading-4 font-medium text-status-attention-ink sm:inline-flex"
                >
                  {platformBadgeIcon && (
                    <img
                      src={platformBadgeIcon}
                      alt=""
                      aria-hidden
                      draggable={false}
                      className="size-3 shrink-0 rounded-[3px] object-cover"
                    />
                  )}
                  <span className="truncate">{identity.disambiguationBadge}</span>
                </span>
              )}
            </span>
            <span className="-mt-0.5 max-w-full truncate text-[10.5px] leading-[13px] text-ink-muted" data-capsule-status>
              {(identity.isDuplicateName || identity.showHubBadge) ? (
                <>
                  <span className="font-medium text-status-attention-ink sm:hidden">{identity.disambiguationBadge} · </span>
                  {singleStatusLabel}
                  {identity.collaborationMode === 'shared_workspace'
                    ? desktopCopy(' · 共享协作空间', ' · Shared workspace')
                    : desktopCopy(' · 隔离账号', ' · Isolated account')}
                </>
              ) : (
                singleStatusLabel
              )}
            </span>
          </span>
          <ChevronRight
            aria-hidden
            className={cn(
              '-ml-2 size-4 w-0 shrink-0 -translate-x-1.5 text-ink-muted opacity-0 blur-[3px]',
              'transition-[width,margin,opacity,filter,translate] duration-[290ms] ease-spring-tap',
              'group-hover:ml-0 group-hover:w-4 group-hover:translate-x-0 group-hover:opacity-100 group-hover:blur-none',
              'group-focus-visible:ml-0 group-focus-visible:w-4 group-focus-visible:translate-x-0 group-focus-visible:opacity-100 group-focus-visible:blur-none'
            )}
          />
        </button>
      </div>

      {/* Right track: actions; mobile keeps single button so center stays balanced on 390px */}
      <div className="flex shrink-0 items-center justify-end gap-1">
        {botAccounts.length > 1 && !documentCanvasOpen && (
          <div className="hidden sm:block">
            <AccountSwitcher
              bot={bot}
              accounts={botAccounts}
              onSelect={(accountId) => setActiveAccount(bot.id, accountId)}
              onManage={() => setSettingsOpen(true, 'bot-connections')}
            />
          </div>
        )}
        <Menu>
          <MenuTrigger
            aria-label={desktopCopy('当前会话阅读偏好', 'Conversation reading preferences')}
            title={desktopCopy('当前会话阅读偏好（长文展开 / 字号 / 宽度）', 'Conversation reading preferences')}
            className={cn(
              'no-drag press-icon hidden size-8 shrink-0 place-items-center rounded-full text-ink-secondary transition-colors hover:bg-hover hover:text-ink sm:grid',
              conversationReadingPref && 'bg-accent-50 text-accent-600'
            )}
          >
            <BookOpen className="size-4" aria-hidden />
          </MenuTrigger>
          <MenuContent align="end" className="w-60">
            <MenuLabel>{desktopCopy('长消息阅读（本会话）', 'Long-message reading')}</MenuLabel>
            <MenuItem onSelect={() => setConversationReadingPref(bot.id, { mode: 'inherit' })}>
              <span className="flex-1">{desktopCopy('跟随全局设置', 'Follow global setting')}</span>
              {activeCollapseMode === 'inherit' && <Check className="size-3.5 text-accent-600" aria-hidden />}
            </MenuItem>
            <MenuItem onSelect={() => setConversationReadingPref(bot.id, { mode: 'always_expand' })}>
              <span className="flex-1">{desktopCopy('始终内联全文展开', 'Always expand inline')}</span>
              {activeCollapseMode === 'always_expand' && <Check className="size-3.5 text-accent-600" aria-hidden />}
            </MenuItem>
            <MenuItem onSelect={() => setConversationReadingPref(bot.id, { mode: 'auto_collapse' })}>
              <span className="flex-1">{desktopCopy('超长自动折叠预览', 'Auto-collapse long replies')}</span>
              {activeCollapseMode === 'auto_collapse' && <Check className="size-3.5 text-accent-600" aria-hidden />}
            </MenuItem>
            <MenuSeparator />
            <MenuLabel>{desktopCopy('字号', 'Font size')}</MenuLabel>
            {(['compact', 'comfortable', 'large'] as const).map((size) => (
              <MenuItem key={size} onSelect={() => setConversationReadingPref(bot.id, { fontSize: size })}>
                <span className="flex-1">
                  {size === 'compact'
                    ? desktopCopy('紧凑 (13.5px)', 'Compact (13.5px)')
                    : size === 'large'
                      ? desktopCopy('大号 (16px)', 'Large (16px)')
                      : desktopCopy('舒适 (14.5px)', 'Comfortable (14.5px)')}
                </span>
                {activeFontSize === size && <Check className="size-3.5 text-accent-600" aria-hidden />}
              </MenuItem>
            ))}
            <MenuSeparator />
            <MenuLabel>{desktopCopy('长文对齐', 'Long-message alignment')}</MenuLabel>
            {(['left', 'center'] as const).map((alignment) => (
              <MenuItem
                key={alignment}
                onSelect={() => setGlobalReadingPrefs({ longMessageAlignment: alignment })}
              >
                <span className="flex-1">
                  {alignment === 'center'
                    ? desktopCopy('居中', 'Centered')
                    : desktopCopy('左对齐', 'Left')}
                </span>
                {activeLongMessageAlignment === alignment && (
                  <Check className="size-3.5 text-accent-600" aria-hidden />
                )}
              </MenuItem>
            ))}
            <MenuSeparator />
            <MenuLabel>{desktopCopy('阅读宽度', 'Reading width')}</MenuLabel>
            {(['standard', 'wide', 'full'] as const).map((width) => (
              <MenuItem key={width} onSelect={() => setConversationReadingPref(bot.id, { readingWidth: width })}>
                <span className="flex-1">
                  {width === 'standard'
                    ? desktopCopy('标准 (780px)', 'Standard (780px)')
                    : width === 'wide'
                      ? desktopCopy('宽屏 (960px)', 'Wide (960px)')
                      : desktopCopy('全宽自适应', 'Full width')}
                </span>
                {activeReadingWidth === width && <Check className="size-3.5 text-accent-600" aria-hidden />}
              </MenuItem>
            ))}
            {conversationReadingPref && (
              <>
                <MenuSeparator />
                <MenuItem onSelect={() => clearConversationReadingPref(bot.id)}>
                  {desktopCopy('恢复全局默认', 'Reset to global default')}
                </MenuItem>
              </>
            )}
          </MenuContent>
        </Menu>
        <IconButton
          label={watched ? t('Watching this turn') : t('Notify when finished')}
          active={watched}
          disabled={!typing && !activity?.busy && !watched}
          onClick={() => toggleBotWatch(bot)}
          className="hidden sm:inline-flex"
        >
          {watched ? <BellRing /> : <Bell />}
        </IconButton>
        {inspector.supportsQuickNewConversation && !isMainSessionGrokAuthorized && (
          <IconButton
            label={t('New conversation')}
            disabled={
              startingFresh ||
              (bot.platformId === 'grok' && (!bot.activeAccountId || !bot.selectedAgentId))
            }
            onClick={() => void handleNewConversation()}
            className="hidden sm:inline-flex"
          >
            <ArkComposeNewSvg />
          </IconButton>
        )}
        {bot.activeAccountId && (
          <IconButton
            label={t('Sync conversation')}
            disabled={activeAccount?.pending}
            onClick={() => void connectAccount(bot.activeAccountId)}
            className="hidden sm:inline-flex"
          >
            <RefreshCw className={cn(activeAccount?.pending && 'animate-spin')} />
          </IconButton>
        )}
        {showTranscriptSearch && (
          <span className="hidden sm:inline-flex">
            <TranscriptSearchButton />
          </span>
        )}
        <span className="hidden sm:inline-flex">
          <IconButton
            label={desktopCopy('上下文透视', 'Context inspector')}
            active={contextInspectorOpen}
            onClick={toggleContextInspector}
          >
            <Eye />
          </IconButton>
        </span>
        {hasMessages && (
          <span className="hidden sm:inline-flex">
            <TranscriptExportMenu
              getDocument={() => {
                const state = useBotStore.getState()
                const current = state.bots.find((item) => item.id === bot.id)
                if (!current) return null
                return buildBotTranscript(
                  current,
                  platformDisplayName(current.platformId),
                  state.messages[bot.id] ?? [],
                  locale
                )
              }}
            >
              <MenuItem onSelect={() => triggerShareConversation({ botId: bot.id })}>
                <Globe aria-hidden />
                {t('Share conversation')}
              </MenuItem>
            </TranscriptExportMenu>
          </span>
        )}
        <IconButton
          label={bot.pinned ? t('Unpin from sidebar') : t('Pin to sidebar')}
          active={bot.pinned === true}
          onClick={() => void setBotPin(bot.id, !bot.pinned)}
          className="hidden sm:inline-flex"
        >
          {bot.pinned ? <PinOff /> : <Pin />}
        </IconButton>
        {inspector.supportsWebSession && (
          <IconButton
            label={webSessionOpen ? t('Back to conversation') : t('Show web session')}
            active={webSessionOpen}
            onClick={toggleWebSession}
            className="hidden sm:inline-flex"
          >
            <Globe />
          </IconButton>
        )}
        <IconButton
          label={infoOpen ? t('Hide details') : t('Show details')}
          shortcut={shortcutLabel('I')}
          active={infoOpen}
          onClick={toggleInfoPanel}
        >
          <ArkDrawerToggleSvg active={infoOpen} />
        </IconButton>
      </div>
    </PaneHeader>
    {newConversationError && (
      <p role="alert" className="mx-6 my-2 text-[13px] text-status-error">
        {t('Could not start a new conversation. {reason}', { reason: newConversationError })}
      </p>
    )}
    </>
  )
})
