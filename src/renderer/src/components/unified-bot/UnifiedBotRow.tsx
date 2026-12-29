import type { ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import { BotAvatar } from '@/components/ui/Avatar'
import { cn } from '@/lib/cn'
import { getHubBotAppearance, useHubBotAppearanceVersion } from '@/lib/hubBotAppearance'
import { platformIcon } from '@/lib/platformIcons'
import { useHubConnectionStore } from '@/store/hubConnectionStore'

export interface UnifiedBotRowProps {
  readonly id: string
  readonly displayName: string
  readonly platformId: PlatformId
  readonly seed: string
  /** Rendered ONLY when duplicate names exist in the current list (`unslop-ui` / RHEA-768 P1-5). */
  readonly shortAlias?: string
  readonly showAlias?: boolean
  readonly aliasTestId?: string
  /** Rendered ONLY for abnormal/unavailable states (`unslop-ui` #6). Normal online/private rows carry NO colored badge. */
  readonly exceptionReason?: string
  readonly exceptionTone?: 'warning' | 'error' | 'muted'
  readonly selected?: boolean
  readonly disabled?: boolean
  /** Optional subtle visual indicator for platform icon next to name. */
  readonly showPlatformIcon?: boolean
  /** Optional trailing chevron (`unslop-ui` #8: full row clickable, no standalone "View" button). */
  readonly showChevron?: boolean
  /** Optional trailing slot (e.g. compact `⋯` menu trigger or multi-select check circle). */
  readonly trailing?: ReactNode
  readonly onClick?: () => void
  readonly testId?: string
  readonly routeKey?: string
  readonly role?: 'button' | 'option' | 'checkbox' | 'listitem'
  readonly ariaSelected?: boolean
  readonly ariaChecked?: boolean
  readonly className?: string
}

/**
 * Shared Bot row primitive (`Web + Desktop`, `unslop-ui` compliant):
 * - #1 No decorative colored left border
 * - #2 No redundant helper sentences
 * - #6 Colored badges ONLY for exceptions (normal healthy states have no badge)
 * - #8 Full row is the clickable hit target
 */
export function UnifiedBotRow({
  displayName,
  platformId,
  seed,
  shortAlias,
  showAlias = false,
  aliasTestId,
  exceptionReason,
  exceptionTone = 'muted',
  selected = false,
  disabled = false,
  showPlatformIcon = true,
  showChevron = false,
  trailing,
  onClick,
  testId,
  routeKey,
  role = 'button',
  ariaSelected,
  ariaChecked,
  className
}: UnifiedBotRowProps) {
  useHubBotAppearanceVersion()
  const scopeKey = useHubConnectionStore((s) => s.getActiveScopeKey())
  const appearance = getHubBotAppearance(scopeKey, routeKey)
  const iconSrc = showPlatformIcon ? platformIcon(platformId) : undefined
  const isInteractive = Boolean(onClick) && !disabled
  const avatarStatus =
    exceptionTone === 'error'
      ? 'error'
      : exceptionReason
        ? 'offline'
        : 'online'

  return (
    <div
      data-testid={testId}
      data-route-key={routeKey}
      role={role}
      aria-selected={ariaSelected}
      aria-checked={ariaChecked}
      aria-disabled={disabled || undefined}
      tabIndex={isInteractive ? 0 : -1}
      onClick={() => {
        if (isInteractive) onClick?.()
      }}
      onKeyDown={(e) => {
        // Keys pressed in the trailing menu belong to the menu.
        if (!isInteractive || e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onClick?.()
        }
      }}
      className={cn(
        'group flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors outline-none select-none',
        'focus-visible:ring-2 focus-visible:ring-accent-500/60',
        selected
          ? 'bg-active text-ink'
          : isInteractive
            ? 'cursor-pointer hover:bg-hover/70 text-ink'
            : 'text-ink',
        disabled && 'cursor-not-allowed opacity-60',
        className
      )}
    >
      <BotAvatar
        emoji=""
        seed={seed}
        avatar={appearance?.avatar}
        avatarShape={appearance?.avatarShape}
        avatarColor={appearance?.avatarColor}
        platformId={platformId}
        status={avatarStatus}
        size="sm"
      />

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-[13.5px] font-medium tracking-tight text-ink">
            {displayName}
          </span>
          {iconSrc && (
            <img
              src={iconSrc}
              alt=""
              aria-hidden
              draggable={false}
              className="size-3.5 shrink-0 rounded-sm object-contain opacity-75"
            />
          )}
          {showAlias && shortAlias && (
            <span
              data-testid={aliasTestId ?? 'unified-bot-short-alias'}
              className="truncate text-[11.5px] font-normal text-ink-muted"
            >
              · {shortAlias}
            </span>
          )}
        </div>
        {exceptionReason && (
          <span
            data-testid="unified-bot-exception-reason"
            className={cn(
              'mt-0.5 inline-block text-[11px] leading-4',
              exceptionTone === 'error'
                ? 'rounded-md bg-status-error/12 px-1.5 py-0.2 font-medium text-status-error'
                : exceptionTone === 'warning'
                  ? 'rounded-md bg-status-attention/15 px-1.5 py-0.2 font-medium text-status-attention-ink'
                  : 'text-ink-muted'
            )}
          >
            {exceptionReason}
          </span>
        )}
      </div>

      {trailing && (
        <div
          className="flex shrink-0 items-center gap-1"
          onClick={(e) => e.stopPropagation()}
        >
          {trailing}
        </div>
      )}

      {showChevron && (
        <ChevronRight
          className="size-4 shrink-0 text-ink-faint transition-colors group-hover:text-ink-muted"
          aria-hidden
        />
      )}
    </div>
  )
}

/**
 * Single clean horizontal bar skeleton (`unslop-ui` #10).
 * Replaces multi-block layout-mimicking placeholders.
 */
export function UnifiedBotSkeleton({ rows = 4 }: { readonly rows?: number }) {
  return (
    <div className="space-y-2 py-1" role="status" aria-label="加载中">
      {Array.from({ length: rows }).map((_, idx) => (
        <div
          key={idx}
          className="h-9 w-full animate-pulse rounded-xl bg-sunken/80"
        />
      ))}
    </div>
  )
}
