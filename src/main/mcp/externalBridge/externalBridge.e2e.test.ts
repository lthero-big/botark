import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  createLegacyGrokBridgeAdapter,
  createSyntheticMultiBotSuite,
  ExternalBotAdapterRouter,
  ExternalApprovalCoordinator,
  ExternalScopedTokenStore,
  ExternalSlidingWindowRateLimiter,
  startExternalMcpDelegationServer,
  type ExternalBotTarget,
  type RunningExternalMcpServer
} from './index'

const PUBLIC_RESOURCE = 'https://hub.botark.example/mcp'
const AUTH_SERVER = 'https://auth.botark.example'

const CORE_TARGETS: ExternalBotTarget[] = [
  { platformId: 'grok', accountId: 'acc-grok-1', agentId: 'grok-research' },
  { platformId: 'dot', accountId: 'acc-dot-1', agentId: 'dot-primary' },
  { platformId: 'meta-muse', accountId: 'acc-muse-1', agentId: 'muse-studio' },
  { platformId: 'gemini', accountId: 'acc-gem-1', agentId: 'gemini-api' },
  { platformId: 'gemini-web', accountId: 'acc-gweb-1', agentId: 'gemini-web-gems' }
]

const UNAUTHORIZED_GROK: ExternalBotTarget = {
  platformId: 'grok',
  accountId: 'acc-grok-1',
  agentId: 'grok-private'
}

describe('External Multi-Bot MCP Delegation Bridge (E2E over Streamable HTTP)', () => {
  let server: RunningExternalMcpServer | undefined
  const clients: Client[] = []

  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => undefined)
    await server?.close()
    server = undefined
  })

  async function connectMcpClient(url: string, bearerToken: string, name = 'chatgpt-dot-client'): Promise<Client> {
    const client = new Client({ name, version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${bearerToken}` } }
    })
    await client.connect(transport)
    clients.push(client)
    return client
  }

  function parseJson(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
    const content = result.content as Array<{ type: string; text: string }>
    return JSON.parse(content[0]!.text) as Record<string, unknown>
  }

  async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs = 1_500): Promise<T> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const value = await fn()
      if (value !== undefined) return value
      await new Promise((r) => setTimeout(r, 10))
    }
    throw new Error('Timed out waiting for condition')
  }

  it('serves RFC 9728 OAuth Protected Resource Metadata, rejects unauthenticated/query-token/non-HTTPS/Origin/expired/wrong-audience requests, and exposes sanitized /healthz', async () => {
    let nowMs = 1_750_000_000_000
    const suite = createSyntheticMultiBotSuite()
    const tokenStore = new ExternalScopedTokenStore({
      resourceAudience: PUBLIC_RESOURCE,
      globalAllowlist: CORE_TARGETS,
      now: () => nowMs
    })
    const valid = tokenStore.issueToken({
      tenantId: 'tenant-a',
      accountId: 'user-1',
      deviceId: 'dev-phone-1',
      label: 'Dot Official Client',
      clientName: 'chatgpt-dot-web',
      callerBotId: 'dot:acc-dot-1:dot-primary',
      scopes: ['bots:discover', 'bridge:status'],
      allowedBots: CORE_TARGETS,
      resourceAudience: PUBLIC_RESOURCE,
      ttlMs: 10_000
    })
    const wrongAud = tokenStore.issueToken({
      tenantId: 'tenant-a',
      accountId: 'user-1',
      deviceId: 'dev-phone-1',
      label: 'Wrong Audience',
      clientName: 'other-client',
      scopes: ['bots:discover'],
      allowedBots: CORE_TARGETS,
      resourceAudience: 'https://other.service.example/mcp',
      ttlMs: 10_000
    })

    server = await startExternalMcpDelegationServer({
      tokenStore,
      router: suite.router,
      publicResourceUrl: PUBLIC_RESOURCE,
      authorizationServers: [AUTH_SERVER]
    })

    // 1. Unauthenticated healthz contains zero secrets/tokens/accounts.
    const healthRes = await fetch(server.healthUrl)
    expect(healthRes.status).toBe(200)
    const healthJson = (await healthRes.json()) as Record<string, unknown>
    expect(healthJson['ok']).toBe(true)
    expect(healthJson['service']).toBe('botark-external-mcp-bridge')
    expect(JSON.stringify(healthJson)).not.toContain(valid.bearerToken)

    // 2. RFC 9728 Protected Resource Metadata discovery.
    const metaRes = await fetch(server.protectedResourceMetadataUrl)
    expect(metaRes.status).toBe(200)
    const meta = (await metaRes.json()) as Record<string, unknown>
    expect(meta['resource']).toBe(PUBLIC_RESOURCE)
    expect(meta['authorization_servers']).toEqual([AUTH_SERVER])
    expect(meta['bearer_methods_supported']).toEqual(['header'])

    // 3. Unauthenticated request returns 401 with RFC 9728 WWW-Authenticate resource_metadata.
    const unauth = await fetch(server.mcpUrl, { method: 'POST', body: '{}' })
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get('www-authenticate')).toContain('resource_metadata="https://hub.botark.example/.well-known/oauth-protected-resource"')

    // 4. URL query token is hard-rejected (Hub rev6 / RHEA-622).
    const queryTok = await fetch(`${server.mcpUrl}?access_token=${valid.bearerToken}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${valid.bearerToken}` },
      body: '{}'
    })
    expect(queryTok.status).toBe(400)
    expect(await queryTok.json()).toMatchObject({ error: 'query_token_forbidden' })

    // 5. Plaintext remote forwarded HTTP is rejected (HTTPS mandatory for remote access).
    const httpForwarded = await fetch(server.mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${valid.bearerToken}`,
        'X-Forwarded-Proto': 'http'
      },
      body: '{}'
    })
    expect(httpForwarded.status).toBe(403)
    expect(await httpForwarded.json()).toMatchObject({ error: 'https_required' })

    // 6. Browser Origin header is rejected (CSRF / DNS rebinding defense).
    const browserOrigin = await fetch(server.mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${valid.bearerToken}`,
        Origin: 'https://evil.example'
      },
      body: '{}'
    })
    expect(browserOrigin.status).toBe(403)

    // 7. Wrong RFC 8707 audience token is rejected with 401 invalid_audience.
    const badAud = await fetch(server.mcpUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${wrongAud.bearerToken}` },
      body: '{}'
    })
    expect(badAud.status).toBe(401)
    expect(await badAud.json()).toMatchObject({ error: 'invalid_audience' })

    // 8. Valid MCP client connects and lists all 7 external delegation tools.
    const client = await connectMcpClient(server.mcpUrl, valid.bearerToken)
    const listed = await client.listTools()
    expect(listed.tools.map((t) => t.name).sort()).toEqual([
      'cancel_delegation',
      'delegate_to_bot',
      'discover_bots',
      'follow_up_delegation',
      'get_bridge_status',
      'get_delegation_result',
      'get_delegation_status'
    ])

    const status = parseJson(await client.callTool({ name: 'get_bridge_status', arguments: {} }))
    expect(status['ok']).toBe(true)
    expect(status['security_posture']).toMatchObject({
      fail_closed: true,
      https_required_for_remote: true,
      query_token_forbidden: true,
      default_public_exposure: false
    })

    // 9. Advance clock past short token TTL -> 401 token_expired.
    nowMs += 11_000
    const expired = await fetch(server.mcpUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${valid.bearerToken}` },
      body: '{}'
    })
    expect(expired.status).toBe(401)
    expect(await expired.json()).toMatchObject({ error: 'token_expired' })
  })

  it('executes full discover -> async delegate (with partial result + DM return) -> status -> result -> bounded follow-up flow across multiple platforms while preventing unauthorized bot enumeration', async () => {
    const suite = createSyntheticMultiBotSuite()
    suite.setBehavior('grok:acc-grok-1:grok-research', {
      delayMs: 140,
      partialChunks: ['Scanning papers...', 'Drafting comparison table...']
    })

    const tokenStore = new ExternalScopedTokenStore({
      resourceAudience: PUBLIC_RESOURCE,
      globalAllowlist: CORE_TARGETS
    })
    const dotCaller = tokenStore.issueToken({
      tenantId: 'tenant-a',
      accountId: 'user-1',
      deviceId: 'dev-dot-1',
      label: 'ChatGPT Dot Connector',
      clientName: 'chatgpt-dot-web',
      callerBotId: 'dot:acc-dot-1:dot-primary',
      scopes: ['bots:discover', 'bots:delegate', 'delegations:read', 'delegations:cancel', 'delegations:follow_up'],
      // Deliberately request UNAUTHORIZED_GROK too; global allowlist intersection must exclude it.
      allowedBots: [...CORE_TARGETS, UNAUTHORIZED_GROK],
      resourceAudience: PUBLIC_RESOURCE
    })

    server = await startExternalMcpDelegationServer({
      tokenStore,
      router: suite.router,
      publicResourceUrl: PUBLIC_RESOURCE,
      authorizationServers: [AUTH_SERVER],
      policies: { 'bots:delegate': 'allow', 'delegations:follow_up': 'allow' },
      defaultWaitMs: 60,
      maxFollowUps: 1
    })

    const client = await connectMcpClient(server.mcpUrl, dotCaller.bearerToken)

    // 1. Discover authorized bots (5 allowed; grok-private MUST NOT appear).
    const discovered = parseJson(await client.callTool({ name: 'discover_bots', arguments: {} }))
    const bots = discovered['bots'] as Array<Record<string, unknown>>
    const botIds = bots.map((b) => b['bot_id'])
    expect(botIds).toHaveLength(5)
    expect(botIds).not.toContain('grok:acc-grok-1:grok-private')

    // Filter by capability=coding -> Gemini API only.
    const codingOnly = parseJson(await client.callTool({ name: 'discover_bots', arguments: { capability: 'coding' } }))
    expect((codingOnly['bots'] as Array<Record<string, unknown>>).map((b) => b['bot_id'])).toEqual([
      'gemini:acc-gem-1:gemini-api'
    ])

    // 2. Delegate long-running task to Grok (needs approval because descriptor.approvalRequired=true).
    const delegatePromise = client.callTool({
      name: 'delegate_to_bot',
      arguments: {
        bot_id: 'grok:acc-grok-1:grok-research',
        task: 'Compare remote MCP OAuth 2.1 vs static Bearer tokens',
        delivery_mode: 'dm_return',
        reply_channel: 'dm:dot-thread-42',
        wait_ms: 55,
        context_snippets: [
          {
            id: 'snip-1',
            source_label: 'user_note',
            text: 'Focus on RFC 9728 discovery and token revocation.',
            explicitly_authorized: true
          }
        ]
      }
    })

    const pending = await waitFor(() => server!.approvals.list()[0])
    expect(pending.targetBotId).toBe('grok:acc-grok-1:grok-research')
    expect(server.approvals.decide(pending.id, 'allow_once').ok).toBe(true)

    const initial = parseJson(await delegatePromise)
    const requestId = initial['request_id'] as string
    expect(requestId).toMatch(/^req_/)
    expect(initial['status']).toBe('running')
    expect(initial['attribution']).toMatchObject({
      bot_id: 'grok:acc-grok-1:grok-research',
      platform_id: 'grok',
      verified_source: true
    })

    // 3. Poll status until completed; verify partial result / completion and DM return archive.
    const finalStatus = await waitFor(async () => {
      const res = parseJson(await client.callTool({ name: 'get_delegation_status', arguments: { request_id: requestId } }))
      return res['status'] === 'completed' ? res : undefined
    })
    expect(finalStatus['can_follow_up']).toBe(true)

    const finalResult = parseJson(await client.callTool({ name: 'get_delegation_result', arguments: { request_id: requestId } }))
    expect(finalResult['status']).toBe('completed')
    expect(String(finalResult['result'])).toContain('Scanning papers...')
    expect(String(finalResult['result'])).toContain('used 1 authorized snippet(s)')
    expect(finalResult['delivery']).toMatchObject({
      mode: 'dm_return',
      channel: 'dm:dot-thread-42',
      status: 'delivered'
    })
    expect(finalResult['untrusted_data_notice']).toBeTruthy()
    expect(server.dmDeliveries).toHaveLength(1)

    // 4. Bounded follow-up #1 succeeds (needs approval); both direct follow-up #2 and chained follow-up on fu1 hit maxFollowUps=1 limit.
    const fu1Promise = client.callTool({
      name: 'follow_up_delegation',
      arguments: {
        parent_request_id: requestId,
        question: 'Summarize the revocation difference in 2 bullets.',
        idempotency_key: 'fu-idem-1',
        wait_ms: 500
      }
    })
    const fuApproval = await waitFor(() => server!.approvals.list()[0])
    server.approvals.decide(fuApproval.id, 'allow_once')
    const fu1 = parseJson(await fu1Promise)
    expect(fu1['status']).toBe('completed')
    expect(fu1['parent_request_id']).toBe(requestId)
    expect(String(fu1['result'])).toContain('[follow-up]')

    // Verify status on fu1 reflects tree-wide count (follow_ups_used=1, can_follow_up=false).
    const fu1Status = parseJson(
      await client.callTool({ name: 'get_delegation_status', arguments: { request_id: fu1['request_id'] } })
    )
    expect(fu1Status['follow_ups_used']).toBe(1)
    expect(fu1Status['can_follow_up']).toBe(false)

    // Direct 2nd follow-up on root request is blocked.
    const fu2Res = await client.callTool({
      name: 'follow_up_delegation',
      arguments: {
        parent_request_id: requestId,
        question: 'One more question beyond limit'
      }
    })
    expect(fu2Res.isError).toBe(true)
    expect(parseJson(fu2Res)).toMatchObject({ error: 'follow_up_limit_reached', max_follow_ups: 1 })

    // Chained follow-up using parent_request_id=fu1.request_id is ALSO blocked (no infinite chain bypass).
    const chainedFuRes = await client.callTool({
      name: 'follow_up_delegation',
      arguments: {
        parent_request_id: fu1['request_id'],
        question: 'Attempt chained follow-up bypass on fu1'
      }
    })
    expect(chainedFuRes.isError).toBe(true)
    expect(parseJson(chainedFuRes)).toMatchObject({ error: 'follow_up_limit_reached', max_follow_ups: 1 })
  })

  it('honestly distinguishes remote cancellation (Gemini API) vs local-wait-only cancellation (Gemini Web), surfaces Meta Muse provider approval, and wraps legacy Grok dispatch', async () => {
    const suite = createSyntheticMultiBotSuite()
    suite.setBehavior('gemini:acc-gem-1:gemini-api', { delayMs: 2_000 })
    suite.setBehavior('gemini-web:acc-gweb-1:gemini-web-gems', { delayMs: 2_000 })
    suite.setBehavior('meta-muse:acc-muse-1:muse-studio', {
      requireProviderApprovalReason: 'Muse egress.approvals required for external connector call'
    })

    const tokenStore = new ExternalScopedTokenStore({
      resourceAudience: PUBLIC_RESOURCE,
      globalAllowlist: CORE_TARGETS
    })
    const caller = tokenStore.issueToken({
      tenantId: 'tenant-a',
      accountId: 'user-1',
      deviceId: 'dev-1',
      label: 'Multi-Target Tester',
      clientName: 'mcp-test-client',
      scopes: ['bots:discover', 'bots:delegate', 'delegations:read', 'delegations:cancel', 'delegations:follow_up'],
      allowedBots: CORE_TARGETS,
      resourceAudience: PUBLIC_RESOURCE
    })

    server = await startExternalMcpDelegationServer({
      tokenStore,
      router: suite.router,
      publicResourceUrl: PUBLIC_RESOURCE,
      authorizationServers: [AUTH_SERVER],
      policies: { 'bots:delegate': 'allow' },
      defaultWaitMs: 25
    })
    const client = await connectMcpClient(server.mcpUrl, caller.bearerToken)

    // 1. Gemini API supports genuine remote cancel -> cancellation_mode = remote_cancelled.
    const gemStart = parseJson(
      await client.callTool({
        name: 'delegate_to_bot',
        arguments: { bot_id: 'gemini:acc-gem-1:gemini-api', task: 'Run long code analysis', wait_ms: 20 }
      })
    )
    expect(gemStart['status']).toBe('running')
    const gemCancel = parseJson(
      await client.callTool({ name: 'cancel_delegation', arguments: { request_id: gemStart['request_id'] } })
    )
    expect(gemCancel).toMatchObject({ ok: true, status: 'cancelled', cancellation_mode: 'remote_cancelled' })
    expect(suite.remoteCancellations).toContain(gemStart['request_id'])

    // 2. Gemini Web has NO remote cancel API -> honestly reports local_wait_aborted.
    const gwebPromise = client.callTool({
      name: 'delegate_to_bot',
      arguments: { bot_id: 'gemini-web:acc-gweb-1:gemini-web-gems', task: 'Draft outline via Gems', wait_ms: 20 }
    })
    const gwebApr = await waitFor(() => server!.approvals.list()[0])
    server.approvals.decide(gwebApr.id, 'allow_once')
    const gwebStart = parseJson(await gwebPromise)
    expect(gwebStart['status']).toBe('running')
    const gwebCancel = parseJson(
      await client.callTool({ name: 'cancel_delegation', arguments: { request_id: gwebStart['request_id'] } })
    )
    expect(gwebCancel).toMatchObject({ ok: true, status: 'cancelled', cancellation_mode: 'local_wait_aborted' })

    // 3. Meta Muse provider-side egress approval failure is surfaced transparently, never faked.
    const musePromise = client.callTool({
      name: 'delegate_to_bot',
      arguments: { bot_id: 'meta-muse:acc-muse-1:muse-studio', task: 'Post summary via Muse connector', wait_ms: 200 }
    })
    const museApr = await waitFor(() => server!.approvals.list()[0])
    server.approvals.decide(museApr.id, 'allow_once')
    const museRes = await musePromise
    expect(museRes.isError).toBe(true)
    expect(String(parseJson(museRes)['error'])).toContain('egress.approvals')

    // 4. Verify legacy Grok compatibility shim plugs cleanly into ExternalBotAdapterRouter.
    const legacyRun = vi.fn(async () => 'Legacy Grok reply')
    const legacyRouter = new ExternalBotAdapterRouter().register(
      createLegacyGrokBridgeAdapter({
        listGrokAgents: async () => [
          {
            accountId: 'acc-legacy',
            agentId: 'grok-1',
            id: 'acc-legacy:grok-1',
            name: 'Legacy Grok Bot',
            description: 'Wrapped dispatchGrok target',
            accountLabel: 'legacy@example.test'
          }
        ],
        runDelegatedGrokTask: legacyRun
      })
    )
    const legacyBots = await legacyRouter.listBots([{ platformId: 'grok', accountId: 'acc-legacy', agentId: 'grok-1' }])
    expect(legacyBots[0]?.botId).toBe('grok:acc-legacy:grok-1')
    expect(legacyBots[0]?.supportsRemoteCancel).toBe(false)
    const legacyOut = await legacyRouter.dispatch({
      requestId: 'req_legacy_1',
      target: { platformId: 'grok', accountId: 'acc-legacy', agentId: 'grok-1' },
      task: 'Check status',
      authorizedSnippets: [],
      isFollowUp: false,
      signal: new AbortController().signal
    })
    expect(legacyOut.text).toBe('Legacy Grok reply')
    expect(legacyRun).toHaveBeenCalledTimes(1)
  })

  it('enforces Hub rev6 authorization, cross-owner isolation, approval-denied/timeout/mid-approval revocation, and mid-flight device kill switch', async () => {
    const suite = createSyntheticMultiBotSuite()
    suite.setBehavior('gemini:acc-gem-1:gemini-api', { delayMs: 1_500 })

    const tokenStore = new ExternalScopedTokenStore({
      resourceAudience: PUBLIC_RESOURCE,
      globalAllowlist: CORE_TARGETS
    })
    // Caller A: read-only scope (no bots:delegate).
    const readOnlyTok = tokenStore.issueToken({
      tenantId: 'tenant-a',
      accountId: 'user-a',
      deviceId: 'dev-a1',
      label: 'ReadOnly Token',
      clientName: 'voice-readonly',
      scopes: ['bots:discover', 'delegations:read'],
      allowedBots: CORE_TARGETS,
      resourceAudience: PUBLIC_RESOURCE
    })
    // Caller B: full scope on device dev-b1.
    const callerBTok = tokenStore.issueToken({
      tenantId: 'tenant-a',
      accountId: 'user-b',
      deviceId: 'dev-b1',
      label: 'User B Token',
      clientName: 'chatgpt-dot-web',
      scopes: ['bots:discover', 'bots:delegate', 'delegations:read', 'delegations:cancel', 'delegations:follow_up'],
      allowedBots: CORE_TARGETS,
      resourceAudience: PUBLIC_RESOURCE
    })
    // Caller C: different account attempting cross-account read/cancel.
    const callerCTok = tokenStore.issueToken({
      tenantId: 'tenant-a',
      accountId: 'user-c',
      deviceId: 'dev-c1',
      label: 'User C Token',
      clientName: 'chatgpt-dot-web',
      scopes: ['bots:discover', 'bots:delegate', 'delegations:read', 'delegations:cancel'],
      allowedBots: CORE_TARGETS,
      resourceAudience: PUBLIC_RESOURCE
    })

    const approvals = new ExternalApprovalCoordinator({ timeoutMs: 80 })
    server = await startExternalMcpDelegationServer({
      tokenStore,
      router: suite.router,
      publicResourceUrl: PUBLIC_RESOURCE,
      authorizationServers: [AUTH_SERVER],
      approvals,
      policies: { 'bots:delegate': 'ask' },
      defaultWaitMs: 30
    })

    const clientReadOnly = await connectMcpClient(server.mcpUrl, readOnlyTok.bearerToken, 'readonly')
    const clientB = await connectMcpClient(server.mcpUrl, callerBTok.bearerToken, 'user-b')
    const clientC = await connectMcpClient(server.mcpUrl, callerCTok.bearerToken, 'user-c')

    // 1. Missing scope fails closed (0 adapter calls).
    const deniedScope = await clientReadOnly.callTool({
      name: 'delegate_to_bot',
      arguments: { bot_id: 'gemini:acc-gem-1:gemini-api', task: 'Should fail' }
    })
    expect(deniedScope.isError).toBe(true)
    expect(parseJson(deniedScope)).toMatchObject({ error: 'insufficient_scope', required_scope: 'bots:delegate' })

    // 2. Unauthorized bot target rejected.
    const deniedBot = await clientB.callTool({
      name: 'delegate_to_bot',
      arguments: { bot_id: 'grok:acc-grok-1:grok-private', task: 'Unauthorized target' }
    })
    expect(deniedBot.isError).toBe(true)
    expect(parseJson(deniedBot)).toMatchObject({ error: 'bot_not_allowed' })

    // 3. Approval timeout auto-denies and prevents follow-up on non-completed parent.
    const timedOutCall = await clientB.callTool({
      name: 'delegate_to_bot',
      arguments: { bot_id: 'gemini:acc-gem-1:gemini-api', task: 'Nobody clicks approve' }
    })
    expect(timedOutCall.isError).toBe(true)
    const timedOutJson = parseJson(timedOutCall)
    expect(timedOutJson['error']).toBe('approval_timeout')

    const illegalFollowUp = await clientB.callTool({
      name: 'follow_up_delegation',
      arguments: { parent_request_id: timedOutJson['request_id'], question: 'Bypass approval?' }
    })
    expect(illegalFollowUp.isError).toBe(true)
    expect(parseJson(illegalFollowUp)).toMatchObject({ error: 'parent_not_completed' })

    // 4. Narrowing allowlist during approval -> post-approval live scope re-check fails closed (0 adapter calls!).
    const callsBeforeNarrow = suite.calls.length
    const narrowPromise = clientB.callTool({
      name: 'delegate_to_bot',
      arguments: { bot_id: 'grok:acc-grok-1:grok-research', task: 'Will be narrowed out' }
    })
    const narrowApr = await waitFor(() => server!.approvals.list()[0])
    tokenStore.setDeviceAllowlist('tenant-a', 'dev-b1', [{ platformId: 'gemini', accountId: 'acc-gem-1', agentId: 'gemini-api' }])
    server.approvals.decide(narrowApr.id, 'allow_once')
    const narrowRes = await narrowPromise
    expect(narrowRes.isError).toBe(true)
    expect(parseJson(narrowRes)).toMatchObject({ error: 'bot_not_allowed' })
    expect(suite.calls.length).toBe(callsBeforeNarrow)

    // 5. Cross-account isolation: User B starts a delegation, User C cannot read or cancel it.
    const startBPromise = clientB.callTool({
      name: 'delegate_to_bot',
      arguments: { bot_id: 'gemini:acc-gem-1:gemini-api', task: 'Private task for B', wait_ms: 25 }
    })
    const aprB = await waitFor(() => server!.approvals.list()[0])
    server.approvals.decide(aprB.id, 'allow_once')
    const startedB = parseJson(await startBPromise)
    expect(startedB['status']).toBe('running')

    const crossRead = await clientC.callTool({
      name: 'get_delegation_result',
      arguments: { request_id: startedB['request_id'] }
    })
    expect(crossRead.isError).toBe(true)
    expect(parseJson(crossRead)).toMatchObject({ status: 'not_found' })

    const crossCancel = await clientC.callTool({
      name: 'cancel_delegation',
      arguments: { request_id: startedB['request_id'] }
    })
    expect(crossCancel.isError).toBe(true)
    expect(parseJson(crossCancel)).toMatchObject({ error: 'not_found' })

    // 6. Lost-device instant revocation aborts in-flight execution and returns HTTP 401.
    const inFlightResPromise = fetch(server.mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${callerBTok.bearerToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: {
          name: 'delegate_to_bot',
          arguments: { bot_id: 'gemini:acc-gem-1:gemini-api', task: 'Revoke device mid-run', wait_ms: 1_000 }
        }
      })
    })
    const aprMid = await waitFor(() => server!.approvals.list()[0])
    server.approvals.decide(aprMid.id, 'allow_once')
    await waitFor(() => suite.calls.find((c) => c.task === 'Revoke device mid-run'))

    tokenStore.revokeDevice('tenant-a', 'dev-b1')
    server.abortDevice('tenant-a', 'dev-b1')

    const revokedHttpRes = await inFlightResPromise
    expect(revokedHttpRes.status).toBe(401)
    expect(await revokedHttpRes.json()).toEqual({ error: 'token_revoked' })
  })

  it('blocks self-delegation/loops, enforces idempotency and rate limits, rejects unauthorized context & secrets, and keeps audit logs secret-free', async () => {
    const suite = createSyntheticMultiBotSuite()
    const tokenStore = new ExternalScopedTokenStore({
      resourceAudience: PUBLIC_RESOURCE,
      globalAllowlist: CORE_TARGETS
    })
    const caller = tokenStore.issueToken({
      tenantId: 'tenant-a',
      accountId: 'user-1',
      deviceId: 'dev-loop-1',
      label: 'Dot Loop Tester',
      clientName: 'chatgpt-dot-web',
      callerBotId: 'dot:acc-dot-1:dot-primary',
      scopes: ['bots:discover', 'bots:delegate', 'delegations:read'],
      allowedBots: CORE_TARGETS,
      resourceAudience: PUBLIC_RESOURCE
    })

    server = await startExternalMcpDelegationServer({
      tokenStore,
      router: suite.router,
      publicResourceUrl: PUBLIC_RESOURCE,
      authorizationServers: [AUTH_SERVER],
      policies: { 'bots:delegate': 'allow' },
      rateLimiter: new ExternalSlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 2, maxCharsPerWindow: 20_000 }),
      maxLoopDepth: 2
    })
    const client = await connectMcpClient(server.mcpUrl, caller.bearerToken)

    // 1. Self-delegation blocked (dot -> dot).
    const selfCall = await client.callTool({
      name: 'delegate_to_bot',
      arguments: { bot_id: 'dot:acc-dot-1:dot-primary', task: 'Ask myself recursively' }
    })
    expect(selfCall.isError).toBe(true)
    expect(parseJson(selfCall)).toMatchObject({ error: 'self_delegation_blocked' })

    // 2. Indirect loop blocked (target already in correlation_chain.visited_bot_ids).
    const loopCall = await client.callTool({
      name: 'delegate_to_bot',
      arguments: {
        bot_id: 'gemini:acc-gem-1:gemini-api',
        task: 'Cycle back',
        correlation_chain: {
          root_correlation_id: 'corr_test_1',
          visited_bot_ids: ['dot:acc-dot-1:dot-primary', 'gemini:acc-gem-1:gemini-api'],
          depth: 1
        }
      }
    })
    expect(loopCall.isError).toBe(true)
    expect(parseJson(loopCall)).toMatchObject({ error: 'delegation_loop_detected' })

    // 2b. Forged depth: 0 cannot bypass maxLoopDepth when visited_bot_ids already reached maxLoopDepth=2.
    const forgedDepthCall = await client.callTool({
      name: 'delegate_to_bot',
      arguments: {
        bot_id: 'gemini:acc-gem-1:gemini-api',
        task: 'Attempt to bypass depth limit by forging depth=0',
        correlation_chain: {
          root_correlation_id: 'corr_forged_1',
          visited_bot_ids: [
            'dot:acc-dot-1:dot-primary',
            'grok:acc-grok-1:grok-research',
            'meta-muse:acc-muse-1:muse-studio'
          ],
          depth: 0
        }
      }
    })
    expect(forgedDepthCall.isError).toBe(true)
    expect(parseJson(forgedDepthCall)).toMatchObject({ error: 'max_depth_exceeded' })

    // 3. Unauthorized private context snippet blocked (explicitly_authorized=false).
    const unauthCtx = await client.callTool({
      name: 'delegate_to_bot',
      arguments: {
        bot_id: 'gemini:acc-gem-1:gemini-api',
        task: 'Summarize this',
        context_snippets: [
          {
            id: 'private-dm-1',
            source_label: 'private_chat',
            text: 'Entire private conversation transcript',
            explicitly_authorized: false
          }
        ]
      }
    })
    expect(unauthCtx.isError).toBe(true)
    expect(parseJson(unauthCtx)).toMatchObject({ error: 'unauthorized_context_rejected' })

    // 4. Secret / API key (including real-format Google AIzaSy...) leak in task payload blocked and redacted in audit log.
    const fakeSecret = 'sk-proj-SYNTHETICSECRET1234567890ABCD'
    const secretCall = await client.callTool({
      name: 'delegate_to_bot',
      arguments: {
        bot_id: 'gemini:acc-gem-1:gemini-api',
        task: `Please test with api_key=${fakeSecret}`
      }
    })
    expect(secretCall.isError).toBe(true)
    expect(parseJson(secretCall)).toMatchObject({ error: 'secret_payload_rejected' })

    const fakeGoogleKey = 'AIzaSySyntheticGeminiKey1234567890ABCD'
    const googleSecretCall = await client.callTool({
      name: 'delegate_to_bot',
      arguments: {
        bot_id: 'gemini:acc-gem-1:gemini-api',
        task: `Use key ${fakeGoogleKey} to fetch data`
      }
    })
    expect(googleSecretCall.isError).toBe(true)
    expect(parseJson(googleSecretCall)).toMatchObject({ error: 'secret_payload_rejected' })

    const serializedAudit = JSON.stringify(server.auditLog.list(50))
    expect(serializedAudit).not.toContain(fakeSecret)
    expect(serializedAudit).not.toContain(fakeGoogleKey)

    // 5. Idempotency: identical key + payload returns same request_id without re-invoking adapter; different payload conflicts.
    const first = parseJson(
      await client.callTool({
        name: 'delegate_to_bot',
        arguments: {
          bot_id: 'gemini:acc-gem-1:gemini-api',
          task: 'Idempotent benchmark task',
          idempotency_key: 'idem-001'
        }
      })
    )
    expect(first['status']).toBe('completed')
    expect(suite.calls).toHaveLength(1)

    const replay = parseJson(
      await client.callTool({
        name: 'delegate_to_bot',
        arguments: {
          bot_id: 'gemini:acc-gem-1:gemini-api',
          task: 'Idempotent benchmark task',
          idempotency_key: 'idem-001'
        }
      })
    )
    expect(replay['request_id']).toBe(first['request_id'])
    expect(replay['idempotent_replay']).toBe(true)
    expect(suite.calls).toHaveLength(1)

    const conflict = await client.callTool({
      name: 'delegate_to_bot',
      arguments: {
        bot_id: 'gemini:acc-gem-1:gemini-api',
        task: 'Different payload with same key',
        idempotency_key: 'idem-001'
      }
    })
    expect(conflict.isError).toBe(true)
    expect(parseJson(conflict)).toMatchObject({ error: 'idempotency_conflict' })

    // 6. Rate limiter triggers on 3rd non-replayed delegation within window (maxRequests=2).
    const second = parseJson(
      await client.callTool({
        name: 'delegate_to_bot',
        arguments: { bot_id: 'gemini:acc-gem-1:gemini-api', task: 'Second allowed task' }
      })
    )
    expect(second['status']).toBe('completed')

    const third = await client.callTool({
      name: 'delegate_to_bot',
      arguments: { bot_id: 'gemini:acc-gem-1:gemini-api', task: 'Third task exceeds rate limit' }
    })
    expect(third.isError).toBe(true)
    expect(parseJson(third)).toMatchObject({ error: 'rate_limited' })
  })

  it('supports cancelling pending_approval before dispatch and enforces additive Cloudflare Access 403 gate', async () => {
    const suite = createSyntheticMultiBotSuite()
    const tokenStore = new ExternalScopedTokenStore({
      resourceAudience: PUBLIC_RESOURCE,
      globalAllowlist: CORE_TARGETS
    })
    const tok = tokenStore.issueToken({
      tenantId: 'tenant-a',
      accountId: 'user-1',
      deviceId: 'dev-access-1',
      label: 'Access Gated Caller',
      clientName: 'chatgpt-dot-web',
      scopes: ['bots:discover', 'bots:delegate', 'delegations:read', 'delegations:cancel', 'delegations:follow_up'],
      allowedBots: CORE_TARGETS,
      resourceAudience: PUBLIC_RESOURCE
    })

    server = await startExternalMcpDelegationServer({
      tokenStore,
      router: suite.router,
      publicResourceUrl: PUBLIC_RESOURCE,
      authorizationServers: [AUTH_SERVER],
      policies: { 'bots:delegate': 'ask' },
      verifyAccess: async (headers) => {
        if (headers['cf-access-jwt-assertion'] === 'valid-synthetic-cf-assertion') {
          return { ok: true, identity: 'owner@example.test' }
        }
        return { ok: false, reason: 'access_missing' }
      }
    })

    // 1. Missing Cloudflare Access header fails closed with 403 before MCP dispatch.
    const blocked = await fetch(server.mcpUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok.bearerToken}`, 'Content-Type': 'application/json' },
      body: '{}'
    })
    expect(blocked.status).toBe(403)
    expect(await blocked.json()).toEqual({ error: 'access_forbidden' })

    // 2. With verified Access header, cancel a pending_approval request before execution.
    const client = new Client({ name: 'cf-access-client', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(server.mcpUrl), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${tok.bearerToken}`,
          'cf-access-jwt-assertion': 'valid-synthetic-cf-assertion'
        }
      }
    })
    await client.connect(transport)
    clients.push(client)

    const delegatePromise = client.callTool({
      name: 'delegate_to_bot',
      arguments: { bot_id: 'grok:acc-grok-1:grok-research', task: 'Cancel before approval' }
    })
    const pending = await waitFor(() => server!.approvals.list()[0])
    expect(pending.requestId).toBeTruthy()

    const cancelRes = parseJson(
      await client.callTool({ name: 'cancel_delegation', arguments: { request_id: pending.requestId } })
    )
    expect(cancelRes).toMatchObject({ ok: true, status: 'cancelled', cancellation_mode: 'not_applicable' })

    const delegateRes = await delegatePromise
    expect(delegateRes.isError).toBe(true)
    expect(suite.calls).toHaveLength(0)

    // Follow-up on cancelled pending_approval request is rejected (cannot bypass approval).
    const fu = await client.callTool({
      name: 'follow_up_delegation',
      arguments: { parent_request_id: pending.requestId, question: 'Try after cancel' }
    })
    expect(fu.isError).toBe(true)
    expect(parseJson(fu)).toMatchObject({ error: 'parent_not_completed' })
  })

  it('isolates dual tenants sharing identical accountId and deviceId for allowlists, device revocation, and follow-up idempotency before rate limit', async () => {
    const suite = createSyntheticMultiBotSuite()
    suite.setBehavior('gemini:acc-gem-1:gemini-api', { delayMs: 120 })

    const tokenStore = new ExternalScopedTokenStore({
      resourceAudience: PUBLIC_RESOURCE,
      globalAllowlist: CORE_TARGETS
    })
    const tenantATok = tokenStore.issueToken({
      tenantId: 'tenant-a',
      accountId: 'shared-account',
      deviceId: 'shared-device',
      label: 'Tenant A Device',
      clientName: 'chatgpt-dot-web',
      scopes: ['bots:discover', 'bots:delegate', 'delegations:read', 'delegations:follow_up'],
      allowedBots: CORE_TARGETS,
      resourceAudience: PUBLIC_RESOURCE
    })
    const tenantBTok = tokenStore.issueToken({
      tenantId: 'tenant-b',
      accountId: 'shared-account',
      deviceId: 'shared-device',
      label: 'Tenant B Device',
      clientName: 'chatgpt-dot-web',
      scopes: ['bots:discover', 'bots:delegate', 'delegations:read', 'delegations:follow_up'],
      allowedBots: CORE_TARGETS,
      resourceAudience: PUBLIC_RESOURCE
    })

    server = await startExternalMcpDelegationServer({
      tokenStore,
      router: suite.router,
      publicResourceUrl: PUBLIC_RESOURCE,
      authorizationServers: [AUTH_SERVER],
      policies: { 'bots:delegate': 'allow', 'delegations:follow_up': 'allow' },
      rateLimiter: new ExternalSlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 2, maxCharsPerWindow: 20_000 }),
      maxFollowUps: 2
    })

    const clientA = await connectMcpClient(server.mcpUrl, tenantATok.bearerToken, 'tenant-a-client')
    const clientB = await connectMcpClient(server.mcpUrl, tenantBTok.bearerToken, 'tenant-b-client')

    // 1. Narrowing tenant-a's account/device allowlist must NOT narrow tenant-b's identical accountId/deviceId.
    tokenStore.setAccountAllowlist('tenant-a', 'shared-account', [
      { platformId: 'gemini', accountId: 'acc-gem-1', agentId: 'gemini-api' }
    ])
    tokenStore.setDeviceAllowlist('tenant-a', 'shared-device', [
      { platformId: 'gemini', accountId: 'acc-gem-1', agentId: 'gemini-api' }
    ])

    const botsA = (parseJson(await clientA.callTool({ name: 'discover_bots', arguments: {} }))['bots'] as Array<Record<string, unknown>>).map(
      (b) => b['bot_id']
    )
    const botsB = (parseJson(await clientB.callTool({ name: 'discover_bots', arguments: {} }))['bots'] as Array<Record<string, unknown>>).map(
      (b) => b['bot_id']
    )
    expect(botsA).toEqual(['gemini:acc-gem-1:gemini-api'])
    expect(botsB).toHaveLength(5)
    expect(botsB).toContain('grok:acc-grok-1:grok-research')

    // 2. Start concurrent in-flight delegations on both tenants, then revoke tenant-a's shared-device.
    const inFlightA = fetch(server.mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tenantATok.bearerToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: {
          name: 'delegate_to_bot',
          arguments: { bot_id: 'gemini:acc-gem-1:gemini-api', task: 'Tenant A in-flight', wait_ms: 1_000 }
        }
      })
    })
    const inFlightB = clientB.callTool({
      name: 'delegate_to_bot',
      arguments: { bot_id: 'gemini:acc-gem-1:gemini-api', task: 'Tenant B in-flight', wait_ms: 1_000 }
    })

    await waitFor(() => suite.calls.find((c) => c.task === 'Tenant A in-flight'))
    await waitFor(() => suite.calls.find((c) => c.task === 'Tenant B in-flight'))

    tokenStore.revokeDevice('tenant-a', 'shared-device')
    server.abortDevice('tenant-a', 'shared-device')

    const resA = await inFlightA
    expect(resA.status).toBe(401)
    expect(await resA.json()).toEqual({ error: 'token_revoked' })

    // Tenant B's in-flight delegation succeeds unaffected.
    const resB = parseJson(await inFlightB)
    expect(resB['status']).toBe('completed')

    // 3. Follow-up idempotency replay runs BEFORE rate limiter (does not burn quota when maxRequests=2 is reached).
    const fuFirst = parseJson(
      await clientB.callTool({
        name: 'follow_up_delegation',
        arguments: {
          parent_request_id: resB['request_id'],
          question: 'Idempotent follow-up check',
          idempotency_key: 'tenant-b-fu-1',
          wait_ms: 1_000
        }
      })
    )
    expect(fuFirst['status']).toBe('completed')

    // Quota for Tenant B is now 2/2 (delegate + fuFirst). Replaying same idempotency_key must succeed without rate_limited!
    const fuReplay = parseJson(
      await clientB.callTool({
        name: 'follow_up_delegation',
        arguments: {
          parent_request_id: resB['request_id'],
          question: 'Idempotent follow-up check',
          idempotency_key: 'tenant-b-fu-1',
          wait_ms: 1_000
        }
      })
    )
    expect(fuReplay['request_id']).toBe(fuFirst['request_id'])
    expect(fuReplay['idempotent_replay']).toBe(true)
  })
})
