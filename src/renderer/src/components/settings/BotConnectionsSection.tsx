import { LocalBotAccess } from './LocalBotAccess'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, MoreHorizontal, Pencil, Pin, PinOff, Plus, Search, ShieldCheck, Trash2 } from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import type { AccountCollaborationMode, HubBotDirectoryItem } from '@shared/hub/types'
import { BotDetailDrawer } from '@/components/unified-bot/BotDetailDrawer'
import { UnifiedBotRow } from '@/components/unified-bot/UnifiedBotRow'
import { DsBotAccountsSettingsPanel } from '@/components/dsbot/DsBotAccountsSettingsPanel'
import { GeminiAccountsSettingsPanel } from '@/components/gemini/GeminiAccountsSettingsPanel'
import { WebCloudConnectorStep, WebDesktopNodeRequirementStep } from '@/components/add-bot/CloudConnectorPanel'
import { QwenAccountsSettingsPanel } from '@/components/qwen/QwenAccountsSettingsPanel'
import { DoubaoAccountsSettingsPanel } from '@/components/doubao/DoubaoAccountsSettingsPanel'
import { HermesAccountsSettingsPanel } from '@/components/hermes/HermesAccountsSettingsPanel'
import { OrcaAccountsSettingsPanel } from '@/components/orca/OrcaAccountsSettingsPanel'
import { TodayAccountsSettingsPanel } from '@/components/today/TodayAccountsSettingsPanel'
import { Button } from '@/components/ui/Button'
import { CollapsibleSection } from '@/components/ui/CollapsibleSection'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/Menu'
import { Select } from '@/components/ui/Select'
import {
  resolveAccountAlias,
  resolveAccountHubDisplay,
  resolveBotIdentity
} from '@/lib/botIdentity'
import {
  buildLocalRouteMapping,
  findDuplicateBotDisplayNames,
  matchesUnifiedBotSearch,
  normalizeBotNameForDisambiguation,
  providerDisplayLabel,
  summarizeHubBotAvailability
} from '@/lib/botRouteMapping'
import { isPureWebBrowser } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { desktopCopy } from '@/lib/desktopCopy'
import { useT } from '@/lib/i18n'
import { platformIcon } from '@/lib/platformIcons'
import { isGroupChatBot } from '@/lib/sidebarSections'
import { DEFAULT_ACCOUNT_IDENTITY_META, useAccountIdentityStore } from '@/store/accountIdentityStore'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import type { Bot, BotAccount } from '@/types'
import {
  PlatformAccountsSection,
  isOnlineStatus,
  PLATFORM_LABELS,
  useDotStoredMeta,
  type MuseProxyPool
} from './PlatformAccountsSection'
import {
  PLATFORM_SETTINGS_ENTRIES,
  formatPlatformCapabilityTag,
  formatSessionGroupName,
  isPlatformSettingsTab,
  platformSettingsEntryForTab
} from './settingsTabs'
import type { SettingsActivity, SettingsTab } from './SettingsView'

interface BotConnectionsSectionProps {
  active: boolean
  tab: SettingsTab
  accountsByPlatform: ReadonlyMap<PlatformId, BotAccount[]>
  botsByAccountId: ReadonlyMap<string, Bot[]>
  activity: SettingsActivity
  credentialRevision: number
  proxyPool: MuseProxyPool
  dot: Pick<ReturnType<typeof useDotStoredMeta>, 'dotMetaMap' | 'refresh'>
  onSelectTab: (tab: SettingsTab) => void
}

export function BotConnectionsSection({
  active,
  tab,
  accountsByPlatform,
  botsByAccountId,
  activity,
  credentialRevision,
  proxyPool,
  dot,
  onSelectTab
}: BotConnectionsSectionProps) {
  const tr = useT()
  const groups = useBotStore((s) => s.groups)
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const setAddBotOpen = useBotStore((s) => s.setAddBotOpen)
  const selectBot = useBotStore((s) => s.selectBot)
  const renameBot = useBotStore((s) => s.renameBot)
  const moveBotToGroup = useBotStore((s) => s.moveBotToGroup)
  const togglePinBot = useBotStore((s) => s.togglePinBot)
  const removeBot = useBotStore((s) => s.removeBot)
  const identityEntries = useAccountIdentityStore((s) => s.entries)
  const updateAccountIdentity = useAccountIdentityStore((s) => s.updateAccountIdentity)
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const hubSession = useHubConnectionStore((s) => s.getActiveSession())
  const hubConnected = useHubConnectionStore(
    (s) => s.wsStatus === 'connected' && s.getActiveProfile()?.connectionState === 'connected'
  )
  const openDirectDm = useHubConnectionStore((s) => s.openDirectDm)
  const setActiveSurface = useUnifiedSurfaceStore((s) => s.setActiveSurface)

  const [searchQuery, setSearchQuery] = useState('')
  const [platformFilter, setPlatformFilter] = useState<'all' | PlatformId>('all')
  const [statusFilter, setStatusFilter] = useState<'all' | 'online' | 'offline'>('all')
  const [editingBotId, setEditingBotId] = useState<string | null>(null)
  const [editingBotName, setEditingBotName] = useState('')
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null)
  const [confirmDeleteBotId, setConfirmDeleteBotId] = useState<string | null>(null)
  const [selectedDetailKey, setSelectedDetailKey] = useState<string | null>(null)
  const [localToRouteKey, setLocalToRouteKey] = useState<ReadonlyMap<string, string>>(new Map())
  const cancelRename = useRef(false)
  const composingRename = useRef(false)

  useEffect(() => {
    if (!hubScope || !hubSession?.deviceId) {
      setLocalToRouteKey(new Map())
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
        if (!stale) setLocalToRouteKey(res.localBotIdToRouteKey)
      })
      .catch(() => undefined)
    return () => {
      stale = true
    }
  }, [hubScope?.hubId, hubScope?.accountId, hubSession?.deviceId, bots, accounts])

  interface UnifiedManageBot {
    readonly key: string
    readonly displayName: string
    readonly platformId: PlatformId
    readonly shortAlias?: string
    readonly localBot?: Bot
    readonly localAccount?: BotAccount
    readonly hubBot?: HubBotDirectoryItem
    readonly isOnline: boolean
    readonly exceptionReason?: string
    readonly exceptionTone?: 'warning' | 'error' | 'muted'
  }

  const identityMap = useMemo(() => {
    const map = new Map<string, ReturnType<typeof resolveBotIdentity>>()
    for (const bot of bots) {
      map.set(bot.id, resolveBotIdentity(bot, bots, accounts, identityEntries))
    }
    return map
  }, [bots, accounts, identityEntries])

  const allAccountList = useMemo(() => {
    const map = new Map<string, BotAccount>()
    for (const list of accountsByPlatform.values()) {
      for (const acc of list) map.set(acc.id, acc)
    }
    for (const acc of Object.values(accounts)) {
      if (!map.has(acc.id)) map.set(acc.id, acc)
    }
    return [...map.values()]
  }, [accountsByPlatform, accounts])

  // Deterministic deduplicated list of ALL bots (local + Hub cloud/remote), ZERO duplicates (`RHEA-768 P0-4`).
  const unifiedBots = useMemo<UnifiedManageBot[]>(() => {
    const items: UnifiedManageBot[] = []
    const claimedRouteKeys = new Set<string>()
    const hubByRouteKey = new Map((hubScope?.bots ?? []).map((b) => [b.routeKey, b]))

    for (const bot of bots) {
      const acc = accounts[bot.activeAccountId]
      const identity = identityMap.get(bot.id)
      const mappedRouteKey = localToRouteKey.get(bot.id)
      const matchedHub = mappedRouteKey ? hubByRouteKey.get(mappedRouteKey) : undefined
      if (matchedHub) claimedRouteKeys.add(matchedHub.routeKey)
      const isOnline = isOnlineStatus(acc?.status)
      const summary = matchedHub
        ? summarizeHubBotAvailability(matchedHub, hubScope?.nodes ?? [], hubConnected, 'directory')
        : null
      const exceptionReason = !isOnline
        ? acc?.status === 'error'
          ? '连接异常'
          : '需登录'
        : summary && !summary.isHealthyNormal
          ? summary.shortReason
          : undefined
      const exceptionTone = !isOnline
        ? acc?.status === 'error'
          ? 'error'
          : 'warning'
        : summary?.exceptionTone
      items.push({
        key: matchedHub?.routeKey ?? `local:${bot.id}`,
        displayName: bot.name,
        platformId: bot.platformId,
        shortAlias: identity?.isDuplicateName
          ? desktopCopy('同名账号 · {0}', 'Duplicate · {0}', [identity.disambiguationBadge])
          : matchedHub?.accountAlias || acc?.displayName || undefined,
        localBot: bot,
        localAccount: acc,
        hubBot: matchedHub,
        isOnline,
        exceptionReason,
        exceptionTone
      })
    }

    if (hubScope) {
      for (const hb of hubScope.bots) {
        if (!hb.enabled || hb.route.accountId !== hubScope.accountId) continue
        if (claimedRouteKeys.has(hb.routeKey)) continue
        const summary = summarizeHubBotAvailability(hb, hubScope.nodes, hubConnected, 'directory')
        items.push({
          key: hb.routeKey,
          displayName: hb.displayName,
          platformId: hb.providerId as PlatformId,
          shortAlias: hb.accountAlias || undefined,
          hubBot: hb,
          isOnline: summary.isHealthyNormal,
          exceptionReason: summary.isHealthyNormal ? undefined : summary.shortReason,
          exceptionTone: summary.exceptionTone
        })
      }
    }
    return items
  }, [bots, accounts, identityMap, hubScope, hubConnected, localToRouteKey])

  const duplicateNames = useMemo(
    () => findDuplicateBotDisplayNames(unifiedBots.map((b) => b.displayName)),
    [unifiedBots]
  )

  const filteredUnifiedBots = useMemo(() => {
    return unifiedBots.filter((item) => {
      if (platformFilter !== 'all' && item.platformId !== platformFilter) return false
      if (statusFilter === 'online' && !item.isOnline) return false
      if (statusFilter === 'offline' && item.isOnline) return false
      return matchesUnifiedBotSearch(
        {
          displayName: item.displayName,
          shortAlias: item.shortAlias,
          providerLabel: providerDisplayLabel(item.platformId)
        },
        searchQuery
      )
    })
  }, [unifiedBots, searchQuery, platformFilter, statusFilter])

  const selectedDetailItem = useMemo(
    () => unifiedBots.find((b) => b.key === selectedDetailKey) ?? null,
    [unifiedBots, selectedDetailKey]
  )

  const botCounts = new Map<PlatformId, number>()
  for (const bot of unifiedBots) botCounts.set(bot.platformId, (botCounts.get(bot.platformId) ?? 0) + 1)

  const showingPlatform = isPlatformSettingsTab(tab)
  const activePlatform = platformSettingsEntryForTab(tab)
  const platformEntries = PLATFORM_SETTINGS_ENTRIES.map((entry) => {
    const platformAccounts = accountsByPlatform.get(entry.id) ?? []
    return {
      ...entry,
      accounts: platformAccounts,
      onlineCount: platformAccounts.filter((account) => isOnlineStatus(account.status)).length
    }
  })

  const platformCards = (
    <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-3">
      {platformEntries.map((platform) => {
        const capTag = formatPlatformCapabilityTag(platform.id)
        return (
        <button
          key={platform.id}
          type="button"
          onClick={() => onSelectTab(platform.tab)}
          className="press flex items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-3.5 py-3 text-left shadow-hairline transition-colors hover:border-line-strong hover:bg-hover/50"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            {platformIcon(platform.id) && (
              <img
                src={platformIcon(platform.id)}
                alt=""
                aria-hidden
                draggable={false}
                className="size-7 shrink-0 rounded-lg object-cover ring-1 ring-line"
              />
            )}
            <div className="min-w-0">
              <span className="block truncate text-[13.5px] font-semibold tracking-tight text-ink">
                {PLATFORM_LABELS[platform.id]}
              </span>
              <span className="mt-0.5 inline-flex items-center gap-1 text-[10.5px] text-ink-muted">
                <span
                  className={cn(
                    'rounded px-1 py-0.2 text-[10px]',
                    capTag.tone === 'accent'
                      ? 'bg-accent-50 text-accent-700'
                      : 'bg-sunken text-ink-secondary'
                  )}
                >
                  {capTag.label}
                </span>
              </span>
            </div>
          </div>
          <span className="shrink-0 rounded-full bg-sunken px-2 py-0.5 font-mono text-[11px] font-medium text-ink-secondary tabular-nums">
            {platform.onlineCount}/{platform.accounts.length}
          </span>
        </button>
        )
      })}
    </div>
  )

  return (
    <div
      className={cn(
        'flex-col gap-5',
        active ? 'flex animate-veil-in' : 'hidden'
      )}
      data-settings-panel="bot-connections"
    >
      {active && (!showingPlatform ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-[17px] font-semibold tracking-tight text-ink">
              {tr('Bot Connections')}
            </h2>
            <Button size="sm" variant="primary" onClick={() => setAddBotOpen(true)}>
              <Plus className="size-3.5" />
              {tr('New bot')}
            </Button>
          </div>

          <LocalBotAccess />

          <div className="flex flex-col gap-2.5">
            <h3 className="text-[13px] font-semibold text-ink-secondary">
              {tr('All bots')}
              <span className="ml-1.5 text-[11px] font-normal text-ink-muted tabular-nums">
                {unifiedBots.length}
              </span>
            </h3>

            {selectedDetailItem ? (
              <BotDetailDrawer
                hubBot={selectedDetailItem.hubBot}
                localBot={selectedDetailItem.localBot}
                localAccount={selectedDetailItem.localAccount}
                nodes={hubScope?.nodes ?? []}
                connected={hubConnected}
                onClose={() => setSelectedDetailKey(null)}
                onOpenChat={() => {
                  if (selectedDetailItem.hubBot && hubConnected) {
                    void openDirectDm({
                      targetRoute: selectedDetailItem.hubBot.route,
                      targetRouteKey: selectedDetailItem.hubBot.routeKey,
                      title: selectedDetailItem.displayName
                    }).then((res) => {
                      if (res.ok) {
                        setActiveSurface('hub-conversation')
                        setSettingsOpen(false)
                      }
                    })
                  } else if (selectedDetailItem.localBot) {
                    selectBot(selectedDetailItem.localBot.id)
                    setActiveSurface('bot')
                    setSettingsOpen(false)
                  }
                }}
                onEditLocalBot={
                  selectedDetailItem.localBot
                    ? (b) => {
                        setSelectedDetailKey(null)
                        cancelRename.current = false
                        composingRename.current = false
                        setEditingBotId(b.id)
                        setEditingBotName(b.name)
                      }
                    : undefined
                }
                onDeleteLocalBot={
                  selectedDetailItem.localBot
                    ? (b) => {
                        removeBot(b.id)
                        setSelectedDetailKey(null)
                      }
                    : undefined
                }
              />
            ) : (
              <div className="overflow-hidden rounded-2xl border border-line bg-surface shadow-soft">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-sunken/40 px-3.5 py-2.5">
                  <div className="relative min-w-[200px] flex-1">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-muted" />
                    <input
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder={desktopCopy('搜索名称、别名或平台…', 'Search name, alias, or platform…')}
                      className="h-8 w-full rounded-xl border border-line bg-canvas pr-3 pl-8 text-[12px] text-ink outline-none placeholder:text-ink-muted focus:border-accent-600"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Select
                      size="sm"
                      variant="pill"
                      value={platformFilter}
                      onValueChange={(next) => setPlatformFilter(next)}
                      className="min-w-36"
                      options={[
                        { value: 'all', label: tr('All platforms ({count})', { count: unifiedBots.length }) },
                        { value: 'meta-muse', label: `Meta Muse (${botCounts.get('meta-muse') ?? 0})` },
                        { value: 'dot', label: `ChatGPT Dot (${botCounts.get('dot') ?? 0})` },
                        { value: 'grok', label: `Grok Bot (${botCounts.get('grok') ?? 0})` },
                        { value: 'hark', label: `Hark Pro (${botCounts.get('hark') ?? 0})` },
                        { value: 'hermes', label: `Hermes (${botCounts.get('hermes') ?? 0})` },
                        { value: 'antigravity', label: `Antigravity (${botCounts.get('antigravity') ?? 0})` },
                        { value: 'cue', label: `Cue (${botCounts.get('cue') ?? 0})` },
                        { value: 'gemini', label: `Gemini API Key (${botCounts.get('gemini') ?? 0})` },
                        { value: 'qwen', label: `Qwen API Key (${botCounts.get('qwen') ?? 0})` },
                        { value: 'doubao', label: `Doubao API Key (${botCounts.get('doubao') ?? 0})` },
                        { value: 'gemini-web', label: `Gemini Web (${botCounts.get('gemini-web') ?? 0})` },
                        { value: 'ds-bot', label: `DS Bot (${botCounts.get('ds-bot') ?? 0})` },
                        { value: 'orca', label: `Orca (${botCounts.get('orca') ?? 0})` },
                        { value: 'today', label: `${PLATFORM_LABELS.today} (${botCounts.get('today') ?? 0})` }
                      ]}
                    />
                    <Select
                      size="sm"
                      variant="pill"
                      value={statusFilter}
                      onValueChange={(next) => setStatusFilter(next)}
                      className="min-w-28"
                      options={[
                        { value: 'all', label: tr('All statuses') },
                        { value: 'online', label: tr('Online only') },
                        { value: 'offline', label: tr('Offline or unavailable') }
                      ]}
                    />
                  </div>
                </div>

                {filteredUnifiedBots.length === 0 ? (
                  <div className="py-10 text-center">
                    <p className="text-[13px] font-medium text-ink">
                      {unifiedBots.length === 0 ? tr('No bots in this workspace yet') : tr('No bots match your filters')}
                    </p>
                  </div>
                ) : (
                  <ul className="divide-y divide-line p-1.5" data-testid="settings-unified-bot-list">
                    {filteredUnifiedBots.map((item) => {
                      const localBot = item.localBot
                      const isEditing = Boolean(localBot && editingBotId === localBot.id)
                      const isDup = duplicateNames.has(normalizeBotNameForDisambiguation(item.displayName))
                      const groupChat = localBot ? isGroupChatBot(localBot) : false
                      return (
                        <li key={item.key} className="py-0.5 first:pt-0 last:pb-0">
                          {isEditing && localBot ? (
                            <form
                              className="flex min-h-[44px] items-center gap-2 px-2.5 py-1.5"
                              onSubmit={(e) => {
                                e.preventDefault()
                                if (composingRename.current) return
                                if (!cancelRename.current && editingBotName.trim()) {
                                  renameBot(localBot.id, editingBotName.trim())
                                }
                                setEditingBotId(null)
                              }}
                            >
                              <input
                                autoFocus
                                value={editingBotName}
                                onChange={(e) => setEditingBotName(e.target.value)}
                                onCompositionStart={() => { composingRename.current = true }}
                                onCompositionEnd={() => { composingRename.current = false }}
                                onKeyDown={(e) => {
                                  if (composingRename.current || e.nativeEvent.isComposing || e.keyCode === 229) return
                                  if (e.key === 'Escape') {
                                    e.preventDefault()
                                    cancelRename.current = true
                                    setEditingBotId(null)
                                  }
                                }}
                                onBlur={() => {
                                  if (!cancelRename.current && editingBotName.trim()) {
                                    renameBot(localBot.id, editingBotName.trim())
                                  }
                                  setEditingBotId(null)
                                }}
                                className="h-8 flex-1 rounded-lg border border-accent-600 bg-canvas px-2.5 text-[13px] font-medium text-ink outline-none"
                              />
                            </form>
                          ) : (
                            <UnifiedBotRow
                              id={item.key}
                              routeKey={item.hubBot?.routeKey}
                              displayName={item.displayName}
                              platformId={item.platformId}
                              seed={item.hubBot?.routeKey ?? localBot?.id ?? item.key}
                              shortAlias={item.shortAlias}
                              showAlias={isDup}
                              aliasTestId={localBot ? `settings-bot-disambiguate-${localBot.id}` : undefined}
                              exceptionReason={item.exceptionReason}
                              exceptionTone={item.exceptionTone}
                              showChevron
                              testId={`settings-unified-bot-${item.localBot?.id ?? item.hubBot?.route.botId ?? item.key}`}
                              onClick={() => setSelectedDetailKey(item.key)}
                              trailing={
                                <div
                                  className="flex shrink-0 items-center gap-1"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {localBot && !groupChat && groups.length > 0 && (
                                    <Select
                                      size="xs"
                                      variant="pill"
                                      value={localBot.groupId}
                                      onValueChange={(next) => moveBotToGroup(localBot.id, next)}
                                      aria-label={desktopCopy('会话分组（仅本设备侧栏）', 'Session group (this device)')}
                                      title={desktopCopy('会话分组（仅本设备侧栏）', 'Session group (this device)')}
                                      className="max-w-32"
                                      options={groups.map((g) => ({
                                        value: g.id,
                                        label: formatSessionGroupName(g.name)
                                      }))}
                                    />
                                  )}
                                  {localBot && (
                                    <button
                                      type="button"
                                      title={tr('Rename bot')}
                                      aria-label={tr('Rename bot')}
                                      onClick={() => {
                                        cancelRename.current = false
                                        composingRename.current = false
                                        setEditingBotId(localBot.id)
                                        setEditingBotName(localBot.name)
                                      }}
                                      className="grid size-7 place-items-center rounded-lg text-ink-muted hover:bg-hover hover:text-ink"
                                    >
                                      <Pencil className="size-3.5" />
                                    </button>
                                  )}
                                  <Menu
                                    open={openMenuKey === item.key}
                                    onOpenChange={(open) => {
                                      setOpenMenuKey(open ? item.key : null)
                                      if (!open && localBot && confirmDeleteBotId === localBot.id) {
                                        setConfirmDeleteBotId(null)
                                      }
                                    }}
                                  >
                                    <MenuTrigger
                                      aria-label={tr('More actions for {name}', { name: item.displayName })}
                                      className="grid size-7 place-items-center rounded-lg text-ink-muted hover:bg-hover hover:text-ink"
                                    >
                                      <MoreHorizontal className="size-4" />
                                    </MenuTrigger>
                                    <MenuContent align="end" side="bottom" className="min-w-44">
                                      <MenuItem onSelect={() => setSelectedDetailKey(item.key)}>
                                        {desktopCopy('查看详情与诊断', 'View details & diagnostics')}
                                      </MenuItem>
                                      {localBot && (
                                        <>
                                          <MenuItem
                                            onSelect={() => {
                                              cancelRename.current = false
                                              composingRename.current = false
                                              setEditingBotId(localBot.id)
                                              setEditingBotName(localBot.name)
                                            }}
                                          >
                                            <Pencil className="size-3.5" />
                                            {tr('Rename bot')}
                                          </MenuItem>
                                          {(!groupChat || localBot.pinned) && (
                                            <MenuItem onSelect={() => togglePinBot(localBot.id)}>
                                              {localBot.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                                              {localBot.pinned ? tr('Unpin') : tr('Pin to sidebar')}
                                            </MenuItem>
                                          )}
                                          <MenuSeparator />
                                          <MenuItem
                                            danger
                                            onSelect={(e) => {
                                              if (confirmDeleteBotId !== localBot.id) {
                                                e.preventDefault()
                                                setConfirmDeleteBotId(localBot.id)
                                                return
                                              }
                                              removeBot(localBot.id)
                                              setConfirmDeleteBotId(null)
                                            }}
                                          >
                                            <Trash2 className="size-3.5" />
                                            {confirmDeleteBotId === localBot.id
                                              ? tr('Click again to delete')
                                              : tr('Delete bot')}
                                          </MenuItem>
                                        </>
                                      )}
                                    </MenuContent>
                                  </Menu>
                                </div>
                              }
                            />
                          )}
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-col gap-2.5">
            <h3 className="text-[13px] font-semibold text-ink-secondary">{tr('Platforms')}</h3>
            {platformCards}
          </div>

          {allAccountList.length > 0 && (
            <CollapsibleSection
              id="settings:account-identity-isolation"
              defaultOpen={false}
              keepMounted
              dataAttributes={{ 'data-settings-section': 'account-identity-isolation' }}
              title={desktopCopy('高级：账号别名与协作空间隔离', 'Advanced: Account aliases & collaboration isolation')}
              leading={<ShieldCheck className="size-4 text-status-online-ink" aria-hidden />}
            >
              <ul className="divide-y divide-line">
                {allAccountList.map((account) => {
                  const meta = identityEntries[account.id] ?? DEFAULT_ACCOUNT_IDENTITY_META
                  const resolvedAlias = resolveAccountAlias(account, meta, account.id)
                  const hubDisplay = resolveAccountHubDisplay(meta)
                  const accountBots = botsByAccountId.get(account.id) ?? []
                  return (
                    <li
                      key={account.id}
                      data-account-identity-row={account.id}
                      className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {platformIcon(account.platformId) && (
                            <img
                              src={platformIcon(account.platformId)}
                              alt=""
                              aria-hidden
                              draggable={false}
                              className="size-4 shrink-0 rounded-[4px] object-cover ring-1 ring-line"
                            />
                          )}
                          <span className="text-[13.5px] font-medium text-ink">{resolvedAlias}</span>
                          <span className="rounded bg-sunken px-1.5 py-0.2 text-[10.5px] text-ink-secondary">
                            {desktopCopy('服务器：{0}', 'Server: {0}', [hubDisplay.hubLabel])}
                          </span>
                        </div>
                        <p className="mt-0.5 truncate text-[11.5px] text-ink-muted">
                          {PLATFORM_LABELS[account.platformId]} · {desktopCopy('{0} 个 Bot', '{0} bots', [accountBots.length])}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="text"
                          aria-label={desktopCopy('{0} 账号别名', 'Alias for {0}', [account.displayName || account.id])}
                          placeholder={desktopCopy('账号别名…', 'Account alias…')}
                          value={meta.alias ?? ''}
                          onChange={(e) => updateAccountIdentity(account.id, { alias: e.target.value })}
                          className="h-7 w-32 rounded-lg border border-line bg-canvas px-2 text-[12px] text-ink outline-none placeholder:text-ink-muted focus:border-accent-600"
                        />
                        <input
                          type="text"
                          aria-label={desktopCopy('{0} 所属服务器或节点名称', 'Server / node label for {0}', [account.displayName || account.id])}
                          placeholder={desktopCopy('所属服务器…', 'Server / node…')}
                          value={meta.hubLabel ?? ''}
                          onChange={(e) =>
                            updateAccountIdentity(account.id, {
                              hubId: e.target.value.trim() ? e.target.value.trim().toLowerCase().replace(/\s+/g, '-') : undefined,
                              hubLabel: e.target.value
                            })
                          }
                          className="h-7 w-28 rounded-lg border border-line bg-canvas px-2 text-[12px] text-ink outline-none placeholder:text-ink-muted focus:border-accent-600"
                        />
                        <Select
                          size="xs"
                          variant="pill"
                          value={meta.collaborationMode}
                          onValueChange={(next) =>
                            updateAccountIdentity(account.id, {
                              collaborationMode: next as AccountCollaborationMode
                            })
                          }
                          aria-label={desktopCopy('{0} 协作空间权限', 'Collaboration space for {0}', [account.displayName || account.id])}
                          options={[
                            { value: 'isolated_account', label: desktopCopy('隔离账号', 'Isolated account') },
                            { value: 'shared_workspace', label: desktopCopy('共享协作空间', 'Shared space') }
                          ]}
                        />
                      </div>
                    </li>
                  )
                })}
              </ul>
            </CollapsibleSection>
          )}
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <button
                type="button"
                onClick={() => onSelectTab('bot-connections')}
                className="press inline-flex h-7 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-[12px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
              >
                <ArrowLeft className="size-3.5" aria-hidden />
                {tr('Bot Connections')}
              </button>
              <h2 className="mt-2 text-[17px] font-semibold tracking-tight text-ink">
                {activePlatform ? PLATFORM_LABELS[activePlatform.id] : tr('Bot Connections')}
              </h2>
            </div>
            {!isPureWebBrowser() && (
              <Button size="sm" variant="primary" onClick={() => setAddBotOpen(true)}>
                <Plus className="size-3.5" />
                {tr('New bot')}
              </Button>
            )}
          </div>

          {!isPureWebBrowser() && (
          <div className="flex flex-wrap gap-1.5">
            {platformEntries.map((platform) => {
              const selected = tab === platform.tab
              return (
                <button
                  key={platform.id}
                  type="button"
                  onClick={() => onSelectTab(platform.tab)}
                  aria-current={selected ? 'page' : undefined}
                  className={cn(
                    'press inline-flex h-8 items-center gap-2 rounded-full border px-3 text-[12px] font-medium transition-colors',
                    selected
                      ? 'border-accent-600/40 bg-accent-50 text-accent-600'
                      : 'border-line bg-surface text-ink-secondary hover:bg-hover hover:text-ink'
                  )}
                >
                  {platformIcon(platform.id) && (
                    <img
                      src={platformIcon(platform.id)}
                      alt=""
                      aria-hidden
                      draggable={false}
                      className="size-4 shrink-0 rounded-[4px] object-cover ring-1 ring-line"
                    />
                  )}
                  <span className="truncate">{PLATFORM_LABELS[platform.id]}</span>
                  <span className="rounded-full bg-sunken px-1.5 py-0.2 text-[10.5px] text-ink-muted tabular-nums">
                    {platform.accounts.length}
                  </span>
                </button>
              )
            })}
          </div>
          )}
        </>
      ))}

      <PlatformAccountsSection
        tab={tab}
        accountsByPlatform={accountsByPlatform}
        botsByAccountId={botsByAccountId}
        activity={activity}
        credentialRevision={credentialRevision}
        proxyPool={proxyPool}
        dot={dot}
      />
      {tab === 'gemini-accounts' && <GeminiAccountsSettingsPanel />}
      {tab === 'qwen-accounts' &&
        (isPureWebBrowser() ? (
          <WebCloudConnectorStep platformId="qwen" onSuccess={() => setSettingsOpen(false)} />
        ) : (
          <QwenAccountsSettingsPanel />
        ))}
      {tab === 'doubao-accounts' &&
        (isPureWebBrowser() ? (
          <WebCloudConnectorStep platformId="doubao" onSuccess={() => setSettingsOpen(false)} />
        ) : (
          <DoubaoAccountsSettingsPanel />
        ))}
      {tab === 'hermes-accounts' &&
        (isPureWebBrowser() ? (
          <WebCloudConnectorStep platformId="hermes" onSuccess={() => setSettingsOpen(false)} />
        ) : (
          <HermesAccountsSettingsPanel />
        ))}
      {tab === 'ds-bot-accounts' &&
        (isPureWebBrowser() ? (
          <WebCloudConnectorStep platformId="ds-bot" onSuccess={() => setSettingsOpen(false)} />
        ) : (
          <DsBotAccountsSettingsPanel />
        ))}
      {tab === 'orca-accounts' &&
        (isPureWebBrowser() ? (
          <WebDesktopNodeRequirementStep platformId="orca" />
        ) : (
          <OrcaAccountsSettingsPanel />
        ))}
      {tab === 'today-accounts' &&
        (isPureWebBrowser() ? (
          <WebDesktopNodeRequirementStep platformId="today" />
        ) : (
          <TodayAccountsSettingsPanel />
        ))}
    </div>
  )
}
