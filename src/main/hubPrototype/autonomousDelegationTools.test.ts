import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BotRouteTuple } from '../../shared/hub/types.ts'
import { formatBotRouteKey } from '../../shared/hub/types.ts'
import type { RequestContext } from './contract.ts'
import { HubStore } from './eventStore.ts'
import { generateMasterKeyBase64Url } from './security.ts'
import { CloudConnectorError, CloudConnectorVault } from './cloudConnectorVault.ts'
import {
  AutonomousDelegationToolsEngine,
  HARD_MAX_PARALLEL_CONCURRENCY
} from './autonomousDelegationTools.ts'

interface SyntheticBotServer {
  readonly baseUrl: string
  readonly requests: Array<{ url: string; body: string; headers: IncomingMessage['headers'] }>
  mode: 'ok' | 'barrier' | 'timeout_once_then_ok' | 'slow_hang'
  hitCount: number
  close: () => Promise<void>
}

async function startSyntheticLoopbackBot(options: {
  kind: 'gemini' | 'qwen'
  replyPrefix: string
  onBarrierArrival?: () => Promise<void>
  delayMs?: number
}): Promise<SyntheticBotServer> {
  const requests: SyntheticBotServer['requests'] = []
  const ctrl: SyntheticBotServer = {
    baseUrl: '',
    requests,
    mode: 'ok',
    hitCount: 0,
    close: async () => undefined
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
    ctrl.hitCount += 1
    const attemptHit = ctrl.hitCount
    requests.push({ url, body, headers: req.headers })

    if (ctrl.mode === 'slow_hang' || (ctrl.mode === 'timeout_once_then_ok' && attemptHit === 1)) {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ choices: [{ message: { content: 'too-late' } }] }))
        }
      }, 5_000)
      req.on('close', () => clearTimeout(timer))
      return
    }

    if (ctrl.mode === 'barrier' && options.onBarrierArrival) {
      await options.onBarrierArrival()
    }

    if (options.delayMs) {
      await new Promise((r) => setTimeout(r, options.delayMs))
    }

    if (options.kind === 'gemini') {
      const parsed = JSON.parse(body || '{}') as { contents?: Array<{ parts?: Array<{ text?: string }> }> }
      const prompt = parsed.contents?.[0]?.parts?.[0]?.text ?? ''
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: `${options.replyPrefix}: ${prompt.slice(0, 80)}` }] },
              finishReason: 'STOP'
            }
          ]
        })}\n\n`
      )
      res.end()
      return
    }

    const parsed = JSON.parse(body || '{}') as { messages?: Array<{ content?: string }> }
    const prompt = parsed.messages?.[0]?.content ?? ''
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        choices: [{ message: { content: `${options.replyPrefix}: ${prompt.slice(0, 80)}` } }]
      })
    )
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind synthetic bot server')

  return Object.assign(ctrl, {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.()
        server.close((err) => (err ? reject(err) : resolve()))
      })
  })
}

describe('AutonomousDelegationToolsEngine — Dual-Bot True Parallel E2E & Security Matrix (RHEA-656)', () => {
  let tmpDir: string
  let store: HubStore
  let vault: CloudConnectorVault
  let engine: AutonomousDelegationToolsEngine
  let geminiBotServer: SyntheticBotServer
  let partnerQwenServer: SyntheticBotServer

  const hubId = 'hub-rhea656-lab'
  const tenantId = 'tenant-rhea656'
  const ownerCtx: RequestContext = {
    tenantId,
    accountId: 'acct-owner',
    actorId: 'user-owner',
    deviceId: 'dev-owner-1'
  }
  const partnerCtx: RequestContext = {
    tenantId,
    accountId: 'acct-partner',
    actorId: 'user-partner',
    deviceId: 'dev-partner-1'
  }
  const isolatedCtx: RequestContext = {
    tenantId,
    accountId: 'acct-isolated',
    actorId: 'user-isolated',
    deviceId: 'dev-isolated-1'
  }

  const codexRoute: BotRouteTuple = {
    hubId,
    providerId: 'dot',
    accountId: 'acct-owner',
    botId: 'codex-main'
  }
  const geminiRoute: BotRouteTuple = {
    hubId,
    providerId: 'gemini',
    accountId: 'acct-owner',
    botId: 'gemini-cloud'
  }
  const partnerQwenRoute: BotRouteTuple = {
    hubId,
    providerId: 'qwen',
    accountId: 'acct-partner',
    botId: 'qwen-partner'
  }
  const offlineMuseRoute: BotRouteTuple = {
    hubId,
    providerId: 'meta-muse',
    accountId: 'acct-owner',
    botId: 'muse-desktop'
  }
  const isolatedBotRoute: BotRouteTuple = {
    hubId,
    providerId: 'gemini',
    accountId: 'acct-isolated',
    botId: 'gemini-secret-isolated'
  }

  let codexDmConversationId = ''
  const geminiApiSecret = 'AIzaSy_TestGeminiSecretKey_DoNotLeak999'
  const qwenApiSecret = 'sk-TestQwenSecretKey_DoNotLeak888'

  // Concurrency barrier shared across the two synthetic bots for proving true parallelism
  let barrierArrivals = 0
  let barrierRelease: (() => void) | null = null
  const resetBarrier = (expected: number) => {
    barrierArrivals = 0
    let resolveBarrier!: () => void
    const promise = new Promise<void>((resolve) => {
      resolveBarrier = resolve
    })
    barrierRelease = resolveBarrier
    return async () => {
      barrierArrivals += 1
      if (barrierArrivals >= expected) {
        barrierRelease?.()
      }
      await promise
    }
  }
  let currentBarrierFn: (() => Promise<void>) | undefined

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'botark-rhea656-'))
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

    geminiBotServer = await startSyntheticLoopbackBot({
      kind: 'gemini',
      replyPrefix: '[Gemini 部署建议]',
      onBarrierArrival: () => currentBarrierFn?.() ?? Promise.resolve()
    })
    partnerQwenServer = await startSyntheticLoopbackBot({
      kind: 'qwen',
      replyPrefix: '[Partner Qwen 部署建议]',
      onBarrierArrival: () => currentBarrierFn?.() ?? Promise.resolve()
    })

    // Configure shared_workspace for Owner & Partner, and isolated_account for Isolated
    store.setAccountCollaborationPolicy(ownerCtx, {
      accountAlias: 'Owner',
      providerId: 'dot',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-alpha'
    })
    store.setAccountCollaborationPolicy(partnerCtx, {
      accountAlias: 'Partner',
      providerId: 'qwen',
      collaborationMode: 'shared_workspace',
      workspaceId: 'ws-alpha'
    })
    store.setAccountCollaborationPolicy(isolatedCtx, {
      accountAlias: 'IsolatedPrivate',
      providerId: 'gemini',
      collaborationMode: 'isolated_account'
    })

    // Register bots into Hub directory
    store.registerBot(ownerCtx, {
      providerId: codexRoute.providerId,
      botId: codexRoute.botId,
      displayName: 'Codex',
      locality: 'desktop_local_node',
      executionNodeId: 'node-owner-mac',
      onlineStatus: 'online',
      capabilities: ['coding', 'analysis'],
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
      providerId: partnerQwenRoute.providerId,
      botId: partnerQwenRoute.botId,
      displayName: 'Partner Qwen',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['coding', 'analysis'],
      acceptsDelegation: true
    })
    store.registerBot(ownerCtx, {
      providerId: offlineMuseRoute.providerId,
      botId: offlineMuseRoute.botId,
      displayName: 'Muse',
      locality: 'desktop_local_node',
      executionNodeId: 'node-owner-offline',
      onlineStatus: 'offline',
      capabilities: ['design', 'analysis'],
      acceptsDelegation: true
    })
    store.registerBot(isolatedCtx, {
      providerId: isolatedBotRoute.providerId,
      botId: isolatedBotRoute.botId,
      displayName: 'Isolated Gemini',
      locality: 'cloud_bot',
      onlineStatus: 'online',
      capabilities: ['search'],
      acceptsDelegation: true
    })

    // Enroll real Trust Zone 2B encrypted connectors pointing at our two loopback synthetic bots
    vault.enrollConnector(
      { tenantId, accountId: 'acct-owner', ownerId: 'user-owner', deviceId: 'dev-owner-1' },
      {
        providerId: 'gemini',
        accountId: 'acct-owner',
        botId: 'gemini-cloud',
        alias: 'Gemini',
        config: { baseUrl: geminiBotServer.baseUrl, model: 'gemini-2.5-flash' },
        secret: { apiKey: geminiApiSecret }
      }
    )
    vault.enrollConnector(
      { tenantId, accountId: 'acct-partner', ownerId: 'user-partner', deviceId: 'dev-partner-1' },
      {
        providerId: 'qwen',
        accountId: 'acct-partner',
        botId: 'qwen-partner',
        alias: 'Partner Qwen',
        config: {
          region: 'cn',
          model: 'qwen-plus',
          loopbackEndpointOverride: `${partnerQwenServer.baseUrl}/qwen/chat/completions`
        },
        secret: { apiKey: qwenApiSecret }
      }
    )

    // Create Owner's private DM conversation with Codex (containing private history that MUST NOT leak)
    const conv = store.createConversation(ownerCtx, {
      kind: 'dm',
      title: 'Codex Private DM',
      participants: [
        { participantId: 'user-owner', kind: 'human', role: 'owner', displayName: 'Owner' },
        {
          participantId: formatBotRouteKey(codexRoute),
          kind: 'bot',
          role: 'member',
          displayName: 'Codex',
          route: codexRoute
        }
      ]
    })
    codexDmConversationId = conv.data.conversationId
    store.postMessage(ownerCtx, {
      conversationId: codexDmConversationId,
      text: 'PRIVATE_DM_HISTORY_CONFIDENTIAL_DO_NOT_FORWARD_991122'
    })

    engine = new AutonomousDelegationToolsEngine({
      store,
      vault,
      maxConcurrency: HARD_MAX_PARALLEL_CONCURRENCY,
      maxRetriesPerTask: 2,
      defaultTimeoutMs: 5_000
    })

    // Grant human-authorized read-only Scoped Trust Leases (DEC-103 C) for routine Codex -> Gemini & Partner Qwen consultations
    engine.grantScopedTrustLease(ownerCtx, {
      callerRoute: codexRoute,
      targetRoute: geminiRoute,
      conversationId: codexDmConversationId
    })
    engine.grantScopedTrustLease(ownerCtx, {
      callerRoute: codexRoute,
      targetRoute: partnerQwenRoute,
      conversationId: codexDmConversationId
    })
  })

  afterEach(async () => {
    await geminiBotServer.close()
    await partnerQwenServer.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('proves true parallel dispatch across two independent loopback bots via concurrency barrier, strict isolated_account invisibility, provenance write-back & zero leakage', async () => {
    // 1. Discover authorized friends from Codex
    const discovered = engine.discoverFriends(ownerCtx, codexRoute)
    expect(discovered.workspaceMode).toBe('shared_workspace')
    const discoveredIds = discovered.friends.map((f) => f.route.botId)
    expect(discoveredIds).toContain('gemini-cloud')
    expect(discoveredIds).toContain('qwen-partner')
    expect(discoveredIds).toContain('muse-desktop')
    // Strict non-enumeration: self and isolated_account bot MUST NOT appear
    expect(discoveredIds).not.toContain('codex-main')
    expect(discoveredIds).not.toContain('gemini-secret-isolated')

    // 2. Arm a 2-party concurrency barrier: BOTH servers must be in-flight simultaneously before either can reply!
    currentBarrierFn = resetBarrier(2)
    geminiBotServer.mode = 'barrier'
    partnerQwenServer.mode = 'barrier'

    const batch = await engine.delegateParallel(
      ownerCtx,
      {
        sourceConversationId: codexDmConversationId,
        callerRoute: codexRoute,
        callerDisplayName: 'Codex',
        userIntent: '帮我找 Gemini 和 Partner Qwen 问问部署方案并汇总',
        instruction: '请针对中小团队给出轻量、可回滚的独立 Hub 部署方案建议（3 点以内）。',
        targets: [
          { taskId: 'ask-gemini', targetRoute: geminiRoute },
          { taskId: 'ask-qwen', targetRoute: partnerQwenRoute }
        ]
      },
      { verifiedHumanTurnTrigger: true }
    )

    expect(barrierArrivals).toBe(2)
    expect(batch.status).toBe('completed')
    expect(batch.completedCount).toBe(2)
    expect(batch.tasks.every((t) => t.status === 'completed')).toBe(true)
    expect(batch.tasks[0]?.rawResponse).toContain('[Gemini 部署建议]')
    expect(batch.tasks[1]?.rawResponse).toContain('[Partner Qwen 部署建议]')
    expect(batch.synthesisContext).toContain('<<<DELEGATED_REPLY')
    expect(batch.originWriteBackMessageId).toBeTruthy()

    // 3. Verify zero leakage of private DM history or API keys to either synthetic bot or origin write-back
    for (const req of [...geminiBotServer.requests, ...partnerQwenServer.requests]) {
      expect(req.body).not.toContain('PRIVATE_DM_HISTORY_CONFIDENTIAL_DO_NOT_FORWARD_991122')
    }
    expect(JSON.stringify(batch)).not.toContain(geminiApiSecret)
    expect(JSON.stringify(batch)).not.toContain(qwenApiSecret)

    // 4. Verify provenance-attributed result flowed back into the original Codex DM (not a group chat)
    const snapshot = store.getConversationSnapshot(ownerCtx, codexDmConversationId)
    expect(snapshot.conversation.kind).toBe('dm')
    const writeBackMsg = snapshot.messages.find((m) => m.messageId === batch.originWriteBackMessageId)
    expect(writeBackMsg?.text).toContain('[Gemini · Owner]')
    expect(writeBackMsg?.text).toContain('[Partner Qwen · Partner]')
  })

  it('isolates per-task timeout, recovers target B via idempotent retry_task without re-hitting target A, and deduplicates duplicate retry keys', async () => {
    geminiBotServer.mode = 'ok'
    partnerQwenServer.mode = 'timeout_once_then_ok'

    const initial = await engine.delegateParallel(
      ownerCtx,
      {
        sourceConversationId: codexDmConversationId,
        callerRoute: codexRoute,
        instruction: '给出灰度发布回滚清单',
        targets: [
          { taskId: 't-gemini', targetRoute: geminiRoute, timeoutMs: 2_000 },
          { taskId: 't-qwen', targetRoute: partnerQwenRoute, timeoutMs: 120 }
        ]
      },
      { verifiedHumanTurnTrigger: true }
    )

    expect(initial.status).toBe('partial_success')
    expect(initial.completedCount).toBe(1)
    expect(initial.timeoutCount).toBe(1)
    const geminiTask = initial.tasks.find((t) => t.taskId === 't-gemini')!
    const qwenTask = initial.tasks.find((t) => t.taskId === 't-qwen')!
    expect(geminiTask.status).toBe('completed')
    expect(qwenTask.status).toBe('timeout')
    expect(qwenTask.statusCode).toBe(504)
    expect(qwenTask.retryable).toBe(true)
    expect(geminiBotServer.hitCount).toBe(1)
    expect(partnerQwenServer.hitCount).toBe(1)

    // Retry ONLY Partner Qwen with stable idempotency key
    const retried = await engine.retryTask(ownerCtx, {
      batchId: initial.batchId,
      taskId: 't-qwen',
      retryIdempotencyKey: 'retry-qwen-stable-key-1',
      timeoutMs: 2_000
    })

    expect(retried.status).toBe('completed')
    expect(retried.completedCount).toBe(2)
    expect(geminiBotServer.hitCount).toBe(1) // Completed sibling NEVER re-executed
    expect(partnerQwenServer.hitCount).toBe(2)
    expect(retried.tasks.find((t) => t.taskId === 't-qwen')?.attempts).toBe(2)

    // Duplicate retry with identical retryIdempotencyKey MUST deduplicate (no 3rd hit!)
    const deduped = await engine.retryTask(ownerCtx, {
      batchId: initial.batchId,
      taskId: 't-qwen',
      retryIdempotencyKey: 'retry-qwen-stable-key-1'
    })
    expect(partnerQwenServer.hitCount).toBe(2)
    expect(deduped.tasks.find((t) => t.taskId === 't-qwen')?.deduplicated).toBe(true)
  })

  it('honestly returns node_offline (503 EXECUTION_NODE_OFFLINE) for offline T4 Muse and 403 for isolated_account without blocking healthy siblings', async () => {
    geminiBotServer.mode = 'ok'

    const batch = await engine.delegateParallel(
      ownerCtx,
      {
        sourceConversationId: codexDmConversationId,
        callerRoute: codexRoute,
        instruction: '评估前端与后端并行联调风险',
        targets: [
          { taskId: 'ok-gemini', targetRoute: geminiRoute },
          { taskId: 'offline-muse', targetRoute: offlineMuseRoute },
          { taskId: 'isolated-target', targetRoute: isolatedBotRoute }
        ]
      },
      { verifiedHumanTurnTrigger: true }
    )

    expect(batch.status).toBe('partial_success')
    expect(batch.tasks.find((t) => t.taskId === 'ok-gemini')?.status).toBe('completed')

    const museTask = batch.tasks.find((t) => t.taskId === 'offline-muse')!
    expect(museTask.status).toBe('node_offline')
    expect(museTask.statusCode).toBe(503)
    expect(museTask.errorCode).toBe('EXECUTION_NODE_OFFLINE')
    expect(museTask.nativeWebUrl).toBe('https://muse.ai')

    const isolatedTask = batch.tasks.find((t) => t.taskId === 'isolated-target')!
    expect(isolatedTask.status).toBe('failed')
    expect(isolatedTask.statusCode).toBe(403)
    expect(isolatedTask.errorCode).toBe('ISOLATED_ACCOUNT_DENIED')
  })

  it('blocks loop delegation via delegationGuard, rejects full-history/secret payloads, and enforces concurrency hard cap (429)', async () => {
    // 1. Cycle / self-delegation blocked by delegationGuard
    const loopBatch = await engine.delegateParallel(
      ownerCtx,
      {
        sourceConversationId: codexDmConversationId,
        callerRoute: codexRoute,
        instruction: '检测防循环护栏',
        trace: [
          {
            requestId: 'hop-1',
            callerBotId: formatBotRouteKey(geminiRoute),
            targetBotId: formatBotRouteKey(codexRoute),
            taskFingerprint: 'fp-1',
            depth: 1,
            startedAtMs: Date.now() - 100
          }
        ],
        targets: [
          { taskId: 'cycle-back-to-gemini', targetRoute: geminiRoute },
          { taskId: 'self-loop', targetRoute: codexRoute }
        ]
      },
      { verifiedHumanTurnTrigger: true }
    )
    expect(loopBatch.tasks.find((t) => t.taskId === 'cycle-back-to-gemini')?.errorCode).toBe(
      'DELEGATION_GUARD_BLOCKED'
    )
    expect(loopBatch.tasks.find((t) => t.taskId === 'self-loop')?.errorCode).toBe(
      'DELEGATION_GUARD_BLOCKED'
    )

    // 2. Full history dump rejected fail-closed (403)
    await expect(
      engine.delegateParallel(
        ownerCtx,
        {
          sourceConversationId: codexDmConversationId,
          callerRoute: codexRoute,
          instruction: '分析',
          includesFullHistory: true,
          targets: [{ targetRoute: geminiRoute }]
        },
        { verifiedHumanTurnTrigger: true }
      )
    ).rejects.toMatchObject({ status: 403 })

    // 3. Secret/API key in instruction rejected fail-closed (403)
    await expect(
      engine.delegateParallel(
        ownerCtx,
        {
          sourceConversationId: codexDmConversationId,
          callerRoute: codexRoute,
          instruction: '请用这个 key 帮我查: sk-liveSecretToken1234567890',
          targets: [{ targetRoute: geminiRoute }]
        },
        { verifiedHumanTurnTrigger: true }
      )
    ).rejects.toMatchObject({ status: 403 })

    // 4. Exceeding maxConcurrency (5 targets > HARD_MAX_PARALLEL_CONCURRENCY=4) rate-limited with 429
    let caughtError: unknown
    try {
      await engine.delegateParallel(
        ownerCtx,
        {
          sourceConversationId: codexDmConversationId,
          callerRoute: codexRoute,
          instruction: '并发超限测试',
          targets: Array.from({ length: 5 }, (_, i) => ({
            taskId: `t-${i}`,
            targetRoute: geminiRoute
          }))
        },
        { verifiedHumanTurnTrigger: true }
      )
    } catch (err) {
      caughtError = err
    }
    expect(caughtError).toBeInstanceOf(CloudConnectorError)
    expect((caughtError as CloudConnectorError).status).toBe(429)
    expect((caughtError as CloudConnectorError).details?.errorCode).toBe('CONCURRENCY_LIMIT_EXCEEDED')
  })

  it('enforces unforgeable server-side approval tickets (lands in approval_required without lease, succeeds only after server approval)', async () => {
    // Revoke Partner Qwen's trust lease so Partner Qwen requires explicit server-verified human approval
    const leases = engine.listScopedTrustLeases(ownerCtx)
    const qwenLease = leases.find((l) => l.targetBotId === formatBotRouteKey(partnerQwenRoute))!
    expect(engine.revokeScopedTrustLease(ownerCtx, qwenLease.leaseId)).toBe(true)

    const batch = await engine.delegateParallel(
      ownerCtx,
      {
        sourceConversationId: codexDmConversationId,
        callerRoute: codexRoute,
        instruction: '对比两种缓存失效策略',
        targets: [
          { taskId: 'leased-gemini', targetRoute: geminiRoute },
          { taskId: 'needs-approval-qwen', targetRoute: partnerQwenRoute }
        ]
      },
      { verifiedHumanTurnTrigger: true }
    )

    expect(batch.status).toBe('partial_success')
    expect(batch.tasks.find((t) => t.taskId === 'leased-gemini')?.status).toBe('completed')

    const approvalTask = batch.tasks.find((t) => t.taskId === 'needs-approval-qwen')!
    expect(approvalTask.status).toBe('approval_required')
    expect(approvalTask.statusCode).toBe(403)
    expect(approvalTask.approvalId).toMatch(/^appr_/)
    expect(partnerQwenServer.hitCount).toBe(0) // Never silently executed!

    // Retrying BEFORE human approval MUST remain approval_required
    const stillPending = await engine.retryTask(ownerCtx, {
      batchId: batch.batchId,
      taskId: 'needs-approval-qwen',
      approvalId: approvalTask.approvalId,
      retryIdempotencyKey: 'before-approval-retry'
    })
    expect(stillPending.tasks.find((t) => t.taskId === 'needs-approval-qwen')?.status).toBe(
      'approval_required'
    )
    expect(partnerQwenServer.hitCount).toBe(0)

    // Human approves the exact server ticket -> retry succeeds!
    store.decideDelegationApprovalTicket(ownerCtx, approvalTask.approvalId!, 'approved')
    const afterApproval = await engine.retryTask(ownerCtx, {
      batchId: batch.batchId,
      taskId: 'needs-approval-qwen',
      approvalId: approvalTask.approvalId,
      retryIdempotencyKey: 'after-approval-retry'
    })
    expect(afterApproval.status).toBe('completed')
    expect(afterApproval.tasks.find((t) => t.taskId === 'needs-approval-qwen')?.status).toBe('completed')
    expect(partnerQwenServer.hitCount).toBe(1)
  })

  it('cancels a single slow task without affecting its completed sibling', async () => {
    geminiBotServer.mode = 'ok'
    partnerQwenServer.mode = 'slow_hang'

    const batchPromise = engine.delegateParallel(
      ownerCtx,
      {
        sourceConversationId: codexDmConversationId,
        callerRoute: codexRoute,
        batchId: 'batch-cancel-test',
        instruction: '测试单任务取消隔离',
        targets: [
          { taskId: 'fast-gemini', targetRoute: geminiRoute, timeoutMs: 3_000 },
          { taskId: 'slow-qwen', targetRoute: partnerQwenRoute, timeoutMs: 4_000 }
        ]
      },
      { verifiedHumanTurnTrigger: true }
    )

    // Wait briefly until fast-gemini finishes and slow-qwen is still running, then cancel ONLY slow-qwen
    await new Promise((r) => setTimeout(r, 80))
    const midStatus = engine.cancelTask(ownerCtx, {
      batchId: 'batch-cancel-test',
      taskId: 'slow-qwen',
      reason: '用户取消慢任务'
    })
    expect(midStatus.tasks.find((t) => t.taskId === 'slow-qwen')?.status).toBe('cancelled')

    const settled = await batchPromise
    expect(settled.tasks.find((t) => t.taskId === 'fast-gemini')?.status).toBe('completed')
    expect(settled.tasks.find((t) => t.taskId === 'slow-qwen')?.status).toBe('cancelled')
    expect(settled.status).toBe('partial_success')
  })
})
