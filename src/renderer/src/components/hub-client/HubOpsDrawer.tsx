import { compatibleMembers } from '@/lib/workspaceDirectory'
import { summarizeHubBotAvailability } from '@/lib/botRouteMapping'
import { UnifiedBotPicker, type UnifiedBotPickerOption } from '@/components/unified-bot/UnifiedBotPicker'
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Server, Shield, ShieldCheck, Users, X } from 'lucide-react'
import type { BotRouteTuple, ConversationKind } from '@shared/hub/types'
import { buildBotRouteKey } from '@shared/richMessage'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { isAdminRole } from '@/services/hubAdminClient'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { AdminGovernancePanel } from './admin'
import { AccountAuthMethodsPanel } from './auth'
import { LunaGovernanceInspector } from './LunaGovernanceInspector'
import { ServerConnectionPanel } from './ServerConnectionPanel'

/**
 * On-demand modal drawer for low-frequency global Hub operations:
 * - Server connection, multi-Hub switching, device & security management
 * - 4-tuple Bot Directory & shared_workspace / isolated_account delegation
 *
 * Replaces permanent stacking in the right-side inspector so the right pane
 * stays a clean, collapsible context inspector (per-Bot InfoPanel or Group details).
 */
export function HubOpsDrawer() {
  const activeTab = useUnifiedSurfaceStore((s) => s.hubOpsDrawer)
  const openHubOpsDrawer = useUnifiedSurfaceStore((s) => s.openHubOpsDrawer)
  const closeHubOpsDrawer = useUnifiedSurfaceStore((s) => s.closeHubOpsDrawer)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const activeProfile = useHubConnectionStore((s) => s.getActiveProfile())
  const activeSession = useHubConnectionStore((s) => s.getActiveSession())
  const activeScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const [adminViewActive, setAdminViewActive] = useState(false)

  if (!activeTab) return null

  const passwordChangePending = Boolean(
    activeSession?.mustChangePassword || activeSession?.user?.mustChangePassword
  )
  const hasConnectedSession = Boolean(
    activeProfile?.hubId && activeSession && activeScope && !passwordChangePending
  )
  const currentUser = activeScope?.authMe?.user ?? activeSession?.user ?? null
  const canViewAdmin = hasConnectedSession && isAdminRole(currentUser?.role)
  const showAdminPanel = canViewAdmin && adminViewActive
  const activeAuthParams =
    activeProfile && activeSession && !passwordChangePending
      ? {
          endpointUrl: activeProfile.endpointUrl,
          accessToken: activeSession.accessToken,
          clockOffsetMs: activeProfile.clockOffsetMs,
          hubId: activeProfile.hubId ?? undefined,
          accountId: activeSession.accountId
        }
      : null

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={activeTab === 'directory' ? 'Bot 好友通讯录与跨 Bot 委派' : '连接服务器与设备安全'}
      data-testid="hub-ops-drawer"
      data-drawer-tab={activeTab}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 sm:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeHubOpsDrawer()
      }}
    >
      <div className="flex max-h-[90vh] w-full max-w-[840px] flex-col overflow-hidden rounded-3xl border border-line bg-canvas shadow-dialog">
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-main px-5 py-3.5">
          <div className="flex items-center gap-2">
            <div className="inline-flex rounded-xl border border-line bg-canvas p-0.5" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'server' && !showAdminPanel}
                data-testid="hub-ops-tab-server"
                onClick={() => {
                  setAdminViewActive(false)
                  openHubOpsDrawer('server')
                }}
                className={cn(
                  'press inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[12.5px] font-medium transition-colors',
                  activeTab === 'server' && !showAdminPanel
                    ? 'bg-ink text-main'
                    : 'text-ink-secondary hover:bg-hover hover:text-ink'
                )}
              >
                <Server className="size-3.5" aria-hidden />
                连接服务器与安全
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'directory' && !showAdminPanel}
                data-testid="hub-ops-tab-directory"
                onClick={() => {
                  setAdminViewActive(false)
                  openHubOpsDrawer('directory')
                }}
                className={cn(
                  'press inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[12.5px] font-medium transition-colors',
                  activeTab === 'directory' && !showAdminPanel
                    ? 'bg-ink text-main'
                    : 'text-ink-secondary hover:bg-hover hover:text-ink'
                )}
              >
                <Users className="size-3.5" aria-hidden />
                Bot 通讯录与委派
                {hasConnectedSession && activeScope && (
                  <span className="rounded-full bg-white/15 px-1.5 text-[10.5px] tabular-nums">
                    {activeScope.bots.length}
                  </span>
                )}
              </button>
              {canViewAdmin && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={showAdminPanel}
                  data-testid="hub-ops-tab-admin"
                  onClick={() => setAdminViewActive(true)}
                  className={cn(
                    'press inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[12.5px] font-medium transition-colors',
                    showAdminPanel
                      ? 'bg-ink text-main'
                      : 'text-ink-secondary hover:bg-hover hover:text-ink'
                  )}
                >
                  <Shield className="size-3.5" aria-hidden />
                  管理员治理
                </button>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                closeHubOpsDrawer()
                setSettingsOpen(
                  true,
                  activeTab === 'directory' || showAdminPanel
                    ? 'directory-collab'
                    : 'server-connection'
                )
              }}
            >
              <ShieldCheck className="size-3.5" aria-hidden />
              在设置页中打开
            </Button>
            <button
              type="button"
              aria-label="关闭弹窗"
              data-testid="close-hub-ops-drawer-btn"
              onClick={closeHubOpsDrawer}
              className="press-icon grid size-8 place-items-center rounded-full border border-line text-ink-secondary hover:bg-hover hover:text-ink"
            >
              <X className="size-4" aria-hidden />
            </button>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
          {showAdminPanel && activeAuthParams ? (
            <AdminGovernancePanel currentUser={currentUser} auth={activeAuthParams} />
          ) : activeTab === 'server' ? (
            <div className="space-y-5">
              <ServerConnectionPanel onConnected={() => closeHubOpsDrawer()} />
              {hasConnectedSession && activeAuthParams && (
                <AccountAuthMethodsPanel auth={activeAuthParams} />
              )}
              {hasConnectedSession && (
                <div className="overflow-hidden rounded-2xl border border-line bg-canvas">
                  <LunaGovernanceInspector
                    activeTab="security"
                    hideHeaderTabs
                    onTabChange={(next) => openHubOpsDrawer(next === 'contacts' ? 'directory' : 'server')}
                    onOpenServerManager={() => openHubOpsDrawer('server')}
                    viewport="desktop"
                  />
                </div>
              )}
            </div>
          ) : hasConnectedSession ? (
            <div className="overflow-hidden rounded-2xl border border-line bg-canvas">
              <LunaGovernanceInspector
                activeTab="contacts"
                hideHeaderTabs
                onTabChange={(next) => openHubOpsDrawer(next === 'contacts' ? 'directory' : 'server')}
                onOpenServerManager={() => openHubOpsDrawer('server')}
                viewport="desktop"
              />
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-line bg-main px-6 py-10 text-center">
              <Users className="size-7 text-ink-faint" aria-hidden />
              <h3 className="text-[14px] font-semibold text-ink">连接服务器后查看授权 Bot 通讯录</h3>
              <Button size="sm" onClick={() => openHubOpsDrawer('server')}>
                <Server className="size-3.5" aria-hidden />
                连接服务器
              </Button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export function HubNewConversationDialog() {
  const open = useUnifiedSurfaceStore((s) => s.newHubConversationOpen)
  const setOpen = useUnifiedSurfaceStore((s) => s.setNewHubConversationOpen)
  const setActiveSurface = useUnifiedSurfaceStore((s) => s.setActiveSurface)
  const activeScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const createConversation = useHubConnectionStore((s) => s.createConversation)
  const openDirectDm = useHubConnectionStore((s) => s.openDirectDm)

  const [kind, setKind] = useState<ConversationKind>('group')
  const [title, setTitle] = useState('')
  const [selectedRoutes, setSelectedRoutes] = useState<BotRouteTuple[]>([])
  const [groupMode, setGroupMode] = useState<'auto' | 'manual'>('auto')
  const [maxTurns, setMaxTurns] = useState(8)
  const [busy, setBusy] = useState(false)

  const connected = useHubConnectionStore(s => s.wsStatus === 'connected' && s.getActiveProfile()?.connectionState === 'connected')
  const initialMemberKey = useUnifiedSurfaceStore(s => s.initialMemberKey)
  useEffect(() => {
    if (!open) return
    const initial = useHubConnectionStore.getState().getActiveScopedData()?.bots.find(b => b.routeKey === initialMemberKey)
    setSelectedRoutes(initial ? [initial.route] : [])
    setKind('group')
  }, [open, initialMemberKey])
  useEffect(() => {
    setSelectedRoutes(prev => prev.filter(r => activeScope?.bots.some(b => b.routeKey === buildBotRouteKey(r))))
  }, [activeScope?.bots])

  const pickerOptions = useMemo<UnifiedBotPickerOption[]>(() => {
    if (!activeScope) return []
    const selectedBots = activeScope.bots.filter((b) =>
      selectedRoutes.some((r) => buildBotRouteKey(r) === b.routeKey)
    )
    return activeScope.bots.map((bot) => {
      const compatible =
        kind === 'dm' || compatibleMembers([bot, ...selectedBots], activeScope.accountId)
      const summary = summarizeHubBotAvailability(
        bot,
        activeScope.nodes,
        connected,
        kind === 'dm' ? 'direct_dm' : 'group_or_collab'
      )
      const selectable = compatible && summary.selectable
      const disabledReason = !compatible
        ? '跨账号群聊不能包含仅本人本机 Bot'
        : summary.shortReason
      return {
        id: bot.routeKey,
        routeKey: bot.routeKey,
        displayName: bot.displayName,
        platformId: bot.providerId as import('@adapters/types').PlatformId,
        shortAlias: bot.accountAlias || undefined,
        selectable,
        disabledReason,
        exceptionTone: !compatible ? 'warning' : summary.exceptionTone
      }
    })
  }, [activeScope, selectedRoutes, kind, connected])

  if (!open || !activeScope) return null

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy || !selectedRoutes.length) return
    if (kind === 'group' && !title.trim()) return
    setBusy(true)
    const res =
      kind === 'dm'
        ? await openDirectDm({
            targetRoute: selectedRoutes[0]!,
            title: title.trim() || undefined
          })
        : await createConversation({
            kind,
            title: title.trim(),
            botRoutes: selectedRoutes,
            groupMode,
            maxTurns
          })
    setBusy(false)
    if (res.ok) {
      setTitle('')
      setSelectedRoutes([])
      setOpen(false)
      useBotStore.setState({ settingsOpen: false, canvasOpen: false, liveRunsOpen: false })
      setActiveSurface('hub-conversation')
    }
  }

  const selectedRouteKeys = selectedRoutes.map((r) => buildBotRouteKey(r))

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="新建私聊或群聊"
      data-testid="new-conversation-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3"
      onClick={(e) => {
        if (e.target === e.currentTarget) setOpen(false)
      }}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex max-h-[90vh] w-full max-w-[480px] flex-col overflow-hidden rounded-3xl border border-line bg-main shadow-dialog"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-line px-5 py-3.5">
          <h2 className="text-[15px] font-semibold text-ink">
            {kind === 'group' ? '新建群聊' : '发起直聊'}
          </h2>
          <button
            type="button"
            aria-label="关闭新建会话弹窗"
            onClick={() => setOpen(false)}
            className="grid size-8 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div className="grid grid-cols-2 gap-2">
            {(['dm', 'group'] as const).map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => {
                  setKind(item)
                  setSelectedRoutes(initialMemberKey ? selectedRoutes.slice(0, 1) : [])
                }}
                className={cn(
                  'press min-h-[38px] rounded-xl border text-[12.5px] font-medium',
                  kind === item
                    ? 'border-ink bg-ink text-main'
                    : 'border-line bg-canvas text-ink-secondary hover:bg-hover'
                )}
              >
                {item === 'dm' ? '直接私聊' : '多 Bot 群聊'}
              </button>
            ))}
          </div>

          {kind === 'group' && (
            <label className="block space-y-1">
              <span className="text-[12px] font-medium text-ink-secondary">群聊名称</span>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如：发布前架构复核群"
                className="h-10 w-full rounded-xl border border-line bg-canvas px-3 text-[13px] text-ink focus:border-accent-500"
              />
            </label>
          )}

          <div className="space-y-1.5">
            <span className="text-[12px] font-medium text-ink-secondary">选择参与 Bot</span>
            <UnifiedBotPicker
              testId="new-conv-unified-picker"
              options={pickerOptions}
              mode={kind === 'dm' ? 'single' : 'multi'}
              selectedIds={selectedRouteKeys}
              maxSelected={kind === 'group' ? 6 : 1}
              maxHeightClass="max-h-[240px]"
              onChange={(nextKeys) => {
                const next = nextKeys
                  .map((k) => activeScope.bots.find((b) => b.routeKey === k)?.route)
                  .filter((r): r is BotRouteTuple => Boolean(r))
                setSelectedRoutes(next)
              }}
            />
          </div>

          {kind === 'group' && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-canvas px-3 py-2 text-[12px]">
              <div className="flex items-center gap-1.5">
                {(['auto', 'manual'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setGroupMode(m)}
                    className={cn(
                      'rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition-colors',
                      groupMode === m
                        ? 'bg-ink text-main'
                        : 'text-ink-secondary hover:bg-hover hover:text-ink'
                    )}
                  >
                    {m === 'auto' ? '自主接力' : '手动 @'}
                  </button>
                ))}
              </div>
              <label className="flex items-center gap-1.5 text-ink-secondary">
                <span>轮次上限</span>
                <input
                  type="number"
                  min={1}
                  max={24}
                  value={maxTurns}
                  onChange={(e) => setMaxTurns(Math.max(1, Math.min(24, Number(e.target.value) || 8)))}
                  className="h-7 w-14 rounded-lg border border-line bg-main px-2 text-center text-[12px] text-ink"
                />
              </label>
            </div>
          )}
        </div>

        {/* Sticky bottom bar (`unslop-ui` #7 & #9: summary + primary CTA anchored together) */}
        <div
          data-testid="new-conv-sticky-bar"
          className="sticky bottom-0 flex shrink-0 items-center justify-between gap-3 border-t border-line bg-main/95 px-5 py-3 backdrop-blur"
        >
          <span className="text-[12px] text-ink-secondary tabular-nums">
            已选 {selectedRoutes.length} {kind === 'group' ? '/ 6 位' : '位'}
          </span>
          <div className="flex items-center gap-2">
            <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
              取消
            </Button>
            <Button
              type="submit"
              disabled={busy || !selectedRoutes.length || (kind === 'group' && !title.trim())}
            >
              {busy ? '处理中…' : kind === 'dm' ? '打开私聊' : '创建群聊'}
            </Button>
          </div>
        </div>
      </form>
    </div>
  )
}
