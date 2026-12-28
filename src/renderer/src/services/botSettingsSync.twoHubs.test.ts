import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildLocalRouteMapping } from '@/lib/botRouteMapping'
import { getBotSettingsBaseline } from '@/lib/botSettingsBaseline'
import { useBotStore } from '@/store/botStore'
import { createEmptyScopedHubData, makeHubScopeKey, useHubConnectionStore } from '@/store/hubConnectionStore'
import type { HubAccountCollaborationPolicy, HubBotDirectoryItem } from '@shared/hub/types'
import { useAccountSyncSettingsStore } from './accountSyncSettings'
import { findBotSettingsConflicts } from './botSettingsSync'
import { useLocalDirectory } from './useLocalDirectory'
import { ACCOUNT, DEVICE, HUB, TENANT, createTestHub, localBot, testDoc, trackAsyncWork, type PatchBody } from './_botSettingsTestHub'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

/** One Mac signed in to two Hub accounts. Everything here is synthetic. */
interface FakeHub {
  readonly hubId: string
  readonly accountId: string
  readonly scopeKey: string
  readonly routeKey: string
  item?: HubBotDirectoryItem
  /** Every write to the name or avatar, including registrations. */
  readonly writes: (PatchBody & { registered?: true })[]
  edit(patch: Partial<HubBotDirectoryItem>): void
}

let root: Root | undefined
let settle: () => Promise<void>
let hubs: { a: FakeHub; b: FakeHub }
const mac = () => useBotStore.getState().bots[0]!
const look = () => `${mac().avatarShape}/${mac().avatarColor}`
const star = { kind: 'preset', value: 'star', color: 'red' } as const
const squircle = { kind: 'preset', value: 'squircle', color: 'blue' } as const

function Harness() {
  useLocalDirectory()
  return null
}

async function setup(input: { sameHub: boolean; onB: boolean }) {
  const base = await createTestHub({ bot: localBot({ nameLocked: true, avatarShape: 'star', avatarColor: 'red', avatarLocked: true }) })
  const { bots, accounts } = useBotStore.getState()
  const make = async (hubId: string, accountId: string, published: boolean): Promise<FakeHub> => {
    const mapping = await buildLocalRouteMapping(hubId, accountId, DEVICE, bots, accounts)
    const routeKey = mapping.localBotIdToRouteKey.get('local-a')!
    const hub: FakeHub = {
      hubId, accountId, routeKey, scopeKey: makeHubScopeKey(hubId, accountId), writes: [],
      edit(patch) { hub.item = { ...hub.item!, ...patch, configVersion: hub.item!.configVersion! + 1 } }
    }
    if (published) {
      hub.item = {
        ...base.item, routeKey, executionNodeId: mapping.nodeId, avatar: star,
        route: { ...base.item.route, hubId, accountId, botId: routeKey.split('::')[3]! }
      }
    }
    return hub
  }
  hubs = {
    a: await make(HUB, ACCOUNT, true),
    b: input.sameHub ? await make(HUB, 'acct-b', input.onB) : await make('hub-b', 'acct-b', input.onB)
  }

  vi.stubGlobal('fetch', async (rawUrl: string, init: RequestInit = {}) => {
    const url = String(rawUrl)
    const token = (init.headers as Record<string, string>).Authorization
    const hub = token === 'Bearer token-a' ? hubs.a : hubs.b
    if (init.method === 'PATCH' && url.includes('/directory/bots/')) {
      const body = JSON.parse(String(init.body)) as PatchBody
      const { expectedConfigVersion, userEdit, ...fields } = body
      if (hub.item!.configVersion! > expectedConfigVersion!) {
        return Response.json({ code: 'CONFIG_VERSION_CONFLICT', message: 'stale' }, { status: 409 })
      }
      if ('displayName' in body || 'avatar' in body) hub.writes.push(body)
      hub.edit(fields as Partial<HubBotDirectoryItem>)
      return Response.json({ ok: true, bot: hub.item, ...(userEdit ? { nameProtected: true } : {}) })
    }
    if (init.method === 'POST' && url.endsWith('/directory/bots/batch')) {
      const entry = JSON.parse(String(init.body)).bots[0]
      hub.writes.push({ registered: true, displayName: entry.displayName, ...('userEdit' in entry ? { userEdit: entry.userEdit } : {}),
        ...('avatar' in entry ? { avatar: entry.avatar } : {}) })
      hub.item = {
        ...base.item, ...entry, avatar: undefined, routeKey: hub.routeKey,
        route: { ...base.item.route, hubId: hub.hubId, accountId: hub.accountId, botId: entry.botId }
      }
      return Response.json({ bots: [hub.item], failedCount: 0 })
    }
    if (url.includes('/directory/bots')) {
      return Response.json({ bots: hub.item ? [{ bot: hub.item, availability: { isAvailable: true } }] : [] })
    }
    if (url.includes('/accounts/policy')) return Response.json({ policy: policyOf(hub) })
    return Response.json({ previews: [], conversations: [], nodes: [], contacts: [], delegations: [], runs: [], threads: [], workspaces: [], connectors: [] })
  })

  const profile = useHubConnectionStore.getState().profiles[0]!
  const login = profile.accounts[0]!
  const loginA = { ...login, accessToken: 'token-a' }
  const loginB = { ...login, accountId: 'acct-b', accessToken: 'token-b' }
  useHubConnectionStore.setState({
    profiles: input.sameHub
      ? [{ ...profile, accounts: [loginA, loginB] }]
      : [{ ...profile, accounts: [loginA] },
         { ...profile, id: 'profile-b', hubId: 'hub-b', endpointUrl: 'https://b.synth.invalid', accounts: [loginB] }],
    scopedData: Object.fromEntries([hubs.a, hubs.b].map((h) => [h.scopeKey, {
      ...createEmptyScopedHubData(h.hubId, h.accountId), policy: policyOf(h), bots: h.item ? [h.item] : []
    }]))
  })
  for (const h of [hubs.a, hubs.b]) {
    useAccountSyncSettingsStore.getState().setCrossDeviceSyncEnabled(h.hubId, h.accountId, true)
  }
}

const policyOf = (h: FakeHub) =>
  ({ hubId: h.hubId, accountId: h.accountId, tenantId: TENANT, workspaceMode: 'isolated_account' }) as HubAccountCollaborationPolicy

async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms)
    await settle()
  })
}
/** Sign in to `target`, read its directory and let several sync passes run. */
async function use(target: FakeHub) {
  await act(async () => {
    const profile = useHubConnectionStore.getState().profiles.find((p) => p.hubId === target.hubId)!
    useHubConnectionStore.setState({ activeProfileId: profile.id, activeAccountId: target.accountId })
    await useHubConnectionStore.getState().syncActiveHub()
    await settle()
  })
  for (const ms of [300, 300, 30_000, 30_000]) await advance(ms)
}
async function start(input: { sameHub: boolean; onB: boolean }) {
  await setup(input)
  settle = trackAsyncWork()
  root = createRoot(testDoc.createElement('div') as unknown as Element)
  await act(async () => { root!.render(createElement(Harness)); await settle() })
  // The Mac and A agree on the starting values, as after any normal use.
  await use(hubs.a)
}
const conflicts = (h: FakeHub) => findBotSettingsConflicts(h.scopeKey, mac(), h.item!)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] })
  useAccountSyncSettingsStore.setState({ byScope: {} })
})
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe.each([['two Hubs', false], ['two accounts on one Hub', true]])('one Mac, %s', (_label, sameHub) => {
  it('keeps each side\'s own name and avatar when switching back and forth, without writing to either', async () => {
    await start({ sameHub, onB: true })
    await use(hubs.b)
    hubs.a.edit({ displayName: 'Only on A', avatar: squircle })

    for (let round = 0; round < 3; round++) {
      await use(hubs.a)
      expect([mac().name, look()]).toEqual(['Only on A', 'squircle/blue'])
      await use(hubs.b)
      expect([mac().name, look()]).toEqual(['A', 'star/red'])
    }
    expect(hubs.a.writes).toEqual([])
    expect(hubs.b.writes).toEqual([])
    expect([hubs.a.item!.displayName, hubs.b.item!.displayName]).toEqual(['Only on A', 'A'])
  })

  it('still sends a rename and avatar chosen on the Mac to both, once each', async () => {
    await start({ sameHub, onB: true })
    await use(hubs.b)
    hubs.a.edit({ displayName: 'Only on A' })
    await use(hubs.a)
    act(() => {
      useBotStore.getState().renameBot('local-a', 'Mine')
      useBotStore.getState().setBotCharacter('local-a', { shape: 'squircle', color: 'blue' })
    })
    await use(hubs.a)
    await use(hubs.b)
    await use(hubs.a)
    const sent = [{ displayName: 'Mine', userEdit: true, avatar: squircle }]
    expect(hubs.a.writes).toMatchObject(sent)
    expect(hubs.b.writes).toMatchObject(sent)
    expect(hubs.a.writes.length + hubs.b.writes.length).toBe(2)
  })

  it('first publish to B uses the name the Mac shows, but not as a user edit', async () => {
    await start({ sameHub, onB: false })
    hubs.a.edit({ displayName: 'Only on A', avatar: squircle })
    await use(hubs.a)
    await use(hubs.b)
    // The Mac holds one name, so B starts with it. The avatar from A is not sent at all.
    expect(hubs.b.writes).toEqual([{ registered: true, displayName: 'Only on A' }])
    expect(hubs.b.item!.avatar).toBeUndefined()

    // From then on the two are independent.
    hubs.a.edit({ displayName: 'A again' })
    await use(hubs.a)
    await use(hubs.b)
    expect(mac().name).toBe('Only on A')
    expect(hubs.b.writes).toHaveLength(1)
    expect(hubs.a.writes).toEqual([])
  })
})

it('remembers after a restart that the value came from a Hub', async () => {
  await start({ sameHub: false, onB: true })
  await use(hubs.b)
  hubs.a.edit({ displayName: 'Only on A', avatar: squircle })
  // Stop right after the value is agreed, before the delayed workspace save would have run.
  await act(async () => {
    useHubConnectionStore.setState({ activeProfileId: 'profile', activeAccountId: ACCOUNT })
    await useHubConnectionStore.getState().syncActiveHub()
    await settle()
  })
  await advance(250)
  expect(getBotSettingsBaseline(hubs.a.scopeKey, hubs.a.routeKey)?.name).toBe('Only on A')
  act(() => root!.unmount())

  await useBotStore.persist.rehydrate()
  expect(mac()).toMatchObject({ name: 'Only on A', nameFromHub: true, avatarFromHub: true })

  root = createRoot(testDoc.createElement('div') as unknown as Element)
  await act(async () => { root!.render(createElement(Harness)); await settle() })
  await use(hubs.b)
  expect(hubs.b.writes).toEqual([])
  expect([mac().name, look()]).toEqual(['A', 'star/red'])
})

it('does not ask about a value the user never changed here', async () => {
  await start({ sameHub: false, onB: true })
  hubs.a.edit({ displayName: 'Only on A' })
  await use(hubs.a)
  hubs.b.edit({ displayName: 'Only on B' })
  expect(conflicts(hubs.b)).toEqual({})
})

it('confirming a received name or avatar unchanged does not make it a local edit', () => {
  useBotStore.setState({ bots: [localBot()] })
  const store = useBotStore.getState()
  store.renameBot('local-a', 'From Hub', { fromHub: true })
  store.setBotCharacter('local-a', { shape: 'star', color: 'red' }, { fromHub: true })
  store.renameBot('local-a', 'From Hub')
  store.setBotCharacter('local-a', { shape: 'star', color: 'red' })
  expect(mac()).toMatchObject({ nameFromHub: true, avatarFromHub: true })
  store.renameBot('local-a', 'Mine')
  store.setBotCharacter('local-a', { color: 'blue' })
  expect([mac().nameFromHub, mac().avatarFromHub]).toEqual([undefined, undefined])
})
