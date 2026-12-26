/**
 * Multi-Batch, Per-Task Parallel Delegation Store (RHEA-656)
 *
 * Replaces single-`targetRoute` + single-`delegationBusy` limitations:
 * - Supports multiple concurrent `batchId`s per conversation and across conversations.
 * - Tracks independent per-task state (`queued | running | completed | failed | timeout |
 *   cancelled | approval_required | node_offline`) and independent per-task busy flags
 *   (`retrying` / `cancelling`) so retrying or cancelling one target never blocks siblings.
 * - Exports clean selectors and pluggable action handlers for <= 5-line merge-train wiring
 *   into `LunaChatPane`, `HubConversationInspector`, and `WorkspaceCanvas`.
 */

import { create } from 'zustand'
import {
  ABNORMAL_PARALLEL_TASK_STATUSES,
  computeParallelBatchStatus,
  RETRYABLE_PARALLEL_TASK_STATUSES,
  type ParallelDelegationBatchSnapshot,
  type ParallelDelegationTaskSnapshot
} from '@shared/botDelegation/parallelBatch'

export type ParallelTaskBusyKind = 'retrying' | 'cancelling'

export interface ParallelDelegationActionHandlers {
  readonly onRetryTask?: (params: {
    batchId: string
    taskId: string
    retryIdempotencyKey: string
    approvalId?: string
  }) => Promise<ParallelDelegationBatchSnapshot | void>
  readonly onCancelTask?: (params: {
    batchId: string
    taskId: string
    reason?: string
  }) => Promise<ParallelDelegationBatchSnapshot | void>
  readonly onCancelBatch?: (params: {
    batchId: string
    reason?: string
  }) => Promise<ParallelDelegationBatchSnapshot | void>
}

export interface ParallelDelegationStoreState {
  /** All batches indexed by `batchId`. */
  readonly batchesById: Record<string, ParallelDelegationBatchSnapshot>
  /** Ordered `batchId` list (newest first) per `sourceConversationId`. */
  readonly batchIdsByConversation: Record<string, readonly string[]>
  /** Independent per-task busy flag keyed by `${batchId}::${taskId}`. */
  readonly taskBusyByKey: Record<string, ParallelTaskBusyKind>
  /** Per-batch inline expansion state (default collapsed = one quiet line). */
  readonly inlineExpandedByBatchId: Record<string, boolean>
  /** Optional focused batch in the collapsible inspector/workbench. */
  readonly selectedInspectorBatchId: string | null
  /** Last transient per-task UI error keyed by `${batchId}::${taskId}`. */
  readonly taskActionErrorByKey: Record<string, string>
  /** Optional registered backend handlers (wired once at merge-train integration). */
  readonly handlers: ParallelDelegationActionHandlers

  registerHandlers: (handlers: ParallelDelegationActionHandlers) => void
  upsertBatch: (batch: ParallelDelegationBatchSnapshot) => void
  upsertBatches: (batches: readonly ParallelDelegationBatchSnapshot[]) => void
  patchTask: (
    batchId: string,
    taskId: string,
    patch: Partial<ParallelDelegationTaskSnapshot>
  ) => void
  removeBatch: (batchId: string) => void
  clearConversationBatches: (conversationId: string) => void
  toggleInlineExpanded: (batchId: string) => void
  setInlineExpanded: (batchId: string, expanded: boolean) => void
  selectInspectorBatch: (batchId: string | null) => void
  retryTask: (
    batchId: string,
    taskId: string,
    opts?: {
      approvalId?: string
      retryIdempotencyKey?: string
      handler?: ParallelDelegationActionHandlers['onRetryTask']
    }
  ) => Promise<{ ok: boolean; error?: string }>
  cancelTask: (
    batchId: string,
    taskId: string,
    opts?: {
      reason?: string
      handler?: ParallelDelegationActionHandlers['onCancelTask']
    }
  ) => Promise<{ ok: boolean; error?: string }>
  cancelBatch: (
    batchId: string,
    opts?: {
      reason?: string
      handler?: ParallelDelegationActionHandlers['onCancelBatch']
    }
  ) => Promise<{ ok: boolean; error?: string }>
  reset: () => void
}

export function makeParallelTaskKey(batchId: string, taskId: string): string {
  return `${batchId}::${taskId}`
}

function recomputeBatchAggregates(
  batch: ParallelDelegationBatchSnapshot,
  tasks: readonly ParallelDelegationTaskSnapshot[],
  nowMs: number
): ParallelDelegationBatchSnapshot {
  const status = computeParallelBatchStatus(tasks)
  return {
    ...batch,
    status,
    updatedAtMs: nowMs,
    totalTasks: tasks.length,
    completedCount: tasks.filter((t) => t.status === 'completed').length,
    runningCount: tasks.filter((t) => t.status === 'running').length,
    queuedCount: tasks.filter((t) => t.status === 'queued').length,
    failedCount: tasks.filter((t) => t.status === 'failed').length,
    timeoutCount: tasks.filter((t) => t.status === 'timeout').length,
    cancelledCount: tasks.filter((t) => t.status === 'cancelled').length,
    approvalRequiredCount: tasks.filter((t) => t.status === 'approval_required').length,
    nodeOfflineCount: tasks.filter((t) => t.status === 'node_offline').length,
    tasks
  }
}

const INITIAL_DATA = {
  batchesById: {} as Record<string, ParallelDelegationBatchSnapshot>,
  batchIdsByConversation: {} as Record<string, readonly string[]>,
  taskBusyByKey: {} as Record<string, ParallelTaskBusyKind>,
  inlineExpandedByBatchId: {} as Record<string, boolean>,
  selectedInspectorBatchId: null as string | null,
  taskActionErrorByKey: {} as Record<string, string>,
  handlers: {} as ParallelDelegationActionHandlers
}

export const useParallelDelegationStore = create<ParallelDelegationStoreState>((set, get) => ({
  ...INITIAL_DATA,

  registerHandlers: (handlers) => {
    set({ handlers })
  },

  upsertBatch: (batch) => {
    set((state) => {
      const nextBatches = { ...state.batchesById, [batch.batchId]: batch }
      const existingIds = state.batchIdsByConversation[batch.sourceConversationId] ?? []
      const mergedIds = existingIds.includes(batch.batchId)
        ? existingIds
        : [batch.batchId, ...existingIds]
      const sortedIds = [...mergedIds].sort(
        (a, b) => (nextBatches[b]?.createdAtMs ?? 0) - (nextBatches[a]?.createdAtMs ?? 0)
      )
      return {
        batchesById: nextBatches,
        batchIdsByConversation: {
          ...state.batchIdsByConversation,
          [batch.sourceConversationId]: sortedIds
        }
      }
    })
  },

  upsertBatches: (batches) => {
    for (const batch of batches) {
      get().upsertBatch(batch)
    }
  },

  patchTask: (batchId, taskId, patch) => {
    set((state) => {
      const batch = state.batchesById[batchId]
      if (!batch) return state
      const idx = batch.tasks.findIndex((t) => t.taskId === taskId)
      if (idx < 0) return state
      const nextTasks = batch.tasks.map((task, i) =>
        i === idx ? { ...task, ...patch } : task
      )
      return {
        batchesById: {
          ...state.batchesById,
          [batchId]: recomputeBatchAggregates(batch, nextTasks, Date.now())
        }
      }
    })
  },

  removeBatch: (batchId) => {
    set((state) => {
      const existing = state.batchesById[batchId]
      if (!existing) return state
      const nextBatches = { ...state.batchesById }
      delete nextBatches[batchId]
      const nextConvIds = (state.batchIdsByConversation[existing.sourceConversationId] ?? []).filter(
        (id) => id !== batchId
      )
      const nextExpanded = { ...state.inlineExpandedByBatchId }
      delete nextExpanded[batchId]
      return {
        batchesById: nextBatches,
        batchIdsByConversation: {
          ...state.batchIdsByConversation,
          [existing.sourceConversationId]: nextConvIds
        },
        inlineExpandedByBatchId: nextExpanded,
        selectedInspectorBatchId:
          state.selectedInspectorBatchId === batchId ? null : state.selectedInspectorBatchId
      }
    })
  },

  clearConversationBatches: (conversationId) => {
    set((state) => {
      const ids = state.batchIdsByConversation[conversationId] ?? []
      if (ids.length === 0) return state
      const nextBatches = { ...state.batchesById }
      const nextExpanded = { ...state.inlineExpandedByBatchId }
      for (const id of ids) {
        delete nextBatches[id]
        delete nextExpanded[id]
      }
      const nextByConv = { ...state.batchIdsByConversation }
      delete nextByConv[conversationId]
      return {
        batchesById: nextBatches,
        batchIdsByConversation: nextByConv,
        inlineExpandedByBatchId: nextExpanded,
        selectedInspectorBatchId:
          state.selectedInspectorBatchId && ids.includes(state.selectedInspectorBatchId)
            ? null
            : state.selectedInspectorBatchId
      }
    })
  },

  toggleInlineExpanded: (batchId) => {
    set((state) => ({
      inlineExpandedByBatchId: {
        ...state.inlineExpandedByBatchId,
        [batchId]: !state.inlineExpandedByBatchId[batchId]
      }
    }))
  },

  setInlineExpanded: (batchId, expanded) => {
    set((state) => ({
      inlineExpandedByBatchId: {
        ...state.inlineExpandedByBatchId,
        [batchId]: expanded
      }
    }))
  },

  selectInspectorBatch: (batchId) => {
    set({ selectedInspectorBatchId: batchId })
  },

  retryTask: async (batchId, taskId, opts = {}) => {
    const state = get()
    const batch = state.batchesById[batchId]
    const task = batch?.tasks.find((t) => t.taskId === taskId)
    if (!batch || !task) {
      return { ok: false, error: '找不到对应的协作子任务。' }
    }
    if (!RETRYABLE_PARALLEL_TASK_STATUSES.has(task.status)) {
      return { ok: false, error: '当前任务状态不可重试。' }
    }
    const key = makeParallelTaskKey(batchId, taskId)
    if (state.taskBusyByKey[key]) {
      return { ok: false, error: '该子任务正在处理中。' }
    }

    const handler = opts.handler ?? state.handlers.onRetryTask
    const retryIdempotencyKey =
      opts.retryIdempotencyKey?.trim() || `${batchId}:${taskId}:retry:${task.attempts + 1}`

    set((s) => {
      const nextErrors = { ...s.taskActionErrorByKey }
      delete nextErrors[key]
      return {
        taskBusyByKey: { ...s.taskBusyByKey, [key]: 'retrying' },
        taskActionErrorByKey: nextErrors
      }
    })

    try {
      if (handler) {
        const updated = await handler({
          batchId,
          taskId,
          retryIdempotencyKey,
          ...(opts.approvalId ? { approvalId: opts.approvalId } : {})
        })
        if (updated) {
          get().upsertBatch(updated)
        }
      } else {
        get().patchTask(batchId, taskId, {
          status: 'running',
          attempts: task.attempts + 1,
          errorCode: undefined,
          errorMessage: undefined
        })
      }
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      set((s) => ({
        taskActionErrorByKey: { ...s.taskActionErrorByKey, [key]: message }
      }))
      return { ok: false, error: message }
    } finally {
      set((s) => {
        const nextBusy = { ...s.taskBusyByKey }
        delete nextBusy[key]
        return { taskBusyByKey: nextBusy }
      })
    }
  },

  cancelTask: async (batchId, taskId, opts = {}) => {
    const state = get()
    const batch = state.batchesById[batchId]
    const task = batch?.tasks.find((t) => t.taskId === taskId)
    if (!batch || !task) {
      return { ok: false, error: '找不到对应的协作子任务。' }
    }
    const key = makeParallelTaskKey(batchId, taskId)
    if (state.taskBusyByKey[key]) {
      return { ok: false, error: '该子任务正在处理中。' }
    }

    const handler = opts.handler ?? state.handlers.onCancelTask

    set((s) => {
      const nextErrors = { ...s.taskActionErrorByKey }
      delete nextErrors[key]
      return {
        taskBusyByKey: { ...s.taskBusyByKey, [key]: 'cancelling' },
        taskActionErrorByKey: nextErrors
      }
    })

    try {
      if (handler) {
        const updated = await handler({ batchId, taskId, reason: opts.reason })
        if (updated) {
          get().upsertBatch(updated)
        }
      } else {
        get().patchTask(batchId, taskId, {
          status: 'cancelled',
          retryable: false,
          errorCode: 'TASK_CANCELLED',
          errorMessage: opts.reason || '已取消'
        })
      }
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      set((s) => ({
        taskActionErrorByKey: { ...s.taskActionErrorByKey, [key]: message }
      }))
      return { ok: false, error: message }
    } finally {
      set((s) => {
        const nextBusy = { ...s.taskBusyByKey }
        delete nextBusy[key]
        return { taskBusyByKey: nextBusy }
      })
    }
  },

  cancelBatch: async (batchId, opts = {}) => {
    const state = get()
    const batch = state.batchesById[batchId]
    if (!batch) {
      return { ok: false, error: '找不到对应的协作批次。' }
    }
    const handler = opts.handler ?? state.handlers.onCancelBatch
    try {
      if (handler) {
        const updated = await handler({ batchId, reason: opts.reason })
        if (updated) {
          get().upsertBatch(updated)
        }
      } else {
        const nextTasks = batch.tasks.map((t) =>
          t.status === 'queued' || t.status === 'running' || t.status === 'approval_required'
            ? {
                ...t,
                status: 'cancelled' as const,
                retryable: false,
                errorCode: 'TASK_CANCELLED',
                errorMessage: opts.reason || '已取消'
              }
            : t
        )
        set((s) => ({
          batchesById: {
            ...s.batchesById,
            [batchId]: recomputeBatchAggregates(batch, nextTasks, Date.now())
          }
        }))
      }
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  },

  reset: () => {
    set({ ...INITIAL_DATA })
  }
}))

/* -------------------------------------------------------------------------- */
/* Pure Selectors (Zero-Conflict Merge-Train Helpers)                         */
/* -------------------------------------------------------------------------- */

export function selectBatchesForConversation(
  state: Pick<ParallelDelegationStoreState, 'batchesById' | 'batchIdsByConversation'>,
  conversationId: string
): ParallelDelegationBatchSnapshot[] {
  const ids = state.batchIdsByConversation[conversationId] ?? []
  const result: ParallelDelegationBatchSnapshot[] = []
  for (const id of ids) {
    const batch = state.batchesById[id]
    if (batch) result.push(batch)
  }
  return result
}

export function selectBatchesForMessage(
  state: Pick<ParallelDelegationStoreState, 'batchesById' | 'batchIdsByConversation'>,
  conversationId: string,
  messageId: string
): ParallelDelegationBatchSnapshot[] {
  const seen = new Set<string>()
  return selectBatchesForConversation(state, conversationId).filter((batch) => {
    if (seen.has(batch.batchId)) return false
    const matched =
      batch.sourceMessageId === messageId || batch.originWriteBackMessageId === messageId
    if (matched) seen.add(batch.batchId)
    return matched
  })
}

/**
 * Selects batches in a conversation that are NOT yet anchored to any rendered message ID.
 * Guarantees zero duplicate rendering between message-embedded inline slots and fallback slots.
 */
export function selectUnboundBatchesForConversation(
  state: Pick<ParallelDelegationStoreState, 'batchesById' | 'batchIdsByConversation'>,
  conversationId: string,
  renderedMessageIds?: ReadonlySet<string>
): ParallelDelegationBatchSnapshot[] {
  const seen = new Set<string>()
  return selectBatchesForConversation(state, conversationId).filter((batch) => {
    if (seen.has(batch.batchId)) return false
    const boundToRendered =
      renderedMessageIds
        ? Boolean(
            (batch.sourceMessageId && renderedMessageIds.has(batch.sourceMessageId)) ||
              (batch.originWriteBackMessageId && renderedMessageIds.has(batch.originWriteBackMessageId))
          )
        : Boolean(batch.sourceMessageId || batch.originWriteBackMessageId)
    if (boundToRendered) return false
    seen.add(batch.batchId)
    return true
  })
}

export function selectActiveParallelBatches(
  state: Pick<ParallelDelegationStoreState, 'batchesById'>
): ParallelDelegationBatchSnapshot[] {
  return Object.values(state.batchesById)
    .filter(
      (b) =>
        b.status === 'running' ||
        b.status === 'queued' ||
        b.tasks.some((t) => ABNORMAL_PARALLEL_TASK_STATUSES.has(t.status))
    )
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
}
