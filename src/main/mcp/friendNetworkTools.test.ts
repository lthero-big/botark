import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AUTONOMOUS_FRIEND_TOOL_NAMES } from '../../shared/botDelegation/parallelBatch.ts'
import { formatBotRouteKey, type BotRouteTuple } from '../../shared/hub/types.ts'
import { AutonomousDelegationToolsEngine } from '../hubPrototype/autonomousDelegationTools.ts'
import { CloudConnectorVault } from '../hubPrototype/cloudConnectorVault.ts'
import type { RequestContext } from '../hubPrototype/contract.ts'
import { HubStore } from '../hubPrototype/eventStore.ts'
import { generateMasterKeyBase64Url } from '../hubPrototype/security.ts'
import {
  FriendNetworkMcpTokenRegistry,
  startFriendNetworkMcpServer,
  type RunningFriendNetworkMcpServer
} from './friendNetworkTools.ts'

async function callMcpJsonRpc(
  url: string,
  token: string | null,
  body: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(body)
  })
  const text = await res.text()
  return { status: res.status, json: JSON.parse(text) as Record<string, unknown> }
}

describe('FriendNetworkMcpServer — Codex Autonomous MCP Tool Calling E2E (RHEA-656)', () => {
  let tmpDir: string
  let store: HubStore
  let vault: CloudConnectorVault
  let engine: AutonomousDelegationToolsEngine
  let mcpServer: RunningFriendNetworkMcpServer
  let tokenRegistry: FriendNetworkMcpTokenRegistry
  let upstreamServer: Server
  let upstreamBaseUrl: string
  let barrierArrivals = 0
  let releaseBarrier: (() => void) | null = null

  const hubId = 'hub-mcp-656'
  const tenantId = 'tenant-mcp-656'
  const ownerCtx: RequestContext = {
    tenantId,
    accountId: 'acct-owner',
    actorId: 'user-owner',
    deviceId: 'dev-codex-mcp'
  }
  const partnerCtx: RequestContext = {
    tenantId,
    accountId: 'acct-partner',
    actorId: 'user-partner',
    deviceId: 'dev-partner'
  }
  const isolatedCtx: RequestContext = {
    tenantId,
    accountId: 'acct-isolated',
    actorId: 'user-isolated',
    deviceId: 'dev-isolated'
  }

  const codexRoute: BotRouteTuple = { hubId, providerId: 'dot', accountId: 'acct-owner', botId: 'codex' }
  const geminiRoute: BotRouteTuple = { hubId, providerId: 'gemini', accountId: 'acct-owner', botId: 'gemini' }
  const qwenRoute: BotRouteTuple = { hubId, providerId: 'qwen', accountId: 'acct-partner', botId: 'partner-qwen' }
  const isolatedRoute: BotRouteTuple = { hubId, providerId: 'gemini', accountId: 'acct-isolated', botId: 'secret-bot' }

  const codexBearerToken = 'mcp_codex_live_token_rhea656'
  let codexDmConversationId = ''

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'botark-mcp-656-'))
    const masterKey = generateMasterKeyBase64Url()
    store = new HubStore({
      hubId,
      dirPath: tmpDir,
      encryptionKeyBase64Url: masterKey
    })
    vault = new CloudConnectorVault({
      hubId,
      dirPath: tmpDir,
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: true
    })

    barrierArrivals = 0
    let barrierPromise = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })

    upstreamServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
      const url = req.url ?? '/'

      barrierArrivals += 1
      if (barrierArrivals >= 2) releaseBarrier?.()
      if (url.includes(':streamGenerateContent') || url === '/qwen') {
        await barrierPromise
      }

      if (url.includes(':streamGenerateContent')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'Gemini MCP 并行回答：推荐双阶段容器滚动部署。' }] }, finishReason: 'STOP' }]
          })}\n\n`
        )
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'Partner Qwen MCP 并行回答：建议配合只读探针与自动回滚。' } }]
        })
      )
    })
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = upstreamServer.address()
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind upstream server')
    upstreamBaseUrl = `http://127.0.0.1:${addr.port}`

    store.setAccountCollaborationPolicy(ownerCtx, {
      accountAlias: 'Owner',
      providerId: 'dot',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-mcp'
    })
    store.setAccountCollaborationPolicy(partnerCtx, {
      accountAlias: 'Partner',
      providerId: 'qwen',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-mcp'
    })
    store.setAccountCollaborationPolicy(isolatedCtx, {
      accountAlias: 'Isolated',
      providerId: 'gemini',
      collaborationMode: 'isolated_account'
    })

    store.registerBot(ownerCtx, {
      providerId: codexRoute.providerId,
      botId: codexRoute.botId,
      displayName: 'Codex',
      locality: 'desktop_local_node',
      executionNodeId: 'node-owner-mac',
      onlineStatus: 'online',
      capabilities: ['coding'],
      acceptsDelegation: false
    })
    store.registerBot(ownerCtx, {
      providerId: geminiRoute.providerId,
      botId: geminiRoute.botId,
      displayName: 'Gemini',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['search', 'analysis'],
      acceptsDelegation: true
    })
    store.registerBot(partnerCtx, {
      providerId: qwenRoute.providerId,
      botId: qwenRoute.botId,
      displayName: 'Partner Qwen',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['coding', 'analysis'],
      acceptsDelegation: true
    })
    store.registerBot(isolatedCtx, {
      providerId: isolatedRoute.providerId,
      botId: isolatedRoute.botId,
      displayName: 'Secret Isolated',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['search'],
      acceptsDelegation: true
    })

    vault.enrollConnector(
      { tenantId, accountId: 'acct-owner', ownerId: 'user-owner', deviceId: 'dev-codex-mcp' },
      {
        providerId: 'gemini',
        accountId: 'acct-owner',
        botId: 'gemini',
        alias: 'Gemini',
        config: { baseUrl: upstreamBaseUrl, model: 'gemini-2.5-flash' },
        secret: { apiKey: 'AIzaSy_McpGeminiKey_001' }
      }
    )
    vault.enrollConnector(
      { tenantId, accountId: 'acct-partner', ownerId: 'user-partner', deviceId: 'dev-partner' },
      {
        providerId: 'qwen',
        accountId: 'acct-partner',
        botId: 'partner-qwen',
        alias: 'Partner Qwen',
        config: { region: 'cn', model: 'qwen-plus', loopbackEndpointOverride: `${upstreamBaseUrl}/qwen` },
        secret: { apiKey: 'sk-McpQwenKey_002' }
      }
    )

    const conv = store.createConversation(ownerCtx, {
      kind: 'dm',
      title: 'Codex DM',
      participants: [
        { participantId: 'user-owner', kind: 'human', role: 'owner', displayName: 'Owner' },
        { participantId: formatBotRouteKey(codexRoute), kind: 'bot', role: 'member', displayName: 'Codex', route: codexRoute }
      ]
    })
    codexDmConversationId = conv.data.conversationId

    engine = new AutonomousDelegationToolsEngine({ store, vault })
    engine.grantScopedTrustLease(ownerCtx, {
      callerRoute: codexRoute,
      targetRoute: geminiRoute,
      conversationId: codexDmConversationId
    })
    engine.grantScopedTrustLease(ownerCtx, {
      callerRoute: codexRoute,
      targetRoute: qwenRoute,
      conversationId: codexDmConversationId
    })

    tokenRegistry = new FriendNetworkMcpTokenRegistry()
    tokenRegistry.registerToken(codexBearerToken, {
      tokenId: 'tok-codex-1',
      ctx: ownerCtx,
      callerRoute: codexRoute,
      callerDisplayName: 'Codex',
      defaultSourceConversationId: codexDmConversationId,
      verifiedHumanTurnTrigger: true
    })

    mcpServer = await startFriendNetworkMcpServer({
      engine,
      authenticate: (headers) => tokenRegistry.authenticateHeaders(headers)
    })
  })

  afterEach(async () => {
    await mcpServer?.close()
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()))
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('rejects unauthenticated and revoked callers fail-closed and exposes all 6 botark.friends.* tools over Streamable HTTP', async () => {
    const unauth = await callMcpJsonRpc(mcpServer.mcpUrl, null, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {}
    })
    expect(unauth.status).toBe(401)

    const listRes = await callMcpJsonRpc(mcpServer.mcpUrl, codexBearerToken, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {}
    })
    expect(listRes.status).toBe(200)
    const tools = ((listRes.json.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
      (t) => t.name
    )
    expect(tools).toEqual(Object.values(AUTONOMOUS_FRIEND_TOOL_NAMES))

    // Revoke token -> immediate 403 TOKEN_REVOKED
    tokenRegistry.revokeToken('tok-codex-1')
    const revokedRes = await callMcpJsonRpc(mcpServer.mcpUrl, codexBearerToken, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
      params: {}
    })
    expect(revokedRes.status).toBe(403)
    expect(revokedRes.json.errorCode).toBe('TOKEN_REVOKED')
  })

  it('executes full Codex MCP discover -> true parallel delegate_parallel -> get_batch_status loop', async () => {
    // 1. Codex calls botark.friends.discover
    const discoverRes = await callMcpJsonRpc(mcpServer.mcpUrl, codexBearerToken, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: AUTONOMOUS_FRIEND_TOOL_NAMES.discover, arguments: {} }
    })
    expect(discoverRes.status).toBe(200)
    const discoverContent = JSON.parse(
      ((discoverRes.json.result as { content: Array<{ text: string }> }).content[0]!.text)
    ) as { ok: boolean; data: { friends: Array<{ route: BotRouteTuple }> } }
    expect(discoverContent.ok).toBe(true)
    const botIds = discoverContent.data.friends.map((f) => f.route.botId)
    expect(botIds).toEqual(['gemini', 'partner-qwen'])
    expect(botIds).not.toContain('secret-bot')

    // 2. Codex calls botark.friends.delegate_parallel (both targets hit the 2-party concurrency barrier!)
    const delegateRes = await callMcpJsonRpc(mcpServer.mcpUrl, codexBearerToken, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: AUTONOMOUS_FRIEND_TOOL_NAMES.delegateParallel,
        arguments: {
          instruction: '请对比容器化与 systemd 部署方案',
          targets: [
            { taskId: 'mcp-g', targetRoute: geminiRoute },
            { taskId: 'mcp-q', targetRoute: qwenRoute }
          ]
        }
      }
    })
    expect(delegateRes.status).toBe(200)
    const delegatePayload = JSON.parse(
      ((delegateRes.json.result as { content: Array<{ text: string }> }).content[0]!.text)
    ) as { ok: boolean; data: { batchId: string; status: string; completedCount: number; synthesisContext: string } }
    expect(delegatePayload.ok).toBe(true)
    expect(barrierArrivals).toBe(2)
    expect(delegatePayload.data.status).toBe('completed')
    expect(delegatePayload.data.completedCount).toBe(2)
    expect(delegatePayload.data.synthesisContext).toContain('Gemini MCP 并行回答')
    expect(delegatePayload.data.synthesisContext).toContain('Partner Qwen MCP 并行回答')

    // 3. Codex queries batch status via botark.friends.get_batch_status
    const statusRes = await callMcpJsonRpc(mcpServer.mcpUrl, codexBearerToken, {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: AUTONOMOUS_FRIEND_TOOL_NAMES.getBatchStatus,
        arguments: { batchId: delegatePayload.data.batchId }
      }
    })
    expect(statusRes.status).toBe(200)
    const statusPayload = JSON.parse(
      ((statusRes.json.result as { content: Array<{ text: string }> }).content[0]!.text)
    ) as { ok: boolean; data: { batchId: string; status: string } }
    expect(statusPayload.ok).toBe(true)
    expect(statusPayload.data.batchId).toBe(delegatePayload.data.batchId)
    expect(statusPayload.data.status).toBe('completed')
  })
})
