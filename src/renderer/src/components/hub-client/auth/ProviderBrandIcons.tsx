import type { ReactNode } from 'react'
import { cn } from '@/lib/cn'
import type { HubOAuthProvider } from '@/services/hubAdminClient'

export function OAuthProviderIcon({
  provider,
  className = 'size-4'
}: {
  readonly provider: HubOAuthProvider
  readonly className?: string
}) {
  if (provider === 'google') {
    return (
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        className={cn('shrink-0', className)}
      >
        <path
          fill="#4285F4"
          d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65Z"
        />
        <path
          fill="#34A853"
          d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3a7.18 7.18 0 0 1-10.69-3.77H1.37v3.1A12 12 0 0 0 12 24Z"
        />
        <path
          fill="#FBBC05"
          d="M5.37 14.32A7.22 7.22 0 0 1 5 12c0-.81.14-1.59.37-2.32v-3.1H1.37A12 12 0 0 0 0 12c0 1.94.46 3.77 1.37 5.42l4-3.1Z"
        />
        <path
          fill="#EA4335"
          d="M12 4.77c1.76 0 3.34.61 4.59 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.37 6.58l4 3.1A7.16 7.16 0 0 1 12 4.77Z"
        />
      </svg>
    )
  }

  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={cn('shrink-0', className)}
    >
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.7-3.87-1.54-3.87-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11.1 11.1 0 0 1 5.79 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.8 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.26 5.68.41.36.78 1.06.78 2.14 0 1.55-.01 2.8-.01 3.18 0 .31.21.68.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  )
}

export type StatusPillTone = 'neutral' | 'good' | 'warn' | 'error' | 'brand'

export function AuthStatusPill({
  tone = 'neutral',
  children,
  className,
  testId
}: {
  readonly tone?: StatusPillTone
  readonly children: ReactNode
  readonly className?: string
  readonly testId?: string
}) {
  const toneCls: Record<StatusPillTone, string> = {
    neutral: 'border-line bg-sunken text-ink-secondary',
    good: 'border-status-online/25 bg-status-online/10 text-status-online-ink',
    warn: 'border-status-attention/30 bg-status-attention/12 text-status-attention-ink',
    error: 'border-status-error/30 bg-status-error/10 text-status-error-ink',
    brand: 'border-accent-600/25 bg-accent-50 text-accent-600'
  }
  return (
    <span
      data-testid={testId}
      className={cn(
        'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap',
        toneCls[tone],
        className
      )}
    >
      {children}
    </span>
  )
}

export const AUTH_INPUT_CLASS =
  'h-10 w-full rounded-xl border border-line bg-main px-3 text-[13px] text-ink placeholder:text-ink-faint transition-colors focus:border-accent-500 disabled:opacity-55'

export const AUTH_SELECT_CLASS =
  'h-10 w-full rounded-xl border border-line bg-main px-3 text-[13px] text-ink transition-colors focus:border-accent-500 disabled:opacity-55'
