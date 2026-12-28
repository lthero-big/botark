import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HubAccountCollaborationPolicy, HubBotDirectoryItem } from '@shared/hub/types'
import { stage4aLocalStorage, testDoc } from '@/components/chat/_stage4aTestDom'
import { workspaceDirectory } from '@/lib/workspaceDirectory'
import { useBotStore } from '@/store/botStore'
import { createEmptyScopedHubData, makeHubScopeKey, useHubConnectionStore } from '@/store/hubConnectionStore'
import type { Bot, BotAccount } from '@/types'
import { useAccountSyncSettingsStore } from './accountSyncSettings'
import { useLocalDirectory } from './useLocalDirectory'

/**
 * An account that never chose a collaboration mode has no policy record: the Hub answers
 * `policy: null` and treats the account as isolated. All data here is synthetic.
 */
const HUB = 'hub-synth'
const ACCOUNT = 'acct-new'
const TENANT = 'tenant-synth'
const SCOPE = makeHubScopeKey(HUB, ACCOUNT)

const entry = (patch: Partial<HubBotDirectoryItem> & { botId: string; accountId?: string }): HubBotDirectoryItem => {
  const { botId, accountId = ACCOUNT, ...rest } = patch
  return {
    route: { hubId: HUB, providerId: 'gemini-web', accountId, botId },
    routeKey: `${HUB}::gemini-web::${accountId}::${botId}`,
    tenantId: TENANT, displayName: botId, accountAlias: accountId, providerId: 'gemini-web',
    collaborationMode: 'isolated_account', visibilityScope: 'owner_only', locality: 'desktop_local_node',
    executionNodeId: 'node', onlineStatus: 'online', connectorState: 'ready', capabilities: [],
    acceptsDelegation: false, enabled: true, disambiguationLabel: '', configVersion: 1, ...rest
  }
}

let directory: HubBotDirectoryItem[]
let published: string[]
let root: Root | undefined

const hub = () => useHubConnectionStore.getState()
const shownBots = () => hub().getActiveScopedData()!.bots.map((b) => b.displayName)
const setSync = (on: boolean) => useAccountSyncSettingsStore.getState().setCrossDeviceSyncEnabled(HUB, ACCOUNT, on)

function Harness() {
  useLocalDirectory()
  return null
}
async function mount() {
  root = createRoot(testDoc.createElement('div') as unknown as Element)
  await act(async () => root!.render(createElement(Harness)))
}
let pending = 0
/** Counts work in flight: route digests run on a real thread, so their timing varies. */
function tracked<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
  return async (...args: A): Promise<R> => {
    pending += 1
    try { return await fn(...args) } finally { pending -= 1 }
  }
}
async function settle() {
  for (let idle = 0; idle < 5; idle = pending ? 0 : idle + 1) await new Promise<void>((done) => setImmediate(done))
}
/** Runs the reconcile timers, then waits for the requests and digests they start. */
async function runReconcile(ms = 300) {
  await act(async () => {
    vi.advanceTimersByTime(ms)
    await settle()
  })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] })
  stage4aLocalStorage.clear()
  useAccountSyncSettingsStore.setState({ byScope: {} })
  directory = []
  published = []

  pending = 0
  const digest = crypto.subtle.digest.bind(crypto.subtle)
  vi.spyOn(crypto.subtle, 'digest').mockImplementation(tracked(digest))
  vi.stubGlobal('fetch', tracked(async (rawUrl: string, init: RequestInit = {}) => {
    const url = String(rawUrl)
    if (init.method === 'POST' && url.endsWith('/directory/bots/batch')) {
      const bots = JSON.parse(String(init.body)).bots as (Partial<HubBotDirectoryItem> & { botId: string })[]
      const added = bots.map((b) => entry(b))
      published.push(...added.map((b) => b.displayName))
      directory = [...directory.filter((d) => !added.some((a) => a.routeKey === d.routeKey)), ...added]
      return Response.json({ bots: added, failedCount: 0 })
    }
    if (url.includes('/directory/bots')) {
      return Response.json({ bots: directory.map((bot) => ({ bot, availability: { isAvailable: true } })) })
    }
    if (url.includes('/accounts/policy')) return Response.json({ ok: true, policy: null })
    return Response.json({ previews: [], conversations: [], nodes: [], contacts: [], delegations: [], runs: [], threads: [], workspaces: [], connectors: [] })
  }))

  let node: Record<string, unknown> = { nodeId: '', exposedBotKeys: [], status: 'offline', enabled: false }
  ;(globalThis.window as unknown as Record<string, unknown>).botark = {
    executionNode: {
      getStatus: async () => node,
      heartbeatNow: async () => node,
      onStatusChanged: () => () => undefined,
      configure: async (config: Record<string, unknown>) => (node = { ...node, ...config, status: 'online', relayActive: true })
    }
  }
  const bot: Bot = {
    id: 'local-a', name: 'Mac Bot', emoji: '', description: '', platformId: 'gemini-web', groupId: 'g-work',
    accountIds: ['acc-a'], activeAccountId: 'acc-a', memory: [], notes: '', createdAt: 1, unread: 0
  }
  const account: BotAccount = {
    id: 'acc-a', platformId: 'gemini-web', displayName: 'Synthetic', handle: 'synthetic', status: 'online'
  }
  useBotStore.setState({ bots: [bot], accounts: { 'acc-a': account }, groups: [{ id: 'g-work', name: 'Workspace' }] })
  const now = Date.now()
  useHubConnectionStore.setState({
    profiles: [{
      id: 'profile', displayName: 'Synthetic Hub', endpointUrl: 'https://hub.synth.invalid',
      wsUrl: 'wss://hub.synth.invalid/ws', hubId: HUB, hubVersion: '0', protocolVersion: '1', minClientVersion: null,
      compatibility: null, latencyMs: 1, serverTimeMs: now, clockOffsetMs: 0, tlsEnabled: true,
      connectionState: 'connected', lastError: null, lastProbedAtMs: now, capabilities: [],
      accounts: [{
        accountId: ACCOUNT, tenantId: TENANT, ownerId: 'owner', deviceId: 'dev-mac', deviceName: 'Mac',
        deviceKeyFingerprint: 'fp', sessionId: 'session', accessToken: 'synthetic', refreshToken: 'synthetic',
        accessExpiresAtMs: now + 86_400_000, refreshExpiresAtMs: now + 864_000_000, scopes: ['sync:write'], pairedAtMs: now
      }]
    }],
    activeProfileId: 'profile', activeAccountId: ACCOUNT, wsStatus: 'connected',
    scopedData: { [SCOPE]: createEmptyScopedHubData(HUB, ACCOUNT) }
  })
})

afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  delete (globalThis.window as unknown as Record<string, unknown>).botark
  useHubConnectionStore.setState({ profiles: [], activeProfileId: null, activeAccountId: null, wsStatus: 'disconnected', scopedData: {} })
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('shows a new account its own Bots and nobody else\'s', async () => {
  directory = [
    entry({ botId: 'mine' }),
    entry({ botId: 'my-cloud', locality: 'cloud_bot', visibilityScope: undefined, executionNodeId: undefined }),
    entry({ botId: 'foreign', accountId: 'other', visibilityScope: 'shared_workspace', collaborationMode: 'shared_workspace', workspaceId: 'ws' }),
    entry({ botId: 'foreign-cloud', accountId: 'other', locality: 'cloud_bot', visibilityScope: undefined, collaborationMode: 'shared_workspace', workspaceId: 'ws' })
  ]
  await hub().syncActiveHub()
  expect(hub().getActiveScopedData()!.policy).toBeNull()
  expect(shownBots()).toEqual(['mine', 'my-cloud'])
})

it('still hides everything when the policy belongs to another account', () => {
  const policy = { hubId: HUB, tenantId: TENANT, accountId: 'other', workspaceMode: 'isolated_account' } as HubAccountCollaborationPolicy
  expect(workspaceDirectory([entry({ botId: 'mine' })], policy, HUB, ACCOUNT, TENANT)).toEqual([])
})

it('publishes the Mac Bot once with sync on, and only after the directory has loaded', async () => {
  setSync(true)
  await mount()
  await runReconcile()
  await runReconcile(30_000)
  expect(published).toEqual([])

  await act(async () => { await hub().syncActiveHub() })
  await runReconcile()
  expect(published).toEqual(['Mac Bot'])
  expect(directory[0]!.visibilityScope).toBe('owner_only')
  expect(shownBots()).toEqual(['Mac Bot'])

  await runReconcile()
  await runReconcile(30_000)
  await runReconcile(30_000)
  expect(published).toEqual(['Mac Bot'])
})

it('publishes nothing while sync is off', async () => {
  await mount()
  await act(async () => { await hub().syncActiveHub() })
  await runReconcile()
  await runReconcile(30_000)
  expect(published).toEqual([])
})
