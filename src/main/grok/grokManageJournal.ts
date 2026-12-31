import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { GrokManageCategory, GrokManageResult } from '@shared/grokManage'

/**
 * This machine's record of management writes, one file per operation.
 *
 * `started` is on disk before the first request byte can leave, so after a
 * crash an operation is either provably unsent (no record, or `aborted`) or
 * treated as unknown. Holds IDs and fixed codes, never titles or content.
 */

export interface GrokManageTargetKey {
  accountId: string
  agentId: string
  category: GrokManageCategory
  targetId: string
}

export interface GrokManageRecord extends GrokManageTargetKey {
  version: 1
  operationId: string
  desired: boolean
  /** Digest of the whole request, to refuse one operation ID with other parameters. */
  digest: string
  startedAtMs: number
  finishedAtMs?: number
  state: 'started' | 'aborted' | 'succeeded' | 'rejected' | 'unknown'
  result?: GrokManageResult
  /** The target may be written again although the result stayed unknown. */
  unlocked?: boolean
}

export const GROK_JOURNAL_RETENTION_MS = 48 * 60 * 60 * 1000
export const GROK_JOURNAL_MAX_PER_ACCOUNT = 2000

export class GrokJournalFullError extends Error {
  constructor() {
    super('journal full')
  }
}

const STATES = new Set(['started', 'aborted', 'succeeded', 'rejected', 'unknown'])

function isRecord(value: unknown, operationId: string): value is GrokManageRecord {
  const r = value as Partial<GrokManageRecord> | null
  return Boolean(r) && typeof r === 'object' && r!.version === 1 && r!.operationId === operationId &&
    [r!.accountId, r!.agentId, r!.targetId, r!.digest].every((v) => typeof v === 'string' && v.length > 0) &&
    ['task', 'automation', 'routine'].includes(r!.category as string) &&
    typeof r!.desired === 'boolean' && typeof r!.startedAtMs === 'number' && STATES.has(r!.state as string)
}

export class GrokManageJournal {
  private records: Map<string, GrokManageRecord> | undefined

  constructor(private readonly dir: string, private readonly now: () => number = Date.now) {}

  /** Throws if any record cannot be read: guessing could unlock or repeat a write. */
  private load(): Map<string, GrokManageRecord> {
    if (this.records) return this.records
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    // A new directory survives power loss only once its parent is synced. Done on
    // every load, so a failure here is retried rather than forgotten.
    this.syncDir(dirname(this.dir))
    const records = new Map<string, GrokManageRecord>()
    for (const name of readdirSync(this.dir)) {
      // Records become visible by rename, so a leftover temp file was never relied on.
      if (name.endsWith('.tmp')) {
        rmSync(join(this.dir, name), { force: true })
        continue
      }
      if (!name.endsWith('.json')) continue
      const operationId = name.slice(0, -5)
      const record: unknown = JSON.parse(readFileSync(join(this.dir, name), 'utf8'))
      if (!isRecord(record, operationId)) throw new Error('unreadable journal record')
      // The process ended between "started" and a result.
      if (record.state === 'started') {
        record.state = 'unknown'
        record.finishedAtMs = record.startedAtMs
        record.result = { outcome: 'unknown', code: 'result_unknown' }
      }
      records.set(operationId, record)
    }
    this.records = records
    return records
  }

  private write(record: GrokManageRecord): void {
    const path = join(this.dir, `${record.operationId}.json`)
    const tmp = `${path}.tmp`
    const fd = openSync(tmp, 'w', 0o600)
    try {
      // One call may write only part of the buffer.
      const bytes = Buffer.from(JSON.stringify(record), 'utf8')
      for (let offset = 0; offset < bytes.length;) {
        const written = writeSync(fd, bytes, offset, bytes.length - offset)
        if (written <= 0) throw new Error('journal write made no progress')
        offset += written
      }
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, path)
    this.syncDir(this.dir)
  }

  private syncDir(dir: string): void {
    // Windows cannot open a directory for fsync.
    if (process.platform === 'win32') return
    const fd = openSync(dir, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }

  get(operationId: string): GrokManageRecord | undefined {
    return this.load().get(operationId)
  }

  /** Writes to this target whose result is unknown and that nobody released. */
  locks(target: GrokManageTargetKey): GrokManageRecord[] {
    return [...this.load().values()].filter((record) =>
      record.state === 'unknown' && !record.unlocked && record.accountId === target.accountId &&
      record.agentId === target.agentId && record.category === target.category && record.targetId === target.targetId)
  }

  /** Drop finished, unlocked records past retention, then say whether one more fits. */
  hasRoom(accountId: string): boolean {
    const records = this.load()
    let count = 0
    for (const [operationId, record] of records) {
      const locked = record.state === 'started' || (record.state === 'unknown' && !record.unlocked)
      if (!locked && this.now() - (record.finishedAtMs ?? record.startedAtMs) > GROK_JOURNAL_RETENTION_MS) {
        rmSync(join(this.dir, `${operationId}.json`), { force: true })
        records.delete(operationId)
      } else if (record.accountId === accountId) {
        count++
      }
    }
    return count < GROK_JOURNAL_MAX_PER_ACCOUNT
  }

  /**
   * Synchronous and durable on return. Throws if the ID was used, the account's
   * limit is reached or the disk refuses. The limit is checked here because other
   * categories of the account write concurrently after their own `hasRoom`.
   */
  start(record: Omit<GrokManageRecord, 'version' | 'state' | 'startedAtMs'>): void {
    const records = this.load()
    if (records.has(record.operationId)) throw new Error('operation already recorded')
    if (!this.hasRoom(record.accountId)) throw new GrokJournalFullError()
    const started: GrokManageRecord = { ...record, version: 1, state: 'started', startedAtMs: this.now() }
    // Remember it even if the disk fails half-way: the ID must not be used twice.
    records.set(record.operationId, started)
    this.write(started)
  }

  /**
   * Record the end of an operation. If the disk refuses, memory keeps the real
   * result and a restart falls back to "unknown", which is the safe reading.
   */
  finish(operationId: string, state: Exclude<GrokManageRecord['state'], 'started'>, result: GrokManageResult, unlocked = false): void {
    const record = this.load().get(operationId)
    if (!record) return
    Object.assign(record, { state, result, finishedAtMs: this.now(), ...(unlocked ? { unlocked } : {}) })
    try {
      this.write(record)
    } catch {
      /* see above */
    }
  }

  /** Throws if the release cannot be made durable. */
  unlock(records: readonly GrokManageRecord[]): void {
    for (const record of records) {
      this.write({ ...record, unlocked: true })
      record.unlocked = true
    }
  }
}
