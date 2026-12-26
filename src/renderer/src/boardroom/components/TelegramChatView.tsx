import { useEffect, useState } from 'react'
import {
  AlertCircle,
  ArrowUp,
  Check,
  CheckCheck,
  ChevronLeft,
  Clock3,
  Copy,
  CornerDownRight,
  Edit3,
  FileText,
  GitBranch,
  MoreHorizontal,
  Pin,
  Search,
  Sparkles,
  Trash2,
  X
} from 'lucide-react'
import { cn } from '@/lib/cn'
import type {
  ContinuityStatus,
  MessageQuote,
  UnifiedConversation,
  UnifiedMessage
} from '../types'
import { DelegationCard } from './DelegationCard'
import { MulticaProgressCard } from './MulticaProgressCard'

interface TelegramChatViewProps {
  conversation: UnifiedConversation
  messages: UnifiedMessage[]
  allMessagesInConversation: UnifiedMessage[]
  continuity: ContinuityStatus
  inChatSearchOpen: boolean
  inChatQuery: string
  replyTarget: MessageQuote | null
  editingMessageId: string | null
  highlightedMessageId: string | null
  actionSheetMessageId: string | null
  onBackMobile: () => void
  onSelectTopic: (topicId: string) => void
  onToggleSearch: () => void
  onSearchQueryChange: (q: string) => void
  onJumpToMessage: (messageId: string) => void
  onOpenActionSheet: (messageId: string | null) => void
  onStartReply: (quote: MessageQuote) => void
  onStartEdit: (messageId: string) => void
  onCancelReplyOrEdit: () => void
  onSendMessage: (text: string) => void
  onRecallMessage: (messageId: string) => void
  onTogglePinMessage: (messageId: string) => void
  onToggleReaction: (messageId: string, label: string) => void
  onOpenBranch: (branchId: string) => void
  onOpenDecisionBrief: (briefId: string) => void
  onDelegationAction: (messageId: string, action: 'approve' | 'cancel' | 'retry' | 'followup') => void
  onResolveBlocker: (messageId: string) => void
  onOpenDeepLink: (url: string, issueKey: string) => void
  onOpenBotDirectory: () => void
  onCopyText: (text: string) => void
}

const QUICK_REACTIONS = ['认同', '采用', '关键风险', '待复核']

function DeliveryTick({ delivery }: { delivery?: UnifiedMessage['delivery'] }) {
  switch (delivery) {
    case 'read':
      return <CheckCheck className="size-3 text-accent-300" aria-label="已读" />
    case 'delivered':
      return <CheckCheck className="size-3 text-white/75" aria-label="已送达" />
    case 'sent':
      return <Check className="size-3 text-white/75" aria-label="已发送" />
    case 'queued-offline':
      return (
        <span className="inline-flex items-center gap-0.5 text-[10px] text-amber-200">
          <Clock3 className="size-2.5" aria-hidden />
          离线待发
        </span>
      )
    case 'failed':
      return <AlertCircle className="size-3 text-red-300" aria-label="发送失败" />
    default:
      return null
  }
}

export function TelegramChatView({
  conversation,
  messages,
  allMessagesInConversation,
  continuity,
  inChatSearchOpen,
  inChatQuery,
  replyTarget,
  editingMessageId,
  highlightedMessageId,
  actionSheetMessageId,
  onBackMobile,
  onSelectTopic,
  onToggleSearch,
  onSearchQueryChange,
  onJumpToMessage,
  onOpenActionSheet,
  onStartReply,
  onStartEdit,
  onCancelReplyOrEdit,
  onSendMessage,
  onRecallMessage,
  onTogglePinMessage,
  onToggleReaction,
  onOpenBranch,
  onOpenDecisionBrief,
  onDelegationAction,
  onResolveBlocker,
  onOpenDeepLink,
  onOpenBotDirectory,
  onCopyText
}: TelegramChatViewProps) {
  const [draft, setDraft] = useState('')

  const editingMessage = editingMessageId
    ? allMessagesInConversation.find((m) => m.id === editingMessageId)
    : undefined

  useEffect(() => {
    if (editingMessage) {
      setDraft(editingMessage.text)
    }
  }, [editingMessage?.id])

  const pinnedMessage = allMessagesInConversation.find((m) => m.pinned && !m.recalled)
  const actionMessage = actionSheetMessageId
    ? allMessagesInConversation.find((m) => m.id === actionSheetMessageId)
    : undefined

  const submit = () => {
    if (!draft.trim()) return
    onSendMessage(draft)
    setDraft('')
  }

  return (
    <section
      aria-label={`会话：${conversation.title}`}
      className="relative flex h-full min-h-0 flex-col bg-main"
    >
      {/* Telegram-style native chat header */}
      <header className="shrink-0 border-b border-line bg-main px-2.5 py-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onBackMobile}
            aria-label="返回会话列表"
            data-testid="chat-back-btn"
            className="press-icon grid size-10 shrink-0 place-items-center rounded-full text-ink hover:bg-hover md:hidden"
          >
            <ChevronLeft className="size-5" aria-hidden />
          </button>

          <div
            className="grid size-9 shrink-0 place-items-center rounded-full text-[12px] font-semibold text-white"
            style={{ backgroundColor: conversation.accentHex }}
            aria-hidden
          >
            {conversation.avatarText}
          </div>

          <div className="min-w-0 flex-1">
            <h1 className="truncate text-[14.5px] font-semibold leading-tight text-ink">
              {conversation.title}
            </h1>
            <p className="truncate text-[11.5px] text-ink-muted">
              {conversation.subtitle} · 游标 #{conversation.syncCursorSeq}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {conversation.kind === 'boardroom' && (
              <button
                type="button"
                onClick={() => onOpenDecisionBrief('brief-mobile-hub-v2')}
                data-testid="open-decision-brief-header"
                className="press inline-flex min-h-[34px] items-center gap-1 rounded-full border border-line bg-canvas px-2.5 text-[11.5px] font-medium text-ink hover:bg-hover"
              >
                <FileText className="size-3.5 text-accent-600" aria-hidden />
                <span className="hidden sm:inline">决策稿 v2</span>
                <span className="sm:hidden">决策稿</span>
              </button>
            )}
            <button
              type="button"
              onClick={onOpenBotDirectory}
              aria-label="从通讯录委派 Bot 好友"
              title="从通讯录委派 Bot 好友"
              className="press-icon grid size-9 place-items-center rounded-full text-ink-secondary hover:bg-hover hover:text-ink"
            >
              <Sparkles className="size-4" aria-hidden />
            </button>
            <button
              type="button"
              onClick={onToggleSearch}
              aria-label="会话内搜索"
              aria-pressed={inChatSearchOpen}
              className={cn(
                'press-icon grid size-9 place-items-center rounded-full',
                inChatSearchOpen
                  ? 'bg-accent-50 text-accent-700'
                  : 'text-ink-secondary hover:bg-hover hover:text-ink'
              )}
            >
              <Search className="size-4" aria-hidden />
            </button>
          </div>
        </div>

        {/* In-chat search bar */}
        {inChatSearchOpen && (
          <div className="mt-2 flex items-center gap-1.5">
            <input
              type="search"
              value={inChatQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              placeholder="在当前会话中搜索消息、引用或发言人…"
              aria-label="在当前会话中搜索"
              className="h-9 min-w-0 flex-1 rounded-full border border-line bg-canvas px-3 text-[12.5px] text-ink placeholder:text-ink-faint focus:border-accent-500"
            />
            <span className="shrink-0 text-[11px] tabular-nums text-ink-muted">
              {messages.length} 条
            </span>
          </div>
        )}
      </header>

      {/* Telegram-style pinned message jump bar */}
      {pinnedMessage && (
        <button
          type="button"
          onClick={() => onJumpToMessage(pinnedMessage.id)}
          data-testid="pinned-message-banner"
          className="press flex shrink-0 items-center gap-2 border-b border-line bg-canvas/85 px-3 py-1.5 text-left hover:bg-hover"
        >
          <span className="h-6 w-0.5 shrink-0 rounded-full bg-accent-500" aria-hidden />
          <Pin className="size-3.5 shrink-0 text-accent-600" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="text-[10.5px] font-semibold text-accent-700">
              置顶消息 · {pinnedMessage.senderName}
            </p>
            <p className="truncate text-[11.5px] text-ink-secondary">{pinnedMessage.text}</p>
          </div>
        </button>
      )}

      {/* Telegram Forum Topics horizontal bar for group / boardroom */}
      {conversation.topics.length > 0 && (
        <div
          className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-line bg-surface px-3 py-2"
          role="tablist"
          aria-label="群话题切换"
        >
          {conversation.topics.map((topic) => {
            const active = conversation.activeTopicId === topic.id
            return (
              <button
                key={topic.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`topic-tab-${topic.id}`}
                onClick={() => onSelectTopic(topic.id)}
                className={cn(
                  'press inline-flex min-h-[30px] shrink-0 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium',
                  active
                    ? 'bg-accent-500 text-white'
                    : 'border border-line bg-canvas text-ink-secondary hover:bg-hover hover:text-ink'
                )}
              >
                <span>{topic.title}</span>
                {topic.dissentCount > 0 && topic.id !== 'topic-all' && (
                  <span
                    className={cn(
                      'rounded-full px-1.5 text-[10px] tabular-nums',
                      active ? 'bg-white/20 text-white' : 'bg-status-attention/15 text-status-attention-ink'
                    )}
                  >
                    异议 {topic.dissentCount}
                  </span>
                )}
                {topic.unreadCount > 0 && !active && (
                  <span className="size-1.5 rounded-full bg-accent-500" aria-label="有未读" />
                )}
              </button>
            )
          })}
        </div>
      )}

      {/* Message stream */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
        {messages.map((msg) => {
          const isHuman = msg.senderRole === 'human'
          const isSystem = msg.senderRole === 'system'
          const highlighted = highlightedMessageId === msg.id

          return (
            <article
              key={msg.id}
              id={`boardroom-msg-${msg.id}`}
              data-testid={`msg-${msg.id}`}
              className={cn(
                'flex flex-col transition-colors duration-300',
                isHuman ? 'items-end' : 'items-start',
                highlighted && 'rounded-2xl bg-accent-50/70 p-1.5 ring-1 ring-accent-300'
              )}
            >
              {/* Author header for incoming / system */}
              {!isHuman && (
                <div className="mb-1 flex flex-wrap items-center gap-1.5 px-1 text-[11px]">
                  <span className="font-semibold text-ink">{msg.senderName}</span>
                  {msg.senderAccountHandle && (
                    <span className="font-mono text-[10.5px] text-ink-muted">
                      {msg.senderAccountHandle}
                    </span>
                  )}
                  {msg.topicId && conversation.activeTopicId === 'topic-all' && (
                    <span className="rounded bg-sunken px-1.5 py-0.5 text-[10px] text-ink-muted">
                      {conversation.topics.find((t) => t.id === msg.topicId)?.title}
                    </span>
                  )}
                </div>
              )}

              {/* Message bubble */}
              <div
                className={cn(
                  'group relative max-w-[90%] rounded-2xl px-3.5 py-2.5 text-[13.5px] leading-relaxed sm:max-w-[78%]',
                  isHuman
                    ? 'rounded-br-md bg-bubble-user text-main'
                    : isSystem
                      ? 'w-full max-w-full rounded-xl border border-line bg-canvas text-ink sm:max-w-[88%]'
                      : 'rounded-bl-md border border-line bg-canvas/85 text-ink'
                )}
              >
                {/* Inline Telegram quote block (clickable to jump & highlight original) */}
                {msg.quote && !msg.recalled && (
                  <button
                    type="button"
                    onClick={() => onJumpToMessage(msg.quote!.messageId)}
                    data-testid={`quote-jump-${msg.id}`}
                    className={cn(
                      'mb-2 flex w-full items-start gap-2 rounded-lg border-l-2 px-2.5 py-1.5 text-left text-[11.5px]',
                      isHuman
                        ? 'border-l-accent-300 bg-white/10 text-white/90 hover:bg-white/15'
                        : 'border-l-accent-500 bg-main/90 text-ink-secondary hover:bg-main'
                    )}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block font-semibold">{msg.quote.authorName}</span>
                      <span className="block truncate opacity-85">{msg.quote.excerpt}</span>
                    </span>
                  </button>
                )}

                <p className={cn('whitespace-pre-line break-words', msg.recalled && 'italic opacity-70')}>
                  {msg.text}
                </p>

                {msg.recalledAuditNote && (
                  <p className="mt-1 font-mono text-[10.5px] opacity-70">{msg.recalledAuditNote}</p>
                )}

                {/* Decision brief inline callout */}
                {msg.decisionBriefRef && (
                  <button
                    type="button"
                    onClick={() => onOpenDecisionBrief(msg.decisionBriefRef!.briefId)}
                    data-testid={`open-brief-card-${msg.id}`}
                    className="press mt-2.5 flex w-full items-center justify-between gap-2 rounded-xl border border-accent-200 bg-main px-3 py-2 text-left text-[12px] hover:bg-accent-50"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <FileText className="size-4 shrink-0 text-accent-600" aria-hidden />
                      <span className="min-w-0">
                        <span className="block font-semibold text-ink">
                          审阅决策稿 v{msg.decisionBriefRef.version}
                        </span>
                        <span className="block text-[11px] text-ink-muted">
                          {msg.decisionBriefRef.statusLabel} · 含异议保留与消息溯源
                        </span>
                      </span>
                    </span>
                    <span className="shrink-0 rounded-full bg-accent-500 px-2.5 py-1 text-[11px] font-medium text-white">
                      打开审阅
                    </span>
                  </button>
                )}

                {/* Embedded Delegation Trace & Result Card */}
                {msg.delegation && (
                  <DelegationCard
                    delegation={msg.delegation}
                    onAction={(act) => onDelegationAction(msg.id, act)}
                  />
                )}

                {/* Embedded Authoritative Multica Progress Card */}
                {msg.multicaTask && (
                  <MulticaProgressCard
                    task={msg.multicaTask}
                    onResolveBlocker={() => onResolveBlocker(msg.id)}
                    onOpenDeepLink={onOpenDeepLink}
                  />
                )}

                {/* Meta row: timestamp, edited marker, delivery tick, action trigger */}
                <div
                  className={cn(
                    'mt-1.5 flex flex-wrap items-center justify-end gap-2 text-[10.5px]',
                    isHuman ? 'text-white/70' : 'text-ink-muted'
                  )}
                >
                  {msg.pinned && <Pin className="size-3" aria-label="已置顶" />}
                  {msg.editedAt && <span>已编辑 {msg.editedAt}</span>}
                  <span className="tabular-nums">{msg.timestamp}</span>
                  {isHuman && <DeliveryTick delivery={msg.delivery} />}
                  {!msg.recalled && (
                    <button
                      type="button"
                      onClick={() => onOpenActionSheet(msg.id)}
                      data-testid={`msg-actions-${msg.id}`}
                      aria-label={`打开「${msg.senderName}」消息操作菜单`}
                      className={cn(
                        'press-icon inline-flex min-h-[24px] items-center gap-0.5 rounded-full px-1.5',
                        isHuman ? 'hover:bg-white/15' : 'hover:bg-hover hover:text-ink'
                      )}
                    >
                      <MoreHorizontal className="size-3.5" aria-hidden />
                      <span>操作</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Reactions & Reddit-style branch pill below bubble */}
              {(msg.reactions.length > 0 || msg.branchId) && !msg.recalled && (
                <div className="mt-1 flex flex-wrap items-center gap-1.5 px-1">
                  {msg.reactions.map((r) => (
                    <button
                      key={r.label}
                      type="button"
                      onClick={() => onToggleReaction(msg.id, r.label)}
                      className={cn(
                        'press inline-flex min-h-[24px] items-center gap-1 rounded-full border px-2 text-[11px]',
                        r.reactedByMe
                          ? 'border-accent-300 bg-accent-50 font-medium text-accent-700'
                          : 'border-line bg-main text-ink-secondary hover:bg-hover'
                      )}
                    >
                      <span>{r.label}</span>
                      <span className="font-mono text-[10.5px] tabular-nums">{r.count}</span>
                    </button>
                  ))}

                  {msg.branchId && (
                    <button
                      type="button"
                      onClick={() => onOpenBranch(msg.branchId!)}
                      data-testid={`open-branch-${msg.branchId}`}
                      className="press inline-flex min-h-[26px] items-center gap-1 rounded-full border border-line bg-surface px-2.5 text-[11px] font-medium text-accent-600 hover:bg-accent-50"
                    >
                      <GitBranch className="size-3" aria-hidden />
                      查看树状分支 · {msg.branchReplyCount ?? 0} 条讨论
                    </button>
                  )}
                </div>
              )}
            </article>
          )
        })}
      </div>

      {/* Composer with Telegram reply-quote / edit strip */}
      <footer className="shrink-0 border-t border-line bg-surface px-3 pt-2 pb-[max(0.625rem,env(safe-area-inset-bottom))]">
        {(replyTarget || editingMessage) && (
          <div
            data-testid="composer-context-bar"
            className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-line bg-canvas px-2.5 py-1.5 text-[12px]"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="h-6 w-0.5 shrink-0 rounded-full bg-accent-500" aria-hidden />
              <div className="min-w-0">
                <p className="text-[11px] font-semibold text-accent-700">
                  {editingMessage
                    ? '正在编辑消息（保留编辑记录）'
                    : `引用回复 · ${replyTarget!.authorName}`}
                </p>
                <p className="truncate text-[11.5px] text-ink-secondary">
                  {editingMessage ? editingMessage.text : replyTarget!.excerpt}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                onCancelReplyOrEdit()
                if (editingMessage) setDraft('')
              }}
              aria-label="取消引用或编辑"
              className="press-icon grid size-7 shrink-0 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </div>
        )}

        <div className="flex items-end gap-2">
          <textarea
            rows={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                submit()
              }
            }}
            placeholder={
              !continuity.desktopNodeOnline
                ? '输入消息（桌面休眠时本地工具自动进离线队列）…'
                : '输入消息，或点按上方气泡进行引用回复…'
            }
            aria-label="消息输入框"
            data-testid="chat-composer-input"
            className="max-h-28 min-h-[42px] flex-1 resize-none rounded-2xl border border-line bg-main px-3.5 py-2.5 text-[13.5px] text-ink placeholder:text-ink-faint focus:border-accent-500"
          />
          <button
            type="button"
            onClick={submit}
            disabled={!draft.trim()}
            aria-label={editingMessage ? '保存编辑' : '发送消息'}
            data-testid="chat-send-btn"
            className="press grid size-[42px] shrink-0 place-items-center rounded-full bg-accent-500 text-white hover:bg-accent-600 disabled:opacity-40"
          >
            <ArrowUp className="size-4.5" aria-hidden />
          </button>
        </div>
      </footer>

      {/* Sora #7838 + Folio #051 mobile message action bottom sheet */}
      {actionMessage && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-[rgb(18_20_28/0.36)] sm:items-center sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label="消息快捷操作菜单"
          onClick={(e) => {
            if (e.target === e.currentTarget) onOpenActionSheet(null)
          }}
        >
          <div className="w-full max-w-[400px] overflow-hidden rounded-t-[18px] border border-line bg-main shadow-dialog sm:rounded-2xl">
            <div className="flex justify-center pt-2.5 pb-1 sm:hidden" aria-hidden>
              <span className="h-[5px] w-[52px] rounded-full bg-line-strong" />
            </div>

            <div className="border-b border-line px-4 py-2.5">
              <p className="text-[11px] font-medium text-ink-muted">
                {actionMessage.senderName} · {actionMessage.timestamp}
              </p>
              <p className="mt-0.5 line-clamp-2 text-[12.5px] text-ink">{actionMessage.text}</p>
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {QUICK_REACTIONS.map((label) => (
                  <button
                    key={label}
                    type="button"
                    onClick={() => onToggleReaction(actionMessage.id, label)}
                    className="press rounded-full border border-line bg-canvas px-2.5 py-1 text-[11.5px] font-medium text-ink hover:bg-hover"
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="divide-y divide-line p-1.5 text-[13px]">
              <button
                type="button"
                data-testid="action-reply"
                onClick={() =>
                  onStartReply({
                    messageId: actionMessage.id,
                    authorName: actionMessage.senderName,
                    excerpt: actionMessage.text.slice(0, 72)
                  })
                }
                className="press flex min-h-[44px] w-full items-center gap-3 rounded-xl px-3 text-left text-ink hover:bg-hover"
              >
                <CornerDownRight className="size-4 text-accent-600" aria-hidden />
                引用回复
              </button>

              {actionMessage.senderRole === 'human' && (
                <button
                  type="button"
                  data-testid="action-edit"
                  onClick={() => onStartEdit(actionMessage.id)}
                  className="press flex min-h-[44px] w-full items-center gap-3 rounded-xl px-3 text-left text-ink hover:bg-hover"
                >
                  <Edit3 className="size-4 text-ink-secondary" aria-hidden />
                  编辑消息
                </button>
              )}

              <button
                type="button"
                data-testid="action-pin"
                onClick={() => onTogglePinMessage(actionMessage.id)}
                className="press flex min-h-[44px] w-full items-center gap-3 rounded-xl px-3 text-left text-ink hover:bg-hover"
              >
                <Pin className="size-4 text-ink-secondary" aria-hidden />
                {actionMessage.pinned ? '取消置顶' : '置顶到顶部跳转条'}
              </button>

              <button
                type="button"
                onClick={() => {
                  onCopyText(actionMessage.text)
                  onOpenActionSheet(null)
                }}
                className="press flex min-h-[44px] w-full items-center gap-3 rounded-xl px-3 text-left text-ink hover:bg-hover"
              >
                <Copy className="size-4 text-ink-secondary" aria-hidden />
                复制内容
              </button>

              {actionMessage.branchId && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenActionSheet(null)
                    onOpenBranch(actionMessage.branchId!)
                  }}
                  className="press flex min-h-[44px] w-full items-center gap-3 rounded-xl px-3 text-left text-ink hover:bg-hover"
                >
                  <GitBranch className="size-4 text-accent-600" aria-hidden />
                  进入树状讨论分支
                </button>
              )}

              <button
                type="button"
                data-testid="action-recall"
                onClick={() => onRecallMessage(actionMessage.id)}
                className="press flex min-h-[44px] w-full items-center gap-3 rounded-xl px-3 text-left text-status-error-ink hover:bg-status-error/10"
              >
                <Trash2 className="size-4" aria-hidden />
                撤回消息（保留审计元信息）
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
