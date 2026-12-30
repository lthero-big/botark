import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { MuseMediaPartView, MuseToolCallView } from '@shared/ipc'
import type { ParsedGrokTranscriptEntry } from './grokTranscriptDecoder'
import { isGrokSendAnchor } from './grokTranscriptWatch'

export type GrokTurnLockOwner = 'relay' | 'local'

export interface GrokTurnLockAcquireOptions {
  readonly owner: GrokTurnLockOwner
  readonly ownerId: string
  readonly messageId?: string
  readonly ttlMs?: number
  readonly waitTimeoutMs?: number
  readonly signal?: AbortSignal
}

export interface GrokTurnLockLease {
  readonly key: string
  readonly owner: GrokTurnLockOwner
  readonly ownerId: string
  readonly messageId?: string
  readonly release: () => void
  readonly refreshTtl: (ttlMs?: number) => void
}

export type GrokTurnLockAcquireResult =
  | { readonly ok: true; readonly lease: GrokTurnLockLease }
  | { readonly ok: false; readonly reason: 'busy' | 'aborted' }

interface ActiveTurnLock {
  readonly key: string
  readonly accountId: string
  readonly agentId: string
  readonly owner: GrokTurnLockOwner
  readonly ownerId: string
  readonly messageId?: string
  readonly token: symbol
  readonly acquiredAtMs: number
  expiresAtMs: number
  ttlMs: number
  expiryTimer?: ReturnType<typeof setTimeout>
}

interface PendingTurnWaiter {
  readonly opts: GrokTurnLockAcquireOptions
  readonly resolve: (result: GrokTurnLockAcquireResult) => void
  readonly cleanup: () => void
  settled: boolean
}

export type SendLedgerState = 'sending' | 'accepted' | 'completed' | 'refused' | 'failed'

export interface MainSessionSendLedgerEntry {
  readonly grokMessageId: string
  readonly hubId: string
  readonly accountId: string
  readonly routeKey: string
  readonly localAccountId: string
  readonly agentId: string
  readonly state: SendLedgerState
  readonly echoEntryId?: string
  readonly assistantEntryIds?: readonly string[]
  readonly updatedAtMs: number
}

interface PersistedSendLedgerFile {
  readonly version: 1
  readonly entries: readonly MainSessionSendLedgerEntry[]
}

export interface SuppressedAssistantEmission {
  readonly accountId: string
  readonly agentId: string
  readonly sessionId: string
  readonly parsed: ParsedGrokTranscriptEntry
  readonly resolvedMedia: MuseMediaPartView[] | undefined
  readonly toolsArr: MuseToolCallView[] | undefined
}

interface SuppressedRelayTurn {
  readonly key: string
  readonly localAccountId: string
  readonly agentId: string
  readonly grokMessageId: string
  echoEntryId?: string
  requestId?: string
  turnId?: string
  readonly assistantEntryIds: Set<string>
  status: 'active' | 'delivered'
  deliveredAtMs?: number
  readonly createdAtMs: number
  readonly bufferedEmissions: Map<string, SuppressedAssistantEmission>
}

export type GrokSendRefusalCheck =
  | { readonly refused: false }
  | { readonly refused: true; readonly code: string; readonly message: string }

export type GrokSendStatusCheck =
  | {
      readonly state: 'accepted'
      readonly echoEntryId?: string
      readonly completed?: boolean
      readonly running?: boolean
    }
  | { readonly state: 'refused'; readonly code?: string }
  | { readonly state: 'unknown' }

const EXACT_RUNNING_STATUSES = new Set([
  'RUNNING',
  'PROCESSING',
  'IN_PROGRESS',
  'STATUS_RUNNING',
  'STATUS_PROCESSING',
  'SEND_STATUS_RUNNING',
  'SEND_STATUS_PROCESSING'
])

const EXACT_REFUSED_STATUSES = new Set([
  'REFUSED',
  'REJECTED',
  'FAILED',
  'STATUS_REFUSED',
  'STATUS_REJECTED',
  'STATUS_FAILED',
  'SEND_STATUS_REFUSED',
  'SEND_STATUS_REJECTED',
  'SEND_STATUS_FAILED',
  'GROK_BOT_USER_MESSAGE_DELIVERY_REFUSED'
])

const EXACT_ACCEPTED_STATUSES = new Set([
  'ACCEPTED',
  'DELIVERED',
  'RECEIVED',
  'COMPLETED',
  'RUNNING',
  'PROCESSING',
  'IN_PROGRESS',
  'STATUS_ACCEPTED',
  'STATUS_DELIVERED',
  'STATUS_RECEIVED',
  'STATUS_COMPLETED',
  'STATUS_RUNNING',
  'STATUS_PROCESSING',
  'SEND_STATUS_ACCEPTED',
  'SEND_STATUS_DELIVERED',
  'SEND_STATUS_RECEIVED',
  'SEND_STATUS_COMPLETED',
  'SEND_STATUS_RUNNING',
  'SEND_STATUS_PROCESSING',
  'GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED',
  'GROK_BOT_USER_MESSAGE_DELIVERY_DELIVERED'
])

const EXACT_COMPLETED_STATUSES = new Set([
  'COMPLETED',
  'STATUS_COMPLETED',
  'SEND_STATUS_COMPLETED'
])

const EXACT_ACCEPTED_DELIVERIES = new Set([
  'ACCEPTED',
  'DELIVERED',
  'GROK_BOT_USER_MESSAGE_DELIVERY_ACCEPTED',
  'GROK_BOT_USER_MESSAGE_DELIVERY_DELIVERED'
])

const EXACT_REFUSED_DELIVERIES = new Set([
  'REFUSED',
  'GROK_BOT_USER_MESSAGE_DELIVERY_REFUSED'
])

const DEFAULT_LOCK_TTL_MS = 120_000
const DEFAULT_WAIT_TIMEOUT_MS = 15_000
const DELIVERED_SUPPRESSION_TTL_MS = 60_000
const ACTIVE_SUPPRESSION_MAX_AGE_MS = 5 * 60_000
const MAX_LEDGER_ENTRIES = 500
const LEDGER_FILENAME = 'grok-main-send-ledger.json'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function cleanStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function makeMainSessionMutexKey(accountId: string, agentId: string): string {
  return `${accountId.trim()}::${agentId.trim()}::main`
}

/**
 * Deterministic `grokMessageId` derived solely from opaque Hub/message identifiers
 * so retries and crash recovery never mint a fresh random UUID for the same turn (`P1-12`).
 */
export function computeDeterministicGrokMessageId(input: {
  readonly hubId: string
  readonly conversationId: string
  readonly sourceMessageId?: string | null
  readonly dedupKey: string
  readonly routeKey: string
}): string {
  const anchor = input.sourceMessageId?.trim() || input.dedupKey.trim()
  const digest = createHash('sha256')
    .update(JSON.stringify([input.hubId.trim(), input.conversationId.trim(), anchor, input.routeKey.trim()]))
    .digest('hex')
  return `tNu_${digest.slice(0, 24)}`
}

/**
 * Shared `SendGrokBotUserMessageResponse` refusal check used by BOTH local `grokRpc`
 * and `grokRelay` (`RHEA-919 P1-12`). Never treats a refused send as accepted.
 */
export function inspectGrokSendRefusal(data: unknown): GrokSendRefusalCheck {
  const rec = asRecord(data)
  if (!rec) return { refused: false }
  const delivery = rec['delivery']
  const refusal = asRecord(rec['refusal'])
  const failureCode = cleanStr(refusal?.['failure_code'] ?? refusal?.['failureCode'])
  const failureMessage = cleanStr(refusal?.['message'])
  const isRefused =
    delivery === 3 ||
    delivery === 'GROK_BOT_USER_MESSAGE_DELIVERY_REFUSED' ||
    Boolean(failureMessage || failureCode)
  if (!isRefused) return { refused: false }
  return {
    refused: true,
    code: failureCode || 'message_refused',
    message: failureMessage || failureCode || 'Message refused by Grok Bot server'
  }
}

/**
 * Strict classifier for `GetGrokBotSendStatus` during crash recovery (`RHEA-919 P1-12` / `RHEA-940 P2-4`).
 * Uses exact enum allowlists ONLY (never substring matching so `UNDELIVERED` / `NOT_ACCEPTED`
 * are classified fail-closed as `'unknown'`).
 */
export function inspectGrokSendStatus(data: unknown): GrokSendStatusCheck {
  const rec = asRecord(data)
  if (!rec) return { state: 'unknown' }
  const refusal = inspectGrokSendRefusal(rec)
  if (refusal.refused) {
    return { state: 'refused', code: refusal.code }
  }
  const statusRaw = cleanStr(rec['status'] ?? rec['state'] ?? rec['sendStatus'] ?? rec['send_status']).toUpperCase()
  const deliveryRaw = cleanStr(rec['delivery']).toUpperCase()
  if (EXACT_REFUSED_STATUSES.has(statusRaw) || EXACT_REFUSED_DELIVERIES.has(deliveryRaw)) {
    return { state: 'refused', code: statusRaw || deliveryRaw || 'refused' }
  }
  const echoEntryId = cleanStr(rec['echoEntryId'] ?? rec['echo_entry_id'])
  const acceptedBool = rec['accepted'] === true || rec['received'] === true || rec['delivered'] === true
  const deliveryNumeric = rec['delivery']
  const statusAccepted =
    deliveryNumeric === 1 ||
    deliveryNumeric === 2 ||
    EXACT_ACCEPTED_DELIVERIES.has(deliveryRaw) ||
    EXACT_ACCEPTED_STATUSES.has(statusRaw)
  if (echoEntryId || acceptedBool || statusAccepted) {
    const completed = EXACT_COMPLETED_STATUSES.has(statusRaw)
    const running = EXACT_RUNNING_STATUSES.has(statusRaw)
    return {
      state: 'accepted',
      ...(echoEntryId ? { echoEntryId } : {}),
      ...(completed ? { completed: true } : {}),
      ...(running ? { running: true } : {})
    }
  }
  return { state: 'unknown' }
}

/**
 * Coordinates official main-session (`sessionId === ''`) Grok turns across:
 * 1. `GrokAgentTurnMutex` (`P1-11`): owner + messageId + TTL + bounded wait, released on finish,
 *    renderer navigation/destruction, credential rotation, or app quit.
 * 2. Persistent `MainSessionSendLedger` (`P1-12`): IDs + state only (`0o600`), written BEFORE
 *    upstream send to prevent post-crash duplicate delivery.
 * 3. Exact per-turn watch suppression (`P1-13`): suppresses ONLY exact Hub-relay `echoEntryId` /
 *    `requestId` / `entryId` entries with short delivered TTL, restoring local display if the
 *    relay times out or cancels after acceptance.
 */
export class GrokMainSessionCoordinator {
  private readonly now: () => number
  private readonly ledgerPath: string | null
  private readonly maxLedgerEntries: number
  private readonly locks = new Map<string, ActiveTurnLock>()
  private readonly waiters = new Map<string, PendingTurnWaiter[]>()
  private readonly ledger = new Map<string, MainSessionSendLedgerEntry>()
  private readonly suppressedTurns = new Map<string, SuppressedRelayTurn>()
  private readonly restoreListeners = new Set<(emission: SuppressedAssistantEmission) => void>()
  /** Main-process authoritative Grok agent IDs per localAccountId (`RHEA-940 P2-9`). */
  private readonly authoritativeAgentsByAccount = new Map<string, Set<string>>()

  constructor(options: {
    readonly userDataDir?: string
    readonly ledgerPath?: string
    readonly maxLedgerEntries?: number
    readonly now?: () => number
  } = {}) {
    this.now = options.now ?? Date.now
    this.ledgerPath =
      options.ledgerPath ??
      (options.userDataDir ? join(options.userDataDir, LEDGER_FILENAME) : null)
    this.maxLedgerEntries = Math.max(16, Math.min(options.maxLedgerEntries ?? MAX_LEDGER_ENTRIES, 5_000))
    this.loadLedgerFromDisk()
  }

  /* ------------------------------------------------------------------------ */
  /* P1-11: GrokAgentTurnMutex                                                */
  /* ------------------------------------------------------------------------ */

  acquireTurnMutex(
    accountId: string,
    agentId: string,
    opts: GrokTurnLockAcquireOptions
  ): Promise<GrokTurnLockAcquireResult> {
    const key = makeMainSessionMutexKey(accountId, agentId)
    this.pruneExpiredLock(key)

    if (opts.signal?.aborted) {
      return Promise.resolve({ ok: false, reason: 'aborted' })
    }

    if (!this.locks.has(key)) {
      return Promise.resolve({ ok: true, lease: this.installLock(key, accountId.trim(), agentId.trim(), opts) })
    }

    const waitTimeoutMs = Math.max(0, opts.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)
    if (waitTimeoutMs === 0) {
      return Promise.resolve({ ok: false, reason: 'busy' })
    }

    return new Promise<GrokTurnLockAcquireResult>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = () => {
        if (waiter.settled) return
        waiter.settled = true
        waiter.cleanup()
        this.removeWaiter(key, waiter)
        resolve({ ok: false, reason: 'aborted' })
      }
      const waiter: PendingTurnWaiter = {
        opts,
        resolve,
        settled: false,
        cleanup: () => {
          if (timer) {
            clearTimeout(timer)
            timer = undefined
          }
          opts.signal?.removeEventListener('abort', onAbort)
        }
      }

      timer = setTimeout(() => {
        if (waiter.settled) return
        waiter.settled = true
        waiter.cleanup()
        this.removeWaiter(key, waiter)
        resolve({ ok: false, reason: 'busy' })
      }, waitTimeoutMs)
      timer.unref?.()

      opts.signal?.addEventListener('abort', onAbort, { once: true })

      const queue = this.waiters.get(key) ?? []
      queue.push(waiter)
      this.waiters.set(key, queue)
    })
  }

  /**
   * Allows a local `watchUntilReply` RPC to adopt the lock previously acquired by its paired
   * `sendUserMessage` RPC (same ownerId + messageId), refreshing its TTL and returning a release handle.
   */
  adoptLocalTurnMutex(
    accountId: string,
    agentId: string,
    ownerId: string,
    messageId: string,
    ttlMs = DEFAULT_LOCK_TTL_MS
  ): GrokTurnLockLease | undefined {
    const key = makeMainSessionMutexKey(accountId, agentId)
    this.pruneExpiredLock(key)
    const active = this.locks.get(key)
    if (!active || active.owner !== 'local' || active.ownerId !== ownerId || active.messageId !== messageId) {
      return undefined
    }
    this.refreshActiveLockTtl(active, ttlMs)
    return this.buildLease(active)
  }

  isTurnMutexHeldBy(
    accountId: string,
    agentId: string,
    ownerId: string,
    messageId?: string
  ): boolean {
    const key = makeMainSessionMutexKey(accountId, agentId)
    this.pruneExpiredLock(key)
    const active = this.locks.get(key)
    if (!active || active.ownerId !== ownerId) return false
    if (messageId !== undefined && active.messageId !== messageId) return false
    return true
  }

  hasActiveTurnMutex(accountId: string, agentId: string): boolean {
    const key = makeMainSessionMutexKey(accountId, agentId)
    this.pruneExpiredLock(key)
    return this.locks.has(key)
  }

  /** Records authoritative Grok agent IDs returned by main-process `listAgents` (`RHEA-940 P2-9`). */
  recordAuthoritativeAgents(localAccountId: string, agentIds: readonly string[]): void {
    const acc = cleanStr(localAccountId)
    if (!acc) return
    const next = new Set<string>()
    for (const raw of agentIds) {
      const id = cleanStr(raw)
      if (id) next.add(id)
    }
    this.authoritativeAgentsByAccount.set(acc, next)
  }

  /** Applies main-process `roster_changed` delta (`CREATED` / `DELETED`) to the authoritative set. */
  applyAuthoritativeRosterDelta(localAccountId: string, kind: string, agentId: string): void {
    const acc = cleanStr(localAccountId)
    const id = cleanStr(agentId)
    if (!acc || !id) return
    const upper = cleanStr(kind).toUpperCase()
    const existing = this.authoritativeAgentsByAccount.get(acc)
    if (upper.includes('DELETED')) {
      existing?.delete(id)
      return
    }
    if (upper.includes('CREATED') || upper.includes('ADDED') || upper.includes('UPDATED')) {
      if (existing) existing.add(id)
    }
  }

  clearAuthoritativeAgents(localAccountId: string): void {
    if (localAccountId === '*') {
      this.authoritativeAgentsByAccount.clear()
      return
    }
    this.authoritativeAgentsByAccount.delete(cleanStr(localAccountId))
  }

  hasAuthoritativeAgentSnapshot(localAccountId: string): boolean {
    return this.authoritativeAgentsByAccount.has(cleanStr(localAccountId))
  }

  hasAuthoritativeAgent(localAccountId: string, agentId: string): boolean {
    const set = this.authoritativeAgentsByAccount.get(cleanStr(localAccountId))
    if (!set) return false
    return set.has(cleanStr(agentId))
  }

  releaseByOwner(ownerId: string): number {
    // Cancel matching waiters FIRST so releasing a lock owned by this owner never hands it
    // back to another queued waiter from the same dead/navigated owner (`P2-1`).
    for (const [key, queue] of [...this.waiters.entries()]) {
      const remaining: PendingTurnWaiter[] = []
      for (const waiter of queue) {
        if (waiter.opts.ownerId === ownerId && !waiter.settled) {
          waiter.settled = true
          waiter.cleanup()
          waiter.resolve({ ok: false, reason: 'aborted' })
        } else {
          remaining.push(waiter)
        }
      }
      if (remaining.length > 0) this.waiters.set(key, remaining)
      else this.waiters.delete(key)
    }
    let released = 0
    for (const [key, active] of [...this.locks.entries()]) {
      if (active.ownerId !== ownerId) continue
      this.releaseLockInternal(key, active.token)
      released += 1
    }
    return released
  }

  releaseByAccount(accountId: string): number {
    const all = accountId === '*'
    const trimmed = accountId.trim()
    // P2-1: Abort all matching waiters BEFORE releasing locks so a queued caller NEVER
    // acquires the lock during account logout, credential rotation, or app quit.
    for (const [key, queue] of [...this.waiters.entries()]) {
      if (!all && !key.startsWith(`${trimmed}::`)) continue
      this.waiters.delete(key)
      for (const waiter of queue) {
        if (waiter.settled) continue
        waiter.settled = true
        waiter.cleanup()
        waiter.resolve({ ok: false, reason: 'aborted' })
      }
    }
    let released = 0
    for (const [key, active] of [...this.locks.entries()]) {
      if (!all && active.accountId !== accountId) continue
      this.releaseLockInternal(key, active.token)
      released += 1
    }
    return released
  }

  releaseAll(): void {
    this.releaseByAccount('*')
  }

  private installLock(
    key: string,
    accountId: string,
    agentId: string,
    opts: GrokTurnLockAcquireOptions
  ): GrokTurnLockLease {
    const ttlMs = Math.max(500, opts.ttlMs ?? DEFAULT_LOCK_TTL_MS)
    const nowMs = this.now()
    const active: ActiveTurnLock = {
      key,
      accountId,
      agentId,
      owner: opts.owner,
      ownerId: opts.ownerId,
      messageId: opts.messageId,
      token: Symbol(key),
      acquiredAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      ttlMs
    }
    this.locks.set(key, active)
    this.armExpiryTimer(active)
    return this.buildLease(active)
  }

  private buildLease(active: ActiveTurnLock): GrokTurnLockLease {
    return {
      key: active.key,
      owner: active.owner,
      ownerId: active.ownerId,
      messageId: active.messageId,
      release: () => this.releaseLockInternal(active.key, active.token),
      refreshTtl: (nextTtlMs?: number) => {
        if (this.locks.get(active.key)?.token !== active.token) return
        this.refreshActiveLockTtl(active, nextTtlMs ?? active.ttlMs)
      }
    }
  }

  private armExpiryTimer(active: ActiveTurnLock): void {
    if (active.expiryTimer) clearTimeout(active.expiryTimer)
    const delayMs = Math.max(1, active.expiresAtMs - this.now())
    active.expiryTimer = setTimeout(() => {
      this.pruneExpiredLock(active.key)
    }, delayMs)
    active.expiryTimer.unref?.()
  }

  private refreshActiveLockTtl(active: ActiveTurnLock, ttlMs: number): void {
    active.ttlMs = Math.max(500, ttlMs)
    active.expiresAtMs = this.now() + active.ttlMs
    this.armExpiryTimer(active)
  }

  private pruneExpiredLock(key: string): void {
    const active = this.locks.get(key)
    if (!active) return
    if (this.now() >= active.expiresAtMs) {
      this.releaseLockInternal(key, active.token)
    }
  }

  private releaseLockInternal(key: string, token: symbol): void {
    const active = this.locks.get(key)
    if (!active || active.token !== token) return
    if (active.expiryTimer) {
      clearTimeout(active.expiryTimer)
      active.expiryTimer = undefined
    }
    this.locks.delete(key)
    this.grantNextWaiter(key, active.accountId, active.agentId)
  }

  private grantNextWaiter(key: string, accountId: string, agentId: string): void {
    const queue = this.waiters.get(key)
    if (!queue || queue.length === 0) return
    while (queue.length > 0) {
      const next = queue.shift()!
      if (next.settled) continue
      next.settled = true
      next.cleanup()
      if (next.opts.signal?.aborted) {
        next.resolve({ ok: false, reason: 'aborted' })
        continue
      }
      const lease = this.installLock(key, accountId, agentId, next.opts)
      next.resolve({ ok: true, lease })
      break
    }
    if (queue.length === 0) this.waiters.delete(key)
  }

  private removeWaiter(key: string, target: PendingTurnWaiter): void {
    const queue = this.waiters.get(key)
    if (!queue) return
    const next = queue.filter((w) => w !== target)
    if (next.length > 0) this.waiters.set(key, next)
    else this.waiters.delete(key)
  }

  /* ------------------------------------------------------------------------ */
  /* P1-12: Persistent Main-Session Send Ledger (IDs + state only, 0o600)     */
  /* ------------------------------------------------------------------------ */

  getSendLedgerEntry(grokMessageId: string): MainSessionSendLedgerEntry | undefined {
    const id = grokMessageId.trim()
    if (!id) return undefined
    return this.ledger.get(id)
  }

  /**
   * Persists `{ grokMessageId, state }` BEFORE upstream send.
   * Throws on disk write failure when `strictPersist === true` (fail-closed).
   */
  recordSendLedgerState(
    entry: Omit<MainSessionSendLedgerEntry, 'updatedAtMs'>,
    strictPersist = true
  ): MainSessionSendLedgerEntry {
    const id = entry.grokMessageId.trim()
    const prev = this.ledger.get(id)
    // RHEA-941 P2 #1: Preserve and persist opaque `assistantEntryIds` (IDs only, zero message bodies)
    // so `isDeliveredRelayTranscriptEntry` deduplicates assistant bubbles even when `requestId` differs
    // from `grokMessageId` / `echoEntryId`.
    const cleanAssistantIds = Array.isArray(entry.assistantEntryIds)
      ? Array.from(new Set(entry.assistantEntryIds.map((v) => cleanStr(v)).filter(Boolean)))
      : prev?.assistantEntryIds
    const next: MainSessionSendLedgerEntry = {
      grokMessageId: id,
      hubId: entry.hubId.trim(),
      accountId: entry.accountId.trim(),
      routeKey: entry.routeKey.trim(),
      localAccountId: entry.localAccountId.trim(),
      agentId: entry.agentId.trim(),
      state: entry.state,
      ...(entry.echoEntryId?.trim()
        ? { echoEntryId: entry.echoEntryId.trim() }
        : prev?.echoEntryId
          ? { echoEntryId: prev.echoEntryId }
          : {}),
      ...(cleanAssistantIds && cleanAssistantIds.length > 0
        ? { assistantEntryIds: cleanAssistantIds }
        : {}),
      updatedAtMs: this.now()
    }
    this.ledger.delete(id)
    this.ledger.set(id, next)
    this.evictLedgerOverflow()
    try {
      this.persistLedgerToDisk()
    } catch (err) {
      if (strictPersist) {
        this.ledger.delete(id)
        if (prev) this.ledger.set(id, prev)
        throw err
      }
    }
    return next
  }

  private evictLedgerOverflow(): void {
    if (this.ledger.size <= this.maxLedgerEntries) return
    const ordered = [...this.ledger.entries()].sort((a, b) => a[1].updatedAtMs - b[1].updatedAtMs)
    const toRemove = this.ledger.size - this.maxLedgerEntries
    for (let i = 0; i < toRemove; i += 1) {
      const item = ordered[i]
      if (item) this.ledger.delete(item[0])
    }
  }

  private loadLedgerFromDisk(): void {
    if (!this.ledgerPath || !existsSync(this.ledgerPath)) return
    try {
      const raw = JSON.parse(readFileSync(this.ledgerPath, 'utf8')) as Partial<PersistedSendLedgerFile>
      if (!raw || raw.version !== 1 || !Array.isArray(raw.entries)) return
      for (const item of raw.entries) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Partial<MainSessionSendLedgerEntry>
        const id = cleanStr(rec.grokMessageId)
        const hubId = cleanStr(rec.hubId)
        const accountId = cleanStr(rec.accountId)
        const routeKey = cleanStr(rec.routeKey)
        const localAccountId = cleanStr(rec.localAccountId)
        const agentId = cleanStr(rec.agentId)
        const state = rec.state
        if (
          !id ||
          !hubId ||
          !accountId ||
          !routeKey ||
          !localAccountId ||
          !agentId ||
          !state ||
          !['sending', 'accepted', 'completed', 'refused', 'failed'].includes(state)
        ) {
          continue
        }
        const rawAssistantIds = Array.isArray(rec.assistantEntryIds)
          ? rec.assistantEntryIds.map((v) => cleanStr(v)).filter(Boolean)
          : []
        this.ledger.set(id, {
          grokMessageId: id,
          hubId,
          accountId,
          routeKey,
          localAccountId,
          agentId,
          state,
          ...(cleanStr(rec.echoEntryId) ? { echoEntryId: cleanStr(rec.echoEntryId) } : {}),
          ...(rawAssistantIds.length > 0 ? { assistantEntryIds: rawAssistantIds } : {}),
          updatedAtMs:
            typeof rec.updatedAtMs === 'number' && Number.isFinite(rec.updatedAtMs)
              ? rec.updatedAtMs
              : this.now()
        })
      }
      this.evictLedgerOverflow()
    } catch {
      /* corrupt ledger starts empty */
    }
  }

  private persistLedgerToDisk(): void {
    if (!this.ledgerPath) return
    const dir = dirname(this.ledgerPath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const payload: PersistedSendLedgerFile = {
      version: 1,
      entries: [...this.ledger.values()]
    }
    const tmp = `${this.ledgerPath}.tmp.${process.pid}.${this.now()}`
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.ledgerPath)
    try {
      chmodSync(this.ledgerPath, 0o600)
    } catch {
      /* ignore chmod errors on unsupported filesystems */
    }
  }

  /* ------------------------------------------------------------------------ */
  /* P1-13: Exact Per-Turn Watch Suppression (Zero Blanket / Time-Window Cut) */
  /* ------------------------------------------------------------------------ */

  onRestoreSuppressedEmission(
    listener: (emission: SuppressedAssistantEmission) => void
  ): () => void {
    this.restoreListeners.add(listener)
    return () => {
      this.restoreListeners.delete(listener)
    }
  }

  registerRelayTurn(input: {
    readonly localAccountId: string
    readonly agentId: string
    readonly grokMessageId: string
    readonly echoEntryId?: string
    readonly requestId?: string
  }): void {
    this.pruneExpiredSuppressions()
    const key = this.suppressionKey(input.localAccountId, input.agentId, input.grokMessageId)
    const existing = this.suppressedTurns.get(key)
    if (existing) {
      if (input.echoEntryId?.trim()) existing.echoEntryId = input.echoEntryId.trim()
      if (input.requestId?.trim()) existing.requestId = input.requestId.trim()
      return
    }
    this.suppressedTurns.set(key, {
      key,
      localAccountId: input.localAccountId.trim(),
      agentId: input.agentId.trim(),
      grokMessageId: input.grokMessageId.trim(),
      ...(input.echoEntryId?.trim() ? { echoEntryId: input.echoEntryId.trim() } : {}),
      ...(input.requestId?.trim() ? { requestId: input.requestId.trim() } : {}),
      assistantEntryIds: new Set<string>(),
      status: 'active',
      createdAtMs: this.now(),
      bufferedEmissions: new Map<string, SuppressedAssistantEmission>()
    })
  }

  bindRelayTurnIdentifiers(input: {
    readonly localAccountId: string
    readonly agentId: string
    readonly grokMessageId: string
    readonly echoEntryId?: string
    readonly requestId?: string
    readonly assistantEntryId?: string
    readonly turnId?: string
  }): void {
    const key = this.suppressionKey(input.localAccountId, input.agentId, input.grokMessageId)
    const turn = this.suppressedTurns.get(key)
    if (!turn) return
    if (input.echoEntryId?.trim()) turn.echoEntryId = input.echoEntryId.trim()
    if (input.requestId?.trim()) turn.requestId = input.requestId.trim()
    if (input.turnId?.trim()) turn.turnId = input.turnId.trim()
    if (input.assistantEntryId?.trim()) turn.assistantEntryIds.add(input.assistantEntryId.trim())
  }

  /**
   * Called by `grokWatchManager` when a `user` entry arrives on `sessionId === ''`.
   * Binds exact `echoEntryId` / `requestId` for any registered relay turn matching `grokMessageId`.
   */
  observeWatchUserEntry(
    localAccountId: string,
    agentId: string,
    parsed: ParsedGrokTranscriptEntry
  ): void {
    this.pruneExpiredSuppressions()
    const acc = localAccountId.trim()
    const ag = agentId.trim()
    for (const turn of this.suppressedTurns.values()) {
      if (turn.localAccountId !== acc || turn.agentId !== ag) continue
      const matched =
        isGrokSendAnchor(parsed, turn.grokMessageId) ||
        Boolean(turn.echoEntryId && parsed.entryId === turn.echoEntryId) ||
        Boolean(turn.requestId && parsed.requestId && parsed.requestId === turn.requestId)
      if (!matched) continue
      if (parsed.entryId) turn.echoEntryId = parsed.entryId
      if (parsed.requestId) turn.requestId = parsed.requestId
    }
  }

  /**
   * Exact-identifier match for `grokWatchManager.applyEntry` on `sessionId === ''`.
   * NEVER uses an activity time window: official App turns have distinct `requestId` / `entryId`
   * and therefore ALWAYS return `false` (remain visible locally).
   *
   * `RHEA-940 P2-5`: Once a relay turn is `'delivered'` (within the 60s revision TTL), ONLY
   * suppress revisions of ALREADY-DELIVERED `assistantEntryIds` — NEVER drop a brand-new
   * assistant bubble entry without a buffer!
   */
  shouldSuppressWatchAssistantEntry(
    localAccountId: string,
    agentId: string,
    parsed: ParsedGrokTranscriptEntry,
    emissionForBuffer?: SuppressedAssistantEmission
  ): boolean {
    this.pruneExpiredSuppressions()
    const acc = localAccountId.trim()
    const ag = agentId.trim()
    const parsedReqId = cleanStr(parsed.requestId)
    const parsedEntryId = cleanStr(parsed.entryId)
    for (const turn of this.suppressedTurns.values()) {
      if (turn.localAccountId !== acc || turn.agentId !== ag) continue
      if (turn.status === 'delivered') {
        if (parsedEntryId !== '' && turn.assistantEntryIds.has(parsedEntryId)) {
          return true
        }
        continue
      }
      const exactMatch =
        (parsedEntryId !== '' && turn.assistantEntryIds.has(parsedEntryId)) ||
        (parsedReqId !== '' &&
          (parsedReqId === turn.requestId ||
            parsedReqId === turn.echoEntryId ||
            parsedReqId === turn.grokMessageId))
      if (!exactMatch) continue
      if (parsedEntryId) turn.assistantEntryIds.add(parsedEntryId)
      if (emissionForBuffer && parsedEntryId) {
        turn.bufferedEmissions.set(parsedEntryId, emissionForBuffer)
      }
      return true
    }
    return false
  }

  /** Returns the observed assistant entry IDs for a registered relay turn (for ID-only ledger persistence). */
  getRelayTurnAssistantEntryIds(
    localAccountId: string,
    agentId: string,
    grokMessageId: string
  ): readonly string[] {
    const turn = this.suppressedTurns.get(this.suppressionKey(localAccountId, agentId, grokMessageId))
    return turn ? [...turn.assistantEntryIds] : []
  }

  /**
   * Exact entry-ID check for `listTranscriptEntries` hydration (`RHEA-940 P2-7`).
   * Tags only entries belonging to Hub-completed relay turns so `LunaChatPane`'s local history
   * folding section deduplicates by exact ID without timestamp truncation.
   */
  isDeliveredRelayTranscriptEntry(
    localAccountId: string,
    agentId: string,
    parsed: ParsedGrokTranscriptEntry
  ): boolean {
    const acc = cleanStr(localAccountId)
    const ag = cleanStr(agentId)
    const entryId = cleanStr(parsed.entryId)
    const reqId = cleanStr(parsed.requestId)
    for (const item of this.ledger.values()) {
      if (item.state !== 'completed') continue
      if (item.localAccountId !== acc || item.agentId !== ag) continue
      if (parsed.role === 'user') {
        if (
          isGrokSendAnchor(parsed, item.grokMessageId) ||
          (item.echoEntryId && entryId === item.echoEntryId) ||
          (reqId !== '' && (reqId === item.grokMessageId || reqId === item.echoEntryId))
        ) {
          return true
        }
      } else if (parsed.role === 'assistant') {
        if (
          (entryId !== '' && item.assistantEntryIds?.includes(entryId)) ||
          (reqId !== '' && (reqId === item.grokMessageId || reqId === item.echoEntryId))
        ) {
          return true
        }
      }
    }
    return false
  }

  /**
   * Exact-identifier match for `grokWatchManager` `turn_failed` events on `sessionId === ''`.
   */
  shouldSuppressWatchTurnFailed(
    localAccountId: string,
    agentId: string,
    turnId?: string
  ): boolean {
    this.pruneExpiredSuppressions()
    const cleanTurnId = cleanStr(turnId)
    if (!cleanTurnId) return false
    const acc = localAccountId.trim()
    const ag = agentId.trim()
    for (const turn of this.suppressedTurns.values()) {
      if (turn.localAccountId !== acc || turn.agentId !== ag) continue
      if (
        cleanTurnId === turn.turnId ||
        cleanTurnId === turn.requestId ||
        cleanTurnId === turn.echoEntryId ||
        cleanTurnId === turn.grokMessageId
      ) {
        return true
      }
    }
    return false
  }

  /**
   * Marks the Hub relay turn as delivered: drops buffered local fallback and retains
   * exact-identifier suppression for a short TTL to absorb late streaming revisions.
   */
  markRelayTurnDelivered(localAccountId: string, agentId: string, grokMessageId: string): void {
    const key = this.suppressionKey(localAccountId, agentId, grokMessageId)
    const turn = this.suppressedTurns.get(key)
    if (!turn) return
    turn.status = 'delivered'
    turn.deliveredAtMs = this.now()
    turn.bufferedEmissions.clear()
  }

  /**
   * Restores local visibility when a relay turn timed out, failed, or was cancelled after
   * upstream acceptance (`RHEA-919 P1-13`). Unregisters suppression and replays any buffered
   * assistant entries so the reply is never lost on both Hub and Desktop.
   */
  restoreSuppressedRelayTurn(
    localAccountId: string,
    agentId: string,
    grokMessageId: string
  ): readonly SuppressedAssistantEmission[] {
    const key = this.suppressionKey(localAccountId, agentId, grokMessageId)
    const turn = this.suppressedTurns.get(key)
    if (!turn) return []
    const buffered = [...turn.bufferedEmissions.values()]
    this.suppressedTurns.delete(key)
    for (const emission of buffered) {
      for (const listener of this.restoreListeners) {
        try {
          listener(emission)
        } catch {
          /* isolate listener failure */
        }
      }
    }
    return buffered
  }

  /** Drops suppression without replaying (used when send was refused before any reply existed). */
  clearSuppressedRelayTurn(localAccountId: string, agentId: string, grokMessageId: string): void {
    const key = this.suppressionKey(localAccountId, agentId, grokMessageId)
    this.suppressedTurns.delete(key)
  }

  private suppressionKey(localAccountId: string, agentId: string, grokMessageId: string): string {
    return `${localAccountId.trim()}::${agentId.trim()}::${grokMessageId.trim()}`
  }

  private pruneExpiredSuppressions(): void {
    const nowMs = this.now()
    for (const [key, turn] of this.suppressedTurns) {
      if (
        turn.status === 'delivered' &&
        turn.deliveredAtMs !== undefined &&
        nowMs - turn.deliveredAtMs > DELIVERED_SUPPRESSION_TTL_MS
      ) {
        this.suppressedTurns.delete(key)
      } else if (
        turn.status === 'active' &&
        nowMs - turn.createdAtMs > ACTIVE_SUPPRESSION_MAX_AGE_MS
      ) {
        this.suppressedTurns.delete(key)
      }
    }
  }
}

let sharedCoordinator: GrokMainSessionCoordinator | null = null

export function configureGrokMainSessionCoordinator(
  coordinator: GrokMainSessionCoordinator
): GrokMainSessionCoordinator {
  sharedCoordinator = coordinator
  return coordinator
}

export function getGrokMainSessionCoordinator(): GrokMainSessionCoordinator {
  if (!sharedCoordinator) {
    sharedCoordinator = new GrokMainSessionCoordinator()
  }
  return sharedCoordinator
}
