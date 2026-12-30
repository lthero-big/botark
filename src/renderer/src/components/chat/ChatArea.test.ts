import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import {
  useHubConnectionStore,
  type HubServerProfile,
  type PairedAccountSession,
  type ScopedHubData
} from '@/store/hubConnectionStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useUnifiedSurfaceStore } from '@/store/unifiedSurfaceStore'
import { buildLocalRouteMapping } from '@/lib/botRouteMapping'
import type { BotRouteTuple } from '@shared/hub/types'
import type { HubConversationPreview, HubDelegationView } from '@/services/hubClient'
import type { Bot, BotAccount } from '@/types'
import { ChatArea } from './ChatArea'

vi.hoisted(() => {
  class FakeEvent {
    type: string
    bubbles: boolean
    defaultPrevented = false
    propagationStopped = false
    target: unknown = null
    currentTarget: unknown = null
    clipboardData?: { files: File[] }

    constructor(type: string, init: { bubbles?: boolean; clipboardData?: { files: File[] } } = {}) {
      this.type = type
      this.bubbles = init.bubbles ?? true
      this.clipboardData = init.clipboardData
    }

    preventDefault() {
      this.defaultPrevented = true
    }

    stopPropagation() {
      this.propagationStopped = true
    }
  }

  class FakeNode {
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
    style: Record<string, unknown> & { setProperty: (name: string, value: string) => void } = Object.assign(
      {},
      {
        setProperty(this: Record<string, unknown>, name: string, value: string) {
          this[name] = value
        }
      }
    )
    disabled = false
    scrollHeight = 32
    selectionStart = 0
    selectionEnd = 0
    private currentValue = ''
    private currentDefaultValue = ''

    constructor(nodeType: number, nodeName: string, ownerDocument: FakeNode) {
      this.nodeType = nodeType
      this.nodeName = nodeName
      this.tagName = nodeName
      this.ownerDocument = ownerDocument
    }

    get defaultValue(): string {
      return this.currentDefaultValue
    }

    set defaultValue(next: string) {
      this.currentDefaultValue = String(next)
      if (this.tagName === 'TEXTAREA') this.currentValue = this.currentDefaultValue
    }

    get value(): string {
      return this.currentValue
    }

    set value(next: string) {
      this.currentValue = String(next)
    }

    get parentElement(): FakeNode | null {
      return this.parentNode?.nodeType === 1 ? this.parentNode : null
    }

    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null
    }

    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null
      const index = this.parentNode.childNodes.indexOf(this)
      return this.parentNode.childNodes[index + 1] ?? null
    }

    get textContent(): string {
      return this.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent)).join('')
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
    }

    removeAttribute(name: string) {
      delete this.attributes[name]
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
        for (const listener of [...(node.listeners[event.type] ?? [])]) listener.call(node, event)
        if (event.propagationStopped) break
      }
      return !event.defaultPrevented
    }

    contains(other: FakeNode | null): boolean {
      let cursor: FakeNode | null = other
      while (cursor) {
        if (cursor === this) return true
        cursor = cursor.parentNode
      }
      return false
    }

    focus() {}
    blur() {}
    setSelectionRange(start: number, end: number) {
      this.selectionStart = start
      this.selectionEnd = end
    }

    click() {
      this.dispatchEvent(new FakeEvent('click'))
    }

    createElement(tag: string): FakeNode {
      return new FakeNode(1, tag.toUpperCase(), this.ownerDocument)
    }

    createElementNS(_ns: string, tag: string): FakeNode {
      return new FakeNode(1, tag.toUpperCase(), this.ownerDocument)
    }

    createTextNode(text: string): FakeNode {
      const node = new FakeNode(3, '#text', this.ownerDocument)
      node.nodeValue = String(text)
      return node
    }
  }

  const doc = new FakeNode(9, '#document', null as unknown as FakeNode)
  doc.ownerDocument = doc
  const html = doc.createElement('html')
  const body = doc.createElement('body')
  html.appendChild(body)
  doc.appendChild(html)
  Object.assign(doc, { documentElement: html, body, activeElement: body, oninput: undefined })

  const win: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeNode,
    Node: FakeNode,
    Event: FakeEvent,
    addEventListener() {},
    removeEventListener() {}
  }
  Object.assign(doc, { defaultView: win })
  const storage = new Map<string, string>()
  const localStorage = {
    get length() { return storage.size },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(String(key), String(value)) },
    removeItem: (key: string) => { storage.delete(key) },
    clear: () => { storage.clear() }
  }
  win.localStorage = localStorage
  Object.assign(globalThis, {
    window: win,
    document: doc,
    localStorage,
    Event: FakeEvent,
    HTMLElement: FakeNode,
    Node: FakeNode,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
  })
})

vi.mock('@/rooms/WorkspaceTools', () => ({ WorkspaceTools: () => null }))
vi.mock('@/components/ui/Avatar', () => ({ BotAvatar: () => null }))
vi.mock('./ChatHeader', () => ({ ChatHeader: () => null }))
vi.mock('./MessageList', () => ({ MessageList: () => null, focusChatMessage: () => {} }))
vi.mock('./TranscriptSearchBar', () => ({ TranscriptSearchBar: () => null }))
vi.mock('./WebSessionPane', () => ({ WebSessionPane: () => createElement('div', { 'data-testid': 'web-session' }, 'Web session pane') }))
vi.mock('./NativeDocumentDialog', () => ({ DocumentCanvasPane: () => null }))
vi.mock('./ShareConversationDialog', () => ({ ShareConversationDialog: () => null }))
vi.mock('./ApprovalCard', () => ({ ChatApprovals: () => null }))
vi.mock('../muse/MuseBrowserCard', () => ({ MuseBrowserCard: () => null }))
vi.mock('../hark/HarkBrowserCard', () => ({ HarkBrowserCard: () => null }))

type TestNode = {
  nodeName: string
  childNodes: TestNode[]
  attributes: Record<string, string>
  textContent: string
  value: string
  selectionStart: number
  selectionEnd: number
  dispatchEvent: (event: unknown) => boolean
}

function allNodes(root: TestNode): TestNode[] {
  return [root, ...root.childNodes.flatMap(allNodes)]
}

function findByLabel(root: TestNode, label: string): TestNode | undefined {
  return allNodes(root).find((node) => node.attributes?.['aria-label'] === label || node.attributes?.title === label)
}

async function fire(node: TestNode, type: string, init: Record<string, unknown> = {}) {
  await act(async () => {
    const EventCtor = globalThis.Event as unknown as new (type: string, init?: Record<string, unknown>) => unknown
    node.dispatchEvent(new EventCtor(type, init))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function typeInto(textarea: TestNode, text: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), 'value')?.set
  setter?.call(textarea, text)
  textarea.selectionStart = text.length
  textarea.selectionEnd = text.length
  await fire(textarea, 'input')
}

function makeBot(platformId: Bot['platformId'], sessionId: string | undefined): Bot {
  const names: Partial<Record<Bot['platformId'], string>> = {
    'gemini-web': 'Gemini Web',
    dot: 'Dot',
    hark: 'Hark',
    antigravity: 'Antigravity'
  }
  return {
    id: `bot_${platformId}`,
    name: names[platformId] ?? 'Muse',
    emoji: '',
    description: '',
    platformId,
    groupId: 'g1',
    accountIds: ['acc_1'],
    activeAccountId: 'acc_1',
    activeSessionId: sessionId,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

function makeAccount(platformId: Bot['platformId']): BotAccount {
  return { id: 'acc_1', platformId, status: 'online', handle: '@user', displayName: 'User' }
}

describe('ChatArea composer draft lifecycle', () => {
  const originalLocale = usePrefsStore.getState().locale
  let container: TestNode
  let root: Root

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    flushWorkspacePersistence()
    usePrefsStore.setState({ locale: originalLocale })
  })

  function mountBot(platformId: Bot['platformId'], sessionId: string | undefined, withMessages = true) {
    const bot = makeBot(platformId, sessionId)
    useBotStore.setState({
      bots: [bot],
      selectedBotId: bot.id,
      accounts: { acc_1: makeAccount(platformId) },
      messages: {
        [bot.id]: withMessages ? [{ id: 'm1', botId: bot.id, accountId: 'acc_1', role: 'bot', text: 'Hi', createdAt: 1 }] : []
      },
      typing: {},
      replyingTo: {},
      webSessionOpen: false,
      webSessionByBot: {},
      activeDocument: null
    })
  }

  it('preserves typed draft text and staged attachments across showWebSession toggles', async () => {
    mountBot('meta-muse', 'sess_1')
    await act(async () => {
      root.render(createElement(ChatArea))
    })

    const textarea = findByLabel(container, 'Message Muse')!
    await typeInto(textarea, 'Draft before opening web session')
    await fire(textarea, 'paste', {
      clipboardData: { files: [new File(['notes-body'], 'notes.txt', { type: 'text/plain' })] }
    })
    expect(container.textContent).toContain('notes.txt')

    await act(async () => {
      useBotStore.getState().toggleWebSession()
    })
    expect(container.textContent).toContain('Web session pane')

    await act(async () => {
      useBotStore.getState().toggleWebSession()
    })
    expect(container.textContent).not.toContain('Web session pane')
    const restored = findByLabel(container, 'Message Muse')!
    expect(restored.value).toBe('Draft before opening web session')
    expect(container.textContent).toContain('notes.txt')
  })

  it('isolates drafts across session switches within the same bot and restores each session draft on return', async () => {
    mountBot('dot', 'sess_a')
    await act(async () => {
      root.render(createElement(ChatArea))
    })

    await typeInto(findByLabel(container, 'Message Dot')!, 'Draft for session A')

    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_dot' ? { ...b, activeSessionId: 'sess_b' } : b))
      }))
    })
    const sessionBInput = findByLabel(container, 'Message Dot')!
    expect(sessionBInput.value).toBe('')

    await typeInto(sessionBInput, 'Draft for session B')
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_dot' ? { ...b, activeSessionId: 'sess_a' } : b))
      }))
    })
    expect(findByLabel(container, 'Message Dot')!.value).toBe('Draft for session A')
  })

  it('preserves a follow-up draft and staged attachment when activeSessionId resolves from undefined during the first turn', async () => {
    mountBot('gemini-web', undefined, false)
    await act(async () => {
      root.render(createElement(ChatArea))
    })
    // First user message is in flight while the session id is still unassigned.
    await act(async () => {
      useBotStore.setState({
        messages: {
          'bot_gemini-web': [
            { id: 'u1', botId: 'bot_gemini-web', accountId: 'acc_1', role: 'user', text: 'Hello', createdAt: 1, delivery: 'sending' }
          ]
        },
        typing: { 'bot_gemini-web': true }
      })
    })
    const textarea = findByLabel(container, 'Message Gemini Web')!
    await typeInto(textarea, 'Follow-up typed during first turn')
    await fire(textarea, 'paste', {
      clipboardData: { files: [new File(['png-bytes'], 'shot.png', { type: 'image/png' })] }
    })
    expect(container.textContent).toContain('shot.png')

    // applyReceipt resolves the session id while the user is drafting the follow-up.
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_gemini-web' ? { ...b, activeSessionId: 'sess_resolved' } : b)),
        messages: {
          ...s.messages,
          'bot_gemini-web': [
            { id: 'u1', botId: 'bot_gemini-web', accountId: 'acc_1', role: 'user', text: 'Hello', createdAt: 1, delivery: 'sent' },
            { id: 'b1', botId: 'bot_gemini-web', accountId: 'acc_1', role: 'bot', text: 'Hi there', createdAt: 2 }
          ]
        },
        typing: {}
      }))
    })
    expect(findByLabel(container, 'Message Gemini Web')!.value).toBe('Follow-up typed during first turn')
    expect(container.textContent).toContain('shot.png')

    // The migrated draft is bound to sess_resolved, so switching away and back restores it.
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_gemini-web' ? { ...b, activeSessionId: 'sess_other' } : b))
      }))
    })
    expect(findByLabel(container, 'Message Gemini Web')!.value).toBe('')
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_gemini-web' ? { ...b, activeSessionId: 'sess_resolved' } : b))
      }))
    })
    expect(findByLabel(container, 'Message Gemini Web')!.value).toBe('Follow-up typed during first turn')
    expect(container.textContent).toContain('shot.png')
  })

  it('preserves a fresh-chat draft when closing showWebSession triggers hydration resolving activeSessionId', async () => {
    mountBot('hark', undefined, false)
    await act(async () => {
      root.render(createElement(ChatArea))
    })
    await typeInto(findByLabel(container, 'Message Hark')!, 'Draft before web session hydration')

    await act(async () => {
      useBotStore.getState().toggleWebSession()
    })
    await act(async () => {
      useBotStore.getState().closeWebSession()
    })
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_hark' ? { ...b, activeSessionId: 'conv_main' } : b)),
        messages: {
          ...s.messages,
          bot_hark: [{ id: 'h1', botId: 'bot_hark', accountId: 'acc_1', role: 'bot', text: 'Synced history', createdAt: 1 }]
        }
      }))
    })
    expect(findByLabel(container, 'Message Hark')!.value).toBe('Draft before web session hydration')
  })

  it('allocates a distinct empty draft token on every fresh-session reset even when activeSessionId stays undefined', async () => {
    mountBot('antigravity', 'sess_existing')
    await act(async () => {
      root.render(createElement(ChatArea))
    })
    await typeInto(findByLabel(container, 'Message Antigravity')!, 'Existing session draft')

    await act(async () => {
      useBotStore.getState().startNewAntigravitySession('bot_antigravity')
    })
    expect(useBotStore.getState().bots[0]?.activeSessionId).toBeUndefined()
    expect(findByLabel(container, 'Message Antigravity')!.value).toBe('')

    await typeInto(findByLabel(container, 'Message Antigravity')!, 'Stale unsubmitted new-chat draft')
    // Clicking New chat again while still on an empty undefined session must not revive that draft.
    await act(async () => {
      useBotStore.getState().startNewAntigravitySession('bot_antigravity')
    })
    expect(useBotStore.getState().bots[0]?.activeSessionId).toBeUndefined()
    expect(findByLabel(container, 'Message Antigravity')!.value).toBe('')

    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_antigravity' ? { ...b, activeSessionId: 'sess_existing' } : b))
      }))
    })
    expect(findByLabel(container, 'Message Antigravity')!.value).toBe('Existing session draft')
  })

  it('ignores a late-finishing attachment read from an unmounted composer after A -> B -> A so newer text in A is not clobbered', async () => {
    mountBot('dot', 'sess_a')
    await act(async () => {
      root.render(createElement(ChatArea))
    })
    await typeInto(findByLabel(container, 'Message Dot')!, 'Original A')

    let finishRead!: (buf: ArrayBuffer) => void
    const slowFile = new File(['x'], 'slow.txt', { type: 'text/plain' })
    vi.spyOn(slowFile, 'arrayBuffer').mockReturnValue(new Promise((resolve) => { finishRead = resolve }))
    await fire(findByLabel(container, 'Message Dot')!, 'paste', { clipboardData: { files: [slowFile] } })
    expect(container.textContent).toContain('slow.txt')

    const switchSession = async (sessionId: string) => {
      await act(async () => {
        useBotStore.setState((s) => ({
          bots: s.bots.map((b) => (b.id === 'bot_dot' ? { ...b, activeSessionId: sessionId } : b))
        }))
      })
    }
    await switchSession('sess_b')
    await switchSession('sess_a')
    const remountedA = findByLabel(container, 'Message Dot')!
    expect(remountedA.value).toBe('Original A')
    await typeInto(remountedA, 'Original A — newer edit')

    // The first (now unmounted) sess_a composer finishes reading slow.txt.
    await act(async () => {
      finishRead(new Uint8Array([120]).buffer)
      await Promise.resolve()
    })

    await switchSession('sess_b')
    await switchSession('sess_a')
    expect(findByLabel(container, 'Message Dot')!.value).toBe('Original A — newer edit')
  })

  it('does not clobber an existing session draft when returning from an unsubmitted empty fresh chat', async () => {
    mountBot('antigravity', 'sess_a')
    await act(async () => {
      root.render(createElement(ChatArea))
    })
    await typeInto(findByLabel(container, 'Message Antigravity')!, 'Draft for A')

    await act(async () => {
      useBotStore.getState().startNewAntigravitySession('bot_antigravity')
    })
    expect(useBotStore.getState().bots[0]?.activeSessionId).toBeUndefined()
    expect(findByLabel(container, 'Message Antigravity')!.value).toBe('')
    await typeInto(findByLabel(container, 'Message Antigravity')!, 'Unsent new-chat draft')

    // Switching back to sess_a restores its populated transcript alongside activeSessionId.
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_antigravity' ? { ...b, activeSessionId: 'sess_a' } : b)),
        messages: {
          ...s.messages,
          bot_antigravity: [
            { id: 'a_user', botId: 'bot_antigravity', accountId: 'acc_1', role: 'user', text: 'Earlier question', createdAt: 1 },
            { id: 'a_bot', botId: 'bot_antigravity', accountId: 'acc_1', role: 'bot', text: 'Earlier answer', createdAt: 2 }
          ]
        }
      }))
    })
    expect(findByLabel(container, 'Message Antigravity')!.value).toBe('Draft for A')

    // Navigating away and back again still finds Draft for A intact (it was never overwritten).
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_antigravity' ? { ...b, activeSessionId: 'sess_b' } : b))
      }))
    })
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot_antigravity' ? { ...b, activeSessionId: 'sess_a' } : b))
      }))
    })
    expect(findByLabel(container, 'Message Antigravity')!.value).toBe('Draft for A')
  })

  it('shows a localized alert with Retry when Muse new-session creation fails and recovers on Retry (#294)', async () => {
    const startSession = vi.fn()
      .mockRejectedValueOnce(new Error("Error invoking remote method 'bothub:muse:sessions:start': Error: invalid session origin or lifecycle"))
      .mockResolvedValueOnce({ sessionId: 'sess_new' })
    const win = window as unknown as { electron?: unknown }
    const previousElectron = win.electron
    win.electron = { muse: { startSession } }
    try {
      mountBot('meta-muse', 'sess_existing')
      await act(async () => {
        root.render(createElement(ChatArea))
      })

      await act(async () => {
        await useBotStore.getState().startNewMuseSession('bot_meta-muse')
      })
      expect(useBotStore.getState().bots[0]?.activeSessionId).toBe('sess_existing')
      expect(useBotStore.getState().messages['bot_meta-muse']?.map((m) => m.text)).toEqual(['Hi'])

      const alertText = () => allNodes(container).find((n) => n.attributes?.['role'] === 'alert')?.textContent ?? ''
      expect(alertText()).toContain('invalid session origin or lifecycle')
      expect(alertText()).toContain('Your current chat is still open.')

      await act(async () => {
        usePrefsStore.setState({ locale: 'zh' })
      })
      expect(alertText()).toContain('无法新建会话')
      expect(alertText()).toContain('当前对话保持不变')
      const retryZh = allNodes(container).find((n) => n.nodeName === 'BUTTON' && n.textContent === '重试')
      expect(retryZh).toBeDefined()

      await act(async () => {
        usePrefsStore.setState({ locale: 'en' })
      })
      const retryButton = allNodes(container).find((n) => n.nodeName === 'BUTTON' && n.textContent === 'Retry')!
      expect(retryButton).toBeDefined()
      await act(async () => {
        retryButton.dispatchEvent(new Event('click', { bubbles: true }))
        await Promise.resolve()
      })

      expect(startSession).toHaveBeenCalledTimes(2)
      expect(useBotStore.getState().bots[0]?.activeSessionId).toBe('sess_new')
      expect(useBotStore.getState().messages['bot_meta-muse']).toEqual([])
      expect(alertText()).toBe('')
    } finally {
      win.electron = previousElectron
    }
  })

  it('unwraps Muse JSON errors and re-localizes client-side failure reasons on locale switch (#294 review)', async () => {
    const startSession = vi.fn()
      .mockRejectedValueOnce(new Error('Error invoking remote method \'bothub:muse:sessions:start\': Error: session.start: HTTP 400 {"ok":false,"error":{"code":"invalid_session","message":"invalid session origin or lifecycle"}}'))
      .mockResolvedValueOnce({ sessionId: null })
    const win = window as unknown as { electron?: unknown }
    const previousElectron = win.electron
    win.electron = { muse: { startSession } }
    try {
      mountBot('meta-muse', 'sess_existing')
      await act(async () => {
        root.render(createElement(ChatArea))
      })
      const alertText = () => allNodes(container).find((n) => n.attributes?.['role'] === 'alert')?.textContent ?? ''

      await act(async () => {
        await useBotStore.getState().startNewMuseSession('bot_meta-muse')
      })
      expect(alertText()).toContain('invalid session origin or lifecycle')
      expect(alertText()).not.toContain('"ok":false')
      expect(alertText()).not.toContain('Error invoking remote method')

      await act(async () => {
        await useBotStore.getState().startNewMuseSession('bot_meta-muse')
      })
      expect(alertText()).toContain('Muse returned no session ID')

      await act(async () => {
        usePrefsStore.setState({ locale: 'zh' })
      })
      expect(alertText()).toContain('Muse 未返回会话 ID')
      expect(alertText()).toContain('无法新建会话')
      expect(alertText()).not.toContain('Muse returned no session ID')
    } finally {
      win.electron = previousElectron
    }
  })
})

function findByTestId(root: TestNode, testId: string): TestNode | undefined {
  return allNodes(root).find((node) => node.attributes?.['data-testid'] === testId)
}

function parseRouteKeyTuple(routeKey: string): BotRouteTuple {
  const [hubId, providerId, accountId, botId] = routeKey.split('::')
  return {
    hubId: hubId!,
    providerId: providerId as BotRouteTuple['providerId'],
    accountId: accountId!,
    botId: botId!
  }
}

describe('ChatArea Hub delegation conversation binding (RHEA-862)', () => {
  const HUB_ID = 'hub-rhea-862'
  const ACCOUNT_A = 'acct-a'
  const ACCOUNT_B = 'acct-b'
  const DEVICE_ID = 'dev-mac-862'
  const SCOPE_KEY_A = `${HUB_ID}::${ACCOUNT_A}`

  const originalLocale = usePrefsStore.getState().locale
  const originalHubState = {
    profiles: useHubConnectionStore.getState().profiles,
    activeProfileId: useHubConnectionStore.getState().activeProfileId,
    activeAccountId: useHubConnectionStore.getState().activeAccountId,
    scopedData: useHubConnectionStore.getState().scopedData
  }

  let container: TestNode
  let root: Root

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
    container = document.createElement('div') as unknown as TestNode
    document.body.appendChild(container as unknown as Node)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    ;(container as unknown as Node).parentNode?.removeChild(container as unknown as Node)
    flushWorkspacePersistence()
    usePrefsStore.setState({ locale: originalLocale })
    useHubConnectionStore.setState(originalHubState)
  })

  function makeGrokBot(overrides: Partial<Bot> = {}): Bot {
    return {
      id: 'bot_grok_primary',
      name: 'Grok',
      emoji: '',
      description: '',
      platformId: 'grok',
      groupId: 'g1',
      accountIds: ['acc_grok_1'],
      activeAccountId: 'acc_grok_1',
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0,
      ...overrides
    }
  }

  function makeGrokAccount(id = 'acc_grok_1'): BotAccount {
    return { id, platformId: 'grok', status: 'online', handle: '@grok', displayName: 'Grok User' }
  }

  function makeDelegation(sourceConversationId: string, instruction: string): HubDelegationView {
    return {
      delegationId: `del_${sourceConversationId}`,
      hubId: HUB_ID,
      sourceConversationId,
      delegationConversationId: `conv_del_${sourceConversationId}`,
      callerAccountId: ACCOUNT_A,
      callerActorId: 'owner-a',
      targetRoute: {
        hubId: HUB_ID,
        providerId: 'gemini',
        accountId: ACCOUNT_A,
        botId: 'cloud-gemini-1'
      },
      targetRouteKey: `${HUB_ID}::gemini::${ACCOUNT_A}::cloud-gemini-1`,
      targetDisplayName: 'Gemini',
      targetAccountAlias: 'acct-a',
      targetProviderId: 'gemini',
      locality: 'cloud_bot',
      instruction,
      status: 'completed',
      replyText: 'Gemini marker reply',
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_001_000
    }
  }

  function configureHubState(input: {
    readonly activeConversationId: string | null
    readonly previews: readonly HubConversationPreview[]
    readonly delegations: readonly HubDelegationView[]
  }) {
    const session: PairedAccountSession = {
      accountId: ACCOUNT_A,
      tenantId: 'tenant-1',
      ownerId: 'owner-a',
      deviceId: DEVICE_ID,
      deviceName: 'MacBook',
      deviceKeyFingerprint: 'fp-1',
      sessionId: 'sess-hub-1',
      accessToken: 'tok-access',
      refreshToken: 'tok-refresh',
      accessExpiresAtMs: Date.now() + 3600_000,
      refreshExpiresAtMs: Date.now() + 86400_000,
      scopes: ['chat'],
      pairedAtMs: 1_700_000_000_000
    }
    const profile: HubServerProfile = {
      id: 'profile-1',
      displayName: 'Test Hub',
      endpointUrl: 'https://hub.example.test',
      wsUrl: 'wss://hub.example.test/ws',
      hubId: HUB_ID,
      hubVersion: '1.0.0',
      protocolVersion: '1',
      minClientVersion: '0.1.0',
      compatibility: null,
      latencyMs: 10,
      serverTimeMs: 1_700_000_000_000,
      clockOffsetMs: 0,
      tlsEnabled: true,
      connectionState: 'connected',
      lastError: null,
      lastProbedAtMs: 1_700_000_000_000,
      accounts: [session]
    }
    const scoped: ScopedHubData = {
      hubId: HUB_ID,
      accountId: ACCOUNT_A,
      previews: input.previews,
      conversationsById: {},
      messagesByConversationId: {},
      cursorsByConversationId: {},
      bots: [],
      nodes: [],
      policy: {
        hubId: HUB_ID,
        tenantId: 'tenant-1',
        accountId: ACCOUNT_A,
        accountAlias: 'acct-a',
        providerId: 'grok',
        ownerId: 'owner-a',
        collaborationMode: 'isolated_account',
        workspaceMode: 'isolated_account',
        revision: 'rev-1',
        denied: [],
        updatedAtMs: 1_700_000_000_000
      },
      workspaceContacts: [],
      delegations: input.delegations,
      offlineOutbox: [],
      activeConversationId: input.activeConversationId,
      lastCollaborationImpact: null,
      offlineNodeAlert: null,
      lastSyncedAtMs: 1_700_000_000_000
    }
    useHubConnectionStore.setState({
      profiles: [profile],
      activeProfileId: profile.id,
      activeAccountId: ACCOUNT_A,
      scopedData: { [SCOPE_KEY_A]: scoped }
    })
  }

  async function renderAndFlushRouteMapping() {
    await act(async () => {
      root.render(createElement(ChatArea))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }

  async function updateHubStateAndFlush(input: {
    readonly activeConversationId: string | null
    readonly previews: readonly HubConversationPreview[]
    readonly delegations: readonly HubDelegationView[]
  }) {
    await act(async () => {
      configureHubState(input)
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }

  it('does not fall back to previews[0] when activeConversationId is null (no FriendDelegationBar, no dmDelegations)', async () => {
    const bot = makeGrokBot()
    const account = makeGrokAccount()
    const mapping = await buildLocalRouteMapping(HUB_ID, ACCOUNT_A, DEVICE_ID, [bot], {
      [account.id]: account
    })
    const grokRoute = parseRouteKeyTuple(mapping.localBotIdToRouteKey.get(bot.id)!)

    useBotStore.setState({
      bots: [bot],
      selectedBotId: bot.id,
      accounts: { [account.id]: account },
      messages: { [bot.id]: [] },
      typing: {},
      replyingTo: {},
      webSessionOpen: false,
      webSessionByBot: {},
      activeDocument: null
    })
    configureHubState({
      activeConversationId: null,
      previews: [
        {
          conversationId: 'conv-first-preview',
          kind: 'dm',
          surface: 'inbox',
          title: 'Grok',
          primaryBotRoute: grokRoute,
          lastVisibleSeq: 1,
          lastActivityAtMs: 1,
          unreadCount: 0,
          pinned: false
        }
      ],
      delegations: [makeDelegation('conv-first-preview', 'Leaked previews[0] delegation')]
    })

    await renderAndFlushRouteMapping()

    expect(findByTestId(container, 'friend-delegation-bar')).toBeUndefined()
    expect(findByTestId(container, 'dm-delegation-traces')).toBeUndefined()
    expect(container.textContent).not.toContain('Leaked previews[0] delegation')
  })

  it('fails closed when activeConversationId points to a group chat or another bot DM', async () => {
    const bot = makeGrokBot()
    const account = makeGrokAccount()
    const mapping = await buildLocalRouteMapping(HUB_ID, ACCOUNT_A, DEVICE_ID, [bot], {
      [account.id]: account
    })
    const grokRoute = parseRouteKeyTuple(mapping.localBotIdToRouteKey.get(bot.id)!)

    useBotStore.setState({
      bots: [bot],
      selectedBotId: bot.id,
      accounts: { [account.id]: account },
      messages: { [bot.id]: [] },
      typing: {},
      replyingTo: {},
      webSessionOpen: false,
      webSessionByBot: {},
      activeDocument: null
    })

    // Case 1: group conversation
    configureHubState({
      activeConversationId: 'conv-group-1',
      previews: [
        {
          conversationId: 'conv-group-1',
          kind: 'group',
          surface: 'inbox',
          title: 'Team Room',
          primaryBotRoute: grokRoute,
          lastVisibleSeq: 2,
          lastActivityAtMs: 2,
          unreadCount: 0,
          pinned: false
        }
      ],
      delegations: [makeDelegation('conv-group-1', 'Group delegation leak')]
    })
    await renderAndFlushRouteMapping()
    expect(findByTestId(container, 'friend-delegation-bar')).toBeUndefined()
    expect(findByTestId(container, 'dm-delegation-traces')).toBeUndefined()

    // Case 2: another bot's DM
    await updateHubStateAndFlush({
      activeConversationId: 'conv-other-bot-dm',
      previews: [
        {
          conversationId: 'conv-other-bot-dm',
          kind: 'dm',
          surface: 'inbox',
          title: 'Gemini',
          primaryBotRoute: {
            hubId: HUB_ID,
            providerId: 'gemini',
            accountId: ACCOUNT_A,
            botId: 'cloud-gemini-1'
          },
          lastVisibleSeq: 2,
          lastActivityAtMs: 2,
          unreadCount: 0,
          pinned: false
        }
      ],
      delegations: [makeDelegation('conv-other-bot-dm', 'Other bot DM delegation leak')]
    })
    expect(findByTestId(container, 'friend-delegation-bar')).toBeUndefined()
    expect(findByTestId(container, 'dm-delegation-traces')).toBeUndefined()
  })

  it('fails closed when activeConversationId points to a cross-account or duplicate-name bot with a different route (no displayName fallback)', async () => {
    const bot = makeGrokBot({ id: 'bot_grok_1', name: 'Grok', activeAccountId: 'acc_grok_1' })
    const dupNameBot = makeGrokBot({ id: 'bot_grok_2', name: 'Grok', activeAccountId: 'acc_grok_2' })
    const acc1 = makeGrokAccount('acc_grok_1')
    const acc2 = makeGrokAccount('acc_grok_2')
    const mappingA = await buildLocalRouteMapping(HUB_ID, ACCOUNT_A, DEVICE_ID, [bot, dupNameBot], {
      [acc1.id]: acc1,
      [acc2.id]: acc2
    })
    const mappingB = await buildLocalRouteMapping(HUB_ID, ACCOUNT_B, DEVICE_ID, [bot], {
      [acc1.id]: acc1
    })
    const dupRouteA = parseRouteKeyTuple(mappingA.localBotIdToRouteKey.get(dupNameBot.id)!)
    const crossAccountRouteB = parseRouteKeyTuple(mappingB.localBotIdToRouteKey.get(bot.id)!)

    useBotStore.setState({
      bots: [bot, dupNameBot],
      selectedBotId: bot.id,
      accounts: { [acc1.id]: acc1, [acc2.id]: acc2 },
      messages: { [bot.id]: [] },
      typing: {},
      replyingTo: {},
      webSessionOpen: false,
      webSessionByBot: {},
      activeDocument: null
    })

    // Duplicate displayName ("Grok") with different route
    configureHubState({
      activeConversationId: 'conv-dup-name',
      previews: [
        {
          conversationId: 'conv-dup-name',
          kind: 'dm',
          surface: 'inbox',
          title: 'Grok',
          primaryBotRoute: dupRouteA,
          lastVisibleSeq: 1,
          lastActivityAtMs: 1,
          unreadCount: 0,
          pinned: false
        }
      ],
      delegations: [makeDelegation('conv-dup-name', 'Duplicate name route leak')]
    })
    await renderAndFlushRouteMapping()
    expect(findByTestId(container, 'friend-delegation-bar')).toBeUndefined()
    expect(findByTestId(container, 'dm-delegation-traces')).toBeUndefined()

    // Cross-account DM with same displayName ("Grok")
    await updateHubStateAndFlush({
      activeConversationId: 'conv-cross-acct',
      previews: [
        {
          conversationId: 'conv-cross-acct',
          kind: 'dm',
          surface: 'inbox',
          title: 'Grok',
          primaryBotRoute: crossAccountRouteB,
          lastVisibleSeq: 1,
          lastActivityAtMs: 1,
          unreadCount: 0,
          pinned: false
        }
      ],
      delegations: [makeDelegation('conv-cross-acct', 'Cross account leak')]
    })
    expect(findByTestId(container, 'friend-delegation-bar')).toBeUndefined()
    expect(findByTestId(container, 'dm-delegation-traces')).toBeUndefined()
  })

  it('mounts FriendDelegationBar and shows dmDelegations when activeConversationId exactly matches current bot same-account 1:1 DM', async () => {
    const bot = makeGrokBot()
    const account = makeGrokAccount()
    const mapping = await buildLocalRouteMapping(HUB_ID, ACCOUNT_A, DEVICE_ID, [bot], {
      [account.id]: account
    })
    const grokRoute = parseRouteKeyTuple(mapping.localBotIdToRouteKey.get(bot.id)!)

    useBotStore.setState({
      bots: [bot],
      selectedBotId: bot.id,
      accounts: { [account.id]: account },
      messages: { [bot.id]: [] },
      typing: {},
      replyingTo: {},
      webSessionOpen: false,
      webSessionByBot: {},
      activeDocument: null
    })
    configureHubState({
      activeConversationId: 'conv-grok-dm-exact',
      previews: [
        {
          conversationId: 'conv-other-preview',
          kind: 'dm',
          surface: 'inbox',
          title: 'Other Bot',
          primaryBotRoute: {
            hubId: HUB_ID,
            providerId: 'gemini',
            accountId: ACCOUNT_A,
            botId: 'cloud-gemini-1'
          },
          lastVisibleSeq: 1,
          lastActivityAtMs: 1,
          unreadCount: 0,
          pinned: false
        },
        {
          conversationId: 'conv-grok-dm-exact',
          kind: 'dm',
          surface: 'inbox',
          title: 'Grok',
          primaryBotRoute: grokRoute,
          lastVisibleSeq: 2,
          lastActivityAtMs: 2,
          unreadCount: 0,
          pinned: false
        }
      ],
      delegations: [
        makeDelegation('conv-other-preview', 'Unrelated delegation'),
        makeDelegation('conv-grok-dm-exact', 'Exact matched DM delegation')
      ]
    })

    await renderAndFlushRouteMapping()

    expect(findByTestId(container, 'friend-delegation-bar')).toBeDefined()
    const traces = findByTestId(container, 'dm-delegation-traces')
    expect(traces).toBeDefined()
    expect(traces?.textContent).toContain('Exact matched DM delegation')
    expect(traces?.textContent).not.toContain('Unrelated delegation')

    // Switching to another local bot whose route does NOT match activeConversationId immediately unmounts both
    const secondBot = makeGrokBot({ id: 'bot_grok_other', name: 'Grok', activeAccountId: 'acc_grok_2' })
    const secondAcc = makeGrokAccount('acc_grok_2')
    await act(async () => {
      useBotStore.setState((s) => ({
        bots: [...s.bots, secondBot],
        selectedBotId: secondBot.id,
        accounts: { ...s.accounts, [secondAcc.id]: secondAcc },
        messages: { ...s.messages, [secondBot.id]: [] }
      }))
    })
    expect(findByTestId(container, 'friend-delegation-bar')).toBeUndefined()
    expect(findByTestId(container, 'dm-delegation-traces')).toBeUndefined()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
    expect(findByTestId(container, 'friend-delegation-bar')).toBeUndefined()
    expect(findByTestId(container, 'dm-delegation-traces')).toBeUndefined()
  })

  it('offers the synced DM for a local Grok chat only as far as the Hub state allows (RHEA-860)', async () => {
    const bot = makeGrokBot()
    const account = makeGrokAccount()
    const mapping = await buildLocalRouteMapping(HUB_ID, ACCOUNT_A, DEVICE_ID, [bot], { [account.id]: account })
    const routeKey = mapping.localBotIdToRouteKey.get(bot.id)!
    const route = parseRouteKeyTuple(routeKey)
    const originalOpen = useHubConnectionStore.getState().openDirectDm
    const originalWs = useHubConnectionStore.getState().wsStatus
    if (!document.querySelector) Object.assign(document, { querySelector: () => null })
    const openDirectDm = vi.fn<typeof originalOpen>(async () => ({ ok: false, error: 'offline' }))
    useUnifiedSurfaceStore.setState({ activeSurface: 'bot' })
    useBotStore.setState({
      bots: [bot], selectedBotId: bot.id, accounts: { [account.id]: account }, messages: { [bot.id]: [] },
      typing: {}, replyingTo: {}, webSessionOpen: false, webSessionByBot: {}, activeDocument: null,
      settingsOpen: false, canvasOpen: false, liveRunsOpen: false
    })
    const entry = () => findByTestId(container, 'continue-in-synced-dm')
    const button = () => allNodes(entry()!).find((n) => n.nodeName === 'BUTTON')
    const setBots = (bots: readonly unknown[]) =>
      act(async () => {
        useHubConnectionStore.setState((s) => ({
          scopedData: { [SCOPE_KEY_A]: { ...s.scopedData[SCOPE_KEY_A]!, bots: bots as ScopedHubData['bots'] } }
        }))
      })
    const click = () =>
      act(async () => {
        const propsKey = Object.keys(button()!).find((k) => k.startsWith('__reactProps$'))!
        ;(button() as unknown as Record<string, { onClick: () => void }>)[propsKey]!.onClick()
      })
    try {
      // No Hub: people who only use local chats see nothing.
      useHubConnectionStore.setState({ profiles: [], activeProfileId: null, activeAccountId: null, scopedData: {} })
      await renderAndFlushRouteMapping()
      expect(entry()).toBeUndefined()

      // Paired but disconnected: explained, with nothing to press.
      useHubConnectionStore.setState({ wsStatus: 'disconnected', openDirectDm })
      await updateHubStateAndFlush({ activeConversationId: null, previews: [], delegations: [] })
      // The route key is hashed asynchronously, so wait for it instead of a fixed delay.
      await vi.waitFor(() => act(async () => expect(entry()).toBeDefined()))
      expect(entry()?.textContent).toContain('Connect to the Hub')
      expect(button()).toBeUndefined()

      // Connected, but this bot is not on the Hub.
      await act(async () => useHubConnectionStore.setState({ wsStatus: 'connected' }))
      expect(button()?.textContent).toBe('Set up sync')

      // Another account's route is not a target; unauthorized Grok prompts enabling in Bot details;
      // authorized owner_only Grok routes to Continue in synced chat.
      const synced = { route, routeKey, providerId: 'grok', displayName: 'Grok', enabled: true }
      await setBots([{ ...synced, route: { ...route, accountId: ACCOUNT_B } }])
      expect(button()?.textContent).toBe('Set up sync')
      await setBots([{ ...synced, visibilityScope: 'owner_only', mainSessionDirectDmAuthorized: false }])
      expect(button()?.textContent).toBe('Enable in Bot details')
      await setBots([{ ...synced, visibilityScope: 'owner_only', mainSessionDirectDmAuthorized: true, mainSessionAuthVersion: 1 }])
      expect(button()?.textContent).toBe('Continue in synced chat')

      await click()
      expect(openDirectDm).toHaveBeenCalledWith(
        expect.objectContaining({ targetRoute: route, targetRouteKey: routeKey })
      )
      expect(useUnifiedSurfaceStore.getState().activeSurface).toBe('bot')

      openDirectDm.mockImplementation(async ({ shouldActivate }) => {
        expect(shouldActivate?.()).toBe(true)
        useHubConnectionStore.setState((st) => ({
          scopedData: { [SCOPE_KEY_A]: { ...st.scopedData[SCOPE_KEY_A]!, activeConversationId: 'conv-synced' } }
        }))
        return { ok: true, conversationId: 'conv-synced', created: false, activated: true }
      })
      await click()
      expect(useUnifiedSurfaceStore.getState().activeSurface).toBe('hub-conversation')
    } finally {
      useHubConnectionStore.setState({ openDirectDm: originalOpen, wsStatus: originalWs })
      useUnifiedSurfaceStore.setState({ activeSurface: 'bot' })
    }
  })
})
