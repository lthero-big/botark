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
    expect(result).toMatchObject({ status: 'conflict', conflict: { fields: [], keyRotated: true } })
    expect(result.status === 'conflict' ? result.conflict.keyEndpointFields : undefined).toBeUndefined()
    expect(hub.current.keyFingerprint).toBe('fp-theirs')
    expect(JSON.stringify(result)).not.toContain('mine-secret')
  })

  it('never sends a new key to an address that was changed elsewhere without asking', async () => {
    const hub = createHub()
    const opened = hub.current
    hub.elsewhere({ config: { baseUrl: 'https://two.invalid' } })
    const result = await hub.save(opened, {}, { apiKey: 'mine' })
    expect(result).toMatchObject({ status: 'conflict', conflict: { keyEndpointFields: ['baseUrl'] } })
    expect(result.status === 'conflict' ? result.conflict.keyRotated : undefined).toBeUndefined()
    expect(hub.sent).toHaveLength(1)
    expect(hub.current.keyFingerprint).toBe('fp1')
  })

  it('reports both key rotation and endpoint change when another device changed both (W1 key only)', async () => {
    const hub = createHub()
    const opened = hub.current
    hub.elsewhere({ config: { baseUrl: 'https://two.invalid' }, secret: { apiKey: 'theirs' } })
    const result = await hub.save(opened, {}, { apiKey: 'mine-secret' })
    expect(result).toMatchObject({
      status: 'conflict',
      conflict: { fields: [], keyRotated: true, keyEndpointFields: ['baseUrl'] }
    })
    expect(hub.sent).toHaveLength(1)
    expect(hub.current.keyFingerprint).toBe('fp-theirs')
    expect(hub.current.config?.baseUrl).toBe('https://two.invalid')
    expect(JSON.stringify(result)).not.toContain('mine-secret')
  })

  it('reports both endpoint conflict and key rotation when both devices changed address and key', async () => {
    const hub = createHub()
    const opened = hub.current
    hub.elsewhere({ config: { baseUrl: 'https://two.invalid' }, secret: { apiKey: 'theirs' } })
    const result = await hub.save(opened, { baseUrl: 'https://mine.invalid' }, { apiKey: 'mine-secret' })
    expect(result).toMatchObject({
      status: 'conflict',
      conflict: { fields: ['baseUrl'], keyRotated: true, keyEndpointFields: ['baseUrl'] }
    })
    expect(hub.sent).toHaveLength(1)
    expect(hub.current.keyFingerprint).toBe('fp-theirs')
    expect(hub.current.config?.baseUrl).toBe('https://two.invalid')
  })

  it('tracks gatewayUrl and region endpoint changes independently when saving a new key', async () => {
    const gatewayHub = createHub({ gatewayUrl: 'https://gw1.invalid' })
    const gwOpened = gatewayHub.current
    gatewayHub.elsewhere({ config: { gatewayUrl: 'https://gw2.invalid' }, secret: { token: 'theirs-tok' } })
    expect(await gatewayHub.save(gwOpened, {}, { token: 'mine-tok' })).toMatchObject({
      status: 'conflict',
      conflict: { keyRotated: true, keyEndpointFields: ['gatewayUrl'] }
    })

    const regionHub = createHub({ region: 'cn' })
    const regionOpened = regionHub.current
    regionHub.elsewhere({ config: { region: 'intl' } })
    expect(await regionHub.save(regionOpened, {}, { apiKey: 'mine-key' })).toMatchObject({
      status: 'conflict',
      conflict: { keyEndpointFields: ['region'] }
    })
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

  it('reports a Bot deleted meanwhile (409 or 403 REVOKED), and passes auth/other errors on', async () => {
    const hub = createHub()
    const opened = hub.current
    hub.elsewhere({ config: { model: 'x' } })
    const read = async () => []
    const send409 = async () => { throw new HubClientError(409, 'VERSION_CONFLICT', 'stale') }
    expect(await saveConnectorConfig({ opened, changes: { model: 'm2' }, send: send409, read })).toEqual({ status: 'missing' })

    const send403Revoked = async () => { throw new HubClientError(403, 'REVOKED', 'Connector has been revoked') }
    expect(await saveConnectorConfig({ opened, changes: { model: 'm2' }, send: send403Revoked, read })).toEqual({ status: 'missing' })

    // Account/device revocation and cross-account 403 must never be downgraded to missing.
    const send401 = async () => { throw new HubClientError(401, 'DEVICE_REVOKED', 'device revoked') }
    await expect(saveConnectorConfig({ opened, changes: { model: 'm2' }, send: send401, read }))
      .rejects.toMatchObject({ status: 401, code: 'DEVICE_REVOKED' })
    const send403Forbidden = async () => { throw new HubClientError(403, 'FORBIDDEN', 'Connector access denied') }
    await expect(saveConnectorConfig({ opened, changes: { model: 'm2' }, send: send403Forbidden, read }))
      .rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' })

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
    expect(withoutConflicts({ current, fields: [], keyRotated: true }, changes, { apiKey: 'k' })).toEqual({
      changes: { model: 'm2', systemInstruction: 'Mine' }, secret: undefined
    })
    expect(withoutConflicts({ current, fields: [], keyEndpointFields: ['baseUrl'] }, changes, { apiKey: 'k' })).toEqual({
      changes: { model: 'm2', systemInstruction: 'Mine' }, secret: undefined
    })
  })
})
