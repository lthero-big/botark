/**
 * Minimal Standalone HTTP/HTTPS Hub Prototype (RHEA-614, Adversarial Review Hardened).
 *
 * Security gates enforced on every HTTP/HTTPS request:
 * - Fail-closed non-loopback bind policy: strictly requires TLS 1.3 (`minVersion: 'TLSv1.3'`).
 * - Pre-auth rate limiting runs BEFORE token verification to block credential stuffing & DoS.
 * - Uniform opaque `401 UNAUTHORIZED` response on authentication failures (prevents device ID
 *   enumeration while recording exact internal reason codes in the server-side audit log).
 * - Strictly forbids URL query tokens (`?token=`, `?access_token=`, etc.) per RFC 6750 §2.3.
 * - Server derives `(tenantId, accountId, actorId, deviceId)` strictly from verified session.
 * - Anti-replay headers (`X-Hub-Timestamp`, `X-Hub-Nonce`) enforced on pairing & mutations.
 */
import { timingSafeEqual } from 'node:crypto'
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import {
  HubError,
  type CreateConversationInput,
  type DeviceGrantView,
  type DeviceScope,
  type MessageVisibility,
  type RequestContext
} from './contract.ts'
import type { HubStore, RegisterDeviceInput } from './eventStore.ts'
import {
  assertNoUrlQueryToken,
  assertSafeBindPolicy,
  RateLimiter,
  ReplayGuard,
  type HubTlsConfig
} from './security.ts'

const MAX_BODY_BYTES = 1024 * 1024

export interface StandaloneHubServerOptions {
  store: HubStore
  bootstrapToken: string
  host?: string
  port?: number
  tls?: HubTlsConfig
  requireReplayHeaders?: boolean
  now?: () => number
  rateLimit?: { maxRequests: number; windowMs: number }
  /** Pre-auth IP/client rate limit evaluated BEFORE credential verification. */
  preAuthRateLimit?: { maxRequests: number; windowMs: number }
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(payload)
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength
      if (total > MAX_BODY_BYTES) {
        reject(new HubError('INVALID_INPUT', 'Request body exceeds 1 MiB limit', 413))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new HubError('INVALID_INPUT', 'JSON body must be an object', 400))
          return
        }
        resolve(parsed as Record<string, unknown>)
      } catch {
        reject(new HubError('INVALID_INPUT', 'Malformed JSON body', 400))
      }
    })
    req.on('error', (error) => reject(error))
  })
}

function parseBearerToken(req: IncomingMessage): string {
  const header = req.headers['authorization']
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
  }
  return header.slice(7).trim()
}

function headerIdempotencyKey(req: IncomingMessage, body: Record<string, unknown>): string | undefined {
  const header = req.headers['idempotency-key']
  if (typeof header === 'string' && header.trim()) return header.trim()
  if (typeof body['idempotencyKey'] === 'string' && body['idempotencyKey'].trim()) {
    return body['idempotencyKey'].trim()
  }
  return undefined
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HubError('INVALID_INPUT', 'Malformed URL path segment', 400)
  }
}

export class StandaloneHubServer {
  private readonly store: HubStore
  private readonly bootstrapToken: string
  private readonly host: string
  private readonly requestedPort: number
  private readonly tls: HubTlsConfig | undefined
  private readonly requireReplayHeaders: boolean
  private readonly replayGuard: ReplayGuard
  private readonly preAuthLimiter: RateLimiter
  private readonly rateLimiter: RateLimiter
  private server: HttpServer | HttpsServer | null = null
  private listeningPort: number | null = null

  constructor(options: StandaloneHubServerOptions) {
    const host = options.host ?? '127.0.0.1'
    assertSafeBindPolicy(host, options.tls)
    this.store = options.store
    this.bootstrapToken = options.bootstrapToken
    this.host = host
    this.requestedPort = options.port ?? 0
    this.tls = options.tls
    this.requireReplayHeaders = options.requireReplayHeaders ?? true
    this.replayGuard = new ReplayGuard({ now: options.now })
    this.preAuthLimiter = new RateLimiter({
      maxRequests: options.preAuthRateLimit?.maxRequests ?? 240,
      windowMs: options.preAuthRateLimit?.windowMs ?? 60_000,
      now: options.now
    })
    this.rateLimiter = new RateLimiter({
      maxRequests: options.rateLimit?.maxRequests ?? 120,
      windowMs: options.rateLimit?.windowMs ?? 60_000,
      now: options.now
    })
  }

  get baseUrl(): string {
    if (this.listeningPort === null) {
      throw new Error('StandaloneHubServer is not listening')
    }
    const scheme = this.tls ? 'https' : 'http'
    return `${scheme}://${this.host}:${this.listeningPort}`
  }

  start(): Promise<{ host: string; port: number; baseUrl: string }> {
    if (this.server && this.listeningPort !== null) {
      return Promise.resolve({ host: this.host, port: this.listeningPort, baseUrl: this.baseUrl })
    }
    return new Promise((resolve, reject) => {
      const handler = (req: IncomingMessage, res: ServerResponse) => {
        void this.route(req, res)
      }
      const server: HttpServer | HttpsServer = this.tls
        ? createHttpsServer(
            {
              key: this.tls.key,
              cert: this.tls.cert,
              ...(this.tls.ca ? { ca: this.tls.ca } : {}),
              minVersion: 'TLSv1.3'
            },
            handler
          )
        : createHttpServer(handler)
      server.once('error', reject)
      server.listen(this.requestedPort, this.host, () => {
        const addr = server.address()
        const port = typeof addr === 'object' && addr ? addr.port : this.requestedPort
        this.server = server
        this.listeningPort = port
        resolve({ host: this.host, port, baseUrl: this.baseUrl })
      })
    })
  }

  stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.listeningPort = null
    if (!server) return Promise.resolve()
    return new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }

  private enforcePreAuthRateLimit(req: IncomingMessage): void {
    const clientIp = req.socket?.remoteAddress ?? 'unknown'
    try {
      this.preAuthLimiter.consume(`preauth:${clientIp}`)
    } catch (error) {
      if (error instanceof HubError && error.code === 'RATE_LIMITED') {
        this.store.recordAudit({
          action: 'rate_limited',
          outcome: 'deny',
          resourceKind: 'device',
          reasonCode: 'RATE_LIMITED'
        })
      }
      throw error
    }
  }

  private enforceRateLimit(bucketKey: string, actorId?: string, deviceId?: string, tenantId?: string): void {
    try {
      this.rateLimiter.consume(bucketKey)
    } catch (error) {
      if (error instanceof HubError && error.code === 'RATE_LIMITED') {
        this.store.recordAudit({
          action: 'rate_limited',
          outcome: 'deny',
          tenantId,
          actorId,
          deviceId,
          resourceKind: 'device',
          reasonCode: 'RATE_LIMITED'
        })
      }
      throw error
    }
  }

  private enforceReplayProtection(
    req: IncomingMessage,
    scopeKey: string,
    actorId?: string,
    deviceId?: string,
    tenantId?: string
  ): void {
    if (!this.requireReplayHeaders) return
    const rawTs = req.headers['x-hub-timestamp']
    const rawNonce = req.headers['x-hub-nonce']
    const ts = typeof rawTs === 'string' ? Number(rawTs) : Number.NaN
    const nonce = typeof rawNonce === 'string' ? rawNonce.trim() : ''
    try {
      this.replayGuard.verifyAndConsume(scopeKey, ts, nonce)
    } catch (error) {
      if (error instanceof HubError && error.code === 'REPLAY_DETECTED') {
        this.store.recordAudit({
          action: 'replay.blocked',
          outcome: 'deny',
          tenantId,
          actorId,
          deviceId,
          resourceKind: 'envelope',
          reasonCode: 'REPLAY_DETECTED'
        })
      }
      throw error
    }
  }

  private authenticate(req: IncomingMessage, requiredScope: DeviceScope): { device: DeviceGrantView; ctx: RequestContext } {
    const token = parseBearerToken(req)
    const device = this.store.authenticateDeviceToken(token, requiredScope)
    this.enforceRateLimit(`dev:${device.deviceId}`, device.ownerId, device.deviceId, device.tenantId)
    return {
      device,
      ctx: {
        tenantId: device.tenantId,
        accountId: device.accountId,
        actorId: device.ownerId,
        deviceId: device.deviceId
      }
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = (req.method ?? 'GET').toUpperCase()
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = url.pathname

      // 1. Pre-auth rate limiting BEFORE any authentication or JSON parsing!
      this.enforcePreAuthRateLimit(req)

      // 2. Forbid URL query tokens on every endpoint (RFC 6750 §2.3).
      assertNoUrlQueryToken(url.searchParams)

      if (method === 'GET' && pathname === '/api/hub/v1/health') {
        sendJson(res, 200, {
          ok: true,
          protocol: 'hub-prototype-v1',
          tlsEnabled: Boolean(this.tls),
          replayProtection: this.requireReplayHeaders,
          stats: this.store.getStats()
        })
        return
      }

      if (method === 'POST' && pathname === '/api/hub/v1/pairing/challenges') {
        this.enforceRateLimit('pairing:issue')
        const token = parseBearerToken(req)
        if (!safeEqualString(token, this.bootstrapToken)) {
          throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
        }
        this.enforceReplayProtection(req, 'pairing:issue')
        const body = await readJsonBody(req)
        const challenge = this.store.issuePairingChallenge({
          tenantId: typeof body['tenantId'] === 'string' ? body['tenantId'] : undefined,
          accountId: typeof body['accountId'] === 'string' ? body['accountId'] : undefined,
          ownerId: String(body['ownerId'] ?? ''),
          boundPeerId: typeof body['boundPeerId'] === 'string' ? body['boundPeerId'] : undefined,
          allowedScopes: Array.isArray(body['allowedScopes']) ? (body['allowedScopes'] as DeviceScope[]) : undefined,
          ttlMs: typeof body['ttlMs'] === 'number' ? body['ttlMs'] : undefined
        })
        sendJson(res, 201, { ok: true, challenge })
        return
      }

      if (method === 'POST' && pathname === '/api/hub/v1/pairing/complete') {
        this.enforceRateLimit('pairing:complete')
        this.enforceReplayProtection(req, 'pairing:complete')
        const body = await readJsonBody(req)
        const issued = this.store.completePairing({
          pairingToken: String(body['pairingToken'] ?? ''),
          deviceName: String(body['deviceName'] ?? ''),
          platform: (body['platform'] as RegisterDeviceInput['platform']) ?? 'cli',
          peerId: typeof body['peerId'] === 'string' ? body['peerId'] : undefined,
          requestedScopes: Array.isArray(body['requestedScopes']) ? (body['requestedScopes'] as DeviceScope[]) : undefined
        })
        sendJson(res, 201, { ok: true, ...issued })
        return
      }

      if (method === 'POST' && pathname === '/api/hub/v1/sessions/refresh') {
        this.enforceRateLimit('session:refresh')
        this.enforceReplayProtection(req, 'session:refresh')
        const body = await readJsonBody(req)
        const refreshed = this.store.refreshDeviceSession(String(body['refreshToken'] ?? ''))
        sendJson(res, 200, { ok: true, ...refreshed })
        return
      }

      const revokeMatch = /^\/api\/hub\/v1\/devices\/([^/]+)\/revoke$/.exec(pathname)
      if (method === 'POST' && revokeMatch) {
        const { device } = this.authenticate(req, 'device:manage')
        this.enforceReplayProtection(req, `dev:${device.deviceId}`, device.ownerId, device.deviceId, device.tenantId)
        const targetDeviceId = decodeSegment(revokeMatch[1]!)
        const revoked = this.store.revokeDevice(device.ownerId, targetDeviceId, device.deviceId, device.tenantId)
        sendJson(res, 200, { ok: true, device: revoked })
        return
      }

      if (method === 'GET' && pathname === '/api/hub/v1/conversations/previews') {
        const { ctx } = this.authenticate(req, 'sync:read')
        const previews = this.store.listConversationPreviews(ctx)
        sendJson(res, 200, { ok: true, previews })
        return
      }

      if (method === 'POST' && pathname === '/api/hub/v1/conversations') {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const body = await readJsonBody(req)
        const idempotencyKey = headerIdempotencyKey(req, body)
        const result = this.store.createConversation(ctx, {
          conversationId: typeof body['conversationId'] === 'string' ? body['conversationId'] : undefined,
          kind: body['kind'] as CreateConversationInput['kind'],
          title: String(body['title'] ?? ''),
          participants: Array.isArray(body['participants'])
            ? (body['participants'] as CreateConversationInput['participants'])
            : [],
          parentConversationId:
            typeof body['parentConversationId'] === 'string' ? body['parentConversationId'] : undefined,
          parentMessageId:
            typeof body['parentMessageId'] === 'string' ? body['parentMessageId'] : undefined,
          idempotencyKey
        })
        sendJson(res, result.deduplicated ? 200 : 201, { ok: true, ...result })
        return
      }

      const postMsgMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/messages$/.exec(pathname)
      if (method === 'POST' && postMsgMatch) {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const conversationId = decodeSegment(postMsgMatch[1]!)
        const body = await readJsonBody(req)
        const idempotencyKey = headerIdempotencyKey(req, body)
        const result = this.store.postMessage(ctx, {
          conversationId,
          text: String(body['text'] ?? ''),
          threadId: typeof body['threadId'] === 'string' ? body['threadId'] : undefined,
          parentMessageId: typeof body['parentMessageId'] === 'string' ? body['parentMessageId'] : undefined,
          replyToMessageId: typeof body['replyToMessageId'] === 'string' ? body['replyToMessageId'] : undefined,
          visibility: body['visibility'] as MessageVisibility | undefined,
          metadata:
            body['metadata'] && typeof body['metadata'] === 'object' && !Array.isArray(body['metadata'])
              ? (body['metadata'] as Record<string, unknown>)
              : undefined,
          idempotencyKey
        })
        sendJson(res, result.deduplicated ? 200 : 201, { ok: true, ...result })
        return
      }

      const msgItemMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/messages\/([^/]+)$/.exec(pathname)
      if (msgItemMatch && method === 'PATCH') {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const conversationId = decodeSegment(msgItemMatch[1]!)
        const messageId = decodeSegment(msgItemMatch[2]!)
        const body = await readJsonBody(req)
        const idempotencyKey = headerIdempotencyKey(req, body)
        const result = this.store.editMessage(ctx, {
          conversationId,
          messageId,
          text: String(body['text'] ?? ''),
          expectedVersion: Number(body['expectedVersion']),
          idempotencyKey
        })
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      if (msgItemMatch && method === 'DELETE') {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const conversationId = decodeSegment(msgItemMatch[1]!)
        const messageId = decodeSegment(msgItemMatch[2]!)
        const body = await readJsonBody(req)
        const idempotencyKey = headerIdempotencyKey(req, body)
        const result = this.store.deleteMessage(ctx, {
          conversationId,
          messageId,
          reason: typeof body['reason'] === 'string' ? body['reason'] : undefined,
          idempotencyKey
        })
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      const attFetchMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/attachments\/([^/]+)$/.exec(pathname)
      if (method === 'GET' && attFetchMatch) {
        const { ctx } = this.authenticate(req, 'attachment:read')
        const conversationId = decodeSegment(attFetchMatch[1]!)
        const attachmentId = decodeSegment(attFetchMatch[2]!)
        const attachment = this.store.fetchAttachment(ctx, conversationId, attachmentId)
        sendJson(res, 200, { ok: true, attachment })
        return
      }

      const resourceAuthMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/(tools|attachments)\/([^/]+)\/authorize$/.exec(
        pathname
      )
      if (method === 'POST' && resourceAuthMatch) {
        const kindPlural = resourceAuthMatch[2]!
        const requiredScope: DeviceScope = kindPlural === 'tools' ? 'tool:invoke' : 'attachment:read'
        const { ctx } = this.authenticate(req, requiredScope)
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const conversationId = decodeSegment(resourceAuthMatch[1]!)
        const resourceId = decodeSegment(resourceAuthMatch[3]!)
        const body = await readJsonBody(req)
        const grant = this.store.authorizeResourceAccess(ctx, {
          conversationId,
          resourceKind: kindPlural === 'tools' ? 'tool' : 'attachment',
          resourceId,
          agentId: typeof body['agentId'] === 'string' ? body['agentId'] : undefined
        })
        sendJson(res, 200, { ok: true, authorized: true, grant })
        return
      }

      const convEventsMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/events$/.exec(pathname)
      if (method === 'GET' && convEventsMatch) {
        const { ctx } = this.authenticate(req, 'sync:read')
        const conversationId = decodeSegment(convEventsMatch[1]!)
        const afterCursor = url.searchParams.get('afterCursor') ?? undefined
        const limitParam = url.searchParams.get('limit')
        const result = this.store.pullConversationEvents(ctx, conversationId, {
          afterCursor,
          limit: limitParam !== null ? Number(limitParam) : undefined
        })
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      const snapshotMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/snapshot$/.exec(pathname)
      if (method === 'GET' && snapshotMatch) {
        const { ctx } = this.authenticate(req, 'sync:read')
        const conversationId = decodeSegment(snapshotMatch[1]!)
        const snapshot = this.store.getConversationSnapshot(ctx, conversationId)
        sendJson(res, 200, { ok: true, ...snapshot })
        return
      }

      const cursorMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/cursor$/.exec(pathname)
      if (method === 'POST' && cursorMatch) {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const conversationId = decodeSegment(cursorMatch[1]!)
        const body = await readJsonBody(req)
        const cursor = this.store.ackCursor(ctx, {
          conversationId,
          lastAckedSeq: Number(body['lastAckedSeq']),
          lastReadSeq: body['lastReadSeq'] !== undefined ? Number(body['lastReadSeq']) : undefined
        })
        sendJson(res, 200, { ok: true, cursor })
        return
      }

      if (method === 'GET' && pathname === '/api/hub/v1/events') {
        const { ctx } = this.authenticate(req, 'sync:read')
        const afterCursor = url.searchParams.get('afterCursor') ?? undefined
        const limitParam = url.searchParams.get('limit')
        const result = this.store.pullGlobalEvents(ctx, {
          afterCursor,
          limit: limitParam !== null ? Number(limitParam) : undefined
        })
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: `Unknown route: ${method} ${pathname}` })
    } catch (error) {
      if (error instanceof HubError) {
        // Uniform opaque 401 response on auth failures prevents device/token enumeration.
        if (error.status === 401 && error.code !== 'URL_TOKEN_FORBIDDEN') {
          sendJson(res, 401, {
            ok: false,
            code: 'UNAUTHORIZED',
            message: 'Authentication failed'
          })
          return
        }
        sendJson(res, error.status, {
          ok: false,
          code: error.code,
          message: error.message,
          ...(error.details ? { details: error.details } : {})
        })
        return
      }
      sendJson(res, 500, {
        ok: false,
        code: 'INTERNAL_ERROR',
        message: 'Unexpected Hub error'
      })
    }
  }
}
