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
import {
  type HubAdminApiClient,
  type HubAuthMethodsInfo,
  type HubInvitePreview,
  type HubLoginCredentialsResult,
  type HubMyAuthIdentitiesResponse
} from '@/services/hubAdminClient'
import { HubClientError, type HubAuthParams } from '@/services/hubClient'
import {
  AccountAuthMethodsPanel,
  DynamicHubLoginForm,
  InviteActivationView
} from './index'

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

function submitForm(node: ReturnType<typeof findByTestId>) {
  if (!node) throw new Error('Expected form node to submit')
  node.dispatchEvent(new FakeEvent('submit', { bubbles: true }))
}

function makeSyntheticLoginResult(overrides: Partial<HubLoginCredentialsResult> = {}): HubLoginCredentialsResult {
  const now = Date.now()
  return {
    accessToken: 'synth_access_tok',
    refreshToken: 'synth_refresh_tok',
    accessExpiresAtMs: now + 600_000,
    refreshExpiresAtMs: now + 86_400_000,
    hubId: 'hub_synth_722',
    user: {
      userId: 'usr_synth_1',
      username: 'lab_legacy_user',
      displayName: 'Lab User',
      tenantId: 'tenant_default',
      accountId: 'acct_lab',
      role: 'user'
    },
    device: {
      deviceId: 'dev_synth_web',
      tenantId: 'tenant_default',
      accountId: 'acct_lab',
      ownerId: 'usr_synth_1',
      deviceName: 'Synthetic Web',
      platform: 'web',
      deviceKeyFingerprint: 'fp_synth',
      sessionId: 'sess_synth',
      accessExpiresAtMs: now + 600_000,
      refreshExpiresAtMs: now + 86_400_000,
      scopes: ['sync:read', 'sync:write'],
      createdAtMs: now,
      lastSeenAtMs: now
    },
    ...overrides
  }
}

const SYNTH_AUTH: HubAuthParams = {
  endpointUrl: 'https://hub.example.test',
  accessToken: 'synth_bearer_token',
  clockOffsetMs: 0,
  hubId: 'hub_synth_722',
  accountId: 'acct_lab'
}

afterEach(() => {
  vi.restoreAllMocks()
  while (mounted.length > 0) {
    const item = mounted.pop()!
    act(() => item.root.unmount())
    if (item.el.parentNode) item.el.parentNode.removeChild(item.el)
  }
})

describe('RHEA-722 DynamicHubLoginForm, ForceChangePasswordGate, InviteActivationView & AccountAuthMethodsPanel', () => {
  it('completely hides OAuth buttons by default when backend reports oauthProviders=[]', async () => {
    const closedMethods: HubAuthMethodsInfo = {
      passwordEnabled: true,
      oauthProviders: [],
      oauthEnabled: false,
      registrationPolicy: 'closed',
      selfRegistrationEnabled: false,
      source: 'auth_methods'
    }
    const fetchAuthMethods = vi.fn().mockResolvedValue(closedMethods)
    const container = mount(
      createElement(DynamicHubLoginForm, {
        endpointUrl: 'https://hub.example.test',
        client: {
          fetchAuthMethods,
          loginWithCredentials: vi.fn(),
          changePassword: vi.fn()
        }
      })
    )
    await flushMicrotasks()

    expect(fetchAuthMethods).toHaveBeenCalledWith('https://hub.example.test')
    expect(findByTestId(container, 'auth-username-input')).toBeTruthy()
    expect(findByTestId(container, 'auth-password-input')).toBeTruthy()
    expect(findByTestId(container, 'oauth-providers-section')).toBeUndefined()
    expect(findByTestId(container, 'oauth-login-btn-google')).toBeUndefined()
    expect(findByTestId(container, 'oauth-login-btn-github')).toBeUndefined()
    expect(findByTestId(container, 'registration-closed-hint')?.textContent).toContain('关闭公开自助注册')
  })

  it('dynamically renders Google and GitHub OAuth buttons ONLY when backend enables them and navigates without frontend secrets', async () => {
    const enabledMethods: HubAuthMethodsInfo = {
      passwordEnabled: true,
      oauthProviders: ['google', 'github'],
      oauthEnabled: true,
      registrationPolicy: 'invite_only',
      selfRegistrationEnabled: false,
      source: 'auth_methods'
    }
    const onOAuthNavigate = vi.fn()
    const container = mount(
      createElement(DynamicHubLoginForm, {
        endpointUrl: 'https://hub.example.test',
        initialAuthMethods: enabledMethods,
        onOAuthNavigate
      })
    )

    const googleBtn = findByTestId(container, 'oauth-login-btn-google')
    const githubBtn = findByTestId(container, 'oauth-login-btn-github')
    expect(googleBtn).toBeTruthy()
    expect(githubBtn).toBeTruthy()

    act(() => clickNode(googleBtn))
    expect(onOAuthNavigate).toHaveBeenCalledWith(
      'google',
      'https://hub.example.test/api/hub/v1/auth/oauth/google/start?mode=login'
    )
    act(() => clickNode(githubBtn))
    expect(onOAuthNavigate).toHaveBeenCalledWith(
      'github',
      'https://hub.example.test/api/hub/v1/auth/oauth/github/start?mode=login'
    )
  })

  it('surfaces controlled error states: oauth_user_not_authorized, registration_closed, invite_required, account_disabled', async () => {
    // 1. OAuth unknown user rejected via callback query
    const oauthRejectedContainer = mount(
      createElement(DynamicHubLoginForm, {
        endpointUrl: 'https://hub.example.test',
        initialAuthMethods: {
          passwordEnabled: true,
          oauthProviders: ['google'],
          oauthEnabled: true,
          registrationPolicy: 'invite_only',
          selfRegistrationEnabled: false,
          source: 'auth_methods'
        },
        callbackSearch: '?auth_error=INVITATION_REQUIRED'
      })
    )
    const oauthErr = findByTestId(oauthRejectedContainer, 'auth-form-error')
    expect(oauthErr?.getAttribute('data-auth-error-code')).toBe('oauth_user_not_authorized')
    expect(oauthErr?.textContent).toContain('尚未获得本服务器访问授权')
    expect(oauthErr?.textContent).toContain('请联系服务器管理员')

    // 2. account_disabled returned on password login
    const loginMock = vi
      .fn()
      .mockRejectedValueOnce(new HubClientError(403, 'account_disabled', 'Account disabled'))
      .mockRejectedValueOnce(new HubClientError(403, 'registration_closed', 'Closed'))
      .mockRejectedValueOnce(new HubClientError(403, 'invite_required', 'Invite needed'))

    const formContainer = mount(
      createElement(DynamicHubLoginForm, {
        endpointUrl: 'https://hub.example.test',
        initialAuthMethods: {
          passwordEnabled: true,
          oauthProviders: [],
          oauthEnabled: false,
          registrationPolicy: 'closed',
          selfRegistrationEnabled: false,
          source: 'auth_methods'
        },
        client: {
          fetchAuthMethods: vi.fn(),
          loginWithCredentials: loginMock,
          changePassword: vi.fn()
        }
      })
    )

    act(() => {
      changeInputValue(findByTestId(formContainer, 'auth-username-input'), 'legacy_18852_user')
      changeInputValue(findByTestId(formContainer, 'auth-password-input'), 'synth_pass_1234')
    })

    await act(async () => {
      submitForm(findByTestId(formContainer, 'user-login-form'))
    })
    expect(findByTestId(formContainer, 'auth-form-error')?.getAttribute('data-auth-error-code')).toBe(
      'account_disabled'
    )

    await act(async () => {
      submitForm(findByTestId(formContainer, 'user-login-form'))
    })
    expect(findByTestId(formContainer, 'auth-form-error')?.getAttribute('data-auth-error-code')).toBe(
      'registration_closed'
    )

    await act(async () => {
      submitForm(findByTestId(formContainer, 'user-login-form'))
    })
    expect(findByTestId(formContainer, 'auth-form-error')?.getAttribute('data-auth-error-code')).toBe(
      'invite_required'
    )
  })

  it('blocks workspace entry on must_change_password until password change completes', async () => {
    const onAuthenticated = vi.fn()
    const changePassword = vi.fn().mockResolvedValue({ ok: true as const })
    const loginWithCredentials = vi
      .fn()
      .mockResolvedValue(makeSyntheticLoginResult({ mustChangePassword: true }))

    const container = mount(
      createElement(DynamicHubLoginForm, {
        endpointUrl: 'https://hub.example.test',
        initialAuthMethods: {
          passwordEnabled: true,
          oauthProviders: [],
          oauthEnabled: false,
          registrationPolicy: 'closed',
          selfRegistrationEnabled: false,
          source: 'auth_methods'
        },
        client: {
          fetchAuthMethods: vi.fn(),
          loginWithCredentials,
          changePassword
        },
        onAuthenticated
      })
    )

    act(() => {
      changeInputValue(findByTestId(container, 'auth-username-input'), 'precreated@example.test')
      changeInputValue(findByTestId(container, 'auth-password-input'), 'TempPass!123')
    })
    await act(async () => {
      submitForm(findByTestId(container, 'user-login-form'))
    })

    // Must NOT enter workspace yet
    expect(onAuthenticated).not.toHaveBeenCalled()
    expect(findByTestId(container, 'force-change-password-gate')).toBeTruthy()

    // Mismatched confirm password is rejected client-side
    act(() => {
      changeInputValue(findByTestId(container, 'force-new-password-input'), 'NewStrongPass!99')
      changeInputValue(findByTestId(container, 'force-confirm-password-input'), 'Different!99')
    })
    await act(async () => {
      submitForm(findByTestId(container, 'force-change-password-form'))
    })
    expect(changePassword).not.toHaveBeenCalled()
    expect(findByTestId(container, 'force-change-password-error')).toBeTruthy()

    // Password shorter than 10 characters (e.g. 9 chars) is rejected client-side to match Rust backend
    expect(findByTestId(container, 'force-change-password-gate')?.textContent).toContain('至少 10 位')
    act(() => {
      changeInputValue(findByTestId(container, 'force-new-password-input'), 'Short9Pwd')
      changeInputValue(findByTestId(container, 'force-confirm-password-input'), 'Short9Pwd')
    })
    await act(async () => {
      submitForm(findByTestId(container, 'force-change-password-form'))
    })
    expect(changePassword).not.toHaveBeenCalled()
    expect(findByTestId(container, 'force-change-password-error')?.textContent).toContain('10 位')

    // Valid matching 10+ char new password completes gate and calls onAuthenticated
    act(() => {
      changeInputValue(findByTestId(container, 'force-new-password-input'), 'NewStrongPass!99')
      changeInputValue(findByTestId(container, 'force-confirm-password-input'), 'NewStrongPass!99')
    })
    await act(async () => {
      submitForm(findByTestId(container, 'force-change-password-form'))
    })
    expect(changePassword).toHaveBeenCalledWith(
      expect.objectContaining({ endpointUrl: 'https://hub.example.test', accessToken: 'synth_access_tok' }),
      { currentPassword: 'TempPass!123', newPassword: 'NewStrongPass!99' }
    )
    expect(onAuthenticated).toHaveBeenCalledTimes(1)
  })

  it('renders clear invalid states for expired, revoked, and exhausted invites without showing activation form', async () => {
    const cases: Array<{ status: HubInvitePreview['status']; expectedCode: string }> = [
      { status: 'expired', expectedCode: 'invite_expired' },
      { status: 'revoked', expectedCode: 'invite_revoked' },
      { status: 'exhausted', expectedCode: 'invite_exhausted' }
    ]

    for (const tc of cases) {
      const container = mount(
        createElement(InviteActivationView, {
          endpointUrl: 'https://hub.example.test',
          token: `inv_${tc.status}`,
          client: {
            previewInvite: vi.fn().mockResolvedValue({
              token: `inv_${tc.status}`,
              valid: false,
              status: tc.status,
              role: 'user',
              maxUses: 1,
              usedCount: tc.status === 'exhausted' ? 1 : 0,
              remainingUses: 0,
              expiresAtMs: Date.now() - 1000,
              passwordEnabled: true,
              oauthProviders: []
            }),
            activateInvite: vi.fn()
          }
        })
      )
      await flushMicrotasks()

      const err = findByTestId(container, 'invite-error-notice')
      expect(err?.getAttribute('data-auth-error-code')).toBe(tc.expectedCode)
      expect(findByTestId(container, 'invite-password-form')).toBeUndefined()
    }
  })

  it('activates a valid invite with email+password and hides OAuth buttons when disabled on server', async () => {
    const activateInvite = vi.fn().mockResolvedValue(makeSyntheticLoginResult())
    const onActivated = vi.fn()
    const onBackToLogin = vi.fn()

    const container = mount(
      createElement(InviteActivationView, {
        endpointUrl: 'https://hub.example.test',
        token: 'inv_valid_synth',
        client: {
          previewInvite: vi.fn().mockResolvedValue({
            token: 'inv_valid_synth',
            valid: true,
            status: 'valid',
            role: 'user',
            inviterName: 'Admin Alice',
            maxUses: 3,
            usedCount: 1,
            remainingUses: 2,
            expiresAtMs: Date.now() + 86_400_000,
            passwordEnabled: true,
            oauthProviders: []
          }),
          activateInvite
        },
        onActivated,
        onBackToLogin
      })
    )
    await flushMicrotasks()

    expect(findByTestId(container, 'invite-valid-summary')?.textContent).toContain('Admin Alice')
    expect(findByTestId(container, 'invite-oauth-section')).toBeUndefined()
    expect(findByTestId(container, 'invite-password-form')?.textContent).toContain('至少 10 位')

    // Reject 8-9 char password client-side (aligned with Rust backend 10-128 requirement)
    act(() => {
      changeInputValue(findByTestId(container, 'invite-email-input'), 'newuser@example.test')
      changeInputValue(findByTestId(container, 'invite-display-name-input'), 'New Member')
      changeInputValue(findByTestId(container, 'invite-password-input'), 'Only9Char')
      changeInputValue(findByTestId(container, 'invite-confirm-password-input'), 'Only9Char')
    })
    await act(async () => {
      submitForm(findByTestId(container, 'invite-password-form'))
    })
    expect(activateInvite).not.toHaveBeenCalled()
    expect(findByTestId(container, 'invite-form-error')?.textContent).toContain('10 位')

    act(() => {
      changeInputValue(findByTestId(container, 'invite-password-input'), 'StrongPass!2026')
      changeInputValue(findByTestId(container, 'invite-confirm-password-input'), 'StrongPass!2026')
    })
    await act(async () => {
      submitForm(findByTestId(container, 'invite-password-form'))
    })

    expect(activateInvite).toHaveBeenCalledWith(
      'https://hub.example.test',
      0,
      'inv_valid_synth',
      expect.objectContaining({
        email: 'newuser@example.test',
        displayName: 'New Member',
        password: 'StrongPass!2026'
      })
    )
    expect(onActivated).toHaveBeenCalledTimes(1)
    expect(findByTestId(container, 'invite-activated-success')?.textContent).toContain('账号已成功激活')
    expect(onBackToLogin).not.toHaveBeenCalled()
    act(() => clickNode(findByTestId(container, 'invite-login-btn')))
    expect(onBackToLogin).toHaveBeenCalledOnce()
  })

  it('protects against unlinking the last available auth method and allows 2-step unlink when password exists', async () => {
    // Case A: no password + only Google bound => unlink strictly disabled
    const lockedClient: Pick<HubAdminApiClient, 'fetchMyIdentities' | 'startOAuthLink' | 'unlinkMyIdentity'> = {
      fetchMyIdentities: vi.fn().mockResolvedValue({
        hasPassword: false,
        identities: [{ provider: 'google', email: 'only@example.test', linkedAtMs: Date.now() }],
        availableProviders: ['google', 'github']
      } satisfies HubMyAuthIdentitiesResponse),
      startOAuthLink: vi.fn().mockResolvedValue('https://github.com/login/oauth/authorize'),
      unlinkMyIdentity: vi.fn()
    }
    const onBindNavigate = vi.fn()
    const lockedContainer = mount(
      createElement(AccountAuthMethodsPanel, { auth: SYNTH_AUTH, client: lockedClient, onBindNavigate })
    )
    await flushMicrotasks()

    expect(findByTestId(lockedContainer, 'unlink-protected-google')?.textContent).toContain('禁止解绑')
    expect(findByTestId(lockedContainer, 'unlink-google-btn')).toBeUndefined()
    expect(findByTestId(lockedContainer, 'bind-github-btn')).toBeTruthy()

    await act(async () => { clickNode(findByTestId(lockedContainer, 'bind-github-btn')) })
    expect(lockedClient.startOAuthLink).toHaveBeenCalledWith(SYNTH_AUTH, 'github')
    expect(onBindNavigate).toHaveBeenCalledWith('github', 'https://github.com/login/oauth/authorize')

    // Case B: password exists + GitHub bound => 2-step unlink works
    const unlinkMyIdentity = vi.fn().mockResolvedValue({ ok: true as const })
    const unlockedClient: Pick<HubAdminApiClient, 'fetchMyIdentities' | 'startOAuthLink' | 'unlinkMyIdentity'> = {
      fetchMyIdentities: vi.fn().mockResolvedValue({
        hasPassword: true,
        identities: [{ provider: 'github', email: 'dev@example.test', linkedAtMs: Date.now() }],
        availableProviders: ['google', 'github']
      } satisfies HubMyAuthIdentitiesResponse),
      startOAuthLink: vi.fn(),
      unlinkMyIdentity
    }
    const unlockedContainer = mount(
      createElement(AccountAuthMethodsPanel, { auth: SYNTH_AUTH, client: unlockedClient })
    )
    await flushMicrotasks()

    act(() => clickNode(findByTestId(unlockedContainer, 'unlink-github-btn')))
    await act(async () => {
      clickNode(findByTestId(unlockedContainer, 'confirm-unlink-github-btn'))
    })
    expect(unlinkMyIdentity).toHaveBeenCalledWith(SYNTH_AUTH, 'github')
  })

  it('blocks window.location.assign in Electron desktop bridge mode without onOAuthActivate while preserving Stage 2 callback and pure Web flows', async () => {
    const win = window as unknown as Record<string, unknown> & {
      location?: { assign?: (url: string) => void }
    }
    const origElectron = win.electron
    const origApi = win.api
    const origDesktopOAuth = win.desktopHubOAuth
    const origBotark = win.botark
    const origLocation = win.location
    const assignSpy = vi.fn()
    win.location = { ...(origLocation ?? {}), assign: assignSpy }

    const makeOAuthInvitePreview = (): HubInvitePreview => ({
      token: 'inv_oauth_bridge',
      valid: true,
      status: 'valid',
      role: 'user',
      inviterName: 'Admin Alice',
      maxUses: 3,
      usedCount: 0,
      remainingUses: 3,
      expiresAtMs: Date.now() + 86_400_000,
      passwordEnabled: true,
      oauthProviders: ['google', 'github']
    })

    try {
      // 1. Electron desktop bridge detected (window.electron / window.api.serverProfiles / window.desktopHubOAuth / window.botark)
      //    WITHOUT onOAuthActivate -> fail-closed: hide OAuth buttons, show email/password notice, NEVER navigate main window.
      for (const bridgeSetup of [
        () => {
          win.electron = { serverProfiles: {} }
        },
        () => {
          win.api = { serverProfiles: {} }
        },
        () => {
          win.desktopHubOAuth = { start: vi.fn(), cancel: vi.fn() }
        },
        () => {
          win.botark = {}
        }
      ]) {
        delete win.electron
        delete win.api
        delete win.desktopHubOAuth
        delete win.botark
        assignSpy.mockClear()
        bridgeSetup()

        const desktopContainer = mount(
          createElement(InviteActivationView, {
            endpointUrl: 'https://hub.example.test',
            token: 'inv_oauth_bridge',
            client: {
              previewInvite: vi.fn().mockResolvedValue(makeOAuthInvitePreview()),
              activateInvite: vi.fn()
            }
          })
        )
        await flushMicrotasks()

        expect(findByTestId(desktopContainer, 'invite-oauth-section')).toBeUndefined()
        expect(findByTestId(desktopContainer, 'invite-oauth-btn-google')).toBeUndefined()
        expect(findByTestId(desktopContainer, 'invite-oauth-btn-github')).toBeUndefined()
        expect(findByTestId(desktopContainer, 'invite-desktop-oauth-unsupported')?.textContent).toContain(
          '邮箱与密码'
        )
        expect(findByTestId(desktopContainer, 'invite-password-form')).toBeTruthy()
        expect(assignSpy).not.toHaveBeenCalled()
      }

      // 2. Electron desktop bridge WITH explicit onOAuthActivate (Stage 2) -> renders buttons and calls onOAuthActivate
      delete win.electron
      delete win.api
      delete win.desktopHubOAuth
      delete win.botark
      win.electron = { serverProfiles: {} }
      assignSpy.mockClear()
      const onOAuthActivate = vi.fn()
      const wiredContainer = mount(
        createElement(InviteActivationView, {
          endpointUrl: 'https://hub.example.test',
          token: 'inv_oauth_bridge',
          client: {
            previewInvite: vi.fn().mockResolvedValue(makeOAuthInvitePreview()),
            activateInvite: vi.fn()
          },
          onOAuthActivate
        })
      )
      await flushMicrotasks()

      expect(findByTestId(wiredContainer, 'invite-desktop-oauth-unsupported')).toBeUndefined()
      const desktopGithubBtn = findByTestId(wiredContainer, 'invite-oauth-btn-github')
      expect(desktopGithubBtn).toBeTruthy()
      act(() => clickNode(desktopGithubBtn))
      expect(onOAuthActivate).toHaveBeenCalledWith(
        'github',
        'https://hub.example.test/api/hub/v1/auth/oauth/github/start?mode=invite&invite=inv_oauth_bridge'
      )
      expect(assignSpy).not.toHaveBeenCalled()

      // 3. Pure Web environment (no desktop bridge) WITHOUT onOAuthActivate -> preserves Web redirect
      delete win.electron
      delete win.api
      delete win.desktopHubOAuth
      delete win.botark
      assignSpy.mockClear()
      const webContainer = mount(
        createElement(InviteActivationView, {
          endpointUrl: 'https://hub.example.test',
          token: 'inv_oauth_bridge',
          client: {
            previewInvite: vi.fn().mockResolvedValue(makeOAuthInvitePreview()),
            activateInvite: vi.fn()
          }
        })
      )
      await flushMicrotasks()

      expect(findByTestId(webContainer, 'invite-desktop-oauth-unsupported')).toBeUndefined()
      const webGoogleBtn = findByTestId(webContainer, 'invite-oauth-btn-google')
      expect(webGoogleBtn).toBeTruthy()
      act(() => clickNode(webGoogleBtn))
      expect(assignSpy).toHaveBeenCalledWith(
        'https://hub.example.test/api/hub/v1/auth/oauth/google/start?mode=invite&invite=inv_oauth_bridge'
      )
    } finally {
      if (origElectron === undefined) delete win.electron
      else win.electron = origElectron
      if (origApi === undefined) delete win.api
      else win.api = origApi
      if (origDesktopOAuth === undefined) delete win.desktopHubOAuth
      else win.desktopHubOAuth = origDesktopOAuth
      if (origBotark === undefined) delete win.botark
      else win.botark = origBotark
      win.location = origLocation
    }
  })
})
