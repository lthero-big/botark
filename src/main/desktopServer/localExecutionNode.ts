import { redactSecretsInText } from '@shared/hub/delegationGuard'
import type { LocalNodeCollabJobLease } from '@shared/hub/botAvailability'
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
  postExecutionNodeStatus,
  postCollabJob,
  type PostExecutionNodeStatusParams,
  type PostExecutionNodeStatusResult
} from './hubTransport'
import type { DesktopServerProfileStore } from './serverProfileStore'

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
const MIN_HEARTBEAT_INTERVAL_MS = 5_000
const MAX_HEARTBEAT_INTERVAL_MS = 300_000

function mapNodePlatform(platform: NodeJS.Platform): 'mac' | 'windows' | 'linux' {
  if (platform === 'darwin') return 'mac'
  if (platform === 'win32') return 'windows'
  return 'linux'
}

export interface LocalExecutionNodeManagerOptions {
  readonly relay?: LocalRelayWorker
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
export class LocalExecutionNodeManager {
  private readonly relay?: LocalRelayWorker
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
    this.clearTimer()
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

    this.inFlight = null
    this.scheduleTimer()
    return this.heartbeatNow()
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
    if (this.enabled && this.timer && desiredStatus === 'online' && result.ok && result.node.status === 'online' &&
        Math.abs(this.now() - result.node.lastHeartbeatAtMs) <= 90_000 &&
        this.exposedBotKeys.every(key => result.node.exposedBotKeys.includes(key))) {
      this.relay?.start(params, this.hubId, this.accountId, secret.deviceId)
    } else {
      this.relay?.stop()
    }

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

function containsLocalSecret(text: string): boolean {
  return redactSecretsInText(text).redactedCount > 0 ||
    /(?:\bwhsec_[A-Za-z0-9+/=_-]{12,}|\bpersist:[a-zA-Z0-9._:-]{2,}|\bAIza[0-9A-Za-z_-]{20,}|\b(?:SAPISID|__Secure-3PSID|SIDCC)=|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\binternal\.[a-zA-Z0-9._:-]{3,})/.test(text)
}

type Progress = {
  phase: 'dispatching' | 'accepted_by_platform' | 'streaming' | 'waiting_platform_approval'
  acceptedAtMs?: number
  platformApprovalRef?: string
}

type RelayResult =
  | { outcome: 'completed'; replyText: string; providerSessionId: string; acceptedAtMs?: number }
  | { outcome: 'failed' | 'timeout' | 'auth_expired' }
  | { outcome: 'cancelled'; cancellationOutcome: 'remote_interrupted' | 'local_wait_aborted' | 'queued_cancelled' }

export type IsolatedExecutor = (
  lease: LocalNodeCollabJobLease,
  signal: AbortSignal,
  report: (progress: Progress) => Promise<void>
) => Promise<RelayResult>

/** Only explicitly injected isolated adapters can consume a job. No primary chat fallback. */
export class LocalRelayWorker {
  private readonly seen = new Map<string, number>()
  private controller?: AbortController
  private timer?: ReturnType<typeof setInterval>
  private params?: PostExecutionNodeStatusParams
  private busy = false

  constructor(
    private readonly adapters: ReadonlyMap<string, IsolatedExecutor>,
    private readonly post = postCollabJob
  ) {}

  isRunning(): boolean {
    return Boolean(this.timer)
  }

  start(params: PostExecutionNodeStatusParams, hubId: string, accountId: string, deviceId?: string): void {
    this.params = params
    if (this.timer || !this.adapters.size || !params.exposedBotKeys.length) return
    const poll = (): void => {
      if (!this.params || this.busy) return
      this.busy = true
      const controller = new AbortController()
      this.controller = controller
      void this.consume(this.params, hubId, accountId, controller, deviceId)
        .catch(() => controller.abort())
        .finally(() => { this.busy = false })
    }
    this.timer = setInterval(poll, 2000)
    this.timer.unref?.()
    poll()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.params = undefined
    this.controller?.abort()
  }

  private async consume(params: PostExecutionNodeStatusParams, hub: string, account: string, controller: AbortController, deviceId?: string): Promise<void> {
    const { leases } = await this.post(params, 'claim', {
      maxJobs: 1, waitMs: 0, exposedBotKeys: params.exposedBotKeys, supportedProviders: [...this.adapters.keys()]
    })
    if (!Array.isArray(leases) || leases.length !== 1 || controller.signal.aborted) return
    const job = leases[0] as LocalNodeCollabJobLease
    const now = (params.now ?? Date.now)()
    const route = job.targetRoute
    const execute = this.adapters.get(route.providerId)
    if (job.jobKind === 'group_chat_relay' && (job.nodeId !== params.nodeId || !deviceId ||
        job.deviceId !== deviceId || job.targetRouteKey !== formatBotRouteKey(route))) return
    if (!Number.isFinite(job.timeoutMs) || job.timeoutMs <= 0 ||
        (job.jobKind && !['group_chat_relay', 'friend_collab'].includes(job.jobKind))) return
    if (!execute || !['meta-muse', 'grok', 'gemini-web', 'antigravity', 'hermes', 'hark'].includes(route.providerId) ||
        route.accountId !== account || route.hubId !== hub || !params.exposedBotKeys.includes(formatBotRouteKey(route)) ||
        job.includesFullHistory !== false || job.isolatedSessionMode !== 'fresh_session' ||
        !/^njl_[a-f0-9-]+$/.test(job.leaseId) || !/^[a-f0-9]{64}$/.test(job.dedupKey) ||
        !Number.isFinite(job.leaseExpiresAtMs) || job.leaseExpiresAtMs <= now ||
        (job.turnIndex === 1 && job.collabProviderSessionId != null)) return
    for (const [key, until] of this.seen) if (until <= now) this.seen.delete(key)
    if (this.seen.has(job.dedupKey)) return
    this.seen.set(job.dedupKey, now + 300_000)
    let progress: Progress = { phase: 'dispatching' }
    let pending = Promise.resolve()
    let cancelled = false
    const beat = (next: Progress): Promise<void> => {
      progress = next
      pending = pending.then(async () => {
        if (controller.signal.aborted) return
        const { phase, acceptedAtMs, platformApprovalRef } = next
        if (platformApprovalRef && containsLocalSecret(platformApprovalRef)) throw new Error('Rejected approval reference')
        const res = await this.post(params, 'heartbeat', { phase, acceptedAtMs, platformApprovalRef }, job.leaseId)
        if (res.revoked || res.cancelRequested) {
          cancelled = !res.revoked
          controller.abort()
        }
      }).catch(() => controller.abort())
      return pending
    }
    const renewal = setInterval(() => { void beat(progress) }, 10_000)
    const timeout = setTimeout(() => controller.abort(), Math.min(90_000, job.timeoutMs))
    let result: RelayResult
    try {
      await beat(progress)
      if (controller.signal.aborted) result = { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
      else result = await execute(job, controller.signal, beat)
    } catch {
      result = { outcome: 'failed' }
    } finally {
      clearInterval(renewal)
      clearTimeout(timeout)
    }
    await pending
    if (controller.signal.aborted && !cancelled) return
    if (cancelled && result.outcome !== 'cancelled') result = { outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' }
    if (result.outcome === 'completed' && (containsLocalSecret(result.replyText) || containsLocalSecret(result.providerSessionId))) {
      result = { outcome: 'failed' }
    }
    const body = result.outcome === 'completed'
      ? { outcome: result.outcome, replyText: result.replyText, providerSessionId: result.providerSessionId, acceptedAtMs: result.acceptedAtMs }
      : result.outcome === 'cancelled' ? { outcome: result.outcome, cancellationOutcome: result.cancellationOutcome } : { outcome: result.outcome }
    await this.post(params, 'complete', body, job.leaseId)
  }
}
