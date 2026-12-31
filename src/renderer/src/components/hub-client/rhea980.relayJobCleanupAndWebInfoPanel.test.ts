import { testDoc, clickNode, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerBuiltInAdapters } from '@adapters/index'
import { LunaChatPane, clearLunaChatDraftsForTests } from '@/components/hub-client/LunaChatPane'
import { InfoPanel } from '@/components/info/InfoPanel'
import {
  isTerminalJobSupersededBySuccess,
  mergeRelayJobFromWsEvent,
  reconcileRelayJobsWithServer,
  selectVisibleDirectDmRelayJobs,
  sortAndBoundRelayJobs
} from '@/lib/directDmRelayJobs'
import { fetchHubConversationRelayJobs } from '@/services/hubClient'
import { useBotStore } from '@/store/botStore'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore,
  type DirectDmRelayJobView
} from '@/store/hubConnectionStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { HubConversationView, HubMessageView } from '@/services/hubClient'
import type { HubBotDirectoryItem, HubExecutionNodeStatus } from '@shared/hub/types'
import type { Bot, BotAccount } from '@/types'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

registerBuiltInAdapters()

const roots: Array<{ root: Root; container: ReturnType<typeof testDoc.createElement> }> = []

function mount(el: React.ReactElement) {
  const container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  act(() => {
    root.render(el)
  })
  roots.push({ root, container })
  return { root, container }
}

const HUB_ID = 'hub-r980-synth'
const ACCOUNT_ID = 'acct-r980-owner'
const SCOPE_KEY = makeHubScopeKey(HUB_ID, ACCOUNT_ID)
const GROK_ROUTE = { hubId: HUB_ID, providerId: 'grok' as const, accountId: ACCOUNT_ID, botId: 'grok-main-1' }
const GROK_ROUTE_KEY = `${HUB_ID}::grok::${ACCOUNT_ID}::grok-main-1`
const CONV_DM_ID = 'conv_r980_grok_dm'
const CONV_GROUP_ID = 'conv_r980_group'

function makeMsg(params: {
  id: string
  seq: number
  kind: 'human' | 'bot'
  text: string
  createdAtMs: number
  replyToMessageId?: string
  conversationId?: string
}): HubMessageView {
  return {
    tenantId: 't-r980',
    messageId: params.id,
    conversationId: params.conversationId ?? CONV_DM_ID,
    seq: params.seq,
    authorId: params.kind === 'human' ? 'u-owner' : GROK_ROUTE_KEY,
    authorKind: params.kind,
    authorDisplayName: params.kind === 'human' ? 'Owner' : 'Grok 主助手',
    authorDeviceId: params.kind === 'human' ? 'dev-web-r980' : 'node-mac-synth',
    ...(params.kind === 'bot' ? { authorRoute: GROK_ROUTE } : {}),
    text: params.text,
    version: 1,
    status: 'active',
    createdAtMs: params.createdAtMs,
    updatedAtMs: params.createdAtMs,
    ...(params.replyToMessageId ? { replyToMessageId: params.replyToMessageId } : {})
  }
}

function makeOnlineNode(): HubExecutionNodeStatus {
  return {
    tenantId: 't-r980',
    ownerId: 'u-owner',
    nodeId: 'node-mac-synth',
    hubId: HUB_ID,
    accountId: ACCOUNT_ID,
    displayName: 'Mac Mini QA',
    platform: 'mac',
    status: 'online',
    exposedBotKeys: [],
    directDmBotKeys: [],
    mainSessionDirectDmBotKeys: [GROK_ROUTE_KEY],
    catalogBotKeys: [GROK_ROUTE_KEY],
    lastHeartbeatAtMs: Date.now()
  }
}

function makeGrokDirBot(extra: Partial<HubBotDirectoryItem> = {}): HubBotDirectoryItem {
  return {
    tenantId: 't-r980',
    providerId: 'grok',
    route: GROK_ROUTE,
    routeKey: GROK_ROUTE_KEY,
    displayName: 'Grok 主助手',
    accountAlias: '工作号',
    locality: 'desktop_local_node',
    executionNodeId: 'node-mac-synth',
    nodeDisplayName: 'Mac Mini QA',
    connectorState: 'ready',
    executionCapability: 'catalog_only_manual_bridge',
    directDmCapability: 'catalog_only_manual_bridge',
    mainSessionDirectDmAuthorized: true,
    visibilityScope: 'owner_only',
    collaborationMode: 'isolated_account',
    onlineStatus: 'online',
    capabilities: ['analysis', 'coding'],
    acceptsDelegation: false,
    enabled: true,
    disambiguationLabel: 'Grok 主助手 · 工作号',
    ...extra
  }
}

function seedConversationState(opts: {
  convKind?: 'dm' | 'group'
  convId?: string
  messages?: readonly HubMessageView[]
  relayJobs?: readonly DirectDmRelayJobView[]
  dismissedJobIds?: readonly string[]
  bots?: readonly HubBotDirectoryItem[]
  nodes?: readonly HubExecutionNodeStatus[]
  connectors?: ReturnType<typeof createEmptyScopedHubData>['connectors']
  wsStatus?: 'connected' | 'disconnected' | 'reconnecting'
}) {
  const convKind = opts.convKind ?? 'dm'
  const convId = opts.convId ?? (convKind === 'dm' ? CONV_DM_ID : CONV_GROUP_ID)
  const now = Date.now()
  const conv: HubConversationView = {
    tenantId: 't-r980',
    accountId: ACCOUNT_ID,
    conversationId: convId,
    kind: convKind,
    title: convKind === 'dm' ? 'Grok 主助手' : '合成群聊',
    ...(convKind === 'dm' ? { primaryBotRoute: GROK_ROUTE } : {}),
    createdBy: 'u-owner',
    createdAtMs: now - 86_400_000,
    updatedAtMs: now,
    latestSeq: opts.messages?.length ?? 0,
    participants: [
      { participantId: 'u-owner', kind: 'human', role: 'owner', displayName: 'Owner', joinedAtMs: now - 86_400_000 },
      {
        participantId: GROK_ROUTE_KEY,
        kind: 'bot',
        role: 'bot',
        displayName: 'Grok 主助手',
        platformId: 'grok',
        accountId: ACCOUNT_ID,
        accountAlias: '工作号',
        route: GROK_ROUTE,
        joinedAtMs: now - 86_400_000
      }
    ]
  }

  useBotStore.setState({
    bots: [],
    accounts: {},
    messages: {},
    selectedBotId: null,
    infoPanelOpen: true,
    settingsOpen: false
  })

  useHubConnectionStore.setState({
    profiles: [
      {
        id: 'prof-r980',
        displayName: 'Synth Hub',
        endpointUrl: 'https://hub.r980.invalid',
        wsUrl: 'wss://hub.r980.invalid/api/hub/v1/ws',
        hubId: HUB_ID,
        hubVersion: '0.27.1',
        protocolVersion: '1',
        minClientVersion: null,
        compatibility: null,
        latencyMs: 5,
        serverTimeMs: now,
        clockOffsetMs: 0,
        tlsEnabled: true,
        connectionState: 'connected',
        lastError: null,
        lastProbedAtMs: now,
        accounts: [
          {
            accountId: ACCOUNT_ID,
            tenantId: 't-r980',
            ownerId: 'u-owner',
            deviceId: 'dev-web-r980',
            deviceName: 'Web QA',
            deviceKeyFingerprint: 'fp-r980',
            sessionId: 'sess-r980',
            accessToken: 'tok-r980',
            refreshToken: 'ref-r980',
            accessExpiresAtMs: now + 3_600_000,
            refreshExpiresAtMs: now + 86_400_000,
            scopes: ['sync:read', 'sync:write'],
            pairedAtMs: now - 86_400_000
          }
        ]
      }
    ],
    activeProfileId: 'prof-r980',
    activeAccountId: ACCOUNT_ID,
    wsStatus: opts.wsStatus ?? 'connected',
    syncing: false,
    notice: null,
    scopedData: {
      [SCOPE_KEY]: {
        ...createEmptyScopedHubData(HUB_ID, ACCOUNT_ID),
        activeConversationId: convId,
        bots: opts.bots ?? [makeGrokDirBot()],
        nodes: opts.nodes ?? [makeOnlineNode()],
        connectors: opts.connectors ?? [],
        previews: [
          {
            conversationId: convId,
            kind: convKind,
            title: conv.title,
            pinned: false,
            lastVisibleSeq: opts.messages?.length ?? 0,
            unreadCount: 0,
            lastActivityAtMs: now,
            ...(convKind === 'dm' ? { primaryBotRoute: GROK_ROUTE } : {})
          }
        ],
        conversationsById: { [convId]: conv },
        messagesByConversationId: { [convId]: opts.messages ?? [] },
        directDmRelayJobsByConversationId: opts.relayJobs ? { [convId]: opts.relayJobs } : {},
        dismissedRelayJobIdsByConversationId: opts.dismissedJobIds
          ? { [convId]: opts.dismissedJobIds }
          : {}
      }
    }
  })

  return { convId }
}

const originalLocale = usePrefsStore.getState().locale

beforeEach(() => {
  usePrefsStore.setState({ locale: 'zh' })
  clearLunaChatDraftsForTests()
  window.localStorage?.clear?.()
})

afterEach(() => {
  while (roots.length > 0) {
    const entry = roots.pop()!
    act(() => entry.root.unmount())
    if (entry.container.parentNode) entry.container.parentNode.removeChild(entry.container)
  }
  usePrefsStore.setState({ locale: originalLocale })
  vi.restoreAllMocks()
})

describe('RHEA-980 Part A: DM relay job cleanup, dismissal, real timestamps & server reconciliation', () => {
  it('hides 3 old failures when 2 subsequent successes exist (including after refresh & historical WS replay)', () => {
    const day1 = Date.now() - 24 * 60 * 60 * 1000
    const day2 = Date.now() - 60_000

    const messages: HubMessageView[] = [
      makeMsg({ id: 'm_u1', seq: 1, kind: 'human', text: '旧消息 1', createdAtMs: day1 }),
      makeMsg({ id: 'm_u2', seq: 2, kind: 'human', text: '旧消息 2', createdAtMs: day1 + 10_000 }),
      makeMsg({ id: 'm_u3', seq: 3, kind: 'human', text: '旧消息 3', createdAtMs: day1 + 20_000 }),
      makeMsg({ id: 'm_u4', seq: 4, kind: 'human', text: '今天消息 1', createdAtMs: day2 }),
      makeMsg({ id: 'm_b4', seq: 5, kind: 'bot', text: '今天回复 1', createdAtMs: day2 + 12_000, replyToMessageId: 'm_u4' }),
      makeMsg({ id: 'm_u5', seq: 6, kind: 'human', text: '今天消息 2', createdAtMs: day2 + 30_000 }),
      makeMsg({ id: 'm_b5', seq: 7, kind: 'bot', text: '今天回复 2', createdAtMs: day2 + 43_000, replyToMessageId: 'm_u5' })
    ]

    const oldFailures: DirectDmRelayJobView[] = [
      {
        jobId: 'grj_old_1',
        conversationId: CONV_DM_ID,
        sourceMessageId: 'm_u1',
        targetRouteKey: GROK_ROUTE_KEY,
        targetDisplayName: 'Grok 主助手',
        state: 'failed',
        jobPurpose: 'direct_dm',
        createdAtMs: day1,
        updatedAtMs: day1 + 1000,
        completedAtMs: day1 + 1000
      },
      {
        jobId: 'grj_old_2',
        conversationId: CONV_DM_ID,
        sourceMessageId: 'm_u2',
        targetRouteKey: GROK_ROUTE_KEY,
        targetDisplayName: 'Grok 主助手',
        state: 'failed',
        jobPurpose: 'direct_dm',
        createdAtMs: day1 + 10_000,
        updatedAtMs: day1 + 11_000,
        completedAtMs: day1 + 11_000
      },
      {
        jobId: 'grj_old_3',
        conversationId: CONV_DM_ID,
        sourceMessageId: 'm_u3',
        targetRouteKey: GROK_ROUTE_KEY,
        targetDisplayName: 'Grok 主助手',
        state: 'failed',
        jobPurpose: 'direct_dm',
        createdAtMs: day1 + 20_000,
        updatedAtMs: day1 + 21_000,
        completedAtMs: day1 + 21_000
      }
    ]

    seedConversationState({
      messages,
      relayJobs: oldFailures
    })

    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    expect(findByTestId(container, 'direct-dm-relay-jobs')).toBeUndefined()
    expect(container.textContent).not.toContain('本轮执行未完成')

    // Simulate page refresh + historical WS replay of the 3 old failures arriving AFTER today's successes
    for (const [idx, oldJob] of oldFailures.entries()) {
      act(() => {
        useHubConnectionStore.getState().applyLiveWsEventForTest(HUB_ID, ACCOUNT_ID, {
          conversationId: CONV_DM_ID,
          opaqueCursor: `cur-replay-${idx}`,
          event: {
            eventId: `ev-replay-${idx}`,
            conversationId: CONV_DM_ID,
            visibleSeq: idx + 1,
            type: 'group_relay.job_updated',
            actorId: 'u-owner',
            occurredAtMs: oldJob.completedAtMs!,
            payload: {
              jobId: oldJob.jobId,
              conversationId: CONV_DM_ID,
              sourceMessageId: oldJob.sourceMessageId,
              targetRouteKey: GROK_ROUTE_KEY,
              targetDisplayName: 'Grok 主助手',
              state: 'failed',
              jobPurpose: 'direct_dm',
              createdAtMs: oldJob.createdAtMs,
              updatedAtMs: oldJob.updatedAtMs,
              completedAtMs: oldJob.completedAtMs
            }
          }
        })
      })
    }

    expect(findByTestId(container, 'direct-dm-relay-jobs')).toBeUndefined()
    expect(useHubConnectionStore.getState().notice).toBeNull()
  })

  it('keeps the latest unresolved failure visible (never hidden by older success), supports dismiss, and stays hidden after refresh/replay', () => {
    const t0 = Date.now() - 120_000
    const messages: HubMessageView[] = [
      makeMsg({ id: 'm_u1', seq: 1, kind: 'human', text: '较早提问', createdAtMs: t0 }),
      makeMsg({ id: 'm_b1', seq: 2, kind: 'bot', text: '较早成功回复', createdAtMs: t0 + 5_000, replyToMessageId: 'm_u1' }),
      makeMsg({ id: 'm_u2', seq: 3, kind: 'human', text: '失败提问 1', createdAtMs: t0 + 20_000 }),
      makeMsg({ id: 'm_u3', seq: 4, kind: 'human', text: '失败提问 2', createdAtMs: t0 + 40_000 })
    ]
    const jobs: DirectDmRelayJobView[] = [
      {
        jobId: 'grj_ok_early',
        conversationId: CONV_DM_ID,
        sourceMessageId: 'm_u1',
        targetRouteKey: GROK_ROUTE_KEY,
        targetDisplayName: 'Grok 主助手',
        state: 'completed',
        jobPurpose: 'direct_dm',
        createdAtMs: t0,
        updatedAtMs: t0 + 5_000,
        completedAtMs: t0 + 5_000
      },
      {
        jobId: 'grj_fail_older',
        conversationId: CONV_DM_ID,
        sourceMessageId: 'm_u2',
        targetRouteKey: GROK_ROUTE_KEY,
        targetDisplayName: 'Grok 主助手',
        state: 'failed',
        jobPurpose: 'direct_dm',
        createdAtMs: t0 + 20_000,
        updatedAtMs: t0 + 21_000,
        completedAtMs: t0 + 21_000
      },
      {
        jobId: 'grj_fail_latest',
        conversationId: CONV_DM_ID,
        sourceMessageId: 'm_u3',
        targetRouteKey: GROK_ROUTE_KEY,
        targetDisplayName: 'Grok 主助手',
        state: 'failed',
        jobPurpose: 'direct_dm',
        createdAtMs: t0 + 40_000,
        updatedAtMs: t0 + 41_000,
        completedAtMs: t0 + 41_000
      }
    ]

    seedConversationState({ messages, relayJobs: jobs })
    const first = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

    // Only the latest unresolved failure is visible (older failure does not stack; earlier success does not hide it)
    expect(findByTestId(first.container, 'direct-dm-relay-job-grj_fail_older')).toBeUndefined()
    expect(findByTestId(first.container, 'direct-dm-relay-job-grj_fail_latest')).toBeTruthy()

    // Dismiss the latest failure
    const dismissBtn = findByTestId(first.container, 'dismiss-relay-job-grj_fail_latest')
    expect(dismissBtn).toBeTruthy()
    act(() => {
      clickNode(dismissBtn!)
    })

    // Immediately hidden and older unresolved failure does NOT pop back up
    expect(findByTestId(first.container, 'direct-dm-relay-jobs')).toBeUndefined()
    const dismissedSaved =
      useHubConnectionStore.getState().scopedData[SCOPE_KEY]?.dismissedRelayJobIdsByConversationId?.[
        CONV_DM_ID
      ] ?? []
    expect(dismissedSaved).toContain('grj_fail_latest')

    // Simulate reload + historical replay: remount with persisted dismissed IDs
    const second = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    expect(findByTestId(second.container, 'direct-dm-relay-jobs')).toBeUndefined()

    act(() => {
      useHubConnectionStore.getState().applyLiveWsEventForTest(HUB_ID, ACCOUNT_ID, {
        conversationId: CONV_DM_ID,
        opaqueCursor: 'cur-replay-after-dismiss',
        event: {
          eventId: 'ev-replay-after-dismiss',
          conversationId: CONV_DM_ID,
          visibleSeq: 4,
          type: 'group_relay.job_updated',
          actorId: 'u-owner',
          occurredAtMs: t0 + 41_000,
          payload: {
            jobId: 'grj_fail_latest',
            conversationId: CONV_DM_ID,
            sourceMessageId: 'm_u3',
            targetRouteKey: GROK_ROUTE_KEY,
            targetDisplayName: 'Grok 主助手',
            state: 'failed',
            jobPurpose: 'direct_dm',
            createdAtMs: t0 + 40_000,
            updatedAtMs: t0 + 41_000,
            completedAtMs: t0 + 41_000
          }
        }
      })
    })
    expect(findByTestId(second.container, 'direct-dm-relay-jobs')).toBeUndefined()
  })

  it('prevents cancelled DM jobs from piling up and allows dismissing the latest cancelled card', () => {
    const t0 = Date.now() - 60_000
    seedConversationState({
      messages: [
        makeMsg({ id: 'm_c1', seq: 1, kind: 'human', text: '取消 1', createdAtMs: t0 }),
        makeMsg({ id: 'm_c2', seq: 2, kind: 'human', text: '取消 2', createdAtMs: t0 + 10_000 })
      ],
      relayJobs: [
        {
          jobId: 'grj_cancel_1',
          conversationId: CONV_DM_ID,
          sourceMessageId: 'm_c1',
          targetRouteKey: GROK_ROUTE_KEY,
          state: 'cancelled',
          cancellationOutcome: 'queued_cancelled',
          jobPurpose: 'direct_dm',
          createdAtMs: t0,
          updatedAtMs: t0 + 1_000,
          completedAtMs: t0 + 1_000
        },
        {
          jobId: 'grj_cancel_2',
          conversationId: CONV_DM_ID,
          sourceMessageId: 'm_c2',
          targetRouteKey: GROK_ROUTE_KEY,
          state: 'cancelled',
          cancellationOutcome: 'queued_cancelled',
          jobPurpose: 'direct_dm',
          createdAtMs: t0 + 10_000,
          updatedAtMs: t0 + 11_000,
          completedAtMs: t0 + 11_000
        }
      ]
    })

    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    expect(findByTestId(container, 'direct-dm-relay-job-grj_cancel_1')).toBeUndefined()
    expect(findByTestId(container, 'direct-dm-relay-job-grj_cancel_2')).toBeTruthy()

    const dismissBtn = findByTestId(container, 'dismiss-relay-job-grj_cancel_2')
    expect(dismissBtn).toBeTruthy()
    act(() => {
      clickNode(dismissBtn!)
    })
    expect(findByTestId(container, 'direct-dm-relay-jobs')).toBeUndefined()
  })

  it('uses real event timestamps on replay, preserves chronological order, and never regresses terminal states', () => {
    const tOld = 1_700_000_000_000
    const tNew = 1_700_086_400_000

    // Start with a newer completed job
    let list: readonly DirectDmRelayJobView[] = [
      {
        jobId: 'grj_new_done',
        conversationId: CONV_DM_ID,
        targetRouteKey: GROK_ROUTE_KEY,
        state: 'completed',
        jobPurpose: 'direct_dm',
        createdAtMs: tNew,
        updatedAtMs: tNew + 12_000,
        completedAtMs: tNew + 12_000
      }
    ]

    // Replay an older failed job arriving late: must use real tOld (NOT Date.now()) and sort BEFORE grj_new_done
    const r1 = mergeRelayJobFromWsEvent({
      existingJobs: list,
      conversationId: CONV_DM_ID,
      jobId: 'grj_old_fail',
      state: 'failed',
      eventOccurredAtMs: tOld + 1_000,
      payload: {
        jobId: 'grj_old_fail',
        state: 'failed',
        createdAtMs: tOld,
        updatedAtMs: tOld + 1_000,
        completedAtMs: tOld + 1_000
      }
    })
    list = r1.jobs
    expect(list.map((j) => j.jobId)).toEqual(['grj_old_fail', 'grj_new_done'])
    expect(list[0]?.createdAtMs).toBe(tOld)
    expect(list[0]?.completedAtMs).toBe(tOld + 1_000)

    // Replay an earlier `running` event for the already-completed job: must be rejected (no regression!)
    const r2 = mergeRelayJobFromWsEvent({
      existingJobs: list,
      conversationId: CONV_DM_ID,
      jobId: 'grj_new_done',
      state: 'running',
      eventOccurredAtMs: tNew + 5_000,
      payload: {
        jobId: 'grj_new_done',
        state: 'running',
        createdAtMs: tNew,
        updatedAtMs: tNew + 5_000
      }
    })
    expect(r2.accepted).toBe(false)
    expect(r2.jobs.find((j) => j.jobId === 'grj_new_done')?.state).toBe('completed')

    // Visible selector hides grj_old_fail because grj_new_done succeeded later
    const visible = selectVisibleDirectDmRelayJobs({
      convKind: 'dm',
      jobs: r2.jobs,
      messages: []
    })
    expect(visible).toHaveLength(0)
  })

  it('reconciles stale in-progress jobs against server /relay-jobs on open/reconnect and preserves state on failure', async () => {
    const now = Date.now()
    seedConversationState({
      messages: [
        makeMsg({ id: 'm_1', seq: 1, kind: 'human', text: '消息 1', createdAtMs: now - 300_000 }),
        makeMsg({ id: 'm_2', seq: 2, kind: 'human', text: '消息 2', createdAtMs: now - 120_000 })
      ],
      relayJobs: [
        {
          jobId: 'grj_stuck_done',
          conversationId: CONV_DM_ID,
          sourceMessageId: 'm_1',
          targetRouteKey: GROK_ROUTE_KEY,
          state: 'running',
          jobPurpose: 'direct_dm',
          createdAtMs: now - 300_000
        },
        {
          jobId: 'grj_stuck_expired',
          conversationId: CONV_DM_ID,
          sourceMessageId: 'm_2',
          targetRouteKey: GROK_ROUTE_KEY,
          state: 'running',
          jobPurpose: 'direct_dm',
          createdAtMs: now - 120_000
        },
        {
          jobId: 'grj_phantom',
          conversationId: CONV_DM_ID,
          targetRouteKey: GROK_ROUTE_KEY,
          state: 'claimed',
          jobPurpose: 'direct_dm',
          createdAtMs: now - 60_000
        }
      ]
    })

    // 1. If /relay-jobs fails (500), keep existing local state intact!
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: 'temporary outage' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      })
    )
    await useHubConnectionStore.getState().reconcileConversationRelayJobs(CONV_DM_ID)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(
      useHubConnectionStore.getState().scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[
        CONV_DM_ID
      ]?.map((j) => j.jobId)
    ).toEqual(['grj_stuck_done', 'grj_stuck_expired', 'grj_phantom'])

    // 2. When /relay-jobs succeeds: completed job clears, expired running job becomes timeout, phantom disappears
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          jobs: [
            {
              jobId: 'grj_stuck_done',
              conversationId: CONV_DM_ID,
              sourceMessageId: 'm_1',
              targetRouteKey: GROK_ROUTE_KEY,
              state: 'completed',
              jobPurpose: 'direct_dm',
              createdAtMs: now - 300_000,
              updatedAtMs: now - 288_000,
              completedAtMs: now - 288_000
            },
            {
              jobId: 'grj_stuck_expired',
              conversationId: CONV_DM_ID,
              sourceMessageId: 'm_2',
              targetRouteKey: GROK_ROUTE_KEY,
              state: 'running',
              jobPurpose: 'direct_dm',
              createdAtMs: now - 120_000,
              updatedAtMs: now - 115_000,
              deadlineAtMs: now - 10_000
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )

    await useHubConnectionStore.getState().reconcileConversationRelayJobs(CONV_DM_ID)
    const afterJobs =
      useHubConnectionStore.getState().scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[
        CONV_DM_ID
      ] ?? []
    // P2-4: Cached store state preserves true server state (`running`), never locking into cached `timeout`!
    expect(afterJobs.map((j) => [j.jobId, j.state])).toEqual([
      ['grj_stuck_done', 'completed'],
      ['grj_stuck_expired', 'running']
    ])

    // Rendered UI still normalizes expired running job as display-only timeout (not stuck "正在生成")
    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    expect(container.textContent).not.toContain('正在通过本地执行节点生成回复')
    expect(findByTestId(container, 'direct-dm-relay-job-grj_stuck_done')).toBeUndefined()
    expect(findByTestId(container, 'direct-dm-relay-job-grj_phantom')).toBeUndefined()
    expect(findByTestId(container, 'direct-dm-relay-job-grj_stuck_expired')).toBeTruthy()
    expect(findByTestId(container, 'dismiss-relay-job-grj_stuck_expired')).toBeTruthy()

    // P2-4 recovery: subsequent live server running/completed WS events MUST recover cleanly
    act(() => {
      useHubConnectionStore.getState().applyLiveWsEventForTest(HUB_ID, ACCOUNT_ID, {
        conversationId: CONV_DM_ID,
        opaqueCursor: 'cur-recover-1',
        event: {
          eventId: 'ev-recover-1',
          conversationId: CONV_DM_ID,
          visibleSeq: 3,
          type: 'group_relay.job_updated',
          actorId: 'u-owner',
          occurredAtMs: now + 1_000,
          payload: {
            jobId: 'grj_stuck_expired',
            conversationId: CONV_DM_ID,
            sourceMessageId: 'm_2',
            targetRouteKey: GROK_ROUTE_KEY,
            targetDisplayName: 'Grok 主助手',
            state: 'running',
            progressPreview: '继续生成中…',
            deadlineAtMs: now + 60_000,
            createdAtMs: now - 120_000,
            updatedAtMs: now + 1_000
          }
        }
      })
    })
    expect(container.textContent).toContain('正在通过本地执行节点生成回复')

    act(() => {
      useHubConnectionStore.getState().applyLiveWsEventForTest(HUB_ID, ACCOUNT_ID, {
        conversationId: CONV_DM_ID,
        opaqueCursor: 'cur-recover-2',
        event: {
          eventId: 'ev-recover-2',
          conversationId: CONV_DM_ID,
          visibleSeq: 4,
          type: 'group_relay.job_updated',
          actorId: 'u-owner',
          occurredAtMs: now + 5_000,
          payload: {
            jobId: 'grj_stuck_expired',
            conversationId: CONV_DM_ID,
            sourceMessageId: 'm_2',
            targetRouteKey: GROK_ROUTE_KEY,
            targetDisplayName: 'Grok 主助手',
            state: 'completed',
            createdAtMs: now - 120_000,
            updatedAtMs: now + 5_000,
            completedAtMs: now + 5_000
          }
        }
      })
    })
    expect(findByTestId(container, 'direct-dm-relay-job-grj_stuck_expired')).toBeUndefined()

    // Display-only check: expired queued_offline displays as timeout while cache retains true state
    const reconciledOffline = reconcileRelayJobsWithServer({
      existingJobs: [],
      conversationId: CONV_DM_ID,
      nowMs: now,
      serverJobs: [
        {
          jobId: 'grj_q_exp',
          state: 'queued_offline',
          createdAtMs: now - 900_000,
          expiresAtMs: now - 1_000
        }
      ]
    })
    expect(reconciledOffline[0]?.state).toBe('queued_offline')
    const displayedOffline = selectVisibleDirectDmRelayJobs({
      convKind: 'dm',
      jobs: reconciledOffline,
      messages: [],
      nowMs: now
    })
    expect(displayedOffline[0]?.state).toBe('timeout')
    expect(displayedOffline[0]?.errorCode).toBe('OFFLINE_QUEUE_TTL_EXPIRED')
  })

  it('P1-1: late reply to earlier message m1 NEVER hides newer failure on m2 (with j1, without j1, and when source msgs slid out of window)', () => {
    const m1 = makeMsg({ id: 'm1', seq: 1, kind: 'human', text: '慢消息 m1', createdAtMs: 100 })
    const m2 = makeMsg({ id: 'm2', seq: 2, kind: 'human', text: '失败消息 m2', createdAtMs: 200 })
    const m1LateReply = makeMsg({
      id: 'm_b1',
      seq: 3,
      kind: 'bot',
      text: 'm1 迟到的回复',
      createdAtMs: 300,
      replyToMessageId: 'm1'
    })
    const j1: DirectDmRelayJobView = {
      jobId: 'j1',
      conversationId: CONV_DM_ID,
      sourceMessageId: 'm1',
      targetRouteKey: GROK_ROUTE_KEY,
      state: 'completed',
      jobPurpose: 'direct_dm',
      createdAtMs: 100,
      updatedAtMs: 300,
      completedAtMs: 300
    }
    const j2: DirectDmRelayJobView = {
      jobId: 'j2',
      conversationId: CONV_DM_ID,
      sourceMessageId: 'm2',
      targetRouteKey: GROK_ROUTE_KEY,
      state: 'failed',
      jobPurpose: 'direct_dm',
      createdAtMs: 200,
      updatedAtMs: 220,
      completedAtMs: 220
    }

    // Variant A: m1, m2, m1LateReply + j1 + j2 -> j2 MUST remain visible!
    expect(isTerminalJobSupersededBySuccess(j2, [j1, j2], [m1, m2, m1LateReply])).toBe(false)
    expect(
      selectVisibleDirectDmRelayJobs({
        convKind: 'dm',
        jobs: [j1, j2],
        messages: [m1, m2, m1LateReply]
      }).map((j) => j.jobId)
    ).toEqual(['j2'])

    // Variant B: j1 removed (only j2 + m1, m2, m1LateReply) -> j2 MUST remain visible!
    expect(isTerminalJobSupersededBySuccess(j2, [j2], [m1, m2, m1LateReply])).toBe(false)
    expect(
      selectVisibleDirectDmRelayJobs({
        convKind: 'dm',
        jobs: [j2],
        messages: [m1, m2, m1LateReply]
      }).map((j) => j.jobId)
    ).toEqual(['j2'])

    // Variant C: source messages m1/m2 slid out of loaded window -> keep j2 instead of guessing by timestamp!
    expect(isTerminalJobSupersededBySuccess(j2, [j1, j2], [m1LateReply])).toBe(false)
    expect(isTerminalJobSupersededBySuccess(j2, [j2], [m1LateReply])).toBe(false)
    expect(
      selectVisibleDirectDmRelayJobs({
        convKind: 'dm',
        jobs: [j2],
        messages: [m1LateReply]
      }).map((j) => j.jobId)
    ).toEqual(['j2'])

    // Positive goal preserved: a strictly later message m3 succeeding hides older failure j2!
    const m3 = makeMsg({ id: 'm3', seq: 4, kind: 'human', text: '新消息 m3', createdAtMs: 400 })
    const m3Reply = makeMsg({
      id: 'm_b3',
      seq: 5,
      kind: 'bot',
      text: 'm3 的成功回复',
      createdAtMs: 412,
      replyToMessageId: 'm3'
    })
    expect(isTerminalJobSupersededBySuccess(j2, [j2], [m1, m2, m1LateReply, m3, m3Reply])).toBe(true)
    expect(
      selectVisibleDirectDmRelayJobs({
        convKind: 'dm',
        jobs: [j2],
        messages: [m1, m2, m1LateReply, m3, m3Reply]
      })
    ).toEqual([])
  })

  it('P1-2: stale GET /relay-jobs never overwrites newer WS state, never deletes WS-added job, and rejects malformed 2xx payloads', async () => {
    seedConversationState({
      relayJobs: [
        {
          jobId: 'j1',
          conversationId: CONV_DM_ID,
          targetRouteKey: GROK_ROUTE_KEY,
          state: 'running',
          jobPurpose: 'direct_dm',
          createdAtMs: 100,
          updatedAtMs: 150
        }
      ]
    })

    // 1. Start GET /relay-jobs and hold response while WS advances j1 to completed@300 and adds j_new@350
    let resolveGet: ((res: Response) => void) | undefined
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveGet = resolve })
    )

    const reconcilePromise = useHubConnectionStore.getState().reconcileConversationRelayJobs(CONV_DM_ID)
    await vi.waitFor(() => expect(resolveGet).toBeTypeOf('function'))

    // WS events arrive DURING the in-flight GET request
    act(() => {
      useHubConnectionStore.getState().applyLiveWsEventForTest(HUB_ID, ACCOUNT_ID, {
        conversationId: CONV_DM_ID,
        opaqueCursor: 'cur-ws-1',
        event: {
          eventId: 'ev-ws-done',
          conversationId: CONV_DM_ID,
          visibleSeq: 1,
          type: 'group_relay.job_updated',
          actorId: 'u-owner',
          occurredAtMs: 300,
          payload: {
            jobId: 'j1',
            conversationId: CONV_DM_ID,
            targetRouteKey: GROK_ROUTE_KEY,
            state: 'completed',
            jobPurpose: 'direct_dm',
            createdAtMs: 100,
            updatedAtMs: 300,
            completedAtMs: 300
          }
        }
      })
      useHubConnectionStore.getState().applyLiveWsEventForTest(HUB_ID, ACCOUNT_ID, {
        conversationId: CONV_DM_ID,
        opaqueCursor: 'cur-ws-2',
        event: {
          eventId: 'ev-ws-new',
          conversationId: CONV_DM_ID,
          visibleSeq: 2,
          type: 'group_relay.job_updated',
          actorId: 'u-owner',
          occurredAtMs: 350,
          payload: {
            jobId: 'j_ws_new',
            conversationId: CONV_DM_ID,
            targetRouteKey: GROK_ROUTE_KEY,
            state: 'running',
            jobPurpose: 'direct_dm',
            createdAtMs: 350,
            updatedAtMs: 350
          }
        }
      })
    })

    // Old GET response arrives with stale running@150 for j1 and missing j_ws_new
    resolveGet!(
      new Response(
        JSON.stringify({
          ok: true,
          jobs: [
            {
              jobId: 'j1',
              conversationId: CONV_DM_ID,
              targetRouteKey: GROK_ROUTE_KEY,
              state: 'running',
              jobPurpose: 'direct_dm',
              createdAtMs: 100,
              updatedAtMs: 150
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    await reconcilePromise

    const afterRace1 =
      useHubConnectionStore.getState().scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[
        CONV_DM_ID
      ] ?? []
    expect(afterRace1.find((j) => j.jobId === 'j1')?.state).toBe('completed')
    expect(afterRace1.find((j) => j.jobId === 'j_ws_new')?.state).toBe('running')

    // 2. Empty list [] returned by stale GET while WS adds j_ws_empty_race -> j_ws_empty_race preserved!
    let resolveEmptyGet: ((res: Response) => void) | undefined
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveEmptyGet = resolve })
    )
    const reconcileEmpty = useHubConnectionStore.getState().reconcileConversationRelayJobs(CONV_DM_ID)
    await vi.waitFor(() => expect(resolveEmptyGet).toBeTypeOf('function'))
    act(() => {
      useHubConnectionStore.getState().applyLiveWsEventForTest(HUB_ID, ACCOUNT_ID, {
        conversationId: CONV_DM_ID,
        opaqueCursor: 'cur-ws-3',
        event: {
          eventId: 'ev-ws-new-2',
          conversationId: CONV_DM_ID,
          visibleSeq: 3,
          type: 'group_relay.job_updated',
          actorId: 'u-owner',
          occurredAtMs: 400,
          payload: {
            jobId: 'j_ws_empty_race',
            conversationId: CONV_DM_ID,
            targetRouteKey: GROK_ROUTE_KEY,
            state: 'running',
            jobPurpose: 'direct_dm',
            createdAtMs: 400,
            updatedAtMs: 400
          }
        }
      })
    })
    resolveEmptyGet!(
      new Response(JSON.stringify({ ok: true, jobs: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    )
    await reconcileEmpty
    expect(
      useHubConnectionStore
        .getState()
        .scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[CONV_DM_ID]?.map((j) => j.jobId)
    ).toEqual(['j_ws_empty_race'])

    // 3. Malformed 2xx responses (missing `jobs` or invalid item structure) throw and preserve local state!
    const auth = {
      endpointUrl: 'https://hub.r980.invalid',
      accessToken: 'tok-r980',
      clockOffsetMs: 0
    }
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    )
    await expect(fetchHubConversationRelayJobs(auth, CONV_DM_ID)).rejects.toThrow()

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    )
    await useHubConnectionStore.getState().reconcileConversationRelayJobs(CONV_DM_ID)
    expect(
      useHubConnectionStore
        .getState()
        .scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[CONV_DM_ID]?.map((j) => j.jobId)
    ).toEqual(['j_ws_empty_race'])

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, jobs: [{ broken: true }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    )
    await useHubConnectionStore.getState().reconcileConversationRelayJobs(CONV_DM_ID)
    expect(
      useHubConnectionStore
        .getState()
        .scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[CONV_DM_ID]?.map((j) => j.jobId)
    ).toEqual(['j_ws_empty_race'])

    // 4. Cross-conversation mismatch in 2xx response rejects whole payload and preserves local state (no foreign card!)
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          jobs: [
            {
              jobId: 'j_foreign_conv',
              conversationId: 'conv_other_dm',
              state: 'failed',
              createdAtMs: 500
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    await expect(fetchHubConversationRelayJobs(auth, CONV_DM_ID)).rejects.toThrow()

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          jobs: [
            {
              jobId: 'j_foreign_conv',
              conversationId: 'conv_other_dm',
              state: 'failed',
              createdAtMs: 500
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    await useHubConnectionStore.getState().reconcileConversationRelayJobs(CONV_DM_ID)
    const afterForeign =
      useHubConnectionStore
        .getState()
        .scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[CONV_DM_ID] ?? []
    expect(afterForeign.map((j) => j.jobId)).toEqual(['j_ws_empty_race'])
    expect(afterForeign.some((j) => j.jobId === 'j_foreign_conv')).toBe(false)

    // Entries omitting conversationId remain accepted normally
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          jobs: [{ jobId: 'j_no_conv_field', state: 'completed', createdAtMs: 500 }]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    await expect(fetchHubConversationRelayJobs(auth, CONV_DM_ID)).resolves.toHaveLength(1)
  })

  it('P2-3 & P1 reconnect: generic syncActiveHub never reconciles; real WS onReady reconciles even when sync is superseded or node goes offline, and supersedes pre-disconnect pending /relay-jobs', async () => {
    const now = Date.now()
    const createdSockets: Array<{
      readyState: number
      sent: string[]
      onopen?: () => void
      onmessage?: (ev: { data: string }) => void
      onclose?: (ev: { code: number; reason: string }) => void
      onerror?: () => void
      send: (data: string) => void
      close: () => void
    }> = []

    class FakeWs {
      static OPEN = 1
      readyState = 1
      sent: string[] = []
      onopen?: () => void
      onmessage?: (ev: { data: string }) => void
      onclose?: (ev: { code: number; reason: string }) => void
      onerror?: () => void
      constructor() {
        createdSockets.push(this)
      }
      send(data: string) {
        this.sent.push(data)
      }
      close() {
        this.readyState = 3
      }
    }

    vi.stubGlobal('WebSocket', FakeWs)
    try {
      const setupFetchMock = (opts: {
        onRelayJobs?: (callIdx: number) => Promise<Response> | Response
        holdDirectory?: () => Promise<void>
      }) => {
        let relayJobsCalls = 0
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
          if (url.endsWith(`/conversations/${CONV_DM_ID}/relay-jobs`)) {
            relayJobsCalls += 1
            if (opts.onRelayJobs) return await opts.onRelayJobs(relayJobsCalls)
            return new Response(
              JSON.stringify({
                ok: true,
                jobs: [
                  {
                    jobId: 'grj_reconnect_stale',
                    conversationId: CONV_DM_ID,
                    targetRouteKey: GROK_ROUTE_KEY,
                    state: 'completed',
                    jobPurpose: 'direct_dm',
                    createdAtMs: now - 30_000,
                    updatedAtMs: now - 5_000,
                    completedAtMs: now - 5_000
                  }
                ]
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          }
          if (url.includes('/ws/tickets')) {
            return new Response(JSON.stringify({ ok: true, ticket: 'ws-tok-r980' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            })
          }
          if (url.includes(`/conversations/${CONV_DM_ID}/snapshot`)) {
            return new Response(
              JSON.stringify({
                ok: true,
                conversation: useHubConnectionStore.getState().scopedData[SCOPE_KEY]!.conversationsById[CONV_DM_ID],
                messages: [],
                resumeCursor: 'cur_sync_1'
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          }
          if (url.includes('/conversations/previews')) {
            return new Response(
              JSON.stringify({
                ok: true,
                previews: useHubConnectionStore.getState().scopedData[SCOPE_KEY]!.previews
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          }
          if (url.includes('/directory/bots/availability')) {
            if (opts.holdDirectory) await opts.holdDirectory()
            return new Response(JSON.stringify({ ok: true, bots: [{ bot: makeGrokDirBot() }] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            })
          }
          if (url.includes('/nodes/status')) {
            return new Response(JSON.stringify({ ok: true, nodes: [makeOnlineNode()] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            })
          }
          return new Response(
            JSON.stringify({
              ok: true,
              items: [],
              devices: [],
              templates: [],
              workspaces: [],
              contacts: [],
              delegations: [],
              connectors: [],
              runs: [],
              threads: []
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        })
        return () => relayJobsCalls
      }

      // 1. Generic syncActiveHub() / quiet sync NEVER calls /relay-jobs
      seedConversationState({
        relayJobs: [
          {
            jobId: 'grj_reconnect_stale',
            conversationId: CONV_DM_ID,
            targetRouteKey: GROK_ROUTE_KEY,
            state: 'running',
            jobPurpose: 'direct_dm',
            createdAtMs: now - 30_000
          }
        ]
      })
      const getCount1 = setupFetchMock({})
      await useHubConnectionStore.getState().syncActiveHub()
      await useHubConnectionStore.getState().syncActiveHub({ quiet: true })
      await new Promise((r) => setTimeout(r, 20))
      expect(getCount1()).toBe(0)
      vi.restoreAllMocks()

      // 2. Real WS onReady superseded by a concurrent normal syncActiveHub(): /relay-jobs STILL runs!
      seedConversationState({
        wsStatus: 'reconnecting',
        relayJobs: [
          {
            jobId: 'grj_reconnect_stale',
            conversationId: CONV_DM_ID,
            targetRouteKey: GROK_ROUTE_KEY,
            state: 'running',
            jobPurpose: 'direct_dm',
            createdAtMs: now - 30_000
          }
        ]
      })
      let releaseFirstDir!: () => void
      let dirCalls = 0
      const getCount2 = setupFetchMock({
        holdDirectory: () => {
          dirCalls += 1
          if (dirCalls === 1) {
            return new Promise<void>((resolve) => { releaseFirstDir = resolve })
          }
          return Promise.resolve()
        }
      })
      await useHubConnectionStore.getState().connectActiveWs(CONV_DM_ID)
      const ws1 = createdSockets[createdSockets.length - 1]!
      ws1.onmessage?.({ data: JSON.stringify({ type: 'ws.ready', latestConfigSeq: 1 }) })
      // Immediately supersede the onReady sync with a concurrent normal syncActiveHub()
      const competingSync = useHubConnectionStore.getState().syncActiveHub()
      await vi.waitFor(() => expect(releaseFirstDir).toBeTypeOf('function'))
      releaseFirstDir()
      await competingSync
      await vi.waitFor(() => expect(getCount2()).toBe(1))
      await vi.waitFor(() =>
        expect(
          useHubConnectionStore.getState().scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[
            CONV_DM_ID
          ]?.[0]?.state
        ).toBe('completed')
      )
      useHubConnectionStore.getState().disconnectActive()
      vi.restoreAllMocks()

      // 3. Real WS onReady while a config.changed (node offline) arrives mid-sync: /relay-jobs STILL runs!
      seedConversationState({
        wsStatus: 'reconnecting',
        relayJobs: [
          {
            jobId: 'grj_reconnect_stale',
            conversationId: CONV_DM_ID,
            targetRouteKey: GROK_ROUTE_KEY,
            state: 'running',
            jobPurpose: 'direct_dm',
            createdAtMs: now - 30_000
          }
        ]
      })
      let releaseOfflineDir!: () => void
      let offlineDirCalls = 0
      const getCount3 = setupFetchMock({
        holdDirectory: () => {
          offlineDirCalls += 1
          if (offlineDirCalls === 1) {
            return new Promise<void>((resolve) => { releaseOfflineDir = resolve })
          }
          return Promise.resolve()
        }
      })
      await useHubConnectionStore.getState().connectActiveWs(CONV_DM_ID)
      const ws2 = createdSockets[createdSockets.length - 1]!
      ws2.onmessage?.({ data: JSON.stringify({ type: 'ws.ready', latestConfigSeq: 1 }) })
      // Node goes offline mid-sync via config.changed (triggers refreshNodes / competing sync)
      ws2.onmessage?.({
        data: JSON.stringify({
          type: 'event',
          kind: 'event',
          hubId: HUB_ID,
          conversationId: '__hub__',
          opaqueCursor: 'cur-cfg-2',
          event: {
            eventId: 'ev-node-offline',
            conversationId: '__hub__',
            visibleSeq: 2,
            type: 'config.changed',
            actorId: 'u-owner',
            occurredAtMs: now,
            payload: {
              configSeq: 2,
              domain: 'node',
              nodeId: 'node-mac-synth',
              status: 'offline'
            }
          }
        })
      })
      // Verify the node-offline branch actually ran immediately
      expect(
        useHubConnectionStore
          .getState()
          .scopedData[SCOPE_KEY]?.nodes.find((n) => n.nodeId === 'node-mac-synth')?.status
      ).toBe('offline')
      await vi.waitFor(() => expect(releaseOfflineDir).toBeTypeOf('function'))
      releaseOfflineDir()
      await vi.waitFor(() => expect(getCount3()).toBe(1))
      await vi.waitFor(() =>
        expect(
          useHubConnectionStore.getState().scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[
            CONV_DM_ID
          ]?.[0]?.state
        ).toBe('completed')
      )
      expect(getCount3()).toBe(1)
      useHubConnectionStore.getState().disconnectActive()
      vi.restoreAllMocks()

      // 4. Pre-disconnect /relay-jobs still pending when WS reconnects: reconnect issues a NEW request and ignores the old stale response!
      seedConversationState({
        wsStatus: 'reconnecting',
        relayJobs: [
          {
            jobId: 'grj_reconnect_stale',
            conversationId: CONV_DM_ID,
            targetRouteKey: GROK_ROUTE_KEY,
            state: 'running',
            jobPurpose: 'direct_dm',
            createdAtMs: now - 30_000,
            updatedAtMs: now - 20_000
          }
        ]
      })
      let resolvePreDisconnect!: (res: Response) => void
      const getCount4 = setupFetchMock({
        onRelayJobs: (callIdx) => {
          if (callIdx === 1) {
            return new Promise<Response>((resolve) => { resolvePreDisconnect = resolve })
          }
          return new Response(
            JSON.stringify({
              ok: true,
              jobs: [
                {
                  jobId: 'grj_reconnect_stale',
                  conversationId: CONV_DM_ID,
                  targetRouteKey: GROK_ROUTE_KEY,
                  state: 'completed',
                  jobPurpose: 'direct_dm',
                  createdAtMs: now - 30_000,
                  updatedAtMs: now - 2_000,
                  completedAtMs: now - 2_000
                }
              ]
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
      })

      // Launch a pre-disconnect reconcile whose HTTP response hangs
      const preDisconnectPromise = useHubConnectionStore.getState().reconcileConversationRelayJobs(CONV_DM_ID)
      await vi.waitFor(() => expect(resolvePreDisconnect).toBeTypeOf('function'))
      expect(getCount4()).toBe(1)

      // WS reconnects while pre-disconnect GET is still in flight -> must NOT reuse old promise; must issue call #2!
      await useHubConnectionStore.getState().connectActiveWs(CONV_DM_ID)
      const ws3 = createdSockets[createdSockets.length - 1]!
      ws3.onmessage?.({ data: JSON.stringify({ type: 'ws.ready', latestConfigSeq: 3 }) })
      await vi.waitFor(() => expect(getCount4()).toBe(2))
      await vi.waitFor(() =>
        expect(
          useHubConnectionStore.getState().scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[
            CONV_DM_ID
          ]?.[0]?.state
        ).toBe('completed')
      )

      // Even when the pre-disconnect GET finally resolves later with stale `running`, it MUST be discarded!
      resolvePreDisconnect(
        new Response(
          JSON.stringify({
            ok: true,
            jobs: [
              {
                jobId: 'grj_reconnect_stale',
                conversationId: CONV_DM_ID,
                targetRouteKey: GROK_ROUTE_KEY,
                state: 'running',
                jobPurpose: 'direct_dm',
                createdAtMs: now - 30_000,
                updatedAtMs: now - 20_000
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
      await preDisconnectPromise
      expect(
        useHubConnectionStore.getState().scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[
          CONV_DM_ID
        ]?.[0]?.state
      ).toBe('completed')
      useHubConnectionStore.getState().disconnectActive()
      vi.restoreAllMocks()

      // 5. P1 auto-select DM on ws.ready when activeConversationId is null (normal + superseded by another sync)
      const clearActiveConv = () => {
        useHubConnectionStore.setState((st) => ({
          scopedData: {
            ...st.scopedData,
            [SCOPE_KEY]: {
              ...st.scopedData[SCOPE_KEY]!,
              activeConversationId: null
            }
          }
        }))
      }

      // 5a. Real ws.ready with activeConversationId=null -> sync auto-selects DM -> reconciles once & completes!
      seedConversationState({
        wsStatus: 'reconnecting',
        relayJobs: [
          {
            jobId: 'grj_reconnect_stale',
            conversationId: CONV_DM_ID,
            targetRouteKey: GROK_ROUTE_KEY,
            state: 'running',
            jobPurpose: 'direct_dm',
            createdAtMs: now - 30_000
          }
        ]
      })
      clearActiveConv()
      const getCount5a = setupFetchMock({})
      await useHubConnectionStore.getState().connectActiveWs()
      const ws5a = createdSockets[createdSockets.length - 1]!
      ws5a.onmessage?.({ data: JSON.stringify({ type: 'ws.ready', latestConfigSeq: 4 }) })
      await vi.waitFor(() => expect(getCount5a()).toBe(1))
      await vi.waitFor(() =>
        expect(
          useHubConnectionStore.getState().scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[
            CONV_DM_ID
          ]?.[0]?.state
        ).toBe('completed')
      )
      expect(useHubConnectionStore.getState().scopedData[SCOPE_KEY]?.activeConversationId).toBe(CONV_DM_ID)
      useHubConnectionStore.getState().disconnectActive()
      vi.restoreAllMocks()

      // 5b. Same ws.ready with activeConversationId=null, superseded by a concurrent normal syncActiveHub()
      seedConversationState({
        wsStatus: 'reconnecting',
        relayJobs: [
          {
            jobId: 'grj_reconnect_stale',
            conversationId: CONV_DM_ID,
            targetRouteKey: GROK_ROUTE_KEY,
            state: 'running',
            jobPurpose: 'direct_dm',
            createdAtMs: now - 30_000
          }
        ]
      })
      clearActiveConv()
      let releaseAutoDir!: () => void
      let autoDirCalls = 0
      const getCount5b = setupFetchMock({
        holdDirectory: () => {
          autoDirCalls += 1
          if (autoDirCalls === 1) {
            return new Promise<void>((resolve) => { releaseAutoDir = resolve })
          }
          return Promise.resolve()
        }
      })
      await useHubConnectionStore.getState().connectActiveWs()
      const ws5b = createdSockets[createdSockets.length - 1]!
      ws5b.onmessage?.({ data: JSON.stringify({ type: 'ws.ready', latestConfigSeq: 5 }) })
      const supersedingSync = useHubConnectionStore.getState().syncActiveHub()
      await vi.waitFor(() => expect(releaseAutoDir).toBeTypeOf('function'))
      releaseAutoDir()
      await supersedingSync
      await vi.waitFor(() => expect(getCount5b()).toBe(1))
      await vi.waitFor(() =>
        expect(
          useHubConnectionStore.getState().scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[
            CONV_DM_ID
          ]?.[0]?.state
        ).toBe('completed')
      )
      useHubConnectionStore.getState().disconnectActive()
      vi.restoreAllMocks()

      // 5c. Deleted active conversation switches to another DM on sync -> reconciles the new DM once!
      const fallbackDmId = 'conv_r980_fallback_dm'
      seedConversationState({
        relayJobs: [
          {
            jobId: 'grj_old_deleted',
            conversationId: CONV_DM_ID,
            targetRouteKey: GROK_ROUTE_KEY,
            state: 'running',
            jobPurpose: 'direct_dm',
            createdAtMs: now - 40_000
          }
        ]
      })
      useHubConnectionStore.setState((st) => ({
        scopedData: {
          ...st.scopedData,
          [SCOPE_KEY]: {
            ...st.scopedData[SCOPE_KEY]!,
            directDmRelayJobsByConversationId: {
              ...(st.scopedData[SCOPE_KEY]!.directDmRelayJobsByConversationId ?? {}),
              [fallbackDmId]: [
                {
                  jobId: 'grj_fallback_stale',
                  conversationId: fallbackDmId,
                  targetRouteKey: GROK_ROUTE_KEY,
                  state: 'running',
                  jobPurpose: 'direct_dm',
                  createdAtMs: now - 25_000
                }
              ]
            }
          }
        }
      }))

      const reconciledConvIds: string[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const relayMatch = /\/conversations\/([^/]+)\/relay-jobs$/.exec(url)
        if (relayMatch) {
          reconciledConvIds.push(relayMatch[1]!)
          return new Response(
            JSON.stringify({
              ok: true,
              jobs: [
                {
                  jobId: 'grj_fallback_stale',
                  conversationId: fallbackDmId,
                  targetRouteKey: GROK_ROUTE_KEY,
                  state: 'completed',
                  jobPurpose: 'direct_dm',
                  createdAtMs: now - 25_000,
                  updatedAtMs: now - 5_000,
                  completedAtMs: now - 5_000
                }
              ]
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (url.includes('/conversations/previews')) {
          // Server no longer has CONV_DM_ID (deleted); only fallbackDmId remains
          return new Response(
            JSON.stringify({
              ok: true,
              previews: [
                {
                  conversationId: fallbackDmId,
                  kind: 'dm',
                  title: 'Fallback DM',
                  pinned: false,
                  lastVisibleSeq: 1,
                  unreadCount: 0,
                  lastActivityAtMs: now,
                  primaryBotRoute: GROK_ROUTE
                }
              ]
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (url.includes(`/conversations/${fallbackDmId}/snapshot`)) {
          return new Response(
            JSON.stringify({
              ok: true,
              conversation: {
                ...useHubConnectionStore.getState().scopedData[SCOPE_KEY]!.conversationsById[CONV_DM_ID]!,
                conversationId: fallbackDmId,
                title: 'Fallback DM'
              },
              messages: [],
              resumeCursor: 'cur_fallback_1'
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (url.includes('/directory/bots/availability')) {
          return new Response(JSON.stringify({ ok: true, bots: [{ bot: makeGrokDirBot() }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          })
        }
        if (url.includes('/nodes/status')) {
          return new Response(JSON.stringify({ ok: true, nodes: [makeOnlineNode()] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          })
        }
        return new Response(
          JSON.stringify({
            ok: true,
            items: [],
            devices: [],
            templates: [],
            workspaces: [],
            contacts: [],
            delegations: [],
            connectors: [],
            runs: [],
            threads: []
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      })

      await useHubConnectionStore.getState().syncActiveHub()
      await vi.waitFor(() => expect(reconciledConvIds).toEqual([fallbackDmId]))
      await vi.waitFor(() =>
        expect(
          useHubConnectionStore.getState().scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[
            fallbackDmId
          ]?.[0]?.state
        ).toBe('completed')
      )

      // Subsequent normal sync where activeConversationId stays fallbackDmId -> 0 additional reconcile calls!
      await useHubConnectionStore.getState().syncActiveHub()
      await new Promise((r) => setTimeout(r, 20))
      expect(reconciledConvIds).toEqual([fallbackDmId])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('P2-5: keeps group chat 12-item retention cap isolated from DM and fixes slice(-0) when 24 in-flight jobs exist', () => {
    seedConversationState({ convKind: 'group', relayJobs: [] })
    const baseMs = Date.now() - 30_000
    for (let i = 1; i <= 13; i += 1) {
      act(() => {
        useHubConnectionStore.getState().applyLiveWsEventForTest(HUB_ID, ACCOUNT_ID, {
          conversationId: CONV_GROUP_ID,
          opaqueCursor: `cur-grp-${i}`,
          event: {
            eventId: `ev-grp-${i}`,
            conversationId: CONV_GROUP_ID,
            visibleSeq: i,
            type: 'group_relay.job_updated',
            actorId: 'u-owner',
            occurredAtMs: baseMs + i * 1000,
            payload: {
              jobId: `grj_grp_${i}`,
              conversationId: CONV_GROUP_ID,
              targetRouteKey: GROK_ROUTE_KEY,
              state: 'failed',
              jobPurpose: 'group_chat_relay',
              createdAtMs: baseMs + i * 1000
            }
          }
        })
      })
    }
    const storedGroupJobs =
      useHubConnectionStore.getState().scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[
        CONV_GROUP_ID
      ] ?? []
    expect(storedGroupJobs).toHaveLength(12)
    expect(storedGroupJobs[0]?.jobId).toBe('grj_grp_2')
    expect(storedGroupJobs[11]?.jobId).toBe('grj_grp_13')

    // Fix slice(-0) edge case: 24 in-flight + 5 terminal must keep 0 terminal (total 24, not 29)
    const manyJobs: DirectDmRelayJobView[] = [
      ...Array.from({ length: 5 }, (_, idx) => ({
        jobId: `term_${idx}`,
        conversationId: CONV_DM_ID,
        targetRouteKey: GROK_ROUTE_KEY,
        state: 'failed',
        jobPurpose: 'direct_dm' as const,
        createdAtMs: 1_000 + idx
      })),
      ...Array.from({ length: 24 }, (_, idx) => ({
        jobId: `run_${idx}`,
        conversationId: CONV_DM_ID,
        targetRouteKey: GROK_ROUTE_KEY,
        state: 'running',
        jobPurpose: 'direct_dm' as const,
        createdAtMs: 2_000 + idx
      }))
    ]
    const bounded = sortAndBoundRelayJobs(manyJobs)
    expect(bounded).toHaveLength(24)
    expect(bounded.every((j) => j.state === 'running')).toBe(true)
  })

  it('keeps group chat relay job cards behavior completely unchanged', () => {
    const t0 = Date.now() - 20_000
    seedConversationState({
      convKind: 'group',
      messages: [
        makeMsg({ id: 'gm_1', seq: 1, kind: 'human', text: '@Grok 测试', createdAtMs: t0, conversationId: CONV_GROUP_ID }),
        makeMsg({ id: 'gm_2', seq: 2, kind: 'bot', text: '群回复', createdAtMs: t0 + 10_000, conversationId: CONV_GROUP_ID })
      ],
      relayJobs: [
        {
          jobId: 'grj_grp_fail_1',
          conversationId: CONV_GROUP_ID,
          sourceMessageId: 'gm_1',
          targetRouteKey: GROK_ROUTE_KEY,
          state: 'failed',
          jobPurpose: 'group_chat_relay',
          createdAtMs: t0
        },
        {
          jobId: 'grj_grp_cancel_2',
          conversationId: CONV_GROUP_ID,
          targetRouteKey: GROK_ROUTE_KEY,
          state: 'cancelled',
          cancellationOutcome: 'queued_cancelled',
          jobPurpose: 'group_chat_relay',
          createdAtMs: t0 + 5_000
        },
        {
          jobId: 'grj_grp_done_3',
          conversationId: CONV_GROUP_ID,
          targetRouteKey: GROK_ROUTE_KEY,
          state: 'completed',
          jobPurpose: 'group_chat_relay',
          createdAtMs: t0 + 8_000
        }
      ]
    })

    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    expect(findByTestId(container, 'direct-dm-relay-job-grj_grp_fail_1')).toBeTruthy()
    expect(findByTestId(container, 'direct-dm-relay-job-grj_grp_cancel_2')).toBeTruthy()
    expect(findByTestId(container, 'direct-dm-relay-job-grj_grp_done_3')).toBeUndefined()
    // Group chat cards keep their original action structure (no DM-only dismiss button injected)
    expect(findByTestId(container, 'dismiss-relay-job-grj_grp_fail_1')).toBeUndefined()
  })
})

describe('RHEA-980 Part B: Web InfoPanel reuses BotDetailDrawer directory overview without regressing desktop', () => {
  it('shows all existing directory fields in Web InfoPanel (platform, model, abilities, execution, node, status, visibility, main-session) while keeping raw IDs collapsed', () => {
    seedConversationState({
      bots: [makeGrokDirBot()],
      nodes: [makeOnlineNode()],
      wsStatus: 'connected'
    })

    const proxyBot: Bot = {
      id: 'grok-main-1',
      name: 'Grok 主助手',
      emoji: '',
      description: '',
      platformId: 'grok',
      groupId: 'g-work',
      accountIds: [ACCOUNT_ID],
      activeAccountId: ACCOUNT_ID,
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }
    const proxyAccount: BotAccount = {
      id: ACCOUNT_ID,
      platformId: 'grok',
      displayName: '工作号',
      handle: '工作号',
      status: 'online'
    }

    const { container } = mount(
      createElement(
        InfoPanel as React.FC<{
          overrideBot?: Bot
          overrideAccount?: BotAccount
          overrideRouteKey?: string
        }>,
        {
          overrideBot: proxyBot,
          overrideAccount: proxyAccount,
          overrideRouteKey: GROK_ROUTE_KEY
        }
      )
    )

    const overview = findByTestId(container, 'info-panel-bot-overview')
    expect(overview).toBeTruthy()
    const overviewText = overview!.textContent ?? ''
    expect(overviewText).toContain('平台')
    expect(overviewText).toContain('Grok')
    expect(overviewText).toContain('模型')
    expect(overviewText).toContain('由官方客户端决定')
    expect(overviewText).toContain('擅长')
    expect(overviewText).toContain('分析')
    expect(overviewText).toContain('编码')
    expect(overviewText).toContain('主会话跨端直聊')
    expect(overviewText).toContain('已开启（原主会话）')
    expect(overviewText).toContain('执行能力')
    expect(overviewText).toContain('可私聊')
    expect(overviewText).toContain('执行节点')
    expect(overviewText).toContain('Mac Mini QA')
    expect(overviewText).toContain('连接状态')
    expect(overviewText).toContain('已登录就绪')
    expect(overviewText).toContain('可见范围')
    expect(overviewText).toContain('仅本人跨端私有')

    // Revoke stays inside Bot 详情 (BotDetailDrawer), not duplicated into InfoPanel
    expect(findByTestId(container, 'main-session-auth-revoke-btn')).toBeUndefined()
    // Raw technical IDs remain hidden until diagnostics toggle is clicked
    expect(container.textContent).not.toContain(HUB_ID)
    expect(container.textContent).not.toContain(ACCOUNT_ID)
    expect(findByTestId(container, 'info-panel-remote-summary')).toBeTruthy()
  })

  it('does not fabricate missing metadata when directory entry is absent on Web', () => {
    const prevLocation = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { protocol: 'https:', origin: 'https://hub.r980.invalid', href: 'https://hub.r980.invalid/' }
    })
    try {
      seedConversationState({
        bots: [],
        nodes: [],
        wsStatus: 'connected'
      })

      const proxyBot: Bot = {
        id: 'unknown-bot-1',
        name: '未同步 Bot',
        emoji: '',
        description: '',
        platformId: 'gemini',
        groupId: 'g-work',
        accountIds: [ACCOUNT_ID],
        activeAccountId: ACCOUNT_ID,
        memory: [],
        notes: '',
        createdAt: 1,
        unread: 0
      }

      const { container } = mount(
        createElement(
          InfoPanel as React.FC<{
            overrideBot?: Bot
            overrideAccount?: BotAccount
            overrideRouteKey?: string
          }>,
          {
            overrideBot: proxyBot,
            overrideRouteKey: `${HUB_ID}::gemini::${ACCOUNT_ID}::unknown-bot-1`
          }
        )
      )

      const overview = findByTestId(container, 'info-panel-bot-overview')
      expect(overview).toBeTruthy()
      expect(overview!.textContent).toContain('平台')
      expect(overview!.textContent).not.toContain('模型')
      expect(overview!.textContent).not.toContain('执行节点')
      expect(findByTestId(container, 'info-panel-directory-unavailable')).toBeTruthy()
      expect(findAll(container, (n) => n.getAttribute('data-testid') === 'info-panel-bot-tuple')).toHaveLength(0)
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: prevLocation })
    }
  })

  it('triggers one-shot /relay-jobs reconciliation when opening a DM via selectConversation (no polling)', async () => {
    const now = Date.now()
    seedConversationState({
      relayJobs: [
        {
          jobId: 'grj_open_stale',
          conversationId: CONV_DM_ID,
          targetRouteKey: GROK_ROUTE_KEY,
          state: 'running',
          jobPurpose: 'direct_dm',
          createdAtMs: now - 90_000
        }
      ]
    })

    let relayJobsFetchCount = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith(`/conversations/${CONV_DM_ID}/relay-jobs`)) {
        relayJobsFetchCount += 1
        return new Response(
          JSON.stringify({
            ok: true,
            jobs: [
              {
                jobId: 'grj_open_stale',
                conversationId: CONV_DM_ID,
                targetRouteKey: GROK_ROUTE_KEY,
                state: 'completed',
                jobPurpose: 'direct_dm',
                createdAtMs: now - 90_000,
                updatedAtMs: now - 78_000,
                completedAtMs: now - 78_000
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.includes(`/conversations/${CONV_DM_ID}/snapshot`)) {
        return new Response(
          JSON.stringify({
            ok: true,
            conversation: useHubConnectionStore.getState().scopedData[SCOPE_KEY]!.conversationsById[CONV_DM_ID],
            messages: [],
            resumeCursor: 'cur_open_1'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    })

    await useHubConnectionStore.getState().selectConversation(CONV_DM_ID)
    // Wait a microtask tick for the fire-and-forget reconcile promise launched by openConversation
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(relayJobsFetchCount).toBe(1)
    const reconciled =
      useHubConnectionStore.getState().scopedData[SCOPE_KEY]?.directDmRelayJobsByConversationId?.[
        CONV_DM_ID
      ] ?? []
    expect(reconciled[0]?.state).toBe('completed')
  })

  it('P2-6: shows 未提供/Not provided when cloud model is empty and renders pure English without CJK mixing when locale is en', () => {
    const cloudRoute = { hubId: HUB_ID, providerId: 'gemini' as const, accountId: ACCOUNT_ID, botId: 'gem-cloud-1' }
    const cloudRouteKey = `${HUB_ID}::gemini::${ACCOUNT_ID}::gem-cloud-1`
    const cloudBot: HubBotDirectoryItem = {
      tenantId: 't-r980',
      providerId: 'gemini',
      route: cloudRoute,
      routeKey: cloudRouteKey,
      displayName: 'Gemini Cloud',
      accountAlias: 'Work',
      locality: 'cloud_bot',
      connectorState: 'ready',
      executionCapability: 'cloud_direct',
      directDmCapability: 'cloud_direct',
      visibilityScope: 'owner_only',
      collaborationMode: 'isolated_account',
      onlineStatus: 'online',
      capabilities: ['analysis', 'coding'],
      acceptsDelegation: true,
      enabled: true,
      disambiguationLabel: 'Gemini Cloud'
    }

    const prevLocation = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { protocol: 'https:', origin: 'https://hub.r980.invalid', href: 'https://hub.r980.invalid/' }
    })
    try {
      seedConversationState({
        bots: [cloudBot, makeGrokDirBot()],
        nodes: [makeOnlineNode()],
        connectors: [
          {
            connectorId: 'conn-1',
            providerId: 'gemini',
            accountId: ACCOUNT_ID,
            botId: 'gem-cloud-1',
            config: {}
          } as never
        ],
        wsStatus: 'connected'
      })

      const cloudProxy: Bot = {
        id: 'gem-cloud-1',
        name: 'Gemini Cloud',
        emoji: '',
        description: '',
        platformId: 'gemini',
        groupId: 'g-work',
        accountIds: [ACCOUNT_ID],
        activeAccountId: ACCOUNT_ID,
        memory: [],
        notes: '',
        createdAt: 1,
        unread: 0
      }

      // Chinese locale: empty model shows 未提供 (never 默认模型)
      usePrefsStore.setState({ locale: 'zh' })
      const zhMount = mount(
        createElement(
          InfoPanel as React.FC<{ overrideBot?: Bot; overrideRouteKey?: string }>,
          { overrideBot: cloudProxy, overrideRouteKey: cloudRouteKey }
        )
      )
      const zhOverview = findByTestId(zhMount.container, 'info-panel-bot-overview')!.textContent ?? ''
      expect(zhOverview).toContain('模型未提供')
      expect(zhOverview).not.toContain('默认模型')

      // English locale: cloud Bot overview has ZERO CJK mixing
      usePrefsStore.setState({ locale: 'en' })
      const enCloudMount = mount(
        createElement(
          InfoPanel as React.FC<{ overrideBot?: Bot; overrideRouteKey?: string }>,
          { overrideBot: cloudProxy, overrideRouteKey: cloudRouteKey }
        )
      )
      const enCloudOverview = findByTestId(enCloudMount.container, 'info-panel-bot-overview')!.textContent ?? ''
      expect(enCloudOverview).toContain('Platform')
      expect(enCloudOverview).toContain('ModelNot provided')
      expect(enCloudOverview).toContain('StrengthsAnalysis, Coding')
      expect(enCloudOverview).toContain('CapabilitiesDirect DM, Delegation')
      expect(enCloudOverview).toContain('Execution nodeCloud direct')
      expect(enCloudOverview).toContain('ConnectionHealthy')
      expect(enCloudOverview).toContain('VisibilityPrivate (owner only)')
      expect(/\p{Script=Han}/u.test(enCloudOverview)).toBe(false)

      // English locale: local Grok Bot overview has ZERO CJK mixing
      const grokProxy: Bot = {
        id: 'grok-main-1',
        name: 'Grok Assistant',
        emoji: '',
        description: '',
        platformId: 'grok',
        groupId: 'g-work',
        accountIds: [ACCOUNT_ID],
        activeAccountId: ACCOUNT_ID,
        memory: [],
        notes: '',
        createdAt: 1,
        unread: 0
      }
      const enGrokMount = mount(
        createElement(
          InfoPanel as React.FC<{ overrideBot?: Bot; overrideRouteKey?: string }>,
          { overrideBot: grokProxy, overrideRouteKey: GROK_ROUTE_KEY }
        )
      )
      const enGrokOverview = findByTestId(enGrokMount.container, 'info-panel-bot-overview')!.textContent ?? ''
      expect(enGrokOverview).toContain('PlatformGrok Bot')
      expect(enGrokOverview).toContain('ModelChosen by official client')
      expect(enGrokOverview).toContain('Main-session direct DMEnabled (main session)')
      expect(enGrokOverview).toContain('Execution nodeMac Mini QA · Online · heartbeat OK')
      expect(enGrokOverview).toContain('ConnectionSigned in & ready')
      expect(enGrokOverview).toContain('VisibilityPrivate (owner only)')
      expect(/\p{Script=Han}/u.test(enGrokOverview)).toBe(false)

      // English locale: ALL 4 abnormal cloud Bot connection states localize cleanly with ZERO CJK
      const cloudAbnormalCases: Array<{
        label: string
        botPatch: Partial<HubBotDirectoryItem>
        wsStatus: 'connected' | 'disconnected'
        expectedEn: string
      }> = [
        { label: 'revoked', botPatch: { enabled: false }, wsStatus: 'connected', expectedEn: 'ConnectionRevoked' },
        { label: 'waiting', botPatch: { enabled: true, onlineStatus: 'online' }, wsStatus: 'disconnected', expectedEn: 'ConnectionWaiting to connect' },
        { label: 'offline', botPatch: { enabled: true, onlineStatus: 'offline' }, wsStatus: 'connected', expectedEn: 'ConnectionDisconnected' },
        { label: 'error', botPatch: { enabled: true, onlineStatus: 'error' }, wsStatus: 'connected', expectedEn: 'ConnectionConnection error' }
      ]
      for (const tc of cloudAbnormalCases) {
        seedConversationState({
          bots: [{ ...cloudBot, ...tc.botPatch }],
          nodes: [],
          connectors: [
            {
              connectorId: 'conn-1',
              providerId: 'gemini',
              accountId: ACCOUNT_ID,
              botId: 'gem-cloud-1',
              config: {}
            } as never
          ],
          wsStatus: tc.wsStatus
        })
        usePrefsStore.setState({ locale: 'en' })
        const abnormalMount = mount(
          createElement(
            InfoPanel as React.FC<{ overrideBot?: Bot; overrideRouteKey?: string }>,
            { overrideBot: cloudProxy, overrideRouteKey: cloudRouteKey }
          )
        )
        const text = findByTestId(abnormalMount.container, 'info-panel-bot-overview')!.textContent ?? ''
        expect(text, `cloud abnormal case: ${tc.label}`).toContain(tc.expectedEn)
        expect(/\p{Script=Han}/u.test(text), `no CJK in ${tc.label}: ${text}`).toBe(false)
      }
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: prevLocation })
    }
  })
})
