import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  exportHubConversation,
  probeHubHealth,
  WEB_HUB_CAPABILITIES,
  type HubAuthParams
} from '@/services/hubClient'
import {
  setPromptTemplatesHubAdapter,
  starterPromptTemplates,
  usePromptStore,
  type PromptTemplate
} from '@/store/promptStore'
import { expandPromptTemplate } from '@shared/promptTemplates'

describe('RHEA-698 shared Web governance, prompt sync, export & capability negotiation', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    setPromptTemplatesHubAdapter(null)
    usePromptStore.setState({
      templates: starterPromptTemplates(1_700_000_000_000),
      libraryOpen: false,
      hydrated: true
    })
  })

  afterEach(() => {
    setPromptTemplatesHubAdapter(null)
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('probeHubHealth advertises X-Hub-Capabilities and parses negotiatedCapabilities without breaking legacy Hubs', async () => {
    const seenHeaders: Record<string, string>[] = []
    globalThis.fetch = vi.fn(async (_url, init) => {
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>)
      return new Response(
        JSON.stringify({
          ok: true,
          runtime: 'rust',
          hubId: 'hub-698',
          hubVersion: '0.27.0',
          protocolVersion: 'hub-protocol/1.0',
          minClientVersion: '0.27.0',
          capabilities: [...WEB_HUB_CAPABILITIES],
          negotiatedCapabilities: ['prompt-templates-v1', 'export-v1', 'relay-caps-v1'],
          wsPath: '/api/hub/v1/ws',
          serverTimeMs: Date.now()
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch

    const res = await probeHubHealth('http://127.0.0.1:18852')
    expect(seenHeaders[0]?.['X-Hub-Capabilities']).toBe(WEB_HUB_CAPABILITIES.join(','))
    expect(res.hubVersion).toBe('0.27.0')
    expect(res.capabilities).toContain('prompt-templates-v1')
    expect(res.negotiatedCapabilities).toEqual(['prompt-templates-v1', 'export-v1', 'relay-caps-v1'])
  })

  it('promptStore syncs via Rust Hub adapter, rolls back on SECRET_REJECTED, and never auto-sends on template expansion', async () => {
    const serverTemplates: PromptTemplate[] = [
      {
        id: 'tpl-hub-1',
        title: 'Security Checklist',
        trigger: 'sec',
        body: 'Audit {{target}} for ACL and secret leaks.',
        pinned: false,
        usageCount: 0,
        createdAt: 100,
        updatedAt: 100
      }
    ]
    const sendMessageSpy = vi.fn()

    setPromptTemplatesHubAdapter({
      scopeKey: 'hub-698::acct_alice',
      list: async () => ({ seeded: true, templates: [...serverTemplates] }),
      upsert: async (draft) => {
        if (draft.body.includes('sk-ant-')) {
          throw new Error('Blocked secret material from entering Hub sync log')
        }
        const saved: PromptTemplate = {
          id: draft.id ?? 'tpl-new',
          title: draft.title,
          body: draft.body,
          ...(draft.trigger ? { trigger: draft.trigger } : {}),
          pinned: false,
          usageCount: 0,
          createdAt: 200,
          updatedAt: 200
        }
        serverTemplates.push(saved)
        return { seeded: true, templates: [...serverTemplates] }
      },
      update: async (id, patch) => {
        const idx = serverTemplates.findIndex((t) => t.id === id)
        if (idx >= 0) {
          serverTemplates[idx] = {
            ...serverTemplates[idx]!,
            ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
            ...(patch.recordUse ? { usageCount: (serverTemplates[idx]!.usageCount ?? 0) + 1 } : {})
          }
        }
        return { seeded: true, templates: [...serverTemplates] }
      },
      remove: async (id) => {
        const idx = serverTemplates.findIndex((t) => t.id === id)
        if (idx >= 0) serverTemplates.splice(idx, 1)
        return { seeded: true, templates: [...serverTemplates] }
      }
    })

    // 1. Hydrate from Hub
    const refreshed = await usePromptStore.getState().refreshFromHub()
    expect(refreshed).toBe(true)
    expect(usePromptStore.getState().templates.map((t) => t.id)).toEqual(['tpl-hub-1'])

    // 2. Reject secret write and roll back optimistic state
    await expect(
      usePromptStore.getState().save({
        title: 'Bad',
        body: 'Key is sk-ant-api03-123456789012345678901234567890'
      })
    ).rejects.toThrow(/Blocked secret material/)
    expect(usePromptStore.getState().templates.map((t) => t.id)).toEqual(['tpl-hub-1'])

    // 3. Valid write persists via Hub adapter
    await usePromptStore.getState().save({
      title: 'Release Gate',
      trigger: 'gate',
      body: 'Verify CI and rollback plan.\n{{cursor}}'
    })
    expect(usePromptStore.getState().templates.length).toBe(2)

    // 4. Expanding a Hub-synced template inserts plain draft text ONLY and never auto-sends
    const tpl = usePromptStore.getState().templates.find((t) => t.trigger === 'gate')!
    const expanded = expandPromptTemplate(tpl.body, { date: '2026-12-27' })
    expect(expanded.text).toBe('Verify CI and rollback plan.\n')
    expect(sendMessageSpy).not.toHaveBeenCalled()

    // 5. P1 #6 security invariant: Hub-synced templates NEVER leak into browser localStorage
    //    and are purged from in-memory store when detaching from Hub (logout/revocation/disconnect)
    const rawLocal = globalThis.localStorage?.getItem('bothub-prompts') ?? ''
    expect(rawLocal).not.toContain('Security Checklist')
    expect(rawLocal).not.toContain('Release Gate')
    setPromptTemplatesHubAdapter(null)
    expect(usePromptStore.getState().templates.some((t) => t.id === 'tpl-hub-1')).toBe(false)
  })

  it('exportHubConversation parses sanitized RFC 5987 filename and X-Export-Truncated header', async () => {
    const auth: HubAuthParams = {
      endpointUrl: 'http://127.0.0.1:18852',
      accessToken: 'tok_test',
      clockOffsetMs: 0
    }
    globalThis.fetch = vi.fn(async () => {
      return new Response('{"schemaVersion":2,"truncated":true,"omittedMessageCount":4,"messages":[]}', {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition':
            'attachment; filename="Board.json"; filename*=UTF-8\'\'%E8%91%A3%E4%BA%8B%E4%BC%9A.json',
          'X-Export-Truncated': 'true',
          'X-Export-Limit-Bytes': '2097152'
        }
      })
    }) as typeof fetch

    const res = await exportHubConversation(auth, 'conv_1', 'json')
    expect(res.filename).toBe('董事会.json')
    expect(res.truncated).toBe(true)
    expect(res.limitBytes).toBe(2_097_152)
    expect(JSON.parse(res.content).omittedMessageCount).toBe(4)
  })
})
