/**
 * Single source of truth for extracting the canonical Grok agent ID from a raw
 * `ListGrokBotAgents` / `roster_changed` agent object.
 *
 * Real upstream Grok `ListGrokBotAgents` payloads include `id`, `agentId`, and
 * `legacyAgentId`, where `id !== agentId` (row UUID vs canonical agent ID).
 * Main-process authoritative caches, watch subscriptions, recipe exports,
 * MCP dispatch, and renderer adapters MUST share this exact priority order so
 * key spaces never drift and fail-closed authorization checks stay exact.
 */

export const GROK_AGENT_ID_FIELDS = [
  'agentId',
  'agent_id',
  'legacyAgentId',
  'legacy_agent_id',
  'id'
] as const

/**
 * Extract the canonical Grok agent ID by strict priority:
 * `agentId` -> `agent_id` -> `legacyAgentId` -> `legacy_agent_id` -> `id`.
 *
 * Returns the first non-empty `.trim()` string (blank/whitespace values fall
 * through to lower-priority keys), or `''` when absent or invalid.
 */
export function extractGrokAgentId(raw: unknown): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ''
  const record = raw as Record<string, unknown>
  for (const field of GROK_AGENT_ID_FIELDS) {
    const value = record[field]
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed) return trimmed
    }
  }
  return ''
}

/**
 * Extract canonical Grok agent IDs from an array of raw agent objects,
 * dropping empty entries and deduplicating while preserving order.
 */
export function extractGrokAgentIds(agents: readonly unknown[]): string[] {
  if (!Array.isArray(agents)) return []
  const seen = new Set<string>()
  const ids: string[] = []
  for (const agent of agents) {
    const id = extractGrokAgentId(agent)
    if (!id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}
