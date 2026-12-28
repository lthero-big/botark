import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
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
})
