import {
  resolveLocalAccountStatus,
  type LocalAccountStatusInput,
  type LocalAccountStatusView
} from '@shared/hub/localAccountStatus'
import { cn } from '@/lib/cn'
import { usePrefsStore } from '@/store/prefsStore'
import type { BotAccount } from '@/types'

export interface AccountStatusPillProps {
  readonly account?: Pick<
    BotAccount,
    'platformId' | 'status' | 'statusDetail' | 'gatewayState' | 'runState' | 'pending'
  >
  readonly input?: LocalAccountStatusInput
  readonly resolved?: LocalAccountStatusView
  readonly typing?: boolean
  readonly activityBusy?: boolean
  readonly pendingApprovals?: number
  /**
   * - `badge`: gateway availability badge + separate run-state chip (Settings / account lists).
   * - `inline`: compact inline text with semantic dot (headers / rows).
   * - `compact`: single understated pill for tight spaces (cards / directory rows).
   */
  readonly variant?: 'badge' | 'inline' | 'compact'
  /** Show the separate idle/running/approval indicator when orthogonal run state applies. */
  readonly showRunState?: boolean
  readonly className?: string
  readonly testId?: string
}

const DOT_TONE_CLASS = {
  online: 'bg-status-online',
  attention: 'bg-status-attention',
  error: 'bg-status-error',
  offline: 'bg-status-offline'
} as const

const GATEWAY_PILL_CLASS = {
  ready: 'bg-status-online/10 text-status-online-ink',
  connecting: 'bg-status-attention/10 text-status-attention-ink',
  reconnecting: 'bg-status-attention/12 text-status-attention-ink',
  awaiting_auth_expired: 'bg-status-error/10 text-status-error-ink',
  awaiting_auth: 'bg-sunken text-status-offline-ink',
  offline: 'bg-sunken text-status-offline-ink',
  error: 'bg-status-error/10 text-status-error-ink'
} as const

/**
 * Reusable orthogonal account status display (RHEA-743).
 *
 * Strictly separates:
 *   1. Provider gateway / connection availability (green ONLY when confirmed `ready`;
 *      understated amber for `connecting`/`reconnecting`; explicit gray/red for
 *      `offline`/`awaiting_auth`/`error`)
 *   2. Run / execution state (`idle`, `running`, `awaiting_approval`) rendered separately
 *      and NEVER shown as "Idle" when the gateway is not ready.
 */
export function AccountStatusPill({
  account,
  input,
  resolved: preResolved,
  typing,
  activityBusy,
  pendingApprovals,
  variant = 'badge',
  showRunState = true,
  className,
  testId
}: AccountStatusPillProps) {
  const locale = usePrefsStore((s) => s.locale)

  const resolved =
    preResolved ??
    resolveLocalAccountStatus(
      input ?? {
        platformId: account?.platformId ?? 'unknown',
        status: account?.status ?? 'offline',
        statusDetail: account?.statusDetail,
        gatewayState: account?.gatewayState,
        runState: account?.runState,
        pending: account?.pending,
        typing,
        activityBusy,
        pendingApprovals,
        locale
      }
    )

  const pillToneKey =
    resolved.gatewayState === 'awaiting_auth' && resolved.authExpired
      ? 'awaiting_auth_expired'
      : resolved.gatewayState
  const dotClass = DOT_TONE_CLASS[resolved.dotTone]
  const isTransitioning =
    resolved.gatewayState === 'connecting' || resolved.gatewayState === 'reconnecting'
  const shouldRenderRun = showRunState && resolved.showRunBadge
  const gatewayText =
    variant === 'compact' ? resolved.gatewayCompactLabel : resolved.gatewayLabel

  if (variant === 'inline' || variant === 'compact') {
    return (
      <span
        data-testid={testId ?? `account-status-pill-${resolved.platformId}`}
        data-gateway-state={resolved.gatewayState}
        data-run-state={resolved.runState}
        data-dot-tone={resolved.dotTone}
        data-ready={resolved.isReady ? 'true' : 'false'}
        title={resolved.detail ?? resolved.summaryLabel}
        className={cn(
          'inline-flex items-center gap-1.5 whitespace-nowrap tabular-nums',
          variant === 'compact' ? 'text-[11px]' : 'text-[12px]',
          resolved.isReady
            ? 'font-normal text-ink-secondary'
            : resolved.dotTone === 'error'
              ? 'font-medium text-status-error-ink'
              : resolved.dotTone === 'attention'
                ? 'font-medium text-status-attention-ink'
                : 'font-normal text-ink-muted',
          className
        )}
      >
        <span
          aria-hidden
          data-testid="account-status-dot"
          data-dot-tone={resolved.dotTone}
          className={cn(
            'size-1.5 shrink-0 rounded-full',
            dotClass,
            isTransitioning && 'animate-pulse motion-reduce:animate-none'
          )}
        />
        <span data-testid="account-gateway-label">{gatewayText}</span>
        {shouldRenderRun && (
          <span
            data-testid="account-run-label"
            className={cn(
              'text-[11px]',
              resolved.runState === 'running'
                ? 'font-medium text-status-busy-ink'
                : resolved.runState === 'awaiting_approval'
                  ? 'font-medium text-status-attention-ink'
                  : 'text-ink-muted'
            )}
          >
            · {resolved.runLabel}
          </span>
        )}
      </span>
    )
  }

  return (
    <span
      data-testid={testId ?? `account-status-pill-${resolved.platformId}`}
      data-gateway-state={resolved.gatewayState}
      data-run-state={resolved.runState}
      data-dot-tone={resolved.dotTone}
      data-ready={resolved.isReady ? 'true' : 'false'}
      title={resolved.detail ?? resolved.summaryLabel}
      className={cn('inline-flex flex-wrap items-center gap-1.5', className)}
    >
      <span
        data-testid="account-gateway-badge"
        className={cn(
          'inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full px-2 text-caption font-medium',
          GATEWAY_PILL_CLASS[pillToneKey]
        )}
      >
        <span
          aria-hidden
          data-testid="account-status-dot"
          data-dot-tone={resolved.dotTone}
          className={cn(
            'size-1.5 shrink-0 rounded-full',
            dotClass,
            isTransitioning && 'animate-pulse motion-reduce:animate-none'
          )}
        />
        <span data-testid="account-gateway-label">{gatewayText}</span>
      </span>

      {shouldRenderRun && (
        <span
          data-testid="account-run-badge"
          data-run-state={resolved.runState}
          className={cn(
            'inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-caption font-medium',
            resolved.runState === 'running'
              ? 'bg-status-busy/12 text-status-busy-ink'
              : resolved.runState === 'awaiting_approval'
                ? 'bg-status-attention/12 text-status-attention-ink'
                : 'bg-sunken/80 font-normal text-ink-secondary'
          )}
        >
          {resolved.runState !== 'idle' && (
            <span
              aria-hidden
              className={cn(
                'size-1.5 shrink-0 rounded-full animate-pulse motion-reduce:animate-none',
                resolved.runState === 'running' ? 'bg-status-busy' : 'bg-status-attention'
              )}
            />
          )}
          <span data-testid="account-run-label">{resolved.runLabel}</span>
        </span>
      )}
    </span>
  )
}
