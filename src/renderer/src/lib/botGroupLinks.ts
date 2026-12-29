/**
 * Which local group is which Hub group, per Hub account (RHEA-791 1b).
 *
 * The creation key is saved before the group is uploaded, so an interrupted upload is repeated rather
 * than duplicated. Links survive signing out; only resetting the workspace removes them.
 */
import { useSyncExternalStore } from 'react'

export interface BotGroupLink {
  /** Random key this device created the Hub group with. Missing for groups that came from the Hub. */
  readonly creationKey?: string
  /** The creation request may have reached the Hub. */
  readonly sent?: true
  readonly hubId?: string
  /** Last name this device and the Hub agreed on. */
  readonly name?: string
  /** The user deleted the group here and the Hub does not know yet. */
  readonly deleting?: true
}

/** Edits this device made to shared groups. IDs are local. */
export interface GroupEdits {
  readonly movedBots: readonly string[]
  readonly renamedGroups: readonly string[]
  readonly reordered: boolean
}

export const hasGroupEdits = (edits: GroupEdits | undefined) =>
  Boolean(edits && (edits.movedBots.length || edits.renamedGroups.length || edits.reordered))

export interface BotGroupLinks {
  readonly groups: Readonly<Record<string, BotGroupLink>>
  /** Last agreed order, as Hub IDs. */
  readonly order?: readonly string[]
  /** Not on the Hub yet. */
  readonly unsent?: GroupEdits
  /** Were still unsent when the account changed, so the Hub's values replace them. Shown until dismissed. */
  readonly lost?: GroupEdits
}

type Scoped = Record<string, BotGroupLinks>

const STORAGE_KEY = 'botark.hub.botGroupLinks.v1'
const EMPTY: BotGroupLinks = { groups: {} }
const listeners = new Set<() => void>()
let version = 0

function storage(): Storage | undefined {
  return typeof window === 'undefined' ? undefined : window.localStorage
}

function readAll(): Scoped {
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(STORAGE_KEY) ?? '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Scoped) : {}
  } catch {
    return {}
  }
}

/** False when nothing was saved. A group must not be uploaded then, since a retry would create it twice. */
function writeAll(next: Scoped): boolean {
  try {
    const target = storage()
    if (!target) return false
    if (Object.keys(next).length) target.setItem(STORAGE_KEY, JSON.stringify(next))
    else target.removeItem(STORAGE_KEY)
  } catch {
    return false
  }
  version += 1
  for (const listener of listeners) listener()
  return true
}

export function getBotGroupLinks(scopeKey: string): BotGroupLinks {
  const links = readAll()[scopeKey]
  return links?.groups ? links : EMPTY
}

/** Merge into one link, or remove it with `null`. */
export function setBotGroupLink(scopeKey: string, localId: string, patch: BotGroupLink | null): boolean {
  const all = readAll()
  const current = all[scopeKey] ?? EMPTY
  const { [localId]: previous, ...others } = current.groups
  return writeAll({
    ...all,
    [scopeKey]: { ...current, groups: patch ? { ...others, [localId]: { ...previous, ...patch } } : others }
  })
}

export function setAgreedGroupOrder(scopeKey: string, order: readonly string[]): void {
  const all = readAll()
  writeAll({ ...all, [scopeKey]: { ...(all[scopeKey] ?? EMPTY), order } })
}

export function setUnsentGroupEdits(scopeKey: string, edits: GroupEdits): void {
  const all = readAll()
  const { unsent, ...rest } = all[scopeKey] ?? EMPTY
  const next = hasGroupEdits(edits) ? edits : undefined
  if (JSON.stringify(unsent) !== JSON.stringify(next)) writeAll({ ...all, [scopeKey]: next ? { ...rest, unsent: next } : rest })
}

/** Lost edits of all accounts except one. */
export function getLostGroupEditsElsewhere(scopeKey: string | null): GroupEdits | undefined {
  return Object.entries(readAll()).reduce<GroupEdits | undefined>(
    (found, [key, { lost }]) => (key === scopeKey ? found : mergeEdits(found, lost)), undefined)
}

/** The user has seen them, whichever account they were made for. */
export function dismissLostGroupEdits(): void {
  const all = readAll()
  if (!Object.values(all).some((links) => links.lost)) return
  writeAll(Object.fromEntries(Object.entries(all).map(([key, { lost: _lost, ...rest }]) => [key, rest])))
}

function mergeEdits(a: GroupEdits | undefined, b: GroupEdits | undefined): GroupEdits | undefined {
  if (!a || !b) return a ?? b
  return {
    movedBots: [...new Set([...a.movedBots, ...b.movedBots])],
    renamedGroups: [...new Set([...a.renamedGroups, ...b.renamedGroups])],
    reordered: a.reordered || b.reordered
  }
}

/**
 * Drop agreed names and orders, keeping the identity of every group. The next sync then takes the Hub's values.
 * Returns the edits that are lost by this.
 */
export function forgetAgreedGroupValues(matches: (scopeKey: string) => boolean): GroupEdits | undefined {
  const all = readAll()
  const stale = Object.keys(all).filter((key) => matches(key) &&
    (all[key]!.order || all[key]!.unsent || Object.values(all[key]!.groups).some((link) => link.name !== undefined)))
  if (!stale.length) return undefined
  const next = { ...all }
  let dropped: GroupEdits | undefined
  for (const key of stale) {
    const { unsent, lost: earlier } = all[key]!
    dropped = mergeEdits(dropped, unsent)
    const lost = mergeEdits(earlier, unsent)
    next[key] = {
      ...(lost ? { lost } : {}),
      groups: Object.fromEntries(Object.entries(all[key]!.groups).map(([id, { name: _name, ...link }]) => [id, link]))
    }
  }
  writeAll(next)
  return dropped
}

export function clearBotGroupLinks(): void {
  if (Object.keys(readAll()).length) writeAll({})
}

export function useBotGroupLinksVersion(): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    () => version,
    () => version
  )
}
