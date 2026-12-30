import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LocalNodeCollabJobLease } from '@shared/hub/botAvailability'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  ipcMain: { handle: vi.fn() },
  session: { fromPartition: vi.fn() },
  shell: { openExternal: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] }
}))

import { MuseChatChannel, streamChat, type MuseNativeClient, type MuseNativeGateway } from '../muse-native'
import type { SubscriptionHandle } from '../muse-native/gateway'
import { museRelay } from './museRelay'
import { RelaySessionStore } from './relaySessionStore'

class FakeMuseGateway extends EventEmitter {
  phase = 'ready'
  ready = true
  private emitSub?: (raw: Record<string, unknown>) => void
  readonly requests: Array<{ method: string; params: unknown }> = []
  private nextSessionCounter = 0
  approvalsResponse: unknown = { approvals: [{ id: 'apr_synth_001', status: 'pending' }] }

  isReady(): boolean {
    return this.ready && this.phase === 'ready'
  }

  async connect(): Promise<void> {
    this.ready = true
  }

  async subscribe(
    method: string,
    params: Record<string, unknown>,
    onEvent: (raw: Record<string, unknown>) => void,
    _signal?: AbortSignal,
    onDispatched?: () => void
  ): Promise<SubscriptionHandle> {
    if (method === 'chat.stream') {
      onDispatched?.()
      const sid = String(params['session_id'] ?? 'sess_unknown')
      return {
        ack: Promise.resolve({ session_id: sid, message_id: `usr_${sid}` }),
        done: Promise.resolve(),
        cancel: () => undefined
      }
    }
    this.emitSub = onEvent
    return {
      ack: Promise.resolve({ ok: true }),
      done: new Promise(() => undefined),
      cancel: () => undefined
    }
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params })
    if (method === 'session.start') {
      this.nextSessionCounter += 1
      return { ok: true, result: { session_id: `muse_iso_${this.nextSessionCounter}` } }
    }
    if (method === 'egress.approvals') {
      return { ok: true, result: this.approvalsResponse }
    }
    if (method === 'chat.cancel') {
      return { ok: true, result: { cancelled: true } }
    }
    return { ok: true, result: {} }
  }

  pushEvent(name: string, payload: Record<string, unknown>, seq = 0): void {
    this.emitSub?.({ type: 'event', event: name, seq, payload })
  }
}

const tempDirs: string[] = []
function makeStore(): { dir: string; store: RelaySessionStore } {
  const dir = mkdtempSync(join(tmpdir(), 'botark-muse-relay-'))
  tempDirs.push(dir)
  return { dir, store: new RelaySessionStore({ userDataDir: dir }) }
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
    providerId: 'meta-muse' as const,
    botId: 'desktop-muse-1'
  }
  return {
    jobKind: 'group_chat_relay',
    jobPurpose: 'direct_dm',
    conversationId: 'conv-dm-muse-1',
    prompt: 'Hello isolated Muse',
    leaseId: 'njl_0001',
    runId: 'run_1',
    collabThreadId: 'conv-dm-muse-1',
    collabScopeKey: 'scope_1',
    dedupKey: 'a'.repeat(64),
    targetRoute: route,
    targetRouteKey: 'hub-synth::meta-muse::acct-owner::desktop-muse-1',
    callerRoute: route,
    callerDisplayName: 'SynthOwner',
    topicKey: 'dm',
    turnIndex: 1,
    isolatedSessionMode: 'fresh_session',
    includesFullHistory: false,
    providerSessionId: null,
    collabProviderSessionId: null,
    systemPrefix: '',
    coreQuestion: 'Hello isolated Muse',
    authorizedExcerpts: [],
    leaseExpiresAtMs: Date.now() + 60_000,
    timeoutMs: 30_000,
    ...overrides
  }
}

describe('museRelay isolated execution (P0-2)', () => {
  it('runs concurrent dual session_id streams without aborting desktop turn or leaking frames', async () => {
    const fakeGw = new FakeMuseGateway()
    const channel = new MuseChatChannel(fakeGw as unknown as MuseNativeGateway)
    const client: MuseNativeClient = {
      accountId: 'local-muse-acct',
      nodeId: 'muse-node-1',
      gateway: fakeGw as unknown as MuseNativeGateway,
      chat: channel
    }

    const { store } = makeStore()
    const routeKey = 'hub-synth::meta-muse::acct-owner::desktop-muse-1'
    store.setBindings([{ routeKey, localAccountId: 'local-muse-acct' }])

    const desktopUpdates: string[] = []
    const relayProgress: Array<{ phase: string; progressPreview?: string }> = []

    await channel.ensure()
    // Start a desktop primary session concurrently on session_id = 'desktop_primary_sess'
    const desktopTurn = streamChat(
      client.gateway,
      channel,
      {
        text: 'Desktop message',
        nodeId: client.nodeId,
        sessionId: 'desktop_primary_sess',
        strictSessionIsolation: true
      },
      (u) => desktopUpdates.push(u.text),
      { settleMs: 10, timeoutMs: 5_000 }
    )

    // Start an isolated direct DM relay turn concurrently on the SAME Muse account
    const execute = museRelay(store, store, { getReadyClient: () => client })
    const relayAc = new AbortController()
    const relayTurn = execute(makeLease(), relayAc.signal, async (p) => {
      relayProgress.push({ phase: p.phase, progressPreview: p.progressPreview })
    })

    // Wait for both turns to dispatch and mint isolated session muse_iso_1
    await new Promise((r) => setTimeout(r, 30))

    // Interleave frames for desktop session, relay session, AND an unqualified frame missing session_id
    fakeGw.pushEvent('delta.text_append', { session_id: 'desktop_primary_sess', message_id: 'msg_d1', text: 'Desktop-only reply' }, 1)
    fakeGw.pushEvent('delta.text_append', { message_id: 'msg_unqualified', text: 'LEAKED_GLOBAL_TEXT' }, 2)
    fakeGw.pushEvent('delta.text_append', { session_id: 'muse_iso_1', message_id: 'msg_r1', text: 'Relay-only reply' }, 3)

    fakeGw.pushEvent('delta.message_done', { session_id: 'desktop_primary_sess', message_id: 'msg_d1', status: 'completed', content: [{ type: 'text', text: 'Desktop-only reply' }] }, 4)
    fakeGw.pushEvent('delta.message_done', { session_id: 'muse_iso_1', message_id: 'msg_r1', status: 'completed', content: [{ type: 'text', text: 'Relay-only reply' }] }, 5)

    const [desktopResult, relayResult] = await Promise.all([desktopTurn, relayTurn])
    channel.stop()

    expect(desktopResult.text).toBe('Desktop-only reply')
    expect(desktopUpdates.join(' ')).not.toContain('Relay-only')
    expect(desktopUpdates.join(' ')).not.toContain('LEAKED_GLOBAL_TEXT')
    expect(relayResult).toMatchObject({
      outcome: 'completed',
      replyText: 'Relay-only reply',
      providerSessionId: 'muse_iso_1'
    })
    expect(relayProgress.some((p) => p.phase === 'accepted_by_platform')).toBe(true)
    expect(JSON.stringify(relayProgress)).not.toContain('Desktop-only')
    expect(JSON.stringify(relayProgress)).not.toContain('LEAKED_GLOBAL_TEXT')
  })

  it('reports waiting_platform_approval with platformApprovalRef on needs_approval', async () => {
    const fakeGw = new FakeMuseGateway()
    const channel = new MuseChatChannel(fakeGw as unknown as MuseNativeGateway)
    const client: MuseNativeClient = {
      accountId: 'local-muse-acct',
      nodeId: 'muse-node-1',
      gateway: fakeGw as unknown as MuseNativeGateway,
      chat: channel
    }

    const { store } = makeStore()
    const routeKey = 'hub-synth::meta-muse::acct-owner::desktop-muse-1'
    store.setBindings([{ routeKey, localAccountId: 'local-muse-acct' }])

    const reports: Array<{ phase: string; platformApprovalRef?: string }> = []
    const execute = museRelay(store, store, { getReadyClient: () => client })
    const relayAc = new AbortController()
    const turn = execute(makeLease(), relayAc.signal, async (p) => {
      reports.push({ phase: p.phase, platformApprovalRef: p.platformApprovalRef })
    })

    await new Promise((r) => setTimeout(r, 30))
    fakeGw.pushEvent('agent.status', { session_id: 'muse_iso_1', activity_code: 'needs_approval' }, 1)
    await new Promise((r) => setTimeout(r, 30))

    fakeGw.pushEvent('agent.status', { session_id: 'muse_iso_1', activity_code: 'idle' }, 2)
    fakeGw.pushEvent('delta.message_done', { session_id: 'muse_iso_1', message_id: 'msg_r1', status: 'completed', content: [{ type: 'text', text: 'Approved and done' }] }, 3)

    const res = await turn
    channel.stop()
    expect(reports).toContainEqual({
      phase: 'waiting_platform_approval',
      platformApprovalRef: 'apr_synth_001'
    })
    expect(res).toMatchObject({ outcome: 'completed', replyText: 'Approved and done' })
  })

  it('rejects non-ready native gateway and unwhitelisted providerSessionId (fail-closed)', async () => {
    const fakeGw = new FakeMuseGateway()
    fakeGw.phase = 'connecting'
    fakeGw.ready = false
    const channel = new MuseChatChannel(fakeGw as unknown as MuseNativeGateway)
    const client: MuseNativeClient = {
      accountId: 'local-muse-acct',
      nodeId: 'muse-node-1',
      gateway: fakeGw as unknown as MuseNativeGateway,
      chat: channel
    }
    const { store } = makeStore()
    const routeKey = 'hub-synth::meta-muse::acct-owner::desktop-muse-1'
    store.setBindings([{ routeKey, localAccountId: 'local-muse-acct' }])

    const execute = museRelay(store, store, { getReadyClient: () => client })
    const resNotReady = await execute(makeLease(), new AbortController().signal, async () => undefined)
    expect(resNotReady).toEqual({ outcome: 'failed', errorMessage: 'PROVIDER_GATEWAY_NOT_READY' })

    fakeGw.phase = 'ready'
    fakeGw.ready = true
    const resForeignSession = await execute(
      makeLease({ turnIndex: 2, providerSessionId: 'foreign-desktop-session' }),
      new AbortController().signal,
      async () => undefined
    )
    expect(resForeignSession).toEqual({ outcome: 'failed', errorMessage: 'RELAY_SESSION_NOT_OWNED' })
    expect(fakeGw.requests).toHaveLength(0)
    channel.stop()
  })
})
