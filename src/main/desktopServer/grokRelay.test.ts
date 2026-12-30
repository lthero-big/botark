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

    expect(res).toEqual({
      outcome: 'completed',
      replyText: 'Main session reply',
      sessionKind: 'main',
      acceptedAtMs: 1700_000_000_000
    })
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
    const fakeClient = { unary, listTranscriptEntries, sendUserMessage } as unknown as GrokConnectClient

    const ac = new AbortController()
    const watchReply = vi.fn(async () => {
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
      ac.abort()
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
})
