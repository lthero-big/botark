import { test } from 'vitest'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { WebSocketServer } from 'ws'
import type { DesktopSocketEvent } from '@shared/desktopServerBridge'
import { NativeHubSocket } from './nativeHubSocket'

test('desktop WS uses a scoped single-use handle, validates ready and reconnects with a fresh ticket', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  const client = new NativeHubSocket()
  try {
    await once(server, 'listening')
    const address = server.address()
    assert(typeof address === 'object' && address)
    const endpointUrl = 'http://127.0.0.1:' + address.port
    const ref = { hubId: 'qa-hub', accountId: 'qa-account' }
    const identity = { ...ref, deviceId: 'qa-device' }
    const store = {
      getActiveSelection: () => ref,
      getProfile: () => ({ endpointUrl }),
      getSessionStatus: async () => ({ hasSession: true, ...identity })
    } as unknown as Parameters<typeof client.prepare>[1]
    let issued = 0
    const proxy = {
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
    assert.equal((await client.prepare({ ...ref, accountId: 'other' }, store, proxy, emit)).ok, false)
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
    assert(!client.command({ action: 'send', id, data: '{"type":"ping"}' }))
    const next = await open()
    client.reset(ref)
    assert.deepEqual(events[4], { id: next.id, code: 1006 })
    const pending = client.prepare(ref, store, proxy, emit)
    client.reset()
    assert(!(await pending).ok)
  } finally {
    client.reset()
    for (const peer of server.clients) peer.terminate()
    server.close()
  }
})
