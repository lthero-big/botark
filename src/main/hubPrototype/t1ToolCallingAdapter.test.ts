import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AUTONOMOUS_FRIEND_TOOL_NAMES, toFunctionToolAlias } from '../../shared/botDelegation/parallelBatch.ts'
import { formatBotRouteKey, type BotRouteTuple } from '../../shared/hub/types.ts'
import { AutonomousDelegationToolsEngine } from './autonomousDelegationTools.ts'
import { CloudConnectorError, CloudConnectorVault } from './cloudConnectorVault.ts'
import type { RequestContext } from './contract.ts'
import { HubStore } from './eventStore.ts'
import { generateMasterKeyBase64Url } from './security.ts'
import {
  assertSupportsNativeFunctionCalling,
  inspectPlatformAutonomousToolCalling,
  runGeminiAutonomousToolLoop,
  runOpenAiCompatAutonomousToolLoop
} from './t1ToolCallingAdapter.ts'

describe('T1 Native Function/Tool Calling Loop & Honest Unsupported Rejection (RHEA-656)', () => {
  let tmpDir: string
  let store: HubStore
  let vault: CloudConnectorVault
  let engine: AutonomousDelegationToolsEngine
  let stubServer: Server
  let stubBaseUrl: string
  let geminiRound = 0
  let qwenRound = 0
  let doubaoRound = 0

  const hubId = 'hub-t1-tool-656'
  const tenantId = 'tenant-t1-656'
  const ownerCtx: RequestContext = {
    tenantId,
    accountId: 'acct-owner',
    actorId: 'user-owner',
    deviceId: 'dev-1'
  }

  const geminiMainRoute: BotRouteTuple = { hubId, providerId: 'gemini', accountId: 'acct-owner', botId: 'gemini-main' }
  const qwenFriendRoute: BotRouteTuple = { hubId, providerId: 'qwen', accountId: 'acct-owner', botId: 'qwen-friend' }
  const doubaoFriendRoute: BotRouteTuple = { hubId, providerId: 'doubao', accountId: 'acct-owner', botId: 'doubao-friend' }
  let convId = ''

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'botark-t1-tool-'))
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

    geminiRound = 0
    qwenRound = 0
    doubaoRound = 0

    stubServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>
      const url = req.url ?? '/'

      // Gemini generateContent tool-calling stub
      if (url.includes(':generateContent')) {
        geminiRound += 1
        if (geminiRound === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [{ functionCall: { name: toFunctionToolAlias(AUTONOMOUS_FRIEND_TOOL_NAMES.discover), args: {} } }]
                  }
                }
              ]
            })
          )
          return
        }
        if (geminiRound === 2) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: {
                          name: toFunctionToolAlias(AUTONOMOUS_FRIEND_TOOL_NAMES.delegateParallel),
                          args: {
                            instruction: '请给出一句并发架构建议',
                            targets: [
                              { taskId: 'g-qwen', targetRoute: qwenFriendRoute },
                              { taskId: 'g-doubao', targetRoute: doubaoFriendRoute }
                            ]
                          }
                        }
                      }
                    ]
                  }
                }
              ]
            })
          )
          return
        }
        const contents = (body.contents as Array<{ parts?: Array<{ functionResponse?: { response?: { data?: { completedCount?: number } } } }> }>) ?? []
        const lastPart = contents[contents.length - 1]?.parts?.[0]?.functionResponse?.response
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      text: `Gemini 自然汇总：已完成 ${lastPart?.data?.completedCount ?? 0} 位好友的并行意见收集。`
                    }
                  ]
                }
              }
            ]
          })
        )
        return
      }

      // Qwen OpenAI-compatible tool-calling stub
      if (url === '/qwen-primary') {
        qwenRound += 1
        if (qwenRound === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_qwen_1',
                        type: 'function',
                        function: {
                          name: toFunctionToolAlias(AUTONOMOUS_FRIEND_TOOL_NAMES.discover),
                          arguments: JSON.stringify({ onlyOnline: true })
                        }
                      }
                    ]
                  }
                }
              ]
            })
          )
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Qwen 汇总：已发现授权好友并准备好并行咨询。' } }]
          })
        )
        return
      }

      // Doubao OpenAI-compatible tool-calling stub
      if (url === '/doubao-primary') {
        doubaoRound += 1
        if (doubaoRound === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_doubao_1',
                        type: 'function',
                        function: {
                          name: toFunctionToolAlias(AUTONOMOUS_FRIEND_TOOL_NAMES.discover),
                          arguments: '{}'
                        }
                      }
                    ]
                  }
                }
              ]
            })
          )
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Doubao 汇总：已通过原生工具发现好友列表。' } }]
          })
        )
        return
      }

      // Target friend replies (isolated runs)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: `来自 ${url} 的独立并行意见` } }] }))
    })

    await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = stubServer.address()
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind stub server')
    stubBaseUrl = `http://127.0.0.1:${addr.port}`

    store.setAccountCollaborationPolicy(ownerCtx, {
      accountAlias: 'Owner',
      providerId: 'gemini',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-t1'
    })
    for (const [route, name] of [
      [geminiMainRoute, 'Gemini'],
      [qwenFriendRoute, 'Qwen'],
      [doubaoFriendRoute, 'Doubao']
    ] as const) {
      store.registerBot(ownerCtx, {
        providerId: route.providerId,
        botId: route.botId,
        displayName: name,
        locality: 'cloud_bot',
        onlineStatus: 'online',
        capabilities: ['analysis'],
        acceptsDelegation: true
      })
    }

    vault.enrollConnector(
      { tenantId, accountId: 'acct-owner', ownerId: 'user-owner', deviceId: 'dev-1' },
      {
        providerId: 'qwen',
        accountId: 'acct-owner',
        botId: 'qwen-friend',
        alias: 'Qwen',
        config: { region: 'cn', model: 'qwen-plus', loopbackEndpointOverride: `${stubBaseUrl}/qwen-friend` },
        secret: { apiKey: 'sk-qwen-friend-key' }
      }
    )
    vault.enrollConnector(
      { tenantId, accountId: 'acct-owner', ownerId: 'user-owner', deviceId: 'dev-1' },
      {
        providerId: 'doubao',
        accountId: 'acct-owner',
        botId: 'doubao-friend',
        alias: 'Doubao',
        config: { model: 'doubao-1-5-pro-32k', loopbackEndpointOverride: `${stubBaseUrl}/doubao-friend` },
        secret: { apiKey: 'sk-doubao-friend-key' }
      }
    )

    const conv = store.createConversation(ownerCtx, {
      kind: 'dm',
      title: 'T1 Primary DM',
      participants: [
        { participantId: 'user-owner', kind: 'human', role: 'owner', displayName: 'Owner' },
        { participantId: formatBotRouteKey(geminiMainRoute), kind: 'bot', role: 'member', displayName: 'Gemini', route: geminiMainRoute }
      ]
    })
    convId = conv.data.conversationId

    engine = new AutonomousDelegationToolsEngine({ store, vault })
    engine.grantScopedTrustLease(ownerCtx, {
      callerRoute: geminiMainRoute,
      targetRoute: qwenFriendRoute,
      conversationId: convId
    })
    engine.grantScopedTrustLease(ownerCtx, {
      callerRoute: geminiMainRoute,
      targetRoute: doubaoFriendRoute,
      conversationId: convId
    })
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => stubServer.close(() => resolve()))
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('runs real Gemini functionCall -> delegate_parallel -> functionResponse synthesis loop', async () => {
    const result = await runGeminiAutonomousToolLoop({
      endpoint: { baseUrl: stubBaseUrl, apiKey: 'AIzaSy_GeminiLoopTest' },
      model: 'gemini-2.5-flash',
      userPrompt: '帮我问问 Qwen 和 Doubao 并发架构建议',
      engine,
      ctx: ownerCtx,
      callerRoute: geminiMainRoute,
      sourceConversationId: convId,
      verifiedHumanTurnTrigger: true
    })

    expect(result.providerId).toBe('gemini')
    expect(result.rounds).toBe(3)
    expect(result.toolCalls.map((c) => c.canonicalToolName)).toEqual([
      AUTONOMOUS_FRIEND_TOOL_NAMES.discover,
      AUTONOMOUS_FRIEND_TOOL_NAMES.delegateParallel
    ])
    expect(result.batches).toHaveLength(1)
    expect(result.batches[0]?.completedCount).toBe(2)
    expect(result.finalText).toContain('已完成 2 位好友的并行意见收集')
  })

  it('runs real OpenAI-compatible tool_calls -> role=tool loop for Qwen and Doubao', async () => {
    const qwenResult = await runOpenAiCompatAutonomousToolLoop({
      providerId: 'qwen',
      qwenEndpoint: { region: 'cn', apiKey: 'sk-qwen-primary', loopbackEndpointOverride: `${stubBaseUrl}/qwen-primary` },
      model: 'qwen-plus',
      userPrompt: '看看有哪些在线好友',
      engine,
      ctx: ownerCtx,
      callerRoute: qwenFriendRoute,
      sourceConversationId: convId,
      verifiedHumanTurnTrigger: true
    })
    expect(qwenResult.rounds).toBe(2)
    expect(qwenResult.toolCalls[0]?.canonicalToolName).toBe(AUTONOMOUS_FRIEND_TOOL_NAMES.discover)
    expect(qwenResult.finalText).toContain('Qwen 汇总')

    const doubaoResult = await runOpenAiCompatAutonomousToolLoop({
      providerId: 'doubao',
      doubaoEndpoint: { apiKey: 'sk-doubao-primary', loopbackEndpointOverride: `${stubBaseUrl}/doubao-primary` },
      model: 'doubao-1-5-pro-32k',
      userPrompt: '列出好友',
      engine,
      ctx: ownerCtx,
      callerRoute: doubaoFriendRoute,
      sourceConversationId: convId,
      verifiedHumanTurnTrigger: true
    })
    expect(doubaoResult.rounds).toBe(2)
    expect(doubaoResult.toolCalls[0]?.canonicalToolName).toBe(AUTONOMOUS_FRIEND_TOOL_NAMES.discover)
    expect(doubaoResult.finalText).toContain('Doubao 汇总')
  })

  it('honestly rejects unsupported platforms without faking execution', () => {
    for (const id of ['meta-muse', 'gemini-web', 'antigravity', 'hark', 'cue', 'ds-bot', 'today', 'orca'] as const) {
      const check = inspectPlatformAutonomousToolCalling(id)
      expect(check.mode).toBe('unsupported')
      expect(check.supported).toBe(false)
      expect(() => assertSupportsNativeFunctionCalling(id)).toThrowError(CloudConnectorError)
    }

    // MCP-native platforms (`dot`, `grok`, `hermes`) are supported via MCP, not host-side T1 function calling
    for (const id of ['dot', 'grok', 'hermes'] as const) {
      const check = inspectPlatformAutonomousToolCalling(id)
      expect(check.mode).toBe('mcp_native')
      expect(check.supported).toBe(true)
    }
  })
})
