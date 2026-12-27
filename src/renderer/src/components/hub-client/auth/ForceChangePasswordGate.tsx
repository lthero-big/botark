import { useState, type FormEvent } from 'react'
import { Eye, EyeOff, KeyRound, Lock, LogOut } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import {
  defaultHubAdminClient,
  describeHubAuthError,
  extractAuthErrorFromUnknown,
  type HubAdminApiClient,
  type HubAuthErrorDescriptor
} from '@/services/hubAdminClient'
import type { HubAuthParams } from '@/services/hubClient'
import { AuthErrorNotice } from './AuthErrorNotice'
import { AUTH_INPUT_CLASS } from './ProviderBrandIcons'

export interface ForceChangePasswordGateProps {
  readonly accountLabel: string
  readonly auth: HubAuthParams
  readonly initialCurrentPassword?: string
  readonly client?: Pick<HubAdminApiClient, 'changePassword'>
  readonly onCompleted: () => void | Promise<void>
  readonly onCancelSignOut?: () => void
  readonly className?: string
}

const MIN_PASSWORD_LENGTH = 10
const MAX_PASSWORD_LENGTH = 128

export function ForceChangePasswordGate({
  accountLabel,
  auth,
  initialCurrentPassword = '',
  client = defaultHubAdminClient,
  onCompleted,
  onCancelSignOut,
  className
}: ForceChangePasswordGateProps) {
  const [currentPassword, setCurrentPassword] = useState(initialCurrentPassword)
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPasswords, setShowPasswords] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<HubAuthErrorDescriptor | null>(null)

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!currentPassword) {
      setError(describeHubAuthError('invalid_credentials', '请输入当前临时密码。'))
      return
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      setError(
        describeHubAuthError(
          'unknown',
          `新密码长度不能少于 ${MIN_PASSWORD_LENGTH} 位（${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} 位），请使用更强的密码。`
        )
      )
      return
    }
    if (newPassword.length > MAX_PASSWORD_LENGTH) {
      setError(
        describeHubAuthError(
          'unknown',
          `新密码长度不能超过 ${MAX_PASSWORD_LENGTH} 位。`
        )
      )
      return
    }
    if (newPassword === currentPassword) {
      setError(describeHubAuthError('unknown', '新密码不能与临时密码相同，请重新设置。'))
      return
    }
    if (newPassword !== confirmPassword) {
      setError(describeHubAuthError('unknown', '两次输入的新密码不一致，请重新核对。'))
      return
    }

    setBusy(true)
    setError(null)
    try {
      await client.changePassword(auth, {
        currentPassword,
        newPassword
      })
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      await onCompleted()
    } catch (caught) {
      setError(extractAuthErrorFromUnknown(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      aria-label="首次登录强制修改密码"
      data-testid="force-change-password-gate"
      className={cn(
        'mx-auto w-full max-w-[440px] rounded-2xl border border-line bg-main p-5 shadow-card',
        className
      )}
    >
      <div className="flex items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-accent-50 text-accent-600">
          <KeyRound className="size-4" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold tracking-tight text-ink">
            请先修改临时密码
          </h2>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">
            账号 <strong className="font-semibold text-ink">{accountLabel}</strong>{' '}
            处于首次激活或管理员重置状态。完成新密码设置前，禁止进入工作区。
          </p>
        </div>
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} className="mt-4 space-y-3" data-testid="force-change-password-form">
        <label className="block space-y-1">
          <span className="text-[12px] font-medium text-ink-secondary">当前临时密码</span>
          <input
            type={showPasswords ? 'text' : 'password'}
            autoComplete="current-password"
            required
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            placeholder="输入管理员提供的临时密码"
            data-testid="force-current-password-input"
            className={AUTH_INPUT_CLASS}
          />
        </label>

        <label className="block space-y-1">
          <span className="text-[12px] font-medium text-ink-secondary">
            新密码（至少 {MIN_PASSWORD_LENGTH} 位）
          </span>
          <input
            type={showPasswords ? 'text' : 'password'}
            autoComplete="new-password"
            required
            minLength={MIN_PASSWORD_LENGTH}
            maxLength={MAX_PASSWORD_LENGTH}
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            placeholder="设置高强度新密码"
            data-testid="force-new-password-input"
            className={AUTH_INPUT_CLASS}
          />
        </label>

        <label className="block space-y-1">
          <span className="text-[12px] font-medium text-ink-secondary">确认新密码</span>
          <input
            type={showPasswords ? 'text' : 'password'}
            autoComplete="new-password"
            required
            minLength={MIN_PASSWORD_LENGTH}
            maxLength={MAX_PASSWORD_LENGTH}
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            placeholder="再次输入新密码"
            data-testid="force-confirm-password-input"
            className={AUTH_INPUT_CLASS}
          />
        </label>

        <div className="flex items-center justify-between pt-0.5">
          <button
            type="button"
            onClick={() => setShowPasswords((v) => !v)}
            className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-ink-muted hover:text-ink"
          >
            {showPasswords ? <EyeOff className="size-3.5" aria-hidden /> : <Eye className="size-3.5" aria-hidden />}
            {showPasswords ? '隐藏密码' : '显示密码'}
          </button>
          <span className="inline-flex items-center gap-1 text-[11px] text-ink-muted">
            <Lock className="size-3" aria-hidden />
            改密后即时进入工作区
          </span>
        </div>

        {error && <AuthErrorNotice error={error} testId="force-change-password-error" />}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
          {onCancelSignOut && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy}
              data-testid="force-password-signout-btn"
              onClick={onCancelSignOut}
            >
              <LogOut className="size-3.5" aria-hidden />
              退出并返回登录
            </Button>
          )}
          <Button
            type="submit"
            size="sm"
            variant="primary"
            disabled={busy}
            data-testid="force-password-submit-btn"
          >
            {busy ? '提交中…' : '保存新密码并进入'}
          </Button>
        </div>
      </form>
    </section>
  )
}
