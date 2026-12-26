import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CloudConnectorGatewayServer,
  CloudConnectorRuntime,
  type RuntimeFetchFn
} from './cloudConnectorRuntime.ts'
import { CloudConnectorVault } from './cloudConnectorVault.ts'
import { HubStore } from './eventStore.ts'
import { StandaloneHubServer } from './httpServer.ts'

const tempDirs: string[] = []
const servers: CloudConnectorGatewayServer[] = []

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.stop()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function createTestHarness(fetchImpl: RuntimeFetchFn) {
  const dir = mkdtempSync(join(tmpdir(), 'botark-rhea665-'))
  tempDirs.push(dir)
  const masterKey = randomBytes(32).toString('base64url')
  const hubId = 'hub-rhea665-test'

  const store = new HubStore({
    hubId,
    dirPath: dir,
    encryptionKeyBase64Url: masterKey
  })
  const vault = new CloudConnectorVault({
    hubId,
    dirPath: dir,
    encryptionKeyBase64Url: masterKey,
    allowLoopbackEndpoints: true
  })
  const runtime = new CloudConnectorRuntime({
    store,
    vault,
    fetchImpl
  })
  const upstreamHub = new StandaloneHubServer({
    store,
    bootstrapToken: 'bootstrap-rhea665-test-token-123456',
    hubId,
    host: '127.0.0.1',
    port: 0,
    requireReplayHeaders: false
  })
  const gateway = new CloudConnectorGatewayServer({
    store,
    runtime,
    upstreamHub,
    host: '127.0.0.1',
    port: 0,
    requireReplayHeaders: false
  })
  servers.push(gateway)
  const info = await gateway.start()

  const pairUser = (ownerId: string, accountId: string) =>
    store.registerDevice({
      tenantId: 'default',
      accountId,
      ownerId,
      deviceName: `${ownerId}-web`,
      platform: 'web',
      scopes: ['sync:read', 'sync:write', 'device:manage', 'tool:invoke']
    })

  const alice = pairUser('usr_alice', 'acct_alice')
  const bob = pairUser('usr_bob', 'acct_bob')

  return { dir, masterKey, hubId, store, vault, runtime, baseUrl: info.baseUrl, alice, bob }
}

async function apiJson(
  baseUrl: string,
  path: string,
  token: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  body?: unknown
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  })
  const rawText = await res.text()
  return { status: res.status, rawText, json: JSON.parse(rawText) as Record<string, unknown> }
}

describe('RHEA-665 Gemini live models discovery, PATCH config, and real chat injection', () => {
  it('fetches real models via x-goog-api-key header (never query param) and persists cached models on saved connector', async () => {
    const secretKey = 'AIzaSyTestSecretKey_RHEA665_DO_NOT_LEAK_999'
    const capturedRequests: Array<{ url: string; headers: Headers; method?: string }> = []

    const fetchStub: RuntimeFetchFn = async (url, init) => {
      capturedRequests.push({
        url,
        headers: new Headers(init.headers),
        method: init.method
      })
      return new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-2.5-pro',
              displayName: 'Gemini 2.5 Pro',
              supportedGenerationMethods: ['generateContent'],
              thinking: true
            },
            {
              name: 'models/gemini-2.5-flash',
              displayName: 'Gemini 2.5 Flash',
              supportedGenerationMethods: ['generateContent'],
              thinking: true
            },
            {
              name: 'models/text-embedding-004',
              displayName: 'Embedding',
              supportedGenerationMethods: ['embedContent']
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }

    const { baseUrl, alice, bob } = await createTestHarness(fetchStub)

    // 1. Draft key model discovery (`POST /api/hub/v1/connectors/gemini/models`)
    const draftRes = await apiJson(
      baseUrl,
      '/api/hub/v1/connectors/gemini/models',
      alice.accessToken,
      'POST',
      {
        secret: { apiKey: secretKey },
        config: { baseUrl: 'http://127.0.0.1:19991' }
      }
    )
    expect(draftRes.status).toBe(200)
    expect(draftRes.rawText).not.toContain(secretKey)
    expect(draftRes.json['models']).toEqual([
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', thinking: true },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', thinking: true }
    ])
    expect(capturedRequests[0]!.url).toBe('http://127.0.0.1:19991/v1beta/models?pageSize=1000')
    expect(capturedRequests[0]!.url).not.toContain(secretKey)
    expect(capturedRequests[0]!.headers.get('x-goog-api-key')).toBe(secretKey)

    // 2. Enroll connector, then refresh models using SAVED key (`POST /api/hub/v1/connectors/:id/models`)
    const enrolled = await apiJson(baseUrl, '/api/hub/v1/connectors', alice.accessToken, 'POST', {
      providerId: 'gemini',
      displayName: 'Gemini Architect',
      secret: { apiKey: secretKey },
      config: {
        baseUrl: 'http://127.0.0.1:19991',
        model: 'gemini-2.5-flash',
        systemInstruction: 'Initial prompt'
      }
    })
    expect(enrolled.status).toBe(201)
    expect(enrolled.rawText).not.toContain(secretKey)
    const connectorId = (enrolled.json['connector'] as { connectorId: string }).connectorId

    const savedModelsRes = await apiJson(
      baseUrl,
      `/api/hub/v1/connectors/${connectorId}/models`,
      alice.accessToken,
      'POST',
      {}
    )
    expect(savedModelsRes.status).toBe(200)
    expect(savedModelsRes.rawText).not.toContain(secretKey)
    expect((savedModelsRes.json['models'] as unknown[]).length).toBe(2)

    // Verify cached models persisted on GET connector view
    const fetchedView = await apiJson(
      baseUrl,
      `/api/hub/v1/connectors/${connectorId}`,
      alice.accessToken,
      'GET'
    )
    expect(fetchedView.status).toBe(200)
    expect(fetchedView.rawText).not.toContain(secretKey)
    const viewConfig = (fetchedView.json['connector'] as { config: { models?: unknown[] } }).config
    expect(viewConfig.models).toHaveLength(2)

    // 3. Base URL swap without supplying new key MUST fail closed (0 outbound requests)
    const beforeCount = capturedRequests.length
    const swapRes = await apiJson(
      baseUrl,
      `/api/hub/v1/connectors/${connectorId}/models`,
      alice.accessToken,
      'POST',
      { config: { baseUrl: 'http://127.0.0.1:19999' } }
    )
    expect(swapRes.status).toBe(400)
    expect(swapRes.json['code']).toBe('INVALID_INPUT')
    expect(capturedRequests.length).toBe(beforeCount)

    // 4. Cross-account ACL rejection
    const bobRes = await apiJson(
      baseUrl,
      `/api/hub/v1/connectors/${connectorId}/models`,
      bob.accessToken,
      'POST',
      {}
    )
    expect(bobRes.status).toBe(403)
  })

  it('returns structured 401/403/429/network error codes with ZERO API key leakage even if upstream echoes key', async () => {
    const secretKey = 'AIzaSyEchoedSecretKey_MustNeverAppearInErrors_777'
    let mode: '401' | '403' | '429' | 'network' = '401'

    const fetchStub: RuntimeFetchFn = async () => {
      if (mode === 'network') {
        throw new Error(`connect ECONNREFUSED with leaked ${secretKey}`)
      }
      const status = Number(mode)
      return new Response(
        JSON.stringify({ error: { message: `Invalid key ${secretKey}` } }),
        { status, headers: { 'Content-Type': 'application/json' } }
      )
    }

    const { baseUrl, alice } = await createTestHarness(fetchStub)

    for (const [nextMode, expectedStatus, expectedCode] of [
      ['401', 401, 'UPSTREAM_HTTP_401'],
      ['403', 403, 'UPSTREAM_HTTP_403'],
      ['429', 429, 'UPSTREAM_HTTP_429'],
      ['network', 502, 'UPSTREAM_UNAVAILABLE']
    ] as const) {
      mode = nextMode
      const res = await apiJson(
        baseUrl,
        '/api/hub/v1/connectors/gemini/models',
        alice.accessToken,
        'POST',
        { secret: { apiKey: secretKey }, config: { baseUrl: 'http://127.0.0.1:19992' } }
      )
      expect(res.status).toBe(expectedStatus)
      expect(res.json['code']).toBe(expectedCode)
      expect(res.rawText).not.toContain(secretKey)
    }
  })

  it('PATCH /config preserves saved API key, persists 0600 encrypted vault, and injects model + systemInstruction + grounding + thinking + multi-turn history into real Gemini requests', async () => {
    const secretKey = 'AIzaSyRealChatInjectionKey_RHEA665_888'
    const upstreamCalls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []

    const fetchStub: RuntimeFetchFn = async (url, init) => {
      const headers = new Headers(init.headers)
      const parsedBody = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      upstreamCalls.push({ url, headers, body: parsedBody })

      const sse = [
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  { text: 'Checking constraints.', thought: true },
                  { text: 'Confirmed with custom system instruction.' }
                ]
              },
              finishReason: 'STOP'
            }
          ],
          usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 12, totalTokenCount: 37 }
        })}\n\n`
      ].join('')

      return new Response(sse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      })
    }

    const { dir, masterKey, hubId, baseUrl, alice, bob } = await createTestHarness(fetchStub)

    const enrolled = await apiJson(baseUrl, '/api/hub/v1/connectors', alice.accessToken, 'POST', {
      providerId: 'gemini',
      botId: 'bot_gemini_alpha',
      displayName: 'Gemini Alpha',
      secret: { apiKey: secretKey },
      config: {
        baseUrl: 'http://127.0.0.1:19993',
        model: 'gemini-2.5-flash',
        systemInstruction: 'Old instruction',
        enableSearchGrounding: false,
        showThinking: false
      }
    })
    expect(enrolled.status).toBe(201)
    const initialConn = enrolled.json['connector'] as {
      connectorId: string
      keyFingerprint: string
      keyVersion: number
    }

    // PATCH config WITHOUT re-sending API key
    const patched = await apiJson(
      baseUrl,
      `/api/hub/v1/connectors/${initialConn.connectorId}/config`,
      alice.accessToken,
      'PATCH',
      {
        displayName: 'Gemini Pro Reviewer',
        config: {
          model: 'gemini-2.5-pro',
          systemInstruction: 'You are a strict security reviewer. Reply in 1 line.',
          enableSearchGrounding: true,
          showThinking: true
        }
      }
    )
    expect(patched.status).toBe(200)
    expect(patched.rawText).not.toContain(secretKey)
    const updatedConn = patched.json['connector'] as {
      alias: string
      keyFingerprint: string
      keyVersion: number
      config: {
        model: string
        systemInstruction: string
        enableSearchGrounding: boolean
        showThinking: boolean
      }
    }
    expect(updatedConn.alias).toBe('Gemini Pro Reviewer')
    expect(updatedConn.keyFingerprint).toBe(initialConn.keyFingerprint)
    expect(updatedConn.keyVersion).toBe(initialConn.keyVersion)
    expect(updatedConn.config.model).toBe('gemini-2.5-pro')
    expect(updatedConn.config.systemInstruction).toBe(
      'You are a strict security reviewer. Reply in 1 line.'
    )
    expect(updatedConn.config.enableSearchGrounding).toBe(true)
    expect(updatedConn.config.showThinking).toBe(true)

    // Verify 0600 file permissions and persistence across vault reload
    const vaultFile = join(dir, 'connectors-vault.json')
    expect(statSync(vaultFile).mode & 0o777).toBe(0o600)
    const reloadedVault = new CloudConnectorVault({
      hubId,
      dirPath: dir,
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: true
    })
    const reloadedView = reloadedVault.getConnectorView(
      { tenantId: 'default', ownerId: 'usr_alice', accountId: 'acct_alice' },
      initialConn.connectorId
    )
    expect(reloadedView.config.model).toBe('gemini-2.5-pro')
    expect(reloadedView.config.systemInstruction).toBe(
      'You are a strict security reviewer. Reply in 1 line.'
    )

    // Cross-account PATCH denied
    const bobPatch = await apiJson(
      baseUrl,
      `/api/hub/v1/connectors/${initialConn.connectorId}/config`,
      bob.accessToken,
      'PATCH',
      { config: { model: 'gemini-2.5-flash' } }
    )
    expect(bobPatch.status).toBe(403)

    // BaseUrl change without key denied
    const swapBase = await apiJson(
      baseUrl,
      `/api/hub/v1/connectors/${initialConn.connectorId}/config`,
      alice.accessToken,
      'PATCH',
      { config: { baseUrl: 'http://127.0.0.1:19998' } }
    )
    expect(swapBase.status).toBe(400)

    // Create DM conversation & run 2 turns to verify actual upstream request injection + multi-turn history
    const convRes = await apiJson(baseUrl, '/api/hub/v1/conversations', alice.accessToken, 'POST', {
      kind: 'dm',
      title: 'Gemini Pro Reviewer',
      participants: [
        { participantId: 'usr_alice', kind: 'human', role: 'owner', displayName: 'Alice' },
        {
          participantId: `${hubId}::gemini::acct_alice::bot_gemini_alpha`,
          kind: 'bot',
          role: 'bot',
          displayName: 'Gemini Pro Reviewer',
          platformId: 'gemini',
          accountId: 'acct_alice',
          route: { hubId, providerId: 'gemini', accountId: 'acct_alice', botId: 'bot_gemini_alpha' }
        }
      ]
    })
    expect(convRes.status).toBe(201)
    const convId = (convRes.json['data'] as { conversationId: string }).conversationId

    // Turn 1
    await apiJson(
      baseUrl,
      `/api/hub/v1/conversations/${convId}/messages`,
      alice.accessToken,
      'POST',
      { text: 'Turn 1: Audit auth boundary.' }
    )
    const run1 = await apiJson(baseUrl, '/api/hub/v1/connector-runs', alice.accessToken, 'POST', {
      action: 'execute',
      connectorId: initialConn.connectorId,
      providerId: 'gemini',
      accountId: 'acct_alice',
      botId: 'bot_gemini_alpha',
      conversationId: convId,
      prompt: 'Turn 1: Audit auth boundary.'
    })
    expect(run1.status).toBe(202)
    expect(run1.rawText).not.toContain(secretKey)
    expect(run1.json['model']).toBe('gemini-2.5-pro')
    expect(run1.json['thought']).toBe('Checking constraints.')

    const call1 = upstreamCalls[0]!
    expect(call1.url).toBe('http://127.0.0.1:19993/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse')
    expect(call1.headers.get('x-goog-api-key')).toBe(secretKey)
    expect(call1.body['systemInstruction']).toEqual({
      parts: [{ text: 'You are a strict security reviewer. Reply in 1 line.' }]
    })
    expect(call1.body['tools']).toEqual([{ google_search: {} }])
    expect(call1.body['generationConfig']).toMatchObject({
      thinkingConfig: { includeThoughts: true }
    })

    // Turn 2: verify prior user + model turns are included in multi-turn `contents`
    await apiJson(
      baseUrl,
      `/api/hub/v1/conversations/${convId}/messages`,
      alice.accessToken,
      'POST',
      { text: 'Turn 2: Follow-up question.' }
    )
    const run2 = await apiJson(baseUrl, '/api/hub/v1/connector-runs', alice.accessToken, 'POST', {
      action: 'execute',
      connectorId: initialConn.connectorId,
      providerId: 'gemini',
      accountId: 'acct_alice',
      botId: 'bot_gemini_alpha',
      conversationId: convId,
      prompt: 'Turn 2: Follow-up question.'
    })
    expect(run2.status).toBe(202)
    const call2Contents = upstreamCalls[1]!.body['contents'] as Array<{
      role: string
      parts: Array<{ text?: string }>
    }>
    expect(call2Contents.map((c) => c.role)).toEqual(['user', 'model', 'user'])
    expect(call2Contents[0]!.parts[0]!.text).toBe('Turn 1: Audit auth boundary.')
    expect(call2Contents[1]!.parts[0]!.text).toBe('Confirmed with custom system instruction.')
    expect(call2Contents[2]!.parts[0]!.text).toBe('Turn 2: Follow-up question.')
  })

  it('prevents duplicate creation via Idempotency-Key, auto-creates persisted DM conversations, supports two independent Bots on the same Gemini key with thinkingLevel=low and distinct systemInstruction, and handles Qwen/Doubao models endpoints', async () => {
    const sharedKey = 'AIzaSySharedKeyForTwoBots_RHEA665_555'
    const capturedBodies: Array<{ url: string; body: Record<string, unknown> }> = []

    const fetchStub: RuntimeFetchFn = async (url, init) => {
      const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      capturedBodies.push({ url, body })
      if (url.includes('/v1beta/models?')) {
        return new Response(
          JSON.stringify({
            models: [
              {
                name: 'models/gemini-4-helium',
                displayName: 'Gemini 4 Helium',
                supportedGenerationMethods: ['generateContent'],
                thinking: true
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.includes(':streamGenerateContent')) {
        const sysText =
          ((body['systemInstruction'] as { parts?: Array<{ text?: string }> } | undefined)
            ?.parts?.[0]?.text) ?? ''
        const sse = `data: ${JSON.stringify({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: `Reply(${sysText})` }] },
              finishReason: 'STOP'
            }
          ]
        })}\n\n`
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }

    const { baseUrl, alice } = await createTestHarness(fetchStub)

    // 1. Idempotent creation prevents duplicates on double-submit
    const first = await apiJson(baseUrl, '/api/hub/v1/connectors', alice.accessToken, 'POST', {
      providerId: 'gemini',
      displayName: 'Helium Bot A',
      idempotencyKey: 'idem-bot-a',
      secret: { apiKey: sharedKey },
      config: {
        baseUrl: 'http://127.0.0.1:19995',
        model: 'gemini-4-helium',
        systemInstruction: 'ROLE_A',
        showThinking: true,
        thinkingLevel: 'low'
      }
    })
    expect(first.status).toBe(201)
    const connA = first.json['connector'] as { connectorId: string; botId: string }
    const convA = first.json['conversationId'] as string
    expect(convA).toBeTruthy()

    const retrySameIdem = await apiJson(baseUrl, '/api/hub/v1/connectors', alice.accessToken, 'POST', {
      providerId: 'gemini',
      displayName: 'Helium Bot A',
      idempotencyKey: 'idem-bot-a',
      secret: { apiKey: sharedKey },
      config: {
        baseUrl: 'http://127.0.0.1:19995',
        model: 'gemini-4-helium',
        systemInstruction: 'ROLE_A',
        showThinking: true,
        thinkingLevel: 'low'
      }
    })
    expect(retrySameIdem.status).toBe(201)
    expect((retrySameIdem.json['connector'] as { connectorId: string }).connectorId).toBe(
      connA.connectorId
    )
    expect(retrySameIdem.json['conversationId']).toBe(convA)

    // 2. Create a SECOND independent Bot with the SAME API key & distinct systemInstruction
    const second = await apiJson(baseUrl, '/api/hub/v1/connectors', alice.accessToken, 'POST', {
      providerId: 'gemini',
      displayName: 'Helium Bot B',
      idempotencyKey: 'idem-bot-b',
      secret: { apiKey: sharedKey },
      config: {
        baseUrl: 'http://127.0.0.1:19995',
        model: 'gemini-4-helium',
        systemInstruction: 'ROLE_B',
        showThinking: false,
        thinkingLevel: 'medium'
      }
    })
    expect(second.status).toBe(201)
    const connB = second.json['connector'] as { connectorId: string; botId: string }
    const convB = second.json['conversationId'] as string
    expect(connB.connectorId).not.toBe(connA.connectorId)
    expect(convB).not.toBe(convA)

    // Both DM conversations appear immediately in previews (no missing Bot in sidebar!)
    const previewsRes = await apiJson(
      baseUrl,
      '/api/hub/v1/conversations/previews',
      alice.accessToken,
      'GET'
    )
    const previewIds = (previewsRes.json['previews'] as Array<{ conversationId: string }>).map(
      (p) => p.conversationId
    )
    expect(previewIds).toContain(convA)
    expect(previewIds).toContain(convB)

    // Execute both Bots independently and verify distinct systemInstruction + thinkingLevel + isolated history
    const runA = await apiJson(baseUrl, '/api/hub/v1/connector-runs', alice.accessToken, 'POST', {
      action: 'execute',
      connectorId: connA.connectorId,
      providerId: 'gemini',
      accountId: 'acct_alice',
      botId: connA.botId,
      conversationId: convA,
      prompt: 'Secret token ALPHA_ONLY'
    })
    expect(runA.status).toBe(202)
    expect(runA.json['finalText']).toBe('Reply(ROLE_A)')

    const runB = await apiJson(baseUrl, '/api/hub/v1/connector-runs', alice.accessToken, 'POST', {
      action: 'execute',
      connectorId: connB.connectorId,
      providerId: 'gemini',
      accountId: 'acct_alice',
      botId: connB.botId,
      conversationId: convB,
      prompt: 'Hello B'
    })
    expect(runB.status).toBe(202)
    expect(runB.json['finalText']).toBe('Reply(ROLE_B)')

    const geminiCalls = capturedBodies.filter((c) => c.url.includes(':streamGenerateContent'))
    expect(geminiCalls).toHaveLength(2)
    expect(geminiCalls[0]!.url).toContain('/models/gemini-4-helium:streamGenerateContent')
    expect(geminiCalls[0]!.body['generationConfig']).toMatchObject({
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'LOW' }
    })
    expect(geminiCalls[1]!.body['generationConfig']).toMatchObject({
      thinkingConfig: { thinkingLevel: 'MEDIUM' }
    })
    // Context isolation: Bot B's contents NEVER contain Bot A's conversation message
    expect(JSON.stringify(geminiCalls[1]!.body['contents'])).not.toContain('ALPHA_ONLY')
  })
})
