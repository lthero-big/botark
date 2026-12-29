/**
 * Saves a cloud Bot's configuration without overwriting what another device changed meanwhile.
 *
 * Only the fields the user changed are sent, with the version the edit started from. When the Hub
 * reports a newer version, changes to other fields are kept and the save is repeated once. A field
 * that both sides changed is returned as a conflict for the user to decide.
 */
import {
  HubClientError,
  type HubCloudConnectorConfigPatchInput,
  type HubCloudConnectorView
} from './hubClient'

const ENDPOINT_FIELDS = ['baseUrl', 'gatewayUrl', 'region'] as const
export type ConnectorField =
  | 'name' | (typeof ENDPOINT_FIELDS)[number] | 'model' | 'systemInstruction' | 'temperature'
  | 'enableSearchGrounding' | 'showThinking' | 'thinkingLevel'
export type ConnectorValue = string | number | boolean | null
export type ConnectorChanges = Partial<Record<ConnectorField, ConnectorValue>>
export type ConnectorSecret = NonNullable<HubCloudConnectorConfigPatchInput['secret']>

export interface ConnectorConflict {
  /** The latest copy on the Hub. */
  readonly current: HubCloudConnectorView
  readonly fields: readonly ConnectorField[]
  /**
   * Only when the user enters a new key: it was also replaced elsewhere, or the address it would be
   * sent to was changed elsewhere.
   */
  readonly key?: 'rotated' | 'endpoint'
}

export type SaveConnectorResult =
  | { readonly status: 'saved'; readonly connector: HubCloudConnectorView; readonly merged: boolean }
  | { readonly status: 'conflict'; readonly conflict: ConnectorConflict }
  | { readonly status: 'missing' }

export function connectorValue(connector: HubCloudConnectorView, field: ConnectorField): ConnectorValue {
  const config = connector.config ?? {}
  switch (field) {
    case 'name': return connector.alias?.trim() ?? ''
    case 'temperature': return config.temperature ?? null
    case 'thinkingLevel': return config.thinkingLevel ?? null
    case 'enableSearchGrounding':
    case 'showThinking': return config[field] === true
    default: return config[field]?.trim() ?? ''
  }
}

const same = (a: ConnectorValue | undefined, b: ConnectorValue | undefined) =>
  (typeof a === 'string' ? a.trim() : a) === (typeof b === 'string' ? b.trim() : b)

const isConflictError = (error: unknown) => error instanceof HubClientError && error.status === 409
const keysOf = (changes: ConnectorChanges) => Object.keys(changes) as ConnectorField[]
const isEndpoint = (field: ConnectorField) => (ENDPOINT_FIELDS as readonly string[]).includes(field)

/** `configVersion` may already come from a live event that left out some fields, so use the last full read. */
const versionRead = (connector: HubCloudConnectorView) => connector.configReadVersion ?? connector.configVersion

function toPatch(changes: ConnectorChanges, secret: ConnectorSecret | undefined, version: number | undefined) {
  const { name, ...config } = changes
  return {
    ...(name !== undefined ? { displayName: name, alias: name } : {}),
    ...(secret ? { secret } : {}),
    ...(Object.keys(config).length > 0 ? { config } : {}),
    ...(version !== undefined ? { expectedConfigVersion: version } : {})
  } as HubCloudConnectorConfigPatchInput
}

function findConflict(
  opened: HubCloudConnectorView, current: HubCloudConnectorView, changes: ConnectorChanges, secret?: ConnectorSecret
): ConnectorConflict | null {
  const movedElsewhere = (field: ConnectorField) =>
    !same(connectorValue(current, field), connectorValue(opened, field)) &&
    !same(connectorValue(current, field), changes[field])
  const fields = keysOf(changes).filter(movedElsewhere)
  const key = !secret ? undefined
    : current.keyFingerprint !== opened.keyFingerprint ? 'rotated' as const
    : ENDPOINT_FIELDS.some(movedElsewhere) ? 'endpoint' as const
    : undefined
  return fields.length > 0 || key ? { current, fields, ...(key ? { key } : {}) } : null
}

export async function saveConnectorConfig(input: {
  /** What the user saw when the edit started. */
  readonly opened: HubCloudConnectorView
  readonly changes: ConnectorChanges
  readonly secret?: ConnectorSecret
  /** Derived data such as the model list. Never a conflict, and not repeated after one. */
  readonly models?: NonNullable<HubCloudConnectorConfigPatchInput['config']>['models']
  readonly send: (patch: HubCloudConnectorConfigPatchInput) => Promise<HubCloudConnectorView>
  readonly read: () => Promise<readonly HubCloudConnectorView[]>
}): Promise<SaveConnectorResult> {
  const { opened, changes, secret, models, send, read } = input
  const latest = async () =>
    (await read()).find((c) => c.connectorId === opened.connectorId && !c.revoked)

  const first = toPatch(changes, secret, versionRead(opened))
  try {
    const connector = await send(models ? { ...first, config: { ...first.config, models } } : first)
    return { status: 'saved', connector, merged: false }
  } catch (error) {
    if (!isConflictError(error)) throw error
  }

  const current = await latest()
  if (!current) return { status: 'missing' }
  const conflict = findConflict(opened, current, changes, secret)
  if (conflict) return { status: 'conflict', conflict }
  const remaining = Object.fromEntries(
    Object.entries(changes).filter(([field, value]) => !same(connectorValue(current, field as ConnectorField), value))
  ) as ConnectorChanges
  if (keysOf(remaining).length === 0 && !secret) return { status: 'saved', connector: current, merged: true }
  try {
    return { status: 'saved', connector: await send(toPatch(remaining, secret, versionRead(current))), merged: true }
  } catch (error) {
    if (!isConflictError(error)) throw error
    const newest = await latest()
    if (!newest) return { status: 'missing' }
    // Changed twice while saving. Stop here and let the user decide, even if the fields differ.
    return {
      status: 'conflict',
      conflict: findConflict(opened, newest, changes, secret) ?? { current: newest, fields: keysOf(remaining) }
    }
  }
}

/** What is left to save after the user takes the Hub's side. A new key stays with the address it was entered for. */
export function withoutConflicts(conflict: ConnectorConflict, changes: ConnectorChanges, secret?: ConnectorSecret) {
  const dropKey = Boolean(conflict.key) || (Boolean(secret) && conflict.fields.some(isEndpoint))
  const kept = Object.fromEntries(
    Object.entries(changes).filter(([name]) => {
      const field = name as ConnectorField
      return !conflict.fields.includes(field) && !(dropKey && isEndpoint(field))
    })
  ) as ConnectorChanges
  return { changes: kept, secret: dropKey ? undefined : secret }
}
