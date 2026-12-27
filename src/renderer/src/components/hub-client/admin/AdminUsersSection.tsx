import { useState, type FormEvent } from 'react'
import {
  Check,
  Copy,
  KeyRound,
  LogOut,
  Plus,
  RefreshCw,
  ShieldAlert,
  UserPlus,
  X
} from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import {
  defaultHubAdminClient,
  extractAuthErrorFromUnknown,
  isLastActiveAdmin,
  oauthProviderLabel,
  type HubAdminApiClient,
  type HubAdminUserRecord,
  type HubAuthErrorDescriptor
} from '@/services/hubAdminClient'
import type { HubAuthParams } from '@/services/hubClient'
import {
  AUTH_INPUT_CLASS,
  AUTH_SELECT_CLASS,
  AuthErrorNotice,
  AuthStatusPill,
  OAuthProviderIcon
} from '../auth'

export interface AdminUsersSectionProps {
  readonly auth: HubAuthParams
  readonly users: readonly HubAdminUserRecord[]
  readonly loading: boolean
  readonly currentUserId?: string
  readonly client?: Pick<
    HubAdminApiClient,
    'createAdminUser' | 'updateAdminUser' | 'resetAdminUserPassword' | 'forceLogoutAdminUser'
  >
  readonly onRefresh: () => Promise<void>
}

function formatLastLogin(ms?: number | null): string {
  if (!ms || !Number.isFinite(ms)) return '从未登录'
  try {
    return new Date(ms).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    })
  } catch {
    return '已登录'
  }
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* ignore */
  }
  return false
}

export function AdminUsersSection({
  auth,
  users,
  loading,
  currentUserId,
  client = defaultHubAdminClient,
  onRefresh
}: AdminUsersSectionProps) {
  const [createOpen, setCreateOpen] = useState(false)
  const [newEmail, setNewEmail] = useState('')
  const [newDisplayName, setNewDisplayName] = useState('')
  const [newRole, setNewRole] = useState<'member' | 'admin'>('member')
  const [generateTempPassword, setGenerateTempPassword] = useState(true)

  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [confirmAction, setConfirmAction] = useState<{
    readonly userId: string
    readonly kind: 'reset' | 'logout'
  } | null>(null)
  const [oneTimeSecret, setOneTimeSecret] = useState<{
    readonly email: string
    readonly password: string
    readonly context: 'created' | 'reset'
    readonly pendingActivation?: boolean
  } | null>(null)
  const [copied, setCopied] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<HubAuthErrorDescriptor | null>(null)

  const handleCreateUser = async (event: FormEvent) => {
    event.preventDefault()
    if (!newEmail.trim()) return
    setBusyKey('create')
    setError(null)
    setNotice(null)
    try {
      const created = await client.createAdminUser(auth, {
        email: newEmail.trim().toLowerCase(),
        displayName: newDisplayName.trim() || undefined,
        role: newRole,
        generateTemporaryPassword: generateTempPassword
      })
      if (created.temporaryPassword) {
        setOneTimeSecret({
          email: created.user.email || created.user.username,
          password: created.temporaryPassword,
          context: 'created'
        })
      }
      setNewEmail('')
      setNewDisplayName('')
      setNewRole('member')
      setCreateOpen(false)
      setNotice(`已预创建账号 ${created.user.email || created.user.username}。`)
      await onRefresh()
    } catch (caught) {
      setError(extractAuthErrorFromUnknown(caught))
    } finally {
      setBusyKey(null)
    }
  }

  const handleToggleDisabled = async (user: HubAdminUserRecord) => {
    const needsEnable = user.disabled || user.status === 'pending'
    if (!needsEnable && isLastActiveAdmin(users, user)) return
    setBusyKey(`toggle:${user.userId}`)
    setError(null)
    setNotice(null)
    try {
      await client.updateAdminUser(auth, user.userId, { disabled: !needsEnable })
      setNotice(
        needsEnable
          ? `已启用账号 ${user.displayName}。`
          : `已停用账号 ${user.displayName}，旧会话与实时连接将即时失效。`
      )
      await onRefresh()
    } catch (caught) {
      setError(extractAuthErrorFromUnknown(caught))
    } finally {
      setBusyKey(null)
    }
  }

  const handleRoleChange = async (user: HubAdminUserRecord, nextRole: 'member' | 'admin') => {
    const normalizedCurrent = user.role === 'admin' ? 'admin' : 'member'
    if (nextRole === normalizedCurrent) return
    if (nextRole !== 'admin' && isLastActiveAdmin(users, user)) return
    setBusyKey(`role:${user.userId}`)
    setError(null)
    setNotice(null)
    try {
      await client.updateAdminUser(auth, user.userId, { role: nextRole })
      setNotice(
        `已将 ${user.displayName} 的角色调整为${nextRole === 'admin' ? '管理员' : '成员'}。`
      )
      await onRefresh()
    } catch (caught) {
      setError(extractAuthErrorFromUnknown(caught))
    } finally {
      setBusyKey(null)
    }
  }

  const handleResetPassword = async (user: HubAdminUserRecord) => {
    setBusyKey(`reset:${user.userId}`)
    setError(null)
    setNotice(null)
    try {
      const res = await client.resetAdminUserPassword(auth, user.userId)
      const isPending = user.status === 'pending'
      setConfirmAction(null)
      setOneTimeSecret({
        email: user.email || user.username,
        password: res.temporaryPassword,
        context: 'reset',
        pendingActivation: isPending
      })
      setNotice(
        isPending
          ? `已为 ${user.displayName} 生成一次性临时密码。该账号当前仍为待激活（pending）状态，请点击启用后用户方可使用临时密码登录。`
          : `已为 ${user.displayName} 生成一次性临时密码，对方全部设备已下线且下次登录须改密。`
      )
      await onRefresh()
    } catch (caught) {
      setError(extractAuthErrorFromUnknown(caught))
    } finally {
      setBusyKey(null)
    }
  }

  const handleForceLogout = async (user: HubAdminUserRecord) => {
    setBusyKey(`logout:${user.userId}`)
    setError(null)
    setNotice(null)
    try {
      const res = await client.forceLogoutAdminUser(auth, user.userId)
      setConfirmAction(null)
      setNotice(
        `已强制下线 ${user.displayName} 的全部设备（吊销会话 ${res.revokedSessionCount} 个${
          typeof res.closedWsCount === 'number' ? `，切断实时连接 ${res.closedWsCount} 条` : ''
        }）。`
      )
      await onRefresh()
    } catch (caught) {
      setError(extractAuthErrorFromUnknown(caught))
    } finally {
      setBusyKey(null)
    }
  }

  const renderLoginMethodTags = (user: HubAdminUserRecord) => (
    <div className="flex flex-wrap items-center gap-1" data-testid={`user-methods-${user.userId}`}>
      {user.hasPassword && (
        <AuthStatusPill tone="neutral" className="text-[10.5px]">
          <KeyRound className="size-2.5" aria-hidden />
          密码
        </AuthStatusPill>
      )}
      {user.oauthProviders.map((provider) => (
        <AuthStatusPill key={provider} tone="brand" className="text-[10.5px]">
          <OAuthProviderIcon provider={provider} className="size-2.5" />
          {oauthProviderLabel(provider)}
        </AuthStatusPill>
      ))}
      {!user.hasPassword && user.oauthProviders.length === 0 && (
        <AuthStatusPill tone="warn" className="text-[10.5px]">
          待激活
        </AuthStatusPill>
      )}
    </div>
  )

  const renderStatusPill = (user: HubAdminUserRecord) => {
    if (user.disabled) {
      return <AuthStatusPill tone="error">已停用</AuthStatusPill>
    }
    if (user.status === 'pending') {
      return <AuthStatusPill tone="warn">待首次登录</AuthStatusPill>
    }
    return <AuthStatusPill tone="good">正常</AuthStatusPill>
  }

  const renderUserActions = (user: HubAdminUserRecord) => {
    const protectedLastAdmin = isLastActiveAdmin(users, user)
    const isConfirmReset =
      confirmAction?.userId === user.userId && confirmAction.kind === 'reset'
    const isConfirmLogout =
      confirmAction?.userId === user.userId && confirmAction.kind === 'logout'
    const rowBusy = busyKey !== null && busyKey.endsWith(`:${user.userId}`)

    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <select
          aria-label={`调整 ${user.displayName} 角色`}
          data-testid={`admin-user-role-select-${user.userId}`}
          value={user.role === 'admin' ? 'admin' : 'member'}
          disabled={rowBusy || protectedLastAdmin}
          title={
            protectedLastAdmin
              ? '最后一位启用管理员不可降级或停用'
              : '调整用户角色'
          }
          onChange={(e) =>
            void handleRoleChange(user, e.target.value === 'admin' ? 'admin' : 'member')
          }
          className="h-7 rounded-full border border-line bg-surface px-2.5 text-[11.5px] font-medium text-ink disabled:opacity-45"
        >
          <option value="member">成员</option>
          <option value="admin">管理员</option>
        </select>

        <Button
          size="sm"
          variant="secondary"
          disabled={rowBusy || (!user.disabled && user.status !== 'pending' && protectedLastAdmin)}
          title={
            protectedLastAdmin
              ? '最后一位启用管理员不可停用'
              : user.disabled || user.status === 'pending'
                ? '启用账号'
                : '停用账号'
          }
          data-testid={`admin-user-toggle-${user.userId}`}
          onClick={() => void handleToggleDisabled(user)}
        >
          {user.disabled || user.status === 'pending' ? '启用' : '停用'}
        </Button>

        {isConfirmReset ? (
          <>
            <Button
              size="sm"
              variant="danger-confirm"
              disabled={rowBusy}
              data-testid={`admin-user-confirm-reset-${user.userId}`}
              onClick={() => void handleResetPassword(user)}
            >
              确认重置密码
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setConfirmAction(null)}>
              取消
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            disabled={rowBusy}
            data-testid={`admin-user-reset-password-${user.userId}`}
            onClick={() => setConfirmAction({ userId: user.userId, kind: 'reset' })}
          >
            <KeyRound className="size-3" aria-hidden />
            重置密码
          </Button>
        )}

        {isConfirmLogout ? (
          <>
            <Button
              size="sm"
              variant="danger-confirm"
              disabled={rowBusy}
              data-testid={`admin-user-confirm-logout-${user.userId}`}
              onClick={() => void handleForceLogout(user)}
            >
              确认全设备下线
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setConfirmAction(null)}>
              取消
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            variant="danger"
            disabled={rowBusy}
            data-testid={`admin-user-force-logout-${user.userId}`}
            onClick={() => setConfirmAction({ userId: user.userId, kind: 'logout' })}
          >
            <LogOut className="size-3" aria-hidden />
            强制下线
          </Button>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-4" data-testid="admin-users-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[14px] font-semibold text-ink">
            账号与成员治理（{users.length}）
          </h3>
          <p className="mt-0.5 text-[11.5px] text-ink-muted">
            查看登录方式标签、预创建待激活账号、启停与角色调整、重置密码及强制全设备下线。
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="secondary"
            disabled={loading}
            onClick={() => void onRefresh()}
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} aria-hidden />
            刷新
          </Button>
          <Button
            size="sm"
            variant="primary"
            data-testid="admin-open-create-user-btn"
            onClick={() => setCreateOpen((v) => !v)}
          >
            <Plus className="size-3.5" aria-hidden />
            预创建账号
          </Button>
        </div>
      </div>

      {/* One-Time Temporary Password Banner */}
      {oneTimeSecret && (
        <div
          role="status"
          data-testid="admin-one-time-password-banner"
          className="rounded-2xl border border-accent-600/30 bg-accent-50 p-3.5"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 space-y-1">
              <p className="text-[12.5px] font-semibold text-ink">
                {oneTimeSecret.email} 的一次性临时密码（仅显示这一次）
              </p>
              <p className="text-[11.5px] text-ink-secondary">
                {oneTimeSecret.context === 'reset'
                  ? oneTimeSecret.pendingActivation
                    ? '该账号当前仍为待激活（pending）状态，请点击启用后用户方可使用临时密码登录；首次登录将被强制修改密码。'
                    : '旧会话已吊销。请通过安全渠道交付，对方首次登录将被强制修改密码。'
                  : '请通过安全渠道交付给对方；首次登录完成改密前无法进入工作区。'}
              </p>
            </div>
            <button
              type="button"
              aria-label="关闭临时密码提示"
              onClick={() => setOneTimeSecret(null)}
              className="grid size-7 shrink-0 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <code
              data-testid="admin-one-time-password-value"
              className="rounded-lg border border-line bg-main px-2.5 py-1 font-mono text-[13px] font-semibold tracking-wide text-ink"
            >
              {oneTimeSecret.password}
            </code>
            <Button
              size="sm"
              variant="secondary"
              data-testid="admin-copy-temp-password-btn"
              onClick={() => {
                void copyToClipboard(oneTimeSecret.password).then((ok) => {
                  if (ok) {
                    setCopied(true)
                    setTimeout(() => setCopied(false), 1800)
                  }
                })
              }}
            >
              {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
              {copied ? '已复制' : '复制临时密码'}
            </Button>
          </div>
        </div>
      )}

      {notice && (
        <div
          role="status"
          data-testid="admin-users-notice"
          className="rounded-xl border border-status-online/25 bg-status-online/10 px-3 py-2 text-[12px] text-status-online-ink"
        >
          {notice}
        </div>
      )}

      {error && <AuthErrorNotice error={error} testId="admin-users-error" />}

      {/* Pre-create User Form */}
      {createOpen && (
        <form
          onSubmit={(e) => void handleCreateUser(e)}
          data-testid="admin-create-user-form"
          className="space-y-3 rounded-2xl border border-line-strong bg-main p-4 shadow-card"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-ink">
              <UserPlus className="size-4 text-accent-600" aria-hidden />
              预创建待激活账号
            </span>
            <button
              type="button"
              onClick={() => setCreateOpen(false)}
              className="text-[12px] text-ink-muted hover:text-ink"
            >
              收起
            </button>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <label className="block space-y-1">
              <span className="text-[12px] font-medium text-ink-secondary">邮箱地址</span>
              <input
                type="email"
                required
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                placeholder="member@example.com"
                data-testid="admin-create-user-email"
                className={AUTH_INPUT_CLASS}
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[12px] font-medium text-ink-secondary">显示名称（可选）</span>
              <input
                type="text"
                maxLength={80}
                value={newDisplayName}
                onChange={(e) => setNewDisplayName(e.target.value)}
                placeholder="例如：Alex"
                data-testid="admin-create-user-name"
                className={AUTH_INPUT_CLASS}
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[12px] font-medium text-ink-secondary">初始角色</span>
              <select
                value={newRole}
                onChange={(e) => setNewRole(e.target.value === 'admin' ? 'admin' : 'member')}
                data-testid="admin-create-user-role"
                className={AUTH_SELECT_CLASS}
              >
                <option value="member">成员</option>
                <option value="admin">管理员</option>
              </select>
            </label>
          </div>

          <label className="flex cursor-pointer items-start gap-2 rounded-xl border border-line bg-canvas/70 px-3 py-2 text-[12px]">
            <input
              type="checkbox"
              checked={generateTempPassword}
              onChange={(e) => setGenerateTempPassword(e.target.checked)}
              data-testid="admin-create-user-temp-password"
              className="mt-0.5"
            />
            <span className="text-ink-secondary">
              <strong className="font-medium text-ink">生成一次性临时密码</strong>
              （仅创建时显示一次，对方首次登录将被强制改密；系统禁止外部 OAuth 按邮箱自动认领待激活账号）
            </span>
          </label>

          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="secondary" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button
              type="submit"
              size="sm"
              variant="primary"
              disabled={busyKey === 'create'}
              data-testid="admin-create-user-submit"
            >
              {busyKey === 'create' ? '创建中…' : '创建待激活账号'}
            </Button>
          </div>
        </form>
      )}

      {/* Desktop Table */}
      <div className="hidden overflow-hidden rounded-2xl border border-line bg-main shadow-soft md:block">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[12.5px]">
            <thead className="border-b border-line bg-canvas/70 text-[11px] font-medium text-ink-muted">
              <tr>
                <th className="px-4 py-2.5">账号</th>
                <th className="px-3 py-2.5">登录方式</th>
                <th className="px-3 py-2.5">状态</th>
                <th className="px-3 py-2.5">最近登录</th>
                <th className="px-4 py-2.5 text-right">治理操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {users.map((user) => {
                const protectedLastAdmin = isLastActiveAdmin(users, user)
                return (
                  <tr
                    key={user.userId}
                    data-testid={`admin-user-row-${user.userId}`}
                    className={cn(user.disabled && 'opacity-70')}
                  >
                    <td className="px-4 py-3 align-top">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-ink">{user.displayName}</span>
                        {user.role === 'admin' && (
                          <AuthStatusPill tone="brand">管理员</AuthStatusPill>
                        )}
                        {user.userId === currentUserId && (
                          <AuthStatusPill tone="neutral">当前</AuthStatusPill>
                        )}
                      </div>
                      <p className="mt-0.5 font-mono text-[11px] text-ink-muted">
                        {user.email || `@${user.username}`}
                      </p>
                      {protectedLastAdmin && (
                        <p
                          data-testid={`last-admin-guard-${user.userId}`}
                          className="mt-1 inline-flex items-center gap-1 text-[10.5px] text-status-attention-ink"
                        >
                          <ShieldAlert className="size-3 shrink-0" aria-hidden />
                          最后一位启用管理员不可停用或降级
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-3 align-top">{renderLoginMethodTags(user)}</td>
                    <td className="px-3 py-3 align-top">
                      <div className="flex flex-col items-start gap-1">
                        {renderStatusPill(user)}
                        {user.mustChangePassword && (
                          <span className="text-[10.5px] text-status-attention-ink">需首次改密</span>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-3 align-top text-[11.5px] tabular-nums text-ink-secondary">
                      {formatLastLogin(user.lastLoginAtMs)}
                    </td>
                    <td className="px-4 py-3 align-top">
                      <div className="flex justify-end">{renderUserActions(user)}</div>
                    </td>
                  </tr>
                )
              })}
              {users.length === 0 && !loading && (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-[12px] text-ink-muted">
                    暂无用户记录
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Narrow Mobile Stacked Cards (< md, verified 375px–390px) */}
      <div className="space-y-2.5 md:hidden" data-testid="admin-users-mobile-list">
        {users.map((user) => {
          const protectedLastAdmin = isLastActiveAdmin(users, user)
          return (
            <article
              key={user.userId}
              data-testid={`admin-user-card-${user.userId}`}
              className={cn(
                'space-y-2.5 rounded-2xl border border-line bg-main p-3.5 shadow-soft',
                user.disabled && 'opacity-75'
              )}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[13.5px] font-semibold text-ink">
                      {user.displayName}
                    </span>
                    {user.role === 'admin' && <AuthStatusPill tone="brand">管理员</AuthStatusPill>}
                  </div>
                  <p className="mt-0.5 truncate font-mono text-[11px] text-ink-muted">
                    {user.email || `@${user.username}`}
                  </p>
                </div>
                {renderStatusPill(user)}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                {renderLoginMethodTags(user)}
                <span className="tabular-nums text-ink-muted">
                  最近：{formatLastLogin(user.lastLoginAtMs)}
                </span>
              </div>

              {protectedLastAdmin && (
                <p className="inline-flex items-center gap-1 text-[11px] text-status-attention-ink">
                  <ShieldAlert className="size-3 shrink-0" aria-hidden />
                  最后一位启用管理员不可停用或降级
                </p>
              )}

              <div className="border-t border-line pt-2.5">{renderUserActions(user)}</div>
            </article>
          )
        })}
      </div>
    </div>
  )
}
