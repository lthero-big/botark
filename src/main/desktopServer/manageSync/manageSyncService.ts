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
  type PendingLogout
} from './manageSyncStore'

const BASE = '/api/hub/v1'
const CHUNK_BYTES = 128 * 1024
/** A copy is not replaced more often. The last change in between is sent afterwards. */
export const UPLOAD_COOLDOWN_MS = 60_000
export const CHECK_INTERVAL_MS = 30 * 60_000
const RETRY_MS = 60_000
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
  private readonly previewed = new Set<string>()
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

  /** The Grok login is going away. Saved here before the logout continues. */
  grokAccountGone(localAccountId: string): void {
    const gone = (id: string): boolean => localAccountId === '*' || id === localAccountId
    this.previewed.clear()
    this.interrupt()
    this.deps.state.update((state) => {
      const shares = state.shares.filter((share) => gone(share.localAccountId))
      const refs = new Map(shares.map((share) => [`${accountKey(share)}::${share.nodeId}`, share]))
      return {
        shares: state.shares.filter((share) => !shares.includes(share)),
        accountRefs: Object.fromEntries(Object.entries(state.accountRefs).filter(([id]) => !gone(id))),
        revokes: [
          ...state.revokes,
          ...[...refs.values()].map((share) => ({
            id: newManageId(), hubId: share.hubId, accountId: share.accountId, bot: share.bot,
            request: { kind: 'platformAccount' as const, nodeId: share.nodeId, platformAccount: share.platformAccount }
          }))
        ]
      }
    })
    this.emit()
    this.kick()
  }

  /**
   * The Hub login is about to be deleted from this Mac. If the Hub could not be told, the copies
   * would stay, so the login is kept, encrypted, for the logout request and nothing else.
   */
  async hubLoggingOut(hubId: string, accountId?: string): Promise<void> {
    this.interrupt()
    const accounts = new Set(this.shares()
      .filter((share) => share.hubId === hubId && (accountId === undefined || share.accountId === accountId))
      .map((share) => share.accountId))
    for (const account of accounts) {
      const secret = await this.deps.profiles.readSessionSecretForMain({ hubId, accountId: account })
      const profile = this.deps.profiles.getProfile(hubId)
      if (!secret || !profile) continue
      const logout: PendingLogout = {
        hubId,
        accountId: account,
        sessionId: secret.sessionId,
        endpoint: endpointOf(profile),
        sealed: await this.deps.seal(JSON.stringify({
          accessToken: secret.accessToken,
          refreshToken: secret.refreshToken,
          deviceId: secret.deviceId,
          deviceKeyFingerprint: secret.deviceKeyFingerprint
        }))
      }
      this.deps.state.update(({ logouts }) => ({
        logouts: [...logouts.filter((l) => l.sessionId !== logout.sessionId), logout]
      }))
    }
  }

  /** Continue after `hubLoggingOut`, when the login is gone. */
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
    const tasks = await this.read('tasks', ref, signal)
    const automations = await this.read('automations', ref, signal)
    if (tasks.state === 'ok' && automations.state === 'ok') this.previewed.add(this.previewKey(ref))
    return { tasks, automations }
  }

  allow(ref: ManageShareRef, grantees: readonly string[]): Promise<ManageShareResult> {
    return this.exclusive(async () => {
      const devices = [...new Set(grantees)]
      if (![ref.bot, ref.localAccountId, ref.agentId].every(isId) || devices.length === 0 ||
          devices.length > MAX_GRANTEES || !devices.every(isId)) return { ok: false, code: 'invalid_request' }
      const before = this.find(ref)
      const same = before && before.localAccountId === ref.localAccountId && before.agentId === ref.agentId
      if (!same && !this.previewed.has(this.previewKey(ref))) return { ok: false, code: 'preview_required' }
      const abort = (this.current = new AbortController())
      const connection = await this.connect(abort.signal)
      if (!connection || accountKey(connection) !== accountKey(ref)) return { ok: false, code: 'unavailable' }
      try {
        if (before && !this.sameSource(before, ref, connection)) this.retire([before])
        await this.drainRevokes(connection)
        const block = await this.block(connection)
        if (block) return { ok: false, code: block }
        const identity = await this.deps.identity(ref.localAccountId)
        if (!identity) return { ok: false, code: 'login_required' }
        const status = await this.call(connection, 'GET', '/manage/status')
        const known = this.find(ref)
        const share: ManageShare = {
          hubId: ref.hubId,
          accountId: ref.accountId,
          deviceId: connection.secret.deviceId,
          nodeId: connection.nodeId,
          bot: ref.bot,
          localAccountId: ref.localAccountId,
          agentId: ref.agentId,
          platformAccount: this.deps.state.platformRef(ref.localAccountId),
          identity,
          recoveryGeneration: String(status['recoveryGeneration'] ?? ''),
          grantees: devices
        }
        if (abort.signal.aborted) return { ok: false, code: 'failed' }
        // Here first: whatever the Hub may already have accepted when something fails can then
        // be withdrawn, also after a crash.
        this.replaceShare(share)
        try {
          for (const dataType of MANAGE_DATA_TYPES) {
            await this.call(connection, 'POST', '/manage/grants', {
              scope: this.scope(share, dataType),
              grantees: devices.map((deviceId) => ({ deviceId, actions: ['read'] }))
            })
            this.slot(share, dataType).dirty = true
          }
        } catch (error) {
          if (!known || abort.signal.aborted) this.retire([share])
          throw error
        }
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

  /** Stops sharing here and notes what the Hub has to be told, in one write. */
  private retire(gone: readonly ManageShare[]): void {
    if (gone.length === 0) return
    const requests = gone.flatMap((share) => MANAGE_DATA_TYPES.map((dataType) => ({
      share, request: { kind: 'scope' as const, scope: this.scope(share, dataType) }
    })))
    this.deps.state.update((state) => ({
      shares: state.shares.filter((share) => !gone.some((g) => accountKey(g) === accountKey(share) && g.bot === share.bot)),
      revokes: [
        ...state.revokes,
        ...requests.map(({ share, request }) => ({
          id: newManageId(), hubId: share.hubId, accountId: share.accountId, bot: share.bot, request
        }))
      ]
    }))
    this.forget(gone)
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

  private sameSource(share: ManageShare, ref: ManageShareRef, connection: Connection): boolean {
    return share.localAccountId === ref.localAccountId && share.agentId === ref.agentId &&
      share.deviceId === connection.secret.deviceId && share.nodeId === connection.nodeId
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
      await this.drainLogouts(abort.signal)
      const connection = await this.connect(abort.signal)
      if (!connection) return
      this.retire(await this.outdated(connection))
      await this.drainRevokes(connection)
      const allowed = await this.fetchAllowed(connection)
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
    if (!this.deps.isMac || !node || this.offered.get(node.hubId) !== true) return undefined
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
    if (response.statusCode >= 200 && response.statusCode < 300 && response.body['ok'] !== false) return response.body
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

  private async block(connection: Connection): Promise<ManageShareBlock | undefined> {
    let status: Record<string, unknown>
    try {
      status = await this.call(connection, 'GET', '/manage/status')
    } catch (error) {
      return error instanceof ManageHubError && error.status === 404 ? 'unavailable' : 'offline'
    }
    if (status['macLogin'] !== true) return 'relogin'
    if (status['open'] !== true) {
      return status['code'] === 'manage_awaiting_confirmation' ? 'awaiting_confirmation' : 'locked'
    }
    return status['reloginRequired'] === true ? 'relogin' : undefined
  }

  /** Finishes logouts the Hub was not told about. Needs no other login. */
  private async drainLogouts(signal: AbortSignal): Promise<void> {
    const done = (logout: PendingLogout): void => {
      this.deps.state.update(({ logouts }) => ({ logouts: logouts.filter((l) => l.sessionId !== logout.sessionId) }))
    }
    for (const logout of this.deps.state.read().logouts) {
      const active = await this.deps.profiles.readSessionSecretForMain(logout)
      // The logout was not carried out after all, for example because the app was closed.
      if (active?.sessionId === logout.sessionId) {
        done(logout)
        continue
      }
      try {
        await this.logOut(logout, signal)
        done(logout)
      } catch (error) {
        const status = error instanceof ManageHubError ? error.status : -1
        // Refused for good: revoked already, or expired. In the second case the next login of
        // this account withdraws the shares by name.
        const clock = error instanceof ManageHubError && error.code === 'REPLAY_DETECTED'
        if (status === -1 || (status >= 400 && status < 500 && status !== 429 && !clock)) done(logout)
        else this.wakeIn(RETRY_MS)
      }
    }
  }

  private async logOut(logout: PendingLogout, signal: AbortSignal): Promise<void> {
    const kept = asObj(JSON.parse(await this.deps.open(logout.sealed))) ?? {}
    const end = (token: unknown): Promise<unknown> =>
      this.request(logout.endpoint, logout.hubId, String(token), 'POST', '/auth/logout', {}, signal)
    try {
      await end(kept['accessToken'])
      return
    } catch (error) {
      if (!(error instanceof ManageHubError) || error.status !== 401 || !kept['refreshToken']) throw error
    }
    const fresh = await this.request(logout.endpoint, logout.hubId, undefined, 'POST', '/sessions/refresh', {
      refreshToken: kept['refreshToken'], deviceId: kept['deviceId'], publicKeyFingerprint: kept['deviceKeyFingerprint']
    }, signal)
    const next = { ...kept, accessToken: fresh['accessToken'], refreshToken: fresh['refreshToken'] ?? kept['refreshToken'] }
    const sealed = await this.deps.seal(JSON.stringify(next))
    this.deps.state.update(({ logouts }) => ({
      logouts: logouts.map((l) => (l.sessionId === logout.sessionId ? { ...l, sealed } : l))
    }))
    await end(next.accessToken)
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

  /** Returns only when the Hub has confirmed every one. */
  private async drainRevokes(connection: Connection): Promise<void> {
    for (const revoke of this.deps.state.read().revokes) {
      if (accountKey(revoke) !== accountKey(connection)) continue
      await this.call(connection, 'POST', '/manage/disable', { ...revoke.request } satisfies ManageRevokeRequest)
      this.deps.state.update(({ revokes }) => ({ revokes: revokes.filter((r) => r.id !== revoke.id) }))
    }
  }

  /** What may be uploaded: allowed on this Mac and, at this moment, on the Hub. */
  private async fetchAllowed(connection: Connection): Promise<Map<string, HubScope> | undefined> {
    const status = await this.call(connection, 'GET', '/manage/status')
    if (status['open'] !== true || status['macLogin'] !== true) return undefined
    const { scopes } = await this.call(connection, 'GET', '/manage/grants')
    const mine = this.shares().filter((share) => accountKey(share) === accountKey(connection))
    const allowed = new Map<string, HubScope>()
    const strangers: ManageRevokeRequest[] = []
    for (const row of (Array.isArray(scopes) ? scopes : []).map(asObj)) {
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
    for (const request of strangers) await this.call(connection, 'POST', '/manage/disable', { ...request })
    const known = (share: ManageShare): HubScope[] =>
      MANAGE_DATA_TYPES.flatMap((type) => allowed.get(this.slotKey(share, type)) ?? [])
    const ended = mine.filter((share) => known(share).length === 0)
    const devices = (share: ManageShare): string[] => [...new Set(known(share).flatMap((s) => s.grantees))].sort()
    const changed = mine.some((share) => !ended.includes(share) && devices(share).join() !== [...share.grantees].sort().join())
    if (ended.length || changed) {
      this.deps.state.update((state) => ({
        shares: state.shares.flatMap((share) =>
          ended.includes(share) ? [] : mine.includes(share) ? [{ ...share, grantees: devices(share) }] : [share])
      }))
      // Switched off from another device: nothing to tell the Hub, and nothing may be sent.
      this.forget(ended)
    }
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
        this.noteRead(share, 'format_unknown')
        await this.call(connection, 'POST', '/manage/refresh/failed', {
          scope: hub.scope, epoch: hub.epoch, failure: 'format_unknown'
        })
        return false
      }
      for (const item of found) slot.hidden.add(sha256(JSON.stringify(item)))
      const items = upload.content.items.map((item) => (found.includes(item) ? { hidden: true as const } : item))
      slot.upload = this.prepare(hub.epoch, { ...upload.content, items }, upload.requestedBy)
    }
    slot.upload = undefined
    return true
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
