import { expect, it, vi } from 'vitest'
import type { HubBotDirectoryItem } from '@shared/hub/types'
import * as client from '@/services/hubClient'
import { createEmptyScopedHubData, makeHubScopeKey, useHubConnectionStore as store,
  type HubServerProfile } from './hubConnectionStore'

it('posts a fresh A/B + desktop group turn once, runs only cloud connectors and removes the revoked target', async () => {
  const hubId = 'qa-hub', accountId = 'qa-user', conversationId = 'new-qa-group'
  const scope = makeHubScopeKey(hubId, accountId)
  const bots = ['A', 'B', 'desktop'].map(botId => {
    const local = botId === 'desktop'
    const providerId = local ? 'gemini-web' : 'gemini'
    return { route: { hubId, accountId, botId, providerId }, providerId, displayName: botId,
      routeKey: [hubId, providerId, accountId, botId].join('::'), enabled: true, tenantId: 'qa', availability: { isAvailable: true },
      onlineStatus: 'online', connectorState: 'ready', visibilityScope: 'owner_only',
      executionCapability: local ? 'remote_isolated_relay' : 'cloud_direct', locality: local ? 'desktop_local_node' : 'cloud_bot', executionNodeId: local ? 'qa-node' : undefined }
  }) as HubBotDirectoryItem[]
  const participants = bots.map(b => ({ route: b.route, displayName: b.displayName, kind: 'bot' as const, participantId: b.routeKey, role: 'bot', joinedAtMs: 1 }))
  const routes = bots.map(b => b.route)
  const previous = store.getState()
  const profile: HubServerProfile = { id: 'qa', displayName: 'QA', wsUrl: 'wss://qa.invalid',
    hubVersion: null, protocolVersion: null, minClientVersion: null, compatibility: null,
    latencyMs: null, serverTimeMs: null, tlsEnabled: true, lastError: null, lastProbedAtMs: null, hubId, connectionState: 'connected', endpointUrl: 'https://qa.invalid', clockOffsetMs: 0,
    accounts: [{ accountId, tenantId: 'qa', ownerId: 'owner', deviceId: 'device', deviceName: 'QA',
      deviceKeyFingerprint: 'qa', sessionId: 'session', refreshToken: 'synthetic', pairedAtMs: 1, accessToken: 'synthetic', accessExpiresAtMs: Date.now() + 600000,
      refreshExpiresAtMs: Date.now() + 800000, scopes: ['sync:read', 'sync:write'] }] }
  const post = vi.spyOn(client, 'postHubMessage').mockResolvedValue({
    data: { messageId: 'qa-msg', text: 'QA', seq: 1 } as client.HubMessageView, deduplicated: false
  })
  vi.spyOn(client, 'fetchHubDelegations').mockResolvedValue([])
  const execute = vi.spyOn(client, 'executeHubConnectorRun').mockImplementation(async (_, input) => ({
    ok: true, state: 'completed', finalText: 'QA reply ' + input.botId, connectorId: input.botId, requestId: input.requestId!
  }))
  try {
    store.setState({ profiles: [profile], activeProfileId: profile.id, activeAccountId: accountId, wsStatus: 'connected',
      selectConversation: async () => undefined, syncActiveHub: async () => undefined,
      scopedData: { [scope]: { ...createEmptyScopedHubData(hubId, accountId), bots, collabSupported: false,
        connectors: bots.map(b => ({ ...b.route, id: b.route.botId, locality: 'hub_cloud_connector', state: 'ready', connectorId: b.route.botId, hasCredential: true })),
        nodes: [{ nodeId: 'qa-node', status: 'online', accountId, hubId, ownerId: 'owner', tenantId: 'qa',
          platform: 'linux', displayName: 'QA', exposedBotKeys: [bots[2]!.routeKey], lastHeartbeatAtMs: Date.now() }],
        conversationsById: { [conversationId]: { conversationId, kind: 'group', groupMode: 'manual', participants,
          tenantId: 'qa', accountId, title: 'QA', createdBy: 'owner', createdAtMs: 1, updatedAtMs: 1, latestSeq: 0 } }
      } } })
    const turn = { conversationId, text: 'QA', mentions: routes }
    expect(await store.getState().sendMessage(turn)).toMatchObject({ ok: true })
    expect(post).toHaveBeenCalledOnce()
    expect(post.mock.calls[0]![2].mentions).toEqual(routes)
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2))
    expect(execute.mock.calls.map(c => c[1].botId)).toEqual(['A','B'])
    store.getState().applyLiveWsEventForTest(hubId, accountId, { conversationId, opaqueCursor: 'qa-2',
      event: { eventId: 'rev', actorId: accountId, occurredAtMs: Date.now(), visibleSeq: 2, conversationId, type: 'bot.revoked', payload: { routeKey: bots[2]!.routeKey } } })
    expect(store.getState().getActiveScopedData()?.bots).toHaveLength(2)
    expect(await store.getState().sendMessage(turn)).toMatchObject({ ok: false })
    expect(post).toHaveBeenCalledOnce()
  } finally {
    store.setState(previous, true)
    vi.restoreAllMocks()
  }
})
