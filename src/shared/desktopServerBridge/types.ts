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

export interface DesktopExecutionNodeConfigInput {
  readonly hubId: string
  readonly accountId: string
  readonly nodeId?: string
  readonly displayName?: string
  readonly exposedBotKeys?: readonly string[]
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
  readonly exposedBotKeys: readonly string[]
  readonly lastHeartbeatAtMs: number | null
  readonly lastReportedNode?: HubExecutionNodeStatus
  readonly offlineReason?: string
  readonly lastErrorCode?: string
  readonly lastErrorMessage?: string
  readonly legacyLanIndependent: true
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
  getLegacyLanMigration(): Promise<LegacyLanMigrationStatus>
  dismissLegacyLanMigration(): Promise<LegacyLanMigrationStatus>
  disableLegacyLanSync(): Promise<LegacyLanMigrationStatus>
  onChanged(listener: (event: DesktopServerProfilesChangedEvent) => void): () => void
}

export interface DesktopExecutionNodeBridge {
  getStatus(): Promise<DesktopExecutionNodeStatusView>
  configure(input: DesktopExecutionNodeConfigInput): Promise<DesktopExecutionNodeStatusView>
  heartbeatNow(): Promise<DesktopExecutionNodeStatusView>
  setOffline(reason?: string): Promise<DesktopExecutionNodeStatusView>
  onStatusChanged(listener: (status: DesktopExecutionNodeStatusView) => void): () => void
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
