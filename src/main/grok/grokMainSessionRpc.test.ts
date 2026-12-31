import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GROK_CHANNELS } from '@shared/ipc'
import {
  configureGrokMainSessionCoordinator,
  GrokMainSessionCoordinator
} from './grokMainSessionCoordinator'

const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>()

vi.mock('electron', () => ({
  BrowserWindow: {
    fromWebContents: () => undefined,
    getAllWindows: () => []
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler)
    }
  }
}))

const mockUnary = vi.fn()
const mockSendUserMessage = vi.fn()
const mockListTranscriptEntries = vi.fn()
const mockWatchTranscripts = vi.fn()
const mockListAgents = vi.fn()
const mockForceRefresh = vi.fn()
const mockClearCreds = vi.fn(async (_id: string, cb?: () => void) => {
  cb?.()
})

let mockClientFactory = async () => ({
  accessToken: 'tok-initial',
  machineId: 'mach-1',
  unary: mockUnary,
  sendUserMessage: mockSendUserMessage,
  listTranscriptEntries: mockListTranscriptEntries,
  watchTranscripts: mockWatchTranscripts,
  listAgents: mockListAgents
})

vi.mock('./grokSandAuth', () => {
  const signalMap = new Map<string, AbortController>()
  let rev = 1
  return {
    activeGrokCredentialSignal: (accountId: string) => {
      let ac = signalMap.get(accountId)
      if (!ac) {
        ac = new AbortController()
        signalMap.set(accountId, ac)
      }
      return ac.signal
    },
    grokCredentialRevision: () => rev,
    getValidGrokCredential: vi.fn(async () => ({
      tokens: { accessToken: 'tok-initial', selectedTeamId: 'team-1', authId: 'auth-1', authKind: 'cursor' },
      machineId: 'mach-1'
    })),
    grokFetcherForAccount: () => globalThis.fetch,
    forceRefreshSandAccessToken: (...args: unknown[]) => mockForceRefresh(...args),
    loadGrokCredential: vi.fn(async () => ({
      tokens: { accessToken: 'tok-initial', authKind: 'cursor' },
      machineId: 'mach-1'
    })),
    clearGrokCredentials: (...args: [string, (() => void)?]) => mockClearCreds(...args),
    replaceGrokCredentials: vi.fn(),
    parseAnyGrokCredentialInput: vi.fn()
  }
})

vi.mock('./connectClient', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./connectClient')>()
  return {
    ...orig,
    GrokConnectClient: class FakeGrokConnectClient {
      accessToken: string
      machineId: string
      constructor(opts: { auth?: { accessToken?: string; machineId?: string }; accessToken?: string; machineId?: string }) {
        this.accessToken = opts.auth?.accessToken ?? opts.accessToken ?? 'tok-initial'
        this.machineId = opts.auth?.machineId ?? opts.machineId ?? 'mach-1'
      }
      unary = (...args: unknown[]) => mockUnary(...args)
      sendUserMessage = (...args: unknown[]) => mockSendUserMessage(...args)
      listTranscriptEntries = (...args: unknown[]) => mockListTranscriptEntries(...args)
      watchTranscripts = (...args: unknown[]) => mockWatchTranscripts(...args)
      listAgents = (...args: unknown[]) => mockListAgents(...args)
    }
  }
})

vi.mock('../muse/accountProxy', () => ({
  loadAccountProxyUrl: vi.fn(async () => undefined)
}))

vi.mock('../mcp/dispatchIpc', () => ({
  handleDispatchAccountPurged: vi.fn(async () => undefined)
}))

vi.mock('./grokLogin', () => ({
  cancelAllGrokLogins: vi.fn(),
  cancelGrokLogin: vi.fn(),
  onGrokAuthCaptured: vi.fn(),
  openGrokLoginWindow: vi.fn()
}))

vi.mock('./grokMachineId', () => ({
  getOrCreateGrokMachineId: () => 'mach-1'
}))

vi.mock('./grokWatchManager', () => ({
  ensureGrokAccountWatch: vi.fn(() => ({
    seedSessionPage: vi.fn(),
    resolveMediaUrls: vi.fn(async () => [])
  })),
  getGrokAccountWatch: vi.fn(() => undefined)
}))

import { runGrokRpc } from './grokRpc'
import { setGrokAccountListener } from './grokAccountEvents'
import { registerGrokIpc } from './grokIpc'
import { ensureGrokAccountWatch } from './grokWatchManager'

function makeFakeSender(id: number): Electron.WebContents & EventEmitter {
  const emitter = new EventEmitter() as Electron.WebContents & EventEmitter
  Object.defineProperty(emitter, 'id', { value: id, configurable: true })
  return emitter
}

describe('runGrokRpc & grokIpc main-session lock, renewal, 401 retry & interrupt guard (RHEA-940 P1-A, P1-B, Gap 1)', () => {
  let coordinator: GrokMainSessionCoordinator

  beforeEach(() => {
    vi.clearAllMocks()
    coordinator = configureGrokMainSessionCoordinator(new GrokMainSessionCoordinator())
    mockClientFactory = async () => ({
      accessToken: 'tok-initial',
      machineId: 'mach-1',
      unary: mockUnary,
      sendUserMessage: mockSendUserMessage,
      listTranscriptEntries: mockListTranscriptEntries,
      watchTranscripts: mockWatchTranscripts,
      listAgents: mockListAgents
    })
    void mockClientFactory
  })

  it('P1-A: local sendUserMessage hands lock to watchUntilReply and periodic lease renewal keeps Hub relay blocked past initial TTL', async () => {
    mockSendUserMessage.mockResolvedValueOnce({ delivery: 1, echoEntryId: 'u_1' })

    let releaseWatch!: () => void
    const watchGate = new Promise<void>((resolve) => {
      releaseWatch = resolve
    })
    mockWatchTranscripts.mockImplementationOnce(async function* () {
      await watchGate
      yield {
        rows: {
          agentId: 'ag-1',
          sessionId: '',
          entries: [
            {
              entryId: 'u_1',
              seq: '19',
              updatedSeq: '19',
              role: 'user',
              clientNonce: 'local_msg_long',
              requestId: 'local_msg_long',
              text: 'Long local prompt'
            },
            {
              entryId: 'a_long_1',
              seq: '20',
              updatedSeq: '20',
              role: 'assistant',
              requestId: 'local_msg_long',
              text: 'Long reply finished',
              isStreaming: false
            }
          ]
        }
      }
    })
    mockListTranscriptEntries.mockResolvedValue({ entries: [], currentUpdatedSeq: '10' })

    // 1. Local send acquires lock with short 500ms TTL and hands off to watch
    const sendRes = await runGrokRpc(
      {
        accountId: 'acc-1',
        op: 'sendUserMessage',
        agentId: 'ag-1',
        sessionId: '',
        messageId: 'local_msg_long',
        text: 'Long local prompt'
      },
      undefined,
      { coordinator, lockOwnerId: 'renderer:42', lockTtlMs: 500, lockRenewIntervalMs: 120 }
    )
    expect(sendRes.ok).toBe(true)
    expect(coordinator.isTurnMutexHeldBy('acc-1', 'ag-1', 'renderer:42', 'local_msg_long')).toBe(true)

    // 2. Local watchUntilReply adopts lock and renews every 120ms while waiting 750ms (> 500ms TTL!)
    const watchPromise = runGrokRpc(
      {
        accountId: 'acc-1',
        op: 'watchUntilReply',
        agentId: 'ag-1',
        sessionId: '',
        afterMessageId: 'local_msg_long',
        afterUpdatedSeq: '10',
        timeoutMs: 5_000
      },
      undefined,
      { coordinator, lockOwnerId: 'renderer:42', lockTtlMs: 500, lockRenewIntervalMs: 120 }
    )

    // Wait past the original 500ms TTL -> renewal MUST keep lock alive!
    await new Promise((r) => setTimeout(r, 700))
    const relayAttempt = await coordinator.acquireTurnMutex('acc-1', 'ag-1', {
      owner: 'relay',
      ownerId: 'njl_relay_1',
      messageId: 'tNu_relay_1',
      waitTimeoutMs: 30
    })
    expect(relayAttempt).toEqual({ ok: false, reason: 'busy' })

    // 3. Finish watch -> lock is cleanly released and timer stopped
    releaseWatch()
    const watchRes = await watchPromise
    expect(watchRes.ok).toBe(true)
    expect(coordinator.hasActiveTurnMutex('acc-1', 'ag-1')).toBe(false)
  })

  it('P1-11: 401 token refresh retries INSIDE a single main-session lock without deadlocking', async () => {
    const { GrokConnectError } = await import('./connectClient')
    let attempts = 0
    mockSendUserMessage.mockImplementation(async () => {
      attempts += 1
      if (attempts === 1) throw new GrokConnectError(401, 'expired', 'unauthenticated')
      return { delivery: 1, echoEntryId: 'u_retry_ok' }
    })
    mockForceRefresh.mockResolvedValueOnce({ accessToken: 'tok-refreshed' })

    const res = await runGrokRpc(
      {
        accountId: 'acc-1',
        op: 'sendUserMessage',
        agentId: 'ag-1',
        sessionId: '',
        messageId: 'local_401_msg',
        text: 'hello after 401'
      },
      undefined,
      { coordinator, lockTtlMs: 5_000, waitTimeoutMs: 200 }
    )
    expect(res.ok).toBe(true)
    expect(attempts).toBe(2)
    expect(mockForceRefresh).toHaveBeenCalledTimes(1)
    expect(coordinator.hasActiveTurnMutex('acc-1', 'ag-1')).toBe(false)
  })

  it('P1-B: local InterruptGrokBotAgentRun on main session is REJECTED when Hub relay holds lock (zero upstream call), and ALLOWED only for active lock holder', async () => {
    // 1. Hub relay holds the lock
    const relayLock = await coordinator.acquireTurnMutex('acc-1', 'ag-1', {
      owner: 'relay',
      ownerId: 'njl_web_turn',
      messageId: 'tNu_web_1',
      ttlMs: 30_000
    })
    expect(relayLock.ok).toBe(true)

    // Local renderer tries to call InterruptGrokBotAgentRun -> MUST fail closed!
    const denied = await runGrokRpc(
      {
        accountId: 'acc-1',
        op: 'call',
        method: 'InterruptGrokBotAgentRun',
        params: { agent_id: 'ag-1', reason: 'user_interrupt' }
      },
      undefined,
      { coordinator, lockOwnerId: 'renderer:99' }
    )
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.code).toBe('grok_interrupt_not_lock_holder')
    expect(mockUnary).not.toHaveBeenCalled()

    if (relayLock.ok) relayLock.lease.release()

    // 2. Idle (nobody holds lock, e.g. Official App turn running) -> STILL rejected!
    const deniedIdle = await runGrokRpc(
      {
        accountId: 'acc-1',
        op: 'call',
        method: 'InterruptGrokBotAgentRun',
        params: { agent_id: 'ag-1', session_id: '', reason: 'user_interrupt' }
      },
      undefined,
      { coordinator, lockOwnerId: 'renderer:99' }
    )
    expect(deniedIdle.ok).toBe(false)
    if (!deniedIdle.ok) expect(deniedIdle.code).toBe('grok_interrupt_not_lock_holder')
    expect(mockUnary).not.toHaveBeenCalled()

    // 3. Local renderer holds the lock -> interrupt IS allowed!
    const localLock = await coordinator.acquireTurnMutex('acc-1', 'ag-1', {
      owner: 'local',
      ownerId: 'renderer:99',
      messageId: 'local_own_turn',
      ttlMs: 30_000
    })
    expect(localLock.ok).toBe(true)
    mockUnary.mockResolvedValueOnce({ interrupted: true })

    const allowed = await runGrokRpc(
      {
        accountId: 'acc-1',
        op: 'call',
        method: 'InterruptGrokBotAgentRun',
        params: { agent_id: 'ag-1', session_id: '', reason: 'user_interrupt' }
      },
      undefined,
      { coordinator, lockOwnerId: 'renderer:99' }
    )
    expect(allowed.ok).toBe(true)
    expect(mockUnary).toHaveBeenCalledTimes(1)
    if (localLock.ok) localLock.lease.release()
  })

  it('Gap 1: grokIpc releases main-session turn lock on renderer did-navigate, render-process-gone, destroyed, and clearAuth', async () => {
    registerGrokIpc()
    const rpcHandler = ipcHandlers.get(GROK_CHANNELS.rpc)!
    const clearAuthHandler = ipcHandlers.get(GROK_CHANNELS.clearAuth)!
    expect(rpcHandler).toBeTypeOf('function')
    expect(clearAuthHandler).toBeTypeOf('function')

    mockSendUserMessage.mockResolvedValue({ delivery: 1, echoEntryId: 'u_ipc' })

    // 1. did-navigate releases lock
    const sender1 = makeFakeSender(101)
    await rpcHandler(
      { sender: sender1 },
      {
        accountId: 'acc-ipc',
        op: 'sendUserMessage',
        agentId: 'ag-ipc',
        sessionId: '',
        messageId: 'm_nav',
        text: 'hello'
      }
    )
    expect(coordinator.isTurnMutexHeldBy('acc-ipc', 'ag-ipc', 'renderer:101', 'm_nav')).toBe(true)
    sender1.emit('did-navigate')
    expect(coordinator.hasActiveTurnMutex('acc-ipc', 'ag-ipc')).toBe(false)

    // 2. render-process-gone releases lock
    const sender2 = makeFakeSender(102)
    await rpcHandler(
      { sender: sender2 },
      {
        accountId: 'acc-ipc',
        op: 'sendUserMessage',
        agentId: 'ag-ipc',
        sessionId: '',
        messageId: 'm_gone',
        text: 'hello'
      }
    )
    expect(coordinator.hasActiveTurnMutex('acc-ipc', 'ag-ipc')).toBe(true)
    sender2.emit('render-process-gone')
    expect(coordinator.hasActiveTurnMutex('acc-ipc', 'ag-ipc')).toBe(false)

    // 3. destroyed releases lock
    const sender3 = makeFakeSender(103)
    await rpcHandler(
      { sender: sender3 },
      {
        accountId: 'acc-ipc',
        op: 'sendUserMessage',
        agentId: 'ag-ipc',
        sessionId: '',
        messageId: 'm_destroy',
        text: 'hello'
      }
    )
    expect(coordinator.hasActiveTurnMutex('acc-ipc', 'ag-ipc')).toBe(true)
    sender3.emit('destroyed')
    expect(coordinator.hasActiveTurnMutex('acc-ipc', 'ag-ipc')).toBe(false)

    // 4. clearAuth releases lock and clears authoritative agent cache
    coordinator.recordAuthoritativeAgents('acc-ipc', ['ag-ipc'])
    const sender4 = makeFakeSender(104)
    await rpcHandler(
      { sender: sender4 },
      {
        accountId: 'acc-ipc',
        op: 'sendUserMessage',
        agentId: 'ag-ipc',
        sessionId: '',
        messageId: 'm_clear',
        text: 'hello'
      }
    )
    expect(coordinator.hasActiveTurnMutex('acc-ipc', 'ag-ipc')).toBe(true)
    await clearAuthHandler({}, 'acc-ipc')
    expect(coordinator.hasActiveTurnMutex('acc-ipc', 'ag-ipc')).toBe(false)
    expect(coordinator.hasAuthoritativeAgentSnapshot('acc-ipc')).toBe(false)
  })

  it('keeps the login when the withdrawal of what it shares could not be saved', async () => {
    registerGrokIpc()
    const accountGone = vi.fn(() => { throw new Error('ENOSPC') })
    setGrokAccountListener({ accountGone, changed: () => undefined })
    mockClearCreds.mockClear()
    try {
      await expect(ipcHandlers.get(GROK_CHANNELS.clearAuth)!({}, '*')).rejects.toThrow('没有退出')
      expect(accountGone).toHaveBeenCalledWith('*')
      expect(mockClearCreds).not.toHaveBeenCalled()
    } finally {
      setGrokAccountListener(undefined)
    }
  })

  it('P2-7 & P2-9: listAgents populates main-process authoritative roster and listTranscriptEntries tags Hub-relayed entries by exact ID', async () => {
    mockListAgents.mockResolvedValueOnce({ agents: [{ id: 'ag-auth-1' }, { agent_id: 'ag-auth-2' }] })
    const agentsRes = await runGrokRpc({ accountId: 'acc-2', op: 'listAgents' }, undefined, { coordinator })
    expect(agentsRes.ok).toBe(true)
    expect(coordinator.hasAuthoritativeAgent('acc-2', 'ag-auth-1')).toBe(true)
    expect(coordinator.hasAuthoritativeAgent('acc-2', 'ag-auth-2')).toBe(true)
    expect(coordinator.hasAuthoritativeAgent('acc-2', 'ag-forged')).toBe(false)

    coordinator.recordSendLedgerState({
      grokMessageId: 'tNu_relayed_99',
      hubId: 'hub-1',
      accountId: 'acct-1',
      routeKey: 'hub-1::grok::acct-1::b1',
      localAccountId: 'acc-2',
      agentId: 'ag-auth-1',
      state: 'completed',
      echoEntryId: 'u_relayed_99',
      assistantEntryIds: ['a_relayed_99']
    })

    mockListTranscriptEntries.mockResolvedValueOnce({
      entries: [
        { entryId: 'u_local_pre', seq: '1', updatedSeq: '1', role: 'user', text: 'Pre-auth local' },
        { entryId: 'a_local_pre', seq: '2', updatedSeq: '2', role: 'assistant', text: 'Pre-auth reply' },
        { entryId: 'u_relayed_99', seq: '3', updatedSeq: '3', role: 'user', clientNonce: 'tNu_relayed_99', text: 'Via Hub' },
        { entryId: 'a_relayed_99', seq: '4', updatedSeq: '4', role: 'assistant', requestId: 'tNu_relayed_99', text: 'Hub reply' },
        { entryId: 'a_official_post', seq: '5', updatedSeq: '5', role: 'assistant', requestId: 'official_req', text: 'Official App post' }
      ]
    })

    const histRes = await runGrokRpc(
      { accountId: 'acc-2', op: 'listTranscriptEntries', agentId: 'ag-auth-1', sessionId: '', limit: 20 },
      undefined,
      { coordinator }
    )
    expect(histRes.ok).toBe(true)
    if (!histRes.ok) return
    const hydrated = (histRes.data as { hydrated: Array<{ id: string; relayedViaHub?: boolean }> }).hydrated
    expect(hydrated.find((r) => r.id === 'u_local_pre')?.relayedViaHub).toBeUndefined()
    expect(hydrated.find((r) => r.id === 'grok_a_local_pre')?.relayedViaHub).toBeUndefined()
    expect(hydrated.find((r) => r.id === 'u_relayed_99')?.relayedViaHub).toBe(true)
    expect(hydrated.find((r) => r.id === 'grok_a_relayed_99')?.relayedViaHub).toBe(true)
    expect(hydrated.find((r) => r.id === 'grok_a_official_post')?.relayedViaHub).toBeUndefined()
  })

  it('RHEA-963: dual-field listAgents aligns authoritative roster, watch subscription, P1-13 suppression, and exportRecipe on canonical agentId', async () => {
    const dualFieldAgents = [
      {
        id: 'row-uuid-1',
        agentId: 'canon-agent-1',
        legacyAgentId: 'canon-agent-1',
        name: 'QA Probe Bot',
        description: 'Dual-field canonical agent metadata',
        avatarShape: 'cube',
        avatarColor: 'emerald',
        harness: 'GROK_BOT_AGENT_HARNESS_KIND_TEMPORAL'
      }
    ]
    mockListAgents.mockResolvedValueOnce({ agents: dualFieldAgents })

    const listRes = await runGrokRpc({ accountId: 'acc-dual', op: 'listAgents' }, undefined, { coordinator })
    expect(listRes.ok).toBe(true)

    // 1. Authoritative roster records canonical `canon-agent-1` ONLY (never row UUID `row-uuid-1`).
    expect(coordinator.hasAuthoritativeAgent('acc-dual', 'canon-agent-1')).toBe(true)
    expect(coordinator.hasAuthoritativeAgent('acc-dual', 'row-uuid-1')).toBe(false)

    // 2. Watch subscription receives canonical `['canon-agent-1']`, matching P1-11/P1-13 key space.
    expect(ensureGrokAccountWatch).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acc-dual',
        agentIds: ['canon-agent-1']
      })
    )

    // 3. P1-13 suppression hits when watch emits under canonical `canon-agent-1` (zero key-space drift).
    coordinator.registerRelayTurn({
      localAccountId: 'acc-dual',
      agentId: 'canon-agent-1',
      grokMessageId: 'tNu_dual_1',
      echoEntryId: 'u_dual_1',
      requestId: 'tNu_dual_1'
    })
    const parsedAssistant = {
      entryId: 'a_dual_1',
      seq: '10',
      updatedSeq: '10',
      role: 'assistant' as const,
      kind: 'send-message',
      text: 'Hello from canonical watch',
      createdAtMs: 1,
      hasTimestamp: true,
      isStreaming: false,
      requestId: 'tNu_dual_1'
    }
    expect(
      coordinator.shouldSuppressWatchAssistantEntry('acc-dual', 'canon-agent-1', parsedAssistant)
    ).toBe(true)
    expect(
      coordinator.shouldSuppressWatchAssistantEntry('acc-dual', 'row-uuid-1', parsedAssistant)
    ).toBe(false)

    // 4. exportRecipe matches the real agent metadata by canonical `agentId` instead of falling back to stub.
    mockListAgents.mockResolvedValueOnce({ agents: dualFieldAgents })
    mockUnary.mockResolvedValue({})
    const recipeRes = await runGrokRpc(
      { accountId: 'acc-dual', op: 'exportRecipe', agentId: 'canon-agent-1' },
      undefined,
      { coordinator }
    )
    expect(recipeRes.ok).toBe(true)
    if (!recipeRes.ok) return
    const recipe = recipeRes.data as {
      agent: { name: string; description: string; avatarShape: string; avatarColor: string; harness: string }
    }
    expect(recipe.agent).toEqual({
      name: 'QA Probe Bot',
      description: 'Dual-field canonical agent metadata',
      avatarShape: 'cube',
      avatarColor: 'emerald',
      harness: 'GROK_BOT_AGENT_HARNESS_KIND_TEMPORAL'
    })
  })
})
