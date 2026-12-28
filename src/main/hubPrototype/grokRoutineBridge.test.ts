import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HubError } from './contract.ts'
import {
  GROK_ROUTINE_CALLBACK_MCP_TOOL,
  GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
  GrokRoutineBridge,
  constantTimeTokenEqual,
  extractBearerToken,
  signStandardWebhook,
  startLoopbackGrokMcpCallbackServer,
  validateGrokWebhookUrl,
  verifyStandardWebhookSignature,
  type GrokRoutineWebhookWirePayload,
  type LoopbackMcpCallbackServerHandle
} from './grokRoutineBridge.ts'
import { ReplayGuard } from './security.ts'

interface RecordedWebhookRequest {
  headers: IncomingMessage['headers']
  rawBody: string
  payload: GrokRoutineWebhookWirePayload
}

describe('GrokRoutineBridge — Routine Triggers Webhook POST + Official MCP Callback Loopback (RHEA-669)', () => {
  const triggerBearerToken = 'grk_trig_bearer_synthetic_token_9f8e7d6c5b4a'
  const triggerWebhookSecret = `whsec_${randomBytes(32).toString('base64')}`
  const mcpCallbackTokenA = 'mcp_cb_token_tenant_alpha_1a2b3c4d5e6f'
  const mcpCallbackTokenB = 'mcp_cb_token_tenant_beta_9z8y7x6w5v4u'
  const mcpCallbackTokenScoped = 'mcp_cb_token_scoped_acct_other_77889900'
  const mcpCallbackSigningSecret = `whsec_${randomBytes(32).toString('base64')}`

  let clockMs: number
  let webhookStubServer: Server
  let webhookStubUrl: string
  let webhookRequests: RecordedWebhookRequest[]
  let webhookNextResponse: { status: number; body?: string; location?: string }
  let webhookVerifyReplayGuard: ReplayGuard

  let bridge: GrokRoutineBridge
  let mcpServer: LoopbackMcpCallbackServerHandle

  async function postMcpRpc(
    pathAndQuery: string,
    body: Record<string, unknown>,
    options: {
      bearerToken?: string | null
      sign?: boolean
      signingSecret?: string
      webhookId?: string
      timestampSec?: number
      overrideSignature?: string
    } = {}
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const rawBody = JSON.stringify(body)
    const headers: Record<string, string> = {
      'content-type': 'application/json'
    }
    if (options.bearerToken !== null) {
      headers.authorization = `Bearer ${options.bearerToken ?? mcpCallbackTokenA}`
    }
    if (options.sign !== false) {
      const signed = signStandardWebhook({
        webhookId: options.webhookId ?? `cbmsg_${randomBytes(8).toString('hex')}`,
        timestampSec: options.timestampSec ?? Math.floor(clockMs / 1000),
        rawBody,
        secret: options.signingSecret ?? mcpCallbackSigningSecret
      })
      headers['webhook-id'] = signed['webhook-id']
      headers['webhook-timestamp'] = signed['webhook-timestamp']
      headers['webhook-signature'] = options.overrideSignature ?? signed['webhook-signature']
    }
    const res = await fetch(`${mcpServer.baseUrl}${pathAndQuery}`, {
      method: 'POST',
      headers,
      body: rawBody
    })
    const json = (await res.json()) as Record<string, unknown>
    return { status: res.status, json }
  }

  beforeEach(async () => {
    clockMs = Date.parse('2026-12-26T18:00:00.000Z')
    webhookRequests = []
    webhookNextResponse = { status: 200, body: JSON.stringify({ accepted: true }) }
    webhookVerifyReplayGuard = new ReplayGuard({ now: () => clockMs })

    // Local 127.0.0.1:0 synthetic Grok Routine Trigger Webhook receiver
    const expectedTriggerTokenHash = createHash('sha256').update(triggerBearerToken, 'utf8').digest('hex')

    webhookStubServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const rawBody = Buffer.concat(chunks).toString('utf8')

      // If test forced a redirect or error status, emit it directly
      if (webhookNextResponse.status >= 300 && webhookNextResponse.status < 400) {
        res.writeHead(webhookNextResponse.status, {
          location: webhookNextResponse.location ?? 'http://169.254.169.254/latest/meta-data/'
        })
        res.end()
        return
      }
      if (webhookNextResponse.status !== 200 && webhookNextResponse.status !== 202) {
        res.writeHead(webhookNextResponse.status, { 'content-type': 'application/json' })
        res.end(webhookNextResponse.body ?? JSON.stringify({ error: 'forced_error' }))
        return
      }

      // Verify Bearer token in constant time
      const authHeader = Array.isArray(req.headers.authorization)
        ? req.headers.authorization[0]
        : req.headers.authorization
      const bearer = extractBearerToken(authHeader)
      if (!bearer || !constantTimeTokenEqual(bearer, expectedTriggerTokenHash)) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }

      // Verify Standard Webhooks HMAC-SHA256 signature & replay protection
      try {
        verifyStandardWebhookSignature({
          webhookId: Array.isArray(req.headers['webhook-id'])
            ? req.headers['webhook-id'][0]
            : req.headers['webhook-id'],
          webhookTimestamp: Array.isArray(req.headers['webhook-timestamp'])
            ? req.headers['webhook-timestamp'][0]
            : req.headers['webhook-timestamp'],
          webhookSignature: Array.isArray(req.headers['webhook-signature'])
            ? req.headers['webhook-signature'][0]
            : req.headers['webhook-signature'],
          rawBody,
          secrets: [triggerWebhookSecret],
          replayGuard: webhookVerifyReplayGuard,
          replayScope: 'grok-stub',
          nowMs: clockMs
        })
      } catch (err) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'bad_signature' }))
        return
      }

      const payload = JSON.parse(rawBody) as GrokRoutineWebhookWirePayload
      webhookRequests.push({ headers: req.headers, rawBody, payload })
      res.writeHead(webhookNextResponse.status, { 'content-type': 'application/json' })
      res.end(webhookNextResponse.body ?? JSON.stringify({ accepted: true }))
    })

    await new Promise<void>((resolve, reject) => {
      webhookStubServer.once('error', reject)
      webhookStubServer.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = webhookStubServer.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind synthetic webhook stub on 127.0.0.1:0')
    }
    webhookStubUrl = `http://127.0.0.1:${addr.port}/v1/routines/rt-research-01/trigger`

    bridge = new GrokRoutineBridge({
      allowLoopbackStub: true,
      maxDepth: 3,
      defaultTimeoutMs: 30_000,
      accountRateLimit: { maxRequests: 10, windowMs: 60_000 },
      targetRateLimit: { maxRequests: 5, windowMs: 60_000 },
      callbackRateLimit: { maxRequests: 20, windowMs: 60_000 },
      requireCallbackSignature: true,
      callbackSigningSecrets: [mcpCallbackSigningSecret],
      callbackCredentials: [
        {
          tokenId: 'tok-alpha',
          tenantId: 'tenant-alpha',
          token: mcpCallbackTokenA,
          allowedAccountIds: ['acct-grok-1', 'acct-grok-2']
        },
        {
          tokenId: 'tok-beta',
          tenantId: 'tenant-beta',
          token: mcpCallbackTokenB
        },
        {
          tokenId: 'tok-scoped-other',
          tenantId: 'tenant-alpha',
          token: mcpCallbackTokenScoped,
          allowedAccountIds: ['acct-grok-other']
        }
      ],
      now: () => clockMs
    })

    mcpServer = await startLoopbackGrokMcpCallbackServer(bridge)
  })

  afterEach(async () => {
    await mcpServer.close()
    await new Promise<void>((resolve) => webhookStubServer.close(() => resolve()))
  })

  it('models Webhook POST 200/202 strictly as accepted and correlates asynchronous MCP callback by requestId', async () => {
    // Verify loopback MCP discovery endpoints first
    const healthRes = await fetch(`${mcpServer.baseUrl}/healthz`)
    expect(healthRes.status).toBe(200)
    expect(await healthRes.json()).toEqual({
      ok: true,
      service: 'botark-grok-routine-mcp-callback',
      mode: 'loopback-synthetic'
    })

    const listRes = await postMcpRpc('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { sign: false })
    expect(listRes.status).toBe(200)
    const tools = (listRes.json.result as { tools: unknown[] }).tools
    expect(tools).toEqual([GROK_ROUTINE_CALLBACK_MCP_TOOL])

    // 1. Trigger Routine Webhook POST -> HTTP 200 MUST map to `accepted`, NEVER `completed`
    const triggered = await bridge.triggerRoutine({
      tenantId: 'tenant-alpha',
      accountId: 'acct-user-1',
      targetAccountId: 'acct-grok-1',
      actorId: 'user-lthero',
      sourceBotId: 'dot-main',
      targetRoutineId: 'rt-research-01',
      webhookUrl: webhookStubUrl,
      idempotencyKey: 'idem-happy-001',
      prompt: 'Summarize today synthetic release notes in 3 bullets.',
      contextSummary: 'Authorized release tag v0.27.0-synth',
      auth: {
        bearerToken: triggerBearerToken,
        signingSecret: triggerWebhookSecret
      }
    })

    expect(triggered.deduplicated).toBe(false)
    expect(triggered.webhookHttpStatus).toBe(200)
    expect(triggered.run.status).toBe('accepted')
    expect(triggered.run.awaitingMcpCallback).toBe(true)
    expect(triggered.run.result).toBeUndefined()
    expect(triggered.run.completedAtMs).toBeUndefined()
    expect(triggered.run.correlationChain).toEqual(['dot-main', 'acct-grok-1:rt-research-01'])
    expect(triggered.run.depth).toBe(2)

    expect(webhookRequests).toHaveLength(1)
    expect(webhookRequests[0]!.payload.requestId).toBe(triggered.run.requestId)
    expect(webhookRequests[0]!.payload.correlationId).toBe(triggered.run.correlationId)
    expect(webhookRequests[0]!.payload.callbackTool).toBe(GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME)
    expect(webhookRequests[0]!.headers['webhook-signature']).toMatch(/^v1,[A-Za-z0-9+/=]+$/)

    // 2. Also verify HTTP 202 maps to `accepted`
    webhookNextResponse = { status: 202, body: JSON.stringify({ queued: true }) }
    const triggered202 = await bridge.triggerRoutine({
      tenantId: 'tenant-alpha',
      accountId: 'acct-user-1',
      targetAccountId: 'acct-grok-1',
      actorId: 'user-lthero',
      targetRoutineId: 'rt-research-01',
      webhookUrl: webhookStubUrl,
      idempotencyKey: 'idem-happy-202',
      prompt: 'Check 202 accepted semantics.',
      auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
    })
    expect(triggered202.webhookHttpStatus).toBe(202)
    expect(triggered202.run.status).toBe('accepted')
    expect(triggered202.run.awaitingMcpCallback).toBe(true)

    // 3. Synthetic Grok delivers asynchronous result via loopback Streamable HTTP MCP tools/call
    clockMs += 2_500
    const cbRes = await postMcpRpc('/mcp', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
        arguments: {
          requestId: triggered.run.requestId,
          correlationId: triggered.run.correlationId,
          accountId: 'acct-grok-1',
          targetRoutineId: 'rt-research-01',
          callbackIdempotencyKey: 'cb-happy-001',
          outcome: 'completed',
          result: {
            text: 'Synthetic routine completed with 3 concise bullets.',
            citations: ['synth://doc/1'],
            providerRunId: 'grok_synth_run_42'
          }
        }
      }
    })

    expect(cbRes.status).toBe(200)
    const structured = (cbRes.json.result as { structuredContent: { deduplicated: boolean; run: { status: string; callbackAppliedCount: number; result?: { text: string } } } }).structuredContent
    expect(structured.deduplicated).toBe(false)
    expect(structured.run.status).toBe('completed')
    expect(structured.run.callbackAppliedCount).toBe(1)
    expect(structured.run.result?.text).toBe('Synthetic routine completed with 3 concise bullets.')

    const finalView = bridge.getRun(triggered.run.requestId, { tenantId: 'tenant-alpha', accountId: 'acct-user-1' })
    expect(finalView.status).toBe('completed')
    expect(finalView.awaitingMcpCallback).toBe(false)
    expect(finalView.result?.providerRunId).toBe('grok_synth_run_42')
  })

  it('enforces trigger idempotency reuse & 409 conflict, plus duplicate callback idempotency & payload conflict', async () => {
    const first = await bridge.triggerRoutine({
      tenantId: 'tenant-alpha',
      accountId: 'acct-user-1',
      targetAccountId: 'acct-grok-1',
      actorId: 'user-1',
      targetRoutineId: 'rt-research-01',
      webhookUrl: webhookStubUrl,
      idempotencyKey: 'idem-dup-001',
      prompt: 'Same prompt payload',
      auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
    })

    // Exact same idempotencyKey + same params => deduplicated reuse, NO second webhook POST
    const retry = await bridge.triggerRoutine({
      tenantId: 'tenant-alpha',
      accountId: 'acct-user-1',
      targetAccountId: 'acct-grok-1',
      actorId: 'user-1',
      targetRoutineId: 'rt-research-01',
      webhookUrl: webhookStubUrl,
      idempotencyKey: 'idem-dup-001',
      prompt: 'Same prompt payload',
      auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
    })
    expect(retry.deduplicated).toBe(true)
    expect(retry.run.requestId).toBe(first.run.requestId)
    expect(webhookRequests).toHaveLength(1)

    // Same idempotencyKey + different prompt => 409 IDEMPOTENCY_CONFLICT
    await expect(
      bridge.triggerRoutine({
        tenantId: 'tenant-alpha',
        accountId: 'acct-user-1',
        targetAccountId: 'acct-grok-1',
        actorId: 'user-1',
        targetRoutineId: 'rt-research-01',
        webhookUrl: webhookStubUrl,
        idempotencyKey: 'idem-dup-001',
        prompt: 'Mutated prompt payload',
        auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
      })
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', status: 409 })

    // Deliver first callback
    const cbArgs = {
      requestId: first.run.requestId,
      correlationId: first.run.correlationId,
      accountId: 'acct-grok-1',
      targetRoutineId: 'rt-research-01',
      callbackIdempotencyKey: 'cb-dup-1',
      outcome: 'completed' as const,
      result: { text: 'Deterministic output A' }
    }
    const cb1 = await postMcpRpc('/mcp', {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME, arguments: cbArgs }
    })
    expect(cb1.status).toBe(200)

    // Duplicate delivery with identical payload (fresh webhook-id so not blocked by wire replay guard) => deduplicated, count stays 1
    const cb2 = await postMcpRpc('/mcp', {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME, arguments: cbArgs }
    })
    expect(cb2.status).toBe(200)
    const cb2Content = (cb2.json.result as { structuredContent: { deduplicated: boolean; run: { callbackAppliedCount: number } } }).structuredContent
    expect(cb2Content.deduplicated).toBe(true)
    expect(cb2Content.run.callbackAppliedCount).toBe(1)

    // Conflicting callback payload on already-completed run => 409 IDEMPOTENCY_CONFLICT
    const cbConflict = await postMcpRpc('/mcp', {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
        arguments: {
          ...cbArgs,
          callbackIdempotencyKey: 'cb-dup-2',
          result: { text: 'Tampered output B' }
        }
      }
    })
    expect(cbConflict.status).toBe(409)
    expect((cbConflict.json.error as { data: { code: string; bridgeCode: string } }).data).toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      bridgeCode: 'CALLBACK_PAYLOAD_CONFLICT'
    })
    expect(bridge.getRun(first.run.requestId, { tenantId: 'tenant-alpha' }).result?.text).toBe('Deterministic output A')
  })

  it('rejects unknown requestId (404) and mismatched correlationId / routine / account / cross-tenant (403)', async () => {
    const accepted = await bridge.triggerRoutine({
      tenantId: 'tenant-alpha',
      accountId: 'acct-user-1',
      targetAccountId: 'acct-grok-1',
      actorId: 'user-1',
      targetRoutineId: 'rt-research-01',
      webhookUrl: webhookStubUrl,
      idempotencyKey: 'idem-authz-001',
      prompt: 'Check principal binding',
      auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
    })

    // 404 unknown requestId
    const unknownRes = await postMcpRpc('/mcp', {
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: {
        name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
        arguments: {
          requestId: 'grq_00000000-0000-7000-8000-000000000000',
          correlationId: accepted.run.correlationId,
          accountId: 'acct-grok-1',
          targetRoutineId: 'rt-research-01',
          callbackIdempotencyKey: 'cb-unknown-1',
          outcome: 'completed',
          result: { text: 'nope' }
        }
      }
    })
    expect(unknownRes.status).toBe(404)

    // 403 cross-tenant token
    const crossTenant = await postMcpRpc(
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
          arguments: {
            requestId: accepted.run.requestId,
            correlationId: accepted.run.correlationId,
            accountId: 'acct-grok-1',
            targetRoutineId: 'rt-research-01',
            callbackIdempotencyKey: 'cb-xt-1',
            outcome: 'completed',
            result: { text: 'cross-tenant hijack' }
          }
        }
      },
      { bearerToken: mcpCallbackTokenB }
    )
    expect(crossTenant.status).toBe(403)
    expect((crossTenant.json.error as { data: { bridgeCode: string } }).data.bridgeCode).toBe('CROSS_TENANT_FORBIDDEN')

    // 403 token outside allowedAccountIds
    const outOfScopeAcct = await postMcpRpc(
      '/mcp',
      {
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: {
          name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
          arguments: {
            requestId: accepted.run.requestId,
            correlationId: accepted.run.correlationId,
            accountId: 'acct-grok-1',
            targetRoutineId: 'rt-research-01',
            callbackIdempotencyKey: 'cb-scope-1',
            outcome: 'completed',
            result: { text: 'out-of-scope account' }
          }
        }
      },
      { bearerToken: mcpCallbackTokenScoped }
    )
    expect(outOfScopeAcct.status).toBe(403)
    expect((outOfScopeAcct.json.error as { data: { bridgeCode: string } }).data.bridgeCode).toBe('ACCOUNT_SCOPE_FORBIDDEN')

    // 403 mismatched accountId
    const wrongAcct = await postMcpRpc('/mcp', {
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: {
        name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
        arguments: {
          requestId: accepted.run.requestId,
          correlationId: accepted.run.correlationId,
          accountId: 'acct-grok-2',
          targetRoutineId: 'rt-research-01',
          callbackIdempotencyKey: 'cb-wrong-acct',
          outcome: 'completed',
          result: { text: 'wrong account' }
        }
      }
    })
    expect(wrongAcct.status).toBe(403)
    expect((wrongAcct.json.error as { data: { bridgeCode: string } }).data.bridgeCode).toBe('ACCOUNT_MISMATCH')

    // 403 mismatched targetRoutineId
    const wrongRoutine = await postMcpRpc('/mcp', {
      jsonrpc: '2.0',
      id: 24,
      method: 'tools/call',
      params: {
        name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
        arguments: {
          requestId: accepted.run.requestId,
          correlationId: accepted.run.correlationId,
          accountId: 'acct-grok-1',
          targetRoutineId: 'rt-other-99',
          callbackIdempotencyKey: 'cb-wrong-rt',
          outcome: 'completed',
          result: { text: 'wrong routine' }
        }
      }
    })
    expect(wrongRoutine.status).toBe(403)
    expect((wrongRoutine.json.error as { data: { bridgeCode: string } }).data.bridgeCode).toBe('ROUTINE_MISMATCH')

    // 403 mismatched correlationId
    const wrongCorr = await postMcpRpc('/mcp', {
      jsonrpc: '2.0',
      id: 25,
      method: 'tools/call',
      params: {
        name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
        arguments: {
          requestId: accepted.run.requestId,
          correlationId: 'corr_forged_mismatch',
          accountId: 'acct-grok-1',
          targetRoutineId: 'rt-research-01',
          callbackIdempotencyKey: 'cb-wrong-corr',
          outcome: 'completed',
          result: { text: 'wrong correlation' }
        }
      }
    })
    expect(wrongCorr.status).toBe(403)
    expect((wrongCorr.json.error as { data: { bridgeCode: string } }).data.bridgeCode).toBe('CORRELATION_MISMATCH')

    // Run must still be cleanly `accepted` after all rejected hijack attempts
    expect(bridge.getRun(accepted.run.requestId, { tenantId: 'tenant-alpha' }).status).toBe('accepted')
  })

  it('handles timeout degradation (late callback cannot fabricate success), cancellation, and structured failure callbacks', async () => {
    // 1. Timeout degradation
    const timed = await bridge.triggerRoutine({
      tenantId: 'tenant-alpha',
      accountId: 'acct-user-1',
      targetAccountId: 'acct-grok-1',
      actorId: 'user-1',
      targetRoutineId: 'rt-research-01',
      webhookUrl: webhookStubUrl,
      idempotencyKey: 'idem-timeout-001',
      prompt: 'Slow routine that times out',
      timeoutMs: 5_000,
      auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
    })

    clockMs += 5_001
    const expired = bridge.checkTimeouts()
    expect(expired).toHaveLength(1)
    expect(expired[0]!.requestId).toBe(timed.run.requestId)
    expect(expired[0]!.status).toBe('timed_out')
    expect(expired[0]!.error?.code).toBe('ROUTINE_CALLBACK_TIMEOUT')

    // Late MCP callback MUST be rejected with 409 and MUST NOT mutate status to completed
    const lateCb = await postMcpRpc('/mcp', {
      jsonrpc: '2.0',
      id: 30,
      method: 'tools/call',
      params: {
        name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
        arguments: {
          requestId: timed.run.requestId,
          correlationId: timed.run.correlationId,
          accountId: 'acct-grok-1',
          targetRoutineId: 'rt-research-01',
          callbackIdempotencyKey: 'cb-late-1',
          outcome: 'completed',
          result: { text: 'Late answer that must not overwrite timeout' }
        }
      }
    })
    expect(lateCb.status).toBe(409)
    expect((lateCb.json.error as { data: { bridgeCode: string } }).data.bridgeCode).toBe('RUN_TIMED_OUT')
    const afterLate = bridge.getRun(timed.run.requestId, { tenantId: 'tenant-alpha' })
    expect(afterLate.status).toBe('timed_out')
    expect(afterLate.result).toBeUndefined()
    expect(afterLate.lateCallbackCount).toBe(1)

    // 2. Cancellation (`cancelled` with honest `local_wait_aborted`)
    const toCancel = await bridge.triggerRoutine({
      tenantId: 'tenant-alpha',
      accountId: 'acct-user-1',
      targetAccountId: 'acct-grok-1',
      actorId: 'user-1',
      targetRoutineId: 'rt-research-01',
      webhookUrl: webhookStubUrl,
      idempotencyKey: 'idem-cancel-001',
      prompt: 'Routine to cancel',
      auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
    })
    const cancelled = bridge.cancelRun(toCancel.run.requestId, {
      tenantId: 'tenant-alpha',
      accountId: 'acct-user-1',
      actorId: 'user-1',
      reason: 'User aborted wait'
    })
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.cancellationMode).toBe('local_wait_aborted')
    expect(cancelled.awaitingMcpCallback).toBe(false)

    const lateAfterCancel = await postMcpRpc('/mcp', {
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: {
        name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
        arguments: {
          requestId: toCancel.run.requestId,
          correlationId: toCancel.run.correlationId,
          accountId: 'acct-grok-1',
          targetRoutineId: 'rt-research-01',
          callbackIdempotencyKey: 'cb-late-cancel',
          outcome: 'completed',
          result: { text: 'Should be rejected' }
        }
      }
    })
    expect(lateAfterCancel.status).toBe(409)
    expect((lateAfterCancel.json.error as { data: { bridgeCode: string } }).data.bridgeCode).toBe('RUN_CANCELLED')

    // 3. Structured error callback (`failed`)
    const toFail = await bridge.triggerRoutine({
      tenantId: 'tenant-alpha',
      accountId: 'acct-user-1',
      targetAccountId: 'acct-grok-1',
      actorId: 'user-1',
      targetRoutineId: 'rt-research-01',
      webhookUrl: webhookStubUrl,
      idempotencyKey: 'idem-fail-001',
      prompt: 'Routine that reports structured failure',
      auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
    })
    const failRes = await postMcpRpc('/mcp', {
      jsonrpc: '2.0',
      id: 32,
      method: 'tools/call',
      params: {
        name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
        arguments: {
          requestId: toFail.run.requestId,
          correlationId: toFail.run.correlationId,
          accountId: 'acct-grok-1',
          targetRoutineId: 'rt-research-01',
          callbackIdempotencyKey: 'cb-fail-1',
          outcome: 'failed',
          error: {
            code: 'ROUTINE_TOOL_EXECUTION_ERROR',
            message: 'Downstream routine tool unavailable',
            retryable: true
          }
        }
      }
    })
    expect(failRes.status).toBe(200)
    const failedView = bridge.getRun(toFail.run.requestId, { tenantId: 'tenant-alpha' })
    expect(failedView.status).toBe('failed')
    expect(failedView.error).toEqual({
      code: 'ROUTINE_TOOL_EXECUTION_ERROR',
      message: 'Downstream routine tool unavailable',
      retryable: true
    })
  })

  it('enforces per-account, per-target, upstream, and callback rate limits (429)', async () => {
    const tightBridge = new GrokRoutineBridge({
      allowLoopbackStub: true,
      accountRateLimit: { maxRequests: 3, windowMs: 60_000 },
      targetRateLimit: { maxRequests: 2, windowMs: 60_000 },
      callbackRateLimit: { maxRequests: 2, windowMs: 60_000 },
      callbackCredentials: [{ tokenId: 'tok-rl', tenantId: 'tenant-alpha', token: mcpCallbackTokenA }],
      now: () => clockMs
    })

    // 2 requests to target-A succeed; 3rd hits per-target 429
    for (let i = 1; i <= 2; i++) {
      await tightBridge.triggerRoutine({
        tenantId: 'tenant-alpha',
        accountId: 'acct-rl',
        targetRoutineId: 'rt-A',
        actorId: 'user-1',
        webhookUrl: webhookStubUrl,
        idempotencyKey: `rl-t-${i}`,
        prompt: `Prompt ${i}`,
        auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
      })
    }
    await expect(
      tightBridge.triggerRoutine({
        tenantId: 'tenant-alpha',
        accountId: 'acct-rl',
        targetRoutineId: 'rt-A',
        actorId: 'user-1',
        webhookUrl: webhookStubUrl,
        idempotencyKey: 'rl-t-3',
        prompt: 'Prompt 3 hits target limit',
        auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
      })
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 })

    // Switching to target-B consumes the 3rd account quota; 4th hits per-account 429
    await tightBridge.triggerRoutine({
      tenantId: 'tenant-alpha',
      accountId: 'acct-rl',
      targetRoutineId: 'rt-B',
      actorId: 'user-1',
      webhookUrl: webhookStubUrl,
      idempotencyKey: 'rl-a-3',
      prompt: 'Prompt 3 on target B',
      auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
    })
    await expect(
      tightBridge.triggerRoutine({
        tenantId: 'tenant-alpha',
        accountId: 'acct-rl',
        targetRoutineId: 'rt-B',
        actorId: 'user-1',
        webhookUrl: webhookStubUrl,
        idempotencyKey: 'rl-a-4',
        prompt: 'Prompt 4 hits account limit',
        auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
      })
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 })

    // MCP callback token rate limit exceeded -> 429 RATE_LIMITED
    const cbAuth = { authorizationHeader: `Bearer ${mcpCallbackTokenA}` }
    const fakeCbPayload = {
      requestId: 'grq_00000000-0000-7000-8000-000000000001',
      correlationId: 'corr_rl_1',
      accountId: 'acct-rl',
      targetRoutineId: 'rt-A',
      callbackIdempotencyKey: 'cb-rl-1',
      outcome: 'completed' as const,
      result: { text: 'test' }
    }
    expect(() => tightBridge.handleMcpCallback(fakeCbPayload, cbAuth)).toThrowError(HubError) // 1st (404)
    expect(() => tightBridge.handleMcpCallback(fakeCbPayload, cbAuth)).toThrowError(HubError) // 2nd (404)
    expect(() => tightBridge.handleMcpCallback(fakeCbPayload, cbAuth)).toThrowError(
      expect.objectContaining({ code: 'RATE_LIMITED', status: 429 })
    )

    // Upstream webhook HTTP 429 propagation
    webhookNextResponse = { status: 429, body: JSON.stringify({ error: 'too_many_requests' }) }
    await expect(
      bridge.triggerRoutine({
        tenantId: 'tenant-alpha',
        accountId: 'acct-user-2',
        targetRoutineId: 'rt-research-01',
        actorId: 'user-2',
        webhookUrl: webhookStubUrl,
        idempotencyKey: 'rl-upstream-429',
        prompt: 'Upstream 429 test',
        auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
      })
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 })
  })

  it('rejects unauthorized, bad-signature, revoked-token, and URL query token requests with 401', async () => {
    const accepted = await bridge.triggerRoutine({
      tenantId: 'tenant-alpha',
      accountId: 'acct-user-1',
      targetAccountId: 'acct-grok-1',
      actorId: 'user-1',
      targetRoutineId: 'rt-research-01',
      webhookUrl: webhookStubUrl,
      idempotencyKey: 'idem-401-001',
      prompt: 'Auth guard test',
      auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
    })

    const baseCall = {
      jsonrpc: '2.0',
      id: 40,
      method: 'tools/call',
      params: {
        name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
        arguments: {
          requestId: accepted.run.requestId,
          correlationId: accepted.run.correlationId,
          accountId: 'acct-grok-1',
          targetRoutineId: 'rt-research-01',
          callbackIdempotencyKey: 'cb-401-1',
          outcome: 'completed',
          result: { text: 'unauth attempt' }
        }
      }
    }

    // Missing Bearer token -> 401
    const noAuth = await postMcpRpc('/mcp', baseCall, { bearerToken: null })
    expect(noAuth.status).toBe(401)

    // Wrong Bearer token -> 401
    const badBearer = await postMcpRpc('/mcp', baseCall, { bearerToken: 'wrong_token_00000000000' })
    expect(badBearer.status).toBe(401)

    // URL query token -> 401 URL_TOKEN_FORBIDDEN
    const queryToken = await postMcpRpc(`/mcp?token=${mcpCallbackTokenA}`, baseCall)
    expect(queryToken.status).toBe(401)
    expect((queryToken.json.error as { data: { code: string } }).data.code).toBe('URL_TOKEN_FORBIDDEN')

    // Invalid HMAC signature -> 401 SIGNATURE_INVALID
    const badSig = await postMcpRpc('/mcp', baseCall, {
      overrideSignature: `v1,${randomBytes(32).toString('base64')}`
    })
    expect(badSig.status).toBe(401)
    expect((badSig.json.error as { data: { code: string } }).data.code).toBe('SIGNATURE_INVALID')

    // Missing signature headers when requireCallbackSignature=true -> 401
    const noSig = await postMcpRpc('/mcp', baseCall, { sign: false })
    expect(noSig.status).toBe(401)

    // Revoked credential -> 401
    expect(bridge.revokeCallbackCredential('tok-alpha')).toBe(true)
    const revokedRes = await postMcpRpc('/mcp', baseCall)
    expect(revokedRes.status).toBe(401)

    // Trigger webhook URL with query token -> 401 URL_TOKEN_FORBIDDEN
    await expect(
      bridge.triggerRoutine({
        tenantId: 'tenant-alpha',
        accountId: 'acct-user-1',
        actorId: 'user-1',
        targetRoutineId: 'rt-research-01',
        webhookUrl: 'https://api.grok.com/v1/routines/rt-1?token=should_be_rejected',
        idempotencyKey: 'idem-query-tok',
        prompt: 'Should fail on query token'
      })
    ).rejects.toMatchObject({ code: 'URL_TOKEN_FORBIDDEN', status: 401 })

    // Trigger webhook upstream rejects bad trigger Bearer token -> 401 WEBHOOK_AUTH_REJECTED
    await expect(
      bridge.triggerRoutine({
        tenantId: 'tenant-alpha',
        accountId: 'acct-user-1',
        actorId: 'user-1',
        targetRoutineId: 'rt-research-01',
        webhookUrl: webhookStubUrl,
        idempotencyKey: 'idem-bad-trig-auth',
        prompt: 'Bad trigger bearer',
        auth: { bearerToken: 'wrong_trigger_bearer_1234', signingSecret: triggerWebhookSecret }
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED', status: 401 })
  })

  it('blocks SSRF (private IP, cloud metadata, HTTP, unapproved loopback, userinfo, non-official hosts, redirects) and public binds', async () => {
    // Official HTTPS URLs pass URL validation...
    expect(validateGrokWebhookUrl('https://api.grok.com/v1/routines/rt-1/trigger')).toMatchObject({
      hostname: 'api.grok.com',
      isLoopbackStub: false
    })
    // ...but default bridge refuses live outbound network calls to real Grok without explicit authorization!
    const prodBridge = new GrokRoutineBridge()
    await expect(
      prodBridge.triggerRoutine({
        tenantId: 'tenant-alpha',
        accountId: 'acct-1',
        actorId: 'user-1',
        targetRoutineId: 'rt-1',
        webhookUrl: 'https://api.grok.com/v1/routines/rt-1/trigger',
        idempotencyKey: 'idem-no-live',
        prompt: 'Never call live Grok without auth'
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403, details: { bridgeCode: 'LIVE_EXTERNAL_CALL_DISABLED' } })

    // Loopback blocked when allowLoopbackStub is false (default)
    expect(() => validateGrokWebhookUrl('http://127.0.0.1:18841/trigger')).toThrow(HubError)
    expect(() => validateGrokWebhookUrl('http://[::1]:18841/trigger')).toThrow(HubError)

    // IPv6 loopback [::1] is permitted ONLY when allowLoopbackStub: true
    expect(validateGrokWebhookUrl('http://[::1]:18841/trigger', { allowLoopbackStub: true })).toMatchObject({
      hostname: '::1',
      isLoopbackStub: true
    })

    // Even with allowLoopbackStub: true, every SSRF / non-official / non-HTTPS / userinfo URL is blocked
    const forbiddenUrls = [
      'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://10.0.0.1/internal',
      'http://172.16.0.5/internal',
      'http://192.168.1.10/internal',
      'http://100.64.0.1/cgnat',
      'http://0.0.0.0:8080/hook',
      'http://127.0.0.2:8080/hook',
      'http://localhost:8080/hook',
      'http://[fd00::1]:8080/hook',
      'http://[fe80::1]:8080/hook',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:127.0.0.1]:8080/hook',
      'http://api.grok.com/v1/routines/rt-1/trigger',
      'https://evil.example.com/v1/routines/rt-1/trigger',
      'https://api.grok.com.evil.com/v1/routines/rt-1/trigger',
      'https://attacker:pass@api.grok.com/v1/routines/rt-1/trigger',
      'file:///etc/passwd'
    ]
    for (const badUrl of forbiddenUrls) {
      expect(() => validateGrokWebhookUrl(badUrl, { allowLoopbackStub: true }), `Expected SSRF reject for ${badUrl}`).toThrow(HubError)
    }

    // 3xx Redirect SSRF guard
    webhookNextResponse = { status: 302, location: 'http://169.254.169.254/latest/meta-data/' }
    await expect(
      bridge.triggerRoutine({
        tenantId: 'tenant-alpha',
        accountId: 'acct-user-1',
        actorId: 'user-1',
        targetRoutineId: 'rt-research-01',
        webhookUrl: webhookStubUrl,
        idempotencyKey: 'idem-redirect-ssrf',
        prompt: 'Redirect test',
        auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403, details: { bridgeCode: 'REDIRECT_BLOCKED' } })

    // Oversized > 1 MiB webhook payload blocked with 413
    await expect(
      bridge.triggerRoutine({
        tenantId: 'tenant-alpha',
        accountId: 'acct-user-1',
        actorId: 'user-1',
        targetRoutineId: 'rt-research-01',
        webhookUrl: webhookStubUrl,
        idempotencyKey: 'idem-oversize',
        prompt: 'A'.repeat(1024 * 1024 + 128),
        auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
      })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', status: 413, details: { bridgeCode: 'PAYLOAD_TOO_LARGE' } })

    // Public bind on loopback MCP callback server is hard-blocked
    await expect(startLoopbackGrokMcpCallbackServer(bridge, { host: '0.0.0.0' })).rejects.toMatchObject({
      code: 'TLS_REQUIRED',
      status: 403
    })
  })

  it('enforces anti-loop, maxDepth, replay protection (±5m window + nonce dedup), and zero plaintext secrets in logs/errors', async () => {
    // 1. Self-trigger loop blocked
    await expect(
      bridge.triggerRoutine({
        tenantId: 'tenant-alpha',
        accountId: 'acct-grok-1',
        actorId: 'bot-grok',
        sourceBotId: 'rt-research-01',
        targetRoutineId: 'rt-research-01',
        webhookUrl: webhookStubUrl,
        idempotencyKey: 'idem-self-loop',
        prompt: 'Self trigger must fail',
        auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403, details: { bridgeCode: 'LOOP_DETECTED' } })

    // 2. Indirect cycle in correlationChain blocked
    await expect(
      bridge.triggerRoutine({
        tenantId: 'tenant-alpha',
        accountId: 'acct-user-1',
        targetAccountId: 'acct-grok-1',
        actorId: 'bot-dot',
        correlationChain: ['acct-grok-1:rt-research-01', 'dot-main'],
        targetRoutineId: 'rt-research-01',
        webhookUrl: webhookStubUrl,
        idempotencyKey: 'idem-cycle-loop',
        prompt: 'Cycle must fail',
        auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403, details: { bridgeCode: 'LOOP_DETECTED' } })

    // 3. Max depth exceeded (maxDepth = 3; 3 prior hops + 1 new = 4 > 3)
    await expect(
      bridge.triggerRoutine({
        tenantId: 'tenant-alpha',
        accountId: 'acct-user-1',
        targetAccountId: 'acct-grok-1',
        actorId: 'bot-muse',
        correlationChain: ['hop-1', 'hop-2', 'hop-3'],
        targetRoutineId: 'rt-research-01',
        webhookUrl: webhookStubUrl,
        idempotencyKey: 'idem-max-depth',
        prompt: 'Depth 4 exceeds maxDepth 3',
        auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403, details: { bridgeCode: 'MAX_DEPTH_EXCEEDED' } })

    // 4. Replay protection: stale timestamp (> 5 min old) & duplicate webhook-id rejected with 401
    const accepted = await bridge.triggerRoutine({
      tenantId: 'tenant-alpha',
      accountId: 'acct-user-1',
      targetAccountId: 'acct-grok-1',
      actorId: 'user-1',
      targetRoutineId: 'rt-research-01',
      webhookUrl: webhookStubUrl,
      idempotencyKey: 'idem-replay-001',
      prompt: 'Replay window check',
      auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
    })

    const cbBody = {
      jsonrpc: '2.0',
      id: 50,
      method: 'tools/call',
      params: {
        name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
        arguments: {
          requestId: accepted.run.requestId,
          correlationId: accepted.run.correlationId,
          accountId: 'acct-grok-1',
          targetRoutineId: 'rt-research-01',
          callbackIdempotencyKey: 'cb-replay-1',
          outcome: 'completed',
          result: { text: 'Valid output' }
        }
      }
    }

    // Timestamp 6 minutes in the past -> 401 REPLAY_DETECTED
    const expiredTs = await postMcpRpc('/mcp', cbBody, {
      timestampSec: Math.floor(clockMs / 1000) - 360
    })
    expect(expiredTs.status).toBe(401)
    expect((expiredTs.json.error as { data: { code: string } }).data.code).toBe('REPLAY_DETECTED')

    // Timestamp 6 minutes in the future -> 401 REPLAY_DETECTED
    const futureTs = await postMcpRpc('/mcp', cbBody, {
      timestampSec: Math.floor(clockMs / 1000) + 360
    })
    expect(futureTs.status).toBe(401)
    expect((futureTs.json.error as { data: { code: string } }).data.code).toBe('REPLAY_DETECTED')

    // Secret smuggling in MCP callback payload -> 422 SECRET_REJECTED
    const secretCb = await postMcpRpc('/mcp', {
      jsonrpc: '2.0',
      id: 51,
      method: 'tools/call',
      params: {
        name: GROK_ROUTINE_MCP_CALLBACK_TOOL_NAME,
        arguments: {
          requestId: accepted.run.requestId,
          correlationId: accepted.run.correlationId,
          accountId: 'acct-grok-1',
          targetRoutineId: 'rt-research-01',
          callbackIdempotencyKey: 'cb-secret-leak',
          outcome: 'completed',
          result: { text: `Leaked key sk-1234567890abcdef1234567890` }
        }
      }
    })
    expect(secretCb.status).toBe(422)
    expect((secretCb.json.error as { data: { code: string } }).data.code).toBe('SECRET_REJECTED')

    // Valid call with rotated space-delimited Standard Webhooks signature succeeds, then exact replay fails with 401 REPLAY_DETECTED
    const fixedWebhookId = 'cbmsg_replay_fixed_0001'
    const validSig = signStandardWebhook({
      webhookId: fixedWebhookId,
      timestampSec: Math.floor(clockMs / 1000),
      rawBody: JSON.stringify(cbBody),
      secret: mcpCallbackSigningSecret
    })['webhook-signature']
    const rotatedHeader = `v1,${randomBytes(32).toString('base64')} ${validSig}`
    const okFirst = await postMcpRpc('/mcp', cbBody, {
      webhookId: fixedWebhookId,
      overrideSignature: rotatedHeader
    })
    expect(okFirst.status).toBe(200)

    const replayed = await postMcpRpc('/mcp', cbBody, {
      webhookId: fixedWebhookId,
      overrideSignature: rotatedHeader
    })
    expect(replayed.status).toBe(401)
    expect((replayed.json.error as { data: { code: string } }).data.code).toBe('REPLAY_DETECTED')

    // 5. Secret smuggling in prompt blocked with 422 SECRET_REJECTED
    await expect(
      bridge.triggerRoutine({
        tenantId: 'tenant-alpha',
        accountId: 'acct-user-1',
        actorId: 'user-1',
        targetRoutineId: 'rt-research-01',
        webhookUrl: webhookStubUrl,
        idempotencyKey: 'idem-secret-prompt',
        prompt: `Do not leak ${triggerWebhookSecret}`,
        auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
      })
    ).rejects.toMatchObject({ code: 'SECRET_REJECTED', status: 422 })

    // 6. Zero plaintext secrets even if upstream 500 echoes back credentials in body
    webhookNextResponse = {
      status: 500,
      body: `upstream crash echoing Bearer ${triggerBearerToken} and ${triggerWebhookSecret}`
    }
    let caughtMessage = ''
    try {
      await bridge.triggerRoutine({
        tenantId: 'tenant-alpha',
        accountId: 'acct-user-1',
        actorId: 'user-1',
        targetRoutineId: 'rt-research-01',
        webhookUrl: webhookStubUrl,
        idempotencyKey: 'idem-upstream-500-echo',
        prompt: 'Trigger upstream 500 with echoed secret',
        auth: { bearerToken: triggerBearerToken, signingSecret: triggerWebhookSecret }
      })
    } catch (err) {
      caughtMessage = err instanceof Error ? err.message : String(err)
    }
    expect(caughtMessage).toContain('HTTP 500')

    const serializedAuditAndViews = JSON.stringify({
      caughtMessage,
      auditLog: bridge.getAuditLog(),
      runView: bridge.getRun(accepted.run.requestId, { tenantId: 'tenant-alpha' })
    })
    for (const secret of [
      triggerBearerToken,
      triggerWebhookSecret,
      mcpCallbackTokenA,
      mcpCallbackTokenB,
      mcpCallbackTokenScoped,
      mcpCallbackSigningSecret
    ]) {
      expect(serializedAuditAndViews).not.toContain(secret)
    }
  })
})
