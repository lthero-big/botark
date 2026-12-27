import { testDoc, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FriendCollabRun } from '@shared/hub/friendCollab'
import type { BotRouteTuple } from '@shared/hub/types'
import { FriendCollabRunCard } from '@/components/hub-client/FriendCollabUI'
import {
  clearLunaChatDraftsForTests,
  clearLunaReadingPositionsForTests,
  LunaChatPane
} from '@/components/hub-client/LunaChatPane'
import { clearCollapsibleStateForTests } from '@/components/ui/CollapsibleSection'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore,
  type HubServerProfile
} from '@/store/hubConnectionStore'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

const HUB_ID = 'hub_rhea712_qa'
const ACCOUNT_ID = 'acct_qa_main'
const CONV_GROUP = 'conv_01a2b788-0000-7000-8000-000000000712'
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

const mountedContainers: Array<{ root: Root; el: ReturnType<typeof testDoc.createElement> }> = []

function mount(node: React.ReactElement) {
  const container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  mountedContainers.push({ root, el: container })
  act(() => {
    root.render(node)
  })
  return { container, root }
}

function seedGroupHub() {
  const profile: HubServerProfile = {
    id: 'srv_rhea712_qa',
    displayName: 'RHEA712 QA Hub',
    endpointUrl: 'http://127.0.0.1:41712',
    wsUrl: 'ws://127.0.0.1:41712/api/hub/v1/ws',
    hubId: HUB_ID,
    hubVersion: '0.27.1',
    hubRuntime: 'rust',
    protocolVersion: '1',
    minClientVersion: '0.27.0',
    compatibility: null,
    latencyMs: 3,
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
        ownerId: 'usr_qa_main',
        deviceId: 'dev_qa_712',
        deviceName: 'RHEA712 QA',
        deviceKeyFingerprint: 'fp_712',
        sessionId: 'sess_712',
        accessToken: 'tok_qa_712',
        refreshToken: 'ref_qa_712',
        accessExpiresAtMs: Date.now() + 600_000,
        refreshExpiresAtMs: Date.now() + 86_400_000,
        scopes: ['sync:read', 'sync:write', 'attachment:read'],
        pairedAtMs: Date.now(),
        authMode: 'user_password'
      }
    ]
  }
  const scopeKey = makeHubScopeKey(HUB_ID, ACCOUNT_ID)
  const baseScope = createEmptyScopedHubData(HUB_ID, ACCOUNT_ID)
  const scoped = {
    ...baseScope,
    activeConversationId: CONV_GROUP,
    collabSupported: true,
    previews: [
      {
        conversationId: CONV_GROUP,
        title: 'QA 协作评审群（长名称窄屏边界回归）',
        kind: 'group' as const,
        surface: 'inbox' as const,
        unreadCount: 0,
        pinned: false,
        lastVisibleSeq: 1,
        lastActivityAtMs: Date.now(),
        lastMessagePreview: 'ready'
      }
    ],
    conversationsById: {
      [CONV_GROUP]: {
        conversationId: CONV_GROUP,
        tenantId: 'tenant_default',
        hubId: HUB_ID,
        accountId: ACCOUNT_ID,
        createdBy: 'usr_qa_main',
        latestSeq: 1,
        title: 'QA 协作评审群（长名称窄屏边界回归）',
        kind: 'group' as const,
        surface: 'inbox' as const,
        groupMode: 'manual' as const,
        maxTurns: 12,
        createdAtMs: Date.now() - 10_000,
        updatedAtMs: Date.now(),
        participants: [
          {
            participantId: 'usr_qa_main',
            kind: 'human' as const,
            role: 'owner' as const,
            displayName: 'QA Main',
            joinedAtMs: Date.now() - 10_000
          },
          {
            participantId: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_alpha`,
            kind: 'bot' as const,
            role: 'bot' as const,
            displayName: 'Gemini Alpha',
            accountAlias: '主研发账号',
            route: ROUTE_A,
            joinedAtMs: Date.now() - 10_000
          },
          {
            participantId: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_beta`,
            kind: 'bot' as const,
            role: 'bot' as const,
            displayName: 'Gemini Beta',
            accountAlias: '设计体验账号',
            route: ROUTE_B,
            joinedAtMs: Date.now() - 10_000
          }
        ]
      }
    },
    messagesByConversationId: {
      [CONV_GROUP]: []
    }
  }
  useHubConnectionStore.setState({
    profiles: [profile],
    activeProfileId: 'srv_rhea712_qa',
    activeAccountId: ACCOUNT_ID,
    scopedData: { [scopeKey]: scoped }
  })
}

describe('RHEA-712 real-browser responsive & narrow-viewport layout regressions', () => {
  beforeEach(() => {
    clearCollapsibleStateForTests()
    clearLunaChatDraftsForTests()
    clearLunaReadingPositionsForTests()
    seedGroupHub()
  })

  afterEach(() => {
    while (mountedContainers.length > 0) {
      const item = mountedContainers.pop()!
      act(() => item.root.unmount())
      if (item.el.parentNode) item.el.parentNode.removeChild(item.el)
    }
  })

  it('uses collision-free adaptive header grid when inspector is open or on mobile, and symmetric xl grid when inspector is closed', () => {
    const withInspector = mount(
      createElement(LunaChatPane, { viewport: 'desktop', inspectorOpen: true })
    )
    const headerWithInspector = findByTestId(withInspector.container, 'luna-chat-header')!
    const clsOpen = headerWithInspector.getAttribute('class') ?? ''
    expect(clsOpen).toContain('grid-cols-[auto_minmax(0,1fr)_auto]')
    expect(clsOpen).not.toContain('xl:grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)]')
    expect(clsOpen).not.toContain('grid-cols-[40px_minmax(0,1fr)_40px]')

    const withoutInspector = mount(
      createElement(LunaChatPane, { viewport: 'desktop', inspectorOpen: false })
    )
    const headerWithoutInspector = findByTestId(withoutInspector.container, 'luna-chat-header')!
    const clsClosed = headerWithoutInspector.getAttribute('class') ?? ''
    expect(clsClosed).toContain('grid-cols-[auto_minmax(0,1fr)_auto]')
    expect(clsClosed).toContain('xl:grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)]')
  })

  it('uses a concise single-line composer placeholder on mobile narrow viewports to prevent line-2 vertical clipping', () => {
    const mobileView = mount(createElement(LunaChatPane, { viewport: 'mobile' }))
    const mobileInput = findByTestId(mobileView.container, 'chat-composer-input')!
    const mobilePlaceholder = mobileInput.getAttribute('placeholder') ?? ''
    expect(mobilePlaceholder).toBe('发消息，@ 提及或 / 模板…')
    expect(mobilePlaceholder.length).toBeLessThanOrEqual(16)

    const desktopView = mount(createElement(LunaChatPane, { viewport: 'desktop' }))
    const desktopInput = findByTestId(desktopView.container, 'chat-composer-input')!
    const desktopPlaceholder = desktopInput.getAttribute('placeholder') ?? ''
    expect(desktopPlaceholder).toContain('粘贴或拖拽附件')
  })

  it('allows FriendCollabRunCard header title to wrap cleanly on 390px narrow viewports without right-edge clipping', () => {
    const run: FriendCollabRun = {
      runId: 'fcr_01a2b788-0000-7000-8000-000000000712',
      tenantId: 'tenant_default',
      hubId: HUB_ID,
      collabThreadId: 'cth_01a2b788-0000-7000-8000-000000000712',
      collabScopeKey: 'a'.repeat(64),
      correlationId: 'corr_712',
      sourceConversationId: CONV_GROUP,
      sourceMessageId: 'msg_712',
      callerRoute: ROUTE_A,
      callerRouteKey: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_alpha`,
      callerDisplayName: 'Gemini Alpha',
      targetRoute: ROUTE_B,
      targetRouteKey: `${HUB_ID}::gemini::${ACCOUNT_ID}::bot_beta`,
      targetDisplayName: 'Gemini Beta',
      targetAccountAlias: 'Lab 主账号',
      initiatedByActorId: 'usr_qa_main',
      topicKey: 'default',
      turnIndex: 4,
      state: 'completed',
      stageLabel: 'completed',
      idempotencyKey: 'idem_712',
      dedupKey: 'b'.repeat(64),
      retryable: false,
      coreQuestion: '37×19 等于多少',
      createdAtMs: Date.now() - 1500,
      startedAtMs: Date.now() - 1200,
      updatedAtMs: Date.now() - 100,
      completedAtMs: Date.now() - 100
    }
    const { container } = mount(createElement(FriendCollabRunCard, { run }))
    const toggle = findByTestId(container, `collab-run-card-toggle-${run.runId}`)!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    const spans = findAll(toggle, (n) => n.tagName === 'SPAN')
    const classes = spans.map((s) => s.getAttribute('class') ?? '').join(' ')
    expect(classes).toContain('whitespace-normal')
    expect(classes).toContain('break-words')
    expect(classes).toContain('min-w-0 max-w-full')
  })
})
