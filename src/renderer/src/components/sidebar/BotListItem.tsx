import { memo, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import type { ConnectionStatus } from '@adapters/types'
import { resolveLocalAccountStatus } from '@shared/hub/localAccountStatus'
import { FolderInput, Pin, PinOff, Palette, Pencil, Trash2 } from 'lucide-react'
import { BotAvatar } from '@/components/ui/Avatar'
import { BotAvatarEditorDialog } from '@/components/ui/BotAvatarEditorDialog'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { MenuItem, MenuLabel, MenuSeparator } from '@/components/ui/Menu'
import { resolveBotIdentity } from '@/lib/botIdentity'
import { isElectron } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { desktopCopy } from '@/lib/desktopCopy'
import { previewTextSnippet } from '@/lib/format'
import { resolveExecutionBadge } from '@/lib/platformCapabilities'
import { platformIcon } from '@/lib/platformIcons'
import { formatSessionGroupName } from '@/components/settings/settingsTabs'
import { useBotGroups } from '@/services/botGroups'
import { setBotPin } from '@/services/botPinSync'
import { useAccountIdentityStore } from '@/store/accountIdentityStore'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import type { Bot, BotActivity, ChatMessage } from '@/types'
import { t } from '@/lib/i18n'
import { SidebarRow, type SidebarRowLayout } from './SidebarRow'

export type BotRowLayout = SidebarRowLayout

interface BotListItemProps {
  bot: Bot
  status: ConnectionStatus
  last: ChatMessage | undefined
  typing: boolean
  activity?: BotActivity
  selected: boolean
  layout?: BotRowLayout
  /** `device`: pinned on this Mac only. `pending`: the change is not on the Hub yet. */
  pinState?: 'device' | 'pending'
  onSelect: (botId: string) => void
}

function activityPhrase(activity: BotActivity | undefined): string {
  if (!activity) return ''
  const emoji = activity.emoji ? `${activity.emoji} ` : ''
  if (activity.text) return `${emoji}${activity.text}`
  if (activity.busy) return `${emoji}${t('Working…')}`
  return ''
}

const shortDateFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })

export function formatShortTime(ts?: number): string {
  if (!ts) return ''
  const diff = Date.now() - ts
  const min = Math.floor(diff / 60_000)
  if (min < 1) return t('now')
  if (min < 60) return `${min}m`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h}h`
  const d = Math.floor(h / 24)
  if (d < 7) return `${d}d`
  return shortDateFormatter.format(ts)
}

/** One line under the name: live activity, else latest message. */
function previewText(
  last: ChatMessage | undefined,
  typing: boolean,
  activity: BotActivity | undefined
): string {
  const live = activityPhrase(activity)
  if (live) return live
  if (typing) return t('Typing…')
  if (!last) return ''
  const text = previewTextSnippet(last.text)
  const body =
    text ||
    (last.attachments?.length ? `📎 ${last.attachments[0]!.name}` : '') ||
    (last.media?.length ? `📎 ${last.media[0]!.name || last.media[0]!.path || 'Attachment'}` : '') ||
    (last.tools?.length ? `🔧 ${last.tools[0]!.name}` : '')
  return last.role === 'user' ? t('You: {text}', { text: body }) : body
}

export const BotListItem = memo(function BotListItem({
  bot,
  status,
  last,
  typing,
  activity,
  selected,
  layout = 'expanded',
  pinState,
  onSelect
}: BotListItemProps) {
  const renameBot = useBotStore((s) => s.renameBot)
  const removeBot = useBotStore((s) => s.removeBot)
  const { groups } = useBotGroups()
  const allBots = useBotStore((s) => s.bots)
  const allAccounts = useBotStore((s) => s.accounts)
  const moveBotToGroup = useBotStore((s) => s.moveBotToGroup)
  const identityEntries = useAccountIdentityStore((s) => s.entries)
  const hubNodes = useHubConnectionStore((s) => s.getActiveScopedData()?.nodes)
  const locale = usePrefsStore((s) => s.locale)
  const setActiveSurface = useUnifiedSurfaceStore((s) => s.setActiveSurface)
  const [menuOpen, setMenuOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [avatarEditorOpen, setAvatarEditorOpen] = useState(false)
  const [gaze, setGaze] = useState<[number, number] | null>(null)
  const [pokeSignal, setPokeSignal] = useState(0)
  const rowRef = useRef<HTMLButtonElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const isPinnedTile = layout === 'pinned'
  const isCollapsedRail = layout === 'collapsed'

  const activeAccount = allAccounts[bot.activeAccountId]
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
  const identity = useMemo(
    () => resolveBotIdentity(bot, allBots, allAccounts, identityEntries),
    [bot, allBots, allAccounts, identityEntries]
  )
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
  const showDisambiguation = identity.isDuplicateName || identity.showHubBadge
  const showAbnormalExecBadge = execBadge.kind === 'node_offline'
  const pIcon = platformIcon(bot.platformId)

  const preview = previewText(last, typing, activity)
  const live = Boolean(activityPhrase(activity))
  const isWorking = typing || live
  const timeLabel = !isWorking && last?.createdAt ? formatShortTime(last.createdAt) : ''
  // Only a bot created a moment ago rises into the list; startup stays still.
  const [fresh] = useState(() => Date.now() - bot.createdAt < 3000)

  // Grok Bot `attachMarkHoverGaze`: calculate pointer vector relative to the mark on row hover
  // Note: Grok Bot's `fa(rect, point, 0.5)` uses `-y` (up is +1, down is -1)!
  const handlePointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const mark = e.currentTarget.querySelector('.sand-grok-bot-mark')
    const rect = (mark ?? e.currentTarget).getBoundingClientRect()
    const span = Math.max(rect.width, 1) * 0.5
    const gx = Math.max(-1, Math.min(1, (e.clientX - (rect.left + rect.width / 2)) / span))
    const gy = Math.max(-1, Math.min(1, -(e.clientY - (rect.top + rect.height / 2)) / span))
    setGaze([gx, gy])
  }

  const handlePointerLeave = () => {
    setGaze(null)
  }

  const handleSelect = () => {
    setPokeSignal((n) => n + 1)
    setActiveSurface('bot')
    onSelect(bot.id)
  }

  const handleRenameDone = () => {
    setRenaming(false)
    requestAnimationFrame(() => rowRef.current?.focus())
  }

  const pinNote = pinState && (
    <span data-testid={`sidebar-pin-state-${bot.id}`} className="shrink-0 text-[10px] leading-3.5 font-normal text-ink-muted">
      {pinState === 'device' ? desktopCopy('置顶仅本机', 'Pinned here only') : desktopCopy('置顶未同步', 'Pin not synced')}
    </span>
  )

  const titleEditor = (
    <InlineEdit
      value={bot.name}
      label={t('Bot name')}
      className={isPinnedTile ? 'mt-1.5 h-7 px-1 text-center text-[12px] leading-4' : '-ml-1.5 text-[14px]'}
      onCommit={(name) => renameBot(bot.id, name)}
      onDone={handleRenameDone}
    />
  )

  const menuContent = (
    <>
      <MenuItem onSelect={() => void setBotPin(bot.id, !bot.pinned)}>
        {bot.pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />} {bot.pinned ? t('Unpin') : t('Pin')}
      </MenuItem>
      {pinState === 'device' && (
        <MenuItem data-testid={`sidebar-share-pin-${bot.id}`} onSelect={() => void setBotPin(bot.id, true)}>
          <Pin aria-hidden /> {desktopCopy('置顶到所有设备', 'Pin on all devices')}
        </MenuItem>
      )}
      <MenuItem
        onSelect={() => {
          setMenuOpen(false)
          setRenaming(true)
        }}
      >
        <Pencil aria-hidden /> {t('Rename')}
      </MenuItem>
      <MenuItem onSelect={() => setAvatarEditorOpen(true)}>
        <Palette aria-hidden /> {t('Bot appearance')}
      </MenuItem>
      {groups.length > 1 && (
        <>
          <MenuSeparator />
          <MenuLabel>{t('Move to section')}</MenuLabel>
          {groups
            .filter((g) => g.id !== bot.groupId)
            .map((g) => (
              <MenuItem key={g.id} onSelect={() => moveBotToGroup(bot.id, g.id)}>
                <FolderInput aria-hidden /> {formatSessionGroupName(g.name)}
              </MenuItem>
            ))}
        </>
      )}
      <MenuSeparator />
      <MenuItem
        danger
        className={cn(confirmDelete && 'bg-status-error/10 data-[highlighted]:bg-status-error/15')}
        onSelect={(event) => {
          if (!confirmDelete) {
            event.preventDefault()
            setConfirmDelete(true)
            return
          }
          void removeBot(bot.id)
        }}
      >
        <Trash2 aria-hidden /> {confirmDelete ? t('Click again to delete') : t('Delete bot')}
      </MenuItem>
    </>
  )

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
        menuTriggerLabel={`Actions for ${bot.name}`}
        menuContent={menuContent}
        menuContentClassName="min-w-48"
        renaming={renaming}
        title={bot.name}
        titleNode={
          isPinnedTile ? (
            showDisambiguation || pinNote ? (
              <span className="flex flex-col items-center" data-route-key={identity.routeKey}>
                <span className="max-w-full truncate">{bot.name}</span>
                {showDisambiguation && (
                  <span
                    data-testid={`sidebar-disambiguate-${bot.id}`}
                    className="mt-0.5 max-w-full truncate text-[10px] leading-3.5 font-normal text-ink-muted"
                  >
                    · {identity.disambiguationBadge}
                  </span>
                )}
                {pinNote}
              </span>
            ) : undefined
          ) : !isCollapsedRail ? (
            <span className="flex min-w-0 flex-1 items-center gap-1.5" data-route-key={identity.routeKey}>
              <span className="min-w-0 truncate text-[14px] leading-5 font-medium text-ink">{bot.name}</span>
              {pIcon && (
                <img
                  src={pIcon}
                  alt=""
                  aria-hidden
                  draggable={false}
                  className="size-3.5 shrink-0 rounded-sm object-contain opacity-75"
                />
              )}
              {showDisambiguation && (
                <span
                  data-testid={`sidebar-disambiguate-${bot.id}`}
                  className="min-w-0 truncate text-[11.5px] leading-4 font-normal text-ink-muted"
                >
                  · {identity.disambiguationBadge}
                </span>
              )}
              {pinNote}
              {showAbnormalExecBadge && (
                <span
                  data-testid={`sidebar-exec-badge-${bot.id}`}
                  title={execBadge.detail}
                  className={cn(
                    'shrink-0 rounded-full px-1.5 py-0.2 text-[9.5px] leading-3.5 font-medium',
                    execBadge.toneClass
                  )}
                >
                  {execBadge.compactLabel}
                </span>
              )}
            </span>
          ) : undefined
        }
        titleEditor={titleEditor}
        timeLabel={isPinnedTile || isCollapsedRail ? undefined : timeLabel}
        preview={isPinnedTile || isCollapsedRail ? undefined : preview}
        previewWorking={isWorking}
        fallback={
          resolvedAccountStatus.isReady
            ? t('Idle')
            : resolvedAccountStatus.gatewayLabel
        }
        unread={bot.unread}
        avatar={(
          <BotAvatar
            emoji={bot.emoji}
            seed={bot.id}
            avatar={bot.avatar}
            avatarShape={bot.avatarShape}
            avatarColor={bot.avatarColor}
            platformId={bot.platformId}
            status={resolvedAccountStatus.avatarStatus}
            isWorking={isWorking}
            gaze={gaze}
            pokeSignal={pokeSignal}
            size={isPinnedTile ? 'xl' : 'md'}
            ringClassName="ring-canvas"
          />
        )}
        onClick={handleSelect}
        onRenameShortcut={() => setRenaming(true)}
        titleAttr={isCollapsedRail || showDisambiguation ? identity.accessibleLabel : undefined}
        rowRef={rowRef}
        rootRef={rootRef}
        fresh={fresh}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
      />
      <BotAvatarEditorDialog bot={bot} open={avatarEditorOpen} onOpenChange={setAvatarEditorOpen} />
    </>
  )
})
