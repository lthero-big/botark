import { useMemo, useState } from 'react'
import {
  AtSign,
  CheckCircle2,
  Lock,
  MonitorOff,
  Send,
  ShieldCheck,
  Sparkles,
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
  /** Controlled target route key when triggered via Follow-Up from a DelegationTraceCard. */
  readonly preselectedTargetKey?: string | null
  readonly onClearPreselected?: () => void
  /** Compact inline style for ChatArea DM composer integration. */
  readonly compact?: boolean
}

/**
 * Real Discoverable Bot Friend Network & Controlled Cross-Bot Delegation bar.
 *
 * Wired directly to Hub `/workspace/contacts` + `/directory/bots` + `/delegations`:
 * - Works in ANY DM or Group chat (no need to create a public group first).
 * - Shows only authorized discoverable friends (strictly hides cross-account bots in `isolated_account`).
 * - Enforces self-loop, max-depth, duplicate, and secret-leak guards before calling real `POST /api/hub/v1/delegations`.
 * - Sends ONLY minimal explicit context (never full DM history or credentials).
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
    deliveryStatus?: string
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
        targetName: `${res.delegation.targetDisplayName} · ${res.delegation.targetAccountAlias}`,
        status: res.delegation.status,
        deliveryStatus: res.routingReceipt?.deliveryStatus,
        deduplicated: res.deduplicated
      })
      clearSelection()
      setPickerOpen(false)
    } else {
      setGuardError(res.error)
    }
  }

  return (
    <div className={cn('space-y-1.5', compact ? 'mx-auto mb-2 w-full max-w-[720px]' : 'mb-2')} data-testid="friend-delegation-bar">
      {/* Compact Friend Discovery Strip */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          data-testid="toggle-friend-picker-btn"
          onClick={() => setPickerOpen((v) => !v)}
          className={cn(
            'press inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors',
            pickerOpen || activeFriend
              ? 'border-accent-500 bg-accent-50 text-accent-700'
              : 'border-line bg-main text-ink-secondary hover:bg-hover hover:text-ink'
          )}
        >
          <AtSign className="size-3" aria-hidden />
          呼叫协作好友
          <span className="rounded-full bg-sunken px-1.5 text-[10px] tabular-nums text-ink-muted">
            {delegatableFriends.length}
          </span>
        </button>

        {/* Quick 1-click friend chips right inside DM/Group */}
        {delegatableFriends.slice(0, 4).map((friend) => {
          const selected = activeFriend?.routeKey === friend.routeKey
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
          return (
            <button
              key={friend.routeKey}
              type="button"
              data-testid={`quick-friend-chip-${friend.bot.route.accountId}-${friend.bot.route.botId}`}
              onClick={() => {
                setSelectedTargetKey(selected ? null : friend.routeKey)
                setGuardError(null)
                if (selected) onClearPreselected?.()
              }}
              className={cn(
                'press inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors',
                selected
                  ? 'border-ink bg-ink text-main'
                  : 'border-line bg-main text-ink-secondary hover:bg-hover hover:text-ink'
              )}
              title={`${friend.bot.displayName} · ${friend.bot.accountAlias} (${friend.relationshipLabel} · ${badge.label})`}
            >
              <span className={cn('size-1.5 rounded-full', badge.dotClass)} aria-hidden />
              <span>@{friend.bot.displayName}</span>
              {(friend.isDuplicateName || friend.relationship !== 'same_account') && (
                <span className="opacity-75">· {friend.bot.accountAlias}</span>
              )}
            </button>
          )
        })}

        {discovery.workspaceMode === 'isolated_account' && (
          <button
            type="button"
            data-testid="friend-bar-isolated-pill"
            onClick={() => openHubOpsDrawer('directory')}
            className="inline-flex items-center gap-1 rounded-full bg-status-attention/12 px-2 py-0.5 text-[10.5px] font-medium text-status-attention-ink hover:bg-status-attention/20"
          >
            <Lock className="size-2.5" aria-hidden />
            隔离账号模式（跨账号好友不可见）
          </button>
        )}

        {lastReceipt && !activeFriend && (
          <span
            data-testid="delegation-live-receipt"
            className="inline-flex items-center gap-1 rounded-full bg-status-online/10 px-2.5 py-0.5 text-[10.5px] font-medium text-status-online-ink"
          >
            <CheckCircle2 className="size-3" aria-hidden />
            {lastReceipt.deduplicated ? '幂等回执' : '已委派'} {lastReceipt.targetName} ·{' '}
            {lastReceipt.status === 'completed' ? '结果已回流' : '离线排队中'}
          </span>
        )}
      </div>

      {/* Expandable Discoverable Friend Picker Popover */}
      {pickerOpen && (
        <div
          data-testid="friend-network-picker"
          className="rounded-2xl border border-line bg-main p-3 shadow-float"
        >
          <div className="flex items-center justify-between gap-2 pb-2">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-ink">
              <Users className="size-3.5 text-accent-600" aria-hidden />
              <span>可发现 Bot 好友网络</span>
              <span className="rounded-full bg-sunken px-1.5 py-0.2 text-[10px] font-normal text-ink-muted">
                {discovery.workspaceMode === 'shared_workspace'
                  ? `共享空间互为好友 · ${discovery.activeGrantCount} 条授权`
                  : '仅本账号可见（隔离边界）'}
              </span>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => openHubOpsDrawer('directory')}
                className="text-[11px] font-medium text-accent-600 hover:underline"
              >
                管理通讯录
              </button>
              <button
                type="button"
                aria-label="关闭好友列表"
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
            placeholder="按名称、账号别名、平台或能力标签搜索好友…"
            className="mb-2 h-8 w-full rounded-xl border border-line bg-canvas px-2.5 text-[12px] text-ink placeholder:text-ink-faint outline-none focus:border-accent-500"
          />

          {delegatableFriends.length === 0 ? (
            <p className="py-3 text-center text-[12px] text-ink-muted">
              {discovery.workspaceMode === 'isolated_account'
                ? '当前为隔离账号模式，跨账号 Bot 严格不可见。如需跨 Bot 协同，请在通讯录加入共享协作空间。'
                : '暂无匹配的可委派 Bot 好友。'}
            </p>
          ) : (
            <ul className="max-h-[180px] space-y-1 overflow-y-auto">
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
                return (
                  <li key={friend.routeKey}>
                    <button
                      type="button"
                      data-testid={`picker-friend-${friend.bot.route.accountId}-${friend.bot.route.botId}`}
                      onClick={() => {
                        setSelectedTargetKey(friend.routeKey)
                        setPickerOpen(false)
                        setGuardError(null)
                      }}
                      className="press flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-left hover:bg-hover"
                    >
                      <BotAvatar
                        emoji=""
                        seed={friend.routeKey}
                        platformId={platformId}
                        status={badge.kind === 'node_offline' ? 'offline' : 'online'}
                        size="sm"
                        ringClassName="ring-main"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[12.5px] font-semibold text-ink">
                            {friend.bot.displayName}
                          </span>
                          <span className="rounded bg-sunken px-1.5 py-0.2 text-[10px] text-ink-secondary">
                            {friend.bot.accountAlias} · {platformId}
                          </span>
                          <span className="rounded-full bg-accent-50 px-1.5 py-0.2 text-[10px] text-accent-700">
                            {friend.relationshipLabel}
                          </span>
                        </div>
                        <p className="truncate font-mono text-[10px] text-ink-faint">{friend.routeKey}</p>
                      </div>
                      <span
                        className={cn(
                          'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium',
                          badge.toneClass
                        )}
                      >
                        {badge.kind === 'node_offline' ? (
                          <MonitorOff className="size-2.5" aria-hidden />
                        ) : (
                          <CheckCircle2 className="size-2.5" aria-hidden />
                        )}
                        {badge.compactLabel}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}

      {/* Controlled Cross-Bot Delegation Composer Card (div, never nested <form>) */}
      {activeFriend && (
        <div
          role="region"
          aria-label="受控跨 Bot 委派表单"
          data-testid="controlled-delegation-form"
          className="space-y-2 rounded-2xl border border-accent-300/70 bg-accent-50/40 p-3 shadow-soft"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5 text-[12px]">
              <Sparkles className="size-3.5 shrink-0 text-accent-600" aria-hidden />
              <span className="font-semibold text-ink">
                向 @{activeFriend.bot.displayName}（{activeFriend.bot.accountAlias} · {activeFriend.bot.route.providerId}）发起跨 Bot 协作
              </span>
              <span className="rounded-full bg-main px-1.5 py-0.2 text-[10px] text-ink-secondary ring-1 ring-line">
                {activeFriend.relationshipLabel}
              </span>
            </div>
            <button
              type="button"
              aria-label="取消跨 Bot 协作"
              onClick={clearSelection}
              className="grid size-6 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </div>

          <p className="flex items-center gap-1.5 text-[11px] text-ink-secondary">
            <ShieldCheck className="size-3.5 shrink-0 text-status-online-ink" aria-hidden />
            <span>
              最小上下文边界：仅向目标隔离会话发送下方协作指令，不附带全量私聊历史与账号凭据；结果将带来源回流原会话。
            </span>
          </p>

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
            placeholder={`例如：请帮我独立核查该方案的风险点并给出可执行建议…`}
            data-testid="delegation-instruction-input"
            className="w-full resize-none rounded-xl border border-line bg-main px-3 py-2 text-[12.5px] text-ink placeholder:text-ink-faint outline-none focus:border-accent-500"
          />

          {quotedSnippet && (
            <label className="flex items-center gap-2 text-[11.5px] text-ink-secondary">
              <input
                type="checkbox"
                checked={includeQuote}
                onChange={(e) => setIncludeQuote(e.target.checked)}
              />
              <span className="truncate">
                附带当前单条引用片段（≤240字）：「{quotedSnippet.slice(0, 60)}」
              </span>
            </label>
          )}

          {guardError && (
            <p role="alert" data-testid="delegation-guard-error" className="text-[11.5px] font-medium text-status-error-ink">
              {guardError}
            </p>
          )}

          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-mono text-[10px] text-ink-muted" title={activeFriend.routeKey}>
              路由：{activeFriend.routeKey}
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
                {busy ? '发送委派中…' : '发起受控委派'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
