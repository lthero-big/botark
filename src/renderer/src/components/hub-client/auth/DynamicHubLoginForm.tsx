import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { Eye, EyeOff, LogIn, ShieldCheck } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import {
  buildOAuthStartUrl,
  defaultHubAdminClient,
  describeHubAuthError,
  extractAuthErrorFromUnknown,
  oauthProviderLabel,
  parseOAuthCallbackParams,
  type HubAdminApiClient,
  type HubAuthErrorDescriptor,
  type HubAuthMethodsInfo,
  type HubLoginCredentialsResult,
  type HubOAuthProvider
} from '@/services/hubAdminClient'
import type { HubAuthParams } from '@/services/hubClient'
import { AuthErrorNotice } from './AuthErrorNotice'
import { ForceChangePasswordGate } from './ForceChangePasswordGate'
import { AUTH_INPUT_CLASS, OAuthProviderIcon } from './ProviderBrandIcons'

export interface DynamicHubLoginFormProps {
  readonly endpointUrl: string
  readonly clockOffsetMs?: number
  readonly serverDisplayName?: string
  readonly defaultDeviceName?: string
  readonly inviteToken?: string
  readonly compact?: boolean
  /** Optional pre-fetched methods (useful in tests or parent components). */
  readonly initialAuthMethods?: HubAuthMethodsInfo | null
  /** Optional callback query string (e.g. window.location.search) to surface OAuth callback errors. */
  readonly callbackSearch?: string
  readonly client?: Pick<HubAdminApiClient, 'fetchAuthMethods' | 'loginWithCredentials' | 'changePassword'>
  /**
   * Optional login executor override so embedding inside ServerConnectionPanel
   * can reuse existing store session wiring without changing core handshake logic.
   */
  readonly onSubmitCredentials?: (input: {
    readonly identifier: string
    readonly password: string
    readonly deviceName: string
  }) => Promise<
    | {
        readonly ok: true
        readonly mustChangePassword?: boolean
        readonly authForPasswordChange?: HubAuthParams
        readonly accountLabel?: string
        readonly result?: HubLoginCredentialsResult
      }
    | {
        readonly ok: false
        readonly error: string
        readonly code?: string
        readonly status?: number
      }
  >
  readonly onAuthenticated?: (result?: HubLoginCredentialsResult) => void | Promise<void>
  readonly onOAuthNavigate?: (provider: HubOAuthProvider, startUrl: string) => void
  readonly onCancelPasswordGate?: () => void
  readonly onCancel?: () => void
  readonly className?: string
}

export function DynamicHubLoginForm({
  endpointUrl,
  clockOffsetMs = 0,
  serverDisplayName,
  defaultDeviceName = 'BotArk Web 浏览器',
  inviteToken,
  compact = false,
  initialAuthMethods = null,
  callbackSearch,
  client = defaultHubAdminClient,
  onSubmitCredentials,
  onAuthenticated,
  onOAuthNavigate,
  onCancelPasswordGate,
  onCancel,
  className
}: DynamicHubLoginFormProps) {
  const [methods, setMethods] = useState<HubAuthMethodsInfo | null>(initialAuthMethods)
  const [methodsLoading, setMethodsLoading] = useState<boolean>(!initialAuthMethods)
  const [identifier, setIdentifier] = useState('')
  const [password, setPassword] = useState('')
  const [deviceName, setDeviceName] = useState(defaultDeviceName)
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<HubAuthErrorDescriptor | null>(() => {
    const search =
      callbackSearch ?? (typeof window !== 'undefined' ? (window.location?.search ?? '') : '')
    return parseOAuthCallbackParams(search).authError
  })

  // Mandatory first-login / post-reset password change blocker
  const [pendingPasswordGate, setPendingPasswordGate] = useState<{
    readonly accountLabel: string
    readonly auth: HubAuthParams
    readonly initialPassword: string
    readonly result?: HubLoginCredentialsResult
  } | null>(null)

  useEffect(() => {
    if (callbackSearch === undefined) return
    const parsed = parseOAuthCallbackParams(callbackSearch)
    if (parsed.authError) setError(parsed.authError)
  }, [callbackSearch])

  useEffect(() => {
    if (initialAuthMethods) {
      setMethods(initialAuthMethods)
      setMethodsLoading(false)
      return
    }
    if (!endpointUrl.trim()) {
      setMethodsLoading(false)
      return
    }
    let cancelled = false
    setMethodsLoading(true)
    void client
      .fetchAuthMethods(endpointUrl)
      .then((info) => {
        if (!cancelled) setMethods(info)
      })
      .catch(() => {
        // Fail-closed: if capability probe fails, NEVER show OAuth buttons; keep password login available.
        if (!cancelled) {
          setMethods({
            passwordEnabled: true,
            oauthProviders: [],
            oauthEnabled: false,
            registrationPolicy: 'closed',
            selfRegistrationEnabled: false,
            source: 'health_fallback'
          })
        }
      })
      .finally(() => {
        if (!cancelled) setMethodsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [client, endpointUrl, initialAuthMethods])

  // Strict fail-closed: only show OAuth providers explicitly declared by backend.
  const enabledOAuthProviders = useMemo<readonly HubOAuthProvider[]>(
    () => (methods?.oauthEnabled ? methods.oauthProviders : []),
    [methods]
  )

  if (pendingPasswordGate) {
    return (
      <ForceChangePasswordGate
        accountLabel={pendingPasswordGate.accountLabel}
        auth={pendingPasswordGate.auth}
        initialCurrentPassword={pendingPasswordGate.initialPassword}
        client={client}
        onCompleted={async () => {
          const result = pendingPasswordGate.result
          await onAuthenticated?.(result)
          setPendingPasswordGate(null)
        }}
        onCancelSignOut={() => {
          setPendingPasswordGate(null)
          setPassword('')
          onCancelPasswordGate?.()
        }}
        className={className}
      />
    )
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const trimmedId = identifier.trim()
    if (!trimmedId || !password) {
      setError(describeHubAuthError('invalid_credentials', '请输入邮箱或现有 BotArk 用户名与密码。'))
      return
    }

    setBusy(true)
    setError(null)
    try {
      if (onSubmitCredentials) {
        const res = await onSubmitCredentials({
          identifier: trimmedId,
          password,
          deviceName: deviceName.trim() || defaultDeviceName
        })
        if (!res.ok) {
          setError(describeHubAuthError(res.code, res.error, res.status))
          return
        }
        if (res.mustChangePassword && res.authForPasswordChange) {
          setPendingPasswordGate({
            accountLabel: res.accountLabel || trimmedId,
            auth: res.authForPasswordChange,
            initialPassword: password,
            result: res.result
          })
          setPassword('')
          return
        }
        setPassword('')
        onAuthenticated?.(res.result)
        return
      }

      const result = await client.loginWithCredentials(endpointUrl, clockOffsetMs, {
        identifier: trimmedId,
        password,
        deviceName: deviceName.trim() || defaultDeviceName,
        inviteToken
      })

      if (result.mustChangePassword) {
        setPendingPasswordGate({
          accountLabel: result.user?.email || result.user?.username || trimmedId,
          auth: {
            endpointUrl,
            accessToken: result.accessToken,
            clockOffsetMs,
            hubId: result.hubId,
            accountId: result.device.accountId
          },
          initialPassword: password,
          result
        })
        setPassword('')
        return
      }

      setPassword('')
      onAuthenticated?.(result)
    } catch (caught) {
      setError(extractAuthErrorFromUnknown(caught))
    } finally {
      setBusy(false)
    }
  }

  const handleOAuthClick = (provider: HubOAuthProvider) => {
    const startUrl = buildOAuthStartUrl(endpointUrl, provider, {
      mode: inviteToken ? 'invite' : 'login',
      inviteToken
    })
    if (onOAuthNavigate) {
      onOAuthNavigate(provider, startUrl)
      return
    }
    if (typeof window !== 'undefined' && window.location) {
      window.location.assign(startUrl)
    }
  }

  return (
    <div
      data-testid="dynamic-hub-login-form"
      className={cn(
        compact
          ? 'space-y-3'
          : 'mx-auto w-full max-w-[420px] space-y-4 rounded-2xl border border-line bg-main p-5 shadow-card sm:p-6',
        className
      )}
    >
      {!compact && (
        <header className="space-y-1">
          <h2 className="text-[18px] font-semibold tracking-tight text-ink">
            登录 BotArk Hub
          </h2>
          <p className="text-[12.5px] leading-relaxed text-ink-secondary">
            {serverDisplayName ? `正在连接 ${serverDisplayName}。` : ''}
            使用邮箱或现有 BotArk 用户名密码登录。
          </p>
        </header>
      )}

      {error && (
        <AuthErrorNotice
          error={error}
          testId="auth-form-error"
          onDismiss={() => setError(null)}
        />
      )}

      {/* Primary Form: Email or Legacy Username + Password (always available) */}
      <form
        onSubmit={(e) => void handleSubmit(e)}
        data-testid="user-login-form"
        className="space-y-3"
      >
        <div className={cn('grid gap-2.5', compact ? 'sm:grid-cols-3' : 'grid-cols-1')}>
          <label className="block space-y-1">
            {!compact && (
              <span className="text-[12px] font-medium text-ink-secondary">
                邮箱或用户名
              </span>
            )}
            <input
              type="text"
              autoComplete="username"
              required
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              placeholder="邮箱或现有 BotArk 用户名"
              aria-label="邮箱或现有 BotArk 用户名"
              data-testid="auth-username-input"
              className={cn(AUTH_INPUT_CLASS, compact && 'h-9 rounded-lg px-2.5 text-[12.5px]')}
            />
          </label>

          <label className="block space-y-1">
            {!compact && (
              <span className="text-[12px] font-medium text-ink-secondary">密码</span>
            )}
            <div className="relative flex items-center">
              <input
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="登录密码"
                aria-label="登录密码"
                data-testid="auth-password-input"
                className={cn(
                  AUTH_INPUT_CLASS,
                  'pr-9',
                  compact && 'h-9 rounded-lg px-2.5 pr-8 text-[12.5px]'
                )}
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
            {!compact && (
              <span className="text-[12px] font-medium text-ink-secondary">设备名称</span>
            )}
            <input
              type="text"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              placeholder="设备名称（如 Chrome Web）"
              aria-label="设备名称"
              data-testid="auth-device-name-input"
              className={cn(AUTH_INPUT_CLASS, compact && 'h-9 rounded-lg px-2.5 text-[12.5px]')}
            />
          </label>
        </div>

        <div className={cn('flex items-center gap-2', compact ? 'justify-end' : 'flex-col pt-1')}>
          {compact && onCancel && (
            <Button type="button" size="sm" variant="secondary" onClick={onCancel}>
              取消
            </Button>
          )}
          <Button
            type="submit"
            size={compact ? 'sm' : 'md'}
            variant="primary"
            disabled={busy}
            data-testid="submit-user-login-btn"
            className={cn(!compact && 'w-full')}
          >
            <LogIn className="size-3.5" aria-hidden />
            {busy ? '登录中…' : compact ? '登录并连接' : '使用密码登录'}
          </Button>
        </div>
      </form>

      {/* Dynamic OAuth Buttons: STRICTLY hidden when backend disables external OAuth (default) */}
      {!methodsLoading && enabledOAuthProviders.length > 0 && (
        <div
          data-testid="oauth-providers-section"
          role="group"
          aria-label="外部 OAuth 登录方式"
          className="space-y-2.5 pt-1"
        >
          <div className="flex items-center gap-2.5">
            <span className="h-px flex-1 bg-line" aria-hidden />
            <span className="text-[11px] font-medium text-ink-muted">或使用已启用的外部账号</span>
            <span className="h-px flex-1 bg-line" aria-hidden />
          </div>

          <div
            className={cn(
              'grid gap-2',
              compact && enabledOAuthProviders.length > 1 ? 'sm:grid-cols-2' : 'grid-cols-1'
            )}
          >
            {enabledOAuthProviders.map((provider) => {
              const label = `使用 ${oauthProviderLabel(provider)} 继续`
              return (
                <button
                  key={provider}
                  type="button"
                  disabled={busy}
                  data-testid={`oauth-login-btn-${provider}`}
                  data-oauth-provider={provider}
                  onClick={() => handleOAuthClick(provider)}
                  className="press flex h-10 w-full items-center justify-center gap-2.5 rounded-xl border border-line bg-surface px-3.5 text-[13px] font-medium text-ink shadow-soft hover:bg-hover disabled:opacity-45"
                >
                  <OAuthProviderIcon provider={provider} className="size-4" />
                  <span>{label}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* Quiet registration boundary notice (never advertises open signup when closed/invite_only) */}
      {!compact && methods && !methods.selfRegistrationEnabled && (
        <p
          data-testid="registration-closed-hint"
          className="flex items-start gap-1.5 border-t border-line pt-3 text-[11.5px] leading-relaxed text-ink-muted"
        >
          <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-ink-muted" aria-hidden />
          <span>
            {methods.registrationPolicy === 'invite_only'
              ? '当前服务器采用受控邀请制，未开放公开注册。如需新账号，请通过管理员签发的邀请链接激活。'
              : '当前服务器已关闭公开自助注册，仅已授权账号可登录。'}
          </span>
        </p>
      )}
    </div>
  )
}
