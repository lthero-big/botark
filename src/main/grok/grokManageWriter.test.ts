import { expect, it, vi } from 'vitest'

type Handler = { onRequestStart: (controller: unknown, context: unknown) => void; onResponseError: (controller: unknown, error: Error) => void }
const starts: ('started' | 'refused')[] = []

vi.mock('undici', async (original) => ({
  ...await original<typeof import('undici')>(),
  // What undici does when a connection closes with an "informational" error:
  // it puts the running request back and starts it again on a new connection.
  Client: class {
    dispatch(_options: unknown, handler: Handler): boolean {
      for (let i = 0; i < 3; i++) {
        try {
          handler.onRequestStart({}, null)
          starts.push('started')
        } catch {
          starts.push('refused')
        }
      }
      handler.onResponseError({}, new Error('MARKER'))
      return true
    }
    async destroy(): Promise<void> {}
  }
}))

import { GrokManageWriter } from './grokManageWriter'

it('refuses a second start of the same request by undici itself', async () => {
  const beforeDeliver = vi.fn(() => null)
  const result = await new GrokManageWriter().send({
    url: 'https://localhost/service/Method', headers: {}, body: '{}', route: { kind: 'direct' },
    signal: new AbortController().signal, abortCode: () => 'canceled', beforeDeliver
  })
  expect(starts).toEqual(['started', 'refused', 'refused'])
  expect(beforeDeliver).toHaveBeenCalledOnce()
  expect(result).toEqual({ phase: 'unknown' })
})
