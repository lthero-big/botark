import { useMemo, useState } from 'react'
import {
  AtSign,
  ChevronRight,
  Lock,
  MonitorOff,
  Send,
  ShieldCheck,
  Users,
  X
} from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { isElectron } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import {
  composeMinimalDelegationPayload,
  evaluateDelegationSafety,
  resolveDiscoverableFriends,
  type DiscoverableBotFriend
} from '@/lib/botFriendNetwork'
import { isKnownPlatformId, resolveExecutionBadge } from '@/lib/platformCapabilities'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'

export interface FriendDelegationBarProps {
  /** Source conversation id registered on the Hub (DM or Group). */
  readonly sourceConversationId: string
  /** Optional current DM bot's canonical 4-tuple key (used for self-loop guard). */
  readonly currentBotRouteKey?: string | null
  /** Optional quoted snippet from the current conversation (user explicitly opts in). */
  readonly quotedSnippet?: string | null
  /** Controlled target route key when triggered via Follow-Up. */
  readonly preselectedTargetKey?: string | null
  readonly onClearPreselected?: () => void
  /** Compact inline style for ChatArea DM composer integration. */
  readonly compact?: boolean
}

/**
 * Secondary, collapsed-by-default manual cross-Bot collaboration entry.
 *
 * Natural dialogue owns the primary viewport: no permanent friend chips or
 * delegation forms sit open above the composer. Users can open the friend
 * picker on demand when they want to manually target a specific Bot.
 */
export function FriendDelegationBar({
  sourceConversationId,
  currentBotRouteKey,
  quotedSnippet,
  preselectedTargetKey,
  onClearPreselected,
  compact = false
}: FriendDelegationBarProps) {
  const profile = useHubConnectionStore((s) => s.getActiveProfile())
  const session = useHubConnectionStore((s) => s.getActiveSession())
  const scoped = useHubConnectionStore((s) => s.getActiveScopedData())
  const createDelegation = useHubConnectionStore((s) => s.createDelegation)
  const openHubOpsDrawer = useUnifiedSurfaceStore((s) => s.openHubOpsDrawer)

  const [pickerOpen, setPickerOpen] = useState(false)
  const [friendQuery, setFriendQuery] = useState('')
  const [selectedTargetKey, setSelectedTargetKey] = useState<string | null>(null)
  const [instruction, setInstruction] = useState('')
  const [includeQuote, setIncludeQuote] = useState(false)
  const [busy, setBusy] = useState(false)
  const [guardError, setGuardError] = useState<string | null>(null)
  const [lastReceipt, setLastReceipt] = useState<{
    delegationId: string
    targetName: string
    status: string
    deduplicated?: boolean
  } | null>(null)

  const discovery = useMemo(() => {
    if (!session || !scoped) return null
    return resolveDiscoverableFriends({
      currentAccountId: session.accountId,
      policy: scoped.policy,
      bots: scoped.bots,
      workspaceContacts: scoped.workspaceContacts,
      currentBotRouteKey,
      query: friendQuery
    })
  }, [session, scoped, currentBotRouteKey, friendQuery])

  if (!profile?.hubId || !session || !scoped || !discovery) {
    return null
  }

  const activeTargetKey = preselectedTargetKey ?? selectedTargetKey
  const activeFriend: DiscoverableBotFriend | undefined = activeTargetKey
    ? discovery.friends.find((f) => f.routeKey === activeTargetKey)
    : undefined

  const delegatableFriends = discovery.friends.filter((f) => !f.isSelf && f.canDelegate)

  const clearSelection = () => {
    setSelectedTargetKey(null)
    setInstruction('')
    setIncludeQuote(false)
    setGuardError(null)
    onClearPreselected?.()
  }

  const handleSubmit = async () => {
    if (!activeFriend || busy) return
    setGuardError(null)

    const payloadText = composeMinimalDelegationPayload({
      instruction,
      quotedSnippet: includeQuote ? quotedSnippet : null
    })

    const safety = evaluateDelegationSafety({
      currentAccountId: session.accountId,
      policy: scoped.policy,
      sourceConversationId,
      sourceBotRouteKey: currentBotRouteKey,
      targetRoute: activeFriend.bot.route,
      instruction: payloadText,
      existingDelegations: scoped.delegations
    })

    if (!safety.allowed) {
      setGuardError(safety.message)
      return
    }

    setBusy(true)
    const res = await createDelegation({
      sourceConversationId,
      targetRoute: activeFriend.bot.route,
      instruction: payloadText,
      idempotencyKey: safety.idempotencyKey
    })
    setBusy(false)

    if (res.ok) {
      setLastReceipt({
        delegationId: res.delegation.delegationId,
        targetName: res.delegation.targetDisplayName,
        status: res.delegation.status,
        deduplicated: res.deduplicated
      })
      clearSelection()
      setPickerOpen(false)
    } else {
      setGuardError(res.error)
    }
  }

  return (
    <div
      className={cn(
        'relative',
        compact ? 'mx-auto mb-1.5 w-full max-w-[720px]' : 'mb-1.5'
      )}
      data-testid="friend-delegation-bar"
    >
      {/* Expandable Friend Picker (renders above trigger, keeping primary Send button fixed) */}
      {pickerOpen && (
        <div
          data-testid="friend-network-picker"
          className="mb-2 rounded-2xl border border-line bg-main p-3 shadow-float"
        >
          <div className="flex items-center justify-between gap-2 pb-2">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
              <Users className="size-3.5 text-ink-secondary" aria-hidden />
              <span>选择协作 Bot</span>
              <span className="text-[11px] font-normal text-ink-muted">
                {discovery.workspaceMode === 'shared_workspace'
                  ? `共享空间 · ${delegatableFriends.length}`
                  : '仅本账号'}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setPickerOpen(false)
                  openHubOpsDrawer('directory')
                }}
                className="text-[11px] font-medium text-ink-secondary hover:text-ink"
              >
                通讯录
              </button>
              <button
                type="button"
                aria-label="关闭协作选择"
                onClick={() => setPickerOpen(false)}
                className="grid size-6 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink"
              >
                <X className="size-3.5" aria-hidden />
              </button>
            </div>
          </div>

          <input
            type="search"
            value={friendQuery}
            onChange={(e) => setFriendQuery(e.target.value)}
            placeholder="搜索 Bot 或平台…"
            className="mb-2 h-8 w-full rounded-xl border border-line bg-canvas px-2.5 text-[12px] text-ink placeholder:text-ink-faint outline-none focus:border-accent-500"
          />

          {delegatableFriends.length === 0 ? (
            <p className="py-3 text-center text-[12px] text-ink-muted">
              {discovery.workspaceMode === 'isolated_account'
                ? '当前为隔离账号，跨账号 Bot 不可见。'
                : '暂无可协作的 Bot'}
            </p>
          ) : (
            <ul className="max-h-[180px] divide-y divide-line overflow-y-auto">
              {delegatableFriends.map((friend) => {
                const platformId: PlatformId = isKnownPlatformId(friend.bot.route.providerId)
                  ? friend.bot.route.providerId
                  : 'grok'
                const badge = resolveExecutionBadge({
                  platformId,
                  isElectron,
                  hubLocality: friend.bot.locality,
                  hubOnlineStatus: friend.bot.onlineStatus,
                  nodes: scoped.nodes
                })
                const isOffline = badge.kind === 'node_offline'
                return (
                  <li key={friend.routeKey}>
                    <button
                      type="button"
                      data-testid={`picker-friend-${friend.bot.route.accountId}-${friend.bot.route.botId}`}
                      title={friend.routeKey}
                      onClick={() => {
                        setSelectedTargetKey(friend.routeKey)
                        setPickerOpen(false)
                        setGuardError(null)
                      }}
                      className="press flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors hover:bg-hover"
                    >
                      <BotAvatar
                        emoji=""
                        seed={friend.routeKey}
                        platformId={platformId}
                        status={isOffline ? 'offline' : 'online'}
                        size="sm"
                        ringClassName="ring-main"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[12.5px] font-medium text-ink">
                            {friend.bot.displayName}
                          </span>
                          <span className="text-[11px] text-ink-muted">
                            {friend.bot.accountAlias} · {platformId}
                          </span>
                        </div>
                      </div>
                      {isOffline ? (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-error/10 px-2 py-0.5 text-[10px] font-medium text-status-error-ink">
                          <MonitorOff className="size-2.5" aria-hidden />
                          {badge.compactLabel}
                        </span>
                      ) : (
                        <span className="shrink-0 text-[11px] text-ink-muted">{badge.compactLabel}</span>
                      )}
                      <ChevronRight className="size-3.5 shrink-0 text-ink-faint" aria-hidden />
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}

      {/* On-Demand Manual Delegation Form (only visible when user explicitly chooses a target or follow-up) */}
      {activeFriend && (
        <div
          role="region"
          aria-label="定向协作"
          data-testid="controlled-delegation-form"
          className="mb-2 space-y-2 rounded-2xl border border-line-strong bg-main p-3 shadow-soft"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-[12.5px] font-semibold text-ink">
              咨询 @{activeFriend.bot.displayName}
              <span className="ml-1.5 font-normal text-ink-muted">
                {activeFriend.bot.accountAlias} · {activeFriend.bot.route.providerId}
              </span>
            </span>
            <button
              type="button"
              aria-label="取消协作"
              onClick={clearSelection}
              className="grid size-6 shrink-0 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </div>

          <textarea
            rows={2}
            value={instruction}
            onChange={(e) => {
              setInstruction(e.target.value)
              setGuardError(null)
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault()
                void handleSubmit()
              }
            }}
            placeholder="输入协作问题…"
            data-testid="delegation-instruction-input"
            className="w-full resize-none rounded-xl border border-line bg-canvas px-3 py-2 text-[12.5px] text-ink placeholder:text-ink-faint outline-none focus:border-accent-500"
          />

          {quotedSnippet && (
            <label className="flex items-center gap-2 text-[11.5px] text-ink-secondary">
              <input
                type="checkbox"
                checked={includeQuote}
                onChange={(e) => setIncludeQuote(e.target.checked)}
              />
              <span className="truncate">附带引用：「{quotedSnippet.slice(0, 60)}」</span>
            </label>
          )}

          {guardError && (
            <p role="alert" data-testid="delegation-guard-error" className="text-[11.5px] font-medium text-status-error-ink">
              {guardError}
            </p>
          )}

          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1 text-[11px] text-ink-muted">
              <ShieldCheck className="size-3 shrink-0" aria-hidden />
              <span className="truncate">仅发送此指令，不含完整私聊历史与凭据</span>
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button type="button" size="sm" variant="secondary" onClick={clearSelection}>
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={busy || !instruction.trim()}
                data-testid="submit-delegation-btn"
                onClick={() => void handleSubmit()}
              >
                <Send className="size-3" aria-hidden />
                {busy ? '发送中…' : '发送咨询'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Quiet secondary trigger row (no permanent friend chips cluttering main chat) */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            data-testid="toggle-friend-picker-btn"
            aria-expanded={pickerOpen}
            onClick={() => setPickerOpen((v) => !v)}
            className={cn(
              'press inline-flex h-6 items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium transition-colors',
              pickerOpen || activeFriend
                ? 'bg-active text-ink'
                : 'text-ink-muted hover:bg-hover hover:text-ink'
            )}
          >
            <AtSign className="size-3" aria-hidden />
            <span>手动协作</span>
            {delegatableFriends.length > 0 && (
              <span className="tabular-nums opacity-75">{delegatableFriends.length}</span>
            )}
          </button>

          {discovery.workspaceMode === 'isolated_account' && (
            <button
              type="button"
              data-testid="friend-bar-isolated-pill"
              onClick={() => openHubOpsDrawer('directory')}
              className="inline-flex items-center gap-1 rounded-full bg-status-attention/12 px-2 py-0.5 text-[10.5px] font-medium text-status-attention-ink hover:bg-status-attention/20"
            >
              <Lock className="size-2.5" aria-hidden />
              隔离账号
            </button>
          )}
        </div>

        {lastReceipt && !activeFriend && (
          <div className="flex items-center gap-1 text-[11px] text-ink-muted" data-testid="delegation-live-receipt">
            <span>
              {lastReceipt.deduplicated ? '已合并' : '已咨询'} {lastReceipt.targetName}
            </span>
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => setLastReceipt(null)}
              className="text-ink-faint hover:text-ink"
            >
              <X className="size-3" aria-hidden />
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
