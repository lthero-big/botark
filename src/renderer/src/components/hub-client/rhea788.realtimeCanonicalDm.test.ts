import { testDoc, clickNode, findByTestId, findAll } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LunaChatPane, clearLunaChatDraftsForTests } from '@/components/hub-client/LunaChatPane'
import { BotList, clearHubConversationPrefsForTests } from '@/components/sidebar/BotList'
import { buildLocalRouteMapping, resolveCanonicalDmNavigationOutcome, resolveCanonicalLocalDmTarget, summarizeHubBotAvailability } from '@/lib/botRouteMapping'
import { makeAccountSyncScopeKey, useAccountSyncSettingsStore } from '@/services/accountSyncSettings'
import { connectHubWebSocket } from '@/services/hubClient'
import { useBotStore } from '@/store/botStore'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  mergeSnapshotMessages,
  useHubConnectionStore
} from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import type { Bot, BotAccount } from '@/types'
import type { HubBotDirectoryItem, HubExecutionNodeStatus } from '@shared/hub/types'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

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

function makeLocalBots() {
  const accounts: Record<string, BotAccount> = {
    'acc-grok': { id: 'acc-grok', platformId: 'grok', displayName: 'Grok Work', handle: 'work', status: 'online' },
    'acc-muse': { id: 'acc-muse', platformId: 'meta-muse', displayName: 'Muse Studio', handle: 'studio', status: 'online' },
    'acc-gem': { id: 'acc-gem', platformId: 'gemini-web', displayName: 'Gemini Web', handle: 'gem', status: 'online' },
    'acc-dot': { id: 'acc-dot', platformId: 'dot', displayName: 'Dot Calpico', handle: 'dot', status: 'online' }
  }
  const bots: Bot[] = [
    {
      id: 'local-grok',
      name: 'Grok',
      emoji: '',
      description: '',
      platformId: 'grok',
      groupId: 'g-work',
      accountIds: ['acc-grok'],
      activeAccountId: 'acc-grok',
      pinned: true,
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    },
    {
      id: 'local-muse',
      name: 'Meta Muse',
      emoji: '',
      description: '',
      platformId: 'meta-muse',
      groupId: 'g-work',
      accountIds: ['acc-muse'],
      activeAccountId: 'acc-muse',
      memory: [],
      notes: '',
      createdAt: 2,
      unread: 0
    },
    {
      id: 'local-gem',
      name: 'Gemini Web',
      emoji: '',
      description: '',
      platformId: 'gemini-web',
      groupId: 'g-work',
      accountIds: ['acc-gem'],
      activeAccountId: 'acc-gem',
      memory: [],
      notes: '',
      createdAt: 3,
      unread: 0
    },
    {
      id: 'local-dot',
      name: 'Dot1',
      emoji: '',
      description: '',
      platformId: 'dot',
      groupId: 'g-work',
      accountIds: ['acc-dot'],
      activeAccountId: 'acc-dot',
      memory: [],
      notes: '',
      createdAt: 4,
      unread: 0
    }
  ]
  return { bots, accounts }
}

beforeEach(() => {
  clearLunaChatDraftsForTests()
  clearHubConversationPrefsForTests()
  useAccountSyncSettingsStore.setState({ byScope: {} })
  useUnifiedSurfaceStore.setState({ activeSurface: 'bot', sidebarQuery: '' })
})

afterEach(() => {
  while (roots.length > 0) {
    const item = roots.pop()!
    act(() => item.root.unmount())
    if (item.container.parentNode) item.container.parentNode.removeChild(item.container)
  }
  vi.restoreAllMocks()
})

describe('RHEA-788 canonical DM single routing & Mac↔Web no-refresh live sync', () => {
  it('seamlessly upgrades legacy synced accounts without enabling legacy history migration or overriding explicit opt-out', () => {
    const store = useAccountSyncSettingsStore.getState()

    // 1. Fresh account with 0 synced bots stays strictly false for both switches
    expect(store.migrateSyncedAccountDefault('hub-r788', 'acct-fresh', false)).toBe(false)
    expect(useAccountSyncSettingsStore.getState().getPreference('hub-r788', 'acct-fresh')).toMatchObject({
      crossDeviceSyncEnabled: false,
      legacyHistoryMigrationEnabled: false
    })

    // 2. Legacy synced account upgrades crossDeviceSyncEnabled -> true while legacyHistoryMigrationEnabled remains strictly false
    expect(store.migrateSyncedAccountDefault('hub-r788', 'acct-legacy', true)).toBe(true)
    expect(useAccountSyncSettingsStore.getState().getPreference('hub-r788', 'acct-legacy')).toMatchObject({
      crossDeviceSyncEnabled: true,
      legacyHistoryMigrationEnabled: false
    })

    // 3. Legacy explicit opt-out (pre-PR #101 format: crossDeviceSyncEnabled=false + enabledAtMs set, NO userConfigured)
    //    MUST be preserved and NEVER flipped back to true on upgrade!
    const legacyOptOutKey = makeAccountSyncScopeKey('hub-r788', 'acct-legacy-optout')
    useAccountSyncSettingsStore.setState((s) => ({
      byScope: {
        ...s.byScope,
        [legacyOptOutKey]: {
          crossDeviceSyncEnabled: false,
          legacyHistoryMigrationEnabled: false,
          enabledAtMs: 1700000000000
        }
      }
    }))
    expect(store.migrateSyncedAccountDefault('hub-r788', 'acct-legacy-optout', true)).toBe(false)
    expect(useAccountSyncSettingsStore.getState().getPreference('hub-r788', 'acct-legacy-optout')).toMatchObject({
      crossDeviceSyncEnabled: false,
      legacyHistoryMigrationEnabled: false,
      enabledAtMs: 1700000000000
    })

    // 4. Explicit user opt-out via setter is honored and never reverted by later migration passes
    store.setCrossDeviceSyncEnabled('hub-r788', 'acct-legacy', false)
    expect(store.migrateSyncedAccountDefault('hub-r788', 'acct-legacy', true)).toBe(false)
    expect(useAccountSyncSettingsStore.getState().getPreference('hub-r788', 'acct-legacy')).toMatchObject({
      crossDeviceSyncEnabled: false,
      legacyHistoryMigrationEnabled: false,
      userConfigured: true
    })
  })

  it('routes Mac clicks (expanded, pinned, collapsed) on synced Grok/Muse/Gemini Web to canonical DM, deduplicates sidebar, and keeps Dot Calpico local-only', async () => {
    const hubId = 'hub-r788-routing'
    const accountId = 'acct-owner'
    const deviceId = 'dev-mac-1'
    const now = Date.now()
    const { bots, accounts } = makeLocalBots()
    const mapping = await buildLocalRouteMapping(hubId, accountId, deviceId, bots, accounts)

    const hubBots: HubBotDirectoryItem[] = bots.map((b) => {
      const routeKey = mapping.localBotIdToRouteKey.get(b.id)!
      const [, , , botId] = routeKey.split('::')
      const supportsDm = b.platformId !== 'dot'
      return {
        route: { hubId, providerId: b.platformId, accountId, botId: botId! },
        routeKey,
        tenantId: 't-r788',
        displayName: b.name,
        accountAlias: 'Owner',
        providerId: b.platformId,
        collaborationMode: 'isolated_account',
        locality: 'desktop_local_node',
        executionNodeId: mapping.nodeId,
        onlineStatus: 'online',
        connectorState: 'ready',
        visibilityScope: 'owner_only',
        ...(b.platformId === 'grok'
          ? { mainSessionDirectDmAuthorized: true, mainSessionAuthVersion: 1 }
          : {}),
        executionCapability: b.platformId === 'gemini-web' ? 'remote_isolated_relay' : 'catalog_only_manual_bridge',
        directDmCapability: supportsDm ? 'remote_isolated_relay' : 'catalog_only_manual_bridge',
        capabilities: ['search'],
        acceptsDelegation: b.platformId === 'gemini-web',
        enabled: true,
        disambiguationLabel: 'Owner'
      }
    })

    const node: HubExecutionNodeStatus = {
      hubId,
      tenantId: 't-r788',
      nodeId: mapping.nodeId,
      accountId,
      ownerId: 'u-owner',
      displayName: 'Synth Mac',
      platform: 'mac',
      status: 'online',
      lastHeartbeatAtMs: now - 1_000,
      catalogBotKeys: hubBots.map((b) => b.routeKey),
      directDmBotKeys: hubBots.filter((b) => b.providerId !== 'dot' && b.providerId !== 'grok').map((b) => b.routeKey),
      mainSessionDirectDmBotKeys: hubBots.filter((b) => b.providerId === 'grok').map((b) => b.routeKey),
      exposedBotKeys: hubBots.filter((b) => b.providerId === 'gemini-web').map((b) => b.routeKey)
    }

    // Pure routing helper guarantees canonical DM for grok/meta-muse/gemini-web and null for dot
    for (const b of bots) {
      const target = resolveCanonicalLocalDmTarget({
        mappedRouteKey: mapping.localBotIdToRouteKey.get(b.id),
        hubAccountId: accountId,
        hubBots,
        hubConnected: true
      })
      if (b.platformId === 'dot') {
        expect(target).toBeNull()
        const dotAvail = summarizeHubBotAvailability(
          hubBots.find((hb) => hb.providerId === 'dot')!,
          [node],
          true,
          'direct_dm',
          now
        )
        expect(dotAvail.shortReason).toBe('仅本机/官网')
      } else {
        expect(target?.routeKey).toBe(mapping.localBotIdToRouteKey.get(b.id))
      }
    }

    const grokHubBot = hubBots.find((b) => b.providerId === 'grok')!
    const museHubBot = hubBots.find((b) => b.providerId === 'meta-muse')!
    const canonicalGrokConvId = 'conv_canonical_grok'

    // Even if crossDeviceSyncEnabled is still false, synced supported local bots MUST route to canonical DM
    expect(useAccountSyncSettingsStore.getState().getPreference(hubId, accountId).crossDeviceSyncEnabled).toBe(false)

    const scopeKey = makeHubScopeKey(hubId, accountId)
    const openDirectDmSpy = vi.fn(async ({ targetRouteKey }: { targetRouteKey?: string }) => ({
      ok: true as const,
      conversationId: targetRouteKey === grokHubBot.routeKey ? canonicalGrokConvId : 'conv_canonical_other',
      created: false,
      activated: true
    }))

    useBotStore.setState({
      bots,
      accounts,
      groups: [{ id: 'g-work', name: 'Workspace' }],
      selectedBotId: 'local-dot',
      sidebarCollapsed: false,
      settingsOpen: false,
      canvasOpen: false,
      liveRunsOpen: false
    })

    useHubConnectionStore.setState({
      profiles: [
        {
          id: 'prof-r788',
          displayName: 'Synth Hub',
          endpointUrl: 'https://hub.synth.invalid',
          wsUrl: 'wss://hub.synth.invalid/api/hub/v1/ws',
          hubId,
          hubVersion: '0.1.0',
          protocolVersion: '1',
          minClientVersion: null,
          compatibility: null,
          latencyMs: 10,
          serverTimeMs: now,
          clockOffsetMs: 0,
          tlsEnabled: true,
          connectionState: 'connected',
          lastError: null,
          lastProbedAtMs: now,
          accounts: [
            {
              accountId,
              tenantId: 't-r788',
              ownerId: 'u-owner',
              deviceId,
              deviceName: 'Mac',
              deviceKeyFingerprint: 'fp-1',
              sessionId: 'sess-1',
              accessToken: 'tok',
              refreshToken: 'ref',
              accessExpiresAtMs: now + 3_600_000,
              refreshExpiresAtMs: now + 86_400_000,
              scopes: ['sync:write'],
              pairedAtMs: now
            }
          ]
        }
      ],
      activeProfileId: 'prof-r788',
      activeAccountId: accountId,
      wsStatus: 'connected',
      scopedData: {
        [scopeKey]: {
          ...createEmptyScopedHubData(hubId, accountId),
          bots: hubBots,
          nodes: [node],
          previews: [
            {
              conversationId: canonicalGrokConvId,
              kind: 'dm',
              surface: 'inbox',
              title: 'Grok',
              primaryBotRoute: grokHubBot.route,
              lastVisibleSeq: 1,
              unreadCount: 0,
              lastActivityAtMs: now,
              pinned: false
            }
          ]
        }
      },
      openDirectDm: openDirectDmSpy as unknown as ReturnType<typeof useHubConnectionStore.getState>['openDirectDm']
    })

    const { container } = mount(createElement(BotList, { kindFilter: 'all' }))
    // Wait for async buildLocalRouteMapping effect inside BotList
    await vi.waitFor(() => {
      // Canonical DM for local Grok is deduplicated out of "跨端会话" so Mac has ZERO duplicate old/new entries
      expect(findByTestId(container, 'sidebar-hub-conversations')).toBeUndefined()
    })

    // 1. Clicking pinned Grok tile routes directly to canonical Hub DM
    const findRowButtonByText = (label: string) =>
      findAll(container, (n) => n.tagName === 'BUTTON' && n.textContent.includes(label))[0]

    const grokBtn = findRowButtonByText('Grok')
    expect(grokBtn).toBeDefined()
    await act(async () => {
      clickNode(grokBtn!)
    })
    expect(openDirectDmSpy).toHaveBeenCalledWith(
      expect.objectContaining({ targetRouteKey: grokHubBot.routeKey })
    )
    // Default open MUST NOT pass `title` so Rust Hub keeps `title_customized = false` and follows Bot renames
    expect((openDirectDmSpy.mock.calls[0]?.[0] as { title?: string } | undefined)?.title).toBeUndefined()
    expect(useUnifiedSurfaceStore.getState().activeSurface).toBe('hub-conversation')

    // 2. Clicking expanded Meta Muse row routes directly to canonical Hub DM without custom title
    const museBtn = findRowButtonByText('Meta Muse')
    expect(museBtn).toBeDefined()
    await act(async () => {
      clickNode(museBtn!)
    })
    expect(openDirectDmSpy).toHaveBeenCalledWith(
      expect.objectContaining({ targetRouteKey: museHubBot.routeKey })
    )
    expect((openDirectDmSpy.mock.calls[1]?.[0] as { title?: string } | undefined)?.title).toBeUndefined()

    // 3. Clicking Dot1 (Calpico) stays honestly on local chat (never calls openDirectDm)
    const callCountBeforeDot = openDirectDmSpy.mock.calls.length
    const dotBtn = findRowButtonByText('Dot1')
    expect(dotBtn).toBeDefined()
    await act(async () => {
      clickNode(dotBtn!)
    })
    expect(openDirectDmSpy.mock.calls.length).toBe(callCountBeforeDot)
    expect(useBotStore.getState().selectedBotId).toBe('local-dot')

    // 4. Collapsed sidebar rail also routes Grok to canonical DM (no missing mappedRouteKey)
    act(() => {
      useBotStore.setState({ sidebarCollapsed: true })
    })
    const collapsedGrok = findAll(
      container,
      (n) => n.tagName === 'BUTTON' && (n.getAttribute('aria-label') ?? n.getAttribute('title') ?? '').includes('Grok')
    )[0]
    expect(collapsedGrok).toBeDefined()
    await act(async () => {
      clickNode(collapsedGrok!)
    })
    expect(openDirectDmSpy.mock.calls.length).toBe(callCountBeforeDot + 1)
    expect(openDirectDmSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ targetRouteKey: grokHubBot.routeKey })
    )
  })

  it('renders live Mac↔Web canonical DM messages & streaming preview without refresh, deduplicates snapshot races, and keeps legacyLocalMessages strictly local', async () => {
    const hubId = 'hub-r788-live'
    const accountId = 'acct-owner'
    const deviceId = 'dev-mac-live'
    const convId = 'conv_canonical_live_1'
    const now = Date.now()
    const { bots, accounts } = makeLocalBots()
    const mapping = await buildLocalRouteMapping(hubId, accountId, deviceId, bots, accounts)
    const grokRouteKey = mapping.localBotIdToRouteKey.get('local-grok')!
    const [, , , grokBotId] = grokRouteKey.split('::')
    const grokRoute = { hubId, providerId: 'grok' as const, accountId, botId: grokBotId! }
    const scopeKey = makeHubScopeKey(hubId, accountId)

    // Seed private local legacy history on Mac (MUST stay local-only, never uploaded/mutated)
    const privateLegacyMsg = {
      id: 'legacy-private-1',
      botId: 'local-grok',
      accountId: 'acc-grok',
      role: 'user' as const,
      text: 'ONLY-LOCAL-PRIVATE-LEGACY-MSG',
      createdAt: now - 120_000
    }
    useBotStore.setState({
      bots,
      accounts,
      messages: { 'local-grok': [privateLegacyMsg] }
    })

    useHubConnectionStore.setState({
      profiles: [
        {
          id: 'prof-live',
          displayName: 'Synth Hub',
          endpointUrl: 'https://hub.synth.invalid',
          wsUrl: 'wss://hub.synth.invalid/api/hub/v1/ws',
          hubId,
          hubVersion: '0.1.0',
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
              accountId,
              tenantId: 't-live',
              ownerId: 'u-owner',
              deviceId,
              deviceName: 'Web',
              deviceKeyFingerprint: 'fp-web',
              sessionId: 'sess-web',
              accessToken: 'tok',
              refreshToken: 'ref',
              accessExpiresAtMs: now + 3_600_000,
              refreshExpiresAtMs: now + 86_400_000,
              scopes: ['sync:write'],
              pairedAtMs: now
            }
          ]
        }
      ],
      activeProfileId: 'prof-live',
      activeAccountId: accountId,
      wsStatus: 'connected',
      scopedData: {
        [scopeKey]: {
          ...createEmptyScopedHubData(hubId, accountId),
          activeConversationId: convId,
          conversationsById: {
            [convId]: {
              tenantId: 't-live',
              accountId,
              conversationId: convId,
              kind: 'dm',
              title: 'Grok',
              primaryBotRoute: grokRoute,
              createdBy: 'u-owner',
              createdAtMs: now - 10_000,
              updatedAtMs: now,
              latestSeq: 1,
              participants: [
                { participantId: 'u-owner', kind: 'human', role: 'owner', displayName: 'Owner', joinedAtMs: now - 10_000 },
                {
                  participantId: grokRouteKey,
                  kind: 'bot',
                  role: 'bot',
                  displayName: 'Grok',
                  platformId: 'grok',
                  accountId,
                  accountAlias: 'Owner',
                  route: grokRoute,
                  joinedAtMs: now - 10_000
                }
              ]
            }
          }
        }
      }
    })

    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

    // 1. Live WS `conversation.created` from Mac adds preview without page refresh
    act(() => {
      useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, {
        conversationId: convId,
        opaqueCursor: 'cur-1',
        event: {
          eventId: 'ev-conv-1',
          conversationId: convId,
          visibleSeq: 1,
          type: 'conversation.created',
          actorId: 'u-owner',
          occurredAtMs: now,
          payload: {
            kind: 'dm',
            title: 'Grok',
            primaryBotRoute: grokRoute
          }
        }
      })
    })
    expect(
      useHubConnectionStore.getState().scopedData[scopeKey]?.previews.some((p) => p.conversationId === convId)
    ).toBe(true)

    // 2. Mac sends new message + streaming relay preview + Bot reply over WS (with duplicate frame replay check)
    const macMsgFrame = {
      conversationId: convId,
      opaqueCursor: 'cur-2',
      event: {
        eventId: 'ev-msg-1',
        conversationId: convId,
        visibleSeq: 2,
        type: 'message.created',
        actorId: 'u-owner',
        occurredAtMs: now + 100,
        payload: {
          messageId: 'msg-mac-1',
          text: '[RHEA-788] Mac发出的实时测试消息',
          authorKind: 'human',
          authorDeviceId: 'dev-mac-1',
          version: 1
        }
      }
    }
    act(() => {
      useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, macMsgFrame)
      // Duplicate delivery MUST NOT create duplicate bubbles
      useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, macMsgFrame)
      useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, {
        conversationId: convId,
        opaqueCursor: 'cur-2',
        event: {
          eventId: 'ev-job-1',
          conversationId: convId,
          visibleSeq: 2,
          type: 'group_relay.job_updated',
          actorId: 'hub',
          occurredAtMs: now + 150,
          payload: {
            conversationId: convId,
            jobId: 'job-r788-1',
            targetRouteKey: grokRouteKey,
            targetDisplayName: 'Grok',
            state: 'streaming',
            transient: true,
            progressPreview: '正在流式生成同步回复…'
          }
        }
      })
    })

    expect(container.textContent).toContain('[RHEA-788] Mac发出的实时测试消息')
    expect(findByTestId(container, 'direct-dm-progress-preview')?.textContent).toContain('正在流式生成同步回复…')

    act(() => {
      useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, {
        conversationId: convId,
        opaqueCursor: 'cur-3',
        event: {
          eventId: 'ev-job-2',
          conversationId: convId,
          visibleSeq: 3,
          type: 'group_relay.job_updated',
          actorId: 'hub',
          occurredAtMs: now + 300,
          payload: {
            conversationId: convId,
            jobId: 'job-r788-1',
            targetRouteKey: grokRouteKey,
            targetDisplayName: 'Grok',
            state: 'completed'
          }
        }
      })
      useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, {
        conversationId: convId,
        opaqueCursor: 'cur-4',
        event: {
          eventId: 'ev-msg-2',
          conversationId: convId,
          visibleSeq: 3,
          type: 'message.created',
          actorId: grokRouteKey,
          occurredAtMs: now + 310,
          payload: {
            messageId: 'msg-bot-1',
            text: '[RHEA-788] Grok 隔离会话实时回复',
            authorKind: 'bot',
            authorRoute: grokRoute,
            version: 1
          }
        }
      })
    })

    expect(container.textContent).toContain('[RHEA-788] Grok 隔离会话实时回复')
    expect(findByTestId(container, 'direct-dm-progress-preview')).toBeUndefined()
    const renderedMsgs = useHubConnectionStore.getState().scopedData[scopeKey]?.messagesByConversationId[convId] ?? []
    expect(renderedMsgs.map((m) => m.messageId)).toEqual(['msg-mac-1', 'msg-bot-1'])

    // 3. Snapshot race protection: stale snapshot (seq <= 2) must NOT clobber newer live WS message (seq 3)
    const merged = mergeSnapshotMessages([renderedMsgs[0]!], renderedMsgs)
    expect(merged.map((m) => m.messageId)).toEqual(['msg-mac-1', 'msg-bot-1'])

    // 4. Legacy local history stays strictly local & untouched
    await vi.waitFor(() => {
      const legacyEl = findByTestId(container, 'legacy-local-dm-history')
      expect(legacyEl).toBeDefined()
      expect(legacyEl?.textContent).toContain('本机历史（仅本地 · 1 条，未上传）')
    })
    expect(useBotStore.getState().messages['local-grok']).toEqual([privateLegacyMsg])
  })

  it('buffers WS subscribe frames sent while CONNECTING and flushes them immediately on open/ws.ready', () => {
    const sent: string[] = []
    let instance: {
      readyState: number
      onopen: (() => void) | null
      onmessage: ((ev: { data: string }) => void) | null
      onerror: (() => void) | null
      onclose: ((ev: { code: number; reason: string }) => void) | null
      send: (data: string) => void
      close: () => void
    } | null = null

    class FakeWebSocket {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSED = 3
      readyState = FakeWebSocket.CONNECTING
      onopen: (() => void) | null = null
      onmessage: ((ev: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((ev: { code: number; reason: string }) => void) | null = null
      constructor() {
        instance = this
      }
      send(data: string) {
        sent.push(data)
      }
      close() {
        this.readyState = FakeWebSocket.CLOSED
      }
    }

    const origWs = globalThis.WebSocket
    ;(globalThis as unknown as { WebSocket: typeof FakeWebSocket }).WebSocket = FakeWebSocket
    try {
      const handle = connectHubWebSocket({
        wsUrl: 'wss://hub.synth.invalid/api/hub/v1/ws',
        ticket: 'hubwst_synth_1'
      })
      // Called while socket is still CONNECTING -> buffered, not dropped
      handle.subscribe('conv_live_pending', 'cur_0')
      expect(sent).toHaveLength(0)

      // Transitions to OPEN -> buffered subscribe flushes automatically
      instance!.readyState = FakeWebSocket.OPEN
      instance!.onopen?.()
      expect(sent).toHaveLength(1)
      expect(JSON.parse(sent[0]!)).toMatchObject({
        type: 'subscribe',
        conversationId: 'conv_live_pending',
        afterCursor: 'cur_0'
      })
      handle.close()
    } finally {
      ;(globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = origWs
    }
  })

  it('handles async openDirectDm failure fallback cleanly without clobbering newer selections & ref-counts concurrent openingDirectDm', async () => {
    // 1. Pure navigation outcome guard matrix
    expect(
      resolveCanonicalDmNavigationOutcome({
        ok: false,
        mounted: true,
        isLatestRequest: true,
        expectedScopeKey: 'hub::acc',
        currentScopeKey: 'hub::acc',
        expectedLocalBotId: 'local-grok',
        currentLocalBotId: 'local-grok',
        initialHubConvId: 'conv_prev',
        currentHubConvId: 'conv_prev',
        hasOtherInFlightOpen: false,
        overlayActive: false
      })
    ).toBe('bot')

    // User already switched to another local bot while slow openDirectDm failed -> MUST ignore
    expect(
      resolveCanonicalDmNavigationOutcome({
        ok: false,
        mounted: true,
        isLatestRequest: true,
        expectedScopeKey: 'hub::acc',
        currentScopeKey: 'hub::acc',
        expectedLocalBotId: 'local-grok',
        currentLocalBotId: 'local-muse',
        initialHubConvId: 'conv_prev',
        currentHubConvId: 'conv_prev',
        hasOtherInFlightOpen: false,
        overlayActive: false
      })
    ).toBe('ignore')

    // User opened a different Hub conversation or another openDirectDm is in flight -> MUST ignore
    expect(
      resolveCanonicalDmNavigationOutcome({
        ok: false,
        mounted: true,
        isLatestRequest: true,
        expectedScopeKey: 'hub::acc',
        currentScopeKey: 'hub::acc',
        expectedLocalBotId: 'local-grok',
        currentLocalBotId: 'local-grok',
        initialHubConvId: 'conv_prev',
        currentHubConvId: 'conv_group_new',
        hasOtherInFlightOpen: false,
        overlayActive: false
      })
    ).toBe('ignore')
    expect(
      resolveCanonicalDmNavigationOutcome({
        ok: false,
        mounted: true,
        isLatestRequest: true,
        expectedScopeKey: 'hub::acc',
        currentScopeKey: 'hub::acc',
        expectedLocalBotId: 'local-grok',
        currentLocalBotId: 'local-grok',
        initialHubConvId: 'conv_prev',
        currentHubConvId: 'conv_prev',
        hasOtherInFlightOpen: true,
        overlayActive: false
      })
    ).toBe('ignore')

    // 2. End-to-end BotList click failure fallback & rapid Bot A (slow fail) -> Bot B (succeed)
    const hubId = 'hub-r788-race'
    const accountId = 'acct-owner'
    const deviceId = 'dev-mac-race'
    const now = Date.now()
    const { bots, accounts } = makeLocalBots()
    const mapping = await buildLocalRouteMapping(hubId, accountId, deviceId, bots, accounts)
    const hubBots: HubBotDirectoryItem[] = bots.map((b) => {
      const routeKey = mapping.localBotIdToRouteKey.get(b.id)!
      const [, , , botId] = routeKey.split('::')
      return {
        route: { hubId, providerId: b.platformId, accountId, botId: botId! },
        routeKey,
        tenantId: 't-race',
        displayName: b.name,
        accountAlias: 'Owner',
        providerId: b.platformId,
        collaborationMode: 'isolated_account',
        locality: 'desktop_local_node',
        executionNodeId: mapping.nodeId,
        onlineStatus: 'online',
        connectorState: 'ready',
        visibilityScope: 'owner_only',
        ...(b.platformId === 'grok'
          ? { mainSessionDirectDmAuthorized: true, mainSessionAuthVersion: 1 }
          : {}),
        executionCapability: b.platformId === 'gemini-web' ? 'remote_isolated_relay' : 'catalog_only_manual_bridge',
        directDmCapability: b.platformId !== 'dot' ? 'remote_isolated_relay' : 'catalog_only_manual_bridge',
        capabilities: ['search'],
        acceptsDelegation: b.platformId === 'gemini-web',
        enabled: true,
        disambiguationLabel: 'Owner'
      }
    })
    const scopeKey = makeHubScopeKey(hubId, accountId)

    let resolveFirst!: (v: { ok: false; error: string }) => void
    let resolveSecond!: (v: { ok: true; conversationId: string; created: boolean; activated: boolean }) => void
    let callIdx = 0
    const openDirectDmRace = vi.fn(
      () =>
        new Promise<{ ok: true; conversationId: string; created: boolean } | { ok: false; error: string }>((resolve) => {
          callIdx += 1
          if (callIdx === 1) {
            resolve({ ok: false, error: 'Request timed out (8000ms)' })
          } else if (callIdx === 2) {
            resolveFirst = resolve as typeof resolveFirst
          } else {
            resolveSecond = resolve as typeof resolveSecond
          }
        })
    )

    useBotStore.setState({
      bots,
      accounts,
      groups: [{ id: 'g-work', name: 'Workspace' }],
      selectedBotId: 'local-dot',
      sidebarCollapsed: false,
      settingsOpen: false,
      canvasOpen: false,
      liveRunsOpen: false
    })
    useHubConnectionStore.setState({
      profiles: [
        {
          id: 'prof-race',
          displayName: 'Synth Hub',
          endpointUrl: 'https://hub.synth.invalid',
          wsUrl: 'wss://hub.synth.invalid/api/hub/v1/ws',
          hubId,
          hubVersion: '0.1.0',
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
              accountId,
              tenantId: 't-race',
              ownerId: 'u-owner',
              deviceId,
              deviceName: 'Mac',
              deviceKeyFingerprint: 'fp-race',
              sessionId: 'sess-race',
              accessToken: 'tok',
              refreshToken: 'ref',
              accessExpiresAtMs: now + 3_600_000,
              refreshExpiresAtMs: now + 86_400_000,
              scopes: ['sync:write'],
              pairedAtMs: now
            }
          ]
        }
      ],
      activeProfileId: 'prof-race',
      activeAccountId: accountId,
      wsStatus: 'connected',
      openingDirectDm: false,
      scopedData: {
        [scopeKey]: {
          ...createEmptyScopedHubData(hubId, accountId),
          activeConversationId: 'conv_unrelated_previous',
          bots: hubBots,
          previews: [
            {
              conversationId: 'conv_grok_seed',
              kind: 'dm',
              surface: 'inbox',
              title: 'Grok',
              primaryBotRoute: hubBots[0]!.route,
              lastVisibleSeq: 1,
              unreadCount: 0,
              lastActivityAtMs: now,
              pinned: false
            }
          ]
        }
      },
      openDirectDm: openDirectDmRace as unknown as ReturnType<typeof useHubConnectionStore.getState>['openDirectDm']
    })

    const { container } = mount(createElement(BotList, { kindFilter: 'all' }))
    // Wait until async buildLocalRouteMapping finishes inside BotList (deduplicating Grok DM out of sidebar-hub-conversations)
    await vi.waitFor(() => {
      expect(findByTestId(container, 'sidebar-hub-conversations')).toBeUndefined()
    })

    const grokBtn = findAll(container, (n) => n.tagName === 'BUTTON' && n.textContent.includes('Grok'))[0]!
    const museBtn = findAll(container, (n) => n.tagName === 'BUTTON' && n.textContent.includes('Meta Muse'))[0]!

    // Case A: Single click on Grok fails (e.g., 8000ms Hub timeout) -> MUST cleanly fall back to 'bot' surface!
    await act(async () => {
      clickNode(grokBtn)
    })
    expect(openDirectDmRace).toHaveBeenCalledTimes(1)
    expect(useUnifiedSurfaceStore.getState().activeSurface).toBe('bot')
    expect(useBotStore.getState().selectedBotId).toBe('local-grok')

    // Case B: Rapid click Grok (slow failure) -> immediately click Meta Muse (succeeds)
    // Grok's late failure MUST NOT overwrite Meta Muse's 'hub-conversation' surface!
    await act(async () => {
      clickNode(grokBtn)
    })
    await act(async () => {
      clickNode(museBtn)
    })
    expect(openDirectDmRace).toHaveBeenCalledTimes(3)
    await act(async () => {
      resolveSecond({ ok: true, conversationId: 'conv_muse_ok', created: false, activated: true })
      await Promise.resolve()
    })
    expect(useUnifiedSurfaceStore.getState().activeSurface).toBe('hub-conversation')
    expect(useBotStore.getState().selectedBotId).toBe('local-muse')

    await act(async () => {
      resolveFirst({ ok: false, error: 'Request timed out (8000ms)' })
      await Promise.resolve()
    })
    expect(useUnifiedSurfaceStore.getState().activeSurface).toBe('hub-conversation')
    expect(useBotStore.getState().selectedBotId).toBe('local-muse')
  })

  it('ref-counts concurrent openDirectDm calls so openingDirectDm stays true until every in-flight call settles', async () => {
    const hubId = 'hub-r788-refcount'
    const accountId = 'acct-owner'
    const now = Date.now()
    const scopeKey = makeHubScopeKey(hubId, accountId)
    const origOpenDirectDm = useHubConnectionStore.getInitialState().openDirectDm

    let releaseFirst!: () => void
    let releaseSecond!: () => void
    let fetchCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          fetchCalls += 1
          const done = () =>
            resolve(
              new Response(JSON.stringify({ ok: false, code: 'UPSTREAM_TIMEOUT', message: 'timeout' }), {
                status: 504,
                headers: { 'Content-Type': 'application/json' }
              })
            )
          if (fetchCalls === 1) releaseFirst = done
          else releaseSecond = done
        })
    )

    useHubConnectionStore.setState({
      profiles: [
        {
          id: 'prof-rc',
          displayName: 'Synth Hub',
          endpointUrl: 'https://hub.synth.invalid',
          wsUrl: 'wss://hub.synth.invalid/api/hub/v1/ws',
          hubId,
          hubVersion: '0.1.0',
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
              accountId,
              tenantId: 't-rc',
              ownerId: 'u-owner',
              deviceId: 'dev-rc',
              deviceName: 'Mac',
              deviceKeyFingerprint: 'fp-rc',
              sessionId: 'sess-rc',
              accessToken: 'tok',
              refreshToken: 'ref',
              accessExpiresAtMs: now + 3_600_000,
              refreshExpiresAtMs: now + 86_400_000,
              scopes: ['sync:write'],
              pairedAtMs: now
            }
          ]
        }
      ],
      activeProfileId: 'prof-rc',
      activeAccountId: accountId,
      wsStatus: 'connected',
      openingDirectDm: false,
      scopedData: { [scopeKey]: createEmptyScopedHubData(hubId, accountId) },
      openDirectDm: origOpenDirectDm
    })

    const p1 = useHubConnectionStore.getState().openDirectDm({
      targetRoute: { hubId, providerId: 'grok', accountId, botId: 'b1' }
    })
    const p2 = useHubConnectionStore.getState().openDirectDm({
      targetRoute: { hubId, providerId: 'meta-muse', accountId, botId: 'b2' }
    })

    await vi.waitFor(() => expect(fetchCalls).toBe(2))
    expect(useHubConnectionStore.getState().openingDirectDm).toBe(true)

    releaseFirst()
    await p1
    // First settled while second is still in flight -> openingDirectDm MUST stay true!
    expect(useHubConnectionStore.getState().openingDirectDm).toBe(true)

    releaseSecond()
    await p2
    // Both settled -> openingDirectDm returns cleanly to false
    expect(useHubConnectionStore.getState().openingDirectDm).toBe(false)
  })

  it('reconciles stale late snapshots against in-flight WS higher-version edits & terminal deletes without resurrecting deleted content or leaking across accounts', async () => {
    const hubId = 'hub-r788-snap-race'
    const ownerAccountId = 'acct-owner-iso'
    const peerAccountId = 'acct-peer-iso'
    const convId = 'conv_iso_snap_race'
    const now = Date.now()
    const ownerScopeKey = makeHubScopeKey(hubId, ownerAccountId)
    const peerScopeKey = makeHubScopeKey(hubId, peerAccountId)

    const m1v1 = {
      tenantId: 't-owner',
      messageId: 'msg-edit-1',
      conversationId: convId,
      seq: 1,
      authorId: 'u-owner',
      authorKind: 'human' as const,
      authorDeviceId: 'dev-mac',
      text: 'original-v1-text',
      version: 1,
      status: 'active' as const,
      createdAtMs: now - 5_000,
      updatedAtMs: now - 5_000
    }
    const m2v1 = {
      tenantId: 't-owner',
      messageId: 'msg-del-2',
      conversationId: convId,
      seq: 2,
      authorId: 'u-owner',
      authorKind: 'human' as const,
      authorDeviceId: 'dev-mac',
      text: 'retracted-secret-content',
      version: 1,
      status: 'active' as const,
      attachments: [
        {
          attachmentId: 'att-del-1',
          name: 'private.txt',
          mimeType: 'text/plain',
          sizeBytes: 32,
          sha256: 'abc123',
          uploadedBy: 'u-owner',
          createdAtMs: now - 4_000
        }
      ],
      references: [
        {
          kind: 'message_ref' as const,
          conversationId: convId,
          messageId: 'msg-edit-1'
        }
      ],
      createdAtMs: now - 4_000,
      updatedAtMs: now - 4_000
    }
    const peerSentinelMsg = {
      tenantId: 't-peer',
      messageId: 'msg-peer-only',
      conversationId: 'conv_peer_private',
      seq: 99,
      authorId: 'u-peer',
      authorKind: 'human' as const,
      authorDeviceId: 'dev-peer',
      text: 'PEER-PRIVATE-SENTINEL',
      version: 5,
      status: 'active' as const,
      createdAtMs: now,
      updatedAtMs: now
    }

    // 1. Direct unit checks on mergeSnapshotMessages:
    //    (a) Stale v1 snapshot MUST NOT overwrite higher-version edit OR resurrect deleted message
    const liveEditedM1 = { ...m1v1, tenantId: '', version: 2, text: 'edited-v2-live', updatedAtMs: now - 1_000 }
    const liveDeletedM2 = {
      ...m2v1,
      tenantId: '',
      status: 'deleted' as const,
      text: '',
      attachments: [],
      references: [],
      deletedAtMs: now - 500,
      updatedAtMs: now - 500
    }
    const mergedAfterStaleSnap = mergeSnapshotMessages(
      [m1v1, m2v1],
      [
        liveEditedM1,
        liveDeletedM2,
        // Cross-conversation / cross-tenant messages MUST be rejected (zero cross-account pollution)
        { ...m1v1, tenantId: 't-other', version: 99, text: 'CROSS-TENANT-POISON' },
        { ...m2v1, conversationId: 'conv_other', version: 99, text: 'CROSS-CONV-POISON' },
        peerSentinelMsg
      ],
      { conversationId: convId, tenantId: 't-owner' }
    )
    expect(mergedAfterStaleSnap.map((m) => m.messageId)).toEqual(['msg-edit-1', 'msg-del-2'])
    expect(mergedAfterStaleSnap[0]).toMatchObject({
      messageId: 'msg-edit-1',
      tenantId: 't-owner',
      version: 2,
      text: 'edited-v2-live',
      status: 'active'
    })
    expect(mergedAfterStaleSnap[1]).toMatchObject({
      messageId: 'msg-del-2',
      tenantId: 't-owner',
      status: 'deleted',
      text: '',
      attachments: [],
      references: [],
      deletedAtMs: now - 500
    })

    //    (b) Genuinely newer snapshot (higher version edit OR server-side deletion) MUST advance/shred local state
    const newerSnapM1 = { ...m1v1, version: 3, text: 'authoritative-v3-from-snap', updatedAtMs: now + 100 }
    const newerSnapM2Deleted = {
      ...m2v1,
      status: 'deleted' as const,
      text: '',
      attachments: [],
      references: [],
      deletedAtMs: now + 100,
      updatedAtMs: now + 100
    }
    const mergedNewerSnap = mergeSnapshotMessages(
      [newerSnapM1, newerSnapM2Deleted],
      [liveEditedM1, m2v1],
      { conversationId: convId, tenantId: 't-owner' }
    )
    expect(mergedNewerSnap[0]).toMatchObject({ version: 3, text: 'authoritative-v3-from-snap', status: 'active' })
    expect(mergedNewerSnap[1]).toMatchObject({ status: 'deleted', text: '', attachments: [], references: [] })

    // 2. End-to-end store race: selectConversation starts stale snapshot fetch ->
    //    WS delivers higher-version edit + delete + new append while snapshot is in flight ->
    //    late stale snapshot resolves -> edited v2 preserved, deleted message NEVER resurrected,
    //    stale out-of-order WS edit blocked, and peer account scope untouched.
    let releaseStaleSnapshot!: () => void
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes(`/conversations/${convId}/snapshot`)) {
        return new Promise<Response>((resolve) => {
          releaseStaleSnapshot = () =>
            resolve(
              new Response(
                JSON.stringify({
                  ok: true,
                  conversation: {
                    tenantId: 't-owner',
                    accountId: ownerAccountId,
                    conversationId: convId,
                    kind: 'dm',
                    title: 'Grok',
                    createdBy: 'u-owner',
                    createdAtMs: now - 10_000,
                    updatedAtMs: now - 4_000,
                    latestSeq: 2,
                    participants: []
                  },
                  messages: [m1v1, m2v1],
                  resumeCursor: 'cur-stale-2'
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
              )
            )
        })
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      )
    })

    const origSelectConversation = useHubConnectionStore.getInitialState().selectConversation
    useHubConnectionStore.setState({
      profiles: [
        {
          id: 'prof-snap-race',
          displayName: 'Synth Hub',
          endpointUrl: 'https://hub.synth.invalid',
          wsUrl: 'wss://hub.synth.invalid/api/hub/v1/ws',
          hubId,
          hubVersion: '0.1.0',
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
              accountId: ownerAccountId,
              tenantId: 't-owner',
              ownerId: 'u-owner',
              deviceId: 'dev-web-race',
              deviceName: 'Web',
              deviceKeyFingerprint: 'fp-race',
              sessionId: 'sess-race',
              accessToken: 'tok',
              refreshToken: 'ref',
              accessExpiresAtMs: now + 3_600_000,
              refreshExpiresAtMs: now + 86_400_000,
              scopes: ['sync:write'],
              pairedAtMs: now
            }
          ]
        }
      ],
      activeProfileId: 'prof-snap-race',
      activeAccountId: ownerAccountId,
      wsStatus: 'connected',
      scopedData: {
        [ownerScopeKey]: {
          ...createEmptyScopedHubData(hubId, ownerAccountId),
          messagesByConversationId: { [convId]: [m1v1, m2v1] }
        },
        [peerScopeKey]: {
          ...createEmptyScopedHubData(hubId, peerAccountId),
          messagesByConversationId: { conv_peer_private: [peerSentinelMsg] }
        }
      },
      selectConversation: origSelectConversation
    })

    // Start snapshot request while server still returns stale v1 active state
    const selectPromise = useHubConnectionStore.getState().selectConversation(convId)
    await vi.waitFor(() => expect(typeof releaseStaleSnapshot).toBe('function'))

    // While snapshot HTTP is in flight, live WS delivers v2 edit on m1, delete on m2, and append m3
    useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, ownerAccountId, {
      conversationId: convId,
      opaqueCursor: 'cur-3',
      event: {
        eventId: 'ev-edit-m1-v2',
        conversationId: convId,
        visibleSeq: 3,
        type: 'message.edited',
        actorId: 'u-owner',
        occurredAtMs: now + 10,
        payload: { messageId: 'msg-edit-1', text: 'edited-v2-in-flight', version: 2 }
      }
    })
    useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, ownerAccountId, {
      conversationId: convId,
      opaqueCursor: 'cur-4',
      event: {
        eventId: 'ev-del-m2',
        conversationId: convId,
        visibleSeq: 4,
        type: 'message.deleted',
        actorId: 'u-owner',
        occurredAtMs: now + 20,
        payload: { messageId: 'msg-del-2' }
      }
    })
    useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, ownerAccountId, {
      conversationId: convId,
      opaqueCursor: 'cur-5',
      event: {
        eventId: 'ev-create-m3',
        conversationId: convId,
        visibleSeq: 5,
        type: 'message.created',
        actorId: 'u-owner',
        occurredAtMs: now + 30,
        payload: { messageId: 'msg-new-3', text: 'appended-while-in-flight', authorKind: 'human', version: 1 }
      }
    })

    // Late stale v1 snapshot resolves NOW
    releaseStaleSnapshot()
    await selectPromise

    const finalMsgs =
      useHubConnectionStore.getState().scopedData[ownerScopeKey]?.messagesByConversationId[convId] ?? []
    expect(finalMsgs.map((m) => m.messageId)).toEqual(['msg-edit-1', 'msg-del-2', 'msg-new-3'])
    expect(finalMsgs[0]).toMatchObject({ version: 2, text: 'edited-v2-in-flight', status: 'active' })
    expect(finalMsgs[1]).toMatchObject({ status: 'deleted', text: '', attachments: [], references: [] })
    expect(finalMsgs[2]).toMatchObject({ version: 1, text: 'appended-while-in-flight', status: 'active' })

    // Out-of-order stale WS edit MUST NOT downgrade m1 or resurrect deleted m2
    useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, ownerAccountId, {
      conversationId: convId,
      opaqueCursor: 'cur-6',
      event: {
        eventId: 'ev-stale-edit-m1',
        conversationId: convId,
        visibleSeq: 6,
        type: 'message.edited',
        actorId: 'u-owner',
        occurredAtMs: now + 40,
        payload: { messageId: 'msg-edit-1', text: 'stale-v1-replay', version: 1 }
      }
    })
    useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, ownerAccountId, {
      conversationId: convId,
      opaqueCursor: 'cur-7',
      event: {
        eventId: 'ev-stale-edit-m2',
        conversationId: convId,
        visibleSeq: 7,
        type: 'message.edited',
        actorId: 'u-owner',
        occurredAtMs: now + 50,
        payload: { messageId: 'msg-del-2', text: 'MUST-NOT-RESURRECT', version: 2 }
      }
    })

    const afterOutOfOrder =
      useHubConnectionStore.getState().scopedData[ownerScopeKey]?.messagesByConversationId[convId] ?? []
    expect(afterOutOfOrder[0]).toMatchObject({ version: 2, text: 'edited-v2-in-flight', status: 'active' })
    expect(afterOutOfOrder[1]).toMatchObject({ status: 'deleted', text: '', attachments: [], references: [] })

    // Peer account scope remains strictly isolated and untouched
    expect(
      useHubConnectionStore.getState().scopedData[peerScopeKey]?.messagesByConversationId['conv_peer_private']
    ).toEqual([peerSentinelMsg])
    expect(
      useHubConnectionStore.getState().scopedData[peerScopeKey]?.messagesByConversationId[convId]
    ).toBeUndefined()
    fetchSpy.mockRestore()
  })
})
