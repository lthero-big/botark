import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { SendGeminiWebMessageParams } from '../gemini-web/geminiWebClient'
import { LocalRelayWorker } from './localExecutionNode'
import { geminiRelay } from './geminiRelay'
import { RelaySessionStore } from './relaySessionStore'
import type { postCollabJob } from './hubTransport'

const send = vi.hoisted(() => vi.fn(async (p: SendGeminiWebMessageParams) => {
  p.onEvent({ type: 'accepted', accountId: p.accountId, conversationId: p.conversationId,
    messageId: 'reply', sessionId: p.sessionId || 'fresh-qa' })
  p.onEvent({ type: 'stream', accountId: p.accountId, conversationId: p.conversationId,
    messageId: 'reply', sessionId: p.sessionId || 'fresh-qa', text: 'QA result', done: true })
}))
vi.mock('../gemini-web/geminiWebClient', () => ({
  probeGeminiWebSession: async () => ({ signedIn: true }), sendAndStreamGeminiWebMessage: send
}))
const tempDirs: string[] = []
afterEach(() => {
  vi.useRealTimers()
  send.mockClear()
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

it('binds only the approved fresh group lease and writes one reply without a DM session or local identifiers', async () => {
  vi.useFakeTimers()
  const key = 'hub::gemini-web::acct::public'
  const lease = {
    jobKind: 'group_chat_relay', leaseId: 'njl_001', dedupKey: 'b'.repeat(64), nodeId: 'node',
    deviceId: 'wrong', targetRouteKey: key, prompt: 'QA question',
    targetRoute: { hubId: 'hub', accountId: 'acct', providerId: 'gemini-web', botId: 'public' },
    includesFullHistory: false, isolatedSessionMode: 'fresh_session',
    leaseExpiresAtMs: Date.now() + 35000, timeoutMs: 60000
  }
  const post = vi.fn<typeof postCollabJob>(async (_, action) => action === 'claim' ? { leases: [{ ...lease }] } : { ok: true })
  const worker = new LocalRelayWorker(new Map([['gemini-web', geminiRelay(new Map([[key, 'private-partition']]))]]), post)
  worker.start({ nodeId: 'node', displayName: 'QA', platform: 'linux', endpointUrl: 'https://qa.invalid',
    accessToken: 'synthetic', status: 'online', exposedBotKeys: [key] }, 'hub', 'acct', 'device')
  await vi.advanceTimersByTimeAsync(100)
  lease.deviceId = 'device'
  lease.includesFullHistory = true
  await vi.advanceTimersByTimeAsync(2000)
  expect(send).not.toHaveBeenCalled()
  lease.includesFullHistory = false
  await vi.advanceTimersByTimeAsync(2000)
  await vi.dynamicImportSettled()
  await vi.advanceTimersByTimeAsync(4000)
  worker.stop()
  expect(send).toHaveBeenCalledOnce()
  const params = send.mock.calls[0]![0]
  expect(params.isolated).toBeInstanceOf(AbortController)
  expect(params.sessionId).toBeUndefined()
  expect(params.text).toBe('QA question')
  expect(JSON.stringify(post.mock.calls)).not.toContain('private-partition')
  expect(post.mock.calls.filter(c => c[1] === 'complete').map(c => c[2])).toEqual([
    expect.objectContaining({
      outcome: 'completed',
      providerSessionId: 'fresh-qa',
      replyText: 'QA result',
      acceptedAtMs: expect.any(Number)
    })
  ])
})

it('persists relayOwnedSessions across restart for turn 2 resume and rejects arbitrary external sessionId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botark-gem-relay-'))
  tempDirs.push(dir)
  const key = 'hub::gemini-web::acct::dm1'
  const store1 = new RelaySessionStore({ userDataDir: dir })
  store1.setBindings([{ routeKey: key, localAccountId: 'private-partition' }])
  const exec1 = geminiRelay(store1, store1)
  const baseLease = {
    jobKind: 'group_chat_relay' as const,
    jobPurpose: 'direct_dm' as const,
    conversationId: 'conv-dm-gem-1',
    leaseId: 'njl_010',
    runId: 'run_10',
    collabThreadId: 'conv-dm-gem-1',
    collabScopeKey: 'scope_10',
    dedupKey: 'd'.repeat(64),
    targetRoute: { hubId: 'hub', accountId: 'acct', providerId: 'gemini-web' as const, botId: 'dm1' },
    targetRouteKey: key,
    callerRoute: { hubId: 'hub', accountId: 'acct', providerId: 'gemini-web' as const, botId: 'dm1' },
    callerDisplayName: 'Owner',
    topicKey: 'dm',
    turnIndex: 1,
    isolatedSessionMode: 'fresh_session' as const,
    includesFullHistory: false as const,
    providerSessionId: null as string | null,
    collabProviderSessionId: null as string | null,
    systemPrefix: '',
    coreQuestion: 'Turn 1',
    prompt: 'Turn 1',
    authorizedExcerpts: [],
    leaseExpiresAtMs: Date.now() + 60_000,
    timeoutMs: 30_000
  }

  const beats: Array<{ phase: string; acceptedAtMs?: number }> = []
  const res1 = await exec1(baseLease, new AbortController().signal, async (p) => {
    beats.push({ phase: p.phase, acceptedAtMs: p.acceptedAtMs })
  })
  expect(res1).toMatchObject({
    outcome: 'completed',
    providerSessionId: 'fresh-qa',
    acceptedAtMs: expect.any(Number)
  })
  expect(beats.some((b) => b.phase === 'accepted_by_platform' && typeof b.acceptedAtMs === 'number')).toBe(true)

  // Reload persistent whitelist from disk (restart simulation)
  const store2 = new RelaySessionStore({ userDataDir: dir })
  const exec2 = geminiRelay(store2, store2)
  const res2 = await exec2(
    { ...baseLease, leaseId: 'njl_011', turnIndex: 2, prompt: 'Turn 2', providerSessionId: 'fresh-qa' },
    new AbortController().signal,
    async () => undefined
  )
  expect(res2).toMatchObject({ outcome: 'completed', providerSessionId: 'fresh-qa' })
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ sessionId: 'fresh-qa', relayOwnedSessionVerified: true })
  )

  // Unwhitelisted external sessionId MUST fail closed without calling send
  send.mockClear()
  const resForeign = await exec2(
    { ...baseLease, leaseId: 'njl_012', turnIndex: 2, prompt: 'Hijack', providerSessionId: 'c_old_private_history' },
    new AbortController().signal,
    async () => undefined
  )
  expect(resForeign).toEqual({ outcome: 'failed', errorMessage: 'RELAY_SESSION_NOT_OWNED' })
  expect(send).not.toHaveBeenCalled()
})
