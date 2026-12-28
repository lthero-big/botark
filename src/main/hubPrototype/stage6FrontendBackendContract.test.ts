import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HubStore } from './eventStore.ts'
import { generateMasterKeyBase64Url } from './security.ts'
import { UserAuthGatewayServer, UserAuthStore } from './userAuth.ts'
import { CloudConnectorVault } from './cloudConnectorVault.ts'
import {
  CloudConnectorGatewayServer,
  CloudConnectorRuntime
} from './cloudConnectorRuntime.ts'
import {
  createHubDelegation,
  deleteHubCloudConnector,
  fetchConnectorCatalog,
  fetchConversationSnapshot,
  fetchDirectoryBots,
  fetchHubDelegations,
  HubClientError,
  listHubCloudConnectors,
  loginWithHubUser,
  probeHubHealth,
  registerHubCloudConnector,
  testHubCloudConnector,
  type HubAuthParams
} from '../../renderer/src/services/hubClient.ts'

async function startGeminiLoopbackStub(): Promise<{
  baseUrl: string
  close: () => Promise<void>
}> {
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = Buffer.concat(chunks).toString('utf8')
    const url = req.url ?? '/'

    if (url.startsWith('/v1beta/models?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-2.5-flash',
              displayName: 'Gemini 2.5 Flash',
              supportedGenerationMethods: ['generateContent']
            }
          ]
        })
      )
      return
    }

    if (url.includes(':streamGenerateContent')) {
      const parsed = JSON.parse(body || '{}') as {
        contents?: Array<{ parts?: Array<{ text?: string }> }>
      }
      const prompt = parsed.contents?.[0]?.parts?.[0]?.text ?? ''
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: `Loopback Gemini Verified: ${prompt.slice(0, 60)}` }] },
              finishReason: 'STOP'
            }
          ]
        })}\n\n`
      )
      res.end()
      return
    }

    res.writeHead(404)
    res.end('not found')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind stub')
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      })
  }
}

describe('Stage 6 Frontend (hubClient.ts) <-> Backend (CloudConnectorGatewayServer + UserAuthGatewayServer) Contract', () => {
  let dir: string
  let masterKey: string
  let stub: Awaited<ReturnType<typeof startGeminiLoopbackStub>>
  let store: HubStore
  let userStore: UserAuthStore
  let vault: CloudConnectorVault
  let runtime: CloudConnectorRuntime
  let gateway: CloudConnectorGatewayServer
  let baseUrl: string
  let authMain: HubAuthParams
  let authPartner: HubAuthParams
  let authIsolated: HubAuthParams

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'botark-stage6-contract-'))
    masterKey = generateMasterKeyBase64Url()
    stub = await startGeminiLoopbackStub()

    store = new HubStore({
      hubId: 'hub-stage6-contract',
      dirPath: dir,
      encryptionKeyBase64Url: masterKey
    })
    userStore = new UserAuthStore({
      dirPath: dir,
      encryptionKeyBase64Url: masterKey
    })
    vault = new CloudConnectorVault({
      hubId: 'hub-stage6-contract',
      dirPath: dir,
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: true
    })
    runtime = new CloudConnectorRuntime({
      store,
      vault,
      desktopNodeTtlMs: 30_000
    })

    const userAuthGateway = new UserAuthGatewayServer({
      store,
      userStore,
      bootstrapToken: 'bootstrap-stage6-contract-123456',
      host: '127.0.0.1',
      port: 0,
      requireReplayHeaders: true,
      deploymentMode: '152_isolated_single_user_test_lab',
      hubOptions: {
        hubId: 'hub-stage6-contract',
        requireReplayHeaders: true
      }
    })
    gateway = new CloudConnectorGatewayServer({
      store,
      runtime,
      upstreamHub: userAuthGateway,
      host: '127.0.0.1',
      port: 0,
      requireReplayHeaders: true
    })
    const started = await gateway.start()
    baseUrl = started.baseUrl

    userStore.ensureUser({
      userId: 'usr_main',
      username: 'lab_main',
      password: 'SynthPass!Main1234',
      displayName: 'Lab Main',
      tenantId: 'default',
      accountId: 'acct_main',
      role: 'admin'
    })
    userStore.ensureUser({
      userId: 'usr_partner',
      username: 'lab_partner',
      password: 'SynthPass!Partner1234',
      displayName: 'Lab Partner',
      tenantId: 'default',
      accountId: 'acct_partner',
      role: 'user'
    })
    userStore.ensureUser({
      userId: 'usr_isolated',
      username: 'lab_isolated',
      password: 'SynthPass!Iso1234',
      displayName: 'Lab Isolated',
      tenantId: 'default',
      accountId: 'acct_isolated',
      role: 'user'
    })

    const health = await probeHubHealth(baseUrl)
    expect(health.hubId).toBe('hub-stage6-contract')
    expect(health.userAuthEnabled).toBe(true)

    const loginMain = await loginWithHubUser(baseUrl, health.clockOffsetMs, {
      username: 'lab_main',
      password: 'SynthPass!Main1234',
      deviceName: 'Stage6 Contract Test Main'
    })
    const loginPartner = await loginWithHubUser(baseUrl, health.clockOffsetMs, {
      username: 'lab_partner',
      password: 'SynthPass!Partner1234',
      deviceName: 'Stage6 Contract Test Partner'
    })
    const loginIsolated = await loginWithHubUser(baseUrl, health.clockOffsetMs, {
      username: 'lab_isolated',
      password: 'SynthPass!Iso1234',
      deviceName: 'Stage6 Contract Test Isolated'
    })

    authMain = { endpointUrl: baseUrl, accessToken: loginMain.accessToken, clockOffsetMs: health.clockOffsetMs }
    authPartner = {
      endpointUrl: baseUrl,
      accessToken: loginPartner.accessToken,
      clockOffsetMs: health.clockOffsetMs
    }
    authIsolated = {
      endpointUrl: baseUrl,
      accessToken: loginIsolated.accessToken,
      clockOffsetMs: health.clockOffsetMs
    }
  })

  afterEach(async () => {
    await gateway.stop()
    await stub.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('aligns POST/GET/TEST/DELETE /api/hub/v1/connectors with replay headers, secret/config split, 0600 encrypted vault, and 403 T4 rejection', async () => {
    // 1. 14-platform catalog
    const catalog = await fetchConnectorCatalog(authMain)
    expect(catalog.hubId).toBe('hub-stage6-contract')
    expect(catalog.platforms).toHaveLength(14)

    // 2. Register T1 Gemini connector using structured secret/config split + replay headers
    const synthKey = 'AIzaSyStage6ContractSyntheticKey9999'
    const enrolled = await registerHubCloudConnector(authMain, {
      providerId: 'gemini',
      displayName: 'Gemini Loopback Lab',
      locality: 'hub_cloud_connector',
      binding: 'server_key',
      secret: { apiKey: synthKey },
      config: { baseUrl: stub.baseUrl, model: 'gemini-2.5-flash' }
    })

    expect(enrolled.id).toMatch(/^conn_gemini_/)
    expect(enrolled.connectorId).toBe(enrolled.id)
    expect(enrolled.providerId).toBe('gemini')
    expect(enrolled.state).toBe('ready')
    expect(JSON.stringify(enrolled)).not.toContain(synthKey)

    // 3. Vault file is physically isolated, 0600, encrypted AES-256-GCM (zero plaintext secret on disk)
    const vaultPath = join(dir, 'connectors-vault.json')
    expect(statSync(vaultPath).mode & 0o777).toBe(0o600)
    const diskRaw = readFileSync(vaultPath, 'utf8')
    expect(diskRaw).not.toContain(synthKey)

    // 4. Rejects secret accidentally placed inside `config`
    const badRes = await fetch(`${baseUrl}/api/hub/v1/connectors`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authMain.accessToken}`,
        'X-Hub-Timestamp': String(Date.now()),
        'X-Hub-Nonce': `bad_${Date.now()}`
      },
      body: JSON.stringify({
        providerId: 'gemini',
        config: { apiKey: 'AIzaSyShouldFailInConfig123456' }
      })
    })
    expect(badRes.status).toBe(400)
    const badText = await badRes.text()
    expect(badText).not.toContain('AIzaSyShouldFailInConfig123456')

    // 5. Hard-rejects T4 platform with 403 LOCAL_NODE_ONLY
    const t4Res = await fetch(`${baseUrl}/api/hub/v1/connectors`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authMain.accessToken}`,
        'X-Hub-Timestamp': String(Date.now()),
        'X-Hub-Nonce': `t4_${Date.now()}`
      },
      body: JSON.stringify({
        providerId: 'meta-muse',
        secret: { apiKey: 'synthetic-rejected-key-12345' }
      })
    })
    expect(t4Res.status).toBe(403)
    const t4Json = (await t4Res.json()) as { code?: string }
    expect(t4Json.code).toBe('LOCAL_NODE_ONLY')

    // 6. Test connectivity against loopback stub -> ok=true, zero secret leak
    const tested = await testHubCloudConnector(authMain, enrolled.connectorId)
    expect(tested.ok).toBe(true)
    expect(tested.modelCount).toBe(1)
    expect(JSON.stringify(tested)).not.toContain(synthKey)

    // 7. List returns enrolled connector without plaintext secret
    const listed = await listHubCloudConnectors(authMain)
    expect(listed.some((c) => c.connectorId === enrolled.connectorId)).toBe(true)
    expect(JSON.stringify(listed)).not.toContain(synthKey)

    // 8. Physical revocation via DELETE succeeds and removes active connector
    const revoked = await deleteHubCloudConnector(authMain, enrolled.connectorId)
    expect(revoked.revoked).toBe(true)
    expect(revoked.connector.revoked).toBe(true)
    const listedAfter = await listHubCloudConnectors(authMain)
    expect(listedAfter.some((c) => c.connectorId === enrolled.connectorId)).toBe(false)
  })

  it('unifies POST /api/hub/v1/delegations response (delegation + routingReceipt + RHEA-653 write-back), enforces shared_workspace vs isolated_account, and returns honest 503 for offline T4', async () => {
    // Put main & partner into shared_workspace, isolated into isolated_account
    const mainCtx = { tenantId: 'default', accountId: 'acct_main', actorId: 'usr_main', deviceId: 'dev_seed' }
    const partnerCtx = { tenantId: 'default', accountId: 'acct_partner', actorId: 'usr_partner', deviceId: 'dev_seed' }
    const isoCtx = { tenantId: 'default', accountId: 'acct_isolated', actorId: 'usr_isolated', deviceId: 'dev_seed' }

    store.setAccountCollaborationPolicy(mainCtx, {
      providerId: 'gemini',
      accountAlias: 'Lab Main',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws_stage6'
    })
    store.setAccountCollaborationPolicy(partnerCtx, {
      providerId: 'gemini',
      accountAlias: 'Partner',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws_stage6'
    })
    store.setAccountCollaborationPolicy(isoCtx, {
      providerId: 'gemini',
      accountAlias: 'Isolated',
      collaborationMode: 'isolated_account'
    })

    // Partner enrolls real T1 loopback Gemini connector
    const partnerConn = await registerHubCloudConnector(authPartner, {
      providerId: 'gemini',
      displayName: 'Partner Gemini Live',
      botId: 'partner-gem-live',
      locality: 'hub_cloud_connector',
      binding: 'server_key',
      secret: { apiKey: 'AIzaSyPartnerStage6SynthKey1234' },
      config: { baseUrl: stub.baseUrl, model: 'gemini-2.5-flash' }
    })
    expect(partnerConn.botId).toBe('partner-gem-live')

    // Partner also registers an offline T4 desktop Muse bot
    store.registerBot(partnerCtx, {
      providerId: 'meta-muse',
      botId: 'partner-muse-offline',
      displayName: 'Partner Muse Offline',
      locality: 'desktop_local_node',
      executionNodeId: 'node_offline_1',
      onlineStatus: 'offline',
      acceptsDelegation: true
    })

    // Isolated registers a bot that MUST remain invisible to main
    store.registerBot(isoCtx, {
      providerId: 'gemini',
      botId: 'iso-secret-bot',
      displayName: 'Isolated Secret Bot',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      acceptsDelegation: true
    })

    // Main discovers Partner's bots, CANNOT discover Isolated's bot
    const visibleToMain = await fetchDirectoryBots(authMain)
    expect(visibleToMain.some((b) => b.route.botId === 'partner-gem-live')).toBe(true)
    expect(visibleToMain.some((b) => b.route.botId === 'iso-secret-bot')).toBe(false)

    // Create main's origin DM conversation (human + main's own bot)
    const conv = store.createConversation(mainCtx, {
      kind: 'dm',
      title: 'Main DM',
      participants: [
        { participantId: 'usr_main', kind: 'human', role: 'owner', displayName: 'Lab Main' },
        {
          participantId: 'hub-stage6-contract::grok::acct_main::main-grok',
          kind: 'bot',
          role: 'bot',
          displayName: 'Main Grok',
          platformId: 'grok',
          accountId: 'acct_main'
        }
      ]
    }).data

    // 1. Controlled delegation via hubClient.createHubDelegation -> returns BOTH HubDelegationView + routingReceipt + RHEA-653 fields
    const delResult = await createHubDelegation(authMain, {
      sourceConversationId: conv.conversationId,
      targetRoute: {
        hubId: 'hub-stage6-contract',
        providerId: 'gemini',
        accountId: 'acct_partner',
        botId: 'partner-gem-live'
      },
      instruction: 'Verify Stage 6 contract write-back'
    })

    expect(delResult.delegation.delegationId).toBeTruthy()
    expect(delResult.delegation.status).toBe('completed')
    expect(delResult.delegation.replyText).toContain('Loopback Gemini Verified')
    expect(delResult.routingReceipt.deliveryStatus).toBe('routed_cloud')
    expect(delResult.deduplicated).toBe(false)
    expect(delResult.responseText).toContain('Loopback Gemini Verified')
    expect(delResult.replyMessageId).toBeTruthy()
    expect(delResult.auditId).toBeTruthy()

    // 2. GET /api/hub/v1/delegations persists the real replyText for DelegationTraceCard
    const delegations = await fetchHubDelegations(authMain)
    const saved = delegations.find((d) => d.delegationId === delResult.delegation.delegationId)
    expect(saved?.replyText).toContain('Loopback Gemini Verified')

    // 3. Origin conversation receives the traceable result message write-back
    const snap = await fetchConversationSnapshot(authMain, conv.conversationId)
    expect(
      snap.messages.some(
        (m) => m.messageId === delResult.replyMessageId && m.text.includes('Loopback Gemini Verified')
      )
    ).toBe(true)

    // 4. Delegating to offline T4 desktop node returns honest 503 EXECUTION_NODE_OFFLINE
    await expect(
      createHubDelegation(authMain, {
        sourceConversationId: conv.conversationId,
        targetRoute: {
          hubId: 'hub-stage6-contract',
          providerId: 'meta-muse',
          accountId: 'acct_partner',
          botId: 'partner-muse-offline'
        },
        instruction: 'Run on offline desktop'
      })
    ).rejects.toMatchObject({
      name: HubClientError.name,
      status: 503,
      code: 'EXECUTION_NODE_OFFLINE'
    })

    // 5. Delegating to isolated_account bot is strictly denied (403)
    await expect(
      createHubDelegation(authMain, {
        sourceConversationId: conv.conversationId,
        targetRoute: {
          hubId: 'hub-stage6-contract',
          providerId: 'gemini',
          accountId: 'acct_isolated',
          botId: 'iso-secret-bot'
        },
        instruction: 'Try accessing isolated bot'
      })
    ).rejects.toMatchObject({
      name: HubClientError.name,
      status: 403
    })

    // Also verify isolated account cannot delegate to partner
    const convIso = store.createConversation(isoCtx, {
      kind: 'dm',
      title: 'Iso DM',
      participants: [
        { participantId: 'usr_isolated', kind: 'human', role: 'owner', displayName: 'Iso' },
        {
          participantId: 'hub-stage6-contract::gemini::acct_isolated::iso-secret-bot',
          kind: 'bot',
          role: 'bot',
          displayName: 'Isolated Secret Bot',
          platformId: 'gemini',
          accountId: 'acct_isolated'
        }
      ]
    }).data
    await expect(
      createHubDelegation(authIsolated, {
        sourceConversationId: convIso.conversationId,
        targetRoute: {
          hubId: 'hub-stage6-contract',
          providerId: 'gemini',
          accountId: 'acct_partner',
          botId: 'partner-gem-live'
        },
        instruction: 'Unauthorized isolated call'
      })
    ).rejects.toMatchObject({
      name: HubClientError.name,
      status: 403
    })
  })
})
