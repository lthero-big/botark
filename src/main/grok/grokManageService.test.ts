import diagnostics from 'node:diagnostics_channel'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TLSSocket } from 'node:tls'
import { Agent, fetch as undiciFetch } from 'undici'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GrokManageResult, GrokManageWriteRequest } from '@shared/grokManage'
import {
  defaultAccount, MARKER, sendRawWrites, startByteCounter, startFakeGrok, startHttpProxy, startSocksProxy,
  TEST_LOCALHOST_CERT, type FakeGrok, type WriteBehavior
} from '../../../tests/grok-manage/fakeGrok'
import { GrokConnectClient } from './connectClient'
import { GrokManageJournal, GROK_JOURNAL_MAX_PER_ACCOUNT, type GrokManageRecord } from './grokManageJournal'
import { GrokManageService, GROK_MANAGE_RELEASE_AFTER_MS, type GrokManageCredential, type GrokManageDeps } from './grokManageService'
import { GrokManageWriter, routeFromSystemProxy, type GrokManageWriteInput } from './grokManageWriter'

/** Lets a test make the disk write short or fail; otherwise the real functions run. */
const disk = vi.hoisted(() => ({
  writeSync: undefined as ((real: (...args: unknown[]) => number, args: unknown[]) => number) | undefined,
  fsyncSync: undefined as (() => void) | undefined,
  openedForSync: [] as string[]
}))
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>()
  const writeSync = real.writeSync as unknown as (...args: unknown[]) => number
  return {
    ...real,
    writeSync: (...args: unknown[]) => (disk.writeSync ? disk.writeSync(writeSync, args) : writeSync(...args)),
    fsyncSync: (fd: number) => { disk.fsyncSync?.(); real.fsyncSync(fd) },
    openSync: (path: string, flags: string, mode?: number) => {
      if (flags === 'r') disk.openedForSync.push(path)
      return real.openSync(path, flags, mode)
    }
  }
})

let fake: FakeGrok
let dir: string
let readAgent: Agent
const cleanups: (() => Promise<unknown> | void)[] = []
const consoleSpies: ReturnType<typeof vi.spyOn>[] = []

beforeEach(async () => {
  fake = await startFakeGrok()
  fake.state.accounts.set('token-a', defaultAccount())
  dir = mkdtempSync(join(tmpdir(), 'grok-manage-'))
  // Keep-alive pool for reads, so "a different connection" is a real assertion.
  readAgent = new Agent({ connect: { ca: TEST_LOCALHOST_CERT } })
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    consoleSpies.push(vi.spyOn(console, level).mockImplementation(() => undefined))
  }
})

afterEach(async () => {
  Object.assign(disk, { writeSync: undefined, fsyncSync: undefined, openedForSync: [] })
  for (const spy of consoleSpies.splice(0)) spy.mockRestore()
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await readAgent.destroy()
  await fake.close()
  rmSync(dir, { recursive: true, force: true })
})

/** Everything a real login does to the service, controllable from a test. */
class Login {
  revision = 1
  controller = new AbortController()
  credential: GrokManageCredential | undefined
  constructor(token: string) {
    this.credential = { accessToken: token, expiresAtMs: Date.now() + 3_600_000 }
  }
  signOut(): void {
    this.revision++
    this.credential = undefined
    this.controller.abort()
    this.controller = new AbortController()
  }
}

function setup(overrides: Partial<GrokManageDeps> = {}) {
  const logins = new Map([['acc-a', new Login('token-a')]])
  const login = (accountId: string): Login => logins.get(accountId)!
  const deps: GrokManageDeps = {
    baseUrl: fake.baseUrl,
    journal: new GrokManageJournal(dir),
    writer: new GrokManageWriter({ ca: TEST_LOCALHOST_CERT }),
    writesEnabled: () => true,
    credentialRevision: (id) => login(id).revision,
    credentialSignal: (id) => login(id).controller.signal,
    loadCredential: async (id) => login(id).credential,
    refreshCredential: async () => undefined,
    buildHeaders: (_id, credential) => ({ 'content-type': 'application/json', authorization: `Bearer ${credential.accessToken}` }),
    readList: (id, call, signal) => new GrokConnectClient({
      baseUrl: fake.baseUrl,
      auth: { accessToken: login(id).credential?.accessToken ?? 'signed-out' },
      fetchImpl: ((url: string, init: object) => undiciFetch(url, { ...init, dispatcher: readAgent })) as unknown as typeof fetch
    }).unary(call.method, call.body, 'grokbot', signal),
    resolveRoute: async () => ({ kind: 'direct' }),
    powerEpoch: () => 0,
    rereadDelaysMs: [0, 5, 5],
    ...overrides
  }
  return { service: new GrokManageService(deps), deps, logins, login: login('acc-a') }
}

let sequence = 0
const taskWrite = (extra: Partial<Extract<GrokManageWriteRequest, { op: 'grok.task.complete' }>> = {}): GrokManageWriteRequest => ({
  op: 'grok.task.complete', operationId: `operation-${++sequence}`, accountId: 'acc-a', agentId: 'agent-1', targetId: 'task-1', seenDone: false, ...extra
})
const toggle = (category: 'automation' | 'routine', targetId: string, enabled: boolean): GrokManageWriteRequest => ({
  op: 'grok.automation.set_enabled', operationId: `operation-${++sequence}`, accountId: 'acc-a', agentId: 'agent-1',
  targetId, category, enabled, seenEnabled: !enabled
})
const records = (): GrokManageRecord[] => readdirSync(dir).filter((name) => name.endsWith('.json'))
  .map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as GrokManageRecord)

describe('counting server', () => {
  it('counts every write it receives', async () => {
    await sendRawWrites(fake, 'token-a', 3)
    expect(fake.state.posts).toBe(3)
    expect(fake.state.writes).toHaveLength(3)
    expect(new Set(fake.state.writes.map((write) => write.connection)).size).toBe(3)
  })
})

describe('undici final check gate', () => {
  const input = (baseUrl: string, extra: Partial<GrokManageWriteInput>): GrokManageWriteInput => ({
    url: `${baseUrl}/service/Method`, headers: {}, body: '{}', route: { kind: 'direct' },
    signal: AbortSignal.timeout(5_000), abortCode: () => 'canceled', beforeDeliver: () => null, ...extra
  })

  for (const routeKind of ['direct', 'http', 'socks5'] as const) {
    it(`runs after TLS and before any request byte (${routeKind})`, async () => {
      const target = await startByteCounter()
      cleanups.push(target.close)
      const proxy = routeKind === 'http' ? await startHttpProxy() : routeKind === 'socks5' ? await startSocksProxy() : undefined
      if (proxy) cleanups.push(proxy.close)
      const route = proxy ? { kind: 'proxy' as const, url: `${routeKind}://127.0.0.1:${proxy.port}` } : { kind: 'direct' as const }
      let bytesAtCheck = -1
      let ready: TLSSocket | undefined
      let tlsAtCheck: unknown
      const onConnected = (message: unknown): void => {
        const { socket } = message as { socket: TLSSocket }
        if (socket.encrypted) ready = socket
      }
      diagnostics.subscribe('undici:client:connected', onConnected)
      cleanups.push(() => { diagnostics.unsubscribe('undici:client:connected', onConnected) })
      const refused = await new GrokManageWriter({ ca: TEST_LOCALHOST_CERT }).send(input(target.baseUrl, {
        route,
        beforeDeliver: () => {
          bytesAtCheck = target.seen.bytes
          tlsAtCheck = { authorized: ready?.authorized, cipher: Boolean(ready?.getCipher()?.name) }
          return 'permit_expired'
        }
      }))
      expect(refused).toEqual({ phase: 'not_sent', code: 'permit_expired' })
      await vi.waitFor(() => expect(target.seen.closed).toBe(1))
      // TLS was finished and the certificate verified when the check ran.
      expect(tlsAtCheck).toMatchObject({ authorized: true, cipher: true })
      expect(bytesAtCheck).toBe(0)
      expect(target.seen).toMatchObject({ connections: 1, bytes: 0 })
      if (proxy) expect(proxy.tunnels).toHaveLength(1)
    })
  }

  it('writes in the same synchronous turn as the check', async () => {
    const order: string[] = []
    const { Socket } = await import('node:net')
    const write = Socket.prototype.write
    const spy = vi.spyOn(Socket.prototype, 'write').mockImplementation(function (this: InstanceType<typeof Socket>, ...args: unknown[]) {
      if (String(args[0]).startsWith('POST ')) order.push('write')
      return (write as (...a: unknown[]) => boolean).apply(this, args)
    })
    try {
      const sent = await new GrokManageWriter({ ca: TEST_LOCALHOST_CERT }).send(input(fake.baseUrl, {
        beforeDeliver: () => {
          order.push('check')
          process.nextTick(() => order.push('next tick'))
          queueMicrotask(() => order.push('microtask'))
          return null
        }
      }))
      expect(sent.phase).toBe('rejected')
    } finally {
      spy.mockRestore()
    }
    expect(order.slice(0, 2)).toEqual(['check', 'write'])
    expect(order).toHaveLength(4)
  })

  it('reports a certificate it cannot verify as not sent', async () => {
    const target = await startByteCounter()
    cleanups.push(target.close)
    const check = vi.fn(() => null)
    expect(await new GrokManageWriter().send(input(target.baseUrl, { beforeDeliver: check }))).toEqual({ phase: 'not_sent', code: 'connect_failed' })
    expect(check).not.toHaveBeenCalled()
    expect(target.seen.bytes).toBe(0)
  })
})

describe('normal writes', () => {
  it.each([
    ['task', () => taskWrite(), 'MarkGrokBotAgentTaskDone', { agent_id: 'agent-1', task_id: 'task-1' }],
    ['automation', () => toggle('automation', 'auto-1', false), 'SetGrokBotAgentAutomationEnabled', { agent_id: 'agent-1', automation_id: 'auto-1', is_enabled: false }],
    ['routine', () => toggle('routine', 'routine-1', true), 'SetGrokBotAgentRoutineEnabled', { agent_id: 'agent-1', automation_id: 'routine-1', is_enabled: true }]
  ])('sends %s exactly once, on its own connection', async (_name, request, method, body) => {
    const { service } = setup()
    expect(await service.handle(request())).toEqual({ outcome: 'succeeded', code: 'ok' })
    expect(fake.state.posts).toBe(1)
    expect(fake.state.writes).toMatchObject([{ method, body, account: 'token-a' }])
    expect(fake.state.reads.length).toBeGreaterThanOrEqual(2)
    expect(fake.state.reads.map((read) => read.connection)).not.toContain(fake.state.writes[0]!.connection)
    expect(records()).toMatchObject([{ state: 'succeeded' }])
  })

  it('uses a new connection for every write', async () => {
    const { service } = setup()
    await service.handle(taskWrite())
    await service.handle(taskWrite({ targetId: 'task-2' }))
    expect(new Set(fake.state.writes.map((write) => write.connection)).size).toBe(2)
  })

  it('serializes one category and answers a second click without sending', async () => {
    const { service } = setup()
    const results = await Promise.all([service.handle(taskWrite()), service.handle(taskWrite()), service.handle(taskWrite({ targetId: 'task-2' }))])
    expect(results.map((result) => result.outcome)).toEqual(['succeeded', 'already_in_state', 'succeeded'])
    expect(fake.state.posts).toBe(2)
  })

  it('returns the recorded result for a repeated operation ID and refuses other parameters', async () => {
    const { service, deps } = setup()
    const request = taskWrite()
    const [first, second] = await Promise.all([service.handle(request), service.handle(request)])
    expect(second).toEqual(first)
    const restarted = new GrokManageService({ ...deps, journal: new GrokManageJournal(dir) })
    expect(await restarted.handle(request)).toEqual(first)
    expect(await restarted.handle({ ...request, targetId: 'task-2' } as GrokManageWriteRequest)).toEqual({ outcome: 'not_sent', code: 'operation_conflict' })
    expect(fake.state.posts).toBe(1)
  })

  it.each(['http', 'socks5'] as const)('sends once through a %s proxy', async (scheme) => {
    const proxy = scheme === 'http' ? await startHttpProxy() : await startSocksProxy()
    cleanups.push(proxy.close)
    const { service } = setup({ resolveRoute: async () => ({ kind: 'proxy', url: `${scheme}://127.0.0.1:${proxy.port}` }) })
    expect(await service.handle(taskWrite())).toMatchObject({ outcome: 'succeeded' })
    expect(fake.state.posts).toBe(1)
    expect(proxy.tunnels).toEqual([`localhost:${fake.port}`])
  })
})

it('still sends with a permit just inside its limit and a list proven complete', async () => {
  let clock = Date.now()
  const now = () => clock
  const journal = new GrokManageJournal(dir, now)
  const start = journal.start.bind(journal)
  vi.spyOn(journal, 'start').mockImplementation((record) => { start(record); clock += 4_999 })
  fake.state.listExtra = { pagination: { offset: 0, hasMore: false, totalPages: 1, totalCount: 2, nextCursor: '' } }
  const { service } = setup({ journal, now, monotonicNow: now })
  expect(await service.handle(taskWrite(), { acquirePermit: async () => true })).toMatchObject({ outcome: 'succeeded' })
  expect(fake.state.posts).toBe(1)
})

describe('refused before sending: zero writes', () => {
  const refused = async (request: unknown, code: string, overrides: Partial<GrokManageDeps> = {}, options = {}) => {
    const { service } = setup(overrides)
    expect(await service.handle(request, options)).toMatchObject({ outcome: 'not_sent', code })
    expect(fake.state.posts).toBe(0)
  }
  const account = () => fake.state.accounts.get('token-a')!

  it('missing ID, even at the requested position or under the same title', async () => {
    account().tasks = [{ title: 'task-1', done: false }]
    await refused(taskWrite(), 'target_not_found')
    await refused(taskWrite({ targetId: '0' }), 'target_not_found')
  })
  it('only a non-formal outer ID', async () => {
    account().tasks = [{ id: 'task-1', done: false }]
    await refused(taskWrite(), 'target_id_conflict')
  })
  it('duplicate ID', async () => {
    account().tasks.push({ taskId: 'task-1', title: 'copy', done: false })
    await refused(taskWrite(), 'target_ambiguous')
  })
  it('nested ID differs from the outer one', async () => {
    account().automations[0]!['recordJson'] = JSON.stringify({ id: 'auto-other' })
    await refused(toggle('automation', 'auto-1', false), 'target_id_conflict')
    await refused(toggle('automation', 'auto-other', false), 'target_id_conflict')
  })
  it('nested record cannot be parsed', async () => {
    account().automations[0]!['recordJson'] = '{broken'
    await refused(toggle('automation', 'auto-1', false), 'target_id_conflict')
  })
  it('missing or contradictory state', async () => {
    delete account().automations[0]!['isEnabled']
    await refused(toggle('automation', 'auto-1', false), 'target_state_unknown')
    account().tasks[0]!['status'] = 'TASK_STATUS_DONE'
    await refused(taskWrite(), 'target_state_unknown')
  })
  it('wrong category', async () => {
    await refused(toggle('routine', 'auto-1', false), 'target_not_found')
    account().automations[0]!['kind'] = 'ROUTINE'
    await refused(toggle('automation', 'auto-1', false), 'target_id_conflict')
  })
  it('row of another agent', async () => {
    account().tasks[0]!['agentId'] = 'agent-2'
    await refused(taskWrite(), 'target_id_conflict')
  })
  it('same names under another account', async () => {
    const other = defaultAccount()
    other.tasks[0]!['taskId'] = 'task-of-b'
    fake.state.accounts.set('token-b', other)
    const { service, logins } = setup()
    logins.set('acc-b', new Login('token-b'))
    expect(await service.handle(taskWrite({ targetId: 'task-of-b' }))).toMatchObject({ code: 'target_not_found' })
    expect(fake.state.posts).toBe(0)
    expect(await service.handle(taskWrite({ accountId: 'acc-b', targetId: 'task-of-b' }))).toMatchObject({ outcome: 'succeeded' })
    expect(fake.state.writes.map((write) => write.account)).toEqual(['token-b'])
  })
  it('unread pages', async () => {
    fake.state.listExtra = { nextPageToken: 'more' }
    await refused(taskWrite(), 'list_incomplete')
  })
  it('unknown list format, or a failed read', async () => {
    account().tasks = 'nope' as never
    await refused(taskWrite(), 'list_format_unknown')
    fake.state.listStatus = 500
    await refused(taskWrite(), 'list_read_failed')
  })
  it('value changed since it was seen', async () => {
    account().tasks[0]!['done'] = true
    const { service } = setup()
    expect(await service.handle(taskWrite())).toMatchObject({ outcome: 'already_in_state' })
    expect(await service.handle({ ...toggle('automation', 'auto-1', false), seenEnabled: false } as GrokManageWriteRequest)).toMatchObject({ code: 'value_changed' })
    expect(fake.state.posts).toBe(0)
  })
  it('switch off, no authorization, no permit', async () => {
    await refused(taskWrite(), 'writes_disabled', { writesEnabled: () => false })
    await refused(taskWrite(), 'not_authorized', {}, { authorized: () => false })
    await refused(taskWrite(), 'permit_denied', {}, { acquirePermit: async () => false })
  })
  it('permit answered after five seconds', async () => {
    let clock = 1_000_000_000_000
    await refused(taskWrite(), 'permit_expired', {
      now: () => clock, monotonicNow: () => clock,
      loadCredential: async () => ({ accessToken: 'token-a', expiresAtMs: clock + 3_600_000 })
    }, { acquirePermit: async () => { clock += 5_000; return true } })
    expect(records()).toMatchObject([{ state: 'aborted', result: { code: 'permit_expired' } }])
  })
  it('sleep or clock change between permit and delivery', async () => {
    let epoch = 0
    await refused(taskWrite(), 'system_suspended', { powerEpoch: () => epoch }, { acquirePermit: async () => { epoch++; return true } })
    let wall = Date.now()
    await refused(taskWrite(), 'system_suspended', { now: () => wall }, { acquirePermit: async () => { wall -= 60_000; return true } })
  })
  it('unclear proxy', async () => {
    await refused(taskWrite(), 'proxy_unresolved', { resolveRoute: async () => null })
    await refused(taskWrite(), 'proxy_unresolved', { resolveRoute: async () => { throw new Error(MARKER) } })
  })
  it('proxy refuses the tunnel', async () => {
    const proxy = await startHttpProxy(true)
    cleanups.push(proxy.close)
    await refused(taskWrite(), 'connect_failed', { resolveRoute: async () => ({ kind: 'proxy', url: `http://127.0.0.1:${proxy.port}` }) })
  })
  it('login missing, unknown expiry, or refresh failed', async () => {
    await refused(taskWrite(), 'login_required', { loadCredential: async () => undefined })
    await refused(taskWrite(), 'login_required', { loadCredential: async () => ({ accessToken: 'token-a', expiresAtMs: null }) })
    await refused(taskWrite(), 'login_required', { loadCredential: async () => ({ accessToken: 'token-a', expiresAtMs: Date.now() + 59_000 }) })
  })
  it('refreshes a token that is about to expire before sending', async () => {
    const refreshCredential = vi.fn(async () => ({ accessToken: 'token-a', expiresAtMs: Date.now() + 3_600_000 }))
    const { service } = setup({ loadCredential: async () => ({ accessToken: 'old', expiresAtMs: Date.now() + 30_000 }), refreshCredential })
    expect(await service.handle(taskWrite())).toMatchObject({ outcome: 'succeeded' })
    expect(refreshCredential).toHaveBeenCalledOnce()
    expect(fake.state.writes[0]!.account).toBe('token-a')
  })
  it('only one page of the list, however the response says so', async () => {
    account().tasks = [{ taskId: 'task-1', done: false }]
    for (const extra of [
      { totalCount: 2 }, { total_count: '2' }, { total: 0 }, { totalSize: 'many' }, { cursor: 'x' }, { page_token: 'x' }, { endCursor: 'x' },
      { nextOffset: 1 }, { totalPages: 2 }, { pagination: 'x' }, { pagination: {}, page_info: { hasMore: true } }, { pageInfo: { totalCount: 2 } },
      { pagination: { pageInfo: { nextCursor: 'x' } } }
    ]) {
      fake.state.listExtra = extra
      await refused(taskWrite(), 'list_incomplete')
    }
  })
  it.each([
    { pageInfo: { hasMorePages: true } },
    { pagination: { offset: 50, hasMore: false } },
    { totalPages: -1 },
    { totalPages: 0 }, { totalPages: 1.5 }, { totalCount: -1 }, { offset: 50 }, { offset: '50' }, { offset: -1 },
    { hasMorePages: true }, { has_more_results: true },
    { pagination: { remaining: 3 } }, { pageInfo: { currentPage: 2 } }, { paging: { unheardOf: null } },
    { pagination: { pageInfo: { unheardOf: false } } },
    { remainingItems: 3 }, { page: 2 }, { unheardOf: 'x' },
    // Harmless values under names that only resemble a known field.
    { hasPreview: false }, { pagination: { hasPreview: false } }, { customCursor: '' },
    { pagination: { customCursor: '' } }, { pagination: { pageInfo: { hasPreview: false } } }, { hasMoreover: false }, { hasNextSteps: false },
    { customPageToken: '' }, { nextOffset: null }, { HasMore: false }, { TOTAL: 1 }, { PageInfo: {} }, { totalRows: 1 }
  ])('single open task with paging that does not prove the list complete: %j', async (extra) => {
    account().tasks = [{ taskId: 'task-1', done: false }]
    fake.state.listExtra = extra
    await refused(taskWrite(), 'list_incomplete')
    expect(fake.state.reads).toHaveLength(1)
  })
  it.each([
    ['reaches', 5_000, 'both'], ['passes', 5_050, 'both'], ['passes by wall clock only', 5_050, 'wall'], ['passes by monotonic clock only', 5_050, 'mono']
  ] as const)('reading the switch in the final check %s the permit limit (%i ms, %s)', async (_name, end, which) => {
    const clock = { wall: Date.now(), mono: 1_000 }
    const advance = (ms: number): void => { clock.wall += ms; clock.mono += ms }
    const now = () => clock.wall
    const journal = new GrokManageJournal(dir, now)
    const start = journal.start.bind(journal)
    let final = false
    vi.spyOn(journal, 'start').mockImplementation((record) => {
      start(record)
      advance(4_950)
      final = true
    })
    const writesEnabled = vi.fn(() => {
      if (final) {
        final = false
        if (which !== 'mono') clock.wall += end - 4_950
        if (which !== 'wall') clock.mono += end - 4_950
      }
      return true
    })
    await refused(taskWrite(), 'permit_expired', { journal, now, monotonicNow: () => clock.mono, writesEnabled }, { acquirePermit: async () => true })
    expect(final).toBe(false)
    expect(records()).toMatchObject([{ state: 'aborted', result: { code: 'permit_expired' } }])
  })
  it.each([
    ['the total time', 'timeout_before_send', 25_000, 3_600_000],
    ['the token life', 'timeout_before_send', 1_000, 61_000]
  ])('reading the switch in the final check uses up %s', async (_name, code, cost, life) => {
    let clock = Date.now()
    const now = () => clock
    const journal = new GrokManageJournal(dir, now)
    const start = journal.start.bind(journal)
    let final = false
    vi.spyOn(journal, 'start').mockImplementation((record) => { start(record); final = true })
    await refused(taskWrite(), code, {
      journal, now, monotonicNow: now,
      loadCredential: async () => ({ accessToken: 'token-a', expiresAtMs: clock + life }),
      writesEnabled: () => { if (final) { final = false; clock += cost } return true }
    })
    expect(records()).toMatchObject([{ state: 'aborted' }])
  })
  it('both spellings of the nested record in one row', async () => {
    const row = account().automations[0]!
    for (const [recordJson, record_json] of [['auto-other', 'auto-1'], ['auto-1', 'auto-other'], ['auto-1', 'auto-1']]) {
      row['recordJson'] = JSON.stringify({ id: recordJson })
      row['record_json'] = JSON.stringify({ id: record_json })
      await refused(toggle('automation', 'auto-1', false), 'target_id_conflict')
    }
  })
  it('login has less than a minute left once connected', async () => {
    // A real two-second connect: the relay holds the TCP connection before TLS can start.
    const relay = createServer((socket) => {
      setTimeout(() => {
        const upstream = connect(fake.port, '127.0.0.1')
        socket.pipe(upstream).pipe(socket)
        for (const end of [socket, upstream]) end.on('error', () => { socket.destroy(); upstream.destroy() })
      }, 2_000)
    })
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => { relay.close() })
    await refused(taskWrite(), 'timeout_before_send', {
      baseUrl: `https://localhost:${(relay.address() as AddressInfo).port}`,
      loadCredential: async () => ({ accessToken: 'token-a', expiresAtMs: Date.now() + 61_000 })
    })
    expect(records()).toMatchObject([{ state: 'aborted' }])
  })
  it('total time used up at the final check, before its timer has fired', async () => {
    let clock = Date.now()
    const now = () => clock
    const journal = new GrokManageJournal(dir, now)
    const start = journal.start.bind(journal)
    vi.spyOn(journal, 'start').mockImplementation((record) => { start(record); clock += 25_000 })
    await refused(taskWrite(), 'timeout_before_send', { journal, now, monotonicNow: now })
    expect(records()).toMatchObject([{ state: 'aborted' }])
  })
  it('proxy settings that cannot be read', async () => {
    await refused(taskWrite(), 'proxy_unresolved', { resolveRoute: async () => { throw new Error(MARKER) } })
    for (const answer of ['direct', ';DIRECT;', 'DIRECT;', ' DIRECT']) {
      await refused(taskWrite(), 'proxy_unresolved', { resolveRoute: async () => routeFromSystemProxy(answer) })
    }
  })
  it('first journal write fails, makes no progress, or the new directory cannot be synced', async () => {
    disk.writeSync = () => { throw new Error('ENOSPC') }
    await refused(taskWrite(), 'journal_unavailable')
    disk.writeSync = () => 0
    await refused(taskWrite(), 'journal_unavailable')
    disk.writeSync = undefined
    disk.fsyncSync = () => { throw new Error('EIO') }
    await refused(taskWrite(), 'journal_unavailable', { journal: new GrokManageJournal(join(dir, 'new')) })
  })
  it('extra or malformed fields', async () => {
    await refused({ ...taskWrite(), method: 'DeleteGrokBotAgent' }, 'invalid_request')
    await refused({ ...taskWrite(), operationId: '../../escape' }, 'invalid_request')
    await refused({ ...taskWrite(), accountId: '*' }, 'invalid_request')
    await refused({ op: 'grok.agent.delete' }, 'invalid_request')
    await refused(null, 'invalid_request')
  })
  it('journal cannot be written or read', async () => {
    writeFileSync(join(dir, 'operation-bad.json'), '{')
    await refused(taskWrite(), 'journal_unavailable')
    rmSync(join(dir, 'operation-bad.json'))
    const journal = new GrokManageJournal(dir)
    vi.spyOn(journal, 'start').mockImplementation(() => { throw new Error(MARKER) })
    await refused(taskWrite(), 'journal_unavailable', { journal })
  })
  it('journal full', async () => {
    const journal = new GrokManageJournal(dir)
    vi.spyOn(journal, 'hasRoom').mockReturnValue(false)
    await refused(taskWrite(), 'journal_full', { journal })
  })
})

describe('failures after delivery: at most one write', () => {
  const failures: [string, WriteBehavior, string, string][] = [
    ['connection closed after the body', 'close_after_body', 'unknown', 'result_unknown'],
    ['connection closed on the headers', 'close_on_headers', 'unknown', 'result_unknown'],
    ['no response until the time limit', 'hang', 'unknown', 'result_unknown'],
    ['half a response', 'half_response', 'unknown', 'result_unknown'],
    ['200 that is not JSON', 'not_json', 'unknown', 'result_unknown'],
    ['200 without effect', 'ok_without_effect', 'unknown', 'result_unknown'],
    ['502', { status: 502, code: 'unavailable' }, 'unknown', 'result_unknown'],
    ['503', { status: 503, code: 'unavailable' }, 'unknown', 'result_unknown'],
    ['504', { status: 504, code: 'deadline_exceeded' }, 'unknown', 'result_unknown'],
    ['307', { status: 307, location: true }, 'unknown', 'result_unknown'],
    ['308', { status: 308, location: true }, 'unknown', 'result_unknown'],
    ['429 with a platform code', { status: 429, code: 'resource_exhausted' }, 'rejected', 'platform_rejected'],
    ['429 without one', { status: 429 }, 'unknown', 'result_unknown'],
    ['401', { status: 401, code: 'unauthenticated' }, 'rejected', 'platform_login_required'],
    ['400', { status: 400, code: 'invalid_argument' }, 'rejected', 'platform_rejected'],
    ['504 although it took effect', { status: 504, apply: true }, 'unknown', 'target_state_reached']
  ]
  for (const routeKind of ['direct', 'http', 'socks5'] as const) {
    it.each(failures)(`${routeKind}: %s`, async (_name, behavior, outcome, code) => {
      const proxy = routeKind === 'http' ? await startHttpProxy() : routeKind === 'socks5' ? await startSocksProxy() : undefined
      if (proxy) cleanups.push(proxy.close)
      fake.state.behavior = behavior
      const { service } = setup({
        totalTimeoutMs: behavior === 'hang' ? 600 : undefined,
        resolveRoute: async () => (proxy ? { kind: 'proxy', url: `${routeKind}://127.0.0.1:${proxy.port}` } : { kind: 'direct' })
      })
      const result = await service.handle(taskWrite())
      expect(result).toMatchObject({ outcome, code })
      // Leave time for a resend that must not happen.
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(fake.state.posts).toBe(1)
      // No platform text in the result or on disk.
      expect(JSON.stringify([result, records()])).not.toContain(MARKER)
      for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled()
    })
  }
})

describe('concurrent cancel, sign-out and revocation', () => {
  type Stop = (context: { login: Login; cancel: AbortController; revoke: () => void }) => void
  const stops: [string, Stop, string][] = [
    ['cancel', ({ cancel }) => cancel.abort(), 'canceled'],
    ['sign-out', ({ login }) => login.signOut(), 'account_changed'],
    ['revocation', ({ revoke }) => revoke(), 'not_authorized']
  ]
  const run = (when: 'during preparation' | 'at the final check' | 'after delivery', stop: Stop, behavior: WriteBehavior = 'ok') => {
    const cancel = new AbortController()
    let allowed = true
    let login!: Login
    const trigger = (): void => stop({ login, cancel, revoke: () => { allowed = false } })
    const journal = new GrokManageJournal(dir)
    if (when === 'at the final check') {
      const start = journal.start.bind(journal)
      vi.spyOn(journal, 'start').mockImplementation((record) => { start(record); trigger() })
    }
    fake.state.behavior = behavior
    if (when === 'after delivery') fake.state.onWrite = trigger
    const context = setup({
      journal,
      totalTimeoutMs: 1_500,
      resolveRoute: async () => {
        if (when === 'during preparation') trigger()
        return { kind: 'direct' }
      }
    })
    login = context.login
    return context.service.handle(taskWrite(), { signal: cancel.signal, authorized: () => allowed })
  }

  it.each(stops)('%s during preparation sends nothing', async (_name, stop, code) => {
    expect(await run('during preparation', stop)).toEqual({ outcome: 'not_sent', code })
    expect(fake.state.posts).toBe(0)
    expect(records()).toHaveLength(0)
  })
  it.each(stops)('%s right after "started" is recorded sends nothing', async (_name, stop, code) => {
    expect(await run('at the final check', stop)).toEqual({ outcome: 'not_sent', code })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(fake.state.posts).toBe(0)
    expect(records()).toMatchObject([{ state: 'aborted' }])
  })
  it.each(stops)('%s after delivery is unknown, never "not sent"', async (_name, stop) => {
    expect(await run('after delivery', stop, 'hang')).toMatchObject({ outcome: 'unknown', code: 'result_unknown' })
    expect(fake.state.posts).toBe(1)
  })
})

describe('permission lost after the platform received the write', () => {
  type Lose = (context: { login: Login; cancel: AbortController; revoke: () => void }) => void
  const ways: [string, Lose][] = [
    ['cancel', ({ cancel }) => cancel.abort()],
    ['sign-out', ({ login }) => login.signOut()],
    ['revocation', ({ revoke }) => revoke()]
  ]
  const lockedAfterwards = async (result: unknown, deps: GrokManageDeps): Promise<void> => {
    expect(result).toEqual({ outcome: 'unknown', code: 'result_unknown', releasableAtMs: expect.any(Number) })
    expect(fake.state.posts).toBe(1)
    expect(records()).toMatchObject([{ state: 'unknown', result: { code: 'result_unknown' } }])
    expect(records()[0]!.unlocked).toBeUndefined()
    expect(deps.journal.locks({ accountId: 'acc-a', agentId: 'agent-1', category: 'task', targetId: 'task-1' })).toHaveLength(1)
  }
  const start = (extra: (lose: () => void) => Partial<GrokManageDeps>, lose: Lose) => {
    const cancel = new AbortController()
    let allowed = true
    const trigger = (): void => lose({ login: context.login, cancel, revoke: () => { allowed = false } })
    const context = setup(extra(trigger))
    return { ...context, trigger, handle: () => context.service.handle(taskWrite(), { signal: cancel.signal, authorized: () => allowed }) }
  }

  it.each(ways)('%s, then a normal 200: unknown, locked and no reread', async (_name, lose) => {
    const { handle, deps, trigger } = start(() => ({}), lose)
    fake.state.onWrite = trigger
    const result = await handle()
    expect(fake.state.accounts.get('token-a')!.tasks[0]!['done']).toBe(true)
    expect(fake.state.reads).toHaveLength(1)
    await lockedAfterwards(result, deps)
  })

  it.each(ways)('%s right after the 200 was accepted', async (_name, lose) => {
    const { handle, deps } = start((trigger) => {
      const writer = new GrokManageWriter({ ca: TEST_LOCALHOST_CERT })
      const send = writer.send.bind(writer)
      writer.send = async (input) => {
        const sent = await send(input)
        expect(sent).toEqual({ phase: 'accepted' })
        trigger()
        return sent
      }
      return { writer }
    }, lose)
    const result = await handle()
    expect(fake.state.reads).toHaveLength(1)
    await lockedAfterwards(result, deps)
  })

  it.each(ways)('%s while waiting for the reread', async (_name, lose) => {
    const { handle, deps, trigger } = start(() => ({ rereadDelaysMs: [300, 5] }), lose)
    fake.state.onWrite = () => { setTimeout(trigger, 100) }
    const result = await handle()
    expect(fake.state.reads).toHaveLength(1)
    await lockedAfterwards(result, deps)
  })

  it.each(ways)('%s during a reread that would have shown success', async (_name, lose) => {
    let reads = 0
    const { handle, deps } = start((trigger) => ({
      readList: async () => {
        if (++reads === 1) return { tasks: [{ taskId: 'task-1', done: false }] }
        trigger()
        return { tasks: [{ taskId: 'task-1', done: true }] }
      }
    }), lose)
    const result = await handle()
    expect(reads).toBe(2)
    await lockedAfterwards(result, deps)
  })

  it.each(ways)('%s ends a reread that is still running', async (_name, lose) => {
    let reads = 0
    let rereadSignal: AbortSignal | undefined
    const { handle, deps } = start((trigger) => ({
      readList: async (_id, _call, signal) => {
        if (++reads === 1) return { tasks: [{ taskId: 'task-1', done: false }] }
        rereadSignal = signal
        setTimeout(trigger, 20)
        return new Promise(() => undefined)
      }
    }), lose)
    const began = Date.now()
    const result = await handle()
    expect(Date.now() - began).toBeLessThan(2_000)
    expect(rereadSignal!.aborted).toBe(true)
    expect(reads).toBe(2)
    await lockedAfterwards(result, deps)
  })
})

describe('unknown results lock the target', () => {
  it('blocks a new operation until released, across a restart', async () => {
    let clock = Date.now()
    const now = () => clock
    fake.state.behavior = 'close_after_body'
    const first = setup({ now, monotonicNow: now, journal: new GrokManageJournal(dir, now) })
    expect(await first.service.handle(taskWrite())).toMatchObject({ outcome: 'unknown' })

    fake.state.behavior = 'ok'
    const { service } = setup({ now, monotonicNow: now, journal: new GrokManageJournal(dir, now) })
    const release = { op: 'release', accountId: 'acc-a', agentId: 'agent-1', category: 'task', targetId: 'task-1' }
    expect(await service.handle(taskWrite())).toMatchObject({ outcome: 'not_sent', code: 'target_locked' })
    expect(await service.handle(release)).toMatchObject({ outcome: 'not_sent', code: 'target_locked' })
    expect(await service.handle(taskWrite({ targetId: 'task-2' }))).toMatchObject({ outcome: 'succeeded' })
    clock += GROK_MANAGE_RELEASE_AFTER_MS
    expect(await service.handle(release)).toEqual({ outcome: 'released' })
    expect(await service.handle(taskWrite())).toMatchObject({ outcome: 'succeeded' })
    expect(fake.state.writes.map((write) => write.body['task_id'])).toEqual(['task-1', 'task-2', 'task-1'])
  })

  it('unlocks by itself once the wanted state is seen', async () => {
    fake.state.behavior = 'close_after_body'
    const { service } = setup()
    expect(await service.handle(toggle('automation', 'auto-1', false))).toMatchObject({ outcome: 'unknown' })
    fake.state.accounts.get('token-a')!.automations[0]!['isEnabled'] = false
    fake.state.behavior = 'ok'
    expect(await service.handle(toggle('automation', 'auto-1', true))).toMatchObject({ outcome: 'succeeded' })
  })

  it('treats a crash after "started" as unknown and does not repeat it', async () => {
    const request = taskWrite()
    const record: GrokManageRecord = {
      version: 1, operationId: request.operationId, accountId: 'acc-a', agentId: 'agent-1', category: 'task', targetId: 'task-1',
      desired: true, digest: 'x', startedAtMs: Date.now(), state: 'started'
    }
    writeFileSync(join(dir, `${request.operationId}.json`), JSON.stringify(record))
    writeFileSync(join(dir, 'operation-half.json.tmp'), '{"ver')
    const { service } = setup()
    expect(await service.handle(taskWrite())).toMatchObject({ code: 'target_locked' })
    expect(await service.handle(request)).toMatchObject({ outcome: 'not_sent' })
    expect(fake.state.posts).toBe(0)
  })
})

describe('journal limits', () => {
  const add = (journal: GrokManageJournal, i: number): void => {
    journal.start({ operationId: `limit-op-${i}`, accountId: 'a', agentId: 'g', category: 'task', targetId: `t${i}`, desired: true, digest: 'd' })
  }
  it('refuses at the limit, and frees only finished records past retention', () => {
    let clock = 1_000_000
    const journal = new GrokManageJournal(dir, () => clock)
    const write = vi.spyOn(journal as unknown as { write: () => void }, 'write').mockImplementation(() => undefined)
    for (let i = 0; i < GROK_JOURNAL_MAX_PER_ACCOUNT; i++) add(journal, i)
    expect(journal.hasRoom('a')).toBe(false)
    expect(journal.hasRoom('b')).toBe(true)
    const done: GrokManageResult = { outcome: 'succeeded', code: 'ok' }
    journal.finish('limit-op-0', 'succeeded', done)
    journal.finish('limit-op-1', 'unknown', { outcome: 'unknown', code: 'result_unknown' })
    expect(journal.hasRoom('a')).toBe(false)
    clock += 49 * 3_600_000
    expect(journal.hasRoom('a')).toBe(true)
    expect(journal.get('limit-op-0')).toBeUndefined()
    expect(journal.get('limit-op-1')).toBeDefined()
    write.mockRestore()
  })

  it('lets only one of three concurrent categories take the last place', async () => {
    const journal = new GrokManageJournal(dir)
    const write = vi.spyOn(journal as unknown as { write: () => void }, 'write').mockImplementation(() => undefined)
    for (let i = 0; i < GROK_JOURNAL_MAX_PER_ACCOUNT - 1; i++) {
      journal.start({ operationId: `limit-op-${i}`, accountId: 'acc-a', agentId: 'g', category: 'task', targetId: `t${i}`, desired: true, digest: 'd' })
    }
    write.mockRestore()
    // Every write passes the early check before any of them starts.
    let waiting = 0
    let open!: () => void
    const all = new Promise<void>((resolve) => { open = resolve })
    const { service } = setup({
      journal,
      resolveRoute: async () => {
        expect(journal.hasRoom('acc-a')).toBe(true)
        if (++waiting === 3) open()
        await all
        return { kind: 'direct' }
      }
    })
    const results = await Promise.all([taskWrite(), toggle('automation', 'auto-1', false), toggle('routine', 'routine-1', true)]
      .map((request) => service.handle(request)))
    expect(results.map((result) => ('code' in result ? result.code : '')).sort()).toEqual(['journal_full', 'journal_full', 'ok'])
    expect(fake.state.posts).toBe(1)
    expect((journal as unknown as { records: Map<string, unknown> }).records.size).toBe(GROK_JOURNAL_MAX_PER_ACCOUNT)
  })
})

describe('journal durability', () => {
  it('completes a record written a few bytes at a time', async () => {
    disk.writeSync = (real, [fd, buffer, offset, length]) => real(fd, buffer, offset, Math.min(7, length as number))
    const { service } = setup()
    expect(await service.handle(taskWrite())).toEqual({ outcome: 'succeeded', code: 'ok' })
    expect(records()).toMatchObject([{ state: 'succeeded', targetId: 'task-1' }])
  })
  it.skipIf(process.platform === 'win32')('syncs the parent when it creates the directory', () => {
    new GrokManageJournal(join(dir, 'journal')).hasRoom('a')
    expect(disk.openedForSync).toEqual([dir])
  })
})

describe('routeFromSystemProxy', () => {
  it.each([
    ['DIRECT', { kind: 'direct' }],
    [' direct ; ', null],
    ['direct', null],
    ['Direct', null],
    [' DIRECT', null],
    ['DIRECT;', null],
    [';DIRECT;', null],
    ['DIRECT; DIRECT', null],
    [['DIRECT'], null],
    [';PROXY 127.0.0.1:7890', null],
    ['PROXY 127.0.0.1:7890', { kind: 'proxy', url: 'http://127.0.0.1:7890' }],
    ['PROXY 127.0.0.1:7890; DIRECT', { kind: 'proxy', url: 'http://127.0.0.1:7890' }],
    ['HTTPS proxy.test:443', { kind: 'proxy', url: 'https://proxy.test:443' }],
    ['SOCKS5 127.0.0.1:1080', { kind: 'proxy', url: 'socks5h://127.0.0.1:1080' }],
    ['SOCKS 127.0.0.1:1080', null],
    ['QUIC proxy.test:443; DIRECT', null],
    ['DIRECT; PROXY 127.0.0.1:7890', null],
    ['', null],
    [undefined, null]
  ])('%s', (answer, route) => {
    expect(routeFromSystemProxy(answer)).toEqual(route)
  })
})
