import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { testDoc, findAll } from '@/components/chat/_stage4aTestDom'
import { usePrefsStore } from '@/store/prefsStore'
import { AccountStatusPill } from './AccountStatusPill'

let roots: Array<{ root: Root; container: ReturnType<typeof testDoc.createElement> }> = []

function mount(el: ReturnType<typeof createElement>) {
  const container = testDoc.createElement('div')
  testDoc.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  act(() => {
    root.render(el)
  })
  roots.push({ root, container })
  return container
}

const initialLocale = usePrefsStore.getState().locale

beforeEach(() => {
  usePrefsStore.setState({ locale: 'zh' })
})

afterEach(() => {
  for (const entry of roots) {
    act(() => {
      entry.root.unmount()
    })
    entry.container.parentNode?.removeChild(entry.container)
  }
  roots = []
  usePrefsStore.setState({ locale: initialLocale })
})

describe('AccountStatusPill (RHEA-743 orthogonal gateway + run state UI)', () => {
  it('never renders green dot or Idle when Muse is waiting for gateway', () => {
    const el = mount(
      createElement(AccountStatusPill, {
        account: {
          platformId: 'meta-muse',
          status: 'connecting',
          gatewayState: 'connecting',
          runState: 'idle',
          statusDetail: 'Waiting for muse.ai gateway…'
        },
        variant: 'badge'
      })
    )
    const rootNode = findAll(el, (n) => n.getAttribute('data-testid') === 'account-status-pill-meta-muse')[0]
    expect(rootNode?.getAttribute('data-gateway-state')).toBe('connecting')
    expect(rootNode?.getAttribute('data-dot-tone')).toBe('attention')
    expect(rootNode?.getAttribute('data-ready')).toBe('false')

    const dot = findAll(el, (n) => n.getAttribute('data-testid') === 'account-status-dot')[0]
    expect(dot?.getAttribute('class')).toContain('bg-status-attention')
    expect(dot?.getAttribute('class')).toContain('motion-reduce:animate-none')
    expect(dot?.getAttribute('class')).not.toContain('bg-status-online')

    expect(el.textContent).toContain('等待网关')
    expect(el.textContent).not.toContain('空闲')
    expect(findAll(el, (n) => n.getAttribute('data-testid') === 'account-run-badge')).toHaveLength(0)
  })

  it('defensively guards legacy online + Waiting for muse.ai gateway… against green dot or Idle', () => {
    const el = mount(
      createElement(AccountStatusPill, {
        account: {
          platformId: 'meta-muse',
          status: 'online',
          statusDetail: 'Waiting for muse.ai gateway…'
        },
        variant: 'badge'
      })
    )
    const dot = findAll(el, (n) => n.getAttribute('data-testid') === 'account-status-dot')[0]
    expect(dot?.getAttribute('data-dot-tone')).toBe('attention')
    expect(dot?.getAttribute('class')).not.toContain('bg-status-online')
    expect(el.textContent).toContain('等待网关')
    expect(el.textContent).not.toContain('空闲')
  })

  it('renders green dot and separate run badge ONLY when gateway is confirmed ready', () => {
    const idleEl = mount(
      createElement(AccountStatusPill, {
        account: {
          platformId: 'meta-muse',
          status: 'online',
          gatewayState: 'ready',
          runState: 'idle'
        },
        variant: 'badge'
      })
    )
    const idleDot = findAll(idleEl, (n) => n.getAttribute('data-testid') === 'account-status-dot')[0]
    expect(idleDot?.getAttribute('data-dot-tone')).toBe('online')
    expect(idleDot?.getAttribute('class')).toContain('bg-status-online')
    expect(idleEl.textContent).toContain('已就绪')
    expect(idleEl.textContent).toContain('空闲')

    const runningEl = mount(
      createElement(AccountStatusPill, {
        account: {
          platformId: 'meta-muse',
          status: 'busy',
          gatewayState: 'ready',
          runState: 'running'
        },
        variant: 'badge'
      })
    )
    const runBadge = findAll(runningEl, (n) => n.getAttribute('data-testid') === 'account-run-badge')[0]
    expect(runBadge?.getAttribute('data-run-state')).toBe('running')
    expect(runningEl.textContent).toContain('已就绪')
    expect(runningEl.textContent).toContain('运行中')
  })

  it('distinguishes expired auth, proxy error, and offline clearly', () => {
    const expiredEl = mount(
      createElement(AccountStatusPill, {
        account: {
          platformId: 'dot',
          status: 'offline',
          gatewayState: 'awaiting_auth',
          statusDetail: 'HTTP 401 session expired'
        },
        variant: 'badge'
      })
    )
    expect(expiredEl.textContent).toContain('授权已失效')
    expect(
      findAll(expiredEl, (n) => n.getAttribute('data-testid') === 'account-status-dot')[0]?.getAttribute('class')
    ).toContain('bg-status-error')

    const proxyEl = mount(
      createElement(AccountStatusPill, {
        account: {
          platformId: 'meta-muse',
          status: 'error',
          gatewayState: 'error',
          statusDetail: 'ERR_PROXY_CONNECTION_FAILED'
        },
        variant: 'badge'
      })
    )
    expect(proxyEl.textContent).toContain('代理异常')

    const offlineEl = mount(
      createElement(AccountStatusPill, {
        account: {
          platformId: 'grok',
          status: 'offline',
          gatewayState: 'offline'
        },
        variant: 'badge'
      })
    )
    expect(offlineEl.textContent).toContain('离线')
    expect(
      findAll(offlineEl, (n) => n.getAttribute('data-testid') === 'account-status-dot')[0]?.getAttribute('class')
    ).toContain('bg-status-offline')
  })
})
