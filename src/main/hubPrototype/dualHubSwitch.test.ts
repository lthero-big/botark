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
import type { HubSessionScopes } from '../../shared/hub/types'
import { HubProfileManager } from '../../shared/mobileClient/hubProfileManager'
import { HubStore } from './eventStore.ts'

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
})
