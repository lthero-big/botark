import type { ManageDataType, ManageReadState } from '@shared/manageSync'
import {
  buildReplayHeaders,
  requestAuthedJson,
  WEB_HUB_CLIENT_VERSION,
  type HubAuthParams
} from './hubClient'

/** What another device can ask the Hub about shared copies. Content is returned, never kept here. */

export interface ManageScopeRef {
  readonly nodeId: string
  readonly platformAccount: string
  readonly bot: string
  readonly dataType: ManageDataType
}

export interface ManageNodeView {
  readonly nodeId: string
  readonly platform: string
  readonly online: boolean
  /** False if the login of that computer was not recorded as a Mac. */
  readonly macLogin: boolean
  /** Null until the Mac has reported since the Hub started. */
  readonly supported: boolean | null
}

export interface ManageStatusView {
  readonly open: boolean
  readonly code: string | null
  readonly nodes: readonly ManageNodeView[]
}

export interface ManageCopyRow {
  readonly scope: ManageScopeRef
  readonly copy: {
    readonly snapshotSeq: number
    readonly sha256: string
    readonly publishedAtMs: number
    readonly checkedAtMs: number
  } | null
  readonly refresh: {
    readonly pending: boolean
    readonly failure: Exclude<ManageReadState, 'ok'> | null
    readonly failedAtMs: number | null
  }
}

export type ManageRefreshState = 'requested' | 'pending' | 'recent' | 'offline'

function call<T>(auth: HubAuthParams, path: string, body?: Record<string, unknown>): Promise<T> {
  return requestAuthedJson<T>(auth, `${auth.endpointUrl}/api/hub/v1/manage/${path}`, {
    method: body ? 'POST' : 'GET',
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${auth.accessToken}`,
      'X-Client-Version': WEB_HUB_CLIENT_VERSION,
      ...(body ? { 'Content-Type': 'application/json', ...buildReplayHeaders(auth.clockOffsetMs) } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  })
}

export const fetchManageStatus = (auth: HubAuthParams): Promise<ManageStatusView> => call(auth, 'status')

export const fetchManageCopies = async (auth: HubAuthParams): Promise<readonly ManageCopyRow[]> =>
  (await call<{ copies: readonly ManageCopyRow[] }>(auth, 'copies')).copies

/** Which bots are shared at all, also with other devices. No content. */
export const fetchSharedScopes = async (auth: HubAuthParams): Promise<readonly ManageScopeRef[]> =>
  (await call<{ scopes: readonly { scope: ManageScopeRef }[] }>(auth, 'grants')).scopes.map((row) => row.scope)

export async function readManageCopy(auth: HubAuthParams, scope: ManageScopeRef): Promise<string> {
  const { contentBase64 } = await call<{ contentBase64: string }>(auth, 'copies/read', { scope })
  return new TextDecoder().decode(Uint8Array.from(atob(contentBase64), (c) => c.charCodeAt(0)))
}

export const askManageRefresh = async (auth: HubAuthParams, scope: ManageScopeRef): Promise<ManageRefreshState> =>
  (await call<{ state: ManageRefreshState }>(auth, 'refresh', { scope })).state

/** Deletes the copies of a bot for every device. Only its Mac can switch it on again. */
export const disableManagedBot = async (auth: HubAuthParams, bot: string): Promise<void> => {
  await call(auth, 'disable', { kind: 'bot', bot })
}

// ---------------- notices over the live connection ----------------

export type ManageNotice = 'manage.changed' | 'manage.revoked'

const listeners = new Set<(notice: ManageNotice) => void>()

export function onManageNotice(listener: (notice: ManageNotice) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function emitManageNotice(notice: ManageNotice): void {
  for (const listener of listeners) listener(notice)
}
