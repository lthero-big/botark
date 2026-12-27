import {
  buildReplayHeaders,
  HubClientError,
  normalizeServerUrl,
  WEB_HUB_CLIENT_VERSION,
  type HubAuthParams,
  type HubUserLoginResult
} from './hubClient'
import {
  getDesktopServerProfilesBridge,
  resolveDesktopActiveAccountId,
  resolveDesktopProxyHubId
} from './desktopHubVaultBridge'

export type HubOAuthProvider = 'google' | 'github'

export type HubUserRole = 'admin' | 'member' | 'user'

export type HubRegistrationPolicy = 'closed' | 'invite_only' | 'open'

export type HubAuthErrorCode =
  | 'oauth_user_not_authorized'
  | 'registration_closed'
  | 'invite_required'
  | 'account_disabled'
  | 'account_pending'
  | 'must_change_password'
  | 'oauth_disabled'
  | 'account_takeover_blocked'
  | 'invite_expired'
  | 'invite_revoked'
  | 'invite_exhausted'
  | 'invite_invalid'
  | 'last_admin_protected'
  | 'cannot_unlink_last_auth_method'
  | 'invalid_credentials'
  | 'rate_limited'
  | 'forbidden'
  | 'unauthorized'
  | 'unknown'

export interface HubAuthErrorDescriptor {
  readonly code: HubAuthErrorCode
  readonly rawCode: string
  readonly title: string
  readonly message: string
  readonly guidance?: string
  readonly tone: 'error' | 'warning' | 'info'
}

export interface HubAuthMethodsInfo {
  readonly passwordEnabled: boolean
  readonly oauthProviders: readonly HubOAuthProvider[]
  readonly oauthEnabled: boolean
  readonly registrationPolicy: HubRegistrationPolicy
  readonly selfRegistrationEnabled: boolean
  readonly source: 'auth_methods' | 'health_fallback'
}

export interface HubLoginCredentialsInput {
  readonly identifier: string
  readonly password: string
  readonly deviceName: string
  readonly platform?: 'web' | 'mac' | 'windows' | 'linux'
  readonly tenantId?: string
  readonly inviteToken?: string
}

export interface HubLoginUserProfile {
  readonly userId: string
  readonly username: string
  readonly email?: string | null
  readonly displayName: string
  readonly tenantId: string
  readonly accountId: string
  readonly role: HubUserRole
  readonly status?: 'active' | 'pending' | 'disabled'
  readonly createdAtMs?: number
  readonly lastLoginAtMs?: number
}

export interface HubLoginCredentialsResult extends Omit<HubUserLoginResult, 'user'> {
  readonly user?: HubLoginUserProfile | null
  readonly mustChangePassword?: boolean
}

export interface HubInvitePreview {
  readonly token: string
  readonly valid: boolean
  readonly status: 'valid' | 'expired' | 'revoked' | 'exhausted' | 'invalid'
  readonly role: HubUserRole
  readonly inviterName?: string
  readonly inviterEmail?: string
  readonly note?: string
  readonly maxUses: number
  readonly usedCount: number
  readonly remainingUses: number
  readonly expiresAtMs: number
  readonly passwordEnabled: boolean
  readonly oauthProviders: readonly HubOAuthProvider[]
  readonly emailHint?: string
}

export interface HubInviteActivationInput {
  readonly email: string
  readonly password: string
  readonly displayName?: string
  readonly deviceName: string
  readonly platform?: 'web' | 'mac' | 'windows' | 'linux'
}

export interface HubLinkedOAuthIdentity {
  readonly provider: HubOAuthProvider
  readonly providerSubject?: string
  readonly email?: string | null
  readonly emailVerified?: boolean
  readonly linkedAtMs?: number | null
}

export interface HubMyAuthIdentitiesResponse {
  readonly hasPassword: boolean
  readonly identities: readonly HubLinkedOAuthIdentity[]
  readonly availableProviders: readonly HubOAuthProvider[]
}

export interface HubAdminUserRecord {
  readonly userId: string
  readonly username: string
  readonly email?: string | null
  readonly emailVerified?: boolean
  readonly displayName: string
  readonly role: HubUserRole
  readonly status: 'active' | 'pending' | 'disabled'
  readonly disabled: boolean
  readonly mustChangePassword?: boolean
  readonly hasPassword: boolean
  readonly oauthProviders: readonly HubOAuthProvider[]
  readonly createdAtMs?: number
  readonly lastLoginAtMs?: number | null
  readonly activeDeviceCount?: number
}

export interface HubAdminCreateUserInput {
  readonly email: string
  readonly displayName?: string
  readonly role: HubUserRole
  readonly generateTemporaryPassword?: boolean
}

export interface HubAdminCreateUserResult {
  readonly user: HubAdminUserRecord
  readonly temporaryPassword?: string | null
}

export interface HubAdminUpdateUserPatch {
  readonly role?: HubUserRole
  readonly disabled?: boolean
  readonly displayName?: string
}

export interface HubAdminResetPasswordResult {
  readonly userId: string
  readonly temporaryPassword: string
  readonly mustChangePassword: boolean
  readonly revokedSessionCount?: number
}

export interface HubAdminForceLogoutResult {
  readonly userId: string
  readonly revokedSessionCount: number
  readonly closedWsCount?: number
}

export interface HubAdminInviteRecord {
  readonly inviteId: string
  readonly role: HubUserRole
  readonly maxUses: number
  readonly usedCount: number
  readonly expiresAtMs: number
  readonly createdAtMs: number
  readonly createdBy?: string
  readonly createdByEmail?: string | null
  readonly revokedAtMs?: number | null
  readonly note?: string | null
}

export interface HubAdminCreateInviteInput {
  readonly role: HubUserRole
  readonly maxUses: number
  readonly expiresInHours: number
  readonly note?: string
}

export interface HubAdminCreateInviteResult {
  readonly invite: HubAdminInviteRecord
  readonly token: string
  readonly invitePath: string
  readonly inviteUrl?: string
}

export interface HubAdminRegistrationPolicyView {
  readonly policy: HubRegistrationPolicy
  readonly selfRegistrationEnabled: boolean
  readonly updatedAtMs?: number
}

export type HubAuditCategory = 'all' | 'auth' | 'invite' | 'admin' | 'oauth' | 'revocation'

export interface HubAuditEventRecord {
  readonly eventId: string
  readonly action: string
  readonly category: Exclude<HubAuditCategory, 'all'> | string
  readonly outcome: 'success' | 'denied' | 'error'
  readonly actorId?: string | null
  readonly actorLabel?: string | null
  readonly targetId?: string | null
  readonly targetLabel?: string | null
  readonly reasonCode?: string | null
  readonly summary: string
  readonly occurredAtMs: number
}

export interface HubAdminAuditResponse {
  readonly events: readonly HubAuditEventRecord[]
  readonly total: number
  readonly limit: number
  readonly offset: number
  readonly hasMore: boolean
}

export interface HubAdminApiClient {
  fetchAuthMethods(endpointUrl: string): Promise<HubAuthMethodsInfo>
  loginWithCredentials(
    endpointUrl: string,
    clockOffsetMs: number,
    input: HubLoginCredentialsInput
  ): Promise<HubLoginCredentialsResult>
  changePassword(
    auth: HubAuthParams,
    input: { readonly currentPassword: string; readonly newPassword: string }
  ): Promise<{ readonly ok: true }>
  previewInvite(endpointUrl: string, token: string): Promise<HubInvitePreview>
  activateInvite(
    endpointUrl: string,
    clockOffsetMs: number,
    token: string,
    input: HubInviteActivationInput
  ): Promise<HubLoginCredentialsResult>
  fetchMyIdentities(auth: HubAuthParams): Promise<HubMyAuthIdentitiesResponse>
  startOAuthLink(auth: HubAuthParams, provider: HubOAuthProvider): Promise<string>
  unlinkMyIdentity(auth: HubAuthParams, provider: HubOAuthProvider): Promise<{ readonly ok: true }>
  fetchAdminUsers(auth: HubAuthParams): Promise<readonly HubAdminUserRecord[]>
  createAdminUser(
    auth: HubAuthParams,
    input: HubAdminCreateUserInput
  ): Promise<HubAdminCreateUserResult>
  updateAdminUser(
    auth: HubAuthParams,
    userId: string,
    patch: HubAdminUpdateUserPatch
  ): Promise<HubAdminUserRecord>
  resetAdminUserPassword(
    auth: HubAuthParams,
    userId: string
  ): Promise<HubAdminResetPasswordResult>
  forceLogoutAdminUser(
    auth: HubAuthParams,
    userId: string
  ): Promise<HubAdminForceLogoutResult>
  fetchRegistrationPolicy(auth: HubAuthParams): Promise<HubAdminRegistrationPolicyView>
  updateRegistrationPolicy(
    auth: HubAuthParams,
    policy: Extract<HubRegistrationPolicy, 'closed' | 'invite_only'>
  ): Promise<HubAdminRegistrationPolicyView>
  fetchAdminInvites(auth: HubAuthParams): Promise<readonly HubAdminInviteRecord[]>
  createAdminInvite(
    auth: HubAuthParams,
    input: HubAdminCreateInviteInput
  ): Promise<HubAdminCreateInviteResult>
  revokeAdminInvite(auth: HubAuthParams, inviteId: string): Promise<{ readonly ok: true }>
  fetchAdminAuditEvents(
    auth: HubAuthParams,
    query?: { readonly limit?: number; readonly offset?: number; readonly category?: HubAuditCategory }
  ): Promise<HubAdminAuditResponse>
}

export function normalizeOAuthProviders(raw: unknown): HubOAuthProvider[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<HubOAuthProvider>()
  for (const item of raw) {
    const value =
      typeof item === 'string'
        ? item.trim().toLowerCase()
        : item && typeof item === 'object' && typeof (item as Record<string, unknown>)['id'] === 'string'
          ? String((item as Record<string, unknown>)['id']).trim().toLowerCase()
          : item &&
              typeof item === 'object' &&
              typeof (item as Record<string, unknown>)['provider'] === 'string'
            ? String((item as Record<string, unknown>)['provider']).trim().toLowerCase()
            : ''
    const enabled =
      typeof item === 'object' && item !== null && 'enabled' in (item as Record<string, unknown>)
        ? (item as Record<string, unknown>)['enabled'] !== false
        : true
    if (!enabled) continue
    if (value === 'google' || value === 'github') {
      seen.add(value)
    }
  }
  return Array.from(seen)
}

export function oauthProviderLabel(provider: HubOAuthProvider): string {
  return provider === 'google' ? 'Google' : 'GitHub'
}

export function canonicalizeAuthErrorCode(rawCode?: string | null, status?: number): HubAuthErrorCode {
  const normalized = (rawCode ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')

  if (
    normalized === 'oauth_user_not_authorized' ||
    normalized === 'oauth_not_authorized' ||
    normalized === 'oauth_unknown_user' ||
    normalized === 'oauth_access_denied_uninvited'
  ) {
    return 'oauth_user_not_authorized'
  }
  if (
    normalized === 'registration_closed' ||
    normalized === 'self_registration_disabled' ||
    normalized === 'signup_disabled'
  ) {
    return 'registration_closed'
  }
  if (normalized === 'invite_required' || normalized === 'invitation_required') {
    return 'invite_required'
  }
  if (
    normalized === 'account_disabled' ||
    normalized === 'user_disabled' ||
    normalized === 'account_suspended'
  ) {
    return 'account_disabled'
  }
  if (normalized === 'account_pending' || normalized === 'user_pending') {
    return 'account_pending'
  }
  if (normalized === 'must_change_password' || normalized === 'password_change_required') {
    return 'must_change_password'
  }
  if (
    normalized === 'oauth_disabled' ||
    normalized === 'oauth_provider_disabled' ||
    normalized === 'external_auth_disabled'
  ) {
    return 'oauth_disabled'
  }
  if (
    normalized === 'account_takeover_blocked' ||
    normalized === 'account_exists_explicit_link_required' ||
    normalized === 'email_already_registered' ||
    normalized === 'email_not_verified' ||
    normalized === 'oauth_email_conflict' ||
    normalized === 'explicit_link_required'
  ) {
    return 'account_takeover_blocked'
  }
  if (normalized === 'invite_expired') return 'invite_expired'
  if (normalized === 'invite_revoked') return 'invite_revoked'
  if (normalized === 'invite_exhausted' || normalized === 'invite_max_uses_reached') {
    return 'invite_exhausted'
  }
  if (normalized === 'invite_invalid' || normalized === 'invite_not_found') return 'invite_invalid'
  if (
    normalized === 'last_admin' ||
    normalized === 'last_admin_protected' ||
    normalized === 'cannot_disable_last_admin' ||
    normalized === 'cannot_demote_last_admin'
  ) {
    return 'last_admin_protected'
  }
  if (
    normalized === 'cannot_unlink_last_auth_method' ||
    normalized === 'last_auth_method_protected' ||
    normalized === 'last_login_method'
  ) {
    return 'cannot_unlink_last_auth_method'
  }
  if (normalized === 'invalid_credentials' || normalized === 'wrong_password') {
    return 'invalid_credentials'
  }
  if (normalized === 'rate_limited' || status === 429) return 'rate_limited'
  if (normalized === 'admin_required' || normalized === 'forbidden' || status === 403) {
    return 'forbidden'
  }
  if (normalized === 'unauthorized' || status === 401) return 'unauthorized'
  return 'unknown'
}

export function describeHubAuthError(
  rawCode?: string | null,
  rawMessage?: string | null,
  status?: number
): HubAuthErrorDescriptor {
  // Legacy connection stores can return only the formatted error string.
  if (!rawCode?.trim() || rawCode === 'unknown') {
    const keywords = rawMessage?.match(/[a-z0-9_-]+/gi)
    rawCode = keywords?.find((key) => canonicalizeAuthErrorCode(key) !== 'unknown') ?? rawCode
  }
  const code = canonicalizeAuthErrorCode(rawCode, status)
  const fallbackRaw = rawMessage?.trim() || ''

  switch (code) {
    case 'oauth_user_not_authorized':
      return {
        code,
        rawCode: rawCode || code,
        title: '外部账号尚未获得本服务器访问授权',
        message:
          'Google / GitHub 身份已验证，但当前 BotArk Hub 默认拒绝未授权外部用户，不会自动创建账号或发放会话。',
        guidance:
          '请联系服务器管理员获取受控邀请链接，或使用已授权的邮箱 / 用户名密码登录后在账号安全中显式绑定外部登录方式。',
        tone: 'warning'
      }
    case 'registration_closed':
      return {
        code,
        rawCode: rawCode || code,
        title: '当前服务器已关闭自助注册',
        message: '管理员已将注册策略设为关闭状态，仅已存在账号可登录。',
        guidance: '如需访问权限，请联系管理员预创建账号或签发受控邀请链接。',
        tone: 'warning'
      }
    case 'invite_required':
      return {
        code,
        rawCode: rawCode || code,
        title: '需要管理员邀请链接才可激活新账号',
        message: '本服务器未开放公开注册，必须通过有效管理员邀请链接完成受控激活。',
        guidance: '请向管理员索取有效的 /invite/... 邀请链接后再完成注册。',
        tone: 'warning'
      }
    case 'account_disabled':
      return {
        code,
        rawCode: rawCode || code,
        title: '该账号已被停用',
        message: '管理员已停用此账号的访问权限，原有设备令牌与实时会话均已失效。',
        guidance: '如有疑问，请联系服务器管理员核实并恢复账号状态。',
        tone: 'error'
      }
    case 'account_pending':
      return {
        code,
        rawCode: rawCode || code,
        title: '该账号尚未完成激活',
        message: '管理员已预创建此账号，但尚未完成首次密码激活。系统不会通过外部 OAuth 同名邮箱自动认领待激活账号。',
        guidance: '请使用管理员提供的临时密码登录改密，或联系管理员获取有效邀请链接。',
        tone: 'warning'
      }
    case 'must_change_password':
      return {
        code,
        rawCode: rawCode || code,
        title: '首次登录需立即修改临时密码',
        message: '该账号由管理员预创建或已重置密码。完成新密码设置前，系统会阻止进入工作区。',
        guidance: '请在下方设置符合复杂度要求的新密码以继续使用。',
        tone: 'info'
      }
    case 'oauth_disabled':
      return {
        code,
        rawCode: rawCode || code,
        title: '外部 OAuth 登录当前已关闭',
        message: '当前服务器未开启该外部登录方式，请使用邮箱或用户名 + 密码登录。',
        tone: 'warning'
      }
    case 'account_takeover_blocked':
      return {
        code,
        rawCode: rawCode || code,
        title: '已拦截潜在的账号合并风险',
        message:
          '为防止未验证邮箱或跨提供商静默接管本地账号，系统禁止按相同邮箱自动合并已有账号。',
        guidance: '请先使用原密码登录本人账号，再在「我的登录方式」中显式绑定外部提供商。',
        tone: 'error'
      }
    case 'invite_expired':
      return {
        code,
        rawCode: rawCode || code,
        title: '邀请链接已过期',
        message: '该邀请链接已超过管理员设定的有效期，无法继续激活账号。',
        guidance: '请联系管理员重新签发新的受控邀请链接。',
        tone: 'error'
      }
    case 'invite_revoked':
      return {
        code,
        rawCode: rawCode || code,
        title: '邀请链接已被撤销',
        message: '管理员已主动撤销此邀请链接，该令牌已永久失效。',
        guidance: '如仍需加入，请向管理员申请新的邀请链接。',
        tone: 'error'
      }
    case 'invite_exhausted':
      return {
        code,
        rawCode: rawCode || code,
        title: '邀请链接使用次数已耗尽',
        message: '该邀请链接已达到管理员设定的最大使用次数上限。',
        guidance: '请联系管理员生成新的邀请链接。',
        tone: 'error'
      }
    case 'invite_invalid':
      return {
        code,
        rawCode: rawCode || code,
        title: '邀请链接无效',
        message: '无法识别该邀请令牌，链接可能不完整、输入有误或已失效。',
        guidance: '请核对完整链接，或联系管理员重新获取。',
        tone: 'error'
      }
    case 'last_admin_protected':
      return {
        code,
        rawCode: rawCode || code,
        title: '受保护：最后一位启用管理员',
        message: '系统禁止停用或降级最后一位处于启用状态的管理员，以防服务器失管。',
        guidance: '请先将另一位启用状态用户设为管理员，再调整当前账号。',
        tone: 'warning'
      }
    case 'cannot_unlink_last_auth_method':
      return {
        code,
        rawCode: rawCode || code,
        title: '禁止解绑最后一种可用登录方式',
        message: '当前账号未设置本地密码且仅剩这一种外部登录方式，解绑后将无法再次登录。',
        guidance: '请先设置密码或绑定另一种外部登录方式后再解绑。',
        tone: 'warning'
      }
    case 'invalid_credentials':
      return {
        code,
        rawCode: rawCode || code,
        title: '账号或密码不正确',
        message: '请检查邮箱 / 旧用户名与密码是否正确，并注意区分大小写。',
        tone: 'error'
      }
    case 'rate_limited':
      return {
        code,
        rawCode: rawCode || code,
        title: '请求过于频繁',
        message: '已触发认证速率限制保护，请稍候片刻再重试。',
        tone: 'warning'
      }
    case 'forbidden':
      return {
        code,
        rawCode: rawCode || code,
        title: '权限不足（403）',
        message: fallbackRaw || '当前账号无权执行此管理或受限操作。',
        tone: 'error'
      }
    case 'unauthorized':
      return {
        code,
        rawCode: rawCode || code,
        title: '登录状态已失效或鉴权失败',
        message: fallbackRaw || '请检查账号凭据或重新登录服务器。',
        tone: 'error'
      }
    default:
      return {
        code: 'unknown',
        rawCode: rawCode || 'unknown',
        title: '请求未能完成',
        message: fallbackRaw || `服务器返回异常状态${status ? `（HTTP ${status}）` : ''}，请稍后重试。`,
        tone: 'error'
      }
  }
}

export function extractAuthErrorFromUnknown(error: unknown): HubAuthErrorDescriptor {
  if (error instanceof HubClientError) {
    return describeHubAuthError(error.code, error.message, error.status)
  }
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>
    const code = typeof rec['code'] === 'string' ? rec['code'] : undefined
    const msg =
      typeof rec['message'] === 'string'
        ? rec['message']
        : typeof rec['error'] === 'string'
          ? rec['error']
          : undefined
    const status = typeof rec['status'] === 'number' ? rec['status'] : undefined
    return describeHubAuthError(code, msg, status)
  }
  if (typeof error === 'string') {
    return describeHubAuthError(undefined, error)
  }
  return describeHubAuthError('unknown', '未知错误')
}

export function parseOAuthCallbackParams(search: string): {
  readonly authError: HubAuthErrorDescriptor | null
  readonly linkedProvider: HubOAuthProvider | null
  readonly linkError: HubAuthErrorDescriptor | null
} {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  const rawAuthError = params.get('auth_error') || params.get('error')
  const rawLinkError = params.get('link_error')
  const rawLinked = params.get('linked')?.trim().toLowerCase()
  const linkedProvider: HubOAuthProvider | null =
    rawLinked === 'google' || rawLinked === 'github' ? rawLinked : null

  return {
    authError: rawAuthError
      ? describeHubAuthError(
          rawAuthError.trim().toUpperCase() === 'INVITATION_REQUIRED'
            ? 'oauth_user_not_authorized'
            : rawAuthError,
          params.get('error_description')
        )
      : null,
    linkedProvider,
    linkError: rawLinkError ? describeHubAuthError(rawLinkError, params.get('link_error_description')) : null
  }
}

export function extractInviteTokenFromPath(pathname: string): string | null {
  const match = /^\/invite\/([^/?#]+)\/?$/.exec(pathname.trim())
  if (!match?.[1]) return null
  try {
    const decoded = decodeURIComponent(match[1]).trim()
    return decoded || null
  } catch {
    return match[1].trim() || null
  }
}

export function buildOAuthStartUrl(
  endpointUrl: string,
  provider: HubOAuthProvider,
  options: {
    readonly mode?: 'login' | 'invite'
    readonly inviteToken?: string
    readonly returnTo?: string
  } = {}
): string {
  const normalized = normalizeServerUrl(endpointUrl)
  const base = normalized.ok ? normalized.endpointUrl : endpointUrl.replace(/\/+$/, '')
  const params = new URLSearchParams()
  if (options.mode) params.set('mode', options.mode)
  if (options.inviteToken) params.set('invite', options.inviteToken)
  if (options.returnTo && options.returnTo.startsWith('/') && !options.returnTo.startsWith('//')) {
    params.set('returnTo', options.returnTo)
  }
  const qs = params.toString()
  return `${base}/api/hub/v1/auth/oauth/${encodeURIComponent(provider)}/start${qs ? `?${qs}` : ''}`
}

export function isLastActiveAdmin(
  users: readonly HubAdminUserRecord[],
  target: Pick<HubAdminUserRecord, 'userId' | 'role' | 'disabled'>
): boolean {
  if (target.role !== 'admin' || target.disabled) return false
  const activeAdmins = users.filter((u) => u.role === 'admin' && !u.disabled)
  return activeAdmins.length <= 1 && activeAdmins.some((u) => u.userId === target.userId)
}

export function canUnlinkAuthMethod(
  hasPassword: boolean,
  identities: readonly HubLinkedOAuthIdentity[]
): boolean {
  return hasPassword || identities.length > 1
}

export function getInviteLifecycleStatus(
  invite: Pick<HubAdminInviteRecord, 'revokedAtMs' | 'expiresAtMs' | 'usedCount' | 'maxUses'>,
  nowMs = Date.now()
): 'valid' | 'revoked' | 'expired' | 'exhausted' {
  if (invite.revokedAtMs != null && invite.revokedAtMs > 0) return 'revoked'
  if (invite.expiresAtMs <= nowMs) return 'expired'
  if (invite.usedCount >= invite.maxUses) return 'exhausted'
  return 'valid'
}

export function isAdminRole(role?: string | null): boolean {
  return role === 'admin'
}

function parseErrorPayload(status: number, text: string): HubClientError {
  if (!text) {
    return new HubClientError(status, `HTTP_${status}`, `请求失败（HTTP ${status}）`)
  }
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const errObj =
      parsed['error'] && typeof parsed['error'] === 'object'
        ? (parsed['error'] as Record<string, unknown>)
        : null
    const code =
      (typeof errObj?.['code'] === 'string' && errObj['code']) ||
      (typeof parsed['code'] === 'string' && parsed['code']) ||
      (typeof parsed['error'] === 'string' && parsed['error']) ||
      `HTTP_${status}`
    const message =
      (typeof errObj?.['message'] === 'string' && errObj['message']) ||
      (typeof parsed['message'] === 'string' && parsed['message']) ||
      text
    const details =
      (errObj?.['details'] && typeof errObj['details'] === 'object'
        ? (errObj['details'] as Record<string, unknown>)
        : undefined) ??
      (parsed['details'] && typeof parsed['details'] === 'object'
        ? (parsed['details'] as Record<string, unknown>)
        : undefined)
    return new HubClientError(status, code, message, details)
  } catch {
    return new HubClientError(status, `HTTP_${status}`, text)
  }
}

async function requestPublicJson<T>(
  endpointUrl: string,
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const normalized = normalizeServerUrl(endpointUrl)
  const base = normalized.ok ? normalized.endpointUrl : endpointUrl.replace(/\/+$/, '')
  const url = `${base}${path}`

  const desktopBridge = getDesktopServerProfilesBridge()
  const hubId = desktopBridge ? resolveDesktopProxyHubId(base) : null
  if (desktopBridge && hubId) {
    const method = (init.method ?? 'GET').toUpperCase() as 'GET' | 'POST' | 'PATCH' | 'DELETE'
    const headers: Record<string, string> = { 'x-client-version': WEB_HUB_CLIENT_VERSION }
    if (init.headers) {
      const h = new Headers(init.headers)
      h.forEach((v, k) => {
        headers[k.toLowerCase()] = v
      })
    }
    let body: Record<string, unknown> | undefined
    if (typeof init.body === 'string' && init.body.length > 0) {
      try {
        const parsed = JSON.parse(init.body) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>
        }
      } catch {
        body = undefined
      }
    }
    const proxied = await desktopBridge.proxyRequest({
      hubId,
      method,
      path,
      headers,
      body,
      requireAuth: false,
      responseType: 'json'
    })
    if (!proxied.ok) {
      throw new HubClientError(
        proxied.statusCode,
        proxied.errorCode ?? `HTTP_${proxied.statusCode}`,
        proxied.errorMessage ?? `请求失败（HTTP ${proxied.statusCode}）`,
        proxied.errorDetails
      )
    }
    return (proxied.data ?? {}) as T
  }

  let response: Response
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        'X-Client-Version': WEB_HUB_CLIENT_VERSION,
        ...(init.headers ?? {})
      },
      cache: 'no-store'
    })
  } catch (err) {
    throw new HubClientError(
      0,
      'NETWORK_ERROR',
      err instanceof Error ? err.message : 'Network error'
    )
  }
  const text = await response.text()
  if (!response.ok) {
    throw parseErrorPayload(response.status, text)
  }
  if (!text) return {} as T
  return JSON.parse(text) as T
}

async function requestAuthedAdminJson<T>(
  auth: HubAuthParams,
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const normalized = normalizeServerUrl(auth.endpointUrl)
  const base = normalized.ok ? normalized.endpointUrl : auth.endpointUrl.replace(/\/+$/, '')

  const desktopBridge = getDesktopServerProfilesBridge()
  if (desktopBridge) {
    const hubId = auth.hubId?.trim() || resolveDesktopProxyHubId(base)
    const accountId = auth.accountId?.trim() || (hubId ? resolveDesktopActiveAccountId(hubId) : null)
    if (!hubId || !accountId) {
      throw new HubClientError(401, 'UNAUTHORIZED', '当前桌面会话未绑定有效 Hub，请重新登录。')
    }
    const method = (init.method ?? 'GET').toUpperCase() as 'GET' | 'POST' | 'PATCH' | 'DELETE'
    const replay = buildReplayHeaders(auth.clockOffsetMs)
    const headers: Record<string, string> = {
      'x-client-version': WEB_HUB_CLIENT_VERSION,
      'x-hub-timestamp': replay['X-Hub-Timestamp']!,
      'x-hub-nonce': replay['X-Hub-Nonce']!
    }
    if (init.headers) {
      const h = new Headers(init.headers)
      h.forEach((v, k) => {
        if (k.toLowerCase() !== 'authorization') headers[k.toLowerCase()] = v
      })
    }
    let body: Record<string, unknown> | undefined
    if (typeof init.body === 'string' && init.body.length > 0) {
      try {
        const parsed = JSON.parse(init.body) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>
        }
      } catch {
        body = undefined
      }
    }
    const proxied = await desktopBridge.proxyRequest({
      hubId,
      accountId,
      method,
      path,
      headers,
      body,
      requireAuth: true,
      responseType: 'json'
    })
    if (!proxied.ok) {
      throw new HubClientError(
        proxied.statusCode,
        proxied.errorCode ?? `HTTP_${proxied.statusCode}`,
        proxied.errorMessage ?? `请求失败（HTTP ${proxied.statusCode}）`,
        proxied.errorDetails
      )
    }
    return (proxied.data ?? {}) as T
  }

  let response: Response
  try {
    response = await fetch(`${base}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        ...buildReplayHeaders(auth.clockOffsetMs),
        ...(init.headers ?? {})
      },
      cache: 'no-store'
    })
  } catch (err) {
    throw new HubClientError(
      0,
      'NETWORK_ERROR',
      err instanceof Error ? err.message : 'Network error'
    )
  }
  const text = await response.text()
  if (!response.ok) {
    throw parseErrorPayload(response.status, text)
  }
  if (!text) return {} as T
  return JSON.parse(text) as T
}

function normalizeRegistrationPolicy(raw: Record<string, unknown>): {
  readonly policy: HubRegistrationPolicy
  readonly selfRegistrationEnabled: boolean
} {
  const rawPolicy = String(raw['registrationPolicy'] ?? raw['policy'] ?? '').trim().toLowerCase()
  const selfReg = raw['selfRegistrationEnabled'] === true
  if (rawPolicy === 'open' || rawPolicy === 'invite_only' || rawPolicy === 'closed') {
    return {
      policy: rawPolicy,
      selfRegistrationEnabled: rawPolicy === 'open' ? true : selfReg
    }
  }
  return {
    policy: selfReg ? 'open' : 'closed',
    selfRegistrationEnabled: selfReg
  }
}

function normalizeUserRole(raw: unknown): HubUserRole {
  if (raw === 'admin') return 'admin'
  return 'member'
}

function normalizeAdminUser(raw: Record<string, unknown>): HubAdminUserRecord {
  const rawStatus = String(raw['status'] ?? '').trim().toLowerCase()
  const disabled = rawStatus === 'disabled' || Boolean(raw['disabled'])
  const pending = rawStatus === 'pending' || Boolean(raw['pending'])
  const status: HubAdminUserRecord['status'] = disabled
    ? 'disabled'
    : pending
      ? 'pending'
      : 'active'
  const oauthProviders = normalizeOAuthProviders(
    raw['oauthProviders'] ?? raw['providers'] ?? raw['linkedProviders']
  )
  const hasPassword =
    typeof raw['hasPassword'] === 'boolean'
      ? raw['hasPassword']
      : typeof raw['has_password'] === 'boolean'
        ? raw['has_password']
        : oauthProviders.length === 0
  return {
    userId: String(raw['userId'] ?? raw['user_id'] ?? raw['id'] ?? ''),
    username: String(raw['username'] ?? raw['email'] ?? ''),
    email: typeof raw['email'] === 'string' ? raw['email'] : null,
    emailVerified: Boolean(raw['emailVerified'] ?? raw['email_verified']),
    displayName: String(raw['displayName'] ?? raw['display_name'] ?? raw['name'] ?? raw['username'] ?? ''),
    role: normalizeUserRole(raw['role']),
    status,
    disabled,
    mustChangePassword: Boolean(raw['mustChangePassword'] ?? raw['must_change_password']),
    hasPassword,
    oauthProviders,
    createdAtMs: typeof raw['createdAtMs'] === 'number' ? raw['createdAtMs'] : undefined,
    lastLoginAtMs:
      typeof raw['lastLoginAtMs'] === 'number'
        ? raw['lastLoginAtMs']
        : typeof raw['last_login_at_ms'] === 'number'
          ? raw['last_login_at_ms']
          : null,
    activeDeviceCount:
      typeof raw['activeDeviceCount'] === 'number' ? raw['activeDeviceCount'] : undefined
  }
}

function normalizeAdminInvite(raw: Record<string, unknown>): HubAdminInviteRecord {
  return {
    inviteId: String(raw['inviteId'] ?? raw['invite_id'] ?? raw['id'] ?? ''),
    role: normalizeUserRole(raw['role']),
    maxUses: Number(raw['maxUses'] ?? raw['max_uses'] ?? 1),
    usedCount: Number(raw['usedCount'] ?? raw['used_count'] ?? raw['uses'] ?? 0),
    expiresAtMs: Number(raw['expiresAtMs'] ?? raw['expires_at_ms'] ?? raw['expiresAt'] ?? 0),
    createdAtMs: Number(raw['createdAtMs'] ?? raw['created_at_ms'] ?? raw['createdAt'] ?? Date.now()),
    createdBy: typeof raw['createdBy'] === 'string' ? raw['createdBy'] : undefined,
    createdByEmail:
      typeof raw['createdByEmail'] === 'string' ? raw['createdByEmail'] : null,
    revokedAtMs:
      typeof raw['revokedAtMs'] === 'number'
        ? raw['revokedAtMs']
        : typeof raw['revoked_at_ms'] === 'number'
          ? raw['revoked_at_ms']
          : raw['revoked'] === true
            ? Date.now()
            : null,
    note: typeof raw['note'] === 'string' ? raw['note'] : null
  }
}

export async function fetchHubAuthMethods(endpointUrl: string): Promise<HubAuthMethodsInfo> {
  try {
    const body = await requestPublicJson<Record<string, unknown>>(
      endpointUrl,
      '/api/hub/v1/auth/methods',
      { method: 'GET' }
    )
    const oauthProviders = normalizeOAuthProviders(body['oauthProviders'] ?? body['providers'])
    const reg = normalizeRegistrationPolicy(body)
    return {
      passwordEnabled: body['passwordEnabled'] !== false && body['password'] !== false,
      oauthProviders,
      oauthEnabled: oauthProviders.length > 0,
      registrationPolicy: reg.policy,
      selfRegistrationEnabled: reg.selfRegistrationEnabled,
      source: 'auth_methods'
    }
  } catch (err) {
    if (!(err instanceof HubClientError) || (err.status !== 404 && err.status !== 405)) {
      throw err
    }
  }

  const health = await requestPublicJson<Record<string, unknown>>(
    endpointUrl,
    `/api/hub/v1/health?clientVersion=${encodeURIComponent(WEB_HUB_CLIENT_VERSION)}`,
    { method: 'GET' }
  )
  const nestedAuth =
    health['auth'] && typeof health['auth'] === 'object'
      ? (health['auth'] as Record<string, unknown>)
      : {}
  const merged = { ...nestedAuth, ...health }
  const oauthProviders = normalizeOAuthProviders(
    health['oauthProviders'] ?? nestedAuth['oauthProviders']
  )
  const reg = normalizeRegistrationPolicy(merged)
  return {
    passwordEnabled: merged['passwordEnabled'] !== false,
    oauthProviders,
    oauthEnabled: oauthProviders.length > 0,
    registrationPolicy: reg.policy,
    selfRegistrationEnabled: reg.selfRegistrationEnabled,
    source: 'health_fallback'
  }
}

export async function loginWithHubCredentials(
  endpointUrl: string,
  clockOffsetMs: number,
  input: HubLoginCredentialsInput
): Promise<HubLoginCredentialsResult> {
  const identifier = input.identifier.trim()
  const body = await requestPublicJson<Record<string, unknown>>(
    endpointUrl,
    '/api/hub/v1/auth/login',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...buildReplayHeaders(clockOffsetMs)
      },
      body: JSON.stringify({
        identifier,
        username: identifier,
        password: input.password,
        deviceName: input.deviceName.trim() || 'BotArk Web 客户端',
        platform: input.platform ?? 'web',
        ...(input.tenantId ? { tenantId: input.tenantId } : {}),
        ...(input.inviteToken ? { inviteToken: input.inviteToken } : {})
      })
    }
  )
  return {
    ...(body as unknown as HubUserLoginResult),
    mustChangePassword: Boolean(body['mustChangePassword'] ?? body['must_change_password'])
  }
}

export async function changeHubPassword(
  auth: HubAuthParams,
  input: { readonly currentPassword: string; readonly newPassword: string }
): Promise<{ readonly ok: true }> {
  await requestAuthedAdminJson<Record<string, unknown>>(
    auth,
    '/api/hub/v1/auth/password/change',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        currentPassword: input.currentPassword,
        newPassword: input.newPassword
      })
    }
  )
  return { ok: true }
}

export async function previewHubInvite(
  endpointUrl: string,
  token: string
): Promise<HubInvitePreview> {
  const raw = await requestPublicJson<Record<string, unknown>>(
    endpointUrl,
    `/api/hub/v1/auth/invites/${encodeURIComponent(token.trim())}`,
    { method: 'GET' }
  )
  const rawStatus = String(raw['status'] ?? (raw['valid'] === false ? 'invalid' : 'valid')).toLowerCase()
  const status: HubInvitePreview['status'] =
    rawStatus === 'expired' ||
    rawStatus === 'revoked' ||
    rawStatus === 'exhausted' ||
    rawStatus === 'invalid'
      ? rawStatus
      : 'valid'
  const maxUses = Number(raw['maxUses'] ?? raw['max_uses'] ?? 1)
  const usedCount = Number(raw['usedCount'] ?? raw['used_count'] ?? raw['uses'] ?? 0)
  const remainingUses =
    typeof raw['remainingUses'] === 'number'
      ? raw['remainingUses']
      : Math.max(0, maxUses - usedCount)
  return {
    token,
    valid: status === 'valid' && raw['valid'] !== false,
    status,
    role: normalizeUserRole(raw['role']),
    inviterName: typeof raw['inviterName'] === 'string' ? raw['inviterName'] : undefined,
    inviterEmail: typeof raw['inviterEmail'] === 'string' ? raw['inviterEmail'] : undefined,
    note: typeof raw['note'] === 'string' ? raw['note'] : undefined,
    maxUses,
    usedCount,
    remainingUses,
    expiresAtMs: Number(raw['expiresAtMs'] ?? raw['expires_at_ms'] ?? 0),
    passwordEnabled: raw['passwordEnabled'] !== false,
    oauthProviders: normalizeOAuthProviders(raw['oauthProviders'] ?? raw['providers']),
    emailHint: typeof raw['emailHint'] === 'string' ? raw['emailHint'] : undefined
  }
}

export async function activateHubInvite(
  endpointUrl: string,
  clockOffsetMs: number,
  token: string,
  input: HubInviteActivationInput
): Promise<HubLoginCredentialsResult> {
  const body = await requestPublicJson<Record<string, unknown>>(
    endpointUrl,
    `/api/hub/v1/auth/invites/${encodeURIComponent(token.trim())}/activate`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...buildReplayHeaders(clockOffsetMs)
      },
      body: JSON.stringify({
        email: input.email.trim().toLowerCase(),
        password: input.password,
        ...(input.displayName?.trim() ? { displayName: input.displayName.trim() } : {}),
        deviceName: input.deviceName.trim() || 'BotArk Web 客户端',
        platform: input.platform ?? 'web'
      })
    }
  )
  return {
    ...(body as unknown as HubUserLoginResult),
    mustChangePassword: Boolean(body['mustChangePassword'] ?? body['must_change_password'])
  }
}

export async function fetchMyAuthIdentities(
  auth: HubAuthParams
): Promise<HubMyAuthIdentitiesResponse> {
  const raw = await requestAuthedAdminJson<Record<string, unknown>>(
    auth,
    '/api/hub/v1/auth/identities',
    { method: 'GET' }
  )
  const rawIdentities = Array.isArray(raw['identities']) ? raw['identities'] : []
  const identities: HubLinkedOAuthIdentity[] = []
  for (const entry of rawIdentities) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    const provider = String(rec['provider'] ?? '').trim().toLowerCase()
    if (provider !== 'google' && provider !== 'github') continue
    identities.push({
      provider,
      providerSubject: typeof rec['providerSubject'] === 'string' ? rec['providerSubject'] : undefined,
      email: typeof rec['email'] === 'string' ? rec['email'] : null,
      emailVerified: Boolean(rec['emailVerified'] ?? rec['email_verified']),
      linkedAtMs:
        typeof rec['linkedAtMs'] === 'number'
          ? rec['linkedAtMs']
          : typeof rec['linkedAt'] === 'number'
            ? rec['linkedAt']
            : null
    })
  }
  return {
    hasPassword: raw['hasPassword'] !== false,
    identities,
    availableProviders: normalizeOAuthProviders(
      raw['availableProviders'] ?? raw['oauthProviders'] ?? raw['available']
    )
  }
}

export async function startOAuthLink(
  auth: HubAuthParams,
  provider: HubOAuthProvider
): Promise<string> {
  const normalized = normalizeServerUrl(auth.endpointUrl)
  if (!normalized.ok) throw new Error(normalized.error)
  const { authorizeUrl } = await requestAuthedAdminJson<{ authorizeUrl?: unknown }>(
    auth,
    `/api/hub/v1/auth/oauth/${encodeURIComponent(provider)}/link/start`,
    { method: 'POST', redirect: 'error' }
  )
  const hub = new URL(normalized.endpointUrl)
  const expectedOrigin = provider === 'google' ? 'https://accounts.google.com' : 'https://github.com'
  if (typeof authorizeUrl === 'string' && authorizeUrl.trim()) {
    const url = new URL(authorizeUrl, hub.origin)
    const sameHub = url.origin === hub.origin && ['http:', 'https:'].includes(url.protocol)
    const providerUrl = url.protocol === 'https:' && url.origin === expectedOrigin
    if (!url.username && !url.password && (sameHub || providerUrl)) return url.href
  }
  throw new Error('服务器返回了无效的绑定地址，已阻止跳转。')
}

export async function unlinkMyAuthIdentity(
  auth: HubAuthParams,
  provider: HubOAuthProvider
): Promise<{ readonly ok: true }> {
  await requestAuthedAdminJson<Record<string, unknown>>(
    auth,
    `/api/hub/v1/auth/oauth/${encodeURIComponent(provider)}`,
    { method: 'DELETE' }
  )
  return { ok: true }
}

export async function fetchAdminUsers(auth: HubAuthParams): Promise<readonly HubAdminUserRecord[]> {
  const body = await requestAuthedAdminJson<{ users?: Record<string, unknown>[] }>(
    auth,
    '/api/hub/v1/admin/users',
    { method: 'GET' }
  )
  return (body.users ?? []).map(normalizeAdminUser)
}

export async function createAdminUser(
  auth: HubAuthParams,
  input: HubAdminCreateUserInput
): Promise<HubAdminCreateUserResult> {
  const body = await requestAuthedAdminJson<Record<string, unknown>>(
    auth,
    '/api/hub/v1/admin/users',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: input.email.trim().toLowerCase(),
        ...(input.displayName?.trim() ? { displayName: input.displayName.trim() } : {}),
        role: input.role,
        generateTemporaryPassword: Boolean(input.generateTemporaryPassword)
      })
    }
  )
  const userRaw =
    body['user'] && typeof body['user'] === 'object'
      ? (body['user'] as Record<string, unknown>)
      : body
  return {
    user: normalizeAdminUser(userRaw),
    temporaryPassword:
      typeof body['temporaryPassword'] === 'string' ? body['temporaryPassword'] : null
  }
}

export async function updateAdminUser(
  auth: HubAuthParams,
  userId: string,
  patch: HubAdminUpdateUserPatch
): Promise<HubAdminUserRecord> {
  const body = await requestAuthedAdminJson<Record<string, unknown>>(
    auth,
    `/api/hub/v1/admin/users/${encodeURIComponent(userId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    }
  )
  const userRaw =
    body['user'] && typeof body['user'] === 'object'
      ? (body['user'] as Record<string, unknown>)
      : body
  return normalizeAdminUser(userRaw)
}

export async function resetAdminUserPassword(
  auth: HubAuthParams,
  userId: string
): Promise<HubAdminResetPasswordResult> {
  const body = await requestAuthedAdminJson<Record<string, unknown>>(
    auth,
    `/api/hub/v1/admin/users/${encodeURIComponent(userId)}/reset-password`,
    { method: 'POST' }
  )
  return {
    userId,
    temporaryPassword: String(body['temporaryPassword'] ?? ''),
    mustChangePassword: body['mustChangePassword'] !== false,
    revokedSessionCount:
      typeof body['revokedSessionCount'] === 'number' ? body['revokedSessionCount'] : undefined
  }
}

export async function forceLogoutAdminUser(
  auth: HubAuthParams,
  userId: string
): Promise<HubAdminForceLogoutResult> {
  const body = await requestAuthedAdminJson<Record<string, unknown>>(
    auth,
    `/api/hub/v1/admin/users/${encodeURIComponent(userId)}/force-logout`,
    { method: 'POST' }
  )
  return {
    userId,
    revokedSessionCount: Number(body['revokedSessionCount'] ?? body['revokedCount'] ?? 0),
    closedWsCount:
      typeof body['closedWsCount'] === 'number' ? body['closedWsCount'] : undefined
  }
}

export async function fetchAdminRegistrationPolicy(
  auth: HubAuthParams
): Promise<HubAdminRegistrationPolicyView> {
  const body = await requestAuthedAdminJson<Record<string, unknown>>(
    auth,
    '/api/hub/v1/admin/auth-policy',
    { method: 'GET' }
  )
  const reg = normalizeRegistrationPolicy(body)
  return {
    policy: reg.policy,
    selfRegistrationEnabled: reg.selfRegistrationEnabled,
    updatedAtMs: typeof body['updatedAtMs'] === 'number' ? body['updatedAtMs'] : undefined
  }
}

export async function updateAdminRegistrationPolicy(
  auth: HubAuthParams,
  policy: Extract<HubRegistrationPolicy, 'closed' | 'invite_only'>
): Promise<HubAdminRegistrationPolicyView> {
  const body = await requestAuthedAdminJson<Record<string, unknown>>(
    auth,
    '/api/hub/v1/admin/auth-policy',
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        policy,
        registrationPolicy: policy,
        selfRegistrationEnabled: false
      })
    }
  )
  const reg = normalizeRegistrationPolicy(body)
  return {
    policy: reg.policy,
    selfRegistrationEnabled: reg.selfRegistrationEnabled,
    updatedAtMs: typeof body['updatedAtMs'] === 'number' ? body['updatedAtMs'] : undefined
  }
}

export async function fetchAdminInvites(
  auth: HubAuthParams
): Promise<readonly HubAdminInviteRecord[]> {
  const body = await requestAuthedAdminJson<{ invites?: Record<string, unknown>[] }>(
    auth,
    '/api/hub/v1/admin/invites',
    { method: 'GET' }
  )
  return (body.invites ?? []).map(normalizeAdminInvite)
}

export async function createAdminInvite(
  auth: HubAuthParams,
  input: HubAdminCreateInviteInput
): Promise<HubAdminCreateInviteResult> {
  const body = await requestAuthedAdminJson<Record<string, unknown>>(
    auth,
    '/api/hub/v1/admin/invites',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: input.role,
        maxUses: input.maxUses,
        expiresInHours: input.expiresInHours,
        ...(input.note?.trim() ? { note: input.note.trim() } : {})
      })
    }
  )
  const inviteRaw =
    body['invite'] && typeof body['invite'] === 'object'
      ? (body['invite'] as Record<string, unknown>)
      : body
  const token = String(body['token'] ?? '')
  const invitePath =
    typeof body['invitePath'] === 'string'
      ? body['invitePath']
      : token
        ? `/invite/${encodeURIComponent(token)}`
        : ''
  return {
    invite: normalizeAdminInvite(inviteRaw),
    token,
    invitePath,
    inviteUrl: typeof body['inviteUrl'] === 'string' ? body['inviteUrl'] : undefined
  }
}

export async function revokeAdminInvite(
  auth: HubAuthParams,
  inviteId: string
): Promise<{ readonly ok: true }> {
  await requestAuthedAdminJson<Record<string, unknown>>(
    auth,
    `/api/hub/v1/admin/invites/${encodeURIComponent(inviteId)}`,
    { method: 'DELETE' }
  )
  return { ok: true }
}

export async function fetchAdminAuditEvents(
  auth: HubAuthParams,
  query: { readonly limit?: number; readonly offset?: number; readonly category?: HubAuditCategory } = {}
): Promise<HubAdminAuditResponse> {
  const params = new URLSearchParams()
  const limit = Math.max(1, Math.min(100, Math.floor(query.limit ?? 20)))
  const offset = Math.max(0, Math.floor(query.offset ?? 0))
  params.set('limit', String(limit))
  params.set('offset', String(offset))
  if (query.category && query.category !== 'all') {
    params.set('category', query.category)
  }
  const body = await requestAuthedAdminJson<Record<string, unknown>>(
    auth,
    `/api/hub/v1/admin/audit?${params.toString()}`,
    { method: 'GET' }
  )
  const entries = Array.isArray(body['entries']) ? body['entries'] : body['events']
  const rawEvents = Array.isArray(entries) ? entries : []
  const events: HubAuditEventRecord[] = rawEvents
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((rec) => {
      const outcomeRaw = String(rec['outcome'] ?? '').toLowerCase()
      const outcome: HubAuditEventRecord['outcome'] =
        outcomeRaw === 'deny' || outcomeRaw === 'denied'
          ? 'denied'
          : outcomeRaw === 'allow' || outcomeRaw === 'success'
            ? 'success'
            : 'error'
      const target = rec['targetUserId'] ?? rec['targetId'] ?? rec['resourceId']
      return {
        eventId: String(rec['auditId'] ?? rec['eventId'] ?? rec['event_id'] ?? rec['id'] ?? ''),
        action: String(rec['action'] ?? 'unknown'),
        category: String(rec['category'] ?? 'auth'),
        outcome,
        actorId: typeof rec['actorId'] === 'string' ? rec['actorId'] : null,
        actorLabel: typeof rec['actorLabel'] === 'string' ? rec['actorLabel'] : null,
        targetId: typeof target === 'string' ? target : null,
        targetLabel: typeof rec['targetLabel'] === 'string' ? rec['targetLabel'] : null,
        reasonCode: typeof rec['reasonCode'] === 'string' ? rec['reasonCode'] : null,
        summary: String(rec['summary'] ?? rec['action'] ?? ''),
        occurredAtMs: Number(rec['atMs'] ?? rec['occurredAtMs'] ?? rec['occurred_at_ms'] ?? Date.now())
      }
    })
  const total = typeof body['total'] === 'number' ? body['total'] : offset + events.length
  const hasMore =
    typeof body['hasMore'] === 'boolean' ? body['hasMore'] : offset + events.length < total
  return {
    events,
    total,
    limit,
    offset,
    hasMore
  }
}

export const defaultHubAdminClient: HubAdminApiClient = {
  fetchAuthMethods: fetchHubAuthMethods,
  loginWithCredentials: loginWithHubCredentials,
  changePassword: changeHubPassword,
  previewInvite: previewHubInvite,
  activateInvite: activateHubInvite,
  fetchMyIdentities: fetchMyAuthIdentities,
  startOAuthLink,
  unlinkMyIdentity: unlinkMyAuthIdentity,
  fetchAdminUsers,
  createAdminUser,
  updateAdminUser,
  resetAdminUserPassword,
  forceLogoutAdminUser,
  fetchRegistrationPolicy: fetchAdminRegistrationPolicy,
  updateRegistrationPolicy: updateAdminRegistrationPolicy,
  fetchAdminInvites,
  createAdminInvite,
  revokeAdminInvite,
  fetchAdminAuditEvents
}
