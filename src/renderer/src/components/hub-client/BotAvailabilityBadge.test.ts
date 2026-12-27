import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { testDoc, clickNode, findAll } from '@/components/chat/_stage4aTestDom'
import { resolveBotAvailability } from '@shared/hub/botAvailability'
import { BotAvailabilityBadge } from './BotAvailabilityBadge'

const NOW = 1_760_000_000_000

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

afterEach(() => {
  for (const entry of roots) {
    act(() => {
      entry.root.unmount()
    })
    entry.container.parentNode?.removeChild(entry.container)
  }
  roots = []
})

describe('BotAvailabilityBadge (RHEA-658 orthogonal 5-state UI)', () => {
  it('renders quiet neutral text for healthy cloud_ready and local_online states (unslop-ui)', () => {
    const cloudEl = mount(
      createElement(BotAvailabilityBadge, {
        input: {
          providerId: 'gemini',
          locality: 'hub_cloud_connector',
          providerAuthState: 'authenticated',
          nodeHealth: 'offline',
          nowMs: NOW
        },
        variant: 'inline'
      })
    )
    const cloudBadge = findAll(cloudEl, (n) => n.getAttribute('data-availability-state') === 'cloud_ready')[0]
    expect(cloudBadge).toBeDefined()
    expect(cloudEl.textContent).toContain('云端可用')
    expect(cloudEl.textContent).not.toContain('本地节点离线')
    // Normal healthy state stays quiet neutral text (no loud pill background), with restrained green dot
    expect(cloudBadge?.getAttribute('class')).not.toContain('bg-status-online')
    expect(cloudBadge?.getAttribute('data-dot-tone')).toBe('online')
    const cloudDot = findAll(cloudEl, (n) => n.getAttribute('data-testid') === 'availability-status-dot')[0]
    expect(cloudDot?.getAttribute('class')).toContain('bg-status-online')

    const localEl = mount(
      createElement(BotAvailabilityBadge, {
        input: {
          providerId: 'grok',
          locality: 'desktop_local_node',
          providerAuthState: 'authenticated',
          nodeHealth: 'online',
          lastHeartbeatAtMs: NOW - 5_000,
          nowMs: NOW
        },
        variant: 'inline'
      })
    )
    const localBadge = findAll(localEl, (n) => n.getAttribute('data-availability-state') === 'local_online')[0]
    expect(localBadge).toBeDefined()
    expect(localEl.textContent).toContain('本机在线')
    expect(localBadge?.getAttribute('class')).not.toContain('bg-status-online')
    const localDot = findAll(localEl, (n) => n.getAttribute('data-testid') === 'availability-status-dot')[0]
    expect(localDot?.getAttribute('class')).toContain('bg-status-online')
  })

  it('renders semantic warning/error states with error codes and clickable recovery/fallback actions in detailed mode', () => {
    const onRecover = vi.fn()
    const onOpenOfficialWeb = vi.fn()

    const waitingResolution = resolveBotAvailability({
      providerId: 'grok',
      locality: 'desktop_local_node',
      providerAuthState: 'authenticated',
      nodeHealth: 'offline',
      nodeDisplayName: 'Lthero-Desktop',
      nowMs: NOW
    })

    const waitingEl = mount(
      createElement(BotAvailabilityBadge, {
        resolution: waitingResolution,
        variant: 'detailed',
        onRecover,
        onOpenOfficialWeb
      })
    )
    expect(waitingEl.textContent).toContain('等待本地节点')
    expect(waitingEl.textContent).toContain('EXECUTION_NODE_OFFLINE')
    expect(waitingEl.textContent).not.toContain('本机在线')

    const recoverBtn = findAll(
      waitingEl,
      (n) => n.getAttribute('data-testid') === 'bot-availability-recover-grok'
    )[0]
    const webBtn = findAll(
      waitingEl,
      (n) => n.getAttribute('data-testid') === 'bot-availability-web-fallback-grok'
    )[0]
    expect(recoverBtn).toBeDefined()
    expect(webBtn).toBeDefined()

    act(() => {
      if (recoverBtn) clickNode(recoverBtn)
      if (webBtn) clickNode(webBtn)
    })
    expect(onRecover).toHaveBeenCalledTimes(1)
    expect(onOpenOfficialWeb).toHaveBeenCalledWith('https://x.ai/bot')

    const revokedEl = mount(
      createElement(BotAvailabilityBadge, {
        input: {
          providerId: 'gemini',
          locality: 'hub_cloud_connector',
          providerAuthState: 'revoked',
          nowMs: NOW
        },
        variant: 'detailed',
        onRecover
      })
    )
    expect(revokedEl.textContent).toContain('已撤销')
    expect(revokedEl.textContent).toContain('PROVIDER_AUTH_REVOKED')

    const unconnectedEl = mount(
      createElement(BotAvailabilityBadge, {
        input: {
          providerId: 'meta-muse',
          locality: 'desktop_local_node',
          providerAuthState: 'unauthenticated',
          nowMs: NOW
        },
        variant: 'inline'
      })
    )
    expect(unconnectedEl.textContent).toContain('未连接')
  })
})
