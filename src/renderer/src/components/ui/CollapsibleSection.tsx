import {
  useId,
  useSyncExternalStore,
  type ReactNode
} from 'react'
import { ChevronRight } from 'lucide-react'
import { cn } from '@/lib/cn'

const STORAGE_KEY = 'botark.ui.collapsible.v1'

let stateVersion = 0
let stateCache: Record<string, boolean> | null = null
const listeners = new Set<() => void>()

function readPersistedMap(): Record<string, boolean> {
  if (stateCache) return stateCache
  if (typeof window === 'undefined' || !window.localStorage) {
    stateCache = {}
    return stateCache
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) {
      stateCache = {}
      return stateCache
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const normalized: Record<string, boolean> = {}
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'boolean') normalized[k] = v
      }
    }
    stateCache = normalized
  } catch {
    stateCache = {}
  }
  return stateCache
}

function writePersistedEntry(id: string, open: boolean): void {
  const next = { ...readPersistedMap(), [id]: open }
  stateCache = next
  stateVersion += 1
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
    } catch {
      /* ignore storage quota errors */
    }
  }
  for (const listener of listeners) listener()
}

export function getCollapsibleSectionOpen(id: string, defaultOpen: boolean): boolean {
  const map = readPersistedMap()
  return Object.prototype.hasOwnProperty.call(map, id) ? Boolean(map[id]) : defaultOpen
}

export function setCollapsibleSectionOpen(id: string, open: boolean): void {
  writePersistedEntry(id, open)
}

export function clearCollapsibleStateForTests(): void {
  stateCache = {}
  stateVersion += 1
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(STORAGE_KEY)
    } catch {
      /* ignore */
    }
  }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export interface CollapsibleSectionProps {
  /** Stable persistence key (e.g. `hub-server:<id>`, `settings:reading`, `collab:<id>`). */
  readonly id: string
  readonly title: ReactNode
  readonly subtitle?: ReactNode
  readonly leading?: ReactNode
  readonly badge?: ReactNode
  /**
   * Exception / degraded / offline / approval-needed summary that MUST stay visibly
   * rendered in the header even while collapsed (never silently hidden).
   */
  readonly exceptionSummary?: ReactNode
  /** Trailing action controls placed outside the toggle button (e.g. edit/test/menu buttons). */
  readonly headerActions?: ReactNode
  readonly defaultOpen?: boolean
  /** Optional controlled open state; when omitted, persists automatically by `id`. */
  readonly open?: boolean
  readonly onOpenChange?: (nextOpen: boolean) => void
  /** Visual emphasis for an active item (e.g. currently active Hub server). */
  readonly highlighted?: boolean
  /**
   * - `card`: bordered surface card (Hub servers, Settings sections)
   * - `subtle`: quiet sidebar group header (Bot groups, synced sections)
   * - `inline`: compact timeline strip (Collaboration details)
   */
  readonly variant?: 'card' | 'subtle' | 'inline'
  /** Keep body mounted when collapsed so view-only collapse never resets child state/connections. */
  readonly keepMounted?: boolean
  readonly testId?: string
  readonly className?: string
  readonly bodyClassName?: string
  readonly headerTestId?: string
  readonly dataAttributes?: Record<string, string | undefined>
  readonly children?: ReactNode
}

/**
 * Shared apple-feel collapsible section primitive (RHEA-677 Item 8):
 * - Consistent restrained expand/collapse motion with `motion-reduce:transition-none`
 * - Native button keyboard accessibility (`Enter` / `Space`, `aria-expanded`, `aria-controls`, `focus-visible`)
 * - Touch-friendly target sizing
 * - Persistent view state by `id` (pure UI state; never disconnects or resets underlying connections)
 * - Always keeps `exceptionSummary` visible when collapsed
 */
export function CollapsibleSection({
  id,
  title,
  subtitle,
  leading,
  badge,
  exceptionSummary,
  headerActions,
  defaultOpen = true,
  open: controlledOpen,
  onOpenChange,
  highlighted = false,
  variant = 'card',
  keepMounted = true,
  testId,
  className,
  bodyClassName,
  headerTestId,
  dataAttributes,
  children
}: CollapsibleSectionProps) {
  const version = useSyncExternalStore(
    subscribe,
    () => stateVersion,
    () => stateVersion
  )
  void version
  const reactId = useId()
  const panelId = `collapsible-panel-${reactId}`
  const isControlled = typeof controlledOpen === 'boolean'
  const isOpen = isControlled ? controlledOpen : getCollapsibleSectionOpen(id, defaultOpen)

  const handleToggle = () => {
    const next = !isOpen
    if (!isControlled) {
      writePersistedEntry(id, next)
    }
    onOpenChange?.(next)
  }

  const containerClass =
    variant === 'card'
      ? cn(
          'overflow-hidden rounded-2xl border bg-surface shadow-soft transition-colors',
          highlighted
            ? 'border-accent-400 ring-1 ring-accent-200 dark:border-accent-500/70 dark:ring-accent-500/25'
            : 'border-line',
          className
        )
      : variant === 'inline'
        ? cn(
            'rounded-xl border border-line/70 bg-surface/65 transition-colors',
            highlighted && 'border-accent-400/70',
            className
          )
        : cn('relative', className)

  const headerWrapperClass =
    variant === 'card'
      ? 'flex min-h-[44px] items-center gap-2 px-3.5 py-2'
      : variant === 'inline'
        ? 'flex min-h-[38px] items-center gap-2 px-2.5 py-1.5'
        : 'flex min-h-[32px] items-center gap-1'

  const triggerClass =
    variant === 'card'
      ? 'group/col flex min-h-[36px] min-w-0 flex-1 items-center gap-2.5 rounded-xl px-1 py-1 text-left transition-colors hover:bg-hover/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500'
      : variant === 'inline'
        ? 'group/col flex min-h-[32px] min-w-0 flex-1 items-center gap-2 rounded-lg px-1 py-0.5 text-left transition-colors hover:bg-hover/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500'
        : 'group/col flex min-h-[32px] min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-ink-muted transition-colors hover:bg-hover hover:text-ink-secondary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500'

  const shouldRenderBody = keepMounted || isOpen

  return (
    <section
      data-testid={testId ?? `collapsible-section-${id}`}
      data-collapsible-id={id}
      data-collapsible-open={isOpen ? 'true' : 'false'}
      data-collapsible-highlighted={highlighted ? 'true' : 'false'}
      className={containerClass}
      {...dataAttributes}
    >
      <div className={headerWrapperClass}>
        <button
          type="button"
          data-testid={headerTestId ?? `collapsible-toggle-${id}`}
          aria-expanded={isOpen}
          aria-controls={panelId}
          onClick={handleToggle}
          className={triggerClass}
        >
          <ChevronRight
            aria-hidden
            className={cn(
              'size-3.5 shrink-0 text-ink-muted transition-transform duration-200 ease-out motion-reduce:transition-none',
              isOpen && 'rotate-90'
            )}
          />
          {leading && <span className="shrink-0">{leading}</span>}
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span
                className={cn(
                  'min-w-0 max-w-full truncate',
                  variant === 'card'
                    ? 'text-[14px] font-semibold text-ink'
                    : variant === 'inline'
                      ? 'text-[12px] font-medium text-ink-secondary'
                      : 'text-[12px] font-medium tracking-tight'
                )}
              >
                {title}
              </span>
              {badge && <span className="inline-flex shrink-0 items-center gap-1">{badge}</span>}
            </span>
            {subtitle && (
              <span className="mt-0.5 block truncate text-[12px] text-ink-muted">{subtitle}</span>
            )}
          </span>
          {exceptionSummary && (
            <span
              data-testid={`collapsible-exception-${id}`}
              className="inline-flex shrink-0 items-center gap-1"
            >
              {exceptionSummary}
            </span>
          )}
        </button>

        {headerActions && (
          <div className="flex shrink-0 items-center gap-1">{headerActions}</div>
        )}
      </div>

      {shouldRenderBody && (
        <div
          id={panelId}
          role="region"
          aria-hidden={!isOpen}
          data-testid={`collapsible-body-${id}`}
          className={cn(
            'grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none',
            isOpen ? 'grid-rows-[1fr] opacity-100' : 'pointer-events-none grid-rows-[0fr] opacity-0'
          )}
        >
          <div className="min-h-0 overflow-hidden">
            <div
              className={cn(
                variant === 'card' && 'border-t border-line',
                variant === 'inline' && 'border-t border-line/70 px-3 py-2',
                bodyClassName
              )}
              hidden={!isOpen && !keepMounted}
            >
              {children}
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
