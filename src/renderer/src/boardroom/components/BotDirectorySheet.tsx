import { useState } from 'react'
import {
  CheckCircle2,
  Laptop,
  Lock,
  MessageCircle,
  Search,
  Sparkles,
  UserCheck
} from 'lucide-react'
import { cn } from '@/lib/cn'
import { listBotsByFilter } from '../boardroomStore'
import type { BotCapability, BotFriend } from '../types'

interface BotDirectorySheetProps {
  bots: BotFriend[]
  activeConversationTitle: string
  onToggleAuth: (botId: string) => void
  onStartDm: (botId: string) => void
  onDelegate: (botId: string, prompt: string) => void
}

const CAPABILITIES: Array<BotCapability | 'all'> = ['all', '检索', '设计', '编码', '分析', '执行']

const STATUS_LABEL: Record<BotFriend['status'], { text: string; dot: string }> = {
  online: { text: '在线', dot: 'bg-status-online' },
  bridged: { text: '桌面桥接', dot: 'bg-accent-500' },
  busy: { text: '运行中', dot: 'bg-status-attention' },
  offline: { text: '离线', dot: 'bg-status-offline' }
}

export function BotDirectorySheet({
  bots,
  activeConversationTitle,
  onToggleAuth,
  onStartDm,
  onDelegate
}: BotDirectorySheetProps) {
  const [query, setQuery] = useState('')
  const [capability, setCapability] = useState<BotCapability | 'all'>('all')
  const [delegatingBotId, setDelegatingBotId] = useState<string | null>(null)
  const [delegatePrompt, setDelegatePrompt] = useState('')

  const filtered = listBotsByFilter(bots, query, capability)

  return (
    <section aria-label="Bot 好友通讯录" className="flex h-full min-h-0 flex-col bg-canvas">
      <div className="shrink-0 space-y-2 border-b border-line bg-canvas px-3 pt-3 pb-2.5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-[15px] font-semibold text-ink">Bot 好友通讯录</h2>
            <p className="text-[11.5px] text-ink-muted">
              明确区分同名不同账户，按能力与最小授权范围发起跨 Bot 委派
            </p>
          </div>
          <span className="rounded-full bg-sunken px-2 py-0.5 text-[11px] font-medium tabular-nums text-ink-secondary">
            {bots.filter((b) => b.canReceiveDelegation).length}/{bots.length} 已授权
          </span>
        </div>

        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-3 size-3.5 text-ink-muted" aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="按名称、@账号、平台或模型筛选…"
            aria-label="筛选 Bot 好友"
            className="h-9 w-full rounded-full border border-line bg-main pl-8 pr-3 text-[13px] text-ink placeholder:text-ink-faint focus:border-accent-500"
          />
        </div>

        <div className="flex gap-1.5 overflow-x-auto pb-0.5" role="tablist" aria-label="能力标签筛选">
          {CAPABILITIES.map((cap) => {
            const active = capability === cap
            return (
              <button
                key={cap}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setCapability(cap)}
                className={cn(
                  'press min-h-[28px] shrink-0 rounded-full px-2.5 text-[11.5px] font-medium',
                  active
                    ? 'bg-ink text-main'
                    : 'border border-line bg-main text-ink-secondary hover:bg-hover'
                )}
              >
                {cap === 'all' ? '全部能力' : cap}
              </button>
            )
          })}
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {filtered.map((bot) => {
          const st = STATUS_LABEL[bot.status]
          const isComposing = delegatingBotId === bot.id
          return (
            <article
              key={bot.id}
              data-testid={`bot-card-${bot.id}`}
              className="rounded-xl border border-line bg-main p-3 shadow-soft"
            >
              <div className="flex items-start gap-3">
                <div
                  className="grid size-10 shrink-0 place-items-center rounded-full text-[12.5px] font-semibold text-white"
                  style={{ backgroundColor: bot.accentHex }}
                  aria-hidden
                >
                  {bot.avatarText}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <h3 className="truncate text-[13.5px] font-semibold text-ink">{bot.name}</h3>
                      <span className="truncate rounded bg-sunken px-1.5 py-0.5 font-mono text-[10.5px] text-ink-secondary">
                        {bot.accountHandle}
                      </span>
                    </div>
                    <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-ink-secondary">
                      <span className={cn('size-1.5 rounded-full', st.dot)} aria-hidden />
                      {st.text}
                    </span>
                  </div>

                  <p className="mt-0.5 text-[11.5px] text-ink-muted">
                    {bot.platform} · {bot.modelLabel} · ID: <span className="font-mono">{bot.id}</span>
                  </p>
                  <p className="mt-1 text-[12px] text-ink-secondary">{bot.note}</p>

                  <div className="mt-2 flex flex-wrap items-center gap-1">
                    {bot.capabilities.map((cap) => (
                      <span
                        key={cap}
                        className="rounded-full border border-line bg-canvas px-2 py-0.5 text-[10.5px] font-medium text-ink-secondary"
                      >
                        {cap}
                      </span>
                    ))}
                    {bot.requiresDesktopBridge && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-accent-50 px-2 py-0.5 text-[10.5px] font-medium text-accent-700">
                        <Laptop className="size-2.5" aria-hidden />
                        需桌面桥接
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Authorization & scope control */}
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
                <button
                  type="button"
                  onClick={() => onToggleAuth(bot.id)}
                  role="switch"
                  aria-checked={bot.canReceiveDelegation}
                  data-testid={`toggle-auth-${bot.id}`}
                  className={cn(
                    'press inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border px-2.5 text-[11.5px] font-medium',
                    bot.canReceiveDelegation
                      ? 'border-status-online/40 bg-status-online/10 text-status-online-ink'
                      : 'border-line bg-canvas text-ink-muted'
                  )}
                >
                  {bot.canReceiveDelegation ? (
                    <>
                      <UserCheck className="size-3.5" aria-hidden />
                      允许委派（仅显式引用）
                    </>
                  ) : (
                    <>
                      <Lock className="size-3.5" aria-hidden />
                      已禁用委派
                    </>
                  )}
                </button>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onStartDm(bot.id)}
                    className="press inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-line bg-main px-2.5 text-[11.5px] font-medium text-ink hover:bg-hover"
                  >
                    <MessageCircle className="size-3.5" aria-hidden />
                    发私聊
                  </button>
                  <button
                    type="button"
                    disabled={!bot.canReceiveDelegation}
                    onClick={() =>
                      setDelegatingBotId((cur) => (cur === bot.id ? null : bot.id))
                    }
                    className="press inline-flex min-h-[34px] items-center gap-1 rounded-lg bg-accent-500 px-2.5 text-[11.5px] font-medium text-white hover:bg-accent-600 disabled:opacity-40"
                  >
                    <Sparkles className="size-3.5" aria-hidden />
                    委派咨询
                  </button>
                </div>
              </div>

              {isComposing && (
                <div className="mt-2.5 space-y-2 rounded-lg border border-accent-200 bg-accent-50/50 p-2.5">
                  <p className="text-[11px] text-ink-secondary">
                    将从「{activeConversationTitle}」向 <strong>{bot.name}（{bot.accountHandle}）</strong> 发起独立委派，结果带溯源回到原会话：
                  </p>
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      value={delegatePrompt}
                      onChange={(e) => setDelegatePrompt(e.target.value)}
                      placeholder={`输入要问 ${bot.name} 的具体问题…`}
                      className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-main px-2.5 text-[12.5px] text-ink"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        onDelegate(bot.id, delegatePrompt)
                        setDelegatePrompt('')
                        setDelegatingBotId(null)
                      }}
                      className="press inline-flex h-9 shrink-0 items-center gap-1 rounded-lg bg-ink px-3 text-[12px] font-medium text-main"
                    >
                      <CheckCircle2 className="size-3.5" aria-hidden />
                      发起
                    </button>
                  </div>
                </div>
              )}
            </article>
          )
        })}
      </div>
    </section>
  )
}
