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
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => fn())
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
  it('focuses the portal on Tab, quotes by keyboard activation and dismisses on Escape', async () => {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { MessageSelectionToolbar } =
      await import('@/components/chat/unified/MessageSelectionToolbar')
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('getComputedStyle', window.getComputedStyle)
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal('innerHeight', 700)
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => fn())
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
  it('maps mounted KaTeX to TeX without exposing blocked commands', async () => {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { MarkdownText } = await import('@/components/chat/MarkdownText')
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const app = createRoot(root)
    await act(async () => app.render(createElement(MarkdownText, {
      text: 'Math $x^2$ and $\\href{javascript:alert(1)}{click}$'
    })))
    expect(root.querySelector('[data-markdown-copy]')?.getAttribute('data-markdown-copy')).toBe('x^2')
    expect(root.innerHTML).not.toContain('javascript:')
    await act(async () => app.unmount())
  })
})
