import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stage4aLocalStorage } from '@/components/chat/_stage4aTestDom'
import { dismissLostGroupEdits, getBotGroupLinks, setUnsentGroupEdits } from '@/lib/botGroupLinks'
import { getBotSettingsBaseline, setBotSettingsBaseline } from '@/lib/botSettingsBaseline'
import { buildLocalRouteMapping } from '@/lib/botRouteMapping'
import { getLocalHubConversationGroupId, setLocalHubConversationGroupId } from '@/lib/hubConversationPrefs'
import { useBotStore } from '@/store/botStore'
import { createEmptyScopedHubData, makeHubScopeKey, useHubConnectionStore } from '@/store/hubConnectionStore'
import type { BotAccount } from '@/types'
import type { HubBotDirectoryItem } from '@shared/hub/types'
import { useAccountSyncSettingsStore } from './accountSyncSettings'
import { addBotGroup, moveHubBotToGroup, receivingGroup, removeBotGroup, renameBotGroup, reorderBotGroup, type BotGroupsView } from './botGroups'
import { describeGroupEdits, findUnsentGroupEdits, sharedGroupTarget, syncBotGroups } from './botGroupSync'
import { BOT_GROUP_SYNC_CAPABILITY } from './hubClient'
import { ACCOUNT, DEVICE, HUB, SCOPE, createTestHub, localBot, signOut } from './_botSettingsTestHub'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

/** Follows the contract of `rust/botark-hub/src/hub_state/bot_groups.rs`. Every value here is synthetic. */
class FakeHub {
  groups: { groupId: string; name: string; sortOrder: number; configVersion: number; creationKey?: string }[] = []
  bots: HubBotDirectoryItem[] = []
  previews: Record<string, unknown>[] = []
  writes: string[] = []
  groupReads = 0
  failGroupReads = false
  /** Called before each write; may throw to drop the request, or return true to lose the answer. */
  onWrite: ((label: string) => boolean | void) | undefined
  private keys = new Map<string, string>()
  private seq = 100
  constructor(readonly prefix: string) {}

  group(name: string) {
    const group = { groupId: `bgrp_${this.prefix}${++this.seq}`, name, sortOrder: this.groups.length, configVersion: this.seq }
    this.groups.push(group)
    return group.groupId
  }
  bot(routeKey: string) { return this.bots.find((b) => b.routeKey === routeKey)! }
  move(routeKey: string, groupId: string | undefined) {
    this.bots = this.bots.map((b) => (b.routeKey === routeKey ? { ...b, groupId, configVersion: ++this.seq } : b))
  }
  rename(groupId: string, name: string) {
    this.groups = this.groups.map((g) => (g.groupId === groupId ? { ...g, name, configVersion: ++this.seq } : g))
  }
  order(ids: string[]) {
    this.groups = ids.map((id, sortOrder) => ({ ...this.groups.find((g) => g.groupId === id)!, sortOrder }))
  }
  remove(groupId: string) {
    this.groups = this.groups.filter((g) => g.groupId !== groupId)
    const movedToGroupId = this.groups[0]!.groupId
    const moved = this.bots.filter((b) => b.groupId === groupId).map((b) => b.routeKey)
    for (const key of moved) this.move(key, movedToGroupId)
    return { ok: true, movedToGroupId, movedBotRouteKeys: moved }
  }
  names() { return this.groups.map((g) => g.name) }
  groupOf(routeKey: string) { return this.groups.find((g) => g.groupId === this.bot(routeKey).groupId)?.name }

  handle(path: string, method: string, body: Record<string, any>, headers: Record<string, string>): Response {
    const error = (status: number, code: string) => Response.json({ code, message: code }, { status })
    const syncs = (headers['X-Hub-Capabilities'] ?? '').includes(BOT_GROUP_SYNC_CAPABILITY)
    if (method !== 'GET') {
      if (!headers['X-Hub-Nonce']) return error(401, 'REPLAY_HEADERS_MISSING')
      const label = `${method} ${path.split('/')[0]}`
      const lost = this.onWrite?.(label)
      this.writes.push(label + (body.name ? ` ${body.name}` : ''))
      const response = this.write(path, method, body, syncs, error)
      if (lost) throw new TypeError('connection lost')
      return response
    }
    if (path === 'bot-groups') {
      this.groupReads += 1
      return this.failGroupReads ? error(500, 'INTERNAL') : Response.json({ groups: this.groups })
    }
    if (path.startsWith('directory/bots')) {
      return Response.json({ bots: this.bots.map((bot) => ({ bot, availability: { isAvailable: true } })) })
    }
    const opened = this.previews.find((p) => path === `conversations/${p['conversationId']}/snapshot`)
    if (opened) return Response.json({ conversation: { ...opened, participants: [] }, messages: [], events: [] })
    return Response.json({ previews: this.previews, conversations: this.previews, nodes: [], contacts: [], delegations: [], runs: [], threads: [], workspaces: [], connectors: [], policy: null })
  }

  private write(path: string, method: string, body: Record<string, any>, syncs: boolean, error: (s: number, c: string) => Response): Response {
    const [resource, id = ''] = path.split('/')
    if (resource === 'directory') {
      const key = decodeURIComponent(path.split('/')[2]!)
      if (this.bot(key).configVersion! > body.expectedConfigVersion) return error(409, 'CONFIG_VERSION_CONFLICT')
      if (syncs && 'groupId' in body && this.groups.some((g) => g.groupId === body.groupId)) this.move(key, body.groupId)
      return Response.json({ ok: true, bot: this.bot(key) })
    }
    if (method === 'POST') {
      const known = this.keys.get(body.creationKey)
      if (known) {
        const group = this.groups.find((g) => g.groupId === known)
        return group ? Response.json({ group }) : error(410, 'BOT_GROUP_DELETED')
      }
      const groupId = this.group(body.name)
      this.keys.set(body.creationKey, groupId)
      this.groups.at(-1)!.creationKey = body.creationKey
      return Response.json({ group: this.groups.at(-1) }, { status: 201 })
    }
    if (method === 'PUT') {
      if (body.orders.some((o: any) => !this.groups.some((g) => g.groupId === o.groupId))) return error(404, 'NOT_FOUND')
      this.order(body.orders.map((o: any) => o.groupId))
      return Response.json({ groups: this.groups })
    }
    const group = this.groups.find((g) => g.groupId === id)
    if (!group) return error(404, 'NOT_FOUND')
    if (method === 'DELETE') return this.groups.length === 1 ? error(409, 'LAST_BOT_GROUP') : Response.json(this.remove(id))
    if (group.configVersion > body.expectedConfigVersion) return error(409, 'CONFIG_VERSION_CONFLICT')
    this.rename(id, body.name)
    return Response.json({ group: this.groups.find((g) => g.groupId === id) })
  }
}

const HUB_B = 'hub-b'
const SCOPE_B = makeHubScopeKey(HUB_B, 'acct-b')
let hub: FakeHub
let hubB: FakeHub
let keys: Record<string, string>
let keysB: Record<string, string>
const CLOUD = `${HUB}::gemini-web::${ACCOUNT}::cloud`

const localNames = () => useBotStore.getState().groups.map((g) => g.name)
const localId = (name: string) => useBotStore.getState().groups.find((g) => g.name === name)!.id
const groupOf = (id: string) => {
  const { bots, groups } = useBotStore.getState()
  return groups.find((g) => g.id === bots.find((b) => b.id === id)!.groupId)?.name
}
const refresh = () => useHubConnectionStore.getState().syncActiveHub()
async function pass() {
  await refresh()
  await syncBotGroups(DEVICE)
}
const setGroups = (...names: string[]) => useBotStore.setState({ groups: names.map((name) => ({ id: `l-${name}`, name })) })
const put = (assign: Record<string, string>) => useBotStore.setState((s) => ({
  bots: s.bots.map((b) => (assign[b.id] ? { ...b, groupId: `l-${assign[b.id]}` } : b))
}))

function use(which: 'a' | 'b') {
  useHubConnectionStore.setState({ activeProfileId: which === 'a' ? 'profile' : 'profile-b', activeAccountId: which === 'a' ? ACCOUNT : 'acct-b' })
}

async function setup(input: { capabilities?: string[]; desktop?: boolean } = {}) {
  const capabilities = input.capabilities ?? [BOT_GROUP_SYNC_CAPABILITY]
  const base = await createTestHub({ capabilities, desktop: input.desktop })
  hub = new FakeHub('a')
  hubB = new FakeHub('b')
  const ids = ['a', 'b', 'c']
  const accounts = Object.fromEntries(ids.map((id) => [`acc-${id}`, {
    id: `acc-${id}`, platformId: 'gemini-web', displayName: id, handle: id, status: 'online'
  } as BotAccount]))
  const bots = ids.map((id) => localBot({ id, name: id, groupId: 'l-Work', accountIds: [`acc-${id}`], activeAccountId: `acc-${id}` }))
  const publish = async (target: FakeHub, hubId: string, accountId: string) => {
    const mapping = await buildLocalRouteMapping(hubId, accountId, DEVICE, bots, accounts)
    target.bots = ids.map((id) => {
      const routeKey = mapping.localBotIdToRouteKey.get(id)!
      return { ...base.item, routeKey, displayName: id, executionNodeId: mapping.nodeId, configVersion: 1,
        route: { hubId, providerId: 'gemini-web', accountId, botId: routeKey.split('::')[3]! } }
    })
    return Object.fromEntries(mapping.localBotIdToRouteKey)
  }
  keys = await publish(hub, HUB, ACCOUNT)
  keysB = await publish(hubB, HUB_B, 'acct-b')
  hub.bots.push({ ...base.item, routeKey: CLOUD, displayName: 'Cloud', locality: 'cloud_bot', executionNodeId: undefined, configVersion: 1,
    route: { hubId: HUB, providerId: 'gemini-web', accountId: ACCOUNT, botId: 'cloud' } } as HubBotDirectoryItem)

  if (input.desktop !== false) useBotStore.setState({ bots, accounts })
  setGroups('Work')
  vi.stubGlobal('fetch', async (rawUrl: string, init: RequestInit = {}) => {
    const url = new URL(String(rawUrl))
    const target = url.host.startsWith('b.') ? hubB : hub
    return target.handle(url.pathname.replace('/api/hub/v1/', ''), init.method ?? 'GET',
      init.body ? JSON.parse(String(init.body)) : {}, init.headers as Record<string, string>)
  })
  const profile = useHubConnectionStore.getState().profiles[0]!
  useHubConnectionStore.setState({
    profiles: [profile, { ...profile, id: 'profile-b', hubId: HUB_B, endpointUrl: 'https://b.synth.invalid',
      accounts: [{ ...profile.accounts[0]!, accountId: 'acct-b' }] }],
    scopedData: { [SCOPE]: createEmptyScopedHubData(HUB, ACCOUNT), [SCOPE_B]: createEmptyScopedHubData(HUB_B, 'acct-b') },
    botGroupsReadFor: null, notice: null
  })
  const sync = useAccountSyncSettingsStore.getState()
  sync.setCrossDeviceSyncEnabled(HUB, ACCOUNT, true)
  sync.setCrossDeviceSyncEnabled(HUB_B, 'acct-b', true)
}

const dm = (conversationId: string, title: string) => ({
  conversationId, kind: 'dm', title, lastActivityAtMs: 1, unreadCount: 0, lastMessagePreview: '',
  primaryBotRoute: { hubId: HUB, providerId: 'gemini-web', accountId: ACCOUNT, botId: 'cloud' }
})
const view = (): BotGroupsView => ({ groups: useBotStore.getState().groups, target: sharedGroupTarget(), groupIdOf: () => undefined })

beforeEach(() => { stage4aLocalStorage.clear() })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('first import', () => {
  it('uploads groups with Bots, leaves empty ones here, and then sends nothing more', async () => {
    await setup()
    setGroups('Empty', 'Work', 'Home')
    put({ c: 'Home' })
    await pass()
    expect(hub.names()).toEqual(['Work', 'Home'])
    expect([hub.groupOf(keys.a!), hub.groupOf(keys.c!)]).toEqual(['Work', 'Home'])
    expect(localNames()).toEqual(['Empty', 'Work', 'Home'])
    const count = hub.writes.length
    await pass()
    expect(hub.writes).toHaveLength(count)
  })

  it('takes a group the Hub already has for a Bot, and does not merge equal names', async () => {
    await setup()
    const other = hub.group('Work')
    for (const id of ['a', 'b', 'c']) hub.move(keys[id]!, other)
    await pass()
    expect(hub.names()).toEqual(['Work'])
    expect(localNames()).toEqual(['Work', 'Work'])
    expect(getBotGroupLinks(SCOPE).groups[useBotStore.getState().bots[0]!.groupId]?.hubId).toBe(other)
  })

  it.each([0, 1, 2, 3, 4])('interrupted at write %i, before or after it arrived, never duplicates', async (at) => {
    for (const arrives of [false, true]) {
      await setup()
      setGroups('Work', 'Home')
      put({ c: 'Home' })
      let count = 0
      hub.onWrite = () => {
        if (count++ !== at) return undefined
        if (arrives) return true
        throw new TypeError('offline')
      }
      await pass()
      hub.onWrite = undefined
      await pass()
      expect(hub.names()).toEqual(['Work', 'Home'])
      expect(localNames()).toEqual(['Work', 'Home'])
      expect([hub.groupOf(keys.a!), hub.groupOf(keys.b!), hub.groupOf(keys.c!)]).toEqual(['Work', 'Work', 'Home'])
    }
  })

  it('does not upload when the creation key cannot be saved', async () => {
    await setup()
    const setItem = stage4aLocalStorage.setItem.bind(stage4aLocalStorage)
    vi.spyOn(stage4aLocalStorage, 'setItem').mockImplementation((key, value) => {
      if (key.includes('botGroupLinks')) throw new Error('quota')
      setItem(key, value)
    })
    await pass()
    expect(hub.writes).toEqual([])
  })
})

describe('what is never mistaken for a deletion', () => {
  it('failed and empty reads', async () => {
    await setup()
    setGroups('Work', 'Home')
    put({ c: 'Home' })
    await pass()
    const writes = hub.writes.length
    hub.failGroupReads = true
    await pass()
    hub.failGroupReads = false
    const groups = hub.groups
    hub.groups = []
    await pass()
    expect(localNames()).toEqual(['Work', 'Home'])
    expect(hub.writes).toHaveLength(writes)
    hub.groups = groups
    await pass()
    expect(localNames()).toEqual(['Work', 'Home'])
  })

  it('a saved list from an earlier session', async () => {
    await setup()
    await pass()
    useHubConnectionStore.setState((s) => ({ botGroupsReadFor: null,
      scopedData: { ...s.scopedData, [SCOPE]: { ...s.scopedData[SCOPE]!, botGroups: [{ groupId: 'bgrp_old', name: 'Old', sortOrder: 0 }] } } }))
    await syncBotGroups(DEVICE)
    expect(localNames()).toEqual(['Work'])
  })

  it('a group missing on this Mac comes back from the Hub', async () => {
    await setup()
    setGroups('Work', 'Home')
    put({ c: 'Home' })
    await pass()
    useBotStore.getState().removeGroup('l-Home')
    await pass()
    expect(hub.names()).toEqual(['Work', 'Home'])
    expect(groupOf('c')).toBe('Home')
  })

  it('signing out and in, or switching sync off and on', async () => {
    await setup()
    setGroups('Work', 'Home')
    put({ c: 'Home' })
    await pass()
    const scopedData = useHubConnectionStore.getState().scopedData
    signOut()
    expect(JSON.stringify(getBotGroupLinks(SCOPE))).not.toContain('"name"')
    useHubConnectionStore.setState({ activeAccountId: ACCOUNT, wsStatus: 'connected', scopedData })
    await pass()
    const sync = useAccountSyncSettingsStore.getState()
    sync.setCrossDeviceSyncEnabled(HUB, ACCOUNT, false)
    const before = hub.writes.length
    await removeBotGroup('l-Home')
    await pass()
    expect(hub.writes).toHaveLength(before)
    sync.setCrossDeviceSyncEnabled(HUB, ACCOUNT, true)
    await pass()
    expect(hub.names()).toEqual(['Work', 'Home'])
    expect(localNames()).toEqual(['Work', 'Home'])
  })

  it('resetting the workspace', async () => {
    await setup()
    setGroups('Work', 'Home')
    put({ c: 'Home' })
    await pass()
    await useBotStore.getState().resetWorkspace()
    expect(getBotGroupLinks(SCOPE).groups).toEqual({})
    await pass()
    expect(hub.names()).toEqual(['Work', 'Home'])
    expect(localNames()).toEqual(['Workspace', 'Work', 'Home'])
  })
})

describe('changes in both directions', () => {
  const start = async () => {
    await setup()
    setGroups('Work', 'Home', 'Third')
    put({ b: 'Home', c: 'Third' })
    await pass()
  }
  const hubId = (name: string) => hub.groups.find((g) => g.name === name)!.groupId

  it('a rename here is sent, a rename there is taken, and the Hub wins when both changed', async () => {
    await start()
    await renameBotGroup('l-Work', 'Mine')
    await pass()
    expect(hub.names()[0]).toBe('Mine')
    hub.rename(hubId('Mine'), 'Theirs')
    await pass()
    expect(localNames()[0]).toBe('Theirs')
    await renameBotGroup('l-Work', 'Mine again')
    hub.rename(hubId('Theirs'), 'Theirs again')
    await pass()
    expect([localNames()[0], hub.names()[0]]).toEqual(['Theirs again', 'Theirs again'])
    expect(useHubConnectionStore.getState().notice?.text).toContain('Theirs again')
  })

  it('a long name is shortened to what the Hub accepts, without resending it forever', async () => {
    await start()
    useBotStore.getState().renameGroup('l-Work', '长'.repeat(40))
    await pass()
    expect(hub.names()[0]).toBe('长'.repeat(26))
    expect(localNames()[0]).toBe('长'.repeat(26))
  })

  it('order: sent when only this Mac changed it, taken from the Hub when both did', async () => {
    await start()
    await reorderBotGroup('l-Third', 'l-Work')
    await pass()
    expect(hub.names()).toEqual(['Third', 'Work', 'Home'])
    await reorderBotGroup('l-Home', 'l-Third')
    hub.order([hubId('Work'), hubId('Third'), hubId('Home')])
    await pass()
    expect(localNames()).toEqual(['Work', 'Third', 'Home'])
    expect(hub.names()).toEqual(['Work', 'Third', 'Home'])
  })

  it('a new group that is still empty is uploaded last', async () => {
    await start()
    await addBotGroup('Fresh')
    await pass()
    expect(hub.names()).toEqual(['Work', 'Home', 'Third', 'Fresh'])
  })

  it('a move here is sent, and a move there is taken without being sent back', async () => {
    await start()
    useBotStore.getState().moveBotToGroup('a', 'l-Home')
    await pass()
    expect(hub.groupOf(keys.a!)).toBe('Home')
    hub.move(keys.a!, hubId('Third'))
    const writes = hub.writes.length
    await pass()
    expect(groupOf('a')).toBe('Third')
    expect(hub.writes).toHaveLength(writes)
  })

  it('a move that races with another change is compared again', async () => {
    await start()
    useBotStore.getState().moveBotToGroup('a', 'l-Home')
    let raced = false
    hub.onWrite = () => {
      if (raced) return
      raced = true
      hub.move(keys.a!, hubId('Work'))
    }
    await pass()
    expect([groupOf('a'), hub.groupOf(keys.a!)]).toEqual(['Home', 'Home'])
  })

  it('a Bot in a group this client has not read yet is left alone', async () => {
    await start()
    useHubConnectionStore.setState((s) => ({ scopedData: { ...s.scopedData, [SCOPE]: { ...s.scopedData[SCOPE]!,
      bots: s.scopedData[SCOPE]!.bots.map((b) => (b.routeKey === keys.a ? { ...b, groupId: 'bgrp_new', configVersion: 999 } : b)) } } }))
    const writes = hub.writes.length
    await syncBotGroups(DEVICE)
    expect(hub.writes).toHaveLength(writes)
  })

  it('a deletion here follows the group the Hub chose and is not sent as a move', async () => {
    await start()
    expect(receivingGroup(view(), 'l-Home')?.name).toBe('Work')
    await removeBotGroup('l-Home')
    hub.order([hubId('Third'), hubId('Work'), hubId('Home')])
    hub.writes = []
    await pass()
    expect(hub.writes).toEqual(['DELETE bot-groups'])
    expect(hub.names()).toEqual(['Third', 'Work'])
    expect([groupOf('b'), hub.groupOf(keys.b!)]).toEqual(['Third', 'Third'])
  })

  it('a deletion interrupted after it arrived counts as done', async () => {
    await start()
    await removeBotGroup('l-Home')
    hub.onWrite = () => true
    await pass()
    hub.onWrite = undefined
    await pass()
    expect(hub.names()).toEqual(['Work', 'Third'])
    expect(localNames()).toEqual(['Work', 'Third'])
    expect(getBotGroupLinks(SCOPE).groups['l-Home']).toBeUndefined()
  })

  it('a new group whose upload was unanswered can still be deleted', async () => {
    await start()
    await addBotGroup('Oops')
    hub.onWrite = () => true
    await pass()
    hub.onWrite = undefined
    await removeBotGroup(localId('Oops'))
    await pass()
    expect(hub.names()).toEqual(['Work', 'Home', 'Third'])
    expect(localNames()).toEqual(['Work', 'Home', 'Third'])
  })

  it.each([true, false])('a group deleted here before its upload was answered is never created as a placeholder (arrived: %s)', async (arrived) => {
    await start()
    await addBotGroup('Oops')
    hub.onWrite = () => { if (!arrived) throw new TypeError('offline'); return true }
    await pass()
    hub.onWrite = undefined
    await removeBotGroup(localId('Oops'))
    hub.writes = []
    // No refresh first: the list read before the upload must not be what decides.
    await syncBotGroups(DEVICE)
    expect(hub.writes).toEqual(arrived ? ['DELETE bot-groups'] : [])
    expect(hub.names()).toEqual(['Work', 'Home', 'Third'])
    expect(localNames()).toEqual(['Work', 'Home', 'Third'])
    expect(Object.values(getBotGroupLinks(SCOPE).groups).every((link) => link.hubId && !link.deleting)).toBe(true)
  })

  it('a remote deletion moves Bots that only exist here, too', async () => {
    await start()
    hub.bots = hub.bots.filter((b) => b.routeKey !== keys.b)
    hub.remove(hubId('Home'))
    hub.writes = []
    await pass()
    expect(localNames()).toEqual(['Work', 'Third'])
    expect(groupOf('b')).toBe('Work')
    expect(hub.writes).toEqual([])
  })

  it('a move made offline survives the deletion of the group the Bot left', async () => {
    await start()
    useBotStore.getState().moveBotToGroup('b', 'l-Third')
    hub.remove(hubId('Home'))
    expect(hub.groupOf(keys.b!)).toBe('Work')
    await pass()
    expect([groupOf('b'), hub.groupOf(keys.b!)]).toEqual(['Third', 'Third'])
  })

  it('a group deleted elsewhere before its upload was confirmed is not created again', async () => {
    await start()
    await addBotGroup('Fresh')
    hub.onWrite = () => true
    await pass()
    hub.onWrite = undefined
    hub.remove(hubId('Fresh'))
    await pass()
    await pass()
    expect(hub.names()).toEqual(['Work', 'Home', 'Third'])
    expect(localNames()).toEqual(['Work', 'Home', 'Third'])
  })
})

describe('the last group', () => {
  it('uploads the group receiving the Bots before deleting', async () => {
    await setup()
    setGroups('Work', 'Empty')
    await pass()
    expect(hub.names()).toEqual(['Work'])
    await removeBotGroup('l-Work')
    await pass()
    expect(hub.names()).toEqual(['Empty'])
    expect([groupOf('a'), hub.groupOf(keys.a!)]).toEqual(['Empty', 'Empty'])
  })

  it('uploads even an empty receiving group, for a group that only holds Bots of other devices', async () => {
    await setup()
    useBotStore.setState({ bots: [] })
    setGroups('Empty')
    hub.move(CLOUD, hub.group('Cloud things'))
    await pass()
    await removeBotGroup(localId('Cloud things'))
    await pass()
    expect(hub.names()).toEqual(['Empty'])
    expect(hub.groupOf(CLOUD)).toBe('Empty')
    expect(localNames()).toEqual(['Empty'])
  })

  it('restores the group when the Hub refuses', async () => {
    await setup()
    setGroups('Work', 'Home')
    put({ c: 'Home' })
    await pass()
    await removeBotGroup('l-Home')
    let raced = false
    hub.onWrite = (label) => {
      if (raced || !label.startsWith('DELETE')) return
      raced = true
      hub.groups = hub.groups.filter((g) => g.name === 'Home')
      for (const id of ['a', 'b']) hub.move(keys[id]!, hub.groups[0]!.groupId)
    }
    await pass()
    expect(hub.names()).toEqual(['Home'])
    expect(localNames()).toEqual(['Home'])
    expect(groupOf('c')).toBe('Home')
    expect(getBotGroupLinks(SCOPE).groups['l-Home']?.deleting).toBeUndefined()
  })

  it('does not resurrect a concurrently deleted group or delete the remote survivor when both sides delete the last two groups (P0-3)', async () => {
    await setup()
    setGroups('G1', 'G2')
    put({ a: 'G1', b: 'G2', c: 'G2' })
    await pass()
    expect(hub.names()).toEqual(['G1', 'G2'])

    await removeBotGroup('l-G1')
    hub.remove(hub.groups.find((g) => g.name === 'G2')!.groupId)

    await pass()
    expect(hub.names()).toEqual(['G1'])
    expect(localNames()).toEqual(['G1'])
    expect(['a', 'b', 'c'].map((id) => hub.groupOf(keys[id]!))).toEqual(['G1', 'G1', 'G1'])
    expect(['a', 'b', 'c'].map(groupOf)).toEqual(['G1', 'G1', 'G1'])
  })
})

describe('accounts and older Hubs', () => {
  it('sends no group requests to a Hub that does not declare the capability', async () => {
    await setup({ capabilities: [] })
    await addBotGroup('Here')
    await removeBotGroup('l-Work')
    await pass()
    expect(hub.groupReads).toBe(0)
    expect(hub.writes).toEqual([])
    expect(localNames()).toEqual(['Here'])
  })

  it('never carries names, groups or moves of one account to another', async () => {
    await setup()
    setGroups('Work', 'Home')
    put({ c: 'Home' })
    await pass()
    use('b')
    await pass()
    expect(hubB.names()).toEqual(['Work', 'Home'])

    use('a')
    const secret = hub.group('Secret A')
    hub.move(keys.a!, secret)
    hub.rename(hub.groups[1]!.groupId, 'Home A')
    await pass()
    expect(groupOf('a')).toBe('Secret A')

    use('b')
    hubB.writes = []
    await pass()
    expect(hubB.names()).toEqual(['Work', 'Home'])
    expect(hubB.writes).toEqual([])
    expect(groupOf('a')).toBe('Work')
    expect(hubB.groupOf(keysB.a!)).toBe('Work')

    use('a')
    hub.writes = []
    await pass()
    expect(hub.names()).toEqual(['Work', 'Home A', 'Secret A'])
    expect(groupOf('a')).toBe('Secret A')
    expect(hub.writes).toEqual([])
  })

  it('a rename made while signed in to one account is not sent to another', async () => {
    await setup()
    await pass()
    use('b')
    await pass()
    await renameBotGroup('l-Work', 'Only for B')
    await pass()
    expect(hubB.names()).toEqual(['Only for B'])
    use('a')
    await pass()
    expect(hub.names()).toEqual(['Work'])
    expect(localNames()).toEqual(['Work'])
  })

  it('never uploads a hidden fromHub group from another account when deleting the last Hub group (P0-1)', async () => {
    await setup()
    const secret = hub.group('Secret A')
    hub.move(keys.a!, secret)
    await pass()
    const secretGroup = useBotStore.getState().groups.find((g) => g.name === 'Secret A')!
    expect(secretGroup.fromHub).toBe(true)

    // Case 1: Secret A (fromHub) precedes an unlinked non-fromHub local group when deleting the last Hub group.
    use('b')
    const hubBCloud = `${HUB_B}::gemini-web::acct-b::cloud`
    hubB.bots.push({ ...hubB.bots[0]!, routeKey: hubBCloud, displayName: 'Cloud B', locality: 'cloud_bot',
      executionNodeId: undefined, route: { hubId: HUB_B, providerId: 'gemini-web', accountId: 'acct-b', botId: 'cloud' } })
    hubB.move(hubBCloud, hubB.group('Cloud B'))
    useBotStore.setState({
      bots: [],
      groups: [secretGroup, { id: 'l-Other', name: 'Other' }]
    })
    await pass()
    expect(hubB.names()).toEqual(['Cloud B'])
    hubB.writes = []
    await removeBotGroup(localId('Cloud B'))
    await pass()
    expect(hubB.names()).toEqual(['Other'])
    expect(hubB.writes.join('\n')).not.toContain('Secret A')

    // Case 2: No other non-fromHub local group exists when deleting the last Hub group on Account B.
    await setup()
    const secret2 = hub.group('Secret A')
    hub.move(keys.a!, secret2)
    await pass()
    const secretGroup2 = useBotStore.getState().groups.find((g) => g.name === 'Secret A')!
    use('b')
    useBotStore.setState((s) => ({
      groups: [secretGroup2, { id: 'l-Work', name: 'Work' }, { id: 'l-Temp', name: 'Temp' }],
      bots: s.bots.map((b) => ({ ...b, groupId: b.id === 'c' ? 'l-Temp' : 'l-Work', groupFromHub: undefined }))
    }))
    await pass()
    expect(hubB.names()).toEqual(['Work', 'Temp'])
    hubB.remove(hubB.groups.find((g) => g.name === 'Temp')!.groupId)
    hubB.writes = []
    await removeBotGroup('l-Work')
    await pass()
    expect(hubB.names()).toEqual(['Work'])
    expect(hubB.writes.join('\n')).not.toContain('Secret A')
  })

  it('does not leak a local move or new group from account B back to account A on direct switch (P0-2)', async () => {
    await setup()
    setGroups('Work', 'Home')
    put({ c: 'Home' })
    await pass()
    setBotSettingsBaseline(SCOPE, keys.a!, { name: 'a', avatar: 'star/red' })
    const baselineVersionA = getBotSettingsBaseline(SCOPE, keys.a!)?.configVersion
    expect(getBotSettingsBaseline(SCOPE, keys.a!)?.group).toBe(hub.groups[0]!.groupId)

    use('b')
    await pass()
    expect(hubB.names()).toEqual(['Work', 'Home'])
    // Baseline name/avatar/configVersion for Account A stay intact, only group is forgotten.
    expect(getBotSettingsBaseline(SCOPE, keys.a!)).toMatchObject({ name: 'a', avatar: 'star/red', configVersion: baselineVersionA })
    expect(getBotSettingsBaseline(SCOPE, keys.a!)?.group).toBeUndefined()

    // Local moveBotToGroup on Account B then direct switch back to Account A: zero writes to Hub A.
    useBotStore.getState().moveBotToGroup('a', 'l-Home')
    await pass()
    expect(hubB.groupOf(keysB.a!)).toBe('Home')

    use('a')
    hub.writes = []
    await pass()
    expect(hub.writes).toEqual([])
    expect(hub.groupOf(keys.a!)).toBe('Work')
    expect(groupOf('a')).toBe('Work')

    // Local addBotGroup + moveBotToGroup on Account B then direct switch back to Account A: zero leak to Hub A.
    use('b')
    await pass()
    await addBotGroup('OnlyForB')
    useBotStore.getState().moveBotToGroup('a', localId('OnlyForB'))
    await pass()
    expect(hubB.names()).toContain('OnlyForB')
    expect(hubB.groupOf(keysB.a!)).toBe('OnlyForB')

    use('a')
    hub.writes = []
    await pass()
    expect(hub.writes).toEqual([])
    expect(hub.names()).toEqual(['Work', 'Home'])
    expect(hub.groupOf(keys.a!)).toBe('Work')
    expect(groupOf('a')).toBe('Work')
  })
})

describe('edits made offline before the account changes', () => {
  const routeOf = (map: Record<string, string>) => (id: string) => map[id]
  /** What the sidebar does whenever something changed. */
  const remember = () => setUnsentGroupEdits(SCOPE, findUnsentGroupEdits(SCOPE, routeOf(keys)))
  async function editOffline() {
    await setup()
    setGroups('Work', 'Home', 'Third')
    put({ b: 'Home', c: 'Third' })
    await pass()
    remember()
    expect(getBotGroupLinks(SCOPE).unsent).toBeUndefined()
    useHubConnectionStore.setState({ wsStatus: 'disconnected' })
    useBotStore.getState().moveBotToGroup('a', 'l-Home')
    await renameBotGroup('l-Third', 'Private to A')
    remember()
    hub.writes = []
  }
  const edits = { movedBots: ['a'], renamedGroups: ['l-Third'], reordered: false }

  it('are sent, not reported, when the same account reconnects', async () => {
    await editOffline()
    expect(getBotGroupLinks(SCOPE).unsent).toEqual(edits)
    useHubConnectionStore.setState({ wsStatus: 'connected' })
    await pass()
    remember()
    expect(hub.groupOf(keys.a!)).toBe('Home')
    expect(hub.names()).toContain('Private to A')
    expect(getBotGroupLinks(SCOPE)).not.toHaveProperty('unsent')
    expect(getBotGroupLinks(SCOPE)).not.toHaveProperty('lost')
  })

  it('are named after a switch, and never replayed on the old account', async () => {
    await editOffline()
    hubB.group('Theirs')
    use('b')
    useHubConnectionStore.setState({ wsStatus: 'connected' })
    await pass()
    expect(useHubConnectionStore.getState().notice?.text).toContain('移动「a」')
    expect(JSON.stringify(getBotGroupLinks(SCOPE_B))).not.toContain('lost')
    expect(hub.writes).toEqual([])

    use('a')
    await pass()
    expect(hub.writes).toEqual([])
    expect([groupOf('a'), hub.groupOf(keys.a!)]).toEqual(['Work', 'Work'])
    expect(getBotGroupLinks(SCOPE).lost).toEqual(edits)
    expect(describeGroupEdits(edits)).toBe('移动「a」、分组改名「Third」')
    dismissLostGroupEdits()
    expect(getBotGroupLinks(SCOPE)).not.toHaveProperty('lost')
  })

  it('are recorded at the switch itself, and edits made offline on the new account reach neither', async () => {
    await editOffline()
    hubB.group('Theirs')
    for (const id of ['a', 'b', 'c']) hubB.move(keysB[id]!, hubB.groups[0]!.groupId)
    use('b')
    // B is still offline and was never synced.
    expect(getBotGroupLinks(SCOPE).lost).toEqual(edits)
    useBotStore.getState().moveBotToGroup('b', 'l-Third')
    await renameBotGroup('l-Work', 'Made on B')
    use('a')
    useHubConnectionStore.setState({ wsStatus: 'connected' })
    await pass()
    expect(hub.writes).toEqual([])
    expect([groupOf('a'), groupOf('b')]).toEqual(['Work', 'Home'])
    expect(localNames()).toEqual(['Work', 'Home', 'Third'])
    // The other order: B connects first. Its own groups apply.
    use('b')
    await pass()
    expect(hubB.groupOf(keysB.b!)).toBe('Theirs')
    expect(groupOf('b')).toBe('Theirs')
    expect(hub.writes).toEqual([])
  })

  it('leave the old account even when the new one does not sync', async () => {
    await editOffline()
    useAccountSyncSettingsStore.getState().setCrossDeviceSyncEnabled(HUB_B, 'acct-b', false)
    use('b')
    useBotStore.getState().moveBotToGroup('b', 'l-Third')
    use('a')
    useHubConnectionStore.setState({ wsStatus: 'connected' })
    await pass()
    expect(hub.writes).toEqual([])
    expect(groupOf('b')).toBe('Home')
  })

  it('are still listed after signing out and in again', async () => {
    await editOffline()
    const { scopedData } = useHubConnectionStore.getState()
    signOut()
    useHubConnectionStore.setState({ activeAccountId: ACCOUNT, wsStatus: 'connected', scopedData })
    await pass()
    expect(hub.writes).toEqual([])
    expect(groupOf('a')).toBe('Work')
    expect(getBotGroupLinks(SCOPE).lost).toEqual(edits)
  })

  it('a new order counts, but Bots moved by a pending deletion do not', async () => {
    await setup()
    setGroups('Work', 'Home', 'Third')
    put({ b: 'Home', c: 'Third' })
    await pass()
    useHubConnectionStore.setState({ wsStatus: 'disconnected' })
    await removeBotGroup('l-Home')
    const find = () => findUnsentGroupEdits(SCOPE, routeOf(keys))
    expect(find()).toEqual({ movedBots: [], renamedGroups: [], reordered: false })
    await reorderBotGroup('l-Third', 'l-Work')
    expect(find()).toEqual({ movedBots: [], renamedGroups: [], reordered: true })
  })
})

describe('reconnect, auth lifecycle and stale snapshot guard (P1-1)', () => {
  it('clears botGroupsReadFor on disconnect, failed sync, reauth, revoke and logout, preventing stale reorder overwrite', async () => {
    await setup()
    setGroups('Work', 'Home', 'Third')
    put({ b: 'Home', c: 'Third' })
    await pass()
    expect(useHubConnectionStore.getState().botGroupsReadFor).toBe(SCOPE)

    // Disconnect clears botGroupsReadFor so a reconnect before syncActiveHub cannot overwrite Hub order.
    useHubConnectionStore.getState().disconnectActive()
    expect(useHubConnectionStore.getState().botGroupsReadFor).toBeNull()

    const hubId = (name: string) => hub.groups.find((g) => g.name === name)!.groupId
    hub.order([hubId('Third'), hubId('Home'), hubId('Work')])
    await reorderBotGroup('l-Home', 'l-Work')
    useHubConnectionStore.setState((s) => ({
      wsStatus: 'connected',
      profiles: s.profiles.map((p) => (p.id === 'profile' ? { ...p, connectionState: 'connected' } : p))
    }))
    hub.writes = []
    await syncBotGroups(DEVICE)
    expect(hub.writes).toEqual([])
    expect(hub.names()).toEqual(['Third', 'Home', 'Work'])

    // Once syncActiveHub completes, Mac adopts Hub's concurrent order.
    await pass()
    expect(useHubConnectionStore.getState().botGroupsReadFor).toBe(SCOPE)
    expect(localNames()).toEqual(['Third', 'Home', 'Work'])
    expect(hub.names()).toEqual(['Third', 'Home', 'Work'])

    // Whole syncActiveHub failure clears botGroupsReadFor.
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', async () => { throw new TypeError('network down') })
    await refresh()
    expect(useHubConnectionStore.getState().botGroupsReadFor).toBeNull()
    vi.stubGlobal('fetch', realFetch)

    // Reauth clears botGroupsReadFor.
    await refresh()
    expect(useHubConnectionStore.getState().botGroupsReadFor).toBe(SCOPE)
    useHubConnectionStore.getState().handleReauthRequired(HUB, ACCOUNT, 'expired')
    expect(useHubConnectionStore.getState().botGroupsReadFor).toBeNull()

    // Revoke clears botGroupsReadFor.
    await setup()
    await refresh()
    expect(useHubConnectionStore.getState().botGroupsReadFor).toBe(SCOPE)
    useHubConnectionStore.getState().handleSessionRevoked(HUB, ACCOUNT, 'device_revoked')
    expect(useHubConnectionStore.getState().botGroupsReadFor).toBeNull()

    // Logout clears botGroupsReadFor.
    await setup()
    await refresh()
    expect(useHubConnectionStore.getState().botGroupsReadFor).toBe(SCOPE)
    await useHubConnectionStore.getState().logoutCurrentUser()
    expect(useHubConnectionStore.getState().botGroupsReadFor).toBeNull()
  })
})

describe('conversations and Bots without a local copy', () => {
  it('the Mac moves a cloud Bot to the group its DM had here', async () => {
    await setup()
    setGroups('Work', 'Cloud things')
    hub.previews = [dm('dm-1', 'Cloud')]
    setLocalHubConversationGroupId(SCOPE, 'dm-1', 'l-Cloud things')
    await pass()
    expect(hub.groupOf(CLOUD)).toBe('Cloud things')
    expect(getLocalHubConversationGroupId(SCOPE, 'dm-1')).toBeNull()
  })

  it('the web uploads only groups its conversations use, and keeps group chats on this device', async () => {
    await setup({ desktop: false })
    setGroups('Workspace', 'Chats', 'Unused')
    hub.previews = [dm('dm-1', 'Cloud'), { ...dm('room-1', 'Room'), kind: 'group', primaryBotRoute: undefined }]
    setLocalHubConversationGroupId(SCOPE, 'dm-1', 'l-Chats')
    setLocalHubConversationGroupId(SCOPE, 'room-1', 'l-Chats')
    await pass()
    expect(hub.names()).toEqual(['Chats'])
    expect(hub.groupOf(CLOUD)).toBe('Chats')
    expect(getLocalHubConversationGroupId(SCOPE, 'room-1')).toBe(hub.groups[0]!.groupId)
    const count = hub.writes.length
    await pass()
    expect(hub.writes).toHaveLength(count)
  })

  it('the web edits Hub groups directly', async () => {
    await setup({ desktop: false })
    await refresh()
    await addBotGroup('First')
    expect(hub.names()).toEqual(['Work', 'First'])
    const [work, first] = hub.groups.map((g) => g.groupId)
    expect(await moveHubBotToGroup(CLOUD, first!)).toBe(true)
    await renameBotGroup(work!, 'Renamed')
    await reorderBotGroup(first!, work!)
    expect(hub.names()).toEqual(['First', 'Renamed'])
    await removeBotGroup(first!)
    expect(hub.names()).toEqual(['Renamed'])
    expect(hub.groupOf(CLOUD)).toBe('Renamed')
  })

  it('takes a group, and its removal, from a live event', async () => {
    await setup({ desktop: false })
    const group = hub.group('One')
    await refresh()
    const shown = () => useHubConnectionStore.getState().scopedData[SCOPE]!.bots.find((b) => b.routeKey === CLOUD)!.groupId
    const send = (groupId: string | null, entityVersion: number) => useHubConnectionStore.getState().applyLiveWsEventForTest(HUB, ACCOUNT, {
      conversationId: '', opaqueCursor: '', event: { type: 'bot.updated', conversationId: '', occurredAtMs: 1,
        payload: { route: hub.bot(CLOUD).route, displayName: 'Cloud', groupId, entityVersion } }
    } as never)
    send(group, 500)
    expect(shown()).toBe(group)
    send(null, 501)
    expect(shown()).toBeUndefined()
  })

  it('says so when the target group was just deleted, or the Hub is unreachable', async () => {
    await setup({ desktop: false })
    hub.group('One')
    const two = hub.group('Two')
    await refresh()
    hub.remove(two)
    await moveHubBotToGroup(CLOUD, two)
    expect(useHubConnectionStore.getState().notice?.text).toBe('分组已被删除')
    useHubConnectionStore.setState({ wsStatus: 'disconnected' })
    await addBotGroup('Offline')
    expect(useHubConnectionStore.getState().notice?.text).toContain('没有保存')
    expect(hub.names()).toEqual(['One'])
  })
})
