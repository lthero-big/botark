import { authFailure, desktopOAuth, type AuthResult, type DesktopAuthAction } from './desktopAuth'
import { randomBytes } from 'node:crypto'
import { makeHubAccountNamespace } from '@shared/hub/types'
import {
  PRE_AUTH_HUB_PROXY_PATHS,
  redactSensitiveHubResponse,
  validateDesktopServerEndpoint,
  validateHubProxyHeaders,
  validateHubProxyMethod,
  validateHubProxyPath,
  type DesktopHubProxyRequestInput,
  type DesktopHubProxyResponse,
  type DesktopHubRefreshSessionInput,
  type DesktopHubRefreshSessionResult,
  type DesktopHubWsTicketResult,
  type DesktopServerAbortScopeInput,
  type DesktopServerNamespaceRef,
  type DesktopServerSessionStatusView
} from '@shared/desktopServerBridge'
import { DesktopHubTransportError, sendSecureHubJsonRequest } from './hubTransport'
import type { DesktopServerProfileStore } from './serverProfileStore'

interface TrackedInFlightRequest {
  readonly hubId: string
  readonly accountId?: string
  readonly controller: AbortController
}

interface CachedClockOffset {
  readonly endpointUrl: string
  readonly offsetMs: number
  readonly updatedAtMs: number
}

/** The window may look, ask for a refresh and switch off. Allowing and uploading stay in the main process. */
const WINDOW_MANAGE_ROUTES = new Set([
  'GET /api/hub/v1/manage/status',
  'GET /api/hub/v1/manage/copies',
  'POST /api/hub/v1/manage/copies/read',
  'POST /api/hub/v1/manage/refresh',
  'POST /api/hub/v1/manage/disable'
])

export type DesktopLoginPlatform = 'mac' | 'windows' | 'linux'

/** The platform a login record gets. The Hub only lets Mac logins be the source of management data. */
export function desktopLoginPlatform(platform: NodeJS.Platform = process.platform): DesktopLoginPlatform {
  return platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : 'linux'
}

const MAX_CLOCK_OFFSET_MS = 5 * 60_000
const CLOCK_OFFSET_TTL_MS = 5 * 60_000

function extractTrustedServerTimeMs(hubId: string, body: Record<string, unknown>): number | null {
  const topHubId = typeof body['hubId'] === 'string' ? body['hubId'].trim() : ''
  if (topHubId && topHubId !== hubId) return null
  const handshake =
    body['handshake'] && typeof body['handshake'] === 'object' && !Array.isArray(body['handshake'])
      ? (body['handshake'] as Record<string, unknown>)
      : undefined
  const handshakeHubId = typeof handshake?.['hubId'] === 'string' ? handshake['hubId'].trim() : ''
  if (handshakeHubId && handshakeHubId !== hubId) return null
  const raw =
    typeof body['serverTimeMs'] === 'number'
      ? body['serverTimeMs']
      : typeof handshake?.['serverTimeMs'] === 'number'
        ? handshake['serverTimeMs']
        : undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null
  return raw
}

function extractErrorEnvelope(
  statusCode: number,
  body: Record<string, unknown>
): { code: string; message: string; details?: Record<string, unknown> } {
  const nested =
    body['error'] && typeof body['error'] === 'object' && !Array.isArray(body['error'])
      ? (body['error'] as Record<string, unknown>)
      : undefined
  const code =
    typeof body['code'] === 'string'
      ? body['code']
      : typeof nested?.['code'] === 'string'
        ? nested['code']
        : `HTTP_${statusCode}`
  const message =
    typeof body['message'] === 'string'
      ? body['message']
      : typeof nested?.['message'] === 'string'
        ? nested['message']
        : `Hub returned HTTP ${statusCode}`
  const details =
    body['details'] && typeof body['details'] === 'object' && !Array.isArray(body['details'])
      ? (body['details'] as Record<string, unknown>)
      : nested?.['details'] && typeof nested['details'] === 'object' && !Array.isArray(nested['details'])
        ? (nested['details'] as Record<string, unknown>)
        : undefined
  return { code, message, details }
}

/**
 * Controlled Main-Process Hub Proxy Service (`RHEA-645`).
 *
 * Security invariants:
 * - Only dispatches to already-authorized Hub profiles in `DesktopServerProfileStore` (no arbitrary URLs).
 * - Locks origin, protocol (HTTPS+TLS 1.3 for remote/private-net; HTTP only for explicit loopback/opt-in),
 *   endpoint path (`/api/hub/v1/...`), HTTP method (`GET`/`POST`/`PATCH`/`DELETE`), and strict header allowlist.
 * - Rejects HTTP 3xx redirects to prevent cross-origin SSRF.
 * - Injects `Authorization: Bearer <accessToken>` & `refreshToken` strictly inside main process from `safeStorage`.
 * - Intercepts auth responses (`/pairing/complete`, `/auth/login`, `/sessions/refresh`, `/auth/refresh`),
 *   persists rotated tokens directly into `safeStorage`, and strips ALL raw tokens before returning across IPC.
 * - Supports immediate abort of all in-flight requests when switching Hub/account or revoking a session.
 */
export class DesktopHubProxyService {
  private readonly store: DesktopServerProfileStore
  private readonly now: () => number
  private readonly platform: DesktopLoginPlatform
  private readonly inFlight = new Set<TrackedInFlightRequest>()
  private readonly clockOffsets = new Map<string, CachedClockOffset>()

  constructor(options: {
    readonly store: DesktopServerProfileStore
    readonly now?: () => number
    readonly platform?: NodeJS.Platform
  }) {
    this.store = options.store
    this.now = options.now ?? Date.now
    this.platform = desktopLoginPlatform(options.platform)
  }

  getClockOffsetMs(hubId: string): number {
    const cleanHubId = hubId.trim()
    if (!cleanHubId) return 0
    const profile = this.store.getProfile(cleanHubId)
    const entry = this.clockOffsets.get(cleanHubId)
    if (!profile || !entry || entry.endpointUrl !== profile.endpointUrl) {
      if (entry) this.clockOffsets.delete(cleanHubId)
      return 0
    }
    const ageMs = this.now() - entry.updatedAtMs
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > CLOCK_OFFSET_TTL_MS) {
      this.clockOffsets.delete(cleanHubId)
      return 0
    }
    return entry.offsetMs
  }

  private replayTimestampMs(hubId: string): number {
    return Math.round(this.now() + this.getClockOffsetMs(hubId))
  }

  private recordClockOffsetFromBody(
    hubId: string,
    endpointUrl: string,
    body: Record<string, unknown>
  ): number | null {
    const cleanHubId = hubId.trim()
    const currentProfile = cleanHubId ? this.store.getProfile(cleanHubId) : undefined
    if (!currentProfile || currentProfile.endpointUrl !== endpointUrl) {
      if (cleanHubId) this.clockOffsets.delete(cleanHubId)
      return null
    }
    const serverTimeMs = extractTrustedServerTimeMs(cleanHubId, body)
    if (serverTimeMs === null) return null
    const nowMs = this.now()
    const offsetMs = Math.round(serverTimeMs - nowMs)
    if (!Number.isFinite(offsetMs) || Math.abs(offsetMs) > MAX_CLOCK_OFFSET_MS) {
      return null
    }
    this.clockOffsets.set(cleanHubId, {
      endpointUrl,
      offsetMs,
      updatedAtMs: nowMs
    })
    return offsetMs
  }

  async syncClockOffset(
    hubId: string,
    signal?: AbortSignal,
    expectedEndpoint?: string
  ): Promise<number | null> {
    const cleanHubId = hubId.trim()
    const profile = cleanHubId ? this.store.getProfile(cleanHubId) : undefined
    if (!profile || (expectedEndpoint !== undefined && profile.endpointUrl !== expectedEndpoint)) {
      return null
    }
    const previous = this.clockOffsets.get(cleanHubId)
    const res = await this.request(
      {
        hubId: cleanHubId,
        method: 'GET',
        path: '/api/hub/v1/health',
        requireAuth: false
      },
      false,
      profile.endpointUrl,
      signal
    )
    if (!res.ok) return null
    const updated = this.clockOffsets.get(cleanHubId)
    if (!updated || updated === previous) return null
    return updated.offsetMs
  }

  abortScope(input: DesktopServerAbortScopeInput = {}): number {
    const targetHub = input.hubId?.trim() || undefined
    const targetAccount = input.accountId?.trim() || undefined
    let aborted = 0
    for (const entry of Array.from(this.inFlight)) {
      const hubMatch = !targetHub || entry.hubId === targetHub
      const accountMatch = !targetAccount || entry.accountId === targetAccount
      if (hubMatch && accountMatch) {
        entry.controller.abort()
        this.inFlight.delete(entry)
        aborted += 1
      }
    }
    return aborted
  }

  private trackRequest(hubId: string, accountId?: string): {
    readonly controller: AbortController
    readonly release: () => void
  } {
    const controller = new AbortController()
    const entry: TrackedInFlightRequest = { hubId, accountId, controller }
    this.inFlight.add(entry)
    return {
      controller,
      release: () => {
        this.inFlight.delete(entry)
      }
    }
  }

  // Main-only entry points. Never accept an exchange payload through generic IPC.
  async startDesktopOAuth(hubId: string, provider: 'google' | 'github', signal: AbortSignal, invite?: string): Promise<AuthResult> {
    const profile = this.store.getProfile(hubId)
    if (!profile) return authFailure()
    if (!(await this.store.getStorageHealth()).available) return authFailure('safe_storage_unavailable')
    const methods = await this.request({
      hubId, path: '/api/hub/v1/auth/methods', method: 'GET', requireAuth: false
    }, false, profile.endpointUrl, signal)
    const providers = methods.data?.oauthProviders
    if (signal.aborted) return authFailure('OAUTH_CANCELLED')
    if (!methods.ok || methods.data?.oauthEnabled === false || !Array.isArray(providers) || !providers.some(item =>
      item === provider || (item && typeof item === 'object' && item.enabled === true &&
        (item.id ?? item.provider) === provider)
    )) return authFailure('OAUTH_DISABLED')
    return desktopOAuth(
      profile.endpointUrl,
      provider,
      signal,
      (exchange_code, app_code_verifier) =>
        this.submitDesktopAuth(hubId, { kind: 'oauth/exchange', exchange_code, app_code_verifier }, profile.endpointUrl, signal),
      { invite, allowIsolatedLoopback: profile.allowIsolatedLoopback === true }
    )
  }

  async submitDesktopAuth(hubId: string, action: DesktopAuthAction, expectedEndpoint?: string, signal?: AbortSignal): Promise<AuthResult> {
    if (action.kind !== 'logout' && !(await this.store.getStorageHealth()).available) {
      return authFailure('safe_storage_unavailable')
    }
    const { kind, ...fields } = action
    const sendAttempt = (): Promise<DesktopHubProxyResponse> =>
      this.request({
        hubId,
        method: 'POST',
        path: '/api/hub/v1/auth/' + kind,
        accountId: action.kind === 'logout' ? action.accountId : undefined,
        requireAuth: kind === 'logout',
        headers: {
          'content-type': 'application/json',
          'x-hub-timestamp': String(this.replayTimestampMs(hubId)),
          'x-hub-nonce': 'hubn_' + randomBytes(16).toString('hex')
        },
        body: kind === 'logout' ? {} : fields
      }, true, expectedEndpoint, signal)

    let response = await sendAttempt()
    // Never auto-retry potentially single-use OAuth exchange or invite register actions.
    if (
      !response.ok &&
      response.statusCode === 401 &&
      response.errorCode === 'REPLAY_DETECTED' &&
      kind !== 'oauth/exchange' &&
      kind !== 'register'
    ) {
      const synced = await this.syncClockOffset(hubId, signal, expectedEndpoint)
      if (synced !== null) {
        response = await sendAttempt()
      }
    }
    if (!response.ok || response.localErrorCode) return authFailure(response.errorCode)
    if (kind === 'oauth/exchange') {
      const device = response.data?.device as Record<string, unknown>
      if (!response.sessionUpdated || !device) return authFailure()
      // Never spread the Hub response, credential envelope or arbitrary metadata across IPC.
      const fields = ['deviceId', 'tenantId', 'accountId', 'ownerId', 'deviceName', 'platform',
        'deviceKeyFingerprint', 'sessionId', 'accessExpiresAtMs', 'refreshExpiresAtMs',
        'createdAtMs', 'lastSeenAtMs']
      const view: Record<string, unknown> = { scopes: response.sessionUpdated.scopes }
      for (const key of fields) {
        const value = device[key]
        if (typeof value === 'string' || typeof value === 'number') view[key] = value
      }
      return { ok: true, session: response.sessionUpdated, device: view }
    }
    return response.sessionUpdated ? { ok: true, session: response.sessionUpdated } : { ok: true }
  }

  async handleDesktopRevocation(ref: DesktopServerNamespaceRef, sessionId: string, reason: number | string): Promise<void> {
    if (sessionId && (reason === 4401 || reason === 'USER_DISABLED' || reason === 'DEVICE_REVOKED')) {
      await this.store.clearSession(ref, sessionId)
    }
  }

  /**
   * After the Hub has said that a login is over. Its answer stands even if the login cannot be
   * deleted here, so that is returned instead of thrown.
   */
  private async deletedLocally(work: Promise<unknown>): Promise<boolean> {
    try {
      await work
      return true
    } catch {
      console.warn('[desktop-hub] the Hub ended a login that could not be deleted here')
      return false
    }
  }

  async executeProxyRequest(input: DesktopHubProxyRequestInput): Promise<DesktopHubProxyResponse> {
    return this.request(input, false)
  }

  private async request(input: DesktopHubProxyRequestInput, desktopAuth: boolean, expectedEndpoint?: string, signal?: AbortSignal): Promise<DesktopHubProxyResponse> {
    const hubId = typeof input.hubId === 'string' ? input.hubId.trim() : ''
    const profile = hubId ? this.store.getProfile(hubId) : undefined
    if (!profile || (expectedEndpoint !== undefined && profile.endpointUrl !== expectedEndpoint)) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'hub_not_authorized',
        errorMessage: `Hub profile "${hubId || '(empty)'}" is not registered in the authorized desktop store.`
      }
    }

    const endpointCheck = validateDesktopServerEndpoint({
      endpointUrl: profile.endpointUrl,
      kind: profile.kind,
      allowIsolatedLoopback: profile.allowIsolatedLoopback,
      legacyLanOptInConfirmed: profile.legacyLanOptInConfirmed
    })
    if (!endpointCheck.ok) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: endpointCheck.detailCode ?? endpointCheck.code,
        errorMessage: endpointCheck.message
      }
    }

    const methodCheck = validateHubProxyMethod(input.method)
    if (!methodCheck.ok) {
      return {
        ok: false,
        statusCode: 400,
        errorCode: methodCheck.code,
        errorMessage: methodCheck.message
      }
    }

    const pathCheck = validateHubProxyPath(input.path)
    if (!pathCheck.ok) {
      return {
        ok: false,
        statusCode: 400,
        errorCode: pathCheck.code,
        errorMessage: pathCheck.message
      }
    }

    const headersCheck = validateHubProxyHeaders(input.headers)
    if (!headersCheck.ok) {
      return {
        ok: false,
        statusCode: 400,
        errorCode: headersCheck.code,
        errorMessage: headersCheck.message
      }
    }

    const { pathname, normalizedPathWithQuery } = pathCheck.value
    if (pathname.startsWith('/api/hub/v1/manage/') && !WINDOW_MANAGE_ROUTES.has(`${methodCheck.value} ${pathname}`)) {
      return { ok: false, statusCode: 403, errorCode: 'main_only' }
    }
    const exchange = pathname === '/api/hub/v1/auth/oauth/exchange'
    const activation = /^\/api\/hub\/v1\/auth\/invites\/hubinv_[A-Za-z0-9_-]{43}\/activate$/.test(pathname)
    const preview = /^\/api\/hub\/v1\/auth\/invites\/hubinv_[A-Za-z0-9_-]{43}$/.test(pathname)
    const methods = pathname === '/api/hub/v1/auth/methods'
    const issuesSession = activation || exchange || pathname === '/api/hub/v1/auth/login' ||
      pathname === '/api/hub/v1/pairing/complete'
    if ((issuesSession && input.responseType === 'binary') ||
        (pathname.startsWith('/api/hub/v1/auth/invites/') && !activation && !preview) ||
        ((activation || preview || methods) &&
          (normalizedPathWithQuery !== pathname || methodCheck.value !== (activation ? 'POST' : 'GET')))) {
      return { ok: false, statusCode: 400, errorCode: 'invalid_auth_request' }
    }
    if (activation && !(await this.store.getStorageHealth()).available) {
      return { ok: false, statusCode: 503, errorCode: 'safe_storage_unavailable' }
    }
    if (exchange && !desktopAuth) {
      return { ok: false, statusCode: 403, errorCode: 'main_only' }
    }
    const isPreAuthPath = desktopAuth || activation || preview || methods || PRE_AUTH_HUB_PROXY_PATHS.has(pathCheck.value.pathname)
    const requireAuth = input.requireAuth === false ? !isPreAuthPath : true

    const accountId = input.accountId?.trim() || undefined
    const outboundHeaders: Record<string, string> = { ...headersCheck.value }

    let activeSessionId: string | undefined
    if (requireAuth) {
      if (!accountId) {
        return {
          ok: false,
          statusCode: 401,
          errorCode: 'account_required',
          errorMessage: 'Authenticated Hub proxy requests require an accountId.'
        }
      }
      const secret = await this.store.readSessionSecretForMain({ hubId, accountId })
      if (!secret) {
        return {
          ok: false,
          statusCode: 401,
          errorCode: 'session_not_authenticated',
          errorMessage: `No encrypted desktop session found for (${hubId}, ${accountId}).`
        }
      }
      activeSessionId = secret.sessionId
      outboundHeaders['Authorization'] = `Bearer ${secret.accessToken}`
    }

    if (signal?.aborted) return { ok: false, statusCode: 0, errorCode: 'OAUTH_CANCELLED' }
    const tracked = this.trackRequest(hubId, accountId)
    const abort = (): void => tracked.controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      const response = await sendSecureHubJsonRequest({
        endpointUrl: profile.endpointUrl,
        kind: profile.kind,
        allowIsolatedLoopback: profile.allowIsolatedLoopback,
        legacyLanOptInConfirmed: profile.legacyLanOptInConfirmed,
        trustedCertPinSha256: profile.trustedCertPinSha256,
        path: pathCheck.value.normalizedPathWithQuery,
        method: methodCheck.value,
        headers: outboundHeaders,
        // Whatever the renderer says, a login from here is a login from this machine.
        jsonBody: issuesSession ? { ...input.body, platform: this.platform } : input.body,
        responseType: input.responseType,
        signal: tracked.controller.signal,
        timeoutMs: input.timeoutMs
      })

      if (response.statusCode < 200 || response.statusCode >= 300 || response.body['ok'] === false) {
        const err = extractErrorEnvelope(response.statusCode, response.body)
        if (accountId && activeSessionId) {
          await this.deletedLocally(this.handleDesktopRevocation({ hubId, accountId }, activeSessionId, err.code))
        }
        return {
          ok: false,
          statusCode: response.statusCode,
          contentType: response.contentType,
          errorCode: err.code,
          errorMessage: err.message,
          ...(err.details ? { errorDetails: redactSensitiveHubResponse(err.details) as Record<string, unknown> } : {})
        }
      }

      const loggedOut = methodCheck.value === 'POST' && accountId && activeSessionId &&
        pathCheck.value.pathname === '/api/hub/v1/auth/logout'
      const loginLeft = loggedOut &&
        !(await this.deletedLocally(this.store.clearSession({ hubId, accountId }, activeSessionId)))
      if (input.responseType === 'binary' && response.rawBuffer) {
        return {
          ok: true,
          statusCode: response.statusCode,
          contentType: response.contentType ?? 'application/octet-stream',
          binaryBase64: response.rawBuffer.toString('base64')
        }
      }

      this.recordClockOffsetFromBody(hubId, profile.endpointUrl, response.body)

      // Intercept auth responses (`/pairing/complete`, `/auth/login`): store raw tokens directly
      // into `safeStorage` inside main process and NEVER forward raw tokens back across IPC.
      // Fail closed (`invalid_auth_response`) if a 2xx auth response omits required token/device fields.
      let sessionUpdated: DesktopServerSessionStatusView | undefined
      if (issuesSession) {
        if (tracked.controller.signal.aborted) return { ok: false, statusCode: 0, errorCode: 'OAUTH_CANCELLED' }
        const rawAccessToken =
          typeof response.body['accessToken'] === 'string' ? response.body['accessToken'].trim() : ''
        const device =
          response.body['device'] &&
          typeof response.body['device'] === 'object' &&
          !Array.isArray(response.body['device'])
            ? (response.body['device'] as Record<string, unknown>)
            : null
        if (exchange) {
          const user = response.body.user as Record<string, unknown> | undefined
          if (user?.disabled || user?.status === 'disabled') {
            return { ok: false, statusCode: 403, errorCode: 'USER_DISABLED' }
          }
          if (user?.status === 'pending') {
            return { ok: false, statusCode: 403, errorCode: 'ACCOUNT_PENDING' }
          }
          if (response.body.mustChangePassword || user?.mustChangePassword) {
            return { ok: false, statusCode: 403, errorCode: 'MUST_CHANGE_PASSWORD' }
          }
          if (response.body.hubId !== hubId || !device || !device.tenantId || !device.ownerId ||
              !device.accountId || (user && (user.accountId !== device.accountId || user.tenantId !== device.tenantId))) {
            return { ok: false, statusCode: 502, errorCode: 'invalid_auth_response' }
          }
        }
        const resolvedAccountId =
          typeof device?.['accountId'] === 'string' && device['accountId'].trim()
            ? device['accountId'].trim()
            : accountId
        const resolvedDeviceId =
          typeof device?.['deviceId'] === 'string' ? device['deviceId'].trim() : ''
        const resolvedSessionId =
          typeof device?.['sessionId'] === 'string' ? device['sessionId'].trim() : ''
        const resolvedFingerprint =
          typeof device?.['deviceKeyFingerprint'] === 'string'
            ? device['deviceKeyFingerprint'].trim()
            : ''

        if (
          (exchange && (!response.body.refreshToken || typeof response.body.refreshToken !== 'string' ||
            typeof response.body.signingKeyBase64Url !== 'string' || !response.body.signingKeyBase64Url)) ||
          (this.store.getProfile(hubId)?.endpointUrl !== profile.endpointUrl) ||
          !rawAccessToken ||
          !device ||
          !resolvedAccountId ||
          !resolvedDeviceId ||
          !resolvedSessionId ||
          !resolvedFingerprint
        ) {
          return {
            ok: false,
            statusCode: 502,
            errorCode: 'invalid_auth_response',
            errorMessage:
              'Hub authentication response is missing required accessToken or device identity fields.'
          }
        }

        try {
          sessionUpdated = await this.store.saveSessionCredential({
            hubId,
            accountId: resolvedAccountId,
            deviceId: resolvedDeviceId,
            deviceKeyFingerprint: resolvedFingerprint,
            sessionId: resolvedSessionId,
            accessToken: rawAccessToken,
            refreshToken:
              typeof response.body['refreshToken'] === 'string'
                ? response.body['refreshToken']
                : undefined,
            signingKeyBase64Url:
              typeof response.body['signingKeyBase64Url'] === 'string'
                ? response.body['signingKeyBase64Url']
                : undefined,
            accessExpiresAtMs:
              typeof response.body['accessExpiresAtMs'] === 'number'
                ? response.body['accessExpiresAtMs']
                : typeof device['accessExpiresAtMs'] === 'number'
                  ? device['accessExpiresAtMs']
                  : this.now() + 900_000,
            refreshExpiresAtMs:
              typeof response.body['refreshExpiresAtMs'] === 'number'
                ? response.body['refreshExpiresAtMs']
                : typeof device['refreshExpiresAtMs'] === 'number'
                  ? device['refreshExpiresAtMs']
                  : undefined,
            scopes: Array.isArray(device['scopes']) ? device['scopes'].map(String) : []
          })
        } catch (saveErr) {
          // Fail closed: if safeStorage cannot persist encrypted credentials, report error clearly.
          return {
            ok: false,
            statusCode: 500,
            errorCode: 'safe_storage_unavailable',
            errorMessage: saveErr instanceof Error ? saveErr.message : String(saveErr)
          }
        }
      }

      const sanitized = redactSensitiveHubResponse(response.body) as Record<string, unknown>
      if (methods && sanitized.oauthEnabled === false) {
        sanitized.oauthProviders = []
      }
      if (issuesSession) {
        delete sanitized.credential
        delete sanitized.signingKey
        if (activation || pathname === '/api/hub/v1/auth/login') {
          sanitized.accessToken = sanitized.refreshToken = '__botark_desktop_safe_storage__'
        }
      }
      return {
        ok: true,
        statusCode: response.statusCode,
        contentType: response.contentType,
        data: sanitized,
        ...(sessionUpdated ? { sessionUpdated } : {}),
        ...(loginLeft ? { localErrorCode: 'login_not_deleted' as const } : {})
      }
    } catch (error) {
      if (error instanceof DesktopHubTransportError) {
        return {
          ok: false,
          statusCode: error.statusCode ?? 0,
          errorCode: error.code,
          errorMessage: error.message
        }
      }
      return {
        ok: false,
        statusCode: 0,
        errorCode: 'network_error',
        errorMessage: error instanceof Error ? error.message : String(error)
      }
    } finally {
      signal?.removeEventListener('abort', abort)
      tracked.release()
    }
  }

  async refreshSession(input: DesktopHubRefreshSessionInput): Promise<DesktopHubRefreshSessionResult> {
    const hubId = input.hubId.trim()
    const accountId = input.accountId.trim()
    makeHubAccountNamespace(hubId, accountId)

    const profile = this.store.getProfile(hubId)
    if (!profile) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'hub_not_authorized',
        errorMessage: `Hub profile "${hubId}" is not registered.`
      }
    }

    const secret = await this.store.readSessionSecretForMain({ hubId, accountId })
    if (!secret || !secret.refreshToken) {
      return {
        ok: false,
        statusCode: 401,
        errorCode: 'refresh_token_unavailable',
        errorMessage: `No encrypted refresh token found for (${hubId}, ${accountId}).`
      }
    }

    const path = input.useUserAuthEndpoint ? '/api/hub/v1/auth/refresh' : '/api/hub/v1/sessions/refresh'

    const sendRefresh = async (): Promise<{
      readonly nowMs: number
      readonly response: Awaited<ReturnType<typeof sendSecureHubJsonRequest>>
    }> => {
      const nowMs = this.replayTimestampMs(hubId)
      const nonce = `hubn_${randomBytes(16).toString('hex')}`
      const tracked = this.trackRequest(hubId, accountId)
      try {
        const response = await sendSecureHubJsonRequest({
          endpointUrl: profile.endpointUrl,
          kind: profile.kind,
          allowIsolatedLoopback: profile.allowIsolatedLoopback,
          legacyLanOptInConfirmed: profile.legacyLanOptInConfirmed,
          trustedCertPinSha256: profile.trustedCertPinSha256,
          path,
          method: 'POST',
          headers: {
            'X-Hub-Timestamp': String(nowMs),
            'X-Hub-Nonce': nonce
          },
          jsonBody: {
            refreshToken: secret.refreshToken,
            deviceId: secret.deviceId,
            publicKeyFingerprint: secret.deviceKeyFingerprint
          },
          signal: tracked.controller.signal,
          timeoutMs: input.timeoutMs
        })
        return { nowMs, response }
      } finally {
        tracked.release()
      }
    }

    try {
      let attempt = await sendRefresh()
      if (attempt.response.statusCode === 401) {
        const firstErr = extractErrorEnvelope(attempt.response.statusCode, attempt.response.body)
        if (firstErr.code === 'REPLAY_DETECTED') {
          const synced = await this.syncClockOffset(hubId, undefined, profile.endpointUrl)
          if (synced !== null && this.store.getProfile(hubId)?.endpointUrl === profile.endpointUrl) {
            attempt = await sendRefresh()
          }
        }
      }
      const { nowMs, response } = attempt

      if (response.statusCode < 200 || response.statusCode >= 300 || response.body['ok'] === false) {
        const err = extractErrorEnvelope(response.statusCode, response.body)
        if (
          (response.statusCode === 401 && err.code !== 'REPLAY_DETECTED') ||
          err.code === 'DEVICE_REVOKED' ||
          err.code === 'USER_DISABLED'
        ) {
          await this.deletedLocally(this.store.clearSession({ hubId, accountId }, secret.sessionId))
        }
        return {
          ok: false,
          statusCode: response.statusCode,
          errorCode: err.code,
          errorMessage: err.message
        }
      }

      this.recordClockOffsetFromBody(hubId, profile.endpointUrl, response.body)

      const nextAccessToken =
        typeof response.body['accessToken'] === 'string' ? response.body['accessToken'].trim() : ''
      const nextRefreshToken =
        typeof response.body['refreshToken'] === 'string'
          ? response.body['refreshToken'].trim()
          : secret.refreshToken
      const device =
        response.body['device'] && typeof response.body['device'] === 'object'
          ? (response.body['device'] as Record<string, unknown>)
          : undefined

      if (!nextAccessToken) {
        return {
          ok: false,
          statusCode: 502,
          errorCode: 'invalid_refresh_response',
          errorMessage: 'Hub refresh response omitted accessToken.'
        }
      }

      const updatedSession = await this.store.saveSessionCredential({
        hubId,
        accountId,
        deviceId: typeof device?.['deviceId'] === 'string' ? device['deviceId'] : secret.deviceId,
        deviceKeyFingerprint:
          typeof device?.['deviceKeyFingerprint'] === 'string'
            ? device['deviceKeyFingerprint']
            : secret.deviceKeyFingerprint,
        sessionId: typeof device?.['sessionId'] === 'string' ? device['sessionId'] : secret.sessionId,
        accessToken: nextAccessToken,
        refreshToken: nextRefreshToken,
        signingKeyBase64Url: secret.signingKeyBase64Url,
        accessExpiresAtMs:
          typeof response.body['accessExpiresAtMs'] === 'number'
            ? response.body['accessExpiresAtMs']
            : typeof device?.['accessExpiresAtMs'] === 'number'
              ? device['accessExpiresAtMs']
              : nowMs + 900_000,
        refreshExpiresAtMs:
          typeof response.body['refreshExpiresAtMs'] === 'number'
            ? response.body['refreshExpiresAtMs']
            : typeof device?.['refreshExpiresAtMs'] === 'number'
              ? device['refreshExpiresAtMs']
              : secret.refreshExpiresAtMs,
        scopes: Array.isArray(device?.['scopes']) ? device['scopes'].map(String) : secret.scopes
      })

      const user =
        response.body['user'] && typeof response.body['user'] === 'object'
          ? (redactSensitiveHubResponse(response.body['user']) as Record<string, unknown>)
          : null

      return {
        ok: true,
        session: updatedSession,
        user
      }
    } catch (error) {
      if (error instanceof DesktopHubTransportError) {
        return {
          ok: false,
          statusCode: error.statusCode,
          errorCode: error.code,
          errorMessage: error.message
        }
      }
      return {
        ok: false,
        errorCode: 'network_error',
        errorMessage: error instanceof Error ? error.message : String(error)
      }
    }
  }

  /**
   * Issues a short-lived one-time WebSocket ticket strictly inside main process,
   * keeping long-lived Access/Refresh Tokens completely out of the renderer.
   */
  async issueWsTicket(ref: DesktopServerNamespaceRef): Promise<DesktopHubWsTicketResult> {
    const hubId = ref.hubId.trim()
    const accountId = ref.accountId.trim()
    makeHubAccountNamespace(hubId, accountId)

    const profile = this.store.getProfile(hubId)
    if (!profile) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: 'hub_not_authorized',
        errorMessage: `Hub profile "${hubId}" is not registered.`
      }
    }

    const endpointCheck = validateDesktopServerEndpoint({
      endpointUrl: profile.endpointUrl,
      kind: profile.kind,
      allowIsolatedLoopback: profile.allowIsolatedLoopback,
      legacyLanOptInConfirmed: profile.legacyLanOptInConfirmed
    })
    if (!endpointCheck.ok) {
      return {
        ok: false,
        statusCode: 403,
        errorCode: endpointCheck.detailCode ?? endpointCheck.code,
        errorMessage: endpointCheck.message
      }
    }

    const secret = await this.store.readSessionSecretForMain({ hubId, accountId })
    if (!secret) {
      return {
        ok: false,
        statusCode: 401,
        errorCode: 'session_not_authenticated',
        errorMessage: `No encrypted desktop session found for (${hubId}, ${accountId}).`
      }
    }

    const sendTicket = async (): Promise<{
      readonly nowMs: number
      readonly response: Awaited<ReturnType<typeof sendSecureHubJsonRequest>>
    }> => {
      const nowMs = this.replayTimestampMs(hubId)
      const nonce = `hubn_${randomBytes(16).toString('hex')}`
      const tracked = this.trackRequest(hubId, accountId)
      try {
        const response = await sendSecureHubJsonRequest({
          endpointUrl: profile.endpointUrl,
          kind: profile.kind,
          allowIsolatedLoopback: profile.allowIsolatedLoopback,
          legacyLanOptInConfirmed: profile.legacyLanOptInConfirmed,
          trustedCertPinSha256: profile.trustedCertPinSha256,
          path: '/api/hub/v1/ws/tickets',
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secret.accessToken}`,
            'X-Hub-Timestamp': String(nowMs),
            'X-Hub-Nonce': nonce
          },
          jsonBody: {},
          signal: tracked.controller.signal
        })
        return { nowMs, response }
      } finally {
        tracked.release()
      }
    }

    try {
      let attempt = await sendTicket()
      if (attempt.response.statusCode === 401) {
        const firstErr = extractErrorEnvelope(attempt.response.statusCode, attempt.response.body)
        if (firstErr.code === 'REPLAY_DETECTED') {
          const synced = await this.syncClockOffset(hubId, undefined, profile.endpointUrl)
          if (synced !== null && this.store.getProfile(hubId)?.endpointUrl === profile.endpointUrl) {
            attempt = await sendTicket()
          }
        }
      }
      const { nowMs, response } = attempt

      if (response.statusCode < 200 || response.statusCode >= 300 || response.body['ok'] === false) {
        const err = extractErrorEnvelope(response.statusCode, response.body)
        await this.handleDesktopRevocation({ hubId, accountId }, secret.sessionId, err.code)
        return {
          ok: false,
          statusCode: response.statusCode,
          errorCode: err.code,
          errorMessage: err.message
        }
      }

      this.recordClockOffsetFromBody(hubId, profile.endpointUrl, response.body)

      const ticketId = typeof response.body['ticketId'] === 'string' ? response.body['ticketId'] : ''
      const ticket = typeof response.body['ticket'] === 'string' ? response.body['ticket'] : ''
      const expiresAtMs =
        typeof response.body['expiresAtMs'] === 'number' ? response.body['expiresAtMs'] : nowMs + 60_000
      const wsPath =
        typeof response.body['wsPath'] === 'string' && response.body['wsPath'].startsWith('/api/hub/v1/')
          ? response.body['wsPath']
          : '/api/hub/v1/ws'

      if (!ticket) {
        return {
          ok: false,
          statusCode: 502,
          errorCode: 'invalid_ws_ticket_response',
          errorMessage: 'Hub /api/hub/v1/ws/tickets omitted ticket.'
        }
      }

      return {
        ok: true,
        ticketId,
        ticket,
        expiresAtMs,
        wsPath,
        wsOrigin: endpointCheck.wsOrigin
      }
    } catch (error) {
      if (error instanceof DesktopHubTransportError) {
        return {
          ok: false,
          statusCode: error.statusCode,
          errorCode: error.code,
          errorMessage: error.message
        }
      }
      return {
        ok: false,
        errorCode: 'network_error',
        errorMessage: error instanceof Error ? error.message : String(error)
      }
    }
  }
}
