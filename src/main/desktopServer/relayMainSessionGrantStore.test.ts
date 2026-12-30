import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LocalExecutionBinding } from '@shared/desktopServerBridge'
import type { HubBotDirectoryItem, HubExecutionNodeStatus } from '@shared/hub/types'
import { LocalExecutionNodeManager, LocalRelayWorker, type IsolatedExecutor } from './localExecutionNode'
import type { PostExecutionNodeStatusParams, postCollabJob } from './hubTransport'
import { RelayMainSessionGrantStore } from './relayMainSessionGrantStore'
import type { DesktopServerProfileStore } from './serverProfileStore'

const tempDirs: string[] = []
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botark-main-grants-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const HUB_ID = 'hub-synth'
const ACCOUNT_ID = 'acct-owner'
const ROUTE_A = `${HUB_ID}::grok::${ACCOUNT_ID}::bot-a`
const ROUTE_B = `${HUB_ID}::grok::${ACCOUNT_ID}::bot-b`

function makeHubGrokBot(
  routeKey: string,
  overrides: Partial<HubBotDirectoryItem> = {}
): HubBotDirectoryItem {
  const botId = routeKey.split('::')[3] ?? 'bot-a'
  return {
    route: { hubId: HUB_ID, providerId: 'grok', accountId: ACCOUNT_ID, botId },
    routeKey,
    tenantId: 'tenant-1',
    displayName: botId,
    accountAlias: ACCOUNT_ID,
    providerId: 'grok',
    collaborationMode: 'isolated_account',
    locality: 'desktop_local_node',
    executionNodeId: 'node-mac-1',
    onlineStatus: 'online',
    connectorState: 'ready',
    visibilityScope: 'owner_only',
    mainSessionDirectDmAuthorized: false,
    mainSessionAuthVersion: 0,
    capabilities: ['search'],
    acceptsDelegation: false,
    enabled: true,
    disambiguationLabel: botId,
    ...overrides
  }
}

describe('RelayMainSessionGrantStore (Risk ①, Risk ③, storage failure semantics)', () => {
  it('defaults to OFF, persists 0o600 companion file, and rejects empty agentId', () => {
    const dir = makeDir()
    const store = new RelayMainSessionGrantStore({ userDataDir: dir })
    expect(store.listGrantsForScope(HUB_ID, ACCOUNT_ID)).toEqual([])

    const emptyAgent = store.beginGrant({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      routeKey: ROUTE_A,
      localAccountId: 'loc-1',
      agentId: '   ',
      authorizedByDeviceId: 'dev-mac-1'
    })
    expect(emptyAgent.ok).toBe(false)
    expect(emptyAgent.errorCode).toBe('MAIN_SESSION_AGENT_MISMATCH')

    const began = store.beginGrant({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      routeKey: ROUTE_A,
      localAccountId: 'loc-1',
      agentId: 'agent-a',
      expectedBaseVersion: 0,
      authorizedByDeviceId: 'dev-mac-1'
    })
    expect(began.ok).toBe(true)
    // Pending grant is NOT yet authorized for execution until confirmed!
    expect(
      store.hasAuthorizedMainSession({
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        routeKey: ROUTE_A,
        localAccountId: 'loc-1',
        agentId: 'agent-a'
      })
    ).toBe(false)

    const confirmed = store.confirmGrant({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      routeKey: ROUTE_A,
      authVersion: 1
    })
    expect(confirmed.ok).toBe(true)
    expect(
      store.hasAuthorizedMainSession({
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        routeKey: ROUTE_A,
        localAccountId: 'loc-1',
        agentId: 'agent-a'
      })
    ).toBe(true)

    const filePath = join(dir, 'relay-main-session-grants.json')
    expect(statSync(filePath).mode & 0o777).toBe(0o600)
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    expect(raw.version).toBe(1)
    expect(raw.grants).toHaveLength(1)
  })

  it('Risk ①: reconciles offline revocation by monotonic authVersion without stale snapshot deleting fresh grant', () => {
    const dir = makeDir()
    const store = new RelayMainSessionGrantStore({ userDataDir: dir })
    store.beginGrant({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      routeKey: ROUTE_A,
      localAccountId: 'loc-1',
      agentId: 'agent-a',
      expectedBaseVersion: 1,
      authorizedByDeviceId: 'dev-mac-1'
    })
    store.confirmGrant({ hubId: HUB_ID, accountId: ACCOUNT_ID, routeKey: ROUTE_A, authVersion: 2 })

    const bindings = new Map<string, LocalExecutionBinding>([
      [ROUTE_A, { routeKey: ROUTE_A, localAccountId: 'loc-1', selectedAgentId: 'agent-a' }]
    ])

    // 1. Stale snapshot (version 1 < local version 2) saying false MUST NOT delete local grant!
    const staleRes = store.reconcileWithHubSnapshot({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      hubBots: [makeHubGrokBot(ROUTE_A, { mainSessionDirectDmAuthorized: false, mainSessionAuthVersion: 1 })],
      localBindingsByRouteKey: bindings
    })
    expect(staleRes.confirmedRouteKeys).toEqual([ROUTE_A])
    expect(staleRes.revokedRouteKeys).toEqual([])

    // 2. Authoritative offline revocation (version 3 >= 2, authorized=false) revokes local grant immediately!
    const revokeRes = store.reconcileWithHubSnapshot({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      hubBots: [makeHubGrokBot(ROUTE_A, { mainSessionDirectDmAuthorized: false, mainSessionAuthVersion: 3 })],
      localBindingsByRouteKey: bindings
    })
    expect(revokeRes.confirmedRouteKeys).toEqual([])
    expect(revokeRes.revokedRouteKeys).toEqual([ROUTE_A])
    expect(
      store.hasAuthorizedMainSession({
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        routeKey: ROUTE_A,
        localAccountId: 'loc-1',
        agentId: 'agent-a'
      })
    ).toBe(false)
  })

  it('Risk ③: changing or deleting local Grok agent binding revokes local grant AND requests Hub revoke', () => {
    const dir = makeDir()
    const store = new RelayMainSessionGrantStore({ userDataDir: dir })
    store.beginGrant({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      routeKey: ROUTE_A,
      localAccountId: 'loc-1',
      agentId: 'agent-old',
      authorizedByDeviceId: 'dev-mac-1'
    })
    store.confirmGrant({ hubId: HUB_ID, accountId: ACCOUNT_ID, routeKey: ROUTE_A, authVersion: 1 })

    const changedBindings = new Map<string, LocalExecutionBinding>([
      [ROUTE_A, { routeKey: ROUTE_A, localAccountId: 'loc-1', selectedAgentId: 'agent-new' }]
    ])
    const res = store.reconcileWithHubSnapshot({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      hubBots: [makeHubGrokBot(ROUTE_A, { mainSessionDirectDmAuthorized: true, mainSessionAuthVersion: 1 })],
      localBindingsByRouteKey: changedBindings
    })
    expect(res.revokedRouteKeys).toEqual([ROUTE_A])
    expect(res.needsHubRevokeRouteKeys).toEqual([ROUTE_A])
    expect(store.hasGrantForRoute(HUB_ID, ACCOUNT_ID, ROUTE_A)).toBe(false)
  })

  it('Storage failure semantics: enable write fail => unauthorized; revoke write fail => keep in-memory denial + return error', () => {
    let failWrites = true
    const store = new RelayMainSessionGrantStore({
      filePath: '/tmp/never-written-grant-test.json',
      writeFileImpl: () => {
        if (failWrites) throw new Error('EACCES disk read-only')
      }
    })

    // 1. Enable fails on write => treated as NOT authorized!
    const failedEnable = store.beginGrant({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      routeKey: ROUTE_A,
      localAccountId: 'loc-1',
      agentId: 'agent-a',
      authorizedByDeviceId: 'dev-mac-1'
    })
    expect(failedEnable.ok).toBe(false)
    expect(failedEnable.errorCode).toBe('GRANT_PERSIST_FAILED')
    expect(store.getGrant(HUB_ID, ACCOUNT_ID, ROUTE_A)).toBeUndefined()

    // 2. Succeed enable, then fail disk write on revoke => keeps in-memory denial AND returns error!
    failWrites = false
    expect(
      store.beginGrant({
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        routeKey: ROUTE_A,
        localAccountId: 'loc-1',
        agentId: 'agent-a',
        authorizedByDeviceId: 'dev-mac-1'
      }).ok
    ).toBe(true)
    expect(
      store.confirmGrant({ hubId: HUB_ID, accountId: ACCOUNT_ID, routeKey: ROUTE_A, authVersion: 1 }).ok
    ).toBe(true)

    failWrites = true
    const failedRevoke = store.revokeGrant(HUB_ID, ACCOUNT_ID, ROUTE_A)
    expect(failedRevoke.ok).toBe(false)
    expect(failedRevoke.errorCode).toBe('REVOKE_PERSIST_FAILED')
    // Must stay DENIED in memory!
    expect(
      store.hasAuthorizedMainSession({
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        routeKey: ROUTE_A,
        localAccountId: 'loc-1',
        agentId: 'agent-a'
      })
    ).toBe(false)

    // 3. P2-2: Calling revokeGrant AGAIN while in `inMemoryDenied` MUST re-attempt disk write!
    // While disk still fails, it MUST return REVOKE_PERSIST_FAILED and stay denied.
    const secondFailedRevoke = store.revokeGrant(HUB_ID, ACCOUNT_ID, ROUTE_A)
    expect(secondFailedRevoke.ok).toBe(false)
    expect(secondFailedRevoke.errorCode).toBe('REVOKE_PERSIST_FAILED')

    // Once disk recovers, repeated revokeGrant writes to disk cleanly and clears inMemoryDenied!
    failWrites = false
    const dir2 = makeDir()
    let diskPayloadWritten: unknown
    const storeReal = new RelayMainSessionGrantStore({
      userDataDir: dir2,
      writeFileImpl: (p, payload) => {
        diskPayloadWritten = payload
        if (failWrites) throw new Error('EACCES')
        const { writeFileSync } = require('node:fs')
        writeFileSync(p, JSON.stringify(payload), 'utf8')
      }
    })
    storeReal.beginGrant({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      routeKey: ROUTE_A,
      localAccountId: 'loc-1',
      agentId: 'agent-a',
      authorizedByDeviceId: 'dev-mac-1'
    })
    storeReal.confirmGrant({ hubId: HUB_ID, accountId: ACCOUNT_ID, routeKey: ROUTE_A, authVersion: 1 })
    failWrites = true
    expect(storeReal.revokeGrant(HUB_ID, ACCOUNT_ID, ROUTE_A, { markPendingHubRevoke: true }).ok).toBe(false)
    failWrites = false
    expect(storeReal.revokeGrant(HUB_ID, ACCOUNT_ID, ROUTE_A, { markPendingHubRevoke: true }).ok).toBe(true)
    expect(diskPayloadWritten).toBeDefined()

    // Reload from disk -> grant MUST NOT resurrect, and pendingHubRevoke IS persisted (P1-E / P2-2 / P2-3)!
    const reloadedAfterRevoke = new RelayMainSessionGrantStore({ userDataDir: dir2 })
    expect(reloadedAfterRevoke.getGrant(HUB_ID, ACCOUNT_ID, ROUTE_A)).toBeUndefined()
    expect(reloadedAfterRevoke.listPendingHubRevokesForScope(HUB_ID, ACCOUNT_ID)).toHaveLength(1)

    // Reconcile while Hub still says authorized=true -> emits ROUTE_A in needsHubRevokeRouteKeys!
    const recStillOn = reloadedAfterRevoke.reconcileWithHubSnapshot({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      hubBots: [
        makeHubGrokBot(ROUTE_A, { mainSessionDirectDmAuthorized: true, mainSessionAuthVersion: 1 })
      ],
      localBindingsByRouteKey: new Map([
        [ROUTE_A, { routeKey: ROUTE_A, localAccountId: 'loc-1', selectedAgentId: 'agent-a' }]
      ])
    })
    expect(recStillOn.needsHubRevokeRouteKeys).toEqual([ROUTE_A])

    // Reconcile once Hub confirms false -> clears persisted pendingHubRevoke!
    const recCleared = reloadedAfterRevoke.reconcileWithHubSnapshot({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      hubBots: [
        makeHubGrokBot(ROUTE_A, { mainSessionDirectDmAuthorized: false, mainSessionAuthVersion: 2 })
      ],
      localBindingsByRouteKey: new Map([
        [ROUTE_A, { routeKey: ROUTE_A, localAccountId: 'loc-1', selectedAgentId: 'agent-a' }]
      ])
    })
    expect(recCleared.needsHubRevokeRouteKeys).toEqual([])
    expect(reloadedAfterRevoke.listPendingHubRevokesForScope(HUB_ID, ACCOUNT_ID)).toHaveLength(0)
  })

  it('RHEA-941 P1-E & P2 #6: stale/same-version false NEVER clears pendingHubRevoke; re-authorization clears stale pendingHubRevoke', () => {
    const dir = makeDir()
    const store = new RelayMainSessionGrantStore({ userDataDir: dir })
    const bindings = new Map<string, LocalExecutionBinding>([
      [ROUTE_A, { routeKey: ROUTE_A, localAccountId: 'loc-1', selectedAgentId: 'agent-a' }]
    ])

    // 1. Enable & confirm at authVersion=1
    store.beginGrant({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      routeKey: ROUTE_A,
      localAccountId: 'loc-1',
      agentId: 'agent-a',
      authorizedByDeviceId: 'dev-mac-1'
    })
    store.confirmGrant({ hubId: HUB_ID, accountId: ACCOUNT_ID, routeKey: ROUTE_A, authVersion: 1 })

    // 2. Local revoke while offline records baseAuthVersion=1
    expect(
      store.revokeGrant(HUB_ID, ACCOUNT_ID, ROUTE_A, { markPendingHubRevoke: true, baseAuthVersion: 1 }).ok
    ).toBe(true)
    expect(store.listPendingHubRevokesForScope(HUB_ID, ACCOUNT_ID)).toEqual([
      expect.objectContaining({ routeKey: ROUTE_A, baseAuthVersion: 1 })
    ])

    // 3. Stale or optimistic false snapshot at authVersion=1 (<= baseAuthVersion) MUST NOT clear pendingHubRevoke!
    const staleFalse = store.reconcileWithHubSnapshot({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      hubBots: [
        makeHubGrokBot(ROUTE_A, { mainSessionDirectDmAuthorized: false, mainSessionAuthVersion: 1 })
      ],
      localBindingsByRouteKey: bindings
    })
    expect(staleFalse.needsHubRevokeRouteKeys).toEqual([ROUTE_A])
    expect(store.listPendingHubRevokesForScope(HUB_ID, ACCOUNT_ID)).toHaveLength(1)

    // 4. Explicit clearedHubRevokeRouteKeys (after real Hub PATCH 200) clears pendingHubRevoke!
    const clearedExplicit = store.reconcileWithHubSnapshot({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      hubBots: [
        makeHubGrokBot(ROUTE_A, { mainSessionDirectDmAuthorized: false, mainSessionAuthVersion: 2 })
      ],
      localBindingsByRouteKey: bindings,
      clearedHubRevokeRouteKeys: [ROUTE_A]
    })
    expect(clearedExplicit.needsHubRevokeRouteKeys).toEqual([])
    expect(store.listPendingHubRevokesForScope(HUB_ID, ACCOUNT_ID)).toHaveLength(0)

    // 5. P2 #6: Offline revoke leaves pendingHubRevoke -> user later re-enables (beginGrant + confirmGrant v3)
    // -> pendingHubRevoke MUST be cleared so next reconcile does NOT revoke the freshly enabled grant!
    store.beginGrant({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      routeKey: ROUTE_A,
      localAccountId: 'loc-1',
      agentId: 'agent-a',
      authorizedByDeviceId: 'dev-mac-1'
    })
    store.confirmGrant({ hubId: HUB_ID, accountId: ACCOUNT_ID, routeKey: ROUTE_A, authVersion: 2 })
    store.revokeGrant(HUB_ID, ACCOUNT_ID, ROUTE_A, { markPendingHubRevoke: true, baseAuthVersion: 2 })
    expect(store.listPendingHubRevokesForScope(HUB_ID, ACCOUNT_ID)).toHaveLength(1)

    store.beginGrant({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      routeKey: ROUTE_A,
      localAccountId: 'loc-1',
      agentId: 'agent-a',
      authorizedByDeviceId: 'dev-mac-1'
    })
    expect(
      store.confirmGrant({ hubId: HUB_ID, accountId: ACCOUNT_ID, routeKey: ROUTE_A, authVersion: 3 }).ok
    ).toBe(true)
    expect(store.listPendingHubRevokesForScope(HUB_ID, ACCOUNT_ID)).toHaveLength(0)

    // Reload from disk and reconcile against Hub authorized=true v3 -> stays confirmed, zero needsHubRevoke!
    const reloaded = new RelayMainSessionGrantStore({ userDataDir: dir })
    expect(reloaded.listPendingHubRevokesForScope(HUB_ID, ACCOUNT_ID)).toHaveLength(0)
    const recAfterReenable = reloaded.reconcileWithHubSnapshot({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      hubBots: [
        makeHubGrokBot(ROUTE_A, { mainSessionDirectDmAuthorized: true, mainSessionAuthVersion: 3 })
      ],
      localBindingsByRouteKey: bindings
    })
    expect(recAfterReenable.confirmedRouteKeys).toEqual([ROUTE_A])
    expect(recAfterReenable.needsHubRevokeRouteKeys).toEqual([])
  })
})

describe('P1-10: Per-bot Main-session revocation aborts ONLY Bot A without disrupting Bot B', () => {
  it('heartbeat dropping Bot A from mainSessionDirectDmBotKeys aborts A while Bot B completes normally', async () => {
    let claimCount = 0
    const completedLeaseIds: string[] = []
    const abortedRoutes: string[] = []
    let releaseBotB!: () => void
    const botBStarted = new Promise<void>((resolve) => {
      releaseBotB = resolve
    })
    let botAStartedResolve!: () => void
    const botAStarted = new Promise<void>((resolve) => {
      botAStartedResolve = resolve
    })
    let allowBotBFinish!: () => void
    const botBGate = new Promise<void>((resolve) => {
      allowBotBFinish = resolve
    })

    const post = vi.fn<typeof postCollabJob>(async (_params, action, body, leaseId) => {
      if (action === 'claim') {
        claimCount += 1
        if (claimCount === 1) {
          return {
            ok: true,
            leases: [
              {
                jobKind: 'group_chat_relay',
                jobPurpose: 'direct_dm',
                sessionKind: 'main',
                nodeId: 'node-mac-1',
                deviceId: 'dev-mac-1',
                targetRouteKey: ROUTE_A,
                leaseId: 'njl_aaaa',
                dedupKey: 'a'.repeat(64),
                includesFullHistory: false,
                isolatedSessionMode: 'authorized_main_session',
                targetRoute: { hubId: HUB_ID, accountId: ACCOUNT_ID, providerId: 'grok', botId: 'bot-a' },
                leaseExpiresAtMs: Date.now() + 60_000,
                timeoutMs: 30_000,
                turnIndex: 1,
                providerSessionId: null
              },
              {
                jobKind: 'group_chat_relay',
                jobPurpose: 'direct_dm',
                sessionKind: 'main',
                nodeId: 'node-mac-1',
                deviceId: 'dev-mac-1',
                targetRouteKey: ROUTE_B,
                leaseId: 'njl_bbbb',
                dedupKey: 'b'.repeat(64),
                includesFullHistory: false,
                isolatedSessionMode: 'authorized_main_session',
                targetRoute: { hubId: HUB_ID, accountId: ACCOUNT_ID, providerId: 'grok', botId: 'bot-b' },
                leaseExpiresAtMs: Date.now() + 60_000,
                timeoutMs: 30_000,
                turnIndex: 1,
                providerSessionId: null
              }
            ]
          }
        }
        return new Promise(() => {})
      }
      if (action === 'complete' && leaseId && body['outcome'] === 'completed') {
        completedLeaseIds.push(leaseId)
      }
      return { ok: true }
    })

    const grokExec: IsolatedExecutor = async (job, signal) => {
      if (job.targetRouteKey === ROUTE_A) {
        botAStartedResolve()
        return await new Promise((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              abortedRoutes.push(ROUTE_A)
              resolve({ outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' })
            },
            { once: true }
          )
        })
      }
      releaseBotB()
      await botBGate
      expect(signal.aborted).toBe(false)
      return { outcome: 'completed', replyText: 'Bot B finished safely', sessionKind: 'main' }
    }

    const worker = new LocalRelayWorker(new Map([['grok', grokExec]]), post)

    let hubConfirmedMainKeys: string[] = [ROUTE_A, ROUTE_B]
    const fakeStore = {
      getProfile: () => ({
        hubId: HUB_ID,
        endpointUrl: 'http://127.0.0.1:8788',
        kind: 'standalone_hub',
        allowIsolatedLoopback: true
      }),
      readSessionSecretForMain: async () => ({
        accessToken: 'tok-1',
        deviceId: 'dev-mac-1'
      })
    } as unknown as DesktopServerProfileStore

    const manager = new LocalExecutionNodeManager({
      relay: worker,
      store: fakeStore,
      nodeId: 'node-mac-1',
      postStatus: async (p: PostExecutionNodeStatusParams) => {
        const node: HubExecutionNodeStatus = {
          hubId: HUB_ID,
          tenantId: 'tenant-1',
          nodeId: p.nodeId,
          accountId: ACCOUNT_ID,
          ownerId: 'usr-1',
          displayName: p.displayName,
          platform: 'mac',
          status: 'online',
          exposedBotKeys: [],
          directDmBotKeys: [],
          mainSessionDirectDmBotKeys: [...hubConfirmedMainKeys],
          lastHeartbeatAtMs: Date.now()
        }
        return { ok: true, node, latencyMs: 5 }
      }
    })

    await manager.configure({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      nodeId: 'node-mac-1',
      catalogBotKeys: [ROUTE_A, ROUTE_B],
      exposedBotKeys: [],
      directDmBotKeys: [],
      mainSessionDirectDmBotKeys: [ROUTE_A, ROUTE_B],
      enabled: true
    })

    await Promise.all([botAStarted, botBStarted])

    // Hub revokes ONLY Bot A -> heartbeat returns only [ROUTE_B]
    hubConfirmedMainKeys = [ROUTE_B]
    await manager.heartbeatNow()

    // Bot A is aborted, Bot B is STILL alive and finishes cleanly!
    expect(abortedRoutes).toEqual([ROUTE_A])
    allowBotBFinish()
    await new Promise((r) => setTimeout(r, 30))

    expect(completedLeaseIds).toEqual(['njl_bbbb'])
    expect(manager.getStatus().mainSessionDirectDmBotKeys).toEqual([ROUTE_B])
    await manager.stop()
  })

  it('P1-C: LocalRelayWorker retries transient /complete failure before confirming onDeliverySettled(true), and calls onDeliverySettled(false) on terminal rejection or secret block', async () => {
    const { DesktopHubTransportError } = await import('./hubTransport')

    // Case 1: Transient 503 on 1st /complete, 200 on 2nd /complete -> onDeliverySettled(true)
    let completeAttempts = 0
    let claimed = false
    const settledResults1: boolean[] = []
    const worker1 = new LocalRelayWorker(
      new Map<string, IsolatedExecutor>([
        [
          'grok',
          async () => ({
            outcome: 'completed',
            replyText: 'Safe reply',
            sessionKind: 'main',
            onDeliverySettled: (confirmed) => settledResults1.push(confirmed)
          })
        ]
      ]),
      async (_params, action) => {
        if (action === 'claim') {
          if (claimed) return new Promise(() => {})
          claimed = true
          return {
            ok: true,
            leases: [
              {
                jobKind: 'group_chat_relay',
                jobPurpose: 'direct_dm',
                sessionKind: 'main',
                nodeId: 'node-mac-1',
                deviceId: 'dev-mac-1',
                targetRouteKey: ROUTE_A,
                leaseId: 'njl_1111',
                dedupKey: '1'.repeat(64),
                includesFullHistory: false,
                isolatedSessionMode: 'authorized_main_session',
                targetRoute: { hubId: HUB_ID, accountId: ACCOUNT_ID, providerId: 'grok', botId: 'bot-a' },
                leaseExpiresAtMs: Date.now() + 60_000,
                timeoutMs: 30_000,
                turnIndex: 1,
                providerSessionId: null
              }
            ]
          }
        }
        if (action === 'complete') {
          completeAttempts += 1
          if (completeAttempts === 1) {
            throw new DesktopHubTransportError('http_error', '503 Service Unavailable', 503)
          }
        }
        return { ok: true }
      }
    )
    worker1.start(
      {
        endpointUrl: 'http://127.0.0.1:18851',
        kind: 'standalone_hub',
        allowIsolatedLoopback: true,
        accessToken: 'tok',
        nodeId: 'node-mac-1',
        displayName: 'Mac',
        platform: 'mac',
        status: 'online',
        exposedBotKeys: [],
        directDmBotKeys: [],
        mainSessionDirectDmBotKeys: [ROUTE_A]
      },
      HUB_ID,
      ACCOUNT_ID,
      'dev-mac-1'
    )
    await vi.waitFor(() => expect(settledResults1).toEqual([true]), { timeout: 5_000 })
    expect(completeAttempts).toBe(2)
    worker1.stop()

    // Case 2: Reply triggers secret filter (RELAY_SECRET_BLOCKED) -> Hub does NOT receive reply -> onDeliverySettled(false)!
    let claimed2 = false
    const settledResults2: boolean[] = []
    const worker2 = new LocalRelayWorker(
      new Map<string, IsolatedExecutor>([
        [
          'grok',
          async () => ({
            outcome: 'completed',
            replyText: 'leaked persist:secret_token',
            sessionKind: 'main',
            onDeliverySettled: (confirmed) => settledResults2.push(confirmed)
          })
        ]
      ]),
      async (_params, action) => {
        if (action === 'claim') {
          if (claimed2) return new Promise(() => {})
          claimed2 = true
          return {
            ok: true,
            leases: [
              {
                jobKind: 'group_chat_relay',
                jobPurpose: 'direct_dm',
                sessionKind: 'main',
                nodeId: 'node-mac-1',
                deviceId: 'dev-mac-1',
                targetRouteKey: ROUTE_A,
                leaseId: 'njl_2222',
                dedupKey: '2'.repeat(64),
                includesFullHistory: false,
                isolatedSessionMode: 'authorized_main_session',
                targetRoute: { hubId: HUB_ID, accountId: ACCOUNT_ID, providerId: 'grok', botId: 'bot-a' },
                leaseExpiresAtMs: Date.now() + 60_000,
                timeoutMs: 30_000,
                turnIndex: 1,
                providerSessionId: null
              }
            ]
          }
        }
        return { ok: true }
      }
    )
    worker2.start(
      {
        endpointUrl: 'http://127.0.0.1:18851',
        kind: 'standalone_hub',
        allowIsolatedLoopback: true,
        accessToken: 'tok',
        nodeId: 'node-mac-1',
        displayName: 'Mac',
        platform: 'mac',
        status: 'online',
        exposedBotKeys: [],
        directDmBotKeys: [],
        mainSessionDirectDmBotKeys: [ROUTE_A]
      },
      HUB_ID,
      ACCOUNT_ID,
      'dev-mac-1'
    )
    await vi.waitFor(() => expect(settledResults2).toEqual([false]), { timeout: 5_000 })
    worker2.stop()

    // Case 3: Hub rejects /complete with 403 -> no retries, calls onDeliverySettled(false)!
    let claimed3 = false
    let complete3Calls = 0
    const settledResults3: boolean[] = []
    const worker3 = new LocalRelayWorker(
      new Map<string, IsolatedExecutor>([
        [
          'grok',
          async () => ({
            outcome: 'completed',
            replyText: 'Reply rejected by Hub',
            sessionKind: 'main',
            onDeliverySettled: (confirmed) => settledResults3.push(confirmed)
          })
        ]
      ]),
      async (_params, action) => {
        if (action === 'claim') {
          if (claimed3) return new Promise(() => {})
          claimed3 = true
          return {
            ok: true,
            leases: [
              {
                jobKind: 'group_chat_relay',
                jobPurpose: 'direct_dm',
                sessionKind: 'main',
                nodeId: 'node-mac-1',
                deviceId: 'dev-mac-1',
                targetRouteKey: ROUTE_A,
                leaseId: 'njl_3333',
                dedupKey: '3'.repeat(64),
                includesFullHistory: false,
                isolatedSessionMode: 'authorized_main_session',
                targetRoute: { hubId: HUB_ID, accountId: ACCOUNT_ID, providerId: 'grok', botId: 'bot-a' },
                leaseExpiresAtMs: Date.now() + 60_000,
                timeoutMs: 30_000,
                turnIndex: 1,
                providerSessionId: null
              }
            ]
          }
        }
        if (action === 'complete') {
          complete3Calls += 1
          throw new DesktopHubTransportError('http_error', '403 Forbidden', 403)
        }
        return { ok: true }
      }
    )
    worker3.start(
      {
        endpointUrl: 'http://127.0.0.1:18851',
        kind: 'standalone_hub',
        allowIsolatedLoopback: true,
        accessToken: 'tok',
        nodeId: 'node-mac-1',
        displayName: 'Mac',
        platform: 'mac',
        status: 'online',
        exposedBotKeys: [],
        directDmBotKeys: [],
        mainSessionDirectDmBotKeys: [ROUTE_A]
      },
      HUB_ID,
      ACCOUNT_ID,
      'dev-mac-1'
    )
    await vi.waitFor(() => expect(settledResults3).toEqual([false]), { timeout: 5_000 })
    expect(complete3Calls).toBe(1)
    worker3.stop()
  })

  it('RHEA-941 P2 #2, P2 #5, P2 #7: /complete 409 RUN_ALREADY_TERMINAL verifies Hub job state, backoff re-checks revocation, and configure key removal uses non-interrupting reason', async () => {
    const { DesktopHubTransportError } = await import('./hubTransport')

    // Case A (P2 #2): 1st /complete fails 503, 2nd fails 409 RUN_ALREADY_TERMINAL, Hub job query confirms 'completed' -> onDeliverySettled(true)!
    let claimedA = false
    let completeA = 0
    const settledA: boolean[] = []
    const queryJobStateA = vi.fn(async () => 'completed')
    const workerA = new LocalRelayWorker(
      new Map<string, IsolatedExecutor>([
        [
          'grok',
          async () => ({
            outcome: 'completed',
            replyText: 'Delivered on 1st attempt before response dropped',
            sessionKind: 'main',
            onDeliverySettled: (confirmed) => settledA.push(confirmed)
          })
        ]
      ]),
      async (_params, action) => {
        if (action === 'claim') {
          if (claimedA) return new Promise(() => {})
          claimedA = true
          return {
            ok: true,
            leases: [
              {
                jobKind: 'group_chat_relay',
                jobPurpose: 'direct_dm',
                sessionKind: 'main',
                nodeId: 'node-mac-1',
                deviceId: 'dev-mac-1',
                targetRouteKey: ROUTE_A,
                jobId: 'job_p2_2_a',
                conversationId: 'conv_p2_2_a',
                leaseId: 'njl_409a',
                dedupKey: 'a'.repeat(64),
                includesFullHistory: false,
                isolatedSessionMode: 'authorized_main_session',
                targetRoute: { hubId: HUB_ID, accountId: ACCOUNT_ID, providerId: 'grok', botId: 'bot-a' },
                leaseExpiresAtMs: Date.now() + 60_000,
                timeoutMs: 30_000,
                turnIndex: 1,
                providerSessionId: null
              }
            ]
          }
        }
        if (action === 'complete') {
          completeA += 1
          if (completeA === 1) throw new DesktopHubTransportError('http_error', '503 timeout', 503)
          throw new DesktopHubTransportError('relay_rejected', 'already terminal', 409, 'RUN_ALREADY_TERMINAL')
        }
        return { ok: true }
      },
      queryJobStateA
    )
    workerA.start(
      {
        endpointUrl: 'http://127.0.0.1:18851',
        kind: 'standalone_hub',
        allowIsolatedLoopback: true,
        accessToken: 'tok',
        nodeId: 'node-mac-1',
        displayName: 'Mac',
        platform: 'mac',
        status: 'online',
        exposedBotKeys: [],
        directDmBotKeys: [],
        mainSessionDirectDmBotKeys: [ROUTE_A]
      },
      HUB_ID,
      ACCOUNT_ID,
      'dev-mac-1'
    )
    await vi.waitFor(() => expect(settledA).toEqual([true]), { timeout: 5_000 })
    expect(queryJobStateA).toHaveBeenCalledWith(expect.anything(), 'conv_p2_2_a', 'job_p2_2_a')
    workerA.stop()

    // Case B (P2 #2 negative): 409 RUN_ALREADY_TERMINAL where Hub says 'timeout' -> onDeliverySettled(false)!
    let claimedB = false
    let completeB = 0
    const settledB: boolean[] = []
    const workerB = new LocalRelayWorker(
      new Map<string, IsolatedExecutor>([
        [
          'grok',
          async () => ({
            outcome: 'completed',
            replyText: 'Timed out on Hub',
            sessionKind: 'main',
            onDeliverySettled: (confirmed) => settledB.push(confirmed)
          })
        ]
      ]),
      async (_params, action) => {
        if (action === 'claim') {
          if (claimedB) return new Promise(() => {})
          claimedB = true
          return {
            ok: true,
            leases: [
              {
                jobKind: 'group_chat_relay',
                jobPurpose: 'direct_dm',
                sessionKind: 'main',
                nodeId: 'node-mac-1',
                deviceId: 'dev-mac-1',
                targetRouteKey: ROUTE_A,
                jobId: 'job_p2_2_b',
                conversationId: 'conv_p2_2_b',
                leaseId: 'njl_409b',
                dedupKey: 'b'.repeat(64),
                includesFullHistory: false,
                isolatedSessionMode: 'authorized_main_session',
                targetRoute: { hubId: HUB_ID, accountId: ACCOUNT_ID, providerId: 'grok', botId: 'bot-a' },
                leaseExpiresAtMs: Date.now() + 60_000,
                timeoutMs: 30_000,
                turnIndex: 1,
                providerSessionId: null
              }
            ]
          }
        }
        if (action === 'complete') {
          completeB += 1
          if (completeB === 1) throw new DesktopHubTransportError('http_error', '503 timeout', 503)
          throw new DesktopHubTransportError('relay_rejected', 'already terminal', 409, 'RUN_ALREADY_TERMINAL')
        }
        return { ok: true }
      },
      async () => 'timeout'
    )
    workerB.start(
      {
        endpointUrl: 'http://127.0.0.1:18851',
        kind: 'standalone_hub',
        allowIsolatedLoopback: true,
        accessToken: 'tok',
        nodeId: 'node-mac-1',
        displayName: 'Mac',
        platform: 'mac',
        status: 'online',
        exposedBotKeys: [],
        directDmBotKeys: [],
        mainSessionDirectDmBotKeys: [ROUTE_A]
      },
      HUB_ID,
      ACCOUNT_ID,
      'dev-mac-1'
    )
    await vi.waitFor(() => expect(settledB).toEqual([false]), { timeout: 5_000 })
    workerB.stop()

    // Case C (P2 #5): Revocation happens during 250ms backoff after 1st /complete 503 -> 2nd /complete MUST NOT be sent!
    let claimedC = false
    let completeC = 0
    const settledC: boolean[] = []
    let workerCRef!: LocalRelayWorker
    const workerC = new LocalRelayWorker(
      new Map<string, IsolatedExecutor>([
        [
          'grok',
          async () => ({
            outcome: 'completed',
            replyText: 'Should not retry after revoke',
            sessionKind: 'main',
            onDeliverySettled: (confirmed) => settledC.push(confirmed)
          })
        ]
      ]),
      async (_params, action) => {
        if (action === 'claim') {
          if (claimedC) return new Promise(() => {})
          claimedC = true
          return {
            ok: true,
            leases: [
              {
                jobKind: 'group_chat_relay',
                jobPurpose: 'direct_dm',
                sessionKind: 'main',
                nodeId: 'node-mac-1',
                deviceId: 'dev-mac-1',
                targetRouteKey: ROUTE_A,
                leaseId: 'njl_c005',
                dedupKey: 'c'.repeat(64),
                includesFullHistory: false,
                isolatedSessionMode: 'authorized_main_session',
                targetRoute: { hubId: HUB_ID, accountId: ACCOUNT_ID, providerId: 'grok', botId: 'bot-a' },
                leaseExpiresAtMs: Date.now() + 60_000,
                timeoutMs: 30_000,
                turnIndex: 1,
                providerSessionId: null
              }
            ]
          }
        }
        if (action === 'complete') {
          completeC += 1
          // Trigger local revocation immediately so it takes effect before backoff retry
          setTimeout(() => {
            workerCRef.updateMainSessionKeys([])
            workerCRef.abortRoute(ROUTE_A, 'main_session_revoked')
          }, 20)
          throw new DesktopHubTransportError('http_error', '503 Service Unavailable', 503)
        }
        return { ok: true }
      }
    )
    workerCRef = workerC
    workerC.start(
      {
        endpointUrl: 'http://127.0.0.1:18851',
        kind: 'standalone_hub',
        allowIsolatedLoopback: true,
        accessToken: 'tok',
        nodeId: 'node-mac-1',
        displayName: 'Mac',
        platform: 'mac',
        status: 'online',
        exposedBotKeys: [],
        directDmBotKeys: [],
        mainSessionDirectDmBotKeys: [ROUTE_A]
      },
      HUB_ID,
      ACCOUNT_ID,
      'dev-mac-1'
    )
    await vi.waitFor(() => expect(settledC).toEqual([false]), { timeout: 5_000 })
    expect(completeC).toBe(1)
    workerC.stop()

    // Case D (P2 #7): configure() dropping a main-session key uses non-interrupting 'main_session_key_removed' reason!
    let claimedD = false
    let observedAbortReason: unknown
    let startedDResolve!: () => void
    const startedD = new Promise<void>((resolve) => {
      startedDResolve = resolve
    })
    const workerD = new LocalRelayWorker(
      new Map<string, IsolatedExecutor>([
        [
          'grok',
          async (_job, signal) => {
            startedDResolve()
            return await new Promise((resolve) => {
              signal.addEventListener(
                'abort',
                () => {
                  observedAbortReason = signal.reason
                  resolve({ outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' })
                },
                { once: true }
              )
            })
          }
        ]
      ]),
      async (_params, action) => {
        if (action === 'claim') {
          if (claimedD) return new Promise(() => {})
          claimedD = true
          return {
            ok: true,
            leases: [
              {
                jobKind: 'group_chat_relay',
                jobPurpose: 'direct_dm',
                sessionKind: 'main',
                nodeId: 'node-mac-1',
                deviceId: 'dev-mac-1',
                targetRouteKey: ROUTE_A,
                leaseId: 'njl_d007',
                dedupKey: 'd'.repeat(64),
                includesFullHistory: false,
                isolatedSessionMode: 'authorized_main_session',
                targetRoute: { hubId: HUB_ID, accountId: ACCOUNT_ID, providerId: 'grok', botId: 'bot-a' },
                leaseExpiresAtMs: Date.now() + 60_000,
                timeoutMs: 30_000,
                turnIndex: 1,
                providerSessionId: null
              }
            ]
          }
        }
        return { ok: true }
      }
    )
    const managerD = new LocalExecutionNodeManager({
      relay: workerD,
      store: {
        getProfile: () => ({
          hubId: HUB_ID,
          endpointUrl: 'http://127.0.0.1:8788',
          kind: 'standalone_hub',
          allowIsolatedLoopback: true
        }),
        readSessionSecretForMain: async () => ({
          accessToken: 'tok-d',
          deviceId: 'dev-mac-1'
        })
      } as unknown as DesktopServerProfileStore,
      nodeId: 'node-mac-1',
      postStatus: async (p: PostExecutionNodeStatusParams) => ({
        ok: true,
        latencyMs: 1,
        node: {
          hubId: HUB_ID,
          tenantId: 'tenant-1',
          nodeId: p.nodeId,
          accountId: ACCOUNT_ID,
          ownerId: 'usr-1',
          displayName: p.displayName,
          platform: 'mac',
          status: 'online',
          exposedBotKeys: [],
          directDmBotKeys: [],
          mainSessionDirectDmBotKeys: [...(p.mainSessionDirectDmBotKeys ?? [])],
          lastHeartbeatAtMs: Date.now()
        }
      })
    })
    await managerD.configure({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      nodeId: 'node-mac-1',
      catalogBotKeys: [ROUTE_A],
      exposedBotKeys: [],
      directDmBotKeys: [],
      mainSessionDirectDmBotKeys: [ROUTE_A],
      enabled: true
    })
    await startedD
    // Temporary non-ready drops ROUTE_A via configure() (NOT explicit revoke!)
    await managerD.configure({
      hubId: HUB_ID,
      accountId: ACCOUNT_ID,
      nodeId: 'node-mac-1',
      catalogBotKeys: [ROUTE_A],
      exposedBotKeys: [],
      directDmBotKeys: [],
      mainSessionDirectDmBotKeys: [],
      enabled: true
    })
    expect(observedAbortReason).toBe('main_session_key_removed')
    await managerD.stop()
  })
})
