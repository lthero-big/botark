/**
 * Orthogonal Local Account & Provider Gateway Status State Machine (RHEA-743).
 *
 * Strictly decouples two dimensions that were previously conflated into a single
 * `ConnectionStatus`:
 *   1. Provider Gateway / Connection Availability
 *      (`ready | connecting | reconnecting | awaiting_auth | offline | error`)
 *   2. Run / Execution Activity
 *      (`idle | running | awaiting_approval`)
 *
 * Core invariants:
 *   - NEVER mark a bot/account green (`dotTone === 'online'`, `isReady === true`)
 *     unless the provider gateway / session is confirmed `ready`.
 *   - NEVER emit "Idle" alongside "Waiting for muse.ai gateway…" or while waiting
 *     for a gateway/reconnect.
 *   - Native Noise gateway ready (`ready: true, phase: 'ready'`) is authoritative
 *     even when the optional DOM fallback `hook === 'none'`.
 *   - Zero Node, DOM, or `@adapters/*` dependencies — compiles under
 *     `tsconfig.node.json`, `tsconfig.web.json`, Vitest, and Node 22 strip-types.
 */
import {
  resolveBotAvailability,
  type BotAvailabilityDotTone,
  type BotAvailabilityResolution,
  type ExecutionNodeHealth,
  type ProviderAuthState
} from './botAvailability.ts'
import type { MuseConnectionPhase, MuseSessionStatus } from '../ipc.ts'

export type ProviderGatewayState =
  | 'ready'
  | 'connecting'
  | 'reconnecting'
  | 'awaiting_auth'
  | 'offline'
  | 'error'

export type BotRunState = 'idle' | 'running' | 'awaiting_approval'

export type AccountConnectionStatus =
  | 'online'
  | 'busy'
  | 'connecting'
  | 'attention'
  | 'offline'
  | 'error'

export type GatewayFailureKind =
  | 'none'
  | 'auth_missing'
  | 'auth_expired'
  | 'cvm_required'
  | 'timeout'
  | 'proxy'
  | 'sleep_resume'
  | 'reconnecting'
  | 'no_agent'
  | 'network'
  | 'unknown'

export interface GatewayFailureClassification {
  readonly kind: GatewayFailureKind
  readonly gatewayState: Exclude<ProviderGatewayState, 'ready'>
  readonly authExpired: boolean
  readonly dotTone: Exclude<BotAvailabilityDotTone, 'online'>
}

const WAITING_GATEWAY_RE =
  /waiting for muse\.ai gateway|connecting to muse gateway|loading muse\.ai|waking muse vm|reloading muse\.ai|fetching muse gateway credentials|completing muse noise handshake|正在验证\s*hark\s*会话|等待网关|连接网关中/i

const RECONNECTING_RE =
  /reconnect(?:ing|ed)?|proxy updated|heartbeat timeout|gateway closed|重连中|正在重连/i

const SLEEP_RESUME_RE =
  /heartbeat timeout|\(4002\b|4002\s+heartbeat|sleep|suspend|wake|econnreset|socket hang up|network changed|closed during handshake/i

const PROXY_FAILURE_RE =
  /proxy|err_proxy|socks|tunnel|econnrefused|代理/i

const TIMEOUT_FAILURE_RE =
  /timed?\s*out|timeout|etimedout|504\b|超时/i

const CVM_REQUIRED_RE =
  /cvm_required|owner verification|\bcvm\b|owner rv challenge|confidential vm/i

const AUTH_EXPIRED_RE =
  /(?:^\s*|\bHTTP(?:\/\d(?:\.\d)?)?\s+)(?:401|403)\b|\bsigned_out\b|session (?:has )?expired|was signed out|token (?:has )?expired|invalid[_ ]token|refresh token|unauthori[sz]ed|unauthenticated|forbidden|revoked|会话已失效|授权已过期|授权已失效|已失效|被登出|重新登录|登录态已过期/i

const AUTH_MISSING_RE =
  /sign in (?:to|with|first)|not signed in|未登录|需要.*登录|完成.*登录|等待在登录窗口|no today credential|login window|登录窗口已关闭/i

const NO_AGENT_RE =
  /暂无可用\s*agent|no available agent|remote agents are not available/i

const NETWORK_OR_RATE_LIMIT_RE =
  /无法连接|人机验证|安全拦截|请求过于频繁|HTTP\s*429\b|\b429\b|captcha|rate[- ]limit|无法读取.*会话分区/i

export function isWaitingGatewayDetail(detail?: string | null): boolean {
  if (!detail) return false
  return WAITING_GATEWAY_RE.test(detail)
}

export function isReconnectingDetail(detail?: string | null): boolean {
  if (!detail) return false
  return RECONNECTING_RE.test(detail)
}

export function classifyGatewayFailure(input: {
  readonly detail?: string | null
  readonly errorCode?: string | null
  readonly status?: AccountConnectionStatus
}): GatewayFailureClassification {
  const detail = (input.detail ?? '').trim()
  const code = (input.errorCode ?? '').trim().toLowerCase()

  if (code === 'cvm_required' || CVM_REQUIRED_RE.test(detail)) {
    return {
      kind: 'cvm_required',
      gatewayState: 'awaiting_auth',
      authExpired: true,
      dotTone: 'error'
    }
  }

  if (code === 'signed_out' || AUTH_EXPIRED_RE.test(detail)) {
    return {
      kind: 'auth_expired',
      gatewayState: 'awaiting_auth',
      authExpired: true,
      dotTone: 'error'
    }
  }

  if (NO_AGENT_RE.test(detail)) {
    return {
      kind: 'no_agent',
      gatewayState: 'error',
      authExpired: false,
      dotTone: 'error'
    }
  }

  if (PROXY_FAILURE_RE.test(detail)) {
    const isReconnecting = /proxy updated|reconnecting|重连/i.test(detail)
    return {
      kind: 'proxy',
      gatewayState: isReconnecting ? 'reconnecting' : 'error',
      authExpired: false,
      dotTone: isReconnecting ? 'attention' : 'error'
    }
  }

  if (SLEEP_RESUME_RE.test(detail)) {
    const isReconnecting = input.status === 'connecting' || RECONNECTING_RE.test(detail)
    return {
      kind: 'sleep_resume',
      gatewayState: isReconnecting ? 'reconnecting' : 'error',
      authExpired: false,
      dotTone: isReconnecting ? 'attention' : 'error'
    }
  }

  if (code === 'timeout' || TIMEOUT_FAILURE_RE.test(detail)) {
    return {
      kind: 'timeout',
      gatewayState: input.status === 'connecting' ? 'reconnecting' : 'error',
      authExpired: false,
      dotTone: input.status === 'connecting' ? 'attention' : 'error'
    }
  }

  if (RECONNECTING_RE.test(detail)) {
    return {
      kind: 'reconnecting',
      gatewayState: 'reconnecting',
      authExpired: false,
      dotTone: 'attention'
    }
  }

  if (AUTH_MISSING_RE.test(detail)) {
    return {
      kind: 'auth_missing',
      gatewayState: 'awaiting_auth',
      authExpired: false,
      dotTone: 'offline'
    }
  }

  if (
    input.status === 'error' ||
    code === 'handshake_failed' ||
    code === 'http' ||
    code === 'closed' ||
    code === 'reset' ||
    NETWORK_OR_RATE_LIMIT_RE.test(detail)
  ) {
    return {
      kind: 'network',
      gatewayState: 'error',
      authExpired: false,
      dotTone: 'error'
    }
  }

  return {
    kind: 'none',
    gatewayState: 'offline',
    authExpired: false,
    dotTone: 'offline'
  }
}

export interface MuseSessionStatusMapping {
  readonly status: AccountConnectionStatus
  readonly gatewayState: ProviderGatewayState
  readonly runState: BotRunState
  readonly detail?: string
  readonly isReady: boolean
}

export interface MuseRuntimeOverlay {
  readonly activeTurn?: boolean
  readonly activityBusy?: boolean
  readonly pendingApprovals?: number
}

const DUPLICATE_MUSE_ACCOUNT_DETAIL =
  '该登录与另一个 Muse Bot 指向同一个 Muse 账号，请改用不同的 Muse / Meta 账号登录'

const CONNECTING_PHASES: ReadonlySet<MuseConnectionPhase> = new Set([
  'connecting',
  'hydrating',
  'waking-vm',
  'reloading'
])

/**
 * Pure, authoritative mapper from `MuseSessionStatus` + local runtime state
 * into orthogonal `(status, gatewayState, runState, detail)`.
 *
 * Fixes the Mac ARM64 0.27.1 regression where native-ready Muse accounts
 * (`ready: true, phase: 'ready', hook: 'none'`) emitted `online` ("Idle")
 * alongside `"Waiting for muse.ai gateway…"`, and where unready connecting
 * accounts were conflated with `'busy'` ("Running") or `'online'` (green).
 */
export function resolveMuseSessionAccountStatus(
  session: Pick<
    MuseSessionStatus,
    'signedIn' | 'ready' | 'hook' | 'pendingApprovals' | 'phase' | 'phaseDetail' | 'duplicateAccountId' | 'gatewayErrorCode' | 'transport'
  >,
  runtime: MuseRuntimeOverlay = {}
): MuseSessionStatusMapping {
  const pendingApprovals = Math.max(session.pendingApprovals ?? 0, runtime.pendingApprovals ?? 0)
  const isRunning = Boolean(runtime.activeTurn || runtime.activityBusy)
  const runState: BotRunState =
    pendingApprovals > 0 ? 'awaiting_approval' : isRunning ? 'running' : 'idle'

  // 1. Not signed in (or explicitly signed-out)
  if (!session.signedIn || session.phase === 'signed-out') {
    const failure = classifyGatewayFailure({
      detail: session.phaseDetail,
      errorCode: session.gatewayErrorCode,
      status: 'offline'
    })
    return {
      status: 'offline',
      gatewayState: failure.kind === 'auth_expired' || failure.kind === 'auth_missing' ? 'awaiting_auth' : 'offline',
      runState: 'idle',
      detail: session.phaseDetail,
      isReady: false
    }
  }

  // 2. Confirmed gateway error (CVM, handshake failure, proxy, timeout, HTTP error)
  if (session.phase === 'error' && !session.ready) {
    const failure = classifyGatewayFailure({
      detail: session.phaseDetail,
      errorCode: session.gatewayErrorCode,
      status: 'error'
    })
    return {
      status: 'error',
      gatewayState: failure.gatewayState,
      runState,
      detail: session.phaseDetail || 'Muse gateway connection failed',
      isReady: false
    }
  }

  // 3. Reconnecting after drop / sleep-resume / proxy switch
  if (session.phase === 'reconnecting' && !session.ready) {
    return {
      status: 'connecting',
      gatewayState: 'reconnecting',
      runState,
      detail: session.phaseDetail || 'Reconnecting to Muse gateway…',
      isReady: false
    }
  }

  // 4. Connecting / hydrating / waking VM / reloading (or ready === false while signed in)
  const isGatewayReady =
    session.ready === true &&
    (!session.phase || session.phase === 'ready')

  if (!isGatewayReady || (session.phase && CONNECTING_PHASES.has(session.phase))) {
    const fallbackDetail =
      session.phase === 'waking-vm'
        ? 'Waking Muse VM…'
        : session.phase === 'hydrating'
          ? 'Loading muse.ai…'
          : session.phase === 'reloading'
            ? 'Reloading muse.ai to rehydrate…'
            : 'Waiting for muse.ai gateway…'
    return {
      status: 'connecting',
      gatewayState: 'connecting',
      runState,
      detail: session.phaseDetail || fallbackDetail,
      isReady: false
    }
  }

  // 5. Gateway is CONFIRMED ready (either native Noise gateway or DOM sendRequest hook).
  // NEVER emit "Waiting for muse.ai gateway…" when ready === true, even if hook === 'none'!
  const detail = session.duplicateAccountId ? DUPLICATE_MUSE_ACCOUNT_DETAIL : undefined
  const status: AccountConnectionStatus =
    runState === 'awaiting_approval'
      ? 'attention'
      : runState === 'running'
        ? 'busy'
        : 'online'

  return {
    status,
    gatewayState: 'ready',
    runState,
    detail,
    isReady: true
  }
}

export interface LocalAccountStatusInput {
  readonly platformId: string
  readonly status: AccountConnectionStatus
  readonly statusDetail?: string
  readonly gatewayState?: ProviderGatewayState
  readonly runState?: BotRunState
  readonly pending?: boolean
  readonly typing?: boolean
  readonly activityBusy?: boolean
  readonly pendingApprovals?: number
  readonly locale?: string
}

export interface LocalAccountStatusView {
  readonly platformId: string
  readonly gatewayState: ProviderGatewayState
  readonly runState: BotRunState
  readonly connectionStatus: AccountConnectionStatus
  /** Visual status aligned 1:1 with `dotTone` + `runState` for `BotAvatar` / `AccountAvatar` / `StatusDot`. */
  readonly avatarStatus: AccountConnectionStatus
  readonly dotTone: BotAvailabilityDotTone
  readonly isReady: boolean
  readonly isRunning: boolean
  readonly authExpired: boolean
  readonly failureKind: GatewayFailureKind
  readonly gatewayLabel: string
  readonly gatewayCompactLabel: string
  readonly runLabel: string
  /** True only when the run-state badge should be rendered separately from gateway state. */
  readonly showRunBadge: boolean
  /** Cleaned diagnostic detail (suppresses stale "Waiting for gateway…" once confirmed ready). */
  readonly detail?: string
  /** Single-line concise summary for narrow surfaces (sidebar fallback, chat header). */
  readonly summaryLabel: string
}

function isZhLocale(locale?: string): boolean {
  if (!locale) return true
  return locale.toLowerCase().startsWith('zh')
}

export function resolveLocalAccountStatus(input: LocalAccountStatusInput): LocalAccountStatusView {
  const zh = isZhLocale(input.locale)
  const rawDetail = input.statusDetail?.trim() || undefined
  const activeRun = Boolean(input.typing || input.activityBusy)
  const hasApprovals = (input.pendingApprovals ?? 0) > 0

  let gatewayState: ProviderGatewayState
  let runState: BotRunState
  let authExpired = false
  let failureKind: GatewayFailureKind = 'none'

  const classified = classifyGatewayFailure({ detail: rawDetail, status: input.status })
  const hasWaitingDetail = Boolean(
    rawDetail && (isWaitingGatewayDetail(rawDetail) || isReconnectingDetail(rawDetail))
  )
  const statusDisagreesWithReady =
    input.status === 'offline' ||
    input.status === 'error' ||
    input.status === 'connecting' ||
    hasWaitingDetail ||
    Boolean(rawDetail && NO_AGENT_RE.test(rawDetail))

  // Defensive consistency guard: never trust a stale explicit `gatewayState` that
  // contradicts the live `status` (e.g. `gatewayState: 'ready'` after logout/restart
  // reset `status: 'offline'`, or stale `gatewayState: 'offline'` after login set `status: 'online'`).
  const explicitGatewayValid =
    input.gatewayState !== undefined &&
    !(input.gatewayState === 'ready' && statusDisagreesWithReady) &&
    !(
      (input.gatewayState === 'offline' || input.gatewayState === 'awaiting_auth') &&
      (input.status === 'online' || input.status === 'busy' || input.status === 'attention') &&
      !hasWaitingDetail &&
      !classified.authExpired
    )

  if (explicitGatewayValid && input.gatewayState) {
    gatewayState = input.gatewayState
    // Refine coarse `'error'` / `'offline'` gateway states when diagnostic detail proves
    // expired auth, missing login, CVM verification, or reconnecting.
    if (gatewayState === 'error' || gatewayState === 'offline') {
      if (classified.gatewayState === 'awaiting_auth') {
        gatewayState = 'awaiting_auth'
      } else if (gatewayState === 'offline' && input.pending && rawDetail && !AUTH_MISSING_RE.test(rawDetail) && !AUTH_EXPIRED_RE.test(rawDetail)) {
        gatewayState = isReconnectingDetail(rawDetail) ? 'reconnecting' : 'connecting'
      }
    }
    runState =
      hasApprovals
        ? 'awaiting_approval'
        : activeRun
          ? 'running'
          : input.runState ?? (input.status === 'busy' && gatewayState === 'ready' ? 'running' : 'idle')
    if (gatewayState !== 'ready') {
      authExpired =
        classified.authExpired ||
        (gatewayState === 'awaiting_auth' && input.status === 'error')
      failureKind = classified.kind === 'none' && gatewayState === 'error' ? 'network' : classified.kind
    }
  } else {
    // Infer honestly from AccountStatus + statusDetail without ever fabricating green ready.
    if (input.status === 'connecting') {
      gatewayState =
        classified.kind === 'reconnecting' || classified.gatewayState === 'reconnecting'
          ? 'reconnecting'
          : 'connecting'
      failureKind = classified.kind
      runState = hasApprovals ? 'awaiting_approval' : activeRun ? 'running' : 'idle'
    } else if (input.status === 'error') {
      gatewayState = classified.gatewayState === 'awaiting_auth' ? 'awaiting_auth' : 'error'
      authExpired = classified.authExpired
      failureKind = classified.kind === 'none' ? 'network' : classified.kind
      runState = hasApprovals ? 'awaiting_approval' : activeRun ? 'running' : 'idle'
    } else if (input.status === 'offline') {
      if (input.pending && rawDetail && !AUTH_MISSING_RE.test(rawDetail) && !AUTH_EXPIRED_RE.test(rawDetail)) {
        gatewayState = isReconnectingDetail(rawDetail) ? 'reconnecting' : 'connecting'
      } else if (classified.gatewayState === 'awaiting_auth') {
        gatewayState = 'awaiting_auth'
        authExpired = classified.authExpired
        failureKind = classified.kind
      } else if (classified.gatewayState === 'error') {
        gatewayState = 'error'
        failureKind = classified.kind
      } else {
        gatewayState = 'offline'
      }
      runState = 'idle'
    } else if (
      (input.status === 'online' || input.status === 'busy') &&
      hasWaitingDetail
    ) {
      // Defensive guard against stale persisted 0.27.1 snapshots or legacy adapters that
      // left status='online'/'busy' alongside "Waiting for muse.ai gateway…".
      gatewayState = isReconnectingDetail(rawDetail) ? 'reconnecting' : 'connecting'
      failureKind = classified.kind
      runState = hasApprovals ? 'awaiting_approval' : activeRun ? 'running' : 'idle'
    } else if (input.status === 'busy' && rawDetail && NO_AGENT_RE.test(rawDetail)) {
      gatewayState = 'error'
      failureKind = 'no_agent'
      runState = 'idle'
    } else if (input.status === 'attention') {
      gatewayState = 'ready'
      runState = 'awaiting_approval'
    } else if (input.status === 'busy') {
      gatewayState = 'ready'
      runState = 'running'
    } else {
      // `status === 'online'` with no contradictory waiting detail
      gatewayState = 'ready'
      runState = hasApprovals ? 'awaiting_approval' : activeRun ? 'running' : 'idle'
    }
  }

  const isReady = gatewayState === 'ready'
  const isRunning = runState === 'running'

  const connectionStatus: AccountConnectionStatus =
    gatewayState === 'ready'
      ? runState === 'awaiting_approval'
        ? 'attention'
        : runState === 'running'
          ? 'busy'
          : 'online'
      : gatewayState === 'connecting' || gatewayState === 'reconnecting'
        ? 'connecting'
        : gatewayState === 'error'
          ? 'error'
          : gatewayState === 'awaiting_auth' && authExpired && input.status === 'error'
            ? 'error'
            : 'offline'

  const dotTone: BotAvailabilityDotTone =
    gatewayState === 'ready'
      ? runState === 'awaiting_approval'
        ? 'attention'
        : 'online'
      : gatewayState === 'connecting' || gatewayState === 'reconnecting'
        ? 'attention'
        : gatewayState === 'error'
          ? 'error'
          : gatewayState === 'awaiting_auth'
            ? authExpired
              ? 'error'
              : 'offline'
            : 'offline'

  const avatarStatus: AccountConnectionStatus =
    dotTone === 'online'
      ? runState === 'running'
        ? 'busy'
        : 'online'
      : dotTone === 'attention'
        ? isReady && runState === 'awaiting_approval'
          ? 'attention'
          : 'connecting'
        : dotTone === 'error'
          ? 'error'
          : 'offline'

  const gatewayLabel = (() => {
    switch (gatewayState) {
      case 'ready':
        return zh ? '已就绪' : 'Ready'
      case 'connecting':
        return zh ? '等待网关' : 'Waiting for gateway'
      case 'reconnecting':
        return zh ? '重连中' : 'Reconnecting'
      case 'awaiting_auth':
        if (failureKind === 'cvm_required') return zh ? '需完成验证' : 'Verification required'
        return authExpired
          ? zh ? '授权已失效' : 'Session expired'
          : zh ? '待登录' : 'Sign in required'
      case 'error':
        if (failureKind === 'timeout') return zh ? '连接超时' : 'Connection timed out'
        if (failureKind === 'proxy') return zh ? '代理异常' : 'Proxy error'
        if (failureKind === 'no_agent') return zh ? '暂无可用 Agent' : 'No agent available'
        return zh ? '连接异常' : 'Connection error'
      case 'offline':
      default:
        return zh ? '离线' : 'Offline'
    }
  })()

  const gatewayCompactLabel = (() => {
    switch (gatewayState) {
      case 'ready':
        return zh ? '已就绪' : 'Ready'
      case 'connecting':
        return zh ? '连接中' : 'Connecting'
      case 'reconnecting':
        return zh ? '重连中' : 'Reconnecting'
      case 'awaiting_auth':
        return authExpired
          ? zh ? '授权失效' : 'Expired'
          : zh ? '待登录' : 'Sign in'
      case 'error':
        return zh ? '异常' : 'Error'
      case 'offline':
      default:
        return zh ? '离线' : 'Offline'
    }
  })()

  const runLabel = (() => {
    switch (runState) {
      case 'running':
        return zh ? '运行中' : 'Running'
      case 'awaiting_approval':
        return zh ? '待审批' : 'Action required'
      case 'idle':
      default:
        return zh ? '空闲' : 'Idle'
    }
  })()

  // Suppress stale waiting/reconnecting detail once gateway is confirmed ready.
  const detail =
    isReady && rawDetail && (isWaitingGatewayDetail(rawDetail) || isReconnectingDetail(rawDetail))
      ? undefined
      : rawDetail

  // Only show run badge separately when gateway is ready OR when a run/approval is actively in flight.
  // Never display "Idle" on an unready/connecting/offline/error account!
  const showRunBadge = isReady || runState !== 'idle'

  const summaryLabel = isReady
    ? runState === 'idle'
      ? runLabel
      : `${gatewayCompactLabel} · ${runLabel}`
    : runState !== 'idle'
      ? `${gatewayCompactLabel} · ${runLabel}`
      : gatewayLabel

  return {
    platformId: input.platformId,
    gatewayState,
    runState,
    connectionStatus,
    avatarStatus,
    dotTone,
    isReady,
    isRunning,
    authExpired,
    failureKind,
    gatewayLabel,
    gatewayCompactLabel,
    runLabel,
    showRunBadge,
    detail,
    summaryLabel
  }
}

/**
 * Pure bridge from a local desktop account into the RHEA-658 orthogonal
 * `resolveBotAvailability` state machine so sidebars, inspectors, settings,
 * and future directory selectors share one non-contradictory truth source.
 */
export function mapLocalAccountToBotAvailability(input: {
  readonly account: LocalAccountStatusInput
  readonly isElectron: boolean
  readonly nodeHealth?: ExecutionNodeHealth
  readonly nodeId?: string
  readonly nodeDisplayName?: string
  readonly nodeOfflineReason?: string
  readonly lastHeartbeatAtMs?: number | null
  readonly nowMs?: number
}): BotAvailabilityResolution {
  const local = resolveLocalAccountStatus(input.account)

  const providerAuthState: ProviderAuthState =
    local.gatewayState === 'ready' ||
    local.gatewayState === 'connecting' ||
    local.gatewayState === 'reconnecting'
      ? 'authenticated'
      : local.gatewayState === 'awaiting_auth'
        ? local.authExpired
          ? 'expired'
          : 'unauthenticated'
        : local.gatewayState === 'error'
          ? 'error'
          : 'unauthenticated'

  const errorCode =
    local.gatewayState === 'connecting'
      ? 'PROVIDER_GATEWAY_CONNECTING'
      : local.gatewayState === 'reconnecting'
        ? 'PROVIDER_GATEWAY_RECONNECTING'
        : local.failureKind === 'cvm_required'
          ? 'PROVIDER_CVM_REQUIRED'
          : local.failureKind === 'timeout'
            ? 'PROVIDER_GATEWAY_TIMEOUT'
            : local.failureKind === 'proxy'
              ? 'PROVIDER_PROXY_ERROR'
              : local.failureKind === 'sleep_resume'
                ? 'PROVIDER_SLEEP_DISCONNECTED'
                : local.failureKind === 'no_agent'
                  ? 'PROVIDER_NO_AGENT'
                  : undefined

  return resolveBotAvailability({
    providerId: input.account.platformId,
    providerAuthState,
    gatewayState: local.gatewayState,
    gatewayDetail: local.detail,
    nodeHealth: input.isElectron ? 'online' : (input.nodeHealth ?? 'offline'),
    nodeId: input.nodeId,
    nodeDisplayName: input.nodeDisplayName,
    nodeOfflineReason: input.nodeOfflineReason,
    lastHeartbeatAtMs: input.isElectron ? (input.nowMs ?? Date.now()) : (input.lastHeartbeatAtMs ?? null),
    nowMs: input.nowMs,
    errorCode,
    errorMessage: local.detail
  })
}
