import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ dir: '', credential: vi.fn(), unary: vi.fn(), resolveProxy: vi.fn() }))

vi.mock('electron', () => ({
  app: { getPath: () => h.dir },
  powerMonitor: { on: vi.fn() },
  session: { defaultSession: { resolveProxy: h.resolveProxy } },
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
vi.mock('../muse/accountProxy', () => ({ loadAccountProxyUrl: async () => undefined }))
vi.mock('./grokWatchManager', () => ({ ensureGrokAccountWatch: vi.fn(), getGrokAccountWatch: vi.fn(), stopGrokAccountWatch: vi.fn() }))
vi.mock('./connectClient', async (original) => ({
  ...await original<typeof import('./connectClient')>(),
  GrokConnectClient: class { unary = h.unary }
}))

h.dir = mkdtempSync(join(tmpdir(), 'grok-manage-runtime-'))
import { GROK_MANAGE_SWITCH_FILE, grokManageWritesEnabled, handleGrokManage } from './grokManageRuntime'
import { runGrokRpc } from './grokRpc'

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
