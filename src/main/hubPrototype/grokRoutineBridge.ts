/**
 * Grok Official Routine Triggers Webhook POST + Official MCP Callback Bridge (RHEA-669).
 *
 * Official protocol alignment:
 * - Trigger phase (`https://docs.grok.com/grok-bot/routine-triggers`):
 *   Sends an authorized Webhook `POST` (`application/json`, <= 1 MiB) with Standard Webhooks
 *   HMAC-SHA256 headers (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64>`)
 *   and/or `Authorization: Bearer` header.
 *   CRITICAL SEMANTIC: HTTP `200` / `202` means `accepted` ONLY (queued for async execution),
 *   NEVER `completed`.
 * - Callback phase (`https://docs.grok.com/grok-bot/mcp-support`):
 *   Receives asynchronous results via an official MCP tool (`botark_grok_routine_callback`)
 *   correlated strictly by `(requestId, correlationId, tenantId, targetAccountId, targetRoutineId)`.
 *
 * Security & operational boundaries:
 * - Zero Electron dependencies, zero SQL/database product lock-in (Rust Hub `RHEA-630` parity).
 * - Fail-closed SSRF / official-domain allowlist for Webhook URLs; loopback stubs (`127.0.0.1` / `[::1]`)
 *   are ONLY permitted when `allowLoopbackStub: true` is explicitly opted into for synthetic tests.
 * - Live external calls to real Grok endpoints are disabled by default (`allowLiveExternalRequests: false`)
 *   so synthetic runs can never accidentally contact production Grok without explicit authorization.
 * - Loopback MCP callback HTTP helper hard-locks bind host to `127.0.0.1` (zero public ports).
 * - Zero plaintext tokens, `whsec_` secrets, or raw signatures in errors, run views, or audit logs.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { HubError } from './contract.ts'
import { generateUuidV7, isValidIdempotencyKey } from './id.ts'
import { assertNoSecrets, redactSecretsInText } from './secretGuard.ts'
import { assertNoUrlQueryToken, RateLimiter, ReplayGuard } from './security.ts'

// ---------------------------------------------------------------------------
// 1. Constants & Official Allowlists
// ---------------------------------------------------------------------------

export const GROK_ROUTINE_TRIGGER_SCHEMA_VERSION = 'grok-routine-trigger/v1' as const
export const GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME = 'botark_grok_routine_callback' as const
export const GROK_ROUTINE_MAX_WEBHOOK_BODY_BYTES = 1024 * 1024 // 1 MiB
export const GROK_ROUTINE_DEFAULT_MAX_DEPTH = 3
export const GROK_ROUTINE_DEFAULT_TIMEOUT_MS = 60_000
export const GROK_ROUTINE_DEFAULT_REPLAY_WINDOW_SEC = 300 // ±5 minutes
export const GROK_ROUTINE_DEFAULT_OFFICIAL_HOSTS: readonly string[] = [
  'api.grok.com',
  'grok.com',
  'hooks.grok.com'
] as const

const SAFE_ID_RE = /^[A-Za-z0-9._:@/-]{1,160}$/
const WEBHOOK_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/
const EXTRA_SECRET_PATTERNS: readonly { rule: string; regex: RegExp }[] = [
  { rule: 'whsec-secret', regex: /\bwhsec_[A-Za-z0-9+/=_-]{8,}\b/g },
  { rule: 'xai-api-key', regex: /\bxai-[A-Za-z0-9_-]{12,}\b/g },
  { rule: 'bearer-token', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi },
  { rule: 'webhook-signature', regex: /\bv1,[A-Za-z0-9+/=]{16,}\b/g }
]

const FORBIDDEN_QUERY_SECRET_PARAMS = new Set([
  'token',
  'access_token',
  'auth',
  'bearer',
  'secret',
  'api_key',
  'apikey',
  'ticket',
  'ws_ticket',
  'signature',
  'webhook_signature',
  'whsec'
])

// ---------------------------------------------------------------------------
// 2. Domain & Protocol Contracts (Aligned with Rust Hub RHEA-630)
// ---------------------------------------------------------------------------

export type GrokRoutineRunStatus = 'accepted' | 'completed' | 'failed' | 'timed_out' | 'cancelled'

export type GrokRoutineCancellationMode = 'local_wait_aborted'

export type GrokRoutineBridgeReasonCode =
  | 'OK'
  | 'INVALID_INPUT'
  | 'PAYLOAD_TOO_LARGE'
  | 'INVALID_WEBHOOK_URL'
  | 'URL_USERINFO_FORBIDDEN'
  | 'URL_TOKEN_FORBIDDEN'
  | 'HTTPS_REQUIRED'
  | 'SSRF_BLOCKED'
  | 'UNOFFICIAL_WEBHOOK_HOST'
  | 'LIVE_EXTERNAL_CALL_DISABLED'
  | 'REDIRECT_BLOCKED'
  | 'UNAUTHORIZED'
  | 'SIGNATURE_INVALID'
  | 'REPLAY_DETECTED'
  | 'RATE_LIMITED'
  | 'LOOP_DETECTED'
  | 'MAX_DEPTH_EXCEEDED'
  | 'SECRET_REJECTED'
  | 'TRIGGER_IDEMPOTENCY_CONFLICT'
  | 'WEBHOOK_AUTH_REJECTED'
  | 'UPSTREAM_RATE_LIMITED'
  | 'WEBHOOK_REJECTED'
  | 'REQUEST_NOT_FOUND'
  | 'CROSS_TENANT_FORBIDDEN'
  | 'ACCOUNT_SCOPE_FORBIDDEN'
  | 'ACCOUNT_MISMATCH'
  | 'ROUTINE_MISMATCH'
  | 'CORRELATION_MISMATCH'
  | 'CALLBACK_PAYLOAD_CONFLICT'
  | 'RUN_TIMED_OUT'
  | 'RUN_CANCELLED'
  | 'RUN_ALREADY_TERMINAL'

export interface GrokRoutineResultPayload {
  text: string
  structured?: Record<string, unknown>
  citations?: readonly string[]
  providerRunId?: string
}

export interface GrokRoutineErrorPayload {
  code: string
  message: string
  retryable: boolean
}

export interface GrokRoutineRunView {
  requestId: string
  correlationId: string
  idempotencyKey: string
  tenantId: string
  accountId: string
  actorId: string
  targetAccountId: string
  targetRoutineId: string
  sourceBotId?: string
  status: GrokRoutineRunStatus
  awaitingMcpCallback: boolean
  webhookHttpStatus: number
  correlationChain: readonly string[]
  depth: number
  maxDepth: number
  createdAtMs: number
  updatedAtMs: number
  expiresAtMs: number
  completedAtMs?: number
  timedOutAtMs?: number
  cancelledAtMs?: number
  cancelledBy?: string
  cancellationMode?: GrokRoutineCancellationMode
  cancellationReason?: string
  result?: GrokRoutineResultPayload
  error?: GrokRoutineErrorPayload
  callbackAppliedCount: number
  lateCallbackCount: number
}

export interface TriggerGrokRoutineAuth {
  bearerToken?: string
  signingSecret?: string
}

export interface TriggerGrokRoutineInput {
  tenantId: string
  accountId: string
  actorId: string
  targetRoutineId: string
  targetAccountId?: string
  sourceBotId?: string
  webhookUrl: string
  idempotencyKey: string
  correlationId?: string
  correlationChain?: readonly string[]
  prompt: string
  contextSummary?: string
  metadata?: Record<string, unknown>
  timeoutMs?: number
  auth?: TriggerGrokRoutineAuth
}

export interface GrokRoutineWebhookWirePayload {
  schemaVersion: typeof GROK_ROUTINE_TRIGGER_SCHEMA_VERSION
  requestId: string
  correlationId: string
  idempotencyKey: string
  routineId: string
  accountId: string
  correlationChain: readonly string[]
  depth: number
  maxDepth: number
  callbackTool: typeof GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME
  prompt: string
  contextSummary?: string
  metadata?: Record<string, unknown>
  sentAt: string
}

export interface TriggerGrokRoutineResult {
  run: GrokRoutineRunView
  deduplicated: boolean
  webhookHttpStatus: number
}

export interface GrokRoutineMcpCallbackInput {
  requestId: string
  correlationId: string
  accountId: string
  targetRoutineId: string
  callbackIdempotencyKey: string
  outcome: 'completed' | 'failed'
  result?: GrokRoutineResultPayload
  error?: {
    code: string
    message: string
    retryable?: boolean
  }
  completedAtMs?: number
}

export interface McpCallbackAuthContext {
  authorizationHeader?: string
  urlSearchParams?: URLSearchParams
  webhookId?: string
  webhookTimestamp?: string
  webhookSignature?: string
  rawBody?: string
}

export interface McpCallbackCredential {
  tokenId: string
  tenantId: string
  /** Stored only as SHA-256 hex digest internally; constructor accepts plaintext token once. */
  token: string
  allowedAccountIds?: readonly string[]
  allowedRoutineIds?: readonly string[]
  revoked?: boolean
}

export interface HandleMcpCallbackResult {
  run: GrokRoutineRunView
  deduplicated: boolean
}

export type GrokRoutineAuditAction =
  | 'trigger.accepted'
  | 'trigger.deduplicated'
  | 'trigger.rejected'
  | 'trigger.idempotency_conflict'
  | 'trigger.rate_limited'
  | 'trigger.loop_blocked'
  | 'trigger.ssrf_blocked'
  | 'trigger.secret_blocked'
  | 'callback.completed'
  | 'callback.failed'
  | 'callback.deduplicated'
  | 'callback.conflict'
  | 'callback.auth_failed'
  | 'callback.signature_invalid'
  | 'callback.replay_blocked'
  | 'callback.rate_limited'
  | 'callback.not_found'
  | 'callback.forbidden'
  | 'callback.late_rejected'
  | 'callback.secret_blocked'
  | 'run.timed_out'
  | 'run.cancelled'

/**
 * Strictly allowlisted structured audit log entry.
 * NEVER carries prompts, result payloads, bearer tokens, `whsec_` keys, or signatures.
 */
export interface GrokRoutineAuditEntry {
  auditId: string
  atMs: number
  action: GrokRoutineAuditAction
  outcome: 'allow' | 'deny'
  reasonCode: GrokRoutineBridgeReasonCode
  httpStatus: number
  tenantId?: string
  accountId?: string
  targetAccountId?: string
  targetRoutineId?: string
  requestId?: string
  correlationId?: string
  tokenId?: string
}

export interface GrokRoutineFetchResponse {
  status: number
  bodyText?: string
}

export type GrokRoutineFetchFn = (
  url: string,
  init: {
    method: 'POST'
    headers: Record<string, string>
    body: string
    redirect: 'manual'
  }
) => Promise<GrokRoutineFetchResponse>

export interface GrokRoutineBridgeOptions {
  /** Explicitly opt in to `127.0.0.1` / `[::1]` loopback stub URLs for synthetic tests ONLY. Default: `false`. */
  allowLoopbackStub?: boolean
  /** Explicitly opt in to live outbound HTTPS requests to official Grok domains. Default: `false`. */
  allowLiveExternalRequests?: boolean
  /** Override allowed official HTTPS hosts (defaults to `GROK_ROUTINE_DEFAULT_OFFICIAL_HOSTS`). */
  allowedOfficialHosts?: readonly string[]
  /** Maximum hop depth allowed across `correlationChain`. Default: `3`. */
  maxDepth?: number
  /** Default timeout waiting for async MCP callback. Default: `60_000` ms. */
  defaultTimeoutMs?: number
  /** Maximum trigger payload size in bytes. Default: `1 MiB`. */
  maxWebhookBodyBytes?: number
  /** Per-account trigger rate limit. */
  accountRateLimit?: { maxRequests: number; windowMs: number }
  /** Per-target routine trigger rate limit. */
  targetRateLimit?: { maxRequests: number; windowMs: number }
  /** Per-token MCP callback rate limit. */
  callbackRateLimit?: { maxRequests: number; windowMs: number }
  /** Replay window in seconds for Standard Webhooks timestamps. Default: `300` (±5 min). */
  replayWindowSec?: number
  /** Registered MCP callback Bearer credentials (hashed in memory immediately). */
  callbackCredentials?: readonly McpCallbackCredential[]
  /** Optional Standard Webhooks HMAC-SHA256 signing secret(s) verified on incoming MCP callbacks. */
  callbackSigningSecrets?: readonly string[]
  /** Require Standard Webhooks HMAC signature + replay headers on every MCP callback. Default: `false`. */
  requireCallbackSignature?: boolean
  /** Optional clock provider for deterministic tests. */
  now?: () => number
  /** Optional custom HTTP POST transport (used for synthetic or injected transports). */
  fetchImpl?: GrokRoutineFetchFn
}

// ---------------------------------------------------------------------------
// 3. Official MCP Callback Tool Schema (Exported for TS & Rust Hub Parity)
// ---------------------------------------------------------------------------

export const GROK_ROUTINE_CALLBACK_MCP_TOOL = {
  name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
  description:
    'Deliver the asynchronous completion result or structured failure for a previously accepted Grok Routine Trigger webhook request.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: [
      'requestId',
      'correlationId',
      'accountId',
      'targetRoutineId',
      'callbackIdempotencyKey',
      'outcome'
    ],
    properties: {
      requestId: { type: 'string', minLength: 1, maxLength: 160 },
      correlationId: { type: 'string', minLength: 1, maxLength: 160 },
      accountId: { type: 'string', minLength: 1, maxLength: 160 },
      targetRoutineId: { type: 'string', minLength: 1, maxLength: 160 },
      callbackIdempotencyKey: { type: 'string', minLength: 1, maxLength: 160 },
      outcome: { type: 'string', enum: ['completed', 'failed'] },
      result: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: { type: 'string', minLength: 1 },
          structured: { type: 'object' },
          citations: { type: 'array', items: { type: 'string' } },
          providerRunId: { type: 'string', maxLength: 160 }
        }
      },
      error: {
        type: 'object',
        additionalProperties: false,
        required: ['code', 'message'],
        properties: {
          code: { type: 'string', minLength: 1, maxLength: 80 },
          message: { type: 'string', minLength: 1, maxLength: 1024 },
          retryable: { type: 'boolean' }
        }
      },
      completedAtMs: { type: 'number' }
    }
  }
} as const

// ---------------------------------------------------------------------------
// 4. Cryptographic Helpers: Constant-Time Compare, Standard Webhooks HMAC
// ---------------------------------------------------------------------------

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function constantTimeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function constantTimeTokenEqual(presentedToken: string, expectedSha256Hex: string): boolean {
  const presentedHash = sha256Hex(presentedToken)
  return constantTimeEqualStrings(presentedHash, expectedSha256Hex)
}

export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (typeof authorizationHeader !== 'string') return null
  const trimmed = authorizationHeader.trim()
  const match = /^Bearer\s+([^\s]+)$/i.exec(trimmed)
  if (!match || !match[1]) return null
  return match[1]
}

/**
 * Derives the raw HMAC key bytes per Standard Webhooks specification.
 * Supports `whsec_<base64>` prefixed secrets as well as raw >=16-byte secrets.
 */
export function deriveStandardWebhookSecretKey(secret: string): Buffer {
  const trimmed = secret.trim()
  if (!trimmed) {
    throw new HubError('INVALID_INPUT', 'Webhook signing secret must not be empty', 400, {
      bridgeCode: 'INVALID_INPUT'
    })
  }
  if (trimmed.startsWith('whsec_')) {
    const b64 = trimmed.slice('whsec_'.length)
    if (!b64 || !/^[A-Za-z0-9+/=_-]+$/.test(b64)) {
      throw new HubError('INVALID_INPUT', 'Malformed whsec_ signing secret encoding', 400, {
        bridgeCode: 'INVALID_INPUT'
      })
    }
    const decoded = Buffer.from(b64, 'base64')
    if (decoded.length < 16) {
      throw new HubError('INVALID_INPUT', 'Derived whsec_ key must be at least 16 bytes', 400, {
        bridgeCode: 'INVALID_INPUT'
      })
    }
    return decoded
  }
  const raw = Buffer.from(trimmed, 'utf8')
  if (raw.length < 16) {
    throw new HubError('INVALID_INPUT', 'Webhook signing secret must be at least 16 bytes', 400, {
      bridgeCode: 'INVALID_INPUT'
    })
  }
  return raw
}

export interface StandardWebhookHeaders {
  'webhook-id': string
  'webhook-timestamp': string
  'webhook-signature': string
}

/**
 * Signs a raw JSON payload using Standard Webhooks HMAC-SHA256:
 * signing string = `${webhookId}.${webhookTimestampSec}.${rawBody}`,
 * header value   = `v1,${base64(hmac)}`.
 */
export function signStandardWebhook(params: {
  webhookId: string
  timestampSec: number
  rawBody: string
  secret: string
}): StandardWebhookHeaders {
  if (!WEBHOOK_ID_RE.test(params.webhookId)) {
    throw new HubError('INVALID_INPUT', 'Invalid webhook-id format', 400, {
      bridgeCode: 'INVALID_INPUT'
    })
  }
  if (!Number.isSafeInteger(params.timestampSec) || params.timestampSec <= 0) {
    throw new HubError('INVALID_INPUT', 'Invalid webhook-timestamp', 400, {
      bridgeCode: 'INVALID_INPUT'
    })
  }
  const key = deriveStandardWebhookSecretKey(params.secret)
  const tsStr = String(params.timestampSec)
  const signingInput = `${params.webhookId}.${tsStr}.${params.rawBody}`
  const sigB64 = createHmac('sha256', key).update(signingInput, 'utf8').digest('base64')
  return {
    'webhook-id': params.webhookId,
    'webhook-timestamp': tsStr,
    'webhook-signature': `v1,${sigB64}`
  }
}

export interface VerifyStandardWebhookParams {
  webhookId: string | undefined
  webhookTimestamp: string | undefined
  webhookSignature: string | undefined
  rawBody: string
  secrets: readonly string[]
  replayGuard?: ReplayGuard
  replayScope?: string
  maxClockSkewSec?: number
  nowMs?: number
}

/**
 * Verifies Standard Webhooks HMAC-SHA256 signature + timestamp window + replay protection.
 * Uses constant-time digest comparison across all candidate `v1,<base64>` signatures and secrets.
 */
export function verifyStandardWebhookSignature(params: VerifyStandardWebhookParams): void {
  const webhookId = params.webhookId?.trim() ?? ''
  const tsRaw = params.webhookTimestamp?.trim() ?? ''
  const sigHeader = params.webhookSignature?.trim() ?? ''

  if (!WEBHOOK_ID_RE.test(webhookId)) {
    throw new HubError('REPLAY_DETECTED', 'Missing or malformed webhook-id header', 401, {
      bridgeCode: 'REPLAY_DETECTED'
    })
  }
  if (!/^\d{9,12}$/.test(tsRaw)) {
    throw new HubError('REPLAY_DETECTED', 'Missing or malformed webhook-timestamp header', 401, {
      bridgeCode: 'REPLAY_DETECTED'
    })
  }
  const tsSec = Number.parseInt(tsRaw, 10)
  const nowMs = params.nowMs ?? Date.now()
  const maxSkewSec = params.maxClockSkewSec ?? GROK_ROUTINE_DEFAULT_REPLAY_WINDOW_SEC
  if (Math.abs(Math.floor(nowMs / 1000) - tsSec) > maxSkewSec) {
    throw new HubError('REPLAY_DETECTED', 'Webhook timestamp is outside allowed ±5 minute window', 401, {
      bridgeCode: 'REPLAY_DETECTED'
    })
  }

  if (!sigHeader) {
    throw new HubError('SIGNATURE_INVALID', 'Missing webhook-signature header', 401, {
      bridgeCode: 'SIGNATURE_INVALID'
    })
  }

  const candidateSignatures: string[] = []
  for (const part of sigHeader.split(/\s+/)) {
    if (part.startsWith('v1,')) {
      const b64 = part.slice(3)
      if (b64.length >= 16) candidateSignatures.push(b64)
    }
  }
  if (candidateSignatures.length === 0) {
    throw new HubError('SIGNATURE_INVALID', 'No valid v1 signature present in webhook-signature header', 401, {
      bridgeCode: 'SIGNATURE_INVALID'
    })
  }

  const signingInput = `${webhookId}.${tsRaw}.${params.rawBody}`
  let matched = false
  for (const secret of params.secrets) {
    const key = deriveStandardWebhookSecretKey(secret)
    const expectedB64 = createHmac('sha256', key).update(signingInput, 'utf8').digest('base64')
    const expectedBuf = Buffer.from(expectedB64, 'utf8')
    for (const candidate of candidateSignatures) {
      const candBuf = Buffer.from(candidate, 'utf8')
      if (candBuf.length === expectedBuf.length && timingSafeEqual(candBuf, expectedBuf)) {
        matched = true
        break
      }
    }
    if (matched) break
  }

  if (!matched) {
    throw new HubError('SIGNATURE_INVALID', 'Webhook HMAC-SHA256 signature verification failed', 401, {
      bridgeCode: 'SIGNATURE_INVALID'
    })
  }

  // Consume nonce ONLY after cryptographic verification succeeds so unauthenticated junk cannot fill the cache.
  if (params.replayGuard) {
    params.replayGuard.verifyAndConsume(
      params.replayScope ?? 'grok-webhook',
      tsSec * 1000,
      webhookId
    )
  }
}

// ---------------------------------------------------------------------------
// 5. SSRF & Official Webhook URL Validator
// ---------------------------------------------------------------------------

function normalizeHost(hostname: string): string {
  const lower = hostname.trim().toLowerCase()
  const unbracketed = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower
  return unbracketed.endsWith('.') ? unbracketed.slice(0, -1) : unbracketed
}

function isIpv4PrivateOrSpecial(ip: string): { isLoopback: boolean; isBlocked: boolean } {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return { isLoopback: false, isBlocked: true }
  }
  const [a, b] = parts as [number, number, number, number]
  // 127.0.0.1 specifically is the only loopback IPv4 permitted in test stub mode
  if (ip === '127.0.0.1') return { isLoopback: true, isBlocked: false }
  // 127.0.0.0/8 (other loopback), 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10 (CGNAT),
  // 169.254.0.0/16 (link-local + AWS/GCP/Azure metadata 169.254.169.254),
  // 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/4 (multicast), 240.0.0.0/4 (reserved)
  if (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  ) {
    return { isLoopback: false, isBlocked: true }
  }
  return { isLoopback: false, isBlocked: false }
}

function isIpv6LoopbackOrPrivate(rawIp: string): { isLoopback: boolean; isBlocked: boolean } {
  const ip = rawIp.toLowerCase().split('%')[0] ?? ''
  if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') {
    return { isLoopback: true, isBlocked: false }
  }
  // IPv4-mapped IPv6 e.g. ::ffff:127.0.0.1 or ::ffff:169.254.169.254 or hex form ::ffff:7f00:1
  if (ip.startsWith('::ffff:')) {
    const rest = ip.slice('::ffff:'.length)
    if (isIP(rest) === 4) {
      // Never allow mapped IPv4 to bypass strict loopback/official check
      return { isLoopback: false, isBlocked: true }
    }
    return { isLoopback: false, isBlocked: true }
  }
  // Unspecified ::, ULA fc00::/7 (fc.. / fd..), link-local fe80::/10 (fe80..febf), multicast ff00::/8
  if (
    ip === '::' ||
    ip === '0:0:0:0:0:0:0:0' ||
    ip.startsWith('fc') ||
    ip.startsWith('fd') ||
    /^fe[89ab]/i.test(ip) ||
    ip.startsWith('ff')
  ) {
    return { isLoopback: false, isBlocked: true }
  }
  return { isLoopback: false, isBlocked: false }
}

function hasForbiddenQuerySecret(searchParams: URLSearchParams): string | null {
  for (const key of searchParams.keys()) {
    if (FORBIDDEN_QUERY_SECRET_PARAMS.has(key.trim().toLowerCase())) {
      return key
    }
  }
  return null
}

export interface ValidatedWebhookUrl {
  normalizedUrl: string
  hostname: string
  isLoopbackStub: boolean
}

/**
 * Validates a Grok Routine Trigger Webhook URL with fail-closed SSRF & allowlist rules:
 * - Always rejects userinfo injection, fragments, and URL query credentials (`401`).
 * - Always blocks private/RFC1918/CGNAT/link-local/cloud-metadata (`169.254.169.254`)/IPv6 ULA/internal hosts.
 * - Default mode (`allowLoopbackStub: false`): strictly requires `https:` AND official allowlisted host.
 * - Synthetic test mode (`allowLoopbackStub: true`): additionally permits `127.0.0.1` or `[::1]` ONLY.
 */
export function validateGrokWebhookUrl(
  rawUrl: string,
  options: {
    allowLoopbackStub?: boolean
    allowedOfficialHosts?: readonly string[]
  } = {}
): ValidatedWebhookUrl {
  const allowLoopbackStub = options.allowLoopbackStub === true
  const allowedHosts = new Set(
    (options.allowedOfficialHosts ?? GROK_ROUTINE_DEFAULT_OFFICIAL_HOSTS).map((h) => normalizeHost(h))
  )

  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new HubError('INVALID_INPUT', 'Webhook URL is malformed', 400, {
      bridgeCode: 'INVALID_WEBHOOK_URL'
    })
  }

  if (parsed.username || parsed.password) {
    throw new HubError('INVALID_INPUT', 'Webhook URL must not contain userinfo credentials', 400, {
      bridgeCode: 'URL_USERINFO_FORBIDDEN'
    })
  }

  if (parsed.hash) {
    throw new HubError('INVALID_INPUT', 'Webhook URL must not contain URL fragments', 400, {
      bridgeCode: 'INVALID_WEBHOOK_URL'
    })
  }

  // Enforce no credentials in URL query string (`401 URL_TOKEN_FORBIDDEN`)
  assertNoUrlQueryToken(parsed.searchParams)
  const extraForbiddenParam = hasForbiddenQuerySecret(parsed.searchParams)
  if (extraForbiddenParam) {
    throw new HubError(
      'URL_TOKEN_FORBIDDEN',
      `Credentials in URL query parameter "?${extraForbiddenParam}=" are forbidden; use Authorization header`,
      401,
      { bridgeCode: 'URL_TOKEN_FORBIDDEN' }
    )
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new HubError('INVALID_INPUT', 'Webhook URL must use HTTPS', 400, {
      bridgeCode: 'HTTPS_REQUIRED'
    })
  }

  const host = normalizeHost(parsed.hostname)
  if (!host) {
    throw new HubError('INVALID_INPUT', 'Webhook URL is missing a valid hostname', 400, {
      bridgeCode: 'INVALID_WEBHOOK_URL'
    })
  }

  // Block special internal / cloud-metadata hostnames regardless of mode
  if (
    host === 'localhost' ||
    host === 'metadata' ||
    host === 'metadata.goog' ||
    host === 'metadata.google.internal' ||
    host === 'instance-data' ||
    host === 'instance-data.ec2.internal' ||
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host.endsWith('.localhost')
  ) {
    throw new HubError(
      'FORBIDDEN',
      'Webhook URL targeting internal, localhost, or cloud metadata hostnames is blocked',
      403,
      { bridgeCode: 'SSRF_BLOCKED' }
    )
  }

  const ipFamily = isIP(host.split('%')[0] ?? '')
  if (ipFamily === 4) {
    const cls = isIpv4PrivateOrSpecial(host)
    if (cls.isLoopback) {
      if (!allowLoopbackStub) {
        throw new HubError(
          'FORBIDDEN',
          'Loopback webhook URL is blocked outside explicit synthetic test mode',
          403,
          { bridgeCode: 'SSRF_BLOCKED' }
        )
      }
      return { normalizedUrl: parsed.toString(), hostname: host, isLoopbackStub: true }
    }
    throw new HubError(
      'FORBIDDEN',
      cls.isBlocked
        ? 'Webhook URL targeting private, link-local, or cloud metadata IPv4 address is blocked'
        : 'Webhook URL must use an official allowlisted hostname, not a raw IPv4 address',
      403,
      { bridgeCode: cls.isBlocked ? 'SSRF_BLOCKED' : 'UNOFFICIAL_WEBHOOK_HOST' }
    )
  }

  if (ipFamily === 6) {
    const cls = isIpv6LoopbackOrPrivate(host)
    if (cls.isLoopback) {
      if (!allowLoopbackStub) {
        throw new HubError(
          'FORBIDDEN',
          'IPv6 loopback webhook URL is blocked outside explicit synthetic test mode',
          403,
          { bridgeCode: 'SSRF_BLOCKED' }
        )
      }
      return { normalizedUrl: parsed.toString(), hostname: host, isLoopbackStub: true }
    }
    throw new HubError(
      'FORBIDDEN',
      cls.isBlocked
        ? 'Webhook URL targeting private, link-local, or mapped IPv6 address is blocked'
        : 'Webhook URL must use an official allowlisted hostname, not a raw IPv6 address',
      403,
      { bridgeCode: cls.isBlocked ? 'SSRF_BLOCKED' : 'UNOFFICIAL_WEBHOOK_HOST' }
    )
  }

  // Non-IP hostname: strictly require HTTPS AND official domain allowlist
  if (parsed.protocol !== 'https:') {
    throw new HubError('FORBIDDEN', 'Official Grok routine webhook URLs strictly require HTTPS', 403, {
      bridgeCode: 'HTTPS_REQUIRED'
    })
  }

  if (!allowedHosts.has(host)) {
    throw new HubError('FORBIDDEN', 'Webhook URL hostname is not in the official Grok domain allowlist', 403, {
      bridgeCode: 'UNOFFICIAL_WEBHOOK_HOST'
    })
  }

  return { normalizedUrl: parsed.toString(), hostname: host, isLoopbackStub: false }
}

// ---------------------------------------------------------------------------
// 6. Secret Sanitization & Canonical Hashing Helpers
// ---------------------------------------------------------------------------

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}

function assertNoExtraSecretsInString(text: string, knownSecrets: readonly string[]): void {
  for (const pattern of EXTRA_SECRET_PATTERNS) {
    pattern.regex.lastIndex = 0
    if (pattern.regex.test(text)) {
      throw new HubError('SECRET_REJECTED', `Blocked secret material (${pattern.rule})`, 422, {
        bridgeCode: 'SECRET_REJECTED',
        rule: pattern.rule
      })
    }
  }
  for (const secret of knownSecrets) {
    if (secret.length >= 8 && text.includes(secret)) {
      throw new HubError('SECRET_REJECTED', 'Blocked bridge credential material from payload', 422, {
        bridgeCode: 'SECRET_REJECTED',
        rule: 'known-bridge-secret'
      })
    }
  }
}

function sanitizeSafeErrorText(raw: string, knownSecrets: readonly string[]): string {
  let clean = redactSecretsInText(raw).text
  for (const pattern of EXTRA_SECRET_PATTERNS) {
    pattern.regex.lastIndex = 0
    clean = clean.replace(pattern.regex, `[REDACTED:${pattern.rule}]`)
  }
  for (const secret of knownSecrets) {
    if (secret.length >= 8 && clean.includes(secret)) {
      clean = clean.split(secret).join('[REDACTED:credential]')
    }
  }
  return clean.slice(0, 512)
}

function assertSafeIdentifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SAFE_ID_RE.test(value.trim())) {
    throw new HubError('INVALID_INPUT', `Invalid or missing ${field}`, 400, {
      bridgeCode: 'INVALID_INPUT',
      field
    })
  }
  return value.trim()
}

// ---------------------------------------------------------------------------
// 7. Internal State Records & GrokRoutineBridge Core
// ---------------------------------------------------------------------------

interface InternalCredentialRecord {
  tokenId: string
  tenantId: string
  tokenSha256Hex: string
  allowedAccountIds?: ReadonlySet<string>
  allowedRoutineIds?: ReadonlySet<string>
  revoked: boolean
}

interface InternalRunRecord extends GrokRoutineRunView {
  callbackIdempotencyKey?: string
  callbackPayloadDigest?: string
}

interface TriggerIdempotencyRecord {
  fingerprint: string
  requestId: string
}

async function defaultNodeFetch(
  url: string,
  init: {
    method: 'POST'
    headers: Record<string, string>
    body: string
    redirect: 'manual'
  }
): Promise<GrokRoutineFetchResponse> {
  const res = await fetch(url, init)
  const bodyText = await res.text().catch(() => '')
  return { status: res.status, bodyText }
}

export class GrokRoutineBridge {
  private readonly allowLoopbackStub: boolean
  private readonly allowLiveExternalRequests: boolean
  private readonly allowedOfficialHosts: readonly string[]
  private readonly maxDepth: number
  private readonly defaultTimeoutMs: number
  private readonly maxWebhookBodyBytes: number
  private readonly replayWindowSec: number
  private readonly now: () => number
  private readonly fetchImpl: GrokRoutineFetchFn
  private readonly hasCustomFetch: boolean

  private readonly accountRateLimiter: RateLimiter
  private readonly targetRateLimiter: RateLimiter
  private readonly callbackRateLimiter: RateLimiter
  private readonly replayGuard: ReplayGuard

  private readonly credentials: InternalCredentialRecord[] = []
  private readonly callbackSigningSecrets: string[] = []
  private readonly requireCallbackSignature: boolean
  private readonly knownSecretsForRedaction: string[] = []

  private readonly runs = new Map<string, InternalRunRecord>()
  private readonly triggerIdempotency = new Map<string, TriggerIdempotencyRecord>()
  private readonly auditLog: GrokRoutineAuditEntry[] = []

  constructor(options: GrokRoutineBridgeOptions = {}) {
    this.allowLoopbackStub = options.allowLoopbackStub === true
    this.allowLiveExternalRequests = options.allowLiveExternalRequests === true
    this.allowedOfficialHosts = options.allowedOfficialHosts ?? GROK_ROUTINE_DEFAULT_OFFICIAL_HOSTS
    this.maxDepth = Math.max(1, Math.floor(options.maxDepth ?? GROK_ROUTINE_DEFAULT_MAX_DEPTH))
    this.defaultTimeoutMs = Math.max(50, Math.floor(options.defaultTimeoutMs ?? GROK_ROUTINE_DEFAULT_TIMEOUT_MS))
    this.maxWebhookBodyBytes = Math.max(
      256,
      Math.min(GROK_ROUTINE_MAX_WEBHOOK_BODY_BYTES, Math.floor(options.maxWebhookBodyBytes ?? GROK_ROUTINE_MAX_WEBHOOK_BODY_BYTES))
    )
    this.replayWindowSec = Math.max(10, Math.floor(options.replayWindowSec ?? GROK_ROUTINE_DEFAULT_REPLAY_WINDOW_SEC))
    this.now = options.now ?? Date.now
    this.hasCustomFetch = typeof options.fetchImpl === 'function'
    this.fetchImpl = options.fetchImpl ?? defaultNodeFetch

    this.accountRateLimiter = new RateLimiter({
      maxRequests: options.accountRateLimit?.maxRequests ?? 20,
      windowMs: options.accountRateLimit?.windowMs ?? 60_000,
      now: this.now
    })
    this.targetRateLimiter = new RateLimiter({
      maxRequests: options.targetRateLimit?.maxRequests ?? 10,
      windowMs: options.targetRateLimit?.windowMs ?? 60_000,
      now: this.now
    })
    this.callbackRateLimiter = new RateLimiter({
      maxRequests: options.callbackRateLimit?.maxRequests ?? 60,
      windowMs: options.callbackRateLimit?.windowMs ?? 60_000,
      now: this.now
    })
    this.replayGuard = new ReplayGuard({
      maxClockSkewMs: this.replayWindowSec * 1000,
      now: this.now
    })

    this.requireCallbackSignature = options.requireCallbackSignature === true
    for (const secret of options.callbackSigningSecrets ?? []) {
      deriveStandardWebhookSecretKey(secret) // validate upfront
      this.callbackSigningSecrets.push(secret)
      this.rememberSecretForRedaction(secret)
    }

    for (const cred of options.callbackCredentials ?? []) {
      this.registerCallbackCredential(cred)
    }
  }

  private rememberSecretForRedaction(secret: string | undefined): void {
    if (!secret || secret.length < 8) return
    if (!this.knownSecretsForRedaction.includes(secret)) {
      this.knownSecretsForRedaction.push(secret)
    }
  }

  registerCallbackCredential(cred: McpCallbackCredential): void {
    const tokenId = assertSafeIdentifier(cred.tokenId, 'tokenId')
    const tenantId = assertSafeIdentifier(cred.tenantId, 'tenantId')
    if (typeof cred.token !== 'string' || cred.token.trim().length < 12) {
      throw new HubError('INVALID_INPUT', 'Callback credential token must be at least 12 characters', 400, {
        bridgeCode: 'INVALID_INPUT'
      })
    }
    this.rememberSecretForRedaction(cred.token)
    const record: InternalCredentialRecord = {
      tokenId,
      tenantId,
      tokenSha256Hex: sha256Hex(cred.token),
      allowedAccountIds: cred.allowedAccountIds ? new Set(cred.allowedAccountIds) : undefined,
      allowedRoutineIds: cred.allowedRoutineIds ? new Set(cred.allowedRoutineIds) : undefined,
      revoked: cred.revoked === true
    }
    const existingIdx = this.credentials.findIndex((c) => c.tokenId === tokenId)
    if (existingIdx >= 0) {
      this.credentials[existingIdx] = record
    } else {
      this.credentials.push(record)
    }
  }

  revokeCallbackCredential(tokenId: string): boolean {
    const found = this.credentials.find((c) => c.tokenId === tokenId)
    if (!found) return false
    found.revoked = true
    return true
  }

  getAuditLog(): readonly GrokRoutineAuditEntry[] {
    return this.auditLog.map((entry) => ({ ...entry }))
  }

  private appendAudit(entry: Omit<GrokRoutineAuditEntry, 'auditId' | 'atMs'>): void {
    this.auditLog.push({
      auditId: `aud_${generateUuidV7(this.now())}`,
      atMs: this.now(),
      ...entry
    })
  }

  private toRunView(record: InternalRunRecord): GrokRoutineRunView {
    return {
      requestId: record.requestId,
      correlationId: record.correlationId,
      idempotencyKey: record.idempotencyKey,
      tenantId: record.tenantId,
      accountId: record.accountId,
      actorId: record.actorId,
      targetAccountId: record.targetAccountId,
      targetRoutineId: record.targetRoutineId,
      sourceBotId: record.sourceBotId,
      status: record.status,
      awaitingMcpCallback: record.awaitingMcpCallback,
      webhookHttpStatus: record.webhookHttpStatus,
      correlationChain: [...record.correlationChain],
      depth: record.depth,
      maxDepth: record.maxDepth,
      createdAtMs: record.createdAtMs,
      updatedAtMs: record.updatedAtMs,
      expiresAtMs: record.expiresAtMs,
      completedAtMs: record.completedAtMs,
      timedOutAtMs: record.timedOutAtMs,
      cancelledAtMs: record.cancelledAtMs,
      cancelledBy: record.cancelledBy,
      cancellationMode: record.cancellationMode,
      cancellationReason: record.cancellationReason,
      result: record.result ? structuredClone(record.result) : undefined,
      error: record.error ? { ...record.error } : undefined,
      callbackAppliedCount: record.callbackAppliedCount,
      lateCallbackCount: record.lateCallbackCount
    }
  }

  private evaluateTimeoutIfNeeded(record: InternalRunRecord, nowMs: number): boolean {
    if (record.status !== 'accepted') return false
    if (nowMs < record.expiresAtMs) return false
    record.status = 'timed_out'
    record.awaitingMcpCallback = false
    record.timedOutAtMs = nowMs
    record.updatedAtMs = nowMs
    record.error = {
      code: 'ROUTINE_CALLBACK_TIMEOUT',
      message: 'Timed out waiting for asynchronous Grok MCP callback',
      retryable: true
    }
    this.appendAudit({
      action: 'run.timed_out',
      outcome: 'deny',
      reasonCode: 'RUN_TIMED_OUT',
      httpStatus: 504,
      tenantId: record.tenantId,
      accountId: record.accountId,
      targetAccountId: record.targetAccountId,
      targetRoutineId: record.targetRoutineId,
      requestId: record.requestId,
      correlationId: record.correlationId
    })
    return true
  }

  /**
   * Actively sweeps all accepted runs past their `expiresAtMs` deadline and degrades them to `timed_out`.
   */
  checkTimeouts(nowMs = this.now()): GrokRoutineRunView[] {
    const expired: GrokRoutineRunView[] = []
    for (const record of this.runs.values()) {
      if (this.evaluateTimeoutIfNeeded(record, nowMs)) {
        expired.push(this.toRunView(record))
      }
    }
    return expired
  }

  getRun(requestId: string, scope: { tenantId: string; accountId?: string }): GrokRoutineRunView {
    const record = this.runs.get(requestId)
    if (!record) {
      throw new HubError('NOT_FOUND', 'Unknown Grok routine requestId', 404, {
        bridgeCode: 'REQUEST_NOT_FOUND'
      })
    }
    if (record.tenantId !== scope.tenantId) {
      throw new HubError('FORBIDDEN', 'Cross-tenant access to routine run is forbidden', 403, {
        bridgeCode: 'CROSS_TENANT_FORBIDDEN'
      })
    }
    if (scope.accountId && record.accountId !== scope.accountId && record.targetAccountId !== scope.accountId) {
      throw new HubError('FORBIDDEN', 'Cross-account access to routine run is forbidden', 403, {
        bridgeCode: 'ACCOUNT_MISMATCH'
      })
    }
    this.evaluateTimeoutIfNeeded(record, this.now())
    return this.toRunView(record)
  }

  /**
   * Cancels an in-flight `accepted` run locally.
   * Honest capability boundary: Grok Routine Triggers Webhook has no remote cancellation API,
   * so cancellation marks the run `cancelled` (`local_wait_aborted`) and rejects late callbacks.
   */
  cancelRun(
    requestId: string,
    scope: { tenantId: string; accountId: string; actorId: string; reason?: string }
  ): GrokRoutineRunView {
    const record = this.runs.get(requestId)
    if (!record) {
      throw new HubError('NOT_FOUND', 'Unknown Grok routine requestId', 404, {
        bridgeCode: 'REQUEST_NOT_FOUND'
      })
    }
    if (record.tenantId !== scope.tenantId) {
      throw new HubError('FORBIDDEN', 'Cross-tenant cancellation is forbidden', 403, {
        bridgeCode: 'CROSS_TENANT_FORBIDDEN'
      })
    }
    if (record.accountId !== scope.accountId && record.targetAccountId !== scope.accountId) {
      throw new HubError('FORBIDDEN', 'Cross-account cancellation is forbidden', 403, {
        bridgeCode: 'ACCOUNT_MISMATCH'
      })
    }
    const nowMs = this.now()
    this.evaluateTimeoutIfNeeded(record, nowMs)

    if (record.status === 'cancelled') {
      return this.toRunView(record)
    }
    if (record.status !== 'accepted') {
      throw new HubError(
        'CONFLICT',
        `Cannot cancel routine run in terminal state "${record.status}"`,
        409,
        { bridgeCode: 'RUN_ALREADY_TERMINAL', currentStatus: record.status }
      )
    }

    record.status = 'cancelled'
    record.awaitingMcpCallback = false
    record.cancelledAtMs = nowMs
    record.updatedAtMs = nowMs
    record.cancelledBy = assertSafeIdentifier(scope.actorId, 'actorId')
    record.cancellationMode = 'local_wait_aborted'
    record.cancellationReason = scope.reason
      ? sanitizeSafeErrorText(scope.reason, this.knownSecretsForRedaction)
      : 'Cancelled by caller'

    this.appendAudit({
      action: 'run.cancelled',
      outcome: 'allow',
      reasonCode: 'RUN_CANCELLED',
      httpStatus: 200,
      tenantId: record.tenantId,
      accountId: record.accountId,
      targetAccountId: record.targetAccountId,
      targetRoutineId: record.targetRoutineId,
      requestId: record.requestId,
      correlationId: record.correlationId
    })

    return this.toRunView(record)
  }

  /**
   * Phase 1 — Trigger a Grok Routine via authorized Webhook POST.
   * HTTP 200 / 202 strictly models the run as `accepted` (awaiting async MCP callback).
   */
  async triggerRoutine(input: TriggerGrokRoutineInput): Promise<TriggerGrokRoutineResult> {
    const tenantId = assertSafeIdentifier(input.tenantId, 'tenantId')
    const accountId = assertSafeIdentifier(input.accountId, 'accountId')
    const actorId = assertSafeIdentifier(input.actorId, 'actorId')
    const targetRoutineId = assertSafeIdentifier(input.targetRoutineId, 'targetRoutineId')
    const targetAccountId = input.targetAccountId
      ? assertSafeIdentifier(input.targetAccountId, 'targetAccountId')
      : accountId
    const sourceBotId = input.sourceBotId ? assertSafeIdentifier(input.sourceBotId, 'sourceBotId') : undefined

    if (!isValidIdempotencyKey(input.idempotencyKey)) {
      throw new HubError('INVALID_INPUT', 'Invalid or missing idempotencyKey', 400, {
        bridgeCode: 'INVALID_INPUT'
      })
    }
    if (typeof input.prompt !== 'string' || input.prompt.trim().length === 0) {
      throw new HubError('INVALID_INPUT', 'Trigger prompt must be a non-empty string', 400, {
        bridgeCode: 'INVALID_INPUT'
      })
    }

    // Track caller-supplied trigger credentials for redaction only (never stored in runs or logs)
    const callSecrets = [...this.knownSecretsForRedaction]
    if (input.auth?.bearerToken) callSecrets.push(input.auth.bearerToken)
    if (input.auth?.signingSecret) callSecrets.push(input.auth.signingSecret)

    // 1. Secret leak guard on prompt / contextSummary / metadata
    try {
      assertNoSecrets(input.prompt, input.metadata)
      assertNoExtraSecretsInString(input.prompt, callSecrets)
      if (input.contextSummary) {
        assertNoSecrets(input.contextSummary)
        assertNoExtraSecretsInString(input.contextSummary, callSecrets)
      }
      if (input.metadata) {
        assertNoExtraSecretsInString(canonicalJson(input.metadata), callSecrets)
      }
    } catch (err) {
      this.appendAudit({
        action: 'trigger.secret_blocked',
        outcome: 'deny',
        reasonCode: 'SECRET_REJECTED',
        httpStatus: 422,
        tenantId,
        accountId,
        targetAccountId,
        targetRoutineId
      })
      throw err
    }

    // 2. SSRF & official domain whitelist check
    let validatedUrl: ValidatedWebhookUrl
    try {
      validatedUrl = validateGrokWebhookUrl(input.webhookUrl, {
        allowLoopbackStub: this.allowLoopbackStub,
        allowedOfficialHosts: this.allowedOfficialHosts
      })
    } catch (err) {
      const hubErr = err instanceof HubError ? err : new HubError('INVALID_INPUT', 'Invalid webhook URL', 400)
      const bridgeCode =
        (hubErr.details?.bridgeCode as GrokRoutineBridgeReasonCode | undefined) ??
        (hubErr.code === 'URL_TOKEN_FORBIDDEN' ? 'URL_TOKEN_FORBIDDEN' : 'SSRF_BLOCKED')
      this.appendAudit({
        action: 'trigger.ssrf_blocked',
        outcome: 'deny',
        reasonCode: bridgeCode,
        httpStatus: hubErr.status,
        tenantId,
        accountId,
        targetAccountId,
        targetRoutineId
      })
      throw hubErr
    }

    // 3. Anti-loop & maxDepth enforcement via correlationChain
    const incomingChain = (input.correlationChain ?? (sourceBotId ? [sourceBotId] : [])).map((node) =>
      assertSafeIdentifier(node, 'correlationChain entry')
    )
    const targetNodeKey = `${targetAccountId}:${targetRoutineId}`
    if (
      (sourceBotId && (sourceBotId === targetRoutineId || sourceBotId === targetNodeKey)) ||
      incomingChain.includes(targetRoutineId) ||
      incomingChain.includes(targetNodeKey)
    ) {
      this.appendAudit({
        action: 'trigger.loop_blocked',
        outcome: 'deny',
        reasonCode: 'LOOP_DETECTED',
        httpStatus: 403,
        tenantId,
        accountId,
        targetAccountId,
        targetRoutineId
      })
      throw new HubError(
        'FORBIDDEN',
        'Blocked cyclic or self-referential Grok routine trigger in correlationChain',
        403,
        { bridgeCode: 'LOOP_DETECTED', targetRoutineId }
      )
    }

    const nextChain = [...incomingChain, targetNodeKey]
    const nextDepth = nextChain.length
    if (nextDepth > this.maxDepth) {
      this.appendAudit({
        action: 'trigger.loop_blocked',
        outcome: 'deny',
        reasonCode: 'MAX_DEPTH_EXCEEDED',
        httpStatus: 403,
        tenantId,
        accountId,
        targetAccountId,
        targetRoutineId
      })
      throw new HubError(
        'FORBIDDEN',
        `Grok routine trigger depth ${nextDepth} exceeds maximum allowed depth ${this.maxDepth}`,
        403,
        { bridgeCode: 'MAX_DEPTH_EXCEEDED', depth: nextDepth, maxDepth: this.maxDepth }
      )
    }

    // 4. Trigger idempotency check (same key + same payload => reuse; same key + different payload => 409)
    const idempScopeKey = `${tenantId}::${accountId}::${input.idempotencyKey}`
    const fingerprint = sha256Hex(
      canonicalJson({
        targetRoutineId,
        targetAccountId,
        webhookUrl: validatedUrl.normalizedUrl,
        prompt: input.prompt,
        contextSummary: input.contextSummary ?? null,
        metadata: input.metadata ?? null,
        explicitCorrelationId: input.correlationId ?? null,
        correlationChain: incomingChain
      })
    )

    const existingIdemp = this.triggerIdempotency.get(idempScopeKey)
    if (existingIdemp) {
      if (!constantTimeEqualStrings(existingIdemp.fingerprint, fingerprint)) {
        this.appendAudit({
          action: 'trigger.idempotency_conflict',
          outcome: 'deny',
          reasonCode: 'TRIGGER_IDEMPOTENCY_CONFLICT',
          httpStatus: 409,
          tenantId,
          accountId,
          targetAccountId,
          targetRoutineId,
          requestId: existingIdemp.requestId
        })
        throw new HubError(
          'IDEMPOTENCY_CONFLICT',
          'Idempotency key was already used with different trigger parameters',
          409,
          { bridgeCode: 'TRIGGER_IDEMPOTENCY_CONFLICT', existingRequestId: existingIdemp.requestId }
        )
      }
      const existingRun = this.runs.get(existingIdemp.requestId)
      if (existingRun) {
        this.evaluateTimeoutIfNeeded(existingRun, this.now())
        this.appendAudit({
          action: 'trigger.deduplicated',
          outcome: 'allow',
          reasonCode: 'OK',
          httpStatus: existingRun.webhookHttpStatus,
          tenantId,
          accountId,
          targetAccountId,
          targetRoutineId,
          requestId: existingRun.requestId,
          correlationId: existingRun.correlationId
        })
        return {
          run: this.toRunView(existingRun),
          deduplicated: true,
          webhookHttpStatus: existingRun.webhookHttpStatus
        }
      }
    }

    // 5. Per-target & per-account rate limiting (429; narrower target bucket checked first so rejected target calls do not burn broader account quota)
    try {
      this.targetRateLimiter.consume(`target:${tenantId}:${targetAccountId}:${targetRoutineId}`)
      this.accountRateLimiter.consume(`acct:${tenantId}:${accountId}`)
    } catch (err) {
      this.appendAudit({
        action: 'trigger.rate_limited',
        outcome: 'deny',
        reasonCode: 'RATE_LIMITED',
        httpStatus: 429,
        tenantId,
        accountId,
        targetAccountId,
        targetRoutineId
      })
      throw err
    }

    // 6. Safety gate against accidental live calls to real Grok without explicit authorization
    if (!validatedUrl.isLoopbackStub && !this.allowLiveExternalRequests && !this.hasCustomFetch) {
      this.appendAudit({
        action: 'trigger.rejected',
        outcome: 'deny',
        reasonCode: 'LIVE_EXTERNAL_CALL_DISABLED',
        httpStatus: 403,
        tenantId,
        accountId,
        targetAccountId,
        targetRoutineId
      })
      throw new HubError(
        'FORBIDDEN',
        'Live external Grok routine calls are disabled without explicit real Grok authorization',
        403,
        { bridgeCode: 'LIVE_EXTERNAL_CALL_DISABLED' }
      )
    }

    // 7. Build Webhook JSON wire payload & enforce <= 1 MiB body size limit
    const nowMs = this.now()
    const requestId = `grq_${generateUuidV7(nowMs)}`
    const correlationId = input.correlationId
      ? assertSafeIdentifier(input.correlationId, 'correlationId')
      : `corr_${generateUuidV7(nowMs)}`

    const wirePayload: GrokRoutineWebhookWirePayload = {
      schemaVersion: GROK_ROUTINE_TRIGGER_SCHEMA_VERSION,
      requestId,
      correlationId,
      idempotencyKey: input.idempotencyKey,
      routineId: targetRoutineId,
      accountId: targetAccountId,
      correlationChain: nextChain,
      depth: nextDepth,
      maxDepth: this.maxDepth,
      callbackTool: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
      prompt: input.prompt,
      ...(input.contextSummary ? { contextSummary: input.contextSummary } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      sentAt: new Date(nowMs).toISOString()
    }

    const rawBody = JSON.stringify(wirePayload)
    const bodyBytes = Buffer.byteLength(rawBody, 'utf8')
    if (bodyBytes > this.maxWebhookBodyBytes) {
      this.appendAudit({
        action: 'trigger.rejected',
        outcome: 'deny',
        reasonCode: 'PAYLOAD_TOO_LARGE',
        httpStatus: 413,
        tenantId,
        accountId,
        targetAccountId,
        targetRoutineId,
        requestId,
        correlationId
      })
      throw new HubError(
        'INVALID_INPUT',
        `Webhook payload size (${bodyBytes} bytes) exceeds limit (${this.maxWebhookBodyBytes} bytes)`,
        413,
        { bridgeCode: 'PAYLOAD_TOO_LARGE', bodyBytes, maxBytes: this.maxWebhookBodyBytes }
      )
    }

    // 8. Assemble outbound headers (Bearer + Standard Webhooks HMAC-SHA256)
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'idempotency-key': input.idempotencyKey,
      'x-botark-request-id': requestId,
      'x-botark-correlation-id': correlationId
    }
    if (input.auth?.bearerToken) {
      headers.authorization = `Bearer ${input.auth.bearerToken}`
    }
    if (input.auth?.signingSecret) {
      const sigHeaders = signStandardWebhook({
        webhookId: `msg_${generateUuidV7(nowMs)}`,
        timestampSec: Math.floor(nowMs / 1000),
        rawBody,
        secret: input.auth.signingSecret
      })
      headers['webhook-id'] = sigHeaders['webhook-id']
      headers['webhook-timestamp'] = sigHeaders['webhook-timestamp']
      headers['webhook-signature'] = sigHeaders['webhook-signature']
    }

    // 9. Execute POST with redirect: 'manual' (prevents 3xx SSRF redirect)
    const response = await this.fetchImpl(validatedUrl.normalizedUrl, {
      method: 'POST',
      headers,
      body: rawBody,
      redirect: 'manual'
    })

    if (response.status >= 300 && response.status < 400) {
      this.appendAudit({
        action: 'trigger.ssrf_blocked',
        outcome: 'deny',
        reasonCode: 'REDIRECT_BLOCKED',
        httpStatus: 403,
        tenantId,
        accountId,
        targetAccountId,
        targetRoutineId,
        requestId,
        correlationId
      })
      throw new HubError('FORBIDDEN', 'Webhook HTTP redirects are blocked for SSRF protection', 403, {
        bridgeCode: 'REDIRECT_BLOCKED',
        upstreamStatus: response.status
      })
    }

    if (response.status === 401 || response.status === 403) {
      this.appendAudit({
        action: 'trigger.rejected',
        outcome: 'deny',
        reasonCode: 'WEBHOOK_AUTH_REJECTED',
        httpStatus: 401,
        tenantId,
        accountId,
        targetAccountId,
        targetRoutineId,
        requestId,
        correlationId
      })
      throw new HubError(
        'UNAUTHORIZED',
        `Routine trigger webhook rejected authorization (HTTP ${response.status})`,
        401,
        { bridgeCode: 'WEBHOOK_AUTH_REJECTED', upstreamStatus: response.status }
      )
    }

    if (response.status === 429) {
      this.appendAudit({
        action: 'trigger.rate_limited',
        outcome: 'deny',
        reasonCode: 'UPSTREAM_RATE_LIMITED',
        httpStatus: 429,
        tenantId,
        accountId,
        targetAccountId,
        targetRoutineId,
        requestId,
        correlationId
      })
      throw new HubError('RATE_LIMITED', 'Routine trigger webhook returned HTTP 429 rate limit', 429, {
        bridgeCode: 'UPSTREAM_RATE_LIMITED',
        upstreamStatus: 429
      })
    }

    if (response.status !== 200 && response.status !== 202) {
      const sanitizedSnippet = response.bodyText
        ? sanitizeSafeErrorText(response.bodyText, callSecrets)
        : ''
      this.appendAudit({
        action: 'trigger.rejected',
        outcome: 'deny',
        reasonCode: 'WEBHOOK_REJECTED',
        httpStatus: response.status >= 500 ? 502 : response.status,
        tenantId,
        accountId,
        targetAccountId,
        targetRoutineId,
        requestId,
        correlationId
      })
      throw new HubError(
        'CONFLICT',
        `Routine trigger webhook failed with HTTP ${response.status}${sanitizedSnippet ? `: ${sanitizedSnippet}` : ''}`,
        response.status >= 500 ? 502 : response.status,
        { bridgeCode: 'WEBHOOK_REJECTED', upstreamStatus: response.status }
      )
    }

    // 10. HTTP 200 / 202 strictly models `accepted` (waiting for async MCP callback)
    const timeoutMs = Math.max(50, Math.floor(input.timeoutMs ?? this.defaultTimeoutMs))
    const acceptedAtMs = this.now()
    const record: InternalRunRecord = {
      requestId,
      correlationId,
      idempotencyKey: input.idempotencyKey,
      tenantId,
      accountId,
      actorId,
      targetAccountId,
      targetRoutineId,
      sourceBotId,
      status: 'accepted',
      awaitingMcpCallback: true,
      webhookHttpStatus: response.status,
      correlationChain: nextChain,
      depth: nextDepth,
      maxDepth: this.maxDepth,
      createdAtMs: acceptedAtMs,
      updatedAtMs: acceptedAtMs,
      expiresAtMs: acceptedAtMs + timeoutMs,
      callbackAppliedCount: 0,
      lateCallbackCount: 0
    }

    this.runs.set(requestId, record)
    this.triggerIdempotency.set(idempScopeKey, { fingerprint, requestId })

    this.appendAudit({
      action: 'trigger.accepted',
      outcome: 'allow',
      reasonCode: 'OK',
      httpStatus: response.status,
      tenantId,
      accountId,
      targetAccountId,
      targetRoutineId,
      requestId,
      correlationId
    })

    return {
      run: this.toRunView(record),
      deduplicated: false,
      webhookHttpStatus: response.status
    }
  }

  private authenticateCallback(auth: McpCallbackAuthContext): InternalCredentialRecord {
    // 1. Reject credentials in URL query parameters (`401 URL_TOKEN_FORBIDDEN`)
    if (auth.urlSearchParams) {
      try {
        assertNoUrlQueryToken(auth.urlSearchParams)
        const extra = hasForbiddenQuerySecret(auth.urlSearchParams)
        if (extra) {
          throw new HubError(
            'URL_TOKEN_FORBIDDEN',
            `Credentials in URL query parameter "?${extra}=" are forbidden; use Authorization header`,
            401,
            { bridgeCode: 'URL_TOKEN_FORBIDDEN' }
          )
        }
      } catch (err) {
        this.appendAudit({
          action: 'callback.auth_failed',
          outcome: 'deny',
          reasonCode: 'URL_TOKEN_FORBIDDEN',
          httpStatus: 401
        })
        throw err
      }
    }

    // 2. Constant-time Bearer token lookup
    const presentedToken = extractBearerToken(auth.authorizationHeader)
    if (!presentedToken) {
      this.appendAudit({
        action: 'callback.auth_failed',
        outcome: 'deny',
        reasonCode: 'UNAUTHORIZED',
        httpStatus: 401
      })
      throw new HubError('UNAUTHORIZED', 'Missing or malformed Bearer authorization header', 401, {
        bridgeCode: 'UNAUTHORIZED'
      })
    }

    let matched: InternalCredentialRecord | null = null
    for (const cred of this.credentials) {
      if (constantTimeTokenEqual(presentedToken, cred.tokenSha256Hex)) {
        matched = cred
      }
    }

    if (!matched || matched.revoked) {
      this.appendAudit({
        action: 'callback.auth_failed',
        outcome: 'deny',
        reasonCode: 'UNAUTHORIZED',
        httpStatus: 401,
        tokenId: matched?.tokenId
      })
      throw new HubError('UNAUTHORIZED', 'Callback Bearer token is invalid or revoked', 401, {
        bridgeCode: 'UNAUTHORIZED'
      })
    }

    return matched
  }

  /**
   * Phase 2 — Handle an asynchronous official MCP callback tool invocation (`botark_grok_routine_callback`).
   */
  handleMcpCallback(
    input: GrokRoutineMcpCallbackInput,
    auth: McpCallbackAuthContext
  ): HandleMcpCallbackResult {
    // 1. Authenticate Bearer token & forbid query tokens
    const cred = this.authenticateCallback(auth)

    // 2. Verify Standard Webhooks HMAC-SHA256 signature & replay window when required or supplied
    const hasSignatureHeaders = Boolean(auth.webhookId || auth.webhookTimestamp || auth.webhookSignature)
    if (this.requireCallbackSignature || (hasSignatureHeaders && this.callbackSigningSecrets.length > 0)) {
      if (this.callbackSigningSecrets.length === 0) {
        this.appendAudit({
          action: 'callback.signature_invalid',
          outcome: 'deny',
          reasonCode: 'SIGNATURE_INVALID',
          httpStatus: 401,
          tenantId: cred.tenantId,
          tokenId: cred.tokenId
        })
        throw new HubError('SIGNATURE_INVALID', 'Callback signing secret is not configured', 401, {
          bridgeCode: 'SIGNATURE_INVALID'
        })
      }
      const rawBody = auth.rawBody ?? canonicalJson(input)
      try {
        verifyStandardWebhookSignature({
          webhookId: auth.webhookId,
          webhookTimestamp: auth.webhookTimestamp,
          webhookSignature: auth.webhookSignature,
          rawBody,
          secrets: this.callbackSigningSecrets,
          replayGuard: this.replayGuard,
          replayScope: `mcp-cb:${cred.tenantId}:${cred.tokenId}`,
          maxClockSkewSec: this.replayWindowSec,
          nowMs: this.now()
        })
      } catch (err) {
        const hubErr = err instanceof HubError ? err : new HubError('SIGNATURE_INVALID', 'Invalid signature', 401)
        const isReplay = hubErr.code === 'REPLAY_DETECTED'
        this.appendAudit({
          action: isReplay ? 'callback.replay_blocked' : 'callback.signature_invalid',
          outcome: 'deny',
          reasonCode: isReplay ? 'REPLAY_DETECTED' : 'SIGNATURE_INVALID',
          httpStatus: 401,
          tenantId: cred.tenantId,
          tokenId: cred.tokenId
        })
        throw hubErr
      }
    }

    // 3. Callback rate limiting
    try {
      this.callbackRateLimiter.consume(`cb:${cred.tenantId}:${cred.tokenId}`)
    } catch (err) {
      this.appendAudit({
        action: 'callback.rate_limited',
        outcome: 'deny',
        reasonCode: 'RATE_LIMITED',
        httpStatus: 429,
        tenantId: cred.tenantId,
        tokenId: cred.tokenId
      })
      throw err
    }

    // 4. Validate callback schema fields
    const requestId = assertSafeIdentifier(input.requestId, 'requestId')
    const correlationId = assertSafeIdentifier(input.correlationId, 'correlationId')
    const accountId = assertSafeIdentifier(input.accountId, 'accountId')
    const targetRoutineId = assertSafeIdentifier(input.targetRoutineId, 'targetRoutineId')
    if (!isValidIdempotencyKey(input.callbackIdempotencyKey)) {
      throw new HubError('INVALID_INPUT', 'Invalid or missing callbackIdempotencyKey', 400, {
        bridgeCode: 'INVALID_INPUT'
      })
    }
    if (input.outcome !== 'completed' && input.outcome !== 'failed') {
      throw new HubError('INVALID_INPUT', 'Callback outcome must be "completed" or "failed"', 400, {
        bridgeCode: 'INVALID_INPUT'
      })
    }

    // 5. Secret leak scan on incoming callback result / error payload
    try {
      if (input.result) {
        assertNoSecrets(input.result.text, input.result.structured)
        assertNoExtraSecretsInString(input.result.text, this.knownSecretsForRedaction)
        if (input.result.structured) {
          assertNoExtraSecretsInString(canonicalJson(input.result.structured), this.knownSecretsForRedaction)
        }
      }
      if (input.error) {
        assertNoSecrets(input.error.message)
        assertNoExtraSecretsInString(input.error.message, this.knownSecretsForRedaction)
      }
    } catch (err) {
      this.appendAudit({
        action: 'callback.secret_blocked',
        outcome: 'deny',
        reasonCode: 'SECRET_REJECTED',
        httpStatus: 422,
        tenantId: cred.tenantId,
        accountId,
        targetRoutineId,
        requestId,
        correlationId,
        tokenId: cred.tokenId
      })
      throw err
    }

    // 6. Lookup run by requestId (`404` if unknown)
    const record = this.runs.get(requestId)
    if (!record) {
      this.appendAudit({
        action: 'callback.not_found',
        outcome: 'deny',
        reasonCode: 'REQUEST_NOT_FOUND',
        httpStatus: 404,
        tenantId: cred.tenantId,
        accountId,
        targetRoutineId,
        requestId,
        correlationId,
        tokenId: cred.tokenId
      })
      throw new HubError('NOT_FOUND', 'Unknown Grok routine requestId', 404, {
        bridgeCode: 'REQUEST_NOT_FOUND'
      })
    }

    // 7. Strict principal, tenant, account, routine & correlationId binding (`403`)
    if (record.tenantId !== cred.tenantId) {
      this.appendAudit({
        action: 'callback.forbidden',
        outcome: 'deny',
        reasonCode: 'CROSS_TENANT_FORBIDDEN',
        httpStatus: 403,
        tenantId: cred.tenantId,
        accountId,
        targetRoutineId,
        requestId,
        correlationId,
        tokenId: cred.tokenId
      })
      throw new HubError('FORBIDDEN', 'Callback token tenant does not match routine run tenant', 403, {
        bridgeCode: 'CROSS_TENANT_FORBIDDEN'
      })
    }

    if (cred.allowedAccountIds && !cred.allowedAccountIds.has(record.targetAccountId)) {
      this.appendAudit({
        action: 'callback.forbidden',
        outcome: 'deny',
        reasonCode: 'ACCOUNT_SCOPE_FORBIDDEN',
        httpStatus: 403,
        tenantId: cred.tenantId,
        accountId,
        targetAccountId: record.targetAccountId,
        targetRoutineId,
        requestId,
        correlationId,
        tokenId: cred.tokenId
      })
      throw new HubError('FORBIDDEN', 'Callback token is not authorized for this account', 403, {
        bridgeCode: 'ACCOUNT_SCOPE_FORBIDDEN'
      })
    }

    if (cred.allowedRoutineIds && !cred.allowedRoutineIds.has(record.targetRoutineId)) {
      this.appendAudit({
        action: 'callback.forbidden',
        outcome: 'deny',
        reasonCode: 'ROUTINE_MISMATCH',
        httpStatus: 403,
        tenantId: cred.tenantId,
        accountId,
        targetAccountId: record.targetAccountId,
        targetRoutineId,
        requestId,
        correlationId,
        tokenId: cred.tokenId
      })
      throw new HubError('FORBIDDEN', 'Callback token is not authorized for this routine', 403, {
        bridgeCode: 'ROUTINE_MISMATCH'
      })
    }

    if (accountId !== record.targetAccountId) {
      this.appendAudit({
        action: 'callback.forbidden',
        outcome: 'deny',
        reasonCode: 'ACCOUNT_MISMATCH',
        httpStatus: 403,
        tenantId: cred.tenantId,
        accountId,
        targetAccountId: record.targetAccountId,
        targetRoutineId,
        requestId,
        correlationId,
        tokenId: cred.tokenId
      })
      throw new HubError('FORBIDDEN', 'Callback accountId does not match target routine account', 403, {
        bridgeCode: 'ACCOUNT_MISMATCH'
      })
    }

    if (targetRoutineId !== record.targetRoutineId) {
      this.appendAudit({
        action: 'callback.forbidden',
        outcome: 'deny',
        reasonCode: 'ROUTINE_MISMATCH',
        httpStatus: 403,
        tenantId: cred.tenantId,
        accountId,
        targetAccountId: record.targetAccountId,
        targetRoutineId,
        requestId,
        correlationId,
        tokenId: cred.tokenId
      })
      throw new HubError('FORBIDDEN', 'Callback targetRoutineId does not match accepted routine', 403, {
        bridgeCode: 'ROUTINE_MISMATCH'
      })
    }

    if (correlationId !== record.correlationId) {
      this.appendAudit({
        action: 'callback.forbidden',
        outcome: 'deny',
        reasonCode: 'CORRELATION_MISMATCH',
        httpStatus: 403,
        tenantId: cred.tenantId,
        accountId,
        targetAccountId: record.targetAccountId,
        targetRoutineId,
        requestId,
        correlationId,
        tokenId: cred.tokenId
      })
      throw new HubError('FORBIDDEN', 'Callback correlationId does not match accepted routine run', 403, {
        bridgeCode: 'CORRELATION_MISMATCH'
      })
    }

    // 8. Validate outcome-specific body before state transition
    const normalizedResult: GrokRoutineResultPayload | undefined =
      input.outcome === 'completed'
        ? (() => {
            if (!input.result || typeof input.result.text !== 'string' || input.result.text.trim().length === 0) {
              throw new HubError('INVALID_INPUT', 'Completed callback requires non-empty result.text', 400, {
                bridgeCode: 'INVALID_INPUT'
              })
            }
            return {
              text: input.result.text,
              ...(input.result.structured ? { structured: structuredClone(input.result.structured) } : {}),
              ...(input.result.citations ? { citations: [...input.result.citations] } : {}),
              ...(input.result.providerRunId ? { providerRunId: input.result.providerRunId } : {})
            }
          })()
        : undefined

    const normalizedError: GrokRoutineErrorPayload | undefined =
      input.outcome === 'failed'
        ? (() => {
            if (
              !input.error ||
              typeof input.error.code !== 'string' ||
              input.error.code.trim().length === 0 ||
              typeof input.error.message !== 'string' ||
              input.error.message.trim().length === 0
            ) {
              throw new HubError('INVALID_INPUT', 'Failed callback requires non-empty error.code and error.message', 400, {
                bridgeCode: 'INVALID_INPUT'
              })
            }
            return {
              code: input.error.code.trim().slice(0, 80),
              message: sanitizeSafeErrorText(input.error.message, this.knownSecretsForRedaction),
              retryable: input.error.retryable === true
            }
          })()
        : undefined

    const callbackDigest = sha256Hex(
      canonicalJson({
        outcome: input.outcome,
        result: normalizedResult ?? null,
        error: normalizedError ?? null
      })
    )

    // 9. Lazy timeout evaluation before accepting callback
    const nowMs = this.now()
    this.evaluateTimeoutIfNeeded(record, nowMs)

    if (record.status === 'timed_out') {
      record.lateCallbackCount += 1
      record.updatedAtMs = nowMs
      this.appendAudit({
        action: 'callback.late_rejected',
        outcome: 'deny',
        reasonCode: 'RUN_TIMED_OUT',
        httpStatus: 409,
        tenantId: record.tenantId,
        accountId: record.accountId,
        targetAccountId: record.targetAccountId,
        targetRoutineId: record.targetRoutineId,
        requestId: record.requestId,
        correlationId: record.correlationId,
        tokenId: cred.tokenId
      })
      throw new HubError(
        'CONFLICT',
        'Routine run already timed out; late MCP callback cannot fabricate completion',
        409,
        { bridgeCode: 'RUN_TIMED_OUT' }
      )
    }

    if (record.status === 'cancelled') {
      record.lateCallbackCount += 1
      record.updatedAtMs = nowMs
      this.appendAudit({
        action: 'callback.late_rejected',
        outcome: 'deny',
        reasonCode: 'RUN_CANCELLED',
        httpStatus: 409,
        tenantId: record.tenantId,
        accountId: record.accountId,
        targetAccountId: record.targetAccountId,
        targetRoutineId: record.targetRoutineId,
        requestId: record.requestId,
        correlationId: record.correlationId,
        tokenId: cred.tokenId
      })
      throw new HubError(
        'CONFLICT',
        'Routine run was already cancelled; late MCP callback rejected',
        409,
        { bridgeCode: 'RUN_CANCELLED' }
      )
    }

    // 10. Duplicate callback idempotency & conflict rejection on already-terminal runs
    if (record.status === 'completed' || record.status === 'failed') {
      if (record.callbackPayloadDigest && constantTimeEqualStrings(record.callbackPayloadDigest, callbackDigest)) {
        this.appendAudit({
          action: 'callback.deduplicated',
          outcome: 'allow',
          reasonCode: 'OK',
          httpStatus: 200,
          tenantId: record.tenantId,
          accountId: record.accountId,
          targetAccountId: record.targetAccountId,
          targetRoutineId: record.targetRoutineId,
          requestId: record.requestId,
          correlationId: record.correlationId,
          tokenId: cred.tokenId
        })
        return { run: this.toRunView(record), deduplicated: true }
      }
      this.appendAudit({
        action: 'callback.conflict',
        outcome: 'deny',
        reasonCode: 'CALLBACK_PAYLOAD_CONFLICT',
        httpStatus: 409,
        tenantId: record.tenantId,
        accountId: record.accountId,
        targetAccountId: record.targetAccountId,
        targetRoutineId: record.targetRoutineId,
        requestId: record.requestId,
        correlationId: record.correlationId,
        tokenId: cred.tokenId
      })
      throw new HubError(
        'IDEMPOTENCY_CONFLICT',
        'Routine run already terminated with a different callback payload',
        409,
        { bridgeCode: 'CALLBACK_PAYLOAD_CONFLICT', currentStatus: record.status }
      )
    }

    // 11. Commit terminal callback transition
    record.status = input.outcome
    record.awaitingMcpCallback = false
    record.completedAtMs =
      typeof input.completedAtMs === 'number' && Number.isFinite(input.completedAtMs)
        ? Math.floor(input.completedAtMs)
        : nowMs
    record.updatedAtMs = nowMs
    record.callbackIdempotencyKey = input.callbackIdempotencyKey
    record.callbackPayloadDigest = callbackDigest
    record.callbackAppliedCount += 1
    if (input.outcome === 'completed') {
      record.result = normalizedResult
      record.error = undefined
    } else {
      record.error = normalizedError
      record.result = undefined
    }

    this.appendAudit({
      action: input.outcome === 'completed' ? 'callback.completed' : 'callback.failed',
      outcome: 'allow',
      reasonCode: 'OK',
      httpStatus: 200,
      tenantId: record.tenantId,
      accountId: record.accountId,
      targetAccountId: record.targetAccountId,
      targetRoutineId: record.targetRoutineId,
      requestId: record.requestId,
      correlationId: record.correlationId,
      tokenId: cred.tokenId
    })

    return { run: this.toRunView(record), deduplicated: false }
  }
}

// ---------------------------------------------------------------------------
// 8. Loopback Synthetic Streamable HTTP MCP Callback Server (`127.0.0.1:0` ONLY)
// ---------------------------------------------------------------------------

export interface LoopbackMcpCallbackServerHandle {
  readonly baseUrl: string
  readonly mcpUrl: string
  readonly port: number
  close(): Promise<void>
}

async function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      throw new HubError('INVALID_INPUT', `Request body exceeds ${maxBytes} bytes limit`, 413, {
        bridgeCode: 'PAYLOAD_TOO_LARGE'
      })
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  })
  res.end(JSON.stringify(body))
}

/**
 * Starts a local loopback-only (`127.0.0.1:0`) synthetic Streamable HTTP MCP JSON-RPC 2.0 server
 * backed by `GrokRoutineBridge`. Strictly refuses non-loopback binds to enforce the zero-public-port rule.
 */
export async function startLoopbackGrokMcpCallbackServer(
  bridge: GrokRoutineBridge,
  options: { host?: string; maxBodyBytes?: number } = {}
): Promise<LoopbackMcpCallbackServerHandle> {
  const host = options.host ?? '127.0.0.1'
  if (host !== '127.0.0.1' && host !== '::1') {
    throw new HubError(
      'TLS_REQUIRED',
      'Synthetic Grok MCP callback server may only bind to loopback (127.0.0.1 or ::1)',
      403,
      { bridgeCode: 'SSRF_BLOCKED' }
    )
  }

  const maxBodyBytes = options.maxBodyBytes ?? GROK_ROUTINE_MAX_WEBHOOK_BODY_BYTES

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const parsedUrl = new URL(req.url ?? '/', `http://${host}`)

    if (req.method === 'GET' && parsedUrl.pathname === '/healthz') {
      writeJson(res, 200, {
        ok: true,
        service: 'botark-grok-routine-mcp-callback',
        mode: 'loopback-synthetic'
      })
      return
    }

    if (req.method !== 'POST' || parsedUrl.pathname !== '/mcp') {
      writeJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Endpoint not found' } })
      return
    }

    let rawBody: string
    try {
      rawBody = await readBoundedBody(req, maxBodyBytes)
    } catch (err) {
      const hubErr = err instanceof HubError ? err : new HubError('INVALID_INPUT', 'Body read error', 400)
      writeJson(res, hubErr.status, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: hubErr.message, data: { code: hubErr.code } }
      })
      return
    }

    let rpc: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }
    try {
      rpc = JSON.parse(rawBody || '{}') as typeof rpc
    } catch {
      writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON' }
      })
      return
    }

    const rpcId = rpc.id ?? null

    // Enforce URL query token ban before any MCP method executes
    try {
      assertNoUrlQueryToken(parsedUrl.searchParams)
      const extraParam = hasForbiddenQuerySecret(parsedUrl.searchParams)
      if (extraParam) {
        throw new HubError(
          'URL_TOKEN_FORBIDDEN',
          `Credentials in URL query parameter "?${extraParam}=" are forbidden; use Authorization header`,
          401,
          { bridgeCode: 'URL_TOKEN_FORBIDDEN' }
        )
      }
    } catch (err) {
      const hubErr = err instanceof HubError ? err : new HubError('UNAUTHORIZED', 'Unauthorized', 401)
      writeJson(res, hubErr.status, {
        jsonrpc: '2.0',
        id: rpcId,
        error: {
          code: -32001,
          message: hubErr.message,
          data: { code: hubErr.code, bridgeCode: hubErr.details?.bridgeCode }
        }
      })
      return
    }

    if (rpc.method === 'initialize') {
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'botark-grok-routine-mcp-callback', version: '0.1.0' }
        }
      })
      return
    }

    if (rpc.method === 'tools/list') {
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          tools: [GROK_ROUTINE_CALLBACK_MCP_TOOL]
        }
      })
      return
    }

    if (rpc.method === 'tools/call') {
      const toolName = rpc.params?.name
      const args = (rpc.params?.arguments ?? {}) as Partial<GrokRoutineMcpCallbackInput>
      if (toolName !== GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME) {
        writeJson(res, 404, {
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32601, message: `Unknown MCP tool: ${String(toolName ?? '')}` }
        })
        return
      }

      try {
        const authHeader = Array.isArray(req.headers.authorization)
          ? req.headers.authorization[0]
          : req.headers.authorization
        const whId = Array.isArray(req.headers['webhook-id'])
          ? req.headers['webhook-id'][0]
          : req.headers['webhook-id']
        const whTs = Array.isArray(req.headers['webhook-timestamp'])
          ? req.headers['webhook-timestamp'][0]
          : req.headers['webhook-timestamp']
        const whSig = Array.isArray(req.headers['webhook-signature'])
          ? req.headers['webhook-signature'][0]
          : req.headers['webhook-signature']

        const outcome = bridge.handleMcpCallback(args as GrokRoutineMcpCallbackInput, {
          authorizationHeader: authHeader,
          urlSearchParams: parsedUrl.searchParams,
          webhookId: whId,
          webhookTimestamp: whTs,
          webhookSignature: whSig,
          rawBody
        })

        writeJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            content: [{ type: 'text', text: JSON.stringify(outcome) }],
            structuredContent: outcome
          }
        })
      } catch (err) {
        const hubErr =
          err instanceof HubError
            ? err
            : new HubError('INVALID_INPUT', 'Unexpected callback processing error', 500)
        writeJson(res, hubErr.status, {
          jsonrpc: '2.0',
          id: rpcId,
          error: {
            code: -32000 - hubErr.status,
            message: hubErr.message,
            data: {
              code: hubErr.code,
              status: hubErr.status,
              bridgeCode: hubErr.details?.bridgeCode
            }
          }
        })
      }
      return
    }

    writeJson(res, 400, {
      jsonrpc: '2.0',
      id: rpcId,
      error: { code: -32601, message: `Unsupported JSON-RPC method: ${String(rpc.method ?? '')}` }
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, () => resolve())
  })

  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    server.close()
    throw new HubError('INVALID_INPUT', 'Failed to bind loopback MCP callback server', 500)
  }
  const formattedHost = host.includes(':') ? `[${host}]` : host
  const baseUrl = `http://${formattedHost}:${addr.port}`

  return {
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    port: addr.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
  }
}
