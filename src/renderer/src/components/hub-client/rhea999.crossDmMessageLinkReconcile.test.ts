import { testDoc, clickNode, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerBuiltInAdapters } from '@adapters/index'
import { LunaChatPane, clearLunaChatDraftsForTests } from '@/components/hub-client/LunaChatPane'
import { useBotStore } from '@/store/botStore'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore,
  type DirectDmRelayJobView
} from '@/store/hubConnectionStore'
import { usePrefsStore } from '@/store/prefsStore'
import type {
  HubConversationView,
  HubMessageReference,
  HubMessageView,
  ResolvedMessageReferenceItem
} from '@/services/hubClient'
import type { HubBotDirectoryItem, HubExecutionNodeStatus } from '@shared/hub/types'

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

const HUB_ID = 'hub-r999-synth'
const ACCOUNT_A = 'acct-r999-a'
const ACCOUNT_B = 'acct-r999-b'
const SCOPE_A = makeHubScopeKey(HUB_ID, ACCOUNT_A)
const SCOPE_B = makeHubScopeKey(HUB_ID, ACCOUNT_B)
const GROK_ROUTE = {
  hubId: HUB_ID,
  providerId: 'grok' as const,
  accountId: ACCOUNT_A,
  botId: 'grok-synth-1'
}
const GROK_ROUTE_KEY = `${HUB_ID}::grok::${ACCOUNT_A}::grok-synth-1`
const CONV_DM_A = 'conv_r999_dm_a'
const CONV_DM_B = 'conv_r999_dm_b'
const CONV_DM_C = 'conv_r999_dm_c'
const CONV_GROUP_G = 'conv_r999_group_g'

function makeMsg(params: {
  id: string
  conversationId: string
  seq: number
  kind: 'human' | 'bot'
  text: string
  createdAtMs: number
  references?: readonly HubMessageReference[]
}): HubMessageView {
  return {
    tenantId: 't-r999',
    messageId: params.id,
    conversationId: params.conversationId,
    seq: params.seq,
    authorId: params.kind === 'human' ? 'u-owner' : GROK_ROUTE_KEY,
    authorKind: params.kind,
    authorDisplayName: params.kind === 'human' ? 'Owner' : 'Grok Synth',
    authorDeviceId: params.kind === 'human' ? 'dev-web-r999' : 'node-mac-synth',
    ...(params.kind === 'bot' ? { authorRoute: GROK_ROUTE } : {}),
    text: params.text,
    version: 1,
    status: 'active',
    createdAtMs: params.createdAtMs,
    updatedAtMs: params.createdAtMs,
    ...(params.references ? { references: params.references } : {})
  }
}

function makeOnlineNode(): HubExecutionNodeStatus {
  return {
    tenantId: 't-r999',
    ownerId: 'u-owner',
    nodeId: 'node-mac-synth',
    hubId: HUB_ID,
    accountId: ACCOUNT_A,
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

function makeGrokDirBot(): HubBotDirectoryItem {
  return {
    tenantId: 't-r999',
    providerId: 'grok',
    route: GROK_ROUTE,
    routeKey: GROK_ROUTE_KEY,
    displayName: 'Grok Synth',
    accountAlias: 'Synth',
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
    disambiguationLabel: 'Grok Synth · Synth'
  }
}

function makeConv(params: {
  conversationId: string
  kind: 'dm' | 'group'
  title: string
  latestSeq?: number
}): HubConversationView {
  const now = Date.now()
  return {
    tenantId: 't-r999',
    accountId: ACCOUNT_A,
    conversationId: params.conversationId,
    kind: params.kind,
    title: params.title,
    ...(params.kind === 'dm' ? { primaryBotRoute: GROK_ROUTE } : {}),
    createdBy: 'u-owner',
    createdAtMs: now - 86_400_000,
    updatedAtMs: now,
    latestSeq: params.latestSeq ?? 10,
    participants: [
      {
        participantId: 'u-owner',
        kind: 'human',
        role: 'owner',
        displayName: 'Owner',
        joinedAtMs: now - 86_400_000
      },
      {
        participantId: GROK_ROUTE_KEY,
        kind: 'bot',
        role: 'bot',
        displayName: 'Grok Synth',
        platformId: 'grok',
        accountId: ACCOUNT_A,
        accountAlias: 'Synth',
        route: GROK_ROUTE,
        joinedAtMs: now - 86_400_000
      }
    ]
  }
}

function makeStaleRunningJob(conversationId: string, jobId = 'grj_stale_1'): DirectDmRelayJobView {
  return {
    jobId,
    conversationId,
    targetRouteKey: GROK_ROUTE_KEY,
    state: 'running',
    jobPurpose: 'direct_dm',
    createdAtMs: Date.now() - 86_400_000
  }
}

function seedMultiConvState(opts?: {
  activeConversationId?: string | null
  relayJobsByConv?: Record<string, readonly DirectDmRelayJobView[]>
  messagesByConv?: Record<string, readonly HubMessageView[]>
  resolvedRefs?: Record<string, ResolvedMessageReferenceItem>
  omitGroupFromCache?: boolean
}) {
  const now = Date.now()
  const convA = makeConv({ conversationId: CONV_DM_A, kind: 'dm', title: 'Synth DM A' })
  const convB = makeConv({ conversationId: CONV_DM_B, kind: 'dm', title: 'Synth DM B' })
  const convC = makeConv({ conversationId: CONV_DM_C, kind: 'dm', title: 'Synth DM C' })
  const convG = makeConv({ conversationId: CONV_GROUP_G, kind: 'group', title: 'Synth Group G' })

  const conversationsById: Record<string, HubConversationView> = {
    [CONV_DM_A]: convA,
    [CONV_DM_B]: convB,
    [CONV_DM_C]: convC,
    ...(opts?.omitGroupFromCache ? {} : { [CONV_GROUP_G]: convG })
  }

  const previews = Object.values(conversationsById).map((conv) => ({
    conversationId: conv.conversationId,
    kind: conv.kind,
    title: conv.title,
    pinned: false,
    lastVisibleSeq: conv.latestSeq,
    unreadCount: 0,
    lastActivityAtMs: now,
    ...(conv.kind === 'dm' ? { primaryBotRoute: GROK_ROUTE } : {})
  }))

  useBotStore.setState({
    bots: [],
    accounts: {},
    messages: {},
    selectedBotId: null,
    infoPanelOpen: false,
    settingsOpen: false
  })

  useHubConnectionStore.setState({
    profiles: [
      {
        id: 'prof-r999',
        displayName: 'Synth Hub R999',
        endpointUrl: 'https://hub.r999.invalid',
        wsUrl: 'wss://hub.r999.invalid/api/hub/v1/ws',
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
            accountId: ACCOUNT_A,
            tenantId: 't-r999',
            ownerId: 'u-owner',
            deviceId: 'dev-web-r999-a',
            deviceName: 'Web QA A',
            deviceKeyFingerprint: 'fp-r999-a',
            sessionId: 'sess-r999-a',
            accessToken: 'tok-r999-a',
            refreshToken: 'ref-r999-a',
            accessExpiresAtMs: now + 3_600_000,
            refreshExpiresAtMs: now + 86_400_000,
            scopes: ['sync:read', 'sync:write'],
            pairedAtMs: now - 86_400_000
          }
        ]
      }
    ],
    activeProfileId: 'prof-r999',
    activeAccountId: ACCOUNT_A,
    wsStatus: 'connected',
    syncing: false,
    notice: null,
    contextWindowsByScope: {},
    resolvedReferencesByScope: opts?.resolvedRefs ? { [SCOPE_A]: opts.resolvedRefs } : {},
    navigationReturnStack: [],
    pendingPermalinkJump: null,
    scopedData: {
      [SCOPE_A]: {
        ...createEmptyScopedHubData(HUB_ID, ACCOUNT_A),
        activeConversationId:
          opts && 'activeConversationId' in opts ? opts.activeConversationId ?? null : CONV_DM_A,
        bots: [makeGrokDirBot()],
        nodes: [makeOnlineNode()],
        connectors: [],
        previews,
        conversationsById,
        messagesByConversationId: opts?.messagesByConv ?? {},
        directDmRelayJobsByConversationId: opts?.relayJobsByConv ?? {}
      }
    }
  })
}

function switchToAccountB() {
  const now = Date.now()
  useHubConnectionStore.setState((s) => ({
    activeAccountId: ACCOUNT_B,
    profiles: s.profiles.map((p) => ({
      ...p,
      accounts: p.accounts.some((a) => a.accountId === ACCOUNT_B)
        ? p.accounts
        : [
            ...p.accounts,
            {
              ...p.accounts[0]!,
              accountId: ACCOUNT_B,
              deviceId: 'dev-web-r999-b',
              sessionId: 'sess-r999-b',
              accessToken: 'tok-r999-b',
              refreshToken: 'ref-r999-b',
              accessExpiresAtMs: now + 3_600_000,
              refreshExpiresAtMs: now + 86_400_000
            }
          ]
    })),
    scopedData: {
      ...s.scopedData,
      [SCOPE_B]: createEmptyScopedHubData(HUB_ID, ACCOUNT_B)
    }
  }))
}

function extractAuthHeader(init?: RequestInit): string {
  const headers = init?.headers
  if (!headers) return ''
  if (headers instanceof Headers) return headers.get('Authorization') ?? ''
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === 'authorization')
    return found ? found[1] : ''
  }
  return (headers as Record<string, string>).Authorization ?? (headers as Record<string, string>).authorization ?? ''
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

describe('RHEA-999: cross-DM message link reconciliation via loadMessageContext', () => {
  it('AC-1: jumping from DM A to DM B reconciles exactly once, marks stale running job completed, removes DOM card, and follow-up sync adds 0 calls', async () => {
    const staleJob = makeStaleRunningJob(CONV_DM_B, 'grj_jump_old')
    const completedJob = { ...staleJob, state: 'completed' as const, updatedAtMs: Date.now() }
    const targetMsg = makeMsg({
      id: 'm_target_b',
      conversationId: CONV_DM_B,
      seq: 1,
      kind: 'human',
      text: 'Historical target message in B',
      createdAtMs: staleJob.createdAtMs
    })

    const refToB: HubMessageReference = {
      sourceHubId: HUB_ID,
      sourceConversationId: CONV_DM_B,
      sourceMessageId: 'm_target_b'
    }
    const msgInA = makeMsg({
      id: 'm_in_a',
      conversationId: CONV_DM_A,
      seq: 2,
      kind: 'human',
      text: 'Jump to B message',
      createdAtMs: Date.now() - 10_000,
      references: [refToB]
    })

    seedMultiConvState({
      activeConversationId: CONV_DM_A,
      relayJobsByConv: { [CONV_DM_B]: [staleJob] },
      messagesByConv: { [CONV_DM_A]: [msgInA] },
      resolvedRefs: {
        [`${HUB_ID}::${CONV_DM_B}::m_target_b::`]: {
          ref: refToB,
          status: 'resolved',
          reasonCode: 'OK',
          preview: {
            hubId: HUB_ID,
            conversationId: CONV_DM_B,
            conversationTitle: 'Synth DM B',
            conversationKind: 'dm',
            messageId: 'm_target_b',
            seq: 1,
            authorId: 'u-owner',
            authorKind: 'human',
            authorDisplayName: 'Owner',
            createdAtMs: targetMsg.createdAtMs,
            textPreview: targetMsg.text,
            hasMoreText: false,
            permalink: `https://hub.r999.invalid/c/${CONV_DM_B}/m/m_target_b`,
            attachments: []
          }
        }
      }
    })

    const relayCalls: Array<{ url: string; auth: string }> = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/relay-jobs')) {
        relayCalls.push({ url, auth: extractAuthHeader(init) })
        return Response.json({ ok: true, jobs: [completedJob] })
      }
      if (url.includes(`/conversations/${CONV_DM_B}/messages/m_target_b/context`)) {
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_DM_B,
          conversationTitle: 'Synth DM B',
          conversationKind: 'dm',
          targetMessageId: 'm_target_b',
          targetSeq: 1,
          targetDeleted: false,
          messages: [targetMsg],
          window: {
            firstSeq: 1,
            lastSeq: 1,
            latestVisibleSeq: 10,
            hasBefore: false,
            hasAfter: true
          }
        })
      }
      if (url.includes('/conversations/previews')) {
        return Response.json({
          ok: true,
          previews: useHubConnectionStore.getState().scopedData[SCOPE_A]!.previews
        })
      }
      if (url.includes('/snapshot')) {
        return Response.json({
          ok: true,
          conversation: useHubConnectionStore.getState().scopedData[SCOPE_A]!.conversationsById[CONV_DM_B],
          messages: [targetMsg],
          resumeCursor: 'cur_b_1'
        })
      }
      if (url.includes('/directory/bots/availability')) {
        return Response.json({ ok: true, bots: [{ bot: makeGrokDirBot() }] })
      }
      return Response.json({
        ok: true,
        nodes: [makeOnlineNode()],
        items: [],
        devices: [],
        templates: [],
        workspaces: [],
        contacts: [],
        delegations: [],
        connectors: [],
        runs: [],
        threads: []
      })
    })

    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const refCard = findByTestId(container, 'cross-ref-card-m_target_b')
    expect(refCard).toBeTruthy()

    await act(async () => {
      clickNode(refCard!)
      await new Promise((r) => setTimeout(r, 40))
    })

    expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_DM_B)
    expect(relayCalls).toHaveLength(1)
    expect(relayCalls[0]!.url).toContain(`/conversations/${CONV_DM_B}/relay-jobs`)
    expect(relayCalls[0]!.auth).toBe('Bearer tok-r999-a')
    expect(
      useHubConnectionStore.getState().scopedData[SCOPE_A]?.directDmRelayJobsByConversationId?.[
        CONV_DM_B
      ]?.[0]?.state
    ).toBe('completed')
    expect(findByTestId(container, 'direct-dm-relay-job-grj_jump_old')).toBeUndefined()
    expect(container.textContent).toContain('Historical target message in B')

    // Follow-up normal syncActiveHub must add 0 extra /relay-jobs calls
    await act(async () => {
      await useHubConnectionStore.getState().syncActiveHub()
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(relayCalls).toHaveLength(1)
  })

  it('AC-1b: direct loadMessageContext(B, m) (App.tsx / final139 jump flow) reconciles once, clears stale card without needing exitContextWindowMode, and pendingPermalinkJump adds 0 extra calls', async () => {
    const staleJob = makeStaleRunningJob(CONV_DM_B, 'old')
    const completedJob = { ...staleJob, state: 'completed' as const, updatedAtMs: Date.now() }
    const targetMsg = makeMsg({
      id: 'm',
      conversationId: CONV_DM_B,
      seq: 1,
      kind: 'human',
      text: 'target',
      createdAtMs: staleJob.createdAtMs
    })

    seedMultiConvState({
      activeConversationId: CONV_DM_A,
      relayJobsByConv: { [CONV_DM_B]: [staleJob] }
    })

    let relayCount = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/relay-jobs')) {
        relayCount += 1
        expect(url.endsWith(`/${CONV_DM_B}/relay-jobs`)).toBe(true)
        return Response.json({ ok: true, jobs: [completedJob] })
      }
      if (url.includes('/messages/m/context')) {
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_DM_B,
          conversationTitle: 'Synth DM B',
          conversationKind: 'dm',
          messages: [targetMsg],
          targetMessageId: 'm',
          targetSeq: 1,
          targetDeleted: false,
          window: { firstSeq: 1, lastSeq: 1, latestVisibleSeq: 10, hasBefore: false, hasAfter: true }
        })
      }
      if (url.includes('/conversations/previews')) {
        return Response.json({
          ok: true,
          previews: useHubConnectionStore.getState().scopedData[SCOPE_A]!.previews
        })
      }
      if (url.includes('/snapshot')) {
        return Response.json({
          ok: true,
          conversation: useHubConnectionStore.getState().scopedData[SCOPE_A]!.conversationsById[CONV_DM_B],
          messages: [targetMsg],
          resumeCursor: 'cur'
        })
      }
      if (url.includes('/directory/bots/availability')) {
        return Response.json({ ok: true, bots: [{ bot: makeGrokDirBot() }] })
      }
      return Response.json({
        ok: true,
        nodes: [makeOnlineNode()],
        items: [],
        devices: [],
        templates: [],
        workspaces: [],
        contacts: [],
        delegations: [],
        connectors: [],
        runs: [],
        threads: []
      })
    })

    const res = await useHubConnectionStore.getState().loadMessageContext(CONV_DM_B, 'm')
    expect(res.ok).toBe(true)
    expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_DM_B)

    // Simulate App.tsx setting pendingPermalinkJump after loadMessageContext succeeds
    useHubConnectionStore.getState().setPendingPermalinkJump({
      hubId: HUB_ID,
      conversationId: CONV_DM_B,
      messageId: 'm',
      origin: 'https://hub.r999.invalid'
    })

    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40))
    })

    expect(relayCount).toBe(1)
    expect(
      useHubConnectionStore.getState().scopedData[SCOPE_A]?.directDmRelayJobsByConversationId?.[
        CONV_DM_B
      ]?.[0]?.state
    ).toBe('completed')
    expect(findByTestId(container, 'direct-dm-relay-job-old')).toBeUndefined()

    await act(async () => {
      await useHubConnectionStore.getState().syncActiveHub()
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(relayCount).toBe(1)
    expect(findByTestId(container, 'direct-dm-relay-job-old')).toBeUndefined()
  })

  it('AC-2: when reconciliation fails (HTTP 500 or cross-conversation mismatch), preserves local relay job state and renders context messages normally', async () => {
    for (const failureMode of ['http500', 'mismatch'] as const) {
      const staleJob = makeStaleRunningJob(CONV_DM_B, `grj_fail_${failureMode}`)
      const targetMsg = makeMsg({
        id: 'm_ctx_keep',
        conversationId: CONV_DM_B,
        seq: 3,
        kind: 'human',
        text: `Context body ${failureMode}`,
        createdAtMs: staleJob.createdAtMs
      })
      seedMultiConvState({
        activeConversationId: CONV_DM_A,
        relayJobsByConv: { [CONV_DM_B]: [staleJob] }
      })

      let relayCalls = 0
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith(`/conversations/${CONV_DM_B}/relay-jobs`)) {
          relayCalls += 1
          if (failureMode === 'http500') {
            return new Response(JSON.stringify({ ok: false, error: 'boom' }), { status: 500 })
          }
          return Response.json({
            ok: true,
            jobs: [{ ...staleJob, conversationId: CONV_DM_C, state: 'completed' }]
          })
        }
        if (url.includes(`/conversations/${CONV_DM_B}/messages/m_ctx_keep/context`)) {
          return Response.json({
            ok: true,
            hubId: HUB_ID,
            conversationId: CONV_DM_B,
            conversationTitle: 'Synth DM B',
            conversationKind: 'dm',
            targetMessageId: 'm_ctx_keep',
            targetSeq: 3,
            targetDeleted: false,
            messages: [targetMsg],
            window: {
              firstSeq: 3,
              lastSeq: 3,
              latestVisibleSeq: 10,
              hasBefore: true,
              hasAfter: true
            }
          })
        }
        return Response.json({ ok: true })
      })

      const res = await useHubConnectionStore.getState().loadMessageContext(CONV_DM_B, 'm_ctx_keep')
      await new Promise((r) => setTimeout(r, 30))

      expect(res.ok).toBe(true)
      expect(relayCalls).toBe(1)
      expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_DM_B)
      expect(
        useHubConnectionStore.getState().scopedData[SCOPE_A]?.directDmRelayJobsByConversationId?.[
          CONV_DM_B
        ]?.[0]?.state
      ).toBe('running')

      const mounted = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
      expect(mounted.container.textContent).toContain(`Context body ${failureMode}`)
      expect(findByTestId(mounted.container, `direct-dm-relay-job-grj_fail_${failureMode}`)).toBeTruthy()
      act(() => mounted.root.unmount())
      if (mounted.container.parentNode) mounted.container.parentNode.removeChild(mounted.container)
      roots.pop()
      vi.restoreAllMocks()
    }
  })

  it('AC-3: zero extra reconciliations on same-conversation jump, context history paging, normal sync, or cross-conversation jump to a group', async () => {
    const staleJob = makeStaleRunningJob(CONV_DM_B, 'grj_stay_0')
    const msgB1 = makeMsg({
      id: 'm_b_1',
      conversationId: CONV_DM_B,
      seq: 1,
      kind: 'human',
      text: 'Older msg in B',
      createdAtMs: staleJob.createdAtMs
    })
    const msgB2 = makeMsg({
      id: 'm_b_2',
      conversationId: CONV_DM_B,
      seq: 2,
      kind: 'human',
      text: 'Target msg in B',
      createdAtMs: staleJob.createdAtMs + 1000
    })
    const msgB3 = makeMsg({
      id: 'm_b_3',
      conversationId: CONV_DM_B,
      seq: 3,
      kind: 'human',
      text: 'Newer msg in B',
      createdAtMs: staleJob.createdAtMs + 2000
    })
    const msgG = makeMsg({
      id: 'm_g_1',
      conversationId: CONV_GROUP_G,
      seq: 5,
      kind: 'human',
      text: 'Group target msg',
      createdAtMs: staleJob.createdAtMs
    })

    seedMultiConvState({
      activeConversationId: CONV_DM_B,
      relayJobsByConv: { [CONV_DM_B]: [staleJob] },
      omitGroupFromCache: true
    })

    let relayCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/relay-jobs')) {
        relayCalls += 1
        return Response.json({ ok: true, jobs: [] })
      }
      if (url.includes(`/conversations/${CONV_DM_B}/messages/m_b_2/context`)) {
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_DM_B,
          conversationTitle: 'Synth DM B',
          conversationKind: 'dm',
          targetMessageId: 'm_b_2',
          targetSeq: 2,
          targetDeleted: false,
          messages: [msgB2],
          window: {
            firstSeq: 2,
            lastSeq: 2,
            latestVisibleSeq: 10,
            hasBefore: true,
            hasAfter: true
          }
        })
      }
      if (url.includes(`/conversations/${CONV_DM_B}/messages?beforeSeq=`)) {
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_DM_B,
          messages: [msgB1],
          pagination: { hasBefore: false, hasAfter: true, latestVisibleSeq: 10 }
        })
      }
      if (url.includes(`/conversations/${CONV_DM_B}/messages?afterSeq=`)) {
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_DM_B,
          messages: [msgB3],
          pagination: { hasBefore: true, hasAfter: true, latestVisibleSeq: 10 }
        })
      }
      if (url.includes(`/conversations/${CONV_GROUP_G}/messages/m_g_1/context`)) {
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_GROUP_G,
          conversationTitle: 'Synth Group G',
          conversationKind: 'group',
          targetMessageId: 'm_g_1',
          targetSeq: 5,
          targetDeleted: false,
          messages: [msgG],
          window: {
            firstSeq: 5,
            lastSeq: 5,
            latestVisibleSeq: 10,
            hasBefore: false,
            hasAfter: true
          }
        })
      }
      if (url.includes('/conversations/previews')) {
        return Response.json({
          ok: true,
          previews: useHubConnectionStore.getState().scopedData[SCOPE_A]!.previews
        })
      }
      if (url.includes('/snapshot')) {
        return Response.json({
          ok: true,
          conversation: useHubConnectionStore.getState().scopedData[SCOPE_A]!.conversationsById[CONV_DM_B],
          messages: [msgB2],
          resumeCursor: 'cur_b_2'
        })
      }
      if (url.includes('/directory/bots/availability')) {
        return Response.json({ ok: true, bots: [{ bot: makeGrokDirBot() }] })
      }
      return Response.json({
        ok: true,
        nodes: [makeOnlineNode()],
        items: [],
        devices: [],
        templates: [],
        workspaces: [],
        contacts: [],
        delegations: [],
        connectors: [],
        runs: [],
        threads: []
      })
    })

    // 1. Same-conversation loadMessageContext
    const sameRes = await useHubConnectionStore.getState().loadMessageContext(CONV_DM_B, 'm_b_2')
    expect(sameRes.ok).toBe(true)

    // 2. Context history paging (before + after)
    const beforeRes = await useHubConnectionStore.getState().loadMoreContextHistory(CONV_DM_B, 'before')
    expect(beforeRes.ok).toBe(true)
    const afterRes = await useHubConnectionStore.getState().loadMoreContextHistory(CONV_DM_B, 'after')
    expect(afterRes.ok).toBe(true)

    // 3. Normal syncActiveHub (regular + quiet)
    await useHubConnectionStore.getState().syncActiveHub()
    await useHubConnectionStore.getState().syncActiveHub({ quiet: true })

    // 4. Cross-conversation jump to a group (even uncached in store)
    const groupRes = await useHubConnectionStore.getState().loadMessageContext(CONV_GROUP_G, 'm_g_1')
    expect(groupRes.ok).toBe(true)
    expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_GROUP_G)

    await new Promise((r) => setTimeout(r, 30))
    expect(relayCalls).toBe(0)
  })

  it('AC-4a: switching account while loadMessageContext is in flight never triggers /relay-jobs under the new account or writes into it', async () => {
    const staleJob = makeStaleRunningJob(CONV_DM_B, 'grj_acct_race')
    const targetMsg = makeMsg({
      id: 'm_race_acct',
      conversationId: CONV_DM_B,
      seq: 1,
      kind: 'human',
      text: 'In-flight target',
      createdAtMs: staleJob.createdAtMs
    })
    seedMultiConvState({
      activeConversationId: CONV_DM_A,
      relayJobsByConv: { [CONV_DM_B]: [staleJob] }
    })

    let releaseContext!: () => void
    const contextGate = new Promise<void>((r) => {
      releaseContext = r
    })
    let relayCalls = 0

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/relay-jobs')) {
        relayCalls += 1
        return Response.json({ ok: true, jobs: [{ ...staleJob, state: 'completed' }] })
      }
      if (url.includes(`/conversations/${CONV_DM_B}/messages/m_race_acct/context`)) {
        await contextGate
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_DM_B,
          conversationTitle: 'Synth DM B',
          conversationKind: 'dm',
          targetMessageId: 'm_race_acct',
          targetSeq: 1,
          targetDeleted: false,
          messages: [targetMsg],
          window: {
            firstSeq: 1,
            lastSeq: 1,
            latestVisibleSeq: 10,
            hasBefore: false,
            hasAfter: true
          }
        })
      }
      return Response.json({ ok: true })
    })

    const loadPromise = useHubConnectionStore.getState().loadMessageContext(CONV_DM_B, 'm_race_acct')
    await vi.waitFor(() =>
      expect(
        vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes('/messages/m_race_acct/context'))
      ).toBe(true)
    )

    switchToAccountB()
    releaseContext()
    const res = await loadPromise
    await new Promise((r) => setTimeout(r, 30))

    expect(res.ok).toBe(false)
    expect(relayCalls).toBe(0)
    expect(useHubConnectionStore.getState().activeAccountId).toBe(ACCOUNT_B)
    expect(useHubConnectionStore.getState().scopedData[SCOPE_B]?.activeConversationId).toBeNull()
    expect(
      useHubConnectionStore.getState().scopedData[SCOPE_B]?.directDmRelayJobsByConversationId?.[
        CONV_DM_B
      ]
    ).toBeUndefined()
    expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_DM_A)
    expect(
      useHubConnectionStore.getState().scopedData[SCOPE_A]?.directDmRelayJobsByConversationId?.[
        CONV_DM_B
      ]?.[0]?.state
    ).toBe('running')
  })

  it('AC-4b: switching account while in-flight /relay-jobs runs uses Account A token only and never writes into Account B', async () => {
    const staleJob = makeStaleRunningJob(CONV_DM_B, 'grj_reconcile_acct_race')
    const completedJob = { ...staleJob, state: 'completed' as const, updatedAtMs: Date.now() }
    const targetMsg = makeMsg({
      id: 'm_reconcile_race',
      conversationId: CONV_DM_B,
      seq: 1,
      kind: 'human',
      text: 'Target before reconcile completes',
      createdAtMs: staleJob.createdAtMs
    })
    seedMultiConvState({
      activeConversationId: CONV_DM_A,
      relayJobsByConv: { [CONV_DM_B]: [staleJob] }
    })

    let releaseRelay!: () => void
    const relayGate = new Promise<void>((r) => {
      releaseRelay = r
    })
    const relayAuthHeaders: string[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith(`/conversations/${CONV_DM_B}/relay-jobs`)) {
        relayAuthHeaders.push(extractAuthHeader(init))
        await relayGate
        return Response.json({ ok: true, jobs: [completedJob] })
      }
      if (url.includes(`/conversations/${CONV_DM_B}/messages/m_reconcile_race/context`)) {
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_DM_B,
          conversationTitle: 'Synth DM B',
          conversationKind: 'dm',
          targetMessageId: 'm_reconcile_race',
          targetSeq: 1,
          targetDeleted: false,
          messages: [targetMsg],
          window: {
            firstSeq: 1,
            lastSeq: 1,
            latestVisibleSeq: 10,
            hasBefore: false,
            hasAfter: true
          }
        })
      }
      return Response.json({ ok: true })
    })

    const res = await useHubConnectionStore
      .getState()
      .loadMessageContext(CONV_DM_B, 'm_reconcile_race')
    expect(res.ok).toBe(true)
    await vi.waitFor(() => expect(relayAuthHeaders).toHaveLength(1))
    expect(relayAuthHeaders[0]).toBe('Bearer tok-r999-a')

    switchToAccountB()
    releaseRelay()
    await new Promise((r) => setTimeout(r, 40))

    expect(useHubConnectionStore.getState().activeAccountId).toBe(ACCOUNT_B)
    expect(
      useHubConnectionStore.getState().scopedData[SCOPE_B]?.directDmRelayJobsByConversationId?.[
        CONV_DM_B
      ]
    ).toBeUndefined()
    expect(
      useHubConnectionStore.getState().scopedData[SCOPE_A]?.directDmRelayJobsByConversationId?.[
        CONV_DM_B
      ]?.[0]?.state
    ).toBe('completed')
  })

  it('AC-4c: switching conversation while loadMessageContext is in flight does not overwrite active conversation or reconcile stale target', async () => {
    const staleJobB = makeStaleRunningJob(CONV_DM_B, 'grj_conv_race_b')
    const targetMsgB = makeMsg({
      id: 'm_race_conv_b',
      conversationId: CONV_DM_B,
      seq: 1,
      kind: 'human',
      text: 'Stale jump B',
      createdAtMs: staleJobB.createdAtMs
    })
    seedMultiConvState({
      activeConversationId: CONV_DM_A,
      relayJobsByConv: { [CONV_DM_B]: [staleJobB] }
    })

    let releaseContextB!: () => void
    const contextBGate = new Promise<void>((r) => {
      releaseContextB = r
    })
    const relayUrls: string[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/relay-jobs')) {
        relayUrls.push(url)
        return Response.json({ ok: true, jobs: [] })
      }
      if (url.includes(`/conversations/${CONV_DM_B}/messages/m_race_conv_b/context`)) {
        await contextBGate
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_DM_B,
          conversationTitle: 'Synth DM B',
          conversationKind: 'dm',
          targetMessageId: 'm_race_conv_b',
          targetSeq: 1,
          targetDeleted: false,
          messages: [targetMsgB],
          window: {
            firstSeq: 1,
            lastSeq: 1,
            latestVisibleSeq: 10,
            hasBefore: false,
            hasAfter: true
          }
        })
      }
      if (url.includes(`/conversations/${CONV_GROUP_G}/snapshot`)) {
        return Response.json({
          ok: true,
          conversation: useHubConnectionStore.getState().scopedData[SCOPE_A]!.conversationsById[CONV_GROUP_G],
          messages: [],
          resumeCursor: 'cur_g_1'
        })
      }
      return Response.json({ ok: true })
    })

    const loadB = useHubConnectionStore.getState().loadMessageContext(CONV_DM_B, 'm_race_conv_b')
    await vi.waitFor(() =>
      expect(
        vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes('/messages/m_race_conv_b/context'))
      ).toBe(true)
    )

    // User switches to Group G while B's context load is still in flight
    await useHubConnectionStore.getState().selectConversation(CONV_GROUP_G)
    releaseContextB()
    const resB = await loadB
    await new Promise((r) => setTimeout(r, 30))

    expect(resB.ok).toBe(false)
    expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_GROUP_G)
    expect(relayUrls).toEqual([])
    expect(
      useHubConnectionStore.getState().scopedData[SCOPE_A]?.directDmRelayJobsByConversationId?.[
        CONV_GROUP_G
      ]
    ).toBeUndefined()
  })

  it('AC-4d: superseding loadMessageContext(B) with loadMessageContext(C) reconciles only C and never writes B jobs into C', async () => {
    const staleJobB = makeStaleRunningJob(CONV_DM_B, 'grj_superseded_b')
    const staleJobC = makeStaleRunningJob(CONV_DM_C, 'grj_winner_c')
    const completedJobC = { ...staleJobC, state: 'completed' as const, updatedAtMs: Date.now() }
    const msgB = makeMsg({
      id: 'm_b_old',
      conversationId: CONV_DM_B,
      seq: 1,
      kind: 'human',
      text: 'Superseded B',
      createdAtMs: staleJobB.createdAtMs
    })
    const msgC = makeMsg({
      id: 'm_c_new',
      conversationId: CONV_DM_C,
      seq: 1,
      kind: 'human',
      text: 'Winner C',
      createdAtMs: staleJobC.createdAtMs
    })
    seedMultiConvState({
      activeConversationId: CONV_DM_A,
      relayJobsByConv: {
        [CONV_DM_B]: [staleJobB],
        [CONV_DM_C]: [staleJobC]
      }
    })

    let releaseB!: () => void
    const gateB = new Promise<void>((r) => {
      releaseB = r
    })
    const relayUrls: string[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/relay-jobs')) {
        relayUrls.push(url)
        if (url.includes(`/${CONV_DM_C}/relay-jobs`)) {
          return Response.json({ ok: true, jobs: [completedJobC] })
        }
        return Response.json({ ok: true, jobs: [{ ...staleJobB, state: 'completed' }] })
      }
      if (url.includes(`/conversations/${CONV_DM_B}/messages/m_b_old/context`)) {
        await gateB
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_DM_B,
          conversationTitle: 'Synth DM B',
          conversationKind: 'dm',
          targetMessageId: 'm_b_old',
          targetSeq: 1,
          targetDeleted: false,
          messages: [msgB],
          window: { firstSeq: 1, lastSeq: 1, latestVisibleSeq: 10, hasBefore: false, hasAfter: true }
        })
      }
      if (url.includes(`/conversations/${CONV_DM_C}/messages/m_c_new/context`)) {
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_DM_C,
          conversationTitle: 'Synth DM C',
          conversationKind: 'dm',
          targetMessageId: 'm_c_new',
          targetSeq: 1,
          targetDeleted: false,
          messages: [msgC],
          window: { firstSeq: 1, lastSeq: 1, latestVisibleSeq: 10, hasBefore: false, hasAfter: true }
        })
      }
      return Response.json({ ok: true })
    })

    const loadB = useHubConnectionStore.getState().loadMessageContext(CONV_DM_B, 'm_b_old')
    const loadC = useHubConnectionStore.getState().loadMessageContext(CONV_DM_C, 'm_c_new')
    const resC = await loadC
    releaseB()
    const resB = await loadB
    await new Promise((r) => setTimeout(r, 40))

    expect(resC.ok).toBe(true)
    expect(resB.ok).toBe(false)
    expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_DM_C)
    expect(relayUrls).toHaveLength(1)
    expect(relayUrls[0]).toContain(`/conversations/${CONV_DM_C}/relay-jobs`)
    expect(
      useHubConnectionStore.getState().scopedData[SCOPE_A]?.directDmRelayJobsByConversationId?.[
        CONV_DM_C
      ]?.map((j) => `${j.jobId}:${j.state}`)
    ).toEqual(['grj_winner_c:completed'])
    expect(
      useHubConnectionStore.getState().scopedData[SCOPE_A]?.directDmRelayJobsByConversationId?.[
        CONV_DM_B
      ]?.[0]?.state
    ).toBe('running')
  })

  it('AC-4e: switching conversation while /relay-jobs is in flight updates only B and never writes B jobs into the newly active conversation', async () => {
    const staleJobB = makeStaleRunningJob(CONV_DM_B, 'grj_inflight_conv_b')
    const completedJobB = { ...staleJobB, state: 'completed' as const, updatedAtMs: Date.now() }
    const msgB = makeMsg({
      id: 'm_inflight_b',
      conversationId: CONV_DM_B,
      seq: 1,
      kind: 'human',
      text: 'Target B while switching to G',
      createdAtMs: staleJobB.createdAtMs
    })
    seedMultiConvState({
      activeConversationId: CONV_DM_A,
      relayJobsByConv: { [CONV_DM_B]: [staleJobB] }
    })

    let releaseRelayB!: () => void
    const relayBGate = new Promise<void>((r) => {
      releaseRelayB = r
    })
    const relayUrls: string[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith(`/conversations/${CONV_DM_B}/relay-jobs`)) {
        relayUrls.push(url)
        await relayBGate
        return Response.json({ ok: true, jobs: [completedJobB] })
      }
      if (url.includes(`/conversations/${CONV_DM_B}/messages/m_inflight_b/context`)) {
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_DM_B,
          conversationTitle: 'Synth DM B',
          conversationKind: 'dm',
          targetMessageId: 'm_inflight_b',
          targetSeq: 1,
          targetDeleted: false,
          messages: [msgB],
          window: { firstSeq: 1, lastSeq: 1, latestVisibleSeq: 10, hasBefore: false, hasAfter: true }
        })
      }
      if (url.includes(`/conversations/${CONV_GROUP_G}/snapshot`)) {
        return Response.json({
          ok: true,
          conversation: useHubConnectionStore.getState().scopedData[SCOPE_A]!.conversationsById[CONV_GROUP_G],
          messages: [],
          resumeCursor: 'cur_g_2'
        })
      }
      return Response.json({ ok: true })
    })

    const res = await useHubConnectionStore
      .getState()
      .loadMessageContext(CONV_DM_B, 'm_inflight_b')
    expect(res.ok).toBe(true)
    await vi.waitFor(() => expect(relayUrls).toHaveLength(1))

    await useHubConnectionStore.getState().selectConversation(CONV_GROUP_G)
    releaseRelayB()
    await new Promise((r) => setTimeout(r, 40))

    expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_GROUP_G)
    expect(
      useHubConnectionStore.getState().scopedData[SCOPE_A]?.directDmRelayJobsByConversationId?.[
        CONV_GROUP_G
      ]
    ).toBeUndefined()
    expect(
      useHubConnectionStore.getState().scopedData[SCOPE_A]?.directDmRelayJobsByConversationId?.[
        CONV_DM_B
      ]?.[0]?.state
    ).toBe('completed')
  })

  it('R1-P1-1: unrelated conversation.created WS event during loadMessageContext does not cancel jump to B and reconciles B once', async () => {
    const staleJobB = makeStaleRunningJob(CONV_DM_B, 'grj_ws_created_b')
    const completedJobB = { ...staleJobB, state: 'completed' as const, updatedAtMs: Date.now() }
    const targetMsgB = makeMsg({
      id: 'm_ws_created_b',
      conversationId: CONV_DM_B,
      seq: 1,
      kind: 'human',
      text: 'Target B survives conversation.created',
      createdAtMs: staleJobB.createdAtMs
    })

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
      seedMultiConvState({
        activeConversationId: CONV_DM_A,
        relayJobsByConv: { [CONV_DM_B]: [staleJobB] }
      })

      let releaseContextB!: () => void
      const contextBGate = new Promise<void>((r) => {
        releaseContextB = r
      })
      const relayUrls: string[] = []

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.includes('/ws/tickets')) {
          return Response.json({ ok: true, ticket: 'ws-tok-r999' })
        }
        if (url.endsWith('/relay-jobs')) {
          relayUrls.push(url)
          if (url.includes(`/${CONV_DM_B}/relay-jobs`)) {
            return Response.json({ ok: true, jobs: [completedJobB] })
          }
          return Response.json({ ok: true, jobs: [] })
        }
        if (url.includes(`/conversations/${CONV_DM_B}/messages/m_ws_created_b/context`)) {
          await contextBGate
          return Response.json({
            ok: true,
            hubId: HUB_ID,
            conversationId: CONV_DM_B,
            conversationTitle: 'Synth DM B',
            conversationKind: 'dm',
            targetMessageId: 'm_ws_created_b',
            targetSeq: 1,
            targetDeleted: false,
            messages: [targetMsgB],
            window: { firstSeq: 1, lastSeq: 1, latestVisibleSeq: 10, hasBefore: false, hasAfter: true }
          })
        }
        if (url.includes('/conversations/previews')) {
          return Response.json({
            ok: true,
            previews: useHubConnectionStore.getState().scopedData[SCOPE_A]!.previews
          })
        }
        if (url.includes('/snapshot')) {
          return Response.json({
            ok: true,
            conversation: useHubConnectionStore.getState().scopedData[SCOPE_A]!.conversationsById[CONV_DM_A],
            messages: [],
            resumeCursor: 'cur_a_ws'
          })
        }
        if (url.includes('/directory/bots/availability')) {
          return Response.json({ ok: true, bots: [{ bot: makeGrokDirBot() }] })
        }
        return Response.json({
          ok: true,
          nodes: [makeOnlineNode()],
          items: [],
          devices: [],
          templates: [],
          workspaces: [],
          contacts: [],
          delegations: [],
          connectors: [],
          runs: [],
          threads: []
        })
      })

      await useHubConnectionStore.getState().connectActiveWs(CONV_DM_A)
      const ws = createdSockets[createdSockets.length - 1]!
      expect(ws).toBeTruthy()

      const loadB = useHubConnectionStore.getState().loadMessageContext(CONV_DM_B, 'm_ws_created_b')
      await vi.waitFor(() =>
        expect(
          vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes('/messages/m_ws_created_b/context'))
        ).toBe(true)
      )

      // Inject unrelated conversation.created from another device on the same account
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'event',
          kind: 'event',
          hubId: HUB_ID,
          conversationId: 'conv_other_device_group',
          opaqueCursor: 'cur-created-1',
          event: {
            eventId: 'ev-conv-created-1',
            conversationId: 'conv_other_device_group',
            visibleSeq: 1,
            type: 'conversation.created',
            actorId: 'u-owner',
            occurredAtMs: Date.now(),
            payload: {
              kind: 'group',
              title: 'Other Device Group'
            }
          }
        })
      })

      expect(
        useHubConnectionStore
          .getState()
          .scopedData[SCOPE_A]?.previews.some((p) => p.conversationId === 'conv_other_device_group')
      ).toBe(true)

      releaseContextB()
      const resB = await loadB
      await new Promise((r) => setTimeout(r, 40))

      expect(resB.ok).toBe(true)
      expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_DM_B)
      expect(relayUrls.filter((u) => u.includes(`/${CONV_DM_B}/relay-jobs`))).toHaveLength(1)
      expect(
        useHubConnectionStore.getState().scopedData[SCOPE_A]?.directDmRelayJobsByConversationId?.[
          CONV_DM_B
        ]?.[0]?.state
      ).toBe('completed')
      expect(useHubConnectionStore.getState().notice).toBeNull()
    } finally {
      useHubConnectionStore.getState().disconnectActive()
      vi.unstubAllGlobals()
    }
  })

  it('R1-P1-2: clicking B then C rapidly in LunaChatPane preserves return stack [A] in both resolution orders, returns to A on click, and rolls back cleanly on real failure', async () => {
    for (const order of ['c_first', 'b_first'] as const) {
      const staleJobB = makeStaleRunningJob(CONV_DM_B, `grj_rapid_b_${order}`)
      const staleJobC = makeStaleRunningJob(CONV_DM_C, `grj_rapid_c_${order}`)
      const completedJobC = { ...staleJobC, state: 'completed' as const, updatedAtMs: Date.now() }
      const targetMsgB = makeMsg({
        id: 'm_rapid_b',
        conversationId: CONV_DM_B,
        seq: 1,
        kind: 'human',
        text: 'Rapid target B',
        createdAtMs: staleJobB.createdAtMs
      })
      const targetMsgC = makeMsg({
        id: 'm_rapid_c',
        conversationId: CONV_DM_C,
        seq: 1,
        kind: 'human',
        text: 'Rapid target C',
        createdAtMs: staleJobC.createdAtMs
      })

      const refB: HubMessageReference = {
        sourceHubId: HUB_ID,
        sourceConversationId: CONV_DM_B,
        sourceMessageId: 'm_rapid_b'
      }
      const refC: HubMessageReference = {
        sourceHubId: HUB_ID,
        sourceConversationId: CONV_DM_C,
        sourceMessageId: 'm_rapid_c'
      }
      const msgInA = makeMsg({
        id: 'm_a_two_refs',
        conversationId: CONV_DM_A,
        seq: 2,
        kind: 'human',
        text: 'Compare B and C',
        createdAtMs: Date.now() - 10_000,
        references: [refB, refC]
      })

      seedMultiConvState({
        activeConversationId: CONV_DM_A,
        relayJobsByConv: {
          [CONV_DM_B]: [staleJobB],
          [CONV_DM_C]: [staleJobC]
        },
        messagesByConv: { [CONV_DM_A]: [msgInA] },
        resolvedRefs: {
          [`${HUB_ID}::${CONV_DM_B}::m_rapid_b::`]: {
            ref: refB,
            status: 'resolved',
            reasonCode: 'OK',
            preview: {
              hubId: HUB_ID,
              conversationId: CONV_DM_B,
              conversationTitle: 'Synth DM B',
              conversationKind: 'dm',
              messageId: 'm_rapid_b',
              seq: 1,
              authorId: 'u-owner',
              authorKind: 'human',
              authorDisplayName: 'Owner',
              createdAtMs: targetMsgB.createdAtMs,
              textPreview: targetMsgB.text,
              hasMoreText: false,
              permalink: `https://hub.r999.invalid/c/${CONV_DM_B}/m/m_rapid_b`,
              attachments: []
            }
          },
          [`${HUB_ID}::${CONV_DM_C}::m_rapid_c::`]: {
            ref: refC,
            status: 'resolved',
            reasonCode: 'OK',
            preview: {
              hubId: HUB_ID,
              conversationId: CONV_DM_C,
              conversationTitle: 'Synth DM C',
              conversationKind: 'dm',
              messageId: 'm_rapid_c',
              seq: 1,
              authorId: 'u-owner',
              authorKind: 'human',
              authorDisplayName: 'Owner',
              createdAtMs: targetMsgC.createdAtMs,
              textPreview: targetMsgC.text,
              hasMoreText: false,
              permalink: `https://hub.r999.invalid/c/${CONV_DM_C}/m/m_rapid_c`,
              attachments: []
            }
          }
        }
      })

      let releaseB!: () => void
      let releaseC!: () => void
      const gateB = new Promise<void>((r) => {
        releaseB = r
      })
      const gateC = new Promise<void>((r) => {
        releaseC = r
      })
      const relayUrls: string[] = []

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/relay-jobs')) {
          relayUrls.push(url)
          if (url.includes(`/${CONV_DM_C}/relay-jobs`)) {
            return Response.json({ ok: true, jobs: [completedJobC] })
          }
          return Response.json({ ok: true, jobs: [{ ...staleJobB, state: 'completed' }] })
        }
        if (url.includes(`/conversations/${CONV_DM_B}/messages/m_rapid_b/context`)) {
          await gateB
          return Response.json({
            ok: true,
            hubId: HUB_ID,
            conversationId: CONV_DM_B,
            conversationTitle: 'Synth DM B',
            conversationKind: 'dm',
            targetMessageId: 'm_rapid_b',
            targetSeq: 1,
            targetDeleted: false,
            messages: [targetMsgB],
            window: { firstSeq: 1, lastSeq: 1, latestVisibleSeq: 10, hasBefore: false, hasAfter: true }
          })
        }
        if (url.includes(`/conversations/${CONV_DM_C}/messages/m_rapid_c/context`)) {
          await gateC
          return Response.json({
            ok: true,
            hubId: HUB_ID,
            conversationId: CONV_DM_C,
            conversationTitle: 'Synth DM C',
            conversationKind: 'dm',
            targetMessageId: 'm_rapid_c',
            targetSeq: 1,
            targetDeleted: false,
            messages: [targetMsgC],
            window: { firstSeq: 1, lastSeq: 1, latestVisibleSeq: 10, hasBefore: false, hasAfter: true }
          })
        }
        if (url.includes(`/conversations/${CONV_DM_A}/snapshot`)) {
          return Response.json({
            ok: true,
            conversation: useHubConnectionStore.getState().scopedData[SCOPE_A]!.conversationsById[CONV_DM_A],
            messages: [msgInA],
            resumeCursor: 'cur_a_return'
          })
        }
        return Response.json({ ok: true })
      })

      const mounted = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
      const timeline = findByTestId(mounted.container, 'chat-message-timeline') as unknown as {
        scrollTop: number
        scrollHeight: number
        clientHeight: number
      }
      timeline.scrollHeight = 400
      timeline.clientHeight = 400
      timeline.scrollTop = 120
      const cardB = findByTestId(mounted.container, 'cross-ref-card-m_rapid_b')!
      const cardC = findByTestId(mounted.container, 'cross-ref-card-m_rapid_c')!
      expect(cardB).toBeTruthy()
      expect(cardC).toBeTruthy()

      act(() => {
        clickNode(cardB)
        clickNode(cardC)
      })
      await vi.waitFor(() =>
        expect(
          vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes('/messages/m_rapid_b/context')) &&
            vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes('/messages/m_rapid_c/context'))
        ).toBe(true)
      )

      if (order === 'c_first') {
        await act(async () => {
          releaseC()
          await new Promise((r) => setTimeout(r, 30))
        })
        await act(async () => {
          releaseB()
          await new Promise((r) => setTimeout(r, 30))
        })
      } else {
        await act(async () => {
          releaseB()
          await new Promise((r) => setTimeout(r, 30))
        })
        await act(async () => {
          releaseC()
          await new Promise((r) => setTimeout(r, 30))
        })
      }

      expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_DM_C)
      expect(relayUrls).toHaveLength(1)
      expect(relayUrls[0]).toContain(`/${CONV_DM_C}/relay-jobs`)
      expect(
        useHubConnectionStore.getState().navigationReturnStack.map((e) => e.conversationId)
      ).toEqual([CONV_DM_A])
      expect(useHubConnectionStore.getState().notice).toBeNull()

      // Clicking the real Return button returns to A and clears the stack
      const returnBtn = findByTestId(mounted.container, 'return-origin-scroll-btn')
      expect(returnBtn).toBeTruthy()
      await act(async () => {
        clickNode(returnBtn!)
        await new Promise((r) => setTimeout(r, 30))
      })
      expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_DM_A)
      expect(useHubConnectionStore.getState().navigationReturnStack).toHaveLength(0)

      act(() => mounted.root.unmount())
      if (mounted.container.parentNode) mounted.container.parentNode.removeChild(mounted.container)
      roots.pop()
      vi.restoreAllMocks()
    }

    // Real load failure must NOT leak a return entry (nor pop an existing one) and MUST still show a warning
    const refFail: HubMessageReference = {
      sourceHubId: HUB_ID,
      sourceConversationId: CONV_DM_B,
      sourceMessageId: 'm_fail_404'
    }
    const msgInA = makeMsg({
      id: 'm_a_fail_ref',
      conversationId: CONV_DM_A,
      seq: 2,
      kind: 'human',
      text: 'Broken link to B',
      createdAtMs: Date.now() - 10_000,
      references: [refFail]
    })
    seedMultiConvState({
      activeConversationId: CONV_DM_A,
      messagesByConv: { [CONV_DM_A]: [msgInA] },
      resolvedRefs: {
        [`${HUB_ID}::${CONV_DM_B}::m_fail_404::`]: {
          ref: refFail,
          status: 'resolved',
          reasonCode: 'OK',
          preview: {
            hubId: HUB_ID,
            conversationId: CONV_DM_B,
            conversationTitle: 'Synth DM B',
            conversationKind: 'dm',
            messageId: 'm_fail_404',
            seq: 1,
            authorId: 'u-owner',
            authorKind: 'human',
            authorDisplayName: 'Owner',
            createdAtMs: Date.now() - 20_000,
            textPreview: 'Unavailable message',
            hasMoreText: false,
            permalink: `https://hub.r999.invalid/c/${CONV_DM_B}/m/m_fail_404`,
            attachments: []
          }
        }
      }
    })
    useHubConnectionStore.getState().pushNavigationReturn({
      hubId: HUB_ID,
      profileId: 'prof-r999',
      conversationId: CONV_DM_C,
      conversationTitle: 'Synth DM C',
      scrollTop: 120
    })

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes(`/conversations/${CONV_DM_B}/messages/m_fail_404/context`)) {
        return new Response(
          JSON.stringify({ ok: false, code: 'MESSAGE_UNAVAILABLE', error: 'Not found' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return Response.json({ ok: true })
    })

    const mountedFail = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const failCard = findByTestId(mountedFail.container, 'cross-ref-card-m_fail_404')!
    await act(async () => {
      clickNode(failCard)
      await new Promise((r) => setTimeout(r, 30))
    })

    expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_DM_A)
    expect(
      useHubConnectionStore.getState().navigationReturnStack.map((e) => e.conversationId)
    ).toEqual([CONV_DM_C])
    expect(useHubConnectionStore.getState().notice?.kind).toBe('warning')
  })

  it('R1-P2: switching manually to Group G while B is loading stays silent with 0 reconciliations, while real failure still shows warning', async () => {
    const staleJobB = makeStaleRunningJob(CONV_DM_B, 'grj_silent_switch_b')
    const targetMsgB = makeMsg({
      id: 'm_silent_b',
      conversationId: CONV_DM_B,
      seq: 1,
      kind: 'human',
      text: 'Silent cancel target B',
      createdAtMs: staleJobB.createdAtMs
    })
    const refB: HubMessageReference = {
      sourceHubId: HUB_ID,
      sourceConversationId: CONV_DM_B,
      sourceMessageId: 'm_silent_b'
    }
    const msgInA = makeMsg({
      id: 'm_a_silent_ref',
      conversationId: CONV_DM_A,
      seq: 2,
      kind: 'human',
      text: 'Link to B before switching to G',
      createdAtMs: Date.now() - 10_000,
      references: [refB]
    })

    seedMultiConvState({
      activeConversationId: CONV_DM_A,
      relayJobsByConv: { [CONV_DM_B]: [staleJobB] },
      messagesByConv: { [CONV_DM_A]: [msgInA] },
      resolvedRefs: {
        [`${HUB_ID}::${CONV_DM_B}::m_silent_b::`]: {
          ref: refB,
          status: 'resolved',
          reasonCode: 'OK',
          preview: {
            hubId: HUB_ID,
            conversationId: CONV_DM_B,
            conversationTitle: 'Synth DM B',
            conversationKind: 'dm',
            messageId: 'm_silent_b',
            seq: 1,
            authorId: 'u-owner',
            authorKind: 'human',
            authorDisplayName: 'Owner',
            createdAtMs: targetMsgB.createdAtMs,
            textPreview: targetMsgB.text,
            hasMoreText: false,
            permalink: `https://hub.r999.invalid/c/${CONV_DM_B}/m/m_silent_b`,
            attachments: []
          }
        }
      }
    })

    let releaseContextB!: () => void
    const contextBGate = new Promise<void>((r) => {
      releaseContextB = r
    })
    const relayUrls: string[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/relay-jobs')) {
        relayUrls.push(url)
        return Response.json({ ok: true, jobs: [] })
      }
      if (url.includes(`/conversations/${CONV_DM_B}/messages/m_silent_b/context`)) {
        await contextBGate
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_DM_B,
          conversationTitle: 'Synth DM B',
          conversationKind: 'dm',
          targetMessageId: 'm_silent_b',
          targetSeq: 1,
          targetDeleted: false,
          messages: [targetMsgB],
          window: { firstSeq: 1, lastSeq: 1, latestVisibleSeq: 10, hasBefore: false, hasAfter: true }
        })
      }
      if (url.includes(`/conversations/${CONV_GROUP_G}/snapshot`)) {
        return Response.json({
          ok: true,
          conversation: useHubConnectionStore.getState().scopedData[SCOPE_A]!.conversationsById[CONV_GROUP_G],
          messages: [],
          resumeCursor: 'cur_g_silent'
        })
      }
      return Response.json({ ok: true })
    })

    const mounted = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const cardB = findByTestId(mounted.container, 'cross-ref-card-m_silent_b')!
    act(() => {
      clickNode(cardB)
    })
    await vi.waitFor(() =>
      expect(
        vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes('/messages/m_silent_b/context'))
      ).toBe(true)
    )

    // User manually switches to Group G
    await act(async () => {
      await useHubConnectionStore.getState().selectConversation(CONV_GROUP_G)
    })
    await act(async () => {
      releaseContextB()
      await new Promise((r) => setTimeout(r, 30))
    })

    expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_GROUP_G)
    expect(relayUrls).toEqual([])
    expect(useHubConnectionStore.getState().navigationReturnStack).toHaveLength(0)
    expect(useHubConnectionStore.getState().notice).toBeNull()

    // Also verify pendingPermalinkJump path stays silent when superseded and warns on real failure
    let releasePending!: () => void
    const pendingGate = new Promise<void>((r) => {
      releasePending = r
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes(`/conversations/${CONV_DM_B}/messages/m_pending_superseded/context`)) {
        await pendingGate
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_DM_B,
          conversationTitle: 'Synth DM B',
          conversationKind: 'dm',
          targetMessageId: 'm_pending_superseded',
          targetSeq: 1,
          targetDeleted: false,
          messages: [targetMsgB],
          window: { firstSeq: 1, lastSeq: 1, latestVisibleSeq: 10, hasBefore: false, hasAfter: true }
        })
      }
      if (url.includes(`/conversations/${CONV_DM_B}/messages/m_pending_404/context`)) {
        return new Response(
          JSON.stringify({ ok: false, code: 'MESSAGE_UNAVAILABLE', error: 'Not found' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.includes(`/conversations/${CONV_GROUP_G}/snapshot`)) {
        return Response.json({
          ok: true,
          conversation: useHubConnectionStore.getState().scopedData[SCOPE_A]!.conversationsById[CONV_GROUP_G],
          messages: [],
          resumeCursor: 'cur_g_silent_2'
        })
      }
      return Response.json({ ok: true })
    })

    act(() => {
      useHubConnectionStore.getState().setPendingPermalinkJump({
        hubId: HUB_ID,
        conversationId: CONV_DM_B,
        messageId: 'm_pending_superseded',
        origin: 'https://hub.r999.invalid'
      })
    })
    await vi.waitFor(() =>
      expect(
        vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes('/messages/m_pending_superseded/context'))
      ).toBe(true)
    )
    await act(async () => {
      await useHubConnectionStore.getState().selectConversation(CONV_GROUP_G)
      releasePending()
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(useHubConnectionStore.getState().notice).toBeNull()

    await act(async () => {
      useHubConnectionStore.getState().setPendingPermalinkJump({
        hubId: HUB_ID,
        conversationId: CONV_DM_B,
        messageId: 'm_pending_404',
        origin: 'https://hub.r999.invalid'
      })
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(useHubConnectionStore.getState().notice?.kind).toBe('warning')
  })

  it('R1-ColdStart: when initial activeConversationId is null and directory sync auto-selects A first, in-flight message link still lands on B and reconciles B once', async () => {
    const staleJobA = makeStaleRunningJob(CONV_DM_A, 'grj_cold_a')
    const staleJobB = makeStaleRunningJob(CONV_DM_B, 'grj_cold_b')
    const completedJobA = { ...staleJobA, state: 'completed' as const, updatedAtMs: Date.now() }
    const completedJobB = { ...staleJobB, state: 'completed' as const, updatedAtMs: Date.now() }
    const targetMsgB = makeMsg({
      id: 'm_cold_b',
      conversationId: CONV_DM_B,
      seq: 1,
      kind: 'human',
      text: 'Cold start target B',
      createdAtMs: staleJobB.createdAtMs
    })

    seedMultiConvState({
      activeConversationId: null,
      relayJobsByConv: {
        [CONV_DM_A]: [staleJobA],
        [CONV_DM_B]: [staleJobB]
      }
    })

    let releaseContextB!: () => void
    const contextBGate = new Promise<void>((r) => {
      releaseContextB = r
    })
    const relayUrls: string[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/relay-jobs')) {
        relayUrls.push(url)
        if (url.includes(`/${CONV_DM_A}/relay-jobs`)) {
          return Response.json({ ok: true, jobs: [completedJobA] })
        }
        if (url.includes(`/${CONV_DM_B}/relay-jobs`)) {
          return Response.json({ ok: true, jobs: [completedJobB] })
        }
        return Response.json({ ok: true, jobs: [] })
      }
      if (url.includes(`/conversations/${CONV_DM_B}/messages/m_cold_b/context`)) {
        await contextBGate
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_DM_B,
          conversationTitle: 'Synth DM B',
          conversationKind: 'dm',
          targetMessageId: 'm_cold_b',
          targetSeq: 1,
          targetDeleted: false,
          messages: [targetMsgB],
          window: { firstSeq: 1, lastSeq: 1, latestVisibleSeq: 10, hasBefore: false, hasAfter: true }
        })
      }
      if (url.includes('/conversations/previews')) {
        return Response.json({
          ok: true,
          previews: useHubConnectionStore.getState().scopedData[SCOPE_A]!.previews
        })
      }
      if (url.includes('/snapshot')) {
        return Response.json({
          ok: true,
          conversation: useHubConnectionStore.getState().scopedData[SCOPE_A]!.conversationsById[CONV_DM_A],
          messages: [],
          resumeCursor: 'cur_cold_a'
        })
      }
      if (url.includes('/directory/bots/availability')) {
        return Response.json({ ok: true, bots: [{ bot: makeGrokDirBot() }] })
      }
      return Response.json({
        ok: true,
        nodes: [makeOnlineNode()],
        items: [],
        devices: [],
        templates: [],
        workspaces: [],
        contacts: [],
        delegations: [],
        connectors: [],
        runs: [],
        threads: []
      })
    })

    const loadB = useHubConnectionStore.getState().loadMessageContext(CONV_DM_B, 'm_cold_b')
    await vi.waitFor(() =>
      expect(
        vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes('/messages/m_cold_b/context'))
      ).toBe(true)
    )

    // Directory sync finishes first and auto-selects DM A
    await useHubConnectionStore.getState().syncActiveHub()
    expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_DM_A)

    releaseContextB()
    const resB = await loadB
    await new Promise((r) => setTimeout(r, 40))

    expect(resB.ok).toBe(true)
    expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_DM_B)
    expect(relayUrls.filter((u) => u.includes(`/${CONV_DM_A}/relay-jobs`))).toHaveLength(1)
    expect(relayUrls.filter((u) => u.includes(`/${CONV_DM_B}/relay-jobs`))).toHaveLength(1)
    expect(
      useHubConnectionStore.getState().scopedData[SCOPE_A]?.directDmRelayJobsByConversationId?.[
        CONV_DM_B
      ]?.[0]?.state
    ).toBe('completed')
    expect(useHubConnectionStore.getState().notice).toBeNull()
  })

  it('R2-P2-1: clicking a loaded in-conversation reference in A while cross-DM jump B is in flight cancels B with 0 reconciliations', async () => {
    const staleJobB = makeStaleRunningJob(CONV_DM_B, 'grj_local_override_b')
    const targetMsgB = makeMsg({
      id: 'm_local_override_b',
      conversationId: CONV_DM_B,
      seq: 1,
      kind: 'human',
      text: 'Stale target B',
      createdAtMs: staleJobB.createdAtMs
    })
    const localMsgA1 = makeMsg({
      id: 'm_local_a_1',
      conversationId: CONV_DM_A,
      seq: 1,
      kind: 'human',
      text: 'Loaded original message in A',
      createdAtMs: Date.now() - 20_000
    })
    const refToB: HubMessageReference = {
      sourceHubId: HUB_ID,
      sourceConversationId: CONV_DM_B,
      sourceMessageId: 'm_local_override_b'
    }
    const refToLocalA: HubMessageReference = {
      sourceHubId: HUB_ID,
      sourceConversationId: CONV_DM_A,
      sourceMessageId: 'm_local_a_1'
    }
    const msgA2 = makeMsg({
      id: 'm_local_a_2',
      conversationId: CONV_DM_A,
      seq: 2,
      kind: 'human',
      text: 'Links to B and local A',
      createdAtMs: Date.now() - 10_000,
      references: [refToB, refToLocalA]
    })

    seedMultiConvState({
      activeConversationId: CONV_DM_A,
      relayJobsByConv: { [CONV_DM_B]: [staleJobB] },
      messagesByConv: { [CONV_DM_A]: [localMsgA1, msgA2] },
      resolvedRefs: {
        [`${HUB_ID}::${CONV_DM_B}::m_local_override_b::`]: {
          ref: refToB,
          status: 'resolved',
          reasonCode: 'OK',
          preview: {
            hubId: HUB_ID,
            conversationId: CONV_DM_B,
            conversationTitle: 'Synth DM B',
            conversationKind: 'dm',
            messageId: 'm_local_override_b',
            seq: 1,
            authorId: 'u-owner',
            authorKind: 'human',
            authorDisplayName: 'Owner',
            createdAtMs: targetMsgB.createdAtMs,
            textPreview: targetMsgB.text,
            hasMoreText: false,
            permalink: `https://hub.r999.invalid/c/${CONV_DM_B}/m/m_local_override_b`,
            attachments: []
          }
        },
        [`${HUB_ID}::${CONV_DM_A}::m_local_a_1::`]: {
          ref: refToLocalA,
          status: 'resolved',
          reasonCode: 'OK',
          preview: {
            hubId: HUB_ID,
            conversationId: CONV_DM_A,
            conversationTitle: 'Synth DM A',
            conversationKind: 'dm',
            messageId: 'm_local_a_1',
            seq: 1,
            authorId: 'u-owner',
            authorKind: 'human',
            authorDisplayName: 'Owner',
            createdAtMs: localMsgA1.createdAtMs,
            textPreview: localMsgA1.text,
            hasMoreText: false,
            permalink: `https://hub.r999.invalid/c/${CONV_DM_A}/m/m_local_a_1`,
            attachments: []
          }
        }
      }
    })

    let releaseContextB!: () => void
    const contextBGate = new Promise<void>((r) => {
      releaseContextB = r
    })
    const relayUrls: string[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/relay-jobs')) {
        relayUrls.push(url)
        return Response.json({ ok: true, jobs: [] })
      }
      if (url.includes(`/conversations/${CONV_DM_B}/messages/m_local_override_b/context`)) {
        await contextBGate
        return Response.json({
          ok: true,
          hubId: HUB_ID,
          conversationId: CONV_DM_B,
          conversationTitle: 'Synth DM B',
          conversationKind: 'dm',
          targetMessageId: 'm_local_override_b',
          targetSeq: 1,
          targetDeleted: false,
          messages: [targetMsgB],
          window: { firstSeq: 1, lastSeq: 1, latestVisibleSeq: 10, hasBefore: false, hasAfter: true }
        })
      }
      return Response.json({ ok: true })
    })

    const mounted = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const cardB = findByTestId(mounted.container, 'cross-ref-card-m_local_override_b')!
    const cardLocalA = findByTestId(mounted.container, 'cross-ref-card-m_local_a_1')!
    expect(cardB).toBeTruthy()
    expect(cardLocalA).toBeTruthy()

    // 1. Click cross-DM jump to B (held in flight)
    act(() => {
      clickNode(cardB)
    })
    await vi.waitFor(() =>
      expect(
        vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes('/messages/m_local_override_b/context'))
      ).toBe(true)
    )

    // 2. Click already-loaded message reference inside A (local fast path)
    act(() => {
      clickNode(cardLocalA)
    })

    // 3. Release stale B response -> must NOT pull user away from A, 0 reconciliations, no warning
    await act(async () => {
      releaseContextB()
      await new Promise((r) => setTimeout(r, 30))
    })

    expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_DM_A)
    expect(relayUrls).toEqual([])
    expect(useHubConnectionStore.getState().notice).toBeNull()
  })

  it('R2-P2-2: late 404 from a superseded loadMessageContext stays silent after switching away, while an active 404 still shows warning', async () => {
    const refToB: HubMessageReference = {
      sourceHubId: HUB_ID,
      sourceConversationId: CONV_DM_B,
      sourceMessageId: 'm_late_404'
    }
    const msgA = makeMsg({
      id: 'm_a_late_404',
      conversationId: CONV_DM_A,
      seq: 1,
      kind: 'human',
      text: 'Link that will 404 late',
      createdAtMs: Date.now() - 10_000,
      references: [refToB]
    })

    seedMultiConvState({
      activeConversationId: CONV_DM_A,
      messagesByConv: { [CONV_DM_A]: [msgA] },
      resolvedRefs: {
        [`${HUB_ID}::${CONV_DM_B}::m_late_404::`]: {
          ref: refToB,
          status: 'resolved',
          reasonCode: 'OK',
          preview: {
            hubId: HUB_ID,
            conversationId: CONV_DM_B,
            conversationTitle: 'Synth DM B',
            conversationKind: 'dm',
            messageId: 'm_late_404',
            seq: 1,
            authorId: 'u-owner',
            authorKind: 'human',
            authorDisplayName: 'Owner',
            createdAtMs: Date.now() - 20_000,
            textPreview: 'Will 404',
            hasMoreText: false,
            permalink: `https://hub.r999.invalid/c/${CONV_DM_B}/m/m_late_404`,
            attachments: []
          }
        }
      }
    })

    let releaseLate404!: () => void
    const late404Gate = new Promise<void>((r) => {
      releaseLate404 = r
    })

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes(`/conversations/${CONV_DM_B}/messages/m_late_404/context`)) {
        await late404Gate
        return new Response(
          JSON.stringify({ ok: false, code: 'MESSAGE_UNAVAILABLE', error: 'Not found' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.includes(`/conversations/${CONV_DM_B}/messages/m_active_404/context`)) {
        return new Response(
          JSON.stringify({ ok: false, code: 'MESSAGE_UNAVAILABLE', error: 'Not found' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.includes(`/conversations/${CONV_GROUP_G}/snapshot`)) {
        return Response.json({
          ok: true,
          conversation: useHubConnectionStore.getState().scopedData[SCOPE_A]!.conversationsById[CONV_GROUP_G],
          messages: [],
          resumeCursor: 'cur_g_late404'
        })
      }
      return Response.json({ ok: true })
    })

    const mounted = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const cardB = findByTestId(mounted.container, 'cross-ref-card-m_late_404')!
    act(() => {
      clickNode(cardB)
    })
    await vi.waitFor(() =>
      expect(
        vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes('/messages/m_late_404/context'))
      ).toBe(true)
    )

    // User switches to Group G before the 404 arrives
    await act(async () => {
      await useHubConnectionStore.getState().selectConversation(CONV_GROUP_G)
    })
    await act(async () => {
      releaseLate404()
      await new Promise((r) => setTimeout(r, 30))
    })

    expect(useHubConnectionStore.getState().scopedData[SCOPE_A]?.activeConversationId).toBe(CONV_GROUP_G)
    expect(useHubConnectionStore.getState().notice).toBeNull()

    // Now an active (non-superseded) 404 MUST still show the warning notice
    await act(async () => {
      useHubConnectionStore.getState().setPendingPermalinkJump({
        hubId: HUB_ID,
        conversationId: CONV_DM_B,
        messageId: 'm_active_404',
        origin: 'https://hub.r999.invalid'
      })
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(useHubConnectionStore.getState().notice?.kind).toBe('warning')
    expect(useHubConnectionStore.getState().notice?.text).toContain('消息不可用或无访问权限')
  })
})
