import { testDoc, clickNode, findAll, findByTestId } from '@/components/chat/_stage4aTestDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearHubComposerDraftsForTests,
  createInitialHubDraftAttachment,
  extractClipboardAttachmentFiles,
  getHubComposerDraft,
  HUB_MAX_ATTACHMENT_BYTES,
  isProviderAttachmentSupported,
  setHubComposerDraft,
  validateHubDraftFile
} from '@/components/hub-client/hubAttachmentDraft'
import { HubMessageAttachments } from '@/components/hub-client/HubMessageAttachments'
import { HubWorkspaceBoundaryContent } from '@/components/hub-client/HubWorkspacePopover'
import {
  clearLunaChatDraftsForTests,
  LunaChatPane
} from '@/components/hub-client/LunaChatPane'
import type {
  ConversationWorkspacesView,
  HubAttachmentSummary,
  HubMessageView
} from '@/services/hubClient'
import {
  createEmptyScopedHubData,
  makeHubScopeKey,
  useHubConnectionStore,
  type ScopedHubData
} from '@/store/hubConnectionStore'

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
  const propsKey = Object.keys(rec).find((k) => k.startsWith('__reactProps$'))
  if (!propsKey) throw new Error(`No reactProps found on node for ${propName}`)
  const props = rec[propsKey] as Record<string, (ev: unknown) => unknown>
  const handler = props[propName]
  if (typeof handler !== 'function') {
    throw new Error(`Handler ${propName} not found on node`)
  }
  return handler(event)
}

function makeAttachmentSummary(
  overrides: Partial<HubAttachmentSummary> & Pick<HubAttachmentSummary, 'attachmentId' | 'name' | 'mimeType'>
): HubAttachmentSummary {
  return {
    tenantId: 'default',
    accountId: 'acct_alice',
    conversationId: 'conv_678_1',
    parentMessageId: 'msg_1',
    sizeBytes: 67,
    sha256: 'abc123',
    createdAtMs: Date.now(),
    createdBy: 'usr_alice',
    ...overrides
  }
}

function seedActiveHubConversation(options: {
  readonly providerId?: 'gemini' | 'orca' | 'doubao'
  readonly convKind?: 'dm' | 'group'
  readonly messages?: Array<{
    readonly messageId: string
    readonly seq: number
    readonly text: string
    readonly authorId: string
    readonly authorKind: 'human' | 'bot'
    readonly attachments?: readonly HubAttachmentSummary[]
  }>
} = {}) {
  const providerId = options.providerId ?? 'gemini'
  const convKind = options.convKind ?? 'dm'
  const hubId = 'hub-test-678'
  const accountId = 'acct_alice'
  const convId = 'conv_678_1'
  const scopeKey = makeHubScopeKey(hubId, accountId)
  const now = Date.now()
  const baseScoped = createEmptyScopedHubData(hubId, accountId)

  const seededMessages: HubMessageView[] = (
    options.messages ?? [
      {
        messageId: 'msg_1',
        seq: 1,
        text: '你好，请看图表',
        authorId: 'usr_alice',
        authorKind: 'human' as const
      },
      {
        messageId: 'msg_2',
        seq: 2,
        text: '图表显示 Q4 增长显著',
        authorId: `${hubId}::${providerId}::${accountId}::bot_1`,
        authorKind: 'bot' as const
      }
    ]
  ).map((m) => ({
    ...m,
    conversationId: convId,
    tenantId: 'default',
    authorDeviceId: 'dev_web_1',
    status: 'active' as const,
    version: 1,
    createdAtMs: now - 500,
    updatedAtMs: now - 500,
    visibility: { mode: 'all_participants' as const },
    attachments: m.attachments
  }))

  const scoped: ScopedHubData = {
    ...baseScoped,
    activeConversationId: convId,
    conversationsById: {
      [convId]: {
        conversationId: convId,
        tenantId: 'default',
        accountId,
        createdBy: 'usr_alice',
        kind: convKind,
        title: providerId === 'orca' ? 'Orca Bot' : 'Gemini Vision',
        latestSeq: seededMessages.length,
        createdAtMs: now - 1000,
        updatedAtMs: now,
        participants: [
          {
            participantId: 'usr_alice',
            kind: 'human',
            role: 'owner',
            displayName: 'Alice',
            joinedAtMs: now - 1000
          },
          {
            participantId: `${hubId}::${providerId}::${accountId}::bot_1`,
            kind: 'bot',
            role: 'member',
            displayName: providerId === 'orca' ? 'Orca Bot' : 'Gemini Vision',
            platformId: providerId,
            accountId,
            joinedAtMs: now - 1000,
            route: { hubId, providerId, accountId, botId: 'bot_1' }
          }
        ]
      }
    },
    messagesByConversationId: {
      [convId]: seededMessages
    }
  }

  useHubConnectionStore.setState({
    activeProfileId: 'prof_678',
    activeAccountId: accountId,
    wsStatus: 'connected',
    profiles: [
      {
        id: 'prof_678',
        hubId,
        displayName: 'Local Rust Hub',
        endpointUrl: 'http://127.0.0.1:19999',
        wsUrl: 'ws://127.0.0.1:19999/api/hub/v1/ws',
        hubVersion: '0.27.0',
        protocolVersion: '1',
        minClientVersion: '0.27.0',
        compatibility: null,
        latencyMs: 5,
        serverTimeMs: now,
        tlsEnabled: false,
        lastError: null,
        lastProbedAtMs: now,
        connectionState: 'connected',
        clockOffsetMs: 0,
        accounts: [
          {
            accountId,
            tenantId: 'default',
            ownerId: 'usr_alice',
            deviceId: 'dev_web_1',
            deviceName: 'Web Test',
            deviceKeyFingerprint: 'fp_test_678',
            sessionId: 'sess_678',
            accessToken: 'TEST_BEARER_TOKEN_678',
            refreshToken: 'TEST_REFRESH_678',
            accessExpiresAtMs: now + 3600_000,
            refreshExpiresAtMs: now + 86_400_000,
            pairedAtMs: now - 1000,
            scopes: ['sync:read', 'sync:write', 'attachment:read']
          }
        ]
      }
    ],
    scopedData: {
      [scopeKey]: scoped
    }
  })
  return { hubId, accountId, convId, scopeKey }
}

beforeEach(() => {
  clearLunaChatDraftsForTests()
  clearHubComposerDraftsForTests()
})

afterEach(() => {
  for (const { root, container } of roots) {
    act(() => {
      root.unmount()
    })
    testDoc.body.removeChild(container)
  }
  roots = []
  vi.restoreAllMocks()
})

describe('RHEA-678 attachment draft, validation & provider gating', () => {
  it('blocks SVG, empty files, oversize files, and unsupported providers (orca), while allowing Doubao ep-* & Gemini', () => {
    expect(isProviderAttachmentSupported('orca').supported).toBe(false)
    expect(isProviderAttachmentSupported('gemini').supported).toBe(true)
    expect(isProviderAttachmentSupported('doubao').supported).toBe(true)

    expect(
      validateHubDraftFile({
        name: 'xss.svg',
        mimeType: 'image/svg+xml',
        sizeBytes: 120,
        existingCount: 0,
        providerId: 'gemini'
      })
    ).toMatchObject({ ok: false, status: 'unsupported' })

    expect(
      validateHubDraftFile({
        name: 'empty.png',
        mimeType: 'image/png',
        sizeBytes: 0,
        existingCount: 0,
        providerId: 'gemini'
      })
    ).toMatchObject({ ok: false, status: 'empty' })

    expect(
      validateHubDraftFile({
        name: 'huge.png',
        mimeType: 'image/png',
        sizeBytes: HUB_MAX_ATTACHMENT_BYTES + 1,
        existingCount: 0,
        providerId: 'gemini'
      })
    ).toMatchObject({ ok: false, status: 'too-large' })

    expect(
      validateHubDraftFile({
        name: 'photo.png',
        mimeType: 'image/png',
        sizeBytes: 1024,
        existingCount: 0,
        providerId: 'doubao'
      })
    ).toEqual({ ok: true })

    expect(
      validateHubDraftFile({
        name: 'doc.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        existingCount: 0,
        providerId: 'qwen'
      })
    ).toMatchObject({ ok: false, status: 'unsupported' })
  })

  it('extracts clipboard pasted files and isolates drafts across conversations', () => {
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'image.png', {
      type: 'image/png'
    })
    const extracted = extractClipboardAttachmentFiles({
      files: [pngFile],
      items: []
    } as unknown as DataTransfer)
    expect(extracted).toHaveLength(1)
    expect(extracted[0]!.name).toMatch(/^paste-\d+\.png$/)

    const att = createInitialHubDraftAttachment(extracted[0]!)
    setHubComposerDraft('hub::acct::convA', { text: 'hello A', attachments: [att] })
    setHubComposerDraft('hub::acct::convB', { text: 'hello B', attachments: [] })

    expect(getHubComposerDraft('hub::acct::convA').attachments).toHaveLength(1)
    expect(getHubComposerDraft('hub::acct::convB').attachments).toHaveLength(0)
  })
})

describe('RHEA-678 Composer attachments, single-item retry, search jump & Orca gating', () => {
  it('supports paste -> failed upload retention -> single-item retry with same idempotencyKey -> attachment-only send', async () => {
    const { hubId, convId } = seedActiveHubConversation({ providerId: 'gemini' })
    const seenKeys: string[] = []
    let attempts = 0
    const uploadSpy = vi.fn(
      async (
        _cid: string,
        input: {
          readonly name: string
          readonly mimeType: string
          readonly dataBase64: string
          readonly idempotencyKey?: string
        }
      ) => {
        attempts += 1
        if (input.idempotencyKey) seenKeys.push(input.idempotencyKey)
        if (attempts === 1) {
          return { ok: false as const, error: '网络超时，请重试' }
        }
        return {
          ok: true as const,
          deduplicated: false,
          attachment: makeAttachmentSummary({
            attachmentId: 'att_0123456789abcdef',
            name: input.name,
            mimeType: input.mimeType
          })
        }
      }
    )
    const sendSpy = vi.fn(async () => ({ ok: true as const }))
    useHubConnectionStore.setState({
      uploadAttachment: uploadSpy,
      sendMessage: sendSpy,
      loadConversationWorkspaces: vi.fn(async () => ({
        ok: true as const,
        data: {
          hubId,
          conversationId: convId,
          localWorkspaces: [],
          remoteWorkspaces: []
        } satisfies ConversationWorkspacesView
      }))
    })

    const { container } = mount(createElement(LunaChatPane))
    const textarea = findByTestId(container, 'chat-composer-input')!
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const file = new File([pngBytes], 'diagram.png', { type: 'image/png' })

    await act(async () => {
      invokeReactProp(textarea, 'onPaste', {
        preventDefault: vi.fn(),
        clipboardData: { files: [file], items: [] }
      })
      await new Promise((r) => setTimeout(r, 30))
    })

    expect(uploadSpy).toHaveBeenCalledTimes(1)
    const strip = findByTestId(container, 'composer-attachment-strip')
    expect(strip).not.toBeNull()
    expect(strip!.textContent).toContain('网络超时，请重试')

    // Send button MUST stay disabled while attachment is in failed state
    const sendBtn = findByTestId(container, 'chat-send-btn') as unknown as HTMLButtonElement
    expect(sendBtn.disabled).toBe(true)

    // Retry single failed attachment -> MUST reuse exact same idempotencyKey
    const retryBtn = findAll(container, (node) =>
      String(node.getAttribute('data-testid') ?? '').startsWith('draft-attachment-retry-')
    )[0]
    expect(retryBtn).toBeDefined()
    await act(async () => {
      clickNode(retryBtn!)
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(uploadSpy).toHaveBeenCalledTimes(2)
    expect(seenKeys).toHaveLength(2)
    expect(seenKeys[0]).toBe(seenKeys[1])
    expect(sendBtn.disabled).toBe(false)

    // Attachment-only send (empty text)
    const form = findByTestId(container, 'chat-composer-form')!
    await act(async () => {
      invokeReactProp(form, 'onSubmit', { preventDefault: vi.fn() })
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(sendSpy).toHaveBeenCalledTimes(1)
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: convId,
        text: '',
        attachmentIds: ['att_0123456789abcdef']
      })
    )
  })

  it('honestly disables attachment button for Orca provider', () => {
    seedActiveHubConversation({ providerId: 'orca' })
    const { container } = mount(createElement(LunaChatPane))
    const attachBtn = findByTestId(container, 'composer-attach-btn') as unknown as HTMLButtonElement
    expect(attachBtn.disabled).toBe(true)
  })

  it('fetches message image previews via Authorization Bearer header (zero ?token= URL)', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).not.toContain('token=')
      expect((init?.headers as Record<string, string>)['Authorization']).toBe(
        'Bearer TEST_BEARER_TOKEN_678'
      )
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' }
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { container } = mount(
      createElement(HubMessageAttachments, {
        auth: {
          endpointUrl: 'http://127.0.0.1:19999',
          accessToken: 'TEST_BEARER_TOKEN_678',
          clockOffsetMs: 0
        },
        conversationId: 'conv_678_1',
        attachments: [
          makeAttachmentSummary({
            attachmentId: 'att_abcdef0123456789',
            name: 'shot.png',
            mimeType: 'image/png'
          })
        ]
      })
    )

    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(findByTestId(container, 'hub-msg-image-att_abcdef0123456789')).toBeDefined()
  })

  it('renders separated local fail-closed empty state and remote Hub workspace boundary', async () => {
    const { hubId, convId } = seedActiveHubConversation()
    useHubConnectionStore.setState({
      loadConversationWorkspaces: vi.fn(async () => ({
        ok: true as const,
        data: {
          hubId,
          conversationId: convId,
          localWorkspaces: [],
          remoteWorkspaces: [
            {
              workspaceId: 'ws_hub_conv_678_1',
              label: 'Hub 会话附件与远端产物',
              sourceKind: 'remote_hub_artifact',
              trustBoundary: 'hub_server',
              accessMode: 'read_only',
              attachmentCount: 1,
              origin: {
                sourceKind: 'remote_hub_artifact',
                hubId,
                workspaceId: 'ws_hub_conv_678_1',
                workspaceLabel: 'Hub 会话附件与远端产物',
                conversationId: convId,
                accessMode: 'read_only',
                trustBoundary: 'hub_server'
              }
            }
          ]
        } satisfies ConversationWorkspacesView
      }))
    })

    const { container } = mount(
      createElement(HubWorkspaceBoundaryContent, { conversationId: convId })
    )
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(findByTestId(container, 'hub-local-workspace-empty')).not.toBeNull()
    expect(findByTestId(container, 'remote-workspace-ws_hub_conv_678_1')).not.toBeNull()
  })
})
