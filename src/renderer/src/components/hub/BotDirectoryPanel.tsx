import { useMemo, useState } from 'react'
import {
  AlertCircle,
  Bot,
  Cloud,
  Laptop,
  MessageSquare,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  Users,
  WifiOff,
  X
} from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { TextInput } from '@/components/ui/Field'
import { StatusBadge } from '@/components/ui/Status'
import { cn } from '@/lib/cn'
import type {
  BotCallableScope,
  BotCapabilityTag,
  BotDirectoryEntry,
  BotDirectoryGroup
} from './types'

export interface BotDirectoryPanelProps {
  entries: readonly BotDirectoryEntry[]
  groups?: readonly BotDirectoryGroup[]
  loading?: boolean
  error?: string | null
  initialSearch?: string
  initialGroupId?: string
  initialCapability?: BotCapabilityTag | 'all'
  onToggleEnabled?: (botId: string, enabled: boolean) => void
  onChangeCallableScope?: (botId: string, scope: BotCallableScope) => void
  onSelectBot?: (entry: BotDirectoryEntry) => void
  onDelegateToBot?: (entry: BotDirectoryEntry) => void
  onRetryLoad?: () => void
  className?: string
}

const CAPABILITY_OPTIONS: readonly { id: BotCapabilityTag; label: string }[] = [
  { id: 'search', label: '检索' },
  { id: 'design', label: '设计' },
  { id: 'coding', label: '编码' },
  { id: 'analysis', label: '分析' },
  { id: 'execution', label: '执行' },
  { id: 'reasoning', label: '推理' },
  { id: 'writing', label: '写作' },
  { id: 'multimodal', label: '多模态' },
  { id: 'planning', label: '规划' }
]

export const CAPABILITY_LABEL: Record<BotCapabilityTag, string> = {
  search: '检索',
  design: '设计',
  coding: '编码',
  analysis: '分析',
  execution: '执行',
  reasoning: '推理',
  writing: '写作',
  multimodal: '多模态',
  planning: '规划'
}

const SCOPE_OPTIONS: readonly { value: BotCallableScope; label: string; hint: string }[] = [
  { value: 'none', label: '仅本人私聊', hint: '对其他 Bot 不可见，不可委派' },
  { value: 'ask', label: '每次询问审批', hint: '跨 Bot 委派前必须经你确认' },
  { value: 'allowlist', label: '仅白名单好友', hint: '仅允许指定好友 Bot 发起咨询' },
  { value: 'authorized', label: '所有受权好友', hint: '允许通讯录内已授权好友咨询' }
]

/** Returns true when a bot requires a local desktop bridge node that is currently offline. */
export function isDesktopLocalBotOffline(entry: BotDirectoryEntry): boolean {
  return entry.targetLocality === 'desktop_local' && entry.desktopNodeStatus === 'offline'
}

function botMonogram(name: string, emoji?: string): string {
  if (emoji && emoji.trim()) return emoji.trim()
  const clean = name.trim()
  if (!clean) return 'B'
  return clean.slice(0, 2).toUpperCase()
}

/**
 * Authorized Bot friends directory with group/capability filtering, explicit
 * duplicate-name account disambiguation, desktop-offline local degradation,
 * enable/disable toggle, and callable scope authorization.
 */
export function BotDirectoryPanel({
  entries,
  groups,
  loading = false,
  error = null,
  initialSearch = '',
  initialGroupId = 'all',
  initialCapability = 'all',
  onToggleEnabled,
  onChangeCallableScope,
  onSelectBot,
  onDelegateToBot,
  onRetryLoad,
  className
}: BotDirectoryPanelProps) {
  const [search, setSearch] = useState(initialSearch)
  const [groupId, setGroupId] = useState(initialGroupId)
  const [capability, setCapability] = useState<BotCapabilityTag | 'all'>(initialCapability)

  const resolvedGroups = useMemo<readonly BotDirectoryGroup[]>(() => {
    if (groups && groups.length > 0) return groups
    const map = new Map<string, string>()
    for (const entry of entries) {
      if (!map.has(entry.groupId)) map.set(entry.groupId, entry.groupName)
    }
    return Array.from(map, ([id, name]) => ({ id, name }))
  }, [entries, groups])

  /** Track normalized names that appear on multiple accounts so cards highlight disambiguation. */
  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>()
    for (const entry of entries) {
      const key = entry.name.trim().toLowerCase()
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    const dups = new Set<string>()
    for (const [key, count] of counts) {
      if (count > 1) dups.add(key)
    }
    return dups
  }, [entries])

  const offlineDesktopLocalCount = useMemo(
    () => entries.filter((entry) => isDesktopLocalBotOffline(entry)).length,
    [entries]
  )

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return entries.filter((entry) => {
      if (groupId !== 'all' && entry.groupId !== groupId) return false
      if (capability !== 'all' && !entry.capabilities.includes(capability)) return false
      if (!q) return true
      const haystack = [
        entry.name,
        entry.botId,
        entry.platformName,
        entry.accountLabel,
        entry.accountHandle,
        entry.model ?? '',
        entry.groupName,
        entry.ownerDeviceId ?? '',
        entry.description ?? ''
      ]
        .join(' ')
        .toLowerCase()
      return haystack.includes(q)
    })
  }, [entries, groupId, capability, search])

  const hasActiveFilters = search.trim() !== '' || groupId !== 'all' || capability !== 'all'

  const resetFilters = () => {
    setSearch('')
    setGroupId('all')
    setCapability('all')
  }

  return (
    <section
      aria-label="Bot 好友通讯录"
      data-testid="bot-directory-panel"
      className={cn('flex h-full w-full flex-col bg-main text-ink', className)}
    >
      {/* Header */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-accent-50 text-accent-700">
            <Users className="size-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-[15px] font-semibold tracking-tight text-ink">
                Bot 好友通讯录
              </h2>
              <span
                data-testid="directory-count"
                className="rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-ink-secondary tabular-nums"
              >
                {filtered.length} / {entries.length}
              </span>
            </div>
            <p className="truncate text-[11.5px] text-ink-muted">
              仅展示你已授权的好友与账户，未授权 Bot 不可被其他智能体枚举。
            </p>
          </div>
        </div>
      </header>

      {/* Filters Toolbar */}
      <div className="flex shrink-0 flex-col gap-2.5 border-b border-line bg-canvas/50 px-4 py-3">
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-3 size-3.5 text-ink-muted" aria-hidden />
          <TextInput
            type="search"
            value={search}
            aria-label="搜索 Bot 好友"
            data-testid="directory-search"
            placeholder="搜索名称、平台、账户句柄、模型、设备或 Bot ID…"
            onChange={(event) => setSearch(event.target.value)}
            className="h-8 pl-8 pr-8 text-[12.5px]"
          />
          {search && (
            <button
              type="button"
              aria-label="清除搜索"
              data-testid="directory-search-clear"
              onClick={() => setSearch('')}
              className="press-icon absolute right-2 grid size-5 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          )}
        </div>

        {/* Group filter */}
        {resolvedGroups.length > 0 && (
          <div role="group" aria-label="按分组筛选" className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-pressed={groupId === 'all'}
              data-testid="directory-group-all"
              onClick={() => setGroupId('all')}
              className={cn(
                'press h-6 rounded-full px-2.5 text-[11.5px] font-medium transition-colors',
                groupId === 'all'
                  ? 'bg-accent-600 text-white'
                  : 'bg-surface text-ink-secondary ring-1 ring-line hover:bg-hover hover:text-ink'
              )}
            >
              全部分组
            </button>
            {resolvedGroups.map((group) => {
              const active = groupId === group.id
              return (
                <button
                  key={group.id}
                  type="button"
                  aria-pressed={active}
                  data-testid={`directory-group-${group.id}`}
                  onClick={() => setGroupId(group.id)}
                  className={cn(
                    'press h-6 rounded-full px-2.5 text-[11.5px] font-medium transition-colors',
                    active
                      ? 'bg-accent-600 text-white'
                      : 'bg-surface text-ink-secondary ring-1 ring-line hover:bg-hover hover:text-ink'
                  )}
                >
                  {group.name}
                </button>
              )
            })}
          </div>
        )}

        {/* Capability filter */}
        <div role="group" aria-label="按能力标签筛选" className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            aria-pressed={capability === 'all'}
            data-testid="directory-cap-all"
            onClick={() => setCapability('all')}
            className={cn(
              'press h-6 rounded-full px-2.5 text-[11.5px] font-medium transition-colors',
              capability === 'all'
                ? 'bg-ink text-main'
                : 'bg-hover text-ink-secondary hover:bg-active hover:text-ink'
            )}
          >
            全部能力
          </button>
          {CAPABILITY_OPTIONS.map((cap) => {
            const active = capability === cap.id
            return (
              <button
                key={cap.id}
                type="button"
                aria-pressed={active}
                data-testid={`directory-cap-${cap.id}`}
                onClick={() => setCapability(active ? 'all' : cap.id)}
                className={cn(
                  'press h-6 rounded-full px-2.5 text-[11.5px] font-medium transition-colors',
                  active
                    ? 'bg-ink text-main'
                    : 'bg-hover text-ink-secondary hover:bg-active hover:text-ink'
                )}
              >
                {cap.label}
              </button>
            )
          })}
        </div>
      </div>

      {/* Content */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {offlineDesktopLocalCount > 0 && !error && !loading && (
          <div
            role="status"
            data-testid="directory-desktop-offline-banner"
            className="mb-3 flex items-start gap-2 rounded-xl border border-status-attention/30 bg-status-attention/10 px-3 py-2 text-[12px] text-status-attention-ink"
          >
            <WifiOff className="mt-0.5 size-4 shrink-0" aria-hidden />
            <p className="min-w-0 flex-1 leading-4">
              当前有 {offlineDesktopLocalCount} 个桌面本地节点 Bot 处于离线降级态（本地能力暂不可用）；云端受权 Bot 仍可正常访问与委派。
            </p>
          </div>
        )}

        {error ? (
          <div
            role="alert"
            data-testid="directory-error-state"
            className="flex flex-col items-center justify-center rounded-2xl border border-status-error/25 bg-status-error/5 px-5 py-8 text-center"
          >
            <AlertCircle className="mb-2 size-6 text-status-error-ink" aria-hidden />
            <p className="text-[13px] font-medium text-status-error-ink">{error}</p>
            {onRetryLoad && (
              <Button
                size="sm"
                variant="secondary"
                data-testid="directory-retry-btn"
                onClick={onRetryLoad}
                className="mt-3"
              >
                <RotateCcw className="size-3.5" aria-hidden />
                重新加载
              </Button>
            )}
          </div>
        ) : loading ? (
          <div
            role="status"
            data-testid="directory-loading-state"
            className="rounded-2xl border border-line bg-sunken/40 px-5 py-8 text-center text-[12.5px] text-ink-muted"
          >
            正在加载受权 Bot 通讯录…
          </div>
        ) : entries.length === 0 ? (
          <div
            data-testid="directory-empty-state"
            className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-line-strong bg-sunken/40 px-5 py-10 text-center"
          >
            <Bot className="mb-2.5 size-6 text-ink-muted" aria-hidden />
            <p className="text-[13px] font-medium text-ink">尚未添加任何 Bot 好友</p>
            <p className="mt-1 text-[12px] text-ink-muted">
              接入 Dot、Grok、Muse 或 Gemini 等智能体后，可在此统一管理分组、能力与跨 Bot 委派权限。
            </p>
          </div>
        ) : filtered.length === 0 ? (
          <div
            data-testid="directory-filtered-empty"
            className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-line-strong bg-sunken/40 px-5 py-8 text-center"
          >
            <p className="text-[13px] font-medium text-ink">没有匹配的 Bot 好友</p>
            <p className="mt-1 text-[12px] text-ink-muted">尝试调整搜索关键词、分组或能力标签。</p>
            {hasActiveFilters && (
              <Button
                size="sm"
                variant="secondary"
                data-testid="directory-reset-filters"
                onClick={resetFilters}
                className="mt-3"
              >
                重置筛选
              </Button>
            )}
          </div>
        ) : (
          <ul className="grid grid-cols-1 gap-3 lg:grid-cols-2" aria-label="Bot 好友列表">
            {filtered.map((entry) => {
              const isDuplicateName = duplicateNames.has(entry.name.trim().toLowerCase())
              const desktopLocalOffline = isDesktopLocalBotOffline(entry)
              const locality = entry.targetLocality ?? 'cloud'
              const canDelegate =
                entry.enabled &&
                entry.acceptsDelegation &&
                entry.callableScope !== 'none' &&
                !desktopLocalOffline

              return (
                <li
                  key={entry.botId}
                  data-testid={`directory-card-${entry.botId}`}
                  className={cn(
                    'flex flex-col gap-3 rounded-2xl border bg-surface p-3.5 shadow-soft transition-colors',
                    desktopLocalOffline
                      ? 'border-status-attention/35'
                      : entry.enabled
                        ? 'border-line'
                        : 'border-line/70 opacity-75'
                  )}
                >
                  {/* Identity header */}
                  <div className="flex items-start gap-2.5">
                    {entry.avatar ? (
                      <img
                        src={entry.avatar}
                        alt=""
                        aria-hidden
                        className="size-9 shrink-0 rounded-full object-cover ring-1 ring-line"
                      />
                    ) : (
                      <span
                        aria-hidden
                        className="grid size-9 shrink-0 place-items-center rounded-full bg-sunken text-[13px] font-semibold text-ink ring-1 ring-line"
                      >
                        {botMonogram(entry.name, entry.emoji)}
                      </span>
                    )}

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h3 className="truncate text-[14px] font-semibold text-ink">{entry.name}</h3>
                        <StatusBadge status={desktopLocalOffline ? 'offline' : entry.status} />
                        {isDuplicateName && (
                          <span
                            data-testid={`directory-disambiguate-${entry.botId}`}
                            className="rounded-full bg-status-attention/12 px-2 py-0.5 text-[10.5px] font-medium text-status-attention-ink"
                          >
                            同名账号 · {entry.accountLabel}
                          </span>
                        )}
                      </div>

                      {/* Account, platform, model, stable botId */}
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-ink-secondary">
                        <span className="font-medium text-ink">{entry.platformName}</span>
                        <span aria-hidden className="text-ink-faint">·</span>
                        <span
                          data-testid={`directory-account-${entry.botId}`}
                          className="font-mono text-[11px] text-ink-secondary"
                        >
                          {entry.accountLabel} ({entry.accountHandle})
                        </span>
                        {entry.model && (
                          <>
                            <span aria-hidden className="text-ink-faint">·</span>
                            <span className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[10.5px] text-ink-muted">
                              {entry.model}
                            </span>
                          </>
                        )}
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-2 text-[10.5px] text-ink-muted">
                        <span className="font-mono">ID: {entry.botId}</span>
                        <span>分组: {entry.groupName}</span>
                        <span
                          data-testid={`directory-locality-${entry.botId}`}
                          className="inline-flex items-center gap-1"
                        >
                          {locality === 'desktop_local' ? (
                            <Laptop className="size-3 text-ink-secondary" aria-hidden />
                          ) : (
                            <Cloud className="size-3 text-accent-600" aria-hidden />
                          )}
                          {locality === 'desktop_local'
                            ? `桌面本地${entry.ownerDeviceId ? ` (${entry.ownerDeviceId})` : ''}`
                            : '云端可用'}
                        </span>
                        {entry.supportsMcpNative !== undefined && (
                          <span className="inline-flex items-center gap-1">
                            <ShieldCheck className="size-3 text-accent-600" aria-hidden />
                            {entry.supportsMcpNative ? '原生 MCP' : 'Hub 显式桥接'}
                          </span>
                        )}
                      </div>
                    </div>

                    <SwitchPill
                      size="sm"
                      checked={entry.enabled}
                      aria-label={`启用或停用 ${entry.name} (${entry.accountHandle})`}
                      onCheckedChange={(checked) => onToggleEnabled?.(entry.botId, checked)}
                    />
                  </div>

                  {/* Desktop Offline Degradation Notice (§7.2) */}
                  {desktopLocalOffline && (
                    <div
                      role="status"
                      data-testid={`directory-desktop-offline-${entry.botId}`}
                      className="flex items-start gap-2 rounded-xl border border-status-attention/30 bg-status-attention/10 px-2.5 py-2 text-[11.5px] text-status-attention-ink"
                    >
                      <WifiOff className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                      <div className="min-w-0 flex-1">
                        <p className="font-medium leading-4">桌面离线 · 本地能力暂不可用</p>
                        <p className="mt-0.5 text-[11px] opacity-85">
                          {entry.ownerDeviceId ? `设备 ${entry.ownerDeviceId} 已断开连接，` : ''}
                          可等待桌面节点恢复或改选云端受权 Bot。
                        </p>
                      </div>
                    </div>
                  )}

                  {entry.description && (
                    <p className="line-clamp-2 text-[12px] leading-4 text-ink-secondary">
                      {entry.description}
                    </p>
                  )}

                  {/* Capabilities */}
                  {entry.capabilities.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1" aria-label="能力标签">
                      {entry.capabilities.map((cap) => (
                        <span
                          key={cap}
                          className="rounded-full bg-sunken px-2 py-0.5 text-[11px] font-medium text-ink-secondary"
                        >
                          {CAPABILITY_LABEL[cap]}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Scope authorization & actions */}
                  <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
                    <label className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-ink-secondary">
                      <span className="shrink-0">可调用范围</span>
                      <select
                        aria-label={`${entry.name} (${entry.accountHandle}) 可调用范围`}
                        data-testid={`directory-scope-${entry.botId}`}
                        disabled={!entry.enabled}
                        value={entry.callableScope}
                        onChange={(event) =>
                          onChangeCallableScope?.(
                            entry.botId,
                            event.target.value as BotCallableScope
                          )
                        }
                        className="h-7 rounded-lg border border-line-strong bg-main px-2 text-[11.5px] text-ink outline-none focus:border-accent-400 disabled:opacity-45"
                      >
                        {SCOPE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                            {opt.value === 'allowlist' && entry.allowedCallerCount !== undefined
                              ? ` (${entry.allowedCallerCount})`
                              : ''}
                          </option>
                        ))}
                      </select>
                    </label>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {onSelectBot && (
                        <Button
                          size="sm"
                          variant="ghost"
                          data-testid={`directory-open-${entry.botId}`}
                          onClick={() => onSelectBot(entry)}
                          className="h-7 px-2.5 text-[11.5px]"
                        >
                          <MessageSquare className="size-3.5" aria-hidden />
                          私聊
                        </Button>
                      )}
                      {onDelegateToBot && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={!canDelegate}
                          title={
                            desktopLocalOffline
                              ? '桌面离线 · 本地能力暂不可用'
                              : undefined
                          }
                          data-testid={`directory-delegate-${entry.botId}`}
                          onClick={() => onDelegateToBot(entry)}
                          className="h-7 px-2.5 text-[11.5px]"
                        >
                          <Send className="size-3.5" aria-hidden />
                          {desktopLocalOffline ? '节点离线' : '发起委派'}
                        </Button>
                      )}
                    </div>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </section>
  )
}

/** Shared Hub picker. The stable route key stays separate from the display name. */
export function WorkspaceBotSearch({ value, onChange }: { value: string; onChange: (q: string) => void }) {
  return <input type="search" aria-label="搜索工作区 Bot" placeholder="搜索名称、别名或平台…"
    value={value} onChange={event => onChange(event.target.value)}
    className="w-full rounded-lg border border-line bg-main p-2 text-xs" />
}
