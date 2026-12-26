// Foreground, disposable local lab. No remote admin endpoint.
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { HubStore, StandaloneHubServer } from '../../src/main/hubPrototype/index.ts'

process.umask(0o077)
const root = mkdtempSync(join(tmpdir(), 'botark-lab-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => process.exit(1))
const labs = new Map()
const context = accountId => ({ tenantId: 'test', actorId: 'tester', deviceId: 'fixture', accountId })
const accounts = ['work', 'home']

function room(lab, conversationId, kind, bots) {
  lab.store.createConversation(context('work'), {
    conversationId, kind, title: lab.hubId + ' · ' + conversationId, idempotencyKey: randomUUID(),
    participants: [
      { participantId: 'tester', kind: 'human', role: 'owner', displayName: 'Tester' },
      ...bots.map(route => ({
        participantId: [route.hubId, route.providerId, route.accountId, route.botId].join('::'),
        kind: 'bot', role: 'bot', displayName: route.providerId === 'grok' ? '每日新闻推荐' : 'Desktop', route
      }))
    ]
  })
}
function send(lab, conversationId, text) {
  lab.store.postMessage(context('work'), { conversationId, text, idempotencyKey: randomUUID() })
}
function seed(hubId, port) {
  const store = new HubStore({ hubId, dirPath: join(root, hubId) })
  const lab = { hubId, port, store }
  labs.set(hubId, lab)
  function bot(accountId, local = false) {
    const route = { hubId, providerId: local ? 'hermes' : 'grok', accountId, botId: 'daily' }
    store.registerBot(context(accountId), {
      providerId: route.providerId, botId: route.botId, displayName: local ? 'Desktop' : '每日新闻推荐',
      locality: local ? 'desktop_local_node' : 'cloud_bot', executionNodeId: local ? 'desktop' : undefined,
      acceptsDelegation: true
    })
    return route
  }
  lab.work = bot('work')
  lab.home = bot('home')
  room(lab, 'dm', 'dm', [lab.work])
  room(lab, 'group', 'group', [lab.work, bot('work', true)])
  store.reportExecutionNodeStatus(context('work'), {
    nodeId: 'desktop', displayName: 'Desktop', platform: 'linux', status: 'offline'
  })
  send(lab, 'dm', hubId + '-private')
  send(lab, 'group', hubId + '-start ' + '合成阅读样例。'.repeat(600) + hubId + '-end')
  return lab
}
async function start(lab, block = false) {
  if (lab.server) await lab.server.stop()
  lab.server = new StandaloneHubServer({
    store: lab.store, host: '127.0.0.1', port: lab.port, hubId: lab.hubId,
    bootstrapToken: randomUUID(), minClientVersion: block ? '9.0.0' : '0.27.0'
  })
  const { baseUrl } = await lab.server.start()
  console.log(lab.hubId, baseUrl, block ? 'upgrade required' : 'ready')
}
await start(seed('a', 18741))
await start(seed('b', 18742))
const lines = createInterface({ input: process.stdin, terminal: false })
console.log('quit | <a|b> stop/start/block/share/devices | <a|b> pair/leave <work|home> | <a|b> revoke <deviceId> | <a|b> send <group|dm|shared>')
for await (const line of lines) {
  if (line === 'quit') break
  const [id, cmd, arg] = line.trim().split(/\s+/)
  const lab = labs.get(id)
  if (!lab) continue
  const { store } = lab
  try {
    if (cmd === 'stop') {
      await lab.server?.stop()
      lab.server = null
    } else if (cmd === 'start' || cmd === 'block') await start(lab, cmd === 'block')
    else if (cmd === 'pair' && accounts.includes(arg) && process.stdout.isTTY) {
      console.log(store.issuePairingChallenge({
        tenantId: 'test', accountId: arg, ownerId: 'tester', allowedScopes: ['sync:read', 'sync:write']
      }).pairingToken)
    } else if (cmd === 'share') room(lab, 'shared', 'group', [lab.work, lab.home])
    else if (cmd === 'leave' && accounts.includes(arg)) {
      store.setAccountCollaborationPolicy(context(arg), { workspaceMode: 'isolated_account', revision: randomUUID() })
    } else if (cmd === 'send' && ['dm', 'group', 'shared'].includes(arg)) send(lab, arg, id + '-' + Date.now())
    else if (cmd === 'devices') {
      for (const d of store.listDevices('tester', 'test')) console.log(d.accountId, d.deviceId, d.revokedAtMs)
    } else if (cmd === 'revoke' && arg) store.revokeDevice('tester', arg, 'admin', 'test')
    else throw Error('Invalid command or non-interactive pairing')
    console.log('ok')
  } catch (error) {
    console.error('Rejected:', error.code ?? error.message)
  }
}
for (const lab of labs.values()) await lab.server?.stop()
lines.close()
process.stdin.pause()
