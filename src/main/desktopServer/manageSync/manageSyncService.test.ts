import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalExecutionBinding } from '@shared/desktopServerBridge'
import type { ManageShareRef } from '@shared/manageSync'
import type { sendSecureHubJsonRequest } from '../hubTransport'
import { DesktopServerProfileStore, type DecryptedDesktopSessionSecret } from '../serverProfileStore'
import { ManageSyncService, UPLOAD_COOLDOWN_MS, WITHDRAWAL_LIFETIME_MS, type ManageListResult } from './manageSyncService'
import { ManageSyncStore } from './manageSyncStore'

vi.mock('electron', () => ({ app: { getLocale: () => 'en' } }))

const HUB = 'hub-1'
const ACCOUNT = 'acct-1'
const NODE = 'node-1'
const BOT = `${HUB}::grok::${ACCOUNT}::bot-1`
const REF: ManageShareRef = { hubId: HUB, accountId: ACCOUNT, bot: BOT, localAccountId: 'local-email@example.test', agentId: 'agent-1' }

const REF_2: ManageShareRef = { ...REF, bot: `${HUB}::grok::${ACCOUNT}::bot-2`, localAccountId: 'second@example.test', agentId: 'agent-2' }

interface Scope { nodeId: string; platformAccount: string; bot: string; dataType: string }
type Body = Record<string, any>

/** Answers like the Hub: a grant gives a new epoch, and an upload needs the current one. */
class FakeHub {
  online = true
  status: Body = { open: true, withdrawTicket: true, macLogin: true, reloginRequired: false, recoveryGeneration: 'g1' }
  scopes = new Map<string, { scope: Scope; epoch: string; grantees: string[]; by: string }>()
  copies = new Map<string, string>()
  uploads = new Map<string, { scope: Scope; body: Body; parts: Map<number, Buffer> }>()
  refreshes: Body[] = []
  failures: Body[] = []
  log: string[] = []
  tokens = new Set(['token-1'])
  secretWords: string[] = []
  /** A hit that belongs to no single entry. */
  secretOutside = false
  /** Answers instead of the Hub, by path. */
  refusals = new Map<string, { status: number; code?: string; body?: Body }>()
  sentTo: { path: string; endpoint: string; body: Body }[] = []
  before?: (path: string) => void
  dropAfter?: string
  private next = 0

  readonly send = (async (options: Parameters<typeof sendSecureHubJsonRequest>[0]) => {
    const path = options.path.replace('/api/hub/v1', '')
    const short = path.replace(/[0-9a-f]{8,}/, 'ID')
    if (!this.online || options.signal?.aborted) throw new Error('offline')
    this.before?.(path)
    this.log.push(short)
    this.sentTo.push({ path, endpoint: options.endpointUrl, body: (options.jsonBody ?? {}) as Body })
    const refusal = this.refusals.get(path)
    if (refusal) return this.answer(refusal.status, refusal.body ?? { ok: false, error: { code: refusal.code } })
    if (path === '/manage/withdraw') {
      const { hubId, ticket } = options.jsonBody as Body
      if (hubId !== HUB || !String(ticket).startsWith('SECRET-TICKET-mac-')) return this.answer(403, { ok: false, code: 'manage_withdraw_invalid' })
      const device = ticket.replace('SECRET-TICKET-', '')
      this.tokens.delete(device.replace('mac', 'token'))
      for (const [key, { by }] of this.scopes) if (by === device) { this.scopes.delete(key); this.copies.delete(key) }
      return this.ok({ withdrawn: true })
    }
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
    const device = token.replace('token', 'mac')
    if (path === '/manage/withdraw-ticket') return this.ok({ ticket: `SECRET-TICKET-${device}` })
    if (path === '/manage/status') return this.ok(this.status)
    if (path === '/manage/grants' && body['scopes']) {
      for (const scope of body['scopes'] as Scope[]) {
        const found = this.scopes.get(this.key(scope))
        // Another login starts over with a new epoch, and the old copy is gone.
        const known = found?.by === device ? found : undefined
        if (!known) this.copies.delete(this.key(scope))
        this.scopes.set(this.key(scope), {
          scope, by: device, epoch: known?.epoch ?? `e${++this.next}`, grantees: body['grantees'].map((g: Body) => g['deviceId'])
        })
      }
      return this.ok()
    }
    if (path === '/manage/grants') {
      return this.ok({
        // Only the login that shares it learns the epoch.
        scopes: [...this.scopes.values()].map(({ scope, epoch, grantees, by }) => ({
          scope, epoch: by === device ? epoch : null, isSource: by === device, grantees: grantees.map((deviceId) => ({ deviceId, action: 'read' }))
        }))
      })
    }
    if (path === '/manage/disable') {
      if (body['kind'] === 'scope') this.drop((scope) => this.key(scope) === this.key(body['scope']))
      else this.drop((scope) => scope.platformAccount === body['platformAccount'])
      return this.ok({ disabled: true })
    }
    if (path === '/manage/refresh/claim') return this.ok({ refreshes: this.refreshes.splice(0) })
    if (path === '/manage/refresh/failed') {
      this.failures.push(body)
      return this.ok()
    }
    if (path === '/manage/digests') {
      return this.ok({ results: body['items'].map((item: Body) => {
        const scope = this.scopes.get(this.key(item['scope']))
        if (scope?.epoch !== item['epoch'] || scope?.by !== device) return 'not_authorized'
        const copy = this.copies.get(this.key(item['scope']))
        return copy !== undefined && createHash('sha256').update(copy).digest('hex') === item['sha256'] ? 'current' : 'needed'
      }) })
    }
    if (path === '/manage/uploads') {
      const scope = body['scope'] as Scope
      const row = this.scopes.get(this.key(scope))
      if (row?.epoch !== body['epoch'] || row?.by !== device) return this.answer(403, { ok: false, code: 'manage_not_authorized' })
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
      if (found.length || this.secretOutside) return this.ok({ copy: null, secretItems: found })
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
let account: string
let session: Partial<DecryptedDesktopSessionSecret> | null
let identity: string | undefined
let binding: LocalExecutionBinding | undefined
let whileReading: (() => void) | undefined
let reads: number
let endpointUrl: string
/** Encrypts for real, and can be locked like the one of the system. */
let keychain: { key: Buffer; locked: boolean }
let lists: Record<'tasks' | 'automations' | 'routines', ManageListResult<any>>
/** The real files with servers and logins, for tests in which deleting them fails. */
let logins: DesktopServerProfileStore | undefined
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
    profiles: logins ?? {
      getProfile: () => ({ endpointUrl, kind: 'remote_tls' }) as never,
      // Unreadable and gone look the same here, as in the real store.
      readSessionSecretForMain: async () => (keychain.locked ? null : session) as DecryptedDesktopSessionSecret | null
    },
    isMac,
    node: () => (session ? { hubId: HUB, accountId: account, nodeId: NODE } : undefined),
    timestampMs: () => now,
    binding: () => binding,
    identity: async () => identity,
    readList: async (kind) => {
      reads++
      const list = lists[kind]
      whileReading?.()
      return list
    },
    seal: async (text) => {
      if (keychain.locked) throw new Error('safe_storage_unavailable')
      const iv = randomBytes(16)
      const cipher = createCipheriv('aes-256-cbc', keychain.key, iv)
      return Buffer.concat([iv, cipher.update(text, 'utf8'), cipher.final()]).toString('base64')
    },
    open: async (sealed) => {
      if (keychain.locked) throw new Error('safe_storage_unavailable')
      const data = Buffer.from(sealed, 'base64')
      const decipher = createDecipheriv('aes-256-cbc', keychain.key, data.subarray(0, 16))
      return Buffer.concat([decipher.update(data.subarray(16)), decipher.final()]).toString('utf8')
    },
    send: hub.send,
    now: () => now
  })
}

/** Until the queue has nothing left to do. */
async function settle(): Promise<void> {
  for (let i = 0; i < 2000; i++) await Promise.resolve()
}
const heartbeat = async (...[flag]: [flag?: boolean | 'none' | 'lost']): Promise<void> => {
  service.noteFlag(HUB, ACCOUNT, flag === 'none' ? undefined : flag ?? false)
  await settle()
}
const previewId = async (ref = REF): Promise<string> => (await service.preview(ref)).previewId ?? 'none'
async function share(ref = REF): Promise<void> {
  await heartbeat()
  expect(await service.allow(ref, ['web-1'], await previewId(ref))).toEqual({ ok: true })
  await settle()
}
async function reconnect(): Promise<void> {
  hub.online = true
  await heartbeat('lost')
  await heartbeat()
}
async function restart(): Promise<void> {
  service.stop()
  service = create()
}
async function logout(): Promise<void> {
  await service.hubLoggingOut(HUB, ACCOUNT)
  session = null
  service.hubLogoutDone(HUB, ACCOUNT)
  await settle()
}
const file = (): string => readFileSync(join(dir, 'manage-sync.json'), 'utf8')
const viewers = (): string[] => [...hub.scopes.values()].map(({ grantees }) => grantees.join())

beforeEach(() => {
  vi.useFakeTimers()
  dir = mkdtempSync(join(tmpdir(), 'manage-sync-'))
  hub = new FakeHub()
  now = 1_800_000_000_000
  account = ACCOUNT
  session = login(1)
  identity = 'user-a'
  whileReading = undefined
  reads = 0
  logins = undefined
  endpointUrl = 'https://hub.example.test'
  keychain = { key: randomBytes(32), locked: false }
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
    expect(await service.allow(REF, ['web-1'], 'made-up')).toEqual({ ok: false, code: 'preview_required' })
    lists.routines = { state: 'failed' }
    expect(await service.allow(REF, ['web-1'], await previewId())).toEqual({ ok: false, code: 'preview_required' })
    expect(hub.scopes.size).toBe(0)
  })

  it('uploads what was previewed, without the local account name', async () => {
    await heartbeat()
    const preview = await service.preview(REF)
    await service.allow(REF, ['web-1'], preview.previewId!)
    await settle()
    expect(hub.content('tasks')).toEqual(preview.tasks.content)
    expect(hub.content('automations')).toEqual({ v: 1, items: [] })
    expect(JSON.stringify([...hub.scopes.values()])).not.toContain('local-email')
    expect(await service.getState(REF)).toMatchObject({ shared: true, grantees: ['web-1'], lastRead: 'ok', lastSyncAtMs: now })
  })

  it.each([
    [{ withdrawTicket: undefined }, 'unavailable'],
    [{ macLogin: false }, 'relogin'],
    [{ reloginRequired: true }, 'relogin'],
    [{ open: false, code: 'manage_awaiting_confirmation' }, 'awaiting_confirmation'],
    [{ open: false, code: 'manage_locked' }, 'locked']
  ])('says why it cannot be turned on: %j', async (status, block) => {
    Object.assign(hub.status, status)
    await heartbeat()
    const id = await previewId()
    expect((await service.getState(REF)).block).toBe(block)
    expect(await service.allow(REF, ['web-1'], id)).toEqual({ ok: false, code: block })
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

  it('sends nothing more once the Hub no longer offers a ticket, but can still withdraw', async () => {
    await share()
    delete hub.status['withdrawTicket']
    await restart()
    lists.tasks = task('later')
    now += UPLOAD_COOLDOWN_MS
    hub.refreshes = [{ epoch: 'e1', requestedBy: 'web-1' }]
    hub.log = []
    await reconnect()
    await heartbeat(true)
    expect(hub.log.filter((path) => /claim|digests|uploads/.test(path))).toEqual([])
    expect(await service.getState(REF)).toMatchObject({ shared: true, block: 'unavailable' })
    expect(await service.disable(REF)).toEqual({ ok: true })
    expect([hub.scopes.size, hub.copies.size]).toEqual([0, 0])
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

describe('a preview', () => {
  it('is good for one permission, and an older window cannot use its own', async () => {
    await heartbeat()
    const old = await previewId()
    const latest = await previewId()
    expect(await service.allow(REF, ['web-1'], old)).toEqual({ ok: false, code: 'preview_required' })
    expect(await service.allow(REF, ['web-1'], latest)).toEqual({ ok: true })
    // Being shared already is no reason to skip it.
    expect(await service.allow(REF, ['web-1', 'web-2'], latest)).toEqual({ ok: false, code: 'preview_required' })
    expect(viewers()).toEqual(['web-1', 'web-1'])
  })

  const changes: [string, () => unknown][] = [
    ['another Grok user', () => { identity = 'user-b' }],
    ['a Grok logout', () => service.grokAccountGone(REF.localAccountId)],
    ['another Hub login', () => { session = login(2) }],
    ['a Hub logout', () => service.hubLoggingOut(HUB, ACCOUNT)],
    ['another agent', () => { binding = { ...binding!, selectedAgentId: 'agent-2' } }],
    ['stopping', () => service.disable(REF)]
  ]
  it.each(changes)('is worthless after %s', async (_name, change) => {
    hub.tokens.add('token-2')
    await heartbeat()
    const id = await previewId()
    await change()
    expect(await service.allow(REF, ['web-1'], id)).toMatchObject({ ok: false })
    await settle()
    expect(hub.scopes.size).toBe(0)
  })

  it.each(changes)('shows nothing and allows nothing when interrupted by %s', async (_name, change) => {
    await heartbeat()
    whileReading = () => {
      whileReading = undefined
      void change()
    }
    const preview = await service.preview(REF)
    expect(preview).toEqual({ tasks: { state: 'read_failed' }, automations: { state: 'read_failed' } })
    expect(await service.allow(REF, ['web-1'], preview.previewId!)).toMatchObject({ ok: false })
    await settle()
    expect(hub.scopes.size).toBe(0)
  })

  it.each<[string, () => void]>([
    ['another Grok account was linked', () => { binding = { ...binding!, localAccountId: 'other@example.test' } }],
    ['another agent was linked', () => { binding = { ...binding!, selectedAgentId: 'agent-2' } }],
    ['Grok was logged out', () => { identity = undefined }],
    ['the Hub login ended', () => { session = null }],
    ['another Hub account logged in', () => { account = 'acct-2' }]
  ])('reads nothing at all for a window left over after %s', async (_name, change) => {
    await heartbeat()
    await previewId()
    change()
    reads = 0
    const preview = await service.preview(REF)
    expect(reads).toBe(0)
    expect(preview).toEqual({ tasks: { state: 'read_failed' }, automations: { state: 'read_failed' } })
    expect(JSON.stringify(preview)).not.toContain('Water the plants')
  })

  it('does not count if the user changes while the Hub is being asked', async () => {
    await heartbeat()
    const id = await previewId()
    hub.before = (path) => { if (path === '/manage/grants') identity = 'user-b' }
    expect(await service.allow(REF, ['web-1'], id)).toEqual({ ok: false, code: 'preview_required' })
    await settle()
    expect([hub.scopes.size, hub.copies.size]).toEqual([0, 0])
  })
})

describe('changing the devices', () => {
  it('asks for both lists in one request, so a refusal changes neither', async () => {
    await share()
    hub.sentTo = []
    hub.refusals.set('/manage/grants', { status: 500, code: 'internal' })
    expect(await service.allow(REF, ['web-2'], await previewId())).toEqual({ ok: false, code: 'failed' })
    expect(hub.sentTo.filter(({ path, body }) => path === '/manage/grants' && body['grantees'])).toHaveLength(1)
    expect(viewers()).toEqual(['web-1', 'web-1'])
    // Nothing may be sent before the Hub has said what is true.
    lists.tasks = task('meanwhile')
    now += UPLOAD_COOLDOWN_MS
    service.noteChanged(REF.localAccountId, REF.agentId, 'task')
    await settle()
    expect(hub.content('tasks')).toMatchObject({ items: [{ title: 'Water the plants' }] })
    hub.refusals.clear()
    await reconnect()
    expect(await service.getState(REF)).toMatchObject({ shared: true, grantees: ['web-1'], incomplete: true })
    expect(hub.content('tasks')).toMatchObject({ items: [{ title: 'meanwhile' }] })
  })

  it('finds out what is true when the answer was lost, also after a crash', async () => {
    await share()
    const id = await previewId()
    hub.dropAfter = '/manage/grants'
    expect(await service.allow(REF, ['web-2'], id)).toEqual({ ok: false, code: 'failed' })
    await restart()
    await reconnect()
    expect(viewers()).toEqual(['web-2', 'web-2'])
    expect(await service.getState(REF)).toMatchObject({ shared: true, grantees: ['web-2'] })
    expect(state.read().shares[0]!.changing).toBeUndefined()
    expect(await service.getState(REF)).not.toHaveProperty('incomplete')
  })

  it.each([
    ['one device that stays', ['web-1', 'web-2'], ['web-2', 'web-3'], ['web-2']],
    ['nobody', ['web-1'], ['web-2'], []]
  ])('asks to repeat a change that the Hub could only begin, leaving %s', async (_name, before, wanted, left) => {
    await heartbeat()
    expect(await service.allow(REF, before, await previewId())).toEqual({ ok: true })
    await settle()
    const id = await previewId()
    hub.dropAfter = '/manage/grants'
    expect(await service.allow(REF, wanted, id)).toEqual({ ok: false, code: 'failed' })
    // As after a power cut there: the old device is out, the new one not in yet.
    for (const row of hub.scopes.values()) row.grantees = [...left]
    await restart()
    lists.tasks = task('later')
    await reconnect()
    expect(await service.getState(REF)).toMatchObject({ shared: true, grantees: left, incomplete: true })
    expect(hub.content('tasks')!['items'][0].title).toBe(left.length ? 'later' : 'Water the plants')

    expect(await service.allow(REF, wanted, await previewId())).toEqual({ ok: true })
    expect(await service.getState(REF)).not.toHaveProperty('incomplete')
    expect(viewers()).toEqual([wanted.join(), wanted.join()])
  })

  it('takes a first permission back when its answer was lost', async () => {
    await heartbeat()
    const id = await previewId()
    hub.dropAfter = '/manage/grants'
    expect(await service.allow(REF, ['web-1'], id)).toEqual({ ok: false, code: 'failed' })
    expect(hub.scopes.size).toBe(2)
    await restart()
    await reconnect()
    expect(hub.scopes.size).toBe(0)
    expect((await service.getState(REF)).shared).toBe(false)
  })

  it('does not present two different lists of devices as one', async () => {
    await share()
    const first = [...hub.scopes.values()][0]!
    first.grantees = ['web-1', 'web-3']
    await restart()
    await reconnect()
    expect([hub.scopes.size, hub.copies.size]).toEqual([0, 0])
    expect(await service.getState(REF)).toMatchObject({ shared: false, grantees: [] })
  })
})

describe('logging out', () => {
  it('withdraws every Grok account of a Mac, not only the first', async () => {
    binding = undefined
    await share()
    await share(REF_2)
    expect(hub.scopes.size).toBe(4)
    hub.online = false
    service.grokAccountGone('*')
    await settle()
    const waiting = state.read().revokes.map(({ request }) => request.kind === 'platformAccount' && request.platformAccount)
    expect(new Set(waiting).size).toBe(2)
    await reconnect()
    expect([hub.scopes.size, hub.copies.size]).toEqual([0, 0])
    expect(state.read()).toMatchObject({ revokes: [], shares: [] })
  })

  it('from Grok and then from the Hub, both offline: finished after a restart without a new login', async () => {
    await share()
    hub.online = false
    service.grokAccountGone(REF.localAccountId)
    await logout()
    expect(state.read()).toMatchObject({ shares: [], tickets: [], logouts: [{ deviceId: 'mac-1' }] })
    await restart()
    hub.online = true
    hub.log = []
    service.kick()
    await settle()
    expect(hub.log).toEqual(['/manage/withdraw'])
    expect([hub.scopes.size, hub.copies.size, hub.tokens.size]).toEqual([0, 0, 0])
    expect(state.read()).toMatchObject({ logouts: [], revokes: [] })
  })

  it('keeps the login if nothing can be saved and the Hub cannot be told', async () => {
    await share()
    hub.online = false
    const update = vi.spyOn(state, 'update').mockImplementation(() => { throw new Error('ENOSPC') })
    expect(() => service.grokAccountGone(REF.localAccountId)).toThrow()
    await expect(service.hubLoggingOut(HUB, ACCOUNT)).rejects.toThrow()
    expect((await service.getState(REF)).shared).toBe(true)
    update.mockRestore()
    await logout()
    hub.online = true
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    await settle()
    expect([hub.scopes.size, hub.copies.size]).toEqual([0, 0])
  })

  it('goes on without a saved note if the Hub confirms at once', async () => {
    await share()
    vi.spyOn(state, 'update').mockImplementation(() => { throw new Error('ENOSPC') })
    await service.hubLoggingOut(HUB, ACCOUNT)
    expect([hub.scopes.size, hub.copies.size]).toEqual([0, 0])
  })

  it('leaves it to the login if the app was closed before that was deleted', async () => {
    await share()
    hub.online = false
    await service.hubLoggingOut(HUB, ACCOUNT)
    await restart()
    hub.log = []
    await reconnect()
    expect(hub.log).not.toContain('/manage/withdraw')
    expect([hub.scopes.size, hub.tokens.size]).toEqual([0, 1])
    expect(state.read()).toMatchObject({ logouts: [], revokes: [], tickets: [{ deviceId: 'mac-1' }] })
  })

  it.each([
    ['logging out', ACCOUNT],
    ['removing the server', undefined]
  ])('%s: a second try offline, after the login could not be deleted, still withdraws everything', async (_name, only) => {
    logins = new DesktopServerProfileStore({
      userDataDir: dir,
      now: () => now,
      safeStorage: {
        isEncryptionAvailable: () => true,
        isAsyncEncryptionAvailable: async () => true,
        getSelectedStorageBackend: () => 'gnome_libsecret',
        encryptStringAsync: async (text: string) => Buffer.from(`enc:${text}`),
        decryptStringAsync: async (data: Buffer) => ({ result: data.toString().slice(4), shouldReEncrypt: false })
      }
    })
    const ref = { hubId: HUB, accountId: ACCOUNT }
    await logins.upsertProfile({ hubId: HUB, displayName: 'Hub', endpointUrl })
    await logins.saveSessionCredential({
      ...ref, deviceId: 'mac-1', sessionId: 'session-1', accessToken: 'token-1', deviceKeyFingerprint: 'fp',
      accessExpiresAtMs: now + 60_000, scopes: []
    })
    await restart()
    await share()
    expect([hub.scopes.size, hub.copies.size]).toEqual([2, 2])

    // The same steps as in `deleteHubLogin`.
    const attempt = async (): Promise<void> => {
      await service.hubLoggingOut(HUB, only)
      session = null // the node goes offline first
      try {
        await (only ? logins!.clearSession(ref) : logins!.removeProfile(HUB))
      } finally {
        service.hubLogoutDone(HUB, only)
        await settle()
      }
    }
    hub.online = false
    hub.log = []
    vi.spyOn(logins as unknown as { writeCredentialStore: () => Promise<void> }, 'writeCredentialStore')
      .mockRejectedValueOnce(new Error('EACCES'))
    await expect(attempt()).rejects.toThrow('EACCES')
    // Still logged in, so nothing may end this login, but its ticket is not lost.
    await vi.advanceTimersByTimeAsync(60_000)
    await settle()
    expect(await logins.readSessionSecretForMain(ref)).toMatchObject({ deviceId: 'mac-1' })
    expect(state.read()).toMatchObject({ shares: [], logouts: [], tickets: [{ deviceId: 'mac-1' }], revokes: [{}, {}] })

    await attempt()
    expect(await logins.readSessionSecretForMain(ref)).toBeNull()
    expect(Boolean(logins.getProfile(HUB))).toBe(Boolean(only))
    expect(state.read()).toMatchObject({ tickets: [], logouts: [{ deviceId: 'mac-1' }], revokes: [{}, {}] })

    // Online after a restart, and nobody logs in again.
    await restart()
    expect(hub.log).toEqual([])
    const answers = vi.spyOn(hub as unknown as { answer: (status: number, body: Body) => unknown }, 'answer')
    hub.online = true
    service.kick()
    await settle()
    expect(hub.log).toEqual(['/manage/withdraw'])
    expect(answers.mock.calls).toEqual([[200, { ok: true, withdrawn: true }]])
    expect([hub.scopes.size, hub.copies.size, hub.tokens.size]).toEqual([0, 0, 0])
    expect(state.read()).toMatchObject({ shares: [], tickets: [], logouts: [], revokes: [] })
  })

  it('uses the ticket when the login ended by itself while a withdrawal was waiting', async () => {
    await share()
    hub.online = false
    const stopping = service.disable(REF)
    await vi.advanceTimersByTimeAsync(10_000)
    await stopping
    session = null
    await restart()
    hub.online = true
    service.kick()
    await settle()
    expect([hub.scopes.size, hub.copies.size]).toEqual([0, 0])
    expect(state.read()).toMatchObject({ logouts: [], revokes: [] })
  })

  it('takes a locked keychain neither for a logout nor for a reason to forget one', async () => {
    await share()
    keychain.locked = true
    service.kick()
    await settle()
    expect(state.read()).toMatchObject({ shares: [{ bot: BOT }], logouts: [] })

    keychain.locked = false
    hub.online = false
    await logout()
    keychain.locked = true
    await restart()
    hub.online = true
    hub.log = []
    service.kick()
    await settle()
    expect(hub.log).toEqual([])
    expect(state.read().logouts).toHaveLength(1)
    keychain.locked = false
    await vi.advanceTimersByTimeAsync(60_000)
    await settle()
    expect(hub.copies.size).toBe(0)
    expect(state.read().logouts).toEqual([])
  })

  it.each([
    [503, 'manage_locked', 1], [500, 'internal', 1], [404, 'not_found', 1], [429, 'rate_limited', 1], [403, 'forbidden', 1],
    [403, 'manage_withdraw_invalid', 0]
  ])('forgets the logout only when the Hub says that the ticket is void: %i %s', async (status, code, left) => {
    await share()
    hub.online = false
    await logout()
    hub.online = true
    hub.refusals.set('/manage/withdraw', { status, code })
    await vi.advanceTimersByTimeAsync(60_000)
    await settle()
    expect(hub.log).toContain('/manage/withdraw')
    expect(state.read().logouts).toHaveLength(left)
    // Whatever was said about the ticket, nobody has confirmed a withdrawal.
    expect(state.read().revokes).toHaveLength(2)
  })

  const vague: [string, { status: number; code?: string; body?: Body }][] = [
    ['an empty 204', { status: 204, body: {} }],
    ['an empty object', { status: 200, body: {} }],
    ['ok without saying what', { status: 200, body: { ok: true } }],
    ['a refusal', { status: 503, code: 'busy' }]
  ]
  it.each(vague)('does not take %s for a withdrawal', async (_name, answer) => {
    await share()
    hub.online = false
    await logout()
    hub.online = true
    hub.refusals.set('/manage/withdraw', answer)
    await vi.advanceTimersByTimeAsync(60_000)
    await settle()
    expect(state.read()).toMatchObject({ logouts: [{ deviceId: 'mac-1' }], revokes: [{}, {}] })
    expect(hub.copies.size).toBe(2)
  })

  it.each(vague)('with a void ticket, waits for each withdrawal to be confirmed, not for %s', async (_name, answer) => {
    await share()
    hub.online = false
    await logout()
    hub.refusals.set('/manage/withdraw', { status: 403, code: 'manage_withdraw_invalid' })
    hub.refusals.set('/manage/disable', answer)
    hub.tokens.add('token-2')
    session = login(2)
    hub.refreshes = [{ epoch: 'e1', requestedBy: 'web-1' }]
    hub.log = []
    hub.online = true
    await heartbeat('lost')
    await heartbeat(true)
    expect(state.read()).toMatchObject({ logouts: [], revokes: [{}, {}] })
    expect(await service.allow(REF, ['web-1'], await previewId())).toEqual({ ok: false, code: 'failed' })
    await settle()
    expect(new Set(hub.log)).toEqual(new Set(['/manage/withdraw', '/manage/disable']))
    expect([hub.scopes.size, hub.copies.size]).toEqual([2, 2])
    expect((await service.getState(REF)).pendingRevocation).toBe(true)

    hub.refusals.delete('/manage/disable')
    await reconnect()
    expect([hub.scopes.size, hub.copies.size]).toEqual([0, 0])
    expect(state.read().revokes).toEqual([])
  })

  it('allows and sends nothing for a new login before the old one is withdrawn', async () => {
    await share()
    hub.online = false
    await logout()
    hub.online = true
    hub.tokens.add('token-2')
    session = login(2)
    hub.log = []
    hub.refusals.set('/manage/withdraw', { status: 503, code: 'busy' })
    hub.refusals.set('/manage/disable', { status: 503, code: 'busy' })
    hub.refreshes = [{ epoch: 'e1', requestedBy: 'web-1' }]
    await heartbeat(true)
    expect(await service.allow(REF, ['web-1'], await previewId())).toEqual({ ok: false, code: 'failed' })
    await settle()
    expect(new Set(hub.log)).toEqual(new Set(['/manage/withdraw', '/manage/disable']))
    // The new login may submit it as well, if the ticket stays unanswered.
    hub.refusals.delete('/manage/disable')
    await share()
    expect(state.read()).toMatchObject({ logouts: [], revokes: [], shares: [{ deviceId: 'mac-2' }] })
    expect(hub.copies.size).toBe(2)
  })

  it('cleans up with a new login when the ticket of the old one is void', async () => {
    await share()
    hub.online = false
    await logout()
    hub.refusals.set('/manage/withdraw', { status: 403, code: 'manage_withdraw_invalid' })
    hub.tokens.add('token-2')
    session = login(2)
    await reconnect()
    expect(state.read()).toMatchObject({ logouts: [], revokes: [] })
    expect([hub.scopes.size, hub.copies.size]).toEqual([0, 0])
    await share()
    expect(hub.copies.size).toBe(2)
  })

  it('forgets a withdrawal once the Hub has dropped the copies by itself', async () => {
    await share()
    hub.online = false
    await logout()
    now += WITHDRAWAL_LIFETIME_MS - 1
    service.kick()
    await settle()
    expect(state.read().logouts).toHaveLength(1)
    now += 1
    service.kick()
    await settle()
    expect(state.read()).toMatchObject({ logouts: [], revokes: [] })
  })
})

describe('the ticket for a later logout', () => {
  it('is there before anything is shared', async () => {
    await heartbeat()
    hub.refusals.set('/manage/withdraw-ticket', { status: 500, code: 'internal' })
    expect(await service.allow(REF, ['web-1'], await previewId())).toEqual({ ok: false, code: 'failed' })
    expect(hub.scopes.size).toBe(0)
    hub.refusals.clear()
    await share()
    expect(state.read().tickets).toMatchObject([{ hubId: HUB, accountId: ACCOUNT, deviceId: 'mac-1' }])
  })

  it('goes only to the address it was issued by', async () => {
    await share()
    hub.online = false
    await logout()
    endpointUrl = 'https://elsewhere.example.test'
    hub.online = true
    await vi.advanceTimersByTimeAsync(60_000)
    await settle()
    expect(hub.sentTo.filter(({ path }) => path === '/manage/withdraw').map(({ endpoint }) => endpoint)).toEqual(['https://hub.example.test'])
  })

  const flip = (sealed: string, part: number): string => {
    const parts = sealed.split('.')
    const bytes = Buffer.from(parts[part]!, 'base64')
    bytes.writeUInt8(bytes.readUInt8(0) ^ 1, 0)
    parts[part] = bytes.toString('base64')
    return parts.join('.')
  }
  it.each<[string, (logout: { sealed: string; deviceId: string }) => object]>([
    ['its key', ({ sealed }) => ({ sealed: flip(sealed, 1) })],
    ['its start value', ({ sealed }) => ({ sealed: flip(sealed, 2) })],
    ['its check value', ({ sealed }) => ({ sealed: flip(sealed, 3) })],
    ['its content', ({ sealed }) => ({ sealed: flip(sealed, 4) })],
    ['the login it is filed under', () => ({ deviceId: 'mac-7' })]
  ])('is not sent anywhere after a change to %s', async (_name, change) => {
    await share()
    hub.online = false
    await logout()
    service.stop()
    const saved = JSON.parse(file())
    Object.assign(saved.logouts[0], change(saved.logouts[0]))
    writeFileSync(join(dir, 'manage-sync.json'), JSON.stringify(saved))
    service = create()
    hub.online = true
    hub.log = []
    service.kick()
    await settle()
    expect(hub.log).toEqual([])
    expect(state.read().logouts).toHaveLength(1)
  })
})

it('reports a secret outside the entries as such, not as an unknown format', async () => {
  await share()
  hub.secretOutside = true
  lists.tasks = task('fresh')
  now += UPLOAD_COOLDOWN_MS
  service.noteChanged(REF.localAccountId, REF.agentId, 'task')
  await settle()
  expect(hub.failures.at(-1)).toMatchObject({ failure: 'withheld', scope: { dataType: 'tasks' } })
  expect((await service.getState(REF)).lastRead).toBe('withheld')
  expect(hub.content('tasks')).toMatchObject({ items: [{ title: 'Water the plants' }] })
})

it('keeps no title, key, address or server text in its file or in what it reports, whatever fails', async () => {
  const marker = 'MARKER_TITLE_7f3a'
  lists.tasks = task(marker)
  const spies = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level))
  const clean = async (): Promise<void> => {
    const seen = [file(), JSON.stringify(await service.getState(REF)), ...spies.map((spy) => JSON.stringify(spy.mock.calls))].join('\n')
    for (const secret of [marker, 'SECRET-TICKET', 'token-1', 'hub.example.test']) {
      expect(seen).not.toContain(secret)
      expect(seen).not.toContain(Buffer.from(secret).toString('base64').replace(/=+$/, '').slice(0, -1))
    }
  }
  keychain.locked = true
  await heartbeat()
  expect(await service.allow(REF, ['web-1'], await previewId())).toMatchObject({ ok: false })
  keychain.locked = false
  await share()
  await clean()
  hub.before = () => { throw new Error(`echo ${marker}`) }
  now += UPLOAD_COOLDOWN_MS
  service.noteChanged(REF.localAccountId, REF.agentId, 'task')
  await settle()
  await clean()
  hub.before = undefined
  hub.online = false
  await logout()
  keychain.locked = true
  await restart()
  hub.online = true
  service.kick()
  await settle()
  await clean()
  keychain.locked = false
  await vi.advanceTimersByTimeAsync(60_000)
  await settle()
  expect(hub.copies.size).toBe(0)
  await clean()
  for (const spy of spies) spy.mockRestore()
})
