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
  // 2. Incremental Cursor Sync, Bound Opaque Cursors & Encrypted Restart
  // =========================================================================
  {
    suite: 'Incremental Sync & Reconnect',
    name: 'delivers paged incremental events via bound opaque cursors across offline reconnect and encrypted restart',
    run: async () => {
      await withTempDir((dir) => {
        const filePath = join(dir, 'hub-state.enc.json')
        const masterKey = generateMasterKeyBase64Url()
        let now = BASE_NOW

        const store1 = new HubStore({ filePath, encryptionKeyBase64Url: masterKey, now: () => now })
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

        if (process.platform !== 'win32') {
          assert.equal(statSync(filePath).mode & 0o777, 0o600)
        }
        const rawOnDisk = readFileSync(filePath, 'utf8')
        assert.ok(rawOnDisk.includes('botark-hub-enc-v1'))
        assert.equal(rawOnDisk.includes('Synthetic turn 1'), false)

        const store2 = new HubStore({ filePath, encryptionKeyBase64Url: masterKey, now: () => now })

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

        // Monotonic cursor ACK cannot regress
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
      // 3 restricted messages visible only to Alice & Grok
      for (let i = 1; i <= 3; i++) {
        store.postMessage(aliceCtx, {
          conversationId: conv.conversationId,
          text: `Hidden secret discussion #${i}`,
          visibility: { mode: 'restricted', allowedParticipantIds: ['bot-grok'] }
        })
      }
      store.postMessage(aliceCtx, { conversationId: conv.conversationId, text: 'Public 2' })

      // Muse sees strictly contiguous visibleSeq (1, 2, 3) with ZERO gap revealing 3 hidden events!
      const musePull = store.pullConversationEvents(museCtx, conv.conversationId)
      assert.deepEqual(
        musePull.events.map((e) => e.visibleSeq),
        [1, 2, 3]
      )
      const msgTexts = musePull.events
        .filter((e) => e.type === 'message.created')
        .map((e) => e.payload['text'])
      assert.deepEqual(msgTexts, ['Public 1', 'Public 2'])

      // Replaying Alice's cursor as Muse -> 403 INVALID_CURSOR
      const alicePull = store.pullConversationEvents(aliceCtx, conv.conversationId)
      assertHubError(
        () => store.pullConversationEvents(museCtx, conv.conversationId, { afterCursor: alicePull.opaqueCursor }),
        'INVALID_CURSOR',
        403
      )
      // Tampering a single character in cursor -> 403 INVALID_CURSOR
      const tampered = `${musePull.opaqueCursor.slice(0, -1)}${musePull.opaqueCursor.endsWith('A') ? 'B' : 'A'}`
      assertHubError(
        () => store.pullConversationEvents(museCtx, conv.conversationId, { afterCursor: tampered }),
        'INVALID_CURSOR',
        403
      )
    }
  },

  // =========================================================================
  // 3. RHEA-615 Contract Alignment (HubEventStoreContract, Previews, Offline CAS)
  // =========================================================================
  {
    suite: 'RHEA-615 Contract Alignment',
    name: 'implements HubEventStoreContract, authorize-before-project previews, and deterministic OfflineMessageMutation',
    run: async () => {
      const store = new HubStore({ now: () => BASE_NOW })
      const conv = makeBoardroomConversation(store)
      const aliceCtx = { actorId: 'user-alice', deviceId: 'dev-mac' }
      const museCtx = { actorId: 'bot-muse', deviceId: 'dev-hub' }

      const m1 = store.postMessage(aliceCtx, { conversationId: conv.conversationId, text: 'Public kickoff' }).data
      store.postMessage(aliceCtx, {
        conversationId: conv.conversationId,
        text: 'Restricted note only for Grok',
        visibility: { mode: 'restricted', allowedParticipantIds: ['bot-grok'] }
      })

      // Preview projects strictly authorized messages (Muse sees 'Public kickoff', NOT restricted text!)
      const museAdapter = store.createEventStoreContractAdapter(museCtx)
      const musePreviews = await museAdapter.listConversationPreviews()
      assert.equal(musePreviews.length, 1)
      assert.equal(musePreviews[0]!.lastMessagePreview, 'Public kickoff')
      assert.equal(musePreviews[0]!.unreadCount, 1)

      const aliceAdapter = store.createEventStoreContractAdapter(aliceCtx)
      const aliceSync = await aliceAdapter.readEventsSince({ conversationIds: [conv.conversationId] })
      assert.equal(aliceSync.events.length, 3)
      assert.equal(aliceSync.watermarks.length, 1)

      // OfflineMessageMutation: applied -> deduplicated -> conflict_version_mismatch -> retract -> rejected_tombstoned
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
  // 4. Idempotency, Edit/Delete & Cross-Device Conflict
  // =========================================================================
  {
    suite: 'Idempotency & Conflicts',
    name: 'deduplicates identical retries across Hub restart and rejects conflicting payload reuse (409)',
    run: async () => {
      await withTempDir((dir) => {
        const filePath = join(dir, 'idem.json')
        const store1 = new HubStore({ filePath, now: () => BASE_NOW })
        const conv = makeBoardroomConversation(store1)
        const ctx = { actorId: 'user-alice', deviceId: 'dev-mac' }

        const first = store1.postMessage(ctx, {
          conversationId: conv.conversationId,
          text: 'Approve release checklist',
          idempotencyKey: 'op-42'
        })
        assert.equal(first.deduplicated, false)

        const store2 = new HubStore({ filePath, now: () => BASE_NOW + 5000 })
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
  {
    suite: 'Idempotency & Conflicts',
    name: 'enforces optimistic concurrency on cross-device edits, delete-wins on late edits, and scrubs deleted content while keeping audit',
    run: () => {
      let now = BASE_NOW
      const store = new HubStore({ now: () => now })
      const conv = makeBoardroomConversation(store)
      const macCtx = { actorId: 'user-alice', deviceId: 'dev-mac' }
      const iosCtx = { actorId: 'user-alice', deviceId: 'dev-ios' }

      const posted = store.postMessage(macCtx, {
        conversationId: conv.conversationId,
        text: 'Draft v1',
        idempotencyKey: 'post-v1'
      }).data

      now += 1000
      const editMac = store.editMessage(macCtx, {
        conversationId: conv.conversationId,
        messageId: posted.messageId,
        text: 'Draft v2 from Mac',
        expectedVersion: 1,
        idempotencyKey: 'edit-mac-1'
      })
      assert.equal(editMac.data.version, 2)

      const conflict = assertHubError(
        () =>
          store.editMessage(iosCtx, {
            conversationId: conv.conversationId,
            messageId: posted.messageId,
            text: 'Draft v2 from iOS',
            expectedVersion: 1,
            idempotencyKey: 'edit-ios-stale'
          }),
        'VERSION_CONFLICT',
        409
      )
      assert.equal(conflict.details?.['currentVersion'], 2)

      now += 1000
      const deleted = store.deleteMessage(macCtx, {
        conversationId: conv.conversationId,
        messageId: posted.messageId,
        reason: 'user-retracted',
        idempotencyKey: 'del-1'
      })
      assert.equal(deleted.data.status, 'deleted')
      assert.equal(deleted.data.text, '')
      assert.ok(deleted.data.revisions.every((r) => r.text === ''))
      assert.equal(deleted.data.audit.createdEventId, posted.audit.createdEventId)
      assert.equal(deleted.data.audit.deletedAuditReason, 'user-retracted')

      assertHubError(
        () =>
          store.editMessage(iosCtx, {
            conversationId: conv.conversationId,
            messageId: posted.messageId,
            text: 'Late edit trying to resurrect deleted message',
            expectedVersion: 2
          }),
        'DELETED_CONFLICT',
        409
      )
    }
  },

  // =========================================================================
  // 5. Security Release-Blocker Gates (Overview rev 6 + RHEA-622)
  // =========================================================================
  {
    suite: 'Security Gate (Overview rev 6 + RHEA-622)',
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
      assert.equal(store.listConversationPreviews(t1Ctx)[0]!.title, 'Tenant 1 Room')
      assert.equal(store.listConversationPreviews(t2Ctx)[0]!.title, 'Tenant 2 Room')
    }
  },
  {
    suite: 'Security Gate (Overview rev 6 + RHEA-622)',
    name: 'verifies HMAC-SHA256 SignedSyncEnvelope, monotonic clientSeq, and action-scoped read/write permissions',
    run: () => {
      const store = new HubStore({ now: () => BASE_NOW })
      const readOnlyDev = store.registerDevice({
        tenantId: 't1',
        accountId: 'a1',
        ownerId: 'user-alice',
        deviceName: 'Read-Only Viewer',
        platform: 'web',
        boundPeerId: 'peer-web',
        scopes: ['sync:read']
      })
      const ctx = { tenantId: 't1', accountId: 'a1', actorId: 'user-alice', deviceId: 'dev-admin' }
      store.createConversation(ctx, {
        conversationId: 'r1',
        kind: 'group',
        title: 'Signed Room',
        participants: [{ participantId: 'user-alice', kind: 'human', role: 'owner', displayName: 'Alice' }]
      })

      // 1. Valid signed read envelope passes
      const env1 = signSyncEnvelope(
        {
          envelopeId: 'env-1',
          tenantId: 't1',
          accountId: 'a1',
          deviceId: readOnlyDev.device.deviceId,
          sessionId: readOnlyDev.device.sessionId,
          nonce: 'nonce_hmac_0001',
          clientSeq: 1,
          sentAtMs: BASE_NOW,
          resourceType: 'room',
          resourceId: 'r1',
          action: 'sync',
          payloadHash: 'abc123'
        },
        readOnlyDev.signingKeyBase64Url
      )
      assert.equal(store.verifySignedEnvelope(env1, 'peer-web').deviceId, readOnlyDev.device.deviceId)

      // 2. Tampered signature fails with 401 SIGNATURE_INVALID
      assertHubError(
        () =>
          store.verifySignedEnvelope(
            { ...env1, nonce: 'nonce_hmac_0002', clientSeq: 2, payloadHash: 'tampered' },
            'peer-web'
          ),
        'SIGNATURE_INVALID',
        401
      )

      // 3. Replayed / regressed clientSeq fails with 401 REPLAY_DETECTED
      const regressed = signSyncEnvelope(
        {
          ...env1,
          envelopeId: 'env-2',
          nonce: 'nonce_hmac_0003',
          clientSeq: 1
        },
        readOnlyDev.signingKeyBase64Url
      )
      assertHubError(() => store.verifySignedEnvelope(regressed, 'peer-web'), 'REPLAY_DETECTED', 401)

      // 4. Write action on read-only device fails with 403 FORBIDDEN
      const writeAttempt = signSyncEnvelope(
        {
          ...env1,
          envelopeId: 'env-3',
          nonce: 'nonce_hmac_0004',
          clientSeq: 2,
          action: 'write'
        },
        readOnlyDev.signingKeyBase64Url
      )
      assertHubError(() => store.verifySignedEnvelope(writeAttempt, 'peer-web'), 'FORBIDDEN', 403)
    }
  },
  {
    suite: 'Security Gate (Overview rev 6 + RHEA-622)',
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

      // 1. Revoke lost phone -> stream terminates immediately; subsequent patch NEVER reaches phone!
      store.revokeDevice('user-alice', phone.device.deviceId, mac.device.deviceId, 't1')
      assert.equal(phoneStream.closed, true)
      assert.equal(phoneStream.closeReason, 'DEVICE_REVOKED')

      store.editMessage(macCtx, {
        conversationId: conv.conversationId,
        messageId: m1.messageId,
        text: 'Patch after phone revoked',
        expectedVersion: 1
      })
      assert.equal(phoneStream.delivered.length, 1) // Zero patches after revoke!
      assert.equal(bobStream.delivered.length, 2) // Bob still active, received patch
      assertHubError(() => store.openStream(phoneCtx, conv.conversationId), 'DEVICE_REVOKED', 401)
      assertHubError(() => store.pullConversationEvents(phoneCtx, conv.conversationId), 'DEVICE_REVOKED', 401)

      // 2. Remove Bob from room -> Bob's active stream terminates immediately; subsequent patch NEVER reaches Bob!
      store.removeParticipant(macCtx, conv.conversationId, 'user-bob')
      assert.equal(bobStream.closed, true)
      assert.equal(bobStream.closeReason, 'MEMBERSHIP_REVOKED')

      store.postMessage(macCtx, { conversationId: conv.conversationId, text: 'Secret after Bob left' })
      assert.equal(bobStream.delivered.length, 2) // Zero events after leave!
      assertHubError(() => store.openStream(bobCtx, conv.conversationId), 'FORBIDDEN', 403)
      assertHubError(() => store.pullConversationEvents(bobCtx, conv.conversationId), 'FORBIDDEN', 403)
    }
  },
  {
    suite: 'Security Gate (Overview rev 6 + RHEA-622)',
    name: 'blocks raw API keys, cookies, Bearer tokens, PEM keys, and internal vault keys from entering Hub log',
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
      assert.ok(audits.every((a) => !a.summary.includes('synthetic1234567890abcdef')))
    }
  },
  {
    suite: 'Security Gate (Overview rev 6 + RHEA-622)',
    name: 'enforces short-lived access expiry, refresh rotation replay-revocation, and AES-256-GCM at-rest tamper detection',
    run: async () => {
      await withTempDir((dir) => {
        let now = BASE_NOW
        const filePath = join(dir, 'vault-enc.json')
        const key1 = generateMasterKeyBase64Url()
        const key2 = generateMasterKeyBase64Url()
        const store = new HubStore({
          filePath,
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

        // Refresh reuse triggers immediate full device revocation!
        assertHubError(() => store.refreshDeviceSession(paired.refreshToken), 'REPLAY_DETECTED', 401)
        assertHubError(() => store.authenticateDeviceToken(rotated.accessToken, 'sync:read'), 'DEVICE_REVOKED', 401)

        // Wrong decryption key fails closed
        assert.throws(() => new HubStore({ filePath, encryptionKeyBase64Url: key2, now: () => now }))
        // Tampered AES-GCM ciphertext fails authentication tag check
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { format: string; cipher: string; payload: string }
        const rawBytes = Buffer.from(parsed.payload, 'base64')
        rawBytes[rawBytes.length - 1] = (rawBytes[rawBytes.length - 1]! ^ 0xff) & 0xff
        parsed.payload = rawBytes.toString('base64')
        writeFileSync(filePath, JSON.stringify(parsed))
        assert.throws(() => new HubStore({ filePath, encryptionKeyBase64Url: key1, now: () => now }))
      })
    }
  },
  {
    suite: 'Security Gate (Overview rev 6 + RHEA-622)',
    name: 'refuses binding to non-loopback host without TLS (fail-closed, no public exposure before security)',
    run: () => {
      const store = new HubStore({ now: () => BASE_NOW })
      assertHubError(
        () => new StandaloneHubServer({ store, bootstrapToken: 'boot-synthetic', host: '0.0.0.0', port: 0 }),
        'TLS_REQUIRED',
        500
      )
      assertHubError(
        () => new StandaloneHubServer({ store, bootstrapToken: 'boot-synthetic', host: '192.168.1.50', port: 0 }),
        'TLS_REQUIRED',
        500
      )
    }
  },

  // =========================================================================
  // 6. RHEA-622 Full 17-Case Security Acceptance Suite on Real HubStore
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
  // 7. Standalone HTTP Server E2E (No URL Token, Anti-Replay, Rate Limit, Sync)
  // =========================================================================
  {
    suite: 'Standalone HTTP Hub Prototype',
    name: 'forbids URL ?token=, enforces anti-replay & rate limits, serves opaque cursor sync and device revocation over HTTP',
    run: async () => {
      const now = BASE_NOW
      const store = new HubStore({ now: () => now })
      const server = new StandaloneHubServer({
        store,
        bootstrapToken: 'boot-secret-synthetic',
        host: '127.0.0.1',
        port: 0,
        now: () => now,
        rateLimit: { maxRequests: 15, windowMs: 60_000 }
      })
      const { baseUrl } = await server.start()
      let nonceSeq = 0
      const replayHeaders = () => ({
        'X-Hub-Timestamp': String(now),
        'X-Hub-Nonce': `nonce_http_${++nonceSeq}`
      })

      try {
        // 1. URL query token forbidden everywhere (RFC 6750 §2.3)
        const urlTokenRes = await fetch(`${baseUrl}/api/hub/v1/events?token=forged_leak`)
        assert.equal(urlTokenRes.status, 401)
        assert.equal(((await urlTokenRes.json()) as { code: string }).code, 'URL_TOKEN_FORBIDDEN')

        // 2. Pairing challenge + replay blocked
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
        assert.equal(((await replayRes.json()) as { code: string }).code, 'REPLAY_DETECTED')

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

        // 4. Incremental pull returns principal-bound opaqueCursor + previews endpoint works
        const pullRes = await fetch(`${baseUrl}/api/hub/v1/conversations/${convId}/events`, {
          headers: { Authorization: `Bearer ${macCreds.accessToken}` }
        })
        assert.equal(pullRes.status, 200)
        const pullJson = (await pullRes.json()) as {
          opaqueCursor: string
          events: Array<{ type: string; visibleSeq: number }>
        }
        assert.ok(pullJson.opaqueCursor.startsWith('cur_'))
        assert.deepEqual(
          pullJson.events.map((e) => e.type),
          ['conversation.created', 'message.created']
        )

        const previewsRes = await fetch(`${baseUrl}/api/hub/v1/conversations/previews`, {
          headers: { Authorization: `Bearer ${macCreds.accessToken}` }
        })
        assert.equal(previewsRes.status, 200)
        const previewsJson = (await previewsRes.json()) as { previews: Array<{ conversationId: string }> }
        assert.equal(previewsJson.previews[0]?.conversationId, convId)

        // 5. Revoke device -> immediate 401 DEVICE_REVOKED
        const revRes = await fetch(`${baseUrl}/api/hub/v1/devices/${macCreds.device.deviceId}/revoke`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${macCreds.accessToken}`, ...replayHeaders() }
        })
        assert.equal(revRes.status, 200)

        const afterRevoke = await fetch(`${baseUrl}/api/hub/v1/conversations/${convId}/events`, {
          headers: { Authorization: `Bearer ${macCreds.accessToken}` }
        })
        assert.equal(afterRevoke.status, 401)
        assert.equal(((await afterRevoke.json()) as { code: string }).code, 'DEVICE_REVOKED')

        // 6. Rate limiter triggers 429 RATE_LIMITED
        const burstDev = store.registerDevice({ ownerId: 'user-alice', deviceName: 'Burst Tester', platform: 'cli' })
        let got429 = false
        for (let i = 0; i < 20; i++) {
          const r = await fetch(`${baseUrl}/api/hub/v1/events`, {
            headers: { Authorization: `Bearer ${burstDev.accessToken}` }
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
  // 8. Read-Only Legacy Migration Dry-Run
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
