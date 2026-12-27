import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  CornerUpLeft,
  Edit3,
  Eye,
  FileText,
  Globe,
  Loader2,
  Maximize2,
  Minimize2,
  MonitorOff,
  RefreshCw,
  Search,
  Send,
  Trash2,
  Users,
  WifiOff,
  X
} from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import { resolveBotAvailability, resolveHubBotAvailability } from '@shared/hub/botAvailability'
import type { BotRouteTuple } from '@shared/hub/types'
import {
  buildBotRouteKey,
  isSafeActionUrl,
  type BotIdentityBadge,
  type NativeWebFallback,
  type RichMessageEnvelope
} from '@shared/richMessage'
import { ContextInspectorDrawer } from '@/components/hub/ContextInspectorDrawer'
import type { BotContextInspection } from '@/components/hub/types'
import { MarkdownText } from '@/components/chat/MarkdownText'
import { LongMessageInlineView } from '@/components/rich/LongMessageInlineView'
import { RichMessageCard } from '@/components/rich/RichMessageCard'
import { ArkDrawerToggleSvg } from '@/components/ui/ArkGlyphs'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'
import { platformDisplayName } from '@/lib/conversationExport'
import {
  parseHubMessageContent,
  type HubRichActionReceipt
} from '@/lib/hubMessageParser'
import { getOfficialHttpsUrl, isKnownPlatformId } from '@/lib/platformCapabilities'
import { shortcutLabel } from '@/lib/shortcuts'
import type { HubDelegationView, HubMessageView } from '@/services/hubClient'
import {
  useHubConnectionStore,
  type ActiveHubBotRun
} from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import {
  getEffectiveHubConversationTitle,
  useHubConversationPrefsVersion
} from '@/components/sidebar/BotList'
import { BotAvailabilityBadge } from './BotAvailabilityBadge'
import { FriendDelegationBar } from './FriendDelegationBar'
import { ParallelDelegationInlineSlot } from './ParallelDelegationBatchCard'

export interface LunaChatPaneProps {
  readonly viewport?: 'desktop' | 'mobile'
  readonly inspectorOpen?: boolean
  readonly onToggleInspector?: () => void
  readonly onBackMobile?: () => void
}

/**
 * Per-(hubId, accountId, conversationId) draft store kept in memory so switching
 * conversations or sidebar filters never discards unsent text, while strictly
 * isolating drafts across accounts and servers.
 */
const conversationDrafts = new Map<string, string>()

export function clearLunaChatDraftsForTests(): void {
  conversationDrafts.clear()
}

export function getLunaChatDraft(scopeDraftKey: string): string {
  return conversationDrafts.get(scopeDraftKey) ?? ''
}

const COMPACT_MAX_TEXTAREA_PX = 168
const EXPANDED_MAX_TEXTAREA_PX = 340
const DEFAULT_MIN_TEXTAREA_PX = 38
const EMPTY_ACTIVE_RUNS: readonly ActiveHubBotRun[] = []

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
    kind === 'friend_dm_reply' ||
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

export function LunaChatPane({
  viewport = 'desktop',
  inspectorOpen = true,
  onToggleInspector,
  onBackMobile
}: LunaChatPaneProps) {
  const profile = useHubConnectionStore((s) => s.getActiveProfile())
  const session = useHubConnectionStore((s) => s.getActiveSession())
  const scoped = useHubConnectionStore((s) => s.getActiveScopedData())
  const wsStatus = useHubConnectionStore((s) => s.wsStatus)
  const wsManualDisconnected = useHubConnectionStore((s) => s.wsManualDisconnected)
  const syncing = useHubConnectionStore((s) => s.syncing)
  const activeBotRunsByConversationId = useHubConnectionStore((s) => s.activeBotRunsByConversationId)

  const sendMessage = useHubConnectionStore((s) => s.sendMessage)
  const editMessage = useHubConnectionStore((s) => s.editMessage)
  const deleteMessage = useHubConnectionStore((s) => s.deleteMessage)
  const dispatchRichCardAction = useHubConnectionStore((s) => s.dispatchRichCardAction)
  const enqueueOfflineMessage = useHubConnectionStore((s) => s.enqueueOfflineMessage)
  const editOfflineOutboxItem = useHubConnectionStore((s) => s.editOfflineOutboxItem)
  const removeOfflineOutboxItem = useHubConnectionStore((s) => s.removeOfflineOutboxItem)
  const reconnectActive = useHubConnectionStore((s) => s.reconnectActive)
  const selectConversation = useHubConnectionStore((s) => s.selectConversation)
  const dismissOfflineNodeAlert = useHubConnectionStore((s) => s.dismissOfflineNodeAlert)
  const hubScopeKey = useHubConnectionStore((s) => s.getActiveScopeKey())
  const hubConvPrefsVersion = useHubConversationPrefsVersion()

  const activeConvId = scoped?.activeConversationId ?? null
  const draftKey =
    profile?.hubId && session?.accountId && activeConvId
      ? `${profile.hubId}::${session.accountId}::${activeConvId}`
      : null

  const [draft, setDraftState] = useState(() => (draftKey ? conversationDrafts.get(draftKey) ?? '' : ''))
  const [composerExpanded, setComposerExpanded] = useState(false)
  const [sending, setSending] = useState(false)
  const [selectedMentions, setSelectedMentions] = useState<BotRouteTuple[]>([])
  const [replyTarget, setReplyTarget] = useState<{ messageId: string; preview: string } | null>(null)
  const [editingMsg, setEditingMsg] = useState<{ messageId: string; version: number } | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [canvasDoc, setCanvasDoc] = useState<{ title: string; markdown: string } | null>(null)
  const [editingOutboxKey, setEditingOutboxKey] = useState<string | null>(null)
  const [editingOutboxText, setEditingOutboxText] = useState('')
  const [collabDetailsOpen, setCollabDetailsOpen] = useState(false)

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const composingRef = useRef(false)
  const draftKeyRef = useRef<string | null>(draftKey)
  draftKeyRef.current = draftKey

  const contextInspectorOpen = useUnifiedSurfaceStore((s) => s.contextInspectorOpen)
  const setContextInspectorOpen = useUnifiedSurfaceStore((s) => s.setContextInspectorOpen)
  const toggleContextInspector = useUnifiedSurfaceStore((s) => s.toggleContextInspector)

  const updateDraft = useCallback((next: string, persist = true) => {
    setDraftState(next)
    if (persist && draftKeyRef.current) {
      if (next) conversationDrafts.set(draftKeyRef.current, next)
      else conversationDrafts.delete(draftKeyRef.current)
    }
  }, [])

  // Restore conversation-scoped draft when switching conversations/accounts/servers
  useEffect(() => {
    setDraftState(draftKey ? conversationDrafts.get(draftKey) ?? '' : '')
    setReplyTarget(null)
    setEditingMsg(null)
    setSelectedMentions([])
    setCanvasDoc(null)
    setCollabDetailsOpen(false)
  }, [draftKey])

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

  // Collect persisted rich-card receipts + offline-pending rich drafts
  const { receiptsByEnvelopeId, pendingRichByEnvelopeId, visibleTimeline } = useMemo(() => {
    const receipts = new Map<string, HubRichActionReceipt>()
    const pendingRich = new Map<string, { idempotencyKey: string; summary: string }>()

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
      parsed: msg.status === 'deleted' ? null : parseHubMessageContent(msg.text)
    }))

    for (const entry of parsedItems) {
      if (entry.parsed?.kind === 'rich_receipt') {
        receipts.set(entry.parsed.receipt.envelopeId, entry.parsed.receipt)
      }
    }

    const q = searchQuery.trim().toLowerCase()
    const filtered = parsedItems.filter((entry) => {
      if (entry.parsed?.kind === 'rich_receipt') return false
      if (!q) return true
      return entry.msg.text.toLowerCase().includes(q) || entry.msg.authorId.toLowerCase().includes(q)
    })

    return {
      receiptsByEnvelopeId: receipts,
      pendingRichByEnvelopeId: pendingRich,
      visibleTimeline: filtered
    }
  }, [rawMessages, scoped?.offlineOutbox, searchQuery])

  const conversationBots = useMemo(() => {
    return (activeConv?.participants ?? []).filter((p) => p.kind === 'bot' && p.route)
  }, [activeConv])

  const conversationOutbox = useMemo(
    () =>
      (scoped?.offlineOutbox ?? []).filter(
        (item) => item.conversationId === activeConvId && item.kind === 'message'
      ),
    [scoped?.offlineOutbox, activeConvId]
  )

  const conversationDelegations = useMemo(() => {
    if (!activeConvId || !scoped) return []
    return scoped.delegations.filter((d) => d.sourceConversationId === activeConvId)
  }, [scoped, activeConvId])

  const inlineCollabMeta = useMemo(
    () => (conversationDelegations.length > 0 ? summarizeInlineCollaboration(conversationDelegations) : null),
    [conversationDelegations]
  )

  // Anchor inline collaboration status to the latest bot message (or last timeline message)
  const collabAnchorMessageId = useMemo(() => {
    if (conversationDelegations.length === 0 || visibleTimeline.length === 0) return null
    for (let i = visibleTimeline.length - 1; i >= 0; i--) {
      const m = visibleTimeline[i]!.msg
      if (isLegacyOrAuthorBotMessage(m) && m.status !== 'deleted') return m.messageId
    }
    return visibleTimeline[visibleTimeline.length - 1]!.msg.messageId
  }, [conversationDelegations.length, visibleTimeline])

  const activeRuns = activeConvId
    ? (activeBotRunsByConversationId[activeConvId] ?? EMPTY_ACTIVE_RUNS)
    : EMPTY_ACTIVE_RUNS
  const primaryActiveRun = activeRuns[0] ?? null

  const syncStatusMeta = useMemo((): { text: string; tone: 'attention' | 'error' | 'muted' } | null => {
    if (wsStatus === 'connected') return null
    if (wsStatus === 'revoked' || profile?.connectionState === 'revoked') {
      return { text: '授权已撤销', tone: 'error' }
    }
    if (wsManualDisconnected) {
      return { text: '同步已暂停', tone: 'muted' }
    }
    if (profile?.connectionState === 'offline') {
      return { text: '离线模式', tone: 'attention' }
    }
    return { text: '重连实时推送中 · HTTP 可用', tone: 'attention' }
  }, [wsStatus, wsManualDisconnected, profile?.connectionState])

  if (!profile || !session || !scoped || !activeConvId) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-main p-8 text-center">
        <FileText className="size-7 text-ink-faint" aria-hidden />
        <p className="mt-2 text-[14px] font-medium text-ink">选择一个会话</p>
      </div>
    )
  }

  void hubConvPrefsVersion
  const rawConvTitle = activeConv?.title ?? activePreview?.title ?? activeConvId
  const convTitle = getEffectiveHubConversationTitle(hubScopeKey, activeConvId, rawConvTitle)
  const convKind = activeConv?.kind ?? activePreview?.kind ?? 'dm'
  const participantCount = activeConv?.participants.length ?? 0
  const primaryBotParticipant = conversationBots[0]
  const primaryPlatformId: PlatformId = isKnownPlatformId(primaryBotParticipant?.route?.providerId)
    ? primaryBotParticipant.route.providerId
    : isKnownPlatformId(primaryBotParticipant?.platformId)
      ? primaryBotParticipant.platformId
      : 'grok'
  const primaryDirBot = primaryBotParticipant?.route
    ? scoped.bots.find((b) => buildBotRouteKey(b.route) === buildBotRouteKey(primaryBotParticipant.route!))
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

  const toggleMentionRoute = (route: BotRouteTuple) => {
    const key = buildBotRouteKey(route)
    setSelectedMentions((prev) =>
      prev.some((r) => buildBotRouteKey(r) === key)
        ? prev.filter((r) => buildBotRouteKey(r) !== key)
        : [...prev, route]
    )
  }

  const submitCurrentDraft = async () => {
    const clean = draft.trim()
    if (!clean || sending) return
    setSending(true)
    try {
      if (editingMsg) {
        const ok = await editMessage(activeConvId, editingMsg.messageId, clean, editingMsg.version)
        if (ok) {
          setEditingMsg(null)
          setDraftState(draftKey ? conversationDrafts.get(draftKey) ?? '' : '')
        }
      } else {
        const res = await sendMessage({
          conversationId: activeConvId,
          text: clean,
          replyToMessageId: replyTarget?.messageId,
          mentions: selectedMentions.length > 0 ? selectedMentions : undefined
        })
        if (res.ok) {
          updateDraft('')
          setReplyTarget(null)
          setSelectedMentions([])
          setComposerExpanded(false)
          if (textareaRef.current) {
            textareaRef.current.style.height = `${DEFAULT_MIN_TEXTAREA_PX}px`
          }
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

  const activeAlert =
    scoped.offlineNodeAlert?.conversationId === activeConvId ? scoped.offlineNodeAlert : null

  const renderInlineCollabLine = () => {
    if (!inlineCollabMeta || conversationDelegations.length === 0) return null
    return (
      <div className="mt-1.5 max-w-[85%] sm:max-w-[74%]" data-testid="inline-collab-status">
        <button
          type="button"
          data-testid="inline-collab-toggle"
          aria-expanded={collabDetailsOpen}
          onClick={() => setCollabDetailsOpen((v) => !v)}
          className="inline-flex max-w-full items-center gap-1.5 rounded-lg px-2 py-1 text-left text-[12px] text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
        >
          {inlineCollabMeta.hasInProgress ? (
            <Loader2 className="size-3 shrink-0 animate-spin text-ink-muted" aria-hidden />
          ) : inlineCollabMeta.hasException ? (
            <AlertCircle className="size-3 shrink-0 text-status-error-ink" aria-hidden />
          ) : (
            <Check className="size-3 shrink-0 text-ink-muted" aria-hidden />
          )}
          <span className="truncate">{inlineCollabMeta.summaryText}</span>
          <span className="shrink-0 text-ink-muted">· 详情</span>
          {collabDetailsOpen ? (
            <ChevronDown className="size-3 shrink-0 text-ink-muted" aria-hidden />
          ) : (
            <ChevronRight className="size-3 shrink-0 text-ink-muted" aria-hidden />
          )}
        </button>

        {collabDetailsOpen && (
          <div
            data-testid="inline-collab-details"
            className="mt-1.5 space-y-1.5 rounded-xl border border-line bg-surface px-3 py-2 text-[12px]"
          >
            <ul className="divide-y divide-line/80">
              {conversationDelegations.map((del) => {
                const isException = del.status === 'revoked'
                const isQueued = del.status !== 'completed' && del.status !== 'revoked'
                return (
                  <li key={del.delegationId} className="space-y-1 py-1.5 first:pt-0 last:pb-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium text-ink">
                        {del.targetDisplayName}
                        <span className="ml-1.5 font-normal text-ink-muted">{del.targetAccountAlias}</span>
                      </span>
                      <span
                        className={cn(
                          'shrink-0 text-[11px]',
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
                    </div>
                    {del.replyText && (
                      <p className="rounded-lg bg-main px-2.5 py-1.5 text-[12px] leading-relaxed text-ink-secondary">
                        {del.replyText}
                      </p>
                    )}
                    {del.revokedReason && (
                      <p className="text-[11px] text-status-error-ink">{del.revokedReason}</p>
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        )}
      </div>
    )
  }

  return (
    <section
      aria-label={`对话区：${convTitle}`}
      className="relative flex h-full min-h-0 flex-col bg-main"
      data-testid="luna-chat-pane"
    >
      {/* Centered Bot Capsule Header: 3-column symmetric grid, single honest status, zero 390px overflow */}
      <header
        data-testid="luna-chat-header"
        className="grid h-[54px] shrink-0 grid-cols-[40px_minmax(0,1fr)_40px] items-center gap-2 border-b border-line bg-main px-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)] sm:px-4"
      >
        {/* Left track: mobile back button or balanced spacer */}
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

        {/* Center track: horizontally centered Bot avatar / name / single orthogonal status capsule */}
        <div className="flex min-w-0 max-w-full items-center justify-center">
          <button
            type="button"
            data-capsule
            data-header-centered="true"
            data-testid="luna-header-capsule"
            onClick={() => onToggleInspector?.()}
            aria-expanded={inspectorOpen}
            className="no-drag group press flex h-10 min-w-0 max-w-[min(100%,360px)] items-center gap-2 overflow-hidden rounded-full border-[0.5px] border-line-strong bg-main pr-3 pl-2 shadow-float hover:bg-surface"
          >
            {convKind === 'dm' ? (
              <BotAvatar
                emoji=""
                seed={primaryBotParticipant?.route ? buildBotRouteKey(primaryBotParticipant.route) : activeConvId}
                platformId={primaryPlatformId}
                isWorking={activeRuns.length > 0}
                followPointer
                size="xs"
                ringClassName="ring-main"
              />
            ) : (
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
                {primaryActiveRun ? (
                  <span
                    data-testid="luna-header-run-status"
                    className="inline-flex items-center gap-1 truncate font-medium text-accent-600"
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
                ) : convKind === 'group' ? (
                  <span className="truncate">{participantCount || 2} 位成员</span>
                ) : (
                  primaryAvailability && (
                    <BotAvailabilityBadge
                      resolution={primaryAvailability}
                      variant="compact"
                      testId="luna-header-single-status"
                      className="max-w-full truncate"
                    />
                  )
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
              className="hidden size-3.5 shrink-0 text-ink-muted transition-transform group-hover:translate-x-0.5 sm:inline-block"
            />
          </button>
        </div>

        {/* Right track: compact single action on 390px mobile, full toolbar on desktop */}
        <div className="flex shrink-0 items-center justify-end gap-1">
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
              setSearchOpen((v) => !v)
              if (searchOpen) setSearchQuery('')
            }}
          >
            <Search />
          </IconButton>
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

      {/* In-chat Search Bar */}
      {searchOpen && (
        <div className="flex shrink-0 items-center gap-2 border-b border-line bg-canvas px-4 py-2">
          <Search className="size-3.5 text-ink-muted" aria-hidden />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索消息…"
            className="h-8 flex-1 bg-transparent text-[13px] text-ink placeholder:text-ink-faint"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="text-[11.5px] text-ink-muted hover:text-ink"
            >
              清空
            </button>
          )}
        </div>
      )}

      {/* Explicit 503 EXECUTION_NODE_OFFLINE Alert Banner (exception kept visible) */}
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
                <span className="rounded bg-status-error px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-white">
                  503 EXECUTION_NODE_OFFLINE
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
                    enqueueOfflineMessage({
                      conversationId: activeAlert.conversationId,
                      text: activeAlert.pendingText,
                      mentions: [activeAlert.route],
                      reason: `503 EXECUTION_NODE_OFFLINE（节点 ${activeAlert.nodeName} 离线排队）`
                    })
                    updateDraft('')
                  }}
                >
                  加入离线队列
                </Button>
                <Button size="sm" variant="secondary" onClick={dismissOfflineNodeAlert}>
                  关闭
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Isolated Offline Outbox Queue Bar (exception kept visible) */}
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

      {/* Main Message Timeline — occupies maximum vertical area */}
      <div
        className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3 py-4 sm:px-5"
        data-testid="chat-message-timeline"
      >
        {syncing && visibleTimeline.length === 0 ? (
          <div
            data-testid="chat-loading-skeleton"
            aria-label="加载消息中"
            className="mx-auto max-w-[680px] space-y-3 py-6"
          >
            <div className="h-3.5 w-2/3 animate-pulse rounded-full bg-sunken" />
            <div className="h-3.5 w-full animate-pulse rounded-full bg-sunken" />
            <div className="h-3.5 w-4/5 animate-pulse rounded-full bg-sunken" />
          </div>
        ) : visibleTimeline.length === 0 ? (
          <div className="py-12 text-center text-[13px] text-ink-muted">
            {searchQuery ? '没有匹配的消息' : '暂无消息'}
            {conversationDelegations.length > 0 && (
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
          visibleTimeline.map(({ msg, parsed }) => {
            const isBotMessage = isLegacyOrAuthorBotMessage(msg)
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
            const msgRoute = msg.authorRoute
            const participant = isBotMessage
              ? activeConv?.participants.find(
                  (p) =>
                    p.kind === 'bot' &&
                    (p.participantId === msg.authorId ||
                      (msgRoute && p.route && buildBotRouteKey(p.route) === buildBotRouteKey(msgRoute)) ||
                      (metaBotId && p.route?.botId === metaBotId))
                )
              : activeConv?.participants.find((p) => p.participantId === msg.authorId)
            const dirBot = isBotMessage
              ? scoped.bots.find(
                  (b) =>
                    (msgRoute && buildBotRouteKey(b.route) === buildBotRouteKey(msgRoute)) ||
                    buildBotRouteKey(b.route) === msg.authorId ||
                    (metaBotId && b.route.botId === metaBotId)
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
              ? msg.authorDisplayName ??
                participant?.displayName ??
                dirBot?.displayName ??
                connectorMatch?.alias ??
                primaryBotParticipant?.displayName ??
                msg.authorId
              : participant?.displayName ?? msg.authorId
            const botAccountBadge = isBotMessage
              ? [
                  platformDisplayName(resolvedBotPlatform),
                  participant?.accountAlias ?? dirBot?.accountAlias ?? msgRoute?.accountId
                ]
                  .filter(Boolean)
                  .join(' · ')
              : null
            const botSeed = msgRoute
              ? buildBotRouteKey(msgRoute)
              : dirBot
                ? buildBotRouteKey(dirBot.route)
                : participant?.route
                  ? buildBotRouteKey(participant.route)
                  : metaBotId ?? msg.authorId
            const showInlineCollabAfterThis = msg.messageId === collabAnchorMessageId

            if (msg.status === 'deleted') {
              return (
                <div
                  key={msg.messageId}
                  data-testid={`msg-${msg.messageId}`}
                  className="flex justify-center"
                >
                  <span className="rounded-full bg-sunken px-3 py-1 text-[11.5px] text-ink-muted">
                    {authorLabel} 撤回了一条消息
                  </span>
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
                    deviceId={session.deviceId}
                    pendingDraftId={offlinePending?.idempotencyKey}
                    onDispatchAction={async (req) => {
                      await dispatchRichCardAction(resolvedEnvelope, req)
                    }}
                    onOpenNativeSession={(fb, env) => handleOpenNativeSession(fb, env)}
                    onRevokeOfflineDraft={(draftId) => removeOfflineOutboxItem(draftId)}
                  />
                  <ParallelDelegationInlineSlot
                    conversationId={activeConvId}
                    messageId={msg.messageId}
                  />
                  {showInlineCollabAfterThis && renderInlineCollabLine()}
                </div>
              )
            }

            // 2. Long Markdown Message
            if (parsed?.kind === 'long_markdown') {
              const primaryBot = conversationBots[0]
              const fallbackRoute: BotRouteTuple = primaryBot?.route ?? {
                hubId: profile.hubId ?? 'hub',
                providerId: 'grok',
                accountId: session.accountId,
                botId: msg.authorId
              }
              const identity: BotIdentityBadge = {
                botDisplayName: primaryBot?.displayName ?? authorLabel,
                accountAlias: primaryBot?.accountAlias ?? session.accountId,
                providerLabel: primaryBot?.platformId ?? 'Hub',
                hubLabel: profile.displayName,
                workspaceMode: scoped.policy?.workspaceMode
              }

              return (
                <div
                  key={msg.messageId}
                  data-testid={`long-msg-${msg.messageId}`}
                  className="mx-auto max-w-[820px]"
                >
                  <LongMessageInlineView
                    route={fallbackRoute}
                    conversationId={activeConvId}
                    messageId={msg.messageId}
                    markdown={parsed.markdown}
                    botIdentity={identity}
                    viewport={viewport}
                    externalAttachments={parsed.externalAttachments}
                    initialSearchQuery={searchQuery || undefined}
                    onCopy={(text) => handleCopy(msg.messageId, text)}
                    onQuote={(snippet) =>
                      setReplyTarget({ messageId: msg.messageId, preview: snippet.slice(0, 80) })
                    }
                    onOpenCanvas={({ title, markdown }) => setCanvasDoc({ title, markdown })}
                    onOpenNativeSession={(fb) => handleOpenNativeSession(fb)}
                  />
                  <ParallelDelegationInlineSlot
                    conversationId={activeConvId}
                    messageId={msg.messageId}
                  />
                  {showInlineCollabAfterThis && renderInlineCollabLine()}
                </div>
              )
            }

            // 3. Standard Message Bubble
            const quotedMsg = msg.replyToMessageId
              ? rawMessages.find((m) => m.messageId === msg.replyToMessageId)
              : undefined

            return (
              <div
                key={msg.messageId}
                data-testid={`msg-${msg.messageId}`}
                data-author-kind={isBotMessage ? 'bot' : 'human'}
                className={cn(
                  'group flex gap-2.5',
                  isOwn ? 'flex-col items-end gap-1' : 'items-start'
                )}
              >
                {!isOwn && isBotMessage && (
                  <div className="shrink-0 pt-0.5" data-testid="msg-bot-avatar">
                    <BotAvatar
                      emoji=""
                      seed={botSeed}
                      platformId={resolvedBotPlatform}
                      size="xs"
                      ringClassName="ring-main"
                    />
                  </div>
                )}
                <div className={cn('flex min-w-0 flex-1 flex-col gap-1', isOwn ? 'items-end' : 'items-start')}>
                  <div className="flex flex-wrap items-center gap-1.5 px-1 text-[11px] text-ink-muted">
                    <span className="font-medium text-ink-secondary" data-testid="msg-author-name">
                      {authorLabel}
                    </span>
                    {isBotMessage && botAccountBadge && (
                      <span
                        data-testid="msg-bot-identity-tag"
                        className="rounded-full bg-sunken px-1.5 py-0.2 text-[10px] text-ink-muted"
                      >
                        {botAccountBadge}
                      </span>
                    )}
                    {!isBotMessage && participant?.accountAlias && convKind === 'group' && (
                      <span>· {participant.accountAlias}</span>
                    )}
                    <span className="tabular-nums">{formatTime(msg.createdAtMs)}</span>
                    {msg.version > 1 && <span>· 已编辑</span>}
                  </div>

                  <div
                    data-testid={isOwn ? 'msg-bubble-user' : 'msg-bubble-bot'}
                    className={cn(
                      'max-w-[85%] rounded-2xl px-3.5 py-2.5 text-[13.5px] leading-relaxed shadow-soft sm:max-w-[74%]',
                      isOwn
                        ? 'rounded-tr-sm border border-line/60 bg-[#f2f3f5] text-ink dark:border-white/10 dark:bg-[#2a2d35]'
                        : 'rounded-tl-sm border border-line bg-surface text-ink'
                    )}
                  >
                    {quotedMsg && (
                      <div
                        className={cn(
                          'mb-2 rounded-lg px-2.5 py-1 text-[11.5px]',
                          isOwn
                            ? 'bg-black/[0.05] text-ink-secondary dark:bg-white/[0.08]'
                            : 'bg-sunken text-ink-secondary'
                        )}
                      >
                        引用：{quotedMsg.text.slice(0, 72)}
                      </div>
                    )}
                    {isBotMessage ? (
                      <MarkdownText text={msg.text} />
                    ) : (
                      <p className="whitespace-pre-wrap break-words">{msg.text}</p>
                    )}
                  </div>

                  <div className="flex items-center gap-1 px-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                    <button
                      type="button"
                      onClick={() =>
                        setReplyTarget({ messageId: msg.messageId, preview: msg.text.slice(0, 72) })
                      }
                      className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-hover hover:text-ink"
                    >
                      <CornerUpLeft className="size-3" aria-hidden />
                      回复
                    </button>
                    <button
                      type="button"
                      onClick={() => handleCopy(msg.messageId, msg.text)}
                      className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-hover hover:text-ink"
                    >
                      {copiedId === msg.messageId ? (
                        <Check className="size-3 text-ink" aria-hidden />
                      ) : (
                        <Copy className="size-3" aria-hidden />
                      )}
                      {copiedId === msg.messageId ? '已复制' : '复制'}
                    </button>
                    {isOwn && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingMsg({ messageId: msg.messageId, version: msg.version })
                            setDraftState(msg.text)
                          }}
                          className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-hover hover:text-ink"
                        >
                          <Edit3 className="size-3" aria-hidden />
                          编辑
                        </button>
                        <button
                          type="button"
                          onClick={() => void deleteMessage(activeConvId, msg.messageId)}
                          className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-status-error/10 hover:text-status-error-ink"
                        >
                          <Trash2 className="size-3" aria-hidden />
                          撤回
                        </button>
                      </>
                    )}
                  </div>

                  <ParallelDelegationInlineSlot
                    conversationId={activeConvId}
                    messageId={msg.messageId}
                  />
                  {showInlineCollabAfterThis && renderInlineCollabLine()}
                </div>
              </div>
            )
          })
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
                    <BotAvatar
                      emoji=""
                      seed={run.botRouteKey}
                      platformId={runPlatformId}
                      isWorking
                      size="xs"
                      ringClassName="ring-main"
                    />
                  </div>
                  <div className="flex flex-col items-start gap-1">
                    <span className="px-1 text-[11px] font-medium text-ink-secondary">
                      {run.botDisplayName}
                    </span>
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
        {visibleTimeline.length > 0 && (
          <ParallelDelegationInlineSlot
            conversationId={activeConvId}
            unboundOnly
            renderedMessageIds={renderedMessageIds}
          />
        )}
      </div>

      {/* Composer: auto-growing multiline textarea + expand toggle + IME-safe Enter */}
      <div className="shrink-0 border-t border-line bg-canvas/70 px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-4">
        <FriendDelegationBar
          sourceConversationId={activeConvId}
          currentBotRouteKey={
            convKind === 'dm' && primaryBotParticipant?.route
              ? buildBotRouteKey(primaryBotParticipant.route)
              : null
          }
          quotedSnippet={replyTarget?.preview ?? null}
        />

        <form onSubmit={(e) => void handleSubmit(e)} data-testid="chat-composer-form">
          {/* Group-only @ mention chips (hidden in 1:1 DM) */}
          {convKind !== 'dm' && conversationBots.length > 1 && (
            <div className="mb-1.5 flex items-center gap-1.5 overflow-x-auto pb-0.5">
              {conversationBots.map((bot) => {
                const route = bot.route!
                const key = buildBotRouteKey(route)
                const active = selectedMentions.some((r) => buildBotRouteKey(r) === key)
                return (
                  <button
                    key={key}
                    type="button"
                    data-testid={`mention-chip-${route.accountId}-${route.botId}`}
                    onClick={() => toggleMentionRoute(route)}
                    className={cn(
                      'press shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors',
                      active
                        ? 'border-ink bg-ink text-main'
                        : 'border-line bg-main text-ink-secondary hover:bg-hover hover:text-ink'
                    )}
                  >
                    @{bot.displayName}
                    {bot.accountAlias ? ` · ${bot.accountAlias}` : ''}
                  </button>
                )
              })}
            </div>
          )}

          {(replyTarget || editingMsg) && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-line bg-main px-3 py-1.5 text-[11.5px] text-ink-secondary">
              <span className="truncate">
                {editingMsg ? `编辑消息` : `引用：${replyTarget?.preview}`}
              </span>
              <button
                type="button"
                onClick={() => {
                  const wasEditing = Boolean(editingMsg)
                  setReplyTarget(null)
                  setEditingMsg(null)
                  if (wasEditing) {
                    setDraftState(draftKey ? conversationDrafts.get(draftKey) ?? '' : '')
                  }
                }}
                aria-label="取消引用或编辑"
                className="text-ink-muted hover:text-ink"
              >
                <X className="size-3.5" aria-hidden />
              </button>
            </div>
          )}

          <div
            data-testid="chat-composer-box"
            data-expanded={composerExpanded ? 'true' : 'false'}
            className="flex items-end gap-2 rounded-2xl border border-line-strong bg-main p-2 shadow-soft focus-within:border-accent-500"
          >
            <textarea
              ref={textareaRef}
              rows={1}
              value={draft}
              onChange={(e) => updateDraft(e.target.value, !editingMsg)}
              onCompositionStart={() => {
                composingRef.current = true
              }}
              onCompositionEnd={() => {
                composingRef.current = false
              }}
              onKeyDown={(e) => {
                const isImeComposing =
                  composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229
                if (e.key === 'Enter' && !e.shiftKey && !isImeComposing) {
                  e.preventDefault()
                  void submitCurrentDraft()
                }
              }}
              placeholder={
                profile.connectionState === 'offline'
                  ? '当前离线，消息将进入待发队列…'
                  : `给 ${convTitle} 发消息…`
              }
              aria-label="消息输入框"
              data-testid="chat-composer-input"
              style={{
                minHeight: composerExpanded ? 160 : DEFAULT_MIN_TEXTAREA_PX,
                maxHeight: composerExpanded ? EXPANDED_MAX_TEXTAREA_PX : COMPACT_MAX_TEXTAREA_PX
              }}
              className="min-w-0 flex-1 resize-none bg-transparent px-1.5 py-2 text-[13.5px] leading-5 text-ink placeholder:text-ink-faint outline-none"
            />
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={handleToggleComposerExpand}
                data-testid="composer-expand-toggle"
                aria-label={composerExpanded ? '收起大编辑区' : '展开大编辑区'}
                aria-pressed={composerExpanded}
                title={composerExpanded ? '收起大编辑区' : '展开大编辑区'}
                className="press-icon grid size-9 place-items-center rounded-xl text-ink-muted hover:bg-hover hover:text-ink"
              >
                {composerExpanded ? (
                  <Minimize2 className="size-4" aria-hidden />
                ) : (
                  <Maximize2 className="size-4" aria-hidden />
                )}
              </button>
              <Button
                type="submit"
                size="sm"
                disabled={sending || !draft.trim()}
                data-testid="chat-send-btn"
                className="min-h-[38px] shrink-0 rounded-xl px-3.5"
              >
                <Send className="size-3.5" aria-hidden />
                {editingMsg ? '保存' : profile.connectionState === 'offline' ? '存待发' : '发送'}
              </Button>
            </div>
          </div>
        </form>
      </div>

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
            <article className="mx-auto max-w-[780px] whitespace-pre-wrap text-[14.5px] leading-7 text-ink">
              {canvasDoc.markdown}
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
