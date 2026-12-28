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

export interface BotGroupLinks {
  readonly groups: Readonly<Record<string, BotGroupLink>>
  /** Last agreed order, as Hub IDs. */
  readonly order?: readonly string[]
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

/** Drop agreed names and orders, keeping the identity of every group. The next sync then takes the Hub's values. */
export function forgetAgreedGroupValues(matches: (scopeKey: string) => boolean): void {
  const all = readAll()
  const stale = Object.keys(all).filter((key) => matches(key) &&
    (all[key]!.order || Object.values(all[key]!.groups).some((link) => link.name !== undefined)))
  if (!stale.length) return
  const next = { ...all }
  for (const key of stale) {
    next[key] = {
      groups: Object.fromEntries(Object.entries(all[key]!.groups).map(([id, { name: _name, ...link }]) => [id, link]))
    }
  }
  writeAll(next)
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
