/**
 * Versioned, language-agnostic cross-provider RichMessage & InteractiveAction protocol.
 *
 * Designed for shared use across BotArk Desktop (Electron main + renderer),
 * Web/Mobile clients, the standalone TS Hub prototype, and the future Rust Hub.
 *
 * Pure TypeScript only (zero DOM, React, Node, or Electron imports).
 * Aligns multi-Hub isolation `(hubId, accountId)` with RHEA-629 (`src/shared/hub/types.ts`)
 * and provider capabilities with RHEA-618 (`src/adapters/capabilities.ts`).
 */

export const RICH_MESSAGE_SCHEMA_VERSION = '1.0' as const

export type RichMessageSchemaVersion = typeof RICH_MESSAGE_SCHEMA_VERSION

/**
 * All 14 BotArk v0.27.0 platforms plus `'claude'` explicitly reserved as `not_implemented`
 * so capability audits and safe fallbacks remain honest without forging adapter support.
 */
export type RichMessagePlatformId =
  | 'meta-muse'
  | 'grok'
  | 'hark'
  | 'dot'
  | 'hermes'
  | 'antigravity'
  | 'cue'
  | 'ds-bot'
  | 'gemini'
  | 'gemini-web'
  | 'qwen'
  | 'doubao'
  | 'orca'
  | 'today'
  | 'claude'

/** Allowlisted rich interactive component types. Unknown types degrade safely to `'unknown'`. */
export type RichComponentKind =
  | 'choice_single'
  | 'choice_multi'
  | 'action_buttons'
  | 'approval'
  | 'form'
  | 'artifact_card'
  | 'session_handoff'
  | 'unknown'

/** Lifecycle state synchronized across PC, Web, Android, and iOS via Hub. */
export type RichInteractionState =
  | 'active'
  | 'submitting'
  | 'responded'
  | 'expired'
  | 'disabled'
  | 'offline_pending'

/**
 * How an interactive action is actually fulfilled by the upstream provider.
 * Intentionally omits any silent "forge as plain text" mode.
 */
export type ActionDispatchMode =
  | 'native_rpc'
  | 'native_oauth_link'
  | 'native_web_handoff'
  | 'display_only'

export type ActionRiskLevel =
  | 'safe'
  | 'elevated'
  | 'external_side_effect'
  | 'secret_credential'

export type RichFallbackMode = 'safe_card_with_native_link'

export type RichActionErrorCode =
  | 'INVALID_SCHEMA'
  | 'UNSAFE_CONTENT_BLOCKED'
  | 'UNKNOWN_COMPONENT_FALLBACK'
  | 'UNAUTHORIZED_SCOPE'
  | 'CONFIRMATION_REQUIRED'
  | 'EXPIRED'
  | 'ALREADY_RESPONDED'
  | 'DISABLED'
  | 'VERSION_CONFLICT'
  | 'UNSUPPORTED_NATIVE_ACTION'
  | 'OFFLINE_QUEUED'
  | 'DISPATCH_FAILED'
  | 'NOT_FOUND'

/** Non-executable reference to the original provider payload for audit & tracing. */
export interface RawPayloadRef {
  readonly provider: RichMessagePlatformId
  readonly nativeKind: string
  readonly nativeMessageId?: string
  readonly nativeWidgetId?: string
  readonly nativeEntryId?: string
  readonly nativeCardVersion?: number
  readonly nativeApprovalId?: string
  readonly digestSha256?: string
}

/**
 * User-chosen collaboration boundary when importing an account:
 * - `'shared_workspace'`: Bots across authorized accounts/providers in the same workspace
 *   are mutually visible, contactable, group-chat ready, and delegatable by default, while
 *   credentials, sessions, private memories, quotas, and native permissions stay strictly isolated.
 * - `'isolated_account'`: Hidden from other accounts' bots (no directory/history/delegation
 *   exposure) unless explicitly changed by the user in settings.
 */
export type AccountWorkspaceMode = 'shared_workspace' | 'isolated_account'

/**
 * Explicit identity badge rendered on rich cards & long messages so duplicate-name
 * bots across multiple accounts or Hubs (e.g. Grok A & B both named "每日新闻推荐")
 * are never visually ambiguous or merged by display name.
 */
export interface BotIdentityBadge {
  readonly botDisplayName: string
  readonly accountAlias: string
  readonly accountHandle?: string
  readonly providerLabel: string
  readonly hubLabel?: string
  readonly workspaceMode?: AccountWorkspaceMode
  readonly workspaceId?: string
  readonly isDuplicateName?: boolean
}

/**
 * Canonical 4-tuple routing identity enforced across Hub, adapters, and UI.
 * Never route, deduplicate, or merge by bot display name.
 */
export interface BotRouteTuple {
  readonly hubId: string
  readonly providerId: RichMessagePlatformId
  readonly accountId: string
  readonly botId: string
}

/**
 * Long-message reading policy (default: full inline expansion, ChatGPT-style,
 * with optional Canvas button and per-message manual toggle).
 */
export interface LongMessageDisplayPolicy {
  /** Default `'always_expand'` keeps long articles/news fully expanded inline. */
  readonly mode: 'always_expand' | 'threshold'
  /** Only applies when `mode === 'threshold'`. */
  readonly autoCollapseThresholdChars?: number
  readonly fontSize: 'sm' | 'md' | 'lg'
  readonly contentWidth: 'comfortable' | 'wide'
  /** Never auto-load unauthorized external images/attachments by default. */
  readonly autoLoadAuthorizedExternalMedia?: boolean
}

export interface PersistedMessageReadingState {
  readonly routeKey: string
  readonly messageId: string
  readonly manualExpanded?: boolean
  readonly scrollAnchorId?: string
  readonly scrollOffsetPx?: number
  readonly privateRevealed?: boolean
  readonly updatedAtMs: number
}

/** Mandatory escape hatch to open the authoritative native web/app session. */
export interface NativeWebFallback {
  readonly url: string
  readonly label: string
  readonly openMode: 'in_app_partition' | 'external_https'
  readonly reason: string
}

export interface RichChoiceOption {
  readonly optionId: string
  readonly label: string
  readonly value?: string
  readonly description?: string
  readonly imageUrl?: string
  readonly disabled?: boolean
}

export interface RichChoiceSingleComponent {
  readonly kind: 'choice_single'
  readonly title?: string
  readonly prompt?: string
  readonly dispatchMode: ActionDispatchMode
  readonly nativeRpcOp?: string
  readonly options: readonly RichChoiceOption[]
  readonly allowCustomInput?: boolean
  readonly customInputPlaceholder?: string
  readonly selectedOptionId?: string
  readonly selectedText?: string
  readonly requiresConfirmation?: boolean
  readonly riskLevel?: ActionRiskLevel
}

export interface RichChoiceMultiComponent {
  readonly kind: 'choice_multi'
  readonly title?: string
  readonly prompt?: string
  readonly dispatchMode: ActionDispatchMode
  readonly nativeRpcOp?: string
  readonly options: readonly RichChoiceOption[]
  readonly minSelect?: number
  readonly maxSelect?: number
  readonly selectedOptionIds?: readonly string[]
  readonly requiresConfirmation?: boolean
  readonly riskLevel?: ActionRiskLevel
}

export interface RichActionButton {
  readonly actionId: string
  readonly label: string
  readonly style?: 'primary' | 'secondary' | 'danger'
  readonly dispatchMode: ActionDispatchMode
  readonly nativeRpcOp?: string
  readonly externalUrl?: string
  readonly commandRef?: string
  readonly riskLevel: ActionRiskLevel
  readonly requiresConfirmation?: boolean
  readonly confirmationPrompt?: string
  readonly disabled?: boolean
}

export interface RichActionButtonsComponent {
  readonly kind: 'action_buttons'
  readonly title?: string
  readonly body?: string
  readonly buttons: readonly RichActionButton[]
}

export interface RichApprovalOption {
  readonly optionId: string
  readonly decision: 'allow_once' | 'allow_session' | 'allow_always' | 'deny' | 'deny_always' | string
  readonly label: string
  readonly scope?: string
  readonly opensUrl?: string
  readonly riskLevel: ActionRiskLevel
  readonly requiresConfirmation?: boolean
}

export interface RichApprovalComponent {
  readonly kind: 'approval'
  readonly approvalId: string
  readonly title: string
  readonly description?: string
  readonly host?: string
  readonly serviceName?: string
  readonly approvalType?: string
  readonly facts?: ReadonlyArray<{ readonly key: string; readonly value: string }>
  readonly dispatchMode: ActionDispatchMode
  readonly nativeRpcOp?: string
  readonly options: readonly RichApprovalOption[]
  readonly selectedDecision?: string
}

export interface RichFormField {
  readonly fieldId: string
  readonly label: string
  readonly fieldType: 'text' | 'textarea' | 'select' | 'secret' | 'secret_ref'
  readonly required?: boolean
  readonly placeholder?: string
  readonly secret?: boolean
  readonly options?: ReadonlyArray<{ readonly id: string; readonly label: string }>
}

export interface RichFormComponent {
  readonly kind: 'form'
  readonly formId: string
  readonly formKind: 'user_form' | 'secret_request' | 'messaging_card' | 'dsbot_secret'
  readonly title: string
  readonly subtitle?: string
  readonly dispatchMode: ActionDispatchMode
  readonly nativeRpcOp?: string
  readonly fields: readonly RichFormField[]
  readonly supportsSaveToVault?: boolean
  readonly riskLevel: ActionRiskLevel
  readonly requiresConfirmation: boolean
  readonly submitLabel?: string
}

export interface RichArtifactItem {
  readonly itemId: string
  readonly title: string
  readonly subtitle?: string
  readonly meta?: string
  readonly url?: string
  readonly previewPath?: string
  readonly mimeType?: string
}

export interface RichArtifactCardComponent {
  readonly kind: 'artifact_card'
  readonly artifactKind:
    | 'markdown_doc'
    | 'slides'
    | 'search_grounding'
    | 'shopping_readonly'
    | 'map_readonly'
    | 'hotel_readonly'
    | 'code_or_file'
    | 'generic_list'
  readonly title: string
  readonly summary?: string
  readonly dispatchMode: 'display_only' | 'native_web_handoff'
  readonly readOnlyNotice?: string
  readonly items?: readonly RichArtifactItem[]
  readonly documentPath?: string
  readonly downloadable?: boolean
}

export interface RichSessionHandoffComponent {
  readonly kind: 'session_handoff'
  readonly cardType: 'browser' | 'computer' | 'vault' | 'web_approval'
  readonly title: string
  readonly subtitle?: string
  readonly statusLabel?: string
  readonly taskId?: string
  readonly previewSha256?: string
  readonly dispatchMode: 'native_web_handoff'
  readonly actionLabel: string
}

export interface RichUnknownComponent {
  readonly kind: 'unknown'
  readonly rawNativeKind: string
  readonly title: string
  readonly summary: string
  readonly dispatchMode: 'native_web_handoff'
}

export type RichComponent =
  | RichChoiceSingleComponent
  | RichChoiceMultiComponent
  | RichActionButtonsComponent
  | RichApprovalComponent
  | RichFormComponent
  | RichArtifactCardComponent
  | RichSessionHandoffComponent
  | RichUnknownComponent

/** Unified versioned envelope transported across Hub, Desktop, Web, Android, and iOS. */
export interface RichMessageEnvelope {
  readonly schemaVersion: RichMessageSchemaVersion
  readonly envelopeId: string
  readonly hubId: string
  /** Canonical provider ID in the 4-tuple `(hubId, providerId, accountId, botId)`. */
  readonly providerId: RichMessagePlatformId
  readonly accountId: string
  readonly botId: string
  /** Alias matching BotArk v0.27.0 `PlatformId`; must equal `providerId`. */
  readonly platformId: RichMessagePlatformId
  readonly conversationId: string
  readonly sessionId?: string
  readonly messageId: string
  readonly botIdentity?: BotIdentityBadge
  readonly version: number
  readonly state: RichInteractionState
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly expiresAtMs?: number
  readonly respondedAtMs?: number
  readonly respondedByDeviceId?: string
  readonly selectedSummary?: string
  readonly rawPayloadRef: RawPayloadRef
  readonly nativeFallback: NativeWebFallback
  readonly fallbackMode?: RichFallbackMode
  readonly fallbackReason?: string
  readonly component: RichComponent
}

export type InteractiveActionPayload =
  | {
      readonly kind: 'choice_select'
      readonly optionId: string
      readonly optionIndex: number
      readonly selectedText: string
      readonly isCustomInput?: boolean
    }
  | {
      readonly kind: 'multi_choice_select'
      readonly optionIds: readonly string[]
    }
  | {
      readonly kind: 'button_click'
      readonly buttonActionId: string
    }
  | {
      readonly kind: 'approval_decide'
      readonly approvalId: string
      readonly optionId: string
      readonly decision: string
      readonly scope?: string
    }
  | {
      readonly kind: 'form_submit'
      readonly formId: string
      readonly values: Readonly<Record<string, string>>
      readonly saveToVault?: boolean
    }
  | {
      readonly kind: 'open_native_session'
      readonly targetUrl?: string
    }

/** Action request sent from PC/Web/Android/iOS through Hub back to the originating provider. */
export interface InteractiveActionRequest {
  readonly schemaVersion: RichMessageSchemaVersion
  readonly idempotencyKey: string
  readonly actionId: string
  readonly envelopeId: string
  readonly hubId: string
  /** Canonical provider ID in the 4-tuple `(hubId, providerId, accountId, botId)`. */
  readonly providerId: RichMessagePlatformId
  readonly accountId: string
  readonly botId: string
  /** Alias matching BotArk v0.27.0 `PlatformId`; must equal `providerId`. */
  readonly platformId: RichMessagePlatformId
  readonly conversationId: string
  readonly sessionId?: string
  readonly messageId: string
  readonly expectedVersion: number
  readonly deviceId: string
  readonly requestedAtMs: number
  readonly confirmationAccepted?: boolean
  readonly payload: InteractiveActionPayload
}

export interface InteractiveActionResult {
  readonly ok: boolean
  readonly status:
    | 'applied'
    | 'duplicate_idempotent'
    | 'queued_offline'
    | 'rejected'
    | 'confirmation_required'
    | 'fallback_native_required'
  readonly envelopeId: string
  readonly actionId: string
  readonly idempotencyKey: string
  readonly newVersion?: number
  readonly newState?: RichInteractionState
  readonly selectedSummary?: string
  readonly errorCode?: RichActionErrorCode
  readonly errorMessage?: string
  readonly nativeFallback?: NativeWebFallback
  readonly pendingDraftId?: string
}

/** User-editable and revocable unsent action while offline. */
export interface OfflinePendingAction {
  readonly draftId: string
  readonly request: InteractiveActionRequest
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly status: 'pending' | 'revoked' | 'flushed' | 'failed'
}

/** Cross-device state sync broadcast emitted by Hub after state transitions. */
export interface RichStateSyncEvent {
  readonly type: 'rich_message_state_changed'
  readonly hubId: string
  readonly providerId: RichMessagePlatformId
  readonly accountId: string
  readonly botId: string
  readonly conversationId: string
  readonly messageId: string
  readonly envelopeId: string
  readonly version: number
  readonly state: RichInteractionState
  readonly selectedSummary?: string
  readonly respondedByDeviceId?: string
  readonly updatedAtMs: number
}

/** Source-verified provider rich-message capability entry. */
export interface ProviderRichCapability {
  readonly platformId: RichMessagePlatformId
  readonly implementedInV027: boolean
  readonly supportsInAppWebSession: boolean
  readonly homeUrl: string
  readonly readableKinds: readonly string[]
  readonly nativeWritebackKinds: readonly RichComponentKind[]
  readonly nativeRpcOps: readonly string[]
  readonly displayOnlyKinds: readonly string[]
  readonly honestNotes: readonly string[]
}
