import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { useBotGroupLinksVersion } from '@/lib/botGroupLinks'
import { useBotPinsVersion } from '@/lib/botPins'
import { clearBotSettingsBaseline } from '@/lib/botSettingsBaseline'
import { setDirectoryBotAvatars } from '@/lib/hubBotAppearance'
import { useHubConversationPrefsVersion } from '@/lib/hubConversationPrefs'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useAccountSyncSettingsStore } from './accountSyncSettings'
import { syncBotGroups } from './botGroupSync'
import { syncBotPins } from './botPinSync'
import { syncLocalBotSettings } from './botSettingsSync'
import { BOT_GROUP_SYNC_CAPABILITY } from './hubClient'
import { localGrant, localRoutes } from './localNodeAccess'

/**
 * Controlled `AccountSyncController` (`RHEA-768 P1-3`).
 *
 * Safety invariants:
 * - Cross-device sync switch is persisted per `(hubId, accountId)` and defaults to `false`.
 * - NEVER silently publishes new local bots while disabled.
 * - NEVER performs startup diff-based batch deletion (protects existing 9 synced bots).
 * - When enabled, incrementally publishes newly added bots and syncs names and built-in avatars both
 *   ways (`botSettingsSync`, RHEA-791 1a); single-entry tombstones are issued ONLY when the user
 *   explicitly deletes a bot or switches its sub-account. Groups follow the same switch (`botGroupSync`).
 */
export function useLocalDirectory() {
  const scope = useHubConnectionStore(s => s.getActiveScopedData())
  const session = useHubConnectionStore(s => s.getActiveSession())
  const connected = useHubConnectionStore(s => s.wsStatus === 'connected' && s.getActiveProfile()?.connectionState === 'connected')
  const syncPref = useAccountSyncSettingsStore(s =>
    s.getPreference(scope?.hubId, scope?.accountId)
  )
  const migrateSyncedAccountDefault = useAccountSyncSettingsStore(s => s.migrateSyncedAccountDefault)
  const crossDeviceSyncEnabled = syncPref.crossDeviceSyncEnabled

  useLayoutEffect(() => {
    if (scope) setDirectoryBotAvatars(`${scope.hubId}::${scope.accountId}`, scope.bots)
  }, [scope?.hubId, scope?.accountId, scope?.bots])

  // Seamless upgrade (`RHEA-788`): accounts with existing synced desktop local bots automatically
  // upgrade `crossDeviceSyncEnabled` to `true` once (unless explicitly opted out), while keeping
  // `legacyHistoryMigrationEnabled` strictly `false` (zero default upload of old local DMs).
  useEffect(() => {
    if (!connected || !scope) return
    const hasExistingSyncedLocalBots = scope.bots.some(
      (b) => b.enabled && b.locality === 'desktop_local_node' && b.route.accountId === scope.accountId
    )
    if (hasExistingSyncedLocalBots) {
      migrateSyncedAccountDefault(scope.hubId, scope.accountId, true)
    }
  }, [connected, scope?.hubId, scope?.accountId, scope?.bots, migrateSyncedAccountDefault])

  // Track previously observed `(botId -> routeKey)` ONLY after an enabled steady-state snapshot,
  // so explicit local deletions or sub-account switches emit a single targeted tombstone.
  const trackedRoutesRef = useRef<{ scopeKey: string; map: Map<string, string> } | null>(null)

  // The main process owns the heartbeat timer. WS reconnects are not node registration events.
  const botsSignature = useMemo(() => JSON.stringify(scope?.bots), [scope?.bots])
  const groupsSignature = useMemo(() => JSON.stringify(scope?.botGroups), [scope?.botGroups])
  const policySignature = useMemo(() => JSON.stringify(scope?.policy), [scope?.policy])

  const signature = useBotStore(s => JSON.stringify(s.bots.map(b => {
    const g = localGrant(b, s.accounts[b.activeAccountId])
    return [g.botId, g.localAccountId, g.providerId, g.displayName, b.groupId, g.selectedAgentId ?? '', g.connectorState,
      b.avatarShape ?? '', b.avatarColor ?? '', b.avatarLocked ?? false]
  })))
  const groupSignature = useBotStore(s => JSON.stringify(s.groups))
  const groupLinksVersion = useBotGroupLinksVersion()
  const conversationPrefsVersion = useHubConversationPrefsVersion()
  const groupsRead = useHubConnectionStore(s => s.botGroupsReadFor !== null && s.botGroupsReadFor === s.getActiveScopeKey())

  // The socket can stay up while the server is marked offline because one read failed, or while
  // the post-reconnect fresh-directory barrier (`directoryRefreshPendingFor`) is still pending.
  const needsRead = useHubConnectionStore(s => {
    const profile = s.getActiveProfile()
    const activeScopeKey = s.getActiveScopeKey()
    return s.wsStatus === 'connected' && (
      profile?.connectionState === 'offline' ||
      (s.directoryRefreshPendingFor !== null && s.directoryRefreshPendingFor === activeScopeKey) ||
      (crossDeviceSyncEnabled && s.botGroupsReadFor !== activeScopeKey &&
        Boolean(profile?.capabilities?.includes(BOT_GROUP_SYNC_CAPABILITY)))
    )
  })

  // Syncing waits for a successful read. Connecting starts one, but if it fails or is overtaken by
  // another change, nothing else is certain to read again while the connection stays up.
  useEffect(() => {
    if (!needsRead) return
    let stopped = false
    let delay = 5_000
    let timer: ReturnType<typeof setTimeout>
    const retry = async () => {
      const hub = useHubConnectionStore.getState()
      // Starting another read would discard one that is still running.
      if (!hub.syncing) await hub.syncActiveHub({ quiet: true }).catch(() => undefined)
      if (stopped) return
      delay = Math.min(delay * 2, 60_000)
      timer = setTimeout(() => void retry(), delay)
    }
    timer = setTimeout(() => void retry(), delay)
    return () => { stopped = true; clearTimeout(timer) }
  }, [needsRead, scope?.hubId, scope?.accountId])

  // A new account has no policy, so also accept a finished sync. Before either, `scope.bots` is only
  // a placeholder and every local Bot would look unpublished.
  // RHEA-941 P1-E: Also wait for a fresh authoritative directory read after WS reconnect so
  // reconciliation never consumes a stale pre-disconnect snapshot.
  const directoryLoaded = Boolean(scope?.policy || scope?.lastSyncedAtMs)
  const directoryRefreshPending = useHubConnectionStore(
    s => s.directoryRefreshPendingFor !== null && s.directoryRefreshPendingFor === s.getActiveScopeKey()
  )

  useEffect(() => {
    if (!connected || !scope || !directoryLoaded || directoryRefreshPending || !session?.deviceId || !window.botark?.executionNode) return
    const scopeKey = `${scope.hubId}::${scope.accountId}`
    const reconcile = async () => {
      const hub = useHubConnectionStore.getState()
      const liveScope = hub.getActiveScopedData()
      if (!liveScope || hub.getActiveScopeKey() !== scopeKey || JSON.stringify(liveScope.bots) !== botsSignature) return
      const { bots, accounts } = useBotStore.getState()
      const grants = bots.map(b => localGrant(b, accounts[b.activeAccountId]))

      if (crossDeviceSyncEnabled) {
        const computed = await localRoutes(scope.hubId, scope.accountId, session.deviceId, grants)
        // Switched off meanwhile: the effect has already scheduled a pass for the new setting.
        if (!useAccountSyncSettingsStore.getState().getPreference(scope.hubId, scope.accountId).crossDeviceSyncEnabled) return
        const currentMap = new Map(computed.routes.map(r => [r.grant.botId, r.routeKey]))
        const prev = trackedRoutesRef.current
        if (prev && prev.scopeKey === scopeKey) {
          // Emit targeted single-entry tombstones ONLY for bots explicitly removed or switched
          // to a different sub-account (never from an empty startup list).
          for (const [prevBotId, prevRouteKey] of prev.map) {
            const nextRouteKey = currentMap.get(prevBotId)
            const stillRegistered = liveScope.bots.some(
              b => b.routeKey === prevRouteKey && b.locality === 'desktop_local_node' && b.route.accountId === scope.accountId
            )
            if (stillRegistered && nextRouteKey !== prevRouteKey) {
              void hub.changeLocalGrant({ kind: 'tombstone', routeKey: prevRouteKey }).catch(() => undefined)
            }
          }
        }
        if (bots.length > 0) {
          trackedRoutesRef.current = { scopeKey, map: currentMap }
        }

        const existingKeys = new Set(
          liveScope.bots
            .filter(b => b.locality === 'desktop_local_node' && b.route.accountId === scope.accountId)
            .map(b => b.routeKey)
        )
        const unpublished = computed.routes.filter(r => !existingKeys.has(r.routeKey))
        if (unpublished.length > 0) {
          // The Hub entry starts over, so an earlier agreed value no longer says anything about it.
          clearBotSettingsBaseline(scopeKey, unpublished.map(r => r.routeKey))
          await hub.changeLocalGrant({ kind: 'publish', grants: unpublished.map(r => r.grant) }).catch(() => undefined)
          return
        }
      }

      // Connector state only: names and avatars go through the three-way comparison below.
      await hub.changeLocalGrant({ kind: 'reconcile', grants, syncMetadata: false }).catch(() => {
        // A concurrent grant or failed node heartbeat is retried on the next snapshot.
      })
      if (crossDeviceSyncEnabled) {
        await syncLocalBotSettings(session.deviceId)
        await syncBotGroups(session.deviceId)
      }
    }
    const timer = setTimeout(() => void reconcile(), 250)
    const retry = setInterval(() => void reconcile(), 30_000)
    return () => { clearTimeout(timer); clearInterval(retry) }
  }, [botsSignature, groupsSignature, policySignature, directoryLoaded, directoryRefreshPending, scope?.hubId, scope?.accountId, session?.deviceId, signature, groupSignature, groupLinksVersion, conversationPrefsVersion, groupsRead, connected, crossDeviceSyncEnabled])

  // Bot pins. Also repeated, since a write that failed leaves nothing that would start another pass.
  const chatPins = JSON.stringify(scope?.previews.filter(p => p.kind === 'dm').map(p => [p.conversationId, p.pinned]))
  const botPins = useBotStore(s => JSON.stringify(s.bots.map(b => [b.id, b.pinned, b.pinOnAccount])))
  const pinsVersion = useBotPinsVersion()
  useEffect(() => {
    if (!connected || !directoryLoaded || !groupsRead || !crossDeviceSyncEnabled || !session?.deviceId || !window.botark?.executionNode) return
    const { deviceId } = session
    const timer = setTimeout(() => void syncBotPins(deviceId), 250)
    const retry = setInterval(() => void syncBotPins(deviceId), 30_000)
    return () => { clearTimeout(timer); clearInterval(retry) }
  }, [botsSignature, scope?.hubId, scope?.accountId, chatPins, botPins, pinsVersion, directoryLoaded, groupsRead, session?.deviceId, connected, crossDeviceSyncEnabled])

  // The web has no local Bots; it only uploads groups its conversations already used.
  useEffect(() => {
    if (!connected || !directoryLoaded || !groupsRead || !crossDeviceSyncEnabled || !session?.deviceId || window.botark?.executionNode) return
    const timer = setTimeout(() => void syncBotGroups(session.deviceId), 250)
    return () => clearTimeout(timer)
  }, [botsSignature, groupsSignature, directoryLoaded, groupsRead, groupLinksVersion, conversationPrefsVersion, session?.deviceId, connected, crossDeviceSyncEnabled])

  useEffect(() => {
    if (!scope?.nodes.length || !connected) return
    const expires = scope.nodes.filter(n => n.status === 'online').map(n => n.lastHeartbeatAtMs + 90001)
      .filter(at => at > Date.now())
    if (!expires.length) return
    const timer = setTimeout(() => {
      const hub = useHubConnectionStore.getState()
      const key = hub.getActiveScopeKey()
      const live = hub.getActiveScopedData()
      if (!key || !live || live.nodes !== scope.nodes) return
      // Invalidate memoized candidates even if the network refresh fails.
      useHubConnectionStore.setState({ scopedData: { ...hub.scopedData, [key]: { ...live, nodes: [...live.nodes] } } })
      void hub.refreshNodes()
    }, Math.max(1, Math.min(...expires) - Date.now()))
    return () => clearTimeout(timer)
  }, [scope?.nodes, connected])
}
