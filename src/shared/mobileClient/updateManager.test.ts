import { describe, expect, it } from 'vitest'
import { sha256Hex } from '../hub/crypto'
import type { HubHandshakeInfo, MobileReleaseManifest } from '../hub/types'
import { HubProfileManager } from './hubProfileManager'
import {
  DEFAULT_AUTO_CHECK_INTERVAL_MS,
  MobileUpdateManager,
  compareSemver,
  evaluateHubCompatibility,
  isNewerSemver
} from './updateManager'

const BASE_TIME = 1_766_730_000_000
const PINNED_CERT_SHA256 = 'c9e4a1f2b8d70351e6a492c0f8b7d6e5a4c3b2a1908f7e6d5c4b3a291807f6e5'
const SYNTHETIC_APK_PAYLOAD = 'SYNTHETIC_SIGNED_RELEASE_APK_BYTES_v0.28.0'
const SYNTHETIC_APK_SHA256 = sha256Hex(SYNTHETIC_APK_PAYLOAD)

function makeValidManifest(overrides: Partial<MobileReleaseManifest> = {}): MobileReleaseManifest {
  return {
    schemaVersion: 1,
    version: '0.28.0',
    channel: 'stable',
    draft: false,
    prerelease: false,
    publishedAt: '2026-12-26T06:00:00Z',
    releaseNotes: '新增独立 Hub 多端配置切换与安全更新验签。',
    hubProtocolVersion: 'hub-protocol/1.0',
    minClientVersion: '0.27.0',
    android: {
      assetName: 'BotArk-0.28.0-android.apk',
      downloadUrl: 'https://github.com/lthero-big/botark/releases/download/v0.28.0/BotArk-0.28.0-android.apk',
      sha256: SYNTHETIC_APK_SHA256,
      sizeBytes: 24_000_000,
      applicationId: 'com.qybaihe.botark',
      versionCode: 2800,
      signingCertSha256: PINNED_CERT_SHA256,
      signingCertSubject: 'CN=BotArk Release Upload, O=BotArk, C=CN',
      debuggable: false
    },
    ios: {
      distributionChannel: 'testflight',
      installUrl: 'https://testflight.apple.com/join/botark-test',
      bundleId: 'com.qybaihe.botark',
      supportsSilentSelfUpdate: false
    },
    ...overrides
  }
}

describe('MobileUpdateManager (Semver 2.0, throttling, Android APK verification, iOS redirect & Hub compat)', () => {
  it('implements Semver 2.0 precedence aligned with updateCheck.ts and blocks draft/prerelease on stable channel', async () => {
    expect(compareSemver('0.28.0', '0.27.0')).toBe(1)
    expect(compareSemver('0.28.0', '0.28.0-rc.1')).toBe(1)
    expect(compareSemver('0.28.0+build.123', '0.28.0')).toBe(0)
    expect(isNewerSemver('v0.28.0', '0.27.9')).toBe(true)
    expect(isNewerSemver('0.28.0-beta.1', '0.28.0')).toBe(false)

    const mgr = new MobileUpdateManager({
      platform: 'android',
      currentVersion: '0.27.0',
      channel: 'stable',
      pinnedAndroidSigningCertSha256: PINNED_CERT_SHA256
    })

    // Draft release must NOT be pushed to stable
    const draftRes = await mgr.checkForUpdates(
      'manual',
      async () => ({ status: 200, ok: true, data: makeValidManifest({ draft: true }) }),
      BASE_TIME
    )
    expect(draftRes.state.status).toBe('up_to_date')

    // Prerelease flag OR `-rc.1` semver tag must NOT be pushed to stable
    const preRes = await mgr.checkForUpdates(
      'manual',
      async () => ({ status: 200, ok: true, data: makeValidManifest({ version: '0.28.0-rc.1', prerelease: false }) }),
      BASE_TIME + 1_000
    )
    expect(preRes.state.status).toBe('up_to_date')
  })

  it('throttles startup/background checks, supports manual override, ignore version, remind-later snooze, and download retry', async () => {
    let fetchCalls = 0
    const mgr = new MobileUpdateManager({
      platform: 'android',
      currentVersion: '0.27.0',
      pinnedAndroidSigningCertSha256: PINNED_CERT_SHA256
    })

    const fetcher = async () => {
      fetchCalls += 1
      return { status: 200, ok: true, data: makeValidManifest() }
    }

    // 1. First startup check fetches and surfaces update
    const first = await mgr.checkForUpdates('startup', fetcher, BASE_TIME)
    expect(first.skipped).toBe(false)
    expect(first.state.status).toBe('update_available')
    expect(first.state.latestVersion).toBe('0.28.0')
    expect(first.state.releaseNotes).toContain('安全更新验签')
    expect(fetchCalls).toBe(1)

    // 2. Background check 10 minutes later is throttled (no network call)
    const throttled = await mgr.checkForUpdates('background', fetcher, BASE_TIME + 10 * 60 * 1_000)
    expect(throttled.skipped).toBe(true)
    expect(throttled.skipReason).toBe('throttled')
    expect(fetchCalls).toBe(1)

    // 3. Remind later snoozes auto checks even after throttle interval
    mgr.remindLater(BASE_TIME + 10 * 60 * 1_000, 12 * 60 * 60 * 1_000)
    const snoozed = await mgr.checkForUpdates(
      'background',
      fetcher,
      BASE_TIME + DEFAULT_AUTO_CHECK_INTERVAL_MS + 60_000
    )
    expect(snoozed.skipped).toBe(true)
    expect(snoozed.skipReason).toBe('snoozed')
    expect(fetchCalls).toBe(1)

    // 4. Ignore version suppresses future auto prompt for 0.28.0, but manual check still surfaces it
    mgr.ignoreVersion('0.28.0')
    const afterSnoozeAuto = await mgr.checkForUpdates(
      'background',
      fetcher,
      BASE_TIME + 24 * 60 * 60 * 1_000
    )
    expect(afterSnoozeAuto.skipped).toBe(true)
    expect(afterSnoozeAuto.skipReason).toBe('ignored_version')

    const manualCheck = await mgr.checkForUpdates('manual', fetcher, BASE_TIME + 24 * 60 * 60 * 1_000 + 1_000)
    expect(manualCheck.skipped).toBe(false)
    expect(manualCheck.state.status).toBe('update_available')

    // 5. Download progress -> failure -> retry -> full verification -> ready_for_system_install
    const started = mgr.startDownload()
    expect(started.status).toBe('downloading')
    expect(started.downloadProgress?.percent).toBe(0)

    const mid = mgr.reportDownloadProgress(12_000_000, 24_000_000)
    expect(mid.downloadProgress?.percent).toBe(50)

    const failed = mgr.failDownload('Network reset during APK download')
    expect(failed.status).toBe('download_failed')
    expect(failed.canRetry).toBe(true)
    expect(failed.retryCount).toBe(1)

    const retried = mgr.retryDownload()
    expect(retried.status).toBe('downloading')

    const verified = mgr.verifyDownloadedApk({
      localApkPath: '/cache/updates/BotArk-0.28.0-android.apk',
      rawPayloadForSha256: SYNTHETIC_APK_PAYLOAD,
      actualApplicationId: 'com.qybaihe.botark',
      actualSigningCertSha256: PINNED_CERT_SHA256,
      actualSigningCertSubject: 'CN=BotArk Release Upload, O=BotArk, C=CN',
      debuggable: false
    })
    expect(verified.status).toBe('ready_for_system_install')
    expect(verified.requiresSystemConfirmation).toBe(true)
    expect(verified.verifiedApkPath).toBe('/cache/updates/BotArk-0.28.0-android.apk')
  })

  it('rejects CN=Android Debug signatures, signing cert drift, wrong applicationId, and tampered APK sha256', async () => {
    const mgr = new MobileUpdateManager({
      platform: 'android',
      currentVersion: '0.27.0',
      pinnedAndroidSigningCertSha256: PINNED_CERT_SHA256
    })

    // Manifest with CN=Android Debug is rejected immediately
    const debugManifestRes = await mgr.checkForUpdates(
      'manual',
      async () => ({
        status: 200,
        ok: true,
        data: makeValidManifest({
          android: {
            ...makeValidManifest().android!,
            signingCertSubject: 'CN=Android Debug, O=Android, C=US'
          }
        })
      }),
      BASE_TIME
    )
    expect(debugManifestRes.state.status).toBe('verification_failed')
    expect(debugManifestRes.state.errorCode).toBe('debug_signature_forbidden')

    // Load valid manifest to test post-download APK checks
    const validRes = await mgr.checkForUpdates(
      'manual',
      async () => ({ status: 200, ok: true, data: makeValidManifest() }),
      BASE_TIME + 1_000
    )
    expect(validRes.state.status).toBe('update_available')
    mgr.startDownload()

    // 1. Downloaded APK signed with CN=Android Debug -> rejected
    const badDebugApk = mgr.verifyDownloadedApk({
      localApkPath: '/tmp/debug.apk',
      rawPayloadForSha256: SYNTHETIC_APK_PAYLOAD,
      actualApplicationId: 'com.qybaihe.botark',
      actualSigningCertSha256: PINNED_CERT_SHA256,
      actualSigningCertSubject: 'CN=Android Debug, O=Android, C=US'
    })
    expect(badDebugApk.status).toBe('verification_failed')
    expect(badDebugApk.errorCode).toBe('debug_signature_forbidden')
    expect(badDebugApk.requiresSystemConfirmation).toBe(false)

    // 2. Downloaded APK with changed signing certificate -> rejected
    const badCertApk = mgr.verifyDownloadedApk({
      localApkPath: '/tmp/rotated.apk',
      rawPayloadForSha256: SYNTHETIC_APK_PAYLOAD,
      actualApplicationId: 'com.qybaihe.botark',
      actualSigningCertSha256: 'f'.repeat(64),
      actualSigningCertSubject: 'CN=Attacker Release, O=Evil'
    })
    expect(badCertApk.status).toBe('verification_failed')
    expect(badCertApk.errorCode).toBe('signing_cert_mismatch')
    expect(badCertApk.requiresSystemConfirmation).toBe(false)

    // 3. Downloaded APK with tampered bytes (sha256 mismatch) -> rejected
    const tamperedApk = mgr.verifyDownloadedApk({
      localApkPath: '/tmp/tampered.apk',
      rawPayloadForSha256: 'TAMPERED_PAYLOAD_BYTES',
      actualApplicationId: 'com.qybaihe.botark',
      actualSigningCertSha256: PINNED_CERT_SHA256,
      actualSigningCertSubject: 'CN=BotArk Release Upload, O=BotArk, C=CN'
    })
    expect(tamperedApk.status).toBe('verification_failed')
    expect(tamperedApk.errorCode).toBe('apk_sha256_mismatch')
    expect(tamperedApk.requiresSystemConfirmation).toBe(false)

    // 4. Downloaded APK with wrong applicationId -> rejected
    const wrongAppId = mgr.verifyDownloadedApk({
      localApkPath: '/tmp/other.apk',
      rawPayloadForSha256: SYNTHETIC_APK_PAYLOAD,
      actualApplicationId: 'com.evil.clone',
      actualSigningCertSha256: PINNED_CERT_SHA256,
      actualSigningCertSubject: 'CN=BotArk Release Upload, O=BotArk, C=CN'
    })
    expect(wrongAppId.status).toBe('verification_failed')
    expect(wrongAppId.errorCode).toBe('application_id_mismatch')
    expect(wrongAppId.requiresSystemConfirmation).toBe(false)
  })

  it('redirects iOS strictly to TestFlight / App Store and rejects untrusted URLs or silent self-update attempts', async () => {
    const iosMgr = new MobileUpdateManager({
      platform: 'ios',
      currentVersion: '0.27.0'
    })

    // Reject untrusted iOS distribution URL
    const evilIos = await iosMgr.checkForUpdates(
      'manual',
      async () => ({
        status: 200,
        ok: true,
        data: makeValidManifest({
          ios: {
            distributionChannel: 'testflight',
            installUrl: 'https://evil.example.com/botark.ipa',
            bundleId: 'com.qybaihe.botark',
            supportsSilentSelfUpdate: false
          }
        })
      }),
      BASE_TIME
    )
    expect(evilIos.state.status).toBe('verification_failed')
    expect(evilIos.state.errorCode).toBe('ios_distribution_url_untrusted')

    // Valid TestFlight link transitions to ios_redirect_required (never silent self-update)
    const okIos = await iosMgr.checkForUpdates(
      'manual',
      async () => ({ status: 200, ok: true, data: makeValidManifest() }),
      BASE_TIME + 1_000
    )
    expect(okIos.state.status).toBe('ios_redirect_required')
    expect(okIos.state.iosDistributionChannel).toBe('testflight')
    expect(okIos.state.iosRedirectUrl).toBe('https://testflight.apple.com/join/botark-test')
    expect(okIos.state.supportsSilentSelfUpdate).toBe(false)

    // Attempting APK download on iOS fails closed
    const badDownload = iosMgr.startDownload()
    expect(badDownload.status).toBe('error')
    expect(badDownload.errorCode).toBe('ios_silent_update_unsupported')
  })

  it('degrades safely to read-only or upgrade-required on Hub minClientVersion mismatch WITHOUT losing local cache or offline outbox', () => {
    // Prepare real HubProfileManager state with cached messages & queued offline messages
    const profileMgr = new HubProfileManager({ clientPlatform: 'android' })
    profileMgr.addProfile({
      hubId: 'hub-upgrade-test',
      displayName: 'Upgraded Hub',
      endpointUrl: 'https://hub-v2.tailnet.internal',
      nowMs: BASE_TIME
    })
    profileMgr.cacheMessages('hub-upgrade-test', 'acct_1', 'conv_1', [
      {
        messageId: 'm1',
        conversationId: 'conv_1',
        seq: 1,
        authorId: 'user_lthero',
        text: 'Important local conversation history',
        occurredAtMs: BASE_TIME
      }
    ])
    profileMgr.enqueueOfflineMessage(
      'hub-upgrade-test',
      'acct_1',
      {
        idempotencyKey: 'idem-preserve-1',
        conversationId: 'conv_1',
        targetBotId: 'bot_grok',
        targetLocality: 'cloud_bot',
        payloadFingerprint: 'fp-preserve-1',
        text: 'Queued message that MUST NOT be lost on Hub version mismatch',
        createdAtMs: BASE_TIME
      },
      { hubOnline: false, desktopNodeOnline: false, sessionStatus: 'active', nowMs: BASE_TIME }
    )

    const snapshotBefore = profileMgr.getNamespaceSnapshot('hub-upgrade-test', 'acct_1', BASE_TIME)!
    const handshakeReadOnly: HubHandshakeInfo = {
      hubId: 'hub-upgrade-test',
      hubVersion: '0.30.0',
      protocolVersion: 'hub-protocol/1.0',
      supportedProtocolVersions: ['hub-protocol/1.0'],
      minClientVersion: '0.29.0',
      readOnlyDegradedSupported: true
    }

    const updateMgr = new MobileUpdateManager({
      platform: 'android',
      currentVersion: '0.27.0',
      pinnedAndroidSigningCertSha256: PINNED_CERT_SHA256
    })
    const readOnlyVerdict = updateMgr.checkHubCompatibility(handshakeReadOnly, {
      pendingOutboxCount: snapshotBefore.pendingOutboxEntries.length,
      cachedConversationCount: snapshotBefore.cachedConversationIds.length
    })
    expect(readOnlyVerdict.compatible).toBe(false)
    expect(readOnlyVerdict.mode).toBe('read_only_degraded')
    expect(readOnlyVerdict.upgradeRequired).toBe(true)
    expect(readOnlyVerdict.reasonCode).toBe('client_version_below_hub_minimum')
    expect(readOnlyVerdict.preserveLocalData).toBe(true)
    expect(readOnlyVerdict.preserveOfflineOutbox).toBe(true)
    expect(readOnlyVerdict.preservedOutboxCount).toBe(1)
    expect(readOnlyVerdict.preservedCacheEntries).toBe(1)

    // Hard block when Hub does not support read-only degradation STILL preserves all local data & outbox!
    const hardBlockVerdict = evaluateHubCompatibility(
      '0.27.0',
      { ...handshakeReadOnly, protocolVersion: 'hub-protocol/2.0', supportedProtocolVersions: ['hub-protocol/2.0'], readOnlyDegradedSupported: false },
      {
        pendingOutboxCount: snapshotBefore.pendingOutboxEntries.length,
        cachedConversationCount: snapshotBefore.cachedConversationIds.length
      }
    )
    expect(hardBlockVerdict.compatible).toBe(false)
    expect(hardBlockVerdict.mode).toBe('upgrade_required_blocked')
    expect(hardBlockVerdict.preserveLocalData).toBe(true)
    expect(hardBlockVerdict.preserveOfflineOutbox).toBe(true)

    // Verify local cache and outbox are 100% intact after compatibility evaluation
    expect(profileMgr.getCachedMessages('hub-upgrade-test', 'acct_1', 'conv_1')).toHaveLength(1)
    expect(profileMgr.getOutbox('hub-upgrade-test', 'acct_1')?.listPending()).toHaveLength(1)
  })
})
