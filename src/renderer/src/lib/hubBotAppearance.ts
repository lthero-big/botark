/**
 * Scoped Hub Bot Appearance Store (RHEA-677 Item 5 — Upstream BotListItem Right-Click Parity).
 *
 * Persists custom avatar image, GrokBotMark shape, and color per `(hubId::accountId, routeKey)`
 * strictly isolated by server and account, so customizing a Hub Bot's appearance from the
 * sidebar right-click menu immediately updates Sidebar, Chat Header, Timeline, and Inspector.
 */
import { useSyncExternalStore } from 'react'
import type { HubBotDirectoryItem } from '@shared/hub/types'
import { forgetAgreedGroupValues } from './botGroupLinks'
import { forgetPendingPins } from './botPins'
import { clearBotSettingsBaseline } from './botSettingsBaseline'

export interface HubBotAppearanceOverride {
  readonly avatar?: string
  readonly avatarShape?: string
  readonly avatarColor?: string
}

const STORAGE_KEY = 'botark.hub.botAppearance.v1'

let version = 0
let cache: Record<string, Record<string, HubBotAppearanceOverride>> | null = null
const listeners = new Set<() => void>()

function readAll(): Record<string, Record<string, HubBotAppearanceOverride>> {
  if (cache) return cache
  if (typeof window === 'undefined' || !window.localStorage) {
    cache = {}
    return cache
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) {
      cache = {}
      return cache
    }
    const parsed = JSON.parse(raw) as Record<string, Record<string, HubBotAppearanceOverride>>
    cache = parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    cache = {}
  }
  return cache
}

function writeAll(next: Record<string, Record<string, HubBotAppearanceOverride>>): void {
  cache = next
  version += 1
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
    } catch {
      /* ignore quota errors */
    }
  }
  for (const listener of listeners) listener()
}

/** Built-in avatars from the Hub directory, kept in memory only. */
let directory: Record<string, Record<string, HubBotAppearanceOverride>> = {}

export function setDirectoryBotAvatars(scopeKey: string, bots: readonly HubBotDirectoryItem[]): void {
  const next: Record<string, HubBotAppearanceOverride> = {}
  for (const { routeKey, avatar } of bots) {
    if (avatar?.kind === 'preset') next[routeKey] = { avatarShape: avatar.value, avatarColor: avatar.color }
  }
  if (JSON.stringify(directory[scopeKey] ?? {}) === JSON.stringify(next)) return
  directory = { ...directory, [scopeKey]: next }
  version += 1
  for (const listener of listeners) listener()
}

/** What this device saved itself, before the directory avatar is applied. */
export function getSavedHubBotAppearance(
  scopeKey: string | null | undefined,
  routeKey: string | null | undefined
): HubBotAppearanceOverride | undefined {
  if (!scopeKey || !routeKey) return undefined
  return readAll()[scopeKey]?.[routeKey]
}

/** The directory's built-in avatar wins over one saved here; a picture uploaded here still covers both. */
export function getHubBotAppearance(
  scopeKey: string | null | undefined,
  routeKey: string | null | undefined
): HubBotAppearanceOverride | undefined {
  const saved = getSavedHubBotAppearance(scopeKey, routeKey)
  const shared = scopeKey && routeKey ? directory[scopeKey]?.[routeKey] : undefined
  return shared ? { ...saved, ...shared } : saved
}

export function setHubBotAppearance(
  scopeKey: string,
  routeKey: string,
  patch: Partial<HubBotAppearanceOverride> & { clearAvatar?: boolean }
): void {
  const all = { ...readAll() }
  const scoped = { ...(all[scopeKey] ?? {}) }
  const cur = scoped[routeKey] ?? {}
  const next: HubBotAppearanceOverride = {
    ...cur,
    ...(patch.avatarShape !== undefined ? { avatarShape: patch.avatarShape } : {}),
    ...(patch.avatarColor !== undefined ? { avatarColor: patch.avatarColor } : {}),
    ...(patch.clearAvatar
      ? { avatar: undefined }
      : patch.avatar !== undefined
        ? { avatar: patch.avatar }
        : {})
  }
  scoped[routeKey] = next
  all[scopeKey] = scoped
  writeAll(all)
}

export function clearHubBotAppearanceForScope(scopeKey: string): void {
  clearBotSettingsBaseline(scopeKey)
  forgetAgreedGroupValues((key) => key === scopeKey)
  forgetPendingPins((key) => key === scopeKey)
  const { [scopeKey]: _directory, ...otherScopes } = directory
  directory = otherScopes
  const all = readAll()
  if (!Object.prototype.hasOwnProperty.call(all, scopeKey)) return
  const next = { ...all }
  delete next[scopeKey]
  cache = next
  version += 1
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      if (Object.keys(next).length === 0) {
        window.localStorage.removeItem(STORAGE_KEY)
      } else {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      }
    } catch {
      /* ignore */
    }
  }
  for (const listener of listeners) listener()
}

export function clearHubBotAppearanceForTests(): void {
  cache = {}
  directory = {}
  version += 1
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(STORAGE_KEY)
    } catch {
      /* ignore */
    }
  }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useHubBotAppearanceVersion(): number {
  return useSyncExternalStore(
    subscribe,
    () => version,
    () => version
  )
}
