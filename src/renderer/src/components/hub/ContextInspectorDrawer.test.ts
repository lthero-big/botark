import {
  clickNode,
  FakeNode,
  findByTestId,
  pressKey,
  testDoc as doc
} from './_testDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ContextInspectorDrawer } from './ContextInspectorDrawer'
import type { BotContextInspection } from './types'

function sampleInspection(overrides: Partial<BotContextInspection> = {}): BotContextInspection {
  return {
    turnId: 'turn-09',
    botId: 'bot-grok-work',
    botName: 'Grok Architect',
    platformId: 'grok',
    platformName: 'Grok Bot',
    accountLabel: '工作账号',
    model: 'grok-4',
    compiledAt: 1_766_730_000_000,
    estimatedTokens: 1240,
    tokenBudget: 4000,
    totalChars: 3820,
    baselineFullReplayChars: 10000,
    duplicateBytes: 420,
    duplicateRate: 0.11,
    compiledPrompt: '[SYSTEM] Preserve all user constraints.\n[DELTA] Compare Hub cursor sync.',
    cursor: {
      mode: 'stateful',
      providerSessionId: 'sess_grok_9821abcd',
      sessionRotated: false,
      cursorPosition: 18,
      totalMessages: 20
    },
    includedItems: [
      {
        id: 'inc-constraint-1',
        kind: 'constraint',
        title: '不得直推 main，仅在独立分支开 PR',
        preview: '约束：所有改动必须在 fork 独立分支提交 PR 并附单测证据。',
        chars: 180,
        estimatedTokens: 56,
        pinned: true,
        sourceMessageIds: ['msg-01']
      },
      {
        id: 'inc-summary-1',
        kind: 'summary',
        title: '第 1–12 轮讨论摘要',
        author: 'ContextCompiler',
        preview: '各方确认统一 conversation 模型与 per-Bot 游标方案。',
        chars: 460,
        estimatedTokens: 140,
        summaryVersion: 2,
        sourceMessageIds: ['msg-03', 'msg-08']
      }
    ],
    excludedItems: [
      {
        id: 'exc-perm-1',
        label: '仅 @Dot 可见的私密备注',
        reason: 'permission_denied',
        detail: '消息可见性 ACL 限定为 [bot-dot]，当前接收方无权读取。',
        charsSaved: 620,
        author: 'Lthero'
      },
      {
        id: 'exc-cursor-1',
        label: '第 1–14 轮历史原文',
        reason: 'already_consumed_by_cursor',
        detail: '已由 provider session 游标 #14 消费，无需重复发送。',
        charsSaved: 4800
      }
    ],
    sensitivityAlerts: [
      {
        id: 'sens-1',
        severity: 'warning',
        message: '检测到疑似访问令牌片段，发送前已替换为占位符',
        redactionApplied: true,
        fieldHint: 'msg-16'
      }
    ],
    ...overrides
  }
}

describe('ContextInspectorDrawer', () => {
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

  it('renders nothing when closed', () => {
    act(() => {
      root.render(createElement(ContextInspectorDrawer, { open: false, inspection: sampleInspection() }))
    })
    expect(findByTestId(container, 'context-inspector-drawer')).toBeUndefined()
  })

  it('renders empty state when open with null inspection', () => {
    act(() => {
      root.render(createElement(ContextInspectorDrawer, { open: true, inspection: null }))
    })
    expect(findByTestId(container, 'context-empty-state')?.textContent).toContain('暂无上下文透视数据')
  })

  it('displays metrics, duplication bar, cursor state, and sensitivity alerts', () => {
    const inspection = sampleInspection({
      duplicateRate: 0.65,
      cursor: {
        mode: 'stateful',
        providerSessionId: 'sess_rotated_01',
        sessionRotated: true,
        cursorPosition: 0,
        totalMessages: 20
      }
    })

    act(() => {
      root.render(createElement(ContextInspectorDrawer, { open: true, inspection }))
    })

    expect(findByTestId(container, 'context-metric-tokens')?.textContent).toBe('1,240')
    expect(findByTestId(container, 'context-metric-chars')?.textContent).toBe('3,820')
    expect(findByTestId(container, 'context-metric-savings')?.textContent).toContain('62%')
    expect(findByTestId(container, 'context-metric-dup-rate')?.textContent).toBe('65%')
    expect(findByTestId(container, 'context-duplicate-bar')?.getAttribute('aria-valuenow')).toBe('65')
    expect(findByTestId(container, 'context-session-rotated')?.textContent).toContain('会话已轮换')
    expect(findByTestId(container, 'context-sensitivity-sens-1')?.textContent).toContain('已自动脱敏处理')
  })

  it('expands included items, jumps to source message, and triggers summary correction', () => {
    const onJumpToMessage = vi.fn()
    const onCorrectSummary = vi.fn()
    const onOpenBudgetSettings = vi.fn()
    const inspection = sampleInspection()

    act(() => {
      root.render(
        createElement(ContextInspectorDrawer, {
          open: true,
          inspection,
          onJumpToMessage,
          onCorrectSummary,
          onOpenBudgetSettings
        })
      )
    })

    // Collapsed by default
    expect(findByTestId(container, 'context-included-body-inc-summary-1')).toBeUndefined()

    // Expand summary item
    act(() => {
      clickNode(findByTestId(container, 'context-included-toggle-inc-summary-1'))
    })
    const body = findByTestId(container, 'context-included-body-inc-summary-1')
    expect(body?.textContent).toContain('各方确认统一 conversation 模型')

    // Jump to source message
    act(() => {
      clickNode(findByTestId(container, 'context-source-link-msg-03'))
    })
    expect(onJumpToMessage).toHaveBeenCalledWith('msg-03')

    // Manual correction callback
    act(() => {
      clickNode(findByTestId(container, 'context-correct-inc-summary-1'))
    })
    expect(onCorrectSummary).toHaveBeenCalledWith(inspection.includedItems[1])

    // Open budget settings
    act(() => {
      clickNode(findByTestId(container, 'context-open-budget'))
    })
    expect(onOpenBudgetSettings).toHaveBeenCalledWith('bot-grok-work')
  })

  it('switches tabs to inspect excluded reasons and copies compiled raw payload', () => {
    const onCopyPayload = vi.fn()
    const onClose = vi.fn()
    const inspection = sampleInspection()

    act(() => {
      root.render(
        createElement(ContextInspectorDrawer, {
          open: true,
          inspection,
          onCopyPayload,
          onClose
        })
      )
    })

    // Switch to Excluded tab
    act(() => {
      clickNode(findByTestId(container, 'context-tab-excluded'))
    })
    expect(findByTestId(container, 'context-excluded-exc-perm-1')?.textContent).toContain('权限不可见')
    expect(findByTestId(container, 'context-excluded-exc-cursor-1')?.textContent).toContain('节省 4,800 字符')

    // Switch to Payload tab and copy
    act(() => {
      clickNode(findByTestId(container, 'context-tab-payload'))
    })
    expect(findByTestId(container, 'context-raw-payload')?.textContent).toContain('Compare Hub cursor sync')

    act(() => {
      clickNode(findByTestId(container, 'context-copy-payload'))
    })
    expect(onCopyPayload).toHaveBeenCalledWith(inspection.compiledPrompt)
    expect(findByTestId(container, 'context-copy-payload')?.textContent).toContain('已复制')

    // Escape closes drawer
    act(() => {
      pressKey(findByTestId(container, 'context-inspector-drawer'), 'Escape')
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('renders error banner and stateless prefix cache hit rate', () => {
    const inspection = sampleInspection({
      error: '部分上游上下文元数据缺失，以下为本地编译器回退快照。',
      cursor: {
        mode: 'stateless',
        cursorPosition: 10,
        totalMessages: 20,
        prefixCacheHitRate: 0.78
      },
      excludedItems: []
    })

    act(() => {
      root.render(createElement(ContextInspectorDrawer, { open: true, inspection, defaultTab: 'excluded' }))
    })

    expect(findByTestId(container, 'context-error-banner')?.textContent).toContain('本地编译器回退快照')
    expect(findByTestId(container, 'context-cursor-card')?.textContent).toContain('无状态按预算编译')
    expect(findByTestId(container, 'context-cursor-card')?.textContent).toContain('前缀缓存命中 78%')
    expect(findByTestId(container, 'context-excluded-empty')).toBeDefined()
  })
})
