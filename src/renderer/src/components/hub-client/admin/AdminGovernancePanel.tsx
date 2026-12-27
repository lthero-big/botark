import { useCallback, useEffect, useState } from 'react'
import { KeyRound, ShieldCheck, Ticket, Users } from 'lucide-react'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { cn } from '@/lib/cn'
import {
  defaultHubAdminClient,
  extractAuthErrorFromUnknown,
  isAdminRole,
  type HubAdminApiClient,
  type HubAdminInviteRecord,
  type HubAdminRegistrationPolicyView,
  type HubAdminUserRecord,
  type HubAuthErrorDescriptor,
  type HubUserRole
} from '@/services/hubAdminClient'
import type { HubAuthParams } from '@/services/hubClient'
import { AccountAuthMethodsPanel, AuthErrorNotice, AuthStatusPill } from '../auth'
import { AdminAuditSection } from './AdminAuditSection'
import { AdminInvitesSection } from './AdminInvitesSection'
import { AdminUsersSection } from './AdminUsersSection'

export type AdminGovernanceTab = 'users' | 'invites' | 'audit' | 'bindings'

export interface AdminGovernancePanelProps {
  readonly currentUser:
    | {
        readonly userId: string
        readonly username: string
        readonly displayName: string
        readonly role: HubUserRole
      }
    | null
    | undefined
  readonly auth: HubAuthParams
  readonly initialTab?: AdminGovernanceTab
  readonly showMyBindingsTab?: boolean
  readonly client?: HubAdminApiClient
  readonly className?: string
}

/**
 * Role-gated Hub Admin Governance Panel.
 *
 * Security invariant:
 * - Strictly invisible (`return null`) when `currentUser?.role !== 'admin'`.
 * - Backend still enforces `403` independently; if a 403 arrives mid-session
 *   (e.g. role demotion), this panel locks down and surfaces the 403 notice.
 */
export function AdminGovernancePanel({
  currentUser,
  auth,
  initialTab = 'users',
  showMyBindingsTab = true,
  client = defaultHubAdminClient,
  className
}: AdminGovernancePanelProps) {
  const isAdmin = isAdminRole(currentUser?.role)

  const [activeTab, setActiveTab] = useState<AdminGovernanceTab>(initialTab)
  const [users, setUsers] = useState<readonly HubAdminUserRecord[]>([])
  const [invites, setInvites] = useState<readonly HubAdminInviteRecord[]>([])
  const [policy, setPolicy] = useState<HubAdminRegistrationPolicyView | null>(null)
  const [loading, setLoading] = useState(false)
  const [fatalError, setFatalError] = useState<HubAuthErrorDescriptor | null>(null)

  const loadGovernanceData = useCallback(async () => {
    if (!isAdmin) return
    setLoading(true)
    setFatalError(null)
    try {
      const [userList, inviteList, regPolicy] = await Promise.all([
        client.fetchAdminUsers(auth),
        client.fetchAdminInvites(auth),
        client.fetchRegistrationPolicy(auth)
      ])
      setUsers(userList)
      setInvites(inviteList)
      setPolicy(regPolicy)
    } catch (caught) {
      setFatalError(extractAuthErrorFromUnknown(caught))
    } finally {
      setLoading(false)
    }
  }, [auth, client, isAdmin])

  useEffect(() => {
    if (!isAdmin) return
    void loadGovernanceData()
  }, [isAdmin, loadGovernanceData])

  // Hard frontend gate: non-admin NEVER renders any admin UI.
  if (!isAdmin || !currentUser) {
    return null
  }

  const tabs: Array<{
    readonly value: AdminGovernanceTab
    readonly label: string
    readonly icon: React.ReactNode
  }> = [
    { value: 'users', label: '用户管理', icon: <Users className="size-3.5" aria-hidden /> },
    { value: 'invites', label: '策略与邀请', icon: <Ticket className="size-3.5" aria-hidden /> },
    { value: 'audit', label: '安全审计', icon: <ShieldCheck className="size-3.5" aria-hidden /> },
    ...(showMyBindingsTab
      ? [
          {
            value: 'bindings' as const,
            label: '我的绑定',
            icon: <KeyRound className="size-3.5" aria-hidden />
          }
        ]
      : [])
  ]

  return (
    <section
      aria-label="管理员治理控制台"
      data-testid="admin-governance-panel"
      className={cn('space-y-4 rounded-2xl border border-line bg-canvas p-4 sm:p-5', className)}
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[15px] font-semibold tracking-tight text-ink">
              Hub 管理员治理
            </h2>
            <AuthStatusPill tone="brand">仅管理员可见</AuthStatusPill>
          </div>
          <p className="mt-0.5 text-[12px] text-ink-muted">
            当前管理员：{currentUser.displayName}（@{currentUser.username}）
          </p>
        </div>

        <div className="max-w-full overflow-x-auto">
          <SegmentedControl
            aria-label="管理员治理分类"
            value={activeTab}
            onValueChange={setActiveTab}
            options={tabs}
            size="sm"
          />
        </div>
      </header>

      {fatalError?.code === 'forbidden' ? (
        <AuthErrorNotice error={fatalError} testId="admin-forbidden-notice" />
      ) : (
        <>
          {fatalError && <AuthErrorNotice error={fatalError} testId="admin-load-error" />}

          {activeTab === 'users' && (
            <AdminUsersSection
              auth={auth}
              users={users}
              loading={loading}
              currentUserId={currentUser.userId}
              client={client}
              onRefresh={loadGovernanceData}
            />
          )}

          {activeTab === 'invites' && (
            <AdminInvitesSection
              auth={auth}
              policy={policy}
              invites={invites}
              loading={loading}
              client={client}
              onRefresh={loadGovernanceData}
            />
          )}

          {activeTab === 'audit' && <AdminAuditSection auth={auth} client={client} />}

          {activeTab === 'bindings' && showMyBindingsTab && (
            <AccountAuthMethodsPanel auth={auth} client={client} />
          )}
        </>
      )}
    </section>
  )
}
