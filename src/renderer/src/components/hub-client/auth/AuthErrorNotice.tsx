import { AlertTriangle, Info, ShieldAlert, ShieldOff } from 'lucide-react'
import { cn } from '@/lib/cn'
import type { HubAuthErrorDescriptor } from '@/services/hubAdminClient'

export interface AuthErrorNoticeProps {
  readonly error: HubAuthErrorDescriptor
  readonly className?: string
  readonly testId?: string
  readonly onDismiss?: () => void
}

export function AuthErrorNotice({
  error,
  className,
  testId = 'auth-error-notice',
  onDismiss
}: AuthErrorNoticeProps) {
  const toneStyles =
    error.tone === 'warning'
      ? {
          box: 'border-status-attention/35 bg-status-attention/10',
          iconCls: 'text-status-attention-ink',
          titleCls: 'text-status-attention-ink',
          Icon: error.code === 'oauth_user_not_authorized' ? ShieldAlert : AlertTriangle
        }
      : error.tone === 'info'
        ? {
            box: 'border-accent-600/25 bg-accent-50',
            iconCls: 'text-accent-600',
            titleCls: 'text-ink',
            Icon: Info
          }
        : {
            box: 'border-status-error/30 bg-status-error/8',
            iconCls: 'text-status-error-ink',
            titleCls: 'text-status-error-ink',
            Icon: error.code === 'account_disabled' ? ShieldOff : ShieldAlert
          }

  const { Icon } = toneStyles

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-testid={testId}
      data-auth-error-code={error.code}
      className={cn(
        'rounded-2xl border px-3.5 py-3 text-left transition-colors',
        toneStyles.box,
        className
      )}
    >
      <div className="flex items-start gap-2.5">
        <Icon className={cn('mt-0.5 size-4 shrink-0', toneStyles.iconCls)} aria-hidden />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-start justify-between gap-2">
            <p className={cn('text-[12.5px] font-semibold leading-snug', toneStyles.titleCls)}>
              {error.title}
            </p>
            {onDismiss && (
              <button
                type="button"
                onClick={onDismiss}
                aria-label="关闭提示"
                className="shrink-0 text-[11px] font-medium text-ink-muted hover:text-ink"
              >
                关闭
              </button>
            )}
          </div>
          <p className="text-[12px] leading-relaxed text-ink-secondary">{error.message}</p>
          {error.guidance && (
            <p className="text-[11.5px] leading-relaxed text-ink-muted">{error.guidance}</p>
          )}
        </div>
      </div>
    </div>
  )
}
