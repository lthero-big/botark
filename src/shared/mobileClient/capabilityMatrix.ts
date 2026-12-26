/**
 * Declarative mobile capability tiers (P0 / P1 / P2), two-dimensional
 * authorization evaluator (Action Scope × Resource ACL aligned with RHEA-615
 * `HubSessionScopes`), truthful quota view guard, and credential-redaction
 * utilities for BotArk mobile clients connecting to an independent Hub.
 *
 * Pure ES2023 module (no Node-only or Electron APIs) so it can be shared
 * safely across desktop, web, and contract tests.
 */

export type MobileCapabilityTier = 'P0' | 'P1' | 'P2'

export type MobileCapabilityDomain =
  | 'accounts'
  | 'instances'
  | 'agents_chat'
  | 'messaging'
  | 'scheduling'
  | 'quota'
  | 'approvals'
  | 'devices_sync'
  | 'settings_export'

/** Action-level capability scopes (Dimension 1 of 2D authorization). */
export type MobileCapabilityScope =
  | 'chat:read'
  | 'chat:write'
  | 'rooms:read'
  | 'rooms:write'
  | 'approvals:read'
  | 'approvals:decide'
  | 'runs:read'
  | 'runs:control'
  | 'schedules:read'
  | 'schedules:write'
  | 'quota:read'
  | 'instances:read'
  | 'instances:control'
  | 'devices:read'
  | 'devices:revoke'
  | 'export:read'
  | 'settings:admin'

/**
 * Resource-level ACL scopes mirroring RHEA-615 (PR #6) `HubSessionScopes`
 * (Dimension 2 of 2D authorization). Every sensitive operation must satisfy
 * BOTH `MobileCapabilityScope` (action) AND `HubSessionScopes` (resource).
 */
export interface HubSessionScopes {
  readonly allowedConversationIds: readonly string[]
  readonly allowedAccountIds: readonly string[]
  readonly allowedDeviceIds: readonly string[]
  readonly allowedToolNames: readonly string[]
  readonly allowedArtifactIds: readonly string[]
}

export type HubAuthResourceType = 'room' | 'account' | 'device' | 'tool' | 'attachment'

export interface MobileResourceTarget {
  readonly resourceType: HubAuthResourceType
  /** For `room`, maps directly to unified `conversationId` (RHEA-615). */
  readonly resourceId: string
}

export type MobileCapabilityPresentation =
  | 'available'
  | 'read_only'
  | 'requires_approval'
  | 'desktop_offline_degraded'
  | 'unsupported'

export type MobileCapabilityReasonCode =
  | 'ok'
  | 'unknown_capability'
  | 'hub_offline'
  | 'api_unavailable'
  | 'desktop_node_offline'
  | 'read_only_scope'
  | 'missing_scope'
  | 'room_unauthorized'
  | 'account_unauthorized'
  | 'device_unauthorized'
  | 'tool_unauthorized'
  | 'attachment_unauthorized'
  | 'approval_required'
  | 'unsupported_on_mobile'

export interface MobileCapabilitySpec {
  readonly id: string
  readonly domain: MobileCapabilityDomain
  readonly tier: MobileCapabilityTier
  readonly title: string
  /** True when execution depends on a local Desktop execution node rather than cloud Hub alone. */
  readonly requiresDesktopNode: boolean
  /** True when mutating actions must always require explicit user/policy approval. */
  readonly requiresApproval: boolean
  /** False when no public or compliant provider API exists for mobile execution. */
  readonly publicApiSupported: boolean
  /** True when the capability can still render cached/Hub read-only state if write/desktop is unavailable. */
  readonly supportsReadOnlyFallback: boolean
  readonly readScopes: readonly MobileCapabilityScope[]
  readonly writeScopes: readonly MobileCapabilityScope[]
  /** True for desktop-only low-frequency ops that should never be cloned verbatim into mobile menus. */
  readonly desktopOnly?: boolean
}

export interface MobileCapabilityEvalContext {
  readonly hubOnline: boolean
  readonly desktopNodeOnline: boolean
  /** Server-authorized action scopes (Dimension 1). Authoritative for action permission. */
  readonly grantedScopes: ReadonlySet<MobileCapabilityScope> | readonly MobileCapabilityScope[]
  /**
   * Optional server-authorized resource ACL (`HubSessionScopes`, Dimension 2).
   * When `resourceTarget` is supplied, `resourceScopes` MUST contain `resourceTarget.resourceId`
   * (no single-sided action-only bypass).
   */
  readonly resourceScopes?: HubSessionScopes
  /** Specific resource being accessed; evaluated jointly with `resourceScopes`. */
  readonly resourceTarget?: MobileResourceTarget
  /**
   * Optional wire capabilities advertised by the client (e.g. `decisions-v1`, `live-runs-v1`).
   * Strictly non-authoritative: advertising a client capability can ONLY shape decoding/rendering
   * and MUST NEVER grant access when `grantedScopes` or `resourceScopes` lacks permission (RHEA-622).
   */
  readonly advertisedClientCapabilities?: readonly string[]
  /** Override when a specific provider or Hub build lacks the backing API. Defaults to spec.publicApiSupported. */
  readonly providerApiAvailable?: boolean
  /** True when user has explicitly confirmed/approved the high-risk action for this invocation. */
  readonly approvalGranted?: boolean
  /** Desired interaction mode. Defaults to 'write'. */
  readonly intent?: 'read' | 'write'
}

export interface MobileCapabilityDecision {
  readonly capabilityId: string
  readonly tier: MobileCapabilityTier | null
  readonly presentation: MobileCapabilityPresentation
  readonly reasonCode: MobileCapabilityReasonCode
  readonly userMessage: string
  readonly canRead: boolean
  readonly canWrite: boolean
  readonly requiresApproval: boolean
}

/**
 * Frozen baseline v0.27.0 -> Hub mobile capability matrix.
 * Aligns with `docs/architecture/p0-mobile-parity-and-security-audit.md`.
 */
export const MOBILE_CAPABILITY_MATRIX: readonly MobileCapabilitySpec[] = [
  // P0: Core native chat & cross-network messaging
  {
    id: 'chat.cloud_bot.send',
    domain: 'messaging',
    tier: 'P0',
    title: 'Send & stream messages with cloud Bots via Hub',
    requiresDesktopNode: false,
    requiresApproval: false,
    publicApiSupported: true,
    supportsReadOnlyFallback: true,
    readScopes: ['chat:read'],
    writeScopes: ['chat:write']
  },
  {
    id: 'chat.local_node_bot.send',
    domain: 'messaging',
    tier: 'P0',
    title: 'Send messages to desktop-hosted local Bots (e.g. local Orca/DSH/tools)',
    requiresDesktopNode: true,
    requiresApproval: false,
    publicApiSupported: true,
    supportsReadOnlyFallback: true,
    readScopes: ['chat:read'],
    writeScopes: ['chat:write']
  },
  {
    id: 'rooms.cloud_collab.participate',
    domain: 'agents_chat',
    tier: 'P0',
    title: 'Read & participate in Hub-hosted collaboration rooms',
    requiresDesktopNode: false,
    requiresApproval: false,
    publicApiSupported: true,
    supportsReadOnlyFallback: true,
    readScopes: ['rooms:read'],
    writeScopes: ['rooms:write']
  },
  {
    id: 'bots.directory.delegate',
    domain: 'agents_chat',
    tier: 'P0',
    title: 'Consult authorized Bot friends from private or group chat',
    requiresDesktopNode: false,
    requiresApproval: false,
    publicApiSupported: true,
    supportsReadOnlyFallback: true,
    readScopes: ['chat:read'],
    writeScopes: ['chat:write']
  },

  // P1: High-frequency mobile management, approvals, runs, health & truthful quota
  {
    id: 'approvals.decision_inbox.decide',
    domain: 'approvals',
    tier: 'P1',
    title: 'Review and decide pending security approvals',
    requiresDesktopNode: false,
    requiresApproval: true,
    publicApiSupported: true,
    supportsReadOnlyFallback: true,
    readScopes: ['approvals:read'],
    writeScopes: ['approvals:decide']
  },
  {
    id: 'runs.live_runs.stop',
    domain: 'scheduling',
    tier: 'P1',
    title: 'Monitor and stop active Live Runs',
    requiresDesktopNode: false,
    requiresApproval: false,
    publicApiSupported: true,
    supportsReadOnlyFallback: true,
    readScopes: ['runs:read'],
    writeScopes: ['runs:control']
  },
  {
    id: 'schedules.toggle_and_run',
    domain: 'scheduling',
    tier: 'P1',
    title: 'Inspect schedules, toggle enabled state, or trigger Run Now',
    requiresDesktopNode: true,
    requiresApproval: true,
    publicApiSupported: true,
    supportsReadOnlyFallback: true,
    readScopes: ['schedules:read'],
    writeScopes: ['schedules:write']
  },
  {
    id: 'quota.usage.view',
    domain: 'quota',
    tier: 'P1',
    title: 'View real provider-reported quota & reset window',
    requiresDesktopNode: false,
    requiresApproval: false,
    publicApiSupported: true,
    supportsReadOnlyFallback: true,
    readScopes: ['quota:read'],
    writeScopes: []
  },
  {
    id: 'instances.health.reconnect',
    domain: 'instances',
    tier: 'P1',
    title: 'Inspect instance health and trigger reconnect on authorized node',
    requiresDesktopNode: true,
    requiresApproval: false,
    publicApiSupported: true,
    supportsReadOnlyFallback: true,
    readScopes: ['instances:read'],
    writeScopes: ['instances:control']
  },
  {
    id: 'devices.trusted.revoke',
    domain: 'devices_sync',
    tier: 'P1',
    title: 'Inspect paired devices and remotely revoke lost devices',
    requiresDesktopNode: false,
    requiresApproval: true,
    publicApiSupported: true,
    supportsReadOnlyFallback: true,
    readScopes: ['devices:read'],
    writeScopes: ['devices:revoke']
  },
  {
    id: 'transcript.export',
    domain: 'settings_export',
    tier: 'P1',
    title: 'Export sanitized conversation transcript (Markdown / JSON)',
    requiresDesktopNode: false,
    requiresApproval: false,
    publicApiSupported: true,
    supportsReadOnlyFallback: true,
    readScopes: ['export:read'],
    writeScopes: []
  },

  // P2: Low-frequency desktop admin or no public API -> explicit read-only/unsupported degradation
  {
    id: 'proxy_pool.manage',
    domain: 'instances',
    tier: 'P2',
    title: 'Manage desktop network proxy pool',
    requiresDesktopNode: true,
    requiresApproval: true,
    publicApiSupported: false,
    supportsReadOnlyFallback: false,
    readScopes: ['settings:admin'],
    writeScopes: ['settings:admin'],
    desktopOnly: true
  },
  {
    id: 'credential_vault.raw_secrets',
    domain: 'accounts',
    tier: 'P2',
    title: 'Manage raw Desktop Password Vault entries & browser cookies',
    requiresDesktopNode: true,
    requiresApproval: true,
    publicApiSupported: false,
    supportsReadOnlyFallback: false,
    readScopes: ['settings:admin'],
    writeScopes: ['settings:admin'],
    desktopOnly: true
  },
  {
    id: 'schedules.cron_editor',
    domain: 'scheduling',
    tier: 'P2',
    title: 'Advanced Cron expression & missed-run policy editor',
    requiresDesktopNode: true,
    requiresApproval: false,
    publicApiSupported: false,
    supportsReadOnlyFallback: true,
    readScopes: ['schedules:read'],
    writeScopes: ['schedules:write'],
    desktopOnly: true
  }
] as const

const CAPABILITY_BY_ID: ReadonlyMap<string, MobileCapabilitySpec> = new Map(
  MOBILE_CAPABILITY_MATRIX.map((spec) => [spec.id, spec])
)

function toScopeSet(
  scopes: ReadonlySet<MobileCapabilityScope> | readonly MobileCapabilityScope[]
): ReadonlySet<MobileCapabilityScope> {
  return scopes instanceof Set ? scopes : new Set(scopes)
}

function hasAllScopes(
  granted: ReadonlySet<MobileCapabilityScope>,
  required: readonly MobileCapabilityScope[]
): boolean {
  for (const scope of required) {
    if (!granted.has(scope)) return false
  }
  return true
}

export type ResourceAclDenyCode =
  | 'room_unauthorized'
  | 'account_unauthorized'
  | 'device_unauthorized'
  | 'tool_unauthorized'
  | 'attachment_unauthorized'

/**
 * Checks Dimension 2 (Resource ACL) against RHEA-615 `HubSessionScopes`.
 * Fails closed when `resourceScopes` is absent or does not explicitly list `resourceId`.
 */
export function evaluateResourceAcl(
  target: MobileResourceTarget,
  scopes: HubSessionScopes | undefined
): { readonly ok: true } | { readonly ok: false; readonly code: ResourceAclDenyCode; readonly message: string } {
  const id = target.resourceId.trim()
  switch (target.resourceType) {
    case 'room':
      if (!scopes || !id || !scopes.allowedConversationIds.includes(id)) {
        return {
          ok: false,
          code: 'room_unauthorized',
          message: `Session resource ACL does not authorize conversation/room "${id}".`
        }
      }
      return { ok: true }
    case 'account':
      if (!scopes || !id || !scopes.allowedAccountIds.includes(id)) {
        return {
          ok: false,
          code: 'account_unauthorized',
          message: `Session resource ACL does not authorize account "${id}".`
        }
      }
      return { ok: true }
    case 'device':
      if (!scopes || !id || !scopes.allowedDeviceIds.includes(id)) {
        return {
          ok: false,
          code: 'device_unauthorized',
          message: `Session resource ACL does not authorize device "${id}".`
        }
      }
      return { ok: true }
    case 'tool':
      if (!scopes || !id || !scopes.allowedToolNames.includes(id)) {
        return {
          ok: false,
          code: 'tool_unauthorized',
          message: `Session resource ACL does not authorize tool "${id}".`
        }
      }
      return { ok: true }
    case 'attachment':
      if (!scopes || !id || !scopes.allowedArtifactIds.includes(id)) {
        return {
          ok: false,
          code: 'attachment_unauthorized',
          message: `Session resource ACL does not authorize attachment/artifact "${id}".`
        }
      }
      return { ok: true }
  }
}

export function getMobileCapabilitySpec(capabilityId: string): MobileCapabilitySpec | undefined {
  return CAPABILITY_BY_ID.get(capabilityId)
}

/**
 * Evaluates how a mobile screen should present a given capability based on:
 * - Action Scope (`grantedScopes`) × Resource ACL (`resourceScopes` + `resourceTarget`)
 * - Hub reachability, desktop execution node reachability, API availability,
 *   and explicit approval state.
 */
export function evaluateMobileCapability(
  capabilityId: string,
  context: MobileCapabilityEvalContext
): MobileCapabilityDecision {
  const spec = CAPABILITY_BY_ID.get(capabilityId)
  if (!spec) {
    return {
      capabilityId,
      tier: null,
      presentation: 'unsupported',
      reasonCode: 'unknown_capability',
      userMessage: 'Unknown mobile capability.',
      canRead: false,
      canWrite: false,
      requiresApproval: false
    }
  }

  const granted = toScopeSet(context.grantedScopes)
  const intent = context.intent ?? (spec.writeScopes.length > 0 ? 'write' : 'read')
  const apiAvailable = context.providerApiAvailable ?? spec.publicApiSupported
  const canReadByScope = hasAllScopes(granted, spec.readScopes)
  const canWriteByScope = spec.writeScopes.length > 0 && hasAllScopes(granted, spec.writeScopes)

  // Dimension 2: Resource ACL check (joint with Action Scope; fails closed if target is unauthorized).
  if (context.resourceTarget) {
    const acl = evaluateResourceAcl(context.resourceTarget, context.resourceScopes)
    if (!acl.ok) {
      return {
        capabilityId: spec.id,
        tier: spec.tier,
        presentation: 'unsupported',
        reasonCode: acl.code,
        userMessage: acl.message,
        canRead: false,
        canWrite: false,
        requiresApproval: false
      }
    }
  }

  // Desktop-only management features or missing public APIs degrade explicitly.
  if (spec.desktopOnly || !apiAvailable) {
    if (spec.supportsReadOnlyFallback && canReadByScope && context.hubOnline) {
      return {
        capabilityId: spec.id,
        tier: spec.tier,
        presentation: 'read_only',
        reasonCode: spec.desktopOnly ? 'unsupported_on_mobile' : 'api_unavailable',
        userMessage: spec.desktopOnly
          ? 'Read-only on mobile; edit this setting on BotArk Desktop.'
          : 'No public API is available for modification; showing read-only state.',
        canRead: true,
        canWrite: false,
        requiresApproval: false
      }
    }
    return {
      capabilityId: spec.id,
      tier: spec.tier,
      presentation: 'unsupported',
      reasonCode: spec.desktopOnly ? 'unsupported_on_mobile' : 'api_unavailable',
      userMessage: spec.desktopOnly
        ? 'This desktop management capability is intentionally not exposed on mobile.'
        : 'This capability has no available provider API.',
      canRead: false,
      canWrite: false,
      requiresApproval: false
    }
  }

  if (!canReadByScope) {
    return {
      capabilityId: spec.id,
      tier: spec.tier,
      presentation: 'unsupported',
      reasonCode: 'missing_scope',
      userMessage: 'Current mobile device session lacks permission to view this capability.',
      canRead: false,
      canWrite: false,
      requiresApproval: false
    }
  }

  if (!context.hubOnline) {
    return {
      capabilityId: spec.id,
      tier: spec.tier,
      presentation: spec.supportsReadOnlyFallback ? 'read_only' : 'unsupported',
      reasonCode: 'hub_offline',
      userMessage: 'Hub is unreachable; showing cached state only.',
      canRead: spec.supportsReadOnlyFallback,
      canWrite: false,
      requiresApproval: false
    }
  }

  // Hub is online, but a desktop-local capability cannot execute while the desktop node is offline.
  if (spec.requiresDesktopNode && !context.desktopNodeOnline) {
    return {
      capabilityId: spec.id,
      tier: spec.tier,
      presentation: 'desktop_offline_degraded',
      reasonCode: 'desktop_node_offline',
      userMessage:
        'Desktop execution node is offline. Cloud Bots remain reachable via Hub, while this local capability is degraded or queued until desktop reconnects.',
      canRead: spec.supportsReadOnlyFallback,
      canWrite: false,
      requiresApproval: false
    }
  }

  // Read-only intent or read-only capability (no write scopes defined).
  if (intent === 'read' || spec.writeScopes.length === 0) {
    return {
      capabilityId: spec.id,
      tier: spec.tier,
      presentation: spec.writeScopes.length === 0 ? 'available' : 'read_only',
      reasonCode: 'ok',
      userMessage: 'Available.',
      canRead: true,
      canWrite: false,
      requiresApproval: false
    }
  }

  if (!canWriteByScope) {
    return {
      capabilityId: spec.id,
      tier: spec.tier,
      presentation: 'read_only',
      reasonCode: 'read_only_scope',
      userMessage: 'This device has read-only access for this capability.',
      canRead: true,
      canWrite: false,
      requiresApproval: false
    }
  }

  if (spec.requiresApproval && !context.approvalGranted) {
    return {
      capabilityId: spec.id,
      tier: spec.tier,
      presentation: 'requires_approval',
      reasonCode: 'approval_required',
      userMessage: 'Explicit user confirmation or approval is required before executing this action.',
      canRead: true,
      canWrite: false,
      requiresApproval: true
    }
  }

  return {
    capabilityId: spec.id,
    tier: spec.tier,
    presentation: 'available',
    reasonCode: 'ok',
    userMessage: 'Available.',
    canRead: true,
    canWrite: true,
    requiresApproval: false
  }
}

/**
 * Matches desktop `QUOTA_SUPPORTED_PLATFORMS` (`src/renderer/src/workspace/quotaOverview.ts:57`).
 * Only platforms with a verified upstream quota API may render numeric remaining ratios.
 */
export const VERIFIED_QUOTA_API_PLATFORMS: ReadonlySet<string> = new Set([
  'meta-muse',
  'antigravity',
  'dot'
])

export type TruthfulQuotaStatus = 'ok' | 'low' | 'exhausted' | 'unknown' | 'unsupported'

export interface QuotaDisplayInput {
  readonly platformId: string
  readonly sourceStatus: 'live' | 'stale' | 'error' | 'unavailable'
  readonly remainingRatio?: number
  readonly resetAtMs?: number
  readonly lowThreshold?: number
}

export interface TruthfulQuotaView {
  readonly platformId: string
  readonly status: TruthfulQuotaStatus
  /** Always false — numeric quotas are never synthesized or guessed. */
  readonly fabricated: false
  readonly remainingPercent?: number
  readonly resetAtMs?: number
  readonly label: string
}

/**
 * Produces a mobile quota view that strictly refuses to fabricate quota figures
 * when a provider exposes no quota API or when live data is unavailable.
 */
export function evaluateQuotaView(input: QuotaDisplayInput): TruthfulQuotaView {
  if (!VERIFIED_QUOTA_API_PLATFORMS.has(input.platformId)) {
    return {
      platformId: input.platformId,
      status: 'unsupported',
      fabricated: false,
      label: 'Provider does not expose a public quota API'
    }
  }

  if (
    input.sourceStatus !== 'live' ||
    typeof input.remainingRatio !== 'number' ||
    !Number.isFinite(input.remainingRatio) ||
    input.remainingRatio < 0 ||
    input.remainingRatio > 1
  ) {
    return {
      platformId: input.platformId,
      status: 'unknown',
      fabricated: false,
      label: 'Quota unavailable (not estimated)'
    }
  }

  const lowThreshold = input.lowThreshold ?? 0.2
  const percent = Math.round(input.remainingRatio * 100)
  const status: TruthfulQuotaStatus =
    input.remainingRatio <= 0 ? 'exhausted' : input.remainingRatio <= lowThreshold ? 'low' : 'ok'

  return {
    platformId: input.platformId,
    status,
    fabricated: false,
    remainingPercent: percent,
    ...(typeof input.resetAtMs === 'number' && Number.isFinite(input.resetAtMs)
      ? { resetAtMs: input.resetAtMs }
      : {}),
    label: status === 'exhausted' ? 'Quota exhausted (0%)' : `${percent}% remaining`
  }
}

const SENSITIVE_KEY_PATTERN =
  /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|device[_-]?token|pair[_-]?token|pair[_-]?key|transfer[_-]?key|id[_-]?token|auth[_-]?token|bearer[_-]?token|token|secret|secret[_-]?value|client[_-]?secret|password|passwd|cookie|cookies|set[_-]?cookie|session[_-]?cookie|authorization|private[_-]?key|credential|credentials|direct[_-]?credentials(?:[_-]?enc)?)$/i

export function isSensitiveFieldName(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key.trim())
}

/**
 * Recursively strips raw credential, token, cookie, and secret fields from any
 * payload before it can be rendered or cached in mobile management views.
 */
export function sanitizeMobileViewPayload<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeMobileViewPayload(item)) as unknown as T
  }
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveFieldName(key)) {
      continue
    }
    out[key] = sanitizeMobileViewPayload(entry)
  }
  return out as T
}

export function containsSensitiveField(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some((item) => containsSensitiveField(item))
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveFieldName(key)) return true
    if (containsSensitiveField(entry)) return true
  }
  return false
}
