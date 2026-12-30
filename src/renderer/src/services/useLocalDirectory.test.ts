import { AccountAuthMethodsPanel } from '@/components/hub-client/auth/AccountAuthMethodsPanel'
import { UnifiedDeviceManager } from '@/components/hub-client/UnifiedDeviceManager'
import { hubSessionLabel, useStableHubAuth } from './hubSessionView'
import { usePrefsStore } from '@/store/prefsStore'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { createEmptyScopedHubData, useHubConnectionStore, wsRetryDelay } from '@/store/hubConnectionStore'
import { setLocalHubConversationGroupId } from '@/lib/hubConversationPrefs'
import { BOT_GROUP_SYNC_CAPABILITY, desktopAuthFailure, createHubBotGroup, fetchHubBotGroups, HubClientError } from './hubClient'
import { createTestHub, localBot, seedBaseline, testDoc, trackAsyncWork, ACCOUNT, HUB, SCOPE, USER_FIELDS_CAPABILITY } from './_botSettingsTestHub'
import { useAccountSyncSettingsStore } from './accountSyncSettings'
import { findBotSettingsConflicts } from './botSettingsSync'
import { useLocalDirectory } from './useLocalDirectory'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

let root: Root | undefined
function Harness() {
  useLocalDirectory()
  return null
}

let settle: () => Promise<void>
let digestDelayMs = 0
async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms)
    await settle()
  })
}
async function mount() {
  settle = trackAsyncWork(digestDelayMs)
  root = createRoot(testDoc.createElement('div') as unknown as Element)
  await act(async () => {
    root!.render(createElement(Harness))
    await settle()
  })
  await advance(300)
}
const setSync = (on: boolean) => useAccountSyncSettingsStore.getState().setCrossDeviceSyncEnabled(HUB, ACCOUNT, on)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] })
  useAccountSyncSettingsStore.setState({ byScope: {} })
  setSync(true)
})

afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// The second run makes every route digest take real time, as on a busy CI machine.
describe.each([['', 0], [' with slow route digests', 3]])('RHEA-791 1a: Mac directory reconcile%s', (_label, delay) => {
  beforeEach(() => { digestDelayMs = delay })

  it('keeps a web rename instead of writing the old Mac name back', async () => {
    const hub = await createTestHub({ bot: localBot({ nameLocked: true }) })
    seedBaseline(hub.routeKey, { name: 'A', configVersion: 10 })
    await mount()

    hub.set({ displayName: 'B' })
    await act(async () => { hub.deliver(); await settle() })
    await advance(300)
    await advance(30_000)
    await advance(30_000)

    expect(hub.patches.filter((p) => 'displayName' in p)).toEqual([])
    expect(hub.item.displayName).toBe('B')
    expect(hub.local().name).toBe('B')
  })
  it('keeps the web rename when sync is switched off and on again', async () => {
    const hub = await createTestHub({ bot: localBot({ nameLocked: true }) })
    seedBaseline(hub.routeKey, { name: 'A', configVersion: 10 })
    setSync(false)
    await mount()
    hub.set({ displayName: 'B' })
    await act(async () => { hub.deliver(); await settle() })
    await advance(30_000)
    expect(hub.local().name).toBe('A')

    await act(async () => { setSync(true); await settle() })
    await advance(300)
    await advance(30_000)
    expect(hub.registered).toEqual([])
    expect(hub.patches.filter((p) => 'displayName' in p)).toEqual([])
    expect(hub.item.displayName).toBe('B')
    expect(hub.local().name).toBe('B')
  })

  it('does not write the old name back when the web renames between the directory read and the PATCH', async () => {
    const hub = await createTestHub({ bot: localBot({ name: 'A', nameLocked: true }), directory: { connectorState: 'ready' } })
    seedBaseline(hub.routeKey, { name: 'A', configVersion: 10 })
    await mount()
    hub.beforeNextPatch(() => hub.set({ displayName: 'Web' }))
    await act(async () => {
      useBotStore.getState().renameBot('local-a', 'Mac')
      await settle()
    })
    await advance(300)
    await advance(300)
    await advance(30_000)

    expect(hub.patches).toHaveLength(1)
    expect(hub.item.displayName).toBe('Web')
    // Both sides renamed it: neither is overwritten until the user chooses.
    expect(hub.local().name).toBe('Mac')
    expect(findBotSettingsConflicts(SCOPE, hub.local(), hub.item)).toEqual({ name: { mine: 'Mac', hub: 'Web' } })
  })

  it('pushes a local rename and avatar once, as a user edit, without groups', async () => {
    const hub = await createTestHub({ directory: { connectorState: 'ready' } })
    seedBaseline(hub.routeKey, { name: 'A', configVersion: 10 })
    await mount()
    await act(async () => {
      useBotStore.getState().renameBot('local-a', 'Mac')
      useBotStore.getState().setBotCharacter('local-a', { shape: 'star', color: 'red' })
      await settle()
    })
    await advance(300)
    await advance(30_000)
    await advance(30_000)
    expect(hub.patches).toEqual([{
      displayName: 'Mac', avatar: { kind: 'preset', value: 'star', color: 'red' }, userEdit: true, expectedConfigVersion: 10
    }])
  })

  it('reports only the connector state when nothing else changed', async () => {
    const hub = await createTestHub({ bot: localBot({ nameLocked: true }) })
    seedBaseline(hub.routeKey, { name: 'A', configVersion: 10 })
    await mount()
    await advance(30_000)
    expect(hub.patches).toEqual([{ connectorState: 'ready', expectedConfigVersion: 10 }])
    expect(findBotSettingsConflicts(SCOPE, hub.local(), hub.item)).toEqual({})
  })

  it('asks the Hub for protected names on every directory read', async () => {
    const hub = await createTestHub({})
    await mount()
    await useHubConnectionStore.getState().syncActiveHub()
    const reads = hub.requests.filter((r) => r.method === 'GET' && r.url.includes('/directory/bots'))
    expect(reads.length).toBeGreaterThan(0)
    for (const read of reads) {
      expect(read.headers['X-Hub-Capabilities']!.split(',')).toContain(USER_FIELDS_CAPABILITY)
    }
  })

  const nameOrAvatar = (hub: Awaited<ReturnType<typeof createTestHub>>) =>
    hub.patches.filter((p) => 'displayName' in p || 'avatar' in p)
  const syncPref = () => useAccountSyncSettingsStore.getState().getPreference(HUB, ACCOUNT)

  // Before `userConfigured` existed, switching off left only the old `enabledAtMs` behind.
  it.each([
    ['switched off', { userConfigured: true }],
    ['switched off in an older version', { enabledAtMs: 1 }]
  ])('stays off after a restart and moves nothing in either direction: %s', async (_name, saved) => {
    const hub = await createTestHub({ bot: localBot({ nameLocked: true }), directory: { connectorState: 'ready' } })
    seedBaseline(hub.routeKey, { name: 'A', configVersion: 10 })
    useAccountSyncSettingsStore.setState({
      byScope: { [SCOPE]: { crossDeviceSyncEnabled: false, legacyHistoryMigrationEnabled: false, ...saved } }
    })
    await mount()
    await act(async () => {
      useBotStore.getState().renameBot('local-a', 'Mac')
      useBotStore.getState().setBotCharacter('local-a', { shape: 'star', color: 'red' })
      await settle()
    })
    await advance(300)
    hub.set({ displayName: 'Web', avatar: { kind: 'preset', value: 'cloud', color: 'blue' } })
    await act(async () => { hub.deliver(); await settle() })
    await advance(30_000)

    act(() => root!.unmount())
    vi.restoreAllMocks()
    await mount()
    await advance(30_000)

    expect(syncPref().crossDeviceSyncEnabled).toBe(false)
    expect(hub.registered).toEqual([])
    expect(nameOrAvatar(hub)).toEqual([])
    expect(hub.local()).toMatchObject({ name: 'Mac', avatarShape: 'star', avatarColor: 'red' })
  })

  it('sends nothing more when sync is switched off while a pass is running', async () => {
    const hub = await createTestHub({})
    seedBaseline(hub.routeKey, { name: 'A', configVersion: 10 })
    useBotStore.getState().renameBot('local-a', 'Mac')
    // The connector state goes first; the user switches sync off while that request is running.
    hub.beforeNextPatch(() => setSync(false))
    await mount()
    await advance(30_000)
    expect(hub.patches).toEqual([{ connectorState: 'ready', expectedConfigVersion: 10 }])
    expect(hub.item.displayName).toBe('A')
  })

  it('publishes nothing when sync is switched off while routes are being computed', async () => {
    const hub = await createTestHub({})
    useHubConnectionStore.setState((s) => ({
      scopedData: { ...s.scopedData, [SCOPE]: { ...s.scopedData[SCOPE]!, bots: [] } }
    }))
    settle = trackAsyncWork(digestDelayMs)
    root = createRoot(testDoc.createElement('div') as unknown as Element)
    await act(async () => { root!.render(createElement(Harness)); await settle() })
    await act(async () => {
      vi.advanceTimersByTime(250)
      setSync(false)
      await settle()
    })
    await advance(30_000)
    expect(hub.registered).toEqual([])
  })

  it('does not overwrite an avatar the web saved between the directory read and the PATCH', async () => {
    const cloud = { kind: 'preset', value: 'cloud', color: 'blue' }
    const hub = await createTestHub({ directory: { connectorState: 'ready' } })
    seedBaseline(hub.routeKey, { name: 'A', configVersion: 10 })
    await mount()
    hub.beforeNextPatch(() => hub.set({ avatar: cloud }))
    await act(async () => {
      useBotStore.getState().setBotCharacter('local-a', { shape: 'star', color: 'red' })
      await settle()
    })
    await advance(300)
    await advance(300)
    await advance(30_000)

    expect(hub.patches).toHaveLength(1)
    expect(hub.item.avatar).toEqual(cloud)
    expect(hub.local()).toMatchObject({ avatarShape: 'star', avatarColor: 'red' })
    expect(findBotSettingsConflicts(SCOPE, hub.local(), hub.item)).toEqual({
      avatar: { mine: { shape: 'star', color: 'red' }, hub: { shape: 'cloud', color: 'blue' } }
    })
  })

  it('leaves the default avatar out of a rename', async () => {
    const hub = await createTestHub({ directory: { connectorState: 'ready' } })
    seedBaseline(hub.routeKey, { name: 'A', configVersion: 10 })
    await mount()
    await act(async () => { useBotStore.getState().renameBot('local-a', 'Mac'); await settle() })
    await advance(300)
    await advance(30_000)
    expect(hub.patches).toEqual([{ displayName: 'Mac', userEdit: true, expectedConfigVersion: 10 }])
    expect(hub.item.avatar).toBeUndefined()
  })

  it('works with an older Hub: one plain rename, never claimed as protected', async () => {
    const hub = await createTestHub({ capabilities: [], directory: { connectorState: 'ready' } })
    seedBaseline(hub.routeKey, { name: 'A', configVersion: 10 })
    await mount()
    await act(async () => { useBotStore.getState().renameBot('local-a', 'Mac'); await settle() })
    await advance(300)
    await advance(30_000)
    await advance(30_000)
    expect(hub.patches).toEqual([{ displayName: 'Mac', expectedConfigVersion: 10 }])
  })

  it('writes nothing on the first run after an upgrade when both names already differ', async () => {
    const hub = await createTestHub({
      bot: localBot({ name: 'Old Mac', nameLocked: true }), directory: { displayName: 'Web', connectorState: 'ready' }
    })
    await mount()
    await advance(30_000)
    expect(hub.patches).toEqual([])
    expect(hub.local().name).toBe('Old Mac')
    expect(findBotSettingsConflicts(SCOPE, hub.local(), hub.item)).toEqual({ name: { mine: 'Old Mac', hub: 'Web' } })
  })

  // RHEA-789 lets these platforms take part in automatic collaboration, with a switch of its own.
  it.each(['gemini-web', 'grok', 'meta-muse'] as const)('syncs a %s name and avatar without touching collaboration', async (platformId) => {
    for (const acceptsDelegation of [true, false]) {
      const hub = await createTestHub({
        bot: localBot({ platformId }), directory: { connectorState: 'ready', acceptsDelegation }
      })
      seedBaseline(hub.routeKey, { name: 'A', configVersion: 10 })
      await mount()
      await act(async () => {
        useBotStore.getState().renameBot('local-a', 'Mac')
        useBotStore.getState().setBotCharacter('local-a', { shape: 'star', color: 'red' })
        await settle()
      })
      await advance(300)
      await advance(30_000)
      expect(hub.patches).toEqual([{
        displayName: 'Mac', avatar: { kind: 'preset', value: 'star', color: 'red' }, userEdit: true, expectedConfigVersion: 10
      }])
      expect(hub.item.acceptsDelegation).toBe(acceptsDelegation)
      act(() => root!.unmount())
      vi.restoreAllMocks()
    }
  })
})

describe('RHEA-795 P1-1: web directoryLoaded guard', () => {
  it('does not run web botGroupSync before first syncActiveHub completes (directoryLoaded is false)', async () => {
    const hub = await createTestHub({ capabilities: [BOT_GROUP_SYNC_CAPABILITY], desktop: false })
    useBotStore.setState({ groups: [{ id: 'l-Chats', name: 'Chats' }] })
    setLocalHubConversationGroupId(SCOPE, 'dm-1', 'l-Chats')
    useHubConnectionStore.setState({
      wsStatus: 'connected',
      botGroupsReadFor: SCOPE,
      scopedData: {
        [SCOPE]: {
          ...createEmptyScopedHubData(HUB, ACCOUNT),
          policy: null,
          lastSyncedAtMs: null,
          previews: [{
            conversationId: 'dm-1', kind: 'dm', title: 'Cloud', lastActivityAtMs: 1, unreadCount: 0, lastMessagePreview: ''
          }]
        } as never
      }
    })
    await mount()
    await advance(300)
    expect(hub.requests.filter((r) => r.method === 'POST' && r.url.includes('/bot-groups'))).toEqual([])
  })
})

describe('group sync recovers after the directory could not be read', () => {
  class FakeSocket {
    static readonly OPEN = 1
    static all: FakeSocket[] = []
    readyState = 1
    onmessage?: (ev: { data: string }) => void
    onclose?: (ev: { code: number; reason: string }) => void
    constructor() { FakeSocket.all.push(this) }
    send() {}
    close() {}
    ready() { this.onmessage?.({ data: JSON.stringify({ type: 'ws.ready' }) }) }
    drop() { this.readyState = 3; this.onclose?.({ code: 1006, reason: '' }) }
  }

  async function start(desktop: boolean) {
    await createTestHub({ capabilities: [BOT_GROUP_SYNC_CAPABILITY], desktop })
    const state = {
      groups: [{ groupId: 'bgrp_1', name: 'Workspace', sortOrder: 0, configVersion: 1 }],
      fail: 'none' as 'none' | 'groups' | 'directory' | 'network', reads: 0, created: [] as string[],
      hold: undefined as Promise<void> | undefined
    }
    const base = globalThis.fetch
    vi.stubGlobal('fetch', async (rawUrl: string, init: RequestInit = {}) => {
      const url = String(rawUrl)
      if (state.fail === 'network') { state.reads += 1; throw new TypeError('network down') }
      if (url.includes('ticket')) return Response.json({ ticket: 'synthetic', expiresAtMs: Date.now() + 60_000 })
      if (url.endsWith('/bot-groups') && init.method === 'POST') {
        const { name } = JSON.parse(String(init.body)) as { name: string }
        const group = { groupId: `bgrp_${state.groups.length + 1}`, name, sortOrder: state.groups.length, configVersion: 2 }
        state.created.push(name)
        state.groups = [...state.groups, group]
        return Response.json({ group }, { status: 201 })
      }
      const failed = () => Response.json({ code: 'INTERNAL', message: 'down' }, { status: 500 })
      if (url.endsWith('/bot-groups')) {
        state.reads += 1
        const groups = state.groups
        await state.hold
        return state.fail !== 'none' ? failed() : Response.json({ groups })
      }
      if (state.fail === 'directory' && url.includes('/directory/bots')) return failed()
      const dm = { conversationId: 'dm-1', kind: 'dm', title: 'Cloud', lastActivityAtMs: 1, unreadCount: 0, lastMessagePreview: '' }
      if (url.includes('/conversations')) {
        return Response.json({ previews: [dm], conversations: [dm], conversation: { ...dm, participants: [] }, messages: [], events: [] })
      }
      return base(url, init)
    })
    FakeSocket.all = []
    vi.stubGlobal('WebSocket', FakeSocket)
    useHubConnectionStore.setState({ botGroupsReadFor: null, notice: null })
    return state
  }
  /** Something to upload, so the test sees sync itself resume and not only the read. */
  const useLocalGroup = (desktop: boolean) => {
    useBotStore.setState((s) => ({
      groups: [...s.groups, { id: 'l-New', name: 'New' }],
      bots: s.bots.map((b) => (desktop ? { ...b, groupId: 'l-New' } : b))
    }))
    if (!desktop) setLocalHubConversationGroupId(SCOPE, 'dm-1', 'l-New')
  }
  const readFor = () => useHubConnectionStore.getState().botGroupsReadFor
  const sync = () => act(async () => { await useHubConnectionStore.getState().syncActiveHub(); await settle() })
  const connect = async () => {
    await act(async () => { await useHubConnectionStore.getState().connectActiveWs(); await settle() })
    await act(async () => { FakeSocket.all.at(-1)!.ready(); await settle() })
  }

  describe.each([['Mac', true], ['web', false]])('%s', (_name, desktop) => {
    it.each(['groups', 'directory', 'network'] as const)('reads again by itself when the read fails (%s)', async (what) => {
      const hub = await start(desktop)
      await mount()
      await advance(5_000)
      expect(readFor()).toBe(SCOPE)
      hub.created = []
      hub.fail = what
      await sync()
      expect(readFor()).toBeNull()
      useHubConnectionStore.setState({ notice: null })
      await act(async () => { useLocalGroup(desktop); await settle() })
      // The first automatic retry fails as well, without repeating the error notice.
      await advance(5_000)
      expect(readFor()).toBeNull()
      expect(useHubConnectionStore.getState().notice).toBeNull()
      expect(hub.created).toEqual([])

      hub.fail = 'none'
      await advance(10_000)
      expect(readFor()).toBe(SCOPE)
      await advance(300)
      expect(hub.created).toEqual(['New'])

      const { reads } = hub
      await advance(20_000)
      expect(hub.reads).toBe(reads)
    })
  })

  it('does not retry while sync is off', async () => {
    const hub = await start(false)
    setSync(false)
    await mount()
    hub.fail = 'groups'
    await sync()
    const { reads } = hub
    await advance(60_000)
    expect(hub.reads).toBe(reads)
  })

  it('leaves the offline state after a network error even while sync is off', async () => {
    const hub = await start(false)
    setSync(false)
    await mount()
    const server = () => useHubConnectionStore.getState().getActiveProfile()!.connectionState
    hub.fail = 'network'
    await sync()
    expect(server()).toBe('offline')
    expect(useHubConnectionStore.getState().wsStatus).toBe('connected')
    hub.fail = 'none'
    await advance(5_000)
    expect(server()).toBe('connected')
  })

  it('reads the directory again after a reconnect and does not count an older read as fresh', async () => {
    const hub = await start(false)
    await mount()
    await connect()
    expect(readFor()).toBe(SCOPE)

    // A read is still running when the connection drops, and finishes before it is back.
    let release = () => {}
    hub.hold = new Promise((resolve) => { release = resolve })
    const { reads } = hub
    let old!: Promise<void>
    await act(async () => {
      old = useHubConnectionStore.getState().syncActiveHub()
      await vi.waitFor(() => expect(hub.reads).toBe(reads + 1))
    })
    await act(async () => { FakeSocket.all.at(-1)!.drop() })
    expect(useHubConnectionStore.getState().wsStatus).toBe('reconnecting')
    expect(readFor()).toBeNull()
    hub.hold = undefined
    await act(async () => { release(); await old; await settle() })
    expect(readFor()).toBe(SCOPE)
    hub.groups = [{ groupId: 'bgrp_1', name: 'Renamed', sortOrder: 0, configVersion: 3 }]

    const sockets = FakeSocket.all.length
    await advance(20_000)
    expect(FakeSocket.all.length).toBe(sockets + 1)
    let duringRead: string | null = 'unset'
    await act(async () => { FakeSocket.all.at(-1)!.ready(); duringRead = readFor(); await settle() })
    expect(duringRead).toBeNull()
    expect(readFor()).toBe(SCOPE)
    expect(useHubConnectionStore.getState().getActiveScopedData()!.botGroups!.map((g) => g.name)).toEqual(['Renamed'])
  })
})

describe('RHEA-859 connection recovery', () => {
  it('distinguishes local, cold-start interruption, reconnect and explicit revocation without scope data', () => {
    const locale = usePrefsStore.getState().locale
    usePrefsStore.setState({ locale: 'zh' })
    try {
      const profile = { hubId: HUB, connectionState: 'offline' as const }
      expect(hubSessionLabel(null, false, 'disconnected')).toBe('仅本机模式')
      expect(hubSessionLabel(profile, false, 'disconnected')).toBe('仅本机模式')
      expect(hubSessionLabel(profile, true, 'disconnected')).toBe('连接暂时中断')
      expect(hubSessionLabel(profile, true, 'reconnecting')).toBe('服务器重连中')
      expect(hubSessionLabel({ ...profile, connectionState: 'revoked' }, false, 'revoked')).toBe('授权已失效，需重新登录')
    } finally { usePrefsStore.setState({ locale }) }
  })

  it('loads identities and devices once across profile replacements and again on token change', async () => {
    await createTestHub({ desktop: false })
    const fetch = vi.fn(async (_url: string) => Response.json({ ok: false }, { status: 503 }))
    vi.stubGlobal('fetch', fetch)
    function Auth() {
      const profile = useHubConnectionStore(s => s.getActiveProfile())
      const session = useHubConnectionStore(s => s.getActiveSession())
      const params = useStableHubAuth(profile, session)
      return createElement('div', null,
        params && createElement(AccountAuthMethodsPanel, { auth: params }),
        createElement(UnifiedDeviceManager, {}))
    }
    root = createRoot(testDoc.createElement('div') as unknown as Element)
    await act(async () => root!.render(createElement(Auth)))
    const replace = (accessToken: string) => act(async () => {
      useHubConnectionStore.setState(s => ({
        profiles: s.profiles.map(p => ({ ...p, accounts: p.accounts.map(a => ({ ...a, accessToken })) }))
      }))
    })
    await replace('synthetic')
    await replace('synthetic')
    const paths = () => fetch.mock.calls.map(([url]) => new URL(url).pathname).sort()
    expect(paths()).toEqual(['/api/hub/v1/auth/devices', '/api/hub/v1/auth/identities'])
    fetch.mockClear()
    await replace('rotated')
    expect(paths()).toEqual(['/api/hub/v1/auth/devices', '/api/hub/v1/auth/identities'])
  })

  it('treats gateways and desktop timeouts as transient even with an HTTP status', () => {
    for (const status of [502, 503, 504]) {
      for (const code of ['', `HTTP_${status}`, `http_${status}`, 'invalid_json_response',
        'BAD_GATEWAY', 'SERVICE_UNAVAILABLE', 'GATEWAY_TIMEOUT']) {
        expect(new HubClientError(status, code, '').code).toBe('NETWORK_ERROR')
      }
      expect(desktopAuthFailure({ statusCode: status, errorCode: 'timeout', errorMessage: '' }).code).toBe('NETWORK_ERROR')
    }
    expect(new HubClientError(0, 'network_error', '').code).toBe('NETWORK_ERROR')
    expect(new HubClientError(401, 'DEVICE_REVOKED', '').code).toBe('DEVICE_REVOKED')
  })

  it.each([
    [503, 'CONNECTOR_NOT_ENROLLED'], [503, 'HUB_RESTART_INTERRUPTED'],
    [504, 'CONNECTOR_TIMEOUT'], [504, 'UPSTREAM_TIMEOUT'], [502, 'UPSTREAM_HTTP_5XX']
  ] as const)('preserves %s %s without marking the Hub offline', async (status, code) => {
    await createTestHub({ desktop: false })
    vi.stubGlobal('fetch', async () => Response.json({ code }, { status }))
    const st = useHubConnectionStore.getState()
    await expect(st.requestBotGroups(SCOPE, auth => fetchHubBotGroups(auth)))
      .rejects.toMatchObject({ status, code })
    expect(useHubConnectionStore.getState().getActiveProfile()?.connectionState).toBe('connected')
  })

  it('jitters reconnects with a bounded delay', () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    expect(wsRetryDelay(0)).toBe(1000)
    expect(wsRetryDelay(3)).toBe(8000)
    random.mockReturnValue(0.999999)
    expect(wsRetryDelay(100)).toBe(60000)
  })

  it('coalesces node events, keeps mixed directory invalidations and skips unrelated reads', async () => {
    const hub = await createTestHub({ desktop: false })
    const st = useHubConnectionStore.getState()
    function emit(domain: string, configSeq: number) {
      st.applyLiveWsEventForTest(HUB, ACCOUNT, {
        conversationId: '', opaqueCursor: '',
        event: { eventId: String(configSeq), conversationId: '', visibleSeq: 0, type: 'config.changed',
          actorId: 'hub', occurredAtMs: Date.now(), payload: { domain, configSeq } }
      })
    }
    emit('node', 1)
    emit('node', 2)
    await vi.advanceTimersByTimeAsync(200)
    expect(hub.requests.map(r => new URL(r.url).pathname)).toEqual(['/api/hub/v1/nodes/status'])
    hub.requests.length = 0
    emit('bot', 3)
    emit('node', 4)
    await vi.advanceTimersByTimeAsync(200)
    expect(hub.requests.map(r => new URL(r.url).pathname).sort()).toEqual([
      '/api/hub/v1/accounts/policy', '/api/hub/v1/connectors', '/api/hub/v1/directory/bots/availability', '/api/hub/v1/nodes/status'
    ])
  })

  it('refreshes availability when the node disappears at heartbeat expiry', async () => {
    const hub = await createTestHub({ desktop: false })
    const scope = useHubConnectionStore.getState().getActiveScopedData()!
    useHubConnectionStore.setState({ scopedData: { [SCOPE]: { ...scope, nodes: [{
      hubId: HUB, tenantId: hub.item.tenantId, nodeId: 'n', accountId: ACCOUNT, ownerId: 'owner',
      displayName: 'Mac', platform: 'mac', status: 'online', exposedBotKeys: [], lastHeartbeatAtMs: Date.now()
    }] } } })
    await mount()
    await advance(90_001)
    expect(hub.requests.map(r => new URL(r.url).pathname).sort()).toEqual([
      '/api/hub/v1/accounts/policy', '/api/hub/v1/directory/bots/availability', '/api/hub/v1/nodes/status'
    ])
  })

  it('ignores identical directory snapshots during reconcile', async () => {
    const hub = await createTestHub({})
    const { changeLocalGrant } = useHubConnectionStore.getState()
    const spy = vi.fn<typeof changeLocalGrant>().mockResolvedValue()
    useHubConnectionStore.setState({ changeLocalGrant: spy })
    try {
      setSync(false)
      await mount()
      const count = spy.mock.calls.length
      expect(count).toBeGreaterThan(0)
      await act(async () => { hub.deliver(); await settle() })
      await advance(300)
      expect(spy).toHaveBeenCalledTimes(count)
    } finally {
      useHubConnectionStore.setState({ changeLocalGrant })
    }
  })
})

describe('RHEA-859 node availability and uncertain sends', () => {
  const store = useHubConnectionStore
  const active = () => store.getState().getActiveScopedData()!
  const emit = (configSeq: number, status: string, domain = 'node') =>
    store.getState().applyLiveWsEventForTest(HUB, ACCOUNT, {
      conversationId: '', opaqueCursor: '',
      event: { eventId: String(configSeq), conversationId: '', visibleSeq: 0, type: 'config.changed',
        actorId: 'hub', occurredAtMs: Date.now(), payload: { domain, configSeq, nodeId: 'mac', status } }
    })

  async function setup(online = true) {
    const hub = await createTestHub({ desktop: false, directory: {
      executionNodeId: 'mac', directDmCapability: 'remote_isolated_relay', connectorState: 'ready'
    } })
    const { item } = hub
    const node = {
      hubId: HUB, tenantId: item.tenantId, accountId: ACCOUNT, ownerId: 'owner', nodeId: 'mac',
      platform: 'mac' as const, displayName: 'Mac', status: online ? 'online' as const : 'offline' as const,
      exposedBotKeys: [], directDmBotKeys: [item.routeKey], lastHeartbeatAtMs: Date.now()
    }
    const server = { node, bots: [item], reads: 0, failure: '', posts: [] as RequestInit[] }
    const original = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/nodes/status')) return Response.json({ nodes: [server.node] })
      if (url.endsWith('/bot-groups') && init.method === 'POST') {
        return Response.json({ group: { groupId: 'g1', name: 'Group', sortOrder: 1 } })
      }
      if (url.endsWith('/dispatch') && server.failure) return new Response('Gateway timeout', { status: 504 })
      if (url.endsWith('/bots/availability')) {
        server.reads++
        return Response.json({ bots: server.bots.map(bot => ({ bot,
          availability: { directDmAvailable: server.node.status === 'online' && Date.now() - server.node.lastHeartbeatAtMs <= 90_000 } })) })
      }
      if (url.endsWith('/messages') && init.method === 'POST') {
        server.posts.push(init)
        if (server.posts.length === 1 && server.failure) {
          if (server.failure === 'timeout') throw new HubClientError(0, 'timeout', 'timeout')
          return new Response('Gateway timeout', { status: 504 })
        }
        return Response.json({ data: { messageId: 'm', text: 'hello', seq: 1 } })
      }
      return original(url, init)
    })
    store.setState({ scopedData: { [SCOPE]: { ...active(), nodes: [node], conversationsById: {
      dm: { conversationId: 'dm', kind: 'dm', title: 'Mac', tenantId: item.tenantId, accountId: ACCOUNT,
        createdBy: 'owner', createdAtMs: 1, updatedAtMs: 1, latestSeq: 0, participants: [{
          participantId: 'mac', kind: 'bot', role: 'member', displayName: 'Mac', route: item.route, joinedAtMs: 1
        }] }
    } } } })
    return server
  }

  it('restores direct DM on node recovery, skips timestamp-only reads and detects changed grants', async () => {
    const server = await setup(false)
    emit(1, 'offline', 'bot')
    await vi.advanceTimersByTimeAsync(150)
    expect(active().bots[0]?.availability?.directDmAvailable).toBe(false)
    server.node = { ...server.node, status: 'online' }
    emit(2, 'online')
    await vi.advanceTimersByTimeAsync(150)
    expect(active().bots[0]?.availability?.directDmAvailable).toBe(true)
    expect(await store.getState().sendMessage({ conversationId: 'dm', text: 'hello' })).toEqual({ ok: true })
    expect(server.posts).toHaveLength(1)
    server.node = { ...server.node, lastHeartbeatAtMs: Date.now() + 1 }
    emit(3, 'online')
    await vi.advanceTimersByTimeAsync(150)
    expect(server.reads).toBe(2)
    server.node = { ...server.node, directDmBotKeys: [] }
    emit(4, 'online')
    await vi.advanceTimersByTimeAsync(150)
    expect(server.reads).toBe(3)
  })

  it('restores a sleeping Mac DM without an offline status or redundant directory reads', async () => {
    const server = await setup()
    server.node = { ...server.node, lastHeartbeatAtMs: Date.now() - 91_000 }
    await store.getState().syncActiveHub()
    expect(active().nodes[0]?.status).toBe('online')
    expect(active().bots[0]?.availability?.directDmAvailable).toBe(false)
    await store.getState().refreshNodes()
    expect(server.reads).toBe(1)
    server.node = { ...server.node, lastHeartbeatAtMs: Date.now() }
    emit(1, 'online')
    await vi.advanceTimersByTimeAsync(150)
    expect(active().bots[0]?.availability?.directDmAvailable).toBe(true)
    expect(await store.getState().sendMessage({ conversationId: 'dm', text: 'hello' })).toEqual({ ok: true })
    expect(server.posts).toHaveLength(1)
    server.node = { ...server.node, lastHeartbeatAtMs: Date.now() + 1 }
    emit(2, 'online')
    await vi.advanceTimersByTimeAsync(150)
    expect(server.reads).toBe(2)
  })

  it.each(['full', 'bot', 'group write', 'revoke'])('preserves interrupted sync data on %s', async kind => {
    const server = await setup()
    const old = server.bots[0]!
    const added = { ...old, routeKey: old.routeKey + '2', route: { ...old.route, botId: old.route.botId + '2' } }
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const original = globalThis.fetch
    let reads = 0
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const result = await original(url, init)
      if (url.endsWith('/bots/availability') && ++reads === 1) await gate
      return result
    })
    const pending = kind !== 'bot' ? store.getState().syncActiveHub() : emit(1, 'online', 'bot')
    await vi.advanceTimersByTimeAsync(150)
    expect(reads).toBe(1)
    server.bots.push(added)
    if (kind === 'group write') {
      await store.getState().requestBotGroups(SCOPE, auth => createHubBotGroup(auth, { name: 'Group' }),
        (_, result) => ({ botGroups: [result.group] }))
      emit(2, '', 'bot_group')
    } else if (kind === 'revoke') {
      server.bots.shift()
      await store.getState().changeLocalGrant({ kind: 'revoke', keys: [old.routeKey] })
    } else {
      server.node = { ...server.node, status: 'offline' }
      emit(2, 'offline')
    }
    release()
    await pending
    await vi.advanceTimersByTimeAsync(300)
    expect(active().bots.map(b => b.routeKey)).toEqual(server.bots.map(b => b.routeKey))
    expect(active().nodes[0]?.status).toBe(server.node.status)
    if (kind === 'group write') expect(active().botGroups?.[0]?.groupId).toBe('g1')
    if (kind !== 'bot') expect(active().lastSyncedAtMs).toBeTruthy()
    expect(reads).toBe(2)
  })

  it.each(['already offline', 'dispatch timeout'])('keeps offline fields on %s', async kind => {
    const server = await setup(false)
    server.failure = '504'
    if (kind === 'already offline') {
      await store.getState().sendMessage({ conversationId: 'other', text: 'first' })
      expect(store.getState().getActiveProfile()?.connectionState).toBe('offline')
    }
    const fields = {
      attachmentIds: ['att'], offlineQueuePolicy: 'fail_closed' as const, offlineQueueTtlMs: 60000,
      references: [{ sourceHubId: HUB, sourceConversationId: 'dm', sourceMessageId: 'parent' }]
    }
    expect(await store.getState().sendMessage({ conversationId: 'dm', text: 'next', ...fields }))
      .toEqual({ ok: true, queued: true })
    expect(active().offlineOutbox.at(-1)).toMatchObject(fields)
  })

  it('only assigns a new key if the user changes the queued text', async () => {
    const server = await setup()
    server.failure = '504'
    await store.getState().sendMessage({ conversationId: 'dm', text: 'hello' })
    const key = active().offlineOutbox[0].idempotencyKey
    store.getState().editOfflineOutboxItem(key, 'hello')
    expect(active().offlineOutbox[0].idempotencyKey).toBe(key)
    store.getState().editOfflineOutboxItem(key, 'changed')
    expect(active().offlineOutbox[0].idempotencyKey).not.toBe(key)
  })

  it.each(['504', 'timeout'])('replays identical body and key after %s', async failure => {
    const server = await setup()
    server.failure = failure
    const references = [{ sourceHubId: HUB, sourceConversationId: 'dm', sourceMessageId: 'parent' }]
    expect(await store.getState().sendMessage({ conversationId: 'dm', text: 'hello', replyToMessageId: 'parent',
      offlineQueuePolicy: 'queue_cancellable', offlineQueueTtlMs: 60000, attachmentIds: ['att'], references }))
      .toEqual({ ok: true, queued: true })
    expect(await store.getState().flushOfflineOutbox()).toEqual({ delivered: 1, failed: 0 })
    expect(server.posts).toHaveLength(2)
    const [first, retry] = server.posts
    const body = JSON.parse(String(first.body))
    expect(body).toMatchObject({ idempotencyKey: expect.stringMatching(/^msg_/), mentions: [server.bots[0].route],
      replyToMessageId: 'parent', offlineQueuePolicy: 'queue_cancellable', offlineQueueTtlMs: 60000, attachmentIds: ['att'], references })
    expect(retry.body).toBe(first.body)
    for (const post of server.posts) expect(new Headers(post.headers).get('Idempotency-Key')).toBe(body.idempotencyKey)
  })
})

describe('RHEA-941 P1-E: useLocalDirectory waits for fresh Hub directory after reconnect', () => {
  it('blocks reconcile while directoryRefreshPendingFor matches active scope, then reconciles once fresh directory arrives', async () => {
    const hub = await createTestHub({ directory: { connectorState: 'ready' } })
    const reconcileSpy = vi.fn(async () => ({
      confirmedRouteKeys: [],
      revokedRouteKeys: [],
      needsHubRevokeRouteKeys: []
    }))
    ;(globalThis.window as { botark?: unknown }).botark = {
      executionNode: {
        getStatus: vi.fn(async () => ({
          enabled: true,
          hubId: HUB,
          accountId: ACCOUNT,
          namespaceKey: SCOPE,
          nodeId: 'node-mac-1',
          displayName: 'Mac',
          platform: 'mac',
          status: 'online',
          catalogBotKeys: [],
          exposedBotKeys: [],
          directDmBotKeys: [],
          mainSessionDirectDmBotKeys: [],
          authorizedWorkspaceRoots: [],
          relayActive: true,
          lastHeartbeatAtMs: Date.now(),
          legacyLanIndependent: true
        })),
        configure: vi.fn(async (cfg) => ({
          enabled: true,
          hubId: HUB,
          accountId: ACCOUNT,
          namespaceKey: SCOPE,
          nodeId: cfg.nodeId ?? 'node-mac-1',
          displayName: 'Mac',
          platform: 'mac',
          status: 'online',
          catalogBotKeys: cfg.catalogBotKeys ?? [],
          exposedBotKeys: cfg.exposedBotKeys ?? [],
          directDmBotKeys: cfg.directDmBotKeys ?? [],
          mainSessionDirectDmBotKeys: cfg.mainSessionDirectDmBotKeys ?? [],
          authorizedWorkspaceRoots: [],
          relayActive: true,
          lastHeartbeatAtMs: Date.now(),
          legacyLanIndependent: true
        })),
        heartbeatNow: vi.fn(),
        setOffline: vi.fn(),
        onStatusChanged: () => () => {},
        reconcileMainSessionGrants: reconcileSpy
      }
    }

    // Simulate WS just reconnected (`wsStatus: 'connected'`) BEFORE `syncActiveHub()` has finished fetching fresh directory!
    useHubConnectionStore.setState({ wsStatus: 'connected', directoryRefreshPendingFor: SCOPE })
    await mount()
    await advance(500)

    // MUST NOT have reconciled against the stale pre-disconnect directory snapshot!
    expect(reconcileSpy).not.toHaveBeenCalled()

    // Once `syncActiveHub()` finishes fetching the fresh directory and clears `directoryRefreshPendingFor`, reconcile runs!
    await act(async () => {
      useHubConnectionStore.setState({ directoryRefreshPendingFor: null })
      await settle()
    })
    await advance(300)
    expect(reconcileSpy).toHaveBeenCalled()
    expect(hub.item.routeKey).toBeTruthy()
    delete (globalThis.window as { botark?: unknown }).botark
  })

  it.each([
    {
      label: 'bot directory WS event arrives within 5s after Hub recovers',
      capabilities: [BOT_GROUP_SYNC_CAPABILITY],
      triggerBotWsEvent: true
    },
    {
      label: 'Hub does NOT support bot-group-sync-v1 and recovers via needsRead retry',
      capabilities: [] as string[],
      triggerBotWsEvent: false
    }
  ])(
    'RHEA-942 P2 #1 real WS reconnect: barrier clears after initial 500 -> recovery ($label) and retries pending Hub revoke',
    async ({ capabilities, triggerBotWsEvent }) => {
      const { mkdtempSync, rmSync } = await import('node:fs')
      const { tmpdir } = await import('node:os')
      const { join } = await import('node:path')
      const { RelayMainSessionGrantStore } = await import('../../../main/desktopServer/relayMainSessionGrantStore')

      class ReconnectSocket {
        static readonly OPEN = 1
        static all: ReconnectSocket[] = []
        readyState = 1
        onmessage?: (ev: { data: string }) => void
        onclose?: (ev: { code: number; reason: string }) => void
        constructor() {
          ReconnectSocket.all.push(this)
        }
        send() {}
        close() {}
        ready() {
          this.onmessage?.({ data: JSON.stringify({ type: 'ws.ready', capabilities }) })
        }
      }

      const dir = mkdtempSync(join(tmpdir(), 'botark-rhea942-p21-ws-'))
      const realGrantStore = new RelayMainSessionGrantStore({ userDataDir: dir })
      const hub = await createTestHub({
        capabilities,
        bot: localBot({ platformId: 'grok', selectedAgentId: 'agent_ws_1' }),
        directory: {
          providerId: 'grok',
          connectorState: 'ready',
          mainSessionDirectDmAuthorized: true,
          mainSessionAuthVersion: 1
        }
      })

      // Seed real pendingHubRevoke (offline local revoke before WS reconnect)
      realGrantStore.beginGrant({
        hubId: HUB,
        accountId: ACCOUNT,
        routeKey: hub.routeKey,
        localAccountId: 'acc-1',
        agentId: 'agent_ws_1',
        authorizedByDeviceId: 'dev-mac'
      })
      realGrantStore.confirmGrant({ hubId: HUB, accountId: ACCOUNT, routeKey: hub.routeKey, authVersion: 1 })
      realGrantStore.revokeGrant(HUB, ACCOUNT, hub.routeKey, { markPendingHubRevoke: true, baseAuthVersion: 1 })
      expect(realGrantStore.listPendingHubRevokesForScope(HUB, ACCOUNT)).toHaveLength(1)

      const localBindings = new Map([
        [hub.routeKey, { routeKey: hub.routeKey, localAccountId: 'acc-1', selectedAgentId: 'agent_ws_1' }]
      ])

      const origExec = (globalThis.window as { botark?: { executionNode?: Record<string, unknown> } }).botark
        ?.executionNode
      ;(globalThis.window as { botark?: unknown }).botark = {
        executionNode: {
          ...origExec,
          reconcileMainSessionGrants: vi.fn(async (input) =>
            realGrantStore.reconcileWithHubSnapshot({
              hubId: input.hubId,
              accountId: input.accountId,
              hubBots: input.hubBots,
              localBindingsByRouteKey: localBindings,
              clearedHubRevokeRouteKeys: input.clearedHubRevokeRouteKeys
            })
          )
        }
      }

      let failDirectory500 = true
      const revokePatches: Array<Record<string, unknown>> = []
      const baseFetch = globalThis.fetch
      vi.stubGlobal('fetch', async (rawUrl: string, init: RequestInit = {}) => {
        const url = String(rawUrl)
        const method = (init.method ?? 'GET').toUpperCase()
        if (url.includes('ticket')) {
          return Response.json({ ticket: 'synthetic-ws-ticket', expiresAtMs: Date.now() + 60_000 })
        }
        if (failDirectory500 && url.includes('/directory/bots') && method === 'GET') {
          return Response.json({ code: 'INTERNAL', message: 'temporary 500' }, { status: 500 })
        }
        if (url.endsWith('/bot-groups') && method === 'GET') {
          return Response.json({ groups: [] })
        }
        if (url.includes('/conversations') && method === 'GET') {
          return Response.json({ previews: [], conversations: [], messages: [], events: [] })
        }
        if (method === 'PATCH' && url.includes('/directory/bots/')) {
          const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
          if (body.mainSessionDirectDmAuthorized === false) {
            revokePatches.push(body)
            hub.set({ mainSessionDirectDmAuthorized: false, mainSessionAuthVersion: 2 })
            return Response.json({ ok: true, data: hub.item })
          }
        }
        return baseFetch(rawUrl, init)
      })
      vi.stubGlobal('WebSocket', ReconnectSocket)

      try {
        // Start disconnected (simulating offline state when user revoked locally before WS reconnects!)
        useHubConnectionStore.setState({ wsStatus: 'disconnected', botGroupsReadFor: null })
        await mount()
        // Trigger REAL WS reconnect (`connectActiveWs` -> `ws.ready` -> sets `directoryRefreshPendingFor` + kicks `syncActiveHub`)
        await act(async () => {
          await useHubConnectionStore.getState().connectActiveWs()
          await settle()
        })
        await act(async () => {
          ReconnectSocket.all.at(-1)!.ready()
          await settle()
        })

        // Initial syncActiveHub failed with 500 -> barrier MUST still be active & pending revoke untouched!
        expect(useHubConnectionStore.getState().directoryRefreshPendingFor).toBe(SCOPE)
        expect(revokePatches).toEqual([])
        expect(realGrantStore.listPendingHubRevokesForScope(HUB, ACCOUNT)).toHaveLength(1)

        // Hub recovers!
        failDirectory500 = false
        if (triggerBotWsEvent) {
          // Within 5s, a Bot directory WS event arrives and triggers `refreshDirectory`!
          await act(async () => {
            useHubConnectionStore.getState().applyLiveWsEventForTest(HUB, ACCOUNT, {
              conversationId: '',
              opaqueCursor: '',
              event: {
                eventId: 'ev-bot-rec-1',
                conversationId: '',
                visibleSeq: 0,
                type: 'config.changed',
                actorId: 'hub',
                occurredAtMs: Date.now(),
                payload: { domain: 'bot', configSeq: 2 }
              }
            })
            await settle()
          })
          await advance(1_000)
        } else {
          // No WS event arrives & Hub has no bot-group-sync capability -> `needsRead` retry fires at 5s!
          await advance(5_500)
        }

        // Allow reconcile debounce (250ms) to complete
        await advance(500)

        // Barrier MUST be cleared, reconcile MUST have run, PATCH false retried, and pendingHubRevoke cleared!
        expect(useHubConnectionStore.getState().directoryRefreshPendingFor).toBeNull()
        expect(revokePatches).toContainEqual(expect.objectContaining({ mainSessionDirectDmAuthorized: false }))
        expect(realGrantStore.listPendingHubRevokesForScope(HUB, ACCOUNT)).toEqual([])
      } finally {
        useHubConnectionStore.getState().disconnectActive()
        rmSync(dir, { recursive: true, force: true })
      }
    }
  )
})
