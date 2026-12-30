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
  readonly sessionPollDelayMs?: number
}

const DEFAULT_SESSION_POLL_DELAY_MS = 100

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

function isGrokAuthFailure(err: unknown): boolean {
  return (
    err instanceof GrokConnectError &&
    (err.status === 401 ||
      err.status === 403 ||
      err.code === 'not-connected' ||
      err.code === 'unauthenticated' ||
      err.code === 'permission_denied')
  )
}

function extractRawSessionIdField(raw: unknown): string {
  const root = asRecord(raw)
  if (!root) return ''
  const direct = firstNonEmptyString(root, ['sessionId', 'session_id'])
  if (direct) return direct
  const nested = asRecord(root['session'])
  return firstNonEmptyString(nested, ['sessionId', 'session_id'])
}

function extractGrokSessionId(raw: unknown): string {
  const id = extractRawSessionIdField(raw)
  return isSyntheticGrokDefaultSession(id) ? '' : id
}

/**
 * Strictly parses `ListGrokBotAgentSessions` response (`{ sessions: [...] }`).
 * Fail-closed (`{ ok: false }`) if outer structure is unrecognized/non-array or if ANY
 * entry lacks a valid non-empty `sessionId`/`session_id` (RHEA-904 P2-3).
 */
function parseStrictGrokSessionList(
  raw: unknown
): { readonly ok: true; readonly ids: string[] } | { readonly ok: false } {
  const root = asRecord(raw)
  if (!root || !Array.isArray(root['sessions'])) {
    return { ok: false }
  }
  const ids: string[] = []
  const seen = new Set<string>()
  for (const entry of root['sessions'] as unknown[]) {
    const id = extractRawSessionIdField(entry)
    if (!id) {
      return { ok: false }
    }
    if (seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return { ok: true, ids }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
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
 * Controlled isolated direct DM relay executor for Grok Bot (`RHEA-768 P1-4`, `RHEA-899 P0-1`).
 *
 * Isolation guarantees:
 * - Always creates a fresh session via `StartFreshGrokBotConversation` on turn 1 (capturing
 *   direct/nested `sessionId` or exact before/after `ListGrokBotAgentSessions` diff when the RPC
 *   returns `{}`), or resumes ONLY a 5-tuple whitelisted `providerSessionId` owned by this relay
 *   (never `grok-default:*` or pre-existing user main threads).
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
  const sessionPollDelayMs = deps.sessionPollDelayMs ?? DEFAULT_SESSION_POLL_DELAY_MS

  return async (lease, signal, report) => {
    const routeKey = formatBotRouteKey(lease.targetRoute)
    const binding = resolveBinding(bindings, routeKey)
    const text = leasePromptText(lease)
    if (!binding?.localAccountId?.trim()) {
      return { outcome: 'failed', errorMessage: 'LOCAL_BINDING_MISSING' }
    }
    if (!text.trim() || lease.includesFullHistory !== false || lease.isolatedSessionMode !== 'fresh_session') {
      return { outcome: 'failed', errorMessage: 'NODE_EXECUTION_FAILED' }
    }

    const conversationId = leaseConversationKey(lease)
    const requestedSessionId = (lease.providerSessionId ?? lease.collabProviderSessionId ?? '')?.trim() || ''
    if (requestedSessionId) {
      if (isSyntheticGrokDefaultSession(requestedSessionId)) {
        return { outcome: 'failed', errorMessage: 'RELAY_SESSION_NOT_OWNED' }
      }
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

    let client: GrokConnectClient
    try {
      client = await getClient(binding.localAccountId)
    } catch (err) {
      if (isGrokAuthFailure(err)) {
        return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED' }
      }
      return { outcome: 'failed', errorMessage: 'PROVIDER_GATEWAY_NOT_READY' }
    }

    if (signal.aborted) {
      return { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
    }

    let agentId = ''
    try {
      agentId = await resolveAgentId(client, binding)
    } catch (err) {
      if (isGrokAuthFailure(err)) {
        return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED' }
      }
      return { outcome: 'failed', errorMessage: 'NODE_EXECUTION_FAILED' }
    }
    if (!agentId) return { outcome: 'failed', errorMessage: 'GROK_AGENT_UNRESOLVED' }

    let sessionId = requestedSessionId
    if (!sessionId) {
      let beforeSessionIds: Set<string>
      try {
        const beforeRaw = await client.unary<Record<string, unknown>, Record<string, unknown>>(
          'ListGrokBotAgentSessions',
          { agent_id: agentId },
          'grokbot',
          signal
        )
        const parsedBefore = parseStrictGrokSessionList(beforeRaw)
        if (!parsedBefore.ok) {
          return { outcome: 'failed', errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE' }
        }
        beforeSessionIds = new Set(parsedBefore.ids)
      } catch (err) {
        if (signal.aborted) {
          return { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
        }
        if (isGrokAuthFailure(err)) {
          return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED' }
        }
        return { outcome: 'failed', errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE' }
      }

      try {
        const fresh = await client.unary<Record<string, unknown>, Record<string, unknown>>(
          'StartFreshGrokBotConversation',
          { agent_id: agentId },
          'grokbot',
          signal
        )
        sessionId = extractGrokSessionId(fresh)
      } catch (err) {
        if (signal.aborted) {
          return { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
        }
        if (isGrokAuthFailure(err)) {
          return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED' }
        }
        return { outcome: 'failed', errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE' }
      }

      if (!sessionId) {
        try {
          for (let attempt = 0; attempt < 2 && !sessionId; attempt++) {
            if (attempt > 0 && sessionPollDelayMs > 0) {
              await sleepAbortable(sessionPollDelayMs, signal)
            }
            const afterRaw = await client.unary<Record<string, unknown>, Record<string, unknown>>(
              'ListGrokBotAgentSessions',
              { agent_id: agentId },
              'grokbot',
              signal
            )
            const parsedAfter = parseStrictGrokSessionList(afterRaw)
            if (!parsedAfter.ok) {
              return { outcome: 'failed', errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE' }
            }
            const added = parsedAfter.ids.filter(
              (id) => !isSyntheticGrokDefaultSession(id) && !beforeSessionIds.has(id)
            )
            if (added.length === 1) {
              sessionId = added[0]!
              break
            }
            if (added.length > 1) {
              // Fail closed: cannot unambiguously prove which session belongs to this relay turn.
              return { outcome: 'failed', errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE' }
            }
          }
        } catch (err) {
          if (signal.aborted) {
            return { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
          }
          if (isGrokAuthFailure(err)) {
            return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED' }
          }
          return { outcome: 'failed', errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE' }
        }
      }

      if (isSyntheticGrokDefaultSession(sessionId) || beforeSessionIds.has(sessionId)) {
        return { outcome: 'failed', errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE' }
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
      if (isGrokAuthFailure(err)) {
        return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED' }
      }
      return { outcome: 'failed', errorMessage: 'NODE_EXECUTION_FAILED' }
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
        return { outcome: 'failed', errorMessage: 'PROVIDER_TURN_FAILED', acceptedAtMs }
      }
      const replyText =
        watched.messages.length > 0
          ? watched.messages.map((m) => m.text.trim()).filter(Boolean).join('\n\n')
          : watched.text.trim()
      if (!replyText) {
        return { outcome: 'failed', errorMessage: 'PROVIDER_EMPTY_REPLY', acceptedAtMs }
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
      if (isGrokAuthFailure(err)) {
        return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED', acceptedAtMs }
      }
      return { outcome: 'failed', errorMessage: 'NODE_EXECUTION_FAILED', acceptedAtMs }
    }
  }
}
