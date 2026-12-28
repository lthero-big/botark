/**
 * Last name and built-in avatar this desktop and the Hub agreed on (RHEA-791 1a).
 *
 * It tells an old local value apart from a new one, so a web rename is never
 * written back. Only names, preset avatars and Hub group IDs are stored, per Hub account and route key.
 */
import { useSyncExternalStore } from 'react'

export interface BotSettingsBaseline {
  readonly name?: string
  /** `<shape>/<color>` of the built-in avatar. */
  readonly avatar?: string
  /** Hub ID of the Bot's group. */
  readonly group?: string
  /** Directory version the values were seen at. Older snapshots are ignored. */
  readonly configVersion?: number
}

type Scoped = Record<string, Record<string, BotSettingsBaseline>>

const STORAGE_KEY = 'botark.hub.botSettingsBaseline.v1'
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

function writeAll(next: Scoped): void {
  try {
    if (Object.keys(next).length) storage()?.setItem(STORAGE_KEY, JSON.stringify(next))
    else storage()?.removeItem(STORAGE_KEY)
  } catch {
    // Without a baseline the next comparison asks the user instead of overwriting.
  }
  version += 1
  for (const listener of listeners) listener()
}

export function getBotSettingsBaseline(scopeKey: string, routeKey: string): BotSettingsBaseline | undefined {
  return readAll()[scopeKey]?.[routeKey]
}

export function setBotSettingsBaseline(scopeKey: string, routeKey: string, patch: BotSettingsBaseline): void {
  const all = readAll()
  const current = all[scopeKey]?.[routeKey]
  const configVersion = Math.max(current?.configVersion ?? 0, patch.configVersion ?? 0)
  writeAll({
    ...all,
    [scopeKey]: {
      ...all[scopeKey],
      [routeKey]: { ...current, ...patch, ...(configVersion ? { configVersion } : {}) }
    }
  })
}

/** Forget agreed group assignments for matching scopes while keeping name, avatar and configVersion. */
export function forgetAgreedBotGroups(matches: (scopeKey: string) => boolean): void {
  const all = readAll()
  const stale = Object.keys(all).filter(
    (key) => matches(key) && Object.values(all[key]!).some((entry) => entry.group !== undefined)
  )
  if (!stale.length) return
  const next: Scoped = { ...all }
  for (const key of stale) {
    const kept: Record<string, BotSettingsBaseline> = {}
    for (const [routeKey, { group: _group, ...rest }] of Object.entries(all[key]!)) {
      if (Object.keys(rest).length) kept[routeKey] = rest
    }
    if (Object.keys(kept).length) next[key] = kept
    else delete next[key]
  }
  writeAll(next)
}

/** Forget routes that are about to be published again, or a whole scope on logout and revoke. */
export function clearBotSettingsBaseline(scopeKey: string, routeKeys?: readonly string[]): void {
  const all = readAll()
  const scoped = all[scopeKey]
  if (!scoped) return
  const kept = routeKeys
    ? Object.fromEntries(Object.entries(scoped).filter(([key]) => !routeKeys.includes(key)))
    : {}
  if (Object.keys(kept).length === Object.keys(scoped).length) return
  const { [scopeKey]: _removed, ...rest } = all
  writeAll(Object.keys(kept).length ? { ...rest, [scopeKey]: kept } : rest)
}

export function useBotSettingsBaselineVersion(): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    () => version,
    () => version
  )
}
