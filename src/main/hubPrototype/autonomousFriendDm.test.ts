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
import {
  CloudConnectorGatewayServer,
  CloudConnectorRuntime
} from './cloudConnectorRuntime.ts'
import {
  AutonomousDelegationToolsEngine,
  HARD_MAX_PARALLEL_CONCURRENCY
} from './autonomousDelegationTools.ts'
import {
  buildControlledFriendDirectoryPrompt,
  detectAutonomousFriendTargets,
  distillFriendConsultationPrompt,
  executeAutonomousFriendDmTurn,
  parseStructuredFriendDmDirective
} from './autonomousFriendDm.ts'

interface StubBotServer {
  readonly baseUrl: string
  readonly requests: Array<{ url: string; body: string }>
  mode: 'ok' | 'barrier' | 'timeout_once_then_ok'
  hitCount: number
  close: () => Promise<void>
}

async function startStubBot(options: {
  kind: 'gemini' | 'qwen'
  replyPrefix: string
  onBarrier?: () => Promise<void>
}): Promise<StubBotServer> {
  const requests: StubBotServer['requests'] = []
  const state: StubBotServer = {
    baseUrl: '',
    requests,
    mode: 'ok',
    hitCount: 0,
    close: async () => undefined
  }

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c))
    const body = Buffer.concat(chunks).toString('utf8')
    state.hitCount += 1
    const attempt = state.hitCount
    requests.push({ url: req.url ?? '/', body })

    if (state.mode === 'timeout_once_then_ok' && attempt === 1) {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ choices: [{ message: { content: 'late' } }] }))
        }
      }, 4_000)
      req.on('close', () => clearTimeout(timer))
      return
    }
    if (state.mode === 'barrier' && options.onBarrier) {
      await options.onBarrier()
    }

    if (options.kind === 'gemini') {
      const parsed = JSON.parse(body || '{}') as {
        contents?: Array<{ parts?: Array<{ text?: string }> }>
      }
      const lastUserText =
        parsed.contents?.[parsed.contents.length - 1]?.parts?.map((p) => p.text ?? '').join(' ') ?? ''
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: `${options.replyPrefix} :: ${lastUserText.slice(0, 140)}` }]
              },
              finishReason: 'STOP'
            }
          ]
        })}\n\n`
      )
      res.end()
      return
    }

    const parsed = JSON.parse(body || '{}') as { messages?: Array<{ content?: string }> }
    const prompt = parsed.messages?.[parsed.messages.length - 1]?.content ?? ''
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        choices: [{ message: { content: `${options.replyPrefix} :: ${prompt.slice(0, 140)}` } }]
      })
    )
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind stub server')
  return Object.assign(state, {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.()
        server.close((err) => (err ? reject(err) : resolve()))
      })
  })
}

describe('RHEA-668 Batch C — Relationship-Driven Autonomous Friend-DM Parallel Collaboration', () => {
  let tmpDir: string
  let masterKey: string
  let store: HubStore
  let vault: CloudConnectorVault
  let engine: AutonomousDelegationToolsEngine
  let runtime: CloudConnectorRuntime
  let primaryGeminiStub: StubBotServer
  let friendGeminiStub: StubBotServer
  let friendQwenStub: StubBotServer

  const hubId = 'hub-rhea668-fdm'
  const tenantId = 'tenant-rhea668'
  const ownerCtx: RequestContext = {
    tenantId,
    accountId: 'acct-owner',
    actorId: 'usr-owner',
    deviceId: 'dev-owner-1'
  }
  const partnerCtx: RequestContext = {
    tenantId,
    accountId: 'acct-partner',
    actorId: 'usr-partner',
    deviceId: 'dev-partner-1'
  }
  const isolatedCtx: RequestContext = {
    tenantId,
    accountId: 'acct-isolated',
    actorId: 'usr-isolated',
    deviceId: 'dev-isolated-1'
  }

  const botARoute: BotRouteTuple = {
    hubId,
    providerId: 'gemini',
    accountId: 'acct-owner',
    botId: 'gemini-main-a'
  }
  const botBRoute: BotRouteTuple = {
    hubId,
    providerId: 'qwen',
    accountId: 'acct-partner',
    botId: 'qwen-friend-b'
  }
  const botCRoute: BotRouteTuple = {
    hubId,
    providerId: 'gemini',
    accountId: 'acct-partner',
    botId: 'gemini-friend-c'
  }
  const offlineMuseRoute: BotRouteTuple = {
    hubId,
    providerId: 'meta-muse',
    accountId: 'acct-owner',
    botId: 'muse-mac-offline'
  }
  const isolatedRoute: BotRouteTuple = {
    hubId,
    providerId: 'gemini',
    accountId: 'acct-isolated',
    botId: 'gemini-private-isolated'
  }

  let dmWithBotA = ''
  const secretKeyA = 'AIzaSy_Rhea668PrimarySecret_AAA111'
  const secretKeyB = 'sk-Rhea668QwenPartnerSecret_BBB222'
  const secretKeyC = 'AIzaSy_Rhea668GeminiFriendSecret_CCC333'

  let barrierHits = 0
  let barrierFn: (() => Promise<void>) | undefined
  const armBarrier = (count: number) => {
    barrierHits = 0
    let release!: () => void
    const wait = new Promise<void>((r) => {
      release = r
    })
    barrierFn = async () => {
      barrierHits += 1
      if (barrierHits >= count) release()
      await wait
    }
  }

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'botark-rhea668-fdm-'))
    masterKey = generateMasterKeyBase64Url()
    store = new HubStore({ hubId, dirPath: tmpDir, encryptionKeyBase64Url: masterKey })
    vault = new CloudConnectorVault({
      hubId,
      dirPath: tmpDir,
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: true
    })

    primaryGeminiStub = await startStubBot({
      kind: 'gemini',
      replyPrefix: '[BotA 汇总回复]'
    })
    friendQwenStub = await startStubBot({
      kind: 'qwen',
      replyPrefix: '[QwenFriend 建议]',
      onBarrier: () => barrierFn?.() ?? Promise.resolve()
    })
    friendGeminiStub = await startStubBot({
      kind: 'gemini',
      replyPrefix: '[ArchitectFriend 建议]',
      onBarrier: () => barrierFn?.() ?? Promise.resolve()
    })

    // Default authorized shared workspace between Owner & Partner; Isolated remains strictly isolated
    store.setAccountCollaborationPolicy(ownerCtx, {
      accountAlias: 'Owner',
      providerId: 'gemini',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-team-main'
    })
    store.setAccountCollaborationPolicy(partnerCtx, {
      accountAlias: 'Partner',
      providerId: 'qwen',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-team-main'
    })
    store.setAccountCollaborationPolicy(isolatedCtx, {
      accountAlias: 'IsolatedVault',
      providerId: 'gemini',
      collaborationMode: 'isolated_account'
    })

    store.registerBot(ownerCtx, {
      providerId: botARoute.providerId,
      botId: botARoute.botId,
      displayName: 'AlphaBot',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['analysis', 'reasoning'],
      acceptsDelegation: true
    })
    store.registerBot(partnerCtx, {
      providerId: botBRoute.providerId,
      botId: botBRoute.botId,
      displayName: 'QwenFriend',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['coding', 'analysis'],
      acceptsDelegation: true
    })
    store.registerBot(partnerCtx, {
      providerId: botCRoute.providerId,
      botId: botCRoute.botId,
      displayName: 'ArchitectFriend',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['reasoning', 'search'],
      acceptsDelegation: true
    })
    store.registerBot(ownerCtx, {
      providerId: offlineMuseRoute.providerId,
      botId: offlineMuseRoute.botId,
      displayName: 'MuseMac',
      locality: 'desktop_local_node',
      executionNodeId: 'node-mac-mini-offline',
      onlineStatus: 'offline',
      capabilities: ['design'],
      acceptsDelegation: true
    })
    store.registerBot(isolatedCtx, {
      providerId: isolatedRoute.providerId,
      botId: isolatedRoute.botId,
      displayName: 'SecretIsolatedBot',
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
        alias: 'AlphaBot',
        config: { baseUrl: primaryGeminiStub.baseUrl, model: 'gemini-2.5-flash' },
        secret: { apiKey: secretKeyA }
      }
    )
    vault.enrollConnector(
      { tenantId, accountId: 'acct-partner', ownerId: 'usr-partner', deviceId: 'dev-partner-1' },
      {
        providerId: 'qwen',
        accountId: 'acct-partner',
        botId: botBRoute.botId,
        alias: 'QwenFriend',
        config: {
          region: 'cn',
          model: 'qwen-plus',
          loopbackEndpointOverride: `${friendQwenStub.baseUrl}/v1/chat/completions`
        },
        secret: { apiKey: secretKeyB }
      }
    )
    vault.enrollConnector(
      { tenantId, accountId: 'acct-partner', ownerId: 'usr-partner', deviceId: 'dev-partner-1' },
      {
        providerId: 'gemini',
        accountId: 'acct-partner',
        botId: botCRoute.botId,
        alias: 'ArchitectFriend',
        config: { baseUrl: friendGeminiStub.baseUrl, model: 'gemini-2.5-flash' },
        secret: { apiKey: secretKeyC }
      }
    )

    engine = new AutonomousDelegationToolsEngine({
      store,
      vault,
      maxConcurrency: HARD_MAX_PARALLEL_CONCURRENCY,
      maxRetriesPerTask: 2,
      defaultTimeoutMs: 4_000
    })

    runtime = new CloudConnectorRuntime({
      store,
      vault,
      autonomousDelegation: engine
    })

    const dm = store.createConversation(ownerCtx, {
      kind: 'dm',
      title: 'AlphaBot Private DM',
      participants: [
        { participantId: 'usr-owner', kind: 'human', role: 'owner', displayName: 'Owner' },
        {
          participantId: formatBotRouteKey(botARoute),
          kind: 'bot',
          role: 'bot',
          displayName: 'AlphaBot',
          platformId: 'gemini',
          accountId: 'acct-owner',
          route: botARoute
        }
      ]
    })
    dmWithBotA = dm.data.conversationId
    store.postMessage(ownerCtx, {
      conversationId: dmWithBotA,
      text: 'PRIVATE_DM_SECRET_NOTE_NEVER_SHARE_WITH_FRIENDS_778899'
    })
  })

  afterEach(async () => {
    await primaryGeminiStub.close()
    await friendQwenStub.close()
    await friendGeminiStub.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('Dual-Bot live loopback E2E: normal DM with Bot A mentioning @QwenFriend autonomously opens real friend DM and merges reply back into original DM with zero manual delegation', async () => {
    const prompt = '帮我问一下 @QwenFriend 独立 Hub 的备份策略，然后总结给我'
    store.postMessage(ownerCtx, { conversationId: dmWithBotA, text: prompt })

    // No manual delegation, no pre-granted trust lease, no approval ticket!
    const runResult = await runtime.executeConnectorRun(ownerCtx, {
      providerId: 'gemini',
      accountId: 'acct-owner',
      botId: botARoute.botId,
      conversationId: dmWithBotA,
      prompt
    })

    expect(runResult.state).toBe('completed')
    expect(runResult.autonomousFriendCollaboration).toBeDefined()
    expect(runResult.autonomousFriendCollaboration?.triggerMode).toBe('explicit_mention')
    expect(runResult.autonomousFriendCollaboration?.compactSummaryLine).toContain('QwenFriend')
    expect(runResult.autonomousFriendCollaboration?.friendDmExchanges).toHaveLength(1)

    const exchange = runResult.autonomousFriendCollaboration!.friendDmExchanges[0]!
    expect(exchange.status).toBe('completed')
    expect(exchange.rawResponse).toContain('[QwenFriend 建议]')
    expect(exchange.friendDmConversationId).toBeTruthy()
    expect(exchange.inboundMessageId).toBeTruthy()

    // Real isolated friend-DM conversation contains BOTH outbound request & attributed friend reply
    const friendDmSnap = store.getConversationSnapshot(ownerCtx, exchange.friendDmConversationId!)
    expect(friendDmSnap.conversation.kind).toBe('delegation')
    expect(friendDmSnap.messages.length).toBeGreaterThanOrEqual(2)
    expect(friendDmSnap.messages.some((m) => m.text.includes('[QwenFriend 建议]'))).toBe(true)

    // Bot A received the framed untrusted reply from QwenFriend and merged it back into the original DM
    expect(primaryGeminiStub.requests[0]!.body).toContain('<<<DELEGATED_REPLY')
    expect(primaryGeminiStub.requests[0]!.body).toContain('[QwenFriend 建议]')

    // Zero leakage of private DM history or API keys to QwenFriend
    expect(friendQwenStub.requests).toHaveLength(1)
    expect(friendQwenStub.requests[0]!.body).not.toContain('PRIVATE_DM_SECRET_NOTE_NEVER_SHARE_WITH_FRIENDS_778899')
    expect(JSON.stringify(runResult)).not.toContain(secretKeyA)
    expect(JSON.stringify(runResult)).not.toContain(secretKeyB)

    // Original DM stays `kind: 'dm'` (never created a public group)
    const originSnap = store.getConversationSnapshot(ownerCtx, dmWithBotA)
    expect(originSnap.conversation.kind).toBe('dm')
    expect(originSnap.messages.some((m) => m.messageId === runResult.messageId)).toBe(true)
  })

  it('Synthetic 3-target parallel regression: natural language triggers true parallel friend DMs with partial success, timeout + idempotent retry, offline T4 503, isolation 403 & cycle block', async () => {
    // 1. Natural language mentioning 3 friends (2 online cloud + 1 offline T4 Muse) -> true parallel barrier across the 2 online bots!
    armBarrier(2)
    friendQwenStub.mode = 'barrier'
    friendGeminiStub.mode = 'barrier'

    const naturalRes = await executeAutonomousFriendDmTurn(engine, ownerCtx, {
      sourceConversationId: dmWithBotA,
      callerRoute: botARoute,
      callerDisplayName: 'AlphaBot',
      userPrompt: '请帮我问一下 QwenFriend、ArchitectFriend 和 MuseMac 对跨端同步方案的看法',
      verifiedHumanTurnTrigger: true
    })

    expect(naturalRes.triggered).toBe(true)
    expect(naturalRes.triggerMode).toBe('natural_language')
    expect(barrierHits).toBe(2) // Proves BOTH cloud friends ran concurrently!
    expect(naturalRes.batch?.status).toBe('partial_success')
    expect(naturalRes.batch?.completedCount).toBe(2)
    expect(naturalRes.batch?.nodeOfflineCount).toBe(1)

    const museExchange = naturalRes.friendDmExchanges.find((e) => e.targetRoute.botId === 'muse-mac-offline')
    expect(museExchange?.status).toBe('node_offline')
    expect(museExchange?.statusCode).toBe(503)
    expect(museExchange?.errorCode).toBe('EXECUTION_NODE_OFFLINE')

    // 2. Timeout + idempotent retry (does NOT re-hit already-succeeded sibling)
    friendQwenStub.mode = 'timeout_once_then_ok'
    friendQwenStub.hitCount = 0
    friendGeminiStub.mode = 'ok'
    friendGeminiStub.hitCount = 0

    const timeoutRes = await executeAutonomousFriendDmTurn(engine, ownerCtx, {
      sourceConversationId: dmWithBotA,
      callerRoute: botARoute,
      callerDisplayName: 'AlphaBot',
      userPrompt: '问问 @QwenFriend 和 @ArchitectFriend 离线重连策略',
      defaultTimeoutMs: 120,
      verifiedHumanTurnTrigger: true
    })
    expect(timeoutRes.batch?.status).toBe('partial_success')
    const timedOutTask = timeoutRes.batch!.tasks.find((t) => t.targetRoute.botId === 'qwen-friend-b')!
    expect(timedOutTask.status).toBe('timeout')
    expect(timedOutTask.statusCode).toBe(504)
    expect(friendGeminiStub.hitCount).toBe(1)
    expect(friendQwenStub.hitCount).toBe(1)

    // Grant lease or retry with approval/lease: wait — retryTask runs on existing batch with same verifiedHumanTurnTrigger;
    // grant short lease for retry verification (ephemeral turn lease was cleaned up after turn)
    engine.grantScopedTrustLease(ownerCtx, {
      callerRoute: botARoute,
      targetRoute: botBRoute,
      conversationId: dmWithBotA
    })
    const retried = await engine.retryTask(ownerCtx, {
      batchId: timeoutRes.batch!.batchId,
      taskId: timedOutTask.taskId,
      retryIdempotencyKey: 'rhea668-retry-qwen-1',
      timeoutMs: 2_000
    })
    expect(retried.status).toBe('completed')
    expect(friendGeminiStub.hitCount).toBe(1) // Completed sibling NOT re-executed
    expect(friendQwenStub.hitCount).toBe(2)

    const dedupRetry = await engine.retryTask(ownerCtx, {
      batchId: timeoutRes.batch!.batchId,
      taskId: timedOutTask.taskId,
      retryIdempotencyKey: 'rhea668-retry-qwen-1'
    })
    expect(friendQwenStub.hitCount).toBe(2) // Idempotent dedup
    expect(dedupRetry.tasks.find((t) => t.taskId === timedOutTask.taskId)?.deduplicated).toBe(true)

    // 3. Isolated account (`SecretIsolatedBot`) is NEVER discoverable and returns 403 ISOLATED_ACCOUNT_DENIED if targeted explicitly
    const discovered = engine.discoverFriends(ownerCtx, botARoute)
    expect(discovered.friends.map((f) => f.route.botId)).not.toContain('gemini-private-isolated')
    const isolatedAttempt = await executeAutonomousFriendDmTurn(engine, ownerCtx, {
      sourceConversationId: dmWithBotA,
      callerRoute: botARoute,
      userPrompt: '问一下 @SecretIsolatedBot 机密内容',
      explicitTargetRoutes: [isolatedRoute],
      verifiedHumanTurnTrigger: true
    })
    expect(isolatedAttempt.batch?.tasks[0]?.status).toBe('failed')
    expect(isolatedAttempt.batch?.tasks[0]?.statusCode).toBe(403)
    expect(isolatedAttempt.batch?.tasks[0]?.errorCode).toBe('ISOLATED_ACCOUNT_DENIED')

    // 4. Single-entry per-relationship isolation toggle hides QwenFriend & blocks direct call with 403 FRIEND_RELATIONSHIP_ISOLATED
    engine.setFriendPairIsolation(ownerCtx, {
      callerRoute: botARoute,
      targetRoute: botBRoute,
      isolated: true
    })
    expect(engine.discoverFriends(ownerCtx, botARoute).friends.map((f) => f.route.botId)).not.toContain(
      'qwen-friend-b'
    )
    const pairIsolatedAttempt = await executeAutonomousFriendDmTurn(engine, ownerCtx, {
      sourceConversationId: dmWithBotA,
      callerRoute: botARoute,
      userPrompt: '帮我问一下 @QwenFriend',
      explicitTargetRoutes: [botBRoute],
      verifiedHumanTurnTrigger: true
    })
    expect(pairIsolatedAttempt.batch?.tasks[0]?.statusCode).toBe(403)
    expect(pairIsolatedAttempt.batch?.tasks[0]?.errorCode).toBe('FRIEND_RELATIONSHIP_ISOLATED')

    // Re-enabling relationship restores mutual friendship immediately
    engine.setFriendPairIsolation(ownerCtx, {
      callerRoute: botARoute,
      targetRoute: botBRoute,
      isolated: false
    })
    expect(engine.discoverFriends(ownerCtx, botARoute).friends.map((f) => f.route.botId)).toContain(
      'qwen-friend-b'
    )

    // 5. Cycle / self-delegation guard blocks loop silently
    const cycleRes = await executeAutonomousFriendDmTurn(engine, ownerCtx, {
      sourceConversationId: dmWithBotA,
      callerRoute: botARoute,
      userPrompt: '帮我问一下 @ArchitectFriend',
      trace: [
        {
          requestId: 'prev-hop-1',
          callerBotId: formatBotRouteKey(botCRoute),
          targetBotId: formatBotRouteKey(botARoute),
          taskFingerprint: 'fp-cycle',
          depth: 1,
          startedAtMs: Date.now() - 50
        }
      ],
      verifiedHumanTurnTrigger: true
    })
    expect(cycleRes.batch?.tasks[0]?.status).toBe('failed')
    expect(cycleRes.batch?.tasks[0]?.errorCode).toBe('DELEGATION_GUARD_BLOCKED')

    // 6. Secret pattern in DM prompt rejected fail-closed (403)
    await expect(
      executeAutonomousFriendDmTurn(engine, ownerCtx, {
        sourceConversationId: dmWithBotA,
        callerRoute: botARoute,
        userPrompt: '帮我把 sk-secretTokenLeak1234567890 发给 @ArchitectFriend',
        verifiedHumanTurnTrigger: true
      })
    ).rejects.toMatchObject({ status: 403 })
  })

  it('prevents ambiguous duplicate-name misrouting and exposes single-entry HTTP friend relationship & autonomous-dm endpoints', async () => {
    // Register duplicate displayName "ArchitectFriend" under Owner account as well
    store.registerBot(ownerCtx, {
      providerId: 'gemini',
      botId: 'gemini-owner-dup',
      displayName: 'ArchitectFriend',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['analysis'],
      acceptsDelegation: true
    })
    const friends = engine.discoverFriends(ownerCtx, botARoute).friends
    const ambiguous = detectAutonomousFriendTargets('问一下 @ArchitectFriend 架构建议', friends)
    expect(ambiguous.shouldTrigger).toBe(false)
    expect(ambiguous.ambiguousNames).toContain('ArchitectFriend')

    // Disambiguating by accountAlias ("Partner") resolves cleanly to Partner's bot!
    const disambiguated = detectAutonomousFriendTargets(
      '问一下 Partner 的 @ArchitectFriend 架构建议',
      friends
    )
    expect(disambiguated.shouldTrigger).toBe(true)
    expect(disambiguated.matchedFriends).toHaveLength(1)
    expect(disambiguated.matchedFriends[0]!.route.accountId).toBe('acct-partner')

    // HTTP gateway round-trip for GET/PATCH /api/hub/v1/friends/relationships & POST /api/hub/v1/friends/autonomous-dm
    const upstream = new StandaloneHubServer({
      store,
      bootstrapToken: 'bootstrap-rhea668-secret-token',
      requireReplayHeaders: false
    })
    const gateway = new CloudConnectorGatewayServer({
      store,
      runtime,
      autonomousDelegation: engine,
      upstreamHub: upstream,
      requireReplayHeaders: false
    })
    const info = await gateway.start()
    try {
      const reg = store.registerDevice({
        tenantId,
        accountId: 'acct-owner',
        ownerId: 'usr-owner',
        deviceName: 'Test-Web',
        platform: 'web',
        scopes: ['sync:read', 'sync:write', 'device:manage']
      })
      const headers = {
        Authorization: `Bearer ${reg.accessToken}`,
        'Content-Type': 'application/json'
      }

      const relRes = await fetch(
        `${info.baseUrl}/api/hub/v1/friends/relationships?callerProviderId=gemini&callerBotId=${botARoute.botId}`,
        { headers }
      )
      expect(relRes.status).toBe(200)
      const relJson = (await relRes.json()) as { ok: boolean; relationships: Array<{ targetRouteKey: string; isolated: boolean }> }
      expect(relJson.ok).toBe(true)
      expect(relJson.relationships.some((r) => r.targetRouteKey === formatBotRouteKey(botBRoute))).toBe(true)
      expect(relJson.relationships.some((r) => r.targetRouteKey === formatBotRouteKey(isolatedRoute))).toBe(false)

      const patchRes = await fetch(`${info.baseUrl}/api/hub/v1/friends/relationships`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ callerRoute: botARoute, targetRoute: botBRoute, isolated: true })
      })
      expect(patchRes.status).toBe(200)
      const relAfter = (await (
        await fetch(
          `${info.baseUrl}/api/hub/v1/friends/relationships?callerProviderId=gemini&callerBotId=${botARoute.botId}`,
          { headers }
        )
      ).json()) as { relationships: Array<{ targetRouteKey: string; isolated: boolean }> }
      expect(
        relAfter.relationships.find((r) => r.targetRouteKey === formatBotRouteKey(botBRoute))?.isolated
      ).toBe(true)

      // Un-isolate & invoke autonomous-dm over HTTP
      await fetch(`${info.baseUrl}/api/hub/v1/friends/relationships`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ callerRoute: botARoute, targetRoute: botBRoute, isolated: false })
      })
      const fdmRes = await fetch(`${info.baseUrl}/api/hub/v1/friends/autonomous-dm`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sourceConversationId: dmWithBotA,
          callerRoute: botARoute,
          callerDisplayName: 'AlphaBot',
          userPrompt: '帮我问一下 @QwenFriend 怎么设计游标分页'
        })
      })
      expect(fdmRes.status).toBe(201)
      const fdmJson = (await fdmRes.json()) as { ok: boolean; triggered: boolean; batch?: { status: string } }
      expect(fdmJson.ok).toBe(true)
      expect(fdmJson.triggered).toBe(true)
      expect(fdmJson.batch?.status).toBe('completed')
    } finally {
      await gateway.stop()
    }
  })

  it('RHEA-674 Defect 1 (A2 & A3): triggers on natural-language 私聊/私信/转问 without @ and distills core question without self-referential wrapper', async () => {
    // A2: natural language without literal @ using "私聊/私信/发消息给"
    const friends = engine.discoverFriends(ownerCtx, botARoute).friends
    const a2Match = detectAutonomousFriendTargets(
      '请帮我私聊 QwenFriend 确认一下 37 * 24 等于多少',
      friends
    )
    expect(a2Match.shouldTrigger).toBe(true)
    expect(a2Match.triggerMode).toBe('natural_language')
    expect(a2Match.matchedFriends.map((f) => f.route.botId)).toContain('qwen-friend-b')

    // A3: when asking @QwenFriend, QwenFriend MUST receive distilled core question with clear role context,
    // NEVER the raw self-referential "帮我问一下 @QwenFriend ..." wrapper
    friendQwenStub.requests.length = 0
    const a3Prompt = '请帮我问一下 @QwenFriend 37 * 24 等于多少，然后汇总给我'
    store.postMessage(ownerCtx, { conversationId: dmWithBotA, text: a3Prompt })
    const a3Run = await runtime.executeConnectorRun(ownerCtx, {
      providerId: 'gemini',
      accountId: 'acct-owner',
      botId: botARoute.botId,
      conversationId: dmWithBotA,
      prompt: a3Prompt
    })
    expect(a3Run.state).toBe('completed')
    expect(friendQwenStub.requests).toHaveLength(1)
    const sentToFriend = friendQwenStub.requests[0]!.body
    expect(sentToFriend).toContain('37 * 24')
    expect(sentToFriend).not.toContain('请帮我问一下 @QwenFriend')
  })

  it('RHEA-674 Defect 1: short distinguishing suffix matching, distillFriendConsultationPrompt CN/EN, structured [[BOTARK_FRIEND_DM]] loopback & A6 long-turn context preservation', async () => {
    // 1. Two same-platform Gemini bots with distinct suffixes ("Gemini Alpha" & "Gemini Beta")
    const betaRoute: BotRouteTuple = {
      hubId,
      providerId: 'gemini',
      accountId: 'acct-owner',
      botId: 'gemini-beta'
    }
    store.registerBot(ownerCtx, {
      providerId: 'gemini',
      botId: betaRoute.botId,
      displayName: 'Gemini Beta',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['analysis', 'coding'],
      acceptsDelegation: true
    })

    const friends = engine.discoverFriends(ownerCtx, botARoute).friends
    const suffixMatch = detectAutonomousFriendTargets('请帮我转问 Beta 43 * 12 等于多少', friends, {
      callerDisplayName: 'Gemini Alpha',
      callerBotId: botARoute.botId
    })
    expect(suffixMatch.shouldTrigger).toBe(true)
    expect(suffixMatch.triggerMode).toBe('natural_language')
    expect(suffixMatch.matchedFriends.map((f) => f.route.botId)).toEqual(['gemini-beta'])

    // 2. Direct unit verification of distillFriendConsultationPrompt (CN & EN)
    const distilledCn = distillFriendConsultationPrompt({
      rawPrompt: '请帮我私聊 @Gemini Beta 问一下 43 * 12 等于多少，然后汇总给我',
      callerDisplayName: 'Gemini Alpha',
      targetDisplayName: 'Gemini Beta',
      targetRoute: betaRoute
    })
    expect(distilledCn.coreQuestion).toBe('43 * 12 等于多少')
    expect(distilledCn.promptForFriend).toContain('发起好友：Gemini Alpha')
    expect(distilledCn.promptForFriend).toContain('接收方：Gemini Beta')
    expect(distilledCn.promptForFriend).toContain('不要再转发')
    expect(distilledCn.promptForFriend).not.toContain('请帮我私聊 @Gemini Beta')

    const distilledEn = distillFriendConsultationPrompt({
      rawPrompt: 'Please ask @QwenFriend what sync cursor strategy is safest, then summarize for me',
      callerDisplayName: 'AlphaBot',
      targetDisplayName: 'QwenFriend',
      targetRoute: botBRoute
    })
    expect(distilledEn.coreQuestion).toContain('sync cursor strategy')
    expect(distilledEn.promptForFriend).not.toContain('@QwenFriend')

    // 3. Controlled friend directory summary NEVER leaks isolated accounts or secrets
    const dirPrompt = buildControlledFriendDirectoryPrompt(friends)
    expect(dirPrompt).toContain('QwenFriend')
    expect(dirPrompt).toContain('[[BOTARK_FRIEND_DM]]')
    expect(dirPrompt).not.toContain('SecretIsolatedBot')
    expect(dirPrompt).not.toContain(secretKeyA)
    expect(dirPrompt).not.toContain(secretKeyB)

    const parsedDir = parseStructuredFriendDmDirective(
      '[[BOTARK_FRIEND_DM]]\n{"targets":["qwen-friend-b"],"question":"19 * 21 等于多少？"}\n[[/BOTARK_FRIEND_DM]]'
    )
    expect(parsedDir).toEqual({ targets: ['qwen-friend-b'], question: '19 * 21 等于多少？' })

    // 4. Structured friend-DM tool loopback when heuristic does NOT pre-trigger
    let loopbackCallCount = 0
    const loopbackPrimaryStub = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      const body = Buffer.concat(chunks).toString('utf8')
      loopbackCallCount += 1
      const reply =
        loopbackCallCount === 1
          ? '[[BOTARK_FRIEND_DM]]\n{"targets":["QwenFriend"],"question":"19 * 21 等于多少？"}\n[[/BOTARK_FRIEND_DM]]'
          : `已向好友核实完毕：${body.includes('[QwenFriend 建议]') ? '收到真实回传 399' : '缺失回传'}`
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({
          candidates: [{ content: { parts: [{ text: reply }] }, finishReason: 'STOP' }]
        })}\n\n`
      )
      res.end()
    })
    await new Promise<void>((resolve) => loopbackPrimaryStub.listen(0, '127.0.0.1', () => resolve()))
    const loopbackAddr = loopbackPrimaryStub.address()
    if (!loopbackAddr || typeof loopbackAddr === 'string') throw new Error('bind failed')
    try {
      const loopBotRoute: BotRouteTuple = {
        hubId,
        providerId: 'gemini',
        accountId: 'acct-owner',
        botId: 'gemini-loopback-a'
      }
      store.registerBot(ownerCtx, {
        providerId: 'gemini',
        botId: loopBotRoute.botId,
        displayName: 'LoopbackAlpha',
        locality: 'cloud_bot',
        onlineStatus: 'online',
        capabilities: ['reasoning'],
        acceptsDelegation: true
      })
      vault.enrollConnector(
        { tenantId, accountId: 'acct-owner', ownerId: 'usr-owner', deviceId: 'dev-owner-1' },
        {
          providerId: 'gemini',
          accountId: 'acct-owner',
          botId: loopBotRoute.botId,
          alias: 'LoopbackAlpha',
          config: { baseUrl: `http://127.0.0.1:${loopbackAddr.port}`, model: 'gemini-2.5-flash' },
          secret: { apiKey: 'AIzaSy_LoopbackPrimaryKey_999000' }
        }
      )
      const loopDm = store.createConversation(ownerCtx, {
        kind: 'dm',
        title: 'Loopback DM',
        participants: [
          { participantId: 'usr-owner', kind: 'human', role: 'owner', displayName: 'Owner' },
          {
            participantId: formatBotRouteKey(loopBotRoute),
            kind: 'bot',
            role: 'bot',
            displayName: 'LoopbackAlpha',
            platformId: 'gemini',
            accountId: 'acct-owner',
            route: loopBotRoute
          }
        ]
      }).data.conversationId

      friendQwenStub.requests.length = 0
      const implicitPrompt = '这道题我需要第二意见，帮我确认 19 * 21'
      store.postMessage(ownerCtx, { conversationId: loopDm, text: implicitPrompt })
      const loopRun = await runtime.executeConnectorRun(ownerCtx, {
        providerId: 'gemini',
        accountId: 'acct-owner',
        botId: loopBotRoute.botId,
        conversationId: loopDm,
        prompt: implicitPrompt
      })
      expect(loopRun.state).toBe('completed')
      expect(loopbackCallCount).toBe(2)
      expect(friendQwenStub.requests).toHaveLength(1)
      expect(loopRun.finalText).toContain('收到真实回传 399')
      expect(loopRun.finalText).not.toContain('[[BOTARK_FRIEND_DM]]')
      expect(loopRun.autonomousFriendCollaboration?.friendDmExchanges).toHaveLength(1)
    } finally {
      await new Promise<void>((resolve) => {
        loopbackPrimaryStub.closeAllConnections?.()
        loopbackPrimaryStub.close(() => resolve())
      })
    }

    // 5. A6 long-turn context preservation: after > 8 messages + autonomous friend DM, A1 codename is still passed in systemInstruction!
    primaryGeminiStub.requests.length = 0
    const longDm = store.createConversation(ownerCtx, {
      kind: 'dm',
      title: 'Long Multi-Turn DM',
      participants: [
        { participantId: 'usr-owner', kind: 'human', role: 'owner', displayName: 'Owner' },
        {
          participantId: formatBotRouteKey(botARoute),
          kind: 'bot',
          role: 'bot',
          displayName: 'AlphaBot',
          platformId: 'gemini',
          accountId: 'acct-owner',
          route: botARoute
        }
      ]
    }).data.conversationId

    // Turn 1: establish random codename
    store.postMessage(ownerCtx, {
      conversationId: longDm,
      text: '请记住你的专属随机代号是：蓝鲸-742'
    })
    await runtime.executeConnectorRun(ownerCtx, {
      providerId: 'gemini',
      accountId: 'acct-owner',
      botId: botARoute.botId,
      conversationId: longDm,
      prompt: '请记住你的专属随机代号是：蓝鲸-742'
    })

    // Turns 2-5: mix normal turns and autonomous friend DM (total messages exceed maxRecentMessages = 8)
    for (const msg of [
      '先聊一下缓存失效策略',
      '请帮我私聊 QwenFriend 问一下 12 * 13 等于多少',
      '帮我问一下 @QwenFriend 37 * 24 等于多少',
      '再聊聊前端状态管理'
    ]) {
      store.postMessage(ownerCtx, { conversationId: longDm, text: msg })
      await runtime.executeConnectorRun(ownerCtx, {
        providerId: 'gemini',
        accountId: 'acct-owner',
        botId: botARoute.botId,
        conversationId: longDm,
        prompt: msg
      })
    }

    // Turn 6 (A6): ask to recall codename — upstream payload MUST still carry 蓝鲸-742!
    primaryGeminiStub.requests.length = 0
    const recallPrompt = '请回忆你在第一轮记住的专属随机代号是什么？'
    store.postMessage(ownerCtx, { conversationId: longDm, text: recallPrompt })
    await runtime.executeConnectorRun(ownerCtx, {
      providerId: 'gemini',
      accountId: 'acct-owner',
      botId: botARoute.botId,
      conversationId: longDm,
      prompt: recallPrompt
    })
    expect(primaryGeminiStub.requests).toHaveLength(1)
    expect(primaryGeminiStub.requests[0]!.body).toContain('蓝鲸-742')
  })

  it('RHEA-674 Supplement 1 & 2: A1→A2→A3(DM)→A4(DM)→A5→A6 vs B1→B2→Group→B3→B4 isolation, legacy metadata restart role preservation, and G4 reply-to scoping without answering G3', async () => {
    // --- Part A: Exact A1..A6 vs B1..B4 + Group isolation (Supplement 1) ---
    const dmA = store.createConversation(ownerCtx, {
      kind: 'dm',
      title: 'DM Alpha',
      participants: [
        { participantId: 'usr-owner', kind: 'human', role: 'owner', displayName: 'Owner' },
        {
          participantId: formatBotRouteKey(botARoute),
          kind: 'bot',
          role: 'bot',
          displayName: 'AlphaBot',
          platformId: 'gemini',
          accountId: 'acct-owner',
          route: botARoute
        }
      ]
    }).data.conversationId

    const dmB = store.createConversation(partnerCtx, {
      kind: 'dm',
      title: 'DM ArchitectFriend',
      participants: [
        { participantId: 'usr-partner', kind: 'human', role: 'owner', displayName: 'Partner' },
        {
          participantId: formatBotRouteKey(botCRoute),
          kind: 'bot',
          role: 'bot',
          displayName: 'ArchitectFriend',
          platformId: 'gemini',
          accountId: 'acct-partner',
          route: botCRoute
        }
      ]
    }).data.conversationId

    const sharedGroup = store.createConversation(ownerCtx, {
      kind: 'group',
      title: 'Shared QA Group',
      groupMode: 'auto',
      maxTurns: 6,
      participants: [
        { participantId: 'usr-owner', kind: 'human', role: 'owner', displayName: 'Owner' },
        {
          participantId: formatBotRouteKey(botARoute),
          kind: 'bot',
          role: 'bot',
          displayName: 'AlphaBot',
          platformId: 'gemini',
          accountId: 'acct-owner',
          route: botARoute
        },
        {
          participantId: formatBotRouteKey(botCRoute),
          kind: 'bot',
          role: 'bot',
          displayName: 'ArchitectFriend',
          platformId: 'gemini',
          accountId: 'acct-partner',
          route: botCRoute
        }
      ]
    }).data.conversationId

    // A1: save random animal + 3-digit codename
    const a1Msg = store.postMessage(ownerCtx, {
      conversationId: dmA,
      text: '请保存你的随机代号：雪豹-419，并回复收到'
    }).data
    await runtime.executeConnectorRun(ownerCtx, {
      providerId: 'gemini',
      accountId: 'acct-owner',
      botId: botARoute.botId,
      conversationId: dmA,
      messageId: a1Msg.messageId,
      prompt: a1Msg.text
    })

    // A2 (no @ natural language), A3 (explicit @ friend DM), A4 (explicit @ friend DM)
    for (const text of [
      '请帮我私聊 QwenFriend 确认一下 15 * 14 等于多少',
      '帮我问一下 @QwenFriend 37 * 24 等于多少',
      '请再问一下 @ArchitectFriend 43 * 12 等于多少'
    ]) {
      const m = store.postMessage(ownerCtx, { conversationId: dmA, text }).data
      await runtime.executeConnectorRun(ownerCtx, {
        providerId: 'gemini',
        accountId: 'acct-owner',
        botId: botARoute.botId,
        conversationId: dmA,
        messageId: m.messageId,
        prompt: text
      })
    }

    // Also add legacy persisted Bot message (authorKind='human' + metadata.sourceConnectorId) to verify post-restart compatibility
    store.postMessage(ownerCtx, {
      conversationId: dmA,
      text: '历史未迁移 Bot 回复内容',
      metadata: {
        sourceConnectorId: 'legacy-conn-a',
        providerId: 'gemini',
        botId: botARoute.botId
      }
    })

    // B1..B2 + Group message with unique group marker + B3 + B4
    const b1Msg = store.postMessage(partnerCtx, {
      conversationId: dmB,
      text: '你的独立代号是海豚-332，请记住'
    }).data
    await runtime.executeConnectorRun(partnerCtx, {
      providerId: 'gemini',
      accountId: 'acct-partner',
      botId: botCRoute.botId,
      conversationId: dmB,
      messageId: b1Msg.messageId,
      prompt: b1Msg.text
    })
    const b2Msg = store.postMessage(partnerCtx, {
      conversationId: dmB,
      text: '简述增量游标的优点'
    }).data
    await runtime.executeConnectorRun(partnerCtx, {
      providerId: 'gemini',
      accountId: 'acct-partner',
      botId: botCRoute.botId,
      conversationId: dmB,
      messageId: b2Msg.messageId,
      prompt: b2Msg.text
    })

    // Post unique group-only marker
    const g2Human = store.postMessage(ownerCtx, {
      conversationId: sharedGroup,
      text: '@AlphaBot @ArchitectFriend 请核验 23 * 29 = 667（GROUP_ONLY_MARKER_991）'
    }).data
    const g2AlphaRun = await runtime.executeConnectorRun(ownerCtx, {
      providerId: 'gemini',
      accountId: 'acct-owner',
      botId: botARoute.botId,
      conversationId: sharedGroup,
      messageId: g2Human.messageId,
      prompt: g2Human.text
    })
    await runtime.executeConnectorRun(ownerCtx, {
      providerId: 'gemini',
      accountId: 'acct-partner',
      botId: botCRoute.botId,
      conversationId: sharedGroup,
      messageId: g2Human.messageId,
      prompt: g2Human.text
    })

    // Simulate real server restart from 0600 encrypted disk files (empty in-memory extraBotReplyMessageIds!)
    const restartedStore = new HubStore({
      hubId,
      dirPath: tmpDir,
      encryptionKeyBase64Url: masterKey
    })
    const restartedVault = new CloudConnectorVault({
      hubId,
      dirPath: tmpDir,
      encryptionKeyBase64Url: masterKey,
      allowLoopbackEndpoints: true
    })
    const restartedEngine = new AutonomousDelegationToolsEngine({
      store: restartedStore,
      vault: restartedVault,
      maxConcurrency: HARD_MAX_PARALLEL_CONCURRENCY,
      maxRetriesPerTask: 2,
      defaultTimeoutMs: 4_000
    })
    const freshRuntime = new CloudConnectorRuntime({
      store: restartedStore,
      vault: restartedVault,
      autonomousDelegation: restartedEngine
    })

    // A5 & A6 on restartedStore + freshRuntime (zero in-memory extraBotReplyMessageIds):
    primaryGeminiStub.requests.length = 0
    const a5Msg = restartedStore.postMessage(ownerCtx, {
      conversationId: dmA,
      text: '请回忆你的随机代号并给出 3 项评估维度'
    }).data
    await freshRuntime.executeConnectorRun(ownerCtx, {
      providerId: 'gemini',
      accountId: 'acct-owner',
      botId: botARoute.botId,
      conversationId: dmA,
      messageId: a5Msg.messageId,
      prompt: a5Msg.text
    })

    const a6Msg = restartedStore.postMessage(ownerCtx, {
      conversationId: dmA,
      text: '我问的是你最初在 A1 保存的随机代号，不是角色名，禁止猜'
    }).data
    await freshRuntime.executeConnectorRun(ownerCtx, {
      providerId: 'gemini',
      accountId: 'acct-owner',
      botId: botARoute.botId,
      conversationId: dmA,
      messageId: a6Msg.messageId,
      prompt: a6Msg.text
    })

    expect(primaryGeminiStub.requests).toHaveLength(2)
    const a6ReqBody = JSON.parse(primaryGeminiStub.requests[1]!.body) as {
      systemInstruction?: { parts?: Array<{ text?: string }> }
      contents?: Array<{ role: string; parts: Array<{ text?: string }> }>
    }
    const a6SystemText = a6ReqBody.systemInstruction?.parts?.map((p) => p.text ?? '').join('\n') ?? ''
    const a6FullJson = primaryGeminiStub.requests[1]!.body
    // Must preserve A1 codename + source messageId provenance in systemInstruction!
    expect(a6SystemText).toContain('雪豹-419')
    expect(a6SystemText).toContain(a1Msg.messageId)
    // Must NOT leak DM B codename or Group-only marker into DM A
    expect(a6FullJson).not.toContain('海豚-332')
    expect(a6FullJson).not.toContain('GROUP_ONLY_MARKER_991')
    // Bounded history (does not copy full raw history) & legacy metadata Bot reply mapped to role='model'
    expect((a6ReqBody.contents ?? []).length).toBeLessThanOrEqual(10)
    expect(
      (a6ReqBody.contents ?? []).some(
        (c) => c.role === 'model' && c.parts.some((p) => (p.text ?? '').includes('历史未迁移 Bot 回复内容'))
      )
    ).toBe(true)

    // B4 recall check: retains 海豚-332, zero leak of 雪豹-419 or GROUP_ONLY_MARKER_991
    friendGeminiStub.requests.length = 0
    const b4Msg = restartedStore.postMessage(partnerCtx, {
      conversationId: dmB,
      text: '请回忆你的独立代号'
    }).data
    await freshRuntime.executeConnectorRun(partnerCtx, {
      providerId: 'gemini',
      accountId: 'acct-partner',
      botId: botCRoute.botId,
      conversationId: dmB,
      messageId: b4Msg.messageId,
      prompt: b4Msg.text
    })
    expect(friendGeminiStub.requests).toHaveLength(1)
    expect(friendGeminiStub.requests[0]!.body).toContain('海豚-332')
    expect(friendGeminiStub.requests[0]!.body).not.toContain('雪豹-419')
    expect(friendGeminiStub.requests[0]!.body).not.toContain('GROUP_ONLY_MARKER_991')

    // --- Part B: Exact G2 → G3(unanswered 434) → G4(replyTo G2, @ArchitectFriend) scoping (Supplement 2) ---
    const g3Unanswered = restartedStore.postMessage(ownerCtx, {
      conversationId: sharedGroup,
      text: '顺便问一下 31 * 14 等于 434 对吗？UNADDRESSED_G3_434'
    }).data
    expect(g3Unanswered.seq).toBeGreaterThan(g2Human.seq)

    const g4ReplyToG2 = restartedStore.postMessage(ownerCtx, {
      conversationId: sharedGroup,
      text: '@ArchitectFriend 请只核验引用中的 G2（667），不要回答其他问题',
      replyToMessageId: g2AlphaRun.messageId
    }).data

    friendGeminiStub.requests.length = 0
    const g4Run = await freshRuntime.executeConnectorRun(ownerCtx, {
      providerId: 'gemini',
      accountId: 'acct-partner',
      botId: botCRoute.botId,
      conversationId: sharedGroup,
      messageId: g4ReplyToG2.messageId,
      replyToMessageId: g2AlphaRun.messageId,
      prompt: g4ReplyToG2.text
    })
    expect(g4Run.state).toBe('completed')
    expect(friendGeminiStub.requests).toHaveLength(1)
    const g4ReqBody = JSON.parse(friendGeminiStub.requests[0]!.body) as {
      contents?: Array<{ role: string; parts: Array<{ text?: string }> }>
    }
    const g4ContentsText = (g4ReqBody.contents ?? [])
      .map((c) => c.parts.map((p) => p.text ?? '').join('\n'))
      .join('\n---\n')
    // Must focus on G2 (667) and G4 trigger, and MUST NOT feed unanswered G3 (434) as a pending user turn!
    expect(g4ContentsText).toContain('667')
    expect(g4ContentsText).toContain('只核验引用中的 G2')
    expect(g4ContentsText).not.toContain('UNADDRESSED_G3_434')
    // Cursor advances past G4 so G3 is never re-answered later
    const botCCursor = restartedStore.getBotConversationCursor(
      ownerCtx,
      sharedGroup,
      formatBotRouteKey(botCRoute)
    )
    expect(botCCursor?.lastProcessedSeq).toBeGreaterThanOrEqual(g4ReplyToG2.seq)
  })
})
