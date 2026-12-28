import { MessageSelectionToolbar } from './unified/MessageSelectionToolbar'
import { revealQuote } from '@/lib/selectionAnchor'
import type { MessageTextQuoteSelector } from '@shared/hub/quoteSelection'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronUp, X } from 'lucide-react'
import type { DsBotSecretRequestView } from '@shared/ipc'
import { DsBotSecretRequestCard } from '@/components/dsbot/DsBotSecretCard'
import { planDsBotSecretPlacements } from '@/components/dsbot/dsBotSecretPlacement'
import { BotAvatar } from '@/components/ui/Avatar'
import { resolveBotIdentity, resolveAccountAlias, type ResolvedBotIdentity } from '@/lib/botIdentity'
import { revealTranscriptRow } from '@/lib/transcriptFocus'
import { cn } from '@/lib/cn'
import { formatDayLabel } from '@/lib/format'
import { readingWidthClass } from '@/lib/longMessageReading'
import {
  getConversationReadingPosition,
  saveConversationReadingPosition
} from '@/lib/webBuildUpdate'
import { useAccountIdentityStore } from '@/store/accountIdentityStore'
import { useBotStore } from '@/store/botStore'
import { useDsBotSecretsStore } from '@/store/dsBotSecretsStore'
import { useReadingPrefsStore } from '@/store/readingPrefsStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { MessageBubble } from './MessageBubble'
import { TypingIndicator } from './TypingIndicator'
import { ScrollToBottomBar } from './unified'
import { plural, useT } from '@/lib/i18n'

interface MessageListProps {
  bot: Bot
  messages: ChatMessage[]
  accounts: BotAccount[]
  typing: boolean
  onRetry: (messageId: string) => void
}

const WINDOW_SIZE = 80
/** Messages closer than this (same sender & account) render as one run. */
const RUN_GAP_MS = 5 * 60 * 1000
/** Auto-scroll only if the reader is already near the bottom. */
const STICKY_THRESHOLD_PX = 120

const FOCUS_MESSAGE_EVENT = 'bothub:focus-message'
interface MessageFocus {
  selection?: MessageTextQuoteSelector
  botId: string
  messageId: string
}
let pendingMessageFocus: MessageFocus | undefined

export function focusChatMessage(botId: string, messageId: string, selection?: MessageTextQuoteSelector): void {
  // Selecting a different bot or closing its web session can mount the list after this event.
  pendingMessageFocus = { botId, messageId, selection }
  window.dispatchEvent(new Event(FOCUS_MESSAGE_EVENT))
}

interface RunMeta {
  role: ChatMessage['role']
  accountId: string
  createdAt: number
  dayStart: number
}

function sameRun(a: RunMeta | undefined, b: RunMeta | undefined): boolean {
  return (
    !!a &&
    !!b &&
    a.role === b.role &&
    a.accountId === b.accountId &&
    Math.abs(b.createdAt - a.createdAt) < RUN_GAP_MS &&
    a.dayStart === b.dayStart
  )
}

interface TranscriptRowProps {
  bot: Bot
  message: ChatMessage
  meta: RunMeta
  prev?: RunMeta
  next?: RunMeta
  dayLabel?: string
  isStreaming?: boolean
  accountLabel?: string
  senderIdentity?: ResolvedBotIdentity
  secretCards?: readonly DsBotSecretRequestView[]
  secretByToolCallId?: ReadonlyMap<string, DsBotSecretRequestView>
  onRetry: (messageId: string) => void
}

const TranscriptRow = memo(function TranscriptRow({
  bot,
  message,
  meta,
  prev,
  next,
  dayLabel,
  isStreaming,
  accountLabel,
  senderIdentity,
  secretCards,
  secretByToolCallId,
  onRetry
}: TranscriptRowProps) {
  const isFirstInRun = !sameRun(prev, meta)
  const isLastInRun = !sameRun(meta, next)
  const isBot = message.role === 'bot'

  return (
    <>
      {dayLabel !== undefined && (
        <li className="my-5 flex items-center justify-center gap-3 text-caption text-ink-muted first:mt-0" role="separator">
          {dayLabel}
        </li>
      )}
      <li
        data-message-id={message.id}
        tabIndex={-1}
        className={cn('group/msg rounded-lg focus-visible:outline-2 focus-visible:outline-accent-600', isFirstInRun && dayLabel === undefined ? 'mt-3' : 'mt-1')}
      >
        <div className="flex items-start gap-2.5">
          {isBot && (
            <span className="mt-0.5 w-7 shrink-0">
              {isFirstInRun && (
                <BotAvatar
                  emoji={bot.emoji}
                  seed={bot.id}
                  avatar={bot.avatar}
                  avatarShape={bot.avatarShape}
                  avatarColor={bot.avatarColor}
                  platformId={bot.platformId}
                  size="sm"
                />
              )}
            </span>
          )}
          <div className="min-w-0 flex-1">
            <MessageBubble
              bot={bot}
              message={message}
              isFirstInRun={isFirstInRun}
              isLastInRun={isLastInRun}
              isStreaming={isStreaming}
              accountLabel={accountLabel}
              senderIdentity={senderIdentity}
              secretByToolCallId={secretByToolCallId}
              onRetry={onRetry}
            />
            {secretCards && secretCards.length > 0 && (
              <div className="mt-2 flex max-w-[560px] flex-col gap-2">
                {secretCards.map((req) => (
                  <DsBotSecretRequestCard key={req.id} request={req} />
                ))}
              </div>
            )}
          </div>
        </div>
      </li>
    </>
  )
})

export const MessageList = memo(function MessageList(props: MessageListProps) {
  const { bot } = props
  const sessionKey = JSON.stringify([bot.id, bot.activeAccountId, bot.selectedAgentId, bot.activeSessionId, bot.hermesSessionKey])
  return <Transcript key={sessionKey} {...props} />
})

function Transcript({ bot, messages, accounts, typing, onRetry }: MessageListProps) {
  const t = useT()
  const scrollRef = useRef<HTMLDivElement>(null)
  const transcriptRef = useRef<HTMLOListElement>(null)
  const scrollFrame = useRef<number | null>(null)
  const stickToBottom = useRef(true)
  const prependAnchor = useRef<{ message: HTMLElement; top: number } | null>(null)
  const allBots = useBotStore((s) => s.bots)
  const allAccounts = useBotStore((s) => s.accounts)
  const identityEntries = useAccountIdentityStore((s) => s.entries)
  const globalReadingWidth = useReadingPrefsStore((s) => s.global.readingWidth)
  const convReadingWidth = useReadingPrefsStore((s) => s.conversationPrefs[bot.id]?.readingWidth)
  const effectiveReadingWidth = convReadingWidth ?? globalReadingWidth
  const accountNames = useMemo(
    () => new Map(accounts.map((a) => [a.id, resolveAccountAlias(a, identityEntries[a.id], a.id)])),
    [accounts, identityEntries]
  )
  const showAccount = bot.accountIds.length > 1
  const lastMessage = messages[messages.length - 1]

  const [away, setAway] = useState(false)
  const [unseen, setUnseen] = useState(0)
  const [visibleCount, setVisibleCount] = useState(WINDOW_SIZE)
  const quoteFocus = useRef<MessageTextQuoteSelector | undefined>(undefined)
  const [quoteError, setQuoteError] = useState(false)
  useEffect(() => {
    if (!quoteError) return
    const timer = setTimeout(() => setQuoteError(false), 4000)
    return () => clearTimeout(timer)
  }, [quoteError])
  const [focusMessageId, setFocusMessageId] = useState<string>()
  const focusIndex = useMemo(
    () => focusMessageId ? messages.findIndex((message) => message.id === focusMessageId) : -1,
    [focusMessageId, messages]
  )
  const focusCount = focusIndex < 0 ? 0 : messages.length - focusIndex
  const hiddenCount = Math.max(0, messages.length - Math.max(visibleCount, focusCount))
  const visibleMessages = useMemo(() => messages.slice(hiddenCount), [messages, hiddenCount])
  const secretsView = useDsBotSecretsStore((s) =>
    bot.platformId === 'ds-bot' && bot.activeAccountId ? s.byAccount[bot.activeAccountId] : undefined
  )
  useEffect(() => {
    if (bot.platformId !== 'ds-bot' || !bot.activeAccountId) return
    void useDsBotSecretsStore.getState().refresh(bot.activeAccountId).catch(() => undefined)
  }, [bot.platformId, bot.activeAccountId])
  const secretPlacements = useMemo(
    () => planDsBotSecretPlacements(bot, visibleMessages, secretsView?.requests),
    [bot, visibleMessages, secretsView?.requests]
  )
  const readingPosKey = `local:${bot.id}:${bot.activeAccountId}:${bot.activeSessionId ?? ''}`
  const restoredPosRef = useRef(false)
  const runMetaById = useRef(new Map<string, RunMeta>())
  const dayStartCache = useRef(new Map<number, number>())
  const previous = useRef({ lastMessage, count: messages.length })

  const updateScrollState = useCallback((view: HTMLDivElement) => {
    const atBottom = view.scrollHeight - view.scrollTop - view.clientHeight < STICKY_THRESHOLD_PX
    stickToBottom.current = atBottom
    setAway(!atBottom)
    if (atBottom) setUnseen(0)
    saveConversationReadingPosition(readingPosKey, {
      scrollTop: view.scrollTop,
      atBottom
    })
  }, [readingPosKey])

  // Restore saved reading position on conversation entry (defaults to bottom on first visit)
  useLayoutEffect(() => {
    if (restoredPosRef.current) return
    restoredPosRef.current = true
    const el = scrollRef.current
    if (!el) return
    const saved = getConversationReadingPosition(readingPosKey)
    if (saved && !saved.atBottom) {
      stickToBottom.current = false
      el.scrollTop = saved.scrollTop
      setAway(true)
    } else {
      stickToBottom.current = true
      setAway(false)
    }
  }, [readingPosKey])

  const followBottom = useCallback(() => {
    if (!stickToBottom.current || scrollFrame.current !== null) return
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null
      const el = scrollRef.current
      if (el && stickToBottom.current) el.scrollTo({ top: el.scrollHeight, behavior: 'instant' })
    })
  }, [])

  useLayoutEffect(() => {
    const transcript = transcriptRef.current
    const view = scrollRef.current
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(followBottom)
    if (transcript) observer?.observe(transcript)
    if (view) observer?.observe(view)
    return () => {
      observer?.disconnect()
      if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current)
      scrollFrame.current = null
    }
  }, [followBottom])

  useLayoutEffect(() => {
    const old = previous.current
    previous.current = { lastMessage, count: messages.length }
    const added = messages.length - old.count
    if (lastMessage?.role === 'user' && added > 0 && lastMessage.id !== old.lastMessage?.id) {
      stickToBottom.current = true
      setAway(false)
      setUnseen(0)
    } else if (added > 0 && !stickToBottom.current && lastMessage?.role === 'bot') {
      setUnseen((count) => count + added)
    }
    followBottom()
  }, [messages.length, lastMessage, typing, followBottom])

  useLayoutEffect(() => {
    const anchor = prependAnchor.current
    const view = scrollRef.current
    if (!anchor || !view) return
    prependAnchor.current = null
    if (view.contains(anchor.message)) {
      const newTop = anchor.message.getBoundingClientRect().top - view.getBoundingClientRect().top
      view.scrollTop += newTop - anchor.top
    }
    updateScrollState(view)
  }, [hiddenCount, visibleCount, updateScrollState])

  useLayoutEffect(() => {
    const receiveFocus = () => {
      if (pendingMessageFocus?.botId === bot.id) {
        quoteFocus.current = pendingMessageFocus.selection
        setQuoteError(false)
        setFocusMessageId(pendingMessageFocus.messageId)
        pendingMessageFocus = undefined
      }
    }
    receiveFocus()
    window.addEventListener(FOCUS_MESSAGE_EVENT, receiveFocus)
    return () => window.removeEventListener(FOCUS_MESSAGE_EVENT, receiveFocus)
  }, [bot.id])

  useLayoutEffect(() => {
    if (!focusMessageId) return
    const view = scrollRef.current
    const row = transcriptRef.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(focusMessageId)}"]`)
    if (row && view) {
      stickToBottom.current = false
      setVisibleCount((count) => Math.max(count, focusCount))
      if (quoteFocus.current) {
        revealQuote(row, view, quoteFocus.current, () => {
          revealTranscriptRow(row)
          setQuoteError(true)
        })
      } else revealTranscriptRow(row)
    }
    setFocusMessageId(undefined)
  }, [focusMessageId, focusCount])

  const metaFor = (m: ChatMessage | undefined): RunMeta | undefined => {
    if (!m) return undefined
    const metas = runMetaById.current
    const days = dayStartCache.current
    if (metas.size > messages.length * 2 + 200) metas.clear()
    if (days.size > 512) days.clear()
    const cached = metas.get(m.id)
    if (cached && cached.role === m.role && cached.accountId === m.accountId && cached.createdAt === m.createdAt) {
      return cached
    }
    let dayStart = days.get(m.createdAt)
    if (dayStart === undefined) {
      const d = new Date(m.createdAt)
      d.setHours(0, 0, 0, 0)
      dayStart = d.getTime()
      days.set(m.createdAt, dayStart)
    }
    const nextMeta: RunMeta = { role: m.role, accountId: m.accountId, createdAt: m.createdAt, dayStart }
    metas.set(m.id, nextMeta)
    return nextMeta
  }

  const loadEarlier = () => {
    const view = scrollRef.current
    const firstMessage = transcriptRef.current?.querySelector<HTMLElement>('[data-message-id]')
    if (view && firstMessage) {
      prependAnchor.current = {
        message: firstMessage,
        top: firstMessage.getBoundingClientRect().top - view.getBoundingClientRect().top
      }
    }
    setVisibleCount((count) => count + WINDOW_SIZE)
  }

  const jumpToLatest = () => {
    if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current)
    scrollFrame.current = null
    stickToBottom.current = true
    setAway(false)
    const el = scrollRef.current
    if (el) {
      if (typeof el.scrollTo === 'function') {
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
      } else {
        el.scrollTop = el.scrollHeight
      }
      saveConversationReadingPosition(readingPosKey, {
        scrollTop: el.scrollHeight,
        atBottom: true
      })
    }
    setUnseen(0)
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <MessageSelectionToolbar key={bot.id} scope={scrollRef} onQuote={(id, selection) => {
        const m = messages.find(item => item.id === id)
        if (!m || m.accountId !== bot.activeAccountId) return
        useBotStore.getState().setReplyTarget(bot.id, {
          messageId: id, entryId: id.replace(/^grok_(u_)?/, ''), quote: selection.exact, selection, role: m.role
        })
        window.dispatchEvent(new CustomEvent('bothub:focus-composer'))
      }} />
      {quoteError && (
        <div
          role="status"
          aria-live="polite"
          data-testid="quote-locate-error"
          className="pointer-events-none absolute inset-x-0 top-3 z-20 flex justify-center px-4"
        >
          <div className="pointer-events-auto inline-flex items-center gap-2 rounded-xl border border-line bg-surface px-3 py-1.5 text-xs text-ink-secondary shadow-soft">
            <span>无法定位原选区</span>
            <button
              type="button"
              onClick={() => setQuoteError(false)}
              aria-label={t('Dismiss')}
              className="rounded-md p-0.5 text-ink-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </div>
        </div>
      )}
      <div
        ref={scrollRef}
        onScroll={(event) => updateScrollState(event.currentTarget)}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <ol
          ref={transcriptRef}
          className={cn(
            'mx-auto flex w-full flex-col px-4 py-6 sm:px-8',
            readingWidthClass(effectiveReadingWidth)
          )}
          aria-label={t('Conversation with {name}', { name: bot.name })}
        >
          {hiddenCount > 0 && (
            <li className="flex justify-center pb-5 [overflow-anchor:none]">
              <button
                type="button"
                onClick={loadEarlier}
                title={t('Load earlier messages')}
                className="press inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1.5 text-[12px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
              >
                <ChevronUp className="size-3.5" aria-hidden />
                {plural(t, Math.min(hiddenCount, WINDOW_SIZE), 'Load {n} earlier message', 'Load {n} earlier messages')}
              </button>
            </li>
          )}
          {visibleMessages.map((message, index) => {
            const currentMeta = metaFor(message)!
            const prevMeta = metaFor(visibleMessages[index - 1])
            const nextMeta = metaFor(visibleMessages[index + 1])
            const newDay = !prevMeta || prevMeta.dayStart !== currentMeta.dayStart
            const isStreamingMessage =
              typing && index === visibleMessages.length - 1 && message.role === 'bot'
            const senderIdentity =
              message.role === 'bot'
                ? resolveBotIdentity(bot, allBots, allAccounts, identityEntries, message.accountId)
                : undefined

            return (
              <TranscriptRow
                key={message.id}
                bot={bot}
                message={message}
                meta={currentMeta}
                prev={prevMeta}
                next={nextMeta}
                dayLabel={newDay ? formatDayLabel(message.createdAt) : undefined}
                isStreaming={isStreamingMessage}
                accountLabel={showAccount ? accountNames.get(message.accountId) : undefined}
                senderIdentity={senderIdentity}
                secretCards={secretPlacements.afterMessageId.get(message.id)}
                secretByToolCallId={secretPlacements.byToolCallId.size > 0 ? secretPlacements.byToolCallId : undefined}
                onRetry={onRetry}
              />
            )
          })}
          {secretPlacements.tail.map((req) => (
            <li key={req.id} className="mt-3 flex items-start gap-2.5" data-dsbot-secret-tail={req.id}>
              <span className="mt-0.5 w-7 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="max-w-[560px]">
                  <DsBotSecretRequestCard request={req} />
                </div>
              </div>
            </li>
          ))}
          {typing && (
            <li className="mt-4">
              <TypingIndicator bot={bot} />
            </li>
          )}
        </ol>
      </div>
      <ScrollToBottomBar
        showScrollToBottom={away}
        unreadCount={unseen}
        onScrollToBottom={jumpToLatest}
      />
    </div>
  )
}
