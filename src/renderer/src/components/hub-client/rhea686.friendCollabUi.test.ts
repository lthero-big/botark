import { testDoc, clickNode, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  CollabRunUpdatedPayload,
  CollabThreadUpdatedPayload,
  FriendCollabRun,
  FriendCollabThread
} from '@shared/hub/friendCollab'
import { canRetryCollabRun } from '@shared/hub/friendCollab'
import type { BotRouteTuple } from '@shared/hub/types'
import {
  ActiveCollabRunsStrip,
  CollabHistoryDrawer,
  FriendCollabRunCard
} from '@/components/hub-client/FriendCollabUI'
import { HubConversationInspector } from '@/components/hub-client/HubConversationInspector'
import {
  clearLunaChatDraftsForTests,
  clearLunaReadingPositionsForTests,
  LunaChatPane
} from '@/components/hub-client/LunaChatPane'
import { BotList } from '@/components/sidebar/BotList'
import { LiveRunsNavButton } from '@/components/sidebar/LiveRunsNavButton'
import { clearCollapsibleStateForTests } from '@/components/ui/CollapsibleSection'
import { LiveRunsOverviewPanel } from '@/components/workspace/LiveRunsOverviewPanel'
import {
  archiveCollabThread,
  cancelCollabRun,
  createCollabThread,
  fetchCollabRuns,
  fetchCollabThreadDetail,
  fetchCollabThreads,
  reopenCollabThread,
  retryCollabRun
} from '@/services/hubClient'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  mergeCollabRunUpdate,
  mergeCollabThreadUpdate,
  useHubConnectionStore,
  type HubServerProfile
} from '@/store/hubConnectionStore'
import { useBotStore } from '@/store/botStore'
import {
  collectLiveRuns,
  FRIEND_COLLAB_STUCK_THRESHOLD_MS,
  isFriendCollabRunStuck
} from '@/workspace/liveRunsModel'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

const HUB_ID = 'hub_rust_18852'
const ACCOUNT_ID = 'acc_alice'
const CONV_DM = 'conv_01960000-0000-7000-8000-000000000001'
const CONV_DEL_INTERNAL = 'conv_01960000-0000-7000-8000-000000000009'
const ROUTE_A: BotRouteTuple = {
  hubId: HUB_ID,
  providerId: 'gemini',
  accountId: ACCOUNT_ID,
  botId: 'bot_alpha'
}
const ROUTE_B: BotRouteTuple = {
  hubId: HUB_ID,
  providerId: 'gemini',
  accountId: ACCOUNT_ID,
  botId: 'bot_beta'
}

let roots: Array<{ root: Root; container: ReturnType<typeof testDoc.createElement> }> = []

function mount(el: ReturnType<typeof createElement>) {
  const container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  act(() => {
    root.render(el)
  })
  roots.push({ root, container })
  return { root, container }
}

function makeThread(overrides: Partial<FriendCollabThread> = {}): FriendCollabThread {
  return {
    collabThreadId: 'cth_01960000-0000-7000-8000-000000000101',
    tenantId: 'tenant_default',
    hubId: HUB_ID,
    collabScopeKey: 'a'.repeat(64),
    sourceConversationId: CONV_DM,
    backingConversationId: CONV_DEL_INTERNAL,
    callerRoute: ROUTE_A,
    callerRouteKey: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_alpha`,
    callerDisplayName: 'Alpha',
    targetRoute: ROUTE_B,
    targetRouteKey: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_beta`,
    targetDisplayName: 'Beta',
    targetAccountAlias: '研发账号',
    topicKey: 'topic_arch',
    topicLabel: '架构评审',
    permissionBoundaryHash: 'b'.repeat(64),
    status: 'active',
    turnCount: 2,
    memoryVersion: 2,
    lastRunId: 'fcr_01960000-0000-7000-8000-000000000202',
    createdByActorId: 'user_alice',
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_020_000,
    ...overrides
  }
}

function makeRun(overrides: Partial<FriendCollabRun> = {}): FriendCollabRun {
  return {
    runId: 'fcr_01960000-0000-7000-8000-000000000201',
    tenantId: 'tenant_default',
    hubId: HUB_ID,
    collabThreadId: 'cth_01960000-0000-7000-8000-000000000101',
    collabScopeKey: 'a'.repeat(64),
    correlationId: 'corr_001',
    sourceConversationId: CONV_DM,
    sourceMessageId: 'msg_1',
    callerRoute: ROUTE_A,
    callerRouteKey: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_alpha`,
    callerDisplayName: 'Alpha',
    targetRoute: ROUTE_B,
    targetRouteKey: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_beta`,
    targetDisplayName: 'Beta',
    targetAccountAlias: '研发账号',
    initiatedByActorId: 'user_alice',
    topicKey: 'topic_arch',
    turnIndex: 2,
    state: 'completed',
    stageLabel: 'completed',
    idempotencyKey: 'idem_1',
    dedupKey: 'c'.repeat(64),
    retryable: false,
    coreQuestion: '请基于第 1 轮结论补充缓存失效策略',
    replySummary: '建议采用事件版本号 + 断线对账双保险策略。',
    contextAudit: {
      modeUsed: 'stateless_collab_rebuilt',
      includedRunIds: ['fcr_01960000-0000-7000-8000-000000000200'],
      memoryVersion: 2,
      recentTurnsIncluded: 1,
      estimatedTokens: 320,
      transmittedBytes: 1280,
      droppedExcerptCount: 0,
      droppedArtifactCount: 0,
      redactedSecretCount: 0,
      includesFullUserDm: false
    },
    createdAtMs: 1_700_000_010_000,
    startedAtMs: 1_700_000_010_100,
    updatedAtMs: 1_700_000_012_000,
    completedAtMs: 1_700_000_012_000,
    ...overrides
  }
}

function seedHubStore(options?: {
  collabSupported?: boolean
  collabRuns?: FriendCollabRun[]
  collabThreads?: FriendCollabThread[]
  includeLegacyDelegationPreview?: boolean
}) {
  const profile: HubServerProfile = {
    id: 'srv_rust',
    displayName: 'Rust Hub 18852',
    endpointUrl: 'http://127.0.0.1:18852',
    wsUrl: 'ws://127.0.0.1:18852/api/hub/v1/ws',
    hubId: HUB_ID,
    hubVersion: '0.28.0',
    hubRuntime: 'rust',
    protocolVersion: '1',
    minClientVersion: '0.27.0',
    compatibility: null,
    latencyMs: 4,
    serverTimeMs: Date.now(),
    clockOffsetMs: 0,
    tlsEnabled: false,
    userAuthEnabled: true,
    connectionState: 'connected',
    lastError: null,
    lastProbedAtMs: Date.now(),
    accounts: [
      {
        accountId: ACCOUNT_ID,
        tenantId: 'tenant_default',
        ownerId: 'user_alice',
        deviceId: 'dev_web_1',
        deviceName: 'Web Test',
        deviceKeyFingerprint: 'fp_1',
        sessionId: 'sess_1',
        accessToken: 'tok_synthetic_access',
        refreshToken: 'tok_synthetic_refresh',
        accessExpiresAtMs: Date.now() + 3_600_000,
        refreshExpiresAtMs: Date.now() + 86_400_000,
        scopes: ['sync:read', 'sync:write'],
        pairedAtMs: Date.now(),
        authMode: 'user_password'
      }
    ]
  }
  const scopeKey = makeHubScopeKey(HUB_ID, ACCOUNT_ID)
  const baseScope = createEmptyScopedHubData(HUB_ID, ACCOUNT_ID)
  const previews = [
    {
      conversationId: CONV_DM,
      kind: 'dm' as const,
      surface: 'inbox' as const,
      title: 'Alpha',
      primaryBotRoute: ROUTE_A,
      lastVisibleSeq: 2,
      lastMessagePreview: '已整理完方案',
      lastActivityAtMs: 1_700_000_012_000,
      unreadCount: 0,
      pinned: false
    },
    ...(options?.includeLegacyDelegationPreview
      ? [
          {
            conversationId: CONV_DEL_INTERNAL,
            kind: 'delegation' as const,
            title: '临时委派会话不应出现在普通列表',
            primaryBotRoute: ROUTE_B,
            lastVisibleSeq: 1,
            lastMessagePreview: '内部协作消息',
            lastActivityAtMs: 1_700_000_015_000,
            unreadCount: 2,
            pinned: false
          }
        ]
      : [])
  ]

  useHubConnectionStore.setState({
    profiles: [profile],
    activeProfileId: profile.id,
    activeAccountId: ACCOUNT_ID,
    wsStatus: 'connected',
    wsManualDisconnected: false,
    wsLastRevokeReason: null,
    syncing: false,
    activeBotRunsByConversationId: {},
    notice: null,
    scopedData: {
      [scopeKey]: {
        ...baseScope,
        previews,
        conversationsById: {
          [CONV_DM]: {
            tenantId: 'tenant_default',
            accountId: ACCOUNT_ID,
            conversationId: CONV_DM,
            kind: 'dm',
            surface: 'inbox',
            title: 'Alpha',
            primaryBotRoute: ROUTE_A,
            createdBy: 'user_alice',
            createdAtMs: 1_700_000_000_000,
            updatedAtMs: 1_700_000_012_000,
            latestSeq: 2,
            participants: [
              {
                participantId: 'user_alice',
                kind: 'human',
                role: 'owner',
                displayName: 'Alice',
                joinedAtMs: 1_700_000_000_000
              },
              {
                participantId: 'bot_alpha',
                kind: 'bot',
                role: 'bot',
                displayName: 'Alpha',
                platformId: 'gemini',
                accountId: ACCOUNT_ID,
                accountAlias: '研发账号',
                route: ROUTE_A,
                joinedAtMs: 1_700_000_000_000
              }
            ]
          }
        },
        messagesByConversationId: {
          [CONV_DM]: [
            {
              tenantId: 'tenant_default',
              messageId: 'msg_1',
              conversationId: CONV_DM,
              seq: 1,
              authorId: 'user_alice',
              authorKind: 'human',
              authorDeviceId: 'dev_web_1',
              text: '帮我再问一下 Beta 缓存失效策略',
              version: 1,
              status: 'active',
              createdAtMs: 1_700_000_009_000,
              updatedAtMs: 1_700_000_009_000
            },
            {
              tenantId: 'tenant_default',
              messageId: 'msg_2',
              conversationId: CONV_DM,
              seq: 2,
              authorId: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_alpha`,
              authorKind: 'bot',
              authorDisplayName: 'Alpha',
              authorRoute: ROUTE_A,
              authorDeviceId: 'hub',
              text: '我已结合第 1 轮背景向 Beta 确认：建议采用版本号 + 断线对账双保险。',
              version: 1,
              status: 'active',
              createdAtMs: 1_700_000_012_500,
              updatedAtMs: 1_700_000_012_500
            }
          ]
        },
        bots: [
          {
            tenantId: 'tenant_default',
            route: ROUTE_A,
            routeKey: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_alpha`,
            displayName: 'Alpha',
            providerId: 'gemini',
            accountAlias: '研发账号',
            disambiguationLabel: 'Alpha · 研发账号',
            collaborationMode: 'shared_workspace',
            enabled: true,
            locality: 'cloud_bot',
            onlineStatus: 'online',
            capabilities: ['analysis'],
            acceptsDelegation: true
          },
          {
            tenantId: 'tenant_default',
            route: ROUTE_B,
            routeKey: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_beta`,
            displayName: 'Beta',
            providerId: 'gemini',
            accountAlias: '研发账号',
            disambiguationLabel: 'Beta · 研发账号',
            collaborationMode: 'shared_workspace',
            enabled: true,
            locality: 'cloud_bot',
            onlineStatus: 'online',
            capabilities: ['analysis'],
            acceptsDelegation: true
          }
        ],
        activeConversationId: CONV_DM,
        collabSupported: options?.collabSupported ?? true,
        collabRuns: options?.collabRuns ?? [],
        collabThreads: options?.collabThreads ?? []
      }
    }
  })
}

beforeEach(() => {
  clearCollapsibleStateForTests()
  clearLunaChatDraftsForTests()
  clearLunaReadingPositionsForTests()
  useBotStore.setState({ bots: [], accounts: {}, messages: {}, typing: {}, activity: {} })
})

afterEach(() => {
  for (const item of roots) {
    act(() => item.root.unmount())
    testDoc.body.removeChild(item.container)
  }
  roots = []
  vi.restoreAllMocks()
})

describe('RHEA-686 Rust Hub Collab API, Store WS Merge & Graceful Degradation', () => {
  it('calls all 8 Rust Hub /api/hub/v1/collab/* endpoints with camelCase contracts and parses nested error envelopes', async () => {
    const calls: Array<{ url: string; method: string; body?: string; headers: Record<string, string> }> = []
    const auth = {
      endpointUrl: 'http://127.0.0.1:18852',
      accessToken: 'tok_test',
      clockOffsetMs: 0
    }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const headers = (init?.headers ?? {}) as Record<string, string>
      calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined, headers })

      if (url.includes('/collab/runs?') || url.endsWith('/collab/runs')) {
        return new Response(
          JSON.stringify({ ok: true, activeCount: 1, runs: [makeRun({ state: 'waiting_reply' })], serverTimeMs: 100 }),
          { status: 200 }
        )
      }
      if (url.includes('/cancel')) {
        return new Response(
          JSON.stringify({ ok: true, run: makeRun({ state: 'cancelled' }), alreadyTerminal: false, abortedUpstream: true }),
          { status: 200 }
        )
      }
      if (url.includes('/retry')) {
        return new Response(
          JSON.stringify({ ok: true, deduplicated: false, run: makeRun({ runId: 'fcr_retry_1', state: 'queued' }), retriedFromRunId: 'fcr_1' }),
          { status: 201 }
        )
      }
      if (url.includes('/archive')) {
        return new Response(
          JSON.stringify({
            ok: false,
            error: { code: 'THREAD_HAS_ACTIVE_RUNS', message: 'active runs present' }
          }),
          { status: 409 }
        )
      }
      if (url.includes('/reopen')) {
        return new Response(
          JSON.stringify({ ok: true, thread: makeThread({ status: 'active' }), changed: true }),
          { status: 200 }
        )
      }
      if (url.includes('/collab/threads/cth_')) {
        return new Response(
          JSON.stringify({ ok: true, thread: makeThread(), memory: null, runs: [makeRun()] }),
          { status: 200 }
        )
      }
      if (url.includes('/collab/threads') && method === 'POST') {
        return new Response(
          JSON.stringify({ ok: true, created: true, thread: makeThread({ topicKey: 'topic_new' }) }),
          { status: 201 }
        )
      }
      return new Response(JSON.stringify({ ok: true, threads: [makeThread()] }), { status: 200 })
    })

    const runsRes = await fetchCollabRuns(auth, { activeOnly: true, sourceConversationId: CONV_DM })
    expect(runsRes.activeCount).toBe(1)
    expect(calls[0]!.url).toContain('activeOnly=true')

    const cancelRes = await cancelCollabRun(auth, 'fcr_1', { reason: 'user_stop' })
    expect(cancelRes.abortedUpstream).toBe(true)
    expect(calls[1]!.headers['X-Hub-Nonce']).toBeTruthy()
    expect(calls[1]!.headers['Idempotency-Key']).toBeTruthy()

    const retryRes = await retryCollabRun(auth, 'fcr_1', { retryIdempotencyKey: 'idem_retry_1' })
    expect(retryRes.run.runId).toBe('fcr_retry_1')
    expect(JSON.parse(calls[2]!.body!).retryIdempotencyKey).toBe('idem_retry_1')

    const threadsRes = await fetchCollabThreads(auth, { sourceConversationId: CONV_DM, includeLegacy: true })
    expect(threadsRes.threads).toHaveLength(1)

    const detailRes = await fetchCollabThreadDetail(auth, 'cth_01960000-0000-7000-8000-000000000101')
    expect(detailRes.runs).toHaveLength(1)

    const createdRes = await createCollabThread(auth, {
      sourceConversationId: CONV_DM,
      callerRoute: ROUTE_A,
      targetRoute: ROUTE_B,
      topicKey: 'topic_new',
      topicLabel: '新主题'
    })
    expect(createdRes.created).toBe(true)

    await expect(
      archiveCollabThread(auth, 'cth_01960000-0000-7000-8000-000000000101')
    ).rejects.toMatchObject({ status: 409, code: 'THREAD_HAS_ACTIVE_RUNS' })

    const reopenRes = await reopenCollabThread(auth, 'cth_01960000-0000-7000-8000-000000000101')
    expect(reopenRes.changed).toBe(true)
  })

  it('gracefully degrades without error toast when legacy TS Hub (18842) returns 404 on /api/hub/v1/collab/*', async () => {
    seedHubStore({ collabSupported: undefined })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/hub/v1/collab/')) {
        return new Response(JSON.stringify({ ok: false, code: 'NOT_FOUND', message: 'not found' }), {
          status: 404
        })
      }
      if (url.includes('/conversations/previews')) {
        return new Response(
          JSON.stringify({
            ok: true,
            previews: [
              {
                conversationId: CONV_DM,
                kind: 'dm',
                title: 'Alpha',
                lastVisibleSeq: 1,
                lastActivityAtMs: 1000,
                unreadCount: 0,
                pinned: false
              },
              {
                conversationId: CONV_DEL_INTERNAL,
                kind: 'delegation',
                title: 'Legacy Temp Delegation',
                lastVisibleSeq: 1,
                lastActivityAtMs: 2000,
                unreadCount: 0,
                pinned: false
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (url.includes('/snapshot')) {
        return new Response(
          JSON.stringify({
            conversation: {
              tenantId: 'tenant_default',
              accountId: ACCOUNT_ID,
              conversationId: CONV_DM,
              kind: 'dm',
              title: 'Alpha',
              createdBy: 'user_alice',
              createdAtMs: 1000,
              updatedAtMs: 1000,
              latestSeq: 1,
              participants: []
            },
            resumeCursor: 'cur_1',
            messages: [],
            watermark: {
              conversationId: CONV_DM,
              principalId: 'user_alice',
              lastReadSeq: 1,
              lastDeliveredSeq: 1,
              unreadCount: 0,
              unreadMentionCount: 0,
              updatedAtMs: 1000
            }
          }),
          { status: 200 }
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          bots: [],
          nodes: [],
          delegations: [],
          grants: [],
          connectors: [],
          policy: { workspaceMode: 'shared_workspace', accountId: ACCOUNT_ID }
        }),
        { status: 200 }
      )
    })

    await useHubConnectionStore.getState().syncActiveHub()
    const scoped = useHubConnectionStore.getState().getActiveScopedData()
    expect(scoped?.collabSupported).toBe(false)
    expect(scoped?.collabRuns).toEqual([])
    expect(scoped?.collabThreads).toEqual([])
    expect(useHubConnectionStore.getState().notice).toBeNull()

    // UI cleanly hides collab history button and filters legacy delegation out of BotList
    const { container: chatContainer } = mount(createElement(LunaChatPane))
    expect(findByTestId(chatContainer, 'chat-open-collab-history-btn')).toBeUndefined()
    expect(findByTestId(chatContainer, 'active-collab-runs-strip')).toBeUndefined()

    const { container: listContainer } = mount(createElement(BotList))
    expect(findByTestId(listContainer, `hub-conv-row-${CONV_DM}`)).toBeTruthy()
    expect(findByTestId(listContainer, `hub-conv-row-${CONV_DEL_INTERNAL}`)).toBeUndefined()
  })

  it('enforces cross-Hub guard, monotonic updatedAtMs, and irreversible terminal states in WS merge', () => {
    const activeRun = makeRun({
      runId: 'fcr_ws_1',
      state: 'waiting_reply',
      updatedAtMs: 5000,
      coreQuestion: '保留原核心问题'
    })
    const completedPayload: CollabRunUpdatedPayload = {
      runId: 'fcr_ws_1',
      collabThreadId: activeRun.collabThreadId,
      collabScopeKey: activeRun.collabScopeKey,
      sourceConversationId: CONV_DM,
      sourceMessageId: 'msg_1',
      callerRoute: ROUTE_A,
      callerDisplayName: 'Alpha',
      targetRoute: ROUTE_B,
      targetDisplayName: 'Beta',
      topicKey: 'topic_arch',
      turnIndex: 2,
      state: 'completed',
      stageLabel: 'completed',
      isActive: false,
      retryable: false,
      startedAtMs: 4000,
      updatedAtMs: 6000,
      completedAtMs: 6000
    }
    const afterComplete = mergeCollabRunUpdate([activeRun], completedPayload, HUB_ID)
    expect(afterComplete[0]!.state).toBe('completed')
    // Preserves rich HTTP field `coreQuestion` not present in allowlisted WS payload
    expect(afterComplete[0]!.coreQuestion).toBe('保留原核心问题')

    // Terminal -> active reversal MUST be rejected
    const illegalRevert = mergeCollabRunUpdate(
      afterComplete,
      { ...completedPayload, state: 'waiting_reply', isActive: true, updatedAtMs: 7000 },
      HUB_ID
    )
    expect(illegalRevert[0]!.state).toBe('completed')

    // Cross-Hub spoof MUST be rejected
    const crossHub = mergeCollabRunUpdate(
      afterComplete,
      {
        ...completedPayload,
        runId: 'fcr_foreign',
        callerRoute: { ...ROUTE_A, hubId: 'hub_other' }
      },
      HUB_ID
    )
    expect(crossHub.find((r) => r.runId === 'fcr_foreign')).toBeUndefined()

    // Thread WS update merges cleanly and rejects stale timestamp
    const th = makeThread({ status: 'active', updatedAtMs: 5000 })
    const thPayload: CollabThreadUpdatedPayload = {
      collabThreadId: th.collabThreadId,
      collabScopeKey: th.collabScopeKey,
      sourceConversationId: CONV_DM,
      callerRoute: ROUTE_A,
      targetRoute: ROUTE_B,
      topicKey: th.topicKey,
      topicLabel: th.topicLabel,
      status: 'archived',
      turnCount: 2,
      memoryVersion: 2,
      updatedAtMs: 6000,
      archivedAtMs: 6000
    }
    const afterArchive = mergeCollabThreadUpdate([th], thPayload, HUB_ID)
    expect(afterArchive[0]!.status).toBe('archived')
    const afterStale = mergeCollabThreadUpdate(
      afterArchive,
      { ...thPayload, status: 'active', updatedAtMs: 4000 },
      HUB_ID
    )
    expect(afterStale[0]!.status).toBe('archived')
  })

  it('prevents duplicate cancel/retry POSTs on rapid double-click via in-flight lock', async () => {
    seedHubStore({ collabRuns: [makeRun({ runId: 'fcr_double_1', state: 'waiting_reply' })] })
    let cancelCalls = 0
    let resolveCancel!: (res: Response) => void
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/cancel')) {
        cancelCalls += 1
        return new Promise<Response>((resolve) => {
          resolveCancel = resolve
        })
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    })

    const p1 = useHubConnectionStore.getState().cancelFriendCollabRun('fcr_double_1')
    const p2 = useHubConnectionStore.getState().cancelFriendCollabRun('fcr_double_1')
    const r2 = await p2
    expect(r2.ok).toBe(false)
    expect(cancelCalls).toBe(1)

    resolveCancel(
      new Response(
        JSON.stringify({
          ok: true,
          run: makeRun({ runId: 'fcr_double_1', state: 'cancelled' }),
          alreadyTerminal: false,
          abortedUpstream: true
        }),
        { status: 200 }
      )
    )
    const r1 = await p1
    expect(r1.ok).toBe(true)
    expect(cancelCalls).toBe(1)
  })
})

describe('RHEA-686 Active Runs Model, 120s Stuck Indicator & Unified Panels', () => {
  it('collects only active FriendCollabRuns, derives 120s stuck warning, and updates LiveRunsNavButton & LiveRunsOverviewPanel', () => {
    const baseNow = 1_700_000_200_000
    const stuckActive = makeRun({
      runId: 'fcr_stuck_1',
      state: 'waiting_reply',
      startedAtMs: baseNow - 150_000,
      updatedAtMs: baseNow - (FRIEND_COLLAB_STUCK_THRESHOLD_MS + 5_000)
    })
    const completedRun = makeRun({
      runId: 'fcr_done_1',
      state: 'completed',
      updatedAtMs: baseNow - 1_000,
      completedAtMs: baseNow - 1_000
    })

    expect(isFriendCollabRunStuck(stuckActive, baseNow)).toBe(true)
    expect(isFriendCollabRunStuck(completedRun, baseNow)).toBe(false)

    const items = collectLiveRuns({
      bots: [],
      accounts: {},
      messages: {},
      typing: {},
      activity: {},
      rooms: [],
      speakers: {},
      turnProgress: {},
      liveReplies: {},
      now: baseNow,
      friendCollabRuns: [stuckActive, completedRun]
    })

    expect(items).toHaveLength(1)
    expect(items[0]!.kind).toBe('friend_collab')
    expect(items[0]!.waitingOn).toBe('stalled')
    if (items[0]!.kind === 'friend_collab') {
      expect(items[0]!.stuck).toBe(true)
      expect(items[0]!.runId).toBe('fcr_stuck_1')
    }

    seedHubStore({ collabRuns: [stuckActive, completedRun], collabThreads: [makeThread()] })

    const { container: navContainer } = mount(createElement(LiveRunsNavButton))
    expect(findByTestId(navContainer, 'live-runs-nav-badge')?.textContent).toContain('1')

    const { container: overviewContainer } = mount(
      createElement(LiveRunsOverviewPanel, { now: baseNow, sync: false })
    )
    expect(findByTestId(overviewContainer, 'live-run-collab-fcr_stuck_1')).toBeTruthy()
    expect(findByTestId(overviewContainer, 'live-run-collab-stuck-fcr_stuck_1')).toBeTruthy()
    expect(findByTestId(overviewContainer, 'live-run-collab-fcr_done_1')).toBeUndefined()
  })

  it('requires 2-step confirmation to cancel an active run in ActiveCollabRunsStrip and disappears when terminal', async () => {
    const active = makeRun({
      runId: 'fcr_strip_1',
      state: 'dispatching',
      startedAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000
    })
    const onCancel = vi.fn(async () => undefined)
    const { container, root } = mount(
      createElement(ActiveCollabRunsStrip, {
        runs: [active],
        now: 1_700_000_130_000,
        onCancelRun: onCancel
      })
    )

    expect(findByTestId(container, 'active-collab-runs-strip')).toBeTruthy()
    expect(findByTestId(container, 'active-collab-stuck-fcr_strip_1')).toBeTruthy()

    // First click reveals confirmation controls without calling onCancel yet
    const trigger = findByTestId(container, 'collab-cancel-trigger-fcr_strip_1')
    expect(trigger).toBeTruthy()
    act(() => clickNode(trigger!))
    expect(onCancel).not.toHaveBeenCalled()

    const confirmBtn = findByTestId(container, 'collab-cancel-confirm-fcr_strip_1')
    expect(confirmBtn).toBeTruthy()
    await act(async () => {
      clickNode(confirmBtn!)
      await Promise.resolve()
    })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onCancel).toHaveBeenCalledWith('fcr_strip_1')

    // Once transitioned to terminal, strip disappears completely
    act(() => {
      root.render(
        createElement(ActiveCollabRunsStrip, {
          runs: [{ ...active, state: 'cancelled' }],
          now: 1_700_000_131_000,
          onCancelRun: onCancel
        })
      )
    })
    expect(findByTestId(container, 'active-collab-runs-strip')).toBeUndefined()
  })
})

describe('RHEA-686 Upgraded Collapsible Card, Ordinary List Denoising & History Archive Drawer', () => {
  it('renders FriendCollabRunCard default-collapsed via CollapsibleSection, expands audit/context clue, and exposes Retry for retryable failures', async () => {
    const failedRun = makeRun({
      runId: 'fcr_fail_1',
      state: 'timeout',
      retryable: true,
      errorCode: 'UPSTREAM_TIMEOUT',
      errorMessage: '上游响应超时，游标未推进'
    })
    const onRetry = vi.fn(async () => undefined)
    const onOpenHistory = vi.fn()
    const { container } = mount(
      createElement(FriendCollabRunCard, {
        run: failedRun,
        thread: makeThread(),
        onRetryRun: onRetry,
        onOpenHistory
      })
    )

    // Default collapsed
    const toggle = findByTestId(container, 'collab-run-card-toggle-fcr_fail_1')
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    expect(findByTestId(container, 'collab-run-card-details-fcr_fail_1')).toBeUndefined()

    // Expand card -> reveals continuous context clue, audit summary, retry & history buttons
    act(() => clickNode(toggle!))
    expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    expect(findByTestId(container, 'collab-run-card-context-clue-fcr_fail_1')).toBeTruthy()
    expect(findByTestId(container, 'collab-run-card-audit-summary-fcr_fail_1')?.textContent).toContain(
      '不转发完整私聊'
    )

    const retryBtn = findByTestId(container, 'collab-retry-btn-fcr_fail_1')
    expect(retryBtn).toBeTruthy()
    await act(async () => {
      clickNode(retryBtn!)
      await Promise.resolve()
    })
    expect(onRetry).toHaveBeenCalledWith('fcr_fail_1')

    const historyBtn = findByTestId(container, 'collab-open-history-btn-fcr_fail_1')
    expect(historyBtn).toBeTruthy()
    act(() => clickNode(historyBtn!))
    expect(onOpenHistory).toHaveBeenCalledWith(failedRun.collabThreadId)
  })

  describe('unknown results (RHEA-860)', () => {
    const sentThenTimedOut = makeRun({
      runId: 'fcr_unknown_1',
      state: 'timeout',
      retryable: true,
      retryOfRunId: 'fcr_before',
      errorCode: 'UPSTREAM_TIMEOUT',
      errorMessage: 'raw upstream message',
      outboundMessageId: 'msg_out_1'
    })
    const expectUnknown = (card: ReturnType<typeof testDoc.createElement>) => {
      const shown = card.textContent
      expect(shown).toContain('结果未知')
      expect(shown).toContain('请求可能已送达')
      expect(shown).toContain('不转发完整私聊')
      for (const hidden of ['UPSTREAM_TIMEOUT', 'raw upstream', 'fcr_', 'corr_', 'threadId', '重试本轮']) {
        expect(shown).not.toContain(hidden)
      }
    }

    it('offers no retry and no raw fields on the timeline card', () => {
      const onOpenHistory = vi.fn()
      const { container } = mount(
        createElement(FriendCollabRunCard, {
          run: sentThenTimedOut, defaultOpen: true, onRetryRun: vi.fn(async () => undefined), onOpenHistory
        })
      )
      expectUnknown(container)
      expect(findByTestId(container, 'collab-open-history-btn-fcr_unknown_1')).toBeTruthy()
    })

    it('does the same in the history drawer, where no source message is loaded', async () => {
      const thread = makeThread()
      seedHubStore({ collabThreads: [thread], collabRuns: [] })
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
        new Response(
          JSON.stringify(
            String(input).includes('/collab/threads/cth_')
              ? { ok: true, thread, runs: [sentThenTimedOut] }
              : String(input).includes('/collab/runs')
                ? { ok: true, runs: [] }
                : { ok: true, threads: [thread] }
          ),
          { status: 200 }
        )
      )
      const { container } = mount(
        createElement(CollabHistoryDrawer, {
          open: true, sourceConversationId: CONV_DM, initialThreadId: thread.collabThreadId, onClose: vi.fn()
        })
      )
      const id = 'collab-history-run-card-fcr_unknown_1'
      await vi.waitFor(async () => {
        // A failed assertion inside `act` would keep React from rendering what has loaded.
        await act(async () => { await new Promise((r) => setTimeout(r, 5)) })
        expect(findByTestId(container, id)).toBeDefined()
      })
      act(() => clickNode(findByTestId(container, 'collab-history-run-card-toggle-fcr_unknown_1')!))
      expectUnknown(findByTestId(container, id)!)
    })

    it('blocks the retry request itself, but not for a request that never went out', async () => {
      const neverSent = { ...sentThenTimedOut, runId: 'fcr_unsent', outboundMessageId: undefined }
      const refused = { ...sentThenTimedOut, runId: 'fcr_429', state: 'failed' as const, errorCode: 'UPSTREAM_HTTP_429' }
      expect([sentThenTimedOut, neverSent, refused].map(canRetryCollabRun)).toEqual([false, true, true])
      seedHubStore({ collabRuns: [sentThenTimedOut, neverSent] })
      const posts: string[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (String(input).includes('/retry')) posts.push(String(input))
        return new Response(JSON.stringify({ ok: true, run: neverSent, runs: [], threads: [] }), { status: 200 })
      })
      const { retryFriendCollabRun } = useHubConnectionStore.getState()
      expect(await retryFriendCollabRun('fcr_unknown_1')).toMatchObject({ ok: false, code: 'CONSULT_RESULT_UNKNOWN' })
      expect(posts).toEqual([])
      expect((await retryFriendCollabRun('fcr_unsent')).ok).toBe(true)
      expect(posts).toHaveLength(1)
    })

    it('says delivery is being checked, without raw fields, until a full read arrives', () => {
      const run = { ...sentThenTimedOut, outboundMessageId: undefined, deliveryUnverified: true, stageLabel: '超时，可重试' }
      const card = (r: typeof run) =>
        mount(createElement(FriendCollabRunCard, { run: r, defaultOpen: true, onRetryRun: vi.fn(async () => undefined) }))
          .container.textContent
      const shown = card(run)
      expect(shown).toContain('正在核对送达状态')
      for (const hidden of ['可重试', '重试本轮', 'UPSTREAM_TIMEOUT', 'raw upstream', 'fcr_']) expect(shown).not.toContain(hidden)
      expect(card({ ...run, deliveryUnverified: false })).toContain('重试本轮')
    })

    describe('a run the store has not loaded', () => {
      const unsent = { ...sentThenTimedOut, runId: 'fcr_unsent', outboundMessageId: undefined }
      const thread = makeThread()
      const setup = (opts: { detailOk?: boolean; onDetail?: () => void } = {}) => {
        seedHubStore({ collabThreads: [thread], collabRuns: [] })
        const posts: string[] = []
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
          const url = String(input)
          if (url.includes('/retry')) posts.push(url)
          if (url.includes('/collab/threads/cth_')) {
            opts.onDetail?.()
            if (opts.detailOk === false) return new Response(JSON.stringify({ ok: false, code: 'X' }), { status: 503 })
            return new Response(JSON.stringify({ ok: true, thread, runs: [sentThenTimedOut, unsent] }), { status: 200 })
          }
          return new Response(JSON.stringify({ ok: true, run: unsent, runs: [], threads: [] }), { status: 200 })
        })
        return posts
      }
      const retry = (id: string, threadId?: string) =>
        useHubConnectionStore.getState().retryFriendCollabRun(id, undefined, threadId)
      const cached = () => useHubConnectionStore.getState().getActiveScopedData()!.collabRuns ?? []

      it('is looked up first: possibly delivered is blocked, never sent is retried', async () => {
        const posts = setup()
        expect(await retry('fcr_unknown_1', thread.collabThreadId)).toMatchObject({ ok: false, code: 'CONSULT_RESULT_UNKNOWN' })
        expect(posts).toEqual([])
        useHubConnectionStore.setState((s) => ({
          scopedData: Object.fromEntries(Object.entries(s.scopedData).map(([k, v]) => [k, { ...v, collabRuns: [] }]))
        }))
        expect((await retry('fcr_unsent', thread.collabThreadId)).ok).toBe(true)
        expect(posts).toHaveLength(1)
      })

      it('is not retried when it cannot be looked up', async () => {
        const posts = setup({ detailOk: false })
        expect(await retry('fcr_unsent', thread.collabThreadId)).toMatchObject({ ok: false, code: 'DELIVERY_UNVERIFIED' })
        expect(await retry('fcr_unsent')).toMatchObject({ ok: false, code: 'DELIVERY_UNVERIFIED' })
        expect(posts).toEqual([])
      })

      it('is not retried from another account when the user switches during the lookup', async () => {
        const posts = setup({ onDetail: () => useHubConnectionStore.setState({ activeAccountId: 'someone-else' }) })
        expect(await retry('fcr_unsent', thread.collabThreadId)).toMatchObject({ ok: false, code: 'SCOPE_CHANGED' })
        expect(posts).toEqual([])
      })

      it('is kept from the thread detail, unless a live event was newer', async () => {
        setup()
        const newer = { ...unsent, state: 'completed' as const, updatedAtMs: unsent.updatedAtMs + 1 }
        useHubConnectionStore.setState((s) => ({
          scopedData: Object.fromEntries(Object.entries(s.scopedData).map(([k, v]) => [k, { ...v, collabRuns: [newer] }]))
        }))
        await useHubConnectionStore.getState().fetchCollabThreadDetailById(thread.collabThreadId)
        expect(cached().find((r) => r.runId === 'fcr_unknown_1')?.outboundMessageId).toBe('msg_out_1')
        expect(cached().find((r) => r.runId === 'fcr_unsent')?.state).toBe('completed')
      })
    })

    it('waits for a full read when a live event ends a run, because events omit whether it was sent', async () => {
      const active = makeRun({ runId: 'fcr_live', state: 'waiting_reply', updatedAtMs: 1 })
      const ended = { ...active, state: 'timeout' as const, retryable: true, isActive: false, updatedAtMs: 2 }
      const [run] = mergeCollabRunUpdate([active], ended as unknown as CollabRunUpdatedPayload, HUB_ID)
      expect(run!.deliveryUnverified).toBe(true)
      expect(canRetryCollabRun(run!)).toBe(false)
      const refused = { ...ended, state: 'failed' as const, errorCode: 'DISPATCH_NOT_SENT' }
      const [refusedRun] = mergeCollabRunUpdate([active], refused as unknown as CollabRunUpdatedPayload, HUB_ID)
      expect(canRetryCollabRun(refusedRun!)).toBe(true)

      seedHubStore({ collabRuns: [run!] })
      const urls: string[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        urls.push(String(input))
        return new Response(JSON.stringify({ ok: true, runs: [{ ...active, ...ended }], threads: [] }), { status: 200 })
      })
      expect(await useHubConnectionStore.getState().retryFriendCollabRun('fcr_live')).toMatchObject({ ok: false, code: 'DELIVERY_UNVERIFIED' })
      await vi.waitFor(() =>
        expect(canRetryCollabRun(useHubConnectionStore.getState().getActiveScopedData()!.collabRuns![0]!)).toBe(true)
      )
      expect(urls.some((u) => u.includes('/retry'))).toBe(false)
    })
  })

  it('supports archiving, reopening, legacy read-only notice, and creating a new topic in CollabHistoryDrawer', async () => {
    const activeThread = makeThread({
      collabThreadId: 'cth_active_1',
      status: 'active',
      topicKey: 'topic_arch',
      topicLabel: '架构评审'
    })
    const legacyThread = makeThread({
      collabThreadId: 'cth_legacy_conv_old',
      status: 'archived',
      legacyDelegation: true,
      topicKey: 'legacy',
      topicLabel: '旧委派历史'
    })
    seedHubStore({
      collabThreads: [activeThread, legacyThread],
      collabRuns: [makeRun({ collabThreadId: activeThread.collabThreadId })]
    })

    let archivedFlag = false
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.includes('/collab/threads/cth_active_1/archive') && method === 'POST') {
        archivedFlag = true
        return new Response(
          JSON.stringify({
            ok: true,
            changed: true,
            thread: { ...activeThread, status: 'archived', archivedAtMs: Date.now() }
          }),
          { status: 200 }
        )
      }
      if (url.includes('/collab/threads/cth_active_1/reopen') && method === 'POST') {
        archivedFlag = false
        return new Response(
          JSON.stringify({
            ok: true,
            changed: true,
            thread: { ...activeThread, status: 'active' }
          }),
          { status: 200 }
        )
      }
      if (url.includes('/collab/threads/cth_')) {
        const isLegacy = url.includes('cth_legacy_conv_old')
        const th = isLegacy
          ? legacyThread
          : { ...activeThread, status: archivedFlag ? 'archived' : 'active' }
        return new Response(
          JSON.stringify({
            ok: true,
            thread: th,
            memory: {
              version: 2,
              collabThreadId: th.collabThreadId,
              collabScopeKey: th.collabScopeKey,
              coveredTurnCount: 2,
              coveredSeq: 4,
              entries: [
                {
                  entryId: 'ctm_1',
                  collabThreadId: th.collabThreadId,
                  runId: 'fcr_1',
                  turnIndex: 1,
                  coreQuestion: '第一轮问题',
                  coreAnswer: '第一轮答复',
                  constraints: ['不传完整私聊'],
                  decisions: ['采用版本号同步'],
                  sourceMessageIds: ['m1', 'm2'],
                  coveredSeqRange: [1, 2],
                  version: 1,
                  updatedAtMs: 1000
                }
              ],
              artifactRefs: [],
              updatedAtMs: 2000
            },
            runs: [makeRun({ collabThreadId: th.collabThreadId })]
          }),
          { status: 200 }
        )
      }
      if (url.includes('/collab/threads') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          topicKey?: string
          topicLabel?: string
        }
        return new Response(
          JSON.stringify({
            ok: true,
            created: true,
            thread: makeThread({
              collabThreadId: 'cth_new_topic_1',
              topicKey: body.topicKey ?? 'topic_new',
              topicLabel: body.topicLabel ?? '全新主题',
              turnCount: 0,
              memoryVersion: 0
            })
          }),
          { status: 201 }
        )
      }
      if (url.includes('/collab/threads')) {
        return new Response(
          JSON.stringify({
            ok: true,
            threads: [
              { ...activeThread, status: archivedFlag ? 'archived' : 'active' },
              legacyThread
            ]
          }),
          { status: 200 }
        )
      }
      return new Response(
        JSON.stringify({ ok: true, activeCount: 0, runs: [makeRun()], serverTimeMs: Date.now() }),
        { status: 200 }
      )
    })

    const { container } = mount(
      createElement(CollabHistoryDrawer, {
        open: true,
        sourceConversationId: CONV_DM,
        initialThreadId: 'cth_active_1',
        defaultCallerRoute: ROUTE_A,
        onClose: vi.fn()
      })
    )

    // Wait for async detail fetch
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(findByTestId(container, 'collab-memory-entry-1')).toBeTruthy()

    // Archive active thread
    const archiveBtn = findByTestId(container, 'collab-thread-archive-btn-cth_active_1')
    expect(archiveBtn).toBeTruthy()
    await act(async () => {
      clickNode(archiveBtn!)
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(findByTestId(container, 'collab-thread-reopen-btn-cth_active_1')).toBeTruthy()

    // Reopen archived thread
    const reopenBtn = findByTestId(container, 'collab-thread-reopen-btn-cth_active_1')
    await act(async () => {
      clickNode(reopenBtn!)
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(findByTestId(container, 'collab-thread-archive-btn-cth_active_1')).toBeTruthy()

    // Select legacy read-only thread -> shows read-only notice and NO reopen button
    const legacyBtn = findByTestId(container, 'collab-thread-item-cth_legacy_conv_old')
    expect(legacyBtn).toBeTruthy()
    await act(async () => {
      clickNode(legacyBtn!)
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(findByTestId(container, 'collab-legacy-readonly-notice')).toBeTruthy()
    expect(findByTestId(container, 'collab-thread-reopen-btn-cth_legacy_conv_old')).toBeUndefined()

    // Also verify Inspector displays collab threads summary & button
    const { container: inspContainer } = mount(createElement(HubConversationInspector))
    expect(findByTestId(inspContainer, 'inspector-collab-threads-summary')).toBeTruthy()
    expect(findByTestId(inspContainer, 'inspector-open-collab-history-btn')).toBeTruthy()
    expect(findAll(inspContainer, (el) => el.getAttribute('data-testid')?.startsWith('inspector-collab-thread-') ?? false).length).toBeGreaterThanOrEqual(2)
  })
})
