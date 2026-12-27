import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
const { HubStore, StandaloneHubServer } = await import(pathToFileURL(join(process.env.BOTARK_HUB_FIXTURE, 'index.ts')))
const instances = new Map()
const lines = createInterface({ input: process.stdin })
for await (const line of lines) {
  const [cmd, hubId, arg, ttl] = line.split(' ')
  const old = instances.get(hubId)
  if (cmd === 'end') break
  if (cmd === 'start') {
    const store = new HubStore({ hubId, accessTtlMs: ttl ? Number(ttl) : undefined, dirPath: join(process.argv[2], hubId) })
    const server = new StandaloneHubServer({
      store, hubId, host: '127.0.0.1', port: old?.port ?? 0,
      bootstrapToken: randomUUID(), minClientVersion: arg
    })
    const { baseUrl, port } = await server.start()
    instances.set(hubId, { store, server, port })
    console.log(baseUrl)
  } else if (cmd === 'pair') {
    const challenge = old.store.issuePairingChallenge({ tenantId: 'test', accountId: arg,
      ownerId: 'tester', allowedScopes: ['sync:read', 'sync:write'] })
    console.log(challenge.pairingToken)
  } else {
    // Inject an ambiguous auth close without revoking the actual device.
    if (cmd === 'frame') {
      const [conversationId, type, field = 'type', source = hubId, inner = conversationId] = arg.split(',')
      for (const client of old.server.wsClients) client.conn.sendJson({
        type: 'event', kind: 'event', hubId: source, conversationId, opaqueCursor: '',
        event: { conversationId: inner, [field]: type, eventId: randomUUID(), visibleSeq: 1,
          actorId: 'tester', occurredAtMs: Date.now(), payload: {} }
      })
    } else if (cmd === 'disconnect') {
      for (const client of old.server.wsClients) client.conn.close(4401, 'unauthorized')
    } else if (cmd === 'revoke') old.store.revokeDevice('tester', arg, 'admin', 'test')
    else if (cmd === 'stop') await old.server.stop()
    else throw Error('Unknown fixture command')
    console.log('ok')
  }
}
for (const { server } of instances.values()) await server.stop()
