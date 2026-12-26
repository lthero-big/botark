import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from '../../e2e/harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('../../e2e/harness/electronMock')
  return getElectronMockModule()
})

import { adapterRegistry } from '@adapters/registry'
import { MobileSyncServer } from '@main/mobileSync/mobileSyncServer'
import { registerOutboxIpc, resetOutboxForTests } from '@main/outbox/outboxIpc'
import { OutboxStore } from '@main/outbox/outboxStore'
import { registerNotificationsIpc, resetNotificationsForTests } from '@main/notifications/notificationsIpc'
import { outboxQueueKey } from '@shared/outbox'
import { parsePairingUri } from '@shared/mobileSync'
import {
  addRoom,
  appendSpontaneousBotMessage,
  stopRoom,
  submitBrief,
  useRooms
} from '@/rooms/roomStore'
import { startOutboxBridge } from '@/services/outboxBridge'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import { FaultInjectionAdapter } from './faultHarness'
import {
  makeSyntheticAccount,
  makeSyntheticStoreBot,
  THREE_BOT_SPECS
} from './fixtures'

function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve()
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`Timed out after ${timeoutMs}ms waiting for condition`))
      }
      setTimeout(poll, 15)
    }
    poll()
  })
}

describe('RHEA-617 Fault Injection: Offline/Reconnect, Out-of-Order/Duplicate, Timeout & Cancel', () => {
  const tempDirs: string[] = []
  let stopOutbox: (() => void) | undefined
  let mobileServer: MobileSyncServer | undefined

  beforeEach(() => {
    electronHarness.reset({ preserveIpcHandlers: true })
    const win = electronHarness.ensurePrimaryWindow()
    resetOutboxForTests()
    resetNotificationsForTests()
    registerNotificationsIpc(() => win as unknown as Electron.BrowserWindow)
    registerOutboxIpc(() => win as unknown as Electron.BrowserWindow)

    useBotStore.setState({
      bots: THREE_BOT_SPECS.map(makeSyntheticStoreBot),
      accounts: Object.fromEntries(
        THREE_BOT_SPECS.map((spec) => [spec.accountId, makeSyntheticAccount(spec, 'online')])
      ),
      messages: {},
      typing: {},
      activity: {},
      replyingTo: {},
      groups: [{ id: 'syn-group-1', name: 'Synthetic Group' }]
    })
    useRooms.setState({
      rooms: [],
      speakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {}
    })
    useOutboxStore.setState({
      available: true,
      hydrated: false,
      queues: {},
      forceSendIds: new Set<string>(),
      error: null
    })
    vi.stubGlobal('window', { electron: electronHarness.buildRendererBridge() })
    vi.stubGlobal('document', { visibilityState: 'hidden', hasFocus: () => false })
  })

  afterEach(async () => {
    stopOutbox?.()
    stopOutbox = undefined
    if (mobileServer) {
      await mobileServer.stop().catch(() => {})
      mobileServer = undefined
    }
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    resetOutboxForTests()
    resetNotificationsForTests()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  function makeTempFile(name: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'botark-rhea617-fault-'))
    tempDirs.push(dir)
    return join(dir, name)
  }

  it('defers room handoff when target bot is offline and delivers FIFO exactly once on reconnect', async () => {
    const alphaSpec = THREE_BOT_SPECS[0]!
    const betaSpec = THREE_BOT_SPECS[1]!

    const alphaAdapter = new FaultInjectionAdapter({
      id: alphaSpec.platform,
      name: 'AlphaFault',
      initialStatuses: { [alphaSpec.accountId]: 'online' },
      script: [
        {
          kind: 'ok',
          replyText: `@${betaSpec.name} Please verify the offline handoff payload.`,
          sessionId: alphaSpec.sessionId
        }
      ]
    })
    const betaAdapter = new FaultInjectionAdapter({
      id: betaSpec.platform,
      name: 'BetaFault',
      initialStatuses: { [betaSpec.accountId]: 'online' },
      script: [
        {
          kind: 'ok',
          replyText: '[FINAL]\nBeta reconnected and completed the deferred turn once.',
          sessionId: betaSpec.sessionId
        }
      ]
    })

    vi.spyOn(adapterRegistry, 'get').mockImplementation((id) => {
      if (id === alphaSpec.platform) return alphaAdapter
      if (id === betaSpec.platform) return betaAdapter
      return undefined
    })

    stopOutbox = startOutboxBridge()
    await waitFor(() => useOutboxStore.getState().hydrated)

    // Create room while both bots are online, then drop Beta offline before Alpha hands off.
    const room = addRoom('Offline Handoff Room', [alphaSpec.botId, betaSpec.botId], 'auto', 6)
    betaAdapter.setStatus(betaSpec.accountId, 'offline')
    useBotStore.setState((s) => ({
      accounts: {
        ...s.accounts,
        [betaSpec.accountId]: makeSyntheticAccount(betaSpec, 'offline')
      }
    }))
    await submitBrief(room.id, `@${alphaSpec.name} Start and hand off to @${betaSpec.name}`)

    const betaQueueKey = outboxQueueKey({
      kind: 'room-member',
      roomId: room.id,
      memberBotId: betaSpec.botId,
      accountId: betaSpec.accountId
    })

    // While Beta is offline, the handoff is persisted in OutboxStore and 0 sends hit BetaAdapter.
    await waitFor(() => (useOutboxStore.getState().queues[betaQueueKey]?.items.length ?? 0) === 1)
    expect(betaAdapter.sends).toHaveLength(0)

    // Reconnect Beta -> outboxBridge drains the deferred turn automatically, exactly once.
    betaAdapter.setStatus(betaSpec.accountId, 'online')
    useBotStore.setState((s) => ({
      accounts: {
        ...s.accounts,
        [betaSpec.accountId]: makeSyntheticAccount(betaSpec, 'online')
      }
    }))

    await waitFor(() => !useOutboxStore.getState().queues[betaQueueKey])
    await waitFor(() =>
      useRooms
        .getState()
        .rooms.find((r) => r.id === room.id)!
        .messages.some((m) => m.authorBotId === betaSpec.botId)
    )

    expect(betaAdapter.sends).toHaveLength(1)
    const betaReplies = useRooms
      .getState()
      .rooms.find((r) => r.id === room.id)!
      .messages.filter((m) => m.authorBotId === betaSpec.botId)
    expect(betaReplies).toHaveLength(1)
    expect(betaReplies[0]!.text).toContain('Beta reconnected and completed the deferred turn once.')
  })

  it('enforces idempotent outbox enqueue, crash recovery (ACKed vs un-ACKed), and rejects conflicting payload reuse', () => {
    const filePath = makeTempFile('outbox-idempotency.json')
    const store1 = new OutboxStore({ filePath })
    const target = {
      kind: 'bot' as const,
      botId: THREE_BOT_SPECS[0]!.botId,
      accountId: THREE_BOT_SPECS[0]!.accountId,
      sessionId: THREE_BOT_SPECS[0]!.sessionId
    }

    // 1. Identical retry of enqueue(id) is idempotent (no duplicate item created).
    const first = store1.enqueue({ id: 'idem-001', target, text: 'Idempotent synthetic send' })
    const second = store1.enqueue({ id: 'idem-001', target, text: 'Idempotent synthetic send' })
    expect(second.id).toBe(first.id)
    expect(store1.snapshot().queues[0]!.items).toHaveLength(1)

    // 2. Reusing same ID with mutated text MUST throw conflict error.
    expect(() =>
      store1.enqueue({ id: 'idem-001', target, text: 'Tampered payload on same id' })
    ).toThrow(/already exists with different content/i)

    // 3. Post-ACK crash recovery: claimed + acked item must NOT remain sendable after reload.
    store1.claim('idem-001')
    store1.ack('idem-001')
    store1.enqueue({ id: 'idem-002', target, text: 'Second queued message' })

    const storeAfterAckCrash = new OutboxStore({ filePath })
    const remainingIds = storeAfterAckCrash.snapshot().queues[0]!.items.map((i) => i.id)
    expect(remainingIds).toEqual(['idem-002'])
    expect(storeAfterAckCrash.snapshot().queues[0]!.paused).toBeUndefined()

    // 4. Pre-ACK crash recovery: claimed WITHOUT ack must recover as `paused: interrupted` (never blind retry).
    storeAfterAckCrash.claim('idem-002')
    const storeAfterUnackedCrash = new OutboxStore({ filePath })
    const recoveredQueue = storeAfterUnackedCrash.snapshot().queues[0]!
    expect(recoveredQueue.paused?.reason).toBe('interrupted')
    expect(recoveredQueue.items[0]!.id).toBe('idem-002')
    expect(recoveredQueue.items[0]!.status).toBe('paused')
  })

  it('deduplicates MobileSyncServer room sends by clientMessageId and returns 409 on payload conflict', async () => {
    const dispatchCalls: Array<{ roomId: string; text: string; clientMessageId: string }> = []
    mobileServer = new MobileSyncServer({
      storePath: makeTempFile('mobile-devices.json'),
      defaultPort: 0,
      hostName: 'synthetic-host',
      appVersion: '0.27.0-test',
      onSendRoomMessage: async (cmd) => {
        dispatchCalls.push(cmd)
        await new Promise((r) => setTimeout(r, 30))
        return { ok: true, messageId: `server-msg-${dispatchCalls.length}` }
      }
    })

    const state = await mobileServer.start()
    const port = state.port!
    const parsed = parsePairingUri(state.pairUri!)!
    const baseUrl = `http://127.0.0.1:${port}`

    const pairRes = await fetch(`${baseUrl}/api/mobile/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pairToken: parsed.token,
        deviceName: 'Synthetic Phone',
        deviceModel: 'FixtureDevice'
      })
    })
    expect(pairRes.status).toBe(200)
    const { deviceToken } = (await pairRes.json()) as { deviceToken: string }

    // Fire two concurrent identical sends with the same clientMessageId -> must coalesce into 1 dispatch.
    const sendOnce = (text: string) =>
      fetch(`${baseUrl}/api/mobile/v1/rooms/syn-room-1/send`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deviceToken}`
        },
        body: JSON.stringify({ text, clientMessageId: 'cid-dup-001' })
      })

    const [res1, res2] = await Promise.all([
      sendOnce('Synthetic mobile group message'),
      sendOnce('Synthetic mobile group message')
    ])
    expect(res1.status).toBe(200)
    expect(res2.status).toBe(200)
    const body1 = (await res1.json()) as { ok: boolean; messageId: string }
    const body2 = (await res2.json()) as { ok: boolean; messageId: string }
    expect(body1.messageId).toBe(body2.messageId)
    expect(dispatchCalls).toHaveLength(1)

    // Reusing the same clientMessageId with DIFFERENT text MUST return 409 Conflict with 0 extra dispatches.
    const resConflict = await sendOnce('Different text reusing same clientMessageId')
    expect(resConflict.status).toBe(409)
    expect(dispatchCalls).toHaveLength(1)
  })

  it('deduplicates duplicate incoming events and pins out-of-order multi-chunk arrival behavior', async () => {
    const alphaSpec = THREE_BOT_SPECS[0]!
    const betaSpec = THREE_BOT_SPECS[1]!

    // 1. Spontaneous bot message dedupe by sourceMessageId.
    const room = addRoom('Dup & Order Room', [alphaSpec.botId, betaSpec.botId], 'manual', 6)
    appendSpontaneousBotMessage(alphaSpec.botId, 'Proactive alert once', 'src-spont-991')
    appendSpontaneousBotMessage(alphaSpec.botId, 'Proactive alert once', 'src-spont-991')
    appendSpontaneousBotMessage(alphaSpec.botId, 'Proactive alert once', 'src-spont-991')
    const spontPosts = useRooms
      .getState()
      .rooms.find((r) => r.id === room.id)!
      .messages.filter((m) => m.sourceMessageId === 'src-spont-991')
    expect(spontPosts).toHaveLength(1)

    // 2. Duplicate incoming adapter emission with identical message id during room turn -> deduplicated by Map(m.id).
    const alphaAdapter = new FaultInjectionAdapter({
      id: alphaSpec.platform,
      name: 'AlphaDup',
      script: [
        {
          kind: 'ok',
          replyText: '[FINAL]\nSingle deduplicated reply body.',
          sessionId: alphaSpec.sessionId,
          duplicateEmitCount: 3
        },
        {
          kind: 'ok',
          replyText: '',
          sessionId: alphaSpec.sessionId,
          outOfOrderChunks: [
            { id: 'chunk-2', text: 'SECOND_BY_TIMESTAMP', createdAt: 1_700_000_002_000 },
            { id: 'chunk-1', text: 'FIRST_BY_TIMESTAMP', createdAt: 1_700_000_001_000 }
          ]
        }
      ]
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(alphaAdapter)

    await submitBrief(room.id, `@${alphaSpec.name} Test duplicate emission`)
    const afterDup = useRooms
      .getState()
      .rooms.find((r) => r.id === room.id)!
      .messages.filter((m) => m.authorBotId === alphaSpec.botId && !m.sourceMessageId)
    expect(afterDup).toHaveLength(1)
    expect(afterDup[0]!.text.match(/Single deduplicated reply body\./g)).toHaveLength(1)

    // 3. Out-of-order incoming chunks (chunk-2 arrives before chunk-1):
    //    FACT (pinned for Stage 2): `roomStore.ts:1185` iterates `replies.values()` in arrival order
    //    rather than sorting by `createdAt`/monotonic `seq`, so `SECOND_BY_TIMESTAMP` precedes `FIRST_BY_TIMESTAMP`.
    await submitBrief(room.id, `@${alphaSpec.name} Test out-of-order chunks`)
    const latestAlpha = useRooms
      .getState()
      .rooms.find((r) => r.id === room.id)!
      .messages.filter((m) => m.authorBotId === alphaSpec.botId)
      .at(-1)!
    expect(latestAlpha.text.indexOf('SECOND_BY_TIMESTAMP')).toBeLessThan(
      latestAlpha.text.indexOf('FIRST_BY_TIMESTAMP')
    )
  })

  it('handles timeout, no-reply after accept, and mid-stream AbortSignal cancellation without blind retries', async () => {
    const alphaSpec = THREE_BOT_SPECS[0]!
    const betaSpec = THREE_BOT_SPECS[1]!

    const alphaAdapter = new FaultInjectionAdapter({
      id: alphaSpec.platform,
      name: 'AlphaFaultTimeouts',
      script: [
        // Turn 1: platform accepts message then throws AdapterError('no-reply').
        { kind: 'no_reply_after_accept', delayMs: 10 },
        // Turn 2: hangs past turn timeout -> triggers room timeout notice and abort.
        { kind: 'hang_until_abort', acceptBeforeHang: true },
        // Turn 3: hangs mid-stream until explicit stopRoom() cancellation.
        { kind: 'hang_until_abort', acceptBeforeHang: true, partialDeltaText: 'Streaming partial...' }
      ]
    })
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(alphaAdapter)

    const room = addRoom('Timeout & Cancel Room', [alphaSpec.botId, betaSpec.botId], 'manual', 6)

    // 1. no-reply after accept: reports delivered ("已收到消息，本轮还没有回复"), zero automatic resend.
    await submitBrief(room.id, `@${alphaSpec.name} Trigger no-reply`)
    expect(alphaAdapter.sends).toHaveLength(1)
    const noticeAfterNoReply = useRooms
      .getState()
      .rooms.find((r) => r.id === room.id)!
      .messages.findLast((m) => m.notice)
    expect(noticeAfterNoReply?.text).toContain('已收到消息，本轮还没有回复')

    // 2. Turn timeout (80ms synthetic cap): records timeout error + notice, never silently retries.
    await submitBrief(room.id, `@${alphaSpec.name} Trigger turn timeout`, {
      timeouts: { prepMs: 50, turnMs: 80 }
    })
    expect(alphaAdapter.sends).toHaveLength(2)
    expect(useRooms.getState().errors[room.id]).toContain('发送超时')

    // 3. Explicit mid-stream cancellation via stopRoom(): fires AbortSignal, clears speaker & liveReplies.
    const cancelRun = submitBrief(room.id, `@${alphaSpec.name} Trigger manual stop`, {
      timeouts: { prepMs: 50, turnMs: 5_000 }
    })
    await waitFor(() => alphaAdapter.sends.length === 3)
    stopRoom(room.id)
    await cancelRun

    expect(alphaAdapter.abortCount).toBeGreaterThanOrEqual(1)
    expect(alphaAdapter.sends[2]!.aborted).toBe(true)
    expect(useRooms.getState().speakers[room.id]).toBeUndefined()
    expect(useRooms.getState().liveReplies[room.id]).toBeUndefined()
  })
})
