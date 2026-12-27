/**
 * Standalone HTTP/HTTPS + WebSocket/WSS Hub Prototype (RHEA-614 / RHEA-632).
 *
 * Security gates enforced on every HTTP/HTTPS & WS/WSS request:
 * - Fail-closed non-loopback bind policy: strictly requires TLS 1.3 (`minVersion: 'TLSv1.3'`).
 * - Pre-auth rate limiting runs BEFORE token verification to block credential stuffing & DoS.
 * - Uniform opaque `401 UNAUTHORIZED` response on authentication failures (prevents device ID
 *   enumeration while recording exact internal reason codes in the server-side audit log).
 * - Strictly forbids URL query tokens (`?token=`, `?access_token=`, `?ticket=`, etc.) per RFC 6750 §2.3.
 * - Real foreground RFC 6455 WebSocket/WSS push route (`/api/hub/v1/ws`) authenticating via
 *   `Authorization: Bearer` header or single-use short-lived WS handshake ticket (`X-Hub-Ws-Ticket`
 *   or `Sec-WebSocket-Protocol: botark-ticket.<ticket>`), with instant `session.revoked` push +
 *   active close (`4401`/`4403`) on `device_revoked` or room-leave.
 * - Standard `/api/hub/v1/health` & `/api/hub/v1/handshake` returning canonical `HubHandshakeInfo`
 *   (`hubId`, `protocolVersion`, `minClientVersion`, `capabilities: ['workspace-contacts/1']`,
 *   `supportedTransports`, `wsPath`, `serverTimeMs`).
 * - Multi-account `shared_workspace` vs `isolated_account` collaboration, AC-8A `workspace/membership`,
 *   `workspace/contacts`, `workspace/actions`, 4-tuple `(hubId, providerId, accountId, botId)`
 *   directory/group `@`/delegation routing, and cloud vs offline desktop execution node routing.
 */
import { execFileSync } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { Duplex } from 'node:stream'
import {
  HubError,
  type AccountCollaborationModeInput,
  type BotCapabilityTag,
  type BotExecutionLocality,
  type BotOnlineStatus,
  type BotRouteTuple,
  type CreateConversationInput,
  type DeviceGrantView,
  type DeviceScope,
  type ExecutionNodeOnlineStatus,
  type HubHandshakeInfo,
  type HubPlatformId,
  type HubPushStream,
  type HubTransportCapability,
  type MessageVisibility,
  type ParticipantKind,
  type ParticipantRole,
  type RequestContext,
  type WorkspaceContactAction
} from './contract.ts'
import type { HubStore, RegisterDeviceInput } from './eventStore.ts'
import {
  assertNoUrlQueryToken,
  assertSafeBindPolicy,
  RateLimiter,
  ReplayGuard,
  type HubTlsConfig
} from './security.ts'
import {
  acceptWebSocketUpgrade,
  writeHttpUpgradeRejection,
  type Rfc6455Connection
} from './wsTransport.ts'

const MAX_BODY_BYTES = 1024 * 1024
const DEFAULT_HUB_VERSION = '0.27.0'
const DEFAULT_PROTOCOL_VERSION = 'hub-protocol/1.0'
const DEFAULT_MIN_CLIENT_VERSION = '0.27.0'
const WORKSPACE_CONTACTS_CAPABILITY = 'workspace-contacts/1'
const WS_PATH = '/api/hub/v1/ws'
export const CORS_ALLOWED_METHODS = 'GET, POST, PATCH, DELETE, OPTIONS'
export const CORS_ALLOWED_HEADERS =
  'Content-Type, Authorization, X-Hub-Timestamp, X-Hub-Nonce, Idempotency-Key, X-Client-Version, X-Hub-Ws-Ticket'

/**
 * Strict loopback + explicit allowlist Origin validator.
 * NEVER permits wildcard `*` or `null` origins.
 */
export function resolveAllowedCorsOrigin(
  rawOrigin: string | string[] | undefined,
  explicitAllowedOrigins: readonly string[] = []
): string | null {
  if (typeof rawOrigin !== 'string') return null
  const trimmed = rawOrigin.trim()
  if (!trimmed || trimmed === 'null' || trimmed === '*') return null

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.origin !== trimmed) return null
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.username || parsed.password) return null

  // 1. Explicit allowlist match (exact normalized origin, rejecting '*' entries)
  for (const candidate of explicitAllowedOrigins) {
    const clean = candidate.trim()
    if (!clean || clean === '*') continue
    try {
      const normalized = new URL(clean)
      if (normalized.origin === clean && normalized.origin === parsed.origin) {
        return parsed.origin
      }
    } catch {
      /* ignore malformed allowlist entry */
    }
  }

  // 2. Strict loopback origin allowlist (127.0.0.1 / localhost / [::1])
  const host = parsed.hostname.toLowerCase()
  if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') {
    return parsed.origin
  }

  return null
}

export interface StandaloneHubServerOptions {
  store: HubStore
  bootstrapToken: string
  hubId?: string
  hubVersion?: string
  buildCommit?: string
  updatedAt?: string
  protocolVersion?: string
  supportedProtocolVersions?: readonly string[]
  minClientVersion?: string
  recommendedClientVersion?: string
  readOnlyDegradedSupported?: boolean
  capabilities?: readonly string[]
  host?: string
  port?: number
  tls?: HubTlsConfig
  /** Optional explicit CORS / WS Origin allowlist in addition to strict loopback origins. Never accepts `*`. */
  allowedOrigins?: readonly string[]
  requireReplayHeaders?: boolean
  now?: () => number
  rateLimit?: { maxRequests: number; windowMs: number }
  /** Pre-auth IP/client rate limit evaluated BEFORE credential verification. */
  preAuthRateLimit?: { maxRequests: number; windowMs: number }
}

interface ActiveWsClient {
  readonly wsId: string
  readonly conn: Rfc6455Connection
  readonly device: DeviceGrantView
  readonly ctx: RequestContext
  readonly streams: Map<string, HubPushStream>
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function parseSemverTuple(raw: string): [number, number, number] | null {
  const parts = raw.trim().split('.')
  if (parts.length !== 3) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,3})$/.test(part)) return null
    nums.push(Number(part))
  }
  return [nums[0]!, nums[1]!, nums[2]!]
}

function compareSemver(a: string, b: string): number | null {
  const pa = parseSemverTuple(a)
  const pb = parseSemverTuple(b)
  if (!pa || !pb) return null
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! - pb[i]!
  }
  return 0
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
  if (typeof body['requestId'] === 'string' && body['requestId'].trim()) {
    return body['requestId'].trim()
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

function resolveTsHubBuildCommit(explicit?: string): string {
  const fromOpt = (explicit ?? '').trim()
  if (fromOpt) return fromOpt
  const fromEnv = (process.env.BOTARK_BUILD_COMMIT ?? '').trim()
  if (fromEnv) return fromEnv
  try {
    const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    if (sha) return sha
  } catch {
    /* ignore if outside git repo */
  }
  return 'dev'
}

export class StandaloneHubServer {
  readonly hubId: string
  private readonly store: HubStore
  private readonly bootstrapToken: string
  private readonly hubVersion: string
  private readonly buildCommit: string
  private readonly updatedAt: string
  private readonly protocolVersion: string
  private readonly supportedProtocolVersions: readonly string[]
  private readonly minClientVersion: string
  private readonly recommendedClientVersion: string | undefined
  private readonly readOnlyDegradedSupported: boolean
  private readonly capabilities: readonly string[]
  private readonly host: string
  private readonly requestedPort: number
  private readonly tls: HubTlsConfig | undefined
  private readonly allowedOrigins: readonly string[]
  private readonly requireReplayHeaders: boolean
  private readonly now: () => number
  private readonly replayGuard: ReplayGuard
  private readonly preAuthLimiter: RateLimiter
  private readonly rateLimiter: RateLimiter
  private readonly wsClients = new Set<ActiveWsClient>()
  private wsSeq = 0
  private unsubscribeRevocation: (() => void) | null = null
  private unsubscribeWorkspaceEvents: (() => void) | null = null
  private server: HttpServer | HttpsServer | null = null
  private listeningPort: number | null = null

  constructor(options: StandaloneHubServerOptions) {
    const host = options.host ?? '127.0.0.1'
    assertSafeBindPolicy(host, options.tls)
    this.store = options.store
    this.hubId = options.hubId?.trim() || options.store.hubId
    this.bootstrapToken = options.bootstrapToken
    this.hubVersion = options.hubVersion ?? DEFAULT_HUB_VERSION
    this.buildCommit = resolveTsHubBuildCommit(options.buildCommit)
    this.updatedAt =
      options.updatedAt?.trim() ||
      (process.env.BOTARK_BUILT_AT ?? '').trim() ||
      new Date(options.now ? options.now() : Date.now()).toISOString()
    this.protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION
    this.supportedProtocolVersions = options.supportedProtocolVersions ?? [this.protocolVersion]
    this.minClientVersion = options.minClientVersion ?? DEFAULT_MIN_CLIENT_VERSION
    this.recommendedClientVersion = options.recommendedClientVersion ?? this.hubVersion
    this.readOnlyDegradedSupported = options.readOnlyDegradedSupported ?? true
    this.capabilities = options.capabilities ?? [WORKSPACE_CONTACTS_CAPABILITY]
    this.host = host
    this.requestedPort = options.port ?? 0
    this.tls = options.tls
    this.allowedOrigins = (options.allowedOrigins ?? []).filter(
      (entry) => typeof entry === 'string' && entry.trim() !== '' && entry.trim() !== '*'
    )
    this.requireReplayHeaders = options.requireReplayHeaders ?? true
    this.now = options.now ?? Date.now
    this.replayGuard = new ReplayGuard({ now: this.now })
    this.preAuthLimiter = new RateLimiter({
      maxRequests: options.preAuthRateLimit?.maxRequests ?? 240,
      windowMs: options.preAuthRateLimit?.windowMs ?? 60_000,
      now: this.now
    })
    this.rateLimiter = new RateLimiter({
      maxRequests: options.rateLimit?.maxRequests ?? 120,
      windowMs: options.rateLimit?.windowMs ?? 60_000,
      now: this.now
    })
  }

  get baseUrl(): string {
    if (this.listeningPort === null) {
      throw new Error('StandaloneHubServer is not listening')
    }
    const scheme = this.tls ? 'https' : 'http'
    return `${scheme}://${this.host}:${this.listeningPort}`
  }

  get wsUrl(): string {
    if (this.listeningPort === null) {
      throw new Error('StandaloneHubServer is not listening')
    }
    const scheme = this.tls ? 'wss' : 'ws'
    return `${scheme}://${this.host}:${this.listeningPort}${WS_PATH}`
  }

  get activeWsConnectionCount(): number {
    return this.wsClients.size
  }

  getHandshakeInfo(): HubHandshakeInfo {
    const transports: HubTransportCapability[] = this.tls
      ? ['https', 'wss', 'bearer_header_auth', 'ws_ticket_auth']
      : ['http', 'ws', 'bearer_header_auth', 'ws_ticket_auth']
    return {
      hubId: this.hubId,
      hubVersion: this.hubVersion,
      protocolVersion: this.protocolVersion,
      supportedProtocolVersions: [...this.supportedProtocolVersions],
      minClientVersion: this.minClientVersion,
      ...(this.recommendedClientVersion
        ? { recommendedClientVersion: this.recommendedClientVersion }
        : {}),
      readOnlyDegradedSupported: this.readOnlyDegradedSupported,
      capabilities: [...this.capabilities],
      supportedTransports: transports,
      wsPath: WS_PATH,
      serverTimeMs: this.now()
    }
  }

  start(): Promise<{ host: string; port: number; baseUrl: string; wsUrl: string }> {
    if (this.server && this.listeningPort !== null) {
      return Promise.resolve({
        host: this.host,
        port: this.listeningPort,
        baseUrl: this.baseUrl,
        wsUrl: this.wsUrl
      })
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

      server.on('upgrade', (req, socket, head) => {
        this.handleUpgrade(req, socket, head)
      })

      this.unsubscribeRevocation = this.store.onDeviceRevoked((info) => {
        this.disconnectRevokedDeviceWs(info.tenantId, info.deviceId, info.reason, info.occurredAtMs)
      })
      this.unsubscribeWorkspaceEvents = this.store.onWorkspaceEvent((ev) => {
        for (const client of [...this.wsClients]) {
          if (client.ctx.tenantId !== ev.tenantId) continue
          const clientAccount = client.ctx.accountId?.trim() || client.ctx.actorId
          if (ev.allowedActorIds) {
            if (!ev.allowedActorIds.has(client.ctx.actorId)) continue
          } else if (
            clientAccount !== ev.accountId &&
            !this.store.canAccountsCollaboratePublic(ev.tenantId, clientAccount, ev.accountId)
          ) {
            continue
          }
          try {
            client.conn.sendJson({
              type: 'event',
              conversationId: ev.conversationId,
              opaqueCursor: '',
              event: ev.event
            })
          } catch {
            /* ignore closed socket during broadcast */
          }
        }
      })

      server.once('error', reject)
      server.listen(this.requestedPort, this.host, () => {
        const addr = server.address()
        const port = typeof addr === 'object' && addr ? addr.port : this.requestedPort
        this.server = server
        this.listeningPort = port
        resolve({ host: this.host, port, baseUrl: this.baseUrl, wsUrl: this.wsUrl })
      })
    })
  }

  stop(): Promise<void> {
    if (this.unsubscribeRevocation) {
      this.unsubscribeRevocation()
      this.unsubscribeRevocation = null
    }
    if (this.unsubscribeWorkspaceEvents) {
      this.unsubscribeWorkspaceEvents()
      this.unsubscribeWorkspaceEvents = null
    }
    for (const client of [...this.wsClients]) {
      for (const stream of client.streams.values()) {
        stream.close('CLIENT_CLOSED')
      }
      client.streams.clear()
      client.conn.close(1001, 'server_shutdown')
      this.wsClients.delete(client)
    }
    const server = this.server
    this.server = null
    this.listeningPort = null
    if (!server) return Promise.resolve()
    return new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }

  private disconnectRevokedDeviceWs(
    tenantId: string,
    deviceId: string,
    reason: 'device_revoked' | 'token_expired',
    occurredAtMs: number
  ): void {
    for (const client of [...this.wsClients]) {
      if (client.device.tenantId !== tenantId || client.device.deviceId !== deviceId) continue
      client.conn.sendJson({
        type: 'session.revoked',
        reason,
        code: reason,
        deviceId,
        occurredAtMs,
        terminateStreams: true
      })
      for (const stream of client.streams.values()) {
        stream.close(reason === 'device_revoked' ? 'DEVICE_REVOKED' : 'TOKEN_EXPIRED')
      }
      client.streams.clear()
      client.conn.close(4401, reason)
      this.wsClients.delete(client)
      this.store.recordAudit({
        action: 'ws.revoked_disconnect',
        outcome: 'allow',
        tenantId,
        actorId: client.device.ownerId,
        deviceId,
        resourceKind: 'stream',
        resourceId: client.wsId,
        reasonCode: reason === 'device_revoked' ? 'DEVICE_REVOKED' : 'TOKEN_EXPIRED'
      })
    }
  }

  private authenticateWsUpgrade(
    req: IncomingMessage
  ): { device: DeviceGrantView; ctx: RequestContext; selectedProtocol?: string } {
    const authHeader = req.headers['authorization']
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim()
      const device = this.store.authenticateDeviceToken(token, 'sync:read')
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

    const ticketHeader = req.headers['x-hub-ws-ticket']
    if (typeof ticketHeader === 'string' && ticketHeader.trim()) {
      const device = this.store.consumeWsTicket(ticketHeader.trim(), 'sync:read')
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

    const protoHeader = req.headers['sec-websocket-protocol']
    if (typeof protoHeader === 'string' && protoHeader.trim()) {
      const protos = protoHeader.split(',').map((p) => p.trim()).filter(Boolean)
      const ticketProto = protos.find((p) => p.startsWith('botark-ticket.'))
      if (ticketProto) {
        const rawTicket = ticketProto.slice('botark-ticket.'.length).trim()
        const device = this.store.consumeWsTicket(rawTicket, 'sync:read')
        this.enforceRateLimit(`dev:${device.deviceId}`, device.ownerId, device.deviceId, device.tenantId)
        const selectedProtocol = protos.includes('botark-hub-v1') ? 'botark-hub-v1' : undefined
        return {
          device,
          ctx: {
            tenantId: device.tenantId,
            accountId: device.accountId,
            actorId: device.ownerId,
            deviceId: device.deviceId
          },
          ...(selectedProtocol ? { selectedProtocol } : {})
        }
      }
    }

    throw new HubError('UNAUTHORIZED', 'Authentication failed', 401)
  }

  private subscribeWsToConversation(
    client: ActiveWsClient,
    conversationId: string,
    afterCursor?: string
  ): void {
    const existing = client.streams.get(conversationId)
    if (existing) {
      existing.close('CLIENT_CLOSED')
      client.streams.delete(conversationId)
    }

    const pulled = this.store.pullConversationEvents(client.ctx, conversationId, {
      ...(afterCursor ? { afterCursor } : {}),
      limit: 200
    })

    for (const ev of pulled.events) {
      client.conn.sendJson({
        type: 'event',
        kind: ev.type === 'message.edited' || ev.type === 'message.deleted' ? 'patch' : 'event',
        hubId: this.hubId,
        conversationId,
        opaqueCursor: pulled.opaqueCursor,
        event: ev
      })
    }

    const stream = this.store.openStream(client.ctx, conversationId, {
      onFrame: (frame) => {
        client.conn.sendJson({
          type: 'event',
          kind: frame.kind,
          hubId: this.hubId,
          conversationId: frame.conversationId,
          opaqueCursor: frame.opaqueCursor,
          event: frame.event
        })
      },
      onClose: (reason) => {
        client.streams.delete(conversationId)
        if (reason === 'MEMBERSHIP_REVOKED' && !client.conn.closed) {
          client.conn.sendJson({
            type: 'session.revoked',
            reason: 'membership_revoked',
            code: 'room_membership_revoked',
            deviceId: client.device.deviceId,
            conversationId,
            occurredAtMs: this.now(),
            terminateStreams: true
          })
          client.conn.close(4403, 'membership_revoked')
          this.wsClients.delete(client)
        }
      }
    })
    client.streams.set(conversationId, stream)
    client.conn.sendJson({
      type: 'subscribed',
      hubId: this.hubId,
      conversationId,
      opaqueCursor: pulled.opaqueCursor,
      requiresSnapshot: pulled.requiresSnapshot,
      replayedCount: pulled.events.length
    })
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    try {
      this.enforcePreAuthRateLimit(req)
      const rawOrigin = req.headers['origin']
      if (rawOrigin !== undefined) {
        const allowedOrigin = resolveAllowedCorsOrigin(rawOrigin, this.allowedOrigins)
        if (!allowedOrigin) {
          writeHttpUpgradeRejection(socket, 403, 'Forbidden', {
            ok: false,
            code: 'FORBIDDEN',
            message: 'WebSocket Origin not allowed by Hub CORS policy'
          })
          return
        }
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      assertNoUrlQueryToken(url.searchParams)

      if (url.pathname !== WS_PATH) {
        writeHttpUpgradeRejection(socket, 404, 'Not Found', {
          ok: false,
          code: 'NOT_FOUND',
          message: `Unknown WebSocket route: ${url.pathname}`
        })
        return
      }

      const { device, ctx, selectedProtocol } = this.authenticateWsUpgrade(req)
      const initialConvId = url.searchParams.get('conversationId')?.trim() || undefined
      const initialAfterCursor = url.searchParams.get('afterCursor')?.trim() || undefined

      const wsId = `ws_${++this.wsSeq}`
      let activeClient!: ActiveWsClient

      const conn = acceptWebSocketUpgrade(
        req,
        socket,
        head,
        { ...(selectedProtocol ? { selectedProtocol } : {}) },
        {
          onText: (rawText) => {
            try {
              const msg = JSON.parse(rawText) as Record<string, unknown>
              const type = typeof msg['type'] === 'string' ? msg['type'] : ''
              if (type === 'ping') {
                conn.sendJson({ type: 'pong', hubId: this.hubId, serverTimeMs: this.now() })
                return
              }
              if (type === 'subscribe') {
                const convId = typeof msg['conversationId'] === 'string' ? msg['conversationId'].trim() : ''
                const afterCursor =
                  typeof msg['afterCursor'] === 'string' ? msg['afterCursor'].trim() : undefined
                if (!convId) {
                  conn.sendJson({ type: 'error', code: 'INVALID_INPUT', message: 'conversationId is required' })
                  return
                }
                this.subscribeWsToConversation(activeClient, convId, afterCursor)
                return
              }
              if (type === 'message.send') {
                if (!device.scopes.includes('sync:write')) {
                  conn.sendJson({ type: 'error', code: 'FORBIDDEN', message: 'Insufficient device scope' })
                  return
                }
                const convId = typeof msg['conversationId'] === 'string' ? msg['conversationId'].trim() : ''
                const text = typeof msg['text'] === 'string' ? msg['text'] : ''
                const idempotencyKey =
                  typeof msg['idempotencyKey'] === 'string' ? msg['idempotencyKey'].trim() : undefined
                const replyToMessageId =
                  typeof msg['replyToMessageId'] === 'string' ? msg['replyToMessageId'].trim() : undefined
                const mentions = Array.isArray(msg['mentions'])
                  ? (msg['mentions'] as BotRouteTuple[])
                  : undefined
                const result = this.store.postMessage(ctx, {
                  conversationId: convId,
                  text,
                  ...(replyToMessageId ? { replyToMessageId } : {}),
                  ...(mentions ? { mentions } : {}),
                  ...(idempotencyKey ? { idempotencyKey } : {})
                })
                conn.sendJson({
                  type: 'ack',
                  idempotencyKey,
                  conversationId: convId,
                  messageId: result.data.messageId,
                  seq: result.data.seq,
                  deduplicated: result.deduplicated,
                  ...(result.routingReceipts ? { routingReceipts: result.routingReceipts } : {})
                })
                return
              }
              conn.sendJson({ type: 'error', code: 'INVALID_INPUT', message: `Unsupported WS message type: ${type}` })
            } catch (error) {
              if (error instanceof HubError) {
                if (error.code === 'DEVICE_REVOKED' || error.code === 'TOKEN_EXPIRED') {
                  const reason = error.code === 'DEVICE_REVOKED' ? 'device_revoked' : 'token_expired'
                  conn.sendJson({
                    type: 'session.revoked',
                    reason,
                    code: reason,
                    deviceId: device.deviceId,
                    occurredAtMs: this.now(),
                    terminateStreams: true
                  })
                  conn.close(4401, reason)
                  this.wsClients.delete(activeClient)
                  return
                }
                conn.sendJson({
                  type: 'error',
                  code: error.code,
                  message: error.message,
                  ...(error.details ? { details: error.details } : {})
                })
                return
              }
              conn.sendJson({ type: 'error', code: 'INVALID_INPUT', message: 'Malformed WebSocket JSON frame' })
            }
          },
          onClose: () => {
            for (const stream of activeClient.streams.values()) {
              stream.close('CLIENT_CLOSED')
            }
            activeClient.streams.clear()
            this.wsClients.delete(activeClient)
          }
        }
      )

      activeClient = {
        wsId,
        conn,
        device,
        ctx,
        streams: new Map()
      }
      this.wsClients.add(activeClient)

      this.store.recordAudit({
        action: 'ws.connected',
        outcome: 'allow',
        tenantId: device.tenantId,
        actorId: device.ownerId,
        deviceId: device.deviceId,
        resourceKind: 'stream',
        resourceId: wsId,
        reasonCode: 'OK'
      })

      conn.sendJson({
        type: 'ws.ready',
        hubId: this.hubId,
        protocolVersion: this.protocolVersion,
        minClientVersion: this.minClientVersion,
        capabilities: [...this.capabilities],
        deviceId: device.deviceId,
        accountId: device.accountId,
        serverTimeMs: this.now()
      })

      if (initialConvId) {
        try {
          this.subscribeWsToConversation(activeClient, initialConvId, initialAfterCursor)
        } catch (error) {
          if (error instanceof HubError) {
            conn.sendJson({ type: 'error', code: error.code, message: error.message })
            if (error.status === 403 || error.status === 401) {
              conn.close(error.status === 403 ? 4403 : 4401, error.code.toLowerCase())
              this.wsClients.delete(activeClient)
            }
          }
        }
      }
    } catch (error) {
      if (error instanceof HubError) {
        if (error.status === 401 && error.code !== 'URL_TOKEN_FORBIDDEN') {
          writeHttpUpgradeRejection(socket, 401, 'Unauthorized', {
            ok: false,
            code: 'UNAUTHORIZED',
            message: 'Authentication failed'
          })
          return
        }
        const statusText = error.status === 429 ? 'Too Many Requests' : error.status === 403 ? 'Forbidden' : 'Unauthorized'
        writeHttpUpgradeRejection(socket, error.status, statusText, {
          ok: false,
          code: error.code,
          message: error.message
        })
        return
      }
      writeHttpUpgradeRejection(socket, 500, 'Internal Server Error', {
        ok: false,
        code: 'INTERNAL_ERROR',
        message: 'Unexpected WebSocket upgrade error'
      })
    }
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

  getHealthPayload(clientVersion?: string): Record<string, unknown> {
    const handshake = this.getHandshakeInfo()
    let compatibility: Record<string, unknown> | undefined
    if (clientVersion) {
      const cmp = compareSemver(clientVersion, this.minClientVersion)
      if (cmp === null) {
        compatibility = {
          compatible: false,
          upgradeRequired: true,
          mode: 'upgrade_required_blocked',
          reasonCode: 'invalid_client_version',
          clientVersion,
          minClientVersion: this.minClientVersion,
          preserveLocalData: true,
          preserveOfflineOutbox: true
        }
      } else if (cmp < 0) {
        compatibility = {
          compatible: false,
          upgradeRequired: true,
          mode: this.readOnlyDegradedSupported ? 'read_only_degraded' : 'upgrade_required_blocked',
          reasonCode: 'client_version_below_hub_minimum',
          clientVersion,
          minClientVersion: this.minClientVersion,
          preserveLocalData: true,
          preserveOfflineOutbox: true
        }
      } else {
        compatibility = {
          compatible: true,
          upgradeRequired: false,
          mode: 'full',
          reasonCode: 'ok',
          clientVersion,
          minClientVersion: this.minClientVersion,
          preserveLocalData: true,
          preserveOfflineOutbox: true
        }
      }
    }

    return {
      ok: true,
      runtime: 'ts',
      buildCommit: this.buildCommit,
      updatedAt: this.updatedAt,
      protocol: 'hub-prototype-v1',
      ...handshake,
      handshake,
      ...(compatibility ? { compatibility } : {}),
      tlsEnabled: Boolean(this.tls),
      replayProtection: this.requireReplayHeaders,
      stats: {
        ...this.store.getStats(),
        activeWsConnections: this.wsClients.size
      }
    }
  }

  private buildHealthPayload(req: IncomingMessage, url: URL): Record<string, unknown> {
    const clientVersion =
      url.searchParams.get('clientVersion')?.trim() ||
      (typeof req.headers['x-client-version'] === 'string'
        ? req.headers['x-client-version'].trim()
        : undefined)
    return this.getHealthPayload(clientVersion)
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = (req.method ?? 'GET').toUpperCase()
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = url.pathname

      // 0. Strict loopback / explicit allowlist CORS header binding (never `*`).
      const rawOrigin = req.headers['origin']
      const allowedOrigin = resolveAllowedCorsOrigin(rawOrigin, this.allowedOrigins)
      if (allowedOrigin) {
        res.setHeader('Access-Control-Allow-Origin', allowedOrigin)
        res.setHeader('Vary', 'Origin')
      }

      // 1. Pre-auth rate limiting BEFORE any authentication or JSON parsing!
      this.enforcePreAuthRateLimit(req)

      // 2. Forbid URL query tokens on every endpoint (RFC 6750 §2.3).
      assertNoUrlQueryToken(url.searchParams)

      // 3. CORS Preflight (`OPTIONS`) handled strictly against loopback/explicit allowlist.
      if (method === 'OPTIONS') {
        if (!allowedOrigin) {
          sendJson(res, 403, {
            ok: false,
            code: 'FORBIDDEN',
            message: 'Origin not allowed by Hub CORS policy'
          })
          return
        }
        res.writeHead(204, {
          'Access-Control-Allow-Origin': allowedOrigin,
          Vary: 'Origin',
          'Access-Control-Allow-Methods': CORS_ALLOWED_METHODS,
          'Access-Control-Allow-Headers': CORS_ALLOWED_HEADERS,
          'Access-Control-Max-Age': '600',
          'Cache-Control': 'no-store'
        })
        res.end()
        return
      }

      if (
        method === 'GET' &&
        (pathname === '/api/hub/v1/health' || pathname === '/api/hub/v1/handshake')
      ) {
        sendJson(res, 200, this.buildHealthPayload(req, url))
        return
      }

      if (method === 'POST' && pathname === '/api/hub/v1/ws/tickets') {
        const { ctx } = this.authenticate(req, 'sync:read')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const body = await readJsonBody(req)
        const ttlMs = typeof body['ttlMs'] === 'number' ? body['ttlMs'] : undefined
        const ticket = this.store.issueWsTicket(ctx, ttlMs)
        sendJson(res, 201, { ok: true, ...ticket })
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
        const refreshed = this.store.refreshDeviceSession(String(body['refreshToken'] ?? ''), {
          deviceId: typeof body['deviceId'] === 'string' ? body['deviceId'] : undefined,
          publicKeyFingerprint:
            typeof body['publicKeyFingerprint'] === 'string' ? body['publicKeyFingerprint'] : undefined
        })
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

      // ---------------------------------------------------------------------
      // Multi-Account Collaboration Policy & AC-8A Workspace Contacts/Actions
      // ---------------------------------------------------------------------

      if (method === 'GET' && pathname === '/api/hub/v1/accounts/policy') {
        const { ctx } = this.authenticate(req, 'sync:read')
        const policy = this.store.getAccountCollaborationPolicy(ctx)
        sendJson(res, 200, { ok: true, policy })
        return
      }

      if (method === 'POST' && pathname === '/api/hub/v1/accounts/policy') {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const body = await readJsonBody(req)
        const idempotencyKey = headerIdempotencyKey(req, body)
        const result = this.store.setAccountCollaborationPolicy(ctx, {
          accountId: typeof body['accountId'] === 'string' ? body['accountId'] : undefined,
          accountAlias: typeof body['accountAlias'] === 'string' ? body['accountAlias'] : undefined,
          providerId: typeof body['providerId'] === 'string' ? (body['providerId'] as HubPlatformId) : undefined,
          collaborationMode: body['collaborationMode'] as AccountCollaborationModeInput | undefined,
          workspaceMode: body['workspaceMode'] as AccountCollaborationModeInput | undefined,
          workspaceId:
            typeof body['workspaceId'] === 'string' || body['workspaceId'] === null
              ? (body['workspaceId'] as string | null)
              : undefined,
          revision: typeof body['revision'] === 'string' ? body['revision'] : undefined,
          denied: Array.isArray(body['denied']) ? (body['denied'] as WorkspaceContactAction[]) : undefined,
          idempotencyKey
        })
        sendJson(res, 200, {
          ok: true,
          accountId: result.policy.accountId,
          workspaceMode: result.policy.workspaceMode,
          ...(result.policy.workspaceId ? { workspaceId: result.policy.workspaceId } : {}),
          revision: result.policy.revision,
          denied: result.policy.denied,
          ...result
        })
        return
      }

      const acctCollabMatch = /^\/api\/hub\/v1\/accounts\/([^/]+)\/collaboration$/.exec(pathname)
      if ((method === 'PATCH' || method === 'POST') && acctCollabMatch) {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const targetAccountId = decodeSegment(acctCollabMatch[1]!)
        const body = await readJsonBody(req)
        const idempotencyKey = headerIdempotencyKey(req, body)
        const result = this.store.setAccountCollaborationPolicy(ctx, {
          accountId: targetAccountId,
          accountAlias: typeof body['accountAlias'] === 'string' ? body['accountAlias'] : undefined,
          providerId: typeof body['providerId'] === 'string' ? (body['providerId'] as HubPlatformId) : undefined,
          collaborationMode: body['collaborationMode'] as AccountCollaborationModeInput | undefined,
          workspaceMode: body['workspaceMode'] as AccountCollaborationModeInput | undefined,
          workspaceId:
            typeof body['workspaceId'] === 'string' || body['workspaceId'] === null
              ? (body['workspaceId'] as string | null)
              : undefined,
          revision: typeof body['revision'] === 'string' ? body['revision'] : undefined,
          denied: Array.isArray(body['denied']) ? (body['denied'] as WorkspaceContactAction[]) : undefined,
          idempotencyKey
        })
        sendJson(res, 200, {
          ok: true,
          accountId: result.policy.accountId,
          workspaceMode: result.policy.workspaceMode,
          ...(result.policy.workspaceId ? { workspaceId: result.policy.workspaceId } : {}),
          revision: result.policy.revision,
          denied: result.policy.denied,
          ...result
        })
        return
      }

      if (method === 'POST' && pathname === '/api/hub/v1/workspace/membership') {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const body = await readJsonBody(req)
        const idempotencyKey = headerIdempotencyKey(req, body)
        const result = this.store.setAccountCollaborationPolicy(ctx, {
          accountAlias: typeof body['accountAlias'] === 'string' ? body['accountAlias'] : undefined,
          providerId: typeof body['providerId'] === 'string' ? (body['providerId'] as HubPlatformId) : undefined,
          workspaceMode: body['workspaceMode'] as AccountCollaborationModeInput | undefined,
          collaborationMode: body['collaborationMode'] as AccountCollaborationModeInput | undefined,
          workspaceId:
            typeof body['workspaceId'] === 'string' || body['workspaceId'] === null
              ? (body['workspaceId'] as string | null)
              : undefined,
          revision: typeof body['revision'] === 'string' ? body['revision'] : undefined,
          denied: Array.isArray(body['denied']) ? (body['denied'] as WorkspaceContactAction[]) : undefined,
          idempotencyKey
        })
        sendJson(res, 200, {
          ok: true,
          accountId: result.policy.accountId,
          workspaceMode: result.policy.workspaceMode,
          ...(result.policy.workspaceId ? { workspaceId: result.policy.workspaceId } : {}),
          revision: result.policy.revision,
          denied: result.policy.denied,
          policy: result.policy,
          impact: result.impact,
          deduplicated: result.deduplicated
        })
        return
      }

      if (method === 'GET' && pathname === '/api/hub/v1/workspace/contacts') {
        const { ctx } = this.authenticate(req, 'sync:read')
        const grants = this.store.listWorkspaceContactGrants(ctx)
        sendJson(res, 200, { ok: true, grants })
        return
      }

      if (method === 'POST' && pathname === '/api/hub/v1/workspace/actions') {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const body = await readJsonBody(req)
        const requestId = headerIdempotencyKey(req, body) ?? ''
        const result = this.store.executeWorkspaceAction(ctx, {
          requestId,
          workspaceId: String(body['workspaceId'] ?? ''),
          grantId: String(body['grantId'] ?? ''),
          source: body['source'] as BotRouteTuple,
          target: body['target'] as BotRouteTuple,
          action: body['action'] as WorkspaceContactAction,
          request: typeof body['request'] === 'string' ? body['request'] : undefined,
          conversationId: typeof body['conversationId'] === 'string' ? body['conversationId'] : undefined
        })
        sendJson(res, result.deduplicated ? 200 : 201, { ok: true, ...result })
        return
      }

      // ---------------------------------------------------------------------
      // 4-Tuple Bot Directory, Execution Nodes & Delegations
      // ---------------------------------------------------------------------

      if (method === 'POST' && pathname === '/api/hub/v1/directory/bots') {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const body = await readJsonBody(req)
        const bot = this.store.registerBot(ctx, {
          providerId: body['providerId'] as HubPlatformId,
          botId: String(body['botId'] ?? ''),
          displayName: String(body['displayName'] ?? ''),
          locality: body['locality'] as BotExecutionLocality | undefined,
          executionNodeId:
            typeof body['executionNodeId'] === 'string' ? body['executionNodeId'] : undefined,
          onlineStatus: body['onlineStatus'] as BotOnlineStatus | undefined,
          capabilities: Array.isArray(body['capabilities'])
            ? (body['capabilities'] as BotCapabilityTag[])
            : undefined,
          acceptsDelegation:
            typeof body['acceptsDelegation'] === 'boolean' ? body['acceptsDelegation'] : undefined,
          enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : undefined
        })
        sendJson(res, 201, { ok: true, bot })
        return
      }

      if (method === 'GET' && pathname === '/api/hub/v1/directory/bots') {
        const { ctx } = this.authenticate(req, 'sync:read')
        const providerId = url.searchParams.get('providerId')?.trim() as HubPlatformId | undefined
        const displayName = url.searchParams.get('displayName')?.trim() || undefined
        const bots = this.store.listVisibleBots(ctx, {
          ...(providerId ? { providerId } : {}),
          ...(displayName ? { displayName } : {})
        })
        sendJson(res, 200, { ok: true, bots })
        return
      }

      if (method === 'POST' && pathname === '/api/hub/v1/nodes/status') {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const body = await readJsonBody(req)
        const node = this.store.reportExecutionNodeStatus(ctx, {
          nodeId: String(body['nodeId'] ?? ''),
          displayName: String(body['displayName'] ?? ''),
          platform: (body['platform'] as 'mac' | 'windows' | 'linux') ?? 'mac',
          status: body['status'] as ExecutionNodeOnlineStatus,
          exposedBotKeys: Array.isArray(body['exposedBotKeys'])
            ? (body['exposedBotKeys'] as string[])
            : undefined,
          offlineReason: typeof body['offlineReason'] === 'string' ? body['offlineReason'] : undefined
        })
        sendJson(res, 200, { ok: true, node })
        return
      }

      if (method === 'GET' && pathname === '/api/hub/v1/nodes/status') {
        const { ctx } = this.authenticate(req, 'sync:read')
        const nodes = this.store.listExecutionNodes(ctx)
        sendJson(res, 200, { ok: true, nodes })
        return
      }

      if (method === 'POST' && pathname === '/api/hub/v1/delegations') {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const body = await readJsonBody(req)
        const idempotencyKey = headerIdempotencyKey(req, body)
        const result = this.store.createDelegation(ctx, {
          sourceConversationId: String(body['sourceConversationId'] ?? ''),
          targetRoute: body['targetRoute'] as BotRouteTuple,
          callerRoute: body['callerRoute'] as BotRouteTuple | undefined,
          instruction: String(body['instruction'] ?? ''),
          idempotencyKey
        })
        sendJson(res, result.deduplicated ? 200 : 201, { ok: true, ...result })
        return
      }

      if (method === 'GET' && pathname === '/api/hub/v1/delegations') {
        const { ctx } = this.authenticate(req, 'sync:read')
        const delegations = this.store.listDelegations(ctx)
        sendJson(res, 200, { ok: true, delegations })
        return
      }

      // ---------------------------------------------------------------------
      // Conversations, Participants, Messages, Dispatch, Snapshots & Cursors
      // ---------------------------------------------------------------------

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
          groupMode:
            body['groupMode'] === 'auto' || body['groupMode'] === 'manual'
              ? body['groupMode']
              : undefined,
          maxTurns: typeof body['maxTurns'] === 'number' ? body['maxTurns'] : undefined,
          idempotencyKey
        })
        sendJson(res, result.deduplicated ? 200 : 201, { ok: true, ...result })
        return
      }

      const convItemMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)$/.exec(pathname)
      if (convItemMatch && method === 'PATCH') {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const conversationId = decodeSegment(convItemMatch[1]!)
        const body = await readJsonBody(req)
        const idempotencyKey = headerIdempotencyKey(req, body)
        const updated = this.store.updateConversation(ctx, conversationId, {
          title: typeof body['title'] === 'string' ? body['title'] : undefined,
          pinned: typeof body['pinned'] === 'boolean' ? body['pinned'] : undefined,
          idempotencyKey
        })
        sendJson(res, 200, { ok: true, data: updated })
        return
      }

      const addParticipantMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/participants$/.exec(pathname)
      if (method === 'POST' && addParticipantMatch) {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const conversationId = decodeSegment(addParticipantMatch[1]!)
        const body = await readJsonBody(req)
        const result = this.store.addParticipant(ctx, conversationId, {
          participantId: String(body['participantId'] ?? ''),
          kind: (body['kind'] as ParticipantKind) ?? 'bot',
          role: (body['role'] as ParticipantRole) ?? 'bot',
          displayName: String(body['displayName'] ?? ''),
          platformId: typeof body['platformId'] === 'string' ? body['platformId'] : undefined,
          accountId: typeof body['accountId'] === 'string' ? body['accountId'] : undefined,
          accountAlias: typeof body['accountAlias'] === 'string' ? body['accountAlias'] : undefined,
          route: body['route'] as BotRouteTuple | undefined
        })
        sendJson(res, 201, { ok: true, ...result })
        return
      }

      const removeParticipantMatch =
        /^\/api\/hub\/v1\/conversations\/([^/]+)\/participants\/([^/]+)$/.exec(pathname)
      if (method === 'DELETE' && removeParticipantMatch) {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const conversationId = decodeSegment(removeParticipantMatch[1]!)
        const participantId = decodeSegment(removeParticipantMatch[2]!)
        const result = this.store.removeParticipant(ctx, conversationId, participantId)
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      const dispatchMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/dispatch$/.exec(pathname)
      if (method === 'POST' && dispatchMatch) {
        const { ctx } = this.authenticate(req, 'sync:write')
        this.enforceReplayProtection(req, `dev:${ctx.deviceId}`, ctx.actorId, ctx.deviceId, ctx.tenantId)
        const conversationId = decodeSegment(dispatchMatch[1]!)
        const body = await readJsonBody(req)
        const result = this.store.dispatchToBots(ctx, {
          conversationId,
          targetRoutes: Array.isArray(body['targetRoutes'])
            ? (body['targetRoutes'] as BotRouteTuple[])
            : [],
          text: typeof body['text'] === 'string' ? body['text'] : undefined,
          failOnAllOffline:
            typeof body['failOnAllOffline'] === 'boolean' ? body['failOnAllOffline'] : undefined
        })
        sendJson(res, 200, { ok: true, ...result })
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
          mentions: Array.isArray(body['mentions']) ? (body['mentions'] as BotRouteTuple[]) : undefined,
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
