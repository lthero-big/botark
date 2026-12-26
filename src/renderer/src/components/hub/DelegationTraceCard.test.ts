import { clickNode, FakeNode, findByTestId, testDoc as doc } from './_testDom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DELEGATION_STATUS_META,
  DelegationTraceCard,
  describeDelegationStatus
} from './DelegationTraceCard'
import type { DelegationStatus, DelegationTrace } from './types'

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
        status: 'pending_approval',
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

    expect(findByTestId(container, 'delegation-raw-reply-bot-grok-work')).toBeUndefined()

    act(() => {
      clickNode(findByTestId(container, 'delegation-toggle-raw-bot-grok-work'))
    })
    const rawBox = findByTestId(container, 'delegation-raw-reply-bot-grok-work')
    expect(rawBox?.textContent).toContain('完整分析：独立 Hub 作为权威事件存储时')
    expect(rawBox?.textContent).toContain('trace-conv-grok-88')

    act(() => {
      clickNode(findByTestId(container, 'delegation-toggle-raw-bot-grok-work'))
    })
    expect(findByTestId(container, 'delegation-raw-reply-bot-grok-work')).toBeUndefined()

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

    expect(findByTestId(container, 'delegation-target-bot-grok-work')).toBeDefined()
    expect(findByTestId(container, 'delegation-target-bot-muse-design')).toBeDefined()
    expect(findByTestId(container, 'delegation-target-bot-gemini-api')).toBeDefined()

    act(() => {
      clickNode(findByTestId(container, 'delegation-compare-tab-bot-muse-design'))
    })
    expect(findByTestId(container, 'delegation-target-bot-muse-design')).toBeDefined()
    expect(findByTestId(container, 'delegation-target-bot-grok-work')).toBeUndefined()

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

    act(() => {
      clickNode(findByTestId(container, 'delegation-approve-bot-gemini-api'))
      clickNode(findByTestId(container, 'delegation-reject-bot-gemini-api'))
    })
    expect(onApprove).toHaveBeenCalledWith('req_del_20261226_01', 'bot-gemini-api')
    expect(onReject).toHaveBeenCalledWith('req_del_20261226_01', 'bot-gemini-api')

    act(() => {
      clickNode(findByTestId(container, 'delegation-retry-bot-muse-design'))
    })
    expect(onRetry).toHaveBeenCalledWith('req_del_20261226_01', 'bot-muse-design')

    act(() => {
      clickNode(findByTestId(container, 'delegation-followup-bot-grok-work'))
    })
    expect(onFollowUp).toHaveBeenCalledWith('req_del_20261226_01', 'bot-grok-work')

    act(() => {
      clickNode(findByTestId(container, 'delegation-retry-all'))
      clickNode(findByTestId(container, 'delegation-followup-all'))
    })
    expect(onRetry).toHaveBeenCalledWith('req_del_20261226_01')
    expect(onFollowUp).toHaveBeenCalledWith('req_del_20261226_01')
  })

  it('losslessly renders all 9 canonical PR #6 DelegationStatus values and action semantics', () => {
    const allStatuses: readonly DelegationStatus[] = [
      'queued',
      'pending_approval',
      'running',
      'partial',
      'completed',
      'failed',
      'timed_out',
      'blocked',
      'cancelled'
    ]
    const onCancel = vi.fn()
    const onRetry = vi.fn()
    const onFollowUp = vi.fn()

    const distinctLabels = new Set<string>()
    for (const status of allStatuses) {
      const meta = describeDelegationStatus(status)
      expect(meta).toBe(DELEGATION_STATUS_META[status])
      distinctLabels.add(meta.label)
    }
    expect(distinctLabels.size).toBe(9)

    const trace = sampleParallelTrace({
      status: 'partial',
      targets: allStatuses.map((status) => ({
        targetBotId: `bot-${status}`,
        targetBotName: `Bot ${status}`,
        platformId: 'grok',
        platformName: 'Grok Bot',
        accountLabel: '测试账号',
        accountHandle: `@${status}`,
        status,
        error:
          status === 'blocked'
            ? '循环委派守卫阻断（cycle_detected）'
            : status === 'timed_out'
              ? '上游响应超时（90s）'
              : undefined
      }))
    })

    act(() => {
      root.render(
        createElement(DelegationTraceCard, {
          trace,
          onCancel,
          onRetry,
          onFollowUp
        })
      )
    })

    // Verify queued (排队中, cancellable), timed_out (已超时, retryable), blocked (已阻断, NOT retryable)
    expect(findByTestId(container, 'delegation-target-status-bot-queued')?.textContent).toContain('排队中')
    expect(findByTestId(container, 'delegation-cancel-bot-queued')).toBeDefined()
    expect(findByTestId(container, 'delegation-retry-bot-queued')).toBeUndefined()

    expect(findByTestId(container, 'delegation-target-status-bot-timed_out')?.textContent).toContain('已超时')
    expect(findByTestId(container, 'delegation-retry-bot-timed_out')).toBeDefined()

    expect(findByTestId(container, 'delegation-target-status-bot-blocked')?.textContent).toContain('已阻断')
    expect(findByTestId(container, 'delegation-target-error-bot-blocked')?.textContent).toContain('cycle_detected')
    expect(findByTestId(container, 'delegation-retry-bot-blocked')).toBeUndefined()
    expect(findByTestId(container, 'delegation-cancel-bot-blocked')).toBeUndefined()

    act(() => {
      clickNode(findByTestId(container, 'delegation-cancel-bot-queued'))
      clickNode(findByTestId(container, 'delegation-retry-bot-timed_out'))
    })
    expect(onCancel).toHaveBeenCalledWith('req_del_20261226_01', 'bot-queued')
    expect(onRetry).toHaveBeenCalledWith('req_del_20261226_01', 'bot-timed_out')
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
