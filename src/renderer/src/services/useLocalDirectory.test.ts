import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { createEmptyScopedHubData, useHubConnectionStore } from '@/store/hubConnectionStore'
import { setLocalHubConversationGroupId } from '@/lib/hubConversationPrefs'
import { BOT_GROUP_SYNC_CAPABILITY } from './hubClient'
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
