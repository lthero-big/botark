import { useLocalDirectory } from '@/services/useLocalDirectory'
import { buildLocalRouteMapping, resolveCanonicalDmNavigationOutcome, resolveCanonicalLocalDmTarget, resolveLocalBotForHubRoute } from '@/lib/botRouteMapping'
import { buildBotRouteKey } from '@shared/richMessage'
import { mountWebE2eHarness } from './lib/webE2eHarnessGate'
import { desktopCopy } from '@/lib/desktopCopy'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ShieldAlert, X } from 'lucide-react'
import {
  clearPendingPermalinkRedirect,
  consumePendingPermalinkRedirect,
  matchPermalinkProfile,
  parseMessagePermalink,
  readPendingPermalinkRedirect,
  sanitizePostLoginRedirect,
  savePendingPermalinkRedirect,
  type ParsedMessagePermalink
} from '@shared/hub/messagePermalink'
import { adapterRegistry } from '@adapters/registry'
import type { PlatformId } from '@adapters/types'
import { ChatArea } from '@/components/chat/ChatArea'
import { AppShell } from '@/components/layout/AppShell'
import { hasSeenOnboarding } from '@/components/onboarding/onboardingState'
import { PeerDmView } from '@/components/peers/PeerDmView'
import { PeerRoomView } from '@/components/peers/PeerRoomView'
import { PeerPairingDialog } from '@/components/peers/PeerPairingDialog'
import { Sidebar } from '@/components/sidebar/Sidebar'
import { usePeerSelection } from '@/services/peerSelection'
import { ErrorBoundary } from '@/components/ui/ErrorBoundary'
import { UpdateBanner } from '@/components/update/UpdateBanner'
import { ToastHost } from '@/components/ui/ToastHost'
import { openSettingsFromMenu, useGlobalShortcuts } from '@/lib/shortcuts'
import { getBridge, isElectron } from '@/lib/bridge'
import { isKnownPlatformId } from '@/lib/platformCapabilities'
import { resolveDmPrimaryBotRoute, resolveLiveBotDisplayName } from '@/lib/botDisplayName'
import { HubConversationInspector } from '@/components/hub-client/HubConversationInspector'
import { HubNewConversationDialog, HubOpsDrawer } from '@/components/hub-client/HubOpsDrawer'
import { LunaChatPane } from '@/components/hub-client/LunaChatPane'
import { InviteActivationView } from '@/components/hub-client/auth'
import { extractInviteTokenFromPath } from '@/services/hubAdminClient'
import { detectSameOriginServerUrl } from '@/services/hubClient'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { startMcpAutoStart } from '@/services/mcpAutoStart'
import { useRooms } from '@/rooms/roomStore'
import { applySlackConnection } from '@/rooms/slackRooms'
import { startAdapterBridge } from '@/services/adapterBridge'
import { startDesktopNotifications } from '@/services/desktopNotifications'
import { acquireDesktopLiveRunsSync } from '@/services/desktopLiveRunsSync'
import { startDispatchRuntimeBridge } from '@/services/dispatchRuntimeBridge'
import { startMobileSyncBridge } from '@/services/mobileSyncBridge'
import { startSchedulesBridge } from '@/services/schedulesBridge'
import { startOutboxBridge } from '@/services/outboxBridge'
import { startPromptTemplatesBridge } from '@/services/promptTemplatesBridge'
import { startTurnWatch } from '@/services/turnWatch'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import { startPrefsSync, usePrefsStore } from '@/store/prefsStore'
import { usePromptStore } from '@/store/promptStore'
import type { Bot, BotAccount } from '@/types'

const PromptLibraryDialog = lazy(() => import('@/components/chat/PromptLibraryDialog').then(({ PromptLibraryDialog }) => ({ default: PromptLibraryDialog })))
const SettingsView = lazy(() => import('@/components/settings/SettingsView').then(({ SettingsView }) => ({ default: SettingsView })))
const RoomView = lazy(() => import('@/rooms/RoomView').then(({ RoomView }) => ({ default: RoomView })))
const RoomInspectorPanel = lazy(() =>
  import('@/rooms/RoomInspectorPanel').then(({ RoomInspectorPanel }) => ({ default: RoomInspectorPanel }))
)
const InfoPanel = lazy(() => import('@/components/info/InfoPanel').then(({ InfoPanel }) => ({ default: InfoPanel })))
const PeerRoomInspectorPanel = lazy(() =>
  import('@/components/peers/PeerRoomInspectorPanel').then(({ PeerRoomInspectorPanel }) => ({ default: PeerRoomInspectorPanel }))
)
const WorkspaceCanvas = lazy(() => import('@/components/canvas/WorkspaceCanvas').then(({ WorkspaceCanvas }) => ({ default: WorkspaceCanvas })))
const LiveRunsOverviewPanel = lazy(() =>
  import('@/components/workspace/LiveRunsOverviewPanel').then(({ LiveRunsOverviewPanel }) => ({ default: LiveRunsOverviewPanel }))
)
const AddBotDialog = lazy(() => import('@/components/add-bot/AddBotDialog').then(({ AddBotDialog }) => ({ default: AddBotDialog })))
const OnboardingDialog = lazy(() =>
  import('@/components/onboarding/OnboardingGuide').then(({ OnboardingDialog }) => ({ default: OnboardingDialog }))
)
const CommandPalette = lazy(() =>
  import('@/components/palette/CommandPalette').then(({ CommandPalette }) => ({ default: CommandPalette }))
)

function OnDemandMount({ open, children }: { open: boolean; children: ReactNode }) {
  const [hasOpened, setHasOpened] = useState(open)
  useEffect(() => {
    if (open) setHasOpened(true)
  }, [open])

  // Keep Radix mounted after the first open so it can animate out and restore focus.
  return open || hasOpened ? <Suspense fallback={null}>{children}</Suspense> : null
}

export default function App() {
  useLocalDirectory()
  usePrefsStore((s) => s.locale)
  const settingsOpen = useBotStore((s) => s.settingsOpen)
  const canvasOpen = useBotStore((s) => s.canvasOpen)
  const liveRunsOpen = useBotStore((s) => s.liveRunsOpen)
  const webSessionOpen = useBotStore((s) => s.webSessionOpen)
  const addBotOpen = useBotStore((s) => s.addBotOpen)
  const onboardingOpen = useBotStore((s) => s.onboardingOpen)
  const libraryOpen = usePromptStore((s) => s.libraryOpen)
  const paletteOpen = useBotStore((s) => s.paletteOpen)
  const selectedBotId = useBotStore((s) => s.selectedBotId)
  const bots = useBotStore((s) => s.bots)
  const infoPanelOpen = useBotStore((s) => s.infoPanelOpen)
  const toggleInfoPanel = useBotStore((s) => s.toggleInfoPanel)
  const selectedPeerId = usePeerSelection((s) => s.selectedPeerId)
  const selectedPeerRoomId = usePeerSelection((s) => s.selectedRoomId)
  const creatingPeerRoom = usePeerSelection((s) => s.creatingRoom)
  const pairingOpen = usePeerSelection((s) => s.pairingOpen)
  const activeRoom = useRooms((s) => s.rooms.find((r) => r.id === selectedBotId))
  const roomSelected = selectedBotId === 'room-create' || Boolean(activeRoom)
  const peerRoomSelected = Boolean(selectedPeerRoomId && !selectedPeerId && !creatingPeerRoom)
  const setAddBotOpen = useBotStore((s) => s.setAddBotOpen)

  // Unified Central Hub sync state (synchronization layer inside the single BotArk AppShell)
  const activeSurface = useUnifiedSurfaceStore((s) => s.activeSurface)
  const setActiveSurface = useUnifiedSurfaceStore((s) => s.setActiveSurface)
  const openHubOpsDrawer = useUnifiedSurfaceStore((s) => s.openHubOpsDrawer)
  const hubProfiles = useHubConnectionStore((s) => s.profiles)
  const activeHubProfileId = useHubConnectionStore((s) => s.activeProfileId)
  const activeHubAccountId = useHubConnectionStore((s) => s.activeAccountId)
  const hubScopedData = useHubConnectionStore((s) => s.scopedData)
  const wsStatus = useHubConnectionStore((s) => s.wsStatus)
  const openingDirectDm = useHubConnectionStore((s) => s.openingDirectDm)
  const wsLastRevokeReason = useHubConnectionStore((s) => s.wsLastRevokeReason)
  const loginUndeleted = useHubConnectionStore((s) =>
    Boolean(s.profiles.find((p) => p.id === s.activeProfileId)?.undeletedLogins?.length))
  const hubNotice = useHubConnectionStore((s) => s.notice)
  const pendingPermalinkJump = useHubConnectionStore((s) => s.pendingPermalinkJump)
  const ambiguousPermalinkPrompt = useHubConnectionStore((s) => s.ambiguousPermalinkPrompt)
  const setAmbiguousPermalinkPrompt = useHubConnectionStore((s) => s.setAmbiguousPermalinkPrompt)
  const setPendingPermalinkJump = useHubConnectionStore((s) => s.setPendingPermalinkJump)
  const loadMessageContext = useHubConnectionStore((s) => s.loadMessageContext)
  const requestSwitchTarget = useHubConnectionStore((s) => s.requestSwitchTarget)
  const showHubNotice = useHubConnectionStore((s) => s.showNotice)
  const syncActiveHub = useHubConnectionStore((s) => s.syncActiveHub)
  const connectActiveWs = useHubConnectionStore((s) => s.connectActiveWs)
  const clearHubNotice = useHubConnectionStore((s) => s.clearNotice)

  const activeHubProfile = useMemo(
    () => hubProfiles.find((p) => p.id === activeHubProfileId) ?? null,
    [hubProfiles, activeHubProfileId]
  )
  const activeHubSession = useMemo(
    () => activeHubProfile?.accounts.find((a) => a.accountId === activeHubAccountId) ?? null,
    [activeHubProfile, activeHubAccountId]
  )
  const activeHubScope = useMemo(() => {
    if (!activeHubProfile?.hubId || !activeHubSession) return null
    return hubScopedData[`${activeHubProfile.hubId}::${activeHubSession.accountId}`] ?? null
  }, [activeHubProfile, activeHubSession, hubScopedData])

  const activeHubConvId = activeHubScope?.activeConversationId ?? null
  const activeHubConv = activeHubConvId ? activeHubScope?.conversationsById[activeHubConvId] : undefined
  const activeHubPreview = activeHubScope?.previews.find((p) => p.conversationId === activeHubConvId)
  const activeHubConvKind = activeHubConv?.kind ?? activeHubPreview?.kind

  const accounts = useBotStore((s) => s.accounts)
  const [localBotIdToRouteKey, setLocalBotIdToRouteKey] = useState<ReadonlyMap<string, string>>(new Map())
  const [routeKeyToLocalBotId, setRouteKeyToLocalBotId] = useState<ReadonlyMap<string, string>>(new Map())
  useEffect(() => {
    if (!activeHubProfile?.hubId || !activeHubSession?.accountId || !activeHubSession?.deviceId) {
      setLocalBotIdToRouteKey(new Map())
      setRouteKeyToLocalBotId(new Map())
      return
    }
    let cancelled = false
    void buildLocalRouteMapping(
      activeHubProfile.hubId,
      activeHubSession.accountId,
      activeHubSession.deviceId,
      bots,
      accounts
    ).then((res) => {
      if (!cancelled) {
        setLocalBotIdToRouteKey(res.localBotIdToRouteKey)
        setRouteKeyToLocalBotId(res.routeKeyToLocalBotId)
      }
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [activeHubProfile?.hubId, activeHubSession?.accountId, activeHubSession?.deviceId, bots, accounts])

  // Startup restore & WS reconnect promotion (`RHEA-788`):
  // When Mac restores a previously selected local Bot (or Hub WS reconnects after directory alignment)
  // and that Bot is synced in the current account's Hub directory on a direct-DM supported platform
  // (`grok`, `meta-muse`, `gemini-web`), seamlessly switch into the single canonical Hub DM view
  // so new messages never fork into legacy local provider sessions (`legacyLocalMessages`).
  const hubConnected =
    wsStatus === 'connected' && activeHubProfile?.connectionState === 'connected'
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const promotionSeqRef = useRef(0)
  const lastPromotedCanonicalKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (!hubConnected || !activeHubScope) {
      lastPromotedCanonicalKeyRef.current = null
      return
    }
    if (
      activeSurface !== 'bot' ||
      settingsOpen ||
      canvasOpen ||
      liveRunsOpen ||
      webSessionOpen ||
      creatingPeerRoom ||
      Boolean(selectedPeerRoomId) ||
      Boolean(selectedPeerId) ||
      roomSelected ||
      Boolean(pendingPermalinkJump) ||
      !selectedBotId
    ) {
      return
    }
    const localBot = bots.find((b) => b.id === selectedBotId)
    if (!localBot) return
    const mappedRouteKey = localBotIdToRouteKey.get(localBot.id)
    const canonicalTarget = resolveCanonicalLocalDmTarget({
      mappedRouteKey,
      hubAccountId: activeHubScope.accountId,
      hubBots: activeHubScope.bots,
      hubConnected
    })
    if (!canonicalTarget) return
    const scopeKey = `${activeHubScope.hubId}::${activeHubScope.accountId}`
    const promotionKey = `${scopeKey}::${localBot.id}::${canonicalTarget.routeKey}`
    if (lastPromotedCanonicalKeyRef.current === promotionKey) return
    lastPromotedCanonicalKeyRef.current = promotionKey

    const reqSeq = ++promotionSeqRef.current
    const expectedBotId = localBot.id
    const initialHubConvId = activeHubScope.activeConversationId ?? null
    setActiveSurface('hub-conversation')
    void useHubConnectionStore
      .getState()
      .openDirectDm({
        targetRoute: canonicalTarget.route,
        targetRouteKey: canonicalTarget.routeKey
      })
      .then((res) => {
        const curBot = useBotStore.getState()
        const curHub = useHubConnectionStore.getState()
        const curPeer = usePeerSelection.getState()
        const overlayActive =
          curBot.settingsOpen ||
          curBot.canvasOpen ||
          curBot.liveRunsOpen ||
          curBot.webSessionOpen ||
          curPeer.creatingRoom ||
          Boolean(curPeer.selectedRoomId) ||
          Boolean(curPeer.selectedPeerId)
        const outcome = resolveCanonicalDmNavigationOutcome({
          ok: res.ok,
          mounted: mountedRef.current,
          isLatestRequest: promotionSeqRef.current === reqSeq,
          expectedScopeKey: scopeKey,
          currentScopeKey: curHub.getActiveScopeKey(),
          expectedLocalBotId: expectedBotId,
          currentLocalBotId: curBot.selectedBotId,
          initialHubConvId,
          currentHubConvId: curHub.getActiveScopedData()?.activeConversationId ?? null,
          hasOtherInFlightOpen: curHub.openingDirectDm,
          overlayActive
        })
        if (outcome === 'hub-conversation') {
          useUnifiedSurfaceStore.getState().setActiveSurface('hub-conversation')
        } else if (outcome === 'bot') {
          useUnifiedSurfaceStore.getState().setActiveSurface('bot')
        }
      })
  }, [
    hubConnected,
    activeHubScope,
    activeSurface,
    settingsOpen,
    canvasOpen,
    liveRunsOpen,
    webSessionOpen,
    creatingPeerRoom,
    selectedPeerRoomId,
    selectedPeerId,
    roomSelected,
    pendingPermalinkJump,
    selectedBotId,
    bots,
    localBotIdToRouteKey,
    setActiveSurface
  ])

  // When a Hub DM Bot is open, resolve a real Bot descriptor deterministically via
  // `localBotId ↔ routeKey` mapping (NEVER falling back to `displayName` matching — RHEA-768 P0-4).
  const hubDmBotOverride = useMemo<{ bot: Bot; account: BotAccount; routeKey?: string } | null>(() => {
    if (activeSurface !== 'hub-conversation' || activeHubConvKind !== 'dm' || !activeHubScope || !activeHubConvId) {
      return null
    }
    const botParticipant = activeHubConv?.participants.find((p) => p.kind === 'bot')
    const targetRoute =
      botParticipant?.route ??
      resolveDmPrimaryBotRoute(activeHubScope, activeHubPreview, activeHubConv)
    const targetRouteKey = targetRoute ? buildBotRouteKey(targetRoute) : undefined
    const providerId: PlatformId = isKnownPlatformId(targetRoute?.providerId)
      ? targetRoute.providerId
      : isKnownPlatformId(botParticipant?.platformId)
        ? botParticipant.platformId
        : 'grok'
    const dirBot = targetRouteKey
      ? activeHubScope.bots.find((b) => b.routeKey === targetRouteKey || buildBotRouteKey(b.route) === targetRouteKey)
      : undefined
    const botId = targetRoute?.botId ?? dirBot?.route.botId ?? `hub-dm-${activeHubConvId}`
    const accountId =
      targetRoute?.accountId ??
      dirBot?.route.accountId ??
      activeHubSession?.accountId ??
      `hub-acc-${activeHubConvId}`

    const existingLocal = resolveLocalBotForHubRoute(targetRouteKey, bots, routeKeyToLocalBotId)
    if (existingLocal) {
      const acc = accounts[existingLocal.activeAccountId]
      if (acc) return { bot: existingLocal, account: acc }
    }

    const account: BotAccount = {
      id: accountId,
      platformId: providerId,
      displayName: botParticipant?.accountAlias ?? dirBot?.accountAlias ?? accountId,
      handle: botParticipant?.accountAlias ?? accountId,
      status:
        dirBot?.onlineStatus === 'offline'
          ? 'offline'
          : dirBot?.onlineStatus === 'busy'
            ? 'busy'
            : 'online'
    }
    const fallbackName = botParticipant?.displayName ?? activeHubConv?.title ?? activeHubPreview?.title ?? providerId
    const bot: Bot = {
      id: botId,
      name: resolveLiveBotDisplayName(activeHubScope, targetRoute, fallbackName),
      emoji: '',
      description: '',
      platformId: providerId,
      groupId: 'g-work',
      accountIds: [accountId],
      activeAccountId: accountId,
      memory: [],
      notes: '',
      createdAt: activeHubConv?.createdAtMs ?? Date.now(),
      unread: activeHubPreview?.unreadCount ?? 0
    }
    return { bot, account, routeKey: targetRouteKey ?? dirBot?.routeKey }
  }, [activeSurface, activeHubConvKind, activeHubScope, activeHubConvId, activeHubConv, activeHubPreview, activeHubSession, bots, accounts, routeKeyToLocalBotId])

  const hubConversationSelected =
    activeSurface === 'hub-conversation' && Boolean(activeHubScope && activeHubConvId)
  const localBotSelected =
    activeSurface === 'bot' && bots.some((b) => b.id === selectedBotId)

  // If no local bot is selected yet and Hub synced conversations exist in Web mode,
  // keep the unified Workspace Overview accessible while letting users click any conversation.
  const showWorkspaceDefault =
    !settingsOpen &&
    !liveRunsOpen &&
    !canvasOpen &&
    !creatingPeerRoom &&
    !selectedPeerRoomId &&
    !selectedPeerId &&
    !roomSelected &&
    !hubConversationSelected &&
    !localBotSelected

  // Collapsible context-sensitive right panel (Codex-style toggle via top button or Cmd/Ctrl+I)
  const infoOpen =
    !settingsOpen &&
    !canvasOpen &&
    !liveRunsOpen &&
    !showWorkspaceDefault &&
    infoPanelOpen &&
    (localBotSelected || Boolean(activeRoom) || peerRoomSelected || hubConversationSelected)

  // Auto-sync + live WS when reopening browser or desktop with a paired Hub session.
  // In Electron desktop mode, await safeStorage vault hydration BEFORE issuing any Hub API/WS call.
  useEffect(() => {
    if (!activeHubProfile?.hubId || !activeHubSession) return
    if (
      activeHubProfile.connectionState === 'offline' ||
      activeHubProfile.connectionState === 'revoked' ||
      activeHubSession.mustChangePassword ||
      activeHubSession.user?.mustChangePassword
    ) {
      return
    }
    let canceled = false
    void useHubConnectionStore
      .getState()
      .hydrateDesktopVault()
      .then(() => {
        if (canceled) return
        return syncActiveHub().then(() => {
          if (canceled) return
          const convId =
            useHubConnectionStore.getState().getActiveScopedData()?.activeConversationId ?? undefined
          return connectActiveWs(convId)
        })
      })
    return () => {
      canceled = true
    }
  }, [activeHubProfile?.id, activeHubSession?.accountId, syncActiveHub, connectActiveWs])

  // If the Hub session is disconnected/revoked while viewing a Hub conversation, cleanly return to bot/workspace surface
  useEffect(() => {
    if (
      activeSurface === 'hub-conversation' &&
      !pendingPermalinkJump &&
      !openingDirectDm &&
      (!activeHubScope || !activeHubConvId)
    ) {
      setActiveSurface('bot')
    }
  }, [activeSurface, pendingPermalinkJump, openingDirectDm, activeHubScope, activeHubConvId, setActiveSurface])

  const closeHubOpsDrawer = useUnifiedSurfaceStore((s) => s.closeHubOpsDrawer)
  const handledInitialPermalinkRef = useRef<string | null>(null)

  const executeMatchedPermalink = useCallback(
    async (
      targetProfileId: string,
      target: ParsedMessagePermalink,
      updateBrowserHistory = true
    ) => {
      const st = useHubConnectionStore.getState()
      const matchedProfile = st.profiles.find((p) => p.id === targetProfileId)
      if (!matchedProfile) return

      const session =
        (st.activeProfileId === matchedProfile.id
          ? matchedProfile.accounts.find((a) => a.accountId === st.activeAccountId)
          : null) ?? matchedProfile.accounts[0] ?? null

      if (
        !session ||
        matchedProfile.connectionState === 'revoked' ||
        session.mustChangePassword ||
        session.user?.mustChangePassword
      ) {
        savePendingPermalinkRedirect(target.canonicalPath)
        openHubOpsDrawer('server')
        showHubNotice(
          'info',
          session?.mustChangePassword || session?.user?.mustChangePassword
            ? '请先完成密码修改，随后将自动跳转至目标消息。'
            : `请先登录「${matchedProfile.displayName}」，登录完成后将自动定位目标消息。`
        )
        return
      }

      clearPendingPermalinkRedirect()
      if (st.activeProfileId !== matchedProfile.id || st.activeAccountId !== session.accountId) {
        setPendingPermalinkJump({
          hubId: matchedProfile.hubId,
          conversationId: target.conversationId,
          messageId: target.messageId,
          origin: target.origin
        })
        requestSwitchTarget(matchedProfile.id, session.accountId)
        useBotStore.setState({ settingsOpen: false, canvasOpen: false, liveRunsOpen: false })
        setActiveSurface('hub-conversation')
        closeHubOpsDrawer()
        return
      }

      const res = await loadMessageContext(target.conversationId, target.messageId)
      if (res.ok) {
        useBotStore.setState({ settingsOpen: false, canvasOpen: false, liveRunsOpen: false })
        setActiveSurface('hub-conversation')
        closeHubOpsDrawer()
        if (
          updateBrowserHistory &&
          typeof window !== 'undefined' &&
          window.history?.replaceState
        ) {
          const safePath = sanitizePostLoginRedirect(target.canonicalPath)
          if (safePath !== '/') {
            window.history.replaceState(null, '', safePath)
          }
        }
        setPendingPermalinkJump({
          hubId: matchedProfile.hubId,
          conversationId: target.conversationId,
          messageId: res.targetMessageId,
          origin: target.origin
        })
      } else if (res.code !== 'CONTEXT_LOAD_SUPERSEDED') {
        closeHubOpsDrawer()
        showHubNotice('warning', res.error)
      }
    },
    [
      closeHubOpsDrawer,
      loadMessageContext,
      openHubOpsDrawer,
      requestSwitchTarget,
      setActiveSurface,
      setPendingPermalinkJump,
      showHubNotice
    ]
  )

  const handleIncomingPermalink = useCallback(
    (rawInput: string, options?: { readonly baseOrigin?: string | null }) => {
      const parsed = parseMessagePermalink(rawInput, {
        baseOrigin:
          options?.baseOrigin ??
          (typeof window !== 'undefined' && window.location?.origin
            ? window.location.origin
            : undefined)
      })
      if (!parsed.ok) {
        // Malformed / forbidden / secret-bearing `/c/...` route: neutralize URL safely
        if (rawInput.startsWith('/c/') && typeof window !== 'undefined' && window.history?.replaceState) {
          window.history.replaceState(null, '', '/')
          showHubNotice('warning', parsed.message)
        }
        return
      }

      const st = useHubConnectionStore.getState()
      const matched = matchPermalinkProfile(parsed.target, st.profiles)
      if (matched.status === 'matched') {
        void executeMatchedPermalink(matched.profile.id, parsed.target, true)
        return
      }
      if (matched.status === 'ambiguous') {
        savePendingPermalinkRedirect(parsed.target.canonicalPath)
        setAmbiguousPermalinkPrompt({
          parsed: parsed.target,
          candidateProfileIds: matched.candidates.map((c) => c.id)
        })
        return
      }

      // Unmatched profile: distinguish unauthenticated same-origin first visit vs genuinely different Hub
      const sameOriginUrl = detectSameOriginServerUrl()
      const isSameOriginVisit =
        Boolean(sameOriginUrl && parsed.target.origin) &&
        new URL(sameOriginUrl!).origin === parsed.target.origin &&
        !parsed.target.hubId
      if (isSameOriginVisit && st.profiles.every((p) => p.accounts.length === 0)) {
        savePendingPermalinkRedirect(parsed.target.canonicalPath)
        openHubOpsDrawer('server')
        showHubNotice('info', '请先登录服务器，登录完成后将自动定位目标消息。')
        return
      }

      showHubNotice(
        'warning',
        `该链接指向未连接的其他 Hub（${matched.targetLabel}），请先添加并登录对应 Hub。`
      )
    },
    [executeMatchedPermalink, openHubOpsDrawer, setAmbiguousPermalinkPrompt, showHubNotice]
  )

  // RHEA-736: Parse initial URL permalink (including `?redirect=` sanitized by hard whitelist) & popstate
  useEffect(() => {
    if (typeof window === 'undefined') return
    const checkCurrentLocation = () => {
      const pathAndSearch = `${window.location.pathname}${window.location.search}`
      const params = new URLSearchParams(window.location.search)
      const redirectParam = params.get('redirect')
      if (redirectParam !== null) {
        const sanitized = sanitizePostLoginRedirect(redirectParam)
        if (sanitized !== '/') {
          savePendingPermalinkRedirect(sanitized)
        } else {
          clearPendingPermalinkRedirect()
        }
      }
      if (!window.location.pathname.startsWith('/c/')) return
      if (handledInitialPermalinkRef.current === pathAndSearch) return
      handledInitialPermalinkRef.current = pathAndSearch
      handleIncomingPermalink(pathAndSearch, { baseOrigin: window.location.origin })
    }

    checkCurrentLocation()
    window.addEventListener('popstate', checkCurrentLocation)
    return () => window.removeEventListener('popstate', checkCurrentLocation)
  }, [handleIncomingPermalink])

  // RHEA-736: Electron desktop deep-link secure forward listener
  useEffect(() => {
    const bridge = window.electron?.desktopPermalink
    if (!bridge?.onReceived) return
    return bridge.onReceived((ev) => {
      handleIncomingPermalink(ev.url, { baseOrigin: ev.origin })
    })
  }, [handleIncomingPermalink])

  // RHEA-736: Consume pending post-login permalink redirect once authenticated (compatible with RHEA-722 & RHEA-710)
  useEffect(() => {
    if (!activeHubProfile?.hubId || !activeHubSession) return
    if (
      activeHubProfile.connectionState === 'revoked' ||
      activeHubSession.mustChangePassword ||
      activeHubSession.user?.mustChangePassword
    ) {
      return
    }
    const pendingRaw = readPendingPermalinkRedirect()
    if (!pendingRaw) return
    const safePath = sanitizePostLoginRedirect(pendingRaw)
    if (safePath === '/') {
      clearPendingPermalinkRedirect()
      return
    }
    const baseOrigin =
      activeHubProfile.publicOrigin ??
      (typeof window !== 'undefined' ? window.location.origin : activeHubProfile.endpointUrl)
    const parsed = parseMessagePermalink(safePath, { baseOrigin })
    if (!parsed.ok) {
      clearPendingPermalinkRedirect()
      return
    }
    const matched = matchPermalinkProfile(parsed.target, hubProfiles)
    if (matched.status === 'matched' && matched.profile.id === activeHubProfile.id) {
      consumePendingPermalinkRedirect()
      void executeMatchedPermalink(activeHubProfile.id, parsed.target, true)
    } else if (!parsed.target.hubId && matched.status !== 'unmatched') {
      consumePendingPermalinkRedirect()
      void executeMatchedPermalink(activeHubProfile.id, parsed.target, true)
    }
  }, [
    activeHubProfile?.id,
    activeHubProfile?.hubId,
    activeHubProfile?.publicOrigin,
    activeHubProfile?.endpointUrl,
    activeHubProfile?.connectionState,
    activeHubSession?.accountId,
    activeHubSession?.mustChangePassword,
    activeHubSession?.user?.mustChangePassword,
    hubProfiles,
    executeMatchedPermalink
  ])

  useEffect(() => {
    if (!hubNotice) return
    const timer = setTimeout(() => clearHubNotice(), 5000)
    return () => clearTimeout(timer)
  }, [hubNotice, clearHubNotice])

  useEffect(() => {
    void useHubConnectionStore.getState().hydrateDesktopVault()
    const stop = startAdapterBridge()
    const stopNotifications = startDesktopNotifications()
    const stopMobileSync = startMobileSyncBridge()
    const stopDispatchRuntime = startDispatchRuntimeBridge()
    const stopLiveRunsSync = acquireDesktopLiveRunsSync()
    const stopSchedules = startSchedulesBridge()
    const stopOutbox = startOutboxBridge()
    const stopPromptTemplates = startPromptTemplatesBridge()
    const stopWatch = startTurnWatch()
    // After reload the zustand status may still say online, but adapters have
    // no live session — reconnect Muse/Grok/Hark so send does not fail.
    const { accounts, connectAccount, addBot, removeAccountFromBot } = useBotStore.getState()
    for (const account of Object.values(accounts)) {
      if (
        account.platformId === 'meta-muse' ||
        account.platformId === 'grok' ||
        account.platformId === 'hark' ||
        account.platformId === 'dot' ||
        account.platformId === 'gemini' ||
        account.platformId === 'qwen' ||
        account.platformId === 'doubao' ||
        account.platformId === 'gemini-web' ||
        account.platformId === 'hermes' ||
        account.platformId === 'antigravity' ||
        account.platformId === 'cue' ||
        account.platformId === 'ds-bot' ||
        account.platformId === 'orca' ||
        account.platformId === 'today'
      ) {
        void connectAccount(account.id)
      }
    }
    // Enforce 1-account-per-bot across all bots (remove any extra attached accounts)
    for (const b of useBotStore.getState().bots) {
      if (b.accountIds.length > 1) {
        const keepId = b.activeAccountId && b.accountIds.includes(b.activeAccountId) ? b.activeAccountId : b.accountIds[0]!
        for (const id of b.accountIds) {
          if (id !== keepId) {
            removeAccountFromBot(b.id, id)
          }
        }
      }
    }
    // Auto-hydrate all pre-provisioned Dot accounts from dot-accounts.json (strictly 1 account = 1 bot)
    const dotBridge = typeof window !== 'undefined' ? window.electron?.dot : undefined
    if (dotBridge?.rpc) {
      void dotBridge
        .rpc({ accountId: 'acc_dot_default', op: 'listStoredAccounts' })
        .then((res) => {
          if (!res?.ok || !Array.isArray(res.data)) return
          const storedList = res.data as Array<{
            accountId: string
            handle?: string
            displayName?: string
            planType?: string
          }>
          const validIds = new Set(storedList.map((x) => x.accountId).filter(Boolean))
          if (validIds.size > 0) {
            useBotStore.setState((s) => {
              const nextAccounts = { ...s.accounts }
              for (const [id, acc] of Object.entries(nextAccounts)) {
                if (acc.platformId === 'dot' && !validIds.has(id)) {
                  delete nextAccounts[id]
                }
              }
              return {
                accounts: nextAccounts,
                bots: s.bots.filter((b) => {
                  if (b.platformId !== 'dot') return true
                  const accId = b.activeAccountId || b.accountIds[0]
                  return Boolean(accId && validIds.has(accId))
                })
              }
            })
          }
          for (const item of storedList) {
            const accId = item.accountId
            if (!accId) continue
            const label = item.handle || item.displayName || accId
            const curState = useBotStore.getState()
            const existingBotForAcc = curState.bots.find(
              (b) =>
                b.platformId === 'dot' &&
                (b.activeAccountId === accId || b.accountIds.includes(accId))
            )
            if (!existingBotForAcc) {
              const botId =
                accId === 'acc_dot_default'
                  ? 'bot_dot_default'
                  : `bot_${accId}`
              addBot({
                id: botId,
                platformId: 'dot',
                name: `Dot · ${label}`,
                emoji: '🪐',
                accounts: [
                  {
                    key: accId,
                    accountId: accId,
                    displayName: label,
                    handle: item.handle ?? label
                  }
                ],
                background: Boolean(curState.selectedBotId)
              })
            } else {
              void curState.connectAccount(accId)
            }
          }
        })
        .catch(() => undefined)
    }
    return () => {
      stopWatch()
      stopOutbox()
      stopPromptTemplates()
      stopSchedules()
      stopLiveRunsSync()
      stopDispatchRuntime()
      stopMobileSync()
      stopNotifications()
      stop()
    }
  }, [])

  // Handle `--open-grok-login` startup trigger or first-visit full-screen guide
  useEffect(() => {
    const triggerGrokLoginFlow = () => {
      const state = useBotStore.getState()
      const offlineGrok = Object.values(state.accounts).find(
        (a) => a.platformId === 'grok' && (a.status === 'offline' || a.status === 'error')
      )
      if (offlineGrok) {
        const owner = state.bots.find((b) => b.accountIds.includes(offlineGrok.id))
        if (owner) state.selectBot(owner.id)
        void state.openGrokLogin(offlineGrok.id, false)
        return
      }
      state.setAddBotOpen(true, 'grok')
    }

    const params =
      typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null
    if (params?.get('openGrokLogin') === '1') {
      const timer = setTimeout(triggerGrokLoginFlow, 220)
      return () => clearTimeout(timer)
    }

    if (!hasSeenOnboarding() && isElectron && useBotStore.getState().bots.length > 0) {
      useBotStore.getState().setOnboardingOpen(true)
    }

    const onTrigger = () => triggerGrokLoginFlow()
    window.addEventListener('bothub:open-grok-login', onTrigger)
    return () => window.removeEventListener('bothub:open-grok-login', onTrigger)
  }, [])

  useEffect(() => startPrefsSync(), [])
  useEffect(() => {
    const workspace = getBridge()?.workspace
    if (!workspace?.manage) return
    return startMcpAutoStart((scope, request) => workspace.manage(scope, request))
  }, [])
  useEffect(() => window.electron?.onOpenSettings?.(openSettingsFromMenu), [])
  useEffect(
    () =>
      getBridge()?.credentialVault?.onOpenWebSession?.(({ botId, url }) => {
        const state = useBotStore.getState()
        if (!state.bots.some((bot) => bot.id === botId)) return
        setActiveSurface('bot')
        state.selectBot(botId)
        useBotStore.getState().openWebSessionAt(url)
      }),
    [setActiveSurface]
  )
  useEffect(() => {
    if (sessionStorage.getItem('botark.slack.connected') !== '1') return
    const bridge = window.electron?.slack
    if (!bridge) return
    let live = true
    void bridge.request({ op: 'status' })
      .then((state) => { if (live) applySlackConnection(bridge, state) })
      .catch(() => {})
    return () => { live = false }
  }, [])
  useGlobalShortcuts()

  useEffect(() => {
    mountWebE2eHarness(window as unknown as Record<string, unknown>, () => ({
      store: useBotStore,
      hub: useHubConnectionStore,
      surface: useUnifiedSurfaceStore,
      rooms: useRooms,
      outbox: useOutboxStore,
      prefs: usePrefsStore,
      adapterRegistry
    }))
  }, [])

  const [isNarrowViewport, setIsNarrowViewport] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 767px)').matches
      : false
  )
  const [inviteRouteToken, setInviteRouteToken] = useState<string | null>(() =>
    typeof window !== 'undefined' && window.location?.pathname
      ? extractInviteTokenFromPath(window.location.pathname)
      : null
  )

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(max-width: 767px)')
    const onChange = (e: MediaQueryListEvent) => setIsNarrowViewport(e.matches)
    setIsNarrowViewport(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  const inviteFlow = useRef<AbortController | null>(null)
  useEffect(() => () => inviteFlow.current?.abort(), [activeHubProfileId])

  if (inviteRouteToken) {
    const inviteEndpoint =
      activeHubProfile?.endpointUrl ??
      detectSameOriginServerUrl() ??
      (typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:18741')
    const closeInviteRoute = (openLogin = false) => {
      if (typeof window !== 'undefined' && window.history?.replaceState) {
        window.history.replaceState(null, '', '/')
      }
      inviteFlow.current?.abort()
      setInviteRouteToken(null)
      if (openLogin) openHubOpsDrawer('server')
    }
    return (
      <div className="flex h-full min-h-0 w-full flex-col overflow-y-auto bg-canvas text-ink">
        <InviteActivationView
          endpointUrl={inviteEndpoint}
          token={inviteRouteToken}
          onOAuthActivate={activeHubProfile?.hubId && 'desktopHubOAuth' in window
            ? async (provider, invite) => {
                const controller = new AbortController()
                inviteFlow.current = controller
                const result = await useHubConnectionStore.getState().signIn(activeHubProfile.id, {
                  hubId: activeHubProfile.hubId!,
                  endpointUrl: inviteEndpoint,
                  provider, invite, signal: controller.signal
                })
                if (controller.signal.aborted) return
                if (!result.ok) throw new Error(result.error)
                closeInviteRoute()
              }
            : undefined}
          onBackToLogin={() => closeInviteRoute(true)}
        />
      </div>
    )
  }

  const pageKey =
    settingsOpen
      ? 'settings'
      : liveRunsOpen
        ? 'live-runs'
        : canvasOpen || showWorkspaceDefault
          ? 'canvas'
          : hubConversationSelected
            ? `hub-conv:${activeHubConvId}`
            : creatingPeerRoom
              ? 'new-peer-room'
              : selectedPeerRoomId
                ? `peer-room:${selectedPeerRoomId}`
                : selectedPeerId ?? selectedBotId

  return (
    <>
      <div className="relative isolate flex h-full flex-col" data-testid="botark-unified-app">
        {wsStatus === 'revoked' && (
          <div
            role="alert"
            data-testid="session-revoked-banner"
            className="flex shrink-0 items-center justify-between gap-3 border-b border-status-error/30 bg-status-error/10 px-4 py-2 text-[12px]"
          >
            <span className="inline-flex min-w-0 items-center gap-2 font-medium text-status-error-ink">
              <ShieldAlert className="size-4 shrink-0" aria-hidden />
              <span className="truncate">
                {wsLastRevokeReason === 'user_disabled' || wsLastRevokeReason === 'account_pending'
                  ? `账号已停用或待激活（${wsLastRevokeReason}），${loginUndeleted ? '聊天缓存与草稿已擦除，本机登录信息还没有删除' : '已自动擦除本机凭据、聊天缓存与草稿'}，请联系管理员。`
                  : `当前设备同步授权已被撤销（${wsLastRevokeReason ?? 'device_revoked'}），${loginUndeleted ? '受限缓存已擦除，本机登录信息还没有删除' : '已自动擦除短期令牌与受限缓存'}。`}
              </span>
            </span>
            <button
              type="button"
              onClick={() => openHubOpsDrawer('server')}
              className="press shrink-0 rounded-full bg-ink px-3 py-1 text-[11.5px] font-medium text-main hover:opacity-90"
            >
              重新授权服务器
            </button>
          </div>
        )}
        <UpdateBanner />
        <ToastHost />
        <div className="min-h-0 flex-1">
          <AppShell
            pageKey={pageKey}
            asideOpen={infoOpen}
            sidebar={<Sidebar onAddBot={() => setAddBotOpen(true)} />}
            main={
              <ErrorBoundary
                surface={
                  settingsOpen
                    ? desktopCopy('管理控制台', 'Management Console')
                    : liveRunsOpen
                      ? desktopCopy('实时运行', 'Live runs')
                      : canvasOpen || showWorkspaceDefault
                        ? desktopCopy('工作台', 'Workspace')
                        : desktopCopy('对话区', 'Conversation')
                }
                resetKey={pageKey}
              >
                <Suspense fallback={null}>
                  {settingsOpen ? (
                    <SettingsView />
                  ) : liveRunsOpen ? (
                    <ErrorBoundary surface={desktopCopy('实时运行', 'Live runs')} resetKey="live-runs">
                      <LiveRunsOverviewPanel />
                    </ErrorBoundary>
                  ) : canvasOpen || showWorkspaceDefault ? (
                    <ErrorBoundary surface={desktopCopy('工作台', 'Workspace')} resetKey="canvas">
                      <WorkspaceCanvas />
                    </ErrorBoundary>
                  ) : hubConversationSelected ? (
                    <ErrorBoundary
                      surface={desktopCopy('同步会话', 'Synced Conversation')}
                      resetKey={`hub-conv:${activeHubConvId}`}
                    >
                      <LunaChatPane
                        viewport={isNarrowViewport ? 'mobile' : 'desktop'}
                        inspectorOpen={infoOpen}
                        onToggleInspector={toggleInfoPanel}
                        onBackMobile={() => useBotStore.setState({ sidebarCollapsed: false })}
                      />
                    </ErrorBoundary>
                  ) : creatingPeerRoom ? (
                    <PeerRoomView />
                  ) : selectedPeerRoomId ? (
                    <PeerRoomView key={selectedPeerRoomId} roomId={selectedPeerRoomId} />
                  ) : selectedPeerId ? (
                    <PeerDmView key={selectedPeerId} peerId={selectedPeerId} />
                  ) : roomSelected && selectedBotId ? (
                    <RoomView key={selectedBotId} id={selectedBotId} />
                  ) : (
                    <ChatArea />
                  )}
                </Suspense>
              </ErrorBoundary>
            }
            aside={
              <ErrorBoundary
                surface={desktopCopy('右侧面板', 'Right-side panel')}
                resetKey={
                  hubConversationSelected
                    ? `hub-aside:${activeHubConvId}`
                    : selectedPeerRoomId
                      ? `peer-room:${selectedPeerRoomId}`
                      : selectedBotId
                }
              >
                <Suspense fallback={null}>
                  {activeRoom && activeSurface === 'bot' ? (
                    <RoomInspectorPanel room={activeRoom} />
                  ) : selectedPeerRoomId && !creatingPeerRoom && activeSurface === 'bot' ? (
                    <PeerRoomInspectorPanel key={selectedPeerRoomId} roomId={selectedPeerRoomId} />
                  ) : hubConversationSelected && hubDmBotOverride ? (
                    <OnDemandMount open={infoOpen}>
                      <InfoPanel
                        overrideBot={hubDmBotOverride.bot}
                        overrideAccount={hubDmBotOverride.account}
                        overrideRouteKey={hubDmBotOverride.routeKey}
                      />
                    </OnDemandMount>
                  ) : hubConversationSelected ? (
                    <HubConversationInspector />
                  ) : (
                    <OnDemandMount open={infoOpen}>
                      <InfoPanel />
                    </OnDemandMount>
                  )}
                </Suspense>
              </ErrorBoundary>
            }
          />
        </div>
      </div>

      {/* Live Accessible Hub Sync Toast */}
      {hubNotice && (
        <div
          role="status"
          aria-live="polite"
          data-testid="hub-live-toast"
          className="pointer-events-none fixed top-14 right-3 z-[60] max-w-[min(460px,92vw)] rounded-2xl bg-ink px-4 py-2 text-[12px] font-medium text-main shadow-toast"
        >
          {hubNotice.text}
        </div>
      )}

      {/* RHEA-736: Neutral Multi-Hub Origin Disambiguation Picker (never auto-probes multiple hubs) */}
      {ambiguousPermalinkPrompt && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="选择目标服务器"
          data-testid="permalink-hub-picker-dialog"
          onClick={() => setAmbiguousPermalinkPrompt(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-[1px]"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-2xl border border-line-strong bg-main p-4 shadow-float"
          >
            <div className="flex items-center justify-between gap-2 border-b border-line pb-2.5">
              <h3 className="text-[14px] font-semibold text-ink">选择要打开的服务器</h3>
              <button
                type="button"
                aria-label="关闭"
                onClick={() => setAmbiguousPermalinkPrompt(null)}
                className="grid size-7 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink"
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>
            <p className="mt-2.5 text-[12px] text-ink-secondary">
              多个已配对 Hub 共用同一访问地址，请选择该消息所属的服务器：
            </p>
            <div className="mt-3 flex flex-col gap-1.5">
              {ambiguousPermalinkPrompt.candidateProfileIds.map((pid) => {
                const candidate = hubProfiles.find((p) => p.id === pid)
                if (!candidate) return null
                return (
                  <button
                    key={pid}
                    type="button"
                    data-testid={`permalink-hub-choice-${pid}`}
                    onClick={() => {
                      const target = ambiguousPermalinkPrompt.parsed
                      setAmbiguousPermalinkPrompt(null)
                      void executeMatchedPermalink(pid, target, true)
                    }}
                    className="flex items-center justify-between gap-2 rounded-xl border border-line bg-surface px-3 py-2 text-left text-[12.5px] text-ink hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40"
                  >
                    <span className="min-w-0 truncate font-medium">{candidate.displayName}</span>
                    <span className="shrink-0 font-mono text-[11px] text-ink-muted">
                      {candidate.hubId ?? candidate.endpointUrl}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      )}

      <HubOpsDrawer />
      <HubNewConversationDialog />
      <OnDemandMount open={addBotOpen}>
        <AddBotDialog />
      </OnDemandMount>
      <OnDemandMount open={onboardingOpen}>
        <OnboardingDialog />
      </OnDemandMount>
      <OnDemandMount open={libraryOpen}>
        <PromptLibraryDialog />
      </OnDemandMount>
      <OnDemandMount open={paletteOpen}>
        <CommandPalette />
      </OnDemandMount>
      <OnDemandMount open={pairingOpen}>
        <PeerPairingDialog />
      </OnDemandMount>
    </>
  )
}
