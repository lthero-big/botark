import { afterEach, expect, it, vi } from 'vitest'
import type { SendGeminiWebMessageParams } from '../gemini-web/geminiWebClient'
import { LocalRelayWorker } from './localExecutionNode'
import { geminiRelay } from './geminiRelay'
import type { postCollabJob } from './hubTransport'

const send = vi.hoisted(() => vi.fn(async (p: SendGeminiWebMessageParams) => {
  p.onEvent({ type: 'stream', accountId: p.accountId, conversationId: p.conversationId,
    messageId: 'reply', sessionId: 'fresh-qa', text: 'QA result', done: true })
}))
vi.mock('../gemini-web/geminiWebClient', () => ({
  probeGeminiWebSession: async () => ({ signedIn: true }), sendAndStreamGeminiWebMessage: send
}))
afterEach(() => { vi.useRealTimers(); send.mockClear() })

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
    expect.objectContaining({ outcome: 'completed', providerSessionId: 'fresh-qa', replyText: 'QA result' })
  ])
})
