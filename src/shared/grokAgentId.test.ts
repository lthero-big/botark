import { describe, expect, it } from 'vitest'
import { extractGrokAgentId, extractGrokAgentIds } from './grokAgentId'

describe('extractGrokAgentId & extractGrokAgentIds (RHEA-963)', () => {
  it('prefers agentId over row uuid id on real dual-field Grok payloads', () => {
    expect(
      extractGrokAgentId({
        id: 'row-uuid-1111',
        agentId: 'canon-agent-1',
        legacyAgentId: 'canon-agent-1'
      })
    ).toBe('canon-agent-1')
  })

  it('supports snake_case agent_id and preserves strict priority agentId > agent_id > legacyAgentId > legacy_agent_id > id', () => {
    expect(
      extractGrokAgentId({
        id: 'row-uuid',
        agentId: 'camel-agent',
        agent_id: 'snake-agent',
        legacyAgentId: 'legacy-camel',
        legacy_agent_id: 'legacy-snake'
      })
    ).toBe('camel-agent')

    expect(
      extractGrokAgentId({
        id: 'row-uuid',
        agent_id: 'snake-agent',
        legacyAgentId: 'legacy-camel',
        legacy_agent_id: 'legacy-snake'
      })
    ).toBe('snake-agent')
  })

  it('falls through blank or whitespace-only high-priority fields instead of short-circuiting with ??', () => {
    expect(
      extractGrokAgentId({
        agentId: '   ',
        agent_id: '',
        legacyAgentId: '  legacy-canon  ',
        legacy_agent_id: 'legacy-snake',
        id: 'row-uuid'
      })
    ).toBe('legacy-canon')

    expect(
      extractGrokAgentId({
        agentId: '',
        agent_id: '\t\n ',
        legacyAgentId: '   ',
        legacy_agent_id: ' legacy-snake ',
        id: 'row-uuid'
      })
    ).toBe('legacy-snake')

    expect(
      extractGrokAgentId({
        agentId: '  ',
        agent_id: '',
        legacyAgentId: '',
        legacy_agent_id: '   ',
        id: '  fallback-id  '
      })
    ).toBe('fallback-id')
  })

  it('supports legacy single-field { id } payloads', () => {
    expect(extractGrokAgentId({ id: 'agent-1' })).toBe('agent-1')
  })

  it('returns empty string for missing, blank, null, or non-object inputs', () => {
    expect(extractGrokAgentId(null)).toBe('')
    expect(extractGrokAgentId(undefined)).toBe('')
    expect(extractGrokAgentId('')).toBe('')
    expect(extractGrokAgentId('canon-agent-1')).toBe('')
    expect(extractGrokAgentId(42)).toBe('')
    expect(extractGrokAgentId(['canon-agent-1'])).toBe('')
    expect(extractGrokAgentId({})).toBe('')
    expect(extractGrokAgentId({ agentId: '   ', id: '' })).toBe('')
    expect(extractGrokAgentId({ agentId: 123, id: 'valid-fallback' })).toBe('valid-fallback')
  })

  it('extractGrokAgentIds extracts canonical IDs, filters empties, and deduplicates while preserving order', () => {
    const ids = extractGrokAgentIds([
      { id: 'row-uuid-1', agentId: 'canon-1', legacyAgentId: 'canon-1' },
      { id: 'row-uuid-dup', agentId: '  canon-1  ' },
      { id: 'row-uuid-2', agent_id: 'canon-2' },
      { agentId: '   ', id: '' },
      null,
      undefined,
      { id: 'single-field-3' },
      { id: 'row-uuid-4', agentId: '', legacy_agent_id: 'canon-2' },
      { id: 'row-uuid-5', agentId: '', legacyAgentId: 'canon-4' }
    ])

    expect(ids).toEqual(['canon-1', 'canon-2', 'single-field-3', 'canon-4'])
  })
})
