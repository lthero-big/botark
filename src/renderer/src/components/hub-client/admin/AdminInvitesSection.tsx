import { useState, type FormEvent } from 'react'
import { Ban, Check, Copy, Plus, ShieldCheck, ShieldOff, Ticket } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import {
  defaultHubAdminClient,
  extractAuthErrorFromUnknown,
  getInviteLifecycleStatus,
  type HubAdminApiClient,
  type HubAdminInviteRecord,
  type HubAdminRegistrationPolicyView,
  type HubAuthErrorDescriptor,
  type HubUserRole
} from '@/services/hubAdminClient'
import type { HubAuthParams } from '@/services/hubClient'
import {
  AUTH_INPUT_CLASS,
  AUTH_SELECT_CLASS,
  AuthErrorNotice,
  AuthStatusPill
} from '../auth'

export interface AdminInvitesSectionProps {
  readonly auth: HubAuthParams
  readonly policy: HubAdminRegistrationPolicyView | null
  readonly invites: readonly HubAdminInviteRecord[]
  readonly loading: boolean
  readonly client?: Pick<
    HubAdminApiClient,
    'updateRegistrationPolicy' | 'createAdminInvite' | 'revokeAdminInvite'
  >
  readonly onRefresh: () => Promise<void>
}

const MAX_USE_OPTIONS = [1, 3, 5, 10, 20] as const
const EXPIRY_HOUR_OPTIONS = [
  { value: 1, label: '1 小时' },
  { value: 24, label: '24 小时' },
  { value: 168, label: '7 天' },
  { value: 720, label: '30 天' }
] as const

function formatRemaining(expiresAtMs: number): string {
  const diff = expiresAtMs - Date.now()
  if (diff <= 0) return '已过期'
  const hours = Math.floor(diff / 3_600_000)
  if (hours >= 24) return `${Math.ceil(hours / 24)} 天`
  if (hours >= 1) return `${hours} 小时`
  return `${Math.max(1, Math.ceil(diff / 60_000))} 分钟`
}

async function copyText(value: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {
    /* ignore */
  }
  return false
}

export function AdminInvitesSection({
  auth,
  policy,
  invites,
  client = defaultHubAdminClient,
  onRefresh
}: AdminInvitesSectionProps) {
  const [role, setRole] = useState<HubUserRole>('member')
  const [maxUses, setMaxUses] = useState<number>(1)
  const [expiresInHours, setExpiresInHours] = useState<number>(168)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [freshInvite, setFreshInvite] = useState<{
    readonly inviteId: string
    readonly url: string
    readonly role: HubUserRole
  } | null>(null)
  const [copied, setCopied] = useState(false)
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<HubAuthErrorDescriptor | null>(null)

  const handleUpdatePolicy = async (next: 'closed' | 'invite_only') => {
    setBusy(`policy:${next}`)
    setError(null)
    setNotice(null)
    try {
      await client.updateRegistrationPolicy(auth, next)
      setNotice(
        next === 'closed'
          ? '注册策略已更新为「完全关闭注册」。'
          : '注册策略已更新为「仅限管理员邀请」（仍禁止公开注册）。'
      )
      await onRefresh()
    } catch (caught) {
      setError(extractAuthErrorFromUnknown(caught))
    } finally {
      setBusy(null)
    }
  }

  const handleCreateInvite = async (event: FormEvent) => {
    event.preventDefault()
    setBusy('create-invite')
    setError(null)
    setNotice(null)
    try {
      const created = await client.createAdminInvite(auth, {
        role,
        maxUses,
        expiresInHours,
        note: note.trim() || undefined
      })
      const origin =
        typeof window !== 'undefined' && window.location?.origin
          ? window.location.origin
          : auth.endpointUrl.replace(/\/+$/, '')
      const url = created.inviteUrl || `${origin}${created.invitePath}`
      setFreshInvite({
        inviteId: created.invite.inviteId,
        url,
        role: created.invite.role
      })
      setNote('')
      setNotice('已签发受控邀请链接。明文令牌仅显示这一次，请立即复制保存。')
      await onRefresh()
    } catch (caught) {
      setError(extractAuthErrorFromUnknown(caught))
    } finally {
      setBusy(null)
    }
  }

  const handleRevoke = async (inviteId: string) => {
    setBusy(`revoke:${inviteId}`)
    setError(null)
    setNotice(null)
    try {
      await client.revokeAdminInvite(auth, inviteId)
      setConfirmRevokeId(null)
      if (freshInvite?.inviteId === inviteId) setFreshInvite(null)
      setNotice('已撤销该邀请链接，令牌立即失效。')
      await onRefresh()
    } catch (caught) {
      setError(extractAuthErrorFromUnknown(caught))
    } finally {
      setBusy(null)
    }
  }

  const currentPolicy = policy?.policy ?? 'closed'

  return (
    <div className="space-y-4" data-testid="admin-invites-section">
      {/* Registration Policy Card (closed / invite_only — default denies public signup) */}
      <section
        data-testid="admin-registration-policy-card"
        className="rounded-2xl border border-line bg-main p-4 shadow-soft"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-[13.5px] font-semibold text-ink">注册访问策略</h3>
              <AuthStatusPill
                tone={currentPolicy === 'open' ? 'error' : 'good'}
                testId="admin-registration-policy-badge"
              >
                {currentPolicy === 'closed'
                  ? '关闭注册（closed）'
                  : currentPolicy === 'invite_only'
                    ? '仅限邀请（invite_only）'
                    : '公开开放（存在风险）'}
              </AuthStatusPill>
            </div>
            <p className="mt-1 text-[11.5px] leading-relaxed text-ink-muted">
              安全基线默认禁止公开自助注册（<code className="font-mono">selfRegistrationEnabled=false</code>
              ）。仅允许管理员在「关闭」与「仅限受控邀请」间切换。
            </p>
          </div>
        </div>

        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          <button
            type="button"
            disabled={busy !== null}
            data-testid="policy-option-closed"
            aria-pressed={currentPolicy === 'closed'}
            onClick={() => void handleUpdatePolicy('closed')}
            className={cn(
              'press flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors',
              currentPolicy === 'closed'
                ? 'border-ink bg-ink text-main'
                : 'border-line bg-canvas text-ink hover:bg-hover'
            )}
          >
            <ShieldOff className="mt-0.5 size-4 shrink-0" aria-hidden />
            <div className="min-w-0">
              <p className="text-[12.5px] font-semibold">关闭注册（closed）</p>
              <p
                className={cn(
                  'mt-0.5 text-[11px]',
                  currentPolicy === 'closed' ? 'text-main/75' : 'text-ink-muted'
                )}
              >
                拒绝一切自助与邀请注册，仅现有或预创建账号可登录。
              </p>
            </div>
          </button>

          <button
            type="button"
            disabled={busy !== null}
            data-testid="policy-option-invite-only"
            aria-pressed={currentPolicy === 'invite_only'}
            onClick={() => void handleUpdatePolicy('invite_only')}
            className={cn(
              'press flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors',
              currentPolicy === 'invite_only'
                ? 'border-ink bg-ink text-main'
                : 'border-line bg-canvas text-ink hover:bg-hover'
            )}
          >
            <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden />
            <div className="min-w-0">
              <p className="text-[12.5px] font-semibold">仅限管理员邀请（invite_only）</p>
              <p
                className={cn(
                  'mt-0.5 text-[11px]',
                  currentPolicy === 'invite_only' ? 'text-main/75' : 'text-ink-muted'
                )}
              >
                仍禁止公开注册；仅凭有效未过期邀请链接可受控激活。
              </p>
            </div>
          </button>
        </div>
      </section>

      {notice && (
        <div
          role="status"
          data-testid="admin-invites-notice"
          className="rounded-xl border border-status-online/25 bg-status-online/10 px-3 py-2 text-[12px] text-status-online-ink"
        >
          {notice}
        </div>
      )}

      {error && <AuthErrorNotice error={error} testId="admin-invites-error" />}

      {/* Create Invite Card */}
      <section className="rounded-2xl border border-line bg-main p-4 shadow-soft">
        <div className="flex items-center gap-2">
          <Ticket className="size-4 text-ink-secondary" aria-hidden />
          <h3 className="text-[13.5px] font-semibold text-ink">签发管理员注册邀请</h3>
        </div>
        <p className="mt-1 text-[11.5px] text-ink-muted">
          服务端仅存储令牌哈希（SHA-256），明文邀请链接仅在创建瞬间展示一次；到期、用尽或撤销后立即失效。
        </p>

        <form
          onSubmit={(e) => void handleCreateInvite(e)}
          data-testid="admin-create-invite-form"
          className="mt-3 grid gap-3 sm:grid-cols-4 sm:items-end"
        >
          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-ink-secondary">授予角色</span>
            <select
              value={role === 'admin' ? 'admin' : 'member'}
              onChange={(e) => setRole(e.target.value === 'admin' ? 'admin' : 'member')}
              data-testid="admin-invite-role-select"
              className={AUTH_SELECT_CLASS}
            >
              <option value="member">成员（默认）</option>
              <option value="admin">管理员</option>
            </select>
          </label>

          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-ink-secondary">可用次数</span>
            <select
              value={maxUses}
              onChange={(e) => setMaxUses(Number(e.target.value))}
              data-testid="admin-invite-max-uses-select"
              className={AUTH_SELECT_CLASS}
            >
              {MAX_USE_OPTIONS.map((count) => (
                <option key={count} value={count}>
                  {count} 次
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-ink-secondary">有效期</span>
            <select
              value={expiresInHours}
              onChange={(e) => setExpiresInHours(Number(e.target.value))}
              data-testid="admin-invite-expiry-select"
              className={AUTH_SELECT_CLASS}
            >
              {EXPIRY_HOUR_OPTIONS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>

          <Button
            type="submit"
            variant="primary"
            size="md"
            disabled={busy === 'create-invite'}
            data-testid="admin-create-invite-submit"
            className="h-10 w-full"
          >
            <Plus className="size-4" aria-hidden />
            {busy === 'create-invite' ? '签发中…' : '创建邀请链接'}
          </Button>

          <label className="block space-y-1 sm:col-span-4">
            <span className="text-[12px] font-medium text-ink-secondary">备注（可选）</span>
            <input
              type="text"
              maxLength={120}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="例如：移动端外部测试成员"
              data-testid="admin-invite-note-input"
              className={AUTH_INPUT_CLASS}
            />
          </label>
        </form>

        {/* One-time Invite Link Reveal */}
        {freshInvite && (
          <div
            data-testid="admin-fresh-invite-reveal"
            className="mt-4 space-y-2 rounded-xl border border-accent-600/30 bg-accent-50 p-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12px] font-semibold text-ink">
                一次性邀请链接（仅展示这一次）
              </span>
              <AuthStatusPill tone={freshInvite.role === 'admin' ? 'brand' : 'good'}>
                {freshInvite.role === 'admin' ? '管理员邀请' : '成员邀请'}
              </AuthStatusPill>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <code
                data-testid="admin-fresh-invite-url"
                className="min-w-0 flex-1 break-all rounded-lg border border-line bg-main px-2.5 py-1.5 font-mono text-[12px] text-ink"
              >
                {freshInvite.url}
              </code>
              <Button
                size="sm"
                variant="secondary"
                data-testid="admin-copy-invite-url-btn"
                onClick={() => {
                  void copyText(freshInvite.url).then((ok) => {
                    if (ok) {
                      setCopied(true)
                      setTimeout(() => setCopied(false), 1800)
                    }
                  })
                }}
              >
                {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
                {copied ? '已复制' : '复制链接'}
              </Button>
            </div>
          </div>
        )}
      </section>

      {/* Invite Records */}
      <section className="overflow-hidden rounded-2xl border border-line bg-main shadow-soft">
        <header className="border-b border-line px-4 py-3">
          <h3 className="text-[13px] font-semibold text-ink">邀请记录（{invites.length}）</h3>
        </header>

        {invites.length === 0 ? (
          <p className="px-4 py-6 text-center text-[12px] text-ink-muted">
            暂无管理员邀请记录
          </p>
        ) : (
          <ul className="divide-y divide-line" role="list">
            {invites.map((invite) => {
              const lifecycle = getInviteLifecycleStatus(invite)
              const pill =
                lifecycle === 'valid'
                  ? { label: '有效', tone: 'good' as const }
                  : lifecycle === 'revoked'
                    ? { label: '已撤销', tone: 'error' as const }
                    : lifecycle === 'expired'
                      ? { label: '已过期', tone: 'neutral' as const }
                      : { label: '已用尽', tone: 'warn' as const }
              const confirming = confirmRevokeId === invite.inviteId

              return (
                <li
                  key={invite.inviteId}
                  data-testid={`admin-invite-row-${invite.inviteId}`}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <AuthStatusPill tone={invite.role === 'admin' ? 'brand' : 'neutral'}>
                        {invite.role === 'admin' ? '管理员邀请' : '成员邀请'}
                      </AuthStatusPill>
                      <AuthStatusPill tone={pill.tone}>{pill.label}</AuthStatusPill>
                      <span className="font-mono text-[11px] text-ink-muted">
                        #{invite.inviteId.slice(0, 8)}
                      </span>
                    </div>
                    <p className="text-[11.5px] tabular-nums text-ink-secondary">
                      使用 {invite.usedCount}/{invite.maxUses} · 剩余{' '}
                      {lifecycle === 'valid' ? formatRemaining(invite.expiresAtMs) : pill.label}
                      {invite.createdByEmail ? ` · 创建者 ${invite.createdByEmail}` : ''}
                    </p>
                    {invite.note && (
                      <p className="text-[11px] text-ink-muted">备注：{invite.note}</p>
                    )}
                  </div>

                  {lifecycle === 'valid' && (
                    <div className="flex shrink-0 items-center gap-1.5">
                      {confirming ? (
                        <>
                          <Button
                            size="sm"
                            variant="danger-confirm"
                            disabled={busy === `revoke:${invite.inviteId}`}
                            data-testid={`admin-confirm-revoke-invite-${invite.inviteId}`}
                            onClick={() => void handleRevoke(invite.inviteId)}
                          >
                            确认撤销
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => setConfirmRevokeId(null)}
                          >
                            取消
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="secondary"
                          data-testid={`admin-revoke-invite-${invite.inviteId}`}
                          onClick={() => setConfirmRevokeId(invite.inviteId)}
                        >
                          <Ban className="size-3.5" aria-hidden />
                          撤销
                        </Button>
                      )}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </div>
  )
}
