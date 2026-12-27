import '@/components/chat/_stage4aTestDom'
import {
  changeInputValue,
  clickNode,
  FakeEvent,
  findByTestId,
  testDoc
} from '@/components/hub/_testDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HubOpsDrawer } from '@/components/hub-client/HubOpsDrawer'
import {
  type HubAdminApiClient,
  type HubAdminAuditResponse,
  type HubAdminInviteRecord,
  type HubAdminRegistrationPolicyView,
  type HubAdminUserRecord
} from '@/services/hubAdminClient'
import { HubClientError, type HubAuthParams, type HubUserProfile } from '@/services/hubClient'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore,
  type HubServerProfile
} from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { AdminGovernancePanel } from './AdminGovernancePanel'

const mounted: Array<{ root: Root; el: ReturnType<typeof testDoc.createElement> }> = []

function mount(node: React.ReactElement) {
  const el = testDoc.createElement('div')
  testDoc.body.appendChild(el)
  const root = createRoot(el as unknown as Element)
  mounted.push({ root, el })
  act(() => {
    root.render(node)
  })
  return el
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

const SYNTH_AUTH: HubAuthParams = {
  endpointUrl: 'https://hub.example.test',
  accessToken: 'synth_admin_bearer',
  clockOffsetMs: 0,
  hubId: 'hub_rhea722',
  accountId: 'acct_admin'
}

const ADMIN_USER: HubUserProfile = {
  userId: 'usr_admin_1',
  username: 'admin_root',
  displayName: 'Root Admin',
  tenantId: 'tenant_default',
  accountId: 'acct_admin',
  role: 'admin'
}

const REGULAR_USER: HubUserProfile = {
  userId: 'usr_member_1',
  username: 'normal_member',
  displayName: 'Normal Member',
  tenantId: 'tenant_default',
  accountId: 'acct_member',
  role: 'user'
}

function makeSyntheticAdminClient(overrides: Partial<HubAdminApiClient> = {}): HubAdminApiClient {
  const now = Date.now()
  let users: HubAdminUserRecord[] = [
    {
      userId: 'usr_admin_1',
      username: 'admin_root',
      email: 'admin@example.test',
      displayName: 'Root Admin',
      role: 'admin',
      status: 'active',
      disabled: false,
      hasPassword: true,
      oauthProviders: ['github'],
      lastLoginAtMs: now - 300_000
    },
    {
      userId: 'usr_member_1',
      username: 'member_one',
      email: 'member@example.test',
      displayName: 'Member One',
      role: 'user',
      status: 'active',
      disabled: false,
      hasPassword: true,
      oauthProviders: ['google'],
      lastLoginAtMs: now - 3_600_000
    }
  ]
  let invites: HubAdminInviteRecord[] = [
    {
      inviteId: 'inv_active_001',
      role: 'user',
      maxUses: 5,
      usedCount: 1,
      expiresAtMs: now + 86_400_000,
      createdAtMs: now - 60_000,
      createdByEmail: 'admin@example.test',
      revokedAtMs: null,
      note: '测试成员邀请'
    }
  ]
  let policy: HubAdminRegistrationPolicyView = {
    policy: 'closed',
    selfRegistrationEnabled: false
  }

  return {
    fetchAuthMethods: vi.fn(),
    loginWithCredentials: vi.fn(),
    changePassword: vi.fn(),
    previewInvite: vi.fn(),
    activateInvite: vi.fn(),
    fetchMyIdentities: vi.fn().mockResolvedValue({
      hasPassword: true,
      identities: [{ provider: 'github', email: 'admin@example.test', linkedAtMs: now }],
      availableProviders: ['github']
    }),
    startOAuthLink: vi.fn(),
    unlinkMyIdentity: vi.fn().mockResolvedValue({ ok: true }),
    fetchAdminUsers: vi.fn().mockImplementation(async () => [...users]),
    createAdminUser: vi.fn().mockImplementation(async (_auth, input) => {
      const created: HubAdminUserRecord = {
        userId: 'usr_precreated_99',
        username: input.email,
        email: input.email,
        displayName: input.displayName || input.email,
        role: input.role,
        status: 'pending',
        disabled: false,
        mustChangePassword: Boolean(input.generateTemporaryPassword),
        hasPassword: Boolean(input.generateTemporaryPassword),
        oauthProviders: []
      }
      users = [...users, created]
      return {
        user: created,
        temporaryPassword: input.generateTemporaryPassword ? 'SynthTmp#9988' : null
      }
    }),
    updateAdminUser: vi.fn().mockImplementation(async (_auth, userId, patch) => {
      users = users.map((u) =>
        u.userId === userId
          ? {
              ...u,
              role: patch.role ?? u.role,
              disabled: patch.disabled ?? u.disabled,
              status: (patch.disabled ?? u.disabled) ? 'disabled' : 'active'
            }
          : u
      )
      return users.find((u) => u.userId === userId)!
    }),
    resetAdminUserPassword: vi.fn().mockResolvedValue({
      userId: 'usr_member_1',
      temporaryPassword: 'SynthReset#7766',
      mustChangePassword: true,
      revokedSessionCount: 2
    }),
    forceLogoutAdminUser: vi.fn().mockResolvedValue({
      userId: 'usr_member_1',
      revokedSessionCount: 3,
      closedWsCount: 2
    }),
    fetchRegistrationPolicy: vi.fn().mockImplementation(async () => policy),
    updateRegistrationPolicy: vi.fn().mockImplementation(async (_auth, nextPolicy) => {
      policy = { policy: nextPolicy, selfRegistrationEnabled: false }
      return policy
    }),
    fetchAdminInvites: vi.fn().mockImplementation(async () => [...invites]),
    createAdminInvite: vi.fn().mockImplementation(async (_auth, input) => {
      const created: HubAdminInviteRecord = {
        inviteId: 'inv_created_722',
        role: input.role,
        maxUses: input.maxUses,
        usedCount: 0,
        expiresAtMs: now + input.expiresInHours * 3_600_000,
        createdAtMs: now,
        createdByEmail: 'admin@example.test',
        revokedAtMs: null,
        note: input.note ?? null
      }
      invites = [created, ...invites]
      return {
        invite: created,
        token: 'tok_once_synthetic_722',
        invitePath: '/invite/tok_once_synthetic_722',
        inviteUrl: 'https://hub.example.test/invite/tok_once_synthetic_722'
      }
    }),
    revokeAdminInvite: vi.fn().mockImplementation(async (_auth, inviteId) => {
      invites = invites.map((inv) =>
        inv.inviteId === inviteId ? { ...inv, revokedAtMs: Date.now() } : inv
      )
      return { ok: true as const }
    }),
    fetchAdminAuditEvents: vi.fn().mockImplementation(async (_auth, query) => {
      const offset = query?.offset ?? 0
      const limit = query?.limit ?? 10
      const allEvents = Array.from({ length: 12 }, (_, idx) => ({
        eventId: `evt_${idx + 1}`,
        action: idx % 2 === 0 ? 'oauth.login.denied' : 'admin.user.force_logout',
        category: idx % 2 === 0 ? 'oauth' : 'revocation',
        outcome: idx % 2 === 0 ? ('denied' as const) : ('success' as const),
        actorLabel: 'admin@example.test',
        targetLabel: `member${idx + 1}@example.test`,
        reasonCode: idx % 2 === 0 ? 'oauth_user_not_authorized' : null,
        summary: `合成审计事件 #${idx + 1}`,
        occurredAtMs: now - idx * 60_000
      }))
      const filtered =
        query?.category && query.category !== 'all'
          ? allEvents.filter((e) => e.category === query.category)
          : allEvents
      const slice = filtered.slice(offset, offset + limit)
      return {
        events: slice,
        total: filtered.length,
        limit,
        offset,
        hasMore: offset + slice.length < filtered.length
      } satisfies HubAdminAuditResponse
    }),
    ...overrides
  }
}

function seedConnectedDrawerSession(user: HubUserProfile) {
  const now = Date.now()
  const profile: HubServerProfile = {
    id: 'srv_rhea722',
    displayName: 'RHEA722 Hub',
    endpointUrl: 'https://hub.example.test',
    wsUrl: 'wss://hub.example.test/api/hub/v1/ws',
    hubId: 'hub_rhea722',
    hubVersion: '0.27.1',
    hubRuntime: 'rust',
    protocolVersion: '1',
    minClientVersion: '0.27.0',
    compatibility: null,
    latencyMs: 8,
    serverTimeMs: now,
    clockOffsetMs: 0,
    tlsEnabled: true,
    userAuthEnabled: true,
    connectionState: 'connected',
    lastError: null,
    lastProbedAtMs: now,
    accounts: [
      {
        accountId: user.accountId,
        tenantId: user.tenantId,
        ownerId: user.userId,
        deviceId: 'dev_722',
        deviceName: 'Web',
        deviceKeyFingerprint: 'fp_722',
        sessionId: 'sess_722',
        accessToken: 'tok_722',
        refreshToken: 'ref_722',
        accessExpiresAtMs: now + 600_000,
        refreshExpiresAtMs: now + 86_400_000,
        scopes: ['sync:read', 'sync:write'],
        pairedAtMs: now,
        authMode: 'user_password',
        user
      }
    ]
  }
  const scopeKey = makeHubScopeKey('hub_rhea722', user.accountId)
  const scope = {
    ...createEmptyScopedHubData('hub_rhea722', user.accountId),
    authMe: {
      user,
      currentDevice: {
        deviceId: 'dev_722',
        tenantId: user.tenantId,
        accountId: user.accountId,
        ownerId: user.userId,
        deviceName: 'Web',
        platform: 'web',
        deviceKeyFingerprint: 'fp_722',
        sessionId: 'sess_722',
        accessExpiresAtMs: now + 600_000,
        refreshExpiresAtMs: now + 86_400_000,
        scopes: ['sync:read', 'sync:write'],
        createdAtMs: now,
        lastSeenAtMs: now
      },
      hubId: 'hub_rhea722',
      protocolVersion: '1',
      minClientVersion: '0.27.0',
      serverTimeMs: now,
      wsPath: '/api/hub/v1/ws'
    }
  }
  useHubConnectionStore.setState({
    profiles: [profile],
    activeProfileId: 'srv_rhea722',
    activeAccountId: user.accountId,
    scopedData: { [scopeKey]: scope }
  })
  useUnifiedSurfaceStore.setState({ hubOpsDrawer: 'server' })
}

afterEach(() => {
  vi.restoreAllMocks()
  useUnifiedSurfaceStore.setState({ hubOpsDrawer: null })
  while (mounted.length > 0) {
    const item = mounted.pop()!
    act(() => item.root.unmount())
    if (item.el.parentNode) item.el.parentNode.removeChild(item.el)
  }
})

describe('RHEA-722 AdminGovernancePanel role gate, governance flows, responsive & theme safety', () => {
  it('renders a Rust deny entry as blocked, never successful', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      entries: [{
        auditId: 'audit_1', atMs: 1730000000000, outcome: 'deny', action: 'oauth.login',
        actorId: 'actor', targetUserId: 'target', reasonCode: 'INVITATION_REQUIRED'
      }]
    }))
    const container = mount(createElement(AdminGovernancePanel, {
      currentUser: ADMIN_USER,
      auth: SYNTH_AUTH,
      initialTab: 'audit'
    }))
    await flushMicrotasks()
    const row = findByTestId(container, 'admin-audit-row-audit_1')
    expect(row?.textContent).toContain('已拦截')
    expect(row?.textContent).not.toContain('成功')
  })

  it('renders NOTHING for non-admin users and never calls admin APIs; HubOpsDrawer hides admin tab for non-admin', async () => {
    const client = makeSyntheticAdminClient()
    const panelContainer = mount(
      createElement(AdminGovernancePanel, {
        currentUser: REGULAR_USER,
        auth: SYNTH_AUTH,
        client
      })
    )
    await flushMicrotasks()

    expect(findByTestId(panelContainer, 'admin-governance-panel')).toBeUndefined()
    expect(panelContainer.childNodes.length).toBe(0)
    expect(client.fetchAdminUsers).not.toHaveBeenCalled()

    // HubOpsDrawer mount test: non-admin sees NO admin tab; admin sees admin tab
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ hasPassword: true, identities: [], availableProviders: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    )
    act(() => seedConnectedDrawerSession(REGULAR_USER))
    const memberDrawer = mount(createElement(HubOpsDrawer))
    await flushMicrotasks()
    expect(findByTestId(memberDrawer, 'hub-ops-tab-admin')).toBeUndefined()

    act(() => seedConnectedDrawerSession(ADMIN_USER))
    const adminDrawer = mount(createElement(HubOpsDrawer))
    await flushMicrotasks()
    expect(findByTestId(adminDrawer, 'hub-ops-tab-admin')).toBeTruthy()
  })

  it('locks down gracefully if backend rejects with 403 forbidden', async () => {
    const forbiddenClient = makeSyntheticAdminClient({
      fetchAdminUsers: vi
        .fn()
        .mockRejectedValue(new HubClientError(403, 'forbidden', 'Admin role required'))
    })
    const container = mount(
      createElement(AdminGovernancePanel, {
        currentUser: ADMIN_USER,
        auth: SYNTH_AUTH,
        client: forbiddenClient
      })
    )
    await flushMicrotasks()

    const notice = findByTestId(container, 'admin-forbidden-notice')
    expect(notice?.getAttribute('data-auth-error-code')).toBe('forbidden')
    expect(findByTestId(container, 'admin-users-section')).toBeUndefined()
  })

  it('protects last active admin, pre-creates user with one-time password, toggles member status, and forces logout', async () => {
    const client = makeSyntheticAdminClient()
    const container = mount(
      createElement(AdminGovernancePanel, {
        currentUser: ADMIN_USER,
        auth: SYNTH_AUTH,
        client
      })
    )
    await flushMicrotasks()

    // Last active admin protection
    expect(findByTestId(container, 'last-admin-guard-usr_admin_1')).toBeTruthy()
    expect(findByTestId(container, 'admin-user-toggle-usr_admin_1')?.disabled).toBe(true)
    expect(findByTestId(container, 'admin-user-role-select-usr_admin_1')?.disabled).toBe(true)

    // Login method badges rendered (GitHub + Password on admin, Google + Password on member)
    expect(findByTestId(container, 'user-methods-usr_admin_1')?.textContent).toContain('GitHub')
    expect(findByTestId(container, 'user-methods-usr_member_1')?.textContent).toContain('Google')

    // Pre-create pending account with one-time temporary password
    act(() => clickNode(findByTestId(container, 'admin-open-create-user-btn')))
    act(() => {
      changeInputValue(findByTestId(container, 'admin-create-user-email'), 'invitee@example.test')
      changeInputValue(findByTestId(container, 'admin-create-user-name'), 'Invitee')
    })
    await act(async () => {
      findByTestId(container, 'admin-create-user-form')?.dispatchEvent(
        new FakeEvent('submit', { bubbles: true })
      )
    })
    await flushMicrotasks()

    expect(client.createAdminUser).toHaveBeenCalledWith(
      SYNTH_AUTH,
      expect.objectContaining({ role: 'member' })
    )
    expect(findByTestId(container, 'admin-one-time-password-value')?.textContent).toBe(
      'SynthTmp#9988'
    )

    // Disable member user
    await act(async () => {
      clickNode(findByTestId(container, 'admin-user-toggle-usr_member_1'))
    })
    await flushMicrotasks()
    expect(client.updateAdminUser).toHaveBeenCalledWith(SYNTH_AUTH, 'usr_member_1', {
      disabled: true
    })

    // Force logout all devices (2-step confirmation)
    act(() => clickNode(findByTestId(container, 'admin-user-force-logout-usr_member_1')))
    await act(async () => {
      clickNode(findByTestId(container, 'admin-user-confirm-logout-usr_member_1'))
    })
    await flushMicrotasks()
    expect(client.forceLogoutAdminUser).toHaveBeenCalledWith(SYNTH_AUTH, 'usr_member_1')
    expect(findByTestId(container, 'admin-users-notice')?.textContent).toContain('吊销会话 3 个')
  })

  it('manages registration policy (closed/invite_only), creates one-time invite link, revokes invite, and paginates audit log', async () => {
    const client = makeSyntheticAdminClient()
    const container = mount(
      createElement(AdminGovernancePanel, {
        currentUser: ADMIN_USER,
        auth: SYNTH_AUTH,
        initialTab: 'invites',
        client
      })
    )
    await flushMicrotasks()

    expect(findByTestId(container, 'admin-registration-policy-badge')?.textContent).toContain(
      'closed'
    )

    // Switch to invite_only (never offers open registration)
    await act(async () => {
      clickNode(findByTestId(container, 'policy-option-invite-only'))
    })
    await flushMicrotasks()
    expect(client.updateRegistrationPolicy).toHaveBeenCalledWith(SYNTH_AUTH, 'invite_only')

    // Create invite -> shows one-time URL
    await act(async () => {
      findByTestId(container, 'admin-create-invite-form')?.dispatchEvent(
        new FakeEvent('submit', { bubbles: true })
      )
    })
    await flushMicrotasks()
    expect(findByTestId(container, 'admin-fresh-invite-url')?.textContent).toBe(
      'https://hub.example.test/invite/tok_once_synthetic_722'
    )

    // Revoke existing invite
    act(() => clickNode(findByTestId(container, 'admin-revoke-invite-inv_active_001')))
    await act(async () => {
      clickNode(findByTestId(container, 'admin-confirm-revoke-invite-inv_active_001'))
    })
    await flushMicrotasks()
    expect(client.revokeAdminInvite).toHaveBeenCalledWith(SYNTH_AUTH, 'inv_active_001')

    // Audit tab pagination & category filter
    const auditContainer = mount(
      createElement(AdminGovernancePanel, {
        currentUser: ADMIN_USER,
        auth: SYNTH_AUTH,
        initialTab: 'audit',
        client
      })
    )
    await flushMicrotasks()

    expect(findByTestId(auditContainer, 'admin-audit-page-info')?.textContent).toContain('1–10 / 共 12')
    await act(async () => {
      clickNode(findByTestId(auditContainer, 'admin-audit-next-btn'))
    })
    await flushMicrotasks()
    expect(findByTestId(auditContainer, 'admin-audit-page-info')?.textContent).toContain('11–12 / 共 12')

    await act(async () => {
      clickNode(findByTestId(auditContainer, 'audit-filter-oauth'))
    })
    await flushMicrotasks()
    expect(findByTestId(auditContainer, 'admin-audit-page-info')?.textContent).toContain('共 6 条')
  })

  it('supports light/dark semantic theme tokens and narrow-screen mobile stacked cards without overflow', async () => {
    const client = makeSyntheticAdminClient()
    const docEl = testDoc.documentElement as unknown as { dataset?: Record<string, string> }
    docEl.dataset = { theme: 'dark' }

    const container = mount(
      createElement(AdminGovernancePanel, {
        currentUser: ADMIN_USER,
        auth: SYNTH_AUTH,
        client
      })
    )
    await flushMicrotasks()

    const panel = findByTestId(container, 'admin-governance-panel')!
    const panelCls = panel.getAttribute('class') ?? ''
    expect(panelCls).toContain('bg-canvas')
    expect(panelCls).toContain('border-line')
    expect(panelCls).not.toContain('bg-white')
    expect(panelCls).not.toContain('text-black')

    // Narrow mobile card container is present alongside md:block desktop table
    const mobileList = findByTestId(container, 'admin-users-mobile-list')
    expect(mobileList).toBeTruthy()
    expect(mobileList?.getAttribute('class')).toContain('md:hidden')
    expect(findByTestId(container, 'admin-user-card-usr_admin_1')).toBeTruthy()

    docEl.dataset = { theme: 'light' }
  })

  it('RHEA-748: warns clearly when resetting password on a pending account and allows enabling it directly', async () => {
    const pendingUser: HubAdminUserRecord = {
      userId: 'usr_pending_748',
      username: 'pending748',
      email: 'pending748@example.test',
      displayName: 'Pending User',
      role: 'member',
      disabled: false,
      status: 'pending',
      mustChangePassword: true,
      hasPassword: true,
      oauthProviders: [],
      createdAtMs: Date.now() - 10_000,
      lastLoginAtMs: null
    }
    const client = makeSyntheticAdminClient({
      fetchAdminUsers: vi.fn().mockResolvedValue([
        {
          userId: ADMIN_USER.userId,
          username: ADMIN_USER.username,
          email: 'admin@example.test',
          displayName: ADMIN_USER.displayName,
          role: 'admin',
          disabled: false,
          status: 'active',
          mustChangePassword: false,
          hasPassword: true,
          oauthProviders: [],
          createdAtMs: Date.now() - 100_000,
          lastLoginAtMs: Date.now()
        },
        pendingUser
      ])
    })
    const container = mount(
      createElement(AdminGovernancePanel, {
        currentUser: ADMIN_USER,
        auth: SYNTH_AUTH,
        client
      })
    )
    await flushMicrotasks()

    // Toggle button for pending user offers "启用"
    const toggleBtn = findByTestId(container, 'admin-user-toggle-usr_pending_748')
    expect(toggleBtn?.textContent).toContain('启用')

    // Reset password on pending user shows explicit pending activation guidance
    act(() => clickNode(findByTestId(container, 'admin-user-reset-password-usr_pending_748')))
    await act(async () => {
      clickNode(findByTestId(container, 'admin-user-confirm-reset-usr_pending_748'))
    })
    await flushMicrotasks()

    expect(client.resetAdminUserPassword).toHaveBeenCalledWith(SYNTH_AUTH, 'usr_pending_748')
    const noticeText = findByTestId(container, 'admin-users-notice')?.textContent ?? ''
    const bannerText = findByTestId(container, 'admin-one-time-password-banner')?.textContent ?? ''
    expect(noticeText).toContain('该账号当前仍为待激活（pending）状态，请点击启用后用户方可使用临时密码登录')
    expect(bannerText).toContain('该账号当前仍为待激活（pending）状态，请点击启用后用户方可使用临时密码登录')

    // Clicking "启用" activates the pending user (disabled: false)
    await act(async () => {
      clickNode(findByTestId(container, 'admin-user-toggle-usr_pending_748'))
    })
    await flushMicrotasks()
    expect(client.updateAdminUser).toHaveBeenCalledWith(SYNTH_AUTH, 'usr_pending_748', {
      disabled: false
    })
  })
})
