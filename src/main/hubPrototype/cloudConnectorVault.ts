/**
 * Trust Zone 2B — Hub Cloud Connector Encrypted Secret Vault (RHEA-653).
 *
 * Strictly enforces ADR-002 & ADR-002 Addendum (RHEA-649):
 * - Physically isolated `connectors-vault.json` persisted with atomic `0600` AES-256-GCM
 *   encryption (`botark-hub-enc-v1`), completely separate from `users-state.json`,
 *   `event-log.json`, and `content-slots.json`.
 * - Per-connector envelope encryption with AAD bound to
 *   `(tenantId, hubId, providerId, accountId, botId, connectorId, keyVersion)` so ciphertexts
 *   cannot be transplanted across tenants, accounts, connectors, or versions.
 * - Accepts ONLY user-initiated Hub-side T1 (`gemini`, `qwen`, `doubao`) API keys and
 *   independent T3 (`hermes`, `ds-bot` non-relay) private gateway credentials.
 * - Hard-rejects T4 local-only platforms (`antigravity`, `meta-muse`, `gemini-web`, `hark`,
 *   `today`, `orca`) and unapproved T2 platforms (`grok`, `cue`, `dot`, `OFFICIAL_OAUTH_PENDING`)
 *   with `403 LOCAL_NODE_ONLY`.
 * - NEVER returns plaintext API keys, gateway tokens, or secret substrings in any view,
 *   error, or audit record.
 * - Physical revocation (`DELETE`) permanently erases the sealed secret blob from disk,
 *   increments the revocation version, and emits an allowlisted audit record.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID
} from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  connectorState,
  tiers,
  type Policy,
  type Registration,
  type Status
} from '../../shared/hub/cloudConnectorContract.ts'
import type { HubPlatformId } from '../../shared/hub/types.ts'
import { GEMINI_BASE_URL, GEMINI_MODEL } from '../../shared/gemini.ts'
import { QWEN_MODEL, type QwenRegion } from '../../shared/qwen.ts'
import { DOUBAO_MODEL } from '../../shared/doubao.ts'
import { decryptAtRest, encryptAtRest } from './security.ts'

export type ConnectorTier = (typeof tiers)[HubPlatformId]
export type ConnectorLocality = Registration['locality']
export type ConnectorBinding = Policy['binding']
export type DsBotCloudTransportMode = 'channel' | 'mcp'

export type CloudConnectorErrorCode =
  | 'LOCAL_NODE_ONLY'
  | 'EXECUTION_NODE_OFFLINE'
  | 'INVALID_INPUT'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'REVOKED'
  | 'UNSAFE_ENDPOINT'
  | 'UPSTREAM_ERROR'
  | 'DELEGATION_DENIED'
  | 'CANCELLED'
  | 'SECRET_LEAK_BLOCKED'

export class CloudConnectorError extends Error {
  readonly code: CloudConnectorErrorCode
  readonly status: number
  readonly details?: Record<string, unknown>

  constructor(
    code: CloudConnectorErrorCode,
    message: string,
    status: number,
    details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'CloudConnectorError'
    this.code = code
    this.status = status
    this.details = details
  }
}

export interface ConnectorEnrollmentFieldSpec {
  readonly name: string
  readonly label: string
  readonly type: 'secret' | 'text' | 'url' | 'select' | 'number' | 'boolean'
  readonly required: boolean
  readonly options?: readonly string[]
  readonly defaultValue?: string | number | boolean
}

export interface PlatformConnectorCatalogEntry {
  readonly providerId: HubPlatformId
  readonly displayName: string
  readonly tier: ConnectorTier
  readonly authMode:
    | 'api-key'
    | 'oauth-pkce'
    | 'browser-session'
    | 'hybrid-oauth-or-browser'
    | 'hybrid-apikey-or-browser'
    | 'local-gateway-token'
    | 'local-cli'
    | 'desktop-credential-import'
  readonly defaultLocality: ConnectorLocality
  readonly supportedLocalities: readonly ConnectorLocality[]
  readonly canEnrollInHub: boolean
  readonly hubRejectReason?: 'LOCAL_NODE_ONLY' | 'OFFICIAL_OAUTH_PENDING'
  readonly webStandaloneCapable: boolean
  readonly requiresDesktopNode: boolean
  readonly supportsStreaming: boolean
  readonly supportsCancellation: boolean
  readonly isolatedDelegation: 'ephemeral-stateless' | 'fresh-session' | 'none'
  readonly nativeWebUrl?: string
  readonly loginUrl?: string
  readonly enrollmentFields: readonly ConnectorEnrollmentFieldSpec[]
  readonly notes: string
}

const RAW_CLOUD_CONNECTOR_CATALOG: PlatformConnectorCatalogEntry[] = [
  {
    providerId: 'antigravity',
    displayName: 'Antigravity',
    tier: 'T4',
    authMode: 'browser-session',
    defaultLocality: 'desktop_local_node',
    supportedLocalities: ['desktop_local_node'],
    canEnrollInHub: false,
    hubRejectReason: 'LOCAL_NODE_ONLY',
    webStandaloneCapable: false,
    requiresDesktopNode: true,
    supportsStreaming: true,
    supportsCancellation: true,
    isolatedDelegation: 'fresh-session',
    nativeWebUrl: 'https://antigravity.google.com',
    loginUrl: 'https://antigravity.google.com',
    enrollmentFields: [],
    notes: 'Google 登录窗口与持久 Electron 分区严格保留在桌面执行节点（Zone 3）。'
  },
  {
    providerId: 'meta-muse',
    displayName: 'Meta Muse',
    tier: 'T4',
    authMode: 'browser-session',
    defaultLocality: 'desktop_local_node',
    supportedLocalities: ['desktop_local_node'],
    canEnrollInHub: false,
    hubRejectReason: 'LOCAL_NODE_ONLY',
    webStandaloneCapable: false,
    requiresDesktopNode: true,
    supportsStreaming: true,
    supportsCancellation: true,
    isolatedDelegation: 'fresh-session',
    nativeWebUrl: 'https://muse.ai',
    enrollmentFields: [],
    notes: 'Electron Session 与 Noise_XX 网关凭据仅留桌面执行节点，禁止上传 Cookie 或 notary。'
  },
  {
    providerId: 'grok',
    displayName: 'Grok Bot',
    tier: 'T2',
    authMode: 'oauth-pkce',
    defaultLocality: 'desktop_local_node',
    supportedLocalities: ['desktop_local_node'],
    canEnrollInHub: false,
    hubRejectReason: 'OFFICIAL_OAUTH_PENDING',
    webStandaloneCapable: false,
    requiresDesktopNode: true,
    supportsStreaming: true,
    supportsCancellation: true,
    isolatedDelegation: 'fresh-session',
    nativeWebUrl: 'https://x.ai/bot',
    loginUrl: 'https://authenticator.cursor.sh',
    enrollmentFields: [],
    notes: '本阶段待官方服务端 OAuth 回调合规核准；当前通过已授权桌面执行节点提供能力。'
  },
  {
    providerId: 'dot',
    displayName: 'Dot',
    tier: 'T2',
    authMode: 'hybrid-oauth-or-browser',
    defaultLocality: 'desktop_local_node',
    supportedLocalities: ['desktop_local_node'],
    canEnrollInHub: false,
    hubRejectReason: 'OFFICIAL_OAUTH_PENDING',
    webStandaloneCapable: false,
    requiresDesktopNode: true,
    supportsStreaming: true,
    supportsCancellation: true,
    isolatedDelegation: 'none',
    nativeWebUrl: 'https://chatgpt.com/dots',
    loginUrl: 'https://chatgpt.com/dots',
    enrollmentFields: [],
    notes: '本阶段待官方服务端 OAuth 回调核准；桌面分区/手工 Token 仅留桌面执行节点。'
  },
  {
    providerId: 'hark',
    displayName: 'Hark',
    tier: 'T4',
    authMode: 'browser-session',
    defaultLocality: 'desktop_local_node',
    supportedLocalities: ['desktop_local_node'],
    canEnrollInHub: false,
    hubRejectReason: 'LOCAL_NODE_ONLY',
    webStandaloneCapable: false,
    requiresDesktopNode: true,
    supportsStreaming: true,
    supportsCancellation: true,
    isolatedDelegation: 'fresh-session',
    nativeWebUrl: 'https://app.hark.com',
    loginUrl: 'https://app.hark.com/login',
    enrollmentFields: [],
    notes: '依赖本机 Google 登录分区与 Cookie 探测，仅通过桌面执行节点运行。'
  },
  {
    providerId: 'gemini',
    displayName: 'Google Gemini (API Key)',
    tier: 'T1',
    authMode: 'api-key',
    defaultLocality: 'hub_cloud_connector',
    supportedLocalities: ['hub_cloud_connector', 'desktop_local_node'],
    canEnrollInHub: true,
    webStandaloneCapable: true,
    requiresDesktopNode: false,
    supportsStreaming: true,
    supportsCancellation: true,
    isolatedDelegation: 'ephemeral-stateless',
    nativeWebUrl: 'https://gemini.google.com/app',
    loginUrl: 'https://aistudio.google.com/apikey',
    enrollmentFields: [
      { name: 'apiKey', label: 'Gemini API Key', type: 'secret', required: true },
      { name: 'model', label: 'Model', type: 'text', required: false, defaultValue: GEMINI_MODEL },
      { name: 'baseUrl', label: 'API Base URL', type: 'url', required: false, defaultValue: GEMINI_BASE_URL },
      { name: 'systemInstruction', label: 'System Instruction', type: 'text', required: false },
      { name: 'temperature', label: 'Temperature', type: 'number', required: false },
      { name: 'enableSearchGrounding', label: 'Google Search Grounding', type: 'boolean', required: false, defaultValue: false },
      { name: 'showThinking', label: 'Show Thinking', type: 'boolean', required: false, defaultValue: false }
    ],
    notes: '支持用户在 Hub 侧主动录入本人 Gemini API Key（Trust Zone 2B 加密托管），PC 关机可独立对话与委派。'
  },
  {
    providerId: 'qwen',
    displayName: 'Qwen (API Key)',
    tier: 'T1',
    authMode: 'api-key',
    defaultLocality: 'hub_cloud_connector',
    supportedLocalities: ['hub_cloud_connector', 'desktop_local_node'],
    canEnrollInHub: true,
    webStandaloneCapable: true,
    requiresDesktopNode: false,
    supportsStreaming: true,
    supportsCancellation: true,
    isolatedDelegation: 'ephemeral-stateless',
    nativeWebUrl: 'https://dashscope.console.aliyun.com',
    loginUrl: 'https://dashscope.console.aliyun.com/apiKey',
    enrollmentFields: [
      { name: 'apiKey', label: 'DashScope API Key', type: 'secret', required: true },
      { name: 'region', label: 'Region', type: 'select', required: false, options: ['cn', 'intl'], defaultValue: 'cn' },
      { name: 'model', label: 'Model', type: 'text', required: false, defaultValue: QWEN_MODEL },
      { name: 'systemInstruction', label: 'System Instruction', type: 'text', required: false },
      { name: 'temperature', label: 'Temperature', type: 'number', required: false }
    ],
    notes: '支持用户在 Hub 侧选择 cn/intl 区域并主动录入 DashScope API Key，锁定官方域名，PC 关机可用。'
  },
  {
    providerId: 'doubao',
    displayName: 'Doubao (API Key)',
    tier: 'T1',
    authMode: 'api-key',
    defaultLocality: 'hub_cloud_connector',
    supportedLocalities: ['hub_cloud_connector', 'desktop_local_node'],
    canEnrollInHub: true,
    webStandaloneCapable: true,
    requiresDesktopNode: false,
    supportsStreaming: true,
    supportsCancellation: true,
    isolatedDelegation: 'ephemeral-stateless',
    nativeWebUrl: 'https://ark.volcengine.com',
    loginUrl: 'https://ark.volcengine.com/region:cn-beijing/apikey',
    enrollmentFields: [
      { name: 'apiKey', label: 'Volcengine Ark API Key', type: 'secret', required: true },
      { name: 'model', label: 'Model ID', type: 'text', required: false, defaultValue: DOUBAO_MODEL },
      { name: 'systemInstruction', label: 'System Instruction', type: 'text', required: false },
      { name: 'temperature', label: 'Temperature', type: 'number', required: false }
    ],
    notes: '支持用户在 Hub 侧主动录入火山方舟 API Key，锁定官方 Ark 域名，需先在方舟控制台开通模型。'
  },
  {
    providerId: 'gemini-web',
    displayName: 'Gemini Web (网页版)',
    tier: 'T4',
    authMode: 'browser-session',
    defaultLocality: 'desktop_local_node',
    supportedLocalities: ['desktop_local_node'],
    canEnrollInHub: false,
    hubRejectReason: 'LOCAL_NODE_ONLY',
    webStandaloneCapable: false,
    requiresDesktopNode: true,
    supportsStreaming: true,
    supportsCancellation: true,
    isolatedDelegation: 'fresh-session',
    nativeWebUrl: 'https://gemini.google.com/app',
    loginUrl: 'https://gemini.google.com/app',
    enrollmentFields: [],
    notes: '依赖本机 Google 网页分区 Cookie（含 OSID），仅桌面执行节点可用，严禁映射到 gemini API Key。'
  },
  {
    providerId: 'hermes',
    displayName: 'Hermes',
    tier: 'T3',
    authMode: 'local-gateway-token',
    defaultLocality: 'hub_private_gateway',
    supportedLocalities: ['hub_private_gateway', 'desktop_local_node'],
    canEnrollInHub: true,
    webStandaloneCapable: true,
    requiresDesktopNode: false,
    supportsStreaming: true,
    supportsCancellation: true,
    isolatedDelegation: 'fresh-session',
    enrollmentFields: [
      { name: 'gatewayUrl', label: 'Private Gateway URL', type: 'url', required: true },
      { name: 'token', label: 'Gateway Bearer Token', type: 'secret', required: true },
      { name: 'model', label: 'Model (optional)', type: 'text', required: false }
    ],
    notes: '独立部署且 Hub 可达的 Hermes 私网网关可在 Hub 独立授权接入；仅运行于个人电脑回环时仍归桌面执行节点。'
  },
  {
    providerId: 'cue',
    displayName: 'Cue',
    tier: 'T2',
    authMode: 'hybrid-apikey-or-browser',
    defaultLocality: 'desktop_local_node',
    supportedLocalities: ['desktop_local_node'],
    canEnrollInHub: false,
    hubRejectReason: 'OFFICIAL_OAUTH_PENDING',
    webStandaloneCapable: false,
    requiresDesktopNode: true,
    supportsStreaming: true,
    supportsCancellation: true,
    isolatedDelegation: 'none',
    nativeWebUrl: 'https://cue.im/',
    loginUrl: 'https://cue.im/login',
    enrollmentFields: [],
    notes: '本阶段待 Manus OpenAPI / OAuth 合规核准；窗口、子进程 handoff 与浏览器会话仅留桌面执行节点。'
  },
  {
    providerId: 'ds-bot',
    displayName: 'DS Bot',
    tier: 'T3',
    authMode: 'local-gateway-token',
    defaultLocality: 'hub_private_gateway',
    supportedLocalities: ['hub_private_gateway', 'desktop_local_node'],
    canEnrollInHub: true,
    webStandaloneCapable: true,
    requiresDesktopNode: false,
    supportsStreaming: true,
    supportsCancellation: true,
    isolatedDelegation: 'none',
    enrollmentFields: [
      { name: 'gatewayUrl', label: 'Private Gateway URL', type: 'url', required: true },
      { name: 'token', label: 'Gateway Token', type: 'secret', required: true },
      { name: 'transportMode', label: 'Transport', type: 'select', required: false, options: ['channel', 'mcp'], defaultValue: 'channel' },
      { name: 'agentId', label: 'Target Agent ID', type: 'text', required: false }
    ],
    notes: '仅独立部署的私网 channel/mcp 网关允许在 Hub 绑定；依赖配对主机的 Noise relay 模式严禁作云托管。'
  },
  {
    providerId: 'today',
    displayName: 'Today',
    tier: 'T4',
    authMode: 'desktop-credential-import',
    defaultLocality: 'desktop_local_node',
    supportedLocalities: ['desktop_local_node'],
    canEnrollInHub: false,
    hubRejectReason: 'LOCAL_NODE_ONLY',
    webStandaloneCapable: false,
    requiresDesktopNode: true,
    supportsStreaming: false,
    supportsCancellation: true,
    isolatedDelegation: 'none',
    nativeWebUrl: 'https://today.ai',
    enrollmentFields: [],
    notes: '桌面本机凭据文件与粘性个人轮询线程严格保留在桌面执行节点，禁止上传凭据。'
  },
  {
    providerId: 'orca',
    displayName: 'Orca',
    tier: 'T4',
    authMode: 'local-cli',
    defaultLocality: 'desktop_local_node',
    supportedLocalities: ['desktop_local_node'],
    canEnrollInHub: false,
    hubRejectReason: 'LOCAL_NODE_ONLY',
    webStandaloneCapable: false,
    requiresDesktopNode: true,
    supportsStreaming: false,
    supportsCancellation: true,
    isolatedDelegation: 'none',
    nativeWebUrl: 'https://orca.dev/docs/bots',
    enrollmentFields: [],
    notes: '依赖本机 `orca` CLI（execFile）与本机运行时认证，仅通过桌面执行节点调用。'
  }
]

export const CLOUD_CONNECTOR_CATALOG: readonly PlatformConnectorCatalogEntry[] = Object.freeze(
  RAW_CLOUD_CONNECTOR_CATALOG.map((entry) => Object.freeze(entry))
)

const CATALOG_BY_ID = new Map<HubPlatformId, PlatformConnectorCatalogEntry>(
  CLOUD_CONNECTOR_CATALOG.map((entry) => [entry.providerId, entry])
)

export function getCatalogEntry(providerId: string): PlatformConnectorCatalogEntry | undefined {
  return CATALOG_BY_ID.get(providerId as HubPlatformId)
}

export function listConnectorCatalog(): readonly PlatformConnectorCatalogEntry[] {
  return CLOUD_CONNECTOR_CATALOG
}

// ---------------------------------------------------------------------------
// Vault Records, Non-Secret Public Views & Secret Envelope Helpers
// ---------------------------------------------------------------------------

export interface CloudConnectorNonSecretConfig {
  model?: string
  region?: QwenRegion
  baseUrl?: string
  gatewayUrl?: string
  transportMode?: DsBotCloudTransportMode
  agentId?: string
  systemInstruction?: string
  temperature?: number
  enableSearchGrounding?: boolean
  showThinking?: boolean
  /** Strict-loopback test endpoint override (only populated when vault allows loopback endpoints). */
  loopbackEndpointOverride?: string
}

export interface CloudConnectorSecretPayload {
  apiKey?: string
  token?: string
}

interface SealedRecordSecret {
  version: number
  ivBase64: string
  tagBase64: string
  wrappedKeyBase64: string
  wrappedKeyIvBase64: string
  wrappedKeyTagBase64: string
  ciphertextBase64: string
}

interface StoredConnectorRecord {
  connectorId: string
  hubId: string
  tenantId: string
  ownerId: string
  providerId: HubPlatformId
  accountId: string
  botId: string
  alias: string
  tier: ConnectorTier
  locality: ConnectorLocality
  binding: ConnectorBinding
  approved: boolean
  revoked: boolean
  revokedAtMs?: number
  keyVersion: number
  revocationVersion: number
  keyFingerprint: string
  config: CloudConnectorNonSecretConfig
  sealedSecret: SealedRecordSecret | null
  lastTestedAtMs?: number
  lastTestStatus?: 'untested' | 'ok' | 'failed'
  lastTestErrorCode?: string
  endpointOnline: boolean
  createdAtMs: number
  updatedAtMs: number
}

interface VaultSnapshotFile {
  schemaVersion: 1
  hubId: string
  records: StoredConnectorRecord[]
}

export interface CloudConnectorPublicView {
  id: string
  connectorId: string
  hubId: string
  tenantId: string
  ownerId: string
  providerId: HubPlatformId
  accountId: string
  botId: string
  alias: string
  tier: ConnectorTier
  locality: ConnectorLocality
  binding: ConnectorBinding
  approved: boolean
  revoked: boolean
  revokedAtMs?: number
  keyVersion: number
  keyFingerprint: string
  hasCredential: boolean
  config: Omit<CloudConnectorNonSecretConfig, 'loopbackEndpointOverride'>
  state: Status['state']
  lastTestedAtMs?: number
  lastTestStatus: 'untested' | 'ok' | 'failed'
  lastTestErrorCode?: string
  createdAtMs: number
  updatedAtMs: number
}

export interface EnrollConnectorSecretInput {
  apiKey?: string
  token?: string
}

export interface EnrollConnectorConfigInput {
  baseUrl?: string
  gatewayUrl?: string
  endpointUrl?: string
  region?: string
  model?: string
  transportMode?: string
  agentId?: string
  systemInstruction?: string
  temperature?: number
  enableSearchGrounding?: boolean
  showThinking?: boolean
  /** Test-only strict-loopback override for T1 providers whose production URL is pinned. */
  loopbackEndpointOverride?: string
}

export interface EnrollConnectorInput {
  connectorId?: string
  providerId: string
  accountId?: string
  botId?: string
  alias?: string
  displayName?: string
  locality?: ConnectorLocality
  binding?: ConnectorBinding
  idempotencyKey?: string
  /** Canonical structured secret container (never echoed in views/errors). */
  secret?: EnrollConnectorSecretInput
  /** Canonical structured non-secret configuration container. */
  config?: EnrollConnectorConfigInput
  // Flat fields retained for backward compatibility with direct callers/tests:
  apiKey?: string
  token?: string
  gatewayUrl?: string
  baseUrl?: string
  region?: string
  model?: string
  transportMode?: string
  agentId?: string
  systemInstruction?: string
  temperature?: number
  enableSearchGrounding?: boolean
  showThinking?: boolean
  /** Test-only strict-loopback override for T1 providers whose production URL is pinned. */
  loopbackEndpointOverride?: string
}

export interface VaultActorContext {
  tenantId: string
  ownerId: string
  accountId: string
  deviceId?: string
}

export interface VaultAuditCallbackEvent {
  action: 'connector.enrolled' | 'connector.tested' | 'connector.revoked' | 'connector.denied'
  outcome: 'allow' | 'deny'
  tenantId: string
  actorId?: string
  deviceId?: string
  resourceId?: string
  reasonCode: string
}

export interface CloudConnectorVaultOptions {
  hubId: string
  /** Directory storing `connectors-vault.json`. Omit for pure in-memory testing. */
  dirPath?: string
  /** 32-byte base64url AES-256-GCM master key (mandatory when `dirPath` is set). */
  encryptionKeyBase64Url: string
  /** Allow HTTP loopback endpoints (`127.0.0.1`/`localhost`/`[::1]`) for isolated stub tests. Default `false`. */
  allowLoopbackEndpoints?: boolean
  now?: () => number
  onAudit?: (event: VaultAuditCallbackEvent) => void
}

const VALID_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const PRINTABLE_ASCII_RE = /^[!-~]{6,512}$/
const BLOCKED_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\b(?:SAPISID|__Secure-1PSID|__Secure-3PSID|SIDCC|OSID)=[^\s;]{4,}/i,
  /\binternal\.[a-zA-Z0-9._:-]{3,}\b/
]

function decodeMasterKey(keyBase64Url: string): Buffer {
  const buf = Buffer.from(keyBase64Url.trim(), 'base64url')
  if (buf.length !== 32) {
    throw new CloudConnectorError(
      'INVALID_INPUT',
      `Vault master key must be 32 bytes base64url (got ${buf.length})`,
      500
    )
  }
  return buf
}

function assertValidId(value: string, fieldName: string): string {
  const trimmed = value.trim()
  if (!VALID_ID_RE.test(trimmed)) {
    throw new CloudConnectorError(
      'INVALID_INPUT',
      `${fieldName} must match /^[A-Za-z0-9_-]{1,128}$/`,
      400
    )
  }
  return trimmed
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]' || lower === '::1'
}

function isCloudMetadataHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return (
    lower === '169.254.169.254' ||
    lower === '169.254.170.2' ||
    lower === 'metadata.google.internal' ||
    lower === 'metadata' ||
    lower === 'fd00:ec2::254' ||
    lower.startsWith('169.254.')
  )
}

export function validateConnectorEndpointUrl(
  rawUrl: string,
  options: { allowLoopback: boolean; label: string }
): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new CloudConnectorError('UNSAFE_ENDPOINT', `${options.label} must be a valid URL`, 400)
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new CloudConnectorError(
      'UNSAFE_ENDPOINT',
      `${options.label} must not contain credentials, query parameters, or fragments`,
      400
    )
  }
  if (isCloudMetadataHost(parsed.hostname)) {
    throw new CloudConnectorError(
      'UNSAFE_ENDPOINT',
      `${options.label} must not target cloud metadata endpoints`,
      400
    )
  }
  const loopback = isLoopbackHost(parsed.hostname)
  if (parsed.protocol === 'https:') {
    return parsed.href.replace(/\/+$/, '')
  }
  if (parsed.protocol === 'http:' && loopback && options.allowLoopback) {
    return parsed.href.replace(/\/+$/, '')
  }
  throw new CloudConnectorError(
    'UNSAFE_ENDPOINT',
    `${options.label} requires HTTPS (loopback HTTP is disabled in production)`,
    400
  )
}

function validateSecretMaterial(rawSecret: string | undefined, label: string): string {
  const trimmed = (rawSecret ?? '').trim()
  if (!PRINTABLE_ASCII_RE.test(trimmed)) {
    throw new CloudConnectorError(
      'INVALID_INPUT',
      `${label} must be 6–512 printable ASCII characters without whitespace`,
      400
    )
  }
  for (const pattern of BLOCKED_SECRET_PATTERNS) {
    if (pattern.test(trimmed)) {
      throw new CloudConnectorError(
        'FORBIDDEN',
        `${label} rejected: desktop cookies, PEM keys, and local vault blobs are prohibited`,
        422
      )
    }
  }
  return trimmed
}

function buildRecordAad(record: Pick<
  StoredConnectorRecord,
  'tenantId' | 'hubId' | 'providerId' | 'accountId' | 'botId' | 'connectorId' | 'keyVersion'
>): Buffer {
  return Buffer.from(
    `botark-tz2b-v1|${record.tenantId}|${record.hubId}|${record.providerId}|${record.accountId}|${record.botId}|${record.connectorId}|v${record.keyVersion}`,
    'utf8'
  )
}

function sealRecordSecret(
  secret: CloudConnectorSecretPayload,
  masterKey: Buffer,
  aad: Buffer,
  version: number
): SealedRecordSecret {
  const dataKey = randomBytes(32)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', dataKey, iv)
  cipher.setAAD(aad)
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(secret), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()

  const wrapIv = randomBytes(12)
  const wrapCipher = createCipheriv('aes-256-gcm', masterKey, wrapIv)
  wrapCipher.setAAD(aad)
  const wrappedKey = Buffer.concat([wrapCipher.update(dataKey), wrapCipher.final()])
  const wrapTag = wrapCipher.getAuthTag()

  dataKey.fill(0)
  return {
    version,
    ivBase64: iv.toString('base64'),
    tagBase64: tag.toString('base64'),
    wrappedKeyBase64: wrappedKey.toString('base64'),
    wrappedKeyIvBase64: wrapIv.toString('base64'),
    wrappedKeyTagBase64: wrapTag.toString('base64'),
    ciphertextBase64: ciphertext.toString('base64')
  }
}

function unsealRecordSecret(
  sealed: SealedRecordSecret,
  masterKey: Buffer,
  aad: Buffer
): CloudConnectorSecretPayload {
  const wrapDecipher = createDecipheriv(
    'aes-256-gcm',
    masterKey,
    Buffer.from(sealed.wrappedKeyIvBase64, 'base64')
  )
  wrapDecipher.setAAD(aad)
  wrapDecipher.setAuthTag(Buffer.from(sealed.wrappedKeyTagBase64, 'base64'))
  const dataKey = Buffer.concat([
    wrapDecipher.update(Buffer.from(sealed.wrappedKeyBase64, 'base64')),
    wrapDecipher.final()
  ])
  try {
    const decipher = createDecipheriv('aes-256-gcm', dataKey, Buffer.from(sealed.ivBase64, 'base64'))
    decipher.setAAD(aad)
    decipher.setAuthTag(Buffer.from(sealed.tagBase64, 'base64'))
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(sealed.ciphertextBase64, 'base64')),
      decipher.final()
    ]).toString('utf8')
    return JSON.parse(plaintext) as CloudConnectorSecretPayload
  } finally {
    dataKey.fill(0)
  }
}

function fingerprintSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 16)
}

function writeVaultAtomic0600(filePath: string, payload: string): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    if (process.platform !== 'win32') {
      try {
        chmodSync(tmp, 0o600)
      } catch {
        /* best effort */
      }
    }
    renameSync(tmp, filePath)
    if (process.platform !== 'win32') {
      try {
        chmodSync(filePath, 0o600)
      } catch {
        /* best effort */
      }
    }
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      /* best effort */
    }
    throw error
  }
}

export class CloudConnectorVault {
  readonly hubId: string
  readonly vaultFilePath: string | null
  private readonly masterKeyBase64Url: string
  private readonly masterKey: Buffer
  private readonly allowLoopbackEndpoints: boolean
  private readonly now: () => number
  private readonly onAudit?: (event: VaultAuditCallbackEvent) => void
  private readonly records = new Map<string, StoredConnectorRecord>()

  constructor(options: CloudConnectorVaultOptions) {
    this.hubId = assertValidId(options.hubId, 'hubId')
    this.masterKeyBase64Url = options.encryptionKeyBase64Url.trim()
    this.masterKey = decodeMasterKey(this.masterKeyBase64Url)
    this.vaultFilePath = options.dirPath ? join(options.dirPath, 'connectors-vault.json') : null
    this.allowLoopbackEndpoints = options.allowLoopbackEndpoints === true
    this.now = options.now ?? (() => Date.now())
    this.onAudit = options.onAudit
    this.loadFromDisk()
  }

  private emitAudit(event: VaultAuditCallbackEvent): void {
    try {
      this.onAudit?.(event)
    } catch {
      /* audit callback must never leak secrets or crash vault writes */
    }
  }

  private loadFromDisk(): void {
    if (!this.vaultFilePath) return
    let raw: string
    try {
      raw = readFileSync(this.vaultFilePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    if (process.platform !== 'win32') {
      try {
        chmodSync(this.vaultFilePath, 0o600)
      } catch {
        /* best effort */
      }
    }
    const plaintext = decryptAtRest(raw, this.masterKeyBase64Url)
    const parsed = JSON.parse(plaintext) as Partial<VaultSnapshotFile>
    if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.records)) {
      throw new CloudConnectorError('INVALID_INPUT', 'Corrupted connectors-vault.json schema', 500)
    }
    this.records.clear()
    for (const record of parsed.records) {
      this.records.set(record.connectorId, record)
    }
  }

  private persist(): void {
    if (!this.vaultFilePath) return
    const snapshot: VaultSnapshotFile = {
      schemaVersion: 1,
      hubId: this.hubId,
      records: [...this.records.values()]
    }
    const encrypted = encryptAtRest(JSON.stringify(snapshot, null, 2), this.masterKeyBase64Url)
    writeVaultAtomic0600(this.vaultFilePath, encrypted)
  }

  private buildRegistration(record: StoredConnectorRecord): Registration {
    return {
      hubId: record.hubId,
      providerId: record.providerId,
      accountId: record.accountId,
      botId: record.botId,
      connectorId: record.connectorId,
      locality: record.locality
    }
  }

  private computeState(record: StoredConnectorRecord, desktopOnline = false): Status['state'] {
    if (record.revoked || !record.sealedSecret) return 'unsupported'
    const nowMs = this.now()
    const policy: Policy = {
      grant: null,
      caller: {
        hubId: record.hubId,
        providerId: record.providerId,
        accountId: record.accountId,
        botId: record.botId,
        mode: 'isolated',
        workspaceId: 'default'
      },
      target: { mode: 'isolated', workspaceId: 'default' },
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + 60_000,
      nowMs,
      revoked: record.revoked,
      binding: record.binding,
      approved: record.approved,
      desktopOnline,
      gatewayOnline: record.locality === 'hub_private_gateway' ? record.endpointOnline : false,
      cloudOnline: record.locality === 'hub_cloud_connector' ? record.endpointOnline : false
    }
    return connectorState(this.buildRegistration(record), policy)
  }

  private toPublicView(record: StoredConnectorRecord): CloudConnectorPublicView {
    const { loopbackEndpointOverride: _omitted, ...publicConfig } = record.config
    return {
      id: record.connectorId,
      connectorId: record.connectorId,
      hubId: record.hubId,
      tenantId: record.tenantId,
      ownerId: record.ownerId,
      providerId: record.providerId,
      accountId: record.accountId,
      botId: record.botId,
      alias: record.alias,
      tier: record.tier,
      locality: record.locality,
      binding: record.binding,
      approved: record.approved,
      revoked: record.revoked,
      ...(record.revokedAtMs !== undefined ? { revokedAtMs: record.revokedAtMs } : {}),
      keyVersion: record.keyVersion,
      keyFingerprint: record.keyFingerprint,
      hasCredential: !record.revoked && record.sealedSecret !== null,
      config: publicConfig,
      state: this.computeState(record),
      ...(record.lastTestedAtMs !== undefined ? { lastTestedAtMs: record.lastTestedAtMs } : {}),
      lastTestStatus: record.lastTestStatus ?? 'untested',
      ...(record.lastTestErrorCode ? { lastTestErrorCode: record.lastTestErrorCode } : {}),
      createdAtMs: record.createdAtMs,
      updatedAtMs: record.updatedAtMs
    }
  }

  enrollConnector(actor: VaultActorContext, input: EnrollConnectorInput): CloudConnectorPublicView {
    const catalog = getCatalogEntry(String(input.providerId ?? '').trim())
    if (!catalog) {
      throw new CloudConnectorError(
        'INVALID_INPUT',
        `Unsupported platform providerId: ${String(input.providerId ?? '')}`,
        400
      )
    }

    if (!catalog.canEnrollInHub) {
      const reason = catalog.hubRejectReason ?? 'LOCAL_NODE_ONLY'
      this.emitAudit({
        action: 'connector.denied',
        outcome: 'deny',
        tenantId: actor.tenantId,
        actorId: actor.ownerId,
        deviceId: actor.deviceId,
        resourceId: catalog.providerId,
        reasonCode: reason
      })
      throw new CloudConnectorError(
        'LOCAL_NODE_ONLY',
        catalog.tier === 'T2'
          ? `Platform "${catalog.providerId}" (${catalog.tier}) is restricted to authorized desktop execution nodes pending official server OAuth approval (${reason}).`
          : `Platform "${catalog.providerId}" (${catalog.tier}) is strictly local-node-only; Hub cloud secret enrollment is prohibited.`,
        403,
        {
          providerId: catalog.providerId,
          tier: catalog.tier,
          reason,
          ...(catalog.nativeWebUrl ? { nativeWebUrl: catalog.nativeWebUrl } : {})
        }
      )
    }

    const accountId = assertValidId(input.accountId?.trim() || actor.accountId, 'accountId')
    if (accountId !== actor.accountId) {
      throw new CloudConnectorError(
        'FORBIDDEN',
        'Cannot enroll a connector under a different accountId than the authenticated session',
        403
      )
    }

    const connectorId = input.connectorId?.trim()
      ? assertValidId(input.connectorId, 'connectorId')
      : `conn_${catalog.providerId.replace(/[^a-z0-9]/gi, '_')}_${randomBytes(6).toString('hex')}`

    if (this.records.has(connectorId)) {
      throw new CloudConnectorError(
        'CONFLICT',
        `Connector ID "${connectorId}" already exists; overwriting active or revoked IDs is forbidden`,
        409
      )
    }

    const rawConfig =
      input.config && typeof input.config === 'object' && !Array.isArray(input.config)
        ? (input.config as Record<string, unknown>)
        : undefined
    if (
      rawConfig &&
      (rawConfig['apiKey'] !== undefined || rawConfig['token'] !== undefined)
    ) {
      throw new CloudConnectorError(
        'INVALID_INPUT',
        'Sensitive credentials (apiKey/token) must be placed in `secret`, never inside `config`',
        400
      )
    }

    const rawSecret =
      input.secret && typeof input.secret === 'object' && !Array.isArray(input.secret)
        ? input.secret
        : undefined
    const resolvedApiKey = rawSecret?.apiKey ?? input.apiKey
    const resolvedToken = rawSecret?.token ?? input.token
    const resolvedBaseUrl = input.config?.baseUrl ?? input.baseUrl
    const resolvedGatewayUrl = input.config?.gatewayUrl ?? input.config?.endpointUrl ?? input.gatewayUrl
    const resolvedRegion = input.config?.region ?? input.region
    const resolvedModel = input.config?.model ?? input.model
    const resolvedTransportMode = input.config?.transportMode ?? input.transportMode
    const resolvedAgentId = input.config?.agentId ?? input.agentId
    const resolvedSystemInstruction = input.config?.systemInstruction ?? input.systemInstruction
    const resolvedTemperature = input.config?.temperature ?? input.temperature
    const resolvedEnableSearchGrounding = input.config?.enableSearchGrounding ?? input.enableSearchGrounding
    const resolvedShowThinking = input.config?.showThinking ?? input.showThinking
    const resolvedLoopbackOverride =
      input.config?.loopbackEndpointOverride ?? input.loopbackEndpointOverride

    const botId = input.botId?.trim()
      ? assertValidId(input.botId, 'botId')
      : `bot_${catalog.providerId.replace(/[^a-z0-9]/gi, '_')}_${randomBytes(4).toString('hex')}`

    const alias = (input.alias?.trim() || input.displayName?.trim() || `${catalog.displayName} (${botId})`).slice(0, 80)

    let locality: ConnectorLocality
    let binding: ConnectorBinding
    let secretPayload: CloudConnectorSecretPayload
    let secretForFingerprint: string
    const config: CloudConnectorNonSecretConfig = {}

    if (catalog.tier === 'T1') {
      locality = 'hub_cloud_connector'
      binding = 'server_key'
      const apiKey = validateSecretMaterial(resolvedApiKey, `${catalog.providerId} apiKey`)
      secretPayload = { apiKey }
      secretForFingerprint = apiKey

      if (resolvedTemperature !== undefined) {
        if (!Number.isFinite(resolvedTemperature) || resolvedTemperature < 0 || resolvedTemperature > 2) {
          throw new CloudConnectorError('INVALID_INPUT', 'temperature must be between 0 and 2', 400)
        }
        config.temperature = resolvedTemperature
      }
      if (typeof resolvedSystemInstruction === 'string' && resolvedSystemInstruction.trim()) {
        config.systemInstruction = resolvedSystemInstruction.trim().slice(0, 8192)
      }

      if (catalog.providerId === 'gemini') {
        config.baseUrl = validateConnectorEndpointUrl(resolvedBaseUrl?.trim() || GEMINI_BASE_URL, {
          allowLoopback: this.allowLoopbackEndpoints,
          label: 'Gemini baseUrl'
        }).replace(/\/v1beta$/, '')
        const model = (resolvedModel?.trim() || GEMINI_MODEL)
        if (!/^[\w.-]+$/.test(model) || model === '.' || model === '..') {
          throw new CloudConnectorError('INVALID_INPUT', 'Invalid Gemini model', 400)
        }
        config.model = model
        config.enableSearchGrounding = resolvedEnableSearchGrounding === true
        config.showThinking = resolvedShowThinking === true
      } else if (catalog.providerId === 'qwen') {
        const region = (resolvedRegion?.trim() || 'cn') as QwenRegion
        if (region !== 'cn' && region !== 'intl') {
          throw new CloudConnectorError('INVALID_INPUT', 'Qwen region must be cn or intl', 400)
        }
        if (resolvedBaseUrl?.trim()) {
          throw new CloudConnectorError(
            'UNSAFE_ENDPOINT',
            'Qwen pins official DashScope endpoints and does not accept arbitrary baseUrl',
            400
          )
        }
        config.region = region
        const model = (resolvedModel?.trim() || QWEN_MODEL)
        if (!/^[\w.-]+$/.test(model) || model === '.' || model === '..') {
          throw new CloudConnectorError('INVALID_INPUT', 'Invalid Qwen model', 400)
        }
        config.model = model
        if (resolvedLoopbackOverride?.trim()) {
          if (!this.allowLoopbackEndpoints) {
            throw new CloudConnectorError('UNSAFE_ENDPOINT', 'Loopback endpoint override is disabled', 400)
          }
          const validated = validateConnectorEndpointUrl(resolvedLoopbackOverride, {
            allowLoopback: true,
            label: 'Qwen loopbackEndpointOverride'
          })
          if (!isLoopbackHost(new URL(validated).hostname)) {
            throw new CloudConnectorError('UNSAFE_ENDPOINT', 'Override must target loopback only', 400)
          }
          config.loopbackEndpointOverride = validated
        }
      } else if (catalog.providerId === 'doubao') {
        if (resolvedBaseUrl?.trim()) {
          throw new CloudConnectorError(
            'UNSAFE_ENDPOINT',
            'Doubao pins the official Volcengine Ark endpoint and does not accept arbitrary baseUrl',
            400
          )
        }
        const model = (resolvedModel?.trim() || DOUBAO_MODEL)
        if (!/^[\w.-]+$/.test(model) || model === '.' || model === '..') {
          throw new CloudConnectorError('INVALID_INPUT', 'Invalid Doubao model', 400)
        }
        config.model = model
        if (resolvedLoopbackOverride?.trim()) {
          if (!this.allowLoopbackEndpoints) {
            throw new CloudConnectorError('UNSAFE_ENDPOINT', 'Loopback endpoint override is disabled', 400)
          }
          const validated = validateConnectorEndpointUrl(resolvedLoopbackOverride, {
            allowLoopback: true,
            label: 'Doubao loopbackEndpointOverride'
          })
          if (!isLoopbackHost(new URL(validated).hostname)) {
            throw new CloudConnectorError('UNSAFE_ENDPOINT', 'Override must target loopback only', 400)
          }
          config.loopbackEndpointOverride = validated
        }
      }
    } else {
      // T3 private gateway (`hermes` / `ds-bot`)
      locality = 'hub_private_gateway'
      binding = 'private_token'
      if (catalog.providerId === 'ds-bot') {
        const transportMode = (resolvedTransportMode?.trim() || 'channel').toLowerCase()
        if (transportMode === 'relay') {
          this.emitAudit({
            action: 'connector.denied',
            outcome: 'deny',
            tenantId: actor.tenantId,
            actorId: actor.ownerId,
            deviceId: actor.deviceId,
            resourceId: 'ds-bot:relay',
            reasonCode: 'LOCAL_NODE_ONLY'
          })
          throw new CloudConnectorError(
            'LOCAL_NODE_ONLY',
            'DS-Bot Noise relay depends on a paired desktop host and cannot be enrolled as a standalone Hub cloud connector.',
            403,
            { providerId: 'ds-bot', tier: 'T3', reason: 'RELAY_REQUIRES_DESKTOP_HOST' }
          )
        }
        if (transportMode !== 'channel' && transportMode !== 'mcp') {
          throw new CloudConnectorError(
            'INVALID_INPUT',
            'DS-Bot private gateway transportMode must be "channel" or "mcp"',
            400
          )
        }
        config.transportMode = transportMode
        if (resolvedAgentId?.trim()) {
          config.agentId = resolvedAgentId.trim().slice(0, 128)
        }
      }

      const gatewayUrl = validateConnectorEndpointUrl(String(resolvedGatewayUrl ?? ''), {
        allowLoopback: this.allowLoopbackEndpoints,
        label: `${catalog.providerId} gatewayUrl`
      })
      const token = validateSecretMaterial(resolvedToken ?? resolvedApiKey, `${catalog.providerId} gateway token`)
      config.gatewayUrl = gatewayUrl
      if (resolvedModel?.trim()) {
        config.model = resolvedModel.trim().slice(0, 128)
      }
      secretPayload = { token }
      secretForFingerprint = token
    }

    const nowMs = this.now()
    const baseRecord: StoredConnectorRecord = {
      connectorId,
      hubId: this.hubId,
      tenantId: actor.tenantId,
      ownerId: actor.ownerId,
      providerId: catalog.providerId,
      accountId,
      botId,
      alias,
      tier: catalog.tier,
      locality,
      binding,
      approved: true,
      revoked: false,
      keyVersion: 1,
      revocationVersion: 0,
      keyFingerprint: fingerprintSecret(secretForFingerprint),
      config,
      sealedSecret: null,
      lastTestStatus: 'untested',
      endpointOnline: true,
      createdAtMs: nowMs,
      updatedAtMs: nowMs
    }

    const aad = buildRecordAad(baseRecord)
    baseRecord.sealedSecret = sealRecordSecret(secretPayload, this.masterKey, aad, baseRecord.keyVersion)
    this.records.set(connectorId, baseRecord)
    this.persist()

    this.emitAudit({
      action: 'connector.enrolled',
      outcome: 'allow',
      tenantId: actor.tenantId,
      actorId: actor.ownerId,
      deviceId: actor.deviceId,
      resourceId: connectorId,
      reasonCode: 'OK'
    })

    return this.toPublicView(baseRecord)
  }

  listConnectors(
    actor: VaultActorContext,
    options: { includeRevoked?: boolean } = {}
  ): CloudConnectorPublicView[] {
    const out: CloudConnectorPublicView[] = []
    for (const record of this.records.values()) {
      if (record.tenantId !== actor.tenantId) continue
      if (record.ownerId !== actor.ownerId && record.accountId !== actor.accountId) continue
      if (!options.includeRevoked && record.revoked) continue
      out.push(this.toPublicView(record))
    }
    return out.sort((a, b) => b.createdAtMs - a.createdAtMs)
  }

  getConnectorView(actor: VaultActorContext, connectorId: string): CloudConnectorPublicView {
    const record = this.requireAuthorizedRecord(actor, connectorId, { allowRevoked: true })
    return this.toPublicView(record)
  }

  findActiveConnectorByRoute(
    tenantId: string,
    route: { hubId: string; providerId: HubPlatformId; accountId: string; botId: string }
  ): CloudConnectorPublicView | null {
    for (const record of this.records.values()) {
      if (record.revoked || !record.sealedSecret) continue
      if (
        record.tenantId === tenantId &&
        record.hubId === route.hubId &&
        record.providerId === route.providerId &&
        record.accountId === route.accountId &&
        record.botId === route.botId
      ) {
        return this.toPublicView(record)
      }
    }
    return null
  }

  hasRevokedConnectorForRoute(
    tenantId: string,
    route: { hubId: string; providerId: HubPlatformId; accountId: string; botId: string }
  ): boolean {
    for (const record of this.records.values()) {
      if (!record.revoked) continue
      if (
        record.tenantId === tenantId &&
        record.hubId === route.hubId &&
        record.providerId === route.providerId &&
        record.accountId === route.accountId &&
        record.botId === route.botId
      ) {
        return true
      }
    }
    return false
  }

  /**
   * Trust Zone 2B internal unseal for authorized execution or connectivity test.
   * NEVER expose the returned secret material to HTTP/WS responses or logs.
   */
  openSecretForExecution(
    tenantId: string,
    connectorId: string,
    options: { expectedOwnerId?: string; expectedAccountId?: string; allowSharedWorkspace?: boolean } = {}
  ): {
    registration: Registration
    record: CloudConnectorPublicView
    config: CloudConnectorNonSecretConfig
    secret: CloudConnectorSecretPayload
    sensitiveValues: readonly string[]
  } {
    const stored = this.records.get(connectorId)
    if (!stored || stored.tenantId !== tenantId) {
      throw new CloudConnectorError('NOT_FOUND', 'Connector not found', 404)
    }
    if (
      !options.allowSharedWorkspace &&
      options.expectedAccountId &&
      stored.accountId !== options.expectedAccountId &&
      options.expectedOwnerId &&
      stored.ownerId !== options.expectedOwnerId
    ) {
      throw new CloudConnectorError('FORBIDDEN', 'Connector access denied', 403)
    }
    if (stored.revoked || !stored.sealedSecret) {
      throw new CloudConnectorError('REVOKED', 'Connector has been revoked', 403)
    }
    const aad = buildRecordAad(stored)
    let secret: CloudConnectorSecretPayload
    try {
      secret = unsealRecordSecret(stored.sealedSecret, this.masterKey, aad)
    } catch {
      throw new CloudConnectorError('FORBIDDEN', 'Connector secret integrity check failed', 403)
    }
    const sensitiveValues: string[] = []
    if (secret.apiKey) sensitiveValues.push(secret.apiKey)
    if (secret.token) sensitiveValues.push(secret.token)
    return {
      registration: this.buildRegistration(stored),
      record: this.toPublicView(stored),
      config: { ...stored.config },
      secret,
      sensitiveValues
    }
  }

  recordTestResult(
    actor: VaultActorContext,
    connectorId: string,
    outcome: { ok: boolean; errorCode?: string }
  ): CloudConnectorPublicView {
    const record = this.requireAuthorizedRecord(actor, connectorId, { allowRevoked: false })
    record.lastTestedAtMs = this.now()
    record.lastTestStatus = outcome.ok ? 'ok' : 'failed'
    record.lastTestErrorCode = outcome.ok ? undefined : (outcome.errorCode || 'UPSTREAM_ERROR').slice(0, 64)
    record.endpointOnline = outcome.ok
    record.updatedAtMs = record.lastTestedAtMs
    this.persist()

    this.emitAudit({
      action: 'connector.tested',
      outcome: outcome.ok ? 'allow' : 'deny',
      tenantId: actor.tenantId,
      actorId: actor.ownerId,
      deviceId: actor.deviceId,
      resourceId: connectorId,
      reasonCode: outcome.ok ? 'OK' : (record.lastTestErrorCode ?? 'UPSTREAM_ERROR')
    })

    return this.toPublicView(record)
  }

  revokeConnector(actor: VaultActorContext, connectorId: string): CloudConnectorPublicView {
    const record = this.requireAuthorizedRecord(actor, connectorId, { allowRevoked: true })
    if (!record.revoked) {
      record.revoked = true
      record.approved = false
      record.revokedAtMs = this.now()
      record.revocationVersion += 1
      record.keyVersion += 1
      record.sealedSecret = null
      record.endpointOnline = false
      record.updatedAtMs = record.revokedAtMs
      this.persist()

      this.emitAudit({
        action: 'connector.revoked',
        outcome: 'allow',
        tenantId: actor.tenantId,
        actorId: actor.ownerId,
        deviceId: actor.deviceId,
        resourceId: connectorId,
        reasonCode: 'REVOKED'
      })
    }
    return this.toPublicView(record)
  }

  private requireAuthorizedRecord(
    actor: VaultActorContext,
    connectorId: string,
    opts: { allowRevoked: boolean }
  ): StoredConnectorRecord {
    const record = this.records.get(connectorId)
    if (!record || record.tenantId !== actor.tenantId) {
      throw new CloudConnectorError('NOT_FOUND', 'Connector not found', 404)
    }
    if (record.ownerId !== actor.ownerId && record.accountId !== actor.accountId) {
      throw new CloudConnectorError('FORBIDDEN', 'Connector access denied', 403)
    }
    if (!opts.allowRevoked && (record.revoked || !record.sealedSecret)) {
      throw new CloudConnectorError('REVOKED', 'Connector has been revoked', 403)
    }
    return record
  }
}
