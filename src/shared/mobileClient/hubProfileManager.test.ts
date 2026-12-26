import { describe, expect, it } from 'vitest'
import type { HubSessionScopes } from '../hub/types'
import { HubProfileManager } from './hubProfileManager'

const BASE_TIME = 1_766_730_000_000

function makeScopes(tenantId: string, accountId: string, deviceId: string, convIds: string[]): HubSessionScopes {
  return {
    tenantId,
    allowedConversationIds: convIds,
    allowedAccountIds: [accountId],
    allowedDeviceIds: [deviceId],
    allowedAgentTools: ['bot_grok:search'],
    allowedArtifactIds: [],
    allowedActions: ['read', 'write', 'sync']
  }
}

describe('HubProfileManager (Multi-Hub CRUD, TLS 1.3, Web limits & (hubId, accountId) isolation)', () => {
  it('starts with zero hardcoded default Hub, enforces TLS 1.3, opt-in legacy_lan, and Web browser security notices', () => {
    const mobileMgr = new HubProfileManager({ clientPlatform: 'android' })
    expect(mobileMgr.listProfiles()).toEqual([])
    expect(mobileMgr.getActiveSelection()).toEqual({ hubId: null, accountId: null, namespaceKey: null })
    expect(mobileMgr.getBrowserSecurityNotice()).toBeUndefined()

    // Reject cleartext non-loopback standalone Hub
    const badPlaintext = mobileMgr.addProfile({
      hubId: 'hub-bad',
      displayName: 'Plaintext Hub',
      endpointUrl: 'http://hub.example.com:8787',
      nowMs: BASE_TIME
    })
    expect(badPlaintext.ok).toBe(false)
    if (!badPlaintext.ok) {
      expect(badPlaintext.code).toBe('endpoint_validation_failed')
      expect(badPlaintext.detailCode).toBe('tls_required_for_non_loopback')
    }

    // Legacy LAN profile is disabled by default unless explicitly confirmed
    const legacyWithoutConfirm = mobileMgr.addProfile({
      hubId: 'hub-lan-1',
      displayName: 'Home Desktop LAN',
      endpointUrl: 'http://192.168.1.20:3900',
      kind: 'legacy_lan',
      nowMs: BASE_TIME
    })
    expect(legacyWithoutConfirm.ok).toBe(false)
    if (!legacyWithoutConfirm.ok) expect(legacyWithoutConfirm.code).toBe('legacy_lan_opt_in_required')

    const legacyConfirmed = mobileMgr.addProfile({
      hubId: 'hub-lan-1',
      displayName: 'Home Desktop LAN',
      endpointUrl: 'http://192.168.1.20:3900',
      kind: 'legacy_lan',
      legacyLanOptInConfirmed: true,
      nowMs: BASE_TIME
    })
    expect(legacyConfirmed.ok).toBe(true)

    // Web client exposes explicit browser security notice and forbids legacy_lan
    const webMgr = new HubProfileManager({ clientPlatform: 'web' })
    const webNotice = webMgr.getBrowserSecurityNotice()
    expect(webNotice).toBeDefined()
    expect(webNotice?.tlsManagedByBrowser).toBe(true)
    expect(webNotice?.corsRequiredOnHub).toBe(true)
    expect(webNotice?.hardwareKeystoreAvailable).toBe(false)

    const webLegacy = webMgr.addProfile({
      hubId: 'hub-web-lan',
      displayName: 'LAN on Web',
      endpointUrl: 'http://192.168.1.20:3900',
      kind: 'legacy_lan',
      legacyLanOptInConfirmed: true,
      nowMs: BASE_TIME
    })
    expect(webLegacy.ok).toBe(false)
    if (!webLegacy.ok) expect(webLegacy.code).toBe('legacy_lan_unsupported_on_web')

    // Valid standalone Hub on Web succeeds and returns browser security notice
    const webHub = webMgr.addProfile({
      hubId: 'hub-prod',
      displayName: 'Prod Hub',
      endpointUrl: 'https://hub.prod.internal:8443',
      nowMs: BASE_TIME
    })
    expect(webHub.ok).toBe(true)
    if (webHub.ok) {
      expect(webHub.profile.domain).toBe('hub.prod.internal:8443')
      expect(webHub.browserSecurityNotice?.hardwareKeystoreAvailable).toBe(false)
    }
  })

  it('supports QR/trusted bundle import while rejecting embedded raw secrets, and probes latency/protocol version', async () => {
    const mgr = new HubProfileManager({ clientPlatform: 'macos' })

    // Reject pairing payload that embeds raw accessToken
    const leakyBundle = mgr.importTrustedPairing(
      JSON.stringify({
        schemaVersion: 1,
        hubId: 'hub-leaky',
        displayName: 'Leaky Hub',
        endpointUrl: 'https://hub.leaky.internal',
        pairingSource: 'qr_scan',
        accessToken: 'secret-should-never-be-in-qr'
      })
    )
    expect(leakyBundle.ok).toBe(false)
    if (!leakyBundle.ok) expect(leakyBundle.code).toBe('invalid_pairing_bundle')

    // Valid QR import
    const imported = mgr.importTrustedPairing(
      JSON.stringify({
        schemaVersion: 1,
        hubId: 'hub-a',
        displayName: 'Work Hub A',
        endpointUrl: 'https://hub-a.tailnet.internal',
        pairingSource: 'qr_scan',
        trustedCertPinSha256: 'a'.repeat(64)
      }),
      BASE_TIME
    )
    expect(imported.ok).toBe(true)

    // Probe connection updates domain, protocolVersion, minClientVersion, latencyMs
    const probeOk = await mgr.testConnection(
      'hub-a',
      async () => ({
        latencyMs: 27.4,
        handshake: {
          hubId: 'hub-a',
          hubVersion: '0.28.0',
          protocolVersion: 'hub-protocol/1.0',
          supportedProtocolVersions: ['hub-protocol/1.0'],
          minClientVersion: '0.27.0',
          readOnlyDegradedSupported: true
        }
      }),
      BASE_TIME + 1_000
    )
    expect(probeOk.ok).toBe(true)
    expect(probeOk.protocolVersion).toBe('hub-protocol/1.0')
    expect(probeOk.latencyMs).toBe(27)
    expect(probeOk.enforcedMinTlsVersion).toBe('TLSv1.3')

    const updated = mgr.getProfile('hub-a')
    expect(updated?.connectionState).toBe('connected')
    expect(updated?.protocolVersion).toBe('hub-protocol/1.0')
    expect(updated?.minClientVersion).toBe('0.27.0')

    // Editing endpoint resets stale connection metadata
    const edited = mgr.updateProfile('hub-a', {
      endpointUrl: 'https://hub-a-v2.tailnet.internal',
      nowMs: BASE_TIME + 2_000
    })
    expect(edited.ok).toBe(true)
    if (edited.ok) {
      expect(edited.profile.domain).toBe('hub-a-v2.tailnet.internal')
      expect(edited.profile.connectionState).toBe('disconnected')
      expect(edited.profile.latencyMs).toBeUndefined()
    }
  })

  it('strictly isolates (hubId, accountId) sessions/cache/outbox/cursors, blocks cross-Hub device reuse, and warns without auto-migrating on switch', async () => {
    const mgr = new HubProfileManager({ clientPlatform: 'ios' })
    expect(
      mgr.addProfile({
        hubId: 'hub-a',
        displayName: 'Hub A (Work)',
        endpointUrl: 'https://hub-a.internal',
        nowMs: BASE_TIME
      }).ok
    ).toBe(true)
    expect(
      mgr.addProfile({
        hubId: 'hub-b',
        displayName: 'Hub B (Personal)',
        endpointUrl: 'https://hub-b.internal',
        nowMs: BASE_TIME
      }).ok
    ).toBe(true)

    // Independent auth on Hub A
    const authA = mgr.authenticateAccount(
      'hub-a',
      {
        sessionTokenId: 'st_hub_a_1',
        principalId: 'user_lthero_work',
        accountId: 'acct_shared_name',
        deviceId: 'dev_ios_hub_a',
        publicKeyFingerprint: 'fp_hub_a_001',
        accessToken: 'at_hub_a_1',
        refreshTokenId: 'rt_hub_a_1',
        issuedAtMs: BASE_TIME,
        expiresAtMs: BASE_TIME + 15 * 60 * 1_000,
        actionScopes: ['chat:read', 'chat:write'],
        resourceScopes: makeScopes('tenant_a', 'acct_shared_name', 'dev_ios_hub_a', ['conv_same_id'])
      },
      BASE_TIME
    )
    expect(authA.ok).toBe(true)

    // Reject reusing Hub A's deviceId on Hub B!
    const reusedDeviceOnB = mgr.authenticateAccount(
      'hub-b',
      {
        sessionTokenId: 'st_hub_b_bad',
        principalId: 'user_lthero_personal',
        accountId: 'acct_shared_name',
        deviceId: 'dev_ios_hub_a', // Reused from Hub A!
        publicKeyFingerprint: 'fp_hub_b_001',
        accessToken: 'at_hub_b_bad',
        refreshTokenId: 'rt_hub_b_bad',
        issuedAtMs: BASE_TIME,
        expiresAtMs: BASE_TIME + 15 * 60 * 1_000,
        actionScopes: ['chat:read', 'chat:write'],
        resourceScopes: makeScopes('tenant_b', 'acct_shared_name', 'dev_ios_hub_a', ['conv_same_id'])
      },
      BASE_TIME
    )
    expect(reusedDeviceOnB.ok).toBe(false)
    if (!reusedDeviceOnB.ok) expect(reusedDeviceOnB.code).toBe('device_identity_reused_across_hubs')

    // Independent deviceId on Hub B succeeds (even with identical accountId & conversationId!)
    const authB = mgr.authenticateAccount(
      'hub-b',
      {
        sessionTokenId: 'st_hub_b_1',
        principalId: 'user_lthero_personal',
        accountId: 'acct_shared_name',
        deviceId: 'dev_ios_hub_b',
        publicKeyFingerprint: 'fp_hub_b_001',
        accessToken: 'at_hub_b_1',
        refreshTokenId: 'rt_hub_b_1',
        issuedAtMs: BASE_TIME,
        expiresAtMs: BASE_TIME + 15 * 60 * 1_000,
        actionScopes: ['chat:read', 'chat:write'],
        resourceScopes: makeScopes('tenant_b', 'acct_shared_name', 'dev_ios_hub_b', ['conv_same_id'])
      },
      BASE_TIME
    )
    expect(authB.ok).toBe(true)

    // Activate Hub A, store private DM cache, dirty cursor, and pending offline outbox
    const swA = mgr.switchActiveHub('hub-a', 'acct_shared_name', { nowMs: BASE_TIME })
    expect(swA.ok).toBe(true)
    mgr.cacheMessages('hub-a', 'acct_shared_name', 'conv_same_id', [
      {
        messageId: 'msg_a_1',
        conversationId: 'conv_same_id',
        seq: 1,
        authorId: 'user_lthero_work',
        text: 'CONFIDENTIAL_HUB_A_WORK_DM',
        occurredAtMs: BASE_TIME + 100
      }
    ])
    mgr.setCursor('hub-a', 'acct_shared_name', 'conv_same_id', 'cur_a_001', true)
    mgr.enqueueOfflineMessage(
      'hub-a',
      'acct_shared_name',
      {
        idempotencyKey: 'idem_a_pending_1',
        conversationId: 'conv_same_id',
        targetBotId: 'bot_grok_work',
        targetLocality: 'cloud_bot',
        payloadFingerprint: 'fp_a_pending_1',
        text: 'Unsent work message for Hub A',
        createdAtMs: BASE_TIME + 200
      },
      { hubOnline: false, desktopNodeOnline: false, nowMs: BASE_TIME + 200 }
    )

    // Attempting to switch to Hub B with requireConfirmationWhenUnsynced=true returns warning first!
    const blockedSwitch = mgr.switchActiveHub('hub-b', 'acct_shared_name', {
      requireConfirmationWhenUnsynced: true,
      nowMs: BASE_TIME + 300
    })
    expect(blockedSwitch.ok).toBe(false)
    if (!blockedSwitch.ok) {
      expect(blockedSwitch.code).toBe('unsynced_changes_confirmation_required')
      expect(blockedSwitch.warning?.previousHubId).toBe('hub-a')
      expect(blockedSwitch.warning?.pendingOutboxCount).toBe(1)
      expect(blockedSwitch.warning?.dirtyCursorCount).toBe(1)
      expect(blockedSwitch.warning?.migrationBlockedPolicy).toBe('strict_no_auto_migration')
    }

    // Confirmed switch to Hub B succeeds and returns the warning summary; ZERO data migrated to Hub B!
    const swB = mgr.switchActiveHub('hub-b', 'acct_shared_name', {
      requireConfirmationWhenUnsynced: true,
      acknowledgeUnsyncedWarning: true,
      nowMs: BASE_TIME + 400
    })
    expect(swB.ok).toBe(true)
    if (swB.ok) {
      expect(swB.activeNamespace).toBe('hub-b::acct_shared_name')
      expect(swB.previousSwitchWarning?.pendingOutboxCount).toBe(1)
      expect(swB.previousSwitchWarning?.migrationBlockedPolicy).toBe('strict_no_auto_migration')
    }

    // Verify Hub B has ZERO messages, ZERO outbox entries, ZERO cursors from Hub A!
    expect(mgr.getCachedMessages('hub-b', 'acct_shared_name', 'conv_same_id')).toEqual([])
    expect(mgr.getCursor('hub-b', 'acct_shared_name', 'conv_same_id')).toBeUndefined()
    expect(mgr.getOutbox('hub-b', 'acct_shared_name')?.listPending()).toEqual([])

    // Verify Hub A's pending outbox and messages remained intact in Hub A's namespace
    expect(mgr.getCachedMessages('hub-a', 'acct_shared_name', 'conv_same_id')).toHaveLength(1)
    expect(mgr.getOutbox('hub-a', 'acct_shared_name')?.listPending()).toHaveLength(1)

    // Revoking Hub A wipes ONLY Hub A, never touching Hub B!
    mgr.cacheMessages('hub-b', 'acct_shared_name', 'conv_same_id', [
      {
        messageId: 'msg_b_1',
        conversationId: 'conv_same_id',
        seq: 1,
        authorId: 'user_lthero_personal',
        text: 'PERSONAL_HUB_B_DM',
        occurredAtMs: BASE_TIME + 500
      }
    ])
    const revDirective = mgr.revokeHubAccount('hub-a', 'acct_shared_name', 'server_revoked', BASE_TIME + 600)
    expect(revDirective?.clearSecureVault).toBe(true)
    expect(mgr.getCachedMessages('hub-a', 'acct_shared_name', 'conv_same_id')).toEqual([])
    expect(mgr.getOutbox('hub-a', 'acct_shared_name')?.listPending()).toEqual([])
    expect(mgr.getCachedMessages('hub-b', 'acct_shared_name', 'conv_same_id')).toHaveLength(1)
    expect(mgr.getSessionGuard('hub-b', 'acct_shared_name')?.getStatus(BASE_TIME + 600)).toBe('active')

    // Reconnecting revoked Hub A fails explicitly with device_revoked
    const reconnectRevoked = await mgr.reconnectHub(
      'hub-a',
      async () => ({
        latencyMs: 10,
        handshake: {
          hubId: 'hub-a',
          hubVersion: '0.28.0',
          protocolVersion: 'hub-protocol/1.0',
          supportedProtocolVersions: ['hub-protocol/1.0'],
          minClientVersion: '0.27.0',
          readOnlyDegradedSupported: true
        }
      }),
      BASE_TIME + 700
    )
    expect(reconnectRevoked.ok).toBe(false)
    expect(reconnectRevoked.errorCode).toBe('device_revoked')
  })
})
