import { describe, expect, it } from 'vitest'
import { HUB_PLATFORM_IDS } from './types'
import {
  connectorState, evaluateCommand, isPublicFrame, tiers,
  type Command, type Policy, type Registration
} from './cloudConnectorContract'

const identity = { hubId: 'hub', providerId: 'gemini', accountId: 'a', botId: 'news' } as const
const registration: Registration = { ...identity, connectorId: 'c', locality: 'hub_cloud_connector' }
const execute: Command = {
  ...identity, connectorId: 'c', action: 'execute', requestId: 'r', conversationId: 'room', messageId: 'm'
}
const policy: Policy = {
  caller: { ...identity, mode: 'isolated', workspaceId: 'w' },
  target: { mode: 'isolated', workspaceId: 'w' },
  grant: execute, revoked: false, approved: true, binding: 'server_key',
  issuedAtMs: 1, nowMs: 2, expiresAtMs: 900001,
  cloudOnline: true, desktopOnline: false, gatewayOnline: true
}

describe('execution placement', () => {
  it('covers exactly the Hub catalog', () => {
    expect(Object.keys(tiers).sort()).toEqual([...HUB_PLATFORM_IDS].sort())
  })
  it.each(HUB_PLATFORM_IDS)('%s never silently changes locality', providerId => {
    const cloud = { ...registration, providerId }
    const gateway = { ...cloud, locality: 'hub_private_gateway' } as const
    const local = { ...cloud, locality: 'desktop_local_node' } as const
    const binding = providerId === 'grok' || providerId === 'dot' ? 'official_oauth' : 'server_key'
    const allowed = ['gemini', 'qwen', 'doubao', 'grok', 'cue', 'dot'].includes(providerId)
    expect(connectorState(cloud, { ...policy, binding })).toBe(allowed ? 'ready' : 'unsupported')
    expect(connectorState(cloud, { ...policy, binding, approved: false })).toBe('unsupported')
    expect(connectorState(cloud, { ...policy, binding: 'local' })).toBe('unsupported')
    expect(connectorState(gateway, { ...policy, binding: 'private_token' }))
      .toBe(['hermes', 'ds-bot'].includes(providerId) ? 'ready' : 'unsupported')
    expect(connectorState(local, { ...policy, binding: 'local' })).toBe('desktop_offline')
    expect(connectorState(local, { ...policy, binding: 'local', desktopOnline: true })).toBe('ready')
  })
  it('uses the selected endpoint health', () => {
    expect(evaluateCommand(execute, registration, policy)).toBe('ready')
    expect(evaluateCommand(execute, { ...registration, locality: 'desktop_local_node' },
      { ...policy, binding: 'local' })).toBe('desktop_offline')
    expect(connectorState(registration, { ...policy, cloudOnline: false })).toBe('cloud_offline')
    expect(connectorState({ ...registration, providerId: 'hermes', locality: 'hub_private_gateway' },
      { ...policy, binding: 'private_token', gatewayOnline: false })).toBe('gateway_offline')
    expect(connectorState({ ...registration, providerId: 'dot' }, policy)).toBe('unsupported')
  })
})

describe('authorization before status disclosure', () => {
  it.each([{ grant: null }, { revoked: true }, { nowMs: 900001 }, { nowMs: 0 },
    { expiresAtMs: 900002 }, { nowMs: NaN }])('denies invalid session/grant %j', patch => {
    expect(evaluateCommand(execute, registration, { ...policy, ...patch })).toBe('denied')
  })
  it.each(['connectorId', 'hubId', 'accountId', 'providerId', 'botId', 'messageId',
    'conversationId', 'requestId', 'action', 'apiKey', 'approved'])('rejects altered %s', key => {
    expect(evaluateCommand({ ...execute, [key]: 'other' }, registration, policy)).toBe('denied')
  })
  it('requires a separate cancellation grant bound to the run', () => {
    const cancel: Command = {
      ...identity, connectorId: 'c', action: 'cancel', requestId: 'r', conversationId: 'room'
    }
    expect(evaluateCommand(cancel, registration, policy)).toBe('denied')
    const authorized = { ...policy, grant: cancel }
    expect(evaluateCommand(cancel, registration, authorized)).toBe('ready')
    expect(evaluateCommand({ ...cancel, requestId: 'other' }, registration, authorized)).toBe('denied')
  })
  it('allows shared collaboration only while both memberships are effective', () => {
    const caller = { ...policy.caller, accountId: 'b', mode: 'shared' } as const
    const shared = { ...policy, caller, target: { mode: 'shared', workspaceId: 'w' } } as const
    expect(evaluateCommand(execute, registration, shared)).toBe('ready')
    expect(evaluateCommand(execute, { ...registration, accountId: 'b' }, shared)).toBe('denied')
    expect(evaluateCommand(execute, registration, { ...policy, caller })).toBe('denied')
    for (const patch of [{ mode: 'isolated' }, { workspaceId: 'other' }, { hubId: 'other' }] as const) {
      expect(evaluateCommand(execute, registration, { ...shared, caller: { ...caller, ...patch } })).toBe('denied')
    }
  })
})

describe('public JSON', () => {
  const secret = 'synthetic_secret'
  const status = { ...registration, state: 'ready' }
  const delta = { requestId: 'r', sequence: 1, kind: 'delta', chunkId: 'chunk' }
  it.each([status, delta, { requestId: 'r', sequence: 2, kind: 'failed' }])('closes frame schema %j', frame => {
    expect(isPublicFrame(JSON.parse(JSON.stringify(frame)), [secret])).toBe(true)
    for (const extra of [{ accessToken: secret }, { error: { headers: { authorization: secret } } },
      { cookie: secret }, { text: secret }, { apiKey: secret }]) {
      expect(isPublicFrame({ ...frame, ...extra }, [secret])).toBe(false)
    }
  })
  it.each([{ ...status, providerId: 'orca' }, { ...status, state: 'desktop_offline' },
    { ...status, botId: secret }, { ...delta, chunkId: 'prefix_' + secret },
    { ...delta, sequence: 0 }, { ...delta, kind: 'completed' }, { ...status, state: secret },
    { ...delta, chunkId: { key: secret } }])('rejects unsafe slots %j', frame => {
    expect(isPublicFrame(frame, [secret])).toBe(false)
  })
})
