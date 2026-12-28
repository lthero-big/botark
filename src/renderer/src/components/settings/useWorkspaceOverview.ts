import { useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { buildLocalRouteMapping } from '@/lib/botRouteMapping'
import { isPureWebBrowser } from '@/lib/bridge'
import {
  countWorkspaceBots,
  mergeWorkspaceBots,
  resolveOverviewSource,
  type WorkspaceBotCounts,
  type WorkspaceOverviewSource
} from '@/lib/workspaceOverview'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore, type ScopedHubData } from '@/store/hubConnectionStore'

type RouteKeys = ReadonlyMap<string, string>

const NO_ROUTES: RouteKeys = new Map()
/** Overlapping syncs share one `syncing` flag, and the superseded one clears it early. */
const SYNC_SETTLE_MS = 1_500

/** Shared, so retrying in one place also heals every other place that shows these numbers. */
const useRouteAttempt = create<{ attempt: number; retry: () => void }>((set) => ({
  attempt: 0,
  retry: () => set((s) => ({ attempt: s.attempt + 1 }))
}))

interface LocalRouteKeys {
  /** `localBotId -> routeKey` for the current scope, or `null` while it is not known. */
  readonly current: RouteKeys | null
  /** Last resolved map. Lists use it so rows don't jump while the mapping is recomputed. */
  readonly latest: RouteKeys
  readonly failed: boolean
  readonly retry: () => void
}

function useLocalRouteKeys(): LocalRouteKeys {
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const hubId = useHubConnectionStore((s) => s.getActiveScopedData()?.hubId)
  const accountId = useHubConnectionStore((s) => s.getActiveScopedData()?.accountId)
  const deviceId = useHubConnectionStore((s) => s.getActiveSession()?.deviceId)
  const { attempt, retry } = useRouteAttempt()
  // Only these fields feed the route key, so unrelated Bot updates never flash the placeholder.
  const signature = JSON.stringify([
    hubId, accountId, deviceId, bots.map((b) => [b.id, b.activeAccountId, b.platformId])
  ])
  const [resolved, setResolved] = useState<{ signature: string; map: RouteKeys } | null>(null)
  const [failure, setFailure] = useState<{ signature: string; attempt: number } | null>(null)
  const needsMapping = Boolean(hubId && accountId && deviceId && bots.length > 0)

  useEffect(() => {
    if (!needsMapping || !hubId || !accountId || !deviceId) return
    let stale = false
    void buildLocalRouteMapping(hubId, accountId, deviceId, bots, accounts)
      .then((res) => {
        if (!stale) setResolved({ signature, map: res.localBotIdToRouteKey })
      })
      .catch(() => {
        if (!stale) setFailure({ signature, attempt })
      })
    return () => {
      stale = true
    }
    // `signature` covers every field of `bots` and `accounts` that affects the mapping.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, needsMapping, attempt])

  if (!needsMapping) return { current: NO_ROUTES, latest: NO_ROUTES, failed: false, retry }
  const current = resolved?.signature === signature ? resolved.map : null
  return {
    current,
    latest: resolved?.map ?? NO_ROUTES,
    failed: current === null && failure?.signature === signature && failure.attempt === attempt,
    retry
  }
}

function useHubSyncing(): boolean {
  const syncing = useHubConnectionStore((s) => s.syncing)
  const [settling, setSettling] = useState(false)
  useEffect(() => {
    if (syncing) {
      setSettling(true)
      return
    }
    const timer = setTimeout(() => setSettling(false), SYNC_SETTLE_MS)
    return () => clearTimeout(timer)
  }, [syncing])
  return syncing || settling
}

export interface WorkspaceOverview {
  readonly source: WorkspaceOverviewSource
  /** False while there is no trustworthy number yet; show a placeholder instead of `counts`. */
  readonly known: boolean
  readonly usesHub: boolean
  readonly counts: WorkspaceBotCounts
  readonly hubScope: ScopedHubData | null
  readonly hasHubSession: boolean
  readonly lastSyncedAtMs: number | null
  /** See `LocalRouteKeys.latest`. */
  readonly latestRouteKeys: RouteKeys
  readonly routesFailed: boolean
  readonly retryRoutes: () => void
}

/** The one place that turns store state into Bot numbers: overview, settings badge and Bot list. */
export function useWorkspaceOverview(): WorkspaceOverview {
  const bots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const hubScope = useHubConnectionStore((s) => s.getActiveScopedData())
  const hasHubSession = useHubConnectionStore((s) => Boolean(s.getActiveProfile()?.hubId && s.getActiveSession()))
  const wsStatus = useHubConnectionStore((s) => s.wsStatus)
  const hubConnected = useHubConnectionStore(
    (s) => s.wsStatus === 'connected' && s.getActiveProfile()?.connectionState === 'connected'
  )
  const hubSyncing = useHubSyncing()
  const routes = useLocalRouteKeys()

  const lastSyncedAtMs = hubScope?.lastSyncedAtMs ?? null
  const source = resolveOverviewSource({
    isWeb: isPureWebBrowser(),
    hasHubSession,
    hubConnected,
    hubSyncing,
    wsStatus,
    lastSyncedAtMs,
    routeMappingReady: routes.current !== null
  })
  const usesHub = source === 'live' || source === 'syncing' || source === 'stale'

  const entries = useMemo(
    () => mergeWorkspaceBots({
      bots,
      accounts,
      hub: usesHub ? hubScope : null,
      localToRouteKey: routes.current ?? NO_ROUTES
    }),
    [bots, accounts, usesHub, hubScope, routes.current]
  )
  // Heartbeats only arrive with a sync. Until the next one lands, judge them as of the last sync:
  // against the current time, every desktop Bot would look disconnected right after reconnecting.
  const asOf = source !== 'live' && lastSyncedAtMs !== null ? lastSyncedAtMs : Date.now()

  return {
    source,
    known: usesHub || source === 'local',
    usesHub,
    counts: countWorkspaceBots(entries, usesHub ? hubScope?.nodes ?? [] : [], asOf),
    hubScope,
    hasHubSession,
    lastSyncedAtMs,
    latestRouteKeys: routes.latest,
    routesFailed: routes.failed,
    retryRoutes: routes.retry
  }
}
