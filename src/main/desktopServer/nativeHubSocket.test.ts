import { test } from 'vitest'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { WebSocketServer } from 'ws'
import type { DesktopSocketEvent } from '@shared/desktopServerBridge'
import { connect, createServer, type PeerCertificate } from 'node:tls'
import { NativeHubSocket, socketTlsOptions } from './nativeHubSocket'

test('desktop WSS rejects TLS 1.2 and checks the hostname and configured fingerprint', async () => {
  const server = createServer({ maxVersion: 'TLSv1.2' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert(address && typeof address === 'object')
    const options = socketTlsOptions('ab'.repeat(32))
    assert.equal(options.rejectUnauthorized, true)
    const rejected = once(server, 'tlsClientError')
    const client = connect({ ...options, host: '127.0.0.1', port: address.port })
    const [error] = await once(client, 'error')
    client.destroy()
    assert.match(error.message, /protocol version/i)
    assert.equal((await rejected)[0].code, 'ERR_SSL_UNSUPPORTED_PROTOCOL')
    const cert = { subjectaltname: 'DNS:qa.test', fingerprint256: Array(32).fill('AB').join(':') } as PeerCertificate
    assert.equal(options.checkServerIdentity('qa.test', cert), undefined)
    assert(options.checkServerIdentity('other.test', cert))
    assert(options.checkServerIdentity('qa.test', { ...cert, fingerprint256: 'cd'.repeat(32) }))
    assert.throws(() => socketTlsOptions('invalid'))
  } finally {
    server.close()
  }
})

test('desktop WS uses a scoped single-use handle, validates ready and reconnects with a fresh ticket', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const client = new NativeHubSocket()
  try {
    await once(server, 'listening')
    const address = server.address()
    assert(typeof address === 'object' && address)
    const endpointUrl = 'http://127.0.0.1:' + address.port
    const ref = { hubId: 'qa-hub', accountId: 'qa-account' }
    const identity = { ...ref, deviceId: 'qa-device', sessionId: 'qa-session' }
    let authenticated = true
    let loopback = true
    const store = {
      getActiveSelection: () => ref,
      getProfile: () => ({ endpointUrl, allowIsolatedLoopback: loopback }),
      getSessionStatus: async () => ({ hasSession: authenticated, ...identity })
    } as unknown as Parameters<typeof client.prepare>[1]
    let issued = 0
    const revocations: unknown[] = []
    const proxy = {
      handleDesktopRevocation: async (...args: unknown[]) => { revocations.push(args) },
      issueWsTicket: async () => ({
        ok: true as const, ticket: 'qa_' + ++issued, ticketId: 'fake',
        expiresAtMs: Date.now() + 30000, wsOrigin: endpointUrl.replace('http:', 'ws:'),
        wsPath: '/api/hub/v1/ws'
      })
    }
    const events: DesktopSocketEvent[] = []
    const emit = (event: DesktopSocketEvent) => events.push(event)
    const waitFor = async (count: number) => {
      for (let i = 0; events.length < count && i < 100; i++) {
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.equal(events.length, count)
    }
    const inactive = await client.prepare({ ...ref, accountId: 'other' }, store, proxy, emit)
    assert(!inactive.ok && inactive.statusCode === 409 && inactive.errorCode === 'SCOPE_NOT_ACTIVE')
    authenticated = false
    const missing = await client.prepare(ref, store, proxy, emit)
    assert(!missing.ok && missing.statusCode === 401 && missing.errorCode === 'session_not_authenticated')
    authenticated = true
    assert.equal(issued, 0)
    const open = async () => {
      const result = await client.prepare(ref, store, proxy, emit)
      assert(result.ok)
      assert.deepEqual(Object.keys(result).sort(), ['id', 'ok'])
      const connected = once(server, 'connection')
      const command = { action: 'open' as const, id: result.id, conversationId: 'a&b', afterCursor: '4' }
      assert(client.command(command))
      assert(!client.command(command))
      const [peer, req] = await connected
      assert.equal(req.headers.origin, undefined)
      assert.equal(req.headers.authorization, undefined)
      assert.equal(req.headers.cookie, undefined)
      assert.equal(req.headers['sec-websocket-protocol'], 'botark-hub-v1,botark-ticket.qa_' + issued)
      assert.equal(req.url, '/api/hub/v1/ws?conversationId=a%26b&afterCursor=4')
      return { id: result.id, peer }
    }
    const first = await open()
    first.peer.send(JSON.stringify({ type: 'ws.ready', ...identity, deviceId: 'other' }))
    await waitFor(1)
    assert.deepEqual(events[0], { id: first.id, code: 1006 })
    const { id, peer } = await open()
    const ready = JSON.stringify({ type: 'ws.ready', ...identity })
    peer.send(ready)
    await waitFor(2)
    assert.deepEqual(events[1], { id, data: ready })
    assert(!client.command({ action: 'send', id, data: '{"type":"admin"}' }))
    const ping = once(peer, 'message')
    assert(client.command({ action: 'send', id, data: '{"type":"ping"}' }))
    assert.equal((await ping)[0].toString(), '{"type":"ping"}')
    peer.send('{"type":"pong"}')
    peer.send('{"type":"session.revoked"}')
    await waitFor(4)
    assert.deepEqual(events[3], { id, code: 4401 })
    assert.deepEqual(revocations, [[ref, identity.sessionId, 4401]])
    assert(!client.command({ action: 'send', id, data: '{"type":"ping"}' }))
    const next = await open()
    client.sessionRefreshed(identity)
    assert.equal(events.length, 4)
    client.sessionRefreshed({ ...identity, deviceId: 'other' })
    assert.deepEqual(events[4], { id: next.id, code: 1006 })
    const revoked = await open()
    client.reset(ref, 4401)
    assert.deepEqual(events[5], { id: revoked.id, code: 4401 })
    const changed = await open()
    loopback = false
    await client.revalidate(store)
    assert.deepEqual(events[6], { id: changed.id, code: 1006 })
    const cleared = await open()
    authenticated = false
    await client.revalidate(store)
    assert.deepEqual(events[7], { id: cleared.id, code: 1006 })
    authenticated = true
    const pending = client.prepare(ref, store, proxy, emit)
    client.reset()
    assert(!(await pending).ok)
  } finally {
    client.reset()
    for (const peer of server.clients) peer.terminate()
    server.close()
  }
})

test('desktop WS differentiates 4403 room/isolation revocations from 4401 account revocations and handles error frames', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const client = new NativeHubSocket()
  try {
    await once(server, 'listening')
    const address = server.address()
    assert(typeof address === 'object' && address)
    const endpointUrl = 'http://127.0.0.1:' + address.port
    const ref = { hubId: 'qa-hub', accountId: 'qa-account' }
    const identity = { ...ref, deviceId: 'qa-device', sessionId: 'qa-session' }
    const store = {
      getActiveSelection: () => ref,
      getProfile: () => ({ endpointUrl, allowIsolatedLoopback: true }),
      getSessionStatus: async () => ({ hasSession: true, ...identity })
    } as unknown as Parameters<typeof client.prepare>[1]
    let issued = 0
    const revocations: unknown[] = []
    const proxy = {
      handleDesktopRevocation: async (...args: unknown[]) => {
        revocations.push(args)
      },
      issueWsTicket: async () => ({
        ok: true as const,
        ticket: 'qa_rev_' + ++issued,
        ticketId: 'fake',
        expiresAtMs: Date.now() + 30000,
        wsOrigin: endpointUrl.replace('http:', 'ws:'),
        wsPath: '/api/hub/v1/ws'
      })
    }
    const events: DesktopSocketEvent[] = []
    const emit = (event: DesktopSocketEvent) => events.push(event)
    const waitFor = async (count: number) => {
      for (let i = 0; events.length < count && i < 100; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      assert.equal(events.length, count)
    }

    const openReady = async () => {
      const prepared = await client.prepare(ref, store, proxy, emit)
      assert(prepared.ok)
      const connected = once(server, 'connection')
      assert(client.command({ action: 'open', id: prepared.id }))
      const [peer] = await connected
      const before = events.length
      peer.send(JSON.stringify({ type: 'ws.ready', ...identity }))
      await waitFor(before + 1)
      return { id: prepared.id, peer }
    }

    // 1. membership_revoked -> 4403, MUST NOT revoke safeStorage
    {
      const { id, peer } = await openReady()
      const before = events.length
      const frame = JSON.stringify({
        type: 'session.revoked',
        reason: 'membership_revoked',
        code: 'room_membership_revoked',
        conversationId: 'conv-1'
      })
      peer.send(frame)
      await waitFor(before + 2)
      assert.deepEqual(events[before], { id, data: frame })
      assert.deepEqual(events[before + 1], { id, code: 4403 })
      assert.equal(revocations.length, 0)
    }

    // 2. account_isolated -> 4403, MUST NOT revoke safeStorage
    {
      const { id, peer } = await openReady()
      const before = events.length
      const frame = JSON.stringify({
        type: 'session.revoked',
        reason: 'account_isolated',
        code: 'account_isolated',
        conversationId: 'conv-2'
      })
      peer.send(frame)
      await waitFor(before + 2)
      assert.deepEqual(events[before], { id, data: frame })
      assert.deepEqual(events[before + 1], { id, code: 4403 })
      assert.equal(revocations.length, 0)
    }

    // 3. Unrecognized session.revoked reason -> fail-closed 4403 without wiping safeStorage
    {
      const { id, peer } = await openReady()
      const before = events.length
      const frame = JSON.stringify({
        type: 'session.revoked',
        reason: 'unrecognized_scope_event',
        code: 'unrecognized_scope_event'
      })
      peer.send(frame)
      await waitFor(before + 2)
      assert.deepEqual(events[before], { id, data: frame })
      assert.deepEqual(events[before + 1], { id, code: 4403 })
      assert.equal(revocations.length, 0)
    }

    // 4. Ordinary error frame & unknown frame type -> error emitted only, socket stays open, no revocation
    {
      const { id, peer } = await openReady()
      const before = events.length
      peer.send(JSON.stringify({ type: 'unknown.privilege.grant', scopes: ['admin:*'] }))
      const errFrame = JSON.stringify({ type: 'error', code: 'INVALID_INPUT', message: 'Bad frame' })
      peer.send(errFrame)
      await waitFor(before + 1)
      assert.deepEqual(events[before], { id, data: errFrame })
      assert.equal(revocations.length, 0)
      const ping = once(peer, 'message')
      assert(client.command({ action: 'send', id, data: '{"type":"ping"}' }))
      assert.equal((await ping)[0].toString(), '{"type":"ping"}')
    }

    // 5. Account/device-level session.revoked -> 4401 single-scope revocation
    for (const reason of ['user_disabled', 'device_revoked', 'force_logout', 'account_pending', 'token_revoked']) {
      const { id, peer } = await openReady()
      const before = events.length
      const prevRevocations: number = revocations.length
      const frame = JSON.stringify({ type: 'session.revoked', reason, code: reason })
      peer.send(frame)
      await waitFor(before + 2)
      assert.deepEqual(events[before], { id, data: frame })
      assert.deepEqual(events[before + 1], { id, code: 4401 })
      assert.equal(revocations.length, prevRevocations + 1)
      assert.deepEqual(revocations[prevRevocations], [ref, identity.sessionId, 4401])
    }

    // 6. error frame with USER_DISABLED / DEVICE_REVOKED -> emits error then 4401 single-scope revocation
    for (const code of ['USER_DISABLED', 'DEVICE_REVOKED']) {
      const { id, peer } = await openReady()
      const before = events.length
      const prevRevocations: number = revocations.length
      const frame = JSON.stringify({ type: 'error', code, message: 'Account revoked' })
      peer.send(frame)
      await waitFor(before + 2)
      assert.deepEqual(events[before], { id, data: frame })
      assert.deepEqual(events[before + 1], { id, code: 4401 })
      assert.equal(revocations.length, prevRevocations + 1)
      assert.deepEqual(revocations[prevRevocations], [ref, identity.sessionId, 4401])
    }
  } finally {
    client.reset()
    for (const peer of server.clients) peer.terminate()
    server.close()
  }
})
