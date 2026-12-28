import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Cable, Plus, RefreshCw } from 'lucide-react'
import { ArkRelayOrbSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { buildLocalRouteMapping } from '@/lib/botRouteMapping'
import { isPureWebBrowser } from '@/lib/bridge'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { formatListTime } from '@/lib/format'
import { useT } from '@/lib/i18n'
import { platformIcon } from '@/lib/platformIcons'
import {
  countHubGroups,
  countWorkspaceBots,
  mergeWorkspaceBots,
  resolveOverviewSource
} from '@/lib/workspaceOverview'
import { NEW_ROOM_ID } from '@/rooms/roomExport'
import { useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { PLATFORM_LABELS } from './PlatformAccountsSection'
import { PLATFORM_SETTINGS_ENTRIES } from './settingsTabs'

interface OverviewSectionProps {
  active: boolean
  poolCount: number
  busy: boolean
  onReconnectOffline: () => void
}

const NO_ROUTES: ReadonlyMap<string, string> = new Map()
const PLACEHOLDER = '—'

/** `localBotId -> routeKey` for the current scope, or `null` while it is still being computed. */
function useLocalRouteKeys(): ReadonlyMap<string, string> | null {
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const hubId = useHubConnectionStore((s) => s.getActiveScopedData()?.hubId)
  const accountId = useHubConnectionStore((s) => s.getActiveScopedData()?.accountId)
  const deviceId = useHubConnectionStore((s) => s.getActiveSession()?.deviceId)
  // Only these fields feed the route key, so unrelated Bot updates never flash the placeholder.
  const signature = JSON.stringify([
    hubId, accountId, deviceId, bots.map((b) => [b.id, b.activeAccountId, b.platformId])
  ])
  const [resolved, setResolved] = useState<{ signature: string; map: ReadonlyMap<string, string> } | null>(null)
  const needsMapping = Boolean(hubId && accountId && deviceId && bots.length > 0)

  useEffect(() => {
    if (!needsMapping || !hubId || !accountId || !deviceId) return
    let stale = false
    void buildLocalRouteMapping(hubId, accountId, deviceId, bots, accounts)
      .then((res) => {
        if (!stale) setResolved({ signature, map: res.localBotIdToRouteKey })
      })
      .catch(() => undefined)
    return () => {
      stale = true
    }
    // `signature` covers every field of `bots` and `accounts` that affects the mapping.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, needsMapping])

  if (!needsMapping) return NO_ROUTES
  return resolved?.signature === signature ? resolved.map : null
}

function KpiCard({ label, note, testId, children }: {
  label: string
  note?: string
  testId: string
  children: ReactNode
}) {
  return (
    <div className="rounded-2xl border border-line bg-surface px-4 py-3 shadow-hairline" data-testid={testId}>
      <p className="text-[11.5px] text-ink-muted">{label}</p>
      {children}
      {note && <p className="mt-0.5 text-[11px] text-ink-muted">{note}</p>}
    </div>
  )
}

export function OverviewSection(props: OverviewSectionProps) {
  return props.active ? <OverviewContent {...props} /> : null
}

function OverviewContent({ poolCount, busy, onReconnectOffline }: OverviewSectionProps) {
  useDesktopLocale()
  const tr = useT()
  const isWeb = isPureWebBrowser()
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const roomCount = useRooms((s) => s.rooms.length)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const selectBot = useBotStore((s) => s.selectBot)
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const hasHubSession = useHubConnectionStore((s) => Boolean(s.getActiveProfile()?.hubId && s.getActiveSession()))
  const wsStatus = useHubConnectionStore((s) => s.wsStatus)
  const hubConnected = useHubConnectionStore(
    (s) => s.wsStatus === 'connected' && s.getActiveProfile()?.connectionState === 'connected'
  )
  const routeKeys = useLocalRouteKeys()

  const lastSyncedAtMs = hubScope?.lastSyncedAtMs ?? null
  const source = resolveOverviewSource({
    isWeb,
    hasHubSession,
    hubConnected,
    wsStatus,
    lastSyncedAtMs,
    routeMappingReady: routeKeys !== null
  })
  const usesHub = source === 'live' || source === 'stale'
  const known = usesHub || source === 'local'

  const entries = useMemo(
    () => mergeWorkspaceBots({
      bots,
      accounts,
      hub: usesHub ? hubScope : null,
      localToRouteKey: routeKeys ?? NO_ROUTES
    }),
    [bots, accounts, usesHub, hubScope, routeKeys]
  )
  // While disconnected, judge heartbeats as of the last sync so the last known numbers stay put.
  const asOf = source === 'stale' && lastSyncedAtMs !== null ? lastSyncedAtMs : Date.now()
  const counts = countWorkspaceBots(entries, usesHub ? hubScope?.nodes ?? [] : [], asOf)
  const hubGroupCount = usesHub ? countHubGroups(hubScope?.previews ?? []) : 0
  const showHubGroups = isWeb || source !== 'local'

  const sourceNote =
    source === 'stale' && lastSyncedAtMs !== null
      ? desktopCopy('服务器未连接，显示 {0} 的数据', 'Server disconnected. Showing data from {0}', [
          formatListTime(lastSyncedAtMs)
        ])
      : source === 'signed-out'
        ? desktopCopy('连接服务器后显示你的 Bot', 'Connect to a server to see your bots')
        : source === 'local' && hasHubSession
          ? desktopCopy('服务器未连接，仅统计此电脑', 'Server disconnected. Counting this computer only')
          : undefined

  return (
    <div className="flex flex-col gap-4 animate-veil-in" data-testid="settings-overview" data-overview-source={source}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[17px] font-semibold tracking-tight text-ink">{tr('Overview')}</h2>
          {sourceNote && (
            <p className="mt-0.5 text-[12px] text-ink-muted" data-testid="overview-source-note">{sourceNote}</p>
          )}
        </div>
        {!isWeb && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || Object.keys(accounts).length === 0}
              onClick={onReconnectOffline}
            >
              <RefreshCw className="size-3.5" /> {tr('Reconnect offline accounts')}
            </Button>
          </div>
        )}
      </div>

      {/* Clean Minimalist KPI Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard
          label={tr('Total bots')}
          testId="overview-total-bots"
          note={!isWeb && usesHub && counts.localOnly > 0
            ? desktopCopy('其中 {0} 个仅在此电脑', '{0} only on this computer', [counts.localOnly])
            : undefined}
        >
          <p className="mt-1 text-[22px] font-semibold tabular-nums text-ink">{known ? counts.total : PLACEHOLDER}</p>
        </KpiCard>
        <KpiCard label={desktopCopy('已连接 Bot', 'Connected bots')} testId="overview-connected-bots">
          <p className="mt-1 text-[22px] font-semibold tabular-nums text-status-online-ink">
            {known ? (
              <>{counts.connected} <span className="text-[13px] font-normal text-ink-muted">/ {counts.total}</span></>
            ) : PLACEHOLDER}
          </p>
        </KpiCard>
        <KpiCard
          label={showHubGroups ? desktopCopy('Hub 群聊', 'Hub group chats') : tr('Collaboration rooms')}
          testId="overview-groups"
          note={!isWeb && showHubGroups
            ? desktopCopy('此电脑房间 {0}', '{0} rooms on this computer', [roomCount])
            : undefined}
        >
          <p className="mt-1 text-[22px] font-semibold tabular-nums text-ink">
            {!known ? PLACEHOLDER : showHubGroups ? hubGroupCount : roomCount}
          </p>
        </KpiCard>
        <KpiCard label={tr('Encrypted proxy pool')} testId="overview-proxy-pool">
          {isWeb ? (
            <p className="mt-2 text-[12.5px] text-ink-secondary">{desktopCopy('仅桌面端可见', 'Visible on desktop only')}</p>
          ) : (
            <p className="mt-1 text-[22px] font-semibold tabular-nums text-ink">{poolCount}</p>
          )}
        </KpiCard>
      </div>

      {/* Bot connections entry */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-4 py-3 shadow-hairline">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-accent-50 text-accent-600">
            <Cable className="size-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <p className="truncate text-[13.5px] font-medium text-ink">{tr('Bot Connections')}</p>
            <p className="truncate text-[12px] text-ink-muted">
              {tr('Connect accounts, import credentials, and manage every bot in one place.')}
            </p>
          </div>
        </div>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => setSettingsOpen(true, 'bot-connections')}
        >
          {tr('Manage all bots')}
        </Button>
      </div>

      {/* Platform Breakdown Cards */}
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-3">
        {PLATFORM_SETTINGS_ENTRIES.map((platform) => {
          const platformCount = counts.byPlatform.get(platform.id) ?? { connected: 0, total: 0 }
          return (
            <button
              key={platform.id}
              type="button"
              onClick={() => setSettingsOpen(true, platform.tab)}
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
                  <span className="block truncate text-[11px] text-ink-muted">{tr(platform.desc)}</span>
                </div>
              </div>
              <span className="shrink-0 rounded-full bg-sunken px-2 py-0.5 font-mono text-[11px] font-medium text-ink-secondary tabular-nums">
                {known ? `${platformCount.connected}/${platformCount.total}` : PLACEHOLDER}
              </span>
            </button>
          )
        })}
      </div>

      {isWeb && (
        <p className="text-[12px] text-ink-muted" data-testid="overview-accounts-note">
          {desktopCopy('本机平台账号由桌面端管理', 'Platform accounts on your computer are managed in the desktop app')}
        </p>
      )}

      {/* Compact 1-Line Multi-Agent Collaboration Card */}
      {!isWeb && (
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-4 py-2.5 shadow-hairline">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-accent-50 text-accent-600">
              <ArkRelayOrbSvg active className="size-4" />
            </span>
            <span className="truncate text-[13.5px] font-medium text-ink">
              {tr('Multi-agent collaboration')}{roomCount > 0 ? ` · ${tr('{count} rooms', { count: roomCount })}` : ''}
            </span>
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setSettingsOpen(false)
              selectBot(NEW_ROOM_ID)
            }}
          >
            <Plus className="size-3.5" />
            {tr('Create collaboration room')}
          </Button>
        </div>
      )}
    </div>
  )
}
