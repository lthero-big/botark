/**
 * Source-verified Provider RichMessage capability registry and semantic mappers.
 *
 * Reuses existing BotArk v0.27.0 approval (`src/shared/museApprovals.ts`),
 * `SessionInteractiveCard`, `GrokFormCard`, `OptionChips`, and `DsBotSecretCard`
 * structures while enforcing honest capability boundaries:
 * - Native RPC write-back ONLY where verified in `src/adapters/*` and `src/main/*`.
 * - Display-only / native-web handoff everywhere else (NEVER silently converted to plain text).
 * - Unknown provider widget kinds degrade cleanly to `safe_card_with_native_link`.
 */

import {
  extractApprovalMetadata,
  resolveApprovalOptions,
  type MuseApproval
} from '../museApprovals'
import {
  RICH_MESSAGE_SCHEMA_VERSION,
  type BotIdentityBadge,
  type NativeWebFallback,
  type ProviderRichCapability,
  type RichApprovalOption,
  type RichMessageEnvelope,
  type RichMessagePlatformId
} from './types'
import {
  degradeToSafeFallbackEnvelope,
  isSafeActionUrl,
  sanitizeDisplayText
} from './validator'

export interface EnvelopeScopeContext {
  readonly hubId: string
  readonly accountId: string
  readonly botId: string
  readonly platformId: RichMessagePlatformId
  readonly conversationId: string
  readonly sessionId?: string
  readonly messageId: string
  readonly botIdentity?: BotIdentityBadge
  readonly nowMs?: number
  readonly expiresAtMs?: number
}

/** Source-verified capability matrix frozen against BotArk v0.27.0 (`41c02d0`). */
export const PROVIDER_RICH_CAPABILITIES: Readonly<
  Record<RichMessagePlatformId, ProviderRichCapability>
> = Object.freeze({
  'meta-muse': Object.freeze<ProviderRichCapability>({
    platformId: 'meta-muse',
    implementedInV027: true,
    supportsInAppWebSession: true,
    homeUrl: 'https://muse.ai',
    readableKinds: [
      'option',
      'egress.approvals',
      'session_card',
      'image_options',
      'text_with_button',
      'generic_list',
      'voice_options',
      'idea_cards',
      'markdown',
      'slides',
      'html',
      'shopping_results',
      'shopping_results_v2',
      'shopping_cart',
      'local_map',
      'marketplace_map',
      'hotel_results'
    ],
    nativeWritebackKinds: ['choice_single', 'approval'],
    nativeRpcOps: ['widgets.state.set', 'egress.approval.decide'],
    displayOnlyKinds: [
      'shopping_results',
      'shopping_results_v2',
      'shopping_cart',
      'local_map',
      'marketplace_map',
      'hotel_results',
      'slides',
      'markdown',
      'html',
      'image_options',
      'session_card'
    ],
    honestNotes: [
      'Option chips write back natively via widgets.state.set + chat.stream (options_widget).',
      'Sentinel approvals write back via egress.approval.decide with expected_message_revision.',
      'Shopping/cart/map/hotel cards are read-only; image_options awaits verified native RPC and hands off to native web.'
    ]
  }),
  grok: Object.freeze<ProviderRichCapability>({
    platformId: 'grok',
    implementedInV027: true,
    supportsInAppWebSession: false,
    homeUrl: 'https://x.ai/bot',
    readableKinds: [
      'option',
      'grok_form',
      'approvals',
      'html',
      'markdown'
    ],
    nativeWritebackKinds: ['choice_single', 'form', 'approval'],
    nativeRpcOps: [
      'answerMessagingCard',
      'respondWidget',
      'submitUserForm',
      'submitSecret',
      'decideApproval',
      'reactMessage'
    ],
    displayOnlyKinds: ['html', 'markdown'],
    honestNotes: [
      'Supports real native write-back for choice cards, user-form, secret-request, messaging-card, approvals, and emoji reactions.',
      'HTML visualizations and draft markdown cards are read-only in BotArk; full interactive edits open native x.ai/bot.'
    ]
  }),
  dot: Object.freeze<ProviderRichCapability>({
    platformId: 'dot',
    implementedInV027: true,
    supportsInAppWebSession: true,
    homeUrl: 'https://chatgpt.com/dots',
    readableKinds: [],
    nativeWritebackKinds: [],
    nativeRpcOps: [],
    displayOnlyKinds: [],
    honestNotes: [
      'DotAdapter passes through richWidgets field, but dotClient sets approvalPolicy="never" and exposes no native option/approval/form write-back RPC in v0.27.0.',
      'Never forge Dot card clicks into plain text; safely degrade with one-click isolated WebSessionPane to https://chatgpt.com/dots.'
    ]
  }),
  claude: Object.freeze<ProviderRichCapability>({
    platformId: 'claude',
    implementedInV027: false,
    supportsInAppWebSession: false,
    homeUrl: 'https://claude.ai',
    readableKinds: [],
    nativeWritebackKinds: [],
    nativeRpcOps: [],
    displayOnlyKinds: [],
    honestNotes: [
      'No Claude PlatformAdapter exists in BotArk v0.27.0 (mcp/hub.ts only reads ~/.claude.json for MCP server discovery).',
      'Reserved slot only; do not claim connected or synthesize unsupported native callbacks.'
    ]
  }),
  hark: Object.freeze<ProviderRichCapability>({
    platformId: 'hark',
    implementedInV027: true,
    supportsInAppWebSession: true,
    homeUrl: 'https://app.hark.com',
    readableKinds: ['text_with_button'],
    nativeWritebackKinds: ['action_buttons'],
    nativeRpcOps: ['POST /connectors/link-sessions'],
    displayOnlyKinds: ['text_with_button:non_connector'],
    honestNotes: [
      'hark:connect:<provider> creates an official OAuth link session instead of posting chat text.',
      'Non-connector buttons have no native write-back RPC and must not silently send plain text.'
    ]
  }),
  'ds-bot': Object.freeze<ProviderRichCapability>({
    platformId: 'ds-bot',
    implementedInV027: true,
    supportsInAppWebSession: false,
    homeUrl: 'http://127.0.0.1:8797/mcp',
    readableKinds: ['approvals', 'request_secret'],
    nativeWritebackKinds: ['approval', 'form'],
    nativeRpcOps: ['decideApproval', 'dsBotSecrets.fill', 'dsBotSecrets.fillReference', 'dsBotSecrets.allow', 'dsBotSecrets.cancel'],
    displayOnlyKinds: [],
    honestNotes: [
      'Supports real native approval decisions (allow/reject) and secret request handling (fill/op:// ref/allow/cancel).'
    ]
  }),
  hermes: Object.freeze<ProviderRichCapability>({
    platformId: 'hermes',
    implementedInV027: true,
    supportsInAppWebSession: false,
    homeUrl: 'http://127.0.0.1:8642',
    readableKinds: ['approvals'],
    nativeWritebackKinds: ['approval'],
    nativeRpcOps: ['decideApproval'],
    displayOnlyKinds: [],
    honestNotes: [
      'Supports real native approval decisions via Hermes gateway RPC; no native option chips or forms.'
    ]
  }),
  cue: Object.freeze<ProviderRichCapability>({
    platformId: 'cue',
    implementedInV027: true,
    supportsInAppWebSession: false,
    homeUrl: 'https://cue.im/',
    readableKinds: ['approvals'],
    nativeWritebackKinds: ['approval'],
    nativeRpcOps: ['approve'],
    displayOnlyKinds: [],
    honestNotes: [
      'Supports real native approval decisions via cue.rpc(op: "approve"); other interactive widgets hand off to https://cue.im/.'
    ]
  }),
  antigravity: Object.freeze<ProviderRichCapability>({
    platformId: 'antigravity',
    implementedInV027: true,
    supportsInAppWebSession: true,
    homeUrl: 'https://antigravity.google.com',
    readableKinds: ['activity:needs_approval'],
    nativeWritebackKinds: [],
    nativeRpcOps: [],
    displayOnlyKinds: ['activity:needs_approval'],
    honestNotes: [
      'Detects waitingStepIndices and emits needs_approval activity, but v0.27.0 has no decideApproval RPC.',
      'Renders status handoff card with one-click in-app WebSessionPane to https://antigravity.google.com.'
    ]
  }),
  gemini: Object.freeze<ProviderRichCapability>({
    platformId: 'gemini',
    implementedInV027: true,
    supportsInAppWebSession: false,
    homeUrl: 'https://gemini.google.com/app',
    readableKinds: ['google_search'],
    nativeWritebackKinds: [],
    nativeRpcOps: [],
    displayOnlyKinds: ['google_search'],
    honestNotes: [
      'Stateless Gemini API emits read-only Google Search grounding metadata; no native interactive action write-back.'
    ]
  }),
  'gemini-web': Object.freeze<ProviderRichCapability>({
    platformId: 'gemini-web',
    implementedInV027: true,
    supportsInAppWebSession: true,
    homeUrl: 'https://gemini.google.com/app',
    readableKinds: [],
    nativeWritebackKinds: [],
    nativeRpcOps: [],
    displayOnlyKinds: [],
    honestNotes: [
      'geminiWebProtocol.ts reserves richWidgets[] but currently emits an empty array; no native interactive action write-back.',
      'Unsupported interactive widgets hand off cleanly to isolated WebSessionPane at https://gemini.google.com/app.'
    ]
  }),
  qwen: Object.freeze<ProviderRichCapability>({
    platformId: 'qwen',
    implementedInV027: true,
    supportsInAppWebSession: false,
    homeUrl: 'https://dashscope.console.aliyun.com',
    readableKinds: [],
    nativeWritebackKinds: [],
    nativeRpcOps: [],
    displayOnlyKinds: [],
    honestNotes: ['Stateless API Key adapter; plain text/markdown/attachments only.']
  }),
  doubao: Object.freeze<ProviderRichCapability>({
    platformId: 'doubao',
    implementedInV027: true,
    supportsInAppWebSession: false,
    homeUrl: 'https://ark.volcengine.com',
    readableKinds: [],
    nativeWritebackKinds: [],
    nativeRpcOps: [],
    displayOnlyKinds: [],
    honestNotes: ['Stateless API Key adapter; plain text/markdown/attachments only.']
  }),
  orca: Object.freeze<ProviderRichCapability>({
    platformId: 'orca',
    implementedInV027: true,
    supportsInAppWebSession: false,
    homeUrl: 'https://orca.dev/docs/bots',
    readableKinds: [],
    nativeWritebackKinds: [],
    nativeRpcOps: [],
    displayOnlyKinds: [],
    honestNotes: ['Local CLI adapter; OrcaAdapter explicitly documents no approval/interactive card support.']
  }),
  today: Object.freeze<ProviderRichCapability>({
    platformId: 'today',
    implementedInV027: true,
    supportsInAppWebSession: false,
    homeUrl: 'https://today.ai',
    readableKinds: [],
    nativeWritebackKinds: [],
    nativeRpcOps: [],
    displayOnlyKinds: [],
    honestNotes: ['Proactive polling adapter; plain text messages only.']
  })
})

export function getProviderRichCapability(platformId: RichMessagePlatformId): ProviderRichCapability {
  return PROVIDER_RICH_CAPABILITIES[platformId]
}

export function buildDefaultNativeFallback(
  platformId: RichMessagePlatformId,
  reason: string,
  overrideUrl?: string
): NativeWebFallback {
  const cap = getProviderRichCapability(platformId)
  const targetUrl =
    overrideUrl && isSafeActionUrl(overrideUrl, platformId) ? overrideUrl : cap.homeUrl
  return {
    url: targetUrl,
    label: cap.supportsInAppWebSession ? '在应用内打开原生会话' : '打开官方原生会话',
    openMode: cap.supportsInAppWebSession ? 'in_app_partition' : 'external_https',
    reason: sanitizeDisplayText(reason, 280)
  }
}

/** Loose input shape covering v0.27.0 `MuseOptionWidget` / `MuseRichWidget` / unknown raw cards. */
export interface LegacyWidgetInput {
  readonly kind: string
  readonly widgetId?: string
  readonly [key: string]: unknown
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/**
 * Maps a v0.27.0 legacy widget or unknown provider rich card into a strict,
 * versioned `RichMessageEnvelope`.
 */
export function mapLegacyWidgetToEnvelope(
  widget: LegacyWidgetInput,
  ctx: EnvelopeScopeContext
): RichMessageEnvelope {
  const nowMs = ctx.nowMs ?? Date.now()
  const cap = getProviderRichCapability(ctx.platformId)
  const widgetId = asString(widget.widgetId) ?? `${ctx.messageId}_${widget.kind || 'unknown'}`
  const envelopeId = `rm_${ctx.platformId}_${widgetId}`
  const nativeCardVersion =
    typeof widget['cardVersion'] === 'number'
      ? widget['cardVersion']
      : typeof widget['baseVersion'] === 'number'
        ? widget['baseVersion']
        : 1

  const baseEnvelope = {
    schemaVersion: RICH_MESSAGE_SCHEMA_VERSION,
    envelopeId,
    hubId: ctx.hubId,
    providerId: ctx.platformId,
    accountId: ctx.accountId,
    botId: ctx.botId,
    platformId: ctx.platformId,
    conversationId: ctx.conversationId,
    sessionId: ctx.sessionId,
    messageId: ctx.messageId,
    botIdentity: ctx.botIdentity,
    version: Math.max(1, Math.floor(nativeCardVersion)),
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    expiresAtMs: ctx.expiresAtMs,
    rawPayloadRef: {
      provider: ctx.platformId,
      nativeKind: sanitizeDisplayText(String(widget.kind ?? 'unknown'), 64) || 'unknown',
      nativeMessageId: ctx.messageId,
      nativeWidgetId: widgetId,
      nativeEntryId: asString(widget['entryId']),
      nativeCardVersion
    }
  } as const

  // 1. Option widget (Muse native option / Grok card / Grok widget)
  if (widget.kind === 'option') {
    const rawOptions = Array.isArray(widget['options']) ? widget['options'] : []
    const rawValues = Array.isArray(widget['optionValues']) ? widget['optionValues'] : []
    const options = rawOptions
      .map((label, idx) => {
        const cleanLabel = sanitizeDisplayText(String(label ?? ''), 200)
        if (!cleanLabel) return null
        const val = rawValues[idx] !== undefined ? sanitizeDisplayText(String(rawValues[idx]), 200) : cleanLabel
        return {
          optionId: val || `opt_${idx}`,
          label: cleanLabel,
          value: val || cleanLabel
        }
      })
      .filter((x): x is { optionId: string; label: string; value: string } => Boolean(x))

    const supportsNativeOption =
      ctx.platformId === 'meta-muse' || ctx.platformId === 'grok'
    const selectedText = asString(widget['selectedText'])

    if (options.length === 0) {
      return degradeToSafeFallbackEnvelope({
        ...baseEnvelope,
        state: 'active',
        nativeFallback: buildDefaultNativeFallback(ctx.platformId, '选项卡片缺少可用选项，请在原生会话查看。'),
        rawNativeKind: 'option',
        fallbackReason: '选项卡片结构不完整，已安全降级。'
      })
    }

    const widgetSource = asString(widget['widgetSource'])
    const nativeRpcOp =
      ctx.platformId === 'meta-muse'
        ? 'widgets.state.set'
        : ctx.platformId === 'grok'
          ? widgetSource === 'grok-card'
            ? 'answerMessagingCard'
            : 'respondWidget'
          : undefined

    return {
      ...baseEnvelope,
      state: selectedText ? 'responded' : 'active',
      selectedSummary: selectedText ? sanitizeDisplayText(selectedText, 200) : undefined,
      nativeFallback: buildDefaultNativeFallback(
        ctx.platformId,
        supportsNativeOption
          ? '如需查看原生上下文，可一键打开官方会话。'
          : `${ctx.platformId} 当前无原生选项回传 API，为避免伪造纯文本回复，请前往官方原生会话操作。`
      ),
      ...(!supportsNativeOption
        ? {
            fallbackMode: 'safe_card_with_native_link' as const,
            fallbackReason: '该平台未暴露原生选项回传接口，仅展示选项并保留原生会话入口。'
          }
        : {}),
      component: {
        kind: 'choice_single',
        title: asString(widget['title']) ? sanitizeDisplayText(asString(widget['title'])!, 200) : undefined,
        dispatchMode: supportsNativeOption ? 'native_rpc' : 'native_web_handoff',
        nativeRpcOp,
        options,
        allowCustomInput: Boolean(asString(widget['customInputPlaceholder'])),
        customInputPlaceholder: asString(widget['customInputPlaceholder'])
          ? sanitizeDisplayText(asString(widget['customInputPlaceholder'])!, 120)
          : undefined,
        selectedText: selectedText ? sanitizeDisplayText(selectedText, 200) : undefined
      }
    }
  }

  // 2. Grok structured form / secret request / messaging card form
  if (widget.kind === 'grok_form') {
    const rawFields = Array.isArray(widget['fields']) ? widget['fields'] : []
    const fields = rawFields
      .map((f, idx) => {
        const fo = asRecord(f)
        if (!fo) return null
        const fieldId = asString(fo['id']) ?? `field_${idx}`
        const label = sanitizeDisplayText(asString(fo['label']) ?? fieldId, 160)
        const isSecret = Boolean(fo['secret'] || fo['type'] === 'password' || fo['type'] === 'secret')
        const rawOpts = Array.isArray(fo['options']) ? fo['options'] : []
        const options = rawOpts
          .map((o) => {
            const oo = asRecord(o)
            const id = asString(oo?.['id'])
            const optLabel = asString(oo?.['label']) ?? id
            return id && optLabel ? { id, label: sanitizeDisplayText(optLabel, 160) } : null
          })
          .filter((x): x is { id: string; label: string } => Boolean(x))
        const fieldType: 'text' | 'textarea' | 'select' | 'secret' =
          options.length > 0
            ? 'select'
            : isSecret
              ? 'secret'
              : fo['type'] === 'textarea'
                ? 'textarea'
                : 'text'
        return {
          fieldId,
          label,
          fieldType,
          required: Boolean(fo['required']),
          placeholder: asString(fo['placeholder'])
            ? sanitizeDisplayText(asString(fo['placeholder'])!, 160)
            : undefined,
          secret: isSecret,
          ...(options.length > 0 ? { options } : {})
        }
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x))

    const rawFormKind = asString(widget['formKind']) ?? 'user-form'
    const formKind: 'user_form' | 'secret_request' | 'messaging_card' =
      rawFormKind === 'secret-request'
        ? 'secret_request'
        : rawFormKind === 'messaging-card'
          ? 'messaging_card'
          : 'user_form'
    const isGrok = ctx.platformId === 'grok'
    const hasSecret = formKind === 'secret_request' || fields.some((f) => f.secret)
    const submitted = Boolean(widget['submitted'])

    return {
      ...baseEnvelope,
      state: submitted ? 'responded' : 'active',
      selectedSummary: submitted ? '已提交' : undefined,
      nativeFallback: buildDefaultNativeFallback(
        ctx.platformId,
        isGrok ? '亦可在 Grok Bot 原生页面查看表单状态。' : '当前平台不支持原生表单回传，请打开官方原生会话填写。'
      ),
      component: {
        kind: 'form',
        formId: asString(widget['entryId']) ?? widgetId,
        formKind,
        title: sanitizeDisplayText(asString(widget['title']) ?? '结构化表单', 200),
        subtitle: asString(widget['subtitle'])
          ? sanitizeDisplayText(asString(widget['subtitle'])!, 320)
          : undefined,
        dispatchMode: isGrok ? 'native_rpc' : 'native_web_handoff',
        nativeRpcOp: isGrok
          ? formKind === 'messaging_card'
            ? 'answerMessagingCard'
            : formKind === 'secret_request'
              ? 'submitSecret'
              : 'submitUserForm'
          : undefined,
        fields: fields.length > 0 ? fields : [{ fieldId: 'value', label: '输入值', fieldType: 'text', required: true }],
        supportsSaveToVault: formKind === 'user_form' && hasSecret,
        riskLevel: hasSecret ? 'secret_credential' : 'elevated',
        requiresConfirmation: hasSecret
      }
    }
  }

  // 3. Session interactive card (Cloud Browser / Cloud Computer / Secure Vault)
  if (widget.kind === 'session_card') {
    const rawType = asString(widget['cardType'])
    const cardType: 'browser' | 'computer' | 'vault' =
      rawType === 'vault' ? 'vault' : rawType === 'computer' ? 'computer' : 'browser'
    const rawUrl = asString(widget['url'])
    const title = sanitizeDisplayText(asString(widget['title']) ?? '隔离会话卡片', 200)
    return {
      ...baseEnvelope,
      state: 'active',
      nativeFallback: buildDefaultNativeFallback(
        ctx.platformId,
        cardType === 'vault'
          ? '涉及敏感凭据填写，必须在隔离安全分区会话内完成。'
          : '云端浏览器/电脑实时画面需在隔离视图中操作。',
        rawUrl
      ),
      component: {
        kind: 'session_handoff',
        cardType,
        title,
        subtitle: asString(widget['subtitle'])
          ? sanitizeDisplayText(asString(widget['subtitle'])!, 300)
          : undefined,
        statusLabel: asString(widget['status'])
          ? sanitizeDisplayText(asString(widget['status'])!, 60)
          : undefined,
        taskId: asString(widget['taskId']),
        previewSha256: asString(widget['previewSha256']),
        dispatchMode: 'native_web_handoff',
        actionLabel: sanitizeDisplayText(
          asString(widget['actionLabel']) ??
            (cardType === 'vault' ? '在隔离视图填写安全卡片' : '在隔离视图中操作'),
          120
        )
      }
    }
  }

  // 4. Muse image_options (honest multi-select / single-select metadata, handoff until native RPC verified)
  if (widget.kind === 'image_options') {
    const rawImages = Array.isArray(widget['images']) ? widget['images'] : []
    const options = rawImages
      .slice(0, 12)
      .map((img, idx) => {
        const io = asRecord(img)
        const path = asString(io?.['path']) ?? `image_${idx + 1}`
        const name = sanitizeDisplayText(path.split('/').pop() || path, 120)
        return {
          optionId: asString(io?.['imageId']) ?? path,
          label: name
        }
      })

    if (options.length > 0) {
      const multi = Boolean(widget['multiSelect'])
      const reason = '图片选择卡片当前仅保留元信息展示；上游原生选中 RPC 未完全核实前不伪造文本回传，请一键前往原生会话选择。'
      return {
        ...baseEnvelope,
        state: 'active',
        nativeFallback: buildDefaultNativeFallback(ctx.platformId, reason),
        fallbackMode: 'safe_card_with_native_link',
        fallbackReason: reason,
        component: multi
          ? {
              kind: 'choice_multi',
              title: '图像候选（多选 · 原生页操作）',
              dispatchMode: 'native_web_handoff',
              options
            }
          : {
              kind: 'choice_single',
              title: '图像候选（单选 · 原生页操作）',
              dispatchMode: 'native_web_handoff',
              options
            }
      }
    }
  }

  // 5. Text with action buttons (Hark native OAuth connect vs read-only buttons)
  if (widget.kind === 'text_with_button') {
    const rawButtons = Array.isArray(widget['buttons']) ? widget['buttons'] : []
    const buttons = rawButtons.slice(0, 8).map((b, idx) => {
      const bo = asRecord(b) ?? {}
      const label = sanitizeDisplayText(asString(bo['label']) ?? `Action ${idx + 1}`, 120)
      const command = asString(bo['command'])
      const rawUrl = asString(bo['url'])
      const safeUrl = rawUrl && isSafeActionUrl(rawUrl, ctx.platformId) ? rawUrl : undefined
      const isHarkConnect = ctx.platformId === 'hark' && Boolean(command?.startsWith('hark:connect:'))
      return {
        actionId: `btn_${idx}`,
        label,
        style: isHarkConnect ? ('primary' as const) : ('secondary' as const),
        dispatchMode: isHarkConnect ? ('native_oauth_link' as const) : ('native_web_handoff' as const),
        nativeRpcOp: isHarkConnect ? 'POST /connectors/link-sessions' : undefined,
        externalUrl: safeUrl,
        commandRef: isHarkConnect ? command : undefined,
        riskLevel: isHarkConnect ? ('external_side_effect' as const) : ('safe' as const),
        requiresConfirmation: isHarkConnect,
        confirmationPrompt: isHarkConnect ? `即将跳转到官方授权页连接 ${label}，确认继续？` : undefined
      }
    })

    if (buttons.length > 0) {
      return {
        ...baseEnvelope,
        state: 'active',
        nativeFallback: buildDefaultNativeFallback(
          ctx.platformId,
          '无原生 RPC 的按钮不自动拼接为聊天纯文本，请在官方原生会话中操作。'
        ),
        component: {
          kind: 'action_buttons',
          body: asString(widget['text']) ? sanitizeDisplayText(asString(widget['text'])!, 1200) : undefined,
          buttons
        }
      }
    }
  }

  // 6. Read-only structured artifacts (shopping, maps, slides, markdown, html, google_search, hotels, lists)
  if (
    widget.kind === 'shopping_results' ||
    widget.kind === 'shopping_results_v2' ||
    widget.kind === 'shopping_cart' ||
    widget.kind === 'marketplace_map' ||
    widget.kind === 'local_map' ||
    widget.kind === 'hotel_results' ||
    widget.kind === 'slides' ||
    widget.kind === 'markdown' ||
    widget.kind === 'html' ||
    widget.kind === 'google_search' ||
    widget.kind === 'generic_list'
  ) {
    const artifactKind =
      widget.kind === 'slides'
        ? 'slides'
        : widget.kind === 'markdown'
          ? 'markdown_doc'
          : widget.kind === 'google_search'
            ? 'search_grounding'
            : widget.kind === 'shopping_results' ||
                widget.kind === 'shopping_results_v2' ||
                widget.kind === 'shopping_cart'
              ? 'shopping_readonly'
              : widget.kind === 'local_map' || widget.kind === 'marketplace_map'
                ? 'map_readonly'
                : widget.kind === 'hotel_results'
                  ? 'hotel_readonly'
                  : widget.kind === 'generic_list'
                    ? 'generic_list'
                    : 'code_or_file'

    const rawTitle =
      asString(widget['title']) ??
      asString(widget['label']) ??
      (artifactKind === 'search_grounding'
        ? 'Google Search 溯源卡片'
        : artifactKind === 'shopping_readonly'
          ? '商品结果（只读）'
          : artifactKind === 'map_readonly'
            ? '地图与地点（只读）'
            : artifactKind === 'hotel_readonly'
              ? '酒店推荐（只读）'
              : widget.kind === 'html'
                ? 'HTML 可视化产物（安全摘要）'
                : '结构化卡片')

    // Never execute or embed raw HTML/scripts in unified envelope!
    const rawSummarySource =
      asString(widget['markdown']) ??
      asString(widget['html']) ??
      asString(widget['slug']) ??
      ''

    const items: Array<{ itemId: string; title: string; subtitle?: string; url?: string }> = []
    const candidateArrays = ['products', 'items', 'places', 'listings', 'hotels'] as const
    for (const key of candidateArrays) {
      const arr = widget[key]
      if (!Array.isArray(arr)) continue
      arr.slice(0, 12).forEach((entry, idx) => {
        const eo = asRecord(entry)
        if (!eo) return
        const t = sanitizeDisplayText(asString(eo['name']) ?? asString(eo['title']) ?? `Item ${idx + 1}`, 160)
        const subParts = [asString(eo['price']), asString(eo['retailer']), asString(eo['subtitle']), asString(eo['location'])]
          .filter(Boolean)
          .map((s) => sanitizeDisplayText(s!, 80))
        const u = asString(eo['url'])
        items.push({
          itemId: asString(eo['id']) ?? `${key}_${idx}`,
          title: t,
          subtitle: subParts.length ? subParts.join(' · ') : undefined,
          url: u && isSafeActionUrl(u, ctx.platformId) ? u : undefined
        })
      })
    }

    return {
      ...baseEnvelope,
      state: 'active',
      nativeFallback: buildDefaultNativeFallback(
        ctx.platformId,
        '此卡片为只读/安全摘要展示（已拦截原始脚本执行）；如需原生交互请一键打开官方会话。'
      ),
      component: {
        kind: 'artifact_card',
        artifactKind,
        title: sanitizeDisplayText(rawTitle, 180),
        summary: rawSummarySource ? sanitizeDisplayText(rawSummarySource, 400) : undefined,
        dispatchMode: 'display_only',
        readOnlyNotice:
          artifactKind === 'shopping_readonly'
            ? '只读展示 — 结账与支付请前往官方原生会话'
            : widget.kind === 'html' || widget.kind === 'google_search'
              ? '已按安全策略剥离原始 HTML/脚本；仅保留纯文本摘要与受控链接'
              : '只读结构化卡片',
        ...(items.length > 0 ? { items } : {}),
        documentPath: asString(widget['path']),
        downloadable: Boolean(widget['downloadable'])
      }
    }
  }

  // 7. Unknown / unsupported provider widget -> Safe Degradation with native link
  return degradeToSafeFallbackEnvelope({
    ...baseEnvelope,
    state: 'active',
    nativeFallback: buildDefaultNativeFallback(
      ctx.platformId,
      cap.implementedInV027
        ? `当前版本未支持 ${ctx.platformId} 的「${String(widget.kind)}」交互组件，已安全降级。`
        : `${ctx.platformId} 尚未接入原生适配器，请使用官方客户端查看。`
    ),
    rawNativeKind: String(widget.kind || 'unknown'),
    rawTitle: asString(widget['title']) ?? asString(widget['label']),
    fallbackReason: `未知或未授权交互类型「${sanitizeDisplayText(String(widget.kind || 'unknown'), 64)}」，已拦截执行并保留一键打开原生会话。`
  })
}

const APPROVAL_NATIVE_PLATFORMS: ReadonlySet<RichMessagePlatformId> = new Set<RichMessagePlatformId>([
  'meta-muse',
  'grok',
  'ds-bot',
  'hermes',
  'cue'
])

/**
 * Maps a `MuseApproval` (reused across Meta Muse, Grok, DS-Bot, Hermes, Cue,
 * and Antigravity web-only handoffs) into a unified `RichMessageEnvelope`.
 */
export function mapApprovalToEnvelope(
  approval: MuseApproval,
  ctx: EnvelopeScopeContext
): RichMessageEnvelope {
  const nowMs = ctx.nowMs ?? Date.now()
  const meta = extractApprovalMetadata(approval)
  const resolvedOpts = resolveApprovalOptions(approval)
  const supportsNative = APPROVAL_NATIVE_PLATFORMS.has(ctx.platformId)
  const rawObj = asRecord(approval.raw)
  const revRaw = rawObj?.['message_revision']
  const version = typeof revRaw === 'number' && revRaw >= 1 ? Math.floor(revRaw) : 1

  const facts: Array<{ key: string; value: string }> = []
  if (meta.filename) facts.push({ key: '文件', value: sanitizeDisplayText(meta.filename, 200) })
  if (approval.host) {
    facts.push({
      key: '目标',
      value: sanitizeDisplayText(`${meta.scheme ?? 'https'}://${approval.host}${meta.path ?? ''}`, 240)
    })
  }
  if (meta.method) facts.push({ key: '方法', value: sanitizeDisplayText(meta.method, 40) })
  if (meta.serviceName) facts.push({ key: '服务', value: sanitizeDisplayText(meta.serviceName, 120) })

  const options: RichApprovalOption[] = resolvedOpts.map((opt, idx) => {
    const isAlways = opt.kind === 'allow_always' || opt.kind === 'deny_always'
    const safeUrl =
      opt.opensUrl && isSafeActionUrl(opt.opensUrl, ctx.platformId) ? opt.opensUrl : undefined
    const label = sanitizeDisplayText(
      opt.label ??
        (opt.kind === 'allow_once'
          ? '仅本次允许'
          : opt.kind === 'allow_session'
            ? '本次任务允许'
            : opt.kind === 'allow_always'
              ? '始终允许'
              : opt.kind === 'deny_always'
                ? '始终拒绝'
                : '拒绝'),
      120
    )
    return {
      optionId: `${opt.kind}:${opt.scope ?? idx}`,
      decision: opt.kind,
      label,
      scope: opt.scope,
      opensUrl: safeUrl,
      riskLevel: isAlways ? 'external_side_effect' : opt.kind === 'deny' ? 'safe' : 'elevated',
      requiresConfirmation: isAlways
    }
  })

  const statusLower = String(approval.status || 'pending').toLowerCase()
  const state: RichMessageEnvelope['state'] =
    statusLower === 'timed_out' || statusLower === 'expired'
      ? 'expired'
      : statusLower === 'approved' || statusLower === 'denied' || statusLower === 'resolved'
        ? 'responded'
        : 'active'

  return {
    schemaVersion: RICH_MESSAGE_SCHEMA_VERSION,
    envelopeId: `rm_approval_${ctx.platformId}_${approval.id}`,
    hubId: ctx.hubId,
    providerId: ctx.platformId,
    accountId: ctx.accountId,
    botId: ctx.botId,
    platformId: ctx.platformId,
    conversationId: ctx.conversationId,
    sessionId: ctx.sessionId,
    messageId: ctx.messageId,
    botIdentity: ctx.botIdentity,
    version,
    state,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    expiresAtMs: ctx.expiresAtMs,
    rawPayloadRef: {
      provider: ctx.platformId,
      nativeKind: 'approval',
      nativeMessageId: ctx.messageId,
      nativeApprovalId: approval.id,
      nativeCardVersion: version
    },
    nativeFallback: buildDefaultNativeFallback(
      ctx.platformId,
      supportsNative
        ? '亦可在官方原生页面核对审批详情。'
        : `${ctx.platformId} 当前无原生审批回传接口，请点击打开官方原生会话完成确认。`
    ),
    ...(!supportsNative
      ? {
          fallbackMode: 'safe_card_with_native_link' as const,
          fallbackReason: `${ctx.platformId} 未提供原生审批写回 RPC，需在官方网页确认。`
        }
      : {}),
    component: {
      kind: 'approval',
      approvalId: approval.id,
      title: sanitizeDisplayText(approval.title, 240),
      description: approval.detail || approval.reason
        ? sanitizeDisplayText(approval.detail ?? approval.reason ?? '', 600)
        : undefined,
      host: approval.host ? sanitizeDisplayText(approval.host, 200) : undefined,
      serviceName: meta.serviceName ? sanitizeDisplayText(meta.serviceName, 120) : undefined,
      approvalType: approval.approvalType,
      facts: facts.length > 0 ? facts : undefined,
      dispatchMode: supportsNative ? 'native_rpc' : 'native_web_handoff',
      nativeRpcOp: supportsNative
        ? ctx.platformId === 'meta-muse'
          ? 'egress.approval.decide'
          : ctx.platformId === 'cue'
            ? 'approve'
            : 'decideApproval'
        : undefined,
      options
    }
  }
}

/** Minimal DS-Bot `request_secret` input shape aligned with `src/shared/ipc.ts`. */
export interface DsBotSecretInput {
  readonly id: string
  readonly name: string
  readonly botName: string
  readonly purpose?: string
  readonly kind: 'fill' | 'allow'
  readonly delivery: 'vault' | 'ref' | 'file'
  readonly status: 'pending' | 'filled' | 'allowed' | 'canceled' | 'expired'
  readonly readOnly?: boolean
}

export function mapDsBotSecretRequestToEnvelope(
  secretReq: DsBotSecretInput,
  ctx: EnvelopeScopeContext
): RichMessageEnvelope {
  const nowMs = ctx.nowMs ?? Date.now()
  const state: RichMessageEnvelope['state'] =
    secretReq.status === 'expired'
      ? 'expired'
      : secretReq.status === 'filled' || secretReq.status === 'allowed' || secretReq.status === 'canceled'
        ? 'responded'
        : secretReq.readOnly
          ? 'disabled'
          : 'active'

  const baseEnvelope = {
    schemaVersion: RICH_MESSAGE_SCHEMA_VERSION,
    envelopeId: `rm_dsbot_secret_${secretReq.id}`,
    hubId: ctx.hubId,
    providerId: 'ds-bot' as const,
    accountId: ctx.accountId,
    botId: ctx.botId,
    platformId: 'ds-bot' as const,
    conversationId: ctx.conversationId,
    sessionId: ctx.sessionId,
    messageId: ctx.messageId,
    botIdentity: ctx.botIdentity,
    version: 1,
    state,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    expiresAtMs: ctx.expiresAtMs,
    rawPayloadRef: {
      provider: 'ds-bot' as const,
      nativeKind: `request_secret:${secretReq.kind}`,
      nativeMessageId: ctx.messageId,
      nativeWidgetId: secretReq.id
    },
    nativeFallback: buildDefaultNativeFallback(
      'ds-bot',
      secretReq.readOnly
        ? '当前窗口为只读模式，请在 DS Bot 原生客户端处理密钥请求。'
        : '密钥值仅经安全通道下发，不在跨端同步日志中明文留存。'
    )
  }

  // Matches DsBotSecretCard.tsx:96-102: `kind === 'allow'` authorizes an already-saved secret
  // via `dsBotSecrets.allow` / `dsBotSecrets.cancel` without prompting for a new password value.
  if (secretReq.kind === 'allow') {
    const cleanBot = sanitizeDisplayText(secretReq.botName, 120)
    const cleanName = sanitizeDisplayText(secretReq.name, 120)
    return {
      ...baseEnvelope,
      ...(secretReq.readOnly
        ? {
            fallbackMode: 'safe_card_with_native_link' as const,
            fallbackReason: '当前窗口为只读模式，请前往 DS Bot 原生客户端完成密钥使用授权。'
          }
        : {}),
      component: {
        kind: 'approval',
        approvalId: secretReq.id,
        title: `允许 ${cleanBot} 使用密钥 ${cleanName}？`,
        description: secretReq.purpose ? sanitizeDisplayText(secretReq.purpose, 320) : undefined,
        serviceName: cleanBot,
        approvalType: 'dsbot_secret_allow',
        facts: [
          { key: '密钥名称', value: cleanName },
          { key: '投递方式', value: secretReq.delivery }
        ],
        dispatchMode: secretReq.readOnly ? 'native_web_handoff' : 'native_rpc',
        nativeRpcOp: secretReq.readOnly ? undefined : 'dsBotSecrets.allow',
        options: [
          {
            optionId: 'allow',
            decision: 'allow_once',
            label: '允许使用',
            riskLevel: 'secret_credential',
            requiresConfirmation: true
          },
          {
            optionId: 'cancel',
            decision: 'deny',
            label: '取消',
            riskLevel: 'safe',
            requiresConfirmation: false
          }
        ]
      }
    }
  }

  return {
    ...baseEnvelope,
    component: {
      kind: 'form',
      formId: secretReq.id,
      formKind: 'dsbot_secret',
      title: sanitizeDisplayText(`${secretReq.botName} 请求密钥 ${secretReq.name}`, 200),
      subtitle: secretReq.purpose ? sanitizeDisplayText(secretReq.purpose, 320) : undefined,
      dispatchMode: secretReq.readOnly ? 'native_web_handoff' : 'native_rpc',
      nativeRpcOp: secretReq.readOnly ? undefined : 'dsBotSecrets.fill',
      fields: [
        {
          fieldId: secretReq.name,
          label: sanitizeDisplayText(secretReq.name, 120),
          fieldType: 'secret',
          required: true,
          secret: true,
          placeholder: `输入 ${sanitizeDisplayText(secretReq.name, 64)}（绝不回显）`
        }
      ],
      supportsSaveToVault: secretReq.delivery === 'vault',
      riskLevel: 'secret_credential',
      requiresConfirmation: true,
      submitLabel: secretReq.delivery === 'ref' ? '单次提供' : '安全保存'
    }
  }
}
