import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalExecutionBinding } from '@shared/desktopServerBridge'
import type { ManageShareRef } from '@shared/manageSync'
import type { sendSecureHubJsonRequest } from '../hubTransport'
import type { DecryptedDesktopSessionSecret } from '../serverProfileStore'
import { ManageSyncService, UPLOAD_COOLDOWN_MS, type ManageListResult } from './manageSyncService'
import { ManageSyncStore } from './manageSyncStore'

const HUB = 'hub-1'
const ACCOUNT = 'acct-1'
const NODE = 'node-1'
const BOT = `${HUB}::grok::${ACCOUNT}::bot-1`
const REF: ManageShareRef = { hubId: HUB, accountId: ACCOUNT, bot: BOT, localAccountId: 'local-email@example.test', agentId: 'agent-1' }

interface Scope { nodeId: string; platformAccount: string; bot: string; dataType: string }
type Body = Record<string, any>

/** Answers like the Hub: a grant gives a new epoch, and an upload needs the current one. */
class FakeHub {
  online = true
  status: Body = { open: true, macLogin: true, reloginRequired: false, recoveryGeneration: 'g1' }
  scopes = new Map<string, { scope: Scope; epoch: string; grantees: string[] }>()
  copies = new Map<string, string>()
  uploads = new Map<string, { scope: Scope; body: Body; parts: Map<number, Buffer> }>()
  refreshes: Body[] = []
  failures: Body[] = []
  log: string[] = []
  tokens = new Set(['token-1'])
  secretWords: string[] = []
  before?: (path: string) => void
  dropAfter?: string
  private next = 0

  readonly send = (async (options: Parameters<typeof sendSecureHubJsonRequest>[0]) => {
    const path = options.path.replace('/api/hub/v1', '')
    const short = path.replace(/[0-9a-f]{8,}/, 'ID')
    if (!this.online || options.signal?.aborted) throw new Error('offline')
    this.before?.(path)
    this.log.push(short)
    const token = String((options.headers as Body)['Authorization'] ?? '').replace('Bearer ', '')
    if (!this.tokens.has(token)) return this.answer(401, { ok: false, code: 'UNAUTHORIZED' })
    const answer = this.handle(path, (options.jsonBody ?? {}) as Body, options.rawBody, token)
    if (this.dropAfter === short) {
      this.dropAfter = undefined
      this.online = false
      throw new Error('connection lost')
    }
    return answer
  }) as unknown as typeof sendSecureHubJsonRequest

  private answer(statusCode: number, body: Body) {
    return { statusCode, body, headers: {}, latencyMs: 1 }
  }
  private ok(body: Body = {}) {
    return this.answer(200, { ok: true, ...body })
  }
  key = (scope: Scope): string => [scope.nodeId, scope.platformAccount, scope.bot, scope.dataType].join('|')
  drop(match: (scope: Scope) => boolean): void {
    for (const [key, { scope }] of this.scopes) {
      if (!match(scope)) continue
      this.scopes.delete(key)
      this.copies.delete(key)
    }
  }
  content(dataType: string): Body | undefined {
    const text = [...this.copies].find(([key]) => key.endsWith(`|${dataType}`))?.[1]
    return text === undefined ? undefined : JSON.parse(text)
  }

  private handle(path: string, body: Body, raw: Buffer | undefined, token: string) {
    if (path === '/auth/logout') {
      this.tokens.delete(token)
      this.drop(() => true)
      return this.ok()
    }
    if (path === '/manage/status') return this.ok(this.status)
    if (path === '/manage/grants' && body['scope']) {
      const scope = body['scope'] as Scope
      const known = this.scopes.get(this.key(scope))
      this.scopes.set(this.key(scope), {
        scope, epoch: known?.epoch ?? `e${++this.next}`, grantees: body['grantees'].map((g: Body) => g['deviceId'])
      })
      return this.ok()
    }
    if (path === '/manage/grants') {
      return this.ok({
        scopes: [...this.scopes.values()].map(({ scope, epoch, grantees }) => ({
          scope, epoch, isSource: true, grantees: grantees.map((deviceId) => ({ deviceId, action: 'read' }))
        }))
      })
    }
    if (path === '/manage/disable') {
      if (body['kind'] === 'scope') this.drop((scope) => this.key(scope) === this.key(body['scope']))
      else this.drop((scope) => scope.platformAccount === body['platformAccount'])
      return this.ok()
    }
    if (path === '/manage/refresh/claim') return this.ok({ refreshes: this.refreshes.splice(0) })
    if (path === '/manage/refresh/failed') {
      this.failures.push(body)
      return this.ok()
    }
    if (path === '/manage/digests') {
      return this.ok({ results: body['items'].map((item: Body) => {
        const scope = this.scopes.get(this.key(item['scope']))
        if (scope?.epoch !== item['epoch']) return 'not_authorized'
        const copy = this.copies.get(this.key(item['scope']))
        return copy !== undefined && createHash('sha256').update(copy).digest('hex') === item['sha256'] ? 'current' : 'needed'
      }) })
    }
    if (path === '/manage/uploads') {
      const scope = body['scope'] as Scope
      if (this.scopes.get(this.key(scope))?.epoch !== body['epoch']) return this.answer(403, { ok: false, code: 'manage_not_authorized' })
      const same = [...this.uploads].find(([, u]) => u.body['sha256'] === body['sha256'] && u.body['snapshotSeq'] === body['snapshotSeq'])
      const id = same?.[0] ?? (++this.next).toString(16).padStart(32, '0')
      if (!same) this.uploads.set(id, { scope, body, parts: new Map() })
      const parts = this.uploads.get(id)!.parts
      return this.ok({ upload: { uploadId: id, missing: body['chunks'].map((_: unknown, i: number) => i).filter((i: number) => !parts.has(i)) } })
    }
    const [, , , id, , n] = path.split('/')
    const upload = this.uploads.get(id!)
    if (!upload) return this.answer(404, { ok: false, code: 'manage_upload_not_found' })
    if (path.endsWith('/commit')) {
      this.uploads.delete(id!)
      const text = Buffer.concat([...upload.parts].sort(([a], [b]) => a - b).map(([, part]) => part)).toString('utf8')
      const found = (JSON.parse(text).items as unknown[])
        .flatMap((item, i) => (this.secretWords.some((word) => JSON.stringify(item).includes(word)) ? [i] : []))
      if (found.length) return this.ok({ copy: null, secretItems: found })
      this.copies.set(this.key(upload.scope), text)
      return this.ok({ copy: {} })
    }
    upload.parts.set(Number(n), raw!)
    return this.ok({ upload: {} })
  }
}

let dir: string
let hub: FakeHub
let now: number
let session: Partial<DecryptedDesktopSessionSecret> | null
let identity: string | undefined
let binding: LocalExecutionBinding | undefined
let whileReading: (() => void) | undefined
let lists: Record<'tasks' | 'automations' | 'routines', ManageListResult<any>>
let service: ManageSyncService
let state: ManageSyncStore

const task = (title: string) => ({ state: 'ok' as const, items: [{ key: title, title, done: false }], incomplete: false })
const login = (n: number): Partial<DecryptedDesktopSessionSecret> => ({
  hubId: HUB, accountId: ACCOUNT, sessionId: `session-${n}`, deviceId: `mac-${n}`, accessToken: `token-${n}`,
  deviceKeyFingerprint: 'fp'
})

function create(isMac = true): ManageSyncService {
  state = new ManageSyncStore(join(dir, 'manage-sync.json'))
  return new ManageSyncService({
    state,
    profiles: {
      getProfile: () => ({ endpointUrl: 'https://hub.example.test', kind: 'remote_tls' }) as never,
      readSessionSecretForMain: async () => session as DecryptedDesktopSessionSecret | null
    },
    isMac,
    node: () => (session ? { hubId: HUB, accountId: ACCOUNT, nodeId: NODE } : undefined),
    timestampMs: () => now,
    binding: () => binding,
    identity: async () => identity,
    readList: async (kind) => {
      const list = lists[kind]
      whileReading?.()
      return list
    },
    seal: async (text) => Buffer.from(text).toString('base64'),
    open: async (sealed) => Buffer.from(sealed, 'base64').toString(),
    send: hub.send,
    now: () => now
  })
}

/** Until the queue has nothing left to do. */
async function settle(): Promise<void> {
  for (let i = 0; i < 400; i++) await Promise.resolve()
}
const heartbeat = async (...[flag]: [flag?: boolean | 'none' | 'lost']): Promise<void> => {
  service.noteFlag(HUB, ACCOUNT, flag === 'none' ? undefined : flag ?? false)
  await settle()
}
async function share(): Promise<void> {
  await heartbeat()
  await service.preview(REF)
  expect(await service.allow(REF, ['web-1'])).toEqual({ ok: true })
  await settle()
}

beforeEach(() => {
  vi.useFakeTimers()
  dir = mkdtempSync(join(tmpdir(), 'manage-sync-'))
  hub = new FakeHub()
  now = 1_800_000_000_000
  session = login(1)
  identity = 'user-a'
  whileReading = undefined
  binding = { routeKey: BOT, localAccountId: REF.localAccountId, selectedAgentId: REF.agentId }
  lists = { tasks: task('Water the plants'), automations: { state: 'empty' }, routines: { state: 'empty' } }
  service = create()
})
afterEach(() => {
  service.stop()
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

describe('allowing', () => {
  it('sends nothing before the user allows it, and never without a preview', async () => {
    await heartbeat()
    expect(hub.copies.size).toBe(0)
    expect(hub.log.filter((path) => path.startsWith('/manage/uploads'))).toEqual([])
    expect(await service.allow(REF, ['web-1'])).toEqual({ ok: false, code: 'preview_required' })
    lists.routines = { state: 'failed' }
    await service.preview(REF)
    expect(await service.allow(REF, ['web-1'])).toEqual({ ok: false, code: 'preview_required' })
    expect(hub.scopes.size).toBe(0)
  })

  it('uploads what was previewed, without the local account name', async () => {
    await heartbeat()
    const preview = await service.preview(REF)
    await service.allow(REF, ['web-1'])
    await settle()
    expect(hub.content('tasks')).toEqual(preview.tasks.content)
    expect(hub.content('automations')).toEqual({ v: 1, items: [] })
    expect(JSON.stringify([...hub.scopes.values()])).not.toContain('local-email')
    expect(await service.getState(REF)).toMatchObject({ shared: true, grantees: ['web-1'], lastRead: 'ok', lastSyncAtMs: now })
  })

  it.each([
    [{ macLogin: false }, 'relogin'],
    [{ reloginRequired: true }, 'relogin'],
    [{ open: false, code: 'manage_awaiting_confirmation' }, 'awaiting_confirmation'],
    [{ open: false, code: 'manage_locked' }, 'locked']
  ])('says why it cannot be turned on: %j', async (status, block) => {
    Object.assign(hub.status, status)
    await heartbeat()
    await service.preview(REF)
    expect((await service.getState(REF)).block).toBe(block)
    expect(await service.allow(REF, ['web-1'])).toEqual({ ok: false, code: block })
    expect(hub.scopes.size).toBe(0)
  })

  it('does nothing with a Hub that does not offer it, or on another system', async () => {
    await heartbeat('none')
    expect((await service.getState(REF)).block).toBe('unavailable')
    service.stop()
    service = create(false)
    await heartbeat(true)
    expect((await service.getState(REF)).block).toBe('unavailable')
    expect(hub.log).toEqual([])
  })
})

describe('uploading', () => {
  it('never turns a failed or unknown answer into an empty list', async () => {
    await share()
    for (const [answer, failure] of [['failed', 'read_failed'], ['format_unknown', 'format_unknown'], ['login_required', 'login_required']] as const) {
      now += UPLOAD_COOLDOWN_MS
      lists.tasks = { state: answer }
      service.noteChanged(REF.localAccountId, REF.agentId, 'task')
      await settle()
      expect(hub.failures.at(-1)).toMatchObject({ failure, scope: { dataType: 'tasks' } })
      expect(hub.content('tasks')).toMatchObject({ items: [{ title: 'Water the plants' }] })
    }
  })

  it('keeps the last change during the cooldown and sends it afterwards', async () => {
    await share()
    for (const title of ['second', 'third']) {
      lists.tasks = task(title)
      service.noteChanged(REF.localAccountId, REF.agentId, 'task')
      await settle()
    }
    expect(hub.content('tasks')).toMatchObject({ items: [{ title: 'Water the plants' }] })
    now += UPLOAD_COOLDOWN_MS
    await vi.advanceTimersByTimeAsync(UPLOAD_COOLDOWN_MS)
    await settle()
    expect(hub.content('tasks')).toMatchObject({ items: [{ title: 'third' }] })
  })

  it('does not lose a change made while the list is being read, or when the connection drops after it', async () => {
    await share()
    const change = (title: string): void => {
      lists.tasks = task(title)
      service.noteChanged(REF.localAccountId, REF.agentId, 'task')
    }
    now += UPLOAD_COOLDOWN_MS
    whileReading = () => {
      whileReading = undefined
      change('During the read')
    }
    change('Before the read')
    await settle()
    now += UPLOAD_COOLDOWN_MS
    await heartbeat(true)
    expect(hub.content('tasks')!['items'][0].title).toBe('During the read')

    now += UPLOAD_COOLDOWN_MS
    hub.before = (path) => {
      if (path !== '/manage/digests') return
      hub.before = undefined
      throw new Error('connection lost')
    }
    change('Before the drop')
    await settle()
    expect(hub.content('tasks')!['items'][0].title).toBe('During the read')
    await heartbeat(true)
    expect(hub.content('tasks')!['items'][0].title).toBe('Before the drop')
  })

  it('answers a request of a page at once', async () => {
    await share()
    lists.tasks = task('fresh')
    const epoch = [...hub.scopes.values()].find((s) => s.scope.dataType === 'tasks')!.epoch
    hub.refreshes = [{ epoch, requestedBy: 'web-1' }]
    await heartbeat(true)
    expect(hub.content('tasks')).toMatchObject({ items: [{ title: 'fresh' }] })
  })

  it('continues an upload after a lost connection instead of starting over', async () => {
    await share()
    lists.tasks = task('resumed')
    now += UPLOAD_COOLDOWN_MS
    hub.log = []
    hub.dropAfter = '/manage/uploads/ID/chunks/0'
    service.noteChanged(REF.localAccountId, REF.agentId, 'task')
    await settle()
    await heartbeat('lost')
    expect(hub.content('tasks')).toMatchObject({ items: [{ title: 'Water the plants' }] })
    hub.online = true
    await heartbeat()
    expect(hub.content('tasks')).toMatchObject({ items: [{ title: 'resumed' }] })
    expect(hub.log.filter((path) => path.endsWith('/chunks/0'))).toHaveLength(1)
  })

  it('hides an entry the Hub takes for a secret and sends the rest', async () => {
    hub.secretWords = ['MARKER']
    lists.tasks = { state: 'ok', items: [{ key: '0', title: 'MARKER' }, { key: '1', title: 'Fine' }], incomplete: false }
    await share()
    expect(hub.content('tasks')).toEqual({ v: 1, items: [{ hidden: true }, { title: 'Fine' }] })
  })
})

describe('withdrawing', () => {
  it('saves it first and tells the Hub before anything else after being offline', async () => {
    await share()
    hub.online = false
    const stopping = service.disable(REF)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await stopping).toEqual({ ok: true, pending: true })
    expect(await service.getState(REF)).toMatchObject({ shared: false, pendingRevocation: true })
    expect(hub.copies.size).toBe(2)

    // The app was closed in between.
    service.stop()
    service = create()
    hub.online = true
    hub.log = []
    await heartbeat(true)
    expect(hub.log.slice(0, 4)).toEqual(['/manage/disable', '/manage/disable', '/manage/status', '/manage/grants'])
    expect(hub.log.some((path) => path.startsWith('/manage/uploads'))).toBe(false)
    expect([hub.copies.size, hub.scopes.size]).toEqual([0, 0])
    expect((await service.getState(REF)).pendingRevocation).toBe(false)
  })

  it('stops an upload that is under way', async () => {
    await share()
    lists.tasks = task('too late')
    now += UPLOAD_COOLDOWN_MS
    hub.before = (path) => {
      if (!path.endsWith('/commit')) return
      hub.before = undefined
      void service.disable(REF)
      throw new Error('aborted')
    }
    service.noteChanged(REF.localAccountId, REF.agentId, 'task')
    await settle()
    expect([hub.copies.size, hub.scopes.size]).toEqual([0, 0])
  })

  it('does not come back when another device switched it off', async () => {
    await share()
    hub.drop(() => true)
    now += UPLOAD_COOLDOWN_MS
    service.noteChanged(REF.localAccountId, REF.agentId, 'task')
    await settle()
    expect(hub.copies.size).toBe(0)
    expect((await service.getState(REF)).shared).toBe(false)
  })

  it('finishes an offline logout before the next login may upload', async () => {
    await share()
    hub.online = false
    await service.hubLoggingOut(HUB, ACCOUNT)
    session = null
    service.kick()
    await settle()
    expect(readFileSync(join(dir, 'manage-sync.json'), 'utf8')).not.toContain('token-1')
    service.stop()

    service = create()
    session = login(2)
    hub.tokens.add('token-2')
    hub.online = true
    hub.log = []
    await heartbeat()
    expect(hub.log[0]).toBe('/auth/logout')
    expect(hub.log.some((path) => path.startsWith('/manage/uploads'))).toBe(false)
    expect(hub.copies.size).toBe(0)
    expect(state.read()).toMatchObject({ logouts: [], shares: [] })
  })

  it('withdraws when the Grok login goes, and uses a new reference afterwards', async () => {
    await share()
    const before = [...hub.scopes.values()][0]!.scope.platformAccount
    service.grokAccountGone(REF.localAccountId)
    await settle()
    expect([hub.copies.size, hub.scopes.size]).toEqual([0, 0])
    await share()
    expect([...hub.scopes.values()][0]!.scope.platformAccount).not.toBe(before)
  })

  it.each([
    ['another Grok user', () => { identity = 'user-b' }],
    ['another agent', () => { binding = { ...binding!, selectedAgentId: 'agent-2' } }],
    ['another Hub login', () => { session = { ...login(1), deviceId: 'mac-9' } }]
  ])('withdraws for %s without uploading its content', async (_name, change) => {
    await share()
    change()
    lists.tasks = task('of somebody else')
    now += UPLOAD_COOLDOWN_MS
    service.noteChanged(REF.localAccountId, REF.agentId, 'task')
    await settle()
    expect([hub.copies.size, hub.scopes.size]).toEqual([0, 0])
  })
})

it('keeps no title, key or server text in its file or in what it reports', async () => {
  const marker = 'MARKER_TITLE_7f3a'
  lists.tasks = task(marker)
  const spies = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level))
  await share()
  hub.before = () => { throw new Error(`echo ${marker}`) }
  now += UPLOAD_COOLDOWN_MS
  service.noteChanged(REF.localAccountId, REF.agentId, 'task')
  await settle()
  expect(JSON.stringify(await service.getState(REF))).not.toContain(marker)
  expect(readFileSync(join(dir, 'manage-sync.json'), 'utf8')).not.toContain(marker)
  for (const spy of spies) {
    expect(JSON.stringify(spy.mock.calls)).not.toContain(marker)
    spy.mockRestore()
  }
})
