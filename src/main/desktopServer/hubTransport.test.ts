import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import https, { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import {
  claimHttpsAgent,
  DesktopHubTransportError,
  postCollabJob,
  hubHttpsAgent,
  sendSecureHubJsonRequest
} from './hubTransport'

it('reuses at most four sockets per TLS origin', () => {
  expect(hubHttpsAgent).toMatchObject({ keepAlive: true, maxSockets: 4, maxCachedSessions: 0 })
  expect(hubHttpsAgent.getName({ host: 'a.invalid' })).not.toBe(hubHttpsAgent.getName({ host: 'b.invalid' }))
})

it('checks the certificate pin on successive fresh TLS 1.3 connections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'botark-test-tls-'))
  const previous = hubHttpsAgent.options.ca
  const server = createServer({ minVersion: 'TLSv1.3' }, (_, response) => {
    response.setHeader('Connection', 'close')
    response.end('{}')
  })
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: dir, stdio: 'ignore' })
    const cert = readFileSync(join(dir, 'cert.pem'))
    server.setSecureContext({ cert, key: readFileSync(join(dir, 'key.pem')) })
    hubHttpsAgent.options.ca = cert
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Expected TCP listener')
    const request = (trustedCertPinSha256: string) => sendSecureHubJsonRequest({
      endpointUrl: `https://127.0.0.1:${address.port}`, allowIsolatedLoopback: true,
      method: 'GET', path: '/api/hub/v1/health', trustedCertPinSha256
    })
    const pin = new X509Certificate(cert).fingerprint256
    for (let i = 0; i < 2; i++) {
      await expect(request(pin)).resolves.toMatchObject({ certPinVerified: true, tlsProtocol: 'TLSv1.3' })
    }
    await expect(request('ab'.repeat(32))).rejects.toMatchObject({ code: 'cert_pin_mismatch' })
  } finally {
    hubHttpsAgent.options.ca = previous
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('isolates long claims from the normal TLS pool and 8s timeout', async () => {
  const request = vi.spyOn(https, 'request').mockImplementation(() => { throw Error('captured') })
  const params = {
    endpointUrl: 'https://hub.example.test', accessToken: 'synthetic', nodeId: 'node',
    platform: 'linux', status: 'online', displayName: 'node', exposedBotKeys: []
  } as const
  try {
    expect(claimHttpsAgent).not.toBe(hubHttpsAgent)
    for (const action of ['claim', 'heartbeat', 'complete'] as const) {
      const claim = action === 'claim'
      await expect(postCollabJob(params, action, claim ? { waitMs: 20000 } : {}, claim ? undefined : 'lease'))
        .rejects.toThrow('captured')
      expect(request).toHaveBeenLastCalledWith(expect.any(URL), expect.objectContaining({
        timeout: claim ? 28000 : 8000, agent: claim ? claimHttpsAgent : hubHttpsAgent
      }), expect.any(Function))
    }
  } finally {
    request.mockRestore()
  }
})

it('RHEA-941 P2 #2: postCollabJob preserves serverCode (e.g. RUN_ALREADY_TERMINAL) on 409 rejections', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(409, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, code: 'RUN_ALREADY_TERMINAL', message: 'Relay job already terminal' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address')
    await expect(
      postCollabJob(
        {
          endpointUrl: `http://127.0.0.1:${addr.port}`,
          allowIsolatedLoopback: true,
          accessToken: 'synthetic',
          nodeId: 'node',
          platform: 'linux',
          status: 'online',
          displayName: 'node',
          exposedBotKeys: []
        },
        'complete',
        { outcome: 'completed', replyText: 'ok' },
        'njl_409'
      )
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DesktopHubTransportError &&
        err.code === 'relay_rejected' &&
        err.statusCode === 409 &&
        err.serverCode === 'RUN_ALREADY_TERMINAL'
    )
  } finally {
    server.close()
  }
})
