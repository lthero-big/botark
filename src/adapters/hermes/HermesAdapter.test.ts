import { afterEach, expect, it, vi } from 'vitest'
import type { HermesRpcRequest, HermesRpcResponse } from '@shared/ipc'
import type { HermesTurnEvent } from './events'
import { HermesAdapter } from './HermesAdapter'

const message = { accountId: 'fixture', conversationId: 'bot', text: 'Hello' }
afterEach(() => vi.unstubAllGlobals())

it('does not mark an IPC or gateway rejection as accepted', async () => {
  vi.stubGlobal('window', { electron: { hermes: {
    onEvent: () => () => undefined,
    rpc: async () => ({ ok: false, status: 401, message: 'Fixture credentials rejected' })
  } } })
  const accepted = vi.fn()
  await expect(new HermesAdapter().sendMessage({ ...message, onAccepted: accepted })).rejects.toMatchObject({
    code: 'not-connected'
  })
  expect(accepted).not.toHaveBeenCalled()
})

it('correlates gateway acceptance by request ID and forwards sessionId before a stream failure', async () => {
  let emit!: (event: HermesTurnEvent) => void
  vi.stubGlobal('window', { electron: { hermes: {
    onEvent: (listener: typeof emit) => { emit = listener; return () => undefined },
    rpc: async (request: Extract<HermesRpcRequest, { op: 'sendMessage' }>) => {
      emit({ type: 'accepted', accountId: request.accountId, requestId: 'different-request', sessionId: 'wrong-session' })
      expect(accepted).not.toHaveBeenCalled()
      const event = {
        type: 'accepted',
        accountId: request.accountId,
        requestId: request.requestId!,
        sessionId: 'hermes-sess-accepted'
      } as const
      emit(event)
      emit(event)
      return { ok: false, status: 502, message: 'Fixture stream disconnected' }
    }
  } } })
  const accepted = vi.fn()
  await expect(new HermesAdapter().sendMessage({ ...message, onAccepted: accepted })).rejects.toThrow('Fixture stream disconnected')
  expect(accepted).toHaveBeenCalledTimes(1)
  expect(accepted).toHaveBeenCalledWith('hermes-sess-accepted')
})

it('retains accepted sessionId on AbortError and when receipt omits sessionId', async () => {
  let emit!: (event: HermesTurnEvent) => void
  const rpc = vi.fn(async (request: Extract<HermesRpcRequest, { op: 'sendMessage' }>): Promise<HermesRpcResponse> => {
    emit({
      type: 'accepted',
      accountId: request.accountId,
      requestId: request.requestId!,
      sessionId: 'hermes-sess-aborted'
    })
    return { ok: false, status: 0, code: 'aborted', message: 'Aborted' }
  })
  vi.stubGlobal('window', { electron: { hermes: {
    onEvent: (listener: typeof emit) => { emit = listener; return () => undefined },
    rpc
  } } })
  const accepted = vi.fn()
  const abortedReceipt = await new HermesAdapter().sendMessage({ ...message, onAccepted: accepted })
  expect(accepted).toHaveBeenCalledWith('hermes-sess-aborted')
  expect(abortedReceipt.sessionId).toBe('hermes-sess-aborted')
  expect(abortedReceipt.noReply).toBe(true)

  rpc.mockImplementationOnce(async (request: Extract<HermesRpcRequest, { op: 'sendMessage' }>) => {
    emit({
      type: 'accepted',
      accountId: request.accountId,
      requestId: request.requestId!,
      sessionId: 'hermes-sess-fallback'
    })
    return { ok: true, data: { text: 'Done' } }
  })
  const fallbackAccepted = vi.fn()
  const receipt = await new HermesAdapter().sendMessage({ ...message, onAccepted: fallbackAccepted })
  expect(fallbackAccepted).toHaveBeenCalledWith('hermes-sess-fallback')
  expect(receipt.sessionId).toBe('hermes-sess-fallback')
})
