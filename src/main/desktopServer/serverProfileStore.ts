import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createMutex } from '@shared/proxyPool'
import {
  makeHubAccountNamespace,
  type HubAccountNamespaceKey,
  type HubConnectionState,
  type HubProfile,
  type HubProfileKind
} from '@shared/hub/types'
import {
  isValidDesktopHubId,
  normalizeCertFingerprintSha256,
  SERVER_NOT_REMOVED,
  validateDesktopServerEndpoint,
  type DesktopSafeStorageHealthView,
  type DesktopServerActiveSelection,
  type DesktopServerNamespaceRef,
  type DesktopServerProfileMutationResult,
  type DesktopServerProfileUpsertInput,
  type DesktopServerRemoveResult,
  type DesktopServerSessionCredentialInput,
  type DesktopServerSessionStatusView,
  type DesktopServerSetActiveInput,
  type DesktopServerSetActiveResult,
  type DesktopServerTestConnectionResult,
  type LegacyLanMigrationStatus
} from '@shared/desktopServerBridge'
import { readJsonFile, writeJsonAtomicAsync } from '../jsonFile'
import {
  isLinuxBasicTextBackend,
  isSafeStorageBackendAvailable,
  isSafeStorageEncryptionAvailable,
  keychainUnavailableMessage,
  linuxBasicTextUnavailableMessage,
  type SafeStorageLike
} from '../safeStorageGuard'

export const DESKTOP_SERVER_PROFILES_FILE = 'desktop-server-profiles.json'
export const DESKTOP_SERVER_CREDENTIALS_FILE = 'desktop-server-credentials.json'
const LEGACY_MOBILE_SYNC_ENABLED_FILE = 'mobile-sync-enabled.json'
const LEGACY_MOBILE_SYNC_DEVICES_FILE = 'mobile-sync-devices.json'

export interface DesktopSafeStorageAdapter extends SafeStorageLike {
  encryptString?: (plain: string) => Buffer
  decryptString?: (encrypted: Buffer) => string
  encryptStringAsync?: (plain: string) => Promise<Buffer>
  decryptStringAsync?: (encrypted: Buffer) => Promise<{ result: string; shouldReEncrypt?: boolean }>
}

interface PersistedProfilesDisk {
  schemaVersion: 1
  activeHubId: string | null
  activeAccountId: string | null
  legacyLanMigrationDismissed: boolean
  profiles: HubProfile[]
}

interface EncryptedCredentialEntry {
  enc: string
  updatedAtMs: number
  hubId: string
  accountId: string
  deviceId: string
}

type EncryptedCredentialStore = Record<string, EncryptedCredentialEntry>

export interface DecryptedDesktopSessionSecret {
  readonly hubId: string
  readonly accountId: string
  readonly namespaceKey: HubAccountNamespaceKey
  readonly deviceId: string
  readonly deviceKeyFingerprint: string
  readonly sessionId: string
  readonly accessToken: string
  readonly refreshToken?: string
  readonly signingKeyBase64Url?: string
  readonly accessExpiresAtMs: number
  readonly refreshExpiresAtMs?: number
  readonly scopes: readonly string[]
  readonly updatedAtMs: number
}

export interface DesktopServerProfileStoreOptions {
  readonly userDataDir: string
  readonly safeStorage: DesktopSafeStorageAdapter | null | undefined
  readonly now?: () => number
}

const DEFAULT_DISK_STATE: PersistedProfilesDisk = {
  schemaVersion: 1,
  activeHubId: null,
  activeAccountId: null,
  legacyLanMigrationDismissed: false,
  profiles: []
}

function isPersistedProfilesDisk(raw: unknown): raw is PersistedProfilesDisk {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  return rec['schemaVersion'] === 1 && Array.isArray(rec['profiles'])
}

function isEncryptedCredentialStore(raw: unknown): raw is EncryptedCredentialStore {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw)
}

export class DesktopServerProfileStore {
  private readonly userDataDir: string
  private readonly ss: DesktopSafeStorageAdapter | null | undefined
  private readonly now: () => number
  private readonly withLock = createMutex()
  /**
   * Held while a login is saved, and by the caller for everything that belongs to deleting one.
   * Taken before `withLock`; nothing may save a login while holding it.
   */
  readonly withLoginLock = createMutex()

  constructor(options: DesktopServerProfileStoreOptions) {
    this.userDataDir = options.userDataDir
    this.ss = options.safeStorage
    this.now = options.now ?? Date.now
  }

  private profilesPath(): string {
    return join(this.userDataDir, DESKTOP_SERVER_PROFILES_FILE)
  }

  private credentialsPath(): string {
    return join(this.userDataDir, DESKTOP_SERVER_CREDENTIALS_FILE)
  }

  private readDisk(): PersistedProfilesDisk {
    const raw = readJsonFile<PersistedProfilesDisk>(
      this.profilesPath(),
      DEFAULT_DISK_STATE,
      isPersistedProfilesDisk
    )
    return {
      schemaVersion: 1,
      activeHubId: typeof raw.activeHubId === 'string' ? raw.activeHubId : null,
      activeAccountId: typeof raw.activeAccountId === 'string' ? raw.activeAccountId : null,
      legacyLanMigrationDismissed: Boolean(raw.legacyLanMigrationDismissed),
      profiles: Array.isArray(raw.profiles) ? raw.profiles.map((p) => ({ ...p })) : []
    }
  }

  private writeDisk(state: PersistedProfilesDisk): Promise<void> {
    return writeJsonAtomicAsync(this.profilesPath(), state, 0o600)
  }

  private readCredentialStore(): EncryptedCredentialStore {
    return readJsonFile<EncryptedCredentialStore>(
      this.credentialsPath(),
      {},
      isEncryptedCredentialStore
    )
  }

  private writeCredentialStore(store: EncryptedCredentialStore): Promise<void> {
    return writeJsonAtomicAsync(this.credentialsPath(), store, 0o600)
  }

  private async encryptString(plaintext: string): Promise<string> {
    if (isLinuxBasicTextBackend(this.ss)) {
      throw new Error(linuxBasicTextUnavailableMessage())
    }
    if (!(await isSafeStorageEncryptionAvailable(this.ss))) {
      throw new Error(keychainUnavailableMessage())
    }
    try {
      if (typeof this.ss?.encryptStringAsync === 'function') {
        const buf = await this.ss.encryptStringAsync(plaintext)
        return buf.toString('base64')
      }
      if (typeof this.ss?.encryptString === 'function') {
        return this.ss.encryptString(plaintext).toString('base64')
      }
      throw new Error(keychainUnavailableMessage())
    } catch (cause) {
      if (cause instanceof Error && cause.message.includes('safeStorage')) throw cause
      throw new Error(keychainUnavailableMessage(), { cause })
    }
  }

  private async decryptString(encBase64: string): Promise<string> {
    const available = await isSafeStorageBackendAvailable(this.ss)
    if (!available) {
      throw new Error(keychainUnavailableMessage())
    }
    const buf = Buffer.from(encBase64, 'base64')
    if (typeof this.ss?.decryptStringAsync === 'function') {
      const out = await this.ss.decryptStringAsync(buf)
      return out.result
    }
    if (typeof this.ss?.decryptString === 'function') {
      return this.ss.decryptString(buf)
    }
    throw new Error(keychainUnavailableMessage())
  }

  async getStorageHealth(): Promise<DesktopSafeStorageHealthView> {
    const basicText = isLinuxBasicTextBackend(this.ss)
    if (basicText) {
      return {
        available: false,
        isLinuxBasicTextFallback: true,
        reason: linuxBasicTextUnavailableMessage()
      }
    }
    const available = await isSafeStorageEncryptionAvailable(this.ss)
    if (!available) {
      return {
        available: false,
        isLinuxBasicTextFallback: false,
        reason: keychainUnavailableMessage()
      }
    }
    return {
      available: true,
      isLinuxBasicTextFallback: false
    }
  }

  listProfiles(): readonly HubProfile[] {
    return this.readDisk().profiles
  }

  getProfile(hubId: string): HubProfile | undefined {
    return this.readDisk().profiles.find((p) => p.hubId === hubId)
  }

  hasStandaloneHubProfile(): boolean {
    return this.readDisk().profiles.some((p) => p.kind === 'standalone_hub')
  }

  getActiveSelection(): DesktopServerActiveSelection {
    const disk = this.readDisk()
    const hubId = disk.activeHubId && disk.profiles.some((p) => p.hubId === disk.activeHubId)
      ? disk.activeHubId
      : null
    const accountId = hubId && disk.activeAccountId ? disk.activeAccountId : null
    const namespaceKey = hubId && accountId ? makeHubAccountNamespace(hubId, accountId) : null
    return { hubId, accountId, namespaceKey }
  }

  async upsertProfile(input: DesktopServerProfileUpsertInput): Promise<DesktopServerProfileMutationResult> {
    return this.withLock(async () => {
      const hubId = typeof input.hubId === 'string' ? input.hubId.trim() : ''
      if (!isValidDesktopHubId(hubId)) {
        return {
          ok: false,
          code: 'invalid_hub_id',
          message: 'hubId must be 2–64 safe characters (letters, digits, ".", "_", "-").'
        }
      }

      let normalizedPin: string | undefined
      if (input.trustedCertPinSha256 !== undefined && input.trustedCertPinSha256.trim() !== '') {
        const pin = normalizeCertFingerprintSha256(input.trustedCertPinSha256)
        if (!pin) {
          return {
            ok: false,
            code: 'endpoint_validation_failed',
            detailCode: 'invalid_cert_pin',
            message: 'trustedCertPinSha256 must be a valid SHA-256 hex fingerprint.'
          }
        }
        normalizedPin = pin
      }

      const kind: HubProfileKind = input.kind ?? 'standalone_hub'
      const endpointCheck = validateDesktopServerEndpoint({
        endpointUrl: input.endpointUrl,
        kind,
        allowIsolatedLoopback: input.allowIsolatedLoopback,
        legacyLanOptInConfirmed: input.legacyLanOptInConfirmed
      })
      if (!endpointCheck.ok) {
        return {
          ok: false,
          code: endpointCheck.code,
          detailCode: endpointCheck.detailCode,
          message: endpointCheck.message
        }
      }

      const disk = this.readDisk()
      const requestedDeviceId = input.deviceId?.trim() || undefined
      if (requestedDeviceId) {
        const conflicting = disk.profiles.find(
          (p) => p.hubId !== hubId && p.deviceId && p.deviceId === requestedDeviceId
        )
        if (conflicting) {
          return {
            ok: false,
            code: 'device_identity_reused_across_hubs',
            message: `Device identity "${requestedDeviceId}" is already bound to Hub "${conflicting.hubId}". Each Hub must use an independent device identity.`
          }
        }
      }

      const nowMs = this.now()
      const existingIndex = disk.profiles.findIndex((p) => p.hubId === hubId)
      const existing = existingIndex >= 0 ? disk.profiles[existingIndex] : undefined
      const endpointChanged =
        existing !== undefined &&
        (existing.endpointUrl !== endpointCheck.normalizedOrigin || existing.kind !== kind)

      const nextProfile: HubProfile = {
        hubId,
        displayName: input.displayName.trim() || endpointCheck.domain,
        kind,
        endpointUrl: endpointCheck.normalizedOrigin,
        domain: endpointCheck.domain,
        allowIsolatedLoopback: input.allowIsolatedLoopback === true ? true : undefined,
        legacyLanOptInConfirmed: kind === 'legacy_lan' ? true : undefined,
        pairingSource: input.pairingSource ?? existing?.pairingSource ?? 'manual',
        trustedCertPinSha256:
          input.trustedCertPinSha256 !== undefined ? normalizedPin : existing?.trustedCertPinSha256,
        protocolVersion: endpointChanged ? undefined : existing?.protocolVersion,
        minClientVersion: endpointChanged ? undefined : existing?.minClientVersion,
        latencyMs: endpointChanged ? undefined : existing?.latencyMs,
        connectionState: endpointChanged ? 'disconnected' : (existing?.connectionState ?? 'disconnected'),
        lastConnectedAtMs: endpointChanged ? undefined : existing?.lastConnectedAtMs,
        lastErrorCode: endpointChanged ? undefined : existing?.lastErrorCode,
        lastErrorMessage: endpointChanged ? undefined : existing?.lastErrorMessage,
        activeAccountId: input.activeAccountId?.trim() || existing?.activeAccountId,
        deviceId: requestedDeviceId ?? existing?.deviceId,
        createdAtMs: existing?.createdAtMs ?? nowMs,
        updatedAtMs: nowMs
      }

      const nextProfiles = [...disk.profiles]
      if (existingIndex >= 0) {
        nextProfiles[existingIndex] = nextProfile
      } else {
        nextProfiles.push(nextProfile)
      }

      await this.writeDisk({
        ...disk,
        profiles: nextProfiles
      })

      return { ok: true, profile: { ...nextProfile } }
    })
  }

  async recordConnectionProbeResult(
    hubId: string,
    result: DesktopServerTestConnectionResult
  ): Promise<HubProfile | undefined> {
    return this.withLock(async () => {
      const disk = this.readDisk()
      const idx = disk.profiles.findIndex((p) => p.hubId === hubId)
      if (idx < 0) return undefined
      const existing = disk.profiles[idx]!
      const nowMs = this.now()
      let nextState: HubConnectionState = existing.connectionState
      if (result.ok) {
        nextState = result.compatibility && !result.compatibility.compatible
          ? 'incompatible'
          : existing.connectionState === 'revoked'
            ? 'revoked'
            : 'connected'
      } else if (result.errorCode === 'hub_identity_mismatch' || result.errorCode === 'cert_pin_mismatch') {
        nextState = 'disconnected'
      } else {
        nextState = 'offline'
      }

      const updated: HubProfile = {
        ...existing,
        protocolVersion: result.ok ? (result.protocolVersion ?? existing.protocolVersion) : existing.protocolVersion,
        minClientVersion: result.ok ? (result.minClientVersion ?? existing.minClientVersion) : existing.minClientVersion,
        latencyMs: result.ok ? result.latencyMs : undefined,
        connectionState: nextState,
        lastConnectedAtMs: result.ok ? nowMs : existing.lastConnectedAtMs,
        lastErrorCode: result.ok ? undefined : result.errorCode,
        lastErrorMessage: result.ok ? undefined : result.errorMessage,
        updatedAtMs: nowMs
      }

      const nextProfiles = [...disk.profiles]
      nextProfiles[idx] = updated
      await this.writeDisk({ ...disk, profiles: nextProfiles })
      return { ...updated }
    })
  }

  async removeProfile(hubId: string): Promise<DesktopServerRemoveResult> {
    return this.withLock(async () => {
      const cleanId = hubId.trim()
      const disk = this.readDisk()
      const exists = disk.profiles.some((p) => p.hubId === cleanId)

      // The logins first: if that fails, the server is still listed and it can be tried again.
      const credStore = this.readCredentialStore()
      const purgedNamespaces: HubAccountNamespaceKey[] = []
      for (const [key, entry] of Object.entries(credStore)) {
        if (entry?.hubId === cleanId || key.startsWith(`${cleanId}::`)) {
          delete credStore[key]
          purgedNamespaces.push(key as HubAccountNamespaceKey)
        }
      }
      if (purgedNamespaces.length) await this.writeCredentialStore(credStore)
      if (!exists) return { ok: false, hubId: cleanId, purgedNamespaces }

      const nextProfiles = disk.profiles.filter((p) => p.hubId !== cleanId)
      const clearActive = disk.activeHubId === cleanId
      await this.writeDisk({
        ...disk,
        activeHubId: clearActive ? null : disk.activeHubId,
        activeAccountId: clearActive ? null : disk.activeAccountId,
        profiles: nextProfiles
      }).catch((cause: unknown) => {
        throw new Error(SERVER_NOT_REMOVED, { cause })
      })

      return { ok: true, hubId: cleanId, purgedNamespaces }
    })
  }

  async setActiveSelection(input: DesktopServerSetActiveInput): Promise<DesktopServerSetActiveResult> {
    return this.withLock(async () => {
      const disk = this.readDisk()
      if (input.hubId === null) {
        await this.writeDisk({ ...disk, activeHubId: null, activeAccountId: null })
        return {
          ok: true,
          active: { hubId: null, accountId: null, namespaceKey: null }
        }
      }

      const hubId = input.hubId.trim()
      const profile = disk.profiles.find((p) => p.hubId === hubId)
      if (!profile) {
        return {
          ok: false,
          code: 'hub_not_found',
          message: `Hub profile "${hubId}" not found.`,
          active: this.getActiveSelection()
        }
      }

      const accountId = input.accountId?.trim() || profile.activeAccountId || null
      if (accountId && accountId.includes('::')) {
        return {
          ok: false,
          code: 'invalid_account_id',
          message: 'accountId must not contain the namespace delimiter "::".',
          active: this.getActiveSelection()
        }
      }

      const nextProfiles = disk.profiles.map((p) =>
        p.hubId === hubId && accountId
          ? { ...p, activeAccountId: accountId, updatedAtMs: this.now() }
          : p
      )

      await this.writeDisk({
        ...disk,
        activeHubId: hubId,
        activeAccountId: accountId,
        profiles: nextProfiles
      })

      return {
        ok: true,
        active: {
          hubId,
          accountId,
          namespaceKey: accountId ? makeHubAccountNamespace(hubId, accountId) : null
        }
      }
    })
  }

  async saveSessionCredential(
    input: DesktopServerSessionCredentialInput
  ): Promise<DesktopServerSessionStatusView> {
    return this.withLoginLock(() => this.withLock(async () => {
      const namespaceKey = makeHubAccountNamespace(input.hubId, input.accountId)
      const hubId = input.hubId.trim()
      const accountId = input.accountId.trim()
      const deviceId = input.deviceId.trim()
      const deviceKeyFingerprint = input.deviceKeyFingerprint.trim()
      const sessionId = input.sessionId.trim()
      const accessToken = input.accessToken.trim()

      if (!deviceId || !deviceKeyFingerprint || !sessionId || !accessToken) {
        throw new TypeError('deviceId, deviceKeyFingerprint, sessionId, and accessToken are required.')
      }

      const disk = this.readDisk()
      const profileIdx = disk.profiles.findIndex((p) => p.hubId === hubId)
      if (profileIdx < 0) {
        throw new Error(`Hub profile "${hubId}" must exist before storing session credentials.`)
      }

      const credStore = this.readCredentialStore()
      for (const entry of Object.values(credStore)) {
        if (entry && entry.hubId !== hubId && entry.deviceId === deviceId) {
          throw new Error(
            `Device identity "${deviceId}" is already bound to Hub "${entry.hubId}". Device identities must never be reused across Hubs.`
          )
        }
      }

      const updatedAtMs = this.now()
      const secretPayload: DecryptedDesktopSessionSecret = {
        hubId,
        accountId,
        namespaceKey,
        deviceId,
        deviceKeyFingerprint,
        sessionId,
        accessToken,
        ...(input.refreshToken?.trim() ? { refreshToken: input.refreshToken.trim() } : {}),
        ...(input.signingKeyBase64Url?.trim() ? { signingKeyBase64Url: input.signingKeyBase64Url.trim() } : {}),
        accessExpiresAtMs: input.accessExpiresAtMs,
        ...(typeof input.refreshExpiresAtMs === 'number' ? { refreshExpiresAtMs: input.refreshExpiresAtMs } : {}),
        scopes: [...input.scopes],
        updatedAtMs
      }

      const enc = await this.encryptString(JSON.stringify(secretPayload))
      const nextStore: EncryptedCredentialStore = {
        ...credStore,
        [namespaceKey]: {
          enc,
          updatedAtMs,
          hubId,
          accountId,
          deviceId
        }
      }
      await this.writeCredentialStore(nextStore)

      const existingProfile = disk.profiles[profileIdx]!
      const nextProfiles = [...disk.profiles]
      nextProfiles[profileIdx] = {
        ...existingProfile,
        deviceId,
        activeAccountId: accountId,
        connectionState: 'connected',
        lastConnectedAtMs: updatedAtMs,
        lastErrorCode: undefined,
        lastErrorMessage: undefined,
        updatedAtMs
      }
      await this.writeDisk({ ...disk, profiles: nextProfiles })

      return {
        hasSession: true,
        namespaceKey,
        hubId,
        accountId,
        deviceId,
        deviceKeyFingerprint,
        sessionId,
        accessExpiresAtMs: input.accessExpiresAtMs,
        refreshExpiresAtMs: input.refreshExpiresAtMs,
        scopes: [...input.scopes],
        encryptedAtRest: true,
        updatedAtMs
      }
    }))
  }

  /**
   * Main-process only credential lookup. Never exposed over IPC to renderer.
   */
  async readSessionSecretForMain(
    ref: DesktopServerNamespaceRef
  ): Promise<DecryptedDesktopSessionSecret | null> {
    const namespaceKey = makeHubAccountNamespace(ref.hubId, ref.accountId)
    const store = this.readCredentialStore()
    const entry = Object.hasOwn(store, namespaceKey) ? store[namespaceKey] : undefined
    if (!entry?.enc) return null
    try {
      const raw = await this.decryptString(entry.enc)
      const parsed = JSON.parse(raw) as Partial<DecryptedDesktopSessionSecret>
      if (
        parsed.hubId !== ref.hubId.trim() ||
        parsed.accountId !== ref.accountId.trim() ||
        typeof parsed.accessToken !== 'string' ||
        typeof parsed.deviceId !== 'string' ||
        typeof parsed.sessionId !== 'string'
      ) {
        return null
      }
      return {
        hubId: parsed.hubId,
        accountId: parsed.accountId,
        namespaceKey,
        deviceId: parsed.deviceId,
        deviceKeyFingerprint: String(parsed.deviceKeyFingerprint ?? ''),
        sessionId: parsed.sessionId,
        accessToken: parsed.accessToken,
        refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : undefined,
        signingKeyBase64Url:
          typeof parsed.signingKeyBase64Url === 'string' ? parsed.signingKeyBase64Url : undefined,
        accessExpiresAtMs: typeof parsed.accessExpiresAtMs === 'number' ? parsed.accessExpiresAtMs : 0,
        refreshExpiresAtMs: typeof parsed.refreshExpiresAtMs === 'number' ? parsed.refreshExpiresAtMs : undefined,
        scopes: Array.isArray(parsed.scopes) ? parsed.scopes.map(String) : [],
        updatedAtMs: typeof parsed.updatedAtMs === 'number' ? parsed.updatedAtMs : entry.updatedAtMs
      }
    } catch {
      return null
    }
  }

  async getSessionStatus(ref: DesktopServerNamespaceRef): Promise<DesktopServerSessionStatusView> {
    const namespaceKey = makeHubAccountNamespace(ref.hubId, ref.accountId)
    const secret = await this.readSessionSecretForMain(ref)
    if (!secret) {
      return {
        hasSession: false,
        namespaceKey,
        hubId: ref.hubId.trim(),
        accountId: ref.accountId.trim(),
        scopes: [],
        encryptedAtRest: true
      }
    }
    return {
      hasSession: true,
      namespaceKey,
      hubId: secret.hubId,
      accountId: secret.accountId,
      deviceId: secret.deviceId,
      deviceKeyFingerprint: secret.deviceKeyFingerprint,
      sessionId: secret.sessionId,
      accessExpiresAtMs: secret.accessExpiresAtMs,
      refreshExpiresAtMs: secret.refreshExpiresAtMs,
      scopes: secret.scopes,
      encryptedAtRest: true,
      updatedAtMs: secret.updatedAtMs
    }
  }

  /** Which login is stored, also when the keychain cannot open it. Undefined if there is none. */
  storedDeviceId(ref: DesktopServerNamespaceRef): string | undefined {
    const namespaceKey = makeHubAccountNamespace(ref.hubId, ref.accountId)
    const store = this.readCredentialStore()
    if (!Object.hasOwn(store, namespaceKey)) return undefined
    const deviceId: unknown = store[namespaceKey]?.deviceId
    if (typeof deviceId !== 'string' || !deviceId) throw new Error('The stored login does not say which one it is.')
    return deviceId
  }

  async clearSession(
    ref: DesktopServerNamespaceRef,
    expectedSessionId?: string
  ): Promise<{ ok: true; namespaceKey: HubAccountNamespaceKey }> {
    return this.withLock(async () => {
      const namespaceKey = makeHubAccountNamespace(ref.hubId, ref.accountId)
      const store = this.readCredentialStore()
      if (expectedSessionId !== undefined &&
          (await this.readSessionSecretForMain(ref))?.sessionId !== expectedSessionId) {
        return { ok: true as const, namespaceKey }
      }
      if (Object.hasOwn(store, namespaceKey)) {
        delete store[namespaceKey]
        await this.writeCredentialStore(store)
      }
      return { ok: true as const, namespaceKey }
    })
  }

  getLegacyLanMigrationStatus(): LegacyLanMigrationStatus {
    const disk = this.readDisk()
    const enabledPath = join(this.userDataDir, LEGACY_MOBILE_SYNC_ENABLED_FILE)
    const devicesPath = join(this.userDataDir, LEGACY_MOBILE_SYNC_DEVICES_FILE)

    let legacyAutoStartEnabled = false
    if (existsSync(enabledPath)) {
      try {
        const parsed = JSON.parse(readFileSync(enabledPath, 'utf8')) as { enabled?: unknown }
        legacyAutoStartEnabled = Boolean(parsed?.enabled)
      } catch {
        legacyAutoStartEnabled = false
      }
    }

    let legacyPairedDeviceCount = 0
    if (existsSync(devicesPath)) {
      try {
        const parsed = JSON.parse(readFileSync(devicesPath, 'utf8')) as unknown
        if (Array.isArray(parsed)) {
          legacyPairedDeviceCount = parsed.length
        } else if (parsed && typeof parsed === 'object') {
          const rec = parsed as Record<string, unknown>
          if (Array.isArray(rec['devices'])) legacyPairedDeviceCount = rec['devices'].length
          else legacyPairedDeviceCount = Object.keys(rec).length
        }
      } catch {
        legacyPairedDeviceCount = 0
      }
    }

    const standaloneHubConfigured = disk.profiles.some((p) => p.kind === 'standalone_hub')
    const detected = legacyAutoStartEnabled || legacyPairedDeviceCount > 0
    const autoStartSuppressedByStandaloneHub = legacyAutoStartEnabled && standaloneHubConfigured

    const safeMigrationGuidance = !detected
      ? '未检测到旧版局域网扫码同步配置，桌面端已默认使用独立「连接服务器」模式。'
      : standaloneHubConfigured
        ? `检测到旧版局域网同步记录（已配对设备 ${legacyPairedDeviceCount} 台）。因已配置独立服务器，桌面端已自动停止默认拉起旧 LAN 监听，老数据保持只读兼容；如需彻底停用可点击关闭旧同步。`
        : `检测到旧版局域网同步配置（已配对设备 ${legacyPairedDeviceCount} 台）。建议添加并连接独立服务器以跨网络同步；迁移前老数据与本地执行节点保持完整兼容。`

    return {
      detected,
      legacyAutoStartEnabled,
      legacyPairedDeviceCount,
      standaloneHubConfigured,
      autoStartSuppressedByStandaloneHub,
      dismissed: disk.legacyLanMigrationDismissed,
      safeMigrationGuidance
    }
  }

  async dismissLegacyLanMigration(): Promise<LegacyLanMigrationStatus> {
    await this.withLock(async () => {
      const disk = this.readDisk()
      await this.writeDisk({ ...disk, legacyLanMigrationDismissed: true })
    })
    return this.getLegacyLanMigrationStatus()
  }

  async markLegacyLanDisabledOnDisk(): Promise<LegacyLanMigrationStatus> {
    const enabledPath = join(this.userDataDir, LEGACY_MOBILE_SYNC_ENABLED_FILE)
    await writeJsonAtomicAsync(enabledPath, { enabled: false }, 0o600)
    return this.getLegacyLanMigrationStatus()
  }

  shouldAutoStartLegacyMobileSync(): boolean {
    return !this.hasStandaloneHubProfile()
  }
}
