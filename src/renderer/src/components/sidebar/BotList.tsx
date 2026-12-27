import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { memo, useMemo, useRef, useState, useSyncExternalStore, type DragEvent } from 'react'
import { AlertTriangle, ChevronRight, MoreHorizontal, Palette, Pencil, Pin, PinOff, Plus, SlidersHorizontal, Sparkles, Trash2, Users, UsersRound } from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import { resolveBotAvailability, resolveHubBotAvailability } from '@shared/hub/botAvailability'
import { buildBotRouteKey } from '@shared/richMessage'
import { BotAvailabilityBadge } from '@/components/hub-client/BotAvailabilityBadge'
import { BotAvatar } from '@/components/ui/Avatar'
import { BotAvatarEditorDialog } from '@/components/ui/BotAvatarEditorDialog'
import { ArkProjectStackSvg, ArkRelayOrbSvg } from '@/components/ui/ArkGlyphs'
import { CollapsibleSection } from '@/components/ui/CollapsibleSection'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/Menu'
import { cn } from '@/lib/cn'
import {
  resolveDmPrimaryBotRoute,
  resolveLiveConversationTitle
} from '@/lib/botDisplayName'
import {
  getHubBotAppearance,
  setHubBotAppearance,
  useHubBotAppearanceVersion
} from '@/lib/hubBotAppearance'
import { formatConversationPreviewText } from '@/lib/hubMessageParser'
import { useOverlayLock } from '@/lib/overlay'
import { isKnownPlatformId } from '@/lib/platformCapabilities'
import { moveBetweenBotRows } from '@/lib/rowNavigation'
import { getBotStatus, lastMessage } from '@/lib/selectors'
import { isGroupChatBot } from '@/lib/sidebarSections'
import { buildReplayHeaders, createIdempotencyKey, type HubConversationPreview } from '@/services/hubClient'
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
import { SidebarRow, type SidebarRowLayout } from './SidebarRow'
import { t } from '@/lib/i18n'

/** Private drag type for reordering sidebar sections (ignored by room/bot DnD). */
const GROUP_DRAG_MIME = 'application/x-botark-group'

const HUB_CONV_PREFS_STORAGE_KEY = 'botark.hub.convPrefs.v1'
const HUB_CLIENT_STORAGE_KEY = 'botark.hub.client.v1'

interface ScopedHubConversationPrefs {
  renamedTitles: Record<string, string>
  deletedIds: Record<string, number>
  pinnedIds: Record<string, number>
}

let hubConvPrefsVersion = 0
let hubConvPrefsCache: Record<string, ScopedHubConversationPrefs> | null = null
const hubConvPrefsListeners = new Set<() => void>()

function readHubConvPrefs(): Record<string, ScopedHubConversationPrefs> {
  if (hubConvPrefsCache) return hubConvPrefsCache
  if (typeof window === 'undefined' || !window.localStorage) {
    hubConvPrefsCache = {}
    return hubConvPrefsCache
  }
  try {
    const raw = window.localStorage.getItem(HUB_CONV_PREFS_STORAGE_KEY)
    if (!raw) {
      hubConvPrefsCache = {}
      return hubConvPrefsCache
    }
    const parsed = JSON.parse(raw) as Record<string, Partial<ScopedHubConversationPrefs>>
    const normalized: Record<string, ScopedHubConversationPrefs> = {}
    if (parsed && typeof parsed === 'object') {
      for (const [scopeKey, entry] of Object.entries(parsed)) {
        if (!entry || typeof entry !== 'object') continue
        normalized[scopeKey] = {
          renamedTitles:
            entry.renamedTitles && typeof entry.renamedTitles === 'object'
              ? { ...entry.renamedTitles }
              : {},
          deletedIds:
            entry.deletedIds && typeof entry.deletedIds === 'object' ? { ...entry.deletedIds } : {},
          pinnedIds:
            entry.pinnedIds && typeof entry.pinnedIds === 'object' ? { ...entry.pinnedIds } : {}
        }
      }
    }
    hubConvPrefsCache = normalized
  } catch {
    hubConvPrefsCache = {}
  }
  return hubConvPrefsCache
}

function writeHubConvPrefs(next: Record<string, ScopedHubConversationPrefs>): void {
  hubConvPrefsCache = next
  hubConvPrefsVersion += 1
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(HUB_CONV_PREFS_STORAGE_KEY, JSON.stringify(next))
    } catch {
      /* ignore storage quota errors */
    }
  }
  for (const listener of hubConvPrefsListeners) listener()
}

function persistHubStoreSnapshot(): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    const st = useHubConnectionStore.getState()
    window.localStorage.setItem(
      HUB_CLIENT_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        profiles: st.profiles,
        activeProfileId: st.activeProfileId,
        activeAccountId: st.activeAccountId,
        scopedData: st.scopedData
      })
    )
  } catch {
    /* ignore storage quota errors */
  }
}

export function clearHubConversationPrefsForTests(): void {
  hubConvPrefsCache = {}
  hubConvPrefsVersion += 1
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(HUB_CONV_PREFS_STORAGE_KEY)
    } catch {
      /* ignore */
    }
  }
  for (const listener of hubConvPrefsListeners) listener()
}

export function subscribeHubConversationPrefs(listener: () => void): () => void {
  hubConvPrefsListeners.add(listener)
  return () => {
    hubConvPrefsListeners.delete(listener)
  }
}

export function useHubConversationPrefsVersion(): number {
  return useSyncExternalStore(
    subscribeHubConversationPrefs,
    () => hubConvPrefsVersion,
    () => hubConvPrefsVersion
  )
}

export function getLocalHubConversationRenamedTitle(
  scopeKey: string | null | undefined,
  conversationId: string
): string | null {
  if (!scopeKey) return null
  const override = readHubConvPrefs()[scopeKey]?.renamedTitles[conversationId]
  return override && override.trim() ? override.trim() : null
}

export function getEffectiveHubConversationTitle(
  scopeKey: string | null | undefined,
  conversationId: string,
  fallbackTitle: string
): string {
  return getLocalHubConversationRenamedTitle(scopeKey, conversationId) ?? fallbackTitle
}

export function isHubConversationDeleted(
  scopeKey: string | null | undefined,
  conversationId: string
): boolean {
  if (!scopeKey) return false
  return Boolean(readHubConvPrefs()[scopeKey]?.deletedIds[conversationId])
}

export function isHubConversationPinned(
  scopeKey: string | null | undefined,
  conversationId: string,
  serverPinned = false
): boolean {
  if (!scopeKey) return serverPinned
  const entry = readHubConvPrefs()[scopeKey]?.pinnedIds
  if (entry && Object.prototype.hasOwnProperty.call(entry, conversationId)) {
    return entry[conversationId]! > 0
  }
  return serverPinned
}

export function togglePinHubConversationAction(conversationId: string): { ok: true; pinned: boolean } | { ok: false } {
  const st = useHubConnectionStore.getState()
  const profile = st.getActiveProfile()
  const session = st.getActiveSession()
  if (!profile?.hubId || !session) return { ok: false }
  const scopeKey = makeHubScopeKey(profile.hubId, session.accountId)
  const curScoped = st.scopedData[scopeKey]
  const preview = curScoped?.previews.find((p) => p.conversationId === conversationId)
  const currentlyPinned = isHubConversationPinned(scopeKey, conversationId, Boolean(preview?.pinned))
  const nextPinned = !currentlyPinned

  const allPrefs = { ...readHubConvPrefs() }
  const curPrefs = allPrefs[scopeKey] ?? { renamedTitles: {}, deletedIds: {}, pinnedIds: {} }
  allPrefs[scopeKey] = {
    renamedTitles: { ...curPrefs.renamedTitles },
    deletedIds: { ...curPrefs.deletedIds },
    pinnedIds: { ...curPrefs.pinnedIds, [conversationId]: nextPinned ? Date.now() : 0 }
  }
  writeHubConvPrefs(allPrefs)

  if (curScoped) {
    useHubConnectionStore.setState({
      scopedData: {
        ...st.scopedData,
        [scopeKey]: {
          ...curScoped,
          previews: curScoped.previews.map((p) =>
            p.conversationId === conversationId ? { ...p, pinned: nextPinned } : p
          )
        }
      },
      notice: { id: Date.now(), kind: 'info', text: nextPinned ? '已置顶该会话' : '已取消置顶' }
    })
    persistHubStoreSnapshot()
    // Best-effort sync pin state to Hub server when PATCH /conversations/:id is supported
    void tryHubConversationMutation('PATCH', conversationId, { pinned: nextPinned })
  }
  return { ok: true, pinned: nextPinned }
}

async function tryHubConversationMutation(
  method: 'PATCH' | 'DELETE',
  conversationId: string,
  body: Record<string, unknown>
): Promise<{ status: 'server_ok' | 'route_unsupported' | 'error'; message?: string }> {
  const st = useHubConnectionStore.getState()
  const profile = st.getActiveProfile()
  const session = st.getActiveSession()
  if (!profile?.endpointUrl || !session?.accessToken || typeof fetch !== 'function') {
    return { status: 'route_unsupported' }
  }
  const idem = createIdempotencyKey(method === 'PATCH' ? 'conv_ren' : 'conv_del')
  try {
    const res = await fetch(
      `${profile.endpointUrl}/api/hub/v1/conversations/${encodeURIComponent(conversationId)}`,
      {
        method,
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.accessToken}`,
          'Idempotency-Key': idem,
          ...buildReplayHeaders(profile.clockOffsetMs)
        },
        body: JSON.stringify({ ...body, idempotencyKey: idem })
      }
    )
    if (res.ok) return { status: 'server_ok' }
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return { status: 'route_unsupported' }
    }
    let msg = `服务器操作失败（HTTP ${res.status}）`
    try {
      const json = (await res.json()) as { message?: string }
      if (typeof json.message === 'string' && json.message.trim()) msg = json.message
    } catch {
      /* ignore non-JSON body */
    }
    return { status: 'error', message: msg }
  } catch {
    return { status: 'route_unsupported' }
  }
}

export async function renameHubConversationAction(
  conversationId: string,
  rawTitle: string
): Promise<{ ok: true; title: string } | { ok: false; error: string }> {
  const nextTitle = rawTitle.trim().slice(0, 60)
  if (!nextTitle) {
    return { ok: false, error: '会话名称不能为空' }
  }
  const st = useHubConnectionStore.getState()
  const profile = st.getActiveProfile()
  const session = st.getActiveSession()
  if (!profile?.hubId || !session) {
    return { ok: false, error: '尚未连接服务器' }
  }
  const scopeKey = makeHubScopeKey(profile.hubId, session.accountId)
  const remote = await tryHubConversationMutation('PATCH', conversationId, { title: nextTitle })
  if (remote.status === 'error') {
    useHubConnectionStore.setState({
      notice: { id: Date.now(), kind: 'error', text: remote.message ?? '重命名会话失败' }
    })
    return { ok: false, error: remote.message ?? '重命名会话失败' }
  }

  const allPrefs = { ...readHubConvPrefs() }
  const curPrefs = allPrefs[scopeKey] ?? { renamedTitles: {}, deletedIds: {}, pinnedIds: {} }
  allPrefs[scopeKey] = {
    renamedTitles: { ...curPrefs.renamedTitles, [conversationId]: nextTitle },
    deletedIds: { ...curPrefs.deletedIds },
    pinnedIds: { ...curPrefs.pinnedIds }
  }
  writeHubConvPrefs(allPrefs)

  const latest = useHubConnectionStore.getState()
  const curScoped = latest.scopedData[scopeKey]
  if (curScoped) {
    const existingConv = curScoped.conversationsById[conversationId]
    useHubConnectionStore.setState({
      scopedData: {
        ...latest.scopedData,
        [scopeKey]: {
          ...curScoped,
          previews: curScoped.previews.map((p) =>
            p.conversationId === conversationId
              ? { ...p, title: nextTitle, titleCustomized: true }
              : p
          ),
          conversationsById: existingConv
            ? {
                ...curScoped.conversationsById,
                [conversationId]: {
                  ...existingConv,
                  title: nextTitle,
                  titleCustomized: true,
                  updatedAtMs: Date.now()
                }
              }
            : curScoped.conversationsById
        }
      },
      notice: { id: Date.now(), kind: 'success', text: `已重命名为「${nextTitle}」` }
    })
    persistHubStoreSnapshot()
  }

  return { ok: true, title: nextTitle }
}

export async function deleteHubConversationAction(
  conversationId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const st = useHubConnectionStore.getState()
  const profile = st.getActiveProfile()
  const session = st.getActiveSession()
  if (!profile?.hubId || !session) {
    return { ok: false, error: '尚未连接服务器' }
  }
  const scopeKey = makeHubScopeKey(profile.hubId, session.accountId)
  const remote = await tryHubConversationMutation('DELETE', conversationId, {
    reason: 'user_deleted'
  })
  if (remote.status === 'error') {
    useHubConnectionStore.setState({
      notice: { id: Date.now(), kind: 'error', text: remote.message ?? '删除会话失败' }
    })
    return { ok: false, error: remote.message ?? '删除会话失败' }
  }

  const allPrefs = { ...readHubConvPrefs() }
  const curPrefs = allPrefs[scopeKey] ?? { renamedTitles: {}, deletedIds: {}, pinnedIds: {} }
  const nextRenamed = { ...curPrefs.renamedTitles }
  delete nextRenamed[conversationId]
  const nextPinned = { ...curPrefs.pinnedIds }
  delete nextPinned[conversationId]
  allPrefs[scopeKey] = {
    renamedTitles: nextRenamed,
    deletedIds: { ...curPrefs.deletedIds, [conversationId]: Date.now() },
    pinnedIds: nextPinned
  }
  writeHubConvPrefs(allPrefs)

  const latest = useHubConnectionStore.getState()
  const curScoped = latest.scopedData[scopeKey]
  if (curScoped) {
    const remainingPreviews = curScoped.previews.filter(
      (p) => p.conversationId !== conversationId && !allPrefs[scopeKey]?.deletedIds[p.conversationId]
    )
    const nextConversationsById = { ...curScoped.conversationsById }
    delete nextConversationsById[conversationId]
    const nextMessagesByConv = { ...curScoped.messagesByConversationId }
    delete nextMessagesByConv[conversationId]
    const nextActiveId =
      curScoped.activeConversationId === conversationId
        ? (remainingPreviews[0]?.conversationId ?? null)
        : curScoped.activeConversationId

    useHubConnectionStore.setState({
      scopedData: {
        ...latest.scopedData,
        [scopeKey]: {
          ...curScoped,
          previews: remainingPreviews,
          conversationsById: nextConversationsById,
          messagesByConversationId: nextMessagesByConv,
          activeConversationId: nextActiveId
        }
      },
      notice: { id: Date.now(), kind: 'info', text: '已删除会话并同步持久化' }
    })
    persistHubStoreSnapshot()

    if (curScoped.activeConversationId === conversationId && nextActiveId) {
      void useHubConnectionStore.getState().selectConversation(nextActiveId)
    }
  }

  return { ok: true }
}

function SectionHeader({
  group,
  botCount,
  exceptionCount,
  collapsed,
  onToggle,
  onGroupDragStart,
  onGroupDragEnd
}: {
  group: BotGroup
  botCount: number
  exceptionCount: number
  collapsed: boolean
  onToggle: () => void
  onGroupDragStart: (event: DragEvent<HTMLButtonElement>) => void
  onGroupDragEnd: () => void
}) {
  const renameGroup = useBotStore((s) => s.renameGroup)
  const removeGroup = useBotStore((s) => s.removeGroup)
  const groups = useBotStore((s) => s.groups)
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
            onCommit={(name) => renameGroup(group.id, name)}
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
            {group.name === 'Workspace' ? t('Workspace') : group.name || t('Unallocated')}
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
            {collapsed && botCount > 0 && (
              <span className="text-[11px] tabular-nums opacity-70">{botCount}</span>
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
        <Menu open={menuOpen} onOpenChange={setMenuOpen}>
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
              disabled={only}
              onSelect={() => {
                if (!only) removeGroup(group.id)
              }}
            >
              <Trash2 aria-hidden /> {only ? t('Keep one section') : t('Delete section')}
            </MenuItem>
          </MenuContent>
        </Menu>
      )}
    </div>
  )
}

const BotRow = memo(function BotRow({ bot, layout }: { bot: Bot; layout: 'collapsed' | 'pinned' | 'expanded' }) {
  const status = useBotStore((s) => getBotStatus(bot, s.accounts))
  const typing = useBotStore((s) => s.typing[bot.id] === true)
  const activity = useBotStore((s) => s.activity[bot.activeAccountId])
  const last = useBotStore((s) => layout === 'expanded' && !typing && !activity?.busy
    ? lastMessage(s.messages[bot.id]) : undefined)
  const activeSurface = useUnifiedSurfaceStore((s) => s.activeSurface)
  const selected = useBotStore(
    (s) => activeSurface === 'bot' && s.selectedBotId === bot.id && !s.settingsOpen && !s.canvasOpen && !s.liveRunsOpen
  )
  const selectBot = useBotStore((s) => s.selectBot)
  return (
    <BotListItem bot={bot} layout={layout} status={status} last={last} typing={typing}
      activity={activity} selected={selected} onSelect={selectBot} />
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
  availability: ReturnType<typeof resolveBotAvailability> | null
  activeRuns: readonly ActiveHubBotRun[]
  onOpen: (conversationId: string) => void
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [avatarEditorOpen, setAvatarEditorOpen] = useState(false)
  const appearanceVersion = useHubBotAppearanceVersion()
  void appearanceVersion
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
          togglePinHubConversationAction(conv.conversationId)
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
            size="md"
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
    {syntheticEditorBot && (
      <BotAvatarEditorDialog
        bot={syntheticEditorBot}
        open={avatarEditorOpen}
        onOpenChange={setAvatarEditorOpen}
        onSaveAvatar={(avatar) =>
          setHubBotAppearance(
            scopeKey,
            botSeed,
            avatar === undefined ? { clearAvatar: true } : { avatar }
          )
        }
        onSaveCharacter={({ shape, color }) =>
          setHubBotAppearance(scopeKey, botSeed, {
            clearAvatar: true,
            avatarShape: shape,
            avatarColor: color
          })
        }
      />
    )}
    </>
  )
})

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
  const groups = useBotStore((s) => s.groups)
  const bots = useBotStore((s) => s.bots)
  const collapsed = useBotStore((s) => s.collapsedGroups)
  const sidebarCollapsed = useBotStore((s) => s.sidebarCollapsed)
  const toggleGroup = useBotStore((s) => s.toggleGroup)
  const addGroup = useBotStore((s) => s.addGroup)
  const reorderBot = useBotStore((s) => s.reorderBot)
  const reorderGroup = useBotStore((s) => s.reorderGroup)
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
    if (groupDragId && groupDrop) reorderGroup(groupDragId, groupDrop.beforeId)
    setGroupDragId(null)
    setGroupDrop(null)
  }

  // Always-on Grok-like section chrome. Group chats and group rooms live in the
  // first "Workspace" section with regular bots instead of separate bottom sections.
  const sections = useMemo(
    () =>
      groups.map((group, index) => ({
        group,
        bots: filteredBots.filter((b) => b.groupId === group.id && !b.pinned),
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
    [filteredBots, groups, localRooms, visiblePeerRooms, archivedPeerRooms, peerPinned, normalizedQuery, kindFilter]
  )
  const pinnedCount = pinnedBots.length + pinnedRooms.length + pinnedPeerRooms.length

  // Compact Rail Mode (Grok Bot `isCollapsed`)
  if (sidebarCollapsed) {
    const hasUnpinned = sections.some(
      (s) => s.bots.length + s.localRooms.length + s.peerRooms.length + s.archivedPeerRooms.length > 0
    )
    return (
      <div className="flex min-h-0 w-full flex-1 flex-col items-center overflow-y-auto" onKeyDown={moveBetweenBotRows}>
        <div className="flex flex-col items-center gap-1.5 py-1">
          {pinnedBots.map((bot) => (
            <BotRow key={bot.id} bot={bot} layout="collapsed" />
          ))}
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
          {sections
            .filter((s) => !collapsed[s.group.id])
            .map((s, idx) => {
              const total = s.bots.length + s.localRooms.length + s.peerRooms.length + s.archivedPeerRooms.length
              if (total === 0) return null
              return (
                <div key={s.group.id} className="flex flex-col items-center gap-1">
                  {idx > 0 && total > 0 && (
                    <div className="my-0.5 h-px w-5 rounded-full bg-ink/10" aria-hidden />
                  )}
                  {s.bots.map((bot) => (
                    <BotRow key={bot.id} bot={bot} layout="collapsed" />
                  ))}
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
              )
            })}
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
            <section aria-label={t('Pinned')} className="px-0.5 pb-1">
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
                    <BotRow bot={bot} layout="pinned" />
                  </div>
                ))}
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

          {sections.map(({ group, bots: groupBots, localRooms: groupRooms, peerRooms: groupPeerRooms, archivedPeerRooms: groupArchivedPeerRooms }) => {
            const isCollapsed = collapsed[group.id] === true
            const listId = `group-${group.id}`
            const isGroupDragging = groupDragId === group.id
            const showTopDrop = groupDragId !== null && !isGroupDragging && groupDrop?.beforeId === group.id
            const itemCount = groupBots.length + groupRooms.length + groupPeerRooms.length + groupArchivedPeerRooms.length
            return (
              <section
                key={group.id}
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
                  botCount={itemCount}
                  exceptionCount={groupBots.filter((b) => {
                    const st = getBotStatus(b, accounts)
                    return st === 'error' || st === 'attention'
                  }).length}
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
                        <BotRow bot={bot} layout="expanded" />
                      </li>
                    ))}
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

          {/* Hub-synced unified conversations (DM / Group / Delegation) integrated in the same sidebar */}
          {hubScope && filteredHubPreviews.length > 0 && (
            <CollapsibleSection
              id={`bot-group:hub-synced:${hubScopeKey ?? hubScope.hubId}`}
              testId="sidebar-hub-conversations"
              variant="subtle"
              defaultOpen
              title={`云端同步会话 · ${hubProfile?.displayName ?? hubScope.hubId}`}
              exceptionSummary={
                hubProfile?.connectionState === 'offline' ||
                hubProfile?.connectionState === 'error' ||
                hubProfile?.connectionState === 'revoked' ||
                (hubScope.offlineOutbox.length > 0) ? (
                  <span
                    className={cn(
                      'inline-flex items-center gap-1 rounded-full px-1.5 py-0.2 text-[10px] font-medium',
                      hubProfile?.connectionState === 'revoked' || hubProfile?.connectionState === 'error'
                        ? 'bg-status-error/12 text-status-error-ink'
                        : 'bg-status-attention/15 text-status-attention-ink'
                    )}
                  >
                    <AlertTriangle className="size-2.5" aria-hidden />
                    {hubProfile?.connectionState === 'revoked'
                      ? '已撤权'
                      : hubProfile?.connectionState === 'error'
                        ? '异常'
                        : hubScope.offlineOutbox.length > 0
                          ? `待发 ${hubScope.offlineOutbox.length}`
                          : '离线'}
                  </span>
                ) : undefined
              }
              headerActions={
                <button
                  type="button"
                  title="新建服务器私聊或群聊"
                  aria-label="新建服务器私聊或群聊"
                  data-testid="sidebar-new-hub-conv-btn"
                  onClick={() => setNewHubConversationOpen(true)}
                  className="press-icon grid size-6 place-items-center rounded-md text-ink-muted hover:bg-hover hover:text-ink"
                >
                  <Plus className="size-3.5" aria-hidden />
                </button>
              }
              className="space-y-0.5"
            >
              <ul className="flex flex-col gap-0.5" role="list">
                {filteredHubPreviews.map((conv) => {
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
                    <li key={conv.conversationId}>
                      <HubConversationRow
                        conv={conv}
                        scopeKey={hubScopeKey ?? `${hubScope.hubId}::${hubScope.accountId}`}
                        effectiveTitle={conv.effectiveTitle}
                        pinned={conv.effectivePinned}
                        canManageConversation={canManageHubConversations}
                        selected={selected}
                        layout="expanded"
                        platformId={platformId}
                        routeKey={routeKey}
                        availability={availability}
                        activeRuns={activeBotRunsByConversationId[conv.conversationId] ?? EMPTY_HUB_RUNS}
                        onOpen={openHubConversation}
                      />
                    </li>
                  )
                })}
              </ul>
            </CollapsibleSection>
          )}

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
            onClick={() => addGroup()}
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
