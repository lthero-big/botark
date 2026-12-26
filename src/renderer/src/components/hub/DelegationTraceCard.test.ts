import { clickNode, FakeNode, findByTestId, testDoc as doc } from './_testDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DelegationTraceCard } from './DelegationTraceCard'
import type { DelegationTrace } from './types'

function sampleParallelTrace(overrides: Partial<DelegationTrace> = {}): DelegationTrace {
  return {
    requestId: 'req_del_20261226_01',
    parentMessageId: 'msg-42',
    conversationId: 'conv-dm-dot',
    mode: 'parallel_compare',
    status: 'partial',
    initiatorBotId: 'bot-dot-main',
    initiatorBotName: 'Dot',
    prompt: '请评估 BotArk 独立 Hub 增量同步游标采用递增序号还是混合逻辑时钟（HLC）。',
    createdAt: 1_766_730_100_000,
    depth: 1,
    maxDepth: 3,
    targets: [
      {
        targetBotId: 'bot-grok-work',
        targetBotName: 'Grok',
        platformId: 'grok',
        platformName: 'Grok Bot',
        accountLabel: '研发账号',
        accountHandle: '@lthero-dev',
        model: 'grok-4',
        status: 'completed',
        latencyMs: 1450,
        summary: '建议 Hub 单权威事件日志使用严格单调递增值 seq，客户端离线草稿使用幂等 clientId。',
        rawReply: '完整分析：独立 Hub 作为权威事件存储时，单调 seq 能简化断线追平与去重。',
        traceConversationId: 'trace-conv-grok-88'
      },
      {
        targetBotId: 'bot-muse-design',
        targetBotName: 'Muse',
        platformId: 'meta-muse',
        platformName: 'Meta Muse',
        accountLabel: '产品账号',
        accountHandle: 'muse@example.com',
        status: 'failed',
        error: '目标节点超时（15s），未收到响应。'
      },
      {
        targetBotId: 'bot-gemini-api',
        targetBotName: 'Gemini',
        platformId: 'gemini',
        platformName: 'Google Gemini (API Key)',
        accountLabel: 'API 账号',
        accountHandle: 'gemini-key-prod',
        model: 'gemini-2.5-pro',
        status: 'needs_approval',
        approvalContext: {
          reason: '首次向 Gemini (API 账号) 发起跨 Bot 委派，请确认共享范围',
          isNewRecipient: true,
          hasSensitiveContext: false,
          sharedSummary: '仅发送架构问题摘要（210 字符），不含私聊历史与附件。',
          sharedChars: 210,
          excludedPrivateCount: 14
        }
      }
    ],
    ...overrides
  }
}

describe('DelegationTraceCard', () => {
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

  it('renders parallel comparison trace with explicit source attribution and collapsible raw replies', () => {
    const onOpenTraceConversation = vi.fn()
    const trace = sampleParallelTrace()

    act(() => {
      root.render(
        createElement(DelegationTraceCard, {
          trace,
          onOpenTraceConversation
        })
      )
    })

    expect(findByTestId(container, 'delegation-request-id')?.textContent).toContain('req_del_20261226_01')
    expect(findByTestId(container, 'delegation-status-badge')?.textContent).toContain('部分成功')
    expect(findByTestId(container, 'delegation-target-bot-grok-work')?.textContent).toContain('来源归属')
    expect(findByTestId(container, 'delegation-target-bot-grok-work')?.textContent).toContain('@lthero-dev')

    // Raw reply collapsed initially
    expect(findByTestId(container, 'delegation-raw-reply-bot-grok-work')).toBeUndefined()

    // Expand raw reply
    act(() => {
      clickNode(findByTestId(container, 'delegation-toggle-raw-bot-grok-work'))
    })
    const rawBox = findByTestId(container, 'delegation-raw-reply-bot-grok-work')
    expect(rawBox?.textContent).toContain('完整分析：独立 Hub 作为权威事件存储时')
    expect(rawBox?.textContent).toContain('trace-conv-grok-88')

    // Collapse again
    act(() => {
      clickNode(findByTestId(container, 'delegation-toggle-raw-bot-grok-work'))
    })
    expect(findByTestId(container, 'delegation-raw-reply-bot-grok-work')).toBeUndefined()

    // Open isolated trace conversation
    act(() => {
      clickNode(findByTestId(container, 'delegation-open-trace-bot-grok-work'))
    })
    expect(onOpenTraceConversation).toHaveBeenCalledWith('trace-conv-grok-88', 'bot-grok-work')
  })

  it('switches parallel comparison tabs to focus a single target', () => {
    const trace = sampleParallelTrace()
    act(() => {
      root.render(createElement(DelegationTraceCard, { trace }))
    })

    // All 3 visible initially
    expect(findByTestId(container, 'delegation-target-bot-grok-work')).toBeDefined()
    expect(findByTestId(container, 'delegation-target-bot-muse-design')).toBeDefined()
    expect(findByTestId(container, 'delegation-target-bot-gemini-api')).toBeDefined()

    // Focus Muse only
    act(() => {
      clickNode(findByTestId(container, 'delegation-compare-tab-bot-muse-design'))
    })
    expect(findByTestId(container, 'delegation-target-bot-muse-design')).toBeDefined()
    expect(findByTestId(container, 'delegation-target-bot-grok-work')).toBeUndefined()

    // Return to parallel compare all
    act(() => {
      clickNode(findByTestId(container, 'delegation-compare-all'))
    })
    expect(findByTestId(container, 'delegation-target-bot-grok-work')).toBeDefined()
  })

  it('invokes approve, reject, cancel, retry, and follow-up callbacks accurately', () => {
    const onCancel = vi.fn()
    const onRetry = vi.fn()
    const onFollowUp = vi.fn()
    const onApprove = vi.fn()
    const onReject = vi.fn()
    const trace = sampleParallelTrace()

    act(() => {
      root.render(
        createElement(DelegationTraceCard, {
          trace,
          onCancel,
          onRetry,
          onFollowUp,
          onApprove,
          onReject
        })
      )
    })

    // Approval actions on Gemini
    act(() => {
      clickNode(findByTestId(container, 'delegation-approve-bot-gemini-api'))
      clickNode(findByTestId(container, 'delegation-reject-bot-gemini-api'))
    })
    expect(onApprove).toHaveBeenCalledWith('req_del_20261226_01', 'bot-gemini-api')
    expect(onReject).toHaveBeenCalledWith('req_del_20261226_01', 'bot-gemini-api')

    // Per-target retry on failed Muse
    act(() => {
      clickNode(findByTestId(container, 'delegation-retry-bot-muse-design'))
    })
    expect(onRetry).toHaveBeenCalledWith('req_del_20261226_01', 'bot-muse-design')

    // Per-target follow-up on completed Grok
    act(() => {
      clickNode(findByTestId(container, 'delegation-followup-bot-grok-work'))
    })
    expect(onFollowUp).toHaveBeenCalledWith('req_del_20261226_01', 'bot-grok-work')

    // Trace-level retry failed & follow-up all
    act(() => {
      clickNode(findByTestId(container, 'delegation-retry-all'))
      clickNode(findByTestId(container, 'delegation-followup-all'))
    })
    expect(onRetry).toHaveBeenCalledWith('req_del_20261226_01')
    expect(onFollowUp).toHaveBeenCalledWith('req_del_20261226_01')
  })

  it('supports running cancel action, trace error banner, and empty targets state', () => {
    const onCancel = vi.fn()
    const runningTrace = sampleParallelTrace({
      mode: 'async',
      status: 'running',
      error: '检测到循环委派风险（深度 3/3），已暂停自动展开。',
      targets: []
    })

    act(() => {
      root.render(createElement(DelegationTraceCard, { trace: runningTrace, onCancel }))
    })

    expect(findByTestId(container, 'delegation-error-banner')?.textContent).toContain('循环委派风险')
    expect(findByTestId(container, 'delegation-empty-targets')).toBeDefined()

    act(() => {
      clickNode(findByTestId(container, 'delegation-cancel-all'))
    })
    expect(onCancel).toHaveBeenCalledWith('req_del_20261226_01')
  })
})
