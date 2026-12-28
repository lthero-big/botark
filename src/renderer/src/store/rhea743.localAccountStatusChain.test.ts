import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { AdapterEvent, AdapterListener, PlatformAdapter, PlatformId } from '@adapters/types'
import {
  mapLocalAccountToBotAvailability,
  resolveLocalAccountStatus
} from '@shared/hub/localAccountStatus'
import { startAdapterBridge } from '@/services/adapterBridge'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { sanitizePersisted } from '@/store/delivery'
import type { BotAccount } from '@/types'

const NOW = 1_760_000_000_000

function makeAccount(id: string, platformId: PlatformId, patch: Partial<BotAccount> = {}): BotAccount {
  return {
    id,
    platformId,
    displayName: `${platformId} Synthetic`,
    handle: `${platformId}@synthetic.local`,
    status: 'offline',
    ...patch
  }
}

describe('RHEA-743 end-to-end local account status chain (store + sanitizePersisted + adapterBridge + availability)', () => {
  const initialAccounts = useBotStore.getState().accounts
  const initialBots = useBotStore.getState().bots

  beforeEach(() => {
    useBotStore.setState({
      accounts: {
        acc_muse: makeAccount('acc_muse', 'meta-muse', { status: 'offline' }),
        acc_dot: makeAccount('acc_dot', 'dot', { status: 'offline' }),
        acc_hark: makeAccount('acc_hark', 'hark', { status: 'offline' }),
        acc_grok: makeAccount('acc_grok', 'grok', { status: 'offline' }),
        acc_cue: makeAccount('acc_cue', 'cue', { status: 'offline' }),
        acc_agy: makeAccount('acc_agy', 'antigravity', { status: 'offline' }),
        acc_today: makeAccount('acc_today', 'today', { status: 'offline' })
      }
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    flushWorkspacePersistence()
    useBotStore.setState({ accounts: initialAccounts, bots: initialBots })
  })

  it('keeps Dot/Hark/Antigravity/Today/Grok fine-grained awaiting_auth, proxy, timeout & no_agent states through botStore.setAccountStatus -> resolveLocalAccountStatus -> mapLocalAccountToBotAvailability', () => {
    const store = useBotStore.getState()

    // 1. Dot HTTP 401 error (no explicit meta) -> awaiting_auth + expired + red dot
    store.setAccountStatus('acc_dot', 'error', 'HTTP 401 Unauthorized: token expired')
    const dotAcc = useBotStore.getState().accounts.acc_dot!
    expect(dotAcc.gatewayState).toBe('awaiting_auth')
    const dotView = resolveLocalAccountStatus({ ...dotAcc, locale: 'zh' })
    expect(dotView.gatewayState).toBe('awaiting_auth')
    expect(dotView.authExpired).toBe(true)
    expect(dotView.dotTone).toBe('error')
    expect(dotView.avatarStatus).toBe('error')
    expect(dotView.gatewayLabel).toBe('授权已失效')
    const dotAvail = mapLocalAccountToBotAvailability({ account: dotAcc, isElectron: true, nowMs: NOW })
    expect(dotAvail.providerAuthState).toBe('expired')
    expect(dotAvail.state).toBe('degraded_error')
    expect(dotAvail.dotTone).toBe('error')

    // 2. Dot offline with 401 session expired -> still red 授权已失效 (never gray 离线)
    store.setAccountStatus('acc_dot', 'offline', 'HTTP 401 session expired')
    const dotOffView = resolveLocalAccountStatus({ ...useBotStore.getState().accounts.acc_dot!, locale: 'zh' })
    expect(dotOffView.gatewayState).toBe('awaiting_auth')
    expect(dotOffView.authExpired).toBe(true)
    expect(dotOffView.dotTone).toBe('error')
    expect(dotOffView.avatarStatus).toBe('error')
    expect(dotOffView.gatewayLabel).toBe('授权已失效')

    // 3. Hark missing login -> awaiting_auth + 待登录 (not plain 离线)
    store.setAccountStatus('acc_hark', 'offline', '未登录 Hark')
    const harkView = resolveLocalAccountStatus({ ...useBotStore.getState().accounts.acc_hark!, locale: 'zh' })
    expect(harkView.gatewayState).toBe('awaiting_auth')
    expect(harkView.authExpired).toBe(false)
    expect(harkView.dotTone).toBe('offline')
    expect(harkView.gatewayLabel).toBe('待登录')

    // 4. Antigravity proxy error & Today timeout -> error + distinct labels
    store.setAccountStatus('acc_agy', 'error', 'ERR_PROXY_CONNECTION_FAILED via socks5://127.0.0.1:7890')
    const agyView = resolveLocalAccountStatus({ ...useBotStore.getState().accounts.acc_agy!, locale: 'zh' })
    expect(agyView.failureKind).toBe('proxy')
    expect(agyView.gatewayState).toBe('error')
    expect(agyView.dotTone).toBe('error')
    expect(agyView.gatewayLabel).toBe('代理异常')

    store.setAccountStatus('acc_today', 'error', 'ETIMEDOUT connecting to Today endpoint')
    const todayView = resolveLocalAccountStatus({ ...useBotStore.getState().accounts.acc_today!, locale: 'zh' })
    expect(todayView.failureKind).toBe('timeout')
    expect(todayView.gatewayState).toBe('error')
    expect(todayView.gatewayLabel).toBe('连接超时')

    // 5. Grok no_agent -> error (never busy/Running), then recovers cleanly to ready on online
    store.setAccountStatus('acc_grok', 'error', '已登录，但暂无可用 Agent')
    const grokNoAgent = resolveLocalAccountStatus({ ...useBotStore.getState().accounts.acc_grok!, locale: 'zh' })
    expect(grokNoAgent.failureKind).toBe('no_agent')
    expect(grokNoAgent.gatewayState).toBe('error')
    expect(grokNoAgent.isReady).toBe(false)

    store.setAccountStatus('acc_grok', 'online', undefined)
    const grokReady = resolveLocalAccountStatus({ ...useBotStore.getState().accounts.acc_grok!, locale: 'zh' })
    expect(grokReady.gatewayState).toBe('ready')
    expect(grokReady.dotTone).toBe('online')
    expect(grokReady.isReady).toBe(true)
  })

  it('keeps gatewayState/runState synchronized across disconnectAccount, login transitions, and restart sanitizePersisted', async () => {
    const store = useBotStore.getState()

    // Muse is ready + running, then disconnected -> MUST NOT stay green or running
    store.setAccountStatus('acc_muse', 'busy', undefined, { gatewayState: 'ready', runState: 'running' })
    expect(useBotStore.getState().accounts.acc_muse).toMatchObject({
      status: 'busy',
      gatewayState: 'ready',
      runState: 'running'
    })

    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      disconnect: vi.fn().mockResolvedValue(undefined)
    } as unknown as PlatformAdapter)
    await useBotStore.getState().disconnectAccount('acc_muse')
    const afterDisconnect = useBotStore.getState().accounts.acc_muse!
    expect(afterDisconnect.status).toBe('offline')
    expect(afterDisconnect.gatewayState).toBe('offline')
    expect(afterDisconnect.runState).toBe('idle')
    const discView = resolveLocalAccountStatus({ ...afterDisconnect, locale: 'zh' })
    expect(discView.isReady).toBe(false)
    expect(discView.dotTone).toBe('offline')

    // Cue starts offline (gatewayState: 'offline'), then connects to online -> MUST become ready/green immediately
    store.setAccountStatus('acc_cue', 'offline', '未登录 Cue')
    expect(useBotStore.getState().accounts.acc_cue?.gatewayState).toBe('awaiting_auth')
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      connect: vi.fn().mockResolvedValue('online')
    } as unknown as PlatformAdapter)
    await useBotStore.getState().connectAccount('acc_cue')
    const afterCueConnect = useBotStore.getState().accounts.acc_cue!
    expect(afterCueConnect.status).toBe('online')
    expect(afterCueConnect.gatewayState).toBe('ready')
    expect(resolveLocalAccountStatus({ ...afterCueConnect, locale: 'zh' }).isReady).toBe(true)

    // Restart hydration via sanitizePersisted strips ephemeral gatewayState/runState and resets busy/connecting -> offline
    const hydrated = sanitizePersisted({
      accounts: {
        acc_busy: makeAccount('acc_busy', 'meta-muse', {
          status: 'busy',
          gatewayState: 'ready',
          runState: 'running',
          pending: true
        }),
        acc_conn: makeAccount('acc_conn', 'meta-muse', {
          status: 'connecting',
          gatewayState: 'reconnecting',
          runState: 'idle',
          statusDetail: 'gateway closed (4002 heartbeat timeout)'
        })
      }
    })
    expect(hydrated.accounts?.acc_busy).toMatchObject({ status: 'offline', pending: false })
    expect(hydrated.accounts?.acc_busy?.gatewayState).toBeUndefined()
    expect(hydrated.accounts?.acc_busy?.runState).toBeUndefined()
    expect(resolveLocalAccountStatus({ ...hydrated.accounts!.acc_busy!, locale: 'zh' }).isReady).toBe(false)

    expect(hydrated.accounts?.acc_conn).toMatchObject({ status: 'offline', pending: false })
    expect(hydrated.accounts?.acc_conn?.gatewayState).toBeUndefined()
    expect(resolveLocalAccountStatus({ ...hydrated.accounts!.acc_conn!, locale: 'zh' }).isReady).toBe(false)
  })

  it('preserves unready gatewayState when adapterBridge receives an approvals event during Muse reconnect', () => {
    const listeners = new Set<AdapterListener>()
    const fakeMuseAdapter = {
      id: 'meta-muse' as const,
      subscribe: (fn: AdapterListener) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      }
    } as unknown as PlatformAdapter
    vi.spyOn(adapterRegistry, 'list').mockReturnValue([fakeMuseAdapter])
    const stopBridge = startAdapterBridge()
    try {
      const emit = (event: AdapterEvent) => {
        for (const fn of listeners) fn(event)
      }

      emit({
        type: 'status',
        accountId: 'acc_muse',
        status: 'connecting',
        gatewayState: 'reconnecting',
        runState: 'idle',
        detail: 'gateway closed (4002 heartbeat timeout)'
      })
      expect(useBotStore.getState().accounts.acc_muse).toMatchObject({
        status: 'connecting',
        gatewayState: 'reconnecting',
        runState: 'idle'
      })

      // Approval arrives while gateway is still reconnecting -> MUST NOT flip gatewayState to 'ready'!
      emit({
        type: 'approvals',
        accountId: 'acc_muse',
        pending: [
          {
            id: 'appr_1',
            approvalType: 'tool',
            status: 'pending',
            title: 'Synthetic approval',
            decisionOptions: ['allow_once', 'deny']
          }
        ]
      })
      const afterApproval = useBotStore.getState().accounts.acc_muse!
      expect(afterApproval.gatewayState).toBe('reconnecting')
      expect(afterApproval.runState).toBe('awaiting_approval')
      expect(afterApproval.status).toBe('connecting')
      const view = resolveLocalAccountStatus({ ...afterApproval, locale: 'zh' })
      expect(view.isReady).toBe(false)
      expect(view.dotTone).toBe('attention')
      expect(view.runState).toBe('awaiting_approval')
      expect(view.showRunBadge).toBe(true)
    } finally {
      stopBridge()
    }
  })
})
