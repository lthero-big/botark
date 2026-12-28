/**
 * Scoped Local Hub Conversation UI Preferences (`botark.hub.convPrefs.v1`).
 *
 * Stores local-device-only fallbacks (when a Hub server lacks a server-side endpoint)
 * strictly partitioned by `scopeKey = hubId::accountId`, and exposes deterministic
 * per-scope purge hooks called on session revocation (`401`/`device_revoked`) and logout.
 */
import { useSyncExternalStore } from 'react'

export const HUB_CONV_PREFS_STORAGE_KEY = 'botark.hub.convPrefs.v1'

export interface ScopedHubConversationPrefs {
  renamedTitles: Record<string, string>
  deletedIds: Record<string, number>
  pinnedIds: Record<string, number>
  groupIds: Record<string, string>
}

let hubConvPrefsVersion = 0
let hubConvPrefsCache: Record<string, ScopedHubConversationPrefs> | null = null
const hubConvPrefsListeners = new Set<() => void>()

function emptyPrefs(): ScopedHubConversationPrefs {
  return { renamedTitles: {}, deletedIds: {}, pinnedIds: {}, groupIds: {} }
}

export function readHubConvPrefs(): Record<string, ScopedHubConversationPrefs> {
  if (hubConvPrefsCache) return hubConvPrefsCache
  if (typeof window === 'undefined' || !window.localStorage) {
    hubConvPrefsCache = {}
    return hubConvPrefsCache
  }
  try {
    const raw = window.localStorage.getItem(HUB_CONV_PREFS_STORAGE_KEY)
    if (!raw) {
      hubConvPrefsCache = {}
      return hubConvPrefsCache
    }
    const parsed = JSON.parse(raw) as Record<string, Partial<ScopedHubConversationPrefs>>
    const normalized: Record<string, ScopedHubConversationPrefs> = {}
    if (parsed && typeof parsed === 'object') {
      for (const [scopeKey, entry] of Object.entries(parsed)) {
        if (!entry || typeof entry !== 'object') continue
        normalized[scopeKey] = {
          renamedTitles:
            entry.renamedTitles && typeof entry.renamedTitles === 'object'
              ? { ...entry.renamedTitles }
              : {},
          deletedIds:
            entry.deletedIds && typeof entry.deletedIds === 'object' ? { ...entry.deletedIds } : {},
          pinnedIds:
            entry.pinnedIds && typeof entry.pinnedIds === 'object' ? { ...entry.pinnedIds } : {},
          groupIds:
            entry.groupIds && typeof entry.groupIds === 'object' ? { ...entry.groupIds } : {}
        }
      }
    }
    hubConvPrefsCache = normalized
  } catch {
    hubConvPrefsCache = {}
  }
  return hubConvPrefsCache
}

function writeHubConvPrefs(next: Record<string, ScopedHubConversationPrefs>): void {
  hubConvPrefsCache = next
  hubConvPrefsVersion += 1
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      if (Object.keys(next).length === 0) {
        window.localStorage.removeItem(HUB_CONV_PREFS_STORAGE_KEY)
      } else {
        window.localStorage.setItem(HUB_CONV_PREFS_STORAGE_KEY, JSON.stringify(next))
      }
    } catch {
      /* ignore storage quota errors */
    }
  }
  for (const listener of hubConvPrefsListeners) listener()
}

export function clearHubConversationPrefsForScope(scopeKey: string): void {
  const all = readHubConvPrefs()
  if (!Object.prototype.hasOwnProperty.call(all, scopeKey)) return
  const next = { ...all }
  delete next[scopeKey]
  writeHubConvPrefs(next)
}

export function clearHubConversationPrefsForTests(): void {
  hubConvPrefsCache = {}
  hubConvPrefsVersion += 1
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(HUB_CONV_PREFS_STORAGE_KEY)
    } catch {
      /* ignore */
    }
  }
  for (const listener of hubConvPrefsListeners) listener()
}

export function subscribeHubConversationPrefs(listener: () => void): () => void {
  hubConvPrefsListeners.add(listener)
  return () => {
    hubConvPrefsListeners.delete(listener)
  }
}

export function useHubConversationPrefsVersion(): number {
  return useSyncExternalStore(
    subscribeHubConversationPrefs,
    () => hubConvPrefsVersion,
    () => hubConvPrefsVersion
  )
}

export function getLocalHubConversationRenamedTitle(
  scopeKey: string | null | undefined,
  conversationId: string
): string | null {
  if (!scopeKey) return null
  const override = readHubConvPrefs()[scopeKey]?.renamedTitles[conversationId]
  return override && override.trim() ? override.trim() : null
}

export function getLocalHubConversationRenamedTitlesForScope(
  scopeKey: string | null | undefined
): Readonly<Record<string, string>> {
  if (!scopeKey) return {}
  return readHubConvPrefs()[scopeKey]?.renamedTitles ?? {}
}

export function setLocalHubConversationRenamedTitle(
  scopeKey: string,
  conversationId: string,
  title: string
): void {
  const all = { ...readHubConvPrefs() }
  const cur = all[scopeKey] ?? emptyPrefs()
  all[scopeKey] = {
    ...cur,
    renamedTitles: { ...cur.renamedTitles, [conversationId]: title }
  }
  writeHubConvPrefs(all)
}

export function clearLocalHubConversationRenamedTitle(
  scopeKey: string,
  conversationId: string
): void {
  const all = readHubConvPrefs()
  const cur = all[scopeKey]
  if (!cur || !Object.prototype.hasOwnProperty.call(cur.renamedTitles, conversationId)) return
  const nextRenamed = { ...cur.renamedTitles }
  delete nextRenamed[conversationId]
  writeHubConvPrefs({
    ...all,
    [scopeKey]: { ...cur, renamedTitles: nextRenamed }
  })
}

export function getEffectiveHubConversationTitle(
  scopeKey: string | null | undefined,
  conversationId: string,
  fallbackTitle: string
): string {
  return getLocalHubConversationRenamedTitle(scopeKey, conversationId) ?? fallbackTitle
}

export function isHubConversationDeleted(
  scopeKey: string | null | undefined,
  conversationId: string
): boolean {
  if (!scopeKey) return false
  return Boolean(readHubConvPrefs()[scopeKey]?.deletedIds[conversationId])
}

export function markLocalHubConversationHidden(scopeKey: string, conversationId: string): void {
  const all = { ...readHubConvPrefs() }
  const cur = all[scopeKey] ?? emptyPrefs()
  const nextRenamed = { ...cur.renamedTitles }
  delete nextRenamed[conversationId]
  const nextPinned = { ...cur.pinnedIds }
  delete nextPinned[conversationId]
  const nextGroups = { ...cur.groupIds }
  delete nextGroups[conversationId]
  all[scopeKey] = {
    renamedTitles: nextRenamed,
    deletedIds: { ...cur.deletedIds, [conversationId]: Date.now() },
    pinnedIds: nextPinned,
    groupIds: nextGroups
  }
  writeHubConvPrefs(all)
}

export function clearLocalHubConversationEntries(scopeKey: string, conversationId: string): void {
  const all = readHubConvPrefs()
  const cur = all[scopeKey]
  if (!cur) return
  const nextRenamed = { ...cur.renamedTitles }
  delete nextRenamed[conversationId]
  const nextPinned = { ...cur.pinnedIds }
  delete nextPinned[conversationId]
  const nextDeleted = { ...cur.deletedIds }
  delete nextDeleted[conversationId]
  const nextGroups = { ...cur.groupIds }
  delete nextGroups[conversationId]
  writeHubConvPrefs({
    ...all,
    [scopeKey]: {
      renamedTitles: nextRenamed,
      deletedIds: nextDeleted,
      pinnedIds: nextPinned,
      groupIds: nextGroups
    }
  })
}

export function isHubConversationPinned(
  scopeKey: string | null | undefined,
  conversationId: string,
  serverPinned = false
): boolean {
  if (!scopeKey) return serverPinned
  const entry = readHubConvPrefs()[scopeKey]?.pinnedIds
  if (entry && Object.prototype.hasOwnProperty.call(entry, conversationId)) {
    return entry[conversationId]! > 0
  }
  return serverPinned
}

export function setLocalHubConversationPinned(
  scopeKey: string,
  conversationId: string,
  pinned: boolean
): void {
  const all = { ...readHubConvPrefs() }
  const cur = all[scopeKey] ?? emptyPrefs()
  all[scopeKey] = {
    ...cur,
    pinnedIds: { ...cur.pinnedIds, [conversationId]: pinned ? Date.now() : 0 }
  }
  writeHubConvPrefs(all)
}

export function clearLocalHubConversationPinned(scopeKey: string, conversationId: string): void {
  const all = readHubConvPrefs()
  const cur = all[scopeKey]
  if (!cur || !Object.prototype.hasOwnProperty.call(cur.pinnedIds, conversationId)) return
  const nextPinned = { ...cur.pinnedIds }
  delete nextPinned[conversationId]
  writeHubConvPrefs({
    ...all,
    [scopeKey]: { ...cur, pinnedIds: nextPinned }
  })
}

export function getLocalHubConversationGroupId(
  scopeKey: string | null | undefined,
  conversationId: string
): string | null {
  if (!scopeKey) return null
  const g = readHubConvPrefs()[scopeKey]?.groupIds[conversationId]
  return g && g.trim() ? g.trim() : null
}

export function getLocalHubConversationGroupIds(scopeKey: string): Readonly<Record<string, string>> {
  return readHubConvPrefs()[scopeKey]?.groupIds ?? {}
}

export function setLocalHubConversationGroupId(
  scopeKey: string,
  conversationId: string,
  groupId: string | null
): void {
  const all = { ...readHubConvPrefs() }
  const cur = all[scopeKey] ?? emptyPrefs()
  const nextGroups = { ...cur.groupIds }
  if (!groupId || !groupId.trim()) {
    delete nextGroups[conversationId]
  } else {
    nextGroups[conversationId] = groupId.trim()
  }
  all[scopeKey] = {
    ...cur,
    groupIds: nextGroups
  }
  writeHubConvPrefs(all)
}
