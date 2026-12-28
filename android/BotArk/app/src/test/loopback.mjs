/**
 * Self-contained Node 22 loopback Hub protocol fixture for Android `LoopbackHubTest.kt`.
 *
 * Implements the exact `/api/hub/v1/*` HTTP + RFC 6455 WebSocket contract exercised by
 * `LoopbackHubTest.kt` (including disk persistence across `stop` / `start`, single-use pairing,
 * token refresh, WS live push & cursor replay, device/membership 4401/4403 revocation,
 * workspace contact grants & stale-grant 403, and offline local node 503/mixed receipts)
 * with ZERO dependency on retired `src/main/hubPrototype/`.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  acceptWebSocketUpgrade,
  writeHttpUpgradeRejection
} from '../../../../../tests/rust-hub-compat/lib/rfc6455Client.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROTOCOL_VERSION = 'hub-protocol/1.0'
const WORKSPACE_CAPABILITY = 'workspace-contacts/1'
const DEFAULT_ACCESS_TTL_MS = 900_000

function routeKeyOf(route) {
  return `${route.hubId}::${route.providerId}::${route.accountId}::${route.botId}`
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    req.on('error', rejectBody)
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolveBody({})
      try {
        resolveBody(JSON.parse(raw))
      } catch (err) {
        rejectBody(Object.assign(new Error('Invalid JSON request body'), { code: 'INVALID_JSON', cause: err }))
      }
    })
  })
}

function writeJson(res, status, body) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

class AndroidLoopbackHubInstance {
  constructor({ hubId, dataDir, minClientVersion = '0.27.0', accessTtlMs = DEFAULT_ACCESS_TTL_MS, port = 0 }) {
    this.hubId = hubId
    this.dataDir = dataDir
    this.stateFile = join(dataDir, 'state.json')
    this.minClientVersion = minClientVersion || '0.27.0'
    this.accessTtlMs = Number.isFinite(accessTtlMs) && accessTtlMs > 0 ? accessTtlMs : DEFAULT_ACCESS_TTL_MS
    this.port = port
    this.wsClients = new Set()
    this.wsTickets = new Map()
    this.server = null
    mkdirSync(dataDir, { recursive: true })
    this.state = this.loadState()
  }

  loadState() {
    if (existsSync(this.stateFile)) {
      return JSON.parse(readFileSync(this.stateFile, 'utf8'))
    }
    return {
      pairings: {},
      devices: {},
      bots: {},
      nodes: {},
      memberships: {},
      grants: {},
      conversations: {},
      idempotency: {},
      seqCounter: 0
    }
  }

  saveState() {
    writeFileSync(this.stateFile, JSON.stringify(this.state), 'utf8')
  }

  issuePairing(accountId) {
    const token = `pair_${randomBytes(12).toString('hex')}`
    this.state.pairings[token] = {
      tenantId: 'test',
      accountId,
      ownerId: 'tester',
      allowedScopes: ['sync:read', 'sync:write'],
      used: false
    }
    this.saveState()
    return token
  }

  authenticate(req) {
    const auth = String(req.headers.authorization ?? '')
    if (!auth.startsWith('Bearer ')) return null
    const tok = auth.slice(7).trim()
    const now = Date.now()
    for (const dev of Object.values(this.state.devices)) {
      if (dev.accessToken === tok) {
        if (dev.revoked || dev.accessExpiresAtMs <= now) return null
        return dev
      }
    }
    return null
  }

  canAccessConversation(conv, accountId) {
    if (conv.accountId === accountId) return true
    if (conv.kind === 'group') {
      const mem = this.state.memberships[accountId]
      const ownerMem = this.state.memberships[conv.accountId]
      if (mem?.workspaceId && ownerMem?.workspaceId && mem.workspaceId === ownerMem.workspaceId) {
        return true
      }
    }
    return false
  }

  broadcastConversationEvent(conv, event) {
    for (const client of this.wsClients) {
      const dev = this.state.devices[client.deviceId]
      if (!dev || dev.revoked) continue
      if (!this.canAccessConversation(conv, dev.accountId)) continue
      if (client.conversationId && client.conversationId !== conv.conversationId) continue
      client.conn.sendJson({
        type: 'event',
        kind: 'event',
        hubId: this.hubId,
        accountId: dev.accountId,
        conversationId: conv.conversationId,
        opaqueCursor: `cur:${conv.conversationId}:${conv.events.length}`,
        event
      })
    }
  }

  revokeDevice(deviceId) {
    const dev = this.state.devices[deviceId]
    if (!dev) return
    dev.revoked = true
    this.saveState()
    for (const client of [...this.wsClients]) {
      if (client.deviceId === deviceId) {
        client.conn.sendJson({
          type: 'session.revoked',
          hubId: this.hubId,
          deviceId,
          reason: 'device_revoked',
          terminateStreams: true
        })
        client.conn.close(4401, 'device_revoked')
        this.wsClients.delete(client)
      }
    }
  }

  revokeMembershipStreams(accountId) {
    for (const client of [...this.wsClients]) {
      const dev = this.state.devices[client.deviceId]
      if (!dev || dev.accountId !== accountId) continue
      if (!client.conversationId) continue
      const conv = this.state.conversations[client.conversationId]
      if (conv && !this.canAccessConversation(conv, accountId)) {
        client.conn.sendJson({
          type: 'session.revoked',
          hubId: this.hubId,
          deviceId: client.deviceId,
          reason: 'membership_revoked',
          terminateStreams: true
        })
        client.conn.close(4403, 'membership_revoked')
        this.wsClients.delete(client)
      }
    }
  }

  computeContactsFor(accountId) {
    const myMem = this.state.memberships[accountId]
    if (!myMem || myMem.workspaceMode !== 'shared_workspace' || !myMem.workspaceId) return []
    const myDenied = new Set(myMem.denied ?? [])
    if (myDenied.has('DIRECTORY')) return []

    const myBots = Object.values(this.state.bots).filter((b) => b.route.accountId === accountId)
    const grants = []
    for (const [peerAcc, peerMem] of Object.entries(this.state.memberships)) {
      if (peerAcc === accountId) continue
      if (peerMem.workspaceMode !== 'shared_workspace' || peerMem.workspaceId !== myMem.workspaceId) continue
      const peerDenied = new Set(peerMem.denied ?? [])
      if (peerDenied.has('DIRECTORY')) continue
      const peerBots = Object.values(this.state.bots).filter((b) => b.route.accountId === peerAcc)
      const actions = ['DIRECTORY', 'MESSAGE', 'GROUP', 'DELEGATE'].filter(
        (a) => !myDenied.has(a) && !peerDenied.has(a)
      )
      for (const src of myBots) {
        for (const dst of peerBots) {
          const gKey = `${myMem.workspaceId}|${myMem.revision}|${peerMem.revision}|${routeKeyOf(src.route)}|${routeKeyOf(dst.route)}`
          let grant = this.state.grants[gKey]
          if (!grant) {
            grant = {
              grantId: `grant_${randomUUID().slice(0, 12)}`,
              workspace: myMem.workspaceId,
              source: src.route,
              target: dst.route,
              actions,
              expiresAtMs: Date.now() + 3_600_000,
              botDisplayName: dst.displayName,
              sourceName: src.displayName,
              sourceRevision: myMem.revision,
              targetRevision: peerMem.revision
            }
            this.state.grants[gKey] = grant
            this.saveState()
          }
          grants.push(grant)
        }
      }
    }
    return grants
  }

  async handleHttp(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    const method = req.method ?? 'GET'

    if (method === 'GET' && (pathname === '/health' || pathname === '/api/hub/v1/health')) {
      return writeJson(res, 200, {
        ok: true,
        runtime: 'loopback-fixture',
        hubId: this.hubId,
        hubVersion: '0.27.1',
        protocolVersion: PROTOCOL_VERSION,
        minClientVersion: this.minClientVersion,
        serverTimeMs: Date.now(),
        wsPath: '/api/hub/v1/ws',
        capabilities: [WORKSPACE_CAPABILITY]
      })
    }

    if (method === 'POST' && pathname === '/api/hub/v1/pairing/complete') {
      const body = await readJsonBody(req)
      const token = String(body.pairingToken ?? '')
      const challenge = this.state.pairings[token]
      if (!challenge || challenge.used) {
        return writeJson(res, 401, { ok: false, code: 'INVALID_PAIRING_TOKEN' })
      }
      challenge.used = true
      const now = Date.now()
      const deviceId = `dev_${randomUUID().slice(0, 12)}`
      const dev = {
        deviceId,
        tenantId: challenge.tenantId,
        accountId: challenge.accountId,
        ownerId: challenge.ownerId,
        deviceName: String(body.deviceName ?? 'BotArk Android'),
        platform: String(body.platform ?? 'android'),
        deviceKeyFingerprint: `fp_${randomBytes(10).toString('hex')}`,
        sessionId: `sess_${randomUUID().slice(0, 12)}`,
        accessToken: `acc_${randomBytes(16).toString('hex')}`,
        refreshToken: `ref_${randomBytes(16).toString('hex')}`,
        signingKeyBase64Url: randomBytes(32).toString('base64url'),
        accessExpiresAtMs: now + this.accessTtlMs,
        refreshExpiresAtMs: now + 86_400_000,
        createdAtMs: now,
        lastSeenAtMs: now,
        scopes: Array.isArray(body.requestedScopes) ? body.requestedScopes : challenge.allowedScopes,
        revoked: false
      }
      this.state.devices[deviceId] = dev
      this.saveState()
      return writeJson(res, 200, {
        ok: true,
        hubId: this.hubId,
        device: {
          deviceId: dev.deviceId,
          tenantId: dev.tenantId,
          accountId: dev.accountId,
          ownerId: dev.ownerId,
          deviceName: dev.deviceName,
          platform: dev.platform,
          deviceKeyFingerprint: dev.deviceKeyFingerprint,
          sessionId: dev.sessionId,
          accessExpiresAtMs: dev.accessExpiresAtMs,
          refreshExpiresAtMs: dev.refreshExpiresAtMs,
          createdAtMs: dev.createdAtMs,
          lastSeenAtMs: dev.lastSeenAtMs,
          scopes: dev.scopes
        },
        accessToken: dev.accessToken,
        refreshToken: dev.refreshToken,
        signingKeyBase64Url: dev.signingKeyBase64Url
      })
    }

    if (method === 'POST' && pathname === '/api/hub/v1/sessions/refresh') {
      const body = await readJsonBody(req)
      const rt = String(body.refreshToken ?? '')
      const now = Date.now()
      const dev = Object.values(this.state.devices).find((d) => d.refreshToken === rt)
      if (!dev || dev.revoked || dev.refreshExpiresAtMs <= now) {
        return writeJson(res, 401, { ok: false, code: 'UNAUTHORIZED' })
      }
      dev.accessToken = `acc_${randomBytes(16).toString('hex')}`
      dev.refreshToken = `ref_${randomBytes(16).toString('hex')}`
      dev.accessExpiresAtMs = now + this.accessTtlMs
      dev.lastSeenAtMs = now
      this.saveState()
      return writeJson(res, 200, {
        ok: true,
        hubId: this.hubId,
        device: {
          deviceId: dev.deviceId,
          tenantId: dev.tenantId,
          accountId: dev.accountId,
          ownerId: dev.ownerId,
          deviceName: dev.deviceName,
          platform: dev.platform,
          deviceKeyFingerprint: dev.deviceKeyFingerprint,
          sessionId: dev.sessionId,
          accessExpiresAtMs: dev.accessExpiresAtMs,
          refreshExpiresAtMs: dev.refreshExpiresAtMs,
          createdAtMs: dev.createdAtMs,
          lastSeenAtMs: dev.lastSeenAtMs,
          scopes: dev.scopes
        },
        accessToken: dev.accessToken,
        refreshToken: dev.refreshToken,
        signingKeyBase64Url: dev.signingKeyBase64Url
      })
    }

    const dev = this.authenticate(req)
    if (!dev) {
      return writeJson(res, 401, { ok: false, code: 'UNAUTHORIZED' })
    }

    if (method === 'POST' && pathname === '/api/hub/v1/ws/tickets') {
      const ticket = `wst_${randomBytes(16).toString('hex')}`
      this.wsTickets.set(ticket, { deviceId: dev.deviceId, expiresAtMs: Date.now() + 30_000 })
      return writeJson(res, 200, { ok: true, ticket, expiresAtMs: Date.now() + 30_000 })
    }

    if (method === 'GET' && pathname === '/api/hub/v1/config/events') {
      return writeJson(res, 200, {
        ok: true,
        hubId: this.hubId,
        accountId: dev.accountId,
        latestConfigSeq: 0,
        events: [],
        hasMore: false,
        requiresFullRefresh: false
      })
    }

    if (method === 'POST' && pathname === '/api/hub/v1/directory/bots') {
      const body = await readJsonBody(req)
      const route = {
        hubId: this.hubId,
        providerId: String(body.providerId ?? ''),
        accountId: dev.accountId,
        botId: String(body.botId ?? '')
      }
      const key = routeKeyOf(route)
      const bot = {
        route,
        displayName: String(body.displayName ?? route.botId),
        locality: body.locality === 'desktop_local_node' ? 'desktop_local_node' : 'cloud_bot',
        executionNodeId: typeof body.executionNodeId === 'string' ? body.executionNodeId : undefined,
        acceptsDelegation: Boolean(body.acceptsDelegation)
      }
      this.state.bots[key] = bot
      this.saveState()
      return writeJson(res, 200, { ok: true, bot })
    }

    if (method === 'POST' && pathname === '/api/hub/v1/nodes/status') {
      const body = await readJsonBody(req)
      const nodeId = String(body.nodeId ?? '')
      const node = {
        nodeId,
        accountId: dev.accountId,
        displayName: String(body.displayName ?? nodeId),
        platform: String(body.platform ?? 'linux'),
        status: body.status === 'offline' ? 'offline' : 'online',
        updatedAtMs: Date.now()
      }
      this.state.nodes[`${dev.accountId}::${nodeId}`] = node
      this.saveState()
      return writeJson(res, 200, { ok: true, node })
    }

    if (method === 'POST' && pathname === '/api/hub/v1/workspace/membership') {
      const body = await readJsonBody(req)
      const mode = body.workspaceMode === 'shared_workspace' ? 'shared_workspace' : 'isolated_account'
      const workspaceId = mode === 'shared_workspace' && typeof body.workspaceId === 'string' ? body.workspaceId : null
      const denied = Array.isArray(body.denied) ? body.denied : []
      const revision = `rev_${randomUUID().slice(0, 10)}`
      this.state.memberships[dev.accountId] = {
        accountId: dev.accountId,
        workspaceMode: mode,
        workspaceId,
        denied,
        revision
      }
      this.saveState()
      if (mode === 'isolated_account') {
        this.revokeMembershipStreams(dev.accountId)
      }
      return writeJson(res, 200, {
        ok: true,
        accountId: dev.accountId,
        workspaceMode: mode,
        workspaceId,
        denied,
        revision
      })
    }

    if (method === 'GET' && pathname === '/api/hub/v1/workspace/contacts') {
      return writeJson(res, 200, { ok: true, grants: this.computeContactsFor(dev.accountId) })
    }

    if (method === 'POST' && pathname === '/api/hub/v1/workspace/actions') {
      const body = await readJsonBody(req)
      const requestId = String(req.headers['idempotency-key'] ?? randomUUID())
      const activeGrants = this.computeContactsFor(dev.accountId)
      const matched = activeGrants.find(
        (g) =>
          g.grantId === body.grantId &&
          g.workspace === body.workspaceId &&
          routeKeyOf(g.source) === routeKeyOf(body.source) &&
          routeKeyOf(g.target) === routeKeyOf(body.target) &&
          g.actions.includes(body.action)
      )
      if (!matched) {
        return writeJson(res, 403, { ok: false, code: 'FORBIDDEN', message: 'Stale or invalid workspace grant' })
      }
      return writeJson(res, 200, {
        ok: true,
        requestId,
        source: body.source,
        target: body.target,
        action: body.action,
        status: 'accepted'
      })
    }

    if (method === 'POST' && pathname === '/api/hub/v1/conversations') {
      const body = await readJsonBody(req)
      const convId = String(body.conversationId ?? `conv_${randomUUID().slice(0, 8)}`)
      const conv = {
        conversationId: convId,
        hubId: this.hubId,
        tenantId: dev.tenantId,
        accountId: dev.accountId,
        kind: body.kind === 'dm' ? 'dm' : 'group',
        title: String(body.title ?? convId),
        participants: Array.isArray(body.participants) ? body.participants : [],
        messages: this.state.conversations[convId]?.messages ?? [],
        events: this.state.conversations[convId]?.events ?? []
      }
      this.state.conversations[convId] = conv
      this.saveState()
      return writeJson(res, 200, { ok: true, hubId: this.hubId, accountId: dev.accountId, conversation: conv })
    }

    if (method === 'GET' && pathname === '/api/hub/v1/conversations/previews') {
      const previews = Object.values(this.state.conversations)
        .filter((c) => this.canAccessConversation(c, dev.accountId))
        .map((c) => ({
          conversationId: c.conversationId,
          hubId: this.hubId,
          accountId: dev.accountId,
          kind: c.kind,
          title: c.title,
          unreadCount: 0,
          unreadMentionCount: 0,
          lastSeq: c.messages.length,
          lastMessageText: c.messages[c.messages.length - 1]?.text ?? '',
          lastActivityAtMs: c.messages[c.messages.length - 1]?.createdAtMs ?? Date.now()
        }))
      return writeJson(res, 200, { ok: true, hubId: this.hubId, accountId: dev.accountId, previews })
    }

    const snapMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/snapshot$/.exec(pathname)
    if (method === 'GET' && snapMatch) {
      const convId = decodeURIComponent(snapMatch[1])
      const conv = this.state.conversations[convId]
      if (!conv || !this.canAccessConversation(conv, dev.accountId)) {
        return writeJson(res, 403, { ok: false, code: 'FORBIDDEN' })
      }
      return writeJson(res, 200, {
        ok: true,
        hubId: this.hubId,
        accountId: dev.accountId,
        conversation: {
          conversationId: conv.conversationId,
          hubId: this.hubId,
          accountId: conv.accountId,
          kind: conv.kind,
          title: conv.title,
          participants: conv.participants
        },
        resumeCursor: `cur:${conv.conversationId}:${conv.events.length}`,
        messages: conv.messages.map((m) => ({ ...m, accountId: dev.accountId })),
        watermark: {
          conversationId: conv.conversationId,
          principalId: dev.ownerId,
          lastReadSeq: conv.messages.length,
          lastDeliveredSeq: conv.messages.length,
          unreadCount: 0,
          unreadMentionCount: 0,
          updatedAtMs: Date.now()
        }
      })
    }

    const eventsMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/events$/.exec(pathname)
    if (method === 'GET' && eventsMatch) {
      const convId = decodeURIComponent(eventsMatch[1])
      const conv = this.state.conversations[convId]
      if (!conv || !this.canAccessConversation(conv, dev.accountId)) {
        return writeJson(res, 403, { ok: false, code: 'FORBIDDEN' })
      }
      const afterCursor = url.searchParams.get('afterCursor') ?? ''
      const afterSeq = Number(afterCursor.split(':').pop() || '0')
      const events = conv.events
        .filter((e) => e.visibleSeq > afterSeq)
        .map((e) => ({
          ...e,
          accountId: dev.accountId,
          payload: { ...e.payload, accountId: dev.accountId }
        }))
      return writeJson(res, 200, {
        ok: true,
        hubId: this.hubId,
        accountId: dev.accountId,
        conversationId: conv.conversationId,
        resumeCursor: `cur:${conv.conversationId}:${conv.events.length}`,
        opaqueCursor: `cur:${conv.conversationId}:${conv.events.length}`,
        requiresSnapshot: false,
        hasMore: false,
        events
      })
    }

    const msgMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/messages$/.exec(pathname)
    if (method === 'POST' && msgMatch) {
      const convId = decodeURIComponent(msgMatch[1])
      const conv = this.state.conversations[convId]
      if (!conv || !this.canAccessConversation(conv, dev.accountId)) {
        return writeJson(res, 403, { ok: false, code: 'FORBIDDEN' })
      }
      const body = await readJsonBody(req)
      const idemKey = String(req.headers['idempotency-key'] ?? '')
      const fullIdemKey = idemKey ? `${dev.accountId}:${convId}:${idemKey}` : ''
      if (fullIdemKey && this.state.idempotency[fullIdemKey]) {
        const cached = this.state.idempotency[fullIdemKey]
        return writeJson(res, 200, {
          ok: true,
          hubId: this.hubId,
          accountId: dev.accountId,
          deduplicated: true,
          message: cached.message,
          data: cached.message,
          routingReceipts: cached.routingReceipts
        })
      }

      const mentions = Array.isArray(body.mentions) ? body.mentions : []
      const routingReceipts = mentions.map((route) => {
        const bot = this.state.bots[routeKeyOf(route)]
        if (bot?.locality === 'desktop_local_node') {
          const node = this.state.nodes[`${route.accountId}::${bot.executionNodeId}`]
          if (!node || node.status === 'offline') {
            return { targetRoute: route, deliveryStatus: 'node_offline_queueable', queueable: true }
          }
          return { targetRoute: route, deliveryStatus: 'routed_local_node' }
        }
        return { targetRoute: route, deliveryStatus: 'routed_cloud' }
      })

      const now = Date.now()
      const msg = {
        messageId: `msg_${randomUUID().slice(0, 12)}`,
        hubId: this.hubId,
        accountId: dev.accountId,
        conversationId: conv.conversationId,
        seq: conv.messages.length + 1,
        authorKind: 'human',
        authorId: dev.ownerId,
        authorDisplayName: dev.ownerId,
        text: String(body.text ?? ''),
        createdAtMs: now,
        updatedAtMs: now,
        version: 1,
        deleted: false
      }
      conv.messages.push(msg)
      const ev = {
        eventId: `ev_${randomUUID().slice(0, 12)}`,
        conversationId: conv.conversationId,
        accountId: dev.accountId,
        visibleSeq: conv.events.length + 1,
        type: 'message.created',
        actorId: dev.ownerId,
        occurredAtMs: now,
        payload: {
          conversationId: conv.conversationId,
          accountId: dev.accountId,
          messageId: msg.messageId,
          authorId: msg.authorId,
          text: msg.text,
          ...(typeof body.replyToMessageId === 'string' ? { replyToMessageId: body.replyToMessageId } : {})
        }
      }
      conv.events.push(ev)
      if (fullIdemKey) {
        this.state.idempotency[fullIdemKey] = { message: msg, routingReceipts }
      }
      this.saveState()
      this.broadcastConversationEvent(conv, ev)
      return writeJson(res, 200, {
        ok: true,
        hubId: this.hubId,
        accountId: dev.accountId,
        message: msg,
        data: msg,
        routingReceipts
      })
    }

    const dispatchMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/dispatch$/.exec(pathname)
    if (method === 'POST' && dispatchMatch) {
      const convId = decodeURIComponent(dispatchMatch[1])
      const conv = this.state.conversations[convId]
      if (!conv || !this.canAccessConversation(conv, dev.accountId)) {
        return writeJson(res, 403, { ok: false, code: 'FORBIDDEN' })
      }
      const body = await readJsonBody(req)
      const targets = Array.isArray(body.targetRoutes) ? body.targetRoutes : []
      const receipts = []
      for (const route of targets) {
        const bot = this.state.bots[routeKeyOf(route)]
        if (bot?.locality === 'desktop_local_node') {
          const node = this.state.nodes[`${route.accountId}::${bot.executionNodeId}`]
          if (!node || node.status === 'offline') {
            if (targets.length === 1) {
              return writeJson(res, 503, {
                ok: false,
                code: 'EXECUTION_NODE_OFFLINE',
                message: 'Desktop local execution node is offline',
                details: { nodeId: bot.executionNodeId, queueable: true }
              })
            }
            receipts.push({ targetRoute: route, deliveryStatus: 'node_offline_queueable', queueable: true })
            continue
          }
        }
        receipts.push({ targetRoute: route, deliveryStatus: 'routed_cloud' })
      }
      return writeJson(res, 200, { ok: true, receipts })
    }

    return writeJson(res, 404, { ok: false, code: 'NOT_FOUND', path: pathname })
  }

  handleUpgrade(req, socket, head) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const ticket = String(req.headers['x-hub-ws-ticket'] ?? '')
    const entry = this.wsTickets.get(ticket)
    this.wsTickets.delete(ticket)
    if (!entry || entry.expiresAtMs < Date.now()) {
      return writeHttpUpgradeRejection(socket, 401, 'Unauthorized', { ok: false, code: 'UNAUTHORIZED' })
    }
    const dev = this.state.devices[entry.deviceId]
    if (!dev || dev.revoked) {
      return writeHttpUpgradeRejection(socket, 401, 'Unauthorized', { ok: false, code: 'DEVICE_REVOKED' })
    }
    const conversationId = url.searchParams.get('conversationId') || null
    const afterCursor = url.searchParams.get('afterCursor') || null
    if (conversationId) {
      const conv = this.state.conversations[conversationId]
      if (!conv || !this.canAccessConversation(conv, dev.accountId)) {
        return writeHttpUpgradeRejection(socket, 403, 'Forbidden', {
          ok: false,
          code: 'FORBIDDEN',
          message: 'Not authorized to subscribe to this conversation'
        })
      }
    }

    const clientEntry = { deviceId: dev.deviceId, conversationId, conn: null }
    const conn = acceptWebSocketUpgrade(req, socket, head, {}, {
      onText: (text) => {
        try {
          const frame = JSON.parse(text)
          if (frame.type === 'ping') {
            conn.sendJson({ type: 'pong', hubId: this.hubId, serverTimeMs: Date.now() })
          }
        } catch {
          /* ignore */
        }
      },
      onClose: () => {
        this.wsClients.delete(clientEntry)
      }
    })
    clientEntry.conn = conn
    this.wsClients.add(clientEntry)

    conn.sendJson({
      type: 'ws.ready',
      hubId: this.hubId,
      accountId: dev.accountId,
      deviceId: dev.deviceId,
      protocolVersion: PROTOCOL_VERSION
    })
    if (conversationId) {
      conn.sendJson({ type: 'subscribed', hubId: this.hubId, conversationId })
      const conv = this.state.conversations[conversationId]
      if (conv && afterCursor) {
        const afterSeq = Number(afterCursor.split(':').pop() || '0')
        for (const ev of conv.events) {
          if (ev.visibleSeq > afterSeq) {
            conn.sendJson({
              type: 'event',
              kind: 'event',
              hubId: this.hubId,
              accountId: dev.accountId,
              conversationId,
              opaqueCursor: `cur:${conversationId}:${ev.visibleSeq}`,
              event: ev
            })
          }
        }
      }
    }
  }

  async start() {
    this.server = http.createServer((req, res) => {
      this.handleHttp(req, res).catch((err) => {
        if (res.headersSent) return
        const status = err?.code === 'INVALID_JSON' ? 400 : 500
        writeJson(res, status, {
          ok: false,
          code: err?.code === 'INVALID_JSON' ? 'INVALID_JSON' : 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : String(err)
        })
      })
    })
    this.server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head))
    await new Promise((resolveStart) => this.server.listen(this.port, '127.0.0.1', resolveStart))
    const addr = this.server.address()
    this.port = addr.port
    return { baseUrl: `http://127.0.0.1:${this.port}`, port: this.port }
  }

  async stop() {
    for (const client of [...this.wsClients]) {
      client.conn.close(1001, 'server_stopping')
      this.wsClients.delete(client)
    }
    if (this.server) {
      await new Promise((resolveStop) => this.server.close(() => resolveStop()))
      this.server = null
    }
  }
}

const instances = new Map()
const lines = createInterface({ input: process.stdin })
const dataRoot = resolve(process.argv[2] || join(__dirname, '.tmp-loopback'))

for await (const line of lines) {
  const [cmd, hubId, arg, ttl] = line.split(' ')
  const old = instances.get(hubId)
  if (cmd === 'end') break
  if (cmd === 'start') {
    if (old?.instance) await old.instance.stop()
    const instance = new AndroidLoopbackHubInstance({
      hubId,
      dataDir: join(dataRoot, hubId),
      minClientVersion: arg || '0.27.0',
      accessTtlMs: ttl ? Number(ttl) : DEFAULT_ACCESS_TTL_MS,
      port: old?.port ?? 0
    })
    const { baseUrl, port } = await instance.start()
    instances.set(hubId, { instance, port })
    console.log(baseUrl)
  } else if (cmd === 'pair') {
    console.log(old.instance.issuePairing(arg))
  } else {
    if (cmd === 'frame') {
      const [conversationId, type, field = 'type', source = hubId, inner = conversationId] = arg.split(',')
      for (const client of old.instance.wsClients) {
        client.conn.sendJson({
          type: 'event',
          kind: 'event',
          hubId: source,
          conversationId,
          opaqueCursor: '',
          event: {
            conversationId: inner,
            [field]: type,
            eventId: randomUUID(),
            visibleSeq: 1,
            actorId: 'tester',
            occurredAtMs: Date.now(),
            payload: {}
          }
        })
      }
    } else if (cmd === 'disconnect') {
      for (const client of [...old.instance.wsClients]) {
        client.conn.close(4401, 'unauthorized')
        old.instance.wsClients.delete(client)
      }
    } else if (cmd === 'revoke') {
      old.instance.revokeDevice(arg)
    } else if (cmd === 'stop') {
      await old.instance.stop()
    } else {
      throw Error(`Unknown fixture command: ${cmd}`)
    }
    console.log('ok')
  }
}

for (const { instance } of instances.values()) {
  await instance.stop()
}
