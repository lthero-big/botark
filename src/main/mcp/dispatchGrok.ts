import type { DispatchAgentTarget, DispatchGrokAgentOption } from '@shared/dispatchMcp'
import { extractGrokAgentId } from '@shared/grokAgentId'
import { runGrokRpc } from '../grok/grokRpc'
import { extractAccountHandleFromJwt, listGrokAccountIds, loadGrokCredential } from '../grok/grokSandAuth'
import { canonicalDispatchAgentId } from './dispatchServer'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function firstString(rec: Record<string, unknown> | undefined, keys: string[]): string {
  if (!rec) return ''
  for (const key of keys) {
    const value = rec[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

export async function listGrokAgentsForAccounts(accountIds: string[] = listGrokAccountIds()): Promise<DispatchGrokAgentOption[]> {
  const options: DispatchGrokAgentOption[] = []
  for (const accountId of accountIds) {
    let accountLabel = accountId
    try {
      const credential = await loadGrokCredential(accountId)
      accountLabel =
        (credential?.tokens.accessToken ? extractAccountHandleFromJwt(credential.tokens.accessToken) : undefined) ||
        credential?.tokens.selectedTeamId ||
        accountId
    } catch {
      /* fall back to accountId label */
    }
    const res = await runGrokRpc({ accountId, op: 'listAgents', includeTeamAgents: true }).catch(() => undefined)
    if (!res?.ok) continue
    const root = asRecord(res.data)
    const rows =
      (Array.isArray(root?.['agents']) && root['agents']) ||
      (Array.isArray(root?.['rows']) && root['rows']) ||
      (Array.isArray(res.data) && res.data) ||
      []
    for (const row of rows as unknown[]) {
      const rec = asRecord(row)
      if (!rec) continue
      const agentId = extractGrokAgentId(rec)
      if (!agentId) continue
      options.push({
        accountId,
        agentId,
        id: canonicalDispatchAgentId(accountId, agentId),
        name: firstString(rec, ['name', 'title']) || 'Grok Bot',
        description: typeof rec['description'] === 'string' ? rec['description'].slice(0, 500) : '',
        accountLabel
      })
    }
  }
  return options
}

export async function runDelegatedGrokTask(
  _target: DispatchAgentTarget,
  _task: string,
  signal: AbortSignal
): Promise<string> {
  signal.throwIfAborted()
  // RHEA-919 P1-9 / Gap 1: Upstream Grok `StartFreshGrokBotConversation` returns
  // `400 failed_precondition` ("Reset is not available for this conversation.") and
  // does not support isolated fresh sessions. Sending with an empty sessionId would
  // silently write automated/MCP tasks into the user's official main conversation.
  // Fail closed BEFORE any upstream RPC (zero `StartFresh`, zero `sendUserMessage`).
  throw new Error(
    'Grok Bot does not support isolated fresh sessions (StartFreshGrokBotConversation is unavailable on upstream Grok); automated/MCP delegation to Grok is disabled to protect the official main conversation.'
  )
}
