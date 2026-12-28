import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { desktopCopy } from '@/lib/desktopCopy'
import { readSelection } from '@/lib/selectionAnchor'
import { toolbarPosition, clipBounds } from '@/lib/selectionToolbarPosition'
import type { MessageTextQuoteSelector } from '@shared/hub/quoteSelection'
import './selection.css'

type Target = NonNullable<ReturnType<typeof readSelection>> & { range: Range }
export function MessageSelectionToolbar({
  scope,
  onQuote
}: {
  scope: RefObject<HTMLElement | null>
  onQuote: (id: string, q: MessageTextQuoteSelector) => void
}) {
  const [target, set] = useState<Target | null>(null)
  const bar = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let frame = 0
    function read() {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (bar.current?.contains(document.activeElement)) return
        const s = window.getSelection()
        const range = s?.rangeCount === 1 && !s.isCollapsed ? s.getRangeAt(0) : null
        const result = scope.current && range && readSelection(scope.current, range)
        set(result && range ? { ...result, range: range.cloneRange() } : null)
      })
    }
    // Non-editable text needs a caret origin in browsers without caret browsing.
    function extend(e: KeyboardEvent) {
      if (
        !e.shiftKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        !/^Arrow(Left|Right|Up|Down)$/.test(e.key)
      )
        return
      const root = document.activeElement
      const selection = window.getSelection()
      if (
        !root?.matches('[data-quote-source-message-id]') ||
        !scope.current?.contains(root) ||
        !selection?.modify
      )
        return
      const back = e.key === 'ArrowLeft' || e.key === 'ArrowUp'
      if (!root.contains(selection.anchorNode)) {
        selection.selectAllChildren(root)
        selection.collapseToStart()
        if (back) selection.collapse(root, root.childNodes.length)
      }
      e.preventDefault()
      const before = selection.focusNode,
        offset = selection.focusOffset
      selection.modify(
        'extend',
        back ? 'backward' : 'forward',
        e.key === 'ArrowLeft' || e.key === 'ArrowRight' ? 'character' : 'line'
      )
      if (before && !root.contains(selection.focusNode)) selection.extend(before, offset)
    }
    document.addEventListener('keydown', extend)
    document.addEventListener('selectionchange', read)
    return () => {
      document.removeEventListener('keydown', extend)
      document.removeEventListener('selectionchange', read)
      cancelAnimationFrame(frame)
    }
  }, [scope])
  useLayoutEffect(() => {
    const el = bar.current
    if (!target || !el) return
    const { range, root } = target
    function place() {
      if (!el || !scope.current?.contains(root)) return set(null)
      const pos = toolbarPosition(
        range.getBoundingClientRect(),
        clipBounds(root),
        el.offsetWidth,
        el.offsetHeight
      )
      el.style.visibility = pos ? 'visible' : 'hidden'
      if (pos) {
        el.style.left = pos.left + 'px'
        el.style.top = pos.top + 'px'
      }
    }
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        window.getSelection()?.removeAllRanges()
        set(null)
      }
      if (
        e.key === 'Tab' &&
        el?.style.visibility === 'visible' &&
        !el.contains(document.activeElement)
      ) {
        e.preventDefault()
        el.querySelector('button')?.focus({ preventScroll: true })
      }
    }
    function outside(e: Event) {
      if (!el?.contains(e.target as Node)) set(null)
    }
    place()
    const observer = new MutationObserver(() => set(null))
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-quote-version', 'data-quote-source-message-id']
    })

    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)
    resize?.observe(root)
    resize?.observe(el)
    document.addEventListener('keydown', key, true)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside)
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    window.visualViewport?.addEventListener('resize', place)
    window.visualViewport?.addEventListener('scroll', place)
    return () => {
      resize?.disconnect()
      observer.disconnect()
      document.removeEventListener('keydown', key, true)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside)
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
      window.visualViewport?.removeEventListener('resize', place)
      window.visualViewport?.removeEventListener('scroll', place)
    }
  }, [target, scope])
  if (!target) return null
  function act(copy: boolean) {
    if (!target || !scope.current) return
    const fresh = readSelection(scope.current, target.range)
    set(null)
    if (!fresh || fresh.id !== target.id || fresh.selection.exact !== target.selection.exact) return
    if (copy) void navigator.clipboard?.writeText?.(fresh.selection.exact)?.catch(() => {})
    else {
      window.getSelection()?.removeAllRanges()
      onQuote(fresh.id, fresh.selection)
    }
  }
  return createPortal(
    <div
      ref={bar}
      role="group"
      data-selection-toolbar="true"
      aria-label={desktopCopy('所选文字', 'Selected text')}
      onPointerDown={(e) => e.preventDefault()}
      className="fixed z-[100] flex gap-1 rounded-xl border border-line bg-surface p-1 text-sm text-ink shadow-soft"
    >
      <button
        type="button"
        className="rounded-lg bg-active px-3 py-2 font-medium hover:bg-hover"
        onClick={() => act(false)}
      >
        {desktopCopy('引用', 'Quote')}
      </button>
      <button
        type="button"
        className="rounded-lg px-3 py-2 hover:bg-hover"
        onClick={() => act(true)}
      >
        {desktopCopy('复制', 'Copy')}
      </button>
    </div>,
    document.body
  )
}

const QUOTE_ESCAPE_BLOCKING_OVERLAYS =
  '[data-selection-toolbar="true"], [role="menu"], [role="dialog"], [role="listbox"], [aria-modal="true"], [data-testid="hub-search-bar"]'

export function QuoteDraft({
  text,
  cancel,
  scopeRef
}: {
  text: string
  cancel: () => void
  scopeRef?: RefObject<HTMLElement | null>
}) {
  const [open, toggle] = useState(false)
  const [more, setMore] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = body.current!
    if (typeof ResizeObserver === 'undefined') return
    const resize = new ResizeObserver(() => setMore(el.scrollHeight > 64))
    resize.observe(el)
    return () => resize.disconnect()
  }, [text])
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.isComposing || e.defaultPrevented || e.key !== 'Escape') return
      const active = document.activeElement
      const inScope =
        active instanceof Node &&
        Boolean(container.current?.contains(active) || scopeRef?.current?.contains(active))
      if (!inScope || document.querySelector(QUOTE_ESCAPE_BLOCKING_OVERLAYS)) return
      e.preventDefault()
      cancel()
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [cancel, scopeRef])
  return (
    <div
      ref={container}
      className="mb-2 flex min-w-0 items-start gap-1 rounded-xl border border-line bg-sunken/50 p-2 text-[13px] leading-5 text-ink-secondary"
    >
      <div
        ref={body}
        className={
          'min-w-0 flex-1 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] ' +
          (open ? 'max-h-[25dvh]' : 'max-h-16')
        }
      >
        {text}
      </div>
      {more && (
        <button
          type="button"
          aria-expanded={open}
          className="rounded-lg px-2 py-1 hover:bg-hover"
          onClick={() => toggle(!open)}
        >
          {open ? desktopCopy('收起', 'Collapse') : desktopCopy('展开', 'Expand')}
        </button>
      )}
      <button
        type="button"
        className="rounded-lg p-2 hover:bg-hover"
        onClick={cancel}
        aria-label={desktopCopy('取消引用', 'Cancel quote')}
      >
        <X className="size-4" />
      </button>
    </div>
  )
}
