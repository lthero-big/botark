/**
 * Comprehensive synthetic test suite for the RHEA-614 standalone Hub prototype.
 *
 * Uses ONLY Node.js stdlib (`node:assert/strict`, `node:fs`, `node:os`, `node:path`)
 * and 100% synthetic fixtures (zero real chats, zero real keys/cookies).
 * Shared by both:
 * - `src/main/hubPrototype/hub.test.ts` (Vitest CI runner via `npm test`)
 * - `scripts/test-hub-prototype.ts` (lightweight Node 22 native `node:test` runner)
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HubError,
  HubStore,
  StandaloneHubServer,
  createConversationId,
  createEventId,
  createMessageId,
  createRhea622HubAdapter,
  generateMasterKeyBase64Url,
  generateUuidV7,
  importLegacySnapshotDryRun,
  isValidHubUuidId,
  signSyncEnvelope
} from './index.ts'

export interface HubTestCase {
  suite: string
  name: string
  run: () => void | Promise<void>
}

const BASE_NOW = Date.parse('2026-12-26T06:00:00.000Z')

function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'botark-hub-proto-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true })
    })
}

function assertHubError(fn: () => unknown, expectedCode: HubError['code'], expectedStatus?: number): HubError {
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof HubError, `Expected HubError, got ${String(error)}`)
    assert.equal(error.code, expectedCode)
    if (expectedStatus !== undefined) assert.equal(error.status, expectedStatus)
    return error
  }
  assert.fail(`Expected HubError(${expectedCode}) to be thrown`)
}

function makeBoardroomConversation(
  store: HubStore,
  ownerId = 'user-alice',
  deviceId = 'dev-mac',
  tenantId = 'default'
) {
  return store.createConversation(
    { tenantId, actorId: ownerId, deviceId },
    {
      kind: 'group',
      title: 'Synthetic Architecture Review',
      participants: [
        { participantId: ownerId, kind: 'human', role: 'owner', displayName: 'Alice' },
        { participantId: 'bot-grok', kind: 'bot', role: 'bot', displayName: 'Grok', platformId: 'grok' },
        { participantId: 'bot-muse', kind: 'bot', role: 'bot', displayName: 'Muse', platformId: 'meta-muse' },
        { participantId: 'user-obs', kind: 'human', role: 'observer', displayName: 'Observer' }
      ],
      idempotencyKey: `init-room-${tenantId}`
    }
  ).data
}

const RHEA622_PAIR = { op: 'pair', ticket: 'ONCE' }
const RHEA622_SYNC = { op: 'sync', tenant: 't1', account: 'a1', actor: 'alice', device: 'phone', room: 'r1' }
const RHEA622_TOOL = { op: 'tool', agent: 'reader', tool: 'count' }

async function connectRhea622() {
  const env = createRhea622HubAdapter()
  const res = await env.request('phone', RHEA622_PAIR)
  assert.equal(res['status'], 201)
  const token = String(res['token'] ?? '')
  assert.ok(token)
  const send = (changes: Record<string, unknown> = {}, peer = 'phone') =>
    env.request(peer, { ...RHEA622_SYNC, token, ...changes })
  return { env, send, token }
}

const rhea622NegativeFieldCases: HubTestCase[] = Object.entries({
  tenant: 't2',
  account: 'a2',
  actor: 'bob',
  device: 'tablet',
  room: 'r2',
  token: 'invalid',
  missing: undefined,
  peer: 'tablet'
}).map(([field, value]) => ({
  suite: 'RHEA-622 Security Matrix (Real HubStore)',
  name: `deny wrong ${field} across sync, tool, and attachment operations`,
  run: async () => {
    const { env, send } = await connectRhea622()
    const change = field === 'peer' ? {} : { [field === 'missing' ? 'token' : field]: value }
    const expectedStatus = ['peer', 'missing', 'token'].includes(field) ? 401 : 403
    for (const op of [{}, RHEA622_TOOL, { op: 'file', id: 'public' }]) {
      assert.deepEqual(
        await send({ ...op, ...change }, field === 'peer' ? String(value) : 'phone'),
        { status: expectedStatus }
      )
    }
    assert.deepEqual(env.calls, [])
  }
}))

const rhea622ResumeCases: HubTestCase[] = (
  [
    ['advance', 401],
    ['revoke', 401],
    ['leave', 403]
  ] as const
).map(([action, expectedStatus]) => ({
  suite: 'RHEA-622 Security Matrix (Real HubStore)',
  name: `recheck on resume after ${action} (${expectedStatus})`,
  run: async () => {
    const { env, send } = await connectRhea622()
    assert.equal((await send())['status'], 200)
    if (action === 'advance') env.advance(10)
    else if (action === 'revoke') env.revoke()
    else env.leave()
    for (const op of [{ cursor: 1 }, { op: 'file', id: 'public' }, RHEA622_TOOL]) {
      assert.deepEqual(await send(op), { status: expectedStatus })
    }
    assert.deepEqual(env.calls, [])
  }
}))

export const HUB_TEST_CASES: readonly HubTestCase[] = [
  // =========================================================================
  // 1. Stable IDs & Monotonic Ordering
  // =========================================================================
  {
    suite: 'IDs & Ordering',
    name: 'generates RFC 9562 UUIDv7 IDs that stay strictly monotonic within the same millisecond',
    run: () => {
      const ids: string[] = []
      for (let i = 0; i < 64; i++) ids.push(generateUuidV7(BASE_NOW))
      for (let i = 1; i < ids.length; i++) {
        assert.ok(ids[i]! > ids[i - 1]!, `Expected ${ids[i]} > ${ids[i - 1]}`)
      }
      assert.ok(isValidHubUuidId(createConversationId(BASE_NOW)))
      assert.ok(isValidHubUuidId(createMessageId(BASE_NOW)))
      assert.ok(isValidHubUuidId(createEventId(BASE_NOW)))
    }
  },

  // =========================================================================
  // 2. Three Minimal Storage Abstractions & Physical Erasure
  // =========================================================================
  {
    suite: 'Three-Store Architecture & Erasure',
    name: 'separates EventLogStore, ErasableContentStore, and SecurityStateStore with physical shredding on soft-delete',
    run: async () => {
      await withTempDir((dir) => {
        const store = new HubStore({ dirPath: dir, now: () => BASE_NOW })
        const conv = makeBoardroomConversation(store)
        const ctx = { actorId: 'user-alice', deviceId: 'dev-mac' }

        const created = store.postMessage(ctx, {
          conversationId: conv.conversationId,
          text: 'Sensitive synthetic phrase TO_BE_SHREDDED'
        }).data
        store.editMessage(ctx, {
          conversationId: conv.conversationId,
          messageId: created.messageId,
          text: 'Edited synthetic phrase ALSO_SHREDDED',
          expectedVersion: 1
        })
        store.attachToMessage(ctx, {
          conversationId: conv.conversationId,
          parentMessageId: created.messageId,
          attachmentId: 'att-shred',
          name: 'draft.txt',
          mimeType: 'text/plain',
          data: 'ATTACHMENT_PAYLOAD_TO_SHRED'
        })

        // EventLogStore NEVER embeds raw message or attachment bodies!
        const eventLogRaw = readFileSync(join(dir, 'event-log.json'), 'utf8')
        assert.equal(eventLogRaw.includes('TO_BE_SHREDDED'), false)
        assert.equal(eventLogRaw.includes('ALSO_SHREDDED'), false)
        assert.equal(eventLogRaw.includes('ATTACHMENT_PAYLOAD_TO_SHRED'), false)

        // ErasableContentStore holds active slots before delete
        const contentBefore = readFileSync(join(dir, 'content-slots.json'), 'utf8')
        assert.equal(contentBefore.includes('TO_BE_SHREDDED'), true)
        assert.equal(contentBefore.includes('ATTACHMENT_PAYLOAD_TO_SHRED'), true)

        // Soft-delete physically shreds ALL revisions + child attachment slots while EventLogStore stays append-only!
        store.deleteMessage(ctx, {
          conversationId: conv.conversationId,
          messageId: created.messageId,
          reason: 'user-erasure'
        })
        const contentAfter = readFileSync(join(dir, 'content-slots.json'), 'utf8')
        assert.equal(contentAfter.includes('TO_BE_SHREDDED'), false)
        assert.equal(contentAfter.includes('ALSO_SHREDDED'), false)
        assert.equal(contentAfter.includes('ATTACHMENT_PAYLOAD_TO_SHRED'), false)

        // Reloading from disk reflects shredded content and intact append-only event log + audit hash
        const reloaded = new HubStore({ dirPath: dir, now: () => BASE_NOW })
        const snap = reloaded.getConversationSnapshot(ctx, conv.conversationId)
        assert.equal(snap.messages[0]!.status, 'deleted')
        assert.equal(snap.messages[0]!.text, '')
        assert.ok(snap.messages[0]!.audit.contentSha256.length === 64)
        const pulled = reloaded.pullConversationEvents(ctx, conv.conversationId)
        assert.ok(pulled.events.some((e) => e.type === 'message.deleted'))
      })
    }
  },

  // =========================================================================
  // 3. Incremental Cursor Sync, Bound Opaque Cursors & Encrypted Restart
  // =========================================================================
  {
    suite: 'Incremental Sync & Reconnect',
    name: 'delivers paged incremental events via bound opaque cursors across offline reconnect and encrypted 3-store restart',
    run: async () => {
      await withTempDir((dir) => {
        const masterKey = generateMasterKeyBase64Url()
        let now = BASE_NOW

        const store1 = new HubStore({ dirPath: dir, encryptionKeyBase64Url: masterKey, now: () => now })
        const conv = makeBoardroomConversation(store1)
        const macCtx = { actorId: 'user-alice', deviceId: 'dev-mac' }
        const iosCtx = { actorId: 'user-alice', deviceId: 'dev-ios' }

        const initialPull = store1.pullConversationEvents(iosCtx, conv.conversationId, { limit: 2 })
        assert.equal(initialPull.requiresSnapshot, false)
        assert.equal(initialPull.events.length, 1)
        let iosCursor = initialPull.opaqueCursor
        store1.ackCursor(iosCtx, { conversationId: conv.conversationId, lastAckedSeq: 1, lastReadSeq: 1 })

        for (let i = 1; i <= 5; i++) {
          now += 1000
          store1.postMessage(macCtx, {
            conversationId: conv.conversationId,
            text: `Synthetic turn ${i}`,
            idempotencyKey: `mac-turn-${i}`
          })
        }

        for (const name of ['event-log.json', 'content-slots.json', 'security-state.json']) {
          const p = join(dir, name)
          if (process.platform !== 'win32') {
            assert.equal(statSync(p).mode & 0o777, 0o600)
          }
          const raw = readFileSync(p, 'utf8')
          assert.ok(raw.includes('botark-hub-enc-v1'))
          assert.equal(raw.includes('Synthetic turn 1'), false)
        }

        const store2 = new HubStore({ dirPath: dir, encryptionKeyBase64Url: masterKey, now: () => now })

        const caughtUpTexts: string[] = []
        const seenEventIds = new Set<string>()
        let pages = 0
        while (true) {
          const page = store2.pullConversationEvents(iosCtx, conv.conversationId, {
            afterCursor: iosCursor,
            limit: 2
          })
          assert.equal(page.requiresSnapshot, false)
          pages += 1
          for (const evt of page.events) {
            assert.equal(seenEventIds.has(evt.eventId), false, 'Duplicate event delivered on reconnect')
            seenEventIds.add(evt.eventId)
            if (evt.type === 'message.created') caughtUpTexts.push(String(evt.payload['text']))
          }
          iosCursor = page.opaqueCursor
          if (!page.hasMore) break
        }
        assert.deepEqual(caughtUpTexts, [
          'Synthetic turn 1',
          'Synthetic turn 2',
          'Synthetic turn 3',
          'Synthetic turn 4',
          'Synthetic turn 5'
        ])
        assert.ok(pages >= 3)

        store2.ackCursor(iosCtx, { conversationId: conv.conversationId, lastAckedSeq: 6, lastReadSeq: 6 })
        const regressed = store2.ackCursor(iosCtx, { conversationId: conv.conversationId, lastAckedSeq: 1, lastReadSeq: 1 })
        assert.equal(regressed.lastAckedSeq, 6)
      })
    }
  },
  {
    suite: 'Incremental Sync & Reconnect',
    name: 'triggers snapshot fallback on compacted cursor and resumes seamlessly via snapshot resumeCursor',
    run: () => {
      const store = new HubStore({ now: () => BASE_NOW })
      const conv = makeBoardroomConversation(store)
      const ctx = { actorId: 'user-alice', deviceId: 'dev-mac' }

      const initial = store.pullConversationEvents(ctx, conv.conversationId)
      for (let i = 1; i <= 4; i++) {
        store.postMessage(ctx, { conversationId: conv.conversationId, text: `Turn ${i}`, idempotencyKey: `t-${i}` })
      }
      assert.equal(store.compactEventsUpTo(3).prunedCount, 3)

      const stalePull = store.pullConversationEvents(ctx, conv.conversationId, { afterCursor: initial.opaqueCursor })
      assert.equal(stalePull.requiresSnapshot, true)
      assert.equal(stalePull.events.length, 0)

      const snap = store.getConversationSnapshot(ctx, conv.conversationId)
      assert.equal(snap.messages.length, 4)
      store.postMessage(ctx, { conversationId: conv.conversationId, text: 'Turn 5 after snapshot', idempotencyKey: 't-5' })

      const resumed = store.pullConversationEvents(ctx, conv.conversationId, { afterCursor: snap.resumeCursor })
      assert.equal(resumed.requiresSnapshot, false)
      assert.equal(resumed.events.length, 1)
      assert.equal(resumed.events[0]!.payload['text'], 'Turn 5 after snapshot')
    }
  },
  {
    suite: 'Incremental Sync & Reconnect',
    name: 'binds opaque cursors to principal/device/scope and prevents hidden-event-count side channels',
    run: () => {
      const store = new HubStore({ now: () => BASE_NOW })
      const conv = makeBoardroomConversation(store)
      const aliceCtx = { actorId: 'user-alice', deviceId: 'dev-alice' }
      const museCtx = { actorId: 'bot-muse', deviceId: 'dev-hub' }

      store.postMessage(aliceCtx, { conversationId: conv.conversationId, text: 'Public 1' })
      for (let i = 1; i <= 3; i++) {
        store.postMessage(aliceCtx, {
          conversationId: conv.conversationId,
          text: `Hidden secret discussion #${i}`,
          visibility: { mode: 'restricted', allowedParticipantIds: ['bot-grok'] }
        })
      }
      store.postMessage(aliceCtx, { conversationId: conv.conversationId, text: 'Public 2' })

      const musePull = store.pullConversationEvents(museCtx, conv.conversationId)
      assert.deepEqual(
        musePull.events.map((e) => e.visibleSeq),
        [1, 2, 3]
      )
      assert.deepEqual(
        musePull.events.filter((e) => e.type === 'message.created').map((e) => e.payload['text']),
        ['Public 1', 'Public 2']
      )

      const alicePull = store.pullConversationEvents(aliceCtx, conv.conversationId)
      assertHubError(
        () => store.pullConversationEvents(museCtx, conv.conversationId, { afterCursor: alicePull.opaqueCursor }),
        'INVALID_CURSOR',
        403
      )
      const tampered = `${musePull.opaqueCursor.slice(0, -1)}${musePull.opaqueCursor.endsWith('A') ? 'B' : 'A'}`
      assertHubError(
        () => store.pullConversationEvents(museCtx, conv.conversationId, { afterCursor: tampered }),
        'INVALID_CURSOR',
        403
      )
    }
  },

  // =========================================================================
  // 4. RHEA-615 Contract Alignment & Visibility-Gated Offline Conflicts
  // =========================================================================
  {
    suite: 'RHEA-615 Contract Alignment',
    name: 'implements HubEventStoreContract, authorize-before-project previews, and visibility-gated OfflineMessageMutation',
    run: async () => {
      const store = new HubStore({ now: () => BASE_NOW })
      const conv = makeBoardroomConversation(store)
      const aliceCtx = { actorId: 'user-alice', deviceId: 'dev-mac' }
      const museCtx = { actorId: 'bot-muse', deviceId: 'dev-hub' }

      const m1 = store.postMessage(aliceCtx, { conversationId: conv.conversationId, text: 'Public kickoff' }).data
      const restrictedMsg = store.postMessage(aliceCtx, {
        conversationId: conv.conversationId,
        text: 'Restricted note only for Grok',
        visibility: { mode: 'restricted', allowedParticipantIds: ['bot-grok'] }
      }).data
      store.editMessage(aliceCtx, {
        conversationId: conv.conversationId,
        messageId: restrictedMsg.messageId,
        text: 'Restricted note v2 only for Grok',
        expectedVersion: 1
      })

      // Preview projects strictly authorized messages
      const museAdapter = store.createEventStoreContractAdapter(museCtx)
      const musePreviews = await museAdapter.listConversationPreviews()
      assert.equal(musePreviews.length, 1)
      assert.equal(musePreviews[0]!.lastMessagePreview, 'Public kickoff')
      assert.equal(musePreviews[0]!.unreadCount, 1)

      // Unauthorized offline edit by non-author non-admin is blocked with 403 FORBIDDEN (never leaks serverText!)
      assertHubError(
        () =>
          store.applyOfflineMutation(museCtx, {
            mutationId: 'mut-unauth',
            idempotencyKey: 'off-unauth-1',
            conversationId: conv.conversationId,
            messageId: restrictedMsg.messageId,
            kind: 'edit',
            baseVersion: 1,
            nextText: 'Probe restricted text'
          }),
        'FORBIDDEN',
        403
      )

      // Even if an admin cannot see a restricted message (e.g., promoted admin not in visibility list),
      // conflict response omits `serverText`!
      store.addParticipant(aliceCtx, conv.conversationId, {
        participantId: 'user-admin2',
        kind: 'human',
        role: 'admin',
        displayName: 'Admin 2'
      })
      const hiddenConflict = store.applyOfflineMutation(
        { actorId: 'user-admin2', deviceId: 'dev-admin2' },
        {
          mutationId: 'mut-admin-probe',
          idempotencyKey: 'off-admin-probe',
          conversationId: conv.conversationId,
          messageId: restrictedMsg.messageId,
          kind: 'edit',
          baseVersion: 1,
          nextText: 'Admin probe'
        }
      )
      assert.equal(hiddenConflict.status, 'conflict_version_mismatch')
      if (hiddenConflict.status === 'conflict_version_mismatch') {
        assert.equal(hiddenConflict.serverText, undefined)
      }

      // Standard author offline CAS + deduplication + retract + tombstone-wins
      const applied = store.applyOfflineMutation(aliceCtx, {
        mutationId: 'mut-1',
        idempotencyKey: 'off-edit-1',
        conversationId: conv.conversationId,
        messageId: m1.messageId,
        kind: 'edit',
        baseVersion: 1,
        nextText: 'Public kickoff v2'
      })
      assert.equal(applied.status, 'applied')

      const dedup = store.applyOfflineMutation(aliceCtx, {
        mutationId: 'mut-1',
        idempotencyKey: 'off-edit-1',
        conversationId: conv.conversationId,
        messageId: m1.messageId,
        kind: 'edit',
        baseVersion: 1,
        nextText: 'Public kickoff v2'
      })
      assert.equal(dedup.status, 'deduplicated')

      const mismatch = store.applyOfflineMutation(aliceCtx, {
        mutationId: 'mut-2',
        idempotencyKey: 'off-edit-stale',
        conversationId: conv.conversationId,
        messageId: m1.messageId,
        kind: 'edit',
        baseVersion: 1,
        nextText: 'Stale edit'
      })
      assert.equal(mismatch.status, 'conflict_version_mismatch')
      if (mismatch.status === 'conflict_version_mismatch') {
        assert.equal(mismatch.currentVersion, 2)
        assert.equal(mismatch.serverText, 'Public kickoff v2')
      }

      const retracted = store.applyOfflineMutation(aliceCtx, {
        mutationId: 'mut-3',
        idempotencyKey: 'off-retract-1',
        conversationId: conv.conversationId,
        messageId: m1.messageId,
        kind: 'retract',
        baseVersion: 2,
        reason: 'retracted-offline'
      })
      assert.equal(retracted.status, 'applied')

      const tombstoned = store.applyOfflineMutation(aliceCtx, {
        mutationId: 'mut-4',
        idempotencyKey: 'off-edit-after-retract',
        conversationId: conv.conversationId,
        messageId: m1.messageId,
        kind: 'edit',
        baseVersion: 2,
        nextText: 'Cannot resurrect'
      })
      assert.equal(tombstoned.status, 'rejected_tombstoned')
    }
  },

  // =========================================================================
  // 5. Idempotency & Conflicts
  // =========================================================================
  {
    suite: 'Idempotency & Conflicts',
    name: 'deduplicates identical retries across Hub restart and rejects conflicting payload reuse (409)',
    run: async () => {
      await withTempDir((dir) => {
        const store1 = new HubStore({ dirPath: dir, now: () => BASE_NOW })
        const conv = makeBoardroomConversation(store1)
        const ctx = { actorId: 'user-alice', deviceId: 'dev-mac' }

        const first = store1.postMessage(ctx, {
          conversationId: conv.conversationId,
          text: 'Approve release checklist',
          idempotencyKey: 'op-42'
        })
        assert.equal(first.deduplicated, false)

        const store2 = new HubStore({ dirPath: dir, now: () => BASE_NOW + 5000 })
        const retry = store2.postMessage(ctx, {
          conversationId: conv.conversationId,
          text: 'Approve release checklist',
          idempotencyKey: 'op-42'
        })
        assert.equal(retry.deduplicated, true)
        assert.equal(retry.data.messageId, first.data.messageId)
        assert.equal(retry.data.seq, first.data.seq)

        assertHubError(
          () =>
            store2.postMessage(ctx, {
              conversationId: conv.conversationId,
              text: 'Mutated payload under same key',
              idempotencyKey: 'op-42'
            }),
          'IDEMPOTENCY_CONFLICT',
          409
        )
      })
    }
  },

  // =========================================================================
  // 6. Security Release-Blocker Gates (Adversarial Review Hardened)
  // =========================================================================
  {
    suite: 'Security Gate (Adversarial Review Hardened)',
    name: 'supports concurrent out-of-order HTTP/2 clientSeq via 64-wide replay bitmap while blocking replays across restart',
    run: async () => {
      await withTempDir((dir) => {
        const store1 = new HubStore({ dirPath: dir, now: () => BASE_NOW })
        const dev = store1.registerDevice({
          tenantId: 't1',
          accountId: 'a1',
          ownerId: 'user-alice',
          deviceName: 'Mobile HTTP/2 Client',
          platform: 'ios',
          boundPeerId: 'peer-ios',
          scopes: ['sync:read']
        })
        const ctx = { tenantId: 't1', accountId: 'a1', actorId: 'user-alice', deviceId: 'dev-admin' }
        store1.createConversation(ctx, {
          conversationId: 'r1',
          kind: 'group',
          title: 'Concurrent Room',
          participants: [{ participantId: 'user-alice', kind: 'human', role: 'owner', displayName: 'Alice' }]
        })

        const makeEnv = (clientSeq: number, nonce: string, overrides: Record<string, unknown> = {}) =>
          signSyncEnvelope(
            {
              envelopeId: `env-${clientSeq}-${nonce}`,
              tenantId: 't1',
              accountId: 'a1',
              deviceId: dev.device.deviceId,
              deviceKeyFingerprint: dev.device.deviceKeyFingerprint,
              sessionId: dev.device.sessionId,
              nonce,
              clientSeq,
              sentAtMs: BASE_NOW,
              resourceType: 'room',
              resourceId: 'r1',
              action: 'sync',
              payloadHash: `hash-${clientSeq}`,
              ...overrides
            },
            dev.signingKeyBase64Url
          )

        // Concurrent HTTP/2 out-of-order: seq=12 arrives BEFORE seq=11 -> BOTH ALLOWED!
        assert.equal(store1.verifySignedEnvelope(makeEnv(12, 'nonce_seq_12'), 'peer-ios').deviceId, dev.device.deviceId)
        assert.equal(store1.verifySignedEnvelope(makeEnv(11, 'nonce_seq_11'), 'peer-ios').deviceId, dev.device.deviceId)

        // Restart Hub from disk -> persisted replay window + seenNonces MUST block replays!
        const store2 = new HubStore({ dirPath: dir, now: () => BASE_NOW + 1000 })
        // Duplicate seq=11 with fresh nonce -> blocked by 64-wide bitmap
        assertHubError(
          () => store2.verifySignedEnvelope(makeEnv(11, 'nonce_seq_11_retry'), 'peer-ios'),
          'REPLAY_DETECTED',
          401
        )
        // Reused pre-restart nonce with fresh seq=13 -> blocked by persisted nonce cache
        assertHubError(
          () => store2.verifySignedEnvelope(makeEnv(13, 'nonce_seq_12'), 'peer-ios'),
          'REPLAY_DETECTED',
          401
        )
        // Jump to seq=80 then send stale seq=15 (80 - 15 = 65 >= 64) -> outside window -> blocked!
        assert.equal(store2.verifySignedEnvelope(makeEnv(80, 'nonce_seq_80'), 'peer-ios').deviceId, dev.device.deviceId)
        assertHubError(
          () => store2.verifySignedEnvelope(makeEnv(15, 'nonce_seq_15_stale'), 'peer-ios'),
          'REPLAY_DETECTED',
          401
        )
        // Wrong deviceKeyFingerprint -> blocked with SIGNATURE_INVALID
        assertHubError(
          () =>
            store2.verifySignedEnvelope(
              makeEnv(81, 'nonce_bad_fp', { deviceKeyFingerprint: '0000000000000000' }),
              'peer-ios'
            ),
          'SIGNATURE_INVALID',
          401
        )
        // Action-scoped write on read-only device -> 403 FORBIDDEN
        assertHubError(
          () => store2.verifySignedEnvelope(makeEnv(82, 'nonce_write_denied', { action: 'write' }), 'peer-ios'),
          'FORBIDDEN',
          403
        )
      })
    }
  },
  {
    suite: 'Security Gate (Adversarial Review Hardened)',
    name: 'isolates identical room IDs across tenants (t1/r1 vs t2/r1) across messages, snapshots, previews, and attachments',
    run: () => {
      const store = new HubStore({ now: () => BASE_NOW })
      const t1Ctx = { tenantId: 't1', accountId: 'acc-1', actorId: 'user-alice', deviceId: 'dev-t1' }
      const t2Ctx = { tenantId: 't2', accountId: 'acc-2', actorId: 'user-alice', deviceId: 'dev-t2' }

      store.createConversation(t1Ctx, {
        conversationId: 'r1',
        kind: 'group',
        title: 'Tenant 1 Room',
        participants: [{ participantId: 'user-alice', kind: 'human', role: 'owner', displayName: 'Alice T1' }]
      })
      store.createConversation(t2Ctx, {
        conversationId: 'r1',
        kind: 'group',
        title: 'Tenant 2 Room',
        participants: [{ participantId: 'user-alice', kind: 'human', role: 'owner', displayName: 'Alice T2' }]
      })

      const m1 = store.postMessage(t1Ctx, { conversationId: 'r1', text: 'Tenant 1 confidential' }).data
      const m2 = store.postMessage(t2Ctx, { conversationId: 'r1', text: 'Tenant 2 confidential' }).data
      store.attachToMessage(t1Ctx, {
        conversationId: 'r1',
        parentMessageId: m1.messageId,
        attachmentId: 'shared-name',
        name: 't1.txt',
        mimeType: 'text/plain',
        data: 'T1_DATA'
      })
      store.attachToMessage(t2Ctx, {
        conversationId: 'r1',
        parentMessageId: m2.messageId,
        attachmentId: 'shared-name',
        name: 't2.txt',
        mimeType: 'text/plain',
        data: 'T2_DATA'
      })

      assert.deepEqual(
        store.getConversationSnapshot(t1Ctx, 'r1').messages.map((m) => m.text),
        ['Tenant 1 confidential']
      )
      assert.deepEqual(
        store.getConversationSnapshot(t2Ctx, 'r1').messages.map((m) => m.text),
        ['Tenant 2 confidential']
      )
      assert.equal(store.fetchAttachment(t1Ctx, 'r1', 'shared-name').data, 'T1_DATA')
      assert.equal(store.fetchAttachment(t2Ctx, 'r1', 'shared-name').data, 'T2_DATA')
    }
  },
  {
    suite: 'Security Gate (Adversarial Review Hardened)',
    name: 'immediately cuts off active push streams, blocks pending patches, and rejects reconnect on device revoke and room leave',
    run: () => {
      const store = new HubStore({ now: () => BASE_NOW })
      const phone = store.registerDevice({
        tenantId: 't1',
        accountId: 'a1',
        ownerId: 'user-alice',
        deviceName: 'Alice Phone',
        platform: 'ios',
        scopes: ['sync:read', 'sync:write']
      })
      const mac = store.registerDevice({
        tenantId: 't1',
        accountId: 'a1',
        ownerId: 'user-alice',
        deviceName: 'Alice Mac',
        platform: 'mac',
        scopes: ['sync:read', 'sync:write', 'device:manage']
      })
      const bobDev = store.registerDevice({
        tenantId: 't1',
        accountId: 'a2',
        ownerId: 'user-bob',
        deviceName: 'Bob Laptop',
        platform: 'mac',
        scopes: ['sync:read', 'sync:write']
      })

      const macCtx = { tenantId: 't1', accountId: 'a1', actorId: 'user-alice', deviceId: mac.device.deviceId }
      const phoneCtx = { tenantId: 't1', accountId: 'a1', actorId: 'user-alice', deviceId: phone.device.deviceId }
      const bobCtx = { tenantId: 't1', accountId: 'a2', actorId: 'user-bob', deviceId: bobDev.device.deviceId }

      const conv = store.createConversation(macCtx, {
        conversationId: 'live-room',
        kind: 'group',
        title: 'Live Cut-Off Room',
        participants: [
          { participantId: 'user-alice', kind: 'human', role: 'owner', displayName: 'Alice' },
          { participantId: 'user-bob', kind: 'human', role: 'member', displayName: 'Bob' }
        ]
      }).data

      const phoneStream = store.openStream(phoneCtx, conv.conversationId)
      const bobStream = store.openStream(bobCtx, conv.conversationId)

      const m1 = store.postMessage(macCtx, { conversationId: conv.conversationId, text: 'Before revoke' }).data
      assert.equal(phoneStream.delivered.length, 1)
      assert.equal(bobStream.delivered.length, 1)

      // 1. Revoke lost phone -> instant stream termination + zero subsequent patches + reconnect rejected
      store.revokeDevice('user-alice', phone.device.deviceId, mac.device.deviceId, 't1')
      assert.equal(phoneStream.closed, true)
      assert.equal(phoneStream.closeReason, 'DEVICE_REVOKED')

      store.editMessage(macCtx, {
        conversationId: conv.conversationId,
        messageId: m1.messageId,
        text: 'Patch after phone revoked',
        expectedVersion: 1
      })
      assert.equal(phoneStream.delivered.length, 1)
      assert.equal(bobStream.delivered.length, 2)
      assertHubError(() => store.openStream(phoneCtx, conv.conversationId), 'DEVICE_REVOKED', 401)
      assertHubError(() => store.pullConversationEvents(phoneCtx, conv.conversationId), 'DEVICE_REVOKED', 401)

      // 2. Remove Bob from room -> instant stream termination BEFORE token TTL expires!
      store.removeParticipant(macCtx, conv.conversationId, 'user-bob')
      assert.equal(bobStream.closed, true)
      assert.equal(bobStream.closeReason, 'MEMBERSHIP_REVOKED')

      store.postMessage(macCtx, { conversationId: conv.conversationId, text: 'Secret after Bob left' })
      assert.equal(bobStream.delivered.length, 2)
      assertHubError(() => store.openStream(bobCtx, conv.conversationId), 'FORBIDDEN', 403)
      assertHubError(() => store.pullConversationEvents(bobCtx, conv.conversationId), 'FORBIDDEN', 403)
    }
  },
  {
    suite: 'Security Gate (Adversarial Review Hardened)',
    name: 'blocks raw secrets and records strictly allowlisted structured audit fields with ZERO raw text',
    run: () => {
      const store = new HubStore({ now: () => BASE_NOW })
      const conv = makeBoardroomConversation(store)
      const ctx = { actorId: 'user-alice', deviceId: 'dev-alice' }

      const forbiddenTexts = [
        'Leaked key sk-synthetic1234567890abcdef',
        'Header Authorization: Bearer syntheticTokenValue123456',
        'Cookie SAPISID=syntheticCookieValue987654321',
        '-----BEGIN PRIVATE KEY-----\nSYNTHETIC\n-----END PRIVATE KEY-----',
        'Dump internal.dot.oauth.token now'
      ]
      for (const bad of forbiddenTexts) {
        assertHubError(() => store.postMessage(ctx, { conversationId: conv.conversationId, text: bad }), 'SECRET_REJECTED', 422)
      }
      assertHubError(
        () =>
          store.postMessage(ctx, {
            conversationId: conv.conversationId,
            text: 'Innocent text',
            metadata: { cookie: 'synthetic-session' }
          }),
        'SECRET_REJECTED',
        422
      )

      const audits = store.listAuditEntries({ actorId: 'user-alice' }).filter((a) => a.action === 'secret.blocked')
      assert.equal(audits.length, forbiddenTexts.length + 1)
      // Strictly allowlisted structured audit entries NEVER have a free-text `summary` field!
      const rawJson = JSON.stringify(audits)
      assert.equal(rawJson.includes('summary'), false)
      assert.equal(rawJson.includes('synthetic1234567890abcdef'), false)
      assert.ok(audits.every((a) => a.reasonCode === 'SECRET_REJECTED'))
    }
  },
  {
    suite: 'Security Gate (Adversarial Review Hardened)',
    name: 'enforces short-lived access expiry, refresh reuse auto-revocation, and AES-256-GCM at-rest tamper detection',
    run: async () => {
      await withTempDir((dir) => {
        let now = BASE_NOW
        const key1 = generateMasterKeyBase64Url()
        const key2 = generateMasterKeyBase64Url()
        const store = new HubStore({
          dirPath: dir,
          encryptionKeyBase64Url: key1,
          now: () => now,
          accessTtlMs: 30_000,
          refreshTtlMs: 300_000
        })

        const paired = store.registerDevice({ ownerId: 'user-alice', deviceName: 'iPhone', platform: 'ios' })
        assert.equal(store.authenticateDeviceToken(paired.accessToken, 'sync:read').deviceId, paired.device.deviceId)

        now += 31_000
        assertHubError(() => store.authenticateDeviceToken(paired.accessToken, 'sync:read'), 'TOKEN_EXPIRED', 401)

        const rotated = store.refreshDeviceSession(paired.refreshToken)
        assert.notEqual(rotated.accessToken, paired.accessToken)
        assert.equal(store.authenticateDeviceToken(rotated.accessToken, 'sync:read').deviceId, paired.device.deviceId)

        assertHubError(() => store.refreshDeviceSession(paired.refreshToken), 'REPLAY_DETECTED', 401)
        assertHubError(() => store.authenticateDeviceToken(rotated.accessToken, 'sync:read'), 'DEVICE_REVOKED', 401)

        // Wrong decryption key fails closed
        assert.throws(() => new HubStore({ dirPath: dir, encryptionKeyBase64Url: key2, now: () => now }))
        // Tampered AES-GCM ciphertext fails authentication tag check
        const secPath = join(dir, 'security-state.json')
        const parsed = JSON.parse(readFileSync(secPath, 'utf8')) as { format: string; cipher: string; payload: string }
        const rawBytes = Buffer.from(parsed.payload, 'base64')
        rawBytes[rawBytes.length - 1] = (rawBytes[rawBytes.length - 1]! ^ 0xff) & 0xff
        parsed.payload = rawBytes.toString('base64')
        writeFileSync(secPath, JSON.stringify(parsed))
        assert.throws(() => new HubStore({ dirPath: dir, encryptionKeyBase64Url: key1, now: () => now }))
      })
    }
  },
  {
    suite: 'Security Gate (Adversarial Review Hardened)',
    name: 'enforces strict TLS 1.3 for any non-loopback bind (rejects plaintext and TLS 1.2)',
    run: () => {
      const store = new HubStore({ now: () => BASE_NOW })
      assertHubError(
        () => new StandaloneHubServer({ store, bootstrapToken: 'boot-synthetic', host: '0.0.0.0', port: 0 }),
        'TLS_REQUIRED',
        500
      )
      assertHubError(
        () =>
          new StandaloneHubServer({
            store,
            bootstrapToken: 'boot-synthetic',
            host: '192.168.1.50',
            port: 0,
            tls: { key: 'k', cert: 'c', tlsVersion: '1.2' }
          }),
        'TLS_REQUIRED',
        500
      )
    }
  },

  // =========================================================================
  // 7. RHEA-622 Full 17-Case Security Acceptance Suite on Real HubStore
  // =========================================================================
  {
    suite: 'RHEA-622 Security Matrix (Real HubStore)',
    name: 'pairing binds peer, consumes ticket once under concurrency, and preserves original session',
    run: async () => {
      const env = createRhea622HubAdapter()
      assert.deepEqual(await env.request('tablet', RHEA622_PAIR), { status: 401 })
      const results = await Promise.all([
        env.request('phone', RHEA622_PAIR),
        env.request('phone', RHEA622_PAIR)
      ])
      assert.deepEqual(
        results.map((r) => r['status']).sort(),
        [201, 401]
      )
      assert.deepEqual(
        results.find((r) => r['status'] === 401),
        { status: 401 }
      )
      const winner = results.find((r) => r['status'] === 201)!
      assert.equal((await env.request('phone', { ...RHEA622_SYNC, token: String(winner['token']) }))['status'], 200)
    }
  },
  {
    suite: 'RHEA-622 Security Matrix (Real HubStore)',
    name: 'expired pairing ticket is rejected with 401',
    run: async () => {
      const env = createRhea622HubAdapter()
      env.advance(5)
      assert.deepEqual(await env.request('phone', RHEA622_PAIR), { status: 401 })
    }
  },
  ...rhea622NegativeFieldCases,
  ...rhea622ResumeCases,
  {
    suite: 'RHEA-622 Security Matrix (Real HubStore)',
    name: 'sync projects allowed fields only and resumes after visible event',
    run: async () => {
      const { send, env } = await connectRhea622()
      const last = { seq: 4, text: 'last' }
      assert.deepEqual(await send(), { status: 200, events: [{ seq: 1, text: 'first' }, last] })
      env.advance(9)
      assert.deepEqual(await send({ cursor: 1 }), { status: 200, events: [last] })
      assert.deepEqual(await send({ cursor: 4 }), { status: 200, events: [] })
      for (const cursor of [-1, 5, '1']) {
        assert.deepEqual(await send({ cursor }), { status: 400 })
      }
    }
  },
  {
    suite: 'RHEA-622 Security Matrix (Real HubStore)',
    name: 'attachment inherits parent audience and room',
    run: async () => {
      const { send } = await connectRhea622()
      for (const id of ['other', 'private', 'unknown']) {
        assert.deepEqual(await send({ op: 'file', id }), { status: 403 })
      }
      assert.deepEqual(await send({ op: 'file', id: 'public' }), { status: 200, data: 'sample' })
    }
  },
  {
    suite: 'RHEA-622 Security Matrix (Real HubStore)',
    name: 'agent and tool both required before dispatch',
    run: async () => {
      const { send, env } = await connectRhea622()
      for (const change of [{ agent: 'other' }, { tool: 'write' }]) {
        assert.deepEqual(await send({ ...RHEA622_TOOL, ...change }), { status: 403 })
      }
      assert.deepEqual(env.calls, [])
      assert.deepEqual(await send(RHEA622_TOOL), { status: 200, count: 2 })
      assert.deepEqual(env.calls, [{ agent: 'reader', tool: 'count' }])
    }
  },
  {
    suite: 'RHEA-622 Security Matrix (Real HubStore)',
    name: 'audit allowlist covers success, denial, and untrusted action names without secret leaks',
    run: async () => {
      const { env, send } = await connectRhea622()
      await send({ cookie: 'COOKIE', body: 'PRIVATE' })
      await send({ op: 'KEY\nPRIVATE', actor: 'forged' })
      assert.deepEqual(env.audit, [
        { at: 0, action: 'pair', status: 201, subject: 'anonymous' },
        { at: 0, action: 'sync', status: 200, subject: 'alice' },
        { at: 0, action: 'unknown', status: 403, subject: 'alice' }
      ])
    }
  },

  // =========================================================================
  // 8. Standalone HTTP Server E2E (Pre-Auth Rate Limit, Opaque 401, No URL Token)
  // =========================================================================
  {
    suite: 'Standalone HTTP Hub Prototype',
    name: 'forbids URL ?token=, returns uniform anti-enumeration 401s, enforces pre-auth rate limit and opaque cursor sync',
    run: async () => {
      const now = BASE_NOW
      const store = new HubStore({ now: () => now })
      const server = new StandaloneHubServer({
        store,
        bootstrapToken: 'boot-secret-synthetic',
        host: '127.0.0.1',
        port: 0,
        now: () => now,
        preAuthRateLimit: { maxRequests: 25, windowMs: 60_000 },
        rateLimit: { maxRequests: 15, windowMs: 60_000 }
      })
      const { baseUrl } = await server.start()
      let nonceSeq = 0
      const replayHeaders = () => ({
        'X-Hub-Timestamp': String(now),
        'X-Hub-Nonce': `nonce_http_${++nonceSeq}`
      })

      try {
        // 1. URL query token forbidden everywhere
        const urlTokenRes = await fetch(`${baseUrl}/api/hub/v1/events?token=forged_leak`)
        assert.equal(urlTokenRes.status, 401)
        assert.equal(((await urlTokenRes.json()) as { code: string }).code, 'URL_TOKEN_FORBIDDEN')

        // 2. Pairing challenge + replay blocked with uniform opaque 401 (anti-enumeration)
        const pairHeaders = replayHeaders()
        const chRes = await fetch(`${baseUrl}/api/hub/v1/pairing/challenges`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer boot-secret-synthetic',
            ...pairHeaders
          },
          body: JSON.stringify({
            tenantId: 't1',
            accountId: 'a1',
            ownerId: 'user-alice',
            allowedScopes: ['sync:read', 'sync:write', 'device:manage', 'attachment:read']
          })
        })
        assert.equal(chRes.status, 201)
        const chJson = (await chRes.json()) as { challenge: { pairingToken: string } }

        const replayRes = await fetch(`${baseUrl}/api/hub/v1/pairing/challenges`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer boot-secret-synthetic',
            ...pairHeaders
          },
          body: JSON.stringify({ ownerId: 'user-alice' })
        })
        assert.equal(replayRes.status, 401)
        assert.deepEqual(await replayRes.json(), {
          ok: false,
          code: 'UNAUTHORIZED',
          message: 'Authentication failed'
        })

        const pairedRes = await fetch(`${baseUrl}/api/hub/v1/pairing/complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...replayHeaders() },
          body: JSON.stringify({
            pairingToken: chJson.challenge.pairingToken,
            deviceName: 'Alice MacBook',
            platform: 'mac'
          })
        })
        assert.equal(pairedRes.status, 201)
        const macCreds = (await pairedRes.json()) as {
          device: { deviceId: string }
          accessToken: string
        }

        // 3. Create conversation & idempotent message write
        const convRes = await fetch(`${baseUrl}/api/hub/v1/conversations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${macCreds.accessToken}`,
            'Idempotency-Key': 'http-conv-1',
            ...replayHeaders()
          },
          body: JSON.stringify({
            kind: 'dm',
            title: 'Alice <> Dot',
            participants: [
              { participantId: 'user-alice', kind: 'human', role: 'owner', displayName: 'Alice' },
              { participantId: 'bot-dot', kind: 'bot', role: 'bot', displayName: 'Dot', platformId: 'dot' }
            ]
          })
        })
        assert.equal(convRes.status, 201)
        const convId = ((await convRes.json()) as { data: { conversationId: string } }).data.conversationId

        const msg1 = await fetch(`${baseUrl}/api/hub/v1/conversations/${convId}/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${macCreds.accessToken}`,
            'Idempotency-Key': 'http-msg-1',
            ...replayHeaders()
          },
          body: JSON.stringify({ text: 'Hello Dot over standalone Hub' })
        })
        assert.equal(msg1.status, 201)
        const msg1Id = ((await msg1.json()) as { data: { messageId: string } }).data.messageId

        const msg1Retry = await fetch(`${baseUrl}/api/hub/v1/conversations/${convId}/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${macCreds.accessToken}`,
            'Idempotency-Key': 'http-msg-1',
            ...replayHeaders()
          },
          body: JSON.stringify({ text: 'Hello Dot over standalone Hub' })
        })
        assert.equal(msg1Retry.status, 200)
        const retryBody = (await msg1Retry.json()) as { deduplicated: boolean; data: { messageId: string } }
        assert.equal(retryBody.deduplicated, true)
        assert.equal(retryBody.data.messageId, msg1Id)

        // 4. Incremental pull returns principal-bound opaqueCursor
        const pullRes = await fetch(`${baseUrl}/api/hub/v1/conversations/${convId}/events`, {
          headers: { Authorization: `Bearer ${macCreds.accessToken}` }
        })
        assert.equal(pullRes.status, 200)
        const pullJson = (await pullRes.json()) as { opaqueCursor: string; events: Array<{ type: string }> }
        assert.ok(pullJson.opaqueCursor.startsWith('cur_'))
        assert.deepEqual(
          pullJson.events.map((e) => e.type),
          ['conversation.created', 'message.created']
        )

        // 5. Revoke device -> uniform opaque 401 (anti-enumeration; matches invalid token byte-for-byte!)
        const revRes = await fetch(`${baseUrl}/api/hub/v1/devices/${macCreds.device.deviceId}/revoke`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${macCreds.accessToken}`, ...replayHeaders() }
        })
        assert.equal(revRes.status, 200)

        const afterRevoke = await fetch(`${baseUrl}/api/hub/v1/conversations/${convId}/events`, {
          headers: { Authorization: `Bearer ${macCreds.accessToken}` }
        })
        const invalidTok = await fetch(`${baseUrl}/api/hub/v1/conversations/${convId}/events`, {
          headers: { Authorization: 'Bearer unknown_synthetic_token' }
        })
        assert.equal(afterRevoke.status, 401)
        assert.equal(invalidTok.status, 401)
        assert.deepEqual(await afterRevoke.json(), await invalidTok.json())

        // 6. Unauthenticated flood triggers PRE-AUTH rate limiter (429 RATE_LIMITED) before auth!
        let got429 = false
        for (let i = 0; i < 30; i++) {
          const r = await fetch(`${baseUrl}/api/hub/v1/events`, {
            headers: { Authorization: 'Bearer flood_unauth' }
          })
          if (r.status === 429) {
            assert.equal(((await r.json()) as { code: string }).code, 'RATE_LIMITED')
            got429 = true
            break
          }
        }
        assert.equal(got429, true)
      } finally {
        await server.stop()
      }
    }
  },

  // =========================================================================
  // 9. Read-Only Legacy Migration Dry-Run
  // =========================================================================
  {
    suite: 'Legacy Migration Dry-Run',
    name: 'imports synthetic DM + CollabRoom snapshots idempotently, translates fragile array cursors, and redacts leaked secrets',
    run: () => {
      const store = new HubStore({ now: () => BASE_NOW })
      const fixture = {
        ownerId: 'user-alice',
        migrationDeviceId: 'dev-migrator',
        dmBots: [
          {
            botId: 'bot-dot',
            name: 'Dot',
            platformId: 'dot',
            accountId: 'acc-dot-1',
            messages: [
              { id: 'm1', role: 'user' as const, text: 'Plan weekend sprint', createdAt: BASE_NOW },
              {
                id: 'm2',
                role: 'bot' as const,
                text: 'Do not paste sk-syntheticLegacySecret123456 in chat',
                createdAt: BASE_NOW + 1000,
                replyToId: 'm1'
              }
            ]
          }
        ],
        rooms: [
          {
            id: 'room-1',
            title: 'Boardroom Alpha',
            members: [
              { botId: 'bot-grok', name: 'Grok', platform: 'grok', accountId: 'acc-grok', cursor: 2 },
              { botId: 'bot-muse', name: 'Muse', platform: 'meta-muse', accountId: 'acc-muse', cursor: 1 }
            ],
            messages: [
              { id: 'rm1', author: 'Alice', text: 'Compare Option A vs B' },
              { id: 'rm2', author: 'Grok', authorBotId: 'bot-grok', text: 'Option A is simpler' },
              { id: 'rm3', author: 'Muse', authorBotId: 'bot-muse', text: 'Option B scales better' }
            ]
          }
        ]
      }

      const firstRun = importLegacySnapshotDryRun(store, fixture)
      assert.equal(firstRun.importedConversations, 2)
      assert.equal(firstRun.importedMessages, 5)
      assert.equal(firstRun.skippedDuplicateMessages, 0)
      assert.equal(firstRun.redactedSecretCount, 1)

      const dmSnap = store.getConversationSnapshot({ actorId: 'user-alice', deviceId: 'dev-migrator' }, 'legacy_dm_bot-dot')
      assert.equal(dmSnap.messages.length, 2)
      assert.equal(dmSnap.messages[1]!.replyToMessageId, dmSnap.messages[0]!.messageId)
      assert.ok(dmSnap.messages[1]!.text.includes('[REDACTED:openai-style-key]'))

      const grokCursor = firstRun.cursorTranslations.find((c) => c.participantId === 'bot-grok')
      const museCursor = firstRun.cursorTranslations.find((c) => c.participantId === 'bot-muse')
      assert.equal(grokCursor?.translatedSeq, 3)
      assert.equal(museCursor?.translatedSeq, 2)

      const secondRun = importLegacySnapshotDryRun(store, fixture)
      assert.equal(secondRun.importedConversations, 0)
      assert.equal(secondRun.reusedConversations, 2)
      assert.equal(secondRun.importedMessages, 0)
      assert.equal(secondRun.skippedDuplicateMessages, 5)
    }
  }
]
