import { afterEach, expect, it, vi } from 'vitest'
import type { DesktopExecutionNodeBridge, DesktopExecutionNodeConfigInput } from '@shared/desktopServerBridge'
import type { HubBotDirectoryItem, HubAccountCollaborationPolicy, HubExecutionNodeStatus } from '@shared/hub/types'
import { workspaceDirectory, relayReady, directoryLabel } from '@/lib/workspaceDirectory'
import { localRoutes, platformCapabilities, syncLocalNode, pruneLocalNode, type LocalGrant } from './localNodeAccess'
import { revokeLocalBots, manageWorkspace, listWorkspaces } from './hubClient'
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
    if (_url.endsWith('batch-revoke')) return Response.json({ ok: true })
    const body = JSON.parse(String(init.body)).bots[0]
    expect(Object.keys(body).sort()).toEqual(['acceptsDelegation','botId','capabilities','connectorState','displayName','enabled',
      'executionNodeId','locality','providerId','visibilityScope','workspaceId'])
    expect(init.body).not.toContain('private')
    local = { ...body, executionCapability: 'remote_isolated_relay', tenantId, collaborationMode: 'shared_workspace', accountAlias: 'QA',
      route: { hubId, accountId, botId: body.botId, providerId: body.providerId },
      routeKey: [hubId, body.providerId, accountId, body.botId].join('::'), availability: { isAvailable: true }, onlineStatus: 'online' }
    return Response.json({ bots: [local], failedCount: 0 })
  })
  vi.stubGlobal('fetch', fetch)
  await syncLocalNode(bridge, auth, hubId, accountId, 'device', [{ botId: 'private-id', displayName: 'Ada',
    providerId: 'gemini-web', connectorState: 'ready', localAccountId: 'private-partition' }], () => true, { publish: true, workspaceId })
  const cloud = ['A','B'].map(id => ({ ...local, executionCapability: 'cloud_direct' as const, providerId: 'gemini' as const, locality: 'cloud_bot' as const,
    executionNodeId: undefined, route: { ...local.route, accountId: id, providerId: 'gemini' as const },
    routeKey: [hubId, 'gemini', id, local.route.botId].join('::') }))
  const bots = workspaceDirectory([...cloud, local, local, { ...local, tenantId: 'foreign' },
    { ...local, workspaceId: 'other' }, { ...local, visibilityScope: 'owner_only' }], policy, hubId, accountId, tenantId)
  expect(bots).toEqual([...cloud, local])
  const inherited = { ...cloud[0]!, visibilityScope: undefined }
  const visible = (b: HubBotDirectoryItem) => workspaceDirectory([b], policy, hubId, accountId, tenantId)
  expect(visible(inherited)).toEqual([inherited])
  expect(directoryLabel(inherited, [], true)).toContain('已共享')
  expect(visible({ ...inherited, visibilityScope: 'owner_only' })).toEqual([])
  expect(visible({ ...inherited, workspaceId: 'other' })).toEqual([])
  expect(visible({ ...inherited, locality: 'desktop_local_node', executionNodeId: node.nodeId })).toEqual([])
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
  await revokeLocalBots(auth, [local.routeKey])
  await pruneLocalNode(bridge, hubId, accountId, key => key === local.routeKey)
  expect(JSON.parse(String(fetch.mock.calls[1]![1].body))).toEqual({ routeKeys: [local.routeKey] })
  expect(node.exposedBotKeys).toEqual([])
  expect(candidates()).toHaveLength(2)
})

it('isolated desktop syncs nine routes, limits relay, reconciles login and never recreates withdrawn routes', async () => {
  const hubId = 'qa', accountId = 'alice', tenantId = 'lab'
  const auth = { hubId, accountId, accessToken: 'qa', endpointUrl: 'https://qa.invalid', clockOffsetMs: 0 }
  const policy = { hubId, accountId, tenantId, workspaceMode: 'isolated_account' } as HubAccountCollaborationPolicy
  const providers = ['gemini-web','meta-muse','grok','dot','hark','antigravity','cue','today','orca'] as const
  const grants: LocalGrant[] = providers.map(providerId => ({ providerId, displayName: 'Demo', botId: 'private-id',
    localAccountId: 'local-secret', connectorState: 'ready' }))
  let node = { hubId, accountId, tenantId, nodeId: '', lastHeartbeatAtMs: Date.now(), exposedBotKeys: [] } as unknown as HubExecutionNodeStatus
  const bridge = {
    getStatus: async () => node,
    configure: async (config: DesktopExecutionNodeConfigInput) => {
      node = { ...node, nodeId: config.nodeId!, exposedBotKeys: config.exposedBotKeys!, catalogBotKeys: config.catalogBotKeys, status: 'online' }
      return { ...node, relayActive: node.exposedBotKeys.length > 0 }
    }
  } as unknown as DesktopExecutionNodeBridge
  let directory: HubBotDirectoryItem[] = []
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    expect(init.body).not.toMatch(/local-secret|private-id|cookie|partition|token|history/i)
    const body = JSON.parse(String(init.body))
    if (init.method === 'PATCH') {
      expect(Object.keys(body)).toEqual(['connectorState'])
      return Response.json({ ok: true })
    }
    directory = body.bots.map((b: Record<string, string>) => ({
      ...b, tenantId, route: { hubId, accountId, providerId: b.providerId, botId: b.botId },
      routeKey: [hubId, b.providerId, accountId, b.botId].join('::'), availability: { isAvailable: true },
      executionCapability: ['gemini-web', 'grok', 'meta-muse'].includes(b.providerId)
        ? 'remote_isolated_relay'
        : 'catalog_only_manual_bridge'
    }))
    return Response.json({ bots: directory, failedCount: 0 })
  })
  vi.stubGlobal('fetch', fetch)
  const sync = (publish: boolean) => syncLocalNode(bridge, auth, hubId, accountId, 'device', grants, () => true,
    publish ? { publish } : { publish, directory })
  await sync(true)
  // Each platform says what it is good for; "text" would tell another Bot nothing.
  expect(directory.slice(0, 3).map(b => b.capabilities?.[0])).toEqual(['search', 'writing', 'search'])
  expect(directory.every(b => !(b.capabilities as string[]).includes('text'))).toBe(true)
  expect(workspaceDirectory(directory, policy, hubId, accountId, tenantId)).toHaveLength(9)
  expect(workspaceDirectory(directory, { ...policy, accountId: 'bob' }, hubId, 'bob', tenantId)).toHaveLength(0)
  expect(node.catalogBotKeys).toHaveLength(9)
  // Scheme B (RHEA-923): Grok is excluded from automatic background collab relay (`exposedBotKeys`);
  // only verified isolated fresh-session providers (`gemini-web`, `meta-muse`) remain auto-collab relayable.
  expect(directory.filter(b => relayReady(b, [node], true)).map(b => b.providerId)).toEqual(['gemini-web', 'meta-muse'])
  // Dot / hark / etc. stay catalog_only_manual_bridge (手工桥接) and non-relayable even if spoofed
  expect(directoryLabel(directory[3]!, [node], true)).toContain('手工桥接')
  expect(relayReady({ ...directory[3]!, executionCapability: 'remote_isolated_relay' }, [node], true)).toBe(false)
  grants[0]!.connectorState = 'auth_expired'
  await sync(false)
  expect(node.exposedBotKeys).not.toContain(directory[0]!.routeKey)
  expect(node.exposedBotKeys).toHaveLength(1)
  expect(node.status).toBe('online')
  directory[0] = { ...directory[0]!, connectorState: 'auth_expired' }
  grants[0]!.connectorState = 'ready'
  await sync(false)
  expect(node.exposedBotKeys).toContain(directory[0]!.routeKey)
  expect(node.exposedBotKeys).toHaveLength(2)
  directory.shift()
  await sync(false)
  expect(node.catalogBotKeys).toHaveLength(8)
  expect(node.exposedBotKeys).toHaveLength(1)
  expect(fetch.mock.calls.map(([,init]) => init.method)).toEqual(['POST','PATCH','PATCH'])
})

it('uses membership invitation endpoints and replay headers, with activation separate from joining', async () => {
  const auth = { accessToken: 'qa', endpointUrl: 'https://qa.invalid', clockOffsetMs: 0 }
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === 'POST') expect(new Headers(init.headers).get('X-Hub-Nonce')).toBeTruthy()
    return Response.json({ workspaces: [], pendingInvites: [] })
  })
  vi.stubGlobal('fetch', fetch)
  await listWorkspaces(auth)
  await manageWorkspace(auth, { kind: 'create', name: 'Lab' })
  await manageWorkspace(auth, { kind: 'invite', workspaceId: 'ws_lab', targetUsername: 'bob' })
  await manageWorkspace(auth, { kind: 'accept', inviteId: 'invite' })
  await manageWorkspace(auth, { kind: 'leave', workspaceId: 'ws_lab' })
  expect(fetch.mock.calls.map(([url]) => url.split('/workspaces')[1])).toEqual(['','','/ws_lab/invites','/invites/invite/accept','/ws_lab/leave'])
  expect(JSON.parse(String(fetch.mock.calls[3]![1].body))).toEqual({ activate: false })
})

it('replaces only the legacy "text" tag of an already registered Bot', async () => {
  const auth = { accessToken: 'qa', endpointUrl: 'https://qa.invalid', clockOffsetMs: 0 }
  const grant: LocalGrant = { providerId: 'gemini-web', displayName: 'Demo', botId: 'b', localAccountId: 'l', connectorState: 'ready' }
  const { nodeId, routes } = await localRoutes('hub', 'acct', 'device', [grant])
  const node = { hubId: 'hub', accountId: 'acct', nodeId, status: 'online', exposedBotKeys: [routes[0]!.routeKey] }
  const bridge = { getStatus: async () => node, configure: async () => node } as unknown as DesktopExecutionNodeBridge
  const patched = async (capabilities: string[]) => {
    const bodies: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)))
      return Response.json({ ok: true })
    }))
    const bot = { routeKey: routes[0]!.routeKey, route: { hubId: 'hub', accountId: 'acct', providerId: 'gemini-web', botId: routes[0]!.botId },
      providerId: 'gemini-web', enabled: true, locality: 'desktop_local_node', executionNodeId: nodeId, connectorState: 'ready',
      displayName: 'Demo', capabilities } as unknown as HubBotDirectoryItem
    await syncLocalNode(bridge, auth, 'hub', 'acct', 'device', [grant], () => true, { publish: false, directory: [bot] })
    return bodies
  }
  expect(await patched(['text'])).toEqual([{ capabilities: platformCapabilities('gemini-web') }])
  expect(await patched(['design'])).toEqual([])
  expect(await patched([])).toEqual([])
})
