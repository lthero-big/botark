import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { app, powerMonitor, session } from 'electron'
import { readGrokList, type GrokListItems, type GrokListResult } from '@shared/grokLists'
import { buildGrokManageRead, type GrokManageResponse } from '@shared/grokManage'
import { loadAccountProxyUrlStrict } from '../muse/accountProxy'
import { normalizeProxyUrl } from '../proxyUrl'
import { buildGrokConnectHeaders, GROK_API_BASE } from './connectClient'
import { GrokManageJournal } from './grokManageJournal'
import { getOrCreateGrokMachineId } from './grokMachineId'
import { GrokManageService, type GrokManageCredential, type GrokManageExecuteOptions } from './grokManageService'
import { GrokManageWriter, routeFromSystemProxy } from './grokManageWriter'
import type { GrokMainAuth } from './grokAuthStore'
import { runGrokRpc } from './grokRpc'
import {
  activeGrokCredentialSignal,
  forceRefreshSandAccessToken,
  getValidGrokCredential,
  grokCredentialRevision,
  tokenExpMs
} from './grokSandAuth'

/** `{"writesEnabled": true}` in userData turns the writes on; removing the file turns them off at once. */
export const GROK_MANAGE_SWITCH_FILE = 'grok-manage.json'

/**
 * Off by default: the formal ID fields have not been confirmed against a real
 * Grok response yet. Read every time, so the switch also stops a prepared write.
 */
export function grokManageWritesEnabled(dir: string = app.getPath('userData')): boolean {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, GROK_MANAGE_SWITCH_FILE), 'utf8')) as { writesEnabled?: unknown } | null
    return parsed?.writesEnabled === true
  } catch {
    return false
  }
}

type Credential = GrokManageCredential & { auth: GrokMainAuth }

function toCredential(auth: GrokMainAuth | undefined): Credential | undefined {
  return auth && {
    auth,
    accessToken: auth.tokens.accessToken,
    expiresAtMs: tokenExpMs(auth.tokens.accessToken, auth.tokens.expiresAtMs)
  }
}

let service: GrokManageService<Credential> | undefined
let powerEpoch = 0

function getService(): GrokManageService<Credential> {
  if (service) return service
  powerMonitor.on('suspend', () => { powerEpoch++ })
  powerMonitor.on('resume', () => { powerEpoch++ })
  service = new GrokManageService<Credential>({
    baseUrl: GROK_API_BASE,
    journal: new GrokManageJournal(join(app.getPath('userData'), 'grok-manage-journal')),
    writer: new GrokManageWriter(),
    writesEnabled: () => grokManageWritesEnabled(),
    credentialRevision: grokCredentialRevision,
    credentialSignal: activeGrokCredentialSignal,
    loadCredential: async (accountId) => toCredential(await getValidGrokCredential(accountId)),
    refreshCredential: async (accountId, current, revision) =>
      toCredential(await forceRefreshSandAccessToken(accountId, undefined, current.accessToken, revision)),
    buildHeaders: (accountId, { auth }) => buildGrokConnectHeaders({
      auth: {
        accessToken: auth.tokens.accessToken,
        teamId: auth.tokens.selectedTeamId,
        machineId: auth.machineId || getOrCreateGrokMachineId(accountId)
      }
    }),
    readList: async (accountId, call, signal) => {
      // The normal client goes direct when the proxy store is corrupt; stop before that.
      await loadAccountProxyUrlStrict(accountId)
      const response = await runGrokRpc({ accountId, op: 'call', method: call.method, params: { ...call.body } }, signal)
      // A failure already holds only a fixed code (`failListRead`).
      if (!response.ok) throw new Error('list_read_failed')
      return response.data
    },
    resolveRoute: async (accountId, url) => {
      const configured = await loadAccountProxyUrlStrict(accountId)
      if (configured !== undefined) {
        const proxy = normalizeProxyUrl(configured)
        return proxy ? { kind: 'proxy', url: proxy } : null
      }
      return routeFromSystemProxy(await session.defaultSession.resolveProxy(url))
    },
    powerEpoch: () => powerEpoch
  })
  return service
}

const READ_CATEGORY = { tasks: 'task', automations: 'automation', routines: 'routine' } as const

/** Reads one list the way the page does. Failures leave here as a state, never with their text. */
export async function readGrokListForSync<K extends keyof typeof READ_CATEGORY>(
  kind: K, accountId: string, agentId: string, signal: AbortSignal
): Promise<GrokListResult<GrokListItems[K]> | { state: 'login_required' }> {
  let loggedOut = false
  const result = await readGrokList(kind, async () => {
    await loadAccountProxyUrlStrict(accountId)
    const call = buildGrokManageRead(READ_CATEGORY[kind], agentId)
    const response = await runGrokRpc({ accountId, op: 'call', method: call.method, params: { ...call.body } }, signal)
    if (response.ok) return response.data
    loggedOut = response.message === 'list_login_required'
    throw new Error('list_read_failed')
  })
  return loggedOut ? { state: 'login_required' } : result
}

export function handleGrokManage(request: unknown, options?: GrokManageExecuteOptions): Promise<GrokManageResponse> {
  return getService().handle(request, options)
}
