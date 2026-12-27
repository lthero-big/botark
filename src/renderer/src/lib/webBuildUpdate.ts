/**
 * Web Build Metadata, Same-Origin Update Polling (`dist/web/build-info.json`),
 * and Lossless Pre-Reload Persistence for Composer Drafts & Per-Conversation
 * Reading Positions (RHEA-677 Items 4 & 7).
 */

export interface WebBuildInfo {
  readonly appVersion: string
  readonly buildCommit: string
  readonly builtAt: string | null
}

export interface WebBuildUpdateCheckResult {
  readonly checked: boolean
  readonly hasUpdate: boolean
  readonly current: WebBuildInfo
  readonly remote: WebBuildInfo | null
  readonly error?: string
}

export interface ConversationReadingPosition {
  readonly scrollTop: number
  readonly atBottom: boolean
  readonly anchorMessageId?: string
  readonly updatedAtMs: number
}

export const COMPOSER_DRAFTS_STORAGE_KEY = 'botark.hub.composerDrafts.v1'
export const READING_POSITIONS_STORAGE_KEY = 'botark.hub.readingPositions.v1'

const draftMap = new Map<string, string>()
let draftsHydrated = false

const readingPositionMap = new Map<string, ConversationReadingPosition>()
let readingPositionsHydrated = false

function hydrateDrafts(): void {
  if (draftsHydrated) return
  draftsHydrated = true
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    const raw = window.localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v.length > 0) draftMap.set(k, v)
      }
    }
  } catch {
    /* ignore corrupted localStorage */
  }
}

export function flushComposerDraftsToStorage(): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    const obj: Record<string, string> = {}
    for (const [k, v] of draftMap.entries()) {
      if (v) obj[k] = v
    }
    window.localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify(obj))
  } catch {
    /* ignore quota errors */
  }
}

export function getPersistedComposerDraft(scopeDraftKey: string): string {
  hydrateDrafts()
  return draftMap.get(scopeDraftKey) ?? ''
}

export function setPersistedComposerDraft(scopeDraftKey: string, value: string): void {
  hydrateDrafts()
  if (value) draftMap.set(scopeDraftKey, value)
  else draftMap.delete(scopeDraftKey)
  flushComposerDraftsToStorage()
}

export function clearPersistedComposerDraftsForTests(): void {
  draftMap.clear()
  draftsHydrated = true
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY)
    } catch {
      /* ignore */
    }
  }
}

function hydrateReadingPositions(): void {
  if (readingPositionsHydrated) return
  readingPositionsHydrated = true
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    const raw = window.localStorage.getItem(READING_POSITIONS_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Record<string, Partial<ConversationReadingPosition>>
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        if (
          v &&
          typeof v.scrollTop === 'number' &&
          Number.isFinite(v.scrollTop) &&
          typeof v.atBottom === 'boolean'
        ) {
          readingPositionMap.set(k, {
            scrollTop: Math.max(0, v.scrollTop),
            atBottom: v.atBottom,
            ...(typeof v.anchorMessageId === 'string' ? { anchorMessageId: v.anchorMessageId } : {}),
            updatedAtMs: typeof v.updatedAtMs === 'number' ? v.updatedAtMs : Date.now()
          })
        }
      }
    }
  } catch {
    /* ignore corrupted localStorage */
  }
}

export function flushReadingPositionsToStorage(): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    const obj: Record<string, ConversationReadingPosition> = {}
    for (const [k, v] of readingPositionMap.entries()) {
      obj[k] = v
    }
    window.localStorage.setItem(READING_POSITIONS_STORAGE_KEY, JSON.stringify(obj))
  } catch {
    /* ignore quota errors */
  }
}

export function getConversationReadingPosition(
  scopeConvKey: string
): ConversationReadingPosition | null {
  hydrateReadingPositions()
  return readingPositionMap.get(scopeConvKey) ?? null
}

export function saveConversationReadingPosition(
  scopeConvKey: string,
  pos: Omit<ConversationReadingPosition, 'updatedAtMs'>
): void {
  hydrateReadingPositions()
  readingPositionMap.set(scopeConvKey, {
    scrollTop: Math.max(0, Math.round(pos.scrollTop)),
    atBottom: pos.atBottom,
    ...(pos.anchorMessageId ? { anchorMessageId: pos.anchorMessageId } : {}),
    updatedAtMs: Date.now()
  })
  flushReadingPositionsToStorage()
}

export function clearReadingPositionsForTests(): void {
  readingPositionMap.clear()
  readingPositionsHydrated = true
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(READING_POSITIONS_STORAGE_KEY)
    } catch {
      /* ignore */
    }
  }
}

/**
 * Persists all unsent composer drafts and per-conversation reading positions right
 * before triggering a browser reload for a newly deployed Web bundle.
 */
export function persistAllClientStateBeforeReload(): void {
  flushComposerDraftsToStorage()
  flushReadingPositionsToStorage()
}

export function getClientWebBuildInfo(): WebBuildInfo {
  const appVersion =
    typeof __BOTARK_APP_VERSION__ === 'string' && __BOTARK_APP_VERSION__.trim()
      ? __BOTARK_APP_VERSION__.trim()
      : '0.27.0'
  const buildCommit =
    typeof __BOTARK_BUILD_COMMIT__ === 'string' && __BOTARK_BUILD_COMMIT__.trim()
      ? __BOTARK_BUILD_COMMIT__.trim()
      : 'dev'
  const builtAt =
    typeof __BOTARK_BUILT_AT__ === 'string' && __BOTARK_BUILT_AT__.trim()
      ? __BOTARK_BUILT_AT__.trim()
      : null
  return { appVersion, buildCommit, builtAt }
}

export function formatBuildTimestamp(iso: string | null | undefined): string {
  if (!iso || !iso.trim()) return '未上报'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  const d = new Date(ms)
  const yyyy = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const min = String(d.getMinutes()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`
}

export async function checkWebBuildUpdate(options?: {
  readonly current?: WebBuildInfo
  readonly fetchImpl?: typeof fetch
  readonly url?: string
}): Promise<WebBuildUpdateCheckResult> {
  const current = options?.current ?? getClientWebBuildInfo()
  const fetchFn = options?.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined)
  if (!fetchFn) {
    return { checked: false, hasUpdate: false, current, remote: null, error: 'fetch unavailable' }
  }
  const targetUrl = options?.url ?? '/build-info.json'
  try {
    const res = await fetchFn(targetUrl, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'omit',
      headers: {
        'Cache-Control': 'no-store'
      }
    })
    if (!res.ok) {
      return {
        checked: false,
        hasUpdate: false,
        current,
        remote: null,
        error: `HTTP ${res.status}`
      }
    }
    const data = (await res.json()) as Partial<WebBuildInfo>
    const remoteCommit = typeof data.buildCommit === 'string' ? data.buildCommit.trim() : ''
    if (!remoteCommit) {
      return {
        checked: false,
        hasUpdate: false,
        current,
        remote: null,
        error: 'missing buildCommit'
      }
    }
    const remote: WebBuildInfo = {
      appVersion:
        typeof data.appVersion === 'string' && data.appVersion.trim()
          ? data.appVersion.trim()
          : current.appVersion,
      buildCommit: remoteCommit,
      builtAt:
        typeof data.builtAt === 'string' && data.builtAt.trim() ? data.builtAt.trim() : null
    }
    const hasUpdate =
      Boolean(current.buildCommit) &&
      current.buildCommit !== 'dev' &&
      remote.buildCommit !== 'dev' &&
      remote.buildCommit !== current.buildCommit
    return { checked: true, hasUpdate, current, remote }
  } catch (err) {
    return {
      checked: false,
      hasUpdate: false,
      current,
      remote: null,
      error: err instanceof Error ? err.message : 'network error'
    }
  }
}

// Drop hydrated entries too, otherwise a later flush resurrects purged data.
export function purgeWebBuildMemory(scope: string): void {
  for (const map of [draftMap, readingPositionMap]) {
    for (const key of map.keys()) {
      if (key === scope || key.startsWith(`${scope}::`)) map.delete(key)
    }
  }
}
