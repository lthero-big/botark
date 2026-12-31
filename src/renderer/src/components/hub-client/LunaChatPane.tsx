import { isSelection, withSelection } from '@/lib/quotePreview'
import { revealQuote } from '@/lib/selectionAnchor'
import type { MessageTextQuoteSelector } from '@shared/hub/quoteSelection'
import { formatDirectDmRelayError } from '@shared/hub/relayFailureReasons'
import { selectVisibleDirectDmRelayJobs } from '@/lib/directDmRelayJobs'
import { MessageSelectionToolbar, QuoteDraft } from '../chat/unified/MessageSelectionToolbar'
import { relayReady } from '@/lib/workspaceDirectory'
import { buildLocalRouteMapping, summarizeHubBotAvailability } from '@/lib/botRouteMapping'
import { useBotStore } from '@/store/botStore'
import { hubRealtimeLabel } from '@/lib/hubRealtimeLabel'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent
} from 'react'
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  ExternalLink,
  Eye,
  FileText,
  Globe,
  History,
  Layers,
  Loader2,
  Maximize2,
  Minimize2,
  MonitorOff,
  Paperclip,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Square,
  Users,
  WifiOff,
  X
} from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import {
  requiresMainSessionForDirectDm,
  resolveBotAvailability,
  resolveHubBotAvailability
} from '@shared/hub/botAvailability'
import {
  isHubConsultTopic,
  isFriendCollabRunActive,
  type FriendCollabRun,
  type FriendCollabThread
} from '@shared/hub/friendCollab'
import {
  buildMessagePermalink,
  buildMessageReferenceKey,
  extractMessageReferencesFromText,
  HIGHLIGHT_DURATION_MS,
  isOfflineOrTemporaryMessage,
  matchPermalinkProfile,
  MAX_REFERENCES_PER_MESSAGE,
  parseMessagePermalink,
  shouldIncludeHubDisambiguationParam
} from '@shared/hub/messagePermalink'
import type { BotRouteTuple, HubMessageReference } from '@shared/hub/types'
import {
  buildBotRouteKey,
  isSafeActionUrl,
  type BotIdentityBadge,
  type NativeWebFallback,
  type RichMessageEnvelope
} from '@shared/richMessage'
import type { TranscriptDocument } from '@shared/transcriptExport'
import { ContextInspectorDrawer } from '@/components/hub/ContextInspectorDrawer'
import type { BotContextInspection } from '@/components/hub/types'
import { MarkdownText } from '@/components/chat/MarkdownText'
import { parseHubConsultation, type HubConsultation } from '@/lib/hubConsultation'
import { usePromptSlashMenu } from '@/components/chat/PromptSlashMenu'
import { TranscriptExportMenu } from '@/components/chat/TranscriptExportMenu'
import {
  MessageActionBar,
  MessageContextMenu,
  MessageDetailModal,
  ScrollToBottomBar,
  UnifiedMessageBubbleFrame,
  UnifiedQuoteBlock,
  type MessageActionCapabilities,
  type MessageDetailPayload
} from '@/components/chat/unified'
import { formatSafeGroupDisambiguationTag } from '@/components/rich/BotIdentityHeader'
import { LongMessageInlineView } from '@/components/rich/LongMessageInlineView'
import { RichMessageCard } from '@/components/rich/RichMessageCard'
import { ArkDrawerToggleSvg } from '@/components/ui/ArkGlyphs'
import { BotAvatar } from '@/components/ui/Avatar'
import { HubBotAvatar } from '@/components/unified-bot/HubBotAvatar'
import { Button } from '@/components/ui/Button'
import { CollapsibleSection } from '@/components/ui/CollapsibleSection'
import { IconButton } from '@/components/ui/IconButton'
import { resolveDiscoverableFriends } from '@/lib/botFriendNetwork'
import { cn } from '@/lib/cn'
import { useDesktopLocale } from '@/lib/desktopCopy'
import {
  resolveDmPrimaryBotRoute,
  resolveLiveBotDisplayName,
  resolveLiveConversationTitle
} from '@/lib/botDisplayName'
import { formatBytes } from '@/lib/format'
import { getHubBotAppearance, useHubBotAppearanceVersion } from '@/lib/hubBotAppearance'
import { platformDisplayName } from '@/lib/conversationExport'
import {
  parseHubMessageContent,
  type HubCollaborationEventData,
  type HubRichActionReceipt
} from '@/lib/hubMessageParser'
import {
  resolveLongMessageAlignment,
  resolveLongMessageDisplayState
} from '@/lib/longMessageReading'
import { getOfficialHttpsUrl, isKnownPlatformId } from '@/lib/platformCapabilities'
import { platformIcon } from '@/lib/platformIcons'
import { shortcutLabel } from '@/lib/shortcuts'
import {
  clearPersistedComposerDraftsForTests,
  clearReadingPositionsForTests,
  getConversationReadingPosition,
  getPersistedComposerDraft,
  saveConversationReadingPosition,
  setPersistedComposerDraft
} from '@/lib/webBuildUpdate'
import { normalizeMentionName } from '@/rooms/model'
import {
  fetchHubAttachmentBlob,
  type HubAuthParams,
  type HubDelegationView,
  type HubMessageView
} from '@/services/hubClient'
import {
  useHubConnectionStore,
  type ActiveHubBotRun
} from '@/store/hubConnectionStore'
import {
  readingMessageKey,
  useReadingPrefsStore
} from '@/store/readingPrefsStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import {
  getLocalHubConversationRenamedTitle,
  useHubConversationPrefsVersion
} from '@/components/sidebar/BotList'
import { BotAvailabilityBadge } from './BotAvailabilityBadge'
import {
  CollabAttachmentSelector,
  CollabMediaDeliveryBadges,
  evaluateCollabAttachmentTargetSupport,
  resolveCollabMediaPresentation,
  type CollabAttachmentCandidate,
  type FetchCollabMediaBlobFn
} from './CollabMediaAttachments'
import {
  ComposerReferencesStrip,
  CrossConversationReferenceList
} from './CrossConversationReferenceCard'
import {
  ActiveCollabRunsStrip,
  CollabHistoryDrawer,
  FriendCollabRunCard
} from './FriendCollabUI'
import { HubConsultationSource } from './HubConsultationSource'
import { HubConsultCard } from './HubConsultCard'
import { HubConsultChips, HubConsultPicker } from './HubConsultPicker'
import {
  HUB_CONSULT_CAPABILITY,
  hubConsultCandidates,
  isHubConsultCommand,
  parseHubConsultCard
} from '@/lib/hubConsult'
import { FriendDelegationBar } from './FriendDelegationBar'
import {
  buildGroupMentionCandidates,
  detectActiveMentionAtCursor,
  insertGroupMentionAtSpan,
  type ActiveMentionSpan,
  type GroupMentionCandidate
} from './groupMentionUtils'
import {
  clearHubComposerDraftsForTests,
  createInitialHubDraftAttachment,
  extractClipboardAttachmentFiles,
  getHubComposerDraft,
  HUB_IMAGE_MIMES,
  isProviderAttachmentSupported,
  readBrowserFileToBase64,
  setHubComposerDraft,
  validateHubDraftFile,
  type HubDraftAttachment
} from './hubAttachmentDraft'
import { HubMessageAttachments } from './HubMessageAttachments'
import { HubWorkspacePopover } from './HubWorkspacePopover'
import { ParallelDelegationInlineSlot } from './ParallelDelegationBatchCard'

export interface LunaChatPaneProps {
  readonly viewport?: 'desktop' | 'mobile'
  readonly inspectorOpen?: boolean
  readonly onToggleInspector?: () => void
  readonly onBackMobile?: () => void
}

export function clearLunaChatDraftsForTests(): void {
  clearPersistedComposerDraftsForTests()
  clearHubComposerDraftsForTests()
}

export function clearLunaReadingPositionsForTests(): void {
  clearReadingPositionsForTests()
}

export function getLunaChatDraft(scopeDraftKey: string): string {
  return getPersistedComposerDraft(scopeDraftKey)
}

const COMPACT_MAX_TEXTAREA_PX = 168
const EXPANDED_MAX_TEXTAREA_PX = 340
const DEFAULT_MIN_TEXTAREA_PX = 38
const BOTTOM_THRESHOLD_PX = 72
const INITIAL_RENDER_WINDOW = 120
const EXPAND_RENDER_STEP = 80
const EMPTY_ACTIVE_RUNS: readonly ActiveHubBotRun[] = []

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function formatActiveRunPhaseText(run: ActiveHubBotRun): string {
  if (run.phase === 'consulting_friends') {
    const names = run.consultingTargetNames?.filter(Boolean) ?? []
    return names.length > 0 ? `正在咨询 ${names.join('、')}…` : '正在咨询好友…'
  }
  if (run.phase === 'replying') return '回复中…'
  return '思考中…'
}

function isLegacyOrAuthorBotMessage(msg: HubMessageView): boolean {
  if (msg.authorKind === 'bot') return true
  if (msg.authorRoute) return true
  const meta = msg.metadata
  if (!meta) return false
  if (typeof meta['sourceConnectorId'] === 'string' && meta['sourceConnectorId'].trim().length > 0) {
    return true
  }
  if (typeof meta['botId'] === 'string' && meta['botId'].trim().length > 0) {
    return true
  }
  const kind = meta['kind']
  return (
    kind === 'delegation_result' ||
    kind === 'delegation_request' ||
    kind === 'friend_dm_reply' ||
    kind === 'friend_dm_request' ||
    kind === 'parallel_delegation_batch'
  )
}

function RunningDotsIndicator({ className }: { className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-0.5', className)} aria-hidden="true">
      <span className="size-1 rounded-full bg-current animate-bounce motion-reduce:animate-none [animation-delay:0ms]" />
      <span className="size-1 rounded-full bg-current animate-bounce motion-reduce:animate-none [animation-delay:140ms]" />
      <span className="size-1 rounded-full bg-current animate-bounce motion-reduce:animate-none [animation-delay:280ms]" />
    </span>
  )
}

function formatTime(ms: number): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function collabStatusLabel(status: HubCollaborationEventData['status']): string {
  switch (status) {
    case 'running':
      return '咨询中'
    case 'queued':
      return '排队中'
    case 'completed':
      return '已完成'
    case 'revoked':
      return '已撤权'
    case 'failed':
      return '失败'
  }
}

function summarizeInlineCollaboration(delegations: readonly HubDelegationView[]): {
  readonly summaryText: string
  readonly hasInProgress: boolean
  readonly hasException: boolean
} {
  const inProgress: string[] = []
  const completed: string[] = []
  const exceptions: string[] = []

  for (const d of delegations) {
    const name = d.targetDisplayName
    if (d.status === 'completed') {
      if (!completed.includes(name)) completed.push(name)
    } else if (d.status === 'revoked') {
      if (!exceptions.includes(name)) exceptions.push(name)
    } else {
      if (!inProgress.includes(name)) inProgress.push(name)
    }
  }

  const parts: string[] = []
  if (inProgress.length > 0) parts.push(`正在私信 ${inProgress.join('/')}…`)
  if (completed.length > 0) parts.push(`已私信 ${completed.join('/')} → 已回传摘要`)
  if (exceptions.length > 0) parts.push(`私信受限 ${exceptions.join('/')}`)

  return {
    summaryText: parts.join(' · ') || '自主协作中',
    hasInProgress: inProgress.length > 0,
    hasException: exceptions.length > 0
  }
}

interface MessageContextMenuState {
  readonly msg: HubMessageView
  readonly isOwn: boolean
  readonly isBotMessage: boolean
  readonly resolvedBotPlatform: PlatformId
  readonly authorLabel: string
  readonly accountAlias?: string
  readonly x: number
  readonly y: number
}

interface InspectedMessageDetail {
  readonly msg: HubMessageView
  readonly authorLabel: string
  readonly isBotMessage: boolean
  readonly platformId: PlatformId
  readonly accountAlias?: string
  readonly route: BotRouteTuple | null
}

export function LunaChatPane({
  viewport = 'desktop',
  inspectorOpen = true,
  onToggleInspector,
  onBackMobile
}: LunaChatPaneProps) {
  useDesktopLocale()
  const profile = useHubConnectionStore((s) => s.getActiveProfile())
  const allProfiles = useHubConnectionStore((s) => s.profiles)
  const session = useHubConnectionStore((s) => s.getActiveSession())
  const scoped = useHubConnectionStore((s) => s.getActiveScopedData())
  const wsStatus = useHubConnectionStore((s) => s.wsStatus)
  const wsManualDisconnected = useHubConnectionStore((s) => s.wsManualDisconnected)
  const syncing = useHubConnectionStore((s) => s.syncing)
  const activeBotRunsByConversationId = useHubConnectionStore((s) => s.activeBotRunsByConversationId)
  const navigationReturnStack = useHubConnectionStore((s) => s.navigationReturnStack)
  const contextWindowsByScope = useHubConnectionStore((s) => s.contextWindowsByScope)
  const resolvedReferencesByScope = useHubConnectionStore((s) => s.resolvedReferencesByScope)
  const pendingPermalinkJump = useHubConnectionStore((s) => s.pendingPermalinkJump)

  const sendMessage = useHubConnectionStore((s) => s.sendMessage)
  const decideHubConsult = useHubConnectionStore((s) => s.decideHubConsult)
  const uploadAttachment = useHubConnectionStore((s) => s.uploadAttachment)
  const cancelConversationRuns = useHubConnectionStore((s) => s.cancelConversationRuns)
  const editMessage = useHubConnectionStore((s) => s.editMessage)
  const deleteMessage = useHubConnectionStore((s) => s.deleteMessage)
  const dispatchRichCardAction = useHubConnectionStore((s) => s.dispatchRichCardAction)
  const enqueueOfflineMessage = useHubConnectionStore((s) => s.enqueueOfflineMessage)
  const editOfflineOutboxItem = useHubConnectionStore((s) => s.editOfflineOutboxItem)
  const removeOfflineOutboxItem = useHubConnectionStore((s) => s.removeOfflineOutboxItem)
  const reconnectActive = useHubConnectionStore((s) => s.reconnectActive)
  const selectConversation = useHubConnectionStore((s) => s.selectConversation)
  const continueConversationRelay = useHubConnectionStore((s) => s.continueConversationRelay)
  const exportConversationFromHub = useHubConnectionStore((s) => s.exportConversationFromHub)
  const dismissOfflineNodeAlert = useHubConnectionStore((s) => s.dismissOfflineNodeAlert)
  const cancelFriendCollabRun = useHubConnectionStore((s) => s.cancelFriendCollabRun)
  const retryFriendCollabRun = useHubConnectionStore((s) => s.retryFriendCollabRun)
  const setConversationCollabTopic = useHubConnectionStore((s) => s.setConversationCollabTopic)
  const pushNavigationReturn = useHubConnectionStore((s) => s.pushNavigationReturn)
  const popNavigationReturn = useHubConnectionStore((s) => s.popNavigationReturn)
  const setPendingPermalinkJump = useHubConnectionStore((s) => s.setPendingPermalinkJump)
  const setAmbiguousPermalinkPrompt = useHubConnectionStore((s) => s.setAmbiguousPermalinkPrompt)
  const loadMessageContext = useHubConnectionStore((s) => s.loadMessageContext)
  const markExplicitNavigation = useHubConnectionStore((s) => s.markExplicitNavigation)
  const loadMoreContextHistory = useHubConnectionStore((s) => s.loadMoreContextHistory)
  const exitContextWindowMode = useHubConnectionStore((s) => s.exitContextWindowMode)
  const resolveMessageReferences = useHubConnectionStore((s) => s.resolveMessageReferences)
  const requestSwitchTarget = useHubConnectionStore((s) => s.requestSwitchTarget)
  const showNotice = useHubConnectionStore((s) => s.showNotice)
  const hubScopeKey = useHubConnectionStore((s) => s.getActiveScopeKey())
  const globalReadingPrefs = useReadingPrefsStore((s) => s.global)
  const readingMessageOverrides = useReadingPrefsStore((s) => s.messageOverrides)
  const setReadingMessageOverride = useReadingPrefsStore((s) => s.setMessageOverride)
  const longMessageAlignment = resolveLongMessageAlignment(
    globalReadingPrefs.longMessageAlignment
  )
  const hubConvPrefsVersion = useHubConversationPrefsVersion()
  const hubAppearanceVersion = useHubBotAppearanceVersion()
  void hubAppearanceVersion

  const activeConvId = scoped?.activeConversationId ?? null
  const draftKey =
    profile?.hubId && session?.accountId && activeConvId
      ? `${profile.hubId}::${session.accountId}::${activeConvId}`
      : null

  const [draft, setDraftState] = useState(() => (draftKey ? getPersistedComposerDraft(draftKey) : ''))
  const [draftAttachments, setDraftAttachmentsState] = useState<readonly HubDraftAttachment[]>(() =>
    draftKey ? getHubComposerDraft(draftKey).attachments : []
  )
  const [dragOverComposer, setDragOverComposer] = useState(false)
  const [composerExpanded, setComposerExpanded] = useState(false)
  const [sending, setSending] = useState(false)
  const [selectedMentions, setSelectedMentions] = useState<BotRouteTuple[]>([])
  const [consultTargets, setConsultTargets] = useState<readonly string[]>([])
  const [draftReferences, setDraftReferences] = useState<readonly HubMessageReference[]>([])
  const [replyTarget, setReplyTarget] = useState<{ messageId: string; preview: string; selection?: MessageTextQuoteSelector } | null>(null)
  const [editingMsg, setEditingMsg] = useState<{ messageId: string; version: number } | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchMatchIndex, setSearchMatchIndex] = useState(0)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [wideLongMessageIds, setWideLongMessageIds] = useState<ReadonlySet<string>>(() => new Set())
  const handleLongContentWidthChange = useCallback(
    (messageId: string, nextWidth: 'comfortable' | 'wide') => {
      setWideLongMessageIds((prev) => {
        const has = prev.has(messageId)
        if (nextWidth === 'wide' && has) return prev
        if (nextWidth !== 'wide' && !has) return prev
        const next = new Set(prev)
        if (nextWidth === 'wide') next.add(messageId)
        else next.delete(messageId)
        return next
      })
    },
    []
  )
  const [canvasDoc, setCanvasDoc] = useState<{ title: string; markdown: string } | null>(null)
  const [editingOutboxKey, setEditingOutboxKey] = useState<string | null>(null)
  const [editingOutboxText, setEditingOutboxText] = useState('')
  const [collabDetailsOpen, setCollabDetailsOpen] = useState(false)
  const [collabHistoryOpen, setCollabHistoryOpen] = useState(false)
  const [collabHistoryThreadId, setCollabHistoryThreadId] = useState<string | null>(null)

  // Item 3: Group @ mention popover state
  const [activeMentionSpan, setActiveMentionSpan] = useState<ActiveMentionSpan | null>(null)
  const [mentionCursor, setMentionCursor] = useState(0)

  // Item 4: Scroll policy, windowed rendering (1000+ msg perf), unread divider & quote-jump return stack
  const timelineRef = useRef<HTMLDivElement | null>(null)
  const isAtBottomRef = useRef(true)
  const [isAtBottom, setIsAtBottom] = useState(true)
  const [unreadWhileScrolledUp, setUnreadWhileScrolledUp] = useState(0)
  const [firstUnreadMessageId, setFirstUnreadMessageId] = useState<string | null>(null)
  const [renderWindowSize, setRenderWindowSize] = useState(INITIAL_RENDER_WINDOW)
  const [returnOriginScrollTop, setReturnOriginScrollTop] = useState<number | null>(null)
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingReturnScrollRef = useRef<{ conversationId: string; scrollTop: number } | null>(null)
  const pendingPrependScrollHeightRef = useRef<number | null>(null)
  const prevMessageCountRef = useRef(0)
  const prevLastMessageTextLenRef = useRef(0)
  const restoredConvKeyRef = useRef<string | null>(null)

  // Item 5: Message context menu & long-press & message detail drawer
  const [msgContextMenu, setMsgContextMenu] = useState<MessageContextMenuState | null>(null)
  const [inspectedMessage, setInspectedMessage] = useState<InspectedMessageDetail | null>(null)
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null)

  const composerFormRef = useRef<HTMLFormElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const composingRef = useRef(false)
  const draftKeyRef = useRef<string | null>(draftKey)
  draftKeyRef.current = draftKey
  const draftRef = useRef(draft)
  draftRef.current = draft
  const draftAttachmentsRef = useRef(draftAttachments)
  draftAttachmentsRef.current = draftAttachments
  const activeConvIdRef = useRef(activeConvId)
  activeConvIdRef.current = activeConvId

  const activeAuth = useMemo<HubAuthParams | null>(() => {
    if (!profile?.endpointUrl || !session?.accessToken) return null
    return {
      endpointUrl: profile.endpointUrl,
      accessToken: session.accessToken,
      clockOffsetMs: profile.clockOffsetMs,
      ...(profile.hubId ? { hubId: profile.hubId } : {}),
      ...(session.accountId ? { accountId: session.accountId } : {})
    }
  }, [profile?.endpointUrl, profile?.clockOffsetMs, profile?.hubId, session?.accessToken, session?.accountId])

  const handleFetchCollabMediaBlob = useMemo<FetchCollabMediaBlobFn | undefined>(() => {
    if (!activeAuth) return undefined
    return ({ conversationId, attachmentId }) =>
      fetchHubAttachmentBlob(activeAuth, conversationId, attachmentId)
  }, [activeAuth])

  const [collabSelectorOpen, setCollabSelectorOpen] = useState(false)
  const [collabTargetRouteKey, setCollabTargetRouteKey] = useState('')
  const [collabAuthorizedAttachmentIds, setCollabAuthorizedAttachmentIds] = useState<
    string[] | null
  >(null)

  const contextInspectorOpen = useUnifiedSurfaceStore((s) => s.contextInspectorOpen)
  const setContextInspectorOpen = useUnifiedSurfaceStore((s) => s.setContextInspectorOpen)
  const toggleContextInspector = useUnifiedSurfaceStore((s) => s.toggleContextInspector)

  const canWriteMessages = useMemo(() => {
    if (!profile || !session) return false
    if (
      profile.connectionState === 'revoked' ||
      profile.connectionState === 'reauth_required' ||
      session.authState === 'reauth_required' ||
      wsStatus === 'revoked'
    ) {
      return false
    }
    const scopes = session.scopes ?? []
    if (scopes.length === 0) return true
    return scopes.includes('sync:write') || scopes.includes('messages:write') || scopes.includes('*')
  }, [profile, session, wsStatus])

  const updateDraft = useCallback((next: string, persist = true) => {
    setDraftState(next)
    if (persist && draftKeyRef.current) {
      setPersistedComposerDraft(draftKeyRef.current, next)
      setHubComposerDraft(draftKeyRef.current, {
        text: next,
        attachments: draftAttachmentsRef.current
      })
    }
  }, [])

  const updateDraftAttachmentsForScope = useCallback(
    (
      scopeKey: string | null,
      updater: (prev: readonly HubDraftAttachment[]) => readonly HubDraftAttachment[]
    ) => {
      if (!scopeKey) return
      if (draftKeyRef.current === scopeKey) {
        setDraftAttachmentsState((prev) => {
          const next = updater(prev)
          setHubComposerDraft(scopeKey, { text: draftRef.current, attachments: next })
          return next
        })
      } else {
        const stored = getHubComposerDraft(scopeKey)
        const next = updater(stored.attachments)
        setHubComposerDraft(scopeKey, { text: stored.text, attachments: next })
      }
    },
    []
  )

  const scrollTimelineToBottom = useCallback((forceInstant = false) => {
    const el = timelineRef.current
    // Reset to bounded latest tail window so returning from 1000+ message history is instant O(1)
    setRenderWindowSize(INITIAL_RENDER_WINDOW)
    setReturnOriginScrollTop(null)
    if (!el) return
    const distanceFromBottom = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight)
    const isFarJump = distanceFromBottom > Math.max(el.clientHeight * 1.5, 900)
    const targetTop = Math.max(0, el.scrollHeight - el.clientHeight)
    const useSmooth = !forceInstant && !isFarJump && !prefersReducedMotion()
    if (typeof el.scrollTo === 'function') {
      try {
        el.scrollTo({ top: targetTop, behavior: useSmooth ? 'smooth' : 'auto' })
      } catch {
        el.scrollTop = targetTop
      }
    } else {
      el.scrollTop = targetTop
    }
    isAtBottomRef.current = true
    setIsAtBottom(true)
    setUnreadWhileScrolledUp(0)
    setFirstUnreadMessageId(null)
    if (draftKeyRef.current) {
      saveConversationReadingPosition(draftKeyRef.current, {
        scrollTop: targetTop,
        atBottom: true
      })
    }
  }, [])

  // Restore conversation-scoped draft & reset transient overlays synchronously BEFORE scroll restore
  useLayoutEffect(() => {
    setDraftState(draftKey ? getPersistedComposerDraft(draftKey) : '')
    setDraftAttachmentsState(draftKey ? getHubComposerDraft(draftKey).attachments : [])
    setDragOverComposer(false)
    setReplyTarget(null)
    setEditingMsg(null)
    setWideLongMessageIds(new Set())
    setSelectedMentions([])
    setConsultTargets([])
    setActiveMentionSpan(null)
    setMentionCursor(0)
    setCanvasDoc(null)
    setCollabDetailsOpen(false)
    setCollabHistoryOpen(false)
    setCollabHistoryThreadId(null)
    setMsgContextMenu(null)
    setInspectedMessage(null)
    setUnreadWhileScrolledUp(0)
    setFirstUnreadMessageId(null)
    setRenderWindowSize(INITIAL_RENDER_WINDOW)
    setReturnOriginScrollTop(null)
    setHighlightedMsgId(null)
    pendingPrependScrollHeightRef.current = null
    restoredConvKeyRef.current = null
    prevMessageCountRef.current = 0
    prevLastMessageTextLenRef.current = 0
  }, [draftKey])

  // Dismiss message context menu on outside click / Escape
  useEffect(() => {
    if (!msgContextMenu) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setMsgContextMenu(null)
    }
    const onPointer = () => setMsgContextMenu(null)
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointer)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointer)
    }
  }, [msgContextMenu])

  // Cleanup any active long-press timer on unmount
  useEffect(() => {
    return () => {
      if (longPressTimerRef.current !== null) {
        clearTimeout(longPressTimerRef.current)
      }
    }
  }, [])

  // Auto-grow textarea height smoothly with content, capped at compact/expanded max-height
  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    const maxPx = composerExpanded ? EXPANDED_MAX_TEXTAREA_PX : COMPACT_MAX_TEXTAREA_PX
    const minPx = composerExpanded ? 160 : DEFAULT_MIN_TEXTAREA_PX
    el.style.height = 'auto'
    const nextHeight = Math.max(minPx, Math.min(el.scrollHeight || minPx, maxPx))
    el.style.height = `${nextHeight}px`
    el.style.overflowY = el.scrollHeight > maxPx ? 'auto' : 'hidden'
  }, [composerExpanded])

  useLayoutEffect(() => {
    syncTextareaHeight()
  }, [draft, composerExpanded, syncTextareaHeight])

  const handleToggleComposerExpand = () => {
    const el = textareaRef.current
    const start = el?.selectionStart ?? draft.length
    const end = el?.selectionEnd ?? draft.length
    const wasFocused = typeof document !== 'undefined' && document.activeElement === el
    setComposerExpanded((prev) => !prev)
    requestAnimationFrame(() => {
      const target = textareaRef.current
      if (!target) return
      if (wasFocused) {
        target.focus()
        try {
          target.setSelectionRange(start, end)
        } catch {
          // ignore non-selectable environments
        }
      }
    })
  }

  const activeConv = activeConvId ? scoped?.conversationsById[activeConvId] : undefined
  const activePreview = scoped?.previews.find((p) => p.conversationId === activeConvId)
  const rawMessages = activeConvId ? (scoped?.messagesByConversationId[activeConvId] ?? []) : []

  useLayoutEffect(() => {
    if (!replyTarget?.selection) return
    const source = rawMessages.find(m => m.messageId === replyTarget.messageId)
    if (!canWriteMessages || source?.status !== 'active' || source.version !== replyTarget.selection.sourceVersion) {
      setReplyTarget(null)
      showNotice('warning', '原消息已更改或不可访问，请重新选择')
    }
  }, [replyTarget, rawMessages, canWriteMessages, showNotice])

  // Collect persisted rich-card receipts + offline-pending rich drafts + parsed collaboration events
  const {
    receiptsByEnvelopeId,
    pendingRichByEnvelopeId,
    visibleTimeline,
    renderedDelegationIds
  } = useMemo(() => {
    const receipts = new Map<string, HubRichActionReceipt>()
    const pendingRich = new Map<string, { idempotencyKey: string; summary: string }>()
    const delIds = new Set<string>()

    for (const item of scoped?.offlineOutbox ?? []) {
      if (item.kind === 'rich_action' && item.richEnvelopeId) {
        pendingRich.set(item.richEnvelopeId, {
          idempotencyKey: item.idempotencyKey,
          summary: item.richActionSummary ?? '离线待发交互'
        })
      }
    }

    const parsedItems = rawMessages.map((msg) => ({
      msg,
      parsed: msg.status === 'deleted' ? null : parseHubMessageContent(msg.text, msg.metadata)
    }))

    for (const entry of parsedItems) {
      if (entry.parsed?.kind === 'rich_receipt') {
        receipts.set(entry.parsed.receipt.envelopeId, entry.parsed.receipt)
      } else if (entry.parsed?.kind === 'collaboration_event' && entry.parsed.event.delegationId) {
        delIds.add(entry.parsed.event.delegationId)
      }
    }

    const filtered = parsedItems.filter((entry) => entry.parsed?.kind !== 'rich_receipt')

    return {
      receiptsByEnvelopeId: receipts,
      pendingRichByEnvelopeId: pendingRich,
      visibleTimeline: filtered,
      renderedDelegationIds: delIds
    }
  }, [rawMessages, scoped?.offlineOutbox])

  const searchMatchIds = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return [] as string[]
    const ids: string[] = []
    for (const entry of visibleTimeline) {
      if (entry.parsed?.kind === 'collaboration_event') {
        const ev = entry.parsed.event
        if (
          ev.targetDisplayName.toLowerCase().includes(q) ||
          (ev.question ?? '').toLowerCase().includes(q) ||
          (ev.rawReply ?? '').toLowerCase().includes(q)
        ) {
          ids.push(entry.msg.messageId)
        }
        continue
      }
      const attMatch = (entry.msg.attachments ?? []).some((a) =>
        a.name.toLowerCase().includes(q)
      )
      if (
        entry.msg.text.toLowerCase().includes(q) ||
        entry.msg.authorId.toLowerCase().includes(q) ||
        attMatch
      ) {
        ids.push(entry.msg.messageId)
      }
    }
    return ids
  }, [visibleTimeline, searchQuery])

  const searchMatchSet = useMemo(() => new Set(searchMatchIds), [searchMatchIds])

  useEffect(() => {
    setSearchMatchIndex(0)
  }, [searchQuery, activeConvId])

  useEffect(() => {
    const onGlobalKeyDown = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f' && !e.shiftKey && !e.altKey) {
        e.preventDefault()
        setSearchOpen(true)
        requestAnimationFrame(() => searchInputRef.current?.focus())
      } else if (e.key === 'Escape' && searchOpen) {
        setSearchOpen(false)
        setSearchQuery('')
      }
    }
    window.addEventListener('keydown', onGlobalKeyDown)
    return () => window.removeEventListener('keydown', onGlobalKeyDown)
  }, [searchOpen])

  const conversationBots = useMemo(() => {
    return (activeConv?.participants ?? [])
      .filter((p) => p.kind === 'bot' && p.route)
      .map((p) => ({
        ...p,
        displayName: resolveLiveBotDisplayName(scoped, p.route, p.displayName)
      }))
  }, [activeConv, scoped])

  const liveGroupParticipants = useMemo(() => {
    return (activeConv?.participants ?? []).map((p) =>
      p.kind === 'bot' && p.route
        ? { ...p, displayName: resolveLiveBotDisplayName(scoped, p.route, p.displayName) }
        : p
    )
  }, [activeConv, scoped])

  // Item 2: Compute duplicate bot display names in the current group ONLY (for strict disambiguation)
  const duplicateGroupBotNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const p of conversationBots) {
      const norm = normalizeMentionName(p.displayName)
      counts.set(norm, (counts.get(norm) ?? 0) + 1)
    }
    return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([k]) => k))
  }, [conversationBots])

  // Item 3: Authorized bot route keys so `@` popover NEVER exposes isolated/revoked/disabled accounts
  const authorizedGroupRouteKeys = useMemo(() => {
    if (!session || !scoped) return new Set<string>()
    const summary = resolveDiscoverableFriends({
      currentAccountId: session.accountId,
      policy: scoped.policy,
      bots: scoped.bots,
      workspaceContacts: scoped.workspaceContacts
    })
    const keys = new Set<string>()
    for (const f of summary.friends) {
      if (f.bot.visibilityScope === 'owner_only' && activeConv?.participants.some(p =>
        (p.route?.accountId ?? p.accountId ?? session.accountId) !== session.accountId)) continue
      if (f.canMention && relayReady(f.bot, scoped.nodes, wsStatus === 'connected' && profile?.connectionState === 'connected')) keys.add(f.routeKey)
    }
    return keys
  }, [session, scoped, wsStatus, profile, activeConv])
  useEffect(() => {
    setSelectedMentions(prev => prev.filter(r => authorizedGroupRouteKeys.has(buildBotRouteKey(r))))
  }, [authorizedGroupRouteKeys])

  const mentionCandidates = useMemo<GroupMentionCandidate[]>(() => {
    const kind = activeConv?.kind ?? activePreview?.kind ?? 'dm'
    if (kind === 'dm' || !activeMentionSpan) return []
    return buildGroupMentionCandidates({
      participants: liveGroupParticipants,
      authorizedRouteKeys: authorizedGroupRouteKeys,
      query: activeMentionSpan.query
    })
  }, [activeConv?.kind, activePreview?.kind, activeMentionSpan, liveGroupParticipants, authorizedGroupRouteKeys])

  // Keep mentionCursor strictly in bounds when filter shrinks
  useEffect(() => {
    if (mentionCandidates.length === 0) {
      setMentionCursor(0)
    } else if (mentionCursor >= mentionCandidates.length) {
      setMentionCursor(0)
    }
  }, [mentionCandidates.length, mentionCursor])

  const conversationOutbox = useMemo(
    () =>
      (scoped?.offlineOutbox ?? []).filter(
        (item) => item.conversationId === activeConvId && item.kind === 'message'
      ),
    [scoped?.offlineOutbox, activeConvId]
  )

  // Delegations not already rendered inline as chronological collaboration_event messages
  const conversationDelegations = useMemo(() => {
    if (!activeConvId || !scoped) return []
    return scoped.delegations.filter(
      (d) =>
        d.sourceConversationId === activeConvId &&
        !renderedDelegationIds.has(d.delegationId)
    )
  }, [scoped, activeConvId, renderedDelegationIds])

  // RHEA-680 / RHEA-686 Rust Hub FriendCollabRun & FriendCollabThread projections for this conversation
  const collabEnabled = scoped?.collabSupported !== false
  const conversationCollabThreads = useMemo<readonly FriendCollabThread[]>(() => {
    if (!activeConvId || !scoped || !collabEnabled) return []
    return (scoped.collabThreads ?? []).filter((t) => t.sourceConversationId === activeConvId)
  }, [activeConvId, scoped, collabEnabled])

  const collabThreadsById = useMemo(
    () => new Map(conversationCollabThreads.map((t) => [t.collabThreadId, t])),
    [conversationCollabThreads]
  )

  const conversationCollabRuns = useMemo<readonly FriendCollabRun[]>(() => {
    if (!activeConvId || !scoped || !collabEnabled) return []
    return (scoped.collabRuns ?? []).filter((r) => r.sourceConversationId === activeConvId)
  }, [activeConvId, scoped, collabEnabled])

  const activeCollabRunsForConv = useMemo(
    () => conversationCollabRuns.filter((r) => isFriendCollabRunActive(r.state)),
    [conversationCollabRuns]
  )

  const collabRunsById = useMemo(
    () => new Map(conversationCollabRuns.map((r) => [r.runId, r])),
    [conversationCollabRuns]
  )

  const consultationByMessageId = useMemo(() => {
    const byMsg = new Map<string, HubConsultation>()
    for (const { msg } of visibleTimeline) {
      if (!isLegacyOrAuthorBotMessage(msg)) continue
      const consultation = parseHubConsultation(msg.metadata)
      if (consultation) byMsg.set(msg.messageId, consultation)
    }
    return byMsg
  }, [visibleTimeline])

  // Match timeline `collaboration_event` messages to Rust Hub `FriendCollabRun` records (zero duplicate cards)
  const {
    collabRunByMessageId,
    coveredEventMessageIds,
    terminalCollabRunsByAnchorMsgId,
    unanchoredTerminalCollabRuns
  } = useMemo(() => {
    // A reply's own source line already covers these runs, so finished ones get no other card.
    const coveredRunIds = new Set<string>()
    for (const { items } of consultationByMessageId.values()) {
      for (const item of items) if (item.collabRunId) coveredRunIds.add(item.collabRunId)
    }
    for (const run of conversationCollabRuns) {
      if (isHubConsultTopic(run.topicKey)) coveredRunIds.add(run.runId)
    }
    const coveredEvents = new Set<string>()
    const byMsg = new Map<string, FriendCollabRun>()
    const matchedRunIds = new Set<string>()
    const visibleMsgIds = new Set(visibleTimeline.map((e) => e.msg.messageId))

    for (const entry of visibleTimeline) {
      if (entry.parsed?.kind !== 'collaboration_event') continue
      const ev = entry.parsed.event
      const matched =
        (ev.collabRunId ? collabRunsById.get(ev.collabRunId) : undefined) ??
        (ev.requestId ? collabRunsById.get(ev.requestId) : undefined) ??
        conversationCollabRuns.find(
          (r) =>
            !matchedRunIds.has(r.runId) &&
            ((ev.correlationId && r.correlationId === ev.correlationId) ||
              (ev.collabThreadId &&
                r.collabThreadId === ev.collabThreadId &&
                ev.turnIndex !== undefined &&
                r.turnIndex === ev.turnIndex))
        )
      const runId = matched?.runId ?? ev.collabRunId
      const finished = matched
        ? !isFriendCollabRunActive(matched.state)
        : ev.status !== 'running' && ev.status !== 'queued'
      if (runId && finished && coveredRunIds.has(runId)) coveredEvents.add(entry.msg.messageId)
      if (matched) {
        byMsg.set(entry.msg.messageId, matched)
        matchedRunIds.add(matched.runId)
      }
    }

    const byAnchor = new Map<string, FriendCollabRun[]>()
    const unanchored: FriendCollabRun[] = []
    // Render terminal runs chronologically (oldest -> newest) anchored to their triggering message
    const remainingTerminal = [...conversationCollabRuns]
      .filter((r) => !isFriendCollabRunActive(r.state) && !matchedRunIds.has(r.runId) && !coveredRunIds.has(r.runId))
      .sort((a, b) => (a.createdAtMs - b.createdAtMs) || a.runId.localeCompare(b.runId))

    for (const run of remainingTerminal) {
      if (run.sourceMessageId && visibleMsgIds.has(run.sourceMessageId)) {
        const bucket = byAnchor.get(run.sourceMessageId) ?? []
        bucket.push(run)
        byAnchor.set(run.sourceMessageId, bucket)
      } else {
        unanchored.push(run)
      }
    }

    return {
      collabRunByMessageId: byMsg,
      coveredEventMessageIds: coveredEvents,
      terminalCollabRunsByAnchorMsgId: byAnchor,
      unanchoredTerminalCollabRuns: unanchored
    }
  }, [conversationCollabRuns, collabRunsById, consultationByMessageId, visibleTimeline])

  const activeTopicForConv =
    activeConvId && collabEnabled
      ? (scoped?.activeTopicByConversationId?.[activeConvId] ?? null)
      : null

  const openCollabHistory = useCallback((threadId?: string | null) => {
    setCollabHistoryThreadId(threadId ?? null)
    setCollabHistoryOpen(true)
  }, [])

  const handleCancelCollabRun = useCallback(
    async (runId: string) => {
      await cancelFriendCollabRun(runId, 'user_cancelled_from_chat')
    },
    [cancelFriendCollabRun]
  )

  const handleRetryCollabRun = useCallback(
    async (runId: string) => {
      await retryFriendCollabRun(runId)
    },
    [retryFriendCollabRun]
  )

  // B6: ONLY truly active states stay visible in the inline progress bar.
  // Terminal states (`completed`, `failed`, `cancelled`, `timed_out`, `partial`, `revoked`)
  // NEVER stick to the bottom/composer and NEVER drag completed delegations back to the bottom.
  const activeOrPendingDelegations = useMemo(() => {
    const ACTIVE_STATUSES = new Set(['pending_approval', 'queued', 'running', 'blocked'])
    return conversationDelegations.filter((d) => ACTIVE_STATUSES.has(d.status))
  }, [conversationDelegations])

  const inlineCollabMeta = useMemo(
    () =>
      activeOrPendingDelegations.length > 0
        ? summarizeInlineCollaboration(activeOrPendingDelegations)
        : null,
    [activeOrPendingDelegations]
  )

  // Anchor active inline collaboration status to its related bot message (not pinned to composer)
  const collabAnchorMessageId = useMemo(() => {
    if (activeOrPendingDelegations.length === 0 || visibleTimeline.length === 0) return null
    for (let i = visibleTimeline.length - 1; i >= 0; i--) {
      const m = visibleTimeline[i]!.msg
      if (isLegacyOrAuthorBotMessage(m) && m.status !== 'deleted') return m.messageId
    }
    return visibleTimeline[visibleTimeline.length - 1]!.msg.messageId
  }, [activeOrPendingDelegations.length, visibleTimeline])

  const activeRuns = activeConvId
    ? (activeBotRunsByConversationId[activeConvId] ?? EMPTY_ACTIVE_RUNS)
    : EMPTY_ACTIVE_RUNS
  const primaryActiveRun = activeRuns[0] ?? null

  // Item 4: Restore reading position per conversation (or start at bottom on first visit)
  useLayoutEffect(() => {
    const el = timelineRef.current
    if (!el || !draftKey) return
    if (restoredConvKeyRef.current === draftKey) return
    if (syncing && visibleTimeline.length === 0) return

    restoredConvKeyRef.current = draftKey
    const scopeKey = hubScopeKey
    const hasWindowOrJump = Boolean(
      (scopeKey && activeConvId && contextWindowsByScope[scopeKey]?.[activeConvId]) ||
        (pendingPermalinkJump && pendingPermalinkJump.conversationId === activeConvId)
    )
    if (hasWindowOrJump) {
      isAtBottomRef.current = false
      setIsAtBottom(false)
      prevMessageCountRef.current = visibleTimeline.length
      const lastEntry = visibleTimeline[visibleTimeline.length - 1]
      prevLastMessageTextLenRef.current = lastEntry ? lastEntry.msg.text.length : 0
      return
    }
    const saved = getConversationReadingPosition(draftKey)
    if (!saved || saved.atBottom) {
      const bottom = Math.max(0, el.scrollHeight - el.clientHeight)
      el.scrollTop = bottom
      isAtBottomRef.current = true
      setIsAtBottom(true)
      setUnreadWhileScrolledUp(0)
    } else {
      const clampedTop = Math.max(0, Math.min(saved.scrollTop, Math.max(0, el.scrollHeight - el.clientHeight)))
      el.scrollTop = clampedTop
      const dist = el.scrollHeight - clampedTop - el.clientHeight
      const atBottomNow = dist <= BOTTOM_THRESHOLD_PX
      isAtBottomRef.current = atBottomNow
      setIsAtBottom(atBottomNow)
    }
    prevMessageCountRef.current = visibleTimeline.length
    const lastEntry = visibleTimeline[visibleTimeline.length - 1]
    prevLastMessageTextLenRef.current = lastEntry ? lastEntry.msg.text.length : 0
  }, [draftKey, visibleTimeline.length, syncing])

  // Item 4: Auto-follow streaming / new messages ONLY when at bottom; never hijack user scroll!
  useEffect(() => {
    const el = timelineRef.current
    if (!el || !draftKey || restoredConvKeyRef.current !== draftKey) return

    const nextCount = visibleTimeline.length
    const lastEntry = visibleTimeline[visibleTimeline.length - 1]
    const nextLastLen = lastEntry ? lastEntry.msg.text.length : 0
    const addedMessages = nextCount - prevMessageCountRef.current
    const streamedDelta = addedMessages === 0 && nextLastLen !== prevLastMessageTextLenRef.current

    prevMessageCountRef.current = nextCount
    prevLastMessageTextLenRef.current = nextLastLen

    if (addedMessages > 0 || streamedDelta || activeRuns.length > 0) {
      if (isAtBottomRef.current) {
        const targetTop = Math.max(0, el.scrollHeight - el.clientHeight)
        el.scrollTop = targetTop
        saveConversationReadingPosition(draftKey, { scrollTop: targetTop, atBottom: true })
      } else if (addedMessages > 0) {
        const firstNewEntry = visibleTimeline[Math.max(0, nextCount - addedMessages)]
        if (firstNewEntry) {
          setFirstUnreadMessageId((cur) => cur ?? firstNewEntry.msg.messageId)
        }
        setUnreadWhileScrolledUp((prev) => prev + addedMessages)
      }
    }
  }, [draftKey, visibleTimeline, activeRuns.length])

  // Preserve scroll position smoothly when prepending older window chunks (zero jump/jitter)
  useLayoutEffect(() => {
    const prevHeight = pendingPrependScrollHeightRef.current
    const el = timelineRef.current
    if (prevHeight === null || !el) return
    pendingPrependScrollHeightRef.current = null
    const delta = el.scrollHeight - prevHeight
    if (delta > 0) {
      el.scrollTop += delta
    }
  }, [renderWindowSize])

  const windowStart = Math.max(0, visibleTimeline.length - renderWindowSize)
  const renderedTimeline = useMemo(
    () => (windowStart > 0 ? visibleTimeline.slice(windowStart) : visibleTimeline),
    [visibleTimeline, windowStart]
  )

  const handleLoadOlderChunk = useCallback(() => {
    const el = timelineRef.current
    if (el) pendingPrependScrollHeightRef.current = el.scrollHeight
    setRenderWindowSize((prev) => Math.min(visibleTimeline.length, prev + EXPAND_RENDER_STEP))
  }, [visibleTimeline.length])

  const activeContextWindow =
    hubScopeKey && activeConvId
      ? (contextWindowsByScope[hubScopeKey]?.[activeConvId] ?? null)
      : null
  const resolvedRefsForScope = useMemo(
    () => (hubScopeKey ? (resolvedReferencesByScope[hubScopeKey] ?? {}) : {}),
    [hubScopeKey, resolvedReferencesByScope]
  )
  const pairedHubIds = useMemo(
    () =>
      new Set(
        allProfiles
          .filter((p) => Boolean(p.hubId) && p.accounts.length > 0)
          .map((p) => p.hubId!)
      ),
    [allProfiles]
  )
  const activeReturnEntry = useMemo(() => {
    if (!profile?.hubId || navigationReturnStack.length === 0) return null
    for (let i = navigationReturnStack.length - 1; i >= 0; i -= 1) {
      const entry = navigationReturnStack[i]!
      if (entry.hubId === profile.hubId) return entry
    }
    return null
  }, [navigationReturnStack, profile?.hubId])

  const focusAndHighlightMessage = useCallback(
    (targetMessageId: string, selection?: MessageTextQuoteSelector) => {
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current)
        highlightTimerRef.current = null
      }
      setHighlightedMsgId(selection ? null : targetMessageId)
      const tryScroll = (attemptsLeft: number) => {
        const targetEl = timelineRef.current?.querySelector(
          `[data-testid="msg-${targetMessageId}"], [data-testid="long-msg-${targetMessageId}"]`
        ) as HTMLElement | null
        if (targetEl && typeof targetEl.scrollIntoView === 'function') {
          if (selection && timelineRef.current) {
            revealQuote(targetEl, timelineRef.current, selection, () => {
              setHighlightedMsgId(targetMessageId)
              if (highlightTimerRef.current !== null) {
                clearTimeout(highlightTimerRef.current)
              }
              highlightTimerRef.current = setTimeout(() => {
                highlightTimerRef.current = null
                setHighlightedMsgId((cur) => (cur === targetMessageId ? null : cur))
              }, HIGHLIGHT_DURATION_MS)
              targetEl.scrollIntoView({
                block: 'center',
                behavior: prefersReducedMotion() ? 'auto' : 'smooth'
              })
              showNotice('warning', '无法定位原选区')
            })
            return
          }
          targetEl.scrollIntoView({
            block: 'center',
            behavior: prefersReducedMotion() ? 'auto' : 'smooth'
          })
          return
        }
        if (attemptsLeft > 0) {
          requestAnimationFrame(() => tryScroll(attemptsLeft - 1))
        }
      }
      requestAnimationFrame(() => tryScroll(6))
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null
        setHighlightedMsgId((cur) => (cur === targetMessageId ? null : cur))
      }, HIGHLIGHT_DURATION_MS)
    },
    [showNotice]
  )

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current)
      }
    }
  }, [])

  // Restore saved origin scrollTop after cross-conversation return switches back to the origin room
  useEffect(() => {
    const pending = pendingReturnScrollRef.current
    if (!pending || pending.conversationId !== activeConvId) return
    pendingReturnScrollRef.current = null
    requestAnimationFrame(() => {
      const el = timelineRef.current
      if (!el) return
      if (typeof el.scrollTo === 'function') {
        try {
          el.scrollTo({
            top: pending.scrollTop,
            behavior: prefersReducedMotion() ? 'auto' : 'smooth'
          })
        } catch {
          el.scrollTop = pending.scrollTop
        }
      } else {
        el.scrollTop = pending.scrollTop
      }
    })
  }, [activeConvId, visibleTimeline.length])

  // Batch-resolve visible cross-conversation references & draft references on demand (live ACL)
  useEffect(() => {
    if (!hubScopeKey || !session) return
    const missing: HubMessageReference[] = []
    const seen = new Set<string>()
    const collect = (ref: HubMessageReference) => {
      if (isSelection(ref)) return
      const key = buildMessageReferenceKey(ref)
      if (seen.has(key) || resolvedRefsForScope[key]) return
      seen.add(key)
      missing.push(ref)
    }
    for (const entry of renderedTimeline) {
      if (entry.msg.references && entry.msg.references.length > 0) {
        for (const ref of entry.msg.references) collect(ref)
      }
    }
    for (const ref of draftReferences) collect(ref)
    if (missing.length > 0) {
      void resolveMessageReferences(missing)
    }
  }, [hubScopeKey, session, renderedTimeline, draftReferences, resolvedRefsForScope, resolveMessageReferences])

  // Consume pending permalink jump targets delivered by App.tsx (URL load, login redirect, desktop deep link)
  useEffect(() => {
    if (!pendingPermalinkJump || !activeConvId || !profile?.hubId) return
    if (pendingPermalinkJump.hubId && pendingPermalinkJump.hubId !== profile.hubId) return
    const targetConvId = pendingPermalinkJump.conversationId
    const targetMsgId = pendingPermalinkJump.messageId
    setPendingPermalinkJump(null)

    if (targetConvId === activeConvId) {
      const idx = visibleTimeline.findIndex((entry) => entry.msg.messageId === targetMsgId)
      if (idx >= 0) {
        const neededWindow = visibleTimeline.length - idx + 20
        if (neededWindow > renderWindowSize) setRenderWindowSize(neededWindow)
        focusAndHighlightMessage(targetMsgId)
        return
      }
    }
    void loadMessageContext(targetConvId, targetMsgId).then((res) => {
      if (res.ok) {
        focusAndHighlightMessage(res.targetMessageId)
      } else if (res.code !== 'CONTEXT_LOAD_SUPERSEDED') {
        showNotice('warning', res.error)
      }
    })
  }, [
    pendingPermalinkJump,
    activeConvId,
    profile?.hubId,
    visibleTimeline,
    renderWindowSize,
    setPendingPermalinkJump,
    loadMessageContext,
    focusAndHighlightMessage,
    showNotice
  ])

  const handleJumpToMessage = useCallback(
    (targetMessageId: string, targetConversationId?: string, selection?: MessageTextQuoteSelector) => {
      const destConvId = targetConversationId ?? activeConvId
      if (!destConvId || !profile?.hubId) return
      const el = timelineRef.current
      const originScrollTop = el?.scrollTop ?? 0
      const currentTitle =
        activeConv?.title ??
        scoped?.previews.find((p) => p.conversationId === activeConvId)?.title ??
        activeConvId ??
        ''

      const pushOrigin = () => {
        if (!activeConvId) return
        if (destConvId === activeConvId && el) {
          setReturnOriginScrollTop(originScrollTop)
        }
        pushNavigationReturn({
          hubId: profile.hubId!,
          profileId: profile.id,
          conversationId: activeConvId,
          conversationTitle: currentTitle,
          scrollTop: originScrollTop
        })
      }

      if (destConvId === activeConvId) {
        const idx = visibleTimeline.findIndex((entry) => entry.msg.messageId === targetMessageId)
        if (idx >= 0) {
          markExplicitNavigation()
          pushOrigin()
          const neededWindow = visibleTimeline.length - idx + 20
          if (neededWindow > renderWindowSize) {
            setRenderWindowSize(neededWindow)
          }
          focusAndHighlightMessage(targetMessageId, selection)
          return
        }
      }

      // Far history (not in local memory window) OR cross-conversation jump: call Stage 2 /context
      void loadMessageContext(destConvId, targetMessageId).then((res) => {
        if (res.ok) {
          pushOrigin()
          focusAndHighlightMessage(res.targetMessageId, selection)
          if (typeof window !== 'undefined' && window.history?.replaceState) {
            const includeHub = shouldIncludeHubDisambiguationParam(profile, allProfiles)
            const nextPath = includeHub
              ? `/c/${destConvId}/m/${res.targetMessageId}?hub=${profile.hubId}`
              : `/c/${destConvId}/m/${res.targetMessageId}`
            window.history.replaceState(null, '', nextPath)
          }
        } else if (res.code !== 'CONTEXT_LOAD_SUPERSEDED') {
          showNotice('warning', res.error)
        }
      })
    },
    [
      activeConvId,
      activeConv?.title,
      scoped?.previews,
      profile,
      allProfiles,
      visibleTimeline,
      renderWindowSize,
      pushNavigationReturn,
      markExplicitNavigation,
      loadMessageContext,
      focusAndHighlightMessage,
      showNotice
    ]
  )

  const handleReturnToOriginScroll = useCallback(() => {
    const popped = popNavigationReturn()
    const el = timelineRef.current
    const fallbackTop = returnOriginScrollTop
    setReturnOriginScrollTop(null)

    if (popped) {
      if (popped.conversationId !== activeConvId) {
        pendingReturnScrollRef.current = {
          conversationId: popped.conversationId,
          scrollTop: popped.scrollTop
        }
        void selectConversation(popped.conversationId)
        return
      }
      if (activeContextWindow) {
        pendingReturnScrollRef.current = {
          conversationId: popped.conversationId,
          scrollTop: popped.scrollTop
        }
        void exitContextWindowMode(popped.conversationId)
        return
      }
      if (el) {
        if (typeof el.scrollTo === 'function') {
          try {
            el.scrollTo({
              top: popped.scrollTop,
              behavior: prefersReducedMotion() ? 'auto' : 'smooth'
            })
          } catch {
            el.scrollTop = popped.scrollTop
          }
        } else {
          el.scrollTop = popped.scrollTop
        }
      }
      return
    }

    if (!el || fallbackTop === null) return
    if (typeof el.scrollTo === 'function') {
      try {
        el.scrollTo({ top: fallbackTop, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
      } catch {
        el.scrollTop = fallbackTop
      }
    } else {
      el.scrollTop = fallbackTop
    }
  }, [
    popNavigationReturn,
    returnOriginScrollTop,
    activeConvId,
    activeContextWindow,
    selectConversation,
    exitContextWindowMode
  ])

  const handleLoadContextBefore = useCallback(() => {
    if (!activeConvId || !activeContextWindow?.hasBefore || activeContextWindow.loadingBefore) return
    const el = timelineRef.current
    if (el) pendingPrependScrollHeightRef.current = el.scrollHeight
    void loadMoreContextHistory(activeConvId, 'before').then(() => {
      requestAnimationFrame(() => {
        const curEl = timelineRef.current
        const prevHeight = pendingPrependScrollHeightRef.current
        if (curEl && prevHeight !== null) {
          pendingPrependScrollHeightRef.current = null
          const delta = curEl.scrollHeight - prevHeight
          if (delta > 0) curEl.scrollTop += delta
        }
      })
    })
  }, [activeConvId, activeContextWindow, loadMoreContextHistory])

  const handleLoadContextAfter = useCallback(() => {
    if (!activeConvId || !activeContextWindow?.hasAfter || activeContextWindow.loadingAfter) return
    void loadMoreContextHistory(activeConvId, 'after')
  }, [activeConvId, activeContextWindow, loadMoreContextHistory])

  const handleNavigatePermalinkHref = useCallback(
    (href: string): boolean => {
      const parsed = parseMessagePermalink(href, {
        baseOrigin:
          typeof window !== 'undefined' && window.location?.origin
            ? window.location.origin
            : undefined
      })
      if (!parsed.ok) return false
      const matched = matchPermalinkProfile(parsed.target, allProfiles)
      if (matched.status === 'matched') {
        if (matched.profile.id === profile?.id) {
          handleJumpToMessage(parsed.target.messageId, parsed.target.conversationId)
          return true
        }
        if (matched.profile.accounts.length > 0) {
          setPendingPermalinkJump({
            hubId: matched.profile.hubId,
            conversationId: parsed.target.conversationId,
            messageId: parsed.target.messageId,
            origin: parsed.target.origin
          })
          requestSwitchTarget(matched.profile.id, matched.profile.accounts[0]!.accountId)
          return true
        }
        showNotice('warning', `目标消息位于「${matched.profile.displayName}」，请先登录对应 Hub。`)
        return true
      }
      if (matched.status === 'ambiguous') {
        setAmbiguousPermalinkPrompt({
          parsed: parsed.target,
          candidateProfileIds: matched.candidates.map((c) => c.id)
        })
        return true
      }
      showNotice(
        'warning',
        `该链接指向未连接的其他 Hub（${matched.targetLabel}），请先添加并登录对应 Hub。`
      )
      return true
    },
    [
      allProfiles,
      profile?.id,
      handleJumpToMessage,
      setPendingPermalinkJump,
      requestSwitchTarget,
      setAmbiguousPermalinkPrompt,
      showNotice
    ]
  )

  const handleSwitchHubFromCrossRef = useCallback(
    (sourceHubId: string, ref: HubMessageReference) => {
      const targetProfile = allProfiles.find((p) => p.hubId === sourceHubId)
      if (!targetProfile) {
        showNotice('warning', `该引用指向未配对的 Hub（${sourceHubId}），请先添加并登录对应 Hub。`)
        return
      }
      if (targetProfile.accounts.length === 0) {
        showNotice('warning', `请先登录「${targetProfile.displayName}」后再查看该跨 Hub 引用。`)
        return
      }
      setPendingPermalinkJump({
        hubId: sourceHubId,
        conversationId: ref.sourceConversationId,
        messageId: ref.sourceMessageId
      })
      requestSwitchTarget(targetProfile.id, targetProfile.accounts[0]!.accountId)
    },
    [allProfiles, setPendingPermalinkJump, requestSwitchTarget, showNotice]
  )

  const handleTimelineScroll = useCallback(() => {
    const el = timelineRef.current
    if (!el || !draftKeyRef.current) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const atBottomNow = distanceFromBottom <= BOTTOM_THRESHOLD_PX
    isAtBottomRef.current = atBottomNow
    setIsAtBottom(atBottomNow)
    if (atBottomNow) {
      setUnreadWhileScrolledUp(0)
      setFirstUnreadMessageId(null)
    }
    // Load older chunk on demand when scrolling near top of windowed history
    if (el.scrollTop <= 120 && windowStart > 0 && pendingPrependScrollHeightRef.current === null) {
      handleLoadOlderChunk()
    } else if (
      el.scrollTop <= 120 &&
      windowStart === 0 &&
      activeContextWindow?.hasBefore &&
      !activeContextWindow.loadingBefore
    ) {
      handleLoadContextBefore()
    }
    if (
      distanceFromBottom <= 120 &&
      activeContextWindow?.hasAfter &&
      !activeContextWindow.loadingAfter
    ) {
      handleLoadContextAfter()
    }
    saveConversationReadingPosition(draftKeyRef.current, {
      scrollTop: el.scrollTop,
      atBottom: atBottomNow
    })
  }, [
    windowStart,
    handleLoadOlderChunk,
    activeContextWindow,
    handleLoadContextBefore,
    handleLoadContextAfter
  ])

  const syncStatusMeta = useMemo((): { text: string; tone: 'attention' | 'error' | 'muted' } | null => {
    if (wsStatus === 'connected') return null
    if (wsStatus === 'revoked' || profile?.connectionState === 'revoked') {
      return { text: '授权已撤销', tone: 'error' }
    }
    if (profile?.connectionState === 'reauth_required' || session?.authState === 'reauth_required') {
      return { text: '需重新验证 · 草稿与队列已保留', tone: 'attention' }
    }
    if (wsManualDisconnected) {
      return { text: '同步已暂停', tone: 'muted' }
    }
    if (profile?.connectionState === 'offline') {
      return { text: '离线模式', tone: 'attention' }
    }
    if (wsStatus !== 'reconnecting' || profile?.connectionState !== 'connected') {
      return { text: `实时推送 · ${hubRealtimeLabel(wsStatus)}`, tone: 'attention' }
    }
    return { text: '重连实时推送中 · HTTP 可用', tone: 'attention' }
  }, [wsStatus, wsManualDisconnected, profile?.connectionState, session?.authState])

  const promptSlashTitle = activeConv?.title ?? activePreview?.title ?? activeConvId ?? ''
  const promptSlash = usePromptSlashMenu(
    textareaRef,
    draft,
    (next) => updateDraft(next, !editingMsg),
    syncTextareaHeight,
    promptSlashTitle,
    Boolean(activeMentionSpan) || !canWriteMessages,
    draftKey ?? undefined
  )

  const primaryBotParticipant = conversationBots[0]
  const primaryDmRoute =
    (activeConv?.kind ?? activePreview?.kind) === 'dm'
      ? resolveDmPrimaryBotRoute(scoped, activePreview, activeConv)
      : null
  const primaryRoute = primaryBotParticipant?.route ?? primaryDmRoute
  const primaryPlatformId: PlatformId = isKnownPlatformId(primaryRoute?.providerId)
    ? primaryRoute.providerId
    : isKnownPlatformId(primaryBotParticipant?.platformId)
      ? primaryBotParticipant.platformId
      : 'grok'
  const readyDraftAttachments = useMemo(
    () =>
      draftAttachments.filter(
        (a): a is HubDraftAttachment & { uploaded: NonNullable<HubDraftAttachment['uploaded']> } =>
          a.status === 'ready' && Boolean(a.uploaded)
      ),
    [draftAttachments]
  )

  const collabAttachmentCandidates = useMemo<CollabAttachmentCandidate[]>(
    () =>
      readyDraftAttachments.map((att) => ({
        attachmentId: att.uploaded.attachmentId,
        name: att.name,
        mimeType: att.uploaded.sniffedMimeType || att.mimeType,
        sizeBytes: att.uploaded.sizeBytes ?? att.sizeBytes,
        width: att.width,
        height: att.height,
        status: 'staged'
      })),
    [readyDraftAttachments]
  )

  const collabTargetChoices = useMemo(() => {
    const seen = new Set<string>()
    const list: Array<{
      readonly routeKey: string
      readonly displayName: string
      readonly providerId: string
    }> = []
    const addChoice = (routeKey: string, displayName: string, providerId: string) => {
      if (!routeKey || seen.has(routeKey)) return
      seen.add(routeKey)
      list.push({ routeKey, displayName, providerId })
    }
    for (const r of selectedMentions) {
      const rk = buildBotRouteKey(r)
      const p = conversationBots.find((b) => b.route && buildBotRouteKey(b.route) === rk)
      addChoice(rk, p?.displayName ?? r.botId, r.providerId)
    }
    if (primaryBotParticipant?.route) {
      addChoice(
        buildBotRouteKey(primaryBotParticipant.route),
        primaryBotParticipant.displayName,
        primaryBotParticipant.route.providerId
      )
    }
    for (const bot of scoped?.bots ?? []) {
      addChoice(bot.routeKey, bot.displayName, bot.providerId)
    }
    return list
  }, [selectedMentions, conversationBots, primaryBotParticipant, scoped?.bots])

  const effectiveCollabTarget = useMemo(() => {
    if (collabTargetRouteKey) {
      const chosen = collabTargetChoices.find((c) => c.routeKey === collabTargetRouteKey)
      if (chosen) return chosen
    }
    if (collabTargetChoices[0]) return collabTargetChoices[0]
    return {
      routeKey: '',
      displayName: promptSlashTitle || '目标好友',
      providerId: primaryPlatformId
    }
  }, [collabTargetRouteKey, collabTargetChoices, promptSlashTitle, primaryPlatformId])

  const effectiveTargetRelayCaps = useMemo(() => {
    if (!effectiveCollabTarget.routeKey || !scoped?.nodes?.length) return null
    const matched = scoped.nodes.find((n) =>
      n.exposedBotKeys.includes(effectiveCollabTarget.routeKey)
    )
    return matched?.relayMediaCapabilities ?? null
  }, [effectiveCollabTarget.routeKey, scoped?.nodes])

  const defaultCompatibleAttachmentIds = useMemo(
    () =>
      collabAttachmentCandidates
        .filter(
          (candidate) =>
            evaluateCollabAttachmentTargetSupport({
              candidate,
              targetProviderId: effectiveCollabTarget.providerId,
              targetRouteKey: effectiveCollabTarget.routeKey || undefined,
              relayMediaCapabilities: effectiveTargetRelayCaps
            }).supported
        )
        .map((c) => c.attachmentId),
    [collabAttachmentCandidates, effectiveCollabTarget, effectiveTargetRelayCaps]
  )

  const effectiveCollabAuthorizedIds = useMemo(() => {
    const validIds = new Set(collabAttachmentCandidates.map((c) => c.attachmentId))
    if (collabAuthorizedAttachmentIds === null) {
      return defaultCompatibleAttachmentIds
    }
    return collabAuthorizedAttachmentIds.filter((id) => validIds.has(id))
  }, [collabAttachmentCandidates, collabAuthorizedAttachmentIds, defaultCompatibleAttachmentIds])

  const collabUnsupportedCandidateCount =
    collabAttachmentCandidates.length - defaultCompatibleAttachmentIds.length

  useEffect(() => {
    setCollabSelectorOpen(false)
    setCollabTargetRouteKey('')
    setCollabAuthorizedAttachmentIds(null)
  }, [activeConvId])

  useEffect(() => {
    if (readyDraftAttachments.length === 0) {
      setCollabSelectorOpen(false)
      setCollabAuthorizedAttachmentIds(null)
    }
  }, [readyDraftAttachments.length])

  const cancelDirectDmRelayJob = useHubConnectionStore((s) => s.cancelDirectDmRelayJob)
  const dismissDirectDmRelayJob = useHubConnectionStore((s) => s.dismissDirectDmRelayJob)
  const localBots = useBotStore((s) => s.bots)
  const localAccounts = useBotStore((s) => s.accounts)
  const localMessagesMap = useBotStore((s) => s.messages)
  const [matchedLocalBotId, setMatchedLocalBotId] = useState<string | null>(null)
  const earlyPrimaryDmRouteKey = primaryDmRoute ? buildBotRouteKey(primaryDmRoute) : undefined
  useEffect(() => {
    if (!earlyPrimaryDmRouteKey || !profile?.hubId || !session?.accountId || !session?.deviceId) {
      setMatchedLocalBotId(null)
      return
    }
    let stale = false
    void buildLocalRouteMapping(
      profile.hubId,
      session.accountId,
      session.deviceId,
      localBots,
      localAccounts
    )
      .then((res) => {
        if (!stale) setMatchedLocalBotId(res.routeKeyToLocalBotId.get(earlyPrimaryDmRouteKey) ?? null)
      })
      .catch(() => undefined)
    return () => {
      stale = true
    }
  }, [earlyPrimaryDmRouteKey, profile?.hubId, session?.accountId, session?.deviceId, localBots, localAccounts])

  if (!profile || !session || !scoped || !activeConvId) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-main p-8 text-center">
        <FileText className="size-7 text-ink-faint" aria-hidden />
        <p className="mt-2 text-[14px] font-medium text-ink">选择一个会话</p>
      </div>
    )
  }

  void hubConvPrefsVersion
  const convTitle = resolveLiveConversationTitle({
    scoped,
    preview: activePreview,
    conv: activeConv,
    localRenamedTitle: getLocalHubConversationRenamedTitle(hubScopeKey, activeConvId),
    fallbackTitle: activeConvId
  })
  const convKind = activeConv?.kind ?? activePreview?.kind ?? 'dm'
  const participantCount = activeConv?.participants.length ?? 0
  const primaryDirBot = primaryRoute
    ? scoped.bots.find((b) => b.routeKey === buildBotRouteKey(primaryRoute) || buildBotRouteKey(b.route) === buildBotRouteKey(primaryRoute))
    : undefined
  const primaryAvailability =
    convKind === 'dm'
      ? primaryDirBot
        ? resolveHubBotAvailability({
            bot: primaryDirBot,
            nodes: scoped.nodes
          })
        : resolveBotAvailability({
            providerId: primaryPlatformId,
            providerAuthState: 'unauthenticated',
            nodeHealth: 'offline'
          })
      : null
  const primaryAvatarHealthStatus = primaryAvailability
    ? primaryAvailability.dotTone === 'online'
      ? 'online'
      : primaryAvailability.dotTone === 'attention'
        ? 'attention'
        : primaryAvailability.dotTone === 'error'
          ? 'error'
          : 'offline'
    : 'online'
  const officialWebUrl = convKind === 'dm' ? getOfficialHttpsUrl(primaryPlatformId) : null
  const renderedMessageIds = new Set(visibleTimeline.map((entry) => entry.msg.messageId))

  const hubContextInspection: BotContextInspection | null = contextInspectorOpen
    ? {
        turnId: `hub_${activeConvId}_${rawMessages.length}`,
        botId: primaryBotParticipant?.route?.botId ?? activeConvId,
        botName: convTitle,
        platformId: primaryPlatformId,
        platformName: platformDisplayName(primaryPlatformId),
        accountLabel: session.accountId,
        compiledAt: Date.now(),
        estimatedTokens: rawMessages.reduce((sum, m) => sum + Math.max(1, Math.ceil(m.text.length / 3)), 0),
        tokenBudget: 128_000,
        totalChars: rawMessages.reduce((sum, m) => sum + m.text.length, 0),
        duplicateBytes: 0,
        duplicateRate: 0,
        compiledPrompt: rawMessages
          .slice(-20)
          .map((m) => `[${m.authorId}] ${m.text}`)
          .join('\n\n'),
        cursor: {
          mode: 'stateful',
          providerSessionId: activeConvId,
          cursorPosition: activeConv?.latestSeq ?? rawMessages.length,
          totalMessages: rawMessages.length
        },
        includedItems: rawMessages.slice(-20).map((m) => ({
          id: m.messageId,
          kind: m.replyToMessageId ? 'quote' : 'raw_message',
          title: `${m.authorId} · seq #${m.seq}`,
          author: m.authorId,
          preview: m.text.slice(0, 140),
          chars: m.text.length,
          estimatedTokens: Math.max(1, Math.ceil(m.text.length / 3)),
          sourceMessageIds: [m.messageId]
        })),
        excludedItems: [],
        sensitivityAlerts: []
      }
    : null

  const refreshMentionSpan = (nextText: string, cursorPos: number) => {
    if (convKind === 'dm') {
      setActiveMentionSpan(null)
      return
    }
    const span = detectActiveMentionAtCursor(nextText, cursorPos)
    setActiveMentionSpan(span)
    if (!span) setMentionCursor(0)
  }

  const handleSelectMentionCandidate = (candidate: GroupMentionCandidate) => {
    const span = activeMentionSpan
    if (!span) return
    const { nextText, nextCursor } = insertGroupMentionAtSpan(draft, span, candidate)
    updateDraft(nextText, !editingMsg)
    setSelectedMentions((prev) =>
      prev.some((r) => buildBotRouteKey(r) === candidate.routeKey)
        ? prev
        : [...prev, candidate.route]
    )
    setActiveMentionSpan(null)
    setMentionCursor(0)
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      try {
        el.setSelectionRange(nextCursor, nextCursor)
      } catch {
        /* ignore non-selectable environments */
      }
    })
  }

  const removeSelectedMention = (routeKey: string) => {
    setSelectedMentions((prev) => prev.filter((r) => buildBotRouteKey(r) !== routeKey))
  }

  const providerAttachmentCap = isProviderAttachmentSupported(
    convKind === 'dm' ? primaryPlatformId : undefined
  )
  const hasBlockingAttachments = draftAttachments.some((a) => a.status !== 'ready')
  const consultAvailable =
    convKind === 'dm' && profile.capabilities?.includes(HUB_CONSULT_CAPABILITY) === true
  const consultCandidates = consultAvailable
    ? hubConsultCandidates(
        scoped.bots,
        scoped.nodes,
        session.accountId,
        primaryRoute ? buildBotRouteKey(primaryRoute) : undefined
      )
    : []
  const canSubmitCurrentDraft =
    canWriteMessages &&
    !sending &&
    !hasBlockingAttachments &&
    (draft.trim().length > 0 ||
      (!editingMsg && consultTargets.length === 0 && readyDraftAttachments.length > 0))

  const uploadSingleDraftItem = async (
    scopeKey: string,
    convId: string,
    item: HubDraftAttachment,
    dataBase64: string
  ) => {
    updateDraftAttachmentsForScope(scopeKey, (prev) =>
      prev.map((a) =>
        a.localId === item.localId
          ? { ...a, status: 'uploading', errorMessage: undefined, dataBase64 }
          : a
      )
    )
    const res = await uploadAttachment(convId, {
      name: item.name,
      mimeType: item.mimeType,
      dataBase64,
      idempotencyKey: item.idempotencyKey,
      origin: item.origin
    })
    if (res.ok) {
      updateDraftAttachmentsForScope(scopeKey, (prev) =>
        prev.map((a) =>
          a.localId === item.localId
            ? {
                ...a,
                status: 'ready',
                uploaded: res.attachment,
                errorMessage: undefined,
                // Free raw base64 once uploaded; thumbnail previewDataUrl stays compact for UI
                dataBase64: undefined
              }
            : a
        )
      )
    } else {
      updateDraftAttachmentsForScope(scopeKey, (prev) =>
        prev.map((a) =>
          a.localId === item.localId
            ? {
                ...a,
                status: 'failed',
                errorMessage: res.error,
                dataBase64
              }
            : a
        )
      )
    }
  }

  const enqueueDraftFiles = async (files: readonly File[]) => {
    if (!draftKey || !activeConvId || files.length === 0 || !canWriteMessages) return
    const scopeKey = draftKey
    const convId = activeConvId
    let existingCount = draftAttachmentsRef.current.length

    for (const file of files) {
      const initial = createInitialHubDraftAttachment(file)
      const check = validateHubDraftFile({
        name: initial.name,
        mimeType: initial.mimeType,
        sizeBytes: initial.sizeBytes,
        existingCount,
        providerId: convKind === 'dm' ? primaryPlatformId : undefined
      })
      if (!check.ok) {
        updateDraftAttachmentsForScope(scopeKey, (prev) => [
          ...prev,
          { ...initial, status: check.status, errorMessage: check.errorMessage }
        ])
        continue
      }
      existingCount += 1
      updateDraftAttachmentsForScope(scopeKey, (prev) => [...prev, initial])
      try {
        const base64 = await readBrowserFileToBase64(file)
        const previewDataUrl = HUB_IMAGE_MIMES.has(initial.mimeType)
          ? `data:${initial.mimeType};base64,${base64}`
          : undefined
        updateDraftAttachmentsForScope(scopeKey, (prev) =>
          prev.map((a) =>
            a.localId === initial.localId ? { ...a, previewDataUrl, dataBase64: base64 } : a
          )
        )
        void uploadSingleDraftItem(scopeKey, convId, initial, base64)
      } catch (err) {
        const message = err instanceof Error ? err.message : '读取文件失败'
        updateDraftAttachmentsForScope(scopeKey, (prev) =>
          prev.map((a) =>
            a.localId === initial.localId ? { ...a, status: 'failed', errorMessage: message } : a
          )
        )
      }
    }
  }

  const handleRetryDraftAttachment = (localId: string) => {
    if (!draftKey || !activeConvId) return
    const item = draftAttachments.find((a) => a.localId === localId)
    if (!item || !item.dataBase64) return
    void uploadSingleDraftItem(draftKey, activeConvId, item, item.dataBase64)
  }

  const handleRemoveDraftAttachment = (localId: string) => {
    if (!draftKey) return
    updateDraftAttachmentsForScope(draftKey, (prev) => prev.filter((a) => a.localId !== localId))
  }

  const handleComposerPaste = (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    if (!canWriteMessages || editingMsg) return
    const files = extractClipboardAttachmentFiles(e.clipboardData)
    if (files.length > 0) {
      e.preventDefault()
      void enqueueDraftFiles(files)
      return
    }
    const pastedText = e.clipboardData?.getData?.('text/plain') ?? ''
    if (pastedText) {
      const extracted = extractMessageReferencesFromText(
        pastedText,
        allProfiles,
        profile?.hubId ?? null,
        MAX_REFERENCES_PER_MESSAGE
      )
      if (extracted.length > 0) {
        setDraftReferences((prev) => {
          const byKey = new Map<string, HubMessageReference>()
          for (const item of prev) byKey.set(buildMessageReferenceKey(item), item)
          for (const item of extracted) byKey.set(buildMessageReferenceKey(item), item)
          return [...byKey.values()].slice(0, MAX_REFERENCES_PER_MESSAGE)
        })
      }
    }
  }

  const handleComposerDragOver = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!canWriteMessages || editingMsg) return
    if (Array.from(e.dataTransfer.types ?? []).includes('Files')) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      if (!dragOverComposer) setDragOverComposer(true)
    }
  }

  const handleComposerDragLeave = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDragOverComposer(false)
    }
  }

  const handleComposerDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragOverComposer(false)
    if (!canWriteMessages || editingMsg) return
    const files = Array.from(e.dataTransfer.files ?? [])
    if (files.length > 0) {
      void enqueueDraftFiles(files)
    }
  }

  const handleJumpSearchMatch = (delta: number) => {
    if (searchMatchIds.length === 0) return
    const nextIdx = (searchMatchIndex + delta + searchMatchIds.length) % searchMatchIds.length
    setSearchMatchIndex(nextIdx)
    const targetId = searchMatchIds[nextIdx]
    if (targetId) handleJumpToMessage(targetId)
  }

  const buildHubTranscriptDocument = (): TranscriptDocument => {
    const participants = (activeConv?.participants ?? []).map((p) => ({
      name:
        p.kind === 'bot' && p.route
          ? resolveLiveBotDisplayName(scoped, p.route, p.displayName)
          : p.displayName,
      role: (p.kind === 'bot' ? 'bot' : 'user') as 'bot' | 'user',
      platform: p.route?.providerId ?? p.platformId
    }))
    const messages = visibleTimeline
      .filter((entry) => entry.msg.status !== 'deleted')
      .map(({ msg }) => {
        const isBot = isLegacyOrAuthorBotMessage(msg)
        const sender =
          msg.authorDisplayName ??
          (activeConv?.participants ?? []).find((p) => p.participantId === msg.authorId)?.displayName ??
          (isBot ? convTitle : '我')
        const quoted = !msg.references?.some(isSelection) && msg.replyToMessageId
          ? rawMessages.find((m) => m.messageId === msg.replyToMessageId)
          : undefined
        return {
          sender,
          role: (isBot ? 'assistant' : 'user') as 'assistant' | 'user',
          timestamp: msg.createdAtMs,
          text: msg.text,
          ...(quoted ? { quote: quoted.text.slice(0, 140) } : {}),
          ...(msg.attachments && msg.attachments.length > 0
            ? {
                attachments: msg.attachments.map((att) => ({
                  kind: (att.mimeType.startsWith('image/') ? 'image' : 'file') as 'image' | 'file',
                  name: att.name,
                  mimeType: att.mimeType,
                  size: att.sizeBytes
                }))
              }
            : {})
        }
      })
    return {
      kind: convKind === 'dm' ? 'bot' : 'room',
      title: convTitle,
      exportedAt: Date.now(),
      ...(convKind === 'dm'
        ? { platform: { id: primaryPlatformId, name: platformDisplayName(primaryPlatformId) } }
        : {}),
      participants,
      messages
    }
  }

  const submitCurrentDraft = async () => {
    const clean = draft.trim()
    const attachmentIds = !editingMsg
      ? readyDraftAttachments.map((a) => a.uploaded.attachmentId)
      : []
    if ((!clean && attachmentIds.length === 0) || sending || hasBlockingAttachments) return
    setSending(true)
    setActiveMentionSpan(null)
    try {
      if (editingMsg) {
        const ok = await editMessage(activeConvId, editingMsg.messageId, clean, editingMsg.version)
        if (ok) {
          setEditingMsg(null)
          setDraftState(draftKey ? getPersistedComposerDraft(draftKey) : '')
        }
      } else {
        // Only pass explicit `authorizedAttachmentIds` when the user actively narrowed/edited
        // the selection in `CollabAttachmentSelector` (`collabAuthorizedAttachmentIds !== null`).
        // Never silently strip `attachmentIds` to `[]` based on heuristic target preview, so
        // Rust Hub's authoritative capability/ACL gate can forward to multimodal friends or
        // return an honest unsupported-media rejection.
        const hasExplicitCollabSubset =
          attachmentIds.length > 0 && collabAuthorizedAttachmentIds !== null
        const inlineRefs = extractMessageReferencesFromText(
          clean,
          allProfiles,
          profile?.hubId ?? null,
          MAX_REFERENCES_PER_MESSAGE
        )
        const mergedRefMap = new Map<string, HubMessageReference>()
        for (const r of draftReferences) mergedRefMap.set(buildMessageReferenceKey(r), r)
        for (const r of inlineRefs) mergedRefMap.set(buildMessageReferenceKey(r), r)
        let outgoingReferences = [...mergedRefMap.values()]
        if (replyTarget?.selection) {
          if (!profile?.hubId) return
          outgoingReferences = withSelection(outgoingReferences, {
            sourceHubId: profile.hubId, sourceConversationId: activeConvId,
            sourceMessageId: replyTarget.messageId, selection: replyTarget.selection
          })
          if (outgoingReferences.length > MAX_REFERENCES_PER_MESSAGE) {
            showNotice('warning', '引用过多，请移除一条后重试')
            return
          }
        }
        outgoingReferences = outgoingReferences.slice(0, MAX_REFERENCES_PER_MESSAGE)

        const isMainSessionGrokTurn = Boolean(
          convKind === 'dm' && primaryDirBot && requiresMainSessionForDirectDm(primaryDirBot.providerId)
        )
        const consulting = consultTargets.length > 0 || (consultAvailable && isHubConsultCommand(clean))
        const hadMainSessionQuote = Boolean(
          isMainSessionGrokTurn && !consulting && (replyTarget || outgoingReferences.length > 0)
        )
        const res = await sendMessage({
          conversationId: activeConvId,
          text: clean,
          replyToMessageId: replyTarget?.messageId,
          mentions: selectedMentions.length > 0 ? selectedMentions : undefined,
          attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
          references: outgoingReferences.length > 0 ? outgoingReferences : undefined,
          ...(consultTargets.length > 0 ? { consultTargets } : {}),
          ...(hasExplicitCollabSubset
            ? { authorizedAttachmentIds: effectiveCollabAuthorizedIds }
            : {})
        })
        if (res.ok) {
          if (hadMainSessionQuote) {
            showNotice('info', '主会话直聊不会把引用摘录写入 Grok 官方对话，Grok 仅收到本次输入正文。')
          }
          updateDraft('')
          if (draftKey) {
            updateDraftAttachmentsForScope(draftKey, () => [])
          }
          setCollabSelectorOpen(false)
          setCollabAuthorizedAttachmentIds(null)
          setReplyTarget(null)
          setDraftReferences([])
          setSelectedMentions([])
          setConsultTargets([])
          setComposerExpanded(false)
          if (textareaRef.current) {
            textareaRef.current.style.height = `${DEFAULT_MIN_TEXTAREA_PX}px`
          }
          // Item 4: Always auto-scroll to bottom immediately after sending a message
          requestAnimationFrame(() => scrollTimelineToBottom(false))
        }
      }
    } finally {
      setSending(false)
    }
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    await submitCurrentDraft()
  }

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const isImeComposing =
      composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229

    // IME composition safety: never submit or swallow characters while composing
    if (isImeComposing) return

    if (!activeMentionSpan && promptSlash.handleKey(e)) return

    if (activeMentionSpan && mentionCandidates.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setMentionCursor((c) => (c + 1) % mentionCandidates.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setMentionCursor((c) => (c - 1 + mentionCandidates.length) % mentionCandidates.length)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        const picked = mentionCandidates[mentionCursor] ?? mentionCandidates[0]
        if (picked) handleSelectMentionCandidate(picked)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setActiveMentionSpan(null)
        return
      }
    } else if (activeMentionSpan && e.key === 'Escape') {
      e.preventDefault()
      setActiveMentionSpan(null)
      return
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void submitCurrentDraft()
    }
  }

  const handleOpenNativeSession = (fallback: NativeWebFallback, envelope?: RichMessageEnvelope) => {
    const platformId = envelope?.platformId ?? 'grok'
    if (!isSafeActionUrl(fallback.url, platformId)) {
      return
    }
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(fallback.url, '_blank', 'noopener,noreferrer')
    }
  }

  const handleCopy = (id: string, text: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => undefined)
    }
    setCopiedId(id)
    setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500)
  }

  const handleCopyMessageLink = (msg: HubMessageView) => {
    const includeHub = shouldIncludeHubDisambiguationParam(profile, allProfiles)
    const built = buildMessagePermalink({
      publicOrigin: profile.publicOrigin,
      endpointUrl: profile.endpointUrl,
      hubId: profile.hubId,
      conversationId: activeConvId,
      messageId: msg.messageId,
      seq: msg.seq,
      includeHubParam: includeHub
    })
    if (!built.ok) {
      showNotice('warning', built.message)
      return
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(built.url).catch(() => undefined)
    }
    showNotice('success', '已复制消息链接')
  }

  const openMessageContextMenu = (
    payload: Omit<MessageContextMenuState, 'x' | 'y'>,
    clientX: number,
    clientY: number
  ) => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800
    const menuWidth = 188
    const menuHeight = 220
    const x = Math.max(12, Math.min(clientX, vw - menuWidth - 12))
    const y = Math.max(12, Math.min(clientY, vh - menuHeight - 12))
    setMsgContextMenu({ ...payload, x, y })
  }

  const handleBubbleContextMenu = (
    e: ReactMouseEvent<HTMLElement>,
    payload: Omit<MessageContextMenuState, 'x' | 'y'>
  ) => {
    if (window.getSelection?.()?.isCollapsed === false) return
    e.preventDefault()
    e.stopPropagation()
    openMessageContextMenu(payload, e.clientX, e.clientY)
  }

  const clearLongPressTimer = () => {
    if (longPressTimerRef.current !== null) {
      clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
    longPressOriginRef.current = null
  }

  const handleBubblePointerDown = (
    e: ReactPointerEvent<HTMLElement>,
    payload: Omit<MessageContextMenuState, 'x' | 'y'>
  ) => {
    if (e.pointerType !== 'touch') return
    clearLongPressTimer()
    if (typeof Element !== "undefined" && e.target instanceof Element && e.target.closest("[data-quote-source-message-id]")) return
    const x = e.clientX
    const y = e.clientY
    longPressOriginRef.current = { x, y }
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null
      // Respect active OS text selection so long-press never fights copy selection
      const sel = typeof window !== 'undefined' ? window.getSelection?.()?.toString() : ''
      if (sel || window.getSelection?.()?.isCollapsed === false) return
      openMessageContextMenu(payload, x, y)
    }, 450)
  }

  const handleBubblePointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    if (!longPressOriginRef.current || longPressTimerRef.current === null) return
    const dx = Math.abs(e.clientX - longPressOriginRef.current.x)
    const dy = Math.abs(e.clientY - longPressOriginRef.current.y)
    if (dx > 10 || dy > 10) clearLongPressTimer()
  }

  // RHEA-940 P2-7: Filter out hydrated Grok transcript entries tagged by exact delivered relay
  // entry ID (`relayedViaHub === true`) so local history refresh never duplicates Hub turns
  // into the "unsynced local history" folding section (zero timestamp truncation).
  const legacyLocalMessages = matchedLocalBotId
    ? (localMessagesMap[matchedLocalBotId] ?? []).filter((m) => m.relayedViaHub !== true)
    : []
  const activeAlert =
    scoped.offlineNodeAlert?.conversationId === activeConvId ? scoped.offlineNodeAlert : null
  const rawRelayJobs = scoped.directDmRelayJobsByConversationId?.[activeConvId] ?? []
  const dismissedRelayJobIds = scoped.dismissedRelayJobIdsByConversationId?.[activeConvId] ?? []
  const activeRelayJobs = selectVisibleDirectDmRelayJobs({
    convKind,
    jobs: rawRelayJobs,
    messages: rawMessages,
    dismissedJobIds: dismissedRelayJobIds,
    nowMs: Date.now() + (profile?.clockOffsetMs ?? 0)
  })
  const primaryRouteKey = primaryRoute ? buildBotRouteKey(primaryRoute) : undefined
  const isDesktopLocalNodeDm = Boolean(
    convKind === 'dm' &&
      primaryRouteKey &&
      (primaryDirBot?.locality === 'desktop_local_node' ||
        Boolean(primaryDirBot?.executionNodeId) ||
        scoped.nodes.some(
          (n) =>
            n.directDmBotKeys?.includes(primaryRouteKey) ||
            n.exposedBotKeys.includes(primaryRouteKey) ||
            n.catalogBotKeys?.includes(primaryRouteKey)
        ))
  )
  const isMainSessionGrokDm = Boolean(
    convKind === 'dm' && primaryDirBot && requiresMainSessionForDirectDm(primaryDirBot.providerId)
  )
  const hasSyncedBotReply = visibleTimeline.some(({ msg }) => isLegacyOrAuthorBotMessage(msg))
  const snapshotLoadError = scoped.snapshotErrorByConversationId?.[activeConvId]
  const showRemoteLocalHistoryNotice =
    isDesktopLocalNodeDm &&
    !searchQuery &&
    !snapshotLoadError &&
    (visibleTimeline.length === 0 || (legacyLocalMessages.length === 0 && !hasSyncedBotReply))
  const formatCancellationLabel = (outcome?: string): string => {
    switch (outcome) {
      case 'queued_cancelled':
        return '已从离线队列取消（未发送）'
      case 'remote_interrupted':
        return isMainSessionGrokDm
          ? '已请求中断（Grok 可能仍会完成并保留这条消息）'
          : '已请求远端中断'
      case 'local_wait_aborted':
        return isMainSessionGrokDm
          ? '已停止等待（Grok 可能仍会完成并保留这条消息）'
          : '已停止等待（远端可能仍在收尾）'
      case 'revoked_cancelled':
        return '已因撤权终止'
      default:
        return isMainSessionGrokDm
          ? '已取消（Grok 可能仍会完成并保留这条消息）'
          : '已取消'
    }
  }

  const renderConsultationSource = (messageId: string) => {
    const consultation = consultationByMessageId.get(messageId)
    return consultation ? (
      <HubConsultationSource
        messageId={messageId}
        consultation={consultation}
        runsById={collabRunsById}
        onFetchMediaBlob={handleFetchCollabMediaBlob}
      />
    ) : null
  }

  const renderCollaborationEventCard = (msg: HubMessageView, ev: HubCollaborationEventData) => {
    // RHEA-686: If this timeline event binds to a Rust Hub FriendCollabRun, upgrade the
    // existing RHEA-677 collapsible card in-place (zero duplicate cards!).
    const boundCollabRun = collabRunByMessageId.get(msg.messageId)
    if (boundCollabRun) {
      return (
        <FriendCollabRunCard
          key={msg.messageId}
          run={boundCollabRun}
          thread={collabThreadsById.get(boundCollabRun.collabThreadId)}
          fallbackQuestion={ev.question}
          fallbackReply={ev.rawReply}
          onCancelRun={handleCancelCollabRun}
          onRetryRun={handleRetryCollabRun}
          onOpenHistory={(threadId) => openCollabHistory(threadId)}
          onFetchMediaBlob={handleFetchCollabMediaBlob}
          testIdPrefix="collab-run-card"
        />
      )
    }

    const linkedDelegation = ev.delegationId
      ? scoped.delegations.find((d) => d.delegationId === ev.delegationId)
      : undefined
    const callerName = ev.callerDisplayName ?? primaryBotParticipant?.displayName ?? convTitle
    const callerPlatform: PlatformId = isKnownPlatformId(ev.callerProviderId)
      ? ev.callerProviderId
      : primaryPlatformId
    const callerSeed = ev.callerRouteKey ?? primaryBotParticipant?.route
      ? (ev.callerRouteKey ?? buildBotRouteKey(primaryBotParticipant!.route!))
      : activeConvId
    const targetPlatform: PlatformId = isKnownPlatformId(ev.targetProviderId)
      ? ev.targetProviderId
      : 'gemini'
    const targetSeed =
      ev.targetRouteKey ??
      (ev.targetProviderId && ev.targetAccountId && ev.targetBotId
        ? `${profile.hubId ?? 'hub'}::${ev.targetProviderId}::${ev.targetAccountId}::${ev.targetBotId}`
        : `collab-target-${ev.targetDisplayName}`)
    const eventMediaRunLike = {
      runId: msg.messageId,
      forwardedAttachmentCount: ev.forwardedAttachmentCount,
      outputArtifactCount: ev.outputArtifactCount,
      mediaDeliveryStatus: ev.mediaDeliveryStatus,
      unsupportedMediaReason: ev.unsupportedMediaReason
    }
    const eventMediaPres = resolveCollabMediaPresentation(eventMediaRunLike)
    const statusText =
      eventMediaPres.isErrorStatus && ev.status === 'completed'
        ? eventMediaPres.status === 'source_deleted'
          ? '源附件已失效'
          : eventMediaPres.status === 'denied'
            ? '媒体权限受限'
            : '媒体未支持'
        : collabStatusLabel(ev.status)
    const isAbnormal =
      ev.status === 'failed' || ev.status === 'revoked' || eventMediaPres.isErrorStatus
    const isRunning = ev.status === 'running' || ev.status === 'queued'
    const jumpConvId =
      ev.delegationConversationId ?? linkedDelegation?.delegationConversationId ?? undefined
    const canJump = Boolean(jumpConvId && scoped.conversationsById[jumpConvId])
    const questionText = ev.question ?? linkedDelegation?.instruction
    const replyText = ev.rawReply ?? linkedDelegation?.replyText

    return (
      <div
        key={msg.messageId}
        data-testid={`collab-event-card-${msg.messageId}`}
        data-collab-status={ev.status}
        className="mx-auto max-w-[740px]"
      >
        <CollapsibleSection
          id={`collab-detail:msg:${msg.messageId}`}
          variant="inline"
          defaultOpen={false}
          keepMounted={false}
          headerTestId={`collab-event-toggle-${msg.messageId}`}
          leading={
            <span className="inline-flex items-center gap-1" aria-hidden>
              <HubBotAvatar
                emoji=""
                seed={callerSeed}
                platformId={callerPlatform}
                size="xs"
                ringClassName="ring-surface"
              />
              <ArrowRight className="size-3 text-ink-faint" />
              <HubBotAvatar
                emoji=""
                seed={targetSeed}
                platformId={targetPlatform}
                size="xs"
                ringClassName="ring-surface"
              />
            </span>
          }
          title={
            <span className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 whitespace-normal">
              <span className="min-w-0 max-w-full break-words font-medium text-ink">
                {callerName} → {ev.targetDisplayName}
              </span>
              <CollabMediaDeliveryBadges
                run={eventMediaRunLike}
                testIdPrefix="collab-event-media"
              />
              <span className="shrink-0 text-[11px] text-ink-muted">· {statusText}</span>
            </span>
          }
          exceptionSummary={
            isAbnormal ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-status-error/12 px-2 py-0.2 text-[10.5px] font-medium text-status-error-ink">
                <AlertCircle className="size-3" aria-hidden />
                {statusText}
              </span>
            ) : isRunning ? (
              <Loader2 className="size-3 animate-spin text-ink-muted motion-reduce:animate-none" aria-hidden />
            ) : undefined
          }
          badge={
            <span className="text-[10.5px] tabular-nums text-ink-faint">
              {formatTime(msg.createdAtMs)}
            </span>
          }
          bodyClassName="space-y-2 bg-main text-[12px]"
        >
          <div
            data-testid={`collab-event-details-${msg.messageId}`}
            className="space-y-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-ink-secondary">
              <span>
                参与人：
                <strong className="font-medium text-ink">{callerName}</strong>
                {' → '}
                <strong className="font-medium text-ink">{ev.targetDisplayName}</strong>
                {ev.targetAccountAlias ? `（${ev.targetAccountAlias}）` : ''}
                {ev.targetProviderId ? ` · ${platformDisplayName(targetPlatform)}` : ''}
              </span>
              {canJump && jumpConvId && (
                <button
                  type="button"
                  data-testid={`collab-event-jump-${msg.messageId}`}
                  onClick={() => void selectConversation(jumpConvId)}
                  className="inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
                >
                  <ExternalLink className="size-3" aria-hidden />
                  查看独立会话
                </button>
              )}
            </div>

            {eventMediaPres.isErrorStatus && eventMediaPres.honestReason && (
              <div
                role="alert"
                data-testid={`collab-event-media-alert-${msg.messageId}`}
                className="rounded-lg bg-status-attention/12 px-2.5 py-1.5 text-[11.5px] text-status-attention-ink"
              >
                {eventMediaPres.honestReason}
              </div>
            )}

            {questionText && (
              <div className="rounded-lg bg-sunken/60 px-2.5 py-1.5">
                <span className="block text-[10.5px] font-medium text-ink-muted">核心问题</span>
                <p className="mt-0.5 whitespace-pre-wrap text-ink">{questionText}</p>
              </div>
            )}

            {replyText && (
              <div className="rounded-lg border border-line/70 bg-surface px-2.5 py-1.5">
                <span className="block text-[10.5px] font-medium text-ink-muted">
                  原始答复（来源：{ev.targetDisplayName}）
                </span>
                <div className="mt-0.5 text-ink">
                  <MarkdownText text={replyText} />
                </div>
              </div>
            )}

            {ev.errorReason && (
              <p className="rounded-lg bg-status-error/10 px-2.5 py-1.5 text-[11.5px] text-status-error-ink">
                {ev.errorReason}
              </p>
            )}

            {/* Preserved source & audit trail metadata */}
            <dl
              data-testid={`collab-event-audit-${msg.messageId}`}
              className="flex flex-wrap gap-x-3 gap-y-1 border-t border-line/60 pt-1.5 font-mono text-[10.5px] text-ink-faint"
            >
              {ev.delegationId && <span>delegationId: {ev.delegationId}</span>}
              {ev.requestId && <span>requestId: {ev.requestId}</span>}
              {ev.correlationId && <span>correlationId: {ev.correlationId}</span>}
              {ev.auditId && <span>auditId: {ev.auditId}</span>}
              {ev.targetBotId && (
                <span>
                  route: {profile.hubId ?? 'hub'}::{ev.targetProviderId ?? targetPlatform}::
                  {ev.targetAccountId ?? session.accountId}::{ev.targetBotId}
                </span>
              )}
            </dl>
          </div>
        </CollapsibleSection>
      </div>
    )
  }

  const renderInlineCollabLine = () => {
    if (!inlineCollabMeta || activeOrPendingDelegations.length === 0) return null
    const firstDel = activeOrPendingDelegations[0]!
    const targetPlatform: PlatformId = isKnownPlatformId(firstDel.targetProviderId)
      ? firstDel.targetProviderId
      : 'gemini'
    return (
      <div className="mt-1.5 max-w-[85%] sm:max-w-[74%]" data-testid="inline-collab-status">
        <CollapsibleSection
          id={`collab-detail:inline:${activeConvId}`}
          variant="inline"
          open={collabDetailsOpen}
          onOpenChange={setCollabDetailsOpen}
          keepMounted={false}
          headerTestId="inline-collab-toggle"
          leading={
            <span className="inline-flex items-center gap-1" aria-hidden>
              <HubBotAvatar
                emoji=""
                seed={primaryBotParticipant?.route ? buildBotRouteKey(primaryBotParticipant.route) : activeConvId}
                platformId={primaryPlatformId}
                size="xs"
                ringClassName="ring-surface"
              />
              <ArrowRight className="size-3 text-ink-faint" />
              <HubBotAvatar
                emoji=""
                seed={firstDel.targetRouteKey}
                platformId={targetPlatform}
                size="xs"
                ringClassName="ring-surface"
              />
            </span>
          }
          title={<span className="truncate">{inlineCollabMeta.summaryText}</span>}
          exceptionSummary={
            inlineCollabMeta.hasException ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-status-error/12 px-1.5 py-0.2 text-[10px] font-medium text-status-error-ink">
                <AlertCircle className="size-3" aria-hidden />
                异常
              </span>
            ) : inlineCollabMeta.hasInProgress ? (
              <Loader2 className="size-3 animate-spin text-ink-muted motion-reduce:animate-none" aria-hidden />
            ) : undefined
          }
          badge={<span className="text-[11px] text-ink-muted">· 详情</span>}
          bodyClassName="bg-surface text-[12px]"
        >
          <div data-testid="inline-collab-details" className="space-y-1.5">
            <ul className="divide-y divide-line/80">
              {activeOrPendingDelegations.map((del) => {
                const isException = del.status === 'revoked'
                const isQueued = del.status !== 'completed' && del.status !== 'revoked'
                const canJump = Boolean(
                  del.delegationConversationId && scoped.conversationsById[del.delegationConversationId]
                )
                return (
                  <li key={del.delegationId} className="space-y-1 py-1.5 first:pt-0 last:pb-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-ink">
                        {del.targetDisplayName}
                        <span className="ml-1.5 font-normal text-ink-muted">{del.targetAccountAlias}</span>
                      </span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <span
                          className={cn(
                            'text-[11px]',
                            isException
                              ? 'rounded-full bg-status-error/10 px-2 py-0.5 font-medium text-status-error-ink'
                              : isQueued
                                ? 'text-ink-secondary'
                                : 'text-ink-muted'
                          )}
                        >
                          {del.status === 'completed'
                            ? '已回传'
                            : del.status === 'revoked'
                              ? '已撤权'
                              : '私信中'}
                        </span>
                        {canJump && (
                          <button
                            type="button"
                            onClick={() => void selectConversation(del.delegationConversationId)}
                            className="inline-flex items-center gap-0.5 text-[11px] text-ink-secondary hover:text-ink"
                          >
                            <ExternalLink className="size-3" aria-hidden />
                            会话
                          </button>
                        )}
                      </div>
                    </div>
                    {del.instruction && (
                      <p className="text-[11.5px] text-ink-muted">问题：{del.instruction}</p>
                    )}
                    {del.replyText && (
                      <p className="rounded-lg bg-main px-2.5 py-1.5 text-[12px] leading-relaxed text-ink-secondary">
                        {del.replyText}
                      </p>
                    )}
                    {del.revokedReason && (
                      <p className="text-[11px] text-status-error-ink">{del.revokedReason}</p>
                    )}
                    <p className="font-mono text-[10px] text-ink-faint">
                      delegationId: {del.delegationId} · {del.targetRouteKey}
                    </p>
                  </li>
                )
              })}
            </ul>
          </div>
        </CollapsibleSection>
      </div>
    )
  }

  return (
    <section
      aria-label={`对话区：${convTitle}`}
      className="relative flex h-full min-h-0 flex-col bg-main"
      data-testid="luna-chat-pane"
    >
      {/* Centered Bot Capsule Header: non-overlapping adaptive grid (symmetric on wide canvas, collision-free with inspector/mobile) */}
      <header
        data-testid="luna-chat-header"
        className={cn(
          'grid h-[54px] shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 border-b border-line bg-main px-3 sm:px-4',
          !inspectorOpen && 'xl:grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)]'
        )}
      >
        <div className="flex min-w-0 items-center justify-start">
          {viewport === 'mobile' && onBackMobile && (
            <button
              type="button"
              onClick={onBackMobile}
              aria-label="返回会话列表"
              data-testid="mobile-chat-back-btn"
              className="press-icon grid size-9 shrink-0 place-items-center rounded-full border border-line text-ink hover:bg-hover"
            >
              <ArrowLeft className="size-4" aria-hidden />
            </button>
          )}
        </div>

        <div className="flex min-w-0 max-w-full items-center justify-center">
          <button
            type="button"
            data-capsule
            data-header-centered="true"
            data-testid="luna-header-capsule"
            onClick={() => onToggleInspector?.()}
            aria-expanded={inspectorOpen}
            className="no-drag group press flex h-10 min-w-0 max-w-[min(100%,400px)] items-center gap-2 overflow-hidden rounded-full border-[0.5px] border-line-strong bg-main pr-3 pl-2 shadow-float hover:bg-surface"
          >
            {convKind === 'dm' ? (() => {
              const headerSeed = primaryRoute
                ? buildBotRouteKey(primaryRoute)
                : activeConvId
              const headerAppearance = getHubBotAppearance(hubScopeKey, headerSeed)
              return (
                <BotAvatar
                  emoji=""
                  seed={headerSeed}
                  avatar={headerAppearance?.avatar}
                  avatarShape={headerAppearance?.avatarShape}
                  avatarColor={headerAppearance?.avatarColor}
                  platformId={primaryPlatformId}
                  status={primaryAvatarHealthStatus}
                  isWorking={activeRuns.length > 0}
                  followPointer
                  size="xs"
                  ringClassName="ring-main"
                />
              )
            })() : (
              <span
                className={cn(
                  'grid size-6 shrink-0 place-items-center rounded-full bg-accent-600 text-white',
                  activeRuns.length > 0 && 'ring-2 ring-accent-500/40 animate-pulse motion-reduce:animate-none'
                )}
                aria-hidden
              >
                <Users className="size-3.5" />
              </span>
            )}
            <span className="flex min-w-0 flex-col items-start">
              <span className="flex max-w-full min-w-0 items-center gap-1.5">
                <h2
                  className="max-w-full truncate text-[14px] leading-[18px] font-medium text-ink"
                  data-testid="active-conversation-title"
                >
                  {convTitle}
                </h2>
              </span>
              <span className="-mt-0.5 flex max-w-full min-w-0 items-center gap-1.5 truncate text-[10.5px] leading-[13px] text-ink-muted">
                {/* Health availability ALWAYS stays decoupled & truthful */}
                {convKind === 'group' ? (
                  <span className="shrink-0 truncate">{participantCount || 2} 位成员</span>
                ) : (
                  primaryAvailability && (
                    <BotAvailabilityBadge
                      resolution={primaryAvailability}
                      variant="compact"
                      testId="luna-header-single-status"
                      className="shrink-0"
                    />
                  )
                )}
                {/* Independent real-event-driven runtime activity indicator */}
                {primaryActiveRun && (
                  <>
                    <span aria-hidden>·</span>
                    <span
                      data-testid="luna-header-run-status"
                      data-run-phase={primaryActiveRun.phase}
                      className="inline-flex min-w-0 items-center gap-1 truncate font-medium text-accent-600"
                    >
                      <span className="truncate">
                        {convKind === 'group' && activeRuns.length > 1
                          ? `${activeRuns.length} 位 Bot ${formatActiveRunPhaseText(primaryActiveRun)}`
                          : convKind === 'group'
                            ? `${primaryActiveRun.botDisplayName} ${formatActiveRunPhaseText(primaryActiveRun)}`
                            : formatActiveRunPhaseText(primaryActiveRun)}
                      </span>
                      <RunningDotsIndicator />
                    </span>
                  </>
                )}
                {syncStatusMeta && (
                  <>
                    <span aria-hidden>·</span>
                    <span
                      data-testid="luna-header-sync-status"
                      className={cn(
                        'shrink-0 font-medium',
                        syncStatusMeta.tone === 'error'
                          ? 'text-status-error-ink'
                          : syncStatusMeta.tone === 'muted'
                            ? 'text-ink-muted'
                            : 'text-status-attention-ink'
                      )}
                    >
                      {syncStatusMeta.text}
                    </span>
                  </>
                )}
              </span>
            </span>
            <ChevronRight
              aria-hidden
              className="hidden size-3.5 shrink-0 text-ink-muted transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none sm:inline-block"
            />
          </button>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-1">
          {collabEnabled && (
            <IconButton
              label="协作历史与归档"
              data-testid="chat-open-collab-history-btn"
              active={collabHistoryOpen}
              onClick={() => openCollabHistory(conversationCollabThreads[0]?.collabThreadId ?? null)}
            >
              <History />
            </IconButton>
          )}
          <IconButton
            label="上下文透视"
            active={contextInspectorOpen}
            onClick={toggleContextInspector}
            className="hidden sm:inline-flex"
          >
            <Eye />
          </IconButton>
          {officialWebUrl && (
            <IconButton
              label="打开官方网页"
              onClick={() => window.open(officialWebUrl, '_blank', 'noopener,noreferrer')}
              className="hidden sm:inline-flex"
            >
              <Globe />
            </IconButton>
          )}
          <IconButton
            label="搜索"
            active={searchOpen}
            onClick={() => {
              setSearchOpen((v) => {
                const next = !v
                if (!next) setSearchQuery('')
                else requestAnimationFrame(() => searchInputRef.current?.focus())
                return next
              })
            }}
          >
            <Search />
          </IconButton>
          <span className="hidden sm:inline-flex" data-testid="hub-transcript-export-menu">
            <TranscriptExportMenu
              disabled={visibleTimeline.length === 0}
              getDocument={buildHubTranscriptDocument}
              onServerExport={async (format) => {
                const res = await exportConversationFromHub(activeConvId, format)
                if (!res) return false
                const blob = new Blob([res.content], { type: res.contentType })
                const url = URL.createObjectURL(blob)
                const link = document.createElement('a')
                link.href = url
                link.download = res.filename
                link.click()
                setTimeout(() => URL.revokeObjectURL(url), 0)
                return true
              }}
            />
          </span>
          <IconButton
            label="刷新消息"
            onClick={() => void selectConversation(activeConvId)}
            className="hidden sm:inline-flex"
          >
            <RefreshCw />
          </IconButton>
          {viewport === 'desktop' && onToggleInspector && (
            <IconButton
              label={inspectorOpen ? '隐藏右侧详情' : '显示右侧详情'}
              shortcut={shortcutLabel('I')}
              active={inspectorOpen}
              onClick={onToggleInspector}
              className="hidden sm:inline-flex"
            >
              <ArkDrawerToggleSvg active={inspectorOpen} />
            </IconButton>
          )}
        </div>
      </header>

      {/* RHEA-698: Group autonomous relay loop-prevention pause banner */}
      {convKind === 'group' && scoped.relayStateByConversationId?.[activeConvId]?.paused && (
        <div
          data-testid="hub-relay-paused-banner"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-sunken px-4 py-2 text-xs text-ink-secondary"
        >
          <span>
            群聊自主接力已暂停（{scoped.relayStateByConversationId[activeConvId]!.paused!.reason} · 跳数{' '}
            {scoped.relayStateByConversationId[activeConvId]!.paused!.hops}）
          </span>
          <Button
            size="sm"
            variant="primary"
            onClick={() => void continueConversationRelay(activeConvId)}
          >
            继续接力
          </Button>
        </div>
      )}

      {/* Upgraded In-chat Search Bar (i / N jump-to-match, keeps full timeline visible) */}
      {searchOpen && (
        <div
          data-testid="hub-search-bar"
          className="flex shrink-0 items-center gap-2 border-b border-line bg-canvas px-4 py-2"
        >
          <Search className="size-3.5 text-ink-muted" aria-hidden />
          <input
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            data-testid="hub-search-input"
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                handleJumpSearchMatch(e.shiftKey ? -1 : 1)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setSearchOpen(false)
                setSearchQuery('')
              }
            }}
            placeholder="搜索消息与附件名（Enter 下一条，Esc 关闭）…"
            className="h-8 flex-1 bg-transparent text-[13px] text-ink placeholder:text-ink-faint outline-none"
          />
          {searchQuery.trim().length > 0 && (
            <span
              data-testid="hub-search-match-counter"
              className="shrink-0 font-mono text-[11.5px] tabular-nums text-ink-muted"
            >
              {searchMatchIds.length === 0
                ? '0 / 0'
                : `${Math.min(searchMatchIndex + 1, searchMatchIds.length)} / ${searchMatchIds.length}`}
            </span>
          )}
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              aria-label="上一条匹配"
              data-testid="hub-search-prev"
              disabled={searchMatchIds.length === 0}
              onClick={() => handleJumpSearchMatch(-1)}
              className="grid size-7 place-items-center rounded-lg text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-35"
            >
              <ChevronUp className="size-3.5" aria-hidden />
            </button>
            <button
              type="button"
              aria-label="下一条匹配"
              data-testid="hub-search-next"
              disabled={searchMatchIds.length === 0}
              onClick={() => handleJumpSearchMatch(1)}
              className="grid size-7 place-items-center rounded-lg text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-35"
            >
              <ChevronDown className="size-3.5" aria-hidden />
            </button>
            <button
              type="button"
              aria-label="关闭搜索"
              onClick={() => {
                setSearchOpen(false)
                setSearchQuery('')
              }}
              className="grid size-7 place-items-center rounded-lg text-ink-muted hover:bg-hover hover:text-ink"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </div>
        </div>
      )}

      {/* RHEA-686: Restrained Active Runs Strip (ONLY shown while background friend collab runs are active; disappears immediately on terminal state) */}
      {collabEnabled && activeCollabRunsForConv.length > 0 && (
        <ActiveCollabRunsStrip
          runs={activeCollabRunsForConv}
          threadsById={collabThreadsById}
          onCancelRun={handleCancelCollabRun}
          onOpenHistory={(threadId) => openCollabHistory(threadId)}
        />
      )}

      {/* Explicit Execution Node Offline Alert Banner */}
      {activeAlert && (
        <div
          role="alert"
          data-testid="offline-node-alert"
          className="mx-3 mt-3 shrink-0 rounded-2xl border border-status-error/30 bg-status-error/8 p-3.5 sm:mx-4"
        >
          <div className="flex items-start gap-2.5">
            <MonitorOff className="mt-0.5 size-4 shrink-0 text-status-error-ink" aria-hidden />
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-md bg-status-error/15 px-1.5 py-0.5 text-[11px] font-medium text-status-error-ink">
                  节点离线
                </span>
                <span className="text-[12.5px] font-semibold text-ink">
                  本地执行节点「{activeAlert.nodeName}」离线
                </span>
              </div>
              <p className="text-[12px] leading-relaxed text-ink-secondary">
                {activeAlert.message}
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  size="sm"
                  data-testid="queue-offline-node-msg-btn"
                  onClick={() => {
                    if (activeAlert.queueable) {
                      void sendMessage({
                        conversationId: activeAlert.conversationId,
                        text: activeAlert.pendingText,
                        mentions: [activeAlert.route],
                        offlineQueuePolicy: 'queue_cancellable',
                        offlineQueueTtlMs: 900_000
                      }).then((res) => {
                        if (res.ok) {
                          dismissOfflineNodeAlert()
                          updateDraft('')
                        }
                      })
                      return
                    }
                    enqueueOfflineMessage({
                      conversationId: activeAlert.conversationId,
                      text: activeAlert.pendingText,
                      mentions: [activeAlert.route],
                      reason: `本地执行节点「${activeAlert.nodeName}」离线排队`
                    })
                    updateDraft('')
                  }}
                >
                  {activeAlert.queueable
                    ? '加入离线队列（15 分钟内上线自动发送，可随时取消）'
                    : '加入离线队列'}
                </Button>
                <Button size="sm" variant="secondary" onClick={dismissOfflineNodeAlert}>
                  关闭
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Isolated Offline Outbox Queue Bar */}
      {conversationOutbox.length > 0 && (
        <div
          data-testid="offline-outbox-bar"
          className="mx-3 mt-3 shrink-0 space-y-2 rounded-2xl border border-status-attention/35 bg-status-attention/10 p-3 sm:mx-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-status-attention-ink">
              <WifiOff className="size-3.5" aria-hidden />
              离线待发（{conversationOutbox.length} 条）
            </span>
            <Button
              size="sm"
              data-testid="flush-outbox-reconnect-btn"
              onClick={() => void reconnectActive()}
            >
              重连并补发
            </Button>
          </div>
          {conversationOutbox.map((item) => (
            <div
              key={item.idempotencyKey}
              className="rounded-xl border border-line bg-main px-3 py-2 text-[12px]"
            >
              {editingOutboxKey === item.idempotencyKey ? (
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={editingOutboxText}
                    onChange={(e) => setEditingOutboxText(e.target.value)}
                    className="h-8 flex-1 rounded-lg border border-line bg-canvas px-2 text-[12px] text-ink"
                  />
                  <Button
                    size="sm"
                    onClick={() => {
                      editOfflineOutboxItem(item.idempotencyKey, editingOutboxText)
                      setEditingOutboxKey(null)
                    }}
                  >
                    保存
                  </Button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-ink">{item.text}</p>
                    <p className="text-[11px] text-ink-muted">{item.reason}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      disabled
                      aria-disabled="true"
                      data-testid={`outbox-copy-link-disabled-${item.idempotencyKey}`}
                      title="消息尚未同步至 Hub，同步完成后可复制稳定链接"
                      className="cursor-not-allowed rounded-lg border border-line px-2 py-1 text-[11px] text-ink-faint opacity-60"
                    >
                      复制链接
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingOutboxKey(item.idempotencyKey)
                        setEditingOutboxText(item.text)
                      }}
                      className="rounded-lg border border-line px-2 py-1 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      onClick={() => removeOfflineOutboxItem(item.idempotencyKey)}
                      className="rounded-lg border border-line px-2 py-1 text-[11px] text-status-error-ink hover:bg-status-error/10"
                    >
                      撤销
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Main Message Timeline with Windowed On-Demand Rendering, Anchor Stability & Jump-to-Present */}
      <div className="relative min-h-0 flex-1">
        {canWriteMessages && !editingMsg && (
          <MessageSelectionToolbar key={draftKey} scope={timelineRef} onQuote={(messageId, selection) => {
            setReplyTarget({ messageId, preview: selection.exact, selection })
            textareaRef.current?.focus({ preventScroll: true })
          }} />
        )}
        <div
          ref={timelineRef}
          onScroll={handleTimelineScroll}
          style={{ overflowAnchor: 'auto' }}
          className="h-full space-y-3.5 overflow-y-auto px-3 py-4 sm:px-5"
          data-testid="chat-message-timeline"
          data-rendered-count={renderedTimeline.length}
          data-total-count={visibleTimeline.length}
        >
          {convKind === 'dm' && legacyLocalMessages.length > 0 && (
            <details
              data-testid="legacy-local-dm-history"
              className="rounded-xl border border-line bg-surface/70 px-3 py-2 text-[12px] text-ink-secondary"
            >
              <summary className="cursor-pointer font-medium text-ink select-none">
                本机历史（仅本地 · {legacyLocalMessages.length} 条，未上传）
              </summary>
              <div className="mt-2 max-h-48 space-y-1.5 overflow-y-auto border-t border-line/70 pt-2">
                {legacyLocalMessages.slice(-20).map((m) => (
                  <div key={m.id} className="text-[11.5px] leading-relaxed">
                    <span className="font-medium text-ink">
                      {m.role === 'user' ? '我' : primaryBotParticipant?.displayName ?? 'Bot'}：
                    </span>
                    <span className="whitespace-pre-wrap text-ink-secondary">{m.text}</span>
                  </div>
                ))}
              </div>
            </details>
          )}
          {visibleTimeline.length > 0 && !searchQuery && snapshotLoadError && (
            <div
              data-testid="chat-snapshot-refresh-error"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-error/30 bg-status-error/5 px-3 py-2 text-[12px] text-ink-secondary"
            >
              <span className="min-w-0 flex-1">
                同步会话历史刷新失败：{snapshotLoadError}
              </span>
              <Button
                size="sm"
                variant="secondary"
                data-testid="retry-refresh-snapshot-btn"
                onClick={() => void selectConversation(activeConvId)}
              >
                重试加载
              </Button>
            </div>
          )}
          {visibleTimeline.length > 0 && showRemoteLocalHistoryNotice && (
            <div
              data-testid="remote-local-dm-history-notice"
              className="rounded-xl border border-line bg-surface/60 px-3 py-2 text-[12px] leading-relaxed text-ink-secondary"
            >
              此为跨端同步会话；桌面端既有本机历史默认仅保留在原设备（未经授权不自动上传）。此后在同步会话内发送的新消息将在桌面与 Web 双向实时同步。
            </div>
          )}
          {activeContextWindow?.hasBefore && windowStart === 0 && (
            <div className="flex justify-center pb-1">
              <button
                type="button"
                data-testid="load-context-before-btn"
                disabled={Boolean(activeContextWindow.loadingBefore)}
                onClick={handleLoadContextBefore}
                className="rounded-full border border-line bg-surface px-3 py-1 text-[11.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink disabled:opacity-60"
              >
                {activeContextWindow.loadingBefore ? '正在加载更早历史…' : '加载更早历史'}
              </button>
            </div>
          )}
          {windowStart > 0 && (
            <div className="flex justify-center pb-1">
              <button
                type="button"
                data-testid="load-older-messages-btn"
                onClick={handleLoadOlderChunk}
                className="rounded-full border border-line bg-surface px-3 py-1 text-[11.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
              >
                加载更早消息（还有 {windowStart} 条历史）
              </button>
            </div>
          )}
          {syncing && visibleTimeline.length === 0 ? (
            <div
              data-testid="chat-loading-skeleton"
              aria-label="加载消息中"
              className="mx-auto max-w-[680px] space-y-3 py-6"
            >
              <div className="h-3.5 w-2/3 animate-pulse rounded-full bg-sunken motion-reduce:animate-none" />
              <div className="h-3.5 w-full animate-pulse rounded-full bg-sunken motion-reduce:animate-none" />
              <div className="h-3.5 w-4/5 animate-pulse rounded-full bg-sunken motion-reduce:animate-none" />
            </div>
          ) : visibleTimeline.length === 0 ? (
            <div className="py-12 text-center text-[13px] text-ink-muted">
              {searchQuery ? (
                '没有匹配的消息'
              ) : snapshotLoadError ? (
                <div
                  data-testid="chat-snapshot-load-error"
                  className="mx-auto max-w-[520px] rounded-xl border border-status-error/30 bg-status-error/5 px-4 py-3 text-left text-[12.5px] leading-relaxed text-ink-secondary"
                >
                  <p className="font-medium text-ink">同步会话历史加载失败</p>
                  <p className="mt-1">{snapshotLoadError}</p>
                  <div className="mt-2.5">
                    <Button
                      size="sm"
                      variant="secondary"
                      data-testid="retry-load-snapshot-btn"
                      onClick={() => void selectConversation(activeConvId)}
                    >
                      重试加载
                    </Button>
                  </div>
                </div>
              ) : showRemoteLocalHistoryNotice ? (
                <div
                  data-testid="remote-local-dm-history-notice"
                  className="mx-auto max-w-[520px] rounded-xl border border-line bg-surface/60 px-4 py-3 text-left text-[12.5px] leading-relaxed text-ink-secondary"
                >
                  <p className="font-medium text-ink">暂无已同步消息</p>
                  <p className="mt-1">
                    此为跨端同步会话；桌面端既有本机历史默认仅保留在原设备（未经授权不自动上传）。此后在同步会话内发送的新消息将在桌面与 Web 双向实时同步。
                  </p>
                </div>
              ) : (
                '暂无消息'
              )}
              {activeOrPendingDelegations.length > 0 && (
                <div className="mt-3 flex justify-center">{renderInlineCollabLine()}</div>
              )}
              <div className="mx-auto mt-3 max-w-[760px] text-left">
                <ParallelDelegationInlineSlot
                  conversationId={activeConvId}
                  unboundOnly
                  renderedMessageIds={renderedMessageIds}
                />
              </div>
            </div>
          ) : (
            renderedTimeline.map(({ msg, parsed }) => {
              const isBotMessage = isLegacyOrAuthorBotMessage(msg)
              const selectable = msg.status === 'active' && !isOfflineOrTemporaryMessage(msg)
              const isOwn = !isBotMessage && msg.authorId === session.ownerId && msg.authorKind === 'human'
              const metaBotId =
                typeof msg.metadata?.['botId'] === 'string'
                  ? msg.metadata['botId']
                  : typeof msg.metadata?.['targetBotId'] === 'string'
                    ? msg.metadata['targetBotId']
                    : undefined
              const metaProviderId =
                typeof msg.metadata?.['providerId'] === 'string'
                  ? msg.metadata['providerId']
                  : typeof msg.metadata?.['targetProviderId'] === 'string'
                    ? msg.metadata['targetProviderId']
                    : undefined
              const metaAccountId =
                typeof msg.metadata?.['accountId'] === 'string'
                  ? msg.metadata['accountId']
                  : typeof msg.metadata?.['targetAccountId'] === 'string'
                    ? msg.metadata['targetAccountId']
                    : undefined
              const msgRoute = msg.authorRoute
              const matchesMetaTriple = (route: BotRouteTuple | undefined): boolean =>
                Boolean(
                  route &&
                    metaBotId &&
                    metaProviderId &&
                    metaAccountId &&
                    route.botId === metaBotId &&
                    route.providerId === metaProviderId &&
                    route.accountId === metaAccountId
                )
              // P0-FE-2: Strict 4-tuple / full `(providerId, accountId, botId)` matching ONLY —
              // NEVER match on bare `botId` alone (prevents cross-account spoofing in groups).
              const participant = isBotMessage
                ? activeConv?.participants.find(
                    (p) =>
                      p.kind === 'bot' &&
                      (p.participantId === msg.authorId ||
                        (msgRoute && p.route && buildBotRouteKey(p.route) === buildBotRouteKey(msgRoute)) ||
                        matchesMetaTriple(p.route))
                  )
                : activeConv?.participants.find((p) => p.participantId === msg.authorId)
              const dirBot = isBotMessage
                ? scoped.bots.find(
                    (b) =>
                      (msgRoute && buildBotRouteKey(b.route) === buildBotRouteKey(msgRoute)) ||
                      buildBotRouteKey(b.route) === msg.authorId ||
                      matchesMetaTriple(b.route)
                  )
                : undefined
              const connectorMatch =
                isBotMessage && typeof msg.metadata?.['sourceConnectorId'] === 'string'
                  ? scoped.connectors?.find((c) => c.connectorId === msg.metadata?.['sourceConnectorId'])
                  : undefined
              const resolvedBotPlatform: PlatformId = isKnownPlatformId(msgRoute?.providerId)
                ? msgRoute.providerId
                : isKnownPlatformId(metaProviderId)
                  ? metaProviderId
                  : isKnownPlatformId(participant?.route?.providerId)
                    ? participant.route.providerId
                    : isKnownPlatformId(participant?.platformId)
                      ? participant.platformId
                      : isKnownPlatformId(dirBot?.providerId)
                        ? dirBot.providerId
                        : primaryPlatformId
              const authorLabel = isBotMessage
                ? dirBot?.displayName ??
                  connectorMatch?.alias ??
                  (participant?.route
                    ? resolveLiveBotDisplayName(scoped, participant.route, participant.displayName)
                    : participant?.displayName) ??
                  msg.authorDisplayName ??
                  (convKind === 'dm' ? primaryBotParticipant?.displayName ?? msg.authorId : '未知 Bot')
                : participant?.displayName ?? msg.authorId
              const resolvedAccountAlias =
                participant?.accountAlias ?? dirBot?.accountAlias ?? msgRoute?.accountId
              const botSeed = msgRoute
                ? buildBotRouteKey(msgRoute)
                : dirBot
                  ? buildBotRouteKey(dirBot.route)
                  : participant?.route
                    ? buildBotRouteKey(participant.route)
                    : metaBotId ?? msg.authorId
              const showInlineCollabAfterThis = msg.messageId === collabAnchorMessageId
              const platformIconSrc = isBotMessage ? platformIcon(resolvedBotPlatform) : undefined
              const isDuplicateInGroup =
                convKind !== 'dm' &&
                isBotMessage &&
                duplicateGroupBotNames.has(normalizeMentionName(authorLabel))

              const contextPayload: Omit<MessageContextMenuState, 'x' | 'y'> = {
                msg,
                isOwn,
                isBotMessage,
                resolvedBotPlatform,
                authorLabel,
                accountAlias: resolvedAccountAlias
              }

              if (msg.status === 'deleted') {
                const isDeletedTarget = highlightedMsgId === msg.messageId
                return (
                  <div
                    key={msg.messageId}
                    data-testid={`msg-${msg.messageId}`}
                    data-permalink-highlighted={isDeletedTarget ? 'true' : undefined}
                    className={cn(
                      'flex justify-center rounded-xl py-0.5',
                      isDeletedTarget && 'bg-accent-500/12 ring-2 ring-accent-500/50'
                    )}
                  >
                    <span className="rounded-full bg-sunken px-3 py-1 text-[11.5px] text-ink-muted">
                      {isDeletedTarget
                        ? '原消息已删除，正文与附件已不可访问'
                        : `${authorLabel} 撤回了一条消息`}
                    </span>
                  </div>
                )
              }

              // Item 6: Collaboration protocol messages NEVER render as raw text bubbles
              if (parsed?.kind === 'collaboration_event') {
                return coveredEventMessageIds.has(msg.messageId)
                  ? null
                  : renderCollaborationEventCard(msg, parsed.event)
              }

              const consultCard = parseHubConsultCard(msg)
              if (consultCard) {
                return (
                  <div
                    key={msg.messageId}
                    data-testid={`msg-${msg.messageId}`}
                    data-permalink-highlighted={highlightedMsgId === msg.messageId ? 'true' : undefined}
                    onContextMenu={(e) => handleBubbleContextMenu(e, contextPayload)}
                    onPointerDown={(e) => handleBubblePointerDown(e, contextPayload)}
                    onPointerMove={handleBubblePointerMove}
                    onPointerUp={clearLongPressTimer}
                    onPointerCancel={clearLongPressTimer}
                    className={cn(
                      'group rounded-2xl',
                      (highlightedMsgId === msg.messageId || searchMatchSet.has(msg.messageId)) &&
                        'bg-accent-500/12 p-1 ring-2 ring-accent-500/60'
                    )}
                  >
                    <HubConsultCard
                      messageId={msg.messageId}
                      card={consultCard}
                      fallbackText={msg.text}
                      consultation={consultationByMessageId.get(msg.messageId)}
                      runsById={collabRunsById}
                      canDecide={canWriteMessages && profile.connectionState === 'connected'}
                      onDecide={(decision) =>
                        consultCard.approvalId
                          ? decideHubConsult({
                              conversationId: activeConvId,
                              approvalId: consultCard.approvalId,
                              decision,
                              binding: consultCard.binding
                            })
                          : Promise.resolve(false)
                      }
                      onFetchMediaBlob={handleFetchCollabMediaBlob}
                    />
                  </div>
                )
              }

              // 1. Rich Interactive Card
              if (parsed?.kind === 'rich_card') {
                const receipt = receiptsByEnvelopeId.get(parsed.envelope.envelopeId)
                const offlinePending = pendingRichByEnvelopeId.get(parsed.envelope.envelopeId)
                const resolvedEnvelope: RichMessageEnvelope = receipt
                  ? {
                      ...parsed.envelope,
                      state: 'responded',
                      selectedSummary: receipt.summary,
                      respondedAtMs: receipt.respondedAtMs,
                      respondedByDeviceId: receipt.actorDeviceId
                    }
                  : offlinePending
                    ? {
                        ...parsed.envelope,
                        state: 'offline_pending',
                        selectedSummary: offlinePending.summary
                      }
                    : parsed.envelope

                return (
                  <div
                    key={msg.messageId}
                    data-testid={`rich-msg-${resolvedEnvelope.envelopeId}`}
                    className="mx-auto max-w-[760px] space-y-1.5"
                  >
                    {parsed.leadText && (
                      <p className="text-[13px] text-ink-secondary">{parsed.leadText}</p>
                    )}
                    <RichMessageCard
                      envelope={resolvedEnvelope}
                      viewport={viewport}
                      density={convKind === 'dm' ? 'chat_dm' : 'chat_group'}
                      deviceId={session.deviceId}
                      pendingDraftId={offlinePending?.idempotencyKey}
                      onDispatchAction={async (req) => {
                        await dispatchRichCardAction(resolvedEnvelope, req)
                      }}
                      onOpenNativeSession={(fb, env) => handleOpenNativeSession(fb, env)}
                      onRevokeOfflineDraft={(draftId) => removeOfflineOutboxItem(draftId)}
                    />
                    {renderConsultationSource(msg.messageId)}
                    <ParallelDelegationInlineSlot
                      conversationId={activeConvId}
                      messageId={msg.messageId}
                    />
                    {showInlineCollabAfterThis && renderInlineCollabLine()}
                  </div>
                )
              }

              // 2. Long Markdown Message (reuses safe MarkdownText; denoised DM/Group header; strict P0-FE-2 attribution)
              if (parsed?.kind === 'long_markdown') {
                const dmFallbackRoute = convKind === 'dm' ? conversationBots[0]?.route : undefined
                const resolvedRoute: BotRouteTuple =
                  msgRoute ??
                  participant?.route ??
                  dirBot?.route ??
                  dmFallbackRoute ?? {
                    hubId: profile.hubId ?? 'hub',
                    providerId: resolvedBotPlatform,
                    accountId: metaAccountId ?? session.accountId,
                    botId: metaBotId ?? msg.authorId
                  }
                const identity: BotIdentityBadge = {
                  botDisplayName: authorLabel,
                  accountAlias: resolvedAccountAlias ?? session.accountId,
                  providerLabel: platformDisplayName(resolvedBotPlatform),
                  hubLabel: profile.displayName,
                  workspaceMode: scoped.policy?.workspaceMode,
                  isDuplicateName: isDuplicateInGroup
                }
                const longDocAppearance = isBotMessage ? getHubBotAppearance(hubScopeKey, botSeed) : undefined
                const isWideLongCard = wideLongMessageIds.has(msg.messageId)
                const effectiveLongAlignment = isOwn ? 'right' : longMessageAlignment
                const isHighlightedLongTarget =
                  highlightedMsgId === msg.messageId || searchMatchSet.has(msg.messageId)

                const longDisplayState = resolveLongMessageDisplayState({
                  text: parsed.markdown,
                  globalPrefs: globalReadingPrefs,
                  messageOverride: readingMessageOverrides[readingMessageKey(activeConvId, msg.messageId)]
                })
                const longMsgUnsynced = isOfflineOrTemporaryMessage({
                  messageId: msg.messageId,
                  seq: msg.seq
                })
                const longActionCapabilities: MessageActionCapabilities = {
                  canCopy: parsed.markdown.trim().length > 0,
                  canCopyLink: true,
                  copyLinkDisabled: longMsgUnsynced,
                  copyLinkDisabledReason: longMsgUnsynced
                    ? '消息尚未同步至 Hub，同步完成后可复制稳定链接'
                    : undefined,
                  canQuote: canWriteMessages,
                  canEdit: isOwn && canWriteMessages && msg.status === 'active',
                  canDelete: isOwn && canWriteMessages && msg.status === 'active',
                  deleteLabel: '撤回消息',
                  canOpenCanvas: true,
                  canInspect: true
                }

                return (
                  <div
                    key={msg.messageId}
                    data-testid={`long-msg-${msg.messageId}`}
                    data-long-alignment={effectiveLongAlignment}
                    data-permalink-highlighted={highlightedMsgId === msg.messageId ? 'true' : undefined}
                    data-reduced-motion={
                      highlightedMsgId === msg.messageId && prefersReducedMotion() ? 'true' : undefined
                    }
                    onContextMenu={(e) => handleBubbleContextMenu(e, contextPayload)}
                    onPointerDown={(e) => handleBubblePointerDown(e, contextPayload)}
                    onPointerMove={handleBubblePointerMove}
                    onPointerUp={clearLongPressTimer}
                    onPointerCancel={clearLongPressTimer}
                    className={cn(
                      'group flex w-full items-start gap-2.5 rounded-2xl transition-colors motion-reduce:transition-none',
                      isOwn
                        ? cn(
                            'ml-auto justify-end',
                            viewport !== 'mobile' &&
                              (isWideLongCard ? 'max-w-[920px]' : 'max-w-[720px]')
                          )
                        : longMessageAlignment === 'center' &&
                            cn(
                              'mx-auto',
                              viewport !== 'mobile' &&
                                (isWideLongCard ? 'max-w-[960px]' : 'max-w-[760px]')
                            ),
                      isHighlightedLongTarget &&
                        'bg-accent-500/12 p-1 ring-2 ring-accent-500/60'
                    )}
                  >
                    {!isOwn && isBotMessage && (
                      <div className="shrink-0 pt-1" data-testid="msg-bot-avatar">
                        <BotAvatar
                          emoji=""
                          seed={botSeed}
                          avatar={longDocAppearance?.avatar}
                          avatarShape={longDocAppearance?.avatarShape}
                          avatarColor={longDocAppearance?.avatarColor}
                          platformId={resolvedBotPlatform}
                          size="xs"
                          ringClassName="ring-main"
                        />
                      </div>
                    )}
                    <div
                      className={cn(
                        'min-w-0 flex-1 space-y-1.5',
                        isOwn && 'flex flex-col items-end'
                      )}
                    >
                      {msg.references && msg.references.length > 0 && (
                        <CrossConversationReferenceList
                          references={msg.references}
                          resolvedByKey={resolvedRefsForScope}
                          auth={activeAuth}
                          mine={isOwn}
                          pairedHubIds={pairedHubIds}
                          onJumpToReference={(ref) =>
                            handleJumpToMessage(ref.sourceMessageId, ref.sourceConversationId, ref.resolvedSelection ?? undefined)
                          }
                          onSwitchToHub={handleSwitchHubFromCrossRef}
                        />
                      )}
                      <LongMessageInlineView
                        route={resolvedRoute}
                        conversationId={activeConvId}
                        messageId={msg.messageId}
                        markdown={parsed.markdown}
                        quoteVersion={selectable ? msg.version : undefined}
                        botIdentity={identity}
                        conversationKind={convKind}
                        viewport={viewport}
                        readingDisplayState={longDisplayState}
                        syncGlobalReadingPrefs
                        showInlineToc={globalReadingPrefs.showInlineToc}
                        onToggleExpand={(nextExpanded) =>
                          setReadingMessageOverride(
                            activeConvId,
                            msg.messageId,
                            nextExpanded ? 'expanded' : 'collapsed'
                          )
                        }
                        externalAttachments={parsed.externalAttachments}
                        initialSearchQuery={searchQuery || undefined}
                        hideFooterActions
                        onLinkClick={(href) => handleNavigatePermalinkHref(href)}
                        onInspectRoute={onToggleInspector}
                        onCopy={(text) => handleCopy(msg.messageId, text)}
                        onCopyLink={() => handleCopyMessageLink(msg)}
                        copyLinkDisabled={longMsgUnsynced}
                        copyLinkDisabledReason={
                          longMsgUnsynced
                            ? '消息尚未同步至 Hub，同步完成后可复制稳定链接'
                            : undefined
                        }
                        onQuote={(snippet) =>
                          setReplyTarget({ messageId: msg.messageId, preview: snippet })
                        }
                        onOpenCanvas={({ title, markdown }) => setCanvasDoc({ title, markdown })}
                        onOpenNativeSession={(fb) => handleOpenNativeSession(fb)}
                        onContentWidthChange={(nextWidth) =>
                          handleLongContentWidthChange(msg.messageId, nextWidth)
                        }
                      />
                      {renderConsultationSource(msg.messageId)}
                      <MessageActionBar
                        messageId={msg.messageId}
                        mine={isOwn}
                        timestampLabel={formatTime(msg.createdAtMs)}
                        timestampIso={new Date(msg.createdAtMs).toISOString()}
                        edited={msg.version > 1}
                        copied={copiedId === msg.messageId}
                        capabilities={longActionCapabilities}
                        onQuote={() =>
                          setReplyTarget({
                            messageId: msg.messageId,
                            preview: parsed.markdown
                          })
                        }
                        onCopy={() => handleCopy(msg.messageId, parsed.markdown)}
                        onOpenMoreMenu={(x, y) => openMessageContextMenu(contextPayload, x, y)}
                      />
                      <ParallelDelegationInlineSlot
                        conversationId={activeConvId}
                        messageId={msg.messageId}
                      />
                      {showInlineCollabAfterThis && renderInlineCollabLine()}
                    </div>
                  </div>
                )
              }

              // 3. Standard Message Bubble (Item 2: DM denoised; Group keeps avatar + name + tiny platform icon + duplicate-only tag)
              const quotedMsg = !msg.references?.some(isSelection) && msg.replyToMessageId
                ? rawMessages.find((m) => m.messageId === msg.replyToMessageId)
                : undefined

              const showGroupHeader = convKind !== 'dm' && !isOwn

              const showUnreadDividerHere =
                firstUnreadMessageId !== null && msg.messageId === firstUnreadMessageId
              const isHighlightedTarget =
                highlightedMsgId === msg.messageId || searchMatchSet.has(msg.messageId)

              return (
                <div key={msg.messageId} className="space-y-2">
                  {showUnreadDividerHere && (
                    <div
                      data-testid="unread-messages-divider"
                      className="flex items-center gap-2 py-1 text-[11px] font-medium text-accent-600"
                    >
                      <span className="h-px flex-1 bg-accent-500/35" aria-hidden />
                      <span>以下为未读新消息</span>
                      <span className="h-px flex-1 bg-accent-500/35" aria-hidden />
                    </div>
                  )}
                  <div
                    data-testid={`msg-${msg.messageId}`}
                    data-author-kind={isBotMessage ? 'bot' : 'human'}
                    data-bot-route-key={isBotMessage ? botSeed : undefined}
                    data-permalink-highlighted={highlightedMsgId === msg.messageId ? 'true' : undefined}
                    data-reduced-motion={
                      highlightedMsgId === msg.messageId && prefersReducedMotion() ? 'true' : undefined
                    }
                    className={cn(
                      'group flex gap-2.5 rounded-2xl transition-colors motion-reduce:transition-none',
                      isOwn ? 'flex-col items-end gap-1' : 'items-start',
                      isHighlightedTarget && 'bg-accent-500/12 p-1 ring-2 ring-accent-500/60'
                    )}
                  >
                  {!isOwn && isBotMessage && (() => {
                    const msgAppearance = getHubBotAppearance(hubScopeKey, botSeed)
                    return (
                      <div className="shrink-0 pt-0.5" data-testid="msg-bot-avatar">
                        <BotAvatar
                          emoji=""
                          seed={botSeed}
                          avatar={msgAppearance?.avatar}
                          avatarShape={msgAppearance?.avatarShape}
                          avatarColor={msgAppearance?.avatarColor}
                          platformId={resolvedBotPlatform}
                          size="xs"
                          ringClassName="ring-main"
                        />
                      </div>
                    )
                  })()}
                  <div className={cn('flex min-w-0 flex-1 flex-col gap-1', isOwn ? 'w-full items-end' : 'items-start')}>
                    {/* Group-only speaker header (DM bubbles NEVER repeat opponent name or Gemini API noise) */}
                    {showGroupHeader && (
                      <div className="flex flex-wrap items-center gap-1.5 px-1 text-[11px] text-ink-muted">
                        <span className="font-medium text-ink-secondary" data-testid="msg-author-name">
                          {authorLabel}
                        </span>
                        {isBotMessage && platformIconSrc && (
                          <img
                            src={platformIconSrc}
                            alt=""
                            title={platformDisplayName(resolvedBotPlatform)}
                            data-testid="msg-bot-platform-icon"
                            className="size-3.5 shrink-0 rounded-sm object-contain opacity-80"
                          />
                        )}
                        {isDuplicateInGroup && resolvedAccountAlias && (
                          <span
                            data-testid="msg-bot-disambiguation-tag"
                            className="rounded-full bg-sunken px-1.5 py-0.2 text-[10px] font-medium text-ink-secondary"
                          >
                            {formatSafeGroupDisambiguationTag(resolvedAccountAlias)}
                          </span>
                        )}
                        {!isBotMessage && participant?.accountAlias && (
                          <span>· {participant.accountAlias}</span>
                        )}
                      </div>
                    )}

                    <UnifiedMessageBubbleFrame
                      mine={isOwn}
                      fontSize={globalReadingPrefs.fontSize}
                      onContextMenu={(e) => handleBubbleContextMenu(e, contextPayload)}
                      onPointerDown={(e) => handleBubblePointerDown(e, contextPayload)}
                      onPointerMove={handleBubblePointerMove}
                      onPointerUp={clearLongPressTimer}
                      onPointerCancel={clearLongPressTimer}
                    >
                      {quotedMsg && (
                        <UnifiedQuoteBlock
                          preview={quotedMsg.text.slice(0, 72)}
                          mine={isOwn}
                          testId={`msg-quote-jump-${msg.messageId}`}
                          onJump={() => handleJumpToMessage(quotedMsg.messageId)}
                        />
                      )}
                      {msg.references && msg.references.length > 0 && (
                        <CrossConversationReferenceList
                          references={msg.references}
                          resolvedByKey={resolvedRefsForScope}
                          auth={activeAuth}
                          mine={isOwn}
                          pairedHubIds={pairedHubIds}
                          onJumpToReference={(ref) =>
                            handleJumpToMessage(ref.sourceMessageId, ref.sourceConversationId, ref.resolvedSelection ?? undefined)
                          }
                          onSwitchToHub={handleSwitchHubFromCrossRef}
                        />
                      )}
                      <div tabIndex={selectable ? 0 : undefined}
                        data-quote-source-message-id={selectable ? msg.messageId : undefined}
                        data-quote-version={msg.version}>
                      {msg.text.trim().length > 0 &&
                        (isBotMessage ? (
                          <MarkdownText
                            text={msg.text}
                            onLinkClick={(href) => handleNavigatePermalinkHref(href)}
                          />
                        ) : (
                          <p className="whitespace-pre-wrap break-words">{msg.text}</p>
                        ))}
                      </div>
                      {msg.attachments && msg.attachments.length > 0 && (
                        <HubMessageAttachments
                          auth={activeAuth}
                          conversationId={activeConvId}
                          attachments={msg.attachments}
                        />
                      )}
                    </UnifiedMessageBubbleFrame>

                    {renderConsultationSource(msg.messageId)}

                    {/* Canonical hover / keyboard focus-within restrained timestamp + lightweight actions */}
                    <MessageActionBar
                      messageId={msg.messageId}
                      mine={isOwn}
                      timestampLabel={formatTime(msg.createdAtMs)}
                      timestampIso={new Date(msg.createdAtMs).toISOString()}
                      edited={msg.version > 1}
                      copied={copiedId === msg.messageId}
                      capabilities={{
                        canCopy: msg.text.trim().length > 0,
                        canCopyLink: true,
                        copyLinkDisabled: isOfflineOrTemporaryMessage({
                          messageId: msg.messageId,
                          seq: msg.seq
                        }),
                        canQuote: canWriteMessages,
                        canEdit: isOwn && canWriteMessages && msg.status === 'active',
                        canDelete: isOwn && canWriteMessages && msg.status === 'active',
                        deleteLabel: '撤回消息',
                        canInspect: true
                      }}
                      onQuote={() =>
                        setReplyTarget({ messageId: msg.messageId, preview: msg.text })
                      }
                      onCopy={() => handleCopy(msg.messageId, msg.text)}
                      onOpenMoreMenu={(x, y) => openMessageContextMenu(contextPayload, x, y)}
                    />

                    <ParallelDelegationInlineSlot
                      conversationId={activeConvId}
                      messageId={msg.messageId}
                    />
                    {showInlineCollabAfterThis && renderInlineCollabLine()}
                  </div>
                </div>
                {(terminalCollabRunsByAnchorMsgId.get(msg.messageId) ?? []).map((collabRun) => (
                  <FriendCollabRunCard
                    key={collabRun.runId}
                    run={collabRun}
                    thread={collabThreadsById.get(collabRun.collabThreadId)}
                    onCancelRun={handleCancelCollabRun}
                    onRetryRun={handleRetryCollabRun}
                    onOpenHistory={(threadId) => openCollabHistory(threadId)}
                    onFetchMediaBlob={handleFetchCollabMediaBlob}
                    testIdPrefix="collab-run-card"
                  />
                ))}
                </div>
              )
            })
          )}
          {unanchoredTerminalCollabRuns.length > 0 && (
            <div className="space-y-2" data-testid="timeline-terminal-collab-runs">
              {unanchoredTerminalCollabRuns.map((collabRun) => (
                <FriendCollabRunCard
                  key={collabRun.runId}
                  run={collabRun}
                  thread={collabThreadsById.get(collabRun.collabThreadId)}
                  onCancelRun={handleCancelCollabRun}
                  onRetryRun={handleRetryCollabRun}
                  onOpenHistory={(threadId) => openCollabHistory(threadId)}
                  onFetchMediaBlob={handleFetchCollabMediaBlob}
                  testIdPrefix="collab-run-card"
                />
              ))}
            </div>
          )}
          {activeRelayJobs.length > 0 && (
            <div data-testid="direct-dm-relay-jobs" className="space-y-2 pt-1">
              {activeRelayJobs.map((job) => {
                const isRunning = ['queued', 'claimed', 'running', 'streaming', 'dispatching', 'accepted_by_platform', 'waiting_platform_approval'].includes(job.state)
                const isQueuedOffline = job.state === 'queued_offline'
                const isCancelled = job.state === 'cancelled' || job.state === 'revoked_cancelled'
                const isTerminalErr = ['failed', 'timeout', 'node_offline', 'auth_expired'].includes(job.state)
                const terminalErrCopy = isTerminalErr ? formatDirectDmRelayError(job) : null
                const remainingMin = job.expiresAtMs
                  ? Math.max(1, Math.ceil((job.expiresAtMs - Date.now()) / 60_000))
                  : 15
                if (job.state === 'completed') return null
                return (
                  <div
                    key={job.jobId}
                    data-testid={`direct-dm-relay-job-${job.jobId}`}
                    data-relay-state={job.state}
                    data-relay-error-code={job.errorCode ?? ''}
                    className="flex flex-wrap items-start justify-between gap-2.5 rounded-2xl border border-line bg-surface px-3.5 py-2.5 text-[12.5px] shadow-soft"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-ink">
                          {isQueuedOffline
                            ? `离线队列待发（约 ${remainingMin} 分钟内节点上线后自动发送）`
                            : job.state === 'waiting_platform_approval'
                              ? '等待平台审批确认'
                              : isRunning
                                ? '正在通过本地执行节点生成回复'
                                : isCancelled
                                  ? formatCancellationLabel(job.cancellationOutcome)
                                  : terminalErrCopy
                                    ? terminalErrCopy.title
                                    : job.state}
                        </span>
                        {(isQueuedOffline || isTerminalErr || job.state === 'waiting_platform_approval') && (
                          <span
                            className={cn(
                              'rounded-md px-1.5 py-0.2 text-[10.5px] font-medium',
                              isTerminalErr
                                ? 'bg-status-error/12 text-status-error'
                                : 'bg-status-attention/15 text-status-attention-ink'
                            )}
                          >
                            {isQueuedOffline
                              ? '离线排队'
                              : job.state === 'waiting_platform_approval'
                                ? '待审批'
                                : terminalErrCopy
                                  ? terminalErrCopy.badge
                                  : '异常'}
                          </span>
                        )}
                      </div>
                      {job.progressPreview && isRunning && (
                        <p
                          data-testid="direct-dm-progress-preview"
                          className="line-clamp-3 whitespace-pre-wrap text-[12px] text-ink-secondary"
                        >
                          {job.progressPreview}
                        </p>
                      )}
                      {job.promptPreview && isQueuedOffline && (
                        <p className="truncate text-[11.5px] text-ink-muted">
                          待发内容：{job.promptPreview}
                        </p>
                      )}
                      {job.platformApprovalRef && (
                        <p className="font-mono text-[11px] text-ink-muted">
                          审批参考：{job.platformApprovalRef}
                        </p>
                      )}
                    </div>
                    {(isRunning || isQueuedOffline) && (
                      <Button
                        size="sm"
                        variant="secondary"
                        data-testid={`cancel-relay-job-${job.jobId}`}
                        onClick={() => {
                          void cancelDirectDmRelayJob(activeConvId, job.jobId).then((res) => {
                            if (res.ok && !isQueuedOffline && isMainSessionGrokDm) {
                              showNotice('info', '已请求取消；Grok 可能仍会完成并保留这条消息。')
                            }
                          })
                        }}
                      >
                        {isQueuedOffline ? '取消排队' : '停止生成'}
                      </Button>
                    )}
                    {convKind === 'dm' && (isTerminalErr || isCancelled) && (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label="关闭提示"
                        data-testid={`dismiss-relay-job-${job.jobId}`}
                        onClick={() => dismissDirectDmRelayJob(activeConvId, job.jobId)}
                      >
                        关闭
                      </Button>
                    )}
                  </div>
                )
              })}
            </div>
          )}
          {activeRuns.length > 0 && (
            <div
              data-testid="timeline-active-runs"
              role="status"
              aria-live="polite"
              className="space-y-2 pt-1"
            >
              {activeRuns.map((run) => {
                const runPlatformId: PlatformId = isKnownPlatformId(run.providerId)
                  ? run.providerId
                  : primaryPlatformId
                return (
                  <div
                    key={run.requestId}
                    data-testid={`timeline-run-${run.requestId}`}
                    data-run-phase={run.phase}
                    className="flex items-start gap-2.5"
                  >
                    <div className="shrink-0 pt-0.5">
                      <HubBotAvatar
                        emoji=""
                        seed={run.botRouteKey}
                        platformId={runPlatformId}
                        isWorking
                        size="xs"
                        ringClassName="ring-main"
                      />
                    </div>
                    <div className="flex flex-col items-start gap-1">
                      {convKind !== 'dm' && (
                        <span className="px-1 text-[11px] font-medium text-ink-secondary">
                          {run.botDisplayName}
                        </span>
                      )}
                      <div className="inline-flex items-center gap-2 rounded-2xl rounded-tl-sm border border-line bg-surface px-3.5 py-2 text-[12.5px] text-ink-secondary shadow-soft">
                        <span>{formatActiveRunPhaseText(run)}</span>
                        <RunningDotsIndicator className="text-accent-600" />
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
          {activeContextWindow?.hasAfter && (
            <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
              <button
                type="button"
                data-testid="load-context-after-btn"
                disabled={Boolean(activeContextWindow.loadingAfter)}
                onClick={handleLoadContextAfter}
                className="rounded-full border border-line bg-surface px-3 py-1 text-[11.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink disabled:opacity-60"
              >
                {activeContextWindow.loadingAfter ? '正在加载更新历史…' : '加载更新历史'}
              </button>
              <button
                type="button"
                data-testid="exit-context-window-btn"
                onClick={() => void exitContextWindowMode(activeConvId)}
                className="rounded-full border border-line-strong bg-main px-3 py-1 text-[11.5px] font-medium text-ink hover:bg-hover"
              >
                回到最新消息
              </button>
            </div>
          )}
          {visibleTimeline.length > 0 && (
            <ParallelDelegationInlineSlot
              conversationId={activeConvId}
              unboundOnly
              renderedMessageIds={renderedMessageIds}
            />
          )}
        </div>

        {/* Item 4: Shared Floating Jump Controls (Return to Origin after Quote/Cross-Session Jump + Direct Jump-to-Present) */}
        <ScrollToBottomBar
          showScrollToBottom={!isAtBottom}
          unreadCount={unreadWhileScrolledUp}
          onScrollToBottom={() =>
            activeContextWindow
              ? void exitContextWindowMode(activeConvId)
              : scrollTimelineToBottom(false)
          }
          showReturnToOrigin={Boolean(activeReturnEntry) || returnOriginScrollTop !== null}
          returnToOriginLabel={
            activeReturnEntry
              ? activeReturnEntry.conversationId === activeConvId
                ? '返回原阅读位置'
                : `返回 · ${activeReturnEntry.conversationTitle}`
              : '返回原阅读位置'
          }
          onReturnToOrigin={handleReturnToOriginScroll}
        />
      </div>

      {/* Composer: Group @ mention popover + auto-growing multiline textarea + IME-safe Enter */}
      <div className="relative shrink-0 border-t border-line bg-canvas/70 px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-4">
        <FriendDelegationBar
          sourceConversationId={activeConvId}
          currentBotRouteKey={
            convKind === 'dm' && primaryBotParticipant?.route
              ? buildBotRouteKey(primaryBotParticipant.route)
              : null
          }
          quotedSnippet={replyTarget?.preview ?? null}
        />

        {/* RHEA-686: Active custom collab topic pill (only visible when user switched/created a topic) */}
        {activeTopicForConv && (
          <div
            data-testid="active-collab-topic-pill"
            className="mb-1.5 flex items-center justify-between gap-2 rounded-xl border border-line bg-main px-2.5 py-1 text-[11.5px] text-ink-secondary"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
              <Layers className="size-3.5 shrink-0 text-accent-600" aria-hidden />
              <span className="truncate">
                当前协作主题：
                <strong className="font-medium text-ink">
                  {activeTopicForConv.topicLabel || activeTopicForConv.topicKey}
                </strong>
              </span>
            </span>
            <button
              type="button"
              aria-label="切回默认协作主题"
              data-testid="clear-active-collab-topic-btn"
              onClick={() => setConversationCollabTopic(activeConvId, null)}
              className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-hover hover:text-ink"
            >
              恢复默认
            </button>
          </div>
        )}

        {/* Item 3: Group @ / ＠ Authorized Member Candidate Popover */}
        {convKind !== 'dm' && activeMentionSpan && (
          <div
            role="listbox"
            aria-label="选择要提及的群成员"
            data-testid="group-mention-popover"
            className="absolute right-3 bottom-full left-3 z-30 mb-1.5 max-h-60 max-w-sm overflow-y-auto rounded-2xl border border-line-strong bg-main p-1.5 shadow-float sm:left-4"
          >
            {mentionCandidates.length === 0 ? (
              <div
                data-testid="group-mention-empty"
                className="px-3 py-2 text-[12px] text-ink-muted"
              >
                没有匹配的已授权群成员
              </div>
            ) : (
              mentionCandidates.map((cand, idx) => {
                const entry = scoped.bots.find(b => b.routeKey === cand.routeKey)
                const isHighlighted = idx === mentionCursor
                const candPlatform: PlatformId = isKnownPlatformId(cand.route.providerId)
                  ? cand.route.providerId
                  : 'gemini'
                const iconSrc = platformIcon(candPlatform)
                const alreadyPicked = selectedMentions.some(
                  (r) => buildBotRouteKey(r) === cand.routeKey
                )
                return (
                  <button
                    key={cand.routeKey}
                    type="button"
                    role="option"
                    aria-selected={isHighlighted}
                    data-testid={`group-mention-option-${cand.route.accountId}-${cand.route.botId}`}
                    data-route-key={cand.routeKey}
                    onMouseEnter={() => setMentionCursor(idx)}
                    onMouseDown={(e) => {
                      // Prevent textarea blur before click on mouse & touch
                      e.preventDefault()
                    }}
                    onClick={() => handleSelectMentionCandidate(cand)}
                    className={cn(
                      'flex min-h-[40px] w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left text-[13px] transition-colors',
                      isHighlighted ? 'bg-active text-ink' : 'text-ink-secondary hover:bg-hover hover:text-ink'
                    )}
                  >
                    <HubBotAvatar
                      emoji=""
                      seed={cand.routeKey}
                      platformId={candPlatform}
                      size="xs"
                      ringClassName="ring-main"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-ink">{cand.displayName}</span>
                        {iconSrc && (
                          <img
                            src={iconSrc}
                            alt=""
                            className="size-3.5 shrink-0 rounded-sm object-contain opacity-80"
                          />
                        )}
                        {cand.isDuplicateName && (
                          <span
                            data-testid="group-mention-disambig"
                            className="truncate text-[11px] font-normal text-ink-muted"
                          >
                            · {cand.disambiguationTag}
                          </span>
                        )}
                      </span>
                      {entry && (() => {
                        const summary = summarizeHubBotAvailability(
                          entry,
                          scoped.nodes,
                          wsStatus === 'connected',
                          'group_or_collab'
                        )
                        if (summary.isHealthyNormal || !summary.shortReason) return null
                        return (
                          <span className="block truncate text-[11px] text-ink-muted">
                            {summary.shortReason}
                          </span>
                        )
                      })()}
                    </span>
                    {alreadyPicked && <Check className="size-3.5 shrink-0 text-accent-600" aria-hidden />}
                  </button>
                )
              })
            )}
          </div>
        )}

        <form ref={composerFormRef} onSubmit={(e) => void handleSubmit(e)} data-testid="chat-composer-form">
          {promptSlash.menu}

          {/* Hidden unified file picker for attachments */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={providerAttachmentCap.accept || undefined}
            data-testid="composer-file-input"
            className="hidden"
            onChange={(e) => {
              const files = Array.from(e.target.files ?? [])
              e.target.value = ''
              if (files.length > 0) void enqueueDraftFiles(files)
            }}
          />

          {/* Selected exact BotRouteTuple mention pills (multi-select & disambiguated) */}
          {convKind !== 'dm' && selectedMentions.length > 0 && (
            <div
              data-testid="selected-mentions-bar"
              className="mb-1.5 flex flex-wrap items-center gap-1.5"
            >
              {selectedMentions.map((route) => {
                const rk = buildBotRouteKey(route)
                const bot = conversationBots.find(
                  (p) => p.route && buildBotRouteKey(p.route) === rk
                )
                const label = bot?.displayName ?? route.botId
                const showDisambig =
                  bot && duplicateGroupBotNames.has(normalizeMentionName(bot.displayName))
                return (
                  <span
                    key={rk}
                    data-testid={`selected-mention-${route.accountId}-${route.botId}`}
                    data-route-key={rk}
                    className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-main px-2.5 py-0.5 text-[11.5px] font-medium text-ink"
                  >
                    <span>
                      @{label}
                      {showDisambig && (bot?.accountAlias || route.accountId)
                        ? ` · ${bot?.accountAlias || route.accountId}`
                        : ''}
                    </span>
                    <button
                      type="button"
                      aria-label={`移除 @${label}`}
                      onClick={() => removeSelectedMention(rk)}
                      className="rounded-full p-0.5 text-ink-muted hover:bg-hover hover:text-ink"
                    >
                      <X className="size-3" aria-hidden />
                    </button>
                  </span>
                )
              })}
            </div>
          )}

          {!editingMsg && draftReferences.length > 0 && (
            <ComposerReferencesStrip
              references={draftReferences}
              resolvedByKey={resolvedRefsForScope}
              onRemove={(ref) => {
                const targetKey = buildMessageReferenceKey(ref)
                setDraftReferences((prev) =>
                  prev.filter((item) => buildMessageReferenceKey(item) !== targetKey)
                )
              }}
            />
          )}

          {replyTarget && !editingMsg && (
            <>
              <QuoteDraft
                text={replyTarget.preview}
                cancel={() => setReplyTarget(null)}
                scopeRef={composerFormRef}
              />
              {isMainSessionGrokDm && (
                <p
                  data-testid="main-session-quote-drop-notice"
                  className="mb-1.5 px-1 text-[11.5px] text-ink-muted"
                >
                  主会话直聊不会把引用摘录写入 Grok 官方对话，Grok 仅会收到本次输入正文。
                </p>
              )}
            </>
          )}
          {editingMsg && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-line bg-main px-3 py-1.5 text-[11.5px] text-ink-secondary">
              <span className="truncate">
                编辑消息
              </span>
              <button
                type="button"
                onClick={() => {
                  const wasEditing = Boolean(editingMsg)
                  setReplyTarget(null)
                  setEditingMsg(null)
                  if (wasEditing) {
                    setDraftState(draftKey ? getPersistedComposerDraft(draftKey) : '')
                  }
                }}
                aria-label="取消引用或编辑"
                className="text-ink-muted hover:text-ink"
              >
                <X className="size-3.5" aria-hidden />
              </button>
            </div>
          )}

          {/* Draft Attachment Strip (thumbnail / file chip / status / single retry / single remove) */}
          {draftAttachments.length > 0 && (
            <div
              data-testid="composer-attachment-strip"
              className="mb-2 flex flex-wrap items-stretch gap-2"
            >
              {draftAttachments.map((att) => {
                const isErr =
                  att.status === 'failed' ||
                  att.status === 'too-large' ||
                  att.status === 'empty' ||
                  att.status === 'unsupported'
                const isBusy = att.status === 'reading' || att.status === 'uploading'
                return (
                  <div
                    key={att.localId}
                    data-testid={`draft-attachment-${att.localId}`}
                    data-attachment-status={att.status}
                    data-attachment-id={att.uploaded?.attachmentId}
                    className={cn(
                      'group/att relative flex max-w-[240px] items-center gap-2 rounded-xl border px-2 py-1.5 text-[11.5px]',
                      isErr
                        ? 'border-status-error/40 bg-status-error/8 text-status-error-ink'
                        : 'border-line bg-main text-ink'
                    )}
                  >
                    {att.previewDataUrl ? (
                      <img
                        src={att.previewDataUrl}
                        alt={att.name}
                        className="size-10 shrink-0 rounded-lg object-cover"
                      />
                    ) : (
                      <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-sunken text-ink-muted">
                        <FileText className="size-4" aria-hidden />
                      </span>
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium text-ink">{att.name}</p>
                      <p className="truncate text-[10.5px] text-ink-muted">
                        {isBusy
                          ? att.status === 'reading'
                            ? '读取中…'
                            : '上传中…'
                          : isErr
                            ? att.errorMessage ?? '上传失败'
                            : `${formatBytes(att.sizeBytes)} · 已就绪`}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      {isBusy && (
                        <Loader2
                          className="size-3.5 animate-spin text-ink-muted motion-reduce:animate-none"
                          aria-hidden
                        />
                      )}
                      {att.status === 'failed' && att.dataBase64 && (
                        <button
                          type="button"
                          aria-label={`重试上传 ${att.name}`}
                          data-testid={`draft-attachment-retry-${att.localId}`}
                          onClick={() => handleRetryDraftAttachment(att.localId)}
                          className="grid size-6 place-items-center rounded-md text-status-error-ink hover:bg-status-error/15"
                        >
                          <RotateCcw className="size-3.5" aria-hidden />
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={`移除附件 ${att.name}`}
                        data-testid={`draft-attachment-remove-${att.localId}`}
                        onClick={() => handleRemoveDraftAttachment(att.localId)}
                        className="grid size-6 place-items-center rounded-md text-ink-muted hover:bg-hover hover:text-ink"
                      >
                        <X className="size-3.5" aria-hidden />
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {!editingMsg && (
            <HubConsultChips
              candidates={consultCandidates}
              selected={consultTargets}
              onChange={setConsultTargets}
              chatBotName={primaryBotParticipant?.displayName ?? '当前 Bot'}
            />
          )}

          {/* RHEA-734 Explicit Current-Turn Collaboration Attachment Authorization Control */}
          {!editingMsg && consultTargets.length === 0 && collabAttachmentCandidates.length > 0 && (
            <div
              data-testid="composer-collab-att-control"
              className="mb-2 space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  data-testid="composer-collab-att-toggle"
                  aria-expanded={collabSelectorOpen}
                  onClick={() => setCollabSelectorOpen((v) => !v)}
                  className={cn(
                    'inline-flex min-h-[28px] max-w-full flex-wrap items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500',
                    collabUnsupportedCandidateCount > 0
                      ? 'border-status-attention/40 bg-status-attention/10 text-status-attention-ink hover:bg-status-attention/15'
                      : 'border-line bg-surface text-ink-secondary hover:bg-hover hover:text-ink'
                  )}
                >
                  <Paperclip className="size-3 shrink-0" aria-hidden />
                  <span className="tabular-nums">
                    {collabAuthorizedAttachmentIds === null && collabUnsupportedCandidateCount > 0
                      ? `本轮协作附件授权：默认全部（${collabAttachmentCandidates.length}）`
                      : `本轮协作附件授权：已选 ${effectiveCollabAuthorizedIds.length}/${collabAttachmentCandidates.length}`}
                  </span>
                  {collabUnsupportedCandidateCount > 0 && (
                    <span className="font-semibold">
                      · {collabUnsupportedCandidateCount} 个当前目标不支持
                    </span>
                  )}
                </button>
                {collabSelectorOpen && collabTargetChoices.length > 1 && (
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-ink-muted">
                    <span>校验目标</span>
                    <select
                      aria-label="选择校验附件兼容性的目标好友"
                      data-testid="composer-collab-att-target"
                      value={effectiveCollabTarget.routeKey}
                      onChange={(e) => {
                        setCollabTargetRouteKey(e.target.value)
                        setCollabAuthorizedAttachmentIds(null)
                      }}
                      className="h-7 rounded-lg border border-line bg-main px-2 text-[11px] text-ink"
                    >
                      {collabTargetChoices.map((choice) => (
                        <option key={choice.routeKey} value={choice.routeKey}>
                          {choice.displayName} ({choice.providerId})
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>

              {collabSelectorOpen && (
                <CollabAttachmentSelector
                  candidates={collabAttachmentCandidates}
                  selectedAttachmentIds={effectiveCollabAuthorizedIds}
                  targetDisplayName={effectiveCollabTarget.displayName}
                  targetProviderId={effectiveCollabTarget.providerId}
                  targetRouteKey={effectiveCollabTarget.routeKey || undefined}
                  relayMediaCapabilities={effectiveTargetRelayCaps}
                  onSelectionChange={(nextIds) => setCollabAuthorizedAttachmentIds(nextIds)}
                  disabled={sending}
                />
              )}
            </div>
          )}

          <div
            data-testid="chat-composer-box"
            data-expanded={composerExpanded ? 'true' : 'false'}
            data-drag-over={dragOverComposer ? 'true' : 'false'}
            onDragOver={handleComposerDragOver}
            onDragLeave={handleComposerDragLeave}
            onDrop={handleComposerDrop}
            className={cn(
              'flex flex-col gap-1.5 rounded-2xl border bg-main p-2 shadow-soft transition-colors focus-within:border-accent-500 motion-reduce:transition-none',
              dragOverComposer
                ? 'border-accent-500 bg-accent-500/5 ring-2 ring-accent-500/20'
                : 'border-line-strong'
            )}
          >
            {dragOverComposer && (
              <div
                data-testid="composer-drop-hint"
                className="pointer-events-none flex items-center justify-center rounded-xl border border-dashed border-accent-500/60 bg-accent-500/5 py-1 text-[11.5px] font-medium text-accent-600"
              >
                松开即可添加附件（支持图片、PDF、文本与音频）
              </div>
            )}
            <div className="flex items-end gap-1.5">
              <textarea
                ref={textareaRef}
                rows={1}
                value={draft}
                onPaste={handleComposerPaste}
                onSelect={promptSlash.textareaProps.onSelect}
                onBlur={promptSlash.textareaProps.onBlur}
                aria-autocomplete={promptSlash.textareaProps['aria-autocomplete']}
                aria-controls={promptSlash.textareaProps['aria-controls']}
                aria-activedescendant={promptSlash.textareaProps['aria-activedescendant']}
                onChange={(e) => {
                  const val = e.target.value
                  updateDraft(val, !editingMsg)
                  if (!composingRef.current) {
                    refreshMentionSpan(val, e.target.selectionStart ?? val.length)
                    const el = e.currentTarget ?? e.target
                    if (el) promptSlash.sync(el)
                  }
                }}
                onClick={(e) => {
                  if (!composingRef.current) {
                    const el = e.currentTarget ?? e.target
                    if (el) refreshMentionSpan(el.value, el.selectionStart ?? el.value.length)
                  }
                }}
                onCompositionStart={() => {
                  composingRef.current = true
                  promptSlash.textareaProps.onCompositionStart()
                }}
                onCompositionEnd={(e) => {
                  composingRef.current = false
                  const el = e.currentTarget ?? (e.target as HTMLTextAreaElement | null)
                  if (el) {
                    promptSlash.textareaProps.onCompositionEnd({
                      ...e,
                      currentTarget: el
                    })
                    refreshMentionSpan(el.value, el.selectionStart ?? el.value.length)
                  }
                }}
                onKeyDown={handleComposerKeyDown}
                placeholder={
                  profile.connectionState === 'offline'
                    ? '当前离线，消息将进入待发队列…'
                    : viewport === 'mobile'
                      ? convKind === 'group'
                        ? '发消息，@ 提及或 / 模板…'
                        : '发消息或 / 模板…'
                      : convKind === 'group'
                        ? `给 ${convTitle} 发消息（@ 提及、/ 模板、粘贴或拖拽附件）…`
                        : `给 ${convTitle} 发消息（/ 模板、粘贴或拖拽附件）…`
                }
                aria-label="消息输入框"
                data-testid="chat-composer-input"
                style={{
                  minHeight: composerExpanded ? 160 : DEFAULT_MIN_TEXTAREA_PX,
                  maxHeight: composerExpanded ? EXPANDED_MAX_TEXTAREA_PX : COMPACT_MAX_TEXTAREA_PX
                }}
                className="min-w-0 flex-1 resize-none bg-transparent px-1.5 py-2 text-[13.5px] leading-5 text-ink placeholder:text-ink-faint outline-none"
              />
            </div>

            <div className="flex items-center justify-between gap-2 pt-0.5">
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  data-testid="composer-attach-btn"
                  disabled={!canWriteMessages || Boolean(editingMsg) || !providerAttachmentCap.supported}
                  title={
                    providerAttachmentCap.supported
                      ? '添加附件（支持粘贴图片与拖拽文件）'
                      : providerAttachmentCap.reason
                  }
                  aria-label="添加附件"
                  onClick={() => fileInputRef.current?.click()}
                  className="press-icon grid size-8 place-items-center rounded-xl text-ink-muted hover:bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Paperclip className="size-4" aria-hidden />
                </button>
                {promptSlash.button}
                {consultAvailable && (
                  <HubConsultPicker
                    candidates={consultCandidates}
                    selected={consultTargets}
                    onChange={setConsultTargets}
                    disabled={!canWriteMessages || Boolean(editingMsg)}
                  />
                )}
                <HubWorkspacePopover conversationId={activeConvId} />
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={handleToggleComposerExpand}
                  data-testid="composer-expand-toggle"
                  aria-label={composerExpanded ? '收起大编辑区' : '展开大编辑区'}
                  aria-pressed={composerExpanded}
                  title={composerExpanded ? '收起大编辑区' : '展开大编辑区'}
                  className="press-icon grid size-8 place-items-center rounded-xl text-ink-muted hover:bg-hover hover:text-ink"
                >
                  {composerExpanded ? (
                    <Minimize2 className="size-4" aria-hidden />
                  ) : (
                    <Maximize2 className="size-4" aria-hidden />
                  )}
                </button>
                {activeRuns.length > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    data-testid="chat-stop-btn"
                    onClick={() => void cancelConversationRuns(activeConvId)}
                    className="min-h-[34px] shrink-0 rounded-xl px-3"
                  >
                    <Square className="size-3 fill-current" aria-hidden />
                    停止
                  </Button>
                )}
                <Button
                  type="submit"
                  size="sm"
                  disabled={!canSubmitCurrentDraft}
                  data-testid="chat-send-btn"
                  className="min-h-[34px] shrink-0 rounded-xl px-3.5"
                >
                  <Send className="size-3.5" aria-hidden />
                  {editingMsg ? '保存' : profile.connectionState === 'offline' ? '存待发' : '发送'}
                </Button>
              </div>
            </div>
          </div>
        </form>
      </div>

      {/* RHEA-686: Collaboration History & Archive Drawer */}
      {collabEnabled && (
        <CollabHistoryDrawer
          open={collabHistoryOpen}
          sourceConversationId={activeConvId}
          initialThreadId={collabHistoryThreadId}
          defaultCallerRoute={primaryBotParticipant?.route ?? null}
          onClose={() => setCollabHistoryOpen(false)}
        />
      )}

      {/* Item 5: Canonical Shared Message Context Menu (strictly separated from sidebar list menu & capability-gated) */}
      <MessageContextMenu
        open={Boolean(msgContextMenu)}
        x={msgContextMenu?.x ?? 0}
        y={msgContextMenu?.y ?? 0}
        capabilities={{
          canCopy: Boolean(msgContextMenu?.msg.text.trim().length),
          canCopyLink: Boolean(msgContextMenu),
          copyLinkDisabled: msgContextMenu
            ? isOfflineOrTemporaryMessage({
                messageId: msgContextMenu.msg.messageId,
                seq: msgContextMenu.msg.seq
              })
            : true,
          copyLinkDisabledReason: '消息尚未同步至 Hub，同步完成后可复制稳定链接',
          canQuote: canWriteMessages,
          canEdit: Boolean(
            msgContextMenu?.isOwn && canWriteMessages && msgContextMenu.msg.status === 'active'
          ),
          canDelete: Boolean(
            msgContextMenu?.isOwn && canWriteMessages && msgContextMenu.msg.status === 'active'
          ),
          deleteLabel: '撤回消息',
          canOpenCanvas: Boolean(
            msgContextMenu?.isBotMessage && msgContextMenu.msg.text.trim().length > 0
          ),
          canInspect: Boolean(msgContextMenu)
        }}
        onClose={() => setMsgContextMenu(null)}
        onCopy={() => {
          if (msgContextMenu) handleCopy(msgContextMenu.msg.messageId, msgContextMenu.msg.text)
        }}
        onCopyLink={() => {
          if (msgContextMenu) handleCopyMessageLink(msgContextMenu.msg)
        }}
        onQuote={() => {
          if (!msgContextMenu) return
          setReplyTarget({
            messageId: msgContextMenu.msg.messageId,
            preview: msgContextMenu.msg.text
          })
          textareaRef.current?.focus()
        }}
        onEdit={() => {
          if (!msgContextMenu) return
          setEditingMsg({
            messageId: msgContextMenu.msg.messageId,
            version: msgContextMenu.msg.version
          })
          setDraftState(msgContextMenu.msg.text)
          textareaRef.current?.focus()
        }}
        onDelete={() => {
          if (!msgContextMenu) return
          void deleteMessage(activeConvId, msgContextMenu.msg.messageId)
        }}
        onOpenCanvas={() => {
          if (!msgContextMenu) return
          const titleMatch = /^(?:---[\s\S]*?---\s*)?#+\s+(.+)$/m.exec(msgContextMenu.msg.text)
          setCanvasDoc({
            title: titleMatch?.[1]?.replace(/[*`]/g, '').trim() || convTitle,
            markdown: msgContextMenu.msg.text
          })
        }}
        onInspect={() => {
          if (!msgContextMenu) return
          const target = msgContextMenu
          const resolvedRoute: BotRouteTuple | null = target.isBotMessage
            ? target.msg.authorRoute ??
              (primaryBotParticipant?.route && convKind === 'dm'
                ? primaryBotParticipant.route
                : {
                    hubId: profile.hubId ?? 'hub',
                    providerId: target.resolvedBotPlatform as BotRouteTuple['providerId'],
                    accountId: target.accountAlias ?? session.accountId,
                    botId:
                      (typeof target.msg.metadata?.['botId'] === 'string'
                        ? target.msg.metadata['botId']
                        : target.msg.authorId)
                  })
            : null
          setInspectedMessage({
            msg: target.msg,
            authorLabel: target.authorLabel,
            isBotMessage: target.isBotMessage,
            platformId: target.resolvedBotPlatform,
            accountAlias: target.accountAlias,
            route: resolvedRoute
          })
        }}
      />

      {/* Item 2 & 5: Canonical Shared Message Details & 4-Tuple Audit Modal */}
      <MessageDetailModal
        detail={
          inspectedMessage
            ? ({
                messageId: inspectedMessage.msg.messageId,
                authorLabel: inspectedMessage.authorLabel,
                isBotMessage: inspectedMessage.isBotMessage,
                createdAtMs: inspectedMessage.msg.createdAtMs,
                seq: inspectedMessage.msg.seq,
                version: inspectedMessage.msg.version,
                platformLabel: platformDisplayName(inspectedMessage.platformId),
                accountAlias: inspectedMessage.accountAlias,
                sourceLabel: `服务器会话 · ${profile.displayName}`,
                route: inspectedMessage.route
              } satisfies MessageDetailPayload)
            : null
        }
        onClose={() => setInspectedMessage(null)}
      />

      {/* Optional Canvas Reader for Long Messages */}
      {canvasDoc && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="长文阅读"
          data-testid="long-message-canvas-dialog"
          className="absolute inset-0 z-30 flex flex-col bg-main"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-canvas px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <FileText className="size-4 shrink-0 text-ink-secondary" aria-hidden />
              <span className="truncate text-[13.5px] font-semibold text-ink">
                {canvasDoc.title}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => handleCopy('canvas', canvasDoc.markdown)}
              >
                <Copy className="size-3.5" aria-hidden />
                复制全文
              </Button>
              <Button
                size="sm"
                variant="secondary"
                data-testid="close-canvas-btn"
                onClick={() => setCanvasDoc(null)}
              >
                <X className="size-3.5" aria-hidden />
                返回对话
              </Button>
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6">
            <article className="mx-auto max-w-[780px] text-[14.5px] leading-[1.7] text-ink">
              <MarkdownText text={canvasDoc.markdown} />
            </article>
          </div>
        </div>
      )}
      {contextInspectorOpen && (
        <ContextInspectorDrawer
          open={contextInspectorOpen}
          inspection={hubContextInspection}
          onClose={() => setContextInspectorOpen(false)}
        />
      )}
    </section>
  )
}
