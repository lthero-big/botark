import { memo } from 'react'
import { CheckCircle2, Clock3, Globe, Lock, ShieldAlert, Users, WifiOff } from 'lucide-react'
import {
  buildBotRouteKey,
  type BotIdentityBadge,
  type BotRouteTuple,
  type RichInteractionState
} from '@shared/richMessage'
import { cn } from '@/lib/cn'

export interface BotIdentityHeaderProps {
  readonly route: BotRouteTuple
  readonly identity?: BotIdentityBadge
  readonly state?: RichInteractionState
  readonly viewport?: 'desktop' | 'mobile'
  readonly className?: string
}

function StatePill({ state }: { state: RichInteractionState }) {
  switch (state) {
    case 'responded':
      return (
        <span
          data-rich-state="responded"
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-online/12 px-2 py-0.5 text-[11px] font-medium text-status-online-ink"
        >
          <CheckCircle2 className="size-3" aria-hidden />
          已回复
        </span>
      )
    case 'offline_pending':
      return (
        <span
          data-rich-state="offline_pending"
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-attention/12 px-2 py-0.5 text-[11px] font-medium text-status-attention-ink"
        >
          <WifiOff className="size-3" aria-hidden />
          离线待发 · 可编辑/撤销
        </span>
      )
    case 'submitting':
      return (
        <span
          data-rich-state="submitting"
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-50 px-2 py-0.5 text-[11px] font-medium text-accent-600"
        >
          <Clock3 className="size-3" aria-hidden />
          回传中…
        </span>
      )
    case 'expired':
      return (
        <span
          data-rich-state="expired"
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-sunken px-2 py-0.5 text-[11px] font-medium text-ink-muted"
        >
          <Clock3 className="size-3" aria-hidden />
          已过期
        </span>
      )
    case 'disabled':
      return (
        <span
          data-rich-state="disabled"
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-sunken px-2 py-0.5 text-[11px] font-medium text-ink-muted"
        >
          <ShieldAlert className="size-3" aria-hidden />
          已禁用
        </span>
      )
    default:
      return null
  }
}

/**
 * AC-8A Disambiguation Header:
 * Always binds to the 4-tuple `(hubId, providerId, accountId, botId)` and explicitly
 * surfaces custom account alias, provider label, workspace collaboration mode
 * (`共享协作空间` vs `隔离账号`), and Hub tag so duplicate-name bots never confuse users.
 */
export const BotIdentityHeader = memo(function BotIdentityHeader({
  route,
  identity,
  state,
  viewport = 'desktop',
  className
}: BotIdentityHeaderProps) {
  const routeKey = buildBotRouteKey(route)
  const isMobile = viewport === 'mobile'

  return (
    <div
      data-bot-identity-header
      data-route-key={routeKey}
      className={cn(
        'flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11.5px]',
        isMobile ? 'leading-4' : 'leading-4',
        className
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="inline-flex items-center gap-1 rounded-md bg-sunken px-1.5 py-0.5 font-semibold text-ink">
          <Globe className="size-3 shrink-0 text-accent-600" aria-hidden />
          <span className="truncate max-w-[160px]">
            {identity?.botDisplayName ?? route.botId}
          </span>
        </span>

        {identity?.providerLabel && (
          <span className="rounded-md border border-line bg-main px-1.5 py-0.5 text-[10.5px] font-medium text-ink-secondary">
            {identity.providerLabel}
          </span>
        )}

        <span
          data-account-alias={identity?.accountAlias ?? route.accountId}
          className={cn(
            'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium',
            identity?.isDuplicateName
              ? 'border border-accent-200 bg-accent-50 text-accent-700'
              : 'bg-hover text-ink-secondary'
          )}
          title={`4-tuple route: ${routeKey}`}
        >
          <span>{identity?.accountAlias ?? route.accountId}</span>
          {identity?.accountHandle && (
            <span className="opacity-75">({identity.accountHandle})</span>
          )}
        </span>

        {identity?.workspaceMode && (
          <span
            data-workspace-mode={identity.workspaceMode}
            className={cn(
              'inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium',
              identity.workspaceMode === 'shared_workspace'
                ? 'bg-status-online/10 text-status-online-ink'
                : 'bg-status-attention/10 text-status-attention-ink'
            )}
          >
            {identity.workspaceMode === 'shared_workspace' ? (
              <>
                <Users className="size-2.5 shrink-0" aria-hidden />
                共享协作空间
              </>
            ) : (
              <>
                <Lock className="size-2.5 shrink-0" aria-hidden />
                隔离账号
              </>
            )}
          </span>
        )}

        {identity?.hubLabel && (
          <span
            data-hub-label={identity.hubLabel}
            className="rounded-md bg-sunken px-1.5 py-0.5 text-[10.5px] text-ink-muted"
          >
            Hub: {identity.hubLabel}
          </span>
        )}
      </div>

      {state && <StatePill state={state} />}
    </div>
  )
})
