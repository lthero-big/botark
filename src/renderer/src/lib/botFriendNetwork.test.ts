import { testDoc, clickNode, findAll } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  HubAccountCollaborationPolicy,
  HubBotDirectoryItem,
  WorkspaceContactGrant
} from '@shared/hub/types'
import {
  composeMinimalDelegationPayload,
  evaluateDelegationSafety,
  resolveDiscoverableFriends,
  toDelegationTraceView
} from '@/lib/botFriendNetwork'
import { FriendDelegationBar } from '@/components/hub-client/FriendDelegationBar'
import type { HubDelegationView } from '@/services/hubClient'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore
} from '@/store/hubConnectionStore'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

const HUB_ID = 'hub-152'
const ACC_A = 'acc_main'
const ACC_B = 'acc_partner'

const SHARED_POLICY: HubAccountCollaborationPolicy = {
  hubId: HUB_ID,
  tenantId: 'tenant-1',
  accountId: ACC_A,
  accountAlias: '研发主号',
  providerId: 'gemini',
  ownerId: 'lab_tester',
  collaborationMode: 'shared_workspace',
  workspaceMode: 'shared_workspace',
  workspaceId: 'ws-boardroom',
  revision: 'rev-1',
  denied: [],
  updatedAtMs: 1_700_000_000_000
}

const ISOLATED_POLICY: HubAccountCollaborationPolicy = {
  ...SHARED_POLICY,
  collaborationMode: 'isolated_account',
  workspaceMode: 'isolated_account',
  workspaceId: undefined
}

const SAMPLE_BOTS: readonly HubBotDirectoryItem[] = [
  {
    route: { hubId: HUB_ID, providerId: 'gemini', accountId: ACC_A, botId: 'bot-gemini-1' },
    routeKey: `${HUB_ID}::gemini::${ACC_A}::bot-gemini-1`,
    tenantId: 'tenant-1',
    providerId: 'gemini',
    displayName: 'Architect',
    accountAlias: '研发主号',
    locality: 'cloud_bot',
    onlineStatus: 'online',
    capabilities: ['analysis'],
    acceptsDelegation: true,
    enabled: true,
    disambiguationLabel: 'Architect · 研发主号',
    collaborationMode: 'shared_workspace',
    workspaceId: 'ws-boardroom'
  },
  {
    route: { hubId: HUB_ID, providerId: 'grok', accountId: ACC_B, botId: 'bot-grok-1' },
    routeKey: `${HUB_ID}::grok::${ACC_B}::bot-grok-1`,
    tenantId: 'tenant-1',
    providerId: 'grok',
    displayName: 'Architect',
    accountAlias: '合作号',
    locality: 'cloud_bot',
    onlineStatus: 'online',
    capabilities: ['coding'],
    acceptsDelegation: true,
    enabled: true,
    disambiguationLabel: 'Architect · 合作号',
    collaborationMode: 'shared_workspace',
    workspaceId: 'ws-boardroom'
  }
]

const SAMPLE_GRANTS: readonly WorkspaceContactGrant[] = [
  {
    grantId: 'grant-1',
    workspace: 'ws-boardroom',
    source: SAMPLE_BOTS[0]!.route,
    target: SAMPLE_BOTS[1]!.route,
    actions: ['DIRECTORY', 'MESSAGE', 'GROUP', 'DELEGATE'],
    expiresAtMs: 1_800_000_000_000,
    botDisplayName: 'Architect',
    sourceName: 'Architect',
    sourceRevision: 'rev-1',
    targetRevision: 'rev-1'
  }
]

let roots: Array<{ root: Root; container: ReturnType<typeof testDoc.createElement> }> = []

function mount(el: ReturnType<typeof createElement>) {
  const container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  act(() => {
    root.render(el)
  })
  roots.push({ root, container })
  return container
}

describe('RHEA-654 #14 Discoverable Bot Friend Network & Controlled Delegation', () => {
  afterEach(() => {
    for (const entry of roots) {
      act(() => {
        entry.root.unmount()
      })
      entry.container.parentNode?.removeChild(entry.container)
    }
    roots = []
  })

  it('discovers mutual friends in shared_workspace and strictly hides cross-account bots in isolated_account', () => {
    const shared = resolveDiscoverableFriends({
      currentAccountId: ACC_A,
      policy: SHARED_POLICY,
      bots: SAMPLE_BOTS,
      workspaceContacts: SAMPLE_GRANTS,
      currentBotRouteKey: SAMPLE_BOTS[0]!.routeKey
    })
    expect(shared.friends).toHaveLength(2)
    expect(shared.hiddenCrossAccountCount).toBe(0)
    expect(shared.activeGrantCount).toBe(1)
    expect(shared.friends[0]!.isSelf).toBe(true)
    expect(shared.friends[1]!.isSelf).toBe(false)
    expect(shared.friends[1]!.isDuplicateName).toBe(true)
    expect(shared.friends[1]!.relationship).toBe('explicit_contact_grant')
    expect(shared.friends[1]!.canDelegate).toBe(true)

    const isolated = resolveDiscoverableFriends({
      currentAccountId: ACC_A,
      policy: ISOLATED_POLICY,
      bots: SAMPLE_BOTS,
      workspaceContacts: [],
      currentBotRouteKey: SAMPLE_BOTS[0]!.routeKey
    })
    expect(isolated.friends).toHaveLength(1)
    expect(isolated.friends[0]!.bot.route.accountId).toBe(ACC_A)
    expect(isolated.hiddenCrossAccountCount).toBe(1)
  })

  it('enforces isolated_account, self-loop, max-depth, duplicate, and secret-leak guards', () => {
    const now = 1_700_000_050_000
    const existing: HubDelegationView[] = [
      {
        delegationId: 'delg-prev-1',
        hubId: HUB_ID,
        sourceConversationId: 'conv-dm-1',
        delegationConversationId: 'conv-delg-1',
        callerAccountId: ACC_A,
        callerActorId: 'lab_tester',
        targetRoute: SAMPLE_BOTS[1]!.route,
        targetRouteKey: SAMPLE_BOTS[1]!.routeKey,
        targetDisplayName: 'Architect',
        targetAccountAlias: '合作号',
        targetProviderId: 'grok',
        locality: 'cloud_bot',
        instruction: '帮我复核架构方案',
        status: 'completed',
        replyText: '已复核完毕：推荐采用单一 AppShell 与最小上下文增量委派。',
        createdAtMs: now - 5_000,
        updatedAtMs: now - 2_000
      }
    ]

    // 1. Isolated account cross-account blocked
    const isolatedCheck = evaluateDelegationSafety({
      currentAccountId: ACC_A,
      policy: ISOLATED_POLICY,
      sourceConversationId: 'conv-dm-1',
      targetRoute: SAMPLE_BOTS[1]!.route,
      instruction: '新的安全审查请求',
      existingDelegations: [],
      nowMs: now
    })
    expect(isolatedCheck.allowed).toBe(false)
    if (!isolatedCheck.allowed) expect(isolatedCheck.code).toBe('ISOLATED_ACCOUNT_DENIED')

    // 2. Self-delegation loop blocked
    const selfCheck = evaluateDelegationSafety({
      currentAccountId: ACC_A,
      policy: SHARED_POLICY,
      sourceConversationId: 'conv-dm-1',
      sourceBotRouteKey: SAMPLE_BOTS[0]!.routeKey,
      targetRoute: SAMPLE_BOTS[0]!.route,
      instruction: '自己委派给自己',
      existingDelegations: [],
      nowMs: now
    })
    expect(selfCheck.allowed).toBe(false)
    if (!selfCheck.allowed) expect(selfCheck.code).toBe('SELF_DELEGATION_BLOCKED')

    // 3. Max depth loop guard
    const depthCheck = evaluateDelegationSafety({
      currentAccountId: ACC_A,
      policy: SHARED_POLICY,
      sourceConversationId: 'conv-dm-1',
      targetRoute: SAMPLE_BOTS[1]!.route,
      instruction: '深层嵌套委派',
      existingDelegations: [],
      currentDepth: 4,
      maxDepth: 3,
      nowMs: now
    })
    expect(depthCheck.allowed).toBe(false)
    if (!depthCheck.allowed) expect(depthCheck.code).toBe('MAX_DEPTH_EXCEEDED')

    // 4. Duplicate delegation blocked within window
    const dupCheck = evaluateDelegationSafety({
      currentAccountId: ACC_A,
      policy: SHARED_POLICY,
      sourceConversationId: 'conv-dm-1',
      targetRoute: SAMPLE_BOTS[1]!.route,
      instruction: '帮我复核架构方案',
      existingDelegations: existing,
      nowMs: now
    })
    expect(dupCheck.allowed).toBe(false)
    if (!dupCheck.allowed) expect(dupCheck.code).toBe('DUPLICATE_DELEGATION')

    // 5. Accidental API key / Bearer token leak blocked
    const secretCheck = evaluateDelegationSafety({
      currentAccountId: ACC_A,
      policy: SHARED_POLICY,
      sourceConversationId: 'conv-dm-1',
      targetRoute: SAMPLE_BOTS[1]!.route,
      instruction: '请使用 Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 请求接口',
      existingDelegations: [],
      nowMs: now
    })
    expect(secretCheck.allowed).toBe(false)
    if (!secretCheck.allowed) expect(secretCheck.code).toBe('SECRET_LEAK_BLOCKED')

    // 6. Clean request allowed with deterministic idempotencyKey
    const okCheck = evaluateDelegationSafety({
      currentAccountId: ACC_A,
      policy: SHARED_POLICY,
      sourceConversationId: 'conv-dm-1',
      sourceBotRouteKey: SAMPLE_BOTS[0]!.routeKey,
      targetRoute: SAMPLE_BOTS[1]!.route,
      instruction: '请对比 T1 云端连接器与 T4 桌面节点延迟',
      existingDelegations: existing,
      nowMs: now
    })
    expect(okCheck.allowed).toBe(true)
    if (okCheck.allowed) expect(okCheck.idempotencyKey).toMatch(/^delg_/)

    // Minimal payload truncation + trace lossless reply mapping
    const payload = composeMinimalDelegationPayload({
      instruction: '请评估风险',
      quotedSnippet: 'A'.repeat(400)
    })
    expect(payload.length).toBeLessThan(280)

    const trace = toDelegationTraceView(existing[0]!, { id: 'u1', name: 'Lab Tester' })
    expect(trace.targets[0]!.rawReply).toContain('单一 AppShell')
    expect(trace.targets[0]!.traceConversationId).toBe('conv-delg-1')
  })

  it('renders FriendDelegationBar inside a DM with discoverable shared_workspace friends and blocks cross-account in isolated_account', () => {
    const scopeKey = makeHubScopeKey(HUB_ID, ACC_A)
    const scopedShared = {
      ...createEmptyScopedHubData(HUB_ID, ACC_A),
      activeConversationId: 'conv-dm-1',
      policy: SHARED_POLICY,
      bots: SAMPLE_BOTS,
      workspaceContacts: SAMPLE_GRANTS
    }

    useHubConnectionStore.setState({
      profiles: [
        {
          id: 'prof-152',
          displayName: 'Lab Hub 152',
          endpointUrl: 'http://127.0.0.1:18842',
          wsUrl: 'ws://127.0.0.1:18842/ws',
          hubId: HUB_ID,
          hubVersion: '0.27.0',
          protocolVersion: '1',
          minClientVersion: '0.27.0',
          compatibility: null,
          latencyMs: 10,
          serverTimeMs: Date.now(),
          clockOffsetMs: 0,
          tlsEnabled: false,
          userAuthEnabled: true,
          connectionState: 'connected',
          lastError: null,
          lastProbedAtMs: Date.now(),
          accounts: [
            {
              accountId: ACC_A,
              tenantId: 'tenant-1',
              ownerId: 'lab_tester',
              deviceId: 'dev-1',
              deviceName: 'Chrome Web',
              deviceKeyFingerprint: 'fp-1',
              sessionId: 'sess-1',
              accessToken: 'tok',
              refreshToken: 'ref',
              accessExpiresAtMs: Date.now() + 600_000,
              refreshExpiresAtMs: Date.now() + 3_600_000,
              scopes: ['conversations:read', 'delegation:invoke'],
              pairedAtMs: Date.now()
            }
          ]
        }
      ],
      activeProfileId: 'prof-152',
      activeAccountId: ACC_A,
      scopedData: { [scopeKey]: scopedShared }
    })

    const sharedContainer = mount(
      createElement(FriendDelegationBar, {
        sourceConversationId: 'conv-dm-1',
        currentBotRouteKey: SAMPLE_BOTS[0]!.routeKey
      })
    )
    // Default collapsed quiet trigger (RHEA-657 unslop-ui design)
    expect(sharedContainer.textContent).toContain('手动协作')
    const toggleBtn = findAll(
      sharedContainer,
      (n) => n.getAttribute('data-testid') === 'toggle-friend-picker-btn'
    )[0]
    expect(toggleBtn).toBeDefined()

    // Expand friend picker -> cross-account friend visible with disambiguation alias
    act(() => {
      clickNode(toggleBtn!)
    })
    expect(
      findAll(sharedContainer, (n) => n.getAttribute('data-testid') === 'friend-network-picker')
    ).toHaveLength(1)
    expect(sharedContainer.textContent).toContain('Architect')
    expect(sharedContainer.textContent).toContain('合作号')
    expect(
      findAll(sharedContainer, (n) => n.getAttribute('data-testid') === `picker-friend-${ACC_B}-bot-grok-1`)
    ).toHaveLength(1)

    // Switch policy to isolated_account -> cross-account friend disappears immediately!
    act(() => {
      useHubConnectionStore.setState({
        scopedData: {
          [scopeKey]: {
            ...scopedShared,
            policy: ISOLATED_POLICY,
            workspaceContacts: []
          }
        }
      })
    })
    expect(
      findAll(sharedContainer, (n) => n.getAttribute('data-testid') === `picker-friend-${ACC_B}-bot-grok-1`)
    ).toHaveLength(0)
    expect(
      findAll(sharedContainer, (n) => n.getAttribute('data-testid') === 'friend-bar-isolated-pill')
    ).toHaveLength(1)
    expect(sharedContainer.textContent).toContain('隔离账号')
    expect(sharedContainer.textContent).toContain('当前为隔离账号，跨账号 Bot 不可见。')
  })
})
