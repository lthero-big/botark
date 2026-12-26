import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  extractExternalAttachments,
  parseHubMessageContent
} from '@/lib/hubMessageParser'
import { normalizeServerUrl } from '@/services/hubClient'
import { makeHubScopeKey, useHubConnectionStore } from './hubConnectionStore'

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
})
