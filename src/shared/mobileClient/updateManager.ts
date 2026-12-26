/**
 * Mobile Auto-Update, APK Integrity/Signature Verification & Hub Minimum-Compatibility
 * State Machine.
 *
 * Reuses BotArk's existing GitHub Releases pipeline (`.github/workflows/release.yml` and
 * `src/main/updateCheck.ts` Semver 2.0 semantics) via `mobile-release.json`
 * (`MobileReleaseManifest`), with strict security invariants:
 * - Never pushes `draft`, `prerelease`, or Semver prerelease tags (`-beta`/`-rc`) to `stable`.
 * - Android: enforces `applicationId === "com.qybaihe.botark"`, HTTPS download URL,
 *   APK `sha256` digest, and pinned stable release signing certificate SHA-256 fingerprint
 *   (strictly rejects `CN=Android Debug`, `debuggable=true`, and key drift); only emits
 *   `ready_for_system_install` with `requiresSystemConfirmation: true` (never bypasses OS prompt).
 * - iOS: strictly validates allowed Apple distribution links (`apps.apple.com` /
 *   `testflight.apple.com`) and sets `supportsSilentSelfUpdate: false`.
 * - Hub compatibility: evaluates Hub handshake `protocolVersion` and `minClientVersion`;
 *   on incompatibility returns explicit upgrade prompt or safe `read_only_degraded` mode
 *   while strictly preserving local user cache and offline outbox (`preserveLocalData: true`,
 *   `preserveOfflineOutbox: true`).
 *
 * Pure ES2023 module (no Node/DOM imports); language-agnostic JSON contracts reusable by Rust Hub.
 */

import { constantTimeEqual, sha256Hex } from '../hub/crypto'
import {
  EXPECTED_ANDROID_APPLICATION_ID,
  type HubCompatibilityVerdict,
  type HubHandshakeInfo,
  type MobileReleaseChannel,
  type MobileReleaseManifest,
  type MobileUpdatePlatform
} from '../hub/types'

/* -------------------------------------------------------------------------- */
/* 1. Semver 2.0 Parser & Comparator (Aligned with `src/main/updateCheck.ts`) */
/* -------------------------------------------------------------------------- */

export interface ParsedSemver {
  readonly core: readonly [number, number, number]
  readonly prerelease: readonly (number | string)[]
}

const SEMVER_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i

export function parseSemver(version: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(version.trim())
  if (!match) return null
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease
  }
}

/**
 * Semver 2.0 precedence: returns 1 if `a > b`, -1 if `a < b`, 0 if equal (ignoring build metadata).
 * Returns null if either version is not valid Semver 2.0.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return null

  for (let i = 0; i < 3; i++) {
    if (pa.core[i]! > pb.core[i]!) return 1
    if (pa.core[i]! < pb.core[i]!) return -1
  }

  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0
  if (pa.prerelease.length === 0) return 1
  if (pb.prerelease.length === 0) return -1

  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i++) {
    const ai = pa.prerelease[i]
    const bi = pb.prerelease[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    if (ai === bi) continue
    if (typeof ai === 'number' && typeof bi === 'number') return ai > bi ? 1 : -1
    if (typeof ai === 'number') return -1
    if (typeof bi === 'number') return 1
    return ai > bi ? 1 : -1
  }
  return 0
}

export function isNewerSemver(remote: string, current: string): boolean {
  return compareSemver(remote, current) === 1
}

/* -------------------------------------------------------------------------- */
/* 2. Security Helpers (Fingerprint Normalization, Debug Cert & URL Checks)   */
/* -------------------------------------------------------------------------- */

const HEX_SHA256_RE = /^[0-9a-f]{64}$/
const ANDROID_DEBUG_SUBJECT_RE = /cn\s*=\s*android\s+debug/i
const ALLOWED_IOS_HOSTS = new Set(['apps.apple.com', 'testflight.apple.com'])

export function normalizeSha256Hex(raw: string): string | null {
  const cleaned = raw.trim().replace(/:/g, '').toLowerCase()
  return HEX_SHA256_RE.test(cleaned) ? cleaned : null
}

function isStrictHttpsUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password) return null
    return parsed
  } catch {
    return null
  }
}

export function isAndroidDebugCertificateSubject(subject: string): boolean {
  return ANDROID_DEBUG_SUBJECT_RE.test(subject.trim())
}

/* -------------------------------------------------------------------------- */
/* 3. Hub Minimum-Compatible-Version Evaluator (Zero Local Data Loss)         */
/* -------------------------------------------------------------------------- */

export interface LocalDataPreservationCounts {
  readonly pendingOutboxCount: number
  readonly cachedConversationCount: number
}

/**
 * Evaluates whether the running mobile client meets the Hub handshake's protocol
 * and `minClientVersion` requirements.
 *
 * Hard invariant: even when incompatible (`read_only_degraded` or `upgrade_required_blocked`),
 * `preserveLocalData` and `preserveOfflineOutbox` are ALWAYS `true` — local chats and queued
 * offline messages are never dropped on version mismatch.
 */
export function evaluateHubCompatibility(
  currentClientVersion: string,
  handshake: HubHandshakeInfo,
  localData: LocalDataPreservationCounts,
  supportedClientProtocols: readonly string[] = ['hub-protocol/1.0']
): HubCompatibilityVerdict {
  const protocolMatched =
    supportedClientProtocols.includes(handshake.protocolVersion) ||
    handshake.supportedProtocolVersions.some((v) => supportedClientProtocols.includes(v))

  const cmp = compareSemver(currentClientVersion, handshake.minClientVersion)
  const versionOk = cmp !== null && cmp >= 0

  if (protocolMatched && versionOk) {
    return {
      compatible: true,
      mode: 'full',
      currentClientVersion,
      requiredMinClientVersion: handshake.minClientVersion,
      hubProtocolVersion: handshake.protocolVersion,
      upgradeRequired: false,
      reasonCode: 'ok',
      userMessage: `客户端版本 ${currentClientVersion} 与 Hub 协议 ${handshake.protocolVersion} 完全兼容。`,
      preserveLocalData: true,
      preserveOfflineOutbox: true,
      preservedOutboxCount: localData.pendingOutboxCount,
      preservedCacheEntries: localData.cachedConversationCount
    }
  }

  const reasonCode = !versionOk ? 'client_version_below_hub_minimum' : 'protocol_version_unsupported'
  const mode = handshake.readOnlyDegradedSupported ? 'read_only_degraded' : 'upgrade_required_blocked'
  const userMessage =
    mode === 'read_only_degraded'
      ? `当前客户端 ${currentClientVersion} 低于 Hub 最低兼容版本 ${handshake.minClientVersion}（协议 ${handshake.protocolVersion}），已进入安全只读降级模式。您的 ${localData.cachedConversationCount} 个本地会话缓存与 ${localData.pendingOutboxCount} 条离线待发消息已完整保留，请尽快升级。`
      : `当前客户端 ${currentClientVersion} 与 Hub（最低要求 ${handshake.minClientVersion} / 协议 ${handshake.protocolVersion}）不兼容，需升级后才能继续同步。本地 ${localData.cachedConversationCount} 个会话缓存与 ${localData.pendingOutboxCount} 条离线队列已安全保留，不会丢失。`

  return {
    compatible: false,
    mode,
    currentClientVersion,
    requiredMinClientVersion: handshake.minClientVersion,
    hubProtocolVersion: handshake.protocolVersion,
    upgradeRequired: true,
    reasonCode,
    userMessage,
    preserveLocalData: true,
    preserveOfflineOutbox: true,
    preservedOutboxCount: localData.pendingOutboxCount,
    preservedCacheEntries: localData.cachedConversationCount
  }
}

/* -------------------------------------------------------------------------- */
/* 4. Mobile Update State Machine (`MobileUpdateManager`)                     */
/* -------------------------------------------------------------------------- */

export type MobileUpdateCheckTrigger = 'startup' | 'background' | 'manual'

export type MobileUpdateStatus =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'update_available'
  | 'downloading'
  | 'verifying'
  | 'ready_for_system_install'
  | 'ios_redirect_required'
  | 'download_failed'
  | 'verification_failed'
  | 'error'

export type MobileUpdateErrorCode =
  | 'manifest_invalid'
  | 'manifest_http_error'
  | 'manifest_rate_limited'
  | 'insecure_download_url'
  | 'application_id_mismatch'
  | 'debug_signature_forbidden'
  | 'signing_cert_mismatch'
  | 'apk_sha256_mismatch'
  | 'ios_distribution_url_untrusted'
  | 'ios_silent_update_unsupported'
  | 'download_interrupted'
  | 'no_available_update'

export interface DownloadProgress {
  readonly bytesDownloaded: number
  readonly totalBytes: number
  readonly percent: number
}

export interface MobileUpdateState {
  readonly status: MobileUpdateStatus
  readonly platform: MobileUpdatePlatform
  readonly channel: MobileReleaseChannel
  readonly currentVersion: string
  readonly latestVersion?: string
  readonly releaseNotes?: string
  readonly availableManifest?: MobileReleaseManifest
  readonly downloadProgress?: DownloadProgress
  readonly retryCount: number
  readonly canRetry: boolean
  /** True ONLY on Android after sha256 + stable signing cert + applicationId checks all pass. */
  readonly requiresSystemConfirmation: boolean
  readonly verifiedApkPath?: string
  readonly iosRedirectUrl?: string
  readonly iosDistributionChannel?: 'app_store' | 'testflight'
  readonly supportsSilentSelfUpdate: false
  readonly lastCheckedAtMs?: number
  readonly ignoredVersion?: string
  readonly snoozedUntilMs?: number
  readonly errorCode?: MobileUpdateErrorCode
  readonly errorMessage?: string
  readonly hubCompatibility?: HubCompatibilityVerdict
}

export interface MobileUpdateManagerOptions {
  readonly platform: MobileUpdatePlatform
  readonly currentVersion: string
  readonly channel?: MobileReleaseChannel
  /** Pinned stable Android release signing certificate SHA-256 fingerprint (required on Android). */
  readonly pinnedAndroidSigningCertSha256?: string
  /** Expected Android applicationId (defaults to `com.qybaihe.botark`). */
  readonly expectedAndroidApplicationId?: string
  /** Minimum interval between automatic startup/background checks. Defaults to 6 hours. */
  readonly minAutoCheckIntervalMs?: number
  /** Default snooze duration for "remind me later". Defaults to 24 hours. */
  readonly defaultSnoozeMs?: number
}

export interface ManifestFetchResponse {
  readonly status: number
  readonly ok: boolean
  readonly data?: unknown
}

export interface ApkVerificationInput {
  /** Path to downloaded APK staged for OS PackageInstaller handoff. */
  readonly localApkPath: string
  /** Provide either pre-computed SHA-256 hex or raw string/UTF-8 bytes (hashed via FIPS 180-4 sha256Hex). */
  readonly actualSha256?: string
  readonly rawPayloadForSha256?: string
  readonly actualApplicationId: string
  readonly actualSigningCertSha256: string
  readonly actualSigningCertSubject: string
  readonly debuggable?: boolean
}

export interface UpdateCheckOutcome {
  readonly skipped: boolean
  readonly skipReason?: 'throttled' | 'ignored_version' | 'snoozed'
  readonly state: MobileUpdateState
}

export const DEFAULT_AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1_000
export const DEFAULT_REMIND_LATER_SNOOZE_MS = 24 * 60 * 60 * 1_000

export class MobileUpdateManager {
  private readonly platform: MobileUpdatePlatform
  private readonly currentVersion: string
  private readonly channel: MobileReleaseChannel
  private readonly pinnedAndroidSigningCertSha256: string | null
  private readonly expectedAndroidApplicationId: string
  private readonly minAutoCheckIntervalMs: number
  private readonly defaultSnoozeMs: number
  private state: MobileUpdateState

  constructor(options: MobileUpdateManagerOptions) {
    this.platform = options.platform
    this.currentVersion = options.currentVersion.trim()
    this.channel = options.channel ?? 'stable'
    this.pinnedAndroidSigningCertSha256 = options.pinnedAndroidSigningCertSha256
      ? normalizeSha256Hex(options.pinnedAndroidSigningCertSha256)
      : null
    this.expectedAndroidApplicationId =
      options.expectedAndroidApplicationId ?? EXPECTED_ANDROID_APPLICATION_ID
    this.minAutoCheckIntervalMs = options.minAutoCheckIntervalMs ?? DEFAULT_AUTO_CHECK_INTERVAL_MS
    this.defaultSnoozeMs = options.defaultSnoozeMs ?? DEFAULT_REMIND_LATER_SNOOZE_MS

    this.state = {
      status: 'idle',
      platform: this.platform,
      channel: this.channel,
      currentVersion: this.currentVersion,
      retryCount: 0,
      canRetry: false,
      requiresSystemConfirmation: false,
      supportsSilentSelfUpdate: false
    }
  }

  getState(): MobileUpdateState {
    return {
      ...this.state,
      downloadProgress: this.state.downloadProgress ? { ...this.state.downloadProgress } : undefined
    }
  }

  /** Evaluates and records Hub handshake minimum-version compatibility without touching local user data. */
  checkHubCompatibility(
    handshake: HubHandshakeInfo,
    localData: LocalDataPreservationCounts,
    supportedClientProtocols?: readonly string[]
  ): HubCompatibilityVerdict {
    const verdict = evaluateHubCompatibility(
      this.currentVersion,
      handshake,
      localData,
      supportedClientProtocols
    )
    this.state = { ...this.state, hubCompatibility: verdict }
    return verdict
  }

  ignoreVersion(version: string): MobileUpdateState {
    const normalized = version.trim().replace(/^v/i, '')
    this.state = {
      ...this.state,
      ignoredVersion: normalized,
      status: this.state.latestVersion === normalized ? 'idle' : this.state.status
    }
    return this.getState()
  }

  remindLater(nowMs = Date.now(), snoozeMs = this.defaultSnoozeMs): MobileUpdateState {
    this.state = {
      ...this.state,
      snoozedUntilMs: nowMs + Math.max(60_000, snoozeMs),
      status: this.state.status === 'update_available' || this.state.status === 'ios_redirect_required'
        ? 'idle'
        : this.state.status
    }
    return this.getState()
  }

  private validateManifestSchema(raw: unknown): MobileReleaseManifest | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const m = raw as Record<string, unknown>
    if (
      m.schemaVersion !== 1 ||
      typeof m.version !== 'string' ||
      (m.channel !== 'stable' && m.channel !== 'beta') ||
      typeof m.draft !== 'boolean' ||
      typeof m.prerelease !== 'boolean' ||
      typeof m.publishedAt !== 'string' ||
      typeof m.releaseNotes !== 'string' ||
      typeof m.hubProtocolVersion !== 'string'
    ) {
      return null
    }
    if (!parseSemver(m.version)) return null
    return m as unknown as MobileReleaseManifest
  }

  async checkForUpdates(
    trigger: MobileUpdateCheckTrigger,
    fetcher: () => Promise<ManifestFetchResponse>,
    nowMs = Date.now()
  ): Promise<UpdateCheckOutcome> {
    if (trigger !== 'manual') {
      if (
        this.state.lastCheckedAtMs !== undefined &&
        nowMs - this.state.lastCheckedAtMs < this.minAutoCheckIntervalMs
      ) {
        return { skipped: true, skipReason: 'throttled', state: this.getState() }
      }
      if (this.state.snoozedUntilMs !== undefined && nowMs < this.state.snoozedUntilMs) {
        return { skipped: true, skipReason: 'snoozed', state: this.getState() }
      }
    }

    this.state = {
      ...this.state,
      status: 'checking',
      errorCode: undefined,
      errorMessage: undefined,
      canRetry: false
    }

    let response: ManifestFetchResponse
    try {
      response = await fetcher()
    } catch (error) {
      this.state = {
        ...this.state,
        status: 'error',
        lastCheckedAtMs: nowMs,
        errorCode: 'manifest_http_error',
        errorMessage: error instanceof Error ? error.message : String(error),
        canRetry: true
      }
      return { skipped: false, state: this.getState() }
    }

    if (response.status === 404) {
      this.state = {
        ...this.state,
        status: 'up_to_date',
        lastCheckedAtMs: nowMs,
        availableManifest: undefined
      }
      return { skipped: false, state: this.getState() }
    }

    if (!response.ok) {
      const rateLimited = response.status === 403 || response.status === 429
      this.state = {
        ...this.state,
        status: 'error',
        lastCheckedAtMs: nowMs,
        errorCode: rateLimited ? 'manifest_rate_limited' : 'manifest_http_error',
        errorMessage: rateLimited
          ? `GitHub Releases rate-limited (HTTP ${response.status}); retry later.`
          : `Failed to fetch mobile-release.json (HTTP ${response.status}).`,
        canRetry: true
      }
      return { skipped: false, state: this.getState() }
    }

    const manifest = this.validateManifestSchema(response.data)
    if (!manifest) {
      this.state = {
        ...this.state,
        status: 'error',
        lastCheckedAtMs: nowMs,
        errorCode: 'manifest_invalid',
        errorMessage: 'Malformed mobile-release.json manifest.',
        canRetry: true
      }
      return { skipped: false, state: this.getState() }
    }

    const parsedRemote = parseSemver(manifest.version)!
    const normalizedVersion = manifest.version.trim().replace(/^v/i, '')

    // Hard guard aligned with src/main/updateCheck.ts: NEVER push draft/prerelease to stable channel.
    if (
      manifest.draft ||
      (this.channel === 'stable' &&
        (manifest.prerelease || manifest.channel !== 'stable' || parsedRemote.prerelease.length > 0))
    ) {
      this.state = {
        ...this.state,
        status: 'up_to_date',
        lastCheckedAtMs: nowMs,
        availableManifest: undefined
      }
      return { skipped: false, state: this.getState() }
    }

    if (!isNewerSemver(normalizedVersion, this.currentVersion)) {
      this.state = {
        ...this.state,
        status: 'up_to_date',
        lastCheckedAtMs: nowMs,
        latestVersion: normalizedVersion,
        availableManifest: undefined
      }
      return { skipped: false, state: this.getState() }
    }

    if (trigger !== 'manual' && this.state.ignoredVersion === normalizedVersion) {
      this.state = {
        ...this.state,
        status: 'idle',
        lastCheckedAtMs: nowMs,
        latestVersion: normalizedVersion
      }
      return { skipped: true, skipReason: 'ignored_version', state: this.getState() }
    }

    // Platform-specific manifest security validation BEFORE offering install/download.
    if (this.platform === 'android') {
      const apk = manifest.android
      if (!apk) {
        this.state = {
          ...this.state,
          status: 'error',
          lastCheckedAtMs: nowMs,
          errorCode: 'manifest_invalid',
          errorMessage: 'Manifest is missing Android APK metadata.',
          canRetry: true
        }
        return { skipped: false, state: this.getState() }
      }
      if (!isStrictHttpsUrl(apk.downloadUrl)) {
        this.state = {
          ...this.state,
          status: 'verification_failed',
          lastCheckedAtMs: nowMs,
          errorCode: 'insecure_download_url',
          errorMessage: 'Android APK downloadUrl MUST use strict HTTPS without embedded credentials.',
          canRetry: false
        }
        return { skipped: false, state: this.getState() }
      }
      if (apk.applicationId !== this.expectedAndroidApplicationId) {
        this.state = {
          ...this.state,
          status: 'verification_failed',
          lastCheckedAtMs: nowMs,
          errorCode: 'application_id_mismatch',
          errorMessage: `Manifest applicationId "${apk.applicationId}" does not match "${this.expectedAndroidApplicationId}".`,
          canRetry: false
        }
        return { skipped: false, state: this.getState() }
      }
      if (apk.debuggable === true || isAndroidDebugCertificateSubject(apk.signingCertSubject)) {
        this.state = {
          ...this.state,
          status: 'verification_failed',
          lastCheckedAtMs: nowMs,
          errorCode: 'debug_signature_forbidden',
          errorMessage: 'Manifest references a debuggable or CN=Android Debug signed APK; refused.',
          canRetry: false
        }
        return { skipped: false, state: this.getState() }
      }
      const manifestCertNorm = normalizeSha256Hex(apk.signingCertSha256)
      const manifestApkShaNorm = normalizeSha256Hex(apk.sha256)
      if (!manifestCertNorm || !manifestApkShaNorm) {
        this.state = {
          ...this.state,
          status: 'verification_failed',
          lastCheckedAtMs: nowMs,
          errorCode: 'manifest_invalid',
          errorMessage: 'Manifest APK sha256 or signingCertSha256 is not a valid SHA-256 fingerprint.',
          canRetry: false
        }
        return { skipped: false, state: this.getState() }
      }
      if (
        !this.pinnedAndroidSigningCertSha256 ||
        !constantTimeEqual(manifestCertNorm, this.pinnedAndroidSigningCertSha256)
      ) {
        this.state = {
          ...this.state,
          status: 'verification_failed',
          lastCheckedAtMs: nowMs,
          errorCode: 'signing_cert_mismatch',
          errorMessage: 'Manifest signing certificate fingerprint does not match the pinned stable release key.',
          canRetry: false
        }
        return { skipped: false, state: this.getState() }
      }

      this.state = {
        ...this.state,
        status: 'update_available',
        lastCheckedAtMs: nowMs,
        latestVersion: normalizedVersion,
        releaseNotes: manifest.releaseNotes,
        availableManifest: manifest,
        downloadProgress: undefined,
        verifiedApkPath: undefined,
        requiresSystemConfirmation: false,
        errorCode: undefined,
        errorMessage: undefined,
        canRetry: false
      }
      return { skipped: false, state: this.getState() }
    }

    // iOS: strictly validate allowed Apple distribution URL (App Store / TestFlight); NEVER silent self-update!
    const ios = manifest.ios
    if (!ios || ios.supportsSilentSelfUpdate !== false) {
      this.state = {
        ...this.state,
        status: 'error',
        lastCheckedAtMs: nowMs,
        errorCode: 'manifest_invalid',
        errorMessage: 'Manifest is missing valid iOS distribution metadata.',
        canRetry: true
      }
      return { skipped: false, state: this.getState() }
    }
    const iosUrl = isStrictHttpsUrl(ios.installUrl)
    if (!iosUrl || !ALLOWED_IOS_HOSTS.has(iosUrl.hostname.toLowerCase())) {
      this.state = {
        ...this.state,
        status: 'verification_failed',
        lastCheckedAtMs: nowMs,
        errorCode: 'ios_distribution_url_untrusted',
        errorMessage: `iOS installUrl must point to apps.apple.com or testflight.apple.com over HTTPS (received "${ios.installUrl}").`,
        canRetry: false
      }
      return { skipped: false, state: this.getState() }
    }

    this.state = {
      ...this.state,
      status: 'ios_redirect_required',
      lastCheckedAtMs: nowMs,
      latestVersion: normalizedVersion,
      releaseNotes: manifest.releaseNotes,
      availableManifest: manifest,
      iosRedirectUrl: ios.installUrl,
      iosDistributionChannel: ios.distributionChannel,
      requiresSystemConfirmation: false,
      supportsSilentSelfUpdate: false,
      errorCode: undefined,
      errorMessage: undefined,
      canRetry: false
    }
    return { skipped: false, state: this.getState() }
  }

  startDownload(): MobileUpdateState {
    if (this.platform === 'ios') {
      this.state = {
        ...this.state,
        status: 'error',
        errorCode: 'ios_silent_update_unsupported',
        errorMessage: 'iOS updates cannot download/install APKs or self-update silently; open TestFlight or App Store.',
        canRetry: false
      }
      return this.getState()
    }
    if (!this.state.availableManifest?.android) {
      this.state = {
        ...this.state,
        status: 'error',
        errorCode: 'no_available_update',
        errorMessage: 'No verified Android update manifest is available to download.',
        canRetry: false
      }
      return this.getState()
    }

    this.state = {
      ...this.state,
      status: 'downloading',
      downloadProgress: {
        bytesDownloaded: 0,
        totalBytes: this.state.availableManifest.android.sizeBytes,
        percent: 0
      },
      requiresSystemConfirmation: false,
      verifiedApkPath: undefined,
      errorCode: undefined,
      errorMessage: undefined,
      canRetry: false
    }
    return this.getState()
  }

  reportDownloadProgress(bytesDownloaded: number, totalBytes?: number): MobileUpdateState {
    if (this.state.status !== 'downloading') return this.getState()
    const total = Math.max(1, totalBytes ?? this.state.availableManifest?.android?.sizeBytes ?? 1)
    const clamped = Math.max(0, Math.min(total, Math.floor(bytesDownloaded)))
    this.state = {
      ...this.state,
      downloadProgress: {
        bytesDownloaded: clamped,
        totalBytes: total,
        percent: Math.round((clamped / total) * 100)
      }
    }
    return this.getState()
  }

  failDownload(reason: string): MobileUpdateState {
    this.state = {
      ...this.state,
      status: 'download_failed',
      retryCount: this.state.retryCount + 1,
      canRetry: true,
      requiresSystemConfirmation: false,
      errorCode: 'download_interrupted',
      errorMessage: reason
    }
    return this.getState()
  }

  retryDownload(): MobileUpdateState {
    if (!this.state.canRetry || !this.state.availableManifest?.android) {
      return this.getState()
    }
    return this.startDownload()
  }

  /**
   * Verifies the downloaded Android APK against:
   * 1. `applicationId === "com.qybaihe.botark"`
   * 2. Non-debuggable & non-`CN=Android Debug` certificate subject
   * 3. Stable signing certificate SHA-256 matching BOTH pinned key AND manifest
   * 4. Downloaded APK SHA-256 digest matching manifest `android.sha256`
   *
   * ONLY when every check passes does this emit `ready_for_system_install` with
   * `requiresSystemConfirmation: true`.
   */
  verifyDownloadedApk(input: ApkVerificationInput): MobileUpdateState {
    if (this.platform === 'ios') {
      this.state = {
        ...this.state,
        status: 'error',
        errorCode: 'ios_silent_update_unsupported',
        errorMessage: 'APK verification is not applicable on iOS.',
        canRetry: false
      }
      return this.getState()
    }
    const apkManifest = this.state.availableManifest?.android
    if (!apkManifest) {
      this.state = {
        ...this.state,
        status: 'verification_failed',
        errorCode: 'no_available_update',
        errorMessage: 'Cannot verify APK without an active Android release manifest.',
        canRetry: false,
        requiresSystemConfirmation: false
      }
      return this.getState()
    }

    this.state = { ...this.state, status: 'verifying' }

    const fail = (code: MobileUpdateErrorCode, message: string): MobileUpdateState => {
      this.state = {
        ...this.state,
        status: 'verification_failed',
        errorCode: code,
        errorMessage: message,
        canRetry: true,
        requiresSystemConfirmation: false,
        verifiedApkPath: undefined
      }
      return this.getState()
    }

    // 1. applicationId check
    if (input.actualApplicationId !== this.expectedAndroidApplicationId) {
      return fail(
        'application_id_mismatch',
        `Downloaded APK applicationId "${input.actualApplicationId}" does not match "${this.expectedAndroidApplicationId}".`
      )
    }

    // 2. Reject debuggable or CN=Android Debug signed APKs
    if (input.debuggable === true || isAndroidDebugCertificateSubject(input.actualSigningCertSubject)) {
      return fail(
        'debug_signature_forbidden',
        `Refusing APK signed with debug certificate ("${input.actualSigningCertSubject}") or debuggable=true.`
      )
    }

    // 3. Pinned stable release signing certificate SHA-256 match
    const actualCertNorm = normalizeSha256Hex(input.actualSigningCertSha256)
    const manifestCertNorm = normalizeSha256Hex(apkManifest.signingCertSha256)
    if (
      !actualCertNorm ||
      !manifestCertNorm ||
      !this.pinnedAndroidSigningCertSha256 ||
      !constantTimeEqual(actualCertNorm, this.pinnedAndroidSigningCertSha256) ||
      !constantTimeEqual(actualCertNorm, manifestCertNorm)
    ) {
      return fail(
        'signing_cert_mismatch',
        'Downloaded APK signing certificate SHA-256 does not match the pinned stable release certificate.'
      )
    }

    // 4. APK SHA-256 integrity verification
    const computedSha =
      input.rawPayloadForSha256 !== undefined
        ? sha256Hex(input.rawPayloadForSha256)
        : input.actualSha256
          ? normalizeSha256Hex(input.actualSha256)
          : null
    const expectedSha = normalizeSha256Hex(apkManifest.sha256)
    if (!computedSha || !expectedSha || !constantTimeEqual(computedSha, expectedSha)) {
      return fail(
        'apk_sha256_mismatch',
        'Downloaded APK SHA-256 checksum mismatch; artifact may be corrupted or tampered.'
      )
    }

    this.state = {
      ...this.state,
      status: 'ready_for_system_install',
      verifiedApkPath: input.localApkPath,
      requiresSystemConfirmation: true,
      canRetry: false,
      errorCode: undefined,
      errorMessage: undefined
    }
    return this.getState()
  }
}
