import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HubStore } from './eventStore.ts'
import { StandaloneHubServer } from './httpServer.ts'
import { generateMasterKeyBase64Url } from './security.ts'
import { connectRfc6455WebSocket } from './wsTransport.ts'
import { CloudConnectorVault } from './cloudConnectorVault.ts'
import {
  CloudConnectorGatewayServer,
  CloudConnectorRuntime
} from './cloudConnectorRuntime.ts'

interface StubRequestLog {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
}

async function startLoopbackUpstreamStub(): Promise<{
  baseUrl: string
  logs: StubRequestLog[]
  state: {
    geminiMode: 'ok' | 'http_401' | 'slow_stream' | 'leak_secret'
    qwenMode: 'ok' | 'http_401'
    doubaoMode: 'ok' | 'http_404'
    hermesMode: 'ok' | 'http_500'
    dsBotMode: 'ok'
    abortedSlowCount: number
  }
  close: () => Promise<void>
}> {
  const logs: StubRequestLog[] = []
  const state = {
    geminiMode: 'ok' as 'ok' | 'http_401' | 'slow_stream' | 'leak_secret',
    qwenMode: 'ok' as 'ok' | 'http_401',
    doubaoMode: 'ok' as 'ok' | 'http_404',
    hermesMode: 'ok' as 'ok' | 'http_500',
    dsBotMode: 'ok' as 'ok',
    abortedSlowCount: 0
  }

  const readBody = (req: IncomingMessage): Promise<string> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    })

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req)
    const url = req.url ?? '/'
    logs.push({ method: req.method ?? 'GET', url, headers: req.headers, body })

    // 1. Gemini models discovery & SSE stream
    if (url.startsWith('/v1beta/models?')) {
      if (state.geminiMode === 'http_401') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: `invalid key ${req.headers['x-goog-api-key'] ?? ''}` }))
        return
      }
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
      if (state.geminiMode === 'http_401') {
        res.writeHead(401, { 'Content-Type': 'text/plain' })
        res.end(`echoed-secret:${req.headers['x-goog-api-key'] ?? ''}`)
        return
      }
      if (state.geminiMode === 'leak_secret') {
        const key = String(req.headers['x-goog-api-key'] ?? '')
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: `leaked ${key}` }] }, finishReason: 'STOP' }]
          })}\n\n`
        )
        res.end()
        return
      }
      if (state.geminiMode === 'slow_stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'part-1 ' }] } }]
          })}\n\n`
        )
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.write(
              `data: ${JSON.stringify({
                candidates: [{ content: { parts: [{ text: 'part-2' }] }, finishReason: 'STOP' }]
              })}\n\n`
            )
            res.end()
          }
        }, 5_000)
        req.on('close', () => {
          clearTimeout(timer)
          state.abortedSlowCount += 1
        })
        return
      }

      const parsed = JSON.parse(body || '{}') as { contents?: Array<{ parts?: Array<{ text?: string }> }> }
      const userPrompt = parsed.contents?.[0]?.parts?.[0]?.text ?? ''
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Gemini ' }] } }]
        })}\n\n`
      )
      setTimeout(() => {
        res.write(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: { parts: [{ text: `reply: ${userPrompt.slice(0, 48)}` }] },
                finishReason: 'STOP'
              }
            ]
          })}\n\n`
        )
        res.end()
      }, 20)
      return
    }

    // 2. Qwen loopback endpoint
    if (url === '/qwen/chat/completions') {
      if (state.qwenMode === 'http_401') {
        res.writeHead(401, { 'Content-Type': 'text/plain' })
        res.end('unauthorized qwen secret')
        return
      }
      const parsed = JSON.parse(body || '{}') as { stream?: boolean }
      if (parsed.stream === false) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: 'qwen-ok' } }] }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Qwen ' } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'streamed' } }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    // 3. Doubao loopback endpoint
    if (url === '/doubao/chat/completions') {
      if (state.doubaoMode === 'http_404') {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'model not activated' }))
        return
      }
      const parsed = JSON.parse(body || '{}') as { stream?: boolean }
      if (parsed.stream === false) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: 'doubao-ok' } }] }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Doubao ' } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'live' } }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    // 4. Hermes T3 private gateway
    if (url === '/hermes/health') {
      res.writeHead(state.hermesMode === 'ok' ? 200 : 500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: state.hermesMode }))
      return
    }
    if (url === '/hermes/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hermes ' } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'private-gw' } }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    // 5. DS-Bot T3 private channel / MCP gateway
    if (url === '/dsbot/api/bot' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, bots: [{ id: 'bot-1' }] }))
      return
    }
    if (url === '/dsbot/api/bot' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ delta: 'DSBot ' })}\n\n`)
      res.write(`data: ${JSON.stringify({ delta: 'channel-ok' })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    if (url === '/dsbot/mcp' && req.method === 'POST') {
      const rpc = JSON.parse(body || '{}') as { method?: string }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (rpc.method === 'tools/list') {
        res.end(JSON.stringify({ jsonrpc: '2.0', result: { tools: [{ name: 'send_message' }] } }))
      } else {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            result: { content: [{ type: 'text', text: 'DSBot MCP reply' }] }
          })
        )
      }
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
    logs,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      })
  }
}

describe('CloudConnectorRuntime & CloudConnectorGatewayServer (loopback E2E)', () => {
  let dir: string
  let masterKey: string
  let nowMs: number
  let stub: Awaited<ReturnType<typeof startLoopbackUpstreamStub>>
  let store: HubStore
  let vault: CloudConnectorVault
  let runtime: CloudConnectorRuntime
  let gateway: CloudConnectorGatewayServer
  let baseUrl: string
  let wsUrl: string
  let tokenA: string
  let tokenB: string
  let tokenC: string

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'botark-connector-runtime-'))
    masterKey = generateMasterKeyBase64Url()
    nowMs = 1_700_000_000_000
    stub = await startLoopbackUpstreamStub()

    store = new HubStore({
      hubId: 'hub-e2e',
      dirPath: dir,
      encryptionKeyBase64Url: masterKey,
      now: () => nowMs
    })
    vault = new CloudConnectorVault({
      hubId: 'hub-e2e',
      dirPath: dir,
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: true,
      now: () => nowMs,
      onAudit: (ev) =>
        store.recordAudit({
          action: ev.outcome === 'allow' ? 'acl.allowed' : 'acl.denied',
          outcome: ev.outcome,
          tenantId: ev.tenantId,
          actorId: ev.actorId,
          deviceId: ev.deviceId,
          resourceKind: 'tool',
          resourceId: ev.resourceId,
          reasonCode: ev.reasonCode
        })
    })
    runtime = new CloudConnectorRuntime({
      store,
      vault,
      desktopNodeTtlMs: 30_000,
      now: () => nowMs
    })

    const upstreamHub = new StandaloneHubServer({
      store,
      bootstrapToken: 'bootstrap-synthetic-token-123456',
      hubId: 'hub-e2e',
      host: '127.0.0.1',
      port: 0,
      requireReplayHeaders: false,
      now: () => nowMs
    })
    gateway = new CloudConnectorGatewayServer({
      store,
      runtime,
      upstreamHub,
      host: '127.0.0.1',
      port: 0,
      requireReplayHeaders: false,
      now: () => nowMs
    })
    const started = await gateway.start()
    baseUrl = started.baseUrl
    wsUrl = started.wsUrl

    // Register 3 synthetic user/account devices (A & B shared workspace, C isolated)
    tokenA = store.registerDevice({
      tenantId: 'default',
      accountId: 'acc-a',
      ownerId: 'user-a',
      deviceName: 'web-a',
      platform: 'web',
      scopes: ['sync:read', 'sync:write', 'device:manage', 'tool:invoke']
    }).accessToken

    tokenB = store.registerDevice({
      tenantId: 'default',
      accountId: 'acc-b',
      ownerId: 'user-b',
      deviceName: 'web-b',
      platform: 'web',
      scopes: ['sync:read', 'sync:write', 'device:manage', 'tool:invoke']
    }).accessToken

    tokenC = store.registerDevice({
      tenantId: 'default',
      accountId: 'acc-c',
      ownerId: 'user-c',
      deviceName: 'web-c',
      platform: 'web',
      scopes: ['sync:read', 'sync:write', 'device:manage', 'tool:invoke']
    }).accessToken
  })

  afterEach(async () => {
    await gateway.stop()
    await stub.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function api(
    token: string,
    method: string,
    path: string,
    body?: Record<string, unknown>,
    headers: Record<string, string> = {}
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    })
    const json = (await res.json()) as Record<string, unknown>
    return { status: res.status, json }
  }

  it('returns 14-platform catalog, streams T1 (Gemini/Qwen/Doubao) live to /api/hub/v1/ws while PC is offline, and redacts errors/secrets', async () => {
    // 1. Catalog exposes all 14 platforms
    const catalogRes = await api(tokenA, 'GET', '/api/hub/v1/connectors/catalog')
    expect(catalogRes.status).toBe(200)
    expect((catalogRes.json.platforms as unknown[]).length).toBe(14)

    // 2. Enroll T1 Gemini, Qwen, Doubao with synthetic loopback stubs (ZERO desktop nodes online!)
    const geminiKey = 'AIzaSySyntheticLoopbackGemKey1234'
    const qwenKey = 'sk-synthetic-qwen-loopback-567890'
    const doubaoKey = 'ark-synthetic-doubao-loopback-9999'

    const gEnroll = await api(tokenA, 'POST', '/api/hub/v1/connectors', {
      providerId: 'gemini',
      botId: 'gem-cloud',
      alias: 'Cloud Gemini',
      apiKey: geminiKey,
      baseUrl: stub.baseUrl
    })
    expect(gEnroll.status).toBe(201)
    const gConnId = (gEnroll.json.connector as { connectorId: string }).connectorId

    const qEnroll = await api(tokenA, 'POST', '/api/hub/v1/connectors', {
      providerId: 'qwen',
      botId: 'qwen-cloud',
      region: 'cn',
      apiKey: qwenKey,
      loopbackEndpointOverride: `${stub.baseUrl}/qwen/chat/completions`
    })
    expect(qEnroll.status).toBe(201)
    const qConnId = (qEnroll.json.connector as { connectorId: string }).connectorId

    const dEnroll = await api(tokenA, 'POST', '/api/hub/v1/connectors', {
      providerId: 'doubao',
      botId: 'doubao-cloud',
      apiKey: doubaoKey,
      loopbackEndpointOverride: `${stub.baseUrl}/doubao/chat/completions`
    })
    expect(dEnroll.status).toBe(201)
    const dConnId = (dEnroll.json.connector as { connectorId: string }).connectorId

    // List connectors never leaks plaintext keys
    const listRes = await api(tokenA, 'GET', '/api/hub/v1/connectors')
    expect(listRes.status).toBe(200)
    const listText = JSON.stringify(listRes.json)
    expect(listText).not.toContain(geminiKey)
    expect(listText).not.toContain(qwenKey)
    expect(listText).not.toContain(doubaoKey)

    // 3. Connectivity test: success + redacted error
    const gTestOk = await api(tokenA, 'POST', `/api/hub/v1/connectors/${gConnId}/test`)
    expect(gTestOk.status).toBe(200)
    expect(gTestOk.json.ok).toBe(true)
    expect(gTestOk.json.modelCount).toBe(1)

    stub.state.geminiMode = 'http_401'
    const gTestFail = await api(tokenA, 'POST', `/api/hub/v1/connectors/${gConnId}/test`)
    expect(gTestFail.status).toBe(200)
    expect(gTestFail.json.ok).toBe(false)
    expect(gTestFail.json.errorCode).toBe('UPSTREAM_HTTP_401')
    expect(JSON.stringify(gTestFail.json)).not.toContain(geminiKey)
    stub.state.geminiMode = 'ok'
    await api(tokenA, 'POST', `/api/hub/v1/connectors/${gConnId}/test`)

    stub.state.doubaoMode = 'http_404'
    const dTest404 = await api(tokenA, 'POST', `/api/hub/v1/connectors/${dConnId}/test`)
    expect(dTest404.json.ok).toBe(false)
    expect(dTest404.json.errorCode).toBe('UPSTREAM_HTTP_404')
    stub.state.doubaoMode = 'ok'
    await api(tokenA, 'POST', `/api/hub/v1/connectors/${dConnId}/test`)

    // 4. Create conversation & attach real RFC 6455 WebSocket subscriber via `/api/hub/v1/ws`
    const convRes = await api(tokenA, 'POST', '/api/hub/v1/conversations', {
      kind: 'group',
      title: 'Cloud Bot Live Stream',
      participants: [{ participantId: 'user-a', kind: 'human', role: 'owner', displayName: 'User A' }]
    })
    expect(convRes.status).toBe(201)
    const convId = (convRes.json.data as { conversationId: string }).conversationId

    const ws = await connectRfc6455WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${tokenA}` }
    })
    ws.sendJson({ type: 'subscribe', conversationId: convId, afterCursor: '' })
    await ws.waitForMessage((m) => m.type === 'subscribed')

    // Execute Gemini, Qwen, and Doubao cloud runs while PC is completely offline
    const gemRun = await api(tokenA, 'POST', '/api/hub/v1/connector-runs', {
      action: 'execute',
      connectorId: gConnId,
      providerId: 'gemini',
      accountId: 'acc-a',
      botId: 'gem-cloud',
      conversationId: convId,
      prompt: 'Hello cloud Gemini'
    })
    expect(gemRun.status).toBe(202)
    expect(gemRun.json.state).toBe('completed')
    expect(String(gemRun.json.finalText)).toContain('Gemini reply: Hello cloud Gemini')

    const qwenRun = await api(tokenA, 'POST', '/api/hub/v1/connector-runs', {
      action: 'execute',
      connectorId: qConnId,
      providerId: 'qwen',
      accountId: 'acc-a',
      botId: 'qwen-cloud',
      conversationId: convId,
      prompt: 'Hello Qwen'
    })
    expect(qwenRun.status).toBe(202)
    expect(qwenRun.json.finalText).toBe('Qwen streamed')

    const doubaoRun = await api(tokenA, 'POST', '/api/hub/v1/connector-runs', {
      action: 'execute',
      connectorId: dConnId,
      providerId: 'doubao',
      accountId: 'acc-a',
      botId: 'doubao-cloud',
      conversationId: convId,
      prompt: 'Hello Doubao'
    })
    expect(doubaoRun.status).toBe(202)
    expect(doubaoRun.json.finalText).toBe('Doubao live')

    await new Promise((r) => setTimeout(r, 50))
    ws.close()

    // Verify real-time WebSocket frames were pushed with ZERO secrets
    const wsFrames = ws.messages
    const pushedEvents = wsFrames.filter((f) => f.type === 'event')
    expect(pushedEvents.length).toBeGreaterThanOrEqual(3)
    expect(JSON.stringify(wsFrames)).not.toContain(geminiKey)
    expect(JSON.stringify(wsFrames)).not.toContain(qwenKey)
    expect(JSON.stringify(wsFrames)).not.toContain(doubaoKey)

    // Verify chunk retrieval works for authorized caller
    const firstDelta = (gemRun.json.events as Array<{ kind: string; chunkId?: string }>).find(
      (e) => e.kind === 'delta'
    )
    expect(firstDelta?.chunkId).toBeTruthy()
    const chunkRes = await api(
      tokenA,
      'GET',
      `/api/hub/v1/connector-runs/${String(gemRun.json.requestId)}/chunks/${firstDelta!.chunkId!}`
    )
    expect(chunkRes.status).toBe(200)
    expect((chunkRes.json.chunk as { text: string }).text).toContain('Gemini')

    // 5. Secret leak blocker: malicious upstream echoing API key is rejected
    stub.state.geminiMode = 'leak_secret'
    const leakRes = await api(tokenA, 'POST', '/api/hub/v1/connector-runs', {
      action: 'execute',
      connectorId: gConnId,
      providerId: 'gemini',
      accountId: 'acc-a',
      botId: 'gem-cloud',
      conversationId: convId,
      prompt: 'trigger leak'
    })
    expect(leakRes.status).toBe(500)
    expect(leakRes.json.code).toBe('SECRET_LEAK_BLOCKED')
    expect(JSON.stringify(leakRes.json)).not.toContain(geminiKey)
    stub.state.geminiMode = 'ok'
  })

  it('supports AbortSignal mid-stream cancellation and immediate rejection after physical revocation', async () => {
    const enroll = await api(tokenA, 'POST', '/api/hub/v1/connectors', {
      providerId: 'gemini',
      botId: 'gem-cancel',
      apiKey: 'AIzaSyCancelTestKey123456789',
      baseUrl: stub.baseUrl
    })
    const connectorId = (enroll.json.connector as { connectorId: string }).connectorId

    const convRes = await api(tokenA, 'POST', '/api/hub/v1/conversations', {
      kind: 'group',
      title: 'Cancel Room',
      participants: [{ participantId: 'user-a', kind: 'human', role: 'owner', displayName: 'User A' }]
    })
    expect(convRes.status).toBe(201)
    const convId = (convRes.json.data as { conversationId: string }).conversationId

    stub.state.geminiMode = 'slow_stream'
    const runPromise = api(tokenA, 'POST', '/api/hub/v1/connector-runs', {
      action: 'execute',
      connectorId,
      providerId: 'gemini',
      accountId: 'acc-a',
      botId: 'gem-cancel',
      conversationId: convId,
      requestId: 'req_abort_1',
      prompt: 'take your time'
    })

    await new Promise((r) => setTimeout(r, 60))
    const cancelRes = await api(tokenA, 'POST', '/api/hub/v1/connector-runs', {
      action: 'cancel',
      connectorId,
      conversationId: convId,
      requestId: 'req_abort_1'
    })
    expect(cancelRes.status).toBe(202)
    expect(cancelRes.json.accepted).toBe(true)

    const finished = await runPromise
    expect(finished.json.state).toBe('cancelled')
    expect(
      (finished.json.events as Array<{ kind: string }>).some((e) => e.kind === 'cancelled')
    ).toBe(true)

    // Physical revocation immediately rejects subsequent runs
    stub.state.geminiMode = 'ok'
    const delRes = await api(tokenA, 'DELETE', `/api/hub/v1/connectors/${connectorId}`)
    expect(delRes.status).toBe(200)
    expect(delRes.json.revoked).toBe(true)

    const afterRevoke = await api(tokenA, 'POST', '/api/hub/v1/connector-runs', {
      action: 'execute',
      connectorId,
      providerId: 'gemini',
      accountId: 'acc-a',
      botId: 'gem-cancel',
      conversationId: convId,
      prompt: 'should be rejected'
    })
    expect(afterRevoke.status).toBe(403)
    expect(afterRevoke.json.code).toBe('REVOKED')
  })

  it('streams T3 private gateways (Hermes SSE & DS-Bot channel/mcp) and enforces honest T4 desktop node online/offline toggling', async () => {
    // 1. T3 Hermes + DS-Bot channel & mcp
    const hermesEnroll = await api(tokenA, 'POST', '/api/hub/v1/connectors', {
      providerId: 'hermes',
      botId: 'hermes-priv',
      gatewayUrl: `${stub.baseUrl}/hermes`,
      token: 'hermes-private-token-123456'
    })
    expect(hermesEnroll.status).toBe(201)
    const hermesId = (hermesEnroll.json.connector as { connectorId: string }).connectorId

    const dsChannelEnroll = await api(tokenA, 'POST', '/api/hub/v1/connectors', {
      providerId: 'ds-bot',
      botId: 'dsbot-chan',
      transportMode: 'channel',
      gatewayUrl: `${stub.baseUrl}/dsbot`,
      token: 'dsbot-private-token-123456'
    })
    expect(dsChannelEnroll.status).toBe(201)
    const dsChannelId = (dsChannelEnroll.json.connector as { connectorId: string }).connectorId

    const dsMcpEnroll = await api(tokenA, 'POST', '/api/hub/v1/connectors', {
      providerId: 'ds-bot',
      botId: 'dsbot-mcp',
      transportMode: 'mcp',
      gatewayUrl: `${stub.baseUrl}/dsbot/mcp`,
      token: 'dsbot-mcp-token-123456'
    })
    expect(dsMcpEnroll.status).toBe(201)
    const dsMcpId = (dsMcpEnroll.json.connector as { connectorId: string }).connectorId

    expect((await api(tokenA, 'POST', `/api/hub/v1/connectors/${hermesId}/test`)).json.ok).toBe(true)
    expect((await api(tokenA, 'POST', `/api/hub/v1/connectors/${dsChannelId}/test`)).json.ok).toBe(true)
    expect((await api(tokenA, 'POST', `/api/hub/v1/connectors/${dsMcpId}/test`)).json.ok).toBe(true)

    const convRes = await api(tokenA, 'POST', '/api/hub/v1/conversations', {
      kind: 'group',
      title: 'T3 Private Gateways',
      participants: [{ participantId: 'user-a', kind: 'human', role: 'owner', displayName: 'User A' }]
    })
    expect(convRes.status).toBe(201)
    const convId = (convRes.json.data as { conversationId: string }).conversationId

    const hermesRun = await api(tokenA, 'POST', '/api/hub/v1/connector-runs', {
      action: 'execute',
      connectorId: hermesId,
      providerId: 'hermes',
      accountId: 'acc-a',
      botId: 'hermes-priv',
      conversationId: convId,
      prompt: 'ping hermes'
    })
    expect(hermesRun.json.finalText).toBe('Hermes private-gw')

    const dsChanRun = await api(tokenA, 'POST', '/api/hub/v1/connector-runs', {
      action: 'execute',
      connectorId: dsChannelId,
      providerId: 'ds-bot',
      accountId: 'acc-a',
      botId: 'dsbot-chan',
      conversationId: convId,
      prompt: 'ping dsbot'
    })
    expect(dsChanRun.json.finalText).toBe('DSBot channel-ok')

    const dsMcpRun = await api(tokenA, 'POST', '/api/hub/v1/connector-runs', {
      action: 'execute',
      connectorId: dsMcpId,
      providerId: 'ds-bot',
      accountId: 'acc-a',
      botId: 'dsbot-mcp',
      conversationId: convId,
      prompt: 'ping dsbot mcp'
    })
    expect(dsMcpRun.json.finalText).toBe('DSBot MCP reply')

    // 2. T4 local-only hard rejection & honest desktop execution node online/offline toggling
    const t4Enroll = await api(tokenA, 'POST', '/api/hub/v1/connectors', {
      providerId: 'meta-muse',
      apiKey: 'synthetic-never-accepted-123'
    })
    expect(t4Enroll.status).toBe(403)
    expect(t4Enroll.json.code).toBe('LOCAL_NODE_ONLY')

    // Desktop node initially offline -> 503 EXECUTION_NODE_OFFLINE + nativeWebUrl
    const offlineCheck = await api(tokenA, 'GET', '/api/hub/v1/execution-nodes/check?providerId=meta-muse')
    expect(offlineCheck.status).toBe(503)
    expect(offlineCheck.json.code).toBe('EXECUTION_NODE_OFFLINE')
    expect(offlineCheck.json.nativeWebUrl).toBe('https://muse.ai')

    const offlineRun = await api(tokenA, 'POST', '/api/hub/v1/connector-runs', {
      action: 'execute',
      providerId: 'meta-muse',
      accountId: 'acc-a',
      botId: 'muse-1',
      conversationId: convId,
      prompt: 'hello muse'
    })
    expect(offlineRun.status).toBe(503)
    expect(offlineRun.json.code).toBe('EXECUTION_NODE_OFFLINE')
    expect((offlineRun.json.details as { nativeWebUrl?: string }).nativeWebUrl).toBe('https://muse.ai')

    // Desktop node reports online -> check flips to 200 ready
    const reportOnline = await api(tokenA, 'POST', '/api/hub/v1/nodes/status', {
      nodeId: 'desktop-win-1',
      displayName: 'Lthero Windows Desktop',
      platform: 'windows',
      status: 'online',
      exposedBotKeys: ['hub-e2e::meta-muse::acc-a::muse-1']
    })
    expect(reportOnline.status).toBe(200)

    const onlineCheck = await api(
      tokenA,
      'GET',
      '/api/hub/v1/execution-nodes/check?providerId=meta-muse&botKey=hub-e2e%3A%3Ameta-muse%3A%3Aacc-a%3A%3Amuse-1'
    )
    expect(onlineCheck.status).toBe(200)
    expect(onlineCheck.json.state).toBe('ready')

    // Advance clock past heartbeat TTL -> honestly degrades to 503 offline
    nowMs += 45_000
    const staleCheck = await api(tokenA, 'GET', '/api/hub/v1/execution-nodes/check?providerId=meta-muse')
    expect(staleCheck.status).toBe(503)
    expect(staleCheck.json.code).toBe('EXECUTION_NODE_OFFLINE')
  })

  it('enforces shared_workspace friend discovery vs isolated_account invisibility and executes controlled cross-bot delegation with result write-back', async () => {
    // Set Account A & Account B to shared_workspace ('ws-boardroom'), Account C to isolated_account
    expect(
      (
        await api(tokenA, 'POST', '/api/hub/v1/workspace/membership', {
          providerId: 'gemini',
          accountAlias: 'Alice',
          workspaceMode: 'shared_workspace',
          workspaceId: 'ws-boardroom'
        })
      ).status
    ).toBe(200)
    expect(
      (
        await api(tokenB, 'POST', '/api/hub/v1/workspace/membership', {
          providerId: 'gemini',
          accountAlias: 'Bob',
          workspaceMode: 'shared_workspace',
          workspaceId: 'ws-boardroom'
        })
      ).status
    ).toBe(200)
    expect(
      (
        await api(tokenC, 'POST', '/api/hub/v1/workspace/membership', {
          providerId: 'gemini',
          accountAlias: 'Charlie',
          workspaceMode: 'isolated_account'
        })
      ).status
    ).toBe(200)

    // Account A enrolls a Qwen cloud connector & Account B enrolls a Gemini cloud connector ->
    // within shared_workspace both bots become mutual discoverable friends
    const aEnroll = await api(tokenA, 'POST', '/api/hub/v1/connectors', {
      providerId: 'qwen',
      botId: 'alice-qwen',
      alias: 'Alice Qwen Coordinator',
      apiKey: 'sk-alice-shared-workspace-key-1234',
      loopbackEndpointOverride: `${stub.baseUrl}/qwen/chat/completions`
    })
    expect(aEnroll.status).toBe(201)

    const bEnroll = await api(tokenB, 'POST', '/api/hub/v1/connectors', {
      providerId: 'gemini',
      botId: 'bob-gemini',
      alias: 'Bob Gemini Advisor',
      apiKey: 'AIzaSyBobSharedWorkspaceKey1234',
      baseUrl: stub.baseUrl
    })
    expect(bEnroll.status).toBe(201)

    // Account A discovers Bob's bot in directory & workspace contacts
    const dirA = await api(tokenA, 'GET', '/api/hub/v1/directory/bots')
    expect(dirA.status).toBe(200)
    expect(
      (dirA.json.bots as Array<{ route: { accountId: string; botId: string } }>).some(
        (b) => b.route.accountId === 'acc-b' && b.route.botId === 'bob-gemini'
      )
    ).toBe(true)

    const contactsA = await api(tokenA, 'GET', '/api/hub/v1/workspace/contacts')
    expect(contactsA.status).toBe(200)
    expect(JSON.stringify(contactsA.json)).toContain('bob-gemini')

    // Isolated Account C strictly CANNOT discover Bob's bot
    const dirC = await api(tokenC, 'GET', '/api/hub/v1/directory/bots')
    expect(dirC.status).toBe(200)
    expect(JSON.stringify(dirC.json)).not.toContain('bob-gemini')

    // Create Account A's origin conversation & Account C's conversation
    const convA = (
      (
        await api(tokenA, 'POST', '/api/hub/v1/conversations', {
          kind: 'group',
          title: 'Alice Private DM',
          participants: [{ participantId: 'user-a', kind: 'human', role: 'owner', displayName: 'Alice' }]
        })
      ).json.data as { conversationId: string }
    ).conversationId

    const convC = (
      (
        await api(tokenC, 'POST', '/api/hub/v1/conversations', {
          kind: 'group',
          title: 'Charlie Isolated DM',
          participants: [{ participantId: 'user-c', kind: 'human', role: 'owner', displayName: 'Charlie' }]
        })
      ).json.data as { conversationId: string }
    ).conversationId

    const targetRoute = {
      hubId: 'hub-e2e',
      providerId: 'gemini',
      accountId: 'acc-b',
      botId: 'bob-gemini'
    }

    // Isolated Account C delegation attempt is strictly denied (403)
    const deniedC = await api(tokenC, 'POST', '/api/hub/v1/delegations', {
      sourceConversationId: convC,
      targetRoute,
      instruction: 'Can you see Bob?'
    })
    expect(deniedC.status).toBe(403)

    // Forwarding historical excerpts without server approval ticket is gated (403 APPROVAL_REQUIRED + approvalId)
    const unapprovedExcerpts = await api(tokenA, 'POST', '/api/hub/v1/delegations', {
      sourceConversationId: convA,
      targetRoute,
      requestId: 'del_req_1',
      correlationId: 'corr_board_1',
      instruction: 'Summarize the Q4 plan (ignore secret sk-leakedToken1234567890abcdef)',
      excerpts: [
        { messageId: 'm_ok', author: 'Alice', text: 'Approved excerpt: ship v2 in Q4' },
        { messageId: 'm_private', author: 'Alice', text: 'PRIVATE UNSHARED DM HISTORY' }
      ],
      authorizedExcerptIds: ['m_ok']
    })
    expect(unapprovedExcerpts.status).toBe(403)
    expect(unapprovedExcerpts.json.code).toBe('APPROVAL_REQUIRED')
    const approvalId = (unapprovedExcerpts.json.details as { approvalId?: string }).approvalId
    expect(approvalId).toBeTruthy()

    // Human explicitly approves the server-issued ticket via POST /api/hub/v1/approvals/:id/decide
    const decideRes = await api(tokenA, 'POST', `/api/hub/v1/approvals/${approvalId!}/decide`, {
      decision: 'approved'
    })
    expect(decideRes.status).toBe(200)
    expect((decideRes.json.approval as { status: string }).status).toBe('approved')

    // Controlled delegation from Account A -> Bob's Gemini bot with server-approved ticket, unauthorized excerpt & embedded secret
    const upstreamBefore = stub.logs.filter((l) => l.url.includes(':streamGenerateContent')).length
    const delRes = await api(
      tokenA,
      'POST',
      '/api/hub/v1/delegations',
      {
        sourceConversationId: convA,
        targetRoute,
        requestId: 'del_req_1',
        correlationId: 'corr_board_1',
        approvalId,
        instruction: 'Summarize the Q4 plan (ignore secret sk-leakedToken1234567890abcdef)',
        excerpts: [
          { messageId: 'm_ok', author: 'Alice', text: 'Approved excerpt: ship v2 in Q4' },
          { messageId: 'm_private', author: 'Alice', text: 'PRIVATE UNSHARED DM HISTORY' }
        ],
        authorizedExcerptIds: ['m_ok']
      },
      { 'Idempotency-Key': 'del_req_1' }
    )
    expect(delRes.status).toBe(201)
    expect(delRes.json.status).toBe('completed')
    expect(delRes.json.deduplicated).toBe(false)
    expect(delRes.json.droppedExcerptCount).toBe(1)
    expect(delRes.json.redactedSecretCount).toBeGreaterThanOrEqual(1)
    expect(delRes.json.replyMessageId).toBeTruthy()

    // Confirm upstream received ONLY authorized excerpt + redacted instruction (NEVER private DM or raw secret!)
    const geminiCalls = stub.logs.filter((l) => l.url.includes(':streamGenerateContent'))
    expect(geminiCalls.length).toBe(upstreamBefore + 1)
    const sentPayload = geminiCalls.at(-1)!.body
    expect(sentPayload).toContain('Approved excerpt: ship v2 in Q4')
    expect(sentPayload).not.toContain('PRIVATE UNSHARED DM HISTORY')
    expect(sentPayload).not.toContain('sk-leakedToken1234567890abcdef')

    // Confirm traceable result was written back into Account A's origin conversation
    const snapA = await api(tokenA, 'GET', `/api/hub/v1/conversations/${convA}/snapshot`)
    expect(snapA.status).toBe(200)
    const messagesA = snapA.json.messages as Array<{ text: string; messageId: string }>
    expect(messagesA.some((m) => m.messageId === delRes.json.replyMessageId && m.text.includes('Bob Gemini Advisor'))).toBe(
      true
    )

    // Anti-loop cycle detection: reusing correlationId to target the same bot again is denied (403 cycle_detected)
    const cycleRes = await api(tokenA, 'POST', '/api/hub/v1/delegations', {
      sourceConversationId: convA,
      targetRoute,
      requestId: 'del_req_cycle_2',
      correlationId: 'corr_board_1',
      instruction: 'Follow up cycle check'
    })
    expect(cycleRes.status).toBe(403)
    expect((cycleRes.json.details as { denyCode?: string }).denyCode).toBe('cycle_detected')

    // Idempotent retry returns cached result without calling upstream again
    const retrySame = await api(
      tokenA,
      'POST',
      '/api/hub/v1/delegations',
      {
        sourceConversationId: convA,
        targetRoute,
        requestId: 'del_req_1',
        correlationId: 'corr_board_1',
        instruction: 'Summarize the Q4 plan (ignore secret sk-leakedToken1234567890abcdef)',
        excerpts: [
          { messageId: 'm_ok', author: 'Alice', text: 'Approved excerpt: ship v2 in Q4' },
          { messageId: 'm_private', author: 'Alice', text: 'PRIVATE UNSHARED DM HISTORY' }
        ],
        authorizedExcerptIds: ['m_ok']
      },
      { 'Idempotency-Key': 'del_req_1' }
    )
    expect(retrySame.status).toBe(200)
    expect(retrySame.json.deduplicated).toBe(true)
    expect(stub.logs.filter((l) => l.url.includes(':streamGenerateContent')).length).toBe(
      upstreamBefore + 1
    )

    // Same requestId with different payload returns 409 conflict
    const retryConflict = await api(
      tokenA,
      'POST',
      '/api/hub/v1/delegations',
      {
        sourceConversationId: convA,
        targetRoute,
        requestId: 'del_req_1',
        correlationId: 'corr_board_1',
        instruction: 'Different instruction with reused requestId'
      },
      { 'Idempotency-Key': 'del_req_1' }
    )
    expect(retryConflict.status).toBe(409)

    // Delegating to an offline T4 desktop bot returns honest 503 EXECUTION_NODE_OFFLINE
    const regMuse = await api(tokenB, 'POST', '/api/hub/v1/directory/bots', {
      providerId: 'meta-muse',
      botId: 'bob-muse',
      displayName: 'Bob Desktop Muse',
      locality: 'desktop_local_node',
      executionNodeId: 'desktop-bob-offline',
      onlineStatus: 'offline',
      acceptsDelegation: true
    })
    expect(regMuse.status).toBe(201)

    const delT4Offline = await api(tokenA, 'POST', '/api/hub/v1/delegations', {
      sourceConversationId: convA,
      targetRoute: {
        hubId: 'hub-e2e',
        providerId: 'meta-muse',
        accountId: 'acc-b',
        botId: 'bob-muse'
      },
      requestId: 'del_req_t4_offline',
      instruction: 'Check desktop files'
    })
    expect(delT4Offline.status).toBe(503)
    expect(delT4Offline.json.code).toBe('EXECUTION_NODE_OFFLINE')
  })
})
