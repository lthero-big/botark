import { describe, expect, it } from 'vitest'
import { sha256Hex } from './crypto'
import {
  computeTaskFingerprint,
  DEFAULT_DELEGATION_BUDGET,
  evaluateDelegationGuard,
  filterVisibleBots,
  MAX_SCOPED_LEASE_TTL_MS,
  redactSecretsInText,
  resolveAuthorizedTarget,
  resolveDelegationBudget,
  scopedIdempotencyKey,
  trimDelegationContext,
  type IdempotencyRecord
} from './delegationGuard'
import {
  getDefaultPlatformCapabilities,
  type Artifact,
  type BotDirectoryEntry,
  type DelegationRequest,
  type DelegationResponse,
  type DelegationScopedLease
} from './types'

const NOW = 1_760_000_000_000
const TENANT = 'tenant_lthero'
const ACCOUNT = 'acct_personal'

function makeDirectory(): BotDirectoryEntry[] {
  return [
    {
      botId: 'bot_dot_main',
      tenantId: TENANT,
      displayName: 'Dot',
      platformId: 'dot',
      accountId: 'acc_dot_personal',
      accountLabel: 'lthero@personal',
      model: 'dot-v1',
      onlineStatus: 'online',
      capabilities: ['analysis', 'reasoning'],
      // Aligned with PR #2: Dot lacks isolated delegation (`isolatedDelegation: 'none'`)!
      adapterCapabilities: getDefaultPlatformCapabilities('dot'),
      isReadOnly: false,
      groups: ['boardroom'],
      enabled: true,
      acceptsDelegation: true,
      sessionMode: 'stateful',
      visibilityPolicy: {
        allowedCallerBotIds: ['bot_grok_work'],
        allowHumanDirect: true,
        requireApprovalForNewCallers: true
      }
    },
    {
      botId: 'bot_grok_work',
      tenantId: TENANT,
      displayName: 'Grok',
      platformId: 'grok',
      accountId: 'acc_grok_work',
      accountLabel: 'work-team@x.ai',
      model: 'grok-4',
      onlineStatus: 'online',
      capabilities: ['search', 'analysis', 'coding'],
      adapterCapabilities: getDefaultPlatformCapabilities('grok'),
      isReadOnly: false,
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
      botId: 'bot_grok_private',
      tenantId: TENANT,
      displayName: 'Grok',
      platformId: 'grok',
      accountId: 'acc_grok_private',
      accountLabel: 'private-vault@x.ai',
      model: 'grok-4',
      onlineStatus: 'online',
      capabilities: ['analysis'],
      adapterCapabilities: getDefaultPlatformCapabilities('grok'),
      isReadOnly: true,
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
      tenantId: TENANT,
      displayName: 'Muse',
      platformId: 'meta-muse',
      accountId: 'acc_muse_1',
      accountLabel: 'muse@studio',
      model: 'muse-pro',
      onlineStatus: 'online',
      capabilities: ['design', 'multimodal'],
      adapterCapabilities: getDefaultPlatformCapabilities('meta-muse'),
      isReadOnly: true,
      groups: ['boardroom'],
      enabled: true,
      acceptsDelegation: true,
      sessionMode: 'stateful',
      visibilityPolicy: {
        allowedCallerBotIds: ['bot_dot_main', 'bot_grok_work'],
        allowHumanDirect: true,
        requireApprovalForNewCallers: true
      }
    },
    {
      botId: 'bot_gemini_api',
      tenantId: TENANT,
      displayName: 'Gemini',
      platformId: 'gemini',
      accountId: 'acc_gemini_1',
      accountLabel: 'gemini-api-prod',
      model: 'gemini-2.5-pro',
      onlineStatus: 'online',
      capabilities: ['coding', 'reasoning'],
      adapterCapabilities: getDefaultPlatformCapabilities('gemini'),
      isReadOnly: true,
      groups: ['boardroom'],
      enabled: true,
      acceptsDelegation: true,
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
    tenantId: TENANT,
    accountId: ACCOUNT,
    sourceConversationId: 'conv_dm_dot',
    sourceThreadId: 'thr_1',
    sourceMessageId: 'msg_10',
    callerKind: 'bot',
    callerBotId: 'bot_dot_main',
    targetBotId: 'bot_gemini_api',
    mode: 'sync',
    context: {
      explicitInstruction: 'Compare our incremental cursor trade-offs in 3 bullets.',
      sensitivityLevel: 'normal',
      userExplicitlyRequested: true
    },
    trace: [],
    roundNumber: 1,
    createdAtMs: NOW,
    ...overrides
  }
}

describe('delegationGuard — cryptographic SHA-256, anti-enumeration & PR #2 isolation guard', () => {
  it('uses FIPS 180-4 SHA-256 (64-char hex) for taskFingerprint instead of 32-bit FNV', () => {
    // NIST SHA-256 test vector
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    const fp = computeTaskFingerprint(makeRequest())
    expect(fp).toMatch(/^[0-9a-f]{64}$/)
  })

  it('hides unauthorized same-name bots & cross-tenant bots with opaque denial (anti-enumeration)', () => {
    const dir = makeDirectory()
    const humanVisible = filterVisibleBots(dir, { kind: 'human', tenantId: TENANT })
    expect(humanVisible.filter((b) => b.displayName === 'Grok')).toHaveLength(2)

    const crossTenant = filterVisibleBots(dir, { kind: 'human', tenantId: 'tenant_other' })
    expect(crossTenant).toHaveLength(0)

    const dotVisible = filterVisibleBots(dir, { kind: 'bot', tenantId: TENANT, botId: 'bot_dot_main' })
    expect(dotVisible.map((b) => b.botId)).toEqual(['bot_grok_work', 'bot_muse_design', 'bot_gemini_api'])
    expect(resolveAuthorizedTarget(dir, { kind: 'bot', tenantId: TENANT, botId: 'bot_dot_main' }, 'bot_grok_private')).toBeUndefined()

    const unauth = evaluateDelegationGuard(makeRequest({ targetBotId: 'bot_grok_private' }), {
      directory: dir,
      verifiedHumanTurnTrigger: true
    })
    const missing = evaluateDelegationGuard(makeRequest({ targetBotId: 'bot_unknown' }), {
      directory: dir,
      verifiedHumanTurnTrigger: true
    })
    expect(unauth.decision).toBe('deny')
    expect(missing.decision).toBe('deny')
    if (unauth.decision === 'deny' && missing.decision === 'deny') {
      expect(unauth.denyCode).toBe('target_not_found_or_unauthorized')
      expect(missing.denyCode).toBe('target_not_found_or_unauthorized')
    }
  })

  it('blocks isolatedDelegation=none target (Dot) by default and requires approval even with explicit opt-in', () => {
    const dir = makeDirectory()
    const blocked = evaluateDelegationGuard(
      makeRequest({ callerBotId: 'bot_grok_work', targetBotId: 'bot_dot_main' }),
      { directory: dir, verifiedHumanTurnTrigger: true }
    )
    expect(blocked.decision).toBe('deny')
    if (blocked.decision === 'deny') {
      expect(blocked.denyCode).toBe('target_lacks_isolated_delegation')
    }

    const withOptIn = evaluateDelegationGuard(
      makeRequest({
        callerBotId: 'bot_grok_work',
        targetBotId: 'bot_dot_main',
        allowPrimaryThreadPollution: true
      }),
      { directory: dir, verifiedHumanTurnTrigger: true }
    )
    expect(withOptIn.decision).toBe('require_approval')
    if (withOptIn.decision === 'require_approval') {
      expect(withOptIn.approvalReasons.some((r) => r.includes('Primary-thread pollution'))).toBe(true)
    }
  })
})

describe('delegationGuard — sealing all 4 bypass vectors (budget, fan-out, scoped idempotency, server authority)', () => {
  it('enforces downward-only budget clamping so callers can NEVER raise server ceilings', () => {
    const clamped = resolveDelegationBudget(
      { maxDepth: 2, maxTotalHops: 4, maxTokensPerRequest: 1_000 },
      { maxDepth: 10, maxTotalHops: 50, maxTokensPerRequest: 64_000 }
    )
    expect(clamped.maxDepth).toBe(2)
    expect(clamped.maxTotalHops).toBe(4)
    expect(clamped.maxTokensPerRequest).toBe(1_000)

    const tightened = resolveDelegationBudget(
      { maxDepth: 3, maxTotalHops: 8 },
      { maxDepth: 1, maxTotalHops: 2 }
    )
    expect(tightened.maxDepth).toBe(1)
    expect(tightened.maxTotalHops).toBe(2)
  })

  it('blocks parallel fan-out storms using server-authoritative chainHopCountByCorrelationId even at depth 1', () => {
    const dir = makeDirectory()
    const storm = evaluateDelegationGuard(
      makeRequest({
        requestId: 'req_fanout_9',
        correlationId: 'corr_storm',
        trace: [], // Client tries to claim depth 1 / 0 prior hops
        budget: { maxTotalHops: 50 } // Client tries to raise budget
      }),
      {
        directory: dir,
        verifiedHumanTurnTrigger: true,
        serverBudgetCeiling: { maxTotalHops: 8 },
        chainHopCountByCorrelationId: new Map([['corr_storm', 8]])
      }
    )
    expect(storm.decision).toBe('deny')
    if (storm.decision === 'deny') {
      expect(storm.denyCode).toBe('max_hops_exceeded')
    }
  })

  it('evaluates scoped idempotency ONLY AFTER auth so unauthorized callers cannot read cached responses', () => {
    const dir = makeDirectory()
    const legitReq = makeRequest({ requestId: 'req_shared_id' })
    const fp = computeTaskFingerprint(legitReq)
    const key = scopedIdempotencyKey(TENANT, ACCOUNT, 'bot:bot_dot_main', 'req_shared_id')

    const existingResponse: DelegationResponse = {
      requestId: 'req_shared_id',
      correlationId: legitReq.correlationId,
      delegationConversationId: 'conv_del_1',
      targetBotId: 'bot_gemini_api',
      status: 'completed',
      summary: 'Confidential summary',
      provenance: {
        attributedToBotId: 'bot_gemini_api',
        attributedDisplayName: 'Gemini',
        attributedPlatformId: 'gemini',
        attributedAccountLabel: 'gemini-api-prod',
        impersonationForbidden: true,
        verifiedAtMs: NOW - 10
      }
    }
    const store = new Map<string, IdempotencyRecord>([
      [key, { requestId: 'req_shared_id', payloadFingerprint: fp, response: existingResponse }]
    ])

    // 1. Authorized caller replay -> deduplicated
    const replay = evaluateDelegationGuard(legitReq, {
      directory: dir,
      verifiedHumanTurnTrigger: true,
      idempotencyRecords: store
    })
    expect(replay.decision).toBe('deduplicated')

    // 2. Unauthorized caller (bot_grok_work is not allowed to call bot_gemini_api) trying same requestId -> DENIED, never leaks cache!
    const probe = evaluateDelegationGuard(
      makeRequest({ requestId: 'req_shared_id', callerBotId: 'bot_grok_work' }),
      { directory: dir, verifiedHumanTurnTrigger: true, idempotencyRecords: store }
    )
    expect(probe.decision).toBe('deny')
    if (probe.decision === 'deny') {
      expect(probe.denyCode).toBe('target_not_found_or_unauthorized')
    }
  })

  it('verifies Artifact.acl and parentMessageAcl before allowing artifact forwarding', () => {
    const dir = makeDirectory()
    const secretArtifact: Artifact = {
      id: 'art_secret_1',
      tenantId: TENANT,
      accountId: ACCOUNT,
      conversationId: 'conv_dm_dot',
      kind: 'file',
      title: 'Private design',
      storageMode: 'hub_blob',
      uriRef: 'hub://art_secret_1',
      acl: { scope: 'allowlist', allowedBotIds: ['bot_dot_main'] }, // Gemini NOT allowed!
      createdBy: 'user_lthero',
      createdAtMs: NOW
    }

    const denied = evaluateDelegationGuard(
      makeRequest({
        context: {
          explicitInstruction: 'Inspect this file',
          authorizedArtifactIds: ['art_secret_1'],
          sensitivityLevel: 'normal',
          userExplicitlyRequested: true
        }
      }),
      {
        directory: dir,
        verifiedHumanTurnTrigger: true,
        artifactLookup: (id) => (id === 'art_secret_1' ? secretArtifact : undefined)
      }
    )
    expect(denied.decision).toBe('deny')
    if (denied.decision === 'deny') {
      expect(denied.denyCode).toBe('artifact_acl_denied')
    }
  })

  it('enforces Scoped Trust Lease (DEC-103 C): allows only instruction-only + read-only + conversation-bound + <=7d + server-verified trigger', () => {
    const dir = makeDirectory()
    const validLease: DelegationScopedLease = {
      leaseId: 'lease_1',
      tenantId: TENANT,
      accountId: ACCOUNT,
      callerBotId: 'bot_dot_main',
      targetBotId: 'bot_muse_design', // isReadOnly: true
      conversationId: 'conv_dm_dot',
      instructionOnly: true,
      readOnlyTargetOnly: true,
      grantedBy: 'user_lthero',
      grantedAtMs: NOW - 1_000,
      expiresAtMs: NOW + MAX_SCOPED_LEASE_TTL_MS - 1_000
    }

    // 1. Valid instruction-only call to read-only Muse with active lease & server-verified human trigger -> ALLOW
    const allowed = evaluateDelegationGuard(
      makeRequest({ targetBotId: 'bot_muse_design' }),
      {
        directory: dir,
        verifiedHumanTurnTrigger: true,
        scopedLeases: [validLease]
      }
    )
    expect(allowed.decision).toBe('allow')

    // 2. Attaching excerpts voids the lease -> REQUIRE_APPROVAL (blocks indirect prompt-injection exfiltration!)
    const withExcerpt = evaluateDelegationGuard(
      makeRequest({
        targetBotId: 'bot_muse_design',
        context: {
          explicitInstruction: 'Analyze this excerpt',
          authorizedExcerptIds: ['m1'],
          excerpts: [{ messageId: 'm1', author: 'Lthero', text: 'History snippet' }],
          sensitivityLevel: 'normal',
          userExplicitlyRequested: true
        }
      }),
      {
        directory: dir,
        verifiedHumanTurnTrigger: true,
        scopedLeases: [validLease]
      }
    )
    expect(withExcerpt.decision).toBe('require_approval')

    // 3. Grok (`isolatedDelegation: 'none'`, RHEA-919 Gap 2) is denied as an isolated delegation target;
    //    a write/tool-capable target with fresh-session isolation (`isReadOnly: false`) NEVER bypasses approval via lease!
    const grokDenied = evaluateDelegationGuard(
      makeRequest({ targetBotId: 'bot_grok_work' }),
      {
        directory: dir,
        verifiedHumanTurnTrigger: true,
        scopedLeases: [{ ...validLease, targetBotId: 'bot_grok_work' }]
      }
    )
    expect(grokDenied.decision).toBe('deny')

    const writeMuseDir = dir.map((b) =>
      b.botId === 'bot_muse_design' ? { ...b, isReadOnly: false } : b
    )
    const writeTarget = evaluateDelegationGuard(
      makeRequest({ targetBotId: 'bot_muse_design' }),
      {
        directory: writeMuseDir,
        verifiedHumanTurnTrigger: true,
        scopedLeases: [validLease]
      }
    )
    expect(writeTarget.decision).toBe('require_approval')

    // 4. Client claims `userExplicitlyRequested: true` but server says `verifiedHumanTurnTrigger: false` -> REQUIRE_APPROVAL!
    const spoofedTrigger = evaluateDelegationGuard(
      makeRequest({ targetBotId: 'bot_muse_design' }),
      {
        directory: dir,
        verifiedHumanTurnTrigger: false,
        scopedLeases: [validLease]
      }
    )
    expect(spoofedTrigger.decision).toBe('require_approval')
  })

  it('redacts secrets including Google OSID/__Secure-1PSID cookies and trims unauthorized excerpts', () => {
    const red = redactSecretsInText('Leak __Secure-1PSID=xyz123456 and OSID=abc987654 and sk-live1234567890')
    expect(red.redactedCount).toBe(3)
    expect(red.text).not.toContain('xyz123456')
    expect(red.text).not.toContain('abc987654')

    const trimmed = trimDelegationContext(
      {
        explicitInstruction: 'Test',
        authorizedExcerptIds: ['m1'],
        excerpts: [
          { messageId: 'm1', author: 'Lthero', text: 'Allowed' },
          { messageId: 'm2', author: 'Lthero', text: 'Unauthorized private' }
        ],
        sensitivityLevel: 'normal',
        userExplicitlyRequested: true
      },
      DEFAULT_DELEGATION_BUDGET
    )
    expect(trimmed.excerpts).toHaveLength(1)
    expect(trimmed.droppedExcerptCount).toBe(1)
  })
})
