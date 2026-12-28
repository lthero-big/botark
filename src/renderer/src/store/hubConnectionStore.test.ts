import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  extractExternalAttachments,
  parseHubMessageContent
} from '@/lib/hubMessageParser'
import { normalizeServerUrl } from '@/services/hubClient'
import {
  deduplicateServerProfiles,
  makeHubScopeKey,
  useHubConnectionStore,
  type HubServerProfile
} from './hubConnectionStore'

interface PreviewHandle {
  hubA: {
    hubId: string
    baseUrl: string
    wsUrl: string
    pairingTokens: { work: string; workBackup: string; home: string }
  }
  hubB: {
    hubId: string
    baseUrl: string
    wsUrl: string
    pairingTokens: { home: string; homeBackup: string }
  }
  stop: () => Promise<void>
}

async function launchIsolatedDualHub(): Promise<PreviewHandle> {
  const modPath = '../../../../scripts/start-isolated-web-preview.mjs'
  const mod = (await import(/* @vite-ignore */ modPath)) as {
    startIsolatedWebPreview: (opts: { portA: number; portB: number }) => Promise<PreviewHandle>
  }
  return mod.startIsolatedWebPreview({ portA: 0, portB: 0 })
}

function resetStore() {
  useHubConnectionStore.setState({
    profiles: [],
    activeProfileId: null,
    activeAccountId: null,
    scopedData: {},
    wsStatus: 'disconnected',
    wsLastRevokeReason: null,
    syncing: false,
    pendingSwitch: null,
    notice: null
  })
}

describe('hubClient URL validation & hubMessageParser', () => {
  it('allows loopback http:// and remote https:// while rejecting plaintext non-loopback URLs', () => {
    expect(normalizeServerUrl('http://127.0.0.1:18741/')).toMatchObject({
      ok: true,
      endpointUrl: 'http://127.0.0.1:18741',
      wsUrl: 'ws://127.0.0.1:18741/api/hub/v1/ws',
      isLoopback: true
    })
    expect(normalizeServerUrl('https://hub.botark.example/')).toMatchObject({
      ok: true,
      endpointUrl: 'https://hub.botark.example',
      wsUrl: 'wss://hub.botark.example/api/hub/v1/ws',
      isLoopback: false
    })
    expect(normalizeServerUrl('http://hub.botark.example').ok).toBe(false)
    expect(normalizeServerUrl('http://user:pass@127.0.0.1:18741').ok).toBe(false)
    expect(normalizeServerUrl('javascript:alert(1)').ok).toBe(false)
  })

  it('extracts and blocks external media URLs in long markdown messages by default', () => {
    const md = [
      '## 架构对比',
      '### 1. 延迟分析',
      '![外部图表](https://cdn.example.invalid/chart.png)',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |'
    ].join('\n')

    const parsed = parseHubMessageContent(md)
    expect(parsed.kind).toBe('long_markdown')
    if (parsed.kind === 'long_markdown') {
      expect(parsed.externalAttachments).toHaveLength(1)
      expect(parsed.externalAttachments[0]?.url).toBe('https://cdn.example.invalid/chart.png')
      expect(parsed.externalAttachments[0]?.authorized).toBe(false)
      expect(parsed.markdown).not.toContain('![外部图表](https://cdn.example.invalid/chart.png)')
    }

    const extracted = extractExternalAttachments('hello ![img](https://a.test/x.png)')
    expect(extracted.attachments).toHaveLength(1)
  })

  it('deduplicates duplicate same-origin server profiles by normalized endpointUrl and hubId (RHEA-658)', () => {
    const mkProfile = (overrides: Partial<HubServerProfile>): HubServerProfile => ({
      id: 'srv_1',
      displayName: '当前同源服务器 (hub-152-lab)',
      endpointUrl: 'http://127.0.0.1:18842',
      wsUrl: 'ws://127.0.0.1:18842/api/hub/v1/ws',
      hubId: 'hub-152-lab',
      hubVersion: '0.27.0',
      protocolVersion: 'hub-protocol/1.0',
      minClientVersion: '0.27.0',
      compatibility: null,
      latencyMs: 5,
      serverTimeMs: Date.now(),
      clockOffsetMs: 0,
      tlsEnabled: false,
      userAuthEnabled: true,
      connectionState: 'connected',
      lastError: null,
      lastProbedAtMs: Date.now(),
      accounts: [],
      ...overrides
    })

    const dupA = mkProfile({ id: 'srv_same_1', endpointUrl: 'http://127.0.0.1:18842/' })
    const dupB = mkProfile({
      id: 'srv_same_2',
      endpointUrl: 'http://127.0.0.1:18842',
      accounts: [
        {
          accountId: 'acct_lab_main',
          tenantId: 'default',
          ownerId: 'usr_lab_tester',
          deviceId: 'dev_1',
          deviceName: 'Web',
          deviceKeyFingerprint: 'fp_1',
          sessionId: 'sess_1',
          accessToken: 'tok_1',
          refreshToken: 'ref_1',
          accessExpiresAtMs: Date.now() + 600_000,
          refreshExpiresAtMs: Date.now() + 86_400_000,
          scopes: ['sync:read'],
          pairedAtMs: Date.now()
        }
      ]
    })
    const dupLocalhostSameHub = mkProfile({
      id: 'srv_same_3',
      endpointUrl: 'http://localhost:18842',
      hubId: 'hub-152-lab'
    })
    const otherHub = mkProfile({
      id: 'srv_other',
      displayName: 'Secondary Hub',
      endpointUrl: 'http://127.0.0.1:19999',
      hubId: 'hub-other-2'
    })

    const merged = deduplicateServerProfiles(
      [dupA, dupB, dupLocalhostSameHub, otherHub],
      'srv_same_1',
      'http://127.0.0.1:18842'
    )
    expect(merged.profiles).toHaveLength(2)
    const canonicalSameOrigin = merged.profiles.find((p) => p.hubId === 'hub-152-lab')!
    expect(canonicalSameOrigin.endpointUrl).toBe('http://127.0.0.1:18842')
    expect(canonicalSameOrigin.accounts).toHaveLength(1)
    expect(canonicalSameOrigin.accounts[0]?.accountId).toBe('acct_lab_main')
    expect(merged.activeProfileId).toBe(canonicalSameOrigin.id)

    // Store addOrUpdateProfile with trailing slash / duplicate URL never creates a second entry
    resetStore()
    const first = useHubConnectionStore.getState().addOrUpdateProfile({
      displayName: '当前同源服务器',
      endpointUrl: 'http://127.0.0.1:18842'
    })
    const second = useHubConnectionStore.getState().addOrUpdateProfile({
      displayName: '当前同源服务器 (hub-152-lab)',
      endpointUrl: 'http://127.0.0.1:18842/'
    })
    expect(first.ok && second.ok).toBe(true)
    if (first.ok && second.ok) {
      expect(second.profileId).toBe(first.profileId)
    }
    expect(useHubConnectionStore.getState().profiles).toHaveLength(1)
  })
})

describe('useHubConnectionStore real dual-Hub loopback integration', () => {
  let preview: PreviewHandle

  beforeEach(async () => {
    resetStore()
    preview = await launchIsolatedDualHub()
  })

  afterEach(async () => {
    useHubConnectionStore.getState().disconnectActive()
    resetStore()
    await preview.stop()
  })

  it('completes real pairing, token refresh, message send, offline outbox isolation across Hub A <-> Hub B, 503 offline node alert, shared->isolated revocation, and device revocation', async () => {
    const store = useHubConnectionStore.getState()

    // 1. Add & probe Hub A and Hub B
    const addedA = store.addOrUpdateProfile({
      displayName: 'Hub A (Work)',
      endpointUrl: preview.hubA.baseUrl
    })
    const addedB = store.addOrUpdateProfile({
      displayName: 'Hub B (Home)',
      endpointUrl: preview.hubB.baseUrl
    })
    expect(addedA.ok && addedB.ok).toBe(true)
    if (!addedA.ok || !addedB.ok) return

    const probedA = await store.probeProfile(addedA.profileId)
    expect(probedA.ok).toBe(true)
    const profileA = useHubConnectionStore.getState().profiles.find((p) => p.id === addedA.profileId)!
    expect(profileA.hubId).toBe('hub-work-a')
    expect(profileA.protocolVersion).toBe('hub-protocol/1.0')
    expect(profileA.compatibility?.mode).toBe('full')

    // 2. Pair Hub A (work account) using real one-time pairing token
    const pairedA = await store.pairWithServer(addedA.profileId, {
      pairingToken: preview.hubA.pairingTokens.work,
      deviceName: 'Vitest Web Client'
    })
    expect(pairedA.ok).toBe(true)
    if (!pairedA.ok) return
    expect(pairedA.accountId).toBe('work')

    // Verify both duplicate-name Grok bots ("每日新闻推荐") are visible in shared_workspace
    const scopeA = useHubConnectionStore.getState().getActiveScopedData()!
    const newsBotsBefore = scopeA.bots.filter((b) => b.displayName === '每日新闻推荐')
    expect(newsBotsBefore).toHaveLength(2)
    expect(newsBotsBefore.map((b) => b.route.accountId).sort()).toEqual(['home', 'work'])

    // 3. Refresh short-lived token via POST /api/hub/v1/sessions/refresh
    const tokenBefore = useHubConnectionStore.getState().getActiveSession()!.accessToken
    expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(true)
    const tokenAfter = useHubConnectionStore.getState().getActiveSession()!.accessToken
    expect(tokenAfter).not.toBe(tokenBefore)

    // 4. Send real message to Hub A group boardroom
    await useHubConnectionStore.getState().selectConversation('conv_group_boardroom')
    const sentA = await useHubConnectionStore.getState().sendMessage({
      conversationId: 'conv_group_boardroom',
      text: 'HUB_A_REAL_LIVE_MESSAGE'
    })
    expect(sentA.ok).toBe(true)
    expect(
      useHubConnectionStore
        .getState()
        .getActiveScopedData()!
        .messagesByConversationId['conv_group_boardroom']?.some(
          (m) => m.text === 'HUB_A_REAL_LIVE_MESSAGE'
        )
    ).toBe(true)

    // 5. Targeting offline Desktop local execution node hits real 503 EXECUTION_NODE_OFFLINE
    await useHubConnectionStore.getState().selectConversation('conv_dm_desktop_node')
    const offlineSend = await useHubConnectionStore.getState().sendMessage({
      conversationId: 'conv_dm_desktop_node',
      text: '执行本地桌面构建检查'
    })
    expect(offlineSend.ok).toBe(false)
    if (!offlineSend.ok) {
      expect(offlineSend.code).toBe('EXECUTION_NODE_OFFLINE')
    }
    expect(useHubConnectionStore.getState().getActiveScopedData()!.offlineNodeAlert?.code).toBe(
      'EXECUTION_NODE_OFFLINE'
    )

    // 6. Disconnect Hub A, enqueue offline outbox message, pair Hub B, confirm unsynced switch warning & zero leakage
    useHubConnectionStore.getState().disconnectActive()
    const queued = await useHubConnectionStore.getState().sendMessage({
      conversationId: 'conv_group_boardroom',
      text: 'HUB_A_OFFLINE_OUTBOX_ONLY'
    })
    expect(queued).toEqual({ ok: true, queued: true })
    expect(useHubConnectionStore.getState().getActiveScopedData()!.offlineOutbox).toHaveLength(1)

    const pairedB = await useHubConnectionStore.getState().pairWithServer(addedB.profileId, {
      pairingToken: preview.hubB.pairingTokens.home,
      deviceName: 'Vitest Web Hub B'
    })
    expect(pairedB.ok).toBe(true)

    // Verify Hub B has same conversationId `conv_group_boardroom` with ZERO Hub A messages/outbox
    await useHubConnectionStore.getState().selectConversation('conv_group_boardroom')
    const scopeB = useHubConnectionStore.getState().getActiveScopedData()!
    expect(scopeB.hubId).toBe('hub-home-b')
    expect(scopeB.offlineOutbox).toHaveLength(0)
    const hubBMessages = scopeB.messagesByConversationId['conv_group_boardroom'] ?? []
    expect(hubBMessages.some((m) => m.text.includes('Hub B 隔离实证'))).toBe(true)
    expect(hubBMessages.some((m) => m.text.includes('HUB_A_'))).toBe(false)

    // Switch back to Hub A, reconnect & flush outbox
    expect(useHubConnectionStore.getState().requestSwitchTarget(addedA.profileId, 'work')).toBe(true)
    expect(await useHubConnectionStore.getState().reconnectActive()).toBe(true)
    const scopeAReconnected = useHubConnectionStore.getState().getActiveScopedData()!
    expect(scopeAReconnected.offlineOutbox).toHaveLength(0)
    await useHubConnectionStore.getState().selectConversation('conv_group_boardroom')
    expect(
      useHubConnectionStore
        .getState()
        .getActiveScopedData()!
        .messagesByConversationId['conv_group_boardroom']?.some(
          (m) => m.text === 'HUB_A_OFFLINE_OUTBOX_ONLY'
        )
    ).toBe(true)

    // 7. Switch Hub A `work` account from `shared_workspace` -> `isolated_account` -> `home` duplicate bot disappears!
    const switchedMode = await useHubConnectionStore
      .getState()
      .switchCollaborationMode('isolated_account')
    expect(switchedMode.ok).toBe(true)
    const botsAfterIsolate = useHubConnectionStore
      .getState()
      .getActiveScopedData()!
      .bots.filter((b) => b.displayName === '每日新闻推荐')
    expect(botsAfterIsolate).toHaveLength(1)
    expect(botsAfterIsolate[0]?.route.accountId).toBe('work')

    // 8. Revoke current device -> wipes scoped cache & credentials immediately
    expect(await useHubConnectionStore.getState().revokeCurrentDevice()).toBe(true)
    expect(useHubConnectionStore.getState().wsStatus).toBe('revoked')
    expect(useHubConnectionStore.getState().getActiveSession()).toBeNull()
    expect(
      useHubConnectionStore.getState().scopedData[makeHubScopeKey('hub-work-a', 'work')]
    ).toBeUndefined()
  })

  it('supports BotArk user login (/auth/login), /auth/me, /auth/devices, and clean /auth/logout via same-origin proxy', async () => {
    const eventStoreModPath = '../../../main/hubPrototype/eventStore.ts'
    const userAuthModPath = '../../../main/hubPrototype/userAuth.ts'
    const { HubStore } = (await import(/* @vite-ignore */ eventStoreModPath)) as {
      HubStore: new (opts: { hubId: string }) => {
        registerBot: (ctx: Record<string, string>, input: Record<string, unknown>) => unknown
        createConversation: (ctx: Record<string, string>, input: Record<string, unknown>) => unknown
      }
    }
    const { UserAuthGatewayServer, UserAuthStore } = (await import(
      /* @vite-ignore */ userAuthModPath
    )) as {
      UserAuthStore: new () => {
        ensureUser: (input: Record<string, unknown>) => {
          user: { userId: string; tenantId: string; accountId: string; displayName: string }
        }
      }
      UserAuthGatewayServer: new (opts: Record<string, unknown>) => {
        start: () => Promise<{ port: number; baseUrl: string }>
        stop: () => Promise<void>
      }
    }
    const proxyModPath = '../../../../scripts/hub-lab/proxy.mjs'
    const { createHubLabProxyServer } = (await import(/* @vite-ignore */ proxyModPath)) as {
      createHubLabProxyServer: (opts: {
        host: string
        port: number
        upstreamHost: string
        upstreamPort: number
      }) => {
        start: () => Promise<{ host: string; port: number; baseUrl: string }>
        stop: () => Promise<void>
      }
    }

    const store = new HubStore({ hubId: 'hub-user-auth-store-test' })
    const userStore = new UserAuthStore()
    const { user } = userStore.ensureUser({
      userId: 'usr_store_tester',
      username: 'store_tester',
      password: 'Synth-Store-Password-99!',
      displayName: 'Store Lab Tester',
      tenantId: 'default',
      accountId: 'acct_store_lab',
      role: 'admin'
    })
    store.registerBot(
      { tenantId: user.tenantId, accountId: user.accountId, actorId: user.userId, deviceId: 'seed' },
      {
        providerId: 'grok',
        botId: 'synth-grok',
        displayName: 'Grok (Synthetic)',
        locality: 'cloud_bot',
        onlineStatus: 'online',
        capabilities: ['analysis'],
        acceptsDelegation: true
      }
    )
    store.createConversation(
      { tenantId: user.tenantId, accountId: user.accountId, actorId: user.userId, deviceId: 'seed' },
      {
        conversationId: 'conv_store_dm',
        kind: 'dm',
        title: 'Grok (Synthetic)',
        participants: [
          { participantId: user.userId, kind: 'human', role: 'owner', displayName: user.displayName },
          {
            participantId: `hub-user-auth-store-test::grok::${user.accountId}::synth-grok`,
            kind: 'bot',
            role: 'bot',
            displayName: 'Grok (Synthetic)',
            platformId: 'grok',
            accountId: user.accountId,
            route: {
              hubId: 'hub-user-auth-store-test',
              providerId: 'grok',
              accountId: user.accountId,
              botId: 'synth-grok'
            }
          }
        ],
        idempotencyKey: 'seed-conv-store-dm'
      }
    )

    const gateway = new UserAuthGatewayServer({
      store,
      userStore,
      bootstrapToken: 'boot-store-auth-test',
      host: '127.0.0.1',
      port: 0,
      hubOptions: { hubId: 'hub-user-auth-store-test' }
    })
    const gwInfo = await gateway.start()
    const proxy = createHubLabProxyServer({
      host: '127.0.0.1',
      port: 0,
      upstreamHost: '127.0.0.1',
      upstreamPort: gwInfo.port
    })
    const proxyInfo = await proxy.start()

    try {
      const added = useHubConnectionStore.getState().addOrUpdateProfile({
        displayName: 'Same-Origin Lab Hub',
        endpointUrl: proxyInfo.baseUrl
      })
      expect(added.ok).toBe(true)
      if (!added.ok) return

      const probed = await useHubConnectionStore.getState().probeProfile(added.profileId)
      expect(probed.ok).toBe(true)
      const profile = useHubConnectionStore
        .getState()
        .profiles.find((p) => p.id === added.profileId)!
      expect(profile.userAuthEnabled).toBe(true)

      const loggedIn = await useHubConnectionStore.getState().loginWithPassword(added.profileId, {
        username: 'store_tester',
        password: 'Synth-Store-Password-99!',
        deviceName: 'Vitest Same-Origin Web'
      })
      expect(loggedIn.ok).toBe(true)
      if (!loggedIn.ok) return
      expect(loggedIn.user?.username).toBe('store_tester')

      const scoped = useHubConnectionStore.getState().getActiveScopedData()!
      expect(scoped.authMe?.user?.username).toBe('store_tester')
      expect(scoped.authDevices?.some((d) => d.deviceId === loggedIn.deviceId && d.isCurrent)).toBe(
        true
      )
      expect(scoped.previews.some((p) => p.conversationId === 'conv_store_dm')).toBe(true)

      // Refresh short-lived token via /api/hub/v1/auth/refresh
      const tok1 = useHubConnectionStore.getState().getActiveSession()!.accessToken
      expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(true)
      const tok2 = useHubConnectionStore.getState().getActiveSession()!.accessToken
      expect(tok2).not.toBe(tok1)

      // Logout clears local short-lived session, scoped data, and disconnects WS
      expect(await useHubConnectionStore.getState().logoutCurrentUser()).toBe(true)
      expect(useHubConnectionStore.getState().getActiveSession()).toBeNull()
      expect(useHubConnectionStore.getState().wsStatus).toBe('disconnected')
      expect(
        useHubConnectionStore.getState().scopedData[
          makeHubScopeKey('hub-user-auth-store-test', 'acct_store_lab')
        ]
      ).toBeUndefined()
    } finally {
      useHubConnectionStore.getState().disconnectActive()
      await proxy.stop()
      await gateway.stop()
    }
  })
})
