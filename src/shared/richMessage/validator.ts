/**
 * Strict schema, allowlist, URL, anti-XSS/script, and scope validator
 * for RichMessageEnvelope and InteractiveActionRequest.
 *
 * Security invariants:
 * - Blocks arbitrary HTML tags (<script>, <iframe>, <object>, <embed>, inline event handlers).
 * - Blocks unsafe URL schemes (javascript:, vbscript:, data:, file:, blob:, ftp:).
 * - Allows only https:// URLs (plus http://127.0.0.1 or http://localhost exclusively for local gateways).
 * - Never crashes on unknown/malformed components: provides safe degradation to
 *   `fallbackMode: 'safe_card_with_native_link'` preserving `rawPayloadRef` and native URL.
 */

import {
  RICH_MESSAGE_SCHEMA_VERSION,
  type InteractiveActionRequest,
  type NativeWebFallback,
  type RichActionErrorCode,
  type RichComponent,
  type RichComponentKind,
  type RichMessageEnvelope,
  type RichMessagePlatformId
} from './types'

export const ALLOWED_COMPONENT_KINDS: ReadonlySet<RichComponentKind> = new Set<RichComponentKind>([
  'choice_single',
  'choice_multi',
  'action_buttons',
  'approval',
  'form',
  'artifact_card',
  'session_handoff',
  'unknown'
])

const LOCAL_GATEWAY_PLATFORMS: ReadonlySet<RichMessagePlatformId> = new Set<RichMessagePlatformId>([
  'hermes',
  'ds-bot'
])

const MAX_TEXT_LENGTH = 4000
const MAX_OPTIONS = 24
const MAX_FIELDS = 24
const MAX_ITEMS = 40

/** Detects executable scripts, dangerous HTML/SVG/XHTML embeds, srcdoc, and inline JS handlers. */
const UNSAFE_MARKUP_RE =
  /<\s*(?:script|iframe|object|embed|applet|meta|base|link|svg|style)\b|javascript\s*:|vbscript\s*:|data\s*:\s*(?:text\/html|image\/svg\+xml|application\/xhtml\+xml)|\bsrcdoc\s*=|\bon[a-z]{2,20}\s*=|\b(?:eval|Function)\s*\(/i

export interface ValidationIssue {
  readonly code: RichActionErrorCode
  readonly path: string
  readonly message: string
}

export interface ValidationResult {
  readonly ok: boolean
  readonly issues: readonly ValidationIssue[]
}

export function containsUnsafeMarkupOrScript(value: string): boolean {
  return UNSAFE_MARKUP_RE.test(value)
}

/**
 * Validates that a URL is safe to open as a native session link or button target.
 * Allows https:// everywhere, and http://127.0.0.1 / http://localhost only for local gateways.
 */
export function isSafeActionUrl(url: string, platformId?: RichMessagePlatformId): boolean {
  const trimmed = url.trim()
  if (!trimmed || trimmed.length > 2048) return false
  if (containsUnsafeMarkupOrScript(trimmed)) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol === 'https:') {
    return Boolean(parsed.hostname)
  }
  if (
    parsed.protocol === 'http:' &&
    platformId &&
    LOCAL_GATEWAY_PLATFORMS.has(platformId) &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
  ) {
    return true
  }
  return false
}

/** Strips unsafe HTML tags/attributes into bounded plain text for read-only summary previews. */
export function sanitizeDisplayText(input: string, maxLength = 320): string {
  const stripped = input
    .replace(/<\s*script\b[^>]*>[\s\S]*?<\s*\/\s*script\s*>/gi, '')
    .replace(/<\s*style\b[^>]*>[\s\S]*?<\s*\/\s*style\s*>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/javascript\s*:/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (stripped.length <= maxLength) return stripped
  return `${stripped.slice(0, maxLength - 1)}…`
}

function checkSafeString(
  issues: ValidationIssue[],
  path: string,
  value: unknown,
  required: boolean,
  maxLength = MAX_TEXT_LENGTH
): void {
  if (value === undefined || value === null) {
    if (required) {
      issues.push({ code: 'INVALID_SCHEMA', path, message: `Missing required string at ${path}` })
    }
    return
  }
  if (typeof value !== 'string') {
    issues.push({ code: 'INVALID_SCHEMA', path, message: `Expected string at ${path}` })
    return
  }
  if (required && !value.trim()) {
    issues.push({ code: 'INVALID_SCHEMA', path, message: `Empty string at ${path}` })
    return
  }
  if (value.length > maxLength) {
    issues.push({ code: 'INVALID_SCHEMA', path, message: `String exceeds ${maxLength} chars at ${path}` })
    return
  }
  if (containsUnsafeMarkupOrScript(value)) {
    issues.push({
      code: 'UNSAFE_CONTENT_BLOCKED',
      path,
      message: `Unsafe script/HTML content blocked at ${path}`
    })
  }
}

export function validateNativeFallback(
  fallback: NativeWebFallback,
  platformId: RichMessagePlatformId
): ValidationResult {
  const issues: ValidationIssue[] = []
  checkSafeString(issues, 'nativeFallback.label', fallback.label, true, 160)
  checkSafeString(issues, 'nativeFallback.reason', fallback.reason, true, 400)
  if (!isSafeActionUrl(fallback.url, platformId)) {
    issues.push({
      code: 'UNSAFE_CONTENT_BLOCKED',
      path: 'nativeFallback.url',
      message: `Disallowed or unsafe fallback URL scheme: ${fallback.url}`
    })
  }
  return { ok: issues.length === 0, issues }
}

export function validateRichComponent(
  component: RichComponent,
  platformId: RichMessagePlatformId
): ValidationResult {
  const issues: ValidationIssue[] = []
  if (!component || typeof component !== 'object' || !ALLOWED_COMPONENT_KINDS.has(component.kind)) {
    issues.push({
      code: 'UNKNOWN_COMPONENT_FALLBACK',
      path: 'component.kind',
      message: 'Component kind is not on allowlist'
    })
    return { ok: false, issues }
  }

  switch (component.kind) {
    case 'choice_single': {
      checkSafeString(issues, 'component.title', component.title, false, 240)
      checkSafeString(issues, 'component.prompt', component.prompt, false, 800)
      checkSafeString(issues, 'component.customInputPlaceholder', component.customInputPlaceholder, false, 160)
      checkSafeString(issues, 'component.selectedText', component.selectedText, false, 800)
      if (!Array.isArray(component.options) || component.options.length === 0 || component.options.length > MAX_OPTIONS) {
        issues.push({ code: 'INVALID_SCHEMA', path: 'component.options', message: 'choice_single requires 1..24 options' })
      } else {
        component.options.forEach((opt, i) => {
          checkSafeString(issues, `component.options[${i}].optionId`, opt.optionId, true, 128)
          checkSafeString(issues, `component.options[${i}].label`, opt.label, true, 240)
          checkSafeString(issues, `component.options[${i}].value`, opt.value, false, 240)
          checkSafeString(issues, `component.options[${i}].description`, opt.description, false, 400)
          if (opt.imageUrl && !isSafeActionUrl(opt.imageUrl, platformId)) {
            issues.push({
              code: 'UNSAFE_CONTENT_BLOCKED',
              path: `component.options[${i}].imageUrl`,
              message: 'Disallowed image URL'
            })
          }
        })
      }
      break
    }
    case 'choice_multi': {
      checkSafeString(issues, 'component.title', component.title, false, 240)
      checkSafeString(issues, 'component.prompt', component.prompt, false, 800)
      if (component.selectedOptionIds) {
        component.selectedOptionIds.forEach((id, i) => {
          checkSafeString(issues, `component.selectedOptionIds[${i}]`, id, true, 128)
        })
      }
      if (!Array.isArray(component.options) || component.options.length === 0 || component.options.length > MAX_OPTIONS) {
        issues.push({ code: 'INVALID_SCHEMA', path: 'component.options', message: 'choice_multi requires 1..24 options' })
      } else {
        component.options.forEach((opt, i) => {
          checkSafeString(issues, `component.options[${i}].optionId`, opt.optionId, true, 128)
          checkSafeString(issues, `component.options[${i}].label`, opt.label, true, 240)
          checkSafeString(issues, `component.options[${i}].value`, opt.value, false, 240)
          checkSafeString(issues, `component.options[${i}].description`, opt.description, false, 400)
          if (opt.imageUrl && !isSafeActionUrl(opt.imageUrl, platformId)) {
            issues.push({
              code: 'UNSAFE_CONTENT_BLOCKED',
              path: `component.options[${i}].imageUrl`,
              message: 'Disallowed image URL'
            })
          }
        })
      }
      break
    }
    case 'action_buttons': {
      checkSafeString(issues, 'component.title', component.title, false, 240)
      checkSafeString(issues, 'component.body', component.body, false, 1600)
      if (!Array.isArray(component.buttons) || component.buttons.length === 0 || component.buttons.length > MAX_OPTIONS) {
        issues.push({ code: 'INVALID_SCHEMA', path: 'component.buttons', message: 'action_buttons requires 1..24 buttons' })
      } else {
        component.buttons.forEach((btn, i) => {
          checkSafeString(issues, `component.buttons[${i}].actionId`, btn.actionId, true, 128)
          checkSafeString(issues, `component.buttons[${i}].label`, btn.label, true, 160)
          checkSafeString(issues, `component.buttons[${i}].confirmationPrompt`, btn.confirmationPrompt, false, 400)
          if (btn.externalUrl && !isSafeActionUrl(btn.externalUrl, platformId)) {
            issues.push({
              code: 'UNSAFE_CONTENT_BLOCKED',
              path: `component.buttons[${i}].externalUrl`,
              message: 'Disallowed external button URL'
            })
          }
        })
      }
      break
    }
    case 'approval': {
      checkSafeString(issues, 'component.approvalId', component.approvalId, true, 160)
      checkSafeString(issues, 'component.title', component.title, true, 320)
      checkSafeString(issues, 'component.description', component.description, false, 1600)
      checkSafeString(issues, 'component.host', component.host, false, 255)
      if (!Array.isArray(component.options) || component.options.length === 0 || component.options.length > MAX_OPTIONS) {
        issues.push({ code: 'INVALID_SCHEMA', path: 'component.options', message: 'approval requires 1..24 options' })
      } else {
        component.options.forEach((opt, i) => {
          checkSafeString(issues, `component.options[${i}].optionId`, opt.optionId, true, 128)
          checkSafeString(issues, `component.options[${i}].label`, opt.label, true, 240)
          if (opt.opensUrl && !isSafeActionUrl(opt.opensUrl, platformId)) {
            issues.push({
              code: 'UNSAFE_CONTENT_BLOCKED',
              path: `component.options[${i}].opensUrl`,
              message: 'Disallowed approval opensUrl'
            })
          }
        })
      }
      if (component.facts) {
        component.facts.forEach((fact, i) => {
          checkSafeString(issues, `component.facts[${i}].key`, fact.key, true, 80)
          checkSafeString(issues, `component.facts[${i}].value`, fact.value, true, 600)
        })
      }
      break
    }
    case 'form': {
      checkSafeString(issues, 'component.formId', component.formId, true, 160)
      checkSafeString(issues, 'component.title', component.title, true, 240)
      checkSafeString(issues, 'component.subtitle', component.subtitle, false, 600)
      checkSafeString(issues, 'component.submitLabel', component.submitLabel, false, 120)
      if (!Array.isArray(component.fields) || component.fields.length === 0 || component.fields.length > MAX_FIELDS) {
        issues.push({ code: 'INVALID_SCHEMA', path: 'component.fields', message: 'form requires 1..24 fields' })
      } else {
        component.fields.forEach((field, i) => {
          checkSafeString(issues, `component.fields[${i}].fieldId`, field.fieldId, true, 128)
          checkSafeString(issues, `component.fields[${i}].label`, field.label, true, 240)
          checkSafeString(issues, `component.fields[${i}].placeholder`, field.placeholder, false, 240)
          if (Array.isArray(field.options)) {
            for (let optIdx = 0; optIdx < field.options.length; optIdx += 1) {
              const opt = field.options[optIdx]
              if (!opt) continue
              checkSafeString(issues, `component.fields[${i}].options[${optIdx}].id`, opt.id, true, 128)
              checkSafeString(issues, `component.fields[${i}].options[${optIdx}].label`, opt.label, true, 240)
            }
          }
        })
      }
      break
    }
    case 'artifact_card': {
      checkSafeString(issues, 'component.title', component.title, true, 240)
      checkSafeString(issues, 'component.summary', component.summary, false, 2000)
      checkSafeString(issues, 'component.readOnlyNotice', component.readOnlyNotice, false, 300)
      if (component.items) {
        if (component.items.length > MAX_ITEMS) {
          issues.push({ code: 'INVALID_SCHEMA', path: 'component.items', message: 'Too many artifact items' })
        }
        component.items.forEach((item, i) => {
          checkSafeString(issues, `component.items[${i}].title`, item.title, true, 240)
          checkSafeString(issues, `component.items[${i}].subtitle`, item.subtitle, false, 400)
          if (item.url && !isSafeActionUrl(item.url, platformId)) {
            issues.push({
              code: 'UNSAFE_CONTENT_BLOCKED',
              path: `component.items[${i}].url`,
              message: 'Disallowed artifact item URL'
            })
          }
        })
      }
      break
    }
    case 'session_handoff': {
      checkSafeString(issues, 'component.title', component.title, true, 240)
      checkSafeString(issues, 'component.subtitle', component.subtitle, false, 400)
      checkSafeString(issues, 'component.statusLabel', component.statusLabel, false, 120)
      checkSafeString(issues, 'component.actionLabel', component.actionLabel, true, 160)
      break
    }
    case 'unknown': {
      checkSafeString(issues, 'component.rawNativeKind', component.rawNativeKind, true, 128)
      checkSafeString(issues, 'component.title', component.title, true, 240)
      checkSafeString(issues, 'component.summary', component.summary, true, 800)
      break
    }
  }

  return { ok: issues.length === 0, issues }
}

export function validateRichMessageEnvelope(envelope: RichMessageEnvelope): ValidationResult {
  const issues: ValidationIssue[] = []
  if (envelope.schemaVersion !== RICH_MESSAGE_SCHEMA_VERSION) {
    issues.push({
      code: 'INVALID_SCHEMA',
      path: 'schemaVersion',
      message: `Unsupported schemaVersion: ${String(envelope.schemaVersion)}`
    })
  }
  checkSafeString(issues, 'envelopeId', envelope.envelopeId, true, 160)
  checkSafeString(issues, 'hubId', envelope.hubId, true, 160)
  checkSafeString(issues, 'providerId', envelope.providerId, true, 64)
  checkSafeString(issues, 'accountId', envelope.accountId, true, 160)
  checkSafeString(issues, 'botId', envelope.botId, true, 160)
  if (envelope.providerId !== envelope.platformId) {
    issues.push({
      code: 'INVALID_SCHEMA',
      path: 'providerId',
      message: `providerId (${envelope.providerId}) must match platformId (${envelope.platformId})`
    })
  }
  checkSafeString(issues, 'conversationId', envelope.conversationId, true, 200)
  checkSafeString(issues, 'messageId', envelope.messageId, true, 200)
  checkSafeString(issues, 'selectedSummary', envelope.selectedSummary, false, 800)
  checkSafeString(issues, 'fallbackReason', envelope.fallbackReason, false, 400)
  if (envelope.botIdentity) {
    checkSafeString(issues, 'botIdentity.botDisplayName', envelope.botIdentity.botDisplayName, true, 160)
    checkSafeString(issues, 'botIdentity.accountAlias', envelope.botIdentity.accountAlias, true, 160)
    checkSafeString(issues, 'botIdentity.accountHandle', envelope.botIdentity.accountHandle, false, 160)
    checkSafeString(issues, 'botIdentity.providerLabel', envelope.botIdentity.providerLabel, true, 80)
    checkSafeString(issues, 'botIdentity.hubLabel', envelope.botIdentity.hubLabel, false, 120)
    checkSafeString(issues, 'botIdentity.workspaceId', envelope.botIdentity.workspaceId, false, 160)
  }
  if (!Number.isInteger(envelope.version) || envelope.version < 1) {
    issues.push({ code: 'INVALID_SCHEMA', path: 'version', message: 'version must be a positive integer' })
  }
  const fbRes = validateNativeFallback(envelope.nativeFallback, envelope.platformId)
  issues.push(...fbRes.issues)
  const compRes = validateRichComponent(envelope.component, envelope.platformId)
  issues.push(...compRes.issues)
  return { ok: issues.length === 0, issues }
}

export function validateInteractiveActionRequest(request: InteractiveActionRequest): ValidationResult {
  const issues: ValidationIssue[] = []
  if (request.schemaVersion !== RICH_MESSAGE_SCHEMA_VERSION) {
    issues.push({
      code: 'INVALID_SCHEMA',
      path: 'schemaVersion',
      message: `Unsupported schemaVersion: ${String(request.schemaVersion)}`
    })
  }
  checkSafeString(issues, 'idempotencyKey', request.idempotencyKey, true, 200)
  checkSafeString(issues, 'actionId', request.actionId, true, 160)
  checkSafeString(issues, 'envelopeId', request.envelopeId, true, 160)
  checkSafeString(issues, 'hubId', request.hubId, true, 160)
  checkSafeString(issues, 'providerId', request.providerId, true, 64)
  checkSafeString(issues, 'accountId', request.accountId, true, 160)
  checkSafeString(issues, 'botId', request.botId, true, 160)
  if (request.providerId !== request.platformId) {
    issues.push({
      code: 'INVALID_SCHEMA',
      path: 'providerId',
      message: `providerId (${request.providerId}) must match platformId (${request.platformId})`
    })
  }
  checkSafeString(issues, 'conversationId', request.conversationId, true, 200)
  checkSafeString(issues, 'messageId', request.messageId, true, 200)
  checkSafeString(issues, 'deviceId', request.deviceId, true, 160)
  if (!Number.isInteger(request.expectedVersion) || request.expectedVersion < 1) {
    issues.push({ code: 'INVALID_SCHEMA', path: 'expectedVersion', message: 'expectedVersion must be >= 1' })
  }

  const p = request.payload
  switch (p.kind) {
    case 'choice_select':
      checkSafeString(issues, 'payload.optionId', p.optionId, true, 128)
      checkSafeString(issues, 'payload.selectedText', p.selectedText, true, 800)
      break
    case 'multi_choice_select':
      if (!Array.isArray(p.optionIds) || p.optionIds.length === 0 || p.optionIds.length > MAX_OPTIONS) {
        issues.push({ code: 'INVALID_SCHEMA', path: 'payload.optionIds', message: 'Requires 1..24 optionIds' })
      } else {
        p.optionIds.forEach((id, i) => checkSafeString(issues, `payload.optionIds[${i}]`, id, true, 128))
      }
      break
    case 'button_click':
      checkSafeString(issues, 'payload.buttonActionId', p.buttonActionId, true, 128)
      break
    case 'approval_decide':
      checkSafeString(issues, 'payload.approvalId', p.approvalId, true, 160)
      checkSafeString(issues, 'payload.optionId', p.optionId, true, 128)
      checkSafeString(issues, 'payload.decision', p.decision, true, 80)
      checkSafeString(issues, 'payload.scope', p.scope, false, 80)
      break
    case 'form_submit':
      checkSafeString(issues, 'payload.formId', p.formId, true, 160)
      if (!p.values || typeof p.values !== 'object') {
        issues.push({ code: 'INVALID_SCHEMA', path: 'payload.values', message: 'Form values must be an object' })
      } else {
        for (const [k, v] of Object.entries(p.values)) {
          checkSafeString(issues, `payload.values.${k}`, k, true, 128)
          checkSafeString(issues, `payload.values[${k}]`, v, false, MAX_TEXT_LENGTH)
        }
      }
      break
    case 'open_native_session':
      if (p.targetUrl && !isSafeActionUrl(p.targetUrl, request.platformId)) {
        issues.push({
          code: 'UNSAFE_CONTENT_BLOCKED',
          path: 'payload.targetUrl',
          message: 'Unsafe targetUrl blocked'
        })
      }
      break
  }

  return { ok: issues.length === 0, issues }
}

/**
 * Safely degrades any unknown or unsafe provider card into an inspectable,
 * non-executable card that retains `rawPayloadRef` and a verified one-click native link.
 */
export function degradeToSafeFallbackEnvelope(
  envelope: Omit<RichMessageEnvelope, 'component' | 'fallbackMode' | 'fallbackReason'> & {
    readonly rawNativeKind: string
    readonly rawTitle?: string
    readonly fallbackReason: string
  }
): RichMessageEnvelope {
  const safeTitle = envelope.rawTitle
    ? sanitizeDisplayText(envelope.rawTitle, 160)
    : `未支持的交互卡片 (${sanitizeDisplayText(envelope.rawNativeKind, 64)})`
  const safeReason = sanitizeDisplayText(envelope.fallbackReason, 320)
  return {
    schemaVersion: RICH_MESSAGE_SCHEMA_VERSION,
    envelopeId: envelope.envelopeId,
    hubId: envelope.hubId,
    providerId: envelope.providerId,
    accountId: envelope.accountId,
    botId: envelope.botId,
    platformId: envelope.platformId,
    conversationId: envelope.conversationId,
    sessionId: envelope.sessionId,
    messageId: envelope.messageId,
    botIdentity: envelope.botIdentity,
    version: envelope.version,
    state: envelope.state,
    createdAtMs: envelope.createdAtMs,
    updatedAtMs: envelope.updatedAtMs,
    expiresAtMs: envelope.expiresAtMs,
    respondedAtMs: envelope.respondedAtMs,
    respondedByDeviceId: envelope.respondedByDeviceId,
    selectedSummary: envelope.selectedSummary,
    rawPayloadRef: envelope.rawPayloadRef,
    nativeFallback: envelope.nativeFallback,
    fallbackMode: 'safe_card_with_native_link',
    fallbackReason: safeReason,
    component: {
      kind: 'unknown',
      rawNativeKind: sanitizeDisplayText(envelope.rawNativeKind, 80) || 'unknown',
      title: safeTitle,
      summary: safeReason,
      dispatchMode: 'native_web_handoff'
    }
  }
}
