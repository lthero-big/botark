import { buildLocalRouteMapping, findDuplicateBotDisplayNames, matchesUnifiedBotSearch, normalizeBotNameForDisambiguation, providerDisplayLabel, resolveCanonicalDmNavigationOutcome, resolveCanonicalLocalDmTarget, summarizeHubBotAvailability } from '@/lib/botRouteMapping'
import { HubBotAvatarDialog } from '@/components/unified-bot/HubBotAvatarDialog'
import { UnifiedBotRow } from '@/components/unified-bot/UnifiedBotRow'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { memo, useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { AlertTriangle, ChevronRight, FolderInput, MoreHorizontal, Palette, Pencil, Pin, PinOff, Plus, SlidersHorizontal, Sparkles, Trash2, Users, UsersRound } from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import type { HubBotDirectoryItem } from '@shared/hub/types'
import { resolveConversationSurface } from '@shared/hub/friendCollab'
import { resolveBotAvailability, resolveHubBotAvailability } from '@shared/hub/botAvailability'
import { buildBotRouteKey } from '@shared/richMessage'
import { BotAvailabilityBadge } from '@/components/hub-client/BotAvailabilityBadge'
import { BotAvatar } from '@/components/ui/Avatar'
import { ArkProjectStackSvg, ArkRelayOrbSvg } from '@/components/ui/ArkGlyphs'
import { CollapsibleSection } from '@/components/ui/CollapsibleSection'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '@/components/ui/Menu'
import { cn } from '@/lib/cn'
import {
  resolveDmPrimaryBotRoute,
  resolveLiveConversationTitle
} from '@/lib/botDisplayName'
import { dismissLostGroupEdits, getBotGroupLinks, getLostGroupEditsElsewhere, setUnsentGroupEdits, useBotGroupLinksVersion } from '@/lib/botGroupLinks'
import { dismissLostPins, getBotPins, getLostPinsElsewhere, useBotPinsVersion } from '@/lib/botPins'
import { useBotSettingsBaselineVersion } from '@/lib/botSettingsBaseline'
import { describeUnsentBotSettings } from '@/services/botSettingsSync'
import {
  getHubBotAppearance,
  useHubBotAppearanceVersion
} from '@/lib/hubBotAppearance'
import {
  clearHubConversationPrefsForScope,
  clearHubConversationPrefsForTests,
  getEffectiveHubConversationTitle,
  getLocalHubConversationGroupId,
  getLocalHubConversationRenamedTitle,
  isHubConversationDeleted,
  isHubConversationPinned,
  setLocalHubConversationGroupId,
  subscribeHubConversationPrefs,
  useHubConversationPrefsVersion
} from '@/lib/hubConversationPrefs'
import { formatConversationPreviewText } from '@/lib/hubMessageParser'
import { useOverlayLock } from '@/lib/overlay'
import { isKnownPlatformId } from '@/lib/platformCapabilities'
import { moveBetweenBotRows } from '@/lib/rowNavigation'
import { getBotStatus, lastMessage } from '@/lib/selectors'
import { isGroupChatBot } from '@/lib/sidebarSections'
import {
  addBotGroup, moveHubBotToGroup, removeBotGroup, renameBotGroup, reorderBotGroup, useBotGroupCounts, useBotGroups,
  type BotGroupsView
} from '@/services/botGroups'
import { describeGroupEdits, findUnsentGroupEdits, hasUnsentGroups } from '@/services/botGroupSync'
import { describePinEdits, pinHubBot } from '@/services/botPinSync'
import type { HubConversationPreview } from '@/services/hubClient'
import { useBotStore } from '@/store/botStore'
import {
  makeHubScopeKey,
  useHubConnectionStore,
  type ActiveHubBotRun
} from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { applyDropOutOfRoom, BOT_DRAG_MIME, isRoomMemberDrag, showRoomDndNotice } from '@/rooms/roomDnd'
import { PeerRoomSidebarItem } from '@/rooms/PeerRoomSidebarItem'
import { RoomSidebarItem } from '@/rooms/RoomSidebarList'
import { useRooms } from '@/rooms/roomStore'
import { NEW_ROOM_ID } from '@/rooms/roomExport'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import { usePeerSelection } from '@/services/peerSelection'
import { usePeerRoomPrefs } from '@/components/peers/peerRoomPrefs'
import type { Bot, BotGroup } from '@/types'
import { BotListItem, formatShortTime } from './BotListItem'
import { ConfigureSectionsDialog } from './ConfigureSectionsDialog'
import { groupDeletionText } from './GroupDeleteConfirm'
import { SidebarRow, type SidebarRowLayout } from './SidebarRow'
import { formatSessionGroupName } from '@/components/settings/settingsTabs'
import { t } from '@/lib/i18n'

/** Private drag type for reordering sidebar sections (ignored by room/bot DnD). */
const GROUP_DRAG_MIME = 'application/x-botark-group'

export {
  clearHubConversationPrefsForScope,
  clearHubConversationPrefsForTests,
  getEffectiveHubConversationTitle,
  getLocalHubConversationGroupId,
  getLocalHubConversationRenamedTitle,
  isHubConversationDeleted,
  isHubConversationPinned,
  setLocalHubConversationGroupId,
  subscribeHubConversationPrefs,
  useHubConversationPrefsVersion
}

export async function togglePinHubConversationAction(
  conversationId: string
): Promise<{ ok: true; pinned: boolean; mode: 'server' | 'local_only' } | { ok: false; error?: string }> {
  const st = useHubConnectionStore.getState()
  const profile = st.getActiveProfile()
  const session = st.getActiveSession()
  if (!profile?.hubId || !session) return { ok: false, error: '尚未连接服务器' }
  const scopeKey = makeHubScopeKey(profile.hubId, session.accountId)
  const curScoped = st.scopedData[scopeKey]
  const preview = curScoped?.previews.find((p) => p.conversationId === conversationId)
  const currentlyPinned = isHubConversationPinned(scopeKey, conversationId, Boolean(preview?.pinned))
  return st.pinHubConversation(conversationId, !currentlyPinned)
}

export async function renameHubConversationAction(
  conversationId: string,
  rawTitle: string
): Promise<{ ok: true; title: string; mode: 'server' | 'local_only' } | { ok: false; error: string }> {
  return useHubConnectionStore.getState().renameHubConversation(conversationId, rawTitle)
}

export async function deleteHubConversationAction(
  conversationId: string
): Promise<{ ok: true; mode: 'server' | 'local_only' } | { ok: false; error: string }> {
  return useHubConnectionStore.getState().deleteHubConversation(conversationId)
}

function SectionHeader({
  group,
  view,
  botCount,
  itemCount,
  unread,
  exceptionCount,
  collapsed,
  onToggle,
  onGroupDragStart,
  onGroupDragEnd
}: {
  group: BotGroup
  view: BotGroupsView
  /** Bots that move when the group is deleted. */
  botCount: number
  itemCount: number
  unread: number
  exceptionCount: number
  collapsed: boolean
  onToggle: () => void
  onGroupDragStart: (event: DragEvent<HTMLButtonElement>) => void
  onGroupDragEnd: () => void
}) {
  const { groups } = view
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const toggleRef = useRef<HTMLButtonElement>(null)
  // Hold the overlay lock across the menu → inline rename handoff so the native
  // web view doesn't re-attach (and steal focus from the input) mid-rename.
  useOverlayLock(menuOpen || renaming)
  const only = groups.length <= 1
  const listId = `group-${group.id}`

  const handleRenameDone = () => {
    setRenaming(false)
    requestAnimationFrame(() => toggleRef.current?.focus())
  }

  return (
    <div
      data-section-header
      className="group/section relative flex h-7 items-center gap-0.5"
    >
      {renaming ? (
        <div className="flex min-w-0 flex-1 items-center px-1.5">
          <InlineEdit
            value={group.name}
            label={t('Section name')}
            maxLength={40}
            className="h-7 w-full text-[12px] font-medium"
            onCommit={(name) => void renameBotGroup(group.id, name)}
            onDone={handleRenameDone}
          />
        </div>
      ) : (
        <button
          ref={toggleRef}
          type="button"
          title={t('Drag to reorder')}
          draggable={!menuOpen}
          onDragStart={onGroupDragStart}
          onDragEnd={onGroupDragEnd}
          onClick={onToggle}
          aria-expanded={!collapsed}
          aria-controls={listId}
          className="flex h-7 min-w-0 flex-1 items-center gap-1 rounded-md px-1.5 text-left text-ink-muted transition-colors hover:bg-hover hover:text-ink-secondary"
        >
          <span id={`${listId}-label`} className="truncate text-[12px] font-medium tracking-tight">
            {formatSessionGroupName(group.name)}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1 pr-0.5">
            {collapsed && exceptionCount > 0 && (
              <span
                data-testid={`section-exception-${group.id}`}
                title={`${exceptionCount} 个 Bot 连接异常或需处理`}
                className="inline-flex items-center gap-0.5 rounded-full bg-status-attention/15 px-1.5 py-0.2 text-[10px] font-medium text-status-attention-ink"
              >
                <AlertTriangle className="size-2.5" aria-hidden />
                {exceptionCount}
              </span>
            )}
            {collapsed && unread > 0 && (
              <span
                data-testid={`section-unread-${group.id}`}
                aria-label={desktopCopy('{0} 条未读', '{0} unread', [unread])}
                className="grid h-[18px] min-w-[18px] place-items-center rounded-full bg-accent-600 px-1.5 text-[11px] font-medium text-white tabular-nums"
              >
                {unread > 99 ? '99+' : unread}
              </span>
            )}
            {collapsed && itemCount > 0 && (
              <span className="text-[11px] tabular-nums opacity-70">{itemCount}</span>
            )}
            <ChevronRight
              aria-hidden
              className={cn(
                'size-3.5 shrink-0 transition-transform duration-200 ease-out motion-reduce:transition-none',
                !collapsed ? 'rotate-90 opacity-0 group-hover/section:opacity-80' : 'opacity-70'
              )}
            />
          </span>
        </button>
      )}

      {!renaming && (
        <Menu
          open={menuOpen}
          onOpenChange={(open) => {
            setMenuOpen(open)
            if (!open) setConfirmDelete(false)
          }}
        >
          <MenuTrigger
            aria-label={`Section actions for ${group.name}`}
            className={cn(
              'press-icon grid size-6 shrink-0 place-items-center rounded-full text-ink-muted',
              'opacity-0 group-hover/section:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100',
              'hover:bg-hover hover:text-ink data-[state=open]:bg-hover'
            )}
          >
            <MoreHorizontal className="size-3.5" />
          </MenuTrigger>
          <MenuContent align="start" side="bottom" className="min-w-44">
            <MenuItem
              onSelect={() => {
                setMenuOpen(false)
                setRenaming(true)
              }}
            >
              <Pencil aria-hidden /> {t('Rename')}
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              danger
              data-testid={`section-delete-${group.id}`}
              disabled={only}
              className={cn(confirmDelete && 'max-w-64 bg-status-error/10 data-[highlighted]:bg-status-error/15')}
              onSelect={(event) => {
                if (only) return
                if (!confirmDelete) {
                  event.preventDefault()
                  setConfirmDelete(true)
                  return
                }
                void removeBotGroup(group.id)
              }}
            >
              <Trash2 aria-hidden />{' '}
              {only
                ? t('Keep one section')
                : confirmDelete
                  ? desktopCopy('再次点击删除，{0}', 'Click again to delete. {0}', [groupDeletionText(view, group.id, botCount)])
                  : t('Delete section')}
            </MenuItem>
          </MenuContent>
        </Menu>
      )}
    </div>
  )
}

const BotRow = memo(function BotRow({
  bot,
  layout,
  mappedRouteKey
}: {
  bot: Bot
  layout: 'collapsed' | 'pinned' | 'expanded'
  mappedRouteKey?: string
}) {
  const status = useBotStore((s) => getBotStatus(bot, s.accounts))
  const typing = useBotStore((s) => s.typing[bot.id] === true)
  const activity = useBotStore((s) => s.activity[bot.activeAccountId])
  const last = useBotStore((s) => layout === 'expanded' && !typing && !activity?.busy
    ? lastMessage(s.messages[bot.id]) : undefined)
  const activeSurface = useUnifiedSurfaceStore((s) => s.activeSurface)
  const setActiveSurface = useUnifiedSurfaceStore((s) => s.setActiveSurface)
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const hubConnected = useHubConnectionStore(
    (s) => s.wsStatus === 'connected' && s.getActiveProfile()?.connectionState === 'connected'
  )
  const openDirectDm = useHubConnectionStore((s) => s.openDirectDm)

  const canonicalHubBot = resolveCanonicalLocalDmTarget({
    mappedRouteKey,
    hubAccountId: hubScope?.accountId,
    hubBots: hubScope?.bots,
    hubConnected
  })
  const matchedHubBot = mappedRouteKey
    ? hubScope?.bots.find((b) => b.routeKey === mappedRouteKey && b.enabled && b.route.accountId === hubScope.accountId)
    : undefined
  const activeHubConv =
    activeSurface === 'hub-conversation' && hubScope?.activeConversationId
      ? hubScope.conversationsById[hubScope.activeConversationId]
      : undefined
  const activeHubPreview =
    activeSurface === 'hub-conversation' && hubScope?.activeConversationId
      ? hubScope.previews.find((p) => p.conversationId === hubScope.activeConversationId)
      : undefined
  const activeHubDmRoute =
    activeHubConv?.kind === 'dm' || activeHubPreview?.kind === 'dm'
      ? resolveDmPrimaryBotRoute(hubScope, activeHubPreview, activeHubConv)
      : null
  const selectedViaHubDm = Boolean(
    matchedHubBot &&
      activeHubDmRoute &&
      buildBotRouteKey(activeHubDmRoute) === matchedHubBot.routeKey
  )
  const selected = useBotStore(
    (s) =>
      ((activeSurface === 'bot' && s.selectedBotId === bot.id) || selectedViaHubDm) &&
      !s.settingsOpen &&
      !s.canvasOpen &&
      !s.liveRunsOpen
  )
  const selectBot = useBotStore((s) => s.selectBot)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const clickSeqRef = useRef(0)
  const handleSelect = (botId: string) => {
    // Single-source-of-truth canonical DM (`RHEA-788`): whenever the Hub is connected and this
    // local Bot is synced in the current account's directory on a direct-DM supported platform
    // (`grok`, `meta-muse`, `gemini-web`), always route to the single canonical Hub DM.
    if (canonicalHubBot && hubScope) {
      const expectedScopeKey = makeHubScopeKey(hubScope.hubId, hubScope.accountId)
      const initialHubConvId = hubScope.activeConversationId ?? null
      const reqSeq = ++clickSeqRef.current
      usePeerSelection.getState().clear()
      useBotStore.setState({
        selectedBotId: botId,
        settingsOpen: false,
        canvasOpen: false,
        liveRunsOpen: false,
        webSessionOpen: false,
        webSessionTargetUrl: null
      })
      setActiveSurface('hub-conversation')
      void openDirectDm({
        targetRoute: canonicalHubBot.route,
        targetRouteKey: canonicalHubBot.routeKey
      }).then((res) => {
        const curBot = useBotStore.getState()
        const curHub = useHubConnectionStore.getState()
        const curPeer = usePeerSelection.getState()
        const overlayActive =
          curBot.settingsOpen ||
          curBot.canvasOpen ||
          curBot.liveRunsOpen ||
          curBot.webSessionOpen ||
          curPeer.creatingRoom ||
          Boolean(curPeer.selectedRoomId) ||
          Boolean(curPeer.selectedPeerId)
        const outcome = resolveCanonicalDmNavigationOutcome({
          ok: res.ok,
          mounted: mountedRef.current,
          isLatestRequest: clickSeqRef.current === reqSeq,
          expectedScopeKey,
          currentScopeKey: curHub.getActiveScopeKey(),
          expectedLocalBotId: botId,
          currentLocalBotId: curBot.selectedBotId,
          initialHubConvId,
          currentHubConvId: curHub.getActiveScopedData()?.activeConversationId ?? null,
          hasOtherInFlightOpen: curHub.openingDirectDm,
          overlayActive
        })
        if (outcome === 'hub-conversation') {
          useUnifiedSurfaceStore.getState().setActiveSurface('hub-conversation')
        } else if (outcome === 'bot') {
          useUnifiedSurfaceStore.getState().setActiveSurface('bot')
          selectBot(botId)
        }
      })
      return
    }
    setActiveSurface('bot')
    selectBot(botId)
  }
  // Shown only while pins are shared, where a pin that is not on the Hub would be a surprise.
  void useBotPinsVersion()
  const { target } = useBotGroups()
  const pinState = !target?.mac ? undefined
    : mappedRouteKey && getBotPins(target.scopeKey).pending[mappedRouteKey] ? 'pending' as const
    : bot.pinned && !bot.pinOnAccount ? 'device' as const : undefined
  return (
    <BotListItem bot={bot} layout={layout} pinState={pinState} status={status} last={last} typing={typing}
      activity={activity} selected={selected} onSelect={handleSelect} />
  )
})

const EMPTY_HUB_RUNS: readonly ActiveHubBotRun[] = []

function formatHubRunLabel(run: ActiveHubBotRun): string {
  if (run.phase === 'consulting_friends') {
    const names = run.consultingTargetNames?.filter(Boolean) ?? []
    return names.length > 0 ? `正在咨询 ${names.join('、')}…` : '正在咨询好友…'
  }
  if (run.phase === 'replying') return '回复中…'
  return '思考中…'
}

/** Menu items that move a cloud Bot, or one on another device, for the whole account. */
function HubBotGroupItems({ view, bot, testIdSuffix, onDone }: {
  view: BotGroupsView
  bot: HubBotDirectoryItem
  testIdSuffix: string
  onDone?: () => void
}) {
  const others = view.groups.filter((g) => g.id !== view.groupIdOf(bot.groupId))
  if (!others.length) return null
  return (
    <>
      <MenuSeparator />
      <MenuLabel>{t('Move to section')}</MenuLabel>
      {others.map((g) => (
        <MenuItem
          key={g.id}
          data-testid={`hub-conv-move-group-${g.id}-${testIdSuffix}`}
          onSelect={() => {
            onDone?.()
            void moveHubBotToGroup(bot.routeKey, g.id)
          }}
        >
          <FolderInput aria-hidden /> {formatSessionGroupName(g.name)}
        </MenuItem>
      ))}
    </>
  )
}

/** Edits to shared groups that are not on the Hub yet, and those the Hub's values replace. */
function GroupEditStatus({ scopeKey, shared, connected, routeKeys }: {
  scopeKey: string | null
  shared: boolean
  connected: boolean
  /** Route keys of this Mac's Bots by local ID. */
  routeKeys: ReadonlyMap<string, string>
}) {
  void useBotSettingsBaselineVersion()
  void useBotGroupLinksVersion()
  void useBotPinsVersion()
  const { unsent, lost, order } = getBotGroupLinks(scopeKey ?? '')
  const pins = getBotPins(scopeKey ?? '')
  const text = (edits: typeof lost, pinEdits: typeof pins.lost) =>
    [edits && describeGroupEdits(edits), describePinEdits(pinEdits)].filter(Boolean).join('、')
  const lostHere = connected ? text(lost, pins.lost) : ''
  const lostElsewhere = text(getLostGroupEditsElsewhere(scopeKey), getLostPinsElsewhere(scopeKey))
  const unsentText = text(unsent, Object.values(pins.pending))
  const unsentSettings = shared && !connected ? describeUnsentBotSettings(scopeKey ?? '', routeKeys) : ''
  const line = 'px-2 text-[11.5px] leading-4 text-status-attention-ink'
  return (
    <>
      {(lostHere || lostElsewhere) && (
        <div role="status" data-testid="sidebar-lost-group-edits" className={line}>
          {lostHere && desktopCopy('离开此账号前这些改动没有同步，已按云端恢复：{0}。', 'These changes were not synced before you left this account, so the Hub’s version was restored: {0}.', [lostHere])}
          {lostElsewhere && desktopCopy('切换账号前这些改动没有同步到原账号：{0}。切回后以云端为准。', 'These changes were not synced to the previous account: {0}. The Hub’s version applies when you switch back.', [lostElsewhere])}
          <button type="button" data-testid="sidebar-lost-group-edits-dismiss" className="ml-1 rounded underline hover:text-ink" onClick={() => { dismissLostGroupEdits(); dismissLostPins() }}>
            {desktopCopy('知道了', 'Got it')}
          </button>
        </div>
      )}
      {shared && !connected && order === undefined && (
        <p role="status" data-testid="sidebar-untracked-group-edits" className={line}>
          {desktopCopy('此账号还没有同步过分组。连接后以云端为准，现在做的移动、改名和排序不会保留。', 'Groups of this account are not synced yet. The Hub’s version applies once connected, so moves, renames and a new order made now are not kept.')}
        </p>
      )}
      {shared && !connected && (unsentText || hasUnsentGroups(scopeKey!)) && (
        <p role="status" data-testid="sidebar-unsent-group-edits" className={line}>
          {unsentText
            ? desktopCopy('未同步：{0}。连接恢复后会自动同步；在那之前切换账号或退出登录，这些改动会丢失。', 'Not synced: {0}. This syncs when you reconnect, but is lost if you switch accounts or sign out first.', [unsentText])
            : desktopCopy('分组改动未同步，连接恢复后会自动同步。', 'Group changes are not synced yet and will sync when you reconnect.')}
        </p>
      )}
      {unsentSettings && (
        <p role="status" data-testid="sidebar-unsent-bot-settings" className={line}>
          {desktopCopy('未同步：{0}。连接恢复后会自动同步。', 'Not synced: {0}. This syncs when you reconnect.', [unsentSettings])}
        </p>
      )}
    </>
  )
}

const HubConversationRow = memo(function HubConversationRow({
  conv,
  scopeKey,
  effectiveTitle,
  pinned,
  canManageConversation,
  selected,
  layout,
  platformId,
  routeKey,
  hubBot,
  availability,
  activeRuns,
  onOpen
}: {
  conv: HubConversationPreview
  scopeKey: string
  effectiveTitle: string
  pinned: boolean
  canManageConversation: boolean
  selected: boolean
  layout: SidebarRowLayout
  platformId: PlatformId
  routeKey?: string
  /** This account's Bot in a DM. */
  hubBot?: HubBotDirectoryItem
  availability: ReturnType<typeof resolveBotAvailability> | null
  activeRuns: readonly ActiveHubBotRun[]
  onOpen: (conversationId: string) => void
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [avatarEditorOpen, setAvatarEditorOpen] = useState(false)
  const view = useBotGroups()
  const { groups } = view
  // With shared groups a DM is shown in its Bot's group on every device, and group chats have no group.
  const followsBot = Boolean(view.target) && conv.kind === 'dm'
  const appearanceVersion = useHubBotAppearanceVersion()
  void appearanceVersion
  const assignedLocalGroupId = getLocalHubConversationGroupId(scopeKey, conv.conversationId)
  const rowRef = useRef<HTMLButtonElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const botSeed = routeKey ?? conv.conversationId
  const appearanceOverride = conv.kind === 'dm' ? getHubBotAppearance(scopeKey, botSeed) : undefined
  const syntheticEditorBot: Bot | null =
    conv.kind === 'dm'
      ? {
          id: botSeed,
          name: effectiveTitle,
          emoji: '',
          description: '',
          platformId,
          groupId: 'g-hub',
          accountIds: [scopeKey],
          activeAccountId: scopeKey,
          avatar: appearanceOverride?.avatar,
          avatarShape: appearanceOverride?.avatarShape,
          avatarColor: appearanceOverride?.avatarColor,
          memory: [],
          notes: '',
          createdAt: conv.lastActivityAtMs || Date.now(),
          unread: conv.unreadCount
        }
      : null

  const handleRenameDone = () => {
    setRenaming(false)
    const focus = () => rowRef.current?.focus()
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focus)
    else focus()
  }

  const kindLabel = conv.kind === 'dm' ? '私聊' : conv.kind === 'delegation' ? '协作' : '群聊'
  const primaryRun = activeRuns[0] ?? null
  const isActivelyRunning = activeRuns.length > 0
  const preview = primaryRun ? (
    <span
      data-testid={`hub-conv-run-status-${conv.conversationId}`}
      data-run-phase={primaryRun.phase}
      className="inline-flex items-center gap-1 text-accent-600"
    >
      <span className="truncate">{formatHubRunLabel(primaryRun)}</span>
      <span className="inline-flex items-center gap-0.5" aria-hidden="true">
        <span className="size-1 rounded-full bg-current animate-bounce motion-reduce:animate-none [animation-delay:0ms]" />
        <span className="size-1 rounded-full bg-current animate-bounce motion-reduce:animate-none [animation-delay:140ms]" />
        <span className="size-1 rounded-full bg-current animate-bounce motion-reduce:animate-none [animation-delay:280ms]" />
      </span>
    </span>
  ) : (
    formatConversationPreviewText(conv.lastMessagePreview)
  )
  const fallback = conv.kind === 'dm' ? platformId : '已连接中央服务器'
  const timeLabel = layout === 'expanded' && conv.lastActivityAtMs ? formatShortTime(conv.lastActivityAtMs) : undefined

  const titleEditor = (
    <InlineEdit
      value={effectiveTitle}
      label={conv.kind === 'dm' ? '私聊名称' : '群聊名称'}
      maxLength={60}
      className="-ml-1.5 text-[14px]"
      onCommit={(nextName) => {
        void renameHubConversationAction(conv.conversationId, nextName)
      }}
      onDone={handleRenameDone}
    />
  )

  const openConversationInspector = () => {
    onOpen(conv.conversationId)
    useBotStore.setState({ infoPanelOpen: true })
  }

  const menuContent = (
    <div data-testid={`sidebar-conv-context-menu-${conv.conversationId}`}>
      <MenuItem
        data-testid={`hub-conv-pin-${conv.conversationId}`}
        onSelect={() => {
          setMenuOpen(false)
          void togglePinHubConversationAction(conv.conversationId)
        }}
      >
        {pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />} {pinned ? '取消置顶' : '置顶会话'}
      </MenuItem>
      {canManageConversation && (
        <MenuItem
          data-testid={`hub-conv-rename-${conv.conversationId}`}
          onSelect={() => {
            setMenuOpen(false)
            setRenaming(true)
          }}
        >
          <Pencil aria-hidden /> {t('Rename')}
        </MenuItem>
      )}
      {conv.kind === 'dm' && (
        <MenuItem
          data-testid={`hub-conv-appearance-${conv.conversationId}`}
          onSelect={() => {
            setMenuOpen(false)
            setAvatarEditorOpen(true)
          }}
        >
          <Palette aria-hidden /> Bot 形象改造
        </MenuItem>
      )}
      <MenuItem
        data-testid={`hub-conv-manage-${conv.conversationId}`}
        onSelect={() => {
          setMenuOpen(false)
          openConversationInspector()
        }}
      >
        {conv.kind === 'group' ? (
          <>
            <Users aria-hidden /> 群成员与详情管理
          </>
        ) : (
          <>
            <SlidersHorizontal aria-hidden /> Bot 详情与配置
          </>
        )}
      </MenuItem>
      {followsBot && hubBot && (
        <HubBotGroupItems view={view} bot={hubBot} testIdSuffix={conv.conversationId} onDone={() => setMenuOpen(false)} />
      )}
      {!view.target && groups.length > 0 && (
        <>
          <MenuSeparator />
          <MenuLabel>移动到会话分组（仅本设备）</MenuLabel>
          {assignedLocalGroupId && (
            <MenuItem
              data-testid={`hub-conv-move-group-default-${conv.conversationId}`}
              onSelect={() => {
                setMenuOpen(false)
                setLocalHubConversationGroupId(scopeKey, conv.conversationId, null)
                useHubConnectionStore.setState({
                  notice: {
                    id: Date.now(),
                    kind: 'info',
                    text: `已将「${effectiveTitle}」移回默认会话列表`
                  }
                })
              }}
            >
              <FolderInput aria-hidden /> 移回默认列表
            </MenuItem>
          )}
          {groups
            .filter((g) => g.id !== assignedLocalGroupId)
            .map((g) => (
              <MenuItem
                key={g.id}
                data-testid={`hub-conv-move-group-${g.id}-${conv.conversationId}`}
                onSelect={() => {
                  setMenuOpen(false)
                  setLocalHubConversationGroupId(scopeKey, conv.conversationId, g.id)
                  useHubConnectionStore.setState({
                    notice: {
                      id: Date.now(),
                      kind: 'info',
                      text: `已将「${effectiveTitle}」移至本设备会话分组「${formatSessionGroupName(g.name)}」`
                    }
                  })
                }}
              >
                <FolderInput aria-hidden /> {formatSessionGroupName(g.name)}
              </MenuItem>
            ))}
        </>
      )}
      {canManageConversation && (
        <>
          <MenuSeparator />
          <MenuItem
            danger
            data-testid={
              confirmDelete
                ? `hub-conv-confirm-delete-${conv.conversationId}`
                : `hub-conv-delete-${conv.conversationId}`
            }
            data-confirming={confirmDelete ? 'true' : 'false'}
            className={cn(confirmDelete && 'bg-status-error/10 data-[highlighted]:bg-status-error/15')}
            onSelect={(event) => {
              if (!confirmDelete) {
                event.preventDefault()
                setConfirmDelete(true)
                return
              }
              setMenuOpen(false)
              setConfirmDelete(false)
              void deleteHubConversationAction(conv.conversationId)
            }}
          >
            <Trash2 aria-hidden />
            {confirmDelete ? `确认删除「${effectiveTitle}」？再次点击` : `删除${kindLabel}`}
          </MenuItem>
        </>
      )}
    </div>
  )

  const avatarHealthStatus = availability
    ? availability.dotTone === 'online'
      ? 'online'
      : availability.dotTone === 'attention'
        ? 'attention'
        : availability.dotTone === 'error'
          ? 'error'
          : 'offline'
    : 'online'

  return (
    <>
    <SidebarRow
      layout={layout}
      selected={selected}
      menuOpen={menuOpen}
      onMenuOpenChange={(open) => {
        setMenuOpen(open)
        if (!open) setConfirmDelete(false)
      }}
      menuTriggerLabel={`会话操作：${effectiveTitle}`}
      menuContent={menuContent}
      menuContentClassName="min-w-48"
      renaming={renaming}
      title={effectiveTitle}
      titleNode={
        layout === 'expanded' ? (
          <span
            className="flex min-w-0 flex-1 items-center gap-1.5"
            data-hub-scope={scopeKey}
          >
            {pinned && (
              <Pin
                data-testid={`hub-conv-pinned-icon-${conv.conversationId}`}
                className="size-3 shrink-0 text-ink-muted"
                aria-label="已置顶"
              />
            )}
            <span className="min-w-0 flex-1 truncate text-[13.5px] leading-5 font-medium text-ink">
              {effectiveTitle}
            </span>
            {availability ? (
              <BotAvailabilityBadge
                resolution={availability}
                variant="compact"
                className="shrink-0"
              />
            ) : (
              <span className="shrink-0 text-[10.5px] text-ink-muted">{kindLabel}</span>
            )}
          </span>
        ) : undefined
      }
      titleEditor={titleEditor}
      timeLabel={timeLabel}
      preview={layout === 'expanded' ? preview : undefined}
      previewWorking={isActivelyRunning}
      fallback={fallback}
      unread={conv.unreadCount}
      avatar={
        conv.kind === 'dm' ? (
          <BotAvatar
            emoji=""
            seed={botSeed}
            avatar={appearanceOverride?.avatar}
            avatarShape={appearanceOverride?.avatarShape}
            avatarColor={appearanceOverride?.avatarColor}
            platformId={platformId}
            status={avatarHealthStatus}
            isWorking={isActivelyRunning}
            followPointer
            size={layout === 'pinned' ? 'xl' : 'md'}
            ringClassName="ring-canvas"
          />
        ) : (
          <span
            className={cn(
              'grid size-9 shrink-0 place-items-center rounded-full text-white',
              conv.kind === 'delegation' ? 'bg-status-attention' : 'bg-accent-600',
              isActivelyRunning && 'ring-2 ring-accent-500/40 animate-pulse motion-reduce:animate-none'
            )}
            aria-hidden
          >
            {conv.kind === 'delegation' ? (
              <Sparkles className="size-4" />
            ) : (
              <Users className="size-4" />
            )}
          </span>
        )
      }
      onClick={() => onOpen(conv.conversationId)}
      rowTestId={`hub-conv-row-${conv.conversationId}`}
      onRenameShortcut={() => setRenaming(true)}
      titleAttr={layout === 'collapsed' ? effectiveTitle : undefined}
      rowRef={rowRef}
      rootRef={rootRef}
    />
    {syntheticEditorBot && avatarEditorOpen && (
      <HubBotAvatarDialog
        bot={syntheticEditorBot}
        scopeKey={scopeKey}
        routeKey={botSeed}
        onClose={() => setAvatarEditorOpen(false)}
      />
    )}
    </>
  )
})

function RemoteBotMenu({ view, bot }: { view: BotGroupsView; bot: HubBotDirectoryItem }) {
  return (
    <Menu>
      <MenuTrigger
        aria-label={desktopCopy('{0} 的操作', 'Actions for {0}', [bot.displayName])}
        className="press-icon grid size-6 shrink-0 place-items-center rounded-full text-ink-muted opacity-0 group-hover:opacity-100 hover:bg-hover hover:text-ink focus-visible:opacity-100 data-[state=open]:opacity-100"
      >
        <MoreHorizontal className="size-3.5" />
      </MenuTrigger>
      <MenuContent align="end" className="min-w-44">
        <MenuItem data-testid={`hub-bot-pin-${bot.route.botId}`} onSelect={() => void pinHubBot(bot)}>
          <Pin aria-hidden /> {t('Pin')}
        </MenuItem>
        <HubBotGroupItems view={view} bot={bot} testIdSuffix={bot.route.botId} />
      </MenuContent>
    </Menu>
  )
}

function openNewGroupChat() {
  useUnifiedSurfaceStore.getState().setActiveSurface('bot')
  const state = useBotStore.getState()
  if (state.settingsOpen) state.setSettingsOpen(false)
  state.selectBot(NEW_ROOM_ID)
}

function openNewPeerRoom() {
  useUnifiedSurfaceStore.getState().setActiveSurface('bot')
  useBotStore.setState({
    selectedBotId: null,
    infoPanelOpen: false,
    settingsOpen: false,
    canvasOpen: false,
    liveRunsOpen: false,
    webSessionOpen: false,
    webSessionTargetUrl: null
  })
  usePeerSelection.getState().setCreatingRoom(true)
}

export type SidebarKindFilter = 'all' | 'dm' | 'group'

export function BotList({ kindFilter = 'all' }: { kindFilter?: SidebarKindFilter }) {
  useDesktopLocale()
  useHubBotAppearanceVersion()
  const view = useBotGroups()
  const { groups } = view
  const shared = Boolean(view.target)
  const groupCounts = useBotGroupCounts(view)
  const bots = useBotStore((s) => s.bots)
  const collapsed = useBotStore((s) => s.collapsedGroups)
  const sidebarCollapsed = useBotStore((s) => s.sidebarCollapsed)
  const toggleGroup = useBotStore((s) => s.toggleGroup)
  const reorderBot = useBotStore((s) => s.reorderBot)
  const localRooms = useRooms((s) => s.rooms)
  const peerState = usePeerSyncState()
  const peerRooms = peerState?.rooms ?? []
  const peerPinned = usePeerRoomPrefs((s) => s.pinned)
  const sidebarQuery = useUnifiedSurfaceStore((s) => s.sidebarQuery)
  const activeSurface = useUnifiedSurfaceStore((s) => s.activeSurface)
  const setActiveSurface = useUnifiedSurfaceStore((s) => s.setActiveSurface)
  const setNewHubConversationOpen = useUnifiedSurfaceStore((s) => s.setNewHubConversationOpen)
  const settingsOpen = useBotStore((s) => s.settingsOpen)
  const canvasOpen = useBotStore((s) => s.canvasOpen)
  const liveRunsOpen = useBotStore((s) => s.liveRunsOpen)
  const hubProfile = useHubConnectionStore((s) => s.getActiveProfile())
  const hubSession = useHubConnectionStore((s) => s.getActiveSession())
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const hubScopeKey = useHubConnectionStore((s) => s.getActiveScopeKey())
  const wsStatus = useHubConnectionStore((s) => s.wsStatus)
  const accounts = useBotStore((s) => s.accounts)
  const activeBotRunsByConversationId = useHubConnectionStore((s) => s.activeBotRunsByConversationId)
  const selectHubConversation = useHubConnectionStore((s) => s.selectConversation)
  const hubConvPrefsVersion = useHubConversationPrefsVersion()

  const canManageHubConversations = useMemo(() => {
    if (!hubProfile || !hubSession) return false
    if (hubProfile.connectionState === 'revoked' || wsStatus === 'revoked') return false
    const scopes = hubSession.scopes ?? []
    if (scopes.length === 0) return true
    return scopes.includes('sync:write') || scopes.includes('conversations:write') || scopes.includes('*')
  }, [hubProfile, hubSession, wsStatus])

  const normalizedQuery = sidebarQuery.trim().toLowerCase()
  const filteredBots = useMemo(() => {
    return bots.filter((b) => {
      if (kindFilter === 'dm' && isGroupChatBot(b)) return false
      if (kindFilter === 'group' && !isGroupChatBot(b)) return false
      if (!normalizedQuery) return true
      return (
        b.name.toLowerCase().includes(normalizedQuery) ||
        b.platformId.toLowerCase().includes(normalizedQuery)
      )
    })
  }, [bots, kindFilter, normalizedQuery])

  const filteredHubPreviews = useMemo(() => {
    void hubConvPrefsVersion
    const list = hubScope?.previews ?? []
    return list
      // RHEA-680 / RHEA-686: Strictly keep internal_collab & legacy delegation sessions
      // out of the ordinary inbox list (both Rust 18852 and legacy TS 18842 Hub).
      .filter((p) => resolveConversationSurface(p.kind, p.surface) === 'inbox')
      .filter((p) => !isHubConversationDeleted(hubScopeKey, p.conversationId))
      .map((p) => {
        const fullConv = hubScope?.conversationsById[p.conversationId]
        const localRenamed = getLocalHubConversationRenamedTitle(hubScopeKey, p.conversationId)
        const effectiveTitle = resolveLiveConversationTitle({
          scoped: hubScope,
          preview: p,
          conv: fullConv,
          localRenamedTitle: localRenamed,
          fallbackTitle: p.title
        })
        return {
          ...p,
          effectiveTitle,
          effectivePinned: isHubConversationPinned(hubScopeKey, p.conversationId, Boolean(p.pinned))
        }
      })
      .filter((p) => {
        if (kindFilter === 'dm' && p.kind !== 'dm') return false
        if (kindFilter === 'group' && p.kind !== 'group') return false
        if (!normalizedQuery) return true
        return (
          p.effectiveTitle.toLowerCase().includes(normalizedQuery) ||
          (p.lastMessagePreview ?? '').toLowerCase().includes(normalizedQuery)
        )
      })
      .sort((a, b) => {
        if (a.effectivePinned !== b.effectivePinned) return a.effectivePinned ? -1 : 1
        return b.lastActivityAtMs - a.lastActivityAtMs
      })
  }, [hubScope, hubScopeKey, hubConvPrefsVersion, kindFilter, normalizedQuery])

  const openDirectDm = useHubConnectionStore((s) => s.openDirectDm)
  const hubConnected = useHubConnectionStore(
    (s) => s.wsStatus === 'connected' && s.getActiveProfile()?.connectionState === 'connected'
  )
  const [localToRouteKey, setLocalToRouteKey] = useState<ReadonlyMap<string, string>>(new Map())
  const [routeKeyToLocalBotId, setRouteKeyToLocalBotId] = useState<ReadonlyMap<string, string>>(new Map())
  useEffect(() => {
    if (!hubScope || !hubSession?.deviceId) {
      setLocalToRouteKey(new Map())
      setRouteKeyToLocalBotId(new Map())
      return
    }
    let stale = false
    void buildLocalRouteMapping(
      hubScope.hubId,
      hubScope.accountId,
      hubSession.deviceId,
      bots,
      accounts
    )
      .then((res) => {
        if (!stale) {
          setLocalToRouteKey(res.localBotIdToRouteKey)
          setRouteKeyToLocalBotId(res.routeKeyToLocalBotId)
        }
      })
      .catch(() => undefined)
    return () => {
      stale = true
    }
  }, [hubScope?.hubId, hubScope?.accountId, hubSession?.deviceId, bots, accounts])

  // Remembered as soon as they are made: after a switch or sign-out there is nothing left to compare with.
  const unsentScope = view.target?.mac ? view.target.scopeKey : undefined
  const settingsBaselineVersion = useBotSettingsBaselineVersion()
  const groupLinksVersion = useBotGroupLinksVersion()
  useEffect(() => {
    if (unsentScope && (localToRouteKey.size || !bots.length)) setUnsentGroupEdits(unsentScope, findUnsentGroupEdits(unsentScope, (id) => localToRouteKey.get(id)))
  }, [unsentScope, localToRouteKey, bots, groups, settingsBaselineVersion, groupLinksVersion])

  const openHubDmRouteKeys = useMemo(() => {
    const keys = new Set<string>()
    if (!hubScope) return keys
    for (const conv of filteredHubPreviews) {
      if (conv.kind !== 'dm') continue
      const fullConv = hubScope.conversationsById[conv.conversationId]
      const route =
        fullConv?.participants.find((p) => p.kind === 'bot')?.route ??
        resolveDmPrimaryBotRoute(hubScope, conv, fullConv)
      if (route) keys.add(buildBotRouteKey(route))
    }
    return keys
  }, [hubScope, filteredHubPreviews])

  // Non-local Hub bots (cloud API bots or remote-device bots) not already represented locally
  // AND not already shown as an open Hub DM row — guarantees every Bot appears strictly ONCE.
  const remoteOnlyHubBots = useMemo(() => {
    if (!hubScope || kindFilter === 'group') return []
    return hubScope.bots.filter((hb) => {
      if (!hb.enabled || hb.route.accountId !== hubScope.accountId) return false
      if (routeKeyToLocalBotId.has(hb.routeKey)) return false
      if (openHubDmRouteKeys.has(hb.routeKey)) return false
      return matchesUnifiedBotSearch(
        {
          displayName: hb.displayName,
          shortAlias: hb.accountAlias,
          providerLabel: providerDisplayLabel(hb.providerId)
        },
        normalizedQuery
      )
    })
  }, [hubScope, kindFilter, routeKeyToLocalBotId, openHubDmRouteKeys, normalizedQuery])

  const remoteDuplicateNames = useMemo(
    () => findDuplicateBotDisplayNames(remoteOnlyHubBots.map((b) => b.displayName)),
    [remoteOnlyHubBots]
  )

  const hubBotDirByRouteKey = useMemo(() => {
    const map = new Map<string, NonNullable<typeof hubScope>['bots'][number]>()
    for (const entry of hubScope?.bots ?? []) {
      map.set(buildBotRouteKey(entry.route), entry)
    }
    return map
  }, [hubScope?.bots])

  const openHubConversation = (conversationId: string) => {
    usePeerSelection.getState().clear()
    useBotStore.setState({
      settingsOpen: false,
      canvasOpen: false,
      liveRunsOpen: false,
      webSessionOpen: false,
      webSessionTargetUrl: null
    })
    setActiveSurface('hub-conversation')
    void selectHubConversation(conversationId)
  }

  const activeScopeKey = hubScopeKey ?? `${hubScope?.hubId}::${hubScope?.accountId}`

  const dmRouteKey = useCallback((conv: HubConversationPreview): string | undefined => {
    const fullConv = hubScope?.conversationsById[conv.conversationId]
    const route =
      fullConv?.participants.find((p) => p.kind === 'bot')?.route ?? resolveDmPrimaryBotRoute(hubScope, conv, fullConv)
    return route ? buildBotRouteKey(route) : undefined
  }, [hubScope])

  /** Conversations that do not already have a row as a local Bot. */
  const hubRows = useMemo(
    () => filteredHubPreviews.filter((conv) => {
      const routeKey = conv.kind === 'dm' ? dmRouteKey(conv) : undefined
      return !routeKey || !routeKeyToLocalBotId.has(routeKey)
    }),
    [filteredHubPreviews, dmRouteKey, routeKeyToLocalBotId]
  )

  const groupOfDm = useCallback((conv: HubConversationPreview) => {
    const bot = hubBotDirByRouteKey.get(dmRouteKey(conv) ?? '')
    return view.groupIdOf(bot?.route.accountId === hubScope?.accountId ? bot?.groupId : undefined)
  }, [dmRouteKey, hubBotDirByRouteKey, view, hubScope?.accountId])

  const renderHubConv = (conv: (typeof hubRows)[number], layout: SidebarRowLayout) => {
    if (!hubScope) return null
    const fullConv = hubScope.conversationsById[conv.conversationId]
    const primaryBotParticipant = fullConv?.participants.find((p) => p.kind === 'bot')
    const primaryBotRoute =
      primaryBotParticipant?.route ??
      resolveDmPrimaryBotRoute(hubScope, conv, fullConv)
    const routeKey = primaryBotRoute
      ? buildBotRouteKey(primaryBotRoute)
      : undefined
    const dirEntry = routeKey ? hubBotDirByRouteKey.get(routeKey) : undefined
    const platformId: PlatformId = isKnownPlatformId(primaryBotRoute?.providerId)
      ? primaryBotRoute.providerId
      : isKnownPlatformId(primaryBotParticipant?.platformId)
        ? primaryBotParticipant.platformId
        : 'grok'
    const availability =
      conv.kind === 'dm'
        ? dirEntry
          ? resolveHubBotAvailability({
              bot: dirEntry,
              nodes: hubScope.nodes
            })
          : resolveBotAvailability({
              providerId: platformId,
              providerAuthState: 'unauthenticated',
              nodeHealth: 'offline'
            })
        : null
    const selected =
      activeSurface === 'hub-conversation' &&
      hubScope.activeConversationId === conv.conversationId &&
      !settingsOpen &&
      !canvasOpen &&
      !liveRunsOpen

    return (
      <HubConversationRow
        key={conv.conversationId}
        conv={conv}
        scopeKey={activeScopeKey}
        effectiveTitle={conv.effectiveTitle}
        pinned={conv.effectivePinned}
        canManageConversation={canManageHubConversations}
        selected={selected}
        layout={layout}
        platformId={platformId}
        routeKey={routeKey}
        hubBot={conv.kind === 'dm' && dirEntry?.route.accountId === hubScope.accountId ? dirEntry : undefined}
        availability={availability}
        activeRuns={activeBotRunsByConversationId[conv.conversationId] ?? EMPTY_HUB_RUNS}
        onOpen={openHubConversation}
      />
    )
  }

  /** Bots whose row shows a problem of their own. A lost Hub connection is not one: it would mark every group. */
  const countHubExceptions = (dms: readonly HubConversationPreview[], remoteBots: readonly HubBotDirectoryItem[]) => {
    if (!hubScope || !hubConnected) return 0
    const failing = new Set<string>()
    for (const conv of dms) {
      const bot = hubBotDirByRouteKey.get(dmRouteKey(conv) ?? '')
      const tone = bot && resolveHubBotAvailability({ bot, nodes: hubScope.nodes }).dotTone
      if (tone === 'error' || tone === 'attention') failing.add(bot!.routeKey)
    }
    for (const bot of remoteBots) {
      const tone = summarizeHubBotAvailability(bot, hubScope.nodes, hubConnected, 'direct_dm').exceptionTone
      if (tone === 'error' || tone === 'warning') failing.add(bot.routeKey)
    }
    return failing.size
  }

  const renderHubConvLi = (conv: (typeof hubRows)[number]) => {
    const row = renderHubConv(conv, 'expanded')
    return row ? <li key={conv.conversationId}>{row}</li> : null
  }

  const openRemoteBot = (hb: HubBotDirectoryItem) => {
    usePeerSelection.getState().clear()
    useBotStore.setState({
      settingsOpen: false,
      canvasOpen: false,
      liveRunsOpen: false,
      webSessionOpen: false,
      webSessionTargetUrl: null
    })
    setActiveSurface('hub-conversation')
    void openDirectDm({
      targetRoute: hb.route,
      targetRouteKey: hb.routeKey
    })
  }

  const isRemoteBotSelected = (hb: HubBotDirectoryItem) => {
    if (!hubScope) return false
    const activeConv = hubScope.activeConversationId
      ? hubScope.conversationsById[hubScope.activeConversationId]
      : undefined
    const activePreview = hubScope.activeConversationId
      ? hubScope.previews.find((p) => p.conversationId === hubScope.activeConversationId)
      : undefined
    const activeRoute =
      activeConv?.kind === 'dm' || activePreview?.kind === 'dm'
        ? resolveDmPrimaryBotRoute(hubScope, activePreview, activeConv)
        : null
    return (
      activeSurface === 'hub-conversation' &&
      Boolean(activeRoute && buildBotRouteKey(activeRoute) === hb.routeKey) &&
      !settingsOpen &&
      !canvasOpen &&
      !liveRunsOpen
    )
  }

  const renderCollapsedRemoteBot = (hb: HubBotDirectoryItem) => {
    if (!hubScope) return null
    const summary = summarizeHubBotAvailability(hb, hubScope.nodes, hubConnected, 'direct_dm')
    const appearance = getHubBotAppearance(activeScopeKey, hb.routeKey)
    const avatarStatus = summary.isHealthyNormal
      ? 'online'
      : summary.exceptionTone === 'error'
        ? 'error'
        : 'offline'
    return (
      <SidebarRow
        key={hb.routeKey}
        layout="collapsed"
        selected={isRemoteBotSelected(hb)}
        menuOpen={false}
        renaming={false}
        title={hb.displayName}
        titleAttr={hb.displayName}
        rowTestId={`sidebar-remote-bot-${hb.route.botId}`}
        avatar={
          <BotAvatar
            emoji=""
            seed={hb.routeKey}
            avatar={appearance?.avatar}
            avatarShape={appearance?.avatarShape}
            avatarColor={appearance?.avatarColor}
            platformId={hb.providerId as PlatformId}
            status={avatarStatus}
            size="md"
            ringClassName="ring-canvas"
          />
        }
        onClick={() => openRemoteBot(hb)}
      />
    )
  }

  const renderRemoteBotLi = (hb: HubBotDirectoryItem) => {
    if (!hubScope) return null
    const summary = summarizeHubBotAvailability(hb, hubScope.nodes, hubConnected, 'direct_dm')
    const isDup = remoteDuplicateNames.has(normalizeBotNameForDisambiguation(hb.displayName))
    const isSelected = isRemoteBotSelected(hb)
    return (
      <li key={hb.routeKey}>
        <UnifiedBotRow
          id={hb.routeKey}
          routeKey={hb.routeKey}
          displayName={hb.displayName}
          platformId={hb.providerId as PlatformId}
          seed={hb.routeKey}
          shortAlias={hb.accountAlias || undefined}
          showAlias={isDup}
          exceptionReason={summary.isHealthyNormal ? undefined : summary.shortReason}
          exceptionTone={summary.exceptionTone}
          selected={isSelected}
          testId={`sidebar-remote-bot-${hb.route.botId}`}
          trailing={shared ? <RemoteBotMenu view={view} bot={hb} /> : undefined}
          onClick={() => openRemoteBot(hb)}
        />
      </li>
    )
  }

  const [dragId, setDragId] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<string | null>(null)
  const [groupDragId, setGroupDragId] = useState<string | null>(null)
  const [groupDrop, setGroupDrop] = useState<{ beforeId: string | null } | null>(null)
  const [memberOver, setMemberOver] = useState(false)
  const pinnedBots = useMemo(() => filteredBots.filter((b) => b.pinned), [filteredBots])
  const pinnedRooms = useMemo(
    () => (kindFilter === 'dm' ? [] : localRooms.filter((room) => room.pinned === true)),
    [localRooms, kindFilter]
  )
  const visiblePeerRooms = useMemo(
    () => (kindFilter === 'dm' ? [] : peerRooms.filter((room) => !room.archived)),
    [peerRooms, kindFilter]
  )
  const archivedPeerRooms = useMemo(
    () => (kindFilter === 'dm' ? [] : peerRooms.filter((room) => room.archived)),
    [peerRooms, kindFilter]
  )
  const pinnedPeerRooms = useMemo(
    () => (kindFilter === 'dm' ? [] : peerRooms.filter((room) => peerPinned[room.roomId] === true)),
    [peerRooms, peerPinned, kindFilter]
  )
  const [configureOpen, setConfigureOpen] = useState(false)

  // `beforeId === null` means "drop at the end". Ignore no-op slots and
  // unknown ids so the indicator never shows where nothing would move.
  const setGroupDropTarget = (beforeId: string | null) => {
    if (!groupDragId) return
    const from = groups.findIndex((g) => g.id === groupDragId)
    if (from < 0) return
    if (beforeId !== null) {
      if (beforeId === groupDragId || !groups.some((g) => g.id === beforeId)) return
    }
    const nextId = groups[from + 1]?.id ?? null
    if (beforeId === groupDragId || beforeId === nextId) {
      setGroupDrop((prev) => (prev === null ? prev : null))
      return
    }
    setGroupDrop((prev) => (prev?.beforeId === beforeId ? prev : { beforeId }))
  }

  const finishGroupDrag = () => {
    if (groupDragId && groupDrop) void reorderBotGroup(groupDragId, groupDrop.beforeId)
    setGroupDragId(null)
    setGroupDrop(null)
  }

  // Always-on Grok-like section chrome. Group chats and group rooms live in the
  // first "Workspace" section with regular bots instead of separate bottom sections.
  const sections = useMemo(
    () =>
      groups.map((group, index) => ({
        group,
        bots: filteredBots.filter((b) => !b.pinned &&
          (b.groupId === group.id || (index === 0 && !groups.some((g) => g.id === b.groupId)))),
        dms: shared ? hubRows.filter((c) => c.kind === 'dm' && !c.effectivePinned && groupOfDm(c) === group.id) : [],
        remoteBots: shared ? remoteOnlyHubBots.filter((b) => view.groupIdOf(b.groupId) === group.id) : [],
        localRooms:
          index === 0 && kindFilter !== 'dm'
            ? localRooms.filter(
                (room) =>
                  room.pinned !== true &&
                  (!normalizedQuery || room.title.toLowerCase().includes(normalizedQuery))
              )
            : [],
        peerRooms:
          index === 0 && kindFilter !== 'dm'
            ? visiblePeerRooms.filter(
                (room) =>
                  peerPinned[room.roomId] !== true &&
                  (!normalizedQuery || room.title.toLowerCase().includes(normalizedQuery))
              )
            : [],
        archivedPeerRooms:
          index === 0 && kindFilter !== 'dm'
            ? archivedPeerRooms.filter(
                (room) =>
                  peerPinned[room.roomId] !== true &&
                  (!normalizedQuery || room.title.toLowerCase().includes(normalizedQuery))
              )
            : []
      })),
    [filteredBots, groups, shared, hubRows, groupOfDm, remoteOnlyHubBots, view, localRooms, visiblePeerRooms, archivedPeerRooms, peerPinned, normalizedQuery, kindFilter]
  )
  // Bots of this account that are not on this device: their pin is the one on the private chat.
  const pinnedDms = shared ? hubRows.filter((c) => c.kind === 'dm' && c.effectivePinned) : []
  const pinnedCount = pinnedBots.length + pinnedDms.length + pinnedRooms.length + pinnedPeerRooms.length

  // Compact Rail Mode (Grok Bot `isCollapsed`)
  if (sidebarCollapsed) {
    const sectionTotal = (s: (typeof sections)[number]) =>
      s.bots.length + s.dms.length + s.remoteBots.length + s.localRooms.length + s.peerRooms.length + s.archivedPeerRooms.length
    const hasUnpinned = sections.some((s) => sectionTotal(s) > 0)
    const visibleSections = sections.filter((s) => !collapsed[s.group.id] && sectionTotal(s) > 0)
    return (
      <div className="flex min-h-0 w-full flex-1 flex-col items-center overflow-y-auto" onKeyDown={moveBetweenBotRows}>
        <div className="flex flex-col items-center gap-1.5 py-1">
          {pinnedBots.map((bot) => (
            <BotRow key={bot.id} bot={bot} layout="collapsed" mappedRouteKey={localToRouteKey.get(bot.id)} />
          ))}
          {pinnedDms.map((conv) => renderHubConv(conv, 'collapsed'))}
          {pinnedRooms.map((room) => (
            <RoomSidebarItem key={`room:${room.id}`} room={room} layout="collapsed" />
          ))}
          {pinnedPeerRooms.map((room) => (
            <PeerRoomSidebarItem
              key={`peer:${room.roomId}`}
              room={room}
              transcript={peerState?.roomTranscripts[room.roomId]}
              layout="collapsed"
            />
          ))}
          {pinnedCount > 0 && hasUnpinned && (
            <div className="my-1 h-px w-6 rounded-full bg-ink/10" aria-hidden />
          )}
          {visibleSections.map((s, idx) => (
            <div key={s.group.id} className="flex flex-col items-center gap-1">
              {idx > 0 && (
                <div className="my-0.5 h-px w-5 rounded-full bg-ink/10" aria-hidden />
              )}
              {s.bots.map((bot) => (
                <BotRow key={bot.id} bot={bot} layout="collapsed" mappedRouteKey={localToRouteKey.get(bot.id)} />
              ))}
              {s.dms.map((conv) => renderHubConv(conv, 'collapsed'))}
              {s.remoteBots.map(renderCollapsedRemoteBot)}
              {s.localRooms.map((room) => (
                <RoomSidebarItem key={`room:${room.id}`} room={room} layout="collapsed" />
              ))}
              {s.peerRooms.map((room) => (
                <PeerRoomSidebarItem
                  key={`peer:${room.roomId}`}
                  room={room}
                  transcript={peerState?.roomTranscripts[room.roomId]}
                  layout="collapsed"
                />
              ))}
              {s.archivedPeerRooms.map((room) => (
                <PeerRoomSidebarItem
                  key={`peer-archived:${room.roomId}`}
                  room={room}
                  transcript={peerState?.roomTranscripts[room.roomId]}
                  layout="collapsed"
                />
              ))}
            </div>
          ))}
          <div className="mt-1 flex flex-col items-center gap-1 border-t border-ink/[0.06] pt-1.5">
            <button
              type="button"
              title={t('New group chat')}
              aria-label={t('New group chat')}
              onClick={openNewGroupChat}
              className="press-icon grid size-9 place-items-center rounded-full text-ink-secondary hover:bg-hover hover:text-ink"
            >
              <ArkRelayOrbSvg className="size-3.5" />
            </button>
            <button
              type="button"
              title={t('New room')}
              aria-label={t('New room')}
              onClick={openNewPeerRoom}
              className="press-icon grid size-9 place-items-center rounded-full text-ink-secondary hover:bg-hover hover:text-ink"
            >
              <UsersRound className="size-4" />
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      className={cn(
        'relative flex min-h-24 flex-1 flex-col rounded-xl transition-colors',
        memberOver && 'bg-status-error/[0.06] ring-1 ring-status-error/40'
      )}
      onDragOver={(e) => {
        if (!isRoomMemberDrag(e.dataTransfer.types)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        if (!memberOver) setMemberOver(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setMemberOver(false)
      }}
      onDrop={(e) => {
        if (!isRoomMemberDrag(e.dataTransfer.types)) return
        e.preventDefault()
        setMemberOver(false)
        showRoomDndNotice(applyDropOutOfRoom(e.dataTransfer))
      }}
    >
      {memberOver && (
        <div className="pointer-events-none absolute inset-x-2 top-1 z-10 rounded-lg bg-status-error/90 px-2 py-1 text-center text-[11.5px] font-medium text-white shadow">{desktopCopy("松开即可将该 Bot 移出群聊", "Drop here to remove this bot from the group chat")}</div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto" onKeyDown={moveBetweenBotRows}>
        <div className="flex min-h-full flex-col gap-2.5 px-0 pt-1.5">
          {/* Grok Bot Pinned Tiles Grid (`sand-pinned-grid`) */}
          {pinnedCount > 0 && (
            <section aria-label={t('Pinned')} data-testid="sidebar-pinned" className="px-0.5 pb-1">
              <div
                className={cn(
                  'grid gap-1.5',
                  pinnedCount <= 2 ? 'grid-cols-2' : 'grid-cols-3'
                )}
              >
                {pinnedBots.map((bot) => (
                  <div
                    key={bot.id}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = 'copy'
                      e.dataTransfer.setData('text/plain', bot.id)
                      e.dataTransfer.setData(BOT_DRAG_MIME, bot.id)
                    }}
                  >
                    <BotRow bot={bot} layout="pinned" mappedRouteKey={localToRouteKey.get(bot.id)} />
                  </div>
                ))}
                {pinnedDms.map((conv) => renderHubConv(conv, 'pinned'))}
                {pinnedRooms.map((room) => (
                  <RoomSidebarItem key={`room:${room.id}`} room={room} layout="pinned" />
                ))}
                {pinnedPeerRooms.map((room) => (
                  <PeerRoomSidebarItem
                    key={`peer:${room.roomId}`}
                    room={room}
                    transcript={peerState?.roomTranscripts[room.roomId]}
                    layout="pinned"
                  />
                ))}
              </div>
            </section>
          )}

          <GroupEditStatus scopeKey={hubScopeKey} shared={Boolean(view.target?.mac)} connected={hubConnected} routeKeys={localToRouteKey} />

          {sections.map(({ group, bots: groupBots, dms, remoteBots, localRooms: groupRooms, peerRooms: groupPeerRooms, archivedPeerRooms: groupArchivedPeerRooms }) => {
            // A match inside a collapsed group must not stay hidden.
            const isCollapsed = collapsed[group.id] === true && !normalizedQuery
            const listId = `group-${group.id}`
            const isGroupDragging = groupDragId === group.id
            const showTopDrop = groupDragId !== null && !isGroupDragging && groupDrop?.beforeId === group.id
            const itemCount = groupBots.length + dms.length + remoteBots.length + groupRooms.length + groupPeerRooms.length + groupArchivedPeerRooms.length
            return (
              <section
                key={group.id}
                data-testid={`section-${group.id}`}
                aria-labelledby={`${listId}-label`}
                className={cn(
                  'relative',
                  isGroupDragging && 'opacity-40',
                  showTopDrop &&
                    'before:absolute before:inset-x-2 before:-top-[5px] before:z-10 before:h-0.5 before:rounded-full before:bg-accent-500'
                )}
                onDragOver={(e) => {
                  if (groupDragId) {
                    if (isGroupDragging) return
                    e.preventDefault()
                    e.dataTransfer.dropEffect = 'move'
                    const rect = e.currentTarget.getBoundingClientRect()
                    const after = e.clientY > rect.top + rect.height / 2
                    const target = groups.findIndex((g) => g.id === group.id)
                    const nextId = groups[target + 1]?.id ?? null
                    setGroupDropTarget(after ? nextId : group.id)
                    return
                  }
                  if (dragId) e.preventDefault()
                }}
                onDrop={(e) => {
                  if (groupDragId) {
                    e.preventDefault()
                    finishGroupDrag()
                    return
                  }
                  if (!dragId || e.defaultPrevented) return
                  e.preventDefault()
                  reorderBot(dragId, group.id, null)
                  setDragId(null)
                  setDropAt(null)
                }}
              >
                <SectionHeader
                  group={group}
                  view={view}
                  botCount={groupCounts.get(group.id) ?? 0}
                  itemCount={itemCount}
                  unread={
                    groupBots.reduce((n, b) => n + (b.unread ?? 0), 0) +
                    dms.reduce((n, c) => n + (c.unreadCount ?? 0), 0) +
                    groupRooms.reduce((n, room) => n + (room.unread ?? 0), 0)
                  }
                  exceptionCount={groupBots.filter((b) => {
                    const st = getBotStatus(b, accounts)
                    return st === 'error' || st === 'attention'
                  }).length + countHubExceptions(dms, remoteBots)}
                  collapsed={isCollapsed}
                  onToggle={() => toggleGroup(group.id)}
                  onGroupDragStart={(e) => {
                    setGroupDragId(group.id)
                    e.dataTransfer.effectAllowed = 'move'
                    e.dataTransfer.setData(GROUP_DRAG_MIME, group.id)
                  }}
                  onGroupDragEnd={() => {
                    setGroupDragId(null)
                    setGroupDrop(null)
                  }}
                />
                {!isCollapsed && itemCount > 0 && (
                  <ul id={listId} className="mt-0.5 flex flex-col gap-0.5">
                    {groupBots.map((bot) => (
                      <li
                        key={bot.id}
                        draggable
                        onDragStart={(e) => {
                          setDragId(bot.id)
                          e.dataTransfer.effectAllowed = 'copyMove'
                          e.dataTransfer.setData('text/plain', bot.id)
                          e.dataTransfer.setData(BOT_DRAG_MIME, bot.id)
                        }}
                        onDragEnd={() => {
                          setDragId(null)
                          setDropAt(null)
                        }}
                        onDragOver={(e) => {
                          if (!dragId) return
                          e.preventDefault()
                          setDropAt(bot.id)
                        }}
                        onDrop={(e) => {
                          e.preventDefault()
                          if (dragId) reorderBot(dragId, group.id, bot.id)
                          setDragId(null)
                          setDropAt(null)
                        }}
                        className={cn(
                          'relative',
                          dragId === bot.id && 'opacity-40',
                          dropAt === bot.id &&
                            dragId !== bot.id &&
                            'before:absolute before:inset-x-2 before:-top-px before:h-0.5 before:rounded-full before:bg-accent-500'
                        )}
                      >
                        <BotRow bot={bot} layout="expanded" mappedRouteKey={localToRouteKey.get(bot.id)} />
                      </li>
                    ))}
                    {dms.map(renderHubConvLi)}
                    {remoteBots.map(renderRemoteBotLi)}
                    {groupRooms.map((room) => (
                      <li key={`room:${room.id}`}>
                        <RoomSidebarItem room={room} layout="expanded" />
                      </li>
                    ))}
                    {groupPeerRooms.map((room) => (
                      <li key={`peer:${room.roomId}`}>
                        <PeerRoomSidebarItem
                          room={room}
                          transcript={peerState?.roomTranscripts[room.roomId]}
                          layout="expanded"
                        />
                      </li>
                    ))}
                    {groupArchivedPeerRooms.length > 0 && (
                      <>
                        <li
                          aria-hidden
                          className="px-2 pt-1.5 pb-0.5 text-[11px] font-medium tracking-wide text-ink-muted uppercase"
                        >
                          {t('Archived')}
                        </li>
                        {groupArchivedPeerRooms.map((room) => (
                          <li key={`peer-archived:${room.roomId}`}>
                            <PeerRoomSidebarItem
                              room={room}
                              transcript={peerState?.roomTranscripts[room.roomId]}
                              layout="expanded"
                            />
                          </li>
                        ))}
                      </>
                    )}
                  </ul>
                )}
              </section>
            )
          })}

          {/* Unified Remote / Cloud Hub Bots — shown once without splitting by execution locality (`RHEA-768 P0-4`) */}
          {hubScope && !shared && remoteOnlyHubBots.length > 0 && (
            <section
              aria-label="云端与跨端可用 Bot"
              data-testid="sidebar-unified-remote-bots"
              className="flex flex-col gap-0.5 pt-1"
            >
              <ul className="flex flex-col gap-0.5" role="list">
                {remoteOnlyHubBots.map(renderRemoteBotLi)}
              </ul>
            </section>
          )}

          {/* Hub conversations (deduplicated against local Bots; preserves custom DM titles, runs & local grouping) */}
          {hubScope && (() => {
            const deduplicatedHubPreviews = shared ? hubRows.filter((c) => c.kind !== 'dm') : hubRows
            // Keep the section while DMs are shown in their groups, since group chats are started from it.
            if (deduplicatedHubPreviews.length === 0 && (!shared || kindFilter === 'dm' || normalizedQuery)) return null
            const validGroupIds = new Set(groups.map((g) => g.id))
            const unassignedHubPreviews: typeof deduplicatedHubPreviews = []
            const hubPreviewsByGroupId = new Map<string, typeof deduplicatedHubPreviews>()
            for (const conv of deduplicatedHubPreviews) {
              // Shared groups hold Bots, so their names are not repeated here for group chats.
              const localGid = shared ? undefined : getLocalHubConversationGroupId(activeScopeKey, conv.conversationId)
              if (localGid && validGroupIds.has(localGid)) {
                const bucket = hubPreviewsByGroupId.get(localGid) ?? []
                bucket.push(conv)
                hubPreviewsByGroupId.set(localGid, bucket)
              } else {
                unassignedHubPreviews.push(conv)
              }
            }
            return (
              <CollapsibleSection
                id={`bot-group:hub-synced:${activeScopeKey}`}
                testId="sidebar-hub-conversations"
                variant="subtle"
                defaultOpen
                title="跨端会话"
                headerActions={
                  <button
                    type="button"
                    title="新建群聊"
                    aria-label="新建群聊"
                    data-testid="sidebar-new-hub-conv-btn"
                    onClick={() => setNewHubConversationOpen(true)}
                    className="press-icon grid size-6 place-items-center rounded-md text-ink-muted hover:bg-hover hover:text-ink"
                  >
                    <Plus className="size-3.5" aria-hidden />
                  </button>
                }
                className="space-y-1.5"
              >
                {unassignedHubPreviews.length > 0 && (
                  <ul
                    className="flex flex-col gap-0.5"
                    role="list"
                    data-testid="sidebar-hub-default-list"
                  >
                    {unassignedHubPreviews.map(renderHubConvLi)}
                  </ul>
                )}
                {groups.map((g) => {
                  const groupConvs = hubPreviewsByGroupId.get(g.id)
                  if (!groupConvs || groupConvs.length === 0) return null
                  return (
                    <CollapsibleSection
                      key={`hub-local-group:${g.id}`}
                      id={`bot-group:hub-local:${activeScopeKey}:${g.id}`}
                      testId={`sidebar-hub-group-${g.id}`}
                      variant="subtle"
                      defaultOpen
                      title={formatSessionGroupName(g.name)}
                      className="pl-1"
                    >
                      <ul className="flex flex-col gap-0.5" role="list">
                        {groupConvs.map(renderHubConvLi)}
                      </ul>
                    </CollapsibleSection>
                  )
                })}
              </CollapsibleSection>
            )
          })()}

          {/* Trailing drop zone: move a section to the end of the list. */}
          <div
            className="relative min-h-3 flex-1"
            onDragOver={(e) => {
              if (!groupDragId) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'move'
              setGroupDropTarget(null)
            }}
            onDrop={(e) => {
              if (!groupDragId) return
              e.preventDefault()
              finishGroupDrag()
            }}
          >
            {groupDragId && groupDrop?.beforeId === null && (
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-2 -top-[5px] h-0.5 rounded-full bg-accent-500"
              />
            )}
          </div>
        </div>
      </div>

      <div className="mt-auto flex shrink-0 items-center justify-between gap-1 border-t border-ink/[0.05] px-1 pt-1.5 pb-0.5">
        <div className="flex min-w-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => void addBotGroup()}
            className="press inline-flex h-7 min-w-0 items-center gap-1.5 rounded-lg px-2 text-[12px] font-medium text-ink-muted transition-colors hover:bg-hover hover:text-ink-secondary"
          >
            <Plus className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{t('New section')}</span>
          </button>
          <button
            type="button"
            onClick={openNewGroupChat}
            title={t('New group chat')}
            aria-label={t('New group chat')}
            className="press-icon grid size-7 shrink-0 place-items-center rounded-lg text-ink-muted transition-colors hover:bg-hover hover:text-ink-secondary"
          >
            <ArkRelayOrbSvg className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={openNewPeerRoom}
            title={t('New room')}
            aria-label={t('New room')}
            className="press-icon grid size-7 shrink-0 place-items-center rounded-lg text-ink-muted transition-colors hover:bg-hover hover:text-ink-secondary"
          >
            <UsersRound className="size-3.5" />
          </button>
        </div>
        <button
          type="button"
          onClick={() => setConfigureOpen(true)}
          title={t('Configure sections')}
          aria-label={t('Configure sections')}
          className="press-icon grid size-7 shrink-0 place-items-center rounded-lg text-ink-muted transition-colors hover:bg-hover hover:text-ink-secondary"
        >
          <ArkProjectStackSvg className="size-3.5" />
        </button>
      </div>

      <ConfigureSectionsDialog open={configureOpen} onOpenChange={setConfigureOpen} />
    </div>
  )
}
