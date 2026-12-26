import { useMemo } from 'react'
import { Lock } from 'lucide-react'
import { cn } from '@/lib/cn'
import { resolveDiscoverableFriends } from '@/lib/botFriendNetwork'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'

export interface FriendDelegationBarProps {
  /** Source conversation id registered on the Hub (DM or Group). */
  readonly sourceConversationId: string
  /** Optional current DM bot's canonical 4-tuple key (used for self-loop guard). */
  readonly currentBotRouteKey?: string | null
  /** Optional quoted snippet from the current conversation. */
  readonly quotedSnippet?: string | null
  /** Deprecated controlled prop kept for caller compatibility (manual delegation UI removed). */
  readonly preselectedTargetKey?: string | null
  readonly onClearPreselected?: () => void
  /** Compact inline style for ChatArea DM composer integration. */
  readonly compact?: boolean
}

/**
 * Relationship-driven autonomous friend DM discipline:
 * - In `shared_workspace` mode, authorized bots already know each other by default and
 *   respond to natural language or `@Bot` directly inside the main chat — NO manual
 *   delegation trigger bar, friend picker, or manual delegation form is rendered.
 * - In `isolated_account` mode, renders only a single quiet exception pill linking to
 *   the unified relationship & isolation settings entry.
 */
export function FriendDelegationBar({
  currentBotRouteKey,
  compact = false
}: FriendDelegationBarProps) {
  const profile = useHubConnectionStore((s) => s.getActiveProfile())
  const session = useHubConnectionStore((s) => s.getActiveSession())
  const scoped = useHubConnectionStore((s) => s.getActiveScopedData())
  const openHubOpsDrawer = useUnifiedSurfaceStore((s) => s.openHubOpsDrawer)

  const discovery = useMemo(() => {
    if (!session || !scoped) return null
    return resolveDiscoverableFriends({
      currentAccountId: session.accountId,
      policy: scoped.policy,
      bots: scoped.bots,
      workspaceContacts: scoped.workspaceContacts,
      currentBotRouteKey
    })
  }, [session, scoped, currentBotRouteKey])

  if (!profile?.hubId || !session || !scoped || !discovery) {
    return null
  }

  if (discovery.workspaceMode !== 'isolated_account') {
    return null
  }

  return (
    <div
      className={cn(
        'flex items-center',
        compact ? 'mx-auto mb-1.5 w-full max-w-[720px]' : 'mb-1.5'
      )}
      data-testid="friend-delegation-bar"
    >
      <button
        type="button"
        data-testid="friend-bar-isolated-pill"
        onClick={() => openHubOpsDrawer('directory')}
        className="press inline-flex items-center gap-1 rounded-full bg-status-attention/12 px-2.5 py-0.5 text-[11px] font-medium text-status-attention-ink hover:bg-status-attention/20"
      >
        <Lock className="size-3 shrink-0" aria-hidden />
        <span>隔离账号 · 跨号好友不可见</span>
      </button>
    </div>
  )
}
