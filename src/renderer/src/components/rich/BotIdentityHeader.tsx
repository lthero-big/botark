import { memo } from 'react'
import { CheckCircle2, Clock3, Globe, Lock, ShieldAlert, Users, WifiOff } from 'lucide-react'
import {
  buildBotRouteKey,
  type BotIdentityBadge,
  type BotRouteTuple,
  type RichInteractionState
} from '@shared/richMessage'
import { cn } from '@/lib/cn'
import { platformDisplayName } from '@/lib/conversationExport'
import { platformIcon } from '@/lib/platformIcons'
import { isKnownPlatformId } from '@/lib/platformCapabilities'

export type BotIdentityHeaderDensity = 'inspector' | 'chat_group' | 'chat_dm'

export interface BotIdentityHeaderProps {
  readonly route: BotRouteTuple
  readonly identity?: BotIdentityBadge
  readonly state?: RichInteractionState
  readonly viewport?: 'desktop' | 'mobile'
  readonly density?: BotIdentityHeaderDensity
  readonly className?: string
}

export function formatSafeGroupDisambiguationTag(alias: string | undefined): string | undefined {
  const clean = alias?.trim()
  if (!clean) return undefined
  const looksInternalId =
    /^(?:usr|user|acc|acct|tenant|dev|bot|hub)[_-][a-z0-9_-]{4,}$/i.test(clean) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clean) ||
    /^[0-9a-f]{20,}$/i.test(clean)
  if (!looksInternalId) return clean
  const tail = clean.slice(-4)
  return `账号 ···${tail}`
}

export function formatBotIdentityTooltip(route: BotRouteTuple, identity?: BotIdentityBadge): string {
  const parts: string[] = []
  if (identity?.botDisplayName) parts.push(identity.botDisplayName)
  if (identity?.providerLabel) parts.push(identity.providerLabel)
  if (identity?.accountAlias) parts.push(identity.accountAlias)
  if (identity?.workspaceMode) {
    parts.push(identity.workspaceMode === 'shared_workspace' ? '共享协作空间' : '隔离账号')
  }
  if (identity?.hubLabel) parts.push(`Hub: ${identity.hubLabel}`)
  parts.push(buildBotRouteKey(route))
  return parts.join(' · ')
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
 * - `inspector` (default): full 4-tuple governance metadata for Bot/Conversation Inspector & directory cards.
 * - `chat_group`: restrained speaker name + optional tiny platform icon + duplicate-only short alias tag.
 * - `chat_dm`: zero internal ID / provider slug / workspace mode / Hub URL clutter; only renders active StatePill when needed.
 */
export const BotIdentityHeader = memo(function BotIdentityHeader({
  route,
  identity,
  state,
  viewport = 'desktop',
  density = 'inspector',
  className
}: BotIdentityHeaderProps) {
  const routeKey = buildBotRouteKey(route)
  const isMobile = viewport === 'mobile'
  const tooltip = formatBotIdentityTooltip(route, identity)
  const platformId = isKnownPlatformId(route.providerId) ? route.providerId : undefined
  const iconSrc = platformId ? platformIcon(platformId) : undefined

  if (density === 'chat_dm') {
    const hasPill = Boolean(state && state !== 'active')
    if (!hasPill) return null
    return (
      <div
        data-bot-identity-header
        data-identity-density="chat_dm"
        data-route-key={routeKey}
        title={tooltip}
        className={cn('flex items-center justify-end gap-2 text-[11.5px]', className)}
      >
        {state && <StatePill state={state} />}
      </div>
    )
  }

  if (density === 'chat_group') {
    const safeDisambigTag = identity?.isDuplicateName
      ? formatSafeGroupDisambiguationTag(identity.accountAlias)
      : undefined
    return (
      <div
        data-bot-identity-header
        data-identity-density="chat_group"
        data-route-key={routeKey}
        title={tooltip}
        className={cn('flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11.5px] leading-4', className)}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="truncate max-w-[180px] font-semibold text-ink">
            {identity?.botDisplayName ?? route.botId}
          </span>
          {iconSrc && (
            <img
              src={iconSrc}
              alt=""
              title={platformId ? platformDisplayName(platformId) : undefined}
              data-testid="longdoc-platform-icon"
              className="size-3.5 shrink-0 rounded-sm object-contain opacity-80"
            />
          )}
          {safeDisambigTag && (
            <span
              data-account-alias={identity?.accountAlias}
              data-testid="longdoc-disambiguation-tag"
              className="rounded-full bg-sunken px-1.5 py-0.2 text-[10px] font-medium text-ink-secondary"
            >
              {safeDisambigTag}
            </span>
          )}
        </div>
        {state && <StatePill state={state} />}
      </div>
    )
  }

  return (
    <div
      data-bot-identity-header
      data-identity-density="inspector"
      data-route-key={routeKey}
      title={tooltip}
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
