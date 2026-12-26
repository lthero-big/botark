import { desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useMemo, useRef, useState } from 'react'
import { Activity, ArrowLeft, Cable, CalendarClock, KeyRound, LayoutDashboard, Server, Settings, Users, type LucideIcon } from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { MobileSyncSettingsPanel } from '@/components/mobile-sync/MobileSyncSettingsPanel'
import { LunaGovernanceInspector } from '@/components/hub-client/LunaGovernanceInspector'
import { ServerConnectionPanel } from '@/components/hub-client/ServerConnectionPanel'
import { PeerSyncSettingsPanel } from '@/components/peers/PeerSyncSettingsPanel'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { platformIcon } from '@/lib/platformIcons'
import { useBotStore, type BotHubState } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import type { BotAccount } from '@/types'
import { CredentialVaultSettingsPanel } from './CredentialVaultSettingsPanel'
import { DispatchMcpSettingsPanel } from './DispatchMcpSettingsPanel'
import { GeneralSettingsSection } from './GeneralSettingsSection'
import { McpSettingsSection } from './McpSettingsSection'
import { BotConnectionsSection } from './BotConnectionsSection'
import { OverviewSection } from './OverviewSection'
import { SchedulesSettingsSection } from './SchedulesSettingsSection'
import { indexBotsByAccount, useDotStoredMeta } from './PlatformAccountsSection'
import { ProxyPoolSection, useProxyPool } from './ProxyPoolSection'
import { isBotConnectionsTab } from './settingsTabs'

export type SettingsTab = BotHubState['settingsTab']

export interface SettingsActivity {
  busy: boolean
  setBusy: (busy: boolean) => void
  setHint: (hint: string | undefined) => void
  setError: (error: string | undefined) => void
}

interface SettingsNavItem {
  id: SettingsTab
  label: string
  icon: LucideIcon
  platformId?: PlatformId
  count?: number
}

export function SettingsView() {
  useDesktopLocale()
  const tr = useT()
  const settingsTab = useBotStore((s) => s.settingsTab)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const connectAccount = useBotStore((s) => s.connectAccount)

  const [busy, setBusy] = useState(false)
  const [hint, setHint] = useState<string>()
  const [error, setError] = useState<string>()
  const [navigationRevision, setNavigationRevision] = useState(0)
  const [credentialRevision, setCredentialRevision] = useState(0)
  const [legacyMobileSyncOpen, setLegacyMobileSyncOpen] = useState(false)
  const [legacyPeerSyncOpen, setLegacyPeerSyncOpen] = useState(false)
  const [hubSubTab, setHubSubTab] = useState<'server' | 'directory' | 'security'>('server')
  const cleaning = useRef(false)
  const activity = { busy, setBusy, setHint, setError }
  const hubProfile = useHubConnectionStore((s) => s.getActiveProfile())
  const hubSession = useHubConnectionStore((s) => s.getActiveSession())
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const hasHubSession = Boolean(hubProfile?.hubId && hubSession && hubScope)

  const allAccounts = useMemo(() => Object.values(accounts), [accounts])
  const accountsByPlatform = useMemo(() => {
    const indexed = new Map<PlatformId, BotAccount[]>()
    for (const account of allAccounts) {
      const platformAccounts = indexed.get(account.platformId)
      if (platformAccounts) platformAccounts.push(account)
      else indexed.set(account.platformId, [account])
    }
    return indexed
  }, [allAccounts])
  const botsByAccountId = useMemo(() => indexBotsByAccount(bots), [bots])
  const accountCount = (platform: PlatformId) => accountsByPlatform.get(platform)?.length ?? 0
  const museAccountCount = accountCount('meta-muse')
  const proxyPool = useProxyPool(settingsTab, museAccountCount, cleaning, activity)
  const dot = useDotStoredMeta(settingsTab, accountCount('dot'), cleaning)

  const openTab = (tab: SettingsTab) => {
    setSettingsOpen(true, tab)
    setHint(undefined)
    setError(undefined)
    setNavigationRevision((revision) => revision + 1)
  }

  const handleReconnectAll = async (onlyOffline = false) => {
    setBusy(true)
    setError(undefined)
    setHint(undefined)
    try {
      const targets = allAccounts.filter((a) => (onlyOffline ? a.status === 'offline' || a.status === 'error' : true))
      await Promise.all(targets.map((a) => connectAccount(a.id).catch(() => undefined)))
      await dot.refresh()
      setHint(tr('Checked connections and synced sessions for {count} accounts', { count: targets.length }))
    } finally {
      setBusy(false)
    }
  }

  const nav: SettingsNavItem[] = [
    { id: 'server-connection', label: '服务器与同步', icon: Server },
    { id: 'overview', label: tr('Overview'), icon: LayoutDashboard, count: bots.length },
    { id: 'bot-connections', label: tr('Bot Connections'), icon: Users, count: allAccounts.length },
    { id: 'mcp-hub', label: tr('MCP & Workspace'), icon: Server },
    { id: 'dispatch-mcp', label: tr('Dot MCP Connector'), icon: Cable },
    { id: 'credential-vault', label: tr('Password Vault'), icon: KeyRound },
    { id: 'schedules', label: tr('Schedules'), icon: CalendarClock },
    { id: 'proxy-pool', label: tr('Proxy pool'), icon: Server, count: proxyPool.pool.length },
    { id: 'general', label: tr('General & Security'), icon: Settings }
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-main">
      <PaneHeader className="justify-between px-4">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setSettingsOpen(false)}
            className="no-drag press inline-flex h-8 items-center gap-1.5 rounded-full border border-line bg-surface px-3 text-[13px] font-medium text-ink shadow-soft hover:bg-hover"
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            {tr('Back')}
          </button>
          <h1 className="text-[15px] font-semibold tracking-tight text-ink">{tr('Settings & Accounts')}</h1>
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || allAccounts.length === 0}
            onClick={() => void handleReconnectAll(false)}
          >
            <Activity className={cn('size-3.5', busy && 'animate-spin')} /> {tr('Check account connections')}
          </Button>
        </div>
      </PaneHeader>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
        {/* Settings Sub-navigation: horizontal strip on mobile (< md), 228px rail on desktop */}
        <aside className="flex shrink-0 gap-1 overflow-x-auto border-b border-line px-3 py-2 md:w-[228px] md:flex-col md:gap-0.5 md:overflow-x-visible md:overflow-y-auto md:border-r md:border-b-0 md:px-2.5 md:py-3">
          {nav.map((item) => {
            const Icon = item.icon
            const pIcon = platformIcon(item.platformId)
            const active = settingsTab === item.id || (item.id === 'bot-connections' && isBotConnectionsTab(settingsTab))
            return (
              <button
                key={item.id}
                type="button"
                title={item.label}
                onClick={() => openTab(item.id)}
                className={cn(
                  'press flex h-9 shrink-0 items-center gap-2 rounded-xl px-3 text-left text-[13px] font-medium transition-colors md:w-full md:gap-2.5',
                  active ? 'bg-active text-ink' : 'text-ink-secondary hover:bg-hover hover:text-ink'
                )}
              >
                {pIcon ? (
                  <img
                    src={pIcon}
                    alt=""
                    aria-hidden
                    draggable={false}
                    className="size-4 shrink-0 rounded-[4px] object-cover ring-1 ring-line"
                  />
                ) : (
                  <Icon className="size-4 shrink-0" aria-hidden />
                )}
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {item.count !== undefined && item.count > 0 && (
                  <span className="rounded-full bg-sunken px-1.5 py-0.2 text-[11px] text-ink-muted tabular-nums">
                    {item.count}
                  </span>
                )}
              </button>
            )
          })}
        </aside>

        {/* Right Content Area (safe break-all wrapping prevents long MCP URLs from overflowing) */}
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6 md:px-8 md:py-6">
          <div className="mx-auto min-w-0 max-w-[820px] [&_a]:break-all [&_code]:break-all">
            {error && (
              <div role="alert" className="mb-4 whitespace-pre-line rounded-xl border border-status-error/25 bg-status-error/8 px-3.5 py-2.5 text-[13px] text-status-error">
                {desktopNotice(error)}
              </div>
            )}
            {hint && (
              <div className="mb-4 rounded-xl border border-accent-600/20 bg-accent-50 px-3.5 py-2.5 text-[13px] text-ink">
                {desktopNotice(hint)}
              </div>
            )}

            {settingsTab === 'server-connection' && (
              <div className="space-y-4" data-testid="settings-server-sync-panel">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-[15px] font-semibold text-ink">统一中央服务器同步（唯一跨端同步机制）</h2>
                  <div className="inline-flex rounded-xl border border-line bg-canvas p-0.5" role="tablist">
                    {(
                      [
                        { id: 'server', label: '服务器与账号' },
                        { id: 'directory', label: 'Bot 通讯录' },
                        { id: 'security', label: '节点与设备安全' }
                      ] as const
                    ).map((sub) => (
                      <button
                        key={sub.id}
                        type="button"
                        role="tab"
                        aria-selected={hubSubTab === sub.id}
                        onClick={() => setHubSubTab(sub.id)}
                        className={cn(
                          'press h-8 rounded-lg px-3 text-[12px] font-medium transition-colors',
                          hubSubTab === sub.id
                            ? 'bg-ink text-main'
                            : 'text-ink-secondary hover:bg-hover hover:text-ink'
                        )}
                      >
                        {sub.label}
                      </button>
                    ))}
                  </div>
                </div>

                {hubSubTab === 'server' && (
                  <ServerConnectionPanel onConnected={() => setSettingsOpen(false)} />
                )}
                {hubSubTab === 'directory' &&
                  (hasHubSession ? (
                    <div className="overflow-hidden rounded-2xl border border-line bg-canvas">
                      <LunaGovernanceInspector
                        activeTab="contacts"
                        hideHeaderTabs
                        onTabChange={(next) => setHubSubTab(next === 'contacts' ? 'directory' : 'security')}
                        onOpenServerManager={() => setHubSubTab('server')}
                        viewport="desktop"
                      />
                    </div>
                  ) : (
                    <div className="rounded-2xl border border-dashed border-line bg-surface p-6 text-center text-[12.5px] text-ink-muted">
                      连接服务器后可查看授权 Bot 通讯录
                    </div>
                  ))}
                {hubSubTab === 'security' &&
                  (hasHubSession ? (
                    <div className="overflow-hidden rounded-2xl border border-line bg-canvas">
                      <LunaGovernanceInspector
                        activeTab="security"
                        hideHeaderTabs
                        onTabChange={(next) => setHubSubTab(next === 'contacts' ? 'directory' : 'security')}
                        onOpenServerManager={() => setHubSubTab('server')}
                        viewport="desktop"
                      />
                    </div>
                  ) : (
                    <div className="rounded-2xl border border-dashed border-line bg-surface p-6 text-center text-[12.5px] text-ink-muted">
                      连接服务器后可查看节点状态与设备安全
                    </div>
                  ))}
              </div>
            )}
            <OverviewSection
              active={settingsTab === 'overview'}
              accountsByPlatform={accountsByPlatform}
              poolCount={proxyPool.pool.length}
              busy={busy}
              onReconnectOffline={() => void handleReconnectAll(true)}
            />
            <BotConnectionsSection
              active={isBotConnectionsTab(settingsTab)}
              tab={settingsTab}
              accountsByPlatform={accountsByPlatform}
              botsByAccountId={botsByAccountId}
              activity={activity}
              credentialRevision={credentialRevision}
              proxyPool={proxyPool}
              dot={dot}
              onSelectTab={openTab}
            />
            {settingsTab === 'dispatch-mcp' && <DispatchMcpSettingsPanel />}
            {settingsTab === 'credential-vault' && <CredentialVaultSettingsPanel />}
            {settingsTab === 'mobile-sync' && (
              <div className="space-y-4">
                <div className="rounded-2xl border border-line bg-surface p-4">
                  <h2 className="text-[14px] font-semibold text-ink">已收敛至统一中央服务器同步</h2>
                  <p className="mt-1 text-[12.5px] leading-relaxed text-ink-secondary">
                    跨设备同步现已统一由「服务器与同步」承载（支持服务器地址 + HTTPS / 账号登录 + 设备管理），不再需要旧版局域网桌面扫码中继。原有历史数据不受影响。
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button size="sm" variant="primary" onClick={() => openTab('server-connection')}>
                      前往「服务器与同步」
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setLegacyMobileSyncOpen((v) => !v)}
                    >
                      {legacyMobileSyncOpen ? '收起历史兼容面板' : '展开历史局域网配对兼容工具'}
                    </Button>
                  </div>
                </div>
                {legacyMobileSyncOpen && <MobileSyncSettingsPanel />}
              </div>
            )}
            {settingsTab === 'peer-sync' && (
              <div className="space-y-4">
                <div className="rounded-2xl border border-line bg-surface p-4">
                  <h2 className="text-[14px] font-semibold text-ink">跨设备同步已统一收敛至中央服务器</h2>
                  <p className="mt-1 text-[12.5px] leading-relaxed text-ink-secondary">
                    日常跨端同步与多设备协作统一通过「服务器与同步」完成（任意网络可达的 HTTPS / 私网 Hub 地址 + 账号登录 + 设备管理），无需配置专用组网或旧版局域网对等中继。原有已配对桌面数据完整保留。
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button size="sm" variant="primary" onClick={() => openTab('server-connection')}>
                      前往「服务器与同步」
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setLegacyPeerSyncOpen((v) => !v)}
                    >
                      {legacyPeerSyncOpen ? '收起历史兼容面板' : '展开历史局域网对等同步兼容工具'}
                    </Button>
                  </div>
                </div>
                {legacyPeerSyncOpen && <PeerSyncSettingsPanel />}
              </div>
            )}
            {settingsTab === 'schedules' && <SchedulesSettingsSection />}
            <ProxyPoolSection
              active={settingsTab === 'proxy-pool'}
              credentialRevision={credentialRevision}
              museAccountCount={museAccountCount}
              botsByAccountId={botsByAccountId}
              activity={activity}
              proxyPool={proxyPool}
            />
            <GeneralSettingsSection
              active={settingsTab === 'general'}
              navigationRevision={navigationRevision}
              activity={activity}
              cleaning={cleaning}
              onCleanupStart={() => {
                proxyPool.invalidate()
                dot.invalidate()
              }}
              onCleanupSuccess={() => {
                proxyPool.clear()
                dot.clear()
                setCredentialRevision((revision) => revision + 1)
              }}
              onCleanupFinish={() => {
                void proxyPool.refresh()
                void dot.refresh()
              }}
            />
            {settingsTab === 'mcp-hub' && (
              <div className="flex flex-col gap-5 animate-veil-in">
                <McpSettingsSection />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
