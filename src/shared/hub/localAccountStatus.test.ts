import { describe, expect, it } from 'vitest'
import {
  classifyGatewayFailure,
  mapLocalAccountToBotAvailability,
  resolveLocalAccountStatus,
  resolveMuseSessionAccountStatus
} from './localAccountStatus.ts'
import { resolveBotAvailability } from './botAvailability.ts'

const NOW = 1_760_000_000_000

describe('Orthogonal Local Account & Provider Gateway Status (RHEA-743)', () => {
  describe('Muse gateway readiness vs run activity separation', () => {
    it('native-ready Muse (ready=true, phase=ready, hook=none) is green ready with NO "Waiting for muse.ai gateway…"', () => {
      const mapped = resolveMuseSessionAccountStatus({
        signedIn: true,
        ready: true,
        hook: 'none',
        transport: 'native',
        pendingApprovals: 0,
        phase: 'ready'
      })
      expect(mapped.status).toBe('online')
      expect(mapped.gatewayState).toBe('ready')
      expect(mapped.runState).toBe('idle')
      expect(mapped.isReady).toBe(true)
      expect(mapped.detail).toBeUndefined()
    })

    it('never marks Muse green or Idle while waiting for gateway (connecting / hydrating / waking-vm / reloading)', () => {
      for (const phase of ['connecting', 'hydrating', 'waking-vm', 'reloading'] as const) {
        const mapped = resolveMuseSessionAccountStatus({
          signedIn: true,
          ready: false,
          hook: 'none',
          transport: 'none',
          pendingApprovals: 0,
          phase
        })
        expect(mapped.status).toBe('connecting')
        expect(mapped.gatewayState).toBe('connecting')
        expect(mapped.runState).toBe('idle')
        expect(mapped.isReady).toBe(false)
        expect(mapped.detail).toBeTruthy()

        const view = resolveLocalAccountStatus({
          platformId: 'meta-muse',
          status: mapped.status,
          statusDetail: mapped.detail,
          gatewayState: mapped.gatewayState,
          runState: mapped.runState,
          locale: 'zh'
        })
        expect(view.dotTone).toBe('attention')
        expect(view.isReady).toBe(false)
        expect(view.showRunBadge).toBe(false)
        expect(view.summaryLabel).not.toContain('空闲')
      }
    })

    it('defensively demotes stale persisted 0.27.1 snapshots showing online + Waiting for muse.ai gateway…', () => {
      const view = resolveLocalAccountStatus({
        platformId: 'meta-muse',
        status: 'online',
        statusDetail: 'Waiting for muse.ai gateway…',
        locale: 'zh'
      })
      expect(view.gatewayState).toBe('connecting')
      expect(view.connectionStatus).toBe('connecting')
      expect(view.dotTone).toBe('attention')
      expect(view.isReady).toBe(false)
      expect(view.showRunBadge).toBe(false)
      expect(view.gatewayLabel).toBe('等待网关')
    })

    it('distinguishes reconnecting (sleep/wake 4002, proxy switch) and preserves running state orthogonally', () => {
      const sleepDrop = resolveMuseSessionAccountStatus(
        {
          signedIn: true,
          ready: false,
          hook: 'none',
          transport: 'none',
          pendingApprovals: 0,
          phase: 'reconnecting',
          phaseDetail: 'gateway closed (4002 heartbeat timeout)',
          gatewayErrorCode: 'closed'
        },
        { activeTurn: true }
      )
      expect(sleepDrop.status).toBe('connecting')
      expect(sleepDrop.gatewayState).toBe('reconnecting')
      expect(sleepDrop.runState).toBe('running')
      expect(sleepDrop.isReady).toBe(false)

      const view = resolveLocalAccountStatus({
        platformId: 'meta-muse',
        status: sleepDrop.status,
        statusDetail: sleepDrop.detail,
        gatewayState: sleepDrop.gatewayState,
        runState: sleepDrop.runState,
        locale: 'zh'
      })
      expect(view.dotTone).toBe('attention')
      expect(view.failureKind).toBe('sleep_resume')
      expect(view.gatewayLabel).toBe('重连中')
      expect(view.runLabel).toBe('运行中')
      expect(view.showRunBadge).toBe(true)
    })

    it('maps gateway errors (timeout, proxy failure, CVM owner verification) and signed-out/expired auth explicitly', () => {
      const cvm = resolveMuseSessionAccountStatus({
        signedIn: true,
        ready: false,
        hook: 'none',
        pendingApprovals: 0,
        phase: 'error',
        gatewayErrorCode: 'cvm_required',
        phaseDetail: 'Muse needs Owner verification (CVM) — finish it in the web session'
      })
      expect(cvm.status).toBe('error')
      expect(cvm.gatewayState).toBe('awaiting_auth')
      expect(cvm.isReady).toBe(false)

      const timeout = resolveMuseSessionAccountStatus({
        signedIn: true,
        ready: false,
        hook: 'none',
        pendingApprovals: 0,
        phase: 'error',
        gatewayErrorCode: 'timeout',
        phaseDetail: 'noise handshake timeout'
      })
      expect(timeout.status).toBe('error')
      expect(timeout.gatewayState).toBe('error')
      expect(timeout.isReady).toBe(false)

      const expired = resolveMuseSessionAccountStatus({
        signedIn: false,
        ready: false,
        hook: 'none',
        pendingApprovals: 0,
        phase: 'signed-out',
        gatewayErrorCode: 'signed_out',
        phaseDetail: 'Muse session expired or was signed out — sign in again'
      })
      expect(expired.status).toBe('offline')
      expect(expired.gatewayState).toBe('awaiting_auth')
      expect(expired.isReady).toBe(false)

      const expiredView = resolveLocalAccountStatus({
        platformId: 'meta-muse',
        status: expired.status,
        statusDetail: expired.detail,
        gatewayState: expired.gatewayState,
        runState: expired.runState,
        locale: 'zh'
      })
      expect(expiredView.authExpired).toBe(true)
      expect(expiredView.dotTone).toBe('error')
      expect(expiredView.gatewayLabel).toBe('授权已失效')
    })

    it('separates confirmed ready + running / awaiting_approval and preserves duplicate account warning', () => {
      const running = resolveMuseSessionAccountStatus(
        {
          signedIn: true,
          ready: true,
          hook: 'none',
          transport: 'native',
          pendingApprovals: 0,
          phase: 'ready',
          duplicateAccountId: 'acc_other'
        },
        { activeTurn: true }
      )
      expect(running.status).toBe('busy')
      expect(running.gatewayState).toBe('ready')
      expect(running.runState).toBe('running')
      expect(running.isReady).toBe(true)
      expect(running.detail).toContain('同一个 Muse 账号')

      const approval = resolveMuseSessionAccountStatus(
        {
          signedIn: true,
          ready: true,
          hook: 'none',
          transport: 'native',
          pendingApprovals: 1,
          phase: 'ready'
        },
        { activeTurn: true }
      )
      expect(approval.status).toBe('attention')
      expect(approval.gatewayState).toBe('ready')
      expect(approval.runState).toBe('awaiting_approval')
    })
  })

  describe('All local/closed-source & cloud platform failure classifications', () => {
    const ALL_PLATFORMS = [
      'meta-muse',
      'grok',
      'dot',
      'hark',
      'hermes',
      'antigravity',
      'cue',
      'ds-bot',
      'gemini-web',
      'orca',
      'today',
      'gemini',
      'qwen',
      'doubao'
    ] as const

    it('never shows green dot across all platforms when connecting, reconnecting, offline, expired, or errored', () => {
      for (const platformId of ALL_PLATFORMS) {
        const connecting = resolveLocalAccountStatus({
          platformId,
          status: 'connecting',
          statusDetail: 'Connecting to gateway…'
        })
        expect(connecting.dotTone).toBe('attention')
        expect(connecting.isReady).toBe(false)

        const offline = resolveLocalAccountStatus({
          platformId,
          status: 'offline'
        })
        expect(offline.dotTone).toBe('offline')
        expect(offline.isReady).toBe(false)

        const authExpired = resolveLocalAccountStatus({
          platformId,
          status: 'error',
          statusDetail: 'HTTP 401 Unauthorized: token expired'
        })
        expect(authExpired.gatewayState).toBe('awaiting_auth')
        expect(authExpired.authExpired).toBe(true)
        expect(authExpired.dotTone).toBe('error')
        expect(authExpired.isReady).toBe(false)

        const proxyErr = resolveLocalAccountStatus({
          platformId,
          status: 'error',
          statusDetail: 'ERR_PROXY_CONNECTION_FAILED via socks5://127.0.0.1:7890'
        })
        expect(proxyErr.failureKind).toBe('proxy')
        expect(proxyErr.gatewayState).toBe('error')
        expect(proxyErr.dotTone).toBe('error')
        expect(proxyErr.isReady).toBe(false)

        const ready = resolveLocalAccountStatus({
          platformId,
          status: 'online'
        })
        expect(ready.gatewayState).toBe('ready')
        expect(ready.dotTone).toBe('online')
        expect(ready.isReady).toBe(true)
      }
    })

    it('classifies Grok no-agent, proxy rebind, timeout, missing login, and sleep/wake drops accurately', () => {
      expect(classifyGatewayFailure({ detail: '已登录，但暂无可用 Agent', status: 'error' })).toMatchObject({
        kind: 'no_agent',
        gatewayState: 'error',
        dotTone: 'error'
      })
      expect(classifyGatewayFailure({ detail: 'Proxy updated — reconnecting to Muse gateway…', status: 'connecting' })).toMatchObject({
        kind: 'proxy',
        gatewayState: 'reconnecting',
        dotTone: 'attention'
      })
      expect(classifyGatewayFailure({ detail: 'websocket open timeout', errorCode: 'timeout', status: 'error' })).toMatchObject({
        kind: 'timeout',
        gatewayState: 'error',
        dotTone: 'error'
      })
      expect(classifyGatewayFailure({ detail: '未登录 Hark', status: 'offline' })).toMatchObject({
        kind: 'auth_missing',
        gatewayState: 'awaiting_auth',
        authExpired: false,
        dotTone: 'offline'
      })
      expect(classifyGatewayFailure({ detail: 'gateway closed (4002 heartbeat timeout)', status: 'connecting' })).toMatchObject({
        kind: 'sleep_resume',
        gatewayState: 'reconnecting',
        dotTone: 'attention'
      })
    })
  })

  describe('Reuse of RHEA-658 orthogonal BotAvailability state machine', () => {
    it('prevents resolveBotAvailability from reporting green local_online while gatewayState is connecting/reconnecting', () => {
      const connecting = resolveBotAvailability({
        providerId: 'meta-muse',
        locality: 'desktop_local_node',
        providerAuthState: 'authenticated',
        gatewayState: 'connecting',
        gatewayDetail: 'Waiting for muse.ai gateway…',
        nodeHealth: 'online',
        lastHeartbeatAtMs: NOW - 2_000,
        nowMs: NOW
      })
      expect(connecting.state).toBe('waiting_local_node')
      expect(connecting.dotTone).toBe('attention')
      expect(connecting.isAvailable).toBe(false)
      expect(connecting.isHealthyNormal).toBe(false)
      expect(connecting.errorCode).toBe('PROVIDER_GATEWAY_CONNECTING')

      const reconnecting = mapLocalAccountToBotAvailability({
        account: {
          platformId: 'meta-muse',
          status: 'connecting',
          gatewayState: 'reconnecting',
          runState: 'idle',
          statusDetail: 'gateway closed (4002 heartbeat timeout)'
        },
        isElectron: true,
        nowMs: NOW
      })
      expect(reconnecting.state).toBe('waiting_local_node')
      expect(reconnecting.dotTone).toBe('attention')
      expect(reconnecting.isAvailable).toBe(false)
      expect(reconnecting.errorCode).toBe('PROVIDER_GATEWAY_RECONNECTING')

      const confirmedReady = mapLocalAccountToBotAvailability({
        account: {
          platformId: 'meta-muse',
          status: 'online',
          gatewayState: 'ready',
          runState: 'idle'
        },
        isElectron: true,
        nowMs: NOW
      })
      expect(confirmedReady.state).toBe('local_online')
      expect(confirmedReady.dotTone).toBe('online')
      expect(confirmedReady.isAvailable).toBe(true)
      expect(confirmedReady.isHealthyNormal).toBe(true)
    })

    it('guards against stale contradictory gatewayState (logout/restart offline vs post-login online) and refines coarse error/offline states', () => {
      // Case 1: Logged out / restarted account with stale gatewayState='ready', runState='running'
      const signedOut = resolveLocalAccountStatus({
        platformId: 'meta-muse',
        status: 'offline',
        gatewayState: 'ready',
        runState: 'running',
        statusDetail: 'Signed out',
        locale: 'zh'
      })
      expect(signedOut.gatewayState).toBe('offline')
      expect(signedOut.runState).toBe('idle')
      expect(signedOut.dotTone).toBe('offline')
      expect(signedOut.avatarStatus).toBe('offline')
      expect(signedOut.connectionStatus).toBe('offline')
      expect(signedOut.isReady).toBe(false)
      expect(signedOut.gatewayLabel).toBe('离线')

      // Case 2: Post-login account with stale gatewayState='offline'
      const loggedInCue = resolveLocalAccountStatus({
        platformId: 'cue',
        status: 'online',
        gatewayState: 'offline',
        locale: 'zh'
      })
      expect(loggedInCue.gatewayState).toBe('ready')
      expect(loggedInCue.dotTone).toBe('online')
      expect(loggedInCue.avatarStatus).toBe('online')
      expect(loggedInCue.isReady).toBe(true)
      expect(loggedInCue.gatewayLabel).toBe('已就绪')

      // Case 3: Coarse gatewayState='error' with 401 detail -> refined to awaiting_auth + expired
      const dot401Err = resolveLocalAccountStatus({
        platformId: 'dot',
        status: 'error',
        gatewayState: 'error',
        statusDetail: 'HTTP 401 Unauthorized: token expired',
        locale: 'zh'
      })
      expect(dot401Err.gatewayState).toBe('awaiting_auth')
      expect(dot401Err.authExpired).toBe(true)
      expect(dot401Err.dotTone).toBe('error')
      expect(dot401Err.avatarStatus).toBe('error')
      expect(dot401Err.gatewayLabel).toBe('授权已失效')
      const dotAvail = mapLocalAccountToBotAvailability({
        account: {
          platformId: 'dot',
          status: 'error',
          gatewayState: 'error',
          statusDetail: 'HTTP 401 Unauthorized: token expired'
        },
        isElectron: true,
        nowMs: NOW
      })
      expect(dotAvail.providerAuthState).toBe('expired')
      expect(dotAvail.state).toBe('degraded_error')
      expect(dotAvail.dotTone).toBe('error')

      // Case 4: Coarse gatewayState='offline' with 401 expired -> red avatar dot + 授权已失效
      const dot401Offline = resolveLocalAccountStatus({
        platformId: 'dot',
        status: 'offline',
        gatewayState: 'offline',
        statusDetail: 'HTTP 401 session expired',
        locale: 'zh'
      })
      expect(dot401Offline.gatewayState).toBe('awaiting_auth')
      expect(dot401Offline.authExpired).toBe(true)
      expect(dot401Offline.dotTone).toBe('error')
      expect(dot401Offline.avatarStatus).toBe('error')
      expect(dot401Offline.gatewayLabel).toBe('授权已失效')

      // Case 5: Coarse gatewayState='offline' with missing login -> 待登录
      const harkMissing = resolveLocalAccountStatus({
        platformId: 'hark',
        status: 'offline',
        gatewayState: 'offline',
        statusDetail: '未登录 Hark',
        locale: 'zh'
      })
      expect(harkMissing.gatewayState).toBe('awaiting_auth')
      expect(harkMissing.authExpired).toBe(false)
      expect(harkMissing.dotTone).toBe('offline')
      expect(harkMissing.avatarStatus).toBe('offline')
      expect(harkMissing.gatewayLabel).toBe('待登录')
    })
  })
})
