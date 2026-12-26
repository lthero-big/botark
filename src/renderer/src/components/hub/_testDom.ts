/**
 * Minimal Node-side DOM harness for React 19 component tests under BotArk's
 * `vitest.config.mts` (`environment: "node"`, zero jsdom/happy-dom dependency).
 * Mirrors the approach used in `SegmentedControl.test.ts` and `RoomBranchControls.test.ts`.
 */

export class FakeEvent {
  type: string
  bubbles: boolean
  defaultPrevented = false
  propagationStopped = false
  target: unknown = null
  currentTarget: unknown = null
  key: string

  constructor(type: string, init: { bubbles?: boolean; key?: string } = {}) {
    this.type = type
    this.bubbles = init.bubbles ?? true
    this.key = init.key ?? ''
  }

  preventDefault() {
    this.defaultPrevented = true
  }

  stopPropagation() {
    this.propagationStopped = true
  }
}

export class FakeNode {
  nodeType: number
  nodeName: string
  tagName: string
  namespaceURI = 'http://www.w3.org/1999/xhtml'
  ownerDocument: FakeNode
  parentNode: FakeNode | null = null
  childNodes: FakeNode[] = []
  nodeValue = ''
  attributes: Record<string, string> = {}
  listeners: Record<string, Array<(event: FakeEvent) => void>> = {}
  style: Record<string, unknown> & { setProperty: (name: string, value: string) => void } =
    Object.assign(
      {},
      {
        setProperty(this: Record<string, unknown>, name: string, value: string) {
          this[name] = value
        }
      }
    )
  disabled = false
  checked = false
  selected = false
  defaultSelected = false
  multiple = false
  type = ''
  private currentValue = ''

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
    this.nodeType = nodeType
    this.nodeName = nodeName
    this.tagName = nodeName
    this.ownerDocument = ownerDocument
  }

  get children(): FakeNode[] {
    return this.childNodes.filter((child) => child.nodeType === 1)
  }

  get options(): FakeNode[] {
    return this.children.filter((child) => child.tagName === 'OPTION')
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null
  }

  get value(): string {
    return this.currentValue
  }

  set value(next: string) {
    this.currentValue = String(next)
    if (this.tagName === 'SELECT') {
      for (const opt of this.options) {
        opt.selected = opt.value === this.currentValue
      }
    }
  }

  get textContent(): string {
    return this.childNodes
      .map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent))
      .join('')
  }

  set textContent(next: string) {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    if (next !== '') this.appendChild(this.ownerDocument.createTextNode(next))
  }

  appendChild(child: FakeNode): FakeNode {
    return this.insertBefore(child, null)
  }

  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    if (child.parentNode) child.parentNode.removeChild(child)
    const index = ref ? this.childNodes.indexOf(ref) : -1
    this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, child)
    child.parentNode = this
    return child
  }

  removeChild(child: FakeNode): FakeNode {
    const index = this.childNodes.indexOf(child)
    if (index >= 0) this.childNodes.splice(index, 1)
    child.parentNode = null
    return child
  }

  setAttribute(name: string, value: unknown) {
    this.attributes[name] = String(value)
    if (name === 'disabled') this.disabled = true
  }

  removeAttribute(name: string) {
    delete this.attributes[name]
    if (name === 'disabled') this.disabled = false
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null
  }

  hasAttribute(name: string): boolean {
    return Object.hasOwn(this.attributes, name)
  }

  addEventListener(type: string, listener: (event: FakeEvent) => void) {
    ;(this.listeners[type] ??= []).push(listener)
  }

  removeEventListener(type: string, listener: (event: FakeEvent) => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((fn) => fn !== listener)
  }

  dispatchEvent(event: FakeEvent): boolean {
    event.target = this
    const path: FakeNode[] = []
    let cursor: FakeNode | null = this
    while (cursor) {
      path.push(cursor)
      cursor = cursor.parentNode
    }
    for (const node of path) {
      event.currentTarget = node
      for (const listener of [...(node.listeners[event.type] ?? [])]) {
        listener(event)
      }
      if (!event.bubbles || event.propagationStopped) break
    }
    return !event.defaultPrevented
  }

  createElement(tag: string): FakeNode {
    return new FakeNode(1, tag.toUpperCase(), this)
  }

  createElementNS(ns: string, tag: string): FakeNode {
    const node = new FakeNode(1, tag.toUpperCase(), this)
    node.namespaceURI = ns
    return node
  }

  createTextNode(text: string): FakeNode {
    const node = new FakeNode(3, '#text', this)
    node.nodeValue = String(text)
    return node
  }

  createComment(text: string): FakeNode {
    const node = new FakeNode(8, '#comment', this)
    node.nodeValue = String(text)
    return node
  }

  focus() {
    this.ownerDocument.activeElement = this
  }

  contains(other: FakeNode | null): boolean {
    let cursor = other
    while (cursor) {
      if (cursor === this) return true
      cursor = cursor.parentNode
    }
    return false
  }

  activeElement: FakeNode | null = null
  oninput: unknown = undefined
  body!: FakeNode
  documentElement!: FakeNode
  defaultView: unknown = null
}

class FakeHTMLIFrameElement {}

export function installFakeDom(): { doc: FakeNode } {
  const doc = new FakeNode(9, '#document', null as unknown as FakeNode)
  doc.ownerDocument = doc
  const html = doc.createElement('html')
  const body = doc.createElement('body')
  html.appendChild(body)
  doc.appendChild(html)
  doc.documentElement = html
  doc.body = body
  doc.activeElement = body

  const win = {
    document: doc,
    Event: FakeEvent,
    MouseEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    HTMLElement: FakeNode,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Element: FakeNode,
    Node: FakeNode,
    HTMLInputElement: FakeNode,
    HTMLTextAreaElement: FakeNode,
    HTMLSelectElement: FakeNode,
    navigator: { userAgent: 'node' },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true
  }
  doc.defaultView = win

  Object.assign(globalThis, {
    window: win,
    document: doc,
    Event: FakeEvent,
    MouseEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    HTMLElement: FakeNode,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Element: FakeNode,
    Node: FakeNode,
    HTMLInputElement: FakeNode,
    HTMLTextAreaElement: FakeNode,
    HTMLSelectElement: FakeNode,
    IS_REACT_ACT_ENVIRONMENT: true
  })

  return { doc }
}

/** Eagerly install the Node DOM host when this helper is imported first in a test file. */
export const { doc: testDoc } = installFakeDom()

export function findAll(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const matches: FakeNode[] = []
  const visit = (node: FakeNode) => {
    if (node.nodeType === 1 && predicate(node)) matches.push(node)
    for (const child of node.childNodes) visit(child)
  }
  visit(root)
  return matches
}

export function findByTestId(root: FakeNode, testId: string): FakeNode | undefined {
  return findAll(root, (node) => node.getAttribute('data-testid') === testId)[0]
}

export function clickNode(node: FakeNode | undefined): void {
  if (!node) throw new Error('Expected node to click, but got undefined')
  if (node.disabled) return
  node.dispatchEvent(new FakeEvent('click', { bubbles: true }))
}

export function changeInputValue(node: FakeNode | undefined, value: string): void {
  if (!node) throw new Error('Expected input/select node, but got undefined')
  const protoSetter = Object.getOwnPropertyDescriptor(FakeNode.prototype, 'value')?.set
  if (protoSetter) protoSetter.call(node, value)
  else node.value = value
  node.dispatchEvent(new FakeEvent('input', { bubbles: true }))
  node.dispatchEvent(new FakeEvent('change', { bubbles: true }))
}

export function pressKey(node: FakeNode | undefined, key: string): void {
  if (!node) throw new Error('Expected node for keydown, but got undefined')
  node.dispatchEvent(new FakeEvent('keydown', { bubbles: true, key }))
}
