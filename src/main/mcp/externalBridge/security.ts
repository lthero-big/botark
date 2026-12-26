import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { PlatformId } from '../../../adapters/types'
import { PLATFORMS } from '../../../adapters/platforms'
import {
  DEFAULT_EXTERNAL_ACTION_POLICIES,
  EXTERNAL_MCP_SCOPES,
  type ExternalActionPolicies,
  type ExternalApprovalDecisionView,
  type ExternalApprovalRequest,
  type ExternalApprovalResolution,
  type ExternalAuthorizedContextSnippet,
  type ExternalBotTarget,
  type ExternalCorrelationChain,
  type ExternalMcpAuditEntry,
  type ExternalMcpAuditInput,
  type ExternalMcpAuthResult,
  type ExternalMcpScope,
  type ExternalPolicyMode,
  type ExternalSanitizedSnippet
} from './types'

export const EXTERNAL_MAX_TASK_CHARS = 16_000
export const EXTERNAL_MAX_SNIPPETS = 5
export const EXTERNAL_MAX_SNIPPET_CHARS = 2_000
export const EXTERNAL_DEFAULT_MAX_LOOP_DEPTH = 3
export const EXTERNAL_DEFAULT_APPROVAL_TIMEOUT_MS = 60_000
export const EXTERNAL_DEFAULT_TOKEN_TTL_MS = 15 * 60 * 1000
export const EXTERNAL_AUDIT_SUMMARY_MAX_CHARS = 160
export const EXTERNAL_AUDIT_MAX_ENTRIES = 500

const VALID_PLATFORM_IDS: ReadonlySet<string> = new Set(PLATFORMS.map((p) => p.id))
const SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g
const QUERY_SECRET_KEYS = new Set(['token', 'access_token', 'bearer', 'api_key', 'apikey', 'auth', 'jwt', 'secret'])

const SECRET_KEY_SOURCE =
  '(?:password|passwd|pwd|secret|token|tunnel[_-]?token|cf[_-]?access[_-]?[a-z0-9_-]*|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?(?:token|id|key)|auth(?:[_-]?token|[_-]?key|orization)?|cookie|set-cookie|bearer|private[_-]?key|client[_-]?secret|otp|passcode|passkey|cvv|cvc)'

const KEY_VALUE_SECRET_RE = new RegExp(
  `(\\b${SECRET_KEY_SOURCE}\\b\\s*[:=]\\s*)(?!\\[REDACTED\\])("[^"]*"|'[^']*'|[^\\s,;&}\\]]+)`,
  'gi'
)
const JSON_KEY_SECRET_RE = new RegExp(
  `(["']${SECRET_KEY_SOURCE}["']\\s*:\\s*)(?!\\[REDACTED\\])("[^"]*"|'[^']*'|[^,\\s}\\]]+)`,
  'gi'
)
const HIGH_CONFIDENCE_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/i,
  /\beyJ[A-Za-z0-9+/=_-]{10,}\.[A-Za-z0-9+/=_-]{10,}(?:\.[A-Za-z0-9+/=_-]{6,})?\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(?:sk|pk|rk|ak|xai|xox[baprs]|ghp|gho|ghu|ghs|ghr|github_pat|glpat|hf)[-_][A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g
]

export function generateScopedToken(): string {
  return randomBytes(32).toString('base64url')
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function constantTimeHashEqual(aHex: string, bHex: string): boolean {
  if (!SHA256_HEX_RE.test(aHex) || !SHA256_HEX_RE.test(bHex)) return false
  const a = Buffer.from(aHex, 'hex')
  const b = Buffer.from(bHex, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

export function extractBearerHeader(header: string | string[] | undefined): string | undefined {
  if (typeof header !== 'string') return undefined
  const match = /^Bearer\s+([A-Za-z0-9._~+/=-]{16,4096})$/i.exec(header.trim())
  return match?.[1]
}

export function canonicalExternalBotId(target: ExternalBotTarget): string {
  return `${target.platformId}:${target.accountId.trim()}:${target.agentId.trim()}`
}

export function parseExternalBotId(raw: unknown): ExternalBotTarget | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 400) return undefined
  const parts = trimmed.split(':')
  if (parts.length !== 3) return undefined
  const [platformId, accountId, agentId] = parts
  if (!platformId || !VALID_PLATFORM_IDS.has(platformId)) return undefined
  if (!accountId || !agentId || !SEGMENT_RE.test(accountId) || !SEGMENT_RE.test(agentId)) return undefined
  return {
    platformId: platformId as PlatformId,
    accountId,
    agentId
  }
}

export function sanitizeExternalTargets(targets: readonly ExternalBotTarget[]): ExternalBotTarget[] {
  const seen = new Set<string>()
  const out: ExternalBotTarget[] = []
  for (const t of targets) {
    if (!VALID_PLATFORM_IDS.has(t.platformId)) continue
    const accountId = t.accountId.trim()
    const agentId = t.agentId.trim()
    if (!SEGMENT_RE.test(accountId) || !SEGMENT_RE.test(agentId)) continue
    const key = canonicalExternalBotId({ platformId: t.platformId, accountId, agentId })
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ platformId: t.platformId, accountId, agentId })
  }
  return out
}

export function intersectExternalTargets(
  ...targetLists: ReadonlyArray<readonly ExternalBotTarget[] | undefined>
): ExternalBotTarget[] {
  const activeLists = targetLists.filter((list): list is readonly ExternalBotTarget[] => list !== undefined)
  if (activeLists.length === 0) return []
  let current = sanitizeExternalTargets(activeLists[0]!)
  for (let i = 1; i < activeLists.length; i++) {
    const allowed = new Set(sanitizeExternalTargets(activeLists[i]!).map(canonicalExternalBotId))
    current = current.filter((t) => allowed.has(canonicalExternalBotId(t)))
  }
  return current
}

/**
 * Resolves a caller-supplied `bot_id` strictly against the caller's live effective allowlist.
 * Accepts canonical `platformId:accountId:agentId`, or a legacy `accountId:agentId` ONLY when
 * it uniquely matches a single bot inside the caller's effective allowlist.
 */
export function resolveAllowedExternalBot(
  rawBotId: unknown,
  effectiveScope: readonly ExternalBotTarget[]
): ExternalBotTarget | undefined {
  if (typeof rawBotId !== 'string') return undefined
  const input = rawBotId.trim()
  if (!input || input.length > 400) return undefined
  for (const target of effectiveScope) {
    if (canonicalExternalBotId(target) === input) {
      return { ...target }
    }
  }
  const legacyMatches = effectiveScope.filter((t) => `${t.accountId}:${t.agentId}` === input)
  if (legacyMatches.length === 1) {
    return { ...legacyMatches[0]! }
  }
  return undefined
}

export function redactExternalSecrets(raw: string): string {
  let out = raw
  for (const pattern of HIGH_CONFIDENCE_SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]')
  }
  out = out.replace(JSON_KEY_SECRET_RE, (_m, prefix: string) => `${prefix}"[REDACTED]"`)
  out = out.replace(KEY_VALUE_SECRET_RE, (_m, prefix: string) => `${prefix}[REDACTED]`)
  return out
}

export function redactExternalSummary(raw: string, maxChars = EXTERNAL_AUDIT_SUMMARY_MAX_CHARS): string {
  const cleaned = redactExternalSecrets(raw.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim())
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, maxChars)}…`
}

export function containsSensitiveSecret(raw: string): boolean {
  for (const pattern of HIGH_CONFIDENCE_SECRET_PATTERNS) {
    pattern.lastIndex = 0
    if (pattern.test(raw)) return true
  }
  JSON_KEY_SECRET_RE.lastIndex = 0
  if (JSON_KEY_SECRET_RE.test(raw)) return true
  KEY_VALUE_SECRET_RE.lastIndex = 0
  if (KEY_VALUE_SECRET_RE.test(raw)) return true
  return false
}

export type ContextValidationResult =
  | { ok: true; task: string; snippets: ExternalSanitizedSnippet[]; totalChars: number }
  | { ok: false; code: 'invalid_task' | 'secret_payload_rejected' | 'unauthorized_context_rejected' | 'invalid_context'; message: string }

export function validateAndTrimExternalContext(
  rawTask: unknown,
  rawSnippets: unknown,
  opts: { maxTaskChars?: number; maxSnippets?: number; maxSnippetChars?: number } = {}
): ContextValidationResult {
  const maxTaskChars = opts.maxTaskChars ?? EXTERNAL_MAX_TASK_CHARS
  const maxSnippets = opts.maxSnippets ?? EXTERNAL_MAX_SNIPPETS
  const maxSnippetChars = opts.maxSnippetChars ?? EXTERNAL_MAX_SNIPPET_CHARS

  if (typeof rawTask !== 'string') {
    return { ok: false, code: 'invalid_task', message: 'task must be a non-empty string.' }
  }
  const task = rawTask.replace(CONTROL_CHARS_RE, ' ').trim()
  if (!task || task.length > maxTaskChars) {
    return {
      ok: false,
      code: 'invalid_task',
      message: `task must be a non-empty string up to ${maxTaskChars} characters.`
    }
  }
  if (containsSensitiveSecret(task)) {
    return {
      ok: false,
      code: 'secret_payload_rejected',
      message: 'Refused to forward credentials, cookies, bearer tokens, or private keys in task payload.'
    }
  }

  const snippets: ExternalSanitizedSnippet[] = []
  let totalChars = task.length
  if (rawSnippets !== undefined) {
    if (!Array.isArray(rawSnippets)) {
      return { ok: false, code: 'invalid_context', message: 'context_snippets must be an array when provided.' }
    }
    if (rawSnippets.length > maxSnippets) {
      return {
        ok: false,
        code: 'invalid_context',
        message: `At most ${maxSnippets} explicitly authorized context snippets are permitted per call.`
      }
    }
    for (let i = 0; i < rawSnippets.length; i++) {
      const item = rawSnippets[i] as Partial<ExternalAuthorizedContextSnippet> | undefined
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, code: 'invalid_context', message: `context_snippets[${i}] must be an object.` }
      }
      // Fail-closed: reject un-authorized private transcript/context forwarding rather than silently passing it.
      if (item.explicitlyAuthorized !== true) {
        return {
          ok: false,
          code: 'unauthorized_context_rejected',
          message: `context_snippets[${i}] is missing explicit user authorization (explicitly_authorized=true). Full private chat transcripts cannot be forwarded by default.`
        }
      }
      const text = typeof item.text === 'string' ? item.text.replace(CONTROL_CHARS_RE, ' ').trim() : ''
      if (!text || text.length > maxSnippetChars) {
        return {
          ok: false,
          code: 'invalid_context',
          message: `context_snippets[${i}].text must be 1..${maxSnippetChars} characters.`
        }
      }
      if (containsSensitiveSecret(text)) {
        return {
          ok: false,
          code: 'secret_payload_rejected',
          message: `context_snippets[${i}] contains credential-like material and was blocked.`
        }
      }
      const id =
        typeof item.id === 'string' && item.id.trim()
          ? item.id.replace(CONTROL_CHARS_RE, '').trim().slice(0, 80)
          : `snippet_${i + 1}`
      const sourceLabel =
        typeof item.sourceLabel === 'string' && item.sourceLabel.trim()
          ? item.sourceLabel.replace(CONTROL_CHARS_RE, ' ').trim().slice(0, 80)
          : 'user_authorized_excerpt'
      snippets.push({ id, sourceLabel, text })
      totalChars += text.length
    }
  }

  return { ok: true, task, snippets, totalChars }
}

export type LoopValidationResult =
  | { ok: true; nextChain: ExternalCorrelationChain }
  | { ok: false; code: 'self_delegation_blocked' | 'delegation_loop_detected' | 'max_depth_exceeded'; message: string }

export function validateCorrelationChain(
  callerBotId: string | undefined,
  targetBotId: string,
  incoming?: Partial<ExternalCorrelationChain>,
  defaultMaxDepth = EXTERNAL_DEFAULT_MAX_LOOP_DEPTH
): LoopValidationResult {
  const normalizedCaller = callerBotId?.trim() || undefined
  if (normalizedCaller && normalizedCaller === targetBotId) {
    return {
      ok: false,
      code: 'self_delegation_blocked',
      message: `Self-delegation to ${targetBotId} is blocked to prevent runaway loops.`
    }
  }

  const maxDepth = Math.min(
    defaultMaxDepth,
    typeof incoming?.maxDepth === 'number' && Number.isInteger(incoming.maxDepth) && incoming.maxDepth > 0
      ? incoming.maxDepth
      : defaultMaxDepth
  )
  const rootCorrelationId =
    typeof incoming?.rootCorrelationId === 'string' && incoming.rootCorrelationId.trim()
      ? incoming.rootCorrelationId.trim().slice(0, 128)
      : `corr_${randomUUID()}`

  const visited = new Set<string>()
  if (Array.isArray(incoming?.visitedBotIds)) {
    for (const id of incoming.visitedBotIds) {
      if (typeof id === 'string' && id.trim()) visited.add(id.trim())
    }
  }
  if (normalizedCaller) visited.add(normalizedCaller)

  if (visited.has(targetBotId)) {
    return {
      ok: false,
      code: 'delegation_loop_detected',
      message: `Delegation loop detected: ${targetBotId} already appears in correlation chain ${rootCorrelationId}.`
    }
  }

  const inferredDepth = Math.max(0, visited.size - (normalizedCaller ? 1 : 0))
  const validIncomingDepth =
    typeof incoming?.depth === 'number' && Number.isInteger(incoming.depth) && incoming.depth >= 0
      ? incoming.depth
      : 0
  const currentDepth = Math.max(inferredDepth, validIncomingDepth)

  if (currentDepth >= maxDepth) {
    return {
      ok: false,
      code: 'max_depth_exceeded',
      message: `Delegation depth ${currentDepth + 1} exceeds maximum allowed depth (${maxDepth}).`
    }
  }

  visited.add(targetBotId)
  return {
    ok: true,
    nextChain: {
      rootCorrelationId,
      visitedBotIds: [...visited],
      depth: currentDepth + 1,
      maxDepth
    }
  }
}

export function isLoopbackAddress(raw: string | undefined): boolean {
  if (!raw) return false
  const normalized = raw.startsWith('::ffff:') ? raw.slice(7) : raw
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost'
}

export function checkTransportSecurity(
  req: IncomingMessage,
  opts: { requireHttpsForRemote?: boolean } = {}
): { ok: true } | { ok: false; status: number; code: string; message: string } {
  // 1. Reject browser-originated cross-origin requests (DNS rebinding / CSRF guard).
  if (req.headers.origin) {
    return { ok: false, status: 403, code: 'origin_forbidden', message: 'Browser Origin header is not permitted.' }
  }

  // 2. Reject tokens passed in URL query strings (Hub rev6 / RHEA-622 blocker).
  const rawUrl = req.url ?? '/'
  const queryIdx = rawUrl.indexOf('?')
  if (queryIdx >= 0) {
    const params = new URLSearchParams(rawUrl.slice(queryIdx + 1))
    for (const key of params.keys()) {
      if (QUERY_SECRET_KEYS.has(key.toLowerCase())) {
        return {
          ok: false,
          status: 400,
          code: 'query_token_forbidden',
          message: 'Bearer credentials must be sent via Authorization header, never in URL query parameters.'
        }
      }
    }
  }

  // 3. Enforce HTTPS for remote / proxied traffic (Hub rev6 TLS gate).
  const requireHttps = opts.requireHttpsForRemote !== false
  if (requireHttps) {
    const forwardedProto = req.headers['x-forwarded-proto']
    if (typeof forwardedProto === 'string') {
      const proto = forwardedProto.split(',')[0]?.trim().toLowerCase()
      if (proto && proto !== 'https') {
        return {
          ok: false,
          status: 403,
          code: 'https_required',
          message: 'Remote MCP access requires HTTPS/TLS; plaintext HTTP is rejected.'
        }
      }
    }
    const encrypted = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted)
    if (!encrypted && !isLoopbackAddress(req.socket.remoteAddress)) {
      return {
        ok: false,
        status: 403,
        code: 'https_required',
        message: 'Non-loopback MCP connections must use TLS/HTTPS.'
      }
    }
  }

  return { ok: true }
}

export interface IssueScopedTokenInput {
  tenantId: string
  accountId: string
  deviceId: string
  label: string
  clientName: string
  callerBotId?: string
  scopes: readonly ExternalMcpScope[]
  allowedBots: readonly ExternalBotTarget[]
  resourceAudience: string
  ttlMs?: number
}

interface StoredScopedToken {
  id: string
  tenantId: string
  accountId: string
  deviceId: string
  label: string
  clientName: string
  callerBotId?: string
  tokenSha256: string
  scopes: readonly ExternalMcpScope[]
  allowedBots: ExternalBotTarget[]
  resourceAudience: string
  issuedAtMs: number
  expiresAtMs: number
  revokedAtMs?: number
}

function tenantScopedKey(tenantId: string, entityId: string): string {
  return `${tenantId.trim()}\0${entityId.trim()}`
}

/**
 * In-memory OAuth / Scoped Token registry enforcing Hub rev6 four-dimensional authorization:
 * globalAllowlist ∩ accountAllowlist(tenant, account) ∩ deviceAllowlist(tenant, device) ∩ tokenAllowlist,
 * plus short TTL, RFC 8707 audience binding, and instant tenant-isolated token or lost-device revocation.
 */
export class ExternalScopedTokenStore {
  private readonly tokens = new Map<string, StoredScopedToken>()
  private readonly revokedDevices = new Set<string>()
  private globalAllowlist: ExternalBotTarget[] = []
  private readonly accountAllowlists = new Map<string, ExternalBotTarget[]>()
  private readonly deviceAllowlists = new Map<string, ExternalBotTarget[]>()
  private readonly now: () => number
  private readonly expectedResourceAudience: string

  constructor(opts: {
    resourceAudience: string
    globalAllowlist?: readonly ExternalBotTarget[]
    now?: () => number
  }) {
    this.expectedResourceAudience = opts.resourceAudience
    this.globalAllowlist = sanitizeExternalTargets(opts.globalAllowlist ?? [])
    this.now = opts.now ?? Date.now
  }

  setGlobalAllowlist(targets: readonly ExternalBotTarget[]): void {
    this.globalAllowlist = sanitizeExternalTargets(targets)
  }

  setAccountAllowlist(tenantId: string, accountId: string, targets: readonly ExternalBotTarget[]): void {
    this.accountAllowlists.set(tenantScopedKey(tenantId, accountId), sanitizeExternalTargets(targets))
  }

  setDeviceAllowlist(tenantId: string, deviceId: string, targets: readonly ExternalBotTarget[]): void {
    this.deviceAllowlists.set(tenantScopedKey(tenantId, deviceId), sanitizeExternalTargets(targets))
  }

  issueToken(input: IssueScopedTokenInput): { tokenId: string; credentialId: string; bearerToken: string; expiresAtMs: number } {
    const bearerToken = generateScopedToken()
    const tokenSha256 = hashToken(bearerToken)
    const tokenId = `ext_tok_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const now = this.now()
    const ttlMs = Math.max(1_000, input.ttlMs ?? EXTERNAL_DEFAULT_TOKEN_TTL_MS)
    const validScopes = [...new Set(input.scopes.filter((s) => (EXTERNAL_MCP_SCOPES as readonly string[]).includes(s)))]
    const entry: StoredScopedToken = {
      id: tokenId,
      tenantId: input.tenantId.trim(),
      accountId: input.accountId.trim(),
      deviceId: input.deviceId.trim(),
      label: redactExternalSummary(input.label, 80) || tokenId,
      clientName: redactExternalSummary(input.clientName, 80) || 'external-client',
      ...(input.callerBotId ? { callerBotId: input.callerBotId.trim() } : {}),
      tokenSha256,
      scopes: validScopes,
      allowedBots: sanitizeExternalTargets(input.allowedBots),
      resourceAudience: input.resourceAudience.trim(),
      issuedAtMs: now,
      expiresAtMs: now + ttlMs
    }
    this.tokens.set(tokenId, entry)
    return { tokenId, credentialId: tokenSha256, bearerToken, expiresAtMs: entry.expiresAtMs }
  }

  revokeToken(tokenId: string): string | undefined {
    const entry = this.tokens.get(tokenId)
    if (!entry) return undefined
    if (entry.revokedAtMs === undefined) entry.revokedAtMs = this.now()
    return entry.tokenSha256
  }

  revokeDevice(tenantId: string, deviceId: string): string[] {
    const normalizedTenant = tenantId.trim()
    const normalizedDevice = deviceId.trim()
    this.revokedDevices.add(tenantScopedKey(normalizedTenant, normalizedDevice))
    const revokedCredentials: string[] = []
    const now = this.now()
    for (const entry of this.tokens.values()) {
      if (entry.tenantId !== normalizedTenant || entry.deviceId !== normalizedDevice) continue
      if (entry.revokedAtMs === undefined) entry.revokedAtMs = now
      revokedCredentials.push(entry.tokenSha256)
    }
    return revokedCredentials
  }

  resolveEffectiveBots(entry: Pick<StoredScopedToken, 'tenantId' | 'accountId' | 'deviceId' | 'allowedBots'>): ExternalBotTarget[] {
    return intersectExternalTargets(
      this.globalAllowlist,
      this.accountAllowlists.get(tenantScopedKey(entry.tenantId, entry.accountId)),
      this.deviceAllowlists.get(tenantScopedKey(entry.tenantId, entry.deviceId)),
      entry.allowedBots
    )
  }

  authenticate(authorizationHeader: string | string[] | undefined): ExternalMcpAuthResult {
    const raw = extractBearerHeader(authorizationHeader)
    if (!raw) return { status: 'unauthorized' }
    const suppliedHash = hashToken(raw)
    const now = this.now()

    for (const entry of this.tokens.values()) {
      if (!constantTimeHashEqual(suppliedHash, entry.tokenSha256)) continue
      if (this.revokedDevices.has(tenantScopedKey(entry.tenantId, entry.deviceId))) {
        return { status: 'revoked', tokenId: entry.id, tokenLabel: entry.label, reason: 'device_revoked' }
      }
      if (entry.revokedAtMs !== undefined) {
        return { status: 'revoked', tokenId: entry.id, tokenLabel: entry.label, reason: 'token_revoked' }
      }
      if (now >= entry.expiresAtMs) {
        return { status: 'expired', tokenId: entry.id, tokenLabel: entry.label }
      }
      if (entry.resourceAudience !== this.expectedResourceAudience) {
        return { status: 'invalid_audience', tokenId: entry.id, tokenLabel: entry.label }
      }
      return {
        status: 'ok',
        principal: {
          tenantId: entry.tenantId,
          accountId: entry.accountId,
          deviceId: entry.deviceId,
          tokenId: entry.id,
          credentialId: entry.tokenSha256,
          tokenLabel: entry.label,
          clientName: entry.clientName,
          ...(entry.callerBotId ? { callerBotId: entry.callerBotId } : {}),
          scopes: [...entry.scopes],
          allowedBots: this.resolveEffectiveBots(entry),
          issuedAtMs: entry.issuedAtMs,
          expiresAtMs: entry.expiresAtMs,
          resourceAudience: entry.resourceAudience
        }
      }
    }
    return { status: 'unauthorized' }
  }

  isPrincipalActive(tokenId: string, credentialId: string): boolean {
    const entry = this.tokens.get(tokenId)
    if (!entry) return false
    if (entry.tokenSha256 !== credentialId) return false
    if (entry.revokedAtMs !== undefined) return false
    if (this.revokedDevices.has(tenantScopedKey(entry.tenantId, entry.deviceId))) return false
    if (this.now() >= entry.expiresAtMs) return false
    return true
  }

  getLiveEffectiveScope(tokenId: string, credentialId: string): ExternalBotTarget[] {
    if (!this.isPrincipalActive(tokenId, credentialId)) return []
    const entry = this.tokens.get(tokenId)
    if (!entry) return []
    return this.resolveEffectiveBots(entry)
  }
}

export class ExternalSlidingWindowRateLimiter {
  private readonly requestTimestamps = new Map<string, number[]>()
  private readonly charUsage = new Map<string, Array<{ ts: number; chars: number }>>()
  private readonly windowMs: number
  private readonly maxRequests: number
  private readonly maxCharsPerWindow: number
  private readonly now: () => number

  constructor(opts: { windowMs?: number; maxRequests?: number; maxCharsPerWindow?: number; now?: () => number } = {}) {
    this.windowMs = Math.max(1_000, opts.windowMs ?? 60_000)
    this.maxRequests = Math.max(1, opts.maxRequests ?? 30)
    this.maxCharsPerWindow = Math.max(1_000, opts.maxCharsPerWindow ?? 64_000)
    this.now = opts.now ?? Date.now
  }

  consume(key: string, chars = 0): { ok: true } | { ok: false; code: 'rate_limited' | 'budget_exceeded'; retryAfterMs: number } {
    const now = this.now()
    const cutoff = now - this.windowMs

    const timestamps = (this.requestTimestamps.get(key) ?? []).filter((ts) => ts > cutoff)
    if (timestamps.length >= this.maxRequests) {
      const retryAfterMs = Math.max(1, timestamps[0]! + this.windowMs - now)
      this.requestTimestamps.set(key, timestamps)
      return { ok: false, code: 'rate_limited', retryAfterMs }
    }

    const usage = (this.charUsage.get(key) ?? []).filter((u) => u.ts > cutoff)
    const usedChars = usage.reduce((sum, u) => sum + u.chars, 0)
    if (chars > 0 && usedChars + chars > this.maxCharsPerWindow) {
      const retryAfterMs = usage.length > 0 ? Math.max(1, usage[0]!.ts + this.windowMs - now) : this.windowMs
      this.charUsage.set(key, usage)
      return { ok: false, code: 'budget_exceeded', retryAfterMs }
    }

    timestamps.push(now)
    this.requestTimestamps.set(key, timestamps)
    if (chars > 0) {
      usage.push({ ts: now, chars })
      this.charUsage.set(key, usage)
    }
    return { ok: true }
  }
}

interface IdempotencyEntry {
  requestId: string
  payloadHash: string
  expiresAtMs: number
}

export class ExternalIdempotencyStore {
  private readonly entries = new Map<string, IdempotencyEntry>()
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(opts: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = Math.max(1_000, opts.ttlMs ?? 15 * 60 * 1000)
    this.now = opts.now ?? Date.now
  }

  private prune(): void {
    const now = this.now()
    for (const [k, v] of this.entries) {
      if (v.expiresAtMs <= now) this.entries.delete(k)
    }
  }

  check(scopeKey: string, payloadHash: string): { status: 'miss' } | { status: 'hit'; requestId: string } | { status: 'conflict' } {
    this.prune()
    const existing = this.entries.get(scopeKey)
    if (!existing) return { status: 'miss' }
    if (existing.payloadHash !== payloadHash) return { status: 'conflict' }
    return { status: 'hit', requestId: existing.requestId }
  }

  save(scopeKey: string, payloadHash: string, requestId: string): void {
    this.prune()
    this.entries.set(scopeKey, {
      requestId,
      payloadHash,
      expiresAtMs: this.now() + this.ttlMs
    })
  }

  remove(scopeKey: string): void {
    this.entries.delete(scopeKey)
  }
}

interface PendingExternalApproval {
  view: ExternalApprovalDecisionView
  credentialId: string
  resolve: (resolution: ExternalApprovalResolution) => void
  timer: ReturnType<typeof setTimeout>
}

export class ExternalApprovalCoordinator {
  private readonly pending = new Map<string, PendingExternalApproval>()
  private readonly timeoutMs: number
  private readonly maxPending: number
  private readonly onChanged?: (pending: ExternalApprovalDecisionView[]) => void

  constructor(opts: {
    timeoutMs?: number
    maxPending?: number
    onChanged?: (pending: ExternalApprovalDecisionView[]) => void
  } = {}) {
    this.timeoutMs = Math.max(1, opts.timeoutMs ?? EXTERNAL_DEFAULT_APPROVAL_TIMEOUT_MS)
    this.maxPending = Math.max(1, opts.maxPending ?? 50)
    this.onChanged = opts.onChanged
  }

  requestApproval(request: ExternalApprovalRequest): { approvalId: string; promise: Promise<ExternalApprovalResolution> } {
    const id = `ext_apr_${randomUUID()}`
    if (this.pending.size >= this.maxPending) {
      return { approvalId: id, promise: Promise.resolve('denied') }
    }
    const now = Date.now()
    const timeoutMs = Math.max(1, request.timeoutMs ?? this.timeoutMs)
    const view: ExternalApprovalDecisionView = {
      id,
      ...(request.requestId ? { requestId: request.requestId } : {}),
      tenantId: request.tenantId,
      accountId: request.accountId,
      deviceId: request.deviceId,
      tokenId: request.tokenId,
      tokenLabel: redactExternalSummary(request.tokenLabel, 80),
      clientAddress: request.clientAddress.slice(0, 80),
      tool: request.tool,
      scope: request.scope,
      ...(request.targetBotId ? { targetBotId: request.targetBotId } : {}),
      ...(request.botName ? { botName: request.botName.slice(0, 120) } : {}),
      summary: redactExternalSummary(request.summary, 240),
      createdAtMs: now,
      expiresAtMs: now + timeoutMs,
      status: 'pending'
    }
    const promise = new Promise<ExternalApprovalResolution>((resolve) => {
      const timer = setTimeout(() => {
        this.settle(id, 'timeout')
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { view, credentialId: request.credentialId, resolve, timer })
    })
    this.onChanged?.(this.list())
    return { approvalId: id, promise }
  }

  private settle(id: string, resolution: ExternalApprovalResolution): boolean {
    const entry = this.pending.get(id)
    if (!entry) return false
    clearTimeout(entry.timer)
    this.pending.delete(id)
    this.onChanged?.(this.list())
    entry.resolve(resolution)
    return true
  }

  list(): ExternalApprovalDecisionView[] {
    const now = Date.now()
    return [...this.pending.values()]
      .filter((entry) => entry.view.expiresAtMs > now)
      .map((entry) => ({ ...entry.view }))
      .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id))
  }

  decide(approvalId: string, option: 'allow_once' | 'deny'): { ok: boolean; code?: string } {
    const entry = this.pending.get(approvalId)
    if (!entry) return { ok: false, code: 'unknown_or_resolved' }
    if (entry.view.expiresAtMs <= Date.now()) {
      this.settle(approvalId, 'timeout')
      return { ok: false, code: 'decision_expired' }
    }
    this.settle(approvalId, option === 'allow_once' ? 'approved' : 'denied')
    return { ok: true }
  }

  cancelByRequestId(requestId: string): boolean {
    for (const [id, entry] of this.pending) {
      if (entry.view.requestId === requestId) {
        return this.settle(id, 'denied')
      }
    }
    return false
  }

  cancelForCredential(credentialId: string): void {
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.credentialId === credentialId) this.settle(id, 'revoked')
    }
  }

  cancelForDevice(tenantId: string, deviceId: string): void {
    const normalizedTenant = tenantId.trim()
    const normalizedDevice = deviceId.trim()
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.view.tenantId === normalizedTenant && entry.view.deviceId === normalizedDevice) {
        this.settle(id, 'revoked')
      }
    }
  }

  cancelAll(): void {
    for (const id of [...this.pending.keys()]) {
      this.settle(id, 'denied')
    }
  }
}

export class ExternalAuditLog {
  private readonly entries: ExternalMcpAuditEntry[] = []
  private readonly maxEntries: number
  private readonly now: () => number

  constructor(opts: { maxEntries?: number; now?: () => number } = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? EXTERNAL_AUDIT_MAX_ENTRIES)
    this.now = opts.now ?? Date.now
  }

  record(input: ExternalMcpAuditInput): ExternalMcpAuditEntry {
    const entry: ExternalMcpAuditEntry = {
      id: randomUUID(),
      timestampMs: this.now(),
      tenantId: input.tenantId.slice(0, 80),
      accountId: input.accountId.slice(0, 80),
      deviceId: input.deviceId.slice(0, 80),
      tokenId: input.tokenId.slice(0, 80),
      tokenLabel: redactExternalSummary(input.tokenLabel, 80),
      ...(input.accessIdentity ? { accessIdentity: redactExternalSummary(input.accessIdentity, 160) } : {}),
      clientAddress: input.clientAddress.slice(0, 80),
      tool: input.tool.slice(0, 80),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.targetBotId ? { targetBotId: redactExternalSummary(input.targetBotId, 200) } : {}),
      ...(input.requestId ? { requestId: input.requestId.slice(0, 128) } : {}),
      ...(input.correlationId ? { correlationId: input.correlationId.slice(0, 128) } : {}),
      ...(input.summary ? { summary: redactExternalSummary(input.summary) } : {}),
      decision: input.decision,
      outcome: input.outcome,
      ...(input.errorCode ? { errorCode: input.errorCode.slice(0, 80) } : {})
    }
    this.entries.push(entry)
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries)
    }
    return entry
  }

  list(limit = 100): ExternalMcpAuditEntry[] {
    const count = Math.max(0, Math.min(this.entries.length, limit))
    const out: ExternalMcpAuditEntry[] = []
    for (let i = this.entries.length - 1; i >= 0 && out.length < count; i--) {
      out.push({ ...this.entries[i]! })
    }
    return out
  }

  clear(): void {
    this.entries.length = 0
  }
}

export function resolveActionPolicy(
  policies: Partial<ExternalActionPolicies> | undefined,
  scope: ExternalMcpScope
): ExternalPolicyMode {
  const mode = policies?.[scope]
  if (mode === 'allow' || mode === 'ask' || mode === 'deny') return mode
  return DEFAULT_EXTERNAL_ACTION_POLICIES[scope]
}
