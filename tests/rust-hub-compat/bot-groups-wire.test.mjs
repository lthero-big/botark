/**
 * RHEA-791 1b: Bot groups between a Mac, the web, an older Mac and a real Rust Hub.
 * The clients are separate copies of the app code. Accounts, Bots and the desktop shell are synthetic.
 */
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import '../../src/renderer/src/components/chat/_stage4aTestDom'
import { loginAs } from './lib/login.mjs'

// The fake DOM replaces `Event`, but Node's own WebSocket only accepts events of the real class. Runs before
// the imports; reading `WebSocket` loads its event classes while the real one is still in place.
const NativeEvent = vi.hoisted(() => { void globalThis.WebSocket; return globalThis.Event })
globalThis.Event = NativeEvent

vi.mock('../../src/renderer/src/components/ui/GrokBotMark', async (load) => ({ ...(await load()), GrokBotMark: () => null }))

const CAPABILITY = 'bot-group-sync-v1'
const hubId = 'hub-groups-ci'
const dir = mkdtempSync(join(tmpdir(), 'groups-wire-'))
const sockets = []
let proc, endpointUrl, capabilities, mac, web, keys, hubPassword

function createIsolatedStorage() {
  const store = new Map()
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => { store.set(key, String(value)) },
    removeItem: (key) => { store.delete(key) },
    clear: () => { store.clear() },
    key: (index) => [...store.keys()][index] ?? null,
    get length() { return store.size },
  }
}

async function raw(path, auth, body, method = body ? 'POST' : 'GET', extraHeaders = {}) {
  const res = await fetch(endpointUrl + '/api/hub/v1/' + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Timestamp': String(Date.now()),
      'X-Hub-Nonce': randomBytes(16).toString('hex'),
      ...(auth ? { Authorization: 'Bearer ' + auth.accessToken } : {}),
      ...extraHeaders,
    },
    body: body && JSON.stringify(body),
  })
  const result = await res.json()
  expect(res.ok, `${method} ${path}: ${res.status} ${result.code ?? ''}`).toBe(true)
  return result
}

/** Each client gets its own isolated localStorage, and the desktop shell is only present while the Mac runs. */
async function createClient(platform, credentials) {
  vi.resetModules()
  const storage = createIsolatedStorage()
  const isMac = platform === 'mac'
  let status = { nodeId: '', exposedBotKeys: [], status: 'offline', enabled: false }
  const shell = {
    executionNode: {
      getStatus: async () => status,
      configure: async (config) => (status = { ...status, ...config, status: 'online', relayActive: true }),
    },
  }
  const run = async (work) => {
    const prevGlobalStorage = globalThis.localStorage
    const prevWindowStorage = window.localStorage
    globalThis.localStorage = storage
    window.localStorage = storage
    if (isMac) window.botark = shell
    else delete window.botark
    try {
      return await work()
    } finally {
      globalThis.localStorage = prevGlobalStorage
      window.localStorage = prevWindowStorage
      delete window.botark
    }
  }
  const root = '../../src/renderer/src/'
  const [api, sync, actions, { useBotStore }, hubStore, { useAccountSyncSettingsStore }, access, pins] = await run(() => Promise.all([
    import(root + 'services/hubClient.ts'),
    import(root + 'services/botGroupSync.ts'),
    import(root + 'services/botGroups.ts'),
    import(root + 'store/botStore.ts'),
    import(root + 'store/hubConnectionStore.ts'),
    import(root + 'services/accountSyncSettings.ts'),
    import(root + 'services/localNodeAccess.ts'),
    import(root + 'services/botPinSync.ts'),
  ]))
  const session = await loginAs(endpointUrl, { ...credentials, platform, deviceName: platform })
  const { accountId, deviceId } = session.device
  const scopeKey = hubStore.makeHubScopeKey(hubId, accountId)
  const hub = hubStore.useHubConnectionStore
  const ids = isMac ? ['a', 'b', 'c'] : []
  await run(async () => {
    useBotStore.setState({
      groups: isMac ? [{ id: 'g-work', name: 'Workspace' }, { id: 'g-home', name: 'Home' }] : [{ id: 'g-work', name: 'Workspace' }],
      bots: ids.map((id) => ({
        id, name: id, emoji: '', description: '', platformId: 'gemini-web', groupId: id === 'c' ? 'g-home' : 'g-work',
        accountIds: ['acc-' + id], activeAccountId: 'acc-' + id, memory: [], notes: '', createdAt: 1, unread: 0,
      })),
      accounts: Object.fromEntries(ids.map((id) => ['acc-' + id, { id: 'acc-' + id, platformId: 'gemini-web', displayName: id, handle: id, status: 'online' }])),
    })
    hub.setState({
      profiles: [{
        id: platform, displayName: 'Groups', endpointUrl, wsUrl: endpointUrl.replace('http', 'ws') + '/api/hub/v1/ws', hubId,
        hubVersion: '0', protocolVersion: '1', minClientVersion: null, compatibility: null, latencyMs: 1,
        serverTimeMs: Date.now(), clockOffsetMs: 0, tlsEnabled: false, connectionState: 'connected', lastError: null,
        lastProbedAtMs: Date.now(), capabilities,
        accounts: [{ ...session.device, accessToken: session.accessToken, refreshToken: session.refreshToken, scopes: ['sync:write'], pairedAtMs: Date.now() }],
      }],
      activeProfileId: platform, activeAccountId: accountId, wsStatus: 'connected',
      scopedData: { [scopeKey]: hubStore.createEmptyScopedHubData(hubId, accountId) },
    })
    useAccountSyncSettingsStore.getState().setCrossDeviceSyncEnabled(hubId, accountId, true)
  })
  const state = () => hub.getState().getActiveScopedData()
  return {
    session, useBotStore, access, api, run, storage, hub: () => hub.getState(), state,
    auth: { endpointUrl, accessToken: session.accessToken, clockOffsetMs: 0, hubId, accountId },
    act: (name, ...args) => run(async () => {
      await hub.getState().syncActiveHub()
      return actions[name](...args)
    }),
    /** What the app does on every directory change. */
    pass: () => run(async () => {
      await hub.getState().syncActiveHub()
      await sync.syncBotGroups(deviceId)
    }),
    pinPass: () => run(async () => {
      await hub.getState().syncActiveHub()
      await sync.syncBotGroups(deviceId)
      await pins.syncBotPins(deviceId)
    }),
    setPin: (id, pinned) => run(() => pins.setBotPin(id, pinned)),
    pinned: (id) => Boolean(useBotStore.getState().bots.find((b) => b.id === id).pinned),
    localNames: () => useBotStore.getState().groups.map((g) => g.name),
    localGroupOf: (id) => {
      const { bots, groups } = useBotStore.getState()
      return groups.find((g) => g.id === bots.find((b) => b.id === id).groupId)?.name
    },
  }
}

/** The groups as another client reads them. */
async function onHub() {
  await web.run(() => web.hub().syncActiveHub())
  const { botGroups, bots } = web.state()
  return {
    names: botGroups.map((g) => g.name),
    id: (name) => botGroups.find((g) => g.name === name).groupId,
    groupOf: (id) => botGroups.find((g) => g.groupId === bots.find((b) => b.routeKey === keys[id]).groupId)?.name,
  }
}

beforeAll(async () => {
  const bin = process.env.BOTARK_RUST_HUB_BIN
  if (!bin) throw new Error('BOTARK_RUST_HUB_BIN is required')
  const probe = http.createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  endpointUrl = 'http://127.0.0.1:' + port
  const env = {
    BOTARK_HUB_MASTER_KEY: randomBytes(32).toString('base64url'),
    BOTARK_HUB_ID: hubId,
    BOTARK_HUB_PUBLIC_ORIGIN: endpointUrl,
  }
  const data = ['--data-dir', join(dir, 'data')]
  execFileSync(bin, ['admin', 'bootstrap', ...data, '--hub-id', hubId, '--username', 'groups_ci', '--email', 'groups@ci.invalid'], {
    env, input: 'GroupsAdminPass!2026\n',
  })
  proc = spawn(bin, ['serve', ...data, '--host', '127.0.0.1', '--port', String(port)], { env, stdio: 'inherit' })
  await vi.waitFor(async () => expect((await fetch(endpointUrl + '/api/hub/v1/health')).ok).toBe(true), { timeout: 16000, interval: 80 })

  const first = await raw('auth/login', null, {
    username: 'groups_ci', password: 'GroupsAdminPass!2026', deviceName: 'setup', platform: 'linux',
  })
  const password = 'RotatedGroupsPass!2026'
  hubPassword = password
  await raw('auth/password/change', first, { currentPassword: 'GroupsAdminPass!2026', newPassword: password })
  const { probeHubHealth } = await import('../../src/renderer/src/services/hubClient')
  capabilities = (await probeHubHealth(endpointUrl)).capabilities
  mac = await createClient('mac', { username: 'groups_ci', password })
  web = await createClient('web', { username: 'groups_ci', password })

  // Publish through the app's own path, with only the desktop shell replaced.
  await mac.run(async () => {
    await mac.hub().syncActiveHub()
    const { bots, accounts } = mac.useBotStore.getState()
    const grants = bots.map((b) => mac.access.localGrant(b, accounts[b.activeAccountId]))
    await mac.hub().changeLocalGrant({ kind: 'publish', grants })
    const { deviceId, accountId } = mac.session.device
    const { routes } = await mac.access.localRoutes(hubId, accountId, deviceId, grants)
    keys = Object.fromEntries(routes.map((r) => [r.grant.botId, r.routeKey]))
  })
}, 60_000)

afterAll(async () => {
  for (const socket of sockets) socket.close()
  if (proc && proc.exitCode === null) {
    const exited = once(proc, 'exit')
    proc.kill('SIGTERM')
    const force = setTimeout(() => proc.kill('SIGKILL'), 3000)
    await exited
    clearTimeout(force)
  }
  rmSync(dir, { recursive: true, force: true })
})

it('the Hub declares group sync, and publishing sends no local group', async () => {
  expect(capabilities).toContain(CAPABILITY)
  expect((await onHub()).names).toEqual([])
  expect(web.state().bots.map((b) => b.groupId ?? null)).toEqual([null, null, null])
})

it('the Mac uploads its groups once', async () => {
  await mac.pass()
  await mac.pass()
  const hub = await onHub()
  expect(hub.names).toEqual(['Workspace', 'Home'])
  expect(['a', 'b', 'c'].map(hub.groupOf)).toEqual(['Workspace', 'Workspace', 'Home'])
  // Verify mac and web localStorage remain isolated.
  expect(mac.storage.getItem('botark.hub.botGroupLinks.v1')).toBeTruthy()
  expect(web.storage.getItem('botark.hub.botGroupLinks.v1')).toBeNull()
})

it('repeating a creation returns the same group', async () => {
  const input = { name: 'Once', creationKey: 'wire-creation-key-1' }
  const { group } = await web.api.createHubBotGroup(web.auth, input)
  expect((await web.api.createHubBotGroup(web.auth, input)).group.groupId).toBe(group.groupId)
  // Lets a device that never got the answer find its group again.
  const { groups } = await web.api.fetchHubBotGroups(web.auth)
  expect(groups.find((g) => g.creationKey === input.creationKey)?.groupId).toBe(group.groupId)
  await web.api.deleteHubBotGroup(web.auth, group.groupId)
  await expect(web.api.createHubBotGroup(web.auth, input)).rejects.toMatchObject({ status: 410, code: 'BOT_GROUP_DELETED' })
})

it('moves, renames and order travel both ways', async () => {
  let hub = await onHub()
  await web.act('moveHubBotToGroup', keys.a, hub.id('Home'))
  await web.act('renameBotGroup', hub.id('Home'), 'From web')
  await web.act('reorderBotGroup', hub.id('Home'), hub.id('Workspace'))
  await mac.pass()
  expect(mac.localNames()).toEqual(['From web', 'Workspace'])
  expect(mac.localGroupOf('a')).toBe('From web')

  mac.useBotStore.getState().moveBotToGroup('b', 'g-home')
  await mac.act('renameBotGroup', 'g-work', 'From Mac')
  await mac.act('reorderBotGroup', 'g-work', 'g-home')
  await mac.pass()
  hub = await onHub()
  expect(hub.names).toEqual(['From Mac', 'From web'])
  expect(hub.groupOf('b')).toBe('From web')
})

it('an older Mac pushing its local group changes nothing, echoes back to stop looping, and keeps configSeq stable', async () => {
  const oldMac = await raw('auth/login', null, {
    username: 'groups_ci', password: hubPassword, deviceName: 'old-mac', platform: 'mac',
  })
  const before = await onHub()
  const seqBefore = (await raw('config/events?afterConfigSeq=0', web.session)).latestConfigSeq
  await raw('directory/bots/' + encodeURIComponent(keys.a), oldMac, { groupId: 'g-work' }, 'PATCH')
  const after = await onHub()
  expect(after.groupOf('a')).toBe(before.groupOf('a'))
  const seqAfter = (await raw('config/events?afterConfigSeq=0', web.session)).latestConfigSeq
  expect(seqAfter).toBe(seqBefore)
  // The legacy device reads back its own reported local group so it stops resending in a loop.
  const oldDirectory = await raw('directory/bots', oldMac)
  expect(oldDirectory.bots.find((b) => b.routeKey === keys.a)?.groupId).toBe('g-work')
})

it('live WebSocket config.changed (bot_group) and bot.updated refresh the client in real time', async () => {
  await onHub()
  const { ticket } = await web.api.issueHubWsTicket(web.auth)
  const events = []
  let ready = false
  const socket = web.api.connectHubWebSocket({
    ticket,
    wsUrl: endpointUrl.replace('http', 'ws') + '/api/hub/v1/ws',
    onReady: () => { ready = true },
    onEvent: (frame) => {
      events.push(frame.event)
      void web.run(() => web.hub().applyLiveWsEventForTest(hubId, web.session.device.accountId, frame))
    },
  })
  sockets.push(socket)
  try {
    await vi.waitFor(() => expect(ready).toBe(true), { timeout: 5000 })

    // Create a group from Mac and verify Web receives config.changed (bot_group) and refreshes botGroups via WS.
    const { group: liveGroup } = await mac.api.createHubBotGroup(mac.auth, { name: 'LiveWS' })
    await web.run(() =>
      vi.waitFor(() => {
        expect(events.some((e) => e.type === 'config.changed' && e.payload?.domain === 'bot_group')).toBe(true)
        expect(web.state().botGroups?.some((g) => g.groupId === liveGroup.groupId && g.name === 'LiveWS')).toBe(true)
      }, { timeout: 5000 })
    )

    // Move Bot a into LiveWS and verify Web receives bot.updated over WS and updates its directory state live.
    await mac.api.patchLocalBot(mac.auth, keys.a, { groupId: liveGroup.groupId })
    await web.run(() =>
      vi.waitFor(() => {
        expect(events.some((e) => e.type === 'bot.updated' && e.payload?.groupId === liveGroup.groupId)).toBe(true)
        expect(web.state().bots.find((b) => b.routeKey === keys.a)?.groupId).toBe(liveGroup.groupId)
      }, { timeout: 5000 })
    )

    // Clean up LiveWS so subsequent tests see the expected two groups.
    await mac.api.deleteHubBotGroup(mac.auth, liveGroup.groupId)
    await web.run(() =>
      vi.waitFor(() => {
        expect(web.state().botGroups?.some((g) => g.groupId === liveGroup.groupId)).toBe(false)
      }, { timeout: 5000 })
    )
  } finally {
    socket.close()
  }
})

it('deleting on the web moves the Bots on both sides', async () => {
  await web.act('addBotGroup', 'Temporary')
  let hub = await onHub()
  expect(hub.names).toEqual(['From Mac', 'From web', 'Temporary'])
  await web.act('moveHubBotToGroup', keys.a, hub.id('Temporary'))
  await mac.pass()
  expect(mac.localGroupOf('a')).toBe('Temporary')

  await web.act('removeBotGroup', hub.id('Temporary'))
  hub = await onHub()
  expect(hub.names).toEqual(['From Mac', 'From web'])
  expect(hub.groupOf('a')).toBe('From Mac')
  await mac.pass()
  expect(mac.localNames()).toEqual(['From Mac', 'From web'])
  expect(mac.localGroupOf('a')).toBe('From Mac')
})

it('deleting on the Mac reaches the Hub, and the last group is kept', async () => {
  await mac.act('removeBotGroup', 'g-home')
  await mac.pass()
  const hub = await onHub()
  expect(hub.names).toEqual(['From Mac'])
  expect(['a', 'b', 'c'].map(hub.groupOf)).toEqual(['From Mac', 'From Mac', 'From Mac'])
  await expect(web.api.deleteHubBotGroup(web.auth, hub.id('From Mac'))).rejects.toMatchObject({ status: 409, code: 'LAST_BOT_GROUP' })
  await mac.pass()
  expect(mac.localNames()).toEqual(['From Mac'])
})

it('a pin follows the Bot between the Mac and the web, on one chat that keeps the name of the Bot', async () => {
  const chats = async () => {
    await web.run(() => web.hub().syncActiveHub())
    return web.state().previews.filter((p) => p.kind === 'dm' && p.primaryBotRoute?.botId === keys.a.split('::')[3])
  }
  // A pin from before the update does not create a chat.
  await mac.run(() => mac.useBotStore.getState().setBotPinned('a', true, false))
  await mac.pinPass()
  expect(await chats()).toEqual([])
  expect(mac.pinned('a')).toBe(true)

  await mac.setPin('a', true)
  let [chat, ...others] = await chats()
  expect(others).toEqual([])
  expect(chat).toMatchObject({ pinned: true })
  expect(chat.titleCustomized ?? false).toBe(false)

  await web.run(() => web.hub().pinHubConversation(chat.conversationId, false))
  await mac.pinPass()
  expect(mac.pinned('a')).toBe(false)

  await web.run(() => web.hub().pinHubConversation(chat.conversationId, true))
  await mac.pinPass()
  expect(mac.pinned('a')).toBe(true)
  await mac.setPin('a', false)
  ;[chat, ...others] = await chats()
  expect([chat.pinned, others]).toEqual([false, []])
})
