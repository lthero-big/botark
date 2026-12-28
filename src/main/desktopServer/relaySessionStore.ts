import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { LocalExecutionBinding } from '@shared/desktopServerBridge'

export interface RelayOwnedSessionTuple {
  readonly hubId: string
  readonly accountId: string
  readonly conversationId: string
  readonly routeKey: string
  readonly providerSessionId: string
}

interface PersistedRelayOwnedSession extends RelayOwnedSessionTuple {
  readonly updatedAtMs: number
}

interface PersistedRelayStoreFile {
  readonly version: 1
  readonly sessions: readonly PersistedRelayOwnedSession[]
  readonly bindings: readonly LocalExecutionBinding[]
}

const DEFAULT_MAX_SESSIONS = 500
const STORE_FILENAME = 'relay-owned-sessions.json'

function normalizeId(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function isOpaqueId(value: string): boolean {
  return value.length > 0 && value.length <= 256 && !/[\r\n\0]/.test(value)
}

function tupleKey(tuple: RelayOwnedSessionTuple): string {
  return JSON.stringify([
    tuple.hubId,
    tuple.accountId,
    tuple.conversationId,
    tuple.routeKey,
    tuple.providerSessionId
  ])
}

/**
 * Persistent main-process whitelist for relay-owned isolated provider sessions and
 * local execution bindings.
 *
 * Security invariants:
 * - Stores ONLY opaque identifiers (`hubId`, `accountId`, `conversationId`, `routeKey`,
 *   `providerSessionId`, `localAccountId`, optional `selectedAgentId`).
 * - NEVER stores message text, cookies, tokens, or private keys.
 * - Strict 5-tuple lookup prevents injecting arbitrary pre-existing user session IDs
 *   (protecting local desktop DM history from cross-device session hijacking).
 * - Capacity-bounded with LRU eviction (`maxSessions`, default 500) and `0o600` atomic writes.
 */
export class RelaySessionStore {
  private readonly filePath: string | null
  private readonly maxSessions: number
  private readonly now: () => number
  private readonly sessions = new Map<string, PersistedRelayOwnedSession>()
  private readonly bindings = new Map<string, LocalExecutionBinding>()

  constructor(options: {
    readonly userDataDir?: string
    readonly filePath?: string
    readonly maxSessions?: number
    readonly now?: () => number
  } = {}) {
    this.filePath = options.filePath ?? (options.userDataDir ? join(options.userDataDir, STORE_FILENAME) : null)
    this.maxSessions = Math.max(16, Math.min(options.maxSessions ?? DEFAULT_MAX_SESSIONS, 5_000))
    this.now = options.now ?? Date.now
    this.loadFromDisk()
  }

  hasOwnedSession(raw: RelayOwnedSessionTuple): boolean {
    const tuple = this.normalizeTuple(raw)
    if (!tuple) return false
    const key = tupleKey(tuple)
    const hit = this.sessions.get(key)
    if (!hit) return false
    // Refresh LRU timestamp in memory on read hit
    this.sessions.delete(key)
    this.sessions.set(key, { ...hit, updatedAtMs: this.now() })
    return true
  }

  recordOwnedSession(raw: RelayOwnedSessionTuple): boolean {
    const tuple = this.normalizeTuple(raw)
    if (!tuple) return false
    const key = tupleKey(tuple)
    this.sessions.delete(key)
    this.sessions.set(key, { ...tuple, updatedAtMs: this.now() })
    this.evictOverflow()
    this.persistToDisk()
    return true
  }

  revokeRoute(routeKey: string): number {
    const target = normalizeId(routeKey)
    if (!target) return 0
    let removed = 0
    for (const [key, entry] of this.sessions) {
      if (entry.routeKey === target) {
        this.sessions.delete(key)
        removed += 1
      }
    }
    const deletedBinding = this.bindings.delete(target)
    if (removed > 0 || deletedBinding) this.persistToDisk()
    return removed
  }

  getBinding(routeKey: string): LocalExecutionBinding | undefined {
    return this.bindings.get(normalizeId(routeKey))
  }

  listBindings(): readonly LocalExecutionBinding[] {
    return [...this.bindings.values()]
  }

  setBindings(entries: readonly LocalExecutionBinding[], retainRouteKeys?: ReadonlySet<string>): void {
    for (const raw of entries) {
      const routeKey = normalizeId(raw.routeKey)
      const localAccountId = normalizeId(raw.localAccountId)
      const selectedAgentId = normalizeId(raw.selectedAgentId) || undefined
      if (!isOpaqueId(routeKey) || !isOpaqueId(localAccountId)) continue
      this.bindings.set(routeKey, {
        routeKey,
        localAccountId,
        ...(selectedAgentId ? { selectedAgentId } : {})
      })
    }
    if (retainRouteKeys) {
      for (const key of [...this.bindings.keys()]) {
        if (!retainRouteKeys.has(key)) this.bindings.delete(key)
      }
    }
    this.persistToDisk()
  }

  size(): number {
    return this.sessions.size
  }

  private normalizeTuple(raw: RelayOwnedSessionTuple): RelayOwnedSessionTuple | null {
    const hubId = normalizeId(raw.hubId)
    const accountId = normalizeId(raw.accountId)
    const conversationId = normalizeId(raw.conversationId)
    const routeKey = normalizeId(raw.routeKey)
    const providerSessionId = normalizeId(raw.providerSessionId)
    if (
      !isOpaqueId(hubId) ||
      !isOpaqueId(accountId) ||
      !isOpaqueId(conversationId) ||
      !isOpaqueId(routeKey) ||
      !isOpaqueId(providerSessionId)
    ) {
      return null
    }
    return { hubId, accountId, conversationId, routeKey, providerSessionId }
  }

  private evictOverflow(): void {
    if (this.sessions.size <= this.maxSessions) return
    const ordered = [...this.sessions.entries()].sort((a, b) => a[1].updatedAtMs - b[1].updatedAtMs)
    const toRemove = this.sessions.size - this.maxSessions
    for (let i = 0; i < toRemove; i += 1) {
      const entry = ordered[i]
      if (entry) this.sessions.delete(entry[0])
    }
  }

  private loadFromDisk(): void {
    if (!this.filePath || !existsSync(this.filePath)) return
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PersistedRelayStoreFile>
      if (!raw || raw.version !== 1) return
      if (Array.isArray(raw.sessions)) {
        for (const item of raw.sessions) {
          if (!item || typeof item !== 'object') continue
          const tuple = this.normalizeTuple(item as RelayOwnedSessionTuple)
          if (!tuple) continue
          const updatedAtMs =
            typeof (item as PersistedRelayOwnedSession).updatedAtMs === 'number' &&
            Number.isFinite((item as PersistedRelayOwnedSession).updatedAtMs)
              ? (item as PersistedRelayOwnedSession).updatedAtMs
              : this.now()
          this.sessions.set(tupleKey(tuple), { ...tuple, updatedAtMs })
        }
        this.evictOverflow()
      }
      if (Array.isArray(raw.bindings)) {
        for (const item of raw.bindings) {
          if (!item || typeof item !== 'object') continue
          const routeKey = normalizeId((item as LocalExecutionBinding).routeKey)
          const localAccountId = normalizeId((item as LocalExecutionBinding).localAccountId)
          const selectedAgentId = normalizeId((item as LocalExecutionBinding).selectedAgentId) || undefined
          if (!isOpaqueId(routeKey) || !isOpaqueId(localAccountId)) continue
          this.bindings.set(routeKey, {
            routeKey,
            localAccountId,
            ...(selectedAgentId ? { selectedAgentId } : {})
          })
        }
      }
    } catch {
      /* corrupt or unreadable store starts empty (fail-closed) */
    }
  }

  private persistToDisk(): void {
    if (!this.filePath) return
    try {
      const dir = dirname(this.filePath)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const payload: PersistedRelayStoreFile = {
        version: 1,
        sessions: [...this.sessions.values()],
        bindings: [...this.bindings.values()]
      }
      const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`
      writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, this.filePath)
      try {
        chmodSync(this.filePath, 0o600)
      } catch {
        /* ignore chmod failure on unsupported filesystems */
      }
    } catch {
      /* ignore best-effort disk persistence errors in restricted test sandboxes */
    }
  }
}
