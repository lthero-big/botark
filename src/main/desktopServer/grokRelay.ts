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
import { compareGrokEntries, isGrokSendAnchor, transcriptEntries } from '../grok/grokTranscriptWatch'
import type { IsolatedExecutor } from './localExecutionNode'
import type { RelayMainSessionGrantStore } from './relayMainSessionGrantStore'

/** Abort reasons that explicitly authorize an upstream `InterruptGrokBotAgentRun` (`RHEA-940 P1-B`). */
function isExplicitUserCancelOrRevokeReason(reason: unknown): boolean {
  return (
    reason === 'user_cancelled' ||
    reason === 'revoked' ||
    reason === 'main_session_revoked' ||
    reason === 'route_revoked'
  )
}

/**
 * Re-reads an already-completed main-session turn's reply from upstream transcript on retry
 * (`RHEA-940 P1-C`) without storing message bodies in the local ledger or re-sending the prompt.
 */
async function recoverCompletedReplyFromTranscript(
  client: GrokConnectClient,
  agentId: string,
  grokMessageId: string,
  priorEchoEntryId: string | undefined,
  priorAssistantEntryIds: readonly string[] | undefined,
  signal: AbortSignal
): Promise<{ readonly replyText: string; readonly assistantEntryIds: readonly string[] } | undefined> {
  if (typeof client.listTranscriptEntries !== 'function') return undefined
  try {
    const rawPage = await client.listTranscriptEntries({ agentId, sessionId: '', limit: 30 }, signal)
    const entries = transcriptEntries(rawPage, agentId, '').sort(compareGrokEntries)
    if (entries.length === 0) return undefined

    const knownAssistantIds = new Set((priorAssistantEntryIds ?? []).filter(Boolean))
    const matchedById = entries.filter(
      (e) =>
        e.role === 'assistant' &&
        (knownAssistantIds.has(e.entryId) ||
          (e.requestId && (e.requestId === grokMessageId || (priorEchoEntryId && e.requestId === priorEchoEntryId))))
    )
    if (matchedById.length > 0) {
      const text = matchedById.map((e) => e.text.trim()).filter(Boolean).join('\n\n')
      if (text) {
        return { replyText: text, assistantEntryIds: matchedById.map((e) => e.entryId).filter(Boolean) }
      }
    }

    // Fallback: find the user anchor for `grokMessageId` / `priorEchoEntryId` and collect consecutive
    // assistant entries before the next user message.
    const anchorIdx = entries.findIndex(
      (e) =>
        e.role === 'user' &&
        (isGrokSendAnchor(e, grokMessageId) || (priorEchoEntryId ? e.entryId === priorEchoEntryId : false))
    )
    if (anchorIdx < 0) return undefined
    const followingAssistants: typeof entries = []
    for (let i = anchorIdx + 1; i < entries.length; i += 1) {
      const item = entries[i]!
      if (item.role === 'user') break
      if (item.role === 'assistant') followingAssistants.push(item)
    }
    const text = followingAssistants.map((e) => e.text.trim()).filter(Boolean).join('\n\n')
    if (!text) return undefined
    return {
      replyText: text,
      assistantEntryIds: followingAssistants.map((e) => e.entryId).filter(Boolean)
    }
  } catch {
    return undefined
  }
}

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
    let handedOffSettlement = false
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

      // P1-12 / RHEA-940 P1-C & P2-6: Check persistent send ledger BEFORE sending to prevent
      // post-crash or retry double delivery.
      const priorEntry = coordinator.getSendLedgerEntry(grokMessageId)
      let alreadyAcceptedByPlatform = false
      let recoveredEchoEntryId = priorEntry?.echoEntryId

      if (priorEntry) {
        if (priorEntry.state === 'completed') {
          // P1-C: On retry of an already-completed turn, re-read its reply from upstream
          // transcript instead of failing with `MAIN_SESSION_SEND_STATUS_UNKNOWN`.
          const recovered = await recoverCompletedReplyFromTranscript(
            client,
            agentId,
            grokMessageId,
            priorEntry.echoEntryId,
            priorEntry.assistantEntryIds,
            signal
          )
          if (signal.aborted) {
            return { outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' }
          }
          if (recovered) {
            const recoveredAcceptedAtMs = priorEntry.updatedAtMs || now()
            await report({ phase: 'accepted_by_platform', acceptedAtMs: recoveredAcceptedAtMs })
            return {
              outcome: 'completed',
              replyText: recovered.replyText,
              sessionKind: 'main',
              acceptedAtMs: recoveredAcceptedAtMs,
              onDeliverySettled: (hubConfirmed: boolean) => {
                if (hubConfirmed) {
                  coordinator.recordSendLedgerState(
                    {
                      grokMessageId,
                      hubId: lease.targetRoute.hubId,
                      accountId: lease.targetRoute.accountId,
                      routeKey,
                      localAccountId,
                      agentId,
                      state: 'completed',
                      ...(priorEntry.echoEntryId ? { echoEntryId: priorEntry.echoEntryId } : {}),
                      ...(recovered.assistantEntryIds.length > 0
                        ? { assistantEntryIds: recovered.assistantEntryIds }
                        : {})
                    },
                    false
                  )
                }
              }
            }
          }
          return { outcome: 'failed', errorMessage: 'MAIN_SESSION_SEND_STATUS_UNKNOWN' }
        }
        // P2-6: Also check `getSendStatus` when prior state is `'failed'` (upstream had accepted
        // the send before the turn failed) — NEVER blindly resend with the same `grokMessageId`.
        if (
          priorEntry.state === 'sending' ||
          priorEntry.state === 'accepted' ||
          priorEntry.state === 'failed'
        ) {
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
            // If upstream already completed the reply, attempt immediate transcript recovery
            // before opening a watch stream.
            if (statusCheck.completed) {
              const recovered = await recoverCompletedReplyFromTranscript(
                client,
                agentId,
                grokMessageId,
                recoveredEchoEntryId,
                priorEntry.assistantEntryIds,
                signal
              )
              if (recovered) {
                await report({ phase: 'accepted_by_platform', acceptedAtMs })
                return {
                  outcome: 'completed',
                  replyText: recovered.replyText,
                  sessionKind: 'main',
                  acceptedAtMs,
                  onDeliverySettled: (hubConfirmed: boolean) => {
                    if (hubConfirmed) {
                      coordinator.recordSendLedgerState(
                        {
                          grokMessageId,
                          hubId: lease.targetRoute.hubId,
                          accountId: lease.targetRoute.accountId,
                          routeKey,
                          localAccountId,
                          agentId,
                          state: 'completed',
                          ...(recoveredEchoEntryId ? { echoEntryId: recoveredEchoEntryId } : {}),
                          ...(recovered.assistantEntryIds.length > 0
                            ? { assistantEntryIds: recovered.assistantEntryIds }
                            : {})
                        },
                        false
                      )
                    }
                  }
                }
              }
            }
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
            // RHEA-941 P2 #4: If explicit user cancel or revocation occurred mid-flight during
            // `sendUserMessage`, probe `getSendStatus` ONCE to check whether upstream accepted
            // the message. Record `accepted` in ledger if accepted, and interrupt ONLY when
            // confirmed actively running while still holding the turn mutex.
            if (
              isExplicitUserCancelOrRevokeReason(signal.reason) &&
              typeof client.getSendStatus === 'function'
            ) {
              try {
                const statusRaw = await client.getSendStatus(
                  { agentId, sessionId: '', messageId: grokMessageId },
                  AbortSignal.timeout(2_000)
                )
                const statusCheck = inspectGrokSendStatus(statusRaw)
                if (statusCheck.state === 'accepted') {
                  acceptedAtMs = now()
                  if (statusCheck.echoEntryId) {
                    coordinator.bindRelayTurnIdentifiers({
                      localAccountId,
                      agentId,
                      grokMessageId,
                      echoEntryId: statusCheck.echoEntryId
                    })
                  }
                  coordinator.recordSendLedgerState(
                    {
                      grokMessageId,
                      hubId: lease.targetRoute.hubId,
                      accountId: lease.targetRoute.accountId,
                      routeKey,
                      localAccountId,
                      agentId,
                      state: 'accepted',
                      ...(statusCheck.echoEntryId ? { echoEntryId: statusCheck.echoEntryId } : {})
                    },
                    false
                  )
                  coordinator.restoreSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
                  registeredSuppression = false
                  if (
                    statusCheck.running === true &&
                    coordinator.isTurnMutexHeldBy(localAccountId, agentId, lease.leaseId, grokMessageId)
                  ) {
                    try {
                      await client.unary(
                        'InterruptGrokBotAgentRun',
                        { agent_id: agentId, session_id: '', reason: 'user_interrupt' },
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
                if (statusCheck.state === 'refused') {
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
                  return { outcome: 'cancelled', cancellationOutcome: 'queued_cancelled' }
                }
              } catch {
                /* status probe failed; fall through to restore suppression without blind interrupt */
              }
            }
            coordinator.restoreSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
            registeredSuppression = false
            return { outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' }
          }
          if (isGrokAuthFailure(err)) {
            coordinator.clearSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
            registeredSuppression = false
            return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED' }
          }
          // P1-D (`RHEA-940`): Lost response / transport error during `sendUserMessage` (NOT an
          // explicit refusal) MUST query `getSendStatus` first! Resume waiting if accepted, or
          // fail closed with `MAIN_SESSION_SEND_STATUS_UNKNOWN` (NEVER `NODE_EXECUTION_FAILED`).
          try {
            const statusRaw = await client.getSendStatus(
              { agentId, sessionId: '', messageId: grokMessageId },
              signal
            )
            const statusCheck = inspectGrokSendStatus(statusRaw)
            if (statusCheck.state === 'accepted') {
              acceptedAtMs = now()
              const statusEchoId = statusCheck.echoEntryId
              if (statusEchoId) {
                coordinator.bindRelayTurnIdentifiers({
                  localAccountId,
                  agentId,
                  grokMessageId,
                  echoEntryId: statusEchoId
                })
              }
              coordinator.recordSendLedgerState(
                {
                  grokMessageId,
                  hubId: lease.targetRoute.hubId,
                  accountId: lease.targetRoute.accountId,
                  routeKey,
                  localAccountId,
                  agentId,
                  state: 'accepted',
                  ...(statusEchoId ? { echoEntryId: statusEchoId } : {})
                },
                false
              )
              await report({ phase: 'accepted_by_platform', acceptedAtMs })
              alreadyAcceptedByPlatform = true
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
              coordinator.clearSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
              registeredSuppression = false
              return { outcome: 'failed', errorMessage: 'PROVIDER_TURN_FAILED' }
            } else {
              coordinator.restoreSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
              registeredSuppression = false
              return { outcome: 'failed', errorMessage: 'MAIN_SESSION_SEND_STATUS_UNKNOWN' }
            }
          } catch (statusErr) {
            if (signal.aborted) {
              coordinator.restoreSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
              registeredSuppression = false
              return { outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' }
            }
            if (isGrokAuthFailure(statusErr)) {
              coordinator.clearSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
              registeredSuppression = false
              return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED' }
            }
            coordinator.restoreSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
            registeredSuppression = false
            return { outcome: 'failed', errorMessage: 'MAIN_SESSION_SEND_STATUS_UNKNOWN' }
          }
        }
      } else {
        await report({ phase: 'accepted_by_platform', acceptedAtMs })
      }

      let observedActiveRunning = false
      let observedFollowingUserEntry = false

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
            if (info.isFollowingUserTurn) {
              observedFollowingUserEntry = true
              observedActiveRunning = false
              return
            }
            if (info.role === 'assistant') {
              if (info.isStreaming === true) observedActiveRunning = true
              else if (info.isStreaming === false) observedActiveRunning = false
            }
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
            observedActiveRunning = !done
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

        const assistantEntryIds = coordinator.getRelayTurnAssistantEntryIds(
          localAccountId,
          agentId,
          grokMessageId
        )
        const finalEchoId = watched.echoEntryId || recoveredEchoEntryId

        // P1-C (`RHEA-940`): Do NOT clear/mark local watch suppression as delivered until
        // Hub actually confirms `/complete`! `LocalRelayWorker` invokes `onDeliverySettled`
        // in its `finally` block across every outcome (confirmed, revoked, cancelled, secret
        // blocked, or transport failure).
        handedOffSettlement = true
        let settled = false
        return {
          outcome: 'completed',
          replyText,
          sessionKind: 'main',
          acceptedAtMs,
          onDeliverySettled: (hubConfirmed: boolean) => {
            if (settled) return
            settled = true
            if (hubConfirmed) {
              coordinator.recordSendLedgerState(
                {
                  grokMessageId,
                  hubId: lease.targetRoute.hubId,
                  accountId: lease.targetRoute.accountId,
                  routeKey,
                  localAccountId,
                  agentId,
                  state: 'completed',
                  ...(finalEchoId ? { echoEntryId: finalEchoId } : {}),
                  ...(assistantEntryIds.length > 0 ? { assistantEntryIds } : {})
                },
                false
              )
              coordinator.markRelayTurnDelivered(localAccountId, agentId, grokMessageId)
            } else {
              coordinator.restoreSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
            }
          }
        }
      } catch (err) {
        if (signal.aborted) {
          // P1-13: If message was already accepted, restore local display so the reply is never lost on both sides!
          if (acceptedAtMs !== undefined) {
            coordinator.restoreSuppressedRelayTurn(localAccountId, agentId, grokMessageId)
            registeredSuppression = false
          }
          // P1-B (`RHEA-940`), RHEA-941 P2 #3 & Risk ⑥:
          // ONLY trigger upstream `InterruptGrokBotAgentRun` on explicit user cancel or revocation,
          // NEVER on timeout/lease_expired/disconnect/key_removed, AND ONLY when we have POSITIVE
          // confirmation that THIS turn is still running (never blindly interrupt when `getSendStatus`
          // fails, returns `unknown`, returns only `echoEntryId`/`ACCEPTED`, or a subsequent user
          // message already arrived).
          const allowUpstreamInterrupt = isExplicitUserCancelOrRevokeReason(signal.reason)
          if (
            allowUpstreamInterrupt &&
            acceptedAtMs !== undefined &&
            !observedFollowingUserEntry &&
            coordinator.isTurnMutexHeldBy(localAccountId, agentId, lease.leaseId, grokMessageId)
          ) {
            let confirmedStillRunning = false
            let statusExplicitlyEnded = false
            if (typeof client.getSendStatus === 'function') {
              try {
                const statusRaw = await client.getSendStatus(
                  { agentId, sessionId: '', messageId: grokMessageId },
                  AbortSignal.timeout(2_000)
                )
                const statusCheck = inspectGrokSendStatus(statusRaw)
                if (
                  statusCheck.state === 'refused' ||
                  (statusCheck.state === 'accepted' && statusCheck.completed)
                ) {
                  statusExplicitlyEnded = true
                } else if (statusCheck.state === 'accepted' && statusCheck.running === true) {
                  confirmedStillRunning = true
                }
              } catch {
                /* status probe failed: fall back ONLY to locally observed active streaming state */
              }
            }
            if (!statusExplicitlyEnded && (confirmedStillRunning || observedActiveRunning)) {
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
      if (registeredSuppression && !handedOffSettlement) {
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
