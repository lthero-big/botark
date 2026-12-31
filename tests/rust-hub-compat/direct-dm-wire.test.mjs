import { spawn, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { once } from 'node:events'
import { expect, it, vi } from 'vitest'
import * as web from '../../src/renderer/src/services/hubClient'
import { useHubConnectionStore, makeHubScopeKey } from '../../src/renderer/src/store/hubConnectionStore'
import { LocalExecutionNodeManager, LocalRelayWorker } from '../../src/main/desktopServer/localExecutionNode'
import { DesktopServerProfileStore } from '../../src/main/desktopServer/serverProfileStore'
import { DesktopHubTransportError, postCollabJob } from '../../src/main/desktopServer/hubTransport'
import { RelaySessionStore } from '../../src/main/desktopServer/relaySessionStore'
import { RelayMainSessionGrantStore } from '../../src/main/desktopServer/relayMainSessionGrantStore'
import { GrokMainSessionCoordinator } from '../../src/main/grok/grokMainSessionCoordinator'
import { grokRelay } from '../../src/main/desktopServer/grokRelay'
import { museRelay } from '../../src/main/desktopServer/museRelay'
import { geminiRelay } from '../../src/main/desktopServer/geminiRelay'
import { loginAs } from './lib/login.mjs'

// Only the upstream providers and OS shell are synthetic. Never open a browser profile.
vi.mock('electron', () => ({ app: { getLocale: () => 'en' } }))
vi.mock('../../src/main/grok/grokRpc', () => ({}))
vi.mock('../../src/main/muse/museIpc', () => ({}))
vi.mock('../../src/main/muse-native', () => ({
  unwrapMuseResult: (x) => x,
  MuseGatewayError: class extends Error {},
  streamChat: async (_, __, input, update, { signal }) => {
    submit(input.sessionId, input.text)
    input.onAck()
    update({ text: preview, done: false })
    return answer(input.sessionId, signal)
  },
}))
vi.mock('../../src/main/gemini-web/geminiWebClient', () => ({
  probeGeminiWebSession: async () => ({ signedIn: true }),
  sendAndStreamGeminiWebMessage: async (p) => {
    const sessionId = p.sessionId ?? 'iso-gemini-web'
    submit(sessionId, p.text)
    p.onEvent({ type: 'accepted', sessionId })
    p.onEvent({ type: 'stream', sessionId, text: preview, done: false })
    const { text } = await answer(sessionId, p.isolated.signal)
    p.onEvent({ type: 'stream', sessionId, text, done: true })
  },
}))

const hubId = 'hub-wire-ci'
const nodeId = 'mac-wire-ci'
const providers = ['grok', 'meta-muse', 'gemini-web']
const interruptions = []
const sends = []
const grokMainSends = []
const grokStartFreshCalls = []
const histories = new Map([['desktop-primary', ['private history sentinel']]])
function submit(session = 'desktop-primary', text) {
  const history = histories.get(session) ?? []
  history.push(text)
  histories.set(session, history)
}
let preview, reply, hold
async function answer(session, signal) {
  sends.push(session)
  if (hold) {
    signal.throwIfAborted()
    await once(signal, 'abort')
    signal.throwIfAborted()
  }
  return { text: reply, messages: [{ text: reply }] }
}

function adapters(store, grantStore, coordinator) {
  const request = async (action) => {
    if (action === 'session.start') return { session_id: 'iso-meta-muse' }
    if (action === 'StartFreshGrokBotConversation') {
      grokStartFreshCalls.push(action)
      return { sessionId: 'iso-grok' }
    }
    interruptions.push(action)
    return { interrupted: true }
  }
  return new Map([
    [
      'grok',
      grokRelay(store, grantStore, {
        coordinator,
        getClient: async (accountId) => ({
          unary: request,
          sendUserMessage: async ({ agentId, sessionId, messageId, text }) => {
            grokMainSends.push({
              provider: 'grok',
              account: accountId,
              agentId,
              sessionId: sessionId ?? '',
              messageId,
              text,
            })
            return { ok: true, accepted: true, entryId: 'echo_' + messageId }
          },
          getSendStatus: async () => ({ status: 'STATUS_ACCEPTED' }),
          listTranscriptEntries: async () => ({ currentUpdatedSeq: '0', entries: [] }),
        }),
        watchReply: async (_, p) => {
          p.onEntryObserved?.({
            entryId: 'assist_0_' + grokMainSends.length,
            role: 'assistant',
            requestId: p.requestId,
          })
          p.onDelta({ text: preview, done: false })
          return { text: reply, messages: [{ text: reply }] }
        },
      }),
    ],
    [
      'meta-muse',
      museRelay(store, store, {
        getReadyClient: () => ({
          nodeId,
          gateway: { phase: 'ready', isReady: () => true, request },
          chat: { ensure: async () => {} },
        }),
      }),
    ],
    ['gemini-web', geminiRelay(store, store)],
  ])
}

const wait = (check) => vi.waitFor(check, { timeout: 16000, interval: 80 })
async function reserveLoopbackPort() {
  const srv = http.createServer()
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
  const port = srv.address().port
  await new Promise((resolve) => srv.close(() => resolve()))
  return port
}

function trackedWorker(executors) {
  const leases = [],
    beats = [],
    finals = [],
    failures = [],
    abortedClaims = []
  const worker = new LocalRelayWorker(executors, async (params, action, body, id, signal) => {
    try {
      const res = await postCollabJob(params, action, body, id, signal)
      if (action === 'claim') leases.push(...res.leases)
      if (action === 'heartbeat') beats.push({ id, body, res })
      if (action === 'complete') finals.push({ id, body, res })
      return res
    } catch (e) {
      if (action === 'claim' && signal?.aborted && e instanceof DesktopHubTransportError && e.code === 'aborted') {
        abortedClaims.push(signal)
      } else {
        failures.push([action, e.message])
      }
      throw e
    }
  })
  return { worker, leases, beats, finals, failures, abortedClaims }
}

it.each(['stop', 'device switch', 'HTTP 503'])('in-flight claim on %s', async (transition) => {
  const server = http.createServer()
  const { worker, abortedClaims, failures } = trackedWorker(new Map([['grok', {}]]))
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const params = {
      endpointUrl: 'http://127.0.0.1:' + server.address().port,
      kind: 'standalone_hub',
      allowIsolatedLoopback: true,
      accessToken: 'synthetic',
      nodeId,
      exposedBotKeys: ['synthetic-route'],
    }
    const incoming = once(server, 'request')
    worker.start(params, hubId, 'synthetic-account', 'device-a')
    const [req, res] = await incoming
    expect(req.url).toBe('/api/hub/v1/nodes/' + nodeId + '/collab-jobs/claim')
    req.resume()
    if (transition === 'HTTP 503') {
      res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"ok":false}')
      await vi.waitFor(() => expect(failures).toEqual([['claim', 'Relay request rejected']]))
      expect(abortedClaims).toEqual([])
      return
    }

    // Leave the response pending so only the client can end the long poll.
    if (transition === 'stop') worker.stop()
    else worker.start(params, hubId, 'synthetic-account', 'device-b')

    await vi.waitFor(() => {
      expect(abortedClaims).toHaveLength(1)
      expect(res.destroyed).toBe(true)
    })
    expect(worker.isRunning()).toBe(transition === 'device switch')
    expect(failures).toEqual([])
  } finally {
    worker.stop()
    server.close()
    server.closeAllConnections()
  }
}, 5000)

it('RHEA-774 Rust Hub ↔ Electron worker ↔ web HTTP/WS', async () => {
  const bin = process.env.BOTARK_RUST_HUB_BIN
  if (!bin) throw new Error('BOTARK_RUST_HUB_BIN is required')
  const dir = mkdtempSync(join(tmpdir(), 'direct-wire-'))
  const port = await reserveLoopbackPort()
  const endpointUrl = 'http://127.0.0.1:' + port
  const api = endpointUrl + '/api/hub/v1/'
  const env = {
    BOTARK_HUB_MASTER_KEY: randomBytes(32).toString('base64url'),
    BOTARK_HUB_ID: hubId,
    BOTARK_HUB_PUBLIC_ORIGIN: endpointUrl,
  }
  const data = ['--data-dir', join(dir, 'data')]
  const sockets = []
  let proc, manager
  async function raw(path, auth, body, status = 200) {
    const res = await fetch(api + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Timestamp': String(Date.now()),
        'X-Hub-Nonce': randomBytes(16).toString('hex'),
        ...(auth ? { Authorization: 'Bearer ' + auth.accessToken } : {}),
      },
      body: JSON.stringify(body),
    })
    const result = await res.json()
    expect(res.status, path + ' ' + (result.code ?? '')).toBe(status)
    return result
  }
  try {
    execFileSync(
      bin,
      [
        'admin',
        'bootstrap',
        ...data,
        '--hub-id',
        hubId,
        '--username',
        'admin_ci',
        '--email',
        'admin@ci.invalid',
      ],
      { env, input: 'WireAdminPass!2026\n' },
    )
    proc = spawn(bin, ['serve', ...data, '--host', '127.0.0.1', '--port', String(port)], {
      env,
      stdio: 'inherit',
    })
    await wait(async () => expect((await fetch(api + 'health')).ok).toBe(true))
    const admin = await raw('auth/login', null, {
      username: 'admin_ci',
      password: 'WireAdminPass!2026',
      deviceName: 'admin',
      platform: 'linux',
    })
    const password = 'RotatedWirePass!2026'
    await raw('auth/password/change', admin, { currentPassword: 'WireAdminPass!2026', newPassword: password })
    const { inviteToken } = await raw('admin/invites', admin, { maxUses: 1 }, 201)
    await raw(
      'auth/register',
      null,
      { inviteToken, username: 'peer_ci', email: 'peer@ci.invalid', password },
      201,
    )
    async function login(platform, username = 'admin_ci') {
      const session = await loginAs(endpointUrl, {
        username,
        password,
        platform,
        deviceName: username + platform,
      })
      return { ...session, endpointUrl, hubId, clockOffsetMs: 0, accountId: session.device.accountId }
    }
    const mac = await login('mac'),
      owner = await login('web'),
      peer = await login('web', 'peer_ci')
    const { accountId } = owner
    expect(mac.accountId).toBe(accountId)
    expect(peer.accountId).not.toBe(accountId)
    expect(peer.device.tenantId).toBe(owner.device.tenantId)
    expect(mac.device.deviceId).not.toBe(owner.device.deviceId)
    const store = new DesktopServerProfileStore({
      userDataDir: join(dir, 'desktop'),
      safeStorage: {
        isEncryptionAvailable: () => true,
        isAsyncEncryptionAvailable: async () => true,
        getSelectedStorageBackend: () => 'gnome_libsecret',
        encryptStringAsync: async (p) => Buffer.from('ci:' + p, 'utf8'),
        decryptStringAsync: async (b) => ({ result: b.toString('utf8').slice(3), shouldReEncrypt: false }),
      },
    })
    await store.upsertProfile({ hubId, displayName: 'Wire', endpointUrl, allowIsolatedLoopback: true })
    await store.saveSessionCredential({
      ...mac.device,
      hubId,
      accountId,
      accessToken: mac.accessToken,
      refreshToken: mac.refreshToken,
    })
    const bots = [...providers, 'dot'].map((providerId) => ({
      providerId,
      botId: 'local-' + providerId,
      displayName: providerId,
      locality: 'desktop_local_node',
      executionNodeId: nodeId,
      visibilityScope: 'owner_only',
      connectorState: 'ready',
      ...(providerId === 'grok' || providerId === 'meta-muse' ? { acceptsDelegation: false } : {}),
    }))
    const keys = bots.map((b) => [hubId, b.providerId, accountId, b.botId].join('::'))
    const sessions = new RelaySessionStore({ userDataDir: dir })
    const grantStore = new RelayMainSessionGrantStore({ userDataDir: dir })
    const grokCoordinator = new GrokMainSessionCoordinator({ userDataDir: dir })
    sessions.setBindings(
      keys
        .slice(0, 3)
        .map((routeKey) => ({ routeKey, localAccountId: 'local-synth', selectedAgentId: 'agent_synth_42' })),
    )
    const { worker, leases, beats, finals, failures } = trackedWorker(
      adapters(sessions, grantStore, grokCoordinator),
    )
    manager = new LocalExecutionNodeManager({ store, relay: worker, platform: 'mac', nodeId })
    const config = {
      hubId,
      accountId,
      nodeId,
      catalogBotKeys: keys,
      directDmBotKeys: keys.slice(0, 3),
      mainSessionDirectDmBotKeys: [],
      exposedBotKeys: [keys[2]],
    }
    const online = async () => {
      const state = await manager.configure(config)
      expect(state.status, state.lastErrorCode).toBe('online')
      expect(worker.isRunning()).toBe(true)
    }
    const registered = await web.registerLocalBots(mac, bots)
    expect(registered.bots).toHaveLength(4)
    const node = (
      await manager.configure({
        ...config,
        directDmBotKeys: keys,
        exposedBotKeys: [keys[0], keys[2], keys[3]],
      })
    ).lastReportedNode
    expect(node.catalogBotKeys.toSorted()).toEqual(keys.toSorted())
    expect(node.directDmBotKeys.toSorted()).toEqual(keys.slice(0, 3).sort())
    // Server strips BOTH `keys[0]` (grok with acceptsDelegation=false) AND `keys[3]` (dot Calpico)
    // from `exposedBotKeys`, leaving ONLY `keys[2]` (gemini-web), while directDmBotKeys stays orthogonal!
    expect(node.exposedBotKeys).toEqual([keys[2]])
    await online()
    const {
      group: { groupId },
    } = await web.createHubBotGroup(owner, { name: 'First' })
    const second = await web.createHubBotGroup(owner, { name: 'Second' })
    await web.updateHubBotGroup(owner, groupId, { name: 'Renamed' })
    await web.reorderHubBotGroups(owner, [
      { groupId, sortOrder: 1 },
      { groupId: second.group.groupId, sortOrder: 0 },
    ])
    expect((await web.fetchHubBotGroups(mac)).groups.map((g) => g.name)).toEqual(['Second', 'Renamed'])
    const patch = { displayName: 'Alias', avatar: { kind: 'emoji', value: '⚡' }, groupId }
    const updated = await web.patchLocalBot(mac, keys[0], patch)
    await web.patchLocalBot(mac, keys[0], {
      displayName: 'New',
      expectedConfigVersion: updated.bot.configVersion,
    })
    await expect(
      web.patchLocalBot(mac, keys[0], { ...patch, expectedConfigVersion: updated.bot.configVersion }),
    ).rejects.toMatchObject({ status: 409, code: 'CONFIG_VERSION_CONFLICT' })
    await expect(web.tombstoneLocalBot(mac, keys[0], 'wrong-node')).rejects.toMatchObject({
      status: 403,
      code: 'EXECUTION_NODE_MISMATCH',
    })
    const directory = await web.fetchDirectoryBots(owner)
    expect(directory.find((b) => b.routeKey === keys[0])).toMatchObject({ ...patch, displayName: 'New' })
    await web.deleteHubBotGroup(owner, second.group.groupId)
    expect((await web.fetchHubBotGroups(mac)).groups.map((g) => g.name)).toEqual(['Renamed'])
    expect(directory.find((b) => b.routeKey === keys[3])).toMatchObject({
      directDmCapability: 'catalog_only_manual_bridge',
    })
    console.log('1 directory, groups and ACL passed')

    async function listen(auth) {
      const { ticket } = await web.issueHubWsTicket(auth)
      const events = [],
        subscribed = []
      let ready = false,
        synchronized = false
      const socket = web.connectHubWebSocket({
        ticket,
        wsUrl: endpointUrl.replace('http', 'ws') + '/api/hub/v1/ws',
        onReady: () => {
          ready = true
        },
        onConfigSynced: () => {
          synchronized = true
        },
        onSubscribed: (frame) => subscribed.push(frame.conversationId),
        onEvent: (frame) => {
          events.push(frame.event)
          if (auth === owner && (
            frame.event.type === 'group_relay.job_updated' ||
            frame.event.type === 'conversation.created' ||
            frame.event.type === 'message.created'
          )) {
            useHubConnectionStore.getState().applyLiveWsEventForTest(hubId, accountId, frame)
          }
        },
      })
      sockets.push(socket)
      await wait(() => expect(ready).toBe(true))
      return {
        events,
        async barrier() {
          socket.syncConfig(0)
          await wait(() => expect(synchronized).toBe(true))
        },
        async subscribe(id) {
          socket.subscribe(id)
          await wait(() => expect(subscribed).toContain(id))
        },
      }
    }
    const live = await listen(owner),
      macLive = await listen(mac),
      other = await listen(peer)
    const ids = []
    const open = (auth, i) => web.openOrCreateDirectDm(auth, { targetRouteKey: keys[i] })
    const send = (i, text, extra = {}, auth = owner) => web.postHubMessage(auth, ids[i], { text, ...extra })
    const jobs = async (i) => (await raw('conversations/' + ids[i] + '/relay-jobs', owner)).jobs
    const path = (lease, action) => 'nodes/' + nodeId + '/collab-jobs/' + lease.leaseId + '/' + action
    const late = { outcome: 'completed', replyText: 'late', providerSessionId: 'late-session' }
    async function claimed(posted) {
      worker.wakeNow()
      const id = posted.relayJobs[0].jobId
      await wait(() =>
        expect(
          leases.some((l) => l.jobId === id),
          JSON.stringify(failures),
        ).toBe(true),
      )
      return leases.find((l) => l.jobId === id)
    }
    async function completed(lease, outcome) {
      await wait(() =>
        expect(finals.find((f) => f.id === lease.leaseId)?.body.outcome, JSON.stringify(failures)).toBe(
          outcome,
        ),
      )
      return finals.find((f) => f.id === lease.leaseId)
    }
    const realFetch = globalThis.fetch
    const statuses = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => {
      const response = await realFetch(...args)
      if (response.url.endsWith('/conversations/direct')) statuses.push(response.status)
      return response
    })
    // Scheme B (RHEA-923 / RHEA-937): Grok DM is Main-session-only (default-closed, no isolated fresh session).
    // Step 2a: Unauthorized Grok fails closed with MAIN_SESSION_NOT_AUTHORIZED, zero upstream sends, zero StartFresh.
    const grokId = (await open(mac, 0)).conversation.conversationId
    ids.push(grokId)
    await wait(() =>
      expect(
        live.events.some((e) => e.type === 'conversation.created' && e.conversationId === grokId),
      ).toBe(true),
    )
    expect((await open(owner, 0)).conversation.conversationId).toBe(grokId)
    expect(statuses.slice(-2)).toEqual([201, 200])
    const grokBlocked = await send(0, 'grok before auth', { idempotencyKey: 'wire-grok-unauth' }, owner)
    expect(grokBlocked.routingReceipts[0]).toMatchObject({
      deliveryStatus: 'capability_restricted',
      errorCode: 'MAIN_SESSION_NOT_AUTHORIZED',
    })
    expect(grokBlocked.relayJobs).toBeUndefined()
    expect(grokMainSends).toHaveLength(0)
    expect(grokStartFreshCalls).toHaveLength(0)

    // Step 2b: Desktop explicitly enables per-Bot Grok Main-session direct DM (begin -> PATCH true -> confirm),
    // advertises mainSessionDirectDmBotKeys, then executes Mac -> Web -> Mac 2-turn direct DM hitting the
    // exact same canonical DM and exact same (provider='grok', account='local-synth', agentId='agent_synth_42',
    // sessionKind='main', sessionId='') identity with bidirectional WS sync and zero duplicates.
    const beginGrant = grantStore.beginGrant({
      hubId,
      accountId,
      routeKey: keys[0],
      providerId: 'grok',
      localAccountId: 'local-synth',
      agentId: 'agent_synth_42',
      authorizedByDeviceId: mac.device.deviceId,
    })
    expect(beginGrant.ok).toBe(true)
    const grokPatchedOn = await web.patchLocalBot(mac, keys[0], { mainSessionDirectDmAuthorized: true })
    expect(grokPatchedOn.bot.mainSessionDirectDmAuthorized).toBe(true)
    const confirmGrant = grantStore.confirmGrant({
      hubId,
      accountId,
      routeKey: keys[0],
      authVersion: grokPatchedOn.bot.mainSessionAuthVersion ?? beginGrant.grant.authVersion,
    })
    expect(confirmGrant.ok).toBe(true)
    const grokOnlineNode = (
      await manager.configure({
        ...config,
        mainSessionDirectDmBotKeys: [keys[0]],
      })
    ).lastReportedNode
    expect(grokOnlineNode.mainSessionDirectDmBotKeys).toEqual([keys[0]])

    for (const round of [1, 2]) {
      preview = 'grok-main-draft-' + round
      reply = 'grok-main-answer-' + round
      const options = { idempotencyKey: 'wire-grok-main-turn-' + round }
      const auth = round === 1 ? mac : owner
      const remoteObserver = round === 1 ? live : macLive
      const posted = await send(0, 'grok main question ' + round, options, auth)
      // Idempotency dedup: repeating same key returns same messageId and sends to mock Grok once
      expect(await send(0, 'grok main question ' + round, options, auth)).toMatchObject({
        deduplicated: true,
        data: { messageId: posted.data.messageId },
      })
      await wait(() =>
        expect(
          remoteObserver.events.some(
            (e) =>
              e.type === 'message.created' &&
              e.conversationId === grokId &&
              e.payload.messageId === posted.data.messageId &&
              e.payload.text === 'grok main question ' + round,
          ),
        ).toBe(true),
      )
      const l = await claimed(posted)
      expect(l).toMatchObject({
        conversationId: grokId,
        jobPurpose: 'direct_dm',
        sessionKind: 'main',
        isolatedSessionMode: 'authorized_main_session',
        includesFullHistory: false,
        providerSessionId: null,
      })
      const result = await completed(l, 'completed')
      expect(result.body.sessionKind).toBe('main')
      expect(result.body.providerSessionId).toBeUndefined()
      expect(result.res.providerSessionIdBound).toBeFalsy()
      await wait(() =>
        expect(
          remoteObserver.events.some(
            (e) =>
              e.type === 'message.created' &&
              e.conversationId === grokId &&
              e.payload.text === reply,
          ),
        ).toBe(true),
      )
    }
    // Assert Mac & Web hit exact same (provider, account, agentId, sessionId='') identity and ZERO StartFresh
    expect(grokStartFreshCalls).toHaveLength(0)
    expect(grokMainSends).toHaveLength(2)
    expect(
      grokMainSends.map(({ provider, account, agentId, sessionId, text }) => ({
        provider,
        account,
        agentId,
        sessionId,
        text,
      })),
    ).toEqual([
      {
        provider: 'grok',
        account: 'local-synth',
        agentId: 'agent_synth_42',
        sessionId: '',
        text: 'grok main question 1',
      },
      {
        provider: 'grok',
        account: 'local-synth',
        agentId: 'agent_synth_42',
        sessionId: '',
        text: 'grok main question 2',
      },
    ])
    // Verify exact per-turn watch suppression (`P1-13` & `RHEA-940 P2-5`):
    // 1. Late revision of the ALREADY-DELIVERED assistant entryId IS suppressed within TTL;
    // 2. A brand-new follow-up bubble (different entryId, even with same requestId) is NOT suppressed;
    // 3. An unrelated official App reply is NOT suppressed.
    expect(
      grokCoordinator.shouldSuppressWatchAssistantEntry('local-synth', 'agent_synth_42', {
        entryId: 'assist_0_1',
        role: 'assistant',
        requestId: grokMainSends[0].messageId,
      }),
    ).toBe(true)
    expect(
      grokCoordinator.shouldSuppressWatchAssistantEntry('local-synth', 'agent_synth_42', {
        entryId: 'assist_followup_bubble_new',
        role: 'assistant',
        requestId: grokMainSends[0].messageId,
      }),
    ).toBe(false)
    expect(
      grokCoordinator.shouldSuppressWatchAssistantEntry('local-synth', 'agent_synth_42', {
        entryId: 'official-app-reply-visible',
        role: 'assistant',
        requestId: 'official-app-req-999',
      }),
    ).toBe(false)
    // Verify Web store received exact 5 unique messages (1 blocked user msg + 2 rounds × [user + reply]) with zero duplicates
    const grokSyncedMsgs =
      useHubConnectionStore.getState().scopedData[makeHubScopeKey(hubId, accountId)]
        ?.messagesByConversationId[grokId] ?? []
    expect(grokSyncedMsgs.map((m) => m.text)).toEqual([
      'grok before auth',
      'grok main question 1',
      'grok-main-answer-1',
      'grok main question 2',
      'grok-main-answer-2',
    ])

    // Step 2c: Web revokes Grok Main-session direct DM (PATCH false) -> Hub immediately rejects new sends
    // and local reconcile revokes local grant without resurrecting it.
    const grokPatchedOff = await web.patchLocalBot(owner, keys[0], { mainSessionDirectDmAuthorized: false })
    expect(grokPatchedOff.bot.mainSessionDirectDmAuthorized).toBe(false)
    const grokAfterRevoke = await send(0, 'grok after revoke', { idempotencyKey: 'wire-grok-revoked' }, owner)
    expect(grokAfterRevoke.routingReceipts[0]).toMatchObject({
      deliveryStatus: 'capability_restricted',
      errorCode: 'MAIN_SESSION_NOT_AUTHORIZED',
    })
    expect(grokAfterRevoke.relayJobs).toBeUndefined()
    expect(grokMainSends).toHaveLength(2)
    const reconciled = grantStore.reconcileWithHubSnapshot({
      hubId,
      accountId,
      hubBots: [grokPatchedOff.bot],
      localBindingsByRouteKey: new Map([
        [keys[0], { routeKey: keys[0], localAccountId: 'local-synth', selectedAgentId: 'agent_synth_42' }],
      ]),
    })
    expect(reconciled.revokedRouteKeys).toContain(keys[0])
    expect(
      grantStore.hasAuthorizedMainSession({
        hubId,
        accountId,
        routeKey: keys[0],
        providerId: 'grok',
        localAccountId: 'local-synth',
        agentId: 'agent_synth_42',
      }),
    ).toBe(false)
    await online()
    console.log('1b Scheme B Grok main-session direct DM (Mac <-> Web, dedup, watch suppression, Web revoke) passed')

    const isolatedProviders = [
      [1, 'meta-muse'],
      [2, 'gemini-web'],
    ]
    for (const [i, p] of isolatedProviders) {
      // Round 1 starts from Mac creating/opening the canonical DM while Web WS is ALREADY open
      // WITHOUT prior subscribe(id) or page refresh (`RHEA-788` no-refresh bidirectional sync).
      const id = (await open(mac, i)).conversation.conversationId
      ids.push(id)
      await wait(() =>
        expect(
          live.events.some((e) => e.type === 'conversation.created' && e.conversationId === id),
        ).toBe(true),
      )
      expect((await open(owner, i)).conversation.conversationId).toBe(id)
      expect(statuses.slice(-2)).toEqual([201, 200])
      for (const round of [1, 2]) {
        preview = 'draft-' + p + round
        reply = 'answer-' + p + round
        const options = { idempotencyKey: 'wire-' + p + '-turn-' + round }
        const auth = round === 1 ? mac : owner
        const remoteObserver = round === 1 ? live : macLive
        const posted = await send(i, 'question ' + round, options, auth)
        expect(await send(i, 'question ' + round, options, auth)).toMatchObject({
          deduplicated: true,
          data: { messageId: posted.data.messageId },
        })
        await wait(() =>
          expect(
            remoteObserver.events.some(
              (e) =>
                e.type === 'message.created' &&
                e.conversationId === id &&
                e.payload.messageId === posted.data.messageId &&
                e.payload.text === 'question ' + round,
            ),
          ).toBe(true),
        )
        const l = await claimed(posted)
        expect(l).toMatchObject({
          conversationId: id,
          jobPurpose: 'direct_dm',
          includesFullHistory: false,
          providerSessionId: round === 1 ? null : 'iso-' + p,
        })
        const result = await completed(l, 'completed')
        expect(result.res.providerSessionIdBound).toBe('iso-' + p)
        expect(
          sessions.hasOwnedSession({
            hubId,
            accountId,
            conversationId: id,
            routeKey: keys[i],
            providerSessionId: 'iso-' + p,
          }),
        ).toBe(true)
        expect(
          beats.find((b) => b.id === l.leaseId && b.body.phase === 'accepted_by_platform').res.acceptedAtMs,
        ).toBe(result.body.acceptedAtMs)
        expect(
          beats.find((b) => b.id === l.leaseId && b.body.progressPreview === preview).res.persisted,
        ).toBe(false)
        await wait(() =>
          expect(
            remoteObserver.events.some(
              (e) =>
                e.type === 'group_relay.job_updated' &&
                e.conversationId === id &&
                e.payload.transient &&
                e.payload.progressPreview === preview,
            ),
          ).toBe(true),
        )
        await wait(() =>
          expect(
            remoteObserver.events.some(
              (e) =>
                e.type === 'message.created' &&
                e.conversationId === id &&
                e.payload.text === reply,
            ),
          ).toBe(true),
        )
        expect(JSON.stringify(await web.pullConversationEvents(owner, id))).not.toContain(preview)
        expect(JSON.stringify(await web.fetchConversationSnapshot(owner, id))).toContain(reply)
        expect((await open(owner, i)).providerSessionId).toBe('iso-' + p)
        expect(sends.filter((s) => s === 'iso-' + p)).toHaveLength(round)
      }
      // Verify Web store accumulated exactly 4 unique messages (2 user + 2 bot) with zero duplicates
      const syncedMsgs =
        useHubConnectionStore.getState().scopedData[makeHubScopeKey(hubId, accountId)]
          ?.messagesByConversationId[id] ?? []
      expect(syncedMsgs.map((m) => m.text)).toEqual([
        'question 1',
        'answer-' + p + '1',
        'question 2',
        'answer-' + p + '2',
      ])
    }
    await other.barrier()
    expect(
      other.events.some(
        (e) =>
          e.type === 'conversation.created' ||
          e.type === 'message.created' ||
          e.type === 'group_relay.job_updated',
      ),
    ).toBe(false)
    expect(histories.get('desktop-primary')).toEqual(['private history sentinel'])
    for (const [, p] of isolatedProviders) {
      expect(histories.get('iso-' + p)).toHaveLength(2)
      expect(histories.get('iso-' + p)[1]).not.toContain('question 1')
    }
    expect(JSON.stringify(leases)).not.toContain('private history sentinel')
    console.log('2 two-device continuation, ephemeral WS and dedup passed')
    // Drop the worker after the Hub acknowledged acceptance. The recovering
    // node can report a timeout but must never send another provider request.
    async function running(i, text) {
      hold = true
      preview = 'waiting-' + text
      const l = await claimed(await send(i, text))
      await wait(() => expect(beats.some((b) => b.id === l.leaseId && b.res.acceptedAtMs)).toBe(true))
      return l
    }
    const stalled = await running(1, 'disconnect')
    worker.stop()
    const fence = beats.find((b) => b.id === stalled.leaseId && b.res.acceptedAtMs).res.acceptedAtMs
    const timeout = await raw(path(stalled, 'complete'), mac, { outcome: 'timeout' })
    expect(timeout).toMatchObject({ state: 'timeout', acceptedAtMs: fence })
    await online()
    const uiJobs = () =>
      useHubConnectionStore.getState().scopedData[makeHubScopeKey(hubId, accountId)]
        ?.directDmRelayJobsByConversationId
    await wait(() =>
      expect(uiJobs()?.[ids[1]]?.find((j) => j.jobId === stalled.jobId)?.state).toBe('timeout'),
    )
    expect(interruptions).toEqual(['chat.cancel'])
    const beforeCancel = interruptions.length
    console.log('3 accepted timeout passed')
    for (const [i, p] of isolatedProviders) {
      const l = await running(i, 'cancel ' + p)
      await web.cancelHubRelayJob(owner, ids[i], l.jobId)
      const done = await completed(l, 'cancelled')
      expect(beats.some((b) => b.id === l.leaseId && b.res.cancelRequested)).toBe(true)
      expect(done.res.cancellationOutcome).toBe(i === 2 ? 'local_wait_aborted' : 'remote_interrupted')
      expect((await raw(path(l, 'complete'), mac, late, 409)).code).toBe('RUN_ALREADY_TERMINAL')
    }
    expect(interruptions.slice(beforeCancel)).toEqual(['chat.cancel'])
    expect(sends).toHaveLength(7)
    console.log('4 cancellation passed')
    hold = false
    await manager.setOffline()
    const offline = await send(1, 'offline')
    expect(offline.routingReceipts[0]).toMatchObject({
      deliveryStatus: 'node_offline_queueable',
      errorCode: 'NODE_OFFLINE',
      queueable: true,
    })
    expect(offline.relayJobs).toBeUndefined()
    const queue = { offlineQueuePolicy: 'queue_cancellable', offlineQueueTtlMs: 900000 }
    await expect(send(1, 'too long', { ...queue, offlineQueueTtlMs: 900001 })).rejects.toMatchObject({
      status: 400,
    })
    const pending = (await send(1, 'discard', queue)).relayJobs[0]
    expect(pending.status).toBe('queued_offline')
    expect(pending.expiresAtMs).toBeLessThanOrEqual(Date.now() + 900000)
    expect((await web.cancelHubRelayJob(owner, ids[1], pending.jobId)).cancellationOutcome).toBe(
      'queued_cancelled',
    )
    const queued = await send(1, 'resume', queue)
    expect(queued.relayJobs[0].status).toBe('queued_offline')
    reply = 'resumed answer'
    await online()
    await completed(await claimed(queued), 'completed')
    expect(JSON.stringify(await web.fetchConversationSnapshot(owner, ids[1]))).toContain(reply)
    expect(leases.some((l) => l.jobId === pending.jobId)).toBe(false)
    console.log('5 offline queue passed')

    const revoked = await running(2, 'revoke')
    await web.tombstoneLocalBot(mac, keys[2], nodeId)
    expect((await jobs(2)).find((j) => j.jobId === revoked.jobId).state).toBe('revoked_cancelled')
    expect((await raw(path(revoked, 'complete'), mac, late, 403)).code).toBe('COLLAB_PERMISSION_REVOKED')
    await wait(() => expect(live.events.some((e) => e.type === 'bot.revoked')).toBe(true))
    worker.stop()
    await other.barrier()
    expect(JSON.stringify(other.events)).not.toContain(keys[2])
    console.log('6 in-flight revocation passed')
    hold = false
    await expect(open(peer, 0)).rejects.toMatchObject({ status: 403, code: 'ISOLATED_ACCOUNT_DENIED' })
    expect((await raw('directory/bots', peer)).bots).toHaveLength(0)
    ids.push((await open(owner, 3)).conversation.conversationId)
    const dot = await send(3, 'manual only')
    expect(dot.routingReceipts[0].deliveryStatus).toBe('capability_restricted')
    expect(dot.relayJobs).toBeUndefined()
    // Scheme B (RHEA-923): Grok is excluded from VERIFIED_LOCAL_AUTO_COLLAB_RELAY_PROVIDERS
    // and rejected at the earlier provider capability gate (`CAPABILITY_RESTRICTED_MANUAL_BRIDGE`);
    // meta-muse retains its per-bot `acceptsDelegation: false` gate (`DELEGATION_DENIED`).
    await expect(
      web.createHubDelegation(owner, {
        sourceConversationId: ids[0],
        targetRoute: directory.find((b) => b.routeKey === keys[0]).route,
        instruction: 'background',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'CAPABILITY_RESTRICTED_MANUAL_BRIDGE' })
    await expect(
      web.createHubDelegation(owner, {
        sourceConversationId: ids[0],
        targetRoute: directory.find((b) => b.routeKey === keys[1]).route,
        instruction: 'background',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'DELEGATION_DENIED' })
    await expect(
      web.createHubDelegation(owner, {
        sourceConversationId: ids[0],
        targetRoute: directory.find((b) => b.routeKey === keys[3]).route,
        instruction: 'dot background',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'TARGET_NO_ISOLATED_SESSION' })
    await manager.configure({
      ...config,
      exposedBotKeys: [],
      catalogBotKeys: keys.filter((k) => k !== keys[2]),
      directDmBotKeys: keys.slice(0, 2),
    })
    const probe = await running(1, 'guard')
    for (const secret of [
      '__Secure-1PSID=synthetic123',
      'persist:synthetic',
      'sk-syntheticabcdefghijkl',
      'whsec_syntheticabcdefghijkl',
      '-----BEGIN PRIVATE KEY-----',
    ]) {
      await expect(web.registerLocalBots(mac, [{ ...bots[0], displayName: secret }])).rejects.toMatchObject({
        status: 403,
        code: expect.stringMatching(/^(SECRET_REJECTED|LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN)$/),
      })
      await expect(send(0, secret)).rejects.toMatchObject({
        status: 403,
        code: 'LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN',
      })
      await expect(send(1, secret)).rejects.toMatchObject({
        status: 403,
        code: 'LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN',
      })
      expect((await raw('conversations/' + ids[1] + '/messages', owner, { text: secret }, 403)).code).toBe(
        'SECRET_REJECTED',
      )
      expect(
        (await raw('directory/bots/batch', mac, { bots: [{ ...bots[0], displayName: secret }] }, 403)).code,
      ).toMatch(/^(SECRET_REJECTED|LOCAL_CREDENTIAL_UPLOAD_FORBIDDEN)$/)
      expect(
        (await raw(path(probe, 'heartbeat'), mac, { phase: 'streaming', progressPreview: secret }, 403)).code,
      ).toBe('SECRET_REJECTED')
      expect((await raw(path(probe, 'complete'), mac, { ...late, replyText: secret }, 403)).code).toBe(
        'SECRET_REJECTED',
      )
    }
    await web.cancelHubRelayJob(owner, ids[1], probe.jobId)
    await completed(probe, 'cancelled')
    hold = false
    preview = reply = 'persist:synthetic'
    const unsafe = await claimed(await send(1, 'unsafe provider output'))
    await completed(unsafe, 'failed')
    expect(JSON.stringify([beats, finals])).not.toContain(preview)
    expect(other.events.some((e) => e.type === 'bot.revoked')).toBe(false)
    // Grok (`keys[0]`) only ever received the 2 authorized `sessionKind: 'main'` direct DM leases
    // (never `named` / `fresh_session` / unauthorized / post-revoke), and `dot` (`keys[3]`) received 0 leases.
    const grokLeases = leases.filter((l) => l.targetRouteKey === keys[0])
    expect(grokLeases).toHaveLength(2)
    expect(grokLeases.every((l) => l.sessionKind === 'main' && l.jobPurpose === 'direct_dm')).toBe(true)
    expect(leases.some((l) => l.targetRouteKey === keys[3])).toBe(false)
    expect(failures).toEqual([])
    console.log('7 isolation, delegation and credential rejection passed')
  } finally {
    vi.restoreAllMocks()
    for (const socket of sockets) socket.close()
    await manager?.stop()
    if (proc && proc.exitCode === null && !proc.signalCode) {
      const ended = once(proc, 'exit')
      proc.kill()
      await ended
    }
    rmSync(dir, { recursive: true, force: true })
  }
})
