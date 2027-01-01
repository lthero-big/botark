import type {
  ExecutionNodeOnlineStatus,
  HubAccountNamespaceKey,
  HubConnectionTestResult,
  HubExecutionNodeStatus,
  HubHandshakeInfo,
  HubPairingImportSource,
  HubProfile,
  HubProfileKind
} from '../hub/types'

export interface DesktopServerProfileUpsertInput {
  readonly hubId: string
  readonly displayName: string
  readonly endpointUrl: string
  readonly kind?: HubProfileKind
  readonly allowIsolatedLoopback?: boolean
  readonly legacyLanOptInConfirmed?: boolean
  readonly pairingSource?: HubPairingImportSource
  readonly trustedCertPinSha256?: string
  readonly activeAccountId?: string
  readonly deviceId?: string
}

export interface DesktopServerActiveSelection {
  readonly hubId: string | null
  readonly accountId: string | null
  readonly namespaceKey: HubAccountNamespaceKey | null
}

export interface DesktopServerNamespaceRef {
  readonly hubId: string
  readonly accountId: string
}

/** Every login gets a new device from the Hub. Its session changes with every refresh. */
export interface DesktopServerEndedLogin extends DesktopServerNamespaceRef {
  readonly deviceId: string
}

export interface DesktopServerSessionCredentialInput {
  readonly hubId: string
  readonly accountId: string
  readonly deviceId: string
  readonly deviceKeyFingerprint: string
  readonly sessionId: string
  readonly accessToken: string
  readonly refreshToken?: string
  readonly signingKeyBase64Url?: string
  readonly accessExpiresAtMs: number
  readonly refreshExpiresAtMs?: number
  readonly scopes: readonly string[]
}

/**
 * Redaction-safe session view returned to renderer processes.
 * Raw accessToken / refreshToken / signingKeyBase64Url are NEVER returned over IPC.
 */
export interface DesktopServerSessionStatusView {
  readonly hasSession: boolean
  readonly namespaceKey: HubAccountNamespaceKey
  readonly hubId: string
  readonly accountId: string
  readonly deviceId?: string
  readonly deviceKeyFingerprint?: string
  readonly sessionId?: string
  readonly accessExpiresAtMs?: number
  readonly refreshExpiresAtMs?: number
  readonly scopes: readonly string[]
  readonly encryptedAtRest: true
  readonly updatedAtMs?: number
}

export interface DesktopServerProfileMutationResult {
  readonly ok: boolean
  readonly profile?: HubProfile
  readonly code?: string
  readonly detailCode?: string
  readonly message?: string
}

export interface DesktopServerRemoveResult {
  readonly ok: boolean
  readonly hubId: string
  readonly purgedNamespaces: readonly HubAccountNamespaceKey[]
}

export interface DesktopServerSetActiveInput {
  readonly hubId: string | null
  readonly accountId?: string | null
}

export interface DesktopServerSetActiveResult {
  readonly ok: boolean
  readonly active: DesktopServerActiveSelection
  readonly code?: string
  readonly message?: string
}

export interface DesktopServerTestConnectionInput {
  readonly hubId?: string
  readonly endpointUrl?: string
  readonly kind?: HubProfileKind
  readonly allowIsolatedLoopback?: boolean
  readonly legacyLanOptInConfirmed?: boolean
  readonly trustedCertPinSha256?: string
  readonly clientVersion?: string
  readonly capabilities?: readonly string[]
  readonly timeoutMs?: number
}

export interface DesktopServerCompatibilityView {
  readonly compatible: boolean
  readonly upgradeRequired: boolean
  readonly mode: string
  readonly reasonCode: string
  readonly minClientVersion: string
}

export interface DesktopServerTestConnectionResult extends HubConnectionTestResult {
  readonly wsUrl?: string
  readonly hubVersion?: string
  readonly hubRuntime?: string
  readonly buildCommit?: string
  readonly hubUpdatedAt?: string
  readonly tlsEnabled?: boolean
  readonly userAuthEnabled?: boolean
  readonly replayProtection?: boolean
  readonly capabilities?: readonly string[]
  readonly negotiatedCapabilities?: readonly string[]
  readonly handshake?: HubHandshakeInfo
  readonly serverTimeMs?: number
  readonly clockSkewMs?: number
  readonly tlsProtocol?: string
  readonly certPinVerified?: boolean
  readonly compatibility?: DesktopServerCompatibilityView
}

export interface LegacyLanMigrationStatus {
  readonly detected: boolean
  readonly legacyAutoStartEnabled: boolean
  readonly legacyPairedDeviceCount: number
  readonly standaloneHubConfigured: boolean
  readonly autoStartSuppressedByStandaloneHub: boolean
  readonly dismissed: boolean
  readonly safeMigrationGuidance: string
}

export interface DesktopServerProfilesChangedEvent {
  readonly profiles: readonly HubProfile[]
  readonly active: DesktopServerActiveSelection
  readonly legacyLanMigration: LegacyLanMigrationStatus
}

export interface LocalExecutionBinding {
  readonly routeKey: string
  readonly localAccountId: string
  readonly selectedAgentId?: string
}

export interface DesktopExecutionNodeConfigInput {
  readonly catalogBotKeys?: readonly string[]
  /** IPC only. Never serialized to the Hub. */
  readonly localBindings?: readonly LocalExecutionBinding[]
  readonly localBinding?: LocalExecutionBinding
  readonly hubId: string
  readonly accountId: string
  readonly nodeId?: string
  readonly displayName?: string
  readonly exposedBotKeys?: readonly string[]
  readonly directDmBotKeys?: readonly string[]
  readonly mainSessionDirectDmBotKeys?: readonly string[]
  readonly authorizedWorkspaceRoots?: readonly string[]
  readonly heartbeatIntervalMs?: number
  readonly enabled?: boolean
}

export interface DesktopExecutionNodeStatusView {
  readonly enabled: boolean
  readonly hubId: string | null
  readonly accountId: string | null
  readonly namespaceKey: HubAccountNamespaceKey | null
  readonly nodeId: string
  readonly displayName: string
  readonly platform: 'mac' | 'windows' | 'linux'
  readonly status: ExecutionNodeOnlineStatus
  readonly catalogBotKeys?: readonly string[]
  readonly exposedBotKeys: readonly string[]
  readonly directDmBotKeys?: readonly string[]
  readonly mainSessionDirectDmBotKeys?: readonly string[]
  readonly authorizedWorkspaceRoots: readonly string[]
  readonly relayActive: boolean
  readonly lastHeartbeatAtMs: number | null
  readonly lastReportedNode?: HubExecutionNodeStatus
  readonly offlineReason?: string
  readonly lastErrorCode?: string
  readonly lastErrorMessage?: string
  readonly legacyLanIndependent: true
}

export type DesktopHubProxyMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE'

export interface DesktopHubProxyRequestInput {
  readonly hubId: string
  readonly accountId?: string
  readonly method: DesktopHubProxyMethod
  readonly path: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Record<string, unknown>
  /** Defaults to true for authenticated endpoints; false only for allowlisted pre-auth paths. */
  readonly requireAuth?: boolean
  readonly responseType?: 'json' | 'binary'
  readonly timeoutMs?: number
}

export interface DesktopHubProxyResponse {
  readonly ok: boolean
  readonly statusCode: number
  readonly contentType?: string
  readonly data?: Record<string, unknown>
  readonly binaryBase64?: string
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly errorDetails?: Record<string, unknown>
  readonly sessionUpdated?: DesktopServerSessionStatusView
  /** The Hub did what was asked, but this computer could not delete the login that ended with it. */
  readonly localErrorCode?: 'login_not_deleted'
}

export interface DesktopHubRefreshSessionInput {
  readonly hubId: string
  readonly accountId: string
  readonly useUserAuthEndpoint?: boolean
  readonly timeoutMs?: number
}

export type DesktopHubRefreshSessionResult =
  | {
      readonly ok: true
      readonly session: DesktopServerSessionStatusView
      readonly user?: Record<string, unknown> | null
    }
  | {
      readonly ok: false
      readonly statusCode?: number
      readonly errorCode: string
      readonly errorMessage: string
    }

export interface DesktopSocketCommand {
  readonly action: 'open' | 'send' | 'close'
  readonly id: string
  readonly conversationId?: string
  readonly afterCursor?: string
  readonly data?: string
}

export type DesktopSocketEvent = { id: string; data: string } | { id: string; code: number }

export type DesktopHubWsTicketResult =
  | {
      readonly ok: true
      readonly ticketId: string
      readonly ticket: string
      readonly expiresAtMs: number
      readonly wsPath: string
      readonly wsOrigin: string
    }
  | {
      readonly ok: false
      readonly statusCode?: number
      readonly errorCode: string
      readonly errorMessage: string
    }

export interface DesktopSafeStorageHealthView {
  readonly available: boolean
  readonly isLinuxBasicTextFallback: boolean
  readonly reason?: string
}

export interface DesktopServerAbortScopeInput {
  readonly hubId?: string
  readonly accountId?: string
}

export interface DesktopNetworkPolicySnapshot {
  readonly allowedConnectOrigins: readonly string[]
  readonly loopbackTestingAllowedOrigins: readonly string[]
  readonly tlsMinVersion: 'TLSv1.3'
  readonly certificateBypassAllowed: false
  readonly publicBindAllowed: false
  readonly rendererMetaCspAligned: true
}

export interface DesktopServerProfilesBridge {
  list(): Promise<readonly HubProfile[]>
  getActive(): Promise<DesktopServerActiveSelection>
  upsert(input: DesktopServerProfileUpsertInput): Promise<DesktopServerProfileMutationResult>
  remove(hubId: string): Promise<DesktopServerRemoveResult>
  setActive(input: DesktopServerSetActiveInput): Promise<DesktopServerSetActiveResult>
  testConnection(input: DesktopServerTestConnectionInput): Promise<DesktopServerTestConnectionResult>
  saveSession(input: DesktopServerSessionCredentialInput): Promise<DesktopServerSessionStatusView>
  getSessionStatus(ref: DesktopServerNamespaceRef): Promise<DesktopServerSessionStatusView>
  clearSession(ref: DesktopServerNamespaceRef): Promise<{ ok: true; namespaceKey: HubAccountNamespaceKey }>
  /**
   * Deletes one login the Hub has ended. `replaced` means that the account has logged in again
   * since; then nothing was touched. Rejects if the login is still stored.
   */
  deleteEndedLogin(login: DesktopServerEndedLogin): Promise<{ ok: true; replaced: boolean }>
  proxyRequest(input: DesktopHubProxyRequestInput): Promise<DesktopHubProxyResponse>
  refreshSession(input: DesktopHubRefreshSessionInput): Promise<DesktopHubRefreshSessionResult>
  issueWsTicket(ref: DesktopServerNamespaceRef): Promise<
    { ok: true; id: string } | Extract<DesktopHubWsTicketResult, { ok: false }>
  >
  socket?(command: DesktopSocketCommand): Promise<boolean>
  onSocketEvent?(listener: (event: DesktopSocketEvent) => void): () => void
  abortScope(input?: DesktopServerAbortScopeInput): Promise<{ ok: true; abortedCount: number }>
  getStorageHealth(): Promise<DesktopSafeStorageHealthView>
  getLegacyLanMigration(): Promise<LegacyLanMigrationStatus>
  dismissLegacyLanMigration(): Promise<LegacyLanMigrationStatus>
  disableLegacyLanSync(): Promise<LegacyLanMigrationStatus>
  onChanged(listener: (event: DesktopServerProfilesChangedEvent) => void): () => void
}

export interface DesktopMainSessionGrantView {
  readonly hubId: string
  readonly accountId: string
  readonly routeKey: string
  readonly providerId: 'grok'
  readonly localAccountId: string
  readonly agentId: string
  readonly authVersion: number
  readonly status: 'pending' | 'confirmed'
  readonly authorizedAtMs: number
  readonly authorizedByDeviceId: string
}

export interface DesktopBeginMainSessionGrantInput {
  readonly hubId: string
  readonly accountId: string
  readonly routeKey: string
  readonly localAccountId?: string
  readonly selectedAgentId?: string
  readonly expectedBaseVersion?: number
}

export interface DesktopConfirmMainSessionGrantInput {
  readonly hubId: string
  readonly accountId: string
  readonly routeKey: string
  readonly authVersion: number
}

export interface DesktopRevokeMainSessionGrantInput {
  readonly hubId: string
  readonly accountId: string
  readonly routeKey: string
  /** Persist a pending Hub revoke marker so reconnect/reconcile retries if Hub PATCH fails (`RHEA-940 P1-E`). */
  readonly markPendingHubRevoke?: boolean
  /** Hub `mainSessionAuthVersion` observed when revocation started; prevents stale snapshots from clearing pending revokes (`RHEA-941 P1-E`). */
  readonly baseAuthVersion?: number
  /** Clear a previously persisted pending Hub revoke marker after Hub confirms `PATCH false`. */
  readonly clearPendingHubRevoke?: boolean
}

export interface DesktopReconcileMainSessionGrantsInput {
  readonly hubId: string
  readonly accountId: string
  readonly hubBots: readonly import('../hub/types').HubBotDirectoryItem[]
  readonly localBindings?: readonly LocalExecutionBinding[]
  /** Optional routeKeys whose Hub revocation just succeeded during reconciliation (`RHEA-940 P2-3`). */
  readonly clearedHubRevokeRouteKeys?: readonly string[]
}

export interface DesktopMainSessionGrantMutationResult {
  readonly ok: boolean
  readonly grant?: DesktopMainSessionGrantView
  readonly errorCode?: string
  readonly errorMessage?: string
}

export interface DesktopReconcileMainSessionGrantsResult {
  readonly confirmedRouteKeys: readonly string[]
  readonly revokedRouteKeys: readonly string[]
  readonly needsHubRevokeRouteKeys: readonly string[]
  readonly persistError?: string
}

export interface DesktopExecutionNodeBridge {
  getStatus(): Promise<DesktopExecutionNodeStatusView>
  configure(input: DesktopExecutionNodeConfigInput): Promise<DesktopExecutionNodeStatusView>
  heartbeatNow(): Promise<DesktopExecutionNodeStatusView>
  wakeRelayNow?(): Promise<{ ok: boolean }>
  setOffline(reason?: string): Promise<DesktopExecutionNodeStatusView>
  onStatusChanged(listener: (status: DesktopExecutionNodeStatusView) => void): () => void
  listMainSessionGrants?(ref: DesktopServerNamespaceRef): Promise<readonly DesktopMainSessionGrantView[]>
  beginMainSessionGrant?(input: DesktopBeginMainSessionGrantInput): Promise<DesktopMainSessionGrantMutationResult>
  confirmMainSessionGrant?(input: DesktopConfirmMainSessionGrantInput): Promise<DesktopMainSessionGrantMutationResult>
  revokeMainSessionGrant?(input: DesktopRevokeMainSessionGrantInput): Promise<DesktopMainSessionGrantMutationResult>
  reconcileMainSessionGrants?(
    input: DesktopReconcileMainSessionGrantsInput
  ): Promise<DesktopReconcileMainSessionGrantsResult>
}

export interface DesktopNetworkBridge {
  getPolicySnapshot(): Promise<DesktopNetworkPolicySnapshot>
}

/**
 * Minimal desktop server adapter surface exposed on both `window.electron`
 * (`serverProfiles`, `executionNode`, `desktopNetwork`) and the read-only
 * `window.api` alias for shared Web/Desktop frontend integration (`RHEA-648`).
 */
export interface DesktopServerApiSurface {
  readonly serverProfiles: DesktopServerProfilesBridge
  readonly executionNode: DesktopExecutionNodeBridge
  readonly desktopNetwork: DesktopNetworkBridge
}
