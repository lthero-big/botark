import { Client, type Dispatcher } from 'undici'
import type { GrokManageNotSentCode } from '@shared/grokManage'
import { createIsolatedProxyDispatcher } from '../proxyTransport'
import { normalizeProxyUrl } from '../proxyUrl'

/**
 * Sends one Grok management write, at most once.
 *
 * It deliberately avoids `GrokConnectClient.unary` (retries), `runGrokRpc`
 * (401 resend) and Electron `net.fetch` (Chromium may resend on a reused
 * connection). Each write gets its own dispatcher and connection.
 *
 * undici calls `onRequestStart` after TCP/proxy/TLS are ready and, in the same
 * synchronous call, writes the request (`client-h1.js` `writeH1`). The final
 * check runs there, so nothing can change between the check and the hand-off.
 * undici can dispatch a request again when a connection closes with an
 * "informational" error, so a second start is refused as well.
 */

export type GrokWriteRoute = { kind: 'direct' } | { kind: 'proxy'; url: string }

export type GrokWriteTransportResult =
  | { phase: 'not_sent'; code: GrokManageNotSentCode }
  | { phase: 'accepted' }
  | { phase: 'rejected'; code: 'platform_rejected' | 'platform_login_required' }
  | { phase: 'unknown' }

export interface GrokManageWriteInput {
  /** Fixed `https` endpoint. */
  url: string
  headers: Record<string, string>
  body: string
  route: GrokWriteRoute
  signal: AbortSignal
  /** Why the signal fired, asked only if it fired before delivery. */
  abortCode: () => GrokManageNotSentCode
  /** Runs synchronously on the ready connection. A code refuses delivery. Must not return a promise. */
  beforeDeliver: () => GrokManageNotSentCode | null
}

const MAX_RESPONSE_BYTES = 1024 * 1024
const CONNECT_TIMEOUT_MS = 10_000

const REJECT_STATUS = new Set([400, 401, 403, 404, 409, 429])
const CONNECT_CODES = new Set([
  'canceled', 'unknown', 'invalid_argument', 'deadline_exceeded', 'not_found', 'already_exists',
  'permission_denied', 'resource_exhausted', 'failed_precondition', 'aborted', 'out_of_range',
  'unimplemented', 'internal', 'unavailable', 'data_loss', 'unauthenticated'
])

/** Turn a PAC answer into a route. Only an exact `DIRECT` goes direct; anything unclear is null. */
export function routeFromSystemProxy(answer: unknown): GrokWriteRoute | null {
  if (typeof answer !== 'string') return null
  const entries = answer.split(';').map((entry) => entry.trim()).filter(Boolean)
  if (entries.length === 1 && entries[0]!.toUpperCase() === 'DIRECT') return { kind: 'direct' }
  // Use the first proxy only: falling through the list would be a second attempt,
  // and a trailing DIRECT must not turn a broken proxy into a direct connection.
  const match = /^(PROXY|HTTP|HTTPS|SOCKS5)\s+(\S+)$/i.exec(entries[0] ?? '')
  if (!match) return null
  const scheme = { PROXY: 'http', HTTP: 'http', HTTPS: 'https', SOCKS5: 'socks5h' }[match[1]!.toUpperCase()]
  const url = normalizeProxyUrl(`${scheme}://${match[2]}`)
  return url ? { kind: 'proxy', url } : null
}

function classify(status: number, body: string): GrokWriteTransportResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return { phase: 'unknown' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { phase: 'unknown' }
  const record = parsed as { code?: unknown; error?: unknown }
  if (status === 200) return record.code === undefined && record.error === undefined ? { phase: 'accepted' } : { phase: 'unknown' }
  if (!REJECT_STATUS.has(status)) return { phase: 'unknown' }
  const code = record.code ?? (record.error as { code?: unknown } | null | undefined)?.code
  if (typeof code !== 'string' || !CONNECT_CODES.has(code)) return { phase: 'unknown' }
  return { phase: 'rejected', code: status === 401 ? 'platform_login_required' : 'platform_rejected' }
}

export class GrokManageWriter {
  /** `ca` exists for tests against a local TLS server; verification is always on. */
  constructor(private readonly tls: { ca?: string } = {}) {}

  /** Never rejects, and never returns or logs an error object or response text. */
  send(input: GrokManageWriteInput): Promise<GrokWriteTransportResult> {
    return new Promise((resolve) => {
      let dispatcher: Dispatcher | undefined
      let delivered = false
      let settled = false

      const finish = (result: GrokWriteTransportResult): void => {
        if (settled) return
        settled = true
        input.signal.removeEventListener('abort', onAbort)
        resolve(result)
        void dispatcher?.destroy().catch(() => undefined)
      }
      const fail = (code: GrokManageNotSentCode): void =>
        finish(delivered ? { phase: 'unknown' } : { phase: 'not_sent', code })
      const onAbort = (): void => fail(input.abortCode())

      if (input.signal.aborted) return onAbort()
      input.signal.addEventListener('abort', onAbort, { once: true })

      try {
        const url = new URL(input.url)
        if (url.protocol !== 'https:') return fail('connect_failed')
        const requestTls = { ca: this.tls.ca, rejectUnauthorized: true, servername: url.hostname }
        dispatcher = input.route.kind === 'direct'
          ? new Client(url.origin, { allowH2: false, connect: { ...requestTls, timeout: CONNECT_TIMEOUT_MS } })
          : createIsolatedProxyDispatcher(input.route.url, requestTls)

        let status = 0
        let size = 0
        const chunks: Buffer[] = []
        dispatcher.dispatch({
          origin: url.origin,
          path: url.pathname,
          method: 'POST',
          headers: input.headers,
          body: input.body,
          reset: true
        }, {
          onRequestStart: () => {
            // Throwing here makes undici drop the request before it writes a byte.
            if (settled || delivered) throw new Error('refused')
            let refusal: GrokManageNotSentCode | null
            try {
              refusal = input.beforeDeliver()
            } catch {
              refusal = 'journal_unavailable'
            }
            if (refusal !== null) {
              fail(refusal)
              throw new Error('refused')
            }
            delivered = true
          },
          onResponseStart: (_controller, statusCode) => {
            if (statusCode >= 200) status = statusCode
          },
          onResponseData: (_controller, chunk) => {
            size += chunk.length
            if (size > MAX_RESPONSE_BYTES) finish({ phase: 'unknown' })
            else chunks.push(chunk)
          },
          onResponseEnd: () => finish(classify(status, Buffer.concat(chunks).toString('utf8'))),
          onResponseError: () => fail('connect_failed')
        })
      } catch {
        fail('connect_failed')
      }
    })
  }
}
