import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GROK_LIST_METHODS } from '@shared/grokLists'
import { GROK_CHANNELS, type GrokRpcResponse } from '@shared/ipc'

/**
 * Real path: registered IPC handler -> runGrokRpc -> GrokConnectClient. Only
 * `fetch` and the stored login are fake, so platform text enters where it really does.
 */
const MARKER = 'MARKER-list-91c4-private-text'
const h = vi.hoisted(() => ({
  dir: '',
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  fetch: vi.fn(),
  refresh: vi.fn(),
  credential: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: () => h.dir, isReady: () => false },
  powerMonitor: { on: vi.fn() },
  session: { defaultSession: { resolveProxy: async () => 'DIRECT' } },
  safeStorage: {},
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => { h.handlers.set(channel, handler) } },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => undefined }
}))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => id }))
vi.mock('../mcp/dispatchIpc', () => ({ handleDispatchAccountPurged: vi.fn() }))
vi.mock('./grokLogin', () => ({ cancelAllGrokLogins: vi.fn(), cancelGrokLogin: vi.fn(), onGrokAuthCaptured: vi.fn(), openGrokLoginWindow: vi.fn() }))
vi.mock('./grokMachineId', () => ({ getOrCreateGrokMachineId: () => 'machine' }))
vi.mock('./grokSandAuth', async (original) => ({
  ...await original<typeof import('./grokSandAuth')>(),
  activeGrokCredentialSignal: () => new AbortController().signal,
  forceRefreshSandAccessToken: h.refresh,
  getValidGrokCredential: h.credential,
  grokCredentialRevision: () => 1,
  grokFetcherForAccount: () => h.fetch,
  tokenExpMs: () => Date.now() + 3_600_000
}))

h.dir = mkdtempSync(join(tmpdir(), 'grok-list-errors-'))
import { registerGrokIpc } from './grokIpc'
import { GrokManageWriter } from './grokManageWriter'

registerGrokIpc()
const event = { sender: { id: 1, once: vi.fn(), on: vi.fn(), off: vi.fn() } }
const rpc = (method: string) => h.handlers.get(GROK_CHANNELS.rpc)!(
  event, { accountId: 'a', op: 'call', method, params: { agent_id: 'g' } }) as Promise<GrokRpcResponse>

const json = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status })
const failures: [string, () => Promise<Response>, number, string][] = [
  ['500 with text in message, code and details', json(500, { code: MARKER, message: MARKER, details: [MARKER] }), 500, 'list_unavailable'],
  ['400', json(400, { error: { code: MARKER, message: MARKER } }), 400, 'list_rejected'],
  ['401 again after a refresh', json(401, { code: 'unauthenticated', message: MARKER }), 401, 'list_login_required'],
  ['200 that is not JSON', async () => new Response(MARKER), 200, 'list_bad_response'],
  ['network error with a cause', async () => { throw new TypeError(MARKER, { cause: new Error(MARKER) }) }, 0, 'list_request_failed'],
  ['abort error with text', async () => { throw new DOMException(MARKER, 'AbortError') }, 0, 'list_aborted']
]

const output: unknown[] = []
const spies: { mockRestore: () => void }[] = []
beforeEach(() => {
  output.length = 0
  h.fetch.mockReset()
  h.refresh.mockReset().mockResolvedValue({ tokens: { accessToken: 'token-2' } })
  h.credential.mockReset().mockResolvedValue({ tokens: { accessToken: 'token' } })
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    spies.push(vi.spyOn(console, level).mockImplementation((...args) => { output.push(args) }))
  }
  for (const stream of [process.stdout, process.stderr]) {
    spies.push(vi.spyOn(stream, 'write').mockImplementation((chunk) => { output.push(String(chunk)); return true }))
  }
})
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore() })
afterAll(() => rmSync(h.dir, { recursive: true, force: true }))

/** Sees non-enumerable parts too: `message`, `cause`, `stack`. */
const everything = (value: unknown): string => inspect(value, { depth: null, showHidden: true })

describe.each(Object.values(GROK_LIST_METHODS))('%s', (method) => {
  it.each(failures)('%s leaves the main process as a fixed code', async (_name, respond, status, code) => {
    h.fetch.mockImplementation(respond)
    const response = await rpc(method)
    expect(h.fetch).toHaveBeenCalled()
    expect(response).toEqual({ ok: false, status, code, message: code })
    expect(everything(response)).not.toContain(MARKER)
    expect(everything(output)).not.toContain(MARKER)
    if (status === 401) expect(h.refresh).toHaveBeenCalledOnce()
  }, 15_000)
})

it('covers a failure while loading the login', async () => {
  h.credential.mockRejectedValue(new Error(MARKER, { cause: MARKER }))
  expect(await rpc('ListGrokBotAgentTasks')).toEqual({ ok: false, status: 0, code: 'list_request_failed', message: 'list_request_failed' })
  expect(everything(output)).not.toContain(MARKER)
})

it('keeps the platform text out of a managed write: result, log and journal', async () => {
  writeFileSync(join(h.dir, 'grok-manage.json'), '{"writesEnabled":true}')
  const journalDir = join(h.dir, 'grok-manage-journal')
  mkdirSync(journalDir, { recursive: true })
  const request = { op: 'grok.task.complete', accountId: 'a', agentId: 'g', targetId: 't', seenDone: false }
  const manage = (operationId: string) => h.handlers.get(GROK_CHANNELS.manage)!(event, { ...request, operationId })

  // The read before the write fails.
  h.fetch.mockImplementation(json(500, { code: 'internal', message: MARKER }))
  const send = vi.spyOn(GrokManageWriter.prototype, 'send')
  const refused = await manage('operation-1')
  expect(refused).toEqual({ outcome: 'not_sent', code: 'list_read_failed' })
  expect(send).not.toHaveBeenCalled()

  // The reads after a (simulated) delivery fail, so a record is written.
  h.fetch.mockReset().mockImplementationOnce(json(200, { tasks: [{ taskId: 't', title: MARKER, done: false }] }))
    .mockImplementation(json(500, { code: 'internal', message: MARKER }))
  send.mockImplementation(async (input) => {
    expect(input.beforeDeliver()).toBeNull()
    return { phase: 'accepted' }
  })
  const unknown = await manage('operation-2')
  expect(unknown).toMatchObject({ outcome: 'unknown', code: 'result_unknown' })
  const files = readdirSync(journalDir).map((name) => readFileSync(join(journalDir, name), 'utf8'))
  expect(files).toHaveLength(1)
  expect(everything([refused, unknown, files, output])).not.toContain(MARKER)
  send.mockRestore()
}, 20_000)
