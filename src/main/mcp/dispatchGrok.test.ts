import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GrokRpcResponse } from '@shared/ipc'

const mocks = vi.hoisted(() => ({
  runGrokRpc: vi.fn(),
  listGrokAccountIds: vi.fn(),
  loadGrokCredential: vi.fn(),
  extractAccountHandleFromJwt: vi.fn()
}))

vi.mock('../grok/grokRpc', () => ({ runGrokRpc: mocks.runGrokRpc }))
vi.mock('../grok/grokSandAuth', () => ({
  listGrokAccountIds: mocks.listGrokAccountIds,
  loadGrokCredential: mocks.loadGrokCredential,
  extractAccountHandleFromJwt: mocks.extractAccountHandleFromJwt
}))

import { listGrokAgentsForAccounts, runDelegatedGrokTask } from './dispatchGrok'

function ok(data: unknown): GrokRpcResponse {
  return { ok: true, data }
}

describe('dispatchGrok', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('RHEA-919 P1-9 / Gap 1: rejects BEFORE calling StartFreshGrokBotConversation or sendUserMessage (zero upstream RPCs)', async () => {
    mocks.runGrokRpc.mockImplementation(async () => {
      throw new Error('runGrokRpc must NEVER be called by runDelegatedGrokTask')
    })

    const controller = new AbortController()
    await expect(
      runDelegatedGrokTask(
        { accountId: 'acc-1', agentId: 'agent-1' },
        'Summarize today’s AI news in Chinese',
        controller.signal
      )
    ).rejects.toThrow(/does not support isolated fresh sessions/i)

    expect(mocks.runGrokRpc).not.toHaveBeenCalled()
  })

  it('aborts immediately when signal is already aborted with zero upstream RPCs', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      runDelegatedGrokTask({ accountId: 'a', agentId: 'b' }, 'hi', controller.signal)
    ).rejects.toThrow()
    expect(mocks.runGrokRpc).not.toHaveBeenCalled()
  })

  it('lists agents per signed-in account without exposing credentials', async () => {
    mocks.listGrokAccountIds.mockReturnValue(['acc-1', 'acc-offline'])
    mocks.loadGrokCredential.mockImplementation(async (accountId: string) =>
      accountId === 'acc-1' ? { tokens: { accessToken: 'secret-jwt' } } : undefined
    )
    mocks.extractAccountHandleFromJwt.mockReturnValue('alice@example.com')
    mocks.runGrokRpc.mockImplementation(async (req: { accountId: string }) => {
      if (req.accountId === 'acc-offline') return { ok: false, status: 401, message: 'Not signed in' }
      return ok({
        agents: [
          { agent_id: 'a1', name: 'Alpha', description: 'Research helper' },
          { id: 'a2', title: 'Beta' }
        ]
      })
    })

    const agents = await listGrokAgentsForAccounts()
    expect(agents).toEqual([
      {
        accountId: 'acc-1',
        agentId: 'a1',
        id: 'acc-1:a1',
        name: 'Alpha',
        description: 'Research helper',
        accountLabel: 'alice@example.com'
      },
      {
        accountId: 'acc-1',
        agentId: 'a2',
        id: 'acc-1:a2',
        name: 'Beta',
        description: '',
        accountLabel: 'alice@example.com'
      }
    ])
    expect(JSON.stringify(agents)).not.toContain('secret-jwt')
  })
})
