import CryptoKit
import Foundation
import Security
#if canImport(AuthenticationServices)
import AuthenticationServices
#endif
#if canImport(UIKit)
import UIKit
#endif

// MARK: - PKCE & Pending OAuth Session (Keychain 10-Minute TTL, Consume-Once)

public struct HubPendingOAuthSession: Codable, Equatable, Sendable {
    public let provider: HubOAuthProvider
    public let endpointUrl: String
    public let allowLoopbackHttp: Bool
    public let hubId: String
    public let appState: String
    public let appCodeVerifier: String
    public let appCodeChallenge: String
    public let inviteToken: String?
    public let clockOffsetMs: Int64?
    public let createdAtMs: Int64
    public let expiresAtMs: Int64

    public init(
        provider: HubOAuthProvider,
        endpointUrl: String,
        allowLoopbackHttp: Bool,
        hubId: String,
        appState: String,
        appCodeVerifier: String,
        appCodeChallenge: String,
        inviteToken: String? = nil,
        clockOffsetMs: Int64? = nil,
        createdAtMs: Int64,
        expiresAtMs: Int64
    ) {
        self.provider = provider
        self.endpointUrl = endpointUrl
        self.allowLoopbackHttp = allowLoopbackHttp
        self.hubId = hubId
        self.appState = appState
        self.appCodeVerifier = appCodeVerifier
        self.appCodeChallenge = appCodeChallenge
        self.inviteToken = inviteToken
        self.clockOffsetMs = clockOffsetMs
        self.createdAtMs = createdAtMs
        self.expiresAtMs = expiresAtMs
    }

    public func isExpired(at nowMs: Int64) -> Bool {
        nowMs > expiresAtMs || nowMs < createdAtMs - HubProtocolConstants.maxClockSkewMs
    }
}

public struct HubOAuthAuthorizationRequest: Equatable, Sendable {
    public let authorizationURL: URL
    public let callbackScheme: String
    public let pendingSession: HubPendingOAuthSession

    public init(
        authorizationURL: URL,
        callbackScheme: String,
        pendingSession: HubPendingOAuthSession
    ) {
        self.authorizationURL = authorizationURL
        self.callbackScheme = callbackScheme
        self.pendingSession = pendingSession
    }
}

public struct HubOAuthCallbackVerification: Equatable, Sendable {
    public let pendingSession: HubPendingOAuthSession
    public let exchangeCode: String

    public init(pendingSession: HubPendingOAuthSession, exchangeCode: String) {
        self.pendingSession = pendingSession
        self.exchangeCode = exchangeCode
    }
}

/// Testable abstraction around `ASWebAuthenticationSession` so Mock XCTests verify
/// the full PKCE / state / callback / exchange lifecycle with zero real browser or OAuth secrets.
public protocol HubWebAuthSessionStarting: Sendable {
    @MainActor
    func authenticate(url: URL, callbackURLScheme: String) async throws -> URL
}

#if canImport(AuthenticationServices) && canImport(UIKit)
@MainActor
private final class SystemPresentationContextProvider: NSObject, ASWebAuthenticationPresentationContextProviding {
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        if let activeWindow = scenes
            .first(where: { $0.activationState == .foregroundActive })?
            .windows
            .first(where: { $0.isKeyWindow })
        {
            return activeWindow
        }
        if let firstWindow = scenes.first?.windows.first {
            return firstWindow
        }
        return ASPresentationAnchor()
    }
}

public final class SystemASWebAuthSessionStarter: HubWebAuthSessionStarting, @unchecked Sendable {
    @MainActor
    private var activeSession: ASWebAuthenticationSession?
    @MainActor
    private var activeProvider: SystemPresentationContextProvider?

    public init() {}

    @MainActor
    public func authenticate(url: URL, callbackURLScheme: String) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            let provider = SystemPresentationContextProvider()
            let session = ASWebAuthenticationSession(
                url: url,
                callbackURLScheme: callbackURLScheme
            ) { [weak self] callbackURL, error in
                Task { @MainActor in
                    self?.activeSession = nil
                    self?.activeProvider = nil
                }
                if let error {
                    let nsError = error as NSError
                    if nsError.domain == ASWebAuthenticationSessionErrorDomain,
                       nsError.code == ASWebAuthenticationSessionError.canceledLogin.rawValue
                    {
                        continuation.resume(throwing: HubClientError.oauthCancelled)
                    } else {
                        continuation.resume(throwing: error)
                    }
                    return
                }
                guard let callbackURL else {
                    continuation.resume(
                        throwing: HubClientError.authRestricted(
                            HubAuthErrorDescriptor.describe(rawCode: "OAUTH_STATE_INVALID")
                        )
                    )
                    return
                }
                continuation.resume(returning: callbackURL)
            }
            session.presentationContextProvider = provider
            session.prefersEphemeralWebBrowserSession = false
            self.activeProvider = provider
            self.activeSession = session
            if !session.start() {
                self.activeSession = nil
                self.activeProvider = nil
                continuation.resume(
                    throwing: HubClientError.authRestricted(
                        HubAuthErrorDescriptor.describe(
                            rawCode: "OAUTH_REDIRECT_INVALID",
                            rawMessage: "无法启动系统认证浏览器会话"
                        )
                    )
                )
            }
        }
    }
}
#else
public final class SystemASWebAuthSessionStarter: HubWebAuthSessionStarting, @unchecked Sendable {
    public init() {}

    @MainActor
    public func authenticate(url: URL, callbackURLScheme: String) async throws -> URL {
        throw HubClientError.authRestricted(
            HubAuthErrorDescriptor.describe(
                rawCode: "OAUTH_DISABLED",
                rawMessage: "当前平台不支持 ASWebAuthenticationSession"
            )
        )
    }
}
#endif

// MARK: - PKCE + Keychain-Backed Short-TTL Coordinator

/// Coordinates `ASWebAuthenticationSession` OAuth flows for Rust Hub v1:
/// - Enforces provider enablement from `/health` + `/auth/methods` (fail-closed when `oauthProviders == []`).
/// - Generates 256-bit cryptographically random `app_state` and RFC 7636 PKCE `S256` verifier/challenge.
/// - Persists temporary PKCE state in `HubSecretStoring` (hardware Keychain in prod, in-memory in tests)
///   with a strict 10-minute TTL so iOS background eviction never loses the verifier.
/// - Consumes and deletes the Keychain record immediately on callback/error/expiry (single-use anti-replay).
public final class HubOAuthCoordinator: @unchecked Sendable {
    public static let callbackScheme = "botark"
    public static let callbackURI = "botark://auth/callback"
    public static let pendingSessionTTLMs: Int64 = 10 * 60 * 1_000
    public static let activePendingIndexKey = "hub_v1::oauth_pending::index"

    private let secretStore: any HubSecretStoring
    private let sessionStarter: any HubWebAuthSessionStarting
    private let nowMs: @Sendable () -> Int64
    private let lock = NSLock()
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    public init(
        secretStore: any HubSecretStoring = KeychainHubSecretStore(),
        sessionStarter: any HubWebAuthSessionStarting = SystemASWebAuthSessionStarter(),
        nowMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
    ) {
        self.secretStore = secretStore
        self.sessionStarter = sessionStarter
        self.nowMs = nowMs
    }

    // MARK: - RFC 7636 PKCE Utilities

    public static func generateRandomBase64URL(byteCount: Int = 32) -> String {
        var bytes = [UInt8](repeating: 0, count: max(16, byteCount))
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        if status != errSecSuccess {
            for idx in bytes.indices {
                bytes[idx] = UInt8.random(in: 0...255)
            }
        }
        return base64URLEncode(Data(bytes))
    }

    public static func codeChallengeS256(for verifier: String) -> String {
        let digest = SHA256.hash(data: Data(verifier.utf8))
        return base64URLEncode(Data(digest))
    }

    public static func base64URLEncode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    /// Constant-time string comparison to prevent timing side-channels on `app_state`.
    public static func constantTimeEquals(_ lhs: String, _ rhs: String) -> Bool {
        let a = Array(lhs.utf8)
        let b = Array(rhs.utf8)
        guard a.count == b.count else { return false }
        var diff: UInt8 = 0
        for idx in a.indices {
            diff |= a[idx] ^ b[idx]
        }
        return diff == 0
    }

    // MARK: - Start & Persist Pending Session

    /// Validates that the Hub explicitly advertises the requested OAuth provider,
    /// creates PKCE + state, persists it in Keychain with 10m TTL, and constructs the start URL.
    public func prepareAuthorization(
        discovered: HubDiscoveredServer,
        provider: HubOAuthProvider,
        inviteToken: String? = nil
    ) throws -> HubOAuthAuthorizationRequest {
        guard discovered.authMethods.oauthProviders.contains(provider) else {
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(rawCode: "OAUTH_DISABLED")
            )
        }

        let baseURL = try HubTransportSecurity.validateEndpointURL(
            discovered.endpointUrl,
            allowLoopback: discovered.allowLoopbackHttp
        )

        let now = nowMs()
        pruneExpiredPendingSessions(now: now)

        let appState = Self.generateRandomBase64URL(byteCount: 32)
        let verifier = Self.generateRandomBase64URL(byteCount: 48)
        let challenge = Self.codeChallengeS256(for: verifier)
        let cleanInvite = inviteToken?.trimmingCharacters(in: .whitespacesAndNewlines)

        let pending = HubPendingOAuthSession(
            provider: provider,
            endpointUrl: discovered.endpointUrl,
            allowLoopbackHttp: discovered.allowLoopbackHttp,
            hubId: discovered.serverInfo.hubId,
            appState: appState,
            appCodeVerifier: verifier,
            appCodeChallenge: challenge,
            inviteToken: (cleanInvite?.isEmpty == false) ? cleanInvite : nil,
            clockOffsetMs: discovered.clockOffsetMs,
            createdAtMs: now,
            expiresAtMs: now + Self.pendingSessionTTLMs
        )

        var startURL = baseURL
            .appendingPathComponent("api/hub/v1/auth/oauth")
            .appendingPathComponent(provider.rawValue)
            .appendingPathComponent("start")
        guard var components = URLComponents(url: startURL, resolvingAgainstBaseURL: false) else {
            throw HubClientError.unsafeEndpoint("Failed to build OAuth start URL")
        }
        var queryItems: [URLQueryItem] = [
            URLQueryItem(name: "clientKind", value: "ios"),
            URLQueryItem(name: "redirectUri", value: Self.callbackURI),
            URLQueryItem(name: "appState", value: appState),
            URLQueryItem(name: "appCodeChallenge", value: challenge),
            URLQueryItem(name: "appCodeChallengeMethod", value: "S256")
        ]
        if let cleanInvite, !cleanInvite.isEmpty {
            queryItems.append(URLQueryItem(name: "invite", value: cleanInvite))
        }
        components.queryItems = queryItems
        guard let built = components.url else {
            throw HubClientError.unsafeEndpoint("Failed to finalize OAuth start URL")
        }
        startURL = built

        try persistPendingSession(pending)
        return HubOAuthAuthorizationRequest(
            authorizationURL: startURL,
            callbackScheme: Self.callbackScheme,
            pendingSession: pending
        )
    }

    /// Runs the full interactive `ASWebAuthenticationSession` flow and returns the verified
    /// single-use `exchange_code` bound to the consumed PKCE session.
    @MainActor
    public func runAuthorizationSession(
        discovered: HubDiscoveredServer,
        provider: HubOAuthProvider,
        inviteToken: String? = nil
    ) async throws -> HubOAuthCallbackVerification {
        let request = try prepareAuthorization(
            discovered: discovered,
            provider: provider,
            inviteToken: inviteToken
        )
        do {
            let callbackURL = try await sessionStarter.authenticate(
                url: request.authorizationURL,
                callbackURLScheme: request.callbackScheme
            )
            return try consumeCallbackURL(callbackURL)
        } catch {
            // If user cancels or system session fails, wipe the unused temporary PKCE state immediately.
            deletePendingSession(forState: request.pendingSession.appState)
            throw error
        }
    }

    /// Consumes and verifies a `botark://auth/callback?...` URL (either from `ASWebAuthenticationSession`
    /// completion or from `BotArkApp.onOpenURL` after background resume).
    public func consumeCallbackURL(_ url: URL) throws -> HubOAuthCallbackVerification {
        let route = BotArkDeepLinkRouter.route(url: url)
        switch route {
        case .hubOAuthCallback(let payload):
            return try consumeCallbackPayload(payload)
        case .rejected(let reason):
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(rawCode: "OAUTH_REDIRECT_INVALID", rawMessage: reason)
            )
        case .legacyDesktopPair, .messagePermalink:
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(rawCode: "OAUTH_REDIRECT_INVALID")
            )
        }
    }

    public func consumeCallbackPayload(_ payload: HubOAuthCallbackPayload) throws -> HubOAuthCallbackVerification {
        let now = nowMs()
        pruneExpiredPendingSessions(now: now)

        // Security invariant: ALWAYS verify and consume a matching unexpired `app_state` BEFORE
        // trusting any callback `errorCode` or `exchangeCode` so untrusted external deep links
        // can never spoof `USER_DISABLED` or other restricted account states.
        guard let returnedState = payload.state?.trimmingCharacters(in: .whitespacesAndNewlines),
              !returnedState.isEmpty
        else {
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(rawCode: "OAUTH_STATE_INVALID")
            )
        }

        guard let pending = takePendingSession(matchingState: returnedState) else {
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(rawCode: "OAUTH_STATE_INVALID")
            )
        }

        guard !pending.isExpired(at: now) else {
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(rawCode: "OAUTH_STATE_INVALID", rawMessage: "OAuth session expired")
            )
        }

        if let callbackProvider = payload.provider, callbackProvider != pending.provider {
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(rawCode: "OAUTH_STATE_INVALID", rawMessage: "OAuth provider mismatch")
            )
        }

        if let errCode = payload.errorCode?.trimmingCharacters(in: .whitespacesAndNewlines), !errCode.isEmpty {
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(
                    rawCode: errCode,
                    rawMessage: payload.errorMessage
                )
            )
        }

        guard let exchangeCode = payload.exchangeCode?.trimmingCharacters(in: .whitespacesAndNewlines),
              !exchangeCode.isEmpty
        else {
            throw HubClientError.authRestricted(
                HubAuthErrorDescriptor.describe(rawCode: "OAUTH_STATE_INVALID", rawMessage: "Missing exchange_code")
            )
        }

        return HubOAuthCallbackVerification(
            pendingSession: pending,
            exchangeCode: exchangeCode
        )
    }

    public func pendingSessionCount() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return loadIndexUnlocked().count
    }

    public func pruneExpiredPendingSessions(now: Int64? = nil) {
        let current = now ?? nowMs()
        lock.lock()
        defer { lock.unlock() }
        let keys = loadIndexUnlocked()
        var retained: [String] = []
        for key in keys {
            guard let data = secretStore.loadData(forAccount: key),
                  let record = try? decoder.decode(HubPendingOAuthSession.self, from: data)
            else {
                secretStore.deleteData(forAccount: key)
                continue
            }
            if record.isExpired(at: current) {
                secretStore.deleteData(forAccount: key)
            } else {
                retained.append(key)
            }
        }
        saveIndexUnlocked(retained)
    }

    // MARK: - Private Keychain Helpers

    private static func storageKey(forState state: String) -> String {
        let hash = SHA256.hash(data: Data(state.utf8))
        let hex = hash.map { String(format: "%02x", $0) }.joined()
        return "hub_v1::oauth_pending::\(hex)"
    }

    private func persistPendingSession(_ session: HubPendingOAuthSession) throws {
        lock.lock()
        defer { lock.unlock() }
        let key = Self.storageKey(forState: session.appState)
        let data = try encoder.encode(session)
        try secretStore.saveData(data, forAccount: key)
        var index = loadIndexUnlocked()
        if !index.contains(key) {
            index.append(key)
            // Keep pending store strictly bounded (max 8 concurrent flows)
            while index.count > 8 {
                let evicted = index.removeFirst()
                secretStore.deleteData(forAccount: evicted)
            }
            saveIndexUnlocked(index)
        }
    }

    private func takePendingSession(matchingState state: String) -> HubPendingOAuthSession? {
        lock.lock()
        defer { lock.unlock() }
        let key = Self.storageKey(forState: state)
        guard let data = secretStore.loadData(forAccount: key),
              let record = try? decoder.decode(HubPendingOAuthSession.self, from: data)
        else {
            return nil
        }
        // Consume immediately regardless of validation outcome (single-use anti-replay).
        secretStore.deleteData(forAccount: key)
        var index = loadIndexUnlocked()
        index.removeAll { $0 == key }
        saveIndexUnlocked(index)
        guard Self.constantTimeEquals(record.appState, state) else {
            return nil
        }
        return record
    }

    private func deletePendingSession(forState state: String) {
        lock.lock()
        defer { lock.unlock() }
        let key = Self.storageKey(forState: state)
        secretStore.deleteData(forAccount: key)
        var index = loadIndexUnlocked()
        index.removeAll { $0 == key }
        saveIndexUnlocked(index)
    }

    private func loadIndexUnlocked() -> [String] {
        guard let data = secretStore.loadData(forAccount: Self.activePendingIndexKey),
              let keys = try? decoder.decode([String].self, from: data)
        else {
            return []
        }
        return keys
    }

    private func saveIndexUnlocked(_ keys: [String]) {
        if keys.isEmpty {
            secretStore.deleteData(forAccount: Self.activePendingIndexKey)
            return
        }
        if let data = try? encoder.encode(keys) {
            try? secretStore.saveData(data, forAccount: Self.activePendingIndexKey)
        }
    }
}
