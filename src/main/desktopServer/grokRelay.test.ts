import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LocalNodeCollabJobLease } from '@shared/hub/botAvailability'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  BrowserWindow: { getAllWindows: () => [] }
}))

import { GrokConnectError, type GrokConnectClient } from '../grok/connectClient'
import { grokRelay } from './grokRelay'
import { RelaySessionStore } from './relaySessionStore'

const tempDirs: string[] = []
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botark-grok-relay-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeLease(overrides: Partial<LocalNodeCollabJobLease> = {}): LocalNodeCollabJobLease {
  const route = {
    hubId: 'hub-synth',
    accountId: 'acct-owner',
    providerId: 'grok' as const,
    botId: 'desktop-grok-1'
  }
  return {
    jobKind: 'group_chat_relay',
    jobPurpose: 'direct_dm',
    conversationId: 'conv-dm-grok-1',
    prompt: 'Turn 1 question',
    leaseId: 'njl_0002',
    runId: 'run_2',
    collabThreadId: 'conv-dm-grok-1',
    collabScopeKey: 'scope_2',
    dedupKey: 'c'.repeat(64),
    targetRoute: route,
    targetRouteKey: 'hub-synth::grok::acct-owner::desktop-grok-1',
    callerRoute: route,
    callerDisplayName: 'SynthOwner',
    topicKey: 'dm',
    turnIndex: 1,
    isolatedSessionMode: 'fresh_session',
    includesFullHistory: false,
    providerSessionId: null,
    collabProviderSessionId: null,
    systemPrefix: '',
    coreQuestion: 'Turn 1 question',
    authorizedExcerpts: [],
    leaseExpiresAtMs: Date.now() + 60_000,
    timeoutMs: 30_000,
    ...overrides
  }
}

describe('grokRelay isolated multi-turn & honest cancellation (P1-4)', () => {
  it('creates an isolated session on turn 1, reuses it on turn 2 across restart, and suppresses renderer broadcasts', async () => {
    const dir = makeDir()
    const routeKey = 'hub-synth::grok::acct-owner::desktop-grok-1'
    const store1 = new RelaySessionStore({ userDataDir: dir })
    store1.setBindings([{ routeKey, localAccountId: 'local-grok-acct', selectedAgentId: 'agent_synth_42' }])

    const unary = vi.fn(async (method: string) => {
      if (method === 'ListGrokBotAgentSessions') return { sessions: [] }
      if (method === 'StartFreshGrokBotConversation') return { sessionId: 'grok_iso_sess_101' }
      return {}
    })
    const sendUserMessage = vi.fn(async () => ({ ok: true }))
    const fakeClient = { unary, sendUserMessage } as unknown as GrokConnectClient
    const watchCalls: Array<{ sessionId: string; suppressBroadcast?: boolean }> = []
    const watchReply = vi.fn(async (_client, args) => {
      watchCalls.push({ sessionId: args.sessionId, suppressBroadcast: args.suppressBroadcast })
      args.onDelta?.({ messageId: 'm1', text: 'partial answer', done: false })
      return {
        text: `Reply on ${args.sessionId}`,
        messages: [{ messageId: 'm1', text: `Reply on ${args.sessionId}` }]
      }
    })

    const progress1: Array<{ phase: string; acceptedAtMs?: number; progressPreview?: string }> = []
    const exec1 = grokRelay(store1, store1, {
      getClient: async () => fakeClient,
      watchReply: watchReply as never,
      now: () => 1700_000_000_000
    })

    const res1 = await exec1(makeLease({ turnIndex: 1, prompt: 'Remember token: alpha-9' }), new AbortController().signal, async (p) => {
      progress1.push({ phase: p.phase, acceptedAtMs: p.acceptedAtMs, progressPreview: p.progressPreview })
    })
    expect(res1).toEqual({
      outcome: 'completed',
      replyText: 'Reply on grok_iso_sess_101',
      providerSessionId: 'grok_iso_sess_101',
      acceptedAtMs: 1700_000_000_000
    })
    expect(unary).toHaveBeenCalledWith('StartFreshGrokBotConversation', { agent_id: 'agent_synth_42' }, 'grokbot', expect.anything())
    expect(watchCalls[0]).toEqual({ sessionId: 'grok_iso_sess_101', suppressBroadcast: true })
    expect(progress1.some((p) => p.phase === 'accepted_by_platform' && p.acceptedAtMs === 1700_000_000_000)).toBe(true)

    // Simulate desktop restart: reload persistent RelaySessionStore from disk!
    const store2 = new RelaySessionStore({ userDataDir: dir })
    expect(store2.getBinding(routeKey)).toEqual({
      routeKey,
      localAccountId: 'local-grok-acct',
      selectedAgentId: 'agent_synth_42'
    })
    const exec2 = grokRelay(store2, store2, {
      getClient: async () => fakeClient,
      watchReply: watchReply as never,
      now: () => 1700_000_005_000
    })
    unary.mockClear()
    const res2 = await exec2(
      makeLease({ turnIndex: 2, prompt: 'What was my token?', providerSessionId: 'grok_iso_sess_101' }),
      new AbortController().signal,
      async () => undefined
    )
    expect(unary).not.toHaveBeenCalledWith('StartFreshGrokBotConversation', expect.anything(), expect.anything(), expect.anything())
    expect(sendUserMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentId: 'agent_synth_42', sessionId: 'grok_iso_sess_101' }),
      expect.anything()
    )
    expect(res2).toMatchObject({
      outcome: 'completed',
      providerSessionId: 'grok_iso_sess_101'
    })

    // Reject synthetic grok-default: session or foreign unwhitelisted session
    const resSynthetic = await exec2(
      makeLease({ turnIndex: 2, providerSessionId: 'grok-default:agent_synth_42' }),
      new AbortController().signal,
      async () => undefined
    )
    expect(resSynthetic).toEqual({ outcome: 'failed', errorMessage: 'RELAY_SESSION_NOT_OWNED' })
    const resForeign = await exec2(
      makeLease({ turnIndex: 2, providerSessionId: 'grok_other_desktop_session' }),
      new AbortController().signal,
      async () => undefined
    )
    expect(resForeign).toEqual({ outcome: 'failed', errorMessage: 'RELAY_SESSION_NOT_OWNED' })
  })

  it('RHEA-899: captures newly created isolated session via ListGrokBotAgentSessions diff when StartFreshGrokBotConversation returns {} and reuses it on turn 2', async () => {
    const dir = makeDir()
    const routeKey = 'hub-synth::grok::acct-owner::desktop-grok-1'
    const store = new RelaySessionStore({ userDataDir: dir })
    store.setBindings([{ routeKey, localAccountId: 'local-grok-acct', selectedAgentId: 'agent_synth_42' }])

    let listCallCount = 0
    const unary = vi.fn(async (method: string) => {
      if (method === 'ListGrokBotAgentSessions') {
        listCallCount += 1
        if (listCallCount === 1) {
          return {
            sessions: [
              { sessionId: 'grok_existing_main_1', kind: 'main', updatedAtMs: 1000 },
              { sessionId: 'grok-default:agent_synth_42', kind: 'default', updatedAtMs: 900 }
            ]
          }
        }
        return {
          sessions: [
            { sessionId: 'grok_existing_main_1', kind: 'main', updatedAtMs: 1000 },
            { sessionId: 'grok_fresh_diff_202', kind: 'main', updatedAtMs: 2000 }
          ]
        }
      }
      if (method === 'StartFreshGrokBotConversation') return {}
      return {}
    })
    const sendUserMessage = vi.fn(async () => ({ ok: true }))
    const fakeClient = { unary, sendUserMessage } as unknown as GrokConnectClient
    const watchReply = vi.fn(async (_client, args) => ({
      text: `Diff reply on ${args.sessionId}`,
      messages: [{ messageId: 'm1', text: `Diff reply on ${args.sessionId}` }]
    }))

    const exec = grokRelay(store, store, {
      getClient: async () => fakeClient,
      watchReply: watchReply as never,
      now: () => 1700_000_100_000,
      sessionPollDelayMs: 0
    })

    const res1 = await exec(makeLease({ turnIndex: 1 }), new AbortController().signal, async () => undefined)
    expect(res1).toEqual({
      outcome: 'completed',
      replyText: 'Diff reply on grok_fresh_diff_202',
      providerSessionId: 'grok_fresh_diff_202',
      acceptedAtMs: 1700_000_100_000
    })
    expect(sendUserMessage).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'agent_synth_42', sessionId: 'grok_fresh_diff_202' }),
      expect.anything()
    )

    // Turn 2 reuses the 5-tuple whitelisted session without calling StartFresh or ListSessions again
    unary.mockClear()
    const res2 = await exec(
      makeLease({ turnIndex: 2, prompt: 'Follow-up turn', providerSessionId: 'grok_fresh_diff_202' }),
      new AbortController().signal,
      async () => undefined
    )
    expect(unary).not.toHaveBeenCalled()
    expect(res2).toMatchObject({
      outcome: 'completed',
      providerSessionId: 'grok_fresh_diff_202'
    })
  })

  it('RHEA-899: extracts nested sessionId from StartFreshGrokBotConversation response without needing post-list', async () => {
    const dir = makeDir()
    const routeKey = 'hub-synth::grok::acct-owner::desktop-grok-1'
    const store = new RelaySessionStore({ userDataDir: dir })
    store.setBindings([{ routeKey, localAccountId: 'local-grok-acct', selectedAgentId: 'agent_synth_42' }])

    const unary = vi.fn(async (method: string) => {
      if (method === 'ListGrokBotAgentSessions') return { sessions: [{ sessionId: 'grok_old_1' }] }
      if (method === 'StartFreshGrokBotConversation') {
        return { session: { session_id: 'grok_nested_iso_303' } }
      }
      return {}
    })
    const sendUserMessage = vi.fn(async () => ({ ok: true }))
    const fakeClient = { unary, sendUserMessage } as unknown as GrokConnectClient
    const watchReply = vi.fn(async (_client, args) => ({
      text: `Nested reply on ${args.sessionId}`,
      messages: [{ messageId: 'm1', text: `Nested reply on ${args.sessionId}` }]
    }))

    const exec = grokRelay(store, store, {
      getClient: async () => fakeClient,
      watchReply: watchReply as never,
      now: () => 1700_000_200_000,
      sessionPollDelayMs: 0
    })

    const res = await exec(makeLease({ turnIndex: 1 }), new AbortController().signal, async () => undefined)
    expect(res).toMatchObject({
      outcome: 'completed',
      providerSessionId: 'grok_nested_iso_303'
    })
    expect(unary.mock.calls.filter(([m]) => m === 'ListGrokBotAgentSessions')).toHaveLength(1)
  })

  it('RHEA-899: fails closed with GROK_ISOLATED_SESSION_UNAVAILABLE and zero sendUserMessage when ListGrokBotAgentSessions only has old or synthetic sessions', async () => {
    const dir = makeDir()
    const routeKey = 'hub-synth::grok::acct-owner::desktop-grok-1'
    const store = new RelaySessionStore({ userDataDir: dir })
    store.setBindings([{ routeKey, localAccountId: 'local-grok-acct', selectedAgentId: 'agent_synth_42' }])

    const unary = vi.fn(async (method: string) => {
      if (method === 'ListGrokBotAgentSessions') {
        return {
          sessions: [
            { sessionId: 'grok_existing_main_1', kind: 'main' },
            { sessionId: 'grok-default:agent_synth_42', kind: 'default' }
          ]
        }
      }
      if (method === 'StartFreshGrokBotConversation') return {}
      return {}
    })
    const sendUserMessage = vi.fn(async () => ({ ok: true }))
    const fakeClient = { unary, sendUserMessage } as unknown as GrokConnectClient

    const exec = grokRelay(store, store, {
      getClient: async () => fakeClient,
      watchReply: vi.fn() as never,
      sessionPollDelayMs: 0
    })

    const res = await exec(makeLease({ turnIndex: 1 }), new AbortController().signal, async () => undefined)
    expect(res).toEqual({
      outcome: 'failed',
      errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE'
    })
    expect(sendUserMessage).not.toHaveBeenCalled()
  })

  it('RHEA-899: returns auth_expired on 401/403/not-connected and RELAY_SESSION_NOT_OWNED when continuation whitelist is missing', async () => {
    const dir = makeDir()
    const routeKey = 'hub-synth::grok::acct-owner::desktop-grok-1'
    const store = new RelaySessionStore({ userDataDir: dir })
    store.setBindings([{ routeKey, localAccountId: 'local-grok-acct', selectedAgentId: 'agent_synth_42' }])

    for (const err of [
      new GrokConnectError(401, 'unauthorized', 'unauthenticated'),
      new GrokConnectError(403, 'forbidden', 'permission_denied'),
      new GrokConnectError(0, 'not connected', 'not-connected')
    ]) {
      const execAuth = grokRelay(store, store, {
        getClient: async () => {
          throw err
        }
      })
      const resAuth = await execAuth(makeLease({ turnIndex: 1 }), new AbortController().signal, async () => undefined)
      expect(resAuth).toEqual({ outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED' })
    }

    const execOwned = grokRelay(store, store, {
      getClient: async () => ({ unary: vi.fn(), sendUserMessage: vi.fn() }) as unknown as GrokConnectClient
    })
    const resNotOwned = await execOwned(
      makeLease({ turnIndex: 2, providerSessionId: 'grok_unowned_session_999' }),
      new AbortController().signal,
      async () => undefined
    )
    expect(resNotOwned).toEqual({ outcome: 'failed', errorMessage: 'RELAY_SESSION_NOT_OWNED' })
  })

  it('RHEA-902 P1-2: rejects StartFresh directly returning a pre-existing sessionId (top-level or nested), generic id fields, or unverified before-list with zero send & zero whitelist write', async () => {
    const routeKey = 'hub-synth::grok::acct-owner::desktop-grok-1'
    const cases: Array<{
      name: string
      beforeList: () => Promise<Record<string, unknown>>
      startFresh: Record<string, unknown>
      forbiddenId: string
    }> = [
      {
        name: 'top-level pre-existing sessionId',
        beforeList: async () => ({ sessions: [{ sessionId: 'user_main' }] }),
        startFresh: { sessionId: 'user_main' },
        forbiddenId: 'user_main'
      },
      {
        name: 'nested pre-existing session.session_id',
        beforeList: async () => ({ sessions: [{ session_id: 'user_main' }] }),
        startFresh: { session: { session_id: 'user_main' } },
        forbiddenId: 'user_main'
      },
      {
        name: 'protocol-ungrounded generic conversation.id',
        beforeList: async () => ({ sessions: [{ sessionId: 'user_main' }] }),
        startFresh: { conversation: { id: 'generic_conv_id' } },
        forbiddenId: 'generic_conv_id'
      },
      {
        name: 'before ListGrokBotAgentSessions failed (cannot verify isolation)',
        beforeList: async () => {
          throw new Error('temporary list error')
        },
        startFresh: { sessionId: 'unverified_direct_session' },
        forbiddenId: 'unverified_direct_session'
      }
    ]

    for (const tc of cases) {
      const dir = makeDir()
      const store = new RelaySessionStore({ userDataDir: dir })
      store.setBindings([{ routeKey, localAccountId: 'local-grok-acct', selectedAgentId: 'agent_synth_42' }])
      const unary = vi.fn(async (method: string) => {
        if (method === 'ListGrokBotAgentSessions') return await tc.beforeList()
        if (method === 'StartFreshGrokBotConversation') return tc.startFresh
        return {}
      })
      const sendUserMessage = vi.fn(async () => ({ ok: true }))
      const fakeClient = { unary, sendUserMessage } as unknown as GrokConnectClient
      const exec = grokRelay(store, store, {
        getClient: async () => fakeClient,
        watchReply: vi.fn() as never,
        sessionPollDelayMs: 0
      })

      const res = await exec(makeLease({ turnIndex: 1 }), new AbortController().signal, async () => undefined)
      expect(res, tc.name).toEqual({
        outcome: 'failed',
        errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE'
      })
      expect(sendUserMessage, tc.name).not.toHaveBeenCalled()
      expect(
        store.hasOwnedSession({
          hubId: 'hub-synth',
          accountId: 'acct-owner',
          conversationId: 'conv-dm-grok-1',
          routeKey,
          providerSessionId: tc.forbiddenId
        }),
        tc.name
      ).toBe(false)
    }
  })

  it('RHEA-904 P2-3: fails closed BEFORE calling StartFresh when pre-call session list has unknown structure or malformed/empty sessionId entries', async () => {
    const routeKey = 'hub-synth::grok::acct-owner::desktop-grok-1'
    const badBeforePayloads: Array<{ name: string; payload: unknown }> = [
      { name: 'empty object {}', payload: {} },
      { name: 'unknown outer key items', payload: { items: [{ sessionId: 'user_main' }] } },
      { name: 'non-array sessions field', payload: { sessions: 'not-an-array' } },
      { name: 'entry has only generic id', payload: { sessions: [{ id: 'user_main' }] } },
      { name: 'entry has empty sessionId', payload: { sessions: [{ sessionId: 'ok_1' }, { sessionId: '' }] } }
    ]

    for (const tc of badBeforePayloads) {
      const dir = makeDir()
      const store = new RelaySessionStore({ userDataDir: dir })
      store.setBindings([{ routeKey, localAccountId: 'local-grok-acct', selectedAgentId: 'agent_synth_42' }])
      const unary = vi.fn(async (method: string) => {
        if (method === 'ListGrokBotAgentSessions') return tc.payload
        if (method === 'StartFreshGrokBotConversation') return { sessionId: 'should_never_be_called' }
        return {}
      })
      const sendUserMessage = vi.fn(async () => ({ ok: true }))
      const exec = grokRelay(store, store, {
        getClient: async () => ({ unary, sendUserMessage }) as unknown as GrokConnectClient,
        watchReply: vi.fn() as never,
        sessionPollDelayMs: 0
      })

      const res = await exec(makeLease({ turnIndex: 1 }), new AbortController().signal, async () => undefined)
      expect(res, tc.name).toEqual({
        outcome: 'failed',
        errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE'
      })
      expect(unary.mock.calls.filter(([m]) => m === 'StartFreshGrokBotConversation'), tc.name).toHaveLength(0)
      expect(sendUserMessage, tc.name).not.toHaveBeenCalled()
    }

    // Post-StartFresh malformed list must also fail closed with zero sendUserMessage
    const dirPost = makeDir()
    const storePost = new RelaySessionStore({ userDataDir: dirPost })
    storePost.setBindings([{ routeKey, localAccountId: 'local-grok-acct', selectedAgentId: 'agent_synth_42' }])
    let listCall = 0
    const unaryPost = vi.fn(async (method: string) => {
      if (method === 'ListGrokBotAgentSessions') {
        listCall += 1
        if (listCall === 1) return { sessions: [{ sessionId: 'user_main' }] }
        return { sessions: [{ sessionId: 'user_main' }, { id: 'malformed_new' }] }
      }
      if (method === 'StartFreshGrokBotConversation') return {}
      return {}
    })
    const sendPost = vi.fn(async () => ({ ok: true }))
    const execPost = grokRelay(storePost, storePost, {
      getClient: async () => ({ unary: unaryPost, sendUserMessage: sendPost }) as unknown as GrokConnectClient,
      watchReply: vi.fn() as never,
      sessionPollDelayMs: 0
    })
    const resPost = await execPost(makeLease({ turnIndex: 1 }), new AbortController().signal, async () => undefined)
    expect(resPost).toEqual({ outcome: 'failed', errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE' })
    expect(sendPost).not.toHaveBeenCalled()

    // Explicit valid empty list { sessions: [] } still works cleanly
    const dirEmpty = makeDir()
    const storeEmpty = new RelaySessionStore({ userDataDir: dirEmpty })
    storeEmpty.setBindings([{ routeKey, localAccountId: 'local-grok-acct', selectedAgentId: 'agent_synth_42' }])
    const unaryEmpty = vi.fn(async (method: string) => {
      if (method === 'ListGrokBotAgentSessions') return { sessions: [] }
      if (method === 'StartFreshGrokBotConversation') return { sessionId: 'grok_brand_new_1' }
      return {}
    })
    const sendEmpty = vi.fn(async () => ({ ok: true }))
    const execEmpty = grokRelay(storeEmpty, storeEmpty, {
      getClient: async () => ({ unary: unaryEmpty, sendUserMessage: sendEmpty }) as unknown as GrokConnectClient,
      watchReply: vi.fn(async () => ({ text: 'ok', messages: [{ messageId: 'm1', text: 'ok' }] })) as never,
      sessionPollDelayMs: 0
    })
    const resEmpty = await execEmpty(makeLease({ turnIndex: 1 }), new AbortController().signal, async () => undefined)
    expect(resEmpty).toMatchObject({ outcome: 'completed', providerSessionId: 'grok_brand_new_1' })
  })

  it('calls InterruptGrokBotAgentRun on cancel and reports remote_interrupted only when RPC succeeds', async () => {
    const dir = makeDir()
    const routeKey = 'hub-synth::grok::acct-owner::desktop-grok-1'
    const store = new RelaySessionStore({ userDataDir: dir })
    store.setBindings([{ routeKey, localAccountId: 'local-grok-acct', selectedAgentId: 'agent_synth_42' }])

    let interruptShouldFail = false
    const unary = vi.fn(async (method: string) => {
      if (method === 'ListGrokBotAgentSessions') return { sessions: [] }
      if (method === 'StartFreshGrokBotConversation') return { sessionId: 'grok_iso_cancel_1' }
      if (method === 'InterruptGrokBotAgentRun') {
        if (interruptShouldFail) throw new Error('upstream unavailable')
        return { interrupted: true }
      }
      return {}
    })
    const sendUserMessage = vi.fn(async () => ({ ok: true }))
    const fakeClient = { unary, sendUserMessage } as unknown as GrokConnectClient
    const watchReply = vi.fn(async (_client, args) => {
      return await new Promise<never>((_resolve, reject) => {
        args.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
      })
    })

    const exec = grokRelay(store, store, {
      getClient: async () => fakeClient,
      watchReply: watchReply as never
    })

    // Case 1: Interrupt RPC succeeds -> remote_interrupted
    const ac1 = new AbortController()
    const p1 = exec(makeLease(), ac1.signal, async () => undefined)
    await new Promise((r) => setTimeout(r, 10))
    ac1.abort()
    expect(await p1).toEqual({ outcome: 'cancelled', cancellationOutcome: 'remote_interrupted' })
    expect(unary).toHaveBeenCalledWith(
      'InterruptGrokBotAgentRun',
      { agent_id: 'agent_synth_42', session_id: 'grok_iso_cancel_1', reason: 'user_interrupt' },
      'grokbot',
      expect.anything()
    )

    // Case 2: Interrupt RPC fails -> honest local_wait_aborted
    interruptShouldFail = true
    const ac2 = new AbortController()
    const p2 = exec(makeLease({ leaseId: 'njl_0003' }), ac2.signal, async () => undefined)
    await new Promise((r) => setTimeout(r, 10))
    ac2.abort()
    expect(await p2).toEqual({ outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' })
  })
})
