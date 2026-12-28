import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ParallelDelegationBatchSnapshot,
  ParallelDelegationTaskSnapshot
} from '@shared/botDelegation/parallelBatch'
import { clickNode, findAll, findByTestId, testDoc } from '@/components/chat/_stage4aTestDom'
import { useParallelDelegationStore } from '@/store/parallelDelegationStore'
import {
  ParallelDelegationBatchCard,
  ParallelDelegationInlineSlot,
  ParallelDelegationInspectorSection
} from './ParallelDelegationBatchCard'

vi.mock('@/components/ui/GrokBotMark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/GrokBotMark')>()),
  GrokBotMark: () => null
}))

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

function makeTask(
  batchId: string,
  taskId: string,
  displayName: string,
  providerId: ParallelDelegationTaskSnapshot['targetProviderId'],
  status: ParallelDelegationTaskSnapshot['status'],
  extra: Partial<ParallelDelegationTaskSnapshot> = {}
): ParallelDelegationTaskSnapshot {
  const route = { hubId: 'hub-1', providerId, accountId: 'acct-1', botId: taskId }
  const routeKey = `hub-1::${providerId}::acct-1::${taskId}`
  return {
    taskId,
    batchId,
    requestId: `req_${taskId}`,
    idempotencyKey: `${batchId}:${taskId}:attempt:1`,
    targetRoute: route,
    targetRouteKey: routeKey,
    targetDisplayName: displayName,
    targetAccountAlias: 'Owner',
    targetProviderId: providerId,
    locality: providerId === 'meta-muse' ? 'desktop_local_node' : 'cloud_bot',
    instruction: '给出架构建议',
    status,
    attempts: 1,
    maxRetries: 2,
    retryable: status === 'timeout' || status === 'failed' || status === 'node_offline' || status === 'approval_required',
    timeoutMs: 10_000,
    latencyMs: 320,
    transmittedBytes: 48,
    droppedExcerptCount: 0,
    redactedSecretCount: 0,
    deduplicated: false,
    attribution: {
      route,
      routeKey,
      displayName,
      accountAlias: 'Owner',
      providerId,
      locality: providerId === 'meta-muse' ? 'desktop_local_node' : 'cloud_bot',
      impersonationForbidden: true
    },
    ...extra
  }
}

function makeBatch(
  batchId: string,
  tasks: ParallelDelegationTaskSnapshot[],
  extra: Partial<ParallelDelegationBatchSnapshot> = {}
): ParallelDelegationBatchSnapshot {
  return {
    batchId,
    correlationId: `corr_${batchId}`,
    sourceConversationId: 'conv-codex',
    userIntent: '帮我找 Gemini 和 Muse 问问部署方案',
    status: tasks.some((t) => t.status === 'running')
      ? 'running'
      : tasks.every((t) => t.status === 'completed')
        ? 'completed'
        : 'partial_success',
    maxConcurrency: 4,
    createdAtMs: 1_000,
    updatedAtMs: 1_500,
    totalTasks: tasks.length,
    completedCount: tasks.filter((t) => t.status === 'completed').length,
    runningCount: tasks.filter((t) => t.status === 'running').length,
    queuedCount: tasks.filter((t) => t.status === 'queued').length,
    failedCount: tasks.filter((t) => t.status === 'failed').length,
    timeoutCount: tasks.filter((t) => t.status === 'timeout').length,
    cancelledCount: tasks.filter((t) => t.status === 'cancelled').length,
    approvalRequiredCount: tasks.filter((t) => t.status === 'approval_required').length,
    nodeOfflineCount: tasks.filter((t) => t.status === 'node_offline').length,
    tasks,
    ...extra
  }
}

describe('ParallelDelegationBatchCard (inline single-line + inspector trace + zero duplicate rendering)', () => {
  beforeEach(() => {
    useParallelDelegationStore.getState().reset()
  })

  afterEach(() => {
    for (const entry of roots) {
      act(() => {
        entry.root.unmount()
      })
      entry.container.parentNode?.removeChild(entry.container)
    }
    roots = []
  })

  it('renders a quiet single-line inline summary by default with zero jargon and expands to show replies and retry', async () => {
    const retrySpy = vi.fn(async () => undefined)
    const batch = makeBatch('batch-inline-1', [
      makeTask('batch-inline-1', 't-gemini', 'Gemini', 'gemini', 'completed', {
        rawResponse: 'Gemini 建议采用双节点滚动部署。'
      }),
      makeTask('batch-inline-1', 't-muse', 'Muse', 'meta-muse', 'timeout', {
        errorMessage: '目标响应超时，可点击重试'
      })
    ])
    useParallelDelegationStore.getState().upsertBatch(batch)

    const container = mount(
      createElement(ParallelDelegationBatchCard, {
        batch,
        variant: 'inline',
        onRetryTask: retrySpy
      })
    )

    // Collapsed by default: quiet single line, zero jargon
    const summaryEl = findByTestId(container, 'parallel-batch-inline-summary-batch-inline-1')
    expect(summaryEl?.textContent).toBe('已咨询 Gemini，Muse 超时')
    expect(container.textContent).not.toContain('四元组')
    expect(container.textContent).not.toContain('异步委派')
    expect(container.textContent).not.toContain('调用链深度')
    expect(findByTestId(container, 'parallel-batch-inline-details-batch-inline-1')).toBeUndefined()

    // Click to expand inline details
    const toggleBtn = findByTestId(container, 'parallel-batch-inline-toggle-batch-inline-1')!
    act(() => {
      clickNode(toggleBtn)
    })

    const details = findByTestId(container, 'parallel-batch-inline-details-batch-inline-1')
    expect(details).toBeDefined()

    // Normal status (completed) uses calm neutral tone; abnormal status (timeout) uses abnormal badge tone
    const neutralBadges = findAll(container, (n) => n.getAttribute('data-status-tone') === 'neutral')
    const abnormalBadges = findAll(container, (n) => n.getAttribute('data-status-tone') === 'abnormal')
    expect(neutralBadges).toHaveLength(1)
    expect(abnormalBadges).toHaveLength(1)

    // Expand source-attributed raw reply for Gemini
    const replyToggle = findByTestId(container, 'parallel-task-toggle-reply-t-gemini')!
    act(() => {
      clickNode(replyToggle)
    })
    const replyBox = findByTestId(container, 'parallel-task-reply-t-gemini')
    expect(replyBox?.textContent).toContain('Gemini 建议采用双节点滚动部署')
    expect(replyBox?.textContent).toContain('来源：Gemini · Owner')

    // Trigger per-task retry for Muse
    const retryBtn = findByTestId(container, 'parallel-task-retry-t-muse')!
    await act(async () => {
      clickNode(retryBtn)
    })
    expect(retrySpy).toHaveBeenCalledTimes(1)
    expect(retrySpy).toHaveBeenCalledWith(
      expect.objectContaining({ batchId: 'batch-inline-1', taskId: 't-muse' })
    )
  })

  it('renders full parallel inspector trace with node_offline link, approval_required notice, and cancel all action', async () => {
    const cancelBatchSpy = vi.fn(async () => undefined)
    const batch = makeBatch('batch-insp-1', [
      makeTask('batch-insp-1', 't-run', 'Gemini', 'gemini', 'running'),
      makeTask('batch-insp-1', 't-off', 'Muse', 'meta-muse', 'node_offline', {
        nativeWebUrl: 'https://muse.ai'
      }),
      makeTask('batch-insp-1', 't-appr', 'Partner Qwen', 'qwen', 'approval_required', {
        approvalId: 'appr_test_123'
      })
    ])
    useParallelDelegationStore.getState().upsertBatch(batch)

    const container = mount(
      createElement(ParallelDelegationInspectorSection, {
        conversationId: 'conv-codex',
        onCancelBatch: cancelBatchSpy
      })
    )

    expect(findByTestId(container, 'parallel-batch-inspector-batch-insp-1')).not.toBeNull()
    expect(container.textContent).toContain('appr_test_123')
    expect(container.textContent).toContain('打开原生网页')

    const cancelAllBtn = findByTestId(container, 'parallel-batch-cancel-all-batch-insp-1')!
    await act(async () => {
      clickNode(cancelAllBtn)
    })
    expect(cancelBatchSpy).toHaveBeenCalledTimes(1)
  })

  it('strictly prevents duplicate rendering between message-bound inline slot and conversation fallback slot', () => {
    const boundBatch = makeBatch(
      'batch-once',
      [
        makeTask('batch-once', 't-1', 'Gemini', 'gemini', 'running'),
        makeTask('batch-once', 't-2', 'Muse', 'meta-muse', 'running')
      ],
      { sourceMessageId: 'msg-42' }
    )
    useParallelDelegationStore.getState().upsertBatch(boundBatch)

    const container = mount(
      createElement(
        'div',
        null,
        // Top fallback slot (unboundOnly defaults to true) -> must NOT render msg-42's batch
        createElement(ParallelDelegationInlineSlot, { conversationId: 'conv-codex' }),
        // Message bubble slot for msg-42 -> renders batch-once exactly once
        createElement(ParallelDelegationInlineSlot, {
          conversationId: 'conv-codex',
          messageId: 'msg-42'
        })
      )
    )

    const renderedCards = findAll(
      container,
      (n) => n.getAttribute('data-testid') === 'parallel-batch-inline-batch-once'
    )
    expect(renderedCards).toHaveLength(1)
    expect(container.textContent).toContain('正在咨询 Gemini、Muse')
  })
})
