import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ dir: '', credential: vi.fn(), unary: vi.fn(), resolveProxy: vi.fn() }))

vi.mock('electron', () => ({
  app: { getPath: () => h.dir },
  powerMonitor: { on: vi.fn() },
  session: { defaultSession: { resolveProxy: h.resolveProxy } },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    decryptStringAsync: async (buffer: Buffer) => ({ result: buffer.toString('utf8') })
  },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('./grokSandAuth', () => ({
  activeGrokCredentialSignal: () => new AbortController().signal,
  forceRefreshSandAccessToken: vi.fn(),
  getValidGrokCredential: h.credential,
  grokCredentialRevision: () => 1,
  grokFetcherForAccount: () => fetch,
  tokenExpMs: () => Date.now() + 3_600_000
}))
vi.mock('./grokMachineId', () => ({ getOrCreateGrokMachineId: () => 'machine' }))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => id }))
vi.mock('./grokWatchManager', () => ({ ensureGrokAccountWatch: vi.fn(), getGrokAccountWatch: vi.fn(), stopGrokAccountWatch: vi.fn() }))
vi.mock('./connectClient', async (original) => ({
  ...await original<typeof import('./connectClient')>(),
  GrokConnectClient: class { unary = h.unary }
}))

h.dir = mkdtempSync(join(tmpdir(), 'grok-manage-runtime-'))
import { GROK_MANAGE_SWITCH_FILE, grokManageWritesEnabled, handleGrokManage } from './grokManageRuntime'
import { GrokManageWriter } from './grokManageWriter'
import { runGrokRpc } from './grokRpc'
import { loadAccountProxyUrl } from '../muse/accountProxy'

afterAll(() => rmSync(h.dir, { recursive: true, force: true }))
beforeEach(() => {
  vi.clearAllMocks()
  h.credential.mockResolvedValue({ tokens: { accessToken: 'token' } })
  rmSync(join(h.dir, GROK_MANAGE_SWITCH_FILE), { force: true })
})

const request = { op: 'grok.task.complete', operationId: 'operation-1', accountId: 'a', agentId: 'g', targetId: 't', seenDone: false }

describe('managed write switch', () => {
  it('is off unless the file says exactly true', async () => {
    expect(grokManageWritesEnabled()).toBe(false)
    for (const [text, enabled] of [['{"writesEnabled":true}', true], ['{"writesEnabled":"true"}', false], ['null', false], ['{', false]] as const) {
      writeFileSync(join(h.dir, GROK_MANAGE_SWITCH_FILE), text)
      expect(grokManageWritesEnabled()).toBe(enabled)
    }
  })
  it('sends and reads nothing while off', async () => {
    expect(await handleGrokManage({ op: 'status' })).toEqual({ outcome: 'status', writesEnabled: false })
    expect(await handleGrokManage(request)).toEqual({ outcome: 'not_sent', code: 'writes_disabled' })
    expect(h.unary).not.toHaveBeenCalled()
  })
  it('reads through the normal client and refuses an unclear system proxy', async () => {
    writeFileSync(join(h.dir, GROK_MANAGE_SWITCH_FILE), '{"writesEnabled":true}')
    h.unary.mockResolvedValue({ tasks: [{ taskId: 't', done: false }] })
    h.resolveProxy.mockResolvedValue('SOCKS 127.0.0.1:1')
    expect(await handleGrokManage(request)).toEqual({ outcome: 'not_sent', code: 'proxy_unresolved' })
    expect(h.unary.mock.calls.map((call) => call[0])).toEqual(['ListGrokBotAgentTasks'])
  })
})

describe('account proxy store', () => {
  const PROXY_FILE = 'muse-account-proxy.json'
  const enc = (value: unknown) => ({ enc: Buffer.from(JSON.stringify(value)).toString('base64') })
  const store = (text: string) => writeFileSync(join(h.dir, PROXY_FILE), text)
  const send = vi.spyOn(GrokManageWriter.prototype, 'send')
  let sequence = 0
  const attempt = () => handleGrokManage({ ...request, operationId: `proxy-op-${++sequence}` })

  beforeEach(() => {
    for (const name of readdirSync(h.dir)) if (name.startsWith(PROXY_FILE)) rmSync(join(h.dir, name))
    writeFileSync(join(h.dir, GROK_MANAGE_SWITCH_FILE), '{"writesEnabled":true}')
    h.unary.mockResolvedValue({ tasks: [{ taskId: 't', done: false }] })
    h.resolveProxy.mockResolvedValue('DIRECT')
    send.mockResolvedValue({ phase: 'not_sent', code: 'connect_failed' })
  })

  it('uses the system route only when the account certainly has no proxy', async () => {
    await attempt()
    store(JSON.stringify({ other: enc({ mode: 'http', host: 'h', port: 1 }) }))
    await attempt()
    expect(send.mock.calls.map(([input]) => input.route)).toEqual([{ kind: 'direct' }, { kind: 'direct' }])
  })
  it('uses the configured proxy', async () => {
    store(JSON.stringify({ a: enc({ mode: 'http', host: '127.0.0.1', port: 7890 }) }))
    await attempt()
    expect(send.mock.calls[0]![0].route).toEqual({ kind: 'proxy', url: 'http://127.0.0.1:7890' })
    expect(h.resolveProxy).not.toHaveBeenCalled()
  })
  it.each([
    ['broken JSON', '{"a":{"enc":"x"'],
    ['empty file', ''],
    ['wrong shape', '[]'],
    ['null', 'null'],
    ['entry without its secret', '{"a":{}}'],
    ['null entry', '{"a":null}'],
    ['undecodable entry', '{"a":{"enc":"AAAA"}}'],
    ['entry that holds no proxy', JSON.stringify({ a: enc(null) })]
  ])('refuses, without reading or sending: %s', async (_name, text) => {
    store(text)
    expect(await attempt()).toEqual({ outcome: 'not_sent', code: 'list_read_failed' })
    expect(h.unary).not.toHaveBeenCalled()
    expect(h.resolveProxy).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })
  it('still refuses after another reader moved the corrupt store aside and it was recreated', async () => {
    store('{broken')
    expect(await loadAccountProxyUrl('a')).toBeUndefined()
    expect(readdirSync(h.dir)).not.toContain(PROXY_FILE)
    expect(await attempt()).toMatchObject({ outcome: 'not_sent' })
    store(JSON.stringify({ other: enc({ mode: 'http', host: 'h', port: 1 }) }))
    expect(await attempt()).toMatchObject({ outcome: 'not_sent' })
    expect(send).not.toHaveBeenCalled()
    // Saving this account's proxy again settles it.
    store(JSON.stringify({ a: enc({ mode: 'http', host: '127.0.0.1', port: 7890 }) }))
    await attempt()
    expect(send).toHaveBeenCalledOnce()
  })
  it('refuses when the store breaks between the list read and the route', async () => {
    h.unary.mockImplementation(async () => {
      store('{broken')
      return { tasks: [{ taskId: 't', done: false }] }
    })
    expect(await attempt()).toEqual({ outcome: 'not_sent', code: 'proxy_unresolved' })
    expect(send).not.toHaveBeenCalled()
  })
})

describe('generic call', () => {
  it.each(['MarkGrokBotAgentTaskDone', 'SetGrokBotAgentAutomationEnabled', 'SetGrokBotAgentRoutineEnabled', 'markgrokbotagenttaskdone'])('refuses %s', async (method) => {
    for (const service of [undefined, 'sandbox'] as const) {
      expect(await runGrokRpc({ accountId: 'a', op: 'call', method, service, params: {} })).toMatchObject({ ok: false, code: 'grok_manage_write_only' })
    }
    expect(h.unary).not.toHaveBeenCalled()
    expect(h.credential).not.toHaveBeenCalled()
  })
  it('still serves other methods', async () => {
    h.unary.mockResolvedValue({ ok: 1 })
    expect(await runGrokRpc({ accountId: 'a', op: 'call', method: 'ListGrokBotAgentSkills', params: {} })).toEqual({ ok: true, data: { ok: 1 } })
  })
})
