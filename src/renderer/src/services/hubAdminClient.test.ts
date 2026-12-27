import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildOAuthStartUrl,
  canUnlinkAuthMethod,
  canonicalizeAuthErrorCode,
  describeHubAuthError,
  extractInviteTokenFromPath,
  fetchHubAuthMethods,
  getInviteLifecycleStatus,
  isAdminRole,
  isLastActiveAdmin,
  normalizeOAuthProviders,
  parseOAuthCallbackParams,
  type HubAdminUserRecord
} from './hubAdminClient'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('RHEA-722 hubAdminClient contract & security helpers', () => {
  it('fails closed on OAuth providers and filters unknown/disabled entries', () => {
    expect(normalizeOAuthProviders(undefined)).toEqual([])
    expect(normalizeOAuthProviders([])).toEqual([])
    expect(
      normalizeOAuthProviders([
        'google',
        { id: 'github', enabled: true },
        { id: 'google', enabled: true },
        { provider: 'github', enabled: false },
        'facebook',
        'oidc'
      ])
    ).toEqual(['google', 'github'])
    expect(
      normalizeOAuthProviders([
        { id: 'google', enabled: false },
        { id: 'github', enabled: false }
      ])
    ).toEqual([])
  })

  it('fetches /api/hub/v1/auth/methods and falls back to /api/hub/v1/health on 404 with OAuth closed by default', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('not found', { status: 404 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            hubId: 'hub_18852',
            selfRegistrationEnabled: false
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )

    const info = await fetchHubAuthMethods('https://bots.example.test')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(info.source).toBe('health_fallback')
    expect(info.passwordEnabled).toBe(true)
    expect(info.oauthEnabled).toBe(false)
    expect(info.oauthProviders).toEqual([])
    expect(info.selfRegistrationEnabled).toBe(false)
    expect(info.registrationPolicy).toBe('closed')
  })

  it('reads enabled OAuth providers from /api/hub/v1/auth/methods without hardcoding client secrets', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          passwordEnabled: true,
          oauthProviders: ['google', 'github'],
          registrationPolicy: 'invite_only',
          selfRegistrationEnabled: false
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )

    const info = await fetchHubAuthMethods('https://bots.example.test')
    expect(info.source).toBe('auth_methods')
    expect(info.oauthEnabled).toBe(true)
    expect(info.oauthProviders).toEqual(['google', 'github'])
    expect(info.registrationPolicy).toBe('invite_only')
    expect(info.selfRegistrationEnabled).toBe(false)
  })

  it('builds server-side OAuth start URLs and blocks open-redirect returnTo values', () => {
    const safeUrl = buildOAuthStartUrl('https://bots.example.test/', 'google', {
      mode: 'invite',
      inviteToken: 'inv_synth_123',
      returnTo: '/settings'
    })
    expect(safeUrl).toBe(
      'https://bots.example.test/api/hub/v1/auth/oauth/google/start?mode=invite&invite=inv_synth_123&returnTo=%2Fsettings'
    )
    expect(safeUrl).not.toContain('client_id')
    expect(safeUrl).not.toContain('client_secret')

    const blockedExternal = buildOAuthStartUrl('https://bots.example.test', 'github', {
      mode: 'login',
      returnTo: '//evil.example/phish'
    })
    expect(blockedExternal).toBe(
      'https://bots.example.test/api/hub/v1/auth/oauth/github/start?mode=login'
    )
  })

  it('maps every finalized RHEA-721/722 auth error code and callback query parameter accurately', () => {
    expect(canonicalizeAuthErrorCode('oauth_user_not_authorized')).toBe('oauth_user_not_authorized')
    expect(canonicalizeAuthErrorCode('INVITATION_REQUIRED')).toBe('invite_required')
    expect(canonicalizeAuthErrorCode('ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED')).toBe(
      'account_takeover_blocked'
    )
    expect(canonicalizeAuthErrorCode('USER_DISABLED')).toBe('account_disabled')
    expect(canonicalizeAuthErrorCode('ACCOUNT_PENDING')).toBe('account_pending')
    expect(canonicalizeAuthErrorCode('MUST_CHANGE_PASSWORD')).toBe('must_change_password')
    expect(canonicalizeAuthErrorCode('INVITE_INVALID')).toBe('invite_invalid')
    expect(canonicalizeAuthErrorCode('INVITE_EXPIRED')).toBe('invite_expired')
    expect(canonicalizeAuthErrorCode('INVITE_EXHAUSTED')).toBe('invite_exhausted')
    expect(canonicalizeAuthErrorCode('INVITE_REVOKED')).toBe('invite_revoked')
    expect(canonicalizeAuthErrorCode('ADMIN_REQUIRED', 403)).toBe('forbidden')
    expect(canonicalizeAuthErrorCode('LAST_ADMIN', 409)).toBe('last_admin_protected')
    expect(canonicalizeAuthErrorCode('LAST_LOGIN_METHOD', 409)).toBe('cannot_unlink_last_auth_method')
    expect(canonicalizeAuthErrorCode('OAUTH_DISABLED', 404)).toBe('oauth_disabled')
    expect(canonicalizeAuthErrorCode('registration_closed')).toBe('registration_closed')

    const oauthDenied = describeHubAuthError('oauth_user_not_authorized')
    expect(oauthDenied.title).toContain('尚未获得')
    expect(oauthDenied.guidance).toContain('管理员')

    const pendingErr = describeHubAuthError('ACCOUNT_PENDING')
    expect(pendingErr.code).toBe('account_pending')
    expect(pendingErr.message).toContain('不会通过外部 OAuth 同名邮箱自动认领')

    const callback = parseOAuthCallbackParams('?auth_error=oauth_user_not_authorized&linked=google')
    expect(callback.authError?.code).toBe('oauth_user_not_authorized')
    expect(callback.linkedProvider).toBe('google')
  })

  it('supports nested health.auth.* fallback fields from Rust Hub /api/hub/v1/health', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('not found', { status: 404 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            hubId: 'hub_18852',
            auth: {
              selfRegistrationEnabled: false,
              registrationPolicy: 'invite_only',
              oauthProviders: []
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      )

    const info = await fetchHubAuthMethods('https://bots.example.test')
    expect(info.source).toBe('health_fallback')
    expect(info.registrationPolicy).toBe('invite_only')
    expect(info.selfRegistrationEnabled).toBe(false)
    expect(info.oauthEnabled).toBe(false)
    expect(info.oauthProviders).toEqual([])
  })

  it('extracts /invite/:token path cleanly and rejects unrelated paths', () => {
    expect(extractInviteTokenFromPath('/invite/tok_abc_123')).toBe('tok_abc_123')
    expect(extractInviteTokenFromPath('/invite/tok%2Fencoded/')).toBe('tok/encoded')
    expect(extractInviteTokenFromPath('/invite/')).toBeNull()
    expect(extractInviteTokenFromPath('/settings')).toBeNull()
    expect(extractInviteTokenFromPath('/')).toBeNull()
  })

  it('enforces last-active-admin protection, last-auth-method unlink protection, and invite lifecycle states', () => {
    const admin1: HubAdminUserRecord = {
      userId: 'u_admin_1',
      username: 'root_admin',
      email: 'admin@example.test',
      displayName: 'Admin One',
      role: 'admin',
      status: 'active',
      disabled: false,
      hasPassword: true,
      oauthProviders: []
    }
    const disabledAdmin: HubAdminUserRecord = {
      ...admin1,
      userId: 'u_admin_2',
      username: 'disabled_admin',
      status: 'disabled',
      disabled: true
    }
    const member: HubAdminUserRecord = {
      ...admin1,
      userId: 'u_member_1',
      username: 'member_one',
      role: 'user'
    }

    expect(isLastActiveAdmin([admin1, disabledAdmin, member], admin1)).toBe(true)
    expect(isLastActiveAdmin([admin1, disabledAdmin, member], member)).toBe(false)

    const secondActiveAdmin: HubAdminUserRecord = { ...disabledAdmin, status: 'active', disabled: false }
    expect(isLastActiveAdmin([admin1, secondActiveAdmin, member], admin1)).toBe(false)

    expect(canUnlinkAuthMethod(false, [{ provider: 'google' }])).toBe(false)
    expect(canUnlinkAuthMethod(true, [{ provider: 'google' }])).toBe(true)
    expect(canUnlinkAuthMethod(false, [{ provider: 'google' }, { provider: 'github' }])).toBe(true)

    const now = 1_800_000_000_000
    expect(
      getInviteLifecycleStatus({ maxUses: 5, usedCount: 1, expiresAtMs: now + 60_000, revokedAtMs: null }, now)
    ).toBe('valid')
    expect(
      getInviteLifecycleStatus({ maxUses: 5, usedCount: 1, expiresAtMs: now + 60_000, revokedAtMs: now - 10 }, now)
    ).toBe('revoked')
    expect(
      getInviteLifecycleStatus({ maxUses: 5, usedCount: 1, expiresAtMs: now - 1, revokedAtMs: null }, now)
    ).toBe('expired')
    expect(
      getInviteLifecycleStatus({ maxUses: 2, usedCount: 2, expiresAtMs: now + 60_000, revokedAtMs: null }, now)
    ).toBe('exhausted')

    expect(isAdminRole('admin')).toBe(true)
    expect(isAdminRole('user')).toBe(false)
    expect(isAdminRole(undefined)).toBe(false)
  })
})
