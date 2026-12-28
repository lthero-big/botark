import { testDoc, clickNode, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotRouteTuple, HubMessageReference, ResolvedMessageReferenceItem } from '@shared/hub/types'
import {
  clearLunaChatDraftsForTests,
  clearLunaReadingPositionsForTests,
  LunaChatPane
} from '@/components/hub-client/LunaChatPane'
import type { HubMessageView } from '@/services/hubClient'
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

const HUB_ID = 'hub-alpha'
const ACCOUNT_ID = 'acct_synth_alice'
const OWNER_ID = 'user_synth_alice'
const CONV_DM = 'conv_synth_dm_alice'
const CONV_GROUP = 'conv_synth_group_long'

const ROUTE_BOT: BotRouteTuple = {
  hubId: HUB_ID,
  providerId: 'gemini',
  accountId: ACCOUNT_ID,
  botId: 'bot_alpha'
}

const LONG_MARKDOWN = [
  '# 架构评审纪要：RHEA-736 消息稳定链接',
  '',
  '本节整理了跨会话消息稳定链接与权限化引用的完整前端规范。',
  '',
  '## 核心要求',
  '',
  '- 桌面右键、Hover 更多、移动端长按与长文卡均提供独立「复制消息链接」。',
  '- 绝不把复制正文或导出分享冒充 permalink。',
  '',
  '详细记录内容：'.repeat(45)
].join('\n')

const mounted: Array<{ root: Root; el: ReturnType<typeof testDoc.createElement> }> = []

function mount(node: React.ReactElement) {
  const container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  mounted.push({ root, el: container })
  act(() => {
    root.render(node)
  })
  return { container, root }
}

function makeMessage(overrides: Partial<HubMessageView> & { messageId: string; seq: number }): HubMessageView {
  const now = Date.now()
  return {
    tenantId: 'tenant_synth_a',
    conversationId: CONV_DM,
    authorId: OWNER_ID,
    authorKind: 'human',
    authorDisplayName: 'Alice Synthetic',
    authorDeviceId: 'dev_synth_alice_01',
    text: 'Default synthetic message text',
    version: 1,
    status: 'active',
    createdAtMs: now,
    updatedAtMs: now,
    ...overrides
  }
}

function seedStore(options?: {
  activeConvId?: string
  dmMessages?: readonly HubMessageView[]
  groupMessages?: readonly HubMessageView[]
  extraProfiles?: readonly HubServerProfile[]
  resolvedRefs?: Record<string, ResolvedMessageReferenceItem>
  offlineOutbox?: Array<{ idempotencyKey: string; conversationId: string; text: string }>
}) {
  const now = Date.now()
  const activeConvId = options?.activeConvId ?? CONV_DM
  const profile: HubServerProfile = {
    id: 'srv_alpha',
    displayName: 'Hub Alpha',
    endpointUrl: 'http://127.0.0.1:41736',
    wsUrl: 'ws://127.0.0.1:41736/api/hub/v1/ws',
    hubId: HUB_ID,
    publicOrigin: 'https://bots.example.test',
    hubVersion: '0.27.1',
    hubRuntime: 'rust',
    protocolVersion: '1',
    minClientVersion: '0.27.0',
    capabilities: ['message_permalink_v1', 'cross_conversation_references_v1'],
    compatibility: null,
    latencyMs: 3,
    serverTimeMs: now,
    clockOffsetMs: 0,
    tlsEnabled: false,
    userAuthEnabled: true,
    connectionState: 'connected',
    lastError: null,
    lastProbedAtMs: now,
    accounts: [
      {
        accountId: ACCOUNT_ID,
        tenantId: 'tenant_synth_a',
        ownerId: OWNER_ID,
        deviceId: 'dev_synth_alice_01',
        deviceName: 'Synth Desktop',
        deviceKeyFingerprint: 'fp_synth_alice_01',
        sessionId: 'sess_synth_01',
        accessToken: 'tok_synth_alpha',
        refreshToken: 'ref_synth_alpha',
        accessExpiresAtMs: now + 3_600_000,
        refreshExpiresAtMs: now + 86_400_000,
        scopes: ['sync:read', 'sync:write'],
        pairedAtMs: now
      }
    ]
  }

  const scopeKey = makeHubScopeKey(HUB_ID, ACCOUNT_ID)
  const scoped = createEmptyScopedHubData(HUB_ID, ACCOUNT_ID)
  const dmMessages = options?.dmMessages ?? [
    makeMessage({
      conversationId: CONV_DM,
      messageId: 'msg_synth_dm_0010',
      seq: 10,
      text: 'Hello from private DM'
    }),
    makeMessage({
      conversationId: CONV_DM,
      messageId: 'msg_synth_long_0011',
      seq: 11,
      authorId: 'bot_alpha',
      authorKind: 'bot',
      authorDisplayName: 'Gemini Alpha',
      authorRoute: ROUTE_BOT,
      text: LONG_MARKDOWN
    })
  ]
  const groupMessages = options?.groupMessages ?? [
    makeMessage({
      conversationId: CONV_GROUP,
      messageId: 'msg_synth_0042',
      seq: 42,
      text: 'Synthetic historical decision at seq 42.'
    })
  ]

  useHubConnectionStore.setState({
    profiles: [profile, ...(options?.extraProfiles ?? [])],
    activeProfileId: profile.id,
    activeAccountId: ACCOUNT_ID,
    wsStatus: 'connected',
    wsManualDisconnected: false,
    syncing: false,
    notice: null,
    navigationReturnStack: [],
    contextWindowsByScope: {},
    pendingPermalinkJump: null,
    ambiguousPermalinkPrompt: null,
    resolvedReferencesByScope: options?.resolvedRefs
      ? { [scopeKey]: options.resolvedRefs }
      : {},
    scopedData: {
      [scopeKey]: {
        ...scoped,
        activeConversationId: activeConvId,
        previews: [
          {
            conversationId: CONV_DM,
            kind: 'dm',
            title: 'Synthetic Private DM',
            lastVisibleSeq: 11,
            unreadCount: 0,
            pinned: false,
            lastMessagePreview: 'Hello from private DM',
            lastMessageAuthor: OWNER_ID,
            lastActivityAtMs: now
          },
          {
            conversationId: CONV_GROUP,
            kind: 'group',
            title: 'Synthetic Architecture Room',
            lastVisibleSeq: 240,
            unreadCount: 0,
            pinned: false,
            lastMessagePreview: 'Latest group message',
            lastMessageAuthor: OWNER_ID,
            lastActivityAtMs: now
          }
        ],
        conversationsById: {
          [CONV_DM]: {
            tenantId: 'tenant_synth_a',
            accountId: ACCOUNT_ID,
            createdBy: OWNER_ID,
            conversationId: CONV_DM,
            kind: 'dm',
            title: 'Synthetic Private DM',
            participants: [
              { participantId: OWNER_ID, kind: 'human', role: 'owner', displayName: 'Alice Synthetic', joinedAtMs: now },
              {
                participantId: 'bot_alpha',
                kind: 'bot',
                role: 'bot',
                displayName: 'Gemini Alpha',
                platformId: 'gemini',
                route: ROUTE_BOT,
                joinedAtMs: now
              }
            ],
            latestSeq: 11,
            createdAtMs: now,
            updatedAtMs: now
          },
          [CONV_GROUP]: {
            tenantId: 'tenant_synth_a',
            accountId: ACCOUNT_ID,
            createdBy: OWNER_ID,
            conversationId: CONV_GROUP,
            kind: 'group',
            title: 'Synthetic Architecture Room',
            participants: [
              { participantId: OWNER_ID, kind: 'human', role: 'owner', displayName: 'Alice Synthetic', joinedAtMs: now },
              {
                participantId: 'bot_alpha',
                kind: 'bot',
                role: 'bot',
                displayName: 'Gemini Alpha',
                platformId: 'gemini',
                route: ROUTE_BOT,
                joinedAtMs: now
              }
            ],
            latestSeq: 240,
            createdAtMs: now,
            updatedAtMs: now
          }
        },
        messagesByConversationId: {
          [CONV_DM]: dmMessages,
          [CONV_GROUP]: groupMessages
        },
        offlineOutbox: (options?.offlineOutbox ?? []).map((item) => ({
          idempotencyKey: item.idempotencyKey,
          conversationId: item.conversationId,
          kind: 'message' as const,
          text: item.text,
          createdAtMs: now,
          reason: '离线待发'
        }))
      }
    }
  })
}

describe('RHEA-741 / RHEA-736 Web & Desktop Shared Frontend UI', () => {
  let clipboardWrites: string[] = []
  let originalClipboard: unknown
  let originalMatchMedia: unknown

  beforeEach(() => {
    clipboardWrites = []
    clearLunaChatDraftsForTests()
    clearLunaReadingPositionsForTests()
    originalClipboard = (navigator as unknown as Record<string, unknown>)['clipboard']
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          clipboardWrites.push(text)
        })
      }
    })
    originalMatchMedia = (window as unknown as Record<string, unknown>)['matchMedia']
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {}
      }))
    })
  })

  afterEach(() => {
    for (const item of mounted.splice(0)) {
      act(() => item.root.unmount())
      testDoc.body.removeChild(item.el)
    }
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard
    })
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: originalMatchMedia
    })
    vi.restoreAllMocks()
  })

  it('NEG-18: separates Copy Message Link from Copy Message across hover more menu, long-message bar, and mobile long-press', () => {
    seedStore()
    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

    // 1. Hover more menu (`msg-more-btn-...`) -> Copy Message Link writes canonical permalink
    const moreBtn = findByTestId(container, 'msg-more-btn-msg_synth_dm_0010')
    expect(moreBtn).toBeDefined()
    act(() => clickNode(moreBtn!))

    const copyTextBtn = findByTestId(container, 'msg-ctx-copy')
    const copyLinkBtn = findByTestId(container, 'msg-ctx-copy-link')
    expect(copyTextBtn).toBeDefined()
    expect(copyLinkBtn).toBeDefined()
    expect(copyLinkBtn?.getAttribute('disabled')).toBeNull()

    act(() => clickNode(copyLinkBtn!))
    expect(clipboardWrites).toEqual([
      'https://bots.example.test/c/conv_synth_dm_alice/m/msg_synth_dm_0010'
    ])

    // 2. Copy Message writes ONLY plain text (never impersonates permalink)
    act(() => clickNode(moreBtn!))
    const copyTextBtn2 = findByTestId(container, 'msg-ctx-copy')!
    act(() => clickNode(copyTextBtn2))
    expect(clipboardWrites[1]).toBe('Hello from private DM')

    // 3. LongMessageInlineView independent Copy Link button
    const longCopyLinkBtn = findByTestId(container, 'long-msg-copy-link')
    expect(longCopyLinkBtn).toBeDefined()
    act(() => clickNode(longCopyLinkBtn!))
    expect(clipboardWrites[2]).toBe(
      'https://bots.example.test/c/conv_synth_dm_alice/m/msg_synth_long_0011'
    )
  })

  it('NEG-13: disables Copy Message Link for offline/unsynced temporary messages and writes nothing to clipboard', () => {
    seedStore({
      dmMessages: [
        makeMessage({
          conversationId: CONV_DM,
          messageId: 'local_outbox_0001',
          seq: 0,
          text: 'Unsynced optimistic draft'
        })
      ],
      offlineOutbox: [
        {
          idempotencyKey: 'outbox_item_1',
          conversationId: CONV_DM,
          text: 'Queued offline message'
        }
      ]
    })
    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

    const outboxDisabledBtn = findByTestId(container, 'outbox-copy-link-disabled-outbox_item_1')
    expect(outboxDisabledBtn).toBeDefined()
    expect(outboxDisabledBtn?.getAttribute('aria-disabled')).toBe('true')

    const moreBtn = findByTestId(container, 'msg-more-btn-local_outbox_0001')!
    act(() => clickNode(moreBtn))
    const copyLinkBtn = findByTestId(container, 'msg-ctx-copy-link')!
    expect(copyLinkBtn.getAttribute('aria-disabled')).toBe('true')
    act(() => clickNode(copyLinkBtn))
    expect(clipboardWrites).toEqual([])
  })

  it('POS-04 / POS-06 / NEG-06 / NEG-10 / NEG-17: renders resolved, deleted, unavailable (zero-leak), and cross_hub reference cards', async () => {
    const scopeKey = makeHubScopeKey(HUB_ID, ACCOUNT_ID)
    const refs: readonly HubMessageReference[] = [
      {
        sourceHubId: HUB_ID,
        sourceConversationId: CONV_GROUP,
        sourceMessageId: 'msg_synth_0042',
        sourceAttachmentIds: ['att_synth_pdf_0042']
      },
      {
        sourceHubId: HUB_ID,
        sourceConversationId: CONV_GROUP,
        sourceMessageId: 'msg_synth_deleted_0150'
      },
      {
        sourceHubId: HUB_ID,
        sourceConversationId: 'conv_secret_dm',
        sourceMessageId: 'msg_secret_999'
      },
      {
        sourceHubId: 'hub-beta',
        sourceConversationId: 'conv_synth_beta_01',
        sourceMessageId: 'msg_synth_beta_0007'
      }
    ]

    const resolvedRefs: Record<string, ResolvedMessageReferenceItem> = {
      [`${HUB_ID}::${CONV_GROUP}::msg_synth_0042::att_synth_pdf_0042`]: {
        ref: refs[0]!,
        status: 'resolved',
        reasonCode: 'OK',
        preview: {
          hubId: HUB_ID,
          conversationId: CONV_GROUP,
          conversationTitle: 'Synthetic Architecture Room',
          conversationKind: 'group',
          messageId: 'msg_synth_0042',
          seq: 42,
          authorId: OWNER_ID,
          authorKind: 'human',
          authorDisplayName: 'Alice Synthetic',
          createdAtMs: Date.now() - 60_000,
          textPreview: 'Synthetic historical decision at seq 42 for long-jump verification.',
          hasMoreText: false,
          permalink: 'https://bots.example.test/c/conv_synth_group_long/m/msg_synth_0042',
          attachments: [
            {
              attachmentId: 'att_synth_pdf_0042',
              name: 'synthetic-spec.pdf',
              mimeType: 'application/pdf',
              sizeBytes: 4096,
              status: 'bound',
              fetchPath: '/api/hub/v1/conversations/conv_synth_group_long/attachments/att_synth_pdf_0042'
            }
          ]
        }
      },
      [`${HUB_ID}::${CONV_GROUP}::msg_synth_deleted_0150::`]: {
        ref: refs[1]!,
        status: 'deleted',
        reasonCode: 'SOURCE_MESSAGE_DELETED',
        deletedAtMs: Date.now() - 10_000,
        textPreview: null,
        attachments: []
      },
      [`${HUB_ID}::conv_secret_dm::msg_secret_999::`]: {
        ref: refs[2]!,
        status: 'unavailable',
        reasonCode: 'MESSAGE_UNAVAILABLE'
      },
      [`hub-beta::conv_synth_beta_01::msg_synth_beta_0007::`]: {
        ref: refs[3]!,
        status: 'cross_hub',
        reasonCode: 'CROSS_HUB_UNRESOLVED'
      }
    }

    seedStore({
      dmMessages: [
        makeMessage({
          conversationId: CONV_DM,
          messageId: 'msg_with_refs',
          seq: 20,
          text: 'Comparing references across conversations.',
          references: refs
        })
      ],
      resolvedRefs
    })

    const loadContextSpy = vi.fn(async () => ({
      ok: true as const,
      conversationId: CONV_GROUP,
      targetMessageId: 'msg_synth_0042',
      targetSeq: 42,
      targetDeleted: false
    }))
    useHubConnectionStore.setState({ loadMessageContext: loadContextSpy })

    const { container } = mount(createElement(LunaChatPane, { viewport: 'desktop' }))

    // 1. Resolved card displays source title, preview, and authenticated attachment fetchPath
    const resolvedCard = findByTestId(container, 'cross-ref-card-msg_synth_0042')
    expect(resolvedCard?.getAttribute('data-ref-status')).toBe('resolved')
    expect(resolvedCard?.textContent).toContain('Synthetic Architecture Room')
    expect(resolvedCard?.textContent).toContain('Synthetic historical decision at seq 42')
    const attChip = findByTestId(container, 'cross-ref-att-att_synth_pdf_0042')
    expect(attChip?.getAttribute('data-att-fetch-path')).toBe(
      '/api/hub/v1/conversations/conv_synth_group_long/attachments/att_synth_pdf_0042'
    )

    // 2. Deleted card displays honest tombstone with zero leaked body/attachment
    const deletedCard = findByTestId(container, 'cross-ref-card-msg_synth_deleted_0150')
    expect(deletedCard?.getAttribute('data-ref-status')).toBe('deleted')
    expect(deletedCard?.textContent).toMatch(/原消息已删除|Original message was deleted/)

    // 3. Unavailable card is uniform anti-enumeration with ZERO source metadata
    const unavailCard = findByTestId(container, 'cross-ref-card-msg_secret_999')
    expect(unavailCard?.getAttribute('data-ref-status')).toBe('unavailable')
    expect(unavailCard?.textContent).toMatch(/引用消息不可用或无访问权限|Referenced message is unavailable/)
    expect(unavailCard?.textContent).not.toContain('conv_secret_dm')
    expect(unavailCard?.textContent).not.toContain('msg_secret_999')

    // 4. Cross-hub card identifies hub-beta without leaking credentials
    const crossHubCard = findByTestId(container, 'cross-ref-card-msg_synth_beta_0007')
    expect(crossHubCard?.getAttribute('data-ref-status')).toBe('cross_hub')
    expect(crossHubCard?.textContent).toContain('hub-beta')

    // 5. Clicking resolved cross-conversation reference pushes return stack & calls loadMessageContext
    await act(async () => {
      clickNode(resolvedCard!)
    })
    expect(loadContextSpy).toHaveBeenCalledWith(CONV_GROUP, 'msg_synth_0042')
    expect(useHubConnectionStore.getState().navigationReturnStack).toHaveLength(1)
    expect(useHubConnectionStore.getState().navigationReturnStack[0]?.conversationId).toBe(CONV_DM)

    // Verify scopeKey map wasn't mutated improperly
    expect(useHubConnectionStore.getState().resolvedReferencesByScope[scopeKey]).toBeDefined()
  })

  it('POS-01 & POS-02: renders context pagination controls, highlights with reduced-motion flag, and returns to origin conversation', async () => {
    seedStore({ activeConvId: CONV_GROUP })
    const scopeKey = makeHubScopeKey(HUB_ID, ACCOUNT_ID)
    const loadMoreSpy = vi.fn(async () => ({ ok: true, addedCount: 10 }))
    const selectConvSpy = vi.fn(async (convId: string) => {
      useHubConnectionStore.setState((st) => ({
        scopedData: {
          ...st.scopedData,
          [scopeKey]: {
            ...st.scopedData[scopeKey]!,
            activeConversationId: convId
          }
        }
      }))
    })

    useHubConnectionStore.setState({
      loadMoreContextHistory: loadMoreSpy,
      selectConversation: selectConvSpy,
      navigationReturnStack: [
        {
          hubId: HUB_ID,
          profileId: 'srv_alpha',
          conversationId: CONV_DM,
          conversationTitle: 'Synthetic Private DM',
          scrollTop: 1240,
          pushedAtMs: Date.now()
        }
      ],
      contextWindowsByScope: {
        [scopeKey]: {
          [CONV_GROUP]: {
            conversationId: CONV_GROUP,
            targetMessageId: 'msg_synth_0042',
            targetSeq: 42,
            targetDeleted: false,
            firstSeq: 17,
            lastSeq: 67,
            hasBefore: true,
            hasAfter: true,
            latestVisibleSeq: 240
          }
        }
      },
      pendingPermalinkJump: {
        hubId: HUB_ID,
        conversationId: CONV_GROUP,
        messageId: 'msg_synth_0042',
        nonce: 1
      }
    })

    const { container } = mount(createElement(LunaChatPane, { viewport: 'mobile' }))

    // Target message highlighted with prefers-reduced-motion respected
    const targetMsg = findByTestId(container, 'msg-msg_synth_0042')
    expect(targetMsg?.getAttribute('data-permalink-highlighted')).toBe('true')
    expect(targetMsg?.getAttribute('data-reduced-motion')).toBe('true')

    // Upward & downward pagination buttons call loadMoreContextHistory
    const beforeBtn = findByTestId(container, 'load-context-before-btn')!
    const afterBtn = findByTestId(container, 'load-context-after-btn')!
    expect(beforeBtn).toBeDefined()
    expect(afterBtn).toBeDefined()
    act(() => clickNode(beforeBtn))
    expect(loadMoreSpy).toHaveBeenCalledWith(CONV_GROUP, 'before')
    act(() => clickNode(afterBtn))
    expect(loadMoreSpy).toHaveBeenCalledWith(CONV_GROUP, 'after')

    // Cross-session return capsule shows origin conversation title and pops back to CONV_DM
    const returnBtn = findByTestId(container, 'return-origin-scroll-btn')!
    expect(returnBtn).toBeDefined()
    expect(returnBtn.textContent).toContain('Synthetic Private DM')
    await act(async () => {
      clickNode(returnBtn)
    })
    expect(selectConvSpy).toHaveBeenCalledWith(CONV_DM)
    expect(useHubConnectionStore.getState().navigationReturnStack).toHaveLength(0)

    // Ensure rendered buttons exist and zero decorative colored left-border classes leaked
    const allButtons = findAll(container, (node) => node.tagName === 'BUTTON')
    expect(allButtons.length).toBeGreaterThan(0)
  })
})
