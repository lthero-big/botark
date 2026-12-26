import { describe, expect, it } from 'vitest'
import {
  computeTaskFingerprint,
  evaluateDelegationGuard,
  filterVisibleBots,
  redactSecretsInText,
  resolveAuthorizedTarget,
  trimDelegationContext,
  DEFAULT_DELEGATION_BUDGET,
  type IdempotencyRecord
} from './delegationGuard'
import type { BotDirectoryEntry, DelegationRequest, DelegationResponse } from './types'

const NOW = 1_760_000_000_000

function makeDirectory(): BotDirectoryEntry[] {
  return [
    {
      botId: 'bot_dot_main',
      displayName: 'Dot',
      platformId: 'dot',
      accountId: 'acc_dot_personal',
      accountLabel: 'lthero@personal',
      model: 'dot-v1',
      onlineStatus: 'online',
      capabilities: ['analysis', 'reasoning', 'mcp_native'],
      groups: ['boardroom'],
      enabled: true,
      acceptsDelegation: true,
      sessionMode: 'stateful',
      visibilityPolicy: {
        allowedCallerBotIds: ['bot_grok_work'],
        allowHumanDirect: true,
        requireApprovalForNewCallers: false
      }
    },
    {
      botId: 'bot_grok_work',
      displayName: 'Grok',
      platformId: 'grok',
      accountId: 'acc_grok_work',
      accountLabel: 'work-team@x.ai',
      model: 'grok-4',
      onlineStatus: 'online',
      capabilities: ['search', 'analysis', 'coding'],
      groups: ['boardroom'],
      enabled: true,
      acceptsDelegation: true,
      sessionMode: 'stateful',
      visibilityPolicy: {
        allowedCallerBotIds: ['bot_dot_main'],
        allowHumanDirect: true,
        requireApprovalForNewCallers: true
      }
    },
    {
      // Same displayName "Grok", distinct account & NOT authorized for bot_dot_main!
      botId: 'bot_grok_private',
      displayName: 'Grok',
      platformId: 'grok',
      accountId: 'acc_grok_private',
      accountLabel: 'private-vault@x.ai',
      model: 'grok-4',
      onlineStatus: 'online',
      capabilities: ['analysis'],
      groups: ['private'],
      enabled: true,
      acceptsDelegation: true,
      sessionMode: 'stateful',
      visibilityPolicy: {
        allowedCallerBotIds: [],
        allowHumanDirect: true,
        requireApprovalForNewCallers: true
      }
    },
    {
      botId: 'bot_muse_design',
      displayName: 'Muse',
      platformId: 'meta-muse',
      accountId: 'acc_muse_1',
      accountLabel: 'muse@studio',
      model: 'muse-pro',
      onlineStatus: 'online',
      capabilities: ['design', 'multimodal'],
      groups: ['boardroom'],
      enabled: true,
      acceptsDelegation: true,
      sessionMode: 'stateful',
      visibilityPolicy: {
        allowedCallerBotIds: ['bot_dot_main', 'bot_grok_work'],
        allowHumanDirect: true,
        requireApprovalForNewCallers: false
      }
    },
    {
      botId: 'bot_gemini_api',
      displayName: 'Gemini',
      platformId: 'gemini',
      accountId: 'acc_gemini_1',
      accountLabel: 'gemini-api-prod',
      model: 'gemini-2.5-pro',
      onlineStatus: 'online',
      capabilities: ['coding', 'reasoning'],
      groups: ['boardroom'],
      enabled: true,
      acceptsDelegation: true,
      sessionMode: 'stateless',
      visibilityPolicy: {
        allowedCallerBotIds: ['bot_dot_main'],
        allowHumanDirect: true,
        requireApprovalForNewCallers: false
      }
    },
    {
      botId: 'bot_disabled',
      displayName: 'Archived Bot',
      platformId: 'qwen',
      accountId: 'acc_qwen_1',
      accountLabel: 'qwen-old',
      onlineStatus: 'offline',
      capabilities: ['analysis'],
      groups: [],
      enabled: false,
      acceptsDelegation: false,
      sessionMode: 'stateless',
      visibilityPolicy: {
        allowedCallerBotIds: ['bot_dot_main'],
        allowHumanDirect: true,
        requireApprovalForNewCallers: false
      }
    }
  ]
}

function makeRequest(overrides: Partial<DelegationRequest> = {}): DelegationRequest {
  return {
    requestId: 'req_001',
    correlationId: 'corr_001',
    sourceConversationId: 'conv_dm_dot',
    sourceThreadId: 'thr_1',
    sourceMessageId: 'msg_10',
    callerKind: 'bot',
    callerBotId: 'bot_dot_main',
    targetBotId: 'bot_muse_design',
    mode: 'sync',
    context: {
      explicitInstruction: 'Review our mobile unified conversation layout and suggest 3 improvements.',
      authorizedExcerptIds: ['msg_10'],
      excerpts: [
        { messageId: 'msg_10', author: 'Lthero', text: 'Need Telegram-grade mobile UX for DM and Group.' },
        { messageId: 'msg_private_99', author: 'Lthero', text: 'UNRELATED PRIVATE DM HISTORY MUST NEVER LEAK' }
      ],
      authorizedArtifactIds: ['art_wireframe_1'],
      sensitivityLevel: 'normal',
      userExplicitlyRequested: true
    },
    trace: [],
    roundNumber: 1,
    createdAtMs: NOW,
    ...overrides
  }
}

describe('delegationGuard — directory visibility & anti-enumeration', () => {
  it('distinguishes same-name bots by stable botId and accountLabel for humans, and hides unauthorized bots from bot callers', () => {
    const dir = makeDirectory()

    const humanVisible = filterVisibleBots(dir, { kind: 'human' })
    const groks = humanVisible.filter((b) => b.displayName === 'Grok')
    expect(groks).toHaveLength(2)
    expect(groks.map((b) => [b.botId, b.accountLabel])).toEqual([
      ['bot_grok_work', 'work-team@x.ai'],
      ['bot_grok_private', 'private-vault@x.ai']
    ])

    const dotVisible = filterVisibleBots(dir, { kind: 'bot', botId: 'bot_dot_main' })
    expect(dotVisible.map((b) => b.botId)).toEqual(['bot_grok_work', 'bot_muse_design', 'bot_gemini_api'])
    // Must never see self, unauthorized same-name Grok account, or disabled bot
    expect(dotVisible.some((b) => b.botId === 'bot_dot_main')).toBe(false)
    expect(dotVisible.some((b) => b.botId === 'bot_grok_private')).toBe(false)
    expect(dotVisible.some((b) => b.botId === 'bot_disabled')).toBe(false)
  })

  it('returns identical opaque denial for unauthorized existing bot vs nonexistent bot (anti-enumeration)', () => {
    const dir = makeDirectory()
    expect(resolveAuthorizedTarget(dir, { kind: 'bot', botId: 'bot_dot_main' }, 'bot_grok_private')).toBeUndefined()

    const unauthorized = evaluateDelegationGuard(
      makeRequest({ requestId: 'req_unauth', targetBotId: 'bot_grok_private' }),
      { directory: dir }
    )
    const nonexistent = evaluateDelegationGuard(
      makeRequest({ requestId: 'req_missing', targetBotId: 'bot_does_not_exist' }),
      { directory: dir }
    )

    expect(unauthorized.decision).toBe('deny')
    expect(nonexistent.decision).toBe('deny')
    if (unauthorized.decision === 'deny' && nonexistent.decision === 'deny') {
      expect(unauthorized.denyCode).toBe('target_not_found_or_unauthorized')
      expect(nonexistent.denyCode).toBe('target_not_found_or_unauthorized')
    }
  })
})

describe('delegationGuard — cycle detection, depth/hop/round/token breakers & idempotency', () => {
  it('forbids self-delegation and detects direct and indirect bot cycles', () => {
    const dir = makeDirectory()

    const selfCall = evaluateDelegationGuard(
      makeRequest({ targetBotId: 'bot_dot_main', callerBotId: 'bot_dot_main' }),
      { directory: dir }
    )
    expect(selfCall.decision).toBe('deny')
    if (selfCall.decision === 'deny') expect(selfCall.denyCode).toBe('self_delegation_forbidden')

    // Dot -> Grok -> Dot direct cycle
    const directCycle = evaluateDelegationGuard(
      makeRequest({
        requestId: 'req_cyc_2',
        callerBotId: 'bot_grok_work',
        targetBotId: 'bot_dot_main',
        trace: [
          {
            requestId: 'req_hop_1',
            callerBotId: 'bot_dot_main',
            targetBotId: 'bot_grok_work',
            taskFingerprint: 'fp_1',
            depth: 1,
            startedAtMs: NOW - 1_000
          }
        ]
      }),
      { directory: dir }
    )
    expect(directCycle.decision).toBe('deny')
    if (directCycle.decision === 'deny') expect(directCycle.denyCode).toBe('cycle_detected')

    // Dot -> Grok -> Muse -> Grok indirect cycle
    const indirectCycle = evaluateDelegationGuard(
      makeRequest({
        requestId: 'req_cyc_3',
        callerBotId: 'bot_dot_main',
        targetBotId: 'bot_muse_design',
        trace: [
          {
            requestId: 'req_h1',
            callerBotId: 'bot_dot_main',
            targetBotId: 'bot_grok_work',
            taskFingerprint: 'fp_1',
            depth: 1,
            startedAtMs: NOW - 2_000
          },
          {
            requestId: 'req_h2',
            callerBotId: 'bot_grok_work',
            targetBotId: 'bot_muse_design',
            taskFingerprint: 'fp_2',
            depth: 2,
            startedAtMs: NOW - 1_000
          }
        ]
      }),
      { directory: dir }
    )
    expect(indirectCycle.decision).toBe('deny')
    if (indirectCycle.decision === 'deny') expect(indirectCycle.denyCode).toBe('cycle_detected')
  })

  it('detects duplicate semantic hop in the same correlation chain', () => {
    const dir = makeDirectory()
    const req = makeRequest({ requestId: 'req_dup_hop' })
    const fp = computeTaskFingerprint(req)

    const verdict = evaluateDelegationGuard(
      {
        ...req,
        trace: [
          {
            requestId: 'req_earlier',
            callerBotId: 'bot_dot_main',
            targetBotId: 'bot_muse_design',
            taskFingerprint: fp,
            depth: 1,
            startedAtMs: NOW - 500
          }
        ]
      },
      { directory: dir }
    )
    expect(verdict.decision).toBe('deny')
    if (verdict.decision === 'deny') expect(verdict.denyCode).toBe('duplicate_hop_in_chain')
  })

  it('enforces maxDepth, maxTotalHops, maxRoundsPerChain, and maxTokensPerRequest circuit breakers', () => {
    const dir = makeDirectory()

    const overDepth = evaluateDelegationGuard(
      makeRequest({
        budget: { maxDepth: 2 },
        trace: [
          { requestId: 'h1', callerBotId: 'bot_a', targetBotId: 'bot_b', taskFingerprint: 'a', depth: 1, startedAtMs: NOW },
          { requestId: 'h2', callerBotId: 'bot_b', targetBotId: 'bot_c', taskFingerprint: 'b', depth: 2, startedAtMs: NOW }
        ]
      }),
      { directory: dir }
    )
    expect(overDepth.decision).toBe('deny')
    if (overDepth.decision === 'deny') expect(overDepth.denyCode).toBe('max_depth_exceeded')

    const overHops = evaluateDelegationGuard(
      makeRequest({
        budget: { maxDepth: 5, maxTotalHops: 2 },
        trace: [
          { requestId: 'h1', callerBotId: 'bot_a', targetBotId: 'bot_b', taskFingerprint: 'a', depth: 1, startedAtMs: NOW },
          { requestId: 'h2', callerBotId: 'bot_b', targetBotId: 'bot_c', taskFingerprint: 'b', depth: 2, startedAtMs: NOW }
        ]
      }),
      { directory: dir }
    )
    expect(overHops.decision).toBe('deny')
    if (overHops.decision === 'deny') expect(overHops.denyCode).toBe('max_hops_exceeded')

    const overRounds = evaluateDelegationGuard(
      makeRequest({ roundNumber: 7, budget: { maxRoundsPerChain: 6 } }),
      { directory: dir }
    )
    expect(overRounds.decision).toBe('deny')
    if (overRounds.decision === 'deny') expect(overRounds.denyCode).toBe('max_rounds_exceeded')

    const overTokens = evaluateDelegationGuard(
      makeRequest({
        budget: { maxTokensPerRequest: 64 },
        context: {
          explicitInstruction: 'Analyze this huge payload '.repeat(50),
          sensitivityLevel: 'normal',
          userExplicitlyRequested: true
        }
      }),
      { directory: dir }
    )
    expect(overTokens.decision).toBe('deny')
    if (overTokens.decision === 'deny') expect(overTokens.denyCode).toBe('token_budget_exceeded')
  })

  it('deduplicates identical request_id replays and rejects payload conflicts', () => {
    const dir = makeDirectory()
    const req = makeRequest({ requestId: 'req_idem_42' })
    const fp = computeTaskFingerprint(req)

    const existingResponse: DelegationResponse = {
      requestId: 'req_idem_42',
      correlationId: req.correlationId,
      delegationConversationId: 'conv_del_42',
      targetBotId: 'bot_muse_design',
      status: 'completed',
      summary: 'Muse suggested 3 layout refinements.',
      rawReply: '1. Unified thread drawer...',
      provenance: {
        attributedToBotId: 'bot_muse_design',
        attributedDisplayName: 'Muse',
        attributedPlatformId: 'meta-muse',
        attributedAccountLabel: 'muse@studio',
        impersonationForbidden: true,
        verifiedAtMs: NOW - 100
      }
    }

    const store = new Map<string, IdempotencyRecord>([
      ['req_idem_42', { requestId: 'req_idem_42', payloadFingerprint: fp, response: existingResponse }]
    ])

    // Exact replay -> deduplicated (sent only once!)
    const replay = evaluateDelegationGuard(req, { directory: dir, idempotencyRecords: store })
    expect(replay.decision).toBe('deduplicated')
    if (replay.decision === 'deduplicated') {
      expect(replay.existingResponse.deduplicated).toBe(true)
      expect(replay.existingResponse.delegationConversationId).toBe('conv_del_42')
    }

    // Same requestId with mutated instruction -> hard conflict error
    const conflict = evaluateDelegationGuard(
      makeRequest({
        requestId: 'req_idem_42',
        context: { ...req.context, explicitInstruction: 'Different tampered instruction!' }
      }),
      { directory: dir, idempotencyRecords: store }
    )
    expect(conflict.decision).toBe('deny')
    if (conflict.decision === 'deny') expect(conflict.denyCode).toBe('idempotency_conflict')
  })
})

describe('delegationGuard — minimal context trimming, secret redaction & approval policies', () => {
  it('strips unauthorized excerpts and redacts secrets before forwarding', () => {
    const redaction = redactSecretsInText(
      'Use key sk-live1234567890abcdef and Bearer secretToken999 with cookie=session_abc123'
    )
    expect(redaction.redactedCount).toBe(3)
    expect(redaction.text).not.toContain('sk-live1234567890abcdef')
    expect(redaction.text).not.toContain('secretToken999')
    expect(redaction.text).not.toContain('session_abc123')

    const trimmed = trimDelegationContext(
      {
        explicitInstruction: 'Compare latency with api_key=ghp_1234567890abcdef',
        authorizedExcerptIds: ['msg_10'],
        excerpts: [
          { messageId: 'msg_10', author: 'Lthero', text: 'Allowed excerpt with token eyJhbGciOiJIUzI1NiJ9.payload.sig' },
          { messageId: 'msg_secret', author: 'Lthero', text: 'Private history not in allowlist' }
        ],
        authorizedArtifactIds: ['a1', 'a2', 'a3', 'a4', 'a5'],
        sensitivityLevel: 'normal',
        userExplicitlyRequested: true
      },
      { ...DEFAULT_DELEGATION_BUDGET, maxAttachments: 2 }
    )

    expect(trimmed.excerpts).toHaveLength(1)
    expect(trimmed.excerpts[0]!.messageId).toBe('msg_10')
    expect(trimmed.excerpts[0]!.text).toContain('[REDACTED]')
    expect(trimmed.excerpts[0]!.text).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(trimmed.droppedExcerptCount).toBe(1)
    expect(trimmed.authorizedArtifactIds).toEqual(['a1', 'a2'])
    expect(trimmed.droppedArtifactCount).toBe(3)
    expect(trimmed.redactedSecretCount).toBeGreaterThanOrEqual(2)
  })

  it('validates end-to-end Dot -> Grok / Muse / Gemini consultation & approval gates', () => {
    const dir = makeDirectory()

    // 1. Dot -> Grok (first time, requireApprovalForNewCallers: true) => require_approval
    const toGrokFirst = evaluateDelegationGuard(
      makeRequest({ requestId: 'req_p_grok', targetBotId: 'bot_grok_work', mode: 'parallel_compare' }),
      { directory: dir }
    )
    expect(toGrokFirst.decision).toBe('require_approval')
    if (toGrokFirst.decision === 'require_approval') {
      expect(toGrokFirst.trimmedContext.droppedExcerptCount).toBe(1)
      expect(toGrokFirst.audit.droppedExcerptCount).toBe(1)
    }

    // 2. Once approved pair is recorded, Dot -> Grok is allowed
    const toGrokApproved = evaluateDelegationGuard(
      makeRequest({ requestId: 'req_p_grok_2', targetBotId: 'bot_grok_work', mode: 'parallel_compare' }),
      { directory: dir, approvedCallerPairs: new Set(['bot_dot_main->bot_grok_work']) }
    )
    expect(toGrokApproved.decision).toBe('allow')

    // 3. Dot -> Muse and Dot -> Gemini in parallel => allowed with private excerpt dropped
    const toMuse = evaluateDelegationGuard(
      makeRequest({ requestId: 'req_p_muse', targetBotId: 'bot_muse_design', mode: 'parallel_compare' }),
      { directory: dir }
    )
    const toGemini = evaluateDelegationGuard(
      makeRequest({ requestId: 'req_p_gemini', targetBotId: 'bot_gemini_api', mode: 'parallel_compare' }),
      { directory: dir }
    )
    expect(toMuse.decision).toBe('allow')
    expect(toGemini.decision).toBe('allow')

    // 4. Autonomous forwarding without explicit user request => require_approval
    const autonomous = evaluateDelegationGuard(
      makeRequest({
        requestId: 'req_auto',
        targetBotId: 'bot_muse_design',
        context: {
          explicitInstruction: 'Auto-forwarding without asking user',
          sensitivityLevel: 'normal',
          userExplicitlyRequested: false
        }
      }),
      { directory: dir }
    )
    expect(autonomous.decision).toBe('require_approval')
    if (autonomous.decision === 'require_approval') {
      expect(autonomous.approvalReasons.some((r) => r.includes('Autonomous'))).toBe(true)
    }
  })
})
