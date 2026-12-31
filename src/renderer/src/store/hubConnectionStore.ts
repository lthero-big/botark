import { HUB_CONSULT_CAPABILITY, isHubConsultCommand } from '@/lib/hubConsult'
import { workspaceDirectory, relayReady, directDmReady, compatibleMembers } from '@/lib/workspaceDirectory'
import { DELETED_CONNECTOR_MESSAGE, isDeletedConnectorError } from '@/services/connectorConfigSave'
import { syncLocalNode, pruneLocalNode, tombstoneLocalRoute, type LocalGrant } from '@/services/localNodeAccess'
import { directoryNode, freshNode, supportsLocalDirectDmRelay } from '@shared/hub/botAvailability'
import { formatDirectDmRelayError } from '@shared/hub/relayFailureReasons'
import {
  isTerminalJobSupersededBySuccess,
  MAX_DISMISSED_RELAY_JOB_IDS_PER_CONV,
  mergeRelayJobFromWsEvent,
  reconcileRelayJobsWithServer,
  sortAndBoundRelayJobs,
  type DirectDmRelayJobView
} from '@/lib/directDmRelayJobs'
import {
  clearPendingRefreshAttempt,
  createWebAuthTabCoordinator,
  getOrCreatePendingRefreshAttempt,
  WebAuthScopeReauthRequiredError,
  type WebAuthScope
} from '@/lib/webAuthTabCoordinator'
import { purgeWebBuildMemory } from '@/lib/webBuildUpdate'
import { purgeHubComposerMemory } from '@/components/hub-client/hubAttachmentDraft'
import { create } from 'zustand'
import type {
  CollabRunUpdatedPayload,
  CollabThreadUpdatedPayload,
  CreateCollabThreadRequest,
  FriendCollabRun,
  FriendCollabThread,
  GetCollabThreadDetailResponse
} from '@shared/hub/friendCollab'
import {
  isCollabRunRefused,
  isCollabRunResultUnknown,
  isFriendCollabRunActive
} from '@shared/hub/friendCollab'
import type {
  AccountCollaborationMode,
  BotRouteTuple,
  ConversationKind,
  HubAccountCollaborationPolicy,
  HubBotDirectoryItem,
  HubExecutionNodeStatus,
  HubPlatformId,
  WorkspaceContactGrant
} from '@shared/hub/types'
import {
  clampGroupMaxTurns,
  resolveAutonomousGroupRelay,
  resolveGroupTurnTargets,
  type GroupRoutingBotParticipant
} from '@shared/hub/groupRouting'
import {
  buildBotRouteKey,
  type InteractiveActionRequest,
  type RichMessageEnvelope
} from '@shared/richMessage'
import {
  ackHubCursor,
  archiveCollabThread,
  archiveHubAuthDevice,
  archiveRevokedHubAuthDevices,
  cancelCollabRun,
  cancelHubConnectorRun,
  cancelHubRelayJob,
  fetchHubConversationRelayJobs,
  completeHubPairing,
  connectHubWebSocket,
  continueHubConversationRelay,
  createCollabThread,
  createHubConversation,
  createHubDelegation,
  createIdempotencyKey,
  deleteHubConversation,
  deleteHubMessage,
  deleteHubPromptTemplate,
  detectSameOriginServerUrl,
  dispatchToHubBots,
  editHubMessage,
  executeHubConnectorRun,
  exportHubConversation,
  fetchAccountPolicy,
  fetchCollabRuns,
  fetchCollabThreadDetail,
  fetchCollabThreads,
  fetchConversationPreviews,
  fetchConversationSnapshot,
  fetchConversationWorkspaces,
  fetchDirectoryBots,
  fetchExecutionNodes,
  listWorkspaces,
  manageWorkspace,
  openOrCreateDirectDm,
  BOT_GROUP_SYNC_CAPABILITY,
  fetchHubBotGroups,
  revokeLocalBots,
  patchLocalBot,
  type LocalBotPatch,
  type LocalBotPatchResult,
  type HubBotGroupRecord,
  type WorkspaceList,
  type WorkspaceAction,
  fetchHubAuthDevices,
  fetchHubAuthMe,
  fetchHubConversationMessagesPage,
  fetchHubDelegations,
  fetchHubMessageContext,
  fetchHubPromptTemplates,
  fetchWorkspaceContacts,
  AUTH_COOKIE_REFRESH_CAPABILITY,
  desktopAuthFailure,
  HubClientError,
  isCrossOriginWebEndpoint,
  isOrdinaryWebBrowser,
  isSameOriginEndpoint,
  isSameOriginWebCookieEligible,
  issueHubWsTicket,
  listHubCloudConnectors,
  loginWithHubUser,
  loginWithDesktopOAuth,
  logoutHubUser,
  normalizeServerUrl,
  patchHubConversation,
  pinHubConversation,
  postHubMessage,
  decideHubApproval,
  probeHubHealth,
  refreshHubSession,
  reopenCollabThread,
  resolveHubMessageReferences,
  retryCollabRun,
  revokeHubAuthDevice,
  revokeHubDevice,
  updateHubCloudConnectorConfig,
  updateHubPromptTemplate,
  updateWorkspaceMembership,
  uploadHubAttachment,
  upsertHubPromptTemplate,
  WEB_HUB_CAPABILITIES,
  type ConversationWorkspacesView,
  type HubAttachmentSummary,
  type HubAuthDevicesQuery,
  type HubAuthMeResult,
  type HubAuthParams,
  type HubBotRouteReceipt,
  type HubCloudConnectorView,
  type HubCollaborationImpact,
  type HubConversationExportResult,
  type HubConversationPreview,
  type HubConversationView,
  type HubDelegationView,
  type HubHealthCompatibility,
  type HubHealthProbeResult,
  type HubManagedDevice,
  type HubManagedDeviceCounts,
  type HubRoomRelayPauseInfo,
  type HubRoomRelayState,
  type HubMessageView,
  type HubProjectedEvent,
  type HubRefreshTransport,
  type HubMessageReference,
  type ResolvedMessageReferenceItem,
  type WorkspaceOriginMetadata,
  type HubUserProfile,
  type LiveHubWsHandle
} from '@/services/hubClient'
import {
  buildMessageReferenceKey,
  CONTEXT_DEFAULT_AFTER,
  CONTEXT_DEFAULT_BEFORE,
  HISTORY_PAGE_LIMIT_DEFAULT,
  MAX_RESOLVE_BATCH_SIZE,
  normalizeControlledOrigin,
  RETURN_STACK_MAX_DEPTH,
  type ParsedMessagePermalink
} from '@shared/hub/messagePermalink'
import {
  projectBotRenameIntoActiveRuns,
  projectBotRenameIntoScopedData,
  reprojectScopedDataFromDirectory,
  rollbackBotRenameInActiveRuns,
  rollbackBotRenameInScopedData
} from '@/lib/botDisplayName'
import { clearHubBotAppearanceForScope } from '@/lib/hubBotAppearance'
import {
  clearHubConversationPrefsForScope,
  clearLocalHubConversationEntries,
  clearLocalHubConversationPinned,
  clearLocalHubConversationRenamedTitle,
  getLocalHubConversationRenamedTitlesForScope,
  markLocalHubConversationHidden,
  setLocalHubConversationPinned,
  setLocalHubConversationRenamedTitle
} from '@/lib/hubConversationPrefs'
import {
  buildRichReceiptSummary,
  formatRichReceiptMessage,
  type HubRichActionReceipt
} from '@/lib/hubMessageParser'
import {
  abortDesktopHubScope,
  clearDesktopSessionFromMain,
  DESKTOP_VAULT_TOKEN_SENTINEL,
  getDesktopServerProfilesBridge,
  isDesktopVaultTokenSentinel,
  migrateAndHydrateDesktopVaultSessions,
  registerDesktopProxyEndpoint,
  removeDesktopProfileFromMain,
  saveDesktopSessionToVault,
  setDesktopActiveSelection,
  waitForDesktopSelection,
  stripTokensForDesktopLocalStorage,
  syncDesktopProfileToMain
} from '@/services/desktopHubVaultBridge'
import { setPromptTemplatesHubAdapter, usePromptStore } from './promptStore'

const STORAGE_KEY = 'botark.hub.client.v1'
const ACCESS_REFRESH_LEAD_MS = 60_000

export type ServerConnectionState =
  | 'idle'
  | 'probing'
  | 'connected'
  | 'offline'
  | 'reauth_required'
  | 'revoked'
  | 'error'

export interface PairedAccountSession {
  readonly accountId: string
  readonly tenantId: string
  readonly ownerId: string
  readonly deviceId: string
  readonly deviceName: string
  readonly deviceKeyFingerprint: string
  readonly sessionId: string
  readonly accessToken: string
  readonly refreshToken: string
  readonly accessExpiresAtMs: number
  readonly refreshExpiresAtMs: number
  readonly scopes: readonly string[]
  readonly pairedAtMs: number
  readonly authMode?: 'user_password' | 'pairing_token' | 'oauth'
  readonly refreshTransport?: HubRefreshTransport
  readonly csrfToken?: string
  readonly authState?: 'active' | 'reauth_required'
  readonly reauthReason?: string | null
  readonly mustChangePassword?: boolean
  readonly user?: HubUserProfile | null
}

export interface HubServerProfile {
  readonly id: string
  readonly displayName: string
  readonly endpointUrl: string
  readonly wsUrl: string
  readonly hubId: string | null
  readonly hubVersion: string | null
  readonly hubRuntime?: 'ts' | 'rust' | string | null
  readonly buildCommit?: string | null
  readonly hubUpdatedAt?: string | null
  readonly protocolVersion: string | null
  readonly minClientVersion: string | null
  readonly capabilities?: readonly string[]
  readonly negotiatedCapabilities?: readonly string[]
  readonly compatibility: HubHealthCompatibility | null
  readonly latencyMs: number | null
  readonly serverTimeMs: number | null
  readonly clockOffsetMs: number
  readonly tlsEnabled: boolean
  readonly userAuthEnabled?: boolean
  /** Server-controlled canonical origin (`BOTARK_HUB_PUBLIC_ORIGIN`) from Hub `/health` or `/handshake`. */
  readonly publicOrigin?: string | null
  /** Reversible endpoint migration snapshot (non-secret metadata only). */
  readonly previousEndpointUrl?: string | null
  readonly previousDisplayName?: string | null
  readonly endpointMigratedAtMs?: number | null
  readonly connectionState: ServerConnectionState
  readonly lastError: string | null
  readonly lastProbedAtMs: number | null
  readonly accounts: readonly PairedAccountSession[]
}

export interface OfflineOutboxItem {
  readonly attachmentIds?: readonly string[]
  readonly offlineQueuePolicy?: 'fail_closed' | 'queue_cancellable'
  readonly offlineQueueTtlMs?: number
  readonly idempotencyKey: string
  readonly conversationId: string
  readonly kind: 'message' | 'rich_action'
  readonly text: string
  readonly replyToMessageId?: string
  readonly mentions?: readonly BotRouteTuple[]
  readonly references?: readonly HubMessageReference[]
  readonly richEnvelopeId?: string
  readonly richActionSummary?: string
  readonly createdAtMs: number
  readonly reason: string
}

export interface OfflineNodeAlert {
  readonly conversationId: string
  readonly route: BotRouteTuple
  readonly nodeName: string
  readonly code: 'EXECUTION_NODE_OFFLINE'
  readonly message: string
  readonly pendingText: string
  readonly queueable?: boolean
  readonly occurredAtMs: number
}

export type RelayCancellationOutcome =
  | 'queued_cancelled'
  | 'remote_interrupted'
  | 'local_wait_aborted'
  | 'revoked_cancelled'

const SPECIFIC_CANCELLATION_OUTCOMES: ReadonlySet<RelayCancellationOutcome> = new Set([
  'queued_cancelled',
  'remote_interrupted',
  'revoked_cancelled'
])

/**
 * Resolve relay job cancellation outcome without ever downgrading a more specific
 * WS-delivered outcome (`queued_cancelled`, `remote_interrupted`, `revoked_cancelled`)
 * back to generic `local_wait_aborted`.
 */
export function resolveRelayCancellationOutcome(
  incoming?: RelayCancellationOutcome,
  existing?: RelayCancellationOutcome
): RelayCancellationOutcome {
  if (existing && SPECIFIC_CANCELLATION_OUTCOMES.has(existing)) {
    if (!incoming || incoming === 'local_wait_aborted') return existing
  }
  return incoming ?? existing ?? 'local_wait_aborted'
}

/**
 * Format user-facing Toast for local-node relay state transitions (`unslop-ui` #4).
 * Routine states (`queued`, `queued_offline`, `completed`, `cancelled`, etc.) are
 * already surfaced by the inline timeline card and return `null` to stay silent.
 * Never exposes raw English backend enums.
 */
export function formatRelayJobToastNotice(
  targetDisplayName: string,
  state: string,
  errorCode?: string,
  errorMessage?: string
): { readonly kind: 'warning'; readonly message: string } | null {
  const name = targetDisplayName.trim() || 'Bot'
  switch (state) {
    case 'failed':
    case 'timeout':
    case 'auth_expired':
    case 'node_offline': {
      const copy = formatDirectDmRelayError({ state, errorCode, errorMessage })
      return { kind: 'warning', message: `${name} ${copy.toastAction}` }
    }
    case 'revoked_cancelled':
      return { kind: 'warning', message: `${name} 已因权限变更停止执行` }
    case 'waiting_platform_approval':
      return { kind: 'warning', message: `${name} 需要你在目标平台确认审批` }
    default:
      return null
  }
}

export type { DirectDmRelayJobView }

export interface ScopedHubData {
  readonly hubId: string
  readonly accountId: string
  readonly previews: readonly HubConversationPreview[]
  readonly conversationsById: Record<string, HubConversationView>
  readonly messagesByConversationId: Record<string, readonly HubMessageView[]>
  readonly cursorsByConversationId: Record<string, string>
  readonly relayStateByConversationId?: Record<string, HubRoomRelayState>
  readonly directDmRelayJobsByConversationId?: Record<string, readonly DirectDmRelayJobView[]>
  readonly dismissedRelayJobIdsByConversationId?: Record<string, readonly string[]>
  readonly snapshotErrorByConversationId?: Record<string, string>
  readonly botGroups?: readonly HubBotGroupRecord[]
  readonly bots: readonly HubBotDirectoryItem[]
  /**
   * Local UI indicator for Grok bots revoked locally on Desktop whose Hub `PATCH false` is
   * still pending sync (`RHEA-941 P1-E`). Kept strictly separate from `bots` so authoritative
   * Hub directory snapshots are NEVER overwritten with optimistic `false`.
   */
  readonly pendingMainSessionRevokeByRouteKey?: Record<string, true>
  readonly workspaceList?: WorkspaceList
  readonly nodes: readonly HubExecutionNodeStatus[]
  readonly connectors?: readonly HubCloudConnectorView[]
  readonly policy: HubAccountCollaborationPolicy | null
  readonly workspaceContacts: readonly WorkspaceContactGrant[]
  readonly delegations: readonly HubDelegationView[]
  /** Rust Hub RHEA-680 `/api/hub/v1/collab/*` capability flag (`false` on legacy TS 18842 Hub). */
  readonly collabSupported?: boolean
  /** Active + recent terminal `FriendCollabRun` records from Rust Hub (RHEA-680/686). */
  readonly collabRuns?: readonly FriendCollabRun[]
  /** Persistent `FriendCollabThread` archive records (including legacy read-only projections). */
  readonly collabThreads?: readonly FriendCollabThread[]
  /** Optional active collab topic override selected per origin conversation (for "开启新主题"). */
  readonly activeTopicByConversationId?: Record<
    string,
    { readonly topicKey: string; readonly topicLabel?: string }
  >
  /** Monotonic config sequence cursor for Rust Hub `config.changed` / `config.invalidated` sync (P0-FE-4). */
  readonly configSeq?: number
  /** Per-entity monotonic version guard (`bot:<routeKey>`, `conv:<convId>`) to drop out-of-order WS frames. */
  readonly entityVersions?: Record<string, number>
  readonly offlineOutbox: readonly OfflineOutboxItem[]
  readonly activeConversationId: string | null
  readonly lastCollaborationImpact: HubCollaborationImpact | null
  readonly offlineNodeAlert: OfflineNodeAlert | null
  readonly authMe?: HubAuthMeResult | null
  readonly authDevices?: readonly HubManagedDevice[]
  readonly authDeviceTotalCount?: number
  readonly authDeviceCounts?: HubManagedDeviceCounts | null
  readonly authDeviceAuditCount?: number
  readonly lastSyncedAtMs: number | null
}

export interface PendingSwitchRequest {
  readonly targetProfileId: string
  readonly targetAccountId: string | null
  readonly fromLabel: string
  readonly toLabel: string
  readonly unsyncedCount: number
}

export type PendingEndpointMigrationMode =
  | 'same_hub_add_conflict'
  | 'edit_tls_downgrade'
  | 'revert_tls_downgrade'

export type PendingEndpointPublicOriginTrustSource =
  | 'existing_verified'
  | 'candidate_only'
  | 'conflict'
  | 'none'

export interface PendingEndpointMigration {
  readonly mode: PendingEndpointMigrationMode
  readonly existingProfileId: string
  readonly existingDisplayName: string
  readonly existingEndpointUrl: string
  readonly existingAccountCount: number
  readonly hubId: string
  readonly candidateDisplayName: string
  readonly candidateEndpointUrl: string
  /** Authoritative HTTPS `publicOrigin` attested by the existing trusted server, if known. */
  readonly existingCanonicalPublicOrigin: string | null
  /** HTTPS `publicOrigin` reported by the newly probed candidate endpoint, if any. */
  readonly candidateCanonicalPublicOrigin: string | null
  /** Trust provenance for `canonicalPublicOrigin` (never lets unauthenticated candidate override existing). */
  readonly publicOriginTrustSource: PendingEndpointPublicOriginTrustSource
  /** True when both existing and candidate declare conflicting HTTPS `publicOrigin` values. */
  readonly publicOriginConflict: boolean
  /** Trusted canonical HTTPS origin shown as canonical (`existing_verified` preferred; never an unverified 3rd-party redirect). */
  readonly canonicalPublicOrigin: string | null
  /** Default recommended endpoint (prefers `existing_verified` canonical HTTPS; never recommends TLS downgrade or conflicting unauthenticated redirect). */
  readonly recommendedEndpointUrl: string | null
  /** True when updating to `candidateEndpointUrl` would downgrade an existing HTTPS profile to cleartext HTTP. */
  readonly candidateIsTlsDowngrade: boolean
  /** Verified probe result for `candidateEndpointUrl`, if already probed. */
  readonly probedCandidate: HubHealthProbeResult | null
  readonly createdAtMs: number
}

export type SubmitServerEndpointResult =
  | {
      readonly ok: true
      readonly outcome:
        | 'created'
        | 'updated'
        | 'already_configured'
        | 'same_hub_conflict'
        | 'tls_downgrade_confirmation'
      readonly profileId: string
      readonly migration?: PendingEndpointMigration
    }
  | { readonly ok: false; readonly code?: string; readonly error: string }

export interface HubNotice {
  readonly id: number
  readonly kind: 'info' | 'success' | 'warning' | 'error'
  readonly text: string
}

/** RHEA-736: Cross-conversation / far-history navigation return stack entry (max depth 10). */
export interface NavigationReturnEntry {
  readonly hubId: string
  readonly profileId: string
  readonly conversationId: string
  readonly conversationTitle: string
  readonly anchorMessageId?: string
  readonly scrollTop: number
  readonly pushedAtMs: number
}

/** RHEA-736: Ephemeral per-conversation windowed context state when jumping to far history. */
export interface MessageContextWindowState {
  readonly conversationId: string
  readonly targetMessageId: string
  readonly targetSeq: number
  readonly targetDeleted: boolean
  readonly firstSeq: number | null
  readonly lastSeq: number | null
  readonly hasBefore: boolean
  readonly hasAfter: boolean
  readonly latestVisibleSeq: number
  readonly loadingBefore?: boolean
  readonly loadingAfter?: boolean
}

export interface PermalinkJumpRequest {
  readonly hubId?: string | null
  readonly conversationId: string
  readonly messageId: string
  readonly origin?: string | null
  readonly nonce: number
}

export interface AmbiguousPermalinkPrompt {
  readonly parsed: ParsedMessagePermalink
  readonly candidateProfileIds: readonly string[]
}

export type ActiveHubBotRunPhase = 'thinking' | 'replying' | 'consulting_friends'

export interface ActiveHubBotRun {
  readonly requestId: string
  readonly conversationId: string
  readonly botRouteKey: string
  readonly botDisplayName: string
  readonly providerId: HubPlatformId
  readonly phase: ActiveHubBotRunPhase
  readonly consultingTargetNames?: readonly string[]
  readonly startedAtMs: number
}

export function makeHubScopeKey(hubId: string, accountId: string): string {
  return `${hubId}::${accountId}`
}

function shredDeletedMessage(msg: HubMessageView, deletedAtMs?: number, updatedAtMs?: number): HubMessageView {
  // The metadata of a consultation card holds its question, file names and results.
  const { metadata: _erased, ...rest } = msg
  return {
    ...rest,
    status: 'deleted',
    text: '',
    attachments: [],
    references: [],
    deletedAtMs: deletedAtMs ?? msg.deletedAtMs,
    updatedAtMs: updatedAtMs !== undefined ? Math.max(msg.updatedAtMs, updatedAtMs) : msg.updatedAtMs
  }
}

/** The preview line after a deletion: the newest message that is left, or nothing. */
function withPreviewOfNewestLeft<P extends { lastMessagePreview?: string; lastMessageAuthor?: string }>(
  preview: P,
  messages: readonly HubMessageView[]
): P {
  const newest = messages.reduce<HubMessageView | undefined>(
    (best, m) => (m.status !== 'deleted' && (!best || m.seq >= best.seq) ? m : best),
    undefined
  )
  return { ...preview, lastMessagePreview: newest?.text.slice(0, 120) ?? '', lastMessageAuthor: newest?.authorId ?? '' }
}

function reconcileSnapshotWithExistingMessage(
  snap: HubMessageView,
  existing: HubMessageView
): HubMessageView {
  // Strict conversation & tenant boundary guard: never merge across conversations or tenants.
  if (existing.conversationId !== snap.conversationId) return snap
  if (snap.tenantId && existing.tenantId && existing.tenantId !== snap.tenantId) return snap

  // Terminal deletion is strictly irreversible: NEVER resurrect deleted text, attachments, or references.
  if (snap.status === 'deleted') {
    return shredDeletedMessage(
      snap,
      snap.deletedAtMs ?? existing.deletedAtMs,
      Math.max(snap.updatedAtMs, existing.updatedAtMs)
    )
  }
  if (existing.status === 'deleted') {
    return shredDeletedMessage(
      { ...snap, version: Math.max(snap.version, existing.version) },
      existing.deletedAtMs,
      existing.updatedAtMs
    )
  }

  // Authoritative monotonic version wins for active messages (protects newer WS edits from stale snapshots).
  if (existing.version > snap.version) {
    return {
      ...existing,
      tenantId: existing.tenantId || snap.tenantId,
      authorDisplayName: existing.authorDisplayName ?? snap.authorDisplayName,
      authorRoute: existing.authorRoute ?? snap.authorRoute,
      replyToMessageId: existing.replyToMessageId ?? snap.replyToMessageId,
      updatedAtMs: Math.max(existing.updatedAtMs, snap.updatedAtMs)
    }
  }
  return snap
}

export function mergeSnapshotMessages(
  snapshotMessages: readonly HubMessageView[],
  existingMessages: readonly HubMessageView[],
  scope?: { readonly conversationId?: string; readonly tenantId?: string }
): readonly HubMessageView[] {
  if (existingMessages.length === 0) return snapshotMessages
  const targetConvId = scope?.conversationId ?? snapshotMessages[0]?.conversationId
  const targetTenantId = scope?.tenantId ?? snapshotMessages.find((m) => Boolean(m.tenantId))?.tenantId

  const matchesScope = (m: HubMessageView): boolean => {
    if (targetConvId && m.conversationId !== targetConvId) return false
    if (targetTenantId && m.tenantId && m.tenantId !== targetTenantId) return false
    return true
  }

  const existingById = new Map<string, HubMessageView>()
  for (const existing of existingMessages) {
    if (!matchesScope(existing)) continue
    const prev = existingById.get(existing.messageId)
    existingById.set(
      existing.messageId,
      prev ? reconcileSnapshotWithExistingMessage(prev, existing) : existing
    )
  }

  const seenIds = new Set<string>()
  const mergedSnapshot: HubMessageView[] = []
  let maxSnapshotSeq = 0
  for (const snap of snapshotMessages) {
    seenIds.add(snap.messageId)
    if (snap.seq > maxSnapshotSeq) maxSnapshotSeq = snap.seq
    const existing = existingById.get(snap.messageId)
    mergedSnapshot.push(existing ? reconcileSnapshotWithExistingMessage(snap, existing) : snap)
  }

  const newerLive: HubMessageView[] = []
  for (const existing of existingById.values()) {
    if (existing.seq > maxSnapshotSeq && !seenIds.has(existing.messageId)) {
      newerLive.push(existing.status === 'deleted' ? shredDeletedMessage(existing) : existing)
    }
  }
  if (newerLive.length === 0) return mergedSnapshot
  return [...mergedSnapshot, ...newerLive].sort((a, b) => a.seq - b.seq || a.createdAtMs - b.createdAtMs)
}

export function createEmptyScopedHubData(hubId: string, accountId: string): ScopedHubData {
  return {
    hubId,
    accountId,
    previews: [],
    conversationsById: {},
    messagesByConversationId: {},
    cursorsByConversationId: {},
    bots: [],
    nodes: [],
    connectors: [],
    policy: null,
    workspaceContacts: [],
    delegations: [],
    collabSupported: undefined,
    collabRuns: [],
    collabThreads: [],
    activeTopicByConversationId: {},
    offlineOutbox: [],
    activeConversationId: null,
    lastCollaborationImpact: null,
    offlineNodeAlert: null,
    authMe: null,
    authDevices: [],
    authDeviceTotalCount: 0,
    authDeviceCounts: null,
    authDeviceAuditCount: 0,
    lastSyncedAtMs: null
  }
}

interface PersistedHubStateV1 {
  version: 1
  profiles: readonly HubServerProfile[]
  activeProfileId: string | null
  activeAccountId: string | null
  scopedData: Record<string, ScopedHubData>
}

function canonicalEndpointKey(rawUrl: string): string {
  const normalized = normalizeServerUrl(rawUrl)
  if (normalized.ok) {
    return normalized.endpointUrl.toLowerCase()
  }
  return rawUrl.trim().replace(/\/+$/, '').toLowerCase()
}

function isHttpsEndpoint(rawUrl: string): boolean {
  return canonicalEndpointKey(rawUrl).startsWith('https://')
}

export function resolveTrustedCanonicalPublicOrigin(
  rawPublicOrigin: string | null | undefined
): string | null {
  const normalized = normalizeControlledOrigin(rawPublicOrigin)
  if (!normalized) return null
  return normalized.startsWith('https://') ? normalized : null
}

function hasDistinctNonEmptyAccounts(a: HubServerProfile, b: HubServerProfile): boolean {
  if (a.accounts.length === 0 || b.accounts.length === 0) return false
  const aIds = new Set(a.accounts.map((acc) => acc.accountId))
  const bIds = new Set(b.accounts.map((acc) => acc.accountId))
  if (aIds.size !== bIds.size) return true
  for (const id of aIds) {
    if (!bIds.has(id)) return true
  }
  return false
}

function buildPendingEndpointMigration(params: {
  readonly mode: PendingEndpointMigrationMode
  readonly existing: HubServerProfile
  readonly candidateDisplayName: string
  readonly candidateEndpointUrl: string
  readonly probedCandidate: HubHealthProbeResult | null
  readonly existingCanonicalOverride?: string | null
}): PendingEndpointMigration {
  const existingCanonicalPublicOrigin = resolveTrustedCanonicalPublicOrigin(
    params.existingCanonicalOverride !== undefined
      ? params.existingCanonicalOverride
      : params.existing.publicOrigin
  )
  const candidateCanonicalPublicOrigin = resolveTrustedCanonicalPublicOrigin(
    params.probedCandidate?.publicOrigin
  )
  const existingIsHttps = isHttpsEndpoint(params.existing.endpointUrl)
  const candidateIsTlsDowngrade = existingIsHttps && !isHttpsEndpoint(params.candidateEndpointUrl)

  let canonicalPublicOrigin: string | null = null
  let publicOriginTrustSource: PendingEndpointPublicOriginTrustSource = 'none'
  let publicOriginConflict = false

  if (existingCanonicalPublicOrigin) {
    canonicalPublicOrigin = existingCanonicalPublicOrigin
    if (
      candidateCanonicalPublicOrigin &&
      canonicalEndpointKey(candidateCanonicalPublicOrigin) !==
        canonicalEndpointKey(existingCanonicalPublicOrigin)
    ) {
      publicOriginConflict = true
      publicOriginTrustSource = 'conflict'
    } else {
      publicOriginTrustSource = 'existing_verified'
    }
  } else if (
    candidateCanonicalPublicOrigin &&
    canonicalEndpointKey(candidateCanonicalPublicOrigin) ===
      canonicalEndpointKey(params.candidateEndpointUrl)
  ) {
    // Only surface an unauthenticated candidate's publicOrigin when it self-identifies
    // the exact candidate URL (never recommend a third-party redirect from an unverified /health).
    canonicalPublicOrigin = candidateCanonicalPublicOrigin
    publicOriginTrustSource = 'candidate_only'
  }

  const recommendedEndpointUrl =
    publicOriginTrustSource === 'existing_verified' || publicOriginTrustSource === 'conflict'
      ? existingCanonicalPublicOrigin
      : candidateIsTlsDowngrade
        ? null
        : canonicalPublicOrigin ?? params.candidateEndpointUrl

  return {
    mode: params.mode,
    existingProfileId: params.existing.id,
    existingDisplayName: params.existing.displayName,
    existingEndpointUrl: params.existing.endpointUrl,
    existingAccountCount: params.existing.accounts.length,
    hubId: params.probedCandidate?.hubId ?? params.existing.hubId ?? '',
    candidateDisplayName: params.candidateDisplayName.trim() || params.existing.displayName,
    candidateEndpointUrl: params.candidateEndpointUrl,
    existingCanonicalPublicOrigin,
    candidateCanonicalPublicOrigin,
    publicOriginTrustSource,
    publicOriginConflict,
    canonicalPublicOrigin,
    recommendedEndpointUrl,
    candidateIsTlsDowngrade,
    probedCandidate: params.probedCandidate,
    createdAtMs: Date.now()
  }
}

async function resolveAuthoritativeExistingPublicOrigin(
  existing: HubServerProfile
): Promise<string | null> {
  const fromProfile = resolveTrustedCanonicalPublicOrigin(existing.publicOrigin)
  if (fromProfile) return fromProfile
  if (!existing.hubId) return null
  try {
    const reprobed = await probeHubHealth(existing.endpointUrl)
    if (reprobed.hubId !== existing.hubId) return null
    return resolveTrustedCanonicalPublicOrigin(reprobed.publicOrigin)
  } catch {
    return null
  }
}

function transitionWebCookieAccountsOnEndpointChange(
  accounts: readonly PairedAccountSession[],
  nextEndpointUrl: string
): { readonly accounts: PairedAccountSession[]; readonly transitionedAccountIds: string[] } {
  const isWeb = !getDesktopServerProfilesBridge() && isOrdinaryWebBrowser()
  if (!isWeb || isSameOriginEndpoint(nextEndpointUrl)) {
    return { accounts: [...accounts], transitionedAccountIds: [] }
  }
  const transitionedAccountIds: string[] = []
  const nextAccounts = accounts.map((acc) => {
    if (acc.refreshTransport !== 'cookie') return acc
    transitionedAccountIds.push(acc.accountId)
    return {
      ...acc,
      accessToken: '',
      refreshToken: '',
      csrfToken: undefined,
      authState: 'reauth_required' as const,
      reauthReason: 'CROSS_ORIGIN_COOKIE_REAUTH_REQUIRED'
    }
  })
  return { accounts: nextAccounts, transitionedAccountIds }
}

function mergeAccountSessions(
  base: readonly PairedAccountSession[],
  incoming: readonly PairedAccountSession[]
): PairedAccountSession[] {
  const byAccount = new Map<string, PairedAccountSession>()
  for (const session of base) {
    byAccount.set(session.accountId, session)
  }
  for (const session of incoming) {
    const existing = byAccount.get(session.accountId)
    if (!existing || session.pairedAtMs >= existing.pairedAtMs) {
      byAccount.set(session.accountId, session)
    }
  }
  return [...byAccount.values()]
}

function scoreServerProfile(
  profile: HubServerProfile,
  activeProfileId: string | null,
  sameOriginKey: string | null
): number {
  let score = 0
  if (profile.id === activeProfileId) score += 100
  if (profile.accounts.length > 0) score += 50 + profile.accounts.length
  if (sameOriginKey && canonicalEndpointKey(profile.endpointUrl) === sameOriginKey) score += 20
  if (isHttpsEndpoint(profile.endpointUrl)) score += 15
  if (profile.hubId) score += 10
  if (profile.connectionState === 'connected') score += 5
  return score
}

/**
 * Deduplicates legacy duplicate server profiles safely:
 * - Never auto-merges profiles that hold distinct non-empty account sets (RHEA-759).
 * - Never downgrades TLS (`https://` -> `http://`) when collapsing duplicates (RHEA-759).
 * - Preserves same-origin empty-duplicate cleanup (RHEA-658).
 */
export function deduplicateServerProfiles(
  profiles: readonly HubServerProfile[],
  activeProfileId: string | null,
  sameOriginUrl: string | null = detectSameOriginServerUrl()
): { profiles: HubServerProfile[]; activeProfileId: string | null } {
  const sameOriginKey = sameOriginUrl ? canonicalEndpointKey(sameOriginUrl) : null
  const result: HubServerProfile[] = []
  const idRemap = new Map<string, string>()

  const findMatchIndex = (candidate: HubServerProfile): number => {
    const candKey = canonicalEndpointKey(candidate.endpointUrl)
    return result.findIndex((existing) => {
      if (hasDistinctNonEmptyAccounts(existing, candidate)) return false
      if (canonicalEndpointKey(existing.endpointUrl) === candKey) return true
      if (candidate.hubId && existing.hubId && candidate.hubId === existing.hubId) {
        // Only auto-collapse different endpoints for the same Hub if at least one side
        // has no accounts (legacy duplicate hygiene) so two populated profiles are never silently merged.
        if (existing.accounts.length > 0 && candidate.accounts.length > 0) return false
        return true
      }
      return false
    })
  }

  for (const rawProfile of profiles) {
    const normalized = normalizeServerUrl(rawProfile.endpointUrl)
    const profile: HubServerProfile = normalized.ok
      ? { ...rawProfile, endpointUrl: normalized.endpointUrl, wsUrl: normalized.wsUrl }
      : rawProfile

    const matchIdx = findMatchIndex(profile)
    if (matchIdx === -1) {
      result.push(profile)
      continue
    }

    const existing = result[matchIdx]!
    const existingScore = scoreServerProfile(existing, activeProfileId, sameOriginKey)
    const incomingScore = scoreServerProfile(profile, activeProfileId, sameOriginKey)
    const primary = incomingScore > existingScore ? profile : existing
    const secondary = incomingScore > existingScore ? existing : profile

    const primaryIsHttps = isHttpsEndpoint(primary.endpointUrl)
    const secondaryIsHttps = isHttpsEndpoint(secondary.endpointUrl)
    const preferSameOriginEndpoint =
      Boolean(sameOriginKey && canonicalEndpointKey(secondary.endpointUrl) === sameOriginKey) &&
      (!primaryIsHttps || secondaryIsHttps)
    const preferSecondaryHttps = !primaryIsHttps && secondaryIsHttps && !preferSameOriginEndpoint
    const useSecondaryEndpoint = preferSameOriginEndpoint || preferSecondaryHttps
    const mergedEndpointUrl = useSecondaryEndpoint ? secondary.endpointUrl : primary.endpointUrl
    const mergedWsUrl = useSecondaryEndpoint ? secondary.wsUrl : primary.wsUrl
    const mergedAccounts = mergeAccountSessions(secondary.accounts, primary.accounts)

    const merged: HubServerProfile = {
      ...secondary,
      ...primary,
      id: primary.id,
      endpointUrl: mergedEndpointUrl,
      wsUrl: mergedWsUrl,
      tlsEnabled: mergedEndpointUrl.startsWith('https://'),
      hubId: primary.hubId ?? secondary.hubId,
      hubVersion: primary.hubVersion ?? secondary.hubVersion,
      hubRuntime: primary.hubRuntime ?? secondary.hubRuntime ?? null,
      buildCommit: primary.buildCommit ?? secondary.buildCommit ?? null,
      hubUpdatedAt: primary.hubUpdatedAt ?? secondary.hubUpdatedAt ?? null,
      protocolVersion: primary.protocolVersion ?? secondary.protocolVersion,
      minClientVersion: primary.minClientVersion ?? secondary.minClientVersion,
      compatibility: primary.compatibility ?? secondary.compatibility,
      userAuthEnabled: Boolean(primary.userAuthEnabled || secondary.userAuthEnabled),
      publicOrigin:
        primary.publicOrigin !== undefined ? primary.publicOrigin : secondary.publicOrigin,
      previousEndpointUrl: primary.previousEndpointUrl ?? secondary.previousEndpointUrl ?? null,
      previousDisplayName: primary.previousDisplayName ?? secondary.previousDisplayName ?? null,
      endpointMigratedAtMs: primary.endpointMigratedAtMs ?? secondary.endpointMigratedAtMs ?? null,
      accounts: mergedAccounts
    }

    result[matchIdx] = merged
    idRemap.set(secondary.id, merged.id)
    for (const [oldId, mappedId] of idRemap.entries()) {
      if (mappedId === secondary.id) {
        idRemap.set(oldId, merged.id)
      }
    }
  }

  const nextActiveId = activeProfileId ? (idRemap.get(activeProfileId) ?? activeProfileId) : null
  const validActiveId =
    nextActiveId && result.some((p) => p.id === nextActiveId)
      ? nextActiveId
      : (result[0]?.id ?? null)

  return { profiles: result, activeProfileId: validActiveId }
}

function loadPersistedState(): Partial<PersistedHubStateV1> {
  if (typeof window === 'undefined' || !window.localStorage) return {}
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Partial<PersistedHubStateV1>
    if (parsed.version !== 1 || !Array.isArray(parsed.profiles)) return {}
    const deduped = deduplicateServerProfiles(parsed.profiles, parsed.activeProfileId ?? null)
    return {
      ...parsed,
      profiles: deduped.profiles,
      activeProfileId: deduped.activeProfileId
    }
  } catch {
    return {}
  }
}

function sanitizeProfilesForLocalStorage(
  profiles: readonly HubServerProfile[]
): readonly HubServerProfile[] {
  const desktopSanitized = stripTokensForDesktopLocalStorage(profiles)
  if (!isOrdinaryWebBrowser()) return desktopSanitized
  return desktopSanitized.map((profile) => {
    const crossOrigin = isCrossOriginWebEndpoint(profile.endpointUrl)
    return {
      ...profile,
      accounts: profile.accounts.map((acc) => {
        if (crossOrigin) {
          // NV-ISO-03: Cross-origin Web Hub sessions remain strictly pure in-memory.
          return {
            ...acc,
            accessToken: '',
            refreshToken: '',
            csrfToken: undefined
          }
        }
        if (acc.refreshTransport === 'cookie') {
          // RHEA-708 / RHEA-710: Cookie track NEVER writes accessToken or refreshToken to localStorage.
          return {
            ...acc,
            accessToken: '',
            refreshToken: ''
          }
        }
        return acc
      })
    }
  })
}

const NON_DESTRUCTIVE_SECURITY_BLOCK_CODES = new Set<string>([
  'COOKIE_TOSSING_DETECTED',
  'CSRF_INVALID',
  'ORIGIN_REQUIRED',
  'ORIGIN_SCHEME_MISMATCH',
  'FETCH_METADATA_REQUIRED',
  'CROSS_SITE_FORBIDDEN',
  'INVALID_PROXY_HEADER',
  'COOKIE_NOT_ALLOWED_ON_ROUTE',
  'DOWNGRADE_FORBIDDEN',
  'REQUEST_HEADER_FIELDS_TOO_LARGE'
])

function isNonDestructiveSecurityRejection(err: HubClientError): boolean {
  if (isRevokedAuthError(err)) return false
  if (NON_DESTRUCTIVE_SECURITY_BLOCK_CODES.has(err.code)) return true
  if (err.status === 400 || err.status === 403 || err.status === 431) return true
  return false
}

function isReauthRequiredError(err: HubClientError): boolean {
  if (err.status === 409 && err.code === 'COOKIE_REFRESH_DISABLED') return true
  if (err.status === 401 && err.code === 'REFRESH_COOKIE_MISSING') return true
  if (err.code === 'REFRESH_TOKEN_EXPIRED') return true
  if (
    err.code === 'CROSS_ORIGIN_COOKIE_REAUTH_REQUIRED' ||
    err.code === 'REFRESH_TOKEN_MISSING'
  ) {
    return true
  }
  return false
}

function isRevokedAuthError(err: HubClientError): boolean {
  if ([0, 502, 503, 504].includes(err.status)) return false
  if (isReauthRequiredError(err)) return false
  if (
    err.code === 'VAULT_SESSION_UNAVAILABLE' ||
    err.code === 'SAFE_STORAGE_UNAVAILABLE'
  ) {
    return false
  }
  if (
    err.code === 'REPLAY_DETECTED' ||
    err.code === 'DEVICE_REVOKED' ||
    err.code === 'USER_DISABLED' ||
    err.code === 'ACCOUNT_PENDING'
  ) {
    return true
  }
  if (err.status === 401) return true
  return false
}

function revokedReasonForError(err: HubClientError): string {
  if (err.code === 'USER_DISABLED' || err.code === 'ACCOUNT_PENDING') {
    return 'user_disabled'
  }
  return err.code.toLowerCase()
}

function persistState(state: Pick<HubConnectionStoreState, 'profiles' | 'activeProfileId' | 'activeAccountId' | 'scopedData'>): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    const sanitizedProfiles = sanitizeProfilesForLocalStorage(state.profiles)
    const payload: PersistedHubStateV1 = {
      version: 1,
      profiles: sanitizedProfiles,
      activeProfileId: state.activeProfileId,
      activeAccountId: state.activeAccountId,
      scopedData: state.scopedData
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
  } catch {
    /* ignore storage quota errors */
  }
}

// Runtime WebSocket & refresh-mutex handles (kept outside serializable Zustand state)
let activeWs: LiveHubWsHandle | null = null
let activeWsScope: string | null = null
export function wsRetryDelay(attempt: number): number {
  const ceiling = Math.min(60_000, 2000 * 2 ** Math.min(attempt, 5))
  return Math.round(ceiling * (0.5 + Math.random() / 2))
}

// A sleeping node can stay nominally online. Only freshness transitions affect availability.
function nodeGrantSignature(nodes: ScopedHubData['nodes'], now: number) {
  return JSON.stringify(nodes.map(n => JSON.stringify([
    n.accountId, n.nodeId, n.status, freshNode(n, now), [...n.exposedBotKeys].sort(),
    [...(n.catalogBotKeys ?? [])].sort(), [...(n.directDmBotKeys ?? [])].sort()
  ])).sort())
}

function visibleNodes(nodes: ScopedHubData['nodes'], visible: ScopedHubData['bots'],
  hubId: string, accountId: string, tenantId: string) {
  return nodes.filter(n => n.hubId === hubId && n.tenantId === tenantId).flatMap(n => {
    if (n.accountId === accountId) return [n]
    const allowed = (key: string) => visible.some(b => b.routeKey === key && b.executionNodeId === n.nodeId &&
      b.route.accountId === n.accountId && b.visibilityScope === 'shared_workspace')
    const exposedBotKeys = n.exposedBotKeys.filter(allowed)
    const catalogBotKeys = (n.catalogBotKeys ?? []).filter(allowed)
    const directDmBotKeys = (n.directDmBotKeys ?? []).filter(allowed)
    return exposedBotKeys.length || catalogBotKeys.length ? [{ ...n, exposedBotKeys, catalogBotKeys, directDmBotKeys }] : []
  })
}

let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null
let wsReconnectAttempt = 0
let wsManualClosed = false
let wsHealthListenersBound = false
const activeRunAbortControllers = new Map<string, AbortController>()
const refreshLocks = new Map<string, Promise<PairedAccountSession>>()
const collabCancelInFlight = new Set<string>()
const collabRetryInFlight = new Set<string>()
const collabThreadMutateInFlight = new Set<string>()
const collabRefreshDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
const relayJobReconcileInFlight = new Map<string, Promise<void>>()
const relayJobReconcileSeq = new Map<string, number>()
const relayJobTouchedDuringReconcile = new Map<string, Set<Set<string>>>()

function markRelayJobTouchedDuringReconcile(
  hubId: string,
  accountId: string,
  conversationId: string,
  jobId: string
): void {
  const activeSets = relayJobTouchedDuringReconcile.get(
    `${makeHubScopeKey(hubId, accountId)}::${conversationId}`
  )
  if (!activeSets) return
  for (const touched of activeSets) {
    touched.add(jobId)
  }
}
let noticeSeq = 1
let desktopVaultHydrated = false
let desktopVaultHydrationPromise: Promise<{
  readonly ok: boolean
  readonly migratedCount: number
  readonly hydratedCount: number
  readonly error?: string
}> | null = null

let activeWebAuthCoordinatorResetter: (() => void) | null = null

export function resetWebAuthCoordinatorStateForTest(): void {
  activeWebAuthCoordinatorResetter?.()
}

export function resetDesktopVaultHydrationGateForTest(): void {
  desktopVaultHydrated = false
  desktopVaultHydrationPromise = null
}

export function mergeCollabRunUpdate(
  existing: readonly FriendCollabRun[] | undefined,
  payload: CollabRunUpdatedPayload,
  expectedHubId: string
): FriendCollabRun[] {
  const list = existing ?? []
  if (
    (payload.callerRoute?.hubId && payload.callerRoute.hubId !== expectedHubId) ||
    (payload.targetRoute?.hubId && payload.targetRoute.hubId !== expectedHubId)
  ) {
    return [...list]
  }
  const prev = list.find((r) => r.runId === payload.runId)
  if (prev) {
    // Terminal states are strictly irreversible; also ignore stale out-of-order frames.
    if (!isFriendCollabRunActive(prev.state) && isFriendCollabRunActive(payload.state)) {
      return [...list]
    }
    if (payload.updatedAtMs < prev.updatedAtMs) {
      return [...list]
    }
  }
  const callerRouteKey = payload.callerRoute
    ? buildBotRouteKey(payload.callerRoute)
    : (prev?.callerRouteKey ?? '')
  const targetRouteKey = payload.targetRoute
    ? buildBotRouteKey(payload.targetRoute)
    : (prev?.targetRouteKey ?? '')
  const merged: FriendCollabRun = {
    runId: payload.runId,
    tenantId: prev?.tenantId ?? '',
    hubId: prev?.hubId ?? expectedHubId,
    collabThreadId: payload.collabThreadId,
    collabScopeKey: payload.collabScopeKey,
    ...(payload.batchId !== undefined
      ? { batchId: payload.batchId }
      : prev?.batchId !== undefined
        ? { batchId: prev.batchId }
        : {}),
    correlationId: prev?.correlationId ?? '',
    sourceConversationId: payload.sourceConversationId,
    sourceMessageId: payload.sourceMessageId,
    callerRoute: payload.callerRoute ?? prev?.callerRoute!,
    callerRouteKey,
    callerDisplayName: payload.callerDisplayName || prev?.callerDisplayName || '',
    targetRoute: payload.targetRoute ?? prev?.targetRoute!,
    targetRouteKey,
    targetDisplayName: payload.targetDisplayName || prev?.targetDisplayName || '',
    ...(payload.targetAccountAlias !== undefined
      ? { targetAccountAlias: payload.targetAccountAlias }
      : prev?.targetAccountAlias !== undefined
        ? { targetAccountAlias: prev.targetAccountAlias }
        : {}),
    initiatedByActorId: prev?.initiatedByActorId ?? '',
    topicKey: payload.topicKey || prev?.topicKey || 'default',
    turnIndex: payload.turnIndex ?? prev?.turnIndex ?? 1,
    state: payload.state,
    stageLabel: payload.stageLabel ?? prev?.stageLabel ?? payload.state,
    idempotencyKey: prev?.idempotencyKey ?? '',
    dedupKey: prev?.dedupKey ?? '',
    ...(prev?.retryOfRunId ? { retryOfRunId: prev.retryOfRunId } : {}),
    retryable: payload.retryable,
    ...(payload.errorCode !== undefined
      ? { errorCode: payload.errorCode }
      : prev?.errorCode !== undefined
        ? { errorCode: prev.errorCode }
        : {}),
    ...(prev?.errorMessage ? { errorMessage: prev.errorMessage } : {}),
    ...(payload.recoveryAction !== undefined
      ? { recoveryAction: payload.recoveryAction }
      : prev?.recoveryAction !== undefined
        ? { recoveryAction: prev.recoveryAction }
        : {}),
    ...(prev?.nativeWebUrl ? { nativeWebUrl: prev.nativeWebUrl } : {}),
    coreQuestion: prev?.coreQuestion ?? '',
    ...(prev?.replySummary !== undefined ? { replySummary: prev.replySummary } : {}),
    ...(prev?.outboundMessageId
      ? { outboundMessageId: prev.outboundMessageId }
      : !isFriendCollabRunActive(payload.state) &&
          payload.state !== 'completed' &&
          !isCollabRunRefused(payload) &&
          (!prev || isFriendCollabRunActive(prev.state) || prev.deliveryUnverified)
        ? { deliveryUnverified: true }
        : {}),
    ...(prev?.inboundMessageId ? { inboundMessageId: prev.inboundMessageId } : {}),
    ...(prev?.contextAudit ? { contextAudit: prev.contextAudit } : {}),
    ...(payload.forwardedAttachmentCount !== undefined
      ? { forwardedAttachmentCount: payload.forwardedAttachmentCount }
      : prev?.forwardedAttachmentCount !== undefined
        ? { forwardedAttachmentCount: prev.forwardedAttachmentCount }
        : {}),
    ...(prev?.forwardedAttachments !== undefined
      ? { forwardedAttachments: prev.forwardedAttachments }
      : {}),
    ...(payload.outputArtifactCount !== undefined
      ? { outputArtifactCount: payload.outputArtifactCount }
      : prev?.outputArtifactCount !== undefined
        ? { outputArtifactCount: prev.outputArtifactCount }
        : {}),
    ...(prev?.outputArtifacts !== undefined ? { outputArtifacts: prev.outputArtifacts } : {}),
    ...(payload.mediaDeliveryStatus !== undefined
      ? { mediaDeliveryStatus: payload.mediaDeliveryStatus }
      : prev?.mediaDeliveryStatus !== undefined
        ? { mediaDeliveryStatus: prev.mediaDeliveryStatus }
        : {}),
    ...(payload.unsupportedMediaReason !== undefined
      ? { unsupportedMediaReason: payload.unsupportedMediaReason }
      : prev?.unsupportedMediaReason !== undefined
        ? { unsupportedMediaReason: prev.unsupportedMediaReason }
        : {}),
    createdAtMs: prev?.createdAtMs ?? payload.startedAtMs ?? payload.updatedAtMs,
    ...(payload.startedAtMs !== undefined
      ? { startedAtMs: payload.startedAtMs }
      : prev?.startedAtMs !== undefined
        ? { startedAtMs: prev.startedAtMs }
        : {}),
    updatedAtMs: payload.updatedAtMs,
    ...(payload.completedAtMs !== undefined
      ? { completedAtMs: payload.completedAtMs }
      : prev?.completedAtMs !== undefined
        ? { completedAtMs: prev.completedAtMs }
        : {})
  }
  const next = prev
    ? list.map((r) => (r.runId === payload.runId ? merged : r))
    : [merged, ...list]
  next.sort((a, b) => (b.updatedAtMs - a.updatedAtMs) || b.runId.localeCompare(a.runId))
  return next.slice(0, 200)
}

export function mergeCollabThreadUpdate(
  existing: readonly FriendCollabThread[] | undefined,
  payload: CollabThreadUpdatedPayload,
  expectedHubId: string
): FriendCollabThread[] {
  const list = existing ?? []
  if (
    (payload.callerRoute?.hubId && payload.callerRoute.hubId !== expectedHubId) ||
    (payload.targetRoute?.hubId && payload.targetRoute.hubId !== expectedHubId)
  ) {
    return [...list]
  }
  const prev = list.find((t) => t.collabThreadId === payload.collabThreadId)
  if (prev && payload.updatedAtMs < prev.updatedAtMs) {
    return [...list]
  }
  const callerRouteKey = payload.callerRoute
    ? buildBotRouteKey(payload.callerRoute)
    : (prev?.callerRouteKey ?? '')
  const targetRouteKey = payload.targetRoute
    ? buildBotRouteKey(payload.targetRoute)
    : (prev?.targetRouteKey ?? '')
  const merged: FriendCollabThread = {
    collabThreadId: payload.collabThreadId,
    tenantId: prev?.tenantId ?? '',
    hubId: prev?.hubId ?? expectedHubId,
    collabScopeKey: payload.collabScopeKey,
    sourceConversationId: payload.sourceConversationId,
    backingConversationId: prev?.backingConversationId ?? '',
    callerRoute: payload.callerRoute ?? prev?.callerRoute!,
    callerRouteKey,
    callerDisplayName: prev?.callerDisplayName ?? payload.callerRoute?.botId ?? '',
    targetRoute: payload.targetRoute ?? prev?.targetRoute!,
    targetRouteKey,
    targetDisplayName: prev?.targetDisplayName ?? payload.targetRoute?.botId ?? '',
    ...(prev?.targetAccountAlias ? { targetAccountAlias: prev.targetAccountAlias } : {}),
    topicKey: payload.topicKey || prev?.topicKey || 'default',
    ...(payload.topicLabel !== undefined
      ? { topicLabel: payload.topicLabel }
      : prev?.topicLabel !== undefined
        ? { topicLabel: prev.topicLabel }
        : {}),
    permissionBoundaryHash: prev?.permissionBoundaryHash ?? '',
    status: payload.status,
    turnCount: payload.turnCount,
    memoryVersion: payload.memoryVersion,
    ...(payload.lastRunId !== undefined
      ? { lastRunId: payload.lastRunId }
      : prev?.lastRunId !== undefined
        ? { lastRunId: prev.lastRunId }
        : {}),
    ...(prev?.collabProviderSessionId ? { collabProviderSessionId: prev.collabProviderSessionId } : {}),
    ...(prev?.legacyDelegation ? { legacyDelegation: prev.legacyDelegation } : {}),
    createdByActorId: prev?.createdByActorId ?? '',
    createdAtMs: prev?.createdAtMs ?? payload.updatedAtMs,
    updatedAtMs: payload.updatedAtMs,
    ...(payload.archivedAtMs !== undefined
      ? { archivedAtMs: payload.archivedAtMs }
      : prev?.archivedAtMs !== undefined
        ? { archivedAtMs: prev.archivedAtMs }
        : {}),
    ...(payload.revokedAtMs !== undefined
      ? { revokedAtMs: payload.revokedAtMs }
      : prev?.revokedAtMs !== undefined
        ? { revokedAtMs: prev.revokedAtMs }
        : {}),
    ...(prev?.revokedReason ? { revokedReason: prev.revokedReason } : {})
  }
  const next = prev
    ? list.map((t) => (t.collabThreadId === payload.collabThreadId ? merged : t))
    : [merged, ...list]
  next.sort((a, b) => (b.updatedAtMs - a.updatedAtMs) || b.collabThreadId.localeCompare(a.collabThreadId))
  return next.slice(0, 200)
}

let wsGeneration = 0
let openingDirectDmInFlightCount = 0
let localConversationOpenSeq = 0
const localOpenedConvSeqByScope = new Map<string, Map<string, number>>()
const recordLocalConversationOpened = (scopeKey: string, conversationId: string): number => {
  const seq = ++localConversationOpenSeq
  let scopeMap = localOpenedConvSeqByScope.get(scopeKey)
  if (!scopeMap) {
    scopeMap = new Map()
    localOpenedConvSeqByScope.set(scopeKey, scopeMap)
  }
  scopeMap.set(conversationId, seq)
  return seq
}
let snapshotRequestSeq = 0
const explicitNavigationSeqByScope = new Map<string, number>()
const bumpExplicitNavigationSeq = (scopeKey: string): number => {
  const next = (explicitNavigationSeqByScope.get(scopeKey) ?? 0) + 1
  explicitNavigationSeqByScope.set(scopeKey, next)
  return next
}
const latestSnapshotReqSeqByConv = new Map<string, number>()
const beginSnapshotRequest = (_scopeKey: string, _conversationId: string): number => {
  return ++snapshotRequestSeq
}
const isLatestSnapshotRequest = (scopeKey: string, conversationId: string, seq: number): boolean =>
  seq > (latestSnapshotReqSeqByConv.get(`${scopeKey}::${conversationId}`) ?? 0)
function teardownActiveWs(manual = true): void {
  wsGeneration++
  wsManualClosed = manual
  if (wsReconnectTimer !== null) {
    clearTimeout(wsReconnectTimer)
    wsReconnectTimer = null
  }
  if (manual) {
    wsReconnectAttempt = 0
  }
  activeWsScope = null
  if (activeWs) {
    const handle = activeWs
    activeWs = null
    handle.close(1000, 'client_switch_or_disconnect')
  }
}

type HubSignInInput =
  | { username: string; password: string; deviceName: string }
  | { provider: 'google' | 'github'; invite?: string; signal: AbortSignal; hubId: string; endpointUrl: string }

export interface HubConnectionStoreState {
  readonly profiles: readonly HubServerProfile[]
  readonly activeProfileId: string | null
  readonly activeAccountId: string | null
  readonly scopedData: Record<string, ScopedHubData>
  readonly wsStatus: 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'revoked'
  readonly wsManualDisconnected: boolean
  readonly wsLastRevokeReason: string | null
  readonly syncing: boolean
  /** The scope whose Bot groups the last directory sync read. Not persisted: a saved list may be older than deletions here. */
  readonly botGroupsReadFor: string | null
  /**
   * Non-null while a WS reconnect / disconnect recovery is waiting for a fresh authoritative
   * `syncActiveHub()` directory snapshot (`RHEA-941 P1-E`). Prevents `useLocalDirectory` from
   * reconciling against a stale pre-disconnect `scope.bots` snapshot.
   */
  readonly directoryRefreshPendingFor: string | null
  readonly openingDirectDm: boolean
  readonly activeBotRunsByConversationId: Record<string, readonly ActiveHubBotRun[]>
  readonly pendingSwitch: PendingSwitchRequest | null
  readonly pendingEndpointMigration: PendingEndpointMigration | null
  readonly notice: HubNotice | null
  /** RHEA-736: In-memory cross-session / far-history return stack (never persisted). */
  readonly navigationReturnStack: readonly NavigationReturnEntry[]
  /** RHEA-736: Ephemeral per-scope message context windows (never persisted). */
  readonly contextWindowsByScope: Record<string, Record<string, MessageContextWindowState>>
  /** RHEA-736: Ephemeral per-scope resolved reference previews (never persisted; live ACL only). */
  readonly resolvedReferencesByScope: Record<string, Record<string, ResolvedMessageReferenceItem>>
  /** RHEA-736: Pending jump target for `LunaChatPane` to focus & highlight after routing/switch. */
  readonly pendingPermalinkJump: PermalinkJumpRequest | null
  /** RHEA-736: Multi-Hub origin disambiguation prompt (never auto-probes multiple hubs). */
  readonly ambiguousPermalinkPrompt: AmbiguousPermalinkPrompt | null

  // RHEA-736 Permalink, Context Pagination & Cross-Conversation Reference actions
  readonly pushNavigationReturn: (entry: Omit<NavigationReturnEntry, 'pushedAtMs'>) => void
  readonly popNavigationReturn: () => NavigationReturnEntry | null
  readonly clearNavigationReturnStack: () => void
  readonly setPendingPermalinkJump: (
    target: Omit<PermalinkJumpRequest, 'nonce'> | null
  ) => void
  readonly setAmbiguousPermalinkPrompt: (prompt: AmbiguousPermalinkPrompt | null) => void
  readonly loadMessageContext: (
    conversationId: string,
    messageId: string,
    options?: { readonly before?: number; readonly after?: number }
  ) => Promise<
    | {
        readonly ok: true
        readonly conversationId: string
        readonly targetMessageId: string
        readonly targetSeq: number
        readonly targetDeleted: boolean
      }
    | { readonly ok: false; readonly code?: string; readonly error: string }
  >
  readonly loadMoreContextHistory: (
    conversationId: string,
    direction: 'before' | 'after',
    limit?: number
  ) => Promise<{ readonly ok: boolean; readonly addedCount: number; readonly exitedWindow?: boolean }>
  readonly exitContextWindowMode: (conversationId: string) => Promise<void>
  readonly resolveMessageReferences: (
    references: readonly HubMessageReference[],
    maxPreviewChars?: number
  ) => Promise<Record<string, ResolvedMessageReferenceItem>>
  readonly invalidateResolvedReferencesForMessage: (
    conversationId: string,
    messageId: string
  ) => void
  readonly showNotice: (kind: HubNotice['kind'], text: string) => void
  readonly markExplicitNavigation: () => void

  // Active bot run lifecycle helpers
  readonly updateConversationActiveRun: (run: ActiveHubBotRun) => void
  readonly clearConversationActiveRun: (conversationId: string, requestId: string) => void
  readonly cancelConversationRuns: (conversationId: string) => Promise<void>

  // Helpers
  readonly getActiveScopeKey: () => string | null
  readonly getActiveScopedData: () => ScopedHubData | null
  readonly getActiveProfile: () => HubServerProfile | null
  readonly getActiveSession: () => PairedAccountSession | null

  // Server profile & connection lifecycle
  readonly addOrUpdateProfile: (input: {
    readonly id?: string
    readonly displayName: string
    readonly endpointUrl: string
  }) => { ok: true; profileId: string } | { ok: false; error: string }
  readonly submitServerEndpoint: (input: {
    readonly id?: string
    readonly displayName: string
    readonly endpointUrl: string
  }) => Promise<SubmitServerEndpointResult>
  readonly confirmPendingEndpointMigration: (options?: {
    readonly targetEndpointUrl?: string
    readonly allowExplicitLoopbackDowngrade?: boolean
    readonly updateDisplayName?: boolean
  }) => Promise<{ ok: true; profileId: string } | { ok: false; code?: string; error: string }>
  readonly cancelPendingEndpointMigration: () => void
  readonly requestRevertProfileEndpoint: (
    profileId: string
  ) => Promise<
    | { ok: true; requiresConfirmation: boolean; profileId: string }
    | { ok: false; code?: string; error: string }
  >
  readonly deduplicateProfiles: () => void
  readonly removeProfile: (profileId: string) => void
  readonly probeProfile: (profileId: string) => Promise<{ ok: true } | { ok: false; error: string }>
  readonly pairWithServer: (
    profileId: string,
    input: { readonly pairingToken: string; readonly deviceName: string }
  ) => Promise<{ ok: true; accountId: string; deviceId: string } | { ok: false; error: string }>
  readonly signIn: (profileId: string, input: HubSignInInput) => ReturnType<HubConnectionStoreState['loginWithPassword']>
  readonly loginWithPassword: (
    profileId: string,
    input: { readonly username: string; readonly password: string; readonly deviceName: string }
  ) => Promise<
    | {
        readonly ok: true
        readonly accountId: string
        readonly deviceId: string
        readonly user: HubUserProfile | null
        readonly mustChangePassword?: boolean
        readonly accountLabel?: string
        readonly authForPasswordChange?: HubAuthParams
      }
    | { readonly ok: false; readonly error: string; readonly code?: string; readonly status?: number }
  >
  readonly completeMandatoryPasswordChange: (profileId: string, accountId: string) => Promise<void>
  readonly refreshAuthDirectory: (query?: HubAuthDevicesQuery) => Promise<void>
  readonly revokeManagedDevice: (targetDeviceId: string) => Promise<boolean>
  readonly archiveManagedDevice: (targetDeviceId: string) => Promise<boolean>
  readonly archiveAllRevokedDevices: () => Promise<{ ok: boolean; archivedCount: number }>
  readonly logoutCurrentUser: () => Promise<boolean>
  readonly requestSwitchTarget: (profileId: string, accountId?: string | null) => boolean
  readonly confirmPendingSwitch: () => Promise<void>
  readonly cancelPendingSwitch: () => void
  readonly disconnectActive: () => void
  readonly reconnectActive: () => Promise<boolean>
  readonly refreshActiveToken: () => Promise<boolean>
  readonly revokeCurrentDevice: () => Promise<boolean>
  readonly handleReauthRequired: (hubId: string, accountId: string, reason: string) => void
  readonly clearReauthScopeAndSwitch: (profileId: string, accountId: string) => void
  readonly handleSessionRevoked: (hubId: string, accountId: string, reason: string) => void
  readonly hydrateDesktopVault: () => Promise<{
    readonly ok: boolean
    readonly migratedCount: number
    readonly hydratedCount: number
    readonly error?: string
  }>

  // Real data sync & messaging
  readonly workspaceAction: (action: WorkspaceAction) => Promise<void>
  /** Patch one of the current account's own desktop Bots. Does not refresh the directory. */
  readonly patchOwnLocalBot: (routeKey: string, change: LocalBotPatch) => Promise<LocalBotPatchResult>
  readonly changeLocalGrant: (action:
    | { kind: 'publish'; grants: LocalGrant[]; workspaceId?: string }
    | { kind: 'reconcile'; grants: LocalGrant[]; syncMetadata?: boolean }
    | { kind: 'scope'; keys: string[]; workspaceId?: string }
    | { kind: 'revoke'; keys: string[] }
    | { kind: 'tombstone'; routeKey: string }
  ) => Promise<void>
  readonly setMainSessionDirectDmAuth: (
    routeKey: string,
    enabled: boolean,
    localBinding?: { readonly localAccountId?: string; readonly selectedAgentId?: string }
  ) => Promise<{ ok: boolean; error?: string; pendingHubSync?: boolean; notice?: string }>
  readonly openDirectDm: (input: {
    readonly targetRoute: BotRouteTuple
    readonly targetRouteKey?: string
    readonly title?: string
    /**
     * Read-only check that the user is still waiting. When given, the DM only becomes active, read
     * and subscribed once its messages have loaded and this still returns true.
     */
    readonly shouldActivate?: () => boolean
  }) => Promise<{ ok: true; conversationId: string; created: boolean; activated: boolean } | { ok: false; error: string; code?: string }>
  readonly cancelDirectDmRelayJob: (
    conversationId: string,
    jobId: string
  ) => Promise<{ ok: boolean; cancellationOutcome?: string; error?: string }>
  readonly dismissDirectDmRelayJob: (conversationId: string, jobId: string) => void
  readonly reconcileConversationRelayJobs: (conversationId: string) => Promise<void>
  /** Send a Bot group request for `scopeKey` and put its result into that scope, unless the user has switched away. */
  readonly requestBotGroups: <T>(
    scopeKey: string,
    request: (auth: HubAuthParams) => Promise<T>,
    apply?: (scope: ScopedHubData, result: T) => Partial<ScopedHubData>
  ) => Promise<T>
  readonly refreshNodes: () => Promise<void>
  /** `quiet` is for automatic retries, which would otherwise repeat the same error notice. */
  readonly syncActiveHub: (options?: { readonly quiet?: boolean }) => Promise<void>
  readonly connectActiveWs: (conversationId?: string) => Promise<void>
  readonly selectConversation: (conversationId: string) => Promise<void>
  readonly continueConversationRelay: (conversationId: string) => Promise<boolean>
  readonly exportConversationFromHub: (
    conversationId: string,
    format: 'md' | 'json'
  ) => Promise<HubConversationExportResult | null>
  readonly createConversation: (input: {
    readonly kind: ConversationKind
    readonly title: string
    readonly botRoutes: readonly BotRouteTuple[]
    readonly groupMode?: 'auto' | 'manual'
    readonly maxTurns?: number
  }) => Promise<{ ok: true; conversationId: string } | { ok: false; error: string }>
  readonly sendMessage: (input: {
    readonly conversationId: string
    readonly text: string
    readonly replyToMessageId?: string
    readonly mentions?: readonly BotRouteTuple[]
    readonly attachmentIds?: readonly string[]
    readonly references?: readonly HubMessageReference[]
    /**
     * Explicit subset of current-turn attachmentIds authorized for Bot/collab execution
     * (`RHEA-731` / `RHEA-734`). When omitted, defaults to `attachmentIds`.
     * When passed explicitly (including `[]`), Rust `resolve_attachments_for_connector_run`
     * honors the exact subset without falling back to all message attachments.
     */
    readonly authorizedAttachmentIds?: readonly string[]
    /** Explicit offline queue policy (`fail_closed` default; `queue_cancellable` only on manual user click). */
    readonly offlineQueuePolicy?: 'fail_closed' | 'queue_cancellable'
    readonly offlineQueueTtlMs?: number
    /** routeKeys that the Hub asks instead of this chat's bot. */
    readonly consultTargets?: readonly string[]
  }) => Promise<{ ok: true; queued?: boolean; queuedOfflineJobId?: string } | { ok: false; error: string; code?: string }>
  /** Answers a consultation card. `binding` belongs to the content that was on screen. */
  readonly decideHubConsult: (input: {
    readonly conversationId: string
    readonly approvalId: string
    readonly decision: 'approved' | 'rejected'
    readonly binding?: string
  }) => Promise<boolean>
  readonly uploadAttachment: (
    conversationId: string,
    input: {
      readonly name: string
      readonly mimeType: string
      readonly dataBase64: string
      readonly width?: number
      readonly height?: number
      readonly origin?: WorkspaceOriginMetadata
      readonly idempotencyKey?: string
    }
  ) => Promise<
    | { ok: true; attachment: HubAttachmentSummary; deduplicated: boolean }
    | { ok: false; error: string; code?: string }
  >
  readonly loadConversationWorkspaces: (
    conversationId: string
  ) => Promise<{ ok: true; data: ConversationWorkspacesView } | { ok: false; error: string }>
  readonly enqueueOfflineMessage: (input: Parameters<typeof postHubMessage>[2] & {
    readonly conversationId: string
    readonly reason: string
  }) => void
  readonly editOfflineOutboxItem: (idempotencyKey: string, nextText: string) => void
  readonly removeOfflineOutboxItem: (idempotencyKey: string) => void
  readonly flushOfflineOutbox: () => Promise<{ delivered: number; failed: number }>
  readonly editMessage: (
    conversationId: string,
    messageId: string,
    nextText: string,
    expectedVersion: number
  ) => Promise<boolean>
  readonly deleteMessage: (conversationId: string, messageId: string) => Promise<boolean>
  readonly dispatchRichCardAction: (
    envelope: RichMessageEnvelope,
    request: InteractiveActionRequest
  ) => Promise<{ ok: true; queued?: boolean } | { ok: false; error: string }>
  readonly switchCollaborationMode: (
    mode: AccountCollaborationMode,
    workspaceId?: string
  ) => Promise<{ ok: true; impact: HubCollaborationImpact } | { ok: false; error: string }>
  readonly createDelegation: (input: {
    readonly sourceConversationId: string
    readonly targetRoute: BotRouteTuple
    readonly instruction: string
    readonly idempotencyKey?: string
  }) => Promise<
    | {
        ok: true
        delegation: HubDelegationView
        routingReceipt?: HubBotRouteReceipt
        deduplicated?: boolean
      }
    | { ok: false; error: string }
  >
  // RHEA-680 / RHEA-686 Rust Hub Background Friend Collaboration actions
  readonly refreshCollabState: (options?: {
    readonly sourceConversationId?: string
  }) => Promise<void>
  readonly fetchCollabThreadDetailById: (
    collabThreadId: string
  ) => Promise<
    { ok: true; data: GetCollabThreadDetailResponse } | { ok: false; error: string }
  >
  readonly cancelFriendCollabRun: (
    runId: string,
    reason?: string
  ) => Promise<
    | { ok: true; run: FriendCollabRun; alreadyTerminal: boolean; abortedUpstream: boolean }
    | { ok: false; error: string; code?: string }
  >
  readonly retryFriendCollabRun: (
    runId: string,
    topicKey?: string,
    /** Where to look the run up when it is not loaded, e.g. an old one opened from history. */
    collabThreadId?: string
  ) => Promise<
    | { ok: true; run: FriendCollabRun; deduplicated: boolean }
    | { ok: false; error: string; code?: string }
  >
  readonly createFriendCollabThread: (
    input: CreateCollabThreadRequest
  ) => Promise<
    | { ok: true; thread: FriendCollabThread; created: boolean }
    | { ok: false; error: string; code?: string }
  >
  readonly archiveFriendCollabThread: (
    collabThreadId: string,
    reason?: string
  ) => Promise<
    | { ok: true; thread: FriendCollabThread; changed: boolean }
    | { ok: false; error: string; code?: string }
  >
  readonly reopenFriendCollabThread: (
    collabThreadId: string
  ) => Promise<
    | { ok: true; thread: FriendCollabThread; changed: boolean }
    | { ok: false; error: string; code?: string }
  >
  readonly setConversationCollabTopic: (
    conversationId: string,
    topic: { readonly topicKey: string; readonly topicLabel?: string } | null
  ) => void
  readonly testBotDispatch: (
    conversationId: string,
    targetRoute: BotRouteTuple,
    text: string
  ) => Promise<{ ok: true; receipts: readonly HubBotRouteReceipt[] } | { ok: false; error: string; code?: string }>
  readonly renameHubBotConnector: (input: {
    readonly connectorId: string
    readonly route: BotRouteTuple
    readonly nextDisplayName: string
    readonly patch?: Omit<Parameters<typeof updateHubCloudConnectorConfig>[2], 'displayName' | 'alias'>
  }) => Promise<
    | { ok: true; connector: HubCloudConnectorView }
    | { ok: false; error: string; cause?: unknown }
  >
  readonly pinHubConversation: (
    conversationId: string,
    pinned: boolean
  ) => Promise<{ ok: true; pinned: boolean; mode: 'server' | 'local_only' } | { ok: false; error: string }>
  readonly renameHubConversation: (
    conversationId: string,
    rawTitle: string
  ) => Promise<{ ok: true; title: string; mode: 'server' | 'local_only' } | { ok: false; error: string }>
  readonly deleteHubConversation: (
    conversationId: string
  ) => Promise<{ ok: true; mode: 'server' | 'local_only' } | { ok: false; error: string }>
  readonly applyLiveWsEventForTest: (
    hubId: string,
    accountId: string,
    frame: {
      readonly conversationId: string
      readonly opaqueCursor: string
      readonly event: HubProjectedEvent
    }
  ) => void
  readonly dismissOfflineNodeAlert: () => void
  readonly clearNotice: () => void
}

const botRenameMutationEpochByKey = new Map<string, number>()
const configSyncDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>()

function readNumericVersion(
  payload: Record<string, unknown>,
  ...keys: string[]
): number | undefined {
  for (const key of keys) {
    const val = payload[key]
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return val
    }
  }
  return undefined
}

function isUnsupportedRouteError(err: unknown): boolean {
  return (
    err instanceof HubClientError &&
    (err.status === 404 || err.status === 405 || err.status === 501)
  )
}

/**
 * Rust Hub already implements `POST /api/hub/v1/conversations/{id}/pin`, so a `404`
 * there typically means the conversation does not exist (not an unsupported route).
 * Only degrade to local-only pin on explicit 405/501 or explicit route-unsupported codes.
 */
function isPinRouteUnsupportedError(err: unknown): boolean {
  if (!(err instanceof HubClientError)) return false
  if (err.status === 405 || err.status === 501) return true
  return (
    err.code === 'ROUTE_NOT_FOUND' ||
    err.code === 'UNSUPPORTED_ROUTE' ||
    err.code === 'NOT_IMPLEMENTED'
  )
}

const persisted = loadPersistedState()

export const useHubConnectionStore = create<HubConnectionStoreState>((set, get, api) => {
  const pushNotice = (kind: HubNotice['kind'], text: string) => {
    set({ notice: { id: ++noticeSeq, kind, text } })
  }

  const updateAndPersist = (
    updater: (state: HubConnectionStoreState) => Partial<HubConnectionStoreState>
  ) => {
    set((prev) => {
      const patch = updater(prev)
      const next = { ...prev, ...patch }
      persistState(next)
      return patch
    })
  }

  const purgeMemory = (scope: string) => {
    purgeWebBuildMemory(scope)
    purgeHubComposerMemory(scope)
  }

  // The originating tab owns persistence. Never echo a peer logout or write
  // stale profile snapshots back over the originating tab's removal.
  const forgetPeerScope = ({ hubId, accountId }: WebAuthScope, reason?: string) => {
    const key = makeHubScopeKey(hubId, accountId)
    const removeProfile = reason === 'profile_removed'
    const active = get().getActiveScopeKey() === key ||
      (removeProfile && get().getActiveProfile()?.hubId === hubId)
    if (removeProfile) purgeMemory(hubId)
    if (active) {
      teardownActiveWs(true)
      for (const ctrl of activeRunAbortControllers.values()) ctrl.abort()
      activeRunAbortControllers.clear()
      setPromptTemplatesHubAdapter(null)
    }
    set((st) => {
      const scopedData = { ...st.scopedData }
      for (const scope of Object.keys(scopedData)) {
        if (scope === key || (removeProfile && scope.startsWith(`${hubId}::`))) delete scopedData[scope]
      }
      const removedActive = removeProfile && st.getActiveProfile()?.hubId === hubId
      return {
        scopedData,
        profiles: st.profiles.filter((p) => !removeProfile || p.hubId !== hubId)
          .map((p) => p.hubId !== hubId ? p : {
            ...p, accounts: p.accounts.filter((a) => a.accountId !== accountId)
          }),
        ...(removedActive ? { activeProfileId: null } : {}),
        ...(active || removedActive ? {
          activeAccountId: null, activeBotRunsByConversationId: {},
          wsStatus: reason && !removeProfile ? 'revoked' as const : 'disconnected' as const,
          wsLastRevokeReason: reason ?? null,
          botGroupsReadFor: null
        } : {})
      }
    })
  }

  const applyPeerReauthRequired = ({ hubId, accountId }: WebAuthScope, reason: string) => {
    const key = makeHubScopeKey(hubId, accountId)
    clearPendingRefreshAttempt({ hubId, accountId })
    if (activeWsScope === key || get().getActiveScopeKey() === key) {
      teardownActiveWs(true)
      for (const ctrl of activeRunAbortControllers.values()) ctrl.abort()
      activeRunAbortControllers.clear()
    }
    // Branch 1 (reauth_required): clear in-memory access token & CSRF token ONLY;
    // strictly preserve scopedData, offlineOutbox, composerDrafts, and readingPositions.
    set((st) => ({
      ...(st.getActiveScopeKey() === key
        ? { wsStatus: 'disconnected' as const, botGroupsReadFor: null, activeBotRunsByConversationId: {} }
        : {}),
      profiles: st.profiles.map((p) => {
        if (p.hubId !== hubId) return p
        const hasTarget = p.accounts.some((a) => a.accountId === accountId)
        if (!hasTarget) return p
        return {
          ...p,
          connectionState: 'reauth_required' as const,
          lastError: `需要重新验证身份（${reason}），本地草稿与离线待发队列已安全保留。`,
          accounts: p.accounts.map((a) =>
            a.accountId !== accountId
              ? a
              : {
                  ...a,
                  accessToken: '',
                  refreshToken: a.refreshTransport === 'cookie' ? '' : a.refreshToken,
                  csrfToken: undefined,
                  authState: 'reauth_required' as const,
                  reauthReason: reason
                }
          )
        }
      })
    }))
  }

  const webAuth = createWebAuthTabCoordinator({
    ...(typeof window === 'undefined' || getDesktopServerProfilesBridge()
      ? { createChannel: () => null, enableStorageFallback: false } : {}),
    onScopePurged: purgeMemory,
    onLogout: (event) => forgetPeerScope(event, event.reason),
    onRevoked: (event) => forgetPeerScope(event, event.reason),
    onReauthRequired: (event) => applyPeerReauthRequired(event, event.reason),
    onRefreshed: (event) => {
      const saved = loadPersistedState().profiles?.find((p) => p.hubId === event.hubId)
      const persistedAcct = saved?.accounts.find((a) => a.accountId === event.accountId)
      set((st) => ({
        profiles: st.profiles.map((p) => {
          if (p.hubId !== event.hubId) return p
          if (saved && (p.id !== saved.id || p.endpointUrl !== saved.endpointUrl)) return p
          return {
            ...p,
            connectionState:
              p.connectionState === 'offline' || p.connectionState === 'reauth_required'
                ? 'connected'
                : p.connectionState,
            lastError: null,
            accounts: p.accounts.map((a) => {
              if (a.accountId !== event.accountId) return a
              const isCookieTrack =
                persistedAcct?.refreshTransport === 'cookie' || a.refreshTransport === 'cookie'
              if (isCookieTrack) {
                return {
                  ...a,
                  ...(persistedAcct
                    ? {
                        deviceId: persistedAcct.deviceId,
                        sessionId: persistedAcct.sessionId,
                        deviceKeyFingerprint: persistedAcct.deviceKeyFingerprint,
                        csrfToken: persistedAcct.csrfToken ?? a.csrfToken,
                        refreshExpiresAtMs: persistedAcct.refreshExpiresAtMs,
                        scopes: persistedAcct.scopes,
                        ...(persistedAcct.user ? { user: persistedAcct.user } : {})
                      }
                    : {}),
                  refreshTransport: 'cookie' as const,
                  accessToken: event.accessToken,
                  refreshToken: '',
                  accessExpiresAtMs: event.accessExpiresAtMs,
                  authState: 'active' as const,
                  reauthReason: null
                }
              }
              if (!persistedAcct || persistedAcct.accessToken !== event.accessToken) return a
              if (a.deviceId !== persistedAcct.deviceId) return a
              return persistedAcct
            })
          }
        })
      }))
    }
  })
  activeWebAuthCoordinatorResetter = () => webAuth.clearAllScopeStateForTests()

  const isScopeAccountActive = (hubId: string, accountId: string): boolean => {
    const state = get()
    const key = makeHubScopeKey(hubId, accountId)
    if (!state.scopedData[key]) return false
    const prof = state.profiles.find((p) => p.hubId === hubId)
    if (!prof) return false
    return prof.accounts.some((a) => a.accountId === accountId)
  }

  const updateScopeData = (
    hubId: string,
    accountId: string,
    updater: (prev: ScopedHubData) => ScopedHubData
  ) => {
    const key = makeHubScopeKey(hubId, accountId)
    updateAndPersist((state) => {
      const existing = state.scopedData[key] ?? createEmptyScopedHubData(hubId, accountId)
      return {
        scopedData: {
          ...state.scopedData,
          [key]: updater(existing)
        }
      }
    })
  }

  /** Adds a message, or replaces an older version of it. The same change may also arrive over WS. */
  const upsertMessage = (hubId: string, accountId: string, conversationId: string, msg: HubMessageView) =>
    updateScopeData(hubId, accountId, (prev) => {
      const list = prev.messagesByConversationId[conversationId] ?? []
      const known = list.find((m) => m.messageId === msg.messageId)
      if (known && (known.status === 'deleted' || known.version >= msg.version)) return prev
      const next = [...list.filter((m) => m !== known), msg].sort((a, b) => a.seq - b.seq)
      return {
        ...prev,
        messagesByConversationId: { ...prev.messagesByConversationId, [conversationId]: next },
        previews: prev.previews.map((p) =>
          p.conversationId === conversationId && msg.seq >= p.lastVisibleSeq
            ? {
                ...p,
                lastVisibleSeq: msg.seq,
                lastMessagePreview: msg.text.slice(0, 120),
                lastMessageAuthor: msg.authorId,
                lastActivityAtMs: msg.createdAtMs
              }
            : p
        )
      }
    })

  /**
   * Loads a conversation and makes it the active one: at once by default, or with `shouldActivate`
   * only after loading and only if that still returns true. Loaded data is always kept, but marking
   * it read and subscribing need the conversation to be the active one when the load finishes.
   * Resolves to whether it is.
   */
  const openConversation = async (
    conversationId: string,
    shouldActivate?: () => boolean
  ): Promise<boolean> => {
    const profile = get().getActiveProfile()
    const session = get().getActiveSession()
    if (!profile?.hubId || !session) return false
    if (session.mustChangePassword || session.user?.mustChangePassword) return false
    const hubId = profile.hubId
    const accountId = session.accountId
    const scopeKey = makeHubScopeKey(hubId, accountId)

    const activate = () => {
      bumpExplicitNavigationSeq(scopeKey)
      recordLocalConversationOpened(scopeKey, conversationId)
      set((st) => {
        const existingWins = st.contextWindowsByScope[scopeKey]
        if (!existingWins?.[conversationId]) return st
        const nextWins = { ...existingWins }
        delete nextWins[conversationId]
        return {
          contextWindowsByScope: {
            ...st.contextWindowsByScope,
            [scopeKey]: nextWins
          }
        }
      })
      updateScopeData(hubId, accountId, (prev) => ({
        ...prev,
        activeConversationId: conversationId,
        offlineNodeAlert:
          prev.offlineNodeAlert?.conversationId === conversationId ? prev.offlineNodeAlert : null
      }))
    }
    let pendingNavSeq: number | null = null
    if (!shouldActivate) {
      activate()
    } else if (shouldActivate()) {
      pendingNavSeq = bumpExplicitNavigationSeq(scopeKey)
    }

    let snapshot: Awaited<ReturnType<typeof fetchConversationSnapshot>> | undefined
    const snapReqSeq = beginSnapshotRequest(scopeKey, conversationId)
    try {
      const loaded = await runAuthed((auth) => fetchConversationSnapshot(auth, conversationId))
      if (!isScopeAccountActive(hubId, accountId)) {
        return false
      }
      snapshot = loaded
      const fresh = isLatestSnapshotRequest(scopeKey, conversationId, snapReqSeq)
      if (fresh) {
        latestSnapshotReqSeqByConv.set(`${scopeKey}::${conversationId}`, snapReqSeq)
        updateScopeData(hubId, accountId, (prev) => {
          let nextSnapshotErrors = prev.snapshotErrorByConversationId
          if (nextSnapshotErrors?.[conversationId]) {
            const copy = { ...nextSnapshotErrors }
            delete copy[conversationId]
            nextSnapshotErrors = copy
          }
          return {
            ...prev,
            conversationsById: {
              ...prev.conversationsById,
              [conversationId]: loaded.conversation
            },
            messagesByConversationId: {
              ...prev.messagesByConversationId,
              [conversationId]: mergeSnapshotMessages(
                loaded.messages,
                prev.messagesByConversationId[conversationId] ?? [],
                { conversationId, tenantId: session.tenantId }
              )
            },
            cursorsByConversationId: {
              ...prev.cursorsByConversationId,
              [conversationId]: loaded.resumeCursor
            },
            ...(nextSnapshotErrors !== prev.snapshotErrorByConversationId
              ? { snapshotErrorByConversationId: nextSnapshotErrors }
              : {}),
            ...(loaded.relayState
              ? {
                  relayStateByConversationId: {
                    ...(prev.relayStateByConversationId ?? {}),
                    [conversationId]: loaded.relayState
                  }
                }
              : {})
          }
        })
      }
    } catch (err) {
      const isRevoked = err instanceof HubClientError && isRevokedAuthError(err)
      if (
        !isRevoked &&
        isLatestSnapshotRequest(scopeKey, conversationId, snapReqSeq) &&
        isScopeAccountActive(hubId, accountId)
      ) {
        const errorText =
          err instanceof HubClientError ? err.friendlyMessage : '无法加载同步会话历史，请稍后重试'
        updateScopeData(hubId, accountId, (prev) => ({
          ...prev,
          snapshotErrorByConversationId: {
            ...(prev.snapshotErrorByConversationId ?? {}),
            [conversationId]: errorText
          }
        }))
        if (err instanceof HubClientError) {
          pushNotice('error', err.friendlyMessage)
        }
      }
    }

    // The user may have switched account or conversation while this loaded.
    if (get().getActiveScopeKey() !== scopeKey) return false
    if (shouldActivate) {
      if (!shouldActivate()) return false
      if (
        pendingNavSeq !== null &&
        (explicitNavigationSeqByScope.get(scopeKey) ?? 0) !== pendingNavSeq
      ) {
        return false
      }
      activate()
    } else if (get().scopedData[scopeKey]?.activeConversationId !== conversationId) {
      return false
    }
    if (!snapshot) return true

    const { conversation, resumeCursor } = snapshot
    updateScopeData(hubId, accountId, (prev) => ({
      ...prev,
      previews: prev.previews.map((p) =>
        p.conversationId === conversationId ? { ...p, unreadCount: 0 } : p
      )
    }))
    const ackSeq = Math.max(
      conversation.latestSeq,
      get().scopedData[scopeKey]?.conversationsById[conversationId]?.latestSeq ?? 0
    )
    if (ackSeq > 0) {
      void runAuthed((auth) =>
        ackHubCursor(auth, conversationId, ackSeq, ackSeq)
      ).catch(() => undefined)
    }
    if (activeWs && activeWsScope === scopeKey) {
      const effectiveCursor =
        get().scopedData[scopeKey]?.cursorsByConversationId[conversationId] ?? resumeCursor
      activeWs.subscribe(conversationId, effectiveCursor)
    }
    if (conversation.kind === 'dm') {
      void reconcileConversationRelayJobsForScope(hubId, accountId, conversationId)
    }
    return true
  }

  const reconcileConversationRelayJobsForScope = async (
    hubId: string,
    accountId: string,
    conversationId: string,
    options?: { readonly forceFresh?: boolean }
  ): Promise<void> => {
    const scopeKey = makeHubScopeKey(hubId, accountId)
    if (get().getActiveScopeKey() !== scopeKey) return
    const inflightKey = `${scopeKey}::${conversationId}`
    if (!options?.forceFresh) {
      const existing = relayJobReconcileInFlight.get(inflightKey)
      if (existing) {
        await existing
        return
      }
    }
    const reqSeq = (relayJobReconcileSeq.get(inflightKey) ?? 0) + 1
    relayJobReconcileSeq.set(inflightKey, reqSeq)

    const touchedDuring = new Set<string>()
    let activeSets = relayJobTouchedDuringReconcile.get(inflightKey)
    if (!activeSets) {
      activeSets = new Set()
      relayJobTouchedDuringReconcile.set(inflightKey, activeSets)
    }
    activeSets.add(touchedDuring)

    const task = (async () => {
      try {
        const serverJobs = await runAuthed((auth) =>
          fetchHubConversationRelayJobs(auth, conversationId)
        )
        // If a newer forced reconnect reconciliation superseded this request, discard stale results.
        if (relayJobReconcileSeq.get(inflightKey) !== reqSeq) return
        if (!isScopeAccountActive(hubId, accountId)) return
        const activeProfile = get().getActiveProfile()
        const nowMs = Date.now() + (activeProfile?.clockOffsetMs ?? 0)
        updateScopeData(hubId, accountId, (prev) => {
          const existingMap = prev.directDmRelayJobsByConversationId ?? {}
          const existingList = existingMap[conversationId] ?? []
          const nextList = reconcileRelayJobsWithServer({
            existingJobs: existingList,
            serverJobs,
            conversationId,
            touchedJobIdsDuringRequest: touchedDuring,
            nowMs
          })
          return {
            ...prev,
            directDmRelayJobsByConversationId: {
              ...existingMap,
              [conversationId]: nextList
            }
          }
        })
      } catch {
        // Keep existing local relay job state intact when reconciliation fails or returns malformed data.
      } finally {
        activeSets.delete(touchedDuring)
        if (activeSets.size === 0) {
          relayJobTouchedDuringReconcile.delete(inflightKey)
        }
        if (relayJobReconcileSeq.get(inflightKey) === reqSeq) {
          relayJobReconcileInFlight.delete(inflightKey)
        }
      }
    })()
    relayJobReconcileInFlight.set(inflightKey, task)
    await task
  }

  const scheduleDebouncedWsReconnect = (scopeKey: string, delayMs: number) => {
    if (wsManualClosed) return
    if (wsReconnectTimer !== null) {
      clearTimeout(wsReconnectTimer)
      wsReconnectTimer = null
    }
    wsReconnectTimer = setTimeout(() => {
      wsReconnectTimer = null
      const st = get()
      if (
        wsManualClosed ||
        st.wsManualDisconnected ||
        st.wsStatus === 'revoked' ||
        st.wsStatus === 'connected' ||
        st.wsStatus === 'connecting' ||
        st.getActiveScopeKey() !== scopeKey
      ) {
        return
      }
      void st.connectActiveWs(st.getActiveScopedData()?.activeConversationId ?? undefined)
    }, delayMs)
  }

  const maybeAutoReconnectWsAfterAuth = (profileId: string, accountId: string) => {
    const st = get()
    if (st.activeProfileId !== profileId || st.activeAccountId !== accountId) return
    if (wsManualClosed || st.wsManualDisconnected || st.wsStatus === 'revoked') return
    if (st.wsStatus === 'connected' || st.wsStatus === 'connecting') return
    const scopeKey = st.getActiveScopeKey()
    if (!scopeKey) return
    wsReconnectAttempt = 0
    set({ wsStatus: 'reconnecting', botGroupsReadFor: null })
    scheduleDebouncedWsReconnect(scopeKey, 120)
  }

  const bindWsHealthListeners = () => {
    if (wsHealthListenersBound) return
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    wsHealthListenersBound = true
    const tryHealthReconnect = () => {
      const st = get()
      if (wsManualClosed || st.wsManualDisconnected) return
      if (st.wsStatus === 'connected' || st.wsStatus === 'connecting' || st.wsStatus === 'revoked') {
        return
      }
      const scopeKey = st.getActiveScopeKey()
      if (!scopeKey) return
      if (wsReconnectTimer !== null) return
      set({ wsStatus: 'reconnecting', botGroupsReadFor: null })
      scheduleDebouncedWsReconnect(scopeKey, wsRetryDelay(wsReconnectAttempt))
    }
    window.addEventListener('online', tryHealthReconnect)
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          tryHealthReconnect()
        }
      })
    }
  }

  const hydrateVault: HubConnectionStoreState['hydrateDesktopVault'] = async () => {
    const bridge = getDesktopServerProfilesBridge()
    if (!bridge) {
      return { ok: true, migratedCount: 0, hydratedCount: 0 }
    }
    const summary = await migrateAndHydrateDesktopVaultSessions(get().profiles, bridge)
    if (!summary.storageAvailable) {
      pushNotice(
        'warning',
        `系统钥匙串加密（safeStorage）当前不可用，已暂停明文迁移并保留现有登录态：${summary.error ?? '请解锁系统钥匙串后重试'}`
      )
      return {
        ok: false,
        migratedCount: 0,
        hydratedCount: 0,
        error: summary.error
      }
    }
    if (summary.migratedScopes.length > 0 || summary.hydratedScopes.length > 0) {
      updateAndPersist(() => ({
        profiles: summary.updatedProfiles
      }))
      const active = get().getActiveProfile()
      if (active?.hubId) {
        setDesktopActiveSelection({
          hubId: active.hubId,
          accountId: get().activeAccountId
        })
      }
    }
    if (summary.failedScopes.length > 0) {
      pushNotice(
        'warning',
        `部分旧版凭据加密迁移未完成（已安全保留原登录态，未丢失凭据）：${summary.error ?? '请稍后重试'}`
      )
    }
    return {
      ok: summary.ok,
      migratedCount: summary.migratedScopes.length,
      hydratedCount: summary.hydratedScopes.length,
      ...(summary.error ? { error: summary.error } : {})
    }
  }

  const ensureDesktopVaultHydrated = async (): Promise<void> => {
    const bridge = getDesktopServerProfilesBridge()
    if (!bridge) return
    if (desktopVaultHydrated) {
      // Also re-hydrate if profiles were replaced (e.g. cold restart or test state reload)
      // with empty stripped tokens waiting to be re-bound from safeStorage.
      const hasUnhydratedEmptySession = get().profiles.some(
        (p) =>
          Boolean(p.hubId) &&
          p.accounts.some(
            (a) => a.accessToken === '' && a.refreshToken === ''
          )
      )
      if (!hasUnhydratedEmptySession) return
    }
    await get().hydrateDesktopVault()
  }

  const ensureValidAuth = async (
    profileId: string,
    accountId: string,
    forceRefresh = false
  ): Promise<{ profile: HubServerProfile; session: PairedAccountSession; auth: HubAuthParams }> => {
    if (getDesktopServerProfilesBridge()) {
      await ensureDesktopVaultHydrated()
    }
    const profile = get().profiles.find((p) => p.id === profileId)
    if (!profile) {
      throw new HubClientError(400, 'NOT_FOUND', '服务器配置不存在')
    }
    const session = profile.accounts.find((a) => a.accountId === accountId)
    if (!session) {
      throw new HubClientError(401, 'UNAUTHORIZED', '当前账号未完成设备配对')
    }
    // Fail-closed restart guard: if desktop safeStorage could not hydrate an empty-token
    // account, NEVER send an empty Bearer or empty refreshToken that would trigger
    // `handleSessionRevoked` and wipe the user's encrypted session.
    if (
      getDesktopServerProfilesBridge() &&
      !session.accessToken.trim() &&
      !session.refreshToken.trim()
    ) {
      throw new HubClientError(
        401,
        'VAULT_SESSION_UNAVAILABLE',
        '桌面加密会话暂不可用（请解锁系统钥匙串后重试，或重新登录该服务器）。'
      )
    }
    // Branch 1 read-only guard: while awaiting explicit user re-auth, never fire outbound requests
    if (session.authState === 'reauth_required') {
      const reason = session.reauthReason || 'COOKIE_REFRESH_DISABLED'
      throw new HubClientError(
        409,
        reason,
        '当前会话需要重新验证身份（草稿与离线待发队列已安全保留）。'
      )
    }
    const serverNow = Date.now() + profile.clockOffsetMs
    // Natural refresh token expiry on Cookie track transitions honestly to Branch 1 (`reauth_required`)
    if (
      session.refreshTransport === 'cookie' &&
      Number.isFinite(session.refreshExpiresAtMs) &&
      session.refreshExpiresAtMs > 0 &&
      serverNow >= session.refreshExpiresAtMs
    ) {
      if (profile.hubId) {
        get().handleReauthRequired(profile.hubId, accountId, 'REFRESH_TOKEN_EXPIRED')
      }
      throw new HubClientError(
        401,
        'REFRESH_TOKEN_EXPIRED',
        '会话刷新凭证已自然过期，请重新验证身份（草稿与离线待发队列已安全保留）。'
      )
    }

    const needsRefresh =
      forceRefresh ||
      !session.accessToken.trim() ||
      session.accessExpiresAtMs - serverNow <= ACCESS_REFRESH_LEAD_MS

    let currentSession = session
    if (needsRefresh) {
      const lockKey = `${profile.id}::${accountId}`
      let pending = refreshLocks.get(lockKey)
      if (!pending) {
        pending = (async () => {
          const desktopBridge = getDesktopServerProfilesBridge()
          if (
            desktopBridge &&
            profile.hubId &&
            (isDesktopVaultTokenSentinel(session.accessToken) ||
              isDesktopVaultTokenSentinel(session.refreshToken))
          ) {
            const refreshed = await desktopBridge.refreshSession({
              hubId: profile.hubId,
              accountId,
              useUserAuthEndpoint:
                session.authMode === 'user_password' || Boolean(profile.userAuthEnabled)
            })
            if (!refreshed.ok) {
              throw desktopAuthFailure(refreshed)
            }
            const nextSession: PairedAccountSession = {
              ...session,
              deviceId: refreshed.session.deviceId ?? session.deviceId,
              sessionId: refreshed.session.sessionId ?? session.sessionId,
              deviceKeyFingerprint:
                refreshed.session.deviceKeyFingerprint ?? session.deviceKeyFingerprint,
              accessToken: DESKTOP_VAULT_TOKEN_SENTINEL,
              refreshToken: DESKTOP_VAULT_TOKEN_SENTINEL,
              accessExpiresAtMs:
                refreshed.session.accessExpiresAtMs ?? session.accessExpiresAtMs,
              refreshExpiresAtMs:
                refreshed.session.refreshExpiresAtMs ?? session.refreshExpiresAtMs,
              scopes:
                refreshed.session.scopes.length > 0 ? refreshed.session.scopes : session.scopes,
              ...(refreshed.user ? { user: refreshed.user as unknown as HubUserProfile } : {})
            }
            updateAndPersist((st) => ({
              profiles: st.profiles.map((p) =>
                p.id !== profile.id
                  ? p
                  : {
                      ...p,
                      connectionState: p.connectionState === 'offline' ? 'connected' : p.connectionState,
                      accounts: p.accounts.map((a) =>
                        a.accountId === accountId ? nextSession : a
                      )
                    }
              )
            }))
            return nextSession
          }

          const assertStillPaired = () => {
            const paired = get().profiles.find((p) => p.id === profile.id && p.hubId === profile.hubId)
              ?.accounts.some((a) => a.accountId === accountId && a.deviceId === session.deviceId)
            if (!paired) throw new Error('会话已退出或设备已更换。')
          }

          const commitJsonSession = (
            baseSession: PairedAccountSession,
            refreshed: Awaited<ReturnType<typeof refreshHubSession>>
          ): PairedAccountSession => {
            const nextSession: PairedAccountSession = {
              ...baseSession,
              deviceId: refreshed.device.deviceId,
              sessionId: refreshed.device.sessionId,
              deviceKeyFingerprint: refreshed.device.deviceKeyFingerprint,
              accessToken: refreshed.accessToken,
              refreshToken: refreshed.refreshToken,
              refreshTransport: 'json',
              csrfToken: undefined,
              authState: 'active',
              reauthReason: null,
              accessExpiresAtMs:
                typeof refreshed.accessExpiresAtMs === 'number'
                  ? refreshed.accessExpiresAtMs
                  : refreshed.device.accessExpiresAtMs,
              refreshExpiresAtMs:
                typeof refreshed.refreshExpiresAtMs === 'number'
                  ? refreshed.refreshExpiresAtMs
                  : refreshed.device.refreshExpiresAtMs,
              scopes: refreshed.device.scopes,
              ...(refreshed.user ? { user: refreshed.user } : {})
            }
            updateAndPersist((st) => ({
              profiles: st.profiles.map((p) =>
                p.id !== profile.id
                  ? p
                  : {
                      ...p,
                      connectionState:
                        p.connectionState === 'offline' || p.connectionState === 'reauth_required'
                          ? 'connected'
                          : p.connectionState,
                      lastError: null,
                      accounts: p.accounts.map((a) =>
                        a.accountId === accountId ? nextSession : a
                      )
                    }
              )
            }))
            return nextSession
          }

          const commitCookieSession = (
            baseSession: PairedAccountSession,
            refreshed: Awaited<ReturnType<typeof refreshHubSession>>
          ): PairedAccountSession => {
            const nextCsrf = refreshed.csrfToken?.trim()
            if (refreshed.cookieRefreshActive !== true || !nextCsrf) {
              throw new HubClientError(
                502,
                'INVALID_AUTH_RESPONSE',
                '服务器 Cookie 刷新响应缺少有效 cookieRefreshActive 或 csrfToken。'
              )
            }
            const nextSession: PairedAccountSession = {
              ...baseSession,
              deviceId: refreshed.device.deviceId,
              sessionId: refreshed.device.sessionId,
              deviceKeyFingerprint: refreshed.device.deviceKeyFingerprint,
              accessToken: refreshed.accessToken,
              refreshToken: '',
              refreshTransport: 'cookie',
              csrfToken: nextCsrf,
              authState: 'active',
              reauthReason: null,
              accessExpiresAtMs:
                typeof refreshed.accessExpiresAtMs === 'number'
                  ? refreshed.accessExpiresAtMs
                  : refreshed.device.accessExpiresAtMs,
              refreshExpiresAtMs:
                typeof refreshed.refreshExpiresAtMs === 'number'
                  ? refreshed.refreshExpiresAtMs
                  : refreshed.device.refreshExpiresAtMs,
              scopes: refreshed.device.scopes,
              ...(refreshed.user ? { user: refreshed.user } : {})
            }
            // Atomically persists sanitized profile (erasing any legacy localStorage accessToken/refreshToken)
            updateAndPersist((st) => ({
              profiles: st.profiles.map((p) =>
                p.id !== profile.id
                  ? p
                  : {
                      ...p,
                      connectionState:
                        p.connectionState === 'offline' || p.connectionState === 'reauth_required'
                          ? 'connected'
                          : p.connectionState,
                      lastError: null,
                      accounts: p.accounts.map((a) =>
                        a.accountId === accountId ? nextSession : a
                      )
                    }
              )
            }))
            return nextSession
          }

          const rotate = async (baseSession: PairedAccountSession) => {
            assertStillPaired()
            const latestProfile = get().profiles.find((p) => p.id === profile.id) ?? profile
            const isAlreadyCookieTrack =
              baseSession.refreshTransport === 'cookie' &&
              isOrdinaryWebBrowser() &&
              isSameOriginEndpoint(latestProfile.endpointUrl)
            const shouldAttemptOneWayUpgrade =
              !isAlreadyCookieTrack &&
              Boolean(baseSession.refreshToken.trim()) &&
              isSameOriginWebCookieEligible(latestProfile.endpointUrl, latestProfile.capabilities)

            // Track 1: Regular HttpOnly Cookie refresh (NEVER send refreshToken in body)
            if (isAlreadyCookieTrack && latestProfile.hubId) {
              const scope = { hubId: latestProfile.hubId, accountId }
              const attempt = getOrCreatePendingRefreshAttempt(scope, {
                mode: 'cookie',
                deviceId: baseSession.deviceId
              })
              try {
                const refreshed = await refreshHubSession(
                  latestProfile.endpointUrl,
                  latestProfile.clockOffsetMs,
                  {
                    refreshTransport: 'cookie',
                    deviceId: baseSession.deviceId,
                    publicKeyFingerprint: baseSession.deviceKeyFingerprint,
                    accountId,
                    csrfToken: baseSession.csrfToken,
                    idempotencyKey: attempt.attemptId
                  },
                  true
                )
                clearPendingRefreshAttempt(scope)
                assertStillPaired()
                return commitCookieSession(baseSession, refreshed)
              } catch (err) {
                if (err instanceof HubClientError && err.code === 'NETWORK_ERROR') {
                  // Preserve tab-local sessionStorage Idempotency-Key for <=15s single retry (NV-REC-01);
                  // if this was already the retry attempt, clear slot immediately.
                  if (attempt.isRetry) {
                    clearPendingRefreshAttempt(scope)
                  }
                } else {
                  // Terminal HTTP error (401/403/409/400/431): clear sessionStorage slot immediately
                  clearPendingRefreshAttempt(scope)
                }
                throw err
              }
            }

            // Track 2: One-way hot migration Json -> Cookie (atomic localStorage erasure ONLY on 200 + cookieRefreshActive + csrfToken)
            if (shouldAttemptOneWayUpgrade && latestProfile.hubId) {
              const scope = { hubId: latestProfile.hubId, accountId }
              const attempt = getOrCreatePendingRefreshAttempt(scope, {
                mode: 'upgrade',
                deviceId: baseSession.deviceId
              })
              try {
                const refreshed = await refreshHubSession(
                  latestProfile.endpointUrl,
                  latestProfile.clockOffsetMs,
                  {
                    refreshTransport: 'cookie',
                    refreshToken: baseSession.refreshToken,
                    deviceId: baseSession.deviceId,
                    publicKeyFingerprint: baseSession.deviceKeyFingerprint,
                    accountId,
                    idempotencyKey: attempt.attemptId
                  },
                  true
                )
                clearPendingRefreshAttempt(scope)
                assertStillPaired()
                if (refreshed.cookieRefreshActive === true && refreshed.csrfToken?.trim()) {
                  return commitCookieSession(baseSession, refreshed)
                }
                // Server did not confirm Cookie activation: keep legacy JSON token intact without erasing RT_0
                if (refreshed.refreshToken) {
                  return commitJsonSession(baseSession, refreshed)
                }
                throw new HubClientError(
                  502,
                  'INVALID_AUTH_RESPONSE',
                  '服务器未确认 Cookie 热迁移激活，已保留原有 JSON 会话。'
                )
              } catch (err) {
                if (err instanceof HubClientError && err.code === 'NETWORK_ERROR') {
                  // Lost response during Json -> Cookie upgrade (NV-REC-08): keep RT_0 AND sessionStorage Idempotency-Key
                  if (attempt.isRetry) {
                    clearPendingRefreshAttempt(scope)
                  }
                  throw err
                }
                clearPendingRefreshAttempt(scope)
                // If server switched to `drain`/`disabled` before upgrade, server returns 409 COOKIE_REFRESH_DISABLED
                // WITHOUT rotating RT_0: keep RT_0 untouched, strip advertised capability, and stay on JSON track.
                if (
                  err instanceof HubClientError &&
                  err.status === 409 &&
                  err.code === 'COOKIE_REFRESH_DISABLED'
                ) {
                  updateAndPersist((st) => ({
                    profiles: st.profiles.map((p) =>
                      p.id !== latestProfile.id
                        ? p
                        : {
                            ...p,
                            capabilities: (p.capabilities ?? []).filter(
                              (c) => c !== AUTH_COOKIE_REFRESH_CAPABILITY
                            )
                          }
                    )
                  }))
                  const jsonRefreshed = await refreshHubSession(
                    latestProfile.endpointUrl,
                    latestProfile.clockOffsetMs,
                    {
                      refreshToken: baseSession.refreshToken,
                      deviceId: baseSession.deviceId,
                      publicKeyFingerprint: baseSession.deviceKeyFingerprint
                    },
                    baseSession.authMode === 'user_password' || Boolean(latestProfile.userAuthEnabled)
                  )
                  assertStillPaired()
                  return commitJsonSession(baseSession, jsonRefreshed)
                }
                throw err
              }
            }

            // Track 3: Standard legacy JSON refresh (Electron / cross-origin Web / disabled mode)
            // Fail non-destructively if refreshToken is empty (e.g. Cookie-track session moved cross-origin)
            // so we NEVER send an empty refreshToken that triggers a destructive 401 handleSessionRevoked.
            if (!baseSession.refreshToken.trim()) {
              const reason =
                baseSession.refreshTransport === 'cookie'
                  ? 'CROSS_ORIGIN_COOKIE_REAUTH_REQUIRED'
                  : 'REFRESH_TOKEN_MISSING'
              throw new HubClientError(
                409,
                reason,
                '原有浏览器 Cookie 无法跨源复用，已安全保留草稿与离线待发消息，请重新验证身份。'
              )
            }
            const refreshed = await refreshHubSession(
              latestProfile.endpointUrl,
              latestProfile.clockOffsetMs,
              {
                refreshToken: baseSession.refreshToken,
                deviceId: baseSession.deviceId,
                publicKeyFingerprint: baseSession.deviceKeyFingerprint
              },
              baseSession.authMode === 'user_password' || Boolean(latestProfile.userAuthEnabled)
            )
            assertStillPaired()
            return commitJsonSession(baseSession, refreshed)
          }

          if (desktopBridge || !profile.hubId || typeof window === 'undefined') return rotate(session)

          const crossOriginWeb = isCrossOriginWebEndpoint(profile.endpointUrl)
          // Web Locks and BroadcastChannel use independent queues. Re-read the
          // existing Web session under lock (preserving in-memory tokens when Cookie or cross-origin).
          const readPersistedSession = () =>
            loadPersistedState()
              .profiles?.find(
                (p) =>
                  p.id === profile.id &&
                  p.hubId === profile.hubId &&
                  p.endpointUrl === profile.endpointUrl
              )
              ?.accounts.find((a) => a.accountId === accountId && a.deviceId === session.deviceId)
          const readInMemorySession = () =>
            get()
              .profiles.find((p) => p.id === profile.id)
              ?.accounts.find((a) => a.accountId === accountId && a.deviceId === session.deviceId)

          const result = await webAuth.runSerializedRefresh({
            hubId: profile.hubId,
            accountId,
            forceRefresh,
            staleAccessToken: session.accessToken,
            minRemainingTtlMs: 0,
            getCurrentAccessState: () => {
              const inMem = readInMemorySession()
              if (
                inMem &&
                (inMem.refreshTransport === 'cookie' || crossOriginWeb) &&
                inMem.accessToken.trim()
              ) {
                return inMem
              }
              return readPersistedSession() ?? inMem
            },
            performRefresh: async () => {
              const persistedSession = readPersistedSession()
              if (!persistedSession && loadPersistedState().profiles) {
                throw new Error('其他标签已退出或更换设备。')
              }
              const inMem = readInMemorySession() ?? session
              let effectiveSession: PairedAccountSession
              if (!persistedSession) {
                effectiveSession = inMem
              } else if (crossOriginWeb) {
                // Cross-origin Web strips tokens from localStorage; keep live in-memory tokens
                effectiveSession = {
                  ...persistedSession,
                  accessToken: inMem.accessToken,
                  refreshToken: inMem.refreshToken
                }
              } else if (persistedSession.refreshTransport === 'cookie') {
                effectiveSession = {
                  ...persistedSession,
                  accessToken: inMem.accessToken,
                  refreshToken: '',
                  csrfToken: persistedSession.csrfToken ?? inMem.csrfToken
                }
              } else {
                effectiveSession = persistedSession
              }
              const rotated = await rotate(effectiveSession)
              return {
                accessToken: rotated.accessToken,
                accessExpiresAtMs: rotated.accessExpiresAtMs,
                localResult: rotated
              }
            }
          })
          assertStillPaired()
          if (result.localResult) return result.localResult

          // Reused short-lived accessToken broadcast from a peer tab (NV-ISO-01)
          const persistedAfter = readPersistedSession()
          const inMemAfter = readInMemorySession() ?? session
          const isCookieOrMemory =
            persistedAfter?.refreshTransport === 'cookie' ||
            inMemAfter.refreshTransport === 'cookie' ||
            crossOriginWeb

          if (isCookieOrMemory) {
            const base = persistedAfter ?? inMemAfter
            const mergedSession: PairedAccountSession = {
              ...base,
              ...(base.refreshTransport === 'cookie'
                ? {
                    refreshTransport: 'cookie' as const,
                    refreshToken: '',
                    csrfToken: persistedAfter?.csrfToken ?? inMemAfter.csrfToken
                  }
                : {
                    refreshToken: inMemAfter.refreshToken
                  }),
              accessToken: result.accessToken,
              accessExpiresAtMs: result.accessExpiresAtMs,
              authState: 'active',
              reauthReason: null
            }
            set((st) => ({
              profiles: st.profiles.map((p) =>
                p.id !== profile.id
                  ? p
                  : {
                      ...p,
                      connectionState:
                        p.connectionState === 'offline' || p.connectionState === 'reauth_required'
                          ? 'connected'
                          : p.connectionState,
                      lastError: null,
                      accounts: p.accounts.map((a) =>
                        a.deviceId === session.deviceId ? mergedSession : a
                      )
                    }
              )
            }))
            return mergedSession
          }

          if (!persistedAfter || persistedAfter.accessToken !== result.accessToken) {
            throw new Error('跨标签会话已变更，请重新连接。')
          }
          set((st) => ({
            profiles: st.profiles.map((p) =>
              p.id !== profile.id
                ? p
                : {
                    ...p,
                    accounts: p.accounts.map((a) =>
                      a.deviceId === session.deviceId ? persistedAfter : a
                    )
                  }
            )
          }))
          return persistedAfter
        })()
        refreshLocks.set(lockKey, pending)
        void pending
          .finally(() => {
            refreshLocks.delete(lockKey)
          })
          .catch(() => undefined)
      }
      try {
        currentSession = await pending
        // Token refresh succeeded — automatically restore WS real-time push if disconnected
        maybeAutoReconnectWsAfterAuth(profile.id, accountId)
      } catch (err) {
        if (err instanceof WebAuthScopeReauthRequiredError) {
          throw new HubClientError(
            409,
            err.reason,
            '其他标签页检测到需要重新验证身份（草稿与离线待发队列已保留）。'
          )
        }
        if (err instanceof HubClientError) {
          if (isReauthRequiredError(err)) {
            if (profile.hubId) {
              get().handleReauthRequired(profile.hubId, accountId, err.code)
            }
          } else if (isRevokedAuthError(err)) {
            if (profile.hubId) {
              get().handleSessionRevoked(profile.hubId, accountId, revokedReasonForError(err))
            }
          }
          // Non-destructive 403/400/431 security blocks & 0 NETWORK_ERROR:
          // preserve session, drafts, readingPositions, and offlineOutbox untouched.
        }
        throw err
      }
    }

    if (profile.hubId) {
      registerDesktopProxyEndpoint(profile.hubId, profile.endpointUrl, accountId)
    }

    return {
      profile,
      session: currentSession,
      auth: {
        endpointUrl: profile.endpointUrl,
        accessToken: currentSession.accessToken,
        clockOffsetMs: profile.clockOffsetMs,
        ...(profile.hubId ? { hubId: profile.hubId } : {}),
        accountId
      }
    }
  }

  const runAuthed = async <T>(
    fn: (auth: HubAuthParams, profile: HubServerProfile, session: PairedAccountSession) => Promise<T>
  ): Promise<T> => {
    const profileId = get().activeProfileId
    const accountId = get().activeAccountId
    if (!profileId || !accountId) {
      throw new HubClientError(401, 'UNAUTHORIZED', '尚未连接服务器或选择已配对账号')
    }
    const { profile, session, auth } = await ensureValidAuth(profileId, accountId, false)
    try {
      return await fn(auth, profile, session)
    } catch (err) {
      if (
        err instanceof HubClientError &&
        (err.status !== 401 || err.code === 'USER_DISABLED' || err.code === 'DEVICE_REVOKED' ||
          err.code === 'ACCOUNT_PENDING') &&
        isRevokedAuthError(err)
      ) {
        if (profile.hubId) {
          get().handleSessionRevoked(profile.hubId, accountId, revokedReasonForError(err))
        }
        throw err
      }
      if (
        err instanceof HubClientError &&
        err.status === 401 &&
        !isReauthRequiredError(err) &&
        err.code !== 'VAULT_SESSION_UNAVAILABLE' &&
        err.code !== 'SAFE_STORAGE_UNAVAILABLE' &&
        err.code !== 'REFRESH_COOKIE_MISSING' &&
        err.code !== 'session_not_authenticated'
      ) {
        // Retry once after refreshing short-lived token
        const refreshed = await ensureValidAuth(
          profileId, accountId,
          get().profiles.find((p) => p.id === profileId)?.accounts
            .find((a) => a.accountId === accountId)?.accessToken === session.accessToken
        )
        try {
          return await fn(refreshed.auth, refreshed.profile, refreshed.session)
        } catch (retryErr) {
          if (retryErr instanceof HubClientError && isRevokedAuthError(retryErr)) {
            if (refreshed.profile.hubId) {
              get().handleSessionRevoked(
                refreshed.profile.hubId,
                accountId,
                revokedReasonForError(retryErr)
              )
            }
          }
          throw retryErr
        }
      }
      if (err instanceof HubClientError && err.code === 'NETWORK_ERROR') {
        updateAndPersist((st) => ({
          profiles: st.profiles.map((p) =>
            p.id === profileId && p.connectionState !== 'revoked' && st.activeAccountId === accountId
              ? { ...p, connectionState: 'offline', lastError: err.friendlyMessage }
              : p
          )
        }))
      }
      throw err
    }
  }

  let directoryEpoch = 0
  let nodeBusy = false
  const invalidateBot = (hubId: string, accountId: string, routeKey: string) => {
    bumpDirectoryEpoch(makeHubScopeKey(hubId, accountId))
    updateScopeData(hubId, accountId, prev => ({ ...prev, bots: prev.bots.filter(b => b.routeKey !== routeKey) }))
    const bridge = globalThis.window?.botark?.executionNode
    if (bridge) void pruneLocalNode(bridge, hubId, accountId, key => key === routeKey).catch(() => undefined)
  }

  // Keep the union of domains in a burst. A node heartbeat must never hide a broader invalidation.
  const pendingDomains = new Map<string, Set<unknown>>()
  // The newest epoch owns the only snapshot that can still commit.
  let snapshot: { key: string; epoch: number; domains: Set<unknown> } | undefined
  const nodeReads = new Map<string, Promise<void>>()
  api.subscribe((next, prev) => {
    if (next.activeProfileId === prev.activeProfileId && next.activeAccountId === prev.activeAccountId) return
    directoryEpoch++
    snapshot = undefined
    nodeReads.clear()
    for (const key of pendingDomains.keys()) {
      clearTimeout(configSyncDebounceTimers.get(key))
      configSyncDebounceTimers.delete(key)
    }
    pendingDomains.clear()
  })
  const scheduleDirectorySync = (scopeKey: string, domain?: unknown) => {
    const domains = pendingDomains.get(scopeKey) ?? new Set<unknown>()
    domains.add(domain)
    pendingDomains.set(scopeKey, domains)
    if (configSyncDebounceTimers.has(scopeKey)) return
    const timer = setTimeout(() => {
      configSyncDebounceTimers.delete(scopeKey)
      const st = get()
      if (st.wsStatus === 'revoked' || st.getActiveScopeKey() !== scopeKey) {
        pendingDomains.delete(scopeKey)
        return
      }
      // A partial read must not supersede an in-flight full snapshot (notably at startup).
      if (snapshot?.key === scopeKey || nodeReads.has(scopeKey)) {
        scheduleDirectorySync(scopeKey, domain)
        return
      }
      pendingDomains.delete(scopeKey)
      const known = ['node', 'bot', 'directory', 'bot_group', 'bot_groups', 'policy', 'availability']
      if ([...domains].some(d => typeof d !== 'string' || !known.includes(d))) {
        void st.syncActiveHub()
      } else if (domains.size === 1 && domains.has('node')) {
        void st.refreshNodes()
      } else {
        void refreshDirectory(scopeKey, domains)
      }
    }, 150)
    configSyncDebounceTimers.set(scopeKey, timer)
  }

  // Requeue the invalidated scope before discarding its result. An undefined domain
  // represents a full sync and must survive a narrower event in the same burst.
  const bumpDirectoryEpoch = (scopeKey: string) => {
    if (get().getActiveScopeKey() !== scopeKey) return
    if (snapshot?.key === scopeKey) {
      for (const domain of snapshot.domains) scheduleDirectorySync(scopeKey, domain)
    }
    directoryEpoch++
  }

  // Bot visibility depends on policy and node grants. Read those together, without
  // fetching conversations, identities, devices, collaboration history or workspaces.
  const refreshDirectory = async (key: string, domains: Set<unknown>, knownNodes?: HubExecutionNodeStatus[]) => {
    const includeConnectors = domains.has('bot') || domains.has('directory')
    const session = get().getActiveSession()
    const scope = get().getActiveScopedData()
    if (!session || !scope || session.mustChangePassword || session.user?.mustChangePassword) return
    const { hubId, accountId } = scope
    const epoch = ++directoryEpoch
    snapshot = { key, epoch, domains }
    try {
      const [bots, policy, nodes, groups, connectors] = await runAuthed(async (auth, profile) => {
        const nodes = knownNodes ? Promise.resolve(knownNodes) : fetchExecutionNodes(auth)
        const [items, rules, statuses, cloud] = await Promise.all([
          nodes.then(() => fetchDirectoryBots(auth)), fetchAccountPolicy(auth), nodes,
          includeConnectors ? listHubCloudConnectors(auth, true).catch(() => undefined) : undefined
        ])
        const groups = profile.capabilities?.includes(BOT_GROUP_SYNC_CAPABILITY)
          ? await fetchHubBotGroups(auth).then(r => r.groups).catch(() => undefined)
          : undefined
        return [items, rules, statuses, groups, cloud] as const
      })
      if (epoch !== directoryEpoch || get().getActiveScopeKey() !== key) return
      const visible = workspaceDirectory(bots, policy, hubId, accountId, session.tenantId)
      updateScopeData(hubId, accountId, prev => reprojectScopedDataFromDirectory({
        ...prev, bots: visible, policy, nodes: visibleNodes(nodes, visible, hubId, accountId, session.tenantId),
        ...(groups ? { botGroups: groups } : {}),
        ...(connectors ? { connectors } : {}),
        ...(prev.pendingMainSessionRevokeByRouteKey
          ? (() => {
              const nextPending: Record<string, true> = {}
              for (const rk of Object.keys(prev.pendingMainSessionRevokeByRouteKey)) {
                const freshBot = bots.find((b) => b.routeKey === rk)
                if (freshBot && freshBot.enabled && freshBot.mainSessionDirectDmAuthorized === true) {
                  nextPending[rk] = true
                }
              }
              return {
                pendingMainSessionRevokeByRouteKey: Object.keys(nextPending).length
                  ? nextPending
                  : undefined
              }
            })()
          : {})
      }))
      set({
        botGroupsReadFor: groups ? key : null,
        ...(get().directoryRefreshPendingFor === key ? { directoryRefreshPendingFor: null } : {})
      })
    } catch {
      // runAuthed handles network recovery and revocation.
    } finally {
      if (snapshot?.epoch === epoch) snapshot = undefined
    }
  }

  const applyLiveWsEvent = (
    hubId: string,
    accountId: string,
    frame: {
      readonly conversationId: string
      readonly opaqueCursor: string
      readonly event: HubProjectedEvent
    }
  ) => {
    const ev = frame.event
    const scopeKey = makeHubScopeKey(hubId, accountId)

    // P0-FE-4: Strict cross-Hub frame filtering — reject any event declaring a different hubId
    const payloadHubId =
      typeof ev.payload['hubId'] === 'string' && ev.payload['hubId'].trim()
        ? ev.payload['hubId'].trim()
        : null
    if (payloadHubId && payloadHubId !== hubId) {
      return
    }

    if (ev.type === 'bot.revoked') {
      const { route, routeKey, reason, revokedRouteKeys } = ev.payload
      const narrowed = reason === 'bot_scope_owner_only' && route && typeof route === 'object' &&
        'accountId' in route && route.accountId === accountId
      if (!narrowed && typeof routeKey === 'string') invalidateBot(hubId, accountId, routeKey)
      if (Array.isArray(revokedRouteKeys)) {
        const revoked = new Set(revokedRouteKeys)
        updateScopeData(hubId, accountId, prev => ({
          ...prev, bots: prev.bots.filter(b => b.route.accountId === accountId || !revoked.has(b.routeKey))
        }))
      }
      if (get().getActiveScopeKey() === scopeKey) void get().syncActiveHub()
      return
    }
    if (ev.type === 'group_relay.job_updated') {
      const payload = ev.payload
      const targetConvId =
        (typeof payload['conversationId'] === 'string' && payload['conversationId'].trim()) ||
        frame.conversationId ||
        ev.conversationId
      const jobId =
        (typeof payload['jobId'] === 'string' && payload['jobId'].trim()) ||
        (typeof payload['relayJobId'] === 'string' && payload['relayJobId'].trim()) ||
        ''
      const state = typeof payload['state'] === 'string' ? payload['state'] : ''
      const targetDisplayName =
        typeof payload['targetDisplayName'] === 'string' ? payload['targetDisplayName'] : undefined

      let shouldToast = false
      if (targetConvId && jobId && state) {
        updateScopeData(hubId, accountId, (prev) => {
          const existingMap = prev.directDmRelayJobsByConversationId ?? {}
          const list = existingMap[targetConvId] ?? []
          const convKind =
            prev.conversationsById[targetConvId]?.kind ??
            prev.previews.find((p) => p.conversationId === targetConvId)?.kind
          const isGroupRelay =
            convKind === 'group' || payload['jobPurpose'] === 'group_chat_relay'

          if (isGroupRelay) {
            const targetRouteKey =
              typeof payload['targetRouteKey'] === 'string' ? payload['targetRouteKey'] : ''
            const prevJob = list.find((j) => j.jobId === jobId)
            const nextJob: DirectDmRelayJobView = {
              jobId,
              conversationId: targetConvId,
              sourceMessageId:
                typeof payload['sourceMessageId'] === 'string'
                  ? payload['sourceMessageId']
                  : prevJob?.sourceMessageId,
              targetRouteKey: targetRouteKey || prevJob?.targetRouteKey || '',
              targetDisplayName: targetDisplayName ?? prevJob?.targetDisplayName,
              state,
              jobPurpose:
                payload['jobPurpose'] === 'direct_dm' ||
                payload['jobPurpose'] === 'group_chat_relay' ||
                payload['jobPurpose'] === 'auto_friend_collab'
                  ? payload['jobPurpose']
                  : prevJob?.jobPurpose,
              sessionKind:
                payload['sessionKind'] === 'main' || payload['sessionKind'] === 'named'
                  ? payload['sessionKind']
                  : prevJob?.sessionKind,
              progressPhase:
                typeof payload['progressPhase'] === 'string'
                  ? payload['progressPhase']
                  : prevJob?.progressPhase,
              progressPreview:
                typeof payload['progressPreview'] === 'string'
                  ? payload['progressPreview']
                  : state === 'completed' ||
                      state === 'cancelled' ||
                      state === 'failed' ||
                      state === 'timeout' ||
                      state === 'revoked_cancelled'
                    ? undefined
                    : prevJob?.progressPreview,
              platformApprovalRef:
                typeof payload['platformApprovalRef'] === 'string'
                  ? payload['platformApprovalRef']
                  : prevJob?.platformApprovalRef,
              cancellationOutcome:
                typeof payload['cancellationOutcome'] === 'string'
                  ? (payload['cancellationOutcome'] as DirectDmRelayJobView['cancellationOutcome'])
                  : prevJob?.cancellationOutcome,
              errorCode:
                typeof payload['errorCode'] === 'string' ? payload['errorCode'] : prevJob?.errorCode,
              errorMessage:
                typeof payload['errorMessage'] === 'string'
                  ? payload['errorMessage']
                  : prevJob?.errorMessage,
              acceptedAtMs:
                typeof payload['acceptedAtMs'] === 'number'
                  ? payload['acceptedAtMs']
                  : prevJob?.acceptedAtMs,
              expiresAtMs:
                typeof payload['expiresAtMs'] === 'number'
                  ? payload['expiresAtMs']
                  : prevJob?.expiresAtMs,
              createdAtMs:
                typeof payload['createdAtMs'] === 'number' && Number.isFinite(payload['createdAtMs'])
                  ? payload['createdAtMs']
                  : prevJob?.createdAtMs ??
                    (typeof ev.occurredAtMs === 'number' && Number.isFinite(ev.occurredAtMs)
                      ? ev.occurredAtMs
                      : Date.now()),
              promptPreview: prevJob?.promptPreview
            }
            const nextList = prevJob
              ? list.map((j) => (j.jobId === jobId ? nextJob : j))
              : [...list, nextJob].slice(-12)
            shouldToast = true
            return {
              ...prev,
              directDmRelayJobsByConversationId: {
                ...existingMap,
                [targetConvId]: nextList
              }
            }
          }

          const merged = mergeRelayJobFromWsEvent({
            existingJobs: list,
            conversationId: targetConvId,
            jobId,
            state,
            payload,
            eventOccurredAtMs: ev.occurredAtMs
          })
          if (!merged.accepted) {
            return prev
          }
          markRelayJobTouchedDuringReconcile(hubId, accountId, targetConvId, jobId)
          const dismissedIds = prev.dismissedRelayJobIdsByConversationId?.[targetConvId] ?? []
          const convMessages = prev.messagesByConversationId[targetConvId] ?? []
          const isSuperseded = isTerminalJobSupersededBySuccess(
            merged.job,
            merged.jobs,
            convMessages
          )
          if (merged.stateChanged && !dismissedIds.includes(jobId) && !isSuperseded) {
            shouldToast = true
          }
          return {
            ...prev,
            directDmRelayJobsByConversationId: {
              ...existingMap,
              [targetConvId]: merged.jobs
            }
          }
        })
      }

      const isTransient = payload['transient'] === true
      if (shouldToast && !isTransient && get().getActiveScopeKey() === scopeKey &&
          get().getActiveScopedData()?.activeConversationId === targetConvId &&
          typeof state === 'string' && typeof targetDisplayName === 'string') {
        const notice = formatRelayJobToastNotice(
          targetDisplayName,
          state,
          typeof payload['errorCode'] === 'string' ? payload['errorCode'] : undefined,
          typeof payload['errorMessage'] === 'string' ? payload['errorMessage'] : undefined
        )
        if (notice) {
          pushNotice(notice.kind, notice.message)
        }
      }
      return
    }

    // Rust Hub unified config invalidation (`config.changed` / `config.invalidated`)
    if (ev.type === 'config.changed' || ev.type === 'config.invalidated') {
      const incomingSeq = readNumericVersion(ev.payload, 'configSeq', 'seq', 'version')
      const curScope = get().scopedData[scopeKey]
      const localSeq = curScope?.configSeq ?? 0
      if (incomingSeq !== undefined && incomingSeq <= localSeq) {
        return
      }
      if (incomingSeq !== undefined) {
        updateScopeData(hubId, accountId, (prev) => ({
          ...prev,
          configSeq: Math.max(prev.configSeq ?? 0, incomingSeq)
        }))
      }
      if (ev.payload.domain === 'node' && ev.payload.status === 'offline') {
        if (get().getActiveScopeKey() !== scopeKey) return
        if (curScope?.nodes.some(n => n.nodeId === ev.payload.nodeId && n.status !== 'offline')) {
          scheduleDirectorySync(scopeKey, 'availability')
        }
        bumpDirectoryEpoch(scopeKey)
        updateScopeData(hubId, accountId, prev => ({
          ...prev,
          nodes: prev.nodes.map(n => n.nodeId === ev.payload.nodeId ? { ...n, status: 'offline' as const } : n)
        }))
      }
      if (ev.payload['domain'] === 'prompt_templates') {
        void usePromptStore.getState().refreshFromHub()
        return
      }
      scheduleDirectorySync(scopeKey, ev.payload.domain)
      return
    }

    // RHEA-698: Group autonomous relay pause / resume real-time WS events
    if (ev.type === 'conversation.relay_paused') {
      const targetConvId =
        typeof ev.payload['conversationId'] === 'string' && ev.payload['conversationId'].trim()
          ? ev.payload['conversationId'].trim()
          : ev.conversationId
      const pauseInfo: HubRoomRelayPauseInfo = {
        reason: String(ev.payload['reason'] ?? 'max-relay-hops'),
        limit: typeof ev.payload['limit'] === 'number' ? ev.payload['limit'] : undefined,
        hops: typeof ev.payload['hops'] === 'number' ? ev.payload['hops'] : 0,
        memberTurns:
          ev.payload['memberTurns'] && typeof ev.payload['memberTurns'] === 'object'
            ? (ev.payload['memberTurns'] as Record<string, number>)
            : {},
        blockedBotIds: Array.isArray(ev.payload['blockedBotIds'])
          ? (ev.payload['blockedBotIds'] as unknown[]).filter((v): v is string => typeof v === 'string')
          : [],
        speakerBotId:
          typeof ev.payload['speakerBotId'] === 'string' ? ev.payload['speakerBotId'] : undefined,
        invokedByBotId:
          typeof ev.payload['invokedByBotId'] === 'string' ? ev.payload['invokedByBotId'] : undefined,
        pausedAtMs:
          typeof ev.payload['pausedAtMs'] === 'number' ? ev.payload['pausedAtMs'] : Date.now()
      }
      updateScopeData(hubId, accountId, (prev) => {
        const curConv = prev.conversationsById[targetConvId]
        const prevRelay = prev.relayStateByConversationId?.[targetConvId]
        return {
          ...prev,
          relayStateByConversationId: {
            ...(prev.relayStateByConversationId ?? {}),
            [targetConvId]: {
              chainId: prevRelay?.chainId ?? '',
              hops: pauseInfo.hops,
              memberTurns: pauseInfo.memberTurns,
              paused: pauseInfo,
              maxRelayHops: prevRelay?.maxRelayHops ?? curConv?.maxRelayHops ?? 6,
              maxRevisitsPerMember:
                prevRelay?.maxRevisitsPerMember ?? curConv?.maxRevisitsPerMember ?? 3,
              allowRelayReturn:
                prevRelay?.allowRelayReturn ?? curConv?.allowRelayReturn ?? true,
              coordinatorId: prevRelay?.coordinatorId ?? curConv?.coordinatorId ?? null
            }
          }
        }
      })
      pushNotice('warning', `群聊自主接力已触发防环保护暂停（${pauseInfo.reason}），可点击「继续接力」重置计数。`)
      return
    }

    if (ev.type === 'conversation.relay_resumed') {
      const targetConvId =
        typeof ev.payload['conversationId'] === 'string' && ev.payload['conversationId'].trim()
          ? ev.payload['conversationId'].trim()
          : ev.conversationId
      updateScopeData(hubId, accountId, (prev) => {
        const prevRelay = prev.relayStateByConversationId?.[targetConvId]
        if (!prevRelay) return prev
        return {
          ...prev,
          relayStateByConversationId: {
            ...(prev.relayStateByConversationId ?? {}),
            [targetConvId]: {
              ...prevRelay,
              chainId:
                typeof ev.payload['chainId'] === 'string'
                  ? ev.payload['chainId']
                  : prevRelay.chainId,
              hops: 0,
              memberTurns: {},
              paused: null
            }
          }
        }
      })
      return
    }

    // Real-time Bot rename projection (`bot.updated`) with cross-Hub + monotonic version guard
    if (ev.type === 'bot.updated') {
      const route =
        ev.payload['route'] && typeof ev.payload['route'] === 'object'
          ? (ev.payload['route'] as BotRouteTuple)
          : null
      if (!route || route.hubId !== hubId) {
        return
      }
      const displayName =
        typeof ev.payload['displayName'] === 'string' ? ev.payload['displayName'].trim() : ''
      const previousDisplayName =
        typeof ev.payload['previousDisplayName'] === 'string'
          ? ev.payload['previousDisplayName']
          : undefined
      const routeKey = buildBotRouteKey(route)
      const entityKey = `bot:${routeKey}`
      const incomingVersion = readNumericVersion(
        ev.payload,
        'entityVersion',
        'configVersion',
        'configSeq',
        'version'
      )
      const appliedVersion = get().scopedData[scopeKey]?.entityVersions?.[entityKey] ?? 0
      if (incomingVersion !== undefined && incomingVersion <= appliedVersion) {
        return
      }

      // Partial WS frames cannot establish authorization for a newly published route.
      // Refresh from the scoped directory even if config.changed has the same sequence.
      const currentBot = get().scopedData[scopeKey]?.bots.find(b => b.routeKey === routeKey)
      if (!currentBot) {
        scheduleDirectorySync(scopeKey, 'bot')
        return
      }
      const { connectorState, executionCapability, visibilityScope, workspaceId } = ev.payload
      const status: Partial<HubBotDirectoryItem> = {
        ...(connectorState === 'ready' || connectorState === 'login_required' || connectorState === 'auth_expired' ||
          connectorState === 'unknown' || connectorState === 'error' ? { connectorState } : {}),
        ...(executionCapability === 'remote_isolated_relay' || executionCapability === 'catalog_only_manual_bridge' ||
          executionCapability === 'cloud_direct' || executionCapability === 'private_gateway' ? { executionCapability } : {}),
        ...(visibilityScope === 'shared_workspace' || visibilityScope === 'owner_only' ? { visibilityScope } : {}),
        ...(visibilityScope === 'owner_only' || workspaceId === null ? { workspaceId: undefined } :
          typeof workspaceId === 'string' ? { workspaceId } : {})
      }
      const refreshAvailability =
        (['connectorState', 'executionCapability', 'visibilityScope', 'workspaceId'] as const)
          .some(field => field in status && status[field] !== currentBot[field]) ||
        (typeof ev.payload.enabled === 'boolean' && ev.payload.enabled !== currentBot.enabled)

      // Advance local rename epoch so an older in-flight PATCH failure cannot overwrite newer WS truth
      const epochKey = `${scopeKey}::${routeKey}`
      botRenameMutationEpochByKey.set(epochKey, (botRenameMutationEpochByKey.get(epochKey) ?? 0) + 1)

      const localRenamedTitles = getLocalHubConversationRenamedTitlesForScope(scopeKey)
      const payloadConnectorId =
        typeof ev.payload['connectorId'] === 'string' ? ev.payload['connectorId'] : undefined
      const payloadAvatar =
        ev.payload['avatar'] && typeof ev.payload['avatar'] === 'object'
          ? (ev.payload['avatar'] as { kind: string; value: string; color?: string })
          : undefined
      const payloadRole = typeof ev.payload['role'] === 'string' ? ev.payload['role'] : undefined
      const payloadGroupId = ev.payload['groupId']
      const payloadEnabled =
        typeof ev.payload['enabled'] === 'boolean' ? ev.payload['enabled'] : undefined
      const payloadOnlineStatus =
        typeof ev.payload['onlineStatus'] === 'string'
          ? (ev.payload['onlineStatus'] as HubBotDirectoryItem['onlineStatus'])
          : undefined
      const payloadAcceptsDelegation =
        typeof ev.payload['acceptsDelegation'] === 'boolean'
          ? ev.payload['acceptsDelegation']
          : undefined
      const payloadLastTestStatus: HubCloudConnectorView['lastTestStatus'] =
        ev.payload['lastTestStatus'] === 'ok' ||
        ev.payload['lastTestStatus'] === 'failed' ||
        ev.payload['lastTestStatus'] === 'untested'
          ? (ev.payload['lastTestStatus'] as 'ok' | 'failed' | 'untested')
          : undefined
      const payloadThinkingLevel: 'low' | 'medium' | 'high' | undefined =
        ev.payload['thinkingLevel'] === 'low' ||
        ev.payload['thinkingLevel'] === 'medium' ||
        ev.payload['thinkingLevel'] === 'high'
          ? (ev.payload['thinkingLevel'] as 'low' | 'medium' | 'high')
          : undefined
      const eventTimestampMs =
        typeof ev.occurredAtMs === 'number' && Number.isFinite(ev.occurredAtMs)
          ? ev.occurredAtMs
          : Date.now()

      updateScopeData(hubId, accountId, (prev) => {
        const projected = projectBotRenameIntoScopedData(prev, route, displayName || currentBot.displayName, {
          previousDisplayName,
          localRenamedTitles
        })

        // Project non-secret Bot directory metadata (avatar, role, groupId, availability flags, version)
        const nextBots = projected.bots.map((b) => {
          const matchesRoute =
            b.routeKey === routeKey ||
            (b.route.hubId === route.hubId &&
              b.route.providerId === route.providerId &&
              b.route.accountId === route.accountId &&
              b.route.botId === route.botId)
          if (!matchesRoute) return b
          return {
            ...b,
            ...status,
            ...(refreshAvailability ? { availability: undefined } : {}),
            ...(payloadAvatar !== undefined ? { avatar: payloadAvatar } : {}),
            ...(payloadRole !== undefined ? { role: payloadRole } : {}),
            ...(typeof payloadGroupId === 'string' || payloadGroupId === null
              ? { groupId: payloadGroupId ?? undefined }
              : {}),
            ...(payloadEnabled !== undefined ? { enabled: payloadEnabled } : {}),
            ...(payloadOnlineStatus !== undefined ? { onlineStatus: payloadOnlineStatus } : {}),
            ...(payloadAcceptsDelegation !== undefined
              ? { acceptsDelegation: payloadAcceptsDelegation }
              : {}),
            ...(incomingVersion !== undefined ? { configVersion: incomingVersion } : {})
          }
        })

        // Project non-secret connector config & health fields directly into `scopedData.connectors`
        const nextConnectors = (projected.connectors ?? []).map((c) => {
          const matchesConnector =
            (payloadConnectorId !== undefined && c.connectorId === payloadConnectorId) ||
            (c.providerId === route.providerId &&
              (c.accountId ?? accountId) === route.accountId &&
              c.botId === route.botId)
          if (!matchesConnector) return c
          const nextConfig: NonNullable<HubCloudConnectorView['config']> = {
            ...(c.config ?? {}),
            ...(typeof ev.payload['model'] === 'string' ? { model: ev.payload['model'] } : {}),
            ...(typeof ev.payload['temperature'] === 'number'
              ? { temperature: ev.payload['temperature'] }
              : {}),
            ...(payloadThinkingLevel !== undefined
              ? { thinkingLevel: payloadThinkingLevel }
              : {}),
            ...(typeof ev.payload['showThinking'] === 'boolean'
              ? { showThinking: ev.payload['showThinking'] }
              : {}),
            ...(typeof ev.payload['enableSearchGrounding'] === 'boolean'
              ? { enableSearchGrounding: ev.payload['enableSearchGrounding'] }
              : {})
          }
          return {
            ...c,
            alias: displayName,
            ...(typeof ev.payload['state'] === 'string' ? { state: ev.payload['state'] } : {}),
            ...(typeof ev.payload['revoked'] === 'boolean'
              ? { revoked: ev.payload['revoked'] }
              : {}),
            ...(typeof ev.payload['hasCredential'] === 'boolean'
              ? { hasCredential: ev.payload['hasCredential'] }
              : {}),
            ...(typeof ev.payload['keyVersion'] === 'number'
              ? { keyVersion: ev.payload['keyVersion'] }
              : {}),
            ...(typeof ev.payload['keyFingerprint'] === 'string'
              ? { keyFingerprint: ev.payload['keyFingerprint'] }
              : {}),
            ...(payloadLastTestStatus !== undefined
              ? { lastTestStatus: payloadLastTestStatus }
              : {}),
            ...(typeof ev.payload['lastTestErrorCode'] === 'string'
              ? { lastTestErrorCode: ev.payload['lastTestErrorCode'] }
              : {}),
            ...(incomingVersion !== undefined ? { configVersion: incomingVersion } : {}),
            updatedAtMs: Math.max(c.updatedAtMs ?? 0, eventTimestampMs),
            config: nextConfig
          }
        })

        return {
          ...projected,
          bots: nextBots.filter(b => b.routeKey !== routeKey || b.route.accountId === accountId ||
            workspaceDirectory([b], prev.policy, hubId, accountId, b.tenantId).length > 0),
          connectors: nextConnectors,
          ...(incomingVersion !== undefined
            ? {
                configSeq: Math.max(prev.configSeq ?? 0, incomingVersion),
                entityVersions: {
                  ...(prev.entityVersions ?? {}),
                  [entityKey]: incomingVersion
                }
              }
            : {})
        }
      })
      set((st) => ({
        activeBotRunsByConversationId: projectBotRenameIntoActiveRuns(
          st.activeBotRunsByConversationId,
          route,
          displayName || currentBot.displayName
        )
      }))

      scheduleDirectorySync(scopeKey, 'bot')
      return
    }

    // Real-time conversation metadata / title / participant sync (`conversation.updated`)
    if (ev.type === 'conversation.updated') {
      const updatedBotRoute =
        ev.payload['updatedBotRoute'] && typeof ev.payload['updatedBotRoute'] === 'object'
          ? (ev.payload['updatedBotRoute'] as BotRouteTuple)
          : null
      if (updatedBotRoute && updatedBotRoute.hubId !== hubId) {
        return
      }

      const convId =
        typeof ev.payload['conversationId'] === 'string'
          ? ev.payload['conversationId']
          : frame.conversationId
      const entityKey = `conv:${convId}`
      const incomingVersion = readNumericVersion(
        ev.payload,
        'entityVersion',
        'configVersion',
        'configSeq',
        'version'
      )
      const appliedVersion = get().scopedData[scopeKey]?.entityVersions?.[entityKey] ?? 0
      if (incomingVersion !== undefined && incomingVersion <= appliedVersion) {
        return
      }

      const nextTitle = typeof ev.payload['title'] === 'string' ? ev.payload['title'].trim() : ''
      const titleCustomized =
        typeof ev.payload['titleCustomized'] === 'boolean'
          ? ev.payload['titleCustomized']
          : undefined
      const pinned =
        typeof ev.payload['pinned'] === 'boolean' ? ev.payload['pinned'] : undefined
      const updatedBotDisplayName =
        typeof ev.payload['updatedBotDisplayName'] === 'string'
          ? ev.payload['updatedBotDisplayName'].trim()
          : ''

      // P0-FE-3: Authoritative server conversation.updated clears stale local renamedTitles / pin overrides
      if (nextTitle) {
        clearLocalHubConversationRenamedTitle(scopeKey, convId)
      }
      if (pinned !== undefined) {
        clearLocalHubConversationPinned(scopeKey, convId)
      }

      updateScopeData(hubId, accountId, (prev) => {
        let next = prev
        if (updatedBotRoute && updatedBotDisplayName) {
          next = projectBotRenameIntoScopedData(next, updatedBotRoute, updatedBotDisplayName, {
            localRenamedTitles: getLocalHubConversationRenamedTitlesForScope(scopeKey)
          })
        }
        const existingConv = next.conversationsById[convId]
        const nextConversationsById = existingConv
          ? {
              ...next.conversationsById,
              [convId]: {
                ...existingConv,
                ...(nextTitle ? { title: nextTitle } : {}),
                ...(titleCustomized !== undefined ? { titleCustomized } : {}),
                ...(pinned !== undefined ? { pinned } : {}),
                updatedAtMs: ev.occurredAtMs
              }
            }
          : next.conversationsById
        const nextPreviews = next.previews.map((p) =>
          p.conversationId === convId
            ? {
                ...p,
                ...(nextTitle ? { title: nextTitle } : {}),
                ...(titleCustomized !== undefined ? { titleCustomized } : {}),
                ...(pinned !== undefined ? { pinned } : {})
              }
            : p
        )
        return {
          ...next,
          conversationsById: nextConversationsById,
          previews: nextPreviews,
          ...(incomingVersion !== undefined
            ? {
                configSeq: Math.max(next.configSeq ?? 0, incomingVersion),
                entityVersions: {
                  ...(next.entityVersions ?? {}),
                  [entityKey]: incomingVersion
                }
              }
            : {})
        }
      })
      return
    }

    // RHEA-680 / RHEA-686 real-time background friend collaboration run update (`collab_run.updated`)
    if (ev.type === 'collab_run.updated') {
      const p = ev.payload as unknown as CollabRunUpdatedPayload
      if (!p || typeof p.runId !== 'string' || !p.runId) return
      const prevScope = get().scopedData[scopeKey]
      const prevRun = prevScope?.collabRuns?.find((r) => r.runId === p.runId)
      const transitionedToTerminal =
        !isFriendCollabRunActive(p.state) &&
        (!prevRun || isFriendCollabRunActive(prevRun.state) || !prevRun.coreQuestion)
      updateScopeData(hubId, accountId, (prev) => ({
        ...prev,
        collabSupported: true,
        collabRuns: mergeCollabRunUpdate(prev.collabRuns, p, hubId)
      }))
      // When a run completes/fails/cancels, debounced refresh fetches rich read fields
      // (`coreQuestion`, `replySummary`, `contextAudit`) and thread memory version.
      if (transitionedToTerminal) {
        const timerKey = `${scopeKey}::collab`
        const existingTimer = collabRefreshDebounceTimers.get(timerKey)
        if (existingTimer) clearTimeout(existingTimer)
        const timer = setTimeout(() => {
          collabRefreshDebounceTimers.delete(timerKey)
          if (get().wsStatus === 'revoked') return
          if (get().getActiveScopeKey() !== scopeKey) return
          void get().refreshCollabState()
        }, 180)
        collabRefreshDebounceTimers.set(timerKey, timer)
      }
      return
    }

    // RHEA-680 / RHEA-686 real-time persistent collab thread update (`collab_thread.updated`)
    if (ev.type === 'collab_thread.updated') {
      const p = ev.payload as unknown as CollabThreadUpdatedPayload
      if (!p || typeof p.collabThreadId !== 'string' || !p.collabThreadId) return
      updateScopeData(hubId, accountId, (prev) => ({
        ...prev,
        collabSupported: true,
        collabThreads: mergeCollabThreadUpdate(prev.collabThreads, p, hubId)
      }))
      return
    }

    // Real-time inbox conversation creation (`conversation.created`) from another device on the same account
    if (ev.type === 'conversation.created') {
      const convKindRaw = typeof ev.payload['kind'] === 'string' ? ev.payload['kind'] : ''
      const convKind: ConversationKind | null =
        convKindRaw === 'dm' || convKindRaw === 'group' ? convKindRaw : null
      if (!convKind || !frame.conversationId) {
        return
      }
      const primaryBotRoute =
        ev.payload['primaryBotRoute'] && typeof ev.payload['primaryBotRoute'] === 'object'
          ? (ev.payload['primaryBotRoute'] as BotRouteTuple)
          : undefined
      if (primaryBotRoute && primaryBotRoute.hubId !== hubId) {
        return
      }
      const title =
        typeof ev.payload['title'] === 'string' && ev.payload['title'].trim()
          ? ev.payload['title'].trim()
          : frame.conversationId
      recordLocalConversationOpened(scopeKey, frame.conversationId)
      updateScopeData(hubId, accountId, (prev) => {
        if (prev.previews.some((p) => p.conversationId === frame.conversationId)) {
          return prev
        }
        const preview: HubConversationPreview = {
          conversationId: frame.conversationId,
          kind: convKind,
          surface: 'inbox',
          title,
          pinned: false,
          lastVisibleSeq: 0,
          unreadCount: 0,
          lastActivityAtMs: ev.occurredAtMs,
          ...(primaryBotRoute ? { primaryBotRoute } : {})
        }
        return {
          ...prev,
          previews: [preview, ...prev.previews]
        }
      })
      scheduleDirectorySync(scopeKey)
      return
    }

    // Cross-Hub guard on message authorRoute if present
    if (
      ev.payload['authorRoute'] &&
      typeof ev.payload['authorRoute'] === 'object' &&
      (ev.payload['authorRoute'] as BotRouteTuple).hubId &&
      (ev.payload['authorRoute'] as BotRouteTuple).hubId !== hubId
    ) {
      return
    }

    let needsConversationSync = false
    const activeOwnerId = get().getActiveSession()?.ownerId
    updateScopeData(hubId, accountId, (prev) => {
      const nextCursors = {
        ...prev.cursorsByConversationId,
        [frame.conversationId]: frame.opaqueCursor
      }
      const existingMsgs = prev.messagesByConversationId[frame.conversationId] ?? []
      let nextMsgs = existingMsgs

      if (ev.type === 'message.created') {
        const messageId = String(ev.payload['messageId'] ?? ev.eventId)
        const text = String(ev.payload['text'] ?? '')
        const authorKind = ev.payload['authorKind'] === 'bot' ? 'bot' : 'human'
        const authorDisplayName =
          typeof ev.payload['authorDisplayName'] === 'string'
            ? ev.payload['authorDisplayName']
            : undefined
        const authorRoute =
          ev.payload['authorRoute'] && typeof ev.payload['authorRoute'] === 'object'
            ? (ev.payload['authorRoute'] as BotRouteTuple)
            : undefined
        const metadata =
          ev.payload['metadata'] && typeof ev.payload['metadata'] === 'object'
            ? (ev.payload['metadata'] as Record<string, unknown>)
            : undefined
        const attachments = Array.isArray(ev.payload['attachments'])
          ? (ev.payload['attachments'] as HubAttachmentSummary[])
          : undefined
        const references = Array.isArray(ev.payload['references'])
          ? (ev.payload['references'] as HubMessageReference[])
          : undefined
        if (!existingMsgs.some((m) => m.messageId === messageId)) {
          const incomingMsg: HubMessageView = {
            tenantId: '',
            messageId,
            conversationId: frame.conversationId,
            seq: ev.visibleSeq,
            replyToMessageId:
              typeof ev.payload['replyToMessageId'] === 'string'
                ? ev.payload['replyToMessageId']
                : undefined,
            authorId: ev.actorId,
            authorKind,
            ...(authorDisplayName ? { authorDisplayName } : {}),
            ...(authorRoute ? { authorRoute } : {}),
            authorDeviceId: String(ev.payload['authorDeviceId'] ?? ''),
            text,
            version: Number(ev.payload['version'] ?? 1),
            status: 'active',
            ...(metadata ? { metadata } : {}),
            ...(attachments && attachments.length > 0 ? { attachments } : {}),
            ...(references && references.length > 0 ? { references } : {}),
            createdAtMs: ev.occurredAtMs,
            updatedAtMs: ev.occurredAtMs
          }
          const lastSeq = existingMsgs.length > 0 ? existingMsgs[existingMsgs.length - 1]!.seq : 0
          nextMsgs =
            ev.visibleSeq < lastSeq
              ? [...existingMsgs, incomingMsg].sort((a, b) => a.seq - b.seq || a.createdAtMs - b.createdAtMs)
              : [...existingMsgs, incomingMsg]
        }
      } else if (ev.type === 'message.edited') {
        const messageId = String(ev.payload['messageId'] ?? '')
        const text = String(ev.payload['text'] ?? '')
        const version = Number(ev.payload['version'] ?? 2)
        const metadata =
          ev.payload['metadata'] && typeof ev.payload['metadata'] === 'object'
            ? (ev.payload['metadata'] as Record<string, unknown>)
            : undefined
        const attachments = Array.isArray(ev.payload['attachments'])
          ? (ev.payload['attachments'] as HubMessageView['attachments'])
          : undefined
        nextMsgs = existingMsgs.map((m) => {
          if (m.messageId !== messageId) return m
          // Terminal deletion is irreversible; never resurrect deleted content or downgrade version.
          if (m.status === 'deleted' || version < m.version) return m
          return {
            ...m,
            text,
            version,
            ...(metadata ? { metadata } : {}),
            ...(attachments ? { attachments } : {}),
            updatedAtMs: Math.max(m.updatedAtMs, ev.occurredAtMs)
          }
        })
      } else if (ev.type === 'message.deleted') {
        const messageId = String(ev.payload['messageId'] ?? '')
        nextMsgs = existingMsgs.map((m) =>
          m.messageId === messageId
            ? shredDeletedMessage(m, m.deletedAtMs ?? ev.occurredAtMs, ev.occurredAtMs)
            : m
        )
        // The Hub knows the right preview also when the messages of this chat are not loaded.
        needsConversationSync = true
        // Immediately scrub any cached cross-conversation reference preview pointing to the deleted message
        if (messageId) {
          get().invalidateResolvedReferencesForMessage(frame.conversationId, messageId)
        }
      }

      const hasPreview = prev.previews.some((p) => p.conversationId === frame.conversationId)
      if (!hasPreview && ev.type === 'message.created' && frame.conversationId) {
        needsConversationSync = true
      }
      const nextPreviews = prev.previews.map((p) => {
        if (p.conversationId !== frame.conversationId) return p
        if (ev.type === 'message.deleted') return withPreviewOfNewestLeft(p, nextMsgs)
        if (ev.type === 'message.created') {
          const isOtherConversation = prev.activeConversationId !== frame.conversationId
          const isFromOtherActor = Boolean(activeOwnerId && ev.actorId !== activeOwnerId)
          return {
            ...p,
            lastVisibleSeq: Math.max(p.lastVisibleSeq, ev.visibleSeq),
            lastMessagePreview: String(ev.payload['text'] ?? '').slice(0, 120),
            lastMessageAuthor: ev.actorId,
            lastActivityAtMs: ev.occurredAtMs,
            ...(isOtherConversation && isFromOtherActor
              ? { unreadCount: (p.unreadCount ?? 0) + 1 }
              : {})
          }
        }
        return p
      })

      return {
        ...prev,
        previews: nextPreviews,
        cursorsByConversationId: nextCursors,
        messagesByConversationId: {
          ...prev.messagesByConversationId,
          [frame.conversationId]: nextMsgs
        }
      }
    })
    if (needsConversationSync) {
      scheduleDirectorySync(scopeKey)
    }

    // Drive real-lifecycle run phase transitions from authentic WS events
    const activeRuns = get().activeBotRunsByConversationId[frame.conversationId] ?? []
    if (activeRuns.length > 0) {
      if (ev.type === 'message.created' || ev.type === 'message.edited') {
        const meta =
          ev.payload['metadata'] && typeof ev.payload['metadata'] === 'object'
            ? (ev.payload['metadata'] as Record<string, unknown>)
            : undefined
        const isBotEv =
          ev.payload['authorKind'] === 'bot' ||
          Boolean(meta?.['sourceConnectorId']) ||
          Boolean(meta?.['botId'])
        if (isBotEv) {
          const reqId = typeof meta?.['requestId'] === 'string' ? meta['requestId'] : undefined
          const targetRun = activeRuns.find(
            (r) => (reqId && r.requestId === reqId) || r.botRouteKey === ev.actorId
          )
          if (targetRun) {
            if (meta?.['completed'] === true) {
              get().clearConversationActiveRun(frame.conversationId, targetRun.requestId)
            } else {
              get().updateConversationActiveRun({ ...targetRun, phase: 'replying' })
            }
          }
        }
      } else if (ev.type === 'delegation.created') {
        const targetDisplayName =
          typeof ev.payload['targetDisplayName'] === 'string'
            ? ev.payload['targetDisplayName']
            : undefined
        const firstRun = activeRuns[0]
        if (firstRun) {
          const prevTargets = firstRun.consultingTargetNames ?? []
          const nextTargets =
            targetDisplayName && !prevTargets.includes(targetDisplayName)
              ? [...prevTargets, targetDisplayName]
              : prevTargets
          get().updateConversationActiveRun({
            ...firstRun,
            phase: 'consulting_friends',
            ...(nextTargets.length > 0 ? { consultingTargetNames: nextTargets } : {})
          })
        }
      }
    }
  }

  return {
    profiles: persisted.profiles ?? [],
    activeProfileId: persisted.activeProfileId ?? null,
    activeAccountId: persisted.activeAccountId ?? null,
    scopedData: persisted.scopedData ?? {},
    wsStatus: 'disconnected',
    wsManualDisconnected: false,
    wsLastRevokeReason: null,
    syncing: false,
    botGroupsReadFor: null,
    directoryRefreshPendingFor: null,
    openingDirectDm: false,
    activeBotRunsByConversationId: {},
    pendingSwitch: null,
    pendingEndpointMigration: null,
    notice: null,
    navigationReturnStack: [],
    contextWindowsByScope: {},
    resolvedReferencesByScope: {},
    pendingPermalinkJump: null,
    ambiguousPermalinkPrompt: null,

    pushNavigationReturn: (entry) => {
      set((state) => {
        const top = state.navigationReturnStack[state.navigationReturnStack.length - 1]
        if (
          top &&
          top.hubId === entry.hubId &&
          top.conversationId === entry.conversationId &&
          Math.abs(top.scrollTop - entry.scrollTop) < 8
        ) {
          return state
        }
        const next: NavigationReturnEntry[] = [
          ...state.navigationReturnStack,
          { ...entry, pushedAtMs: Date.now() }
        ]
        if (next.length > RETURN_STACK_MAX_DEPTH) {
          next.splice(0, next.length - RETURN_STACK_MAX_DEPTH)
        }
        return { navigationReturnStack: next }
      })
    },

    popNavigationReturn: () => {
      const stack = get().navigationReturnStack
      if (stack.length === 0) return null
      const popped = stack[stack.length - 1]!
      set({ navigationReturnStack: stack.slice(0, -1) })
      return popped
    },

    clearNavigationReturnStack: () => set({ navigationReturnStack: [] }),

    setPendingPermalinkJump: (target) => {
      set({
        pendingPermalinkJump: target ? { ...target, nonce: ++noticeSeq } : null
      })
    },

    setAmbiguousPermalinkPrompt: (prompt) => set({ ambiguousPermalinkPrompt: prompt }),

    showNotice: (kind, text) => pushNotice(kind, text),

    markExplicitNavigation: () => {
      const scopeKey = get().getActiveScopeKey()
      if (scopeKey) {
        bumpExplicitNavigationSeq(scopeKey)
      }
    },

    loadMessageContext: async (conversationId, messageId, options) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) {
        return { ok: false, error: '尚未连接服务器' }
      }
      if (session.mustChangePassword || session.user?.mustChangePassword) {
        return { ok: false, error: '请先完成强制密码修改后再访问消息' }
      }
      const profileId = profile.id
      const hubId = profile.hubId
      const accountId = session.accountId
      const scopeKey = makeHubScopeKey(hubId, accountId)
      const startActiveConvId = get().scopedData[scopeKey]?.activeConversationId ?? null
      const navSeq = bumpExplicitNavigationSeq(scopeKey)
      const isSuperseded = (): boolean => {
        const latestState = get()
        const switchedAccount =
          latestState.activeProfileId !== profileId ||
          latestState.activeAccountId !== accountId ||
          latestState.getActiveScopeKey() !== scopeKey
        const liveActiveConvId = latestState.scopedData[scopeKey]?.activeConversationId ?? null
        const switchedConversation =
          (explicitNavigationSeqByScope.get(scopeKey) ?? 0) !== navSeq ||
          (startActiveConvId !== null && liveActiveConvId !== startActiveConvId)
        return switchedAccount || switchedConversation
      }

      try {
        const resp = await runAuthed((auth) =>
          fetchHubMessageContext(auth, conversationId, messageId, {
            before: options?.before ?? CONTEXT_DEFAULT_BEFORE,
            after: options?.after ?? CONTEXT_DEFAULT_AFTER
          })
        )
        if (isSuperseded()) {
          return {
            ok: false,
            code: 'CONTEXT_LOAD_SUPERSEDED',
            error: '当前账号或会话已切换'
          }
        }

        const sortedMessages = [...resp.messages].sort((a, b) => a.seq - b.seq)
        let switchedFromAnotherConv = false
        let targetConvKind: ConversationKind | undefined
        updateScopeData(hubId, accountId, (prev) => {
          switchedFromAnotherConv = prev.activeConversationId !== conversationId
          const existingConv = prev.conversationsById[conversationId]
          const existingPreview = prev.previews.find((p) => p.conversationId === conversationId)
          const resolvedKind: ConversationKind =
            resp.conversationKind === 'dm' || resp.conversationKind === 'group'
              ? resp.conversationKind
              : existingConv?.kind ?? existingPreview?.kind ?? 'group'
          targetConvKind = resolvedKind
          const fallbackConv: HubConversationView = existingConv ?? {
            tenantId: session.tenantId,
            conversationId,
            kind: resolvedKind,
            title: resp.conversationTitle || existingPreview?.title || conversationId,
            participants: [],
            latestSeq: resp.window.latestVisibleSeq,
            createdAtMs: sortedMessages[0]?.createdAtMs ?? Date.now(),
            updatedAtMs:
              sortedMessages[sortedMessages.length - 1]?.updatedAtMs ?? Date.now()
          }
          return {
            ...prev,
            activeConversationId: conversationId,
            conversationsById: {
              ...prev.conversationsById,
              [conversationId]: existingConv
                ? {
                    ...existingConv,
                    title: resp.conversationTitle || existingConv.title,
                    latestSeq: Math.max(existingConv.latestSeq, resp.window.latestVisibleSeq)
                  }
                : fallbackConv
            },
            messagesByConversationId: {
              ...prev.messagesByConversationId,
              [conversationId]: sortedMessages
            }
          }
        })

        set((st) => ({
          contextWindowsByScope: {
            ...st.contextWindowsByScope,
            [scopeKey]: {
              ...(st.contextWindowsByScope[scopeKey] ?? {}),
              [conversationId]: {
                conversationId,
                targetMessageId: resp.targetMessageId,
                targetSeq: resp.targetSeq,
                targetDeleted: resp.targetDeleted,
                firstSeq: resp.window.firstSeq,
                lastSeq: resp.window.lastSeq,
                hasBefore: resp.window.hasBefore,
                hasAfter: resp.window.hasAfter,
                latestVisibleSeq: resp.window.latestVisibleSeq,
                loadingBefore: false,
                loadingAfter: false
              }
            }
          }
        }))

        if (
          switchedFromAnotherConv &&
          targetConvKind === 'dm' &&
          get().activeProfileId === profileId &&
          get().activeAccountId === accountId &&
          get().getActiveScopeKey() === scopeKey
        ) {
          void reconcileConversationRelayJobsForScope(hubId, accountId, conversationId)
        }

        return {
          ok: true,
          conversationId,
          targetMessageId: resp.targetMessageId,
          targetSeq: resp.targetSeq,
          targetDeleted: resp.targetDeleted
        }
      } catch (err) {
        if (isSuperseded()) {
          return {
            ok: false,
            code: 'CONTEXT_LOAD_SUPERSEDED',
            error: '当前账号或会话已切换'
          }
        }
        const code = err instanceof HubClientError ? err.code : undefined
        const friendly =
          err instanceof HubClientError
            ? err.code === 'MESSAGE_UNAVAILABLE'
              ? '消息不可用或无访问权限'
              : err.friendlyMessage
            : '消息不可用或无访问权限'
        return { ok: false, code, error: friendly }
      }
    },

    loadMoreContextHistory: async (conversationId, direction, limit = HISTORY_PAGE_LIMIT_DEFAULT) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) return { ok: false, addedCount: 0 }
      const hubId = profile.hubId
      const accountId = session.accountId
      const scopeKey = makeHubScopeKey(hubId, accountId)
      const currentWin = get().contextWindowsByScope[scopeKey]?.[conversationId]
      const currentMsgs = get().scopedData[scopeKey]?.messagesByConversationId[conversationId] ?? []

      const anchorSeq =
        direction === 'before'
          ? (currentWin?.firstSeq ?? currentMsgs[0]?.seq ?? null)
          : (currentWin?.lastSeq ?? currentMsgs[currentMsgs.length - 1]?.seq ?? null)
      if (anchorSeq === null) return { ok: false, addedCount: 0 }
      if (direction === 'before' && currentWin?.loadingBefore) return { ok: false, addedCount: 0 }
      if (direction === 'after' && currentWin?.loadingAfter) return { ok: false, addedCount: 0 }

      if (currentWin) {
        set((st) => ({
          contextWindowsByScope: {
            ...st.contextWindowsByScope,
            [scopeKey]: {
              ...(st.contextWindowsByScope[scopeKey] ?? {}),
              [conversationId]: {
                ...currentWin,
                loadingBefore: direction === 'before' ? true : currentWin.loadingBefore,
                loadingAfter: direction === 'after' ? true : currentWin.loadingAfter
              }
            }
          }
        }))
      }

      try {
        const resp = await runAuthed((auth) =>
          fetchHubConversationMessagesPage(auth, conversationId, {
            ...(direction === 'before' ? { beforeSeq: anchorSeq } : { afterSeq: anchorSeq }),
            limit
          })
        )
        let addedCount = 0
        let mergedFirstSeq: number | null = currentWin?.firstSeq ?? null
        let mergedLastSeq: number | null = currentWin?.lastSeq ?? null

        updateScopeData(hubId, accountId, (prev) => {
          const existing = prev.messagesByConversationId[conversationId] ?? []
          const byId = new Map<string, HubMessageView>()
          for (const m of existing) byId.set(m.messageId, m)
          for (const m of resp.messages) {
            if (!byId.has(m.messageId)) addedCount += 1
            byId.set(m.messageId, m)
          }
          const merged = [...byId.values()].sort((a, b) => a.seq - b.seq)
          mergedFirstSeq = merged[0]?.seq ?? null
          mergedLastSeq = merged[merged.length - 1]?.seq ?? null
          return {
            ...prev,
            messagesByConversationId: {
              ...prev.messagesByConversationId,
              [conversationId]: merged
            }
          }
        })

        const nextHasBefore =
          direction === 'before'
            ? resp.pagination.hasBefore
            : (currentWin?.hasBefore ?? resp.pagination.hasBefore)
        const nextHasAfter =
          direction === 'after'
            ? resp.pagination.hasAfter
            : (currentWin?.hasAfter ?? resp.pagination.hasAfter)

        // When scrolling forward reaches the live tail (`hasAfter === false`), merge seamlessly back to live mode
        if (direction === 'after' && !nextHasAfter) {
          set((st) => {
            const scopeWins = { ...(st.contextWindowsByScope[scopeKey] ?? {}) }
            delete scopeWins[conversationId]
            return {
              contextWindowsByScope: {
                ...st.contextWindowsByScope,
                [scopeKey]: scopeWins
              }
            }
          })
          return { ok: true, addedCount, exitedWindow: true }
        }

        set((st) => {
          const base = st.contextWindowsByScope[scopeKey]?.[conversationId]
          return {
            contextWindowsByScope: {
              ...st.contextWindowsByScope,
              [scopeKey]: {
                ...(st.contextWindowsByScope[scopeKey] ?? {}),
                [conversationId]: {
                  conversationId,
                  targetMessageId: base?.targetMessageId ?? '',
                  targetSeq: base?.targetSeq ?? 0,
                  targetDeleted: base?.targetDeleted ?? false,
                  firstSeq: mergedFirstSeq,
                  lastSeq: mergedLastSeq,
                  hasBefore: nextHasBefore,
                  hasAfter: nextHasAfter,
                  latestVisibleSeq: Math.max(
                    base?.latestVisibleSeq ?? 0,
                    resp.pagination.latestVisibleSeq
                  ),
                  loadingBefore: false,
                  loadingAfter: false
                }
              }
            }
          }
        })

        return { ok: true, addedCount }
      } catch {
        if (currentWin) {
          set((st) => {
            const latest = st.contextWindowsByScope[scopeKey]?.[conversationId]
            if (!latest) return st
            return {
              contextWindowsByScope: {
                ...st.contextWindowsByScope,
                [scopeKey]: {
                  ...(st.contextWindowsByScope[scopeKey] ?? {}),
                  [conversationId]: {
                    ...latest,
                    loadingBefore: false,
                    loadingAfter: false
                  }
                }
              }
            }
          })
        }
        return { ok: false, addedCount: 0 }
      }
    },

    exitContextWindowMode: async (conversationId) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) return
      const scopeKey = makeHubScopeKey(profile.hubId, session.accountId)
      set((st) => {
        const scopeWins = { ...(st.contextWindowsByScope[scopeKey] ?? {}) }
        delete scopeWins[conversationId]
        return {
          contextWindowsByScope: {
            ...st.contextWindowsByScope,
            [scopeKey]: scopeWins
          }
        }
      })
      await get().selectConversation(conversationId)
    },

    resolveMessageReferences: async (references, maxPreviewChars = 240) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session || references.length === 0) return {}
      const scopeKey = makeHubScopeKey(profile.hubId, session.accountId)

      const deduped: HubMessageReference[] = []
      const seen = new Set<string>()
      for (const ref of references) {
        const key = buildMessageReferenceKey(ref)
        if (seen.has(key)) continue
        seen.add(key)
        deduped.push(ref)
      }

      const resolvedMap: Record<string, ResolvedMessageReferenceItem> = {}
      for (let i = 0; i < deduped.length; i += MAX_RESOLVE_BATCH_SIZE) {
        const chunk = deduped.slice(i, i + MAX_RESOLVE_BATCH_SIZE)
        try {
          const resp = await runAuthed((auth) =>
            resolveHubMessageReferences(auth, chunk, maxPreviewChars)
          )
          for (const item of resp.results) {
            const key = buildMessageReferenceKey(item.ref)
            resolvedMap[key] = item
          }
        } catch {
          for (const ref of chunk) {
            const key = buildMessageReferenceKey(ref)
            if (!resolvedMap[key]) {
              resolvedMap[key] = {
                ref,
                status: 'unavailable',
                reasonCode: 'MESSAGE_UNAVAILABLE'
              }
            }
          }
        }
      }

      if (Object.keys(resolvedMap).length > 0) {
        set((st) => ({
          resolvedReferencesByScope: {
            ...st.resolvedReferencesByScope,
            [scopeKey]: {
              ...(st.resolvedReferencesByScope[scopeKey] ?? {}),
              ...resolvedMap
            }
          }
        }))
      }

      return resolvedMap
    },

    invalidateResolvedReferencesForMessage: (conversationId, messageId) => {
      set((st) => {
        let changed = false
        const nextScopes: Record<string, Record<string, ResolvedMessageReferenceItem>> = {}
        for (const [scopeKey, entries] of Object.entries(st.resolvedReferencesByScope)) {
          let scopeChanged = false
          const nextEntries: Record<string, ResolvedMessageReferenceItem> = {}
          for (const [k, item] of Object.entries(entries)) {
            if (
              item.ref.sourceConversationId === conversationId &&
              item.ref.sourceMessageId === messageId
            ) {
              scopeChanged = true
              changed = true
            } else {
              nextEntries[k] = item
            }
          }
          nextScopes[scopeKey] = scopeChanged ? nextEntries : entries
        }
        return changed ? { resolvedReferencesByScope: nextScopes } : st
      })
    },

    updateConversationActiveRun: (run) => {
      set((state) => {
        const existing = state.activeBotRunsByConversationId[run.conversationId] ?? []
        const idx = existing.findIndex((r) => r.requestId === run.requestId)
        const nextList =
          idx >= 0
            ? existing.map((r, i) => (i === idx ? run : r))
            : [...existing, run]
        return {
          activeBotRunsByConversationId: {
            ...state.activeBotRunsByConversationId,
            [run.conversationId]: nextList
          }
        }
      })
    },

    clearConversationActiveRun: (conversationId, requestId) => {
      activeRunAbortControllers.delete(requestId)
      set((state) => {
        const existing = state.activeBotRunsByConversationId[conversationId]
        if (!existing || existing.length === 0) return state
        const remaining = existing.filter((r) => r.requestId !== requestId)
        const nextMap = { ...state.activeBotRunsByConversationId }
        if (remaining.length === 0) {
          delete nextMap[conversationId]
        } else {
          nextMap[conversationId] = remaining
        }
        return { activeBotRunsByConversationId: nextMap }
      })
    },

    cancelConversationRuns: async (conversationId) => {
      const existing = get().activeBotRunsByConversationId[conversationId] ?? []
      for (const run of existing) {
        const ctrl = activeRunAbortControllers.get(run.requestId)
        if (ctrl) {
          ctrl.abort()
          activeRunAbortControllers.delete(run.requestId)
        }
      }
      set((state) => {
        if (!state.activeBotRunsByConversationId[conversationId]) return state
        const nextMap = { ...state.activeBotRunsByConversationId }
        delete nextMap[conversationId]
        return { activeBotRunsByConversationId: nextMap }
      })
      if (existing.length > 0) {
        await Promise.allSettled(
          existing.map((run) =>
            runAuthed((auth) => cancelHubConnectorRun(auth, run.requestId)).catch(() => undefined)
          )
        )
      }
    },

    getActiveProfile: () => {
      const { profiles, activeProfileId } = get()
      return profiles.find((p) => p.id === activeProfileId) ?? null
    },

    getActiveSession: () => {
      const profile = get().getActiveProfile()
      const { activeAccountId } = get()
      if (!profile || !activeAccountId) return null
      return profile.accounts.find((a) => a.accountId === activeAccountId) ?? null
    },

    getActiveScopeKey: () => {
      const profile = get().getActiveProfile()
      const accountId = get().activeAccountId
      if (!profile?.hubId || !accountId) return null
      return makeHubScopeKey(profile.hubId, accountId)
    },

    getActiveScopedData: () => {
      const key = get().getActiveScopeKey()
      if (!key) return null
      return get().scopedData[key] ?? null
    },

    addOrUpdateProfile: ({ id, displayName, endpointUrl }) => {
      const normalized = normalizeServerUrl(endpointUrl)
      if (!normalized.ok) {
        return { ok: false, error: normalized.error }
      }
      const cleanName = displayName.trim() || normalized.endpointUrl
      const targetKey = canonicalEndpointKey(normalized.endpointUrl)
      const existing = id
        ? get().profiles.find((p) => p.id === id)
        : get().profiles.find((p) => canonicalEndpointKey(p.endpointUrl) === targetKey)

      if (existing) {
        let survivingId = existing.id
        updateAndPersist((st) => {
          const updated = st.profiles.map((p) =>
            p.id === existing.id
              ? {
                  ...p,
                  displayName: cleanName,
                  endpointUrl: normalized.endpointUrl,
                  wsUrl: normalized.wsUrl,
                  tlsEnabled: normalized.endpointUrl.startsWith('https://')
                }
              : p
          )
          const deduped = deduplicateServerProfiles(updated, st.activeProfileId)
          const matched = deduped.profiles.find(
            (p) => canonicalEndpointKey(p.endpointUrl) === targetKey
          )
          survivingId = matched?.id ?? existing.id
          return {
            profiles: deduped.profiles,
            activeProfileId: deduped.activeProfileId
          }
        })
        return { ok: true, profileId: survivingId }
      }

      const profileId = `srv_${createIdempotencyKey('p').slice(-10)}`
      const nextProfile: HubServerProfile = {
        id: profileId,
        displayName: cleanName,
        endpointUrl: normalized.endpointUrl,
        wsUrl: normalized.wsUrl,
        hubId: null,
        hubVersion: null,
        protocolVersion: null,
        minClientVersion: null,
        compatibility: null,
        latencyMs: null,
        serverTimeMs: null,
        clockOffsetMs: 0,
        tlsEnabled: normalized.endpointUrl.startsWith('https://'),
        userAuthEnabled: false,
        connectionState: 'idle',
        lastError: null,
        lastProbedAtMs: null,
        accounts: []
      }
      let survivingId = profileId
      updateAndPersist((st) => {
        const deduped = deduplicateServerProfiles([...st.profiles, nextProfile], st.activeProfileId)
        const matched = deduped.profiles.find(
          (p) => canonicalEndpointKey(p.endpointUrl) === targetKey
        )
        survivingId = matched?.id ?? profileId
        return {
          profiles: deduped.profiles,
          activeProfileId: deduped.activeProfileId
        }
      })
      return { ok: true, profileId: survivingId }
    },

    submitServerEndpoint: async ({ id, displayName, endpointUrl }) => {
      const normalized = normalizeServerUrl(endpointUrl)
      if (!normalized.ok) {
        return { ok: false, code: 'INVALID_URL', error: normalized.error }
      }
      const trimmedName = displayName.trim()
      const targetKey = canonicalEndpointKey(normalized.endpointUrl)

      const applyProbedFields = (
        p: HubServerProfile,
        result: HubHealthProbeResult,
        nextName: string,
        recordReversiblePrevious: boolean
      ): { readonly profile: HubServerProfile; readonly cookieReauthCount: number } => {
        const cookieTransition = recordReversiblePrevious
          ? transitionWebCookieAccountsOnEndpointChange(p.accounts, result.endpointUrl)
          : { accounts: [...p.accounts], transitionedAccountIds: [] }
        const hasReauth = cookieTransition.accounts.some((a) => a.authState === 'reauth_required')
        const cookieReauthNote =
          cookieTransition.transitionedAccountIds.length > 0
            ? '服务器已切换为跨源地址，原有同源 Cookie 刷新凭据无法跨源复用；已安全保留草稿与离线待发队列，请重新验证身份或直接访问新域名打开 Web 端。'
            : null
        return {
          cookieReauthCount: cookieTransition.transitionedAccountIds.length,
          profile: {
            ...p,
            displayName: nextName,
            endpointUrl: result.endpointUrl,
            wsUrl: result.wsUrl,
            hubId: result.hubId,
            hubVersion: result.hubVersion,
            hubRuntime: result.hubRuntime ?? p.hubRuntime ?? null,
            buildCommit: result.buildCommit ?? p.buildCommit ?? null,
            hubUpdatedAt: result.hubUpdatedAt ?? p.hubUpdatedAt ?? null,
            protocolVersion: result.protocolVersion,
            minClientVersion: result.minClientVersion,
            capabilities: [...result.capabilities],
            ...(result.negotiatedCapabilities
              ? { negotiatedCapabilities: [...result.negotiatedCapabilities] }
              : {}),
            compatibility: result.compatibility,
            latencyMs: result.latencyMs,
            serverTimeMs: result.serverTimeMs,
            clockOffsetMs: result.clockOffsetMs,
            tlsEnabled: result.tlsEnabled,
            userAuthEnabled: result.userAuthEnabled,
            ...(result.publicOrigin !== undefined ? { publicOrigin: result.publicOrigin } : {}),
            ...(recordReversiblePrevious
              ? {
                  previousEndpointUrl: p.endpointUrl,
                  previousDisplayName: p.displayName,
                  endpointMigratedAtMs: Date.now()
                }
              : {}),
            accounts: cookieTransition.accounts,
            connectionState: hasReauth
              ? ('reauth_required' as const)
              : cookieTransition.accounts.length > 0
                ? ('connected' as const)
                : ('idle' as const),
            lastError: cookieReauthNote ?? (hasReauth ? p.lastError : null),
            lastProbedAtMs: Date.now()
          }
        }
      }

      const applyVerifiedEndpointUpdate = async (
        existingId: string,
        probed: HubHealthProbeResult,
        nextName: string
      ): Promise<{ ok: true; profileId: string } | { ok: false; code?: string; error: string }> => {
        const liveExisting = get().profiles.find((p) => p.id === existingId)
        if (!liveExisting) {
          return { ok: false, code: 'PROFILE_NOT_FOUND', error: '服务器配置不存在' }
        }
        if (liveExisting.hubId && liveExisting.hubId !== probed.hubId) {
          return {
            ok: false,
            code: 'DIFFERENT_HUB_ID',
            error: `目标地址属于不同 Hub（实测 ${probed.hubId}，原配置 ${liveExisting.hubId}），为防止覆盖会话与跨 Hub 迁移密钥，已拒绝修改原配置；请作为新服务器独立添加。`
          }
        }
        const endpointChanged =
          canonicalEndpointKey(liveExisting.endpointUrl) !== canonicalEndpointKey(probed.endpointUrl)
        const isActive = get().activeProfileId === liveExisting.id
        const activeAcct = isActive ? get().activeAccountId : null

        // Fail-closed ordering: commit desktop main-process upsert FIRST so any write failure
        // leaves the existing live WebSocket, in-flight requests, and proxy origin map untouched.
        if (getDesktopServerProfilesBridge()) {
          const synced = await syncDesktopProfileToMain({
            hubId: probed.hubId,
            displayName: nextName,
            endpointUrl: probed.endpointUrl,
            ...(activeAcct ?? liveExisting.accounts[0]?.accountId
              ? { activeAccountId: activeAcct ?? liveExisting.accounts[0]?.accountId }
              : {})
          })
          if (!synced.ok) {
            return {
              ok: false,
              code: 'DESKTOP_SYNC_FAILED',
              error: synced.error ?? '无法将新服务器地址写入桌面安全存储，已保留原地址。'
            }
          }
        }

        if (endpointChanged && isActive) {
          teardownActiveWs(false)
          if (liveExisting.hubId) {
            abortDesktopHubScope({ hubId: liveExisting.hubId })
          }
          for (const ctrl of activeRunAbortControllers.values()) ctrl.abort()
          activeRunAbortControllers.clear()
        }

        let cookieReauthCount = 0
        updateAndPersist((st) => ({
          profiles: st.profiles.map((p) => {
            if (p.id !== liveExisting.id) return p
            const applied = applyProbedFields(p, probed, nextName, endpointChanged)
            cookieReauthCount = applied.cookieReauthCount
            return applied.profile
          }),
          pendingEndpointMigration: null,
          ...(endpointChanged && isActive ? { wsStatus: 'disconnected' as const, botGroupsReadFor: null } : {})
        }))

        if (endpointChanged && isActive && activeAcct) {
          const updatedSession = get()
            .profiles.find((p) => p.id === liveExisting.id)
            ?.accounts.find((a) => a.accountId === activeAcct)
          if (
            updatedSession &&
            updatedSession.authState !== 'reauth_required' &&
            !updatedSession.mustChangePassword &&
            !updatedSession.user?.mustChangePassword
          ) {
            await setDesktopActiveSelection({ hubId: probed.hubId, accountId: activeAcct })
            try {
              await get().syncActiveHub()
            } catch {
              /* syncActiveHub reports its own error state */
            }
            const activeConvId = get().getActiveScopedData()?.activeConversationId ?? undefined
            await get().connectActiveWs(activeConvId)
            pushNotice(
              'success',
              `已将服务器「${nextName}」地址更新为 ${probed.endpointUrl}，保留原账号会话并已重新连接（原地址已保留，可随时恢复）。`
            )
          } else if (cookieReauthCount > 0) {
            pushNotice(
              'warning',
              `已将服务器「${nextName}」地址更新为 ${probed.endpointUrl}；原同源浏览器 Cookie 无法跨源复用，已安全保留草稿与离线待发消息，请重新验证身份或直接访问新域名。`
            )
          }
        } else if (endpointChanged) {
          pushNotice(
            cookieReauthCount > 0 ? 'warning' : 'success',
            cookieReauthCount > 0
              ? `已将服务器「${nextName}」地址更新为 ${probed.endpointUrl}；原同源 Cookie 会话需在新地址重新验证（本地数据与待发队列已保留）。`
              : `已将服务器「${nextName}」地址更新为 ${probed.endpointUrl}，原配置已保留以便随时恢复。`
          )
        }
        return { ok: true, profileId: liveExisting.id }
      }

      // Branch 1: Editing an existing server profile
      if (id) {
        const existing = get().profiles.find((p) => p.id === id)
        if (!existing) {
          return { ok: false, code: 'PROFILE_NOT_FOUND', error: '服务器配置不存在' }
        }
        const nextName =
          trimmedName ||
          (existing.displayName === existing.endpointUrl
            ? normalized.endpointUrl
            : existing.displayName)
        let probed: HubHealthProbeResult
        try {
          probed = await probeHubHealth(normalized.endpointUrl)
        } catch (err) {
          const msg =
            err instanceof HubClientError
              ? err.friendlyMessage
              : '服务器探测失败，已保留原配置；请检查地址与网络状态。'
          return { ok: false, code: err instanceof HubClientError ? err.code : 'PROBE_FAILED', error: msg }
        }

        if (existing.hubId && existing.hubId !== probed.hubId) {
          return {
            ok: false,
            code: 'DIFFERENT_HUB_ID',
            error: `目标地址属于不同 Hub（实测 ${probed.hubId}，原配置 ${existing.hubId}），为防止覆盖会话与跨 Hub 迁移密钥，已拒绝修改原配置；请改用「新增服务器」独立添加。`
          }
        }

        const otherCollision = get().profiles.find(
          (p) =>
            p.id !== existing.id &&
            (canonicalEndpointKey(p.endpointUrl) === targetKey ||
              (Boolean(p.hubId) && p.hubId === probed.hubId))
        )
        if (otherCollision) {
          return {
            ok: false,
            code: 'EXISTING_HUB_COLLISION',
            error: `该地址对应的 Hub（${probed.hubId}）已存在于服务器「${otherCollision.displayName}」（${otherCollision.endpointUrl}）中；为防止自动合并不同账号或覆盖会话，已拒绝重复绑定。`
          }
        }

        const isTlsDowngrade =
          isHttpsEndpoint(existing.endpointUrl) && !isHttpsEndpoint(probed.endpointUrl)
        if (isTlsDowngrade) {
          const migration = buildPendingEndpointMigration({
            mode: 'edit_tls_downgrade',
            existing,
            candidateDisplayName: nextName,
            candidateEndpointUrl: probed.endpointUrl,
            probedCandidate: probed
          })
          set({ pendingEndpointMigration: migration })
          return {
            ok: true,
            outcome: 'tls_downgrade_confirmation',
            profileId: existing.id,
            migration
          }
        }

        const applied = await applyVerifiedEndpointUpdate(existing.id, probed, nextName)
        if (!applied.ok) return applied
        return { ok: true, outcome: 'updated', profileId: applied.profileId }
      }

      // Branch 2: Adding a server — check exact normalized URL match first (supports same-domain multi-account)
      const exactSameUrl = get().profiles.find(
        (p) => canonicalEndpointKey(p.endpointUrl) === targetKey
      )
      if (exactSameUrl) {
        let probed: HubHealthProbeResult
        try {
          probed = await probeHubHealth(normalized.endpointUrl)
        } catch (err) {
          const msg =
            err instanceof HubClientError
              ? err.friendlyMessage
              : '服务器探测失败，已保留原配置；请检查地址与网络状态。'
          return { ok: false, code: err instanceof HubClientError ? err.code : 'PROBE_FAILED', error: msg }
        }
        if (exactSameUrl.hubId && exactSameUrl.hubId !== probed.hubId) {
          return {
            ok: false,
            code: 'DIFFERENT_HUB_ID',
            error: `该地址当前返回的 Hub ID（${probed.hubId}）与本机已保存的（${exactSameUrl.hubId}）不一致，已阻止覆盖现有会话。`
          }
        }
        const keepName =
          exactSameUrl.displayName && exactSameUrl.displayName !== exactSameUrl.endpointUrl
            ? exactSameUrl.displayName
            : trimmedName || exactSameUrl.displayName || probed.endpointUrl
        const applied = await applyVerifiedEndpointUpdate(exactSameUrl.id, probed, keepName)
        if (!applied.ok) return applied
        pushNotice(
          'info',
          `服务器地址 ${probed.endpointUrl} 已存在于「${keepName}」中，已保留现有账号会话；可直接在下方「登录 / 配对」登录同域名下的其他账号。`
        )
        return { ok: true, outcome: 'already_configured', profileId: exactSameUrl.id }
      }

      // Probe BEFORE mutating `profiles` so there is never a transient 2-card flicker or silent discard.
      let probed: HubHealthProbeResult
      try {
        probed = await probeHubHealth(normalized.endpointUrl)
      } catch (err) {
        const msg =
          err instanceof HubClientError ? err.friendlyMessage : '服务器探测失败，请检查地址与网络状态。'
        return { ok: false, code: err instanceof HubClientError ? err.code : 'PROBE_FAILED', error: msg }
      }

      // Detect same Hub ID on a different endpoint URL -> NEVER silently deduplicate or discard!
      const sameHubExisting = get().profiles.find(
        (p) => Boolean(p.hubId) && p.hubId === probed.hubId
      )
      if (sameHubExisting) {
        const candidateDisplayName =
          trimmedName ||
          (sameHubExisting.displayName === sameHubExisting.endpointUrl
            ? probed.endpointUrl
            : sameHubExisting.displayName)
        const existingAuthoritativeOrigin = await resolveAuthoritativeExistingPublicOrigin(
          sameHubExisting
        )
        const migration = buildPendingEndpointMigration({
          mode: 'same_hub_add_conflict',
          existing: sameHubExisting,
          candidateDisplayName,
          candidateEndpointUrl: probed.endpointUrl,
          probedCandidate: probed,
          existingCanonicalOverride: existingAuthoritativeOrigin
        })
        set({ pendingEndpointMigration: migration })
        return {
          ok: true,
          outcome: 'same_hub_conflict',
          profileId: sameHubExisting.id,
          migration
        }
      }

      // Distinct Hub -> create new independent server profile atomically with verified probe metadata.
      const profileId = `srv_${createIdempotencyKey('p').slice(-10)}`
      const cleanName = trimmedName || probed.endpointUrl
      const nextProfile: HubServerProfile = {
        id: profileId,
        displayName: cleanName,
        endpointUrl: probed.endpointUrl,
        wsUrl: probed.wsUrl,
        hubId: probed.hubId,
        hubVersion: probed.hubVersion,
        hubRuntime: probed.hubRuntime ?? null,
        buildCommit: probed.buildCommit ?? null,
        hubUpdatedAt: probed.hubUpdatedAt ?? null,
        protocolVersion: probed.protocolVersion,
        minClientVersion: probed.minClientVersion,
        capabilities: [...probed.capabilities],
        ...(probed.negotiatedCapabilities
          ? { negotiatedCapabilities: [...probed.negotiatedCapabilities] }
          : {}),
        compatibility: probed.compatibility,
        latencyMs: probed.latencyMs,
        serverTimeMs: probed.serverTimeMs,
        clockOffsetMs: probed.clockOffsetMs,
        tlsEnabled: probed.tlsEnabled,
        userAuthEnabled: probed.userAuthEnabled,
        ...(probed.publicOrigin !== undefined ? { publicOrigin: probed.publicOrigin } : {}),
        connectionState: 'idle',
        lastError: null,
        lastProbedAtMs: Date.now(),
        accounts: []
      }
      if (getDesktopServerProfilesBridge()) {
        const synced = await syncDesktopProfileToMain({
          hubId: probed.hubId,
          displayName: cleanName,
          endpointUrl: probed.endpointUrl
        })
        if (!synced.ok) {
          return {
            ok: false,
            code: 'DESKTOP_SYNC_FAILED',
            error: synced.error ?? '无法将新服务器写入桌面安全存储。'
          }
        }
      }
      updateAndPersist((st) => ({
        profiles: [...st.profiles, nextProfile],
        activeProfileId: st.activeProfileId ?? profileId,
        pendingEndpointMigration: null
      }))
      return { ok: true, outcome: 'created', profileId }
    },

    confirmPendingEndpointMigration: async (options) => {
      const pending = get().pendingEndpointMigration
      if (!pending) {
        return { ok: false, code: 'NO_PENDING_MIGRATION', error: '没有待确认的服务器地址迁移操作。' }
      }
      const existing = get().profiles.find((p) => p.id === pending.existingProfileId)
      if (!existing) {
        set({ pendingEndpointMigration: null })
        return { ok: false, code: 'PROFILE_NOT_FOUND', error: '原服务器配置已不存在。' }
      }

      const rawTarget =
        options?.targetEndpointUrl ??
        pending.recommendedEndpointUrl ??
        pending.candidateEndpointUrl
      const normalized = normalizeServerUrl(rawTarget)
      if (!normalized.ok) {
        return { ok: false, code: 'INVALID_URL', error: normalized.error }
      }

      const isTlsDowngrade =
        isHttpsEndpoint(existing.endpointUrl) && !isHttpsEndpoint(normalized.endpointUrl)
      if (isTlsDowngrade) {
        const allowExplicit =
          options?.allowExplicitLoopbackDowngrade === true &&
          normalized.isLoopback === true &&
          pending.mode !== 'same_hub_add_conflict'
        if (!allowExplicit) {
          return {
            ok: false,
            code: 'TLS_DOWNGRADE_FORBIDDEN',
            error: '为防止降级 TLS，拒绝将已启用的 HTTPS 服务器地址替换为明文 HTTP 地址。'
          }
        }
      }

      // Check target URL collision against any OTHER saved profile (prevents duplicate-domain shadowing).
      const targetKey = canonicalEndpointKey(normalized.endpointUrl)
      const otherCollision = get().profiles.find(
        (p) => p.id !== existing.id && canonicalEndpointKey(p.endpointUrl) === targetKey
      )
      if (otherCollision) {
        return {
          ok: false,
          code: 'EXISTING_HUB_COLLISION',
          error: `目标地址 ${normalized.endpointUrl} 已被服务器「${otherCollision.displayName}」占用；为防止自动合并不同账号或遮蔽已有登录入口，已中止地址迁移。`
        }
      }

      // If target is already equal to existing endpoint, simply dismiss without mutating.
      if (canonicalEndpointKey(existing.endpointUrl) === targetKey) {
        set({ pendingEndpointMigration: null })
        pushNotice('info', `已保持服务器「${existing.displayName}」当前地址 ${existing.endpointUrl} 不变。`)
        return { ok: true, profileId: existing.id }
      }

      let verifiedProbe: HubHealthProbeResult
      if (
        pending.probedCandidate &&
        canonicalEndpointKey(pending.probedCandidate.endpointUrl) === targetKey &&
        pending.probedCandidate.hubId === pending.hubId
      ) {
        verifiedProbe = pending.probedCandidate
      } else {
        try {
          verifiedProbe = await probeHubHealth(normalized.endpointUrl)
        } catch (err) {
          const msg =
            err instanceof HubClientError
              ? err.friendlyMessage
              : '目标地址连通性验证失败，已保留原服务器地址。'
          return { ok: false, code: err instanceof HubClientError ? err.code : 'PROBE_FAILED', error: msg }
        }
      }

      // Re-validate migration state & live profile after async probe (prevents resurrection after cancel/delete).
      const livePending = get().pendingEndpointMigration
      const liveExisting = get().profiles.find((p) => p.id === existing.id)
      if (
        livePending !== pending ||
        !liveExisting ||
        canonicalEndpointKey(liveExisting.endpointUrl) !== canonicalEndpointKey(existing.endpointUrl)
      ) {
        return {
          ok: false,
          code: 'MIGRATION_CANCELLED',
          error: '地址迁移已取消或原服务器配置已变更，已中止更新。'
        }
      }

      // Validate BOTH `liveExisting.hubId` and `pending.hubId` (covers unprobed edit_tls_downgrade cases).
      const expectedHubId = liveExisting.hubId || pending.hubId
      if (expectedHubId && verifiedProbe.hubId !== expectedHubId) {
        return {
          ok: false,
          code: 'DIFFERENT_HUB_ID',
          error: `目标地址返回的 Hub ID（${verifiedProbe.hubId}）与现有服务器（${expectedHubId}）不一致，已中止地址更新以防会话覆盖与密钥风险。`
        }
      }

      const nextName =
        options?.updateDisplayName === true
          ? pending.candidateDisplayName
          : liveExisting.displayName === liveExisting.endpointUrl
            ? verifiedProbe.endpointUrl
            : liveExisting.displayName
      const isActive = get().activeProfileId === liveExisting.id
      const activeAcct = isActive ? get().activeAccountId : null

      // Fail-closed ordering: commit main-process `upsert` FIRST so failure leaves existing WS,
      // in-flight requests, and proxy origin mappings completely intact.
      if (getDesktopServerProfilesBridge()) {
        const synced = await syncDesktopProfileToMain({
          hubId: verifiedProbe.hubId,
          displayName: nextName,
          endpointUrl: verifiedProbe.endpointUrl,
          ...(activeAcct ?? liveExisting.accounts[0]?.accountId
            ? { activeAccountId: activeAcct ?? liveExisting.accounts[0]?.accountId }
            : {})
        })
        if (!synced.ok) {
          return {
            ok: false,
            code: 'DESKTOP_SYNC_FAILED',
            error: synced.error ?? '无法将新服务器地址写入桌面安全存储，已保留原地址。'
          }
        }
      }

      if (isActive) {
        teardownActiveWs(false)
        if (liveExisting.hubId) {
          abortDesktopHubScope({ hubId: liveExisting.hubId })
        }
        for (const ctrl of activeRunAbortControllers.values()) ctrl.abort()
        activeRunAbortControllers.clear()
      }

      let cookieReauthCount = 0
      updateAndPersist((st) => ({
        profiles: st.profiles.map((p) => {
          if (p.id !== liveExisting.id) return p
          const cookieTransition = transitionWebCookieAccountsOnEndpointChange(
            p.accounts,
            verifiedProbe.endpointUrl
          )
          cookieReauthCount = cookieTransition.transitionedAccountIds.length
          const hasReauth = cookieTransition.accounts.some((a) => a.authState === 'reauth_required')
          const cookieReauthNote =
            cookieReauthCount > 0
              ? '服务器已切换为跨源地址，原有同源 Cookie 刷新凭据无法跨源复用；已安全保留草稿与离线待发队列，请重新验证身份或直接访问新域名打开 Web 端。'
              : null
          return {
            ...p,
            displayName: nextName,
            endpointUrl: verifiedProbe.endpointUrl,
            wsUrl: verifiedProbe.wsUrl,
            hubId: verifiedProbe.hubId,
            hubVersion: verifiedProbe.hubVersion,
            hubRuntime: verifiedProbe.hubRuntime ?? p.hubRuntime ?? null,
            buildCommit: verifiedProbe.buildCommit ?? p.buildCommit ?? null,
            hubUpdatedAt: verifiedProbe.hubUpdatedAt ?? p.hubUpdatedAt ?? null,
            protocolVersion: verifiedProbe.protocolVersion,
            minClientVersion: verifiedProbe.minClientVersion,
            capabilities: [...verifiedProbe.capabilities],
            ...(verifiedProbe.negotiatedCapabilities
              ? { negotiatedCapabilities: [...verifiedProbe.negotiatedCapabilities] }
              : {}),
            compatibility: verifiedProbe.compatibility,
            latencyMs: verifiedProbe.latencyMs,
            serverTimeMs: verifiedProbe.serverTimeMs,
            clockOffsetMs: verifiedProbe.clockOffsetMs,
            tlsEnabled: verifiedProbe.tlsEnabled,
            userAuthEnabled: verifiedProbe.userAuthEnabled,
            ...(verifiedProbe.publicOrigin !== undefined
              ? { publicOrigin: verifiedProbe.publicOrigin }
              : {}),
            previousEndpointUrl: p.endpointUrl,
            previousDisplayName: p.displayName,
            endpointMigratedAtMs: Date.now(),
            accounts: cookieTransition.accounts,
            connectionState: hasReauth
              ? ('reauth_required' as const)
              : cookieTransition.accounts.length > 0
                ? ('connected' as const)
                : ('idle' as const),
            lastError: cookieReauthNote ?? (hasReauth ? p.lastError : null),
            lastProbedAtMs: Date.now()
          }
        }),
        pendingEndpointMigration: null,
        ...(isActive ? { wsStatus: 'disconnected' as const, botGroupsReadFor: null } : {})
      }))

      if (isActive && activeAcct) {
        const updatedSession = get()
          .profiles.find((p) => p.id === liveExisting.id)
          ?.accounts.find((a) => a.accountId === activeAcct)
        if (
          updatedSession &&
          updatedSession.authState !== 'reauth_required' &&
          !updatedSession.mustChangePassword &&
          !updatedSession.user?.mustChangePassword
        ) {
          await setDesktopActiveSelection({ hubId: verifiedProbe.hubId, accountId: activeAcct })
          try {
            await get().syncActiveHub()
          } catch {
            /* syncActiveHub surfaces its own error */
          }
          const activeConvId = get().getActiveScopedData()?.activeConversationId ?? undefined
          await get().connectActiveWs(activeConvId)
          pushNotice(
            'success',
            `已将「${nextName}」的服务器地址更新为 ${verifiedProbe.endpointUrl}，原账号会话已保留并完成重连（原地址 ${liveExisting.endpointUrl} 已保留以便随时恢复）。`
          )
        } else if (cookieReauthCount > 0) {
          pushNotice(
            'warning',
            `已将「${nextName}」的服务器地址更新为 ${verifiedProbe.endpointUrl}；原同源浏览器 Cookie 无法跨源复用，已安全保留草稿与离线待发消息，请重新验证身份或直接访问新域名。`
          )
        }
      } else {
        pushNotice(
          cookieReauthCount > 0 ? 'warning' : 'success',
          cookieReauthCount > 0
            ? `已将「${nextName}」的服务器地址更新为 ${verifiedProbe.endpointUrl}；原同源 Cookie 会话需在新地址重新验证（本地数据与待发队列已保留）。`
            : `已将「${nextName}」的服务器地址更新为 ${verifiedProbe.endpointUrl}（原地址 ${liveExisting.endpointUrl} 已保留以便随时恢复）。`
        )
      }

      return { ok: true, profileId: liveExisting.id }
    },

    cancelPendingEndpointMigration: () => {
      set({ pendingEndpointMigration: null })
    },

    requestRevertProfileEndpoint: async (profileId) => {
      const profile = get().profiles.find((p) => p.id === profileId)
      if (!profile) {
        return { ok: false, code: 'PROFILE_NOT_FOUND', error: '服务器配置不存在' }
      }
      const prevUrl = profile.previousEndpointUrl?.trim()
      if (!prevUrl) {
        return { ok: false, code: 'NO_PREVIOUS_ENDPOINT', error: '该服务器没有可恢复的历史地址。' }
      }
      const normalized = normalizeServerUrl(prevUrl)
      if (!normalized.ok) {
        return { ok: false, code: 'INVALID_URL', error: normalized.error }
      }
      if (canonicalEndpointKey(profile.endpointUrl) === canonicalEndpointKey(normalized.endpointUrl)) {
        return { ok: true, requiresConfirmation: false, profileId: profile.id }
      }

      let probed: HubHealthProbeResult
      try {
        probed = await probeHubHealth(normalized.endpointUrl)
      } catch (err) {
        const msg =
          err instanceof HubClientError
            ? err.friendlyMessage
            : '原服务器地址当前不可达，已保留现行地址。'
        return { ok: false, code: err instanceof HubClientError ? err.code : 'PROBE_FAILED', error: msg }
      }
      if (profile.hubId && probed.hubId !== profile.hubId) {
        return {
          ok: false,
          code: 'DIFFERENT_HUB_ID',
          error: `原地址当前返回了不同的 Hub ID（${probed.hubId}），为安全起见已拒绝回退。`
        }
      }

      const isTlsDowngrade =
        isHttpsEndpoint(profile.endpointUrl) && !isHttpsEndpoint(probed.endpointUrl)
      const migration = buildPendingEndpointMigration({
        mode: 'revert_tls_downgrade',
        existing: profile,
        candidateDisplayName: profile.previousDisplayName ?? profile.displayName,
        candidateEndpointUrl: probed.endpointUrl,
        probedCandidate: probed
      })

      if (isTlsDowngrade) {
        set({ pendingEndpointMigration: migration })
        return { ok: true, requiresConfirmation: true, profileId: profile.id }
      }

      set({ pendingEndpointMigration: migration })
      const confirmed = await get().confirmPendingEndpointMigration({
        targetEndpointUrl: probed.endpointUrl,
        updateDisplayName: Boolean(profile.previousDisplayName)
      })
      if (!confirmed.ok) return confirmed
      return { ok: true, requiresConfirmation: false, profileId: confirmed.profileId }
    },

    deduplicateProfiles: () => {
      updateAndPersist((st) => {
        const deduped = deduplicateServerProfiles(st.profiles, st.activeProfileId)
        return {
          profiles: deduped.profiles,
          activeProfileId: deduped.activeProfileId
        }
      })
    },

    removeProfile: (profileId) => {
      const target = get().profiles.find((p) => p.id === profileId)
      if (!target) return
      if (target.hubId) {
        for (const acc of target.accounts) {
          clearPendingRefreshAttempt({ hubId: target.hubId, accountId: acc.accountId })
        }
        purgeMemory(target.hubId)
        webAuth.notifyProfileRemoved(target.hubId, target.accounts.map((a) => a.accountId))
        abortDesktopHubScope({ hubId: target.hubId })
        removeDesktopProfileFromMain(target.hubId)
      }
      const removingActive = get().activeProfileId === profileId
      if (removingActive) {
        teardownActiveWs(true)
        for (const ctrl of activeRunAbortControllers.values()) ctrl.abort()
        activeRunAbortControllers.clear()
      }
      updateAndPersist((st) => {
        const nextProfiles = st.profiles.filter((p) => p.id !== profileId)
        const nextScoped: Record<string, ScopedHubData> = {}
        for (const [k, v] of Object.entries(st.scopedData)) {
          if (target.hubId && k.startsWith(`${target.hubId}::`)) continue
          nextScoped[k] = v
        }
        const wasActive = st.activeProfileId === profileId
        const fallbackProfile = wasActive ? nextProfiles.find((p) => p.accounts.length > 0) ?? null : null
        return {
          profiles: nextProfiles,
          scopedData: nextScoped,
          activeProfileId: wasActive ? (fallbackProfile?.id ?? null) : st.activeProfileId,
          activeAccountId: wasActive
            ? (fallbackProfile?.accounts[0]?.accountId ?? null)
            : st.activeAccountId,
          pendingEndpointMigration:
            st.pendingEndpointMigration?.existingProfileId === profileId
              ? null
              : st.pendingEndpointMigration,
          ...(wasActive ? { wsStatus: 'disconnected' as const, botGroupsReadFor: null } : {})
        }
      })
      if (removingActive && getDesktopServerProfilesBridge()) {
        const fallback = get().getActiveProfile()
        void setDesktopActiveSelection({ hubId: fallback?.hubId ?? null, accountId: get().activeAccountId })
        if (fallback?.hubId && get().activeAccountId) void get().connectActiveWs()
      }
      pushNotice('info', `已删除服务器「${target.displayName}」及其本机隔离缓存与凭据。`)
    },

    probeProfile: async (profileId) => {
      const profile = get().profiles.find((p) => p.id === profileId)
      if (!profile) return { ok: false, error: '服务器配置不存在' }

      updateAndPersist((st) => ({
        profiles: st.profiles.map((p) =>
          p.id === profileId ? { ...p, connectionState: 'probing', lastError: null } : p
        )
      }))

      try {
        const result = await probeHubHealth(profile.endpointUrl)
        const liveProfile = get().profiles.find((p) => p.id === profileId)
        if (!liveProfile) return { ok: false, error: '服务器配置不存在' }

        // Guard 1: Existing paired profile's endpoint now returns a different Hub ID -> fail closed.
        if (liveProfile.hubId && liveProfile.hubId !== result.hubId) {
          const msg = `探测到 Hub ID 不一致（预期 ${liveProfile.hubId}，实测 ${result.hubId}），已拒绝自动覆盖配置以防会话错配。`
          updateAndPersist((st) => ({
            profiles: st.profiles.map((p) =>
              p.id === profileId
                ? { ...p, connectionState: 'error', lastError: msg, lastProbedAtMs: Date.now() }
                : p
            )
          }))
          return { ok: false, error: msg }
        }

        // Guard 2: Only for newly added unauthenticated candidates (`accounts.length === 0`):
        // if another existing profile already has the same Hub ID with a DIFFERENT endpoint,
        // surface an explicit migration prompt instead of silently dropping or overwriting main process!
        // Already-paired multi-account profiles (`accounts.length > 0`) MUST continue updating their own probe metadata.
        const sameHubOther =
          liveProfile.accounts.length === 0
            ? get().profiles.find(
                (p) =>
                  p.id !== profileId &&
                  Boolean(p.hubId) &&
                  p.hubId === result.hubId &&
                  canonicalEndpointKey(p.endpointUrl) !== canonicalEndpointKey(result.endpointUrl)
              )
            : undefined
        if (sameHubOther) {
          const existingAuthoritativeOrigin = await resolveAuthoritativeExistingPublicOrigin(
            sameHubOther
          )
          const migration = buildPendingEndpointMigration({
            mode: 'same_hub_add_conflict',
            existing: sameHubOther,
            candidateDisplayName: liveProfile.displayName,
            candidateEndpointUrl: result.endpointUrl,
            probedCandidate: result,
            existingCanonicalOverride: existingAuthoritativeOrigin
          })
          updateAndPersist((st) => ({
            profiles: st.profiles.filter((p) => p.id !== profileId),
            activeProfileId:
              st.activeProfileId === profileId ? sameHubOther.id : st.activeProfileId,
            pendingEndpointMigration: migration
          }))
          pushNotice(
            'warning',
            `检测到 ${result.endpointUrl} 与现有服务器「${sameHubOther.displayName}」（${sameHubOther.endpointUrl}）属于同一 Hub（${result.hubId}），请在上方确认是否更新现有服务器地址。`
          )
          return { ok: true }
        }

        updateAndPersist((st) => {
          const updated = st.profiles.map((p) =>
            p.id === profileId
              ? {
                  ...p,
                  endpointUrl: result.endpointUrl,
                  wsUrl: result.wsUrl,
                  hubId: result.hubId,
                  hubVersion: result.hubVersion,
                  hubRuntime: result.hubRuntime ?? p.hubRuntime ?? null,
                  buildCommit: result.buildCommit ?? p.buildCommit ?? null,
                  hubUpdatedAt: result.hubUpdatedAt ?? p.hubUpdatedAt ?? null,
                  protocolVersion: result.protocolVersion,
                  minClientVersion: result.minClientVersion,
                  capabilities: [...result.capabilities],
                  ...(result.negotiatedCapabilities
                    ? { negotiatedCapabilities: [...result.negotiatedCapabilities] }
                    : {}),
                  compatibility: result.compatibility,
                  latencyMs: result.latencyMs,
                  serverTimeMs: result.serverTimeMs,
                  clockOffsetMs: result.clockOffsetMs,
                  tlsEnabled: result.tlsEnabled,
                  userAuthEnabled: result.userAuthEnabled,
                  ...(result.publicOrigin !== undefined
                    ? { publicOrigin: result.publicOrigin }
                    : {}),
                  connectionState: p.accounts.some((a) => a.authState === 'reauth_required')
                    ? ('reauth_required' as const)
                    : p.accounts.length > 0
                      ? ('connected' as const)
                      : ('idle' as const),
                  lastError: p.accounts.some((a) => a.authState === 'reauth_required')
                    ? p.lastError
                    : null,
                  lastProbedAtMs: Date.now()
                }
              : p
          )
          const deduped = deduplicateServerProfiles(updated, st.activeProfileId)
          return {
            profiles: deduped.profiles,
            activeProfileId: deduped.activeProfileId
          }
        })
        const surviving =
          get().profiles.find((p) => p.id === profileId) ??
          get().profiles.find((p) => p.hubId === result.hubId)
        if (surviving) {
          void syncDesktopProfileToMain({
            hubId: result.hubId,
            displayName: surviving.displayName,
            endpointUrl: surviving.endpointUrl
          })
        }
        return { ok: true }
      } catch (err) {
        const msg =
          err instanceof HubClientError ? err.friendlyMessage : '服务器探测失败，请检查地址与网络状态。'
        updateAndPersist((st) => ({
          profiles: st.profiles.map((p) =>
            p.id === profileId
              ? {
                  ...p,
                  connectionState: 'offline',
                  lastError: msg,
                  lastProbedAtMs: Date.now()
                }
              : p
          )
        }))
        return { ok: false, error: msg }
      }
    },

    pairWithServer: async (profileId, { pairingToken, deviceName }) => {
      const probe = await get().probeProfile(profileId)
      if (!probe.ok) {
        return { ok: false, error: probe.error }
      }
      const profile = get().profiles.find((p) => p.id === profileId)
      if (!profile || !profile.hubId) {
        return { ok: false, error: '无法读取服务器 Hub 标识，请重试连接探测。' }
      }

      try {
        if (getDesktopServerProfilesBridge()) {
          const synced = await syncDesktopProfileToMain({
            hubId: profile.hubId,
            displayName: profile.displayName,
            endpointUrl: profile.endpointUrl
          })
          if (!synced.ok) {
            const msg = synced.error ?? '无法将服务器配置写入桌面安全存储，已中止配对。'
            pushNotice('error', msg)
            return { ok: false, error: msg }
          }
        }
        const useCookieTrack = isSameOriginWebCookieEligible(
          profile.endpointUrl,
          profile.capabilities
        )
        const issued = await completeHubPairing(
          profile.endpointUrl,
          profile.clockOffsetMs,
          {
            pairingToken,
            deviceName,
            platform: getDesktopServerProfilesBridge() ? 'linux' : 'web',
            ...(useCookieTrack ? { refreshTransport: 'cookie' as const } : {})
          },
          profile.hubId
        )
        const isCookieSession =
          useCookieTrack && issued.cookieRefreshActive === true && Boolean(issued.csrfToken?.trim())
        if (useCookieTrack && !isCookieSession) {
          throw new HubClientError(
            502,
            'INVALID_AUTH_RESPONSE',
            '服务器配对响应未确认 Cookie 刷新激活（缺少 cookieRefreshActive 或 csrfToken）。'
          )
        }
        const session: PairedAccountSession = {
          accountId: issued.device.accountId,
          tenantId: issued.device.tenantId,
          ownerId: issued.device.ownerId,
          deviceId: issued.device.deviceId,
          deviceName: issued.device.deviceName,
          deviceKeyFingerprint: issued.device.deviceKeyFingerprint,
          sessionId: issued.device.sessionId,
          accessToken: issued.accessToken,
          refreshToken: isCookieSession ? '' : issued.refreshToken,
          refreshTransport: isCookieSession ? 'cookie' : 'json',
          ...(isCookieSession ? { csrfToken: issued.csrfToken!.trim() } : {}),
          authState: 'active',
          reauthReason: null,
          accessExpiresAtMs:
            typeof issued.accessExpiresAtMs === 'number'
              ? issued.accessExpiresAtMs
              : issued.device.accessExpiresAtMs,
          refreshExpiresAtMs:
            typeof issued.refreshExpiresAtMs === 'number'
              ? issued.refreshExpiresAtMs
              : issued.device.refreshExpiresAtMs,
          scopes: issued.device.scopes,
          pairedAtMs: Date.now(),
          authMode: 'pairing_token'
        }

        // Desktop new pairing MUST be backed by safeStorage sentinel — never silently fall back to plaintext localStorage.
        if (
          getDesktopServerProfilesBridge() &&
          !isDesktopVaultTokenSentinel(session.accessToken)
        ) {
          const desktopVaultRes = await saveDesktopSessionToVault(profile, session)
          if (!desktopVaultRes.ok) {
            pushNotice('error', desktopVaultRes.error)
            return { ok: false, error: desktopVaultRes.error }
          }
        }
        const storedSession: PairedAccountSession = getDesktopServerProfilesBridge()
          ? {
              ...session,
              accessToken: DESKTOP_VAULT_TOKEN_SENTINEL,
              refreshToken: DESKTOP_VAULT_TOKEN_SENTINEL
            }
          : session

        teardownActiveWs(true)
        setDesktopActiveSelection({ hubId: profile.hubId, accountId: storedSession.accountId })
        clearPendingRefreshAttempt({ hubId: profile.hubId, accountId: storedSession.accountId })
        webAuth.clearScopeState({ hubId: profile.hubId, accountId: storedSession.accountId })

        // NV-ROLL-03 & single-slot isolation: if switching to a DIFFERENT account while another
        // account on this Hub was in `reauth_required` (or held the single Cookie slot), purge
        // the superseded account's drafts, readingPositions, scopedData, and offlineOutbox FIRST.
        const latestBeforeCommit = get().profiles.find((p) => p.id === profileId)
        const accountsToPurge = (latestBeforeCommit?.accounts ?? []).filter(
          (a) =>
            a.accountId !== storedSession.accountId &&
            (a.authState === 'reauth_required' ||
              (isCookieSession && a.refreshTransport === 'cookie'))
        )
        const purgedAccountIds = new Set(accountsToPurge.map((a) => a.accountId))
        for (const stale of accountsToPurge) {
          const staleKey = makeHubScopeKey(profile.hubId, stale.accountId)
          clearPendingRefreshAttempt({ hubId: profile.hubId, accountId: stale.accountId })
          webAuth.notifyRevoked({ hubId: profile.hubId, accountId: stale.accountId }, 'account_switched')
          purgeMemory(staleKey)
          clearHubConversationPrefsForScope(staleKey)
          clearHubBotAppearanceForScope(staleKey)
        }

        const wasSameAccountReauth = Boolean(
          latestBeforeCommit?.accounts.some(
            (a) => a.accountId === storedSession.accountId && a.authState === 'reauth_required'
          )
        )
        const scopeKey = makeHubScopeKey(profile.hubId, storedSession.accountId)
        updateAndPersist((st) => {
          const nextScoped = { ...st.scopedData }
          for (const purgedAcctId of purgedAccountIds) {
            delete nextScoped[makeHubScopeKey(profile.hubId!, purgedAcctId)]
          }
          nextScoped[scopeKey] =
            nextScoped[scopeKey] ??
            createEmptyScopedHubData(profile.hubId!, storedSession.accountId)
          return {
            profiles: st.profiles.map((p) =>
              p.id !== profileId
                ? p
                : {
                    ...p,
                    connectionState: 'connected',
                    lastError: null,
                    accounts: [
                      ...p.accounts.filter(
                        (a) =>
                          a.accountId !== storedSession.accountId &&
                          !purgedAccountIds.has(a.accountId)
                      ),
                      storedSession
                    ]
                  }
            ),
            activeProfileId: profileId,
            activeAccountId: storedSession.accountId,
            wsLastRevokeReason: null,
            botGroupsReadFor: null,
            scopedData: nextScoped
          }
        })

        if (isCookieSession && isOrdinaryWebBrowser()) {
          webAuth.broadcastRefreshed({
            hubId: profile.hubId,
            accountId: storedSession.accountId,
            accessToken: storedSession.accessToken,
            accessExpiresAtMs: storedSession.accessExpiresAtMs
          })
        }

        await get().syncActiveHub()
        if (wasSameAccountReauth && (get().scopedData[scopeKey]?.offlineOutbox.length ?? 0) > 0) {
          await get().flushOfflineOutbox()
        }
        const activeConvId = get().getActiveScopedData()?.activeConversationId ?? undefined
        await get().connectActiveWs(activeConvId)
        pushNotice('success', `已连接服务器「${profile.displayName}」（账号 ${session.accountId} · 设备 ${session.deviceId.slice(0, 12)}…）`)
        return { ok: true, accountId: session.accountId, deviceId: session.deviceId }
      } catch (err) {
        const msg =
          err instanceof HubClientError ? err.friendlyMessage : '设备配对失败，请确认一次性配对码有效。'
        pushNotice('error', msg)
        return { ok: false, error: msg }
      }
    },

    loginWithPassword: (profileId, input) => get().signIn(profileId, input),
    signIn: async (profileId, input) => {
      const probe = await get().probeProfile(profileId)
      if (!probe.ok) {
        return { ok: false, error: probe.error }
      }
      const profile = get().profiles.find((p) => p.id === profileId)
      if (!profile || !profile.hubId) {
        return { ok: false, error: '无法读取服务器 Hub 标识，请重试连接探测。' }
      }

      const oauth = 'provider' in input ? input : null
      if (oauth && (oauth.signal.aborted || !getDesktopServerProfilesBridge() ||
          oauth.hubId !== profile.hubId || oauth.endpointUrl !== profile.endpointUrl)) {
        return { ok: false, error: '服务器已变更或登录已取消。' }
      }
      try {
        if (getDesktopServerProfilesBridge()) {
          const synced = await syncDesktopProfileToMain({
            hubId: profile.hubId,
            displayName: profile.displayName,
            endpointUrl: profile.endpointUrl
          })
          if (!synced.ok) {
            const msg = synced.error ?? '无法将服务器配置写入桌面安全存储，已中止登录。'
            pushNotice('error', msg)
            return { ok: false, error: msg }
          }
        }
        const useCookieTrack = isSameOriginWebCookieEligible(
          profile.endpointUrl,
          profile.capabilities
        )
        const issued = 'provider' in input
          ? await loginWithDesktopOAuth(profile.hubId, input.provider, input.signal, input.invite)
          : await loginWithHubUser(
              profile.endpointUrl,
              profile.clockOffsetMs,
              {
                username: input.username,
                password: input.password,
                deviceName: input.deviceName,
                platform: getDesktopServerProfilesBridge() ? 'linux' : 'web',
                ...(useCookieTrack ? { refreshTransport: 'cookie' as const } : {})
              },
              profile.hubId
            )
        if (oauth && (oauth.signal.aborted || !get().profiles.some(p =>
          p.id === profileId && p.hubId === oauth.hubId && p.endpointUrl === oauth.endpointUrl))) {
          return { ok: false, error: '服务器已变更或登录已取消。' }
        }
        const isCookieSession =
          useCookieTrack && issued.cookieRefreshActive === true && Boolean(issued.csrfToken?.trim())
        if (useCookieTrack && !isCookieSession) {
          throw new HubClientError(
            502,
            'INVALID_AUTH_RESPONSE',
            '服务器登录响应未确认 Cookie 刷新激活（缺少 cookieRefreshActive 或 csrfToken）。'
          )
        }
        const mustChangePassword = Boolean(
          issued.mustChangePassword || issued.user?.mustChangePassword
        )
        const normalizedUser: HubUserProfile | null = issued.user
          ? { ...issued.user, ...(mustChangePassword ? { mustChangePassword: true } : {}) }
          : null
        const session: PairedAccountSession = {
          accountId: issued.device.accountId,
          tenantId: issued.device.tenantId,
          ownerId: issued.device.ownerId,
          deviceId: issued.device.deviceId,
          deviceName: issued.device.deviceName,
          deviceKeyFingerprint: issued.device.deviceKeyFingerprint,
          sessionId: issued.device.sessionId,
          accessToken: issued.accessToken,
          refreshToken: isCookieSession ? '' : issued.refreshToken,
          refreshTransport: isCookieSession ? 'cookie' : 'json',
          ...(isCookieSession ? { csrfToken: issued.csrfToken!.trim() } : {}),
          authState: 'active',
          reauthReason: null,
          ...(mustChangePassword ? { mustChangePassword: true } : {}),
          accessExpiresAtMs:
            typeof issued.accessExpiresAtMs === 'number'
              ? issued.accessExpiresAtMs
              : issued.device.accessExpiresAtMs,
          refreshExpiresAtMs:
            typeof issued.refreshExpiresAtMs === 'number'
              ? issued.refreshExpiresAtMs
              : issued.device.refreshExpiresAtMs,
          scopes: issued.device.scopes,
          pairedAtMs: Date.now(),
          authMode: oauth ? 'oauth' : 'user_password',
          user: normalizedUser
        }

        // Desktop new login MUST be backed by safeStorage sentinel — never silently fall back to plaintext localStorage.
        if (
          getDesktopServerProfilesBridge() &&
          !isDesktopVaultTokenSentinel(session.accessToken)
        ) {
          const desktopVaultRes = await saveDesktopSessionToVault(profile, session)
          if (!desktopVaultRes.ok) {
            pushNotice('error', desktopVaultRes.error)
            return { ok: false, error: desktopVaultRes.error }
          }
        }
        const storedSession: PairedAccountSession = getDesktopServerProfilesBridge()
          ? {
              ...session,
              accessToken: DESKTOP_VAULT_TOKEN_SENTINEL,
              refreshToken: DESKTOP_VAULT_TOKEN_SENTINEL
            }
          : session

        teardownActiveWs(true)
        setDesktopActiveSelection({ hubId: profile.hubId, accountId: storedSession.accountId })
        clearPendingRefreshAttempt({ hubId: profile.hubId, accountId: storedSession.accountId })
        webAuth.clearScopeState({ hubId: profile.hubId, accountId: storedSession.accountId })

        // NV-ROLL-03 & single-slot isolation: purge any superseded `reauth_required` or Cookie-slot account first
        const latestBeforeCommit = get().profiles.find((p) => p.id === profileId)
        const accountsToPurge = (latestBeforeCommit?.accounts ?? []).filter(
          (a) =>
            a.accountId !== storedSession.accountId &&
            (a.authState === 'reauth_required' ||
              (isCookieSession && a.refreshTransport === 'cookie'))
        )
        const purgedAccountIds = new Set(accountsToPurge.map((a) => a.accountId))
        for (const stale of accountsToPurge) {
          const staleKey = makeHubScopeKey(profile.hubId, stale.accountId)
          clearPendingRefreshAttempt({ hubId: profile.hubId, accountId: stale.accountId })
          webAuth.notifyRevoked({ hubId: profile.hubId, accountId: stale.accountId }, 'account_switched')
          purgeMemory(staleKey)
          clearHubConversationPrefsForScope(staleKey)
          clearHubBotAppearanceForScope(staleKey)
        }

        const wasSameAccountReauth = Boolean(
          latestBeforeCommit?.accounts.some(
            (a) => a.accountId === storedSession.accountId && a.authState === 'reauth_required'
          )
        )
        const scopeKey = makeHubScopeKey(profile.hubId, storedSession.accountId)
        updateAndPersist((st) => {
          const nextScoped = { ...st.scopedData }
          for (const purgedAcctId of purgedAccountIds) {
            delete nextScoped[makeHubScopeKey(profile.hubId!, purgedAcctId)]
          }
          nextScoped[scopeKey] =
            nextScoped[scopeKey] ??
            createEmptyScopedHubData(profile.hubId!, storedSession.accountId)
          return {
            profiles: st.profiles.map((p) =>
              p.id !== profileId
                ? p
                : {
                    ...p,
                    userAuthEnabled: true,
                    connectionState: 'connected',
                    lastError: null,
                    accounts: [
                      ...p.accounts.filter(
                        (a) =>
                          a.accountId !== storedSession.accountId &&
                          !purgedAccountIds.has(a.accountId)
                      ),
                      storedSession
                    ]
                  }
            ),
            activeProfileId: profileId,
            activeAccountId: storedSession.accountId,
            wsLastRevokeReason: null,
            botGroupsReadFor: null,
            scopedData: nextScoped
          }
        })

        if (mustChangePassword) {
          const accountLabel =
            normalizedUser?.email ||
            normalizedUser?.displayName ||
            normalizedUser?.username ||
            ('username' in input ? input.username.trim() : '') ||
            session.accountId
          pushNotice('info', '检测到临时密码或首次强制改密要求，请完成密码修改后再进入工作区。')
          return {
            ok: true,
            accountId: session.accountId,
            deviceId: session.deviceId,
            user: normalizedUser,
            mustChangePassword: true,
            accountLabel,
            authForPasswordChange: {
              endpointUrl: profile.endpointUrl,
              accessToken: storedSession.accessToken,
              clockOffsetMs: profile.clockOffsetMs,
              hubId: profile.hubId,
              accountId: storedSession.accountId
            }
          }
        }

        if (isCookieSession && isOrdinaryWebBrowser()) {
          webAuth.broadcastRefreshed({
            hubId: profile.hubId,
            accountId: storedSession.accountId,
            accessToken: storedSession.accessToken,
            accessExpiresAtMs: storedSession.accessExpiresAtMs
          })
        }

        await get().syncActiveHub()
        if (wasSameAccountReauth && (get().scopedData[scopeKey]?.offlineOutbox.length ?? 0) > 0) {
          await get().flushOfflineOutbox()
        }
        const activeConvId = get().getActiveScopedData()?.activeConversationId ?? undefined
        await get().connectActiveWs(activeConvId)
        if (oauth && (get().getActiveScopeKey() !== scopeKey ||
            get().getActiveSession()?.sessionId !== storedSession.sessionId)) {
          return { ok: false, error: '登录会话已变更或被撤销，请重新验证。' }
        }
        const displayUser = normalizedUser?.displayName || normalizedUser?.username || session.accountId
        pushNotice(
          'success',
          `已登录 BotArk 账号「${displayUser}」（${profile.displayName} · 设备 ${session.deviceId.slice(0, 12)}…）`
        )
        return {
          ok: true,
          accountId: session.accountId,
          deviceId: session.deviceId,
          user: normalizedUser
        }
      } catch (err) {
        if (oauth) throw err
        const msg =
          err instanceof HubClientError
            ? err.friendlyMessage
            : 'BotArk 账号登录失败，请检查用户名与口令。'
        pushNotice('error', msg)
        return {
          ok: false,
          error: msg,
          ...(err instanceof HubClientError ? { code: err.code, status: err.status } : {})
        }
      }
    },

    completeMandatoryPasswordChange: async (profileId, accountId) => {
      const profile = get().profiles.find((p) => p.id === profileId)
      const session = profile?.accounts.find((a) => a.accountId === accountId)
      if (!profile?.hubId || !session) return

      const clearedUser: HubUserProfile | null = session.user
        ? { ...session.user, mustChangePassword: false }
        : null
      const clearedSession: PairedAccountSession = {
        ...session,
        mustChangePassword: false,
        user: clearedUser
      }

      updateAndPersist((st) => ({
        profiles: st.profiles.map((p) =>
          p.id !== profileId
            ? p
            : {
                ...p,
                connectionState: 'connected',
                lastError: null,
                accounts: p.accounts.map((a) =>
                  a.accountId === accountId ? clearedSession : a
                )
              }
        ),
        activeProfileId: profileId,
        activeAccountId: accountId,
        wsLastRevokeReason: null
      }))

      if (clearedSession.refreshTransport === 'cookie' && isOrdinaryWebBrowser()) {
        webAuth.broadcastRefreshed({
          hubId: profile.hubId,
          accountId: clearedSession.accountId,
          accessToken: clearedSession.accessToken,
          accessExpiresAtMs: clearedSession.accessExpiresAtMs
        })
      }

      const scopeKey = makeHubScopeKey(profile.hubId, accountId)
      await get().syncActiveHub()
      if ((get().scopedData[scopeKey]?.offlineOutbox.length ?? 0) > 0) {
        await get().flushOfflineOutbox()
      }
      const activeConvId = get().getActiveScopedData()?.activeConversationId ?? undefined
      await get().connectActiveWs(activeConvId)
      const displayUser =
        clearedUser?.displayName || clearedUser?.username || clearedSession.accountId
      pushNotice(
        'success',
        `已完成密码修改并登录 BotArk 账号「${displayUser}」（${profile.displayName} · 设备 ${clearedSession.deviceId.slice(0, 12)}…）`
      )
    },

    refreshAuthDirectory: async (query) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) return
      if (session.mustChangePassword || session.user?.mustChangePassword) return
      const hubId = profile.hubId
      const accountId = session.accountId
      try {
        const [me, devicesRes] = await runAuthed(async (auth) =>
          Promise.all([
            fetchHubAuthMe(auth),
            fetchHubAuthDevices(auth, { limit: 50, ...query })
          ])
        )
        updateScopeData(hubId, accountId, (prev) => ({
          ...prev,
          authMe: me,
          authDevices: devicesRes.devices,
          authDeviceTotalCount: devicesRes.totalCount,
          authDeviceCounts: devicesRes.counts,
          authDeviceAuditCount: devicesRes.auditEntryCount
        }))
        if (me.user) {
          updateAndPersist((st) => ({
            profiles: st.profiles.map((p) =>
              p.id !== profile.id
                ? p
                : {
                    ...p,
                    userAuthEnabled: true,
                    accounts: p.accounts.map((a) =>
                      a.accountId === accountId ? { ...a, user: me.user } : a
                    )
                  }
            )
          }))
        }
      } catch (err) {
        if (err instanceof HubClientError && err.status !== 404 && err.status !== 401) {
          pushNotice('error', err.friendlyMessage)
        }
      }
    },

    revokeManagedDevice: async (targetDeviceId) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) return false
      if (targetDeviceId === session.deviceId) {
        pushNotice('warning', '不能通过远程设备踢出按钮撤销当前会话，请使用「退出登录」流程。')
        return false
      }
      try {
        await runAuthed((auth) =>
          profile.userAuthEnabled || session.authMode === 'user_password'
            ? revokeHubAuthDevice(auth, targetDeviceId, { forbidSelf: true })
            : revokeHubDevice(auth, targetDeviceId)
        )
        await get().refreshAuthDirectory()
        pushNotice('success', `已吊销远端设备 ${targetDeviceId.slice(0, 14)}…，其实时流与令牌已立即失效。`)
        return true
      } catch (err) {
        const msg = err instanceof HubClientError ? err.friendlyMessage : '吊销设备失败'
        pushNotice('error', msg)
        return false
      }
    },

    archiveManagedDevice: async (targetDeviceId) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) return false
      try {
        await runAuthed((auth) => archiveHubAuthDevice(auth, targetDeviceId))
        await get().refreshAuthDirectory()
        pushNotice('success', '已归档该已撤销设备记录（安全审计日志完整保留）。')
        return true
      } catch (err) {
        const msg = err instanceof HubClientError ? err.friendlyMessage : '归档设备记录失败'
        pushNotice('error', msg)
        return false
      }
    },

    archiveAllRevokedDevices: async () => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) return { ok: false, archivedCount: 0 }
      try {
        const res = await runAuthed((auth) => archiveRevokedHubAuthDevices(auth))
        await get().refreshAuthDirectory()
        pushNotice(
          'success',
          res.archivedCount > 0
            ? `已归档 ${res.archivedCount} 条已撤销设备记录（安全审计留存 ${res.auditEntryCount} 条零删除）。`
            : '当前没有需要归档的已撤销设备记录。'
        )
        return { ok: true, archivedCount: res.archivedCount }
      } catch (err) {
        const msg = err instanceof HubClientError ? err.friendlyMessage : '清理已撤销设备失败'
        pushNotice('error', msg)
        return { ok: false, archivedCount: 0 }
      }
    },

    logoutCurrentUser: async () => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) return false
      const hubId = profile.hubId
      const accountId = session.accountId
      const key = makeHubScopeKey(hubId, accountId)
      const isCookieTrack =
        session.refreshTransport === 'cookie' &&
        isOrdinaryWebBrowser() &&
        isSameOriginEndpoint(profile.endpointUrl)

      let confirmed = true
      try {
        await runAuthed<unknown>((auth, _p, liveSession) => {
          if (isCookieTrack) {
            // RHEA-708 v2 §3.2 / NV-ISO-05: Cookie track ALWAYS uses POST /api/hub/v1/auth/logout
            // with `credentials: 'same-origin'` + CSRF + account/device headers to emit Max-Age=0.
            return logoutHubUser(auth, {
              csrfToken: liveSession.csrfToken ?? session.csrfToken,
              accountId: liveSession.accountId,
              deviceId: liveSession.deviceId
            })
          }
          return profile.userAuthEnabled || session.authMode === 'user_password'
            ? logoutHubUser(auth)
            : revokeHubDevice(auth, session.deviceId)
        })
      } catch {
        confirmed = false
      }
      clearPendingRefreshAttempt({ hubId, accountId })
      webAuth.notifyLogout({ hubId, accountId })

      teardownActiveWs(true)
      abortDesktopHubScope({ hubId, accountId })
      clearDesktopSessionFromMain({ hubId, accountId })
      for (const ctrl of activeRunAbortControllers.values()) ctrl.abort()
      activeRunAbortControllers.clear()
      const debounceTimer = configSyncDebounceTimers.get(key)
      if (debounceTimer) {
        clearTimeout(debounceTimer)
        configSyncDebounceTimers.delete(key)
        pendingDomains.delete(key)
      }
      const collabTimer = collabRefreshDebounceTimers.get(`${key}::collab`)
      if (collabTimer) {
        clearTimeout(collabTimer)
        collabRefreshDebounceTimers.delete(`${key}::collab`)
      }
      clearHubConversationPrefsForScope(key)
      clearHubBotAppearanceForScope(key)
      setPromptTemplatesHubAdapter(null)
      updateAndPersist((st) => {
        const nextScoped = { ...st.scopedData }
        delete nextScoped[key]
        const nextRefs = { ...st.resolvedReferencesByScope }
        delete nextRefs[key]
        const nextWindows = { ...st.contextWindowsByScope }
        delete nextWindows[key]
        return {
          wsStatus: 'disconnected',
          wsLastRevokeReason: null,
          botGroupsReadFor: null,
          activeBotRunsByConversationId: {},
          resolvedReferencesByScope: nextRefs,
          contextWindowsByScope: nextWindows,
          navigationReturnStack: st.navigationReturnStack.filter((e) => e.hubId !== hubId),
          scopedData: nextScoped,
          profiles: st.profiles.map((p) => {
            if (p.id !== profile.id) return p
            const remaining = p.accounts.filter((a) => a.accountId !== accountId)
            return {
              ...p,
              connectionState: remaining.length > 0 ? 'connected' : 'idle',
              lastError: null,
              accounts: remaining
            }
          }),
          activeAccountId:
            st.activeProfileId === profile.id && st.activeAccountId === accountId
              ? null
              : st.activeAccountId
        }
      })
      if (!confirmed) {
        pushNotice('warning', '本机已退出，服务端未确认撤销。请联网后在设备管理中检查并撤销该会话。')
        return false
      }
      pushNotice('success', '已安全退出登录，当前短期令牌已撤销并断开实时 WS 连接。')
      return true
    },

    requestSwitchTarget: (targetProfileId, targetAccountId) => {
      const targetProfile = get().profiles.find((p) => p.id === targetProfileId)
      if (!targetProfile) return false
      const resolvedAccountId =
        targetAccountId ?? targetProfile.accounts[0]?.accountId ?? null

      if (
        get().activeProfileId === targetProfileId &&
        get().activeAccountId === resolvedAccountId
      ) {
        return true
      }

      const currentScoped = get().getActiveScopedData()
      const unsyncedCount = currentScoped?.offlineOutbox.length ?? 0
      if (unsyncedCount > 0) {
        const currentProfile = get().getActiveProfile()
        set({
          pendingSwitch: {
            targetProfileId,
            targetAccountId: resolvedAccountId,
            fromLabel: `${currentProfile?.displayName ?? '当前服务器'} (${get().activeAccountId ?? '-'})`,
            toLabel: `${targetProfile.displayName} (${resolvedAccountId ?? '未配对'})`,
            unsyncedCount
          }
        })
        return false
      }

      const previousProfile = get().getActiveProfile()
      const previousAccountId = get().activeAccountId
      teardownActiveWs(true)
      if (previousProfile?.hubId) {
        abortDesktopHubScope({
          hubId: previousProfile.hubId,
          ...(previousAccountId ? { accountId: previousAccountId } : {})
        })
      }
      setDesktopActiveSelection({
        hubId: targetProfile.hubId,
        accountId: resolvedAccountId
      })
      for (const ctrl of activeRunAbortControllers.values()) ctrl.abort()
      activeRunAbortControllers.clear()
      updateAndPersist(() => ({
        activeProfileId: targetProfileId,
        activeAccountId: resolvedAccountId,
        wsStatus: 'disconnected',
        wsLastRevokeReason: null,
        botGroupsReadFor: null,
        activeBotRunsByConversationId: {},
        pendingSwitch: null
      }))
      if (resolvedAccountId) {
        void get().syncActiveHub().then(() => {
          const convId = get().getActiveScopedData()?.activeConversationId ?? undefined
          return get().connectActiveWs(convId)
        })
      }
      pushNotice('info', `已切换至「${targetProfile.displayName}」${resolvedAccountId ? `（账号 ${resolvedAccountId}）` : ''}，本地缓存与游标已按服务器隔离。`)
      return true
    },

    confirmPendingSwitch: async () => {
      const pending = get().pendingSwitch
      if (!pending) return
      const previousProfile = get().getActiveProfile()
      const previousAccountId = get().activeAccountId
      const targetProfile = get().profiles.find((p) => p.id === pending.targetProfileId)
      teardownActiveWs(true)
      if (previousProfile?.hubId) {
        abortDesktopHubScope({
          hubId: previousProfile.hubId,
          ...(previousAccountId ? { accountId: previousAccountId } : {})
        })
      }
      setDesktopActiveSelection({
        hubId: targetProfile?.hubId ?? null,
        accountId: pending.targetAccountId
      })
      for (const ctrl of activeRunAbortControllers.values()) ctrl.abort()
      activeRunAbortControllers.clear()
      updateAndPersist(() => ({
        activeProfileId: pending.targetProfileId,
        activeAccountId: pending.targetAccountId,
        wsStatus: 'disconnected',
        wsLastRevokeReason: null,
        botGroupsReadFor: null,
        activeBotRunsByConversationId: {},
        pendingSwitch: null
      }))
      if (pending.targetAccountId) {
        await get().syncActiveHub()
        const convId = get().getActiveScopedData()?.activeConversationId ?? undefined
        await get().connectActiveWs(convId)
      }
      pushNotice(
        'info',
        `已切换至 ${pending.toLabel}（原服务器 ${pending.unsyncedCount} 条未发消息已安全保留在原隔离队列，零自动迁移）。`
      )
    },

    cancelPendingSwitch: () => set({ pendingSwitch: null }),

    disconnectActive: () => {
      const profileId = get().activeProfileId
      teardownActiveWs(true)
      setPromptTemplatesHubAdapter(null)
      for (const ctrl of activeRunAbortControllers.values()) ctrl.abort()
      activeRunAbortControllers.clear()
      updateAndPersist((st) => ({
        wsStatus: 'disconnected',
        wsManualDisconnected: true,
        botGroupsReadFor: null,
        activeBotRunsByConversationId: {},
        profiles: st.profiles.map((p) =>
          p.id === profileId ? { ...p, connectionState: 'offline', lastError: '用户主动断开连接' } : p
        )
      }))
      pushNotice('info', '已断开当前服务器实时连接，离线期间发送的消息将进入本机隔离待发队列。')
    },

    reconnectActive: async () => {
      const profileId = get().activeProfileId
      const accountId = get().activeAccountId
      if (!profileId || !accountId) return false
      wsManualClosed = false
      set({ wsManualDisconnected: false })
      const probe = await get().probeProfile(profileId)
      if (!probe.ok) {
        pushNotice('error', probe.error)
        return false
      }
      try {
        await get().syncActiveHub()
        const flushResult = await get().flushOfflineOutbox()
        const activeConvId = get().getActiveScopedData()?.activeConversationId ?? undefined
        await get().connectActiveWs(activeConvId)
        if (flushResult.delivered > 0) {
          pushNotice('success', `服务器已重连，已自动补发 ${flushResult.delivered} 条离线待发消息。`)
        } else {
          pushNotice('success', '服务器重连成功，实时同步已恢复。')
        }
        return true
      } catch (err) {
        const msg = err instanceof HubClientError ? err.friendlyMessage : '重连失败'
        pushNotice('error', msg)
        return false
      }
    },

    refreshActiveToken: async () => {
      const profileId = get().activeProfileId
      const accountId = get().activeAccountId
      if (!profileId || !accountId) return false
      try {
        const res = await ensureValidAuth(profileId, accountId, true)
        maybeAutoReconnectWsAfterAuth(profileId, accountId)
        pushNotice(
          'success',
          res.session.refreshTransport === 'cookie'
            ? '短期会话令牌已通过 HttpOnly Cookie 轨道完成轮换。'
            : '短期会话令牌已通过 /api/hub/v1/sessions/refresh 完成轮换。'
        )
        return true
      } catch (err) {
        const msg = err instanceof HubClientError ? err.friendlyMessage : '刷新短期令牌失败'
        pushNotice('error', msg)
        return false
      }
    },

    revokeCurrentDevice: async () => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) return false
      const isCookieTrack =
        session.refreshTransport === 'cookie' &&
        isOrdinaryWebBrowser() &&
        isSameOriginEndpoint(profile.endpointUrl)
      try {
        if (isCookieTrack) {
          // RHEA-708 v2 §3.2 / NV-ISO-05: Web Cookie track MUST use POST /api/hub/v1/auth/logout
          // (`credentials: 'same-origin'`) rather than `credentials: 'omit'` `/devices/{id}/revoke`.
          await runAuthed((auth, _p, liveSession) =>
            logoutHubUser(auth, {
              csrfToken: liveSession.csrfToken ?? session.csrfToken,
              accountId: liveSession.accountId,
              deviceId: liveSession.deviceId
            })
          )
        } else {
          await runAuthed((auth) => revokeHubDevice(auth, session.deviceId))
        }
        // Note: Server also pushes `session.revoked` (4401) over active WS; ensure local cleanup immediately
        get().handleSessionRevoked(profile.hubId, session.accountId, 'device_revoked')
        return true
      } catch (err) {
        const msg = err instanceof HubClientError ? err.friendlyMessage : '撤权设备失败'
        pushNotice('error', msg)
        return false
      }
    },

    handleReauthRequired: (hubId, accountId, reason) => {
      const key = makeHubScopeKey(hubId, accountId)
      clearPendingRefreshAttempt({ hubId, accountId })
      webAuth.notifyReauthRequired({ hubId, accountId }, reason)
      if (activeWsScope === key || get().getActiveScopeKey() === key) {
        teardownActiveWs(true)
      }
      for (const ctrl of activeRunAbortControllers.values()) ctrl.abort()
      activeRunAbortControllers.clear()
      const reasonBanner =
        reason === 'COOKIE_REFRESH_DISABLED'
          ? '服务器已关闭 Cookie 刷新模式，请重新验证身份（草稿与离线待发队列已安全保留）。'
          : reason === 'REFRESH_COOKIE_MISSING'
            ? '浏览器刷新凭证缺失或已被清理，请重新验证身份（草稿与离线待发队列已安全保留）。'
            : `会话刷新凭证已失效（${reason}），请重新验证身份（草稿与离线待发队列已安全保留）。`

      // Branch 1 (reauth_required): clear memory accessToken & csrfToken ONLY.
      // STRICTLY preserve `scopedData[key]` (including `offlineOutbox`, `activeConversationId`),
      // `botark.hub.composerDrafts.v1`, `botark.hub.readingPositions.v1`, `convPrefs`, `botAppearance`.
      updateAndPersist((st) => ({
        ...(st.getActiveScopeKey() === key
          ? {
              wsStatus: 'disconnected' as const,
              wsManualDisconnected: false,
              botGroupsReadFor: null,
              activeBotRunsByConversationId: {}
            }
          : {}),
        profiles: st.profiles.map((p) =>
          p.hubId !== hubId
            ? p
            : {
                ...p,
                connectionState: 'reauth_required',
                lastError: reasonBanner,
                accounts: p.accounts.map((a) =>
                  a.accountId !== accountId
                    ? a
                    : {
                        ...a,
                        accessToken: '',
                        refreshToken: a.refreshTransport === 'cookie' ? '' : a.refreshToken,
                        csrfToken: undefined,
                        authState: 'reauth_required',
                        reauthReason: reason
                      }
                )
              }
        )
      }))
      pushNotice('warning', reasonBanner)
    },

    clearReauthScopeAndSwitch: (profileId, accountId) => {
      const profile = get().profiles.find((p) => p.id === profileId)
      if (!profile?.hubId) return
      // NV-ROLL-03: switching away from a `reauth_required` account MUST execute a full
      // Branch 2 purge first (scopedData, offlineOutbox, composerDrafts, readingPositions, prefs, appearance).
      get().handleSessionRevoked(profile.hubId, accountId, 'account_switched')
      updateAndPersist((st) => ({
        wsStatus: 'disconnected',
        wsLastRevokeReason: null,
        botGroupsReadFor: null,
        profiles: st.profiles.map((p) => {
          if (p.id !== profileId) return p
          const remaining = p.accounts.filter((a) => a.accountId !== accountId)
          return {
            ...p,
            connectionState: remaining.length > 0 ? 'connected' : 'idle',
            lastError: null,
            accounts: remaining
          }
        })
      }))
      pushNotice('info', '已清零原账号本机草稿、阅读位置与离线待发队列，可安全切换其他账号登录。')
    },

    handleSessionRevoked: (hubId, accountId, reason) => {
      clearPendingRefreshAttempt({ hubId, accountId })
      webAuth.notifyRevoked({ hubId, accountId }, reason || 'revoked')
      const key = makeHubScopeKey(hubId, accountId)
      abortDesktopHubScope({ hubId, accountId })
      clearDesktopSessionFromMain({ hubId, accountId })
      if (activeWsScope === key || get().getActiveScopeKey() === key) {
        teardownActiveWs(true)
      }
      for (const ctrl of activeRunAbortControllers.values()) ctrl.abort()
      activeRunAbortControllers.clear()
      const debounceTimer = configSyncDebounceTimers.get(key)
      if (debounceTimer) {
        clearTimeout(debounceTimer)
        configSyncDebounceTimers.delete(key)
        pendingDomains.delete(key)
      }
      const collabTimer = collabRefreshDebounceTimers.get(`${key}::collab`)
      if (collabTimer) {
        clearTimeout(collabTimer)
        collabRefreshDebounceTimers.delete(`${key}::collab`)
      }
      // P0-FE-1: Purge scoped local UI caches on revocation so zero sensitive metadata survives
      for (const snapKey of latestSnapshotReqSeqByConv.keys()) {
        if (snapKey.startsWith(`${key}::`)) latestSnapshotReqSeqByConv.delete(snapKey)
      }
      localOpenedConvSeqByScope.delete(key)
      explicitNavigationSeqByScope.delete(key)
      clearHubConversationPrefsForScope(key)
      clearHubBotAppearanceForScope(key)
      setPromptTemplatesHubAdapter(null)
      const isDisabledOrPending = reason === 'user_disabled' || reason === 'account_pending'
      const revokedLastError = isDisabledOrPending
        ? `账号已停用或待激活（${reason}），本机凭据、聊天缓存与草稿已清退，请联系管理员。`
        : `设备授权已被撤销（${reason}），本机凭据与敏感缓存已清退。`
      const revokedNotice = isDisabledOrPending
        ? `账号已停用或待激活（${reason}）：实时流已断流，本地凭据、聊天缓存与草稿已安全清退，请联系管理员。`
        : `设备授权已撤销（${reason}）：实时流已断流，本地令牌与敏感消息缓存已安全清退。`
      updateAndPersist((st) => {
        const nextScoped = { ...st.scopedData }
        delete nextScoped[key]
        return {
          wsStatus: 'revoked',
          wsManualDisconnected: false,
          wsLastRevokeReason: reason,
          botGroupsReadFor: null,
          activeBotRunsByConversationId: {},
          resolvedReferencesByScope: Object.fromEntries(
            Object.entries(st.resolvedReferencesByScope).filter(([k]) => k !== key)
          ),
          contextWindowsByScope: Object.fromEntries(
            Object.entries(st.contextWindowsByScope).filter(([k]) => k !== key)
          ),
          navigationReturnStack: st.navigationReturnStack.filter((e) => e.hubId !== hubId),
          scopedData: nextScoped,
          profiles: st.profiles.map((p) =>
            p.hubId !== hubId
              ? p
              : {
                  ...p,
                  connectionState: 'revoked',
                  lastError: revokedLastError,
                  accounts: p.accounts.filter((a) => a.accountId !== accountId)
                }
          ),
          activeAccountId:
            st.profiles.find((p) => p.id === st.activeProfileId)?.hubId === hubId &&
            st.activeAccountId === accountId
              ? null
              : st.activeAccountId
        }
      })
      pushNotice('warning', revokedNotice)
    },

    hydrateDesktopVault: () => {
      // App startup and authenticated calls must share the same vault read and selection write.
      if (!desktopVaultHydrationPromise) {
        desktopVaultHydrationPromise = hydrateVault().then(result => {
          desktopVaultHydrated = result.ok
          return result
        }).finally(() => {
          desktopVaultHydrationPromise = null
        })
      }
      return desktopVaultHydrationPromise
    },

    workspaceAction: async action => {
      const key = get().getActiveScopeKey()
      await runAuthed(auth => manageWorkspace(auth, action))
      if (key === get().getActiveScopeKey()) await get().syncActiveHub()
    },

    patchOwnLocalBot: async (routeKey, change) => {
      const key = get().getActiveScopeKey()
      const scope = get().getActiveScopedData()
      return runAuthed((auth, profile, session) => {
        const owned = scope?.bots.some(b => b.routeKey === routeKey && b.route.accountId === session.accountId &&
          b.locality === 'desktop_local_node' && b.tenantId === session.tenantId)
        if (!scope || !owned || get().getActiveScopeKey() !== key || profile.hubId !== scope.hubId ||
            session.accountId !== scope.accountId) throw new Error('Wrong owner')
        return patchLocalBot(auth, routeKey, change)
      })
    },

    changeLocalGrant: async action => {
      const bridge = globalThis.window?.botark?.executionNode
      const scope = get().getActiveScopedData()
      const key = get().getActiveScopeKey()
      if (!scope || !key || nodeBusy) throw new Error('Node unavailable')
      const { hubId, accountId } = scope
      const workspaceId = 'workspaceId' in action ? action.workspaceId : undefined
      const active = () => get().getActiveScopeKey() === key && get().wsStatus === 'connected' &&
        get().getActiveProfile()?.connectionState === 'connected' && (!workspaceId ||
          (get().getActiveScopedData()?.policy?.workspaceMode === 'shared_workspace' &&
           get().getActiveScopedData()?.policy?.workspaceId === workspaceId))
      nodeBusy = true
      let refresh = action.kind !== 'reconcile'
      try {
        await runAuthed(async (auth, profile, session) => {
          if (!active() || profile.hubId !== hubId || session.accountId !== accountId) throw new Error('Session changed')
          if (action.kind === 'tombstone') {
            if (!bridge) throw new Error('No desktop')
            await tombstoneLocalRoute(bridge, auth, hubId, accountId, action.routeKey)
            invalidateBot(hubId, accountId, action.routeKey)
            return
          }
          if ('keys' in action) {
            const keys = action.keys
            if (!keys.length || keys.some(k => !scope.bots.some(b => b.routeKey === k && b.route.accountId === accountId &&
                b.locality === 'desktop_local_node' && b.tenantId === session.tenantId))) throw new Error('Wrong owner')
            if (action.kind === 'scope') {
              for (const k of keys) {
                await patchLocalBot(auth, k, {
                  visibilityScope: workspaceId ? 'shared_workspace' : 'owner_only', workspaceId
                })
                if (workspaceId && bridge?.revokeMainSessionGrant) {
                  await bridge.revokeMainSessionGrant({ hubId, accountId, routeKey: k }).catch(() => undefined)
                }
              }
            } else {
              await revokeLocalBots(auth, keys)
              if (bridge?.revokeMainSessionGrant) {
                for (const k of keys) {
                  await bridge.revokeMainSessionGrant({ hubId, accountId, routeKey: k }).catch(() => undefined)
                }
              }
              if (bridge) await pruneLocalNode(bridge, hubId, accountId, k => keys.includes(k))
              for (const k of keys) invalidateBot(hubId, accountId, k)
            }
            return
          }
          if (!bridge) throw new Error('No desktop')
          const changed = await syncLocalNode(
            bridge,
            auth,
            hubId,
            accountId,
            session.deviceId,
            action.grants,
            active,
            action.kind === 'publish'
              ? { publish: true, workspaceId }
              : { publish: false, directory: scope.bots, syncMetadata: action.syncMetadata }
          )
          if (changed) refresh = true
        })
      } finally {
        if (refresh && get().getActiveScopeKey() === key) await get().syncActiveHub()
        nodeBusy = false
      }
    },

    setMainSessionDirectDmAuth: async (routeKey, enabled, localBinding) => {
      const bridge = globalThis.window?.botark?.executionNode
      const scope = get().getActiveScopedData()
      const key = get().getActiveScopeKey()
      if (!scope || !key) {
        return { ok: false, error: '尚未连接服务器' }
      }
      const { hubId, accountId } = scope
      const targetBot = scope.bots.find(
        (b) =>
          b.routeKey === routeKey &&
          b.locality === 'desktop_local_node' &&
          b.route.accountId === accountId
      )
      if (enabled && !targetBot) {
        return { ok: false, error: '未找到对应的本机 Bot' }
      }
      if (!enabled && !targetBot && !bridge?.revokeMainSessionGrant) {
        return { ok: false, error: '未找到对应的本机 Bot' }
      }
      if (enabled) {
        if (!bridge?.beginMainSessionGrant || !bridge?.confirmMainSessionGrant) {
          return { ok: false, error: '网页端不能开启主会话跨端直聊，请到绑定该 Bot 的 Mac 桌面端开启' }
        }
        if (targetBot!.providerId !== 'grok') {
          return { ok: false, error: '仅 Grok Bot 支持主会话跨端直聊授权' }
        }
        if (targetBot!.visibilityScope !== 'owner_only') {
          return { ok: false, error: '仅「仅本人」可见的 Bot 可开启主会话跨端直聊' }
        }
        const beginRes = await bridge.beginMainSessionGrant({
          hubId,
          accountId,
          routeKey,
          ...(localBinding?.localAccountId ? { localAccountId: localBinding.localAccountId } : {}),
          ...(localBinding?.selectedAgentId ? { selectedAgentId: localBinding.selectedAgentId } : {}),
          expectedBaseVersion: targetBot!.mainSessionAuthVersion ?? 0
        })
        if (!beginRes.ok) {
          return {
            ok: false,
            error: beginRes.errorMessage || '本地主会话授权写入失败，未开启跨端直聊'
          }
        }
        try {
          const patchRes = await runAuthed((auth) =>
            patchLocalBot(auth, routeKey, { mainSessionDirectDmAuthorized: true })
          )
          const confirmedVersion =
            typeof patchRes.bot?.mainSessionAuthVersion === 'number'
              ? patchRes.bot.mainSessionAuthVersion
              : (targetBot!.mainSessionAuthVersion ?? 0) + 1
          const confirmRes = await bridge.confirmMainSessionGrant({
            hubId,
            accountId,
            routeKey,
            authVersion: confirmedVersion
          })
          if (!confirmRes.ok) {
            await runAuthed((auth) =>
              patchLocalBot(auth, routeKey, { mainSessionDirectDmAuthorized: false })
            ).catch(() => undefined)
            await bridge.revokeMainSessionGrant?.({ hubId, accountId, routeKey }).catch(() => undefined)
            return {
              ok: false,
              error: confirmRes.errorMessage || '本地授权确认落盘失败，已回滚为未授权'
            }
          }
          if (patchRes.bot && get().getActiveScopeKey() === key) {
            updateScopeData(hubId, accountId, (prev) => {
              const nextPending = { ...(prev.pendingMainSessionRevokeByRouteKey ?? {}) }
              delete nextPending[routeKey]
              return {
                ...prev,
                pendingMainSessionRevokeByRouteKey: Object.keys(nextPending).length ? nextPending : undefined,
                bots: prev.bots.map((b) => (b.routeKey === routeKey ? patchRes.bot! : b))
              }
            })
          }
          if (get().getActiveScopeKey() === key) {
            await get().syncActiveHub({ quiet: true }).catch(() => undefined)
          }
          return { ok: true }
        } catch (err) {
          await bridge.revokeMainSessionGrant?.({ hubId, accountId, routeKey }).catch(() => undefined)
          return {
            ok: false,
            error: err instanceof HubClientError ? err.friendlyMessage : '开启主会话跨端直聊失败'
          }
        }
      } else {
        // P1-E (`RHEA-940` / `RHEA-941`): Local-first revocation on Desktop!
        // 1. Revoke local grant + abort this bot's in-flight jobs + persist pending Hub revoke
        //    with the current `baseAuthVersion` FIRST (works even when Hub is offline).
        // 2. Mark ONLY the separate UI map `pendingMainSessionRevokeByRouteKey` — NEVER overwrite
        //    `scope.bots` with an optimistic `false`, otherwise reconciliation would mistake it
        //    for an authoritative Hub revocation and drop the pending retry!
        // 3. Notify Hub (`PATCH false`); clear pending marker ONLY after Hub confirms success.
        let localPersistErr: string | undefined
        const baseAuthVersion =
          typeof targetBot?.mainSessionAuthVersion === 'number' ? targetBot.mainSessionAuthVersion : 0
        if (bridge?.revokeMainSessionGrant) {
          const localRevokeRes = await bridge.revokeMainSessionGrant({
            hubId,
            accountId,
            routeKey,
            markPendingHubRevoke: true,
            baseAuthVersion
          })
          if (!localRevokeRes.ok) {
            localPersistErr =
              localRevokeRes.errorMessage || '本地撤权写盘失败（已在内存中拒绝后续执行，请检查磁盘权限）'
          }
          if (get().getActiveScopeKey() === key) {
            updateScopeData(hubId, accountId, (prev) => ({
              ...prev,
              pendingMainSessionRevokeByRouteKey: {
                ...(prev.pendingMainSessionRevokeByRouteKey ?? {}),
                [routeKey]: true as const
              }
            }))
          }
        }
        try {
          const patchRes = await runAuthed((auth) =>
            patchLocalBot(auth, routeKey, { mainSessionDirectDmAuthorized: false })
          )
          if (bridge?.revokeMainSessionGrant) {
            const clearRes = await bridge.revokeMainSessionGrant({
              hubId,
              accountId,
              routeKey,
              clearPendingHubRevoke: true
            })
            if (!clearRes.ok && !localPersistErr) {
              localPersistErr =
                clearRes.errorMessage || '本地撤权写盘失败（已在内存中拒绝后续执行，请检查磁盘权限）'
            }
          }
          if (get().getActiveScopeKey() === key) {
            updateScopeData(hubId, accountId, (prev) => {
              const nextPending = { ...(prev.pendingMainSessionRevokeByRouteKey ?? {}) }
              delete nextPending[routeKey]
              return {
                ...prev,
                pendingMainSessionRevokeByRouteKey: Object.keys(nextPending).length ? nextPending : undefined,
                ...(patchRes.bot
                  ? { bots: prev.bots.map((b) => (b.routeKey === routeKey ? patchRes.bot! : b)) }
                  : {})
              }
            })
          }
          if (get().getActiveScopeKey() === key) {
            await get().syncActiveHub({ quiet: true }).catch(() => undefined)
          }
          if (localPersistErr) {
            return { ok: false, error: localPersistErr }
          }
          return { ok: true }
        } catch (err) {
          if (bridge?.revokeMainSessionGrant) {
            const pendingNotice = localPersistErr
              ? `本机已在内存中停止，但本地落盘及服务器撤权均失败（将在重连后自动重试服务器撤权）：${localPersistErr}`
              : '本机已停止主会话跨端直聊，服务器撤权待同步（重连或对账时将自动重试）'
            pushNotice('warning', pendingNotice)
            if (localPersistErr) {
              return { ok: false, error: pendingNotice, pendingHubSync: true }
            }
            return { ok: true, pendingHubSync: true, notice: pendingNotice }
          }
          return {
            ok: false,
            error: err instanceof HubClientError ? err.friendlyMessage : '撤销主会话跨端直聊失败'
          }
        }
      }
    },

    openDirectDm: async ({ targetRoute, targetRouteKey, title, shouldActivate }) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) {
        return { ok: false, error: '尚未连接服务器' }
      }
      const dmScopeKey = makeHubScopeKey(profile.hubId, session.accountId)
      const startNavSeq = (shouldActivate?.() ?? true) ? bumpExplicitNavigationSeq(dmScopeKey) : null
      const routeKey = targetRouteKey ?? buildBotRouteKey(targetRoute)
      openingDirectDmInFlightCount += 1
      set({ openingDirectDm: true })
      try {
        const res = await runAuthed((auth) =>
          openOrCreateDirectDm(auth, {
            targetRouteKey: routeKey,
            targetRoute,
            ...(title ? { title } : {})
          })
        )
        const conv = res.conversation ?? res.data
        const convId = conv.conversationId
        // The DM is always stored under the account that asked for it, but never becomes active
        // for another account or after the caller says the user has moved on.
        recordLocalConversationOpened(dmScopeKey, convId)
        const supersededBeforeDirect =
          startNavSeq !== null &&
          (explicitNavigationSeqByScope.get(dmScopeKey) ?? 0) !== startNavSeq
        const activate =
          !supersededBeforeDirect &&
          get().getActiveScopeKey() === dmScopeKey &&
          (shouldActivate?.() ?? true)
        if (activate && !shouldActivate) {
          bumpExplicitNavigationSeq(dmScopeKey)
        }
        updateScopeData(profile.hubId, session.accountId, (prev) => {
          const hasPreview = prev.previews.some((p) => p.conversationId === convId)
          const preview: HubConversationPreview = {
            conversationId: convId,
            kind: 'dm',
            title: conv.title,
            pinned: Boolean(conv.pinned),
            lastVisibleSeq: prev.previews.find((p) => p.conversationId === convId)?.lastVisibleSeq ?? 0,
            unreadCount: 0,
            lastActivityAtMs: conv.updatedAtMs ?? Date.now(),
            ...(conv.primaryBotRoute ? { primaryBotRoute: conv.primaryBotRoute } : {})
          }
          return {
            ...prev,
            conversationsById: { ...prev.conversationsById, [convId]: conv },
            previews: hasPreview ? prev.previews : [preview, ...prev.previews],
            ...(activate && !shouldActivate ? { activeConversationId: convId } : {})
          }
        })
        let activated = activate
        if (activate) {
          if (shouldActivate) activated = await openConversation(convId, shouldActivate)
          else await get().selectConversation(convId)
        }
        return { ok: true, conversationId: convId, created: Boolean(res.created), activated }
      } catch (err) {
        const error = err instanceof HubClientError ? err.friendlyMessage : '无法打开直接私聊'
        const code = err instanceof HubClientError ? err.code : undefined
        pushNotice('warning', error)
        return { ok: false, error, code }
      } finally {
        openingDirectDmInFlightCount = Math.max(0, openingDirectDmInFlightCount - 1)
        set({ openingDirectDm: openingDirectDmInFlightCount > 0 })
      }
    },

    cancelDirectDmRelayJob: async (conversationId, jobId) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) return { ok: false, error: '尚未连接服务器' }
      try {
        const res = await runAuthed((auth) => cancelHubRelayJob(auth, conversationId, jobId))
        const nestedJob = (
          res as {
            readonly job?: {
              readonly state?: string
              readonly cancellationOutcome?: RelayCancellationOutcome
            }
          }
        ).job
        const responseState = nestedJob?.state ?? res.state
        const responseOutcome = nestedJob?.cancellationOutcome ?? res.cancellationOutcome
        let resolvedOutcome: RelayCancellationOutcome | undefined = responseOutcome
        markRelayJobTouchedDuringReconcile(profile.hubId, session.accountId, conversationId, jobId)
        updateScopeData(profile.hubId, session.accountId, (prev) => {
          const map = prev.directDmRelayJobsByConversationId ?? {}
          const list = map[conversationId] ?? []
          const nowMs = Date.now() + (profile.clockOffsetMs ?? 0)
          return {
            ...prev,
            directDmRelayJobsByConversationId: {
              ...map,
              [conversationId]: list.map((j) => {
                if (j.jobId !== jobId) return j
                const nextOutcome = resolveRelayCancellationOutcome(
                  responseOutcome,
                  j.cancellationOutcome
                )
                resolvedOutcome = nextOutcome
                return {
                  ...j,
                  state: responseState ?? 'cancelled',
                  cancellationOutcome: nextOutcome,
                  progressPreview: undefined,
                  updatedAtMs: Math.max(j.updatedAtMs ?? 0, nowMs),
                  completedAtMs: j.completedAtMs ?? nowMs
                }
              })
            }
          }
        })
        return { ok: true, cancellationOutcome: resolvedOutcome }
      } catch (err) {
        const error = err instanceof HubClientError ? err.friendlyMessage : '取消请求失败'
        pushNotice('warning', error)
        return { ok: false, error }
      }
    },

    dismissDirectDmRelayJob: (conversationId, jobId) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session || !conversationId || !jobId) return
      updateScopeData(profile.hubId, session.accountId, (prev) => {
        const existingMap = prev.dismissedRelayJobIdsByConversationId ?? {}
        const prevList = existingMap[conversationId] ?? []
        if (prevList.includes(jobId)) return prev
        const nextList = [...prevList, jobId].slice(-MAX_DISMISSED_RELAY_JOB_IDS_PER_CONV)
        return {
          ...prev,
          dismissedRelayJobIdsByConversationId: {
            ...existingMap,
            [conversationId]: nextList
          }
        }
      })
    },

    reconcileConversationRelayJobs: async (conversationId) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session || !conversationId) return
      await reconcileConversationRelayJobsForScope(profile.hubId, session.accountId, conversationId)
    },

    requestBotGroups: async (scopeKey, request, apply) => {
      const result = await runAuthed((auth, profile, session) => {
        if (get().getActiveScopeKey() !== scopeKey || !profile.hubId ||
            makeHubScopeKey(profile.hubId, session.accountId) !== scopeKey) throw new Error('Scope changed')
        return request(auth)
      })
      const scope = get().scopedData[scopeKey]
      if (apply && scope && get().getActiveScopeKey() === scopeKey) {
        // A directory read that started before this change would bring the old list back.
        bumpDirectoryEpoch(scopeKey)
        updateScopeData(scope.hubId, scope.accountId, (prev) => ({ ...prev, ...apply(prev, result) }))
      }
      return result
    },

    refreshNodes: async () => {
      const key = get().getActiveScopeKey()
      const session = get().getActiveSession()
      const scope = get().getActiveScopedData()
      if (!key || !scope || !session || session.mustChangePassword || session.user?.mustChangePassword) return
      // The expiry timer can run independently of the debounced WS path.
      if (snapshot?.key === key) {
        scheduleDirectorySync(key, 'node')
        return
      }
      const pending = nodeReads.get(key)
      if (pending) return pending
      const epoch = directoryEpoch
      const generation = wsGeneration
      const { hubId, accountId } = scope
      const read = runAuthed(auth => fetchExecutionNodes(auth)).then(nodes => {
        if (epoch !== directoryEpoch || generation !== wsGeneration || get().getActiveScopeKey() !== key) return
        const live = get().getActiveScopedData()
        if (!live) return
        const next = visibleNodes(nodes, live.bots, hubId, accountId, session.tenantId)
        const now = Date.now()
        if (nodeGrantSignature(live.nodes, now) !== nodeGrantSignature(next, now)) {
          return refreshDirectory(key, new Set(['availability']), nodes)
        }
        updateScopeData(hubId, accountId, prev => ({ ...prev, nodes: next }))
      }).catch(() => undefined).finally(() => {
        if (nodeReads.get(key) === read) nodeReads.delete(key)
      })
      nodeReads.set(key, read)
      return read
    },

    syncActiveHub: async (options) => {
      if (getDesktopServerProfilesBridge()) {
        await ensureDesktopVaultHydrated()
      }
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) return
      if (session.mustChangePassword || session.user?.mustChangePassword) return
      const hubId = profile.hubId
      const accountId = session.accountId

      let directorySynced = false
      const syncStartOpenSeq = localConversationOpenSeq
      const epoch = ++directoryEpoch
      const key = makeHubScopeKey(hubId, accountId)
      // Revocation can start a replacement full sync immediately, before the debounce fires.
      if (pendingDomains.get(key)?.has(undefined)) {
        clearTimeout(configSyncDebounceTimers.get(key))
        configSyncDebounceTimers.delete(key)
        pendingDomains.delete(key)
      }
      snapshot = { key, epoch, domains: new Set([undefined]) }
      set({ syncing: true })
      try {
        const shouldFetchUserAuth =
          Boolean(profile.userAuthEnabled) || session.authMode === 'user_password' || session.authMode === 'oauth'
        const [
          previews,
          { items: bots, groups: botGroups },
          nodes,
          policy,
          workspaceContacts,
          delegations,
          connectors,
          authMe,
          authDevicesRes,
          collabProbe, workspaceList
        ] = await runAuthed(async (auth) => {
          // A wake heartbeat can change availability while the node snapshot is in flight.
          const nodeSnapshot = fetchExecutionNodes(auth)
          return Promise.all([
            fetchConversationPreviews(auth),
            // Groups are read after the Bots, so a group that a Bot was just moved to is in the list.
            nodeSnapshot.then(() => fetchDirectoryBots(auth)).then(async (items) => ({
              items,
              groups: profile.capabilities?.includes(BOT_GROUP_SYNC_CAPABILITY)
                ? await fetchHubBotGroups(auth).then((res) => res.groups).catch(() => undefined)
                : undefined
            })),
            nodeSnapshot,
            fetchAccountPolicy(auth),
            fetchWorkspaceContacts(auth),
            fetchHubDelegations(auth),
            listHubCloudConnectors(auth, true).catch(() => [] as HubCloudConnectorView[]),
            shouldFetchUserAuth ? fetchHubAuthMe(auth).catch(() => null) : Promise.resolve(null),
            shouldFetchUserAuth
              ? fetchHubAuthDevices(auth).catch(() => null)
              : Promise.resolve(null),
            Promise.all([
              fetchCollabRuns(auth, { activeOnly: false, limit: 100 }),
              fetchCollabThreads(auth, { status: 'all', includeLegacy: true, limit: 100 })
            ])
              .then(([runsRes, threadsRes]) => ({
                supported: true as const,
                runs: runsRes.runs ?? [],
                threads: threadsRes.threads ?? []
              }))
              .catch((err) => {
                if (isUnsupportedRouteError(err)) {
                  return { supported: false as const, runs: [] as FriendCollabRun[], threads: [] as FriendCollabThread[] }
                }
                return null
              }),
            listWorkspaces(auth).catch(() => undefined)
          ])
        })

        if (epoch !== directoryEpoch || get().getActiveScopeKey() !== makeHubScopeKey(hubId, accountId)) return
        const currentScoped = get().scopedData[makeHubScopeKey(hubId, accountId)]
        const visible = workspaceDirectory(bots, policy, hubId, accountId, session.tenantId)
        const scopedNodes = visibleNodes(nodes, visible, hubId, accountId, session.tenantId)
        const existingConvId = currentScoped?.activeConversationId
        const nextActiveConvId =
          existingConvId && previews.some((p) => p.conversationId === existingConvId)
            ? existingConvId
            : (previews[0]?.conversationId ?? null)

        const activeScopeKeyForSync = makeHubScopeKey(hubId, accountId)
        let autoSelectedDmConvId: string | null = null
        updateScopeData(hubId, accountId, (prev) => {
          const liveConvId = prev.activeConversationId
          const livePreview = liveConvId
            ? prev.previews.find((p) => p.conversationId === liveConvId)
            : undefined
          const openedSeq = liveConvId
            ? (localOpenedConvSeqByScope.get(activeScopeKeyForSync)?.get(liveConvId) ?? 0)
            : 0
          const preserveInFlightLiveConv = Boolean(
            liveConvId &&
              !previews.some((p) => p.conversationId === liveConvId) &&
              prev.conversationsById[liveConvId] &&
              (openingDirectDmInFlightCount > 0 || openedSeq > syncStartOpenSeq)
          )
          const mergedPreviews =
            preserveInFlightLiveConv && livePreview ? [livePreview, ...previews] : previews
          const resolvedActiveConvId =
            liveConvId &&
            (mergedPreviews.some((p) => p.conversationId === liveConvId) ||
              Boolean(get().contextWindowsByScope[activeScopeKeyForSync]?.[liveConvId]))
              ? liveConvId
              : nextActiveConvId
          if (resolvedActiveConvId && resolvedActiveConvId !== liveConvId) {
            const resolvedKind =
              mergedPreviews.find((p) => p.conversationId === resolvedActiveConvId)?.kind ??
              prev.conversationsById[resolvedActiveConvId]?.kind
            if (resolvedKind === 'dm') {
              autoSelectedDmConvId = resolvedActiveConvId
            }
          }
          return reprojectScopedDataFromDirectory({
            ...prev,
            previews: mergedPreviews,
            bots: visible,
            // A failed read keeps the last list for display, but says nothing about deleted groups.
            ...(botGroups ? { botGroups } : {}),
            workspaceList,
            nodes: scopedNodes,
            connectors,
            policy,
            workspaceContacts,
            delegations,
            ...(collabProbe
              ? {
                  collabSupported: collabProbe.supported,
                  collabRuns: collabProbe.runs,
                  collabThreads: collabProbe.threads
                }
              : {}),
            ...(authMe ? { authMe } : {}),
            ...(authDevicesRes
              ? {
                  authDevices: authDevicesRes.devices,
                  authDeviceTotalCount: authDevicesRes.totalCount,
                  authDeviceCounts: authDevicesRes.counts,
                  authDeviceAuditCount: authDevicesRes.auditEntryCount
                }
              : {}),
            activeConversationId: resolvedActiveConvId,
            ...(prev.pendingMainSessionRevokeByRouteKey
              ? (() => {
                  const nextPending: Record<string, true> = {}
                  for (const rk of Object.keys(prev.pendingMainSessionRevokeByRouteKey)) {
                    const freshBot = bots.find((b) => b.routeKey === rk)
                    if (freshBot && freshBot.enabled && freshBot.mainSessionDirectDmAuthorized === true) {
                      nextPending[rk] = true
                    }
                  }
                  return {
                    pendingMainSessionRevokeByRouteKey: Object.keys(nextPending).length
                      ? nextPending
                      : undefined
                  }
                })()
              : {}),
            lastSyncedAtMs: Date.now()
          })
        })
        set({
          botGroupsReadFor: botGroups ? activeScopeKeyForSync : null,
          ...(get().directoryRefreshPendingFor === activeScopeKeyForSync
            ? { directoryRefreshPendingFor: null }
            : {})
        })
        directorySynced = true
        if (snapshot?.epoch === epoch) snapshot = undefined
        if (autoSelectedDmConvId) {
          void reconcileConversationRelayJobsForScope(hubId, accountId, autoSelectedDmConvId)
        }

        if (authMe?.user) {
          updateAndPersist((st) => ({
            profiles: st.profiles.map((p) =>
              p.id !== profile.id
                ? p
                : {
                    ...p,
                    userAuthEnabled: true,
                    accounts: p.accounts.map((a) =>
                      a.accountId === accountId ? { ...a, user: authMe.user } : a
                    )
                  }
            )
          }))
        }

        const effectiveActiveConvId =
          get().scopedData[activeScopeKeyForSync]?.activeConversationId ?? nextActiveConvId
        if (effectiveActiveConvId) {
          const snapReqSeq = beginSnapshotRequest(activeScopeKeyForSync, effectiveActiveConvId)
          try {
            const snapshot = await runAuthed((auth) =>
              fetchConversationSnapshot(auth, effectiveActiveConvId)
            )
            if (!isScopeAccountActive(hubId, accountId)) {
              return
            }
            const fresh = isLatestSnapshotRequest(activeScopeKeyForSync, effectiveActiveConvId, snapReqSeq)
            if (fresh) {
              latestSnapshotReqSeqByConv.set(`${activeScopeKeyForSync}::${effectiveActiveConvId}`, snapReqSeq)
              const inContextWindow = Boolean(
                get().contextWindowsByScope[activeScopeKeyForSync]?.[effectiveActiveConvId]
              )
              updateScopeData(hubId, accountId, (prev) => {
                let nextSnapshotErrors = prev.snapshotErrorByConversationId
                if (nextSnapshotErrors?.[effectiveActiveConvId]) {
                  const copy = { ...nextSnapshotErrors }
                  delete copy[effectiveActiveConvId]
                  nextSnapshotErrors = copy
                }
                return {
                  ...prev,
                  conversationsById: {
                    ...prev.conversationsById,
                    [effectiveActiveConvId]: snapshot.conversation
                  },
                  ...(inContextWindow
                    ? {}
                    : {
                        messagesByConversationId: {
                          ...prev.messagesByConversationId,
                          [effectiveActiveConvId]: mergeSnapshotMessages(
                            snapshot.messages,
                            prev.messagesByConversationId[effectiveActiveConvId] ?? [],
                            { conversationId: effectiveActiveConvId, tenantId: session.tenantId }
                          )
                        }
                      }),
                  cursorsByConversationId: {
                    ...prev.cursorsByConversationId,
                    [effectiveActiveConvId]: snapshot.resumeCursor
                  },
                  ...(nextSnapshotErrors !== prev.snapshotErrorByConversationId
                    ? { snapshotErrorByConversationId: nextSnapshotErrors }
                    : {}),
                  ...(snapshot.relayState
                    ? {
                        relayStateByConversationId: {
                          ...(prev.relayStateByConversationId ?? {}),
                          [effectiveActiveConvId]: snapshot.relayState
                        }
                      }
                    : {})
                }
              })
              if (activeWs && activeWsScope === activeScopeKeyForSync) {
                activeWs.subscribe(effectiveActiveConvId, snapshot.resumeCursor)
              }
            }
          } catch (err) {
            const isRevoked = err instanceof HubClientError && isRevokedAuthError(err)
            if (
              !isRevoked &&
              isLatestSnapshotRequest(activeScopeKeyForSync, effectiveActiveConvId, snapReqSeq) &&
              isScopeAccountActive(hubId, accountId)
            ) {
              const errorText =
                err instanceof HubClientError ? err.friendlyMessage : '无法加载同步会话历史，请稍后重试'
              updateScopeData(hubId, accountId, (prev) => ({
                ...prev,
                snapshotErrorByConversationId: {
                  ...(prev.snapshotErrorByConversationId ?? {}),
                  [effectiveActiveConvId]: errorText
                }
              }))
            }
            throw err
          }
        }

        // RHEA-698: Bind authoritative Rust Hub Prompt Template adapter when supported by Hub
        const activeScopeKey = makeHubScopeKey(hubId, accountId)
        const hubSupportsPromptTemplates =
          !profile.capabilities?.length || profile.capabilities.includes('prompt-templates-v1')
        if (hubSupportsPromptTemplates) {
          setPromptTemplatesHubAdapter({
            scopeKey: activeScopeKey,
            list: async () => {
              const res = await runAuthed((auth) => fetchHubPromptTemplates(auth))
              return { seeded: res.seeded, templates: [...res.templates] }
            },
            upsert: async (draft) => {
              const res = await runAuthed((auth) => upsertHubPromptTemplate(auth, draft))
              return { seeded: res.seeded, templates: [...res.templates] }
            },
            update: async (id, patch) => {
              const res = await runAuthed((auth) => updateHubPromptTemplate(auth, id, patch))
              return { seeded: res.seeded, templates: [...res.templates] }
            },
            remove: async (id) => {
              const res = await runAuthed((auth) => deleteHubPromptTemplate(auth, id))
              return { seeded: res.seeded, templates: [...res.templates] }
            }
          })
          void usePromptStore.getState().refreshFromHub()
        } else {
          setPromptTemplatesHubAdapter(null)
        }

        updateAndPersist((st) => ({
          profiles: st.profiles.map((p) =>
            p.id === profile.id ? { ...p, connectionState: 'connected', lastError: null } : p
          )
        }))
      } catch (err) {
        if (!directorySynced && epoch === directoryEpoch) {
          set({ botGroupsReadFor: null })
        }
        if (!options?.quiet && err instanceof HubClientError && err.status !== 401 && !isRevokedAuthError(err)) {
          pushNotice('error', err.friendlyMessage)
        }
      } finally {
        if (snapshot?.epoch === epoch) snapshot = undefined
        set({ syncing: false })
      }
    },

    connectActiveWs: async (conversationId) => {
      if (getDesktopServerProfilesBridge()) {
        await ensureDesktopVaultHydrated()
      }
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) return
      if (session.mustChangePassword || session.user?.mustChangePassword) return
      if (profile.connectionState === 'reauth_required' || session.authState === 'reauth_required') {
        return
      }
      const hubId = profile.hubId
      const accountId = session.accountId
      const scopeKey = makeHubScopeKey(hubId, accountId)

      bindWsHealthListeners()
      teardownActiveWs(false)
      const generation = wsGeneration
      set({ wsStatus: 'connecting', wsManualDisconnected: false })

      try {
        if (getDesktopServerProfilesBridge()) {
          const selected = await waitForDesktopSelection({ hubId, accountId })
          if (generation !== wsGeneration || get().getActiveScopeKey() !== scopeKey) return
          if (!selected) {
            set({ wsStatus: 'disconnected', botGroupsReadFor: null })
            return
          }
        }
        const ticketRes = await runAuthed((auth) => issueHubWsTicket(auth))
        if (generation !== wsGeneration || get().getActiveScopeKey() !== scopeKey) return
        const scoped = get().scopedData[scopeKey]
        const targetConvId = conversationId ?? scoped?.activeConversationId ?? undefined
        const afterCursor = targetConvId ? scoped?.cursorsByConversationId[targetConvId] : undefined

        activeWsScope = scopeKey
        activeWs = connectHubWebSocket({
          wsUrl: profile.wsUrl,
          ...('desktopSocketId' in ticketRes
            ? { desktopSocketId: ticketRes.desktopSocketId }
            : { ticket: ticketRes.ticket }),
          conversationId: targetConvId,
          afterCursor,
          onReady: (frame) => {
            wsReconnectAttempt = 0
            // A read that started before the connection dropped may have finished since, or may still be running.
            // RHEA-941 P1-E: Gate local directory reconciliation on a fresh authoritative directory read.
            directoryEpoch++
            set({
              wsStatus: 'connected',
              wsManualDisconnected: false,
              botGroupsReadFor: null,
              directoryRefreshPendingFor: scopeKey
            })
            if (get().getActiveScopeKey() === scopeKey) {
              const latestScope = get().scopedData[scopeKey]
              const latestActiveConvId = latestScope?.activeConversationId
              if (latestActiveConvId && latestActiveConvId !== targetConvId) {
                const latestCursor = latestScope?.cursorsByConversationId[latestActiveConvId]
                activeWs?.subscribe(latestActiveConvId, latestCursor)
              }
              if (latestActiveConvId) {
                const activeConvKind =
                  latestScope?.conversationsById[latestActiveConvId]?.kind ??
                  latestScope?.previews.find((p) => p.conversationId === latestActiveConvId)?.kind
                if (activeConvKind === 'dm') {
                  void reconcileConversationRelayJobsForScope(hubId, accountId, latestActiveConvId, {
                    forceFresh: true
                  })
                }
              }
              void get().syncActiveHub()
            }
            updateAndPersist((st) => ({
              profiles: st.profiles.map((p) =>
                p.id === profile.id && p.connectionState === 'offline'
                  ? { ...p, connectionState: 'connected', lastError: null }
                  : p
              )
            }))
            // RHEA-698: Advertise Web client capabilities (advisory feature discovery, never auth)
            activeWs?.advertiseCapabilities(WEB_HUB_CAPABILITIES)
            if (Array.isArray(frame['capabilities'])) {
              const serverCaps = (frame['capabilities'] as unknown[]).filter(
                (v): v is string => typeof v === 'string'
              )
              const negotiatedCaps = Array.isArray(frame['negotiatedCapabilities'])
                ? (frame['negotiatedCapabilities'] as unknown[]).filter(
                    (v): v is string => typeof v === 'string'
                  )
                : undefined
              if (serverCaps.length > 0) {
                updateAndPersist((st) => ({
                  profiles: st.profiles.map((p) =>
                    p.id === profile.id
                      ? {
                          ...p,
                          capabilities: serverCaps,
                          ...(negotiatedCaps ? { negotiatedCapabilities: negotiatedCaps } : {})
                        }
                      : p
                  )
                }))
              }
            }
            // Catch up any missed global config events across WS reconnects via monotonic afterConfigSeq
            const latestSeq =
              typeof frame['latestConfigSeq'] === 'number' && Number.isFinite(frame['latestConfigSeq'])
                ? frame['latestConfigSeq']
                : 0
            const localSeq = get().scopedData[scopeKey]?.configSeq ?? 0
            if (latestSeq > 0) {
              if (localSeq === 0) {
                updateScopeData(hubId, accountId, (prev) => ({
                  ...prev,
                  configSeq: Math.max(prev.configSeq ?? 0, latestSeq)
                }))
              } else if (latestSeq > localSeq) {
                activeWs?.syncConfig(localSeq)
              }
            }
            // RHEA-680/686: Reconcile background friend collab runs & threads on WS connect/reconnect
            // so runs completed while disconnected deterministically clear from Active Runs.
            if (get().scopedData[scopeKey]?.collabSupported !== false) {
              void get().refreshCollabState()
            }
          },
          onConfigSynced: (frame) => {
            const latestSeq =
              typeof frame['latestConfigSeq'] === 'number' && Number.isFinite(frame['latestConfigSeq'])
                ? frame['latestConfigSeq']
                : undefined
            if (latestSeq !== undefined) {
              updateScopeData(hubId, accountId, (prev) => ({
                ...prev,
                configSeq: Math.max(prev.configSeq ?? 0, latestSeq)
              }))
            }
            if (frame['requiresFullRefresh'] === true && get().getActiveScopeKey() === scopeKey) {
              void get().syncActiveHub()
            } else if (
              typeof frame['replayedCount'] === 'number' &&
              frame['replayedCount'] > 0 &&
              get().getActiveScopeKey() === scopeKey
            ) {
              void usePromptStore.getState().refreshFromHub()
            }
          },
          onSubscribed: (frame) => {
            const convId = String(frame['conversationId'] ?? '')
            const cursor = String(frame['opaqueCursor'] ?? '')
            if (convId && cursor) {
              updateScopeData(hubId, accountId, (prev) => ({
                ...prev,
                cursorsByConversationId: { ...prev.cursorsByConversationId, [convId]: cursor }
              }))
            }
          },
          onEvent: (frame) => {
            applyLiveWsEvent(hubId, accountId, frame)
          },
          onRevoked: ({ reason }) => {
            get().handleSessionRevoked(hubId, accountId, reason)
          },
          onClose: ({ code }) => {
            if (generation !== wsGeneration || wsManualClosed || code === 4401 || code === 4403 || activeWsScope !== scopeKey) {
              return
            }
            set({ wsStatus: 'reconnecting', botGroupsReadFor: null, directoryRefreshPendingFor: scopeKey })
            const delayMs = wsRetryDelay(wsReconnectAttempt)
            wsReconnectAttempt += 1
            scheduleDebouncedWsReconnect(scopeKey, delayMs)
          }
        })
      } catch (err) {
        if (generation !== wsGeneration || wsManualClosed || get().wsStatus === 'revoked') {
          return
        }
        if (err instanceof HubClientError && (
          err.code === 'session_not_authenticated' || err.code === 'SCOPE_NOT_ACTIVE' ||
          err.code === 'VAULT_SESSION_UNAVAILABLE' || isReauthRequiredError(err)
        )) {
          teardownActiveWs(true)
          set({ wsStatus: 'disconnected', botGroupsReadFor: null })
          return
        }
        if (err instanceof HubClientError && isRevokedAuthError(err)) {
          get().handleSessionRevoked(hubId, accountId, revokedReasonForError(err))
          return
        }
        if (err instanceof HubClientError && isNonDestructiveSecurityRejection(err)) {
          set({ wsStatus: 'disconnected', botGroupsReadFor: null })
          return
        }
        const isRecoverable =
          !(err instanceof HubClientError) ||
          err.code === 'NETWORK_ERROR' ||
          err.status === 0 ||
          err.status === 401 ||
          err.status === 429 ||
          err.status >= 500

        if (isRecoverable) {
          set({ wsStatus: 'reconnecting', botGroupsReadFor: null })
          const delayMs = wsRetryDelay(wsReconnectAttempt)
          wsReconnectAttempt += 1
          scheduleDebouncedWsReconnect(scopeKey, delayMs)
          if (err instanceof HubClientError && err.code === 'NETWORK_ERROR') {
            updateAndPersist((st) => ({
              profiles: st.profiles.map((p) =>
                p.id === profile.id
                  ? { ...p, connectionState: 'offline', lastError: err.friendlyMessage }
                  : p
              )
            }))
          }
          return
        }
        set({ wsStatus: 'disconnected', botGroupsReadFor: null })
      }
    },

    selectConversation: async (conversationId) => {
      await openConversation(conversationId)
    },

    continueConversationRelay: async (conversationId) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) return false
      try {
        const res = await runAuthed((auth) => continueHubConversationRelay(auth, conversationId))
        updateScopeData(profile.hubId, session.accountId, (prev) => ({
          ...prev,
          relayStateByConversationId: {
            ...(prev.relayStateByConversationId ?? {}),
            [conversationId]: res.relayState
          }
        }))
        pushNotice('success', '已重置群聊防环计数，自主接力已恢复。')
        return true
      } catch (err) {
        const msg = err instanceof HubClientError ? err.friendlyMessage : '恢复群聊接力失败'
        pushNotice('error', msg)
        return false
      }
    },

    exportConversationFromHub: async (conversationId, format) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) return null
      if (profile.capabilities?.length && !profile.capabilities.includes('export-v1')) {
        return null
      }
      try {
        const result = await runAuthed((auth) =>
          exportHubConversation(auth, conversationId, format)
        )
        if (result.truncated) {
          pushNotice('warning', '会话导出已触达 2 MiB UTF-8 安全上限，已按消息边界截断并保留合法格式。')
        }
        return result
      } catch (err) {
        if (isUnsupportedRouteError(err)) return null
        const msg = err instanceof HubClientError ? err.friendlyMessage : '导出会话失败'
        pushNotice('error', msg)
        return null
      }
    },

    createConversation: async ({ kind, title, botRoutes, groupMode, maxTurns }) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      const scoped = get().getActiveScopedData()
      if (!profile?.hubId || !session || !scoped) {
        return { ok: false, error: '尚未连接服务器' }
      }
      const cleanTitle = title.trim()
      if (!cleanTitle) {
        return { ok: false, error: '请输入会话名称' }
      }
      try {
        const botParticipants = botRoutes.map((route) => {
          const found = scoped.bots.find((b) => buildBotRouteKey(b.route) === buildBotRouteKey(route))
          if (!found || (found.locality === 'desktop_local_node' && found.visibilityScope !== 'shared_workspace' &&
              botRoutes.some(r => r.accountId !== session.accountId)) ||
              !relayReady(found, scoped.nodes, get().wsStatus === 'connected' && profile.connectionState === 'connected')) {
            throw new HubClientError(403, 'WORKSPACE_MISMATCH', '请检查工作区授权、独立会话能力及节点心跳')
          }
          return {
            participantId: `${route.providerId}_${route.accountId}_${route.botId}`,
            kind: 'bot' as const,
            role: 'bot',
            displayName: found?.displayName ?? route.botId,
            platformId: route.providerId,
            accountId: route.accountId,
            accountAlias: found?.accountAlias ?? route.accountId,
            route
          }
        })

        const created = await runAuthed((auth) =>
          createHubConversation(auth, {
            kind,
            title: cleanTitle,
            ...(kind === 'group'
              ? {
                  groupMode: groupMode ?? 'auto',
                  maxTurns: clampGroupMaxTurns(maxTurns)
                }
              : {}),
            participants: [
              {
                participantId: session.ownerId,
                kind: 'human',
                role: 'owner',
                displayName: session.accountId
              },
              ...botParticipants
            ]
          })
        )
        await get().syncActiveHub()
        await get().selectConversation(created.data.conversationId)
        pushNotice('success', `已创建${kind === 'group' ? '群聊' : '私聊'}「${cleanTitle}」`)
        return { ok: true, conversationId: created.data.conversationId }
      } catch (err) {
        const msg = err instanceof HubClientError ? err.friendlyMessage : '创建会话失败'
        pushNotice('error', msg)
        return { ok: false, error: msg }
      }
    },

    uploadAttachment: async (conversationId, input) => {
      try {
        const res = await runAuthed((auth) =>
          uploadHubAttachment(auth, conversationId, input)
        )
        return { ok: true, attachment: res.attachment, deduplicated: res.deduplicated }
      } catch (err) {
        if (err instanceof HubClientError) {
          return { ok: false, error: err.friendlyMessage, code: err.code }
        }
        return {
          ok: false,
          error: err instanceof Error ? err.message : '附件上传失败'
        }
      }
    },

    loadConversationWorkspaces: async (conversationId) => {
      try {
        const data = await runAuthed((auth) => fetchConversationWorkspaces(auth, conversationId))
        return { ok: true, data }
      } catch (err) {
        return {
          ok: false,
          error:
            err instanceof HubClientError
              ? err.friendlyMessage
              : err instanceof Error
                ? err.message
                : '获取工作区列表失败'
        }
      }
    },

    sendMessage: async ({
      conversationId,
      text,
      replyToMessageId,
      mentions,
      attachmentIds,
      references,
      authorizedAttachmentIds,
      offlineQueuePolicy,
      offlineQueueTtlMs,
      consultTargets
    }) => {
      const cleanText = text.trim()
      const cleanAttachmentIds = (attachmentIds ?? []).filter(
        (id) => typeof id === 'string' && id.trim().length > 0
      )
      const cleanReferences = (references ?? []).slice(0, 5)
      const hasSelection = cleanReferences.some(ref => ref.selection)
      // Never persist or silently widen exact selections.
      const selectionOffline = () => {
        const error = '精确引用需要在线发送，请检查连接和发送状态'
        pushNotice('warning', error)
        return { ok: false as const, error }
      }
      const explicitAuthorizedAttachmentIds =
        authorizedAttachmentIds !== undefined
          ? authorizedAttachmentIds.filter(
              (id) =>
                typeof id === 'string' &&
                id.trim().length > 0 &&
                cleanAttachmentIds.includes(id)
            )
          : undefined
      if (!cleanText && cleanAttachmentIds.length === 0) {
        return { ok: false, error: '消息内容或附件不能为空' }
      }
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      const scoped = get().getActiveScopedData()
      if (!profile?.hubId || !session || !scoped) {
        return { ok: false, error: '尚未连接服务器' }
      }
      const hubId = profile.hubId
      const accountId = session.accountId

      // Branch 1 (`reauth_required`): read-only lock to protect drafts & offline outbox
      if (profile.connectionState === 'reauth_required' || session.authState === 'reauth_required') {
        return {
          ok: false,
          error: '当前会话需要重新验证身份，已锁定只读以保护草稿与离线待发队列；请先重新验证后再发送。'
        }
      }

      const picked = Boolean(consultTargets?.length)
      const isCommand =
        profile.capabilities?.includes(HUB_CONSULT_CAPABILITY) === true && isHubConsultCommand(cleanText)
      if (picked || isCommand) {
        const refuse = (error: string, code?: string) => {
          pushNotice('warning', error)
          return { ok: false as const, error, ...(code ? { code } : {}) }
        }
        if (scoped.conversationsById[conversationId]?.kind !== 'dm') {
          return refuse('/ask 和 /compare 只能在你和 Bot 的私聊里使用，这条消息没有发送')
        }
        if (picked && isCommand) {
          return refuse('已经选择了要咨询的 Bot，就不要再写 /ask 或 /compare。请去掉其中一种后再发送')
        }
        if (profile.connectionState === 'offline') return refuse('咨询其他 Bot 需要在线发送，请连接后再试')
        if (!cleanText) return refuse('请写明要问的问题')
        if (
          explicitAuthorizedAttachmentIds !== undefined &&
          explicitAuthorizedAttachmentIds.length !== cleanAttachmentIds.length
        ) {
          return refuse('咨询会附上这条消息的全部附件，请先移除不想发送的附件')
        }
        const request = {
          text: cleanText,
          replyToMessageId,
          ...(cleanAttachmentIds.length > 0 ? { attachmentIds: cleanAttachmentIds } : {}),
          ...(cleanReferences.length > 0 ? { references: cleanReferences } : {}),
          ...(consultTargets?.length ? { consultTargets } : {}),
          idempotencyKey: createIdempotencyKey('msg')
        }
        const post = () => runAuthed((auth) => postHubMessage(auth, conversationId, request))
        try {
          // The Hub may have the message although its answer got lost. The same key asks nobody twice.
          const posted = await post().catch((err: unknown) => {
            if (err instanceof HubClientError && err.code === 'NETWORK_ERROR') return post()
            throw err
          })
          for (const msg of [posted.data, posted.hubConsult]) {
            if (msg) upsertMessage(hubId, accountId, conversationId, msg)
          }
          return { ok: true }
        } catch (err) {
          const lost = err instanceof HubClientError && err.code === 'NETWORK_ERROR'
          return refuse(
            lost
              ? '网络中断，不能确定是否已发出咨询。请恢复连接后先查看聊天记录，再决定是否重发'
              : err instanceof HubClientError
                ? err.friendlyMessage
                : '发送消息失败',
            err instanceof HubClientError ? err.code : undefined
          )
        }
      }

      const messageOptions = {
        ...(cleanAttachmentIds.length > 0 ? { attachmentIds: cleanAttachmentIds } : {}),
        ...(cleanReferences.length > 0 ? { references: cleanReferences } : {}),
        ...(offlineQueuePolicy ? { offlineQueuePolicy } : {}),
        ...(typeof offlineQueueTtlMs === 'number' ? { offlineQueueTtlMs } : {})
      }

      // If server is marked offline, enqueue into this (hubId, accountId)'s isolated offline outbox
      if (profile.connectionState === 'offline') {
        if (hasSelection) return selectionOffline()
        get().enqueueOfflineMessage({
          conversationId,
          text: cleanText,
          replyToMessageId,
          mentions,
          ...messageOptions,
          reason: '服务器当前离线，请使用「重连并补发」'
        })
        return { ok: true, queued: true }
      }

      // Resolve target bot routes: DM routes to its bot; Group routes via chips + inline @ + natural language
      const conv = scoped.conversationsById[conversationId]
      const groupBotParticipants: GroupRoutingBotParticipant[] = (conv?.participants ?? [])
        .filter((p) => p.kind === 'bot' && p.route)
        .map((p) => ({
          route: p.route!,
          displayName: p.displayName,
          accountAlias: p.accountAlias,
          participantId: p.participantId
        }))

      let targetRoutes: BotRouteTuple[] = []
      if (conv?.kind === 'group') {
        const groupResolution = resolveGroupTurnTargets({
          text: cleanText,
          participants: groupBotParticipants,
          explicitMentions: mentions,
          mode: conv.groupMode ?? 'auto'
        })
        targetRoutes = [...groupResolution.targetRoutes]
        if (groupResolution.ambiguousNames.length > 0 && targetRoutes.length === 0) {
          pushNotice(
            'warning',
            `检测到同名 Bot（${groupResolution.ambiguousNames.join('、')}），请点击 @ 标签或附带账号名以消歧。`
          )
        }
      } else if (mentions && mentions.length > 0) {
        targetRoutes = [...mentions]
      } else if (conv?.kind === 'dm') {
        targetRoutes = groupBotParticipants.map((p) => p.route)
      }

      const connectedNow = get().wsStatus === 'connected' && profile.connectionState === 'connected'
      const isDirectDm = conv?.kind === 'dm'
      const members = scoped.bots.filter(b => groupBotParticipants.some(p => buildBotRouteKey(p.route) === b.routeKey))
      const isQueueableOfflineDirectDm = (bot: HubBotDirectoryItem): boolean => {
        if (!isDirectDm || bot.locality !== 'desktop_local_node' || !bot.enabled) return false
        if (!supportsLocalDirectDmRelay(bot.providerId)) return false
        const directCap = bot.directDmCapability ?? (bot.providerId === 'gemini-web' ? bot.executionCapability : undefined)
        if (directCap !== 'remote_isolated_relay' || bot.connectorState !== 'ready') return false
        const node = directoryNode(bot, scoped.nodes)
        return !freshNode(node)
      }

      if (!compatibleMembers(members, session.accountId) || targetRoutes.some(route => {
        const bot = scoped.bots.find(b => b.routeKey === buildBotRouteKey(route))
        if (!bot || bot.locality !== 'desktop_local_node') return false
        const unauthorizedOwnerOnly =
          bot.visibilityScope === 'owner_only' &&
          conv?.participants.some(p => (p.route?.accountId ?? p.accountId ?? session.accountId) !== session.accountId)
        if (unauthorizedOwnerOnly) return true
        if (isDirectDm) {
          if (directDmReady(bot, scoped.nodes, connectedNow)) return false
          if (isQueueableOfflineDirectDm(bot)) return false
          return true
        }
        return !relayReady(bot, scoped.nodes, connectedNow)
      })) {
        const error = isDirectDm
          ? '该 Bot 暂不支持远程隔离直聊，请在桌面端或官方网页使用。'
          : '请检查私有范围、节点心跳与桌面登录。仅目录可见的 Bot 请手工桥接。'
        pushNotice('warning', error)
        return { ok: false, error }
      }
      if (conv?.kind === 'group' && targetRoutes.some(r => !scoped.bots.some(b => b.routeKey === buildBotRouteKey(r)))) {
        pushNotice('error', '目标已撤权或不属于当前工作区，请刷新群成员')
        return { ok: false, error: '目标未授权' }
      }
      if (conv?.kind === 'group' && targetRoutes.some(r => {
        const bot = scoped.bots.find(b => b.routeKey === buildBotRouteKey(r))
        return bot?.availability?.closedPlatformCollabCapability?.targetSupport?.isolatedSessionMode === 'none'
      })) {
        const error = '目标没有独立会话，请改用官方 MCP 或手工桥接'
        pushNotice('warning', error)
        return { ok: false, error }
      }
      const offlineLocalRoutes = targetRoutes.filter((route) => {
        const dirBot = scoped.bots.find((b) => buildBotRouteKey(b.route) === buildBotRouteKey(route))
        if (!dirBot) return conv?.kind === 'dm'
        if (dirBot.locality !== 'desktop_local_node') return false
        return isDirectDm
          ? !directDmReady(dirBot, scoped.nodes, connectedNow)
          : !relayReady(dirBot, scoped.nodes, connectedNow)
      })

      if (
        offlineQueuePolicy !== 'queue_cancellable' &&
        offlineLocalRoutes.length > 0 &&
        offlineLocalRoutes.length === targetRoutes.length
      ) {
        if (hasSelection) return selectionOffline()
        const firstRoute = offlineLocalRoutes[0]!
        const firstDirBot = scoped.bots.find((b) => buildBotRouteKey(b.route) === buildBotRouteKey(firstRoute))
        const queueable = Boolean(firstDirBot && isQueueableOfflineDirectDm(firstDirBot))
        try {
          await runAuthed((auth) =>
            dispatchToHubBots(auth, conversationId, {
              targetRoutes: offlineLocalRoutes,
              failOnAllOffline: true
            })
          )
        } catch (err) {
          if (err instanceof HubClientError && (err.code === 'EXECUTION_NODE_OFFLINE' || err.code === 'NODE_HEARTBEAT_TIMEOUT')) {
            const node = scoped.nodes.find((n) => n.nodeId === firstDirBot?.executionNodeId)
            updateScopeData(hubId, accountId, (prev) => ({
              ...prev,
              offlineNodeAlert: {
                conversationId,
                route: firstRoute,
                nodeName: node?.displayName ?? 'Desktop',
                code: 'EXECUTION_NODE_OFFLINE',
                message: err.friendlyMessage,
                pendingText: cleanText,
                queueable,
                occurredAtMs: Date.now()
              }
            }))
            pushNotice('warning', '目标桌面执行节点当前离线，可在对话内加入离线待发队列')
            return { ok: false, error: err.friendlyMessage, code: 'EXECUTION_NODE_OFFLINE' }
          }
          if (err instanceof HubClientError && err.code === 'NETWORK_ERROR') {
            if (hasSelection) return selectionOffline()
            if (get().getActiveScopeKey() !== makeHubScopeKey(hubId, accountId)) {
              return { ok: false, error: '账号已切换，请在原会话确认发送状态' }
            }
            get().enqueueOfflineMessage({
              conversationId,
              text: cleanText,
              replyToMessageId,
              mentions,
              ...messageOptions,
              reason: '网络中断，已加入本机隔离离线队列'
            })
            return { ok: true, queued: true }
          }
          return { ok: false, error: err instanceof HubClientError ? err.friendlyMessage : '无法确认目标授权' }
        }
        if (conv?.kind === 'dm' && !scoped.bots.some(b => b.routeKey === buildBotRouteKey(offlineLocalRoutes[0]!))) {
          return { ok: false, error: '目标已不在授权目录中' }
        }
      }

      // A timeout may arrive after the Hub committed the POST. Replay the exact request.
      const request = {
        text: cleanText,
        replyToMessageId,
        mentions: conv?.kind === 'group' || members.some(b => b.locality === 'desktop_local_node') ? targetRoutes : mentions,
        ...messageOptions,
        idempotencyKey: createIdempotencyKey('msg')
      }
      try {
        const posted = await runAuthed(auth => postHubMessage(auth, conversationId, request))
        const queuedRelayJobs: DirectDmRelayJobView[] = []
        for (const job of posted.relayJobs ?? []) {
          const jid = job.jobId || job.relayJobId
          if (!jid) continue
          const createdAtMs = job.createdAtMs ?? posted.data.createdAtMs ?? Date.now()
          queuedRelayJobs.push({
            jobId: jid,
            conversationId,
            sourceMessageId: posted.data.messageId,
            targetRouteKey: job.targetRouteKey ?? (targetRoutes[0] ? buildBotRouteKey(targetRoutes[0]) : ''),
            targetDisplayName: job.targetDisplayName,
            state: job.status ?? job.state ?? 'queued_offline',
            jobPurpose: job.jobPurpose ?? (isDirectDm ? 'direct_dm' : 'group_chat_relay'),
            sessionKind: job.sessionKind,
            expiresAtMs: job.expiresAtMs,
            deadlineAtMs: job.deadlineAtMs,
            errorCode: job.errorCode,
            ...(job.errorMessage ? { errorMessage: job.errorMessage } : {}),
            createdAtMs,
            updatedAtMs: job.updatedAtMs ?? createdAtMs,
            promptPreview: cleanText.slice(0, 120)
          })
          markRelayJobTouchedDuringReconcile(hubId, accountId, conversationId, jid)
        }
        let hasLocalTarget = false
        for (const receipt of posted.routingReceipts ?? []) {
          if (receipt.locality === 'desktop_local_node') {
            hasLocalTarget = true
            if (receipt.deliveryStatus === 'node_offline_queueable' && hasSelection) {
              pushNotice('warning', '消息已发送，但执行节点离线，选区未转交')
              continue
            }
            if (receipt.deliveryStatus === 'node_offline_queueable' && offlineQueuePolicy !== 'queue_cancellable') {
              const route = targetRoutes.find((r) => buildBotRouteKey(r) === receipt.routeKey) ?? targetRoutes[0]
              const dirBot = scoped.bots.find((b) => b.routeKey === receipt.routeKey)
              const node = scoped.nodes.find((n) => n.nodeId === dirBot?.executionNodeId)
              if (route) {
                updateScopeData(hubId, accountId, (prev) => ({
                  ...prev,
                  offlineNodeAlert: {
                    conversationId,
                    route,
                    nodeName: node?.displayName ?? 'Desktop',
                    code: 'EXECUTION_NODE_OFFLINE',
                    message: '执行节点离线，可手动加入 15 分钟可取消离线队列。',
                    pendingText: cleanText,
                    queueable: true,
                    occurredAtMs: Date.now()
                  }
                }))
              }
            }
          }
        }
        if (hasLocalTarget && offlineQueuePolicy !== 'queue_cancellable') {
          void globalThis.window?.botark?.executionNode?.wakeRelayNow?.().catch(() => undefined)
        }
        const previewSnippet =
          posted.data.text.trim() ||
          (posted.data.attachments && posted.data.attachments.length > 0
            ? `[附件 ${posted.data.attachments.map((a) => a.name).join(', ')}]`
            : '')
        updateScopeData(hubId, accountId, (prev) => {
          const list = prev.messagesByConversationId[conversationId] ?? []
          const exists = list.some((m) => m.messageId === posted.data.messageId)
          const existingJobMap = prev.directDmRelayJobsByConversationId ?? {}
          const combinedJobs = queuedRelayJobs.length
            ? [
                ...(existingJobMap[conversationId] ?? []).filter(
                  (j) => !queuedRelayJobs.some((q) => q.jobId === j.jobId)
                ),
                ...queuedRelayJobs
              ]
            : undefined
          const mergedJobs = combinedJobs
            ? isDirectDm
              ? sortAndBoundRelayJobs(combinedJobs)
              : combinedJobs.slice(-12)
            : existingJobMap[conversationId]
          return {
            ...prev,
            offlineNodeAlert: offlineQueuePolicy === 'queue_cancellable' ? null : prev.offlineNodeAlert,
            ...(mergedJobs
              ? {
                  directDmRelayJobsByConversationId: {
                    ...existingJobMap,
                    [conversationId]: mergedJobs
                  }
                }
              : {}),
            messagesByConversationId: {
              ...prev.messagesByConversationId,
              [conversationId]: exists ? list : [...list, posted.data]
            },
            previews: prev.previews.map((p) =>
              p.conversationId === conversationId
                ? {
                    ...p,
                    lastVisibleSeq: Math.max(p.lastVisibleSeq, posted.data.seq),
                    lastMessagePreview: previewSnippet.slice(0, 120),
                    lastMessageAuthor: posted.data.authorId,
                    lastActivityAtMs: posted.data.createdAtMs
                  }
                : p
            )
          }
        })

        // Trigger enrolled Hub cloud connector runs (e.g. Gemini / Qwen / Doubao / Hermes / DS-Bot)
        // for DM bots and matched group bots (chips, @mentions, and natural-language targets),
        // with real lifecycle state tracking and bounded `auto` group relay guardrails.
        const enrolledConnectors = (scoped.connectors ?? []).filter(
          (c) => !c.revoked && c.hasCredential !== false
        )
        const findConnectorForRoute = (route: BotRouteTuple): HubCloudConnectorView | undefined =>
          scoped.bots.some(b => b.routeKey === buildBotRouteKey(route) && b.locality === 'cloud_bot') && route.hubId === hubId ?
          enrolledConnectors.find(
            (c) =>
              c.providerId === route.providerId &&
              c.accountId === route.accountId &&
              c.botId === route.botId
          ) : undefined
        const resolveBotDisplayName = (route: BotRouteTuple, connector: HubCloudConnectorView): string =>
          conv?.participants.find((p) => p.route && buildBotRouteKey(p.route) === buildBotRouteKey(route))
            ?.displayName ??
          scoped.bots.find((b) => buildBotRouteKey(b.route) === buildBotRouteKey(route))?.displayName ??
          connector.alias ??
          route.botId

        const executeTargetWave = async (
          waveRoutes: readonly BotRouteTuple[],
          wavePrompt: string,
          waveMessageId?: string,
          waveReplyToId?: string,
          waveAttachmentIds?: readonly string[],
          relayContextByTarget?: Readonly<
            Record<
              string,
              {
                readonly parentRequestId: string
                readonly parentMessageId?: string
                readonly speakerBotId: string
              }
            >
          >
        ): Promise<{
          readonly completed: Array<{
            route: BotRouteTuple
            finalText: string
            requestId: string
            messageId?: string
          }>
          readonly relayPaused: boolean
        }> => {
          const targets = waveRoutes
            .map((route) => ({ route, connector: findConnectorForRoute(route) }))
            .filter((item): item is { route: BotRouteTuple; connector: HubCloudConnectorView } =>
              Boolean(item.connector)
            )
          if (targets.length === 0) return { completed: [], relayPaused: false }

          const settled = await Promise.allSettled(
            targets.map(async ({ route, connector }) => {
              const reqId = createIdempotencyKey('run')
              const routeKey = buildBotRouteKey(route)
              const botDisplayName = resolveBotDisplayName(route, connector)
              const ctrl = new AbortController()
              activeRunAbortControllers.set(reqId, ctrl)
              get().updateConversationActiveRun({
                requestId: reqId,
                conversationId,
                botRouteKey: routeKey,
                botDisplayName,
                providerId: route.providerId,
                phase: 'thinking',
                startedAtMs: Date.now()
              })
              try {
                const activeTopic =
                  get().scopedData[makeHubScopeKey(hubId, accountId)]?.activeTopicByConversationId?.[
                    conversationId
                  ]
                const relayParent = relayContextByTarget?.[routeKey]
                const runRes = await runAuthed((auth) =>
                  executeHubConnectorRun(auth, {
                    connectorId: connector.connectorId,
                    providerId: route.providerId,
                    accountId: route.accountId,
                    botId: route.botId,
                    conversationId,
                    prompt: wavePrompt,
                    requestId: reqId,
                    ...(waveMessageId ? { messageId: waveMessageId } : {}),
                    ...(waveReplyToId ? { replyToMessageId: waveReplyToId } : {}),
                    ...(waveAttachmentIds !== undefined
                      ? { attachmentIds: waveAttachmentIds }
                      : {}),
                    ...(activeTopic?.topicKey ? { topicKey: activeTopic.topicKey } : {}),
                    ...(activeTopic?.topicLabel ? { topicLabel: activeTopic.topicLabel } : {}),
                    ...(relayParent
                      ? {
                          relayMeta: {
                            isRelay: true,
                            parentRequestId: relayParent.parentRequestId,
                            ...(relayParent.parentMessageId
                              ? { parentMessageId: relayParent.parentMessageId }
                              : {}),
                            speakerBotId: relayParent.speakerBotId
                          }
                        }
                      : {})
                  })
                )
                await get().selectConversation(conversationId)
                // Also refresh conversation delegations & RHEA-680 collab runs/threads so natural-language
                // DM friend consultations surface immediately in timeline & Inspector.
                void runAuthed((auth) => fetchHubDelegations(auth))
                  .then((delegations) => {
                    updateScopeData(hubId, accountId, (prev) => ({ ...prev, delegations }))
                  })
                  .catch(() => undefined)
                if (get().scopedData[makeHubScopeKey(hubId, accountId)]?.collabSupported !== false) {
                  void get().refreshCollabState()
                }
                return {
                  route,
                  finalText: runRes.finalText ?? '',
                  requestId: runRes.requestId ?? reqId,
                  messageId: runRes.messageId
                }
              } finally {
                get().clearConversationActiveRun(conversationId, reqId)
              }
            })
          )

          const completed: Array<{
            route: BotRouteTuple
            finalText: string
            requestId: string
            messageId?: string
          }> = []
          let relayPaused = false
          for (const res of settled) {
            if (res.status === 'fulfilled') {
              completed.push(res.value)
            } else {
              const err = res.reason
              if (err instanceof HubClientError && err.code === 'RELAY_PAUSED') {
                relayPaused = true
                pushNotice('warning', '群聊自主接力已触达服务端防环阈值并暂停，可点击「继续接力」重置。')
              } else {
                const msg =
                  err instanceof HubClientError
                    ? err.friendlyMessage
                    : '云端连接器执行失败，请检查配置或重试'
                pushNotice('error', msg)
              }
            }
          }
          return { completed, relayPaused }
        }

        const initialMatchingTargets = targetRoutes.filter((r) => Boolean(findConnectorForRoute(r)))
        if (initialMatchingTargets.length > 0) {
          void (async () => {
            const firstWaveAttachmentIds =
              explicitAuthorizedAttachmentIds !== undefined
                ? explicitAuthorizedAttachmentIds
                : cleanAttachmentIds.length > 0
                  ? cleanAttachmentIds
                  : undefined
            const firstWaveRes = await executeTargetWave(
              initialMatchingTargets,
              cleanText,
              posted.data.messageId,
              replyToMessageId,
              firstWaveAttachmentIds
            )

            // Bounded autonomous group relay (`auto` mode only, enforced authoritatively by Rust Hub relay caps)
            if (
              conv?.kind === 'group' &&
              (conv.groupMode ?? 'auto') === 'auto' &&
              !firstWaveRes.relayPaused &&
              firstWaveRes.completed.length > 0
            ) {
              const maxTurns = clampGroupMaxTurns(conv.maxTurns)
              let turnsUsed = firstWaveRes.completed.length
              let pendingReplies = firstWaveRes.completed

              while (pendingReplies.length > 0 && turnsUsed < maxTurns) {
                const nextWaveRoutes: BotRouteTuple[] = []
                const nextPrompts: string[] = []
                const roundDedup = new Set<string>()
                const relayContextByTarget: Record<
                  string,
                  { parentRequestId: string; parentMessageId?: string; speakerBotId: string }
                > = {}

                for (const item of pendingReplies) {
                  const relay = resolveAutonomousGroupRelay({
                    replyText: item.finalText,
                    senderRoute: item.route,
                    participants: groupBotParticipants,
                    mode: conv.groupMode ?? 'auto',
                    maxTurns,
                    turnsUsed,
                    alreadyTriggeredRouteKeys: roundDedup
                  })
                  if (!relay.shouldRelay) continue
                  const speakerKey = buildBotRouteKey(item.route)
                  for (const nextRoute of relay.targetRoutes) {
                    const rk = buildBotRouteKey(nextRoute)
                    if (roundDedup.has(rk)) continue
                    if (turnsUsed + nextWaveRoutes.length >= maxTurns) break
                    roundDedup.add(rk)
                    nextWaveRoutes.push(nextRoute)
                    relayContextByTarget[rk] = {
                      parentRequestId: item.requestId,
                      parentMessageId: item.messageId,
                      speakerBotId: speakerKey
                    }
                  }
                  nextPrompts.push(item.finalText)
                }

                if (nextWaveRoutes.length === 0) break
                const relayPrompt = nextPrompts.join('\n\n')
                turnsUsed += nextWaveRoutes.length
                for (const route of nextWaveRoutes) {
                  const key = buildBotRouteKey(route)
                  if (!get().getActiveScopedData()?.bots.some(b => b.routeKey === key && b.locality === 'desktop_local_node')) continue
                  const sourceMessageId = relayContextByTarget[key]?.parentMessageId
                  if (!sourceMessageId) continue
                  await runAuthed(auth => dispatchToHubBots(auth, conversationId, { targetRoutes: [route], sourceMessageId }))
                    .catch(() => pushNotice('warning', '本地接力失败，请检查授权与节点状态'))
                }
                const nextWaveRes = await executeTargetWave(
                  nextWaveRoutes,
                  relayPrompt,
                  undefined,
                  undefined,
                  undefined,
                  relayContextByTarget
                )
                if (nextWaveRes.relayPaused) break
                pendingReplies = nextWaveRes.completed
              }
            }
          })()
        }
        return { ok: true }
      } catch (err) {
        if (err instanceof HubClientError && err.code === 'NETWORK_ERROR') {
          if (hasSelection) return selectionOffline()
          if (get().getActiveScopeKey() !== makeHubScopeKey(hubId, accountId)) {
            return { ok: false, error: '账号已切换，请在原会话确认发送状态' }
          }
          get().enqueueOfflineMessage({
            conversationId,
            ...request,
            reason: '发送结果未知，补发时将使用原幂等键'
          })
          return { ok: true, queued: true }
        }
        const msg = err instanceof HubClientError ? err.friendlyMessage : '发送消息失败'
        pushNotice('error', msg)
        return {
          ok: false,
          error: msg,
          code: err instanceof HubClientError ? err.code : undefined
        }
      }
    },

    decideHubConsult: async ({ conversationId, approvalId, decision, binding }) => {
      const hubId = get().getActiveProfile()?.hubId
      const accountId = get().activeAccountId
      if (!hubId || !accountId) return false
      try {
        const res = await runAuthed((auth) => decideHubApproval(auth, approvalId, decision, binding))
        if (res.message) upsertMessage(hubId, accountId, conversationId, res.message)
        return true
      } catch (err) {
        pushNotice(
          'warning',
          err instanceof HubClientError && err.status === 409
            ? '这条建议已经处理过或已改变，没有再次发送'
            : err instanceof HubClientError
              ? err.friendlyMessage
              : '操作失败，请重试'
        )
        return false
      }
    },

    enqueueOfflineMessage: (input) => {
      const profile = get().getActiveProfile()
      const accountId = get().activeAccountId
      if (!profile?.hubId || !accountId) return
      const item: OfflineOutboxItem = {
        ...input,
        idempotencyKey: input.idempotencyKey ?? createIdempotencyKey('offline'),
        kind: 'message',
        createdAtMs: Date.now()
      }
      updateScopeData(profile.hubId, accountId, (prev) => ({
        ...prev,
        offlineOutbox: [...prev.offlineOutbox, item],
        offlineNodeAlert: null
      }))
      pushNotice('warning', `消息已存入 (${profile.hubId}, ${accountId}) 隔离离线待发队列，请使用「重连并补发」。`)
    },

    editOfflineOutboxItem: (idempotencyKey, nextText) => {
      const profile = get().getActiveProfile()
      const accountId = get().activeAccountId
      if (!profile?.hubId || !accountId) return
      updateScopeData(profile.hubId, accountId, (prev) => ({
        ...prev,
        offlineOutbox: prev.offlineOutbox.map((item) =>
          item.idempotencyKey === idempotencyKey && item.text !== nextText
            ? { ...item, text: nextText, idempotencyKey: createIdempotencyKey('offline'), reason: '已编辑，将作为新消息发送' }
            : item
        )
      }))
      pushNotice('info', '已保存草稿。内容变更后将作为新消息发送。')
    },

    removeOfflineOutboxItem: (idempotencyKey) => {
      const profile = get().getActiveProfile()
      const accountId = get().activeAccountId
      if (!profile?.hubId || !accountId) return
      updateScopeData(profile.hubId, accountId, (prev) => ({
        ...prev,
        offlineOutbox: prev.offlineOutbox.filter((item) => item.idempotencyKey !== idempotencyKey)
      }))
      pushNotice('info', '已从离线待发队列撤销该条草稿。')
    },

    flushOfflineOutbox: async () => {
      const profile = get().getActiveProfile()
      const accountId = get().activeAccountId
      const scoped = get().getActiveScopedData()
      if (!profile?.hubId || !accountId || !scoped || scoped.offlineOutbox.length === 0) {
        return { delivered: 0, failed: 0 }
      }
      const hubId = profile.hubId
      let delivered = 0
      let failed = 0
      const scopeKey = makeHubScopeKey(hubId, accountId)
      for (const item of scoped.offlineOutbox) {
        if (get().getActiveScopeKey() !== scopeKey) break
        if (!get().getActiveScopedData()?.offlineOutbox.includes(item)) continue
        try {
          const posted = await runAuthed((auth) => postHubMessage(auth, item.conversationId, item))
          if (get().getActiveScopeKey() !== scopeKey) break
          delivered += 1
          updateScopeData(hubId, accountId, (prev) => {
            const list = prev.messagesByConversationId[item.conversationId] ?? []
            const exists = list.some((m) => m.messageId === posted.data.messageId)
            return {
              ...prev,
              offlineOutbox: prev.offlineOutbox.filter(entry => entry.idempotencyKey !== item.idempotencyKey),
              messagesByConversationId: {
                ...prev.messagesByConversationId,
                [item.conversationId]: exists ? list : [...list, posted.data]
              }
            }
          })
        } catch {
          failed += 1
        }
      }
      return { delivered, failed }
    },

    editMessage: async (conversationId, messageId, nextText, expectedVersion) => {
      const profile = get().getActiveProfile()
      const accountId = get().activeAccountId
      if (!profile?.hubId || !accountId) return false
      try {
        // RHEA-926 P2-4 & RHEA-940 P2-8: Cancel pending `queued_offline` relay jobs holding the
        // pre-edit text BEFORE applying the edit! If in-memory job cache is empty (e.g. after a
        // page reload), query Hub's `/relay-jobs` endpoint first so stale jobs are never missed.
        // If cancelling a queued job fails (non-terminal error), STOP and report an explicit error
        // instead of applying the edit and falsely claiming success.
        const currentScope = get().getActiveScopedData()
        const inMemoryQueued = (
          currentScope?.directDmRelayJobsByConversationId?.[conversationId] ?? []
        ).filter((j) => j.state === 'queued_offline' && j.sourceMessageId === messageId)

        let staleQueuedJobIds: string[] = inMemoryQueued.map((j) => j.jobId)
        if (staleQueuedJobIds.length === 0) {
          const conv = currentScope?.conversationsById?.[conversationId]
          const preview = currentScope?.previews?.find((p) => p.conversationId === conversationId)
          const isDirectDm = (conv?.kind ?? preview?.kind) === 'dm'
          if (isDirectDm) {
            try {
              const serverJobs = await runAuthed((auth) =>
                fetchHubConversationRelayJobs(auth, conversationId)
              )
              staleQueuedJobIds = serverJobs
                .filter((j) => j.state === 'queued_offline' && j.sourceMessageId === messageId)
                .map((j) => j.jobId)
            } catch (err) {
              // If the endpoint is unavailable on a minimal/legacy stub (404/405), fall through;
              // otherwise fail closed rather than silently leaving a stale queued job behind.
              if (!(err instanceof HubClientError && (err.status === 404 || err.status === 405))) {
                const msg =
                  err instanceof HubClientError
                    ? err.friendlyMessage
                    : '无法检查该消息的离线排队任务，已取消编辑以避免发送旧文'
                pushNotice('error', msg)
                return false
              }
            }
          }
        }

        const cancelledJobIds = new Set<string>()
        for (const jobId of staleQueuedJobIds) {
          try {
            await runAuthed((auth) => cancelHubRelayJob(auth, conversationId, jobId))
            cancelledJobIds.add(jobId)
          } catch (err) {
            // Only ignore 409 RUN_ALREADY_TERMINAL / 404 (job already cancelled/expired);
            // any real cancellation error MUST abort the edit with an explicit error (`P2-8`).
            const alreadyTerminal =
              err instanceof HubClientError &&
              (err.status === 404 || err.status === 409 || err.code === 'RUN_ALREADY_TERMINAL')
            if (alreadyTerminal) {
              cancelledJobIds.add(jobId)
              continue
            }
            const msg =
              err instanceof HubClientError
                ? `无法取消原离线排队任务（${err.friendlyMessage}），请重试后再编辑消息`
                : '无法取消原离线排队任务，已停止编辑以避免重连后发送旧文'
            pushNotice('error', msg)
            return false
          }
        }

        const res = await runAuthed((auth) =>
          editHubMessage(auth, conversationId, messageId, { text: nextText, expectedVersion })
        )
        for (const cancelledId of cancelledJobIds) {
          markRelayJobTouchedDuringReconcile(profile.hubId, accountId, conversationId, cancelledId)
        }
        updateScopeData(profile.hubId, accountId, (prev) => {
          const prevJobMap = prev.directDmRelayJobsByConversationId ?? {}
          const prevConvJobs = prevJobMap[conversationId] ?? []
          const nowMs = Date.now() + (profile.clockOffsetMs ?? 0)
          return {
            ...prev,
            ...(cancelledJobIds.size > 0
              ? {
                  directDmRelayJobsByConversationId: {
                    ...prevJobMap,
                    [conversationId]: prevConvJobs.map((j) =>
                      cancelledJobIds.has(j.jobId)
                        ? {
                            ...j,
                            state: 'cancelled',
                            cancellationOutcome: 'queued_cancelled',
                            progressPreview: undefined,
                            updatedAtMs: Math.max(j.updatedAtMs ?? 0, nowMs),
                            completedAtMs: j.completedAtMs ?? nowMs
                          }
                        : j
                    )
                  }
                }
              : {}),
            messagesByConversationId: {
              ...prev.messagesByConversationId,
              [conversationId]: (prev.messagesByConversationId[conversationId] ?? []).map((m) =>
                m.messageId === messageId ? reconcileSnapshotWithExistingMessage(res.data, m) : m
              )
            }
          }
        })
        pushNotice(
          cancelledJobIds.size > 0 ? 'info' : 'success',
          cancelledJobIds.size > 0
            ? `消息已更新至 v${res.data.version}；已取消原离线排队任务以避免发送旧文，请重新发送最新内容。`
            : `消息已更新至 v${res.data.version}`
        )
        return true
      } catch (err) {
        pushNotice('error', err instanceof HubClientError ? err.friendlyMessage : '编辑消息失败')
        return false
      }
    },

    deleteMessage: async (conversationId, messageId) => {
      const profile = get().getActiveProfile()
      const accountId = get().activeAccountId
      if (!profile?.hubId || !accountId) return false
      try {
        const res = await runAuthed((auth) => deleteHubMessage(auth, conversationId, messageId))
        updateScopeData(profile.hubId, accountId, (prev) => {
          const left = (prev.messagesByConversationId[conversationId] ?? []).map((m) =>
            m.messageId === messageId ? reconcileSnapshotWithExistingMessage(res.data, m) : m
          )
          return {
            ...prev,
            previews: prev.previews.map((p) =>
              p.conversationId === conversationId ? withPreviewOfNewestLeft(p, left) : p
            ),
            messagesByConversationId: { ...prev.messagesByConversationId, [conversationId]: left }
          }
        })
        get().invalidateResolvedReferencesForMessage(conversationId, messageId)
        pushNotice('info', '消息已撤回并执行服务端物理擦除。')
        return true
      } catch (err) {
        pushNotice('error', err instanceof HubClientError ? err.friendlyMessage : '撤回消息失败')
        return false
      }
    },

    dispatchRichCardAction: async (envelope, request) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) {
        return { ok: false, error: '尚未连接服务器' }
      }
      if (envelope.platformId === 'claude') {
        const msg = 'Claude 未开放原生写回通道，已拒绝降级为纯文本伪造，请通过原生网页链接继续操作。'
        pushNotice('warning', msg)
        return { ok: false, error: msg }
      }

      const summary = buildRichReceiptSummary(request)
      const receipt: HubRichActionReceipt = {
        kind: 'botark-rich-receipt',
        envelopeId: envelope.envelopeId,
        actionId: request.actionId,
        idempotencyKey: request.idempotencyKey,
        routeKey: buildBotRouteKey(envelope),
        summary,
        respondedAtMs: Date.now(),
        actorDeviceId: session.deviceId
      }
      const receiptText = formatRichReceiptMessage(receipt)

      if (profile.connectionState === 'offline') {
        const item: OfflineOutboxItem = {
          idempotencyKey: request.idempotencyKey,
          conversationId: envelope.conversationId,
          kind: 'rich_action',
          text: receiptText,
          richEnvelopeId: envelope.envelopeId,
          richActionSummary: summary,
          createdAtMs: Date.now(),
          reason: '服务器离线，交互回传已暂存为离线待发草稿（可撤销）'
        }
        updateScopeData(profile.hubId, session.accountId, (prev) => ({
          ...prev,
          offlineOutbox: [
            ...prev.offlineOutbox.filter((x) => x.richEnvelopeId !== envelope.envelopeId),
            item
          ]
        }))
        pushNotice('warning', `富交互动作已暂存离线队列：${summary}`)
        return { ok: true, queued: true }
      }

      try {
        const posted = await runAuthed((auth) =>
          postHubMessage(auth, envelope.conversationId, {
            text: receiptText,
            idempotencyKey: request.idempotencyKey
          })
        )
        updateScopeData(profile.hubId, session.accountId, (prev) => {
          const list = prev.messagesByConversationId[envelope.conversationId] ?? []
          const exists = list.some((m) => m.messageId === posted.data.messageId)
          return {
            ...prev,
            messagesByConversationId: {
              ...prev.messagesByConversationId,
              [envelope.conversationId]: exists ? list : [...list, posted.data]
            }
          }
        })
        pushNotice('success', `已回传富交互卡片动作：${summary}`)
        return { ok: true }
      } catch (err) {
        const msg = err instanceof HubClientError ? err.friendlyMessage : '回传交互卡片动作失败'
        pushNotice('error', msg)
        return { ok: false, error: msg }
      }
    },

    switchCollaborationMode: async (mode, workspaceId) => {
      const profile = get().getActiveProfile()
      const accountId = get().activeAccountId
      if (!profile?.hubId || !accountId) {
        return { ok: false, error: '尚未连接服务器' }
      }
      const hubId = profile.hubId
      try {
        const res = await runAuthed((auth) =>
          updateWorkspaceMembership(auth, {
            workspaceMode: mode,
            workspaceId: mode === 'shared_workspace' ? workspaceId : null
          })
        )
        directoryEpoch++
        updateScopeData(hubId, accountId, (prev) => ({
          ...prev,
          nodes: prev.nodes.filter(n => n.accountId === accountId),
          bots: prev.bots.filter(b => b.route.accountId === accountId).map(b => {
            if (b.locality !== 'desktop_local_node' ||
                (mode === 'shared_workspace' && prev.policy?.workspaceId === res.policy.workspaceId)) return b
            return { ...b, visibilityScope: 'owner_only' as const, workspaceId: undefined, collaborationMode: mode }
          }),
          policy: res.policy,
          lastCollaborationImpact: res.impact
        }))
        await get().syncActiveHub()
        pushNotice(
          mode === 'isolated_account' ? 'warning' : 'success',
          mode === 'isolated_account'
            ? `已切换为「隔离账号」：撤权跨账号群聊 ${res.impact.revokedGroupConversationIds.length}、委派 ${res.impact.revokedDelegationIds.length}、联系人授权 ${res.impact.revokedGrantIds.length}，原私聊零迁移。`
            : `已切换为「共享协作空间」（${res.policy.workspaceId ?? ''}），同空间授权账号 Bot 已按四元组可见。`
        )
        return { ok: true, impact: res.impact }
      } catch (err) {
        const msg = err instanceof HubClientError ? err.friendlyMessage : '切换账号协作模式失败'
        pushNotice('error', msg)
        return { ok: false, error: msg }
      }
    },

    createDelegation: async ({ sourceConversationId, targetRoute, instruction, idempotencyKey }) => {
      const profile = get().getActiveProfile()
      const accountId = get().activeAccountId
      if (!profile?.hubId || !accountId) {
        return { ok: false, error: '尚未连接服务器' }
      }
      try {
        const res = await runAuthed((auth) =>
          createHubDelegation(auth, {
            sourceConversationId,
            targetRoute,
            instruction,
            idempotencyKey
          })
        )
        await get().syncActiveHub()
        pushNotice(
          res.delegation.status === 'queued' ? 'warning' : 'success',
          res.deduplicated
            ? `已命中防重复幂等回执：${res.delegation.targetDisplayName} (${res.delegation.delegationId})`
            : res.delegation.status === 'queued'
              ? `委派已排队（目标节点离线）：${res.delegation.targetDisplayName} · ${res.delegation.targetAccountAlias}`
              : `已通过四元组向「${res.delegation.targetDisplayName} (${res.delegation.targetAccountAlias})」完成委派`
        )
        return {
          ok: true,
          delegation: res.delegation,
          routingReceipt: res.routingReceipt,
          deduplicated: res.deduplicated
        }
      } catch (err) {
        const msg = err instanceof HubClientError ? err.friendlyMessage : '发起跨 Bot 委派失败'
        pushNotice('error', msg)
        return { ok: false, error: msg }
      }
    },

    refreshCollabState: async (options) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) return
      if (session.mustChangePassword || session.user?.mustChangePassword) return
      const hubId = profile.hubId
      const accountId = session.accountId
      const scopeKey = makeHubScopeKey(hubId, accountId)
      if (get().scopedData[scopeKey]?.collabSupported === false) return
      try {
        const [runsRes, threadsRes] = await runAuthed((auth) =>
          Promise.all([
            fetchCollabRuns(auth, {
              activeOnly: false,
              ...(options?.sourceConversationId
                ? { sourceConversationId: options.sourceConversationId }
                : {}),
              limit: 100
            }),
            fetchCollabThreads(auth, {
              ...(options?.sourceConversationId
                ? { sourceConversationId: options.sourceConversationId }
                : {}),
              status: 'all',
              includeLegacy: true,
              limit: 100
            })
          ])
        )
        const stAfter = get()
        if (stAfter.wsStatus === 'revoked' || !stAfter.scopedData[scopeKey]) return
        updateScopeData(hubId, accountId, (prev) => {
          if (options?.sourceConversationId) {
            const convId = options.sourceConversationId
            const otherRuns = (prev.collabRuns ?? []).filter(
              (r) => r.sourceConversationId !== convId
            )
            const otherThreads = (prev.collabThreads ?? []).filter(
              (t) => t.sourceConversationId !== convId
            )
            const mergedRuns = [...(runsRes.runs ?? []), ...otherRuns].sort(
              (a, b) => (b.updatedAtMs - a.updatedAtMs) || b.runId.localeCompare(a.runId)
            )
            const mergedThreads = [...(threadsRes.threads ?? []), ...otherThreads].sort(
              (a, b) =>
                (b.updatedAtMs - a.updatedAtMs) ||
                b.collabThreadId.localeCompare(a.collabThreadId)
            )
            return {
              ...prev,
              collabSupported: true,
              collabRuns: mergedRuns.slice(0, 200),
              collabThreads: mergedThreads.slice(0, 200)
            }
          }
          return {
            ...prev,
            collabSupported: true,
            collabRuns: runsRes.runs ?? [],
            collabThreads: threadsRes.threads ?? []
          }
        })
      } catch (err) {
        if (isUnsupportedRouteError(err)) {
          updateScopeData(hubId, accountId, (prev) => ({
            ...prev,
            collabSupported: false,
            collabRuns: [],
            collabThreads: []
          }))
        }
      }
    },

    fetchCollabThreadDetailById: async (collabThreadId) => {
      const scopeKey = get().getActiveScopeKey()
      const hubId = get().getActiveProfile()?.hubId
      const accountId = get().getActiveSession()?.accountId
      try {
        const data = await runAuthed((auth) =>
          fetchCollabThreadDetail(auth, collabThreadId, { includeTurns: true, runsLimit: 100 })
        )
        // Keep the full records, so retry is judged on them, unless a live event was newer.
        if (hubId && accountId && scopeKey && get().scopedData[scopeKey] && get().wsStatus !== 'revoked') {
          updateScopeData(hubId, accountId, (prev) => {
            const runs = new Map((prev.collabRuns ?? []).map((r) => [r.runId, r]))
            for (const run of data.runs ?? []) {
              const existing = runs.get(run.runId)
              if (!existing || existing.updatedAtMs <= run.updatedAtMs) runs.set(run.runId, run)
            }
            return {
              ...prev,
              collabRuns: [...runs.values()]
                .sort((a, b) => b.updatedAtMs - a.updatedAtMs || b.runId.localeCompare(a.runId))
                .slice(0, 200)
            }
          })
        }
        return { ok: true, data }
      } catch (err) {
        const msg =
          err instanceof HubClientError ? err.friendlyMessage : '加载协作线程详情失败'
        return { ok: false, error: msg }
      }
    },

    cancelFriendCollabRun: async (runId, reason) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) {
        return { ok: false, error: '尚未连接服务器' }
      }
      if (collabCancelInFlight.has(runId)) {
        return { ok: false, error: '正在取消该后台协作任务，请稍候…', code: 'IN_FLIGHT' }
      }
      collabCancelInFlight.add(runId)
      const hubId = profile.hubId
      const accountId = session.accountId
      try {
        const res = await runAuthed((auth) => cancelCollabRun(auth, runId, { reason }))
        updateScopeData(hubId, accountId, (prev) => {
          const existing = prev.collabRuns ?? []
          const next = existing.some((r) => r.runId === res.run.runId)
            ? existing.map((r) => (r.runId === res.run.runId ? res.run : r))
            : [res.run, ...existing]
          next.sort((a, b) => (b.updatedAtMs - a.updatedAtMs) || b.runId.localeCompare(a.runId))
          return { ...prev, collabSupported: true, collabRuns: next }
        })
        pushNotice(
          'info',
          res.alreadyTerminal
            ? `协作任务已结束（${res.run.state}）。`
            : `已取消后台协作：${res.run.callerDisplayName} → ${res.run.targetDisplayName}`
        )
        return {
          ok: true,
          run: res.run,
          alreadyTerminal: res.alreadyTerminal,
          abortedUpstream: res.abortedUpstream
        }
      } catch (err) {
        const msg =
          err instanceof HubClientError ? err.friendlyMessage : '取消后台协作任务失败'
        pushNotice('error', msg)
        return {
          ok: false,
          error: msg,
          code: err instanceof HubClientError ? err.code : undefined
        }
      } finally {
        collabCancelInFlight.delete(runId)
      }
    },

    retryFriendCollabRun: async (runId, topicKey, collabThreadId) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) {
        return { ok: false, error: '尚未连接服务器' }
      }
      if (collabRetryInFlight.has(runId)) {
        return { ok: false, error: '正在重试该协作任务，请稍候…', code: 'IN_FLIGHT' }
      }
      collabRetryInFlight.add(runId)
      const hubId = profile.hubId
      const accountId = session.accountId
      const scopeKey = makeHubScopeKey(hubId, accountId)
      const findRun = () => get().scopedData[scopeKey]?.collabRuns?.find((r) => r.runId === runId)
      const refuse = (error: string, code: string) => {
        pushNotice('warning', error)
        return { ok: false as const, error, code }
      }
      try {
        let known = findRun()
        if (!known) {
          // Never resend a request whose outcome was not looked at.
          if (collabThreadId) {
            const detail = await get().fetchCollabThreadDetailById(collabThreadId)
            known = findRun() ?? (detail.ok ? detail.data.runs.find((r) => r.runId === runId) : undefined)
          } else {
            await get().refreshCollabState()
            known = findRun()
          }
          if (get().getActiveScopeKey() !== scopeKey) {
            return { ok: false, error: '账号已切换，没有重试。', code: 'SCOPE_CHANGED' }
          }
          if (!known) return refuse('暂时无法核实请求是否已发出，请稍后再试。', 'DELIVERY_UNVERIFIED')
        }
        if (isCollabRunResultUnknown(known)) {
          return refuse(
            '请求可能已送达，为避免重复发送，不能直接重试。需要时请发一条新消息重新询问。',
            'CONSULT_RESULT_UNKNOWN'
          )
        }
        if (known.deliveryUnverified) {
          void get().refreshCollabState({ sourceConversationId: known.sourceConversationId })
          return refuse('正在核对请求是否已发出，请稍后再试。', 'DELIVERY_UNVERIFIED')
        }
        const res = await runAuthed((auth) =>
          retryCollabRun(auth, runId, {
            retryIdempotencyKey: createIdempotencyKey('fcr_retry'),
            ...(topicKey ? { topicKey } : {})
          })
        )
        updateScopeData(hubId, accountId, (prev) => {
          const existing = prev.collabRuns ?? []
          const next = existing.some((r) => r.runId === res.run.runId)
            ? existing.map((r) => (r.runId === res.run.runId ? res.run : r))
            : [res.run, ...existing]
          next.sort((a, b) => (b.updatedAtMs - a.updatedAtMs) || b.runId.localeCompare(a.runId))
          return { ...prev, collabSupported: true, collabRuns: next }
        })
        void get().refreshCollabState({ sourceConversationId: res.run.sourceConversationId })
        pushNotice(
          'success',
          res.deduplicated
            ? `已复用重试任务（${res.run.callerDisplayName} → ${res.run.targetDisplayName}）`
            : `已发起重试：${res.run.callerDisplayName} → ${res.run.targetDisplayName}（第 ${res.run.turnIndex} 轮）`
        )
        return { ok: true, run: res.run, deduplicated: res.deduplicated }
      } catch (err) {
        const msg =
          err instanceof HubClientError ? err.friendlyMessage : '重试后台协作任务失败'
        pushNotice('error', msg)
        return {
          ok: false,
          error: msg,
          code: err instanceof HubClientError ? err.code : undefined
        }
      } finally {
        collabRetryInFlight.delete(runId)
      }
    },

    createFriendCollabThread: async (input) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) {
        return { ok: false, error: '尚未连接服务器' }
      }
      const hubId = profile.hubId
      const accountId = session.accountId
      try {
        const res = await runAuthed((auth) => createCollabThread(auth, input))
        updateScopeData(hubId, accountId, (prev) => {
          const existing = prev.collabThreads ?? []
          const next = existing.some((t) => t.collabThreadId === res.thread.collabThreadId)
            ? existing.map((t) =>
                t.collabThreadId === res.thread.collabThreadId ? res.thread : t
              )
            : [res.thread, ...existing]
          next.sort(
            (a, b) =>
              (b.updatedAtMs - a.updatedAtMs) ||
              b.collabThreadId.localeCompare(a.collabThreadId)
          )
          return {
            ...prev,
            collabSupported: true,
            collabThreads: next,
            activeTopicByConversationId: {
              ...(prev.activeTopicByConversationId ?? {}),
              [res.thread.sourceConversationId]: {
                topicKey: res.thread.topicKey,
                ...(res.thread.topicLabel ? { topicLabel: res.thread.topicLabel } : {})
              }
            }
          }
        })
        pushNotice(
          'success',
          res.created
            ? `已开启新协作主题「${res.thread.topicLabel || res.thread.topicKey}」`
            : `已切换至协作主题「${res.thread.topicLabel || res.thread.topicKey}」`
        )
        return { ok: true, thread: res.thread, created: res.created }
      } catch (err) {
        const msg =
          err instanceof HubClientError ? err.friendlyMessage : '创建新协作主题失败'
        pushNotice('error', msg)
        return {
          ok: false,
          error: msg,
          code: err instanceof HubClientError ? err.code : undefined
        }
      }
    },

    archiveFriendCollabThread: async (collabThreadId, reason) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) {
        return { ok: false, error: '尚未连接服务器' }
      }
      if (collabThreadMutateInFlight.has(collabThreadId)) {
        return { ok: false, error: '正在处理该协作主题，请稍候…', code: 'IN_FLIGHT' }
      }
      collabThreadMutateInFlight.add(collabThreadId)
      const hubId = profile.hubId
      const accountId = session.accountId
      try {
        const res = await runAuthed((auth) =>
          archiveCollabThread(auth, collabThreadId, { reason })
        )
        updateScopeData(hubId, accountId, (prev) => {
          const existing = prev.collabThreads ?? []
          const next = existing.some((t) => t.collabThreadId === res.thread.collabThreadId)
            ? existing.map((t) =>
                t.collabThreadId === res.thread.collabThreadId ? res.thread : t
              )
            : [res.thread, ...existing]
          // If the archived thread was the active topic override for its conversation, clear override
          const nextTopics = { ...(prev.activeTopicByConversationId ?? {}) }
          if (nextTopics[res.thread.sourceConversationId]?.topicKey === res.thread.topicKey) {
            delete nextTopics[res.thread.sourceConversationId]
          }
          return {
            ...prev,
            collabSupported: true,
            collabThreads: next,
            activeTopicByConversationId: nextTopics
          }
        })
        pushNotice('info', `已归档协作主题「${res.thread.topicLabel || res.thread.topicKey}」`)
        return { ok: true, thread: res.thread, changed: res.changed }
      } catch (err) {
        const msg = err instanceof HubClientError ? err.friendlyMessage : '归档协作主题失败'
        pushNotice('error', msg)
        return {
          ok: false,
          error: msg,
          code: err instanceof HubClientError ? err.code : undefined
        }
      } finally {
        collabThreadMutateInFlight.delete(collabThreadId)
      }
    },

    reopenFriendCollabThread: async (collabThreadId) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) {
        return { ok: false, error: '尚未连接服务器' }
      }
      if (collabThreadMutateInFlight.has(collabThreadId)) {
        return { ok: false, error: '正在处理该协作主题，请稍候…', code: 'IN_FLIGHT' }
      }
      collabThreadMutateInFlight.add(collabThreadId)
      const hubId = profile.hubId
      const accountId = session.accountId
      try {
        const res = await runAuthed((auth) => reopenCollabThread(auth, collabThreadId))
        updateScopeData(hubId, accountId, (prev) => {
          const existing = prev.collabThreads ?? []
          const next = existing.some((t) => t.collabThreadId === res.thread.collabThreadId)
            ? existing.map((t) =>
                t.collabThreadId === res.thread.collabThreadId ? res.thread : t
              )
            : [res.thread, ...existing]
          return {
            ...prev,
            collabSupported: true,
            collabThreads: next,
            activeTopicByConversationId: {
              ...(prev.activeTopicByConversationId ?? {}),
              [res.thread.sourceConversationId]: {
                topicKey: res.thread.topicKey,
                ...(res.thread.topicLabel ? { topicLabel: res.thread.topicLabel } : {})
              }
            }
          }
        })
        pushNotice('success', `已重开协作主题「${res.thread.topicLabel || res.thread.topicKey}」`)
        return { ok: true, thread: res.thread, changed: res.changed }
      } catch (err) {
        const msg = err instanceof HubClientError ? err.friendlyMessage : '重开协作主题失败'
        pushNotice('error', msg)
        return {
          ok: false,
          error: msg,
          code: err instanceof HubClientError ? err.code : undefined
        }
      } finally {
        collabThreadMutateInFlight.delete(collabThreadId)
      }
    },

    setConversationCollabTopic: (conversationId, topic) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) return
      updateScopeData(profile.hubId, session.accountId, (prev) => {
        const nextTopics = { ...(prev.activeTopicByConversationId ?? {}) }
        if (topic) {
          nextTopics[conversationId] = topic
        } else {
          delete nextTopics[conversationId]
        }
        return { ...prev, activeTopicByConversationId: nextTopics }
      })
    },

    testBotDispatch: async (conversationId, targetRoute, text) => {
      const profile = get().getActiveProfile()
      const accountId = get().activeAccountId
      const scoped = get().getActiveScopedData()
      if (!profile?.hubId || !accountId || !scoped) {
        return { ok: false, error: '尚未连接服务器' }
      }
      try {
        const res = await runAuthed((auth) =>
          dispatchToHubBots(auth, conversationId, {
            targetRoutes: [targetRoute],
            text,
            failOnAllOffline: true
          })
        )
        pushNotice('success', `路由校验通过：已直连 ${res.receipts[0]?.displayName ?? targetRoute.botId}（${res.receipts[0]?.deliveryStatus ?? 'routed_cloud'}）`)
        return { ok: true, receipts: res.receipts }
      } catch (err) {
        if (err instanceof HubClientError && err.code === 'EXECUTION_NODE_OFFLINE') {
          const dirBot = scoped.bots.find(
            (b) => buildBotRouteKey(b.route) === buildBotRouteKey(targetRoute)
          )
          const node = scoped.nodes.find((n) => n.nodeId === dirBot?.executionNodeId)
          updateScopeData(profile.hubId, accountId, (prev) => ({
            ...prev,
            offlineNodeAlert: {
              conversationId,
              route: targetRoute,
              nodeName: node?.displayName ?? 'Desktop',
              code: 'EXECUTION_NODE_OFFLINE',
              message: err.friendlyMessage,
              pendingText: text,
              occurredAtMs: Date.now()
            }
          }))
          pushNotice('warning', `执行节点离线：${err.friendlyMessage}`)
          return { ok: false, error: err.friendlyMessage, code: 'EXECUTION_NODE_OFFLINE' }
        }
        const msg = err instanceof HubClientError ? err.friendlyMessage : '派发测试失败'
        pushNotice('error', msg)
        return { ok: false, error: msg, code: err instanceof HubClientError ? err.code : undefined }
      }
    },

    renameHubBotConnector: async ({ connectorId, route, nextDisplayName, patch }) => {
      const cleanName = nextDisplayName.trim()
      if (!cleanName) {
        return { ok: false, error: 'Bot 名称不能为空' }
      }
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) {
        return { ok: false, error: '尚未连接服务器' }
      }
      const hubId = profile.hubId
      const accountId = session.accountId
      const scopeKey = makeHubScopeKey(hubId, accountId)

      // Capture ONLY minimal field-level previous values + local mutation epoch (P0-FE-1 / B4)
      const currentScoped = get().scopedData[scopeKey]
      const routeKey = buildBotRouteKey(route)
      const epochKey = `${scopeKey}::${routeKey}`
      const myEpoch = (botRenameMutationEpochByKey.get(epochKey) ?? 0) + 1
      botRenameMutationEpochByKey.set(epochKey, myEpoch)

      const previousBotName = currentScoped?.bots.find(
        (b) => buildBotRouteKey(b.route) === routeKey
      )?.displayName
      const previousConnectorAlias = currentScoped?.connectors?.find(
        (c) => c.connectorId === connectorId
      )?.alias
      const previousDisplayName = previousBotName ?? previousConnectorAlias
      const localRenamedTitles = getLocalHubConversationRenamedTitlesForScope(scopeKey)

      // Optimistic live projection across all surfaces (no reload required)
      if (currentScoped) {
        updateScopeData(hubId, accountId, (cur) =>
          projectBotRenameIntoScopedData(cur, route, cleanName, {
            previousDisplayName,
            localRenamedTitles
          })
        )
        set((st) => ({
          activeBotRunsByConversationId: projectBotRenameIntoActiveRuns(
            st.activeBotRunsByConversationId,
            route,
            cleanName
          )
        }))
      }

      try {
        const updated = await runAuthed((auth) =>
          updateHubCloudConnectorConfig(auth, connectorId, {
            displayName: cleanName,
            alias: cleanName,
            ...(patch ?? {})
          })
        )
        // Guard against post-revocation / post-account-switch late responses
        const stAfter = get()
        if (
          stAfter.wsStatus === 'revoked' ||
          !stAfter.scopedData[scopeKey] ||
          stAfter.getActiveScopeKey() !== scopeKey ||
          botRenameMutationEpochByKey.get(epochKey) !== myEpoch
        ) {
          return { ok: true, connector: updated }
        }
        const canonicalName = updated.alias?.trim() || cleanName
        updateScopeData(hubId, accountId, (cur) => {
          const withConnector = {
            ...cur,
            connectors: (cur.connectors ?? []).some((c) => c.connectorId === updated.connectorId)
              ? (cur.connectors ?? []).map((c) => (c.connectorId === updated.connectorId ? updated : c))
              : [updated, ...(cur.connectors ?? [])]
          }
          return projectBotRenameIntoScopedData(withConnector, route, canonicalName, {
            previousDisplayName: cleanName,
            localRenamedTitles: getLocalHubConversationRenamedTitlesForScope(scopeKey)
          })
        })
        set((st) => ({
          activeBotRunsByConversationId: projectBotRenameIntoActiveRuns(
            st.activeBotRunsByConversationId,
            route,
            canonicalName
          )
        }))
        void get().syncActiveHub()
        return { ok: true, connector: updated }
      } catch (err) {
        // P0-FE-1: NEVER resurrect cleared scopedData after 401 revocation or account switch!
        const stAfter = get()
        const isRevokedOrSwitched =
          stAfter.wsStatus === 'revoked' ||
          !stAfter.scopedData[scopeKey] ||
          stAfter.getActiveScopeKey() !== scopeKey

        if (!isRevokedOrSwitched && botRenameMutationEpochByKey.get(epochKey) === myEpoch) {
          // B4 / P0-FE-1: Field-level precision rollback ONLY (preserves all in-flight WS messages/previews/runs!)
          updateScopeData(hubId, accountId, (cur) =>
            rollbackBotRenameInScopedData(cur, {
              connectorId,
              route,
              attemptedDisplayName: cleanName,
              previousDisplayName,
              previousConnectorAlias,
              localRenamedTitles: getLocalHubConversationRenamedTitlesForScope(scopeKey)
            })
          )
          set((st) => ({
            activeBotRunsByConversationId: rollbackBotRenameInActiveRuns(
              st.activeBotRunsByConversationId,
              route,
              cleanName,
              previousDisplayName
            )
          }))
        }
        const isDeletedConnector = isDeletedConnectorError(err)
        const msg = isDeletedConnector
          ? DELETED_CONNECTOR_MESSAGE
          : err instanceof HubClientError
            ? err.friendlyMessage
            : '修改 Bot 名称失败，已回滚'
        // The editor merges, asks about a version conflict, or reports deletion itself.
        if (
          stAfter.wsStatus !== 'revoked' &&
          !(err instanceof HubClientError && err.status === 409) &&
          !isDeletedConnector
        ) {
          pushNotice('error', msg)
        }
        return { ok: false, error: msg, cause: err }
      }
    },

    pinHubConversation: async (conversationId, pinned) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) {
        return { ok: false, error: '尚未连接服务器' }
      }
      const hubId = profile.hubId
      const accountId = session.accountId
      const scopeKey = makeHubScopeKey(hubId, accountId)
      const prevScoped = get().scopedData[scopeKey]
      const prevPinned = Boolean(
        prevScoped?.previews.find((p) => p.conversationId === conversationId)?.pinned ??
          prevScoped?.conversationsById[conversationId]?.pinned
      )

      // Optimistic field-level pin update
      if (prevScoped) {
        updateScopeData(hubId, accountId, (cur) => {
          const existingConv = cur.conversationsById[conversationId]
          return {
            ...cur,
            previews: cur.previews.map((p) =>
              p.conversationId === conversationId ? { ...p, pinned } : p
            ),
            conversationsById: existingConv
              ? {
                  ...cur.conversationsById,
                  [conversationId]: { ...existingConv, pinned }
                }
              : cur.conversationsById
          }
        })
      }

      try {
        await runAuthed((auth) => pinHubConversation(auth, conversationId, pinned))
        const stAfter = get()
        if (stAfter.wsStatus !== 'revoked' && stAfter.scopedData[scopeKey]) {
          clearLocalHubConversationPinned(scopeKey, conversationId)
          pushNotice('info', pinned ? '已置顶该会话' : '已取消置顶')
        }
        return { ok: true, pinned, mode: 'server' }
      } catch (err) {
        const stAfter = get()
        const isRevokedOrSwitched =
          stAfter.wsStatus === 'revoked' ||
          !stAfter.scopedData[scopeKey] ||
          stAfter.getActiveScopeKey() !== scopeKey

        // Only explicit 405/501 (or route-unsupported code) degrades to local-device pin;
        // 404 CONVERSATION_NOT_FOUND fails cleanly and rolls back instead of faking local pin.
        if (!isRevokedOrSwitched && isPinRouteUnsupportedError(err)) {
          setLocalHubConversationPinned(scopeKey, conversationId, pinned)
          pushNotice(
            'info',
            pinned
              ? '当前服务器暂不支持云端置顶，仅在本设备置顶'
              : '当前服务器暂不支持云端置顶，已在本设备取消置顶'
          )
          return { ok: true, pinned, mode: 'local_only' }
        }

        // Strict fail-closed rollback on 401/403/5xx/network error (never resurrect cleared scope)
        if (!isRevokedOrSwitched) {
          updateScopeData(hubId, accountId, (cur) => {
            const existingConv = cur.conversationsById[conversationId]
            return {
              ...cur,
              previews: cur.previews.map((p) =>
                p.conversationId === conversationId ? { ...p, pinned: prevPinned } : p
              ),
              conversationsById: existingConv
                ? {
                    ...cur.conversationsById,
                    [conversationId]: { ...existingConv, pinned: prevPinned }
                  }
                : cur.conversationsById
            }
          })
          const msg = err instanceof HubClientError ? err.friendlyMessage : '置顶会话失败'
          pushNotice('error', msg)
          return { ok: false, error: msg }
        }
        const msg = err instanceof HubClientError ? err.friendlyMessage : '会话已撤权，置顶操作已中止'
        return { ok: false, error: msg }
      }
    },

    renameHubConversation: async (conversationId, rawTitle) => {
      const nextTitle = rawTitle.trim().slice(0, 60)
      if (!nextTitle) {
        return { ok: false, error: '会话名称不能为空' }
      }
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) {
        return { ok: false, error: '尚未连接服务器' }
      }
      const hubId = profile.hubId
      const accountId = session.accountId
      const scopeKey = makeHubScopeKey(hubId, accountId)

      let mode: 'server' | 'local_only' = 'server'
      try {
        await runAuthed((auth) => patchHubConversation(auth, conversationId, { title: nextTitle }))
      } catch (err) {
        const stAfter = get()
        const isRevokedOrSwitched =
          stAfter.wsStatus === 'revoked' ||
          !stAfter.scopedData[scopeKey] ||
          stAfter.getActiveScopeKey() !== scopeKey
        if (!isRevokedOrSwitched && isUnsupportedRouteError(err)) {
          mode = 'local_only'
        } else {
          const msg = err instanceof HubClientError ? err.friendlyMessage : '重命名会话失败'
          if (stAfter.wsStatus !== 'revoked') {
            pushNotice('error', msg)
          }
          return { ok: false, error: msg }
        }
      }

      const stAfter = get()
      if (stAfter.wsStatus === 'revoked' || !stAfter.scopedData[scopeKey]) {
        return { ok: false, error: '会话已撤权' }
      }

      if (mode === 'server') {
        // Authoritative server rename clears any stale local override
        clearLocalHubConversationRenamedTitle(scopeKey, conversationId)
      } else {
        setLocalHubConversationRenamedTitle(scopeKey, conversationId, nextTitle)
      }

      updateScopeData(hubId, accountId, (cur) => {
        const existingConv = cur.conversationsById[conversationId]
        return {
          ...cur,
          previews: cur.previews.map((p) =>
            p.conversationId === conversationId
              ? { ...p, title: nextTitle, titleCustomized: true }
              : p
          ),
          conversationsById: existingConv
            ? {
                ...cur.conversationsById,
                [conversationId]: {
                  ...existingConv,
                  title: nextTitle,
                  titleCustomized: true,
                  updatedAtMs: Date.now()
                }
              }
            : cur.conversationsById
        }
      })
      pushNotice(
        mode === 'server' ? 'success' : 'info',
        mode === 'server'
          ? `已重命名为「${nextTitle}」并同步`
          : `当前服务器暂不支持云端重命名，已仅在本设备重命名为「${nextTitle}」`
      )
      return { ok: true, title: nextTitle, mode }
    },

    deleteHubConversation: async (conversationId) => {
      const profile = get().getActiveProfile()
      const session = get().getActiveSession()
      if (!profile?.hubId || !session) {
        return { ok: false, error: '尚未连接服务器' }
      }
      const hubId = profile.hubId
      const accountId = session.accountId
      const scopeKey = makeHubScopeKey(hubId, accountId)

      let mode: 'server' | 'local_only' = 'server'
      try {
        await runAuthed((auth) => deleteHubConversation(auth, conversationId, 'user_deleted'))
      } catch (err) {
        const stAfter = get()
        const isRevokedOrSwitched =
          stAfter.wsStatus === 'revoked' ||
          !stAfter.scopedData[scopeKey] ||
          stAfter.getActiveScopeKey() !== scopeKey
        if (!isRevokedOrSwitched && isUnsupportedRouteError(err)) {
          mode = 'local_only'
        } else {
          const msg = err instanceof HubClientError ? err.friendlyMessage : '删除会话失败'
          if (stAfter.wsStatus !== 'revoked') {
            pushNotice('error', msg)
          }
          return { ok: false, error: msg }
        }
      }

      const stAfter = get()
      if (stAfter.wsStatus === 'revoked' || !stAfter.scopedData[scopeKey]) {
        return { ok: false, error: '会话已撤权' }
      }

      if (mode === 'server') {
        clearLocalHubConversationEntries(scopeKey, conversationId)
      } else {
        markLocalHubConversationHidden(scopeKey, conversationId)
      }

      let nextActiveToSelect: string | null = null
      updateScopeData(hubId, accountId, (cur) => {
        const remainingPreviews = cur.previews.filter((p) => p.conversationId !== conversationId)
        const nextConversationsById = { ...cur.conversationsById }
        delete nextConversationsById[conversationId]
        const nextMessagesByConv = { ...cur.messagesByConversationId }
        delete nextMessagesByConv[conversationId]
        const nextActiveId =
          cur.activeConversationId === conversationId
            ? (remainingPreviews[0]?.conversationId ?? null)
            : cur.activeConversationId
        if (cur.activeConversationId === conversationId && nextActiveId) {
          nextActiveToSelect = nextActiveId
        }
        return {
          ...cur,
          previews: remainingPreviews,
          conversationsById: nextConversationsById,
          messagesByConversationId: nextMessagesByConv,
          activeConversationId: nextActiveId
        }
      })

      pushNotice(
        'info',
        mode === 'server'
          ? '已删除会话并同步'
          : '当前服务器暂不支持云端删除，已仅在本设备隐藏该会话'
      )

      if (nextActiveToSelect) {
        void get().selectConversation(nextActiveToSelect)
      }
      return { ok: true, mode }
    },

    applyLiveWsEventForTest: (hubId, accountId, frame) => {
      applyLiveWsEvent(hubId, accountId, frame)
    },

    dismissOfflineNodeAlert: () => {
      const profile = get().getActiveProfile()
      const accountId = get().activeAccountId
      if (!profile?.hubId || !accountId) return
      updateScopeData(profile.hubId, accountId, (prev) => ({
        ...prev,
        offlineNodeAlert: null
      }))
    },

    clearNotice: () => set({ notice: null })
  }
})
