import { randomUUID } from 'node:crypto'
import { formatBotRouteKey } from '@shared/hub/types'
import type { LocalNodeCollabJobLease } from '@shared/hub/botAvailability'
import { lastCharacters } from './previewText'
import type { IsolatedExecutor } from './localExecutionNode'
import type { RelaySessionStore } from './relaySessionStore'

type AccountBindingLookup =
  | ReadonlyMap<string, string>
  | { getBinding(routeKey: string): { readonly localAccountId: string } | undefined }

function resolveLocalAccountId(lookup: AccountBindingLookup, routeKey: string): string | undefined {
  if ('getBinding' in lookup) return lookup.getBinding(routeKey)?.localAccountId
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

// The Hub cannot choose an Electron partition. Only a local IPC grant can bind one.
export function geminiRelay(
  accounts: AccountBindingLookup,
  sessionStore?: RelaySessionStore
): IsolatedExecutor {
  return async (lease, signal, report) => {
    const routeKey = formatBotRouteKey(lease.targetRoute)
    const accountId = resolveLocalAccountId(accounts, routeKey)
    const text = leasePromptText(lease)
    if (!accountId) {
      return { outcome: 'failed', errorMessage: 'LOCAL_BINDING_MISSING' }
    }
    if (!text.trim() || lease.includesFullHistory !== false ||
        lease.isolatedSessionMode !== 'fresh_session') {
      return { outcome: 'failed', errorMessage: 'NODE_EXECUTION_FAILED' }
    }

    const requestedSessionId = (lease.providerSessionId ?? lease.collabProviderSessionId ?? '')?.trim() || ''
    const conversationId = leaseConversationKey(lease)
    if (requestedSessionId) {
      const owned = sessionStore?.hasOwnedSession({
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

    const { sendAndStreamGeminiWebMessage, probeGeminiWebSession } = await import('../gemini-web/geminiWebClient')
    signal.throwIfAborted()
    if (!(await probeGeminiWebSession(accountId)).signedIn) {
      return { outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED' }
    }
    signal.throwIfAborted()

    return new Promise((resolve) => {
      const isolated = new AbortController()
      let settled = false
      let acceptedAtMs: number | undefined

      const latchAccepted = () => {
        if (acceptedAtMs !== undefined) return
        acceptedAtMs = Date.now()
        void report({ phase: 'accepted_by_platform', acceptedAtMs }).catch(() => undefined)
      }

      const finish = (res: Awaited<ReturnType<IsolatedExecutor>>) => {
        if (settled) return
        settled = true
        resolve(res)
      }

      signal.addEventListener('abort', () => {
        isolated.abort()
        finish({ outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' })
      }, { once: true })

      void sendAndStreamGeminiWebMessage({
        accountId,
        conversationId: randomUUID(),
        isolated,
        ...(requestedSessionId ? { sessionId: requestedSessionId, relayOwnedSessionVerified: true } : {}),
        text,
        onEvent(event) {
          if (settled) return
          if (event.type === 'accepted') {
            latchAccepted()
            if (event.sessionId) {
              sessionStore?.recordOwnedSession({
                hubId: lease.targetRoute.hubId,
                accountId: lease.targetRoute.accountId,
                conversationId,
                routeKey,
                providerSessionId: event.sessionId
              })
            }
            return
          }
          if (event.type !== 'stream') return
          if (!event.done) {
            if (event.text?.trim()) {
              latchAccepted()
              void report({
                phase: 'streaming',
                acceptedAtMs,
                progressPreview: lastCharacters(event.text, 200),
                progressPhase: 'streaming'
              }).catch(() => undefined)
            }
            return
          }
          if (event.error) {
            if (event.error.status === 401 || event.error.status === 403) {
              finish({ outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED', acceptedAtMs })
            } else {
              finish({ outcome: 'failed', errorMessage: 'PROVIDER_TURN_FAILED', acceptedAtMs })
            }
            return
          }
          const finalSessionId = event.sessionId?.trim() || requestedSessionId
          if (!event.text?.trim() || !finalSessionId) {
            finish({ outcome: 'failed', errorMessage: 'PROVIDER_EMPTY_REPLY', acceptedAtMs })
            return
          }
          latchAccepted()
          sessionStore?.recordOwnedSession({
            hubId: lease.targetRoute.hubId,
            accountId: lease.targetRoute.accountId,
            conversationId,
            routeKey,
            providerSessionId: finalSessionId
          })
          finish({
            outcome: 'completed',
            replyText: event.text,
            providerSessionId: finalSessionId,
            acceptedAtMs
          })
        }
      })
        .then(() => {
          latchAccepted()
        })
        .catch((err: unknown) => {
          const status = err && typeof err === 'object' && 'status' in err ? Number((err as { status?: unknown }).status) : 0
          if (status === 401 || status === 403) {
            finish({ outcome: 'auth_expired', errorMessage: 'PROVIDER_AUTH_EXPIRED', acceptedAtMs })
          } else {
            finish({ outcome: 'failed', errorMessage: 'NODE_EXECUTION_FAILED', acceptedAtMs })
          }
        })
    })
  }
}
