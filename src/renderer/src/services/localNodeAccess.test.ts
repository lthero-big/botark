import { afterEach, expect, it, vi } from 'vitest'
import type { DesktopExecutionNodeBridge, DesktopExecutionNodeConfigInput } from '@shared/desktopServerBridge'
import type { HubBotDirectoryItem, HubAccountCollaborationPolicy, HubExecutionNodeStatus } from '@shared/hub/types'
import { workspaceDirectory, relayReady, directoryLabel } from '@/lib/workspaceDirectory'
import { publishLocalBot, withdrawLocalBot } from './localNodeAccess'
import { buildGroupMentionCandidates } from '@/components/hub-client/groupMentionUtils'
import { resolveDiscoverableFriends } from '@/lib/botFriendNetwork'

afterEach(() => vi.unstubAllGlobals())

it('registers minimal data, joins A/B by tuple, gates mentions and discovery, and prunes on revoke', async () => {
  const hubId = 'qa-hub', accountId = 'qa-owner', workspaceId = 'qa-room', tenantId = 'qa-tenant'
  const auth = { hubId, accountId, accessToken: 'qa', endpointUrl: 'https://qa.invalid', clockOffsetMs: 0 }
  const policy = { hubId, accountId, workspaceId, tenantId, workspaceMode: 'shared_workspace' } as HubAccountCollaborationPolicy
  let node = { hubId, accountId, tenantId, nodeId: '', lastHeartbeatAtMs: Date.now(), exposedBotKeys: [] } as unknown as HubExecutionNodeStatus
  const bridge = {
    getStatus: async () => node,
    configure: async (input: DesktopExecutionNodeConfigInput) => {
      node = { ...node, nodeId: input.nodeId ?? node.nodeId, exposedBotKeys: input.exposedBotKeys ?? [], status: 'online' }
      return { ...node, relayActive: true }
    }
  } as unknown as DesktopExecutionNodeBridge
  let local!: HubBotDirectoryItem
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === 'DELETE') return Response.json({ ok: true })
    const body = JSON.parse(String(init.body))
    expect(Object.keys(body).sort()).toEqual(['acceptsDelegation','botId','capabilities','displayName','enabled',
      'executionNodeId','locality','onlineStatus','providerId','visibilityScope','workspaceId'])
    expect(init.body).not.toContain('private')
    local = { ...body, tenantId, collaborationMode: 'shared_workspace', accountAlias: 'QA',
      route: { hubId, accountId, botId: body.botId, providerId: body.providerId },
      routeKey: [hubId, body.providerId, accountId, body.botId].join('::'), availability: { isAvailable: true }, onlineStatus: 'online' }
    return Response.json({ bot: local })
  })
  vi.stubGlobal('fetch', fetch)
  await publishLocalBot(bridge, auth, { hubId, accountId, workspaceId, botId: 'private-id', displayName: 'Ada',
    localAccountId: 'private-partition' }, 'device', () => true)
  const cloud = ['A','B'].map(id => ({ ...local, providerId: 'gemini' as const, locality: 'cloud_bot' as const,
    executionNodeId: undefined, route: { ...local.route, accountId: id, providerId: 'gemini' as const },
    routeKey: [hubId, 'gemini', id, local.route.botId].join('::') }))
  const bots = workspaceDirectory([...cloud, local, local, { ...local, tenantId: 'foreign' },
    { ...local, workspaceId: 'other' }, { ...local, visibilityScope: 'owner_only' }], policy, hubId, accountId, tenantId)
  expect(bots).toEqual([...cloud, local])
  expect(workspaceDirectory([local], { ...policy, workspaceMode: 'isolated_account' }, hubId, accountId, tenantId)).toEqual([])
  expect(new Set(bots.map(b => directoryLabel(b, [node], true))).size).toBe(3)
  expect(relayReady(local, [node], false)).toBe(false)
  expect(relayReady(local, [{ ...node, lastHeartbeatAtMs: 0 }], true)).toBe(false)
  expect(relayReady({ ...local, providerId: 'dot' }, [node], true)).toBe(false)
  const friends = resolveDiscoverableFriends({ currentAccountId: accountId, policy, bots, workspaceContacts: [], query: 'Ada' }).friends
  const candidates = () => buildGroupMentionCandidates({ participants: bots.map(b => ({
    participantId: b.routeKey, kind: 'bot', role: 'bot', route: b.route, displayName: b.displayName, joinedAtMs: 1
  })), query: '', authorizedRouteKeys: new Set(friends.filter(f => f.canMention && relayReady(f.bot, [node], true)).map(f => f.routeKey)) })
  expect(candidates()).toHaveLength(3)
  await withdrawLocalBot(bridge, auth, local)
  expect(fetch.mock.calls[1]![0]).toContain(encodeURIComponent(local.routeKey))
  expect(node.exposedBotKeys).toEqual([])
  expect(candidates()).toHaveLength(2)
})
