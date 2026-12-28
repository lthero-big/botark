import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearBotSettingsBaseline, getBotSettingsBaseline } from '@/lib/botSettingsBaseline'
import {
  clearHubBotAppearanceForScope, clearHubBotAppearanceForTests, getHubBotAppearance, setDirectoryBotAvatars, setHubBotAppearance
} from '@/lib/hubBotAppearance'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { createTestHub, localBot, seedBaseline, signOut, ACCOUNT, DEVICE, HUB, SCOPE } from './_botSettingsTestHub'
import { useAccountSyncSettingsStore } from './accountSyncSettings'
import {
  botNameFits, decideSync, findBotSettingsConflicts, resolveBotSettingsConflict, saveHubBotSettings, syncLocalBotSettings
} from './botSettingsSync'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

beforeEach(() => useAccountSyncSettingsStore.getState().setCrossDeviceSyncEnabled(HUB, ACCOUNT, true))

afterEach(() => {
  vi.unstubAllGlobals()
  clearHubBotAppearanceForTests()
})

const sync = () => syncLocalBotSettings(DEVICE)
const star = { kind: 'preset', value: 'star', color: 'red' }

describe('decideSync', () => {
  it.each([
    ['A', 'A', 'A', 'none'],
    ['B', 'A', 'A', 'push'],
    ['A', 'A', 'B', 'adopt'],
    ['B', 'A', 'B', 'record'],
    ['B', 'A', 'C', 'conflict'],
    ['A', undefined, undefined, 'push'],
    ['A', undefined, 'A', 'record'],
    ['A', undefined, 'B', 'conflict'],
    [undefined, undefined, undefined, 'none'],
    [undefined, undefined, 'B', 'adopt'],
    [undefined, 'A', 'B', 'adopt'],
    // An entry that lost its avatar must not wipe the one chosen on this device.
    ['A', 'A', undefined, 'push']
  ] as const)('local %s, baseline %s, hub %s -> %s', (local, baseline, hub, expected) => {
    expect(decideSync(local, baseline, hub)).toBe(expected)
  })
})

describe('Mac pass', () => {
  it('records equal values without sending anything', async () => {
    const hub = await createTestHub({})
    await sync()
    expect(hub.patches).toEqual([])
    expect(getBotSettingsBaseline(SCOPE, hub.routeKey)).toEqual({ name: 'A', configVersion: 10 })
  })

  it('leaves different names alone when they were never synced', async () => {
    const hub = await createTestHub({ directory: { displayName: 'B' } })
    await sync()
    expect(hub.patches).toEqual([])
    expect(hub.local().name).toBe('A')
    expect(findBotSettingsConflicts(SCOPE, hub.local(), hub.item)).toEqual({ name: { mine: 'A', hub: 'B' } })
  })

  it('lets a changed Hub name win over a platform-supplied one and locks it', async () => {
    const hub = await createTestHub({ bot: localBot({ name: 'Roster' }), directory: { displayName: 'B' } })
    seedBaseline(hub.routeKey, { name: 'A', configVersion: 9 })
    await sync()
    expect(hub.patches).toEqual([])
    expect(hub.local()).toMatchObject({ name: 'B', nameLocked: true })
  })

  it('never marks a platform-supplied name as a user edit and accepts the name the Hub kept', async () => {
    const hub = await createTestHub({ bot: localBot({ name: 'Roster' }) })
    seedBaseline(hub.routeKey, { name: 'A', configVersion: 10 })
    hub.respondWith(() => ({ bot: { ...hub.item, displayName: 'Protected' } }))
    await sync()
    expect(hub.patches).toEqual([{ displayName: 'Roster', expectedConfigVersion: 10 }])
    expect(hub.local().name).toBe('Protected')
    expect(getBotSettingsBaseline(SCOPE, hub.routeKey)?.name).toBe('Protected')
  })

  it('does not claim a user edit to a Hub that does not declare protection', async () => {
    const hub = await createTestHub({ bot: localBot({ name: 'Mac', nameLocked: true }), capabilities: [] })
    seedBaseline(hub.routeKey, { name: 'A', configVersion: 10 })
    await sync()
    expect(hub.patches).toEqual([{ displayName: 'Mac', expectedConfigVersion: 10 }])
  })

  it('never sends default avatars, uploaded pictures or roster avatars', async () => {
    for (const bot of [
      localBot(),
      localBot({ avatar: 'data:image/png;base64,AA' }),
      localBot({ platformId: 'grok', avatarShape: 'sparkle', avatarColor: 'violet', avatarLocked: false })
    ]) {
      const hub = await createTestHub({ bot })
      await sync()
      expect(hub.patches).toEqual([])
      expect(findBotSettingsConflicts(SCOPE, hub.local(), hub.item)).toEqual({})
    }
  })

  it('adopts the Hub avatar when the Mac has none of its own and keeps the uploaded picture', async () => {
    const picture = 'data:image/png;base64,AA'
    const hub = await createTestHub({ bot: localBot({ avatar: picture }), directory: { avatar: star } })
    await sync()
    expect(hub.patches).toEqual([])
    expect(hub.local()).toMatchObject({ avatar: picture, avatarShape: 'star', avatarColor: 'red', avatarLocked: true })
  })

  it('leaves avatar kinds it does not know alone', async () => {
    const hub = await createTestHub({
      bot: localBot({ avatarShape: 'star', avatarColor: 'red' }), directory: { avatar: { kind: 'emoji', value: 'x' } }
    })
    await sync()
    expect(hub.patches).toEqual([])
    expect(hub.local().avatarShape).toBe('star')
  })

  it('ignores a directory snapshot older than the last agreed one', async () => {
    const hub = await createTestHub({ bot: localBot({ name: 'New' }), directory: { displayName: 'Old', configVersion: 8 } })
    seedBaseline(hub.routeKey, { name: 'New', configVersion: 12 })
    await sync()
    expect(hub.patches).toEqual([])
    expect(hub.local().name).toBe('New')
  })

  it('does not send a name over the Hub byte limit, nor retry one the Hub refused', async () => {
    expect(botNameFits('名'.repeat(40))).toBe(true)
    expect(botNameFits('名'.repeat(41))).toBe(false)
    const long = await createTestHub({ bot: localBot({ name: '名'.repeat(41), nameLocked: true }) })
    seedBaseline(long.routeKey, { name: 'A', configVersion: 10 })
    await sync()
    expect(long.patches).toEqual([])

    const hub = await createTestHub({ bot: localBot({ name: 'Refused', nameLocked: true }) })
    seedBaseline(hub.routeKey, { name: 'A', configVersion: 10 })
    const inner = globalThis.fetch
    let patchCount = 0
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (init?.method !== 'PATCH') return inner(url, init)
      patchCount += 1
      return Response.json({ code: 'INVALID_INPUT', message: 'no' }, { status: 400 })
    })
    await sync()
    await sync()
    expect(patchCount).toBe(1)
  })
})

describe('avatars chosen before the marker existed', () => {
  it.each(['grok', 'ds-bot'] as const)('leaves a %s avatar alone until the roster settles who chose it', async (platformId) => {
    const hub = await createTestHub({
      bot: localBot({ platformId, avatarShape: 'egg', avatarColor: 'blue' }), directory: { avatar: star }
    })
    await sync()
    expect(hub.patches).toEqual([])
    expect(hub.local()).toMatchObject({ avatarShape: 'egg', avatarColor: 'blue' })
    expect(findBotSettingsConflicts(SCOPE, hub.local(), hub.item)).toEqual({})

    useBotStore.setState({ bots: [{ ...hub.local(), avatarLocked: true }] })
    await sync()
    expect(hub.local().avatarShape).toBe('egg')
    expect(findBotSettingsConflicts(SCOPE, hub.local(), hub.item).avatar)
      .toEqual({ mine: { shape: 'egg', color: 'blue' }, hub: { shape: 'star', color: 'red' } })
  })
})

describe('conflict choice', () => {
  it('stores nothing for the account when the user signs out before the save returns', async () => {
    const hub = await createTestHub({ bot: localBot({ name: 'Mac', nameLocked: true }), directory: { displayName: 'Web' } })
    hub.beforeNextPatch(signOut)
    await resolveBotSettingsConflict({ scopeKey: SCOPE, bot: hub.local(), hubBot: hub.item, field: 'name', keep: 'mine' })
    expect(hub.patches).toHaveLength(1)
    expect(getBotSettingsBaseline(SCOPE, hub.routeKey)).toBeUndefined()
  })

  it('keeps the Hub value or sends the local one as a user edit', async () => {
    const make = async () => {
      const hub = await createTestHub({ bot: localBot({ name: 'Mac', nameLocked: true }), directory: { displayName: 'Web' } })
      return { hub, input: { scopeKey: SCOPE, bot: hub.local(), hubBot: hub.item, field: 'name' as const } }
    }
    const first = await make()
    await resolveBotSettingsConflict({ ...first.input, keep: 'hub' })
    expect(first.hub.patches).toEqual([])
    expect(first.hub.local().name).toBe('Web')

    const second = await make()
    expect(await resolveBotSettingsConflict({ ...second.input, keep: 'mine' })).toMatchObject({ status: 'saved' })
    expect(second.hub.patches).toEqual([{ displayName: 'Mac', userEdit: true, expectedConfigVersion: 10 }])
    expect(getBotSettingsBaseline(SCOPE, second.hub.routeKey)?.name).toBe('Mac')
  })
})

describe('web save', () => {
  it('sends only the changed field with the opened version', async () => {
    const hub = await createTestHub({ desktop: false })
    const result = await saveHubBotSettings({ routeKey: hub.routeKey, opened: hub.item, name: ' Web ' })
    expect(result.status).toBe('saved')
    expect(hub.patches).toEqual([{ displayName: 'Web', userEdit: true, expectedConfigVersion: 10 }])
    expect(useHubConnectionStore.getState().scopedData[SCOPE]!.bots[0]!.displayName).toBe('Web')
  })

  it('retries once when only the sign-in state moved the version', async () => {
    const hub = await createTestHub({ desktop: false })
    hub.beforeNextPatch(() => hub.set({ connectorState: 'ready' }))
    expect((await saveHubBotSettings({ routeKey: hub.routeKey, opened: hub.item, name: 'Web' })).status).toBe('saved')
    expect(hub.patches.map((p) => p.expectedConfigVersion)).toEqual([10, 11])
  })

  it('shows the other value instead of overwriting it', async () => {
    const hub = await createTestHub({ desktop: false })
    hub.beforeNextPatch(() => hub.set({ displayName: 'Mac' }))
    expect(await saveHubBotSettings({ routeKey: hub.routeKey, opened: hub.item, name: 'Web' }))
      .toMatchObject({ status: 'conflict', current: { displayName: 'Mac' } })
    expect(hub.patches).toHaveLength(1)
    expect(hub.item.displayName).toBe('Mac')
  })

  it('reports success only when the Hub confirms the protected name', async () => {
    const hub = await createTestHub({ desktop: false })
    hub.respondWith(() => ({ nameProtected: false }))
    expect(await saveHubBotSettings({ routeKey: hub.routeKey, opened: hub.item, name: 'Web' }))
      .toEqual({ status: 'error', reason: 'unconfirmed' })
  })

  it('does not rename through a Hub without protection, but still saves an avatar', async () => {
    const hub = await createTestHub({ desktop: false, capabilities: [] })
    expect(await saveHubBotSettings({ routeKey: hub.routeKey, opened: hub.item, name: 'Web' }))
      .toEqual({ status: 'error', reason: 'unsupported' })
    expect((await saveHubBotSettings({
      routeKey: hub.routeKey, opened: hub.item, character: { shape: 'star', color: 'red' }
    })).status).toBe('saved')
    expect(hub.patches).toEqual([{ avatar: star, expectedConfigVersion: 10 }])
  })

  it('refuses Bots that are not this account’s own desktop Bots', async () => {
    const hub = await createTestHub({ desktop: false, directory: { locality: 'cloud_bot' } })
    expect(await saveHubBotSettings({ routeKey: hub.routeKey, opened: hub.item, name: 'Web' }))
      .toEqual({ status: 'error', reason: 'missing' })
    expect(hub.patches).toEqual([])
  })

  it('renames only DMs titled exactly like the old name', async () => {
    const hub = await createTestHub({ desktop: false })
    const rename = vi.fn(async () => ({ ok: true as const, title: 'Web', mode: 'server' as const }))
    const original = useHubConnectionStore.getState().renameHubConversation
    const dm = (conversationId: string, title: string, titleCustomized: boolean) => ({
      conversationId, title, titleCustomized, kind: 'dm' as const, surface: 'inbox' as const, primaryBotRoute: hub.item.route,
      lastVisibleSeq: 0, unreadCount: 0, lastActivityAtMs: 0, pinned: false
    })
    useHubConnectionStore.setState((s) => ({
      renameHubConversation: rename as unknown as typeof original,
      scopedData: { ...s.scopedData, [SCOPE]: { ...s.scopedData[SCOPE]!, previews: [
        dm('same', 'A', true), dm('custom', 'My notes', true), dm('default', 'A', false)
      ] } }
    }))
    await saveHubBotSettings({ routeKey: hub.routeKey, opened: hub.item, name: 'Web' })
    useHubConnectionStore.setState({ renameHubConversation: original })
    expect(rename.mock.calls).toEqual([['same', 'Web']])
  })
})

describe('stored state', () => {
  it('prefers the directory avatar, and keeps a picture uploaded in this browser', () => {
    setHubBotAppearance(SCOPE, 'r', { avatarShape: 'egg', avatarColor: 'blue' })
    setDirectoryBotAvatars(SCOPE, [{ routeKey: 'r', avatar: star } as never])
    expect(getHubBotAppearance(SCOPE, 'r')).toEqual({ avatarShape: 'star', avatarColor: 'red' })
    setHubBotAppearance(SCOPE, 'r', { avatar: 'data:x' })
    expect(getHubBotAppearance(SCOPE, 'r')?.avatar).toBe('data:x')
  })

  it('forgets the baseline on sign-out even when no avatar was saved here', async () => {
    const hub = await createTestHub({})
    seedBaseline(hub.routeKey, { name: 'A' })
    clearHubBotAppearanceForScope(SCOPE)
    expect(getBotSettingsBaseline(SCOPE, hub.routeKey)).toBeUndefined()
    seedBaseline(hub.routeKey, { name: 'A' })
    clearBotSettingsBaseline(SCOPE, ['other'])
    expect(getBotSettingsBaseline(SCOPE, hub.routeKey)).toEqual({ name: 'A' })
  })

  it('marks a chosen avatar so a roster refresh cannot replace it', async () => {
    const hub = await createTestHub({ bot: localBot({ platformId: 'grok', avatarShape: 'sparkle', avatarColor: 'violet' }) })
    useBotStore.getState().setBotCharacter('local-a', { shape: 'star', color: 'red' })
    expect(hub.local().avatarLocked).toBe(true)
    await sync()
    expect(hub.patches).toEqual([{ avatar: star, expectedConfigVersion: 10 }])
  })
})
