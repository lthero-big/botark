import { beforeEach, describe, expect, it } from 'vitest'
import type {
  ParallelDelegationBatchSnapshot,
  ParallelDelegationTaskSnapshot
} from '@shared/botDelegation/parallelBatch'
import {
  makeParallelTaskKey,
  selectBatchesForConversation,
  selectBatchesForMessage,
  selectUnboundBatchesForConversation,
  useParallelDelegationStore
} from './parallelDelegationStore'

function makeTask(
  batchId: string,
  taskId: string,
  name: string,
  status: ParallelDelegationTaskSnapshot['status'],
  extra: Partial<ParallelDelegationTaskSnapshot> = {}
): ParallelDelegationTaskSnapshot {
  const route = {
    hubId: 'hub-1',
    providerId: 'gemini' as const,
    accountId: 'acct-1',
    botId: taskId
  }
  const routeKey = `hub-1::gemini::acct-1::${taskId}`
  return {
    taskId,
    batchId,
    requestId: `req_${taskId}`,
    idempotencyKey: `${batchId}:${taskId}:attempt:1`,
    targetRoute: route,
    targetRouteKey: routeKey,
    targetDisplayName: name,
    targetAccountAlias: 'Owner',
    targetProviderId: 'gemini',
    locality: 'cloud_bot',
    instruction: '测试指令',
    status,
    attempts: 1,
    maxRetries: 2,
    retryable: status === 'timeout' || status === 'failed' || status === 'node_offline' || status === 'approval_required',
    timeoutMs: 10_000,
    transmittedBytes: 32,
    droppedExcerptCount: 0,
    redactedSecretCount: 0,
    deduplicated: false,
    attribution: {
      route,
      routeKey,
      displayName: name,
      accountAlias: 'Owner',
      providerId: 'gemini',
      locality: 'cloud_bot',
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
    sourceConversationId: 'conv-dm-1',
    userIntent: '并发问询测试',
    status: tasks.some((t) => t.status === 'running')
      ? 'running'
      : tasks.every((t) => t.status === 'completed')
        ? 'completed'
        : 'partial_success',
    maxConcurrency: 4,
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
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

describe('parallelDelegationStore (multi-batch, independent per-task state, zero duplicate selectors)', () => {
  beforeEach(() => {
    useParallelDelegationStore.getState().reset()
  })

  it('tracks multiple concurrent batches and independent per-task retry busy flags without global blocking', async () => {
    const batch1 = makeBatch(
      'batch-1',
      [
        makeTask('batch-1', 't-a', 'Gemini', 'timeout'),
        makeTask('batch-1', 't-b', 'Partner Qwen', 'timeout')
      ],
      { sourceMessageId: 'msg-1', createdAtMs: 1_000 }
    )
    const batch2 = makeBatch(
      'batch-2',
      [makeTask('batch-2', 't-c', 'Muse', 'running')],
      { sourceMessageId: 'msg-2', createdAtMs: 2_000 }
    )

    const store = useParallelDelegationStore.getState()
    store.upsertBatches([batch1, batch2])

    const allInConv = selectBatchesForConversation(useParallelDelegationStore.getState(), 'conv-dm-1')
    expect(allInConv.map((b) => b.batchId)).toEqual(['batch-2', 'batch-1'])

    let resolveRetryA!: () => void
    const retryAPromise = useParallelDelegationStore.getState().retryTask('batch-1', 't-a', {
      handler: () =>
        new Promise((resolve) => {
          resolveRetryA = () =>
            resolve(
              makeBatch(
                'batch-1',
                [
                  makeTask('batch-1', 't-a', 'Gemini', 'completed', { attempts: 2, rawResponse: 'A recovered' }),
                  makeTask('batch-1', 't-b', 'Partner Qwen', 'timeout')
                ],
                { sourceMessageId: 'msg-1', createdAtMs: 1_000 }
              )
            )
        })
    })

    // While t-a is retrying, t-b is NOT blocked and can independently start retrying in parallel!
    expect(useParallelDelegationStore.getState().taskBusyByKey[makeParallelTaskKey('batch-1', 't-a')]).toBe(
      'retrying'
    )
    expect(useParallelDelegationStore.getState().taskBusyByKey[makeParallelTaskKey('batch-1', 't-b')]).toBeUndefined()

    const retryBRes = await useParallelDelegationStore.getState().retryTask('batch-1', 't-b', {
      handler: async () =>
        makeBatch(
          'batch-1',
          [
            makeTask('batch-1', 't-a', 'Gemini', 'timeout'),
            makeTask('batch-1', 't-b', 'Partner Qwen', 'completed', { attempts: 2, rawResponse: 'B recovered' })
          ],
          { sourceMessageId: 'msg-1', createdAtMs: 1_000 }
        )
    })
    expect(retryBRes.ok).toBe(true)

    resolveRetryA()
    const retryARes = await retryAPromise
    expect(retryARes.ok).toBe(true)
    expect(useParallelDelegationStore.getState().taskBusyByKey).toEqual({})
  })

  it('guarantees zero duplicate selection between message-bound batches and unbound fallback batches', () => {
    const bound = makeBatch('b-bound', [makeTask('b-bound', 't1', 'Gemini', 'completed')], {
      sourceMessageId: 'msg-100',
      originWriteBackMessageId: 'msg-100'
    })
    const unbound = makeBatch('b-unbound', [makeTask('b-unbound', 't2', 'Muse', 'running')])

    useParallelDelegationStore.getState().upsertBatches([bound, unbound])
    const state = useParallelDelegationStore.getState()

    // Bound batch appears ONCE for msg-100 even though sourceMessageId === originWriteBackMessageId
    const forMsg = selectBatchesForMessage(state, 'conv-dm-1', 'msg-100')
    expect(forMsg.map((b) => b.batchId)).toEqual(['b-bound'])

    // Unbound selector strictly excludes message-bound batches (zero duplicate rendering!)
    const forUnbound = selectUnboundBatchesForConversation(state, 'conv-dm-1')
    expect(forUnbound.map((b) => b.batchId)).toEqual(['b-unbound'])
  })
})
