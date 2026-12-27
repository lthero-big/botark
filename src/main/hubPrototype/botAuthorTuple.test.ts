import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { formatBotRouteKey, type BotRouteTuple } from '../../shared/hub/types.ts'
import type { RequestContext } from './contract.ts'
import { HubStore } from './eventStore.ts'
import { StandaloneHubServer } from './httpServer.ts'
import { generateMasterKeyBase64Url } from './security.ts'
import { CloudConnectorVault } from './cloudConnectorVault.ts'
import { CloudConnectorRuntime } from './cloudConnectorRuntime.ts'

async function startSimpleGeminiStub(replyText: string): Promise<{
  baseUrl: string
  close: () => Promise<void>
}> {
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    for await (const _chunk of req) {
      // drain
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        candidates: [
          {
            content: { parts: [{ text: replyText }] },
            finishReason: 'STOP'
          }
        ]
      })}\n\n`
    )
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind stub')
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.()
        server.close((err) => (err ? reject(err) : resolve()))
      })
  }
}

describe('RHEA-674 Defect 3 — Server-side Bot Author 4-Tuple & Anti-Spoofing', () => {
  let tmpDir: string
  let store: HubStore
  let vault: CloudConnectorVault
  let runtime: CloudConnectorRuntime
  let geminiStub: { baseUrl: string; close: () => Promise<void> }

  const hubId = 'hub-rhea674-author'
  const tenantId = 'tenant-rhea674'
  const ownerCtx: RequestContext = {
    tenantId,
    accountId: 'acct-owner',
    actorId: 'usr-owner',
    deviceId: 'dev-owner-1'
  }
  const botARoute: BotRouteTuple = {
    hubId,
    providerId: 'gemini',
    accountId: 'acct-owner',
    botId: 'gemini-alpha'
  }

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'botark-rhea674-author-'))
    const key = generateMasterKeyBase64Url()
    store = new HubStore({ hubId, dirPath: tmpDir, encryptionKeyBase64Url: key })
    vault = new CloudConnectorVault({
      hubId,
      dirPath: tmpDir,
      encryptionKeyBase64Url: key,
      allowLoopbackEndpoints: true
    })
    geminiStub = await startSimpleGeminiStub('**核验完成**：43 * 12 = 516')

    store.setAccountCollaborationPolicy(ownerCtx, {
      accountAlias: 'Owner',
      providerId: 'gemini',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-qa'
    })
    store.registerBot(ownerCtx, {
      providerId: 'gemini',
      botId: botARoute.botId,
      displayName: 'Gemini Alpha',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['analysis'],
      acceptsDelegation: true
    })
    vault.enrollConnector(
      { tenantId, accountId: 'acct-owner', ownerId: 'usr-owner', deviceId: 'dev-owner-1' },
      {
        providerId: 'gemini',
        accountId: 'acct-owner',
        botId: botARoute.botId,
        alias: 'Gemini Alpha',
        config: { baseUrl: geminiStub.baseUrl, model: 'gemini-2.5-flash' },
        secret: { apiKey: 'AIzaSy_TestAuthorKey_123456' }
      }
    )
    runtime = new CloudConnectorRuntime({ store, vault })
  })

  afterEach(async () => {
    await geminiStub.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('persists real Bot author 4-tuple (authorKind=bot, authorId, authorDisplayName, authorRoute) on cloud connector run replies', async () => {
    const dm = store.createConversation(ownerCtx, {
      kind: 'dm',
      title: 'Gemini Alpha',
      participants: [
        { participantId: 'usr-owner', kind: 'human', role: 'owner', displayName: 'Owner' },
        {
          participantId: formatBotRouteKey(botARoute),
          kind: 'bot',
          role: 'bot',
          displayName: 'Gemini Alpha',
          platformId: 'gemini',
          accountId: 'acct-owner',
          route: botARoute
        }
      ]
    })
    const convId = dm.data.conversationId
    store.postMessage(ownerCtx, { conversationId: convId, text: '算一下 43 * 12' })

    const result = await runtime.executeConnectorRun(ownerCtx, {
      providerId: 'gemini',
      accountId: 'acct-owner',
      botId: botARoute.botId,
      conversationId: convId,
      prompt: '算一下 43 * 12'
    })

    expect(result.state).toBe('completed')
    const snap = store.getConversationSnapshot(ownerCtx, convId)
    const botMsg = snap.messages.find((m) => m.messageId === result.messageId)
    expect(botMsg).toBeDefined()
    expect(botMsg?.authorKind).toBe('bot')
    expect(botMsg?.authorId).toBe(formatBotRouteKey(botARoute))
    expect((botMsg as unknown as { authorDisplayName?: string })?.authorDisplayName).toBe('Gemini Alpha')
    expect((botMsg as unknown as { authorRoute?: BotRouteTuple })?.authorRoute).toEqual(botARoute)
  })

  it('forbids external HTTP callers from spoofing botAuthor / authorKind / authorId on POST /messages', async () => {
    const server = new StandaloneHubServer({
      store,
      bootstrapToken: 'bootstrap-rhea674-secret',
      requireReplayHeaders: false
    })
    const info = await server.start()
    try {
      const reg = store.registerDevice({
        tenantId,
        accountId: 'acct-owner',
        ownerId: 'usr-owner',
        deviceName: 'Web-QA',
        platform: 'web',
        scopes: ['sync:read', 'sync:write']
      })
      const dm = store.createConversation(ownerCtx, {
        kind: 'dm',
        title: 'Spoof Guard DM',
        participants: [
          { participantId: 'usr-owner', kind: 'human', role: 'owner', displayName: 'Owner' },
          {
            participantId: formatBotRouteKey(botARoute),
            kind: 'bot',
            role: 'bot',
            displayName: 'Gemini Alpha',
            platformId: 'gemini',
            accountId: 'acct-owner',
            route: botARoute
          }
        ]
      })

      const res = await fetch(`${info.baseUrl}/api/hub/v1/conversations/${dm.data.conversationId}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${reg.accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          text: '试图伪造 Bot 身份发消息',
          authorKind: 'bot',
          authorId: formatBotRouteKey(botARoute),
          botAuthor: {
            authorId: formatBotRouteKey(botARoute),
            authorKind: 'bot',
            authorDisplayName: 'Fake Bot',
            authorRoute: botARoute
          }
        })
      })
      expect(res.status).toBe(201)
      const json = (await res.json()) as { data: { authorKind: string; authorId: string } }
      expect(json.data.authorKind).toBe('human')
      expect(json.data.authorId).toBe('usr-owner')
    } finally {
      await server.stop()
    }
  })
})
