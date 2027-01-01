import { createHash, randomBytes } from 'node:crypto'
import type { LocalExecutionBinding } from '@shared/desktopServerBridge'
import type { GrokListItems, GrokListResult } from '@shared/grokLists'
import {
  buildAutomationsContent,
  buildTasksContent,
  MANAGE_CAPABILITY,
  MANAGE_DATA_TYPES,
  type ManageContent,
  type ManageDataType,
  type ManageReadState,
  type ManageShareBlock,
  type ManageSharePreview,
  type ManageShareRef,
  type ManageShareResult,
  type ManageShareState
} from '@shared/manageSync'
import { asObj } from '@shared/parse'
import { sendSecureHubJsonRequest } from '../hubTransport'
import type { DecryptedDesktopSessionSecret, DesktopServerProfileStore } from '../serverProfileStore'
import {
  newManageId,
  type ManageEndpoint,
  type ManageRevokeRequest,
  type ManageScope,
  type ManageShare,
  type ManageSyncStore,
  type PendingLogout,
  type PendingRevoke,
  type StoredTicket
} from './manageSyncStore'
import { openTicket, sealTicket } from './withdrawTicket'

const BASE = '/api/hub/v1'
const CHUNK_BYTES = 128 * 1024
/** A copy is not replaced more often. The last change in between is sent afterwards. */
export const UPLOAD_COOLDOWN_MS = 60_000
export const CHECK_INTERVAL_MS = 30 * 60_000
const RETRY_MS = 60_000
const MAX_LOGOUT_RETRY_MS = 30 * 60_000
const DAY_MS = 24 * 60 * 60_000
/** The Hub drops a copy 30 days after the last contact. Later there is nothing left to withdraw. */
export const WITHDRAWAL_LIFETIME_MS = 31 * DAY_MS
const MAX_GRANTEES = 20

type GrokListKindHere = 'tasks' | 'automations' | 'routines'
export type ManageListResult<K extends GrokListKindHere> = GrokListResult<GrokListItems[K]> | { state: 'login_required' }

export interface ManageSyncDeps {
  readonly state: ManageSyncStore
  readonly profiles: Pick<DesktopServerProfileStore, 'getProfile' | 'readSessionSecretForMain'>
  readonly isMac: boolean
  /** The account and node this Mac is connected with right now. */
  readonly node: () => { readonly hubId: string; readonly accountId: string; readonly nodeId: string } | undefined
  readonly timestampMs: (hubId: string) => number
  readonly binding: (routeKey: string) => LocalExecutionBinding | undefined
  /** One-way fingerprint of the Grok user behind a local account, undefined when logged out. */
  readonly identity: (localAccountId: string) => Promise<string | undefined>
  readonly readList: <K extends GrokListKindHere>(
    kind: K, localAccountId: string, agentId: string, signal: AbortSignal
  ) => Promise<ManageListResult<K>>
  /** Encryption with the keychain of the system. Both throw while it is not available. */
  readonly seal: (text: string) => Promise<string>
  readonly open: (sealed: string) => Promise<string>
  readonly send?: typeof sendSecureHubJsonRequest
  readonly now?: () => number
}

/** Holds a fixed code. What the Hub or the platform wrote is dropped where it arrives. */
export class ManageHubError extends Error {
  constructor(readonly code: string, readonly status = 0, readonly retryAfterMs?: number) {
    super(code)
    this.name = 'ManageHubError'
  }
  get connection(): boolean {
    return this.status === 0 || this.status === 401 || this.status === 503
  }
}

interface Connection {
  readonly hubId: string
  readonly accountId: string
  readonly nodeId: string
  readonly endpoint: ManageEndpoint
  readonly secret: DecryptedDesktopSessionSecret
  readonly signal: AbortSignal
}

/** Whose lists a preview showed, and which login may allow them. */
interface Source {
  readonly identity: string
  readonly deviceId: string
  readonly nodeId: string
  readonly boundTo: string
}

interface HubScope {
  readonly scope: ManageScope
  readonly epoch: string
  readonly grantees: readonly string[]
}

interface Upload {
  readonly epoch: string
  readonly content: ManageContent
  readonly body: Buffer
  readonly seq: number
  readonly requestedBy?: string
}

/** What is known about one copy. In memory: after a restart the Hub is asked again. */
interface Slot {
  dirty: boolean
  sentAt: number
  /** Not finished yet. It is completed before anything newer is sent. */
  upload?: Upload
  /** Entries the Hub took for a secret, by hash. */
  readonly hidden: Set<string>
}

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')
const accountKey = (ref: { hubId: string; accountId: string }): string => `${ref.hubId}::${ref.accountId}`
const sameAccount = (a: { hubId: string; accountId: string }, b: { hubId: string; accountId: string }): boolean =>
  accountKey(a) === accountKey(b)
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512
/** Worth another try soon. Anything else waits for the next regular check. */
const RETRY_CODES = new Set([
  'manage_staging_full', 'manage_rate_limited', 'manage_stale_snapshot', 'manage_upload_not_found',
  'manage_hash_mismatch', 'manage_incomplete', 'manage_storage_failed'
])

function endpointOf(profile: ManageEndpoint): ManageEndpoint {
  return {
    endpointUrl: profile.endpointUrl,
    kind: profile.kind,
    allowIsolatedLoopback: profile.allowIsolatedLoopback,
    legacyLanOptInConfirmed: profile.legacyLanOptInConfirmed,
    trustedCertPinSha256: profile.trustedCertPinSha256
  }
}

/**
 * Lets the user show Grok tasks and automations of one bot to chosen devices.
 *
 * Every contact with the Hub runs through one queue and always in the same order: withdrawals
 * saved on this Mac, then what the Hub currently allows, and only then requests and uploads.
 */
export class ManageSyncService {
  private readonly now: () => number
  private readonly send: typeof sendSecureHubJsonRequest
  private readonly listeners = new Set<() => void>()
  private readonly offered = new Map<string, boolean>()
  /** The latest usable preview of each bot. */
  private readonly previews = new Map<string, { readonly id: string; readonly source: Source }>()
  /** Counts whatever makes a preview that is being read worthless. */
  private revision = 0
  /** Logins that are being deleted right now: neither used nor taken for still active. */
  private readonly leaving = new Set<string>()
  private ticketFor?: string
  private logoutTries = 0
  private readonly slots = new Map<string, Slot>()
  private readonly reads = new Map<string, { state: ManageReadState; syncedAtMs?: number }>()
  private queue: Promise<unknown> = Promise.resolve()
  private running?: Promise<void>
  private again = false
  private current = new AbortController()
  private connectedTo?: string
  private asked = false
  private nextCheckAt = 0
  private timer?: { readonly at: number; readonly handle: ReturnType<typeof setTimeout> }
  private stopped = false

  constructor(private readonly deps: ManageSyncDeps) {
    this.now = deps.now ?? Date.now
    this.send = deps.send ?? sendSecureHubJsonRequest
  }

  // ---------------- events ----------------

  onChanged(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** From the answers the Mac gets anyway, see `ManageFlagListener`. */
  noteFlag(hubId: string, accountId: string, flag: boolean | undefined | 'lost'): void {
    if (!this.deps.isMac || this.stopped) return
    const key = accountKey({ hubId, accountId })
    if (flag === 'lost') {
      if (this.connectedTo === key) this.connectedTo = undefined
      return
    }
    const before = this.offered.get(hubId)
    this.offered.set(hubId, flag !== undefined)
    if (flag === undefined) {
      if (before) this.emit()
      return
    }
    if (flag) this.asked = true
    if (this.connectedTo !== key) {
      this.connectedTo = key
      this.nextCheckAt = 0
      this.kick()
    } else if (flag) this.kick()
  }

  /** Something was changed from this Mac and confirmed by the platform. */
  noteChanged(localAccountId: string, agentId: string, category: 'task' | 'automation' | 'routine'): void {
    const type: ManageDataType = category === 'task' ? 'tasks' : 'automations'
    let any = false
    for (const share of this.shares()) {
      if (share.localAccountId !== localAccountId || share.agentId !== agentId) continue
      this.slot(share, type).dirty = true
      any = true
    }
    if (any) this.kick()
  }

  /**
   * The Grok login is going away. Saved here before the logout continues; throws if that failed,
   * and then the login has to stay, or nobody would know any more what to withdraw.
   */
  grokAccountGone(localAccountId: string): void {
    const gone = (id: string): boolean => localAccountId === '*' || id === localAccountId
    this.dropPreviews()
    this.interrupt()
    try {
      const { shares, accountRefs } = this.deps.state.read()
      const ended = shares.filter((share) => gone(share.localAccountId))
      if (!ended.length && !Object.keys(accountRefs).some(gone)) return
      this.deps.state.update((state) => ({
        shares: state.shares.filter((share) => !ended.includes(share)),
        accountRefs: Object.fromEntries(Object.entries(state.accountRefs).filter(([id]) => !gone(id))),
        // One per bot, although it covers the whole Grok account: each bot shows its own state.
        revokes: [
          ...state.revokes,
          ...ended.map((share) => this.revokeOf(share, {
            kind: 'platformAccount', nodeId: share.nodeId, platformAccount: share.platformAccount
          }))
        ]
      }))
      this.forget(ended)
    } finally {
      this.emit()
      this.kick()
    }
  }

  /**
   * The Hub login is about to be deleted from this Mac. Everything it shared, and everything whose
   * withdrawal is still waiting, is noted first, with the ticket that can only end this login.
   * Throws if that could not be saved and the Hub could not be told right now either. The login
   * then has to stay. `hubLogoutDone` has to follow in every other case.
   */
  async hubLoggingOut(hubId: string, accountId?: string): Promise<void> {
    if (!this.deps.isMac) return
    const ours = (ref: { hubId: string; accountId: string }): boolean =>
      ref.hubId === hubId && (accountId === undefined || ref.accountId === accountId)
    const leaving = this.leavingKey(hubId, accountId)
    this.dropPreviews()
    this.leaving.add(leaving)
    this.interrupt()
    try {
      const before = this.deps.state.read()
      if (![...before.shares, ...before.tickets, ...before.revokes].some(ours)) return
      const owing = new Set([...before.shares, ...before.revokes].filter(ours).map(accountKey))
      const tickets = before.tickets.filter((ticket) => ours(ticket) && owing.has(accountKey(ticket)))
      const shares = before.shares.filter(ours)
      try {
        this.deps.state.update((state) => ({
          shares: state.shares.filter((share) => !ours(share)),
          tickets: state.tickets.filter((ticket) => !ours(ticket)),
          revokes: [...state.revokes, ...this.scopeRevokes(shares)],
          logouts: [
            ...state.logouts.filter((l) => !tickets.some((t) => t.deviceId === l.deviceId)),
            ...tickets.map((ticket) => ({ ...ticket, savedAtMs: this.now() }))
          ]
        }))
        this.forget(shares)
      } catch (error) {
        // What stays in the file belongs to an ended login; the next one withdraws it again.
        const signal = AbortSignal.timeout(10_000)
        const told = await Promise.all([...owing].map(async (key) => {
          const ticket = tickets.find((t) => accountKey(t) === key)
          return ticket !== undefined && await this.withdraw(ticket, signal, true) === 'ended'
        }))
        if (!told.every(Boolean)) throw error
      }
    } catch (error) {
      this.leaving.delete(leaving)
      this.kick()
      throw error
    } finally {
      this.emit()
    }
  }

  hubLogoutDone(hubId: string, accountId?: string): void {
    this.leaving.delete(this.leavingKey(hubId, accountId))
    this.kick()
  }

  /** Something may have to be done. */
  kick(): void {
    if (!this.deps.isMac || this.stopped) return
    this.again = true
    this.running ??= this.loop().finally(() => {
      this.running = undefined
      if (this.again) this.kick()
    })
  }

  stop(): void {
    this.stopped = true
    this.current.abort()
    if (this.timer) clearTimeout(this.timer.handle)
  }

  // ---------------- from the window ----------------

  async getState(ref: ManageShareRef): Promise<ManageShareState> {
    const share = this.find(ref)
    const read = this.reads.get(`${accountKey(ref)}::${ref.bot}`)
    const base = {
      shared: Boolean(share),
      grantees: share?.grantees ?? [],
      ...(share?.incomplete ? { incomplete: true } : {}),
      pendingRevocation: this.pending(ref),
      ...(read?.syncedAtMs ? { lastSyncAtMs: read.syncedAtMs } : {}),
      ...(read ? { lastRead: read.state } : {})
    }
    if (!this.deps.isMac || this.offered.get(ref.hubId) === false) return { ...base, block: 'unavailable' }
    if (this.offered.get(ref.hubId) === undefined) return { ...base, block: share ? 'offline' : 'unavailable' }
    const connection = await this.connect(new AbortController().signal)
    if (!connection || accountKey(connection) !== accountKey(ref)) return { ...base, block: share ? 'offline' : 'unavailable' }
    const block = await this.block(connection)
    return block ? { ...base, block } : base
  }

  async preview(ref: ManageShareRef): Promise<ManageSharePreview> {
    const signal = new AbortController().signal
    const key = this.previewKey(ref)
    const revision = this.revision
    this.previews.delete(key)
    const refused: ManageSharePreview = { tasks: { state: 'read_failed' }, automations: { state: 'read_failed' } }
    // A window left over from another user, login or agent gets nothing, not even a look.
    const before = await this.source(ref)
    if (!before) return refused
    const tasks = await this.read('tasks', ref, signal)
    const automations = await this.read('automations', ref, signal)
    const after = await this.source(ref)
    // Possibly the lists of two different users.
    if (!after || revision !== this.revision || JSON.stringify(before) !== JSON.stringify(after)) return refused
    if (tasks.state !== 'ok' || automations.state !== 'ok') return { tasks, automations }
    const previewId = newManageId()
    this.previews.set(key, { id: previewId, source: after })
    return { previewId, tasks, automations }
  }

  allow(ref: ManageShareRef, grantees: readonly string[], previewId: string): Promise<ManageShareResult> {
    return this.exclusive(async () => {
      const devices = [...new Set(grantees)].sort()
      if (![ref.bot, ref.localAccountId, ref.agentId].every(isId) || devices.length === 0 ||
          devices.length > MAX_GRANTEES || !devices.every(isId)) return { ok: false, code: 'invalid_request' }
      const key = this.previewKey(ref)
      const preview = this.previews.get(key)
      if (!preview || preview.id !== previewId) return { ok: false, code: 'preview_required' }
      const abort = (this.current = new AbortController())
      const stillSeen = async (): Promise<boolean> =>
        JSON.stringify(await this.source(ref)) === JSON.stringify(preview.source) &&
        this.previews.get(key) === preview && !abort.signal.aborted
      const refuse = (): ManageShareResult => {
        if (this.previews.get(key) === preview) this.previews.delete(key)
        return { ok: false, code: 'preview_required' }
      }
      try {
        const connection = await this.connect(abort.signal)
        if (!connection || !sameAccount(connection, ref)) return { ok: false, code: 'unavailable' }
        if (!(await stillSeen())) return refuse()
        const { identity, deviceId, nodeId } = preview.source
        const before = this.find(ref)
        if (before && (before.localAccountId !== ref.localAccountId || before.agentId !== ref.agentId ||
            before.identity !== identity || before.deviceId !== deviceId || before.nodeId !== nodeId)) this.retire([before])
        await this.drainLogouts(abort.signal)
        await this.drainRevokes(connection)
        const block = await this.block(connection)
        if (block) return { ok: false, code: block }
        const status = await this.call(connection, 'GET', '/manage/status')
        await this.ensureTicket(connection)
        if (!(await stillSeen())) return refuse()
        const known = this.find(ref)
        const share: ManageShare = {
          hubId: ref.hubId,
          accountId: ref.accountId,
          deviceId,
          nodeId,
          bot: ref.bot,
          localAccountId: ref.localAccountId,
          agentId: ref.agentId,
          platformAccount: this.deps.state.platformRef(ref.localAccountId),
          identity,
          recoveryGeneration: String(status['recoveryGeneration'] ?? ''),
          grantees: known?.grantees ?? [],
          changing: devices
        }
        // Here first: whatever the Hub may already have accepted when something fails can then
        // be compared or withdrawn, also after a crash.
        this.replaceShare(share)
        try {
          // Both lists in one request, so that no device ever sees only one of them.
          await this.call(connection, 'POST', '/manage/grants', {
            scopes: MANAGE_DATA_TYPES.map((dataType) => this.scope(share, dataType)),
            grantees: devices.map((device) => ({ deviceId: device, actions: ['read'] }))
          })
        } catch (error) {
          // Something new is taken back. A change of devices is looked up on the Hub next.
          if (!known) this.retireIfPresent(share)
          throw error
        }
        if (!(await stillSeen())) {
          this.retireIfPresent(share)
          return refuse()
        }
        this.replaceShare({ ...share, grantees: devices, changing: undefined })
        this.previews.delete(key)
        for (const dataType of MANAGE_DATA_TYPES) this.slot(share, dataType).dirty = true
        return { ok: true }
      } catch {
        return { ok: false, code: 'failed' }
      } finally {
        this.emit()
        this.kick()
      }
    })
  }

  /** Takes effect here at once. `pending` means the Hub has not confirmed it yet. */
  async disable(ref: ManageShareRef): Promise<ManageShareResult> {
    this.dropPreviews()
    this.interrupt()
    const share = this.find(ref)
    if (share) this.retire([share])
    this.emit()
    this.kick()
    let handle: ReturnType<typeof setTimeout> | undefined
    await Promise.race([this.running, new Promise((resolve) => { handle = setTimeout(resolve, 10_000) })])
    clearTimeout(handle)
    return { ok: true, ...(this.pending(ref) ? { pending: true } : {}) }
  }

  // ---------------- local record ----------------

  private shares(): readonly ManageShare[] {
    try {
      return this.deps.state.read().shares
    } catch {
      return []
    }
  }

  private find(ref: { hubId: string; accountId: string; bot: string }): ManageShare | undefined {
    return this.shares().find((share) => accountKey(share) === accountKey(ref) && share.bot === ref.bot)
  }

  private pending(ref: ManageShareRef): boolean {
    try {
      const { revokes, logouts } = this.deps.state.read()
      return revokes.some((r) => accountKey(r) === accountKey(ref) && r.bot === ref.bot) ||
        logouts.some((l) => accountKey(l) === accountKey(ref))
    } catch {
      return false
    }
  }

  private replaceShare(share: ManageShare): void {
    this.deps.state.update(({ shares }) => ({
      shares: [...shares.filter((s) => accountKey(s) !== accountKey(share) || s.bot !== share.bot), share]
    }))
  }

  private scope(share: ManageShare, dataType: ManageDataType): ManageScope {
    return { nodeId: share.nodeId, platformAccount: share.platformAccount, bot: share.bot, dataType }
  }

  private revokeOf(share: ManageShare, request: ManageRevokeRequest): PendingRevoke {
    return {
      id: newManageId(), hubId: share.hubId, accountId: share.accountId, deviceId: share.deviceId,
      bot: share.bot, savedAtMs: this.now(), request
    }
  }

  private scopeRevokes(shares: readonly ManageShare[]): PendingRevoke[] {
    return shares.flatMap((share) => MANAGE_DATA_TYPES.map((dataType) =>
      this.revokeOf(share, { kind: 'scope', scope: this.scope(share, dataType) })))
  }

  /** Stops sharing here and notes what the Hub has to be told, in one write. */
  private retire(gone: readonly ManageShare[]): void {
    if (gone.length === 0) return
    this.deps.state.update((state) => ({
      shares: state.shares.filter((share) => !gone.some((g) => sameAccount(g, share) && g.bot === share.bot)),
      revokes: [...state.revokes, ...this.scopeRevokes(gone)]
    }))
    this.forget(gone)
  }

  /** Unless something else has withdrawn it meanwhile. */
  private retireIfPresent(share: ManageShare): void {
    if (this.find(share)) this.retire([share])
  }

  private forget(gone: readonly ManageShare[]): void {
    for (const share of gone) {
      for (const type of MANAGE_DATA_TYPES) this.slots.delete(this.slotKey(share, type))
      this.reads.delete(`${accountKey(share)}::${share.bot}`)
    }
  }

  private slotKey(share: ManageShare, type: ManageDataType): string {
    return `${accountKey(share)}::${share.bot}::${type}`
  }

  private slot(share: ManageShare, type: ManageDataType): Slot {
    const key = this.slotKey(share, type)
    let slot = this.slots.get(key)
    if (!slot) this.slots.set(key, (slot = { dirty: false, sentAt: 0, hidden: new Set() }))
    return slot
  }

  private previewKey(ref: ManageShareRef): string {
    return JSON.stringify([ref.hubId, ref.accountId, ref.bot, ref.localAccountId, ref.agentId])
  }

  /** Undefined while nobody is logged in, here or there, or the bot is linked to something else. */
  private async source(ref: ManageShareRef): Promise<Source | undefined> {
    const node = this.deps.node()
    if (!node || !sameAccount(node, ref) || this.isLeaving(node)) return undefined
    const binding = this.deps.binding(ref.bot)
    if (binding && (binding.localAccountId !== ref.localAccountId ||
        (binding.selectedAgentId && binding.selectedAgentId !== ref.agentId))) return undefined
    const secret = await this.deps.profiles.readSessionSecretForMain(node)
    const identity = await this.deps.identity(ref.localAccountId)
    if (!secret || !identity) return undefined
    return {
      identity, deviceId: secret.deviceId, nodeId: node.nodeId,
      boundTo: JSON.stringify([binding?.localAccountId ?? null, binding?.selectedAgentId ?? null])
    }
  }

  private dropPreviews(): void {
    this.revision++
    this.previews.clear()
  }

  private leavingKey(hubId: string, accountId: string | undefined): string {
    return accountKey({ hubId, accountId: accountId ?? '*' })
  }

  private isLeaving(ref: { hubId: string; accountId: string }): boolean {
    return this.leaving.has(accountKey(ref)) || this.leaving.has(this.leavingKey(ref.hubId, undefined))
  }

  // ---------------- queue ----------------

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work, work)
    this.queue = result.catch(() => undefined)
    return result
  }

  /** Whatever is being sent is no longer wanted. */
  private interrupt(): void {
    this.current.abort()
  }

  private async loop(): Promise<void> {
    while (this.again && !this.stopped) {
      this.again = false
      await this.exclusive(() => this.cycle())
    }
  }

  private emit(): void {
    for (const listener of this.listeners) listener()
  }

  private wakeIn(ms: number): void {
    const at = this.now() + Math.max(ms, 250)
    if (this.stopped || (this.timer && this.timer.at <= at)) return
    if (this.timer) clearTimeout(this.timer.handle)
    const handle = setTimeout(() => {
      this.timer = undefined
      this.kick()
    }, at - this.now())
    handle.unref?.()
    this.timer = { at, handle }
  }

  private async cycle(): Promise<void> {
    const abort = (this.current = new AbortController())
    try {
      this.expire()
      await this.drainLogouts(abort.signal)
      const connection = await this.connect(abort.signal)
      if (!connection) return
      this.retire(await this.outdated(connection))
      await this.drainRevokes(connection)
      const allowed = await this.fetchAllowed(connection)
      if (allowed && this.shares().some((share) => sameAccount(share, connection))) await this.ensureTicket(connection)
      if (allowed) await this.sync(connection, allowed)
      // Closed for now. Asking again costs the Hub nothing but a look.
      else if (this.shares().length) this.wakeIn(5 * RETRY_MS)
    } catch (error) {
      if (!abort.signal.aborted) {
        this.wakeIn(error instanceof ManageHubError ? error.retryAfterMs ?? RETRY_MS : RETRY_MS)
      }
    } finally {
      this.emit()
    }
  }

  // ---------------- Hub ----------------

  private async connect(signal: AbortSignal): Promise<Connection | undefined> {
    const node = this.deps.node()
    if (!this.deps.isMac || !node || this.isLeaving(node) || this.offered.get(node.hubId) !== true) return undefined
    const profile = this.deps.profiles.getProfile(node.hubId)
    const secret = await this.deps.profiles.readSessionSecretForMain(node)
    return profile && secret ? { ...node, endpoint: endpointOf(profile), secret, signal } : undefined
  }

  private async request(
    endpoint: ManageEndpoint, hubId: string, token: string | undefined, method: 'GET' | 'POST', path: string,
    body?: Record<string, unknown> | Buffer, signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    let response: Awaited<ReturnType<typeof sendSecureHubJsonRequest>>
    try {
      response = await this.send({
        ...endpoint,
        path: BASE + path,
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          'X-Hub-Timestamp': String(this.deps.timestampMs(hubId)),
          'X-Hub-Nonce': `hubn_${randomBytes(16).toString('hex')}`,
          'X-Hub-Capabilities': MANAGE_CAPABILITY
        },
        ...(Buffer.isBuffer(body) ? { rawBody: body } : body ? { jsonBody: body } : {}),
        signal
      })
    } catch {
      throw new ManageHubError(signal?.aborted ? 'aborted' : 'network_error')
    }
    if (response.statusCode >= 200 && response.statusCode < 300 && response.body['ok'] !== false) {
      if (response.body['ok'] === true) return response.body
      // Empty or from something in between: it does not say that anything was done.
      throw new ManageHubError('unconfirmed')
    }
    const nested = asObj(response.body['error'])
    const code = response.body['code'] ?? nested?.['code']
    const retry = (asObj(response.body['details']) ?? asObj(nested?.['details']))?.['retryAfterMs']
    throw new ManageHubError(
      typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : 'http_error',
      response.statusCode,
      typeof retry === 'number' && retry > 0 ? Math.min(retry, 10 * 60_000) : undefined
    )
  }

  private call(
    c: Connection, method: 'GET' | 'POST', path: string, body?: Record<string, unknown> | Buffer
  ): Promise<Record<string, unknown>> {
    return this.request(c.endpoint, c.hubId, c.secret.accessToken, method, path, body, c.signal)
  }

  /** Returns only if the Hub said in so many words that it is withdrawn. */
  private async disableOnHub(connection: Connection, request: ManageRevokeRequest): Promise<void> {
    const { disabled } = await this.call(connection, 'POST', '/manage/disable', { ...request })
    if (disabled !== true) throw new ManageHubError('unconfirmed')
  }

  private async block(connection: Connection): Promise<ManageShareBlock | undefined> {
    let status: Record<string, unknown>
    try {
      status = await this.call(connection, 'GET', '/manage/status')
    } catch (error) {
      return error instanceof ManageHubError && error.status === 404 ? 'unavailable' : 'offline'
    }
    // Without the ticket a logout while offline could not be made up for.
    if (status['withdrawTicket'] !== true) return 'unavailable'
    if (status['macLogin'] !== true) return 'relogin'
    if (status['open'] !== true) {
      return status['code'] === 'manage_awaiting_confirmation' ? 'awaiting_confirmation' : 'locked'
    }
    return status['reloginRequired'] === true ? 'relogin' : undefined
  }

  /** Withdrawals so old that the Hub has dropped the copies by itself. */
  private expire(): void {
    const { revokes, logouts } = this.deps.state.read()
    const current = (entry: { savedAtMs: number }): boolean => this.now() - entry.savedAtMs < WITHDRAWAL_LIFETIME_MS
    if (![...revokes, ...logouts].every(current)) {
      this.deps.state.update((state) => ({
        revokes: state.revokes.filter(current), logouts: state.logouts.filter(current)
      }))
    }
    if (revokes.length || logouts.length) this.wakeIn(DAY_MS)
  }

  private hasTicket(connection: Connection): boolean {
    return this.deps.state.read().tickets.some((ticket) =>
      sameAccount(ticket, connection) && ticket.deviceId === connection.secret.deviceId)
  }

  /** Before anything is shared: what a later logout needs, for the present address of the Hub. */
  private async ensureTicket(connection: Connection): Promise<void> {
    const { hubId, accountId, endpoint, secret: { deviceId } } = connection
    const wanted = JSON.stringify([hubId, accountId, deviceId, endpoint])
    if (this.ticketFor === wanted && this.hasTicket(connection)) return
    try {
      const { ticket } = await this.call(connection, 'POST', '/manage/withdraw-ticket', {})
      if (typeof ticket !== 'string' || !ticket || ticket.length > 4096) throw new ManageHubError('bad_response', 502)
      const sealed = await sealTicket({ hubId, accountId, deviceId, endpoint, ticket }, this.deps.seal)
      if (connection.signal.aborted) throw new ManageHubError('aborted')
      this.deps.state.update(({ tickets }) => ({
        tickets: [...tickets.filter((t) => !sameAccount(t, connection)), { hubId, accountId, deviceId, sealed }]
      }))
      this.ticketFor = wanted
    } catch (error) {
      if (connection.signal.aborted || !this.hasTicket(connection)) throw error
    }
  }

  /**
   * `ended`: the Hub has said that the login and all it shared are gone. `void`: it cannot use the
   * ticket and has withdrawn nothing. `unknown`: anything else, so it has to be asked again.
   */
  private async withdraw(
    stored: StoredTicket, signal: AbortSignal, whileLoggedIn = false
  ): Promise<'ended' | 'void' | 'unknown'> {
    try {
      const { hubId, accountId, deviceId, endpoint, ticket } = await openTicket(stored.sealed, this.deps.open)
      if (hubId !== stored.hubId || accountId !== stored.accountId || deviceId !== stored.deviceId) return 'unknown'
      // Asked only now that the keychain is known to answer: a login that merely could not be read
      // must not be ended.
      if (!whileLoggedIn && await this.isLoggedIn(stored)) return 'unknown'
      const answer = await this.request(endpoint, hubId, undefined, 'POST', '/manage/withdraw', { hubId, ticket }, signal)
      return answer['withdrawn'] === true ? 'ended' : 'unknown'
    } catch (error) {
      const useless = error instanceof ManageHubError && error.status === 403 && error.code === 'manage_withdraw_invalid'
      return useless ? 'void' : 'unknown'
    }
  }

  private async isLoggedIn(login: { hubId: string; accountId: string; deviceId: string }): Promise<boolean> {
    return (await this.deps.profiles.readSessionSecretForMain(login))?.deviceId === login.deviceId
  }

  /** Logins that ended without a logout here, for example expired ones, while something is still shared. */
  private async noteEnded(): Promise<void> {
    for (const ticket of this.deps.state.read().tickets) {
      const same = (entry: { hubId: string; accountId: string; deviceId: string }): boolean =>
        sameAccount(entry, ticket) && entry.deviceId === ticket.deviceId
      const { shares, revokes } = this.deps.state.read()
      if (this.isLeaving(ticket) || ![...shares, ...revokes].some(same) || await this.isLoggedIn(ticket)) continue
      try {
        await openTicket(ticket.sealed, this.deps.open)
      } catch {
        // Without the keychain a login cannot be read either; that does not mean it is gone.
        continue
      }
      if (await this.isLoggedIn(ticket)) continue
      const gone = this.deps.state.read().shares.filter(same)
      this.deps.state.update((state) => ({
        shares: state.shares.filter((share) => !same(share)),
        tickets: state.tickets.filter((t) => !same(t)),
        revokes: [...state.revokes, ...this.scopeRevokes(gone)],
        logouts: [...state.logouts.filter((l) => !same(l)), { ...ticket, savedAtMs: this.now() }]
      }))
      this.forget(gone)
    }
  }

  /** Finishes logouts the Hub was not told about. Needs no other login. */
  private async drainLogouts(signal: AbortSignal): Promise<void> {
    await this.noteEnded()
    let waiting = false
    for (const logout of this.deps.state.read().logouts) {
      if (this.isLeaving(logout)) continue
      const same = (entry: { hubId: string; accountId: string; deviceId: string }): boolean =>
        sameAccount(entry, logout) && entry.deviceId === logout.deviceId
      if (await this.isLoggedIn(logout)) {
        // The logout was not carried out after all, for example because the app was closed or the
        // login could not be deleted. The login itself submits what is waiting. Its ticket goes
        // back in the same write: the next logout may be offline again and has no other.
        const { savedAtMs: _, ...ticket } = logout
        this.deps.state.update(({ logouts, tickets }) => ({
          logouts: logouts.filter((l) => !same(l)),
          tickets: tickets.some(same) ? tickets : [...tickets, ticket]
        }))
        continue
      }
      const result = await this.withdraw(logout, signal)
      if (result === 'unknown') {
        waiting = true
        continue
      }
      // With the login, everything it had allowed has ended. A void ticket has ended nothing: its
      // withdrawals stay, and the next login of the account has to get each one confirmed.
      this.deps.state.update(({ logouts, revokes }) => ({
        logouts: logouts.filter((l) => !same(l)),
        revokes: result === 'ended' ? revokes.filter((r) => !same(r)) : revokes
      }))
    }
    if (waiting) this.wakeIn(Math.min(RETRY_MS * 2 ** this.logoutTries++, MAX_LOGOUT_RETRY_MS))
    else this.logoutTries = 0
  }

  /** Shares whose login, node, Grok user or agent is no longer the one the user allowed. */
  private async outdated(connection: Connection): Promise<ManageShare[]> {
    const gone: ManageShare[] = []
    for (const share of this.shares()) {
      if (accountKey(share) !== accountKey(connection)) continue
      const binding = this.deps.binding(share.bot)
      const identity = await this.deps.identity(share.localAccountId)
      if (share.deviceId !== connection.secret.deviceId || share.nodeId !== connection.nodeId ||
          (identity !== undefined && identity !== share.identity) ||
          (binding && (binding.localAccountId !== share.localAccountId ||
            (binding.selectedAgentId && binding.selectedAgentId !== share.agentId)))) gone.push(share)
    }
    return gone
  }

  /** Returns only when the Hub has confirmed every one. Nothing else happens for the account before. */
  private async drainRevokes(connection: Connection): Promise<void> {
    for (;;) {
      const revoke = this.deps.state.read().revokes.find((r) => sameAccount(r, connection))
      if (!revoke) break
      await this.disableOnHub(connection, revoke.request)
      this.deps.state.update(({ revokes }) => ({ revokes: revokes.filter((r) => r.id !== revoke.id) }))
    }
    // All that an earlier login had allowed was among them, so its logout is settled as well.
    const settled = (l: PendingLogout): boolean => sameAccount(l, connection) && l.deviceId !== connection.secret.deviceId
    if (this.deps.state.read().logouts.some(settled)) {
      this.deps.state.update(({ logouts }) => ({ logouts: logouts.filter((l) => !settled(l)) }))
    }
  }

  /** What may be uploaded: allowed on this Mac and, at this moment, on the Hub. */
  private async fetchAllowed(connection: Connection): Promise<Map<string, HubScope> | undefined> {
    const status = await this.call(connection, 'GET', '/manage/status')
    // Also for what is shared already: without the ticket a later logout could not be made up for.
    if (status['open'] !== true || status['macLogin'] !== true || status['withdrawTicket'] !== true) return undefined
    const { scopes } = await this.call(connection, 'GET', '/manage/grants')
    if (!Array.isArray(scopes)) throw new ManageHubError('unconfirmed')
    const mine = this.shares().filter((share) => accountKey(share) === accountKey(connection))
    const allowed = new Map<string, HubScope>()
    const strangers: ManageRevokeRequest[] = []
    for (const row of scopes.map(asObj)) {
      const scope = asObj(row?.['scope']) as ManageScope | null
      if (!row || !scope || row['isSource'] !== true || typeof row['epoch'] !== 'string') continue
      const share = mine.find((s) => s.bot === scope.bot && s.nodeId === scope.nodeId &&
        s.platformAccount === scope.platformAccount && s.recoveryGeneration === status['recoveryGeneration'])
      if (!share || !(MANAGE_DATA_TYPES as readonly string[]).includes(scope.dataType)) {
        strangers.push({ kind: 'scope', scope })
        continue
      }
      const rows: unknown = row['grantees']
      const grantees = (Array.isArray(rows) ? rows : []).map((g) => asObj(g)?.['deviceId']).filter(isId)
      allowed.set(this.slotKey(share, scope.dataType), { scope, epoch: row['epoch'], grantees })
    }
    // This Mac has the last word: what it does not know about must not stay allowed.
    for (const request of strangers) await this.disableOnHub(connection, request)
    const keys = (share: ManageShare): string[] => MANAGE_DATA_TYPES.map((type) => this.slotKey(share, type))
    const viewers = (share: ManageShare): string[] => keys(share).map((key) =>
      JSON.stringify([...new Set(allowed.get(key)?.grantees)].sort()))
    // Switched off from another device: nothing to tell the Hub, and nothing may be sent.
    const ended = mine.filter((share) => !share.changing && !keys(share).some((key) => allowed.has(key)))
    // Both lists always have the same viewers. Anything else, or something new that was never
    // confirmed, is taken back completely instead of being shown as if it were in order.
    const broken = mine.filter((share) => !ended.includes(share) && (
      !keys(share).every((key) => allowed.has(key)) || new Set(viewers(share)).size !== 1 ||
      (share.changing && share.grantees.length === 0)))
    for (const share of broken) for (const key of keys(share)) allowed.delete(key)
    this.retire(broken)
    const confirmed = new Map(mine.filter((share) => !ended.includes(share) && !broken.includes(share))
      .map((share) => [share, JSON.parse(viewers(share)[0] ?? '[]') as string[]]))
    if (ended.length || [...confirmed].some(([share, now]) => share.changing || now.join() !== [...share.grantees].sort().join())) {
      this.deps.state.update((state) => ({
        shares: state.shares.flatMap((share) => {
          const grantees = confirmed.get(share)
          if (ended.includes(share)) return []
          if (!grantees) return [share]
          // Cut off in between, the Hub has taken devices away but not added the new ones yet.
          const incomplete = share.changing ? grantees.join() !== share.changing.join() : share.incomplete
          return [{ ...share, grantees, changing: undefined, incomplete: incomplete ? true : undefined }]
        })
      }))
      this.forget(ended)
    }
    // Allowed for nobody: there is no reason to send anything.
    for (const [share, grantees] of confirmed) if (!grantees.length) for (const key of keys(share)) allowed.delete(key)
    if (broken.length) await this.drainRevokes(connection)
    return allowed
  }

  // ---------------- reading and uploading ----------------

  private async read<T extends ManageDataType>(
    type: T, source: { localAccountId: string; agentId: string }, signal: AbortSignal,
    hide?: (entry: string) => boolean
  ): Promise<{ state: ManageReadState; content?: ManageContent<T> }> {
    const list = async <K extends GrokListKindHere>(kind: K) => {
      const result = await this.deps.readList(kind, source.localAccountId, source.agentId, signal)
        .catch(() => ({ state: 'failed' as const }))
      if (result.state === 'failed') return { state: 'read_failed' as const }
      if (result.state === 'empty') return { state: 'ok' as const, items: [], incomplete: false }
      return result
    }
    if (type === 'tasks') {
      const tasks = await list('tasks')
      return tasks.state === 'ok'
        ? { state: 'ok', content: buildTasksContent(tasks.items, tasks.incomplete, hide) as ManageContent<T> }
        : { state: tasks.state }
    }
    // One list on the page, two on the platform. Half of it must not look like all of it.
    const automations = await list('automations')
    if (automations.state !== 'ok') return { state: automations.state }
    const routines = await list('routines')
    if (routines.state !== 'ok') return { state: routines.state }
    const content = buildAutomationsContent(
      [...automations.items, ...routines.items], automations.incomplete || routines.incomplete, hide)
    return { state: 'ok', content: content as ManageContent<T> }
  }

  private async sync(connection: Connection, allowed: ReadonlyMap<string, HubScope>): Promise<void> {
    const requested = new Map<string, string>()
    if (this.asked) {
      const { refreshes } = await this.call(connection, 'POST', '/manage/refresh/claim', { nodeId: connection.nodeId })
      this.asked = false
      for (const row of (Array.isArray(refreshes) ? refreshes : []).map(asObj)) {
        if (typeof row?.['epoch'] === 'string' && typeof row['requestedBy'] === 'string') {
          requested.set(row['epoch'], row['requestedBy'])
        }
      }
    }
    const everything = this.now() >= this.nextCheckAt
    const fresh: { share: ManageShare; type: ManageDataType; hub: HubScope; content: ManageContent }[] = []
    let retryIn: number | undefined
    const retry = (ms: number): void => { retryIn = Math.min(retryIn ?? ms, ms) }

    // Read, but neither sent nor kept as an upload yet.
    const unsettled = new Set<Slot>()
    try {
      for (const share of this.shares()) {
        for (const type of MANAGE_DATA_TYPES) {
          const hub = allowed.get(this.slotKey(share, type))
          if (!hub) continue
          const slot = this.slot(share, type)
          if (slot.upload && !(await this.finish(connection, share, hub, slot, retry))) continue
          const by = requested.get(hub.epoch)
          if (!by && !slot.dirty && !everything) continue
          const wait = slot.sentAt + UPLOAD_COOLDOWN_MS - this.now()
          if (!by && wait > 0) {
            slot.dirty = true
            retry(wait)
            continue
          }
          // Cleared before reading: a change made meanwhile sets it again.
          slot.dirty = false
          unsettled.add(slot)
          const read = await this.read(type, share, connection.signal, (entry) => slot.hidden.has(sha256(entry)))
          // Who is logged in may have changed while reading.
          const identity = await this.deps.identity(share.localAccountId)
          if (identity !== undefined && identity !== share.identity) {
            this.kick()
            return
          }
          const state = identity === undefined ? 'login_required' : read.state
          this.noteRead(share, state)
          if (state !== 'ok' || !read.content) {
            await this.call(connection, 'POST', '/manage/refresh/failed', { scope: hub.scope, epoch: hub.epoch, failure: state })
            unsettled.delete(slot)
            continue
          }
          fresh.push({ share, type, hub, content: read.content })
        }
      }

      if (fresh.length) {
        // One request for all of them. What the Hub has already is not sent again.
        const { results } = await this.call(connection, 'POST', '/manage/digests', {
          items: fresh.map(({ hub, content }) => ({
            scope: hub.scope, epoch: hub.epoch, sha256: sha256(JSON.stringify(content))
          }))
        })
        for (const [index, { share, type, hub, content }] of fresh.entries()) {
          const result = Array.isArray(results) ? results[index] : undefined
          if (result === 'current') this.noteRead(share, 'ok', this.now())
          const slot = this.slot(share, type)
          if (result === 'needed') slot.upload = this.prepare(hub.epoch, content, requested.get(hub.epoch))
          unsettled.delete(slot)
          if (!slot.upload) continue
          await this.finish(connection, share, hub, slot, retry)
        }
      }
    } finally {
      for (const slot of unsettled) slot.dirty = true
    }
    if (everything) this.nextCheckAt = this.now() + CHECK_INTERVAL_MS
    this.wakeIn(Math.min(retryIn ?? Infinity, this.nextCheckAt - this.now()))
  }

  private noteRead(share: ManageShare, state: ManageReadState, syncedAtMs?: number): void {
    const key = `${accountKey(share)}::${share.bot}`
    this.reads.set(key, { state, syncedAtMs: syncedAtMs ?? this.reads.get(key)?.syncedAtMs })
  }

  private prepare(epoch: string, content: ManageContent, requestedBy?: string): Upload {
    return {
      epoch, content, body: Buffer.from(JSON.stringify(content), 'utf8'), requestedBy,
      seq: this.deps.state.nextSeq(this.now())
    }
  }

  /** Sends or continues the upload of a slot. False if something newer has to wait. */
  private async finish(
    connection: Connection, share: ManageShare, hub: HubScope, slot: Slot,
    retry: (ms: number) => void
  ): Promise<boolean> {
    for (let attempt = 0; slot.upload && attempt < 3; attempt++) {
      const upload = slot.upload
      if (upload.epoch !== hub.epoch) break
      let secrets: number[] | undefined
      try {
        secrets = await this.transfer(connection, hub.scope, upload)
      } catch (error) {
        // Without a connection the rest would fail as well. The upload continues later.
        if (!(error instanceof ManageHubError) || error.connection) throw error
        if (error.retryAfterMs !== undefined) {
          retry(error.retryAfterMs)
          return false
        }
        slot.upload = undefined
        // The device that asked may be gone while others still look.
        slot.dirty = RETRY_CODES.has(error.code) || upload.requestedBy !== undefined
        if (slot.dirty) retry(RETRY_MS)
        return false
      }
      slot.upload = undefined
      if (!secrets) {
        slot.sentAt = this.now()
        this.noteRead(share, 'ok', slot.sentAt)
        return true
      }
      const found = secrets.flatMap((index) => upload.content.items[index] ?? [])
      if (found.length === 0) {
        await this.withhold(connection, share, hub)
        return false
      }
      for (const item of found) slot.hidden.add(sha256(JSON.stringify(item)))
      const items = upload.content.items.map((item) => (found.includes(item) ? { hidden: true as const } : item))
      slot.upload = this.prepare(hub.epoch, { ...upload.content, items }, upload.requestedBy)
    }
    if (slot.upload && slot.upload.epoch === hub.epoch) await this.withhold(connection, share, hub)
    slot.upload = undefined
    return true
  }

  /** Read and understood, but the Hub sees a secret that cannot be left out by itself. */
  private async withhold(connection: Connection, share: ManageShare, hub: HubScope): Promise<void> {
    this.noteRead(share, 'withheld')
    await this.call(connection, 'POST', '/manage/refresh/failed', {
      scope: hub.scope, epoch: hub.epoch, failure: 'withheld'
    })
  }

  /** The positions of entries the Hub refused, if any; nothing is published then. */
  private async transfer(connection: Connection, scope: ManageScope, upload: Upload): Promise<number[] | undefined> {
    const chunks: Buffer[] = []
    for (let at = 0; at < upload.body.length; at += CHUNK_BYTES) chunks.push(upload.body.subarray(at, at + CHUNK_BYTES))
    const begun = asObj((await this.call(connection, 'POST', '/manage/uploads', {
      scope,
      epoch: upload.epoch,
      snapshotSeq: upload.seq,
      totalBytes: upload.body.length,
      sha256: sha256(upload.body),
      chunks: chunks.map((chunk) => ({ bytes: chunk.length, sha256: sha256(chunk) })),
      ...(upload.requestedBy ? { requestedBy: upload.requestedBy } : {})
    }))['upload'])
    const id = begun?.['uploadId']
    if (typeof id !== 'string' || !/^[0-9a-f]{8,64}$/.test(id)) throw new ManageHubError('bad_response', 502)
    // After a lost connection the Hub says what it still needs.
    const missing: unknown = begun?.['missing']
    for (const n of Array.isArray(missing) ? missing : []) {
      const chunk = chunks[Number(n)]
      if (chunk) await this.call(connection, 'POST', `/manage/uploads/${id}/chunks/${Number(n)}`, chunk)
    }
    const done = await this.call(connection, 'POST', `/manage/uploads/${id}/commit`, {})
    if (done['copy']) return undefined
    const secrets: unknown = done['secretItems']
    return Array.isArray(secrets) ? secrets.filter((n): n is number => Number.isInteger(n)) : []
  }
}
