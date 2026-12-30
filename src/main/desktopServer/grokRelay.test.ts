import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LocalNodeCollabJobLease } from '@shared/hub/botAvailability'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  BrowserWindow: { getAllWindows: () => [] }
}))

import { GrokConnectError, type GrokConnectClient } from '../grok/connectClient'
import {
  computeDeterministicGrokMessageId,
  GrokMainSessionCoordinator
} from '../grok/grokMainSessionCoordinator'
import { grokRelay } from './grokRelay'
import { RelayMainSessionGrantStore } from './relayMainSessionGrantStore'
import { RelaySessionStore } from './relaySessionStore'

const tempDirs: string[] = []
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botark-grok-relay-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const ROUTE = {
  hubId: 'hub-synth',
  accountId: 'acct-owner',
  providerId: 'grok' as const,
  botId: 'desktop-grok-1'
}
const ROUTE_KEY = 'hub-synth::grok::acct-owner::desktop-grok-1'

function makeMainLease(overrides: Partial<LocalNodeCollabJobLease> = {}): LocalNodeCollabJobLease {
  return {
    jobKind: 'group_chat_relay',
    jobPurpose: 'direct_dm',
    sessionKind: 'main',
    conversationId: 'conv-dm-grok-1',
    sourceMessageId: 'msg-user-1',
    prompt: 'Turn 1 question',
    leaseId: 'njl_0002',
    runId: 'run_2',
    collabThreadId: 'conv-dm-grok-1',
    collabScopeKey: 'scope_2',
    dedupKey: 'c'.repeat(64),
    targetRoute: ROUTE,
    targetRouteKey: ROUTE_KEY,
    callerRoute: ROUTE,
    callerDisplayName: 'SynthOwner',
    topicKey: 'dm',
    turnIndex: 1,
    isolatedSessionMode: 'authorized_main_session',
    includesFullHistory: false,
    providerSessionId: null,
    collabProviderSessionId: null,
    systemPrefix: '',
    coreQuestion: 'Turn 1 question',
    authorizedExcerpts: [],
    leaseExpiresAtMs: Date.now() + 60_000,
    timeoutMs: 30_000,
    ...overrides
  }
}

function seedAuthorizedStore(dir: string, agentId = 'agent_synth_42') {
  const bindings = new RelaySessionStore({ userDataDir: dir })
  bindings.setBindings([{ routeKey: ROUTE_KEY, localAccountId: 'local-grok-acct', selectedAgentId: agentId }])
  const grants = new RelayMainSessionGrantStore({ userDataDir: dir })
  const begin = grants.beginGrant({
    hubId: ROUTE.hubId,
    accountId: ROUTE.accountId,
    routeKey: ROUTE_KEY,
    localAccountId: 'local-grok-acct',
    agentId,
    expectedBaseVersion: 0,
    authorizedByDeviceId: 'dev-mac-1'
  })
  expect(begin.ok).toBe(true)
  const confirm = grants.confirmGrant({
    hubId: ROUTE.hubId,
    accountId: ROUTE.accountId,
    routeKey: ROUTE_KEY,
    authVersion: 1
  })
  expect(confirm.ok).toBe(true)
  return { bindings, grants }
}

describe('grokRelay Scheme B official main-session executor (RHEA-919 P1-9..P1-13)', () => {
  it('P1-9: rejects named/fresh_session/automation/continuation/unauthorized leases BEFORE calling getClient or StartFresh (zero RPCs)', async () => {
    const dir = makeDir()
    const { bindings, grants } = seedAuthorizedStore(dir)
    const getClient = vi.fn(async () => {
      throw new Error('getClient MUST NOT be called for rejected leases')
    })
    const exec = grokRelay(bindings, grants, { getClient })

    const cases: Array<{ name: string; lease: LocalNodeCollabJobLease; expectedError: string }> = [
      {
        name: 'legacy named fresh_session',
        lease: makeMainLease({ sessionKind: 'named', isolatedSessionMode: 'fresh_session' }),
        expectedError: 'GROK_ISOLATED_SESSION_UNAVAILABLE'
      },
      {
        name: 'omitted sessionKind',
        lease: makeMainLease({ sessionKind: undefined, isolatedSessionMode: 'fresh_session' }),
        expectedError: 'GROK_ISOLATED_SESSION_UNAVAILABLE'
      },
      {
        name: 'friend_collab jobKind',
        lease: makeMainLease({ jobKind: 'friend_collab' }),
        expectedError: 'MAIN_SESSION_AUTOMATION_FORBIDDEN'
      },
      {
        name: 'auto_friend_collab jobPurpose',
        lease: makeMainLease({ jobPurpose: 'auto_friend_collab' }),
        expectedError: 'MAIN_SESSION_AUTOMATION_FORBIDDEN'
      },
      {
        name: 'group_chat_relay non-direct_dm purpose',
        lease: makeMainLease({ jobPurpose: 'group_chat_relay' }),
        expectedError: 'MAIN_SESSION_AUTOMATION_FORBIDDEN'
      },
      {
        name: 'hop-2 continuationOfJobId',
        lease: makeMainLease({ continuationOfJobId: 'job_parent_1' }),
        expectedError: 'MAIN_SESSION_AUTOMATION_FORBIDDEN'
      },
      {
        name: 'injected providerSessionId on main lease',
        lease: makeMainLease({ providerSessionId: 'grok_injected_1' }),
        expectedError: 'RELAY_SESSION_NOT_OWNED'
      }
    ]

    for (const tc of cases) {
      const res = await exec(tc.lease, new AbortController().signal, async () => undefined)
      expect(res, tc.name).toEqual({ outcome: 'failed', errorMessage: tc.expectedError })
    }
    expect(getClient).not.toHaveBeenCalled()
  })

  it('Risk ③: rejects unauthorized bot, empty agentId, and changed agentId binding BEFORE calling getClient (no listAgents[0] fallback)', async () => {
    const dir = makeDir()
    const bindings = new RelaySessionStore({ userDataDir: dir })
    const grants = new RelayMainSessionGrantStore({ userDataDir: dir })
    const getClient = vi.fn(async () => {
      throw new Error('getClient MUST NOT be called')
    })

    // 1. Default OFF (unauthorized) -> MAIN_SESSION_NOT_AUTHORIZED
    bindings.setBindings([{ routeKey: ROUTE_KEY, localAccountId: 'local-grok-acct', selectedAgentId: 'agent_1' }])
    const exec = grokRelay(bindings, grants, { getClient })
    const resUnauth = await exec(makeMainLease(), new AbortController().signal, async () => undefined)
    expect(resUnauth).toEqual({ outcome: 'failed', errorMessage: 'MAIN_SESSION_NOT_AUTHORIZED' })

    // 2. Empty selectedAgentId -> GROK_AGENT_UNRESOLVED (never falls back to listAgents()[0])
    bindings.setBindings([{ routeKey: ROUTE_KEY, localAccountId: 'local-grok-acct' }])
    const resNoAgent = await exec(makeMainLease(), new AbortController().signal, async () => undefined)
    expect(resNoAgent).toEqual({ outcome: 'failed', errorMessage: 'GROK_AGENT_UNRESOLVED' })

    // 3. Grant exists for agent_1, but binding changed to agent_2 -> MAIN_SESSION_AGENT_MISMATCH
    grants.beginGrant({
      hubId: ROUTE.hubId,
      accountId: ROUTE.accountId,
      routeKey: ROUTE_KEY,
      localAccountId: 'local-grok-acct',
      agentId: 'agent_1',
      authorizedByDeviceId: 'dev-mac-1'
    })
    grants.confirmGrant({ hubId: ROUTE.hubId, accountId: ROUTE.accountId, routeKey: ROUTE_KEY, authVersion: 1 })
    bindings.setBindings([{ routeKey: ROUTE_KEY, localAccountId: 'local-grok-acct', selectedAgentId: 'agent_2' }])
    const resMismatch = await exec(makeMainLease(), new AbortController().signal, async () => undefined)
    expect(resMismatch).toEqual({ outcome: 'failed', errorMessage: 'MAIN_SESSION_AGENT_MISMATCH' })

    expect(getClient).not.toHaveBeenCalled()
  })

  it('sends to official main session (sessionId="") with ZERO StartFresh calls, deterministic grokMessageId, and relay-owned-sessions.json v1 untouched', async () => {
    const dir = makeDir()
    const { bindings, grants } = seedAuthorizedStore(dir)
    const coordinator = new GrokMainSessionCoordinator({ userDataDir: dir, now: () => 1700_000_000_000 })

    const unary = vi.fn(async () => ({}))
    const listTranscriptEntries = vi.fn(async () => ({ currentUpdatedSeq: '100' }))
    const sendUserMessage = vi.fn(async () => ({ delivery: 1, echoEntryId: 'echo_1', requestId: 'req_1' }))
    const fakeClient = { unary, listTranscriptEntries, sendUserMessage } as unknown as GrokConnectClient

    const watchReply = vi.fn(async (_client, args) => {
      expect(args.sessionId).toBe('')
      expect(args.suppressBroadcast).toBe(true)
      args.onEntryObserved?.({ role: 'assistant', entryId: 'asst_1', requestId: 'req_1', echoEntryId: 'echo_1' })
      args.onDelta?.({ messageId: 'grok_asst_1', text: 'Streaming...', done: false })
      return {
        text: 'Main session reply',
        messages: [{ messageId: 'grok_asst_1', text: 'Main session reply' }],
        echoEntryId: 'echo_1'
      }
    })

    const exec = grokRelay(bindings, grants, {
      getClient: async () => fakeClient,
      watchReply: watchReply as never,
      coordinator,
      now: () => 1700_000_000_000
    })

    const progress: Array<{ phase: string; acceptedAtMs?: number }> = []
    const lease = makeMainLease({ sourceMessageId: 'msg-human-42', prompt: 'Hello main session' })
    const res = await exec(lease, new AbortController().signal, async (p) => {
      progress.push({ phase: p.phase, acceptedAtMs: p.acceptedAtMs })
    })

    expect(res).toMatchObject({
      outcome: 'completed',
      replyText: 'Main session reply',
      sessionKind: 'main',
      acceptedAtMs: 1700_000_000_000
    })
    if (res.outcome === 'completed') {
      res.onDeliverySettled?.(true)
    }
    // P1-9: Zero StartFresh calls!
    expect(unary).not.toHaveBeenCalled()
    // Verified deterministic messageId + sessionId: '' + exact agentId
    const expectedMsgId = computeDeterministicGrokMessageId({
      hubId: ROUTE.hubId,
      conversationId: 'conv-dm-grok-1',
      sourceMessageId: 'msg-human-42',
      dedupKey: lease.dedupKey,
      routeKey: ROUTE_KEY
    })
    expect(sendUserMessage).toHaveBeenCalledTimes(1)
    expect(sendUserMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'agent_synth_42',
        sessionId: '',
        messageId: expectedMsgId,
        text: 'Hello main session'
      }),
      expect.anything()
    )
    expect(progress.some((p) => p.phase === 'accepted_by_platform')).toBe(true)

    // Verify relay-owned-sessions.json stayed v1 with zero main-session entries!
    const rawOwned = JSON.parse(readFileSync(join(dir, 'relay-owned-sessions.json'), 'utf8'))
    expect(rawOwned.version).toBe(1)
    expect(rawOwned.sessions).toEqual([])

    // Verify send ledger file is 0o600 and contains ONLY IDs/state (zero prompt/reply text)!
    const ledgerPath = join(dir, 'grok-main-send-ledger.json')
    expect(statSync(ledgerPath).mode & 0o777).toBe(0o600)
    const ledgerRaw = readFileSync(ledgerPath, 'utf8')
    expect(ledgerRaw).toContain(expectedMsgId)
    expect(ledgerRaw).not.toContain('Hello main session')
    expect(ledgerRaw).not.toContain('Main session reply')
  })

  it('P1-12: refuses SendGrokBotUserMessage refusal responses and NEVER treats refusal as accepted', async () => {
    const dir = makeDir()
    const { bindings, grants } = seedAuthorizedStore(dir)
    const coordinator = new GrokMainSessionCoordinator({ userDataDir: dir })

    const sendUserMessage = vi.fn(async () => ({
      delivery: 3,
      refusal: { failure_code: 'RATE_LIMITED', message: 'Quota exceeded' }
    }))
    const listTranscriptEntries = vi.fn(async () => ({ currentUpdatedSeq: '10' }))
    const watchReply = vi.fn()
    const fakeClient = { sendUserMessage, listTranscriptEntries } as unknown as GrokConnectClient

    const exec = grokRelay(bindings, grants, {
      getClient: async () => fakeClient,
      watchReply: watchReply as never,
      coordinator
    })

    const reportedPhases: string[] = []
    const res = await exec(makeMainLease(), new AbortController().signal, async (p) => {
      reportedPhases.push(p.phase)
    })
    expect(res).toEqual({ outcome: 'failed', errorMessage: 'PROVIDER_TURN_FAILED' })
    expect(watchReply).not.toHaveBeenCalled()
    expect(reportedPhases).not.toContain('accepted_by_platform')
  })

  it('P1-12: crash-recovery after send checks getSendStatus (resumes wait if accepted, stops without resending if unknown)', async () => {
    const dir = makeDir()
    const { bindings, grants } = seedAuthorizedStore(dir)
    const lease = makeMainLease({ sourceMessageId: 'msg-crash-1', prompt: 'Did you get this?' })
    const grokMessageId = computeDeterministicGrokMessageId({
      hubId: ROUTE.hubId,
      conversationId: 'conv-dm-grok-1',
      sourceMessageId: 'msg-crash-1',
      dedupKey: lease.dedupKey,
      routeKey: ROUTE_KEY
    })

    // Simulate process crash right after persisting `sending` BEFORE restart
    const coordBeforeCrash = new GrokMainSessionCoordinator({ userDataDir: dir })
    coordBeforeCrash.recordSendLedgerState({
      grokMessageId,
      hubId: ROUTE.hubId,
      accountId: ROUTE.accountId,
      routeKey: ROUTE_KEY,
      localAccountId: 'local-grok-acct',
      agentId: 'agent_synth_42',
      state: 'sending'
    })

    // Case 1: Restarted coordinator queries getSendStatus -> unknown => MUST NOT resend!
    const coordAfterCrash1 = new GrokMainSessionCoordinator({ userDataDir: dir })
    const sendUserMessage1 = vi.fn()
    const getSendStatus1 = vi.fn(async () => ({ status: 'UNKNOWN' }))
    const watchReply1 = vi.fn()
    const exec1 = grokRelay(bindings, grants, {
      getClient: async () => ({ sendUserMessage: sendUserMessage1, getSendStatus: getSendStatus1 }) as unknown as GrokConnectClient,
      watchReply: watchReply1 as never,
      coordinator: coordAfterCrash1
    })
    const resUnknown = await exec1(lease, new AbortController().signal, async () => undefined)
    expect(resUnknown).toEqual({ outcome: 'failed', errorMessage: 'MAIN_SESSION_SEND_STATUS_UNKNOWN' })
    expect(getSendStatus1).toHaveBeenCalledWith(
      { agentId: 'agent_synth_42', sessionId: '', messageId: grokMessageId },
      expect.anything()
    )
    expect(sendUserMessage1).not.toHaveBeenCalled()
    expect(watchReply1).not.toHaveBeenCalled()

    // Case 2: Restarted coordinator queries getSendStatus -> accepted (echoEntryId) => resumes watch WITHOUT calling sendUserMessage!
    const coordAfterCrash2 = new GrokMainSessionCoordinator({ userDataDir: dir })
    const sendUserMessage2 = vi.fn()
    const getSendStatus2 = vi.fn(async () => ({ status: 'ACCEPTED', echoEntryId: 'echo_recovered_1' }))
    const watchReply2 = vi.fn(async () => ({
      text: 'Recovered reply',
      messages: [{ messageId: 'grok_rec_1', text: 'Recovered reply' }],
      echoEntryId: 'echo_recovered_1'
    }))
    const exec2 = grokRelay(bindings, grants, {
      getClient: async () => ({ sendUserMessage: sendUserMessage2, getSendStatus: getSendStatus2 }) as unknown as GrokConnectClient,
      watchReply: watchReply2 as never,
      coordinator: coordAfterCrash2
    })
    const resRecovered = await exec2(lease, new AbortController().signal, async () => undefined)
    expect(resRecovered).toMatchObject({
      outcome: 'completed',
      replyText: 'Recovered reply',
      sessionKind: 'main'
    })
    expect(sendUserMessage2).not.toHaveBeenCalled()
    expect(watchReply2).toHaveBeenCalledTimes(1)
  })

  it('P1-11: returns MAIN_SESSION_BUSY with zero send when mutex wait times out, and releases lock on finish', async () => {
    const dir = makeDir()
    const { bindings, grants } = seedAuthorizedStore(dir)
    const coordinator = new GrokMainSessionCoordinator({ userDataDir: dir })

    // Local chat holds the mutex for this agent
    const held = await coordinator.acquireTurnMutex('local-grok-acct', 'agent_synth_42', {
      owner: 'local',
      ownerId: 'renderer:1',
      messageId: 'local_m1',
      ttlMs: 30_000,
      waitTimeoutMs: 500
    })
    expect(held.ok).toBe(true)

    const sendUserMessage = vi.fn()
    const exec = grokRelay(bindings, grants, {
      getClient: async () => ({ sendUserMessage }) as unknown as GrokConnectClient,
      coordinator,
      mutexWaitTimeoutMs: 40
    })

    const resBusy = await exec(makeMainLease(), new AbortController().signal, async () => undefined)
    expect(resBusy).toEqual({ outcome: 'failed', errorMessage: 'MAIN_SESSION_BUSY' })
    expect(sendUserMessage).not.toHaveBeenCalled()

    if (held.ok) held.lease.release()
  })

  it('P1-13 & Risk ⑥: restores suppressed watch reply on cancel/timeout after acceptance and attempts InterruptGrokBotAgentRun only while holding lock', async () => {
    const dir = makeDir()
    const { bindings, grants } = seedAuthorizedStore(dir)
    const coordinator = new GrokMainSessionCoordinator({ userDataDir: dir })
    const restoredEmissions: string[] = []
    coordinator.onRestoreSuppressedEmission((e) => restoredEmissions.push(e.parsed.text))

    const unary = vi.fn(async (method: string) => {
      if (method === 'InterruptGrokBotAgentRun') return { interrupted: true }
      return {}
    })
    const listTranscriptEntries = vi.fn(async () => ({ currentUpdatedSeq: '5' }))
    const sendUserMessage = vi.fn(async () => ({ delivery: 1, echoEntryId: 'echo_cancel_1', requestId: 'req_cancel_1' }))
    const getSendStatus = vi.fn(async () => ({ status: 'STATUS_RUNNING', echoEntryId: 'echo_cancel_1' }))
    const fakeClient = { unary, listTranscriptEntries, sendUserMessage, getSendStatus } as unknown as GrokConnectClient

    const ac = new AbortController()
    const watchReply = vi.fn(async (_client, params: { onDelta?: (d: { text: string; done: boolean }) => void }) => {
      params.onDelta?.({ text: 'Streaming partial...', done: false })
      // Simulate watchManager observing and suppressing a partial assistant reply while relay is active
      const suppressed = coordinator.shouldSuppressWatchAssistantEntry(
        'local-grok-acct',
        'agent_synth_42',
        {
          entryId: 'asst_cancel_1',
          seq: '10',
          updatedSeq: '10',
          role: 'assistant',
          kind: 'assistant',
          text: 'Reply finished after relay timeout',
          createdAtMs: Date.now(),
          hasTimestamp: true,
          isStreaming: false,
          requestId: 'req_cancel_1'
        },
        {
          accountId: 'local-grok-acct',
          agentId: 'agent_synth_42',
          sessionId: '',
          parsed: {
            entryId: 'asst_cancel_1',
            seq: '10',
            updatedSeq: '10',
            role: 'assistant',
            kind: 'assistant',
            text: 'Reply finished after relay timeout',
            createdAtMs: Date.now(),
            hasTimestamp: true,
            isStreaming: false,
            requestId: 'req_cancel_1'
          },
          resolvedMedia: undefined,
          toolsArr: undefined
        }
      )
      expect(suppressed).toBe(true)
      ac.abort('user_cancelled')
      throw new DOMException('Aborted', 'AbortError')
    })

    const exec = grokRelay(bindings, grants, {
      getClient: async () => fakeClient,
      watchReply: watchReply as never,
      coordinator
    })

    const res = await exec(makeMainLease(), ac.signal, async () => undefined)
    expect(res).toEqual({ outcome: 'cancelled', cancellationOutcome: 'remote_interrupted' })
    expect(unary).toHaveBeenCalledWith(
      'InterruptGrokBotAgentRun',
      { agent_id: 'agent_synth_42', session_id: '', reason: 'user_interrupt' },
      'grokbot',
      expect.anything()
    )
    // Reply was restored to local display so it is NOT lost on both Hub and Desktop!
    expect(restoredEmissions).toEqual(['Reply finished after relay timeout'])
  })

  it('P1-B & Gap 3: timeout / lease_expired / disconnect NEVER call InterruptGrokBotAgentRun (only stop waiting & restore local display); explicit cancel skips interrupt if turn already completed', async () => {
    for (const reason of ['timeout', 'lease_expired', 'worker_stopped', 'heartbeat_failed'] as const) {
      const dir = makeDir()
      const { bindings, grants } = seedAuthorizedStore(dir)
      const coordinator = new GrokMainSessionCoordinator({ userDataDir: dir })
      const restored: string[] = []
      coordinator.onRestoreSuppressedEmission((e) => restored.push(e.parsed.text))

      const unary = vi.fn(async () => ({ interrupted: true }))
      const fakeClient = {
        unary,
        listTranscriptEntries: vi.fn(async () => ({ currentUpdatedSeq: '1' })),
        sendUserMessage: vi.fn(async () => ({ delivery: 1, echoEntryId: 'e_nonuser', requestId: 'req_nonuser' }))
      } as unknown as GrokConnectClient

      const ac = new AbortController()
      const watchReply = vi.fn(async () => {
        coordinator.shouldSuppressWatchAssistantEntry(
          'local-grok-acct',
          'agent_synth_42',
          {
            entryId: 'a_long_1',
            seq: '5',
            updatedSeq: '5',
            role: 'assistant',
            kind: 'assistant',
            text: `Long reply preserved on ${reason}`,
            createdAtMs: Date.now(),
            hasTimestamp: true,
            isStreaming: false,
            requestId: 'req_nonuser'
          },
          {
            accountId: 'local-grok-acct',
            agentId: 'agent_synth_42',
            sessionId: '',
            parsed: {
              entryId: 'a_long_1',
              seq: '5',
              updatedSeq: '5',
              role: 'assistant',
              kind: 'assistant',
              text: `Long reply preserved on ${reason}`,
              createdAtMs: Date.now(),
              hasTimestamp: true,
              isStreaming: false,
              requestId: 'req_nonuser'
            },
            resolvedMedia: undefined,
            toolsArr: undefined
          }
        )
        ac.abort(reason)
        throw new DOMException('Aborted', 'AbortError')
      })

      const exec = grokRelay(bindings, grants, {
        getClient: async () => fakeClient,
        watchReply: watchReply as never,
        coordinator
      })
      const res = await exec(makeMainLease(), ac.signal, async () => undefined)
      expect(res).toEqual({ outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' })
      expect(unary).not.toHaveBeenCalled()
      expect(restored).toEqual([`Long reply preserved on ${reason}`])
    }

    // Explicit user_cancelled when upstream getSendStatus reports STATUS_COMPLETED -> do NOT interrupt!
    const dirDone = makeDir()
    const { bindings: bDone, grants: gDone } = seedAuthorizedStore(dirDone)
    const coordDone = new GrokMainSessionCoordinator({ userDataDir: dirDone })
    const unaryDone = vi.fn(async () => ({ interrupted: true }))
    const acDone = new AbortController()
    const execDone = grokRelay(bDone, gDone, {
      getClient: async () =>
        ({
          unary: unaryDone,
          listTranscriptEntries: vi.fn(async () => ({ currentUpdatedSeq: '1' })),
          sendUserMessage: vi.fn(async () => ({ delivery: 1, echoEntryId: 'e_done' })),
          getSendStatus: vi.fn(async () => ({ status: 'STATUS_COMPLETED' }))
        }) as unknown as GrokConnectClient,
      watchReply: vi.fn(async () => {
        acDone.abort('user_cancelled')
        throw new DOMException('Aborted', 'AbortError')
      }) as never,
      coordinator: coordDone
    })
    const resDone = await execDone(makeMainLease(), acDone.signal, async () => undefined)
    expect(resDone).toEqual({ outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' })
    expect(unaryDone).not.toHaveBeenCalled()
  })

  it('P1-C: defers markRelayTurnDelivered until Hub confirms via onDeliverySettled, restores on failure, and recovers reply from transcript on completed retry', async () => {
    const dir = makeDir()
    const { bindings, grants } = seedAuthorizedStore(dir)
    const coordinator = new GrokMainSessionCoordinator({ userDataDir: dir })
    const restored: string[] = []
    coordinator.onRestoreSuppressedEmission((e) => restored.push(e.parsed.text))

    const lease = makeMainLease({ sourceMessageId: 'msg-p1c-1', prompt: 'Need confirmation' })
    const expectedMsgId = computeDeterministicGrokMessageId({
      hubId: ROUTE.hubId,
      conversationId: 'conv-dm-grok-1',
      sourceMessageId: 'msg-p1c-1',
      dedupKey: lease.dedupKey,
      routeKey: ROUTE_KEY
    })

    const fakeClient = {
      listTranscriptEntries: vi.fn(async () => ({
        currentUpdatedSeq: '5',
        entries: [
          { entryId: 'echo_p1c', seq: '6', updatedSeq: '6', role: 'user', clientNonce: expectedMsgId, text: 'Need confirmation' },
          { entryId: 'asst_p1c', seq: '7', updatedSeq: '7', role: 'assistant', requestId: expectedMsgId, text: 'Confirmed reply text' }
        ]
      })),
      sendUserMessage: vi.fn(async () => ({ delivery: 1, echoEntryId: 'echo_p1c', requestId: expectedMsgId }))
    } as unknown as GrokConnectClient

    const watchReply = vi.fn(async () => {
      coordinator.shouldSuppressWatchAssistantEntry(
        'local-grok-acct',
        'agent_synth_42',
        {
          entryId: 'asst_p1c',
          seq: '7',
          updatedSeq: '7',
          role: 'assistant',
          kind: 'assistant',
          text: 'Confirmed reply text',
          createdAtMs: Date.now(),
          hasTimestamp: true,
          isStreaming: false,
          requestId: expectedMsgId
        },
        {
          accountId: 'local-grok-acct',
          agentId: 'agent_synth_42',
          sessionId: '',
          parsed: {
            entryId: 'asst_p1c',
            seq: '7',
            updatedSeq: '7',
            role: 'assistant',
            kind: 'assistant',
            text: 'Confirmed reply text',
            createdAtMs: Date.now(),
            hasTimestamp: true,
            isStreaming: false,
            requestId: expectedMsgId
          },
          resolvedMedia: undefined,
          toolsArr: undefined
        }
      )
      return {
        text: 'Confirmed reply text',
        messages: [{ messageId: 'grok_asst_p1c', text: 'Confirmed reply text' }],
        echoEntryId: 'echo_p1c'
      }
    })

    const exec = grokRelay(bindings, grants, {
      getClient: async () => fakeClient,
      watchReply: watchReply as never,
      coordinator
    })

    // 1. Complete execution -> Hub delivery NOT confirmed yet -> if settled(false), local display IS restored!
    const res1 = await exec(lease, new AbortController().signal, async () => undefined)
    expect(res1.outcome).toBe('completed')
    expect(restored).toEqual([])
    expect(coordinator.getSendLedgerEntry(expectedMsgId)?.state).toBe('accepted')
    if (res1.outcome === 'completed') {
      res1.onDeliverySettled?.(false)
    }
    expect(restored).toEqual(['Confirmed reply text'])

    // 2. When settled(true), ledger becomes 'completed' with assistantEntryIds (IDs only)
    coordinator.recordSendLedgerState({
      grokMessageId: expectedMsgId,
      hubId: ROUTE.hubId,
      accountId: ROUTE.accountId,
      routeKey: ROUTE_KEY,
      localAccountId: 'local-grok-acct',
      agentId: 'agent_synth_42',
      state: 'completed',
      echoEntryId: 'echo_p1c',
      assistantEntryIds: ['asst_p1c']
    })

    // 3. Retry on 'completed' ledger -> recovers reply from transcript WITHOUT re-sending!
    const sendSpy = vi.fn()
    const execRetry = grokRelay(bindings, grants, {
      getClient: async () =>
        ({
          sendUserMessage: sendSpy,
          listTranscriptEntries: fakeClient.listTranscriptEntries
        }) as unknown as GrokConnectClient,
      watchReply: vi.fn() as never,
      coordinator
    })
    const recovered = await execRetry(lease, new AbortController().signal, async () => undefined)
    expect(recovered).toMatchObject({
      outcome: 'completed',
      replyText: 'Confirmed reply text',
      sessionKind: 'main'
    })
    expect(sendSpy).not.toHaveBeenCalled()
  })

  it('P1-D & P2-6: lost sendUserMessage response queries getSendStatus (resumes or returns MAIN_SESSION_SEND_STATUS_UNKNOWN, never NODE_EXECUTION_FAILED); failed ledger also checks getSendStatus', async () => {
    const dir = makeDir()
    const { bindings, grants } = seedAuthorizedStore(dir)
    const coordinator = new GrokMainSessionCoordinator({ userDataDir: dir })

    // Case 1 (P1-D unknown): sendUserMessage throws network error -> getSendStatus also throws -> MAIN_SESSION_SEND_STATUS_UNKNOWN!
    const lease1 = makeMainLease({ sourceMessageId: 'msg-p1d-unk' })
    const getSendStatusFail = vi.fn(async () => {
      throw new Error('ECONNRESET')
    })
    const exec1 = grokRelay(bindings, grants, {
      getClient: async () =>
        ({
          listTranscriptEntries: vi.fn(async () => ({ currentUpdatedSeq: '1' })),
          sendUserMessage: vi.fn(async () => {
            throw new Error('socket hang up')
          }),
          getSendStatus: getSendStatusFail
        }) as unknown as GrokConnectClient,
      watchReply: vi.fn() as never,
      coordinator
    })
    const res1 = await exec1(lease1, new AbortController().signal, async () => undefined)
    expect(res1).toEqual({ outcome: 'failed', errorMessage: 'MAIN_SESSION_SEND_STATUS_UNKNOWN' })
    expect(getSendStatusFail).toHaveBeenCalledTimes(1)

    // Case 2 (P1-D accepted): sendUserMessage throws network error -> getSendStatus says ACCEPTED -> resumes watch!
    const lease2 = makeMainLease({ sourceMessageId: 'msg-p1d-acc' })
    const watch2 = vi.fn(async () => ({
      text: 'Recovered after dropped send response',
      messages: [{ messageId: 'grok_p1d', text: 'Recovered after dropped send response' }],
      echoEntryId: 'echo_p1d'
    }))
    const exec2 = grokRelay(bindings, grants, {
      getClient: async () =>
        ({
          listTranscriptEntries: vi.fn(async () => ({ currentUpdatedSeq: '1' })),
          sendUserMessage: vi.fn(async () => {
            throw new Error('socket hang up')
          }),
          getSendStatus: vi.fn(async () => ({ status: 'STATUS_ACCEPTED', echoEntryId: 'echo_p1d' }))
        }) as unknown as GrokConnectClient,
      watchReply: watch2 as never,
      coordinator
    })
    const res2 = await exec2(lease2, new AbortController().signal, async () => undefined)
    expect(res2).toMatchObject({
      outcome: 'completed',
      replyText: 'Recovered after dropped send response',
      sessionKind: 'main'
    })
    expect(watch2).toHaveBeenCalledTimes(1)

    // Case 3 (P2-6): ledger state is 'failed' -> MUST check getSendStatus instead of blindly resending!
    const lease3 = makeMainLease({ sourceMessageId: 'msg-p26-failed' })
    const msgId3 = computeDeterministicGrokMessageId({
      hubId: ROUTE.hubId,
      conversationId: 'conv-dm-grok-1',
      sourceMessageId: 'msg-p26-failed',
      dedupKey: lease3.dedupKey,
      routeKey: ROUTE_KEY
    })
    coordinator.recordSendLedgerState({
      grokMessageId: msgId3,
      hubId: ROUTE.hubId,
      accountId: ROUTE.accountId,
      routeKey: ROUTE_KEY,
      localAccountId: 'local-grok-acct',
      agentId: 'agent_synth_42',
      state: 'failed'
    })
    const send3 = vi.fn()
    const getStatus3 = vi.fn(async () => ({ status: 'UNDELIVERED' }))
    const exec3 = grokRelay(bindings, grants, {
      getClient: async () =>
        ({
          sendUserMessage: send3,
          getSendStatus: getStatus3
        }) as unknown as GrokConnectClient,
      watchReply: vi.fn() as never,
      coordinator
    })
    const res3 = await exec3(lease3, new AbortController().signal, async () => undefined)
    expect(res3).toEqual({ outcome: 'failed', errorMessage: 'MAIN_SESSION_SEND_STATUS_UNKNOWN' })
    expect(getStatus3).toHaveBeenCalledTimes(1)
    expect(send3).not.toHaveBeenCalled()
  })

  it('maps 401/403 GrokConnectError to auth_expired on authorized main-session turn', async () => {
    const dir = makeDir()
    const { bindings, grants } = seedAuthorizedStore(dir)
    const exec = grokRelay(bindings, grants, {
      getClient: async () => {
        throw new GrokConnectError(401, 'token expired', 'unauthenticated')
      }
    })
    const res = await exec(makeMainLease(), new AbortController().signal, async () => undefined)
    expect(res).toEqual({ outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED' })
  })

  it('RHEA-941 P2 #1: real onDeliverySettled(true) persists assistantEntryIds (distinct requestId) across reload for folding dedup & P1-C retry', async () => {
    const dir = makeDir()
    const { bindings, grants } = seedAuthorizedStore(dir)
    const coordinator = new GrokMainSessionCoordinator({ userDataDir: dir })
    const lease = makeMainLease({ sourceMessageId: 'msg-p21-distinct', prompt: 'Distinct requestId test' })
    const expectedMsgId = computeDeterministicGrokMessageId({
      hubId: ROUTE.hubId,
      conversationId: 'conv-dm-grok-1',
      sourceMessageId: 'msg-p21-distinct',
      dedupKey: lease.dedupKey,
      routeKey: ROUTE_KEY
    })

    const upstreamReqId = 'req_upstream_diff_from_msg_and_echo'
    const fakeClient = {
      listTranscriptEntries: vi.fn(async () => ({
        currentUpdatedSeq: '10',
        entries: [
          {
            entryId: 'echo_p21',
            seq: '11',
            updatedSeq: '11',
            role: 'user',
            clientNonce: expectedMsgId,
            requestId: upstreamReqId,
            text: 'Distinct requestId test'
          },
          {
            entryId: 'asst_p21_distinct',
            seq: '12',
            updatedSeq: '12',
            role: 'assistant',
            requestId: upstreamReqId,
            text: 'Distinct reply text'
          },
          {
            entryId: 'asst_official_other',
            seq: '13',
            updatedSeq: '13',
            role: 'assistant',
            requestId: 'req_official_separate',
            text: 'Official App reply'
          }
        ]
      })),
      sendUserMessage: vi.fn(async () => ({
        delivery: 1,
        echoEntryId: 'echo_p21',
        requestId: upstreamReqId
      }))
    } as unknown as GrokConnectClient

    const watchReply = vi.fn(
      async (
        _client: unknown,
        params: {
          onEntryObserved?: (entry: {
            role: 'user' | 'assistant'
            entryId: string
            requestId?: string
            isStreaming?: boolean
          }) => void
        }
      ) => {
        params.onEntryObserved?.({
          role: 'assistant',
          entryId: 'asst_p21_distinct',
          requestId: upstreamReqId,
          isStreaming: false
        })
        return {
          text: 'Distinct reply text',
          messages: [{ messageId: 'grok_asst_p21_distinct', text: 'Distinct reply text' }],
          echoEntryId: 'echo_p21'
        }
      }
    )

    const exec = grokRelay(bindings, grants, {
      getClient: async () => fakeClient,
      watchReply: watchReply as never,
      coordinator
    })

    const res = await exec(lease, new AbortController().signal, async () => undefined)
    expect(res.outcome).toBe('completed')
    // Exercise the REAL onDeliverySettled(true) settlement callback — no manual recordSendLedgerState!
    if (res.outcome === 'completed') {
      res.onDeliverySettled?.(true)
    }

    // Reload brand-new coordinator from disk and verify opaque assistantEntryIds persisted (zero text on disk!)
    const ledgerPath = join(dir, 'grok-main-send-ledger.json')
    const rawDisk = readFileSync(ledgerPath, 'utf8')
    expect(rawDisk).toContain('asst_p21_distinct')
    expect(rawDisk).not.toContain('Distinct reply text')
    expect(rawDisk).not.toContain('Distinct requestId test')

    const reloaded = new GrokMainSessionCoordinator({ userDataDir: dir })
    expect(reloaded.getSendLedgerEntry(expectedMsgId)).toMatchObject({
      state: 'completed',
      echoEntryId: 'echo_p21',
      assistantEntryIds: ['asst_p21_distinct']
    })

    // Exact dedup matches distinct-requestId assistant entry and NEVER hides unrelated official App entry!
    expect(
      reloaded.isDeliveredRelayTranscriptEntry('local-grok-acct', 'agent_synth_42', {
        role: 'assistant',
        kind: 'assistant',
        entryId: 'asst_p21_distinct',
        seq: '12',
        updatedSeq: '12',
        text: 'Distinct reply text',
        createdAtMs: Date.now(),
        hasTimestamp: true,
        isStreaming: false,
        requestId: upstreamReqId
      })
    ).toBe(true)
    expect(
      reloaded.isDeliveredRelayTranscriptEntry('local-grok-acct', 'agent_synth_42', {
        role: 'assistant',
        kind: 'assistant',
        entryId: 'asst_official_other',
        seq: '13',
        updatedSeq: '13',
        text: 'Official App reply',
        createdAtMs: Date.now(),
        hasTimestamp: true,
        isStreaming: false,
        requestId: 'req_official_separate'
      })
    ).toBe(false)

    // P1-C retry on reloaded coordinator recovers reply using persisted assistantEntryIds without resending!
    const sendSpy = vi.fn()
    const execRetry = grokRelay(bindings, grants, {
      getClient: async () =>
        ({
          sendUserMessage: sendSpy,
          listTranscriptEntries: fakeClient.listTranscriptEntries
        }) as unknown as GrokConnectClient,
      watchReply: vi.fn() as never,
      coordinator: reloaded
    })
    const recovered = await execRetry(lease, new AbortController().signal, async () => undefined)
    expect(recovered).toMatchObject({
      outcome: 'completed',
      replyText: 'Distinct reply text',
      sessionKind: 'main'
    })
    expect(sendSpy).not.toHaveBeenCalled()
  })

  it('RHEA-941 P2 #3 & P2 #7: fail-closed upstream interrupt (skips on unknown/throw/echo-only/following-user-turn and on main_session_key_removed)', async () => {
    // 1. getSendStatus throws -> ZERO InterruptGrokBotAgentRun
    for (const statusBehavior of [
      { label: 'throw', getSendStatus: vi.fn(async () => { throw new Error('rpc down') }) },
      { label: 'UNKNOWN', getSendStatus: vi.fn(async () => ({ status: 'UNKNOWN' })) },
      { label: 'echo_only', getSendStatus: vi.fn(async () => ({ echoEntryId: 'e_only' })) }
    ]) {
      const dir = makeDir()
      const { bindings, grants } = seedAuthorizedStore(dir)
      const coordinator = new GrokMainSessionCoordinator({ userDataDir: dir })
      const unary = vi.fn(async () => ({ interrupted: true }))
      const ac = new AbortController()
      const exec = grokRelay(bindings, grants, {
        getClient: async () =>
          ({
            unary,
            listTranscriptEntries: vi.fn(async () => ({ currentUpdatedSeq: '1' })),
            sendUserMessage: vi.fn(async () => ({ delivery: 1, echoEntryId: 'e_only' })),
            getSendStatus: statusBehavior.getSendStatus
          }) as unknown as GrokConnectClient,
        watchReply: vi.fn(async () => {
          ac.abort('user_cancelled')
          throw new DOMException('Aborted', 'AbortError')
        }) as never,
        coordinator
      })
      const res = await exec(makeMainLease(), ac.signal, async () => undefined)
      expect(res, statusBehavior.label).toEqual({
        outcome: 'cancelled',
        cancellationOutcome: 'local_wait_aborted'
      })
      expect(unary, statusBehavior.label).not.toHaveBeenCalled()
    }

    // 2. Subsequent user turn arrived in official App -> NEVER interrupt even if earlier streaming occurred!
    const dirNext = makeDir()
    const { bindings: bNext, grants: gNext } = seedAuthorizedStore(dirNext)
    const coordNext = new GrokMainSessionCoordinator({ userDataDir: dirNext })
    const unaryNext = vi.fn(async () => ({ interrupted: true }))
    const acNext = new AbortController()
    const execNext = grokRelay(bNext, gNext, {
      getClient: async () =>
        ({
          unary: unaryNext,
          listTranscriptEntries: vi.fn(async () => ({ currentUpdatedSeq: '1' })),
          sendUserMessage: vi.fn(async () => ({ delivery: 1, echoEntryId: 'e_turn1' })),
          getSendStatus: vi.fn(async () => ({ status: 'STATUS_RUNNING' }))
        }) as unknown as GrokConnectClient,
      watchReply: vi.fn(
        async (
          _c: unknown,
          params: {
            onDelta?: (d: { text: string; done: boolean }) => void
            onEntryObserved?: (e: { role: 'user' | 'assistant'; entryId: string; isFollowingUserTurn?: boolean }) => void
          }
        ) => {
          params.onDelta?.({ text: 'Turn 1 streaming', done: false })
          params.onEntryObserved?.({ role: 'user', entryId: 'user_turn_2', isFollowingUserTurn: true })
          acNext.abort('user_cancelled')
          throw new DOMException('Aborted', 'AbortError')
        }
      ) as never,
      coordinator: coordNext
    })
    const resNext = await execNext(makeMainLease(), acNext.signal, async () => undefined)
    expect(resNext).toEqual({ outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' })
    expect(unaryNext).not.toHaveBeenCalled()

    // 3. P2 #7: main_session_key_removed NEVER calls InterruptGrokBotAgentRun even while actively streaming!
    const dirRem = makeDir()
    const { bindings: bRem, grants: gRem } = seedAuthorizedStore(dirRem)
    const coordRem = new GrokMainSessionCoordinator({ userDataDir: dirRem })
    const unaryRem = vi.fn(async () => ({ interrupted: true }))
    const acRem = new AbortController()
    const execRem = grokRelay(bRem, gRem, {
      getClient: async () =>
        ({
          unary: unaryRem,
          listTranscriptEntries: vi.fn(async () => ({ currentUpdatedSeq: '1' })),
          sendUserMessage: vi.fn(async () => ({ delivery: 1, echoEntryId: 'e_rem' })),
          getSendStatus: vi.fn(async () => ({ status: 'STATUS_RUNNING' }))
        }) as unknown as GrokConnectClient,
      watchReply: vi.fn(
        async (_c: unknown, params: { onDelta?: (d: { text: string; done: boolean }) => void }) => {
          params.onDelta?.({ text: 'Still running...', done: false })
          acRem.abort('main_session_key_removed')
          throw new DOMException('Aborted', 'AbortError')
        }
      ) as never,
      coordinator: coordRem
    })
    const resRem = await execRem(makeMainLease(), acRem.signal, async () => undefined)
    expect(resRem).toEqual({ outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' })
    expect(unaryRem).not.toHaveBeenCalled()
  })

  it('RHEA-941 P2 #4: mid-send cancel/revoke probes getSendStatus, updates ledger if accepted, and interrupts only if running', async () => {
    // Case 1: Aborted during sendUserMessage, getSendStatus confirms STATUS_RUNNING -> updates ledger + interrupts!
    const dir1 = makeDir()
    const { bindings: b1, grants: g1 } = seedAuthorizedStore(dir1)
    const coord1 = new GrokMainSessionCoordinator({ userDataDir: dir1 })
    const lease1 = makeMainLease({ sourceMessageId: 'msg-p24-run' })
    const msgId1 = computeDeterministicGrokMessageId({
      hubId: ROUTE.hubId,
      conversationId: 'conv-dm-grok-1',
      sourceMessageId: 'msg-p24-run',
      dedupKey: lease1.dedupKey,
      routeKey: ROUTE_KEY
    })
    const unary1 = vi.fn(async () => ({ interrupted: true }))
    const ac1 = new AbortController()
    const exec1 = grokRelay(b1, g1, {
      getClient: async () =>
        ({
          unary: unary1,
          listTranscriptEntries: vi.fn(async () => ({ currentUpdatedSeq: '1' })),
          sendUserMessage: vi.fn(async () => {
            ac1.abort('user_cancelled')
            throw new DOMException('Aborted', 'AbortError')
          }),
          getSendStatus: vi.fn(async () => ({ status: 'STATUS_RUNNING', echoEntryId: 'echo_mid_run' }))
        }) as unknown as GrokConnectClient,
      watchReply: vi.fn() as never,
      coordinator: coord1
    })
    const res1 = await exec1(lease1, ac1.signal, async () => undefined)
    expect(res1).toEqual({ outcome: 'cancelled', cancellationOutcome: 'remote_interrupted' })
    expect(unary1).toHaveBeenCalledWith(
      'InterruptGrokBotAgentRun',
      { agent_id: 'agent_synth_42', session_id: '', reason: 'user_interrupt' },
      'grokbot',
      expect.anything()
    )
    expect(coord1.getSendLedgerEntry(msgId1)).toMatchObject({
      state: 'accepted',
      echoEntryId: 'echo_mid_run'
    })

    // Case 2: Aborted during sendUserMessage, getSendStatus returns ACCEPTED (not running) -> updates ledger, ZERO interrupt!
    const dir2 = makeDir()
    const { bindings: b2, grants: g2 } = seedAuthorizedStore(dir2)
    const coord2 = new GrokMainSessionCoordinator({ userDataDir: dir2 })
    const lease2 = makeMainLease({ sourceMessageId: 'msg-p24-acc' })
    const msgId2 = computeDeterministicGrokMessageId({
      hubId: ROUTE.hubId,
      conversationId: 'conv-dm-grok-1',
      sourceMessageId: 'msg-p24-acc',
      dedupKey: lease2.dedupKey,
      routeKey: ROUTE_KEY
    })
    const unary2 = vi.fn(async () => ({ interrupted: true }))
    const ac2 = new AbortController()
    const exec2 = grokRelay(b2, g2, {
      getClient: async () =>
        ({
          unary: unary2,
          listTranscriptEntries: vi.fn(async () => ({ currentUpdatedSeq: '1' })),
          sendUserMessage: vi.fn(async () => {
            ac2.abort('main_session_revoked')
            throw new DOMException('Aborted', 'AbortError')
          }),
          getSendStatus: vi.fn(async () => ({ status: 'ACCEPTED', echoEntryId: 'echo_mid_acc' }))
        }) as unknown as GrokConnectClient,
      watchReply: vi.fn() as never,
      coordinator: coord2
    })
    const res2 = await exec2(lease2, ac2.signal, async () => undefined)
    expect(res2).toEqual({ outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' })
    expect(unary2).not.toHaveBeenCalled()
    expect(coord2.getSendLedgerEntry(msgId2)).toMatchObject({
      state: 'accepted',
      echoEntryId: 'echo_mid_acc'
    })
  })

  it('RHEA-942 P2 #3: still interrupts when getSendStatus throws or returns UNKNOWN if local watch already observed active streaming for this turn', async () => {
    for (const statusCase of [
      { label: 'throw', getSendStatus: vi.fn(async () => { throw new Error('status rpc unavailable') }) },
      { label: 'UNKNOWN', getSendStatus: vi.fn(async () => ({ status: 'UNKNOWN' })) }
    ]) {
      const dir = makeDir()
      const { bindings, grants } = seedAuthorizedStore(dir)
      const coordinator = new GrokMainSessionCoordinator({ userDataDir: dir })
      const unary = vi.fn(async () => ({ interrupted: true }))
      const ac = new AbortController()
      const exec = grokRelay(bindings, grants, {
        getClient: async () =>
          ({
            unary,
            listTranscriptEntries: vi.fn(async () => ({ currentUpdatedSeq: '1' })),
            sendUserMessage: vi.fn(async () => ({ delivery: 1, echoEntryId: 'e_stream_1' })),
            getSendStatus: statusCase.getSendStatus
          }) as unknown as GrokConnectClient,
        watchReply: vi.fn(
          async (_c: unknown, params: { onDelta?: (d: { text: string; done: boolean }) => void }) => {
            params.onDelta?.({ text: 'Actively streaming partial reply...', done: false })
            ac.abort('user_cancelled')
            throw new DOMException('Aborted', 'AbortError')
          }
        ) as never,
        coordinator
      })
      const res = await exec(makeMainLease(), ac.signal, async () => undefined)
      expect(res, statusCase.label).toEqual({
        outcome: 'cancelled',
        cancellationOutcome: 'remote_interrupted'
      })
      expect(unary, statusCase.label).toHaveBeenCalledWith(
        'InterruptGrokBotAgentRun',
        { agent_id: 'agent_synth_42', session_id: '', reason: 'user_interrupt' },
        'grokbot',
        expect.anything()
      )
    }
  })
})
