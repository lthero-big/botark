import { buildLocalRouteMapping, resolveCanonicalLocalDmTarget } from '@/lib/botRouteMapping'
import { usePeerSelection } from '@/services/peerSelection'
import { useBotStore } from '@/store/botStore'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'

let latestRequest = 0

/** The DM the App opened on its own last, so that it does so once and not again after a failure. */
let promoted: string | null = null

type DmTarget = NonNullable<ReturnType<typeof resolveCanonicalLocalDmTarget>>

const promotionKey = (botId: string, target: DmTarget) =>
  JSON.stringify([useHubConnectionStore.getState().getActiveScopeKey(), botId, target.routeKey])

/** The page over the conversation, or `null`. Closing it leads back to where the user was. */
function openPage(): string | null {
  const bots = useBotStore.getState()
  if (bots.settingsOpen) return `settings:${bots.settingsTab}`
  if (bots.canvasOpen) return 'canvas'
  if (bots.liveRunsOpen) return 'live-runs'
  return bots.webSessionOpen ? `web:${bots.webSessionTargetUrl ?? ''}` : null
}

/** Where the user is. A request that has to wait may only navigate while this stays the same. */
function location() {
  const hub = useHubConnectionStore.getState()
  const peers = usePeerSelection.getState()
  return {
    scope: hub.getActiveScopeKey(),
    conversation: hub.getActiveScopedData()?.activeConversationId ?? null,
    permalink: hub.pendingPermalinkJump,
    bot: useBotStore.getState().selectedBotId,
    surface: useUnifiedSurfaceStore.getState().activeSurface,
    room: peers.selectedRoomId,
    peer: peers.selectedPeerId,
    creatingRoom: peers.creatingRoom
  }
}

function stillAt(before: ReturnType<typeof location>): boolean {
  const now = location()
  return (Object.keys(before) as (keyof typeof before)[]).every((key) => now[key] === before[key])
}

/** `selectBot` brings back the web view the Bot last had, which would cover the chat. */
function selectWithoutWebView(botId: string): void {
  useBotStore.getState().selectBot(botId)
  const { webSessionOpen, closeWebSession } = useBotStore.getState()
  if (webSessionOpen) closeWebSession()
}

function openLocalChat(botId: string): void {
  useUnifiedSurfaceStore.getState().setActiveSurface('bot')
  selectWithoutWebView(botId)
}

/** Shows a local chat for the sake of its own messages, and stays there although a synced DM exists. */
export function openLocalMessages(botId: string): void {
  latestRequest++
  selectWithoutWebView(botId)
  useUnifiedSurfaceStore.getState().stayInLocalChat(botId)
}

/**
 * Opens the synced DM of the selected Bot. The DM only becomes the active conversation if the user
 * is still waiting for it once it has loaded. Resolves to whether the Bot's chat is what they see.
 */
async function openSyncedDm(botId: string, target: DmTarget): Promise<boolean> {
  const key = promotionKey(botId, target)
  const request = ++latestRequest
  const hub = useHubConnectionStore.getState()
  useUnifiedSurfaceStore.getState().setActiveSurface('hub-conversation')
  const start = location()
  const waiting = () => request === latestRequest && stillAt(start)

  const res = await hub.openDirectDm({
    targetRoute: target.route,
    targetRouteKey: target.routeKey,
    shouldActivate: () => waiting() && !openPage()
  })
  if (res.ok && res.activated) return true
  if (!waiting()) return false
  if (openPage()) {
    // Keep the page. The App opens the DM once it is closed.
    promoted = null
    useUnifiedSurfaceStore.getState().setActiveSurface('bot')
    return false
  }
  promoted = key
  openLocalChat(botId)
  return true
}

/** Lets the App open the DM of a Bot again, for instance after the Hub was away. */
export function resetPromotion(): void {
  promoted = null
}

/** Moves the local chat on screen to its synced DM, once for each Bot and account. */
export function promoteLocalBot(botId: string, target: DmTarget): void {
  const key = promotionKey(botId, target)
  if (promoted === key) return
  promoted = key
  void openSyncedDm(botId, target)
}

function hubConnected(): boolean {
  const hub = useHubConnectionStore.getState()
  return hub.wsStatus === 'connected' && hub.getActiveProfile()?.connectionState === 'connected'
}

async function findRouteKey(botId: string): Promise<string | undefined> {
  const hub = useHubConnectionStore.getState()
  const scope = hub.getActiveScopedData()
  const deviceId = hub.getActiveSession()?.deviceId
  if (!scope || !deviceId) return undefined
  const { bots, accounts } = useBotStore.getState()
  const bot = bots.filter((b) => b.id === botId)
  const mapping = await buildLocalRouteMapping(scope.hubId, scope.accountId, deviceId, bot, accounts)
  return mapping.localBotIdToRouteKey.get(botId)
}

/**
 * Opens a local Bot the same way from the sidebar, the command palette and system notifications.
 *
 * Single-source-of-truth canonical DM (`RHEA-788`): whenever the Hub is connected and the Bot is
 * synced in the current account's directory on a direct-DM supported platform, this opens its one
 * Hub DM. Otherwise it opens the local chat. `knownRouteKey` saves callers that already have the
 * mapping from computing it again. Resolves to whether the Bot's chat is what the user ended up on.
 */
export async function openLocalBot(botId: string, knownRouteKey?: string): Promise<boolean> {
  const request = ++latestRequest
  let routeKey = knownRouteKey
  if (!routeKey && hubConnected()) {
    const before = location()
    const page = openPage()
    routeKey = await findRouteKey(botId).catch(() => undefined)
    // The user went somewhere else in the meantime. Only closing the page is no new destination.
    const now = openPage()
    if (request !== latestRequest || !stillAt(before) || (now && now !== page)) {
      return false
    }
  }

  const hub = useHubConnectionStore.getState()
  const scope = hub.getActiveScopedData()
  const target = resolveCanonicalLocalDmTarget({
    mappedRouteKey: routeKey,
    hubAccountId: scope?.accountId,
    hubBots: scope?.bots,
    hubConnected: hubConnected()
  })
  if (!target || !scope) {
    openLocalChat(botId)
    return true
  }

  usePeerSelection.getState().clear()
  useBotStore.setState({
    selectedBotId: botId,
    settingsOpen: false,
    canvasOpen: false,
    liveRunsOpen: false,
    webSessionOpen: false,
    webSessionTargetUrl: null
  })
  return openSyncedDm(botId, target)
}
