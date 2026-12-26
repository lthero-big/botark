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
import { BotDirectoryPanel } from './BotDirectoryPanel'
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
    capabilities: ['analysis', 'search'],
    enabled: true,
    acceptsDelegation: true,
    callableScope: 'authorized',
    supportsMcpNative: false,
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
    supportsMcpNative: true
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
    capabilities: ['design', 'analysis'],
    enabled: true,
    acceptsDelegation: true,
    callableScope: 'none',
    supportsMcpNative: true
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
    // Duplicate "Grok" entries must show explicit disambiguation badge + account handles
    expect(findByTestId(container, 'directory-disambiguate-bot-grok-work')?.textContent).toContain('研发账号')
    expect(findByTestId(container, 'directory-disambiguate-bot-grok-personal')?.textContent).toContain('个人实验账号')
    expect(findByTestId(container, 'directory-account-bot-grok-work')?.textContent).toContain('@lthero-dev')
    expect(findByTestId(container, 'directory-account-bot-grok-personal')?.textContent).toContain('@lthero-lab')
    // Unique name "Dot" does not show duplicate warning badge
    expect(findByTestId(container, 'directory-disambiguate-bot-dot-main')).toBeUndefined()
  })

  it('filters by group, capability, and search query, and resets empty filter results', () => {
    act(() => {
      root.render(createElement(BotDirectoryPanel, { entries: SAMPLE_ENTRIES }))
    })

    // Filter by group
    act(() => {
      clickNode(findByTestId(container, 'directory-group-grp-eng'))
    })
    expect(findByTestId(container, 'directory-count')?.textContent).toBe('2 / 3')
    expect(findByTestId(container, 'directory-card-bot-dot-main')).toBeUndefined()

    // Filter further by capability "coding"
    act(() => {
      clickNode(findByTestId(container, 'directory-cap-coding'))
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

    // Toggle switch for bot-grok-work
    const grokCard = findByTestId(container, 'directory-card-bot-grok-work')!
    const switchBtn = findAll(grokCard, (n) => n.getAttribute('role') === 'switch')[0]
    act(() => {
      clickNode(switchBtn)
    })
    expect(onToggleEnabled).toHaveBeenCalledWith('bot-grok-work', false)

    // Change callable scope
    act(() => {
      changeInputValue(findByTestId(container, 'directory-scope-bot-grok-work'), 'allowlist')
    })
    expect(onChangeCallableScope).toHaveBeenCalledWith('bot-grok-work', 'allowlist')

    // Delegate enabled bot succeeds
    act(() => {
      clickNode(findByTestId(container, 'directory-delegate-bot-grok-work'))
    })
    expect(onDelegateToBot).toHaveBeenCalledWith(SAMPLE_ENTRIES[1])

    // Delegate button is disabled when callableScope is 'none'
    const disabledDelegateBtn = findByTestId(container, 'directory-delegate-bot-grok-personal')
    expect(disabledDelegateBtn?.disabled).toBe(true)
    act(() => {
      clickNode(disabledDelegateBtn)
    })
    expect(onDelegateToBot).toHaveBeenCalledTimes(1)

    // Select bot for DM
    act(() => {
      clickNode(findByTestId(container, 'directory-open-bot-dot-main'))
    })
    expect(onSelectBot).toHaveBeenCalledWith(SAMPLE_ENTRIES[0])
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
