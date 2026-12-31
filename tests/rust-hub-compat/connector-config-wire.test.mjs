/**
 * RHEA-791 1c: two devices edit the same cloud Bot on a real Rust Hub, through the app's own save code.
 * The account, key and settings are synthetic, and no provider is contacted.
 */
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import '../../src/renderer/src/components/chat/_stage4aTestDom'
import { loginAs } from './lib/login.mjs'

const hubId = 'hub-config-ci'
const dir = mkdtempSync(join(tmpdir(), 'config-wire-'))
let proc, endpointUrl, api, saveConnectorConfig, here, there, connectorId

async function raw(path, auth, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(endpointUrl + '/api/hub/v1/' + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Hub-Timestamp': String(Date.now()),
      'X-Hub-Nonce': randomBytes(16).toString('hex'),
      ...(auth ? { Authorization: 'Bearer ' + auth.accessToken } : {}),
    },
    body: body && JSON.stringify(body),
  })
  const result = await res.json()
  expect(res.ok, `${method} ${path}: ${res.status} ${result.code ?? ''}`).toBe(true)
  return result
}

const read = async (auth) => (await api.listHubCloudConnectors(auth)).find((c) => c.connectorId === connectorId)

/** Counts the requests, since one save may write at most twice. */
async function save(auth, opened, changes, secret) {
  let sends = 0
  const result = await saveConnectorConfig({
    opened, changes, secret,
    send: (patch) => { sends += 1; return api.updateHubCloudConnectorConfig(auth, connectorId, patch) },
    read: () => api.listHubCloudConnectors(auth),
  })
  return { ...result, sends }
}

beforeAll(async () => {
  const bin = process.env.BOTARK_RUST_HUB_BIN
  if (!bin) throw new Error('BOTARK_RUST_HUB_BIN is required')
  const probe = http.createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  endpointUrl = 'http://127.0.0.1:' + port
  const env = {
    BOTARK_HUB_MASTER_KEY: randomBytes(32).toString('base64url'),
    BOTARK_HUB_ID: hubId,
    BOTARK_HUB_PUBLIC_ORIGIN: endpointUrl,
  }
  const data = ['--data-dir', join(dir, 'data')]
  execFileSync(bin, ['admin', 'bootstrap', ...data, '--hub-id', hubId, '--username', 'config_ci', '--email', 'config@ci.invalid'], {
    env, input: 'ConfigAdminPass!2026\n',
  })
  proc = spawn(bin, ['serve', ...data, '--host', '127.0.0.1', '--port', String(port)], { env, stdio: 'inherit' })
  await vi.waitFor(async () => expect((await fetch(endpointUrl + '/api/hub/v1/health')).ok).toBe(true), { timeout: 16000, interval: 80 })

  const first = await raw('auth/login', null, {
    username: 'config_ci', password: 'ConfigAdminPass!2026', deviceName: 'setup', platform: 'linux',
  })
  const password = 'RotatedConfigPass!2026'
  await raw('auth/password/change', first, { currentPassword: 'ConfigAdminPass!2026', newPassword: password })
  api = await import('../../src/renderer/src/services/hubClient.ts')
  ;({ saveConnectorConfig } = await import('../../src/renderer/src/services/connectorConfigSave.ts'))
  const device = async (platform) => {
    const session = await loginAs(endpointUrl, { username: 'config_ci', password, platform, deviceName: platform })
    return { endpointUrl, accessToken: session.accessToken, clockOffsetMs: 0, hubId, accountId: session.device.accountId }
  }
  here = await device('mac')
  there = await device('web')
}, 60_000)

beforeEach(async () => {
  const created = await api.registerHubCloudConnector(here, {
    providerId: 'gemini', displayName: 'Cloud', locality: 'hub_cloud_connector', binding: 'server_key',
    secret: { apiKey: 'synthetic-key-one' }, config: { model: 'model-one', systemInstruction: 'Old' },
  })
  connectorId = created.connectorId
  expect(await read(here)).toMatchObject({ alias: 'Cloud', config: { model: 'model-one', systemInstruction: 'Old' } })
})

afterAll(async () => {
  if (proc && proc.exitCode === null) {
    const exited = once(proc, 'exit')
    proc.kill('SIGTERM')
    const force = setTimeout(() => proc.kill('SIGKILL'), 3000)
    await exited
    clearTimeout(force)
  }
  rmSync(dir, { recursive: true, force: true })
})

it('edits to different fields are both kept', async () => {
  const opened = await read(here)
  expect(await save(there, await read(there), { systemInstruction: 'Theirs' })).toMatchObject({ status: 'saved', merged: false, sends: 1 })
  expect(await save(here, opened, { name: 'Renamed', temperature: 0.3 })).toMatchObject({ status: 'saved', merged: true, sends: 2 })
  expect(await read(there)).toMatchObject({
    alias: 'Renamed', config: { model: 'model-one', systemInstruction: 'Theirs', temperature: 0.3 },
  })
})

it('edits to the same field wait for the user, and keeping mine then works', async () => {
  const opened = await read(here)
  await save(there, await read(there), { systemInstruction: 'Theirs' })
  const result = await save(here, opened, { systemInstruction: 'Mine', model: 'model-two' })
  expect(result).toMatchObject({ status: 'conflict', sends: 1, conflict: { fields: ['systemInstruction'] } })
  expect((await read(there)).config).toMatchObject({ systemInstruction: 'Theirs', model: 'model-one' })
  expect(await save(here, result.conflict.current, { systemInstruction: 'Mine', model: 'model-two' })).toMatchObject({ status: 'saved', sends: 1 })
  expect((await read(there)).config).toMatchObject({ systemInstruction: 'Mine', model: 'model-two' })
})

it('a key replaced on another device is not replaced again without asking', async () => {
  const opened = await read(here)
  await save(there, await read(there), {}, { apiKey: 'synthetic-key-two' })
  const theirs = (await read(there)).keyFingerprint
  expect(theirs).not.toBe(opened.keyFingerprint)
  const result = await save(here, opened, {}, { apiKey: 'synthetic-key-three' })
  expect(result).toMatchObject({ status: 'conflict', sends: 1, conflict: { fields: [], keyRotated: true } })
  expect(JSON.stringify(result)).not.toContain('synthetic-key')
  expect((await read(there)).keyFingerprint).toBe(theirs)
})

it('a Bot deleted on another device is reported or refused, never recreated', async () => {
  const opened = await read(here)
  await api.deleteHubCloudConnector(there, connectorId)
  const outcome = await save(here, opened, { model: 'model-two' }).catch((error) => error)
  expect(outcome.status).not.toBe('saved')
  expect(await read(here)).toBeUndefined()
})
