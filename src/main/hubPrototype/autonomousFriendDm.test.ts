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
  detectAutonomousFriendTargets,
  executeAutonomousFriendDmTurn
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
    const key = generateMasterKeyBase64Url()
    store = new HubStore({ hubId, dirPath: tmpDir, encryptionKeyBase64Url: key })
    vault = new CloudConnectorVault({
      hubId,
      dirPath: tmpDir,
      encryptionKeyBase64Url: key,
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
})
