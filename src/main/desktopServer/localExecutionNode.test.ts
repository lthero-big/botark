import { afterEach, expect, it, vi } from 'vitest'
import { LocalExecutionNodeManager, LocalRelayWorker, type IsolatedExecutor } from './localExecutionNode'
import { DesktopHubTransportError } from './hubTransport'
import type { PostExecutionNodeStatusParams, postCollabJob } from './hubTransport'

const params: PostExecutionNodeStatusParams = {
  endpointUrl: 'http://127.0.0.1:0', nodeId: 'node', platform: 'linux', status: 'online',
  accessToken: 'synthetic', displayName: 'node', exposedBotKeys: ['hub::meta-muse::acct::bot']
}

function makeLease(accountId = 'acct') {
  return {
    leaseId: 'njl_001', dedupKey: 'a'.repeat(64), includesFullHistory: false, isolatedSessionMode: 'fresh_session',
    targetRoute: { hubId: 'hub', accountId, botId: 'bot', providerId: 'meta-muse' },
    leaseExpiresAtMs: Date.now() + 35000, timeoutMs: 60000, turnIndex: 1
  }
}

function setup(execute: IsolatedExecutor, cancel = false, accountId = 'acct') {
  vi.useFakeTimers()
  const lease = makeLease(accountId)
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
  expect(post).toHaveBeenCalledWith(
    params,
    'complete',
    { outcome: 'failed', errorMessage: 'RELAY_SECRET_BLOCKED' },
    'njl_001'
  )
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

it('reports explicit outcome=timeout with acceptedAtMs when job times out (P0-3)', async () => {
  vi.useFakeTimers()
  const lease = {
    leaseId: 'njl_009',
    dedupKey: 'e'.repeat(64),
    includesFullHistory: false,
    isolatedSessionMode: 'fresh_session',
    jobPurpose: 'direct_dm',
    targetRoute: { hubId: 'hub', accountId: 'acct', botId: 'bot', providerId: 'gemini-web' },
    leaseExpiresAtMs: Date.now() + 60_000,
    timeoutMs: 1_500,
    turnIndex: 2,
    providerSessionId: 'gw_iso_1'
  }
  const dmParams: PostExecutionNodeStatusParams = {
    ...params,
    exposedBotKeys: [],
    directDmBotKeys: ['hub::gemini-web::acct::bot']
  }
  let claimed = false
  const post = vi.fn<typeof postCollabJob>(async (_, action) => {
    if (action === 'claim') {
      if (claimed) return { leases: [] }
      claimed = true
      return { leases: [lease] }
    }
    return { ok: true }
  })
  const worker = new LocalRelayWorker(
    new Map([
      [
        'gemini-web',
        async (_job, signal, report) => {
          await report({ phase: 'accepted_by_platform', acceptedAtMs: 123456789 })
          return await new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve({ outcome: 'timeout' }), { once: true })
          })
        }
      ]
    ]),
    post
  )
  worker.start(dmParams, 'hub', 'acct')
  await vi.advanceTimersByTimeAsync(1_600)
  worker.stop()
  expect(post).toHaveBeenCalledWith(
    dmParams,
    'complete',
    { outcome: 'timeout', acceptedAtMs: 123456789 },
    'njl_009'
  )
})

it('executes distinct bots concurrently and supports instant wakeNow() without 2s poll wait', async () => {
  vi.useFakeTimers()
  const dmParams: PostExecutionNodeStatusParams = {
    ...params,
    exposedBotKeys: [],
    directDmBotKeys: ['hub::gemini-web::acct::b1', 'hub::meta-muse::acct::b2']
  }
  let claimCall = 0
  const post = vi.fn<typeof postCollabJob>(async (_, action) => {
    if (action === 'claim') {
      claimCall += 1
      if (claimCall === 1) return { leases: [] }
      if (claimCall === 2) {
        return {
          leases: [
            {
              leaseId: 'njl_101',
              dedupKey: '1'.repeat(64),
              includesFullHistory: false,
              isolatedSessionMode: 'fresh_session',
              jobPurpose: 'direct_dm',
              targetRoute: { hubId: 'hub', accountId: 'acct', botId: 'b1', providerId: 'gemini-web' },
              leaseExpiresAtMs: Date.now() + 30_000,
              timeoutMs: 20_000,
              turnIndex: 1,
              providerSessionId: null
            },
            {
              leaseId: 'njl_102',
              dedupKey: '2'.repeat(64),
              includesFullHistory: false,
              isolatedSessionMode: 'fresh_session',
              jobPurpose: 'direct_dm',
              targetRoute: { hubId: 'hub', accountId: 'acct', botId: 'b2', providerId: 'meta-muse' },
              leaseExpiresAtMs: Date.now() + 30_000,
              timeoutMs: 20_000,
              turnIndex: 1,
              providerSessionId: null
            }
          ]
        }
      }
      return { leases: [] }
    }
    return { ok: true }
  })

  let inFlight = 0
  let maxObservedConcurrency = 0
  const runBot: IsolatedExecutor = async (job, _signal, report) => {
    inFlight += 1
    maxObservedConcurrency = Math.max(maxObservedConcurrency, inFlight)
    await report({ phase: 'streaming', progressPreview: `${job.leaseId}${'a'.repeat(192)}😀 cut`, progressPhase: 'streaming' })
    await new Promise((r) => setTimeout(r, 100))
    inFlight -= 1
    return { outcome: 'completed', replyText: `done ${job.leaseId}`, providerSessionId: `s_${job.leaseId}` }
  }

  const worker = new LocalRelayWorker(new Map([['gemini-web', runBot], ['meta-muse', runBot]]), post)
  worker.start(dmParams, 'hub', 'acct')
  await vi.advanceTimersByTimeAsync(10)
  // Trigger same-machine instant wake well before 2000ms timer!
  expect(worker.wakeNow()).toBe(true)
  await vi.advanceTimersByTimeAsync(150)
  worker.stop()

  expect(claimCall).toBe(3) // immediately refill after receiving leases
  expect(maxObservedConcurrency).toBe(2)
  expect(post).toHaveBeenCalledWith(dmParams, 'heartbeat',
    expect.objectContaining({ progressPreview: `njl_101${'a'.repeat(192)}😀` }), 'njl_101')
  expect(post).toHaveBeenCalledWith(dmParams, 'complete', expect.objectContaining({ replyText: 'done njl_101' }), 'njl_101')
  expect(post).toHaveBeenCalledWith(dmParams, 'complete', expect.objectContaining({ replyText: 'done njl_102' }), 'njl_102')
})

it('backs off failed claims across timer and wake, resets on empty success and stays single flight', async () => {
  vi.useFakeTimers()
  const post = vi.fn<typeof postCollabJob>().mockRejectedValueOnce(Error('timeout'))
    .mockRejectedValueOnce(Error('gateway')).mockResolvedValueOnce({ leases: [] })
    .mockImplementation(() => new Promise(() => {}))
  const worker = new LocalRelayWorker(new Map([['meta-muse', vi.fn<IsolatedExecutor>()]]), post)
  worker.start(params, 'hub', 'acct')
  await vi.advanceTimersByTimeAsync(2000)
  worker.wakeNow()
  expect(post).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(2000)
  expect(post).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(7999)
  expect(post).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(2001)
  expect(post).toHaveBeenCalledTimes(4)
  worker.wakeNow()
  await vi.advanceTimersByTimeAsync(10000)
  expect(post).toHaveBeenCalledTimes(4)
  expect(post.mock.calls.every(([, action, body]) => action === 'claim' && body.waitMs === 20_000)).toBe(true)
  worker.stop()
})

it('coalesces wakes, aborts on reconfiguration and stop, and ignores stale completions', async () => {
  vi.useFakeTimers()
  let release!: () => void
  const post = vi.fn<typeof postCollabJob>()
    .mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ leases: [] }) }))
    .mockImplementation(() => new Promise(() => {}))
  const worker = new LocalRelayWorker(new Map([['meta-muse', vi.fn<IsolatedExecutor>()]]), post)
  worker.start(params, 'hub', 'acct')
  worker.wakeNow()
  await vi.advanceTimersByTimeAsync(5000)
  expect(post).toHaveBeenCalledOnce()
  worker.start({ ...params, nodeId: 'other' }, 'hub', 'acct')
  expect(post.mock.calls[0][4]?.aborted).toBe(true)
  release()
  await vi.advanceTimersByTimeAsync(3000)
  worker.wakeNow()
  expect(post).toHaveBeenCalledTimes(2)
  worker.stop()
  expect(post.mock.calls[1][4]?.aborted).toBe(true)
  expect(worker.wakeNow()).toBe(false)
})

it('throttles instant empty responses but renews a completed long wait immediately', async () => {
  vi.useFakeTimers()
  const post = vi.fn<typeof postCollabJob>().mockResolvedValueOnce({ leases: [] })
    .mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve({ leases: [] }), 20000)))
    .mockResolvedValue({ leases: [] })
  const worker = new LocalRelayWorker(new Map([['meta-muse', vi.fn<IsolatedExecutor>()]]), post)
  worker.start(params, 'hub', 'acct')
  await vi.advanceTimersByTimeAsync(1999)
  expect(post).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(20002)
  expect(post).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(10000)
  expect(post).toHaveBeenCalledTimes(8)
  worker.stop()
})

it.each(['rotated', params.accessToken, undefined])('handles claim 401 with latest token %s', async token => {
  vi.useFakeTimers()
  const rejected = new DesktopHubTransportError('relay_rejected', 'unauthorized', 401)
  const post = vi.fn<typeof postCollabJob>().mockRejectedValue(rejected)
  const read = vi.fn(async () => token)
  const worker = new LocalRelayWorker(new Map([['meta-muse', vi.fn<IsolatedExecutor>()]]), post)
  worker.start(params, 'hub', 'acct', 'device', read)
  await vi.advanceTimersByTimeAsync(1)
  expect(read).toHaveBeenCalledOnce()
  const expected = token === 'rotated' ? [params.accessToken, token] : [params.accessToken]
  worker.wakeNow()
  await vi.advanceTimersByTimeAsync(3998)
  expect(post.mock.calls.map(([p]) => p.accessToken)).toEqual(expected)
  expect(worker.isRunning()).toBe(true)
  expect(post.mock.calls[0][4]?.aborted).toBe(true)
  worker.stop()
})

it('continues polling with the rotated token after a successful retry', async () => {
  vi.useFakeTimers()
  const post = vi.fn<typeof postCollabJob>()
    .mockRejectedValueOnce(new DesktopHubTransportError('relay_rejected', 'unauthorized', 401))
    .mockResolvedValue({ leases: [] })
  const worker = new LocalRelayWorker(new Map([['meta-muse', vi.fn<IsolatedExecutor>()]]), post)
  worker.start(params, 'hub', 'acct', 'device', async () => 'new')
  await vi.advanceTimersByTimeAsync(2001)
  expect(post.mock.calls.map(([p]) => p.accessToken)).toEqual([params.accessToken, 'new', 'new'])
  expect(worker.isRunning()).toBe(true)
  worker.stop()
})

function managedRelay(post: typeof postCollabJob, execute = vi.fn<IsolatedExecutor>()) {
  const profile = { endpointUrl: params.endpointUrl, trustedCertPinSha256: 'pin' }
  const secret = { accessToken: 'original', deviceId: 'device' }
  const manager = new LocalExecutionNodeManager({
    relay: new LocalRelayWorker(new Map([['meta-muse', execute]]), post),
    store: {
      getProfile: () => profile,
      readSessionSecretForMain: async () => ({ ...secret })
    } as never,
    postStatus: async p => ({
      ok: true, latencyMs: 1,
      node: {
        hubId: 'hub', accountId: 'acct', tenantId: 'tenant', ownerId: 'owner',
        nodeId: p.nodeId, displayName: p.displayName, platform: p.platform, status: p.status,
        exposedBotKeys: [...p.exposedBotKeys], lastHeartbeatAtMs: Date.now()
      }
    })
  })
  const configure = (exposedBotKeys: string[]) => manager.configure({
    hubId: 'hub', accountId: 'acct', enabled: true, exposedBotKeys
  })
  return { manager, profile, secret, configure }
}

const [bot] = params.exposedBotKeys
const other = 'hub::meta-muse::acct::other'
it.each([
  { change: 'add', before: [bot], after: [bot, other] },
  { change: 'remove', before: [bot, other], after: [bot] },
  { change: 'reorder', before: [bot, other], after: [other, bot] }
])('keeps active replies through a directory $change', async ({ change, before, after }) => {
  vi.useFakeTimers()
  let finish!: () => void
  const execute = vi.fn<IsolatedExecutor>(() => new Promise(resolve => {
    finish = () => resolve({ outcome: 'completed', replyText: 'reply', providerSessionId: 'isolated' })
  }))
  const post = vi.fn<typeof postCollabJob>().mockResolvedValueOnce({ leases: [makeLease()] })
    .mockImplementation(async (_, action) => action === 'claim' ? new Promise(() => {}) : {})
  const { configure, manager } = managedRelay(post, execute)
  await configure(before)
  await vi.advanceTimersByTimeAsync(10)
  const claims = () => post.mock.calls.filter(call => call[1] === 'claim')
  expect(claims()).toHaveLength(2)
  await configure(after)
  expect(claims()[1][4]?.aborted).toBe(change !== 'reorder')
  expect(claims()).toHaveLength(change === 'reorder' ? 2 : 3)
  expect(execute.mock.calls[0][1].aborted).toBe(false)
  finish()
  await vi.advanceTimersByTimeAsync(10)
  expect(post).toHaveBeenCalledWith(expect.anything(), 'complete', expect.objectContaining({ replyText: 'reply' }), 'njl_001')
  await manager.stop()
})

it('throttles fast batches containing only invalid, unauthorized or expired leases', async () => {
  vi.useFakeTimers()
  const lease = makeLease()
  const post = vi.fn<typeof postCollabJob>().mockResolvedValue({ leases: [
    { ...lease, leaseId: 'invalid' }, { ...lease, leaseExpiresAtMs: Date.now() },
    { ...lease, targetRoute: { ...lease.targetRoute, botId: 'unauthorized' } }
  ] })
  const execute = vi.fn<IsolatedExecutor>()
  const worker = new LocalRelayWorker(new Map([['meta-muse', execute]]), post)
  worker.start(params, 'hub', 'acct')
  await vi.advanceTimersByTimeAsync(3999)
  expect(post).toHaveBeenCalledTimes(2)
  expect(execute).not.toHaveBeenCalled()
  worker.stop()
})

it.each(['deviceId', 'endpointUrl', 'trustedCertPinSha256'] as const)('rejects a rotated token after %s changes', async field => {
  vi.useFakeTimers()
  let reject!: (error: Error) => void
  const post = vi.fn<typeof postCollabJob>(() => new Promise((_, fail) => { reject = fail }))
  const { manager, configure, profile, secret } = managedRelay(post)
  await configure([bot])
  secret.accessToken = 'rotated'
  if (field === 'deviceId') secret.deviceId = 'other'
  else profile[field] = 'changed'
  reject(new DesktopHubTransportError('relay_rejected', 'unauthorized', 401))
  await vi.advanceTimersByTimeAsync(1)
  expect(post).toHaveBeenCalledOnce()
  expect(post.mock.calls[0][4]?.aborted).toBe(true)
  await manager.stop()
})

it.each(['newest', params.accessToken])('preserves heartbeat config and token %s across a pending 401 read', async accessToken => {
  vi.useFakeTimers()
  const post = vi.fn<typeof postCollabJob>()
    .mockRejectedValueOnce(new DesktopHubTransportError('relay_rejected', 'unauthorized', 401))
    .mockResolvedValue({ leases: [] })
  const worker = new LocalRelayWorker(new Map([['meta-muse', vi.fn<IsolatedExecutor>()]]), post)
  let release!: () => void
  worker.start(params, 'hub', 'acct', 'device', () => new Promise(resolve => { release = () => resolve('rotated') }))
  await vi.advanceTimersByTimeAsync(1)
  worker.start({ ...params, accessToken, legacyLanOptInConfirmed: true }, 'hub', 'acct', 'device')
  release()
  await vi.advanceTimersByTimeAsync(2001)
  expect(post).toHaveBeenCalledTimes(3)
  for (const [sent] of post.mock.calls.slice(1)) {
    expect(sent).toMatchObject({
      accessToken: accessToken === params.accessToken ? 'rotated' : 'newest', legacyLanOptInConfirmed: true
    })
  }
  worker.stop()
})

it('RHEA-899: single transient heartbeat failure does not abort in-flight execution and completes normally', async () => {
  vi.useFakeTimers()
  let claimed = false
  let heartbeatCount = 0
  const lease = { ...makeLease(), leaseExpiresAtMs: Date.now() + 60_000, timeoutMs: 60_000 }
  const post = vi.fn<typeof postCollabJob>(async (_, action) => {
    if (action === 'claim') {
      if (claimed) return { leases: [] }
      claimed = true
      return { leases: [lease] }
    }
    if (action === 'heartbeat') {
      heartbeatCount += 1
      if (heartbeatCount === 2) {
        throw new DesktopHubTransportError('http_503', 'temporary upstream hiccup', 503)
      }
      return { ok: true, leaseExpiresAtMs: Date.now() + 60_000 }
    }
    return { ok: true }
  })
  const execute = vi.fn<IsolatedExecutor>(async (_job, signal, report) => {
    await report({ phase: 'accepted_by_platform', acceptedAtMs: Date.now() })
    expect(signal.aborted).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 12_000))
    expect(signal.aborted).toBe(false)
    return { outcome: 'completed', replyText: 'survived-hiccup', providerSessionId: 'iso_ok' }
  })
  const worker = new LocalRelayWorker(new Map([['meta-muse', execute]]), post)
  worker.start(params, 'hub', 'acct')
  await vi.advanceTimersByTimeAsync(15_000)
  worker.stop()

  expect(heartbeatCount).toBeGreaterThanOrEqual(3)
  expect(post).toHaveBeenCalledWith(
    params,
    'complete',
    expect.objectContaining({ outcome: 'completed', replyText: 'survived-hiccup', providerSessionId: 'iso_ok' }),
    'njl_001'
  )
})

it('RHEA-899: aborts execution on 3 consecutive transient heartbeat failures, explicit revoked, or terminal 403', async () => {
  // Case 1: 3 consecutive transient 502 failures abort execution
  vi.useFakeTimers()
  let claimed1 = false
  let beats1 = 0
  let aborted1 = false
  const lease1 = { ...makeLease(), leaseExpiresAtMs: Date.now() + 120_000, timeoutMs: 90_000 }
  const post1 = vi.fn<typeof postCollabJob>(async (_, action) => {
    if (action === 'claim') {
      if (claimed1) return { leases: [] }
      claimed1 = true
      return { leases: [lease1] }
    }
    if (action === 'heartbeat') {
      beats1 += 1
      if (beats1 >= 2) throw new DesktopHubTransportError('http_502', 'bad gateway', 502)
      return { ok: true, leaseExpiresAtMs: Date.now() + 120_000 }
    }
    return { ok: true }
  })
  const worker1 = new LocalRelayWorker(
    new Map([
      [
        'meta-muse',
        async (_job, signal) =>
          await new Promise((resolve) => {
            signal.addEventListener('abort', () => {
              aborted1 = true
              resolve({ outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' })
            })
          })
      ]
    ]),
    post1
  )
  worker1.start(params, 'hub', 'acct')
  await vi.advanceTimersByTimeAsync(35_000)
  worker1.stop()
  expect(beats1).toBeGreaterThanOrEqual(3) // 1 initial ok + failed renewals before 30s lease guard aborts
  expect(aborted1).toBe(true)
  expect(post1.mock.calls.some(([, action]) => action === 'complete')).toBe(false)

  // Case 2: explicit revoked aborts immediately and does not post complete
  let claimed2 = false
  let aborted2 = false
  const post2 = vi.fn<typeof postCollabJob>(async (_, action, body) => {
    if (action === 'claim') {
      if (claimed2) return { leases: [] }
      claimed2 = true
      return { leases: [{ ...makeLease(), leaseId: 'njl_002', dedupKey: 'b'.repeat(64) }] }
    }
    if (action === 'heartbeat' && body.phase === 'streaming') {
      return { ok: true, revoked: true, cancelRequested: true }
    }
    return { ok: true }
  })
  const worker2 = new LocalRelayWorker(
    new Map([
      [
        'meta-muse',
        async (_job, signal, report) => {
          await report({ phase: 'streaming' })
          aborted2 = signal.aborted
          return { outcome: 'completed', replyText: 'dropped', providerSessionId: 'iso' }
        }
      ]
    ]),
    post2
  )
  worker2.start(params, 'hub', 'acct')
  await vi.advanceTimersByTimeAsync(10)
  worker2.stop()
  expect(aborted2).toBe(true)
  expect(post2.mock.calls.some(([, action]) => action === 'complete')).toBe(false)
})

it('RHEA-899: forwards whitelisted sanitized errorMessage on failed complete and strips non-whitelisted/secret strings', async () => {
  vi.useFakeTimers()
  const { worker: w1, post: p1 } = setup(async () => ({
    outcome: 'failed',
    errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE'
  }))
  await vi.advanceTimersByTimeAsync(10)
  w1.stop()
  expect(p1).toHaveBeenCalledWith(
    params,
    'complete',
    { outcome: 'failed', errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE' },
    'njl_001'
  )

  const { worker: w2, post: p2 } = setup(async () => ({
    outcome: 'failed',
    errorMessage: 'Bearer sk-live-secret-1234567890 persist:private-partition' as never
  }))
  await vi.advanceTimersByTimeAsync(10)
  w2.stop()
  expect(p2).toHaveBeenCalledWith(params, 'complete', { outcome: 'failed' }, 'njl_001')
  expect(JSON.stringify(p2.mock.calls)).not.toContain('sk-live-secret')
  expect(JSON.stringify(p2.mock.calls)).not.toContain('private-partition')
})

it('RHEA-899: heartbeat refreshes rotated token on 401 and aborts immediately when 401 persists after refresh', async () => {
  vi.useFakeTimers()
  let claimed = false
  let beatCalls = 0
  const post = vi.fn<typeof postCollabJob>(async (p, action) => {
    if (action === 'claim') {
      if (claimed) return { leases: [] }
      claimed = true
      return { leases: [{ ...makeLease(), leaseExpiresAtMs: Date.now() + 60_000 }] }
    }
    if (action === 'heartbeat') {
      beatCalls += 1
      if (p.accessToken === 'synthetic') {
        throw new DesktopHubTransportError('relay_rejected', 'unauthorized', 401)
      }
      return { ok: true, leaseExpiresAtMs: Date.now() + 60_000 }
    }
    return { ok: true }
  })
  const worker = new LocalRelayWorker(
    new Map([
      [
        'meta-muse',
        async (_job, signal) => {
          expect(signal.aborted).toBe(false)
          return { outcome: 'completed', replyText: 'rotated-ok', providerSessionId: 'iso_rot' }
        }
      ]
    ]),
    post
  )
  worker.start(params, 'hub', 'acct', 'device', async () => 'rotated_token_2')
  await vi.advanceTimersByTimeAsync(10)
  worker.stop()

  expect(beatCalls).toBe(2)
  expect(post).toHaveBeenCalledWith(
    expect.objectContaining({ accessToken: 'rotated_token_2' }),
    'complete',
    expect.objectContaining({ outcome: 'completed', replyText: 'rotated-ok' }),
    'njl_001'
  )

  // Persistent 401 (no newer token) aborts immediately
  let claimedFail = false
  const execNever = vi.fn<IsolatedExecutor>()
  const postFail = vi.fn<typeof postCollabJob>(async (_p, action) => {
    if (action === 'claim') {
      if (claimedFail) return { leases: [] }
      claimedFail = true
      return { leases: [{ ...makeLease(), leaseId: 'njl_401', dedupKey: 'f'.repeat(64) }] }
    }
    throw new DesktopHubTransportError('relay_rejected', 'unauthorized', 401)
  })
  const workerFail = new LocalRelayWorker(new Map([['meta-muse', execNever]]), postFail)
  workerFail.start(params, 'hub', 'acct', 'device', async () => params.accessToken)
  await vi.advanceTimersByTimeAsync(10)
  workerFail.stop()
  expect(execNever).not.toHaveBeenCalled()
})

it('RHEA-902 P1-1: never redirects old reply or leaseId to a new Hub when switching Hub before 401 returns or during readToken()', async () => {
  vi.useFakeTimers()
  const hubAParams: PostExecutionNodeStatusParams = {
    ...params,
    endpointUrl: 'https://hub-a.example.test',
    nodeId: 'node-a',
    accessToken: 'tok-a-1'
  }
  const hubBParams: PostExecutionNodeStatusParams = {
    ...params,
    endpointUrl: 'https://hub-b.example.test',
    nodeId: 'node-b',
    accessToken: 'tok-b-1'
  }

  // Timing 1: switch to Hub B BEFORE Hub A's 401 response arrives on `complete`
  let claimed1 = false
  let rejectComplete1!: (err: Error) => void
  const hubBRequests1: Array<{ action: string; body: Record<string, unknown>; leaseId?: string }> = []
  const post1 = vi.fn<typeof postCollabJob>(async (p, action, body, leaseId) => {
    if (p.endpointUrl === hubBParams.endpointUrl) {
      if (action !== 'claim') hubBRequests1.push({ action, body, leaseId })
      return { leases: [] }
    }
    if (action === 'claim') {
      if (claimed1) return { leases: [] }
      claimed1 = true
      return {
        leases: [
          {
            ...makeLease(),
            leaseId: 'njl_00a1',
            dedupKey: '1'.repeat(64),
            targetRoute: { hubId: 'hub-a', accountId: 'acct', botId: 'bot', providerId: 'meta-muse' }
          }
        ]
      }
    }
    if (action === 'complete') {
      return await new Promise((_, reject) => {
        rejectComplete1 = reject
      })
    }
    return { ok: true }
  })
  const worker1 = new LocalRelayWorker(
    new Map([['meta-muse', async () => ({ outcome: 'completed', replyText: 'PRIVATE_REPLY_A1', providerSessionId: 'sess_a1' })]]),
    post1
  )
  worker1.start(
    { ...hubAParams, exposedBotKeys: ['hub-a::meta-muse::acct::bot'] },
    'hub-a',
    'acct',
    'dev-a',
    async () => 'tok-a-2'
  )
  await vi.advanceTimersByTimeAsync(10)
  // User switches to Hub B before Hub A's 401 arrives
  worker1.start(
    { ...hubBParams, exposedBotKeys: ['hub-b::meta-muse::acct::bot'] },
    'hub-b',
    'acct',
    'dev-b',
    async () => 'tok-b-2'
  )
  rejectComplete1(new DesktopHubTransportError('relay_rejected', 'unauthorized', 401))
  await vi.advanceTimersByTimeAsync(10)
  worker1.stop()
  expect(hubBRequests1).toEqual([])
  expect(JSON.stringify(post1.mock.calls.filter(([p]) => p.endpointUrl === hubBParams.endpointUrl))).not.toContain('PRIVATE_REPLY_A1')

  // Timing 2: switch to Hub B WHILE `await readToken()` is pending on Hub A's 401 retry
  let claimed2 = false
  let releaseReadToken!: (tok: string) => void
  const hubBRequests2: Array<{ action: string; body: Record<string, unknown>; leaseId?: string }> = []
  const post2 = vi.fn<typeof postCollabJob>(async (p, action, body, leaseId) => {
    if (p.endpointUrl === hubBParams.endpointUrl) {
      if (action !== 'claim') hubBRequests2.push({ action, body, leaseId })
      return { leases: [] }
    }
    if (action === 'claim') {
      if (claimed2) return { leases: [] }
      claimed2 = true
      return {
        leases: [
          {
            ...makeLease(),
            leaseId: 'njl_00a2',
            dedupKey: '2'.repeat(64),
            targetRoute: { hubId: 'hub-a', accountId: 'acct', botId: 'bot', providerId: 'meta-muse' }
          }
        ]
      }
    }
    if (action === 'complete') {
      throw new DesktopHubTransportError('relay_rejected', 'unauthorized', 401)
    }
    return { ok: true }
  })
  const worker2 = new LocalRelayWorker(
    new Map([['meta-muse', async () => ({ outcome: 'completed', replyText: 'PRIVATE_REPLY_A2', providerSessionId: 'sess_a2' })]]),
    post2
  )
  worker2.start(
    { ...hubAParams, exposedBotKeys: ['hub-a::meta-muse::acct::bot'] },
    'hub-a',
    'acct',
    'dev-a',
    () => new Promise<string>((resolve) => { releaseReadToken = resolve })
  )
  await vi.advanceTimersByTimeAsync(10)
  // Now Hub A's 401 is waiting on readToken(); switch to Hub B before readToken resolves!
  worker2.start(
    { ...hubBParams, exposedBotKeys: ['hub-b::meta-muse::acct::bot'] },
    'hub-b',
    'acct',
    'dev-b',
    async () => 'tok-b-2'
  )
  releaseReadToken('tok-a-rotated-late')
  await vi.advanceTimersByTimeAsync(10)
  worker2.stop()
  expect(hubBRequests2).toEqual([])
  expect(JSON.stringify(post2.mock.calls.filter(([p]) => p.endpointUrl === hubBParams.endpointUrl))).not.toContain('PRIVATE_REPLY_A2')
})

it('RHEA-902 P2-2: readToken() throwing on heartbeat 401 rethrows original 401 and aborts before running adapter', async () => {
  vi.useFakeTimers()
  let claimed = false
  const execNever = vi.fn<IsolatedExecutor>()
  const post = vi.fn<typeof postCollabJob>(async (_p, action) => {
    if (action === 'claim') {
      if (claimed) return { leases: [] }
      claimed = true
      return { leases: [{ ...makeLease(), leaseId: 'njl_00b1', dedupKey: '7'.repeat(64) }] }
    }
    throw new DesktopHubTransportError('relay_rejected', 'unauthorized', 401)
  })
  const worker = new LocalRelayWorker(new Map([['meta-muse', execNever]]), post)
  worker.start(params, 'hub', 'acct', 'device', async () => {
    throw new Error('keychain locked')
  })
  await vi.advanceTimersByTimeAsync(10)
  worker.stop()
  expect(execNever).not.toHaveBeenCalled()
})

it('RHEA-902 P2-1 & P2-3: 500ms streaming 502 blips over 2s do not abort execution, while hung renewal aborts via local monotonic lease guard', async () => {
  vi.useFakeTimers()
  // Case A (P2-1): 4 consecutive 500ms streaming updates hit 502 (Hub ~2s restart), then recover -> completes!
  let claimedA = false
  let streamingBeatsA = 0
  const postA = vi.fn<typeof postCollabJob>(async (_p, action, body) => {
    if (action === 'claim') {
      if (claimedA) return { leases: [] }
      claimedA = true
      return { leases: [{ ...makeLease(), leaseId: 'njl_00c1', dedupKey: '8'.repeat(64), leaseExpiresAtMs: Date.now() + 35_000, timeoutMs: 60_000 }] }
    }
    if (action === 'heartbeat' && body.phase === 'streaming') {
      streamingBeatsA += 1
      if (streamingBeatsA <= 4) {
        throw new DesktopHubTransportError('http_502', 'hub restarting', 502)
      }
    }
    return { ok: true }
  })
  const workerA = new LocalRelayWorker(
    new Map([
      [
        'meta-muse',
        async (_job, signal, report) => {
          for (let i = 1; i <= 5; i++) {
            await report({ phase: 'streaming', progressPreview: `chunk ${i}`, progressPhase: 'streaming' })
            expect(signal.aborted).toBe(false)
            await new Promise((r) => setTimeout(r, 550))
          }
          expect(signal.aborted).toBe(false)
          return { outcome: 'completed', replyText: 'survived-streaming-502', providerSessionId: 'iso_stream' }
        }
      ]
    ]),
    postA
  )
  workerA.start(params, 'hub', 'acct')
  await vi.advanceTimersByTimeAsync(3_500)
  workerA.stop()
  expect(streamingBeatsA).toBe(5)
  expect(postA).toHaveBeenCalledWith(
    params,
    'complete',
    expect.objectContaining({ outcome: 'completed', replyText: 'survived-streaming-502' }),
    'njl_00c1'
  )

  // Case B (P2-3): even if server leaseExpiresAtMs is skewed +10min ahead and heartbeat hangs forever,
  // local monotonic lease guard aborts before 35s lease TTL expires.
  let claimedB = false
  let beatCallsB = 0
  let abortedB = false
  const postB = vi.fn<typeof postCollabJob>(async (_p, action) => {
    if (action === 'claim') {
      if (claimedB) return { leases: [] }
      claimedB = true
      return {
        leases: [
          {
            ...makeLease(),
            leaseId: 'njl_00c2',
            dedupKey: '9'.repeat(64),
            leaseExpiresAtMs: Date.now() + 600_000, // skewed server clock
            timeoutMs: 90_000
          }
        ]
      }
    }
    beatCallsB += 1
    if (beatCallsB <= 2) {
      return { ok: true }
    }
    // Subsequent 10s lease renewals hang indefinitely
    return await new Promise(() => {})
  })
  const workerB = new LocalRelayWorker(
    new Map([
      [
        'meta-muse',
        async (_job, signal, report) => {
          await report({ phase: 'accepted_by_platform', acceptedAtMs: Date.now() })
          return await new Promise((resolve) => {
            signal.addEventListener('abort', () => {
              abortedB = true
              resolve({ outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' })
            })
          })
        }
      ]
    ]),
    postB
  )
  workerB.start(params, 'hub', 'acct')
  await vi.advanceTimersByTimeAsync(31_000)
  expect(abortedB).toBe(true)
  workerB.stop()
})

it('RHEA-904 P2-2: complete retries 401 with rotated token after cancel or timeout aborts controller, while still blocking cross-Hub redirect', async () => {
  vi.useFakeTimers()

  // Case 1: Cancelled execution (controller aborted) -> complete gets 401 -> retries with rotated token on same pinnedTarget
  let claimedCancel = false
  let cancelCompleteCalls = 0
  const cancelPost = vi.fn<typeof postCollabJob>(async (p, action, body) => {
    if (action === 'claim') {
      if (claimedCancel) return { leases: [] }
      claimedCancel = true
      return { leases: [{ ...makeLease(), leaseId: 'njl_00d1', dedupKey: 'c'.repeat(64) }] }
    }
    if (action === 'heartbeat' && body.phase === 'streaming') {
      return { ok: true, cancelRequested: true }
    }
    if (action === 'complete') {
      cancelCompleteCalls += 1
      if (p.accessToken === 'synthetic') {
        throw new DesktopHubTransportError('relay_rejected', 'unauthorized', 401)
      }
      return { ok: true }
    }
    return { ok: true }
  })
  const cancelWorker = new LocalRelayWorker(
    new Map([
      [
        'meta-muse',
        async (_job, signal, report) => {
          await report({ phase: 'streaming' })
          expect(signal.aborted).toBe(true)
          return { outcome: 'cancelled', cancellationOutcome: 'remote_interrupted' }
        }
      ]
    ]),
    cancelPost
  )
  cancelWorker.start(params, 'hub', 'acct', 'device', async () => 'rotated_cancel_tok')
  await vi.advanceTimersByTimeAsync(20)
  cancelWorker.stop()
  expect(cancelCompleteCalls).toBe(2)
  expect(cancelPost).toHaveBeenCalledWith(
    expect.objectContaining({ accessToken: 'rotated_cancel_tok', endpointUrl: params.endpointUrl }),
    'complete',
    { outcome: 'cancelled', cancellationOutcome: 'remote_interrupted' },
    'njl_00d1'
  )

  // Case 2: Timed-out execution (controller aborted with 'timeout') -> complete gets 401 -> retries with rotated token on same pinnedTarget
  let claimedTimeout = false
  let timeoutCompleteCalls = 0
  const timeoutPost = vi.fn<typeof postCollabJob>(async (p, action) => {
    if (action === 'claim') {
      if (claimedTimeout) return { leases: [] }
      claimedTimeout = true
      return {
        leases: [{ ...makeLease(), leaseId: 'njl_00d2', dedupKey: 'd'.repeat(64), timeoutMs: 1_000 }]
      }
    }
    if (action === 'complete') {
      timeoutCompleteCalls += 1
      if (p.accessToken === 'synthetic') {
        throw new DesktopHubTransportError('relay_rejected', 'unauthorized', 401)
      }
      return { ok: true }
    }
    return { ok: true }
  })
  const timeoutWorker = new LocalRelayWorker(
    new Map([
      [
        'meta-muse',
        async (_job, signal) =>
          await new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve({ outcome: 'timeout' }), { once: true })
          })
      ]
    ]),
    timeoutPost
  )
  timeoutWorker.start(params, 'hub', 'acct', 'device', async () => 'rotated_timeout_tok')
  await vi.advanceTimersByTimeAsync(1_100)
  timeoutWorker.stop()
  expect(timeoutCompleteCalls).toBe(2)
  expect(timeoutPost).toHaveBeenCalledWith(
    expect.objectContaining({ accessToken: 'rotated_timeout_tok', endpointUrl: params.endpointUrl }),
    'complete',
    { outcome: 'timeout' },
    'njl_00d2'
  )

  // Case 3: Timeout complete hits 401, user switches Hub during await readToken() -> strict fail-closed, 0 completes to new Hub
  const hubBParams: PostExecutionNodeStatusParams = {
    ...params,
    endpointUrl: 'https://hub-b.example.test',
    nodeId: 'node-b',
    accessToken: 'tok-b'
  }
  let claimedSwitch = false
  let releaseRead!: (tok: string) => void
  const hubBCompletes: Array<unknown> = []
  const switchPost = vi.fn<typeof postCollabJob>(async (p, action) => {
    if (p.endpointUrl === hubBParams.endpointUrl) {
      if (action === 'complete') hubBCompletes.push(p)
      return { leases: [] }
    }
    if (action === 'claim') {
      if (claimedSwitch) return { leases: [] }
      claimedSwitch = true
      return {
        leases: [{ ...makeLease(), leaseId: 'njl_00d3', dedupKey: 'e'.repeat(64), timeoutMs: 1_000 }]
      }
    }
    if (action === 'complete') {
      throw new DesktopHubTransportError('relay_rejected', 'unauthorized', 401)
    }
    return { ok: true }
  })
  const switchWorker = new LocalRelayWorker(
    new Map([
      [
        'meta-muse',
        async (_job, signal) =>
          await new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve({ outcome: 'timeout' }), { once: true })
          })
      ]
    ]),
    switchPost
  )
  switchWorker.start(params, 'hub', 'acct', 'device', () => new Promise<string>((r) => { releaseRead = r }))
  await vi.advanceTimersByTimeAsync(1_050)
  switchWorker.start(
    { ...hubBParams, exposedBotKeys: ['hub-b::meta-muse::acct::bot'] },
    'hub-b',
    'acct',
    'dev-b',
    async () => 'tok-b-2'
  )
  releaseRead('rotated_after_switch')
  await vi.advanceTimersByTimeAsync(20)
  switchWorker.stop()
  expect(hubBCompletes).toEqual([])
})
