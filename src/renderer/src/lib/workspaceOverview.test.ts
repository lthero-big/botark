import { describe, expect, it } from 'vitest'
import type { HubBotDirectoryItem, HubExecutionNodeStatus } from '@shared/hub/types'
import type { HubConversationPreview } from '@/services/hubClient'
import type { Bot, BotAccount } from '@/types'
import {
  countHubGroups,
  countWorkspaceBots,
  isWorkspaceBotConnected,
  mergeWorkspaceBots,
  resolveOverviewSource
} from './workspaceOverview'

const NOW = 1_800_000_000_000
const HUB = 'hub-qa'
const ME = 'acct-me'

function hubBot(id: string, patch: Partial<HubBotDirectoryItem> = {}): HubBotDirectoryItem {
  const providerId = patch.providerId ?? 'grok'
  return {
    route: { hubId: HUB, providerId, accountId: ME, botId: id },
    routeKey: `${HUB}::${providerId}::${ME}::${id}`,
    tenantId: 't1',
    displayName: id,
    accountAlias: 'QA',
    providerId,
    collaborationMode: 'isolated_account',
    locality: 'desktop_local_node',
    executionNodeId: 'node-1',
    connectorState: 'ready',
    onlineStatus: 'online',
    capabilities: [],
    acceptsDelegation: false,
    enabled: true,
    disambiguationLabel: id,
    ...patch
  }
}

function node(patch: Partial<HubExecutionNodeStatus> = {}): HubExecutionNodeStatus {
  return {
    hubId: HUB, tenantId: 't1', nodeId: 'node-1', accountId: ME, ownerId: 'u1',
    displayName: 'QA Mac', platform: 'mac', status: 'online', exposedBotKeys: [],
    lastHeartbeatAtMs: NOW - 10_000,
    ...patch
  }
}

const localBot = (id: string, platformId: Bot['platformId'] = 'grok', name = id) =>
  ({ id, name, platformId, activeAccountId: `acc-${id}`, accountIds: [`acc-${id}`] }) as unknown as Bot
const account = (id: string, status: BotAccount['status'], platformId: Bot['platformId'] = 'grok') =>
  ({ id: `acc-${id}`, platformId, status, displayName: id, handle: id }) as BotAccount

describe('mergeWorkspaceBots', () => {
  it('counts a synced Bot once and keeps same-name Bots apart', () => {
    const synced = hubBot('desktop-a', { displayName: 'Same name' })
    const cloud = hubBot('cloud-a', { displayName: 'Same name', locality: 'cloud_bot', providerId: 'gemini' })
    const entries = mergeWorkspaceBots({
      bots: [localBot('a', 'grok', 'Same name'), localBot('b', 'dot', 'Same name')],
      accounts: { 'acc-a': account('a', 'online'), 'acc-b': account('b', 'online', 'dot') },
      hub: { accountId: ME, bots: [synced, cloud] },
      localToRouteKey: new Map([['a', synced.routeKey], ['b', 'not-on-hub']])
    })
    expect(entries.map((e) => e.key)).toEqual([synced.routeKey, 'local:b', cloud.routeKey])
  })

  it('leaves out disabled Bots and Bots shared by other accounts', () => {
    const shared = hubBot('shared')
    const entries = mergeWorkspaceBots({
      bots: [],
      accounts: {},
      hub: {
        accountId: ME,
        bots: [
          hubBot('mine'),
          hubBot('disabled', { enabled: false }),
          { ...shared, route: { ...shared.route, accountId: 'acct-other' }, routeKey: 'other' }
        ]
      },
      localToRouteKey: new Map()
    })
    expect(entries.map((e) => e.hubBot?.route.botId)).toEqual(['mine'])
  })
})

describe('isWorkspaceBotConnected', () => {
  const connected = (bot: HubBotDirectoryItem, nodes = [node()]) =>
    isWorkspaceBotConnected({ key: bot.routeKey, platformId: 'grok', hubBot: bot }, nodes, NOW)

  it('counts Dot as connected although it has no remote direct chat', () => {
    expect(connected(hubBot('dot', { providerId: 'dot', directDmCapability: 'catalog_only_manual_bridge' }))).toBe(true)
  })

  it.each(['login_required', 'auth_expired', 'error', 'unknown', undefined] as const)(
    'does not count a desktop Bot whose connector is %s',
    (connectorState) => expect(connected(hubBot('a', { connectorState }))).toBe(false)
  )

  it('requires a fresh heartbeat from the Bot\'s own node', () => {
    expect(connected(hubBot('a'), [node({ lastHeartbeatAtMs: NOW - 90_001 })])).toBe(false)
    expect(connected(hubBot('a'), [node({ status: 'offline' })])).toBe(false)
    expect(connected(hubBot('a'), [node({ nodeId: 'node-2' })])).toBe(false)
    expect(connected(hubBot('a'), [])).toBe(false)
  })

  it('judges cloud Bots by Hub status and ignores desktop nodes', () => {
    expect(connected(hubBot('c', { locality: 'cloud_bot' }), [])).toBe(true)
    expect(connected(hubBot('c', { locality: 'cloud_bot', onlineStatus: 'busy' }), [])).toBe(true)
    expect(connected(hubBot('c', { locality: 'cloud_bot', onlineStatus: 'error' }), [])).toBe(false)
  })

  it('uses the local account only for Bots the Hub does not know', () => {
    const entry = (status: BotAccount['status']) => ({
      key: 'local:a', platformId: 'grok' as const, localBot: localBot('a'), localAccount: account('a', status)
    })
    expect(isWorkspaceBotConnected(entry('online'), [], NOW)).toBe(true)
    expect(isWorkspaceBotConnected(entry('offline'), [], NOW)).toBe(false)
    // The Hub sees the node as offline: Mac must report the same number as Web.
    expect(isWorkspaceBotConnected({ ...entry('online'), hubBot: hubBot('a') }, [], NOW)).toBe(false)
  })
})

describe('countWorkspaceBots', () => {
  it('gives Mac and Web identical counts once every local Bot is synced', () => {
    const hub = { accountId: ME, bots: [
      hubBot('a'), hubBot('d', { providerId: 'dot' }), hubBot('g', { providerId: 'gemini', locality: 'cloud_bot' })
    ] }
    const mac = countWorkspaceBots(mergeWorkspaceBots({
      bots: [localBot('a'), localBot('d', 'dot')],
      accounts: { 'acc-a': account('a', 'offline'), 'acc-d': account('d', 'online', 'dot') },
      hub,
      localToRouteKey: new Map([['a', hub.bots[0]!.routeKey], ['d', hub.bots[1]!.routeKey]])
    }), [node()], NOW)
    const web = countWorkspaceBots(
      mergeWorkspaceBots({ bots: [], accounts: {}, hub, localToRouteKey: new Map() }), [node()], NOW
    )
    expect([mac.connected, mac.total]).toEqual([3, 3])
    expect([web.connected, web.total]).toEqual([3, 3])
    expect([...mac.byPlatform].sort()).toEqual([...web.byPlatform].sort())
    expect(mac.localOnly).toBe(0)
  })
})

describe('countHubGroups', () => {
  it('counts group chats but not DMs or internal collaboration threads', () => {
    const preview = (kind: 'dm' | 'group', surface?: 'inbox' | 'internal_collab') =>
      ({ kind, surface }) as HubConversationPreview
    expect(countHubGroups([
      preview('group'), preview('group', 'inbox'), preview('group', 'internal_collab'), preview('dm')
    ])).toBe(2)
  })
})

describe('resolveOverviewSource', () => {
  const base = {
    isWeb: false, hasHubSession: true, hubConnected: true, hubSyncing: false, wsStatus: 'connected' as const,
    lastSyncedAtMs: NOW, routeMappingReady: true
  }
  it.each([
    ['live data', {}, 'live'],
    ['refresh running', { hubSyncing: true }, 'syncing'],
    ['refresh running while disconnected', { hubConnected: false, hubSyncing: true }, 'stale'],
    ['mapping pending', { routeMappingReady: false }, 'loading'],
    ['first sync pending', { lastSyncedAtMs: null }, 'loading'],
    ['disconnected after a sync', { hubConnected: false, wsStatus: 'reconnecting' as const }, 'stale'],
    ['desktop that never reached its server', { hubConnected: false, wsStatus: 'reconnecting' as const, lastSyncedAtMs: null }, 'local'],
    ['browser that never reached its server', { isWeb: true, hubConnected: false, wsStatus: 'reconnecting' as const, lastSyncedAtMs: null }, 'loading'],
    ['desktop without a server', { hasHubSession: false }, 'local'],
    ['browser without a server', { isWeb: true, hasHubSession: false }, 'signed-out']
  ])('%s', (_name, patch, expected) => {
    expect(resolveOverviewSource({ ...base, ...patch })).toBe(expected)
  })
})
