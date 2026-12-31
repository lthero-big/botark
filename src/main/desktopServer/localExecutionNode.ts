import { containsLocalSecret } from '@shared/hub/localCredential'
import type { LocalNodeCollabJobLease } from '@shared/hub/botAvailability'
import { sanitizeRelayFailureReason, type RelayFailureReasonCode } from '@shared/hub/relayFailureReasons'
import { formatBotRouteKey } from '@shared/hub/types'
import { existsSync, realpathSync } from 'node:fs'
import { hostname } from 'node:os'
import { resolve } from 'node:path'
import { assertPathWithinAuthorizedRoots } from '../ipcSecurityGuard'
import {
  makeHubAccountNamespace,
  type ExecutionNodeOnlineStatus,
  type HubExecutionNodeStatus
} from '@shared/hub/types'
import type {
  DesktopExecutionNodeConfigInput,
  DesktopExecutionNodeStatusView
} from '@shared/desktopServerBridge'
import {
  DesktopHubTransportError,
  fetchCollabJobState,
  postExecutionNodeStatus,
  postCollabJob,
  type PostExecutionNodeStatusParams,
  type PostExecutionNodeStatusResult
} from './hubTransport'
import type { DesktopServerProfileStore } from './serverProfileStore'

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
const MIN_HEARTBEAT_INTERVAL_MS = 5_000
const MAX_HEARTBEAT_INTERVAL_MS = 300_000

function sameKeys(left: readonly string[] = [], right: readonly string[] = []): boolean {
  const a = new Set(left)
  const b = new Set(right)
  return a.size === b.size && [...a].every(key => b.has(key))
}

function mapNodePlatform(platform: NodeJS.Platform): 'mac' | 'windows' | 'linux' {
  if (platform === 'darwin') return 'mac'
  if (platform === 'win32') return 'windows'
  return 'linux'
}

export interface LocalExecutionNodeManagerOptions {
  readonly relay?: LocalRelayWorker
  readonly onManageFlag?: ManageFlagListener
  readonly store: DesktopServerProfileStore
  readonly nodeId?: string
  readonly displayName?: string
  readonly platform?: 'mac' | 'windows' | 'linux'
  readonly postStatus?: (params: PostExecutionNodeStatusParams) => Promise<PostExecutionNodeStatusResult>
  readonly now?: () => number
}

/**
 * Desktop Local Execution Node lifecycle manager.
 *
 * Registers this desktop instance as an explicit Hub execution node, maintains periodic
 * heartbeats via `POST /api/hub/v1/nodes/status`, and emits explicit `offline` notifications
 * when switching Hubs or quitting the app. Completely independent of legacy LAN QR sync.
 */
/**
 * What the Hub said about management in an answer this node gets anyway: whether something is
 * waiting, `undefined` if the Hub does not offer it, `'lost'` if it could not be reached.
 */
export type ManageFlagListener = (hubId: string, accountId: string, flag: boolean | undefined | 'lost') => void

export class LocalExecutionNodeManager {
  private readonly relay?: LocalRelayWorker
  private readonly onManageFlag?: ManageFlagListener
  private readonly store: DesktopServerProfileStore
  private readonly postStatus: (params: PostExecutionNodeStatusParams) => Promise<PostExecutionNodeStatusResult>
  private readonly now: () => number
  private readonly listeners = new Set<(status: DesktopExecutionNodeStatusView) => void>()

  private enabled = false
  private hubId: string | null = null
  private accountId: string | null = null
  private nodeId: string
  private displayName: string
  private readonly platform: 'mac' | 'windows' | 'linux'
  private catalogBotKeys: string[] = []
  private exposedBotKeys: string[] = []
  private directDmBotKeys: string[] = []
  private mainSessionDirectDmBotKeys: string[] = []
  private authorizedWorkspaceRoots: string[] = []
  private heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS
  private status: ExecutionNodeOnlineStatus = 'offline'
  private lastHeartbeatAtMs: number | null = null
  private lastReportedNode: HubExecutionNodeStatus | undefined
  private offlineReason: string | undefined = 'not_configured'
  private lastErrorCode: string | undefined
  private lastErrorMessage: string | undefined
  private timer: ReturnType<typeof setInterval> | null = null
  private inFlight: Promise<DesktopExecutionNodeStatusView> | null = null

  constructor(options: LocalExecutionNodeManagerOptions) {
    this.relay = options.relay
    this.onManageFlag = options.onManageFlag
    if (this.relay) this.relay.onManageFlag = options.onManageFlag
    this.store = options.store
    this.postStatus = options.postStatus ?? postExecutionNodeStatus
    this.now = options.now ?? Date.now
    this.platform = options.platform ?? mapNodePlatform(process.platform)
    const host = hostname().replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 32) || 'desktop'
    this.nodeId = options.nodeId?.trim() || `desktop-node-${host}`
    this.displayName = options.displayName?.trim() || `Desktop (${host})`
  }

  getStatus(): DesktopExecutionNodeStatusView {
    const namespaceKey =
      this.hubId && this.accountId ? makeHubAccountNamespace(this.hubId, this.accountId) : null
    return {
      enabled: this.enabled,
      hubId: this.hubId,
      accountId: this.accountId,
      namespaceKey,
      nodeId: this.nodeId,
      displayName: this.displayName,
      platform: this.platform,
      status: this.status,
      catalogBotKeys: [...this.catalogBotKeys],
      exposedBotKeys: [...this.exposedBotKeys],
      directDmBotKeys: [...this.directDmBotKeys],
      mainSessionDirectDmBotKeys: [...this.mainSessionDirectDmBotKeys],
      authorizedWorkspaceRoots: [...this.authorizedWorkspaceRoots],
      relayActive: Boolean(this.relay?.isRunning()),
      lastHeartbeatAtMs: this.lastHeartbeatAtMs,
      ...(this.lastReportedNode ? { lastReportedNode: { ...this.lastReportedNode } } : {}),
      ...(this.offlineReason ? { offlineReason: this.offlineReason } : {}),
      ...(this.lastErrorCode ? { lastErrorCode: this.lastErrorCode } : {}),
      ...(this.lastErrorMessage ? { lastErrorMessage: this.lastErrorMessage } : {}),
      legacyLanIndependent: true
    }
  }

  onStatusChanged(listener: (status: DesktopExecutionNodeStatusView) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    const snapshot = this.getStatus()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        /* isolate listener failures */
      }
    }
  }

  private clearTimer(): void {
    this.relay?.stop()
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private scheduleTimer(): void {
    // Replacing a heartbeat timer must not terminate unrelated active leases.
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (!this.enabled || !this.hubId || !this.accountId) return
    this.timer = setInterval(() => {
      void this.heartbeatNow().catch(() => undefined)
    }, this.heartbeatIntervalMs)
    this.timer.unref?.()
  }

  async configure(input: DesktopExecutionNodeConfigInput): Promise<DesktopExecutionNodeStatusView> {
    const nextHubId = input.hubId.trim()
    const nextAccountId = input.accountId.trim()
    makeHubAccountNamespace(nextHubId, nextAccountId)

    const switchingTarget =
      this.enabled &&
      this.status === 'online' &&
      this.hubId &&
      this.accountId &&
      (this.hubId !== nextHubId || this.accountId !== nextAccountId)

    if (switchingTarget) {
      await this.setOffline('switched_hub_target')
    }

    const oldNode = this.nodeId
    const oldRoots = this.authorizedWorkspaceRoots
    const oldExposed = this.exposedBotKeys
    const oldDirect = this.directDmBotKeys
    const oldMain = this.mainSessionDirectDmBotKeys
    const targetChanged = this.hubId !== nextHubId || this.accountId !== nextAccountId
    this.hubId = nextHubId
    this.accountId = nextAccountId
    if (input.nodeId?.trim()) this.nodeId = input.nodeId.trim()
    if (input.displayName?.trim()) this.displayName = input.displayName.trim()
    this.catalogBotKeys = [...new Set(input.catalogBotKeys ?? input.exposedBotKeys ?? [])]
    if (Array.isArray(input.exposedBotKeys)) {
      this.exposedBotKeys = Array.from(
        new Set(input.exposedBotKeys.map((k) => k.trim()).filter(Boolean))
      )
    }
    if (Array.isArray(input.directDmBotKeys)) {
      this.directDmBotKeys = Array.from(
        new Set(input.directDmBotKeys.map((k) => k.trim()).filter(Boolean))
      )
    }
    if (Array.isArray(input.mainSessionDirectDmBotKeys)) {
      this.mainSessionDirectDmBotKeys = Array.from(
        new Set(input.mainSessionDirectDmBotKeys.map((k) => k.trim()).filter(Boolean))
      )
    }
    if (Array.isArray(input.authorizedWorkspaceRoots)) {
      const canonicalRoots: string[] = []
      for (const rawRoot of input.authorizedWorkspaceRoots) {
        if (typeof rawRoot !== 'string' || !rawRoot.trim() || rawRoot.includes('\0')) continue
        const resolvedRoot = resolve(rawRoot.trim())
        if (!existsSync(resolvedRoot)) continue
        try {
          canonicalRoots.push(realpathSync(resolvedRoot))
        } catch {
          /* ignore unreadable roots (fail-closed) */
        }
      }
      this.authorizedWorkspaceRoots = Array.from(new Set(canonicalRoots))
    }
    if (typeof input.heartbeatIntervalMs === 'number' && Number.isFinite(input.heartbeatIntervalMs)) {
      this.heartbeatIntervalMs = Math.max(
        MIN_HEARTBEAT_INTERVAL_MS,
        Math.min(Math.round(input.heartbeatIntervalMs), MAX_HEARTBEAT_INTERVAL_MS)
      )
    }
    this.enabled = input.enabled !== false

    if (!this.enabled) {
      this.clearTimer()
      return this.setOffline('disabled_by_user')
    }

    if (targetChanged || oldNode !== this.nodeId || !sameKeys(oldRoots, this.authorizedWorkspaceRoots)) {
      this.relay?.stop()
    } else {
      // P1-10 & RHEA-941 P2 #7: Removing a Main-session bot during `configure` (e.g., temporary
      // account non-readiness, NOT explicit user revocation) stops waiting locally WITHOUT sending
      // an upstream `InterruptGrokBotAgentRun`. Explicit revocation uses `revokeMainSessionBotRoute`.
      const nextMainSet = new Set(this.mainSessionDirectDmBotKeys)
      for (const prevKey of oldMain) {
        if (!nextMainSet.has(prevKey)) {
          this.relay?.abortRoute(prevKey, 'main_session_key_removed')
        }
      }
      if (
        !sameKeys(oldExposed, this.exposedBotKeys) ||
        !sameKeys(oldDirect, this.directDmBotKeys) ||
        !sameKeys(oldMain, this.mainSessionDirectDmBotKeys)
      ) {
        // Only resume claiming after the Hub confirms the new grants.
        this.relay?.pauseClaims()
      }
    }
    this.inFlight = null
    this.scheduleTimer()
    return this.heartbeatNow()
  }

  /** P1-10: Per-bot revocation aborts ONLY the target route's in-flight jobs without stopping other bots. */
  revokeMainSessionBotRoute(routeKey: string, reason = 'main_session_revoked'): void {
    const clean = routeKey.trim()
    if (!clean) return
    const nextMain = this.mainSessionDirectDmBotKeys.filter((k) => k !== clean)
    const changed = nextMain.length !== this.mainSessionDirectDmBotKeys.length
    this.mainSessionDirectDmBotKeys = nextMain
    this.relay?.abortRoute(clean, reason)
    if (changed) {
      this.relay?.updateMainSessionKeys(nextMain)
      this.emit()
      if (this.enabled && this.status === 'online') {
        void this.heartbeatNow().catch(() => undefined)
      }
    }
  }

  /**
   * Fail-closed workspace boundary check for local execution node operations.
   * Rejects when node is offline/unconfigured, when no authorized roots exist,
   * or when realpath/symlink resolution escapes authorized roots.
   */
  assertAuthorizedWorkspacePath(
    candidatePath: string
  ): { readonly resolvedPath: string; readonly matchedRoot: string } {
    if (!this.enabled || this.status !== 'online') {
      throw new Error('Local execution node is offline or disabled (fail-closed).')
    }
    return assertPathWithinAuthorizedRoots(candidatePath, this.authorizedWorkspaceRoots)
  }

  heartbeatNow(): Promise<DesktopExecutionNodeStatusView> {
    if (this.inFlight) return this.inFlight
    const task = this.reportStatus('online').finally(() => {
      if (this.inFlight === task) this.inFlight = null
    })
    this.inFlight = task
    return task
  }

  /** Wake a local relay waiting for its short-response fallback timer. */
  wakeRelayNow(): boolean {
    if (!this.enabled || this.status !== 'online' || !this.relay) return false
    return this.relay.wakeNow()
  }

  async setOffline(reason = 'desktop_offline'): Promise<DesktopExecutionNodeStatusView> {
    this.clearTimer()
    this.status = 'offline'
    this.offlineReason = reason
    this.inFlight = null
    this.emit()
    return this.reportStatus('offline', reason)
  }

  /**
   * Immediately aborts any LocalRelayWorker polling the old origin with cached credentials
   * when the bound Hub's endpointUrl changes, then re-heartbeats against the newly persisted
   * endpoint if the node was enabled and online.
   */
  handleHubEndpointChanged(hubId: string): void {
    const cleanHubId = hubId.trim()
    if (!cleanHubId || this.hubId !== cleanHubId) return
    this.relay?.stop()
    this.clearTimer()
    this.inFlight = null
    if (this.enabled && this.status !== 'offline') {
      this.status = 'offline'
      this.offlineReason = 'hub_endpoint_changed'
      this.emit()
      this.scheduleTimer()
      void this.heartbeatNow().catch(() => undefined)
    }
  }

  async stop(): Promise<void> {
    this.clearTimer()
    if (this.enabled && this.hubId && this.accountId && this.status !== 'offline') {
      await this.reportStatus('offline', 'desktop_app_shutdown', 1_800).catch(() => undefined)
    }
    this.enabled = false
  }

  private async reportStatus(
    desiredStatus: ExecutionNodeOnlineStatus,
    offlineReason?: string,
    timeoutMs?: number
  ): Promise<DesktopExecutionNodeStatusView> {
    if (!this.hubId || !this.accountId) {
      this.status = 'offline'
      this.offlineReason = offlineReason ?? 'not_configured'
      this.lastErrorCode = 'node_not_configured'
      this.lastErrorMessage = 'Execution node is not bound to an active (hubId, accountId) target.'
      this.emit()
      return this.getStatus()
    }

    const profile = this.store.getProfile(this.hubId)
    if (!profile) {
      this.relay?.stop()
      this.status = 'offline'
      this.offlineReason = offlineReason ?? 'hub_not_found'
      this.lastErrorCode = 'hub_not_found'
      this.lastErrorMessage = `Hub profile "${this.hubId}" does not exist.`
      this.emit()
      return this.getStatus()
    }

    const target = this.timer
    const secret = await this.store.readSessionSecretForMain({
      hubId: this.hubId,
      accountId: this.accountId
    })
    if (target !== this.timer) return this.getStatus()
    if (!secret) {
      this.relay?.stop()
      this.status = 'offline'
      this.offlineReason = offlineReason ?? 'session_not_authenticated'
      this.lastErrorCode = 'session_not_authenticated'
      this.lastErrorMessage = `No encrypted desktop session found for (${this.hubId}, ${this.accountId}).`
      this.emit()
      return this.getStatus()
    }

    const params: PostExecutionNodeStatusParams = {
      endpointUrl: profile.endpointUrl,
      kind: profile.kind,
      allowIsolatedLoopback: profile.allowIsolatedLoopback,
      legacyLanOptInConfirmed: profile.legacyLanOptInConfirmed,
      trustedCertPinSha256: profile.trustedCertPinSha256,
      accessToken: secret.accessToken,
      nodeId: this.nodeId,
      displayName: this.displayName,
      platform: this.platform,
      status: desiredStatus,
      catalogBotKeys: [...this.catalogBotKeys],
      exposedBotKeys: this.exposedBotKeys,
      directDmBotKeys: [...this.directDmBotKeys],
      mainSessionDirectDmBotKeys: [...this.mainSessionDirectDmBotKeys],
      offlineReason: desiredStatus === 'offline' ? (offlineReason ?? 'desktop_offline') : undefined,
      timeoutMs,
      now: this.now
    }
    const result = await this.postStatus(params)
    if (target !== this.timer) return this.getStatus()
    if (result.ok && (result.node.hubId !== this.hubId || result.node.accountId !== this.accountId ||
        result.node.nodeId !== this.nodeId || profile.endpointUrl !== this.store.getProfile(this.hubId)?.endpointUrl)) {
      this.clearTimer()
      this.status = 'offline'
      this.lastErrorCode = 'node_identity_mismatch'
      this.emit()
      return this.getStatus()
    }
    const confirmedDirectKeys = result.ok ? (result.node.directDmBotKeys ?? []) : []
    const confirmedMainKeys = result.ok ? (result.node.mainSessionDirectDmBotKeys ?? []) : []
    const directDmConfirmed = this.directDmBotKeys.every(
      key => confirmedDirectKeys.includes(key) || (result.ok && result.node.exposedBotKeys.includes(key))
    )
    if (this.enabled && this.timer && desiredStatus === 'online' && result.ok && result.node.status === 'online' &&
        Math.abs(this.now() - result.node.lastHeartbeatAtMs) <= 90_000 &&
        this.exposedBotKeys.every(key => result.node.exposedBotKeys.includes(key)) &&
        directDmConfirmed) {
      // P1-10: Reconcile `mainSessionDirectDmBotKeys` PER-BOT instead of global `relay.stop()`.
      // Only bots missing from Hub's confirmed `mainSessionDirectDmBotKeys` are pruned & aborted;
      // other bots' in-flight tasks continue untouched.
      const confirmedMainSet = new Set(confirmedMainKeys)
      const effectiveMainKeys: string[] = []
      for (const key of this.mainSessionDirectDmBotKeys) {
        if (confirmedMainSet.has(key)) {
          effectiveMainKeys.push(key)
        } else {
          this.relay?.abortRoute(key, 'main_session_revoked')
        }
      }
      this.mainSessionDirectDmBotKeys = effectiveMainKeys
      const effectiveParams: PostExecutionNodeStatusParams = {
        ...params,
        mainSessionDirectDmBotKeys: effectiveMainKeys
      }
      const ref = { hubId: this.hubId, accountId: this.accountId }
      this.relay?.start(effectiveParams, ref.hubId, ref.accountId, secret.deviceId, async () => {
        const latest = await this.store.readSessionSecretForMain(ref)
        const current = this.store.getProfile(ref.hubId)
        if (!latest || latest.deviceId !== secret.deviceId || current?.endpointUrl !== params.endpointUrl ||
            current.trustedCertPinSha256 !== params.trustedCertPinSha256) return undefined
        return latest.accessToken
      })
    } else {
      this.relay?.stop()
    }

    this.onManageFlag?.(this.hubId, this.accountId, result.ok ? result.manageOpsPending : 'lost')
    if (!result.ok) {
      this.status = 'offline'
      this.offlineReason = offlineReason ?? result.errorCode
      this.lastErrorCode = result.errorCode
      this.lastErrorMessage = result.errorMessage
      if (result.errorCode === 'DEVICE_REVOKED' || result.errorCode === 'UNAUTHORIZED') {
        this.clearTimer()
      }
      this.emit()
      return this.getStatus()
    }

    this.status = result.node.status
    this.lastHeartbeatAtMs = result.node.lastHeartbeatAtMs || this.now()
    this.lastReportedNode = result.node
    this.offlineReason = result.node.status === 'offline' ? (result.node.offlineReason ?? offlineReason) : undefined
    this.lastErrorCode = undefined
    this.lastErrorMessage = undefined
    this.emit()
    return this.getStatus()
  }
}

const MAX_CONCURRENT_RELAY_JOBS = 4
const STREAMING_HEARTBEAT_MIN_INTERVAL_MS = 500
const MAX_PROGRESS_PREVIEW_CHARS = 200
const MAX_CONSECUTIVE_HEARTBEAT_FAILURES = 3
const RELAY_LEASE_TTL_MS = 35_000
const HEARTBEAT_LEASE_SAFETY_MARGIN_MS = 5_000

type Progress = {
  phase: 'dispatching' | 'accepted_by_platform' | 'streaming' | 'waiting_platform_approval'
  acceptedAtMs?: number
  platformApprovalRef?: string
  progressPreview?: string
  progressPhase?: string
}

type RelayResult =
  | {
      outcome: 'completed'
      replyText: string
      providerSessionId?: string
      sessionKind?: 'named' | 'main'
      acceptedAtMs?: number
      /**
       * Optional post-delivery settlement hook (`RHEA-940 P1-C`).
       * Called with `true` ONLY after Hub confirms `/complete`; called with `false` on every
       * non-confirmed exit (revoked, cancelled, secret blocked, Hub rejection, or network failure)
       * so suppressed local watch entries can be restored instead of being lost on both sides.
       */
      onDeliverySettled?: (hubConfirmed: boolean) => void
    }
  | { outcome: 'failed' | 'timeout' | 'auth_expired'; acceptedAtMs?: number; errorMessage?: RelayFailureReasonCode }
  | { outcome: 'cancelled'; cancellationOutcome: 'remote_interrupted' | 'local_wait_aborted' | 'queued_cancelled' }

export type IsolatedExecutor = (
  lease: LocalNodeCollabJobLease,
  signal: AbortSignal,
  report: (progress: Progress) => Promise<void>
) => Promise<RelayResult>

/**
 * Only explicitly injected isolated adapters can consume a job. No primary chat fallback.
 * Enforces bounded concurrency by `(providerId, routeKey)`: same bot runs serially while
 * distinct bots execute concurrently (`RHEA-768 P0-3`).
 */
export class LocalRelayWorker {
  onManageFlag?: ManageFlagListener
  private readonly seen = new Map<string, number>()
  private readonly activeRouteSlots = new Set<string>()
  private readonly activeControllers = new Set<AbortController>()
  private readonly activeControllersByRoute = new Map<string, Set<AbortController>>()
  private readonly routeQueues = new Map<string, Promise<void>>()
  private timer?: ReturnType<typeof setTimeout>
  private params?: PostExecutionNodeStatusParams
  private hubId?: string
  private accountId?: string
  private deviceId?: string
  private paused = true
  private claim?: AbortController
  private readToken?: () => Promise<string | undefined>
  private claimFailures = 0
  private retryAfter = 0
  private generation = 0

  constructor(
    private readonly adapters: ReadonlyMap<string, IsolatedExecutor>,
    private readonly post = postCollabJob,
    private readonly queryJobState: typeof fetchCollabJobState = fetchCollabJobState
  ) {}

  isRunning(): boolean {
    return !this.paused
  }

  start(
    params: PostExecutionNodeStatusParams, hubId: string, accountId: string, deviceId?: string,
    readToken?: () => Promise<string | undefined>
  ): void {
    const old = this.params
    if (old && (hubId !== this.hubId || accountId !== this.accountId || deviceId !== this.deviceId ||
        old.endpointUrl !== params.endpointUrl || old.nodeId !== params.nodeId ||
        old.kind !== params.kind || old.allowIsolatedLoopback !== params.allowIsolatedLoopback ||
        old.trustedCertPinSha256 !== params.trustedCertPinSha256)) {
      this.stop()
    } else if (old && (!sameKeys(old.exposedBotKeys, params.exposedBotKeys) ||
        !sameKeys(old.directDmBotKeys, params.directDmBotKeys) ||
        !sameKeys(old.mainSessionDirectDmBotKeys, params.mainSessionDirectDmBotKeys))) {
      this.pauseClaims()
    }
    this.params = params
    this.readToken = readToken
    this.hubId = hubId
    this.accountId = accountId
    this.deviceId = deviceId
    if (!this.paused || !this.adapters.size || !(params.exposedBotKeys.length || params.directDmBotKeys?.length || params.mainSessionDirectDmBotKeys?.length)) return
    this.paused = false
    if (this.retryAfter > Date.now()) this.schedulePoll(this.retryAfter - Date.now())
    else void this.poll()
  }

  /** P1-10: Update active main-session keys in place without interrupting unrelated bots. */
  updateMainSessionKeys(nextMainKeys: readonly string[]): void {
    if (!this.params) return
    this.params = {
      ...this.params,
      mainSessionDirectDmBotKeys: [...nextMainKeys]
    }
  }

  /** P1-10: Abort ONLY in-flight relay jobs targeting `routeKey`, keeping all other bots running. */
  abortRoute(routeKey: string, reason = 'route_revoked'): number {
    const clean = routeKey.trim()
    if (!clean) return 0
    const controllers = this.activeControllersByRoute.get(clean)
    if (!controllers || controllers.size === 0) return 0
    let count = 0
    for (const controller of [...controllers]) {
      if (!controller.signal.aborted) {
        controller.abort(reason)
        count += 1
      }
    }
    return count
  }

  // Notify wakes an outstanding claim. Only bypass the idle timer, never failure backoff.
  wakeNow(): boolean {
    if (this.paused) return false
    if (!this.claim && Date.now() >= this.retryAfter) void this.poll()
    return true
  }

  private schedulePoll(delay: number): void {
    this.timer = setTimeout(() => void this.poll(), delay)
    this.timer.unref?.()
  }

  pauseClaims(): void {
    this.paused = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.claim?.abort()
    this.claim = undefined
  }

  stop(): void {
    this.pauseClaims()
    this.readToken = undefined
    this.generation++
    this.claimFailures = this.retryAfter = 0
    this.params = undefined
    this.hubId = undefined
    this.accountId = undefined
    this.deviceId = undefined
    for (const controller of this.activeControllers) {
      controller.abort('worker_stopped')
    }
    this.activeControllers.clear()
    this.activeControllersByRoute.clear()
    this.activeRouteSlots.clear()
  }

  private async poll(): Promise<void> {
    if (this.paused || this.claim || !this.params || !this.hubId || !this.accountId) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    const freeSlots = MAX_CONCURRENT_RELAY_JOBS - this.activeRouteSlots.size
    if (freeSlots <= 0) return this.schedulePoll(2000)
    const claim = new AbortController()
    this.claim = claim
    let delay = 0
    const generation = this.generation
    let params = this.params
    const hub = this.hubId
    const account = this.accountId
    const deviceId = this.deviceId
    try {
      const claimBody: Record<string, unknown> = {
        maxJobs: freeSlots,
        waitMs: 20_000,
        exposedBotKeys: params.exposedBotKeys,
        supportedProviders: [...this.adapters.keys()]
      }
      if (params.directDmBotKeys?.length) {
        claimBody['directDmBotKeys'] = params.directDmBotKeys
      }
      if (params.mainSessionDirectDmBotKeys?.length) {
        claimBody['mainSessionDirectDmBotKeys'] = params.mainSessionDirectDmBotKeys
      }
      let started = performance.now()
      const send = () => this.post(params, 'claim', claimBody, undefined, claim.signal)
      const res = await send().catch(async (error: unknown) => {
        if (claim.signal.aborted || !(error instanceof DesktopHubTransportError) || error.statusCode !== 401) {
          throw error
        }
        // The Hub authenticates again after Notify. Retry once with a fresh nonce only
        // if this same device has rotated credentials since the original dispatch.
        const beforeRead = this.params
        const stored = this.readToken ? await this.readToken() : this.params?.accessToken
        const current = this.params
        if (claim.signal.aborted || !stored || !current) throw error
        // A heartbeat can install a newer token while the vault read is pending.
        const heartbeatRotated = current.accessToken !== beforeRead?.accessToken
        const token = heartbeatRotated || stored === params.accessToken ? current.accessToken : stored
        if (!token || token === params.accessToken) throw error
        params = { ...current, accessToken: token }
        this.params = params
        started = performance.now()
        return send()
      })
      if (this.claim !== claim) return
      this.claimFailures = this.retryAfter = 0
      if (res['manageOpsPending'] === true) this.onManageFlag?.(hub, account, true)
      const leases = Array.isArray(res['leases']) ? (res['leases'] as LocalNodeCollabJobLease[]) : []
      // Throttle fast responses with no usable work. Hub 1c07044 polls internally every 100ms.
      if (performance.now() - started < 1500) delay = 2000

      for (const job of leases) {
        if (!this.eligibleExecutor(job, params, hub, account, deviceId)) continue
        const route = job.targetRoute
        const routeKey = formatBotRouteKey(route)
        const slotKey = `${route.providerId}::${routeKey}`
        if (this.activeRouteSlots.size >= MAX_CONCURRENT_RELAY_JOBS && !this.activeRouteSlots.has(slotKey)) {
          break
        }
        delay = 0
        const prevChain = this.routeQueues.get(slotKey) ?? Promise.resolve()
        const task = prevChain
          .catch(() => undefined)
          .then(async () => {
            if (generation !== this.generation) return
            this.activeRouteSlots.add(slotKey)
            const controller = new AbortController()
            this.activeControllers.add(controller)
            let routeSet = this.activeControllersByRoute.get(routeKey)
            if (!routeSet) {
              routeSet = new Set()
              this.activeControllersByRoute.set(routeKey, routeSet)
            }
            routeSet.add(controller)
            try {
              await this.executeLease(job, params, hub, account, controller, generation, deviceId)
            } catch {
              controller.abort()
            } finally {
              this.activeControllers.delete(controller)
              const currentRouteSet = this.activeControllersByRoute.get(routeKey)
              if (currentRouteSet) {
                currentRouteSet.delete(controller)
                if (currentRouteSet.size === 0) this.activeControllersByRoute.delete(routeKey)
              }
              this.activeRouteSlots.delete(slotKey)
            }
          })
        this.routeQueues.set(slotKey, task)
        void task.finally(() => {
          if (this.routeQueues.get(slotKey) === task) {
            this.routeQueues.delete(slotKey)
          }
        })
      }
    } catch {
      if (this.claim === claim) {
        this.claimFailures = Math.min(5, this.claimFailures + 1)
        claim.abort()
        delay = Math.min(60_000, 2000 * 2 ** this.claimFailures)
        this.retryAfter = Date.now() + delay
      }
    } finally {
      if (this.claim === claim) {
        this.claim = undefined
        this.schedulePoll(delay)
      }
    }
  }

  private eligibleExecutor(
    job: LocalNodeCollabJobLease,
    params: PostExecutionNodeStatusParams,
    hub: string,
    account: string,
    deviceId?: string
  ): IsolatedExecutor | undefined {
    if (!job?.targetRoute) return
    const now = (params.now ?? Date.now)()
    const route = job.targetRoute
    const routeKey = formatBotRouteKey(route)
    const execute = this.adapters.get(route.providerId)
    if (job.jobKind === 'group_chat_relay' && (job.nodeId !== params.nodeId || !deviceId ||
        job.deviceId !== deviceId || job.targetRouteKey !== routeKey)) return
    if (!Number.isFinite(job.timeoutMs) || job.timeoutMs <= 0 ||
        (job.jobKind && !['group_chat_relay', 'friend_collab'].includes(job.jobKind))) return

    const isDirectDm = job.jobPurpose === 'direct_dm'
    const isMainSession = job.sessionKind === 'main'
    const effectiveSessionId = job.providerSessionId ?? job.collabProviderSessionId ?? null
    if (
      !execute ||
      route.accountId !== account ||
      route.hubId !== hub ||
      job.includesFullHistory !== false ||
      !/^njl_[a-f0-9-]+$/.test(job.leaseId) ||
      !/^[a-f0-9]{64}$/.test(job.dedupKey) ||
      !Number.isFinite(job.leaseExpiresAtMs) ||
      job.leaseExpiresAtMs <= now
    ) {
      return
    }

    if (isMainSession) {
      // P1-3 & P1-9: Main-session leases ONLY recognize `mainSessionDirectDmBotKeys` (never fall back
      // to `directDmBotKeys` or `exposedBotKeys`), ONLY allow Grok human `direct_dm`, and MUST NOT
      // carry `providerSessionId` or `continuationOfJobId`.
      const mainKeys = params.mainSessionDirectDmBotKeys ?? []
      if (
        job.jobKind !== 'group_chat_relay' ||
        !isDirectDm ||
        Boolean(job.continuationOfJobId) ||
        route.providerId !== 'grok' ||
        job.isolatedSessionMode !== 'authorized_main_session' ||
        !mainKeys.includes(routeKey) ||
        (effectiveSessionId != null && String(effectiveSessionId).trim() !== '')
      ) {
        return
      }
    } else {
      // Named isolated-session path: Grok is strictly excluded (no upstream fresh-session support).
      const allowedDirectKeys = params.directDmBotKeys ?? []
      const routeAuthorized = isDirectDm
        ? allowedDirectKeys.includes(routeKey) || params.exposedBotKeys.includes(routeKey)
        : params.exposedBotKeys.includes(routeKey)
      const allowedProviders = isDirectDm
        ? ['meta-muse', 'gemini-web']
        : ['meta-muse', 'gemini-web', 'antigravity', 'hermes', 'hark']
      if (
        !allowedProviders.includes(route.providerId) ||
        !routeAuthorized ||
        job.isolatedSessionMode !== 'fresh_session' ||
        (job.turnIndex === 1 && effectiveSessionId != null)
      ) {
        return
      }
    }

    if ((this.seen.get(job.dedupKey) ?? 0) > now) return
    return execute
  }

  private async executeLease(
    job: LocalNodeCollabJobLease,
    params: PostExecutionNodeStatusParams,
    hub: string,
    account: string,
    controller: AbortController,
    generation: number,
    deviceId?: string
  ): Promise<void> {
    if (controller.signal.aborted) return
    const now = (params.now ?? Date.now)()
    // A queued job may have expired or become a duplicate while waiting for its route.
    const execute = this.eligibleExecutor(job, params, hub, account, deviceId)
    if (!execute) return
    for (const [key, until] of this.seen) if (until <= now) this.seen.delete(key)
    if (this.seen.has(job.dedupKey)) return
    this.seen.set(job.dedupKey, now + 300_000)

    // Pin target identity for the lifetime of this lease so switching Hubs/accounts/devices
    // can never redirect replies, heartbeats, or leaseIds to a different Hub (RHEA-902 P1-1).
    const pinnedTarget = {
      generation,
      hubId: hub,
      accountId: account,
      deviceId,
      endpointUrl: params.endpointUrl,
      nodeId: params.nodeId,
      trustedCertPinSha256: params.trustedCertPinSha256
    }
    let activeAccessToken = params.accessToken
    const buildLeaseParams = (accessToken: string): PostExecutionNodeStatusParams => ({
      ...params,
      accessToken
    })
    const isSamePinnedTarget = (): boolean => {
      const current = this.params
      return (
        this.generation === pinnedTarget.generation &&
        this.hubId === pinnedTarget.hubId &&
        this.accountId === pinnedTarget.accountId &&
        this.deviceId === pinnedTarget.deviceId &&
        Boolean(current) &&
        current!.endpointUrl === pinnedTarget.endpointUrl &&
        current!.nodeId === pinnedTarget.nodeId &&
        current!.trustedCertPinSha256 === pinnedTarget.trustedCertPinSha256
      )
    }

    let progress: Progress = { phase: 'dispatching' }
    let pending = Promise.resolve()
    let cancelled = false
    let timedOut = false
    let revoked = false
    let latchedAcceptedAtMs: number | undefined
    let lastStreamingBeatAtMs = 0
    let consecutiveRenewalFailures = 0

    // Independent local monotonic lease-expiry guard immune to server↔client clock skew (RHEA-902 P2-3).
    let leaseExpiryTimer: ReturnType<typeof setTimeout> | null = null
    const resetLeaseExpiryTimer = (ttlMs: number): void => {
      if (leaseExpiryTimer) clearTimeout(leaseExpiryTimer)
      const guardMs = Math.max(5_000, ttlMs - HEARTBEAT_LEASE_SAFETY_MARGIN_MS)
      leaseExpiryTimer = setTimeout(() => {
        if (!controller.signal.aborted) {
          controller.abort('lease_expired')
        }
      }, guardMs)
      leaseExpiryTimer.unref?.()
    }
    const initialTtlMs = Math.max(10_000, Math.min(RELAY_LEASE_TTL_MS, job.leaseExpiresAtMs - now))
    resetLeaseExpiryTimer(initialTtlMs)

    const postWithTokenRefresh = async (
      action: 'heartbeat' | 'complete',
      body: Record<string, unknown>
    ): Promise<Record<string, unknown>> => {
      if (!isSamePinnedTarget()) {
        throw new DesktopHubTransportError('target_changed', 'Execution node target changed', 401)
      }
      if (this.params && this.params.accessToken !== activeAccessToken) {
        activeAccessToken = this.params.accessToken
      }
      try {
        return await this.post(buildLeaseParams(activeAccessToken), action, body, job.leaseId)
      } catch (error: unknown) {
        if (!(error instanceof DesktopHubTransportError) || error.statusCode !== 401) {
          throw error
        }
        if ((action === 'heartbeat' && controller.signal.aborted) || !isSamePinnedTarget()) {
          throw error
        }
        const readTokenFn = this.readToken
        const tokenBeforeRead = this.params?.accessToken
        let stored: string | undefined
        try {
          stored = readTokenFn ? await readTokenFn() : this.params?.accessToken
        } catch {
          // Never mask a terminal 401 as a transient readToken failure (RHEA-902 P2-2).
          throw error
        }
        if ((action === 'heartbeat' && controller.signal.aborted) || !isSamePinnedTarget()) {
          throw error
        }
        const current = this.params!
        const heartbeatRotated = current.accessToken !== tokenBeforeRead
        const nextToken = heartbeatRotated
          ? current.accessToken
          : stored && stored !== activeAccessToken
            ? stored
            : current.accessToken
        if (!nextToken || nextToken === activeAccessToken) throw error
        activeAccessToken = nextToken
        this.params = { ...current, accessToken: nextToken }
        return await this.post(buildLeaseParams(activeAccessToken), action, body, job.leaseId)
      }
    }

    const sendHeartbeat = (next: Progress, isLeaseRenewal: boolean): Promise<void> => {
      const prevPhase = progress.phase
      const prevApprovalRef = progress.platformApprovalRef
      if (typeof next.acceptedAtMs === 'number' && Number.isFinite(next.acceptedAtMs) && latchedAcceptedAtMs === undefined) {
        latchedAcceptedAtMs = next.acceptedAtMs
      }
      const nowMs = (params.now ?? Date.now)()
      const isPureStreamingUpdate =
        !isLeaseRenewal &&
        next.phase === 'streaming' &&
        prevPhase === 'streaming' &&
        !next.platformApprovalRef &&
        next.platformApprovalRef === prevApprovalRef
      if (isPureStreamingUpdate && nowMs - lastStreamingBeatAtMs < STREAMING_HEARTBEAT_MIN_INTERVAL_MS) {
        progress = { ...next, acceptedAtMs: latchedAcceptedAtMs ?? next.acceptedAtMs }
        return pending
      }
      if (next.phase === 'streaming') {
        lastStreamingBeatAtMs = nowMs
      }
      progress = { ...next, acceptedAtMs: latchedAcceptedAtMs ?? next.acceptedAtMs }
      pending = pending.then(async () => {
        if (controller.signal.aborted || !isSamePinnedTarget()) return
        const { phase, platformApprovalRef, progressPreview, progressPhase } = next
        if (platformApprovalRef && containsLocalSecret(platformApprovalRef)) {
          controller.abort('secret_rejected')
          return
        }
        const safePreview =
          typeof progressPreview === 'string' && progressPreview.trim() && !containsLocalSecret(progressPreview)
            ? progressPreview.trim().slice(0, MAX_PROGRESS_PREVIEW_CHARS)
            : undefined
        const body: Record<string, unknown> = {
          phase,
          acceptedAtMs: latchedAcceptedAtMs ?? next.acceptedAtMs,
          platformApprovalRef,
          ...(safePreview ? { progressPreview: safePreview } : {}),
          ...(typeof progressPhase === 'string' && progressPhase.trim()
            ? { progressPhase: progressPhase.trim().slice(0, 64) }
            : {})
        }
        try {
          const res = await postWithTokenRefresh('heartbeat', body)
          consecutiveRenewalFailures = 0
          resetLeaseExpiryTimer(RELAY_LEASE_TTL_MS)
          if (res['revoked'] || res['cancelRequested']) {
            revoked = Boolean(res['revoked'])
            cancelled = !res['revoked']
            controller.abort(revoked ? 'revoked' : 'user_cancelled')
          }
        } catch (error: unknown) {
          if (controller.signal.aborted) return
          const isTerminalRejection =
            error instanceof DesktopHubTransportError &&
            (error.statusCode === 401 || error.statusCode === 403 || error.statusCode === 409)
          if (isTerminalRejection) {
            controller.abort('heartbeat_rejected')
            return
          }
          // Only count authoritative lease-renewal heartbeats toward the consecutive failure
          // budget so 500ms streaming updates cannot abort an active turn during a ~1-2s blip (RHEA-902 P2-1).
          if (isLeaseRenewal) {
            consecutiveRenewalFailures += 1
            if (consecutiveRenewalFailures >= MAX_CONSECUTIVE_HEARTBEAT_FAILURES) {
              controller.abort('heartbeat_failed')
            }
          }
        }
      })
      return pending
    }

    const beat = (next: Progress): Promise<void> => sendHeartbeat(next, false)

    const renewal = setInterval(() => {
      void sendHeartbeat(
        {
          phase: progress.phase,
          acceptedAtMs: latchedAcceptedAtMs ?? progress.acceptedAtMs,
          platformApprovalRef: progress.platformApprovalRef
        },
        true
      )
    }, 10_000)
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort('timeout')
    }, Math.min(90_000, job.timeoutMs))

    let result: RelayResult
    try {
      await sendHeartbeat(progress, true)
      if (controller.signal.aborted) {
        result = timedOut
          ? { outcome: 'timeout', acceptedAtMs: latchedAcceptedAtMs }
          : { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
      } else {
        result = await execute(job, controller.signal, beat)
      }
    } catch {
      result = timedOut ? { outcome: 'timeout', acceptedAtMs: latchedAcceptedAtMs } : { outcome: 'failed' }
    } finally {
      clearInterval(renewal)
      clearTimeout(timeout)
      if (leaseExpiryTimer) {
        clearTimeout(leaseExpiryTimer)
        leaseExpiryTimer = null
      }
    }

    let hubDeliveryConfirmed = false
    const settleDelivery = result.outcome === 'completed' ? result.onDeliverySettled : undefined
    try {
      await pending
      if (revoked || !isSamePinnedTarget()) return
      const routeKey = formatBotRouteKey(job.targetRoute)
      if (
        job.sessionKind === 'main' &&
        !(this.params?.mainSessionDirectDmBotKeys?.includes(routeKey))
      ) {
        return
      }
      if (timedOut) {
        await postWithTokenRefresh('complete', {
          outcome: 'timeout',
          ...(latchedAcceptedAtMs !== undefined ? { acceptedAtMs: latchedAcceptedAtMs } : {})
        })
        return
      }
      if (controller.signal.aborted && !cancelled) return
      if (cancelled && result.outcome !== 'cancelled') {
        result = { outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' }
      }
      if (
        result.outcome === 'completed' &&
        (containsLocalSecret(result.replyText) ||
          (result.providerSessionId ? containsLocalSecret(result.providerSessionId) : false))
      ) {
        result = { outcome: 'failed', errorMessage: 'RELAY_SECRET_BLOCKED' }
      }
      const finalAcceptedAtMs =
        (result.outcome === 'completed' || result.outcome === 'timeout' || result.outcome === 'failed' || result.outcome === 'auth_expired')
          ? (result.acceptedAtMs ?? latchedAcceptedAtMs)
          : latchedAcceptedAtMs
      const whitelistedErrorMessage =
        result.outcome === 'failed' || result.outcome === 'auth_expired' || result.outcome === 'timeout'
          ? sanitizeRelayFailureReason(result.errorMessage)
          : undefined
      const safeErrorMessage =
        whitelistedErrorMessage && !containsLocalSecret(whitelistedErrorMessage)
          ? whitelistedErrorMessage
          : undefined
      const isMainCompletion = job.sessionKind === 'main' || (result.outcome === 'completed' && result.sessionKind === 'main')
      const body = result.outcome === 'completed'
        ? isMainCompletion
          ? {
              outcome: result.outcome,
              replyText: result.replyText,
              sessionKind: 'main',
              ...(finalAcceptedAtMs !== undefined ? { acceptedAtMs: finalAcceptedAtMs } : {})
            }
          : {
              outcome: result.outcome,
              replyText: result.replyText,
              providerSessionId: result.providerSessionId,
              ...(finalAcceptedAtMs !== undefined ? { acceptedAtMs: finalAcceptedAtMs } : {})
            }
        : result.outcome === 'cancelled'
          ? { outcome: result.outcome, cancellationOutcome: result.cancellationOutcome }
          : {
              outcome: result.outcome,
              ...(finalAcceptedAtMs !== undefined ? { acceptedAtMs: finalAcceptedAtMs } : {}),
              ...(safeErrorMessage ? { errorMessage: safeErrorMessage } : {})
            }

      // P1-C (`RHEA-940`) & RHEA-941 P2 #2 / P2 #5:
      // - Bounded retry on transient /complete transport errors (never retry terminal 400/401/403/404/409).
      // - P2 #5: Re-check revocation & main-session authorization BEFORE every retry attempt so a
      //   local revocation during backoff aborts upload immediately.
      // - P2 #2: On retry (`attempt > 1`) hitting `409 RUN_ALREADY_TERMINAL`, query the Hub job
      //   state to verify whether the earlier attempt actually committed (`state === 'completed'`)
      //   before deciding `hubDeliveryConfirmed` (avoids false local restore / double bubble).
      const isRouteStillAuthorized = (): boolean => {
        if (revoked || !isSamePinnedTarget()) return false
        if (
          controller.signal.aborted &&
          (controller.signal.reason === 'revoked' ||
            controller.signal.reason === 'main_session_revoked' ||
            controller.signal.reason === 'route_revoked')
        ) {
          return false
        }
        if (
          job.sessionKind === 'main' &&
          !(this.params?.mainSessionDirectDmBotKeys?.includes(routeKey))
        ) {
          return false
        }
        return true
      }

      const maxCompleteAttempts = result.outcome === 'completed' ? 3 : 1
      let lastCompleteError: unknown
      for (let attempt = 1; attempt <= maxCompleteAttempts; attempt += 1) {
        if (!isRouteStillAuthorized()) {
          lastCompleteError = undefined
          break
        }
        try {
          await postWithTokenRefresh('complete', body)
          if (result.outcome === 'completed') {
            hubDeliveryConfirmed = true
          }
          lastCompleteError = undefined
          break
        } catch (error: unknown) {
          lastCompleteError = error
          const isAlreadyTerminal409 =
            result.outcome === 'completed' &&
            attempt > 1 &&
            error instanceof DesktopHubTransportError &&
            error.statusCode === 409 &&
            error.serverCode === 'RUN_ALREADY_TERMINAL'
          if (isAlreadyTerminal409 && job.conversationId && job.jobId) {
            try {
              const serverState = await this.queryJobState(
                buildLeaseParams(activeAccessToken),
                job.conversationId,
                job.jobId
              )
              if (serverState === 'completed') {
                hubDeliveryConfirmed = true
                lastCompleteError = undefined
              }
            } catch {
              /* conservative: if lookup fails, leave hubDeliveryConfirmed = false */
            }
            break
          }
          const isTerminal =
            error instanceof DesktopHubTransportError &&
            (error.statusCode === 400 ||
              error.statusCode === 401 ||
              error.statusCode === 403 ||
              error.statusCode === 404 ||
              error.statusCode === 409)
          if (isTerminal || attempt >= maxCompleteAttempts || !isRouteStillAuthorized()) {
            break
          }
          await new Promise<void>((resolve) => {
            const delayTimer = setTimeout(resolve, attempt * 250)
            delayTimer.unref?.()
          })
          // P2 #5: Re-check after backoff sleep before issuing the next retry!
          if (!isRouteStillAuthorized()) {
            lastCompleteError = undefined
            break
          }
        }
      }
      if (lastCompleteError !== undefined) {
        throw lastCompleteError
      }
    } finally {
      if (settleDelivery) {
        try {
          settleDelivery(hubDeliveryConfirmed)
        } catch {
          /* isolate settlement callback error */
        }
      }
    }
  }
}
