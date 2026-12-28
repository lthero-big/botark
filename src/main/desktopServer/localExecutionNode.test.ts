import { afterEach, expect, it, vi } from 'vitest'
import { LocalExecutionNodeManager, LocalRelayWorker, type IsolatedExecutor } from './localExecutionNode'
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

it('RHEA-759: handleHubEndpointChanged stops old-origin LocalRelayWorker immediately and re-heartbeats to new endpointUrl', async () => {
  let currentEndpoint = 'http://127.0.0.1:18852'
  const postedEndpoints: string[] = []
  const relayPolledEndpoints: string[] = []
  const relay = new LocalRelayWorker(
    new Map([['meta-muse', async () => ({ outcome: 'failed' })]]),
    async (p) => {
      relayPolledEndpoints.push(p.endpointUrl)
      return { leases: [] }
    }
  )
  const manager = new LocalExecutionNodeManager({
    relay,
    store: {
      getProfile: (hubId: string) =>
        hubId === 'hub-mig'
          ? {
              hubId: 'hub-mig',
              displayName: 'Hub',
              kind: 'standalone_hub',
              endpointUrl: currentEndpoint,
              domain: 'hub.local',
              allowIsolatedLoopback: currentEndpoint.startsWith('http://127.0.0.1'),
              pairingSource: 'manual',
              connectionState: 'connected',
              createdAtMs: 1,
              updatedAtMs: 1
            }
          : undefined,
      readSessionSecretForMain: async () => ({
        hubId: 'hub-mig',
        accountId: 'acct',
        namespaceKey: 'hub-mig::acct',
        deviceId: 'dev_1',
        deviceKeyFingerprint: 'fp_1',
        sessionId: 'sess_1',
        accessToken: 'synthetic_tok',
        accessExpiresAtMs: Date.now() + 60_000,
        scopes: ['sync:read'],
        updatedAtMs: 1
      })
    } as never,
    postStatus: async (p) => {
      postedEndpoints.push(p.endpointUrl)
      return {
        ok: true,
        latencyMs: 5,
        node: {
          hubId: 'hub-mig',
          accountId: 'acct',
          tenantId: 'tenant_1',
          ownerId: 'owner_1',
          nodeId: p.nodeId,
          displayName: p.displayName,
          platform: p.platform,
          status: p.status,
          exposedBotKeys: [...p.exposedBotKeys],
          lastHeartbeatAtMs: Date.now()
        }
      }
    }
  })

  await manager.configure({
    hubId: 'hub-mig',
    accountId: 'acct',
    enabled: true,
    exposedBotKeys: ['hub-mig::meta-muse::acct::bot']
  })
  expect(relay.isRunning()).toBe(true)
  expect(postedEndpoints).toEqual(['http://127.0.0.1:18852'])
  expect(relayPolledEndpoints).toEqual(['http://127.0.0.1:18852'])

  // Migrate endpointUrl and notify node manager
  currentEndpoint = 'https://bots.example.test'
  manager.handleHubEndpointChanged('hub-mig')
  // Wait for immediate re-heartbeat to settle
  await vi.waitFor(() => expect(postedEndpoints).toContain('https://bots.example.test'))
  await vi.waitFor(() => expect(relayPolledEndpoints).toContain('https://bots.example.test'))
  // Cleanup timer
  await manager.stop()
})
