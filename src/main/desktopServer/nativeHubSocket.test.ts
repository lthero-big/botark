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
