import { describe, expect, it } from 'vitest'
import { HubClientError, type HubCloudConnectorConfigPatchInput, type HubCloudConnectorView } from './hubClient'
import { saveConnectorConfig, withoutConflicts, type ConnectorChanges, type ConnectorSecret } from './connectorConfigSave'

/** Follows `update_config` in `rust/botark-hub/src/connectors.rs`. Every value here is synthetic. */
function createHub(config: HubCloudConnectorView['config'] = { model: 'm1', systemInstruction: 'Old', baseUrl: 'https://one.invalid' }) {
  let connector: HubCloudConnectorView | undefined = {
    id: 'c', connectorId: 'c', providerId: 'gemini', accountId: 'a', botId: 'b', alias: 'Bot', keyFingerprint: 'fp1',
    configVersion: 1, configReadVersion: 1, config
  } as HubCloudConnectorView
  const sent: HubCloudConnectorConfigPatchInput[] = []
  const apply = ({ alias, config: next, secret }: HubCloudConnectorConfigPatchInput) => {
    const version = connector!.configVersion! + 1
    connector = {
      ...connector!, configVersion: version, configReadVersion: version,
      ...(alias !== undefined ? { alias } : {}),
      ...(secret ? { keyFingerprint: `fp-${secret.apiKey ?? secret.token}` } : {}),
      config: { ...connector!.config, ...(next as HubCloudConnectorView['config']) }
    }
  }
  const hub = {
    sent,
    /** Runs before the Hub handles each request, like a write from another device. */
    before: undefined as (() => void) | undefined,
    elsewhere: apply,
    remove() { connector = undefined },
    get current() { return connector! },
    save: (opened: HubCloudConnectorView, changes: ConnectorChanges, secret?: ConnectorSecret, models?: never) =>
      saveConnectorConfig({
        opened, changes, secret, models,
        send: async (patch) => {
          sent.push(patch)
          hub.before?.()
          if (!connector) throw new HubClientError(404, 'NOT_FOUND', 'gone')
          if (patch.expectedConfigVersion !== undefined && patch.expectedConfigVersion !== connector.configVersion) {
            throw new HubClientError(409, 'VERSION_CONFLICT', 'stale')
          }
          apply(patch)
          return connector
        },
        read: async () => (connector ? [connector] : [])
      })
  }
  return hub
}

describe('saving a cloud Bot configuration', () => {
  it('sends only what changed, with the version the edit started from', async () => {
    const hub = createHub()
    expect(await hub.save(hub.current, { model: 'm2' })).toMatchObject({ status: 'saved', merged: false })
    expect(hub.sent).toEqual([{ config: { model: 'm2' }, expectedConfigVersion: 1 }])
  })

  it('keeps a change to another field and repeats the save once, without the model list', async () => {
    const hub = createHub()
    const opened = hub.current
    hub.elsewhere({ config: { systemInstruction: 'Theirs' } })
    const models = [{ id: 'm2', label: 'M2' }] as never
    expect(await hub.save(opened, { model: 'm2' }, undefined, models)).toMatchObject({ status: 'saved', merged: true })
    expect(hub.current.config).toMatchObject({ model: 'm2', systemInstruction: 'Theirs' })
    expect(hub.sent).toEqual([
      { config: { model: 'm2', models }, expectedConfigVersion: 1 },
      { config: { model: 'm2' }, expectedConfigVersion: 2 }
    ])
  })

  it('asks when both sides changed the same field, and writes nothing', async () => {
    const hub = createHub()
    const opened = hub.current
    hub.elsewhere({ config: { systemInstruction: 'Theirs' } })
    const result = await hub.save(opened, { systemInstruction: 'Mine', model: 'm2' })
    expect(result).toMatchObject({ status: 'conflict', conflict: { fields: ['systemInstruction'] } })
    expect(hub.current.config).toMatchObject({ systemInstruction: 'Theirs', model: 'm1' })
    expect(hub.sent).toHaveLength(1)
  })

  it('is done when the other device chose the same value', async () => {
    const hub = createHub()
    const opened = hub.current
    hub.elsewhere({ config: { systemInstruction: 'Same' } })
    expect(await hub.save(opened, { systemInstruction: 'Same ' })).toMatchObject({ status: 'saved', merged: true })
    expect(hub.sent).toHaveLength(1)
  })

  it('stops after a second conflict, even if the fields differ', async () => {
    const hub = createHub()
    const opened = hub.current
    let n = 0
    hub.before = () => hub.elsewhere({ config: { systemInstruction: `Theirs ${++n}` } })
    expect(await hub.save(opened, { model: 'm2' })).toMatchObject({ status: 'conflict', conflict: { fields: ['model'] } })
    expect(hub.sent).toHaveLength(2)
    expect(hub.current.config?.model).toBe('m1')
  })

  it('never replaces a key that was also replaced elsewhere without asking', async () => {
    const hub = createHub()
    const opened = hub.current
    hub.elsewhere({ secret: { apiKey: 'theirs' } })
    const result = await hub.save(opened, {}, { apiKey: 'mine-secret' })
    expect(result).toMatchObject({ status: 'conflict', conflict: { fields: [], key: 'rotated' } })
    expect(hub.current.keyFingerprint).toBe('fp-theirs')
    expect(JSON.stringify(result)).not.toContain('mine-secret')
  })

  it('never sends a new key to an address that was changed elsewhere without asking', async () => {
    const hub = createHub()
    const opened = hub.current
    hub.elsewhere({ config: { baseUrl: 'https://two.invalid' } })
    expect(await hub.save(opened, {}, { apiKey: 'mine' })).toMatchObject({ status: 'conflict', conflict: { key: 'endpoint' } })
    expect(hub.sent).toHaveLength(1)
    expect(hub.current.keyFingerprint).toBe('fp1')
  })

  it('a key replaced elsewhere does not disturb an edit without a key', async () => {
    const hub = createHub()
    const opened = hub.current
    hub.elsewhere({ secret: { apiKey: 'theirs' } })
    expect(await hub.save(opened, { model: 'm2' })).toMatchObject({ status: 'saved', merged: true })
    expect(hub.current.keyFingerprint).toBe('fp-theirs')
  })

  it('uses the version of the last full read, not one raised by a live event', async () => {
    const hub = createHub()
    const opened = hub.current
    hub.elsewhere({ config: { systemInstruction: 'Theirs' } })
    // The event brought version 2 but not the new instruction.
    const result = await hub.save({ ...opened, configVersion: 2 }, { systemInstruction: 'Mine' })
    expect(result).toMatchObject({ status: 'conflict', conflict: { fields: ['systemInstruction'] } })
    expect(hub.current.config?.systemInstruction).toBe('Theirs')
  })

  it('reports a Bot deleted meanwhile, and passes other errors on', async () => {
    const hub = createHub()
    const opened = hub.current
    hub.elsewhere({ config: { model: 'x' } })
    const read = async () => []
    const send = async () => { throw new HubClientError(409, 'VERSION_CONFLICT', 'stale') }
    expect(await saveConnectorConfig({ opened, changes: { model: 'm2' }, send, read })).toEqual({ status: 'missing' })
    hub.remove()
    await expect(hub.save(opened, { model: 'm2' })).rejects.toMatchObject({ status: 404 })
  })

  it('taking the cloud side keeps my other changes, but a key goes with its address', () => {
    const current = createHub().current
    const changes = { model: 'm2', baseUrl: 'https://mine.invalid', systemInstruction: 'Mine' }
    expect(withoutConflicts({ current, fields: ['systemInstruction'] }, changes, { apiKey: 'k' })).toEqual({
      changes: { model: 'm2', baseUrl: 'https://mine.invalid' }, secret: { apiKey: 'k' }
    })
    expect(withoutConflicts({ current, fields: ['baseUrl'] }, changes, { apiKey: 'k' })).toEqual({
      changes: { model: 'm2', systemInstruction: 'Mine' }, secret: undefined
    })
    expect(withoutConflicts({ current, fields: [], key: 'rotated' }, changes, { apiKey: 'k' })).toEqual({
      changes: { model: 'm2', systemInstruction: 'Mine' }, secret: undefined
    })
  })
})
