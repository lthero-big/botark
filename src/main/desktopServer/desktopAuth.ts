import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { shell } from 'electron'
import type { DesktopServerSessionStatusView } from '@shared/desktopServerBridge'

export type AuthResult =
  | { ok: true; session?: DesktopServerSessionStatusView; device?: Record<string, unknown> }
  | { ok: false; errorCode: string }

export type DesktopAuthAction =
  | { kind: 'login'; username: string; password: string; deviceName: string }
  | { kind: 'register'; email: string; password: string; inviteToken: string }
  | { kind: 'logout'; accountId: string }
  | { kind: 'oauth/exchange'; exchange_code: string; app_code_verifier: string }

const allowedErrors = new Set([
  'INVITATION_REQUIRED',
  'ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED',
  'USER_DISABLED',
  'OAUTH_DISABLED',
  'OAUTH_USER_NOT_AUTHORIZED',
  'OAUTH_PKCE_MISMATCH',
  'OAUTH_STATE_INVALID',
  'VERIFIED_EMAIL_REQUIRED',
  'RATE_LIMITED',
  'INVITE_INVALID',
  'INVITE_REVOKED',
  'INVITE_EXPIRED',
  'INVITE_EXHAUSTED',
  'ACCOUNT_PENDING',
  'MUST_CHANGE_PASSWORD',
  'UNAUTHORIZED',
  'safe_storage_unavailable',
  'OAUTH_CANCELLED',
  'OAUTH_TIMEOUT',
  'OAUTH_OPEN_FAILED'
])

export function authFailure(code?: string): AuthResult {
  return { ok: false, errorCode: code && allowedErrors.has(code) ? code : 'AUTH_FAILED' }
}

export function validDesktopInvite(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(value))
}

export interface DesktopOAuthOptions {
  readonly invite?: string
  readonly allowIsolatedLoopback?: boolean
}

const callbackPath = '/botark-oauth/callback'

// Main only. The caller binds exchange to the authorized profile that initiated login.
export async function desktopOAuth(
  origin: string,
  provider: 'google' | 'github',
  signal: AbortSignal,
  exchange: (code: string, verifier: string) => Promise<AuthResult>,
  options?: DesktopOAuthOptions
): Promise<AuthResult> {
  if (!validDesktopInvite(options?.invite)) return authFailure('INVITE_INVALID')
  let endpoint: URL
  try {
    endpoint = new URL(origin)
  } catch {
    return authFailure()
  }
  const allowLoopbackHttp =
    options?.allowIsolatedLoopback === true &&
    endpoint.protocol === 'http:' &&
    (endpoint.hostname === '127.0.0.1' || endpoint.hostname === 'localhost')
  if (
    (endpoint.protocol !== 'https:' && !allowLoopbackHttp) ||
    endpoint.username ||
    endpoint.password ||
    (provider !== 'google' && provider !== 'github')
  )
    return authFailure()
  if (signal.aborted) return authFailure('OAUTH_CANCELLED')

  return new Promise((resolve) => {
    let state = randomBytes(32).toString('base64url')
    let verifier = randomBytes(32).toString('base64url')
    let host = ''
    const deadline = Date.now() + 300_000
    const server = createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Security-Policy', "default-src 'none'")
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.setHeader('Connection', 'close')
      const [path, query] = (req.url ?? '').split(/\?(.*)/s)
      const params = new URLSearchParams(query)
      const code = params.get('exchange_code')
      const error = params.get('auth_error') ?? params.get('error')
      if (
        !state ||
        Date.now() >= deadline ||
        req.socket.remoteAddress !== '127.0.0.1' ||
        req.headers.host !== host ||
        req.method !== 'GET' ||
        path !== callbackPath ||
        params.size !== 2 ||
        params.get('app_state') !== state ||
        !(code || error) ||
        !/^[A-Za-z0-9_-]{1,512}$/.test(code ?? error ?? '')
      ) {
        res.writeHead(400).end('<p>Invalid callback.</p>')
        return
      }
      res.end('<p>Return to BotArk.</p>', () => server.closeAllConnections())
      const proof = verifier
      close(true)
      if (code) resolve(exchange(code, proof).catch(() => authFailure()))
      else resolve(authFailure(error ?? undefined))
    })
    const timer = setTimeout(() => fail('OAUTH_TIMEOUT'), 300_000)
    const cancel = (): void => fail('OAUTH_CANCELLED')
    function close(accepted = false): void {
      state = verifier = ''
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      server.close()
      if (!accepted) server.closeAllConnections()
    }
    function fail(code?: string): void {
      if (!state) return
      close()
      resolve(authFailure(code))
    }
    server.on('error', () => fail())
    server.listen(0, '127.0.0.1', () => {
      if (signal.aborted) return cancel()
      signal.addEventListener('abort', cancel, { once: true })
      const address = server.address()
      if (!address || typeof address === 'string') return fail()
      host = '127.0.0.1:' + address.port
      const start = new URL('/api/hub/v1/auth/oauth/' + provider + '/start', endpoint.origin)
      start.search = new URLSearchParams({
        clientKind: 'desktop',
        redirect_uri: 'http://' + host + callbackPath,
        app_state: state,
        app_code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        appCodeChallengeMethod: 'S256'
      }).toString()
      if (options?.invite) start.searchParams.set('invite', options.invite)
      void shell.openExternal(start.href).catch(() => fail('OAUTH_OPEN_FAILED'))
    })
  })
}
