import { hubRealtimeLabel } from '@/lib/hubRealtimeLabel'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  KeyRound,
  Link2,
  LogIn,
  LogOut,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldCheck,
  ShieldOff,
  Trash2,
  UserCheck,
  Wifi,
  WifiOff
} from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { CollapsibleSection } from '@/components/ui/CollapsibleSection'
import { cn } from '@/lib/cn'
import { formatBuildTimestamp, getClientWebBuildInfo } from '@/lib/webBuildUpdate'
import { getDesktopServerProfilesBridge } from '@/services/desktopHubVaultBridge'
import { defaultHubAdminClient, extractAuthErrorFromUnknown, type HubOAuthProvider } from '@/services/hubAdminClient'
import { detectSameOriginServerUrl, normalizeServerUrl, WEB_HUB_CLIENT_VERSION } from '@/services/hubClient'
import {
  makeHubScopeKey,
  useHubConnectionStore,
  type HubServerProfile
} from '@/store/hubConnectionStore'
import { DynamicHubLoginForm } from './auth'
import { UnifiedDeviceManager } from './UnifiedDeviceManager'

// Desktop never offers a browser redirect based on the legacy health fallback.
const desktopAuthClient = {
  ...defaultHubAdminClient,
  async fetchAuthMethods(endpointUrl: string) {
    const methods = await defaultHubAdminClient.fetchAuthMethods(endpointUrl)
    const bridge = (window as Window & { desktopHubOAuth?: { start?: unknown } }).desktopHubOAuth
    if (methods.source === 'auth_methods' && endpointUrl.startsWith('https://') &&
        typeof bridge?.start === 'function') return methods
    return { ...methods, oauthEnabled: false, oauthProviders: [] }
  }
}

export interface ServerConnectionPanelProps {
  readonly compact?: boolean
  readonly onConnected?: () => void
  readonly className?: string
}

function formatClockOffset(offsetMs: number): string {
  const abs = Math.abs(Math.round(offsetMs))
  if (abs < 200) return '已校准 (<0.2s)'
  const sign = offsetMs >= 0 ? '+' : '-'
  return `${sign}${(abs / 1000).toFixed(1)}s 已自动校准`
}

function formatExpiryCountdown(expiresAtMs: number, clockOffsetMs: number): string {
  if (!Number.isFinite(expiresAtMs)) return '短期有效'
  const remainingSec = Math.max(0, Math.round((expiresAtMs - (Date.now() + clockOffsetMs)) / 1000))
  const mins = Math.floor(remainingSec / 60)
  const secs = remainingSec % 60
  return `${mins}分${secs < 10 ? '0' : ''}${secs}秒`
}

function statusBadgeMeta(state: HubServerProfile['connectionState']): {
  label: string
  cls: string
  isException: boolean
} {
  switch (state) {
    case 'connected':
      return {
        label: '已连接',
        cls: 'text-ink-muted',
        isException: false
      }
    case 'probing':
      return {
        label: '探测中…',
        cls: 'text-ink-muted',
        isException: false
      }
    case 'offline':
      return {
        label: '已离线',
        cls: 'rounded-full bg-status-attention/15 px-2 py-0.5 text-status-attention-ink',
        isException: true
      }
    case 'reauth_required':
      return {
        label: '需重新验证',
        cls: 'rounded-full bg-status-attention/15 px-2 py-0.5 text-status-attention-ink',
        isException: true
      }
    case 'revoked':
      return {
        label: '已撤权',
        cls: 'rounded-full bg-status-error/12 px-2 py-0.5 text-status-error-ink',
        isException: true
      }
    case 'error':
      return {
        label: '连接异常',
        cls: 'rounded-full bg-status-error/12 px-2 py-0.5 text-status-error-ink',
        isException: true
      }
    default:
      return {
        label: '待配对',
        cls: 'text-ink-muted',
        isException: false
      }
  }
}

export function ServerConnectionPanel({
  compact = false,
  onConnected,
  className
}: ServerConnectionPanelProps) {
  const profiles = useHubConnectionStore((s) => s.profiles)
  const activeProfileId = useHubConnectionStore((s) => s.activeProfileId)
  const activeAccountId = useHubConnectionStore((s) => s.activeAccountId)
  const scopedData = useHubConnectionStore((s) => s.scopedData)
  const wsStatus = useHubConnectionStore((s) => s.wsStatus)
  const pendingSwitch = useHubConnectionStore((s) => s.pendingSwitch)
  const pendingEndpointMigration = useHubConnectionStore((s) => s.pendingEndpointMigration)

  const submitServerEndpoint = useHubConnectionStore((s) => s.submitServerEndpoint)
  const confirmPendingEndpointMigration = useHubConnectionStore(
    (s) => s.confirmPendingEndpointMigration
  )
  const cancelPendingEndpointMigration = useHubConnectionStore(
    (s) => s.cancelPendingEndpointMigration
  )
  const requestRevertProfileEndpoint = useHubConnectionStore(
    (s) => s.requestRevertProfileEndpoint
  )
  const removeProfile = useHubConnectionStore((s) => s.removeProfile)
  const deleteEndedLogins = useHubConnectionStore((s) => s.deleteEndedLogins)
  const probeProfile = useHubConnectionStore((s) => s.probeProfile)
  const pairWithServer = useHubConnectionStore((s) => s.pairWithServer)
  const loginWithPassword = useHubConnectionStore((s) => s.loginWithPassword)
  const completeMandatoryPasswordChange = useHubConnectionStore(
    (s) => s.completeMandatoryPasswordChange
  )
  const logoutCurrentUser = useHubConnectionStore((s) => s.logoutCurrentUser)
  const requestSwitchTarget = useHubConnectionStore((s) => s.requestSwitchTarget)
  const confirmPendingSwitch = useHubConnectionStore((s) => s.confirmPendingSwitch)
  const cancelPendingSwitch = useHubConnectionStore((s) => s.cancelPendingSwitch)
  const disconnectActive = useHubConnectionStore((s) => s.disconnectActive)
  const reconnectActive = useHubConnectionStore((s) => s.reconnectActive)
  const refreshActiveToken = useHubConnectionStore((s) => s.refreshActiveToken)
  const revokeCurrentDevice = useHubConnectionStore((s) => s.revokeCurrentDevice)
  const clearReauthScopeAndSwitch = useHubConnectionStore((s) => s.clearReauthScopeAndSwitch)

  const sameOriginUrl = useMemo(() => detectSameOriginServerUrl(), [])
  const defaultServerUrl = sameOriginUrl ?? 'http://127.0.0.1:18741'

  const [editingId, setEditingId] = useState<string | null>(null)
  const [displayName, setDisplayName] = useState('')
  const [endpointUrl, setEndpointUrl] = useState(defaultServerUrl)
  const [formError, setFormError] = useState<string | null>(null)
  const [formInfo, setFormInfo] = useState<string | null>(null)
  const [submittingForm, setSubmittingForm] = useState(false)
  const [migrationBusy, setMigrationBusy] = useState(false)
  const [migrationError, setMigrationError] = useState<string | null>(null)
  const [revertBusyProfileId, setRevertBusyProfileId] = useState<string | null>(null)
  const [busyProfileId, setBusyProfileId] = useState<string | null>(null)

  const [pairingProfileId, setPairingProfileId] = useState<string | null>(null)
  const [authMode, setAuthMode] = useState<'password' | 'pairing'>('password')
  const [pairingToken, setPairingToken] = useState('')
  const [deviceName, setDeviceName] = useState('BotArk Web 浏览器')
  const [pairingError, setPairingError] = useState<string | null>(null)
  const [pairingBusy, setPairingBusy] = useState(false)
  const pendingOAuth = useRef<AbortController | null>(null)
  const [oauthBusy, setOAuthBusy] = useState(false)
  const [oauthError, setOAuthError] = useState<string | null>(null)
  const desktop = Boolean(getDesktopServerProfilesBridge())
  const endpoint = profiles.find(p => p.id === pairingProfileId)?.endpointUrl

  useEffect(() => {
    setOAuthError(null)
    setOAuthBusy(false)
    return () => {
      pendingOAuth.current?.abort()
      pendingOAuth.current = null
    }
  }, [pairingProfileId, authMode, endpoint])

  const startOAuth = async (profile: HubServerProfile, provider: HubOAuthProvider) => {
    if (pendingOAuth.current) return
    if (!desktop || !profile.hubId || !profile.endpointUrl.startsWith('https://')) {
      setOAuthError('外部登录需要已验证的 HTTPS 服务器。')
      return
    }
    const controller = new AbortController()
    pendingOAuth.current = controller
    setOAuthBusy(true)
    setOAuthError(null)
    try {
      const result = await useHubConnectionStore.getState().signIn(profile.id, {
        hubId: profile.hubId, endpointUrl: profile.endpointUrl, provider, signal: controller.signal
      })
      if (controller.signal.aborted) return
      if (!result.ok || result.mustChangePassword) {
        setOAuthError(result.ok ? '请先使用密码登录并完成改密。' : result.error)
        return
      }
      setPairingProfileId(null)
      onConnected?.()
    } catch (error) {
      if (!controller.signal.aborted) {
        const info = extractAuthErrorFromUnknown(error)
        setOAuthError(info.title + ' · ' + (info.guidance ?? info.message))
      }
    } finally {
      if (pendingOAuth.current === controller) {
        pendingOAuth.current = null
        setOAuthBusy(false)
      }
    }
  }

  const pendingPasswordChangeRef = useRef<{ profileId: string; accountId: string } | null>(null)
  const autoProbedSameOriginRef = useRef(false)
  const clientBuild = getClientWebBuildInfo()

  // When served by a same-origin Hub proxy (e.g. http://127.0.0.1:18842 or HTTPS),
  // auto-detect and probe it once when no profile exists yet, without blocking manual servers.
  useEffect(() => {
    if (autoProbedSameOriginRef.current || !sameOriginUrl) return
    autoProbedSameOriginRef.current = true
    const normalizedSameOrigin = normalizeServerUrl(sameOriginUrl)
    const canonicalSameOrigin = normalizedSameOrigin.ok
      ? normalizedSameOrigin.endpointUrl
      : sameOriginUrl
    const existing = useHubConnectionStore.getState().profiles.find((p) => {
      const normalized = normalizeServerUrl(p.endpointUrl)
      return (normalized.ok ? normalized.endpointUrl : p.endpointUrl) === canonicalSameOrigin
    })
    if (existing) {
      if (existing.accounts.length === 0) {
        setPairingProfileId(existing.id)
        setAuthMode(existing.userAuthEnabled ? 'password' : 'pairing')
      }
      return
    }
    if (useHubConnectionStore.getState().profiles.length > 0) return

    let cancelled = false
    void fetch(`${sameOriginUrl}/api/hub/v1/health?clientVersion=${encodeURIComponent(WEB_HUB_CLIENT_VERSION)}`, {
      method: 'GET',
      cache: 'no-store'
    })
      .then(async (res) => {
        if (!res.ok || cancelled) return
        const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
        if (!body || body['ok'] !== true || !body['hubId'] || cancelled) return
        const saved = useHubConnectionStore.getState().addOrUpdateProfile({
          displayName: `当前同源服务器 (${String(body['hubId'])})`,
          endpointUrl: sameOriginUrl
        })
        if (!saved.ok || cancelled) return
        const probed = await useHubConnectionStore.getState().probeProfile(saved.profileId)
        if (!probed.ok || cancelled) return
        const fresh = useHubConnectionStore
          .getState()
          .profiles.find((p) => p.id === saved.profileId)
        setPairingProfileId(saved.profileId)
        setAuthMode(fresh?.userAuthEnabled ? 'password' : 'pairing')
      })
      .catch(() => {
        /* standalone Vite dev server without co-located Hub: ignore silently */
      })

    return () => {
      cancelled = true
    }
  }, [sameOriginUrl])

  const openAuthForProfile = (profile: HubServerProfile, forceOpen = false) => {
    const nextId = !forceOpen && pairingProfileId === profile.id ? null : profile.id
    setPairingProfileId(nextId)
    setPairingError(null)
    if (nextId) {
      setAuthMode(profile.userAuthEnabled ? 'password' : 'pairing')
    }
  }

  useEffect(() => {
    setMigrationError(null)
    setMigrationBusy(false)
  }, [pendingEndpointMigration])

  const handleSaveAndProbe = async (e: FormEvent) => {
    e.preventDefault()
    if (submittingForm) return
    setFormError(null)
    setFormInfo(null)
    setMigrationError(null)
    setSubmittingForm(true)
    const result = await submitServerEndpoint({
      id: editingId ?? undefined,
      displayName: displayName.trim(),
      endpointUrl
    })
    setSubmittingForm(false)

    if (!result.ok) {
      setFormError(result.error)
      return
    }

    if (
      result.outcome === 'same_hub_conflict' ||
      result.outcome === 'tls_downgrade_confirmation'
    ) {
      return
    }

    setEditingId(null)
    setDisplayName('')
    const fresh = useHubConnectionStore.getState().profiles.find((p) => p.id === result.profileId)
    if (result.outcome === 'already_configured') {
      setFormInfo(
        `该服务器地址已配置在「${fresh?.displayName ?? endpointUrl.trim()}」中，已保留现有账号会话；可直接在下方登录或配对同域名下的其他账号。`
      )
      setPairingProfileId(result.profileId)
      setAuthMode(fresh?.userAuthEnabled ? 'password' : 'pairing')
      setPairingError(null)
      return
    }

    if (!fresh || fresh.accounts.length === 0) {
      setPairingProfileId(result.profileId)
      setAuthMode(fresh?.userAuthEnabled ? 'password' : 'pairing')
      setPairingError(null)
    }
  }

  const handleConfirmMigration = async (options?: {
    readonly targetEndpointUrl?: string
    readonly allowExplicitLoopbackDowngrade?: boolean
    readonly updateDisplayName?: boolean
  }) => {
    if (migrationBusy) return
    setMigrationBusy(true)
    setMigrationError(null)
    const res = await confirmPendingEndpointMigration(options)
    setMigrationBusy(false)
    if (!res.ok) {
      setMigrationError(res.error)
      return
    }
    setEditingId(null)
    setDisplayName('')
    setFormError(null)
    setFormInfo(null)
    const fresh = useHubConnectionStore.getState().profiles.find((p) => p.id === res.profileId)
    if (fresh && fresh.accounts.length === 0) {
      setPairingProfileId(res.profileId)
      setAuthMode(fresh.userAuthEnabled ? 'password' : 'pairing')
      setPairingError(null)
    }
  }

  const handleCancelMigration = () => {
    cancelPendingEndpointMigration()
    setMigrationError(null)
  }

  const handleRevertEndpoint = async (profileId: string) => {
    if (revertBusyProfileId) return
    setRevertBusyProfileId(profileId)
    setFormError(null)
    const res = await requestRevertProfileEndpoint(profileId)
    setRevertBusyProfileId(null)
    if (!res.ok) {
      setFormError(res.error)
    }
  }

  const handleStartEdit = (profile: HubServerProfile) => {
    setEditingId(profile.id)
    setDisplayName(profile.displayName)
    setEndpointUrl(profile.endpointUrl)
    setFormError(null)
    setFormInfo(null)
  }

  const handleCompletePairing = async (e: FormEvent, profileId: string) => {
    e.preventDefault()
    if (!pairingToken.trim()) {
      setPairingError('请输入服务器签发的一次性配对码（hubpair_...）')
      return
    }
    setPairingBusy(true)
    setPairingError(null)
    const res = await pairWithServer(profileId, {
      pairingToken: pairingToken.trim(),
      deviceName: deviceName.trim() || 'BotArk Web 浏览器'
    })
    setPairingBusy(false)
    if (!res.ok) {
      setPairingError(res.error)
      return
    }
    setPairingToken('')
    setPairingProfileId(null)
    onConnected?.()
  }

  return (
    <div className={cn('space-y-5', className)} data-testid="server-connection-panel">
      {/* Unsynced outbox switch confirmation banner */}
      {pendingSwitch && (
        <div
          role="alertdialog"
          aria-label="切换服务器未同步确认"
          data-testid="unsynced-switch-confirm"
          className="rounded-2xl border border-status-attention/40 bg-status-attention/10 p-4"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-attention-ink" aria-hidden />
            <div className="min-w-0 flex-1 space-y-2">
              <p className="text-[13px] font-semibold text-ink">
                当前服务器有 {pendingSwitch.unsyncedCount} 条未同步的离线待发消息
              </p>
              <p className="text-[12px] leading-relaxed text-ink-secondary">
                正在从 <strong>{pendingSwitch.fromLabel}</strong> 切换至{' '}
                <strong>{pendingSwitch.toLabel}</strong>。BotArk 严格执行按{' '}
                <code className="rounded bg-main px-1 py-0.5 font-mono text-[11px]">
                  (hubId, accountId)
                </code>{' '}
                分桶隔离策略：未发消息将安全留在原服务器队列中，绝不会自动迁移或泄漏到新服务器。
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  size="sm"
                  data-testid="confirm-switch-server"
                  onClick={() => {
                    void confirmPendingSwitch().then(() => onConnected?.())
                  }}
                >
                  确认切换（保留原队列）
                </Button>
                <Button size="sm" variant="secondary" onClick={cancelPendingSwitch}>
                  取消切换
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Same-Hub Endpoint Migration / TLS Downgrade Confirmation Banner (RHEA-759) */}
      {pendingEndpointMigration && (() => {
        const m = pendingEndpointMigration
        const normEq = (a: string | null | undefined, b: string | null | undefined): boolean => {
          if (!a || !b) return false
          const na = normalizeServerUrl(a)
          const nb = normalizeServerUrl(b)
          const ka = (na.ok ? na.endpointUrl : a.trim().replace(/\/+$/, '')).toLowerCase()
          const kb = (nb.ok ? nb.endpointUrl : b.trim().replace(/\/+$/, '')).toLowerCase()
          return ka === kb
        }
        const canonicalEqualsExisting = normEq(m.canonicalPublicOrigin, m.existingEndpointUrl)
        const canonicalEqualsCandidate = normEq(m.canonicalPublicOrigin, m.candidateEndpointUrl)
        const isDowngradeMode =
          m.mode === 'edit_tls_downgrade' || m.mode === 'revert_tls_downgrade'

        return (
          <div
            role="alertdialog"
            aria-label="同一 Hub 服务器地址迁移确认"
            data-testid="endpoint-migration-confirm"
            className="rounded-2xl border border-status-attention/40 bg-status-attention/10 p-4"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle
                className="mt-0.5 size-4 shrink-0 text-status-attention-ink"
                aria-hidden
              />
              <div className="min-w-0 flex-1 space-y-2.5">
                <p className="text-[13px] font-semibold text-ink">
                  {m.mode === 'same_hub_add_conflict'
                    ? `检测到同一 Hub（${m.hubId}）的不同服务器地址`
                    : m.mode === 'revert_tls_downgrade'
                      ? `恢复原地址将从 HTTPS 回退到本地明文回环`
                      : `检测到从 HTTPS 降级为明文 HTTP 回环地址`}
                </p>

                <p className="text-[12px] leading-relaxed text-ink-secondary">
                  {m.mode === 'same_hub_add_conflict' ? (
                    <>
                      你输入的地址与已保存的服务器 <strong>{m.existingDisplayName}</strong> 返回了相同的
                      Hub ID（<code className="rounded bg-main px-1 py-0.5 font-mono text-[11px]">{m.hubId}</code>
                      ）。为避免静默去重丢失新地址，也避免自动合并不同账号、覆盖会话、迁移密钥或降级 TLS，系统未创建重复条目。
                    </>
                  ) : (
                    <>
                      服务器 <strong>{m.existingDisplayName}</strong> 当前已启用 HTTPS，目标地址{' '}
                      <code className="rounded bg-main px-1 py-0.5 font-mono text-[11px]">
                        {m.candidateEndpointUrl}
                      </code>{' '}
                      为本地明文回环地址。为防止降级 TLS，默认建议保持 HTTPS 地址。
                    </>
                  )}
                </p>

                <div className="space-y-1.5 rounded-xl border border-line bg-main/85 px-3 py-2.5 text-[12px]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-ink-muted">当前服务器地址</span>
                    <span className="font-mono text-ink" data-testid="migration-existing-url">
                      {m.existingEndpointUrl}
                      {m.existingAccountCount > 0 ? `（保留 ${m.existingAccountCount} 个账号会话）` : ''}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-ink-muted">本次目标地址</span>
                    <span className="font-mono text-ink" data-testid="migration-candidate-url">
                      {m.candidateEndpointUrl}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-ink-muted">服务端可信规范地址（publicOrigin）</span>
                    {m.canonicalPublicOrigin ? (
                      <span
                        className="inline-flex flex-wrap items-center gap-1.5 font-mono text-ink"
                        data-testid="migration-canonical-origin"
                      >
                        {m.canonicalPublicOrigin}
                        {m.publicOriginTrustSource === 'existing_verified' ? (
                          <span className="rounded-full bg-accent-600/12 px-1.5 py-0.5 font-sans text-[10.5px] font-semibold text-accent-600">
                            推荐 · 原服务器已核验
                          </span>
                        ) : m.publicOriginTrustSource === 'conflict' ? (
                          <span className="rounded-full bg-status-attention/20 px-1.5 py-0.5 font-sans text-[10.5px] font-semibold text-status-attention-ink">
                            原服务器声明
                          </span>
                        ) : (
                          <span className="rounded-full bg-status-attention/15 px-1.5 py-0.5 font-sans text-[10.5px] font-medium text-status-attention-ink">
                            来自新探测地址（请核对域名）
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="text-ink-muted" data-testid="migration-canonical-origin">
                        服务端未声明可信 HTTPS 规范地址
                      </span>
                    )}
                  </div>
                </div>

                {m.publicOriginConflict && m.candidateCanonicalPublicOrigin && (
                  <p
                    role="alert"
                    data-testid="migration-public-origin-conflict"
                    className="rounded-xl border border-status-error/25 bg-status-error/8 px-3 py-2 text-[12px] text-status-error-ink"
                  >
                    安全告警：新探测地址声明的规范地址（
                    <code className="font-mono">{m.candidateCanonicalPublicOrigin}</code>
                    ）与原服务器已核验的规范地址（
                    <code className="font-mono">{m.existingCanonicalPublicOrigin}</code>
                    ）不一致！为防止令牌外泄，系统未将其标为推荐，请务必核实域名真实性。
                  </p>
                )}

                {m.mode === 'same_hub_add_conflict' && m.candidateIsTlsDowngrade && (
                  <p
                    role="alert"
                    data-testid="migration-tls-downgrade-warning"
                    className="rounded-xl border border-status-error/25 bg-status-error/8 px-3 py-2 text-[12px] text-status-error-ink"
                  >
                    当前服务器已使用 HTTPS，为防止降级 TLS，已禁止使用明文 HTTP 地址覆盖现有服务器配置。
                  </p>
                )}

                {m.mode === 'same_hub_add_conflict' &&
                  m.canonicalPublicOrigin &&
                  canonicalEqualsExisting && (
                    <p className="text-[11.5px] text-ink-secondary">
                      现有服务器已经指向服务端推荐的规范地址（
                      <code className="font-mono">{m.canonicalPublicOrigin}</code>）。
                    </p>
                  )}

                <p className="text-[11.5px] text-ink-muted">
                  更新地址仅切换该 Hub 的连接端点并自动重连实时同步，不合并不同账号、不覆盖会话、不迁移密钥；原地址将保留以便随时恢复。
                </p>

                {migrationError && (
                  <p
                    role="alert"
                    data-testid="endpoint-migration-error"
                    className="rounded-xl border border-status-error/25 bg-status-error/8 px-3 py-2 text-[12px] text-status-error-ink"
                  >
                    {migrationError}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  {m.mode === 'same_hub_add_conflict' && !m.candidateIsTlsDowngrade && (
                    <>
                      {m.canonicalPublicOrigin && !canonicalEqualsExisting && !canonicalEqualsCandidate ? (
                        <>
                          <Button
                            size="sm"
                            disabled={migrationBusy}
                            data-testid="confirm-endpoint-migration-recommended"
                            onClick={() =>
                              void handleConfirmMigration({
                                targetEndpointUrl: m.canonicalPublicOrigin!
                              })
                            }
                          >
                            {migrationBusy
                              ? '验证并更新中…'
                              : `更新现有服务器地址为推荐规范地址（${m.canonicalPublicOrigin}）`}
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={migrationBusy}
                            data-testid="confirm-endpoint-migration-candidate"
                            onClick={() =>
                              void handleConfirmMigration({
                                targetEndpointUrl: m.candidateEndpointUrl
                              })
                            }
                          >
                            改用本次输入地址（{m.candidateEndpointUrl}）
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={migrationBusy}
                            data-testid="cancel-endpoint-migration"
                            onClick={handleCancelMigration}
                          >
                            取消
                          </Button>
                        </>
                      ) : m.canonicalPublicOrigin && canonicalEqualsExisting ? (
                        <>
                          <Button
                            size="sm"
                            disabled={migrationBusy}
                            data-testid="cancel-endpoint-migration"
                            onClick={handleCancelMigration}
                          >
                            保持当前规范地址（取消）
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={migrationBusy}
                            data-testid="confirm-endpoint-migration-candidate"
                            onClick={() =>
                              void handleConfirmMigration({
                                targetEndpointUrl: m.candidateEndpointUrl
                              })
                            }
                          >
                            {migrationBusy
                              ? '验证并更新中…'
                              : `仍更新现有服务器地址为 ${m.candidateEndpointUrl}`}
                          </Button>
                        </>
                      ) : (
                        <>
                          <Button
                            size="sm"
                            disabled={migrationBusy}
                            data-testid="confirm-endpoint-migration-recommended"
                            onClick={() =>
                              void handleConfirmMigration({
                                targetEndpointUrl: m.recommendedEndpointUrl ?? m.candidateEndpointUrl
                              })
                            }
                          >
                            {migrationBusy
                              ? '验证并更新中…'
                              : m.canonicalPublicOrigin
                                ? `更新现有服务器地址为 ${m.canonicalPublicOrigin}（推荐）`
                                : `更新现有服务器地址为 ${m.candidateEndpointUrl}`}
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={migrationBusy}
                            data-testid="cancel-endpoint-migration"
                            onClick={handleCancelMigration}
                          >
                            取消
                          </Button>
                        </>
                      )}
                    </>
                  )}

                  {m.mode === 'same_hub_add_conflict' && m.candidateIsTlsDowngrade && (
                    <>
                      {m.canonicalPublicOrigin && !canonicalEqualsExisting && (
                        <Button
                          size="sm"
                          disabled={migrationBusy}
                          data-testid="confirm-endpoint-migration-recommended"
                          onClick={() =>
                            void handleConfirmMigration({
                              targetEndpointUrl: m.canonicalPublicOrigin!
                            })
                          }
                        >
                          {migrationBusy
                            ? '验证并更新中…'
                            : `更新为推荐 HTTPS 地址（${m.canonicalPublicOrigin}）`}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant={m.canonicalPublicOrigin && !canonicalEqualsExisting ? 'secondary' : 'primary'}
                        disabled={migrationBusy}
                        data-testid="cancel-endpoint-migration"
                        onClick={handleCancelMigration}
                      >
                        保持当前 HTTPS 地址（取消）
                      </Button>
                    </>
                  )}

                  {isDowngradeMode && (
                    <>
                      <Button
                        size="sm"
                        disabled={migrationBusy}
                        data-testid="cancel-endpoint-migration"
                        onClick={handleCancelMigration}
                      >
                        保持当前 HTTPS 地址（取消）
                      </Button>
                      {m.canonicalPublicOrigin && !canonicalEqualsExisting && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={migrationBusy}
                          data-testid="confirm-endpoint-migration-recommended"
                          onClick={() =>
                            void handleConfirmMigration({
                              targetEndpointUrl: m.canonicalPublicOrigin!
                            })
                          }
                        >
                          改用推荐 HTTPS 地址（{m.canonicalPublicOrigin}）
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={migrationBusy}
                        data-testid="confirm-explicit-loopback-revert"
                        onClick={() =>
                          void handleConfirmMigration({
                            targetEndpointUrl: m.candidateEndpointUrl,
                            allowExplicitLoopbackDowngrade: true,
                            updateDisplayName: m.mode === 'edit_tls_downgrade'
                          })
                        }
                      >
                        {migrationBusy ? '验证并回退中…' : '确认回退到本地回环地址'}
                      </Button>
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        )
      })()}

      {/* Add / Edit Server Form */}
      <form
        onSubmit={(e) => void handleSaveAndProbe(e)}
        className="rounded-2xl border border-line bg-surface p-4 shadow-soft"
        data-testid="add-server-form"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Server className="size-4 text-ink-secondary" aria-hidden />
            <h2 className="text-[14px] font-semibold text-ink">
              {editingId ? '编辑服务器' : '连接服务器'}
            </h2>
          </div>
          {editingId && (
            <button
              type="button"
              onClick={() => {
                setEditingId(null)
                setDisplayName('')
                setEndpointUrl(defaultServerUrl)
              }}
              className="text-[12px] text-ink-muted hover:text-ink"
            >
              取消编辑
            </button>
          )}
        </div>

        <div className={cn('mt-3.5 grid gap-3', compact ? 'grid-cols-1' : 'sm:grid-cols-2')}>
          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-ink-secondary">服务器名称</span>
            <input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="例如：工作服务器 Hub A"
              data-testid="server-name-input"
              className="h-10 w-full rounded-xl border border-line bg-main px-3 text-[13px] text-ink placeholder:text-ink-faint focus:border-accent-500"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-ink-secondary">服务器地址</span>
            <input
              type="url"
              required
              value={endpointUrl}
              onChange={(e) => setEndpointUrl(e.target.value)}
              placeholder={defaultServerUrl}
              data-testid="server-url-input"
              className="h-10 w-full rounded-xl border border-line bg-main px-3 font-mono text-[12.5px] text-ink placeholder:text-ink-faint focus:border-accent-500"
            />
          </label>
        </div>

        {formError && (
          <p
            role="alert"
            data-testid="server-form-error"
            className="mt-2.5 rounded-xl border border-status-error/25 bg-status-error/8 px-3 py-2 text-[12px] text-status-error-ink"
          >
            {formError}
          </p>
        )}

        {formInfo && (
          <p
            role="status"
            data-testid="server-form-info"
            className="mt-2.5 rounded-xl border border-accent-300/60 bg-accent-50/70 px-3 py-2 text-[12px] text-ink-secondary"
          >
            {formInfo}
          </p>
        )}

        <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11.5px] text-ink-muted">
            <ShieldCheck className="size-3.5 text-ink-muted" aria-hidden />
            不上传本地密钥与 Cookie
          </span>
          <Button
            type="submit"
            size="sm"
            disabled={submittingForm}
            data-testid="save-and-probe-server-btn"
          >
            {submittingForm ? (
              <RefreshCw className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
            ) : (
              <Plus className="size-3.5" aria-hidden />
            )}
            {submittingForm
              ? '探测中…'
              : editingId
                ? '更新并测试连接'
                : '保存并测试连接'}
          </Button>
        </div>
      </form>

      {/* Saved Servers List */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-[13px] font-semibold text-ink">
            已配置服务器（{profiles.length}）
          </h3>
        </div>

        {profiles.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-line-strong bg-canvas/60 px-5 py-7 text-center">
            <Server className="mx-auto size-6 text-ink-faint" aria-hidden />
            <p className="mt-2 text-[13px] font-medium text-ink-secondary">尚未连接任何服务器</p>
          </div>
        ) : (
          <div className="space-y-3">
            {profiles.map((profile) => {
              const isActiveProfile = profile.id === activeProfileId
              const badge = statusBadgeMeta(profile.connectionState)
              const isPairingOpen = pairingProfileId === profile.id
              const isProbing = busyProfileId === profile.id || profile.connectionState === 'probing'
              const profileOutboxCount = profile.hubId
                ? profile.accounts.reduce(
                    (sum, acc) =>
                      sum + (scopedData[makeHubScopeKey(profile.hubId!, acc.accountId)]?.offlineOutbox.length ?? 0),
                    0
                  )
                : 0
              const hasProfileException =
                badge.isException || Boolean(profile.lastError) || Boolean(profile.undeletedLogins?.length) || profileOutboxCount > 0
              const hubRuntimeLabel =
                profile.hubRuntime === 'rust'
                  ? 'Rust Hub'
                  : profile.hubRuntime === 'ts'
                    ? 'TS Hub'
                    : profile.hubRuntime
                      ? `${profile.hubRuntime} Hub`
                      : '未上报'

              return (
                <CollapsibleSection
                  key={profile.id}
                  id={`hub-server:${profile.hubId ?? profile.id}`}
                  testId={`server-card-${profile.hubId ?? profile.id}`}
                  highlighted={isActiveProfile}
                  defaultOpen={isActiveProfile || hasProfileException || isPairingOpen}
                  keepMounted
                  dataAttributes={{
                    'data-active-hub': isActiveProfile ? 'true' : 'false',
                    'data-hub-connection-state': profile.connectionState
                  }}
                  leading={
                    <span
                      aria-hidden
                      className={cn(
                        'size-2 shrink-0 rounded-full',
                        profile.connectionState === 'connected'
                          ? 'bg-status-online'
                          : profile.connectionState === 'offline' ||
                              profile.connectionState === 'reauth_required'
                            ? 'bg-status-attention'
                            : profile.connectionState === 'error' || profile.connectionState === 'revoked'
                              ? 'bg-status-error'
                              : 'bg-status-offline'
                      )}
                    />
                  }
                  title={profile.displayName}
                  subtitle={profile.endpointUrl}
                  badge={
                    <>
                      {!badge.isException && (
                        <span
                          className={cn(
                            'inline-flex items-center gap-1 text-[11.5px] font-medium',
                            badge.cls
                          )}
                        >
                          {profile.connectionState === 'connected' ? (
                            <Wifi className="size-3" aria-hidden />
                          ) : (
                            <WifiOff className="size-3" aria-hidden />
                          )}
                          {badge.label}
                        </span>
                      )}
                      {isActiveProfile && (
                        <span
                          data-testid={`active-hub-badge-${profile.hubId ?? profile.id}`}
                          className="rounded-full bg-accent-600/12 px-2 py-0.5 text-[10.5px] font-semibold text-accent-600"
                        >
                          当前激活 Hub
                        </span>
                      )}
                    </>
                  }
                  exceptionSummary={
                    hasProfileException ? (
                      <span className="inline-flex flex-wrap items-center gap-1">
                        {badge.isException && (
                          <span
                            className={cn(
                              'inline-flex items-center gap-1 text-[11px] font-medium',
                              badge.cls
                            )}
                          >
                            <WifiOff className="size-3" aria-hidden />
                            {badge.label}
                          </span>
                        )}
                        {profileOutboxCount > 0 && (
                          <span className="rounded-full bg-status-attention/15 px-1.5 py-0.5 text-[10.5px] font-medium text-status-attention-ink">
                            待发 {profileOutboxCount}
                          </span>
                        )}
                      </span>
                    ) : undefined
                  }
                  headerActions={
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={isProbing}
                        data-testid={`probe-server-${profile.hubId ?? profile.id}`}
                        onClick={() => {
                          setBusyProfileId(profile.id)
                          void probeProfile(profile.id).finally(() => setBusyProfileId(null))
                        }}
                      >
                        <RefreshCw className={cn('size-3.5', isProbing && 'animate-spin motion-reduce:animate-none')} aria-hidden />
                        测连
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        data-testid={`open-pair-server-${profile.hubId ?? profile.id}`}
                        onClick={() => openAuthForProfile(profile)}
                      >
                        <KeyRound className="size-3.5" aria-hidden />
                        登录 / 配对
                      </Button>
                      <button
                        type="button"
                        aria-label="编辑服务器"
                        onClick={() => handleStartEdit(profile)}
                        className="press-icon grid size-8 place-items-center rounded-lg border border-line text-ink-secondary hover:bg-hover hover:text-ink"
                      >
                        <Pencil className="size-3.5" aria-hidden />
                      </button>
                      <button
                        type="button"
                        aria-label="删除本机服务器配置"
                        data-testid={`delete-server-${profile.hubId ?? profile.id}`}
                        onClick={() => void removeProfile(profile.id)}
                        className="press-icon grid size-8 place-items-center rounded-lg border border-line text-ink-secondary hover:border-status-error/40 hover:bg-status-error/8 hover:text-status-error-ink"
                      >
                        <Trash2 className="size-3.5" aria-hidden />
                      </button>
                    </div>
                  }
                  className="bg-main"
                  bodyClassName="p-4 pt-3"
                >
                  {/* Health & Handshake Metadata (clearly separates Hub Engine/Version/SHA/UpdatedAt vs Frontend Build) */}
                  {profile.hubId && (
                    <div className="grid grid-cols-2 gap-2 rounded-xl bg-sunken px-3 py-2 text-[11.5px] sm:grid-cols-3 lg:grid-cols-6">
                      <div>
                        <span className="block text-[10.5px] text-ink-muted">Hub 标识</span>
                        <span className="font-mono font-medium text-ink">{profile.hubId}</span>
                      </div>
                      <div>
                        <span className="block text-[10.5px] text-ink-muted">协议 / 延迟</span>
                        <span className="font-medium text-ink tabular-nums">
                          {profile.protocolVersion ?? '-'} · {profile.latencyMs ?? '-'}ms
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10.5px] text-ink-muted">版本兼容</span>
                        <span
                          className={cn(
                            'inline-flex items-center gap-1 font-medium',
                            profile.compatibility?.compatible !== false
                              ? 'text-ink'
                              : 'text-status-attention-ink'
                          )}
                        >
                          {profile.compatibility?.compatible === false && (
                            <CheckCircle2 className="size-3" aria-hidden />
                          )}
                          {profile.compatibility?.mode === 'full'
                            ? `兼容 (>=${profile.minClientVersion})`
                            : profile.compatibility?.mode ?? `>=${profile.minClientVersion}`}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10.5px] text-ink-muted">时钟偏移校准</span>
                        <span className="inline-flex items-center gap-1 font-medium text-ink">
                          <Clock3 className="size-3 text-ink-muted" aria-hidden />
                          {formatClockOffset(profile.clockOffsetMs)}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10.5px] text-ink-muted">Hub 引擎 / 版本</span>
                        <span
                          data-testid="hub-build-commit"
                          className="block font-mono font-medium text-ink"
                        >
                          {hubRuntimeLabel} · v{profile.hubVersion ?? '未上报'}
                          {profile.buildCommit ? ` · ${profile.buildCommit}` : ''}
                        </span>
                        <span className="block text-[10px] tabular-nums text-ink-muted">
                          更新：{formatBuildTimestamp(profile.hubUpdatedAt)}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10.5px] text-ink-muted">前端构建（Web）</span>
                        <span
                          data-testid="server-panel-web-build"
                          className="block font-mono font-medium text-ink"
                        >
                          v{clientBuild.appVersion} · {clientBuild.buildCommit}
                        </span>
                        <span className="block text-[10px] tabular-nums text-ink-muted">
                          构建：{formatBuildTimestamp(clientBuild.builtAt)}
                        </span>
                      </div>
                    </div>
                  )}

                  {profile.previousEndpointUrl &&
                    profile.previousEndpointUrl !== profile.endpointUrl && (
                      <div
                        data-testid={`previous-endpoint-row-${profile.hubId ?? profile.id}`}
                        className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-canvas/60 px-3 py-2 text-[11.5px]"
                      >
                        <span className="min-w-0 truncate text-ink-secondary">
                          可逆配置 · 上次地址：
                          <code className="ml-1 font-mono text-ink">
                            {profile.previousEndpointUrl}
                          </code>
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={revertBusyProfileId === profile.id}
                          data-testid={`revert-endpoint-${profile.hubId ?? profile.id}`}
                          onClick={() => void handleRevertEndpoint(profile.id)}
                        >
                          <RotateCcw className="size-3" aria-hidden />
                          {revertBusyProfileId === profile.id ? '验证中…' : '恢复原地址'}
                        </Button>
                      </div>
                    )}

                  {profile.lastError && (
                    <p
                      role="alert"
                      className="mt-2.5 rounded-xl border border-status-error/20 bg-status-error/8 px-3 py-2 text-[12px] text-status-error-ink"
                    >
                      {profile.lastError}
                    </p>
                  )}
                  {Boolean(profile.undeletedLogins?.length) && (
                    <div
                      role="alert"
                      data-testid={`undeleted-login-${profile.hubId ?? profile.id}`}
                      className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-error/20 bg-status-error/8 px-3 py-2 text-[12px] text-status-error-ink"
                    >
                      <span>这台电脑保存的登录信息还没有删除。</span>
                      <Button
                        size="sm"
                        variant="secondary"
                        data-testid={`retry-delete-login-${profile.hubId ?? profile.id}`}
                        onClick={() => void deleteEndedLogins(profile.id)}
                      >
                        重试删除
                      </Button>
                    </div>
                  )}

                  {/* Dual-Mode Auth Form: BotArk Account Login OR One-Time Pairing */}
                  {isPairingOpen && (
                    <div
                      data-testid={`pair-form-${profile.hubId ?? profile.id}`}
                      className="mt-3 space-y-3 rounded-xl border border-accent-200 bg-accent-50/60 p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="inline-flex rounded-lg border border-line bg-main p-0.5" role="tablist">
                          <button
                            type="button"
                            role="tab"
                            aria-selected={authMode === 'password'}
                            data-testid="auth-mode-password-tab"
                            onClick={() => {
                              setAuthMode('password')
                              setPairingError(null)
                            }}
                            className={cn(
                              'inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors',
                              authMode === 'password'
                                ? 'bg-ink text-main'
                                : 'text-ink-secondary hover:text-ink'
                            )}
                          >
                            <LogIn className="size-3" aria-hidden />
                            BotArk 账号登录
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={authMode === 'pairing'}
                            data-testid="auth-mode-pairing-tab"
                            onClick={() => {
                              setAuthMode('pairing')
                              setPairingError(null)
                            }}
                            className={cn(
                              'inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors',
                              authMode === 'pairing'
                                ? 'bg-ink text-main'
                                : 'text-ink-secondary hover:text-ink'
                            )}
                          >
                            <Link2 className="size-3" aria-hidden />
                            一次性配对码
                          </button>
                        </div>
                      </div>

                      {authMode === 'password' && oauthError && (
                        <p role="alert" className="text-sm text-status-error-ink">{oauthError}</p>
                      )}
                      {authMode === 'password' && oauthBusy ? (
                        <div className="flex items-center justify-between gap-2 text-sm">
                          <span role="status">请在系统浏览器中完成登录</span>
                          <button type="button" onClick={() => pendingOAuth.current?.abort()}>取消登录</button>
                        </div>
                      ) : authMode === 'password' ? (
                        <DynamicHubLoginForm
                          key={profile.endpointUrl}
                          client={desktop ? desktopAuthClient : undefined}
                          onOAuthNavigate={desktop ? provider => { void startOAuth(profile, provider) } : undefined}
                          compact
                          endpointUrl={profile.endpointUrl}
                          clockOffsetMs={profile.clockOffsetMs}
                          serverDisplayName={profile.displayName}
                          defaultDeviceName={deviceName}
                          onSubmitCredentials={async ({ identifier, password, deviceName: nextDevice }) => {
                            const res = await loginWithPassword(profile.id, {
                              username: identifier,
                              password,
                              deviceName: nextDevice
                            })
                            if (!res.ok) {
                              const { rawCode } = extractAuthErrorFromUnknown(res)
                              return {
                                ok: false,
                                error: res.error,
                                code: res.code ?? rawCode,
                                status: res.status
                              }
                            }
                            if (res.mustChangePassword && res.authForPasswordChange) {
                              pendingPasswordChangeRef.current = {
                                profileId: profile.id,
                                accountId: res.accountId
                              }
                              return {
                                ok: true,
                                mustChangePassword: true,
                                accountLabel: res.accountLabel,
                                authForPasswordChange: res.authForPasswordChange
                              }
                            }
                            pendingPasswordChangeRef.current = null
                            return { ok: true }
                          }}
                          onAuthenticated={async () => {
                            const pending = pendingPasswordChangeRef.current
                            pendingPasswordChangeRef.current = null
                            if (pending) {
                              await completeMandatoryPasswordChange(
                                pending.profileId,
                                pending.accountId
                              )
                            }
                            setPairingProfileId(null)
                            onConnected?.()
                          }}
                          onCancelPasswordGate={() => {
                            pendingPasswordChangeRef.current = null
                            void logoutCurrentUser()
                          }}
                          onCancel={() => setPairingProfileId(null)}
                        />
                      ) : (
                        <form
                          onSubmit={(e) => void handleCompletePairing(e, profile.id)}
                          data-testid="pairing-token-form"
                          className="space-y-2.5"
                        >
                          <div className="grid gap-2 sm:grid-cols-2">
                            <input
                              type="text"
                              value={pairingToken}
                              onChange={(e) => setPairingToken(e.target.value)}
                              placeholder="粘贴一次性配对码（hubpair_...）"
                              data-testid="pairing-token-input"
                              className="h-9 rounded-lg border border-line bg-main px-2.5 font-mono text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
                            />
                            <input
                              type="text"
                              value={deviceName}
                              onChange={(e) => setDeviceName(e.target.value)}
                              placeholder="设备名称（如 Chrome Web）"
                              data-testid="pairing-device-name-input"
                              className="h-9 rounded-lg border border-line bg-main px-2.5 text-[12.5px] text-ink placeholder:text-ink-faint focus:border-accent-500"
                            />
                          </div>
                          {pairingError && (
                            <p role="alert" data-testid="auth-form-error" className="text-[12px] text-status-error-ink">
                              {pairingError}
                            </p>
                          )}
                          <div className="flex items-center justify-end gap-2">
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              onClick={() => setPairingProfileId(null)}
                            >
                              取消
                            </Button>
                            <Button
                              type="submit"
                              size="sm"
                              disabled={pairingBusy}
                              data-testid="submit-pairing-btn"
                            >
                              <PlugZap className="size-3.5" aria-hidden />
                              {pairingBusy ? '配对中…' : '完成配对并连接'}
                            </Button>
                          </div>
                        </form>
                      )}
                    </div>
                  )}

                  {/* Paired Accounts under this Server */}
                  {profile.accounts.length > 0 && (
                    <div className="mt-3 space-y-2 border-t border-line pt-3">
                      <p className="text-[11.5px] font-medium text-ink-muted">
                        已登录账号
                      </p>
                      {profile.accounts.map((acc) => {
                        const isCurrent = isActiveProfile && activeAccountId === acc.accountId
                        const scopeKey = profile.hubId
                          ? makeHubScopeKey(profile.hubId, acc.accountId)
                          : null
                        const outboxCount = scopeKey
                          ? (scopedData[scopeKey]?.offlineOutbox.length ?? 0)
                          : 0
                        const scope = scopeKey ? scopedData[scopeKey] : undefined
                        const authMe = scopeKey ? scopedData[scopeKey]?.authMe : null
                        const authDevices = scopeKey ? (scopedData[scopeKey]?.authDevices ?? []) : []
                        const userInfo = authMe?.user ?? acc.user ?? null

                        return (
                          <div
                            key={acc.accountId}
                            data-testid={`paired-account-${profile.hubId ?? profile.id}-${acc.accountId}`}
                            className={cn(
                              'space-y-2.5 rounded-xl border px-3 py-2.5',
                              isCurrent
                                ? 'border-accent-300 bg-accent-50/50'
                                : 'border-line bg-canvas/50'
                            )}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-semibold text-ink">
                                  {userInfo ? (
                                    <span className="inline-flex items-center gap-1" data-testid="auth-me-summary">
                                      <UserCheck className="size-3.5 text-ink-muted" aria-hidden />
                                      {userInfo.displayName} (@{userInfo.username})
                                    </span>
                                  ) : (
                                    <span>账号：{acc.accountId}</span>
                                  )}
                                  {isCurrent && (
                                    <span
                                      className={cn(
                                        'text-[11px] font-normal',
                                        wsStatus === 'connected'
                                          ? 'text-ink-muted'
                                          : 'rounded-full bg-status-attention/15 px-2 py-0.5 font-medium text-status-attention-ink'
                                      )}
                                    >
                                      {wsStatus === 'connected' ? '· 实时在线' : `WS · ${hubRealtimeLabel(wsStatus)}`}
                                    </span>
                                  )}
                                  {outboxCount > 0 && (
                                    <span className="rounded-full bg-status-attention/15 px-2 py-0.5 text-[10.5px] font-medium text-status-attention-ink">
                                      离线待发 {outboxCount}
                                    </span>
                                  )}
                                </div>
                                <p className="mt-0.5 text-[11px] text-ink-muted">
                                  {isCurrent && (
                                    <span className="block">
                                      HTTP 最近同步 {scope?.lastSyncedAtMs ? new Date(scope.lastSyncedAtMs).toLocaleTimeString() : '未知'}
                                      {' · '}认证 {acc.authState === 'active' ? '已登录' : acc.authState === 'reauth_required' ? '需重新验证' : '未知'}
                                      {' · '}节点 {scope?.nodes?.length ? `${scope.nodes.filter(n => n.status === 'online').length}/${scope.nodes.length} 在线` : '未知'}
                                    </span>
                                  )}
                                  账号 {acc.accountId} · 设备「{acc.deviceName}」· 短期令牌剩余{' '}
                                  {formatExpiryCountdown(acc.accessExpiresAtMs, profile.clockOffsetMs)}
                                </p>
                              </div>

                              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                {!isCurrent ? (
                                  <Button
                                    size="sm"
                                    data-testid={`switch-to-${profile.hubId ?? profile.id}-${acc.accountId}`}
                                    onClick={() => {
                                      const switched = requestSwitchTarget(profile.id, acc.accountId)
                                      if (switched) onConnected?.()
                                    }}
                                  >
                                    切换使用
                                  </Button>
                                ) : (
                                  <>
                                    {profile.connectionState === 'offline' ? (
                                      <Button
                                        size="sm"
                                        data-testid="reconnect-active-server-btn"
                                        onClick={() => void reconnectActive()}
                                      >
                                        重连并补发
                                      </Button>
                                    ) : (
                                      <Button
                                        size="sm"
                                        variant="secondary"
                                        data-testid="disconnect-active-server-btn"
                                        onClick={disconnectActive}
                                      >
                                        断开
                                      </Button>
                                    )}
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      data-testid="refresh-token-btn"
                                      onClick={() => void refreshActiveToken()}
                                    >
                                      刷新令牌
                                    </Button>
                                    {(profile.userAuthEnabled || acc.authMode === 'user_password') && (
                                      <Button
                                        size="sm"
                                        variant="secondary"
                                        data-testid="logout-user-btn"
                                        onClick={() => void logoutCurrentUser()}
                                      >
                                        <LogOut className="size-3.5" aria-hidden />
                                        退出登录
                                      </Button>
                                    )}
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      data-testid="revoke-current-device-btn"
                                      className="text-status-error-ink hover:border-status-error/40 hover:bg-status-error/10"
                                      onClick={() => void revokeCurrentDevice()}
                                    >
                                      <ShieldOff className="size-3.5" aria-hidden />
                                      撤权清退
                                    </Button>
                                  </>
                                )}
                              </div>
                            </div>

                            {acc.authState === 'reauth_required' && (
                              <div
                                role="alert"
                                data-testid={`reauth-required-banner-${acc.accountId}`}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-attention/35 bg-status-attention/10 px-3 py-2 text-[12px]"
                              >
                                <div className="min-w-0 flex-1 space-y-0.5">
                                  <p className="font-semibold text-status-attention-ink">
                                    需要重新验证身份（{acc.reauthReason ?? 'REAUTH_REQUIRED'}）
                                  </p>
                                  <p className="text-[11.5px] text-ink-secondary">
                                    {acc.reauthReason === 'COOKIE_REFRESH_DISABLED'
                                      ? '服务器已关闭 Cookie 刷新模式。'
                                      : acc.reauthReason === 'REFRESH_COOKIE_MISSING'
                                        ? '浏览器刷新凭证缺失或被清理。'
                                        : '会话刷新凭证已失效。'}
                                    您的草稿、阅读位置与 {outboxCount} 条离线待发消息已安全保留；同账号验证后将幂等补发。
                                  </p>
                                </div>
                                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                  <Button
                                    size="sm"
                                    data-testid={`reauth-login-btn-${acc.accountId}`}
                                    onClick={() => openAuthForProfile(profile, true)}
                                  >
                                    <LogIn className="size-3.5" aria-hidden />
                                    重新验证身份
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    data-testid={`reauth-clear-switch-btn-${acc.accountId}`}
                                    onClick={() => {
                                      clearReauthScopeAndSwitch(profile.id, acc.accountId)
                                      openAuthForProfile(profile, true)
                                    }}
                                  >
                                    切换账号并清除本机数据
                                  </Button>
                                </div>
                              </div>
                            )}

                            {isCurrent && (authMe || authDevices.length > 0) && (
                              <div data-testid="auth-devices-section" className="pt-1">
                                <UnifiedDeviceManager
                                  compact={compact}
                                  onLogoutCurrent={() => void logoutCurrentUser()}
                                />
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </CollapsibleSection>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
