import { useEffect, useState, type FormEvent } from 'react'
import { ArrowLeft, CheckCircle2, Eye, EyeOff, ShieldCheck, Ticket } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { getDesktopServerProfilesBridge } from '@/services/desktopHubVaultBridge'
import {
  buildOAuthStartUrl,
  defaultHubAdminClient,
  describeHubAuthError,
  extractAuthErrorFromUnknown,
  oauthProviderLabel,
  type HubAdminApiClient,
  type HubAuthErrorDescriptor,
  type HubInvitePreview,
  type HubLoginCredentialsResult,
  type HubOAuthProvider
} from '@/services/hubAdminClient'
import { AuthErrorNotice } from './AuthErrorNotice'
import { AUTH_INPUT_CLASS, AuthStatusPill, OAuthProviderIcon } from './ProviderBrandIcons'

export interface InviteActivationViewProps {
  readonly endpointUrl: string
  readonly token: string
  readonly clockOffsetMs?: number
  readonly defaultDeviceName?: string
  readonly client?: Pick<HubAdminApiClient, 'previewInvite' | 'activateInvite'>
  readonly onActivated?: (result: HubLoginCredentialsResult) => void
  readonly onOAuthActivate?: (provider: HubOAuthProvider, invite: string) => void | Promise<void>
  readonly onBackToLogin?: () => void
  readonly className?: string
}

const MIN_PASSWORD_LENGTH = 10
const MAX_PASSWORD_LENGTH = 128

function isElectronDesktopBridge(): boolean {
  if (typeof window === 'undefined') return false
  if (getDesktopServerProfilesBridge()) return true
  const w = window as unknown as {
    electron?: unknown
    api?: { serverProfiles?: unknown }
    desktopHubOAuth?: unknown
    botark?: unknown
  }
  return Boolean(w.electron || w.api?.serverProfiles || w.desktopHubOAuth || w.botark)
}

function formatExpirySummary(expiresAtMs: number): string {
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) return '有限期有效'
  const diffMs = expiresAtMs - Date.now()
  if (diffMs <= 0) return '已过期'
  const hours = Math.floor(diffMs / 3_600_000)
  if (hours >= 24) {
    return `剩余 ${Math.ceil(hours / 24)} 天`
  }
  if (hours >= 1) {
    return `剩余 ${hours} 小时`
  }
  return `剩余 ${Math.max(1, Math.ceil(diffMs / 60_000))} 分钟`
}

function invalidInviteError(status: HubInvitePreview['status']): HubAuthErrorDescriptor {
  switch (status) {
    case 'expired':
      return describeHubAuthError('invite_expired')
    case 'revoked':
      return describeHubAuthError('invite_revoked')
    case 'exhausted':
      return describeHubAuthError('invite_exhausted')
    default:
      return describeHubAuthError('invite_invalid')
  }
}

export function InviteActivationView({
  endpointUrl,
  token,
  clockOffsetMs = 0,
  defaultDeviceName = 'BotArk Web 浏览器',
  client = defaultHubAdminClient,
  onActivated,
  onOAuthActivate,
  onBackToLogin,
  className
}: InviteActivationViewProps) {
  const [loading, setLoading] = useState(true)
  const [preview, setPreview] = useState<HubInvitePreview | null>(null)
  const [loadError, setLoadError] = useState<HubAuthErrorDescriptor | null>(null)

  const [email, setEmail] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [deviceName, setDeviceName] = useState(defaultDeviceName)
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState<HubAuthErrorDescriptor | null>(null)
  const [activatedSuccess, setActivatedSuccess] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    setPreview(null)
    void client
      .previewInvite(endpointUrl, token)
      .then((res) => {
        if (cancelled) return
        setPreview(res)
        if (res.emailHint) setEmail(res.emailHint)
        if (!res.valid || res.status !== 'valid') {
          setLoadError(invalidInviteError(res.status))
        }
      })
      .catch((caught) => {
        if (!cancelled) {
          setLoadError(extractAuthErrorFromUnknown(caught))
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [client, endpointUrl, token])

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!email.trim() || !email.includes('@')) {
      setFormError(describeHubAuthError('unknown', '请输入有效的邮箱地址。'))
      return
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      setFormError(
        describeHubAuthError(
          'unknown',
          `密码长度不能少于 ${MIN_PASSWORD_LENGTH} 位（${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} 位）。`
        )
      )
      return
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      setFormError(
        describeHubAuthError('unknown', `密码长度不能超过 ${MAX_PASSWORD_LENGTH} 位。`)
      )
      return
    }
    if (password !== confirmPassword) {
      setFormError(describeHubAuthError('unknown', '两次输入的密码不一致，请核对后再提交。'))
      return
    }
    setBusy(true)
    setFormError(null)
    try {
      const result = await client.activateInvite(endpointUrl, clockOffsetMs, token, {
        email: email.trim().toLowerCase(),
        password,
        displayName: displayName.trim() || undefined,
        deviceName: deviceName.trim() || defaultDeviceName
      })
      setPassword('')
      setConfirmPassword('')
      setActivatedSuccess(true)
      onActivated?.(result)
    } catch (caught) {
      setFormError(extractAuthErrorFromUnknown(caught))
    } finally {
      setBusy(false)
    }
  }

  const desktopOAuthUnsupported = isElectronDesktopBridge() && !onOAuthActivate

  const handleOAuthClick = async (provider: HubOAuthProvider) => {
    if (onOAuthActivate) {
      setBusy(true)
      setFormError(null)
      try {
        await onOAuthActivate(provider, token)
      } catch (caught) {
        setFormError(extractAuthErrorFromUnknown(caught))
      } finally {
        setBusy(false)
      }
      return
    }
    const startUrl = buildOAuthStartUrl(endpointUrl, provider, {
      mode: 'invite',
      inviteToken: token
    })
    if (isElectronDesktopBridge()) {
      return
    }
    if (typeof window !== 'undefined' && window.location) {
      window.location.assign(startUrl)
    }
  }

  return (
    <main
      data-testid="invite-activation-view"
      className={cn(
        'mx-auto flex w-full max-w-[460px] flex-col justify-center px-4 py-8 sm:px-6',
        className
      )}
    >
      <div className="space-y-4 rounded-2xl border border-line bg-main p-5 shadow-card sm:p-6">
        <header className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-sunken text-ink">
              <Ticket className="size-4" aria-hidden />
            </span>
            <div className="min-w-0">
              <h1 className="text-[17px] font-semibold tracking-tight text-ink">
                受控邀请激活
              </h1>
              <p className="mt-0.5 text-[12px] text-ink-muted">
                通过管理员签发的有效邀请创建并激活 BotArk 账号
              </p>
            </div>
          </div>
          {onBackToLogin && (
            <button
              type="button"
              onClick={onBackToLogin}
              data-testid="invite-back-to-login-btn"
              className="press inline-flex h-8 shrink-0 items-center gap-1 rounded-full border border-line bg-surface px-2.5 text-[12px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
            >
              <ArrowLeft className="size-3.5" aria-hidden />
              返回登录
            </button>
          )}
        </header>

        {loading && (
          <div
            data-testid="invite-loading-state"
            className="rounded-xl border border-line bg-canvas px-4 py-6 text-center text-[12.5px] text-ink-muted"
          >
            正在核验邀请令牌有效性…
          </div>
        )}

        {!loading && loadError && (
          <div className="space-y-3" data-testid="invite-invalid-state">
            <AuthErrorNotice error={loadError} testId="invite-error-notice" />
            {onBackToLogin && (
              <Button
                type="button"
                variant="secondary"
                size="md"
                className="w-full"
                onClick={onBackToLogin}
              >
                返回登录页
              </Button>
            )}
          </div>
        )}

        {!loading && !loadError && preview && preview.valid && (
          <>
            {/* Verified Invite Summary */}
            <div
              data-testid="invite-valid-summary"
              className="space-y-1.5 rounded-xl border border-line bg-canvas px-3.5 py-3 text-[12px]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-ink">
                  {preview.inviterName
                    ? `${preview.inviterName} 邀请你加入 BotArk Hub`
                    : '管理员受控邀请已通过核验'}
                </span>
                <AuthStatusPill tone={preview.role === 'admin' ? 'brand' : 'good'}>
                  {preview.role === 'admin' ? '管理员角色' : '成员角色'}
                </AuthStatusPill>
              </div>
              <p className="text-[11.5px] tabular-nums text-ink-muted">
                剩余可用 {preview.remainingUses} / {preview.maxUses} 次 ·{' '}
                {formatExpirySummary(preview.expiresAtMs)}
              </p>
              {preview.note && (
                <p className="text-[11.5px] text-ink-secondary">备注：{preview.note}</p>
              )}
            </div>

            {activatedSuccess ? (
              <div
                data-testid="invite-activated-success"
                className="flex items-start gap-2.5 rounded-2xl border border-status-online/30 bg-status-online/10 px-3.5 py-3 text-[12.5px] text-status-online-ink"
              >
                <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden />
                <div>
                  <p className="font-semibold">账号已成功激活</p>
                  <p className="mt-0.5 text-[12px] text-ink-secondary">
                    请使用刚激活的账号登录并连接此服务器。
                  </p>
                  {onBackToLogin && (
                    <Button
                      className="mt-3"
                      data-testid="invite-login-btn"
                      onClick={onBackToLogin}
                    >
                      前往登录并连接
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <>
                {formError && <AuthErrorNotice error={formError} testId="invite-form-error" />}

                {/* Email + Password Activation */}
                {preview.passwordEnabled && (
                  <form
                    onSubmit={(e) => void handleSubmit(e)}
                    data-testid="invite-password-form"
                    className="space-y-3"
                  >
                    <label className="block space-y-1">
                      <span className="text-[12px] font-medium text-ink-secondary">邮箱地址</span>
                      <input
                        type="email"
                        autoComplete="email"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="you@example.com"
                        data-testid="invite-email-input"
                        className={AUTH_INPUT_CLASS}
                      />
                    </label>

                    <label className="block space-y-1">
                      <span className="text-[12px] font-medium text-ink-secondary">
                        显示名称（可选）
                      </span>
                      <input
                        type="text"
                        autoComplete="name"
                        maxLength={80}
                        value={displayName}
                        onChange={(e) => setDisplayName(e.target.value)}
                        placeholder="在群聊与协作中展示的名称"
                        data-testid="invite-display-name-input"
                        className={AUTH_INPUT_CLASS}
                      />
                    </label>

                    <label className="block space-y-1">
                      <span className="text-[12px] font-medium text-ink-secondary">
                        设置密码（至少 {MIN_PASSWORD_LENGTH} 位）
                      </span>
                      <div className="relative flex items-center">
                        <input
                          type={showPassword ? 'text' : 'password'}
                          autoComplete="new-password"
                          required
                          minLength={MIN_PASSWORD_LENGTH}
                          maxLength={MAX_PASSWORD_LENGTH}
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          placeholder="输入登录密码（10-128 位）"
                          data-testid="invite-password-input"
                          className={cn(AUTH_INPUT_CLASS, 'pr-9')}
                        />
                        <button
                          type="button"
                          onClick={() => setShowPassword((v) => !v)}
                          aria-label={showPassword ? '隐藏密码' : '显示密码'}
                          className="absolute right-2.5 text-ink-muted hover:text-ink"
                        >
                          {showPassword ? (
                            <EyeOff className="size-3.5" aria-hidden />
                          ) : (
                            <Eye className="size-3.5" aria-hidden />
                          )}
                        </button>
                      </div>
                    </label>

                    <label className="block space-y-1">
                      <span className="text-[12px] font-medium text-ink-secondary">确认密码</span>
                      <input
                        type={showPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        required
                        minLength={MIN_PASSWORD_LENGTH}
                        maxLength={MAX_PASSWORD_LENGTH}
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        placeholder="再次输入密码"
                        data-testid="invite-confirm-password-input"
                        className={AUTH_INPUT_CLASS}
                      />
                    </label>

                    <label className="block space-y-1">
                      <span className="text-[12px] font-medium text-ink-secondary">设备名称</span>
                      <input
                        type="text"
                        value={deviceName}
                        onChange={(e) => setDeviceName(e.target.value)}
                        placeholder="例如：MacBook Safari"
                        data-testid="invite-device-name-input"
                        className={AUTH_INPUT_CLASS}
                      />
                    </label>

                    <Button
                      type="submit"
                      variant="primary"
                      size="md"
                      disabled={busy}
                      data-testid="invite-activate-submit-btn"
                      className="w-full"
                    >
                      {busy ? '正在激活…' : '设置邮箱与密码并激活'}
                    </Button>
                  </form>
                )}

                {/* OAuth Activation: STRICTLY rendered only when backend enables OAuth.
                    In Electron desktop mode without a main-process onOAuthActivate handler,
                    fail closed (hide buttons, block window.location.assign, guide to email+password). */}
                {preview.oauthProviders.length > 0 && desktopOAuthUnsupported && (
                  <div
                    data-testid="invite-desktop-oauth-unsupported"
                    role="note"
                    className="rounded-xl border border-line bg-canvas px-3.5 py-2.5 text-[12px] leading-relaxed text-ink-secondary"
                  >
                    当前桌面端暂不支持通过外部网页跳转绑定外部账号，请使用上方邮箱与密码完成邀请激活。
                  </div>
                )}

                {preview.oauthProviders.length > 0 && !desktopOAuthUnsupported && (
                  <div
                    data-testid="invite-oauth-section"
                    role="group"
                    aria-label="使用外部账号激活邀请"
                    className="space-y-2.5 pt-1"
                  >
                    <div className="flex items-center gap-2.5">
                      <span className="h-px flex-1 bg-line" aria-hidden />
                      <span className="text-[11px] font-medium text-ink-muted">
                        或绑定已启用的外部账号激活
                      </span>
                      <span className="h-px flex-1 bg-line" aria-hidden />
                    </div>
                    <div className="grid gap-2">
                      {preview.oauthProviders.map((provider) => (
                        <button
                          key={provider}
                          type="button"
                          disabled={busy}
                          data-testid={`invite-oauth-btn-${provider}`}
                          onClick={() => handleOAuthClick(provider)}
                          className="press flex h-10 w-full items-center justify-center gap-2.5 rounded-xl border border-line bg-surface px-3.5 text-[13px] font-medium text-ink shadow-soft hover:bg-hover disabled:opacity-45"
                        >
                          <OAuthProviderIcon provider={provider} className="size-4" />
                          <span>使用 {oauthProviderLabel(provider)} 绑定并激活</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <p className="flex items-start gap-1.5 border-t border-line pt-3 text-[11.5px] leading-relaxed text-ink-muted">
                  <ShieldCheck className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                  <span>
                    激活仅授权本账号接入此 Hub；第三方 Bot 密钥与 Cookie 仍严格保存在你的本地设备中。
                  </span>
                </p>
              </>
            )}
          </>
        )}
      </div>
    </main>
  )
}
