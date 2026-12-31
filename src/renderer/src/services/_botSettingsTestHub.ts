import { vi } from 'vitest'
import { stage4aLocalStorage, testDoc } from '@/components/chat/_stage4aTestDom'
import { buildLocalRouteMapping } from '@/lib/botRouteMapping'
import { clearHubBotAppearanceForScope } from '@/lib/hubBotAppearance'
import { useBotStore } from '@/store/botStore'
import { createEmptyScopedHubData, makeHubScopeKey, useHubConnectionStore } from '@/store/hubConnectionStore'
import type { Bot, BotAccount } from '@/types'
import type { HubAccountCollaborationPolicy, HubBotDirectoryItem } from '@shared/hub/types'

/** Synthetic single-Bot Hub used by the 1a tests. Every value here is made up. */
export const HUB = 'hub-synth'
export const ACCOUNT = 'acct-owner'
export const DEVICE = 'dev-mac'
export const TENANT = 'tenant-synth'
export const SCOPE = makeHubScopeKey(HUB, ACCOUNT)
export const BASELINE_KEY = 'botark.hub.botSettingsBaseline.v1'
export const USER_FIELDS_CAPABILITY = 'bot-user-fields-v1'

export interface PatchBody {
  displayName?: string
  avatar?: { kind: string; value: string; color?: string } | null
  groupId?: string
  connectorState?: string
  expectedConfigVersion?: number
  userEdit?: boolean
}

export function localBot(patch: Partial<Bot> = {}): Bot {
  return {
    id: 'local-a', name: 'A', emoji: '', description: '', platformId: 'gemini-web', groupId: 'g-work',
    accountIds: ['acc-a'], activeAccountId: 'acc-a', memory: [], notes: '', createdAt: 1, unread: 0, ...patch
  }
}

const account: BotAccount = {
  id: 'acc-a', platformId: 'gemini-web', displayName: 'Synthetic', handle: 'synthetic', status: 'online'
}

export async function createTestHub(input: {
  bot?: Bot
  directory?: Partial<HubBotDirectoryItem>
  capabilities?: readonly string[]
  desktop?: boolean
}) {
  stage4aLocalStorage.clear()
  const bot = input.bot ?? localBot()
  const accounts = { [account.id]: { ...account, platformId: bot.platformId } }
  const mapping = await buildLocalRouteMapping(HUB, ACCOUNT, DEVICE, [bot], accounts)
  const routeKey = mapping.localBotIdToRouteKey.get(bot.id)!
  let item: HubBotDirectoryItem = {
    route: { hubId: HUB, providerId: bot.platformId, accountId: ACCOUNT, botId: routeKey.split('::')[3]! },
    routeKey, tenantId: TENANT, displayName: 'A', accountAlias: 'Owner', providerId: bot.platformId,
    collaborationMode: 'isolated_account', visibilityScope: 'owner_only', locality: 'desktop_local_node',
    executionNodeId: mapping.nodeId, onlineStatus: 'online', connectorState: 'unknown',
    executionCapability: 'catalog_only_manual_bridge', directDmCapability: 'catalog_only_manual_bridge',
    capabilities: [], acceptsDelegation: false, enabled: true, disambiguationLabel: 'Owner', configVersion: 10,
    ...input.directory
  }
  const policy = {
    hubId: HUB, accountId: ACCOUNT, tenantId: TENANT, workspaceMode: 'isolated_account'
  } as HubAccountCollaborationPolicy
  const patches: PatchBody[] = []
  const requests: { url: string; method: string; headers: Record<string, string> }[] = []
  const registered: unknown[] = []
  let beforePatch: (() => void) | undefined
  let patchResponse: ((body: PatchBody) => Record<string, unknown>) | undefined

  const set = (patch: Partial<HubBotDirectoryItem>) => {
    item = { ...item, ...patch, configVersion: (item.configVersion ?? 0) + 1 }
  }
  const fetchMock = vi.fn(async (rawUrl: string, init: RequestInit = {}) => {
    const url = String(rawUrl)
    const method = init.method ?? 'GET'
    requests.push({ url, method, headers: { ...(init.headers as Record<string, string>) } })
    if (method === 'PATCH' && url.includes('/directory/bots/')) {
      const body = JSON.parse(String(init.body)) as PatchBody
      patches.push(body)
      const hook = beforePatch
      beforePatch = undefined
      hook?.()
      if (body.expectedConfigVersion !== undefined && item.configVersion! > body.expectedConfigVersion) {
        return Response.json({ code: 'CONFIG_VERSION_CONFLICT', message: 'stale' }, { status: 409 })
      }
      const { expectedConfigVersion: _version, userEdit, avatar, ...rest } = body
      set({ ...(rest as Partial<HubBotDirectoryItem>), ...(avatar !== undefined ? { avatar: avatar ?? undefined } : {}) })
      return Response.json({
        ok: true, bot: item, ...(userEdit && body.displayName ? { nameProtected: true } : {}), ...patchResponse?.(body)
      })
    }
    if (method === 'POST' && url.endsWith('/directory/bots/batch')) {
      const entry = JSON.parse(String(init.body)).bots[0]
      registered.push(entry)
      set({ displayName: entry.displayName })
      return Response.json({ bots: [item], failedCount: 0 })
    }
    if (url.includes('/directory/bots')) {
      return Response.json({ bots: [{ bot: item, availability: { isAvailable: true } }] })
    }
    if (url.includes('policy')) return Response.json({ policy })
    return Response.json({ previews: [], conversations: [], nodes: [], contacts: [], delegations: [], runs: [], threads: [], workspaces: [], connectors: [] })
  })
  vi.stubGlobal('fetch', fetchMock)

  let nodeStatus: Record<string, unknown> = { nodeId: '', exposedBotKeys: [], status: 'offline', enabled: false }
  const executionNode = {
    getStatus: async () => nodeStatus,
    heartbeatNow: async () => nodeStatus,
    onStatusChanged: () => () => undefined,
    configure: async (config: Record<string, unknown>) => {
      nodeStatus = { ...nodeStatus, ...config, status: 'online', relayActive: true }
      return nodeStatus
    }
  }
  const win = globalThis.window as unknown as Record<string, unknown>
  if (input.desktop === false) delete win.botark
  else win.botark = { executionNode }

  useBotStore.setState({ bots: input.desktop === false ? [] : [bot], accounts: input.desktop === false ? {} : accounts, groups: [{ id: 'g-work', name: 'Workspace' }] })
  const now = Date.now()
  useHubConnectionStore.setState({
    profiles: [{
      id: 'profile', displayName: 'Synthetic Hub', endpointUrl: 'https://hub.synth.invalid',
      wsUrl: 'wss://hub.synth.invalid/ws', hubId: HUB, hubVersion: '0', protocolVersion: '1', minClientVersion: null,
      compatibility: null, latencyMs: 1, serverTimeMs: now, clockOffsetMs: 0, tlsEnabled: true,
      connectionState: 'connected', lastError: null, lastProbedAtMs: now,
      capabilities: input.capabilities ?? [USER_FIELDS_CAPABILITY],
      accounts: [{
        accountId: ACCOUNT, tenantId: TENANT, ownerId: 'owner', deviceId: DEVICE, deviceName: 'Mac',
        deviceKeyFingerprint: 'fp', sessionId: 'session', accessToken: 'synthetic', refreshToken: 'synthetic',
        accessExpiresAtMs: now + 86_400_000, refreshExpiresAtMs: now + 864_000_000, scopes: ['sync:write'], pairedAtMs: now
      }]
    }],
    activeProfileId: 'profile', activeAccountId: ACCOUNT, wsStatus: 'connected',
    scopedData: { [SCOPE]: { ...createEmptyScopedHubData(HUB, ACCOUNT), policy, bots: [item] } }
  })

  return {
    routeKey, patches, requests, registered, executionNode,
    get item() { return item },
    /** Change the Hub copy the way another client would, without telling this client. */
    set,
    /** Deliver the current Hub copy to this client. */
    deliver() {
      useHubConnectionStore.setState((s) => ({
        scopedData: { ...s.scopedData, [SCOPE]: { ...s.scopedData[SCOPE]!, bots: [item] } }
      }))
    },
    beforeNextPatch(fn: () => void) { beforePatch = fn },
    respondWith(fn: (body: PatchBody) => Record<string, unknown>) { patchResponse = fn },
    local: () => useBotStore.getState().bots.find((b) => b.id === bot.id)!
  }
}

/** Sign out the way the store does: clear what is saved for the account, then drop its scope. */
export function signOut() {
  clearHubBotAppearanceForScope(SCOPE)
  useHubConnectionStore.setState({ activeAccountId: null, wsStatus: 'disconnected', scopedData: {} })
}

const realTimeout = setTimeout
const realImmediate = setImmediate

/**
 * Counts the only operations here that leave the microtask queue: route digests, requests and response bodies.
 * `settle()` resolves once none is running and nothing new started afterwards, however long each one takes.
 */
export function trackAsyncWork(digestDelayMs = 0) {
  let running = 0
  const track = async <T>(work: () => Promise<T>): Promise<T> => {
    running += 1
    try { return await work() } finally { running -= 1 }
  }
  const digest = crypto.subtle.digest.bind(crypto.subtle)
  const json = Response.prototype.json
  const text = Response.prototype.text
  vi.spyOn(crypto.subtle, 'digest').mockImplementation((algorithm, data) => track(async () => {
    if (digestDelayMs) await new Promise((resolve) => realTimeout(resolve, digestDelayMs))
    return digest(algorithm, data)
  }))
  vi.spyOn(Response.prototype, 'json').mockImplementation(function (this: Response) { return track(() => json.call(this)) })
  vi.spyOn(Response.prototype, 'text').mockImplementation(function (this: Response) { return track(() => text.call(this)) })
  const hubFetch = globalThis.fetch
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => track(() => hubFetch(url, init)))
  return async function settle() {
    // A few idle turns let React's scheduler run and possibly start more work.
    for (let idle = 0; idle < 5; idle = running ? 0 : idle + 1) {
      await new Promise<void>((resolve) => (running ? realTimeout(resolve, 1) : realImmediate(resolve)))
    }
  }
}

export function seedBaseline(routeKey: string, entry: Record<string, unknown>) {
  stage4aLocalStorage.setItem(BASELINE_KEY, JSON.stringify({ [SCOPE]: { [routeKey]: entry } }))
}

export { testDoc }

export interface SyncedDms {
  /** Local Bot ids in the order their DM was requested. */
  readonly asked: string[]
  /** Holds back the DM of a Bot until the returned function is called with whether it succeeds. */
  readonly hold: (botId: string) => (ok?: boolean) => void
}

/** Two synced Bots, `local-a` and `local-b`. The Hub answers for their DMs, `dm-local-a` and `dm-local-b`. */
export async function createTwoSyncedBots(): Promise<SyncedDms> {
  const hub = await createTestHub({})
  const bots = [localBot(), localBot({ id: 'local-b', name: 'B', accountIds: ['acc-b'], activeAccountId: 'acc-b' })]
  const accounts = { 'acc-a': account, 'acc-b': { ...account, id: 'acc-b' } }
  const { localBotIdToRouteKey } = await buildLocalRouteMapping(HUB, ACCOUNT, DEVICE, bots, accounts)
  const directory = bots.map((bot): HubBotDirectoryItem => {
    const routeKey = localBotIdToRouteKey.get(bot.id)!
    return { ...hub.item, routeKey, displayName: bot.name, route: { ...hub.item.route, botId: routeKey.split('::')[3]! } }
  })
  useBotStore.setState({ bots, accounts })
  useHubConnectionStore.setState((s) => ({
    scopedData: { ...s.scopedData, [SCOPE]: { ...s.scopedData[SCOPE]!, bots: directory } }
  }))

  const asked: string[] = []
  const held = new Map<string, Promise<boolean>>()
  const conversation = (botId: string) => ({
    conversationId: `dm-${botId}`, kind: 'dm', title: `synced ${botId}`, participants: [], createdAtMs: 1, updatedAtMs: 1
  })
  const answer = globalThis.fetch
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    if (String(url).includes('/directory/bots')) {
      return Response.json({ bots: directory.map((bot) => ({ bot, availability: { isAvailable: true } })) })
    }
    if (String(url).endsWith('/conversations/direct')) {
      const { targetRouteKey } = JSON.parse(String(init.body)) as { targetRouteKey: string }
      const botId = bots.find((b) => localBotIdToRouteKey.get(b.id) === targetRouteKey)!.id
      asked.push(botId)
      if (!((await held.get(botId)) ?? true)) return Response.json({ code: 'X', message: 'no' }, { status: 503 })
      return Response.json({ conversation: conversation(botId), created: false })
    }
    if (String(url).includes('/conversations/previews')) {
      const previews = bots.map((b) => ({
        conversationId: `dm-${b.id}`, kind: 'dm', title: `synced ${b.id}`, pinned: false, lastVisibleSeq: 0,
        unreadCount: 0, lastActivityAtMs: 1
      }))
      return Response.json({ previews })
    }
    const snapshot = /conversations\/dm-([\w-]+)\/snapshot/.exec(String(url))
    if (snapshot) {
      return Response.json({ conversation: conversation(snapshot[1]!), messages: [], resumeCursor: 'c1', events: [] })
    }
    return answer(url, init)
  })
  return {
    asked,
    hold(botId) {
      let release!: (ok: boolean) => void
      held.set(botId, new Promise((resolve) => { release = resolve }))
      return (ok = true) => {
        held.delete(botId)
        release(ok)
      }
    }
  }
}

export const activeConversation = () =>
  useHubConnectionStore.getState().getActiveScopedData()?.activeConversationId ?? null
