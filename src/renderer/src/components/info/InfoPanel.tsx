import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { GeminiInfoSections } from '@/components/gemini/GeminiInfoSections'
import { QwenInfoSections } from '@/components/qwen/QwenInfoSections'
import { DoubaoInfoSections } from '@/components/doubao/DoubaoInfoSections'
import { GeminiWebAccountSection, GeminiWebConversationsSection } from '@/components/gemini-web/GeminiWebInfoSections'
import { setRoomAdministrator, useRooms } from '@/rooms/roomStore'
import { useState } from 'react'
import { ExternalLink, Pencil, Server, Settings2, Users, X } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { defaultSettingsTabForPlatform } from '@/components/settings/settingsTabs'
import { TodayQuotaSection, TodayIdeasSection, TodayConnectorsSection, TodayTasksSection, TodayAutomationsSection, TodayMemoriesSection } from '@/components/today/TodayInfoSections'
import { ApprovalsSection } from '@/components/muse/ApprovalsSection'
import { AgentDiagnosticSection } from '@/components/muse/AgentDiagnosticSection'
import { ComputerSection } from '@/components/muse/ComputerSection'
import { GoalsSection } from '@/components/muse/GoalsSection'
import { IdeaCardsSection } from '@/components/muse/IdeaCardsSection'
import {
  GrokAccountAuthSection,
  GrokAgentsAndRoomsSection,
  GrokAutomationsSection,
  GrokComputerSection,
  GrokConnectorsAndMcpSection,
  GrokFilesSection,
  GrokMemoriesAndSkillsSection,
  GrokMembersSection,
  GrokSessionsSection,
  GrokTasksAndSubagentsSection
} from '@/components/grok/GrokInfoSections'
import { GrokSharingSection } from '@/components/grok/GrokSharingSection'
import {
  HarkBillingSection,
  HarkComputerSection,
  HarkConnectorsSection,
  HarkConversationsSection,
  HarkHomeCardsSection,
  HarkInviteAndSessionsSection,
  HarkLibrarySection,
  HarkScheduledTasksSection
} from '@/components/hark/HarkInfoSections'
import {
  DotCredentialsAndQuotaSection,
  DotGoalAndThreadsSection,
  DotLibrarySection,
  DotOrbitProfilesSection
} from '@/components/dot/DotInfoSections'
import {
  HermesJobsSection,
  HermesServerSection,
  HermesSessionsSection,
  HermesSkillsSection,
  HermesToolsetsSection
} from '@/components/hermes/HermesInfoSections'
import {
  AntigravityAccountAndModelSection,
  AntigravityAgentsSection,
  AntigravityConversationsSection,
  AntigravityEnvironmentsSection
} from '@/components/antigravity/AntigravityInfoSections'
import {
  CueAccountAuthSection,
  CueAgentContactsSection,
  CueAgentsSection,
  CueAutomationsSection,
  CueComputerSection,
  CueConnectorsSection,
  CueFilesSection,
  CueOverviewSection,
  CueSessionsSection,
  CueSkillsSection
} from '@/components/cue/CueInfoSections'
import {
  DsBotMemorySection,
  DsBotQuestionsSection,
  DsBotSchedulesSection,
  DsBotServerSection,
  DsBotTeamRosterSection,
  DsBotUsageSection
} from '@/components/dsbot/DsBotInfoSections'
import { MemorySection } from '@/components/muse/MemorySection'
import { PermissionsSection } from '@/components/muse/PermissionsSection'
import { SkillsSection } from '@/components/muse/SkillsSection'
import { ConnectorsSection } from '@/components/muse/ConnectorsSection'
import { FilesSection } from '@/components/muse/FilesSection'
import { InviteSection } from '@/components/muse/InviteSection'
import { PeersSection } from '@/components/muse/PeersSection'
import { SharedAgentsSection } from '@/components/muse/SharedAgentsSection'
import { ProxySection } from '@/components/muse/ProxySection'
import { QuotaSection } from '@/components/muse/QuotaSection'
import { SchedulesSection } from '@/components/muse/SchedulesSection'
import { SessionsSection } from '@/components/muse/SessionsSection'
import { resolveHubBotAvailability } from '@shared/hub/botAvailability'
import { mapLocalAccountToBotAvailability, resolveLocalAccountStatus } from '@shared/hub/localAccountStatus'
import { buildBotRouteKey } from '@shared/richMessage'
import { BotAvailabilityBadge } from '@/components/hub-client/BotAvailabilityBadge'
import { BotAvatar } from '@/components/ui/Avatar'
import { BotAvatarEditorDialog } from '@/components/ui/BotAvatarEditorDialog'
import { HubBotAvatarDialog } from '@/components/unified-bot/HubBotAvatarDialog'
import { BotDetailOverview } from '@/components/unified-bot/BotDetailDrawer'
import { IconButton } from '@/components/ui/IconButton'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { useGlide } from '@/hooks/useGlide'
import { useNarrowViewport } from '@/hooks/useNarrowViewport'
import { isElectron, isPureWebBrowser } from '@/lib/bridge'
import { HubBotSettingsEditor, useCanRenameHubBots } from '@/components/unified-bot/HubBotSettingsEditor'
import { cn } from '@/lib/cn'
import { getHubBotAppearance, useHubBotAppearanceVersion } from '@/lib/hubBotAppearance'
import { getOfficialHttpsUrl } from '@/lib/platformCapabilities'
import { getBotAccounts } from '@/lib/selectors'
import { shortcutLabel } from '@/lib/shortcuts'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import type { Bot, BotAccount } from '@/types'
import { AccountList } from './AccountList'
import {
  ManageCopyDetail,
  ManageNavRows,
  ManageTabs,
  ManageUnsupported,
  useManageCopies,
  type ManageTab
} from './ManageCopies'
import { MemoryEditor } from './MemoryEditor'
import { EmptyLine, Section, SectionsCollapsed } from './Section'
import {
  getPlatformInspector,
  resolveInspectorTab,
  type InspectorTabId,
  type InspectorTabSpec
} from './platformInspector'
import { t } from '@/lib/i18n'

export function findMatchedHubBot(
  bot: Pick<Bot, 'id' | 'platformId' | 'activeAccountId'>,
  hubScope: ReturnType<ReturnType<typeof useHubConnectionStore.getState>['getActiveScopedData']>,
  routeKey?: string
) {
  if (!hubScope) return undefined
  if (routeKey) {
    return hubScope.bots.find(
      (entry) => entry.routeKey === routeKey || buildBotRouteKey(entry.route) === routeKey
    )
  }
  return (
    hubScope.bots.find((entry) => entry.routeKey === bot.id) ??
    hubScope.bots.find(
      (entry) =>
        entry.route.botId === bot.id &&
        entry.providerId === bot.platformId &&
        entry.route.accountId === bot.activeAccountId
    ) ??
    hubScope.bots.find((entry) => entry.route.botId === bot.id && entry.providerId === bot.platformId) ??
    hubScope.bots.find(
      (entry) => entry.providerId === bot.platformId && entry.route.accountId === bot.activeAccountId
    )
  )
}

/**
 * Pure guard for hiding desktop-local credential/login forms and desktop IPC panels
 * inside right-side `InfoPanel` (`RHEA-773` Defect #3 · zero-credential Web boundary).
 */
export function shouldHideDesktopLocalInfoControls(params: {
  readonly isWebRuntime?: boolean
  readonly matchedHubLocality?: 'cloud_bot' | 'desktop_local_node'
  readonly hasLocalStoreBot: boolean
}): boolean {
  const webRuntime = params.isWebRuntime ?? isPureWebBrowser()
  if (webRuntime) return true
  return params.matchedHubLocality === 'desktop_local_node' && !params.hasLocalStoreBot
}

/**
 * The current account's own desktop Bot this panel shows, matched by its full route only. Editing must
 * not use the platform + account fallback of `findMatchedHubBot`: it could change another Bot.
 */
export function findEditableHubBot(
  bot: Pick<Bot, 'id' | 'platformId' | 'activeAccountId'>,
  hubScope: ReturnType<ReturnType<typeof useHubConnectionStore.getState>['getActiveScopedData']>
) {
  return hubScope?.bots.find((entry) =>
    entry.enabled && entry.locality === 'desktop_local_node' && entry.route.accountId === hubScope.accountId &&
    (entry.routeKey === bot.id || (entry.route.botId === bot.id &&
      entry.providerId === bot.platformId && entry.route.accountId === bot.activeAccountId)))
}

function resolveInspectorBotAvailability(
  bot: Bot,
  account: BotAccount | undefined,
  hubScope: ReturnType<ReturnType<typeof useHubConnectionStore.getState>['getActiveScopedData']>,
  routeKey?: string
) {
  const hubNodes = hubScope?.nodes ?? []
  const matchedHubBot = findMatchedHubBot(bot, hubScope, routeKey)
  if (matchedHubBot) {
    return resolveHubBotAvailability({
      bot: matchedHubBot,
      nodes: hubNodes
    })
  }
  const onlineNode = hubNodes.find((n) => n.status === 'online')
  const anyNode = onlineNode ?? hubNodes[0]
  return mapLocalAccountToBotAvailability({
    account: {
      platformId: bot.platformId,
      status: account?.status ?? 'offline',
      statusDetail: account?.statusDetail,
      gatewayState: account?.gatewayState,
      runState: account?.runState,
      pending: account?.pending
    },
    isElectron,
    nodeHealth: anyNode ? anyNode.status : 'offline',
    nodeId: anyNode?.nodeId,
    nodeDisplayName: anyNode?.displayName,
    nodeOfflineReason: anyNode?.offlineReason,
    lastHeartbeatAtMs: anyNode?.lastHeartbeatAtMs ?? null
  })
}

/** Compact header row: avatar (click: appearance editor), name (click: rename), orthogonal status & platform. */
function BotHero({
  bot,
  account,
  readOnlyRemote = false,
  hasLocalStoreBot = true,
  hubRouteKey
}: {
  bot: Bot
  account?: BotAccount
  readOnlyRemote?: boolean
  hasLocalStoreBot?: boolean
  hubRouteKey?: string
}) {
  const renameBot = useBotStore((s) => s.renameBot)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const typing = useBotStore((s) => s.typing[bot.id] === true)
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const [editing, setEditing] = useState(false)
  const [avatarEditorOpen, setAvatarEditorOpen] = useState(false)
  const matchedHubBot = !hasLocalStoreBot ? findMatchedHubBot(bot, hubScope, hubRouteKey) : undefined
  const editableHubBot = readOnlyRemote ? findEditableHubBot(bot, hubScope) : undefined
  const canRenameHubBot = useCanRenameHubBots()
  const hubConnected = useHubConnectionStore(
    (s) => s.wsStatus === 'connected' && s.getActiveProfile()?.connectionState === 'connected'
  )
  const hubScopeKey = useHubConnectionStore((s) => s.getActiveScopeKey())
  useHubBotAppearanceVersion()
  const hubAppearanceKey = !hasLocalStoreBot
    ? (hubRouteKey ?? editableHubBot?.routeKey ?? matchedHubBot?.routeKey)
    : undefined
  const look = (hubAppearanceKey ? getHubBotAppearance(hubScopeKey, hubAppearanceKey) : undefined) ?? bot
  const avatarSeed = hubAppearanceKey ?? bot.id
  const hubAvatarEditorBot =
    !editableHubBot && hubAppearanceKey && hubScopeKey
      ? {
          ...bot,
          id: hubAppearanceKey,
          avatar: look.avatar,
          avatarShape: look.avatarShape,
          avatarColor: look.avatarColor
        }
      : null
  const canOpenAvatarEditor = Boolean(editableHubBot || hubAvatarEditorBot || hasLocalStoreBot)
  const inspector = getPlatformInspector(bot.platformId)
  const availability = resolveInspectorBotAvailability(bot, account, hubScope, hubRouteKey)
  const localStatus = resolveLocalAccountStatus({
    platformId: bot.platformId,
    status: account?.status ?? 'offline',
    statusDetail: account?.statusDetail,
    gatewayState: account?.gatewayState,
    runState: account?.runState,
    pending: account?.pending,
    typing
  })
  const avatarStatus = availability.isAvailable
    ? localStatus.isRunning
      ? 'busy'
      : 'online'
    : availability.dotTone === 'attention'
      ? 'connecting'
      : availability.dotTone === 'error'
        ? 'error'
        : 'offline'

  return (
    <>
    <div className="flex items-center gap-3 px-4 pb-3" data-testid="info-panel-bot-hero">
      <button
        type="button"
        disabled={!canOpenAvatarEditor}
        onClick={() => {
          if (editableHubBot) setEditing(true)
          else if (canOpenAvatarEditor) setAvatarEditorOpen(true)
        }}
        aria-label={t('Bot appearance')}
        title={t('Bot appearance')}
        className="press-icon shrink-0 rounded-full disabled:cursor-default"
      >
        <span key={`${look.avatar ?? 'mark'}:${look.avatarShape ?? ''}:${look.avatarColor ?? ''}`} className="inline-flex animate-mark-pop">
          <BotAvatar
            emoji={bot.emoji}
            seed={avatarSeed}
            avatar={look.avatar}
            avatarShape={look.avatarShape}
            avatarColor={look.avatarColor}
            platformId={bot.platformId}
            status={avatarStatus}
            isWorking={availability.isAvailable && typing}
            followPointer
            size="md"
            ringClassName="ring-main"
          />
        </span>
      </button>
      {hubAvatarEditorBot && avatarEditorOpen && hubScopeKey && hubAppearanceKey ? (
        <HubBotAvatarDialog
          bot={hubAvatarEditorBot}
          scopeKey={hubScopeKey}
          routeKey={hubAppearanceKey}
          onClose={() => setAvatarEditorOpen(false)}
        />
      ) : hasLocalStoreBot ? (
        <BotAvatarEditorDialog bot={bot} open={avatarEditorOpen} onOpenChange={setAvatarEditorOpen} />
      ) : null}
      <div className="min-w-0 flex-1">
        {editing && !editableHubBot ? (
          <InlineEdit
            value={bot.name}
            label={t('Bot name')}
            className="h-7 text-[15px] font-semibold"
            onCommit={(name) => renameBot(bot.id, name)}
            onDone={() => setEditing(false)}
          />
        ) : (
          <p className="truncate text-[15px] leading-5 font-semibold tracking-tight text-ink">{bot.name}</p>
        )}
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px] text-ink-secondary">
          <BotAvailabilityBadge
            resolution={availability}
            variant="inline"
            testId="info-panel-exec-badge"
          />
          <span className="truncate text-ink-muted">· {inspector.displayName}</span>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <IconButton
          label={desktopCopy('该 Bot 独立设置', 'Bot settings')}
          onClick={() =>
            setSettingsOpen(
              true,
              readOnlyRemote ? 'bot-connections' : defaultSettingsTabForPlatform(bot.platformId)
            )
          }
        >
          <Settings2 />
        </IconButton>
        {(!readOnlyRemote || (editableHubBot && canRenameHubBot)) && (
          <IconButton label={t('Rename')} onClick={() => setEditing(true)}>
            <Pencil />
          </IconButton>
        )}
      </div>
    </div>
    {editing && editableHubBot && (
      <div className="px-4 pb-3">
        <HubBotSettingsEditor
          key={editableHubBot.routeKey}
          hubBot={editableHubBot}
          connected={hubConnected}
          onClose={() => setEditing(false)}
        />
      </div>
    )}
    </>
  )
}

function Tabs({
  tabs,
  platformKey,
  tab,
  onChange
}: {
  tabs: ReadonlyArray<InspectorTabSpec>
  platformKey: string
  tab: InspectorTabId
  onChange: (tab: InspectorTabId) => void
}) {
  const glide = useGlide<HTMLDivElement>(`${platformKey}:${tab}:${tabs.length}`, { axis: 'x' })
  return (
    <div
      ref={glide.ref}
      role="tablist"
      aria-label={t('Details panels')}
      className="relative mx-4 flex rounded-[10px] bg-hover p-0.5"
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        const delta = event.key === 'ArrowRight' ? 1 : -1
        const idx = Math.max(0, tabs.findIndex((item) => item.id === tab))
        const next = tabs[(idx + delta + tabs.length) % tabs.length]!.id
        onChange(next)
        glide.ref.current?.querySelector<HTMLButtonElement>(`[data-tab="${next}"]`)?.focus()
      }}
    >
      {glide.thumb && (
        <span aria-hidden className="absolute top-0.5 bottom-0.5 rounded-lg bg-surface shadow-float" style={glide.thumb} />
      )}
      {tabs.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          role="tab"
          data-tab={id}
          aria-selected={tab === id}
          tabIndex={tab === id ? 0 : -1}
          onClick={() => onChange(id)}
          className={cn(
            'press relative h-[30px] min-w-0 flex-1 rounded-lg px-1 text-[12px] tracking-tight whitespace-nowrap transition-colors',
            tab === id ? 'text-ink' : 'text-ink-secondary hover:text-ink'
          )}
        >
          {t(label)}
        </button>
      ))}
    </div>
  )
}

function NotesAndProxyCollapsed({
  bot,
  onUpdateNotes,
  extraBeforeProxy
}: {
  bot: Bot
  onUpdateNotes: (botId: string, notes: string) => void
  extraBeforeProxy?: React.ReactNode
}) {
  return (
    <SectionsCollapsed>
      {extraBeforeProxy}
      {bot.activeAccountId && <ProxySection accountId={bot.activeAccountId} />}
      <Section title={t('Notes')} count={(bot.memory ?? []).length || undefined}>
        <div className="flex flex-col gap-2">
          <MemoryEditor bot={bot} />
          <textarea
            value={bot.notes}
            onChange={(event) => onUpdateNotes(bot.id, event.target.value)}
            placeholder={t('Private notes')}
            aria-label={t('Notes')}
            rows={2}
            className="block w-full resize-none border-t border-line pt-2 bg-transparent text-[12.5px] leading-[18px] text-ink outline-none placeholder:text-ink-muted"
          />
        </div>
      </Section>
    </SectionsCollapsed>
  )
}

function SignInRequiredSection({
  title,
  platformName,
  bot,
  accounts
}: {
  title: string
  platformName: string
  bot: Bot
  accounts: BotAccount[]
}) {
  return (
    <>
      <Section title={title}>
        <EmptyLine>{t('Sign in to {name} to use this panel', { name: platformName })}</EmptyLine>
      </Section>
      <Section title={t('Accounts')} flush>
        <AccountList bot={bot} accounts={accounts} />
      </Section>
    </>
  )
}

export function InfoPanel({
  overrideBot,
  overrideAccount,
  overrideRouteKey
}: {
  overrideBot?: Bot
  overrideAccount?: BotAccount
  overrideRouteKey?: string
} = {}) {
  const storeBot = useBotStore((s) =>
    s.infoPanelOpen && !s.settingsOpen ? s.bots.find((b) => b.id === s.selectedBotId) : undefined
  )
  const infoPanelOpen = useBotStore((s) => s.infoPanelOpen && !s.settingsOpen)
  const bot = infoPanelOpen ? (overrideBot ?? storeBot) : undefined
  const [requestedTab, setTab] = useState<InspectorTabId>('overview')

  return bot ? (
    <OpenInfoPanel
      bot={bot}
      overrideAccount={overrideAccount}
      overrideRouteKey={overrideBot ? overrideRouteKey : undefined}
      requestedTab={requestedTab}
      setTab={setTab}
    />
  ) : null
}

function OpenInfoPanel({
  bot,
  overrideAccount,
  overrideRouteKey,
  requestedTab,
  setTab
}: {
  bot: Bot
  overrideAccount?: BotAccount
  overrideRouteKey?: string
  requestedTab: InspectorTabId
  setTab: (tab: InspectorTabId) => void
}) {
  useDesktopLocale()
  const [storeActiveAccount, ...storeAccounts] = useBotStore(
    useShallow((s) => [s.accounts[bot.activeAccountId], ...getBotAccounts(bot, s.accounts)] as const)
  )
  const hasLocalStoreBot = useBotStore((s) => s.bots.some((b) => b.id === bot.id))
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const activeAccount = storeActiveAccount ?? overrideAccount
  const accounts = storeAccounts.length > 0 ? storeAccounts : overrideAccount ? [overrideAccount] : []
  const toggleInfoPanel = useBotStore((s) => s.toggleInfoPanel)
  const updateNotes = useBotStore((s) => s.updateNotes)
  const openHubOpsDrawer = useUnifiedSurfaceStore((s) => s.openHubOpsDrawer)
  const hubProfile = useHubConnectionStore((s) => s.getActiveProfile())
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const hubConnected = useHubConnectionStore(
    (s) => s.wsStatus === 'connected' && s.getActiveProfile()?.connectionState === 'connected'
  )
  const matchedHubBot = findMatchedHubBot(bot, hubScope, overrideRouteKey)
  const hideDesktopLocalControls = shouldHideDesktopLocalInfoControls({
    matchedHubLocality: matchedHubBot?.locality,
    hasLocalStoreBot
  })
  const manage = useManageCopies(hideDesktopLocalControls ? matchedHubBot : undefined)
  const narrow = useNarrowViewport()
  const [openManageTab, setManageTab] = useState<ManageTab>('overview')
  const manageTab = manage?.supported ? openManageTab : 'overview'
  const [diagnosticsExpanded, setDiagnosticsExpanded] = useState(false)
  const coordinationRoomId = useRooms((s) => s.rooms.find((r) => r.coordinatorId === bot.id)?.id)
  const inspector = getPlatformInspector(bot.platformId)
  const activeTab = hideDesktopLocalControls ? 'overview' : resolveInspectorTab(bot.platformId, requestedTab)
  const activeTabLabel = inspector.tabs.find((item) => item.id === activeTab)?.label ?? 'Overview'
  const officialUrl = getOfficialHttpsUrl(bot.platformId)
  const availability = resolveInspectorBotAvailability(bot, activeAccount, hubScope, overrideRouteKey)
  const diagnosticRoute = hubScope
    ? matchedHubBot?.route ?? {
        hubId: hubScope.hubId,
        providerId: bot.platformId,
        accountId: bot.activeAccountId,
        botId: bot.id
      }
    : null

  return (
    <>
      <PaneHeader className="pr-3">
        <IconButton
          label={t('Close details')}
          shortcut={shortcutLabel('I')}
          className="no-drag ml-auto"
          onClick={toggleInfoPanel}
        >
          <X />
        </IconButton>
      </PaneHeader>

      <div className="min-h-0 flex-1 overflow-y-auto pb-4">
        {!(narrow && manageTab !== 'overview') && (
          <BotHero
            key={overrideRouteKey ?? bot.id}
            bot={bot}
            account={activeAccount}
            readOnlyRemote={hideDesktopLocalControls}
            hasLocalStoreBot={hasLocalStoreBot}
            hubRouteKey={overrideRouteKey}
          />
        )}
        {!hideDesktopLocalControls && (
          <Tabs
            tabs={inspector.tabs}
            platformKey={bot.platformId}
            tab={activeTab}
            onChange={setTab}
          />
        )}

        {manage?.supported && !narrow && <ManageTabs tab={manageTab} onChange={setManageTab} />}

        <div key={`${bot.id}:${activeTab}:${manageTab}`} className="animate-veil-in">
          {manage?.supported && manageTab !== 'overview' ? (
            <ManageCopyDetail
              key={manageTab}
              view={manage.view}
              viewer={manage.viewer}
              type={manageTab}
              onBack={narrow ? () => setManageTab('overview') : undefined}
            />
          ) : hideDesktopLocalControls ? (
            <>
              {manage?.supported && narrow && <ManageNavRows view={manage.view} onOpen={setManageTab} />}
              {manage?.supported === false && <ManageUnsupported />}
              <Section title={desktopCopy('Bot 信息', 'Bot info')}>
                <div className="space-y-2" data-testid="info-panel-bot-details">
                  <BotDetailOverview
                    hubBot={matchedHubBot}
                    platformId={bot.platformId}
                    nodes={hubScope?.nodes ?? []}
                    connected={hubConnected}
                    testId="info-panel-bot-overview"
                    className="divide-y divide-line/70 text-[12px]"
                  />
                  {!matchedHubBot && (
                    <p
                      data-testid="info-panel-directory-unavailable"
                      className="text-[11px] leading-relaxed text-ink-muted"
                    >
                      {desktopCopy(
                        '暂未同步到该 Bot 的目录信息，无法显示模型、执行节点与可见范围。',
                        'Directory metadata for this Bot is not synced yet, so model, execution node, and visibility details are unavailable.'
                      )}
                    </p>
                  )}
                </div>
              </Section>
              <Section title={desktopCopy('执行位置与同步', 'Execution & Sync')}>
              <div className="space-y-2.5 text-[12px]" data-testid="info-panel-remote-summary">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-ink-muted">{desktopCopy('执行状态', 'Availability')}</span>
                  <BotAvailabilityBadge resolution={availability} variant="inline" />
                </div>
                <p className="text-[11.5px] leading-relaxed text-ink-secondary">{availability.detail}</p>
                <p className="rounded-lg bg-sunken/70 px-2.5 py-2 text-[11px] leading-relaxed text-ink-muted">
                  {desktopCopy(
                    '平台登录态与凭据仅保存在授权桌面节点，Web 端不采集或上传本机 Cookie / Token。',
                    'Platform sessions stay on the authorized desktop execution node. Web never collects or uploads local cookies or tokens.'
                  )}
                </p>
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(true, 'bot-connections')}
                    className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-surface px-2 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
                  >
                    <Settings2 className="size-3" aria-hidden />
                    {desktopCopy('Bot 详情', 'Bot details')}
                  </button>
                  <button
                    type="button"
                    onClick={() => openHubOpsDrawer('server')}
                    className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-surface px-2 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
                  >
                    <Server className="size-3" aria-hidden />
                    {desktopCopy('节点与同步', 'Sync & nodes')}
                  </button>
                  <button
                    type="button"
                    onClick={() => openHubOpsDrawer('directory')}
                    className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-surface px-2 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
                  >
                    <Users className="size-3" aria-hidden />
                    {desktopCopy('通讯录/委派', 'Directory')}
                  </button>
                  {officialUrl && (
                    <a
                      href={officialUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-surface px-2 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
                    >
                      <ExternalLink className="size-3" aria-hidden />
                      {desktopCopy('官方原生网页', 'Official web')}
                    </a>
                  )}
                </div>
                {diagnosticRoute && (
                  <div className="border-t border-line/70 pt-2">
                    <button
                      type="button"
                      data-testid="info-panel-diagnostics-toggle"
                      aria-expanded={diagnosticsExpanded}
                      onClick={() => setDiagnosticsExpanded((v) => !v)}
                      className="text-[11px] font-medium text-ink-muted hover:text-ink"
                    >
                      {diagnosticsExpanded
                        ? desktopCopy('收起技术诊断信息', 'Hide technical diagnostics')
                        : desktopCopy('查看技术诊断信息', 'Show technical diagnostics')}
                    </button>
                    {diagnosticsExpanded && (
                      <dl
                        data-testid="info-panel-bot-tuple"
                        className="mt-2 space-y-0.5 rounded-lg bg-sunken/70 px-2.5 py-1.5 font-mono text-[10.5px] leading-4 text-ink-muted"
                      >
                        <div className="truncate" title={`hubId: ${diagnosticRoute.hubId}`}>
                          <dt className="inline text-ink-faint">hubId: </dt>
                          <dd className="inline text-ink-secondary">{diagnosticRoute.hubId}</dd>
                        </div>
                        <div className="truncate" title={`providerId: ${diagnosticRoute.providerId}`}>
                          <dt className="inline text-ink-faint">providerId: </dt>
                          <dd className="inline text-ink-secondary">{diagnosticRoute.providerId}</dd>
                        </div>
                        <div className="truncate" title={`accountId: ${diagnosticRoute.accountId}`}>
                          <dt className="inline text-ink-faint">accountId: </dt>
                          <dd className="inline text-ink-secondary">{diagnosticRoute.accountId}</dd>
                        </div>
                        <div className="truncate" title={`botId: ${diagnosticRoute.botId}`}>
                          <dt className="inline text-ink-faint">botId: </dt>
                          <dd className="inline text-ink-secondary">{diagnosticRoute.botId}</dd>
                        </div>
                      </dl>
                    )}
                  </div>
                )}
              </div>
            </Section>
            </>
          ) : activeTab === 'overview' ? (
            <>
              <Section title={desktopCopy("协作调度", "Collaboration")}>
                <label className="flex items-center gap-2 text-[13px]">
                  <input type="checkbox" checked={Boolean(coordinationRoomId)}
                    onChange={(e) => setRoomAdministrator(bot.id, e.target.checked)} />{desktopCopy("设为管理员", "Set as Administrator")}</label>
                {coordinationRoomId && (
                  <button type="button" className="mt-2 text-[12px] text-accent-600"
                    onClick={() => useBotStore.getState().selectBot(coordinationRoomId)}>{desktopCopy("打开调度对话", "Open coordination chat")}</button>
                )}
              </Section>
              {bot.platformId === 'today' && bot.activeAccountId && (
                <>
                  <TodayQuotaSection accountId={bot.activeAccountId} />
                  <TodayIdeasSection accountId={bot.activeAccountId} />
                  <TodayConnectorsSection accountId={bot.activeAccountId} />
                  <TodayTasksSection accountId={bot.activeAccountId} />
                  <TodayAutomationsSection accountId={bot.activeAccountId} />
                  <TodayMemoriesSection accountId={bot.activeAccountId} />
                </>
              )}
              {bot.platformId === 'meta-muse' && bot.activeAccountId && (
                <>
                  <QuotaSection accountId={bot.activeAccountId} />
                  <ApprovalsSection accountId={bot.activeAccountId} />
                  <SessionsSection accountId={bot.activeAccountId} />
                  <SchedulesSection accountId={bot.activeAccountId} />
                </>
              )}
              {bot.platformId === 'grok' && bot.activeAccountId && (
                <>
                  <GrokAccountAuthSection accountId={bot.activeAccountId} />
                  <GrokSharingSection bot={bot} />
                  <ApprovalsSection accountId={bot.activeAccountId} platformId="grok" />
                  <GrokSessionsSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                    botId={bot.id}
                  />
                  <GrokTasksAndSubagentsSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                  />
                  <GrokAutomationsSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                  />
                  <GrokMemoriesAndSkillsSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                  />
                </>
              )}
              {bot.platformId === 'hark' && bot.activeAccountId && (
                <>
                  <HarkBillingSection accountId={bot.activeAccountId} />
                  <HarkHomeCardsSection accountId={bot.activeAccountId} botId={bot.id} />
                  <HarkConversationsSection accountId={bot.activeAccountId} botId={bot.id} />
                  <HarkScheduledTasksSection accountId={bot.activeAccountId} />
                </>
              )}
              {bot.platformId === 'dot' && bot.activeAccountId && (
                <>
                  <DotCredentialsAndQuotaSection accountId={bot.activeAccountId} botId={bot.id} />
                  <DotOrbitProfilesSection accountId={bot.activeAccountId} botId={bot.id} />
                </>
              )}
              {bot.platformId === 'gemini' && <GeminiInfoSections key={bot.activeAccountId} bot={bot} />}
              {bot.platformId === 'qwen' && <QwenInfoSections key={bot.activeAccountId} bot={bot} />}
              {bot.platformId === 'doubao' && <DoubaoInfoSections key={bot.activeAccountId} bot={bot} />}
              {bot.platformId === 'gemini-web' && bot.activeAccountId && (
                <>
                  <GeminiWebAccountSection accountId={bot.activeAccountId} />
                  <GeminiWebConversationsSection
                    botId={bot.id}
                    accountId={bot.activeAccountId}
                    activeSessionId={bot.activeSessionId}
                  />
                </>
              )}
              {bot.platformId === 'hermes' && bot.activeAccountId && (
                <>
                  <HermesServerSection accountId={bot.activeAccountId} />
                  <ApprovalsSection accountId={bot.activeAccountId} platformId="hermes" />
                  <HermesSessionsSection accountId={bot.activeAccountId} botId={bot.id} />
                  <HermesJobsSection accountId={bot.activeAccountId} />
                </>
              )}
              {bot.platformId === 'antigravity' && bot.activeAccountId && (
                <>
                  <AntigravityAccountAndModelSection accountId={bot.activeAccountId} />
                  <AntigravityConversationsSection
                    botId={bot.id}
                    accountId={bot.activeAccountId}
                    activeSessionId={bot.activeSessionId}
                  />
                </>
              )}
              {bot.platformId === 'cue' && bot.activeAccountId && (
                <>
                  <CueAccountAuthSection accountId={bot.activeAccountId} />
                  <CueOverviewSection bot={bot} account={activeAccount} />
                  <CueSessionsSection accountId={bot.activeAccountId} bot={bot} />
                  <CueAutomationsSection accountId={bot.activeAccountId} />
                  <CueSkillsSection accountId={bot.activeAccountId} />
                </>
              )}
              {bot.platformId === 'ds-bot' && bot.activeAccountId && (
                <>
                  <DsBotServerSection accountId={bot.activeAccountId} agentId={bot.selectedAgentId} />
                  <ApprovalsSection accountId={bot.activeAccountId} platformId="ds-bot" />
                  <DsBotQuestionsSection accountId={bot.activeAccountId} />
                  <DsBotUsageSection accountId={bot.activeAccountId} agentId={bot.selectedAgentId} />
                  <DsBotSchedulesSection accountId={bot.activeAccountId} />
                </>
              )}

              <Section title={t('Accounts')} flush>
                <AccountList bot={bot} accounts={accounts} />
              </Section>

              <Section title={desktopCopy('执行位置与同步', 'Execution & Sync')}>
                <div className="space-y-2 text-[12px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-ink-muted">{desktopCopy('执行状态', 'Availability')}</span>
                    <BotAvailabilityBadge resolution={availability} variant="inline" />
                  </div>
                  <p className="text-[11.5px] leading-relaxed text-ink-secondary">{availability.detail}</p>
                  {hubProfile?.hubId && (
                    <p className="truncate text-[11px] text-ink-muted">
                      {desktopCopy('服务器：', 'Hub: ')}{hubProfile.displayName}
                    </p>
                  )}
                  {diagnosticRoute && (
                    <div className="pt-0.5">
                      <button
                        type="button"
                        data-testid="info-panel-diagnostics-toggle"
                        aria-expanded={diagnosticsExpanded}
                        onClick={() => setDiagnosticsExpanded((v) => !v)}
                        className="text-[11px] font-medium text-ink-muted hover:text-ink"
                      >
                        {diagnosticsExpanded
                          ? desktopCopy('收起技术诊断信息', 'Hide technical diagnostics')
                          : desktopCopy('查看技术诊断信息', 'Show technical diagnostics')}
                      </button>
                      {diagnosticsExpanded && (
                        <dl
                          data-testid="info-panel-bot-tuple"
                          className="mt-1.5 space-y-0.5 rounded-lg bg-sunken/70 px-2.5 py-1.5 font-mono text-[10.5px] leading-4 text-ink-muted"
                        >
                          <div className="truncate" title={`hubId: ${diagnosticRoute.hubId}`}>
                            <dt className="inline text-ink-faint">hubId: </dt>
                            <dd className="inline text-ink-secondary">{diagnosticRoute.hubId}</dd>
                          </div>
                          <div className="truncate" title={`providerId: ${diagnosticRoute.providerId}`}>
                            <dt className="inline text-ink-faint">providerId: </dt>
                            <dd className="inline text-ink-secondary">{diagnosticRoute.providerId}</dd>
                          </div>
                          <div className="truncate" title={`accountId: ${diagnosticRoute.accountId}`}>
                            <dt className="inline text-ink-faint">accountId: </dt>
                            <dd className="inline text-ink-secondary">{diagnosticRoute.accountId}</dd>
                          </div>
                          <div className="truncate" title={`botId: ${diagnosticRoute.botId}`}>
                            <dt className="inline text-ink-faint">botId: </dt>
                            <dd className="inline text-ink-secondary">{diagnosticRoute.botId}</dd>
                          </div>
                        </dl>
                      )}
                    </div>
                  )}
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {officialUrl && (
                      <a
                        href={officialUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-surface px-2 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
                      >
                        <ExternalLink className="size-3" aria-hidden />
                        {desktopCopy('官方原生网页', 'Official web')}
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={() => openHubOpsDrawer('directory')}
                      className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-surface px-2 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
                    >
                      <Users className="size-3" aria-hidden />
                      {desktopCopy('通讯录/委派', 'Directory')}
                    </button>
                    <button
                      type="button"
                      onClick={() => openHubOpsDrawer('server')}
                      className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-surface px-2 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
                    >
                      <Server className="size-3" aria-hidden />
                      {desktopCopy('节点与同步', 'Sync & nodes')}
                    </button>
                  </div>
                </div>
              </Section>

              {bot.platformId === 'meta-muse' && bot.activeAccountId && (
                <ConnectorsSection accountId={bot.activeAccountId} />
              )}
              {bot.platformId === 'hark' && bot.activeAccountId && (
                <HarkConnectorsSection accountId={bot.activeAccountId} />
              )}

              <NotesAndProxyCollapsed
                bot={bot}
                onUpdateNotes={updateNotes}
                extraBeforeProxy={
                  bot.platformId === 'meta-muse' && bot.activeAccountId ? (
                    <>
                      <GoalsSection accountId={bot.activeAccountId} />
                      <IdeaCardsSection accountId={bot.activeAccountId} />
                      <MemorySection accountId={bot.activeAccountId} />
                      <SkillsSection accountId={bot.activeAccountId} />
                    </>
                  ) : undefined
                }
              />
            </>
          ) : !bot.activeAccountId ? (
            <SignInRequiredSection
              title={t(activeTabLabel)}
              platformName={inspector.displayName}
              bot={bot}
              accounts={accounts}
            />
          ) : activeTab === 'memory' ? (
            bot.platformId === 'ds-bot' ? (
              <DsBotMemorySection accountId={bot.activeAccountId} agentId={bot.selectedAgentId} />
            ) : (
              <DotGoalAndThreadsSection accountId={bot.activeAccountId} />
            )
          ) : activeTab === 'library' ? (
            bot.platformId === 'meta-muse' ? (
              <FilesSection accountId={bot.activeAccountId} />
            ) : bot.platformId === 'grok' ? (
              <GrokFilesSection
                accountId={bot.activeAccountId}
                agentId={bot.selectedAgentId}
              />
            ) : bot.platformId === 'cue' ? (
              <CueFilesSection
                accountId={bot.activeAccountId}
                sessionId={bot.activeSessionId}
              />
            ) : bot.platformId === 'hark' ? (
              <HarkLibrarySection botId={bot.id} key={bot.activeAccountId + (bot.activeSessionId ?? '')} accountId={bot.activeAccountId} />
            ) : (
              <DotLibrarySection accountId={bot.activeAccountId} />
            )
          ) : activeTab === 'computer' ? (
            bot.platformId === 'meta-muse' ? (
              <>
                <ComputerSection accountId={bot.activeAccountId} />
                <PermissionsSection accountId={bot.activeAccountId} />
                <SectionsCollapsed>
                  <AgentDiagnosticSection accountId={bot.activeAccountId} />
                </SectionsCollapsed>
              </>
            ) : bot.platformId === 'grok' ? (
              <>
                <GrokComputerSection
                  accountId={bot.activeAccountId}
                  agentId={bot.selectedAgentId}
                />
                <GrokConnectorsAndMcpSection
                  accountId={bot.activeAccountId}
                  agentId={bot.selectedAgentId}
                />
              </>
            ) : bot.platformId === 'cue' ? (
              <>
                <CueComputerSection
                  accountId={bot.activeAccountId}
                  agentId={bot.selectedAgentId}
                  sessionId={bot.activeSessionId}
                />
                <CueConnectorsSection accountId={bot.activeAccountId} />
              </>
            ) : bot.platformId === 'hermes' ? (
              <>
                <HermesSkillsSection accountId={bot.activeAccountId} />
                <HermesToolsetsSection accountId={bot.activeAccountId} />
              </>
            ) : bot.platformId === 'antigravity' ? (
              <AntigravityEnvironmentsSection accountId={bot.activeAccountId} />
            ) : (
              <HarkComputerSection key={bot.activeAccountId + (bot.activeSessionId ?? '')} accountId={bot.activeAccountId} botId={bot.id} />
            )
          ) : (
            /* activeTab === 'members' — Muse Sharing / Grok & Cue Agents / Hark Devices / Antigravity Agents */
            <>
              {bot.platformId === 'meta-muse' ? (
                <>
                  <SharedAgentsSection accountId={bot.activeAccountId} />
                  <InviteSection accountId={bot.activeAccountId} />
                  <SectionsCollapsed>
                    <PeersSection accountId={bot.activeAccountId} />
                  </SectionsCollapsed>
                </>
              ) : bot.platformId === 'grok' ? (
                <>
                  <GrokAgentsAndRoomsSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                    botId={bot.id}
                  />
                  <GrokMembersSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                  />
                </>
              ) : bot.platformId === 'cue' ? (
                <>
                  <CueAgentsSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                    botId={bot.id}
                  />
                  <CueAgentContactsSection
                    accountId={bot.activeAccountId}
                    agentId={bot.selectedAgentId}
                    sessionId={bot.activeSessionId}
                  />
                </>
              ) : bot.platformId === 'antigravity' ? (
                <AntigravityAgentsSection accountId={bot.activeAccountId} />
              ) : bot.platformId === 'ds-bot' ? (
                <DsBotTeamRosterSection accountId={bot.activeAccountId} />
              ) : (
                <HarkInviteAndSessionsSection accountId={bot.activeAccountId} />
              )}
            </>
          )}
        </div>
      </div>
    </>
  )
}
