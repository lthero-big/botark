import test from 'node:test'
import assert from 'node:assert/strict'
import { createFixture } from './fixture.mjs'

const pair = { op: 'pair', ticket: 'ONCE' }
const sync = { op: 'sync', tenant: 't1', account: 'a1', actor: 'alice', device: 'phone', room: 'r1' }
const tool = { op: 'tool', agent: 'reader', tool: 'count' }

async function connect() {
  const env = await createFixture()
  const { status, token } = await env.request('phone', pair)
  assert.equal(status, 201)
  assert.ok(token)
  const send = (changes = {}, peer = 'phone') => env.request(peer, { ...sync, token, ...changes })
  return { env, send, token }
}

test('pairing binds peer, consumes ticket once and preserves original session', async () => {
  const env = await createFixture()
  assert.deepEqual(await env.request('tablet', pair), { status: 401 })
  const results = await Promise.all([env.request('phone', pair), env.request('phone', pair)])
  assert.deepEqual(results.map(r => r.status).sort(), [201, 401])
  assert.deepEqual(results.find(r => r.status === 401), { status: 401 })
  const { token } = results.find(r => r.status === 201)
  assert.equal((await env.request('phone', { ...sync, token })).status, 200)
})

test('expired pairing ticket', async () => {
  const env = await createFixture()
  await env.advance(5)
  assert.deepEqual(await env.request('phone', pair), { status: 401 })
})

for (const [field, value] of Object.entries({
  tenant: 't2', account: 'a2', actor: 'bob', device: 'tablet', room: 'r2',
  token: 'invalid', missing: undefined, peer: 'tablet'
})) {
  test('deny wrong ' + field + ' across all operations', async () => {
    const { env, send } = await connect()
    const change = field === 'peer' ? {} : { [field === 'missing' ? 'token' : field]: value }
    const status = ['peer', 'missing', 'token'].includes(field) ? 401 : 403
    for (const op of [{}, tool, { op: 'file', id: 'public' }]) {
      assert.deepEqual(await send({ ...op, ...change }, field === 'peer' ? value : 'phone'), { status })
    }
    assert.deepEqual(env.calls, [])
  })
}

for (const [name, status] of [['advance', 401], ['revoke', 401], ['leave', 403]]) {
  test('recheck on resume after ' + name, async () => {
    const { env, send } = await connect()
    assert.equal((await send()).status, 200)
    await env[name](10)
    for (const op of [{ cursor: 1 }, { op: 'file', id: 'public' }, tool]) {
      assert.deepEqual(await send(op), { status })
    }
    assert.deepEqual(env.calls, [])
  })
}

test('sync projects allowed fields only and resumes after visible event', async () => {
  const { send, env } = await connect()
  const last = { seq: 4, text: 'last' }
  assert.deepEqual(await send(), { status: 200, events: [{ seq: 1, text: 'first' }, last] })
  await env.advance(9)
  assert.deepEqual(await send({ cursor: 1 }), { status: 200, events: [last] })
  assert.deepEqual(await send({ cursor: 4 }), { status: 200, events: [] })
  for (const cursor of [-1, 5, '1']) assert.deepEqual(await send({ cursor }), { status: 400 })
})

test('attachment inherits parent audience and room', async () => {
  const { send } = await connect()
  for (const id of ['other', 'private', 'unknown']) {
    assert.deepEqual(await send({ op: 'file', id }), { status: 403 })
  }
  assert.deepEqual(await send({ op: 'file', id: 'public' }), { status: 200, data: 'sample' })
})

test('agent and tool both required before dispatch', async () => {
  const { send, env } = await connect()
  for (const change of [{ agent: 'other' }, { tool: 'write' }]) {
    assert.deepEqual(await send({ ...tool, ...change }), { status: 403 })
  }
  assert.deepEqual(env.calls, [])
  assert.deepEqual(await send(tool), { status: 200, count: 2 })
  assert.deepEqual(env.calls, [{ agent: 'reader', tool: 'count' }])
})

test('audit allowlist covers success, denial and untrusted action names', async () => {
  const { env, send } = await connect()
  await send({ cookie: 'COOKIE', body: 'PRIVATE' })
  await send({ op: 'KEY\nPRIVATE', actor: 'forged' })
  assert.deepEqual(env.audit, [
    { at: 0, action: 'pair', status: 201, subject: 'anonymous' },
    { at: 0, action: 'sync', status: 200, subject: 'alice' },
    { at: 0, action: 'unknown', status: 403, subject: 'alice' }
  ])
})
