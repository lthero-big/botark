import {
  createQuoteTextSelector,
  findQuoteTextSelectorMatch,
  type MessageTextQuoteSelector
} from '@shared/hub/quoteSelection'

const source = '[data-quote-source-message-id]'
const excluded =
  '[data-quote-exclude="true"],button,svg,input,textarea,select,[role="button"],[aria-hidden="true"],[hidden]'
const block = /^(DIV|P|PRE|LI|UL|OL|BLOCKQUOTE|H[1-6]|BR|TR|TD|TH|HR|SECTION)$/
type Piece = { node: Node; start: number; end: number; math: boolean }

function stream(root: HTMLElement) {
  let text = ''
  const parts: Piece[] = []
  function line() {
    if (text && !text.endsWith('\n')) text += '\n'
  }
  function visit(node: Node) {
    const el = node instanceof Element ? node : null
    if (el?.matches(excluded)) return
    const math = el?.getAttribute('data-markdown-copy')
    if (block.test(node.nodeName)) line()
    if (math != null || node.nodeType === Node.TEXT_NODE) {
      const start = text.length
      text += math ?? node.nodeValue ?? ''
      if (text.length > start) parts.push({ node, start, end: text.length, math: math != null })
    } else node.childNodes.forEach(visit)
    if (block.test(node.nodeName)) line()
  }
  visit(root)
  return { text, parts }
}
function version(root: HTMLElement) {
  return Number(root.dataset.quoteVersion) || undefined
}
export function readSelection(scope: HTMLElement, range: Range) {
  const root = (
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement
  )?.closest<HTMLElement>(source)
  if (
    !root?.dataset.quoteSourceMessageId ||
    !scope.contains(root) ||
    range.collapsed ||
    !root.contains(range.endContainer)
  )
    return null
  const { text, parts } = stream(root)
  const selected = parts.filter((p) => range.intersectsNode(p.node))
  const first = selected[0],
    last = selected.at(-1)
  if (!first || !last) return null
  const start =
    first.start + (!first.math && first.node === range.startContainer ? range.startOffset : 0)
  const end =
    !last.math && last.node === range.endContainer ? last.start + range.endOffset : last.end
  const selection = createQuoteTextSelector(text, start, end, version(root))
  return selection ? { root, selection, id: root.dataset.quoteSourceMessageId } : null
}

export function quoteRange(root: HTMLElement, q: MessageTextQuoteSelector) {
  const { text, parts } = stream(root)
  const match = findQuoteTextSelectorMatch(text, q, version(root))
  if (!match) return null
  // Retain original UTF-16 boundaries while collapsing runs of whitespace.
  function raw(offset: number) {
    let folded = 0
    for (const word of text.matchAll(/\S+/gu)) {
      if (offset < folded + word[0].length) return word.index! + offset - folded
      folded += word[0].length + 1
    }
    return -1
  }
  const start = raw(match.start),
    end = raw(match.end - 1) + 1
  const a = parts.find((p) => p.start <= start && p.end > start),
    b = parts.find((p) => p.start < end && p.end >= end)
  if (!a || !b) return null
  const range = document.createRange()
  if (a.math) range.setStartBefore(a.node)
  else range.setStart(a.node, start - a.start)
  if (b.math) range.setEndAfter(b.node)
  else range.setEnd(b.node, end - b.start)
  return range
}
const MAX_REVEAL_FRAMES = 8
let clearHighlight: (() => void) | undefined
let revealToken = 0
let revealFrame = 0
export function revealQuote(
  row: HTMLElement,
  view: HTMLElement,
  q: MessageTextQuoteSelector,
  miss: () => void
) {
  clearHighlight?.()
  if (revealFrame) {
    cancelAnimationFrame(revealFrame)
    revealFrame = 0
  }
  const token = ++revealToken
  const toggle = !row.querySelector('[data-sensitive-guard]')
    ? row.querySelector<HTMLButtonElement>('[data-toggle-collapse][aria-expanded="false"]')
    : null
  toggle?.click()
  const needsWait = Boolean(toggle)
  function attempt(framesLeft: number) {
    revealFrame = requestAnimationFrame(() => {
      revealFrame = 0
      if (token !== revealToken || !row.isConnected) return
      const root = row.querySelector<HTMLElement>(source)
      const range = root && quoteRange(root, q)
      if (!range) {
        if (framesLeft > 0 && (needsWait || !root)) {
          attempt(framesLeft - 1)
          return
        }
        miss()
        return
      }
      const box = view.getBoundingClientRect()
      const rect = range.getBoundingClientRect()
      view.scrollBy({
        top: rect.top - box.top - Math.max(8, (box.height - rect.height) / 2),
        behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
          ? 'instant'
          : 'smooth'
      })
      const key = 'botark-quote-target'
      const layer = document.createElement('div')
      function draw() {
        const bounds = view.getBoundingClientRect()
        layer.replaceChildren()
        for (const r of range!.getClientRects()) {
          const left = Math.max(bounds.left, r.left),
            top = Math.max(bounds.top, r.top)
          const width = Math.min(bounds.right, r.right) - left,
            height = Math.min(bounds.bottom, r.bottom) - top
          if (width <= 0 || height <= 0) continue
          const mark = document.createElement('div')
          mark.style.cssText =
            'position:fixed;pointer-events:none;z-index:20;background:Highlight;opacity:.28;left:' +
            left +
            'px;top:' +
            top +
            'px;width:' +
            width +
            'px;height:' +
            height +
            'px'
          layer.append(mark)
        }
      }
      if (globalThis.CSS?.highlights && typeof Highlight !== 'undefined')
        CSS.highlights.set(key, new Highlight(range))
      else {
        document.body.append(layer)
        draw()
        window.addEventListener('scroll', draw, true)
        window.addEventListener('resize', draw)
      }
      const timer = setTimeout(() => clearHighlight?.(), 2200)
      clearHighlight = () => {
        clearTimeout(timer)
        globalThis.CSS?.highlights?.delete(key)
        layer.remove()
        window.removeEventListener('scroll', draw, true)
        window.removeEventListener('resize', draw)
        clearHighlight = undefined
      }
    })
  }
  attempt(MAX_REVEAL_FRAMES - 1)
}
