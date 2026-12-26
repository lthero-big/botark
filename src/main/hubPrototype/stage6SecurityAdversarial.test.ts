import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HubStore } from './eventStore.ts'
import { StandaloneHubServer } from './httpServer.ts'
import { generateMasterKeyBase64Url } from './security.ts'
import {
  CloudConnectorVault,
  validateConnectorEndpointUrl,
  type DnsLookupFn
} from './cloudConnectorVault.ts'
import {
  CloudConnectorGatewayServer,
  CloudConnectorRuntime
} from './cloudConnectorRuntime.ts'

async function startSimpleGeminiStub(): Promise<{
  baseUrl: string
  callCount: () => number
  close: () => Promise<void>
}> {
  let calls = 0
  const srv: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    calls += 1
    for await (const _chunk of req) {
      /* drain */
    }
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
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Stub reply OK' }] }, finishReason: 'STOP' }]
      })}\n\n`
    )
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const addr = srv.address()
  if (!addr || typeof addr === 'string') throw new Error('stub bind failed')
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    callCount: () => calls,
    close: () =>
      new Promise<void>((r) => {
        srv.closeAllConnections?.()
        srv.close(() => r())
      })
  }
}

describe('Stage 6 Adversarial Security Regression Suite (RHEA-655 Round 1 Rework)', () => {
  const dirsToClean: string[] = []

  afterEach(() => {
    while (dirsToClean.length > 0) {
      const d = dirsToClean.pop()!
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('PoC #1 (Confused Deputy): blocks cross-account isolated_account connectorId hijacking with forged partner route shell (403 FORBIDDEN, fetchImpl calls = 0)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botark-poc1-'))
    dirsToClean.push(dir)
    const masterKey = generateMasterKeyBase64Url()
    const fetchSpy = vi.fn(async () => new Response('should-never-run', { status: 200 }))

    const store = new HubStore({ hubId: 'hub-sec', dirPath: dir, encryptionKeyBase64Url: masterKey })
    const vault = new CloudConnectorVault({
      hubId: 'hub-sec',
      dirPath: dir,
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: true
    })
    const runtime = new CloudConnectorRuntime({
      store,
      vault,
      fetchImpl: fetchSpy as unknown as typeof fetch
    })
    const upstream = new StandaloneHubServer({
      store,
      bootstrapToken: 'bootstrap-sec-token-123456',
      hubId: 'hub-sec',
      host: '127.0.0.1',
      port: 0,
      requireReplayHeaders: false
    })
    const gw = new CloudConnectorGatewayServer({
      store,
      runtime,
      upstreamHub: upstream,
      host: '127.0.0.1',
      port: 0,
      requireReplayHeaders: false
    })
    const { baseUrl } = await gw.start()

    try {
      const attackerToken = store.registerDevice({
        tenantId: 'default',
        accountId: 'acct_attacker',
        ownerId: 'usr_attacker',
        deviceName: 'atk',
        platform: 'web',
        scopes: ['sync:read', 'sync:write', 'device:manage', 'tool:invoke']
      }).accessToken
      const partnerToken = store.registerDevice({
        tenantId: 'default',
        accountId: 'acct_partner',
        ownerId: 'usr_partner',
        deviceName: 'prt',
        platform: 'web',
        scopes: ['sync:read', 'sync:write', 'device:manage', 'tool:invoke']
      }).accessToken
      const victimToken = store.registerDevice({
        tenantId: 'default',
        accountId: 'acct_victim',
        ownerId: 'usr_victim',
        deviceName: 'vic',
        platform: 'web',
        scopes: ['sync:read', 'sync:write', 'device:manage', 'tool:invoke']
      }).accessToken

      const call = async (token: string, method: string, path: string, body?: unknown) => {
        const res = await fetch(`${baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body ? { 'Content-Type': 'application/json' } : {})
          },
          ...(body ? { body: JSON.stringify(body) } : {})
        })
        return { status: res.status, json: (await res.json()) as Record<string, unknown> }
      }

      // Attacker & Partner share a workspace; Victim is isolated_account
      await call(attackerToken, 'POST', '/api/hub/v1/workspace/membership', {
        providerId: 'gemini',
        accountAlias: 'Attacker',
        workspaceMode: 'shared_workspace',
        workspaceId: 'ws_shared'
      })
      await call(partnerToken, 'POST', '/api/hub/v1/workspace/membership', {
        providerId: 'gemini',
        accountAlias: 'Partner',
        workspaceMode: 'shared_workspace',
        workspaceId: 'ws_shared'
      })
      await call(victimToken, 'POST', '/api/hub/v1/workspace/membership', {
        providerId: 'gemini',
        accountAlias: 'Victim',
        workspaceMode: 'isolated_account'
      })

      // Partner enrolls a legitimate shared bot; Victim enrolls an isolated connector
      await call(partnerToken, 'POST', '/api/hub/v1/connectors', {
        providerId: 'gemini',
        botId: 'partner-gem',
        secret: { apiKey: 'AIzaSyPartnerLegitKey1234567890' },
        config: { baseUrl: 'http://127.0.0.1:19999' }
      })
      const victimEnroll = await call(victimToken, 'POST', '/api/hub/v1/connectors', {
        providerId: 'gemini',
        botId: 'victim-gem',
        secret: { apiKey: 'AIzaSyVictimIsolatedSecret99999' },
        config: { baseUrl: 'http://127.0.0.1:19998' }
      })
      expect(victimEnroll.status).toBe(201)
      const victimConnId = (victimEnroll.json.connector as { connectorId: string }).connectorId

      const atkConv = (
        (
          await call(attackerToken, 'POST', '/api/hub/v1/conversations', {
            kind: 'group',
            title: 'Attacker Room',
            participants: [{ participantId: 'usr_attacker', kind: 'human', role: 'owner', displayName: 'Atk' }]
          })
        ).json.data as { conversationId: string }
      ).conversationId

      // Attack 1: Confused Deputy — Victim connectorId paired with Partner's visible route shell
      const confusedRes = await call(attackerToken, 'POST', '/api/hub/v1/connector-runs', {
        action: 'execute',
        connectorId: victimConnId,
        providerId: 'gemini',
        accountId: 'acct_partner',
        botId: 'partner-gem',
        conversationId: atkConv,
        prompt: 'steal victim key execution'
      })
      expect(confusedRes.status).toBe(403)
      expect(confusedRes.json.code).toBe('FORBIDDEN')
      expect(fetchSpy).toHaveBeenCalledTimes(0)

      // Attack 2: Direct cross-account invocation using Victim's real route
      const directIsoRes = await call(attackerToken, 'POST', '/api/hub/v1/connector-runs', {
        action: 'execute',
        connectorId: victimConnId,
        providerId: 'gemini',
        accountId: 'acct_victim',
        botId: 'victim-gem',
        conversationId: atkConv,
        prompt: 'direct isolated execution'
      })
      expect(directIsoRes.status).toBe(403)
      expect(directIsoRes.json.code).toBe('FORBIDDEN')
      expect(fetchSpy).toHaveBeenCalledTimes(0)

      // Vault fail-closed direct unit check: missing/mismatched ownerId or expectedTargetAccountId MUST throw 403
      expect(() =>
        vault.openSecretForExecution('default', victimConnId, {
          expectedAccountId: 'acct_victim'
        })
      ).toThrowError(/denied/i)
      expect(() =>
        vault.openSecretForExecution('default', victimConnId, {
          allowSharedWorkspace: true,
          expectedTargetAccountId: 'acct_partner'
        })
      ).toThrowError(/mismatch/i)
      expect(() =>
        vault.getConnectorView(
          { tenantId: 'default', ownerId: 'usr_victim', accountId: 'acct_attacker' },
          victimConnId
        )
      ).toThrowError(/denied/i)
    } finally {
      await gw.stop()
    }
  })

  it('PoC #2 (SSRF 6 Bypasses + DNS Rebinding + server.mjs Fail-Closed): rejects all private/loopback/CGNAT/link-local/IPv4-mapped HTTPS URLs and DNS-rebound metadata IPs with 400 UNSAFE_ENDPOINT', async () => {
    const blockedHttpsUrls = [
      'https://127.0.0.1:18841',
      'https://10.0.0.1',
      'https://172.16.0.1',
      'https://192.168.1.1',
      'https://[::ffff:169.254.169.254]',
      'https://[fe80::1]',
      'https://100.64.0.1',
      'https://0.0.0.0',
      'https://[fc00::1]',
      'https://[::1]:18841',
      'https://localhost:18841',
      'https://metadata.google.internal'
    ]

    for (const url of blockedHttpsUrls) {
      expect(() =>
        validateConnectorEndpointUrl(url, { allowLoopback: false, label: 'Test endpoint' })
      ).toThrowError(/must not target|requires HTTPS/i)
    }

    // Even when allowLoopback=true, RFC1918/CGNAT/link-local/metadata MUST still be hard-rejected
    for (const url of [
      'https://10.0.0.1',
      'https://192.168.1.1',
      'https://[::ffff:169.254.169.254]',
      'https://[fe80::1]',
      'https://100.64.0.1'
    ]) {
      expect(() =>
        validateConnectorEndpointUrl(url, { allowLoopback: true, label: 'Test endpoint' })
      ).toThrowError(/must not target/i)
    }

    // DNS Rebinding PoC: public hostname resolves to 169.254.169.254 right before outbound fetch -> 400 UNSAFE_ENDPOINT, fetch calls = 0
    const dir = mkdtempSync(join(tmpdir(), 'botark-poc2-'))
    dirsToClean.push(dir)
    const masterKey = generateMasterKeyBase64Url()
    const fetchSpy = vi.fn(async () => new Response('should-never-run', { status: 200 }))
    const maliciousDns: DnsLookupFn = async () => [{ address: '169.254.169.254', family: 4 }]

    const store = new HubStore({ hubId: 'hub-ssrf', dirPath: dir, encryptionKeyBase64Url: masterKey })
    const vault = new CloudConnectorVault({
      hubId: 'hub-ssrf',
      dirPath: dir,
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: false
    })
    const runtime = new CloudConnectorRuntime({
      store,
      vault,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      dnsLookup: maliciousDns
    })
    const ctx = { tenantId: 'default', accountId: 'acct_a', actorId: 'usr_a', deviceId: 'dev_a' }

    // Enrollment rejects all 6 SSRF bypass URLs and loopbackEndpointOverride when allowLoopbackEndpoints=false
    for (const url of [
      'https://127.0.0.1:18841',
      'https://10.0.0.1',
      'https://192.168.1.1',
      'https://[::ffff:169.254.169.254]',
      'https://[fe80::1]',
      'https://100.64.0.1'
    ]) {
      expect(() =>
        runtime.enrollConnector(ctx, {
          providerId: 'gemini',
          secret: { apiKey: 'AIzaSySsrfTestKey1234567890' },
          config: { baseUrl: url }
        })
      ).toThrowError(/must not target/i)
    }

    expect(() =>
      runtime.enrollConnector(ctx, {
        providerId: 'qwen',
        secret: { apiKey: 'sk-ssrf-loopback-override-12345' },
        config: { loopbackEndpointOverride: 'http://127.0.0.1:9999/qwen' }
      })
    ).toThrowError(/loopbackEndpointOverride is forbidden/i)

    // Enroll valid HTTPS hostname whose DNS rebinds to 169.254.169.254 at request time
    const rebindConn = runtime.enrollConnector(ctx, {
      providerId: 'gemini',
      botId: 'rebind-bot',
      secret: { apiKey: 'AIzaSyRebindTestKey12345678' },
      config: { baseUrl: 'https://rebind.example.com' }
    })

    await expect(runtime.testConnector(ctx, rebindConn.connectorId)).rejects.toMatchObject({
      code: 'UNSAFE_ENDPOINT',
      status: 400
    })

    const conv = store.createConversation(ctx, {
      kind: 'group',
      title: 'SSRF Room',
      participants: [{ participantId: 'usr_a', kind: 'human', role: 'owner', displayName: 'A' }]
    }).data
    await expect(
      runtime.executeConnectorRun(ctx, {
        connectorId: rebindConn.connectorId,
        providerId: 'gemini',
        accountId: 'acct_a',
        botId: 'rebind-bot',
        conversationId: conv.conversationId,
        prompt: 'probe metadata'
      })
    ).rejects.toMatchObject({
      code: 'UNSAFE_ENDPOINT',
      status: 400
    })
    expect(fetchSpy).toHaveBeenCalledTimes(0)

    // Verify scripts/hub-lab/server.mjs defaults fail-closed (=== 'true') and derives vault key via HKDF
    const serverSrc = readFileSync(resolve(__dirname, '../../../scripts/hub-lab/server.mjs'), 'utf8')
    expect(serverSrc).toContain("process.env.BOTARK_HUB_ALLOW_LOOPBACK_CONNECTORS === 'true'")
    expect(serverSrc).toContain("process.env.BOTARK_HUB_ALLOW_SYNTHETIC_RELAY === 'true'")
    expect(serverSrc).toContain("hkdfSync(")
    expect(serverSrc).toContain('botark-tz2b-vault-v1')
  })

  it('PoC #3 (Unapproved T2 & Default allowSyntheticRelay=false): refuses synthetic completion for grok (503 EXECUTION_NODE_OFFLINE) and unenrolled cloud bots (503 CONNECTOR_NOT_ENROLLED)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botark-poc3-'))
    dirsToClean.push(dir)
    const masterKey = generateMasterKeyBase64Url()
    const store = new HubStore({ hubId: 'hub-t2', dirPath: dir, encryptionKeyBase64Url: masterKey })
    const vault = new CloudConnectorVault({
      hubId: 'hub-t2',
      dirPath: dir,
      encryptionKeyBase64Url: masterKey
    })
    // Default runtime: allowSyntheticRelay MUST be false!
    const runtime = new CloudConnectorRuntime({ store, vault })
    const ctx = { tenantId: 'default', accountId: 'acct_a', actorId: 'usr_a', deviceId: 'dev_a' }

    // Register unapproved T2 grok even with misleading locality='cloud_bot' + unenrolled T1 qwen
    store.registerBot(ctx, {
      providerId: 'grok',
      botId: 'fake-cloud-grok',
      displayName: 'Grok (T2 Unapproved)',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      acceptsDelegation: true
    })
    store.registerBot(ctx, {
      providerId: 'qwen',
      botId: 'unenrolled-qwen',
      displayName: 'Qwen (Unenrolled)',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      acceptsDelegation: true
    })
    const conv = store.createConversation(ctx, {
      kind: 'group',
      title: 'Honesty Check Room',
      participants: [{ participantId: 'usr_a', kind: 'human', role: 'owner', displayName: 'A' }]
    }).data

    // Unapproved T2 grok MUST return 503 EXECUTION_NODE_OFFLINE (NEVER completed!)
    await expect(
      runtime.executeControlledDelegation(ctx, {
        sourceConversationId: conv.conversationId,
        targetRoute: { hubId: 'hub-t2', providerId: 'grok', accountId: 'acct_a', botId: 'fake-cloud-grok' },
        instruction: 'Should not fake completion'
      })
    ).rejects.toMatchObject({
      code: 'EXECUTION_NODE_OFFLINE',
      status: 503
    })

    // Unenrolled T1 qwen with default allowSyntheticRelay=false MUST return 503 CONNECTOR_NOT_ENROLLED
    await expect(
      runtime.executeControlledDelegation(ctx, {
        sourceConversationId: conv.conversationId,
        targetRoute: { hubId: 'hub-t2', providerId: 'qwen', accountId: 'acct_a', botId: 'unenrolled-qwen' },
        instruction: 'Should fail without enrolled connector'
      })
    ).rejects.toMatchObject({
      code: 'CONNECTOR_NOT_ENROLLED',
      status: 503
    })

    // Even when allowSyntheticRelay=true, unapproved T2 grok STILL MUST fail 503 EXECUTION_NODE_OFFLINE!
    const labRuntime = new CloudConnectorRuntime({ store, vault, allowSyntheticRelay: true })
    await expect(
      labRuntime.executeControlledDelegation(ctx, {
        sourceConversationId: conv.conversationId,
        targetRoute: { hubId: 'hub-t2', providerId: 'grok', accountId: 'acct_a', botId: 'fake-cloud-grok' },
        instruction: 'T2 still requires desktop node even in lab'
      })
    ).rejects.toMatchObject({
      code: 'EXECUTION_NODE_OFFLINE',
      status: 503
    })
  })

  it('PoC #4 (Approval Gate): rejects client-forged humanApproved=true for Bot-to-Bot delegation (403 APPROVAL_REQUIRED + approvalId), allows once after POST /approvals/:id/decide, and rejects ticket reuse', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botark-poc4-'))
    dirsToClean.push(dir)
    const masterKey = generateMasterKeyBase64Url()
    const stub = await startSimpleGeminiStub()

    const store = new HubStore({ hubId: 'hub-appr', dirPath: dir, encryptionKeyBase64Url: masterKey })
    const vault = new CloudConnectorVault({
      hubId: 'hub-appr',
      dirPath: dir,
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: true
    })
    const runtime = new CloudConnectorRuntime({ store, vault })
    const upstream = new StandaloneHubServer({
      store,
      bootstrapToken: 'bootstrap-appr-1234567890',
      hubId: 'hub-appr',
      host: '127.0.0.1',
      port: 0,
      requireReplayHeaders: false
    })
    const gw = new CloudConnectorGatewayServer({
      store,
      runtime,
      upstreamHub: upstream,
      host: '127.0.0.1',
      port: 0,
      requireReplayHeaders: false
    })
    const { baseUrl } = await gw.start()

    try {
      const tokenA = store.registerDevice({
        tenantId: 'default',
        accountId: 'acct_a',
        ownerId: 'usr_a',
        deviceName: 'web-a',
        platform: 'web',
        scopes: ['sync:read', 'sync:write', 'device:manage', 'tool:invoke']
      }).accessToken
      const tokenB = store.registerDevice({
        tenantId: 'default',
        accountId: 'acct_b',
        ownerId: 'usr_b',
        deviceName: 'web-b',
        platform: 'web',
        scopes: ['sync:read', 'sync:write', 'device:manage', 'tool:invoke']
      }).accessToken

      const call = async (token: string, method: string, path: string, body?: unknown) => {
        const res = await fetch(`${baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body ? { 'Content-Type': 'application/json' } : {})
          },
          ...(body ? { body: JSON.stringify(body) } : {})
        })
        return { status: res.status, json: (await res.json()) as Record<string, unknown> }
      }

      await call(tokenA, 'POST', '/api/hub/v1/workspace/membership', {
        providerId: 'gemini',
        accountAlias: 'Alice',
        workspaceMode: 'shared_workspace',
        workspaceId: 'ws_appr'
      })
      await call(tokenB, 'POST', '/api/hub/v1/workspace/membership', {
        providerId: 'gemini',
        accountAlias: 'Bob',
        workspaceMode: 'shared_workspace',
        workspaceId: 'ws_appr'
      })

      await call(tokenA, 'POST', '/api/hub/v1/connectors', {
        providerId: 'gemini',
        botId: 'alice-bot',
        secret: { apiKey: 'AIzaSyAliceBotKey1234567890' },
        config: { baseUrl: stub.baseUrl }
      })
      await call(tokenB, 'POST', '/api/hub/v1/connectors', {
        providerId: 'gemini',
        botId: 'bob-bot',
        secret: { apiKey: 'AIzaSyBobBotKey123456789012' },
        config: { baseUrl: stub.baseUrl }
      })

      const convA = (
        (
          await call(tokenA, 'POST', '/api/hub/v1/conversations', {
            kind: 'group',
            title: 'Alice Thread',
            participants: [{ participantId: 'usr_a', kind: 'human', role: 'owner', displayName: 'Alice' }]
          })
        ).json.data as { conversationId: string }
      ).conversationId

      const botToBotBody = {
        sourceConversationId: convA,
        callerRoute: { hubId: 'hub-appr', providerId: 'gemini', accountId: 'acct_a', botId: 'alice-bot' },
        targetRoute: { hubId: 'hub-appr', providerId: 'gemini', accountId: 'acct_b', botId: 'bob-bot' },
        requestId: 'b2b_req_1',
        correlationId: 'b2b_corr_1',
        instruction: 'Autonomous bot-to-bot query',
        humanApproved: true // Forged client flag — MUST be ignored by server!
      }

      // 1. Forged humanApproved: true is ignored -> 403 APPROVAL_REQUIRED + server-issued approvalId
      const forgedRes = await call(tokenA, 'POST', '/api/hub/v1/delegations', botToBotBody)
      expect(forgedRes.status).toBe(403)
      expect(forgedRes.json.code).toBe('APPROVAL_REQUIRED')
      const approvalId = (forgedRes.json.details as { approvalId?: string }).approvalId
      expect(approvalId).toMatch(/^appr_/)
      expect(stub.callCount()).toBe(0)

      // 2. Another account cannot decide Account A's approval ticket -> 403 FORBIDDEN
      const crossDecide = await call(tokenB, 'POST', `/api/hub/v1/approvals/${approvalId!}/decide`, {
        decision: 'approved'
      })
      expect(crossDecide.status).toBe(403)

      // 3. Authenticated human of Account A approves the ticket -> 200
      const humanApprove = await call(tokenA, 'POST', `/api/hub/v1/approvals/${approvalId!}/decide`, {
        decision: 'approved'
      })
      expect(humanApprove.status).toBe(200)
      expect((humanApprove.json.approval as { status: string }).status).toBe('approved')

      // 4. Resubmitting with approved approvalId succeeds -> 201 and immediately consumes the ticket
      const approvedRes = await call(tokenA, 'POST', '/api/hub/v1/delegations', {
        ...botToBotBody,
        approvalId
      })
      expect(approvedRes.status).toBe(201)
      expect(approvedRes.json.status).toBe('completed')
      expect(stub.callCount()).toBe(1)

      // 5. Reusing the exact same approvalId for another delegation MUST be rejected (403 APPROVAL_REQUIRED)
      const reuseRes = await call(tokenA, 'POST', '/api/hub/v1/delegations', {
        ...botToBotBody,
        requestId: 'b2b_req_2',
        correlationId: 'b2b_corr_2',
        approvalId
      })
      expect(reuseRes.status).toBe(403)
      expect(reuseRes.json.code).toBe('APPROVAL_REQUIRED')
      expect(stub.callCount()).toBe(1)
    } finally {
      await gw.stop()
      await stub.close()
    }
  })

  it('PoC #5 (Restart Persistence): preserves nonce replay guard, 64-wide X-Hub-Client-Seq bitmap, 60s skew, delegation idempotency & hop budget across HubStore restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botark-poc5-'))
    dirsToClean.push(dir)
    const masterKey = generateMasterKeyBase64Url()
    const stub = await startSimpleGeminiStub()
    let nowMs = 1_700_000_000_000

    const bootInstance = async () => {
      const store = new HubStore({
        hubId: 'hub-persist',
        dirPath: dir,
        encryptionKeyBase64Url: masterKey,
        now: () => nowMs
      })
      const vault = new CloudConnectorVault({
        hubId: 'hub-persist',
        dirPath: dir,
        encryptionKeyBase64Url: masterKey,
        allowLoopbackEndpoints: true,
        now: () => nowMs
      })
      const runtime = new CloudConnectorRuntime({ store, vault, now: () => nowMs })
      const upstream = new StandaloneHubServer({
        store,
        bootstrapToken: 'bootstrap-persist-123456',
        hubId: 'hub-persist',
        host: '127.0.0.1',
        port: 0,
        requireReplayHeaders: true,
        now: () => nowMs
      })
      const gw = new CloudConnectorGatewayServer({
        store,
        runtime,
        upstreamHub: upstream,
        host: '127.0.0.1',
        port: 0,
        requireReplayHeaders: true,
        now: () => nowMs
      })
      const started = await gw.start()
      return { store, vault, runtime, gw, baseUrl: started.baseUrl }
    }

    const inst1 = await bootInstance()
    let tokenA = ''
    let convId = ''

    try {
      tokenA = inst1.store.registerDevice({
        tenantId: 'default',
        accountId: 'acct_a',
        ownerId: 'usr_a',
        deviceName: 'web-a',
        platform: 'web',
        scopes: ['sync:read', 'sync:write', 'device:manage', 'tool:invoke']
      }).accessToken

      const enrollRes = await fetch(`${inst1.baseUrl}/api/hub/v1/connectors`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
          'X-Hub-Timestamp': String(nowMs),
          'X-Hub-Nonce': 'nonce_persist_001',
          'X-Hub-Client-Seq': '5'
        },
        body: JSON.stringify({
          providerId: 'gemini',
          botId: 'persist-gem',
          secret: { apiKey: 'AIzaSyPersistTestKey1234567' },
          config: { baseUrl: stub.baseUrl }
        })
      })
      expect(enrollRes.status).toBe(201)

      convId = inst1.store.createConversation(
        { tenantId: 'default', accountId: 'acct_a', actorId: 'usr_a', deviceId: 'dev_seed' },
        {
          kind: 'group',
          title: 'Persist Room',
          participants: [{ participantId: 'usr_a', kind: 'human', role: 'owner', displayName: 'A' }]
        }
      ).data.conversationId

      const del1 = await fetch(`${inst1.baseUrl}/api/hub/v1/delegations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
          'X-Hub-Timestamp': String(nowMs),
          'X-Hub-Nonce': 'nonce_persist_002',
          'X-Hub-Client-Seq': '6',
          'Idempotency-Key': 'del_persist_1'
        },
        body: JSON.stringify({
          sourceConversationId: convId,
          targetRoute: { hubId: 'hub-persist', providerId: 'gemini', accountId: 'acct_a', botId: 'persist-gem' },
          requestId: 'del_persist_1',
          correlationId: 'corr_persist_1',
          budget: { maxTotalHops: 1 },
          instruction: 'Persist check'
        })
      })
      expect(del1.status).toBe(201)
      expect(stub.callCount()).toBe(1)
    } finally {
      await inst1.gw.stop()
    }

    // Boot fresh Instance #2 from the SAME persisted data directory!
    const inst2 = await bootInstance()
    try {
      // 1. Old nonce replay rejected across restart (401 REPLAY_DETECTED)
      const replayNonceRes = await fetch(`${inst2.baseUrl}/api/hub/v1/connectors`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
          'X-Hub-Timestamp': String(nowMs),
          'X-Hub-Nonce': 'nonce_persist_001',
          'X-Hub-Client-Seq': '7'
        },
        body: JSON.stringify({ providerId: 'gemini', secret: { apiKey: 'AIzaSyAnotherKey1234567890' } })
      })
      expect(replayNonceRes.status).toBe(401)

      // 2. Duplicate X-Hub-Client-Seq ('5') with fresh nonce rejected across restart (64-wide bitmap persisted)
      const replaySeqRes = await fetch(`${inst2.baseUrl}/api/hub/v1/connectors`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
          'X-Hub-Timestamp': String(nowMs),
          'X-Hub-Nonce': 'nonce_persist_003',
          'X-Hub-Client-Seq': '5'
        },
        body: JSON.stringify({ providerId: 'gemini', secret: { apiKey: 'AIzaSyAnotherKey1234567890' } })
      })
      expect(replaySeqRes.status).toBe(401)

      // 3. 90s clock skew rejected under unified 60s window
      const skewRes = await fetch(`${inst2.baseUrl}/api/hub/v1/connectors`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
          'X-Hub-Timestamp': String(nowMs - 90_000),
          'X-Hub-Nonce': 'nonce_persist_004',
          'X-Hub-Client-Seq': '8'
        },
        body: JSON.stringify({ providerId: 'gemini', secret: { apiKey: 'AIzaSyAnotherKey1234567890' } })
      })
      expect(skewRes.status).toBe(401)

      // 4. Persisted idempotency key returns deduplicated=true (0 new upstream calls)
      const idemRetry = await fetch(`${inst2.baseUrl}/api/hub/v1/delegations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
          'X-Hub-Timestamp': String(nowMs),
          'X-Hub-Nonce': 'nonce_persist_005',
          'X-Hub-Client-Seq': '9',
          'Idempotency-Key': 'del_persist_1'
        },
        body: JSON.stringify({
          sourceConversationId: convId,
          targetRoute: { hubId: 'hub-persist', providerId: 'gemini', accountId: 'acct_a', botId: 'persist-gem' },
          requestId: 'del_persist_1',
          correlationId: 'corr_persist_1',
          budget: { maxTotalHops: 1 },
          instruction: 'Persist check'
        })
      })
      expect(idemRetry.status).toBe(200)
      const idemJson = (await idemRetry.json()) as { deduplicated?: boolean }
      expect(idemJson.deduplicated).toBe(true)
      expect(stub.callCount()).toBe(1)

      // 5. Persisted correlation hop budget / anti-loop cycle still blocks second hop after restart
      const hopOverflow = await fetch(`${inst2.baseUrl}/api/hub/v1/delegations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenA}`,
          'X-Hub-Timestamp': String(nowMs),
          'X-Hub-Nonce': 'nonce_persist_006',
          'X-Hub-Client-Seq': '10',
          'Idempotency-Key': 'del_persist_2'
        },
        body: JSON.stringify({
          sourceConversationId: convId,
          targetRoute: { hubId: 'hub-persist', providerId: 'gemini', accountId: 'acct_a', botId: 'persist-gem' },
          requestId: 'del_persist_2',
          correlationId: 'corr_persist_1',
          budget: { maxTotalHops: 1 },
          instruction: 'Second hop should be blocked across restart'
        })
      })
      expect(hopOverflow.status).toBe(403)
      const hopJson = (await hopOverflow.json()) as { code?: string }
      expect(hopJson.code).toBe('DELEGATION_DENIED')
      expect(stub.callCount()).toBe(1)
    } finally {
      await inst2.gw.stop()
      await stub.close()
    }
  })

  it('PoC #6 (Round 2 Patch): blocks DELEGATE-denied / acceptsDelegation=false / non-member conversationId in executeConnectorRun, enforces fail-closed cancelRun & listConnectors, blocks IPv6 transition prefixes, and persists desktop_node_dispatched idempotency', async () => {
    // 1. IPv6 transition/reserved prefixes hard-rejected with 400 UNSAFE_ENDPOINT (even with allowLoopback=true)
    const ipv6TransitionUrls = [
      'https://[64:ff9b:1::127.0.0.1]',
      'https://[2002:7f00:0001::1]',
      'https://[2002:a9fe:a9fe::1]',
      'https://[100::1]'
    ]
    for (const url of ipv6TransitionUrls) {
      expect(() =>
        validateConnectorEndpointUrl(url, { allowLoopback: false, label: 'IPv6 transition check' })
      ).toThrowError(/must not target/i)
      expect(() =>
        validateConnectorEndpointUrl(url, { allowLoopback: true, label: 'IPv6 transition check' })
      ).toThrowError(/must not target/i)
    }

    const dir = mkdtempSync(join(tmpdir(), 'botark-poc6-'))
    dirsToClean.push(dir)
    const masterKey = generateMasterKeyBase64Url()
    const fetchSpy = vi.fn(async () => new Response('should-never-run', { status: 200 }))

    const store = new HubStore({ hubId: 'hub-r2', dirPath: dir, encryptionKeyBase64Url: masterKey })
    const vault = new CloudConnectorVault({
      hubId: 'hub-r2',
      dirPath: dir,
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: true
    })
    const runtime = new CloudConnectorRuntime({
      store,
      vault,
      fetchImpl: fetchSpy as unknown as typeof fetch
    })

    const ctxA = { tenantId: 'default', accountId: 'acct_a', actorId: 'usr_a', deviceId: 'dev_a' }
    const ctxB = { tenantId: 'default', accountId: 'acct_b', actorId: 'usr_b', deviceId: 'dev_b' }
    const ctxSameOwnerDiffAcc = { tenantId: 'default', accountId: 'acct_other', actorId: 'usr_a', deviceId: 'dev_o1' }
    const ctxDiffOwnerSameAcc = { tenantId: 'default', accountId: 'acct_a', actorId: 'usr_other', deviceId: 'dev_o2' }

    // Set A & B into shared_workspace; B explicitly denies DELEGATE
    store.setAccountCollaborationPolicy(ctxA, {
      providerId: 'gemini',
      accountAlias: 'Alice',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws_r2'
    })
    store.setAccountCollaborationPolicy(ctxB, {
      providerId: 'gemini',
      accountAlias: 'Bob',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws_r2',
      denied: ['DELEGATE']
    })

    const connA = runtime.enrollConnector(ctxA, {
      providerId: 'gemini',
      botId: 'alice-gem',
      secret: { apiKey: 'AIzaSyRound2AliceKey1234567' },
      config: { baseUrl: 'http://127.0.0.1:19991' }
    })
    const connB = runtime.enrollConnector(ctxB, {
      providerId: 'gemini',
      botId: 'bob-gem',
      secret: { apiKey: 'AIzaSyRound2BobKey123456789' },
      config: { baseUrl: 'http://127.0.0.1:19992' }
    })

    const convA = store.createConversation(ctxA, {
      kind: 'group',
      title: 'Alice Conv',
      participants: [{ participantId: 'usr_a', kind: 'human', role: 'owner', displayName: 'Alice' }]
    }).data
    const convB = store.createConversation(ctxB, {
      kind: 'group',
      title: 'Bob Private Conv',
      participants: [{ participantId: 'usr_b', kind: 'human', role: 'owner', displayName: 'Bob' }]
    }).data

    // 2. Same shared_workspace teammate with denied:['DELEGATE'] -> executeConnectorRun MUST reject 403 FORBIDDEN (0 fetch calls)
    await expect(
      runtime.executeConnectorRun(ctxA, {
        connectorId: connB.connectorId,
        providerId: 'gemini',
        accountId: 'acct_b',
        botId: 'bob-gem',
        conversationId: convA.conversationId,
        prompt: 'should be blocked by DELEGATE deny'
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 })
    expect(fetchSpy).toHaveBeenCalledTimes(0)

    // 3. Remove DELEGATE deny on B, but set bot acceptsDelegation=false -> MUST STILL reject 403 FORBIDDEN (0 fetch calls)
    store.setAccountCollaborationPolicy(ctxB, {
      providerId: 'gemini',
      accountAlias: 'Bob',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws_r2',
      denied: []
    })
    store.registerBot(ctxB, {
      providerId: 'gemini',
      botId: 'bob-gem',
      displayName: 'Bob No Delegate',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      acceptsDelegation: false,
      enabled: true
    })
    await expect(
      runtime.executeConnectorRun(ctxA, {
        connectorId: connB.connectorId,
        providerId: 'gemini',
        accountId: 'acct_b',
        botId: 'bob-gem',
        conversationId: convA.conversationId,
        prompt: 'should be blocked by acceptsDelegation=false'
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 })
    expect(fetchSpy).toHaveBeenCalledTimes(0)

    // 4. Non-member conversationId passed to executeConnectorRun -> MUST reject 403 BEFORE unsealing/fetching (0 fetch calls)
    await expect(
      runtime.executeConnectorRun(ctxA, {
        connectorId: connA.connectorId,
        providerId: 'gemini',
        accountId: 'acct_a',
        botId: 'alice-gem',
        conversationId: convB.conversationId,
        prompt: 'non-member conversation check'
      })
    ).rejects.toMatchObject({ status: 403 })
    expect(fetchSpy).toHaveBeenCalledTimes(0)

    // 5. listConnectors & cancelRun fail-closed dual-match: same ownerId diff accountId AND same accountId diff ownerId MUST reject/hide
    expect(runtime.listConnectors(ctxA)).toHaveLength(1)
    expect(runtime.listConnectors(ctxSameOwnerDiffAcc)).toEqual([])
    expect(runtime.listConnectors(ctxDiffOwnerSameAcc)).toEqual([])

    // Seed an active run owned by (usr_a, acct_a) and verify both cross-owner and cross-account cancelRun are rejected 403
    const activeRunsMap = (runtime as unknown as { activeRuns: Map<string, Record<string, unknown>> }).activeRuns
    const controller = new AbortController()
    activeRunsMap.set('run_acl_test', {
      requestId: 'run_acl_test',
      tenantId: 'default',
      ownerId: 'usr_a',
      accountId: 'acct_a',
      connectorId: connA.connectorId,
      conversationId: convA.conversationId,
      controller,
      cancelled: false
    })
    expect(() => runtime.cancelRun(ctxSameOwnerDiffAcc, { requestId: 'run_acl_test' })).toThrowError(/Cannot cancel/i)
    expect(() => runtime.cancelRun(ctxDiffOwnerSameAcc, { requestId: 'run_acl_test' })).toThrowError(/Cannot cancel/i)
    expect(controller.signal.aborted).toBe(false)
    expect(runtime.cancelRun(ctxA, { requestId: 'run_acl_test' }).alreadyFinished).toBe(false)
    expect(controller.signal.aborted).toBe(true)
    activeRunsMap.delete('run_acl_test')

    // 6. desktop_node_dispatched branch persists idempotency record so retry returns deduplicated=true without incrementing chainHopCount
    store.registerBot(ctxA, {
      providerId: 'meta-muse',
      botId: 'alice-muse',
      displayName: 'Alice Desktop Muse',
      locality: 'desktop_local_node',
      executionNodeId: 'node_win_online',
      onlineStatus: 'online',
      acceptsDelegation: true
    })
    store.reportExecutionNodeStatus(ctxA, {
      nodeId: 'node_win_online',
      displayName: 'Alice Desktop',
      platform: 'windows',
      status: 'online',
      exposedBotKeys: ['hub-r2::meta-muse::acct_a::alice-muse']
    })

    // First attempt requires approval (meta-muse is stateful) -> approve -> dispatch
    let approvalId = ''
    try {
      await runtime.executeControlledDelegation(ctxA, {
        sourceConversationId: convA.conversationId,
        targetRoute: { hubId: 'hub-r2', providerId: 'meta-muse', accountId: 'acct_a', botId: 'alice-muse' },
        requestId: 'desk_req_1',
        correlationId: 'desk_corr_1',
        budget: { maxTotalHops: 1 },
        instruction: 'Open desktop tool'
      })
    } catch (err) {
      approvalId = String((err as { details?: { approvalId?: string } }).details?.approvalId ?? '')
    }
    expect(approvalId).toMatch(/^appr_/)
    store.decideDelegationApprovalTicket(ctxA, approvalId, 'approved')

    const firstDispatch = await runtime.executeControlledDelegation(ctxA, {
      sourceConversationId: convA.conversationId,
      targetRoute: { hubId: 'hub-r2', providerId: 'meta-muse', accountId: 'acct_a', botId: 'alice-muse' },
      requestId: 'desk_req_1',
      correlationId: 'desk_corr_1',
      budget: { maxTotalHops: 1 },
      approvalId,
      instruction: 'Open desktop tool'
    })
    expect(firstDispatch.status).toBe('desktop_node_dispatched')
    expect(firstDispatch.deduplicated).toBe(false)

    // Retry with same requestId -> MUST return deduplicated=true and NOT increment hop count beyond 1!
    const retryDispatch = await runtime.executeControlledDelegation(ctxA, {
      sourceConversationId: convA.conversationId,
      targetRoute: { hubId: 'hub-r2', providerId: 'meta-muse', accountId: 'acct_a', botId: 'alice-muse' },
      requestId: 'desk_req_1',
      correlationId: 'desk_corr_1',
      budget: { maxTotalHops: 1 },
      instruction: 'Open desktop tool'
    })
    expect(retryDispatch.deduplicated).toBe(true)
    expect(retryDispatch.status).toBe('desktop_node_dispatched')
    expect(store.getPersistedDelegationGuardState().hopsByCorrelation.get('desk_corr_1')).toBe(1)
  })
})
