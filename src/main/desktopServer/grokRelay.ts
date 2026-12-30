import type { LocalExecutionBinding } from '@shared/desktopServerBridge'
import type { LocalNodeCollabJobLease } from '@shared/hub/botAvailability'
import { formatBotRouteKey } from '@shared/hub/types'
import { GrokConnectError, type GrokConnectClient } from '../grok/connectClient'
import {
  computeDeterministicGrokMessageId,
  getGrokMainSessionCoordinator,
  inspectGrokSendRefusal,
  inspectGrokSendStatus,
  type GrokMainSessionCoordinator
} from '../grok/grokMainSessionCoordinator'
import { clientForGrokAccount, watchUntilReply } from '../grok/grokRpc'
import type { IsolatedExecutor } from './localExecutionNode'
import type { RelayMainSessionGrantStore } from './relayMainSessionGrantStore'

type GrokBindingLookup =
  | ReadonlyMap<string, LocalExecutionBinding>
  | { getBinding(routeKey: string): LocalExecutionBinding | undefined }

export interface GrokRelayDeps {
  readonly getClient?: (accountId: string) => Promise<GrokConnectClient>
  readonly watchReply?: typeof watchUntilReply
  readonly coordinator?: GrokMainSessionCoordinator
  readonly now?: () => number
  readonly mutexWaitTimeoutMs?: number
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

function resolveBinding(lookup: GrokBindingLookup, routeKey: string): LocalExecutionBinding | undefined {
  if ('getBinding' in lookup) return lookup.getBinding(routeKey)
  return lookup.get(routeKey)
}

function leaseConversationKey(lease: LocalNodeCollabJobLease): string {
  return lease.conversationId || lease.collabThreadId || lease.collabScopeKey || 'direct-dm'
}

function leasePromptText(lease: LocalNodeCollabJobLease): string {
  const raw =
    lease.jobKind === 'group_chat_relay' || lease.jobPurpose === 'direct_dm'
      ? (lease.prompt ?? lease.coreQuestion)
      : lease.coreQuestion
  return typeof raw === 'string' ? raw : ''
}

/**
 * Controlled Grok official main-session direct DM executor (Scheme B, `RHEA-918` / `RHEA-919` / `RHEA-937`).
 *
 * Security invariants:
 * - **P1-9 Zero `StartFreshGrokBotConversation`**: NEVER calls `StartFreshGrokBotConversation`
 *   on any path; rejects `named` / `fresh_session` / non-`direct_dm` / `friend_collab` /
 *   `continuationOfJobId` leases BEFORE calling `getClient` or any upstream RPC.
 * - **Strict 6-tuple local grant & fixed `agentId` (`Risk ③`)**: requires a confirmed entry in
 *   `RelayMainSessionGrantStore` matching `(hubId, accountId, routeKey, 'grok', localAccountId, agentId)`
 *   and NEVER falls back to `listAgents()[0]`.
 * - **P1-11 Turn mutex**: serializes concurrent local & relay sends to `(localAccountId, agentId, '')`
 *   via `GrokMainSessionCoordinator`; wait timeout fails closed (`MAIN_SESSION_BUSY`, zero send).
 * - **P1-12 Post-crash idempotency & shared refusal check**: persists `{ grokMessageId, state }`
 *   (`0o600`, IDs only) BEFORE sending. If an interrupted/restarted send is already recorded,
 *   queries `getSendStatus` first: resumes wait if accepted, or stops (`MAIN_SESSION_SEND_STATUS_UNKNOWN`)
 *   without resending if status is unknown. Uses shared `inspectGrokSendRefusal`.
 * - **P1-13 Exact per-turn watch suppression**: registers the exact `grokMessageId` turn with
 *   `GrokMainSessionCoordinator`, marks delivered on completion, and restores local display if
 *   the relay times out or cancels after upstream acceptance.
 */
export function grokRelay(
  bindings: GrokBindingLookup,
  grantStore: RelayMainSessionGrantStore,
  deps: GrokRelayDeps = {}
): IsolatedExecutor {
  const getClient = deps.getClient ?? ((accountId: string) => clientForGrokAccount(accountId))
  const watchReply = deps.watchReply ?? watchUntilReply
  const coordinator = deps.coordinator ?? getGrokMainSessionCoordinator()
  const now = deps.now ?? Date.now

  return async (lease, signal, report) => {
    const routeKey = formatBotRouteKey(lease.targetRoute)
    const text = leasePromptText(lease)

    // P1-9: Reject non-main / named / fresh_session / automation / continuation BEFORE any RPC.
    if (lease.sessionKind !== 'main' || lease.isolatedSessionMode !== 'authorized_main_session') {
      return { outcome: 'failed', errorMessage: 'GROK_ISOLATED_SESSION_UNAVAILABLE' }
    }
    if (
      lease.jobKind !== 'group_chat_relay' ||
      lease.jobPurpose !== 'direct_dm' ||
      Boolean(lease.continuationOfJobId) ||
      lease.includesFullHistory !== false
    ) {
      return { outcome: 'failed', errorMessage: 'MAIN_SESSION_AUTOMATION_FORBIDDEN' }
    }
    if (!text.trim()) {
      return { outcome: 'failed', errorMessage: 'NODE_EXECUTION_FAILED' }
    }
    // Main-session lease MUST NOT carry an injected providerSessionId (`P1-5` / `RHEA-918 §3`).
    const requestedSessionId = (lease.providerSessionId ?? lease.collabProviderSessionId ?? '')?.trim() || ''
    if (requestedSessionId) {
      return { outcome: 'failed', errorMessage: 'RELAY_SESSION_NOT_OWNED' }
    }

    const binding = resolveBinding(bindings, routeKey)
    const localAccountId = binding?.localAccountId?.trim() || ''
    if (!localAccountId) {
      return { outcome: 'failed', errorMessage: 'LOCAL_BINDING_MISSING' }
    }
    // Risk ③: Strict fixed `agentId` from main-process binding; NEVER fall back to `listAgents()[0]`.
    const agentId = binding?.selectedAgentId?.trim() || ''
    if (!agentId) {
      return { outcome: 'failed', errorMessage: 'GROK_AGENT_UNRESOLVED' }
    }

    const checkLocalGrant = (): boolean =>
      grantStore.hasAuthorizedMainSession({
        hubId: lease.targetRoute.hubId,
        accountId: lease.targetRoute.accountId,
        routeKey,
        localAccountId,
        agentId
      })

    if (!checkLocalGrant()) {
      const hasOtherGrantForRoute = grantStore.hasGrantForRoute(
        lease.targetRoute.hubId,
        lease.targetRoute.accountId,
        routeKey
      )
      return {
        outcome: 'failed',
        errorMessage: hasOtherGrantForRoute ? 'MAIN_SESSION_AGENT_MISMATCH' : 'MAIN_SESSION_NOT_AUTHORIZED'
      }
    }

    if (signal.aborted) {
      return { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
    }

    const conversationId = leaseConversationKey(lease)
    const grokMessageId = computeDeterministicGrokMessageId({
      hubId: lease.targetRoute.hubId,
      conversationId,
      sourceMessageId: lease.sourceMessageId,
      dedupKey: lease.dedupKey,
      routeKey
    })

    // P1-11: Acquire serialized main-session turn mutex with bounded wait and TTL.
    const lockTtlMs = Math.min(90_000, lease.timeoutMs) + 10_000
    const waitTimeoutMs =
      deps.mutexWaitTimeoutMs ?? Math.min(20_000, Math.max(1_000, Math.floor(lease.timeoutMs / 2)))
    const acquired = await coordinator.acquireTurnMutex(localAccountId, agentId, {
      owner: 'relay',
      ownerId: lease.leaseId,
      messageId: grokMessageId,
      ttlMs: lockTtlMs,
      waitTimeoutMs,
      signal
    })
    if (!acquired.ok) {
      if (acquired.reason === 'aborted') {
        return { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
      }
      return { outcome: 'failed', errorMessage: 'MAIN_SESSION_BUSY' }
    }

    let acceptedAtMs: number | undefined
    let registeredSuppression = false
    let deliveredToHub = false
    let turnAfterUpdatedSeq: string | undefined

    try {
      // Re-verify grant after waiting on the mutex (anti-TOCTOU).
      if (!checkLocalGrant()) {
        return { outcome: 'failed', errorMessage: 'MAIN_SESSION_AUTH_REVOKED' }
      }

      let client: GrokConnectClient
      try {
        client = await getClient(localAccountId)
      } catch (err) {
        if (isGrokAuthFailure(err)) {
          return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED' }
        }
        return { outcome: 'failed', errorMessage: 'PROVIDER_GATEWAY_NOT_READY' }
      }

      if (signal.aborted) {
        return { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
      }

      // P1-12: Check persistent send ledger BEFORE sending to prevent post-crash double delivery.
      const priorEntry = coordinator.getSendLedgerEntry(grokMessageId)
      let alreadyAcceptedByPlatform = false
      let recoveredEchoEntryId = priorEntry?.echoEntryId

      if (priorEntry) {
        if (priorEntry.state === 'completed') {
          return { outcome: 'failed', errorMessage: 'MAIN_SESSION_SEND_STATUS_UNKNOWN' }
        }
        if (priorEntry.state === 'sending' || priorEntry.state === 'accepted') {
          let statusRaw: unknown
          try {
            statusRaw = await client.getSendStatus(
              { agentId, sessionId: '', messageId: grokMessageId },
              signal
            )
          } catch (err) {
            if (signal.aborted) {
              return { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
            }
            if (isGrokAuthFailure(err)) {
              return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED' }
            }
            // Unknown status after crash: fail-closed, NEVER resend automatically.
            return { outcome: 'failed', errorMessage: 'MAIN_SESSION_SEND_STATUS_UNKNOWN' }
          }
          const statusCheck = inspectGrokSendStatus(statusRaw)
          if (statusCheck.state === 'accepted') {
            alreadyAcceptedByPlatform = true
            recoveredEchoEntryId = statusCheck.echoEntryId ?? recoveredEchoEntryId
            acceptedAtMs = priorEntry.updatedAtMs || now()
            coordinator.recordSendLedgerState(
              {
                grokMessageId,
                hubId: lease.targetRoute.hubId,
                accountId: lease.targetRoute.accountId,
                routeKey,
                localAccountId,
                agentId,
                state: 'accepted',
                ...(recoveredEchoEntryId ? { echoEntryId: recoveredEchoEntryId } : {})
              },
              false
            )
          } else if (statusCheck.state === 'refused') {
            coordinator.recordSendLedgerState(
              {
                grokMessageId,
                hubId: lease.targetRoute.hubId,
                accountId: lease.targetRoute.accountId,
                routeKey,
                localAccountId,
                agentId,
                state: 'refused'
              },
              false
            )
            return { outcome: 'failed', errorMessage: 'PROVIDER_TURN_FAILED' }
          } else {
            // Unknown status after crash: stop and require explicit user resend.
            return { outcome: 'failed', errorMessage: 'MAIN_SESSION_SEND_STATUS_UNKNOWN' }
          }
        }
      }

      // Register exact per-turn suppression BEFORE sending so watch stream matches the user echo.
      coordinator.registerRelayTurn({
        localAccountId,
        agentId,
        grokMessageId,
        ...(recoveredEchoEntryId ? { echoEntryId: recoveredEchoEntryId } : {})
      })
      registeredSuppression = true

      if (!alreadyAcceptedByPlatform) {
        // Persist `{ grokMessageId, state: 'sending' }` BEFORE upstream send (`P1-12`).
        try {
          coordinator.recordSendLedgerState(
            {
              grokMessageId,
              hubId: lease.targetRoute.hubId,
              accountId: lease.targetRoute.accountId,
              routeKey,
              localAccountId,
              agentId,
              state: 'sending'
            },
            true
          )
        } catch {
          coordinator.clearSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
          registeredSuppression = false
          return { outcome: 'failed', errorMessage: 'NODE_EXECUTION_FAILED' }
        }

        // Best-effort local watermark for reply anchoring (never uploaded to Hub).
        try {
          const watermarkRaw = asRecord(
            await client.listTranscriptEntries({ agentId, sessionId: '', limit: 1 }, signal)
          )
          const seq = firstNonEmptyString(watermarkRaw, [
            'currentUpdatedSeq',
            'current_updated_seq',
            'watermark'
          ])
          if (seq) turnAfterUpdatedSeq = seq
        } catch {
          if (signal.aborted) {
            coordinator.clearSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
            registeredSuppression = false
            return { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
          }
          /* watermark is best-effort; afterMessageId anchors the reply */
        }

        try {
          const sendRes = await client.sendUserMessage(
            {
              agentId,
              sessionId: '',
              messageId: grokMessageId,
              text,
              sentAtMs: now()
            },
            signal
          )

          // Shared refusal inspection (`P1-12`): never treat a refused message as accepted!
          const refusalCheck = inspectGrokSendRefusal(sendRes)
          if (refusalCheck.refused) {
            coordinator.recordSendLedgerState(
              {
                grokMessageId,
                hubId: lease.targetRoute.hubId,
                accountId: lease.targetRoute.accountId,
                routeKey,
                localAccountId,
                agentId,
                state: 'refused'
              },
              false
            )
            coordinator.clearSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
            registeredSuppression = false
            return { outcome: 'failed', errorMessage: 'PROVIDER_TURN_FAILED' }
          }

          const sendRec = asRecord(sendRes)
          const echoId = firstNonEmptyString(sendRec, ['echoEntryId', 'echo_entry_id', 'entryId', 'entry_id'])
          const reqId = firstNonEmptyString(sendRec, ['requestId', 'request_id'])
          if (echoId || reqId) {
            coordinator.bindRelayTurnIdentifiers({
              localAccountId,
              agentId,
              grokMessageId,
              ...(echoId ? { echoEntryId: echoId } : {}),
              ...(reqId ? { requestId: reqId } : {})
            })
          }
          acceptedAtMs = now()
          coordinator.recordSendLedgerState(
            {
              grokMessageId,
              hubId: lease.targetRoute.hubId,
              accountId: lease.targetRoute.accountId,
              routeKey,
              localAccountId,
              agentId,
              state: 'accepted',
              ...(echoId ? { echoEntryId: echoId } : {})
            },
            false
          )
          await report({ phase: 'accepted_by_platform', acceptedAtMs })
        } catch (err) {
          if (signal.aborted) {
            coordinator.restoreSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
            registeredSuppression = false
            return { outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' }
          }
          if (isGrokAuthFailure(err)) {
            coordinator.clearSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
            registeredSuppression = false
            return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED' }
          }
          coordinator.clearSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
          registeredSuppression = false
          return { outcome: 'failed', errorMessage: 'NODE_EXECUTION_FAILED' }
        }
      } else {
        await report({ phase: 'accepted_by_platform', acceptedAtMs })
      }

      try {
        const watched = await watchReply(client, {
          accountId: localAccountId,
          agentId,
          sessionId: '',
          ...(turnAfterUpdatedSeq ? { afterUpdatedSeq: turnAfterUpdatedSeq } : {}),
          afterMessageId: grokMessageId,
          timeoutMs: Math.min(90_000, lease.timeoutMs),
          signal,
          suppressBroadcast: true,
          onEntryObserved: (info) => {
            coordinator.bindRelayTurnIdentifiers({
              localAccountId,
              agentId,
              grokMessageId,
              ...(info.echoEntryId ? { echoEntryId: info.echoEntryId } : {}),
              ...(info.requestId ? { requestId: info.requestId } : {}),
              ...(info.role === 'assistant' ? { assistantEntryId: info.entryId } : { echoEntryId: info.entryId })
            })
          },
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

        if (watched.echoEntryId) {
          coordinator.bindRelayTurnIdentifiers({
            localAccountId,
            agentId,
            grokMessageId,
            echoEntryId: watched.echoEntryId
          })
        }

        if (watched.turnFailed) {
          coordinator.recordSendLedgerState(
            {
              grokMessageId,
              hubId: lease.targetRoute.hubId,
              accountId: lease.targetRoute.accountId,
              routeKey,
              localAccountId,
              agentId,
              state: 'failed'
            },
            false
          )
          coordinator.restoreSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
          registeredSuppression = false
          return { outcome: 'failed', errorMessage: 'PROVIDER_TURN_FAILED', acceptedAtMs }
        }

        const replyText =
          watched.messages.length > 0
            ? watched.messages.map((m) => m.text.trim()).filter(Boolean).join('\n\n')
            : watched.text.trim()
        if (!replyText) {
          coordinator.restoreSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
          registeredSuppression = false
          return { outcome: 'failed', errorMessage: 'PROVIDER_EMPTY_REPLY', acceptedAtMs }
        }

        // Anti-TOCTOU grant re-check before returning reply to Hub.
        if (!checkLocalGrant()) {
          coordinator.restoreSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
          registeredSuppression = false
          return { outcome: 'failed', errorMessage: 'MAIN_SESSION_AUTH_REVOKED', acceptedAtMs }
        }

        coordinator.recordSendLedgerState(
          {
            grokMessageId,
            hubId: lease.targetRoute.hubId,
            accountId: lease.targetRoute.accountId,
            routeKey,
            localAccountId,
            agentId,
            state: 'completed',
            ...(watched.echoEntryId ? { echoEntryId: watched.echoEntryId } : {})
          },
          false
        )
        coordinator.markRelayTurnDelivered(localAccountId, agentId, grokMessageId)
        deliveredToHub = true
        return {
          outcome: 'completed',
          replyText,
          sessionKind: 'main',
          acceptedAtMs
        }
      } catch (err) {
        if (signal.aborted) {
          // P1-13: If message was already accepted, restore local display so the reply is never lost on both sides!
          if (acceptedAtMs !== undefined) {
            coordinator.restoreSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
            registeredSuppression = false
          }
          // Risk ⑥: Only attempt remote interrupt while still holding the turn mutex and turn was accepted.
          if (
            acceptedAtMs !== undefined &&
            coordinator.isTurnMutexHeldBy(localAccountId, agentId, lease.leaseId, grokMessageId)
          ) {
            try {
              await client.unary(
                'InterruptGrokBotAgentRun',
                {
                  agent_id: agentId,
                  session_id: '',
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
        if (acceptedAtMs !== undefined) {
          coordinator.restoreSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
          registeredSuppression = false
        }
        if (isGrokAuthFailure(err)) {
          return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED', acceptedAtMs }
        }
        return { outcome: 'failed', errorMessage: 'NODE_EXECUTION_FAILED', acceptedAtMs }
      }
    } finally {
      if (registeredSuppression && !deliveredToHub) {
        if (acceptedAtMs !== undefined) {
          coordinator.restoreSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
        } else {
          coordinator.clearSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
        }
      }
      acquired.lease.release()
    }
  }
}
