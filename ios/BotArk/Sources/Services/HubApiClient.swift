import Foundation

/// Serialized Rust Hub v1 HTTP client scoped strictly to a single `(hubId, accountId)` domain.
///
/// Guarantees:
/// - Never reads or mutates legacy `DesktopBridgeClient` or other Hub domains.
/// - Enforces HTTPS (or explicit loopback HTTP) before every request.
/// - Calibrates clock offset per-Hub from `/api/hub/v1/health` within ±60s.
/// - Differentiates normal 401/4401 (keep grant + refresh once), refresh 401/4401 or `device_revoked`
///   (clear current domain only), room 403/4403 (clear revoked room only), and attachment 403
///   (graceful degradation preserving grant and room cache).
/// - Keeps large binary attachment payloads in protected per-domain blob storage, never in Keychain.
/// - Supports incremental config (`afterConfigSeq`) and conversation (`afterCursor`) delta catch-up
///   with automatic fallback to authorized previews/snapshots.
public actor HubApiClient {
    public private(set) var state: HubDomainState
    public private(set) var lastNodeNotice: String?

    private let store: HubDomainStore
    private let session: URLSession
    private let clientVersion: String
    private let nowMs: @Sendable () -> Int64
    private let baseURL: URL
    private var clockOffsetMs: Int64?
    /// Monotonically incremented on domain revocation so late in-flight responses can NEVER restore revoked cache.
    private var domainEpoch: UInt64 = 0
    /// Per-conversation revocation epoch so late room/collab responses can NEVER restore a revoked room.
    private var revokedRoomEpochs: [String: UInt64] = [:]

    public struct CollabNotificationEvaluation: Equatable, Sendable {
        public let pendingRunIds: [String]
        public let isBaselineInitialization: Bool
        public let isMuted: Bool
        public let isDuplicateEvent: Bool
        public let domainEpoch: UInt64
    }

    private enum DeltaFallbackTrigger: Error {
        case requiresSnapshot(String)
    }

    public init(
        profile: HubProfile,
        store: HubDomainStore,
        session: URLSession? = nil,
        clientVersion: String = HubProtocolConstants.clientVersion,
        nowMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
    ) throws {
        try profile.validate()
        self.baseURL = try HubTransportSecurity.validateEndpointURL(
            profile.endpointUrl,
            allowLoopback: profile.allowLoopbackHttp
        )
        self.store = store
        self.session = session ?? HubTransportSecurity.makeSecureSession()
        self.clientVersion = clientVersion
        self.nowMs = nowMs

        if let existing = store.loadDomain(hubId: profile.hubId, accountId: profile.accountId) {
            self.state = existing
        } else {
            let fresh = HubDomainState(profile: profile)
            try store.saveDomain(fresh)
            self.state = fresh
        }
    }

    public var profile: HubProfile { state.profile }
    public var currentClockOffsetMs: Int64? { clockOffsetMs }

    public func currentServerNowMs() -> Int64 {
        nowMs() + (clockOffsetMs ?? 0)
    }

    // MARK: - 1. Health Handshake & Clock Calibration

    @discardableResult
    public func probe() async throws -> HubServerInfo {
        let startMs = nowMs()
        let query = [URLQueryItem(name: "clientVersion", value: clientVersion)]
        let json = try await rawRequest(
            path: "health",
            method: "GET",
            queryItems: query,
            bearer: nil,
            body: nil,
            idempotencyKey: nil,
            extraHeaders: ["X-Client-Version": clientVersion],
            isRefreshEndpoint: false,
            isPairingEndpoint: false,
            isAttachmentEndpoint: false,
            maxResponseBytes: HubProtocolConstants.maxPayloadBytes,
            scopedConversationId: nil
        )
        let endMs = nowMs()

        let protocolVersion = json["protocolVersion"] as? String
        let serverHubId = json["hubId"] as? String
        let minClientVersion = json["minClientVersion"] as? String

        guard protocolVersion == HubProtocolConstants.protocolVersion else {
            let reason = "Protocol \(protocolVersion ?? "unknown") != \(HubProtocolConstants.protocolVersion)"
            try persistBlockedState(blocked: true, reason: reason)
            throw HubClientError.incompatibleProtocol(
                actual: protocolVersion,
                expected: HubProtocolConstants.protocolVersion
            )
        }

        guard serverHubId == state.profile.hubId else {
            let reason = "Hub ID mismatch (\(serverHubId ?? "unknown"))"
            try persistBlockedState(blocked: true, reason: reason)
            throw HubClientError.hubIdentityMismatch(expected: state.profile.hubId, actual: serverHubId)
        }

        guard let minVerString = minClientVersion,
              let minVer = HubSemVer(parsing: minVerString),
              let myVer = HubSemVer(parsing: clientVersion),
              minVer <= myVer
        else {
            let minimum = minClientVersion ?? "unknown"
            let reason = "Client \(clientVersion) below Hub minimum \(minimum)"
            try persistBlockedState(blocked: true, reason: reason)
            throw HubClientError.clientVersionUnsupported(client: clientVersion, minimum: minimum)
        }

        guard let serverTimeMs = int64Value(json["serverTimeMs"]) else {
            throw HubClientError.malformedResponse("Missing serverTimeMs in /health")
        }

        let offsetFromStart = serverTimeMs - startMs
        let offsetFromEnd = serverTimeMs - endMs
        let limit = HubProtocolConstants.maxClockSkewMs
        guard (-limit...limit).contains(offsetFromStart), (-limit...limit).contains(offsetFromEnd) else {
            throw HubClientError.clockSkewExceeded(offsetMs: offsetFromStart)
        }
        clockOffsetMs = offsetFromStart

        let capabilities = (json["capabilities"] as? [Any])?.compactMap { $0 as? String } ?? []
        let authObj = json["auth"] as? [String: Any]
        let selfReg = (authObj?["selfRegistrationEnabled"] as? Bool)
            ?? (json["selfRegistrationEnabled"] as? Bool)
            ?? false
        let regPolicy = HubRegistrationPolicy(
            wireValue: (authObj?["registrationPolicy"] as? String)
                ?? (json["registrationPolicy"] as? String)
        )
        let oauthProviders = HubOAuthProvider.normalizeList(
            authObj?["oauthProviders"] ?? json["oauthProviders"]
        )
        let publicOrigin = (json["publicOrigin"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let info = HubServerInfo(
            runtime: json["runtime"] as? String,
            hubId: state.profile.hubId,
            hubVersion: json["hubVersion"] as? String,
            buildCommit: json["buildCommit"] as? String,
            builtAt: json["builtAt"] as? String,
            protocolVersion: HubProtocolConstants.protocolVersion,
            minClientVersion: minVerString,
            capabilities: capabilities,
            wsPath: (json["wsPath"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "/api/hub/v1/ws",
            serverTimeMs: serverTimeMs,
            publicOrigin: publicOrigin,
            selfRegistrationEnabled: selfReg,
            registrationPolicy: regPolicy == .unknown ? .inviteOnly : regPolicy,
            oauthProviders: oauthProviders
        )

        var next = state
        next.serverInfo = info
        next.blocked = false
        next.blockReason = nil
        try persist(next)
        return info
    }

    // MARK: - 2A. Account Auth Discovery, Password/Invite Login, Forced Password Change & OAuth Exchange

    private struct AuthHealthProbeResult: Sendable {
        let serverInfo: HubServerInfo
        let healthMethods: HubAuthMethodsInfo
        let clockOffsetMs: Int64
    }

    private static func probeHealthForAuth(
        baseURL: URL,
        allowLoopbackHttp: Bool,
        expectedHubId: String?,
        clientVersion: String,
        session: URLSession,
        nowMs: @escaping @Sendable () -> Int64
    ) async throws -> AuthHealthProbeResult {
        let startMs = nowMs()
        let healthJson = try await unauthenticatedRequest(
            baseURL: baseURL,
            allowLoopbackHttp: allowLoopbackHttp,
            path: "health",
            method: "GET",
            queryItems: [URLQueryItem(name: "clientVersion", value: clientVersion)],
            body: nil,
            extraHeaders: ["X-Client-Version": clientVersion],
            session: session,
            serverNowMs: startMs
        )
        let endMs = nowMs()

        let protocolVersion = healthJson["protocolVersion"] as? String
        guard protocolVersion == HubProtocolConstants.protocolVersion else {
            throw HubClientError.incompatibleProtocol(
                actual: protocolVersion,
                expected: HubProtocolConstants.protocolVersion
            )
        }
        guard let serverHubId = healthJson["hubId"] as? String,
              HubProfile.isValidIdentifier(serverHubId)
        else {
            throw HubClientError.malformedResponse("Missing or invalid hubId in /health")
        }
        if let expectedHubId, serverHubId != expectedHubId {
            throw HubClientError.hubIdentityMismatch(expected: expectedHubId, actual: serverHubId)
        }
        let minVerString = (healthJson["minClientVersion"] as? String) ?? "unknown"
        guard let minVer = HubSemVer(parsing: minVerString),
              let myVer = HubSemVer(parsing: clientVersion),
              minVer <= myVer
        else {
            throw HubClientError.clientVersionUnsupported(client: clientVersion, minimum: minVerString)
        }
        guard let serverTimeMs = staticInt64Value(healthJson["serverTimeMs"]) else {
            throw HubClientError.malformedResponse("Missing serverTimeMs in /health")
        }
        let offsetFromStart = serverTimeMs - startMs
        let offsetFromEnd = serverTimeMs - endMs
        let limit = HubProtocolConstants.maxClockSkewMs
        guard (-limit...limit).contains(offsetFromStart), (-limit...limit).contains(offsetFromEnd) else {
            throw HubClientError.clockSkewExceeded(offsetMs: offsetFromStart)
        }

        let healthAuthObj = healthJson["auth"] as? [String: Any]
        let healthSelfReg = (healthAuthObj?["selfRegistrationEnabled"] as? Bool)
            ?? (healthJson["selfRegistrationEnabled"] as? Bool)
            ?? false
        let healthPolicyRaw = HubRegistrationPolicy(
            wireValue: (healthAuthObj?["registrationPolicy"] as? String)
                ?? (healthJson["registrationPolicy"] as? String)
        )
        let healthPolicy: HubRegistrationPolicy = healthPolicyRaw == .unknown ? .inviteOnly : healthPolicyRaw
        let healthOAuth = HubOAuthProvider.normalizeList(
            healthAuthObj?["oauthProviders"] ?? healthJson["oauthProviders"]
        )
        let healthMethods = HubAuthMethodsInfo(
            passwordEnabled: true,
            selfRegistrationEnabled: healthSelfReg,
            registrationPolicy: healthPolicy,
            oauthProviders: healthOAuth,
            source: "health_fallback"
        )
        let capabilities = (healthJson["capabilities"] as? [Any])?.compactMap { $0 as? String } ?? []
        let publicOrigin = (healthJson["publicOrigin"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let serverInfo = HubServerInfo(
            runtime: healthJson["runtime"] as? String,
            hubId: serverHubId,
            hubVersion: healthJson["hubVersion"] as? String,
            buildCommit: healthJson["buildCommit"] as? String,
            builtAt: healthJson["builtAt"] as? String,
            protocolVersion: HubProtocolConstants.protocolVersion,
            minClientVersion: minVerString,
            capabilities: capabilities,
            wsPath: (healthJson["wsPath"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "/api/hub/v1/ws",
            serverTimeMs: serverTimeMs,
            publicOrigin: publicOrigin,
            selfRegistrationEnabled: healthMethods.selfRegistrationEnabled,
            registrationPolicy: healthMethods.registrationPolicy,
            oauthProviders: healthMethods.oauthProviders
        )
        return AuthHealthProbeResult(
            serverInfo: serverInfo,
            healthMethods: healthMethods,
            clockOffsetMs: offsetFromStart
        )
    }

    /// Discovers Hub identity, protocol compatibility, clock offset, and auth methods (`/health` + `/auth/methods`)
    /// BEFORE a local `(hubId, accountId)` domain exists so users can sign in with only Hub URL + credentials.
    public static func discoverServer(
        endpointUrl: String,
        allowLoopbackHttp: Bool = false,
        session: URLSession? = nil,
        clientVersion: String = HubProtocolConstants.clientVersion,
        nowMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
    ) async throws -> HubDiscoveredServer {
        let baseURL = try HubTransportSecurity.validateEndpointURL(endpointUrl, allowLoopback: allowLoopbackHttp)
        let activeSession = session ?? HubTransportSecurity.makeSecureSession()

        let probed = try await probeHealthForAuth(
            baseURL: baseURL,
            allowLoopbackHttp: allowLoopbackHttp,
            expectedHubId: nil,
            clientVersion: clientVersion,
            session: activeSession,
            nowMs: nowMs
        )

        var resolvedMethods = probed.healthMethods
        do {
            let methodsJson = try await unauthenticatedRequest(
                baseURL: baseURL,
                allowLoopbackHttp: allowLoopbackHttp,
                path: "auth/methods",
                method: "GET",
                queryItems: [],
                body: nil,
                extraHeaders: ["X-Client-Version": clientVersion],
                session: activeSession,
                serverNowMs: nowMs() + probed.clockOffsetMs
            )
            resolvedMethods = parseAuthMethods(from: methodsJson, fallback: resolvedMethods)
        } catch let error as HubClientError {
            // Older Hub baselines without `/auth/methods` fall back safely to `/health` auth block.
            if case .httpRejected(let status, _, _) = error, status == 404 || status == 405 || status == 501 {
                // Keep health fallback.
            } else {
                throw error
            }
        }

        let serverInfo = HubServerInfo(
            runtime: probed.serverInfo.runtime,
            hubId: probed.serverInfo.hubId,
            hubVersion: probed.serverInfo.hubVersion,
            buildCommit: probed.serverInfo.buildCommit,
            builtAt: probed.serverInfo.builtAt,
            protocolVersion: probed.serverInfo.protocolVersion,
            minClientVersion: probed.serverInfo.minClientVersion,
            capabilities: probed.serverInfo.capabilities,
            wsPath: probed.serverInfo.wsPath,
            serverTimeMs: probed.serverInfo.serverTimeMs,
            publicOrigin: probed.serverInfo.publicOrigin,
            selfRegistrationEnabled: resolvedMethods.selfRegistrationEnabled,
            registrationPolicy: resolvedMethods.registrationPolicy,
            oauthProviders: resolvedMethods.oauthProviders
        )

        return HubDiscoveredServer(
            endpointUrl: endpointUrl.trimmingCharacters(in: .whitespacesAndNewlines),
            allowLoopbackHttp: allowLoopbackHttp,
            serverInfo: serverInfo,
            authMethods: resolvedMethods,
            clockOffsetMs: probed.clockOffsetMs
        )
    }

    /// Previews and validates an admin invite token via `GET /api/hub/v1/auth/invites/:token`.
    /// Maps `INVITE_INVALID`, `INVITE_EXPIRED`, `INVITE_EXHAUSTED`, `INVITE_REVOKED`, and `RATE_LIMITED`
    /// into structured restricted errors before launching password registration or OAuth browser sessions.
    @discardableResult
    public static func previewInvite(
        discovered: HubDiscoveredServer,
        inviteToken: String,
        session: URLSession? = nil,
        clientVersion: String = HubProtocolConstants.clientVersion,
        nowMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
    ) async throws -> HubInvitePreview {
        let cleanInvite = inviteToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanInvite.isEmpty,
              cleanInvite != ".",
              cleanInvite != "..",
              !cleanInvite.contains("/"),
              !cleanInvite.contains("\\"),
              !cleanInvite.contains("?"),
              !cleanInvite.contains("#"),
              !cleanInvite.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F })
        else {
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(rawCode: "INVITE_INVALID")
            )
        }
        let baseURL = try HubTransportSecurity.validateEndpointURL(
            discovered.endpointUrl,
            allowLoopback: discovered.allowLoopbackHttp
        )
        let activeSession = session ?? HubTransportSecurity.makeSecureSession()

        let response = try await unauthenticatedRequest(
            baseURL: baseURL,
            allowLoopbackHttp: discovered.allowLoopbackHttp,
            path: "auth/invites/\(cleanInvite)",
            method: "GET",
            queryItems: [],
            body: nil,
            extraHeaders: ["X-Client-Version": clientVersion],
            session: activeSession,
            serverNowMs: nowMs() + discovered.clockOffsetMs
        )

        let valid = (response["valid"] as? Bool) ?? true
        let status = (response["status"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "valid"
        if !valid {
            let normalizedStatus = status.lowercased()
            let mappedRawCode: String
            switch normalizedStatus {
            case "expired", "invite_expired":
                mappedRawCode = "INVITE_EXPIRED"
            case "exhausted", "invite_exhausted":
                mappedRawCode = "INVITE_EXHAUSTED"
            case "revoked", "invite_revoked":
                mappedRawCode = "INVITE_REVOKED"
            default:
                mappedRawCode = (response["code"] as? String) ?? "INVITE_INVALID"
            }
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(rawCode: mappedRawCode)
            )
        }

        return HubInvitePreview(
            valid: true,
            status: status,
            role: HubUserRole(wireValue: response["role"] as? String),
            uses: staticIntValue(response["uses"]) ?? 0,
            maxUses: staticIntValue(response["maxUses"]) ?? 1,
            expiresAtMs: staticInt64Value(response["expiresAtMs"]),
            oauthProviders: HubOAuthProvider.normalizeList(response["oauthProviders"])
        )
    }

    /// Signs in with email or legacy username + password against a discovered Hub and automatically
    /// creates/binds the server-authoritative `(hubId, accountId)` Keychain domain.
    @discardableResult
    public static func loginWithPassword(
        discovered: HubDiscoveredServer,
        identifier: String,
        password: String,
        deviceName: String = "BotArk iOS",
        displayName: String? = nil,
        tenantId: String? = nil,
        includeAttachmentRead: Bool = false,
        store: HubDomainStore,
        session: URLSession? = nil,
        clientVersion: String = HubProtocolConstants.clientVersion,
        nowMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
    ) async throws -> HubLoginResult {
        let cleanId = identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty, !password.isEmpty else {
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(rawCode: "INVALID_CREDENTIALS")
            )
        }
        let baseURL = try HubTransportSecurity.validateEndpointURL(
            discovered.endpointUrl,
            allowLoopback: discovered.allowLoopbackHttp
        )
        let activeSession = session ?? HubTransportSecurity.makeSecureSession()
        var requestedScopes = HubProtocolConstants.interactiveAuthScopes
        if includeAttachmentRead {
            requestedScopes.append(HubProtocolConstants.attachmentReadScope)
        }

        var payload: [String: Any] = [
            "username": cleanId,
            "identifier": cleanId,
            "password": password,
            "deviceName": deviceName,
            "platform": "ios",
            "requestedScopes": requestedScopes
        ]
        if let tenantId, !tenantId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["tenantId"] = tenantId.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        let requestServerNow = nowMs() + discovered.clockOffsetMs
        let response = try await unauthenticatedRequest(
            baseURL: baseURL,
            allowLoopbackHttp: discovered.allowLoopbackHttp,
            path: "auth/login",
            method: "POST",
            queryItems: [],
            body: payload,
            extraHeaders: ["X-Client-Version": clientVersion],
            session: activeSession,
            serverNowMs: requestServerNow
        )
        let responseServerNow = nowMs() + discovered.clockOffsetMs

        return try persistAuthenticatedLogin(
            response: response,
            expectedHubId: discovered.serverInfo.hubId,
            endpointUrl: discovered.endpointUrl,
            allowLoopbackHttp: discovered.allowLoopbackHttp,
            serverInfo: discovered.serverInfo,
            displayNameOverride: displayName,
            fallbackScopes: requestedScopes,
            store: store,
            serverNowMs: responseServerNow
        )
    }

    /// Activates a new account using a mandatory admin `inviteToken`.
    /// Security invariant: NEVER transmits client-supplied `accountId`, `userId`, `tenantId`, or `role`.
    @discardableResult
    public static func registerWithInvite(
        discovered: HubDiscoveredServer,
        inviteToken: String,
        email: String?,
        username: String?,
        password: String,
        displayName: String? = nil,
        deviceName: String = "BotArk iOS",
        includeAttachmentRead: Bool = false,
        store: HubDomainStore,
        session: URLSession? = nil,
        clientVersion: String = HubProtocolConstants.clientVersion,
        nowMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
    ) async throws -> HubInviteRegisterResult {
        let cleanInvite = inviteToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanInvite.isEmpty else {
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(rawCode: "INVITATION_REQUIRED")
            )
        }
        let baseURL = try HubTransportSecurity.validateEndpointURL(
            discovered.endpointUrl,
            allowLoopback: discovered.allowLoopbackHttp
        )
        let activeSession = session ?? HubTransportSecurity.makeSecureSession()
        var requestedScopes = HubProtocolConstants.interactiveAuthScopes
        if includeAttachmentRead {
            requestedScopes.append(HubProtocolConstants.attachmentReadScope)
        }

        var payload: [String: Any] = [
            "inviteToken": cleanInvite,
            "password": password,
            "deviceName": deviceName,
            "platform": "ios",
            "requestedScopes": requestedScopes
        ]
        if let email = email?.trimmingCharacters(in: .whitespacesAndNewlines), !email.isEmpty {
            payload["email"] = email
        }
        if let username = username?.trimmingCharacters(in: .whitespacesAndNewlines), !username.isEmpty {
            payload["username"] = username
        }
        if let displayName = displayName?.trimmingCharacters(in: .whitespacesAndNewlines), !displayName.isEmpty {
            payload["displayName"] = displayName
        }

        let requestServerNow = nowMs() + discovered.clockOffsetMs
        let response = try await unauthenticatedRequest(
            baseURL: baseURL,
            allowLoopbackHttp: discovered.allowLoopbackHttp,
            path: "auth/register",
            method: "POST",
            queryItems: [],
            body: payload,
            extraHeaders: ["X-Client-Version": clientVersion],
            session: activeSession,
            serverNowMs: requestServerNow
        )

        // If backend issued device session directly in register response, bind domain immediately.
        if response["device"] is [String: Any],
           response["accessToken"] is String,
           response["refreshToken"] is String
        {
            let responseServerNow = nowMs() + discovered.clockOffsetMs
            let loginResult = try persistAuthenticatedLogin(
                response: response,
                expectedHubId: discovered.serverInfo.hubId,
                endpointUrl: discovered.endpointUrl,
                allowLoopbackHttp: discovered.allowLoopbackHttp,
                serverInfo: discovered.serverInfo,
                displayNameOverride: nil,
                fallbackScopes: requestedScopes,
                store: store,
                serverNowMs: responseServerNow
            )
            return HubInviteRegisterResult(
                user: loginResult.user,
                grant: loginResult.grant,
                profile: loginResult.profile
            )
        }

        guard let userObj = response["user"] as? [String: Any],
              let user = HubUserView.parse(from: userObj)
        else {
            throw HubClientError.malformedResponse("Missing user object in /auth/register response")
        }
        return HubInviteRegisterResult(user: user, grant: nil, profile: nil)
    }

    /// Exchanges a 60-second single-use `exchange_code` + PKCE `app_code_verifier` for a device session
    /// via `POST /api/hub/v1/auth/oauth/exchange` and auto-binds the server `(hubId, accountId)` domain.
    @discardableResult
    public static func exchangeOAuthCode(
        verification: HubOAuthCallbackVerification,
        serverInfo: HubServerInfo? = nil,
        deviceName: String = "BotArk iOS",
        displayName: String? = nil,
        includeAttachmentRead: Bool = false,
        store: HubDomainStore,
        session: URLSession? = nil,
        clientVersion: String = HubProtocolConstants.clientVersion,
        nowMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
    ) async throws -> HubLoginResult {
        let pending = verification.pendingSession
        let baseURL = try HubTransportSecurity.validateEndpointURL(
            pending.endpointUrl,
            allowLoopback: pending.allowLoopbackHttp
        )
        let activeSession = session ?? HubTransportSecurity.makeSecureSession()
        var requestedScopes = HubProtocolConstants.interactiveAuthScopes
        if includeAttachmentRead {
            requestedScopes.append(HubProtocolConstants.attachmentReadScope)
        }

        let resolvedClockOffsetMs: Int64
        var resolvedServerInfo = serverInfo
        let skewLimit = HubProtocolConstants.maxClockSkewMs
        if let pendingOffset = pending.clockOffsetMs, (-skewLimit...skewLimit).contains(pendingOffset) {
            resolvedClockOffsetMs = pendingOffset
        } else {
            let probed = try await probeHealthForAuth(
                baseURL: baseURL,
                allowLoopbackHttp: pending.allowLoopbackHttp,
                expectedHubId: pending.hubId,
                clientVersion: clientVersion,
                session: activeSession,
                nowMs: nowMs
            )
            resolvedClockOffsetMs = probed.clockOffsetMs
            if resolvedServerInfo == nil {
                resolvedServerInfo = probed.serverInfo
            }
        }

        let payload: [String: Any] = [
            "provider": pending.provider.rawValue,
            "exchangeCode": verification.exchangeCode,
            "appCodeVerifier": pending.appCodeVerifier,
            "appState": pending.appState,
            "deviceName": deviceName,
            "platform": "ios",
            "requestedScopes": requestedScopes
        ]

        let requestServerNow = nowMs() + resolvedClockOffsetMs
        let response = try await unauthenticatedRequest(
            baseURL: baseURL,
            allowLoopbackHttp: pending.allowLoopbackHttp,
            path: "auth/oauth/exchange",
            method: "POST",
            queryItems: [],
            body: payload,
            extraHeaders: ["X-Client-Version": clientVersion],
            session: activeSession,
            serverNowMs: requestServerNow
        )
        let responseServerNow = nowMs() + resolvedClockOffsetMs

        return try persistAuthenticatedLogin(
            response: response,
            expectedHubId: pending.hubId,
            endpointUrl: pending.endpointUrl,
            allowLoopbackHttp: pending.allowLoopbackHttp,
            serverInfo: resolvedServerInfo,
            displayNameOverride: displayName,
            fallbackScopes: requestedScopes,
            store: store,
            serverNowMs: responseServerNow
        )
    }

    @discardableResult
    public func fetchAuthMethods() async throws -> HubAuthMethodsInfo {
        let info = try await probe()
        let fallback = HubAuthMethodsInfo(
            passwordEnabled: true,
            selfRegistrationEnabled: info.selfRegistrationEnabled,
            registrationPolicy: info.registrationPolicy,
            oauthProviders: info.oauthProviders,
            source: "health_fallback"
        )
        do {
            let json = try await rawRequest(
                path: "auth/methods",
                method: "GET",
                queryItems: [],
                bearer: nil,
                body: nil,
                idempotencyKey: nil,
                extraHeaders: ["X-Client-Version": clientVersion],
                isRefreshEndpoint: false,
                isPairingEndpoint: false,
                isAttachmentEndpoint: false,
                maxResponseBytes: HubProtocolConstants.maxPayloadBytes,
                scopedConversationId: nil
            )
            return Self.parseAuthMethods(from: json, fallback: fallback)
        } catch let error as HubClientError {
            if case .httpRejected(let status, _, _) = error, status == 404 || status == 405 || status == 501 {
                return fallback
            }
            throw error
        }
    }

    @discardableResult
    public func loginWithPassword(
        identifier: String,
        password: String,
        deviceName: String = "BotArk iOS",
        tenantId: String? = nil,
        includeAttachmentRead: Bool = false
    ) async throws -> HubLoginResult {
        let cleanId = identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty, !password.isEmpty else {
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(rawCode: "INVALID_CREDENTIALS")
            )
        }
        _ = try await probe()
        if state.blocked {
            throw HubClientError.hubBlocked(state.blockReason ?? "Incompatible Hub")
        }

        var requestedScopes = HubProtocolConstants.interactiveAuthScopes
        if includeAttachmentRead {
            requestedScopes.append(HubProtocolConstants.attachmentReadScope)
        }
        var payload: [String: Any] = [
            "username": cleanId,
            "identifier": cleanId,
            "password": password,
            "deviceName": deviceName,
            "platform": "ios",
            "requestedScopes": requestedScopes
        ]
        if let tenantId, !tenantId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["tenantId"] = tenantId.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        let response = try await rawRequest(
            path: "auth/login",
            method: "POST",
            queryItems: [],
            bearer: nil,
            body: payload,
            idempotencyKey: nil,
            extraHeaders: [:],
            isRefreshEndpoint: false,
            isPairingEndpoint: false,
            isAttachmentEndpoint: false,
            maxResponseBytes: HubProtocolConstants.maxPayloadBytes,
            scopedConversationId: nil
        )
        let grant = try acceptGrant(from: response, previous: nil, fallbackScopes: requestedScopes)
        let userObj = response["user"] as? [String: Any]
        let parsedUser = userObj.flatMap { HubUserView.parse(from: $0, fallbackAccountId: state.profile.accountId) }
        let topMustChange = (response["mustChangePassword"] as? Bool) ?? false
        var user = parsedUser ?? HubUserView(
            userId: cleanId,
            username: cleanId,
            displayName: cleanId,
            tenantId: "default",
            accountId: state.profile.accountId,
            role: .member,
            status: .active,
            mustChangePassword: topMustChange
        )
        if topMustChange {
            user.mustChangePassword = true
        }
        var next = state
        next.currentUser = user
        next.authRestriction = nil
        try persist(next)
        return HubLoginResult(
            profile: next.profile,
            user: user,
            grant: grant,
            mustChangePassword: user.mustChangePassword
        )
    }

    @discardableResult
    public func fetchAuthMe() async throws -> HubUserView {
        let startDomainEpoch = domainEpoch
        let response = try await authorizedRequest(
            path: "auth/me",
            method: "GET",
            queryItems: [],
            body: nil,
            idempotencyKey: nil,
            scopedConversationId: nil
        )
        try ensureNotRevoked(domainEpoch: startDomainEpoch)
        try checkResponseOwnership(response)

        guard let userObj = response["user"] as? [String: Any],
              var user = HubUserView.parse(from: userObj, fallbackAccountId: state.profile.accountId)
        else {
            throw HubClientError.malformedResponse("Missing user object in /auth/me response")
        }
        if (response["mustChangePassword"] as? Bool) == true {
            user.mustChangePassword = true
        }
        if user.isDisabled {
            let descriptor = HubAuthErrorDescriptor.describe(rawCode: "USER_DISABLED")
            invalidateCurrentDomainCredentials(restriction: descriptor)
            throw HubClientError.authRestricted(descriptor)
        }
        var next = state
        next.currentUser = user
        next.authRestriction = nil
        try persist(next)
        return user
    }

    public func logout() async {
        if state.grant != nil {
            _ = try? await authorizedRequest(
                path: "auth/logout",
                method: "POST",
                queryItems: [],
                body: [:],
                idempotencyKey: nil,
                scopedConversationId: nil
            )
        }
        invalidateCurrentDomainCredentials(restriction: nil)
    }

    @discardableResult
    public func changePassword(
        currentPassword: String,
        newPassword: String
    ) async throws -> HubPasswordChangeResult {
        guard !currentPassword.isEmpty, !newPassword.isEmpty else {
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(rawCode: "INVALID_CREDENTIALS", rawMessage: "当前密码和新密码均不能为空")
            )
        }
        guard var grant = state.grant else {
            throw HubClientError.notAuthenticated
        }

        // Calibrate clock offset before sending the mutating password-change request so
        // `X-Hub-Timestamp` lands inside Rust Hub's ±60s replay window even on a fresh client
        // created right after `MUST_CHANGE_PASSWORD` login.
        if clockOffsetMs == nil {
            _ = try await probe()
        }
        if state.blocked {
            throw HubClientError.hubBlocked(state.blockReason ?? "Incompatible Hub")
        }

        // Only refresh preemptively when NOT in MUST_CHANGE_PASSWORD gate and the access token is near expiry.
        // Rust Hub's `/sessions/refresh` rejects `must_change_password` sessions with 403 MUST_CHANGE_PASSWORD,
        // and wrong `currentPassword` returns 401 UNAUTHORIZED — NEVER enter an automatic 401 -> refresh -> retry loop.
        if !state.isLockedForPasswordChange,
           grant.accessExpiresAtMs <= currentServerNowMs() + HubProtocolConstants.refreshLeewayMs
        {
            grant = try await refreshSession()
        }

        let response: [String: Any]
        do {
            response = try await rawRequest(
                path: "auth/password/change",
                method: "POST",
                queryItems: [],
                bearer: grant.accessToken,
                body: [
                    "currentPassword": currentPassword,
                    "newPassword": newPassword
                ],
                idempotencyKey: nil,
                extraHeaders: [:],
                isRefreshEndpoint: false,
                isPairingEndpoint: false,
                isAttachmentEndpoint: false,
                maxResponseBytes: HubProtocolConstants.maxPayloadBytes,
                scopedConversationId: nil
            )
        } catch HubClientError.unauthorized {
            // Only generic 401 UNAUTHORIZED (wrong currentPassword) maps to INVALID_CREDENTIALS;
            // `REPLAY_DETECTED`, `TOKEN_EXPIRED`, `USER_DISABLED`, and `DEVICE_REVOKED` propagate distinctly.
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(
                    rawCode: "INVALID_CREDENTIALS",
                    rawMessage: "当前密码不正确，请核对后重试"
                )
            )
        }

        var newGrant: HubGrant?
        if response["device"] is [String: Any],
           response["accessToken"] is String,
           response["refreshToken"] is String
        {
            newGrant = try acceptGrant(
                from: response,
                previous: state.grant,
                fallbackScopes: state.grant?.grantedScopes ?? HubProtocolConstants.interactiveAuthScopes
            )
        }

        let requiresRelogin = (response["requiresRelogin"] as? Bool)
            ?? (response["reloginRequired"] as? Bool)
            ?? (newGrant == nil && (response["sessionRevoked"] as? Bool == true))

        var next = state
        if var user = next.currentUser {
            user.mustChangePassword = false
            next.currentUser = user
        }
        next.authRestriction = nil
        try persist(next)

        if requiresRelogin {
            invalidateCurrentDomainCredentials(restriction: nil)
        }

        return HubPasswordChangeResult(ok: true, requiresRelogin: requiresRelogin, grant: newGrant)
    }

    @discardableResult
    public func issueSelfPairingChallenge(
        allowedScopes: [String]? = nil
    ) async throws -> HubSelfPairingChallenge {
        var body: [String: Any] = [:]
        if let allowedScopes, !allowedScopes.isEmpty {
            body["allowedScopes"] = allowedScopes
        }
        let response = try await authorizedRequest(
            path: "auth/pairing/challenges",
            method: "POST",
            queryItems: [],
            body: body,
            idempotencyKey: nil,
            scopedConversationId: nil
        )
        // Rust Hub (`server.rs`) returns `{ "ok": true, "challenge": { "pairingToken", "expiresAtMs", "allowedScopes" } }`.
        // Prefer the nested `challenge` object and fall back to top-level fields for backward compatibility.
        let challengeObj = response["challenge"] as? [String: Any]
        let token = (challengeObj?["pairingToken"] as? String)
            ?? (challengeObj?["token"] as? String)
            ?? (response["pairingToken"] as? String)
            ?? (response["token"] as? String)
        guard let token, !token.isEmpty else {
            throw HubClientError.malformedResponse("Missing pairingToken in /auth/pairing/challenges response")
        }
        let scopes = (challengeObj?["allowedScopes"] as? [Any])?.compactMap { $0 as? String }
            ?? (response["allowedScopes"] as? [Any])?.compactMap { $0 as? String }
            ?? allowedScopes
            ?? HubProtocolConstants.minimalPairingScopes
        let expiresAtMs = int64Value(challengeObj?["expiresAtMs"])
            ?? int64Value(response["expiresAtMs"])
        let pairingUri = (challengeObj?["pairingUri"] as? String)
            ?? (response["pairingUri"] as? String)
        return HubSelfPairingChallenge(
            pairingToken: token,
            expiresAtMs: expiresAtMs,
            allowedScopes: scopes,
            pairingUri: pairingUri
        )
    }

    private static func parseAuthMethods(
        from json: [String: Any],
        fallback: HubAuthMethodsInfo
    ) -> HubAuthMethodsInfo {
        let authObj = (json["auth"] as? [String: Any]) ?? json
        let passwordEnabled = (authObj["passwordEnabled"] as? Bool) ?? fallback.passwordEnabled
        let selfReg = (authObj["selfRegistrationEnabled"] as? Bool) ?? fallback.selfRegistrationEnabled
        let parsedPolicy = HubRegistrationPolicy(wireValue: authObj["registrationPolicy"] as? String)
        let policy = parsedPolicy == .unknown ? fallback.registrationPolicy : parsedPolicy
        let providers = authObj["oauthProviders"] != nil
            ? HubOAuthProvider.normalizeList(authObj["oauthProviders"])
            : fallback.oauthProviders
        return HubAuthMethodsInfo(
            passwordEnabled: passwordEnabled,
            selfRegistrationEnabled: selfReg,
            registrationPolicy: policy,
            oauthProviders: providers,
            source: "auth_methods"
        )
    }

    private static func unauthenticatedRequest(
        baseURL: URL,
        allowLoopbackHttp: Bool,
        path: String,
        method: String,
        queryItems: [URLQueryItem],
        body: [String: Any]?,
        extraHeaders: [String: String],
        session: URLSession,
        serverNowMs: Int64
    ) async throws -> [String: Any] {
        var url = baseURL.appendingPathComponent("api/hub/v1")
        for segment in path.split(separator: "/") {
            url.appendPathComponent(String(segment))
        }
        if !queryItems.isEmpty {
            guard var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
                throw HubClientError.unsafeEndpoint("Failed to construct URL components")
            }
            comps.queryItems = queryItems
            guard let built = comps.url else {
                throw HubClientError.unsafeEndpoint("Failed to construct query URL")
            }
            url = built
        }
        _ = try HubTransportSecurity.validateRequestURL(url, allowLoopback: allowLoopbackHttp)

        var request = URLRequest(url: url)
        let upperMethod = method.uppercased()
        request.httpMethod = upperMethod
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        for (k, v) in extraHeaders {
            request.setValue(v, forHTTPHeaderField: k)
        }
        if upperMethod != "GET" && upperMethod != "HEAD" {
            request.setValue(String(serverNowMs), forHTTPHeaderField: "X-Hub-Timestamp")
            request.setValue(UUID().uuidString, forHTTPHeaderField: "X-Hub-Nonce")
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body, options: [])
        }

        let (data, response) = try await session.data(for: request)
        guard data.count <= HubProtocolConstants.maxPayloadBytes else {
            throw HubClientError.payloadTooLarge
        }
        guard let http = response as? HTTPURLResponse else {
            throw HubClientError.malformedResponse("Non-HTTP response")
        }
        let parsed = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any]
        let nestedError = parsed?["error"] as? [String: Any]
        let code = (parsed?["code"] as? String) ?? (nestedError?["code"] as? String)
        let message = (parsed?["message"] as? String)
            ?? (nestedError?["message"] as? String)
            ?? (parsed?["error"] as? String)

        if let mapped = mapStructuredAuthError(status: http.statusCode, rawCode: code, rawMessage: message) {
            throw HubClientError.authRestricted(mapped)
        }

        guard let parsed else {
            throw HubClientError.httpRejected(status: http.statusCode, code: nil, message: "Non-JSON response")
        }
        guard (200...299).contains(http.statusCode), (parsed["ok"] as? Bool) == true else {
            throw HubClientError.httpRejected(status: http.statusCode, code: code, message: message)
        }
        return parsed
    }

    private static func persistAuthenticatedLogin(
        response: [String: Any],
        expectedHubId: String,
        endpointUrl: String,
        allowLoopbackHttp: Bool,
        serverInfo: HubServerInfo?,
        displayNameOverride: String?,
        fallbackScopes: [String],
        store: HubDomainStore,
        serverNowMs: Int64
    ) throws -> HubLoginResult {
        if let rawHubId = response["hubId"] as? String, rawHubId != expectedHubId {
            throw HubClientError.hubIdentityMismatch(expected: expectedHubId, actual: rawHubId)
        }
        guard let device = response["device"] as? [String: Any],
              let accountId = device["accountId"] as? String,
              HubProfile.isValidIdentifier(accountId),
              let deviceId = device["deviceId"] as? String, !deviceId.isEmpty,
              let fingerprint = device["deviceKeyFingerprint"] as? String, !fingerprint.isEmpty,
              let accessToken = response["accessToken"] as? String, !accessToken.isEmpty,
              let refreshToken = response["refreshToken"] as? String, !refreshToken.isEmpty,
              let expiresAtMs = staticInt64Value(device["accessExpiresAtMs"]),
              let issuedAtMs = staticInt64Value(device["createdAtMs"]) ?? staticInt64Value(device["lastSeenAtMs"])
        else {
            throw HubClientError.invalidGrant(reason: "Missing required credential fields in auth response")
        }

        let maxTtl = HubProtocolConstants.maxAccessTokenTtlMs
        let ttlFromIssued = expiresAtMs - issuedAtMs
        let ttlFromNow = expiresAtMs - serverNowMs
        guard (1...maxTtl).contains(ttlFromIssued), (1...maxTtl).contains(ttlFromNow) else {
            throw HubClientError.invalidGrant(reason: "Token TTL outside allowed 1...\(maxTtl)ms window")
        }

        let scopes = (device["scopes"] as? [Any])?.compactMap { $0 as? String } ?? fallbackScopes
        let grant = HubGrant(
            deviceId: deviceId,
            fingerprint: fingerprint,
            accessToken: accessToken,
            refreshToken: refreshToken,
            accessExpiresAtMs: expiresAtMs,
            grantedScopes: scopes
        )

        let userObj = response["user"] as? [String: Any]
        let topMustChange = (response["mustChangePassword"] as? Bool) ?? false
        var user = userObj.flatMap { HubUserView.parse(from: $0, fallbackAccountId: accountId) } ?? HubUserView(
            userId: accountId,
            username: accountId,
            displayName: displayNameOverride ?? accountId,
            tenantId: "default",
            accountId: accountId,
            role: .member,
            status: .active,
            mustChangePassword: topMustChange
        )
        if topMustChange {
            user.mustChangePassword = true
        }
        if user.isDisabled {
            throw HubClientError.authRestricted(HubAuthErrorDescriptor.describe(rawCode: "USER_DISABLED"))
        }

        let resolvedDisplayName: String = {
            if let override = displayNameOverride?.trimmingCharacters(in: .whitespacesAndNewlines), !override.isEmpty {
                return override
            }
            if let host = URLComponents(string: endpointUrl)?.host, !host.isEmpty {
                return "\(user.displayName) · \(host)"
            }
            return user.displayName
        }()

        let existing = store.loadDomain(hubId: expectedHubId, accountId: accountId)
        let profile = existing?.profile ?? HubProfile(
            hubId: expectedHubId,
            accountId: accountId,
            displayName: resolvedDisplayName,
            endpointUrl: endpointUrl,
            allowLoopbackHttp: allowLoopbackHttp
        )
        try profile.validate()

        var next = existing ?? HubDomainState(profile: profile)
        next.grant = grant
        if let serverInfo {
            next.serverInfo = serverInfo
        }
        next.currentUser = user
        next.authRestriction = nil
        next.blocked = false
        next.blockReason = nil
        try store.saveDomain(next)
        store.setActiveDomainKey(profile.domainKey)

        return HubLoginResult(
            profile: profile,
            user: user,
            grant: grant,
            mustChangePassword: user.mustChangePassword
        )
    }

    private static func mapStructuredAuthError(
        status: Int,
        rawCode: String?,
        rawMessage: String?
    ) -> HubAuthErrorDescriptor? {
        guard status >= 400 else { return nil }
        let canonical = HubAuthErrorCode.canonicalize(rawCode: rawCode, status: status)
        switch canonical {
        case .userDisabled,
             .accountPending,
             .mustChangePassword,
             .invitationRequired,
             .accountExistsExplicitLinkRequired,
             .inviteInvalid,
             .inviteExpired,
             .inviteExhausted,
             .inviteRevoked,
             .oauthDisabled,
             .oauthStateInvalid,
             .oauthPkceMismatch,
             .oauthRedirectInvalid,
             .verifiedEmailRequired,
             .registrationClosed,
             .adminRequired,
             .lastAdmin,
             .lastLoginMethod,
             .invalidCredentials,
             .rateLimited:
            return HubAuthErrorDescriptor.describe(rawCode: rawCode, rawMessage: rawMessage, status: status)
        case .deviceRevoked, .unauthorized, .unknown:
            return nil
        }
    }

    private static func staticInt64Value(_ raw: Any?) -> Int64? {
        if let n = raw as? Int64 { return n }
        if let n = raw as? Int { return Int64(n) }
        if let n = raw as? NSNumber { return n.int64Value }
        if let s = raw as? String, let n = Int64(s) { return n }
        return nil
    }

    private static func staticIntValue(_ raw: Any?) -> Int? {
        if let n = raw as? Int { return n }
        if let n = raw as? Int64 { return Int(n) }
        if let n = raw as? NSNumber { return n.intValue }
        if let s = raw as? String, let n = Int(s) { return n }
        return nil
    }

    // MARK: - 2. Pairing (Minimal Scopes + On-Demand attachment:read) & Refresh Rotation

    /// Completes one-time pairing. Requests least-privilege scopes (`sync:read`, `sync:write`) by default;
    /// `attachment:read` is only requested when explicitly opted in (`includeAttachmentRead == true`).
    @discardableResult
    public func pair(
        pairingToken: String,
        deviceName: String = "BotArk iOS",
        includeAttachmentRead: Bool = false
    ) async throws -> HubGrant {
        let token = pairingToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !token.isEmpty else { throw HubClientError.invalidPairing }

        _ = try await probe()
        if state.blocked {
            throw HubClientError.hubBlocked(state.blockReason ?? "Incompatible Hub")
        }

        var requestedScopes = HubProtocolConstants.minimalPairingScopes
        if includeAttachmentRead {
            requestedScopes.append(HubProtocolConstants.attachmentReadScope)
        }

        let payload: [String: Any] = [
            "pairingToken": token,
            "deviceName": deviceName,
            "platform": "ios",
            "requestedScopes": requestedScopes
        ]

        let response = try await rawRequest(
            path: "pairing/complete",
            method: "POST",
            queryItems: [],
            bearer: nil,
            body: payload,
            idempotencyKey: nil,
            extraHeaders: [:],
            isRefreshEndpoint: false,
            isPairingEndpoint: true,
            isAttachmentEndpoint: false,
            maxResponseBytes: HubProtocolConstants.maxPayloadBytes,
            scopedConversationId: nil
        )
        return try acceptGrant(from: response, previous: nil, fallbackScopes: requestedScopes)
    }

    @discardableResult
    public func refreshSession() async throws -> HubGrant {
        guard let previous = state.grant else {
            throw HubClientError.notAuthenticated
        }
        if clockOffsetMs == nil {
            _ = try await probe()
        }
        let body: [String: Any] = [
            "refreshToken": previous.refreshToken,
            "deviceId": previous.deviceId,
            "publicKeyFingerprint": previous.fingerprint
        ]
        let response = try await rawRequest(
            path: "sessions/refresh",
            method: "POST",
            queryItems: [],
            bearer: nil,
            body: body,
            idempotencyKey: nil,
            extraHeaders: [:],
            isRefreshEndpoint: true,
            isPairingEndpoint: false,
            isAttachmentEndpoint: false,
            maxResponseBytes: HubProtocolConstants.maxPayloadBytes,
            scopedConversationId: nil
        )
        return try acceptGrant(from: response, previous: previous, fallbackScopes: previous.grantedScopes)
    }

    /// Checks whether the active grant includes on-demand `attachment:read` authorization.
    public func requireAttachmentReadScope() throws {
        guard let grant = state.grant else { throw HubClientError.notAuthenticated }
        guard grant.hasAttachmentRead else { throw HubClientError.attachmentScopeRequired }
    }

    // MARK: - 3. Workspace Membership Policy (Rust `rev_<uuid>` + Fail-Closed)

    /// Confirms workspace collaboration policy with the Hub.
    /// Separates the client `Idempotency-Key` from the Rust server-generated `revision` (`rev_<uuid>`).
    /// On any field mismatch, fails closed (`appliedRevision = nil`, cross-account auth disabled)
    /// while preserving the active session grant.
    @discardableResult
    public func confirmWorkspaceMembership(
        workspaceId: String?,
        denied: [HubContactAction] = []
    ) async throws -> String {
        if let workspaceId, !HubProfile.isValidWorkspaceId(workspaceId) {
            throw HubClientError.invalidProfile("Invalid workspaceId")
        }

        let normalizedDenied = Array(Set(denied)).sorted { $0.rawValue < $1.rawValue }

        // Fail-closed locally BEFORE remote call: old policy can never remain authorized during mutation.
        var intentState = state
        intentState.profile.workspace = workspaceId
        intentState.profile.denied = normalizedDenied
        intentState.profile.revision = ""
        intentState.appliedRevision = nil
        try persist(intentState)

        guard state.grant != nil else {
            throw HubClientError.notAuthenticated
        }

        let info = try await probe()
        guard info.supportsWorkspace else {
            throw HubClientError.policyConfirmationMismatch(reason: "Hub does not advertise workspace-contacts/1")
        }

        let expectedMode = workspaceId == nil ? "isolated_account" : "shared_workspace"
        let clientRequestId = UUID().uuidString

        var body: [String: Any] = [
            "workspaceMode": expectedMode,
            "denied": normalizedDenied.map(\.rawValue)
        ]
        if let workspaceId {
            body["workspaceId"] = workspaceId
        }

        let response = try await authorizedRequest(
            path: "workspace/membership",
            method: "POST",
            queryItems: [],
            body: body,
            idempotencyKey: clientRequestId,
            scopedConversationId: nil
        )

        // Verify all policy fields strictly before trusting server revision.
        guard (response["ok"] as? Bool) == true else {
            throw HubClientError.policyConfirmationMismatch(reason: "ok != true")
        }
        guard (response["accountId"] as? String) == state.profile.accountId else {
            throw HubClientError.policyConfirmationMismatch(reason: "accountId mismatch")
        }
        guard (response["workspaceMode"] as? String) == expectedMode else {
            throw HubClientError.policyConfirmationMismatch(reason: "workspaceMode mismatch")
        }

        let returnedWorkspaceId: String? = (response["workspaceId"] is NSNull)
            ? nil
            : (response["workspaceId"] as? String)
        guard returnedWorkspaceId == workspaceId else {
            throw HubClientError.policyConfirmationMismatch(reason: "workspaceId mismatch")
        }

        guard let returnedDeniedRaw = response["denied"] as? [Any] else {
            throw HubClientError.policyConfirmationMismatch(reason: "Missing denied list")
        }
        let returnedDeniedStrings = returnedDeniedRaw.compactMap { $0 as? String }
        guard returnedDeniedStrings.count == returnedDeniedRaw.count,
              Set(returnedDeniedStrings) == Set(normalizedDenied.map(\.rawValue))
        else {
            throw HubClientError.policyConfirmationMismatch(reason: "denied set mismatch")
        }

        guard let serverRevision = response["revision"] as? String,
              Self.isValidServerRevision(serverRevision)
        else {
            throw HubClientError.policyConfirmationMismatch(reason: "Invalid server revision format (expected rev_<uuid>)")
        }

        var confirmed = state
        confirmed.profile.revision = serverRevision
        confirmed.appliedRevision = serverRevision
        try persist(confirmed)
        return serverRevision
    }

    public static func isValidServerRevision(_ value: String) -> Bool {
        guard value.hasPrefix("rev_") else { return false }
        let suffix = String(value.dropFirst(4))
        guard suffix.count >= 8, suffix.count <= 128 else { return false }
        return suffix.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 0x30 && scalar.value <= 0x39)
                || (scalar.value >= 0x41 && scalar.value <= 0x5A)
                || (scalar.value >= 0x61 && scalar.value <= 0x7A)
                || scalar == "-" || scalar == "_"
        }
    }

    // MARK: - 4. Config Events Catch-up (`afterConfigSeq`) & Authorized Previews

    /// Paginates `GET /api/hub/v1/config/events?afterConfigSeq=<N>&limit=<L>` (never generic `afterSeq`),
    /// then refreshes the authoritative `GET /api/hub/v1/conversations/previews` list.
    ///
    /// Invariants:
    /// - `lastConfigSeq` is committed ONLY after `conversations/previews` succeeds.
    /// - Falls back safely to full `fetchConversationPreviews()` on `requiresFullRefresh == true` or non-auth delta failure.
    /// - NEVER flushes the pending outbox queue and NEVER overwrites confirmed state with unauthenticated/incomplete frames.
    @discardableResult
    public func pullConfigEventsAndRefreshPreviews() async throws -> [HubConversationPreview] {
        let info = try await probe()
        if state.blocked {
            throw HubClientError.hubBlocked(state.blockReason ?? "Incompatible Hub")
        }

        var candidateConfigSeq = state.lastConfigSeq
        if info.runtime == "rust" || info.runtime == nil {
            do {
                candidateConfigSeq = try await pullConfigEventPages()
            } catch {
                if isFatalTransportOrAuthError(error) {
                    throw error
                }
                // Non-auth config/events failure falls back safely to full preview refresh, keeping old lastConfigSeq.
                candidateConfigSeq = state.lastConfigSeq
            }
        }

        return try await fetchConversationPreviewsInternal(
            skipProbe: true,
            commitConfigSeq: candidateConfigSeq
        )
    }

    private func pullConfigEventPages() async throws -> UInt64 {
        var after = state.lastConfigSeq
        for _ in 0..<HubProtocolConstants.maxConfigEventPages {
            try Task.checkCancellation()
            let query = [
                URLQueryItem(name: "afterConfigSeq", value: String(after)),
                URLQueryItem(name: "limit", value: String(HubProtocolConstants.configEventsPageLimit))
            ]
            let page = try await authorizedRequest(
                path: "config/events",
                method: "GET",
                queryItems: query,
                body: nil,
                idempotencyKey: nil,
                scopedConversationId: nil
            )
            try checkResponseOwnership(page)
            guard (page["ok"] as? Bool) == true,
                  let latest = uint64Value(page["latestConfigSeq"]),
                  latest >= after,
                  let requiresFullRefresh = page["requiresFullRefresh"] as? Bool,
                  let hasMore = page["hasMore"] as? Bool,
                  let events = page["events"] as? [Any]
            else {
                throw HubClientError.malformedResponse("Malformed config/events response")
            }

            if requiresFullRefresh {
                return latest
            }

            for item in events {
                guard let eventObj = item as? [String: Any] else {
                    throw HubClientError.malformedResponse("Config event entry is not an object")
                }
                try checkResponseOwnership(eventObj)
                guard let seq = uint64Value(eventObj["visibleSeq"]),
                      seq > after,
                      seq <= latest
                else {
                    throw HubClientError.malformedResponse("Non-monotonic visibleSeq in config/events")
                }
                let typeA = eventObj["type"] as? String
                let typeB = eventObj["eventType"] as? String
                if let typeA, let typeB, typeA != typeB {
                    throw HubClientError.malformedResponse("Conflicting event type fields in config/events")
                }
                guard let eventType = typeA ?? typeB, !eventType.isEmpty,
                      eventObj["payload"] is [String: Any]
                else {
                    throw HubClientError.malformedResponse("Missing event type or payload in config/events")
                }
                after = seq
            }

            if !hasMore {
                return latest
            }
            guard !events.isEmpty else {
                throw HubClientError.malformedResponse("Empty config/events page with hasMore == true")
            }
        }
        throw HubClientError.malformedResponse("Exceeded max config/events pages (\(HubProtocolConstants.maxConfigEventPages))")
    }

    @discardableResult
    public func fetchConversationPreviews() async throws -> [HubConversationPreview] {
        try await fetchConversationPreviewsInternal(skipProbe: false, commitConfigSeq: nil)
    }

    private func fetchConversationPreviewsInternal(
        skipProbe: Bool,
        commitConfigSeq: UInt64?
    ) async throws -> [HubConversationPreview] {
        if !skipProbe {
            _ = try await probe()
        }
        if state.blocked {
            throw HubClientError.hubBlocked(state.blockReason ?? "Incompatible Hub")
        }
        let startDomainEpoch = domainEpoch
        let response = try await authorizedRequest(
            path: "conversations/previews",
            method: "GET",
            queryItems: [],
            body: nil,
            idempotencyKey: nil,
            scopedConversationId: nil
        )
        try ensureNotRevoked(domainEpoch: startDomainEpoch)
        try checkResponseOwnership(response)

        guard let rawPreviews = response["previews"] as? [Any] else {
            throw HubClientError.malformedResponse("Missing previews array")
        }
        guard rawPreviews.count <= HubProtocolConstants.maxPreviewsCount else {
            throw HubClientError.payloadTooLarge
        }

        var seenIds = Set<String>()
        var parsed: [HubConversationPreview] = []
        parsed.reserveCapacity(rawPreviews.count)

        for item in rawPreviews {
            guard let obj = item as? [String: Any] else {
                throw HubClientError.malformedResponse("Preview entry is not an object")
            }
            try checkResponseOwnership(obj)
            guard let conversationId = obj["conversationId"] as? String,
                  HubProfile.isValidConversationId(conversationId),
                  let title = obj["title"] as? String,
                  title.count <= 1_024
            else {
                throw HubClientError.malformedResponse("Invalid preview fields")
            }
            let unread = intValue(obj["unreadCount"]) ?? 0
            guard unread >= 0 else {
                throw HubClientError.malformedResponse("Negative unreadCount")
            }
            guard seenIds.insert(conversationId).inserted else {
                throw HubClientError.malformedResponse("Duplicate conversationId in previews")
            }
            let lastActivityAtMs = int64Value(obj["lastActivityAtMs"])
            let fallbackUpdatedAtMs = int64Value(obj["updatedAtMs"])
            parsed.append(
                HubConversationPreview(
                    conversationId: conversationId,
                    title: title,
                    kind: (obj["kind"] as? String) ?? "group",
                    surface: obj["surface"] as? String,
                    unreadCount: unread,
                    lastMessagePreview: obj["lastMessagePreview"] as? String,
                    updatedAtMs: lastActivityAtMs ?? fallbackUpdatedAtMs
                )
            )
        }

        let currentMs = nowMs()
        let retainedSnapshots = state.snapshots.filter { convId, snap in
            seenIds.contains(convId)
                && currentMs >= snap.cachedAtMs
                && (currentMs - snap.cachedAtMs) <= HubProtocolConstants.maxSnapshotCacheAgeMs
        }

        var next = state
        next.previews = parsed
        next.snapshots = retainedSnapshots
        next.lastReadMessageId = state.lastReadMessageId.filter { seenIds.contains($0.key) }
        next.lastReadSeqByConversation = state.lastReadSeqByConversation.filter { seenIds.contains($0.key) }
        next.readAnchors = state.readAnchors.filter { seenIds.contains($0.key) }
        if let commitConfigSeq, commitConfigSeq > next.lastConfigSeq {
            next.lastConfigSeq = commitConfigSeq
        }
        next.cachedAtMs = currentMs
        try persist(next)
        return parsed
    }

    // MARK: - 5. Conversation Delta Sync (`afterCursor`) & Snapshot Fallback

    /// Syncs a conversation using incremental `GET conversations/{id}/events?afterCursor=<cursor>`
    /// when a valid cached snapshot and cursor exist, automatically falling back to `/snapshot`
    /// on `requiresSnapshot == true`, cursor gap/stagnation, missing edit/delete target,
    /// non-monotonic edit version, or malformed delta responses.
    @discardableResult
    public func syncConversation(conversationId: String) async throws -> HubConversationSnapshot {
        guard HubProfile.isValidConversationId(conversationId) else {
            throw HubClientError.roomNotFound(conversationId)
        }

        if let cached = state.snapshots[conversationId] {
            // Re-validate cached cross-account group policy BEFORE trusting cached state or issuing delta pull.
            try validateCachedSnapshotPolicy(cached)

            if let cursor = cached.resumeCursor, !cursor.isEmpty {
                do {
                    return try await pullConversationEvents(conversationId: conversationId, base: cached)
                } catch {
                    if isFatalTransportOrAuthError(error) {
                        throw error
                    }
                    // Delta gap, requiresSnapshot, missing target, non-monotonic version, or malformed page -> snapshot rebuild.
                    return try await fetchConversationSnapshot(conversationId: conversationId)
                }
            }
        }

        return try await fetchConversationSnapshot(conversationId: conversationId)
    }

    private func pullConversationEvents(
        conversationId: String,
        base: HubConversationSnapshot
    ) async throws -> HubConversationSnapshot {
        let startDomainEpoch = domainEpoch
        let startRoomEpoch = revokedRoomEpochs[conversationId] ?? 0
        var view = base

        for _ in 0..<HubProtocolConstants.maxConversationEventPages {
            try Task.checkCancellation()
            try ensureNotRevoked(domainEpoch: startDomainEpoch, conversationId: conversationId, roomEpoch: startRoomEpoch)
            guard let cursor = view.resumeCursor, !cursor.isEmpty else {
                throw DeltaFallbackTrigger.requiresSnapshot("Missing resumeCursor")
            }

            let query = [URLQueryItem(name: "afterCursor", value: cursor)]
            let page = try await authorizedRequest(
                path: "conversations/\(conversationId)/events",
                method: "GET",
                queryItems: query,
                body: nil,
                idempotencyKey: nil,
                scopedConversationId: conversationId
            )

            try ensureNotRevoked(domainEpoch: startDomainEpoch, conversationId: conversationId, roomEpoch: startRoomEpoch)
            try checkResponseOwnership(page, expectedConversationId: conversationId)
            guard (page["ok"] as? Bool) == true,
                  let requiresSnapshot = page["requiresSnapshot"] as? Bool,
                  let hasMore = page["hasMore"] as? Bool,
                  let nextCursor = page["opaqueCursor"] as? String, !nextCursor.isEmpty,
                  let rawEvents = page["events"] as? [Any]
            else {
                throw DeltaFallbackTrigger.requiresSnapshot("Malformed events page")
            }

            if requiresSnapshot {
                throw DeltaFallbackTrigger.requiresSnapshot("Server signaled requiresSnapshot == true")
            }

            view = try mergeConversationEventsPage(
                conversationId: conversationId,
                base: view,
                nextCursor: nextCursor,
                rawEvents: rawEvents
            )

            if !hasMore {
                var next = state
                next.snapshots[conversationId] = view
                try persist(next)
                return view
            }

            guard nextCursor != cursor, !rawEvents.isEmpty else {
                throw DeltaFallbackTrigger.requiresSnapshot("Stagnant cursor or empty events with hasMore == true")
            }
        }

        throw DeltaFallbackTrigger.requiresSnapshot("Exceeded max delta pages (\(HubProtocolConstants.maxConversationEventPages))")
    }

    private func mergeConversationEventsPage(
        conversationId: String,
        base: HubConversationSnapshot,
        nextCursor: String,
        rawEvents: [Any]
    ) throws -> HubConversationSnapshot {
        var messages = base.messages
        var indexById: [String: Int] = [:]
        indexById.reserveCapacity(messages.count + rawEvents.count)
        for (idx, msg) in messages.enumerated() {
            indexById[msg.messageId] = idx
        }

        var visiblePosition = base.visiblePosition

        for item in rawEvents {
            guard let eventObj = item as? [String: Any] else {
                throw DeltaFallbackTrigger.requiresSnapshot("Event entry is not an object")
            }
            try checkResponseOwnership(eventObj, expectedConversationId: conversationId)
            guard let eventConvId = eventObj["conversationId"] as? String, eventConvId == conversationId else {
                throw DeltaFallbackTrigger.requiresSnapshot("Event conversationId mismatch")
            }
            guard let visibleSeq = int64Value(eventObj["visibleSeq"]),
                  visibleSeq > 0,
                  (visiblePosition == nil || visibleSeq == visiblePosition! + 1)
            else {
                throw DeltaFallbackTrigger.requiresSnapshot("Non-contiguous visibleSeq gap")
            }
            visiblePosition = visibleSeq

            guard let payload = eventObj["payload"] as? [String: Any] else {
                throw DeltaFallbackTrigger.requiresSnapshot("Missing event payload")
            }
            try checkResponseOwnership(payload)
            if let payloadConvId = payload["conversationId"] as? String, payloadConvId != conversationId {
                throw DeltaFallbackTrigger.requiresSnapshot("Payload conversationId mismatch")
            }

            let typeA = eventObj["type"] as? String
            let typeB = eventObj["eventType"] as? String
            if let typeA, let typeB, typeA != typeB {
                throw DeltaFallbackTrigger.requiresSnapshot("Conflicting event type fields")
            }
            guard let eventType = typeA ?? typeB, !eventType.isEmpty else {
                throw DeltaFallbackTrigger.requiresSnapshot("Missing event type")
            }

            switch eventType {
            case "message.created":
                guard let msgId = payload["messageId"] as? String, !msgId.isEmpty,
                      let authorId = payload["authorId"] as? String, !authorId.isEmpty,
                      let text = payload["text"] as? String, text.count <= 1_000_000
                else {
                    throw DeltaFallbackTrigger.requiresSnapshot("Malformed message.created payload")
                }
                let payloadCreatedAt = int64Value(payload["createdAtMs"])
                let eventOccurredAt = int64Value(eventObj["occurredAtMs"])
                let metadata = parseMessageMetadata(payload["metadata"])
                let incoming = HubMessageRecord(
                    messageId: msgId,
                    conversationId: conversationId,
                    authorId: authorId,
                    authorName: (payload["authorDisplayName"] as? String) ?? (payload["authorName"] as? String),
                    role: (payload["authorKind"] as? String) ?? (payload["role"] as? String),
                    text: text,
                    createdAtMs: payloadCreatedAt ?? eventOccurredAt,
                    replyToMessageId: payload["replyToMessageId"] as? String,
                    mentions: parseMentions(payload["mentions"]),
                    // Projected events carry visibleSeq, never canonical message seq.
                    seq: nil,
                    version: intValue(payload["version"]) ?? 1,
                    isDeleted: false,
                    deletedBy: nil,
                    attachments: parseAttachmentSummaries(payload["attachments"], fallbackConversationId: conversationId),
                    references: parseMessageReferences(payload["references"]),
                    metadataKind: metadata.kind,
                    metadataCollabRunId: metadata.collabRunId,
                    metadataCollabThreadId: metadata.collabThreadId
                )
                if let existingIdx = indexById[msgId] {
                    let existing = messages[existingIdx]
                    guard existing.text == incoming.text && existing.authorId == incoming.authorId else {
                        throw DeltaFallbackTrigger.requiresSnapshot("Conflicting duplicate message.created for \(msgId)")
                    }
                } else {
                    indexById[msgId] = messages.count
                    messages.append(incoming)
                }

            case "message.edited":
                guard let msgId = payload["messageId"] as? String, !msgId.isEmpty,
                      let existingIdx = indexById[msgId]
                else {
                    throw DeltaFallbackTrigger.requiresSnapshot("Edit target message missing in local window")
                }
                var existing = messages[existingIdx]
                guard !existing.isDeleted else {
                    throw DeltaFallbackTrigger.requiresSnapshot("Cannot edit already deleted message")
                }
                guard let newText = payload["text"] as? String, newText.count <= 1_000_000,
                      let newVersion = intValue(payload["version"]), newVersion > 0
                else {
                    throw DeltaFallbackTrigger.requiresSnapshot("Missing text or valid version in message.edited")
                }
                if let existingVersion = existing.version {
                    guard newVersion > existingVersion else {
                        throw DeltaFallbackTrigger.requiresSnapshot("Non-monotonic message.edited version \(newVersion) <= \(existingVersion)")
                    }
                }
                if let prevVersion = intValue(payload["previousVersion"]) {
                    guard newVersion > prevVersion else {
                        throw DeltaFallbackTrigger.requiresSnapshot("Invalid previousVersion >= version in message.edited")
                    }
                    if let existingVersion = existing.version, prevVersion != existingVersion {
                        throw DeltaFallbackTrigger.requiresSnapshot("Version discontinuity in message.edited")
                    }
                }
                existing.text = newText
                existing.version = newVersion
                messages[existingIdx] = existing

            case "message.deleted":
                guard let msgId = payload["messageId"] as? String, !msgId.isEmpty,
                      let existingIdx = indexById[msgId]
                else {
                    throw DeltaFallbackTrigger.requiresSnapshot("Delete target message missing in local window")
                }
                var existing = messages[existingIdx]
                existing.isDeleted = true
                existing.text = ""
                existing.deletedBy = payload["deletedBy"] as? String
                existing.attachments = []
                existing.references = []
                messages[existingIdx] = existing

            case "cursor.acked", "collab_run.updated", "collab_thread.updated":
                break

            default:
                throw DeltaFallbackTrigger.requiresSnapshot("Structural event \(eventType) requires snapshot refresh")
            }
        }

        return HubConversationSnapshot(
            conversationId: conversationId,
            title: base.title,
            conversationKind: base.conversationKind,
            conversationAccountId: base.conversationAccountId,
            resumeCursor: nextCursor,
            visiblePosition: visiblePosition,
            messages: messages,
            cachedAtMs: nowMs()
        )
    }

    @discardableResult
    public func fetchConversationSnapshot(conversationId: String) async throws -> HubConversationSnapshot {
        guard HubProfile.isValidConversationId(conversationId) else {
            throw HubClientError.roomNotFound(conversationId)
        }
        let startDomainEpoch = domainEpoch
        let startRoomEpoch = revokedRoomEpochs[conversationId] ?? 0
        let response = try await authorizedRequest(
            path: "conversations/\(conversationId)/snapshot",
            method: "GET",
            queryItems: [],
            body: nil,
            idempotencyKey: nil,
            scopedConversationId: conversationId
        )
        try ensureNotRevoked(domainEpoch: startDomainEpoch, conversationId: conversationId, roomEpoch: startRoomEpoch)
        try checkResponseOwnership(response, expectedConversationId: conversationId)

        var resolvedTitle = response["title"] as? String
        var conversationKind: String?
        var conversationAccountId: String?

        if let rawConversation = response["conversation"] {
            guard let convObj = rawConversation as? [String: Any],
                  let nestedConvId = convObj["conversationId"] as? String,
                  nestedConvId == conversationId
            else {
                throw HubClientError.malformedResponse("Snapshot conversation.conversationId mismatch")
            }
            let kind = convObj["kind"] as? String
            let allowShared = isSharedGroupAuthorized(kind: kind)
            try checkResourceOwnership(
                convObj,
                expectedConversationId: conversationId,
                allowCrossAccountCreator: allowShared
            )
            conversationKind = kind
            conversationAccountId = convObj["accountId"] as? String
            if let nestedTitle = convObj["title"] as? String {
                resolvedTitle = nestedTitle
            }
        }

        guard let rawMessages = response["messages"] as? [Any] else {
            throw HubClientError.malformedResponse("Missing messages array in snapshot")
        }

        var seenMessageIds = Set<String>()
        var messages: [HubMessageRecord] = []
        messages.reserveCapacity(rawMessages.count)
        for item in rawMessages {
            guard let obj = item as? [String: Any] else {
                throw HubClientError.malformedResponse("Invalid message in snapshot")
            }
            let record = try parseMessageRecord(obj, expectedConversationId: conversationId)
            guard seenMessageIds.insert(record.messageId).inserted else {
                throw HubClientError.malformedResponse("Duplicate messageId in snapshot")
            }
            messages.append(record)
        }

        let snapshot = HubConversationSnapshot(
            conversationId: conversationId,
            title: resolvedTitle,
            conversationKind: conversationKind,
            conversationAccountId: conversationAccountId,
            resumeCursor: response["resumeCursor"] as? String,
            visiblePosition: nil,
            messages: messages,
            cachedAtMs: nowMs()
        )
        var next = state
        next.snapshots[conversationId] = snapshot
        try persist(next)
        return snapshot
    }

    // MARK: - 5B. Message Context Window, Bidirectional History Pagination & Cross-Session References (RHEA-736 / RHEA-739)

    /// Fetches a bounded context window around a target message (`GET .../messages/{messageId}/context`).
    /// Enforces `rhea-736` anti-enumeration: `404 MESSAGE_UNAVAILABLE` never leaks metadata and never clears active grants.
    public func fetchMessageContext(
        conversationId: String,
        messageId: String,
        before: Int = HubPermalinkConstants.contextDefaultBefore,
        after: Int = HubPermalinkConstants.contextDefaultAfter
    ) async throws -> HubMessageContextResponse {
        guard !state.blocked else {
            throw HubClientError.hubBlocked(state.blockReason ?? "Blocked")
        }
        guard state.grant != nil else {
            throw HubClientError.notAuthenticated
        }
        guard HubPermalinkCodec.isValidEntityId(conversationId),
              HubPermalinkCodec.isValidEntityId(messageId)
        else {
            throw HubPermalinkError.invalidIdentifier("conversationId or messageId")
        }
        guard (0...HubPermalinkConstants.contextMaxWindow).contains(before),
              (0...HubPermalinkConstants.contextMaxWindow).contains(after)
        else {
            throw HubClientError.malformedResponse("Context before/after out of 0...\(HubPermalinkConstants.contextMaxWindow) bounds")
        }

        let startDomainEpoch = domainEpoch
        let response = try await authorizedRequest(
            path: "conversations/\(conversationId)/messages/\(messageId)/context",
            method: "GET",
            queryItems: [
                URLQueryItem(name: "before", value: String(before)),
                URLQueryItem(name: "after", value: String(after))
            ],
            body: nil,
            idempotencyKey: nil,
            scopedConversationId: nil
        )
        try ensureNotRevoked(domainEpoch: startDomainEpoch)
        try checkResponseOwnership(response, expectedConversationId: conversationId)

        guard let targetId = response["targetMessageId"] as? String,
              targetId == messageId,
              let targetSeq = uint64Value(response["targetSeq"]),
              let rawMessages = response["messages"] as? [Any],
              let winObj = response["window"] as? [String: Any]
        else {
            throw HubClientError.malformedResponse("Malformed message context response")
        }

        var messages: [HubMessageRecord] = []
        messages.reserveCapacity(rawMessages.count)
        var seen = Set<String>()
        for item in rawMessages {
            guard let obj = item as? [String: Any] else {
                throw HubClientError.malformedResponse("Invalid message entry in context window")
            }
            let record = try parseMessageRecord(obj, expectedConversationId: conversationId)
            if seen.insert(record.messageId).inserted {
                messages.append(record)
            }
        }
        messages.sort { ($0.seq ?? 0) < ($1.seq ?? 0) }

        let window = HubMessageContextWindow(
            beforeRequested: intValue(winObj["beforeRequested"]) ?? before,
            afterRequested: intValue(winObj["afterRequested"]) ?? after,
            firstSeq: uint64Value(winObj["firstSeq"]),
            lastSeq: uint64Value(winObj["lastSeq"]),
            hasBefore: (winObj["hasBefore"] as? Bool) ?? false,
            hasAfter: (winObj["hasAfter"] as? Bool) ?? false,
            beforeCursor: winObj["beforeCursor"] as? String,
            afterCursor: winObj["afterCursor"] as? String,
            latestVisibleSeq: uint64Value(winObj["latestVisibleSeq"])
        )

        return HubMessageContextResponse(
            ok: true,
            hubId: (response["hubId"] as? String) ?? state.profile.hubId,
            conversationId: conversationId,
            conversationTitle: response["conversationTitle"] as? String,
            conversationKind: response["conversationKind"] as? String,
            targetMessageId: targetId,
            targetSeq: targetSeq,
            targetDeleted: (response["targetDeleted"] as? Bool) ?? false,
            messages: messages,
            window: window
        )
    }

    /// Paginates conversation history strictly before (`beforeSeq`) or after (`afterSeq`) a sequence boundary
    /// (`GET /api/hub/v1/conversations/{conversation_id}/messages`).
    public func fetchConversationMessagesPage(
        conversationId: String,
        beforeSeq: UInt64? = nil,
        afterSeq: UInt64? = nil,
        limit: Int = HubPermalinkConstants.historyDefaultLimit
    ) async throws -> HubMessagesPageResponse {
        guard !state.blocked else {
            throw HubClientError.hubBlocked(state.blockReason ?? "Blocked")
        }
        guard state.grant != nil else {
            throw HubClientError.notAuthenticated
        }
        guard HubPermalinkCodec.isValidEntityId(conversationId) else {
            throw HubPermalinkError.invalidIdentifier("conversationId")
        }
        guard !(beforeSeq != nil && afterSeq != nil) else {
            throw HubClientError.malformedResponse("beforeSeq and afterSeq are mutually exclusive")
        }
        guard (1...HubPermalinkConstants.historyMaxLimit).contains(limit) else {
            throw HubClientError.malformedResponse("limit must be in 1...\(HubPermalinkConstants.historyMaxLimit)")
        }

        var queryItems: [URLQueryItem] = [
            URLQueryItem(name: "limit", value: String(limit))
        ]
        if let beforeSeq {
            queryItems.append(URLQueryItem(name: "beforeSeq", value: String(beforeSeq)))
        } else if let afterSeq {
            queryItems.append(URLQueryItem(name: "afterSeq", value: String(afterSeq)))
        }

        let startDomainEpoch = domainEpoch
        let response = try await authorizedRequest(
            path: "conversations/\(conversationId)/messages",
            method: "GET",
            queryItems: queryItems,
            body: nil,
            idempotencyKey: nil,
            scopedConversationId: nil
        )
        try ensureNotRevoked(domainEpoch: startDomainEpoch)
        try checkResponseOwnership(response, expectedConversationId: conversationId)

        guard let rawMessages = response["messages"] as? [Any],
              let pageObj = response["pagination"] as? [String: Any]
        else {
            throw HubClientError.malformedResponse("Malformed conversation messages page response")
        }

        var messages: [HubMessageRecord] = []
        messages.reserveCapacity(rawMessages.count)
        var seen = Set<String>()
        for item in rawMessages {
            guard let obj = item as? [String: Any] else {
                throw HubClientError.malformedResponse("Invalid message entry in history page")
            }
            let record = try parseMessageRecord(obj, expectedConversationId: conversationId)
            if seen.insert(record.messageId).inserted {
                messages.append(record)
            }
        }
        messages.sort { ($0.seq ?? 0) < ($1.seq ?? 0) }

        let pagination = HubMessagesPagination(
            limit: intValue(pageObj["limit"]) ?? limit,
            firstSeq: uint64Value(pageObj["firstSeq"]),
            lastSeq: uint64Value(pageObj["lastSeq"]),
            hasBefore: (pageObj["hasBefore"] as? Bool) ?? false,
            hasAfter: (pageObj["hasAfter"] as? Bool) ?? false,
            beforeCursor: pageObj["beforeCursor"] as? String,
            afterCursor: pageObj["afterCursor"] as? String,
            latestVisibleSeq: uint64Value(pageObj["latestVisibleSeq"])
        )

        return HubMessagesPageResponse(
            ok: true,
            hubId: (response["hubId"] as? String) ?? state.profile.hubId,
            conversationId: conversationId,
            messages: messages,
            pagination: pagination
        )
    }

    /// Resolves structured cross-conversation message references on demand (`POST /api/hub/v1/messages/references/resolve`).
    /// Automatically chunks requests to `<= 20` per batch, clamps `maxPreviewChars` to `32...300`,
    /// strips unsafe non-authenticated attachment URLs, and preserves strict anti-enumeration semantics.
    public func resolveMessageReferences(
        _ references: [HubMessageReference],
        maxPreviewChars: Int = 240
    ) async throws -> [HubResolvedMessageReferenceItem] {
        guard !references.isEmpty else { return [] }
        guard !state.blocked else {
            throw HubClientError.hubBlocked(state.blockReason ?? "Blocked")
        }
        guard state.grant != nil else {
            throw HubClientError.notAuthenticated
        }

        for ref in references {
            try ref.validate()
        }

        let clampedChars = min(max(maxPreviewChars, 32), 300)
        let startDomainEpoch = domainEpoch
        var allResolved: [HubResolvedMessageReferenceItem] = []
        allResolved.reserveCapacity(references.count)

        var idx = 0
        while idx < references.count {
            try Task.checkCancellation()
            let end = min(idx + HubPermalinkConstants.maxResolveBatchSize, references.count)
            let batch = Array(references[idx..<end])
            idx = end

            let refPayloads: [[String: Any]] = batch.map { ref in
                var entry: [String: Any] = [
                    "sourceHubId": ref.sourceHubId,
                    "sourceConversationId": ref.sourceConversationId,
                    "sourceMessageId": ref.sourceMessageId
                ]
                if let attIds = ref.sourceAttachmentIds, !attIds.isEmpty {
                    entry["sourceAttachmentIds"] = attIds
                }
                return entry
            }

            let response = try await authorizedRequest(
                path: "messages/references/resolve",
                method: "POST",
                queryItems: [],
                body: [
                    "references": refPayloads,
                    "maxPreviewChars": clampedChars
                ],
                idempotencyKey: nil,
                scopedConversationId: nil
            )
            try ensureNotRevoked(domainEpoch: startDomainEpoch)
            try checkResponseOwnership(response)

            guard let rawResults = response["results"] as? [Any] else {
                throw HubClientError.malformedResponse("Missing results array in references/resolve response")
            }
            let decoded = try HubResolvedMessageReferenceItem.decode(fromArray: rawResults)
            allResolved.append(contentsOf: decoded)
        }

        return allResolved
    }

    private func parseMessageRecord(
        _ obj: [String: Any],
        expectedConversationId: String
    ) throws -> HubMessageRecord {
        guard let msgId = obj["messageId"] as? String, !msgId.isEmpty,
              let msgConvId = obj["conversationId"] as? String, msgConvId == expectedConversationId,
              let authorId = obj["authorId"] as? String, !authorId.isEmpty,
              let text = obj["text"] as? String, text.count <= 1_000_000
        else {
            throw HubClientError.malformedResponse("Invalid message record payload")
        }
        try checkResponseOwnership(obj, expectedConversationId: expectedConversationId)
        let mentions = parseMentions(obj["mentions"])
        let authorName = (obj["authorDisplayName"] as? String) ?? (obj["authorName"] as? String)
        let authorRole = (obj["authorKind"] as? String) ?? (obj["role"] as? String)
        let isDeleted = (obj["status"] as? String) == "deleted" || obj["deletedAtMs"] != nil
        let attachments = parseAttachmentSummaries(obj["attachments"], fallbackConversationId: expectedConversationId)
        let references = isDeleted ? [] : parseMessageReferences(obj["references"])
        let metadata = parseMessageMetadata(obj["metadata"])
        return HubMessageRecord(
            messageId: msgId,
            conversationId: msgConvId,
            authorId: authorId,
            authorName: authorName,
            role: authorRole,
            text: text,
            createdAtMs: int64Value(obj["createdAtMs"]),
            replyToMessageId: obj["replyToMessageId"] as? String,
            mentions: mentions,
            seq: uint64Value(obj["seq"]),
            version: intValue(obj["version"]),
            isDeleted: isDeleted,
            deletedBy: obj["deletedBy"] as? String,
            attachments: attachments,
            references: references,
            metadataKind: metadata.kind,
            metadataCollabRunId: metadata.collabRunId,
            metadataCollabThreadId: metadata.collabThreadId
        )
    }

    private func parseMessageReferences(_ raw: Any?) -> [HubMessageReference] {
        guard let arr = raw as? [Any] else { return [] }
        var parsed: [HubMessageReference] = []
        parsed.reserveCapacity(min(arr.count, HubPermalinkConstants.maxReferencesPerMessage))
        for item in arr {
            guard parsed.count < HubPermalinkConstants.maxReferencesPerMessage,
                  let obj = item as? [String: Any],
                  let hubId = obj["sourceHubId"] as? String,
                  let convId = obj["sourceConversationId"] as? String,
                  let msgId = obj["sourceMessageId"] as? String
            else {
                continue
            }
            let attIds = (obj["sourceAttachmentIds"] as? [Any])?.compactMap { $0 as? String }
            let ref = HubMessageReference(
                sourceHubId: hubId,
                sourceConversationId: convId,
                sourceMessageId: msgId,
                sourceAttachmentIds: (attIds?.isEmpty == false) ? attIds : nil
            )
            if (try? ref.validate()) != nil {
                parsed.append(ref)
            }
        }
        return parsed
    }

    // MARK: - 6. Offline Idempotent Queue, Protected Blob Uploads & Cancellation

    /// Enqueues an outbound message with idempotent `clientMessageId` deduplication, four-tuple `mentions`,
    /// optional `replyToMessageId`, and optional image attachments validated against real MIME magic bytes
    /// and strict per-item/per-message/per-domain byte budgets.
    ///
    /// Binary attachment payloads are written to protected per-domain blob storage (NEVER Keychain).
    @discardableResult
    public func enqueueMessage(
        conversationId: String,
        text: String,
        clientMessageId: String? = nil,
        mentions: [HubBotRoute] = [],
        replyToMessageId: String? = nil,
        attachments: [HubAttachmentUploadInput] = [],
        references: [HubMessageReference] = []
    ) throws -> HubPendingMessage {
        guard state.grant != nil else { throw HubClientError.notAuthenticated }
        guard !state.blocked else { throw HubClientError.hubBlocked(state.blockReason ?? "Blocked") }
        guard HubProfile.isValidConversationId(conversationId) else {
            throw HubClientError.roomNotFound(conversationId)
        }

        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (!trimmed.isEmpty || !attachments.isEmpty), text.count <= HubProtocolConstants.maxMessageLength else {
            throw HubClientError.malformedResponse("Message text must be 1...\(HubProtocolConstants.maxMessageLength) chars (or include attachments)")
        }

        let resolvedId = (clientMessageId?.trimmingCharacters(in: .whitespacesAndNewlines))
            .flatMap { $0.isEmpty ? nil : $0 } ?? UUID().uuidString

        // Idempotent deduplication by clientMessageId inside this domain's queue.
        if let existing = state.queue.first(where: { $0.clientMessageId == resolvedId }) {
            return existing
        }

        guard state.queue.count < HubProtocolConstants.maxDomainPendingQueueCount else {
            throw HubClientError.attachmentBudgetExceeded(
                "Pending queue reached limit (\(HubProtocolConstants.maxDomainPendingQueueCount) messages)"
            )
        }

        // Validate every four-tuple mention belongs strictly to this Hub domain.
        var dedupedMentions: [HubBotRoute] = []
        var seenRouteKeys = Set<String>()
        for route in mentions {
            guard route.isValid, route.hubId == state.profile.hubId else {
                throw HubClientError.invalidProfile("Mention route does not match active hubId")
            }
            if seenRouteKeys.insert(route.routeKey).inserted {
                dedupedMentions.append(route)
            }
        }

        // Validate attachments: count, unique uploadKey, real MIME magic bytes, per-item/per-message/domain budgets.
        guard attachments.count <= HubProtocolConstants.maxAttachmentsPerMessage else {
            throw HubClientError.attachmentBudgetExceeded(
                "Too many attachments (\(attachments.count) > \(HubProtocolConstants.maxAttachmentsPerMessage))"
            )
        }

        var seenUploadKeys = Set<String>()
        var messageTotalBytes = 0
        for attachment in attachments {
            guard HubProfile.isValidResourceId(attachment.uploadKey),
                  seenUploadKeys.insert(attachment.uploadKey).inserted
            else {
                throw HubClientError.invalidAttachment("Invalid or duplicate attachment uploadKey")
            }
            try HubImageValidator.validateImage(data: attachment.data, declaredMimeType: attachment.mimeType)
            messageTotalBytes += attachment.data.count
        }

        guard messageTotalBytes <= HubProtocolConstants.maxMessageAttachmentsTotalBytes else {
            throw HubClientError.attachmentBudgetExceeded(
                "Message attachments total \(messageTotalBytes) bytes exceeds \(HubProtocolConstants.maxMessageAttachmentsTotalBytes) byte budget"
            )
        }

        let currentQueueBytes = state.totalPendingAttachmentBytes
        guard currentQueueBytes + messageTotalBytes <= HubProtocolConstants.maxDomainPendingQueueBytes else {
            throw HubClientError.attachmentBudgetExceeded(
                "Domain pending attachment queue \(currentQueueBytes + messageTotalBytes) bytes exceeds \(HubProtocolConstants.maxDomainPendingQueueBytes) byte budget"
            )
        }

        // Validate structured cross-conversation references (zero-copy pointer contract).
        guard references.count <= HubPermalinkConstants.maxReferencesPerMessage else {
            throw HubPermalinkError.referenceLimitExceeded(
                "Message references count \(references.count) exceeds \(HubPermalinkConstants.maxReferencesPerMessage)"
            )
        }
        for ref in references {
            try ref.validate()
        }

        // Write blobs to protected per-domain blob storage FIRST (rolling back on error).
        var savedKeys: [String] = []
        var pendingAttachments: [HubPendingAttachment] = []
        pendingAttachments.reserveCapacity(attachments.count)

        do {
            for attachment in attachments {
                try store.savePendingAttachmentBlob(
                    attachment.data,
                    hubId: state.profile.hubId,
                    accountId: state.profile.accountId,
                    uploadKey: attachment.uploadKey
                )
                savedKeys.append(attachment.uploadKey)
                pendingAttachments.append(
                    HubPendingAttachment(
                        uploadKey: attachment.uploadKey,
                        name: attachment.name,
                        mimeType: attachment.mimeType,
                        sizeBytes: attachment.data.count,
                        uploadedAttachmentId: nil
                    )
                )
            }

            let pending = HubPendingMessage(
                clientMessageId: resolvedId,
                conversationId: conversationId,
                text: text,
                mentions: dedupedMentions,
                replyToMessageId: replyToMessageId,
                attachments: pendingAttachments,
                references: references,
                createdAtMs: nowMs()
            )
            var next = state
            next.queue.append(pending)
            try persist(next)
            lastNodeNotice = nil
            return pending
        } catch {
            for key in savedKeys {
                store.deletePendingAttachmentBlob(
                    hubId: state.profile.hubId,
                    accountId: state.profile.accountId,
                    uploadKey: key
                )
            }
            throw error
        }
    }

    /// Cancels a pending queued message and purges any un-uploaded local blobs in this domain.
    public func cancelPendingMessage(clientMessageId: String) {
        guard let existing = state.queue.first(where: { $0.clientMessageId == clientMessageId }) else {
            return
        }
        deleteBlobs(for: existing)
        removeQueuedMessage(clientMessageId: clientMessageId)
    }

    /// Flushes queued messages for this `(hubId, accountId)` domain using `Idempotency-Key`.
    /// Uploads each pending image attachment sequentially with its own `uploadKey` as `Idempotency-Key`,
    /// recording `uploadedAttachmentId` and purging the local blob immediately upon each confirmation
    /// so retries never re-upload already-succeeded attachments.
    @discardableResult
    public func flushPendingQueue() async throws -> [HubSendOutcome] {
        guard state.grant != nil else { throw HubClientError.notAuthenticated }
        var outcomes: [HubSendOutcome] = []
        let snapshotQueueIds = state.queue.map(\.clientMessageId)

        for pendingId in snapshotQueueIds {
            try Task.checkCancellation()
            guard state.grant != nil else { throw HubClientError.notAuthenticated }
            guard let currentItem = state.queue.first(where: { $0.clientMessageId == pendingId }) else {
                // Cancelled concurrently before send.
                continue
            }
            guard HubProfile.isValidConversationId(currentItem.conversationId) else {
                invalidateRevokedRoom(currentItem.conversationId)
                continue
            }

            do {
                let uploadedAttachmentIds = try await uploadPendingAttachments(forMessageId: pendingId)

                try Task.checkCancellation()
                guard let readyItem = state.queue.first(where: { $0.clientMessageId == pendingId }) else {
                    // Cancelled concurrently while attachments were uploading.
                    continue
                }

                var body: [String: Any] = [
                    "messageId": readyItem.clientMessageId,
                    "text": readyItem.text
                ]
                if let replyId = readyItem.replyToMessageId, !replyId.isEmpty {
                    body["replyToMessageId"] = replyId
                }
                if !uploadedAttachmentIds.isEmpty {
                    body["attachmentIds"] = uploadedAttachmentIds
                }
                if !readyItem.mentions.isEmpty {
                    body["mentions"] = readyItem.mentions.map { route in
                        [
                            "hubId": route.hubId,
                            "providerId": route.providerId,
                            "accountId": route.accountId,
                            "botId": route.botId
                        ]
                    }
                }
                if !readyItem.references.isEmpty {
                    body["references"] = readyItem.references.map { ref in
                        var obj: [String: Any] = [
                            "sourceHubId": ref.sourceHubId,
                            "sourceConversationId": ref.sourceConversationId,
                            "sourceMessageId": ref.sourceMessageId
                        ]
                        if let attIds = ref.sourceAttachmentIds, !attIds.isEmpty {
                            obj["sourceAttachmentIds"] = attIds
                        }
                        return obj
                    }
                }

                let response = try await authorizedRequest(
                    path: "conversations/\(readyItem.conversationId)/messages",
                    method: "POST",
                    queryItems: [],
                    body: body,
                    idempotencyKey: readyItem.clientMessageId,
                    scopedConversationId: readyItem.conversationId
                )
                let dataObj = response["data"] as? [String: Any]
                let serverMsgId = (dataObj?["messageId"] as? String) ?? (response["messageId"] as? String)
                let deduplicated = (response["deduplicated"] as? Bool) ?? false
                let receipts = parseRoutingReceipts(response["routingReceipts"])
                let nodeQueueable = receipts.contains { $0.deliveryStatus == "node_offline_queueable" }
                if nodeQueueable {
                    lastNodeNotice = "\(HubProtocolConstants.nodeOfflineNotice) 群消息已提交，本地任务可排队，请勿重复发送。"
                }
                deleteBlobs(for: readyItem)
                removeQueuedMessage(clientMessageId: readyItem.clientMessageId)
                outcomes.append(
                    HubSendOutcome(
                        clientMessageId: readyItem.clientMessageId,
                        serverMessageId: serverMsgId,
                        deduplicated: deduplicated,
                        nodeOfflineQueueable: nodeQueueable,
                        routingReceipts: receipts,
                        attachmentIds: uploadedAttachmentIds
                    )
                )
            } catch HubClientError.nodeOffline(let queueable) {
                lastNodeNotice = queueable
                    ? "\(HubProtocolConstants.nodeOfflineNotice) 消息仍保留在本地待发队列。"
                    : HubProtocolConstants.nodeOfflineNotice
                if !queueable, let existing = state.queue.first(where: { $0.clientMessageId == pendingId }) {
                    deleteBlobs(for: existing)
                    removeQueuedMessage(clientMessageId: pendingId)
                }
            } catch HubClientError.membershipRevoked {
                // `authorizedRequest` already cleared ONLY this room and its blobs; continue flushing unrelated rooms.
                continue
            }
        }
        return outcomes
    }

    private func uploadPendingAttachments(forMessageId clientMessageId: String) async throws -> [String] {
        guard let initial = state.queue.first(where: { $0.clientMessageId == clientMessageId }) else {
            return []
        }
        guard !initial.attachments.isEmpty else { return [] }

        var attachmentIds: [String] = []
        attachmentIds.reserveCapacity(initial.attachments.count)

        for idx in initial.attachments.indices {
            try Task.checkCancellation()
            guard state.grant != nil else { throw HubClientError.notAuthenticated }
            guard let latestItem = state.queue.first(where: { $0.clientMessageId == clientMessageId }),
                  idx < latestItem.attachments.count
            else {
                return []
            }

            let att = latestItem.attachments[idx]
            if let existingId = att.uploadedAttachmentId, !existingId.isEmpty {
                attachmentIds.append(existingId)
                continue
            }

            guard let blob = store.loadPendingAttachmentBlob(
                hubId: state.profile.hubId,
                accountId: state.profile.accountId,
                uploadKey: att.uploadKey
            ) else {
                throw HubClientError.attachmentBlobMissing(uploadKey: att.uploadKey)
            }
            guard blob.count == att.sizeBytes else {
                throw HubClientError.invalidAttachment("Local attachment blob length mismatch for \(att.uploadKey)")
            }
            try HubImageValidator.validateImage(data: blob, declaredMimeType: att.mimeType)

            let body: [String: Any] = [
                "name": att.name,
                "mimeType": att.mimeType,
                "dataBase64": blob.base64EncodedString()
            ]
            let response = try await authorizedRequest(
                path: "conversations/\(latestItem.conversationId)/attachments",
                method: "POST",
                queryItems: [],
                body: body,
                idempotencyKey: att.uploadKey,
                isAttachmentEndpoint: true,
                maxResponseBytes: HubProtocolConstants.maxPayloadBytes,
                scopedConversationId: latestItem.conversationId
            )

            try checkResponseOwnership(response)
            guard (response["ok"] as? Bool) == true,
                  let attObj = response["attachment"] as? [String: Any]
            else {
                throw HubClientError.malformedResponse("Missing attachment object in upload response")
            }

            // Uploads ALWAYS belong strictly to the authenticated account (never cross-account, accountId required).
            try checkResourceOwnership(
                attObj,
                expectedConversationId: latestItem.conversationId,
                allowCrossAccountCreator: false,
                requireAccountId: true
            )
            guard let returnedId = attObj["attachmentId"] as? String,
                  HubProfile.isValidResourceId(returnedId)
            else {
                throw HubClientError.malformedResponse("Invalid attachmentId in upload response")
            }

            // Persist confirmed attachmentId FIRST, then immediately purge the local binary blob.
            if let queueIdx = state.queue.firstIndex(where: { $0.clientMessageId == clientMessageId }),
               idx < state.queue[queueIdx].attachments.count
            {
                var next = state
                next.queue[queueIdx].attachments[idx].uploadedAttachmentId = returnedId
                try persist(next)
            }
            store.deletePendingAttachmentBlob(
                hubId: state.profile.hubId,
                accountId: state.profile.accountId,
                uploadKey: att.uploadKey
            )
            attachmentIds.append(returnedId)
        }

        return attachmentIds
    }

    // MARK: - 7. On-Demand Authorized Attachment Preview / Download

    /// Downloads an image attachment on demand after verifying:
    /// 1. Active session holds `attachment:read` scope (else fails closed locally, preserving grant).
    /// 2. `attachmentId` is a valid identifier (no path traversal) present in this room's cached message metadata.
    /// 3. Cached snapshot cross-account policy is still valid (fail-closed if downgraded).
    /// 4. Response `attachmentId`, `conversationId`, `hubId`, owner/shared-group rule, `mimeType`,
    ///    `sizeBytes`, and real binary magic bytes all match.
    ///
    /// On missing scope or server `403`, degrades gracefully while preserving `state.grant` and room state.
    public func fetchAttachment(
        conversationId: String,
        attachmentId: String,
        allowAuthorizedReference: Bool = false
    ) async throws -> HubDownloadedAttachment {
        guard !state.blocked else {
            throw HubClientError.hubBlocked(state.blockReason ?? "Blocked")
        }
        guard let grant = state.grant else {
            throw HubClientError.notAuthenticated
        }
        guard HubProfile.isValidConversationId(conversationId) else {
            throw HubClientError.roomNotFound(conversationId)
        }
        guard HubProfile.isValidResourceId(attachmentId) else {
            throw HubClientError.invalidAttachment("Invalid attachmentId format")
        }

        // Check on-demand scope BEFORE any network call; never clears grant.
        guard grant.hasAttachmentRead else {
            throw HubClientError.attachmentScopeRequired
        }

        let allowShared: Bool
        if let snapshot = state.snapshots[conversationId] {
            // Re-verify cross-account policy on cached snapshot before any network call.
            try validateCachedSnapshotPolicy(snapshot)
            if !allowAuthorizedReference {
                let attachmentReferenced = snapshot.messages.contains { msg in
                    !msg.isDeleted && msg.attachments.contains(where: { $0.attachmentId == attachmentId })
                }
                guard attachmentReferenced else {
                    throw HubClientError.invalidAttachment("Attachment \(attachmentId) is not referenced by current room messages")
                }
            }
            allowShared = isSharedGroupAuthorized(kind: snapshot.conversationKind)
        } else if allowAuthorizedReference {
            // Authorized cross-conversation reference preview (server still re-authorizes on GET /attachments/{id}).
            allowShared = state.isCrossAccountAuthorized
        } else {
            throw HubClientError.invalidAttachment("Conversation snapshot not loaded for attachment verification")
        }

        let response = try await authorizedRequest(
            path: "conversations/\(conversationId)/attachments/\(attachmentId)",
            method: "GET",
            queryItems: [],
            body: nil,
            idempotencyKey: nil,
            isAttachmentEndpoint: true,
            maxResponseBytes: HubProtocolConstants.maxAttachmentResponseBytes,
            scopedConversationId: conversationId
        )

        try checkResponseOwnership(response)
        guard (response["ok"] as? Bool) == true,
              let attObj = response["attachment"] as? [String: Any]
        else {
            throw HubClientError.malformedResponse("Missing attachment object in download response")
        }

        try checkResourceOwnership(
            attObj,
            expectedConversationId: conversationId,
            allowCrossAccountCreator: allowShared,
            requireAccountId: true
        )

        guard let returnedId = attObj["attachmentId"] as? String, returnedId == attachmentId else {
            throw HubClientError.malformedResponse("Returned attachmentId does not match requested ID")
        }
        guard let mimeType = attObj["mimeType"] as? String,
              HubProtocolConstants.allowedImageMimeTypes.contains(mimeType.lowercased())
        else {
            throw HubClientError.invalidAttachment("Unsupported or missing attachment mimeType")
        }
        guard let expectedSize = intValue(attObj["sizeBytes"]),
              expectedSize > 0,
              expectedSize <= HubProtocolConstants.maxAttachmentSizeBytes
        else {
            throw HubClientError.invalidAttachment("Invalid attachment sizeBytes")
        }
        guard let dataBase64 = attObj["data"] as? String,
              !dataBase64.isEmpty,
              let decoded = Data(base64Encoded: dataBase64)
        else {
            throw HubClientError.malformedResponse("Invalid base64 payload in attachment response")
        }
        guard decoded.count == expectedSize else {
            throw HubClientError.invalidAttachment(
                "Attachment decoded byte length (\(decoded.count)) != declared sizeBytes (\(expectedSize))"
            )
        }
        try HubImageValidator.validateImage(data: decoded, declaredMimeType: mimeType)

        return HubDownloadedAttachment(
            attachmentId: returnedId,
            conversationId: conversationId,
            name: (attObj["name"] as? String) ?? "attachment",
            mimeType: mimeType.lowercased(),
            sizeBytes: expectedSize,
            data: decoded
        )
    }

    // MARK: - 8. Visible-Only Read ACK (`POST /api/hub/v1/conversations/{id}/cursor`) & Read Anchors

    /// Reports read progress ONLY for messages that have actually entered the user's visible viewport.
    ///
    /// Guarantees:
    /// - Empty `visibleMessageIds`, unauthenticated/blocked state, unauthorized rooms, or unknown IDs emit zero network requests.
    /// - If any visible message lacks canonical server `seq` (e.g., arrived via delta `/events`), automatically
    ///   refreshes `/snapshot` first to resolve true `seq` before acknowledging.
    /// - Strictly monotonic: never re-sends `/cursor` for equal or lower sequences.
    /// - Validates `cursor.deviceId == grant.deviceId` and `cursor.lastReadSeq >= seq`.
    /// - Persists per-room `lastReadMessageId`, `lastReadSeqByConversation`, and `readAnchors`.
    @discardableResult
    public func acknowledgeVisibleMessages(
        conversationId: String,
        visibleMessageIds: [String]
    ) async throws -> Bool {
        guard !visibleMessageIds.isEmpty,
              !state.blocked,
              let grant = state.grant,
              HubProfile.isValidConversationId(conversationId),
              state.previews.contains(where: { $0.conversationId == conversationId }),
              var snapshot = state.snapshots[conversationId]
        else {
            return false
        }

        var rowsById = Dictionary(uniqueKeysWithValues: snapshot.messages.map { ($0.messageId, $0) })
        var visibleRows: [HubMessageRecord] = []
        visibleRows.reserveCapacity(visibleMessageIds.count)
        for id in visibleMessageIds {
            guard let row = rowsById[id] else {
                return false
            }
            visibleRows.append(row)
        }

        // Delta-merged rows only carry visibleSeq (not canonical message seq). Refresh snapshot first to resolve seq.
        if visibleRows.contains(where: { $0.seq == nil }) {
            snapshot = try await fetchConversationSnapshot(conversationId: conversationId)
            rowsById = Dictionary(uniqueKeysWithValues: snapshot.messages.map { ($0.messageId, $0) })
            visibleRows = []
            for id in visibleMessageIds {
                guard let row = rowsById[id], row.seq != nil else {
                    return false
                }
                visibleRows.append(row)
            }
        }

        guard let highestRow = visibleRows.max(by: { ($0.seq ?? 0) < ($1.seq ?? 0) }),
              let targetSeq = highestRow.seq,
              targetSeq > 0
        else {
            return false
        }

        let persistedSeq = state.lastReadSeqByConversation[conversationId] ?? 0
        let lastMsgSeq = state.lastReadMessageId[conversationId].flatMap { rowsById[$0]?.seq } ?? 0
        let previousSeq = max(persistedSeq, lastMsgSeq)

        var didSendAck = false
        var next = state

        if targetSeq > previousSeq {
            let body: [String: Any] = [
                "lastAckedSeq": targetSeq,
                "lastReadSeq": targetSeq
            ]
            let response = try await authorizedRequest(
                path: "conversations/\(conversationId)/cursor",
                method: "POST",
                queryItems: [],
                body: body,
                idempotencyKey: nil,
                scopedConversationId: conversationId
            )

            try checkResponseOwnership(response, expectedConversationId: conversationId)
            guard (response["ok"] as? Bool) == true,
                  let cursorObj = response["cursor"] as? [String: Any]
            else {
                throw HubClientError.malformedResponse("Missing cursor object in cursor ACK response")
            }
            try checkResponseOwnership(cursorObj, expectedConversationId: conversationId)
            guard let cursorDeviceId = cursorObj["deviceId"] as? String,
                  cursorDeviceId == grant.deviceId,
                  let returnedReadSeq = uint64Value(cursorObj["lastReadSeq"]),
                  returnedReadSeq >= targetSeq
            else {
                throw HubClientError.malformedResponse("Cursor ACK deviceId or lastReadSeq verification failed")
            }

            // Re-read current state after await so concurrent snapshot updates are preserved.
            next = state
            next.lastReadMessageId[conversationId] = highestRow.messageId
            next.lastReadSeqByConversation[conversationId] = max(targetSeq, returnedReadSeq)
            didSendAck = true
        }

        if let anchorId = visibleMessageIds.first, next.readAnchors[conversationId] != anchorId {
            next.readAnchors[conversationId] = anchorId
            try persist(next)
        } else if didSendAck {
            try persist(next)
        }

        return didSendAck
    }

    // MARK: - 9. Background Friend Collaboration APIs (Rust Hub v1 / RHEA-680 / RHEA-686)

    /// Reconciles authorized background collaboration runs, source-room threads, and optional thread detail.
    /// Enforces four-tuple `(hubId, providerId, accountId, botId)` ownership, shared-group read boundaries,
    /// graceful degradation on legacy Hub baselines, and revocation epoch checks against late responses.
    public func loadCollabFeed(
        selectedConversationId: String?,
        selectedThreadId: String?
    ) async throws -> HubCollabFeed? {
        guard !state.blocked, state.grant != nil else {
            return nil
        }
        if let runtime = state.serverInfo?.runtime, runtime != "rust" {
            throw HubClientError.collabUnsupported
        }

        let startDomainEpoch = domainEpoch
        let startRoomEpoch = selectedConversationId.map { revokedRoomEpochs[$0] ?? 0 }
        let ordinaryRoomIds = Set(state.ordinaryPreviews.map(\.conversationId))

        let recentResponse = try await authorizedRequest(
            path: "collab/runs",
            method: "GET",
            queryItems: [URLQueryItem(name: "limit", value: "200")],
            body: nil,
            idempotencyKey: nil,
            isCollabEndpoint: true,
            isCollabDiscoveryEndpoint: true,
            scopedConversationId: nil
        )
        try ensureNotRevoked(domainEpoch: startDomainEpoch)
        try checkResponseOwnership(recentResponse)
        guard (recentResponse["ok"] as? Bool) == true else {
            throw HubClientError.malformedResponse("Malformed collab/runs response")
        }

        let recentRuns = try parseCollabRuns(recentResponse["runs"], allowedRooms: ordinaryRoomIds)
        let activeCount = intValue(recentResponse["activeCount"]) ?? recentRuns.filter(\.isActive).count
        let serverTimeMs = int64Value(recentResponse["serverTimeMs"])

        var activeRuns = recentRuns.filter(\.isActive)
        if activeCount > activeRuns.count {
            let activeResponse = try await authorizedRequest(
                path: "collab/runs",
                method: "GET",
                queryItems: [
                    URLQueryItem(name: "activeOnly", value: "true"),
                    URLQueryItem(name: "limit", value: "200")
                ],
                body: nil,
                idempotencyKey: nil,
                isCollabEndpoint: true,
                isCollabDiscoveryEndpoint: true,
                scopedConversationId: nil
            )
            try ensureNotRevoked(domainEpoch: startDomainEpoch)
            try checkResponseOwnership(activeResponse)
            guard (activeResponse["ok"] as? Bool) == true else {
                throw HubClientError.malformedResponse("Malformed collab/runs activeOnly response")
            }
            activeRuns = try parseCollabRuns(activeResponse["runs"], allowedRooms: ordinaryRoomIds)
                .filter(\.isActive)
        }

        let terminalRuns = recentRuns.filter(\.isTerminal)
        var combinedRuns = mergeCollabRuns(primary: activeRuns, secondary: terminalRuns)

        guard let room = selectedConversationId,
              ordinaryRoomIds.contains(room),
              HubProfile.isValidConversationId(room)
        else {
            try ensureNotRevoked(domainEpoch: startDomainEpoch)
            return HubCollabFeed(runs: combinedRuns, threads: [], detail: nil, serverTimeMs: serverTimeMs)
        }

        let scopedRunsResponse = try await authorizedRequest(
            path: "collab/runs",
            method: "GET",
            queryItems: [
                URLQueryItem(name: "sourceConversationId", value: room),
                URLQueryItem(name: "limit", value: "200")
            ],
            body: nil,
            idempotencyKey: nil,
            isCollabEndpoint: true,
            isCollabDiscoveryEndpoint: true,
            scopedConversationId: nil
        )
        try ensureNotRevoked(domainEpoch: startDomainEpoch, conversationId: room, roomEpoch: startRoomEpoch)
        try checkResponseOwnership(scopedRunsResponse)
        guard (scopedRunsResponse["ok"] as? Bool) == true else {
            throw HubClientError.malformedResponse("Malformed room-scoped collab/runs response")
        }
        let scopedRuns = try parseCollabRuns(scopedRunsResponse["runs"], allowedRooms: [room])

        let threadsResponse = try await authorizedRequest(
            path: "collab/threads",
            method: "GET",
            queryItems: [
                URLQueryItem(name: "sourceConversationId", value: room),
                URLQueryItem(name: "includeLegacy", value: "true"),
                URLQueryItem(name: "limit", value: "200")
            ],
            body: nil,
            idempotencyKey: nil,
            isCollabEndpoint: true,
            isCollabDiscoveryEndpoint: true,
            scopedConversationId: nil
        )
        try ensureNotRevoked(domainEpoch: startDomainEpoch, conversationId: room, roomEpoch: startRoomEpoch)
        try checkResponseOwnership(threadsResponse)
        guard (threadsResponse["ok"] as? Bool) == true else {
            throw HubClientError.malformedResponse("Malformed collab/threads response")
        }
        let threads = try parseCollabThreads(threadsResponse["threads"], allowedRooms: [room])

        let labelsByThreadId = Dictionary(uniqueKeysWithValues: threads.compactMap { thread in
            thread.topicLabel.map { (thread.collabThreadId, $0) }
        })
        let otherOrActiveRuns = combinedRuns.filter { $0.sourceConversationId != room || $0.isActive }
        combinedRuns = mergeCollabRuns(primary: scopedRuns, secondary: otherOrActiveRuns).map { run in
            var copy = run
            if copy.topicLabel == nil, let label = labelsByThreadId[run.collabThreadId] {
                copy.topicLabel = label
            }
            return copy
        }

        var detail: HubCollabThreadDetail?
        if let selectedThreadId,
           let expectedThread = threads.first(where: { $0.collabThreadId == selectedThreadId })
        {
            detail = try await fetchCollabThreadDetailInternal(
                expectedThread: expectedThread,
                startDomainEpoch: startDomainEpoch,
                startRoomEpoch: startRoomEpoch
            )
        }

        try ensureNotRevoked(domainEpoch: startDomainEpoch, conversationId: room, roomEpoch: startRoomEpoch)
        return HubCollabFeed(
            runs: combinedRuns,
            threads: threads,
            detail: detail,
            serverTimeMs: serverTimeMs
        )
    }

    public func fetchCollabThreadDetail(expectedThread: HubCollabThread) async throws -> HubCollabThreadDetail {
        let startDomainEpoch = domainEpoch
        let startRoomEpoch = revokedRoomEpochs[expectedThread.sourceConversationId] ?? 0
        return try await fetchCollabThreadDetailInternal(
            expectedThread: expectedThread,
            startDomainEpoch: startDomainEpoch,
            startRoomEpoch: startRoomEpoch
        )
    }

    private func fetchCollabThreadDetailInternal(
        expectedThread: HubCollabThread,
        startDomainEpoch: UInt64,
        startRoomEpoch: UInt64?
    ) async throws -> HubCollabThreadDetail {
        guard HubProfile.isValidResourceId(expectedThread.collabThreadId) else {
            throw HubClientError.malformedResponse("Invalid collabThreadId")
        }
        let response = try await authorizedRequest(
            path: "collab/threads/\(expectedThread.collabThreadId)",
            method: "GET",
            queryItems: [
                URLQueryItem(name: "includeTurns", value: "true"),
                URLQueryItem(name: "runsLimit", value: "200")
            ],
            body: nil,
            idempotencyKey: nil,
            isCollabEndpoint: true,
            scopedConversationId: nil
        )
        try ensureNotRevoked(
            domainEpoch: startDomainEpoch,
            conversationId: expectedThread.sourceConversationId,
            roomEpoch: startRoomEpoch
        )
        try checkResponseOwnership(response)
        guard (response["ok"] as? Bool) == true,
              let threadObj = response["thread"] as? [String: Any],
              let parsedThread = parseCollabThreadObject(
                threadObj,
                allowedRooms: [expectedThread.sourceConversationId]
              ),
              parsedThread.topic == expectedThread.topic,
              parsedThread.backingConversationId == expectedThread.backingConversationId
        else {
            throw HubClientError.malformedResponse("Collab thread detail ownership or topic mismatch")
        }

        let runs = try parseCollabRuns(
            response["runs"],
            allowedRooms: [parsedThread.sourceConversationId]
        ).map { run -> HubCollabRun in
            guard run.topic == parsedThread.topic else {
                throw HubClientError.malformedResponse("Collab thread detail contains foreign run topic")
            }
            var copy = run
            if copy.topicLabel == nil {
                copy.topicLabel = parsedThread.topicLabel
            }
            return copy
        }

        var targetAnswers: [String: String] = [:]
        var legacyArchiveTurns: [HubCollabArchiveTurn] = []
        if let rawMessages = response["messages"] as? [Any] {
            for item in rawMessages {
                guard let msgObj = item as? [String: Any],
                      let convId = msgObj["conversationId"] as? String,
                      convId == parsedThread.backingConversationId
                else {
                    continue
                }
                let status = (msgObj["status"] as? String)?.lowercased() ?? "active"
                guard status == "active" else { continue }
                guard let msgId = msgObj["messageId"] as? String, !msgId.isEmpty,
                      let text = msgObj["text"] as? String
                else {
                    continue
                }
                if let authorRoute = parseBotRoute(msgObj["authorRoute"]),
                   authorRoute == parsedThread.targetRoute
                {
                    targetAnswers[msgId] = text
                }
                if parsedThread.isLegacy && runs.isEmpty {
                    let authorName = (msgObj["authorDisplayName"] as? String)
                        ?? (msgObj["authorId"] as? String)
                        ?? "Bot"
                    let metadata = parseMessageMetadata(msgObj["metadata"])
                    let authorRole = (msgObj["authorKind"] as? String) ?? (msgObj["role"] as? String)
                    let displayText = HubCollabProtocolFilter.isInternalProtocolMessage(
                        metadataKind: metadata.kind,
                        authorRole: authorRole
                    ) ? HubCollabProtocolFilter.redactedProtocolPlaceholder : text
                    legacyArchiveTurns.append(
                        HubCollabArchiveTurn(
                            id: msgId,
                            authorDisplayName: authorName,
                            text: displayText,
                            createdAtMs: int64Value(msgObj["createdAtMs"])
                        )
                    )
                }
            }
        }

        var validatedMemory: HubCollabThreadMemory?
        if let memObj = response["memory"] as? [String: Any] {
            if let parsedMemory = parseCollabThreadMemory(memObj),
               parsedMemory.collabThreadId == parsedThread.collabThreadId,
               parsedMemory.collabScopeKey == parsedThread.collabScopeKey,
               parsedMemory.entries.allSatisfy({ $0.collabThreadId == parsedThread.collabThreadId })
            {
                validatedMemory = parsedMemory
            }
        }

        return HubCollabThreadDetail(
            thread: parsedThread,
            runs: runs,
            targetAnswersByMessageId: targetAnswers,
            legacyArchiveTurns: legacyArchiveTurns,
            memory: validatedMemory
        )
    }

    /// Server-authorized cancellation of an active collaboration run.
    /// Never mutates local state optimistically; requires `sync:write` and server confirmation first.
    @discardableResult
    public func cancelCollabRun(
        run: HubCollabRun,
        reason: String? = nil,
        idempotencyKey: String = UUID().uuidString
    ) async throws -> HubCollabRun {
        try requireCollabWriteCapability(sourceConversationId: run.sourceConversationId)
        guard HubProfile.isValidResourceId(run.runId) else {
            throw HubClientError.malformedResponse("Invalid runId")
        }
        guard run.isActive else {
            throw HubClientError.collabConflict(code: "RUN_ALREADY_TERMINAL", message: "Run is already terminal")
        }
        let startDomainEpoch = domainEpoch
        var body: [String: Any] = ["idempotencyKey": idempotencyKey]
        if let reason = reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
            body["reason"] = reason
        }
        let response = try await authorizedRequest(
            path: "collab/runs/\(run.runId)/cancel",
            method: "POST",
            queryItems: [],
            body: body,
            idempotencyKey: idempotencyKey,
            isCollabEndpoint: true,
            scopedConversationId: nil
        )
        try ensureNotRevoked(domainEpoch: startDomainEpoch)
        try checkResponseOwnership(response)
        guard (response["ok"] as? Bool) == true,
              let runObj = response["run"] as? [String: Any],
              let parsed = parseCollabRunObject(runObj, allowedRooms: [run.sourceConversationId])
        else {
            throw HubClientError.malformedResponse("Malformed cancel collab run response")
        }
        return parsed
    }

    /// Server-authorized retry of a retryable terminal collaboration run.
    /// Requires `sync:write` and a fresh `retryIdempotencyKey`; never mutates local state before server confirms.
    @discardableResult
    public func retryCollabRun(
        run: HubCollabRun,
        retryIdempotencyKey: String = UUID().uuidString,
        topicKey: String? = nil
    ) async throws -> HubCollabRun {
        try requireCollabWriteCapability(sourceConversationId: run.sourceConversationId)
        guard HubProfile.isValidResourceId(run.runId) else {
            throw HubClientError.malformedResponse("Invalid runId")
        }
        guard run.canRetry else {
            throw HubClientError.collabConflict(code: "RUN_NOT_RETRYABLE", message: "Run is not retryable")
        }
        let trimmedKey = retryIdempotencyKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedKey.isEmpty else {
            throw HubClientError.malformedResponse("retryIdempotencyKey is required")
        }
        let startDomainEpoch = domainEpoch
        var body: [String: Any] = ["retryIdempotencyKey": trimmedKey]
        if let topicKey = topicKey?.trimmingCharacters(in: .whitespacesAndNewlines), !topicKey.isEmpty {
            body["topicKey"] = topicKey
        }
        let response = try await authorizedRequest(
            path: "collab/runs/\(run.runId)/retry",
            method: "POST",
            queryItems: [],
            body: body,
            idempotencyKey: trimmedKey,
            isCollabEndpoint: true,
            scopedConversationId: nil
        )
        try ensureNotRevoked(domainEpoch: startDomainEpoch)
        try checkResponseOwnership(response)
        guard (response["ok"] as? Bool) == true,
              let runObj = response["run"] as? [String: Any],
              let parsed = parseCollabRunObject(runObj, allowedRooms: [run.sourceConversationId])
        else {
            throw HubClientError.malformedResponse("Malformed retry collab run response")
        }
        return parsed
    }

    @discardableResult
    public func archiveCollabThread(
        thread: HubCollabThread,
        reason: String? = nil,
        idempotencyKey: String = UUID().uuidString
    ) async throws -> HubCollabThread {
        try requireCollabWriteCapability(sourceConversationId: thread.sourceConversationId)
        guard !thread.isLegacy else {
            throw HubClientError.collabConflict(code: "LEGACY_THREAD_READ_ONLY", message: "Legacy archive is read-only")
        }
        guard thread.ownsTopic(accountId: state.profile.accountId) else {
            throw HubClientError.collabOwnershipRequired("仅主题发起账号可归档协作主题")
        }
        guard thread.status == .active else {
            throw HubClientError.collabConflict(code: "INVALID_THREAD_STATE", message: "Thread is not active")
        }
        guard HubProfile.isValidResourceId(thread.collabThreadId) else {
            throw HubClientError.malformedResponse("Invalid collabThreadId")
        }
        let startDomainEpoch = domainEpoch
        var body: [String: Any] = ["idempotencyKey": idempotencyKey]
        if let reason = reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
            body["reason"] = reason
        }
        let response = try await authorizedRequest(
            path: "collab/threads/\(thread.collabThreadId)/archive",
            method: "POST",
            queryItems: [],
            body: body,
            idempotencyKey: idempotencyKey,
            isCollabEndpoint: true,
            scopedConversationId: nil
        )
        try ensureNotRevoked(domainEpoch: startDomainEpoch)
        try checkResponseOwnership(response)
        guard (response["ok"] as? Bool) == true,
              let threadObj = response["thread"] as? [String: Any],
              let parsed = parseCollabThreadObject(threadObj, allowedRooms: [thread.sourceConversationId])
        else {
            throw HubClientError.malformedResponse("Malformed archive collab thread response")
        }
        return parsed
    }

    @discardableResult
    public func reopenCollabThread(
        thread: HubCollabThread,
        idempotencyKey: String = UUID().uuidString
    ) async throws -> HubCollabThread {
        try requireCollabWriteCapability(sourceConversationId: thread.sourceConversationId)
        guard !thread.isLegacy else {
            throw HubClientError.collabConflict(code: "LEGACY_THREAD_READ_ONLY", message: "Legacy archive is read-only")
        }
        guard thread.ownsTopic(accountId: state.profile.accountId) else {
            throw HubClientError.collabOwnershipRequired("仅主题发起账号可重开协作主题")
        }
        guard thread.status == .archived else {
            throw HubClientError.collabConflict(code: "INVALID_THREAD_STATE", message: "Only archived threads can be reopened")
        }
        guard HubProfile.isValidResourceId(thread.collabThreadId) else {
            throw HubClientError.malformedResponse("Invalid collabThreadId")
        }
        let startDomainEpoch = domainEpoch
        let response = try await authorizedRequest(
            path: "collab/threads/\(thread.collabThreadId)/reopen",
            method: "POST",
            queryItems: [],
            body: [:],
            idempotencyKey: idempotencyKey,
            isCollabEndpoint: true,
            scopedConversationId: nil
        )
        try ensureNotRevoked(domainEpoch: startDomainEpoch)
        try checkResponseOwnership(response)
        guard (response["ok"] as? Bool) == true,
              let threadObj = response["thread"] as? [String: Any],
              let parsed = parseCollabThreadObject(threadObj, allowedRooms: [thread.sourceConversationId])
        else {
            throw HubClientError.malformedResponse("Malformed reopen collab thread response")
        }
        return parsed
    }

    @discardableResult
    public func createCollabThread(
        sourceConversationId: String,
        callerRoute: HubBotRoute,
        targetRoute: HubBotRoute,
        topicKey: String? = nil,
        topicLabel: String,
        idempotencyKey: String = UUID().uuidString
    ) async throws -> HubCollabThread {
        try requireCollabWriteCapability(sourceConversationId: sourceConversationId)
        let trimmedLabel = topicLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedLabel.isEmpty, trimmedLabel.count <= 80 else {
            throw HubClientError.malformedResponse("topicLabel must be 1...80 characters")
        }
        guard callerRoute.isValid, targetRoute.isValid,
              callerRoute.hubId == state.profile.hubId,
              targetRoute.hubId == state.profile.hubId
        else {
            throw HubClientError.invalidProfile("Collab thread route hubId mismatch")
        }
        guard callerRoute.accountId == state.profile.accountId else {
            throw HubClientError.collabOwnershipRequired("不能以他人账号身份创建协作主题")
        }
        let resolvedTopicKey = (topicKey?.trimmingCharacters(in: .whitespacesAndNewlines))
            .flatMap { $0.isEmpty ? nil : $0 } ?? "topic_\(UUID().uuidString.lowercased())"
        let startDomainEpoch = domainEpoch
        let body: [String: Any] = [
            "sourceConversationId": sourceConversationId,
            "callerRoute": [
                "hubId": callerRoute.hubId,
                "providerId": callerRoute.providerId,
                "accountId": callerRoute.accountId,
                "botId": callerRoute.botId
            ],
            "targetRoute": [
                "hubId": targetRoute.hubId,
                "providerId": targetRoute.providerId,
                "accountId": targetRoute.accountId,
                "botId": targetRoute.botId
            ],
            "topicKey": resolvedTopicKey,
            "topicLabel": trimmedLabel,
            "idempotencyKey": idempotencyKey
        ]
        let response = try await authorizedRequest(
            path: "collab/threads",
            method: "POST",
            queryItems: [],
            body: body,
            idempotencyKey: idempotencyKey,
            isCollabEndpoint: true,
            scopedConversationId: nil
        )
        try ensureNotRevoked(domainEpoch: startDomainEpoch)
        try checkResponseOwnership(response)
        guard (response["ok"] as? Bool) == true,
              let threadObj = response["thread"] as? [String: Any],
              let parsed = parseCollabThreadObject(threadObj, allowedRooms: [sourceConversationId])
        else {
            throw HubClientError.malformedResponse("Malformed create collab thread response")
        }
        return parsed
    }

    // MARK: - 10. Collaboration Notification Deduplication & Mute State

    public func setCollabNotificationsMuted(_ muted: Bool) throws {
        var next = state
        next.collabNotificationsMuted = muted
        try persist(next)
    }

    public func evaluateCollabNotificationCandidates(
        feed: HubCollabFeed,
        eventId: String?
    ) -> CollabNotificationEvaluation {
        let trimmedEventId = eventId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let isDupEvent: Bool
        if let trimmedEventId, !trimmedEventId.isEmpty {
            isDupEvent = state.notifiedCollabEventIds.contains(trimmedEventId)
        } else {
            isDupEvent = false
        }

        let terminalIds = feed.runs
            .filter(\.isTerminal)
            .map(\.runId)
        let knownRunIds = Set(state.notifiedCollabRunIds)
        let unseenTerminalIds = terminalIds.filter { !knownRunIds.contains($0) }

        return CollabNotificationEvaluation(
            pendingRunIds: unseenTerminalIds,
            isBaselineInitialization: !state.hasInitializedCollabNotificationBaseline,
            isMuted: state.collabNotificationsMuted,
            isDuplicateEvent: isDupEvent,
            domainEpoch: domainEpoch
        )
    }

    /// Commits notification deduplication ledger ONLY when delivery succeeded, baseline initialized,
    /// or domain is muted. When permission is denied or system delivery fails, `runIds` are intentionally
    /// NOT recorded as delivered so the client never pretends delivery succeeded.
    public func commitCollabNotificationOutcome(
        runIds: [String],
        eventId: String?,
        didDeliver: Bool,
        isBaselineInitialization: Bool,
        isMuted: Bool,
        expectedDomainEpoch: UInt64
    ) {
        guard domainEpoch == expectedDomainEpoch, state.grant != nil else { return }
        guard didDeliver || isBaselineInitialization || isMuted else { return }

        var next = state
        if isBaselineInitialization {
            next.hasInitializedCollabNotificationBaseline = true
        }
        if !runIds.isEmpty {
            var existingSet = Set(next.notifiedCollabRunIds)
            for runId in runIds where !runId.isEmpty && existingSet.insert(runId).inserted {
                next.notifiedCollabRunIds.append(runId)
            }
            if next.notifiedCollabRunIds.count > HubProtocolConstants.maxNotifiedCollabRunIds {
                next.notifiedCollabRunIds.removeFirst(
                    next.notifiedCollabRunIds.count - HubProtocolConstants.maxNotifiedCollabRunIds
                )
            }
        }
        if let trimmedEvent = eventId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !trimmedEvent.isEmpty,
           !next.notifiedCollabEventIds.contains(trimmedEvent)
        {
            next.notifiedCollabEventIds.append(trimmedEvent)
            if next.notifiedCollabEventIds.count > HubProtocolConstants.maxNotifiedCollabEventIds {
                next.notifiedCollabEventIds.removeFirst(
                    next.notifiedCollabEventIds.count - HubProtocolConstants.maxNotifiedCollabEventIds
                )
            }
        }
        try? persist(next)
    }

    // MARK: - 11. WebSocket Ticket & Revocation Handling

    public func issueWebSocketTicket(ttlMs: Int64 = 15_000) async throws -> String {
        if clockOffsetMs == nil {
            _ = try await probe()
        }
        guard !state.blocked else {
            throw HubClientError.hubBlocked(state.blockReason ?? "Blocked")
        }
        let response = try await authorizedRequest(
            path: "ws/tickets",
            method: "POST",
            queryItems: [],
            body: ["ttlMs": ttlMs],
            idempotencyKey: nil,
            scopedConversationId: nil
        )
        guard let ticket = response["ticket"] as? String, !ticket.isEmpty else {
            throw HubClientError.malformedResponse("Missing ticket in ws/tickets response")
        }
        return ticket
    }

    /// Applies terminal WebSocket revocation signals strictly within this `(hubId, accountId)` domain.
    /// Does NOT prematurely advance `lastConfigSeq` before authenticated previews refresh succeeds.
    public func handleWebSocketSignal(_ signal: HubWsSignal, subscribedConversationId: String?) {
        switch signal {
        case .userDisabled(let reason):
            invalidateCurrentDomainCredentials(
                restriction: HubAuthErrorDescriptor.describe(rawCode: reason)
            )
        case .deviceRevoked(let reason):
            invalidateCurrentDomainCredentials(
                restriction: HubAuthErrorDescriptor.describe(rawCode: reason)
            )
        case .membershipRevoked:
            if let convId = subscribedConversationId {
                invalidateRevokedRoom(convId)
            }
        case .ready, .configRefreshRequired, .pong, .pingReceived, .roomEvent, .collabEvent, .ignored, .disconnected:
            break
        }
    }

    public func invalidateCurrentDomainCredentials(restriction: HubAuthErrorDescriptor? = nil) {
        domainEpoch &+= 1
        lastNodeNotice = nil
        store.clearCredentials(
            hubId: state.profile.hubId,
            accountId: state.profile.accountId,
            restriction: restriction
        )
        if let reloaded = store.loadDomain(hubId: state.profile.hubId, accountId: state.profile.accountId) {
            state = reloaded
        } else {
            var cleanProfile = state.profile
            cleanProfile.revision = ""
            state = HubDomainState(profile: cleanProfile, authRestriction: restriction)
        }
    }

    public func invalidateRevokedRoom(_ conversationId: String) {
        revokedRoomEpochs[conversationId, default: 0] &+= 1
        for pending in state.queue where pending.conversationId == conversationId {
            deleteBlobs(for: pending)
        }
        var next = state
        next.previews.removeAll { $0.conversationId == conversationId }
        next.snapshots.removeValue(forKey: conversationId)
        next.queue.removeAll { $0.conversationId == conversationId }
        next.lastReadMessageId.removeValue(forKey: conversationId)
        next.lastReadSeqByConversation.removeValue(forKey: conversationId)
        next.readAnchors.removeValue(forKey: conversationId)
        try? persist(next)
    }

    /// Exposes current revocation epoch so `HubStore` can drop stale async/WS callbacks.
    public func currentDomainEpoch() -> UInt64 {
        domainEpoch
    }

    // MARK: - Internal Transport & Ownership Helpers

    private func ensureNotRevoked(
        domainEpoch expectedDomainEpoch: UInt64,
        conversationId: String? = nil,
        roomEpoch expectedRoomEpoch: UInt64? = nil
    ) throws {
        guard domainEpoch == expectedDomainEpoch, state.grant != nil else {
            throw HubClientError.deviceRevoked(code: "stale_after_revocation")
        }
        if let conversationId, let expectedRoomEpoch {
            let currentRoomEpoch = revokedRoomEpochs[conversationId] ?? 0
            guard currentRoomEpoch == expectedRoomEpoch else {
                throw HubClientError.membershipRevoked(conversationId: conversationId)
            }
        }
    }

    private func requireCollabWriteCapability(sourceConversationId: String) throws {
        guard !state.blocked else {
            throw HubClientError.hubBlocked(state.blockReason ?? "Blocked")
        }
        guard let grant = state.grant else {
            throw HubClientError.notAuthenticated
        }
        guard grant.hasSyncWrite else {
            throw HubClientError.syncWriteScopeRequired
        }
        guard HubProfile.isValidConversationId(sourceConversationId),
              state.ordinaryPreviews.contains(where: { $0.conversationId == sourceConversationId })
        else {
            throw HubClientError.roomNotFound(sourceConversationId)
        }
    }

    private func isAuthorizedSharedGroupRoom(_ conversationId: String) -> Bool {
        if let snapshot = state.snapshots[conversationId] {
            return isSharedGroupAuthorized(kind: snapshot.conversationKind)
        }
        if let preview = state.ordinaryPreviews.first(where: { $0.conversationId == conversationId }) {
            return isSharedGroupAuthorized(kind: preview.kind)
        }
        return false
    }

    private func isSharedGroupAuthorized(kind: String?) -> Bool {
        state.isCrossAccountAuthorized && kind == "group"
    }

    private func validateCachedSnapshotPolicy(_ snapshot: HubConversationSnapshot) throws {
        if let creatorAccount = snapshot.conversationAccountId,
           creatorAccount != state.profile.accountId
        {
            guard isSharedGroupAuthorized(kind: snapshot.conversationKind) else {
                throw HubClientError.policyConfirmationMismatch(
                    reason: "Cross-account group policy is no longer authorized for cached snapshot"
                )
            }
        }
    }

    private func checkResourceOwnership(
        _ object: [String: Any],
        expectedConversationId: String,
        allowCrossAccountCreator: Bool,
        requireAccountId: Bool = false
    ) throws {
        if let rawHubId = object["hubId"] {
            guard let hubId = rawHubId as? String, !hubId.isEmpty, hubId == state.profile.hubId else {
                throw HubClientError.hubIdentityMismatch(
                    expected: state.profile.hubId,
                    actual: rawHubId as? String
                )
            }
        }
        guard let convId = object["conversationId"] as? String,
              !convId.isEmpty,
              convId == expectedConversationId
        else {
            throw HubClientError.malformedResponse("Resource conversationId mismatch")
        }
        if let rawAccountId = object["accountId"] {
            guard let accountId = rawAccountId as? String, !accountId.isEmpty else {
                throw HubClientError.malformedResponse("Resource accountId must be non-empty")
            }
            if !allowCrossAccountCreator && accountId != state.profile.accountId {
                throw HubClientError.malformedResponse("Resource accountId mismatch (cross-account denied)")
            }
        } else if requireAccountId {
            throw HubClientError.malformedResponse("Missing required resource accountId")
        }
    }

    private func isFatalTransportOrAuthError(_ error: Error) -> Bool {
        if error is CancellationError { return true }
        if let hubError = error as? HubClientError {
            switch hubError {
            case .unauthorized, .replayDetected, .tokenExpired, .deviceRevoked, .membershipRevoked,
                 .hubIdentityMismatch, .unsafeEndpoint, .notAuthenticated,
                 .hubBlocked, .clientVersionUnsupported, .incompatibleProtocol,
                 .clockSkewExceeded, .policyConfirmationMismatch:
                return true
            default:
                return false
            }
        }
        if let urlError = error as? URLError {
            switch urlError.code {
            case .cancelled, .secureConnectionFailed, .serverCertificateHasBadDate,
                 .serverCertificateUntrusted, .serverCertificateHasUnknownRoot,
                 .serverCertificateNotYetValid, .clientCertificateRejected, .clientCertificateRequired:
                return true
            default:
                return false
            }
        }
        return false
    }

    private func deleteBlobs(for pending: HubPendingMessage) {
        for att in pending.attachments {
            store.deletePendingAttachmentBlob(
                hubId: state.profile.hubId,
                accountId: state.profile.accountId,
                uploadKey: att.uploadKey
            )
        }
    }

    private func authorizedRequest(
        path: String,
        method: String,
        queryItems: [URLQueryItem],
        body: [String: Any]?,
        idempotencyKey: String?,
        isAttachmentEndpoint: Bool = false,
        isCollabEndpoint: Bool = false,
        isCollabDiscoveryEndpoint: Bool = false,
        maxResponseBytes: Int = HubProtocolConstants.maxPayloadBytes,
        scopedConversationId: String?
    ) async throws -> [String: Any] {
        let token = try await validAccessToken(forceRefresh: false)
        do {
            return try await rawRequest(
                path: path,
                method: method,
                queryItems: queryItems,
                bearer: token,
                body: body,
                idempotencyKey: idempotencyKey,
                extraHeaders: [:],
                isRefreshEndpoint: false,
                isPairingEndpoint: false,
                isAttachmentEndpoint: isAttachmentEndpoint,
                isCollabEndpoint: isCollabEndpoint,
                isCollabDiscoveryEndpoint: isCollabDiscoveryEndpoint,
                maxResponseBytes: maxResponseBytes,
                scopedConversationId: scopedConversationId
            )
        } catch HubClientError.unauthorized, HubClientError.tokenExpired {
            // Normal 401 / 4401 or TOKEN_EXPIRED: preserve credentials and perform ONE refresh rotation before retrying.
            let rotated = try await validAccessToken(forceRefresh: true)
            return try await rawRequest(
                path: path,
                method: method,
                queryItems: queryItems,
                bearer: rotated,
                body: body,
                idempotencyKey: idempotencyKey,
                extraHeaders: [:],
                isRefreshEndpoint: false,
                isPairingEndpoint: false,
                isAttachmentEndpoint: isAttachmentEndpoint,
                isCollabEndpoint: isCollabEndpoint,
                isCollabDiscoveryEndpoint: isCollabDiscoveryEndpoint,
                maxResponseBytes: maxResponseBytes,
                scopedConversationId: scopedConversationId
            )
        }
    }

    private func validAccessToken(forceRefresh: Bool) async throws -> String {
        guard let grant = state.grant else {
            throw HubClientError.notAuthenticated
        }
        let remainingMs = grant.accessExpiresAtMs - currentServerNowMs()
        let needsRefresh = forceRefresh
            || remainingMs <= HubProtocolConstants.refreshLeewayMs
            || remainingMs > HubProtocolConstants.maxAccessTokenTtlMs
        if needsRefresh {
            let refreshed = try await refreshSession()
            return refreshed.accessToken
        }
        return grant.accessToken
    }

    private func rawRequest(
        path: String,
        method: String,
        queryItems: [URLQueryItem],
        bearer: String?,
        body: [String: Any]?,
        idempotencyKey: String?,
        extraHeaders: [String: String],
        isRefreshEndpoint: Bool,
        isPairingEndpoint: Bool,
        isAttachmentEndpoint: Bool,
        isCollabEndpoint: Bool = false,
        isCollabDiscoveryEndpoint: Bool = false,
        maxResponseBytes: Int,
        scopedConversationId: String?
    ) async throws -> [String: Any] {
        var url = baseURL.appendingPathComponent("api/hub/v1")
        for segment in path.split(separator: "/") {
            url.appendPathComponent(String(segment))
        }
        if !queryItems.isEmpty {
            guard var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
                throw HubClientError.unsafeEndpoint("Failed to construct URL components")
            }
            comps.queryItems = queryItems
            guard let built = comps.url else {
                throw HubClientError.unsafeEndpoint("Failed to construct query URL")
            }
            url = built
        }

        _ = try HubTransportSecurity.validateRequestURL(url, allowLoopback: state.profile.allowLoopbackHttp)

        var request = URLRequest(url: url)
        let upperMethod = method.uppercased()
        request.httpMethod = upperMethod
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let bearer {
            request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        }
        if let idempotencyKey {
            request.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key")
        }
        for (k, v) in extraHeaders {
            request.setValue(v, forHTTPHeaderField: k)
        }
        // Always attach HTTP replay protection headers on mutating endpoints (even empty-body POSTs like /reopen).
        if upperMethod != "GET" && upperMethod != "HEAD" {
            request.setValue(String(currentServerNowMs()), forHTTPHeaderField: "X-Hub-Timestamp")
            request.setValue(UUID().uuidString, forHTTPHeaderField: "X-Hub-Nonce")
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body, options: [])
        }

        let (data, response) = try await session.data(for: request)
        guard data.count <= maxResponseBytes else {
            throw HubClientError.payloadTooLarge
        }
        guard let http = response as? HTTPURLResponse else {
            throw HubClientError.malformedResponse("Non-HTTP response")
        }

        let parsed = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any]
        let nestedError = parsed?["error"] as? [String: Any]
        let code = (parsed?["code"] as? String) ?? (nestedError?["code"] as? String)
        let lowerCode = code?.lowercased()
        let message = (parsed?["message"] as? String)
            ?? (nestedError?["message"] as? String)
            ?? (parsed?["error"] as? String)

        // Explicit account disablement always clears ONLY current (hubId, accountId) domain.
        if lowerCode == "user_disabled" || lowerCode == "account_disabled" {
            let descriptor = HubAuthErrorDescriptor.describe(
                rawCode: code ?? "USER_DISABLED",
                rawMessage: message,
                status: http.statusCode
            )
            if state.grant != nil {
                invalidateCurrentDomainCredentials(restriction: descriptor)
            }
            throw HubClientError.authRestricted(descriptor)
        }

        // Forced password change gate locks workspace access without wiping the session needed for /auth/password/change.
        if lowerCode == "must_change_password" || lowerCode == "password_change_required" {
            let descriptor = HubAuthErrorDescriptor.describe(
                rawCode: code ?? "MUST_CHANGE_PASSWORD",
                rawMessage: message,
                status: http.statusCode
            )
            if var user = state.currentUser {
                user.mustChangePassword = true
                var next = state
                next.currentUser = user
                try? persist(next)
            }
            throw HubClientError.authRestricted(descriptor)
        }

        // Explicit device/credential revocation always clears ONLY current (hubId, accountId) domain.
        if lowerCode == "device_revoked"
            || lowerCode == "credential_revoked"
            || lowerCode == "force_logout"
            || lowerCode == "token_revoked"
        {
            if state.grant != nil {
                invalidateCurrentDomainCredentials(
                    restriction: HubAuthErrorDescriptor.describe(rawCode: code ?? "DEVICE_REVOKED")
                )
            }
            throw HubClientError.deviceRevoked(code: code ?? "device_revoked")
        }

        // Non-auth endpoints surface 429 RATE_LIMITED with Retry-After without polluting authRestriction state.
        let isAuthEndpoint = path.hasPrefix("auth/") || isPairingEndpoint || isRefreshEndpoint
        if !isAuthEndpoint && (http.statusCode == 429 || lowerCode == "rate_limited") {
            let retryAfterHeader = http.value(forHTTPHeaderField: "Retry-After")
            let retrySeconds = retryAfterHeader.flatMap { Int($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
            throw HubClientError.rateLimited(retryAfterSeconds: retrySeconds)
        }

        if let structuredAuth = Self.mapStructuredAuthError(
            status: http.statusCode,
            rawCode: code,
            rawMessage: message
        ) {
            throw HubClientError.authRestricted(structuredAuth)
        }

        // 401 / 4401 handling differs strictly by endpoint and reason code.
        if http.statusCode == 401 || http.statusCode == 4401 {
            if isPairingEndpoint {
                throw HubClientError.invalidPairing
            }
            if isRefreshEndpoint {
                invalidateCurrentDomainCredentials()
                throw HubClientError.deviceRevoked(code: code ?? "refresh_unauthorized")
            }
            if lowerCode == "replay_detected" {
                throw HubClientError.replayDetected(message: message)
            }
            if lowerCode == "token_expired" {
                throw HubClientError.tokenExpired(message: message)
            }
            throw HubClientError.unauthorized
        }

        // Graceful degradation when connecting to an older Hub baseline that lacks /api/hub/v1/collab/* routes.
        if isCollabDiscoveryEndpoint && (http.statusCode == 404 || http.statusCode == 405 || http.statusCode == 501) {
            throw HubClientError.collabUnsupported
        }

        // 403 / 4403 handling:
        // - Explicit `membership_revoked` clears ONLY the revoked room.
        // - Attachment and collaboration endpoints with non-membership 403 degrade gracefully
        //   and NEVER clear session grant or origin room state.
        if http.statusCode == 403 || http.statusCode == 4403
            || lowerCode == "forbidden" || lowerCode == "membership_revoked"
        {
            if isAttachmentEndpoint && lowerCode != "membership_revoked" {
                if lowerCode == "insufficient_scope"
                    || (message?.lowercased().contains("attachment:read") == true)
                {
                    throw HubClientError.attachmentScopeRequired
                }
                throw HubClientError.attachmentAccessDenied(code: code, message: message)
            }
            if isCollabEndpoint && lowerCode != "membership_revoked" {
                if lowerCode == "insufficient_scope"
                    || (message?.lowercased().contains("sync:write") == true)
                {
                    throw HubClientError.syncWriteScopeRequired
                }
                throw HubClientError.collabPermissionDenied(code: code, message: message)
            }
            if let convId = scopedConversationId {
                invalidateRevokedRoom(convId)
                throw HubClientError.membershipRevoked(conversationId: convId)
            }
            throw HubClientError.httpRejected(status: http.statusCode, code: code, message: message)
        }

        if isCollabEndpoint && http.statusCode == 409 {
            throw HubClientError.collabConflict(code: code, message: message)
        }

        if http.statusCode == 404 && lowerCode == "message_unavailable" {
            throw HubClientError.messageUnavailable
        }

        if http.statusCode == 503 && code == "EXECUTION_NODE_OFFLINE" {
            let details = parsed?["details"] as? [String: Any]
            let queueable = (details?["queueable"] as? Bool) ?? false
            throw HubClientError.nodeOffline(queueable: queueable)
        }

        guard let parsed else {
            throw HubClientError.httpRejected(status: http.statusCode, code: nil, message: "Non-JSON response")
        }
        guard (200...299).contains(http.statusCode), (parsed["ok"] as? Bool) == true else {
            throw HubClientError.httpRejected(status: http.statusCode, code: code, message: message)
        }
        return parsed
    }

    private func acceptGrant(
        from data: [String: Any],
        previous: HubGrant?,
        fallbackScopes: [String]
    ) throws -> HubGrant {
        try checkResponseOwnership(data)
        guard let device = data["device"] as? [String: Any] else {
            throw HubClientError.invalidGrant(reason: "Missing device object")
        }
        guard (device["accountId"] as? String) == state.profile.accountId else {
            throw HubClientError.invalidGrant(reason: "Device accountId mismatch")
        }
        guard let deviceId = device["deviceId"] as? String, !deviceId.isEmpty,
              let fingerprint = device["deviceKeyFingerprint"] as? String, !fingerprint.isEmpty,
              let accessToken = data["accessToken"] as? String, !accessToken.isEmpty,
              let refreshToken = data["refreshToken"] as? String, !refreshToken.isEmpty,
              let expiresAtMs = int64Value(device["accessExpiresAtMs"])
        else {
            throw HubClientError.invalidGrant(reason: "Missing required credential fields")
        }

        let issuedKey = previous == nil ? "createdAtMs" : "lastSeenAtMs"
        guard let issuedAtMs = int64Value(device[issuedKey]) else {
            throw HubClientError.invalidGrant(reason: "Missing \(issuedKey)")
        }
        let maxTtl = HubProtocolConstants.maxAccessTokenTtlMs
        let ttlFromIssued = expiresAtMs - issuedAtMs
        let ttlFromNow = expiresAtMs - currentServerNowMs()
        guard (1...maxTtl).contains(ttlFromIssued), (1...maxTtl).contains(ttlFromNow) else {
            throw HubClientError.invalidGrant(reason: "Token TTL outside allowed 1...\(maxTtl)ms window")
        }

        if let previous {
            guard deviceId == previous.deviceId, fingerprint == previous.fingerprint else {
                throw HubClientError.invalidGrant(reason: "Refreshed grant changed device identity")
            }
        }

        let scopes = (device["scopes"] as? [Any])?.compactMap { $0 as? String } ?? fallbackScopes
        let grant = HubGrant(
            deviceId: deviceId,
            fingerprint: fingerprint,
            accessToken: accessToken,
            refreshToken: refreshToken,
            accessExpiresAtMs: expiresAtMs,
            grantedScopes: scopes
        )
        var next = state
        next.grant = grant
        next.authRestriction = nil
        try persist(next)
        return grant
    }

    private func checkResponseOwnership(
        _ object: [String: Any],
        expectedConversationId: String? = nil
    ) throws {
        if let rawHubId = object["hubId"] {
            guard let hubId = rawHubId as? String, hubId == state.profile.hubId else {
                throw HubClientError.hubIdentityMismatch(expected: state.profile.hubId, actual: rawHubId as? String)
            }
        }
        if let rawAccountId = object["accountId"] {
            guard let accountId = rawAccountId as? String, accountId == state.profile.accountId else {
                throw HubClientError.malformedResponse("Response accountId mismatch")
            }
        }
        if let expectedConv = expectedConversationId,
           let rawConvId = object["conversationId"]
        {
            guard let convId = rawConvId as? String, convId == expectedConv else {
                throw HubClientError.malformedResponse("Response conversationId mismatch")
            }
        }
    }

    private func removeQueuedMessage(clientMessageId: String) {
        var next = state
        next.queue.removeAll { $0.clientMessageId == clientMessageId }
        try? persist(next)
    }

    private func persistBlockedState(blocked: Bool, reason: String?) throws {
        var next = state
        next.blocked = blocked
        next.blockReason = reason
        try persist(next)
    }

    private func persist(_ next: HubDomainState) throws {
        try store.saveDomain(next)
        state = next
    }

    // MARK: - JSON Parsing Helpers

    private func int64Value(_ raw: Any?) -> Int64? {
        if let n = raw as? Int64 { return n }
        if let n = raw as? Int { return Int64(n) }
        if let n = raw as? NSNumber { return n.int64Value }
        if let s = raw as? String, let n = Int64(s) { return n }
        return nil
    }

    private func uint64Value(_ raw: Any?) -> UInt64? {
        if let n = raw as? UInt64 { return n }
        if let n = raw as? Int, n >= 0 { return UInt64(n) }
        if let n = raw as? Int64, n >= 0 { return UInt64(n) }
        if let n = raw as? NSNumber, n.int64Value >= 0 { return n.uint64Value }
        if let s = raw as? String, let n = UInt64(s) { return n }
        return nil
    }

    private func intValue(_ raw: Any?) -> Int? {
        if let n = raw as? Int { return n }
        if let n = raw as? NSNumber { return n.intValue }
        if let s = raw as? String, let n = Int(s) { return n }
        return nil
    }

    private func parseMentions(_ raw: Any?) -> [HubBotRoute] {
        guard let arr = raw as? [Any] else { return [] }
        return arr.compactMap { item in
            guard let obj = item as? [String: Any],
                  let hubId = obj["hubId"] as? String,
                  let providerId = obj["providerId"] as? String,
                  let accountId = obj["accountId"] as? String,
                  let botId = obj["botId"] as? String
            else {
                return nil
            }
            return HubBotRoute(hubId: hubId, providerId: providerId, accountId: accountId, botId: botId)
        }
    }

    private func parseAttachmentSummaries(
        _ raw: Any?,
        fallbackConversationId: String
    ) -> [HubAttachmentSummary] {
        guard let arr = raw as? [Any] else { return [] }
        return arr.compactMap { item in
            guard let obj = item as? [String: Any],
                  let attachmentId = obj["attachmentId"] as? String,
                  HubProfile.isValidResourceId(attachmentId)
            else {
                return nil
            }
            return HubAttachmentSummary(
                attachmentId: attachmentId,
                conversationId: (obj["conversationId"] as? String) ?? fallbackConversationId,
                accountId: obj["accountId"] as? String,
                name: (obj["name"] as? String) ?? "attachment",
                mimeType: (obj["mimeType"] as? String) ?? "application/octet-stream",
                sizeBytes: intValue(obj["sizeBytes"]),
                width: intValue(obj["width"]),
                height: intValue(obj["height"])
            )
        }
    }

    private func parseRoutingReceipts(_ raw: Any?) -> [HubRoutingReceipt] {
        guard let arr = raw as? [Any] else { return [] }
        return arr.compactMap { item in
            guard let obj = item as? [String: Any],
                  let status = obj["deliveryStatus"] as? String
            else {
                return nil
            }
            let target: HubBotRoute?
            if let t = obj["target"] as? [String: Any],
               let hubId = t["hubId"] as? String,
               let providerId = t["providerId"] as? String,
               let accountId = t["accountId"] as? String,
               let botId = t["botId"] as? String
            {
                target = HubBotRoute(hubId: hubId, providerId: providerId, accountId: accountId, botId: botId)
            } else {
                target = nil
            }
            return HubRoutingReceipt(target: target, deliveryStatus: status, reason: obj["reason"] as? String)
        }
    }

    private func parseMessageMetadata(_ raw: Any?) -> (kind: String?, collabRunId: String?, collabThreadId: String?) {
        guard let meta = raw as? [String: Any] else {
            return (nil, nil, nil)
        }
        return (
            kind: meta["kind"] as? String,
            collabRunId: (meta["collabRunId"] as? String) ?? (meta["runId"] as? String),
            collabThreadId: meta["collabThreadId"] as? String
        )
    }

    private func parseBotRoute(_ raw: Any?) -> HubBotRoute? {
        guard let obj = raw as? [String: Any],
              let hubId = obj["hubId"] as? String,
              let providerId = obj["providerId"] as? String,
              let accountId = obj["accountId"] as? String,
              let botId = obj["botId"] as? String
        else {
            return nil
        }
        let route = HubBotRoute(hubId: hubId, providerId: providerId, accountId: accountId, botId: botId)
        return route.isValid ? route : nil
    }

    private func parseCollabRuns(_ raw: Any?, allowedRooms: Set<String>) throws -> [HubCollabRun] {
        guard let arr = raw as? [Any] else {
            throw HubClientError.malformedResponse("Missing runs array")
        }
        var result: [HubCollabRun] = []
        result.reserveCapacity(arr.count)
        for item in arr {
            guard let obj = item as? [String: Any] else { continue }
            if let parsed = parseCollabRunObject(obj, allowedRooms: allowedRooms) {
                result.append(parsed)
            }
        }
        return result
    }

    private func parseCollabRunObject(_ obj: [String: Any], allowedRooms: Set<String>) -> HubCollabRun? {
        guard let hubId = obj["hubId"] as? String, hubId == state.profile.hubId,
              let runId = obj["runId"] as? String, HubProfile.isValidResourceId(runId),
              let threadId = obj["collabThreadId"] as? String, HubProfile.isValidResourceId(threadId),
              let scopeKey = obj["collabScopeKey"] as? String, !scopeKey.isEmpty,
              let sourceConvId = obj["sourceConversationId"] as? String,
              HubProfile.isValidConversationId(sourceConvId),
              allowedRooms.contains(sourceConvId),
              let topicKey = obj["topicKey"] as? String, !topicKey.isEmpty,
              let stateRaw = obj["state"] as? String,
              let runState = HubCollabRunState(wireValue: stateRaw),
              let callerRoute = parseBotRoute(obj["callerRoute"]),
              let targetRoute = parseBotRoute(obj["targetRoute"])
        else {
            return nil
        }

        // Four-tuple Hub boundary + cross-account shared group read boundary.
        guard callerRoute.hubId == state.profile.hubId,
              targetRoute.hubId == state.profile.hubId,
              callerRoute.accountId == state.profile.accountId || isAuthorizedSharedGroupRoom(sourceConvId)
        else {
            return nil
        }

        return HubCollabRun(
            runId: runId,
            hubId: hubId,
            collabThreadId: threadId,
            collabScopeKey: scopeKey,
            batchId: obj["batchId"] as? String,
            correlationId: obj["correlationId"] as? String,
            sourceConversationId: sourceConvId,
            sourceMessageId: (obj["sourceMessageId"] as? String) ?? "",
            callerRoute: callerRoute,
            callerDisplayName: (obj["callerDisplayName"] as? String) ?? callerRoute.botId,
            targetRoute: targetRoute,
            targetDisplayName: (obj["targetDisplayName"] as? String) ?? targetRoute.botId,
            targetAccountAlias: obj["targetAccountAlias"] as? String,
            topicKey: topicKey,
            topicLabel: obj["topicLabel"] as? String,
            turnIndex: uint64Value(obj["turnIndex"]) ?? 1,
            state: runState,
            stageLabel: (obj["stageLabel"] as? String) ?? runState.rawValue,
            retryOfRunId: obj["retryOfRunId"] as? String,
            retryable: (obj["retryable"] as? Bool) ?? false,
            errorCode: obj["errorCode"] as? String,
            errorMessage: obj["errorMessage"] as? String,
            recoveryAction: obj["recoveryAction"] as? String,
            nativeWebUrl: obj["nativeWebUrl"] as? String,
            coreQuestion: (obj["coreQuestion"] as? String) ?? "",
            replySummary: obj["replySummary"] as? String,
            outboundMessageId: obj["outboundMessageId"] as? String,
            inboundMessageId: obj["inboundMessageId"] as? String,
            contextAudit: parseCollabContextAudit(obj["contextAudit"]),
            createdAtMs: int64Value(obj["createdAtMs"]) ?? 0,
            startedAtMs: int64Value(obj["startedAtMs"]),
            updatedAtMs: int64Value(obj["updatedAtMs"]) ?? 0,
            completedAtMs: int64Value(obj["completedAtMs"])
        )
    }

    private func parseCollabThreads(_ raw: Any?, allowedRooms: Set<String>) throws -> [HubCollabThread] {
        guard let arr = raw as? [Any] else {
            throw HubClientError.malformedResponse("Missing threads array")
        }
        var result: [HubCollabThread] = []
        result.reserveCapacity(arr.count)
        for item in arr {
            guard let obj = item as? [String: Any] else { continue }
            if let parsed = parseCollabThreadObject(obj, allowedRooms: allowedRooms) {
                result.append(parsed)
            }
        }
        return result
    }

    private func parseCollabThreadObject(_ obj: [String: Any], allowedRooms: Set<String>) -> HubCollabThread? {
        guard obj["runId"] == nil,
              let hubId = obj["hubId"] as? String, hubId == state.profile.hubId,
              let threadId = obj["collabThreadId"] as? String, HubProfile.isValidResourceId(threadId),
              let scopeKey = obj["collabScopeKey"] as? String, !scopeKey.isEmpty,
              let sourceConvId = obj["sourceConversationId"] as? String,
              HubProfile.isValidConversationId(sourceConvId),
              allowedRooms.contains(sourceConvId),
              let backingConvId = obj["backingConversationId"] as? String,
              HubProfile.isValidConversationId(backingConvId),
              let topicKey = obj["topicKey"] as? String, !topicKey.isEmpty,
              let statusRaw = obj["status"] as? String,
              let status = HubCollabThreadStatus(rawValue: statusRaw),
              let callerRoute = parseBotRoute(obj["callerRoute"]),
              let targetRoute = parseBotRoute(obj["targetRoute"])
        else {
            return nil
        }

        guard callerRoute.hubId == state.profile.hubId,
              targetRoute.hubId == state.profile.hubId,
              callerRoute.accountId == state.profile.accountId || isAuthorizedSharedGroupRoom(sourceConvId)
        else {
            return nil
        }

        return HubCollabThread(
            collabThreadId: threadId,
            hubId: hubId,
            collabScopeKey: scopeKey,
            sourceConversationId: sourceConvId,
            backingConversationId: backingConvId,
            callerRoute: callerRoute,
            callerDisplayName: (obj["callerDisplayName"] as? String) ?? callerRoute.botId,
            targetRoute: targetRoute,
            targetDisplayName: (obj["targetDisplayName"] as? String) ?? targetRoute.botId,
            targetAccountAlias: obj["targetAccountAlias"] as? String,
            topicKey: topicKey,
            topicLabel: obj["topicLabel"] as? String,
            status: status,
            turnCount: uint64Value(obj["turnCount"]) ?? 0,
            memoryVersion: uint64Value(obj["memoryVersion"]) ?? 0,
            lastRunId: obj["lastRunId"] as? String,
            legacyDelegation: (obj["legacyDelegation"] as? Bool) ?? false,
            createdAtMs: int64Value(obj["createdAtMs"]) ?? 0,
            updatedAtMs: int64Value(obj["updatedAtMs"]) ?? 0,
            archivedAtMs: int64Value(obj["archivedAtMs"]),
            revokedAtMs: int64Value(obj["revokedAtMs"]),
            revokedReason: obj["revokedReason"] as? String
        )
    }

    private func parseCollabContextAudit(_ raw: Any?) -> HubCollabContextAudit? {
        guard let obj = raw as? [String: Any],
              let modeUsed = obj["modeUsed"] as? String,
              let memoryVersion = uint64Value(obj["memoryVersion"]),
              let recentTurnsIncluded = intValue(obj["recentTurnsIncluded"]),
              let estimatedTokens = intValue(obj["estimatedTokens"])
        else {
            return nil
        }
        let includedRunIds = (obj["includedRunIds"] as? [Any])?.compactMap { $0 as? String } ?? []
        return HubCollabContextAudit(
            modeUsed: modeUsed,
            includedRunIds: includedRunIds,
            memoryVersion: memoryVersion,
            recentTurnsIncluded: recentTurnsIncluded,
            estimatedTokens: estimatedTokens,
            transmittedBytes: intValue(obj["transmittedBytes"]) ?? 0,
            droppedExcerptCount: intValue(obj["droppedExcerptCount"]) ?? 0,
            droppedArtifactCount: intValue(obj["droppedArtifactCount"]) ?? 0,
            redactedSecretCount: intValue(obj["redactedSecretCount"]) ?? 0,
            includesFullUserDm: (obj["includesFullUserDm"] as? Bool) ?? false
        )
    }

    private func parseCollabThreadMemory(_ obj: [String: Any]) -> HubCollabThreadMemory? {
        guard let threadId = obj["collabThreadId"] as? String,
              let scopeKey = obj["collabScopeKey"] as? String,
              let version = uint64Value(obj["version"]),
              let coveredTurnCount = uint64Value(obj["coveredTurnCount"])
        else {
            return nil
        }
        let rawEntries = (obj["entries"] as? [Any]) ?? []
        var entries: [HubCollabThreadMemoryEntry] = []
        for item in rawEntries {
            guard let e = item as? [String: Any],
                  let entryId = e["entryId"] as? String,
                  let eThreadId = e["collabThreadId"] as? String,
                  let runId = e["runId"] as? String,
                  let turnIndex = uint64Value(e["turnIndex"]),
                  let coreAnswer = e["coreAnswer"] as? String
            else {
                continue
            }
            entries.append(
                HubCollabThreadMemoryEntry(
                    entryId: entryId,
                    collabThreadId: eThreadId,
                    runId: runId,
                    turnIndex: turnIndex,
                    coreQuestion: (e["coreQuestion"] as? String) ?? "",
                    coreAnswer: coreAnswer,
                    constraints: (e["constraints"] as? [Any])?.compactMap { $0 as? String } ?? [],
                    decisions: (e["decisions"] as? [Any])?.compactMap { $0 as? String } ?? [],
                    version: uint64Value(e["version"]) ?? 1,
                    updatedAtMs: int64Value(e["updatedAtMs"]) ?? 0
                )
            )
        }
        return HubCollabThreadMemory(
            version: version,
            collabThreadId: threadId,
            collabScopeKey: scopeKey,
            coveredTurnCount: coveredTurnCount,
            coveredSeq: uint64Value(obj["coveredSeq"]) ?? 0,
            entries: entries,
            updatedAtMs: int64Value(obj["updatedAtMs"]) ?? 0
        )
    }

    private func mergeCollabRuns(primary: [HubCollabRun], secondary: [HubCollabRun]) -> [HubCollabRun] {
        var seen = Set<String>()
        var merged: [HubCollabRun] = []
        merged.reserveCapacity(primary.count + secondary.count)
        for run in primary where seen.insert(run.runId).inserted {
            merged.append(run)
        }
        for run in secondary where seen.insert(run.runId).inserted {
            merged.append(run)
        }
        return merged.sorted { lhs, rhs in
            if lhs.updatedAtMs != rhs.updatedAtMs {
                return lhs.updatedAtMs > rhs.updatedAtMs
            }
            return lhs.runId > rhs.runId
        }
    }
}
