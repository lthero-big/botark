import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { LocalExecutionBinding } from '@shared/desktopServerBridge'
import type { HubBotDirectoryItem } from '@shared/hub/types'

export type MainSessionGrantStatus = 'pending' | 'confirmed'

export interface MainSessionDirectDmGrant {
  readonly hubId: string
  readonly accountId: string
  readonly routeKey: string
  readonly providerId: 'grok'
  readonly localAccountId: string
  readonly agentId: string
  readonly authVersion: number
  readonly status: MainSessionGrantStatus
  readonly authorizedAtMs: number
  readonly authorizedByDeviceId: string
}

export interface PendingHubMainSessionRevoke {
  readonly hubId: string
  readonly accountId: string
  readonly routeKey: string
  /**
   * Authoritative Hub `mainSessionAuthVersion` observed when local revocation was recorded
   * (`RHEA-941 P1-E`). Reconcile may clear this pending revoke ONLY on explicit `PATCH false`
   * confirmation (`clearedHubRevokeRouteKeys`), bot removal/disablement, or a server snapshot
   * with `mainSessionDirectDmAuthorized !== true` AND `mainSessionAuthVersion > baseAuthVersion`.
   */
  readonly baseAuthVersion: number
  readonly updatedAtMs: number
}

interface PersistedMainSessionGrantsFile {
  readonly version: 1
  readonly grants: readonly MainSessionDirectDmGrant[]
  readonly pendingHubRevokes?: readonly PendingHubMainSessionRevoke[]
}

export interface MainSessionGrantMutationResult {
  readonly ok: boolean
  readonly grant?: MainSessionDirectDmGrant
  readonly errorCode?: string
  readonly errorMessage?: string
}

export interface MainSessionGrantReconcileResult {
  readonly confirmedRouteKeys: readonly string[]
  readonly revokedRouteKeys: readonly string[]
  readonly needsHubRevokeRouteKeys: readonly string[]
  readonly persistError?: string
}

const STORE_FILENAME = 'relay-main-session-grants.json'

function normalizeId(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function isOpaqueId(value: string): boolean {
  return value.length > 0 && value.length <= 256 && !/[\r\n\0]/.test(value)
}

function grantKey(hubId: string, accountId: string, routeKey: string): string {
  return JSON.stringify([hubId, accountId, routeKey])
}

/**
 * Companion persistent store (`relay-main-session-grants.json`, version 1, `0o600`) for
 * per-Bot explicit Grok official main-session cross-device direct DM grants.
 *
 * Security invariants (`RHEA-918 §6`, `RHEA-919 Risk ①/③ & P2`):
 * - Strictly separate from `relay-owned-sessions.json` (v1 named 5-tuple store remains untouched).
 * - Stores ONLY opaque identifiers + monotonic `authVersion` + `pending|confirmed` status;
 *   NEVER stores message text, cookies, tokens, or secrets.
 * - Enable write failure rolls back in-memory state and treats the bot as NOT authorized.
 * - Revoke write failure KEEPS in-memory denial (`inMemoryDenied`) and returns an explicit error.
 * - Monotonic `authVersion` + `pending -> confirmed` prevents stale Hub snapshots from deleting
 *   a newly written grant or resurrecting an offline-revoked grant.
 * - Desktop NEVER automatically enables Hub authorization based on this local file.
 */
export class RelayMainSessionGrantStore {
  private readonly filePath: string | null
  private readonly now: () => number
  private readonly grants = new Map<string, MainSessionDirectDmGrant>()
  private readonly pendingHubRevokes = new Map<string, PendingHubMainSessionRevoke>()
  private readonly inMemoryDenied = new Set<string>()
  private readonly writeFileImpl: (filePath: string, payload: PersistedMainSessionGrantsFile) => void

  constructor(options: {
    readonly userDataDir?: string
    readonly filePath?: string
    readonly now?: () => number
    readonly writeFileImpl?: (filePath: string, payload: PersistedMainSessionGrantsFile) => void
  } = {}) {
    this.filePath =
      options.filePath ?? (options.userDataDir ? join(options.userDataDir, STORE_FILENAME) : null)
    this.now = options.now ?? Date.now
    this.writeFileImpl = options.writeFileImpl ?? defaultAtomicWrite
    this.loadFromDisk()
  }

  getGrant(hubId: string, accountId: string, routeKey: string): MainSessionDirectDmGrant | undefined {
    const key = grantKey(normalizeId(hubId), normalizeId(accountId), normalizeId(routeKey))
    if (this.inMemoryDenied.has(key)) return undefined
    return this.grants.get(key)
  }

  hasGrantForRoute(hubId: string, accountId: string, routeKey: string): boolean {
    const grant = this.getGrant(hubId, accountId, routeKey)
    return Boolean(grant && grant.status === 'confirmed')
  }

  /**
   * Strict 6-tuple authorization check (`hubId`, `accountId`, `routeKey`, `providerId='grok'`,
   * `localAccountId`, non-empty `agentId`) with `status === 'confirmed'`.
   */
  hasAuthorizedMainSession(input: {
    readonly hubId: string
    readonly accountId: string
    readonly routeKey: string
    readonly localAccountId: string
    readonly agentId: string
  }): boolean {
    const hubId = normalizeId(input.hubId)
    const accountId = normalizeId(input.accountId)
    const routeKey = normalizeId(input.routeKey)
    const localAccountId = normalizeId(input.localAccountId)
    const agentId = normalizeId(input.agentId)
    if (!hubId || !accountId || !routeKey || !localAccountId || !agentId) return false
    const key = grantKey(hubId, accountId, routeKey)
    if (this.inMemoryDenied.has(key)) return false
    const grant = this.grants.get(key)
    if (!grant || grant.status !== 'confirmed') return false
    return (
      grant.providerId === 'grok' &&
      grant.localAccountId === localAccountId &&
      grant.agentId === agentId
    )
  }

  listGrantsForScope(hubId: string, accountId: string): readonly MainSessionDirectDmGrant[] {
    const cleanHub = normalizeId(hubId)
    const cleanAccount = normalizeId(accountId)
    const out: MainSessionDirectDmGrant[] = []
    for (const [key, grant] of this.grants) {
      if (this.inMemoryDenied.has(key)) continue
      if (grant.hubId === cleanHub && grant.accountId === cleanAccount) {
        out.push(grant)
      }
    }
    return out
  }

  /**
   * Step 1 of enabling (`pending -> confirmed`): writes a `pending` grant to disk BEFORE
   * calling Hub PATCH. Rejects empty `agentId` (`Risk ③`) and rolls back on disk write failure.
   */
  beginGrant(input: {
    readonly hubId: string
    readonly accountId: string
    readonly routeKey: string
    readonly localAccountId: string
    readonly agentId: string
    readonly expectedBaseVersion?: number
    readonly authorizedByDeviceId: string
  }): MainSessionGrantMutationResult {
    const hubId = normalizeId(input.hubId)
    const accountId = normalizeId(input.accountId)
    const routeKey = normalizeId(input.routeKey)
    const localAccountId = normalizeId(input.localAccountId)
    const agentId = normalizeId(input.agentId)
    const authorizedByDeviceId = normalizeId(input.authorizedByDeviceId)

    if (!isOpaqueId(hubId) || !isOpaqueId(accountId) || !isOpaqueId(routeKey) || !isOpaqueId(localAccountId)) {
      return {
        ok: false,
        errorCode: 'INVALID_GRANT_INPUT',
        errorMessage: 'Missing required opaque identifiers for main-session grant.'
      }
    }
    if (!isOpaqueId(agentId)) {
      return {
        ok: false,
        errorCode: 'MAIN_SESSION_AGENT_MISMATCH',
        errorMessage: 'Grok agentId is empty; cannot authorize main-session direct DM without a bound agent.'
      }
    }
    if (!isOpaqueId(authorizedByDeviceId)) {
      return {
        ok: false,
        errorCode: 'INVALID_DEVICE_ID',
        errorMessage: 'Missing bound desktop deviceId for main-session grant.'
      }
    }
    const parts = routeKey.split('::')
    if (parts.length !== 4 || parts[0] !== hubId || parts[1] !== 'grok' || parts[2] !== accountId) {
      return {
        ok: false,
        errorCode: 'INVALID_ROUTE_KEY',
        errorMessage: 'Main-session grant routeKey must match (hubId, grok, accountId, botId).'
      }
    }

    const key = grantKey(hubId, accountId, routeKey)
    const prev = this.grants.get(key)
    const wasDenied = this.inMemoryDenied.has(key)
    const baseVersion =
      typeof input.expectedBaseVersion === 'number' && Number.isFinite(input.expectedBaseVersion) && input.expectedBaseVersion >= 0
        ? Math.floor(input.expectedBaseVersion)
        : prev?.authVersion ?? 0
    const next: MainSessionDirectDmGrant = {
      hubId,
      accountId,
      routeKey,
      providerId: 'grok',
      localAccountId,
      agentId,
      authVersion: Math.max(baseVersion, prev?.authVersion ?? 0),
      status: 'pending',
      authorizedAtMs: this.now(),
      authorizedByDeviceId
    }

    this.inMemoryDenied.delete(key)
    this.grants.set(key, next)
    try {
      this.persistToDisk()
      return { ok: true, grant: next }
    } catch (error) {
      // Enable write failure => rollback and treat as NOT authorized (`RHEA-919 P2`).
      this.grants.delete(key)
      if (prev) this.grants.set(key, prev)
      if (wasDenied) this.inMemoryDenied.add(key)
      return {
        ok: false,
        errorCode: 'GRANT_PERSIST_FAILED',
        errorMessage: error instanceof Error ? error.message : 'Failed to persist local main-session grant.'
      }
    }
  }

  /**
   * Step 2 of enabling: promotes a `pending` (or existing) grant to `confirmed` with Hub's
   * authoritative monotonic `authVersion`. Rolls back on disk write failure.
   */
  confirmGrant(input: {
    readonly hubId: string
    readonly accountId: string
    readonly routeKey: string
    readonly authVersion: number
  }): MainSessionGrantMutationResult {
    const hubId = normalizeId(input.hubId)
    const accountId = normalizeId(input.accountId)
    const routeKey = normalizeId(input.routeKey)
    const key = grantKey(hubId, accountId, routeKey)
    const prev = this.grants.get(key)
    if (!prev || this.inMemoryDenied.has(key)) {
      return {
        ok: false,
        errorCode: 'GRANT_NOT_FOUND',
        errorMessage: 'No pending local main-session grant found to confirm.'
      }
    }
    const version =
      typeof input.authVersion === 'number' && Number.isFinite(input.authVersion) && input.authVersion >= 0
        ? Math.floor(input.authVersion)
        : prev.authVersion
    if (version < prev.authVersion) {
      return {
        ok: false,
        errorCode: 'STALE_AUTH_VERSION',
        errorMessage: 'Cannot confirm grant with an authVersion older than the local record.'
      }
    }
    const next: MainSessionDirectDmGrant = {
      ...prev,
      authVersion: version,
      status: 'confirmed',
      authorizedAtMs: this.now()
    }
    this.grants.set(key, next)
    // RHEA-941 P2 #6: Re-authorizing this Bot MUST clear any stale pending Hub revoke so the
    // next reconcile pass does not silently turn off the newly confirmed grant!
    const prevPendingRevoke = this.pendingHubRevokes.get(key)
    this.pendingHubRevokes.delete(key)
    try {
      this.persistToDisk()
      return { ok: true, grant: next }
    } catch (error) {
      // Enable confirm write failure => rollback to NOT authorized (`RHEA-919 P2`).
      this.grants.delete(key)
      if (prevPendingRevoke) this.pendingHubRevokes.set(key, prevPendingRevoke)
      return {
        ok: false,
        errorCode: 'GRANT_PERSIST_FAILED',
        errorMessage: error instanceof Error ? error.message : 'Failed to persist confirmed grant.'
      }
    }
  }

  /**
   * Revokes a local grant. On disk write failure, KEEPS the in-memory denial so this process
   * will NEVER authorize the route again, and returns `{ ok: false, errorCode: 'REVOKE_PERSIST_FAILED' }`.
   *
   * `RHEA-940 P2-2`: If the route is already in `inMemoryDenied` (previous disk write failed),
   * calling `revokeGrant` again MUST re-attempt `persistToDisk()` and ONLY clear `inMemoryDenied`
   * after the disk write succeeds so a restart cannot resurrect the old grant.
   *
   * `RHEA-940 P1-E`: When `options.markPendingHubRevoke` is true, also persists a pending Hub
   * revocation entry so reconnect/reconcile automatically retries Hub `PATCH false`.
   */
  revokeGrant(
    hubId: string,
    accountId: string,
    routeKey: string,
    options?: {
      readonly markPendingHubRevoke?: boolean
      readonly baseAuthVersion?: number
      readonly clearPendingHubRevoke?: boolean
    }
  ): MainSessionGrantMutationResult {
    const cleanHub = normalizeId(hubId)
    const cleanAccount = normalizeId(accountId)
    const cleanRoute = normalizeId(routeKey)
    if (!cleanHub || !cleanAccount || !cleanRoute) {
      return { ok: false, errorCode: 'INVALID_GRANT_INPUT', errorMessage: 'Missing identifiers.' }
    }
    const key = grantKey(cleanHub, cleanAccount, cleanRoute)
    const prevGrant = this.grants.get(key)
    const existed = this.grants.delete(key)
    const wasDeniedInMemory = this.inMemoryDenied.has(key)
    this.inMemoryDenied.add(key)

    let pendingChanged = false
    if (options?.clearPendingHubRevoke) {
      if (this.pendingHubRevokes.delete(key)) pendingChanged = true
    } else if (options?.markPendingHubRevoke) {
      const prevPending = this.pendingHubRevokes.get(key)
      const suppliedBase =
        typeof options.baseAuthVersion === 'number' && Number.isFinite(options.baseAuthVersion) && options.baseAuthVersion >= 0
          ? Math.floor(options.baseAuthVersion)
          : 0
      const baseAuthVersion = Math.max(
        prevGrant?.authVersion ?? 0,
        prevPending?.baseAuthVersion ?? 0,
        suppliedBase
      )
      this.pendingHubRevokes.set(key, {
        hubId: cleanHub,
        accountId: cleanAccount,
        routeKey: cleanRoute,
        baseAuthVersion,
        updatedAtMs: this.now()
      })
      pendingChanged = true
    }

    if (!existed && !wasDeniedInMemory && !pendingChanged) {
      this.inMemoryDenied.delete(key)
      return { ok: true }
    }
    try {
      this.persistToDisk()
      this.inMemoryDenied.delete(key)
      return { ok: true }
    } catch (error) {
      // Keep `inMemoryDenied` latched so revocation stays enforced in memory!
      return {
        ok: false,
        errorCode: 'REVOKE_PERSIST_FAILED',
        errorMessage: error instanceof Error ? error.message : 'Failed to persist local grant revocation.'
      }
    }
  }

  listPendingHubRevokesForScope(hubId: string, accountId: string): readonly PendingHubMainSessionRevoke[] {
    const cleanHub = normalizeId(hubId)
    const cleanAccount = normalizeId(accountId)
    const out: PendingHubMainSessionRevoke[] = []
    for (const item of this.pendingHubRevokes.values()) {
      if (item.hubId === cleanHub && item.accountId === cleanAccount) {
        out.push(item)
      }
    }
    return out
  }

  clearPendingHubRevoke(hubId: string, accountId: string, routeKey: string): MainSessionGrantMutationResult {
    const cleanHub = normalizeId(hubId)
    const cleanAccount = normalizeId(accountId)
    const cleanRoute = normalizeId(routeKey)
    if (!cleanHub || !cleanAccount || !cleanRoute) {
      return { ok: false, errorCode: 'INVALID_GRANT_INPUT', errorMessage: 'Missing identifiers.' }
    }
    const key = grantKey(cleanHub, cleanAccount, cleanRoute)
    if (!this.pendingHubRevokes.has(key)) return { ok: true }
    const prev = this.pendingHubRevokes.get(key)!
    this.pendingHubRevokes.delete(key)
    try {
      this.persistToDisk()
      return { ok: true }
    } catch (error) {
      this.pendingHubRevokes.set(key, prev)
      return {
        ok: false,
        errorCode: 'REVOKE_PERSIST_FAILED',
        errorMessage: error instanceof Error ? error.message : 'Failed to persist pending revoke cleanup.'
      }
    }
  }

  /**
   * Clears all grants belonging to `(hubId, accountId)` (used on `clearSession` / logout).
   */
  revokeScope(hubId: string, accountId: string): MainSessionGrantMutationResult {
    const cleanHub = normalizeId(hubId)
    const cleanAccount = normalizeId(accountId)
    const removedKeys: string[] = []
    for (const [key, grant] of [...this.grants.entries()]) {
      if (grant.hubId === cleanHub && grant.accountId === cleanAccount) {
        this.grants.delete(key)
        this.inMemoryDenied.add(key)
        removedKeys.push(key)
      }
    }
    if (removedKeys.length === 0) return { ok: true }
    try {
      this.persistToDisk()
      for (const k of removedKeys) this.inMemoryDenied.delete(k)
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        errorCode: 'REVOKE_PERSIST_FAILED',
        errorMessage: error instanceof Error ? error.message : 'Failed to persist scope revocation.'
      }
    }
  }

  /**
   * Reconciles local grants against an authoritative Hub directory snapshot and current
   * main-process local bindings (`RHEA-919 Risk ① & Risk ③`).
   *
   * Rules:
   * - Only reconciles against Hub snapshots whose `mainSessionAuthVersion >= grant.authVersion`
   *   (unless the bot was removed/disabled/switched to `shared_workspace`, which always revokes).
   * - Pending grants are not stripped by stale snapshots (`hubVersion <= grant.authVersion`),
   *   and desktop NEVER auto-PATCHes Hub `true` from local state.
   * - If the bot's local binding changed `localAccountId`, changed `selectedAgentId`, or deleted
   *   its agent (`selectedAgentId` empty), revokes locally AND reports the `routeKey` in
   *   `needsHubRevokeRouteKeys` so desktop immediately revokes on Hub as well.
   */
  reconcileWithHubSnapshot(input: {
    readonly hubId: string
    readonly accountId: string
    readonly hubBots: readonly HubBotDirectoryItem[]
    readonly localBindingsByRouteKey: ReadonlyMap<string, LocalExecutionBinding>
    readonly clearedHubRevokeRouteKeys?: readonly string[]
  }): MainSessionGrantReconcileResult {
    const hubId = normalizeId(input.hubId)
    const accountId = normalizeId(input.accountId)
    const hubByRoute = new Map<string, HubBotDirectoryItem>()
    for (const bot of input.hubBots) {
      if (bot.route.hubId === hubId && bot.route.accountId === accountId) {
        hubByRoute.set(bot.routeKey, bot)
      }
    }

    const confirmedRouteKeys: string[] = []
    const revokedRouteKeys: string[] = []
    const needsHubRevokeRouteKeys: string[] = []
    let dirty = false

    if (Array.isArray(input.clearedHubRevokeRouteKeys)) {
      for (const rawKey of input.clearedHubRevokeRouteKeys) {
        const cleanRoute = normalizeId(rawKey)
        if (!cleanRoute) continue
        if (this.pendingHubRevokes.delete(grantKey(hubId, accountId, cleanRoute))) {
          dirty = true
        }
      }
    }

    // Reconcile persisted pending Hub revokes first (`RHEA-940 P1-E` / `RHEA-941 P1-E` & `P2-3`):
    // NEVER clear a pending revoke based on a stale or optimistic `authorized === false` snapshot!
    // Clear ONLY when:
    //   1. `clearedHubRevokeRouteKeys` confirmed real `PATCH false` success (handled above), OR
    //   2. the bot is deleted/disabled on Hub, OR
    //   3. Hub reports `mainSessionDirectDmAuthorized !== true` at a STRICTLY HIGHER
    //      `mainSessionAuthVersion > pending.baseAuthVersion`.
    for (const [key, pending] of [...this.pendingHubRevokes.entries()]) {
      if (pending.hubId !== hubId || pending.accountId !== accountId) continue
      const hubBot = hubByRoute.get(pending.routeKey)
      const hubVersion =
        typeof hubBot?.mainSessionAuthVersion === 'number' && Number.isFinite(hubBot.mainSessionAuthVersion)
          ? Math.floor(hubBot.mainSessionAuthVersion)
          : 0
      const confirmedByServerDeletion = !hubBot || !hubBot.enabled
      const confirmedByNewerVersion =
        Boolean(hubBot) &&
        hubBot!.mainSessionDirectDmAuthorized !== true &&
        hubVersion > pending.baseAuthVersion
      if (confirmedByServerDeletion || confirmedByNewerVersion) {
        this.pendingHubRevokes.delete(key)
        dirty = true
      } else if (!needsHubRevokeRouteKeys.includes(pending.routeKey)) {
        needsHubRevokeRouteKeys.push(pending.routeKey)
      }
    }

    for (const [key, grant] of [...this.grants.entries()]) {
      if (grant.hubId !== hubId || grant.accountId !== accountId) continue
      if (this.inMemoryDenied.has(key)) continue

      const binding = input.localBindingsByRouteKey.get(grant.routeKey)
      const currentAgentId = normalizeId(binding?.selectedAgentId)
      const currentLocalAccountId = normalizeId(binding?.localAccountId)
      const bindingChanged =
        !binding ||
        currentLocalAccountId !== grant.localAccountId ||
        !currentAgentId ||
        currentAgentId !== grant.agentId

      const hubBot = hubByRoute.get(grant.routeKey)
      const hubVersion =
        typeof hubBot?.mainSessionAuthVersion === 'number' && Number.isFinite(hubBot.mainSessionAuthVersion)
          ? Math.floor(hubBot.mainSessionAuthVersion)
          : 0

      if (bindingChanged) {
        this.grants.delete(key)
        this.inMemoryDenied.add(key)
        revokedRouteKeys.push(grant.routeKey)
        if (hubBot?.mainSessionDirectDmAuthorized) {
          this.pendingHubRevokes.set(key, {
            hubId,
            accountId,
            routeKey: grant.routeKey,
            baseAuthVersion: Math.max(grant.authVersion, hubVersion),
            updatedAtMs: this.now()
          })
          if (!needsHubRevokeRouteKeys.includes(grant.routeKey)) {
            needsHubRevokeRouteKeys.push(grant.routeKey)
          }
        }
        dirty = true
        continue
      }

      if (!hubBot || !hubBot.enabled || hubBot.visibilityScope !== 'owner_only') {
        if (grant.status === 'confirmed' || (hubBot && (!hubBot.enabled || hubBot.visibilityScope !== 'owner_only'))) {
          this.grants.delete(key)
          this.inMemoryDenied.add(key)
          revokedRouteKeys.push(grant.routeKey)
          dirty = true
        }
        continue
      }

      if (grant.status === 'pending') {
        // Only promote if Hub already moved to a newer version and confirms true;
        // never let a stale pre-PATCH snapshot erase an in-flight pending grant.
        if (hubBot.mainSessionDirectDmAuthorized === true && hubVersion > grant.authVersion) {
          this.grants.set(key, {
            ...grant,
            authVersion: hubVersion,
            status: 'confirmed'
          })
          confirmedRouteKeys.push(grant.routeKey)
          dirty = true
        }
        continue
      }

      // Confirmed local grant: only reconcile on same-or-newer Hub version (`Risk ①`).
      if (hubVersion < grant.authVersion) {
        confirmedRouteKeys.push(grant.routeKey)
        continue
      }

      if (hubBot.mainSessionDirectDmAuthorized !== true) {
        // Authoritative Hub revocation (including offline revocation on Web/Android).
        this.grants.delete(key)
        this.inMemoryDenied.add(key)
        revokedRouteKeys.push(grant.routeKey)
        dirty = true
        continue
      }

      if (hubVersion > grant.authVersion) {
        this.grants.set(key, { ...grant, authVersion: hubVersion })
        dirty = true
      }
      confirmedRouteKeys.push(grant.routeKey)
    }

    // Also catch any Hub-authorized Grok bot whose local binding disappeared even if local grant was absent.
    for (const bot of hubByRoute.values()) {
      if (bot.providerId !== 'grok' || !bot.mainSessionDirectDmAuthorized) continue
      const binding = input.localBindingsByRouteKey.get(bot.routeKey)
      if (binding && !normalizeId(binding.selectedAgentId)) {
        const key = grantKey(hubId, accountId, bot.routeKey)
        const hubVersion =
          typeof bot.mainSessionAuthVersion === 'number' && Number.isFinite(bot.mainSessionAuthVersion)
            ? Math.floor(bot.mainSessionAuthVersion)
            : 0
        if (!this.pendingHubRevokes.has(key)) {
          this.pendingHubRevokes.set(key, {
            hubId,
            accountId,
            routeKey: bot.routeKey,
            baseAuthVersion: hubVersion,
            updatedAtMs: this.now()
          })
          dirty = true
        }
        if (!needsHubRevokeRouteKeys.includes(bot.routeKey)) {
          needsHubRevokeRouteKeys.push(bot.routeKey)
        }
      }
    }

    let persistError: string | undefined
    if (dirty) {
      try {
        this.persistToDisk()
        for (const rk of revokedRouteKeys) {
          this.inMemoryDenied.delete(grantKey(hubId, accountId, rk))
        }
      } catch (error) {
        persistError = error instanceof Error ? error.message : 'Failed to persist reconciled main-session grants.'
      }
    }

    return {
      confirmedRouteKeys,
      revokedRouteKeys,
      needsHubRevokeRouteKeys,
      ...(persistError ? { persistError } : {})
    }
  }

  private loadFromDisk(): void {
    if (!this.filePath || !existsSync(this.filePath)) return
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PersistedMainSessionGrantsFile>
      if (!raw || raw.version !== 1 || !Array.isArray(raw.grants)) return
      for (const item of raw.grants) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Partial<MainSessionDirectDmGrant>
        const hubId = normalizeId(rec.hubId)
        const accountId = normalizeId(rec.accountId)
        const routeKey = normalizeId(rec.routeKey)
        const localAccountId = normalizeId(rec.localAccountId)
        const agentId = normalizeId(rec.agentId)
        const authorizedByDeviceId = normalizeId(rec.authorizedByDeviceId)
        const status = rec.status === 'confirmed' || rec.status === 'pending' ? rec.status : null
        const authVersion =
          typeof rec.authVersion === 'number' && Number.isFinite(rec.authVersion) && rec.authVersion >= 0
            ? Math.floor(rec.authVersion)
            : -1
        if (
          rec.providerId !== 'grok' ||
          !status ||
          authVersion < 0 ||
          !isOpaqueId(hubId) ||
          !isOpaqueId(accountId) ||
          !isOpaqueId(routeKey) ||
          !isOpaqueId(localAccountId) ||
          !isOpaqueId(agentId) ||
          !isOpaqueId(authorizedByDeviceId)
        ) {
          continue
        }
        const parts = routeKey.split('::')
        if (parts.length !== 4 || parts[0] !== hubId || parts[1] !== 'grok' || parts[2] !== accountId) {
          continue
        }
        this.grants.set(grantKey(hubId, accountId, routeKey), {
          hubId,
          accountId,
          routeKey,
          providerId: 'grok',
          localAccountId,
          agentId,
          authVersion,
          status,
          authorizedAtMs:
            typeof rec.authorizedAtMs === 'number' && Number.isFinite(rec.authorizedAtMs)
              ? rec.authorizedAtMs
              : this.now(),
          authorizedByDeviceId
        })
      }
      if (Array.isArray(raw.pendingHubRevokes)) {
        for (const item of raw.pendingHubRevokes) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Partial<PendingHubMainSessionRevoke>
          const hubId = normalizeId(rec.hubId)
          const accountId = normalizeId(rec.accountId)
          const routeKey = normalizeId(rec.routeKey)
          if (!isOpaqueId(hubId) || !isOpaqueId(accountId) || !isOpaqueId(routeKey)) continue
          const parts = routeKey.split('::')
          if (parts.length !== 4 || parts[0] !== hubId || parts[1] !== 'grok' || parts[2] !== accountId) {
            continue
          }
          const baseAuthVersion =
            typeof rec.baseAuthVersion === 'number' && Number.isFinite(rec.baseAuthVersion) && rec.baseAuthVersion >= 0
              ? Math.floor(rec.baseAuthVersion)
              : 0
          this.pendingHubRevokes.set(grantKey(hubId, accountId, routeKey), {
            hubId,
            accountId,
            routeKey,
            baseAuthVersion,
            updatedAtMs:
              typeof rec.updatedAtMs === 'number' && Number.isFinite(rec.updatedAtMs)
                ? rec.updatedAtMs
                : this.now()
          })
        }
      }
    } catch {
      /* corrupt or unreadable store starts empty (fail-closed) */
    }
  }

  private persistToDisk(): void {
    if (!this.filePath) return
    const pendingList = [...this.pendingHubRevokes.values()]
    const payload: PersistedMainSessionGrantsFile = {
      version: 1,
      grants: [...this.grants.values()],
      ...(pendingList.length > 0 ? { pendingHubRevokes: pendingList } : {})
    }
    this.writeFileImpl(this.filePath, payload)
  }
}

function defaultAtomicWrite(filePath: string, payload: PersistedMainSessionGrantsFile): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, filePath)
  try {
    chmodSync(filePath, 0o600)
  } catch {
    /* ignore chmod failure on unsupported filesystems */
  }
}
