import {
  useCallback,
  useEffect,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode
} from 'react'
import {
  ArrowDown,
  BookOpen,
  Check,
  Copy,
  CornerDownRight,
  CornerUpLeft,
  Edit3,
  Info,
  Link2,
  MoreHorizontal,
  Share2,
  Trash2,
  X
} from 'lucide-react'
import type { BotRouteTuple } from '@shared/richMessage'
import { cn } from '@/lib/cn'
import { desktopCopy, useDesktopLocale } from '@/lib/desktopCopy'
import { readingFontSizeClass, type ReadingFontSize } from '@/lib/longMessageReading'

export interface MessageActionCapabilities {
  readonly canCopy?: boolean
  readonly canCopyLink?: boolean
  readonly copyLinkDisabled?: boolean
  readonly copyLinkDisabledReason?: string
  readonly canQuote?: boolean
  readonly canEdit?: boolean
  readonly canDelete?: boolean
  readonly deleteLabel?: string
  readonly canOpenCanvas?: boolean
  readonly canShare?: boolean
  readonly canInspect?: boolean
}

export interface MessageDetailPayload {
  readonly messageId: string
  readonly authorLabel: string
  readonly isBotMessage: boolean
  readonly createdAtMs: number
  readonly seq?: number
  readonly version?: number
  readonly platformLabel?: string
  readonly accountAlias?: string
  readonly sourceLabel?: string
  readonly route?: BotRouteTuple | null
}

export interface MessageContextMenuState<T = unknown> {
  readonly x: number
  readonly y: number
  readonly payload: T
}

/**
 * Clamps a floating context menu position inside the viewport using four-quadrant
 * fallback so desktop right-click and 390px mobile long-press menus never clip.
 */
export function clampContextMenuPosition(
  rawX: number,
  rawY: number,
  menuWidth = 204,
  menuHeight = 256
): { readonly x: number; readonly y: number } {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800
  const pad = 10
  const x =
    rawX + menuWidth + pad > vw
      ? Math.max(pad, Math.min(rawX - menuWidth, vw - menuWidth - pad))
      : Math.max(pad, rawX)
  const y =
    rawY + menuHeight + pad > vh
      ? Math.max(pad, Math.min(rawY - menuHeight, vh - menuHeight - pad))
      : Math.max(pad, rawY)
  return { x, y }
}

/**
 * Shared 480ms touch / pen long-press detector with 10px scroll-drag cancel.
 * Works identically across local desktop/mobile WebView and Hub chat timelines.
 */
export function useMessageLongPress<T>(
  onTrigger: (payload: T, x: number, y: number) => void,
  delayMs = 480
) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const originRef = useRef<{ x: number; y: number } | null>(null)
  const onTriggerRef = useRef(onTrigger)
  onTriggerRef.current = onTrigger

  const clearLongPress = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    originRef.current = null
  }, [])

  useEffect(() => clearLongPress, [clearLongPress])

  const handlePointerDown = useCallback(
    (e: ReactPointerEvent, payload: T) => {
      if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return
      clearLongPress()
      if (typeof Element !== "undefined" && e.target instanceof Element && e.target.closest("[data-quote-source-message-id]")) return
      const startX = e.clientX
      const startY = e.clientY
      originRef.current = { x: startX, y: startY }
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        originRef.current = null
        if (window.getSelection?.()?.isCollapsed === false) return
        onTriggerRef.current(payload, startX, startY)
      }, delayMs)
    },
    [clearLongPress, delayMs]
  )

  const handlePointerMove = useCallback(
    (e: ReactPointerEvent) => {
      if (!originRef.current) return
      const dx = Math.abs(e.clientX - originRef.current.x)
      const dy = Math.abs(e.clientY - originRef.current.y)
      if (dx > 10 || dy > 10) clearLongPress()
    },
    [clearLongPress]
  )

  return {
    clearLongPress,
    handlePointerDown,
    handlePointerMove
  }
}

export function UnifiedQuoteBlock({
  preview,
  mine = false,
  onJump,
  testId,
  className
}: {
  readonly preview: string
  readonly mine?: boolean
  readonly onJump?: () => void
  readonly testId?: string
  readonly className?: string
}) {
  useDesktopLocale()
  const content = (
    <>
      <CornerDownRight className="mt-0.5 size-3 shrink-0 text-accent-600" aria-hidden />
      <span className="max-h-24 min-w-0 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
        {preview}
      </span>
    </>
  )

  const baseCls = cn(
    'mb-1.5 flex w-full max-w-full items-start gap-1.5 rounded-lg px-2.5 py-1 text-left text-[11.5px] text-ink-secondary',
    mine
      ? 'bg-black/[0.05] dark:bg-white/[0.08]'
      : 'bg-sunken/80',
    onJump && 'transition-colors hover:opacity-85 cursor-pointer',
    className
  )

  if (onJump) {
    return (
      <button type="button" data-testid={testId} onClick={onJump} className={baseCls}>
        {content}
      </button>
    )
  }

  return (
    <div data-testid={testId} className={baseCls}>
      {content}
    </div>
  )
}

export function UnifiedMessageBubbleFrame({
  mine,
  fontSize,
  delivery,
  testId,
  onContextMenu,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  className,
  children
}: {
  readonly mine: boolean
  readonly fontSize?: ReadingFontSize
  readonly delivery?: 'sending' | 'accepted' | 'sent' | 'failed' | 'no-reply' | 'superseded'
  readonly testId?: string
  readonly onContextMenu?: (e: ReactMouseEvent<HTMLDivElement>) => void
  readonly onPointerDown?: (e: ReactPointerEvent<HTMLDivElement>) => void
  readonly onPointerMove?: (e: ReactPointerEvent<HTMLDivElement>) => void
  readonly onPointerUp?: (e: ReactPointerEvent<HTMLDivElement>) => void
  readonly onPointerCancel?: (e: ReactPointerEvent<HTMLDivElement>) => void
  readonly className?: string
  readonly children: ReactNode
}) {
  return (
    <div
      data-testid={testId ?? (mine ? 'msg-bubble-user' : 'msg-bubble-bot')}
      data-unified-bubble="true"
      onContextMenu={onContextMenu}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      className={cn(
        'min-w-0 max-w-[85%] rounded-2xl px-3.5 py-2.5 text-[13.5px] leading-relaxed shadow-soft sm:max-w-[74%]',
        mine
          ? 'rounded-tr-sm border border-line/60 bg-[#f2f3f5] text-ink dark:border-white/10 dark:bg-[#2a2d35]'
          : 'rounded-tl-sm border border-line bg-surface text-ink',
        !mine && fontSize && readingFontSizeClass(fontSize),
        delivery === 'sending' && 'opacity-70',
        delivery === 'failed' && 'border-status-error/30 bg-status-error/10 text-ink ring-1 ring-status-error/30',
        className
      )}
    >
      {children}
    </div>
  )
}

export interface MessageActionBarProps {
  readonly messageId: string
  readonly mine: boolean
  readonly timestampLabel: string
  readonly timestampIso?: string
  readonly edited?: boolean
  readonly scheduledLabel?: string
  readonly scheduledTitle?: string
  readonly accountBadge?: string
  readonly accountBadgeTitle?: string
  readonly alwaysVisible?: boolean
  readonly copied?: boolean
  readonly capabilities: MessageActionCapabilities
  readonly deliverySlot?: ReactNode
  readonly reactions?: readonly {
    readonly emoji: string
    readonly active?: boolean
    readonly onClick: () => void
  }[]
  readonly onQuote?: () => void
  readonly onCopy?: () => void
  readonly onOpenMoreMenu?: (anchorX: number, anchorY: number) => void
  readonly className?: string
}

/**
 * Canonical restrained hover/focus message action bar shared across Local and Hub
 * chat surfaces. Secondary actions (Edit / Delete / Canvas / Share / Inspect) live
 * inside the unified MessageContextMenu triggered by right-click, long-press, or "...".
 */
export function MessageActionBar({
  messageId,
  mine,
  timestampLabel,
  timestampIso,
  edited = false,
  scheduledLabel,
  scheduledTitle,
  accountBadge,
  accountBadgeTitle,
  alwaysVisible = false,
  copied = false,
  capabilities,
  deliverySlot,
  reactions,
  onQuote,
  onCopy,
  onOpenMoreMenu,
  className
}: MessageActionBarProps) {
  useDesktopLocale()
  const showMore = Boolean(
    onOpenMoreMenu &&
      (capabilities.canEdit ||
        capabilities.canDelete ||
        capabilities.canOpenCanvas ||
        capabilities.canShare ||
        capabilities.canInspect ||
        capabilities.canCopy ||
        capabilities.canCopyLink ||
        capabilities.canQuote)
  )

  return (
    <div
      data-testid={`msg-hover-bar-${messageId}`}
      data-unified-action-bar="true"
      className={cn(
        'mt-0.5 flex min-h-5 max-w-full flex-wrap items-center gap-x-1 gap-y-0.5 px-1 text-[11px] leading-4 text-ink-muted transition-opacity duration-150 motion-reduce:transition-none',
        mine && 'max-w-[85%] justify-end',
        alwaysVisible || copied
          ? 'opacity-100'
          : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100',
        className
      )}
    >
      {scheduledLabel && (
        <span
          className="mr-0.5 shrink-0 whitespace-nowrap rounded-full bg-sunken px-1.5 py-0.5 text-[10.5px] text-ink-secondary"
          title={scheduledTitle}
        >
          {scheduledLabel}
        </span>
      )}
      {accountBadge && (
        <>
          <span
            className="shrink-0 whitespace-nowrap text-ink-secondary"
            title={accountBadgeTitle}
          >
            {accountBadge}
          </span>
          <span className="shrink-0" aria-hidden>
            ·
          </span>
        </>
      )}
      <time
        dateTime={timestampIso}
        data-testid="msg-timestamp"
        className="pr-1 shrink-0 whitespace-nowrap text-[10.5px] tabular-nums text-ink-faint"
      >
        {timestampLabel}
        {edited ? desktopCopy(' · 已编辑', ' · edited') : ''}
      </time>

      {capabilities.canQuote && onQuote && (
        <button
          type="button"
          onClick={onQuote}
          title={desktopCopy('引用此消息回复', 'Quote this message in a reply')}
          className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40"
        >
          <CornerUpLeft className="size-3 shrink-0" aria-hidden />
          <span>{desktopCopy('引用', 'Quote')}</span>
        </button>
      )}

      {capabilities.canCopy && onCopy && (
        <button
          type="button"
          onClick={onCopy}
          title={desktopCopy('复制消息', 'Copy message')}
          className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40"
        >
          {copied ? (
            <Check className="size-3 shrink-0 text-status-online" aria-hidden />
          ) : (
            <Copy className="size-3 shrink-0" aria-hidden />
          )}
          <span>{copied ? desktopCopy('已复制', 'Copied') : desktopCopy('复制', 'Copy')}</span>
        </button>
      )}

      {reactions && reactions.length > 0 && (
        <div className="inline-flex items-center gap-0.5">
          {reactions.map((item) => (
            <button
              key={item.emoji}
              type="button"
              onClick={item.onClick}
              title={desktopCopy('回应 {0}', 'React with {0}', [item.emoji])}
              className={cn(
                'rounded px-1 py-0.5 text-[11px] hover:bg-hover',
                item.active && 'bg-accent-50 ring-1 ring-accent-500/40'
              )}
            >
              {item.emoji}
            </button>
          ))}
        </div>
      )}

      {showMore && onOpenMoreMenu && (
        <button
          type="button"
          aria-label={desktopCopy('更多消息操作', 'More message actions')}
          data-testid={`msg-more-btn-${messageId}`}
          onClick={(e) => {
            e.stopPropagation()
            const rect = e.currentTarget.getBoundingClientRect?.()
            const x = rect ? rect.left : e.clientX
            const y = rect ? rect.bottom + 4 : e.clientY + 4
            onOpenMoreMenu(x, y)
          }}
          className="inline-flex items-center rounded p-1 text-ink-muted hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40"
        >
          <MoreHorizontal className="size-3.5" aria-hidden />
        </button>
      )}

      {deliverySlot}
    </div>
  )
}

export interface MessageContextMenuProps {
  readonly open: boolean
  readonly x: number
  readonly y: number
  readonly capabilities: MessageActionCapabilities
  readonly onClose: () => void
  readonly onCopy?: () => void
  readonly onCopyLink?: () => void
  readonly onQuote?: () => void
  readonly onEdit?: () => void
  readonly onDelete?: () => void
  readonly onOpenCanvas?: () => void
  readonly onShare?: () => void
  readonly onInspect?: () => void
}

/**
 * Canonical message context menu shared by Local (`MessageBubble`) and Hub (`LunaChatPane`).
 * Triggered by desktop right-click, touch long-press, or the "..." action button.
 */
export function MessageContextMenu({
  open,
  x,
  y,
  capabilities,
  onClose,
  onCopy,
  onCopyLink,
  onQuote,
  onEdit,
  onDelete,
  onOpenCanvas,
  onShare,
  onInspect
}: MessageContextMenuProps) {
  useDesktopLocale()
  useEffect(() => {
    if (!open) return
    const closeOnPointer = () => onClose()
    const closeOnKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('pointerdown', closeOnPointer)
    window.addEventListener('keydown', closeOnKey)
    return () => {
      window.removeEventListener('pointerdown', closeOnPointer)
      window.removeEventListener('keydown', closeOnKey)
    }
  }, [open, onClose])

  if (!open) return null

  const pos = clampContextMenuPosition(x, y, 212, 296)
  const hasPrimary = Boolean(
    (capabilities.canCopy && onCopy) ||
      (capabilities.canCopyLink && onCopyLink) ||
      (capabilities.canQuote && onQuote) ||
      (capabilities.canEdit && onEdit) ||
      (capabilities.canDelete && onDelete) ||
      (capabilities.canOpenCanvas && onOpenCanvas) ||
      (capabilities.canShare && onShare)
  )

  return (
    <div
      role="menu"
      aria-label={desktopCopy('消息操作菜单', 'Message actions menu')}
      data-testid="message-context-menu"
      data-unified-context-menu="true"
      onPointerDown={(e) => e.stopPropagation()}
      style={{ left: pos.x, top: pos.y }}
      className="fixed z-50 min-w-[188px] rounded-xl border border-line-strong bg-main p-1 text-[13px] shadow-float"
    >
      {capabilities.canCopy && onCopy && (
        <button
          type="button"
          role="menuitem"
          data-testid="msg-ctx-copy"
          onClick={() => {
            onCopy()
            onClose()
          }}
          className="flex min-h-[44px] sm:min-h-[36px] w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ink hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40"
        >
          <Copy className="size-3.5 text-ink-muted" aria-hidden />
          {desktopCopy('复制消息', 'Copy message')}
        </button>
      )}
      {capabilities.canCopyLink && onCopyLink && (
        <button
          type="button"
          role="menuitem"
          data-testid="msg-ctx-copy-link"
          disabled={Boolean(capabilities.copyLinkDisabled)}
          aria-disabled={capabilities.copyLinkDisabled ? 'true' : undefined}
          title={
            capabilities.copyLinkDisabled
              ? (capabilities.copyLinkDisabledReason ??
                  desktopCopy(
                    '消息尚未同步至 Hub，同步完成后可复制稳定链接',
                    'Sync to Hub before copying a stable link'
                  ))
              : desktopCopy('复制此消息的稳定链接', 'Copy stable link to this message')
          }
          onClick={() => {
            if (capabilities.copyLinkDisabled) return
            onCopyLink()
            onClose()
          }}
          className={cn(
            'flex min-h-[44px] sm:min-h-[36px] w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40',
            capabilities.copyLinkDisabled
              ? 'cursor-not-allowed text-ink-faint opacity-60'
              : 'text-ink hover:bg-hover'
          )}
        >
          <span className="inline-flex items-center gap-2">
            <Link2 className="size-3.5 text-ink-muted" aria-hidden />
            <span>{desktopCopy('复制消息链接', 'Copy message link')}</span>
          </span>
          {capabilities.copyLinkDisabled && (
            <span className="text-[10.5px] text-ink-faint">
              {desktopCopy('待同步', 'Unsynced')}
            </span>
          )}
        </button>
      )}
      {capabilities.canQuote && onQuote && (
        <button
          type="button"
          role="menuitem"
          data-testid="msg-ctx-reply"
          onClick={() => {
            onQuote()
            onClose()
          }}
          className="flex min-h-[36px] w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ink hover:bg-hover"
        >
          <CornerUpLeft className="size-3.5 text-ink-muted" aria-hidden />
          {desktopCopy('引用回复', 'Reply with quote')}
        </button>
      )}
      {capabilities.canOpenCanvas && onOpenCanvas && (
        <button
          type="button"
          role="menuitem"
          data-testid="msg-ctx-canvas"
          onClick={() => {
            onOpenCanvas()
            onClose()
          }}
          className="flex min-h-[36px] w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ink hover:bg-hover"
        >
          <BookOpen className="size-3.5 text-ink-muted" aria-hidden />
          {desktopCopy('画布分栏阅读', 'Read in side Canvas')}
        </button>
      )}
      {capabilities.canShare && onShare && (
        <button
          type="button"
          role="menuitem"
          data-testid="msg-ctx-share"
          onClick={() => {
            onShare()
            onClose()
          }}
          className="flex min-h-[36px] w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ink hover:bg-hover"
        >
          <Share2 className="size-3.5 text-ink-muted" aria-hidden />
          {desktopCopy('生成分享页', 'Share message')}
        </button>
      )}
      {capabilities.canEdit && onEdit && (
        <button
          type="button"
          role="menuitem"
          data-testid="msg-ctx-edit"
          onClick={() => {
            onEdit()
            onClose()
          }}
          className="flex min-h-[36px] w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ink hover:bg-hover"
        >
          <Edit3 className="size-3.5 text-ink-muted" aria-hidden />
          {desktopCopy('编辑消息', 'Edit message')}
        </button>
      )}
      {capabilities.canDelete && onDelete && (
        <button
          type="button"
          role="menuitem"
          data-testid="msg-ctx-delete"
          onClick={() => {
            onDelete()
            onClose()
          }}
          className="flex min-h-[36px] w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-status-error-ink hover:bg-status-error/10"
        >
          <Trash2 className="size-3.5" aria-hidden />
          {capabilities.deleteLabel ?? desktopCopy('撤回消息', 'Recall message')}
        </button>
      )}
      {capabilities.canInspect && onInspect && (
        <>
          {hasPrimary && <div className="my-1 h-px bg-line" role="separator" />}
          <button
            type="button"
            role="menuitem"
            data-testid="msg-ctx-inspect"
            onClick={() => {
              onInspect()
              onClose()
            }}
            className="flex min-h-[36px] w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ink hover:bg-hover"
          >
            <Info className="size-3.5 text-ink-muted" aria-hidden />
            {desktopCopy('查看详情与四元组', 'Inspect details & route')}
          </button>
        </>
      )}
    </div>
  )
}

function formatFullDateTime(ms: number): string {
  const d = new Date(ms)
  const yyyy = d.getFullYear()
  const mo = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${yyyy}-${mo}-${dd} ${hh}:${mm}`
}

export function MessageDetailModal({
  detail,
  onClose
}: {
  readonly detail: MessageDetailPayload | null
  readonly onClose: () => void
}) {
  useDesktopLocale()
  useEffect(() => {
    if (!detail) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [detail, onClose])

  if (!detail) return null

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={desktopCopy('消息详情与身份审计', 'Message details & audit')}
      data-testid="message-detail-drawer"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl border border-line-strong bg-main p-4 shadow-float"
      >
        <div className="flex items-center justify-between gap-2 border-b border-line pb-2.5">
          <h3 className="text-[14px] font-semibold text-ink">
            {desktopCopy('消息详情与身份审计', 'Message details & audit')}
          </h3>
          <button
            type="button"
            aria-label={desktopCopy('关闭消息详情', 'Close message details')}
            onClick={onClose}
            className="grid size-7 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
        <dl className="mt-3 space-y-2 text-[12px]">
          <div className="flex justify-between gap-2">
            <dt className="text-ink-muted">{desktopCopy('发送方', 'Author')}</dt>
            <dd className="font-medium text-ink">{detail.authorLabel}</dd>
          </div>
          {detail.sourceLabel && (
            <div className="flex justify-between gap-2">
              <dt className="text-ink-muted">{desktopCopy('来源路径', 'Surface')}</dt>
              <dd className="text-ink">{detail.sourceLabel}</dd>
            </div>
          )}
          <div className="flex justify-between gap-2">
            <dt className="text-ink-muted">
              {detail.seq !== undefined ? desktopCopy('消息 ID / Seq', 'Message ID / Seq') : desktopCopy('消息 ID', 'Message ID')}
            </dt>
            <dd className="truncate font-mono text-ink">
              {detail.messageId}
              {detail.seq !== undefined ? ` (#${detail.seq})` : ''}
            </dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-ink-muted">
              {detail.version !== undefined ? desktopCopy('版本 / 时间', 'Version / Time') : desktopCopy('发送时间', 'Sent at')}
            </dt>
            <dd className="tabular-nums text-ink">
              {detail.version !== undefined ? `v${detail.version} · ` : ''}
              {formatFullDateTime(detail.createdAtMs)}
            </dd>
          </div>
          {detail.isBotMessage && (
            <>
              {(detail.platformLabel || detail.accountAlias) && (
                <div className="flex justify-between gap-2">
                  <dt className="text-ink-muted">{desktopCopy('真实平台 / 账号', 'Platform / Account')}</dt>
                  <dd className="text-ink">
                    {detail.platformLabel ?? ''}
                    {detail.accountAlias ? `${detail.platformLabel ? ' · ' : ''}${detail.accountAlias}` : ''}
                  </dd>
                </div>
              )}
              {detail.route && (
                <div className="rounded-xl bg-sunken p-2.5">
                  <span className="block text-[11px] font-medium text-ink-secondary">
                    {desktopCopy('身份四元组 (hubId, providerId, accountId, botId)', 'Identity 4-tuple (hubId, providerId, accountId, botId)')}
                  </span>
                  <div
                    data-testid="message-detail-route-tuple"
                    className="mt-1.5 grid grid-cols-2 gap-1.5 font-mono text-[11px] text-ink"
                  >
                    <div className="truncate">hubId: {detail.route.hubId}</div>
                    <div className="truncate">providerId: {detail.route.providerId}</div>
                    <div className="truncate">accountId: {detail.route.accountId}</div>
                    <div className="truncate">botId: {detail.route.botId}</div>
                  </div>
                </div>
              )}
            </>
          )}
        </dl>
      </div>
    </div>
  )
}

export function ScrollToBottomBar({
  showScrollToBottom,
  unreadCount = 0,
  onScrollToBottom,
  showReturnToOrigin = false,
  returnToOriginLabel,
  onReturnToOrigin,
  className
}: {
  readonly showScrollToBottom: boolean
  readonly unreadCount?: number
  readonly onScrollToBottom: () => void
  readonly showReturnToOrigin?: boolean
  readonly returnToOriginLabel?: string
  readonly onReturnToOrigin?: () => void
  readonly className?: string
}) {
  useDesktopLocale()
  if (!showScrollToBottom && !showReturnToOrigin) return null

  const resolvedReturnLabel =
    returnToOriginLabel?.trim() || desktopCopy('返回原位置', 'Back to position')

  return (
    <div
      className={cn(
        'pointer-events-none absolute right-3 bottom-3 z-20 flex max-w-[calc(100%-1.5rem)] items-center justify-end gap-2 sm:right-4',
        className
      )}
    >
      {showReturnToOrigin && onReturnToOrigin && (
        <button
          type="button"
          data-testid="return-origin-scroll-btn"
          title={resolvedReturnLabel}
          onClick={onReturnToOrigin}
          className="pointer-events-auto press inline-flex h-9 max-w-[min(240px,62vw)] items-center gap-1.5 rounded-full border border-line-strong bg-main/95 px-3 text-[12px] font-medium text-ink shadow-float backdrop-blur-sm transition-colors hover:bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500 motion-reduce:transition-none"
        >
          <CornerUpLeft className="size-3.5 shrink-0 text-ink-secondary" aria-hidden />
          <span className="truncate">{resolvedReturnLabel}</span>
        </button>
      )}
      {showScrollToBottom && (
        <button
          type="button"
          data-testid="scroll-to-bottom-btn"
          aria-label={
            unreadCount > 0
              ? desktopCopy('返回底部（{0} 条新消息）', 'Back to bottom ({0} new messages)', [unreadCount])
              : desktopCopy('返回底部', 'Back to bottom')
          }
          onClick={onScrollToBottom}
          className="pointer-events-auto press inline-flex h-9 items-center gap-1.5 rounded-full border border-line-strong bg-main/95 px-3 text-[12px] font-medium text-ink shadow-float backdrop-blur-sm transition-colors hover:bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-500 motion-reduce:transition-none"
        >
          <ArrowDown className="size-3.5 text-ink-secondary" aria-hidden />
          <span>{desktopCopy('返回底部', 'Back to bottom')}</span>
          {unreadCount > 0 && (
            <span
              data-testid="scroll-to-bottom-unread"
              className="grid h-[18px] min-w-[18px] place-items-center rounded-full bg-accent-600 px-1.5 text-[10.5px] font-semibold text-white tabular-nums"
            >
              {unreadCount > 99 ? '99+' : unreadCount}
            </span>
          )}
        </button>
      )}
    </div>
  )
}
