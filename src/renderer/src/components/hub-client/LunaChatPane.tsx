import { useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Copy,
  CornerUpLeft,
  Edit3,
  Eye,
  FileText,
  Globe,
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
import type { BotRouteTuple } from '@shared/hub/types'
import {
  buildBotRouteKey,
  isSafeActionUrl,
  type BotIdentityBadge,
  type NativeWebFallback,
  type RichMessageEnvelope
} from '@shared/richMessage'
import { ContextInspectorDrawer } from '@/components/hub/ContextInspectorDrawer'
import { DelegationTraceCard } from '@/components/hub/DelegationTraceCard'
import type { BotContextInspection } from '@/components/hub/types'
import { LongMessageInlineView } from '@/components/rich/LongMessageInlineView'
import { RichMessageCard } from '@/components/rich/RichMessageCard'
import { ArkDrawerToggleSvg } from '@/components/ui/ArkGlyphs'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { isElectron } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { toDelegationTraceView } from '@/lib/botFriendNetwork'
import { platformDisplayName } from '@/lib/conversationExport'
import {
  parseHubMessageContent,
  type HubRichActionReceipt
} from '@/lib/hubMessageParser'
import { getOfficialHttpsUrl, isKnownPlatformId, resolveExecutionBadge } from '@/lib/platformCapabilities'
import { shortcutLabel } from '@/lib/shortcuts'
import { useHubConnectionStore } from '@/store/hubConnectionStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { FriendDelegationBar } from './FriendDelegationBar'

export interface LunaChatPaneProps {
  readonly viewport?: 'desktop' | 'mobile'
  readonly inspectorOpen?: boolean
  readonly onToggleInspector?: () => void
  readonly onBackMobile?: () => void
}

function formatTime(ms: number): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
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

  const sendMessage = useHubConnectionStore((s) => s.sendMessage)
  const editMessage = useHubConnectionStore((s) => s.editMessage)
  const deleteMessage = useHubConnectionStore((s) => s.deleteMessage)
  const dispatchRichCardAction = useHubConnectionStore((s) => s.dispatchRichCardAction)
  const enqueueOfflineMessage = useHubConnectionStore((s) => s.enqueueOfflineMessage)
  const editOfflineOutboxItem = useHubConnectionStore((s) => s.editOfflineOutboxItem)
  const removeOfflineOutboxItem = useHubConnectionStore((s) => s.removeOfflineOutboxItem)
  const reconnectActive = useHubConnectionStore((s) => s.reconnectActive)
  const selectConversation = useHubConnectionStore((s) => s.selectConversation)
  const createDelegation = useHubConnectionStore((s) => s.createDelegation)
  const dismissOfflineNodeAlert = useHubConnectionStore((s) => s.dismissOfflineNodeAlert)

  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [selectedMentions, setSelectedMentions] = useState<BotRouteTuple[]>([])
  const [followUpTargetKey, setFollowUpTargetKey] = useState<string | null>(null)
  const [replyTarget, setReplyTarget] = useState<{ messageId: string; preview: string } | null>(null)
  const [editingMsg, setEditingMsg] = useState<{ messageId: string; version: number } | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [canvasDoc, setCanvasDoc] = useState<{ title: string; markdown: string } | null>(null)
  const [editingOutboxKey, setEditingOutboxKey] = useState<string | null>(null)
  const [editingOutboxText, setEditingOutboxText] = useState('')
  const contextInspectorOpen = useUnifiedSurfaceStore((s) => s.contextInspectorOpen)
  const setContextInspectorOpen = useUnifiedSurfaceStore((s) => s.setContextInspectorOpen)
  const toggleContextInspector = useUnifiedSurfaceStore((s) => s.toggleContextInspector)

  const activeConvId = scoped?.activeConversationId ?? null

  // Reset per-conversation draft / reply / mention state when switching server, account, or conversation
  useEffect(() => {
    setDraft('')
    setReplyTarget(null)
    setEditingMsg(null)
    setSelectedMentions([])
    setCanvasDoc(null)
  }, [profile?.hubId, session?.accountId, activeConvId])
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

  if (!profile || !session || !scoped || !activeConvId) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-main p-8 text-center">
        <FileText className="size-8 text-ink-faint" aria-hidden />
        <p className="mt-2.5 text-[14px] font-semibold text-ink">选择一个会话开始交流</p>
        <p className="mt-1 max-w-[340px] text-[12.5px] text-ink-muted">
          所有私聊、群聊与跨 Bot 委派均直连当前已配对服务器，并在切换服务器时保持严格隔离。
        </p>
      </div>
    )
  }

  const convTitle = activeConv?.title ?? activePreview?.title ?? activeConvId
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
  const execBadge =
    convKind === 'dm'
      ? resolveExecutionBadge({
          platformId: primaryPlatformId,
          isElectron,
          hubLocality: primaryDirBot?.locality,
          hubOnlineStatus: primaryDirBot?.onlineStatus,
          nodes: scoped.nodes
        })
      : null
  const officialWebUrl = convKind === 'dm' ? getOfficialHttpsUrl(primaryPlatformId) : null

  const conversationDelegations = useMemo(() => {
    const initiator = {
      id: session.ownerId,
      name: session.user?.displayName ?? session.accountId
    }
    return scoped.delegations
      .filter((d) => d.sourceConversationId === activeConvId)
      .map((d) => ({
        raw: d,
        trace: toDelegationTraceView(d, initiator)
      }))
  }, [scoped.delegations, activeConvId, session.ownerId, session.user?.displayName, session.accountId])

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

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const clean = draft.trim()
    if (!clean || sending) return
    setSending(true)
    try {
      if (editingMsg) {
        const ok = await editMessage(activeConvId, editingMsg.messageId, clean, editingMsg.version)
        if (ok) {
          setDraft('')
          setEditingMsg(null)
        }
      } else {
        const res = await sendMessage({
          conversationId: activeConvId,
          text: clean,
          replyToMessageId: replyTarget?.messageId,
          mentions: selectedMentions.length > 0 ? selectedMentions : undefined
        })
        if (res.ok) {
          setDraft('')
          setReplyTarget(null)
          setSelectedMentions([])
        }
      }
    } finally {
      setSending(false)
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

  const activeAlert =
    scoped.offlineNodeAlert?.conversationId === activeConvId ? scoped.offlineNodeAlert : null

  return (
    <section
      aria-label={`对话区：${convTitle}`}
      className="relative flex h-full min-h-0 flex-col bg-main"
      data-testid="luna-chat-pane"
    >
      {/* Unified Codex-style Chat Header with clickable top Bot/Group capsule + right-panel toggle */}
      <header className="flex h-[54px] shrink-0 items-center justify-between gap-2 border-b border-line bg-main px-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-2">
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

          {/* Top Codex-style Bot/Conversation Capsule: click opens/closes collapsible right InfoPanel / Group Inspector */}
          <button
            type="button"
            data-capsule
            data-testid="luna-header-capsule"
            onClick={() => onToggleInspector?.()}
            aria-expanded={inspectorOpen}
            className="no-drag group press flex h-10 min-w-0 max-w-full items-center gap-2 overflow-hidden rounded-full border-[0.5px] border-line-strong bg-main pr-3 pl-2 shadow-float hover:bg-surface"
          >
            {convKind === 'dm' ? (
              <BotAvatar
                emoji=""
                seed={primaryBotParticipant?.route ? buildBotRouteKey(primaryBotParticipant.route) : activeConvId}
                platformId={primaryPlatformId}
                status={execBadge?.kind === 'node_offline' ? 'offline' : 'online'}
                followPointer
                size="xs"
                ringClassName="ring-main"
              />
            ) : (
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-accent-600 text-white" aria-hidden>
                <Users className="size-3.5" />
              </span>
            )}
            <span className="flex min-w-0 flex-col items-start">
              <span className="flex max-w-full min-w-0 items-center gap-1.5">
                <h2
                  className="truncate text-[14px] leading-[18px] font-medium text-ink"
                  data-testid="active-conversation-title"
                >
                  {convTitle}
                </h2>
                {execBadge ? (
                  <span className={cn('hidden shrink-0 rounded-full px-1.5 py-0.2 text-[10px] font-medium sm:inline-flex', execBadge.toneClass)}>
                    {execBadge.label}
                  </span>
                ) : (
                  <span className="shrink-0 rounded-full bg-sunken px-1.5 py-0.2 text-[10px] font-medium text-ink-secondary">
                    {convKind === 'group' ? `群聊 · ${participantCount || 2}人` : '委派'}
                  </span>
                )}
              </span>
              <span className="-mt-0.5 flex max-w-full items-center gap-1.5 truncate text-[10.5px] leading-[13px] text-ink-muted">
                <span className="font-mono">{profile.hubId}</span>
                <span>·</span>
                <span
                  className={cn(
                    'font-medium',
                    wsStatus === 'connected' ? 'text-status-online-ink' : 'text-status-attention-ink'
                  )}
                >
                  {wsStatus === 'connected'
                    ? 'WS 实时同步'
                    : wsStatus === 'reconnecting'
                      ? 'WS 重连中…'
                      : '同步已暂停'}
                </span>
              </span>
            </span>
            <ChevronRight
              aria-hidden
              className="size-3.5 shrink-0 text-ink-muted transition-transform group-hover:translate-x-0.5"
            />
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <IconButton
            label="上下文透视"
            active={contextInspectorOpen}
            onClick={toggleContextInspector}
          >
            <Eye />
          </IconButton>
          {officialWebUrl && (
            <IconButton
              label="打开官方原生网页"
              onClick={() => window.open(officialWebUrl, '_blank', 'noopener,noreferrer')}
            >
              <Globe />
            </IconButton>
          )}
          <IconButton
            label="会话内搜索"
            active={searchOpen}
            onClick={() => {
              setSearchOpen((v) => !v)
              if (searchOpen) setSearchQuery('')
            }}
          >
            <Search />
          </IconButton>
          <IconButton
            label="拉取最新消息"
            onClick={() => void selectConversation(activeConvId)}
          >
            <RefreshCw />
          </IconButton>
          {viewport === 'desktop' && onToggleInspector && (
            <IconButton
              label={inspectorOpen ? '隐藏右侧详情' : '显示右侧详情'}
              shortcut={shortcutLabel('I')}
              active={inspectorOpen}
              onClick={onToggleInspector}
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
            placeholder="在当前会话消息中搜索关键词…"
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

      {/* Explicit 503 EXECUTION_NODE_OFFLINE Alert Banner */}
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
                  本地执行节点「{activeAlert.nodeName}」当前离线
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
                    setDraft('')
                  }}
                >
                  加入离线待发队列
                </Button>
                <Button size="sm" variant="secondary" onClick={dismissOfflineNodeAlert}>
                  关闭提示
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
              离线待发队列（{conversationOutbox.length} 条 · 隔离于 {profile.hubId}/{session.accountId}）
            </span>
            <Button
              size="sm"
              data-testid="flush-outbox-reconnect-btn"
              onClick={() => void reconnectActive()}
            >
              重新连接并补发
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

      {/* Conversation-scoped Cross-Bot Delegation Trace Cards (real receipts + expandable verbatim reply) */}
      {conversationDelegations.length > 0 && (
        <div className="mx-3 mt-3 space-y-2 sm:mx-4" data-testid="chat-delegation-traces">
          {conversationDelegations.map(({ raw, trace }) => (
            <DelegationTraceCard
              key={trace.requestId}
              trace={trace}
              defaultExpandedTargetIds={raw.replyText ? [raw.targetRoute.botId] : undefined}
              onFollowUp={() => setFollowUpTargetKey(raw.targetRouteKey)}
              onRetry={() => {
                void createDelegation({
                  sourceConversationId: raw.sourceConversationId,
                  targetRoute: raw.targetRoute,
                  instruction: raw.instruction
                })
              }}
              onOpenTraceConversation={(traceConvId) => {
                if (scoped.conversationsById[traceConvId]) {
                  void selectConversation(traceConvId)
                }
              }}
            />
          ))}
        </div>
      )}

      {/* Main Message Timeline */}
      <div
        className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3 py-4 sm:px-5"
        data-testid="chat-message-timeline"
      >
        {visibleTimeline.length === 0 ? (
          <div className="py-12 text-center text-[13px] text-ink-muted">
            {searchQuery ? '没有匹配当前关键词的消息。' : '当前会话暂无消息，请在下方输入内容发送。'}
          </div>
        ) : (
          visibleTimeline.map(({ msg, parsed }) => {
            const isOwn = msg.authorId === session.ownerId && msg.authorKind === 'human'
            const participant = activeConv?.participants.find((p) => p.participantId === msg.authorId)
            const authorLabel = participant?.displayName ?? msg.authorId

            if (msg.status === 'deleted') {
              return (
                <div
                  key={msg.messageId}
                  data-testid={`msg-${msg.messageId}`}
                  className="flex justify-center"
                >
                  <span className="rounded-full bg-sunken px-3 py-1 text-[11.5px] text-ink-muted">
                    {authorLabel} 撤回了一条消息（服务端已物理擦除）
                  </span>
                </div>
              )
            }

            // 1. Rich Interactive Card (persisted state merged from real Hub receipts / offline drafts)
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
                </div>
              )
            }

            // 2. Long Markdown Message (default inline expanded via real LongMessageInlineView + Canvas + External Media Blocking!)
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
                </div>
              )
            }

            // 3. Standard Luna Message Bubble
            const quotedMsg = msg.replyToMessageId
              ? rawMessages.find((m) => m.messageId === msg.replyToMessageId)
              : undefined

            return (
              <div
                key={msg.messageId}
                data-testid={`msg-${msg.messageId}`}
                className={cn(
                  'group flex flex-col gap-1',
                  isOwn ? 'items-end' : 'items-start'
                )}
              >
                <div className="flex items-center gap-1.5 px-1 text-[11px] text-ink-muted">
                  <span className="font-semibold text-ink-secondary">{authorLabel}</span>
                  {participant?.accountAlias && (
                    <span className="rounded bg-sunken px-1.5 py-0.2 text-[10px]">
                      {participant.accountAlias}
                    </span>
                  )}
                  <span className="tabular-nums">{formatTime(msg.createdAtMs)}</span>
                  {msg.version > 1 && <span>· 已编辑 v{msg.version}</span>}
                </div>

                <div
                  className={cn(
                    'max-w-[85%] rounded-2xl px-3.5 py-2.5 text-[13.5px] leading-relaxed shadow-soft sm:max-w-[74%]',
                    isOwn
                      ? 'rounded-tr-sm bg-bubble-user text-main'
                      : 'rounded-tl-sm border border-line bg-surface text-ink'
                  )}
                >
                  {quotedMsg && (
                    <div
                      className={cn(
                        'mb-2 rounded-lg border-l-2 px-2.5 py-1 text-[11.5px]',
                        isOwn
                          ? 'border-white/50 bg-white/10 text-white/85'
                          : 'border-accent-500 bg-sunken text-ink-secondary'
                      )}
                    >
                      引用：{quotedMsg.text.slice(0, 72)}
                    </div>
                  )}
                  <p className="whitespace-pre-wrap break-words">{msg.text}</p>
                </div>

                <div className="flex items-center gap-1 px-1 opacity-80 transition-opacity group-hover:opacity-100">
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
                      <Check className="size-3 text-status-online-ink" aria-hidden />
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
                          setDraft(msg.text)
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
              </div>
            )
          })
        )}
      </div>

      {/* Composer & Discoverable Bot Friend Network */}
      <div className="shrink-0 border-t border-line bg-canvas/70 px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-4">
        {/* Real Discoverable Bot Friend Network & Controlled Cross-Bot Delegation (DM & Group) */}
        <FriendDelegationBar
          sourceConversationId={activeConvId}
          currentBotRouteKey={
            convKind === 'dm' && primaryBotParticipant?.route
              ? buildBotRouteKey(primaryBotParticipant.route)
              : null
          }
          quotedSnippet={replyTarget?.preview ?? null}
          preselectedTargetKey={followUpTargetKey}
          onClearPreselected={() => setFollowUpTargetKey(null)}
        />

        <form
          onSubmit={(e) => void handleSubmit(e)}
          data-testid="chat-composer-form"
        >

        {/* 4-Tuple @ Mention Selector for Group / Multi-Bot Conversations */}
        {conversationBots.length > 0 && (
          <div className="mb-2 flex items-center gap-1.5 overflow-x-auto pb-0.5">
            <span className="shrink-0 text-[11px] font-medium text-ink-muted">@四元组定向：</span>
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
                      ? 'border-accent-500 bg-accent-500 text-white'
                      : 'border-line bg-main text-ink-secondary hover:bg-hover hover:text-ink'
                  )}
                >
                  @{bot.displayName} · {bot.accountAlias ?? route.accountId}
                </button>
              )
            })}
          </div>
        )}

        {(replyTarget || editingMsg) && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-line bg-main px-3 py-1.5 text-[11.5px] text-ink-secondary">
            <span className="truncate">
              {editingMsg
                ? `正在编辑消息（当前版本 v${editingMsg.version}）`
                : `回复引用：${replyTarget?.preview}`}
            </span>
            <button
              type="button"
              onClick={() => {
                setReplyTarget(null)
                setEditingMsg(null)
                setDraft('')
              }}
              aria-label="取消回复或编辑"
              className="text-ink-muted hover:text-ink"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </div>
        )}

        <div className="flex items-end gap-2 rounded-2xl border border-line-strong bg-main p-2 shadow-soft focus-within:border-accent-500">
          <textarea
            rows={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleSubmit(e)
              }
            }}
            placeholder={
              profile.connectionState === 'offline'
                ? '当前离线：消息将存入本机隔离待发队列…'
                : viewport === 'mobile'
                  ? '输入消息并发送…'
                  : `发送消息至「${convTitle}」…（Enter 发送，Shift+Enter 换行）`
            }
            data-testid="chat-composer-input"
            className="max-h-[140px] min-h-[38px] flex-1 resize-none bg-transparent px-1.5 py-2 text-[13.5px] leading-5 text-ink placeholder:text-ink-faint"
          />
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
      </form>
      </div>

      {/* Optional Split/Modal Canvas Reader for Long Messages */}
      {canvasDoc && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="长文 Canvas 阅读模式"
          data-testid="long-message-canvas-dialog"
          className="absolute inset-0 z-30 flex flex-col bg-main"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-canvas px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <FileText className="size-4 shrink-0 text-accent-600" aria-hidden />
              <span className="truncate text-[13.5px] font-semibold text-ink">
                Canvas 长文阅读 · {canvasDoc.title}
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
