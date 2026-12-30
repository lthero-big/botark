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
      botGroups: {},
      deletedBotGroups: [],
      nodes: {},
      memberships: {},
      grants: {},
      conversations: {},
      relayJobs: {},
      idempotency: {},
      seqCounter: 0,
      configSeq: 0
    }
  }

  verifyAntiReplay(req) {
    const ts = String(req.headers['x-hub-timestamp'] ?? '').trim()
    const nonce = String(req.headers['x-hub-nonce'] ?? '').trim()
    return ts.length > 0 && /^\d+$/.test(ts) && nonce.length > 0
  }

  hasGroupSyncCapability(req) {
    const raw = String(req.headers['x-hub-capabilities'] ?? '')
    return raw.split(',').map((s) => s.trim()).includes('bot-group-sync-v1')
  }

  broadcastAccountConfigEvent(accountId, type, payload = {}) {
    for (const client of this.wsClients) {
      const dev = this.state.devices[client.deviceId]
      if (!dev || dev.revoked || dev.accountId !== accountId) continue
      client.conn.sendJson({
        type: 'event',
        kind: 'event',
        hubId: this.hubId,
        accountId: dev.accountId,
        conversationId: '__hub__',
        opaqueCursor: '',
        event: {
          eventId: `ev_${randomUUID().slice(0, 12)}`,
          conversationId: '__hub__',
          accountId: dev.accountId,
          visibleSeq: ++this.state.seqCounter,
          type,
          actorId: dev.ownerId,
          occurredAtMs: Date.now(),
          payload
        }
      })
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
      this.state.configSeq = (this.state.configSeq ?? 0) + 1
      const bot = {
        route,
        routeKey: key,
        displayName: String(body.displayName ?? route.botId),
        locality: body.locality === 'desktop_local_node' ? 'desktop_local_node' : 'cloud_bot',
        executionNodeId: typeof body.executionNodeId === 'string' ? body.executionNodeId : undefined,
        groupId: typeof body.groupId === 'string' ? body.groupId : undefined,
        configVersion: this.state.configSeq,
        acceptsDelegation: Boolean(body.acceptsDelegation),
        enabled: body.enabled !== false,
        onlineStatus: body.onlineStatus === 'offline' ? 'offline' : 'online',
        visibilityScope: body.visibilityScope === 'shared_workspace' ? 'shared_workspace' : 'owner_only',
        ...(typeof body.mainSessionDirectDmAuthorized === 'boolean'
          ? { mainSessionDirectDmAuthorized: body.mainSessionDirectDmAuthorized }
          : {}),
        ...(typeof body.mainSessionAuthVersion === 'number'
          ? { mainSessionAuthVersion: body.mainSessionAuthVersion }
          : {}),
        ...(typeof body.isolatedFreshSessionSupported === 'boolean'
          ? { isolatedFreshSessionSupported: body.isolatedFreshSessionSupported }
          : {})
      }
      this.state.bots[key] = bot
      this.saveState()
      return writeJson(res, 200, { ok: true, bot, configSeq: this.state.configSeq })
    }

    const patchBotMatch = /^\/api\/hub\/v1\/directory\/bots\/([^/]+)$/.exec(pathname)
    if (method === 'PATCH' && patchBotMatch) {
      if (!this.verifyAntiReplay(req)) {
        return writeJson(res, 400, { ok: false, code: 'REPLAY_HEADERS_REQUIRED', message: 'Missing anti-replay headers' })
      }
      const routeKey = decodeURIComponent(patchBotMatch[1])
      const bot = this.state.bots[routeKey]
      if (!bot) {
        return writeJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'Bot not found' })
      }
      if (bot.route.accountId !== dev.accountId) {
        return writeJson(res, 403, { ok: false, code: 'FORBIDDEN', message: `Cannot modify another account bot ${routeKey}` })
      }
      const body = await readJsonBody(req)
      const expectedCv = typeof body.expectedConfigVersion === 'number' ? body.expectedConfigVersion : null
      const currentCv = bot.configVersion ?? 0
      if (expectedCv !== null && currentCv > expectedCv) {
        return writeJson(res, 409, {
          ok: false,
          code: 'CONFIG_VERSION_CONFLICT',
          message: `Stale configVersion ${expectedCv} for ${routeKey}`,
          details: { routeKey, expectedConfigVersion: expectedCv, currentConfigVersion: currentCv }
        })
      }
      if (typeof body.displayName === 'string') {
        const clean = body.displayName.trim()
        if (!clean || Buffer.byteLength(clean, 'utf8') > 120) {
          return writeJson(res, 400, { ok: false, code: 'INVALID_INPUT', message: 'displayName must be 1-120 bytes' })
        }
        bot.displayName = clean
        if (body.userEdit === true) bot.nameProtected = true
      }
      if ('groupId' in body && this.hasGroupSyncCapability(req)) {
        this.state.botGroups ??= {}
        if (body.groupId === null || body.groupId === '') {
          bot.groupId = undefined
        } else if (typeof body.groupId === 'string') {
          const target = this.state.botGroups[body.groupId]
          if (target && target.accountId === dev.accountId) {
            bot.groupId = target.groupId
          }
        }
      }
      if (typeof body.mainSessionDirectDmAuthorized === 'boolean') {
        if (body.mainSessionDirectDmAuthorized === true) {
          // Android / non-bound devices MUST NEVER be allowed to enable main-session auth.
          return writeJson(res, 403, {
            ok: false,
            code: 'MAIN_SESSION_NOT_AUTHORIZED',
            message: 'Main session direct DM can only be enabled by the bound desktop device'
          })
        }
        bot.mainSessionDirectDmAuthorized = false
        bot.mainSessionAuthVersion = (bot.mainSessionAuthVersion ?? 0) + 1
        for (const job of Object.values(this.state.relayJobs ?? {})) {
          if (job.targetRouteKey === routeKey && ['queued', 'queued_offline', 'claimed', 'running', 'waiting_approval'].includes(job.state)) {
            job.state = 'revoked_cancelled'
            job.status = 'revoked_cancelled'
            job.errorCode = 'MAIN_SESSION_AUTH_REVOKED'
            job.updatedAtMs = Date.now()
          }
        }
      }
      this.state.configSeq = (this.state.configSeq ?? 0) + 1
      bot.configVersion = this.state.configSeq
      this.saveState()
      this.broadcastAccountConfigEvent(dev.accountId, 'bot.updated', { routeKey, configVersion: bot.configVersion })
      return writeJson(res, 200, {
        ok: true,
        bot,
        configSeq: this.state.configSeq,
        nameProtected: Boolean(bot.nameProtected)
      })
    }

    if (method === 'GET' && pathname === '/api/hub/v1/bot-groups') {
      this.state.botGroups ??= {}
      const groups = Object.values(this.state.botGroups)
        .filter((g) => g.accountId === dev.accountId)
        .sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name) || a.groupId.localeCompare(b.groupId))
      return writeJson(res, 200, { ok: true, groups })
    }

    if (method === 'POST' && pathname === '/api/hub/v1/bot-groups') {
      if (!this.verifyAntiReplay(req)) {
        return writeJson(res, 400, { ok: false, code: 'REPLAY_HEADERS_REQUIRED', message: 'Missing anti-replay headers' })
      }
      const body = await readJsonBody(req)
      const clean = String(body.name ?? '').trim()
      if (!clean || Buffer.byteLength(clean, 'utf8') > 80) {
        return writeJson(res, 400, { ok: false, code: 'INVALID_INPUT', message: 'Bot group name must be 1-80 bytes' })
      }
      const creationKey = typeof body.creationKey === 'string' ? body.creationKey.trim() : null
      this.state.botGroups ??= {}
      this.state.deletedBotGroups ??= []
      if (creationKey) {
        const existing = Object.values(this.state.botGroups).find(
          (g) => g.accountId === dev.accountId && g.creationKey === creationKey
        )
        if (existing) {
          return writeJson(res, 200, { ok: true, group: existing, created: false, configSeq: existing.configVersion })
        }
        const gone = this.state.deletedBotGroups.find(
          (d) => d.accountId === dev.accountId && d.creationKey === creationKey
        )
        if (gone) {
          return writeJson(res, 410, {
            ok: false,
            code: 'BOT_GROUP_DELETED',
            message: 'The bot group created with this key was deleted',
            details: { groupId: gone.groupId, creationKey }
          })
        }
      }
      const ownGroups = Object.values(this.state.botGroups).filter((g) => g.accountId === dev.accountId)
      const nextSort = typeof body.sortOrder === 'number'
        ? body.sortOrder
        : ownGroups.reduce((m, g) => Math.max(m, g.sortOrder), -1) + 1
      this.state.configSeq = (this.state.configSeq ?? 0) + 1
      const group = {
        groupId: `bgrp_${randomBytes(6).toString('hex')}`,
        accountId: dev.accountId,
        name: clean,
        sortOrder: nextSort,
        creationKey: creationKey ?? undefined,
        configVersion: this.state.configSeq
      }
      this.state.botGroups[group.groupId] = group
      this.saveState()
      this.broadcastAccountConfigEvent(dev.accountId, 'config.changed', { groupId: group.groupId })
      return writeJson(res, 201, { ok: true, group, created: true, configSeq: this.state.configSeq })
    }

    if ((method === 'PUT' || method === 'POST') && pathname === '/api/hub/v1/bot-groups/reorder') {
      if (!this.verifyAntiReplay(req)) {
        return writeJson(res, 400, { ok: false, code: 'REPLAY_HEADERS_REQUIRED', message: 'Missing anti-replay headers' })
      }
      const body = await readJsonBody(req)
      const orders = Array.isArray(body.orders) ? body.orders : []
      if (orders.length === 0) {
        return writeJson(res, 400, { ok: false, code: 'INVALID_INPUT', message: 'orders required' })
      }
      this.state.botGroups ??= {}
      for (const item of orders) {
        const g = this.state.botGroups[item.groupId]
        if (!g) return writeJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'Bot group not found' })
        if (g.accountId !== dev.accountId) return writeJson(res, 403, { ok: false, code: 'FORBIDDEN' })
      }
      this.state.configSeq = (this.state.configSeq ?? 0) + 1
      for (const item of orders) {
        const g = this.state.botGroups[item.groupId]
        g.sortOrder = Number(item.sortOrder)
        g.configVersion = this.state.configSeq
      }
      const groups = Object.values(this.state.botGroups)
        .filter((g) => g.accountId === dev.accountId)
        .sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name) || a.groupId.localeCompare(b.groupId))
      this.saveState()
      this.broadcastAccountConfigEvent(dev.accountId, 'config.changed', { reordered: true })
      return writeJson(res, 200, { ok: true, groups, configSeq: this.state.configSeq })
    }

    const groupIdMatch = /^\/api\/hub\/v1\/bot-groups\/([^/]+)$/.exec(pathname)
    if (groupIdMatch && method === 'PATCH') {
      if (!this.verifyAntiReplay(req)) {
        return writeJson(res, 400, { ok: false, code: 'REPLAY_HEADERS_REQUIRED', message: 'Missing anti-replay headers' })
      }
      const groupId = decodeURIComponent(groupIdMatch[1])
      this.state.botGroups ??= {}
      const group = this.state.botGroups[groupId]
      if (!group) return writeJson(res, 404, { ok: false, code: 'NOT_FOUND' })
      if (group.accountId !== dev.accountId) return writeJson(res, 403, { ok: false, code: 'FORBIDDEN' })
      const body = await readJsonBody(req)
      const expectedCv = typeof body.expectedConfigVersion === 'number' ? body.expectedConfigVersion : null
      if (expectedCv !== null && (group.configVersion ?? 0) > expectedCv) {
        return writeJson(res, 409, {
          ok: false,
          code: 'CONFIG_VERSION_CONFLICT',
          message: 'Stale group configVersion',
          details: { groupId, expectedConfigVersion: expectedCv, currentConfigVersion: group.configVersion }
        })
      }
      if (typeof body.name === 'string') {
        const clean = body.name.trim()
        if (!clean || Buffer.byteLength(clean, 'utf8') > 80) {
          return writeJson(res, 400, { ok: false, code: 'INVALID_INPUT' })
        }
        group.name = clean
      }
      this.state.configSeq = (this.state.configSeq ?? 0) + 1
      group.configVersion = this.state.configSeq
      this.saveState()
      this.broadcastAccountConfigEvent(dev.accountId, 'config.changed', { groupId })
      return writeJson(res, 200, { ok: true, group, configSeq: this.state.configSeq })
    }

    if (groupIdMatch && method === 'DELETE') {
      if (!this.verifyAntiReplay(req)) {
        return writeJson(res, 400, { ok: false, code: 'REPLAY_HEADERS_REQUIRED', message: 'Missing anti-replay headers on DELETE' })
      }
      const groupId = decodeURIComponent(groupIdMatch[1])
      this.state.botGroups ??= {}
      this.state.deletedBotGroups ??= []
      const group = this.state.botGroups[groupId]
      if (!group) return writeJson(res, 404, { ok: false, code: 'NOT_FOUND' })
      if (group.accountId !== dev.accountId) return writeJson(res, 403, { ok: false, code: 'FORBIDDEN' })
      const remaining = Object.values(this.state.botGroups)
        .filter((g) => g.accountId === dev.accountId && g.groupId !== groupId)
        .sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name) || a.groupId.localeCompare(b.groupId))
      if (remaining.length === 0) {
        return writeJson(res, 409, { ok: false, code: 'LAST_BOT_GROUP', message: 'The last bot group cannot be deleted' })
      }
      const movedToGroupId = remaining[0].groupId
      delete this.state.botGroups[groupId]
      if (group.creationKey) {
        this.state.deletedBotGroups.push({ accountId: dev.accountId, groupId, creationKey: group.creationKey })
      }
      const movedBotRouteKeys = []
      for (const bot of Object.values(this.state.bots)) {
        if (bot.route.accountId === dev.accountId && bot.groupId === groupId) {
          bot.groupId = movedToGroupId
          this.state.configSeq = (this.state.configSeq ?? 0) + 1
          bot.configVersion = this.state.configSeq
          movedBotRouteKeys.push(routeKeyOf(bot.route))
        }
      }
      this.state.configSeq = (this.state.configSeq ?? 0) + 1
      this.saveState()
      this.broadcastAccountConfigEvent(dev.accountId, 'config.changed', { groupId, deleted: true, movedToGroupId })
      return writeJson(res, 200, {
        ok: true,
        deleted: true,
        configSeq: this.state.configSeq,
        movedToGroupId,
        movedBotRouteKeys
      })
    }

    if (method === 'GET' && (pathname === '/api/hub/v1/directory/bots' || pathname === '/api/hub/v1/directory/bots/availability')) {
      const visibleBots = Object.values(this.state.bots).filter((b) => {
        if (b.route.accountId === dev.accountId) return true
        return b.visibilityScope === 'shared_workspace'
      })
      if (pathname.endsWith('/availability')) {
        const items = visibleBots.map((bot) => {
          const isLocal = bot.locality === 'desktop_local_node'
          const verifiedLocal = ['gemini-web', 'grok', 'meta-muse'].includes(bot.route.providerId)
          const cap = !isLocal ? 'cloud_direct' : (verifiedLocal ? 'remote_isolated_relay' : 'catalog_only_manual_bridge')
          const node = isLocal ? this.state.nodes[`${bot.route.accountId}::${bot.executionNodeId}`] : null
          const nodeOnline = !isLocal || (node && node.status === 'online')
          const isMainTracked = isLocal && bot.route.providerId === 'grok' && typeof bot.mainSessionDirectDmAuthorized === 'boolean'
          const mainAuthRequired = isMainTracked && (!bot.mainSessionDirectDmAuthorized || bot.visibilityScope !== 'owner_only')
          const directAvailable = bot.enabled !== false && cap !== 'catalog_only_manual_bridge' && !mainAuthRequired && Boolean(nodeOnline)
          const directState = cap === 'catalog_only_manual_bridge'
            ? 'catalog_only_manual_bridge'
            : mainAuthRequired
              ? 'main_session_auth_required'
              : (!isLocal ? 'cloud_ready' : (nodeOnline ? 'local_online' : 'waiting_local_node'))
          const sessionKind = isMainTracked
            ? (mainAuthRequired ? undefined : 'main')
            : (isLocal && ['gemini-web', 'meta-muse'].includes(bot.route.providerId) ? 'named' : undefined)
          return {
            routeKey: routeKeyOf(bot.route),
            bot,
            availability: {
              directDmAvailable: directAvailable,
              directDmExecutionCapability: cap,
              directDmState: directState,
              ...(sessionKind ? { directDmSessionKind: sessionKind } : {}),
              ...(isMainTracked ? {
                mainSessionDirectDmAuthorized: Boolean(bot.mainSessionDirectDmAuthorized),
                mainSessionAuthVersion: bot.mainSessionAuthVersion ?? 0,
                isolatedFreshSessionSupported: false
              } : {}),
              isAvailable: directAvailable && Boolean(bot.acceptsDelegation) && !isMainTracked,
              state: directState,
              compactLabel: cap === 'catalog_only_manual_bridge'
                ? '仅目录/手工'
                : mainAuthRequired
                  ? '未开启主会话跨端直聊'
                  : (nodeOnline ? '本机在线' : '等待本地节点')
            }
          }
        })
        return writeJson(res, 200, { ok: true, bots: items })
      }
      return writeJson(res, 200, { ok: true, bots: visibleBots })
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

    if (method === 'POST' && pathname === '/api/hub/v1/conversations/direct') {
      const body = await readJsonBody(req)
      const targetRoute = body.targetRoute
      const routeKey = String(body.targetRouteKey ?? (targetRoute ? routeKeyOf(targetRoute) : ''))
      if (!routeKey) {
        return writeJson(res, 400, { ok: false, code: 'INVALID_INPUT', message: 'targetRouteKey required' })
      }
      if (targetRoute && routeKeyOf(targetRoute) !== routeKey) {
        return writeJson(res, 400, { ok: false, code: 'INVALID_INPUT', message: 'targetRouteKey does not match targetRoute' })
      }
      const bot = this.state.bots[routeKey]
      if (!bot) {
        return writeJson(res, 404, { ok: false, code: 'NOT_FOUND', message: `Bot not found: ${routeKey}` })
      }
      if (bot.enabled === false) {
        return writeJson(res, 403, { ok: false, code: 'COLLAB_PERMISSION_REVOKED' })
      }
      if (bot.route.accountId !== dev.accountId) {
        const myMem = this.state.memberships[dev.accountId]
        const ownerMem = this.state.memberships[bot.route.accountId]
        const shared = bot.visibilityScope === 'shared_workspace' &&
          myMem?.workspaceId && ownerMem?.workspaceId && myMem.workspaceId === ownerMem.workspaceId
        if (!shared) {
          return writeJson(res, 403, { ok: false, code: 'ISOLATED_ACCOUNT_DENIED' })
        }
      }
      const isLocal = bot.locality === 'desktop_local_node'
      const verifiedLocal = ['gemini-web', 'grok', 'meta-muse'].includes(bot.route.providerId)
      const directDmCapability = !isLocal ? 'cloud_direct' : (verifiedLocal ? 'remote_isolated_relay' : 'catalog_only_manual_bridge')
      let existing = Object.values(this.state.conversations).find(
        (c) => c.accountId === dev.accountId && c.kind === 'dm' && c.primaryBotRoute && routeKeyOf(c.primaryBotRoute) === routeKey
      )
      const created = !existing
      if (!existing) {
        const now = Date.now()
        const convId = `conv_dm_${randomUUID().slice(0, 8)}`
        existing = {
          conversationId: convId,
          hubId: this.hubId,
          tenantId: dev.tenantId,
          accountId: dev.accountId,
          kind: 'dm',
          title: String(body.title || bot.displayName || bot.route.botId),
          primaryBotRoute: bot.route,
          directDmCanonical: true,
          pinned: false,
          updatedAtMs: now,
          participants: [
            { participantId: dev.ownerId, kind: 'human', role: 'owner', displayName: dev.ownerId },
            { participantId: routeKey, kind: 'bot', role: 'bot', displayName: bot.displayName, route: bot.route }
          ],
          messages: [],
          events: []
        }
        this.state.conversations[convId] = existing
        this.saveState()
      }
      return writeJson(res, created ? 201 : 200, {
        ok: true,
        created,
        deduplicated: !created,
        conversation: {
          conversationId: existing.conversationId,
          hubId: this.hubId,
          accountId: existing.accountId,
          kind: existing.kind,
          title: existing.title,
          primaryBotRoute: existing.primaryBotRoute,
          pinned: Boolean(existing.pinned),
          updatedAtMs: existing.updatedAtMs ?? Date.now()
        },
        data: {
          conversationId: existing.conversationId,
          hubId: this.hubId,
          accountId: existing.accountId,
          kind: existing.kind,
          title: existing.title,
          primaryBotRoute: existing.primaryBotRoute,
          pinned: Boolean(existing.pinned),
          updatedAtMs: existing.updatedAtMs ?? Date.now()
        },
        directDmCapability,
        providerSessionId: null
      })
    }

    const pinMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/pin$/.exec(pathname)
    if (method === 'POST' && pinMatch) {
      if (!this.verifyAntiReplay(req)) {
        return writeJson(res, 400, { ok: false, code: 'REPLAY_HEADERS_REQUIRED', message: 'Missing anti-replay headers' })
      }
      if (!Array.isArray(dev.scopes) || !dev.scopes.includes('sync:write')) {
        return writeJson(res, 403, { ok: false, code: 'FORBIDDEN' })
      }
      const convId = decodeURIComponent(pinMatch[1])
      const conv = this.state.conversations[convId]
      if (!conv) {
        return writeJson(res, 404, { ok: false, code: 'NOT_FOUND' })
      }
      if (!this.canAccessConversation(conv, dev.accountId)) {
        return writeJson(res, 403, { ok: false, code: 'FORBIDDEN' })
      }
      const body = await readJsonBody(req)
      const pinned = typeof body.pinned === 'boolean' ? body.pinned : true
      conv.pinned = pinned
      conv.updatedAtMs = Date.now()
      this.state.configSeq = (this.state.configSeq ?? 0) + 1
      this.saveState()
      this.broadcastAccountConfigEvent(conv.accountId, 'conversation.updated', {
        conversationId: conv.conversationId,
        pinned,
        primaryBotRoute: conv.primaryBotRoute
      })
      return writeJson(res, 200, {
        ok: true,
        conversation: {
          conversationId: conv.conversationId,
          hubId: this.hubId,
          accountId: conv.accountId,
          kind: conv.kind,
          title: conv.title,
          primaryBotRoute: conv.primaryBotRoute,
          pinned: Boolean(conv.pinned),
          updatedAtMs: conv.updatedAtMs
        }
      })
    }

    const relayListMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/relay-jobs$/.exec(pathname)
    if (method === 'GET' && relayListMatch) {
      const convId = decodeURIComponent(relayListMatch[1])
      const conv = this.state.conversations[convId]
      if (!conv || !this.canAccessConversation(conv, dev.accountId)) {
        return writeJson(res, 403, { ok: false, code: 'FORBIDDEN' })
      }
      const jobs = Object.values(this.state.relayJobs ?? {}).filter((j) => j.conversationId === convId)
      return writeJson(res, 200, { ok: true, jobs })
    }

    const relayCancelMatch = /^\/api\/hub\/v1\/conversations\/([^/]+)\/relay-jobs\/([^/]+)\/cancel$/.exec(pathname)
    if (method === 'POST' && relayCancelMatch) {
      const convId = decodeURIComponent(relayCancelMatch[1])
      const jobId = decodeURIComponent(relayCancelMatch[2])
      const conv = this.state.conversations[convId]
      if (!conv || !this.canAccessConversation(conv, dev.accountId)) {
        return writeJson(res, 403, { ok: false, code: 'FORBIDDEN' })
      }
      this.state.relayJobs ??= {}
      const job = this.state.relayJobs[jobId]
      if (!job || job.conversationId !== convId) {
        return writeJson(res, 404, { ok: false, code: 'NOT_FOUND' })
      }
      const wasClaimed = job.state === 'claimed' || job.state === 'running'
      job.state = 'cancelled'
      job.status = 'cancelled'
      job.cancellationOutcome = wasClaimed ? 'local_wait_aborted' : 'queued_cancelled'
      job.updatedAtMs = Date.now()
      job.completedAtMs = job.updatedAtMs
      const ev = {
        eventId: `ev_${randomUUID().slice(0, 12)}`,
        conversationId: convId,
        accountId: dev.accountId,
        visibleSeq: conv.events.length + 1,
        type: 'group_relay.job_updated',
        actorId: dev.ownerId,
        occurredAtMs: job.updatedAtMs,
        payload: { ...job, transient: false }
      }
      conv.events.push(ev)
      this.saveState()
      this.broadcastConversationEvent(conv, ev)
      return writeJson(res, 200, { ok: true, job })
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
          ...(c.primaryBotRoute ? { primaryBotRoute: c.primaryBotRoute } : {}),
          pinned: Boolean(c.pinned),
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

      const mentions = Array.isArray(body.mentions) && body.mentions.length > 0
        ? body.mentions
        : (conv.kind === 'dm' && conv.primaryBotRoute ? [conv.primaryBotRoute] : [])
      const offlineQueuePolicy = body.offlineQueuePolicy === 'queue_cancellable' ? 'queue_cancellable' : 'fail_closed'
      const offlineQueueTtlMs = typeof body.offlineQueueTtlMs === 'number' ? body.offlineQueueTtlMs : 900_000
      const now = Date.now()
      this.state.relayJobs ??= {}
      const relayJobs = []
      const routingReceipts = mentions.map((route) => {
        const key = routeKeyOf(route)
        const bot = this.state.bots[key]
        if (bot?.locality === 'desktop_local_node') {
          const node = this.state.nodes[`${route.accountId}::${bot.executionNodeId}`]
          if (!node || node.status === 'offline') {
            if (offlineQueuePolicy === 'queue_cancellable') {
              const jobId = `grj_${randomUUID().slice(0, 10)}`
              const job = {
                jobId,
                conversationId: conv.conversationId,
                jobPurpose: conv.kind === 'dm' ? 'direct_dm' : 'group_chat_relay',
                targetRouteKey: key,
                targetDisplayName: bot.displayName,
                state: 'queued_offline',
                status: 'queued_offline',
                offlineQueuePolicy,
                expiresAtMs: now + offlineQueueTtlMs,
                errorCode: 'NODE_OFFLINE',
                createdAtMs: now,
                updatedAtMs: now
              }
              this.state.relayJobs[jobId] = job
              relayJobs.push(job)
              return {
                targetRoute: route,
                routeKey: key,
                deliveryStatus: 'queued_offline',
                queueable: true,
                relayJobId: jobId,
                relayState: 'queued_offline',
                expiresAtMs: job.expiresAtMs,
                errorCode: 'NODE_OFFLINE'
              }
            }
            return {
              targetRoute: route,
              routeKey: key,
              deliveryStatus: 'node_offline_queueable',
              queueable: true,
              errorCode: 'NODE_OFFLINE',
              queueableHint: 'Execution node is offline. Confirm and resubmit with offlineQueuePolicy="queue_cancellable" to queue for up to 15 minutes.'
            }
          }
          const jobId = `grj_${randomUUID().slice(0, 10)}`
          const job = {
            jobId,
            conversationId: conv.conversationId,
            jobPurpose: conv.kind === 'dm' ? 'direct_dm' : 'group_chat_relay',
            targetRouteKey: key,
            targetDisplayName: bot.displayName,
            state: 'queued',
            status: 'queued',
            createdAtMs: now,
            updatedAtMs: now
          }
          this.state.relayJobs[jobId] = job
          relayJobs.push(job)
          return {
            targetRoute: route,
            routeKey: key,
            deliveryStatus: 'routed_local_node',
            relayJobId: jobId,
            relayState: 'queued'
          }
        }
        return { targetRoute: route, routeKey: key, deliveryStatus: 'routed_cloud' }
      })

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
        this.state.idempotency[fullIdemKey] = { message: msg, routingReceipts, relayJobs }
      }
      this.saveState()
      this.broadcastConversationEvent(conv, ev)
      return writeJson(res, 200, {
        ok: true,
        hubId: this.hubId,
        accountId: dev.accountId,
        message: msg,
        data: msg,
        routingReceipts,
        ...(relayJobs.length > 0 ? { relayJobs } : {})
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
    } else if (cmd === 'relay') {
      const rawArg = line.slice(cmd.length + 1 + hubId.length + 1)
      const [convId, jobId, state, ...rest] = rawArg.split(',')
      const text = rest.join(',')
      const conv = old.instance.state.conversations[convId]
      old.instance.state.relayJobs ??= {}
      const now = Date.now()
      const isTransient = state === 'running' && text.length > 0
      const job = {
        ...(old.instance.state.relayJobs[jobId] ?? { jobId, conversationId: convId, createdAtMs: now }),
        state,
        status: state,
        updatedAtMs: now,
        ...(isTransient ? { transient: true, progressPreview: text, progressPhase: 'streaming' } : { transient: false })
      }
      old.instance.state.relayJobs[jobId] = job
      if (state === 'completed' && text.length > 0 && conv) {
        const reply = {
          messageId: `msg_${randomUUID().slice(0, 12)}`,
          hubId,
          accountId: conv.accountId,
          conversationId: convId,
          seq: conv.messages.length + 1,
          authorKind: 'bot',
          authorId: job.targetRouteKey ?? 'bot',
          authorDisplayName: job.targetDisplayName ?? 'Bot',
          text,
          createdAtMs: now,
          updatedAtMs: now,
          version: 1,
          deleted: false
        }
        conv.messages.push(reply)
        conv.events.push({
          eventId: `ev_${randomUUID().slice(0, 12)}`,
          conversationId: convId,
          accountId: conv.accountId,
          visibleSeq: conv.events.length + 1,
          type: 'message.created',
          actorId: reply.authorId,
          occurredAtMs: now,
          payload: {
            conversationId: convId,
            accountId: conv.accountId,
            messageId: reply.messageId,
            authorId: reply.authorId,
            text: reply.text
          }
        })
        job.replyMessageId = reply.messageId
      }
      const ev = {
        eventId: `ev_${randomUUID().slice(0, 12)}`,
        conversationId: convId,
        accountId: conv?.accountId ?? 'work',
        visibleSeq: (conv?.events.length ?? 0) + 1,
        type: 'group_relay.job_updated',
        actorId: 'local-relay-worker',
        occurredAtMs: now,
        payload: job
      }
      if (!isTransient && conv) {
        conv.events.push(ev)
        old.instance.saveState()
      }
      if (conv) old.instance.broadcastConversationEvent(conv, ev)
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
