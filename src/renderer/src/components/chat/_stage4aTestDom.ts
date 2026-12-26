import { FakeNode, testDoc } from '@/components/hub/_testDom'

const memStorage = new Map<string, string>()
export const stage4aLocalStorage = {
  getItem: (key: string) => memStorage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    memStorage.set(key, String(value))
  },
  removeItem: (key: string) => {
    memStorage.delete(key)
  },
  clear: () => {
    memStorage.clear()
  },
  key: (index: number) => [...memStorage.keys()][index] ?? null,
  get length() {
    return memStorage.size
  }
}

function patchFakeNodePrototype() {
  const proto = FakeNode.prototype as unknown as Record<string, unknown>
  if (!proto.querySelector) {
    proto.querySelector = function querySelector(this: FakeNode) {
      return null
    }
  }
  if (!proto.querySelectorAll) {
    proto.querySelectorAll = function querySelectorAll(this: FakeNode) {
      return []
    }
  }
  if (!proto.getBoundingClientRect) {
    proto.getBoundingClientRect = function getBoundingClientRect() {
      return { left: 0, top: 0, width: 100, height: 32, right: 100, bottom: 32 }
    }
  }
  if (!proto.scrollIntoView) {
    proto.scrollIntoView = function scrollIntoView() {}
  }
  if (!proto.append) {
    proto.append = function append(this: FakeNode, ...nodes: Array<FakeNode | string>) {
      for (const item of nodes) {
        this.appendChild(typeof item === 'string' ? this.ownerDocument.createTextNode(item) : item)
      }
    }
  }
  if (!proto.replaceChildren) {
    proto.replaceChildren = function replaceChildren(this: FakeNode, ...nodes: Array<FakeNode | string>) {
      for (const child of [...this.childNodes]) this.removeChild(child)
      for (const item of nodes) {
        this.appendChild(typeof item === 'string' ? this.ownerDocument.createTextNode(item) : item)
      }
    }
  }
  if (!proto.remove) {
    proto.remove = function remove(this: FakeNode) {
      this.parentNode?.removeChild(this)
    }
  }
  if (!proto.setAttributeNS) {
    proto.setAttributeNS = function setAttributeNS(this: FakeNode, _ns: string | null, name: string, value: unknown) {
      this.setAttribute(name, value)
    }
  }
  if (!proto.focus) {
    proto.focus = function focus() {}
  }
}

patchFakeNodePrototype()

const docEl = testDoc.documentElement as unknown as Record<string, unknown>
if (!docEl.dataset) docEl.dataset = { theme: 'light' }

const docAny = testDoc as unknown as Record<string, unknown>
if (!docAny.querySelector) docAny.querySelector = () => null
if (!docAny.querySelectorAll) docAny.querySelectorAll = () => []
if (docAny.visibilityState === undefined) docAny.visibilityState = 'visible'
if (!docAny.hasFocus) docAny.hasFocus = () => true

class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

Object.assign(globalThis, {
  localStorage: stage4aLocalStorage,
  MutationObserver: NoopObserver,
  ResizeObserver: NoopObserver,
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id)
})

if (typeof globalThis.window !== 'undefined') {
  Object.assign(globalThis.window as unknown as Record<string, unknown>, {
    localStorage: stage4aLocalStorage,
    MutationObserver: NoopObserver,
    ResizeObserver: NoopObserver,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {}
    })
  })
}

export { testDoc, clickNode, findAll, findByTestId } from '@/components/hub/_testDom'
