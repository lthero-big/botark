import { useState } from 'react'
import { Button } from '@/components/ui/Button'
import { resolveCanonicalDmNavigationOutcome, resolveCanonicalLocalDmTarget } from '@/lib/botRouteMapping'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { usePeerSelection } from '@/services/peerSelection'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'

/**
 * Leads a local Grok chat to its synced DM, the only place where the Hub can consult friends.
 * Renders nothing for people who do not use a Hub.
 */
export function ContinueInSyncedDm({
  botId,
  mappedBotRouteKey
}: {
  readonly botId: string
  readonly mappedBotRouteKey: string | null
}) {
  useDesktopLocale()
  const scoped = useHubConnectionStore((s) => s.getActiveScopedData())
  const connected = useHubConnectionStore(
    (s) => s.wsStatus === 'connected' && s.getActiveProfile()?.connectionState === 'connected'
  )
  const openDirectDm = useHubConnectionStore((s) => s.openDirectDm)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const [opening, setOpening] = useState(false)

  // Until the route and directory are known, "not synced" would be a guess.
  if (!scoped || !mappedBotRouteKey || (connected && !scoped.lastSyncedAtMs)) return null

  const target = resolveCanonicalLocalDmTarget({
    mappedRouteKey: mappedBotRouteKey,
    hubAccountId: scoped.accountId,
    hubBots: scoped.bots,
    hubConnected: connected
  })

  const open = async () => {
    if (!target || opening) return
    const expectedScopeKey = useHubConnectionStore.getState().getActiveScopeKey()
    const initialHubConvId = scoped.activeConversationId ?? null
    setOpening(true)
    try {
      // On failure the store shows the reason and the user stays here.
      const res = await openDirectDm({ targetRoute: target.route, targetRouteKey: target.routeKey })
      const bots = useBotStore.getState()
      const hub = useHubConnectionStore.getState()
      const peers = usePeerSelection.getState()
      const outcome = resolveCanonicalDmNavigationOutcome({
        ok: res.ok,
        mounted: true,
        isLatestRequest: true,
        expectedScopeKey,
        currentScopeKey: hub.getActiveScopeKey(),
        expectedLocalBotId: botId,
        currentLocalBotId: bots.selectedBotId,
        initialHubConvId,
        currentHubConvId: hub.getActiveScopedData()?.activeConversationId ?? null,
        hasOtherInFlightOpen: hub.openingDirectDm,
        overlayActive:
          bots.settingsOpen ||
          bots.canvasOpen ||
          bots.liveRunsOpen ||
          bots.webSessionOpen ||
          peers.creatingRoom ||
          Boolean(peers.selectedRoomId) ||
          Boolean(peers.selectedPeerId)
      })
      if (outcome === 'hub-conversation') {
        useUnifiedSurfaceStore.getState().setActiveSurface('hub-conversation')
      }
    } finally {
      setOpening(false)
    }
  }

  return (
    <div
      data-testid="continue-in-synced-dm"
      className="mx-auto mb-1.5 flex w-full max-w-[720px] flex-wrap items-center justify-between gap-2 text-[12px] text-ink-muted"
    >
      <span>
        {connected
          ? desktopCopy('此对话不会同步到其他设备', 'This chat does not sync to your other devices')
          : desktopCopy(
              '此对话不会同步到其他设备，连接 Hub 后可在同步会话中继续',
              'This chat does not sync to your other devices. Connect to the Hub to continue in the synced chat.'
            )}
      </span>
      {target ? (
        <Button size="sm" variant="secondary" disabled={opening} onClick={() => void open()}>
          {opening
            ? desktopCopy('正在打开…', 'Opening…')
            : desktopCopy('在同步会话中继续', 'Continue in synced chat')}
        </Button>
      ) : (
        connected && (
          <Button size="sm" variant="secondary" onClick={() => setSettingsOpen(true, 'bot-connections')}>
            {desktopCopy('设置同步', 'Set up sync')}
          </Button>
        )
      )}
    </div>
  )
}
