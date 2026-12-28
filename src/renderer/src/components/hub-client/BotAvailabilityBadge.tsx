import { AlertTriangle, ExternalLink, MonitorOff, RefreshCw, ShieldAlert } from 'lucide-react'
import {
  resolveBotAvailability,
  type BotAvailabilityInput,
  type BotAvailabilityResolution
} from '@shared/hub/botAvailability'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'

export interface BotAvailabilityBadgeProps {
  /** Pre-resolved authoritative availability result, OR pass `input` to resolve automatically. */
  readonly resolution?: BotAvailabilityResolution
  readonly input?: BotAvailabilityInput
  /**
   * - `compact`: quiet single-line indicator for sidebars and lists.
   * - `inline`: concise label for chat headers and row metadata.
   * - `detailed`: full diagnostic block with error code, recovery hint, and fallback actions.
   */
  readonly variant?: 'compact' | 'inline' | 'detailed'
  readonly onRecover?: () => void
  readonly onOpenOfficialWeb?: (url: string) => void
  readonly className?: string
  readonly testId?: string
}

/**
 * Minimal, unslop-ui-compliant status indicator backed by `resolveBotAvailability`.
 * - Normal healthy states (`cloud_ready`, `local_online`) render as quiet neutral text (no loud colored pill clutter).
 * - Non-normal / exception states (`waiting_local_node`, `degraded_error`, `revoked`) show restrained semantic cues
 *   with reproducible error codes and actionable recovery paths.
 */
export function BotAvailabilityBadge({
  resolution: preResolved,
  input,
  variant = 'inline',
  onRecover,
  onOpenOfficialWeb,
  className,
  testId
}: BotAvailabilityBadgeProps) {
  const resolution =
    preResolved ??
    (input
      ? resolveBotAvailability(input)
      : resolveBotAvailability({
          providerId: 'unknown',
          providerAuthState: 'unauthenticated'
        }))

  const openWebUrl = resolution.officialWebUrl
  const handleOpenWeb = () => {
    if (!openWebUrl) return
    if (onOpenOfficialWeb) {
      onOpenOfficialWeb(openWebUrl)
      return
    }
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(openWebUrl, '_blank', 'noopener,noreferrer')
    }
  }

  if (variant === 'compact' || variant === 'inline') {
    const isHealthy = resolution.isHealthyNormal
    const isUnconnected = resolution.state === 'unconnected'
    const isWaitingNode = resolution.state === 'waiting_local_node'
    const isDanger = resolution.state === 'degraded_error' || resolution.state === 'revoked'
    const dotTone = resolution.dotTone
    const dotColorClass =
      dotTone === 'online'
        ? 'bg-status-online'
        : dotTone === 'attention'
          ? 'bg-status-attention'
          : dotTone === 'error'
            ? 'bg-status-error'
            : 'bg-status-offline'

    return (
      <span
        data-testid={testId ?? `bot-availability-badge-${resolution.providerId}`}
        data-execution-capability={resolution.executionCapability}
        data-connector-state={resolution.connectorState}
        data-availability-state={resolution.state}
        data-dot-tone={dotTone}
        data-effective-locality={resolution.effectiveLocality}
        title={resolution.detail}
        className={cn(
          'inline-flex items-center gap-1.5 whitespace-nowrap tabular-nums',
          variant === 'compact' ? 'text-[11px]' : 'text-[12px]',
          isHealthy && 'font-normal text-ink-secondary',
          isUnconnected && 'font-normal text-ink-muted',
          isWaitingNode &&
            'rounded-md bg-status-attention/12 px-1.5 py-0.5 font-medium text-status-attention-ink',
          isDanger &&
            'rounded-md bg-status-error/10 px-1.5 py-0.5 font-medium text-status-error-ink',
          className
        )}
      >
        <span
          aria-hidden
          data-testid="availability-status-dot"
          data-dot-tone={dotTone}
          className={cn('size-1.5 shrink-0 rounded-full', dotColorClass)}
        />
        {isWaitingNode && variant === 'inline' && (
          <MonitorOff className="size-3 shrink-0 opacity-85" aria-hidden />
        )}
        {resolution.state === 'degraded_error' && variant === 'inline' && (
          <AlertTriangle className="size-3 shrink-0 opacity-85" aria-hidden />
        )}
        {resolution.state === 'revoked' && variant === 'inline' && (
          <ShieldAlert className="size-3 shrink-0 opacity-85" aria-hidden />
        )}
        <span>{variant === 'compact' ? resolution.compactLabel : resolution.label}</span>
      </span>
    )
  }

  // `detailed` variant for inspectors, connector drawers, and status matrix diagnostics
  const isWaitingNode = resolution.state === 'waiting_local_node'
  const isDanger = resolution.state === 'degraded_error' || resolution.state === 'revoked'
  const showActions =
    !resolution.isHealthyNormal && (Boolean(onRecover && resolution.recoveryAction !== 'none') || Boolean(openWebUrl))

  return (
    <div
      data-testid={testId ?? `bot-availability-detail-${resolution.providerId}`}
      data-execution-capability={resolution.executionCapability}
      data-connector-state={resolution.connectorState}
      data-availability-state={resolution.state}
      data-effective-locality={resolution.effectiveLocality}
      className={cn(
        'rounded-xl border p-3 text-[12px]',
        resolution.isHealthyNormal && 'border-line bg-surface',
        resolution.state === 'unconnected' && 'border-line bg-canvas/70',
        isWaitingNode && 'border-status-attention/35 bg-status-attention/8',
        isDanger && 'border-status-error/30 bg-status-error/8',
        className
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BotAvailabilityBadge resolution={resolution} variant="inline" />
          <span className="font-mono text-[11px] text-ink-muted">
            {resolution.tier} ·{' '}
            {resolution.effectiveLocality === 'desktop_local_node'
              ? '本机节点'
              : resolution.effectiveLocality === 'hub_private_gateway'
                ? '私网网关'
                : '云端连接器'}
          </span>
        </div>
        {resolution.errorCode && (
          <span className="font-mono text-[11px] text-ink-muted">{resolution.errorCode}</span>
        )}
      </div>

      <p className="mt-1.5 leading-relaxed text-ink-secondary">{resolution.detail}</p>

      {resolution.recoveryHint && !resolution.isHealthyNormal && (
        <p className="mt-1 text-[11.5px] leading-relaxed text-ink-muted">
          {resolution.recoveryHint}
        </p>
      )}

      {showActions && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          {onRecover && resolution.recoveryAction !== 'none' && (
            <Button
              size="sm"
              variant={isDanger ? 'primary' : 'secondary'}
              data-testid={`bot-availability-recover-${resolution.providerId}`}
              onClick={onRecover}
            >
              <RefreshCw className="size-3.5" aria-hidden />
              {resolution.recoveryLabel ?? '恢复连接'}
            </Button>
          )}
          {openWebUrl && (
            <Button
              size="sm"
              variant="secondary"
              data-testid={`bot-availability-web-fallback-${resolution.providerId}`}
              onClick={handleOpenWeb}
            >
              <ExternalLink className="size-3.5" aria-hidden />
              打开官方网页
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
