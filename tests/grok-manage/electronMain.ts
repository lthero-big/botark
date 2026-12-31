/**
 * Runs the real writer and service inside an Electron main process against
 * local fake servers. Built and packaged on its own (see build.mjs); nothing
 * here ships in BotArk. Prints one JSON line and exits non-zero on a failure.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app, net, session } from 'electron'
import { Agent, fetch as undiciFetch } from 'undici'
import type { GrokManageResponse } from '@shared/grokManage'
import { GrokConnectClient } from '../../src/main/grok/connectClient'
import { GrokManageJournal } from '../../src/main/grok/grokManageJournal'
import { GrokManageService } from '../../src/main/grok/grokManageService'
import { GrokManageWriter, routeFromSystemProxy } from '../../src/main/grok/grokManageWriter'
import {
  defaultAccount, MARKER, startFakeGrok, startHttpProxy, startSocksProxy, TEST_LOCALHOST_CERT, type FakeGrok, type WriteBehavior
} from './fakeGrok'

const failures: string[] = []
const checks: string[] = []
const check = (name: string, ok: boolean): void => {
  checks.push(name)
  if (!ok) failures.push(name)
}
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

type Stop = 'cancel' | 'sign_out' | 'revoke'
type When = 'final_check' | 'delivered'

async function write(fake: FakeGrok, behavior: WriteBehavior, stop?: Stop, when?: When): Promise<{ result: GrokManageResponse; posts: number; reads: number; separate: boolean }> {
  fake.state.accounts.set('token', defaultAccount())
  fake.state.behavior = behavior
  fake.state.posts = 0
  fake.state.writes.length = 0
  fake.state.reads.length = 0
  const dir = mkdtempSync(join(tmpdir(), 'grok-manage-electron-'))
  const readAgent = new Agent({ connect: { ca: TEST_LOCALHOST_CERT } })
  const cancel = new AbortController()
  const credentials = new AbortController()
  let revision = 1
  let allowed = true
  const trigger = (): void => {
    if (stop === 'cancel') cancel.abort()
    if (stop === 'sign_out') { revision++; credentials.abort() }
    if (stop === 'revoke') allowed = false
  }
  const journal = new GrokManageJournal(dir)
  if (when === 'final_check') {
    const start = journal.start.bind(journal)
    journal.start = (record) => { start(record); trigger() }
  }
  fake.state.onWrite = when === 'delivered' ? trigger : undefined
  try {
    const service = new GrokManageService({
      baseUrl: fake.baseUrl,
      journal,
      writer: new GrokManageWriter({ ca: TEST_LOCALHOST_CERT }),
      writesEnabled: () => true,
      credentialRevision: () => revision,
      credentialSignal: () => credentials.signal,
      loadCredential: async () => ({ accessToken: 'token', expiresAtMs: Date.now() + 3_600_000 }),
      refreshCredential: async () => undefined,
      buildHeaders: () => ({ 'content-type': 'application/json', authorization: 'Bearer token' }),
      readList: (_id, call, signal) => new GrokConnectClient({
        baseUrl: fake.baseUrl,
        auth: { accessToken: 'token' },
        fetchImpl: ((url: string, init: object) => undiciFetch(url, { ...init, dispatcher: readAgent })) as unknown as typeof fetch
      }).unary(call.method, call.body, 'grokbot', signal),
      resolveRoute: async (_id, url) => routeFromSystemProxy(await session.defaultSession.resolveProxy(url)),
      powerEpoch: () => 0,
      rereadDelaysMs: [0, 5],
      totalTimeoutMs: behavior === 'hang' ? 800 : undefined
    })
    const result = await service.handle(
      { op: 'grok.task.complete', operationId: 'operation-1', accountId: 'a', agentId: 'agent-1', targetId: 'task-1', seenDone: false },
      { signal: cancel.signal, authorized: () => allowed })
    await pause(80)
    const connections = fake.state.reads.map((read) => read.connection)
    return { result, posts: fake.state.posts, reads: fake.state.reads.length, separate: fake.state.writes.every((sent) => !connections.includes(sent.connection)) }
  } finally {
    await readAgent.destroy()
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Old path only: `net.fetch` reads, then writes on the same connection, which the server closes. */
async function legacyControl(fake: FakeGrok): Promise<object> {
  session.defaultSession.setCertificateVerifyProc((request, callback) => callback(request.hostname === 'localhost' ? 0 : -3))
  fake.state.accounts.set('token', defaultAccount())
  fake.state.posts = 0
  fake.state.writes.length = 0
  fake.state.reads.length = 0
  fake.state.behavior = 'close_on_headers'
  const call = (method: string) => net.fetch(`${fake.baseUrl}/aiserver.v1.GrokBotService/${method}`, {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' }, body: '{}'
  })
  await (await call('ListGrokBotAgentTasks')).text()
  const failed = await call('MarkGrokBotAgentTaskDone').then(() => false, () => true)
  await pause(300)
  const readConnection = fake.state.reads[0]?.connection
  return {
    sameConnection: fake.state.writes[0]?.connection === readConnection,
    writePostsReceived: fake.state.posts,
    connections: fake.state.writes.map((sent) => sent.connection),
    callFailed: failed
  }
}

async function main(): Promise<object> {
  const fake = await startFakeGrok()
  const http = await startHttpProxy()
  const socks = await startSocksProxy()
  const routes = [
    { name: 'direct', config: { mode: 'direct' as const }, tunnels: undefined },
    { name: 'http', config: { proxyRules: `http://127.0.0.1:${http.port}`, proxyBypassRules: '<-loopback>' }, tunnels: http.tunnels },
    { name: 'socks5', config: { proxyRules: `socks5://127.0.0.1:${socks.port}`, proxyBypassRules: '<-loopback>' }, tunnels: socks.tunnels }
  ]
  const faults: WriteBehavior[] = [
    'close_after_body', 'close_on_headers', 'hang', 'half_response',
    ...[502, 503, 504, 429, 401].map((status) => ({ status })), ...[307, 308].map((status) => ({ status, location: true }))
  ]
  for (const route of routes) {
    await session.defaultSession.setProxy(route.config)
    const before = route.tunnels?.length ?? 0
    const normal = await write(fake, 'ok')
    check(`${route.name}: normal write arrives exactly once`, normal.result.outcome === 'succeeded' && normal.posts === 1)
    check(`${route.name}: write has its own connection`, normal.separate)
    if (route.tunnels) check(`${route.name}: went through the proxy`, route.tunnels.length === before + 1)
    for (const fault of faults) {
      const name = typeof fault === 'string' ? fault : fault.status
      const { result, posts } = await write(fake, fault)
      check(`${route.name}: ${name} sends at most once and is unknown`, result.outcome === 'unknown' && posts === 1)
      check(`${route.name}: ${name} leaks no platform text`, !JSON.stringify(result).includes(MARKER))
    }
    for (const stop of ['cancel', 'sign_out', 'revoke'] as const) {
      const early = await write(fake, 'ok', stop, 'final_check')
      check(`${route.name}: ${stop} before delivery sends nothing`, early.result.outcome === 'not_sent' && early.posts === 0)
      const late = await write(fake, 'hang', stop, 'delivered')
      check(`${route.name}: ${stop} after delivery is unknown`, late.result.outcome === 'unknown' && late.posts === 1)
      const answered = await write(fake, 'ok', stop, 'delivered')
      check(`${route.name}: ${stop} after delivery is unknown despite a normal 200, and nothing is read again`,
        answered.result.outcome === 'unknown' && 'releasableAtMs' in answered.result && answered.posts === 1 && answered.reads === 1)
    }
  }
  await session.defaultSession.setProxy({ mode: 'direct' })
  const legacy = await legacyControl(fake)
  await Promise.all([fake.close(), http.close(), socks.close()])
  return {
    packaged: app.isPackaged, platform: process.platform, arch: process.arch,
    electron: process.versions.electron, node: process.versions.node, processType: process.type,
    checks: checks.length, failures, legacyNetFetchControl: legacy
  }
}

app.on('window-all-closed', () => undefined)
void app.whenReady().then(main).then(
  (report) => ({ ...report, crashed: false }),
  (error: unknown) => ({ failures: ['harness'], crashed: true, error: String(error instanceof Error ? error.stack : error) })
).then((report) => {
  const line = JSON.stringify(report)
  if (process.env['GROK_MANAGE_REPORT']) writeFileSync(process.env['GROK_MANAGE_REPORT'], line)
  console.log(line)
  app.exit(report.failures.length === 0 ? 0 : 1)
})
