import { beforeEach, afterEach, expect, it, describe, vi } from 'vitest'
import { quoteRange, readSelection, revealQuote } from './selectionAnchor'
import { createQuoteTextSelector } from '@shared/hub/quoteSelection'
// The core runner is Node only. Install jsdom@26 --no-save to run the DOM cases.
const dependency = 'jsdom'
const dom = await import(/* @vite-ignore */ dependency).catch(() => null)
describe.skipIf(!dom)('RHEA-781 DOM', () => {
  let root: HTMLElement
  beforeEach(() => {
    const { window } = new dom.JSDOM(
      '<!doctype html><body><article data-quote-source-message-id="msg" data-quote-version="3"></article></body>'
    )
    for (const key of [
      'window',
      'document',
      'Node',
      'Element',
      'HTMLElement',
      'Range',
      'MutationObserver',
      'navigator'
    ])
      vi.stubGlobal(key, window[key])
    root = document.querySelector('article')!
  })
  afterEach(() => {
    window.close()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  it('reads block boundaries, markup, controls, emoji and TeX', () => {
    root.innerHTML =
      '<blockquote>中<b>文😀</b></blockquote><ul><li>行</li><li><a>链接</a></li></ul><div data-quote-exclude="true">js<button>复制</button></div><pre><code>let x</code></pre><span aria-hidden="true">noise</span><svg>icon</svg><span data-markdown-math="true" data-markdown-copy="x^2">visual</span>'
    const r = document.createRange()
    r.selectNodeContents(root)
    const q = readSelection(document.body, r)!.selection
    expect(q.exact).toBe('中文😀 行 链接 let x x^2')
    expect(readSelection(root, quoteRange(root, q)!)?.selection).toEqual(q)
  })
  it('round trips the second repeated phrase across raw whitespace', () => {
    const phrase = '甲'.repeat(40) + ' A    B ' + '乙'.repeat(40)
    root.textContent = phrase.repeat(2)
    const r = document.createRange(),
      offset = root.textContent.lastIndexOf('A')
    r.setStart(root.firstChild!, offset)
    r.setEnd(root.firstChild!, offset + 6)
    const q = readSelection(root, r)!.selection
    expect(q.occurrenceIndex).toBe(1)
    expect(quoteRange(root, q)?.startOffset).toBe(offset)
    root.dataset.quoteVersion = '4'
    expect(quoteRange(root, q)).toBeNull()
  })
  it('rejects collapsed, cross-message and disabled sources', () => {
    root.textContent = 'text'
    const r = document.createRange()
    r.selectNodeContents(root)
    r.collapse()
    expect(readSelection(root, r)).toBeNull()
    document.body.append('other')
    r.setEnd(document.body.lastChild!, 3)
    expect(readSelection(document.body, r)).toBeNull()
    root.removeAttribute('data-quote-source-message-id')
    r.selectNodeContents(root)
    expect(readSelection(root, r)).toBeNull()
  })
  it('expands long text, scrolls and clears fallback rectangles', () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => {
      fn()
      return 1
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    root.innerHTML = '<button data-toggle-collapse aria-expanded="false"></button>'
    root.querySelector('button')!.onclick = () => {
      root.innerHTML = '<p data-quote-source-message-id="msg">abc</p>'
    }
    const box = () => ({ top: 1, bottom: 10, left: 0, right: 20, width: 20, height: 9 })
    Object.assign(Range.prototype, { getBoundingClientRect: box, getClientRects: () => [box()] })
    Object.assign(document.body, { getBoundingClientRect: box, scrollBy: vi.fn() })
    revealQuote(root, document.body, createQuoteTextSelector('abc', 1, 3)!, () => {
      throw Error('miss')
    })
    expect(document.body.scrollBy).toHaveBeenCalled()
    expect(document.body.children.length).toBe(2)
    vi.advanceTimersByTime(2200)
    expect(document.body.children.length).toBe(1)
  })
  it('waits multiple frames for delayed long-message expansion and cancels stale reveals', () => {
    vi.useFakeTimers()
    const queue = new Map<number, () => void>()
    let nextId = 1
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => {
      const id = nextId++
      queue.set(id, fn)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      queue.delete(id)
    })
    const flushNextFrame = () => {
      const entries = Array.from(queue.entries())
      queue.clear()
      for (const [, fn] of entries) fn()
    }
    const box = () => ({ top: 1, bottom: 10, left: 0, right: 20, width: 20, height: 9 })
    Object.assign(Range.prototype, { getBoundingClientRect: box, getClientRects: () => [box()] })
    Object.assign(document.body, { getBoundingClientRect: box, scrollBy: vi.fn() })

    let clicks = 0
    root.innerHTML = '<button data-toggle-collapse aria-expanded="false"></button>'
    root.querySelector('button')!.onclick = () => {
      clicks += 1
    }
    const miss = vi.fn()
    revealQuote(root, document.body, createQuoteTextSelector('delayed target', 0, 14)!, miss)
    expect(clicks).toBe(1)
    flushNextFrame()
    flushNextFrame()
    expect(miss).not.toHaveBeenCalled()
    root.innerHTML = '<p data-quote-source-message-id="msg">delayed target</p>'
    flushNextFrame()
    expect(miss).not.toHaveBeenCalled()
    expect(document.body.scrollBy).toHaveBeenCalledTimes(1)

    // Re-entrant call cancels pending wait so stale miss never fires.
    const staleMiss = vi.fn()
    const secondMiss = vi.fn()
    const rowA = document.createElement('div')
    rowA.innerHTML = '<button data-toggle-collapse aria-expanded="false"></button>'
    const rowB = document.createElement('div')
    rowB.innerHTML = '<p data-quote-source-message-id="msg-b">fresh target</p>'
    document.body.append(rowA, rowB)
    revealQuote(rowA, document.body, createQuoteTextSelector('never mounted', 0, 13)!, staleMiss)
    revealQuote(rowB, document.body, createQuoteTextSelector('fresh target', 0, 12)!, secondMiss)
    for (let i = 0; i < 10; i += 1) flushNextFrame()
    expect(staleMiss).not.toHaveBeenCalled()
    expect(secondMiss).not.toHaveBeenCalled()
    expect(document.body.scrollBy).toHaveBeenCalledTimes(2)
  })
  it('focuses the portal on Tab, quotes by keyboard activation and dismisses on Escape', async () => {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { MessageSelectionToolbar } =
      await import('@/components/chat/unified/MessageSelectionToolbar')
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('getComputedStyle', window.getComputedStyle)
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal('innerHeight', 700)
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => {
      fn()
      return 1
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    Range.prototype.getBoundingClientRect = () => new window.DOMRect(5, 100, 80, 20)
    const host = document.createElement('div')
    document.body.append(host)
    const app = createRoot(host)
    const onQuote = vi.fn()
    await act(async () =>
      app.render(createElement(MessageSelectionToolbar, { scope: { current: root }, onQuote }))
    )
    root.textContent = 'Shift+Arrow'
    function select() {
      const range = document.createRange()
      range.selectNodeContents(root)
      window.getSelection()!.addRange(range)
      document.dispatchEvent(new window.Event('selectionchange'))
    }
    function key(key: string) {
      document.dispatchEvent(new window.KeyboardEvent('keydown', { key, cancelable: true }))
    }
    await act(async () => select())
    await act(async () => key('Tab'))
    expect(document.activeElement).toBe(document.querySelector('button'))
    await act(async () => document.querySelector('button')!.click())
    expect(onQuote).toHaveBeenCalledWith('msg', expect.objectContaining({ exact: 'Shift+Arrow' }))
    await act(async () => select())
    await act(async () => key('Escape'))
    expect(document.querySelector('button')).toBeNull()
    await act(async () => app.unmount())
  })
  it('scopes QuoteDraft Escape to composer without hijacking selection toolbar or menus', async () => {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { MessageSelectionToolbar, QuoteDraft } =
      await import('@/components/chat/unified/MessageSelectionToolbar')
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('getComputedStyle', window.getComputedStyle)
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal('innerHeight', 700)
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => {
      fn()
      return 1
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    Range.prototype.getBoundingClientRect = () => new window.DOMRect(5, 100, 80, 20)
    const composer = document.createElement('div')
    const textarea = document.createElement('textarea')
    const draftHost = document.createElement('div')
    composer.append(draftHost, textarea)
    const toolbarHost = document.createElement('div')
    document.body.append(composer, toolbarHost)
    const cancel = vi.fn()
    const draftRoot = createRoot(draftHost)
    const toolbarRoot = createRoot(toolbarHost)
    await act(async () => {
      draftRoot.render(
        createElement(QuoteDraft, {
          text: 'Existing draft',
          cancel,
          scopeRef: { current: composer }
        })
      )
      toolbarRoot.render(
        createElement(MessageSelectionToolbar, {
          scope: { current: root },
          onQuote: vi.fn()
        })
      )
    })
    root.textContent = 'Select while draft exists'
    const range = document.createRange()
    range.selectNodeContents(root)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    await act(async () => {
      document.dispatchEvent(new window.Event('selectionchange'))
    })
    expect(document.querySelector('[data-selection-toolbar="true"]')).not.toBeNull()

    // Escape closes selection toolbar first and preserves existing QuoteDraft.
    await act(async () => {
      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true }))
    })
    expect(document.querySelector('[data-selection-toolbar="true"]')).toBeNull()
    expect(cancel).not.toHaveBeenCalled()

    // Focus inside composer + open higher-layer menu still does not cancel QuoteDraft.
    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    document.body.append(menu)
    textarea.focus()
    await act(async () => {
      textarea.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true }))
    })
    expect(cancel).not.toHaveBeenCalled()
    menu.remove()

    // Focus outside composer does not cancel QuoteDraft.
    const outside = document.createElement('button')
    document.body.append(outside)
    outside.focus()
    await act(async () => {
      outside.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true }))
    })
    expect(cancel).not.toHaveBeenCalled()
    outside.remove()

    // Focus inside composer with no overlay open cancels QuoteDraft.
    textarea.focus()
    await act(async () => {
      textarea.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true }))
    })
    expect(cancel).toHaveBeenCalledTimes(1)

    await act(async () => {
      toolbarRoot.unmount()
      draftRoot.unmount()
    })
  })
  it('maps mounted KaTeX to raw TeX delimiters aligned with Rust Hub and round-trips cross-segment selection', async () => {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { MarkdownText } = await import('@/components/chat/MarkdownText')
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const app = createRoot(root)
    await act(async () => app.render(createElement(MarkdownText, {
      text: 'Math $x^2$ and more $\\href{javascript:alert(1)}{click}$'
    })))
    expect(root.querySelector('[data-markdown-copy]')?.getAttribute('data-markdown-copy')).toBe('$x^2$')
    expect(root.innerHTML).not.toContain('javascript:')
    const r = document.createRange()
    r.selectNodeContents(root)
    const selected = readSelection(document.body, r)
    expect(selected?.selection.exact).toBe('Math $x^2$ and more')
    const roundTripped = selected ? quoteRange(root, selected.selection) : null
    expect(roundTripped).not.toBeNull()
    expect(readSelection(document.body, roundTripped!)?.selection.exact).toBe('Math $x^2$ and more')
    await act(async () => app.unmount())
  })
})
