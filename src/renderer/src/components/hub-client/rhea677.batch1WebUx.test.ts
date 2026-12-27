import { testDoc, clickNode, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveAvailabilityDotTone } from '@shared/hub/botAvailability'
import { BotAvailabilityBadge } from '@/components/hub-client/BotAvailabilityBadge'
import {
  buildGroupMentionCandidates,
  detectActiveMentionAtCursor,
  insertGroupMentionAtSpan
} from '@/components/hub-client/groupMentionUtils'
import { HubConversationInspector } from '@/components/hub-client/HubConversationInspector'
import {
  clearLunaChatDraftsForTests,
  clearLunaReadingPositionsForTests,
  LunaChatPane
} from '@/components/hub-client/LunaChatPane'
import { ServerConnectionPanel } from '@/components/hub-client/ServerConnectionPanel'
import { GeneralSettingsSection } from '@/components/settings/GeneralSettingsSection'
import {
  BotList,
  clearHubConversationPrefsForTests,
  isHubConversationPinned,
  renameHubConversationAction,
  togglePinHubConversationAction
} from '@/components/sidebar/BotList'
import {
  clearCollapsibleStateForTests,
  CollapsibleSection,
  getCollapsibleSectionOpen
} from '@/components/ui/CollapsibleSection'
import {
  clearHubBotAppearanceForTests,
  getHubBotAppearance,
  setHubBotAppearance
} from '@/lib/hubBotAppearance'
import {
  formatConversationPreviewText,
  parseHubMessageContent
} from '@/lib/hubMessageParser'
import {
  checkWebBuildUpdate,
  clearPersistedComposerDraftsForTests,
  clearReadingPositionsForTests,
  getConversationReadingPosition,
  getPersistedComposerDraft,
  persistAllClientStateBeforeReload,
  saveConversationReadingPosition,
  setPersistedComposerDraft
} from '@/lib/webBuildUpdate'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore
} from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { HubStore } from '../../../../main/hubPrototype/eventStore'
import { StandaloneHubServer } from '../../../../main/hubPrototype/httpServer'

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

function invokeReactProp(node: unknown, propName: string, event: unknown) {
  const rec = node as Record<string, unknown>
  const key = Object.keys(rec).find((k) => k.startsWith('__reactProps$'))
  if (!key) return
  const props = rec[key] as Record<string, ((e: unknown) => void) | undefined>
  props[propName]?.(event)
}

function seedBatch1Workspace(options?: {
  activeConv?: 'dm' | 'group'
  scopes?: readonly string[]
  includeRawDelegationMsg?: boolean
  completedDelegationOnly?: boolean
  hubRuntime?: 'ts' | 'rust'
}) {
  const now = Date.now()
  const hubId = 'hub-rhea677'
  const accountId = 'acc_work'
  const scopeKey = makeHubScopeKey(hubId, accountId)
  const convDm = 'conv_dm_alpha'
  const convGroup = 'conv_group_review'
  const convDelegation = 'conv_del_isolated'

  const alphaRoute = { hubId, providerId: 'gemini' as const, accountId, botId: 'gemini-alpha' }
  const betaRoute = { hubId, providerId: 'gemini' as const, accountId, botId: 'gemini-beta' }
  const newsWorkRoute = { hubId, providerId: 'gemini' as const, accountId, botId: 'news-work' }
  const newsHomeRoute = { hubId, providerId: 'gemini' as const, accountId: 'acc_home', botId: 'news-home' }
  const isolatedSecretRoute = { hubId, providerId: 'qwen' as const, accountId: 'acc_isolated', botId: 'secret-qwen' }

  const dmMessages = [
    {
      tenantId: 't-677',
      messageId: 'm-user-1',
      conversationId: convDm,
      seq: 1,
      authorId: 'u-owner',
      authorKind: 'human' as const,
      authorDeviceId: 'dev-web',
      text: '去问一下 Gemini Beta 23*29 等于多少再总结给我',
      version: 1,
      status: 'active' as const,
      createdAtMs: now - 30_000,
      updatedAtMs: now - 30_000
    },
    ...(options?.includeRawDelegationMsg
      ? [
          {
            tenantId: 't-677',
            messageId: 'm-proto-del',
            conversationId: convDm,
            seq: 2,
            authorId: `${hubId}::gemini::${accountId}::gemini-beta`,
            authorKind: 'bot' as const,
            authorDisplayName: 'Gemini Beta',
            authorRoute: betaRoute,
            authorDeviceId: 'hub-bot',
            text: '[Delegation · Gemini Beta] 23 × 29 = 667',
            version: 1,
            status: 'active' as const,
            createdAtMs: now - 20_000,
            updatedAtMs: now - 20_000,
            metadata: {
              kind: 'delegation_result',
              delegationId: 'del-proto-1',
              delegationConversationId: convDelegation,
              callerDisplayName: 'Gemini Alpha',
              callerProviderId: 'gemini',
              targetDisplayName: 'Gemini Beta',
              targetAccountAlias: '工作号',
              targetProviderId: 'gemini',
              targetAccountId: accountId,
              targetBotId: 'gemini-beta',
              instruction: '23 * 29 等于多少？',
              auditId: 'aud-677-01',
              requestId: 'req-677-01',
              correlationId: 'corr-677-01',
              status: 'completed'
            }
          }
        ]
      : []),
    {
      tenantId: 't-677',
      messageId: 'm-bot-1',
      conversationId: convDm,
      seq: 3,
      authorId: `${hubId}::gemini::${accountId}::gemini-alpha`,
      authorKind: 'bot' as const,
      authorDisplayName: 'Gemini Alpha',
      authorRoute: alphaRoute,
      authorDeviceId: 'hub-bot',
      text: '已核实，结果是 667。',
      version: 1,
      status: 'active' as const,
      createdAtMs: now - 10_000,
      updatedAtMs: now - 10_000
    }
  ]

  const groupMessages = [
    {
      tenantId: 't-677',
      messageId: 'gm-bot-unique',
      conversationId: convGroup,
      seq: 1,
      authorId: `${hubId}::gemini::${accountId}::gemini-alpha`,
      authorKind: 'bot' as const,
      authorDisplayName: 'Gemini Alpha',
      authorRoute: alphaRoute,
      authorDeviceId: 'hub-bot',
      text: '我是唯一名称成员',
      version: 1,
      status: 'active' as const,
      createdAtMs: now - 25_000,
      updatedAtMs: now - 25_000
    },
    {
      tenantId: 't-677',
      messageId: 'gm-bot-dup-work',
      conversationId: convGroup,
      seq: 2,
      authorId: `${hubId}::gemini::${accountId}::news-work`,
      authorKind: 'bot' as const,
      authorDisplayName: '每日新闻',
      authorRoute: newsWorkRoute,
      authorDeviceId: 'hub-bot',
      text: '工作号新闻速报',
      version: 1,
      status: 'active' as const,
      createdAtMs: now - 15_000,
      updatedAtMs: now - 15_000
    },
    {
      tenantId: 't-677',
      messageId: 'gm-bot-dup-home',
      conversationId: convGroup,
      seq: 3,
      authorId: `${hubId}::gemini::acc_home::news-home`,
      authorKind: 'bot' as const,
      authorDisplayName: '每日新闻',
      authorRoute: newsHomeRoute,
      authorDeviceId: 'hub-bot',
      text: '家庭号新闻速报',
      version: 1,
      status: 'active' as const,
      createdAtMs: now - 5_000,
      updatedAtMs: now - 5_000
    }
  ]

  const scoped = {
    ...createEmptyScopedHubData(hubId, accountId),
    activeConversationId: options?.activeConv === 'group' ? convGroup : convDm,
    policy: {
      hubId,
      tenantId: 't-677',
      accountId,
      accountAlias: '工作号',
      providerId: 'gemini' as const,
      ownerId: 'u-owner',
      collaborationMode: 'shared_workspace' as const,
      workspaceMode: 'shared_workspace' as const,
      workspaceId: 'ws-677',
      revision: 'rev-1',
      denied: [],
      updatedAtMs: now
    },
    previews: [
      {
        conversationId: convDm,
        kind: 'dm' as const,
        title: 'Gemini Alpha',
        lastMessagePreview: '已核实，结果是 667。',
        lastActivityAtMs: now,
        lastVisibleSeq: 3,
        unreadCount: 0,
        pinned: false
      },
      {
        conversationId: convGroup,
        kind: 'group' as const,
        title: '评审群',
        lastMessagePreview: '家庭号新闻速报',
        lastActivityAtMs: now - 5_000,
        lastVisibleSeq: 3,
        unreadCount: 0,
        pinned: false
      }
    ],
    conversationsById: {
      [convDm]: {
        tenantId: 't-677',
        accountId,
        conversationId: convDm,
        kind: 'dm' as const,
        title: 'Gemini Alpha',
        createdBy: 'u-owner',
        createdAtMs: now - 60_000,
        updatedAtMs: now,
        latestSeq: 3,
        participants: [
          { participantId: 'u-owner', kind: 'human' as const, role: 'owner', displayName: 'Lthero', joinedAtMs: now - 60_000 },
          {
            participantId: `${hubId}::gemini::${accountId}::gemini-alpha`,
            kind: 'bot' as const,
            role: 'bot',
            displayName: 'Gemini Alpha',
            platformId: 'gemini',
            accountId,
            accountAlias: '工作号',
            route: alphaRoute,
            joinedAtMs: now - 60_000
          }
        ]
      },
      [convGroup]: {
        tenantId: 't-677',
        accountId,
        conversationId: convGroup,
        kind: 'group' as const,
        title: '评审群',
        createdBy: 'u-owner',
        createdAtMs: now - 60_000,
        updatedAtMs: now,
        latestSeq: 3,
        participants: [
          { participantId: 'u-owner', kind: 'human' as const, role: 'owner', displayName: 'Lthero', joinedAtMs: now - 60_000 },
          {
            participantId: `${hubId}::gemini::${accountId}::gemini-alpha`,
            kind: 'bot' as const,
            role: 'bot',
            displayName: 'Gemini Alpha',
            platformId: 'gemini',
            accountId,
            accountAlias: '工作号',
            route: alphaRoute,
            joinedAtMs: now - 60_000
          },
          {
            participantId: `${hubId}::gemini::${accountId}::gemini-beta`,
            kind: 'bot' as const,
            role: 'bot',
            displayName: 'Gemini Beta',
            platformId: 'gemini',
            accountId,
            accountAlias: '工作号',
            route: betaRoute,
            joinedAtMs: now - 60_000
          },
          {
            participantId: `${hubId}::gemini::${accountId}::news-work`,
            kind: 'bot' as const,
            role: 'bot',
            displayName: '每日新闻',
            platformId: 'gemini',
            accountId,
            accountAlias: '工作号',
            route: newsWorkRoute,
            joinedAtMs: now - 60_000
          },
          {
            participantId: `${hubId}::gemini::acc_home::news-home`,
            kind: 'bot' as const,
            role: 'bot',
            displayName: '每日新闻',
            platformId: 'gemini',
            accountId: 'acc_home',
            accountAlias: '家庭号',
            route: newsHomeRoute,
            joinedAtMs: now - 60_000
          },
          {
            participantId: `${hubId}::qwen::acc_isolated::secret-qwen`,
            kind: 'bot' as const,
            role: 'bot',
            displayName: '隔离私密Qwen',
            platformId: 'qwen',
            accountId: 'acc_isolated',
            accountAlias: '隔离账号',
            route: isolatedSecretRoute,
            joinedAtMs: now - 60_000
          }
        ]
      },
      [convDelegation]: {
        tenantId: 't-677',
        accountId,
        conversationId: convDelegation,
        kind: 'delegation' as const,
        title: 'Alpha -> Beta 独立咨询',
        createdBy: 'u-owner',
        createdAtMs: now - 25_000,
        updatedAtMs: now - 20_000,
        latestSeq: 2,
        participants: []
      }
    },
    messagesByConversationId: {
      [convDm]: dmMessages,
      [convGroup]: groupMessages,
      [convDelegation]: []
    },
    bots: [
      {
        route: alphaRoute,
        routeKey: `${hubId}::gemini::${accountId}::gemini-alpha`,
        tenantId: 't-677',
        providerId: 'gemini' as const,
        displayName: 'Gemini Alpha',
        accountAlias: '工作号',
        locality: 'cloud_bot' as const,
        onlineStatus: 'online' as const,
        capabilities: ['analysis' as const],
        acceptsDelegation: true,
        enabled: true,
        disambiguationLabel: 'Gemini Alpha (工作号)',
        collaborationMode: 'shared_workspace' as const,
        workspaceId: 'ws-677'
      },
      {
        route: betaRoute,
        routeKey: `${hubId}::gemini::${accountId}::gemini-beta`,
        tenantId: 't-677',
        providerId: 'gemini' as const,
        displayName: 'Gemini Beta',
        accountAlias: '工作号',
        locality: 'cloud_bot' as const,
        onlineStatus: 'online' as const,
        capabilities: ['reasoning' as const],
        acceptsDelegation: true,
        enabled: true,
        disambiguationLabel: 'Gemini Beta (工作号)',
        collaborationMode: 'shared_workspace' as const,
        workspaceId: 'ws-677'
      },
      {
        route: newsWorkRoute,
        routeKey: `${hubId}::gemini::${accountId}::news-work`,
        tenantId: 't-677',
        providerId: 'gemini' as const,
        displayName: '每日新闻',
        accountAlias: '工作号',
        locality: 'cloud_bot' as const,
        onlineStatus: 'online' as const,
        capabilities: ['search' as const],
        acceptsDelegation: true,
        enabled: true,
        disambiguationLabel: '每日新闻 (工作号)',
        collaborationMode: 'shared_workspace' as const,
        workspaceId: 'ws-677'
      },
      {
        route: newsHomeRoute,
        routeKey: `${hubId}::gemini::acc_home::news-home`,
        tenantId: 't-677',
        providerId: 'gemini' as const,
        displayName: '每日新闻',
        accountAlias: '家庭号',
        locality: 'cloud_bot' as const,
        onlineStatus: 'online' as const,
        capabilities: ['search' as const],
        acceptsDelegation: true,
        enabled: true,
        disambiguationLabel: '每日新闻 (家庭号)',
        collaborationMode: 'shared_workspace' as const,
        workspaceId: 'ws-677'
      },
      {
        route: isolatedSecretRoute,
        routeKey: `${hubId}::qwen::acc_isolated::secret-qwen`,
        tenantId: 't-677',
        providerId: 'qwen' as const,
        displayName: '隔离私密Qwen',
        accountAlias: '隔离账号',
        locality: 'cloud_bot' as const,
        onlineStatus: 'online' as const,
        capabilities: ['analysis' as const],
        acceptsDelegation: false,
        enabled: true,
        disambiguationLabel: '隔离私密Qwen (隔离账号)',
        collaborationMode: 'isolated_account' as const
      }
    ],
    delegations: options?.completedDelegationOnly
      ? [
          {
            delegationId: 'del-done-only',
            hubId,
            sourceConversationId: convDm,
            delegationConversationId: convDelegation,
            callerAccountId: accountId,
            callerActorId: 'u-owner',
            targetRoute: betaRoute,
            targetRouteKey: `${hubId}::gemini::${accountId}::gemini-beta`,
            targetDisplayName: 'Gemini Beta',
            targetAccountAlias: '工作号',
            targetProviderId: 'gemini' as const,
            locality: 'cloud_bot' as const,
            instruction: '旧历史咨询',
            status: 'completed' as const,
            replyText: '已完成的历史回复',
            createdAtMs: now - 50_000,
            updatedAtMs: now - 45_000
          }
        ]
      : []
  }

  const sendMessage = vi.fn().mockResolvedValue({ ok: true })
  const selectConversation = vi.fn().mockResolvedValue(undefined)

  useHubConnectionStore.setState({
    profiles: [
      {
        id: 'prof-active',
        displayName: 'Primary Hub',
        endpointUrl: 'http://127.0.0.1:18741',
        wsUrl: 'ws://127.0.0.1:18741/api/hub/v1/ws',
        hubId,
        hubVersion: '0.27.0',
        hubRuntime: options?.hubRuntime ?? 'ts',
        buildCommit: 'abc1234',
        hubUpdatedAt: '2026-12-27T02:00:00.000Z',
        protocolVersion: '1',
        minClientVersion: '0.27.0',
        compatibility: null,
        latencyMs: 8,
        serverTimeMs: now,
        clockOffsetMs: 0,
        tlsEnabled: false,
        userAuthEnabled: true,
        connectionState: 'connected',
        lastError: null,
        lastProbedAtMs: now,
        accounts: [
          {
            accountId,
            tenantId: 't-677',
            ownerId: 'u-owner',
            deviceId: 'dev-web',
            deviceName: 'Web',
            deviceKeyFingerprint: 'fp-1',
            sessionId: 'sess-1',
            accessToken: 'tok-1',
            refreshToken: 'ref-1',
            accessExpiresAtMs: now + 600_000,
            refreshExpiresAtMs: now + 3_600_000,
            scopes: options?.scopes ?? ['sync:read', 'sync:write'],
            pairedAtMs: now - 1000
          }
        ]
      },
      {
        id: 'prof-offline',
        displayName: 'Backup Hub (Offline)',
        endpointUrl: 'https://backup.hub.example',
        wsUrl: 'wss://backup.hub.example/api/hub/v1/ws',
        hubId: 'hub-backup-offline',
        hubVersion: '0.27.0',
        hubRuntime: 'rust',
        buildCommit: 'rust999',
        hubUpdatedAt: '2026-12-27T01:30:00.000Z',
        protocolVersion: '1',
        minClientVersion: '0.27.0',
        compatibility: null,
        latencyMs: null,
        serverTimeMs: null,
        clockOffsetMs: 0,
        tlsEnabled: true,
        userAuthEnabled: true,
        connectionState: 'offline',
        lastError: '连接超时',
        lastProbedAtMs: now - 5_000,
        accounts: []
      }
    ],
    activeProfileId: 'prof-active',
    activeAccountId: accountId,
    scopedData: { [scopeKey]: scoped },
    wsStatus: 'connected',
    activeBotRunsByConversationId: {},
    sendMessage,
    selectConversation
  })

  return { hubId, accountId, scopeKey, convDm, convGroup, convDelegation, sendMessage, selectConversation }
}

describe('RHEA-677 Batch 1 · 8 P0 Web UX Regression Fixes', () => {
  beforeEach(() => {
    clearLunaChatDraftsForTests()
    clearLunaReadingPositionsForTests()
    clearHubConversationPrefsForTests()
    clearHubBotAppearanceForTests()
    clearCollapsibleStateForTests()
    useUnifiedSurfaceStore.setState({
      activeSurface: 'hub-conversation',
      sidebarQuery: '',
      hubOpsDrawer: null,
      newHubConversationOpen: false,
      contextInspectorOpen: false
    })
  })

  afterEach(() => {
    for (const entry of roots) {
      act(() => entry.root.unmount())
      entry.container.parentNode?.removeChild(entry.container)
    }
    roots = []
    vi.restoreAllMocks()
  })

  it('Item 1: renders semantic green/gray/amber/red health dots strictly decoupled from real active run state', () => {
    expect(resolveAvailabilityDotTone('cloud_ready')).toBe('online')
    expect(resolveAvailabilityDotTone('local_online')).toBe('online')
    expect(resolveAvailabilityDotTone('unconnected')).toBe('offline')
    expect(resolveAvailabilityDotTone('waiting_local_node')).toBe('attention')
    expect(resolveAvailabilityDotTone('degraded_error')).toBe('error')
    expect(resolveAvailabilityDotTone('revoked')).toBe('error')

    const { container: waitEl } = mount(
      createElement(BotAvailabilityBadge, {
        input: { providerId: 'grok', locality: 'desktop_local_node', providerAuthState: 'authenticated', nodeHealth: 'offline' },
        variant: 'compact'
      })
    )
    expect(findByTestId(waitEl, 'availability-status-dot')?.getAttribute('class')).toContain('bg-status-attention')

    const { container: errEl } = mount(
      createElement(BotAvailabilityBadge, {
        input: { providerId: 'gemini', locality: 'hub_cloud_connector', providerAuthState: 'revoked' },
        variant: 'compact'
      })
    )
    expect(findByTestId(errEl, 'availability-status-dot')?.getAttribute('class')).toContain('bg-status-error')

    const { convDm } = seedBatch1Workspace({ activeConv: 'dm' })
    const { container: pane } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

    // When active run starts, health badge (green dot) stays visible AND run state renders independently alongside it
    act(() => {
      useHubConnectionStore.getState().updateConversationActiveRun({
        requestId: 'run-decoupled-1',
        conversationId: convDm,
        botRouteKey: 'hub-rhea677::gemini::acc_work::gemini-alpha',
        botDisplayName: 'Gemini Alpha',
        providerId: 'gemini',
        phase: 'thinking',
        startedAtMs: Date.now()
      })
    })
    expect(findByTestId(pane, 'luna-header-single-status')?.getAttribute('data-dot-tone')).toBe('online')
    expect(findByTestId(pane, 'luna-header-run-status')?.textContent).toContain('思考中…')

    // Disconnect deterministically zeroes out active runs
    act(() => {
      useHubConnectionStore.getState().disconnectActive()
    })
    expect(useHubConnectionStore.getState().activeBotRunsByConversationId).toEqual({})
  })

  it('Item 2: denoises 1:1 DM bubbles, shows group platform icon + duplicate-only disambiguation, and preserves full 4-tuple in Inspector', () => {
    seedBatch1Workspace({ activeConv: 'dm' })
    const { container: dmPane } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const dmBotMsg = findByTestId(dmPane, 'msg-m-bot-1')!
    expect(findByTestId(dmBotMsg, 'msg-author-name')).toBeUndefined()
    expect(findByTestId(dmBotMsg, 'msg-bot-identity-tag')).toBeUndefined()
    expect(dmBotMsg.textContent).not.toContain('Gemini API')

    // Group chat: unique bot shows name + platform icon WITHOUT disambiguation tag; duplicate bots show short disambiguation tag
    seedBatch1Workspace({ activeConv: 'group' })
    const { container: groupPane } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const uniqueRow = findByTestId(groupPane, 'msg-gm-bot-unique')!
    expect(findByTestId(uniqueRow, 'msg-author-name')?.textContent).toBe('Gemini Alpha')
    expect(findByTestId(uniqueRow, 'msg-bot-platform-icon')).toBeDefined()
    expect(findByTestId(uniqueRow, 'msg-bot-disambiguation-tag')).toBeUndefined()

    const dupWorkRow = findByTestId(groupPane, 'msg-gm-bot-dup-work')!
    expect(findByTestId(dupWorkRow, 'msg-author-name')?.textContent).toBe('每日新闻')
    expect(findByTestId(dupWorkRow, 'msg-bot-disambiguation-tag')?.textContent).toBe('工作号')

    const dupHomeRow = findByTestId(groupPane, 'msg-gm-bot-dup-home')!
    expect(findByTestId(dupHomeRow, 'msg-bot-disambiguation-tag')?.textContent).toBe('家庭号')

    // Inspector preserves complete 4-tuple (hubId, providerId, accountId, botId)
    const { container: insp } = mount(createElement(HubConversationInspector))
    const tupleBlocks = findAll(insp, (n) => (n.getAttribute('data-testid') ?? '').startsWith('inspector-bot-tuple-'))
    expect(tupleBlocks.length).toBeGreaterThanOrEqual(4)
    expect(insp.textContent).toContain('hub-rhea677')
    expect(insp.textContent).toContain('news-work')
    expect(insp.textContent).toContain('acc_home')
    expect(insp.textContent).toContain('news-home')
  })

  it('Item 3: group @ / ＠ popover supports fuzzy search, keyboard navigation, IME safety, multi-select, duplicate disambiguation & excludes isolated accounts', () => {
    const { sendMessage } = seedBatch1Workspace({ activeConv: 'group' })

    // Pure helper checks: half-width @ and full-width ＠
    expect(detectActiveMentionAtCursor('请 @alp', 6)?.query).toBe('alp')
    expect(detectActiveMentionAtCursor('请 ＠每日', 5)?.query).toBe('每日')
    expect(detectActiveMentionAtCursor('email@example.com', 17)).toBeNull()

    const scoped = useHubConnectionStore.getState().getActiveScopedData()!
    const groupParticipants = scoped.conversationsById['conv_group_review']!.participants
    const authorized = new Set([
      'hub-rhea677::gemini::acc_work::gemini-alpha',
      'hub-rhea677::gemini::acc_work::gemini-beta',
      'hub-rhea677::gemini::acc_work::news-work',
      'hub-rhea677::gemini::acc_home::news-home'
    ])
    // Isolated account bot is strictly filtered out
    const allCands = buildGroupMentionCandidates({
      participants: groupParticipants,
      authorizedRouteKeys: authorized,
      query: ''
    })
    expect(allCands.map((c) => c.route.botId)).not.toContain('secret-qwen')
    // Fuzzy subsequence search matches "gbt" -> Gemini Beta
    const fuzzy = buildGroupMentionCandidates({
      participants: groupParticipants,
      authorizedRouteKeys: authorized,
      query: 'gbt'
    })
    expect(fuzzy[0]?.route.botId).toBe('gemini-beta')

    // Duplicate insertion includes disambiguation tag
    const newsCands = buildGroupMentionCandidates({
      participants: groupParticipants,
      authorizedRouteKeys: authorized,
      query: '家庭号'
    })
    expect(newsCands).toHaveLength(1)
    expect(newsCands[0]?.isDuplicateName).toBe(true)
    const inserted = insertGroupMentionAtSpan('问一下 ＠家庭号', detectActiveMentionAtCursor('问一下 ＠家庭号', 8)!, newsCands[0]!)
    expect(inserted.nextText).toBe('问一下 @每日新闻(家庭号) ')

    // Live component test: typing ＠ opens popover, ArrowDown + Enter selects first, typing @ selects second (multi-select), IME Enter does not submit
    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const textarea = findByTestId(container, 'chat-composer-input')! as unknown as {
      value: string
      selectionStart: number
      selectionEnd: number
    }

    // Type full-width ＠
    act(() => {
      textarea.value = '＠'
      textarea.selectionStart = 1
      textarea.selectionEnd = 1
      invokeReactProp(textarea, 'onChange', { target: textarea })
    })
    const popover = findByTestId(container, 'group-mention-popover')
    expect(popover).toBeDefined()
    // Isolated secret-qwen must NEVER appear in popover
    expect(popover!.textContent).not.toContain('隔离私密Qwen')

    // IME composition start: Enter must NOT select or submit
    act(() => {
      invokeReactProp(textarea, 'onCompositionStart', {})
      invokeReactProp(textarea, 'onKeyDown', {
        key: 'Enter',
        shiftKey: false,
        keyCode: 229,
        nativeEvent: { isComposing: true },
        preventDefault: vi.fn()
      })
    })
    expect(sendMessage).not.toHaveBeenCalled()

    // Composition end, then ArrowDown + Enter selects Gemini Beta
    act(() => {
      invokeReactProp(textarea, 'onCompositionEnd', { currentTarget: textarea })
      invokeReactProp(textarea, 'onKeyDown', {
        key: 'ArrowDown',
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn()
      })
    })
    act(() => {
      invokeReactProp(textarea, 'onKeyDown', {
        key: 'Enter',
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn()
      })
    })
    expect(findByTestId(container, 'selected-mention-acc_work-gemini-beta')).toBeDefined()

    // Now type second @ for duplicate bot "每日新闻" -> click Home account option (multi-select + disambiguation)
    act(() => {
      textarea.value = `${textarea.value}@家庭号`
      textarea.selectionStart = textarea.value.length
      textarea.selectionEnd = textarea.value.length
      invokeReactProp(textarea, 'onChange', { target: textarea })
    })
    const homeOpt = findByTestId(container, 'group-mention-option-acc_home-news-home')!
    expect(homeOpt).toBeDefined()
    act(() => {
      clickNode(homeOpt)
    })
    expect(findByTestId(container, 'selected-mention-acc_work-gemini-beta')).toBeDefined()
    expect(findByTestId(container, 'selected-mention-acc_home-news-home')).toBeDefined()
  })

  it('Item 4: preserves independent per-conversation reading positions, locks scroll while reading history, and shows return-to-bottom button with unread count', () => {
    const { scopeKey, convDm, convGroup } = seedBatch1Workspace({ activeConv: 'dm' })
    const dmKey = `${scopeKey}::${convDm}`
    const groupKey = `${scopeKey}::${convGroup}`

    // Pre-seed independent reading positions for two conversations
    saveConversationReadingPosition(dmKey, { scrollTop: 120, atBottom: false })
    saveConversationReadingPosition(groupKey, { scrollTop: 480, atBottom: false })
    expect(getConversationReadingPosition(dmKey)?.scrollTop).toBe(120)
    expect(getConversationReadingPosition(groupKey)?.scrollTop).toBe(480)

    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const timeline = findByTestId(container, 'chat-message-timeline')! as unknown as {
      scrollTop: number
      scrollHeight: number
      clientHeight: number
    }
    timeline.scrollHeight = 1400
    timeline.clientHeight = 500
    timeline.scrollTop = 180

    // User scrolls up to read history -> Return-to-bottom button appears
    act(() => {
      invokeReactProp(timeline, 'onScroll', { currentTarget: timeline })
    })
    expect(findByTestId(container, 'scroll-to-bottom-btn')).toBeDefined()
    expect(getConversationReadingPosition(dmKey)?.atBottom).toBe(false)

    // New message arrives while user is scrolled up -> MUST NOT hijack scrollTop, MUST show unread count
    act(() => {
      const cur = useHubConnectionStore.getState().scopedData[scopeKey]!
      useHubConnectionStore.setState({
        scopedData: {
          ...useHubConnectionStore.getState().scopedData,
          [scopeKey]: {
            ...cur,
            messagesByConversationId: {
              ...cur.messagesByConversationId,
              [convDm]: [
                ...cur.messagesByConversationId[convDm]!,
                {
                  tenantId: 't-677',
                  messageId: 'm-new-arrival',
                  conversationId: convDm,
                  seq: 4,
                  authorId: 'hub-rhea677::gemini::acc_work::gemini-alpha',
                  authorKind: 'bot' as const,
                  authorDeviceId: 'hub-bot',
                  text: '新到达的一条回复',
                  version: 1,
                  status: 'active' as const,
                  createdAtMs: Date.now(),
                  updatedAtMs: Date.now()
                }
              ]
            }
          }
        }
      })
    })
    expect(timeline.scrollTop).toBe(180)
    expect(findByTestId(container, 'scroll-to-bottom-unread')?.textContent).toBe('1')

    // Click Return-to-bottom -> jumps to bottom & clears unread badge + unread divider
    expect(findByTestId(container, 'unread-messages-divider')).toBeDefined()
    const returnBtn = findByTestId(container, 'scroll-to-bottom-btn')!
    act(() => {
      clickNode(returnBtn)
    })
    expect(timeline.scrollTop).toBe(900)
    expect(findByTestId(container, 'scroll-to-bottom-btn')).toBeUndefined()
    expect(findByTestId(container, 'unread-messages-divider')).toBeUndefined()

    // Windowed rendering for 1000+ messages: renders bounded tail window instead of traversing all 1050 nodes
    act(() => {
      const cur = useHubConnectionStore.getState().scopedData[scopeKey]!
      const manyMsgs = Array.from({ length: 1050 }, (_, idx) => ({
        tenantId: 't-677',
        messageId: `m-bulk-${idx + 1}`,
        conversationId: convDm,
        seq: idx + 1,
        authorId: idx % 2 === 0 ? 'u-owner' : 'hub-rhea677::gemini::acc_work::gemini-alpha',
        authorKind: (idx % 2 === 0 ? 'human' : 'bot') as 'human' | 'bot',
        authorDeviceId: 'dev-web',
        text: `长历史消息 #${idx + 1}`,
        version: 1,
        status: 'active' as const,
        createdAtMs: Date.now() - (1050 - idx) * 1000,
        updatedAtMs: Date.now() - (1050 - idx) * 1000
      }))
      useHubConnectionStore.setState({
        scopedData: {
          ...useHubConnectionStore.getState().scopedData,
          [scopeKey]: {
            ...cur,
            messagesByConversationId: {
              ...cur.messagesByConversationId,
              [convDm]: manyMsgs
            }
          }
        }
      })
    })
    const bulkTimeline = findByTestId(container, 'chat-message-timeline')!
    expect(Number(bulkTimeline.getAttribute('data-total-count'))).toBe(1050)
    expect(Number(bulkTimeline.getAttribute('data-rendered-count'))).toBeLessThanOrEqual(120)
    expect(findByTestId(container, 'load-older-messages-btn')).toBeDefined()
  })

  it('Item 5: separates sidebar conversation menu from message context menu, enforces permission gating, and persists pin ordering', () => {
    const { scopeKey, convDm, convGroup } = seedBatch1Workspace({ activeConv: 'dm' })

    // Pin group conversation -> moves above DM in sidebar list & persists
    expect(isHubConversationPinned(scopeKey, convGroup)).toBe(false)
    const pinRes = togglePinHubConversationAction(convGroup)
    expect(pinRes).toEqual({ ok: true, pinned: true })
    expect(isHubConversationPinned(scopeKey, convGroup)).toBe(true)

    const { container: listContainer } = mount(createElement(BotList, { kindFilter: 'all' }))
    const rows = findAll(listContainer, (n) => (n.getAttribute('data-testid') ?? '').startsWith('hub-conv-row-'))
    expect(rows[0]?.getAttribute('data-testid')).toBe(`hub-conv-row-${convGroup}`)
    expect(findByTestId(listContainer, `hub-conv-pinned-icon-${convGroup}`)).toBeDefined()

    // Scoped Hub Bot appearance override persists per (hubId::accountId, routeKey) and stays isolated across accounts
    const botSeed = 'hub-rhea677::gemini::acc_work::gemini-alpha'
    setHubBotAppearance(scopeKey, botSeed, { avatarShape: 'star', avatarColor: 'mint' })
    expect(getHubBotAppearance(scopeKey, botSeed)).toMatchObject({ avatarShape: 'star', avatarColor: 'mint' })
    expect(getHubBotAppearance('hub-rhea677::acc_other', botSeed)).toBeUndefined()

    // Message context menu on own human message shows Copy, Reply, Edit, Recall, View Details
    const { container: pane } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const userBubble = findByTestId(findByTestId(pane, 'msg-m-user-1')!, 'msg-bubble-user')!
    act(() => {
      invokeReactProp(userBubble, 'onContextMenu', {
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        clientX: 200,
        clientY: 200
      })
    })
    expect(findByTestId(pane, 'message-context-menu')).toBeDefined()
    expect(findByTestId(pane, 'msg-ctx-copy')).toBeDefined()
    expect(findByTestId(pane, 'msg-ctx-reply')).toBeDefined()
    expect(findByTestId(pane, 'msg-ctx-edit')).toBeDefined()
    expect(findByTestId(pane, 'msg-ctx-delete')).toBeDefined()
    expect(findByTestId(pane, 'msg-ctx-inspect')).toBeDefined()

    // Message context menu on Bot message MUST NOT show Edit or Recall
    const botBubble = findByTestId(findByTestId(pane, 'msg-m-bot-1')!, 'msg-bubble-bot')!
    act(() => {
      invokeReactProp(botBubble, 'onContextMenu', {
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        clientX: 220,
        clientY: 260
      })
    })
    expect(findByTestId(pane, 'msg-ctx-copy')).toBeDefined()
    expect(findByTestId(pane, 'msg-ctx-edit')).toBeUndefined()
    expect(findByTestId(pane, 'msg-ctx-delete')).toBeUndefined()

    // Clicking View Details opens 4-tuple audit drawer
    act(() => {
      clickNode(findByTestId(pane, 'msg-ctx-inspect')!)
    })
    const detailDrawer = findByTestId(pane, 'message-detail-drawer')
    expect(detailDrawer).toBeDefined()
    expect(findByTestId(detailDrawer!, 'message-detail-route-tuple')?.textContent).toContain('gemini-alpha')

    // Read-only scope (no sync:write) hides Reply/Edit/Recall completely
    seedBatch1Workspace({ activeConv: 'dm', scopes: ['sync:read'] })
    const { container: roPane } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const roUserBubble = findByTestId(findByTestId(roPane, 'msg-m-user-1')!, 'msg-bubble-user')!
    act(() => {
      invokeReactProp(roUserBubble, 'onContextMenu', {
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        clientX: 100,
        clientY: 100
      })
    })
    expect(findByTestId(roPane, 'msg-ctx-copy')).toBeDefined()
    expect(findByTestId(roPane, 'msg-ctx-reply')).toBeUndefined()
    expect(findByTestId(roPane, 'msg-ctx-edit')).toBeUndefined()
    expect(findByTestId(roPane, 'msg-ctx-delete')).toBeUndefined()
    expect(convDm).toBeTruthy()
  })

  it('Item 6: hides raw protocol text bubbles, renders default-collapsed A -> B collab card with jump/audit, and does not pin completed delegations to bottom', () => {
    // Parser coverage for all internal protocol formats
    const parsedDirective = parseHubMessageContent('[[BOTARK_FRIEND_DM]]{"targets":["Gemini Beta"],"question":"查一下"}[[/BOTARK_FRIEND_DM]]')
    expect(parsedDirective.kind).toBe('collaboration_event')
    if (parsedDirective.kind === 'collaboration_event') {
      expect(parsedDirective.event.targetDisplayName).toBe('Gemini Beta')
      expect(parsedDirective.event.question).toBe('查一下')
    }
    expect(formatConversationPreviewText('[Delegation · Gemini Beta] 667')).toContain('[协作]')

    const { selectConversation, convDelegation } = seedBatch1Workspace({
      activeConv: 'dm',
      includeRawDelegationMsg: true
    })
    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

    // Raw `[Delegation · ...]` bubble must NOT be rendered as plain bubble
    expect(findByTestId(container, 'msg-m-proto-del')).toBeUndefined()
    const card = findByTestId(container, 'collab-event-card-m-proto-del')
    expect(card).toBeDefined()
    expect(card!.textContent).toContain('Gemini Alpha → Gemini Beta')
    expect(card!.textContent).toContain('已完成')
    // Default collapsed
    expect(findByTestId(container, 'collab-event-details-m-proto-del')).toBeUndefined()

    // Expand card -> reveals participants, core question, verbatim reply, jump button, and audit trail
    act(() => {
      clickNode(findByTestId(container, 'collab-event-toggle-m-proto-del')!)
    })
    const details = findByTestId(container, 'collab-event-details-m-proto-del')!
    expect(details).toBeDefined()
    expect(details.textContent).toContain('23 * 29 等于多少？')
    expect(details.textContent).toContain('23 × 29 = 667')
    expect(findByTestId(details, 'collab-event-audit-m-proto-del')?.textContent).toContain('aud-677-01')

    const jumpBtn = findByTestId(details, 'collab-event-jump-m-proto-del')!
    act(() => {
      clickNode(jumpBtn)
    })
    expect(selectConversation).toHaveBeenCalledWith(convDelegation)

    // Completed-only delegations must NOT stick to bottom inline bar
    seedBatch1Workspace({ activeConv: 'dm', completedDelegationOnly: true })
    const { container: donePane } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    expect(findByTestId(donePane, 'inline-collab-status')).toBeUndefined()
  })

  it('Item 7: exposes TS Hub runtime/buildCommit/updatedAt, separates Web vs Hub versions in About/Server panels, and preserves drafts & reading positions across update reload', async () => {
    // 1. TS Hub health payload exposes runtime: 'ts', buildCommit, updatedAt
    const store = new HubStore({
      hubId: 'hub-meta-test'
    })
    const server = new StandaloneHubServer({
      store,
      bootstrapToken: 'boot-meta-secret',
      hubId: 'hub-meta-test',
      buildCommit: 'ts77777',
      updatedAt: '2026-12-27T02:10:00.000Z'
    })
    const payload = server.getHealthPayload('0.27.0')
    expect(payload['runtime']).toBe('ts')
    expect(payload['buildCommit']).toBe('ts77777')
    expect(payload['updatedAt']).toBe('2026-12-27T02:10:00.000Z')

    // 2. GeneralSettingsSection separately renders Web build & Hub Rust/TS engine
    seedBatch1Workspace({ activeConv: 'dm', hubRuntime: 'rust' })
    const { container: settingsEl } = mount(
      createElement(GeneralSettingsSection, {
        active: true,
        navigationRevision: 1,
        activity: { busy: false, setBusy: vi.fn(), setError: vi.fn(), setHint: vi.fn() },
        cleaning: { current: false },
        onCleanupStart: vi.fn(),
        onCleanupSuccess: vi.fn(),
        onCleanupFinish: vi.fn()
      })
    )
    expect(findByTestId(settingsEl, 'settings-web-build-info')?.textContent).toContain('SHA')
    expect(findByTestId(settingsEl, 'settings-hub-build-info')?.textContent).toContain('Rust Hub')
    expect(findByTestId(settingsEl, 'settings-hub-build-info')?.textContent).toContain('abc1234')

    // 3. checkWebBuildUpdate detects SHA change with Cache-Control: no-store
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.cache).toBe('no-store')
      return new Response(
        JSON.stringify({ appVersion: '0.27.0', buildCommit: 'new9999', builtAt: '2026-12-27T03:00:00.000Z' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    })
    const updateCheck = await checkWebBuildUpdate({
      current: { appVersion: '0.27.0', buildCommit: 'old1111', builtAt: '2026-12-27T01:00:00.000Z' },
      fetchImpl: mockFetch as unknown as typeof fetch
    })
    expect(updateCheck.checked).toBe(true)
    expect(updateCheck.hasUpdate).toBe(true)
    expect(updateCheck.remote?.buildCommit).toBe('new9999')

    // 4. Drafts & reading positions survive reload persistence
    setPersistedComposerDraft('hub-rhea677::acc_work::conv_dm_alpha', '待发送的未完成草稿')
    saveConversationReadingPosition('hub-rhea677::acc_work::conv_dm_alpha', { scrollTop: 333, atBottom: false })
    persistAllClientStateBeforeReload()
    expect(getPersistedComposerDraft('hub-rhea677::acc_work::conv_dm_alpha')).toBe('待发送的未完成草稿')
    expect(getConversationReadingPosition('hub-rhea677::acc_work::conv_dm_alpha')?.scrollTop).toBe(333)
    clearPersistedComposerDraftsForTests()
    clearReadingPositionsForTests()
  })

  it('Item 8: shared CollapsibleSection persists state, highlights active Hub, keeps exception visible when collapsed, and never alters Hub connection', () => {
    seedBatch1Workspace({ activeConv: 'dm' })
    const disconnectSpy = vi.spyOn(useHubConnectionStore.getState(), 'disconnectActive')

    // Standalone primitive persistence + reduced-motion + aria-expanded/controls + exception visibility
    const { container: prim } = mount(
      createElement(
        CollapsibleSection,
        {
          id: 'test-sec-1',
          title: '测试分区',
          defaultOpen: true,
          exceptionSummary: createElement('span', null, '离线异常')
        },
        createElement('p', null, '主体内容')
      )
    )
    const toggle = findByTestId(prim, 'collapsible-toggle-test-sec-1')!
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.getAttribute('aria-controls')).toBeTruthy()
    expect(findByTestId(prim, 'collapsible-body-test-sec-1')?.getAttribute('class')).toContain(
      'motion-reduce:transition-none'
    )

    act(() => {
      clickNode(toggle)
    })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(getCollapsibleSectionOpen('test-sec-1', true)).toBe(false)
    // Exception summary stays visible even while collapsed!
    expect(findByTestId(prim, 'collapsible-exception-test-sec-1')?.textContent).toContain('离线异常')

    // ServerConnectionPanel uses CollapsibleSection: highlights active Hub, keeps offline exception visible when collapsed, never disconnects WS
    const { container: srv } = mount(createElement(ServerConnectionPanel))
    const activeCard = findByTestId(srv, 'server-card-hub-rhea677')!
    expect(activeCard.getAttribute('data-active-hub')).toBe('true')
    expect(findByTestId(activeCard, 'active-hub-badge-hub-rhea677')?.textContent).toContain('当前激活 Hub')

    // Collapse active Hub card -> pure UI state, WS stays connected & disconnectActive NOT called
    const activeToggle = findByTestId(srv, 'collapsible-toggle-hub-server:hub-rhea677')!
    act(() => {
      clickNode(activeToggle)
    })
    expect(activeToggle.getAttribute('aria-expanded')).toBe('false')
    expect(useHubConnectionStore.getState().wsStatus).toBe('connected')
    expect(disconnectSpy).not.toHaveBeenCalled()

    // Collapse offline Backup Hub card -> exception badge ("已离线") stays visible in header!
    const backupToggle = findByTestId(srv, 'collapsible-toggle-hub-server:hub-backup-offline')!
    act(() => {
      clickNode(backupToggle)
    })
    expect(backupToggle.getAttribute('aria-expanded')).toBe('false')
    expect(findByTestId(srv, 'collapsible-exception-hub-server:hub-backup-offline')?.textContent).toContain('已离线')
  })

  it('Item 9: Bot rename syncs instantaneously across DM/Group/Sidebar/Inspector/@mentions, preserves custom DM titles, rolls back on failure, and enforces cross-account isolation', async () => {
    // 1. TS Hub backend: registerBot updates participants[].displayName + non-customized DM title, preserves titleCustomized, emits workspace events
    const hubStore = new HubStore({ hubId: 'hub-rename-ts' })
    const workCtx = { tenantId: 't-ren', accountId: 'acc_work', actorId: 'u-work', deviceId: 'dev-1' }
    const homeCtx = { tenantId: 't-ren', accountId: 'acc_home', actorId: 'u-home', deviceId: 'dev-2' }

    hubStore.setAccountCollaborationPolicy(workCtx, {
      accountId: 'acc_work',
      accountAlias: '工作号',
      providerId: 'gemini',
      workspaceMode: 'isolated_account',
      revision: 'r1',
      idempotencyKey: 'p-w'
    })
    hubStore.setAccountCollaborationPolicy(homeCtx, {
      accountId: 'acc_home',
      accountAlias: '家庭号',
      providerId: 'gemini',
      workspaceMode: 'isolated_account',
      revision: 'r1',
      idempotencyKey: 'p-h'
    })

    const workBot = hubStore.registerBot(workCtx, {
      providerId: 'gemini',
      botId: 'shared-bot-id',
      displayName: '旧名助手',
      locality: 'cloud_bot'
    })
    const homeBot = hubStore.registerBot(homeCtx, {
      providerId: 'gemini',
      botId: 'shared-bot-id',
      displayName: '旧名助手',
      locality: 'cloud_bot'
    })

    const dmAuto = hubStore.createConversation(workCtx, {
      kind: 'dm',
      title: '旧名助手',
      participants: [
        { participantId: 'u-work', kind: 'human', role: 'owner', displayName: 'Work' },
        { participantId: workBot.routeKey, kind: 'bot', role: 'bot', displayName: '旧名助手', route: workBot.route }
      ]
    }).data
    const dmCustom = hubStore.createConversation(workCtx, {
      kind: 'dm',
      title: '旧名助手',
      participants: [
        { participantId: 'u-work', kind: 'human', role: 'owner', displayName: 'Work' },
        { participantId: workBot.routeKey, kind: 'bot', role: 'bot', displayName: '旧名助手', route: workBot.route }
      ]
    }).data
    // User explicitly customizes dmCustom title -> sets titleCustomized: true
    hubStore.updateConversation(workCtx, dmCustom.conversationId, { title: '我的专属项目私聊' })

    const dmHome = hubStore.createConversation(homeCtx, {
      kind: 'dm',
      title: '旧名助手',
      participants: [
        { participantId: 'u-home', kind: 'human', role: 'owner', displayName: 'Home' },
        { participantId: homeBot.routeKey, kind: 'bot', role: 'bot', displayName: '旧名助手', route: homeBot.route }
      ]
    }).data

    const broadcasts: Array<{ accountId: string; type: string }> = []
    hubStore.onWorkspaceEvent((ev) => broadcasts.push({ accountId: ev.accountId, type: ev.event.type }))

    // Rename workBot -> auto DM updates, custom DM stays preserved, home account's same-name bot stays untouched!
    hubStore.registerBot(workCtx, {
      providerId: 'gemini',
      botId: 'shared-bot-id',
      displayName: '架构总顾问',
      locality: 'cloud_bot'
    })

    const workPreviews = hubStore.listConversationPreviews(workCtx)
    const pAuto = workPreviews.find((p) => p.conversationId === dmAuto.conversationId)!
    const pCustom = workPreviews.find((p) => p.conversationId === dmCustom.conversationId)!
    expect(pAuto.title).toBe('架构总顾问')
    expect(pAuto.primaryBotRoute?.botId).toBe('shared-bot-id')
    expect(pAuto.titleCustomized).toBeUndefined()
    expect(pCustom.title).toBe('我的专属项目私聊')
    expect(pCustom.titleCustomized).toBe(true)

    const homePreviews = hubStore.listConversationPreviews(homeCtx)
    expect(homePreviews.find((p) => p.conversationId === dmHome.conversationId)?.title).toBe('旧名助手')
    expect(broadcasts.some((b) => b.accountId === 'acc_work' && b.type === 'bot.updated')).toBe(true)
    expect(broadcasts.some((b) => b.accountId === 'acc_work' && b.type === 'conversation.updated')).toBe(true)

    // 2. Frontend Store optimistic projection + rollback on failure + zero-refresh UI sync across all surfaces
    const { scopeKey, convDm, convGroup } = seedBatch1Workspace({ activeConv: 'group' })
    const alphaRoute = { hubId: 'hub-rhea677', providerId: 'gemini' as const, accountId: 'acc_work', botId: 'gemini-alpha' }

    // Seed connector & active run
    act(() => {
      const cur = useHubConnectionStore.getState().scopedData[scopeKey]!
      useHubConnectionStore.setState({
        scopedData: {
          ...useHubConnectionStore.getState().scopedData,
          [scopeKey]: {
            ...cur,
            connectors: [
              {
                id: 'conn-alpha',
                connectorId: 'conn-alpha',
                providerId: 'gemini',
                accountId: 'acc_work',
                botId: 'gemini-alpha',
                alias: 'Gemini Alpha',
                locality: 'hub_cloud_connector',
                state: 'ready',
                hasCredential: true
              }
            ]
          }
        },
        activeBotRunsByConversationId: {
          [convGroup]: [
            {
              requestId: 'run-alpha-1',
              conversationId: convGroup,
              botRouteKey: 'hub-rhea677::gemini::acc_work::gemini-alpha',
              botDisplayName: 'Gemini Alpha',
              providerId: 'gemini',
              phase: 'thinking',
              startedAtMs: Date.now()
            }
          ]
        }
      })
    })

    const { container: listEl } = mount(createElement(BotList, { kindFilter: 'all' }))
    const { container: groupPane } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const { container: inspEl } = mount(createElement(HubConversationInspector))

    // Failure case -> optimistic update MUST roll back cleanly to "Gemini Alpha"
    const failFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, code: 'UPSTREAM_500', message: '服务端写入失败' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      })
    )
    const failRes = await act(async () =>
      useHubConnectionStore.getState().renameHubBotConnector({
        connectorId: 'conn-alpha',
        route: alphaRoute,
        nextDisplayName: '会被回滚的新名字'
      })
    )
    expect(failRes.ok).toBe(false)
    expect(listEl.textContent).toContain('Gemini Alpha')
    expect(listEl.textContent).not.toContain('会被回滚的新名字')
    expect(useHubConnectionStore.getState().activeBotRunsByConversationId[convGroup]?.[0]?.botDisplayName).toBe('Gemini Alpha')
    failFetch.mockRestore()

    // Success case -> instantaneously syncs BotList DM title, group message author name, Inspector member list, active run, and @ candidates without reload!
    const okFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/connectors/conn-alpha/config')) {
        return new Response(
          JSON.stringify({
            ok: true,
            connector: {
              id: 'conn-alpha',
              connectorId: 'conn-alpha',
              providerId: 'gemini',
              accountId: 'acc_work',
              botId: 'gemini-alpha',
              alias: '星辰架构师',
              locality: 'hub_cloud_connector',
              state: 'ready',
              hasCredential: true
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({ ok: true, previews: [], bots: [], nodes: [], delegations: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    })
    // Prevent background syncActiveHub from overwriting our test seed with empty mock
    const syncSpy = vi.spyOn(useHubConnectionStore.getState(), 'syncActiveHub').mockResolvedValue()

    const okRes = await act(async () =>
      useHubConnectionStore.getState().renameHubBotConnector({
        connectorId: 'conn-alpha',
        route: alphaRoute,
        nextDisplayName: '星辰架构师'
      })
    )
    expect(okRes.ok).toBe(true)
    expect(listEl.textContent).toContain('星辰架构师')
    expect(findByTestId(findByTestId(groupPane, 'msg-gm-bot-unique')!, 'msg-author-name')?.textContent).toBe('星辰架构师')
    expect(inspEl.textContent).toContain('星辰架构师')
    expect(useHubConnectionStore.getState().activeBotRunsByConversationId[convGroup]?.[0]?.botDisplayName).toBe('星辰架构师')
    // Historical 4-tuple stays immutable
    expect(findByTestId(groupPane, 'msg-gm-bot-unique')?.getAttribute('data-bot-route-key')).toBe(
      'hub-rhea677::gemini::acc_work::gemini-alpha'
    )

    // Custom user-renamed DM title MUST remain preserved after subsequent Bot rename
    await act(async () => {
      await renameHubConversationAction(convDm, '我的自定义私聊名')
    })
    await act(async () => {
      await useHubConnectionStore.getState().renameHubBotConnector({
        connectorId: 'conn-alpha',
        route: alphaRoute,
        nextDisplayName: '星辰架构师v2'
      })
    })
    expect(listEl.textContent).toContain('我的自定义私聊名')

    okFetch.mockRestore()
    syncSpy.mockRestore()
  })
})
