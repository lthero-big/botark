/**
 * Zero-dependency loopback unit tests covering BOTH client (`connectRfc6455WebSocket`)
 * and server (`acceptWebSocketUpgrade`, `writeHttpUpgradeRejection`) branches of
 * `tests/rust-hub-compat/lib/rfc6455Client.mjs`.
 *
 * Executed automatically by `tests/rust-hub-compat/run-rust-parity.mjs` whenever any
 * file under `tests/rust-hub-compat/` changes (ensuring server-side RFC 6455 helpers
 * used by `android/BotArk/app/src/test/loopback.mjs` cannot regress silently).
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { describe, it } from 'node:test'
import {
  acceptWebSocketUpgrade,
  connectRfc6455WebSocket,
  writeHttpUpgradeRejection
} from './rfc6455Client.mjs'

describe('rfc6455Client client & server upgrade helpers', () => {
  it('accepts RFC 6455 upgrades, relays JSON text & ping/pong frames, and propagates close codes', async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 404
      res.end()
    })
    const activeConns = new Set()
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/reject') {
        writeHttpUpgradeRejection(socket, 403, 'Forbidden', { ok: false, code: 'FORBIDDEN' })
        return
      }
      const conn = acceptWebSocketUpgrade(
        req,
        socket,
        head,
        { selectedProtocol: 'botark-hub-v1' },
        {
          onText: (text) => {
            const msg = JSON.parse(text)
            if (msg.type === 'ping') conn.sendJson({ type: 'pong', echo: msg.seq })
            if (msg.type === 'force_revoke') conn.close(4401, 'device_revoked')
          },
          onClose: () => activeConns.delete(conn)
        }
      )
      activeConns.add(conn)
      conn.sendJson({ type: 'ws.ready', ok: true })
    })

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()

    try {
      // 1. Server rejection helper returns structured HTTP 403 JSON
      let rejected = null
      try {
        await connectRfc6455WebSocket(`ws://127.0.0.1:${port}/reject`)
      } catch (err) {
        rejected = err
      }
      assert.ok(rejected, 'expected upgrade rejection')
      assert.equal(rejected.statusCode, 403)
      assert.deepEqual(rejected.body, { ok: false, code: 'FORBIDDEN' })

      // 2. Successful upgrade + text/JSON exchange + server-initiated 4401 close
      const client = await connectRfc6455WebSocket(`ws://127.0.0.1:${port}/ws`, {
        protocols: ['botark-hub-v1']
      })
      const ready = await client.waitForMessage((m) => m.type === 'ws.ready')
      assert.equal(ready.ok, true)

      client.sendJson({ type: 'ping', seq: 7 })
      const pong = await client.waitForMessage((m) => m.type === 'pong')
      assert.equal(pong.echo, 7)

      client.sendJson({ type: 'force_revoke' })
      const closed = await client.closedPromise
      assert.equal(closed.code, 4401)
      assert.equal(closed.reason, 'device_revoked')
    } finally {
      for (const c of activeConns) c.close(1001, 'shutdown')
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
