import { randomUUID } from 'node:crypto'
import { formatBotRouteKey } from '@shared/hub/types'
import type { IsolatedExecutor } from './localExecutionNode'

// The Hub cannot choose an Electron partition. Only a local IPC grant can bind one.
export function geminiRelay(accounts: ReadonlyMap<string, string>): IsolatedExecutor {
  return async (lease, signal, report) => {
    const accountId = accounts.get(formatBotRouteKey(lease.targetRoute))
    const text = lease.jobKind === 'group_chat_relay' ? lease.prompt : lease.coreQuestion
    if (!accountId || !text?.trim() || lease.includesFullHistory !== false ||
        lease.isolatedSessionMode !== 'fresh_session') return { outcome: 'failed' }
    const { sendAndStreamGeminiWebMessage, probeGeminiWebSession } = await import('../gemini-web/geminiWebClient')
    signal.throwIfAborted()
    if (!(await probeGeminiWebSession(accountId)).signedIn) return { outcome: 'auth_expired' }
    signal.throwIfAborted()
    return new Promise((resolve) => {
      const isolated = new AbortController()
      signal.addEventListener('abort', () => {
        isolated.abort()
        resolve({ outcome: 'cancelled', cancellationOutcome: 'local_wait_aborted' })
      }, { once: true })
      void sendAndStreamGeminiWebMessage({
        accountId, conversationId: randomUUID(), isolated, text,
        onEvent(event) {
          if (event.type !== 'stream' || !event.done) return
          if (event.error || !event.text?.trim() || !event.sessionId) resolve({ outcome: 'failed' })
          else resolve({ outcome: 'completed', replyText: event.text, providerSessionId: event.sessionId })
        }
      }).then(() => report({ phase: 'accepted_by_platform', acceptedAtMs: Date.now() }))
        .catch(() => resolve({ outcome: 'failed' }))
    })
  }
}
