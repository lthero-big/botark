import type { LocalExecutionBinding } from '@shared/desktopServerBridge'
import type { LocalNodeCollabJobLease } from '@shared/hub/botAvailability'
import { formatBotRouteKey } from '@shared/hub/types'
import {
  MuseGatewayError,
  streamChat,
  unwrapMuseResult,
  type MuseNativeClient
} from '../muse-native'
import { getReadyMuseNativeClient } from '../muse/museIpc'
import { lastCharacters } from './previewText'
import type { IsolatedExecutor } from './localExecutionNode'
import type { RelaySessionStore } from './relaySessionStore'

type MuseBindingLookup =
  | ReadonlyMap<string, LocalExecutionBinding>
  | { getBinding(routeKey: string): LocalExecutionBinding | undefined }

export interface MuseRelayDeps {
  readonly getReadyClient?: (accountId: string) => MuseNativeClient | undefined
  readonly now?: () => number
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function extractSessionId(raw: unknown): string {
  const rec = asRecord(raw)
  if (!rec) return ''
  for (const key of ['session_id', 'sessionId', 'id'] as const) {
    const val = rec[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  const nested = asRecord(rec['session'])
  if (nested) {
    for (const key of ['session_id', 'sessionId', 'id'] as const) {
      const val = nested[key]
      if (typeof val === 'string' && val.trim()) return val.trim()
    }
  }
  return ''
}

function extractApprovalRef(raw: unknown): string | undefined {
  const rec = asRecord(raw)
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(rec?.['approvals'])
      ? (rec['approvals'] as unknown[])
      : Array.isArray(rec?.['items'])
        ? (rec['items'] as unknown[])
        : []
  for (const item of list) {
    const obj = asRecord(item)
    if (!obj) continue
    const status = typeof obj['status'] === 'string' ? obj['status'].toLowerCase() : ''
    if (status && status !== 'pending' && status !== 'awaiting_approval' && status !== 'open') continue
    const id =
      (typeof obj['id'] === 'string' && obj['id'].trim()) ||
      (typeof obj['approval_id'] === 'string' && obj['approval_id'].trim()) ||
      (typeof obj['approvalId'] === 'string' && obj['approvalId'].trim())
    if (id) return id
  }
  return undefined
}

function resolveBinding(lookup: MuseBindingLookup, routeKey: string): LocalExecutionBinding | undefined {
  if ('getBinding' in lookup) return lookup.getBinding(routeKey)
  return lookup.get(routeKey)
}

function leaseConversationKey(lease: LocalNodeCollabJobLease): string {
  return lease.conversationId || lease.collabThreadId || lease.collabScopeKey || 'direct-dm'
}

function leasePromptText(lease: LocalNodeCollabJobLease): string {
  const raw = lease.jobKind === 'group_chat_relay' || lease.jobPurpose === 'direct_dm'
    ? (lease.prompt ?? lease.coreQuestion)
    : lease.coreQuestion
  return typeof raw === 'string' ? raw : ''
}

/**
 * Controlled isolated direct DM relay executor for Meta Muse (`RHEA-768 P0-2`).
 *
 * Isolation guarantees:
 * - Completely bypasses `MuseSessionManager.runTurn` / `activeStreams` single-slot abort
 *   and `rpcRaw` WebContentsView DOM fallback.
 * - Requires native `MuseNativeClient` with `gateway.phase === 'ready'` (`isReady()`).
 * - Creates an independent `session_id` via native `session.start` (or resumes ONLY a
 *   5-tuple whitelisted `providerSessionId`) and calls `streamChat` with
 *   `strictSessionIsolation: true` so concurrent desktop and relay sessions never
 *   cancel or cross-contaminate frames.
 * - Surfaces `needs_approval` / `egress.approvals` immediately as
 *   `waiting_platform_approval` + `platformApprovalRef`.
 */
export function museRelay(
  bindings: MuseBindingLookup,
  sessionStore: RelaySessionStore,
  deps: MuseRelayDeps = {}
): IsolatedExecutor {
  const getReadyClient = deps.getReadyClient ?? getReadyMuseNativeClient
  const now = deps.now ?? Date.now

  return async (lease, signal, report) => {
    const routeKey = formatBotRouteKey(lease.targetRoute)
    const binding = resolveBinding(bindings, routeKey)
    const text = leasePromptText(lease)
    if (!binding?.localAccountId?.trim()) {
      return { outcome: 'failed', errorMessage: 'LOCAL_BINDING_MISSING' }
    }
    if (!text.trim() || lease.includesFullHistory !== false ||
        lease.isolatedSessionMode !== 'fresh_session') {
      return { outcome: 'failed', errorMessage: 'NODE_EXECUTION_FAILED' }
    }

    const conversationId = leaseConversationKey(lease)
    const requestedSessionId = (lease.providerSessionId ?? lease.collabProviderSessionId ?? '')?.trim() || ''
    if (requestedSessionId) {
      const owned = sessionStore.hasOwnedSession({
        hubId: lease.targetRoute.hubId,
        accountId: lease.targetRoute.accountId,
        conversationId,
        routeKey,
        providerSessionId: requestedSessionId
      })
      if (!owned) {
        return { outcome: 'failed', errorMessage: 'RELAY_SESSION_NOT_OWNED' }
      }
    }

    const client = getReadyClient(binding.localAccountId)
    if (!client || !client.gateway.isReady() || client.gateway.phase !== 'ready') {
      return { outcome: 'failed', errorMessage: 'PROVIDER_GATEWAY_NOT_READY' }
    }

    if (signal.aborted) {
      return { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
    }

    let sessionId = requestedSessionId
    if (!sessionId) {
      try {
        const started = unwrapMuseResult(
          await client.gateway.request('session.start', {}, 15_000, signal)
        )
        sessionId = extractSessionId(started)
      } catch (err) {
        if (signal.aborted) {
          return { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
        }
        if (err instanceof MuseGatewayError && (err.code === 'signed_out' || err.code === 'cvm_required')) {
          return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED' }
        }
        return { outcome: 'failed', errorMessage: 'NODE_EXECUTION_FAILED' }
      }
      if (!sessionId) return { outcome: 'failed', errorMessage: 'NODE_EXECUTION_FAILED' }
      sessionStore.recordOwnedSession({
        hubId: lease.targetRoute.hubId,
        accountId: lease.targetRoute.accountId,
        conversationId,
        routeKey,
        providerSessionId: sessionId
      })
    }

    let acceptedAtMs: number | undefined
    try {
      await client.chat.ensure()
      const result = await streamChat(
        client.gateway,
        client.chat,
        {
          text,
          nodeId: client.nodeId,
          sessionId,
          strictSessionIsolation: true,
          onAck: () => {
            if (acceptedAtMs !== undefined) return
            acceptedAtMs = now()
            void report({ phase: 'accepted_by_platform', acceptedAtMs }).catch(() => undefined)
          },
          onApprovalRequired: (fallbackRef) => {
            void (async () => {
              let ref = fallbackRef
              try {
                const rawApprovals = unwrapMuseResult(
                  await client.gateway.request('egress.approvals', {}, 4_000, signal)
                )
                const probed = extractApprovalRef(rawApprovals)
                if (probed) ref = probed
              } catch {
                /* fall back to event ref */
              }
              await report({
                phase: 'waiting_platform_approval',
                acceptedAtMs,
                platformApprovalRef: ref
              })
            })().catch(() => undefined)
          }
        },
        (update) => {
          if (!update.done && update.text.trim()) {
            void report({
              phase: 'streaming',
              acceptedAtMs,
              progressPreview: lastCharacters(update.text, 200),
              progressPhase: 'streaming'
            }).catch(() => undefined)
          }
        },
        {
          signal,
          timeoutMs: Math.min(90_000, lease.timeoutMs)
        }
      )

      const replyText = result.text.trim()
      if (!replyText) return { outcome: 'failed', errorMessage: 'PROVIDER_EMPTY_REPLY', acceptedAtMs }
      sessionStore.recordOwnedSession({
        hubId: lease.targetRoute.hubId,
        accountId: lease.targetRoute.accountId,
        conversationId,
        routeKey,
        providerSessionId: sessionId
      })
      return {
        outcome: 'completed',
        replyText,
        providerSessionId: sessionId,
        acceptedAtMs
      }
    } catch (err) {
      if (signal.aborted) {
        try {
          await client.gateway.request('chat.cancel', { session_id: sessionId }, 3_000)
          return { outcome: 'cancelled', cancellationOutcome: 'remote_interrupted' }
        } catch {
          return { outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' }
        }
      }
      if (err instanceof MuseGatewayError && (err.code === 'signed_out' || err.code === 'cvm_required')) {
        return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED', acceptedAtMs }
      }
      return { outcome: 'failed', errorMessage: 'NODE_EXECUTION_FAILED', acceptedAtMs }
    }
  }
}
