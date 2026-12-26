import {
  changeInputValue,
  clickNode,
  FakeNode,
  findAll,
  findByTestId,
  testDoc as doc
} from './_testDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BotDirectoryPanel, isDesktopLocalBotOffline } from './BotDirectoryPanel'
import type { BotDirectoryEntry } from './types'

const SAMPLE_ENTRIES: readonly BotDirectoryEntry[] = [
  {
    botId: 'bot-dot-main',
    name: 'Dot',
    emoji: 'D',
    platformId: 'dot',
    platformName: 'Dot',
    accountId: 'acc-dot-1',
    accountLabel: '主账号',
    accountHandle: 'lthero@personal.example',
    model: 'gpt-5-dot',
    status: 'online',
    groupId: 'grp-core',
    groupName: '核心顾问',
    capabilities: ['analysis', 'search', 'reasoning'],
    enabled: true,
    acceptsDelegation: true,
    callableScope: 'authorized',
    supportsMcpNative: false,
    targetLocality: 'cloud',
    description: '日常主对话伙伴，擅长梳理决策与跨 Bot 综合。'
  },
  {
    botId: 'bot-grok-work',
    name: 'Grok',
    platformId: 'grok',
    platformName: 'Grok Bot',
    accountId: 'acc-grok-work',
    accountLabel: '研发账号',
    accountHandle: '@lthero-dev',
    model: 'grok-4',
    status: 'online',
    groupId: 'grp-eng',
    groupName: '研发评审',
    capabilities: ['coding', 'search', 'execution'],
    enabled: true,
    acceptsDelegation: true,
    callableScope: 'ask',
    supportsMcpNative: true,
    targetLocality: 'cloud'
  },
  {
    botId: 'bot-grok-personal',
    name: 'Grok',
    platformId: 'grok',
    platformName: 'Grok Bot',
    accountId: 'acc-grok-personal',
    accountLabel: '个人实验账号',
    accountHandle: '@lthero-lab',
    model: 'grok-4-mini',
    status: 'offline',
    groupId: 'grp-eng',
    groupName: '研发评审',
    capabilities: ['design', 'analysis', 'multimodal'],
    enabled: true,
    acceptsDelegation: true,
    callableScope: 'none',
    supportsMcpNative: true,
    targetLocality: 'cloud'
  }
]

describe('BotDirectoryPanel', () => {
  let container: FakeNode
  let root: Root

  beforeEach(() => {
    container = doc.createElement('div')
    doc.body.appendChild(container)
    root = createRoot(container as unknown as Element)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.parentNode?.removeChild(container)
  })

  it('renders authorized bots and explicitly disambiguates duplicate names across accounts', () => {
    act(() => {
      root.render(createElement(BotDirectoryPanel, { entries: SAMPLE_ENTRIES }))
    })

    expect(findByTestId(container, 'directory-count')?.textContent).toBe('3 / 3')
    expect(findByTestId(container, 'directory-disambiguate-bot-grok-work')?.textContent).toContain('研发账号')
    expect(findByTestId(container, 'directory-disambiguate-bot-grok-personal')?.textContent).toContain('个人实验账号')
    expect(findByTestId(container, 'directory-account-bot-grok-work')?.textContent).toContain('@lthero-dev')
    expect(findByTestId(container, 'directory-account-bot-grok-personal')?.textContent).toContain('@lthero-lab')
    expect(findByTestId(container, 'directory-disambiguate-bot-dot-main')).toBeUndefined()
  })

  it('filters by group, canonical SSOT capabilities (no redundant mcp_native tag), and search query, and resets empty filter results', () => {
    act(() => {
      root.render(createElement(BotDirectoryPanel, { entries: SAMPLE_ENTRIES }))
    })

    // Confirm redundant `mcp_native` chip is removed (expressed via `supportsMcpNative` badge instead)
    expect(findByTestId(container, 'directory-cap-mcp_native')).toBeUndefined()
    expect(findByTestId(container, 'directory-card-bot-grok-work')?.textContent).toContain('原生 MCP')
    expect(findByTestId(container, 'directory-card-bot-dot-main')?.textContent).toContain('Hub 显式桥接')

    // Filter by aligned PR #6 capability tag "reasoning"
    act(() => {
      clickNode(findByTestId(container, 'directory-cap-reasoning'))
    })
    expect(findByTestId(container, 'directory-count')?.textContent).toBe('1 / 3')
    expect(findByTestId(container, 'directory-card-bot-dot-main')).toBeDefined()

    // Clear capability, then filter by group + execution
    act(() => {
      clickNode(findByTestId(container, 'directory-cap-all'))
      clickNode(findByTestId(container, 'directory-group-grp-eng'))
    })
    expect(findByTestId(container, 'directory-count')?.textContent).toBe('2 / 3')

    act(() => {
      clickNode(findByTestId(container, 'directory-cap-execution'))
    })
    expect(findByTestId(container, 'directory-count')?.textContent).toBe('1 / 3')
    expect(findByTestId(container, 'directory-card-bot-grok-work')).toBeDefined()

    // Search for non-existent handle -> filtered empty state -> reset
    act(() => {
      changeInputValue(findByTestId(container, 'directory-search'), 'nonexistent-handle')
    })
    expect(findByTestId(container, 'directory-filtered-empty')).toBeDefined()

    act(() => {
      clickNode(findByTestId(container, 'directory-reset-filters'))
    })
    expect(findByTestId(container, 'directory-count')?.textContent).toBe('3 / 3')
  })

  it('triggers enable toggle, callable scope change, and delegate/select callbacks', () => {
    const onToggleEnabled = vi.fn()
    const onChangeCallableScope = vi.fn()
    const onSelectBot = vi.fn()
    const onDelegateToBot = vi.fn()

    act(() => {
      root.render(
        createElement(BotDirectoryPanel, {
          entries: SAMPLE_ENTRIES,
          onToggleEnabled,
          onChangeCallableScope,
          onSelectBot,
          onDelegateToBot
        })
      )
    })

    const grokCard = findByTestId(container, 'directory-card-bot-grok-work')!
    const switchBtn = findAll(grokCard, (n) => n.getAttribute('role') === 'switch')[0]
    act(() => {
      clickNode(switchBtn)
    })
    expect(onToggleEnabled).toHaveBeenCalledWith('bot-grok-work', false)

    act(() => {
      changeInputValue(findByTestId(container, 'directory-scope-bot-grok-work'), 'allowlist')
    })
    expect(onChangeCallableScope).toHaveBeenCalledWith('bot-grok-work', 'allowlist')

    act(() => {
      clickNode(findByTestId(container, 'directory-delegate-bot-grok-work'))
    })
    expect(onDelegateToBot).toHaveBeenCalledWith(SAMPLE_ENTRIES[1])

    const disabledDelegateBtn = findByTestId(container, 'directory-delegate-bot-grok-personal')
    expect(disabledDelegateBtn?.disabled).toBe(true)
    act(() => {
      clickNode(disabledDelegateBtn)
    })
    expect(onDelegateToBot).toHaveBeenCalledTimes(1)

    act(() => {
      clickNode(findByTestId(container, 'directory-open-bot-dot-main'))
    })
    expect(onSelectBot).toHaveBeenCalledWith(SAMPLE_ENTRIES[0])
  })

  it('degrades desktop_local bots when desktop node is offline while keeping cloud bots delegatable (§7.2)', () => {
    const onDelegateToBot = vi.fn()
    const mixedEntries: readonly BotDirectoryEntry[] = [
      SAMPLE_ENTRIES[0]!, // cloud online
      {
        botId: 'bot-hermes-local',
        name: 'Hermes Local',
        platformId: 'hermes',
        platformName: 'Hermes',
        accountId: 'acc-hermes-local',
        accountLabel: 'MacBook 本地桥接',
        accountHandle: '127.0.0.1:8642',
        status: 'online',
        groupId: 'grp-local',
        groupName: '本地工具',
        capabilities: ['coding', 'execution'],
        enabled: true,
        acceptsDelegation: true,
        callableScope: 'authorized',
        ownerDeviceId: 'dev-macbook-pro',
        targetLocality: 'desktop_local',
        desktopNodeStatus: 'offline'
      },
      {
        botId: 'bot-orca-online',
        name: 'Orca Studio',
        platformId: 'orca',
        platformName: 'Orca',
        accountId: 'acc-orca-1',
        accountLabel: 'Studio 本地节点',
        accountHandle: 'orca-cli',
        status: 'online',
        groupId: 'grp-local',
        groupName: '本地工具',
        capabilities: ['execution'],
        enabled: true,
        acceptsDelegation: true,
        callableScope: 'authorized',
        ownerDeviceId: 'dev-mac-studio',
        targetLocality: 'desktop_local',
        desktopNodeStatus: 'online'
      }
    ]

    expect(isDesktopLocalBotOffline(mixedEntries[0]!)).toBe(false)
    expect(isDesktopLocalBotOffline(mixedEntries[1]!)).toBe(true)
    expect(isDesktopLocalBotOffline(mixedEntries[2]!)).toBe(false)

    act(() => {
      root.render(
        createElement(BotDirectoryPanel, {
          entries: mixedEntries,
          onDelegateToBot
        })
      )
    })

    // Top-level summary banner appears for offline local nodes
    expect(findByTestId(container, 'directory-desktop-offline-banner')?.textContent).toContain(
      '1 个桌面本地节点 Bot 处于离线降级态'
    )

    // Offline desktop_local bot shows explicit degradation copy, device id, and disabled delegation
    const offlineNotice = findByTestId(container, 'directory-desktop-offline-bot-hermes-local')
    expect(offlineNotice?.textContent).toContain('桌面离线 · 本地能力暂不可用')
    expect(offlineNotice?.textContent).toContain('dev-macbook-pro')
    expect(findByTestId(container, 'directory-locality-bot-hermes-local')?.textContent).toContain('dev-macbook-pro')

    const localDelegateBtn = findByTestId(container, 'directory-delegate-bot-hermes-local')
    expect(localDelegateBtn?.disabled).toBe(true)
    expect(localDelegateBtn?.textContent).toContain('节点离线')
    act(() => {
      clickNode(localDelegateBtn)
    })
    expect(onDelegateToBot).not.toHaveBeenCalled()

    // Cloud bot remains unaffected and delegatable
    expect(findByTestId(container, 'directory-desktop-offline-bot-dot-main')).toBeUndefined()
    expect(findByTestId(container, 'directory-locality-bot-dot-main')?.textContent).toContain('云端可用')
    const cloudDelegateBtn = findByTestId(container, 'directory-delegate-bot-dot-main')
    expect(cloudDelegateBtn?.disabled).toBe(false)
    act(() => {
      clickNode(cloudDelegateBtn)
    })
    expect(onDelegateToBot).toHaveBeenCalledWith(mixedEntries[0])

    // Online desktop_local bot also remains delegatable
    expect(findByTestId(container, 'directory-desktop-offline-bot-orca-online')).toBeUndefined()
    const onlineLocalBtn = findByTestId(container, 'directory-delegate-bot-orca-online')
    expect(onlineLocalBtn?.disabled).toBe(false)
    act(() => {
      clickNode(onlineLocalBtn)
    })
    expect(onDelegateToBot).toHaveBeenCalledWith(mixedEntries[2])
  })

  it('renders empty and error states with retry callback', () => {
    const onRetryLoad = vi.fn()

    act(() => {
      root.render(createElement(BotDirectoryPanel, { entries: [] }))
    })
    expect(findByTestId(container, 'directory-empty-state')).toBeDefined()

    act(() => {
      root.render(
        createElement(BotDirectoryPanel, {
          entries: [],
          error: 'Hub 通讯录服务暂时不可达',
          onRetryLoad
        })
      )
    })
    expect(findByTestId(container, 'directory-error-state')?.textContent).toContain('Hub 通讯录服务暂时不可达')

    act(() => {
      clickNode(findByTestId(container, 'directory-retry-btn'))
    })
    expect(onRetryLoad).toHaveBeenCalledTimes(1)
  })
})
