import { useCallback, useEffect, useState } from 'react'
import { KeyRound, Link2, RefreshCw, ShieldCheck, Unlink } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import {
  canUnlinkAuthMethod,
  defaultHubAdminClient,
  extractAuthErrorFromUnknown,
  oauthProviderLabel,
  parseOAuthCallbackParams,
  type HubAdminApiClient,
  type HubAuthErrorDescriptor,
  type HubMyAuthIdentitiesResponse,
  type HubOAuthProvider
} from '@/services/hubAdminClient'
import type { HubAuthParams } from '@/services/hubClient'
import { AuthErrorNotice } from './AuthErrorNotice'
import { AuthStatusPill, OAuthProviderIcon } from './ProviderBrandIcons'

export interface AccountAuthMethodsPanelProps {
  readonly auth: HubAuthParams
  readonly client?: Pick<HubAdminApiClient, 'fetchMyIdentities' | 'startOAuthLink' | 'unlinkMyIdentity'>
  readonly callbackSearch?: string
  readonly onBindNavigate?: (provider: HubOAuthProvider, startUrl: string) => void
  readonly className?: string
}

function formatLinkedTime(ms?: number | null): string {
  if (!ms || !Number.isFinite(ms)) return ''
  try {
    return new Date(ms).toLocaleDateString('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    })
  } catch {
    return ''
  }
}

export function AccountAuthMethodsPanel({
  auth,
  client = defaultHubAdminClient,
  callbackSearch,
  onBindNavigate,
  className
}: AccountAuthMethodsPanelProps) {
  const [data, setData] = useState<HubMyAuthIdentitiesResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [busyProvider, setBusyProvider] = useState<HubOAuthProvider | null>(null)
  const [confirmUnlink, setConfirmUnlink] = useState<HubOAuthProvider | null>(null)
  const [error, setError] = useState<HubAuthErrorDescriptor | null>(() => {
    const search =
      callbackSearch ?? (typeof window !== 'undefined' ? (window.location?.search ?? '') : '')
    return parseOAuthCallbackParams(search).linkError
  })
  const [notice, setNotice] = useState<string | null>(() => {
    const search =
      callbackSearch ?? (typeof window !== 'undefined' ? (window.location?.search ?? '') : '')
    const linked = parseOAuthCallbackParams(search).linkedProvider
    return linked ? `已显式绑定 ${oauthProviderLabel(linked)} 登录方式。` : null
  })

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await client.fetchMyIdentities(auth)
      setData(res)
      setError(null)
    } catch (caught) {
      setError(extractAuthErrorFromUnknown(caught))
    } finally {
      setLoading(false)
    }
  }, [auth, client])

  useEffect(() => {
    void load()
  }, [load])

  const handleBind = async (provider: HubOAuthProvider) => {
    if (busyProvider) return
    setBusyProvider(provider)
    setError(null)
    setNotice(null)
    try {
      const url = await client.startOAuthLink(auth, provider)
      if (onBindNavigate) onBindNavigate(provider, url)
      else window.location.assign(url)
    } catch (caught) {
      setError(extractAuthErrorFromUnknown(caught))
    } finally {
      setBusyProvider(null)
    }
  }

  const handleUnlink = async (provider: HubOAuthProvider) => {
    if (!data || !canUnlinkAuthMethod(data.hasPassword, data.identities)) return
    setBusyProvider(provider)
    setError(null)
    try {
      await client.unlinkMyIdentity(auth, provider)
      setConfirmUnlink(null)
      setNotice(`已解绑 ${oauthProviderLabel(provider)}。`)
      await load()
    } catch (caught) {
      setError(extractAuthErrorFromUnknown(caught))
    } finally {
      setBusyProvider(null)
    }
  }

  // Only list providers that are already linked OR explicitly enabled by the server.
  const visibleProviders: HubOAuthProvider[] = data
    ? Array.from(
        new Set<HubOAuthProvider>([
          ...data.identities.map((i) => i.provider),
          ...data.availableProviders
        ])
      )
    : []

  const unlinkAllowed = data ? canUnlinkAuthMethod(data.hasPassword, data.identities) : false

  return (
    <section
      aria-label="账号登录方式与外部绑定"
      data-testid="account-auth-methods-panel"
      className={cn('rounded-2xl border border-line bg-main p-4 shadow-soft', className)}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-[13.5px] font-semibold text-ink">账号登录方式与外部绑定</h3>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-muted">
            仅允许在已登录本人会话下显式绑定或解绑外部账号，系统绝不按相同邮箱静默合并账号。
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          aria-label="刷新登录方式"
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] font-medium text-ink-muted hover:bg-hover hover:text-ink"
        >
          <RefreshCw className={cn('size-3', loading && 'animate-spin')} aria-hidden />
          刷新
        </button>
      </div>

      {notice && (
        <div
          role="status"
          data-testid="account-auth-methods-notice"
          className="mt-3 rounded-xl border border-status-online/25 bg-status-online/10 px-3 py-2 text-[12px] text-status-online-ink"
        >
          {notice}
        </div>
      )}

      {error && <AuthErrorNotice error={error} className="mt-3" testId="account-auth-methods-error" />}

      {loading && !data ? (
        <p className="mt-3 text-[12px] text-ink-muted">正在读取账号登录方式…</p>
      ) : data ? (
        <ul className="mt-3 space-y-2" role="list">
          {/* Local Password Row */}
          <li
            data-testid="auth-method-row-password"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-canvas/70 px-3.5 py-2.5"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-surface text-ink shadow-hairline">
                <KeyRound className="size-4" aria-hidden />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[13px] font-semibold text-ink">邮箱 / 用户名密码</span>
                  <AuthStatusPill tone={data.hasPassword ? 'good' : 'neutral'}>
                    {data.hasPassword ? '已启用' : '未设置'}
                  </AuthStatusPill>
                </div>
                <p className="mt-0.5 text-[11.5px] text-ink-muted">
                  {data.hasPassword
                    ? '随时可用邮箱或现有用户名 + 密码登录，不依赖外部 OAuth。'
                    : '当前仅使用外部 OAuth 登录；设置密码前无法解绑最后一个外部账号。'}
                </p>
              </div>
            </div>
          </li>

          {/* OAuth Providers (only shown if bound or enabled on backend) */}
          {visibleProviders.length === 0 ? (
            <li
              data-testid="oauth-binding-disabled-hint"
              className="flex items-center gap-2 rounded-xl border border-dashed border-line bg-canvas/50 px-3.5 py-2.5 text-[12px] text-ink-muted"
            >
              <ShieldCheck className="size-4 shrink-0" aria-hidden />
              <span>当前服务器未启用外部 Google / GitHub OAuth 登录。</span>
            </li>
          ) : (
            visibleProviders.map((provider) => {
              const bound = data.identities.find((item) => item.provider === provider)
              const serverEnabled = data.availableProviders.includes(provider)
              const linkedDate = formatLinkedTime(bound?.linkedAtMs)
              const isConfirming = confirmUnlink === provider
              const isBusy = busyProvider === provider

              return (
                <li
                  key={provider}
                  data-testid={`auth-method-row-${provider}`}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-canvas/70 px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-surface text-ink shadow-hairline">
                      <OAuthProviderIcon provider={provider} className="size-4" />
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[13px] font-semibold text-ink">
                          {oauthProviderLabel(provider)}
                        </span>
                        <AuthStatusPill tone={bound ? 'good' : 'neutral'}>
                          {bound ? '已绑定' : '未绑定'}
                        </AuthStatusPill>
                      </div>
                      <p className="mt-0.5 truncate text-[11.5px] text-ink-muted">
                        {bound
                          ? [
                              bound.email || '已验证外部身份',
                              linkedDate ? `绑定于 ${linkedDate}` : ''
                            ]
                              .filter(Boolean)
                              .join(' · ')
                          : '点击右侧按钮在当前会话下显式绑定'}
                      </p>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {bound ? (
                      !unlinkAllowed ? (
                        <span
                          data-testid={`unlink-protected-${provider}`}
                          className="rounded-lg bg-sunken px-2.5 py-1 text-[11px] font-medium text-ink-muted"
                        >
                          最后一种登录方式，禁止解绑
                        </span>
                      ) : isConfirming ? (
                        <>
                          <Button
                            size="sm"
                            variant="danger-confirm"
                            disabled={busyProvider !== null}
                            data-testid={`confirm-unlink-${provider}-btn`}
                            onClick={() => void handleUnlink(provider)}
                          >
                            {isBusy ? '解绑中…' : '确认解绑'}
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={busyProvider !== null}
                            onClick={() => setConfirmUnlink(null)}
                          >
                            取消
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busyProvider !== null}
                          data-testid={`unlink-${provider}-btn`}
                          onClick={() => setConfirmUnlink(provider)}
                        >
                          <Unlink className="size-3.5" aria-hidden />
                          解绑
                        </Button>
                      )
                    ) : serverEnabled ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        data-testid={`bind-${provider}-btn`}
                        disabled={busyProvider !== null}
                        onClick={() => void handleBind(provider)}
                      >
                        <Link2 className="size-3.5" aria-hidden />
                        绑定 {oauthProviderLabel(provider)}
                      </Button>
                    ) : null}
                  </div>
                </li>
              )
            })
          )}
        </ul>
      ) : null}
    </section>
  )
}
