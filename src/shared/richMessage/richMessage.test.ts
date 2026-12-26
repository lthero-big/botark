import { describe, expect, it, vi } from 'vitest'
import type { MuseApproval } from '../museApprovals'
import {
  DEFAULT_LONG_MESSAGE_POLICY,
  LongMessageReadingStore,
  PROVIDER_RICH_CAPABILITIES,
  RICH_MESSAGE_SCHEMA_VERSION,
  RichActionRouter,
  buildBotRouteKey,
  canCollaborateBetweenAccounts,
  containsUnsafeMarkupOrScript,
  getProviderRichCapability,
  isSafeActionUrl,
  mapApprovalToEnvelope,
  mapDsBotSecretRequestToEnvelope,
  mapLegacyWidgetToEnvelope,
  resolveInlineExpansion,
  validateInteractiveActionRequest,
  validateRichMessageEnvelope,
  type InteractiveActionRequest,
  type RichMessageEnvelope,
  type RichStateSyncEvent
} from './index'

function makeAction(
  envelope: RichMessageEnvelope,
  overrides: Partial<InteractiveActionRequest> & Pick<InteractiveActionRequest, 'payload'>
): InteractiveActionRequest {
  return {
    schemaVersion: RICH_MESSAGE_SCHEMA_VERSION,
    idempotencyKey: overrides.idempotencyKey ?? `idem_${envelope.envelopeId}_1`,
    actionId: overrides.actionId ?? 'act_1',
    envelopeId: envelope.envelopeId,
    hubId: envelope.hubId,
    providerId: envelope.providerId,
    accountId: envelope.accountId,
    botId: envelope.botId,
    platformId: envelope.platformId,
    conversationId: envelope.conversationId,
    sessionId: envelope.sessionId,
    messageId: envelope.messageId,
    expectedVersion: overrides.expectedVersion ?? envelope.version,
    deviceId: overrides.deviceId ?? 'dev_desktop_mac',
    requestedAtMs: overrides.requestedAtMs ?? 1_700_000_000_000,
    confirmationAccepted: overrides.confirmationAccepted,
    payload: overrides.payload
  }
}

describe('Provider capability matrix & honest adapter mapping (RHEA-631)', () => {
  it('accurately reflects v0.27.0 capabilities including Claude not_implemented and Dot/Gemini display-only boundaries', () => {
    expect(getProviderRichCapability('meta-muse').nativeWritebackKinds).toEqual([
      'choice_single',
      'approval'
    ])
    expect(getProviderRichCapability('grok').nativeWritebackKinds).toEqual([
      'choice_single',
      'form',
      'approval'
    ])
    expect(getProviderRichCapability('ds-bot').nativeWritebackKinds).toEqual(['approval', 'form'])
    expect(getProviderRichCapability('hermes').nativeWritebackKinds).toEqual(['approval'])
    expect(getProviderRichCapability('cue').nativeWritebackKinds).toEqual(['approval'])

    // Honest boundaries: no native action write-back RPC in v0.27.0
    expect(getProviderRichCapability('dot').nativeWritebackKinds).toEqual([])
    expect(getProviderRichCapability('gemini').nativeWritebackKinds).toEqual([])
    expect(getProviderRichCapability('gemini-web').nativeWritebackKinds).toEqual([])
    expect(getProviderRichCapability('antigravity').nativeWritebackKinds).toEqual([])
    expect(getProviderRichCapability('claude').implementedInV027).toBe(false)
    expect(getProviderRichCapability('claude').nativeWritebackKinds).toEqual([])
    expect(Object.keys(PROVIDER_RICH_CAPABILITIES)).toHaveLength(15)
  })

  it('maps Muse native option widget to native_rpc while degrading Dot option widget honestly without text forgery', async () => {
    const museEnv = mapLegacyWidgetToEnvelope(
      {
        kind: 'option',
        widgetId: 'w_muse_1',
        options: ['保留方案 A', '采用方案 B'],
        baseVersion: 2
      },
      {
        hubId: 'hub_primary',
        accountId: 'acc_muse_1',
        botId: 'bot_muse_main',
        platformId: 'meta-muse',
        conversationId: 'conv_1',
        messageId: 'msg_1',
        nowMs: 1_700_000_000_000
      }
    )

    expect(museEnv.component.kind).toBe('choice_single')
    if (museEnv.component.kind === 'choice_single') {
      expect(museEnv.component.dispatchMode).toBe('native_rpc')
      expect(museEnv.component.nativeRpcOp).toBe('widgets.state.set')
    }

    // Same widget kind arriving from ChatGPT/Dot MUST NOT forge plain text
    const dotEnv = mapLegacyWidgetToEnvelope(
      {
        kind: 'option',
        widgetId: 'w_dot_1',
        options: ['Continue', 'Regenerate']
      },
      {
        hubId: 'hub_primary',
        accountId: 'acc_dot_1',
        botId: 'bot_dot_main',
        platformId: 'dot',
        conversationId: 'conv_dot',
        messageId: 'msg_dot',
        nowMs: 1_700_000_000_000
      }
    )

    expect(dotEnv.fallbackMode).toBe('safe_card_with_native_link')
    expect(dotEnv.nativeFallback.url).toBe('https://chatgpt.com/dots')
    expect(dotEnv.nativeFallback.openMode).toBe('in_app_partition')

    const executor = vi.fn(async () => ({ accepted: true }))
    const router = new RichActionRouter(executor)
    router.registerEnvelope(dotEnv)

    const res = await router.dispatchAction(
      makeAction(dotEnv, {
        payload: {
          kind: 'choice_select',
          optionId: 'Continue',
          optionIndex: 0,
          selectedText: 'Continue'
        }
      }),
      {
        authorizedHubId: 'hub_primary',
        authorizedAccountId: 'acc_dot_1',
        nowMs: 1_700_000_001_000
      }
    )

    expect(res.ok).toBe(false)
    expect(res.status).toBe('fallback_native_required')
    expect(res.errorCode).toBe('UNSUPPORTED_NATIVE_ACTION')
    expect(res.nativeFallback?.url).toBe('https://chatgpt.com/dots')
    // Anti-forgery proof: executor was NEVER invoked
    expect(executor).not.toHaveBeenCalled()
  })

  it('safely degrades unknown provider cards and preserves rawPayloadRef + one-click native link', async () => {
    const unknownEnv = mapLegacyWidgetToEnvelope(
      {
        kind: 'experimental_canvas_checkout_v9',
        widgetId: 'w_unk_9',
        title: 'Unknown Interactive Widget'
      },
      {
        hubId: 'hub_primary',
        accountId: 'acc_gemini_web',
        botId: 'bot_gw',
        platformId: 'gemini-web',
        conversationId: 'conv_gw',
        messageId: 'msg_gw',
        nowMs: 1_700_000_000_000
      }
    )

    expect(unknownEnv.component.kind).toBe('unknown')
    expect(unknownEnv.fallbackMode).toBe('safe_card_with_native_link')
    expect(unknownEnv.rawPayloadRef.nativeKind).toBe('experimental_canvas_checkout_v9')
    expect(unknownEnv.nativeFallback.url).toBe('https://gemini.google.com/app')
    expect(validateRichMessageEnvelope(unknownEnv).ok).toBe(true)

    const executor = vi.fn(async () => ({ accepted: true }))
    const router = new RichActionRouter(executor)
    router.registerEnvelope(unknownEnv)

    const res = await router.dispatchAction(
      makeAction(unknownEnv, {
        payload: { kind: 'button_click', buttonActionId: 'fake_btn' }
      }),
      {
        authorizedHubId: 'hub_primary',
        authorizedAccountId: 'acc_gemini_web'
      }
    )

    expect(res.ok).toBe(false)
    expect(res.status).toBe('fallback_native_required')
    expect(res.errorCode).toBe('UNKNOWN_COMPONENT_FALLBACK')
    expect(executor).not.toHaveBeenCalled()
  })

  it('strips raw HTML/script payloads from Gemini google_search and Grok html artifacts', () => {
    const geminiSearchEnv = mapLegacyWidgetToEnvelope(
      {
        kind: 'google_search',
        widgetId: 'g_search_1',
        html: '<div onclick="alert(1)"><script>steal()</script>Search results for BotArk</div>'
      },
      {
        hubId: 'hub_primary',
        accountId: 'acc_gem',
        botId: 'bot_gem',
        platformId: 'gemini',
        conversationId: 'conv_gem',
        messageId: 'msg_gem'
      }
    )

    expect(geminiSearchEnv.component.kind).toBe('artifact_card')
    if (geminiSearchEnv.component.kind === 'artifact_card') {
      expect(geminiSearchEnv.component.summary).toContain('Search results for BotArk')
      expect(geminiSearchEnv.component.summary).not.toContain('<script')
      expect(geminiSearchEnv.component.summary).not.toContain('onclick')
    }
    expect(validateRichMessageEnvelope(geminiSearchEnv).ok).toBe(true)
  })
})

describe('Security validator: script/HTML/URL allowlist enforcement', () => {
  it('blocks malicious script tags, inline handlers, javascript:, data:text/html, and file:// URLs', () => {
    expect(containsUnsafeMarkupOrScript('<script>alert(1)</script>')).toBe(true)
    expect(containsUnsafeMarkupOrScript('<img src=x onerror=alert(1)>')).toBe(true)
    expect(containsUnsafeMarkupOrScript('<iframe src="https://evil.test"></iframe>')).toBe(true)
    expect(containsUnsafeMarkupOrScript('javascript:alert(1)')).toBe(true)
    expect(containsUnsafeMarkupOrScript('data:text/html,<script>x</script>')).toBe(true)
    expect(containsUnsafeMarkupOrScript('data:image/svg+xml,<svg onload=alert(1)>')).toBe(true)
    expect(containsUnsafeMarkupOrScript('data:application/xhtml+xml,<x/>')).toBe(true)
    expect(containsUnsafeMarkupOrScript('srcdoc="<b>evil</b>"')).toBe(true)

    expect(isSafeActionUrl('https://muse.ai/session/123', 'meta-muse')).toBe(true)
    expect(isSafeActionUrl('javascript:alert(1)', 'meta-muse')).toBe(false)
    expect(isSafeActionUrl('file:///etc/passwd', 'meta-muse')).toBe(false)
    expect(isSafeActionUrl('http://evil.example.com', 'meta-muse')).toBe(false)
    // Localhost HTTP allowed strictly for local gateway platforms (hermes / ds-bot)
    expect(isSafeActionUrl('http://127.0.0.1:8642', 'hermes')).toBe(true)
    expect(isSafeActionUrl('http://127.0.0.1:8642', 'meta-muse')).toBe(false)
  })

  it('rejects action requests containing XSS/script payloads before reaching executor', async () => {
    const grokForm = mapLegacyWidgetToEnvelope(
      {
        kind: 'grok_form',
        widgetId: 'gf_1',
        formKind: 'user-form',
        entryId: 'entry_1',
        title: 'Deploy target',
        fields: [{ id: 'branch', label: 'Branch', required: true }]
      },
      {
        hubId: 'hub_1',
        accountId: 'acc_grok_a',
        botId: 'bot_grok_1',
        platformId: 'grok',
        conversationId: 'conv_g',
        messageId: 'msg_g'
      }
    )

    const executor = vi.fn(async () => ({ accepted: true }))
    const router = new RichActionRouter(executor)
    router.registerEnvelope(grokForm)

    const maliciousReq = makeAction(grokForm, {
      payload: {
        kind: 'form_submit',
        formId: 'entry_1',
        values: { branch: '<script>fetch("https://evil.test")</script>' }
      }
    })

    expect(validateInteractiveActionRequest(maliciousReq).ok).toBe(false)
    const res = await router.dispatchAction(maliciousReq, {
      authorizedHubId: 'hub_1',
      authorizedAccountId: 'acc_grok_a'
    })
    expect(res.ok).toBe(false)
    expect(res.errorCode).toBe('UNSAFE_CONTENT_BLOCKED')
    expect(executor).not.toHaveBeenCalled()
  })

  it('rejects unsafe markup in nested form field options, submitLabel, choice values, statusLabel, and botIdentity.accountHandle', () => {
    const baseEnv = mapLegacyWidgetToEnvelope(
      {
        kind: 'grok_form',
        widgetId: 'gf_opt_sec',
        formKind: 'user-form',
        entryId: 'entry_opt_sec',
        title: 'Safe Title',
        fields: [
          {
            id: 'env',
            label: 'Env',
            options: [{ id: 'prod', label: 'Production' }]
          }
        ]
      },
      {
        hubId: 'hub_1',
        accountId: 'acc_g',
        botId: 'bot_g',
        platformId: 'grok',
        conversationId: 'conv_g',
        messageId: 'msg_g',
        botIdentity: {
          botDisplayName: 'Deployer',
          accountAlias: 'Work',
          accountHandle: '@work<script>x</script>',
          providerLabel: 'Grok Bot'
        }
      }
    )
    expect(validateRichMessageEnvelope(baseEnv).ok).toBe(false)

    // Inject malicious option label directly (bypassing mapper sanitization)
    const dirtyFormEnv: RichMessageEnvelope = {
      ...baseEnv,
      botIdentity: undefined,
      component: {
        kind: 'form',
        formId: 'f1',
        formKind: 'user_form',
        title: 'Clean',
        dispatchMode: 'native_rpc',
        submitLabel: 'Submit srcdoc="x"',
        fields: [
          {
            fieldId: 'env',
            label: 'Environment',
            fieldType: 'select',
            options: [{ id: 'bad', label: 'data:image/svg+xml,evil' }]
          }
        ],
        riskLevel: 'elevated',
        requiresConfirmation: false
      }
    }
    const validation = validateRichMessageEnvelope(dirtyFormEnv)
    expect(validation.ok).toBe(false)
    expect(validation.issues.some((i) => i.path === 'component.submitLabel')).toBe(true)
    expect(validation.issues.some((i) => i.path === 'component.fields[0].options[0].label')).toBe(true)
  })
})

describe('AC-8A: Multi-account duplicate-name Bot 4-tuple routing isolation', () => {
  it('strictly isolates two Grok accounts owning same-name bot "每日新闻推荐" with zero cross-account bleed', async () => {
    const grokAccountA = mapLegacyWidgetToEnvelope(
      {
        kind: 'option',
        widgetId: 'daily_brief_card',
        entryId: 'entry_news',
        widgetSource: 'grok-card',
        options: ['科技精选', '金融快讯'],
        baseVersion: 1
      },
      {
        hubId: 'hub_work',
        accountId: 'acc_grok_work_a',
        botId: 'bot_daily_news_a',
        platformId: 'grok',
        conversationId: 'conv_news',
        messageId: 'msg_news_1',
        botIdentity: {
          botDisplayName: '每日新闻推荐',
          accountAlias: '工作号 A',
          accountHandle: '@work_a',
          providerLabel: 'Grok Bot',
          hubLabel: 'Work Hub',
          isDuplicateName: true
        }
      }
    )

    const grokAccountB = mapLegacyWidgetToEnvelope(
      {
        kind: 'option',
        widgetId: 'daily_brief_card', // Intentionally identical widgetId & botDisplayName!
        entryId: 'entry_news',
        widgetSource: 'grok-card',
        options: ['科技精选', '金融快讯'],
        baseVersion: 1
      },
      {
        hubId: 'hub_work',
        accountId: 'acc_grok_personal_b',
        botId: 'bot_daily_news_b',
        platformId: 'grok',
        conversationId: 'conv_news',
        messageId: 'msg_news_1',
        botIdentity: {
          botDisplayName: '每日新闻推荐',
          accountAlias: '个人号 B',
          accountHandle: '@personal_b',
          providerLabel: 'Grok Bot',
          hubLabel: 'Work Hub',
          isDuplicateName: true
        }
      }
    )

    expect(buildBotRouteKey(grokAccountA)).not.toBe(buildBotRouteKey(grokAccountB))
    expect(grokAccountA.envelopeId).toBe(grokAccountB.envelopeId) // Same envelopeId, isolated by 4-tuple!

    const dispatchedTargets: string[] = []
    const syncEvents: RichStateSyncEvent[] = []
    const router = new RichActionRouter(async (env) => {
      dispatchedTargets.push(buildBotRouteKey(env))
      return { accepted: true }
    })
    router.subscribe((e) => syncEvents.push(e))

    expect(router.registerEnvelope(grokAccountA).ok).toBe(true)
    expect(router.registerEnvelope(grokAccountB).ok).toBe(true)

    // 1. Cross-account spoof attempt (Account B session trying to click Account A card) MUST be blocked
    const spoofRes = await router.dispatchAction(
      makeAction(grokAccountA, {
        idempotencyKey: 'shared_click_key',
        payload: {
          kind: 'choice_select',
          optionId: '科技精选',
          optionIndex: 0,
          selectedText: '科技精选'
        }
      }),
      {
        authorizedHubId: 'hub_work',
        authorizedAccountId: 'acc_grok_personal_b',
        authorizedProviderId: 'grok',
        authorizedBotId: 'bot_daily_news_b'
      }
    )
    expect(spoofRes.ok).toBe(false)
    expect(spoofRes.errorCode).toBe('UNAUTHORIZED_SCOPE')

    // 2. Account A clicks "科技精选" — Account B's identical-name card MUST remain `active`
    const resA = await router.dispatchAction(
      makeAction(grokAccountA, {
        idempotencyKey: 'shared_click_key',
        payload: {
          kind: 'choice_select',
          optionId: '科技精选',
          optionIndex: 0,
          selectedText: '科技精选'
        }
      }),
      {
        authorizedHubId: 'hub_work',
        authorizedAccountId: 'acc_grok_work_a',
        authorizedProviderId: 'grok',
        authorizedBotId: 'bot_daily_news_a'
      }
    )
    expect(resA.ok).toBe(true)
    expect(resA.status).toBe('applied')
    expect(router.getEnvelope(grokAccountA, grokAccountA.envelopeId)?.state).toBe('responded')
    expect(router.getEnvelope(grokAccountB, grokAccountB.envelopeId)?.state).toBe('active')

    // 3. Account B clicks "金融快讯" even with the SAME idempotencyKey — isolated by 4-tuple!
    const resB = await router.dispatchAction(
      makeAction(grokAccountB, {
        idempotencyKey: 'shared_click_key',
        payload: {
          kind: 'choice_select',
          optionId: '金融快讯',
          optionIndex: 1,
          selectedText: '金融快讯'
        }
      }),
      {
        authorizedHubId: 'hub_work',
        authorizedAccountId: 'acc_grok_personal_b',
        authorizedProviderId: 'grok',
        authorizedBotId: 'bot_daily_news_b'
      }
    )
    expect(resB.ok).toBe(true)
    expect(resB.status).toBe('applied')
    expect(router.getEnvelope(grokAccountA, grokAccountA.envelopeId)?.selectedSummary).toBe('科技精选')
    expect(router.getEnvelope(grokAccountB, grokAccountB.envelopeId)?.selectedSummary).toBe('金融快讯')
    expect(dispatchedTargets).toEqual([
      'hub_work::grok::acc_grok_work_a::bot_daily_news_a',
      'hub_work::grok::acc_grok_personal_b::bot_daily_news_b'
    ])
    expect(syncEvents.map((e) => `${e.accountId}:${e.botId}:${e.selectedSummary}`)).toEqual([
      'acc_grok_work_a:bot_daily_news_a:科技精选',
      'acc_grok_personal_b:bot_daily_news_b:金融快讯'
    ])
  })

  it('distinguishes shared_workspace collaboration from isolated_account boundaries while preserving strict 4-tuple credentials/action routing', () => {
    const grokWorkA = {
      hubId: 'hub_work',
      accountId: 'acc_grok_work_a',
      workspaceMode: 'shared_workspace' as const,
      workspaceId: 'ws_boardroom'
    }
    const grokWorkB = {
      hubId: 'hub_work',
      accountId: 'acc_grok_work_b',
      workspaceMode: 'shared_workspace' as const,
      workspaceId: 'ws_boardroom'
    }
    const grokIsolatedPrivate = {
      hubId: 'hub_work',
      accountId: 'acc_grok_private',
      workspaceMode: 'isolated_account' as const,
      workspaceId: 'ws_boardroom'
    }
    const otherHubPeer = {
      hubId: 'hub_personal',
      accountId: 'acc_grok_work_b',
      workspaceMode: 'shared_workspace' as const,
      workspaceId: 'ws_boardroom'
    }

    // Same shared workspace -> mutually visible, contactable, delegatable by default
    expect(canCollaborateBetweenAccounts(grokWorkA, grokWorkB)).toEqual({
      allowed: true,
      reason: 'shared_workspace_authorized'
    })
    // Isolated account -> never exposed to other accounts' bots
    expect(canCollaborateBetweenAccounts(grokWorkA, grokIsolatedPrivate)).toEqual({
      allowed: false,
      reason: 'isolated_account_blocked'
    })
    // Different Hub -> always blocked
    expect(canCollaborateBetweenAccounts(grokWorkA, otherHubPeer)).toEqual({
      allowed: false,
      reason: 'cross_hub_blocked'
    })
  })
})

describe('Idempotency, expiry, multi-device concurrency, confirmation gates & offline edit/revoke', () => {
  it('enforces idempotency, multi-device version conflict, and expiry', async () => {
    const museOpt = mapLegacyWidgetToEnvelope(
      {
        kind: 'option',
        widgetId: 'opt_race_1',
        options: ['同意发布', '暂缓发布'],
        baseVersion: 1
      },
      {
        hubId: 'hub_1',
        accountId: 'acc_m1',
        botId: 'bot_m1',
        platformId: 'meta-muse',
        conversationId: 'conv_m1',
        messageId: 'msg_m1',
        nowMs: 1000,
        expiresAtMs: 5000
      }
    )

    const executor = vi.fn(async () => ({ accepted: true }))
    const router = new RichActionRouter(executor)
    router.registerEnvelope(museOpt)

    // Device 1 succeeds
    const req1 = makeAction(museOpt, {
      idempotencyKey: 'idem_dev1',
      deviceId: 'ios_phone_1',
      expectedVersion: 1,
      payload: { kind: 'choice_select', optionId: '同意发布', optionIndex: 0, selectedText: '同意发布' }
    })
    const r1 = await router.dispatchAction(req1, {
      authorizedHubId: 'hub_1',
      authorizedAccountId: 'acc_m1',
      nowMs: 2000
    })
    expect(r1.ok).toBe(true)
    expect(r1.newVersion).toBe(2)

    // Exact retry with same idempotencyKey returns duplicate_idempotent without re-calling executor
    const r1Dup = await router.dispatchAction(req1, {
      authorizedHubId: 'hub_1',
      authorizedAccountId: 'acc_m1',
      nowMs: 2100
    })
    expect(r1Dup.ok).toBe(true)
    expect(r1Dup.status).toBe('duplicate_idempotent')
    expect(executor).toHaveBeenCalledTimes(1)

    // Device 2 tries to click concurrently with stale version -> rejected ALREADY_RESPONDED
    const req2 = makeAction(museOpt, {
      idempotencyKey: 'idem_dev2',
      deviceId: 'mac_desktop_1',
      expectedVersion: 1,
      payload: { kind: 'choice_select', optionId: '暂缓发布', optionIndex: 1, selectedText: '暂缓发布' }
    })
    const r2 = await router.dispatchAction(req2, {
      authorizedHubId: 'hub_1',
      authorizedAccountId: 'acc_m1',
      nowMs: 2200
    })
    expect(r2.ok).toBe(false)
    expect(r2.errorCode).toBe('ALREADY_RESPONDED')
    expect(executor).toHaveBeenCalledTimes(1)

    // Separate expired envelope transitions automatically to expired
    const expOpt = mapLegacyWidgetToEnvelope(
      { kind: 'option', widgetId: 'opt_exp', options: ['A', 'B'] },
      {
        hubId: 'hub_1',
        accountId: 'acc_m1',
        botId: 'bot_m1',
        platformId: 'meta-muse',
        conversationId: 'conv_m1',
        messageId: 'msg_exp',
        nowMs: 1000,
        expiresAtMs: 2000
      }
    )
    router.registerEnvelope(expOpt)
    const rExp = await router.dispatchAction(
      makeAction(expOpt, {
        idempotencyKey: 'idem_exp',
        payload: { kind: 'choice_select', optionId: 'A', optionIndex: 0, selectedText: 'A' }
      }),
      { authorizedHubId: 'hub_1', authorizedAccountId: 'acc_m1', nowMs: 2500 }
    )
    expect(rExp.ok).toBe(false)
    expect(rExp.errorCode).toBe('EXPIRED')
    expect(router.getEnvelope(expOpt, expOpt.envelopeId)?.state).toBe('expired')
  })

  it('blocks sensitive/external-side-effect actions until explicit confirmation and redacts secret summaries', async () => {
    const approval: MuseApproval = {
      id: 'apr_99',
      status: 'pending',
      title: 'Allow Muse to upload report.pdf to github.com?',
      host: 'github.com',
      decisionOptionDetails: [
        { kind: 'allow_once', label: '仅本次允许' },
        { kind: 'allow_always', label: '始终允许 github.com', scope: 'destination_domain' },
        { kind: 'deny', label: '拒绝' }
      ]
    }
    const approvalEnv = mapApprovalToEnvelope(approval, {
      hubId: 'hub_1',
      accountId: 'acc_m1',
      botId: 'bot_m1',
      platformId: 'meta-muse',
      conversationId: 'conv_1',
      messageId: 'msg_a1'
    })

    const dsSecretEnv = mapDsBotSecretRequestToEnvelope(
      {
        id: 'sec_1',
        name: 'OPENAI_API_KEY',
        botName: 'Release Bot',
        purpose: 'Sign release artifact',
        kind: 'fill',
        delivery: 'vault',
        status: 'pending'
      },
      {
        hubId: 'hub_1',
        accountId: 'acc_ds1',
        botId: 'bot_ds1',
        platformId: 'ds-bot',
        conversationId: 'conv_ds',
        messageId: 'msg_ds1'
      }
    )

    const executor = vi.fn(async () => ({ accepted: true }))
    const router = new RichActionRouter(executor)
    router.registerEnvelope(approvalEnv)
    router.registerEnvelope(dsSecretEnv)

    // allow_always requires explicit confirmationAccepted: true
    const needConfirm = await router.dispatchAction(
      makeAction(approvalEnv, {
        idempotencyKey: 'idem_always_1',
        payload: {
          kind: 'approval_decide',
          approvalId: 'apr_99',
          optionId: 'allow_always:destination_domain',
          decision: 'allow_always',
          scope: 'destination_domain'
        }
      }),
      { authorizedHubId: 'hub_1', authorizedAccountId: 'acc_m1' }
    )
    expect(needConfirm.ok).toBe(false)
    expect(needConfirm.status).toBe('confirmation_required')
    expect(needConfirm.errorCode).toBe('CONFIRMATION_REQUIRED')
    expect(executor).not.toHaveBeenCalled()

    // With confirmationAccepted: true -> executes natively
    const confirmed = await router.dispatchAction(
      makeAction(approvalEnv, {
        idempotencyKey: 'idem_always_2',
        confirmationAccepted: true,
        payload: {
          kind: 'approval_decide',
          approvalId: 'apr_99',
          optionId: 'allow_always:destination_domain',
          decision: 'allow_always',
          scope: 'destination_domain'
        }
      }),
      { authorizedHubId: 'hub_1', authorizedAccountId: 'acc_m1' }
    )
    expect(confirmed.ok).toBe(true)
    expect(confirmed.status).toBe('applied')

    // DS-Bot secret form redacts raw secret value from cross-device summary
    const secretVal = 'sk-super-secret-do-not-leak-9999'
    const secOk = await router.dispatchAction(
      makeAction(dsSecretEnv, {
        idempotencyKey: 'idem_sec_1',
        confirmationAccepted: true,
        payload: {
          kind: 'form_submit',
          formId: 'sec_1',
          values: { OPENAI_API_KEY: secretVal }
        }
      }),
      { authorizedHubId: 'hub_1', authorizedAccountId: 'acc_ds1' }
    )
    expect(secOk.ok).toBe(true)
    expect(secOk.selectedSummary).toContain('凭据已脱敏')
    expect(secOk.selectedSummary).not.toContain(secretVal)
  })

  it('supports offline queueing, user editing, user revoking back to active, and reconnect flush', async () => {
    const grokOpt = mapLegacyWidgetToEnvelope(
      {
        kind: 'option',
        widgetId: 'opt_off_1',
        widgetSource: 'grok-card',
        options: ['草稿 A', '草稿 B']
      },
      {
        hubId: 'hub_1',
        accountId: 'acc_g1',
        botId: 'bot_g1',
        platformId: 'grok',
        conversationId: 'conv_g1',
        messageId: 'msg_g1',
        nowMs: 1000
      }
    )

    const receivedTexts: string[] = []
    const router = new RichActionRouter(async (_env, req) => {
      if (req.payload.kind === 'choice_select') {
        receivedTexts.push(req.payload.selectedText)
      }
      return { accepted: true }
    })
    router.registerEnvelope(grokOpt)

    // 1. Offline click queues draft instead of losing input or failing
    const queued = await router.dispatchAction(
      makeAction(grokOpt, {
        idempotencyKey: 'idem_off_1',
        payload: { kind: 'choice_select', optionId: '草稿 A', optionIndex: 0, selectedText: '草稿 A' }
      }),
      { authorizedHubId: 'hub_1', authorizedAccountId: 'acc_g1', networkStatus: 'offline', nowMs: 1100 }
    )
    expect(queued.ok).toBe(true)
    expect(queued.status).toBe('queued_offline')
    expect(queued.newState).toBe('offline_pending')
    expect(queued.pendingDraftId).toBeTruthy()
    expect(receivedTexts).toHaveLength(0)

    // 2. User edits unsent draft from "草稿 A" to "草稿 B"
    const edited = router.editOfflineAction(
      queued.pendingDraftId!,
      {
        payload: { kind: 'choice_select', optionId: '草稿 B', optionIndex: 1, selectedText: '草稿 B' }
      },
      { authorizedHubId: 'hub_1', authorizedAccountId: 'acc_g1', nowMs: 1200 }
    )
    expect(edited.ok).toBe(true)
    expect(router.getEnvelope(grokOpt, grokOpt.envelopeId)?.selectedSummary).toBe('草稿 B')

    // 3. User revokes draft -> card cleanly restores to `active`
    const revoked = router.revokeOfflineAction(queued.pendingDraftId!, {
      authorizedHubId: 'hub_1',
      authorizedAccountId: 'acc_g1',
      nowMs: 1300
    })
    expect(revoked.ok).toBe(true)
    expect(revoked.newState).toBe('active')
    expect(router.getEnvelope(grokOpt, grokOpt.envelopeId)?.state).toBe('active')

    // 4. Re-queue while offline and flush when back online -> executes edited value once
    const currentVersion = router.getEnvelope(grokOpt, grokOpt.envelopeId)!.version
    const queued2 = await router.dispatchAction(
      makeAction(grokOpt, {
        idempotencyKey: 'idem_off_2',
        expectedVersion: currentVersion,
        payload: { kind: 'choice_select', optionId: '草稿 B', optionIndex: 1, selectedText: '草稿 B' }
      }),
      { authorizedHubId: 'hub_1', authorizedAccountId: 'acc_g1', networkStatus: 'offline', nowMs: 1400 }
    )
    expect(queued2.status).toBe('queued_offline')

    const flushed = await router.flushOfflineActions({
      authorizedHubId: 'hub_1',
      authorizedAccountId: 'acc_g1',
      nowMs: 1500
    })
    expect(flushed).toHaveLength(1)
    expect(flushed[0]!.result.ok).toBe(true)
    expect(flushed[0]!.result.status).toBe('applied')
    expect(receivedTexts).toEqual(['草稿 B'])
  })

  it('prevents duplicate upstream RPC under true async Promise.all concurrent clicks with deferred executor', async () => {
    const museOpt = mapLegacyWidgetToEnvelope(
      {
        kind: 'option',
        widgetId: 'opt_async_race',
        options: ['立即部署', '回滚版本'],
        baseVersion: 1
      },
      {
        hubId: 'hub_1',
        accountId: 'acc_m1',
        botId: 'bot_m1',
        platformId: 'meta-muse',
        conversationId: 'conv_m1',
        messageId: 'msg_race',
        nowMs: 1000
      }
    )

    let releaseExecutor!: () => void
    const deferred = new Promise<void>((resolve) => {
      releaseExecutor = resolve
    })
    const executor = vi.fn(async () => {
      await deferred
      return { accepted: true }
    })

    const router = new RichActionRouter(executor)
    router.registerEnvelope(museOpt)

    const p1 = router.dispatchAction(
      makeAction(museOpt, {
        idempotencyKey: 'idem_async_devA',
        deviceId: 'desktop_mac',
        expectedVersion: 1,
        payload: { kind: 'choice_select', optionId: '立即部署', optionIndex: 0, selectedText: '立即部署' }
      }),
      { authorizedHubId: 'hub_1', authorizedAccountId: 'acc_m1', nowMs: 1100 }
    )
    const p2 = router.dispatchAction(
      makeAction(museOpt, {
        idempotencyKey: 'idem_async_devB',
        deviceId: 'ios_phone',
        expectedVersion: 1,
        payload: { kind: 'choice_select', optionId: '回滚版本', optionIndex: 1, selectedText: '回滚版本' }
      }),
      { authorizedHubId: 'hub_1', authorizedAccountId: 'acc_m1', nowMs: 1101 }
    )

    releaseExecutor()
    const [r1, r2] = await Promise.all([p1, p2])

    expect(executor).toHaveBeenCalledTimes(1)
    expect(r1.ok).toBe(true)
    expect(r1.status).toBe('applied')
    expect(r2.ok).toBe(false)
    expect(r2.errorCode).toBe('VERSION_CONFLICT')
  })

  it('recovers cleanly from offline replay transport failures (remains editable/revocable/retryable) and enforces 4-tuple on draft ops', async () => {
    const grokOpt = mapLegacyWidgetToEnvelope(
      {
        kind: 'option',
        widgetId: 'opt_off_recover',
        widgetSource: 'grok-card',
        options: ['选项 1', '选项 2']
      },
      {
        hubId: 'hub_1',
        accountId: 'acc_g1',
        botId: 'bot_g1',
        platformId: 'grok',
        conversationId: 'conv_g1',
        messageId: 'msg_off_r',
        nowMs: 1000
      }
    )

    let shouldFail = true
    const router = new RichActionRouter(async () => {
      if (shouldFail) throw new Error('Temporary gateway 503')
      return { accepted: true }
    })
    router.registerEnvelope(grokOpt)

    const queued = await router.dispatchAction(
      makeAction(grokOpt, {
        idempotencyKey: 'idem_off_r1',
        payload: { kind: 'choice_select', optionId: '选项 1', optionIndex: 0, selectedText: '选项 1' }
      }),
      { authorizedHubId: 'hub_1', authorizedAccountId: 'acc_g1', networkStatus: 'offline', nowMs: 1100 }
    )
    expect(queued.pendingDraftId).toBeTruthy()

    // Non-flush online click cannot silently collide with queued offline_pending draft
    const collide = await router.dispatchAction(
      makeAction(grokOpt, {
        idempotencyKey: 'idem_online_collide',
        expectedVersion: queued.newVersion!,
        payload: { kind: 'choice_select', optionId: '选项 2', optionIndex: 1, selectedText: '选项 2' }
      }),
      { authorizedHubId: 'hub_1', authorizedAccountId: 'acc_g1', networkStatus: 'online', nowMs: 1150 }
    )
    expect(collide.ok).toBe(false)
    expect(collide.errorCode).toBe('VERSION_CONFLICT')

    // 4-tuple mismatch on editOfflineAction is denied
    const wrongBotEdit = router.editOfflineAction(
      queued.pendingDraftId!,
      { payload: { kind: 'choice_select', optionId: '选项 2', optionIndex: 1, selectedText: '选项 2' } },
      {
        authorizedHubId: 'hub_1',
        authorizedAccountId: 'acc_g1',
        authorizedProviderId: 'grok',
        authorizedBotId: 'bot_other'
      }
    )
    expect(wrongBotEdit.ok).toBe(false)

    // First flush hits transient 503 -> draft stays pending, editable, and retryable (never stuck!)
    const failedFlush = await router.flushOfflineActions({
      authorizedHubId: 'hub_1',
      authorizedAccountId: 'acc_g1',
      nowMs: 1200
    })
    expect(failedFlush[0]!.result.ok).toBe(false)
    expect(failedFlush[0]!.result.errorCode).toBe('DISPATCH_FAILED')
    expect(router.listOfflineActions({ hubId: 'hub_1', accountId: 'acc_g1' })).toHaveLength(1)

    const editAfterFail = router.editOfflineAction(
      queued.pendingDraftId!,
      { payload: { kind: 'choice_select', optionId: '选项 2', optionIndex: 1, selectedText: '选项 2' } },
      {
        authorizedHubId: 'hub_1',
        authorizedAccountId: 'acc_g1',
        authorizedProviderId: 'grok',
        authorizedBotId: 'bot_g1',
        nowMs: 1250
      }
    )
    expect(editAfterFail.ok).toBe(true)

    // Second flush succeeds once transport recovers
    shouldFail = false
    const retryFlush = await router.flushOfflineActions({
      authorizedHubId: 'hub_1',
      authorizedAccountId: 'acc_g1',
      nowMs: 1300
    })
    expect(retryFlush[0]!.result.ok).toBe(true)
    expect(retryFlush[0]!.result.status).toBe('applied')
    expect(router.getEnvelope(grokOpt, grokOpt.envelopeId)?.state).toBe('responded')
    expect(router.getEnvelope(grokOpt, grokOpt.envelopeId)?.selectedSummary).toBe('选项 2')
  })

  it('maps DS-Bot request_secret kind="allow" to approval (dsBotSecrets.allow) without password form', () => {
    const allowEnv = mapDsBotSecretRequestToEnvelope(
      {
        id: 'sec_allow_1',
        name: 'STRIPE_KEY',
        botName: 'Billing Bot',
        purpose: 'Read subscription status',
        kind: 'allow',
        delivery: 'vault',
        status: 'pending'
      },
      {
        hubId: 'hub_1',
        accountId: 'acc_ds1',
        botId: 'bot_ds1',
        platformId: 'ds-bot',
        conversationId: 'conv_ds',
        messageId: 'msg_ds_allow'
      }
    )

    expect(allowEnv.component.kind).toBe('approval')
    if (allowEnv.component.kind === 'approval') {
      expect(allowEnv.component.nativeRpcOp).toBe('dsBotSecrets.allow')
      expect(allowEnv.component.options.map((o) => o.optionId)).toEqual(['allow', 'cancel'])
      expect(allowEnv.component.options[0]!.requiresConfirmation).toBe(true)
    }
    expect(validateRichMessageEnvelope(allowEnv).ok).toBe(true)
  })
})

describe('AC-8B: Long-message default full inline expansion & persisted reading state', () => {
  it('defaults to full inline expansion even for >2000 char articles, supports threshold & manual persistence per 4-tuple', () => {
    const defaultState = resolveInlineExpansion({
      textLength: 4200,
      policy: DEFAULT_LONG_MESSAGE_POLICY
    })
    expect(defaultState.isExpanded).toBe(true)
    expect(defaultState.reason).toBe('default_inline_expanded')
    expect(DEFAULT_LONG_MESSAGE_POLICY.autoLoadAuthorizedExternalMedia).toBe(false)

    // Threshold mode collapses only when explicitly opted-in, and never while streaming
    const thresholdPolicy = {
      ...DEFAULT_LONG_MESSAGE_POLICY,
      mode: 'threshold' as const,
      autoCollapseThresholdChars: 1500
    }
    expect(
      resolveInlineExpansion({ textLength: 2400, policy: thresholdPolicy, isStreaming: true }).isExpanded
    ).toBe(true)
    expect(
      resolveInlineExpansion({ textLength: 2400, policy: thresholdPolicy, isStreaming: false }).isExpanded
    ).toBe(false)

    // Per-4-tuple persisted reading state & scroll anchor restoration
    const store = new LongMessageReadingStore()
    const tupleA = { hubId: 'hub_1', providerId: 'grok' as const, accountId: 'acc_a', botId: 'bot_news_a' }
    const tupleB = { hubId: 'hub_1', providerId: 'grok' as const, accountId: 'acc_b', botId: 'bot_news_b' }

    store.setConversationPolicy(tupleA, 'conv_1', { mode: 'threshold', autoCollapseThresholdChars: 1200 })
    store.setManualExpanded(tupleA, 'conv_1', 'msg_long_1', true, 100)
    store.saveScrollAnchor(tupleA, 'conv_1', 'msg_long_1', { scrollAnchorId: 'sec-2-markets', scrollOffsetPx: 420 }, 110)

    // Account A keeps expanded + scroll anchor; Account B remains default always_expand with independent state
    expect(store.getMessageState(tupleA, 'conv_1', 'msg_long_1')?.manualExpanded).toBe(true)
    expect(store.getMessageState(tupleA, 'conv_1', 'msg_long_1')?.scrollAnchorId).toBe('sec-2-markets')
    expect(store.getEffectivePolicy(tupleB, 'conv_1').mode).toBe('always_expand')
    expect(store.getMessageState(tupleB, 'conv_1', 'msg_long_1')).toBeUndefined()
  })
})
