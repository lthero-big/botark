import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stage4aLocalStorage } from '@/components/chat/_stage4aTestDom'
import { getBotPins, setPendingPin } from '@/lib/botPins'
import { buildLocalRouteMapping } from '@/lib/botRouteMapping'
import { useBotStore } from '@/store/botStore'
import { createEmptyScopedHubData, makeHubScopeKey, useHubConnectionStore } from '@/store/hubConnectionStore'
import type { HubBotDirectoryItem } from '@shared/hub/types'
import { useAccountSyncSettingsStore } from './accountSyncSettings'
import { syncBotGroups } from './botGroupSync'
import { pinHubBot, setBotPin, syncBotPins } from './botPinSync'
import { BOT_GROUP_SYNC_CAPABILITY } from './hubClient'
import { ACCOUNT, DEVICE, HUB, SCOPE, createTestHub, localBot, signOut } from './_botSettingsTestHub'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

/** Holds back the route lookup of a click. */
const mapping = vi.hoisted(() => ({ gate: undefined as Promise<void> | undefined }))
vi.mock('@/lib/botRouteMapping', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/botRouteMapping')>()
  return {
    ...original,
    buildLocalRouteMapping: async (...args: Parameters<typeof original.buildLocalRouteMapping>) => {
      await mapping.gate
      return original.buildLocalRouteMapping(...args)
    }
  }
})

interface Chat { conversationId: string; kind: 'dm' | 'group'; title: string; pinned: boolean; primaryBotRoute?: HubBotDirectoryItem['route'] }

/** Follows `get_or_create_direct_conversation` and `set_conversation_pinned` in the Rust Hub. Every value is synthetic. */
class FakeHub {
  chats: Chat[] = []
  writes: string[] = []
  failReads = false
  onWrite: ((label: string) => Response | void) | undefined
  constructor(readonly bots: HubBotDirectoryItem[]) {}
  chat(bot = this.bots[0]!, pinned = false) {
    const chat: Chat = { conversationId: `c${this.chats.length + 1}`, kind: 'dm', title: bot.displayName, pinned, primaryBotRoute: bot.route }
    this.chats.push(chat)
    return chat
  }
  pins() { return this.chats.filter((c) => c.pinned).map((c) => c.conversationId) }
  handle(path: string, method: string, body: Record<string, any>): Response {
    if (method !== 'GET') {
      const label = path === 'conversations/direct' ? 'direct' : `${path.split('/')[1]} ${body['pinned'] ? 'pin' : 'unpin'}`
      const answer = this.onWrite?.(label)
      this.writes.push(label + ('title' in body ? ' TITLE' : ''))
      if (answer) return answer
      if (label === 'direct') {
        const bot = this.bots.find((b) => b.routeKey === body['targetRouteKey'])!
        const known = this.chats.find((c) => c.primaryBotRoute === bot.route)
        return Response.json({ ok: true, created: !known, conversation: { ...(known ?? this.chat(bot)), participants: [] } })
      }
      const chat = this.chats.find((c) => c.conversationId === path.split('/')[1])!
      chat.pinned = body['pinned']
      return Response.json({ ok: true, conversation: chat })
    }
    if (this.failReads && path.startsWith('conversations/previews')) return Response.json({ code: 'INTERNAL' }, { status: 500 })
    if (path === 'bot-groups') return Response.json({ groups: [{ groupId: 'g', name: 'Work', sortOrder: 0, configVersion: 1 }] })
    if (path.startsWith('directory/bots')) return Response.json({ bots: this.bots.map((bot) => ({ bot, availability: { isAvailable: true } })) })
    const opened = this.chats.find((c) => path === `conversations/${c.conversationId}/snapshot`)
    if (opened) return Response.json({ conversation: { ...opened, participants: [] }, messages: [], events: [] })
    const previews = this.chats.map((c) => ({ ...c, lastActivityAtMs: 1, unreadCount: 0, lastVisibleSeq: 0 }))
    return Response.json({ previews, conversations: previews, nodes: [], contacts: [], delegations: [], runs: [], threads: [], workspaces: [], connectors: [], policy: null })
  }
}

const HUB_B = 'hub-b'
const SCOPE_B = makeHubScopeKey(HUB_B, 'acct-b')
let hub: FakeHub
let hubB: FakeHub
let route: string

const bot = () => useBotStore.getState().bots[0]!
const pinned = () => Boolean(bot().pinned)
const notice = () => useHubConnectionStore.getState().notice?.text ?? ''
const read = () => useHubConnectionStore.getState().syncActiveHub()
async function pass() {
  await read()
  await syncBotGroups(DEVICE)
  await syncBotPins(DEVICE)
}
const online = (yes: boolean) => useHubConnectionStore.setState(yes ? { wsStatus: 'connected' } : { wsStatus: 'disconnected', botGroupsReadFor: null })
function use(which: 'a' | 'b') {
  useHubConnectionStore.setState({ activeProfileId: which === 'a' ? 'profile' : 'profile-b', activeAccountId: which === 'a' ? ACCOUNT : 'acct-b', botGroupsReadFor: null })
}

async function setup(input: { pinned?: boolean; desktop?: boolean } = {}) {
  const base = await createTestHub({ bot: localBot({ pinned: input.pinned }), capabilities: [BOT_GROUP_SYNC_CAPABILITY], desktop: input.desktop })
  route = base.routeKey
  const { bots, accounts } = useBotStore.getState()
  const mapping = await buildLocalRouteMapping(HUB_B, 'acct-b', DEVICE, bots, accounts)
  const routeB = mapping.localBotIdToRouteKey.get('local-a')
  hub = new FakeHub([{ ...base.item, groupId: 'g' }])
  hubB = new FakeHub(routeB ? [{ ...base.item, groupId: 'g', routeKey: routeB, executionNodeId: mapping.nodeId,
    route: { hubId: HUB_B, providerId: 'gemini-web', accountId: 'acct-b', botId: routeB.split('::')[3]! } }] : [])
  vi.stubGlobal('fetch', async (rawUrl: string, init: RequestInit = {}) => {
    const url = new URL(String(rawUrl))
    return (url.host.startsWith('b.') ? hubB : hub).handle(url.pathname.replace('/api/hub/v1/', ''), init.method ?? 'GET', init.body ? JSON.parse(String(init.body)) : {})
  })
  const profile = useHubConnectionStore.getState().profiles[0]!
  useHubConnectionStore.setState({
    profiles: [profile, { ...profile, id: 'profile-b', hubId: HUB_B, endpointUrl: 'https://b.synth.invalid', accounts: [{ ...profile.accounts[0]!, accountId: 'acct-b' }] }],
    scopedData: { [SCOPE]: createEmptyScopedHubData(HUB, ACCOUNT), [SCOPE_B]: createEmptyScopedHubData(HUB_B, 'acct-b') },
    botGroupsReadFor: null, notice: null
  })
  const sync = useAccountSyncSettingsStore.getState()
  sync.setCrossDeviceSyncEnabled(HUB, ACCOUNT, true)
  sync.setCrossDeviceSyncEnabled(HUB_B, 'acct-b', true)
}

beforeEach(() => { stage4aLocalStorage.clear() })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('first match', () => {
  it('is pinned when either side was, once', async () => {
    for (const [here, there] of [[true, false], [false, true], [true, true], [false, false]] as const) {
      await setup({ pinned: here })
      hub.chat(undefined, there)
      await pass()
      expect([pinned(), hub.pins().length]).toEqual([here || there, here || there ? 1 : 0])
      const { length } = hub.writes
      await pass()
      expect(hub.writes).toHaveLength(length)
    }
  })

  it('creates no chat for a pin from before, keeps it here, and shares it once the chat exists', async () => {
    await setup({ pinned: true })
    await pass()
    expect(hub.writes).toEqual([])
    expect([pinned(), bot().pinOnAccount]).toEqual([true, undefined])
    hub.chat()
    await pass()
    expect(hub.pins()).toEqual(['c1'])
    expect(bot().pinOnAccount).toBe(true)
  })

  it('does not act on chats and Bots remembered from an earlier connection', async () => {
    await setup()
    hub.chat()
    await read()
    online(false)
    useBotStore.getState().setBotPinned('local-a', true, false)
    online(true)
    await syncBotPins(DEVICE)
    expect([hub.writes, getBotPins(SCOPE).matched]).toEqual([[], []])
    await pass()
    expect(hub.pins()).toEqual(['c1'])
  })

  it('writes nothing before the chats and Bots were read, or while sync is off', async () => {
    await setup({ pinned: true })
    hub.chat()
    await syncBotPins(DEVICE)
    hub.failReads = true
    await pass()
    hub.failReads = false
    const sync = useAccountSyncSettingsStore.getState()
    sync.setCrossDeviceSyncEnabled(HUB, ACCOUNT, false)
    await pass()
    await setBotPin('local-a', false)
    expect(hub.writes).toEqual([])
    expect(getBotPins(SCOPE)).toEqual({ matched: [], pending: {}, lost: [] })
  })
})

describe('changes', () => {
  it('pinning a Bot without a chat opens one without a title, then pins it', async () => {
    await setup()
    await pass()
    await setBotPin('local-a', true)
    expect(hub.writes).toEqual(['direct', 'c1 pin'])
    expect([pinned(), hub.pins()]).toEqual([true, ['c1']])
    await setBotPin('local-a', false)
    expect(hub.pins()).toEqual([])
    await pass()
    expect(pinned()).toBe(false)
    expect(getBotPins(SCOPE).pending).toEqual({})
  })

  it('a Hub change made while this Mac was offline is taken, not undone', async () => {
    await setup({ pinned: true })
    const chat = hub.chat()
    await pass()
    online(false)
    chat.pinned = false
    hub.writes = []
    online(true)
    await pass()
    expect([pinned(), hub.writes]).toEqual([false, []])
    chat.pinned = true
    await pass()
    expect([pinned(), hub.writes]).toEqual([true, []])
  })

  it('a change made offline waits, also across a lost answer, and is sent once', async () => {
    await setup()
    hub.chat()
    await pass()
    online(false)
    await setBotPin('local-a', true)
    expect(getBotPins(SCOPE).pending[route]).toEqual({ botId: 'local-a', pinned: true })
    online(true)
    hub.onWrite = () => { throw new TypeError('connection lost') }
    await pass()
    hub.onWrite = undefined
    expect([pinned(), hub.pins()]).toEqual([true, []])
    await pass()
    expect([pinned(), hub.pins(), getBotPins(SCOPE).pending]).toEqual([true, ['c1'], {}])
  })

  it('a second change while the first is being sent wins', async () => {
    await setup()
    hub.chat()
    await pass()
    let changed: Promise<void> | undefined
    hub.onWrite = (label) => { if (label === 'c1 pin') changed ??= setBotPin('local-a', false) }
    await setBotPin('local-a', true)
    await changed
    await pass()
    expect([pinned(), hub.pins(), getBotPins(SCOPE).pending]).toEqual([false, [], {}])
  })

  it('a refused change is reported and the Hub is followed, without resending', async () => {
    await setup()
    hub.chat()
    await pass()
    hub.onWrite = (label) => (label === 'direct' ? undefined : Response.json({ code: 'FORBIDDEN' }, { status: 403 }))
    await setBotPin('local-a', true)
    expect(pinned()).toBe(false)
    expect(notice()).toContain('没有接受对「A」的置顶')
    const { length } = hub.writes
    await pass()
    expect(hub.writes).toHaveLength(length)
  })

  it('asks the Hub which chat counts when an old account has several, and leaves group chats alone', async () => {
    await setup()
    hub.chat()
    hub.chat(undefined, true)
    hub.chats.push({ conversationId: 'room', kind: 'group', title: 'Room', pinned: true })
    await pass()
    expect(hub.writes).toEqual(['direct'])
    expect(pinned()).toBe(false)
    expect(hub.pins()).toEqual(['c2', 'room'])
    await pass()
    expect(hub.writes).toEqual(['direct'])
    hub.chats[0]!.pinned = true
    hub.chats[1]!.pinned = false
    await pass()
    expect([pinned(), hub.writes]).toEqual([true, ['direct']])
  })

  it('on the web, a Bot without a chat is pinned through a new chat, and a failure is said', async () => {
    await setup({ desktop: false })
    await read()
    const item = useHubConnectionStore.getState().getActiveScopedData()!.bots[0]!
    online(false)
    await pinHubBot(item)
    expect(hub.writes).toEqual([])
    expect(notice()).toContain('没有置顶')
    online(true)
    await pinHubBot(item)
    expect(hub.writes).toEqual(['direct', 'c1 pin'])
    expect(useHubConnectionStore.getState().getActiveScopedData()!.previews[0]).toMatchObject({ conversationId: 'c1', pinned: true })
  })
})

describe('a record that differs from the Bot', () => {
  const syncSetting = (on: boolean) => useAccountSyncSettingsStore.getState().setCrossDeviceSyncEnabled(HUB, ACCOUNT, on)

  it.each([true, false])('wins once after a crash before the Bot was saved (pin: %s)', async (wanted) => {
    await setup({ pinned: !wanted })
    hub.chat(undefined, !wanted)
    await pass()
    hub.writes = []
    setPendingPin(SCOPE, route, { botId: 'local-a', pinned: wanted })
    await pass()
    expect([pinned(), hub.pins().length, getBotPins(SCOPE).pending]).toEqual([wanted, wanted ? 1 : 0, {}])
    expect(hub.writes).toEqual(['direct', wanted ? 'c1 pin' : 'c1 unpin'])
  })

  it('wins once when the Bot was unpinned while sync was off', async () => {
    await setup()
    hub.chat()
    await pass()
    online(false)
    await setBotPin('local-a', true)
    syncSetting(false)
    await setBotPin('local-a', false)
    syncSetting(true)
    online(true)
    await pass()
    expect([pinned(), hub.pins(), getBotPins(SCOPE).pending]).toEqual([true, ['c1'], {}])
  })

  it('does not undo a click that is not recorded yet', async () => {
    await setup()
    hub.chat()
    await pass()
    online(false)
    await setBotPin('local-a', true)
    // More chats make the pass ask the Hub which one counts. The click comes at that point, and is recorded only
    // after the pass has gone on with the older record. Three, since the answer for two is remembered from above.
    hub.chat(undefined, true)
    hub.chat(undefined, true)
    online(true)
    let click: Promise<void> | undefined
    let record = () => {}
    hub.onWrite = () => {
      if (click) return
      mapping.gate = new Promise((resolve) => { record = resolve })
      click = setBotPin('local-a', false)
      mapping.gate = undefined
    }
    await pass()
    expect(pinned()).toBe(true)
    record()
    await click
    await pass()
    expect([pinned(), hub.chats[0]!.pinned, getBotPins(SCOPE).pending]).toEqual([false, false, {}])
  })
})

describe('a pin made only for this Mac', () => {
  it('stays after sync is turned on again, though the Bot was matched before', async () => {
    await setup()
    hub.chat()
    await pass()
    const sync = useAccountSyncSettingsStore.getState()
    sync.setCrossDeviceSyncEnabled(HUB, ACCOUNT, false)
    await setBotPin('local-a', true)
    sync.setCrossDeviceSyncEnabled(HUB, ACCOUNT, true)
    await pass()
    await pass()
    expect([pinned(), bot().pinOnAccount, hub.writes]).toEqual([true, undefined, []])
    // Sharing it, or a pin made elsewhere, turns it into a pin of the account.
    hub.chats[0]!.pinned = true
    await pass()
    expect(bot().pinOnAccount).toBe(true)
    hub.chats[0]!.pinned = false
    await pass()
    expect(pinned()).toBe(false)
  })

  it.each(['chat', 'no chat'])('stays when made offline under an account that was never loaded (%s on A)', async (onA) => {
    await setup()
    if (onA === 'chat') hub.chat()
    await pass()
    online(false)
    use('b')
    await setBotPin('local-a', true)
    expect(bot().pinOnAccount).toBeUndefined()
    use('a')
    online(true)
    await pass()
    expect([pinned(), bot().pinOnAccount, hub.writes]).toEqual([true, undefined, []])
  })
})

describe('accounts', () => {
  it('an unsent change is dropped at the switch itself, even if the other account never connects', async () => {
    await setup()
    hub.chat()
    await pass()
    online(false)
    await setBotPin('local-a', true)
    use('b')
    expect(getBotPins(SCOPE)).toMatchObject({ pending: {}, lost: [{ botId: 'local-a', pinned: true }] })
    use('a')
    online(true)
    await pass()
    expect([pinned(), hub.writes]).toEqual([false, []])
  })

  it.each(['chat', 'no chat'])('a pin of one account never reaches another, in both directions (%s on B)', async (onB) => {
    await setup({ pinned: true })
    hub.chat()
    if (onB === 'chat') hubB.chat()
    await pass()
    expect(hub.pins()).toEqual(['c1'])
    use('b')
    await pass()
    expect([pinned(), hubB.writes]).toEqual([false, []])
    hub.writes = []
    use('a')
    await pass()
    expect([pinned(), hub.writes]).toEqual([true, []])

    use('b')
    await pass()
    await setBotPin('local-a', true)
    expect(hubB.pins()).toHaveLength(1)
    hub.chats[0]!.pinned = false
    use('a')
    await pass()
    expect([pinned(), hub.writes]).toEqual([false, []])
  })

  it('a change left unsent by a switch is named, kept off the other account, and not replayed', async () => {
    await setup()
    hub.chat()
    hubB.chat()
    await pass()
    online(false)
    await setBotPin('local-a', true)
    use('b')
    online(true)
    await pass()
    expect(notice()).toContain('置顶「A」')
    expect([pinned(), hubB.writes, getBotPins(SCOPE_B).lost]).toEqual([false, [], []])
    use('a')
    await pass()
    expect([pinned(), hub.writes]).toEqual([false, []])
    expect(getBotPins(SCOPE).lost).toEqual([{ botId: 'local-a', pinned: true }])
  })

  it('after signing out and in, the Hub is followed and an unsent change stays listed', async () => {
    await setup({ pinned: true })
    const chat = hub.chat()
    await pass()
    online(false)
    chat.pinned = false
    await setBotPin('local-a', false)
    await setBotPin('local-a', true)
    const { scopedData } = useHubConnectionStore.getState()
    signOut()
    hub.writes = []
    useHubConnectionStore.setState({ activeAccountId: ACCOUNT, wsStatus: 'connected', scopedData })
    await pass()
    expect([pinned(), hub.writes]).toEqual([false, []])
    expect(getBotPins(SCOPE).lost).toEqual([{ botId: 'local-a', pinned: true }])
  })
})
