import type { HubProfile, HubProfileKind } from '../hub/types'
import { validateHubEndpoint } from '../mobileClient/sessionGuard'

const SAFE_HUB_ID_RE = /^[A-Za-z0-9._-]{2,64}$/
const SHA256_PIN_RE = /^(?:[0-9a-fA-F]{64}|(?:[0-9a-fA-F]{2}:){31}[0-9a-fA-F]{2})$/
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export function isValidDesktopHubId(hubId: string): boolean {
  return SAFE_HUB_ID_RE.test(hubId.trim())
}

export function normalizeCertFingerprintSha256(raw: string): string | null {
  const trimmed = raw.trim()
  if (!SHA256_PIN_RE.test(trimmed)) return null
  return trimmed.replace(/:/g, '').toLowerCase()
}

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase())
}

export interface ValidatedDesktopEndpoint {
  readonly ok: true
  readonly normalizedOrigin: string
  readonly wsOrigin: string
  readonly domain: string
  readonly isLoopback: boolean
  readonly enforcedMinTlsVersion: 'TLSv1.3' | 'loopback_cleartext' | 'legacy_lan_high_risk'
}

export interface InvalidDesktopEndpoint {
  readonly ok: false
  readonly code: string
  readonly detailCode?: string
  readonly message: string
}

export type DesktopEndpointCheckResult = ValidatedDesktopEndpoint | InvalidDesktopEndpoint

export function validateDesktopServerEndpoint(params: {
  readonly endpointUrl: string
  readonly kind?: HubProfileKind
  readonly allowIsolatedLoopback?: boolean
  readonly legacyLanOptInConfirmed?: boolean
}): DesktopEndpointCheckResult {
  const kind: HubProfileKind = params.kind ?? 'standalone_hub'

  if (kind === 'legacy_lan') {
    if (params.legacyLanOptInConfirmed !== true) {
      return {
        ok: false,
        code: 'legacy_lan_opt_in_required',
        message:
          'Legacy LAN bridge is disabled by default; explicit high-risk confirmation (legacyLanOptInConfirmed: true) is required.'
      }
    }
    let parsed: URL
    try {
      parsed = new URL(params.endpointUrl.trim())
    } catch {
      return {
        ok: false,
        code: 'endpoint_validation_failed',
        detailCode: 'invalid_url',
        message: 'Legacy LAN endpoint URL is invalid.'
      }
    }
    const protocol = parsed.protocol.toLowerCase()
    if (protocol !== 'http:' && protocol !== 'ws:' && protocol !== 'https:' && protocol !== 'wss:') {
      return {
        ok: false,
        code: 'endpoint_validation_failed',
        detailCode: 'unsupported_scheme',
        message: `Unsupported legacy_lan scheme "${parsed.protocol}".`
      }
    }
    if (parsed.username || parsed.password) {
      return {
        ok: false,
        code: 'endpoint_validation_failed',
        detailCode: 'embedded_credentials_forbidden',
        message: 'Credentials must not be embedded in the endpoint URL.'
      }
    }
    for (const key of parsed.searchParams.keys()) {
      if (['token', 'access_token', 'refresh_token', 'secret', 'auth', 'authorization', 'api_key', 'apikey'].includes(key.toLowerCase())) {
        return {
          ok: false,
          code: 'endpoint_validation_failed',
          detailCode: 'token_in_query_forbidden',
          message: `Sensitive query parameter "${key}" is forbidden in server URLs.`
        }
      }
    }
    const httpScheme = protocol === 'https:' || protocol === 'wss:' ? 'https:' : 'http:'
    const wsScheme = httpScheme === 'https:' ? 'wss:' : 'ws:'
    return {
      ok: true,
      normalizedOrigin: `${httpScheme}//${parsed.host}`,
      wsOrigin: `${wsScheme}//${parsed.host}`,
      domain: parsed.host,
      isLoopback: isLoopbackHostname(parsed.hostname),
      enforcedMinTlsVersion: httpScheme === 'https:' ? 'TLSv1.3' : 'legacy_lan_high_risk'
    }
  }

  const check = validateHubEndpoint(params.endpointUrl, {
    minTlsVersion: 'TLSv1.3',
    allowIsolatedLoopback: params.allowIsolatedLoopback === true
  })
  if (!check.ok) {
    return {
      ok: false,
      code: 'endpoint_validation_failed',
      detailCode: check.code,
      message: check.message
    }
  }

  const parsed = new URL(check.normalizedOrigin)
  const isSecure = parsed.protocol === 'https:' || parsed.protocol === 'wss:'
  const httpScheme = isSecure ? 'https:' : 'http:'
  const wsScheme = isSecure ? 'wss:' : 'ws:'

  return {
    ok: true,
    normalizedOrigin: `${httpScheme}//${parsed.host}`,
    wsOrigin: `${wsScheme}//${parsed.host}`,
    domain: parsed.host,
    isLoopback: check.isLoopback,
    enforcedMinTlsVersion: check.enforcedMinTlsVersion
  }
}

export interface DerivedConnectOrigins {
  readonly allowedConnectOrigins: readonly string[]
  readonly loopbackTestingAllowedOrigins: readonly string[]
}

/**
 * Computes the strict `connect-src` origin allowlist for Electron main-window CSP
 * from configured Hub profiles. Never emits wildcard `*` or non-loopback cleartext
 * origins for `standalone_hub` profiles.
 */
export function deriveAllowedConnectOrigins(profiles: readonly HubProfile[]): DerivedConnectOrigins {
  const all = new Set<string>()
  const loopback = new Set<string>()

  for (const profile of profiles) {
    const check = validateDesktopServerEndpoint({
      endpointUrl: profile.endpointUrl,
      kind: profile.kind,
      allowIsolatedLoopback: profile.allowIsolatedLoopback,
      legacyLanOptInConfirmed: profile.legacyLanOptInConfirmed
    })
    if (!check.ok) continue
    all.add(check.normalizedOrigin)
    all.add(check.wsOrigin)
    if (check.isLoopback) {
      loopback.add(check.normalizedOrigin)
      loopback.add(check.wsOrigin)
    }
  }

  return {
    allowedConnectOrigins: Array.from(all).sort(),
    loopbackTestingAllowedOrigins: Array.from(loopback).sort()
  }
}

export interface BuildDesktopCspOptions {
  /** Dev server origin (`ELECTRON_RENDERER_URL`, strictly loopback only). */
  readonly devServerOrigin?: string
}

export function buildDesktopCspHeader(
  profiles: readonly HubProfile[],
  options: BuildDesktopCspOptions = {}
): string {
  const { allowedConnectOrigins } = deriveAllowedConnectOrigins(profiles)
  const connectTokens = new Set<string>(["'self'"])

  if (options.devServerOrigin) {
    try {
      const devUrl = new URL(options.devServerOrigin)
      if (isLoopbackHostname(devUrl.hostname)) {
        const httpScheme = devUrl.protocol === 'https:' ? 'https:' : 'http:'
        const wsScheme = devUrl.protocol === 'https:' ? 'wss:' : 'ws:'
        connectTokens.add(`${httpScheme}//${devUrl.host}`)
        connectTokens.add(`${wsScheme}//${devUrl.host}`)
      }
    } catch {
      /* ignore malformed dev URL */
    }
  }

  for (const origin of allowedConnectOrigins) {
    connectTokens.add(origin)
  }

  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src ${Array.from(connectTokens).join(' ')}`,
    "frame-src 'self' blob:"
  ].join('; ')
}
