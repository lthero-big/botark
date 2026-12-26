// JSON reference contract for the Rust Hub. Never serialize policy or vault state to clients.
export const tiers = {
  gemini: 'T1', qwen: 'T1', doubao: 'T1',
  grok: 'T2', cue: 'T2', dot: 'T2',
  hermes: 'T3', 'ds-bot': 'T3',
  antigravity: 'T4', 'meta-muse': 'T4', 'gemini-web': 'T4', hark: 'T4', orca: 'T4', today: 'T4'
} as const

type Provider = keyof typeof tiers
type Locality = 'hub_cloud_connector' | 'hub_private_gateway' | 'desktop_local_node'
type Identity = { hubId: string; providerId: Provider; accountId: string; botId: string }
export type Registration = Identity & { connectorId: string; locality: Locality }
export type Command = Identity & {
  connectorId: string
  requestId: string
  conversationId: string
} & ({ action: 'execute'; messageId: string } | { action: 'cancel' })

type Membership = { mode: 'isolated' | 'shared'; workspaceId: string }
export interface Policy {
  // Trusted resolver binds this grant to authenticated user/device, authorized message
  // or existing run, conversation and action. Never take this object from the caller.
  grant: Command | null
  caller: Identity & Membership
  target: Membership
  issuedAtMs: number
  expiresAtMs: number
  nowMs: number
  revoked: boolean
  binding: 'local' | 'server_key' | 'official_oauth' | 'private_token'
  approved: boolean
  desktopOnline: boolean
  gatewayOnline: boolean
  cloudOnline: boolean
}

const states = ['ready', 'unsupported', 'desktop_offline', 'gateway_offline', 'cloud_offline'] as const
type State = typeof states[number]
export type Status = Registration & { state: State }
export type RunEvent = {
  requestId: string
  sequence: number
} & ({ kind: 'delta'; chunkId: string } | { kind: 'completed' | 'cancelled' | 'failed' })

const identityKeys = ['hubId', 'providerId', 'accountId', 'botId'] as const
const registrationKeys = [...identityKeys, 'connectorId', 'locality']
const commandKeys = [...identityKeys, 'connectorId', 'requestId', 'conversationId', 'action'] as const

function id(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

// Closed schemas for parsed JSON, including rejection of nested provider payloads.
function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function validRegistration(value: unknown): value is Registration {
  return exact(value, registrationKeys) && Object.values(value).every(id) &&
    Object.hasOwn(tiers, String(value.providerId)) &&
    ['hub_cloud_connector', 'hub_private_gateway', 'desktop_local_node'].includes(String(value.locality))
}

function validCommand(value: unknown): value is Command {
  if (!value || typeof value !== 'object' || !('action' in value)) return false
  if (value.action !== 'execute' && value.action !== 'cancel') return false
  const keys = value.action === 'execute' ? [...commandKeys, 'messageId'] : commandKeys
  return exact(value, keys) && Object.values(value).every(id)
}

function supportsLocality({ providerId, locality }: Registration): boolean {
  const tier = tiers[providerId]
  if (locality === 'desktop_local_node') return true
  if (locality === 'hub_private_gateway') return tier === 'T3'
  return tier === 'T1' || tier === 'T2'
}

export function connectorState(registration: Registration, policy: Policy): State {
  if (!validRegistration(registration) || !supportsLocality(registration) || policy.approved !== true) return 'unsupported'
  const { locality, providerId } = registration
  const tier = tiers[providerId]
  if (locality === 'desktop_local_node') {
    if (policy.binding !== 'local') return 'unsupported'
    return policy.desktopOnline === true ? 'ready' : 'desktop_offline'
  }
  if (locality === 'hub_private_gateway') {
    if (policy.binding !== 'private_token') return 'unsupported'
    return policy.gatewayOnline === true ? 'ready' : 'gateway_offline'
  }
  const required = tier === 'T1' || providerId === 'cue' ? 'server_key' : 'official_oauth'
  if (policy.binding !== required) return 'unsupported'
  return policy.cloudOnline === true ? 'ready' : 'cloud_offline'
}

export function evaluateCommand(input: unknown, registered: Registration, policy: Policy): State | 'denied' {
  const { grant, caller, target, issuedAtMs, expiresAtMs, nowMs } = policy
  if (!validCommand(input) || !validCommand(grant) || !validRegistration(registered) ||
      policy.revoked !== false || ![issuedAtMs, expiresAtMs, nowMs].every(Number.isSafeInteger) ||
      issuedAtMs > nowMs || nowMs >= expiresAtMs || expiresAtMs - issuedAtMs > 900_000 ||
      commandKeys.some(key => input[key] !== grant[key]) ||
      (input.action === 'execute' && (grant.action !== 'execute' || input.messageId !== grant.messageId)) ||
      registered.connectorId !== input.connectorId ||
      identityKeys.some(key => registered[key] !== input[key]) ||
      caller.hubId !== input.hubId) return 'denied'

  const sameAccount = caller.providerId === input.providerId && caller.accountId === input.accountId
  if (!sameAccount && !(caller.mode === 'shared' && target.mode === 'shared' &&
      id(caller.workspaceId) && caller.workspaceId === target.workspaceId)) return 'denied'
  return connectorState(registered, policy)
}

// Only Hub-generated references cross this boundary. Check even ID slots against
// sensitive values in the sending context. Never include these values in errors.
export function isPublicFrame(value: unknown, sensitive: readonly string[]): value is Status | RunEvent {
  if (exact(value, [...registrationKeys, 'state'])) {
    const { state, ...registration } = value
    if (!validRegistration(registration) || !states.some(s => s === state)) return false
    if (state !== 'unsupported' && !supportsLocality(registration)) return false
    if (state === 'desktop_offline' && registration.locality !== 'desktop_local_node') return false
    if (state === 'gateway_offline' && registration.locality !== 'hub_private_gateway') return false
    if (state === 'cloud_offline' && registration.locality !== 'hub_cloud_connector') return false
  } else {
    if (!exact(value, ['requestId', 'sequence', 'kind', 'chunkId']) &&
        !exact(value, ['requestId', 'sequence', 'kind'])) return false
    if (!id(value.requestId) || typeof value.sequence !== 'number' ||
        !Number.isSafeInteger(value.sequence) || value.sequence < 1) return false
    if (value.kind === 'delta') {
      if (!id(value.chunkId)) return false
    } else if (Object.hasOwn(value, 'chunkId') ||
        !['completed', 'cancelled', 'failed'].some(kind => kind === value.kind)) return false
  }
  return !Object.values(value).some(field =>
    sensitive.some(secret => String(field).includes(secret)))
}
