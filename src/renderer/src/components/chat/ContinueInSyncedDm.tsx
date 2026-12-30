import { useEffect, useRef, useState } from 'react'
import { requiresMainSessionForDirectDm } from '@shared/hub/botAvailability'
import type { OpenShareEventDetail } from '@/components/chat/ShareConversationDialog'
import { Button } from '@/components/ui/Button'
import { resolveCanonicalLocalDmTarget } from '@/lib/botRouteMapping'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { useOverlayStore } from '@/lib/overlay'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { usePeerSelection } from '@/services/peerSelection'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'

/**
 * Tracks whether the user is still on this local chat while a request runs. Leaving it or opening
 * something on top, even for a moment, cancels the request's right to navigate for good.
 */
function watchLocalChat(botId: string, initialConversationId: string | null) {
  const scopeKey = useHubConnectionStore.getState().getActiveScopeKey()
  // A menu may still be closing when the button is pressed; only later ones count.
  let overlays = useOverlayStore.getState().count
  let here = true

  const check = () => {
    if (!here) return false
    const bots = useBotStore.getState()
    const hub = useHubConnectionStore.getState()
    const surface = useUnifiedSurfaceStore.getState()
    const peers = usePeerSelection.getState()
    const overlayCount = useOverlayStore.getState().count
    here =
      hub.getActiveScopeKey() === scopeKey &&
      (hub.getActiveScopedData()?.activeConversationId ?? null) === initialConversationId &&
      !hub.pendingPermalinkJump &&
      bots.selectedBotId === botId &&
      surface.activeSurface === 'bot' &&
      !(
        surface.hubOpsDrawer ||
        surface.newHubConversationOpen ||
        surface.contextInspectorOpen ||
        bots.settingsOpen ||
        bots.canvasOpen ||
        bots.liveRunsOpen ||
        bots.webSessionOpen ||
        bots.addBotOpen ||
        bots.onboardingOpen ||
        bots.paletteOpen ||
        peers.creatingRoom ||
        peers.pairingOpen ||
        peers.selectedRoomId ||
        peers.selectedPeerId ||
        overlayCount > overlays ||
        // Viewers that keep their state to themselves, such as an enlarged image.
        document.querySelector('[aria-modal="true"]:not([data-state="closed"])')
      )
    overlays = Math.min(overlays, overlayCount)
    return here
  }
  const onOpenShare = (event: Event) => {
    const target = (event as CustomEvent<OpenShareEventDetail | undefined>).detail?.botId
    if (!target || target === botId) here = false
  }
  const stops = [
    useBotStore,
    useHubConnectionStore,
    useUnifiedSurfaceStore,
    usePeerSelection,
    useOverlayStore
  ].map((store) => store.subscribe(() => void check()))
  window.addEventListener('bothub:open-share', onOpenShare)
  return {
    check,
    cancel: () => {
      here = false
      for (const stop of stops) stop()
      window.removeEventListener('bothub:open-share', onOpenShare)
    }
  }
}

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
  const cancelRef = useRef<(() => void) | null>(null)
  useEffect(() => () => cancelRef.current?.(), [])

  // Until the route and directory are known, "not synced" would be a guess.
  if (!scoped || !mappedBotRouteKey || (connected && !scoped.lastSyncedAtMs)) return null

  const matchedSyncedBot = scoped.bots.find(
    (b) =>
      b.routeKey === mappedBotRouteKey &&
      b.enabled &&
      b.route.accountId === scoped.accountId
  )
  const needsMainSessionAuth = Boolean(
    matchedSyncedBot &&
      requiresMainSessionForDirectDm(matchedSyncedBot.providerId) &&
      (!matchedSyncedBot.mainSessionDirectDmAuthorized ||
        matchedSyncedBot.visibilityScope !== 'owner_only')
  )
  const target = resolveCanonicalLocalDmTarget({
    mappedRouteKey: mappedBotRouteKey,
    hubAccountId: scoped.accountId,
    hubBots: scoped.bots,
    hubConnected: connected
  })

  const open = async () => {
    if (!target || opening) return
    cancelRef.current?.()
    const isHere = watchLocalChat(botId, scoped.activeConversationId ?? null)
    cancelRef.current = isHere.cancel
    setOpening(true)
    try {
      // On failure the store shows the reason and the user stays here.
      const res = await openDirectDm({
        targetRoute: target.route,
        targetRouteKey: target.routeKey,
        shouldActivate: isHere.check
      })
      if (res.ok && res.activated) {
        useUnifiedSurfaceStore.getState().setActiveSurface('hub-conversation')
      }
    } finally {
      isHere.cancel()
      setOpening(false)
    }
  }

  return (
    <div
      data-testid="continue-in-synced-dm"
      className="mx-auto mb-1.5 flex w-full max-w-[720px] flex-wrap items-center justify-between gap-2 text-[12px] text-ink-muted"
    >
      <span>
        {needsMainSessionAuth
          ? desktopCopy(
              '未开启主会话跨端直聊，当前消息仅保留在本机（不自动上传旧历史）',
              'Main-session cross-device direct DM is off; messages stay local only.'
            )
          : connected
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
            {needsMainSessionAuth
              ? desktopCopy('前往 Bot 详情开启', 'Enable in Bot details')
              : desktopCopy('设置同步', 'Set up sync')}
          </Button>
        )
      )}
    </div>
  )
}
