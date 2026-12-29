/**
 * What this device knows about Bot pins, per Hub account (RHEA-791 1c).
 *
 * The Hub keeps a pin on the Bot's own private chat. `matched` outlives a change of account and signing out:
 * a pin that exists only here may be added to the Hub once, and from then on the Hub decides.
 */
import { useSyncExternalStore } from 'react'

export interface PinEdit {
  /** Local Bot ID. */
  readonly botId: string
  readonly pinned: boolean
}

export interface BotPins {
  /** Route keys compared with the Hub at least once. */
  readonly matched: readonly string[]
  /** Made here and not on the Hub yet, by route key. */
  readonly pending: Readonly<Record<string, PinEdit>>
  /** Were still pending when the account changed, so the Hub's values replace them. Shown until dismissed. */
  readonly lost: readonly PinEdit[]
}

type Scoped = Record<string, BotPins>

const STORAGE_KEY = 'botark.hub.botPins.v1'
const EMPTY: BotPins = { matched: [], pending: {}, lost: [] }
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

/** False when nothing was saved. */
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

export function getBotPins(scopeKey: string): BotPins {
  return { ...EMPTY, ...readAll()[scopeKey] }
}

const patch = (scopeKey: string, change: Partial<BotPins>) =>
  writeAll({ ...readAll(), [scopeKey]: { ...getBotPins(scopeKey), ...change } })

export function setPendingPin(scopeKey: string, routeKey: string, edit: PinEdit): boolean {
  return patch(scopeKey, { pending: { ...getBotPins(scopeKey).pending, [routeKey]: edit } })
}

/** This device and the Hub agree on the Bot, or the Hub refused the edit. */
export function settlePin(scopeKey: string, routeKey: string): void {
  const { matched, pending } = getBotPins(scopeKey)
  if (matched.includes(routeKey) && !pending[routeKey]) return
  const { [routeKey]: _done, ...rest } = pending
  patch(scopeKey, { matched: [...new Set([...matched, routeKey])], pending: rest })
}

/** Stop sending the edits of the matching accounts, and remember them as lost. Returns what was dropped. */
export function forgetPendingPins(matches: (scopeKey: string) => boolean): PinEdit[] {
  const all = readAll()
  const dropped: PinEdit[] = []
  const next = { ...all }
  for (const key of Object.keys(all)) {
    const { pending, lost, ...rest } = getBotPins(key)
    const edits = Object.values(pending)
    if (!matches(key) || !edits.length) continue
    dropped.push(...edits)
    next[key] = { ...rest, pending: {}, lost: [...lost.filter((old) => !edits.some((e) => e.botId === old.botId)), ...edits] }
  }
  if (dropped.length) writeAll(next)
  return dropped
}

/** Lost edits of all accounts except one. */
export function getLostPinsElsewhere(scopeKey: string | null): PinEdit[] {
  return Object.keys(readAll()).flatMap((key) => (key === scopeKey ? [] : getBotPins(key).lost))
}

/** The user has seen them, whichever account they were made for. */
export function dismissLostPins(): void {
  const all = readAll()
  if (!Object.values(all).some((pins) => pins.lost?.length)) return
  writeAll(Object.fromEntries(Object.entries(all).map(([key, pins]) => [key, { ...pins, lost: [] }])))
}

export function clearBotPins(): void {
  if (Object.keys(readAll()).length) writeAll({})
}

export function useBotPinsVersion(): number {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    () => version,
    () => version
  )
}
