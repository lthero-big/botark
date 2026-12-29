import { expect, it } from 'vitest'
import { hubHttpsAgent } from './hubTransport'

it('reuses at most four sockets per TLS origin', () => {
  expect(hubHttpsAgent).toMatchObject({ keepAlive: true, maxSockets: 4 })
  expect(hubHttpsAgent.getName({ host: 'a.invalid' })).not.toBe(hubHttpsAgent.getName({ host: 'b.invalid' }))
})
