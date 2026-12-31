import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import {
  buildGrokManageRead,
  buildGrokManageWrite,
  grokManageCategory,
  grokManageDesired,
  grokManageSeen,
  parseGrokManageRequest,
  resolveGrokManageTarget,
  type GrokManageCall,
  type GrokManageNotSentCode,
  type GrokManageReleaseRequest,
  type GrokManageResponse,
  type GrokManageResult,
  type GrokManageWriteRequest
} from '@shared/grokManage'
import { GrokJournalFullError, type GrokManageJournal, type GrokManageTargetKey } from './grokManageJournal'
import type { GrokManageWriter, GrokWriteRoute } from './grokManageWriter'

/**
 * The single entry for Grok management writes. Work is serialized per
 * `(account, agent, category)`; each write re-reads the raw list, checks one
 * exact target, sends at most once and then only reads to confirm.
 */

export const GROK_MANAGE_TOTAL_MS = 25_000
export const GROK_MANAGE_PERMIT_MS = 5_000
export const GROK_MANAGE_RELEASE_AFTER_MS = 5 * 60 * 1000
const MIN_TOKEN_LIFE_MS = 60_000
/** Wall and monotonic clocks may drift this far apart before we assume sleep or a clock change. */
const CLOCK_TOLERANCE_MS = 1_000
const REREAD_DELAYS_MS = [500, 2_500, 6_000]
const REREAD_TIMEOUT_MS = 10_000
/** `authorized` has no event, so a read in progress asks this often. */
const AUTHORIZATION_POLL_MS = 100

export interface GrokManageCredential {
  accessToken: string
  /** Null when the expiry cannot be determined. */
  expiresAtMs: number | null
}

export interface GrokManageDeps<C extends GrokManageCredential = GrokManageCredential> {
  baseUrl: string
  journal: GrokManageJournal
  writer: GrokManageWriter
  writesEnabled: () => boolean
  /** Changes on logout, account switch or replaced credentials. Synchronous. */
  credentialRevision: (accountId: string) => number
  /** Aborts on logout or replaced credentials. */
  credentialSignal: (accountId: string) => AbortSignal
  loadCredential: (accountId: string) => Promise<C | undefined>
  refreshCredential: (accountId: string, current: C, revision: number) => Promise<C | undefined>
  buildHeaders: (accountId: string, credential: C) => Record<string, string>
  /** Raw list payload. May retry; it never shares a connection with the write. */
  readList: (accountId: string, call: GrokManageCall, signal: AbortSignal) => Promise<unknown>
  /** Null when the route is not certain. */
  resolveRoute: (accountId: string, url: string) => Promise<GrokWriteRoute | null>
  /** Counts system suspend/resume events. Synchronous. */
  powerEpoch: () => number
  now?: () => number
  monotonicNow?: () => number
  rereadDelaysMs?: readonly number[]
  totalTimeoutMs?: number
}

export interface GrokManageExecuteOptions {
  signal?: AbortSignal
  /** Local authorization, asked again right before delivery. Synchronous. */
  authorized?: () => boolean
  /** Obtain a send permit after all slow preparation. Its validity counts from the moment of asking. */
  acquirePermit?: (signal: AbortSignal) => Promise<boolean>
}

class NotSent extends Error {
  constructor(readonly code: GrokManageNotSentCode) {
    super(code)
  }
}

const notSent = (code: GrokManageNotSentCode, extra: Partial<GrokManageResult> = {}): GrokManageResult =>
  ({ outcome: 'not_sent', code, ...extra })

function digestOf(request: GrokManageWriteRequest): string {
  const entries = Object.entries(request).sort(([a], [b]) => (a < b ? -1 : 1))
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}

export class GrokManageService<C extends GrokManageCredential = GrokManageCredential> {
  private readonly queues = new Map<string, Promise<unknown>>()
  private readonly inFlight = new Map<string, { digest: string; result: Promise<GrokManageResult> }>()
  private readonly now: () => number
  private readonly mono: () => number

  constructor(private readonly deps: GrokManageDeps<C>) {
    this.now = deps.now ?? Date.now
    this.mono = deps.monotonicNow ?? (() => performance.now())
  }

  /** Never rejects; answers with fixed codes only. */
  async handle(raw: unknown, options: GrokManageExecuteOptions = {}): Promise<GrokManageResponse> {
    const request = parseGrokManageRequest(raw)
    if (!request) return notSent('invalid_request')
    if (request.op === 'status') return { outcome: 'status', writesEnabled: this.deps.writesEnabled() }
    if (request.op === 'release') return this.serial(request, request.category, async () => this.release(request))
    return this.execute(request, options)
  }

  private async execute(request: GrokManageWriteRequest, options: GrokManageExecuteOptions): Promise<GrokManageResult> {
    const digest = digestOf(request)
    const running = this.inFlight.get(request.operationId)
    if (running) return running.digest === digest ? running.result : notSent('operation_conflict')
    const result = this.serial(request, grokManageCategory(request), () => this.run(request, digest, options))
      .catch((error: unknown) => notSent(error instanceof NotSent ? error.code : 'journal_unavailable'))
      .finally(() => this.inFlight.delete(request.operationId))
    this.inFlight.set(request.operationId, { digest, result })
    return result
  }

  private serial<T>(scope: { accountId: string; agentId: string }, category: string, work: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([scope.accountId, scope.agentId, category])
    const next = (this.queues.get(key) ?? Promise.resolve()).then(work, work)
    const settled = next.catch(() => undefined).finally(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key)
    })
    this.queues.set(key, settled)
    return next
  }

  private release(request: GrokManageReleaseRequest): GrokManageResponse {
    try {
      const locks = this.deps.journal.locks(request)
      const releasableAtMs = this.releasableAt(locks)
      if (locks.length > 0 && this.now() < releasableAtMs) return notSent('target_locked', { releasableAtMs })
      this.deps.journal.unlock(locks)
      return { outcome: 'released' }
    } catch {
      return notSent('journal_unavailable')
    }
  }

  private releasableAt(locks: readonly { finishedAtMs?: number; startedAtMs: number }[]): number {
    return Math.max(0, ...locks.map((lock) => lock.finishedAtMs ?? lock.startedAtMs)) + GROK_MANAGE_RELEASE_AFTER_MS
  }

  private async run(request: GrokManageWriteRequest, digest: string, options: GrokManageExecuteOptions): Promise<GrokManageResult> {
    const { deps } = this
    const { accountId, agentId, targetId, operationId } = request
    const category = grokManageCategory(request)
    const desired = grokManageDesired(request)
    const target: GrokManageTargetKey = { accountId, agentId, category, targetId }

    const previous = deps.journal.get(operationId)
    if (previous) {
      return previous.digest === digest && previous.result ? previous.result : notSent('operation_conflict')
    }

    const revision = deps.credentialRevision(accountId)
    const credentialSignal = deps.credentialSignal(accountId)
    const totalMs = deps.totalTimeoutMs ?? GROK_MANAGE_TOTAL_MS
    const startedAt = { wall: this.now(), mono: this.mono() }
    const deadline = AbortSignal.timeout(totalMs)
    const signal = AbortSignal.any([deadline, credentialSignal, ...(options.signal ? [options.signal] : [])])
    const abortCode = (): GrokManageNotSentCode => {
      if (credentialSignal.aborted || revision !== deps.credentialRevision(accountId)) return 'account_changed'
      return options.signal?.aborted ? 'canceled' : 'timeout_before_send'
    }
    /** Everything that takes the permission away, before or after delivery. The time limit is not part of it. */
    const revoked = (): GrokManageNotSentCode | null => {
      if (credentialSignal.aborted || options.signal?.aborted || revision !== deps.credentialRevision(accountId)) return abortCode()
      if (!deps.writesEnabled()) return 'writes_disabled'
      if (options.authorized && !options.authorized()) return 'not_authorized'
      return null
    }
    const blocked = (): GrokManageNotSentCode | null => revoked() ?? (signal.aborted ? abortCode() : null)
    const assertAllowed = (): void => {
      const code = blocked()
      if (code) throw new NotSent(code)
    }
    /** Await a preparation step; its error is replaced by a code and dropped. */
    const step = async <T>(work: Promise<T>, code: GrokManageNotSentCode): Promise<T> => {
      let onAbort: (() => void) | undefined
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new NotSent(abortCode()))
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      })
      try {
        const value = await Promise.race([work, aborted])
        assertAllowed()
        return value
      } catch (error) {
        if (error instanceof NotSent) throw error
        throw new NotSent(signal.aborted ? abortCode() : code)
      } finally {
        signal.removeEventListener('abort', onAbort!)
      }
    }

    assertAllowed()
    if (!deps.journal.hasRoom(accountId)) return notSent('journal_full')

    // 1. Strict read of the raw list, for this account, agent and category only.
    const readCall = buildGrokManageRead(category, agentId)
    const current = resolveGrokManageTarget(
      category, await step(deps.readList(accountId, readCall, signal), 'list_read_failed'), agentId, targetId)
    if (!current.ok) return notSent(current.code)

    const locks = deps.journal.locks(target)
    const pending = locks.filter((lock) => lock.desired !== current.state)
    if (locks.length > pending.length) deps.journal.unlock(locks.filter((lock) => !pending.includes(lock)))
    if (pending.length > 0) return notSent('target_locked', { releasableAtMs: this.releasableAt(pending) })

    if (current.state === desired) return { outcome: 'already_in_state', code: 'already_in_state' }
    if (current.state !== grokManageSeen(request)) return notSent('value_changed')

    // 2. Everything slow happens before the permit: credentials, route, request.
    const alive = (credential: C | undefined, now = this.now()): credential is C =>
      credential?.expiresAtMs != null && credential.expiresAtMs - now > MIN_TOKEN_LIFE_MS
    let credential = await step(deps.loadCredential(accountId), 'login_required')
    if (credential && !alive(credential)) {
      credential = await step(deps.refreshCredential(accountId, credential, revision), 'login_required')
    }
    if (!alive(credential)) return notSent('login_required')

    const write = buildGrokManageWrite(request)
    const url = `${deps.baseUrl}/${write.service}/${write.method}`
    const route = await step(deps.resolveRoute(accountId, url), 'proxy_unresolved')
    if (!route) return notSent('proxy_unresolved')
    const headers = deps.buildHeaders(accountId, credential)
    const body = JSON.stringify(write.body)

    // 3. The permit's lifetime starts when we ask for it.
    const base = { wall: this.now(), mono: this.mono(), power: deps.powerEpoch() }
    if (options.acquirePermit && !await step(options.acquirePermit(signal), 'permit_denied')) return notSent('permit_denied')

    const finalCheck = (): GrokManageNotSentCode | null => {
      // First, because it reads the switch file: every time limit below must count that time too.
      const refusal = blocked()
      if (refusal) return refusal
      const now = { wall: this.now(), mono: this.mono() }
      const wall = now.wall - base.wall
      const mono = now.mono - base.mono
      if (deps.powerEpoch() !== base.power || Math.abs(wall - mono) > CLOCK_TOLERANCE_MS) return 'system_suspended'
      if (options.acquirePermit && Math.max(wall, mono) >= GROK_MANAGE_PERMIT_MS) return 'permit_expired'
      // Connecting may have used up the time. A new attempt refreshes the login; this check cannot.
      const elapsed = Math.max(now.wall - startedAt.wall, now.mono - startedAt.mono)
      return elapsed >= totalMs || !alive(credential, now.wall) ? 'timeout_before_send' : null
    }

    // 4. Connect, then record + check + deliver in one synchronous step.
    const sent = await deps.writer.send({
      url,
      headers,
      body,
      route,
      signal,
      abortCode,
      beforeDeliver: () => {
        try {
          deps.journal.start({ ...target, operationId, desired, digest })
        } catch (error) {
          const code = error instanceof GrokJournalFullError ? 'journal_full' : 'journal_unavailable'
          deps.journal.finish(operationId, 'aborted', notSent(code))
          return code
        }
        const refusal = finalCheck()
        if (refusal) deps.journal.finish(operationId, 'aborted', notSent(refusal))
        return refusal
      }
    })

    if (sent.phase === 'not_sent') return notSent(sent.code)
    const unconfirmed = (): GrokManageResult =>
      ({ outcome: 'unknown', code: 'result_unknown', releasableAtMs: this.now() + GROK_MANAGE_RELEASE_AFTER_MS })
    // Permission lost after delivery: use no response, read nothing more, keep the target locked.
    if (revoked()) {
      const result = unconfirmed()
      deps.journal.finish(operationId, 'unknown', result)
      return result
    }
    if (sent.phase === 'rejected') {
      const result: GrokManageResult = { outcome: 'rejected', code: sent.code }
      deps.journal.finish(operationId, 'rejected', result)
      return result
    }

    // 5. Confirm by reading. Seeing the old value proves nothing, so it stays unknown.
    // Hold the lock on disk while reading, in case the app quits meanwhile.
    deps.journal.finish(operationId, 'unknown', { outcome: 'unknown', code: 'result_unknown' })
    const reached = await this.reread(request, readCall, desired, revoked,
      AbortSignal.any([credentialSignal, ...(options.signal ? [options.signal] : [])])) && !revoked()
    if (sent.phase === 'accepted' && reached) {
      const result: GrokManageResult = { outcome: 'succeeded', code: 'ok' }
      deps.journal.finish(operationId, 'succeeded', result)
      return result
    }
    const result: GrokManageResult = reached
      ? { outcome: 'unknown', code: 'target_state_reached' }
      : unconfirmed()
    deps.journal.finish(operationId, 'unknown', result, reached)
    return result
  }

  /** True only if the wanted state was seen while the permission still held. */
  private async reread(
    request: GrokManageWriteRequest, call: GrokManageCall, desired: boolean,
    revoked: () => GrokManageNotSentCode | null, stop: AbortSignal
  ): Promise<boolean> {
    const { deps } = this
    const lost = new AbortController()
    const signal = AbortSignal.any([AbortSignal.timeout(REREAD_TIMEOUT_MS), stop, lost.signal])
    // Also ends a read in progress, including its own retries.
    const poll = setInterval(() => { if (revoked()) lost.abort() }, AUTHORIZATION_POLL_MS)
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
    })
    aborted.catch(() => undefined)
    try {
      for (const ms of deps.rereadDelaysMs ?? REREAD_DELAYS_MS) {
        await delay(ms, undefined, { signal })
        if (revoked()) return false
        const raw = await Promise.race([deps.readList(request.accountId, call, signal).catch(() => undefined), aborted])
        if (revoked()) return false
        const seen = resolveGrokManageTarget(grokManageCategory(request), raw, request.agentId, request.targetId)
        if (seen.ok && seen.state === desired) return true
      }
    } catch {
      /* timed out or stopped: unconfirmed */
    } finally {
      clearInterval(poll)
    }
    return false
  }
}
