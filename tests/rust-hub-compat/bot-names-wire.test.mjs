/**
 * RHEA-791 1a: Bot names and avatars between a Mac, the web and a real Rust Hub.
 * The two clients are separate copies of the app code. Accounts, Bots and the desktop shell are synthetic.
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

vi.mock('../../src/renderer/src/components/ui/GrokBotMark', async (load) => ({ ...(await load()), GrokBotMark: () => null }))

/**
 * Turn on once the Hub protects names (PR #103). The first test fails while this disagrees with the
 * Hub under test, so the protected cases cannot stay skipped unnoticed.
 */
const HUB_PROTECTS_NAMES = false

const CAPABILITY = 'bot-user-fields-v1'
const hubId = 'hub-names-ci'
const localId = 'local-a'
const dir = mkdtempSync(join(tmpdir(), 'names-wire-'))
let proc, endpointUrl, capabilities, mac, web, routeKey, accountId

async function raw(path, auth, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(endpointUrl + '/api/hub/v1/' + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Timestamp': String(Date.now()),
      'X-Hub-Nonce': randomBytes(16).toString('hex'),
      ...(auth ? { Authorization: 'Bearer ' + auth.accessToken } : {}),
    },
    body: body && JSON.stringify(body),
  })
  const result = await res.json()
  expect(res.ok, `${method} ${path}: ${res.status} ${result.code ?? ''}`).toBe(true)
  return result
}

async function createClient(platform, credentials) {
  vi.resetModules()
  const root = '../../src/renderer/src/'
  const [api, sync, { useBotStore }, hubStore, { useAccountSyncSettingsStore }, { localGrant }] = await Promise.all([
    import(root + 'services/hubClient.ts'),
    import(root + 'services/botSettingsSync.ts'),
    import(root + 'store/botStore.ts'),
    import(root + 'store/hubConnectionStore.ts'),
    import(root + 'services/accountSyncSettings.ts'),
    import(root + 'services/localNodeAccess.ts'),
  ])
  const session = await api.loginWithHubUser(endpointUrl, 0, { ...credentials, platform, deviceName: platform })
  const { accountId, deviceId, tenantId } = session.device
  const scopeKey = hubStore.makeHubScopeKey(hubId, accountId)
  const hub = hubStore.useHubConnectionStore
  const account = { id: 'acc-a', platformId: 'gemini-web', displayName: 'Synthetic', handle: 'synthetic', status: 'online' }
  const bot = {
    id: localId, name: 'First', emoji: '', description: '', platformId: 'gemini-web', groupId: '',
    accountIds: ['acc-a'], activeAccountId: 'acc-a', memory: [], notes: '', createdAt: 1, unread: 0,
  }
  const isMac = platform === 'mac'
  useBotStore.setState({ bots: isMac ? [bot] : [], accounts: isMac ? { 'acc-a': account } : {} })
  hub.setState({
    profiles: [{
      id: platform, displayName: 'Names', endpointUrl, wsUrl: endpointUrl.replace('http', 'ws') + '/api/hub/v1/ws', hubId,
      hubVersion: '0', protocolVersion: '1', minClientVersion: null, compatibility: null, latencyMs: 1,
      serverTimeMs: Date.now(), clockOffsetMs: 0, tlsEnabled: false, connectionState: 'connected', lastError: null,
      lastProbedAtMs: Date.now(), capabilities,
      accounts: [{ ...session.device, accessToken: session.accessToken, refreshToken: session.refreshToken, scopes: ['sync:write'], pairedAtMs: Date.now() }],
    }],
    activeProfileId: platform, activeAccountId: accountId, wsStatus: 'connected',
    scopedData: { [scopeKey]: hubStore.createEmptyScopedHubData(hubId, accountId) },
  })
  useAccountSyncSettingsStore.getState().setCrossDeviceSyncEnabled(hubId, accountId, true)
  return {
    session, accountId, scopeKey, sync, useBotStore, localGrant,
    hub: () => hub.getState(),
    local: () => useBotStore.getState().bots[0],
    async directory() {
      await hub.getState().syncActiveHub()
      return hub.getState().getActiveScopedData().bots.find((b) => b.routeKey === routeKey)
    },
    /** What the Mac does on every directory change and every 30 seconds. */
    async pass() {
      await hub.getState().syncActiveHub()
      await sync.syncLocalBotSettings(deviceId)
    },
  }
}

/** Save from the web editor, which was opened on the current directory copy. */
async function webSave(change) {
  const opened = await web.directory()
  return web.sync.saveHubBotSettings({ routeKey, opened, ...change })
}

/** A desktop released before this feature: no capability header and no `userEdit`. */
const oldMac = {
  read: async () => (await raw('directory/bots/availability', mac.session)).bots.map((b) => b.bot).find((b) => b.routeKey === routeKey),
  push: (displayName) => raw('directory/bots/' + encodeURIComponent(routeKey), mac.session, { displayName }, 'PATCH'),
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
  execFileSync(bin, ['admin', 'bootstrap', ...data, '--hub-id', hubId, '--username', 'names_ci', '--email', 'names@ci.invalid'], {
    env, input: 'NamesAdminPass!2026\n',
  })
  proc = spawn(bin, ['serve', ...data, '--host', '127.0.0.1', '--port', String(port)], { env, stdio: 'inherit' })
  await vi.waitFor(async () => expect((await fetch(endpointUrl + '/api/hub/v1/health')).ok).toBe(true), { timeout: 16000, interval: 80 })

  const first = await raw('auth/login', null, {
    username: 'names_ci', password: 'NamesAdminPass!2026', deviceName: 'setup', platform: 'linux',
  })
  const password = 'RotatedNamesPass!2026'
  await raw('auth/password/change', first, { currentPassword: 'NamesAdminPass!2026', newPassword: password })
  const { probeHubHealth } = await import('../../src/renderer/src/services/hubClient')
  capabilities = (await probeHubHealth(endpointUrl)).capabilities

  mac = await createClient('mac', { username: 'names_ci', password })
  web = await createClient('web', { username: 'names_ci', password })
  accountId = mac.accountId
  expect(web.accountId).toBe(accountId)

  // Publish through the app's own path, with only the desktop shell replaced.
  let status = { nodeId: '', exposedBotKeys: [], status: 'offline', enabled: false }
  window.botark = {
    executionNode: {
      getStatus: async () => status,
      configure: async (config) => (status = { ...status, ...config, status: 'online', relayActive: true }),
    },
  }
  await mac.hub().syncActiveHub()
  const { bots, accounts } = mac.useBotStore.getState()
  await mac.hub().changeLocalGrant({ kind: 'publish', grants: bots.map((b) => mac.localGrant(b, accounts[b.activeAccountId])) })
  delete window.botark
  const own = mac.hub().getActiveScopedData().bots.filter((b) => b.route.accountId === accountId)
  expect(own.map((b) => b.displayName)).toEqual(['First'])
  routeKey = own[0].routeKey
  await mac.pass()
}, 60_000)

afterAll(async () => {
  if (proc && proc.exitCode === null) {
    const exited = once(proc, 'exit')
    proc.kill('SIGTERM')
    const force = setTimeout(() => proc.kill('SIGKILL'), 3000)
    await exited
    clearTimeout(force)
  }
  rmSync(dir, { recursive: true, force: true })
})

it('HUB_PROTECTS_NAMES matches the Hub under test', () => {
  expect(capabilities.includes(CAPABILITY), `set HUB_PROTECTS_NAMES to ${!HUB_PROTECTS_NAMES}`).toBe(HUB_PROTECTS_NAMES)
})

it('never sends the default avatar, and carries a chosen one both ways', async () => {
  expect((await web.directory()).avatar ?? null).toBeNull()
  mac.useBotStore.getState().setBotCharacter(localId, { shape: 'star', color: 'red' })
  await mac.pass()
  expect((await web.directory()).avatar).toMatchObject({ kind: 'preset', value: 'star', color: 'red' })

  expect(await webSave({ character: { shape: 'cloud', color: 'blue' } })).toMatchObject({ status: 'saved' })
  await mac.pass()
  expect(mac.local()).toMatchObject({ avatarShape: 'cloud', avatarColor: 'blue' })
  await mac.pass()
  expect((await web.directory()).avatar).toMatchObject({ value: 'cloud', color: 'blue' })
})

it.skipIf(HUB_PROTECTS_NAMES)('older Hub: the Mac still syncs its name and the web cannot rename', async () => {
  mac.useBotStore.getState().renameBot(localId, 'From Mac')
  await mac.pass()
  expect((await web.directory()).displayName).toBe('From Mac')
  expect(await webSave({ name: 'From web' })).toEqual({ status: 'error', reason: 'unsupported' })
  expect((await web.directory()).displayName).toBe('From Mac')
})

it.runIf(HUB_PROTECTS_NAMES)('a web rename reaches the Mac and is not written back', async () => {
  expect(await webSave({ name: 'From web' })).toMatchObject({ status: 'saved' })
  await mac.pass()
  expect(mac.local().name).toBe('From web')
  await mac.pass()
  expect((await web.directory()).displayName).toBe('From web')
})

it.runIf(HUB_PROTECTS_NAMES)('a Mac rename is confirmed as protected and reaches the web', async () => {
  mac.useBotStore.getState().renameBot(localId, 'From Mac')
  await mac.pass()
  expect((await web.directory()).displayName).toBe('From Mac')
  await oldMac.push('Older')
  expect((await web.directory()).displayName).toBe('From Mac')
})

it.runIf(HUB_PROTECTS_NAMES)('an older Mac cannot overwrite a web rename, and stops pushing', async () => {
  expect(await webSave({ name: 'Web wins' })).toMatchObject({ status: 'saved' })
  await oldMac.push('Stale')
  const { configVersion } = await web.directory()
  expect((await web.directory()).displayName).toBe('Web wins')
  // It reads its own name back, so it sees nothing left to push.
  expect((await oldMac.read()).displayName).toBe('Stale')
  await oldMac.push('Stale')
  expect((await web.directory()).configVersion).toBe(configVersion)
  await mac.pass()
  expect(mac.local().name).toBe('Web wins')
})

it.runIf(HUB_PROTECTS_NAMES)('renames on both sides wait for the user', async () => {
  await mac.pass()
  mac.useBotStore.getState().renameBot(localId, 'Mine')
  expect(await webSave({ name: 'Theirs' })).toMatchObject({ status: 'saved' })
  await mac.pass()
  await mac.pass()
  const hubBot = await web.directory()
  expect(hubBot.displayName).toBe('Theirs')
  expect(mac.sync.findBotSettingsConflicts(mac.scopeKey, mac.local(), hubBot)).toEqual({ name: { mine: 'Mine', hub: 'Theirs' } })

  expect(await mac.sync.resolveBotSettingsConflict({
    scopeKey: mac.scopeKey, bot: mac.local(), hubBot, field: 'name', keep: 'mine',
  })).toMatchObject({ status: 'saved' })
  expect((await web.directory()).displayName).toBe('Mine')
})
