import { GitBranch, Pin, Search, Sparkles, Users, X } from 'lucide-react'
import { cn } from '@/lib/cn'
import type { InboxFilter, UnifiedConversation } from '../types'

interface UnifiedSessionListProps {
  conversations: UnifiedConversation[]
  activeConversationId: string
  filter: InboxFilter
  query: string
  onFilterChange: (filter: InboxFilter) => void
  onQueryChange: (query: string) => void
  onSelectConversation: (id: string) => void
}

const FILTER_OPTIONS: Array<{ value: InboxFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'dm', label: '私聊' },
  { value: 'group', label: '群聊与话题' },
  { value: 'delegation', label: '委派与任务' }
]

export function UnifiedSessionList({
  conversations,
  activeConversationId,
  filter,
  query,
  onFilterChange,
  onQueryChange,
  onSelectConversation
}: UnifiedSessionListProps) {
  return (
    <section
      aria-label="统一会话列表"
      className="flex h-full min-h-0 flex-col bg-canvas"
    >
      {/* Telegram-style compact search + folder pills */}
      <div className="shrink-0 space-y-2 border-b border-line bg-canvas px-3 pt-3 pb-2.5">
        <div className="relative flex items-center">
          <Search
            className="pointer-events-none absolute left-3 size-3.5 text-ink-muted"
            aria-hidden
          />
          <input
            type="search"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="搜索私聊、群聊、话题或委派…"
            aria-label="搜索会话"
            className="h-9 w-full rounded-full border border-line bg-main pl-8 pr-8 text-[13px] text-ink placeholder:text-ink-faint focus:border-accent-500"
          />
          {query && (
            <button
              type="button"
              onClick={() => onQueryChange('')}
              aria-label="清除搜索词"
              className="press-icon absolute right-2 grid size-6 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          )}
        </div>

        <div
          className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
          role="tablist"
          aria-label="会话分类筛选"
        >
          {FILTER_OPTIONS.map((opt) => {
            const active = filter === opt.value
            return (
              <button
                key={opt.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onFilterChange(opt.value)}
                className={cn(
                  'press min-h-[30px] shrink-0 rounded-full px-3 text-[12px] font-medium transition-colors',
                  active
                    ? 'bg-ink text-main'
                    : 'border border-line bg-main text-ink-secondary hover:bg-hover hover:text-ink'
                )}
              >
                {opt.label}
              </button>
            )
          })}
        </div>
      </div>

      {/* Unified DM + Group + Boardroom inbox rows */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1.5">
        {conversations.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
            <p className="text-[13px] font-medium text-ink">没有匹配的会话</p>
            <p className="mt-1 text-[12px] text-ink-muted">
              可清空关键词或切换筛选胶囊查看全部私聊与群聊。
            </p>
          </div>
        ) : (
          <ul className="space-y-1" role="list">
            {conversations.map((conv) => {
              const selected = conv.id === activeConversationId
              return (
                <li key={conv.id}>
                  <button
                    type="button"
                    onClick={() => onSelectConversation(conv.id)}
                    aria-current={selected ? 'true' : undefined}
                    data-testid={`session-row-${conv.id}`}
                    className={cn(
                      'press flex min-h-[68px] w-full items-start gap-3 rounded-xl px-2.5 py-2.5 text-left transition-colors',
                      selected
                        ? 'bg-main shadow-soft ring-1 ring-line-strong'
                        : 'hover:bg-hover'
                    )}
                  >
                    <div
                      className="relative grid size-11 shrink-0 place-items-center rounded-full text-[13px] font-semibold text-white"
                      style={{ backgroundColor: conv.accentHex }}
                      aria-hidden
                    >
                      {conv.avatarText}
                      {conv.kind !== 'dm' && (
                        <span className="absolute -right-0.5 -bottom-0.5 grid size-4 place-items-center rounded-full bg-main text-ink ring-1 ring-line">
                          <Users className="size-2.5" />
                        </span>
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-1">
                          {conv.pinned && (
                            <Pin className="size-3 shrink-0 text-ink-muted" aria-label="已置顶" />
                          )}
                          <span className="truncate text-[13.5px] font-semibold text-ink">
                            {conv.title}
                          </span>
                        </span>
                        <span className="shrink-0 text-[11px] tabular-nums text-ink-muted">
                          {conv.lastTimestamp}
                        </span>
                      </div>

                      <p className="mt-0.5 truncate text-[11.5px] text-ink-muted">
                        {conv.subtitle}
                      </p>

                      <div className="mt-1 flex items-center justify-between gap-2">
                        <p className="min-w-0 flex-1 truncate text-[12px] text-ink-secondary">
                          {conv.lastPreview}
                        </p>
                        <div className="flex shrink-0 items-center gap-1">
                          {conv.hasActiveDelegation && (
                            <span
                              title="含跨 Bot 委派"
                              className="inline-flex items-center gap-0.5 rounded-full bg-accent-50 px-1.5 py-0.5 text-[10px] font-medium text-accent-700"
                            >
                              <Sparkles className="size-2.5" aria-hidden />
                              委派
                            </span>
                          )}
                          {conv.topics.length > 0 && (
                            <span
                              title="支持群话题"
                              className="inline-flex items-center gap-0.5 rounded-full bg-sunken px-1.5 py-0.5 text-[10px] font-medium text-ink-muted"
                            >
                              <GitBranch className="size-2.5" aria-hidden />
                              {conv.topics.length - 1}
                            </span>
                          )}
                          {conv.unreadCount > 0 && (
                            <span
                              aria-label={`${conv.unreadCount} 条未读`}
                              className="grid min-w-[20px] place-items-center rounded-full bg-accent-500 px-1.5 py-0.5 text-[10.5px] font-semibold tabular-nums text-white"
                            >
                              {conv.unreadCount}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </section>
  )
}
