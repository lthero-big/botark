import { randomUUID } from 'node:crypto'
import type { LocalExecutionBinding } from '@shared/desktopServerBridge'
import type { LocalNodeCollabJobLease } from '@shared/hub/botAvailability'
import { formatBotRouteKey } from '@shared/hub/types'
import { GrokConnectError, type GrokConnectClient } from '../grok/connectClient'
import { clientForGrokAccount, watchUntilReply } from '../grok/grokRpc'
import type { IsolatedExecutor } from './localExecutionNode'
import type { RelaySessionStore } from './relaySessionStore'

type GrokBindingLookup =
  | ReadonlyMap<string, LocalExecutionBinding>
  | { getBinding(routeKey: string): LocalExecutionBinding | undefined }

export interface GrokRelayDeps {
  readonly getClient?: (accountId: string) => Promise<GrokConnectClient>
  readonly watchReply?: typeof watchUntilReply
  readonly now?: () => number
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function firstNonEmptyString(rec: Record<string, unknown> | undefined, keys: readonly string[]): string {
  if (!rec) return ''
  for (const key of keys) {
    const val = rec[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return ''
}

function isSyntheticGrokDefaultSession(sessionId: string): boolean {
  return !sessionId || sessionId.startsWith('grok-default:')
}

function resolveBinding(lookup: GrokBindingLookup, routeKey: string): LocalExecutionBinding | undefined {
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

async function resolveAgentId(client: GrokConnectClient, binding: LocalExecutionBinding): Promise<string> {
  if (binding.selectedAgentId?.trim()) return binding.selectedAgentId.trim()
  const raw = await client.listAgents({ includeTeamAgents: true })
  const root = asRecord(raw)
  const rows =
    (Array.isArray(root?.['agents']) && root['agents']) ||
    (Array.isArray(root?.['rows']) && root['rows']) ||
    (Array.isArray(raw) && raw) ||
    []
  for (const row of rows as unknown[]) {
    const agentId = firstNonEmptyString(asRecord(row), ['agentId', 'agent_id', 'legacyAgentId', 'id'])
    if (agentId) return agentId
  }
  return ''
}

/**
 * Controlled isolated direct DM relay executor for Grok Bot (`RHEA-768 P1-4`).
 *
 * Isolation guarantees:
 * - Always creates a fresh session via `StartFreshGrokBotConversation` on turn 1, or resumes
 *   ONLY a 5-tuple whitelisted `providerSessionId` owned by this relay (never `grok-default:*`).
 * - Always passes `suppressBroadcast: true` to `watchUntilReply` so remote DM turns never
 *   leak stream events into the desktop renderer window.
 * - On cancellation, attempts `InterruptGrokBotAgentRun` with real `agent_id` + real `session_id`;
 *   reports `remote_interrupted` ONLY when the upstream RPC confirms success, otherwise
 *   honestly reports `local_wait_aborted`.
 */
export function grokRelay(
  bindings: GrokBindingLookup,
  sessionStore: RelaySessionStore,
  deps: GrokRelayDeps = {}
): IsolatedExecutor {
  const getClient = deps.getClient ?? ((accountId: string) => clientForGrokAccount(accountId))
  const watchReply = deps.watchReply ?? watchUntilReply
  const now = deps.now ?? Date.now

  return async (lease, signal, report) => {
    const routeKey = formatBotRouteKey(lease.targetRoute)
    const binding = resolveBinding(bindings, routeKey)
    const text = leasePromptText(lease)
    if (!binding?.localAccountId?.trim() || !text.trim() || lease.includesFullHistory !== false ||
        lease.isolatedSessionMode !== 'fresh_session') {
      return { outcome: 'failed' }
    }

    const conversationId = leaseConversationKey(lease)
    const requestedSessionId = (lease.providerSessionId ?? lease.collabProviderSessionId ?? '')?.trim() || ''
    if (requestedSessionId) {
      if (isSyntheticGrokDefaultSession(requestedSessionId)) {
        return { outcome: 'failed' }
      }
      const owned = sessionStore.hasOwnedSession({
        hubId: lease.targetRoute.hubId,
        accountId: lease.targetRoute.accountId,
        conversationId,
        routeKey,
        providerSessionId: requestedSessionId
      })
      if (!owned) {
        return { outcome: 'failed' }
      }
    }

    let client: GrokConnectClient
    try {
      client = await getClient(binding.localAccountId)
    } catch (err) {
      if (err instanceof GrokConnectError && (err.status === 401 || err.status === 403 || err.code === 'not-connected')) {
        return { outcome: 'auth_expired' }
      }
      return { outcome: 'failed' }
    }

    if (signal.aborted) {
      return { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
    }

    let agentId = ''
    try {
      agentId = await resolveAgentId(client, binding)
    } catch (err) {
      if (err instanceof GrokConnectError && (err.status === 401 || err.status === 403)) {
        return { outcome: 'auth_expired' }
      }
      return { outcome: 'failed' }
    }
    if (!agentId) return { outcome: 'failed' }

    let sessionId = requestedSessionId
    if (!sessionId) {
      try {
        const fresh = await client.unary<Record<string, unknown>, Record<string, unknown>>(
          'StartFreshGrokBotConversation',
          { agent_id: agentId },
          'grokbot',
          signal
        )
        sessionId = firstNonEmptyString(asRecord(fresh), ['sessionId', 'session_id'])
      } catch (err) {
        if (signal.aborted) {
          return { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
        }
        if (err instanceof GrokConnectError && (err.status === 401 || err.status === 403)) {
          return { outcome: 'auth_expired' }
        }
        return { outcome: 'failed' }
      }
      if (isSyntheticGrokDefaultSession(sessionId)) {
        return { outcome: 'failed' }
      }
      sessionStore.recordOwnedSession({
        hubId: lease.targetRoute.hubId,
        accountId: lease.targetRoute.accountId,
        conversationId,
        routeKey,
        providerSessionId: sessionId
      })
    }

    if (signal.aborted) {
      return { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
    }

    const messageId = randomUUID()
    let acceptedAtMs: number | undefined
    try {
      await client.sendUserMessage(
        {
          agentId,
          sessionId,
          messageId,
          text,
          sentAtMs: now()
        },
        signal
      )
      acceptedAtMs = now()
      await report({ phase: 'accepted_by_platform', acceptedAtMs })
    } catch (err) {
      if (signal.aborted) {
        return { outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' }
      }
      if (err instanceof GrokConnectError && (err.status === 401 || err.status === 403)) {
        return { outcome: 'auth_expired' }
      }
      return { outcome: 'failed' }
    }

    try {
      const watched = await watchReply(client, {
        accountId: binding.localAccountId,
        agentId,
        sessionId,
        afterMessageId: messageId,
        timeoutMs: Math.min(90_000, lease.timeoutMs),
        signal,
        suppressBroadcast: true,
        onDelta: ({ text: deltaText, done }) => {
          if (!done && deltaText.trim()) {
            void report({
              phase: 'streaming',
              acceptedAtMs,
              progressPreview: deltaText.slice(-200),
              progressPhase: 'streaming'
            }).catch(() => undefined)
          }
        }
      })

      if (watched.turnFailed) {
        return { outcome: 'failed' }
      }
      const replyText =
        watched.messages.length > 0
          ? watched.messages.map((m) => m.text.trim()).filter(Boolean).join('\n\n')
          : watched.text.trim()
      if (!replyText) {
        return { outcome: 'failed' }
      }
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
        // Honest cancellation: only report remote_interrupted if InterruptGrokBotAgentRun confirms success.
        if (!isSyntheticGrokDefaultSession(sessionId)) {
          try {
            await client.unary(
              'InterruptGrokBotAgentRun',
              {
                agent_id: agentId,
                session_id: sessionId,
                reason: 'user_interrupt'
              },
              'grokbot',
              AbortSignal.timeout(4_000)
            )
            return { outcome: 'cancelled', cancellationOutcome: 'remote_interrupted' }
          } catch {
            return { outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' }
          }
        }
        return { outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' }
      }
      if (err instanceof GrokConnectError && (err.status === 401 || err.status === 403)) {
        return { outcome: 'auth_expired' }
      }
      return { outcome: 'failed' }
    }
  }
}
