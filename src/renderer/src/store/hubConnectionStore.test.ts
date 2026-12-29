import { randomBytes, randomUUID } from 'node:crypto'
import http from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { formatBotRouteKey } from '@shared/hub/types'
import {
  extractExternalAttachments,
  parseHubMessageContent
} from '@/lib/hubMessageParser'
import * as hubClient from '@/services/hubClient'
import { normalizeServerUrl } from '@/services/hubClient'
import {
  deduplicateServerProfiles,
  makeHubScopeKey,
  useHubConnectionStore,
  type HubServerProfile
} from './hubConnectionStore'

interface FixtureBot {
  route: { hubId: string; providerId: string; accountId: string; botId: string }
  displayName: string
  accountAlias: string
  locality: 'cloud_bot' | 'desktop_local_node'
  executionNodeId?: string
  onlineStatus: 'online' | 'offline'
  capabilities: string[]
  acceptsDelegation: boolean
}

interface FixtureMessage {
  messageId: string
  hubId: string
  conversationId: string
  seq: number
  authorKind: 'human' | 'bot'
  authorId: string
  authorDisplayName: string
  text: string
  createdAtMs: number
  updatedAtMs: number
  version: number
  deleted: boolean
}

interface FixtureConversation {
  conversationId: string
  hubId: string
  tenantId: string
  accountId: string
  kind: 'dm' | 'group'
  title: string
  offlineNodeId?: string
  participants: Array<Record<string, unknown>>
  messages: FixtureMessage[]
}

interface FixtureSession {
  deviceId: string
  deviceKeyFingerprint: string
  sessionId: string
  tenantId: string
  accountId: string
  ownerId: string
  deviceName: string
  platform: string
  accessToken: string
  refreshToken: string
  signingKeyBase64Url: string
  accessExpiresAtMs: number
  refreshExpiresAtMs: number
  scopes: string[]
  revoked: boolean
  user?: {
    userId: string
    username: string
    displayName: string
    tenantId: string
    accountId: string
    role: 'admin' | 'member'
  }
}

interface LoopbackHubFixtureOptions {
  hubId: string
  tenantId: string
  userAuthEnabled?: boolean
  pairingAccounts?: Record<string, { accountId: string; ownerId: string }>
  users?: Array<{
    userId: string
    username: string
    password: string
    displayName: string
    tenantId: string
    accountId: string
    role: 'admin' | 'member'
  }>
  bots: FixtureBot[]
  conversations: FixtureConversation[]
  initialSharedWorkspaceAccounts?: string[]
}

async function createLoopbackHubFixture(opts: LoopbackHubFixtureOptions) {
  const sessionsByAccess = new Map<string, FixtureSession>()
  const sessionsByRefresh = new Map<string, FixtureSession>()
  const sessionsByDevice = new Map<string, FixtureSession>()
  const wsTickets = new Map<string, FixtureSession>()
  const pairingMap = new Map<string, { accountId: string; ownerId: string; used: boolean }>()
  for (const [tok, info] of Object.entries(opts.pairingAccounts ?? {})) {
    pairingMap.set(tok, { ...info, used: false })
  }
  const workspaceModeByAccount = new Map<string, { mode: 'isolated_account' | 'shared_workspace'; workspaceId?: string }>()
  for (const acc of opts.initialSharedWorkspaceAccounts ?? []) {
    workspaceModeByAccount.set(acc, { mode: 'shared_workspace', workspaceId: 'ws-boardroom-alpha' })
  }
  const conversations = new Map<string, FixtureConversation>()
  for (const conv of opts.conversations) {
    conversations.set(conv.conversationId, { ...conv, messages: [...conv.messages] })
  }
  const idempotencySeen = new Map<string, FixtureMessage>()

  function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolveBody) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolveBody(raw ? (JSON.parse(raw) as Record<string, unknown>) : {})
      })
    })
  }

  function writeJson(res: http.ServerResponse, status: number, body: Record<string, unknown>) {
    res.statusCode = status
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.end(JSON.stringify(body))
  }

  function issueSession(params: {
    accountId: string
    ownerId: string
    deviceName: string
    platform: string
    scopes: string[]
    user?: FixtureSession['user']
  }): FixtureSession {
    const now = Date.now()
    const sess: FixtureSession = {
      deviceId: `dev_${randomUUID().slice(0, 12)}`,
      deviceKeyFingerprint: `fp_${randomBytes(8).toString('hex')}`,
      sessionId: `sess_${randomUUID().slice(0, 12)}`,
      tenantId: opts.tenantId,
      accountId: params.accountId,
      ownerId: params.ownerId,
      deviceName: params.deviceName,
      platform: params.platform,
      accessToken: `acc_${randomBytes(16).toString('hex')}`,
      refreshToken: `ref_${randomBytes(16).toString('hex')}`,
      signingKeyBase64Url: randomBytes(32).toString('base64url'),
      accessExpiresAtMs: now + 600_000,
      refreshExpiresAtMs: now + 86_400_000,
      scopes: params.scopes,
      revoked: false,
      user: params.user
    }
    sessionsByAccess.set(sess.accessToken, sess)
    sessionsByRefresh.set(sess.refreshToken, sess)
    sessionsByDevice.set(sess.deviceId, sess)
    return sess
  }

  function toDeviceGrant(sess: FixtureSession) {
    return {
      deviceId: sess.deviceId,
      tenantId: sess.tenantId,
      accountId: sess.accountId,
      ownerId: sess.ownerId,
      deviceName: sess.deviceName,
      platform: sess.platform,
      deviceKeyFingerprint: sess.deviceKeyFingerprint,
      sessionId: sess.sessionId,
      accessExpiresAtMs: sess.accessExpiresAtMs,
      refreshExpiresAtMs: sess.refreshExpiresAtMs,
      scopes: sess.scopes,
      revokedAtMs: sess.revoked ? Date.now() : null
    }
  }

  function authenticate(req: http.IncomingMessage): FixtureSession | null {
    const auth = String(req.headers.authorization ?? '')
    if (!auth.startsWith('Bearer ')) return null
    const tok = auth.slice(7).trim()
    const sess = sessionsByAccess.get(tok)
    if (!sess || sess.revoked || sess.accessExpiresAtMs <= Date.now()) return null
    return sess
  }

  function visibleBotsFor(accountId: string) {
    const policy = workspaceModeByAccount.get(accountId)
    const filtered =
      policy?.mode === 'shared_workspace' && policy.workspaceId
        ? opts.bots.filter((b) => {
            if (b.route.accountId === accountId) return true
            const peer = workspaceModeByAccount.get(b.route.accountId)
            return peer?.mode === 'shared_workspace' && peer.workspaceId === policy.workspaceId
          })
        : opts.bots.filter((b) => b.route.accountId === accountId)
    return filtered.map((b) => {
      const ownerPolicy = workspaceModeByAccount.get(b.route.accountId)
      const mode = ownerPolicy?.mode ?? 'isolated_account'
      return {
        ...b,
        enabled: true,
        tenantId: opts.tenantId,
        providerId: b.route.providerId,
        routeKey: formatBotRouteKey({
          hubId: b.route.hubId,
          providerId: b.route.providerId as 'grok',
          accountId: b.route.accountId,
          botId: b.route.botId
        }),
        collaborationMode: mode,
        ...(ownerPolicy?.workspaceId ? { workspaceId: ownerPolicy.workspaceId } : {}),
        visibilityScope: mode === 'shared_workspace' ? 'shared_workspace' : 'owner_only',
        ...(b.locality === 'desktop_local_node'
          ? {
              executionCapability: 'remote_isolated_relay',
              directDmCapability: 'remote_isolated_relay',
              connectorState: 'ready'
            }
          : {})
      }
    })
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    const method = req.method ?? 'GET'

    if (method === 'GET' && (pathname === '/health' || pathname === '/api/hub/v1/health')) {
      const clientVersion = url.searchParams.get('clientVersion') ?? '0.27.1'
      return writeJson(res, 200, {
        ok: true,
        runtime: 'loopback-fixture',
        hubId: opts.hubId,
        hubVersion: '0.27.1',
        protocolVersion: 'hub-protocol/1.0',
        minClientVersion: '0.27.0',
        serverTimeMs: Date.now(),
        wsPath: '/api/hub/v1/ws',
        capabilities: ['workspace-contacts/1'],
        userAuthEnabled: Boolean(opts.userAuthEnabled),
        auth: {
          enabled: Boolean(opts.userAuthEnabled),
          passwordEnabled: Boolean(opts.userAuthEnabled),
          selfRegistrationEnabled: false,
          registrationPolicy: 'invite_only',
          oauthProviders: []
        },
        compatibility: {
          compatible: true,
          mode: 'full',
          clientVersion,
          minClientVersion: '0.27.0'
        }
      })
    }

    if (method === 'POST' && pathname === '/api/hub/v1/pairing/complete') {
      const body = await readJsonBody(req)
      const tok = String(body.pairingToken ?? '')
      const entry = pairingMap.get(tok)
      if (!entry || entry.used) {
        return writeJson(res, 401, { ok: false, code: 'INVALID_PAIRING_TOKEN' })
      }
      entry.used = true
      const sess = issueSession({
        accountId: entry.accountId,
        ownerId: entry.ownerId,
        deviceName: String(body.deviceName ?? 'Web Client'),
        platform: String(body.platform ?? 'web'),
        scopes: Array.isArray(body.requestedScopes)
          ? (body.requestedScopes as string[])
          : ['sync:read', 'sync:write', 'device:manage']
      })
      return writeJson(res, 200, {
        ok: true,
        hubId: opts.hubId,
        device: toDeviceGrant(sess),
        accessToken: sess.accessToken,
        refreshToken: sess.refreshToken,
        signingKeyBase64Url: sess.signingKeyBase64Url
      })
    }

    if (method === 'POST' && pathname === '/api/hub/v1/auth/login') {
      const body = await readJsonBody(req)
      const username = String(body.username ?? '')
      const password = String(body.password ?? '')
      const user = (opts.users ?? []).find((u) => u.username === username && u.password === password)
      if (!user) {
        return writeJson(res, 401, { ok: false, code: 'INVALID_CREDENTIALS' })
      }
      const sess = issueSession({
        accountId: user.accountId,
        ownerId: user.userId,
        deviceName: String(body.deviceName ?? 'Web Client'),
        platform: String(body.platform ?? 'web'),
        scopes: ['sync:read', 'sync:write', 'device:manage', 'attachment:read'],
        user: {
          userId: user.userId,
          username: user.username,
          displayName: user.displayName,
          tenantId: user.tenantId,
          accountId: user.accountId,
          role: user.role
        }
      })
      return writeJson(res, 200, {
        ok: true,
        hubId: opts.hubId,
        protocolVersion: 'hub-protocol/1.0',
        minClientVersion: '0.27.0',
        serverTimeMs: Date.now(),
        wsPath: '/api/hub/v1/ws',
        user: sess.user,
        device: toDeviceGrant(sess),
        accessToken: sess.accessToken,
        refreshToken: sess.refreshToken,
        signingKeyBase64Url: sess.signingKeyBase64Url
      })
    }

    if (method === 'POST' && (pathname === '/api/hub/v1/sessions/refresh' || pathname === '/api/hub/v1/auth/refresh')) {
      const body = await readJsonBody(req)
      const rt = String(body.refreshToken ?? '')
      const sess = sessionsByRefresh.get(rt)
      if (!sess || sess.revoked || sess.refreshExpiresAtMs <= Date.now()) {
        return writeJson(res, 401, { ok: false, code: 'DEVICE_REVOKED' })
      }
      sessionsByAccess.delete(sess.accessToken)
      sessionsByRefresh.delete(sess.refreshToken)
      sess.accessToken = `acc_${randomBytes(16).toString('hex')}`
      sess.refreshToken = `ref_${randomBytes(16).toString('hex')}`
      sess.accessExpiresAtMs = Date.now() + 600_000
      sessionsByAccess.set(sess.accessToken, sess)
      sessionsByRefresh.set(sess.refreshToken, sess)
      return writeJson(res, 200, {
        ok: true,
        hubId: opts.hubId,
        device: toDeviceGrant(sess),
        ...(sess.user ? { user: sess.user } : {}),
        accessToken: sess.accessToken,
        refreshToken: sess.refreshToken,
        signingKeyBase64Url: sess.signingKeyBase64Url
      })
    }

    const sess = authenticate(req)
    if (!sess) {
      return writeJson(res, 401, { ok: false, code: 'UNAUTHORIZED' })
    }

    if (method === 'GET' && pathname === '/api/hub/v1/auth/me') {
      return writeJson(res, 200, {
        ok: true,
        user: sess.user ?? null,
        currentDevice: toDeviceGrant(sess),
        hubId: opts.hubId,
        protocolVersion: 'hub-protocol/1.0',
        minClientVersion: '0.27.0',
        serverTimeMs: Date.now(),
        wsPath: '/api/hub/v1/ws'
      })
    }

    if (method === 'GET' && pathname === '/api/hub/v1/auth/devices') {
      const devices = [...sessionsByDevice.values()]
        .filter((d) => d.ownerId === sess.ownerId && d.tenantId === sess.tenantId)
        .map((d) => ({
          ...toDeviceGrant(d),
          isCurrent: d.deviceId === sess.deviceId,
          status: d.revoked ? 'revoked' : 'active'
        }))
      return writeJson(res, 200, {
        ok: true,
        currentDeviceId: sess.deviceId,
        devices,
        totalCount: devices.length,
        filteredCount: devices.length
      })
    }

    if (method === 'POST' && pathname === '/api/hub/v1/auth/logout') {
      sess.revoked = true
      return writeJson(res, 200, { ok: true, revokedDeviceId: sess.deviceId })
    }

    const revokeMatch = /^\/api\/hub\/v1\/devices\/([^/]+)\/revoke$/.exec(pathname)
    if (method === 'POST' && revokeMatch) {
      const targetId = decodeURIComponent(revokeMatch[1]!)
      const target = sessionsByDevice.get(targetId)
      if (target) target.revoked = true
      return writeJson(res, 200, { ok: true, revokedDeviceId: targetId })
    }

    if (method === 'GET' && pathname === '/api/hub/v1/conversations/previews') {
      const previews = [...conversations.values()]
        .filter((c) => c.accountId === sess.accountId)
        .map((c) => ({
          conversationId: c.conversationId,
          hubId: opts.hubId,
          tenantId: c.tenantId,
          accountId: c.accountId,
          kind: c.kind,
          title: c.title,
          unreadCount: 0,
          unreadMentionCount: 0,
          lastSeq: c.messages.length,
          lastMessageText: c.messages[c.messages.length - 1]?.text ?? '',
          lastActivityAtMs: c.messages[c.messages.length - 1]?.createdAtMs ?? Date.now()
        }))
      return writeJson(res, 200, { ok: true, hubId: opts.hubId, accountId: sess.accountId, previews })
    }

    const snapMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/snapshot$/.exec(pathname)
    if (method === 'GET' && snapMatch) {
      const convId = decodeURIComponent(snapMatch[1]!)
      const conv = conversations.get(convId)
      if (!conv || conv.accountId !== sess.accountId) {
        return writeJson(res, 404, { ok: false, code: 'CONVERSATION_NOT_FOUND' })
      }
      return writeJson(res, 200, {
        ok: true,
        hubId: opts.hubId,
        accountId: sess.accountId,
        conversation: {
          conversationId: conv.conversationId,
          hubId: opts.hubId,
          tenantId: conv.tenantId,
          accountId: conv.accountId,
          kind: conv.kind,
          title: conv.title,
          participants: conv.participants
        },
        resumeCursor: `cur_${conv.conversationId}_${conv.messages.length}`,
        messages: conv.messages,
        watermark: {
          conversationId: conv.conversationId,
          principalId: sess.ownerId,
          lastReadSeq: conv.messages.length,
          lastDeliveredSeq: conv.messages.length,
          unreadCount: 0,
          unreadMentionCount: 0,
          updatedAtMs: Date.now()
        }
      })
    }

    const dispatchMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/dispatch$/.exec(pathname)
    if (method === 'POST' && dispatchMatch) {
      const convId = decodeURIComponent(dispatchMatch[1]!)
      const conv = conversations.get(convId)
      if (!conv || conv.accountId !== sess.accountId) {
        return writeJson(res, 404, { ok: false, code: 'CONVERSATION_NOT_FOUND' })
      }
      if (conv.offlineNodeId) {
        return writeJson(res, 503, {
          ok: false,
          code: 'EXECUTION_NODE_OFFLINE',
          message: `Desktop execution node ${conv.offlineNodeId} is offline`,
          details: { nodeId: conv.offlineNodeId, queueable: true }
        })
      }
      return writeJson(res, 200, { ok: true, receipts: [] })
    }

    const msgPostMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/messages$/.exec(pathname)
    if (method === 'POST' && msgPostMatch) {
      const convId = decodeURIComponent(msgPostMatch[1]!)
      const conv = conversations.get(convId)
      if (!conv || conv.accountId !== sess.accountId) {
        return writeJson(res, 404, { ok: false, code: 'CONVERSATION_NOT_FOUND' })
      }
      if (conv.offlineNodeId) {
        return writeJson(res, 503, {
          ok: false,
          code: 'EXECUTION_NODE_OFFLINE',
          message: `Desktop execution node ${conv.offlineNodeId} is offline`,
          details: { nodeId: conv.offlineNodeId, queueable: true }
        })
      }
      const body = await readJsonBody(req)
      const idemKey = String(req.headers['idempotency-key'] ?? '')
      if (idemKey && idempotencySeen.has(`${convId}:${idemKey}`)) {
        const existing = idempotencySeen.get(`${convId}:${idemKey}`)!
        return writeJson(res, 200, { ok: true, deduplicated: true, message: existing, data: existing })
      }
      const now = Date.now()
      const msg: FixtureMessage = {
        messageId: `msg_${randomUUID().slice(0, 12)}`,
        hubId: opts.hubId,
        conversationId: conv.conversationId,
        seq: conv.messages.length + 1,
        authorKind: 'human',
        authorId: sess.ownerId,
        authorDisplayName: sess.ownerId,
        text: String(body.text ?? ''),
        createdAtMs: now,
        updatedAtMs: now,
        version: 1,
        deleted: false
      }
      conv.messages.push(msg)
      if (idemKey) idempotencySeen.set(`${convId}:${idemKey}`, msg)
      return writeJson(res, 200, { ok: true, message: msg, data: msg })
    }

    if (method === 'GET' && pathname === '/api/hub/v1/directory/bots') {
      return writeJson(res, 200, { ok: true, bots: visibleBotsFor(sess.accountId) })
    }

    if (method === 'GET' && pathname === '/api/hub/v1/directory/bots/availability') {
      return writeJson(res, 404, { ok: false, code: 'NOT_FOUND' })
    }

    if (method === 'GET' && pathname === '/api/hub/v1/accounts/policy') {
      const current = workspaceModeByAccount.get(sess.accountId)
      return writeJson(res, 200, {
        ok: true,
        policy: {
          hubId: opts.hubId,
          tenantId: sess.tenantId,
          accountId: sess.accountId,
          workspaceMode: current?.mode ?? 'isolated_account',
          ...(current?.workspaceId ? { workspaceId: current.workspaceId } : {}),
          revision: 'rev_fixture_1',
          updatedAtMs: Date.now()
        }
      })
    }

    if (method === 'POST' && pathname === '/api/hub/v1/workspace/membership') {
      const body = await readJsonBody(req)
      const mode = body.workspaceMode === 'shared_workspace' ? 'shared_workspace' : 'isolated_account'
      const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : undefined
      workspaceModeByAccount.set(sess.accountId, { mode, workspaceId })
      const rev = `rev_${Date.now()}`
      return writeJson(res, 200, {
        ok: true,
        accountId: sess.accountId,
        workspaceMode: mode,
        workspaceId: workspaceId ?? null,
        denied: Array.isArray(body.denied) ? body.denied : [],
        revision: rev,
        policy: {
          hubId: opts.hubId,
          tenantId: sess.tenantId,
          accountId: sess.accountId,
          workspaceMode: mode,
          ...(workspaceId ? { workspaceId } : {}),
          revision: rev,
          updatedAtMs: Date.now()
        },
        impact: {
          revokedGroupConversationIds: [],
          revokedDelegationIds: [],
          revokedGrantIds: []
        }
      })
    }

    if (method === 'POST' && pathname === '/api/hub/v1/ws/tickets') {
      const ticket = `wst_${randomBytes(12).toString('hex')}`
      wsTickets.set(ticket, sess)
      return writeJson(res, 200, { ok: true, ticket, expiresAtMs: Date.now() + 30_000 })
    }

    if (
      method === 'GET' &&
      (pathname === '/api/hub/v1/delegations' ||
        pathname === '/api/hub/v1/connectors' ||
        pathname === '/api/hub/v1/nodes/status' ||
        pathname === '/api/hub/v1/workspace/contacts' ||
        pathname === '/api/hub/v1/bot-groups' ||
        pathname === '/api/hub/v1/prompt-templates')
    ) {
      return writeJson(res, 200, {
        ok: true,
        delegations: [],
        connectors: [],
        nodes: [],
        grants: [],
        groups: [],
        templates: []
      })
    }

    if (method === 'GET' && pathname === '/api/hub/v1/config/events') {
      return writeJson(res, 200, {
        ok: true,
        latestConfigSeq: 0,
        events: [],
        hasMore: false,
        requiresFullRefresh: false
      })
    }

    if (method === 'GET' && (pathname === '/api/hub/v1/collab/runs' || pathname === '/api/hub/v1/collab/threads')) {
      return writeJson(res, 200, { ok: true, runs: [], threads: [] })
    }

    return writeJson(res, 404, { ok: false, code: 'NOT_FOUND', path: pathname })
  })

  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    const rawProto = String(req.headers['sec-websocket-protocol'] ?? '')
    const ticketPart = rawProto
      .split(',')
      .map((s) => s.trim())
      .find((s) => s.startsWith('botark-ticket.'))
    const ticket = ticketPart ? ticketPart.slice('botark-ticket.'.length) : String(req.headers['x-hub-ws-ticket'] ?? '')
    const sess = wsTickets.get(ticket)
    wsTickets.delete(ticket)
    if (!sess || sess.revoked) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(
        JSON.stringify({
          type: 'ws.ready',
          hubId: opts.hubId,
          accountId: sess.accountId,
          deviceId: sess.deviceId,
          protocolVersion: 'hub-protocol/1.0'
        })
      )
      ws.on('message', (data) => {
        try {
          const frame = JSON.parse(String(data)) as { type?: string }
          if (frame.type === 'ping') {
            ws.send(JSON.stringify({ type: 'pong', hubId: opts.hubId, serverTimeMs: Date.now() }))
          }
        } catch {
          /* ignore */
        }
      })
    })
  })

  await new Promise<void>((resolveStart) => server.listen(0, '127.0.0.1', resolveStart))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to start loopback Hub fixture')
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const wsUrl = `ws://127.0.0.1:${addr.port}/api/hub/v1/ws`

  return {
    hubId: opts.hubId,
    baseUrl,
    wsUrl,
    stop: async () => {
      for (const client of wss.clients) client.terminate()
      await new Promise<void>((resolveStop) => server.close(() => resolveStop()))
    }
  }
}

interface PreviewHandle {
  hubA: {
    hubId: string
    baseUrl: string
    wsUrl: string
    pairingTokens: { work: string; home: string }
  }
  hubB: {
    hubId: string
    baseUrl: string
    wsUrl: string
    pairingTokens: { home: string }
  }
  stop: () => Promise<void>
}

async function launchIsolatedDualHub(): Promise<PreviewHandle> {
  const workPairToken = `pair_work_${randomUUID().slice(0, 8)}`
  const homePairTokenA = `pair_home_a_${randomUUID().slice(0, 8)}`
  const homePairTokenB = `pair_home_b_${randomUUID().slice(0, 8)}`

  const hubA = await createLoopbackHubFixture({
    hubId: 'hub-work-a',
    tenantId: 'tenant-work-a',
    pairingAccounts: {
      [workPairToken]: { accountId: 'work', ownerId: 'user-work' },
      [homePairTokenA]: { accountId: 'home', ownerId: 'user-home' }
    },
    initialSharedWorkspaceAccounts: ['work', 'home'],
    bots: [
      {
        route: { hubId: 'hub-work-a', providerId: 'grok', accountId: 'work', botId: 'news-daily' },
        displayName: '每日新闻推荐',
        accountAlias: '工作账号 work',
        locality: 'cloud_bot',
        onlineStatus: 'online',
        capabilities: ['search', 'analysis'],
        acceptsDelegation: true
      },
      {
        route: { hubId: 'hub-work-a', providerId: 'grok', accountId: 'home', botId: 'news-daily' },
        displayName: '每日新闻推荐',
        accountAlias: '家庭账号 home',
        locality: 'cloud_bot',
        onlineStatus: 'online',
        capabilities: ['search', 'analysis'],
        acceptsDelegation: true
      },
      {
        route: { hubId: 'hub-work-a', providerId: 'gemini-web', accountId: 'work', botId: 'desktop-worker' },
        displayName: 'Desktop Worker',
        accountAlias: '工作账号 work',
        locality: 'desktop_local_node',
        executionNodeId: 'node-desktop-offline',
        onlineStatus: 'offline',
        capabilities: ['coding'],
        acceptsDelegation: false
      }
    ],
    conversations: [
      {
        conversationId: 'conv_group_boardroom',
        hubId: 'hub-work-a',
        tenantId: 'tenant-work-a',
        accountId: 'work',
        kind: 'group',
        title: 'AI 董事会',
        participants: [{ participantId: 'user-work', kind: 'human', role: 'owner', displayName: 'Work' }],
        messages: [
          {
            messageId: 'msg_a_seed_1',
            hubId: 'hub-work-a',
            conversationId: 'conv_group_boardroom',
            seq: 1,
            authorKind: 'human',
            authorId: 'user-work',
            authorDisplayName: 'Work',
            text: 'Hub A 初始议题',
            createdAtMs: Date.now() - 10_000,
            updatedAtMs: Date.now() - 10_000,
            version: 1,
            deleted: false
          }
        ]
      },
      {
        conversationId: 'conv_dm_desktop_node',
        hubId: 'hub-work-a',
        tenantId: 'tenant-work-a',
        accountId: 'work',
        kind: 'dm',
        title: 'Desktop Worker',
        offlineNodeId: 'node-desktop-offline',
        participants: [
          { participantId: 'user-work', kind: 'human', role: 'owner', displayName: 'Work' },
          {
            participantId: 'hub-work-a::gemini-web::work::desktop-worker',
            kind: 'bot',
            role: 'bot',
            displayName: 'Desktop Worker',
            platformId: 'gemini-web',
            accountId: 'work',
            route: { hubId: 'hub-work-a', providerId: 'gemini-web', accountId: 'work', botId: 'desktop-worker' }
          }
        ],
        messages: []
      }
    ]
  })

  const hubB = await createLoopbackHubFixture({
    hubId: 'hub-home-b',
    tenantId: 'tenant-home-b',
    pairingAccounts: {
      [homePairTokenB]: { accountId: 'home', ownerId: 'user-home' }
    },
    bots: [],
    conversations: [
      {
        conversationId: 'conv_group_boardroom',
        hubId: 'hub-home-b',
        tenantId: 'tenant-home-b',
        accountId: 'home',
        kind: 'group',
        title: 'AI 董事会 (Hub B)',
        participants: [{ participantId: 'user-home', kind: 'human', role: 'owner', displayName: 'Home' }],
        messages: [
          {
            messageId: 'msg_b_seed_1',
            hubId: 'hub-home-b',
            conversationId: 'conv_group_boardroom',
            seq: 1,
            authorKind: 'human',
            authorId: 'user-home',
            authorDisplayName: 'Home',
            text: 'Hub B 隔离实证：绝不与 Hub A 串数据',
            createdAtMs: Date.now() - 5_000,
            updatedAtMs: Date.now() - 5_000,
            version: 1,
            deleted: false
          }
        ]
      }
    ]
  })

  return {
    hubA: {
      hubId: hubA.hubId,
      baseUrl: hubA.baseUrl,
      wsUrl: hubA.wsUrl,
      pairingTokens: { work: workPairToken, home: homePairTokenA }
    },
    hubB: {
      hubId: hubB.hubId,
      baseUrl: hubB.baseUrl,
      wsUrl: hubB.wsUrl,
      pairingTokens: { home: homePairTokenB }
    },
    stop: async () => {
      await Promise.all([hubA.stop(), hubB.stop()])
    }
  }
}

function resetStore() {
  useHubConnectionStore.setState({
    profiles: [],
    activeProfileId: null,
    activeAccountId: null,
    scopedData: {},
    wsStatus: 'disconnected',
    wsLastRevokeReason: null,
    syncing: false,
    pendingSwitch: null,
    notice: null
  })
}

describe('hubClient URL validation & hubMessageParser', () => {
  it('allows loopback http:// and remote https:// while rejecting plaintext non-loopback URLs', () => {
    expect(normalizeServerUrl('http://127.0.0.1:18741/')).toMatchObject({
      ok: true,
      endpointUrl: 'http://127.0.0.1:18741',
      wsUrl: 'ws://127.0.0.1:18741/api/hub/v1/ws',
      isLoopback: true
    })
    expect(normalizeServerUrl('https://hub.botark.example/')).toMatchObject({
      ok: true,
      endpointUrl: 'https://hub.botark.example',
      wsUrl: 'wss://hub.botark.example/api/hub/v1/ws',
      isLoopback: false
    })
    expect(normalizeServerUrl('http://hub.botark.example').ok).toBe(false)
    expect(normalizeServerUrl('http://user:pass@127.0.0.1:18741').ok).toBe(false)
    expect(normalizeServerUrl('javascript:alert(1)').ok).toBe(false)
  })

  it('extracts and blocks external media URLs in long markdown messages by default', () => {
    const md = [
      '## 架构对比',
      '### 1. 延迟分析',
      '![外部图表](https://cdn.example.invalid/chart.png)',
      '| A | B |',
      '| --- | --- |',
      '| 1 | 2 |'
    ].join('\n')

    const parsed = parseHubMessageContent(md)
    expect(parsed.kind).toBe('long_markdown')
    if (parsed.kind === 'long_markdown') {
      expect(parsed.externalAttachments).toHaveLength(1)
      expect(parsed.externalAttachments[0]?.url).toBe('https://cdn.example.invalid/chart.png')
      expect(parsed.externalAttachments[0]?.authorized).toBe(false)
      expect(parsed.markdown).not.toContain('![外部图表](https://cdn.example.invalid/chart.png)')
    }

    const extracted = extractExternalAttachments('hello ![img](https://a.test/x.png)')
    expect(extracted.attachments).toHaveLength(1)
  })

  it('deduplicates duplicate same-origin server profiles by normalized endpointUrl and hubId (RHEA-658)', () => {
    const mkProfile = (overrides: Partial<HubServerProfile>): HubServerProfile => ({
      id: 'srv_1',
      displayName: '当前同源服务器 (hub-rust-lab)',
      endpointUrl: 'http://127.0.0.1:18852',
      wsUrl: 'ws://127.0.0.1:18852/api/hub/v1/ws',
      hubId: 'hub-rust-lab',
      hubVersion: '0.27.1',
      protocolVersion: 'hub-protocol/1.0',
      minClientVersion: '0.27.0',
      compatibility: null,
      latencyMs: 5,
      serverTimeMs: Date.now(),
      clockOffsetMs: 0,
      tlsEnabled: false,
      userAuthEnabled: true,
      connectionState: 'connected',
      lastError: null,
      lastProbedAtMs: Date.now(),
      accounts: [],
      ...overrides
    })

    const dupA = mkProfile({ id: 'srv_same_1', endpointUrl: 'http://127.0.0.1:18852/' })
    const dupB = mkProfile({
      id: 'srv_same_2',
      endpointUrl: 'http://127.0.0.1:18852',
      accounts: [
        {
          accountId: 'acct_lab_main',
          tenantId: 'default',
          ownerId: 'usr_1',
          deviceId: 'dev_1',
          deviceName: 'Web',
          deviceKeyFingerprint: 'fp_1',
          sessionId: 'sess_1',
          accessToken: 'tok_1',
          refreshToken: 'ref_1',
          accessExpiresAtMs: Date.now() + 60_000,
          refreshExpiresAtMs: Date.now() + 3600_000,
          scopes: ['sync:read', 'sync:write'],
          pairedAtMs: Date.now()
        }
      ]
    })
    const dupLocalhostSameHub = mkProfile({
      id: 'srv_same_3',
      endpointUrl: 'http://localhost:18852',
      displayName: '测试同源'
    })
    const otherHub = mkProfile({
      id: 'srv_other',
      displayName: 'Secondary Hub',
      endpointUrl: 'http://127.0.0.1:19999',
      hubId: 'hub-other-2'
    })

    const merged = deduplicateServerProfiles(
      [dupA, dupB, dupLocalhostSameHub, otherHub],
      'srv_same_1',
      'http://127.0.0.1:18852'
    )
    expect(merged.profiles).toHaveLength(2)
    const canonicalSameOrigin = merged.profiles.find((p) => p.hubId === 'hub-rust-lab')!
    expect(canonicalSameOrigin.endpointUrl).toBe('http://127.0.0.1:18852')
    expect(canonicalSameOrigin.accounts).toHaveLength(1)
    expect(canonicalSameOrigin.accounts[0]?.accountId).toBe('acct_lab_main')
    expect(merged.activeProfileId).toBe(canonicalSameOrigin.id)

    // Store addOrUpdateProfile with trailing slash / duplicate URL never creates a second entry
    resetStore()
    const first = useHubConnectionStore.getState().addOrUpdateProfile({
      displayName: '当前同源服务器',
      endpointUrl: 'http://127.0.0.1:18852'
    })
    const second = useHubConnectionStore.getState().addOrUpdateProfile({
      displayName: '当前同源服务器 (hub-rust-lab)',
      endpointUrl: 'http://127.0.0.1:18852/'
    })
    expect(first.ok && second.ok).toBe(true)
    if (first.ok && second.ok) {
      expect(second.profileId).toBe(first.profileId)
    }
    expect(useHubConnectionStore.getState().profiles).toHaveLength(1)
  })
})

describe('useHubConnectionStore end-to-end against isolated loopback Hub protocol fixtures', () => {
  let preview: PreviewHandle

  beforeEach(async () => {
    resetStore()
    preview = await launchIsolatedDualHub()
  })

  afterEach(async () => {
    useHubConnectionStore.getState().disconnectActive()
    resetStore()
    await preview.stop()
  })

  it.each(['full', 'directory'])('waits for nodes before requesting Bot availability during %s sync', async mode => {
    const store = useHubConnectionStore.getState()
    const added = store.addOrUpdateProfile({ displayName: 'Hub A', endpointUrl: preview.hubA.baseUrl })
    if (!added.ok) throw Error('profile failed')
    await store.probeProfile(added.profileId)
    const paired = await store.pairWithServer(added.profileId, {
      pairingToken: preview.hubA.pairingTokens.work, deviceName: 'Sync order'
    })
    expect(paired.ok).toBe(true)
    let release!: () => void
    store.disconnectActive() // isolate the explicit sync from WebSocket reconnects
    const gate = new Promise<[]>(resolve => { release = () => resolve([]) })
    const nodes = vi.spyOn(hubClient, 'fetchExecutionNodes').mockReturnValueOnce(gate)
    const previews = vi.spyOn(hubClient, 'fetchConversationPreviews')
    const bots = vi.spyOn(hubClient, 'fetchDirectoryBots')
    try {
      const sync = mode === 'full' ? store.syncActiveHub() : store.applyLiveWsEventForTest('hub-work-a', 'work', {
        conversationId: 'config', opaqueCursor: 'cursor',
        event: {
          eventId: 'config-1', conversationId: 'config', visibleSeq: 1, type: 'config.changed',
          actorId: 'work', occurredAtMs: Date.now(), payload: { domain: 'bot' }
        }
      })
      await vi.waitFor(() => expect(nodes).toHaveBeenCalledOnce())
      expect(previews).toHaveBeenCalledTimes(mode === 'full' ? 1 : 0)
      expect(bots).not.toHaveBeenCalled()
      release()
      await sync
      await vi.waitFor(() => expect(bots).toHaveBeenCalledOnce())
    } finally {
      release()
      previews.mockRestore()
      nodes.mockRestore()
      bots.mockRestore()
    }
  })

  it('completes real pairing, token refresh, message send, offline outbox isolation across Hub A <-> Hub B, 503 offline node alert, shared->isolated revocation, and device revocation', async () => {
    const store = useHubConnectionStore.getState()

    // 1. Add & probe Hub A and Hub B
    const addedA = store.addOrUpdateProfile({
      displayName: 'Hub A (Work)',
      endpointUrl: preview.hubA.baseUrl
    })
    const addedB = store.addOrUpdateProfile({
      displayName: 'Hub B (Home)',
      endpointUrl: preview.hubB.baseUrl
    })
    expect(addedA.ok && addedB.ok).toBe(true)
    if (!addedA.ok || !addedB.ok) return

    const probedA = await store.probeProfile(addedA.profileId)
    expect(probedA.ok).toBe(true)
    const profileA = useHubConnectionStore.getState().profiles.find((p) => p.id === addedA.profileId)!
    expect(profileA.hubId).toBe('hub-work-a')
    expect(profileA.protocolVersion).toBe('hub-protocol/1.0')
    expect(profileA.compatibility?.mode).toBe('full')

    // 2. Pair Hub A (work account) using real one-time pairing token
    const pairedA = await store.pairWithServer(addedA.profileId, {
      pairingToken: preview.hubA.pairingTokens.work,
      deviceName: 'Vitest Web Client'
    })
    expect(pairedA.ok).toBe(true)
    if (!pairedA.ok) return
    expect(pairedA.accountId).toBe('work')

    // Verify both duplicate-name Grok bots ("每日新闻推荐") are visible in shared_workspace
    const scopeA = useHubConnectionStore.getState().getActiveScopedData()!
    const newsBotsBefore = scopeA.bots.filter((b) => b.displayName === '每日新闻推荐')
    expect(newsBotsBefore).toHaveLength(2)
    expect(newsBotsBefore.map((b) => b.route.accountId).sort()).toEqual(['home', 'work'])

    // 3. Refresh short-lived token via POST /api/hub/v1/sessions/refresh
    const tokenBefore = useHubConnectionStore.getState().getActiveSession()!.accessToken
    expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(true)
    const tokenAfter = useHubConnectionStore.getState().getActiveSession()!.accessToken
    expect(tokenAfter).not.toBe(tokenBefore)

    // 4. Send real message to Hub A group boardroom
    await useHubConnectionStore.getState().selectConversation('conv_group_boardroom')
    const sentA = await useHubConnectionStore.getState().sendMessage({
      conversationId: 'conv_group_boardroom',
      text: 'HUB_A_REAL_LIVE_MESSAGE'
    })
    expect(sentA.ok).toBe(true)
    expect(
      useHubConnectionStore
        .getState()
        .getActiveScopedData()!
        .messagesByConversationId['conv_group_boardroom']?.some(
          (m) => m.text === 'HUB_A_REAL_LIVE_MESSAGE'
        )
    ).toBe(true)

    // 5. Targeting offline Desktop local execution node hits real 503 EXECUTION_NODE_OFFLINE
    await useHubConnectionStore.getState().selectConversation('conv_dm_desktop_node')
    const offlineSend = await useHubConnectionStore.getState().sendMessage({
      conversationId: 'conv_dm_desktop_node',
      text: '执行本地桌面构建检查'
    })
    expect(offlineSend.ok).toBe(false)
    if (!offlineSend.ok) {
      expect(offlineSend.code).toBe('EXECUTION_NODE_OFFLINE')
    }
    expect(useHubConnectionStore.getState().getActiveScopedData()!.offlineNodeAlert?.code).toBe(
      'EXECUTION_NODE_OFFLINE'
    )

    // 6. Disconnect Hub A, enqueue offline outbox message, pair Hub B, confirm unsynced switch warning & zero leakage
    useHubConnectionStore.getState().disconnectActive()
    const queued = await useHubConnectionStore.getState().sendMessage({
      conversationId: 'conv_group_boardroom',
      text: 'HUB_A_OFFLINE_OUTBOX_ONLY'
    })
    expect(queued).toEqual({ ok: true, queued: true })
    expect(useHubConnectionStore.getState().getActiveScopedData()!.offlineOutbox).toHaveLength(1)

    const pairedB = await useHubConnectionStore.getState().pairWithServer(addedB.profileId, {
      pairingToken: preview.hubB.pairingTokens.home,
      deviceName: 'Vitest Web Hub B'
    })
    expect(pairedB.ok).toBe(true)

    // Verify Hub B has same conversationId `conv_group_boardroom` with ZERO Hub A messages/outbox
    await useHubConnectionStore.getState().selectConversation('conv_group_boardroom')
    const scopeB = useHubConnectionStore.getState().getActiveScopedData()!
    expect(scopeB.hubId).toBe('hub-home-b')
    expect(scopeB.offlineOutbox).toHaveLength(0)
    const hubBMessages = scopeB.messagesByConversationId['conv_group_boardroom'] ?? []
    expect(hubBMessages.some((m) => m.text.includes('Hub B 隔离实证'))).toBe(true)
    expect(hubBMessages.some((m) => m.text.includes('HUB_A_'))).toBe(false)

    // Switch back to Hub A, reconnect & flush outbox
    expect(useHubConnectionStore.getState().requestSwitchTarget(addedA.profileId, 'work')).toBe(true)
    expect(await useHubConnectionStore.getState().reconnectActive()).toBe(true)
    const scopeAReconnected = useHubConnectionStore.getState().getActiveScopedData()!
    expect(scopeAReconnected.offlineOutbox).toHaveLength(0)
    await useHubConnectionStore.getState().selectConversation('conv_group_boardroom')
    expect(
      useHubConnectionStore
        .getState()
        .getActiveScopedData()!
        .messagesByConversationId['conv_group_boardroom']?.some(
          (m) => m.text === 'HUB_A_OFFLINE_OUTBOX_ONLY'
        )
    ).toBe(true)

    // 7. Switch Hub A `work` account from `shared_workspace` -> `isolated_account` -> `home` duplicate bot disappears!
    const switchedMode = await useHubConnectionStore
      .getState()
      .switchCollaborationMode('isolated_account')
    expect(switchedMode.ok).toBe(true)
    const botsAfterIsolate = useHubConnectionStore
      .getState()
      .getActiveScopedData()!
      .bots.filter((b) => b.displayName === '每日新闻推荐')
    expect(botsAfterIsolate).toHaveLength(1)
    expect(botsAfterIsolate[0]?.route.accountId).toBe('work')

    // 8. Revoke current device -> wipes scoped cache & credentials immediately
    expect(await useHubConnectionStore.getState().revokeCurrentDevice()).toBe(true)
    expect(useHubConnectionStore.getState().wsStatus).toBe('revoked')
    expect(useHubConnectionStore.getState().getActiveSession()).toBeNull()
    expect(
      useHubConnectionStore.getState().scopedData[makeHubScopeKey('hub-work-a', 'work')]
    ).toBeUndefined()
  })

  it('supports BotArk user login (/auth/login), /auth/me, /auth/devices, and clean /auth/logout via same-origin Hub', async () => {
    const authHub = await createLoopbackHubFixture({
      hubId: 'hub-user-auth-store-test',
      tenantId: 'default',
      userAuthEnabled: true,
      users: [
        {
          userId: 'usr_store_tester',
          username: 'store_tester',
          password: 'Synth-Store-Password-99!',
          displayName: 'Store Lab Tester',
          tenantId: 'default',
          accountId: 'acct_store_lab',
          role: 'admin'
        }
      ],
      bots: [
        {
          route: {
            hubId: 'hub-user-auth-store-test',
            providerId: 'grok',
            accountId: 'acct_store_lab',
            botId: 'synth-grok'
          },
          displayName: 'Grok (Synthetic)',
          accountAlias: 'Store Lab',
          locality: 'cloud_bot',
          onlineStatus: 'online',
          capabilities: ['analysis'],
          acceptsDelegation: true
        }
      ],
      conversations: [
        {
          conversationId: 'conv_store_dm',
          hubId: 'hub-user-auth-store-test',
          tenantId: 'default',
          accountId: 'acct_store_lab',
          kind: 'dm',
          title: 'Grok (Synthetic)',
          participants: [
            { participantId: 'usr_store_tester', kind: 'human', role: 'owner', displayName: 'Store Lab Tester' },
            {
              participantId: 'hub-user-auth-store-test::grok::acct_store_lab::synth-grok',
              kind: 'bot',
              role: 'bot',
              displayName: 'Grok (Synthetic)',
              platformId: 'grok',
              accountId: 'acct_store_lab',
              route: {
                hubId: 'hub-user-auth-store-test',
                providerId: 'grok',
                accountId: 'acct_store_lab',
                botId: 'synth-grok'
              }
            }
          ],
          messages: []
        }
      ]
    })

    try {
      const added = useHubConnectionStore.getState().addOrUpdateProfile({
        displayName: 'Same-Origin Lab Hub',
        endpointUrl: authHub.baseUrl
      })
      expect(added.ok).toBe(true)
      if (!added.ok) return

      const probed = await useHubConnectionStore.getState().probeProfile(added.profileId)
      expect(probed.ok).toBe(true)
      const profile = useHubConnectionStore
        .getState()
        .profiles.find((p) => p.id === added.profileId)!
      expect(profile.userAuthEnabled).toBe(true)

      const loggedIn = await useHubConnectionStore.getState().loginWithPassword(added.profileId, {
        username: 'store_tester',
        password: 'Synth-Store-Password-99!',
        deviceName: 'Vitest Same-Origin Web'
      })
      expect(loggedIn.ok).toBe(true)
      if (!loggedIn.ok) return
      expect(loggedIn.user?.username).toBe('store_tester')

      const scoped = useHubConnectionStore.getState().getActiveScopedData()!
      expect(scoped.authMe?.user?.username).toBe('store_tester')
      expect(scoped.authDevices?.some((d) => d.deviceId === loggedIn.deviceId && d.isCurrent)).toBe(
        true
      )
      expect(scoped.previews.some((p) => p.conversationId === 'conv_store_dm')).toBe(true)

      // Refresh short-lived token via /api/hub/v1/auth/refresh
      const tok1 = useHubConnectionStore.getState().getActiveSession()!.accessToken
      expect(await useHubConnectionStore.getState().refreshActiveToken()).toBe(true)
      const tok2 = useHubConnectionStore.getState().getActiveSession()!.accessToken
      expect(tok2).not.toBe(tok1)

      // Logout clears local short-lived session, scoped data, and disconnects WS
      expect(await useHubConnectionStore.getState().logoutCurrentUser()).toBe(true)
      expect(useHubConnectionStore.getState().getActiveSession()).toBeNull()
      expect(useHubConnectionStore.getState().wsStatus).toBe('disconnected')
      expect(
        useHubConnectionStore.getState().scopedData[
          makeHubScopeKey('hub-user-auth-store-test', 'acct_store_lab')
        ]
      ).toBeUndefined()
    } finally {
      useHubConnectionStore.getState().disconnectActive()
      await authHub.stop()
    }
  })
})
