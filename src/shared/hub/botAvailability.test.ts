import { describe, expect, it } from 'vitest'
import {
  DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS,
  resolveBotAvailability,
  resolveEffectiveLocality,
  resolveHubBotAvailability,
  resolvePlatformTier
} from './botAvailability.ts'
import type { HubBotDirectoryItem, HubExecutionNodeStatus } from './types.ts'

const NOW = 1_760_000_000_000

describe('Orthogonal Bot Availability State Machine (RHEA-658)', () => {
  it('derives canonical tiers and enforces honest locality (T2 Grok without OAuth & T4 never become cloud)', () => {
    expect(resolvePlatformTier('gemini')).toBe('T1')
    expect(resolvePlatformTier('grok')).toBe('T2')
    expect(resolvePlatformTier('codex')).toBe('T2')
    expect(resolvePlatformTier('dot')).toBe('T2')
    expect(resolvePlatformTier('hermes')).toBe('T3')
    expect(resolvePlatformTier('meta-muse')).toBe('T4')
    expect(resolvePlatformTier('gemini-web')).toBe('T4')
    expect(resolvePlatformTier('antigravity')).toBe('T4')

    // Even if misconfigured as `cloud_bot`, T2 without verified OAuth & T4 resolve to desktop_local_node
    expect(
      resolveEffectiveLocality({
        providerId: 'grok',
        tier: 'T2',
        locality: 'cloud_bot',
        officialOAuthVerified: false
      })
    ).toBe('desktop_local_node')
    expect(
      resolveEffectiveLocality({
        providerId: 'meta-muse',
        tier: 'T4',
        locality: 'cloud_bot'
      })
    ).toBe('desktop_local_node')
    // T2 with verified official OAuth may use cloud
    expect(
      resolveEffectiveLocality({
        providerId: 'grok',
        tier: 'T2',
        locality: 'hub_cloud_connector',
        officialOAuthVerified: true
      })
    ).toBe('hub_cloud_connector')
  })

  it('State 1 (unconnected): unauthenticated bots never report online or confuse with local node offline', () => {
    const grokUnauth = resolveBotAvailability({
      providerId: 'grok',
      locality: 'desktop_local_node',
      providerAuthState: 'unauthenticated',
      nodeHealth: 'online',
      lastHeartbeatAtMs: NOW - 5_000,
      nowMs: NOW
    })
    expect(grokUnauth.state).toBe('unconnected')
    expect(grokUnauth.label).toBe('未连接')
    expect(grokUnauth.isAvailable).toBe(false)
    expect(grokUnauth.isHealthyNormal).toBe(false)
    expect(grokUnauth.recoveryAction).toBe('configure')
    expect(grokUnauth.officialWebUrl).toBe('https://x.ai/bot')

    const geminiUnauth = resolveBotAvailability({
      providerId: 'gemini',
      locality: 'hub_cloud_connector',
      providerAuthState: 'unauthenticated',
      nodeHealth: 'offline',
      nowMs: NOW
    })
    expect(geminiUnauth.state).toBe('unconnected')
    expect(geminiUnauth.isAvailable).toBe(false)
    expect(geminiUnauth.localNodeIndependent).toBe(true)
  })

  it('State 2 (cloud_ready + offline local node coexistence): T1/T3 cloud connectors stay cloud_ready when desktop node is offline', () => {
    const geminiCloud = resolveBotAvailability({
      providerId: 'gemini',
      locality: 'hub_cloud_connector',
      providerAuthState: 'authenticated',
      nodeHealth: 'offline',
      nodeDisplayName: 'Lthero-Win11',
      nodeOfflineReason: 'Desktop app closed',
      lastHeartbeatAtMs: NOW - 600_000,
      nowMs: NOW
    })
    expect(geminiCloud.state).toBe('cloud_ready')
    expect(geminiCloud.label).toBe('云端可用')
    expect(geminiCloud.isAvailable).toBe(true)
    expect(geminiCloud.isHealthyNormal).toBe(true)
    expect(geminiCloud.localNodeIndependent).toBe(true)
    expect(geminiCloud.heartbeatFresh).toBeNull()
    expect(geminiCloud.recoveryAction).toBe('none')

    const hermesGateway = resolveBotAvailability({
      providerId: 'hermes',
      locality: 'hub_private_gateway',
      providerAuthState: 'authenticated',
      nodeHealth: 'offline',
      nowMs: NOW
    })
    expect(hermesGateway.state).toBe('cloud_ready')
    expect(hermesGateway.effectiveLocality).toBe('hub_private_gateway')
    expect(hermesGateway.isAvailable).toBe(true)
    expect(hermesGateway.localNodeIndependent).toBe(true)
  })

  it('State 3 (local_online): authenticated T2/T4 local bots with online node and fresh heartbeat are local_online', () => {
    for (const providerId of ['grok', 'meta-muse', 'dot', 'codex', 'gemini-web', 'antigravity']) {
      const res = resolveBotAvailability({
        providerId,
        locality: 'desktop_local_node',
        providerAuthState: 'authenticated',
        nodeHealth: 'online',
        nodeId: 'node_mac_1',
        nodeDisplayName: 'MacBook Pro',
        lastHeartbeatAtMs: NOW - 15_000,
        nowMs: NOW
      })
      expect(res.state).toBe('local_online')
      expect(res.label).toBe('本机在线')
      expect(res.isAvailable).toBe(true)
      expect(res.isHealthyNormal).toBe(true)
      expect(res.heartbeatFresh).toBe(true)
      expect(res.localNodeIndependent).toBe(false)
    }
  })

  it('State 4 (waiting_local_node): authenticated T2/T4 bots transition to waiting_local_node on offline node OR stale heartbeat', () => {
    const grokNodeOffline = resolveBotAvailability({
      providerId: 'grok',
      locality: 'desktop_local_node',
      providerAuthState: 'authenticated',
      nodeHealth: 'offline',
      nodeId: 'node_win',
      nodeDisplayName: 'Win-Desktop',
      nodeOfflineReason: '桌面客户端未运行',
      lastHeartbeatAtMs: NOW - 300_000,
      nowMs: NOW
    })
    expect(grokNodeOffline.state).toBe('waiting_local_node')
    expect(grokNodeOffline.label).toBe('等待本地节点')
    expect(grokNodeOffline.isAvailable).toBe(false)
    expect(grokNodeOffline.errorCode).toBe('EXECUTION_NODE_OFFLINE')
    expect(grokNodeOffline.recoveryAction).toBe('start_desktop_node')
    expect(grokNodeOffline.officialWebUrl).toBe('https://x.ai/bot')

    // Even if node claims `online`, a stale heartbeat beyond timeout MUST resolve to `waiting_local_node`!
    const museStaleHeartbeat = resolveBotAvailability({
      providerId: 'meta-muse',
      locality: 'desktop_local_node',
      providerAuthState: 'authenticated',
      nodeHealth: 'online',
      nodeId: 'node_win',
      nodeDisplayName: 'Win-Desktop',
      lastHeartbeatAtMs: NOW - DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS - 5_000,
      nowMs: NOW
    })
    expect(museStaleHeartbeat.state).toBe('waiting_local_node')
    expect(museStaleHeartbeat.isAvailable).toBe(false)
    expect(museStaleHeartbeat.heartbeatFresh).toBe(false)
    expect(museStaleHeartbeat.errorCode).toBe('NODE_HEARTBEAT_TIMEOUT')
  })

  it('State 5 (degraded_error / revoked): surfaces reproducible error codes and recovery paths', () => {
    const expired = resolveBotAvailability({
      providerId: 'grok',
      providerAuthState: 'expired',
      nodeHealth: 'online',
      lastHeartbeatAtMs: NOW - 1_000,
      nowMs: NOW
    })
    expect(expired.state).toBe('degraded_error')
    expect(expired.isAvailable).toBe(false)
    expect(expired.errorCode).toBe('PROVIDER_AUTH_EXPIRED')
    expect(expired.recoveryAction).toBe('reauthorize')

    const errored = resolveBotAvailability({
      providerId: 'gemini',
      locality: 'hub_cloud_connector',
      providerAuthState: 'error',
      errorCode: 'UPSTREAM_401_INVALID_KEY',
      errorMessage: 'API Key 无效或已停用',
      nowMs: NOW
    })
    expect(errored.state).toBe('degraded_error')
    expect(errored.isAvailable).toBe(false)
    expect(errored.errorCode).toBe('UPSTREAM_401_INVALID_KEY')
    expect(errored.recoveryAction).toBe('retry')

    const revoked = resolveBotAvailability({
      providerId: 'gemini',
      locality: 'hub_cloud_connector',
      providerAuthState: 'revoked',
      nowMs: NOW
    })
    expect(revoked.state).toBe('revoked')
    expect(revoked.label).toBe('已撤销')
    expect(revoked.isAvailable).toBe(false)
    expect(revoked.errorCode).toBe('PROVIDER_AUTH_REVOKED')
    expect(revoked.recoveryAction).toBe('reauthorize')
  })

  it('eliminates the "Grok online + local node offline" contradiction even for legacy stale directory entries', () => {
    const offlineNode: HubExecutionNodeStatus = {
      hubId: 'hub-152-lab',
      tenantId: 'default',
      accountId: 'acct_lab_main',
      ownerId: 'usr_lab_tester',
      nodeId: 'node_synth_desktop',
      displayName: 'Synthetic Desktop Node',
      platform: 'windows',
      status: 'offline',
      exposedBotKeys: ['hub-152-lab::grok::acct_lab_main::synth-grok'],
      offlineReason: 'Synthetic lab fixture: desktop execution node offline',
      lastHeartbeatAtMs: NOW - 120_000
    }

    // Case A: Legacy stale fixture that mistakenly labeled Grok as `cloud_bot + online`
    const legacyBadGrok: HubBotDirectoryItem = {
      route: { hubId: 'hub-152-lab', providerId: 'grok', accountId: 'acct_lab_main', botId: 'synth-grok' },
      routeKey: 'hub-152-lab::grok::acct_lab_main::synth-grok',
      tenantId: 'default',
      providerId: 'grok',
      displayName: 'Grok',
      accountAlias: 'Lab',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['search'],
      acceptsDelegation: true,
      enabled: true,
      disambiguationLabel: 'Grok (Lab)',
      collaborationMode: 'shared_workspace'
    }
    const legacyResolved = resolveHubBotAvailability({
      bot: legacyBadGrok,
      nodes: [offlineNode],
      nowMs: NOW
    })
    expect(legacyResolved.state).toBe('unconnected')
    expect(legacyResolved.isAvailable).toBe(false)
    expect(legacyResolved.effectiveLocality).toBe('desktop_local_node')

    // Case B: Corrected fixture where Grok is desktop_local_node bound to offline node
    const honestGrok: HubBotDirectoryItem = {
      ...legacyBadGrok,
      locality: 'desktop_local_node',
      executionNodeId: 'node_synth_desktop',
      onlineStatus: 'offline'
    }
    const honestResolved = resolveHubBotAvailability({
      bot: honestGrok,
      nodes: [offlineNode],
      nowMs: NOW
    })
    expect(honestResolved.state).toBe('waiting_local_node')
    expect(honestResolved.isAvailable).toBe(false)
    expect(honestResolved.errorCode).toBe('EXECUTION_NODE_OFFLINE')

    // Case C: Coexisting T1 Gemini cloud bot remains `cloud_ready` while desktop node is offline
    const cloudGemini: HubBotDirectoryItem = {
      route: { hubId: 'hub-152-lab', providerId: 'gemini', accountId: 'acct_lab_main', botId: 'synth-gemini' },
      routeKey: 'hub-152-lab::gemini::acct_lab_main::synth-gemini',
      tenantId: 'default',
      providerId: 'gemini',
      displayName: 'Gemini',
      accountAlias: 'Lab',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['analysis'],
      acceptsDelegation: true,
      enabled: true,
      disambiguationLabel: 'Gemini (Lab)',
      collaborationMode: 'shared_workspace'
    }
    const geminiResolved = resolveHubBotAvailability({
      bot: cloudGemini,
      nodes: [offlineNode],
      nowMs: NOW
    })
    expect(geminiResolved.state).toBe('cloud_ready')
    expect(geminiResolved.isAvailable).toBe(true)
    expect(geminiResolved.localNodeIndependent).toBe(true)
  })
})
