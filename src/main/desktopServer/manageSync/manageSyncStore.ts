import { randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, openSync } from 'node:fs'
import { dirname } from 'node:path'
import type { HubProfile } from '@shared/hub/types'
import type { ManageDataType } from '@shared/manageSync'
import { readJsonFile, writeJsonAtomic } from '../../jsonFile'

/** Opaque: neither an email nor a local account ID leaves the Mac. */
export interface ManageScope {
  readonly nodeId: string
  readonly platformAccount: string
  readonly bot: string
  readonly dataType: ManageDataType
}

/** One bot the user allowed on this Mac. The upload needs this record as well as the grant on the Hub. */
export interface ManageShare {
  readonly hubId: string
  readonly accountId: string
  /** The Hub login that allowed it. Another login has to allow again. */
  readonly deviceId: string
  readonly nodeId: string
  readonly bot: string
  readonly localAccountId: string
  readonly agentId: string
  readonly platformAccount: string
  /** One-way fingerprint of the Grok user, to notice that somebody else logged in. */
  readonly identity: string
  readonly recoveryGeneration: string
  /** As last confirmed by the Hub. */
  readonly grantees: readonly string[]
  /**
   * The devices the Hub was asked to allow, sorted, while its answer is missing. Nothing is
   * uploaded until that is clear.
   */
  readonly changing?: readonly string[]
  /** The Hub ended up with other devices than asked for. The user has to choose again. */
  readonly incomplete?: true
}

export type ManageRevokeRequest =
  | { readonly kind: 'scope'; readonly scope: ManageScope }
  | { readonly kind: 'platformAccount'; readonly nodeId: string; readonly platformAccount: string }

export interface PendingRevoke {
  readonly id: string
  readonly hubId: string
  readonly accountId: string
  /** The Hub login that had allowed it. */
  readonly deviceId: string
  readonly bot: string
  readonly savedAtMs: number
  readonly request: ManageRevokeRequest
}

export type ManageEndpoint = Pick<
  HubProfile,
  'endpointUrl' | 'kind' | 'allowIsolatedLoopback' | 'legacyLanOptInConfirmed' | 'trustedCertPinSha256'
>

/**
 * Fetched while logged in and good for one thing: ending that login. The names are repeated inside
 * `sealed`, together with the address it goes to; only what is inside is used.
 */
export interface StoredTicket {
  readonly hubId: string
  readonly accountId: string
  readonly deviceId: string
  readonly sealed: string
}

/** A logout the Hub may not know about. */
export interface PendingLogout extends StoredTicket {
  readonly savedAtMs: number
}

export interface ManageSyncState {
  readonly v: 1
  readonly lastSeq: number
  /** Local account ID to its opaque reference. Replaced when that account logs out. */
  readonly accountRefs: Readonly<Record<string, string>>
  readonly shares: readonly ManageShare[]
  /** One for every login that shares something. */
  readonly tickets: readonly StoredTicket[]
  readonly revokes: readonly PendingRevoke[]
  readonly logouts: readonly PendingLogout[]
}

const EMPTY: ManageSyncState = { v: 1, lastSeq: 0, accountRefs: {}, shares: [], tickets: [], revokes: [], logouts: [] }

function isState(raw: unknown): boolean {
  const state = raw as Partial<ManageSyncState> | null
  return typeof state === 'object' && state !== null && state.v === 1 && typeof state.lastSeq === 'number' &&
    typeof state.accountRefs === 'object' && state.accountRefs !== null &&
    [state.shares, state.tickets, state.revokes, state.logouts].every(Array.isArray)
}

function syncToDisk(path: string): void {
  // Windows cannot sync a directory; nothing is shared from there either.
  if (process.platform === 'win32') return
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export const newManageId = (): string => randomBytes(16).toString('hex')

/** Throws when the file cannot be read or written: without it nothing may be shared. */
export class ManageSyncStore {
  private state: ManageSyncState | undefined

  constructor(private readonly path: string) {}

  read(): ManageSyncState {
    return (this.state ??= readJsonFile(this.path, EMPTY, isState))
  }

  /** On disk, surviving a power cut, when this returns. */
  update(change: (state: ManageSyncState) => Partial<ManageSyncState>): ManageSyncState {
    const current = this.read()
    const next = { ...current, ...change(current) }
    writeJsonAtomic(this.path, next)
    syncToDisk(this.path)
    syncToDisk(dirname(this.path))
    return (this.state = next)
  }

  /** Never reused, also if this file was lost: the Hub refuses a copy that is not newer. */
  nextSeq(nowMs: number): number {
    return this.update(({ lastSeq }) => ({ lastSeq: Math.max(lastSeq + 1, nowMs) })).lastSeq
  }

  platformRef(localAccountId: string): string {
    const known = this.read().accountRefs[localAccountId]
    if (known) return known
    const ref = `pa-${newManageId()}`
    this.update(({ accountRefs }) => ({ accountRefs: { ...accountRefs, [localAccountId]: ref } }))
    return ref
  }
}
