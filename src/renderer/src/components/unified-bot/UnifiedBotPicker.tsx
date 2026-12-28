import { useMemo, useState } from 'react'
import { Check, Search } from 'lucide-react'
import type { PlatformId } from '@adapters/types'
import {
  findDuplicateBotDisplayNames,
  matchesUnifiedBotSearch,
  normalizeBotNameForDisambiguation,
  providerDisplayLabel
} from '@/lib/botRouteMapping'
import { cn } from '@/lib/cn'
import { UnifiedBotRow, UnifiedBotSkeleton } from './UnifiedBotRow'

export interface UnifiedBotPickerOption {
  readonly id: string
  readonly routeKey?: string
  readonly displayName: string
  readonly platformId: PlatformId
  readonly shortAlias?: string
  readonly selectable: boolean
  readonly disabledReason?: string
  readonly exceptionTone?: 'warning' | 'error' | 'muted'
}

export interface UnifiedBotPickerProps {
  readonly options: readonly UnifiedBotPickerOption[]
  readonly mode: 'single' | 'multi'
  readonly selectedIds: readonly string[]
  readonly onChange: (nextIds: string[]) => void
  readonly maxSelected?: number
  readonly loading?: boolean
  readonly searchPlaceholder?: string
  readonly emptyText?: string
  readonly maxHeightClass?: string
  readonly testId?: string
}

/**
 * Shared Bot picker used across New Group Chat, `@` mentions, and Friend Collab targets.
 * - Zero `directoryLabel` concatenation (`RHEA-768 P1-5`).
 * - Matches strictly on `displayName + shortAlias + providerLabel`.
 * - Full keyboard navigation (`ArrowUp`/`ArrowDown`/`Enter`/`Space`) and touch-friendly rows.
 * - Unselectable items remain visible with one concise honest reason (never hides limits or loosens ACL).
 */
export function UnifiedBotPicker({
  options,
  mode,
  selectedIds,
  onChange,
  maxSelected,
  loading = false,
  searchPlaceholder = '搜索名称、别名或平台…',
  emptyText = '暂无可用 Bot',
  maxHeightClass = 'max-h-[260px]',
  testId
}: UnifiedBotPickerProps) {
  const [query, setQuery] = useState('')
  const [focusIndex, setFocusIndex] = useState(0)

  const duplicateNames = useMemo(
    () => findDuplicateBotDisplayNames(options.map((o) => o.displayName)),
    [options]
  )

  const filtered = useMemo(
    () =>
      options.filter((opt) =>
        matchesUnifiedBotSearch(
          {
            displayName: opt.displayName,
            shortAlias: opt.shortAlias,
            providerLabel: providerDisplayLabel(opt.platformId)
          },
          query
        )
      ),
    [options, query]
  )

  const toggle = (opt: UnifiedBotPickerOption) => {
    const isSelected = selectedIds.includes(opt.id)
    if (isSelected) {
      onChange(selectedIds.filter((id) => id !== opt.id))
      return
    }
    if (!opt.selectable) return
    if (mode === 'single') {
      onChange([opt.id])
      return
    }
    if (maxSelected && selectedIds.length >= maxSelected) return
    onChange([...selectedIds, opt.id])
  }

  return (
    <div
      data-testid={testId}
      className="flex flex-col overflow-hidden rounded-xl border border-line bg-canvas"
    >
      <div className="relative border-b border-line bg-surface/60 px-2.5 py-2">
        <Search className="pointer-events-none absolute top-1/2 left-5 size-3.5 -translate-y-1/2 text-ink-muted" />
        <input
          type="text"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setFocusIndex(0)
          }}
          onKeyDown={(e) => {
            if (!filtered.length) return
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setFocusIndex((prev) => Math.min(filtered.length - 1, prev + 1))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setFocusIndex((prev) => Math.max(0, prev - 1))
            } else if (e.key === 'Enter') {
              const target = filtered[focusIndex]
              if (target && (target.selectable || selectedIds.includes(target.id))) {
                e.preventDefault()
                toggle(target)
              }
            }
          }}
          aria-label={searchPlaceholder}
          placeholder={searchPlaceholder}
          className="h-8 w-full rounded-lg border border-line bg-canvas pr-3 pl-7 text-[12.5px] text-ink outline-none placeholder:text-ink-muted focus:border-accent-500"
        />
      </div>

      <div
        role="listbox"
        aria-multiselectable={mode === 'multi'}
        className={cn('divide-y divide-line/60 overflow-y-auto p-1.5', maxHeightClass)}
      >
        {loading ? (
          <UnifiedBotSkeleton rows={3} />
        ) : filtered.length === 0 ? (
          <p className="px-3 py-6 text-center text-[12px] text-ink-muted">{emptyText}</p>
        ) : (
          filtered.map((opt, idx) => {
            const orderIdx = selectedIds.indexOf(opt.id)
            const isSelected = orderIdx >= 0
            const limitReached =
              !isSelected && mode === 'multi' && Boolean(maxSelected && selectedIds.length >= maxSelected)
            const isDisabled = !isSelected && (!opt.selectable || limitReached)
            const isDup = duplicateNames.has(normalizeBotNameForDisambiguation(opt.displayName))
            return (
              <div key={opt.id} className="py-0.5 first:pt-0 last:pb-0">
                <UnifiedBotRow
                  id={opt.id}
                  routeKey={opt.routeKey}
                  displayName={opt.displayName}
                  platformId={opt.platformId}
                  seed={opt.routeKey ?? opt.id}
                  shortAlias={opt.shortAlias}
                  showAlias={isDup}
                  exceptionReason={
                    !opt.selectable
                      ? opt.disabledReason
                      : limitReached
                        ? `最多选 ${maxSelected} 位`
                        : undefined
                  }
                  exceptionTone={!opt.selectable ? (opt.exceptionTone ?? 'muted') : 'muted'}
                  selected={isSelected || idx === focusIndex}
                  disabled={isDisabled}
                  role={mode === 'multi' ? 'checkbox' : 'option'}
                  ariaChecked={mode === 'multi' ? isSelected : undefined}
                  ariaSelected={mode === 'single' ? isSelected : undefined}
                  onClick={() => toggle(opt)}
                  testId={`picker-bot-${opt.id}`}
                  trailing={
                    mode === 'multi' ? (
                      isSelected ? (
                        <span className="grid size-5 place-items-center rounded-full bg-ink text-[10.5px] font-semibold text-canvas tabular-nums">
                          {orderIdx + 1}
                        </span>
                      ) : (
                        <span
                          className={cn(
                            'size-4.5 rounded-full border',
                            isDisabled ? 'border-line' : 'border-line-strong'
                          )}
                        />
                      )
                    ) : isSelected ? (
                      <Check className="size-4 text-accent-600" aria-hidden />
                    ) : null
                  }
                />
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
