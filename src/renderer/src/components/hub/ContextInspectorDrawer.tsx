import { useCallback, useMemo, useState, type KeyboardEvent } from 'react'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  EyeOff,
  FileCode2,
  Layers,
  Link2,
  Pin,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  X
} from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { cn } from '@/lib/cn'
import type {
  BotContextInspection,
  ContextExcludedReason,
  ContextIncludedItem,
  ContextItemKind
} from './types'

export type ContextInspectorTab = 'included' | 'excluded' | 'payload'

export interface ContextInspectorDrawerProps {
  open: boolean
  inspection: BotContextInspection | null
  onClose?: () => void
  onJumpToMessage?: (messageId: string) => void
  onCorrectSummary?: (item: ContextIncludedItem) => void
  onOpenBudgetSettings?: (botId: string) => void
  onCopyPayload?: (payload: string) => void
  defaultTab?: ContextInspectorTab
  className?: string
}

const ITEM_KIND_LABEL: Record<ContextItemKind, string> = {
  system: '系统指令',
  constraint: '核心约束',
  decision: '已确认决策',
  summary: '结构化摘要',
  raw_message: '增量原文',
  quote: '显式引用',
  artifact_ref: '产物引用'
}

const ITEM_KIND_TONE: Record<ContextItemKind, string> = {
  system: 'bg-sunken text-ink-secondary',
  constraint: 'bg-status-attention/12 text-status-attention-ink',
  decision: 'bg-status-online/10 text-status-online-ink',
  summary: 'bg-accent-50 text-accent-700',
  raw_message: 'bg-hover text-ink-secondary',
  quote: 'bg-accent-50 text-accent-700',
  artifact_ref: 'bg-sunken text-ink-secondary'
}

const EXCLUDED_REASON_LABEL: Record<ContextExcludedReason, string> = {
  visibility_acl_denied: '权限不可见',
  summary_acl_denied: '摘要权限不可见',
  summary_before_participant_join: '入群前摘要隔离',
  before_cursor_already_seen: '游标已消费',
  retracted_message: '消息已撤回',
  thread_out_of_scope: '线程/分支隔离',
  budget_evicted_to_summary: '预算裁剪入摘要',
  system_or_internal_excluded: '系统/内部消息',
  before_participant_join: '入群前历史隔离',
  cross_room_memory_blocked: '跨房间记忆隔离',
  memory_already_delivered: '记忆已投递去重',
  memory_expired: '记忆已过期',
  sensitive_redacted: '敏感内容拦截',
  attachment_on_demand: '附件按需未加载'
}

const EXCLUDED_REASON_TONE: Record<ContextExcludedReason, string> = {
  visibility_acl_denied: 'bg-status-error/10 text-status-error-ink',
  summary_acl_denied: 'bg-status-error/10 text-status-error-ink',
  summary_before_participant_join: 'bg-sunken text-ink-secondary',
  before_cursor_already_seen: 'bg-sunken text-ink-secondary',
  retracted_message: 'bg-sunken text-ink-secondary',
  thread_out_of_scope: 'bg-sunken text-ink-secondary',
  budget_evicted_to_summary: 'bg-status-attention/12 text-status-attention-ink',
  system_or_internal_excluded: 'bg-sunken text-ink-secondary',
  before_participant_join: 'bg-sunken text-ink-secondary',
  cross_room_memory_blocked: 'bg-status-error/10 text-status-error-ink',
  memory_already_delivered: 'bg-sunken text-ink-secondary',
  memory_expired: 'bg-sunken text-ink-secondary',
  sensitive_redacted: 'bg-status-error/10 text-status-error-ink',
  attachment_on_demand: 'bg-accent-50 text-accent-700'
}

/** Lossless presentation descriptor for any backend or UI context exclusion reason code. */
export function describeContextExcludedReason(reason: ContextExcludedReason): {
  code: ContextExcludedReason
  label: string
  toneClassName: string
} {
  return {
    code: reason,
    label: EXCLUDED_REASON_LABEL[reason],
    toneClassName: EXCLUDED_REASON_TONE[reason]
  }
}

function formatNumber(n: number): string {
  return n.toLocaleString('en-US')
}

function clampPct(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0
  return Math.max(0, Math.min(100, Math.round(ratio * 100)))
}

function duplicateTone(rate: number): { bar: string; badge: string; label: string } {
  if (rate >= 0.6) {
    return {
      bar: 'bg-status-error',
      badge: 'bg-status-error/10 text-status-error-ink',
      label: '严重重复'
    }
  }
  if (rate >= 0.35) {
    return {
      bar: 'bg-status-attention',
      badge: 'bg-status-attention/12 text-status-attention-ink',
      label: '偏高重复'
    }
  }
  if (rate >= 0.15) {
    return {
      bar: 'bg-accent-500',
      badge: 'bg-accent-50 text-accent-700',
      label: '轻度重复'
    }
  }
  return {
    bar: 'bg-status-online',
    badge: 'bg-status-online/10 text-status-online-ink',
    label: '增量良好'
  }
}

const TABS: readonly ContextInspectorTab[] = ['included', 'excluded', 'payload']

/**
 * Right-rail drawer inspecting the exact prompt payload, token/duplication
 * metrics, cursor/session mode, included sources, excluded reasons, and
 * sensitivity alerts for a single bot turn.
 */
export function ContextInspectorDrawer({
  open,
  inspection,
  onClose,
  onJumpToMessage,
  onCorrectSummary,
  onOpenBudgetSettings,
  onCopyPayload,
  defaultTab = 'included',
  className
}: ContextInspectorDrawerProps) {
  const [tab, setTab] = useState<ContextInspectorTab>(defaultTab)
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [copied, setCopied] = useState(false)

  const toggleItem = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const handleTabKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      const idx = TABS.indexOf(tab)
      const delta = event.key === 'ArrowRight' ? 1 : -1
      const next = TABS[(idx + delta + TABS.length) % TABS.length]!
      setTab(next)
    },
    [tab]
  )

  const handleCopy = useCallback(() => {
    if (!inspection) return
    onCopyPayload?.(inspection.compiledPrompt)
    setCopied(true)
  }, [inspection, onCopyPayload])

  const savingsPct = useMemo(() => {
    if (!inspection?.baselineFullReplayChars || inspection.baselineFullReplayChars <= 0) return null
    const saved = inspection.baselineFullReplayChars - inspection.totalChars
    if (saved <= 0) return 0
    return clampPct(saved / inspection.baselineFullReplayChars)
  }, [inspection])

  if (!open) return null

  const dupPct = inspection ? clampPct(inspection.duplicateRate) : 0
  const dupStyle = duplicateTone(inspection?.duplicateRate ?? 0)
  const budgetPct =
    inspection?.tokenBudget && inspection.tokenBudget > 0
      ? clampPct(inspection.estimatedTokens / inspection.tokenBudget)
      : null

  return (
    <aside
      role="dialog"
      aria-label={inspection ? `${inspection.botName} 上下文透视器` : '上下文透视器'}
      data-testid="context-inspector-drawer"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          onClose?.()
        }
      }}
      className={cn(
        'flex h-full w-full max-w-[420px] flex-col border-l border-line bg-main text-ink shadow-float',
        className
      )}
    >
      {/* Header */}
      <header className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-3">
        <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-50 text-accent-700">
          <Layers className="size-4" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h2 className="truncate text-[14px] leading-5 font-semibold tracking-tight text-ink">
              {inspection ? `${inspection.botName} · 上下文透视` : 'Bot 上下文透视'}
            </h2>
            {inspection && (
              <span className="shrink-0 rounded bg-sunken px-1.5 py-0.5 font-mono text-[10.5px] text-ink-muted">
                {inspection.turnId}
              </span>
            )}
          </div>
          {inspection && (
            <p className="truncate text-[11.5px] text-ink-secondary">
              {inspection.platformName} · {inspection.accountLabel}
              {inspection.model ? ` · ${inspection.model}` : ''}
            </p>
          )}
        </div>
        {inspection && onOpenBudgetSettings && (
          <IconButton
            label="调整预算"
            size="sm"
            data-testid="context-open-budget"
            onClick={() => onOpenBudgetSettings(inspection.botId)}
          >
            <SlidersHorizontal />
          </IconButton>
        )}
        {onClose && (
          <IconButton label="关闭上下文透视" size="sm" data-testid="context-close" onClick={onClose}>
            <X />
          </IconButton>
        )}
      </header>

      {/* Body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {!inspection ? (
          <div
            data-testid="context-empty-state"
            className="flex flex-col items-center justify-center rounded-xl border border-dashed border-line-strong bg-sunken/40 px-5 py-10 text-center"
          >
            <Layers className="mb-2.5 size-6 text-ink-muted" aria-hidden />
            <p className="text-[13px] font-medium text-ink">暂无上下文透视数据</p>
            <p className="mt-1 text-[12px] leading-5 text-ink-muted">
              点击任意一轮 Bot 回复元信息栏中的“上下文”，即可核验实际发送给模型的输入负载、游标与过滤原因。
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {/* Error Banner */}
            {inspection.error && (
              <div
                role="alert"
                data-testid="context-error-banner"
                className="flex items-start gap-2 rounded-xl border border-status-error/25 bg-status-error/5 px-3 py-2.5 text-[12px] text-status-error-ink"
              >
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                <p className="min-w-0 flex-1 leading-4">{inspection.error}</p>
              </div>
            )}

            {/* Metrics & Duplication Strip */}
            <section
              aria-label="Token 与重复率指标"
              className="rounded-xl border border-line bg-surface p-3 shadow-soft"
            >
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <p className="text-[11px] text-ink-muted">估算 Tokens</p>
                  <p
                    data-testid="context-metric-tokens"
                    className="mt-0.5 text-[15px] font-semibold text-ink tabular-nums"
                  >
                    {formatNumber(inspection.estimatedTokens)}
                  </p>
                  {inspection.tokenBudget ? (
                    <p className="text-[10.5px] text-ink-muted tabular-nums">
                      预算 {formatNumber(inspection.tokenBudget)} ({budgetPct}%)
                    </p>
                  ) : null}
                </div>
                <div>
                  <p className="text-[11px] text-ink-muted">发送字符</p>
                  <p
                    data-testid="context-metric-chars"
                    className="mt-0.5 text-[15px] font-semibold text-ink tabular-nums"
                  >
                    {formatNumber(inspection.totalChars)}
                  </p>
                  {savingsPct !== null && (
                    <p
                      data-testid="context-metric-savings"
                      className="text-[10.5px] text-status-online-ink tabular-nums"
                    >
                      较全量省 {savingsPct}%
                    </p>
                  )}
                </div>
                <div>
                  <p className="text-[11px] text-ink-muted">重复历史</p>
                  <p
                    data-testid="context-metric-dup-rate"
                    className="mt-0.5 text-[15px] font-semibold text-ink tabular-nums"
                  >
                    {dupPct}%
                  </p>
                  <p className="text-[10.5px] text-ink-muted tabular-nums">
                    {formatNumber(inspection.duplicateBytes)} B
                  </p>
                </div>
              </div>

              {/* Duplication ratio visual bar */}
              <div className="mt-2.5">
                <div className="mb-1 flex items-center justify-between text-[11px]">
                  <span className="text-ink-secondary">重复历史占比</span>
                  <span className={cn('rounded-full px-2 py-0.5 text-[10.5px] font-medium', dupStyle.badge)}>
                    {dupStyle.label}
                  </span>
                </div>
                <div
                  role="progressbar"
                  aria-label="重复历史占比"
                  aria-valuenow={dupPct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  data-testid="context-duplicate-bar"
                  className="h-1.5 w-full overflow-hidden rounded-full bg-sunken"
                >
                  <div
                    className={cn('h-full rounded-full transition-all', dupStyle.bar)}
                    style={{ width: `${dupPct}%` }}
                  />
                </div>
              </div>
            </section>

            {/* Cursor & Session Mode */}
            <section
              aria-label="会话游标与续接模式"
              data-testid="context-cursor-card"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-sunken/50 px-3 py-2 text-[11.5px]"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 rounded-full bg-surface px-2 py-0.5 font-medium text-ink shadow-hairline">
                  <Sparkles className="size-3 text-accent-600" aria-hidden />
                  {inspection.cursor.mode === 'stateful' ? '有状态续接' : '无状态按预算编译'}
                </span>
                <span className="text-ink-secondary tabular-nums">
                  游标 {inspection.cursor.cursorPosition} / {inspection.cursor.totalMessages}
                </span>
                {inspection.cursor.providerSessionId && (
                  <span className="font-mono text-[10.5px] text-ink-muted">
                    sid:{inspection.cursor.providerSessionId.slice(0, 10)}
                  </span>
                )}
              </div>
              {inspection.cursor.sessionRotated && (
                <span
                  data-testid="context-session-rotated"
                  className="inline-flex items-center gap-1 rounded-full bg-status-attention/12 px-2 py-0.5 text-[10.5px] font-medium text-status-attention-ink"
                >
                  <RefreshCw className="size-3" aria-hidden />
                  会话已轮换
                </span>
              )}
              {inspection.cursor.mode === 'stateless' &&
                inspection.cursor.prefixCacheHitRate !== undefined && (
                  <span className="text-[11px] text-status-online-ink tabular-nums">
                    前缀缓存命中 {clampPct(inspection.cursor.prefixCacheHitRate)}%
                  </span>
                )}
            </section>

            {/* Sensitivity Alerts */}
            {inspection.sensitivityAlerts.length > 0 && (
              <section aria-label="敏感内容提示" className="flex flex-col gap-1.5">
                {inspection.sensitivityAlerts.map((alert) => (
                  <div
                    key={alert.id}
                    role={alert.severity === 'blocked' ? 'alert' : 'status'}
                    data-testid={`context-sensitivity-${alert.id}`}
                    className={cn(
                      'flex items-start gap-2 rounded-xl border px-3 py-2 text-[12px]',
                      alert.severity === 'blocked'
                        ? 'border-status-error/25 bg-status-error/5 text-status-error-ink'
                        : 'border-status-attention/30 bg-status-attention/10 text-status-attention-ink'
                    )}
                  >
                    <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                    <div className="min-w-0 flex-1">
                      <p className="font-medium leading-4">{alert.message}</p>
                      <p className="mt-0.5 text-[11px] opacity-85">
                        {alert.redactionApplied ? '已自动脱敏处理' : '已拦截，未发送给模型'}
                        {alert.fieldHint ? ` · ${alert.fieldHint}` : ''}
                      </p>
                    </div>
                  </div>
                ))}
              </section>
            )}

            {/* Tabs */}
            <div
              role="tablist"
              aria-label="上下文明细视图"
              onKeyDown={handleTabKeyDown}
              className="grid grid-cols-3 gap-1 rounded-[11px] bg-hover p-0.5"
            >
              {(
                [
                  ['included', `已包含 (${inspection.includedItems.length})`],
                  ['excluded', `已排除 (${inspection.excludedItems.length})`],
                  ['payload', '实际负载']
                ] as const
              ).map(([key, label]) => {
                const active = tab === key
                return (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    data-testid={`context-tab-${key}`}
                    aria-selected={active}
                    tabIndex={active ? 0 : -1}
                    onClick={() => setTab(key)}
                    className={cn(
                      'press h-[30px] rounded-[9px] px-2 text-[12px] font-medium whitespace-nowrap transition-colors',
                      active
                        ? 'bg-surface text-ink shadow-float'
                        : 'text-ink-secondary hover:text-ink'
                    )}
                  >
                    {label}
                  </button>
                )
              })}
            </div>

            {/* Tab Panel: Included */}
            {tab === 'included' && (
              <div role="tabpanel" aria-label="已包含上下文项" className="flex flex-col gap-2">
                {inspection.includedItems.length === 0 ? (
                  <p className="rounded-xl border border-line bg-sunken/40 px-3 py-4 text-center text-[12px] text-ink-muted">
                    本轮未包含任何历史上下文项。
                  </p>
                ) : (
                  inspection.includedItems.map((item) => {
                    const expanded = expandedIds.has(item.id)
                    const canCorrect =
                      Boolean(onCorrectSummary) &&
                      (item.kind === 'summary' || item.kind === 'constraint' || item.kind === 'decision')
                    return (
                      <article
                        key={item.id}
                        data-testid={`context-included-${item.id}`}
                        className="rounded-xl border border-line bg-surface p-2.5 shadow-soft"
                      >
                        <div className="flex items-start gap-2">
                          <button
                            type="button"
                            aria-expanded={expanded}
                            data-testid={`context-included-toggle-${item.id}`}
                            onClick={() => toggleItem(item.id)}
                            className="mt-0.5 grid size-5 shrink-0 place-items-center rounded text-ink-muted hover:bg-hover hover:text-ink"
                          >
                            {expanded ? (
                              <ChevronDown className="size-3.5" aria-hidden />
                            ) : (
                              <ChevronRight className="size-3.5" aria-hidden />
                            )}
                          </button>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={cn(
                                  'rounded-full px-1.5 py-0.5 text-[10.5px] font-medium',
                                  ITEM_KIND_TONE[item.kind]
                                )}
                              >
                                {ITEM_KIND_LABEL[item.kind]}
                              </span>
                              {item.pinned && (
                                <span className="inline-flex items-center gap-0.5 text-[10.5px] font-medium text-status-attention-ink">
                                  <Pin className="size-3" aria-hidden />
                                  不可丢弃
                                </span>
                              )}
                              {item.summaryVersion !== undefined && (
                                <span className="font-mono text-[10.5px] text-ink-muted">
                                  v{item.summaryVersion}
                                </span>
                              )}
                              <span className="ml-auto text-[11px] text-ink-muted tabular-nums">
                                ~{formatNumber(item.estimatedTokens)} tok · {formatNumber(item.chars)} 字
                              </span>
                            </div>
                            <p className="mt-1 text-[12.5px] font-medium text-ink">
                              {item.title}
                              {item.author ? (
                                <span className="ml-1.5 font-normal text-ink-muted">· {item.author}</span>
                              ) : null}
                            </p>
                            {expanded && (
                              <div
                                data-testid={`context-included-body-${item.id}`}
                                className="mt-2 flex flex-col gap-2 rounded-lg bg-sunken px-2.5 py-2 text-[12px]"
                              >
                                <p className="whitespace-pre-wrap text-ink-secondary leading-5">
                                  {item.preview}
                                </p>
                                {(item.sourceMessageIds?.length || canCorrect) && (
                                  <div className="flex flex-wrap items-center gap-1.5 border-t border-line pt-1.5">
                                    {item.sourceMessageIds?.map((msgId) => (
                                      <button
                                        key={msgId}
                                        type="button"
                                        data-testid={`context-source-link-${msgId}`}
                                        onClick={() => onJumpToMessage?.(msgId)}
                                        className="press inline-flex items-center gap-1 rounded-full bg-surface px-2 py-0.5 font-mono text-[10.5px] text-accent-700 ring-1 ring-line hover:bg-accent-50"
                                      >
                                        <Link2 className="size-3" aria-hidden />
                                        #{msgId}
                                      </button>
                                    ))}
                                    {canCorrect && (
                                      <Button
                                        size="sm"
                                        variant="secondary"
                                        data-testid={`context-correct-${item.id}`}
                                        onClick={() => onCorrectSummary?.(item)}
                                        className="ml-auto h-6 px-2.5 text-[11px]"
                                      >
                                        人工纠偏
                                      </Button>
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      </article>
                    )
                  })
                )}
              </div>
            )}

            {/* Tab Panel: Excluded */}
            {tab === 'excluded' && (
              <div role="tabpanel" aria-label="已排除与过滤原因" className="flex flex-col gap-2">
                {inspection.excludedItems.length === 0 ? (
                  <p
                    data-testid="context-excluded-empty"
                    className="rounded-xl border border-line bg-sunken/40 px-3 py-4 text-center text-[12px] text-ink-muted"
                  >
                    本轮没有被权限过滤或预算裁剪的条目。
                  </p>
                ) : (
                  inspection.excludedItems.map((item) => (
                    <article
                      key={item.id}
                      data-testid={`context-excluded-${item.id}`}
                      className="rounded-xl border border-line bg-surface p-2.5 shadow-soft"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <EyeOff className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
                        <span
                          className={cn(
                            'rounded-full px-1.5 py-0.5 text-[10.5px] font-medium',
                            EXCLUDED_REASON_TONE[item.reason]
                          )}
                        >
                          {EXCLUDED_REASON_LABEL[item.reason]}
                        </span>
                        <span className="ml-auto text-[11px] text-status-online-ink tabular-nums">
                          节省 {formatNumber(item.charsSaved)} 字符
                        </span>
                      </div>
                      <p className="mt-1 text-[12.5px] font-medium text-ink">
                        {item.label}
                        {item.author ? (
                          <span className="ml-1.5 font-normal text-ink-muted">· {item.author}</span>
                        ) : null}
                      </p>
                      <p className="mt-0.5 text-[11.5px] leading-4 text-ink-secondary">{item.detail}</p>
                    </article>
                  ))
                )}
              </div>
            )}

            {/* Tab Panel: Raw Compiled Payload */}
            {tab === 'payload' && (
              <div role="tabpanel" aria-label="实际发送负载" className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-ink-secondary">
                    <FileCode2 className="size-3.5" aria-hidden />
                    最终发送给模型的脱敏文本
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    data-testid="context-copy-payload"
                    onClick={handleCopy}
                    className="h-6 px-2.5 text-[11px]"
                  >
                    {copied ? <Check className="size-3" aria-hidden /> : <Copy className="size-3" aria-hidden />}
                    {copied ? '已复制' : '复制负载'}
                  </Button>
                </div>
                <pre
                  data-testid="context-raw-payload"
                  className="max-h-80 overflow-auto rounded-xl border border-line bg-sunken p-3 font-mono text-[11.5px] leading-5 whitespace-pre-wrap text-ink-secondary"
                >
                  {inspection.compiledPrompt || '（空负载）'}
                </pre>
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  )
}
