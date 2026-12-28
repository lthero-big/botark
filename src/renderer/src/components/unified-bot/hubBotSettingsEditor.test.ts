import { act, createElement, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clickNode, findByTestId, testDoc } from '@/components/chat/_stage4aTestDom'
import { FakeEvent } from '@/components/hub/_testDom'
import { findEditableHubBot } from '@/components/info/InfoPanel'
import { LocalBotAccess } from '@/components/settings/LocalBotAccess'
import { clearHubBotAppearanceForTests, getSavedHubBotAppearance, setHubBotAppearance } from '@/lib/hubBotAppearance'
import { createTestHub, localBot, signOut, trackAsyncWork, ACCOUNT, HUB, SCOPE } from '@/services/_botSettingsTestHub'
import { useAccountSyncSettingsStore } from '@/services/accountSyncSettings'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { BotDetailDrawer } from './BotDetailDrawer'
import { HubBotAvatarDialog } from './HubBotAvatarDialog'
import { HubBotSettingsEditor } from './HubBotSettingsEditor'

type DialogProps = Parameters<typeof import('@/components/ui/BotAvatarEditorDialog')['BotAvatarEditorDialog']>[0]
let dialog: DialogProps
vi.mock('@/components/ui/BotAvatarEditorDialog', () => ({
  BotAvatarEditorDialog: (props: DialogProps) => {
    dialog = props
    return null
  }
}))

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

const cleanups: (() => void)[] = []
function render(element: ReactElement) {
  const host = testDoc.createElement('div')
  testDoc.body.appendChild(host)
  const root = createRoot(host as unknown as Element)
  act(() => root.render(element))
  cleanups.push(() => act(() => root.unmount()))
  return host
}
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  clearHubBotAppearanceForTests()
  useAccountSyncSettingsStore.setState({ byScope: {} })
})

const drawer = (hubBot: Parameters<typeof BotDetailDrawer>[0]['hubBot'], extra = {}) =>
  createElement(BotDetailDrawer, { hubBot, connected: true, onClose: () => undefined, ...extra })

describe('Bot details', () => {
  it('offers renaming on the web only when the Hub declares protection', async () => {
    for (const [capabilities, canRename] of [[['bot-user-fields-v1'], true], [[], false]] as const) {
      const hub = await createTestHub({ desktop: false, capabilities })
      const host = render(drawer(hub.item))
      act(() => clickNode(findByTestId(host, 'bot-detail-edit-hub-bot')!))
      expect(Boolean(findByTestId(host, 'hub-bot-edit-name'))).toBe(canRename)
      expect(findByTestId(host, 'hub-bot-edit-avatar')).toBeTruthy()
    }
  })

  it('has no editor for a cloud Bot', async () => {
    const hub = await createTestHub({ desktop: false, directory: { locality: 'cloud_bot' } })
    expect(findByTestId(render(drawer(hub.item)), 'bot-detail-edit-hub-bot')).toBeFalsy()
  })

  it('shows both names on the Mac and changes nothing until the user picks one', async () => {
    const hub = await createTestHub({ bot: localBot({ name: 'Mac', nameLocked: true }), directory: { displayName: 'Web' } })
    useAccountSyncSettingsStore.getState().setCrossDeviceSyncEnabled(HUB, ACCOUNT, true)
    const host = render(drawer(hub.item, { localBot: hub.local() }))
    const text = findByTestId(host, 'bot-settings-conflict')!.textContent
    expect(text).toContain('Mac')
    expect(text).toContain('Web')
    expect(hub.patches).toEqual([])
    await act(async () => { clickNode(findByTestId(host, 'bot-settings-conflict-name-hub')!) })
    expect(hub.local().name).toBe('Web')
    expect(hub.patches).toEqual([])
  })
})

describe('InfoPanel edit target', () => {
  it('matches the full route and never falls back to platform and account', async () => {
    const hub = await createTestHub({ desktop: false })
    const scope = useHubConnectionStore.getState().scopedData[SCOPE]!
    const shown = { id: hub.item.route.botId, platformId: 'gemini-web', activeAccountId: ACCOUNT } as const
    expect(findEditableHubBot(shown, scope)?.routeKey).toBe(hub.routeKey)
    expect(findEditableHubBot({ ...shown, id: 'another-bot' }, scope)).toBeUndefined()
    expect(findEditableHubBot({ ...shown, activeAccountId: 'other' }, scope)).toBeUndefined()
  })
})

describe('sync switch', () => {
  it('does not publish the Bots already in the directory again', async () => {
    const hub = await createTestHub({})
    const host = render(createElement(LocalBotAccess))
    await act(async () => { clickNode(findByTestId(host, 'toggle-account-cross-device-sync')!) })
    expect(useAccountSyncSettingsStore.getState().getPreference(HUB, ACCOUNT).crossDeviceSyncEnabled).toBe(true)
    expect(hub.registered).toEqual([])
  })
})

describe('saving an avatar', () => {
  const PICTURE = 'data:image/png;base64,AA'
  const savedHere = (routeKey: string) => getSavedHubBotAppearance(SCOPE, routeKey)

  /** Pick a built-in character over an uploaded picture, exactly as the shared dialog reports it. */
  const pickCharacter = () => act(() => {
    dialog.onSaveAvatar!(undefined)
    dialog.onSaveCharacter!({ shape: 'star', color: 'red' })
  })

  async function openFromSidebar() {
    const hub = await createTestHub({ desktop: false })
    const settle = trackAsyncWork()
    setHubBotAppearance(SCOPE, hub.routeKey, { avatar: PICTURE })
    render(createElement(HubBotAvatarDialog, {
      bot: localBot({ id: hub.routeKey, avatar: PICTURE }), scopeKey: SCOPE, routeKey: hub.routeKey, onClose: () => undefined
    }))
    const close = () => act(async () => { dialog.onOpenChange(false); await settle() })
    return { hub, close }
  }

  it('drops the uploaded picture only after the Hub saved the new avatar', async () => {
    const { hub, close } = await openFromSidebar()
    pickCharacter()
    expect(savedHere(hub.routeKey)?.avatar).toBe(PICTURE)
    await close()
    expect(hub.item.avatar).toEqual({ kind: 'preset', value: 'star', color: 'red' })
    expect(savedHere(hub.routeKey)).toEqual({ avatar: undefined, avatarShape: 'star', avatarColor: 'red' })
  })

  it('keeps the uploaded picture when the save fails', async () => {
    const { hub, close } = await openFromSidebar()
    hub.beforeNextPatch(() => { throw new Error('offline') })
    pickCharacter()
    await close()
    expect(hub.patches).toHaveLength(1)
    expect(savedHere(hub.routeKey)).toEqual({ avatar: PICTURE })
  })

  it('stores nothing from the sidebar when the user signs out before the save returns', async () => {
    const { hub, close } = await openFromSidebar()
    hub.beforeNextPatch(signOut)
    pickCharacter()
    await close()
    expect(hub.patches).toHaveLength(1)
    expect(savedHere(hub.routeKey)).toBeUndefined()
  })

  it('stores nothing from Bot details when the user signs out before the save returns', async () => {
    const hub = await createTestHub({ desktop: false })
    const settle = trackAsyncWork()
    const host = render(createElement(HubBotSettingsEditor, { hubBot: hub.item, connected: true, onClose: () => undefined }))
    hub.beforeNextPatch(signOut)
    pickCharacter()
    await act(async () => {
      findByTestId(host, 'hub-bot-settings-editor')!.dispatchEvent(new FakeEvent('submit', { bubbles: true }))
      await settle()
    })
    expect(hub.patches).toHaveLength(1)
    expect(savedHere(hub.routeKey)).toBeUndefined()
  })
})
