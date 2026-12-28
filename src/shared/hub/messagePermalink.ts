import type { HubMessageReference } from './types'

/**
 * RHEA-736: Canonical Message Permalink, Safe Post-Login Redirect, Multi-Hub Disambiguation,
 * and Zero-Copy Cross-Conversation Reference Helpers.
 *
 * Contract SSOT: `docs/architecture/rhea-736-message-permalink-and-cross-ref-contract.md`
 * Test Vectors: `docs/architecture/rhea-736-test-vectors.json`
 */

export const PERMALINK_ENTITY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
export const PERMALINK_HUB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const CANONICAL_PERMALINK_PATH_RE =
  /^\/c\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/m\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/
export const POST_LOGIN_REDIRECT_WHITELIST_RE =
  /^(\/|\/c\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\/m\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}(\?hub=[A-Za-z0-9][A-Za-z0-9._-]{0,63})?)$/

export const POST_LOGIN_REDIRECT_MAX_LENGTH = 384
export const PENDING_PERMALINK_STORAGE_KEY = 'botark.pendingPermalinkReturn.v1'

export const MAX_REFERENCES_PER_MESSAGE = 5
export const MAX_RESOLVE_BATCH_SIZE = 20
export const MAX_ATTACHMENTS_PER_REFERENCE = 10
export const HIGHLIGHT_DURATION_MS = 1800
export const RETURN_STACK_MAX_DEPTH = 10
export const CONTEXT_DEFAULT_BEFORE = 25
export const CONTEXT_DEFAULT_AFTER = 25
export const HISTORY_PAGE_LIMIT_DEFAULT = 50

export const OFFLINE_TEMPORARY_ID_PREFIXES: readonly string[] = [
  'local_',
  'tmp_',
  'outbox_',
  'opt_',
  'pending_'
]

export const FORBIDDEN_PERMALINK_QUERY_KEYS: ReadonlySet<string> = new Set([
  'token',
  'access_token',
  'accesstoken',
  'refresh_token',
  'refreshtoken',
  'bearer',
  'auth',
  'authorization',
  'cookie',
  'session',
  'session_id',
  'sig',
  'signature',
  'secret',
  'key',
  'api_key',
  'apikey',
  'password',
  'passwd',
  'text',
  'body',
  'content',
  'preview',
  'excerpt',
  'summary',
  'email',
  'phone'
])

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/
const ENCODED_TRAVERSAL_OR_SLASH_RE = /%(?:2f|5c|00|0a|0d)/i
const PROTOCOL_PREFIX_RE = /^(?:https?|javascript|data|vbscript|file|blob|ftp|ws|wss):/i
const SECRET_FRAGMENT_PATTERNS: readonly RegExp[] = [
  /\bbearer(?:\s|%20|\+)/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\bsk-[A-Za-z0-9_-]{12,}/,
  /\bghp_[A-Za-z0-9]{16,}/,
  /\bbotark_[A-Za-z0-9_-]{12,}/i
]

const SAFE_ATTACHMENT_FETCH_PATH_RE =
  /^\/api\/hub\/v1\/conversations\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/attachments\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/

export function hasControlOrForbiddenPathChars(raw: string): boolean {
  if (CONTROL_CHAR_RE.test(raw)) return true
  if (raw.includes('\\') || raw.includes('\0') || raw.includes('..')) return true
  if (ENCODED_TRAVERSAL_OR_SLASH_RE.test(raw)) return true
  return false
}

export function containsSecretPattern(raw: string): boolean {
  if (!raw) return false
  let decoded = raw
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    /* keep raw */
  }
  return SECRET_FRAGMENT_PATTERNS.some((re) => re.test(raw) || re.test(decoded))
}

export function isValidPermalinkEntityId(id: unknown): id is string {
  if (typeof id !== 'string') return false
  if (!PERMALINK_ENTITY_ID_RE.test(id)) return false
  if (hasControlOrForbiddenPathChars(id)) return false
  if (id.includes('/') || id.includes(' ')) return false
  return true
}

export function isValidHubId(hubId: unknown): hubId is string {
  if (typeof hubId !== 'string') return false
  if (!PERMALINK_HUB_ID_RE.test(hubId)) return false
  if (hasControlOrForbiddenPathChars(hubId)) return false
  if (hubId.includes('/') || hubId.includes(' ')) return false
  return true
}

/**
 * Validates and normalizes a controlled Hub origin (`publicOrigin` or profile `endpointUrl` origin).
 * - Non-loopback MUST be `https://`
 * - Loopback (`127.0.0.1`, `localhost`, `[::1]`) may be `http://` or `https://`
 * - Rejects paths (other than optional single trailing `/`), query strings, fragments, and userinfo.
 */
export function normalizeControlledOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 512 || CONTROL_CHAR_RE.test(trimmed)) return null
  if (trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('\\')) return null

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }

  if (parsed.username || parsed.password) return null
  if (parsed.search || parsed.hash) return null
  // Reject non-root paths (e.g. `https://bots.example.test/subpath`)
  if (parsed.pathname && parsed.pathname !== '/') return null

  const protocol = parsed.protocol.toLowerCase()
  const hostLower = parsed.hostname.toLowerCase()
  if (!hostLower) return null

  if (protocol === 'https:') {
    // ok
  } else if (protocol === 'http:' && LOOPBACK_HOSTS.has(hostLower)) {
    // ok for local dev & isolated testing
  } else {
    return null
  }

  // `parsed.origin` automatically normalizes lowercase scheme/host and omits default ports (:443/:80)
  return parsed.origin.replace(/\/+$/, '')
}

/**
 * Extracts a safe normalized origin from a profile's `publicOrigin` (preferred) or `endpointUrl`.
 */
export function resolveProfileCanonicalOrigin(profile: {
  readonly publicOrigin?: string | null
  readonly endpointUrl?: string | null
}): string | null {
  if (profile.publicOrigin) {
    const controlled = normalizeControlledOrigin(profile.publicOrigin)
    if (controlled) return controlled
  }
  if (profile.endpointUrl) {
    try {
      const parsed = new URL(profile.endpointUrl.trim())
      return normalizeControlledOrigin(parsed.origin)
    } catch {
      return null
    }
  }
  return null
}

export interface OfflineMessageCheckInput {
  readonly messageId?: string | null
  readonly seq?: number | null
  readonly deliveryState?: string | null
  readonly isOfflineOutbox?: boolean
  readonly isOptimistic?: boolean
}

/**
 * Returns true if the message is local/offline/unsynced and MUST NOT produce a canonical permalink.
 * Aligns with RHEA-736 §4.5 and NEG-13.
 */
export function isOfflineOrTemporaryMessage(input: OfflineMessageCheckInput): boolean {
  if (input.isOfflineOutbox || input.isOptimistic) return true
  const state = (input.deliveryState ?? '').trim().toLowerCase()
  if (
    state === 'queued' ||
    state === 'pending' ||
    state === 'optimistic' ||
    state === 'failed' ||
    state === 'sending' ||
    state === 'offline' ||
    state === 'draft'
  ) {
    return true
  }
  const id = (input.messageId ?? '').trim()
  if (!id) return true
  const lower = id.toLowerCase()
  if (OFFLINE_TEMPORARY_ID_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return true
  }
  if (typeof input.seq !== 'number' || !Number.isFinite(input.seq) || input.seq <= 0) {
    return true
  }
  return false
}

export interface BuildMessagePermalinkInput {
  readonly publicOrigin?: string | null
  readonly endpointUrl?: string | null
  readonly hubId?: string | null
  readonly conversationId: string
  readonly messageId: string
  readonly seq?: number | null
  readonly deliveryState?: string | null
  readonly isOfflineOutbox?: boolean
  readonly isOptimistic?: boolean
  /** Attach `?hub=<hubId>` for multi-Hub origin disambiguation. */
  readonly includeHubParam?: boolean
}

export type BuildMessagePermalinkResult =
  | {
      readonly ok: true
      readonly url: string
      readonly path: string
      readonly origin: string
      readonly conversationId: string
      readonly messageId: string
      readonly hubId: string | null
    }
  | {
      readonly ok: false
      readonly reasonCode:
        | 'OFFLINE_UNSYNCED'
        | 'INVALID_ORIGIN'
        | 'INVALID_IDS'
        | 'SECURITY_VIOLATION'
      readonly message: string
    }

export function buildMessagePermalink(input: BuildMessagePermalinkInput): BuildMessagePermalinkResult {
  if (
    isOfflineOrTemporaryMessage({
      messageId: input.messageId,
      seq: input.seq,
      deliveryState: input.deliveryState,
      isOfflineOutbox: input.isOfflineOutbox,
      isOptimistic: input.isOptimistic
    })
  ) {
    return {
      ok: false,
      reasonCode: 'OFFLINE_UNSYNCED',
      message: '消息尚未同步至 Hub，同步完成后可复制稳定链接'
    }
  }

  if (!isValidPermalinkEntityId(input.conversationId) || !isValidPermalinkEntityId(input.messageId)) {
    return {
      ok: false,
      reasonCode: 'INVALID_IDS',
      message: '消息或会话标识无效，无法生成稳定链接'
    }
  }

  const origin = resolveProfileCanonicalOrigin({
    publicOrigin: input.publicOrigin,
    endpointUrl: input.endpointUrl
  })
  if (!origin) {
    return {
      ok: false,
      reasonCode: 'INVALID_ORIGIN',
      message: '当前 Hub 未配置合法的安全访问 Origin，无法生成稳定链接'
    }
  }

  const normalizedHubId = input.hubId?.trim() || null
  if (input.includeHubParam) {
    if (!normalizedHubId || !isValidHubId(normalizedHubId)) {
      return {
        ok: false,
        reasonCode: 'INVALID_IDS',
        message: 'Hub 标识无效，无法生成多 Hub 稳定链接'
      }
    }
  }

  const basePath = `/c/${input.conversationId}/m/${input.messageId}`
  const path = input.includeHubParam && normalizedHubId ? `${basePath}?hub=${normalizedHubId}` : basePath
  const url = `${origin}${path}`

  const verified = parseMessagePermalink(url)
  if (!verified.ok) {
    return {
      ok: false,
      reasonCode: 'SECURITY_VIOLATION',
      message: verified.message
    }
  }

  return {
    ok: true,
    url,
    path,
    origin,
    conversationId: input.conversationId,
    messageId: input.messageId,
    hubId: input.includeHubParam ? normalizedHubId : normalizedHubId
  }
}

export interface ParsedMessagePermalink {
  readonly scheme: 'https' | 'http' | 'botark'
  readonly origin: string | null
  readonly hubId: string | null
  readonly conversationId: string
  readonly messageId: string
  /** Canonical safe relative route (`/c/<convId>/m/<msgId>[?hub=<hubId>]`). */
  readonly canonicalPath: string
  /** Canonical HTTPS/loopback URL when origin is known. */
  readonly canonicalUrl: string | null
}

export type ParseMessagePermalinkResult =
  | { readonly ok: true; readonly target: ParsedMessagePermalink }
  | {
      readonly ok: false
      readonly reasonCode:
        | 'EMPTY'
        | 'MALFORMED_URL'
        | 'FORBIDDEN_SCHEME'
        | 'EMBEDDED_CREDENTIALS'
        | 'FORBIDDEN_FRAGMENT'
        | 'FORBIDDEN_QUERY_PARAM'
        | 'SECRET_IN_URL'
        | 'INVALID_PATH'
        | 'INVALID_IDS'
        | 'INVALID_ORIGIN'
      readonly message: string
    }

/**
 * Strictly parses and validates a canonical HTTPS/loopback permalink, a safe relative path
 * (when `baseOrigin` is supplied), or a native `botark://c/<convId>/m/<msgId>` deep link.
 * Rejects forbidden query params, fragments, credentials, secret patterns, and traversal IDs.
 */
export function parseMessagePermalink(
  rawInput: unknown,
  options?: { readonly baseOrigin?: string | null }
): ParseMessagePermalinkResult {
  if (typeof rawInput !== 'string') {
    return { ok: false, reasonCode: 'EMPTY', message: '链接不能为空' }
  }
  const trimmed = rawInput.trim()
  if (!trimmed || trimmed.length > 2048) {
    return { ok: false, reasonCode: 'EMPTY', message: '链接为空或长度超限' }
  }
  if (CONTROL_CHAR_RE.test(trimmed) || trimmed.includes('\\') || trimmed.includes('\0')) {
    return { ok: false, reasonCode: 'MALFORMED_URL', message: '链接包含非法控制字符' }
  }
  const pathPortionBeforeQuery = trimmed.split('?')[0] ?? trimmed
  if (
    pathPortionBeforeQuery.includes('..') ||
    ENCODED_TRAVERSAL_OR_SLASH_RE.test(pathPortionBeforeQuery) ||
    /%(?:5c|00|0a|0d)/i.test(trimmed)
  ) {
    return { ok: false, reasonCode: 'INVALID_PATH', message: '链接包含非法编码或路径遍历字符' }
  }
  if (trimmed.includes('#')) {
    return { ok: false, reasonCode: 'FORBIDDEN_FRAGMENT', message: '稳定链接禁止携带 #fragment' }
  }
  if (containsSecretPattern(trimmed)) {
    return { ok: false, reasonCode: 'SECRET_IN_URL', message: '链接包含疑似凭据或密钥，已拒绝' }
  }

  // Case 1: Native/Desktop `botark://c/<convId>/m/<msgId>[?hub=<hubId>&origin=<encodedOrigin>]`
  if (/^botark:\/\//i.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return { ok: false, reasonCode: 'MALFORMED_URL', message: 'botark:// 深链格式无效' }
    }
    if (parsed.username || parsed.password) {
      return { ok: false, reasonCode: 'EMBEDDED_CREDENTIALS', message: '深链禁止携带凭据' }
    }
    if (parsed.hash) {
      return { ok: false, reasonCode: 'FORBIDDEN_FRAGMENT', message: '深链禁止携带 #fragment' }
    }
    if (parsed.hostname.toLowerCase() !== 'c') {
      return { ok: false, reasonCode: 'INVALID_PATH', message: '非消息深链路径' }
    }
    const pathMatch = /^\/([^/]+)\/m\/([^/]+)$/.exec(parsed.pathname)
    if (!pathMatch) {
      return { ok: false, reasonCode: 'INVALID_PATH', message: '深链缺少合法会话或消息路径' }
    }
    const conversationId = pathMatch[1]!
    const messageId = pathMatch[2]!
    if (!isValidPermalinkEntityId(conversationId) || !isValidPermalinkEntityId(messageId)) {
      return { ok: false, reasonCode: 'INVALID_IDS', message: '深链中的会话或消息 ID 非法' }
    }

    let hubId: string | null = null
    let origin: string | null = null
    for (const [key, val] of parsed.searchParams.entries()) {
      const lowerKey = key.toLowerCase()
      if (FORBIDDEN_PERMALINK_QUERY_KEYS.has(lowerKey)) {
        return {
          ok: false,
          reasonCode: 'FORBIDDEN_QUERY_PARAM',
          message: `深链包含禁止参数 "${key}"`
        }
      }
      if (lowerKey === 'hub') {
        if (!isValidHubId(val)) {
          return { ok: false, reasonCode: 'INVALID_IDS', message: '深链中的 hub 参数无效' }
        }
        hubId = val
      } else if (lowerKey === 'origin') {
        const normalized = normalizeControlledOrigin(val)
        if (!normalized) {
          return { ok: false, reasonCode: 'INVALID_ORIGIN', message: '深链中的 origin 参数无效' }
        }
        origin = normalized
      } else {
        return {
          ok: false,
          reasonCode: 'FORBIDDEN_QUERY_PARAM',
          message: `深链包含未允许的参数 "${key}"`
        }
      }
    }

    const canonicalPath = hubId
      ? `/c/${conversationId}/m/${messageId}?hub=${hubId}`
      : `/c/${conversationId}/m/${messageId}`
    return {
      ok: true,
      target: {
        scheme: 'botark',
        origin,
        hubId,
        conversationId,
        messageId,
        canonicalPath,
        canonicalUrl: origin ? `${origin}${canonicalPath}` : null
      }
    }
  }

  // Case 2: Relative canonical path `/c/<convId>/m/<msgId>[?hub=<hubId>]` (only if baseOrigin provided or explicitly relative)
  let parsed: URL
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) {
      return { ok: false, reasonCode: 'FORBIDDEN_SCHEME', message: '禁止协议相对链接' }
    }
    const base = options?.baseOrigin ? normalizeControlledOrigin(options.baseOrigin) : 'https://local.invalid'
    if (options?.baseOrigin && !base) {
      return { ok: false, reasonCode: 'INVALID_ORIGIN', message: '无效的基础 Origin' }
    }
    try {
      parsed = new URL(trimmed, base ?? 'https://local.invalid')
    } catch {
      return { ok: false, reasonCode: 'MALFORMED_URL', message: '相对路径格式无效' }
    }
    const pathMatch = CANONICAL_PERMALINK_PATH_RE.exec(parsed.pathname)
    if (!pathMatch) {
      return { ok: false, reasonCode: 'INVALID_PATH', message: '不是合法的消息稳定链接路径' }
    }
    const conversationId = pathMatch[1]!
    const messageId = pathMatch[2]!
    if (!isValidPermalinkEntityId(conversationId) || !isValidPermalinkEntityId(messageId)) {
      return { ok: false, reasonCode: 'INVALID_IDS', message: '会话或消息 ID 非法' }
    }
    let hubId: string | null = null
    for (const [key, val] of parsed.searchParams.entries()) {
      const lowerKey = key.toLowerCase()
      if (FORBIDDEN_PERMALINK_QUERY_KEYS.has(lowerKey) || lowerKey !== 'hub') {
        return {
          ok: false,
          reasonCode: 'FORBIDDEN_QUERY_PARAM',
          message: `稳定链接包含未允许的参数 "${key}"`
        }
      }
      if (!isValidHubId(val)) {
        return { ok: false, reasonCode: 'INVALID_IDS', message: 'hub 参数无效' }
      }
      hubId = val
    }
    const resolvedOrigin = options?.baseOrigin ? normalizeControlledOrigin(options.baseOrigin) : null
    const canonicalPath = hubId
      ? `/c/${conversationId}/m/${messageId}?hub=${hubId}`
      : `/c/${conversationId}/m/${messageId}`
    return {
      ok: true,
      target: {
        scheme: resolvedOrigin?.startsWith('http://') ? 'http' : 'https',
        origin: resolvedOrigin,
        hubId,
        conversationId,
        messageId,
        canonicalPath,
        canonicalUrl: resolvedOrigin ? `${resolvedOrigin}${canonicalPath}` : null
      }
    }
  }

  // Case 3: Absolute HTTPS (or loopback HTTP) Canonical Permalink
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, reasonCode: 'MALFORMED_URL', message: '稳定链接格式无效' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reasonCode: 'EMBEDDED_CREDENTIALS', message: '稳定链接禁止携带凭据' }
  }
  const normalizedOrigin = normalizeControlledOrigin(parsed.origin)
  if (!normalizedOrigin) {
    return {
      ok: false,
      reasonCode: 'FORBIDDEN_SCHEME',
      message: '稳定链接仅允许 https://（或本机回环 http://）Origin'
    }
  }
  const pathMatch = CANONICAL_PERMALINK_PATH_RE.exec(parsed.pathname)
  if (!pathMatch) {
    return { ok: false, reasonCode: 'INVALID_PATH', message: '路径不符合 /c/<conversationId>/m/<messageId> 规范' }
  }
  const conversationId = pathMatch[1]!
  const messageId = pathMatch[2]!
  if (!isValidPermalinkEntityId(conversationId) || !isValidPermalinkEntityId(messageId)) {
    return { ok: false, reasonCode: 'INVALID_IDS', message: '会话或消息 ID 非法' }
  }

  let hubId: string | null = null
  for (const [key, val] of parsed.searchParams.entries()) {
    const lowerKey = key.toLowerCase()
    if (FORBIDDEN_PERMALINK_QUERY_KEYS.has(lowerKey)) {
      return {
        ok: false,
        reasonCode: 'FORBIDDEN_QUERY_PARAM',
        message: `稳定链接禁止携带敏感参数 "${key}"`
      }
    }
    if (lowerKey !== 'hub') {
      return {
        ok: false,
        reasonCode: 'FORBIDDEN_QUERY_PARAM',
        message: `稳定链接包含未允许的查询参数 "${key}"`
      }
    }
    if (!isValidHubId(val)) {
      return { ok: false, reasonCode: 'INVALID_IDS', message: 'hub 参数无效' }
    }
    hubId = val
  }

  const canonicalPath = hubId
    ? `/c/${conversationId}/m/${messageId}?hub=${hubId}`
    : `/c/${conversationId}/m/${messageId}`

  return {
    ok: true,
    target: {
      scheme: parsed.protocol === 'http:' ? 'http' : 'https',
      origin: normalizedOrigin,
      hubId,
      conversationId,
      messageId,
      canonicalPath,
      canonicalUrl: `${normalizedOrigin}${canonicalPath}`
    }
  }
}

/**
 * Hard-whitelist post-login redirect sanitizer (RHEA-736 §4.6, NEG-11).
 * Always returns either `'/'` or a strictly validated `/c/<convId>/m/<msgId>[?hub=<hubId>]` path.
 * Never allows external origins, protocol-relative URLs, backslashes, CRLF, userinfo, traversal,
 * or non-allowlisted query params.
 */
export function sanitizePostLoginRedirect(raw: unknown): string {
  if (typeof raw !== 'string') return '/'
  if (!raw || raw.length > POST_LOGIN_REDIRECT_MAX_LENGTH) return '/'

  // Check raw string BEFORE decoding
  if (
    CONTROL_CHAR_RE.test(raw) ||
    raw.includes('\\') ||
    raw.includes('\0') ||
    raw.includes('@') ||
    raw.includes('#') ||
    raw.includes('..') ||
    raw.includes('/.') ||
    raw.startsWith('//') ||
    PROTOCOL_PREFIX_RE.test(raw) ||
    ENCODED_TRAVERSAL_OR_SLASH_RE.test(raw)
  ) {
    return '/'
  }

  // Also check once-percent-decoded string to block encoded smuggling
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return '/'
  }
  if (
    CONTROL_CHAR_RE.test(decoded) ||
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    decoded.includes('@') ||
    decoded.includes('#') ||
    decoded.includes('..') ||
    decoded.includes('/.') ||
    decoded.startsWith('//') ||
    PROTOCOL_PREFIX_RE.test(decoded)
  ) {
    return '/'
  }

  if (!POST_LOGIN_REDIRECT_WHITELIST_RE.test(raw)) {
    return '/'
  }
  if (containsSecretPattern(raw) || containsSecretPattern(decoded)) {
    return '/'
  }

  return raw
}

export interface PermalinkProfileCandidate {
  readonly id: string
  readonly displayName: string
  readonly hubId: string | null
  readonly endpointUrl: string
  readonly publicOrigin?: string | null
}

export type MatchPermalinkProfileResult<T extends PermalinkProfileCandidate> =
  | { readonly status: 'matched'; readonly profile: T }
  | { readonly status: 'ambiguous'; readonly candidates: readonly T[] }
  | { readonly status: 'unmatched'; readonly targetLabel: string }

/**
 * Multi-Hub routing & credential isolation matcher (RHEA-736 §4.3, POS-05, NEG-10).
 * - When `hubId` is present: requires exact `profile.hubId === hubId` AND (when target has origin)
 *   exact normalized origin match against `profile.publicOrigin ?? profile.endpointUrl`.
 * - When `hubId` is absent: matches by normalized origin; if multiple profiles share the origin,
 *   returns `'ambiguous'` so UI prompts the user rather than auto-probing multiple hubs.
 * - Never falls back to an unrelated Hub profile (prevents cross-Hub credential leakage).
 */
export function matchPermalinkProfile<T extends PermalinkProfileCandidate>(
  parsed: ParsedMessagePermalink,
  profiles: readonly T[]
): MatchPermalinkProfileResult<T> {
  const targetOrigin = parsed.origin ? normalizeControlledOrigin(parsed.origin) : null
  const targetHubId = parsed.hubId?.trim() || null

  const matchesOrigin = (profile: T): boolean => {
    if (!targetOrigin) return true
    const candidates = new Set<string>()
    const canonical = resolveProfileCanonicalOrigin(profile)
    if (canonical) candidates.add(canonical)
    if (profile.endpointUrl) {
      try {
        const ep = normalizeControlledOrigin(new URL(profile.endpointUrl).origin)
        if (ep) candidates.add(ep)
      } catch {
        /* ignore */
      }
    }
    return candidates.has(targetOrigin)
  }

  if (targetHubId) {
    const matched = profiles.filter(
      (p) => p.hubId === targetHubId && matchesOrigin(p)
    )
    if (matched.length === 1) {
      return { status: 'matched', profile: matched[0]! }
    }
    if (matched.length > 1) {
      return { status: 'ambiguous', candidates: matched }
    }
    return {
      status: 'unmatched',
      targetLabel: targetOrigin ? `${targetHubId} (${targetOrigin})` : targetHubId
    }
  }

  if (!targetOrigin) {
    if (profiles.length === 1) {
      return { status: 'matched', profile: profiles[0]! }
    }
    if (profiles.length > 1) {
      return { status: 'ambiguous', candidates: profiles }
    }
    return { status: 'unmatched', targetLabel: '未配置的 Hub' }
  }

  const originMatched = profiles.filter(matchesOrigin)
  if (originMatched.length === 1) {
    return { status: 'matched', profile: originMatched[0]! }
  }
  if (originMatched.length > 1) {
    return { status: 'ambiguous', candidates: originMatched }
  }
  return { status: 'unmatched', targetLabel: targetOrigin }
}

/**
 * Determines whether a Hub profile requires `?hub=<hubId>` query disambiguation
 * because multiple configured profiles share the same canonical origin.
 */
export function shouldIncludeHubDisambiguationParam(
  activeProfile: PermalinkProfileCandidate,
  allProfiles: readonly PermalinkProfileCandidate[]
): boolean {
  if (!activeProfile.hubId || !isValidHubId(activeProfile.hubId)) return false
  const activeOrigin = resolveProfileCanonicalOrigin(activeProfile)
  if (!activeOrigin) return false
  const sameOriginProfiles = allProfiles.filter(
    (p) => resolveProfileCanonicalOrigin(p) === activeOrigin
  )
  return sameOriginProfiles.length > 1
}

/**
 * Extracts validated `HubMessageReference` items from pasted or typed canonical permalinks.
 * Respects `MAX_REFERENCES_PER_MESSAGE` and deduplicates by `(sourceHubId, sourceConversationId, sourceMessageId)`.
 */
export function extractMessageReferencesFromText(
  text: string,
  allProfiles: readonly PermalinkProfileCandidate[],
  fallbackHubId: string | null,
  maxCount = MAX_REFERENCES_PER_MESSAGE
): readonly HubMessageReference[] {
  if (!text || typeof text !== 'string') return []
  const urlMatches = text.match(/(?:https?:\/\/|botark:\/\/)[^\s<>'")\]]+/gi) ?? []
  const seen = new Set<string>()
  const refs: HubMessageReference[] = []

  for (const rawCandidate of urlMatches) {
    const cleaned = rawCandidate.replace(/[.,;:!?]+$/, '')
    const parsed = parseMessagePermalink(cleaned)
    if (!parsed.ok) continue

    let sourceHubId: string | null = parsed.target.hubId
    if (!sourceHubId) {
      const matched = matchPermalinkProfile(parsed.target, allProfiles)
      if (matched.status === 'matched' && matched.profile.hubId) {
        sourceHubId = matched.profile.hubId
      } else if (fallbackHubId && isValidHubId(fallbackHubId)) {
        // Only infer fallbackHubId if origin matches a profile with that hubId
        const fbProfile = allProfiles.find((p) => p.hubId === fallbackHubId)
        if (
          fbProfile &&
          parsed.target.origin &&
          resolveProfileCanonicalOrigin(fbProfile) === parsed.target.origin
        ) {
          sourceHubId = fallbackHubId
        }
      }
    }
    if (!sourceHubId || !isValidHubId(sourceHubId)) continue

    const key = `${sourceHubId}::${parsed.target.conversationId}::${parsed.target.messageId}`
    if (seen.has(key)) continue
    seen.add(key)
    refs.push({
      sourceHubId,
      sourceConversationId: parsed.target.conversationId,
      sourceMessageId: parsed.target.messageId
    })
    if (refs.length >= maxCount) break
  }

  return refs
}

/**
 * Builds a stable deduplication cache key for a `HubMessageReference`.
 */
export function buildMessageReferenceKey(ref: HubMessageReference): string {
  const attPart =
    ref.sourceAttachmentIds && ref.sourceAttachmentIds.length > 0
      ? [...ref.sourceAttachmentIds].sort().join(',')
      : ''
  return `${ref.sourceHubId}::${ref.sourceConversationId}::${ref.sourceMessageId}::${attPart}`
}

/**
 * Validates that a resolved reference attachment `fetchPath` is strictly a relative,
 * authenticated Hub endpoint path (RHEA-736 §5.1, NEG-18).
 * Rejects absolute URLs, anonymous CDN URLs, query-string tokens/signatures, and traversal.
 */
export function validateResolvedAttachmentFetchPath(fetchPath: unknown): {
  readonly ok: boolean
  readonly conversationId?: string
  readonly attachmentId?: string
} {
  if (typeof fetchPath !== 'string') return { ok: false }
  const trimmed = fetchPath.trim()
  if (
    !trimmed ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    hasControlOrForbiddenPathChars(trimmed) ||
    containsSecretPattern(trimmed)
  ) {
    return { ok: false }
  }
  const match = SAFE_ATTACHMENT_FETCH_PATH_RE.exec(trimmed)
  if (!match) return { ok: false }
  const conversationId = match[1]!
  const attachmentId = match[2]!
  if (!isValidPermalinkEntityId(conversationId) || !isValidPermalinkEntityId(attachmentId)) {
    return { ok: false }
  }
  return { ok: true, conversationId, attachmentId }
}

/**
 * Persists a sanitized post-login permalink redirect into `sessionStorage`.
 * Never stores non-whitelisted URLs, external origins, or tokens.
 */
export function savePendingPermalinkRedirect(rawPath: string): string {
  const safe = sanitizePostLoginRedirect(rawPath)
  if (safe === '/') {
    clearPendingPermalinkRedirect()
    return '/'
  }
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(PENDING_PERMALINK_STORAGE_KEY, safe)
    }
  } catch {
    /* ignore storage quota / private mode */
  }
  return safe
}

export function readPendingPermalinkRedirect(): string | null {
  try {
    if (typeof sessionStorage === 'undefined') return null
    const raw = sessionStorage.getItem(PENDING_PERMALINK_STORAGE_KEY)
    if (!raw) return null
    const safe = sanitizePostLoginRedirect(raw)
    return safe === '/' ? null : safe
  } catch {
    return null
  }
}

export function clearPendingPermalinkRedirect(): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(PENDING_PERMALINK_STORAGE_KEY)
    }
  } catch {
    /* ignore */
  }
}

export function consumePendingPermalinkRedirect(): string | null {
  const safe = readPendingPermalinkRedirect()
  clearPendingPermalinkRedirect()
  return safe
}
