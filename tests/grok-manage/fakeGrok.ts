import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { once } from 'node:events'
import { connect, createServer as createNetServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'

/** Real local servers that count what arrives. Self-signed, localhost only, used by tests alone. */

const TEST_LOCALHOST_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCwPxaVFxlSGOPe
YrM9dNzdTnlciOTXm4OoyjQ4wKO8//T9vW3ghlCYLq2A+6T9VJq9r/SH94YwtYST
VwakbwH2fijd3qAt1n0M+4eUCMgCtbLJUI07y2aGOvGxcrf+LfTftvjwXx2bPAn6
UaF3dZCAAylGw/xtfLkurfS9UcOJ9TBXwKZARMYEbtvbSoV5PhO3NIQiqLeFjrK9
M04o8CRY0CFicG74rVOJOpowLGY/hvovdVrwrvDhDinRx+PVfKUx63dHW0X9/S7D
LyptE4qw/ybUVRv15APDM1TrcZOQLhfUVnmmEiUZaG6RvASfHx8GwY2JJMG8KVw6
0Wa14sdvAgMBAAECggEAL5D/T8KZr1oPWcwqktoQ59uPjoVVucj7ehkEihKXvmEY
JkkzN+cYJlJmukpwR3zHfI1aAj4wJcI/oyJYJRXeoj9/WQ4GDgj23AOgnjfWf0C5
nXKTg4FMTMrowxryhHOzxJMV0Y3iKCzGhpv0Z5C/rITt5W7smEISmoIRbOz9yKQE
m/Ny70/MDuL7GF6DCd8lhBhXOr7rV+XwbdWmi4EtNZLjuYQqz36gpYhwnHYWF1BI
Ojg8nLAz4/CA7UxNqIA+o0KIJWZP4HfcwapBag70M8Zr6QUfUMyDDR62ryOziAmZ
Bk9Pp+SYsaI7xWJiyJPlem3IMRLt9ITnIsw1e24HWQKBgQDe1jlJvEJGmUzJcaOX
M6S0+GIk2w59ApEfvOEAEJZ9z9FYMpXdfDOmMcIPf254jgtMNUndslsiZOHtPEpk
CoeGOd0j7GKYplm2Tp1lnpJs36qYAQ5KDWmUz7fhClw26Ca6e8/RmL2cGtOXwFJ5
roUf8nkMak6lcPT4YkxeWZhJOQKBgQDKedXS6Y9IiEZhA2F7Iwp7a8+jpN4WFaOf
ugtWBGF8He7wuP+9Hxm1YvneHB4w41E03sWmHiI9rtEttx221p4ILFMVVIYopwll
mmy3KSztdzWTH/E531VgTVC+g5Jjhx8UHHpTVfKE8/kvbihyHHBtfirlp8wdvBBV
lElebNdd5wKBgDSvg7X6S9UzU6NhOeN681tSSqoaHM/TtopBdxUz1tECPKXUt/g4
8GE/7HkLkQvx0ZwAEWnYTJHSNlSH57LFhotmzPE8Z4dd9WIULkSjfE0/iK8NuNor
V6Y2gmwzrd/Rfa6jrVwJ9/KbqSF8+EMKzzDhfFtCGzwke9bqLtIz7ryJAoGAC1UO
VqOj1VdrOPrLdezcJVQ/ZtVPaMUFR2dOQx4zppK2UNrJ1XfsJG7JtVi1h97xKJhf
T5DYMcObCYf6LcWNSr/QVp1IdPYEXJ9r/kRbs168rONYyPhq+tzY7BDJHLDvWFzP
q+JflHljNPhhYyGcWUR6eigOEIv6DhAimxpUY3kCgYEArjP4eANtpfRblWPJxo+R
YYaex512z3+oRbytKba1tlsl90eUNyN+LV8KHRiOZLeMlXGf6Fvu0XoHwEBUJ4Rg
XFy/APqAVeyRZEUy9SAjUEvXlgU6IZtAIsh2NM5tuZy2isXZZcKHoJloJoXcH16x
0COEOPvZ2HmMgDdIfaO8ZO0=
-----END PRIVATE KEY-----`

export const TEST_LOCALHOST_CERT = `-----BEGIN CERTIFICATE-----
MIIC9TCCAd2gAwIBAgIUfgOWUZnLHSN4beL/tbwIENnPwW8wDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTEyMjE0MTExM1oYDzIwNTYx
MTE0MTQxMTEzWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQCwPxaVFxlSGOPeYrM9dNzdTnlciOTXm4OoyjQ4wKO8
//T9vW3ghlCYLq2A+6T9VJq9r/SH94YwtYSTVwakbwH2fijd3qAt1n0M+4eUCMgC
tbLJUI07y2aGOvGxcrf+LfTftvjwXx2bPAn6UaF3dZCAAylGw/xtfLkurfS9UcOJ
9TBXwKZARMYEbtvbSoV5PhO3NIQiqLeFjrK9M04o8CRY0CFicG74rVOJOpowLGY/
hvovdVrwrvDhDinRx+PVfKUx63dHW0X9/S7DLyptE4qw/ybUVRv15APDM1TrcZOQ
LhfUVnmmEiUZaG6RvASfHx8GwY2JJMG8KVw60Wa14sdvAgMBAAGjPTA7MBoGA1Ud
EQQTMBGCCWxvY2FsaG9zdIcEfwAAATAdBgNVHQ4EFgQULbbsrEPwtdBc/9jDNxAV
4ATS6/wwDQYJKoZIhvcNAQELBQADggEBAFGeNYSgQC7yelBtrrKc5USPwbKsE6Dx
9Rh9+tkyWHKoo4XL1TGUd45m9+doAEwPhunDbJG4IQDtfGVbvBkLAZlcPYpAJ5TW
DUCb2GHNZCy3+9KU1If89HFcR9p9dcVvSfAKRFwBxsOZxY5HwfAvlK1oIOXYGqie
emQ0jdR3fZi13ei9bi3xQm0qtkVb/hKjDStFdgeNpxICjWTy/fBtdDVTjhxQUYAL
MIahOc562HtlyfLK1ZxVKSZKa/IYb8SPR+djp78HmUenH/rEgfqEMmqS2/Xun1A6
8YiR6kaM0E/xlJNPBBS2USDLk2qkfEIeBvUaxQmSkV9So/wkTLurHro=
-----END CERTIFICATE-----`

export type WriteBehavior =
  | 'ok'
  | 'ok_without_effect'
  | 'close_after_body'
  | 'close_on_headers'
  | 'hang'
  | 'half_response'
  | 'not_json'
  | { status: number; code?: string; location?: boolean; apply?: boolean }

export interface FakeWrite { method: string; connection: number; body: Record<string, unknown>; account: string }

/** Placed in titles and platform errors; must never leave the platform side. */
export const MARKER = 'MARKER-7f3a-private-text'

type Row = Record<string, unknown>
export interface FakeAccount { tasks: Row[]; automations: Row[]; routines: Row[] }

const WRITES = ['MarkGrokBotAgentTaskDone', 'SetGrokBotAgentAutomationEnabled', 'SetGrokBotAgentRoutineEnabled']

export function defaultAccount(): FakeAccount {
  return {
    tasks: [
      { taskId: 'task-1', title: `${MARKER} task`, done: false },
      { taskId: 'task-2', title: 'second', done: false }
    ],
    automations: [{ automationId: 'auto-1', isEnabled: true, recordJson: JSON.stringify({ id: 'auto-1', name: MARKER, prompt: MARKER }) }],
    routines: [{ automationId: 'routine-1', name: 'routine', isEnabled: false }]
  }
}

export async function startFakeGrok() {
  const state = {
    behavior: 'ok' as WriteBehavior,
    listExtra: {} as Row,
    listStatus: 200,
    /** Keyed by bearer token. */
    accounts: new Map<string, FakeAccount>(),
    writes: [] as FakeWrite[],
    /** Every request that is not a list read, including a followed redirect. */
    posts: 0,
    reads: [] as { method: string; connection: number }[],
    connections: 0,
    onWrite: undefined as (() => void) | undefined
  }
  const ids = new WeakMap<object, number>()
  const sockets = new Set<Socket>()
  const server = createHttpsServer({ key: TEST_LOCALHOST_KEY, cert: TEST_LOCALHOST_CERT }, (req, res) => {
    const connection = ids.get(req.socket) ?? -1
    const method = (req.url ?? '').split('/').pop() ?? ''
    const token = (req.headers.authorization ?? '').replace('Bearer ', '')
    const account = state.accounts.get(token)
    const list = /^ListGrokBotAgent(Tasks|Automations|Routines)$/.exec(method)?.[1]?.toLowerCase() as keyof FakeAccount | undefined
    if (!list) {
      state.posts++
      if (state.behavior === 'close_on_headers') {
        state.writes.push({ method, connection, body: {}, account: token })
        req.socket.destroy()
        return
      }
    }
    const chunks: Buffer[] = []
    req.on('error', () => undefined)
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const send = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers })
        res.end(JSON.stringify(body))
      }
      if (list) {
        state.reads.push({ method, connection })
        if (state.listStatus !== 200) return send(state.listStatus, { code: 'internal', message: MARKER })
        if (!account) return send(403, { code: 'permission_denied', message: MARKER })
        return send(200, { [list]: account[list], ...state.listExtra })
      }
      if (!WRITES.includes(method)) return send(404, { code: 'unimplemented' })
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      state.writes.push({ method, connection, body, account: token })
      const apply = (): void => {
        if (method === 'MarkGrokBotAgentTaskDone') {
          for (const row of account?.tasks ?? []) if (row['taskId'] === body['task_id']) row['done'] = true
        } else {
          const rows = method.includes('Routine') ? account?.routines : account?.automations
          for (const row of rows ?? []) if (row['automationId'] === body['automation_id']) row['isEnabled'] = body['is_enabled']
        }
      }
      state.onWrite?.()
      const behavior = state.behavior
      if (typeof behavior === 'object') {
        if (behavior.apply) apply()
        return send(behavior.status, { ...(behavior.code ? { code: behavior.code } : {}), message: MARKER },
          behavior.location ? { location: `/aiserver.v1.GrokBotService/${method}` } : {})
      }
      switch (behavior) {
        case 'ok': apply(); return send(200, {})
        case 'ok_without_effect': return send(200, {})
        case 'close_after_body': req.socket.destroy(); return
        case 'half_response':
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' })
          res.write(`{"partial":"${MARKER}`)
          setTimeout(() => req.socket.destroy(), 20)
          return
        case 'not_json': res.writeHead(200); res.end(MARKER); return
        case 'hang':
        case 'close_on_headers':
          return
      }
    })
  })
  server.on('secureConnection', (socket: TLSSocket) => {
    ids.set(socket, ++state.connections)
    sockets.add(socket)
    socket.on('error', () => undefined)
    socket.once('close', () => sockets.delete(socket))
  })
  server.on('tlsClientError', () => undefined)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    state,
    port: (server.address() as AddressInfo).port,
    get baseUrl() { return `https://localhost:${(server.address() as AddressInfo).port}` },
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}
export type FakeGrok = Awaited<ReturnType<typeof startFakeGrok>>

/** TLS server that counts TCP connections and every decrypted application byte. */
export async function startByteCounter() {
  const { createServer } = await import('node:tls')
  const seen = { connections: 0, bytes: 0, closed: 0 }
  const server = createServer({ key: TEST_LOCALHOST_KEY, cert: TEST_LOCALHOST_CERT }, (socket) => {
    socket.on('data', (chunk) => { seen.bytes += chunk.length })
    socket.on('error', () => undefined)
  })
  server.on('connection', (socket: Socket) => {
    seen.connections++
    socket.on('error', () => undefined)
    socket.once('close', () => { seen.closed++ })
  })
  server.on('tlsClientError', () => undefined)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    seen,
    baseUrl: `https://localhost:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

async function listen(server: Server): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>()
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.on('error', () => undefined)
    socket.once('close', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

function pipeTo(client: Socket, port: number, ready: () => void): void {
  const upstream = connect(port, '127.0.0.1', () => {
    ready()
    client.pipe(upstream)
    upstream.pipe(client)
  })
  upstream.on('error', () => client.destroy())
  client.on('error', () => upstream.destroy())
  client.once('close', () => upstream.destroy())
  upstream.once('close', () => client.destroy())
}

/** HTTP CONNECT proxy; every tunnel goes to the requested port on localhost. */
export async function startHttpProxy(refuse = false) {
  const tunnels: string[] = []
  const server = createHttpServer((_req, res) => res.writeHead(500).end())
  server.on('connect', (req, socket) => {
    tunnels.push(req.url ?? '')
    if (refuse) {
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      return
    }
    pipeTo(socket as Socket, Number((req.url ?? '').split(':').pop()), () => socket.write('HTTP/1.1 200 OK\r\n\r\n'))
  })
  return { tunnels, ...await listen(server) }
}

/** SOCKS5 without authentication, domain or IPv4 targets. */
export async function startSocksProxy() {
  const tunnels: string[] = []
  const server = createNetServer((socket) => {
    socket.once('data', () => {
      socket.write(Buffer.from([5, 0]))
      socket.once('data', (request: Buffer) => {
        const domain = request[3] === 3
        const end = domain ? 5 + request[4]! : 8
        const host = domain ? request.subarray(5, end).toString() : [...request.subarray(4, 8)].join('.')
        const port = request.readUInt16BE(end)
        tunnels.push(`${host}:${port}`)
        pipeTo(socket, port, () => socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0])))
      })
    })
  })
  return { tunnels, ...await listen(server) }
}

/** Prove the counter itself: N hand-made requests must be counted as N. */
export async function sendRawWrites(fake: FakeGrok, token: string, times: number): Promise<void> {
  for (let i = 0; i < times; i++) {
    const socket = tlsConnect({ host: 'localhost', port: fake.port, ca: TEST_LOCALHOST_CERT, servername: 'localhost' })
    await once(socket, 'secureConnect')
    const body = JSON.stringify({ agent_id: 'agent-1', task_id: 'none' })
    socket.write(`POST /aiserver.v1.GrokBotService/MarkGrokBotAgentTaskDone HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${token}\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`)
    socket.resume()
    await once(socket, 'close')
  }
}
