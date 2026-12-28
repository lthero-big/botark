import Foundation
import XCTest
@testable import BotArk

private final class AuthLockedBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Value

    init(_ value: Value) {
        self.value = value
    }

    @discardableResult
    func withLock<R>(_ body: (inout Value) -> R) -> R {
        lock.withLock { body(&value) }
    }
}

private final class HubAuthMockURLProtocol: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) throws -> (HTTPURLResponse, Data)

    private static let handlers = AuthLockedBox<[String: Handler]>([:])

    static func register(host: String, handler: @escaping Handler) {
        handlers.withLock { $0[host.lowercased()] = handler }
    }

    static func unregister(host: String) {
        handlers.withLock { $0.removeValue(forKey: host.lowercased()) }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let host = request.url?.host?.lowercased() ?? ""
        let handler = Self.handlers.withLock { $0[host] }
        guard let handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }
        do {
            let (response, data) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

private func authMockJSON(url: URL, status: Int = 200, body: [String: Any]) throws -> (HTTPURLResponse, Data) {
    let data = try JSONSerialization.data(withJSONObject: body, options: [])
    let response = HTTPURLResponse(
        url: url,
        statusCode: status,
        httpVersion: "HTTP/1.1",
        headerFields: ["Content-Type": "application/json"]
    )!
    return (response, data)
}

private func authMockBody(from request: URLRequest) -> [String: Any]? {
    var bodyData = request.httpBody
    if bodyData == nil, let stream = request.httpBodyStream {
        stream.open()
        defer { stream.close() }
        var collected = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: buffer.count)
            if read <= 0 { break }
            collected.append(buffer, count: read)
        }
        bodyData = collected
    }
    guard let data = bodyData else { return nil }
    return (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any]
}

private final class MockWebAuthSessionStarter: HubWebAuthSessionStarting, @unchecked Sendable {
    typealias Responder = @Sendable (URL, String) throws -> URL
    private let responder: Responder

    init(responder: @escaping Responder) {
        self.responder = responder
    }

    @MainActor
    func authenticate(url: URL, callbackURLScheme: String) async throws -> URL {
        try responder(url, callbackURLScheme)
    }
}

private final class NoOpHubNotificationPoster: HubNotificationPosting, @unchecked Sendable {
    private let removedPrefixes = AuthLockedBox<[String]>([])

    func authorizationStatus() async -> HubNotificationAuthorizationStatus { .denied }
    func requestAuthorization() async -> HubNotificationAuthorizationStatus { .denied }
    func post(_ request: HubNotificationRequest) async -> HubNotificationDeliveryResult {
        .deniedNotAuthorized(status: .denied)
    }
    func removeNotifications(forDomainPrefix prefix: String) async {
        removedPrefixes.withLock { $0.append(prefix) }
    }
    func recordedRemovedPrefixes() -> [String] {
        removedPrefixes.withLock { $0 }
    }
}

final class HubAuthAndOAuthTests: XCTestCase {
    private func makeMockSession() -> URLSession {
        HubTransportSecurity.makeSecureSession(protocolClasses: [HubAuthMockURLProtocol.self])
    }

    // MARK: - 1. Discovery & Default Hidden OAuth Buttons

    func testDiscoveryDefaultOAuthHiddenAndDynamicProviders() async throws {
        let host = "auth-methods-726.example.test"
        defer { HubAuthMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        let providersBox = AuthLockedBox<[String]>([])

        HubAuthMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            let providers = providersBox.withLock { $0 }
            if path.hasSuffix("/health") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-auth-726",
                    "hubVersion": "0.27.1",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [HubProtocolConstants.workspaceCapability],
                    "wsPath": "/api/hub/v1/ws",
                    "publicOrigin": "https://\(host)",
                    "serverTimeMs": now,
                    "auth": [
                        "selfRegistrationEnabled": false,
                        "registrationPolicy": "invite_only",
                        "oauthProviders": providers
                    ]
                ])
            }
            if path.hasSuffix("/auth/methods") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "selfRegistrationEnabled": false,
                    "registrationPolicy": "invite_only",
                    "oauthProviders": providers
                ])
            }
            return try authMockJSON(url: request.url!, status: 404, body: ["ok": false, "code": "NOT_FOUND"])
        }

        // Default: empty oauthProviders -> OAuth UI strictly hidden.
        let discoveredDefault = try await HubApiClient.discoverServer(
            endpointUrl: "https://\(host)",
            session: makeMockSession(),
            nowMs: { now }
        )
        XCTAssertEqual(discoveredDefault.serverInfo.hubId, "hub-auth-726")
        XCTAssertFalse(discoveredDefault.authMethods.selfRegistrationEnabled)
        XCTAssertEqual(discoveredDefault.authMethods.registrationPolicy, .inviteOnly)
        XCTAssertTrue(discoveredDefault.authMethods.oauthProviders.isEmpty)
        XCTAssertFalse(HubAuthViewLogic.shouldRenderOAuthSection(for: discoveredDefault.authMethods))

        // Enabled dynamically: Google + GitHub advertised -> both rendered.
        providersBox.withLock { $0 = ["google", "github"] }
        let discoveredEnabled = try await HubApiClient.discoverServer(
            endpointUrl: "https://\(host)",
            session: makeMockSession(),
            nowMs: { now }
        )
        XCTAssertEqual(discoveredEnabled.authMethods.oauthProviders, [.google, .github])
        XCTAssertTrue(HubAuthViewLogic.shouldRenderOAuthSection(for: discoveredEnabled.authMethods))
    }

    // MARK: - 2. Auto-Discover Email/Legacy Username Login, /auth/me, Self-Pairing & Logout

    func testAutoDiscoverLoginAuthMeSelfPairingAndSingleDomainLogout() async throws {
        let host = "auth-login-726.example.test"
        defer { HubAuthMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        let logoutCalled = AuthLockedBox(false)
        let seenLoginIdentifier = AuthLockedBox<String?>(nil)
        let seenLoginScopes = AuthLockedBox<[String]>([])

        HubAuthMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/health") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-prod-synth",
                    "hubVersion": "0.27.1",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [HubProtocolConstants.workspaceCapability],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/auth/methods") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "selfRegistrationEnabled": false,
                    "registrationPolicy": "invite_only",
                    "oauthProviders": []
                ])
            }
            if path.hasSuffix("/auth/login") {
                let body = authMockBody(from: request) ?? [:]
                let reqScopes = (body["requestedScopes"] as? [String]) ?? []
                seenLoginIdentifier.withLock { $0 = body["identifier"] as? String }
                seenLoginScopes.withLock { $0 = reqScopes }
                return try authMockJSON(url: request.url!, status: 200, body: [
                    "ok": true,
                    "hubId": "hub-prod-synth",
                    "accessToken": "synth-access-1",
                    "refreshToken": "synth-refresh-1",
                    "user": [
                        "userId": "usr_synth_alice",
                        "username": "alice_legacy",
                        "email": "alice@example.test",
                        "displayName": "Alice Synthetic",
                        "tenantId": "tenant_synth_a",
                        "accountId": "acct_synth_alice",
                        "role": "member",
                        "status": "active",
                        "mustChangePassword": false
                    ],
                    "device": [
                        "deviceId": "dev_ios_synth_1",
                        "accountId": "acct_synth_alice",
                        "deviceKeyFingerprint": "fp_ios_synth_1",
                        "createdAtMs": now,
                        "accessExpiresAtMs": now + 600_000,
                        "scopes": reqScopes
                    ]
                ])
            }
            if path.hasSuffix("/auth/me") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "hubId": "hub-prod-synth",
                    "user": [
                        "userId": "usr_synth_alice",
                        "username": "alice_legacy",
                        "email": "alice@example.test",
                        "displayName": "Alice Synthetic",
                        "tenantId": "tenant_synth_a",
                        "accountId": "acct_synth_alice",
                        "role": "admin",
                        "status": "active",
                        "mustChangePassword": false
                    ]
                ])
            }
            if path.hasSuffix("/auth/pairing/challenges") {
                // Mirror real Rust Hub (`server.rs`) nested `{ "ok": true, "challenge": { ... } }` shape.
                return try authMockJSON(url: request.url!, status: 201, body: [
                    "ok": true,
                    "challenge": [
                        "pairingToken": "hubpair_synth_self_01",
                        "expiresAtMs": now + 300_000,
                        "allowedScopes": ["sync:read", "sync:write"]
                    ]
                ])
            }
            if path.hasSuffix("/auth/logout") {
                logoutCalled.withLock { $0 = true }
                return try authMockJSON(url: request.url!, body: ["ok": true])
            }
            return try authMockJSON(url: request.url!, status: 404, body: ["ok": false])
        }

        let secretStore = InMemoryHubSecretStore()
        let domainStore = HubDomainStore(backend: secretStore)
        // Seed an unrelated second domain to verify strict domain isolation on logout.
        let untouchedProfile = HubProfile(
            hubId: "hub-other-synth",
            accountId: "acct_other",
            displayName: "Other Hub",
            endpointUrl: "https://other-hub.example.test"
        )
        let untouchedGrant = HubGrant(
            deviceId: "dev_other",
            fingerprint: "fp_other",
            accessToken: "other-access",
            refreshToken: "other-refresh",
            accessExpiresAtMs: now + 600_000,
            grantedScopes: ["sync:read", "sync:write"]
        )
        try domainStore.saveDomain(HubDomainState(profile: untouchedProfile, grant: untouchedGrant))

        let discovered = try await HubApiClient.discoverServer(
            endpointUrl: "https://\(host)",
            session: makeMockSession(),
            nowMs: { now }
        )
        let loginResult = try await HubApiClient.loginWithPassword(
            discovered: discovered,
            identifier: "alice@example.test",
            password: "SyntheticPassword!2026",
            store: domainStore,
            session: makeMockSession(),
            nowMs: { now }
        )
        XCTAssertEqual(seenLoginIdentifier.withLock { $0 }, "alice@example.test")
        XCTAssertEqual(
            seenLoginScopes.withLock { $0 },
            ["sync:read", "sync:write", "device:manage"],
            "Interactive login must request device:manage while keeping attachment:read opt-in"
        )
        XCTAssertEqual(HubProtocolConstants.minimalPairingScopes, ["sync:read", "sync:write"])
        XCTAssertEqual(loginResult.grant.grantedScopes, ["sync:read", "sync:write", "device:manage"])
        XCTAssertEqual(loginResult.profile.hubId, "hub-prod-synth")
        XCTAssertEqual(loginResult.profile.accountId, "acct_synth_alice")
        XCTAssertFalse(loginResult.mustChangePassword)

        let client = try HubApiClient(
            profile: loginResult.profile,
            store: domainStore,
            session: makeMockSession(),
            nowMs: { now }
        )
        let me = try await client.fetchAuthMe()
        XCTAssertEqual(me.role, .admin)
        XCTAssertEqual(me.email, "alice@example.test")

        let challenge = try await client.issueSelfPairingChallenge(allowedScopes: ["sync:read", "sync:write"])
        XCTAssertEqual(challenge.pairingToken, "hubpair_synth_self_01")
        XCTAssertEqual(challenge.expiresAtMs, now + 300_000)
        XCTAssertEqual(challenge.allowedScopes, ["sync:read", "sync:write"])

        await client.logout()
        XCTAssertTrue(logoutCalled.withLock { $0 })
        XCTAssertNil(domainStore.loadDomain(hubId: "hub-prod-synth", accountId: "acct_synth_alice")?.grant)
        // Other Hub domain MUST remain untouched.
        XCTAssertEqual(
            domainStore.loadDomain(hubId: "hub-other-synth", accountId: "acct_other")?.grant?.accessToken,
            "other-access"
        )
    }

    // MARK: - 3. Invite Registration Boundary & Error States

    func testInviteRegistrationNeverSendsPrivilegedFieldsAndMapsInviteErrors() async throws {
        let host = "auth-invite-726.example.test"
        defer { HubAuthMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        let capturedRegisterBody = AuthLockedBox<[String: Any]?>(nil)
        let forcedErrorCode = AuthLockedBox<String?>(nil)

        HubAuthMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/health") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-invite-synth",
                    "hubVersion": "0.27.1",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/auth/methods") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "selfRegistrationEnabled": false,
                    "registrationPolicy": "invite_only",
                    "oauthProviders": []
                ])
            }
            if path.hasSuffix("/auth/register") {
                let body = authMockBody(from: request)
                capturedRegisterBody.withLock { $0 = body }
                if let errCode = forcedErrorCode.withLock({ $0 }) {
                    return try authMockJSON(url: request.url!, status: 403, body: [
                        "ok": false,
                        "code": errCode,
                        "message": "rejected"
                    ])
                }
                return try authMockJSON(url: request.url!, status: 201, body: [
                    "ok": true,
                    "user": [
                        "userId": "usr_server_generated",
                        "username": "bob_invited",
                        "email": "bob@example.test",
                        "displayName": "Bob Invited",
                        "tenantId": "tenant_synth_a",
                        "accountId": "acct_server_generated",
                        "role": "member",
                        "status": "active"
                    ]
                ])
            }
            return try authMockJSON(url: request.url!, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let discovered = try await HubApiClient.discoverServer(
            endpointUrl: "https://\(host)",
            session: makeMockSession(),
            nowMs: { now }
        )

        let reg = try await HubApiClient.registerWithInvite(
            discovered: discovered,
            inviteToken: "hubinv_synth_valid_01",
            email: "bob@example.test",
            username: "bob_invited",
            password: "SyntheticPassword!2026",
            displayName: "Bob Invited",
            store: store,
            session: makeMockSession()
        )
        XCTAssertEqual(reg.user.accountId, "acct_server_generated")
        XCTAssertNil(reg.grant)

        let sent = capturedRegisterBody.withLock { $0 } ?? [:]
        XCTAssertEqual(sent["inviteToken"] as? String, "hubinv_synth_valid_01")
        XCTAssertEqual(sent["requestedScopes"] as? [String], ["sync:read", "sync:write", "device:manage"])
        XCTAssertNil(sent["accountId"], "Client must NEVER send accountId on register")
        XCTAssertNil(sent["userId"], "Client must NEVER send userId on register")
        XCTAssertNil(sent["tenantId"], "Client must NEVER send tenantId on register")
        XCTAssertNil(sent["role"], "Client must NEVER send role on register")

        // Verify all invite error codes map cleanly.
        let expectedMap: [(String, HubAuthErrorCode)] = [
            ("INVITE_INVALID", .inviteInvalid),
            ("INVITE_EXPIRED", .inviteExpired),
            ("INVITE_EXHAUSTED", .inviteExhausted),
            ("INVITE_REVOKED", .inviteRevoked),
            ("INVITATION_REQUIRED", .invitationRequired)
        ]
        for (wire, expected) in expectedMap {
            forcedErrorCode.withLock { $0 = wire }
            do {
                _ = try await HubApiClient.registerWithInvite(
                    discovered: discovered,
                    inviteToken: "hubinv_bad",
                    email: "bob@example.test",
                    username: nil,
                    password: "SyntheticPassword!2026",
                    store: store,
                    session: makeMockSession()
                )
                XCTFail("Expected authRestricted(\(expected))")
            } catch let HubClientError.authRestricted(descriptor) {
                XCTAssertEqual(descriptor.code, expected)
            }
        }
    }

    // MARK: - 4. MUST_CHANGE_PASSWORD Forced Gate

    @MainActor
    func testMustChangePasswordGateBlocksWorkspaceUntilChanged() async throws {
        let host = "auth-mcp-726.example.test"
        defer { HubAuthMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        let changedPassword = AuthLockedBox(false)

        HubAuthMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/health") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-mcp-synth",
                    "hubVersion": "0.27.1",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/auth/methods") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "selfRegistrationEnabled": false,
                    "registrationPolicy": "invite_only",
                    "oauthProviders": []
                ])
            }
            if path.hasSuffix("/auth/login") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "hubId": "hub-mcp-synth",
                    "mustChangePassword": true,
                    "accessToken": "synth-temp-access",
                    "refreshToken": "synth-temp-refresh",
                    "user": [
                        "userId": "usr_temp",
                        "username": "tempuser",
                        "email": "temp@example.test",
                        "displayName": "Temp User",
                        "tenantId": "tenant_synth_a",
                        "accountId": "acct_temp",
                        "role": "member",
                        "status": "active",
                        "mustChangePassword": true
                    ],
                    "device": [
                        "deviceId": "dev_temp_1",
                        "accountId": "acct_temp",
                        "deviceKeyFingerprint": "fp_temp_1",
                        "createdAtMs": now,
                        "accessExpiresAtMs": now + 600_000,
                        "scopes": ["sync:read", "sync:write", "device:manage"]
                    ]
                ])
            }
            if path.hasSuffix("/auth/password/change") {
                let body = authMockBody(from: request) ?? [:]
                XCTAssertEqual(body["currentPassword"] as? String, "TempPass!2026")
                XCTAssertEqual(body["newPassword"] as? String, "StrongNewPass!2026")
                changedPassword.withLock { $0 = true }
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "hubId": "hub-mcp-synth",
                    "accessToken": "synth-fresh-access",
                    "refreshToken": "synth-fresh-refresh",
                    "device": [
                        "deviceId": "dev_temp_1",
                        "accountId": "acct_temp",
                        "deviceKeyFingerprint": "fp_temp_1",
                        "lastSeenAtMs": now,
                        "accessExpiresAtMs": now + 600_000,
                        "scopes": ["sync:read", "sync:write", "device:manage"]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                return try authMockJSON(url: request.url!, body: ["ok": true, "hubId": "hub-mcp-synth", "previews": []])
            }
            if path.hasSuffix("/config/events") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "hubId": "hub-mcp-synth",
                    "latestConfigSeq": 0,
                    "requiresFullRefresh": false,
                    "hasMore": false,
                    "events": []
                ])
            }
            return try authMockJSON(url: request.url!, status: 404, body: ["ok": false])
        }

        let secretStore = InMemoryHubSecretStore()
        let hubStore = HubStore(
            domainStore: HubDomainStore(backend: secretStore),
            session: makeMockSession(),
            notificationPoster: NoOpHubNotificationPoster(),
            oauthSecretStore: secretStore,
            nowMs: { now }
        )

        let discovered = await hubStore.discoverServer(endpointUrl: "https://\(host)")
        XCTAssertNotNil(discovered)
        let login = await hubStore.loginWithPassword(
            discovered: discovered!,
            identifier: "temp@example.test",
            password: "TempPass!2026"
        )
        XCTAssertEqual(login?.mustChangePassword, true)
        XCTAssertTrue(hubStore.isActiveDomainLockedForPasswordChange)
        XCTAssertTrue(HubAuthViewLogic.shouldBlockWorkspaceForPasswordChange(domain: hubStore.activeDomain))

        // Attempting to open or send MUST be blocked until password change completes.
        await hubStore.openConversation("conv_blocked_1")
        XCTAssertNil(hubStore.selectedConversationId)
        XCTAssertEqual(hubStore.authRestriction?.code, .mustChangePassword)

        let enqueued = await hubStore.sendMessage(conversationId: "conv_blocked_1", text: "blocked")
        XCTAssertFalse(enqueued)

        let changeRes = await hubStore.changePassword(
            currentPassword: "TempPass!2026",
            newPassword: "StrongNewPass!2026"
        )
        XCTAssertEqual(changeRes?.ok, true)
        XCTAssertTrue(changedPassword.withLock { $0 })
        XCTAssertFalse(hubStore.isActiveDomainLockedForPasswordChange)
        XCTAssertFalse(HubAuthViewLogic.shouldBlockWorkspaceForPasswordChange(domain: hubStore.activeDomain))
    }

    // MARK: - 5. ASWebAuthenticationSession PKCE Keychain TTL, Consume-Once & Exchange

    @MainActor
    func testOAuthPKCEKeychainPersistenceConsumeOnceTTLAndExchange() async throws {
        let host = "auth-oauth-726.example.test"
        defer { HubAuthMockURLProtocol.unregister(host: host) }

        let clock = AuthLockedBox<Int64>(1_760_000_000_000)
        let exchangeBodyBox = AuthLockedBox<[String: Any]?>(nil)

        HubAuthMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            let now = clock.withLock { $0 }
            if path.hasSuffix("/auth/oauth/exchange") {
                let body = authMockBody(from: request)
                exchangeBodyBox.withLock { $0 = body }
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "hubId": "hub-oauth-synth",
                    "accessToken": "oauth-access-1",
                    "refreshToken": "oauth-refresh-1",
                    "user": [
                        "userId": "usr_oauth_alice",
                        "username": "alice_oauth",
                        "email": "alice.oauth@example.test",
                        "emailVerified": true,
                        "displayName": "Alice OAuth",
                        "tenantId": "tenant_synth_a",
                        "accountId": "acct_oauth_alice",
                        "role": "member",
                        "status": "active"
                    ],
                    "device": [
                        "deviceId": "dev_oauth_ios_1",
                        "accountId": "acct_oauth_alice",
                        "deviceKeyFingerprint": "fp_oauth_ios_1",
                        "createdAtMs": now,
                        "accessExpiresAtMs": now + 600_000,
                        "scopes": ["sync:read", "sync:write"]
                    ]
                ])
            }
            return try authMockJSON(url: request.url!, status: 404, body: ["ok": false])
        }

        let serverInfo = HubServerInfo(
            runtime: "rust",
            hubId: "hub-oauth-synth",
            hubVersion: "0.27.1",
            buildCommit: nil,
            builtAt: nil,
            protocolVersion: HubProtocolConstants.protocolVersion,
            minClientVersion: "0.27.0",
            capabilities: [],
            wsPath: "/api/hub/v1/ws",
            serverTimeMs: clock.withLock { $0 }
        )

        // 5a. Disabled OAuth fails closed before launching ASWebAuthenticationSession.
        let disabledDiscovered = HubDiscoveredServer(
            endpointUrl: "https://\(host)",
            allowLoopbackHttp: false,
            serverInfo: serverInfo,
            authMethods: HubAuthMethodsInfo(oauthProviders: [])
        )
        let secretStore = InMemoryHubSecretStore()
        let disabledCoord = HubOAuthCoordinator(
            secretStore: secretStore,
            sessionStarter: MockWebAuthSessionStarter { _, _ in
                XCTFail("Session starter must NOT run when OAuth is disabled")
                return URL(string: "botark://auth/callback")!
            },
            nowMs: { clock.withLock { $0 } }
        )
        XCTAssertThrowsError(try disabledCoord.prepareAuthorization(discovered: disabledDiscovered, provider: .google)) { error in
            if case HubClientError.authRestricted(let desc) = error {
                XCTAssertEqual(desc.code, .oauthDisabled)
            } else {
                XCTFail("Expected oauthDisabled, got \(error)")
            }
        }

        // 5b. Enabled Google OAuth -> PKCE S256 stored in Keychain -> callback consumed once -> replay blocked.
        let enabledDiscovered = HubDiscoveredServer(
            endpointUrl: "https://\(host)",
            allowLoopbackHttp: false,
            serverInfo: serverInfo,
            authMethods: HubAuthMethodsInfo(oauthProviders: [.google])
        )
        let capturedStartURL = AuthLockedBox<URL?>(nil)
        let mockStarter = MockWebAuthSessionStarter { startURL, scheme in
            capturedStartURL.withLock { $0 = startURL }
            XCTAssertEqual(scheme, "botark")
            let comps = URLComponents(url: startURL, resolvingAgainstBaseURL: false)
            let state = comps?.queryItems?.first(where: { $0.name == "appState" })?.value ?? ""
            return URL(string: "botark://auth/callback?exchange_code=exch_synth_60s_01&state=\(state)&provider=google")!
        }

        let coordinator = HubOAuthCoordinator(
            secretStore: secretStore,
            sessionStarter: mockStarter,
            nowMs: { clock.withLock { $0 } }
        )
        let verification = try await coordinator.runAuthorizationSession(
            discovered: enabledDiscovered,
            provider: .google
        )
        XCTAssertEqual(verification.exchangeCode, "exch_synth_60s_01")
        XCTAssertEqual(coordinator.pendingSessionCount(), 0, "Pending PKCE record must be deleted on consume")

        // Verify RFC 7636 S256 challenge matches verifier.
        let expectedChallenge = HubOAuthCoordinator.codeChallengeS256(for: verification.pendingSession.appCodeVerifier)
        XCTAssertEqual(verification.pendingSession.appCodeChallenge, expectedChallenge)
        let startComps = URLComponents(url: capturedStartURL.withLock { $0 }!, resolvingAgainstBaseURL: false)
        XCTAssertEqual(startComps?.queryItems?.first(where: { $0.name == "appCodeChallenge" })?.value, expectedChallenge)
        XCTAssertEqual(startComps?.queryItems?.first(where: { $0.name == "redirectUri" })?.value, "botark://auth/callback")

        // Replay of the exact same callback URL MUST be rejected (consume-once).
        let replayURL = URL(string: "botark://auth/callback?exchange_code=exch_synth_60s_01&state=\(verification.pendingSession.appState)&provider=google")!
        XCTAssertThrowsError(try coordinator.consumeCallbackURL(replayURL)) { error in
            if case HubClientError.authRestricted(let desc) = error {
                XCTAssertEqual(desc.code, .oauthStateInvalid)
            } else {
                XCTFail("Expected oauthStateInvalid on replay, got \(error)")
            }
        }

        // Exchange 60s code for device grant via POST /api/hub/v1/auth/oauth/exchange.
        let domainStore = HubDomainStore(backend: secretStore)
        let loginResult = try await HubApiClient.exchangeOAuthCode(
            verification: verification,
            serverInfo: serverInfo,
            store: domainStore,
            session: makeMockSession(),
            nowMs: { clock.withLock { $0 } }
        )
        XCTAssertEqual(loginResult.profile.hubId, "hub-oauth-synth")
        XCTAssertEqual(loginResult.profile.accountId, "acct_oauth_alice")
        XCTAssertEqual(loginResult.grant.accessToken, "oauth-access-1")
        let exchangedBody = exchangeBodyBox.withLock { $0 } ?? [:]
        XCTAssertEqual(exchangedBody["exchangeCode"] as? String, "exch_synth_60s_01")
        XCTAssertEqual(exchangedBody["appCodeVerifier"] as? String, verification.pendingSession.appCodeVerifier)
        XCTAssertEqual(exchangedBody["requestedScopes"] as? [String], ["sync:read", "sync:write", "device:manage"])

        // 5c. 10-minute TTL expiry wipes pending PKCE session and rejects stale callback.
        let prepared = try coordinator.prepareAuthorization(discovered: enabledDiscovered, provider: .google)
        XCTAssertEqual(coordinator.pendingSessionCount(), 1)
        clock.withLock { $0 += HubOAuthCoordinator.pendingSessionTTLMs + 1_000 }
        let expiredCallback = URL(string: "botark://auth/callback?exchange_code=exch_late&state=\(prepared.pendingSession.appState)")!
        XCTAssertThrowsError(try coordinator.consumeCallbackURL(expiredCallback)) { error in
            if case HubClientError.authRestricted(let desc) = error {
                XCTAssertEqual(desc.code, .oauthStateInvalid)
            } else {
                XCTFail("Expected oauthStateInvalid after TTL expiry, got \(error)")
            }
        }
        XCTAssertEqual(coordinator.pendingSessionCount(), 0)
    }

    // MARK: - 6. Restricted Error Taxonomy & Single-Domain Wipe on HTTP 401 / WS 4401 USER_DISABLED

    @MainActor
    func testUserDisabledWipesOnlyAffectedDomainAndPreservesOtherDomains() async throws {
        let hostA = "hub-disabled-a.example.test"
        defer { HubAuthMockURLProtocol.unregister(host: hostA) }

        let now: Int64 = 1_760_000_000_000
        HubAuthMockURLProtocol.register(host: hostA) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/health") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-a",
                    "hubVersion": "0.27.1",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now
                ])
            }
            return try authMockJSON(url: request.url!, status: 401, body: [
                "ok": false,
                "code": "USER_DISABLED",
                "message": "Account disabled by admin"
            ])
        }

        let secretStore = InMemoryHubSecretStore()
        let domainStore = HubDomainStore(backend: secretStore)
        let profileA = HubProfile(hubId: "hub-a", accountId: "acct-a", displayName: "Hub A", endpointUrl: "https://\(hostA)")
        let profileB = HubProfile(hubId: "hub-b", accountId: "acct-b", displayName: "Hub B", endpointUrl: "https://hub-b.example.test")

        let grantA = HubGrant(deviceId: "dev-a", fingerprint: "fp-a", accessToken: "tok-a", refreshToken: "ref-a", accessExpiresAtMs: now + 600_000, grantedScopes: ["sync:read", "sync:write"])
        let grantB = HubGrant(deviceId: "dev-b", fingerprint: "fp-b", accessToken: "tok-b", refreshToken: "ref-b", accessExpiresAtMs: now + 600_000, grantedScopes: ["sync:read", "sync:write"])

        try domainStore.saveDomain(HubDomainState(
            profile: profileA,
            grant: grantA,
            queue: [HubPendingMessage(conversationId: "conv-a", text: "queued A")],
            previews: [HubConversationPreview(conversationId: "conv-a", title: "Room A")]
        ))
        try domainStore.saveDomain(HubDomainState(
            profile: profileB,
            grant: grantB,
            queue: [HubPendingMessage(conversationId: "conv-b", text: "queued B")],
            previews: [HubConversationPreview(conversationId: "conv-b", title: "Room B")]
        ))
        domainStore.setActiveDomainKey(profileA.domainKey)

        // 6a. HTTP 401 USER_DISABLED wipes ONLY domain A.
        let clientA = try HubApiClient(profile: profileA, store: domainStore, session: makeMockSession(), nowMs: { now })
        do {
            _ = try await clientA.fetchAuthMe()
            XCTFail("Expected authRestricted(USER_DISABLED)")
        } catch let HubClientError.authRestricted(desc) {
            XCTAssertEqual(desc.code, .userDisabled)
        }
        let wipedA = domainStore.loadDomain(hubId: "hub-a", accountId: "acct-a")
        XCTAssertNil(wipedA?.grant)
        XCTAssertTrue(wipedA?.previews.isEmpty == true)
        XCTAssertTrue(wipedA?.queue.isEmpty == true)
        XCTAssertEqual(wipedA?.authRestriction?.code, .userDisabled)

        let intactB = domainStore.loadDomain(hubId: "hub-b", accountId: "acct-b")
        XCTAssertEqual(intactB?.grant?.accessToken, "tok-b")
        XCTAssertEqual(intactB?.previews.count, 1)
        XCTAssertEqual(intactB?.queue.count, 1)

        // 6b. WS 4401 (user_disabled) & session.revoked(user_disabled) wipe ONLY active domain in HubStore.
        XCTAssertEqual(
            HubWsFrameParser.classifyCloseCode(4401, reason: "user_disabled"),
            .userDisabled(reason: "user_disabled")
        )
        let wsRevokeFrame = #"{"type":"session.revoked","hubId":"hub-a","terminateStreams":true,"reason":"user_disabled"}"#
        XCTAssertEqual(
            HubWsFrameParser.parse(
                text: wsRevokeFrame,
                expectedHubId: "hub-a",
                expectedAccountId: "acct-a",
                expectedDeviceId: "dev-a",
                subscribedConversationId: "conv-a"
            ),
            .userDisabled(reason: "user_disabled")
        )

        // Restore domain A grant to test HubStore WS signal cleanup path.
        try domainStore.saveDomain(HubDomainState(profile: profileA, grant: grantA))
        let notifPoster = NoOpHubNotificationPoster()
        let hubStore = HubStore(
            domainStore: domainStore,
            session: makeMockSession(),
            notificationPoster: notifPoster,
            oauthSecretStore: secretStore,
            nowMs: { now }
        )
        await hubStore.handleStreamSignal(.userDisabled(reason: "user_disabled"), for: profileA, conversationId: "conv-a")
        XCTAssertEqual(hubStore.connectionStatus, .revoked("user_disabled"))
        XCTAssertEqual(hubStore.authRestriction?.code, .userDisabled)
        XCTAssertNil(domainStore.loadDomain(hubId: "hub-a", accountId: "acct-a")?.grant)
        XCTAssertEqual(domainStore.loadDomain(hubId: "hub-b", accountId: "acct-b")?.grant?.accessToken, "tok-b")
        XCTAssertFalse(notifPoster.recordedRemovedPrefixes().isEmpty)
    }

    // MARK: - 7. Deep-Link Router & Restricted Error Taxonomy

    func testDeepLinkRouterAndAllRestrictedErrorCodes() {
        // Legacy botark://pair preserved untouched.
        let pairURL = URL(string: "botark://pair?host=192.168.1.5&port=18842&code=abc")!
        XCTAssertEqual(BotArkDeepLinkRouter.route(url: pairURL), .legacyDesktopPair(rawURI: pairURL.absoluteString))

        // Valid OAuth callback with 60s exchange_code + state.
        let validOAuth = URL(string: "botark://auth/callback?exchange_code=exch_123&state=st_abc&provider=github")!
        XCTAssertEqual(
            BotArkDeepLinkRouter.route(url: validOAuth),
            .hubOAuthCallback(HubOAuthCallbackPayload(
                exchangeCode: "exch_123",
                state: "st_abc",
                provider: .github,
                errorCode: nil,
                errorMessage: nil
            ))
        )

        // Reject raw tokens leaked into OAuth callback URL.
        let badTokenCallback = URL(string: "botark://auth/callback?access_token=eyJhbGciOiJIUzI1NiJ9.a.b&state=st_abc")!
        if case .rejected = BotArkDeepLinkRouter.route(url: badTokenCallback) {
            // expected
        } else {
            XCTFail("Expected OAuth callback with access_token to be rejected")
        }

        // Verify all required restricted error codes map cleanly.
        let requiredCodes: [(String, HubAuthErrorCode)] = [
            ("USER_DISABLED", .userDisabled),
            ("ACCOUNT_PENDING", .accountPending),
            ("INVITATION_REQUIRED", .invitationRequired),
            ("ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED", .accountExistsExplicitLinkRequired),
            ("INVITE_INVALID", .inviteInvalid),
            ("INVITE_EXPIRED", .inviteExpired),
            ("INVITE_EXHAUSTED", .inviteExhausted),
            ("INVITE_REVOKED", .inviteRevoked),
            ("DEVICE_REVOKED", .deviceRevoked),
            ("OAUTH_DISABLED", .oauthDisabled),
            ("MUST_CHANGE_PASSWORD", .mustChangePassword)
        ]
        for (raw, expected) in requiredCodes {
            let desc = HubAuthErrorDescriptor.describe(rawCode: raw)
            XCTAssertEqual(desc.code, expected)
            XCTAssertFalse(desc.title.isEmpty)
            XCTAssertFalse(desc.message.isEmpty)
        }
    }

    // MARK: - 8. Regression: Spoofed OAuth Error Callback Without Valid State Must Fail Closed & Never Pollute Active Domain

    @MainActor
    func testSpoofedOAuthErrorCallbackWithoutValidStateRejectedAndNeverPollutesActiveDomain() async throws {
        let now: Int64 = 1_760_000_000_000
        let secretStore = InMemoryHubSecretStore()
        let domainStore = HubDomainStore(backend: secretStore)
        let activeProfile = HubProfile(
            hubId: "hub-live-synth",
            accountId: "acct-live-alice",
            displayName: "Active Alice Hub",
            endpointUrl: "https://hub-live-oauth.example.test"
        )
        let activeGrant = HubGrant(
            deviceId: "dev-live-1",
            fingerprint: "fp-live-1",
            accessToken: "live-access-1",
            refreshToken: "live-refresh-1",
            accessExpiresAtMs: now + 600_000,
            grantedScopes: ["sync:read", "sync:write", "device:manage"]
        )
        let activeUser = HubUserView(
            userId: "usr-live-alice",
            username: "alice",
            email: "alice@example.test",
            displayName: "Alice",
            tenantId: "tenant_a",
            accountId: "acct-live-alice",
            role: .member,
            status: .active,
            mustChangePassword: false
        )
        try domainStore.saveDomain(HubDomainState(profile: activeProfile, grant: activeGrant, currentUser: activeUser))
        domainStore.setActiveDomainKey(activeProfile.domainKey)

        let hubStore = HubStore(
            domainStore: domainStore,
            session: makeMockSession(),
            notificationPoster: NoOpHubNotificationPoster(),
            oauthSecretStore: secretStore,
            nowMs: { now }
        )
        XCTAssertNil(hubStore.authRestriction)
        XCTAssertEqual(hubStore.activeAccountAuthState, .authenticated(activeUser))

        // 8a. External forged deep link WITHOUT state or WITH forged state MUST return OAUTH_STATE_INVALID
        // and MUST NOT overwrite `authRestriction` with spoofed `USER_DISABLED`.
        let forgedNoState = URL(string: "botark://auth/callback?auth_error=USER_DISABLED")!
        let forgedWrongState = URL(string: "botark://auth/callback?auth_error=USER_DISABLED&state=forged_state_xyz")!
        for forgedURL in [forgedNoState, forgedWrongState] {
            XCTAssertThrowsError(try hubStore.oauthCoordinator.consumeCallbackURL(forgedURL)) { error in
                if case HubClientError.authRestricted(let desc) = error {
                    XCTAssertEqual(desc.code, .oauthStateInvalid, "Must NEVER trust errorCode before verifying state")
                } else {
                    XCTFail("Expected oauthStateInvalid, got \(error)")
                }
            }
            let route = BotArkDeepLinkRouter.route(url: forgedURL)
            let handled = await hubStore.handleRoutedDeepLink(route)
            XCTAssertFalse(handled)
            XCTAssertNil(hubStore.authRestriction, "Spoofed OAuth error must NOT pollute active domain authRestriction")
            XCTAssertEqual(hubStore.activeAccountAuthState, .authenticated(activeUser))
            XCTAssertEqual(hubStore.activeDomain?.grant?.accessToken, "live-access-1")
            XCTAssertNotNil(hubStore.lastDeepLinkNotice)
        }

        // 8b. Legitimate locally-started OAuth flow receiving server error with matching `app_state`
        // consumes the pending Keychain session once and maps accurately to the server error code.
        let serverInfo = HubServerInfo(
            runtime: "rust",
            hubId: "hub-live-synth",
            hubVersion: "0.27.1",
            buildCommit: nil,
            builtAt: nil,
            protocolVersion: HubProtocolConstants.protocolVersion,
            minClientVersion: "0.27.0",
            capabilities: [],
            wsPath: "/api/hub/v1/ws",
            serverTimeMs: now
        )
        let discovered = HubDiscoveredServer(
            endpointUrl: "https://hub-live-oauth.example.test",
            allowLoopbackHttp: false,
            serverInfo: serverInfo,
            authMethods: HubAuthMethodsInfo(oauthProviders: [.google])
        )
        let expectedServerErrors: [(String, HubAuthErrorCode)] = [
            ("INVITATION_REQUIRED", .invitationRequired),
            ("ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED", .accountExistsExplicitLinkRequired)
        ]
        for (rawCode, expectedCode) in expectedServerErrors {
            let prepared = try hubStore.oauthCoordinator.prepareAuthorization(discovered: discovered, provider: .google)
            XCTAssertEqual(hubStore.oauthCoordinator.pendingSessionCount(), 1)
            let validErrorURL = URL(
                string: "botark://auth/callback?auth_error=\(rawCode)&state=\(prepared.pendingSession.appState)&provider=google"
            )!
            XCTAssertThrowsError(try hubStore.oauthCoordinator.consumeCallbackURL(validErrorURL)) { error in
                if case HubClientError.authRestricted(let desc) = error {
                    XCTAssertEqual(desc.code, expectedCode)
                } else {
                    XCTFail("Expected \(expectedCode), got \(error)")
                }
            }
            XCTAssertEqual(hubStore.oauthCoordinator.pendingSessionCount(), 0, "Pending session must be deleted on error consumption")
            // Replay of the same error callback must now fail with OAUTH_STATE_INVALID.
            XCTAssertThrowsError(try hubStore.oauthCoordinator.consumeCallbackURL(validErrorURL)) { error in
                if case HubClientError.authRestricted(let desc) = error {
                    XCTAssertEqual(desc.code, .oauthStateInvalid)
                } else {
                    XCTFail("Expected oauthStateInvalid on replay, got \(error)")
                }
            }
        }
    }

    // MARK: - 9. Regression: Wrong Current Password Under MUST_CHANGE_PASSWORD Must Not Trigger /sessions/refresh

    @MainActor
    func testMustChangePasswordWrongCurrentPasswordReturnsInvalidCredentialsWithoutRefresh() async throws {
        let host = "auth-mcp-wrongpw-726.example.test"
        defer { HubAuthMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        let refreshCallCount = AuthLockedBox(0)
        let changePasswordCallCount = AuthLockedBox(0)

        HubAuthMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/health") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-mcp-pw",
                    "hubVersion": "0.27.1",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/auth/methods") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "selfRegistrationEnabled": false,
                    "registrationPolicy": "invite_only",
                    "oauthProviders": []
                ])
            }
            if path.hasSuffix("/auth/login") {
                let body = authMockBody(from: request) ?? [:]
                let reqScopes = (body["requestedScopes"] as? [String]) ?? []
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "hubId": "hub-mcp-pw",
                    "mustChangePassword": true,
                    "accessToken": "mcp-temp-access",
                    "refreshToken": "mcp-temp-refresh",
                    "user": [
                        "userId": "usr_mcp_1",
                        "username": "mcp_user",
                        "email": "mcp@example.test",
                        "displayName": "MCP User",
                        "tenantId": "tenant_a",
                        "accountId": "acct_mcp_1",
                        "role": "member",
                        "status": "active",
                        "mustChangePassword": true
                    ],
                    "device": [
                        "deviceId": "dev_mcp_1",
                        "accountId": "acct_mcp_1",
                        "deviceKeyFingerprint": "fp_mcp_1",
                        "createdAtMs": now,
                        "accessExpiresAtMs": now + 600_000,
                        "scopes": reqScopes
                    ]
                ])
            }
            if path.hasSuffix("/sessions/refresh") {
                refreshCallCount.withLock { $0 += 1 }
                // Real Rust backend (`hub_state.rs:2058`) rejects refresh under must_change_password.
                return try authMockJSON(url: request.url!, status: 403, body: [
                    "ok": false,
                    "code": "MUST_CHANGE_PASSWORD",
                    "message": "Password change required"
                ])
            }
            if path.hasSuffix("/auth/password/change") {
                changePasswordCallCount.withLock { $0 += 1 }
                let body = authMockBody(from: request) ?? [:]
                if (body["currentPassword"] as? String) != "TempPass!2026" {
                    // Real Rust backend (`auth_governance.rs:664-666`) returns 401 UNAUTHORIZED ("Invalid password").
                    return try authMockJSON(url: request.url!, status: 401, body: [
                        "ok": false,
                        "code": "UNAUTHORIZED",
                        "message": "Invalid password"
                    ])
                }
                return try authMockJSON(url: request.url!, status: 200, body: [
                    "ok": true,
                    "user": [
                        "userId": "usr_mcp_1",
                        "username": "mcp_user",
                        "email": "mcp@example.test",
                        "displayName": "MCP User",
                        "tenantId": "tenant_a",
                        "accountId": "acct_mcp_1",
                        "role": "member",
                        "status": "active",
                        "mustChangePassword": false
                    ]
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                return try authMockJSON(url: request.url!, body: ["ok": true, "hubId": "hub-mcp-pw", "previews": []])
            }
            if path.hasSuffix("/config/events") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "hubId": "hub-mcp-pw",
                    "latestConfigSeq": 0,
                    "requiresFullRefresh": false,
                    "hasMore": false,
                    "events": []
                ])
            }
            return try authMockJSON(url: request.url!, status: 404, body: ["ok": false])
        }

        let secretStore = InMemoryHubSecretStore()
        let hubStore = HubStore(
            domainStore: HubDomainStore(backend: secretStore),
            session: makeMockSession(),
            notificationPoster: NoOpHubNotificationPoster(),
            oauthSecretStore: secretStore,
            nowMs: { now }
        )

        let discovered = await hubStore.discoverServer(endpointUrl: "https://\(host)")
        XCTAssertNotNil(discovered)
        let login = await hubStore.loginWithPassword(
            discovered: discovered!,
            identifier: "mcp@example.test",
            password: "TempPass!2026"
        )
        XCTAssertEqual(login?.mustChangePassword, true)
        XCTAssertTrue(hubStore.isActiveDomainLockedForPasswordChange)

        // Wrong current password -> maps directly to INVALID_CREDENTIALS, zero /sessions/refresh calls, grant preserved.
        let wrongAttempt = await hubStore.changePassword(
            currentPassword: "WrongPassword!999",
            newPassword: "StrongNewPass!2026"
        )
        XCTAssertNil(wrongAttempt)
        XCTAssertEqual(hubStore.authRestriction?.code, .invalidCredentials)
        XCTAssertEqual(refreshCallCount.withLock { $0 }, 0, "MUST NOT call /sessions/refresh on wrong currentPassword 401")
        XCTAssertEqual(changePasswordCallCount.withLock { $0 }, 1, "MUST NOT double-submit password change")
        XCTAssertNotNil(hubStore.activeDomain?.grant, "Session grant must remain preserved so user can retry immediately")
        XCTAssertTrue(hubStore.isActiveDomainLockedForPasswordChange)

        // Immediately retry with correct current password -> succeeds and unlocks workspace.
        let validAttempt = await hubStore.changePassword(
            currentPassword: "TempPass!2026",
            newPassword: "StrongNewPass!2026"
        )
        XCTAssertEqual(validAttempt?.ok, true)
        XCTAssertEqual(refreshCallCount.withLock { $0 }, 0)
        XCTAssertFalse(hubStore.isActiveDomainLockedForPasswordChange)
        XCTAssertNil(hubStore.authRestriction)
    }

    // MARK: - 10. Regression (RHEA-772 Blocker #1): Advancing Clock + Real 900_000ms TTL Across Login, Invite Register & OAuth

    @MainActor
    func testAdvancingClockReal900sTtlLoginRegisterAndOAuthInteractive() async throws {
        let host = "auth-clock-772.example.test"
        defer { HubAuthMockURLProtocol.unregister(host: host) }

        let clientClock = AuthLockedBox<Int64>(1_760_000_000_000)
        let serverClockOffsetMs: Int64 = 12_500 // Server is 12.5s ahead of client
        let replayWindowMs: Int64 = HubProtocolConstants.maxClockSkewMs // 60_000ms
        let realRustAccessTtlMs: Int64 = HubProtocolConstants.maxAccessTokenTtlMs // 900_000ms
        let seenHeaders = AuthLockedBox<[(String, Int64, Int64)]>([]) // (path, headerTs, serverNowAtArrival)

        let liveServerNow: @Sendable () -> Int64 = {
            clientClock.withLock { $0 } + serverClockOffsetMs
        }

        HubAuthMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/health") {
                clientClock.withLock { $0 += 20 }
                let sNow = liveServerNow()
                clientClock.withLock { $0 += 20 }
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-clock-772",
                    "hubVersion": "0.27.1",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": sNow,
                    "auth": [
                        "selfRegistrationEnabled": false,
                        "registrationPolicy": "invite_only",
                        "oauthProviders": ["google"]
                    ]
                ])
            }
            if path.hasSuffix("/auth/methods") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "selfRegistrationEnabled": false,
                    "registrationPolicy": "invite_only",
                    "oauthProviders": ["google"]
                ])
            }

            // Enforce Rust Hub ±60s replay window on mutating auth endpoints.
            let rawTs = request.value(forHTTPHeaderField: "X-Hub-Timestamp")
            let headerTs = rawTs.flatMap(Int64.init)
            let arrivalServerNow = liveServerNow()
            guard let headerTs, abs(arrivalServerNow - headerTs) <= replayWindowMs else {
                return try authMockJSON(url: request.url!, status: 401, body: [
                    "ok": false,
                    "code": "REPLAY_DETECTED",
                    "message": "Timestamp outside replay window"
                ])
            }
            seenHeaders.withLock { $0.append((path, headerTs, arrivalServerNow)) }

            if path.hasSuffix("/auth/login") {
                clientClock.withLock { $0 += 120 }
                let mintServerNow = liveServerNow()
                clientClock.withLock { $0 += 130 } // Total +250ms RTT
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "hubId": "hub-clock-772",
                    "accessToken": "clock-login-access",
                    "refreshToken": "clock-login-refresh",
                    "user": [
                        "userId": "usr_clock_1",
                        "username": "clock_user",
                        "email": "clock@example.test",
                        "displayName": "Clock User",
                        "tenantId": "tenant_a",
                        "accountId": "acct_clock_1",
                        "role": "member",
                        "status": "active",
                        "mustChangePassword": false
                    ],
                    "device": [
                        "deviceId": "dev_clock_1",
                        "accountId": "acct_clock_1",
                        "deviceKeyFingerprint": "fp_clock_1",
                        "createdAtMs": mintServerNow,
                        "accessExpiresAtMs": mintServerNow + realRustAccessTtlMs,
                        "scopes": ["sync:read", "sync:write", "device:manage"]
                    ]
                ])
            }
            if path.hasSuffix("/auth/register") {
                clientClock.withLock { $0 += 200 }
                let mintServerNow = liveServerNow()
                clientClock.withLock { $0 += 300 } // Total +500ms RTT
                return try authMockJSON(url: request.url!, status: 201, body: [
                    "ok": true,
                    "hubId": "hub-clock-772",
                    "accessToken": "clock-reg-access",
                    "refreshToken": "clock-reg-refresh",
                    "user": [
                        "userId": "usr_clock_reg",
                        "username": "clock_reg",
                        "email": "clock.reg@example.test",
                        "displayName": "Clock Reg",
                        "tenantId": "tenant_a",
                        "accountId": "acct_clock_reg",
                        "role": "member",
                        "status": "active",
                        "mustChangePassword": false
                    ],
                    "device": [
                        "deviceId": "dev_clock_reg",
                        "accountId": "acct_clock_reg",
                        "deviceKeyFingerprint": "fp_clock_reg",
                        "createdAtMs": mintServerNow,
                        "accessExpiresAtMs": mintServerNow + realRustAccessTtlMs,
                        "scopes": ["sync:read", "sync:write", "device:manage"]
                    ]
                ])
            }
            if path.hasSuffix("/auth/oauth/exchange") {
                clientClock.withLock { $0 += 30 }
                let mintServerNow = liveServerNow()
                clientClock.withLock { $0 += 50 } // Total +80ms RTT
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "hubId": "hub-clock-772",
                    "accessToken": "clock-oauth-access",
                    "refreshToken": "clock-oauth-refresh",
                    "user": [
                        "userId": "usr_clock_oauth",
                        "username": "clock_oauth",
                        "email": "clock.oauth@example.test",
                        "emailVerified": true,
                        "displayName": "Clock OAuth",
                        "tenantId": "tenant_a",
                        "accountId": "acct_clock_oauth",
                        "role": "member",
                        "status": "active",
                        "mustChangePassword": false
                    ],
                    "device": [
                        "deviceId": "dev_clock_oauth",
                        "accountId": "acct_clock_oauth",
                        "deviceKeyFingerprint": "fp_clock_oauth",
                        "createdAtMs": mintServerNow,
                        "accessExpiresAtMs": mintServerNow + realRustAccessTtlMs,
                        "scopes": ["sync:read", "sync:write", "device:manage"]
                    ]
                ])
            }
            return try authMockJSON(url: request.url!, status: 404, body: ["ok": false])
        }

        let secretStore = InMemoryHubSecretStore()
        let domainStore = HubDomainStore(backend: secretStore)
        let clockFn: @Sendable () -> Int64 = { clientClock.withLock { $0 } }

        let discovered = try await HubApiClient.discoverServer(
            endpointUrl: "https://\(host)",
            session: makeMockSession(),
            nowMs: clockFn
        )
        XCTAssertTrue(abs(discovered.clockOffsetMs - serverClockOffsetMs) <= 100)

        // 10a. Wait 80s (>60s replay window) then login with real 900_000ms TTL + 250ms RTT.
        clientClock.withLock { $0 += 80_000 }
        let loginRes = try await HubApiClient.loginWithPassword(
            discovered: discovered,
            identifier: "clock@example.test",
            password: "SyntheticPassword!2026",
            store: domainStore,
            session: makeMockSession(),
            nowMs: clockFn
        )
        XCTAssertEqual(loginRes.grant.accessToken, "clock-login-access")

        // 10b. Wait 90s then invite-register with direct session issuance (real 900_000ms TTL + 500ms RTT).
        clientClock.withLock { $0 += 90_000 }
        let regRes = try await HubApiClient.registerWithInvite(
            discovered: discovered,
            inviteToken: "hubinv_clock_valid",
            email: "clock.reg@example.test",
            username: "clock_reg",
            password: "SyntheticPassword!2026",
            store: domainStore,
            session: makeMockSession(),
            nowMs: clockFn
        )
        XCTAssertEqual(regRes.grant?.accessToken, "clock-reg-access")

        // 10c. PKCE OAuth: persist clockOffsetMs in Keychain, wait 75s in browser, then exchange with 900_000ms TTL + 80ms RTT.
        let oauthStarter = MockWebAuthSessionStarter { startURL, _ in
            clientClock.withLock { $0 += 75_000 }
            let comps = URLComponents(url: startURL, resolvingAgainstBaseURL: false)
            let state = comps?.queryItems?.first(where: { $0.name == "appState" })?.value ?? ""
            return URL(string: "botark://auth/callback?exchange_code=exch_clock_01&state=\(state)&provider=google")!
        }
        let coordinator = HubOAuthCoordinator(
            secretStore: secretStore,
            sessionStarter: oauthStarter,
            nowMs: clockFn
        )
        let verification = try await coordinator.runAuthorizationSession(
            discovered: discovered,
            provider: .google
        )
        XCTAssertEqual(verification.pendingSession.clockOffsetMs, discovered.clockOffsetMs)

        let oauthLogin = try await HubApiClient.exchangeOAuthCode(
            verification: verification,
            serverInfo: discovered.serverInfo,
            store: domainStore,
            session: makeMockSession(),
            nowMs: clockFn
        )
        XCTAssertEqual(oauthLogin.grant.accessToken, "clock-oauth-access")

        // Every auth POST carried a calibrated X-Hub-Timestamp strictly inside ±60s of live server time.
        let headers = seenHeaders.withLock { $0 }
        XCTAssertEqual(headers.count, 3)
        for (path, headerTs, arrivalServerNow) in headers {
            XCTAssertLessThanOrEqual(
                abs(arrivalServerNow - headerTs),
                replayWindowMs,
                "X-Hub-Timestamp on \(path) must stay within ±60s of live server time"
            )
        }
    }

    // MARK: - 11. Regression (RHEA-772 Blocker #1 Cold-Start onOpenURL): Probes /health When Pending Offset Missing

    @MainActor
    func testColdStartOAuthOnOpenURLProbesHealthWhenClockOffsetMissingAndAcceptsReal900sTtl() async throws {
        let host = "auth-coldstart-772.example.test"
        defer { HubAuthMockURLProtocol.unregister(host: host) }

        let clientClock = AuthLockedBox<Int64>(1_760_100_000_000)
        let serverClockOffsetMs: Int64 = -42_000 // Server is 42s behind client
        let realRustAccessTtlMs: Int64 = HubProtocolConstants.maxAccessTokenTtlMs // 900_000ms
        let healthCallCount = AuthLockedBox(0)
        let exchangeHeaderDiffMs = AuthLockedBox<Int64?>(nil)

        let liveServerNow: @Sendable () -> Int64 = {
            clientClock.withLock { $0 } + serverClockOffsetMs
        }

        HubAuthMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/health") {
                healthCallCount.withLock { $0 += 1 }
                clientClock.withLock { $0 += 25 }
                let sNow = liveServerNow()
                clientClock.withLock { $0 += 25 }
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-cold-772",
                    "hubVersion": "0.27.1",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": sNow
                ])
            }
            if path.hasSuffix("/auth/oauth/exchange") {
                let headerTs = request.value(forHTTPHeaderField: "X-Hub-Timestamp").flatMap(Int64.init)
                let arrivalServerNow = liveServerNow()
                if let headerTs {
                    exchangeHeaderDiffMs.withLock { $0 = abs(arrivalServerNow - headerTs) }
                }
                guard let headerTs, abs(arrivalServerNow - headerTs) <= HubProtocolConstants.maxClockSkewMs else {
                    return try authMockJSON(url: request.url!, status: 401, body: [
                        "ok": false,
                        "code": "REPLAY_DETECTED",
                        "message": "Uncalibrated cold-start timestamp"
                    ])
                }
                clientClock.withLock { $0 += 150 }
                let mintServerNow = liveServerNow()
                clientClock.withLock { $0 += 150 } // +300ms RTT
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "hubId": "hub-cold-772",
                    "accessToken": "cold-oauth-access",
                    "refreshToken": "cold-oauth-refresh",
                    "user": [
                        "userId": "usr_cold_1",
                        "username": "cold_oauth",
                        "email": "cold@example.test",
                        "emailVerified": true,
                        "displayName": "Cold OAuth",
                        "tenantId": "tenant_a",
                        "accountId": "acct_cold_1",
                        "role": "member",
                        "status": "active",
                        "mustChangePassword": false
                    ],
                    "device": [
                        "deviceId": "dev_cold_1",
                        "accountId": "acct_cold_1",
                        "deviceKeyFingerprint": "fp_cold_1",
                        "createdAtMs": mintServerNow,
                        "accessExpiresAtMs": mintServerNow + realRustAccessTtlMs,
                        "scopes": ["sync:read", "sync:write", "device:manage"]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                return try authMockJSON(url: request.url!, body: ["ok": true, "hubId": "hub-cold-772", "previews": []])
            }
            if path.hasSuffix("/config/events") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "hubId": "hub-cold-772",
                    "latestConfigSeq": 0,
                    "requiresFullRefresh": false,
                    "hasMore": false,
                    "events": []
                ])
            }
            return try authMockJSON(url: request.url!, status: 404, body: ["ok": false])
        }

        // Seed a legacy/cold-start Keychain pending OAuth session that has NO `clockOffsetMs` field.
        let secretStore = InMemoryHubSecretStore()
        let verifier = HubOAuthCoordinator.generateRandomBase64URL(byteCount: 48)
        let challenge = HubOAuthCoordinator.codeChallengeS256(for: verifier)
        let stateToken = "cold_state_no_offset_772"
        let createdAt = clientClock.withLock { $0 }
        let legacyJSON: [String: Any] = [
            "provider": "google",
            "endpointUrl": "https://\(host)",
            "allowLoopbackHttp": false,
            "hubId": "hub-cold-772",
            "appState": stateToken,
            "appCodeVerifier": verifier,
            "appCodeChallenge": challenge,
            "createdAtMs": createdAt,
            "expiresAtMs": createdAt + HubOAuthCoordinator.pendingSessionTTLMs
        ]
        // Persist via the exact Keychain storage contract used by HubOAuthCoordinator.
        let seededServerInfo = HubServerInfo(
            runtime: "rust",
            hubId: "hub-cold-772",
            hubVersion: "0.27.1",
            buildCommit: nil,
            builtAt: nil,
            protocolVersion: HubProtocolConstants.protocolVersion,
            minClientVersion: "0.27.0",
            capabilities: [],
            wsPath: "/api/hub/v1/ws",
            serverTimeMs: createdAt
        )
        let seedCoord = HubOAuthCoordinator(secretStore: secretStore, nowMs: { clientClock.withLock { $0 } })
        let prepared = try seedCoord.prepareAuthorization(
            discovered: HubDiscoveredServer(
                endpointUrl: "https://\(host)",
                allowLoopbackHttp: false,
                serverInfo: seededServerInfo,
                authMethods: HubAuthMethodsInfo(oauthProviders: [.google]),
                clockOffsetMs: 0
            ),
            provider: .google
        )
        // Overwrite the stored Keychain entry with a payload omitting `clockOffsetMs` (simulating legacy/missing offset).
        let indexData = secretStore.loadData(forAccount: HubOAuthCoordinator.activePendingIndexKey)
        let keys = try JSONDecoder().decode([String].self, from: XCTUnwrap(indexData))
        let pendingKey = try XCTUnwrap(keys.first)
        var rewritten = legacyJSON
        rewritten["appState"] = prepared.pendingSession.appState
        rewritten["appCodeVerifier"] = prepared.pendingSession.appCodeVerifier
        rewritten["appCodeChallenge"] = prepared.pendingSession.appCodeChallenge
        try secretStore.saveData(JSONSerialization.data(withJSONObject: rewritten), forAccount: pendingKey)

        // Advance 85s after start and launch a brand-new HubStore (cold start: discoveredServer == nil).
        clientClock.withLock { $0 += 85_000 }
        let hubStore = HubStore(
            domainStore: HubDomainStore(backend: secretStore),
            session: makeMockSession(),
            notificationPoster: NoOpHubNotificationPoster(),
            oauthSecretStore: secretStore,
            nowMs: { clientClock.withLock { $0 } }
        )
        XCTAssertNil(hubStore.discoveredServer)

        let callbackURL = URL(
            string: "botark://auth/callback?exchange_code=exch_cold_01&state=\(prepared.pendingSession.appState)&provider=google"
        )!
        let handled = await hubStore.handleRoutedDeepLink(BotArkDeepLinkRouter.route(url: callbackURL))
        XCTAssertTrue(handled, "Cold-start onOpenURL should calibrate via /health and succeed with real 900_000ms TTL")
        XCTAssertGreaterThanOrEqual(healthCallCount.withLock { $0 }, 1, "Must probe /api/hub/v1/health when clockOffsetMs is missing")
        let diff = try XCTUnwrap(exchangeHeaderDiffMs.withLock { $0 })
        XCTAssertLessThanOrEqual(diff, 250, "Calibrated X-Hub-Timestamp must match server clock tightly")
        XCTAssertEqual(hubStore.activeDomain?.grant?.accessToken, "cold-oauth-access")
    }

    // MARK: - 12. Regression (RHEA-772 Blocker #2 & WS #5): force_logout, Race Frame Without terminateStreams, account_isolated

    @MainActor
    func testWebSocketRevocationForceLogoutRaceFrameAndAccountIsolatedScope() async throws {
        let now: Int64 = 1_760_000_000_000

        // 12a. Frame parser & close-code classification parity with Rust Hub & Electron PR #85.
        for reason in ["force_logout", "token_revoked", "account_pending", "device_revoked", "credential_revoked"] {
            let frameWithFlag = #"{"type":"session.revoked","hubId":"hub-a","terminateStreams":true,"reason":"\#(reason)"}"#
            XCTAssertEqual(
                HubWsFrameParser.parse(
                    text: frameWithFlag,
                    expectedHubId: "hub-a",
                    expectedAccountId: "acct-a",
                    expectedDeviceId: "dev-a",
                    subscribedConversationId: "conv-a1"
                ),
                .deviceRevoked(reason: reason)
            )
            XCTAssertEqual(
                HubWsFrameParser.classifyCloseCode(4401, reason: reason),
                .deviceRevoked(reason: reason)
            )
        }

        // Race-condition frame from rust/botark-hub/src/hub_state.rs:4656 omits `terminateStreams`.
        let raceDeviceRevokedFrame = #"{"type":"session.revoked","reason":"device_revoked"}"#
        XCTAssertEqual(
            HubWsFrameParser.parse(
                text: raceDeviceRevokedFrame,
                expectedHubId: "hub-a",
                expectedAccountId: "acct-a",
                expectedDeviceId: "dev-a",
                subscribedConversationId: "conv-a1"
            ),
            .deviceRevoked(reason: "device_revoked")
        )

        // Explicit `terminateStreams: false` is still rejected.
        let explicitFalseFrame = #"{"type":"session.revoked","terminateStreams":false,"reason":"device_revoked"}"#
        XCTAssertEqual(
            HubWsFrameParser.parse(
                text: explicitFalseFrame,
                expectedHubId: "hub-a",
                expectedAccountId: "acct-a",
                expectedDeviceId: "dev-a",
                subscribedConversationId: "conv-a1"
            ),
            .disconnected(reason: "invalid_revocation_frame")
        )

        // Room/isolation revocations map strictly to `.membershipRevoked`.
        for roomReason in ["membership_revoked", "room_membership_revoked", "account_isolated"] {
            let roomFrame = #"{"type":"session.revoked","hubId":"hub-a","terminateStreams":true,"reason":"\#(roomReason)","conversationId":"conv-a1"}"#
            XCTAssertEqual(
                HubWsFrameParser.parse(
                    text: roomFrame,
                    expectedHubId: "hub-a",
                    expectedAccountId: "acct-a",
                    expectedDeviceId: "dev-a",
                    subscribedConversationId: "conv-a1"
                ),
                .membershipRevoked(reason: roomReason)
            )
            XCTAssertEqual(
                HubWsFrameParser.classifyCloseCode(4403, reason: roomReason),
                .membershipRevoked(reason: roomReason)
            )
        }

        // 12b. Single-room isolation: `account_isolated` + `4403` clears ONLY `conv-a1`, preserving Keychain grant, `conv-a2`, and Domain B.
        let secretStore = InMemoryHubSecretStore()
        let domainStore = HubDomainStore(backend: secretStore)
        let profileA = HubProfile(hubId: "hub-a", accountId: "acct-a", displayName: "Hub A", endpointUrl: "https://hub-a-ws.example.test")
        let profileB = HubProfile(hubId: "hub-b", accountId: "acct-b", displayName: "Hub B", endpointUrl: "https://hub-b-ws.example.test")
        let grantA = HubGrant(deviceId: "dev-a", fingerprint: "fp-a", accessToken: "tok-a", refreshToken: "ref-a", accessExpiresAtMs: now + 900_000, grantedScopes: ["sync:read", "sync:write"])
        let grantB = HubGrant(deviceId: "dev-b", fingerprint: "fp-b", accessToken: "tok-b", refreshToken: "ref-b", accessExpiresAtMs: now + 900_000, grantedScopes: ["sync:read", "sync:write"])

        func seedBothDomains() throws {
            try domainStore.saveDomain(HubDomainState(
                profile: profileA,
                grant: grantA,
                queue: [
                    HubPendingMessage(conversationId: "conv-a1", text: "queued a1"),
                    HubPendingMessage(conversationId: "conv-a2", text: "queued a2")
                ],
                previews: [
                    HubConversationPreview(conversationId: "conv-a1", title: "Shared Room"),
                    HubConversationPreview(conversationId: "conv-a2", title: "Private Room")
                ],
                snapshots: [
                    "conv-a1": HubConversationSnapshot(conversationId: "conv-a1", messages: [], cachedAtMs: now),
                    "conv-a2": HubConversationSnapshot(conversationId: "conv-a2", messages: [], cachedAtMs: now)
                ]
            ))
            try domainStore.saveDomain(HubDomainState(
                profile: profileB,
                grant: grantB,
                queue: [HubPendingMessage(conversationId: "conv-b1", text: "queued b1")],
                previews: [HubConversationPreview(conversationId: "conv-b1", title: "Hub B Room")],
                snapshots: [
                    "conv-b1": HubConversationSnapshot(conversationId: "conv-b1", messages: [], cachedAtMs: now)
                ]
            ))
            domainStore.setActiveDomainKey(profileA.domainKey)
        }

        try seedBothDomains()
        let hubStore = HubStore(
            domainStore: domainStore,
            session: makeMockSession(),
            notificationPoster: NoOpHubNotificationPoster(),
            oauthSecretStore: secretStore,
            nowMs: { now }
        )

        let isolatedSignal = HubWsFrameParser.classifyCloseCode(4403, reason: "account_isolated")
        await hubStore.handleStreamSignal(isolatedSignal, for: profileA, conversationId: "conv-a1")

        let afterIsoA = domainStore.loadDomain(hubId: "hub-a", accountId: "acct-a")
        XCTAssertEqual(afterIsoA?.grant?.accessToken, "tok-a", "account_isolated MUST preserve Keychain grant")
        XCTAssertNil(afterIsoA?.snapshots["conv-a1"], "Revoked room snapshot must be cleared")
        XCTAssertNotNil(afterIsoA?.snapshots["conv-a2"], "Other room snapshot in same domain must be preserved")
        XCTAssertEqual(afterIsoA?.previews.map(\.conversationId), ["conv-a2"])
        XCTAssertEqual(afterIsoA?.queue.map(\.conversationId), ["conv-a2"])
        XCTAssertEqual(domainStore.loadDomain(hubId: "hub-b", accountId: "acct-b")?.grant?.accessToken, "tok-b")

        // 12c. `force_logout` wipes ONLY Domain A (Keychain + snapshots + queue) and preserves Domain B.
        try seedBothDomains()
        let forceLogoutStore = HubStore(
            domainStore: domainStore,
            session: makeMockSession(),
            notificationPoster: NoOpHubNotificationPoster(),
            oauthSecretStore: secretStore,
            nowMs: { now }
        )
        let forceLogoutSignal = HubWsFrameParser.classifyCloseCode(4401, reason: "force_logout")
        await forceLogoutStore.handleStreamSignal(forceLogoutSignal, for: profileA, conversationId: "conv-a1")

        let wipedForceA = domainStore.loadDomain(hubId: "hub-a", accountId: "acct-a")
        XCTAssertNil(wipedForceA?.grant, "force_logout must wipe Domain A Keychain grant")
        XCTAssertTrue(wipedForceA?.snapshots.isEmpty == true)
        XCTAssertTrue(wipedForceA?.previews.isEmpty == true)
        XCTAssertTrue(wipedForceA?.queue.isEmpty == true)
        XCTAssertEqual(wipedForceA?.authRestriction?.code, .deviceRevoked)
        XCTAssertEqual(domainStore.loadDomain(hubId: "hub-b", accountId: "acct-b")?.grant?.accessToken, "tok-b")

        // 12d. Race-condition frame without `terminateStreams` wipes ONLY Domain A and preserves Domain B.
        try seedBothDomains()
        let raceStore = HubStore(
            domainStore: domainStore,
            session: makeMockSession(),
            notificationPoster: NoOpHubNotificationPoster(),
            oauthSecretStore: secretStore,
            nowMs: { now }
        )
        let raceSignal = HubWsFrameParser.parse(
            text: raceDeviceRevokedFrame,
            expectedHubId: "hub-a",
            expectedAccountId: "acct-a",
            expectedDeviceId: "dev-a",
            subscribedConversationId: "conv-a1"
        )
        await raceStore.handleStreamSignal(raceSignal, for: profileA, conversationId: "conv-a1")

        let wipedRaceA = domainStore.loadDomain(hubId: "hub-a", accountId: "acct-a")
        XCTAssertNil(wipedRaceA?.grant, "Race device_revoked frame without terminateStreams must wipe Domain A")
        XCTAssertTrue(wipedRaceA?.snapshots.isEmpty == true)
        XCTAssertTrue(wipedRaceA?.queue.isEmpty == true)
        XCTAssertEqual(domainStore.loadDomain(hubId: "hub-b", accountId: "acct-b")?.grant?.accessToken, "tok-b")
    }

    // MARK: - 13. Regression (RHEA-772 Important #3): Invite Preview & Pre-OAuth Validation Gate

    @MainActor
    func testInvitePreviewAndOAuthPreCheckBlocksInvalidInvitesBeforeBrowserLaunch() async throws {
        let host = "auth-invite-preview-772.example.test"
        defer { HubAuthMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        let browserLaunchCount = AuthLockedBox(0)

        HubAuthMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/health") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-invprev-772",
                    "hubVersion": "0.27.1",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now,
                    "auth": [
                        "selfRegistrationEnabled": false,
                        "registrationPolicy": "invite_only",
                        "oauthProviders": ["google"]
                    ]
                ])
            }
            if path.hasSuffix("/auth/methods") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "selfRegistrationEnabled": false,
                    "registrationPolicy": "invite_only",
                    "oauthProviders": ["google"]
                ])
            }
            if path.hasSuffix("/auth/invites/hubinv_valid_01") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "valid": true,
                    "status": "valid",
                    "role": "member",
                    "uses": 1,
                    "maxUses": 5,
                    "expiresAtMs": now + 3_600_000,
                    "oauthProviders": ["google"]
                ])
            }
            if path.hasSuffix("/auth/invites/hubinv_invalid") {
                return try authMockJSON(url: request.url!, status: 403, body: ["ok": false, "code": "INVITE_INVALID", "message": "Invalid invite"])
            }
            if path.hasSuffix("/auth/invites/hubinv_expired") {
                return try authMockJSON(url: request.url!, status: 403, body: ["ok": false, "code": "INVITE_EXPIRED", "message": "Expired invite"])
            }
            if path.hasSuffix("/auth/invites/hubinv_exhausted") {
                return try authMockJSON(url: request.url!, status: 403, body: ["ok": false, "code": "INVITE_EXHAUSTED", "message": "Exhausted invite"])
            }
            if path.hasSuffix("/auth/invites/hubinv_revoked") {
                return try authMockJSON(url: request.url!, status: 403, body: ["ok": false, "code": "INVITE_REVOKED", "message": "Revoked invite"])
            }
            if path.hasSuffix("/auth/invites/hubinv_ratelimited") {
                return try authMockJSON(url: request.url!, status: 429, body: ["ok": false, "code": "RATE_LIMITED", "message": "Too many requests"])
            }
            if path.hasSuffix("/auth/oauth/exchange") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "hubId": "hub-invprev-772",
                    "accessToken": "invprev-oauth-access",
                    "refreshToken": "invprev-oauth-refresh",
                    "user": [
                        "userId": "usr_invprev_1",
                        "username": "invprev_user",
                        "email": "invprev@example.test",
                        "emailVerified": true,
                        "displayName": "InvPrev User",
                        "tenantId": "tenant_a",
                        "accountId": "acct_invprev_1",
                        "role": "member",
                        "status": "active"
                    ],
                    "device": [
                        "deviceId": "dev_invprev_1",
                        "accountId": "acct_invprev_1",
                        "deviceKeyFingerprint": "fp_invprev_1",
                        "createdAtMs": now,
                        "accessExpiresAtMs": now + 900_000,
                        "scopes": ["sync:read", "sync:write", "device:manage"]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                return try authMockJSON(url: request.url!, body: ["ok": true, "hubId": "hub-invprev-772", "previews": []])
            }
            if path.hasSuffix("/config/events") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "hubId": "hub-invprev-772",
                    "latestConfigSeq": 0,
                    "requiresFullRefresh": false,
                    "hasMore": false,
                    "events": []
                ])
            }
            return try authMockJSON(url: request.url!, status: 404, body: ["ok": false])
        }

        let secretStore = InMemoryHubSecretStore()
        let starter = MockWebAuthSessionStarter { startURL, _ in
            browserLaunchCount.withLock { $0 += 1 }
            let comps = URLComponents(url: startURL, resolvingAgainstBaseURL: false)
            let state = comps?.queryItems?.first(where: { $0.name == "appState" })?.value ?? ""
            return URL(string: "botark://auth/callback?exchange_code=exch_invprev_ok&state=\(state)&provider=google")!
        }
        let hubStore = HubStore(
            domainStore: HubDomainStore(backend: secretStore),
            session: makeMockSession(),
            notificationPoster: NoOpHubNotificationPoster(),
            oauthSessionStarter: starter,
            oauthSecretStore: secretStore,
            nowMs: { now }
        )

        let discoveredOpt = await hubStore.discoverServer(endpointUrl: "https://\(host)")
        let discovered = try XCTUnwrap(discoveredOpt)

        // 13a. Valid invite preview populates metadata cleanly.
        let validPreviewOpt = await hubStore.previewInvite(discovered: discovered, inviteToken: "hubinv_valid_01")
        let validPreview = try XCTUnwrap(validPreviewOpt)
        XCTAssertTrue(validPreview.valid)
        XCTAssertEqual(validPreview.role, .member)
        XCTAssertEqual(validPreview.uses, 1)
        XCTAssertEqual(validPreview.maxUses, 5)
        XCTAssertEqual(validPreview.remainingUses, 4)
        XCTAssertEqual(validPreview.oauthProviders, [.google])

        // 13b. Every invalid/expired/exhausted/revoked/rate-limited invite blocks BEFORE launching ASWebAuthenticationSession.
        let rejectedCases: [(String, HubAuthErrorCode)] = [
            ("hubinv_invalid", .inviteInvalid),
            ("hubinv_expired", .inviteExpired),
            ("hubinv_exhausted", .inviteExhausted),
            ("hubinv_revoked", .inviteRevoked),
            ("hubinv_ratelimited", .rateLimited)
        ]
        for (token, expectedCode) in rejectedCases {
            let res = await hubStore.signInWithOAuth(
                discovered: discovered,
                provider: .google,
                inviteToken: token
            )
            XCTAssertNil(res, "OAuth sign-in with rejected invite \(token) must fail in-app")
            XCTAssertEqual(hubStore.authRestriction?.code, expectedCode)
            XCTAssertNil(hubStore.invitePreview)
            XCTAssertEqual(
                browserLaunchCount.withLock { $0 },
                0,
                "ASWebAuthenticationSession must NEVER launch for rejected invite \(token)"
            )
        }

        // 13c. Valid invite passes pre-check and launches ASWebAuthenticationSession once.
        let okLogin = await hubStore.signInWithOAuth(
            discovered: discovered,
            provider: .google,
            inviteToken: "hubinv_valid_01"
        )
        XCTAssertEqual(okLogin?.grant.accessToken, "invprev-oauth-access")
        XCTAssertEqual(browserLaunchCount.withLock { $0 }, 1)
    }

    // MARK: - 14. Regression (RHEA-772 Important #4): Forced Password Change Clock Calibration & 401 Code Distinction

    @MainActor
    func testForcedPasswordChangeCalibratesClockAndDistinguishesReplayAndTokenExpiredFromWrongPassword() async throws {
        let host = "auth-pwchange-clock-772.example.test"
        defer { HubAuthMockURLProtocol.unregister(host: host) }

        let clientClock = AuthLockedBox<Int64>(1_760_200_000_000)
        let serverClockOffsetMs: Int64 = 48_000 // Server is 48s ahead of client
        let healthCallCount = AuthLockedBox(0)
        let refreshCallCount = AuthLockedBox(0)
        let forcedChangeError = AuthLockedBox<String?>(nil)
        let seenPasswordChangeHeaderDiff = AuthLockedBox<Int64?>(nil)

        let liveServerNow: @Sendable () -> Int64 = {
            clientClock.withLock { $0 } + serverClockOffsetMs
        }

        HubAuthMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/health") {
                healthCallCount.withLock { $0 += 1 }
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-pwclock-772",
                    "hubVersion": "0.27.1",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": liveServerNow()
                ])
            }
            if path.hasSuffix("/sessions/refresh") {
                refreshCallCount.withLock { $0 += 1 }
                return try authMockJSON(url: request.url!, status: 403, body: [
                    "ok": false,
                    "code": "MUST_CHANGE_PASSWORD",
                    "message": "Password change required"
                ])
            }
            if path.hasSuffix("/auth/password/change") {
                let headerTs = request.value(forHTTPHeaderField: "X-Hub-Timestamp").flatMap(Int64.init)
                let arrivalServerNow = liveServerNow()
                if let headerTs {
                    seenPasswordChangeHeaderDiff.withLock { $0 = abs(arrivalServerNow - headerTs) }
                }
                if let errCode = forcedChangeError.withLock({ $0 }) {
                    return try authMockJSON(url: request.url!, status: 401, body: [
                        "ok": false,
                        "code": errCode,
                        "message": "Simulated \(errCode)"
                    ])
                }
                guard let headerTs, abs(arrivalServerNow - headerTs) <= 1_000 else {
                    return try authMockJSON(url: request.url!, status: 401, body: [
                        "ok": false,
                        "code": "REPLAY_DETECTED",
                        "message": "Clock was not calibrated via /health before password change"
                    ])
                }
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "user": [
                        "userId": "usr_pwclock_1",
                        "username": "pwclock",
                        "email": "pwclock@example.test",
                        "displayName": "PW Clock",
                        "tenantId": "tenant_a",
                        "accountId": "acct_pwclock_1",
                        "role": "member",
                        "status": "active",
                        "mustChangePassword": false
                    ]
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                return try authMockJSON(url: request.url!, body: ["ok": true, "hubId": "hub-pwclock-772", "previews": []])
            }
            if path.hasSuffix("/config/events") {
                return try authMockJSON(url: request.url!, body: [
                    "ok": true,
                    "hubId": "hub-pwclock-772",
                    "latestConfigSeq": 0,
                    "requiresFullRefresh": false,
                    "hasMore": false,
                    "events": []
                ])
            }
            return try authMockJSON(url: request.url!, status: 404, body: ["ok": false])
        }

        let secretStore = InMemoryHubSecretStore()
        let domainStore = HubDomainStore(backend: secretStore)
        let profile = HubProfile(
            hubId: "hub-pwclock-772",
            accountId: "acct_pwclock_1",
            displayName: "PW Clock Hub",
            endpointUrl: "https://\(host)"
        )
        let grant = HubGrant(
            deviceId: "dev_pwclock_1",
            fingerprint: "fp_pwclock_1",
            accessToken: "pwclock-temp-access",
            refreshToken: "pwclock-temp-refresh",
            accessExpiresAtMs: liveServerNow() + 900_000,
            grantedScopes: ["sync:read", "sync:write", "device:manage"]
        )
        let mcpUser = HubUserView(
            userId: "usr_pwclock_1",
            username: "pwclock",
            email: "pwclock@example.test",
            displayName: "PW Clock",
            tenantId: "tenant_a",
            accountId: "acct_pwclock_1",
            role: .member,
            status: .active,
            mustChangePassword: true
        )
        try domainStore.saveDomain(HubDomainState(profile: profile, grant: grant, currentUser: mcpUser))
        domainStore.setActiveDomainKey(profile.domainKey)

        // 14a. Fresh HubApiClient (clockOffsetMs == nil) MUST probe /health before /auth/password/change.
        let freshClient = try HubApiClient(
            profile: profile,
            store: domainStore,
            session: makeMockSession(),
            nowMs: { clientClock.withLock { $0 } }
        )
        let initialOffset = await freshClient.currentClockOffsetMs
        XCTAssertNil(initialOffset)

        // 14b. 401 REPLAY_DETECTED propagates as `.replayDetected` (never overwritten as INVALID_CREDENTIALS).
        forcedChangeError.withLock { $0 = "REPLAY_DETECTED" }
        do {
            _ = try await freshClient.changePassword(currentPassword: "TempPass!2026", newPassword: "StrongNewPass!2026")
            XCTFail("Expected HubClientError.replayDetected")
        } catch HubClientError.replayDetected {
            // expected
        }
        XCTAssertEqual(healthCallCount.withLock { $0 }, 1, "Must call probe() when clockOffsetMs is nil")
        let calibratedOffset = await freshClient.currentClockOffsetMs
        XCTAssertEqual(calibratedOffset, serverClockOffsetMs)
        let diff = try XCTUnwrap(seenPasswordChangeHeaderDiff.withLock { $0 })
        XCTAssertLessThanOrEqual(diff, 1_000, "X-Hub-Timestamp must use calibrated clockOffsetMs")

        // 14c. 401 TOKEN_EXPIRED propagates as `.tokenExpired` (never overwritten as INVALID_CREDENTIALS, zero refresh).
        forcedChangeError.withLock { $0 = "TOKEN_EXPIRED" }
        do {
            _ = try await freshClient.changePassword(currentPassword: "TempPass!2026", newPassword: "StrongNewPass!2026")
            XCTFail("Expected HubClientError.tokenExpired")
        } catch HubClientError.tokenExpired {
            // expected
        }
        XCTAssertEqual(refreshCallCount.withLock { $0 }, 0)

        // 14d. Via HubStore: REPLAY_DETECTED and TOKEN_EXPIRED do NOT report INVALID_CREDENTIALS ("当前密码不正确").
        let hubStore = HubStore(
            domainStore: domainStore,
            session: makeMockSession(),
            notificationPoster: NoOpHubNotificationPoster(),
            oauthSecretStore: secretStore,
            nowMs: { clientClock.withLock { $0 } }
        )
        forcedChangeError.withLock { $0 = "REPLAY_DETECTED" }
        let replayStoreRes = await hubStore.changePassword(currentPassword: "TempPass!2026", newPassword: "StrongNewPass!2026")
        XCTAssertNil(replayStoreRes)
        XCTAssertNotEqual(hubStore.authRestriction?.code, .invalidCredentials)
        XCTAssertTrue(hubStore.lastError?.contains("REPLAY_DETECTED") == true)
        XCTAssertNotNil(hubStore.activeDomain?.grant)

        forcedChangeError.withLock { $0 = "TOKEN_EXPIRED" }
        let expiredStoreRes = await hubStore.changePassword(currentPassword: "TempPass!2026", newPassword: "StrongNewPass!2026")
        XCTAssertNil(expiredStoreRes)
        XCTAssertNotEqual(hubStore.authRestriction?.code, .invalidCredentials)
        XCTAssertTrue(hubStore.lastError?.contains("TOKEN_EXPIRED") == true)
        XCTAssertNotNil(hubStore.activeDomain?.grant)

        // 14e. Once transient error clears, calibrated request succeeds and unlocks workspace.
        forcedChangeError.withLock { $0 = nil }
        let okRes = await hubStore.changePassword(currentPassword: "TempPass!2026", newPassword: "StrongNewPass!2026")
        XCTAssertEqual(okRes?.ok, true)
        XCTAssertFalse(hubStore.isActiveDomainLockedForPasswordChange)
        XCTAssertEqual(refreshCallCount.withLock { $0 }, 0)
    }
}
