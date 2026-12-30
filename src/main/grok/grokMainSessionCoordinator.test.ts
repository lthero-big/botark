import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GrokMainEvent } from '@shared/ipc'
import type { GrokConnectClient } from './connectClient'
import {
  GrokMainSessionCoordinator,
  inspectGrokSendRefusal,
  inspectGrokSendStatus
} from './grokMainSessionCoordinator'
import type { ParsedGrokTranscriptEntry } from './grokTranscriptDecoder'
import { ensureGrokAccountWatch, stopGrokAccountWatch } from './grokWatchManager'

const tempDirs: string[] = []
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botark-grok-coord-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeEntry(overrides: Partial<ParsedGrokTranscriptEntry> = {}): ParsedGrokTranscriptEntry {
  return {
    entryId: 'entry_1',
    seq: '10',
    updatedSeq: '10',
    role: 'assistant',
    kind: 'assistant',
    text: 'hello',
    createdAtMs: 1700_000_000_000,
    hasTimestamp: true,
    isStreaming: false,
    ...overrides
  }
}

describe('GrokMainSessionCoordinator (RHEA-919 P1-11, P1-12, P1-13)', () => {
  it('P1-11: serializes concurrent local & relay sends, times out with busy, and releases on renderer refresh / credential change / TTL', async () => {
    let clock = 1000
    const coord = new GrokMainSessionCoordinator({ now: () => clock })

    // 1. Local renderer acquires lock
    const first = await coord.acquireTurnMutex('acc-1', 'agent-1', {
      owner: 'local',
      ownerId: 'renderer:7',
      messageId: 'msg-local-1',
      ttlMs: 10_000,
      waitTimeoutMs: 500
    })
    expect(first.ok).toBe(true)

    // 2. Concurrent relay send waits and succeeds strictly AFTER renderer releases (serialized!)
    const order: string[] = []
    const relayWaiter = coord
      .acquireTurnMutex('acc-1', 'agent-1', {
        owner: 'relay',
        ownerId: 'njl_1',
        messageId: 'tNu_1',
        ttlMs: 10_000,
        waitTimeoutMs: 5_000
      })
      .then((res) => {
        order.push(res.ok ? 'relay-acquired' : `relay-${res.reason}`)
        return res
      })

    // Simulate renderer refresh (`did-navigate` / `destroyed`) -> releases lock immediately!
    order.push('renderer-refreshed')
    expect(coord.releaseByOwner('renderer:7')).toBe(1)

    const relayLock = await relayWaiter
    expect(relayLock.ok).toBe(true)
    expect(order).toEqual(['renderer-refreshed', 'relay-acquired'])

    // 3. Another caller waiting past waitTimeoutMs gets `busy`
    const busyRes = await coord.acquireTurnMutex('acc-1', 'agent-1', {
      owner: 'local',
      ownerId: 'renderer:8',
      messageId: 'msg-local-2',
      waitTimeoutMs: 25
    })
    expect(busyRes).toEqual({ ok: false, reason: 'busy' })

    // 4. P2-1 / Gap 2: Credential rotation (`releaseByAccount`) with an ACTIVE waiter queued
    // MUST abort the waiter FIRST before releasing the lock so the waiter NEVER steals the lock!
    const queuedDuringRotate = coord.acquireTurnMutex('acc-1', 'agent-1', {
      owner: 'relay',
      ownerId: 'njl_waiter_during_rotate',
      messageId: 'tNu_waiter_rotate',
      waitTimeoutMs: 5_000
    })
    expect(coord.releaseByAccount('acc-1')).toBe(1)
    expect(await queuedDuringRotate).toEqual({ ok: false, reason: 'aborted' })
    expect(coord.hasActiveTurnMutex('acc-1', 'agent-1')).toBe(false)

    // Also verify `releaseAll()` aborts waiters FIRST before releasing locks
    const lockForAll = await coord.acquireTurnMutex('acc-2', 'agent-2', {
      owner: 'local',
      ownerId: 'renderer:all',
      messageId: 'm_all',
      ttlMs: 10_000
    })
    expect(lockForAll.ok).toBe(true)
    const waiterForAll = coord.acquireTurnMutex('acc-2', 'agent-2', {
      owner: 'relay',
      ownerId: 'njl_all_waiter',
      messageId: 'tNu_all_waiter',
      waitTimeoutMs: 5_000
    })
    coord.releaseAll()
    expect(await waiterForAll).toEqual({ ok: false, reason: 'aborted' })
    expect(coord.hasActiveTurnMutex('acc-2', 'agent-2')).toBe(false)

    // 5. TTL expiry self-heals stale lock
    const stale = await coord.acquireTurnMutex('acc-1', 'agent-1', {
      owner: 'local',
      ownerId: 'renderer:9',
      messageId: 'msg-stale',
      ttlMs: 1_000,
      waitTimeoutMs: 100
    })
    expect(stale.ok).toBe(true)
    clock += 1_500
    const afterTtl = await coord.acquireTurnMutex('acc-1', 'agent-1', {
      owner: 'relay',
      ownerId: 'njl_2',
      messageId: 'tNu_2',
      waitTimeoutMs: 0
    })
    expect(afterTtl.ok).toBe(true)
    if (afterTtl.ok) afterTtl.lease.release()
  })

  it('P1-11: local watchUntilReply adopts and releases its paired sendUserMessage lock', async () => {
    const coord = new GrokMainSessionCoordinator()
    const sendLock = await coord.acquireTurnMutex('acc-1', 'agent-1', {
      owner: 'local',
      ownerId: 'renderer:12',
      messageId: 'local-m-99',
      ttlMs: 60_000
    })
    expect(sendLock.ok).toBe(true)

    const adopted = coord.adoptLocalTurnMutex('acc-1', 'agent-1', 'renderer:12', 'local-m-99', 90_000)
    expect(adopted).toBeDefined()
    expect(coord.hasActiveTurnMutex('acc-1', 'agent-1')).toBe(true)

    adopted?.release()
    expect(coord.hasActiveTurnMutex('acc-1', 'agent-1')).toBe(false)
  })

  it('P1-13: suppresses ONLY exact Hub-relay echo/requestId entries, keeps official App replies visible, and restores on timeout/cancel', () => {
    let clock = 5000
    const coord = new GrokMainSessionCoordinator({ now: () => clock })
    const restored: string[] = []
    coord.onRestoreSuppressedEmission((em) => restored.push(em.parsed.text))

    coord.registerRelayTurn({
      localAccountId: 'acc-1',
      agentId: 'agent-1',
      grokMessageId: 'tNu_relay_1'
    })

    // Watch observes the user echo for our relay turn and binds exact echoEntryId + requestId
    coord.observeWatchUserEntry(
      'acc-1',
      'agent-1',
      makeEntry({
        entryId: 'user_echo_1',
        role: 'user',
        clientNonce: 'tNu_relay_1',
        requestId: 'req_relay_1'
      })
    )

    // 1. Official App initiates a separate turn with a different requestId -> MUST NOT be suppressed!
    const officialAppReply = makeEntry({
      entryId: 'asst_official_1',
      requestId: 'req_official_app_999',
      text: 'Reply from official Grok App'
    })
    expect(coord.shouldSuppressWatchAssistantEntry('acc-1', 'agent-1', officialAppReply)).toBe(false)

    // 2. Hub-relay reply with matching requestId -> suppressed & buffered while active
    const relayReply = makeEntry({
      entryId: 'asst_relay_1',
      requestId: 'req_relay_1',
      text: 'Reply for Hub relay'
    })
    expect(
      coord.shouldSuppressWatchAssistantEntry('acc-1', 'agent-1', relayReply, {
        accountId: 'acc-1',
        agentId: 'agent-1',
        sessionId: '',
        parsed: relayReply,
        resolvedMedia: undefined,
        toolsArr: undefined
      })
    ).toBe(true)

    // 3. Turn fails/times out after acceptance -> restore replays buffered emission AND future revisions emit!
    const flushed = coord.restoreSuppressedRelayTurn('acc-1', 'agent-1', 'tNu_relay_1')
    expect(flushed).toHaveLength(1)
    expect(restored).toEqual(['Reply for Hub relay'])
    expect(coord.shouldSuppressWatchAssistantEntry('acc-1', 'agent-1', relayReply)).toBe(false)

    // 4. P2-5: Delivered turn suppresses ONLY revisions of ALREADY-DELIVERED assistantEntryIds
    // within 60s TTL, and MUST NOT suppress a brand-new bubble entry sharing the same requestId!
    coord.registerRelayTurn({
      localAccountId: 'acc-1',
      agentId: 'agent-1',
      grokMessageId: 'tNu_relay_2',
      requestId: 'req_relay_2'
    })
    // Record the delivered entry while turn is active
    expect(
      coord.shouldSuppressWatchAssistantEntry(
        'acc-1',
        'agent-1',
        makeEntry({ entryId: 'asst_relay_2', requestId: 'req_relay_2', text: 'delivered text' })
      )
    ).toBe(true)
    coord.markRelayTurnDelivered('acc-1', 'agent-1', 'tNu_relay_2')
    // Late revision to the SAME already-delivered entryId IS suppressed
    expect(
      coord.shouldSuppressWatchAssistantEntry(
        'acc-1',
        'agent-1',
        makeEntry({ entryId: 'asst_relay_2', requestId: 'req_relay_2', text: 'late rev' })
      )
    ).toBe(true)
    // Brand-new follow-up bubble entryId (even with same requestId) is NOT suppressed!
    expect(
      coord.shouldSuppressWatchAssistantEntry(
        'acc-1',
        'agent-1',
        makeEntry({ entryId: 'asst_relay_2_followup_bubble', requestId: 'req_relay_2', text: 'new bubble' })
      )
    ).toBe(false)
    expect(coord.shouldSuppressWatchTurnFailed('acc-1', 'agent-1', 'req_relay_2')).toBe(true)
    expect(coord.shouldSuppressWatchTurnFailed('acc-1', 'agent-1', 'req_other')).toBe(false)

    clock += 61_000
    expect(
      coord.shouldSuppressWatchAssistantEntry(
        'acc-1',
        'agent-1',
        makeEntry({ entryId: 'asst_relay_2', requestId: 'req_relay_2', text: 'after ttl' })
      )
    ).toBe(false)
  })

  it('P1-12: shared refusal & getSendStatus classifiers fail closed on refusal or unknown status', () => {
    expect(inspectGrokSendRefusal({ delivery: 3 }).refused).toBe(true)
    expect(inspectGrokSendRefusal({ delivery: 'GROK_BOT_USER_MESSAGE_DELIVERY_REFUSED' }).refused).toBe(true)
    expect(inspectGrokSendRefusal({ refusal: { failure_code: 'BLOCKED' } }).refused).toBe(true)
    expect(inspectGrokSendRefusal({ delivery: 1 }).refused).toBe(false)

    expect(inspectGrokSendStatus({ echoEntryId: 'e_1' })).toEqual({ state: 'accepted', echoEntryId: 'e_1' })
    expect(inspectGrokSendStatus({ status: 'DELIVERED' })).toEqual({ state: 'accepted' })
    expect(inspectGrokSendStatus({ status: 'STATUS_COMPLETED' })).toEqual({ state: 'accepted', completed: true })
    expect(inspectGrokSendStatus({ status: 'REFUSED' })).toMatchObject({ state: 'refused' })
    expect(inspectGrokSendStatus({})).toEqual({ state: 'unknown' })
    // P2-4: Negated/substring statuses MUST NOT be misclassified as accepted!
    expect(inspectGrokSendStatus({ status: 'UNDELIVERED' })).toEqual({ state: 'unknown' })
    expect(inspectGrokSendStatus({ status: 'NOT_ACCEPTED' })).toEqual({ state: 'unknown' })
    expect(inspectGrokSendStatus({ status: 'NOT_DELIVERED' })).toEqual({ state: 'unknown' })
    expect(inspectGrokSendStatus({ status: 'UNACCEPTED' })).toEqual({ state: 'unknown' })
    expect(inspectGrokSendStatus({ delivery: 'UNDELIVERED' })).toEqual({ state: 'unknown' })

    const dir = makeDir()
    const coord = new GrokMainSessionCoordinator({ userDataDir: dir })
    coord.recordSendLedgerState({
      grokMessageId: 'tNu_persisted_1',
      hubId: 'hub-1',
      accountId: 'acct-1',
      routeKey: 'hub-1::grok::acct-1::b1',
      localAccountId: 'loc-1',
      agentId: 'ag-1',
      state: 'sending'
    })
    const reloaded = new GrokMainSessionCoordinator({ userDataDir: dir })
    expect(reloaded.getSendLedgerEntry('tNu_persisted_1')?.state).toBe('sending')
  })

  it('P1-13 integration with grokWatchManager: suppresses exact Hub-relay reply, keeps official App reply visible, and restores on timeout', async () => {
    const coord = new GrokMainSessionCoordinator()
    const emitted: GrokMainEvent[] = []
    coord.registerRelayTurn({
      localAccountId: 'acc-watch-int',
      agentId: 'agent-w1',
      grokMessageId: 'tNu_watch_1'
    })

    const frames = [
      // 1. Hub relay user echo + assistant reply (same requestId => suppressed!)
      {
        rows: {
          agentId: 'agent-w1',
          sessionId: '',
          generation: 1,
          entries: [
            {
              entryId: 'u_hub_1',
              seq: '1',
              updatedSeq: '1',
              role: 'user',
              clientNonce: 'tNu_watch_1',
              requestId: 'req_hub_1',
              text: 'From Web'
            },
            {
              entryId: 'a_hub_1',
              seq: '2',
              updatedSeq: '2',
              role: 'assistant',
              requestId: 'req_hub_1',
              text: 'Hub relay reply text',
              isStreaming: false
            },
            // 2. Official App turn (different requestId => MUST remain visible!)
            {
              entryId: 'a_official_1',
              seq: '3',
              updatedSeq: '3',
              role: 'assistant',
              requestId: 'req_official_app_1',
              text: 'Official Grok App reply',
              isStreaming: false
            }
          ]
        }
      }
    ]

    let resolveStreamDone!: () => void
    const streamDone = new Promise<void>((resolve) => {
      resolveStreamDone = resolve
    })

    const fakeClient = {
      listTranscriptEntries: vi.fn(async () => ({ generation: 1, entries: [], currentUpdatedSeq: '0' })),
      watchTranscripts: async function* () {
        for (const f of frames) {
          yield f
        }
        resolveStreamDone()
        await new Promise(() => {})
      }
    } as unknown as GrokConnectClient

    ensureGrokAccountWatch({
      accountId: 'acc-watch-int',
      agentIds: ['agent-w1'],
      createClient: async () => fakeClient,
      emit: (ev) => emitted.push(ev),
      coordinator: coord
    })

    try {
      await streamDone
      await new Promise((r) => setTimeout(r, 30))

      const streamTextsBeforeRestore = emitted
        .filter((e): e is Extract<GrokMainEvent, { type: 'stream' }> => e.type === 'stream')
        .map((e) => e.text)
      // Official App reply is visible; Hub relay reply was suppressed (no double bubble)!
      expect(streamTextsBeforeRestore).toEqual(['Official Grok App reply'])

      // Now simulate relay timing out after acceptance -> restoreSuppressedRelayTurn emits the buffered reply locally!
      coord.restoreSuppressedRelayTurn('acc-watch-int', 'agent-w1', 'tNu_watch_1')
      const streamTextsAfterRestore = emitted
        .filter((e): e is Extract<GrokMainEvent, { type: 'stream' }> => e.type === 'stream')
        .map((e) => e.text)
      expect(streamTextsAfterRestore).toEqual(['Official Grok App reply', 'Hub relay reply text'])
    } finally {
      stopGrokAccountWatch('acc-watch-int')
    }
  })
})
