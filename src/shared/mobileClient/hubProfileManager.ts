/**
 * Cross-platform Multi-Hub Configuration & `(hubId, accountId)` Isolated Switch Manager.
 *
 * Shared across PC (Windows/macOS/Linux), Android, iOS, and Web clients:
 * - Zero hardcoded default host or single desktop binding.
 * - Full CRUD for multiple `HubProfile`s + optional QR/bundle import + connection probe
 *   (domain, protocol version, minClientVersion, latency, TLS 1.3 enforcement).
 * - Preserves legacy LAN pairing strictly as an opt-in profile (`kind: 'legacy_lan'`,
 *   disabled by default, requires explicit high-risk user confirmation).
 * - Explicitly surfaces Web browser security constraints (browser-managed TLS, CORS,
 *   absence of hardware Keystore/Keychain).
 * - Isolates local conversation cache, offline outbox, sync cursors, device identity,
 *   and short-lived credentials strictly by `(hubId, accountId)` namespace.
 * - Never auto-migrates DMs, credentials, device identities, or queued messages across Hubs;
 *   always computes and returns an unsynced-data warning summary before switching.
 *
 * Pure ES2023 module (no Node/DOM imports); all persisted/wire snapshots are language-agnostic
 * JSON-serializable structures compatible with a future Rust Hub backend.
 */

import {
  makeHubAccountNamespace,
  type HubAccountNamespaceKey,
  type HubClientPlatform,
  type HubConnectionState,
  type HubConnectionTestResult,
  type HubHandshakeInfo,
  type HubPairingImportSource,
  type HubProfile,
  type HubProfileKind,
  type HubProfileSwitchWarning,
  type WebBrowserSecurityNotice
} from '../hub/types'
import {
  MobileHubSessionGuard,
  MobileOfflineOutbox,
  validateHubEndpoint,
  type LocalCleanupDirective,
  type MobileOutboundIntent,
  type MobileRoutingEnvironment,
  type OutboxSubmitResult,
  type QueuedOutboxRecord,
  type SessionAuthResult,
  type TrustedDeviceRegistration
} from './sessionGuard'

export interface CachedConversationMessage {
  readonly messageId: string
  readonly conversationId: string
  readonly seq: number
  readonly authorId: string
  readonly text: string
  readonly occurredAtMs: number
}

export interface AddHubProfileInput {
  readonly hubId: string
  readonly displayName: string
  readonly endpointUrl: string
  readonly kind?: HubProfileKind
  readonly allowIsolatedLoopback?: boolean
  readonly legacyLanOptInConfirmed?: boolean
  readonly pairingSource?: HubPairingImportSource
  readonly trustedCertPinSha256?: string
  readonly nowMs?: number
}

export interface UpdateHubProfilePatch {
  readonly displayName?: string
  readonly endpointUrl?: string
  readonly kind?: HubProfileKind
  readonly allowIsolatedLoopback?: boolean
  readonly legacyLanOptInConfirmed?: boolean
  readonly trustedCertPinSha256?: string
  readonly nowMs?: number
}

export interface TrustedPairingImportBundle {
  readonly schemaVersion: 1
  readonly hubId: string
  readonly displayName: string
  readonly endpointUrl: string
  readonly kind?: HubProfileKind
  readonly pairingSource: HubPairingImportSource
  readonly trustedCertPinSha256?: string
  readonly allowIsolatedLoopback?: boolean
  readonly legacyLanOptInConfirmed?: boolean
}

export type HubProfileManagerErrorCode =
  | 'invalid_hub_id'
  | 'duplicate_hub_id'
  | 'hub_not_found'
  | 'legacy_lan_opt_in_required'
  | 'legacy_lan_unsupported_on_web'
  | 'invalid_pairing_bundle'
  | 'endpoint_validation_failed'
  | 'device_identity_reused_across_hubs'
  | 'account_not_authenticated'
  | 'unsynced_changes_confirmation_required'
  | 'hub_revoked'
  | 'hub_offline'

export type HubProfileMutationResult =
  | {
      readonly ok: true
      readonly profile: HubProfile
      readonly browserSecurityNotice?: WebBrowserSecurityNotice
    }
  | {
      readonly ok: false
      readonly code: HubProfileManagerErrorCode
      readonly detailCode?: string
      readonly message: string
    }

export type HubSwitchResult =
  | {
      readonly ok: true
      readonly activeHubId: string
      readonly activeAccountId: string
      readonly activeNamespace: HubAccountNamespaceKey
      readonly profile: HubProfile
      readonly previousSwitchWarning?: HubProfileSwitchWarning
      readonly browserSecurityNotice?: WebBrowserSecurityNotice
    }
  | {
      readonly ok: false
      readonly code: HubProfileManagerErrorCode
      readonly message: string
      readonly warning?: HubProfileSwitchWarning
    }

export interface HubProbeResponse {
  readonly handshake: HubHandshakeInfo
  readonly latencyMs: number
}

export type HubConnectionProbe = (profile: HubProfile) => Promise<HubProbeResponse>

interface IsolatedHubAccountVault {
  readonly namespaceKey: HubAccountNamespaceKey
  readonly hubId: string
  readonly accountId: string
  readonly sessionGuard: MobileHubSessionGuard
  readonly outbox: MobileOfflineOutbox
  readonly messagesByConversation: Map<string, CachedConversationMessage[]>
  readonly cursorsByKey: Map<string, string>
  readonly dirtyCursorKeys: Set<string>
  deviceId: string | null
  sessionTokenId: string | null
}

export interface IsolatedNamespaceSnapshot {
  readonly namespaceKey: HubAccountNamespaceKey
  readonly hubId: string
  readonly accountId: string
  readonly deviceId: string | null
  readonly sessionStatus: ReturnType<MobileHubSessionGuard['getStatus']>
  readonly pendingOutboxEntries: readonly QueuedOutboxRecord[]
  readonly cachedConversationIds: readonly string[]
  readonly cachedMessageCount: number
  readonly cursors: Readonly<Record<string, string>>
  readonly dirtyCursorKeys: readonly string[]
}

const SAFE_HUB_ID_RE = /^[A-Za-z0-9._-]{2,64}$/
const SHA256_PIN_RE = /^(?:[0-9a-fA-F]{64}|(?:[0-9a-fA-F]{2}:){31}[0-9a-fA-F]{2})$/
const FORBIDDEN_PAIRING_KEYS = new Set([
  'accessToken',
  'refreshToken',
  'password',
  'apiKey',
  'cookie',
  'privateKey',
  'secret'
])

export function getWebBrowserSecurityNotice(
  platform: HubClientPlatform
): WebBrowserSecurityNotice | undefined {
  if (platform !== 'web') return undefined
  return {
    tlsManagedByBrowser: true,
    corsRequiredOnHub: true,
    hardwareKeystoreAvailable: false,
    warnings: [
      'Web 端 TLS 证书校验由浏览器托管，无法执行原生证书固定（Certificate Pinning）。',
      '目标 Hub 必须配置严格的 CORS 白名单与 HTTPS/WSS TLS 1.3，否则浏览器将拦截跨域连接。',
      'Web 端缺少系统硬件 Keystore/Keychain，禁止持久化长期凭据或自动缓存敏感私聊明文。'
    ]
  }
}

export class HubProfileManager {
  readonly clientPlatform: HubClientPlatform
  private readonly profiles = new Map<string, HubProfile>()
  private readonly vaults = new Map<HubAccountNamespaceKey, IsolatedHubAccountVault>()
  private activeHubId: string | null = null
  private activeAccountId: string | null = null

  constructor(options: { readonly clientPlatform: HubClientPlatform }) {
    this.clientPlatform = options.clientPlatform
  }

  getBrowserSecurityNotice(): WebBrowserSecurityNotice | undefined {
    return getWebBrowserSecurityNotice(this.clientPlatform)
  }

  listProfiles(): readonly HubProfile[] {
    return Array.from(this.profiles.values()).map((profile) => ({ ...profile }))
  }

  getProfile(hubId: string): HubProfile | undefined {
    const profile = this.profiles.get(hubId)
    return profile ? { ...profile } : undefined
  }

  getActiveSelection(): {
    readonly hubId: string | null
    readonly accountId: string | null
    readonly namespaceKey: HubAccountNamespaceKey | null
  } {
    const namespaceKey =
      this.activeHubId && this.activeAccountId
        ? makeHubAccountNamespace(this.activeHubId, this.activeAccountId)
        : null
    return {
      hubId: this.activeHubId,
      accountId: this.activeAccountId,
      namespaceKey
    }
  }

  private validateProfileEndpoint(params: {
    readonly kind: HubProfileKind
    readonly endpointUrl: string
    readonly allowIsolatedLoopback?: boolean
    readonly legacyLanOptInConfirmed?: boolean
  }):
    | {
        readonly ok: true
        readonly normalizedOrigin: string
        readonly domain: string
        readonly enforcedMinTlsVersion: 'TLSv1.3' | 'loopback_cleartext' | 'legacy_lan_high_risk'
      }
    | {
        readonly ok: false
        readonly code: HubProfileManagerErrorCode
        readonly detailCode?: string
        readonly message: string
      } {
    if (params.kind === 'legacy_lan') {
      if (this.clientPlatform === 'web') {
        return {
          ok: false,
          code: 'legacy_lan_unsupported_on_web',
          message: 'Web clients cannot use cleartext legacy_lan profiles due to browser mixed-content and CORS restrictions.'
        }
      }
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
          message: 'Credentials must not be embedded in the legacy LAN URL.'
        }
      }
      for (const key of parsed.searchParams.keys()) {
        if (['token', 'access_token', 'refresh_token', 'secret', 'auth'].includes(key.toLowerCase())) {
          return {
            ok: false,
            code: 'endpoint_validation_failed',
            detailCode: 'token_in_query_forbidden',
            message: `Sensitive query parameter "${key}" is forbidden in Hub profile URLs.`
          }
        }
      }
      return {
        ok: true,
        normalizedOrigin: `${protocol}//${parsed.host}`,
        domain: parsed.host,
        enforcedMinTlsVersion:
          protocol === 'https:' || protocol === 'wss:' ? 'TLSv1.3' : 'legacy_lan_high_risk'
      }
    }

    const tlsCheck = validateHubEndpoint(params.endpointUrl, {
      minTlsVersion: 'TLSv1.3',
      allowIsolatedLoopback: params.allowIsolatedLoopback === true
    })
    if (!tlsCheck.ok) {
      return {
        ok: false,
        code: 'endpoint_validation_failed',
        detailCode: tlsCheck.code,
        message: tlsCheck.message
      }
    }
    const parsed = new URL(tlsCheck.normalizedOrigin)
    return {
      ok: true,
      normalizedOrigin: tlsCheck.normalizedOrigin,
      domain: parsed.host,
      enforcedMinTlsVersion: tlsCheck.enforcedMinTlsVersion
    }
  }

  addProfile(input: AddHubProfileInput): HubProfileMutationResult {
    const hubId = input.hubId.trim()
    if (!SAFE_HUB_ID_RE.test(hubId)) {
      return {
        ok: false,
        code: 'invalid_hub_id',
        message: 'hubId must be 2–64 safe characters (letters, digits, ".", "_", "-").'
      }
    }
    if (this.profiles.has(hubId)) {
      return {
        ok: false,
        code: 'duplicate_hub_id',
        message: `Hub profile "${hubId}" already exists.`
      }
    }
    if (input.trustedCertPinSha256 && !SHA256_PIN_RE.test(input.trustedCertPinSha256.trim())) {
      return {
        ok: false,
        code: 'endpoint_validation_failed',
        detailCode: 'invalid_cert_pin',
        message: 'trustedCertPinSha256 must be a valid SHA-256 hex fingerprint.'
      }
    }

    const kind: HubProfileKind = input.kind ?? 'standalone_hub'
    const endpointCheck = this.validateProfileEndpoint({
      kind,
      endpointUrl: input.endpointUrl,
      allowIsolatedLoopback: input.allowIsolatedLoopback,
      legacyLanOptInConfirmed: input.legacyLanOptInConfirmed
    })
    if (!endpointCheck.ok) return endpointCheck

    const nowMs = input.nowMs ?? Date.now()
    const profile: HubProfile = {
      hubId,
      displayName: input.displayName.trim() || endpointCheck.domain,
      kind,
      endpointUrl: endpointCheck.normalizedOrigin,
      domain: endpointCheck.domain,
      allowIsolatedLoopback: input.allowIsolatedLoopback,
      legacyLanOptInConfirmed: kind === 'legacy_lan' ? true : undefined,
      pairingSource: input.pairingSource ?? 'manual',
      trustedCertPinSha256: input.trustedCertPinSha256?.trim().toLowerCase(),
      connectionState: 'disconnected',
      createdAtMs: nowMs,
      updatedAtMs: nowMs
    }

    this.profiles.set(hubId, profile)
    return {
      ok: true,
      profile: { ...profile },
      browserSecurityNotice: this.getBrowserSecurityNotice()
    }
  }

  updateProfile(hubId: string, patch: UpdateHubProfilePatch): HubProfileMutationResult {
    const existing = this.profiles.get(hubId)
    if (!existing) {
      return { ok: false, code: 'hub_not_found', message: `Hub profile "${hubId}" not found.` }
    }

    const nextKind = patch.kind ?? existing.kind
    const nextUrl = patch.endpointUrl ?? existing.endpointUrl
    const nextAllowLoopback = patch.allowIsolatedLoopback ?? existing.allowIsolatedLoopback
    const nextLegacyConfirmed =
      patch.legacyLanOptInConfirmed ?? (nextKind === 'legacy_lan' ? existing.legacyLanOptInConfirmed : undefined)

    if (patch.trustedCertPinSha256 && !SHA256_PIN_RE.test(patch.trustedCertPinSha256.trim())) {
      return {
        ok: false,
        code: 'endpoint_validation_failed',
        detailCode: 'invalid_cert_pin',
        message: 'trustedCertPinSha256 must be a valid SHA-256 hex fingerprint.'
      }
    }

    const endpointCheck = this.validateProfileEndpoint({
      kind: nextKind,
      endpointUrl: nextUrl,
      allowIsolatedLoopback: nextAllowLoopback,
      legacyLanOptInConfirmed: nextLegacyConfirmed
    })
    if (!endpointCheck.ok) return endpointCheck

    const endpointChanged =
      endpointCheck.normalizedOrigin !== existing.endpointUrl || nextKind !== existing.kind
    const nowMs = patch.nowMs ?? Date.now()

    const updated: HubProfile = {
      ...existing,
      displayName: patch.displayName !== undefined ? patch.displayName.trim() || endpointCheck.domain : existing.displayName,
      kind: nextKind,
      endpointUrl: endpointCheck.normalizedOrigin,
      domain: endpointCheck.domain,
      allowIsolatedLoopback: nextAllowLoopback,
      legacyLanOptInConfirmed: nextKind === 'legacy_lan' ? true : undefined,
      trustedCertPinSha256:
        patch.trustedCertPinSha256 !== undefined
          ? patch.trustedCertPinSha256.trim().toLowerCase()
          : existing.trustedCertPinSha256,
      connectionState: endpointChanged ? 'disconnected' : existing.connectionState,
      protocolVersion: endpointChanged ? undefined : existing.protocolVersion,
      minClientVersion: endpointChanged ? undefined : existing.minClientVersion,
      latencyMs: endpointChanged ? undefined : existing.latencyMs,
      updatedAtMs: nowMs
    }

    this.profiles.set(hubId, updated)
    return {
      ok: true,
      profile: { ...updated },
      browserSecurityNotice: this.getBrowserSecurityNotice()
    }
  }

  removeProfile(hubId: string): {
    readonly ok: boolean
    readonly purgedNamespaces: readonly HubAccountNamespaceKey[]
  } {
    if (!this.profiles.has(hubId)) {
      return { ok: false, purgedNamespaces: [] }
    }
    this.profiles.delete(hubId)

    const purgedNamespaces: HubAccountNamespaceKey[] = []
    for (const [key, vault] of this.vaults) {
      if (vault.hubId === hubId) {
        vault.sessionGuard.revoke('user_logout')
        vault.outbox.purgeAll()
        vault.messagesByConversation.clear()
        vault.cursorsByKey.clear()
        vault.dirtyCursorKeys.clear()
        this.vaults.delete(key)
        purgedNamespaces.push(key)
      }
    }

    if (this.activeHubId === hubId) {
      this.activeHubId = null
      this.activeAccountId = null
    }

    return { ok: true, purgedNamespaces }
  }

  /**
   * Imports a trusted pairing payload (from QR scan or JSON bundle).
   * Rejects payloads attempting to smuggle raw credentials or bypass TLS/legacy opt-in.
   */
  importTrustedPairing(rawJsonOrBundle: string | TrustedPairingImportBundle, nowMs?: number): HubProfileMutationResult {
    let parsed: unknown
    if (typeof rawJsonOrBundle === 'string') {
      try {
        parsed = JSON.parse(rawJsonOrBundle)
      } catch {
        return {
          ok: false,
          code: 'invalid_pairing_bundle',
          message: 'Pairing QR/bundle is not valid JSON.'
        }
      }
    } else {
      parsed = rawJsonOrBundle
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        code: 'invalid_pairing_bundle',
        message: 'Pairing bundle must be a JSON object.'
      }
    }

    const record = parsed as Record<string, unknown>
    for (const forbiddenKey of FORBIDDEN_PAIRING_KEYS) {
      if (forbiddenKey in record) {
        return {
          ok: false,
          code: 'invalid_pairing_bundle',
          message: `Pairing bundle must not embed raw credential field "${forbiddenKey}". Authenticate independently after import.`
        }
      }
    }

    if (
      record.schemaVersion !== 1 ||
      typeof record.hubId !== 'string' ||
      typeof record.displayName !== 'string' ||
      typeof record.endpointUrl !== 'string' ||
      (record.pairingSource !== 'qr_scan' && record.pairingSource !== 'trusted_bundle' && record.pairingSource !== 'manual')
    ) {
      return {
        ok: false,
        code: 'invalid_pairing_bundle',
        message: 'Pairing bundle is missing required schemaVersion=1, hubId, displayName, endpointUrl, or pairingSource.'
      }
    }

    return this.addProfile({
      hubId: record.hubId,
      displayName: record.displayName,
      endpointUrl: record.endpointUrl,
      kind: record.kind === 'legacy_lan' ? 'legacy_lan' : 'standalone_hub',
      pairingSource: record.pairingSource,
      trustedCertPinSha256: typeof record.trustedCertPinSha256 === 'string' ? record.trustedCertPinSha256 : undefined,
      allowIsolatedLoopback: record.allowIsolatedLoopback === true,
      legacyLanOptInConfirmed: record.legacyLanOptInConfirmed === true,
      nowMs
    })
  }

  async testConnection(
    hubId: string,
    probe: HubConnectionProbe,
    nowMs = Date.now()
  ): Promise<HubConnectionTestResult> {
    const profile = this.profiles.get(hubId)
    if (!profile) {
      return {
        ok: false,
        errorCode: 'hub_not_found',
        errorMessage: `Hub profile "${hubId}" not found.`
      }
    }

    const endpointCheck = this.validateProfileEndpoint({
      kind: profile.kind,
      endpointUrl: profile.endpointUrl,
      allowIsolatedLoopback: profile.allowIsolatedLoopback,
      legacyLanOptInConfirmed: profile.legacyLanOptInConfirmed
    })
    if (!endpointCheck.ok) {
      this.profiles.set(hubId, {
        ...profile,
        connectionState: 'disconnected',
        lastErrorCode: endpointCheck.detailCode ?? endpointCheck.code,
        lastErrorMessage: endpointCheck.message,
        updatedAtMs: nowMs
      })
      return {
        ok: false,
        hubId,
        domain: profile.domain,
        errorCode: endpointCheck.detailCode ?? endpointCheck.code,
        errorMessage: endpointCheck.message,
        browserSecurityNotice: this.getBrowserSecurityNotice()
      }
    }

    try {
      const response = await probe(profile)
      if (response.handshake.hubId !== hubId) {
        const message = `Hub identity mismatch: profile expects "${hubId}" but remote endpoint advertised "${response.handshake.hubId}".`
        this.profiles.set(hubId, {
          ...profile,
          connectionState: 'disconnected',
          lastErrorCode: 'hub_identity_mismatch',
          lastErrorMessage: message,
          updatedAtMs: nowMs
        })
        return {
          ok: false,
          hubId,
          domain: profile.domain,
          errorCode: 'hub_identity_mismatch',
          errorMessage: message,
          browserSecurityNotice: this.getBrowserSecurityNotice()
        }
      }

      const nextState: HubConnectionState =
        profile.connectionState === 'revoked' ? 'revoked' : 'connected'
      const updated: HubProfile = {
        ...profile,
        protocolVersion: response.handshake.protocolVersion,
        minClientVersion: response.handshake.minClientVersion,
        latencyMs: Math.max(0, Math.round(response.latencyMs)),
        connectionState: nextState,
        lastConnectedAtMs: nowMs,
        lastErrorCode: undefined,
        lastErrorMessage: undefined,
        updatedAtMs: nowMs
      }
      this.profiles.set(hubId, updated)
      return {
        ok: true,
        hubId,
        domain: updated.domain,
        protocolVersion: updated.protocolVersion,
        minClientVersion: updated.minClientVersion,
        latencyMs: updated.latencyMs,
        enforcedMinTlsVersion: endpointCheck.enforcedMinTlsVersion,
        browserSecurityNotice: this.getBrowserSecurityNotice()
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      this.profiles.set(hubId, {
        ...profile,
        connectionState: 'offline',
        latencyMs: undefined,
        lastErrorCode: 'hub_offline',
        lastErrorMessage: errorMessage,
        updatedAtMs: nowMs
      })
      return {
        ok: false,
        hubId,
        domain: profile.domain,
        errorCode: 'hub_offline',
        errorMessage,
        browserSecurityNotice: this.getBrowserSecurityNotice()
      }
    }
  }

  private getOrCreateVault(hubId: string, accountId: string): IsolatedHubAccountVault {
    const namespaceKey = makeHubAccountNamespace(hubId, accountId)
    let vault = this.vaults.get(namespaceKey)
    if (!vault) {
      vault = {
        namespaceKey,
        hubId,
        accountId,
        sessionGuard: new MobileHubSessionGuard(),
        outbox: new MobileOfflineOutbox(),
        messagesByConversation: new Map(),
        cursorsByKey: new Map(),
        dirtyCursorKeys: new Set(),
        deviceId: null,
        sessionTokenId: null
      }
      this.vaults.set(namespaceKey, vault)
    }
    return vault
  }

  /**
   * Authenticates an independent `(hubId, accountId)` session with its own per-Hub device identity.
   * Forbids reusing the same `deviceId` or `sessionTokenId` across different Hubs.
   */
  authenticateAccount(
    hubId: string,
    registration: TrustedDeviceRegistration,
    nowMs = Date.now()
  ): SessionAuthResult | { readonly ok: false; readonly code: HubProfileManagerErrorCode; readonly message: string } {
    const profile = this.profiles.get(hubId)
    if (!profile) {
      return { ok: false, code: 'hub_not_found', message: `Hub profile "${hubId}" not found.` }
    }

    // Enforce independent per-Hub device identity & credentials (no cross-Hub credential reuse).
    for (const existing of this.vaults.values()) {
      if (existing.hubId !== hubId) {
        if (existing.deviceId && existing.deviceId === registration.deviceId.trim()) {
          return {
            ok: false,
            code: 'device_identity_reused_across_hubs',
            message: `Device identity "${registration.deviceId}" is already bound to Hub "${existing.hubId}". Each Hub requires an independent device identity.`
          }
        }
        if (existing.sessionTokenId && existing.sessionTokenId === registration.sessionTokenId.trim()) {
          return {
            ok: false,
            code: 'device_identity_reused_across_hubs',
            message: `Session token "${registration.sessionTokenId}" is already bound to Hub "${existing.hubId}".`
          }
        }
      }
    }

    const vault = this.getOrCreateVault(hubId, registration.accountId)
    const regResult = vault.sessionGuard.registerTrustedDevice(registration, nowMs)
    if (!regResult.ok) return regResult

    vault.deviceId = regResult.deviceId
    vault.sessionTokenId = regResult.sessionTokenId

    this.profiles.set(hubId, {
      ...profile,
      activeAccountId: regResult.accountId,
      deviceId: regResult.deviceId,
      connectionState: profile.connectionState === 'revoked' ? 'disconnected' : profile.connectionState,
      updatedAtMs: nowMs
    })

    return regResult
  }

  /**
   * Revokes ONLY `(hubId, accountId)` and wipes its isolated vault/cache/outbox/cursors.
   * Leaves every other Hub and account namespace strictly untouched.
   */
  revokeHubAccount(
    hubId: string,
    accountId: string,
    reason: LocalCleanupDirective['reason'] = 'server_revoked',
    nowMs = Date.now()
  ): LocalCleanupDirective | null {
    const namespaceKey = makeHubAccountNamespace(hubId, accountId)
    const vault = this.vaults.get(namespaceKey)
    if (!vault) return null

    const directive = vault.sessionGuard.revoke(reason)
    vault.outbox.purgeAll()
    vault.messagesByConversation.clear()
    vault.cursorsByKey.clear()
    vault.dirtyCursorKeys.clear()
    vault.deviceId = null
    vault.sessionTokenId = null

    const profile = this.profiles.get(hubId)
    if (profile && profile.activeAccountId === accountId) {
      this.profiles.set(hubId, {
        ...profile,
        connectionState: 'revoked',
        lastErrorCode: 'device_revoked',
        lastErrorMessage: `Session for (${hubId}, ${accountId}) was revoked (${reason}).`,
        updatedAtMs: nowMs
      })
    }

    return directive
  }

  /**
   * Computes unsynced/pending state for `(hubId, accountId)` prior to switching Hubs.
   * Always declares `migrationBlockedPolicy: 'strict_no_auto_migration'`.
   */
  inspectSwitchWarning(hubId: string, accountId: string): HubProfileSwitchWarning {
    const namespaceKey = makeHubAccountNamespace(hubId, accountId)
    const vault = this.vaults.get(namespaceKey)
    const pendingEntries = vault ? vault.outbox.listPending() : []
    const unsyncedConversations = new Set(pendingEntries.map((entry) => entry.intent.conversationId))
    const dirtyCursorCount = vault ? vault.dirtyCursorKeys.size : 0
    const hasUnsyncedData = pendingEntries.length > 0 || dirtyCursorCount > 0

    const warningMessage = hasUnsyncedData
      ? `旧 Hub "${hubId}"（账号 "${accountId}"）仍有 ${pendingEntries.length} 条待发送消息（涉及 ${unsyncedConversations.size} 个会话）与 ${dirtyCursorCount} 个未同步游标。切换后将保留在原隔离命名空间，严禁自动迁移到新 Hub。`
      : `旧 Hub "${hubId}"（账号 "${accountId}"）无待发送或未同步数据；切换后与新 Hub 严格隔离，不迁移任何历史、凭据或设备身份。`

    return {
      previousHubId: hubId,
      previousAccountId: accountId,
      pendingOutboxCount: pendingEntries.length,
      unsyncedConversationCount: unsyncedConversations.size,
      dirtyCursorCount,
      hasUnsyncedData,
      migrationBlockedPolicy: 'strict_no_auto_migration',
      warningMessage
    }
  }

  /**
   * Switches active `(hubId, accountId)` cleanly with strict zero-migration isolation.
   * When `requireConfirmationWhenUnsynced` is true and the previous Hub has pending outbox
   * or dirty cursors, blocks until caller re-invokes with `acknowledgeUnsyncedWarning: true`.
   */
  switchActiveHub(
    targetHubId: string,
    targetAccountId: string,
    options?: {
      readonly requireConfirmationWhenUnsynced?: boolean
      readonly acknowledgeUnsyncedWarning?: boolean
      readonly nowMs?: number
    }
  ): HubSwitchResult {
    const targetProfile = this.profiles.get(targetHubId)
    if (!targetProfile) {
      return {
        ok: false,
        code: 'hub_not_found',
        message: `Target Hub profile "${targetHubId}" does not exist.`
      }
    }

    const nowMs = options?.nowMs ?? Date.now()
    const targetNamespace = makeHubAccountNamespace(targetHubId, targetAccountId)
    const targetVault = this.vaults.get(targetNamespace)
    if (!targetVault) {
      return {
        ok: false,
        code: 'account_not_authenticated',
        message: `Account "${targetAccountId}" has not completed independent login/authorization on Hub "${targetHubId}".`
      }
    }
    const targetStatus = targetVault.sessionGuard.getStatus(nowMs)
    if (targetStatus === 'revoked') {
      return {
        ok: false,
        code: 'hub_revoked',
        message: `Device session on Hub "${targetHubId}" for account "${targetAccountId}" is revoked.`
      }
    }
    if (targetStatus === 'unregistered') {
      return {
        ok: false,
        code: 'account_not_authenticated',
        message: `Account "${targetAccountId}" is not registered on Hub "${targetHubId}".`
      }
    }

    let previousSwitchWarning: HubProfileSwitchWarning | undefined
    if (
      this.activeHubId &&
      this.activeAccountId &&
      (this.activeHubId !== targetHubId || this.activeAccountId !== targetAccountId)
    ) {
      previousSwitchWarning = this.inspectSwitchWarning(this.activeHubId, this.activeAccountId)
      if (
        options?.requireConfirmationWhenUnsynced === true &&
        previousSwitchWarning.hasUnsyncedData &&
        options?.acknowledgeUnsyncedWarning !== true
      ) {
        return {
          ok: false,
          code: 'unsynced_changes_confirmation_required',
          message: previousSwitchWarning.warningMessage,
          warning: previousSwitchWarning
        }
      }

      const prevProfile = this.profiles.get(this.activeHubId)
      if (prevProfile && prevProfile.connectionState === 'connected') {
        this.profiles.set(this.activeHubId, {
          ...prevProfile,
          connectionState: 'disconnected',
          updatedAtMs: nowMs
        })
      }
    }

    this.activeHubId = targetHubId
    this.activeAccountId = targetAccountId

    const updatedTarget: HubProfile = {
      ...targetProfile,
      activeAccountId: targetAccountId,
      deviceId: targetVault.deviceId ?? targetProfile.deviceId,
      connectionState:
        targetProfile.connectionState === 'offline' ? 'offline' : 'connected',
      updatedAtMs: nowMs
    }
    this.profiles.set(targetHubId, updatedTarget)

    return {
      ok: true,
      activeHubId: targetHubId,
      activeAccountId: targetAccountId,
      activeNamespace: targetNamespace,
      profile: { ...updatedTarget },
      previousSwitchWarning,
      browserSecurityNotice: this.getBrowserSecurityNotice()
    }
  }

  disconnectHub(hubId: string, nowMs = Date.now()): HubProfile | undefined {
    const profile = this.profiles.get(hubId)
    if (!profile) return undefined
    const updated: HubProfile = {
      ...profile,
      connectionState: profile.connectionState === 'revoked' ? 'revoked' : 'disconnected',
      updatedAtMs: nowMs
    }
    this.profiles.set(hubId, updated)
    return { ...updated }
  }

  markHubOffline(hubId: string, errorMessage: string, nowMs = Date.now()): HubProfile | undefined {
    const profile = this.profiles.get(hubId)
    if (!profile) return undefined
    const updated: HubProfile = {
      ...profile,
      connectionState: 'offline',
      latencyMs: undefined,
      lastErrorCode: 'hub_offline',
      lastErrorMessage: errorMessage,
      updatedAtMs: nowMs
    }
    this.profiles.set(hubId, updated)
    return { ...updated }
  }

  async reconnectHub(
    hubId: string,
    probe: HubConnectionProbe,
    nowMs = Date.now()
  ): Promise<HubConnectionTestResult> {
    const profile = this.profiles.get(hubId)
    if (!profile) {
      return { ok: false, errorCode: 'hub_not_found', errorMessage: `Hub profile "${hubId}" not found.` }
    }
    if (profile.connectionState === 'revoked') {
      return {
        ok: false,
        hubId,
        domain: profile.domain,
        errorCode: 'device_revoked',
        errorMessage: `Hub "${hubId}" device session is revoked; re-pairing is required.`
      }
    }
    this.profiles.set(hubId, { ...profile, connectionState: 'connecting', updatedAtMs: nowMs })
    return this.testConnection(hubId, probe, nowMs)
  }

  /* ------------------------------------------------------------------------ */
  /* Isolated `(hubId, accountId)` Cache, Outbox & Cursor Operations          */
  /* ------------------------------------------------------------------------ */

  cacheMessages(
    hubId: string,
    accountId: string,
    conversationId: string,
    messages: readonly CachedConversationMessage[]
  ): void {
    const vault = this.getOrCreateVault(hubId, accountId)
    const existing = vault.messagesByConversation.get(conversationId) ?? []
    const byId = new Map<string, CachedConversationMessage>()
    for (const msg of existing) byId.set(msg.messageId, msg)
    for (const msg of messages) byId.set(msg.messageId, msg)
    const merged = Array.from(byId.values()).sort((a, b) => a.seq - b.seq)
    vault.messagesByConversation.set(conversationId, merged)
  }

  getCachedMessages(
    hubId: string,
    accountId: string,
    conversationId: string
  ): readonly CachedConversationMessage[] {
    const vault = this.vaults.get(makeHubAccountNamespace(hubId, accountId))
    return vault?.messagesByConversation.get(conversationId)?.slice() ?? []
  }

  setCursor(
    hubId: string,
    accountId: string,
    cursorKey: string,
    opaqueCursor: string,
    dirty = false
  ): void {
    const vault = this.getOrCreateVault(hubId, accountId)
    vault.cursorsByKey.set(cursorKey, opaqueCursor)
    if (dirty) {
      vault.dirtyCursorKeys.add(cursorKey)
    } else {
      vault.dirtyCursorKeys.delete(cursorKey)
    }
  }

  getCursor(hubId: string, accountId: string, cursorKey: string): string | undefined {
    const vault = this.vaults.get(makeHubAccountNamespace(hubId, accountId))
    return vault?.cursorsByKey.get(cursorKey)
  }

  enqueueOfflineMessage(
    hubId: string,
    accountId: string,
    intent: MobileOutboundIntent,
    env?: Partial<MobileRoutingEnvironment> & { readonly nowMs?: number }
  ): OutboxSubmitResult {
    const vault = this.getOrCreateVault(hubId, accountId)
    const profile = this.profiles.get(hubId)
    const sessionStatus = env?.sessionStatus ?? vault.sessionGuard.getStatus(env?.nowMs ?? intent.createdAtMs)
    const hubOnline =
      env?.hubOnline ?? (profile ? profile.connectionState === 'connected' : false)
    const desktopNodeOnline = env?.desktopNodeOnline ?? false
    return vault.outbox.submit(intent, {
      hubOnline,
      desktopNodeOnline,
      sessionStatus
    })
  }

  getOutbox(hubId: string, accountId: string): MobileOfflineOutbox | undefined {
    return this.vaults.get(makeHubAccountNamespace(hubId, accountId))?.outbox
  }

  getSessionGuard(hubId: string, accountId: string): MobileHubSessionGuard | undefined {
    return this.vaults.get(makeHubAccountNamespace(hubId, accountId))?.sessionGuard
  }

  getNamespaceSnapshot(
    hubId: string,
    accountId: string,
    nowMs = Date.now()
  ): IsolatedNamespaceSnapshot | undefined {
    const namespaceKey = makeHubAccountNamespace(hubId, accountId)
    const vault = this.vaults.get(namespaceKey)
    if (!vault) return undefined

    let cachedMessageCount = 0
    for (const list of vault.messagesByConversation.values()) {
      cachedMessageCount += list.length
    }
    const cursors: Record<string, string> = {}
    for (const [k, v] of vault.cursorsByKey) cursors[k] = v

    return {
      namespaceKey,
      hubId: vault.hubId,
      accountId: vault.accountId,
      deviceId: vault.deviceId,
      sessionStatus: vault.sessionGuard.getStatus(nowMs),
      pendingOutboxEntries: vault.outbox.listPending(),
      cachedConversationIds: Array.from(vault.messagesByConversation.keys()),
      cachedMessageCount,
      cursors,
      dirtyCursorKeys: Array.from(vault.dirtyCursorKeys)
    }
  }
}
