/**
 * Dual-Hub Isolated Switching Integration Test (Hub A ↔ Hub B) backed by TWO real `HubStore` instances.
 *
 * Verifies against real RHEA-614 `HubStore` engines:
 * 1. Accurate per-Hub state & incremental opaque-cursor sync across Hub A and Hub B;
 * 2. Zero cross-account, zero cross-message, and zero cross-outbox leakage even when both
 *    Hubs reuse identical conversation IDs (`conv_board_shared`) and account labels;
 * 3. Explicit offline error reporting when Hub A goes offline, uninterrupted work on Hub B,
 *    and clean switch-back + offline outbox recovery once Hub A comes back online.
 */
import { describe, expect, it } from 'vitest'
import type { HubHandshakeInfo, HubSessionScopes } from '../../shared/hub/types'
import { HubProfileManager } from '../../shared/mobileClient/hubProfileManager'
import { HubStore } from './eventStore.ts'
import { StandaloneHubServer } from './httpServer.ts'
import { connectRfc6455WebSocket } from './wsTransport.ts'

const BASE_TIME = Date.parse('2026-12-26T07:00:00.000Z')

function createIsolatedHubInstance(label: string) {
  let clock = BASE_TIME
  const store = new HubStore({ now: () => ++clock })
  return { label, store, online: true }
}

function makeScopes(tenantId: string, accountId: string, deviceId: string, convId: string): HubSessionScopes {
  return {
    tenantId,
    allowedConversationIds: [convId],
    allowedAccountIds: [accountId],
    allowedDeviceIds: [deviceId],
    allowedAgentTools: ['bot_grok:search'],
    allowedArtifactIds: [],
    allowedActions: ['read', 'write', 'sync']
  }
}

describe('Dual Isolated HubStore Integration (Hub A ↔ Hub B switching, isolation & offline recovery)', () => {
  it('syncs accurately across two real HubStore instances with zero cross-account/message/outbox leakage and recovers cleanly after Hub A offline outage', async () => {
    const hubA = createIsolatedHubInstance('hub-a')
    const hubB = createIsolatedHubInstance('hub-b')

    const SHARED_CONV_ID = 'conv_board_shared'
    const SHARED_ACCOUNT_ID = 'acct_lthero'

    // Seed identical conversation ID on BOTH Hub A and Hub B with completely distinct secrets/history.
    hubA.store.createConversation(
      { tenantId: 'tenant-hub-a', accountId: SHARED_ACCOUNT_ID, actorId: 'user-work', deviceId: 'dev-hub-a' },
      {
        conversationId: SHARED_CONV_ID,
        kind: 'group',
        title: 'Hub A Confidential Work Boardroom',
        participants: [
          { participantId: 'user-work', kind: 'human', role: 'owner', displayName: 'Lthero Work' },
          { participantId: 'bot-grok-a', kind: 'bot', role: 'bot', displayName: 'Grok Work', platformId: 'grok' }
        ],
        idempotencyKey: 'create-hub-a-conv'
      }
    )
    hubA.store.postMessage(
      { tenantId: 'tenant-hub-a', accountId: SHARED_ACCOUNT_ID, actorId: 'user-work', deviceId: 'dev-hub-a' },
      {
        conversationId: SHARED_CONV_ID,
        text: 'HUB_A_SECRET_ROADMAP_MESSAGE',
        idempotencyKey: 'msg-hub-a-1'
      }
    )

    hubB.store.createConversation(
      { tenantId: 'tenant-hub-b', accountId: SHARED_ACCOUNT_ID, actorId: 'user-personal', deviceId: 'dev-hub-b' },
      {
        conversationId: SHARED_CONV_ID,
        kind: 'group',
        title: 'Hub B Personal Lab Room',
        participants: [
          { participantId: 'user-personal', kind: 'human', role: 'owner', displayName: 'Lthero Personal' },
          { participantId: 'bot-muse-b', kind: 'bot', role: 'bot', displayName: 'Muse Personal', platformId: 'meta-muse' }
        ],
        idempotencyKey: 'create-hub-b-conv'
      }
    )
    hubB.store.postMessage(
      { tenantId: 'tenant-hub-b', accountId: SHARED_ACCOUNT_ID, actorId: 'user-personal', deviceId: 'dev-hub-b' },
      {
        conversationId: SHARED_CONV_ID,
        text: 'HUB_B_PERSONAL_NOTE_MESSAGE',
        idempotencyKey: 'msg-hub-b-1'
      }
    )

    // Configure cross-platform HubProfileManager with both Hubs
    const manager = new HubProfileManager({ clientPlatform: 'android' })
    expect(
      manager.addProfile({
        hubId: 'hub-a',
        displayName: 'Hub A (Work)',
        endpointUrl: 'https://hub-a.tailnet.internal',
        nowMs: BASE_TIME
      }).ok
    ).toBe(true)
    expect(
      manager.addProfile({
        hubId: 'hub-b',
        displayName: 'Hub B (Personal)',
        endpointUrl: 'https://hub-b.tailnet.internal',
        nowMs: BASE_TIME
      }).ok
    ).toBe(true)

    // Independent logins & independent device identities on Hub A and Hub B
    expect(
      manager.authenticateAccount(
        'hub-a',
        {
          sessionTokenId: 'st_a_01',
          principalId: 'user-work',
          accountId: SHARED_ACCOUNT_ID,
          deviceId: 'dev-hub-a',
          publicKeyFingerprint: 'fp_dev_a',
          accessToken: 'at_a_01',
          refreshTokenId: 'rt_a_01',
          issuedAtMs: BASE_TIME,
          expiresAtMs: BASE_TIME + 15 * 60 * 1_000,
          actionScopes: ['chat:read', 'chat:write'],
          resourceScopes: makeScopes('tenant-hub-a', SHARED_ACCOUNT_ID, 'dev-hub-a', SHARED_CONV_ID)
        },
        BASE_TIME
      ).ok
    ).toBe(true)

    expect(
      manager.authenticateAccount(
        'hub-b',
        {
          sessionTokenId: 'st_b_01',
          principalId: 'user-personal',
          accountId: SHARED_ACCOUNT_ID,
          deviceId: 'dev-hub-b',
          publicKeyFingerprint: 'fp_dev_b',
          accessToken: 'at_b_01',
          refreshTokenId: 'rt_b_01',
          issuedAtMs: BASE_TIME,
          expiresAtMs: BASE_TIME + 15 * 60 * 1_000,
          actionScopes: ['chat:read', 'chat:write'],
          resourceScopes: makeScopes('tenant-hub-b', SHARED_ACCOUNT_ID, 'dev-hub-b', SHARED_CONV_ID)
        },
        BASE_TIME
      ).ok
    ).toBe(true)

    const syncActiveHubFromStore = (
      hubId: 'hub-a' | 'hub-b',
      backend: typeof hubA,
      tenantId: string,
      actorId: string,
      deviceId: string
    ) => {
      if (!backend.online) {
        manager.markHubOffline(hubId, `Hub "${hubId}" unreachable (connection refused)`)
        throw new Error(`Hub "${hubId}" unreachable`)
      }
      const prevCursor = manager.getCursor(hubId, SHARED_ACCOUNT_ID, SHARED_CONV_ID)
      const pulled = backend.store.pullConversationEvents(
        { tenantId, accountId: SHARED_ACCOUNT_ID, actorId, deviceId },
        SHARED_CONV_ID,
        prevCursor ? { afterCursor: prevCursor } : undefined
      )
      const msgs = pulled.events
        .filter((e) => e.type === 'message.created')
        .map((e) => ({
          messageId: String(e.payload['messageId'] ?? e.eventId),
          conversationId: e.conversationId,
          seq: e.visibleSeq,
          authorId: e.actorId,
          text: String(e.payload['text'] ?? ''),
          occurredAtMs: e.occurredAtMs
        }))
      manager.cacheMessages(hubId, SHARED_ACCOUNT_ID, SHARED_CONV_ID, msgs)
      manager.setCursor(hubId, SHARED_ACCOUNT_ID, SHARED_CONV_ID, pulled.opaqueCursor, false)
      return pulled
    }

    // 1. Switch to Hub A & sync real HubStore A
    expect(manager.switchActiveHub('hub-a', SHARED_ACCOUNT_ID, { nowMs: BASE_TIME + 1_000 }).ok).toBe(true)
    syncActiveHubFromStore('hub-a', hubA, 'tenant-hub-a', 'user-work', 'dev-hub-a')
    const hubACached = manager.getCachedMessages('hub-a', SHARED_ACCOUNT_ID, SHARED_CONV_ID)
    expect(hubACached.map((m) => m.text)).toEqual(['HUB_A_SECRET_ROADMAP_MESSAGE'])

    // 2. Hub A goes OFFLINE -> user queues an offline message on Hub A -> explicit error reported!
    hubA.online = false
    const offlineProbe = await manager.testConnection(
      'hub-a',
      async () => {
        if (!hubA.online) throw new Error('ECONNREFUSED hub-a.tailnet.internal')
        return {
          latencyMs: 12,
          handshake: {
            hubId: 'hub-a',
            hubVersion: '0.28.0',
            protocolVersion: 'hub-protocol/1.0',
            supportedProtocolVersions: ['hub-protocol/1.0'],
            minClientVersion: '0.27.0',
            readOnlyDegradedSupported: true
          }
        }
      },
      BASE_TIME + 2_000
    )
    expect(offlineProbe.ok).toBe(false)
    expect(offlineProbe.errorCode).toBe('hub_offline')
    expect(manager.getProfile('hub-a')?.connectionState).toBe('offline')

    manager.enqueueOfflineMessage(
      'hub-a',
      SHARED_ACCOUNT_ID,
      {
        idempotencyKey: 'idem-hub-a-offline-01',
        conversationId: SHARED_CONV_ID,
        targetBotId: 'bot-grok-a',
        targetLocality: 'cloud_bot',
        payloadFingerprint: 'fp-hub-a-offline-01',
        text: 'QUEUED_WHILE_HUB_A_OFFLINE',
        createdAtMs: BASE_TIME + 2_500
      },
      { hubOnline: false, desktopNodeOnline: false, nowMs: BASE_TIME + 2_500 }
    )

    // 3. Switch from offline Hub A -> online Hub B (receives unsynced warning, ZERO auto-migration!)
    const switchToB = manager.switchActiveHub('hub-b', SHARED_ACCOUNT_ID, {
      requireConfirmationWhenUnsynced: true,
      acknowledgeUnsyncedWarning: true,
      nowMs: BASE_TIME + 3_000
    })
    expect(switchToB.ok).toBe(true)
    if (switchToB.ok) {
      expect(switchToB.previousSwitchWarning?.pendingOutboxCount).toBe(1)
      expect(switchToB.previousSwitchWarning?.migrationBlockedPolicy).toBe('strict_no_auto_migration')
    }

    // Sync real HubStore B and send a new message on Hub B
    syncActiveHubFromStore('hub-b', hubB, 'tenant-hub-b', 'user-personal', 'dev-hub-b')
    hubB.store.postMessage(
      { tenantId: 'tenant-hub-b', accountId: SHARED_ACCOUNT_ID, actorId: 'user-personal', deviceId: 'dev-hub-b' },
      {
        conversationId: SHARED_CONV_ID,
        text: 'HUB_B_FOLLOWUP_WHILE_A_OFFLINE',
        idempotencyKey: 'msg-hub-b-2'
      }
    )
    syncActiveHubFromStore('hub-b', hubB, 'tenant-hub-b', 'user-personal', 'dev-hub-b')

    const hubBCached = manager.getCachedMessages('hub-b', SHARED_ACCOUNT_ID, SHARED_CONV_ID)
    expect(hubBCached.map((m) => m.text)).toEqual([
      'HUB_B_PERSONAL_NOTE_MESSAGE',
      'HUB_B_FOLLOWUP_WHILE_A_OFFLINE'
    ])
    // Hard isolation assertions: ZERO Hub A messages or outbox entries in Hub B!
    expect(hubBCached.some((m) => m.text.includes('HUB_A'))).toBe(false)
    expect(manager.getOutbox('hub-b', SHARED_ACCOUNT_ID)?.listPending()).toEqual([])
    const hubBStoreMessages = hubB.store.getConversationSnapshot(
      { tenantId: 'tenant-hub-b', accountId: SHARED_ACCOUNT_ID, actorId: 'user-personal', deviceId: 'dev-hub-b' },
      SHARED_CONV_ID
    ).messages
    expect(hubBStoreMessages.some((m) => m.text.includes('HUB_A') || m.text.includes('QUEUED_WHILE_HUB_A_OFFLINE'))).toBe(false)

    // 4. Hub A comes back ONLINE -> switch back to Hub A -> reconnect, flush Hub A outbox into HubStore A, sync incrementally!
    hubA.online = true
    const backToA = manager.switchActiveHub('hub-a', SHARED_ACCOUNT_ID, { nowMs: BASE_TIME + 4_000 })
    expect(backToA.ok).toBe(true)

    const reconnected = await manager.reconnectHub(
      'hub-a',
      async () => ({
        latencyMs: 14,
        handshake: {
          hubId: 'hub-a',
          hubVersion: '0.28.0',
          protocolVersion: 'hub-protocol/1.0',
          supportedProtocolVersions: ['hub-protocol/1.0'],
          minClientVersion: '0.27.0',
          readOnlyDegradedSupported: true
        }
      }),
      BASE_TIME + 4_500
    )
    expect(reconnected.ok).toBe(true)
    expect(manager.getProfile('hub-a')?.connectionState).toBe('connected')

    const hubAOutbox = manager.getOutbox('hub-a', SHARED_ACCOUNT_ID)!
    const flushed = await hubAOutbox.flush(
      { hubOnline: true, desktopNodeOnline: false, sessionStatus: 'active' },
      async (intent) => {
        const posted = hubA.store.postMessage(
          { tenantId: 'tenant-hub-a', accountId: SHARED_ACCOUNT_ID, actorId: 'user-work', deviceId: 'dev-hub-a' },
          {
            conversationId: intent.conversationId,
            text: intent.text,
            idempotencyKey: intent.idempotencyKey
          }
        )
        return { ok: true, serverMessageId: posted.data.messageId }
      }
    )
    expect(flushed.deliveredKeys).toEqual(['idem-hub-a-offline-01'])
    expect(hubAOutbox.listPending()).toEqual([])

    // Incremental pull on Hub A picks up ONLY the newly flushed Hub A message (zero Hub B leakage!)
    syncActiveHubFromStore('hub-a', hubA, 'tenant-hub-a', 'user-work', 'dev-hub-a')
    const hubAFinal = manager.getCachedMessages('hub-a', SHARED_ACCOUNT_ID, SHARED_CONV_ID)
    expect(hubAFinal.map((m) => m.text)).toEqual([
      'HUB_A_SECRET_ROADMAP_MESSAGE',
      'QUEUED_WHILE_HUB_A_OFFLINE'
    ])
    expect(hubAFinal.some((m) => m.text.includes('HUB_B'))).toBe(false)
  })

  it('probes, switches, streams over real loopback HTTP/WS dual StandaloneHubServer instances (Hub A <-> Hub B) with HubProfileManager', async () => {
    const now = BASE_TIME
    const storeA = new HubStore({ hubId: 'hub-live-a', now: () => now })
    const serverA = new StandaloneHubServer({
      store: storeA,
      hubId: 'hub-live-a',
      protocolVersion: 'hub-protocol/1.0',
      minClientVersion: '0.27.0',
      bootstrapToken: 'boot-live-a',
      host: '127.0.0.1',
      port: 0,
      now: () => now
    })
    const storeB = new HubStore({ hubId: 'hub-live-b', now: () => now })
    const serverB = new StandaloneHubServer({
      store: storeB,
      hubId: 'hub-live-b',
      protocolVersion: 'hub-protocol/1.0',
      minClientVersion: '0.27.0',
      bootstrapToken: 'boot-live-b',
      host: '127.0.0.1',
      port: 0,
      now: () => now
    })

    const infoA = await serverA.start()
    const infoB = await serverB.start()
    let nonce = 0
    const replayHeaders = () => ({
      'X-Hub-Timestamp': String(now),
      'X-Hub-Nonce': `mgr_nonce_${++nonce}`
    })

    try {
      const manager = new HubProfileManager({ clientPlatform: 'android' })
      expect(
        manager.addProfile({
          hubId: 'hub-live-a',
          displayName: 'Live Hub A',
          endpointUrl: infoA.baseUrl,
          allowIsolatedLoopback: true,
          nowMs: now
        }).ok
      ).toBe(true)
      expect(
        manager.addProfile({
          hubId: 'hub-live-b',
          displayName: 'Live Hub B',
          endpointUrl: infoB.baseUrl,
          allowIsolatedLoopback: true,
          nowMs: now
        }).ok
      ).toBe(true)

      const realProbe = async (profile: { endpointUrl: string }) => {
        const start = Date.now()
        const res = await fetch(`${profile.endpointUrl}/api/hub/v1/health`)
        const json = (await res.json()) as { handshake: HubHandshakeInfo }
        return { latencyMs: Math.max(1, Date.now() - start), handshake: json.handshake }
      }

      const probeA = await manager.testConnection('hub-live-a', realProbe, now)
      const probeB = await manager.testConnection('hub-live-b', realProbe, now)
      expect(probeA.ok).toBe(true)
      expect(probeA.hubId).toBe('hub-live-a')
      expect(probeA.protocolVersion).toBe('hub-protocol/1.0')
      expect(probeA.minClientVersion).toBe('0.27.0')
      expect(probeB.ok).toBe(true)
      expect(probeB.hubId).toBe('hub-live-b')

      // Pair independent devices on Hub A & Hub B and verify live WS delivery on Hub B after Hub A stops
      const pair = async (baseUrl: string, boot: string, tenantId: string) => {
        const ch = await (
          await fetch(`${baseUrl}/api/hub/v1/pairing/challenges`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${boot}`, ...replayHeaders() },
            body: JSON.stringify({
              tenantId,
              accountId: 'acct_dual',
              ownerId: 'user-lthero',
              allowedScopes: ['sync:read', 'sync:write']
            })
          })
        ).json() as { challenge: { pairingToken: string } }
        return (await (
          await fetch(`${baseUrl}/api/hub/v1/pairing/complete`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...replayHeaders() },
            body: JSON.stringify({
              pairingToken: ch.challenge.pairingToken,
              deviceName: 'Android Live',
              platform: 'android'
            })
          })
        ).json()) as { device: { deviceId: string }; accessToken: string }
      }

      const credsA = await pair(infoA.baseUrl, 'boot-live-a', 't-live-a')
      const credsB = await pair(infoB.baseUrl, 'boot-live-b', 't-live-b')

      const convBRes = await fetch(`${infoB.baseUrl}/api/hub/v1/conversations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${credsB.accessToken}`,
          ...replayHeaders()
        },
        body: JSON.stringify({
          conversationId: 'conv_live_dual',
          kind: 'group',
          title: 'Hub B Live WS Room',
          participants: [{ participantId: 'user-lthero', kind: 'human', role: 'owner', displayName: 'Lthero' }]
        })
      })
      expect(convBRes.status).toBe(201)

      // Stop Hub A -> HubProfileManager probe explicitly marks Hub A offline
      await serverA.stop()
      const offlineA = await manager.testConnection('hub-live-a', realProbe, now + 1_000)
      expect(offlineA.ok).toBe(false)
      expect(offlineA.errorCode).toBe('hub_offline')
      expect(credsA.device.deviceId).not.toBe(credsB.device.deviceId)

      // Hub B remains live over real WS while Hub A is down
      const wsB = await connectRfc6455WebSocket(`${infoB.wsUrl}?conversationId=conv_live_dual`, {
        headers: { Authorization: `Bearer ${credsB.accessToken}` }
      })
      const readyB = await wsB.waitForMessage((m) => m['type'] === 'ws.ready')
      expect(readyB['hubId']).toBe('hub-live-b')
      await wsB.waitForMessage((m) => m['type'] === 'subscribed')
      wsB.sendJson({
        type: 'message.send',
        conversationId: 'conv_live_dual',
        text: 'LIVE_WS_ON_HUB_B_DURING_A_OUTAGE',
        idempotencyKey: 'live-b-1'
      })
      const evB = await wsB.waitForMessage(
        (m) => m['type'] === 'event' && (m['event'] as Record<string, unknown>)['type'] === 'message.created'
      )
      expect(((evB['event'] as Record<string, unknown>)['payload'] as Record<string, unknown>)['text']).toBe(
        'LIVE_WS_ON_HUB_B_DURING_A_OUTAGE'
      )
      wsB.close()
      await wsB.closedPromise
    } finally {
      await serverA.stop()
      await serverB.stop()
    }
  })
})
