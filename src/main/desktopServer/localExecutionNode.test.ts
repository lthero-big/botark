import { afterEach, expect, it, vi } from 'vitest'
import { LocalRelayWorker, type IsolatedExecutor } from './localExecutionNode'
import type { PostExecutionNodeStatusParams, postCollabJob } from './hubTransport'

const params: PostExecutionNodeStatusParams = {
  endpointUrl: 'http://127.0.0.1:0', nodeId: 'node', platform: 'linux', status: 'online',
  accessToken: 'synthetic', displayName: 'node', exposedBotKeys: ['hub::meta-muse::acct::bot']
}

function setup(execute: IsolatedExecutor, cancel = false, accountId = 'acct') {
  vi.useFakeTimers()
  const lease = {
    leaseId: 'njl_001', dedupKey: 'a'.repeat(64), includesFullHistory: false, isolatedSessionMode: 'fresh_session',
    targetRoute: { hubId: 'hub', accountId, botId: 'bot', providerId: 'meta-muse' },
    leaseExpiresAtMs: Date.now() + 35000, timeoutMs: 60000, turnIndex: 1
  }
  const post = vi.fn<typeof postCollabJob>(async (_, action, body) => {
    if (action === 'claim') return { leases: [lease] }
    return { cancelRequested: cancel && body.phase === 'streaming' }
  })
  const worker = new LocalRelayWorker(new Map([['meta-muse', execute]]), post)
  worker.start(params, 'hub', 'acct')
  return { worker, post }
}

afterEach(() => vi.useRealTimers())

it('reports acceptance, renews and suppresses duplicate deliveries', async () => {
  const execute = vi.fn<IsolatedExecutor>(async (_, _signal, report) => {
    await report({ phase: 'accepted_by_platform', acceptedAtMs: Date.now() })
    await new Promise(resolve => setTimeout(resolve, 12000))
    return { outcome: 'completed', replyText: 'reply', providerSessionId: 'isolated' }
  })
  const { worker, post } = setup(execute)
  await vi.advanceTimersByTimeAsync(16000)
  worker.stop()
  expect(execute).toHaveBeenCalledOnce()
  expect(post.mock.calls.filter(call => call[2].phase === 'accepted_by_platform')).toHaveLength(2)
  expect(post).toHaveBeenCalledWith(params, 'complete', expect.objectContaining({ providerSessionId: 'isolated' }), 'njl_001')
})

it('interrupts the adapter and drops a late reply on cancellation', async () => {
  const { worker, post } = setup(async (_, signal, report) => {
    await report({ phase: 'streaming' })
    expect(signal.aborted).toBe(true)
    return { outcome: 'completed', replyText: 'late', providerSessionId: 'ignored' }
  }, true)
  await vi.advanceTimersByTimeAsync(1)
  worker.stop()
  expect(post).toHaveBeenCalledWith(params, 'complete', { outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' }, 'njl_001')
})

it('rejects a claim for a different account before calling any adapter', async () => {
  const execute = vi.fn<IsolatedExecutor>()
  const { worker, post } = setup(execute, false, 'wrong')
  await vi.advanceTimersByTimeAsync(1)
  worker.stop()
  expect(execute).not.toHaveBeenCalled()
  expect(post).toHaveBeenCalledOnce()
})

it('never uploads a local partition or cookie from an adapter reply', async () => {
  const { worker, post } = setup(async () => ({
    outcome: 'completed', replyText: 'persist:synthetic OSID=synthetic-cookie', providerSessionId: 'session'
  }))
  await vi.advanceTimersByTimeAsync(1)
  worker.stop()
  expect(post).toHaveBeenCalledWith(params, 'complete', { outcome: 'failed' }, 'njl_001')
  expect(JSON.stringify(post.mock.calls)).not.toContain('synthetic-cookie')
})
