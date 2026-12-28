import Foundation
import Observation

public enum HubConnectionStatus: Equatable, Sendable {
    case disconnected
    case connecting
    case connected
    case backgroundSuspended
    case blocked(String)
    case revoked(String)

    public var label: String {
        switch self {
        case .disconnected: return "DISCONNECTED"
        case .connecting: return "CONNECTING"
        case .connected: return "LIVE HUB WS"
        case .backgroundSuspended: return "BACKGROUND PAUSED"
        case .blocked: return "INCOMPATIBLE"
        case .revoked: return "REVOKED"
        }
    }
}

/// Independent observable state container for Rust Hub v1 domains, multi-Hub switching,
/// real-time WebSocket subscriptions, incremental delta catch-up, on-demand attachment previews,
/// visible-only read ACKs, background friend collaboration Active Runs/cards/history, and
/// privacy-redacted local notifications.
/// Strictly decoupled from legacy `BotArkStore` / `DesktopBridgeClient`.
@Observable
@MainActor
public final class HubStore {
    public static let shared = HubStore()

    public private(set) var domains: [HubDomainState] = []
    public private(set) var activeDomainKey: String?
    public private(set) var connectionStatus: HubConnectionStatus = .disconnected
    public internal(set) var selectedConversationId: String?
    public private(set) var selectedCollabThreadId: String?
    public private(set) var isBusy = false
    public private(set) var lastError: String?
    public private(set) var nodeNotice: String?
    public private(set) var attachmentNotice: String?
    public private(set) var collabNotice: String?
    public private(set) var collabCapability: HubCollabCapability = .unknown
    public private(set) var configRefreshCount: Int = 0
    public private(set) var collabRefreshCount: Int = 0
    public private(set) var isAppForegroundActive: Bool = true
    public private(set) var notificationAuthStatus: HubNotificationAuthorizationStatus = .notDetermined
    public private(set) var lastNotificationDeliveryResult: HubNotificationDeliveryResult?
    public private(set) var discoveredServer: HubDiscoveredServer?
    public private(set) var invitePreview: HubInvitePreview?
    public private(set) var authRestriction: HubAuthErrorDescriptor?
    public private(set) var pendingPermalinkTarget: HubMessagePermalinkTarget?
    public private(set) var lastDeepLinkNotice: String?
    public var shouldPresentHubSheet: Bool = false
    public private(set) var ambiguousPermalinkDomains: [HubDomainState] = []
    public private(set) var navigationReturnStack: [HubNavigationReturnEntry] = []
    public private(set) var activeWindowState: HubConversationWindowState?
    public private(set) var windowedMessagesByConversation: [String: [HubMessageRecord]] = [:]
    public private(set) var highlightedMessageId: String?
    public private(set) var scrollToMessageRequestId: String?
    public private(set) var scrollToMessageNonce: UInt64 = 0
    public private(set) var resolvedReferencesByKey: [String: HubResolvedMessageReferenceItem] = [:]
    public private(set) var permalinkNotice: String?

    private let domainStore: HubDomainStore
    private let session: URLSession?
    private let nowMs: @Sendable () -> Int64
    private let wsClient: HubWebSocketClient
    private let notificationPoster: any HubNotificationPosting
    public let oauthCoordinator: HubOAuthCoordinator
    private var apiClients: [String: HubApiClient] = [:]
    /// Strictly per-domain in-memory attachment preview cache. NEVER shared across `(hubId, accountId)` domains.
    private var attachmentPreviewCache: [String: HubDownloadedAttachment] = [:]
    /// Raw cached collaboration feed tagged by domainKey; always dynamically re-filtered by `collabFeed`.
    private var rawCollabFeed: HubCollabFeed?
    private var rawCollabFeedDomainKey: String?
    /// Monotonic generation incremented on domain switch/revocation so late callbacks NEVER restore revoked cache.
    private var storeGeneration: UInt64 = 0
    private var revokedRoomGenerations: [String: UInt64] = [:]
    private var isCollabActionInFlight = false
    /// Set when an established stream disconnects so the next `.ready` runs full reconnect catch-up without double-fetching initial connects.
    private var needsReconnectReconcile = false
    private var highlightClearTask: Task<Void, Never>?
    private var inFlightReferenceKeys: Set<String> = []

    /// Single-flight coalescing state for `reconcileCollab` so overlapping WS frames (`collab_run.updated` + `collab_thread.updated`)
    /// never race or double-deliver notifications.
    private struct PendingCollabReconcile {
        var conversationId: String?
        var selectedThreadId: String?
        var eventId: String?
    }
    private var isCollabReconcileRunning = false
    private var pendingCollabReconcile: PendingCollabReconcile?
    private var collabReconcileWaiters: [CheckedContinuation<Void, Never>] = []
    /// Per-domain `(domainKey::runId)` reservation set held across async `notificationPoster` calls.
    private var inFlightNotificationKeys: Set<String> = []

    public init(
        domainStore: HubDomainStore = HubDomainStore(),
        session: URLSession? = nil,
        notificationPoster: any HubNotificationPosting = UserNotificationCenterHubPoster(),
        oauthSessionStarter: any HubWebAuthSessionStarting = SystemASWebAuthSessionStarter(),
        oauthSecretStore: (any HubSecretStoring)? = nil,
        nowMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
    ) {
        self.domainStore = domainStore
        self.session = session
        self.notificationPoster = notificationPoster
        self.nowMs = nowMs
        self.wsClient = HubWebSocketClient(session: session)
        let resolvedOAuthStore = oauthSecretStore ?? domainStore.backend
        self.oauthCoordinator = HubOAuthCoordinator(
            secretStore: resolvedOAuthStore,
            sessionStarter: oauthSessionStarter,
            nowMs: nowMs
        )
        reloadDomains()
    }

    public var activeDomain: HubDomainState? {
        guard let activeDomainKey else { return domains.first }
        return domains.first { $0.profile.domainKey == activeDomainKey }
    }

    public var activeSnapshot: HubConversationSnapshot? {
        guard let selectedConversationId else { return nil }
        return activeDomain?.snapshots[selectedConversationId]
    }

    public var clientVersionDisplay: String {
        HubProtocolConstants.clientVersion
    }

    /// True when the active domain authenticated with `MUST_CHANGE_PASSWORD` and must change password
    /// before accessing conversations or sending messages.
    public var isActiveDomainLockedForPasswordChange: Bool {
        activeDomain?.isLockedForPasswordChange == true
    }

    public var activeAccountAuthState: HubAccountAuthState {
        if let restriction = authRestriction {
            return .restricted(restriction)
        }
        return activeDomain?.accountAuthState ?? .unauthenticated
    }

    public func clearInvitePreview() {
        invitePreview = nil
    }

    /// Discovers Hub capabilities (`/health` + `/auth/methods`) for the auto-discover login flow.
    @discardableResult
    public func discoverServer(
        endpointUrl: String,
        allowLoopbackHttp: Bool = false
    ) async -> HubDiscoveredServer? {
        isBusy = true
        lastError = nil
        authRestriction = nil
        invitePreview = nil
        defer { isBusy = false }
        do {
            let discovered = try await HubApiClient.discoverServer(
                endpointUrl: endpointUrl,
                allowLoopbackHttp: allowLoopbackHttp,
                session: session,
                nowMs: nowMs
            )
            discoveredServer = discovered
            return discovered
        } catch let error as HubClientError {
            if case .authRestricted(let descriptor) = error {
                authRestriction = descriptor
            }
            lastError = error.localizedDescription
            return nil
        } catch {
            lastError = error.localizedDescription
            return nil
        }
    }

    /// Previews and validates an admin invite token (`GET /api/hub/v1/auth/invites/:token`)
    /// so invalid/expired/exhausted/revoked/rate-limited invites surface in-app banners directly.
    @discardableResult
    public func previewInvite(
        discovered: HubDiscoveredServer,
        inviteToken: String
    ) async -> HubInvitePreview? {
        isBusy = true
        lastError = nil
        authRestriction = nil
        invitePreview = nil
        defer { isBusy = false }
        do {
            let preview = try await HubApiClient.previewInvite(
                discovered: discovered,
                inviteToken: inviteToken,
                session: session,
                nowMs: nowMs
            )
            invitePreview = preview
            return preview
        } catch let error as HubClientError {
            if case .authRestricted(let descriptor) = error {
                authRestriction = descriptor
            }
            lastError = error.localizedDescription
            return nil
        } catch {
            lastError = error.localizedDescription
            return nil
        }
    }

    /// Signs in using email or legacy username + password, automatically binding the server `(hubId, accountId)` domain.
    @discardableResult
    public func loginWithPassword(
        discovered: HubDiscoveredServer,
        identifier: String,
        password: String,
        deviceName: String = "BotArk iOS",
        displayName: String? = nil,
        tenantId: String? = nil,
        includeAttachmentRead: Bool = false
    ) async -> HubLoginResult? {
        isBusy = true
        lastError = nil
        authRestriction = nil
        defer { isBusy = false }
        do {
            let result = try await HubApiClient.loginWithPassword(
                discovered: discovered,
                identifier: identifier,
                password: password,
                deviceName: deviceName,
                displayName: displayName,
                tenantId: tenantId,
                includeAttachmentRead: includeAttachmentRead,
                store: domainStore,
                session: session,
                nowMs: nowMs
            )
            apiClients.removeValue(forKey: result.profile.domainKey)
            reloadDomains()
            if !result.mustChangePassword {
                if let client = try? clientFor(profile: result.profile) {
                    _ = try? await client.pullConfigEventsAndRefreshPreviews()
                }
                reloadDomains()
                await reconcileCollab(selectedThreadId: nil, eventId: nil)
                await connectStream()
                await consumePendingPermalinkIfReady()
            } else {
                selectedConversationId = nil
                await disconnectStream()
            }
            return result
        } catch let error as HubClientError {
            if case .authRestricted(let descriptor) = error {
                authRestriction = descriptor
            }
            lastError = error.localizedDescription
            reloadDomains()
            return nil
        } catch {
            lastError = error.localizedDescription
            reloadDomains()
            return nil
        }
    }

    /// Activates an invited account (`POST /api/hub/v1/auth/register`). If the backend does not issue
    /// a session directly on registration, transparently completes `loginWithPassword` with the new credentials.
    @discardableResult
    public func registerWithInvite(
        discovered: HubDiscoveredServer,
        inviteToken: String,
        email: String?,
        username: String?,
        password: String,
        displayName: String? = nil,
        deviceName: String = "BotArk iOS",
        includeAttachmentRead: Bool = false
    ) async -> HubLoginResult? {
        isBusy = true
        lastError = nil
        authRestriction = nil
        defer { isBusy = false }
        do {
            let reg = try await HubApiClient.registerWithInvite(
                discovered: discovered,
                inviteToken: inviteToken,
                email: email,
                username: username,
                password: password,
                displayName: displayName,
                deviceName: deviceName,
                includeAttachmentRead: includeAttachmentRead,
                store: domainStore,
                session: session,
                nowMs: nowMs
            )
            if let grant = reg.grant, let profile = reg.profile {
                apiClients.removeValue(forKey: profile.domainKey)
                reloadDomains()
                let loginResult = HubLoginResult(
                    profile: profile,
                    user: reg.user,
                    grant: grant,
                    mustChangePassword: reg.user.mustChangePassword
                )
                if !loginResult.mustChangePassword {
                    if let client = try? clientFor(profile: profile) {
                        _ = try? await client.pullConfigEventsAndRefreshPreviews()
                    }
                    reloadDomains()
                    await reconcileCollab(selectedThreadId: nil, eventId: nil)
                    await connectStream()
                    await consumePendingPermalinkIfReady()
                }
                return loginResult
            }
            let loginIdentifier = email?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
                ? email!.trimmingCharacters(in: .whitespacesAndNewlines)
                : (username?.trimmingCharacters(in: .whitespacesAndNewlines) ?? reg.user.username)
            let result = try await HubApiClient.loginWithPassword(
                discovered: discovered,
                identifier: loginIdentifier,
                password: password,
                deviceName: deviceName,
                displayName: displayName,
                includeAttachmentRead: includeAttachmentRead,
                store: domainStore,
                session: session,
                nowMs: nowMs
            )
            apiClients.removeValue(forKey: result.profile.domainKey)
            reloadDomains()
            if !result.mustChangePassword {
                if let client = try? clientFor(profile: result.profile) {
                    _ = try? await client.pullConfigEventsAndRefreshPreviews()
                }
                reloadDomains()
                await reconcileCollab(selectedThreadId: nil, eventId: nil)
                await connectStream()
                await consumePendingPermalinkIfReady()
            }
            return result
        } catch let error as HubClientError {
            if case .authRestricted(let descriptor) = error {
                authRestriction = descriptor
            }
            lastError = error.localizedDescription
            reloadDomains()
            return nil
        } catch {
            lastError = error.localizedDescription
            reloadDomains()
            return nil
        }
    }

    /// Runs `ASWebAuthenticationSession` + PKCE OAuth flow and exchanges the 60s single-use `exchange_code`.
    @discardableResult
    public func signInWithOAuth(
        discovered: HubDiscoveredServer,
        provider: HubOAuthProvider,
        inviteToken: String? = nil,
        deviceName: String = "BotArk iOS",
        includeAttachmentRead: Bool = false
    ) async -> HubLoginResult? {
        isBusy = true
        lastError = nil
        authRestriction = nil
        defer { isBusy = false }
        do {
            let cleanInvite = inviteToken?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let cleanInvite, !cleanInvite.isEmpty {
                invitePreview = nil
                let preview = try await HubApiClient.previewInvite(
                    discovered: discovered,
                    inviteToken: cleanInvite,
                    session: session,
                    nowMs: nowMs
                )
                invitePreview = preview
                guard preview.valid else {
                    throw HubClientError.authRestricted(
                        HubAuthErrorDescriptor.describe(rawCode: "INVITE_INVALID")
                    )
                }
            }
            let verification = try await oauthCoordinator.runAuthorizationSession(
                discovered: discovered,
                provider: provider,
                inviteToken: cleanInvite
            )
            let result = try await HubApiClient.exchangeOAuthCode(
                verification: verification,
                serverInfo: discovered.serverInfo,
                deviceName: deviceName,
                includeAttachmentRead: includeAttachmentRead,
                store: domainStore,
                session: session,
                nowMs: nowMs
            )
            apiClients.removeValue(forKey: result.profile.domainKey)
            reloadDomains()
            if !result.mustChangePassword {
                if let client = try? clientFor(profile: result.profile) {
                    _ = try? await client.pullConfigEventsAndRefreshPreviews()
                }
                reloadDomains()
                await reconcileCollab(selectedThreadId: nil, eventId: nil)
                await connectStream()
                await consumePendingPermalinkIfReady()
            }
            return result
        } catch let error as HubClientError {
            if case .authRestricted(let descriptor) = error {
                authRestriction = descriptor
            }
            lastError = error.localizedDescription
            reloadDomains()
            return nil
        } catch {
            lastError = error.localizedDescription
            reloadDomains()
            return nil
        }
    }

    /// Completes a forced or user-initiated password change on the active domain.
    @discardableResult
    public func changePassword(
        currentPassword: String,
        newPassword: String
    ) async -> HubPasswordChangeResult? {
        guard let domain = activeDomain else { return nil }
        isBusy = true
        lastError = nil
        authRestriction = nil
        defer { isBusy = false }
        do {
            let client = try clientFor(profile: domain.profile)
            let res = try await client.changePassword(
                currentPassword: currentPassword,
                newPassword: newPassword
            )
            reloadDomains()
            if res.requiresRelogin {
                await disconnectStream()
                selectedConversationId = nil
            } else {
                _ = try? await client.pullConfigEventsAndRefreshPreviews()
                reloadDomains()
                await connectStream()
                await consumePendingPermalinkIfReady()
            }
            return res
        } catch let error as HubClientError {
            if case .authRestricted(let descriptor) = error {
                authRestriction = descriptor
            }
            handleDomainError(error, domainKey: domain.profile.domainKey)
            return nil
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey)
            return nil
        }
    }

    public func refreshAuthMe() async -> HubUserView? {
        guard let domain = activeDomain, domain.grant != nil else { return nil }
        let startGen = storeGeneration
        do {
            let client = try clientFor(profile: domain.profile)
            let user = try await client.fetchAuthMe()
            guard storeGeneration == startGen, activeDomainKey == domain.profile.domainKey else { return nil }
            reloadDomains()
            if user.mustChangePassword {
                selectedConversationId = nil
                await disconnectStream()
            }
            return user
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey, generation: startGen)
            return nil
        }
    }

    /// Logs out ONLY the active `(hubId, accountId)` domain, wiping its Keychain credentials, cache,
    /// pending outbox, and notifications without affecting any other saved Hub/account domains.
    public func logoutActiveDomain() async {
        guard let domain = activeDomain else { return }
        let boundKey = domain.profile.domainKey
        storeGeneration &+= 1
        await disconnectStream()
        if let client = try? clientFor(profile: domain.profile) {
            await client.logout()
        } else {
            domainStore.clearCredentials(hubId: domain.profile.hubId, accountId: domain.profile.accountId)
        }
        purgeAttachmentCache(domainKey: boundKey)
        clearCollabCache()
        pendingCollabReconcile = nil
        inFlightNotificationKeys = inFlightNotificationKeys.filter { !$0.hasPrefix("\(boundKey)::") }
        let prefix = HubNotificationPrivacySanitizer.domainIdentifierPrefix(
            hubId: domain.profile.hubId,
            accountId: domain.profile.accountId
        )
        await notificationPoster.removeNotifications(forDomainPrefix: prefix)
        selectedConversationId = nil
        selectedCollabThreadId = nil
        clearPermalinkTransientState(clearPendingTarget: true)
        connectionStatus = .disconnected
        authRestriction = nil
        reloadDomains()
    }

    public func issueSelfPairingChallenge(allowedScopes: [String]? = nil) async -> HubSelfPairingChallenge? {
        guard let domain = activeDomain, domain.grant != nil else { return nil }
        isBusy = true
        lastError = nil
        defer { isBusy = false }
        do {
            let client = try clientFor(profile: domain.profile)
            return try await client.issueSelfPairingChallenge(allowedScopes: allowedScopes)
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey)
            return nil
        }
    }

    /// Processes a routed Hub deep link (`botark://auth/callback` or message permalink).
    @discardableResult
    public func handleRoutedDeepLink(
        _ route: BotArkDeepLinkRoute,
        deviceName: String = "BotArk iOS",
        originAnchorMessageId: String? = nil
    ) async -> Bool {
        lastDeepLinkNotice = nil
        permalinkNotice = nil
        switch route {
        case .hubOAuthCallback(let payload):
            shouldPresentHubSheet = true
            let hadActiveHealthyDomain = (activeDomain?.grant != nil && activeDomain?.authRestriction == nil)
            isBusy = true
            defer { isBusy = false }
            do {
                let verification = try oauthCoordinator.consumeCallbackPayload(payload)
                lastError = nil
                authRestriction = nil
                let result = try await HubApiClient.exchangeOAuthCode(
                    verification: verification,
                    serverInfo: discoveredServer?.serverInfo,
                    deviceName: deviceName,
                    store: domainStore,
                    session: session,
                    nowMs: nowMs
                )
                apiClients.removeValue(forKey: result.profile.domainKey)
                reloadDomains()
                if !result.mustChangePassword {
                    if let client = try? clientFor(profile: result.profile) {
                        _ = try? await client.pullConfigEventsAndRefreshPreviews()
                    }
                    reloadDomains()
                    await connectStream()
                    await consumePendingPermalinkIfReady()
                }
                return true
            } catch let error as HubClientError {
                if case .authRestricted(let descriptor) = error {
                    if descriptor.code == .oauthStateInvalid && hadActiveHealthyDomain {
                        // Never allow an unmatched/spoofed external OAuth callback to pollute an active session domain.
                        lastDeepLinkNotice = "已忽略未匹配本地活跃流程的 OAuth 回调（\(descriptor.code.rawValue)）。"
                    } else {
                        authRestriction = descriptor
                        lastError = error.localizedDescription
                    }
                } else {
                    lastError = error.localizedDescription
                }
                return false
            } catch {
                lastError = error.localizedDescription
                return false
            }

        case .messagePermalink(let target):
            shouldPresentHubSheet = true
            guard HubPermalinkCodec.sanitizePostLoginRedirect(target.canonicalRelativePath) != "/" else {
                lastDeepLinkNotice = "已拒绝不安全的深链接：目标路径未通过白名单校验"
                return false
            }
            let match = HubPermalinkCodec.matchDomain(for: target, among: domains)
            switch match {
            case .matched(let domain):
                ambiguousPermalinkDomains = []
                let switchedDomains = domain.profile.domainKey != activeDomainKey
                if switchedDomains {
                    await switchDomain(to: domain.profile.domainKey)
                }
                guard let resolvedDomain = activeDomain else { return false }
                if resolvedDomain.grant == nil {
                    pendingPermalinkTarget = target
                    lastDeepLinkNotice = "已暂存目标消息链接（\(target.canonicalRelativePath)），请先登录对应 Hub 账号后自动跳转。"
                    return true
                }
                if resolvedDomain.isLockedForPasswordChange {
                    pendingPermalinkTarget = target
                    lastDeepLinkNotice = "请先完成强制修改密码，完成后将自动跳转至目标消息。"
                    return true
                }
                pendingPermalinkTarget = nil
                return await openMessagePermalink(
                    target,
                    recordReturnFromOrigin: !switchedDomains,
                    originAnchorMessageId: originAnchorMessageId
                )
            case .ambiguous(let candidates):
                pendingPermalinkTarget = target
                ambiguousPermalinkDomains = candidates
                let names = candidates.map(\.profile.displayName).joined(separator: " / ")
                lastDeepLinkNotice = "该链接匹配多个已保存 Hub 域（\(names)），请手动选择目标 Hub 后继续（绝不自动轮询探测）。"
                return false
            case .unpairedHub(let label):
                pendingPermalinkTarget = nil
                ambiguousPermalinkDomains = []
                lastDeepLinkNotice = "该链接指向未连接的其他 Hub（\(label)），请先添加并登录对应 Hub（绝不外发其他域凭据）。"
                return false
            }

        case .rejected(let reason):
            shouldPresentHubSheet = true
            lastDeepLinkNotice = "已拒绝不安全的深链接：\(reason)"
            return false

        case .legacyDesktopPair:
            return false
        }
    }

    /// Resolves an ambiguous multi-Hub permalink after the user explicitly selects one paired Hub domain.
    @discardableResult
    public func selectAmbiguousPermalinkDomain(_ domainKey: String) async -> Bool {
        guard let target = pendingPermalinkTarget,
              ambiguousPermalinkDomains.contains(where: { $0.profile.domainKey == domainKey })
        else {
            return false
        }
        ambiguousPermalinkDomains = []
        await switchDomain(to: domainKey)
        guard let domain = activeDomain else { return false }
        if domain.grant == nil {
            pendingPermalinkTarget = target
            lastDeepLinkNotice = "已选择 \(domain.profile.displayName)，请先登录后自动跳转至目标消息。"
            return true
        }
        if domain.isLockedForPasswordChange {
            pendingPermalinkTarget = target
            lastDeepLinkNotice = "请先完成强制修改密码，完成后将自动跳转至目标消息。"
            return true
        }
        pendingPermalinkTarget = nil
        return await openMessagePermalink(target, recordReturnFromOrigin: false)
    }

    public func dismissAmbiguousPermalinkSelection() {
        ambiguousPermalinkDomains = []
        pendingPermalinkTarget = nil
        lastDeepLinkNotice = nil
    }

    /// Consumes a staged post-login permalink ONCE after authentication and password-change gates clear.
    private func consumePendingPermalinkIfReady() async {
        guard let target = pendingPermalinkTarget,
              let domain = activeDomain,
              domain.grant != nil,
              !domain.blocked,
              !domain.isLockedForPasswordChange
        else {
            return
        }
        guard HubPermalinkCodec.sanitizePostLoginRedirect(target.canonicalRelativePath) != "/" else {
            pendingPermalinkTarget = nil
            return
        }
        // Only consume if the authenticated domain actually matches the staged target's hub/origin constraints.
        let match = HubPermalinkCodec.matchDomain(for: target, among: [domain])
        guard case .matched = match else {
            return
        }
        // Clear BEFORE async network call so pending redirect is consumed strictly once (POS-03).
        pendingPermalinkTarget = nil
        _ = await openMessagePermalink(target, recordReturnFromOrigin: false)
    }

    /// Builds a canonical HTTPS permalink for a Hub message, strictly blocking offline/unsynced messages.
    public func buildPermalink(for message: HubMessageRecord) -> Result<String, HubPermalinkError> {
        guard let domain = activeDomain else {
            return .failure(.invalidOrigin("未选择 Hub 域"))
        }
        let inOutbox = domain.queue.contains { $0.clientMessageId == message.messageId }
        let isSynced = !inOutbox && (message.seq ?? 0) > 0
        do {
            let link = try HubPermalinkCodec.buildPermalinkForDomain(
                domain,
                conversationId: message.conversationId,
                messageId: message.messageId,
                seq: message.seq,
                isSynced: isSynced,
                allDomains: domains
            )
            return .success(link)
        } catch let error as HubPermalinkError {
            return .failure(error)
        } catch {
            return .failure(.malformedPermalink(error.localizedDescription))
        }
    }

    /// Returns the currently displayed timeline for a conversation: windowed history when jumped to a distant
    /// message via `/context`, otherwise the live cached conversation snapshot.
    public func activeDisplayMessages(for conversationId: String) -> [HubMessageRecord] {
        if activeWindowState?.conversationId == conversationId,
           let windowed = windowedMessagesByConversation[conversationId]
        {
            return windowed
        }
        return activeDomain?.snapshots[conversationId]?.messages ?? []
    }

    /// Opens a target message via `GET /api/hub/v1/conversations/{convId}/messages/{msgId}/context`,
    /// switches conversation, enters windowed history mode, highlights the target for 1800ms,
    /// and pushes the previous reading position onto `navigationReturnStack`.
    @discardableResult
    public func openMessagePermalink(
        _ target: HubMessagePermalinkTarget,
        recordReturnFromOrigin: Bool = true,
        originAnchorMessageId: String? = nil
    ) async -> Bool {
        await jumpToMessage(
            conversationId: target.conversationId,
            messageId: target.messageId,
            recordReturnFromOrigin: recordReturnFromOrigin,
            originAnchorMessageId: originAnchorMessageId
        )
    }

    @discardableResult
    public func jumpToMessage(
        conversationId: String,
        messageId: String,
        recordReturnFromOrigin: Bool = true,
        originAnchorMessageId: String? = nil
    ) async -> Bool {
        guard let domain = activeDomain, domain.grant != nil, !domain.blocked else {
            permalinkNotice = HubClientError.notAuthenticated.localizedDescription
            return false
        }
        if domain.isLockedForPasswordChange {
            let descriptor = HubAuthErrorDescriptor.describe(rawCode: "MUST_CHANGE_PASSWORD")
            authRestriction = descriptor
            lastError = HubClientError.authRestricted(descriptor).localizedDescription
            return false
        }
        guard HubPermalinkCodec.isValidEntityId(conversationId),
              HubPermalinkCodec.isValidEntityId(messageId)
        else {
            permalinkNotice = HubPermalinkError.invalidIdentifier("conversationId or messageId").localizedDescription
            return false
        }

        let startGen = storeGeneration
        let boundDomainKey = domain.profile.domainKey

        let previousConvId = selectedConversationId
        let previousTitle: String? = previousConvId.flatMap { convId in
            if activeWindowState?.conversationId == convId, let t = activeWindowState?.conversationTitle {
                return t
            }
            return domain.snapshots[convId]?.title
                ?? domain.ordinaryPreviews.first(where: { $0.conversationId == convId })?.title
        }
        let resolvedOriginAnchor = originAnchorMessageId
            ?? previousConvId.flatMap { domain.readAnchors[$0] }
            ?? previousConvId.flatMap { activeDisplayMessages(for: $0).last?.messageId }

        isBusy = true
        lastError = nil
        permalinkNotice = nil
        defer { isBusy = false }

        do {
            let client = try clientFor(profile: domain.profile)
            let context = try await client.fetchMessageContext(
                conversationId: conversationId,
                messageId: messageId,
                before: HubPermalinkConstants.contextDefaultBefore,
                after: HubPermalinkConstants.contextDefaultAfter
            )
            guard storeGeneration == startGen, activeDomainKey == boundDomainKey else { return false }

            if recordReturnFromOrigin, let prevConv = previousConvId {
                if prevConv != conversationId || resolvedOriginAnchor != messageId {
                    pushReturnEntry(
                        HubNavigationReturnEntry(
                            domainKey: boundDomainKey,
                            hubId: domain.profile.hubId,
                            conversationId: prevConv,
                            conversationTitle: previousTitle,
                            anchorMessageId: resolvedOriginAnchor,
                            pushedAtMs: nowMs()
                        )
                    )
                }
            }

            selectedConversationId = conversationId
            selectedCollabThreadId = nil
            windowedMessagesByConversation[conversationId] = context.messages
            activeWindowState = HubConversationWindowState(
                conversationId: conversationId,
                conversationTitle: context.conversationTitle,
                targetMessageId: context.targetMessageId,
                targetDeleted: context.targetDeleted,
                firstSeq: context.window.firstSeq,
                lastSeq: context.window.lastSeq,
                hasBefore: context.window.hasBefore,
                hasAfter: context.window.hasAfter,
                latestVisibleSeq: context.window.latestVisibleSeq
            )

            triggerMessageFocusAndHighlight(messageId: context.targetMessageId)
            if context.targetDeleted {
                permalinkNotice = "目标消息已删除，正文与附件已不可访问"
            }
            await resolveReferences(for: context.messages)
            reloadDomains()
            await connectStream()
            return true
        } catch HubClientError.messageUnavailable {
            guard storeGeneration == startGen, activeDomainKey == boundDomainKey else { return false }
            // Anti-enumeration: unified copy, zero metadata leakage, active session preserved.
            permalinkNotice = HubClientError.messageUnavailable.localizedDescription
            return false
        } catch let error as HubClientError {
            guard storeGeneration == startGen, activeDomainKey == boundDomainKey else { return false }
            if case .rateLimited = error {
                permalinkNotice = error.localizedDescription
                return false
            }
            handleDomainError(error, domainKey: boundDomainKey, generation: startGen)
            return false
        } catch {
            guard storeGeneration == startGen, activeDomainKey == boundDomainKey else { return false }
            permalinkNotice = error.localizedDescription
            return false
        }
    }

    /// Loads older history messages strictly before `activeWindowState.firstSeq`.
    @discardableResult
    public func loadOlderMessagesPage(conversationId: String) async -> Bool {
        guard let domain = activeDomain, domain.grant != nil, !domain.blocked,
              !domain.isLockedForPasswordChange,
              var win = activeWindowState,
              win.conversationId == conversationId,
              win.hasBefore,
              let beforeSeq = win.firstSeq
        else {
            return false
        }
        let startGen = storeGeneration
        let boundDomainKey = domain.profile.domainKey
        isBusy = true
        defer { isBusy = false }
        do {
            let client = try clientFor(profile: domain.profile)
            let page = try await client.fetchConversationMessagesPage(
                conversationId: conversationId,
                beforeSeq: beforeSeq,
                afterSeq: nil,
                limit: HubPermalinkConstants.historyDefaultLimit
            )
            guard storeGeneration == startGen, activeDomainKey == boundDomainKey else { return false }
            let existing = windowedMessagesByConversation[conversationId] ?? []
            let merged = mergeAscendingMessages(existing: existing, incoming: page.messages)
            windowedMessagesByConversation[conversationId] = merged
            win.firstSeq = page.pagination.firstSeq ?? merged.compactMap(\.seq).min() ?? win.firstSeq
            win.hasBefore = page.pagination.hasBefore
            win.latestVisibleSeq = page.pagination.latestVisibleSeq ?? win.latestVisibleSeq
            activeWindowState = win
            await resolveReferences(for: page.messages)
            return true
        } catch HubClientError.messageUnavailable {
            permalinkNotice = HubClientError.messageUnavailable.localizedDescription
            return false
        } catch {
            handleDomainError(error, domainKey: boundDomainKey, generation: startGen)
            return false
        }
    }

    /// Loads newer history messages strictly after `activeWindowState.lastSeq`.
    @discardableResult
    public func loadNewerMessagesPage(conversationId: String) async -> Bool {
        guard let domain = activeDomain, domain.grant != nil, !domain.blocked,
              !domain.isLockedForPasswordChange,
              var win = activeWindowState,
              win.conversationId == conversationId,
              win.hasAfter,
              let afterSeq = win.lastSeq
        else {
            return false
        }
        let startGen = storeGeneration
        let boundDomainKey = domain.profile.domainKey
        isBusy = true
        defer { isBusy = false }
        do {
            let client = try clientFor(profile: domain.profile)
            let page = try await client.fetchConversationMessagesPage(
                conversationId: conversationId,
                beforeSeq: nil,
                afterSeq: afterSeq,
                limit: HubPermalinkConstants.historyDefaultLimit
            )
            guard storeGeneration == startGen, activeDomainKey == boundDomainKey else { return false }
            let existing = windowedMessagesByConversation[conversationId] ?? []
            let merged = mergeAscendingMessages(existing: existing, incoming: page.messages)
            windowedMessagesByConversation[conversationId] = merged
            win.lastSeq = page.pagination.lastSeq ?? merged.compactMap(\.seq).max() ?? win.lastSeq
            win.hasAfter = page.pagination.hasAfter
            win.latestVisibleSeq = page.pagination.latestVisibleSeq ?? win.latestVisibleSeq
            activeWindowState = win
            await resolveReferences(for: page.messages)
            return true
        } catch HubClientError.messageUnavailable {
            permalinkNotice = HubClientError.messageUnavailable.localizedDescription
            return false
        } catch {
            handleDomainError(error, domainKey: boundDomainKey, generation: startGen)
            return false
        }
    }

    /// Exits distant windowed history mode and returns to the latest live conversation tail.
    public func exitWindowedHistoryAndSyncLatest(conversationId: String) async {
        if activeWindowState?.conversationId == conversationId {
            activeWindowState = nil
        }
        windowedMessagesByConversation.removeValue(forKey: conversationId)
        await refreshConversationDeltaOrSnapshot(conversationId)
    }

    /// Pops the top cross-conversation / distant-jump return entry and restores origin conversation & anchor.
    @discardableResult
    public func popNavigationReturnStack() async -> Bool {
        guard let entry = navigationReturnStack.popLast(),
              let domain = activeDomain,
              entry.domainKey == domain.profile.domainKey
        else {
            return false
        }
        permalinkNotice = nil

        if let anchorId = entry.anchorMessageId {
            let cachedMessages = domain.snapshots[entry.conversationId]?.messages ?? []
            if cachedMessages.contains(where: { $0.messageId == anchorId }) {
                activeWindowState = nil
                windowedMessagesByConversation.removeValue(forKey: entry.conversationId)
                selectedConversationId = entry.conversationId
                selectedCollabThreadId = nil
                triggerMessageFocusAndHighlight(messageId: anchorId, highlight: false)
                await connectStream()
                return true
            }
            return await jumpToMessage(
                conversationId: entry.conversationId,
                messageId: anchorId,
                recordReturnFromOrigin: false
            )
        }

        activeWindowState = nil
        await openConversation(entry.conversationId)
        return true
    }

    /// Resolves structured cross-conversation `references` for the given messages on demand,
    /// caching per-domain and enforcing strict anti-enumeration & zero-copy attachment rules.
    public func resolveReferences(for messages: [HubMessageRecord]) async {
        guard let domain = activeDomain, domain.grant != nil, !domain.blocked,
              !domain.isLockedForPasswordChange
        else {
            return
        }
        var uniqueToResolve: [HubMessageReference] = []
        var seen = Set<String>()
        for msg in messages where !msg.isDeleted {
            for ref in msg.references {
                let key = ref.cacheKey
                if resolvedReferencesByKey[key] == nil,
                   !inFlightReferenceKeys.contains(key),
                   seen.insert(key).inserted
                {
                    uniqueToResolve.append(ref)
                }
            }
        }
        guard !uniqueToResolve.isEmpty else { return }

        let startGen = storeGeneration
        let boundDomainKey = domain.profile.domainKey
        let reservedKeys = uniqueToResolve.map(\.cacheKey)
        for key in reservedKeys {
            inFlightReferenceKeys.insert(key)
        }
        defer {
            for key in reservedKeys {
                inFlightReferenceKeys.remove(key)
            }
        }

        do {
            let client = try clientFor(profile: domain.profile)
            let resolved = try await client.resolveMessageReferences(uniqueToResolve)
            guard storeGeneration == startGen, activeDomainKey == boundDomainKey else { return }
            for item in resolved {
                resolvedReferencesByKey[item.reference.cacheKey] = item
            }
        } catch let error as HubClientError {
            guard storeGeneration == startGen, activeDomainKey == boundDomainKey else { return }
            switch error {
            case .rateLimited, .messageUnavailable:
                permalinkNotice = error.localizedDescription
            default:
                handleDomainError(error, domainKey: boundDomainKey, generation: startGen)
            }
        } catch {
            // Non-fatal reference preview failure preserves active chat session.
            guard storeGeneration == startGen, activeDomainKey == boundDomainKey else { return }
            permalinkNotice = "跨会话引用预览加载失败，请稍后重试"
        }
    }

    /// Fetches an authorized image attachment referenced inside a resolved cross-conversation reference card.
    /// Rejects non-authenticated / anonymous public fetchPaths and preserves active session on `attachment:read` denial.
    public func fetchReferencedAttachmentPreview(
        sourceConversationId: String,
        attachment: HubResolvedReferenceAttachment
    ) async -> HubDownloadedAttachment? {
        guard attachment.hasSafeFetchPath else {
            attachmentNotice = "已拒绝非受权附件路径（禁止匿名公网或含凭据直链）"
            return nil
        }
        guard let domain = activeDomain, let grant = domain.grant else {
            attachmentNotice = HubClientError.notAuthenticated.localizedDescription
            return nil
        }
        let startGen = storeGeneration
        attachmentNotice = nil

        guard grant.hasAttachmentRead else {
            attachmentNotice = HubClientError.attachmentScopeRequired.localizedDescription
            return nil
        }

        let cacheKey = Self.previewCacheKey(
            domainKey: domain.profile.domainKey,
            conversationId: sourceConversationId,
            attachmentId: attachment.attachmentId
        )
        if let cached = attachmentPreviewCache[cacheKey] {
            return cached
        }

        do {
            let client = try clientFor(profile: domain.profile)
            let downloaded = try await client.fetchAttachment(
                conversationId: sourceConversationId,
                attachmentId: attachment.attachmentId,
                allowAuthorizedReference: true
            )
            if storeGeneration == startGen && activeDomainKey == domain.profile.domainKey {
                attachmentPreviewCache[cacheKey] = downloaded
            }
            reloadDomains()
            return downloaded
        } catch let error as HubClientError {
            switch error {
            case .attachmentScopeRequired, .attachmentAccessDenied, .messageUnavailable:
                attachmentNotice = error.localizedDescription
                reloadDomains()
            default:
                handleDomainError(
                    error,
                    domainKey: domain.profile.domainKey,
                    conversationId: nil,
                    generation: startGen
                )
            }
            return nil
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey, generation: startGen)
            return nil
        }
    }

    /// Manually switches to a locally paired Hub matching a `cross_hub` reference card without leaking credentials.
    @discardableResult
    public func switchToPairedHub(hubId: String, targetConversationId: String? = nil, targetMessageId: String? = nil) async -> Bool {
        let matching = domains.filter { $0.profile.hubId == hubId }
        guard !matching.isEmpty else {
            permalinkNotice = "本地尚未配对 Hub（\(hubId)），请先添加并登录对应 Hub。"
            return false
        }
        if matching.count > 1, let convId = targetConversationId, let msgId = targetMessageId {
            let target = HubMessagePermalinkTarget(
                origin: nil,
                hubId: hubId,
                conversationId: convId,
                messageId: msgId,
                isNativeScheme: false
            )
            pendingPermalinkTarget = target
            ambiguousPermalinkDomains = matching
            lastDeepLinkNotice = "发现多个属于 \(hubId) 的本地账号域，请手动选择后再跳转。"
            return false
        }
        let chosen = matching[0]
        await switchDomain(to: chosen.profile.domainKey)
        if let convId = targetConversationId, let msgId = targetMessageId {
            let target = HubMessagePermalinkTarget(
                origin: nil,
                hubId: hubId,
                conversationId: convId,
                messageId: msgId,
                isNativeScheme: false
            )
            if chosen.grant == nil || chosen.isLockedForPasswordChange {
                pendingPermalinkTarget = target
                lastDeepLinkNotice = "已切换至 \(chosen.profile.displayName)，完成登录后将自动跳转至目标消息。"
                return true
            }
            return await openMessagePermalink(target, recordReturnFromOrigin: false)
        }
        return true
    }

    private func pushReturnEntry(_ entry: HubNavigationReturnEntry) {
        navigationReturnStack.append(entry)
        if navigationReturnStack.count > HubPermalinkConstants.returnStackMaxDepth {
            navigationReturnStack.removeFirst(navigationReturnStack.count - HubPermalinkConstants.returnStackMaxDepth)
        }
    }

    private func triggerMessageFocusAndHighlight(messageId: String, highlight: Bool = true) {
        scrollToMessageRequestId = messageId
        scrollToMessageNonce &+= 1
        highlightClearTask?.cancel()
        highlightClearTask = nil
        guard highlight else {
            highlightedMessageId = nil
            return
        }
        highlightedMessageId = messageId
        let targetId = messageId
        highlightClearTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(HubPermalinkConstants.highlightDurationMs) * 1_000_000)
            guard !Task.isCancelled, let self else { return }
            if self.highlightedMessageId == targetId {
                self.highlightedMessageId = nil
            }
        }
    }

    private func mergeAscendingMessages(
        existing: [HubMessageRecord],
        incoming: [HubMessageRecord]
    ) -> [HubMessageRecord] {
        var byId: [String: HubMessageRecord] = [:]
        byId.reserveCapacity(existing.count + incoming.count)
        for msg in existing {
            byId[msg.messageId] = msg
        }
        for msg in incoming {
            byId[msg.messageId] = msg
        }
        return byId.values.sorted { lhs, rhs in
            let ls = lhs.seq ?? 0
            let rs = rhs.seq ?? 0
            if ls != rs { return ls < rs }
            return (lhs.createdAtMs ?? 0) < (rhs.createdAtMs ?? 0)
        }
    }

    private func clearPermalinkTransientState(clearPendingTarget: Bool) {
        highlightClearTask?.cancel()
        highlightClearTask = nil
        activeWindowState = nil
        windowedMessagesByConversation.removeAll()
        highlightedMessageId = nil
        scrollToMessageRequestId = nil
        resolvedReferencesByKey.removeAll()
        inFlightReferenceKeys.removeAll()
        navigationReturnStack.removeAll()
        ambiguousPermalinkDomains = []
        permalinkNotice = nil
        if clearPendingTarget {
            pendingPermalinkTarget = nil
        }
    }

    /// Dynamically re-filtered collaboration feed for the active domain.
    /// Returns `nil` when unauthenticated, blocked, revoked, unsupported, or domain-mismatched.
    public var collabFeed: HubCollabFeed? {
        guard let domain = activeDomain,
              !domain.blocked,
              domain.grant != nil,
              collabCapability != .unsupported,
              rawCollabFeedDomainKey == domain.profile.domainKey,
              let feed = rawCollabFeed
        else {
            return nil
        }

        let allowedRooms = Set(domain.ordinaryPreviews.map(\.conversationId))
        func isVisible(room: String, callerAccount: String) -> Bool {
            guard allowedRooms.contains(room) else { return false }
            if callerAccount == domain.profile.accountId { return true }
            if let snap = domain.snapshots[room] {
                return domain.isCrossAccountAuthorized && snap.conversationKind == "group"
            }
            if let preview = domain.ordinaryPreviews.first(where: { $0.conversationId == room }) {
                return domain.isCrossAccountAuthorized && preview.kind == "group"
            }
            return false
        }

        let runs = feed.runs.filter {
            $0.hubId == domain.profile.hubId
                && isVisible(room: $0.sourceConversationId, callerAccount: $0.callerRoute.accountId)
        }
        let threads = feed.threads.filter {
            $0.hubId == domain.profile.hubId
                && isVisible(room: $0.sourceConversationId, callerAccount: $0.callerRoute.accountId)
        }
        let detail = feed.detail.flatMap { detail -> HubCollabThreadDetail? in
            guard detail.thread.hubId == domain.profile.hubId,
                  isVisible(
                    room: detail.thread.sourceConversationId,
                    callerAccount: detail.thread.callerRoute.accountId
                  )
            else {
                return nil
            }
            return detail
        }
        return HubCollabFeed(runs: runs, threads: threads, detail: detail, serverTimeMs: feed.serverTimeMs)
    }

    public var activeCollabRuns: [HubCollabRun] {
        guard let feed = collabFeed else { return [] }
        return feed.activeRuns
    }

    public var canMutateCollab: Bool {
        guard let domain = activeDomain,
              !domain.blocked,
              let grant = domain.grant,
              grant.hasSyncWrite,
              !isCollabActionInFlight
        else {
            return false
        }
        return true
    }

    /// Honest notification status summary reflecting authorization, mute state, foreground state,
    /// and latest real delivery result (never claims success on denial, failure, or background pause).
    public var notificationStatusSummary: String {
        if !isAppForegroundActive {
            return HubNotificationConstants.backgroundSuspensionNotice
        }
        if activeDomain?.collabNotificationsMuted == true {
            return "此账号域已静音，协作结束不弹出系统通知"
        }
        if let last = lastNotificationDeliveryResult {
            switch last {
            case .deniedNotAuthorized, .failed, .suppressedBackgroundSuspended:
                return last.localizedSummary
            case .delivered, .suppressedMuted, .suppressedDuplicate, .suppressedBaseline:
                break
            }
        }
        return notificationAuthStatus.localizedDescription
    }

    public func reloadDomains() {
        domains = domainStore.listAllDomains()
        let savedActive = domainStore.activeDomainKey()
        if let savedActive, domains.contains(where: { $0.profile.domainKey == savedActive }) {
            activeDomainKey = savedActive
        } else {
            activeDomainKey = domains.first?.profile.domainKey
        }
    }

    public func addProfile(_ profile: HubProfile) throws {
        try profile.validate()
        let client = try clientFor(profile: profile)
        _ = client
        domainStore.setActiveDomainKey(profile.domainKey)
        reloadDomains()
        lastError = nil
    }

    public func switchDomain(to domainKey: String) async {
        guard domains.contains(where: { $0.profile.domainKey == domainKey }) else { return }
        storeGeneration &+= 1
        if let previousKey = activeDomainKey, previousKey != domainKey {
            purgeAttachmentCache(domainKey: previousKey)
        }
        await disconnectStream()
        domainStore.setActiveDomainKey(domainKey)
        activeDomainKey = domainKey
        selectedConversationId = nil
        selectedCollabThreadId = nil
        clearCollabCache()
        clearPermalinkTransientState(clearPendingTarget: false)
        collabCapability = .unknown
        pendingCollabReconcile = nil
        inFlightNotificationKeys.removeAll()
        needsReconnectReconcile = false
        lastError = nil
        nodeNotice = nil
        attachmentNotice = nil
        collabNotice = nil
        authRestriction = nil
        lastNotificationDeliveryResult = nil
        connectionStatus = .disconnected
        reloadDomains()
        authRestriction = activeDomain?.authRestriction
    }

    public func revokeDomain(hubId: String, accountId: String) async {
        storeGeneration &+= 1
        let key = "\(hubId)::\(accountId)"
        purgeAttachmentCache(domainKey: key)
        inFlightNotificationKeys = inFlightNotificationKeys.filter { !$0.hasPrefix("\(key)::") }
        let prefix = HubNotificationPrivacySanitizer.domainIdentifierPrefix(hubId: hubId, accountId: accountId)
        await notificationPoster.removeNotifications(forDomainPrefix: prefix)
        if activeDomainKey == key {
            await disconnectStream()
            selectedConversationId = nil
            selectedCollabThreadId = nil
            clearCollabCache()
            clearPermalinkTransientState(clearPendingTarget: true)
            collabCapability = .unknown
            pendingCollabReconcile = nil
            needsReconnectReconcile = false
            connectionStatus = .disconnected
            attachmentNotice = nil
            collabNotice = nil
            lastNotificationDeliveryResult = nil
        }
        if let client = apiClients[key] {
            await client.invalidateCurrentDomainCredentials()
        }
        apiClients.removeValue(forKey: key)
        domainStore.removeDomain(hubId: hubId, accountId: accountId)
        reloadDomains()
    }

    /// Handles iOS foreground/background transitions honestly.
    /// Background suspension stops live WS and never claims real-time push; returning to foreground reconciles.
    public func handleScenePhase(isForegroundActive: Bool) async {
        self.isAppForegroundActive = isForegroundActive
        if !isForegroundActive {
            await wsClient.disconnect()
            if activeDomain?.grant != nil && activeDomain?.blocked == false {
                connectionStatus = .backgroundSuspended
                needsReconnectReconcile = true
            }
            return
        }

        await refreshNotificationAuthorizationStatus()
        guard let domain = activeDomain, domain.grant != nil, !domain.blocked else { return }
        await reconcileAfterReconnect(selectedThreadId: selectedCollabThreadId)
        await connectStream()
    }

    public func refreshNotificationAuthorizationStatus() async {
        notificationAuthStatus = await notificationPoster.authorizationStatus()
    }

    public func requestNotificationAuthorization() async {
        let status = await notificationPoster.requestAuthorization()
        notificationAuthStatus = status
        if !status.canDeliver {
            lastNotificationDeliveryResult = .deniedNotAuthorized(status: status)
        }
    }

    public func toggleCollabNotificationsMuted() async {
        guard let domain = activeDomain else { return }
        let nextMuted = !domain.collabNotificationsMuted
        do {
            let client = try clientFor(profile: domain.profile)
            try await client.setCollabNotificationsMuted(nextMuted)
            reloadDomains()
            collabNotice = nextMuted ? "已静音当前账号域的后台协作提醒" : "已恢复当前账号域的后台协作提醒"
        } catch {
            collabNotice = error.localizedDescription
        }
    }

    public func probeActiveHub() async {
        guard let domain = activeDomain else { return }
        isBusy = true
        lastError = nil
        defer { isBusy = false }
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.probe()
            reloadDomains()
        } catch {
            lastError = error.localizedDescription
            if case HubClientError.clientVersionUnsupported = error {
                connectionStatus = .blocked(error.localizedDescription)
            }
            reloadDomains()
        }
    }

    public func pairActiveHub(
        pairingToken: String,
        deviceName: String = "BotArk iOS",
        includeAttachmentRead: Bool = false
    ) async {
        guard let domain = activeDomain else { return }
        isBusy = true
        lastError = nil
        attachmentNotice = nil
        collabNotice = nil
        collabCapability = .unknown
        defer { isBusy = false }
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.pair(
                pairingToken: pairingToken,
                deviceName: deviceName,
                includeAttachmentRead: includeAttachmentRead
            )
            _ = try? await client.pullConfigEventsAndRefreshPreviews()
            reloadDomains()
            await reconcileCollab(selectedThreadId: nil, eventId: nil)
            await connectStream()
            await consumePendingPermalinkIfReady()
        } catch {
            lastError = error.localizedDescription
            reloadDomains()
        }
    }

    /// Passive config + preview catch-up triggered by server broadcasts or cross-room events.
    /// Intentionally NEVER selects a room, NEVER reconnects WebSocket, and NEVER flushes the local outbox.
    public func refreshPreviewsOnly() async {
        guard let domain = activeDomain, domain.grant != nil else { return }
        let startGen = storeGeneration
        lastError = nil
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.pullConfigEventsAndRefreshPreviews()
            guard storeGeneration == startGen, activeDomainKey == domain.profile.domainKey else { return }
            reloadDomains()
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey, generation: startGen)
        }
    }

    /// Passive delta-first refresh for an already-open conversation (auto-falls back to `/snapshot`).
    /// Intentionally NEVER tears down or rebuilds the active WebSocket stream and NEVER flushes outbox.
    public func refreshConversationDeltaOrSnapshot(_ conversationId: String) async {
        guard let domain = activeDomain, domain.grant != nil else { return }
        let startGen = storeGeneration
        let roomKey = Self.roomScopeKey(domainKey: domain.profile.domainKey, conversationId: conversationId)
        let startRoomGen = revokedRoomGenerations[roomKey] ?? 0
        lastError = nil
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.syncConversation(conversationId: conversationId)
            guard storeGeneration == startGen,
                  activeDomainKey == domain.profile.domainKey,
                  (revokedRoomGenerations[roomKey] ?? 0) == startRoomGen
            else {
                return
            }
            reloadDomains()
        } catch {
            handleDomainError(
                error,
                domainKey: domain.profile.domainKey,
                conversationId: conversationId,
                generation: startGen
            )
        }
    }

    /// Kept for source compatibility with callers expecting snapshot refresh without WS rebuild.
    public func refreshConversationSnapshot(_ conversationId: String) async {
        await refreshConversationDeltaOrSnapshot(conversationId)
    }

    public func refreshConversations() async {
        guard let domain = activeDomain, domain.grant != nil else { return }
        let startGen = storeGeneration
        isBusy = true
        lastError = nil
        defer { isBusy = false }
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.pullConfigEventsAndRefreshPreviews()
            guard storeGeneration == startGen, activeDomainKey == domain.profile.domainKey else { return }
            _ = try await client.flushPendingQueue()
            nodeNotice = await client.lastNodeNotice
            if let openRoom = selectedConversationId {
                _ = try? await client.syncConversation(conversationId: openRoom)
            }
            reloadDomains()
            await reconcileCollab(selectedThreadId: selectedCollabThreadId, eventId: nil)
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey, generation: startGen)
        }
    }

    /// Reconciles config/previews, open room cursor/snapshot, and collaboration runs/threads
    /// after WebSocket reconnect or cold app restart. Immediately reloads domain previews before
    /// deciding whether `selectedConversationId` is still authorized, ensures active runs converge
    /// to 0 when terminal, unread/read anchors stay consistent, and notifications never duplicate.
    public func reconcileAfterReconnect(selectedThreadId: String? = nil) async {
        guard let domain = activeDomain, domain.grant != nil, !domain.blocked else { return }
        let startGen = storeGeneration
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.pullConfigEventsAndRefreshPreviews()
            guard storeGeneration == startGen, activeDomainKey == domain.profile.domainKey else { return }
            reloadDomains()

            if let openRoom = selectedConversationId {
                if activeDomain?.ordinaryPreviews.contains(where: { $0.conversationId == openRoom }) == true {
                    _ = try? await client.syncConversation(conversationId: openRoom)
                } else {
                    // Room was removed or revoked while disconnected: clear selection and skip sync.
                    selectedConversationId = nil
                    selectedCollabThreadId = nil
                    purgeRevokedRoomFromCollabCache(openRoom)
                }
            }
            guard storeGeneration == startGen, activeDomainKey == domain.profile.domainKey else { return }
            reloadDomains()
            await reconcileCollab(
                conversationId: selectedConversationId,
                selectedThreadId: selectedConversationId == nil ? nil : (selectedThreadId ?? selectedCollabThreadId),
                eventId: nil
            )
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey, generation: startGen)
        }
    }

    /// Reconciles authoritative `/api/hub/v1/collab/runs` and `/threads` state for the active domain,
    /// serialized via single-flight coalescing so overlapping WS frames (`collab_run.updated` +
    /// `collab_thread.updated`) or reconnect reconciles never race or double-deliver notifications.
    public func reconcileCollab(
        conversationId: String? = nil,
        selectedThreadId: String? = nil,
        eventId: String? = nil
    ) async {
        if isCollabReconcileRunning {
            var next = pendingCollabReconcile ?? PendingCollabReconcile(
                conversationId: nil,
                selectedThreadId: nil,
                eventId: nil
            )
            if let conversationId { next.conversationId = conversationId }
            if let selectedThreadId { next.selectedThreadId = selectedThreadId }
            if let eventId { next.eventId = eventId }
            pendingCollabReconcile = next
            await withCheckedContinuation { continuation in
                collabReconcileWaiters.append(continuation)
            }
            return
        }

        isCollabReconcileRunning = true
        defer {
            isCollabReconcileRunning = false
            let waiters = collabReconcileWaiters
            collabReconcileWaiters.removeAll(keepingCapacity: false)
            for waiter in waiters {
                waiter.resume()
            }
        }

        var currentRequest = PendingCollabReconcile(
            conversationId: conversationId,
            selectedThreadId: selectedThreadId,
            eventId: eventId
        )

        while true {
            await executeSingleCollabReconcile(
                conversationId: currentRequest.conversationId,
                selectedThreadId: currentRequest.selectedThreadId,
                eventId: currentRequest.eventId
            )
            guard let queued = pendingCollabReconcile else { break }
            pendingCollabReconcile = nil
            currentRequest = queued
        }
    }

    private func executeSingleCollabReconcile(
        conversationId: String?,
        selectedThreadId: String?,
        eventId: String?
    ) async {
        guard let domain = activeDomain,
              let grant = domain.grant,
              !domain.blocked
        else {
            clearCollabCache()
            return
        }
        _ = grant
        let boundDomainKey = domain.profile.domainKey
        let startGen = storeGeneration
        let targetRoom = conversationId ?? selectedConversationId
        let targetRoomKey = targetRoom.map { Self.roomScopeKey(domainKey: boundDomainKey, conversationId: $0) }
        let startRoomGen = targetRoomKey.map { revokedRoomGenerations[$0] ?? 0 }
        let resolvedThreadId = selectedThreadId ?? selectedCollabThreadId

        do {
            let client = try clientFor(profile: domain.profile)
            let startClientEpoch = await client.currentDomainEpoch()
            guard let feed = try await client.loadCollabFeed(
                selectedConversationId: targetRoom,
                selectedThreadId: resolvedThreadId
            ) else {
                guard storeGeneration == startGen, activeDomainKey == boundDomainKey else { return }
                clearCollabCache()
                return
            }

            // Drop stale responses if domain switched/revoked or active room was revoked while in flight.
            let latestClientEpoch = await client.currentDomainEpoch()
            guard storeGeneration == startGen,
                  activeDomainKey == boundDomainKey,
                  latestClientEpoch == startClientEpoch,
                  activeDomain?.grant != nil,
                  activeDomain?.blocked == false
            else {
                return
            }
            if let targetRoomKey,
               let startRoomGen,
               (revokedRoomGenerations[targetRoomKey] ?? 0) != startRoomGen
            {
                return
            }

            collabCapability = .supported
            rawCollabFeed = feed
            rawCollabFeedDomainKey = boundDomainKey
            collabRefreshCount += 1
            collabNotice = nil

            await evaluateAndDeliverCollabNotifications(
                client: client,
                domain: domain,
                feed: feed,
                eventId: eventId,
                startGen: startGen
            )
            reloadDomains()
        } catch HubClientError.collabUnsupported {
            guard storeGeneration == startGen, activeDomainKey == boundDomainKey else { return }
            collabCapability = .unsupported
            clearCollabCache()
            collabNotice = nil
        } catch let error as HubClientError {
            switch error {
            case .collabPermissionDenied, .syncWriteScopeRequired, .collabConflict, .collabOwnershipRequired:
                guard storeGeneration == startGen, activeDomainKey == boundDomainKey else { return }
                collabNotice = error.localizedDescription
            default:
                handleDomainError(error, domainKey: boundDomainKey, conversationId: targetRoom, generation: startGen)
            }
        } catch {
            guard storeGeneration == startGen, activeDomainKey == boundDomainKey else { return }
            collabNotice = "协作状态暂不可用，请刷新或检查网络"
        }
    }

    public func selectCollabThread(_ threadId: String?, conversationId: String? = nil) async {
        selectedCollabThreadId = threadId
        await reconcileCollab(
            conversationId: conversationId ?? selectedConversationId,
            selectedThreadId: threadId,
            eventId: nil
        )
    }

    // MARK: - Server-Authorized Collaboration Write Actions (No Optimistic Local Mutation)

    @discardableResult
    public func cancelCollabRun(_ run: HubCollabRun, reason: String? = nil) async -> Bool {
        guard let domain = activeDomain, domain.grant != nil, !domain.blocked else { return false }
        let startGen = storeGeneration
        isCollabActionInFlight = true
        collabNotice = nil
        defer { isCollabActionInFlight = false }

        do {
            let client = try clientFor(profile: domain.profile)
            let cancelledRun = try await client.cancelCollabRun(run: run, reason: reason)
            guard storeGeneration == startGen, activeDomainKey == domain.profile.domainKey else { return false }
            await reconcileCollab(
                conversationId: run.sourceConversationId,
                selectedThreadId: selectedCollabThreadId,
                eventId: nil
            )
            if cancelledRun.isActive {
                collabNotice = "已提交取消请求，等待执行节点中止"
            } else {
                collabNotice = "已取消该后台协作任务"
            }
            return true
        } catch {
            handleCollabActionError(error, domainKey: domain.profile.domainKey, generation: startGen)
            return false
        }
    }

    @discardableResult
    public func retryCollabRun(
        _ run: HubCollabRun,
        retryIdempotencyKey: String = UUID().uuidString,
        topicKey: String? = nil
    ) async -> Bool {
        guard let domain = activeDomain, domain.grant != nil, !domain.blocked else { return false }
        let startGen = storeGeneration
        isCollabActionInFlight = true
        collabNotice = nil
        defer { isCollabActionInFlight = false }

        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.retryCollabRun(
                run: run,
                retryIdempotencyKey: retryIdempotencyKey,
                topicKey: topicKey
            )
            guard storeGeneration == startGen, activeDomainKey == domain.profile.domainKey else { return false }
            await reconcileCollab(
                conversationId: run.sourceConversationId,
                selectedThreadId: selectedCollabThreadId,
                eventId: nil
            )
            collabNotice = "已提交服务端授权重试"
            return true
        } catch {
            handleCollabActionError(error, domainKey: domain.profile.domainKey, generation: startGen)
            return false
        }
    }

    @discardableResult
    public func archiveCollabThread(_ thread: HubCollabThread, reason: String? = nil) async -> Bool {
        guard let domain = activeDomain, domain.grant != nil, !domain.blocked else { return false }
        let startGen = storeGeneration
        isCollabActionInFlight = true
        collabNotice = nil
        defer { isCollabActionInFlight = false }

        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.archiveCollabThread(thread: thread, reason: reason)
            guard storeGeneration == startGen, activeDomainKey == domain.profile.domainKey else { return false }
            await reconcileCollab(
                conversationId: thread.sourceConversationId,
                selectedThreadId: thread.collabThreadId,
                eventId: nil
            )
            collabNotice = "协作主题已归档"
            return true
        } catch {
            handleCollabActionError(error, domainKey: domain.profile.domainKey, generation: startGen)
            return false
        }
    }

    @discardableResult
    public func reopenCollabThread(_ thread: HubCollabThread) async -> Bool {
        guard let domain = activeDomain, domain.grant != nil, !domain.blocked else { return false }
        let startGen = storeGeneration
        isCollabActionInFlight = true
        collabNotice = nil
        defer { isCollabActionInFlight = false }

        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.reopenCollabThread(thread: thread)
            guard storeGeneration == startGen, activeDomainKey == domain.profile.domainKey else { return false }
            await reconcileCollab(
                conversationId: thread.sourceConversationId,
                selectedThreadId: thread.collabThreadId,
                eventId: nil
            )
            collabNotice = "协作主题已重开"
            return true
        } catch {
            handleCollabActionError(error, domainKey: domain.profile.domainKey, generation: startGen)
            return false
        }
    }

    @discardableResult
    public func createCollabThread(
        basedOn thread: HubCollabThread,
        topicLabel: String
    ) async -> Bool {
        guard let domain = activeDomain, domain.grant != nil, !domain.blocked else { return false }
        let startGen = storeGeneration
        isCollabActionInFlight = true
        collabNotice = nil
        defer { isCollabActionInFlight = false }

        do {
            let client = try clientFor(profile: domain.profile)
            let created = try await client.createCollabThread(
                sourceConversationId: thread.sourceConversationId,
                callerRoute: thread.callerRoute,
                targetRoute: thread.targetRoute,
                topicLabel: topicLabel
            )
            guard storeGeneration == startGen, activeDomainKey == domain.profile.domainKey else { return false }
            selectedCollabThreadId = created.collabThreadId
            await reconcileCollab(
                conversationId: thread.sourceConversationId,
                selectedThreadId: created.collabThreadId,
                eventId: nil
            )
            collabNotice = "已创建新协作主题"
            return true
        } catch {
            handleCollabActionError(error, domainKey: domain.profile.domainKey, generation: startGen)
            return false
        }
    }

    /// Opens a conversation using delta-first sync (auto-fallback to `/snapshot`) and subscribes WS.
    /// Intentionally NEVER sends a read ACK upon opening; read ACK waits for genuine viewport visibility.
    public func openConversation(_ conversationId: String) async {
        guard let domain = activeDomain, domain.grant != nil else { return }
        if domain.isLockedForPasswordChange {
            let descriptor = HubAuthErrorDescriptor.describe(rawCode: "MUST_CHANGE_PASSWORD")
            authRestriction = descriptor
            lastError = HubClientError.authRestricted(descriptor).localizedDescription
            selectedConversationId = nil
            return
        }
        let startGen = storeGeneration
        selectedConversationId = conversationId
        selectedCollabThreadId = nil
        if activeWindowState?.conversationId != conversationId {
            activeWindowState = nil
        }
        isBusy = true
        lastError = nil
        attachmentNotice = nil
        collabNotice = nil
        permalinkNotice = nil
        defer { isBusy = false }
        do {
            let client = try clientFor(profile: domain.profile)
            let snap = try await client.syncConversation(conversationId: conversationId)
            guard storeGeneration == startGen, activeDomainKey == domain.profile.domainKey else { return }
            reloadDomains()
            await resolveReferences(for: snap.messages)
            await reconcileCollab(selectedThreadId: nil, eventId: nil)
            await connectStream()
        } catch {
            handleDomainError(
                error,
                domainKey: domain.profile.domainKey,
                conversationId: conversationId,
                generation: startGen
            )
        }
    }

    /// Enqueues and attempts immediate flush of an outbound message.
    /// Returns `true` ONLY when local enqueue succeeded (so UI clears drafts/attachments safely without data loss on budget rejection).
    @discardableResult
    public func sendMessage(
        conversationId: String,
        text: String,
        mentions: [HubBotRoute] = [],
        replyToMessageId: String? = nil,
        attachments: [HubAttachmentUploadInput] = [],
        references: [HubMessageReference] = []
    ) async -> Bool {
        guard let domain = activeDomain else { return false }
        if domain.isLockedForPasswordChange {
            let descriptor = HubAuthErrorDescriptor.describe(rawCode: "MUST_CHANGE_PASSWORD")
            authRestriction = descriptor
            lastError = HubClientError.authRestricted(descriptor).localizedDescription
            return false
        }
        let startGen = storeGeneration
        lastError = nil
        attachmentNotice = nil

        let client: HubApiClient
        do {
            client = try clientFor(profile: domain.profile)
            _ = try await client.enqueueMessage(
                conversationId: conversationId,
                text: text,
                mentions: mentions,
                replyToMessageId: replyToMessageId,
                attachments: attachments,
                references: references
            )
            reloadDomains()
        } catch {
            handleDomainError(
                error,
                domainKey: domain.profile.domainKey,
                conversationId: conversationId,
                generation: startGen
            )
            return false
        }

        do {
            _ = try await client.flushPendingQueue()
            nodeNotice = await client.lastNodeNotice
            _ = try? await client.syncConversation(conversationId: conversationId)
            reloadDomains()
            await reconcileCollab(selectedThreadId: selectedCollabThreadId, eventId: nil)
        } catch {
            handleDomainError(
                error,
                domainKey: domain.profile.domainKey,
                conversationId: conversationId,
                generation: startGen
            )
        }
        return true
    }

    public func retryPendingQueue() async {
        guard let domain = activeDomain, domain.grant != nil else { return }
        let startGen = storeGeneration
        isBusy = true
        lastError = nil
        attachmentNotice = nil
        defer { isBusy = false }
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.flushPendingQueue()
            nodeNotice = await client.lastNodeNotice
            if let openRoom = selectedConversationId {
                _ = try? await client.syncConversation(conversationId: openRoom)
            }
            reloadDomains()
            await reconcileCollab(selectedThreadId: selectedCollabThreadId, eventId: nil)
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey, generation: startGen)
        }
    }

    public func cancelPendingMessage(clientMessageId: String) async {
        guard let domain = activeDomain else { return }
        if let client = try? clientFor(profile: domain.profile) {
            await client.cancelPendingMessage(clientMessageId: clientMessageId)
            reloadDomains()
        }
    }

    /// On-demand authorized image attachment preview with strict per-domain cache isolation.
    /// On missing `attachment:read` scope or `403`, surfaces `attachmentNotice` and preserves session `grant`.
    public func fetchAttachmentPreview(
        conversationId: String,
        attachmentId: String
    ) async -> HubDownloadedAttachment? {
        guard let domain = activeDomain, let grant = domain.grant else {
            attachmentNotice = HubClientError.notAuthenticated.localizedDescription
            return nil
        }
        let startGen = storeGeneration
        attachmentNotice = nil

        guard grant.hasAttachmentRead else {
            attachmentNotice = HubClientError.attachmentScopeRequired.localizedDescription
            return nil
        }

        let cacheKey = Self.previewCacheKey(
            domainKey: domain.profile.domainKey,
            conversationId: conversationId,
            attachmentId: attachmentId
        )
        if let cached = attachmentPreviewCache[cacheKey] {
            // Re-verify snapshot still references attachment and policy is intact before serving cached preview.
            if let snap = domain.snapshots[conversationId],
               snap.messages.contains(where: { !$0.isDeleted && $0.attachments.contains(where: { $0.attachmentId == attachmentId }) }),
               (snap.conversationAccountId == nil
                    || snap.conversationAccountId == domain.profile.accountId
                    || (domain.isCrossAccountAuthorized && snap.conversationKind == "group"))
            {
                return cached
            } else {
                attachmentPreviewCache.removeValue(forKey: cacheKey)
            }
        }

        do {
            let client = try clientFor(profile: domain.profile)
            let downloaded = try await client.fetchAttachment(
                conversationId: conversationId,
                attachmentId: attachmentId
            )
            // Ensure active domain did not change or get revoked while downloading.
            if storeGeneration == startGen && activeDomainKey == domain.profile.domainKey {
                attachmentPreviewCache[cacheKey] = downloaded
            }
            reloadDomains()
            return downloaded
        } catch let error as HubClientError {
            switch error {
            case .attachmentScopeRequired, .attachmentAccessDenied:
                attachmentNotice = error.localizedDescription
                reloadDomains()
            default:
                handleDomainError(
                    error,
                    domainKey: domain.profile.domainKey,
                    conversationId: conversationId,
                    generation: startGen
                )
            }
            return nil
        } catch {
            handleDomainError(
                error,
                domainKey: domain.profile.domainKey,
                conversationId: conversationId,
                generation: startGen
            )
            return nil
        }
    }

    /// Evaluates true viewport intersection against `HubMessageVisibilityPolicy` (rejecting offscreen `LazyVStack`
    /// prefetches, backgrounded scenes, non-selected rooms, active scrolling, and modal overlays) and only reports
    /// read ACK when at least one message genuinely intersects the visible viewport.
    @discardableResult
    public func reportViewportVisibility(
        conversationId: String,
        orderedMessageIds: [String],
        viewport: HubViewportRect,
        itemFrames: [String: HubViewportRect],
        isForegroundActive: Bool,
        isScrolling: Bool = false,
        isModalOverlayPresented: Bool = false
    ) async -> Bool {
        let visibleIds = HubMessageVisibilityPolicy.visibleMessageIds(
            orderedMessageIds: orderedMessageIds,
            viewport: viewport,
            itemFrames: itemFrames,
            isForegroundActive: isForegroundActive && self.isAppForegroundActive,
            isSelectedRoom: selectedConversationId == conversationId,
            isScrolling: isScrolling,
            isModalOverlayPresented: isModalOverlayPresented
        )
        guard !visibleIds.isEmpty else { return false }
        return await markMessagesVisible(conversationId: conversationId, visibleMessageIds: visibleIds)
    }

    @discardableResult
    public func markMessagesVisible(
        conversationId: String,
        visibleMessageIds: [String]
    ) async -> Bool {
        guard !visibleMessageIds.isEmpty,
              selectedConversationId == conversationId,
              let domain = activeDomain,
              domain.grant != nil,
              !domain.blocked
        else {
            return false
        }
        let startGen = storeGeneration
        do {
            let client = try clientFor(profile: domain.profile)
            let acked = try await client.acknowledgeVisibleMessages(
                conversationId: conversationId,
                visibleMessageIds: visibleMessageIds
            )
            reloadDomains()
            return acked
        } catch {
            handleDomainError(
                error,
                domainKey: domain.profile.domainKey,
                conversationId: conversationId,
                generation: startGen
            )
            return false
        }
    }

    public func connectStream() async {
        guard isAppForegroundActive else {
            connectionStatus = .backgroundSuspended
            return
        }
        guard let domain = activeDomain, let grant = domain.grant else {
            connectionStatus = .disconnected
            return
        }
        let startGen = storeGeneration
        connectionStatus = .connecting
        do {
            let client = try clientFor(profile: domain.profile)
            let ticket = try await client.issueWebSocketTicket()
            guard storeGeneration == startGen, activeDomainKey == domain.profile.domainKey else { return }
            let wsPath = domain.serverInfo?.wsPath ?? "/api/hub/v1/ws"
            let convId = selectedConversationId
            let cursor = convId.flatMap { domain.snapshots[$0]?.resumeCursor }
            let boundDomainKey = domain.profile.domainKey

            try await wsClient.connect(
                profile: domain.profile,
                wsPath: wsPath,
                deviceId: grant.deviceId,
                ticket: ticket,
                conversationId: convId,
                afterCursor: cursor
            ) { [weak self] signal in
                Task { @MainActor [weak self] in
                    guard let self,
                          self.storeGeneration == startGen,
                          self.activeDomainKey == boundDomainKey
                    else {
                        return
                    }
                    await self.handleStreamSignal(signal, for: domain.profile, conversationId: convId)
                }
            }
        } catch {
            connectionStatus = .disconnected
            handleDomainError(error, domainKey: domain.profile.domainKey, generation: startGen)
        }
    }

    public func disconnectStream() async {
        await wsClient.disconnect()
        if case .connected = connectionStatus {
            connectionStatus = .disconnected
        } else if case .connecting = connectionStatus {
            connectionStatus = .disconnected
        }
    }

    /// Exposed for unit testing per-domain cache isolation.
    internal func cachedPreviewCount(forDomainKey domainKey: String) -> Int {
        let prefix = "\(domainKey)::"
        return attachmentPreviewCache.keys.filter { $0.hasPrefix(prefix) }.count
    }

    // MARK: - Stream Signal Handling

    internal func handleStreamSignal(
        _ signal: HubWsSignal,
        for profile: HubProfile,
        conversationId: String?
    ) async {
        let boundDomainKey = profile.domainKey
        guard activeDomainKey == boundDomainKey else { return }
        let startGen = storeGeneration

        if let client = try? clientFor(profile: profile) {
            await client.handleWebSocketSignal(signal, subscribedConversationId: conversationId)
        }
        reloadDomains()

        // Guard against late non-terminal signals arriving after domain credentials were already revoked.
        if !signal.isTerminal, activeDomain?.grant == nil {
            clearCollabCache()
            return
        }

        switch signal {
        case .ready:
            connectionStatus = isAppForegroundActive ? .connected : .backgroundSuspended
            if isAppForegroundActive && needsReconnectReconcile {
                needsReconnectReconcile = false
                await reconcileAfterReconnect(selectedThreadId: selectedCollabThreadId)
            }
        case .pong, .pingReceived, .ignored:
            break
        case .configRefreshRequired:
            // Config frame (__hub__ or cross-room) NEVER disconnects and NEVER flushes outbox;
            // only pulls incremental config/events + authenticated preview list.
            configRefreshCount += 1
            await refreshPreviewsOnly()
        case .roomEvent(let convId, _, _, _):
            if convId == selectedConversationId {
                // Delta-first refresh (auto-fallback to /snapshot) without tearing down or re-ticket-ing WS.
                await refreshConversationDeltaOrSnapshot(convId)
            } else {
                await refreshPreviewsOnly()
            }
        case .collabEvent(let convId, _, let eventId, _, _, _):
            // Late collab event for a revoked/unlisted room is dropped immediately without restoring cache.
            guard activeDomain?.ordinaryPreviews.contains(where: { $0.conversationId == convId }) == true else {
                return
            }
            guard storeGeneration == startGen else { return }
            await reconcileCollab(selectedThreadId: selectedCollabThreadId, eventId: eventId)
        case .userDisabled(let reason):
            let descriptor = HubAuthErrorDescriptor.describe(rawCode: reason)
            storeGeneration &+= 1
            purgeAttachmentCache(domainKey: boundDomainKey)
            clearCollabCache()
            clearPermalinkTransientState(clearPendingTarget: true)
            pendingCollabReconcile = nil
            inFlightNotificationKeys = inFlightNotificationKeys.filter { !$0.hasPrefix("\(boundDomainKey)::") }
            let prefix = HubNotificationPrivacySanitizer.domainIdentifierPrefix(
                hubId: profile.hubId,
                accountId: profile.accountId
            )
            await notificationPoster.removeNotifications(forDomainPrefix: prefix)
            selectedConversationId = nil
            selectedCollabThreadId = nil
            connectionStatus = .revoked(reason)
            authRestriction = descriptor
            lastError = HubClientError.authRestricted(descriptor).localizedDescription
        case .deviceRevoked(let reason):
            let descriptor = HubAuthErrorDescriptor.describe(rawCode: reason)
            storeGeneration &+= 1
            purgeAttachmentCache(domainKey: boundDomainKey)
            clearCollabCache()
            clearPermalinkTransientState(clearPendingTarget: true)
            pendingCollabReconcile = nil
            inFlightNotificationKeys = inFlightNotificationKeys.filter { !$0.hasPrefix("\(boundDomainKey)::") }
            let prefix = HubNotificationPrivacySanitizer.domainIdentifierPrefix(
                hubId: profile.hubId,
                accountId: profile.accountId
            )
            await notificationPoster.removeNotifications(forDomainPrefix: prefix)
            selectedConversationId = nil
            selectedCollabThreadId = nil
            connectionStatus = .revoked(reason)
            authRestriction = descriptor
            lastError = HubClientError.deviceRevoked(code: reason).localizedDescription
        case .membershipRevoked(let reason):
            if let conversationId {
                let roomKey = Self.roomScopeKey(domainKey: boundDomainKey, conversationId: conversationId)
                revokedRoomGenerations[roomKey, default: 0] &+= 1
                purgeAttachmentCache(domainKey: boundDomainKey, conversationId: conversationId)
                purgeRevokedRoomFromCollabCache(conversationId)
                windowedMessagesByConversation.removeValue(forKey: conversationId)
                if activeWindowState?.conversationId == conversationId {
                    activeWindowState = nil
                }
                navigationReturnStack.removeAll { $0.conversationId == conversationId }
            }
            if selectedConversationId == conversationId {
                selectedConversationId = nil
                selectedCollabThreadId = nil
            }
            lastError = HubClientError.membershipRevoked(conversationId: conversationId ?? reason).localizedDescription
        case .disconnected:
            if connectionStatus == .connected {
                needsReconnectReconcile = true
            }
            connectionStatus = isAppForegroundActive ? .disconnected : .backgroundSuspended
        }
    }

    // MARK: - Private Helpers

    private func evaluateAndDeliverCollabNotifications(
        client: HubApiClient,
        domain: HubDomainState,
        feed: HubCollabFeed,
        eventId: String?,
        startGen: UInt64
    ) async {
        let evaluation = await client.evaluateCollabNotificationCandidates(feed: feed, eventId: eventId)

        if evaluation.isBaselineInitialization {
            await client.commitCollabNotificationOutcome(
                runIds: evaluation.pendingRunIds,
                eventId: eventId,
                didDeliver: false,
                isBaselineInitialization: true,
                isMuted: evaluation.isMuted,
                expectedDomainEpoch: evaluation.domainEpoch
            )
            lastNotificationDeliveryResult = .suppressedBaseline
            return
        }

        if evaluation.isDuplicateEvent && evaluation.pendingRunIds.isEmpty {
            lastNotificationDeliveryResult = .suppressedDuplicate
            return
        }

        guard !evaluation.pendingRunIds.isEmpty else {
            return
        }

        if evaluation.isMuted {
            await client.commitCollabNotificationOutcome(
                runIds: evaluation.pendingRunIds,
                eventId: eventId,
                didDeliver: false,
                isBaselineInitialization: false,
                isMuted: true,
                expectedDomainEpoch: evaluation.domainEpoch
            )
            lastNotificationDeliveryResult = .suppressedMuted
            return
        }

        guard isAppForegroundActive else {
            lastNotificationDeliveryResult = .suppressedBackgroundSuspended
            return
        }

        // Reserve `(domainKey, runId)` BEFORE awaiting `authorizationStatus()` / `post(_:)`
        // so concurrent passes can never double-post the same runId.
        var reservedKeys: [String] = []
        var runIdsToDeliver: [String] = []
        for runId in evaluation.pendingRunIds {
            let key = "\(domain.profile.domainKey)::\(runId)"
            if inFlightNotificationKeys.insert(key).inserted {
                reservedKeys.append(key)
                runIdsToDeliver.append(runId)
            }
        }
        guard !runIdsToDeliver.isEmpty else {
            return
        }
        defer {
            for key in reservedKeys {
                inFlightNotificationKeys.remove(key)
            }
        }

        // Verify authorization & non-revocation BEFORE posting; never claim delivery on failure/denial.
        let currentStatus = await notificationPoster.authorizationStatus()
        notificationAuthStatus = currentStatus
        guard currentStatus.canDeliver else {
            lastNotificationDeliveryResult = .deniedNotAuthorized(status: currentStatus)
            return
        }

        var deliveredRunIds: [String] = []
        var latestResult: HubNotificationDeliveryResult = .suppressedDuplicate

        for runId in runIdsToDeliver {
            guard storeGeneration == startGen, activeDomainKey == domain.profile.domainKey else { return }
            let request = HubNotificationPrivacySanitizer.makeCollabTerminalRequest(
                hubId: domain.profile.hubId,
                accountId: domain.profile.accountId,
                runId: runId,
                eventId: eventId
            )
            let result = await notificationPoster.post(request)
            latestResult = result
            if result.didDeliver {
                deliveredRunIds.append(runId)
            } else {
                // Stop posting remaining alerts on denial/system error and report honest failure.
                break
            }
        }

        lastNotificationDeliveryResult = latestResult
        if !deliveredRunIds.isEmpty {
            await client.commitCollabNotificationOutcome(
                runIds: deliveredRunIds,
                eventId: eventId,
                didDeliver: true,
                isBaselineInitialization: false,
                isMuted: false,
                expectedDomainEpoch: evaluation.domainEpoch
            )
        }
    }

    private func handleCollabActionError(_ error: Error, domainKey: String, generation: UInt64) {
        if let hubError = error as? HubClientError {
            switch hubError {
            case .syncWriteScopeRequired, .collabPermissionDenied, .collabConflict, .collabOwnershipRequired, .collabUnsupported:
                collabNotice = hubError.localizedDescription
                reloadDomains()
                return
            default:
                break
            }
        }
        handleDomainError(error, domainKey: domainKey, generation: generation)
    }

    private func handleDomainError(
        _ error: Error,
        domainKey: String,
        conversationId: String? = nil,
        generation: UInt64? = nil
    ) {
        if let generation, generation != storeGeneration {
            return
        }
        if let hubError = error as? HubClientError {
            switch hubError {
            case .authRestricted(let descriptor):
                authRestriction = descriptor
                lastError = hubError.localizedDescription
                if descriptor.code.requiresDomainWipe {
                    storeGeneration &+= 1
                    purgeAttachmentCache(domainKey: domainKey)
                    clearCollabCache()
                    clearPermalinkTransientState(clearPendingTarget: true)
                    pendingCollabReconcile = nil
                    inFlightNotificationKeys = inFlightNotificationKeys.filter { !$0.hasPrefix("\(domainKey)::") }
                    selectedConversationId = nil
                    selectedCollabThreadId = nil
                    connectionStatus = .revoked(descriptor.rawCode)
                    if let profile = domains.first(where: { $0.profile.domainKey == domainKey })?.profile {
                        let prefix = HubNotificationPrivacySanitizer.domainIdentifierPrefix(
                            hubId: profile.hubId,
                            accountId: profile.accountId
                        )
                        Task { await notificationPoster.removeNotifications(forDomainPrefix: prefix) }
                    }
                } else if descriptor.code == .mustChangePassword {
                    selectedConversationId = nil
                }
            case .deviceRevoked(let code):
                storeGeneration &+= 1
                purgeAttachmentCache(domainKey: domainKey)
                clearCollabCache()
                clearPermalinkTransientState(clearPendingTarget: true)
                pendingCollabReconcile = nil
                inFlightNotificationKeys = inFlightNotificationKeys.filter { !$0.hasPrefix("\(domainKey)::") }
                selectedConversationId = nil
                selectedCollabThreadId = nil
                connectionStatus = .revoked(code)
                authRestriction = HubAuthErrorDescriptor.describe(rawCode: code)
                lastError = hubError.localizedDescription
                if let profile = domains.first(where: { $0.profile.domainKey == domainKey })?.profile {
                    let prefix = HubNotificationPrivacySanitizer.domainIdentifierPrefix(
                        hubId: profile.hubId,
                        accountId: profile.accountId
                    )
                    Task { await notificationPoster.removeNotifications(forDomainPrefix: prefix) }
                }
            case .membershipRevoked(let revokedConv):
                if let target = revokedConv ?? conversationId {
                    let roomKey = Self.roomScopeKey(domainKey: domainKey, conversationId: target)
                    revokedRoomGenerations[roomKey, default: 0] &+= 1
                    purgeAttachmentCache(domainKey: domainKey, conversationId: target)
                    purgeRevokedRoomFromCollabCache(target)
                    windowedMessagesByConversation.removeValue(forKey: target)
                    if activeWindowState?.conversationId == target {
                        activeWindowState = nil
                    }
                    navigationReturnStack.removeAll { $0.conversationId == target }
                    if selectedConversationId == target {
                        selectedConversationId = nil
                        selectedCollabThreadId = nil
                    }
                }
                lastError = hubError.localizedDescription
            case .clientVersionUnsupported:
                clearCollabCache()
                connectionStatus = .blocked(hubError.localizedDescription)
                lastError = hubError.localizedDescription
            case .attachmentScopeRequired, .attachmentAccessDenied:
                // Never clear grant or trigger deviceRevoked on attachment 403/scope errors.
                attachmentNotice = hubError.localizedDescription
            case .syncWriteScopeRequired, .collabPermissionDenied, .collabConflict, .collabOwnershipRequired:
                // Never clear grant or origin conversation on collaboration 403/409 errors.
                collabNotice = hubError.localizedDescription
            case .collabUnsupported:
                collabCapability = .unsupported
                clearCollabCache()
            default:
                lastError = hubError.localizedDescription
            }
        } else {
            lastError = error.localizedDescription
        }
        reloadDomains()
    }

    private func clearCollabCache() {
        rawCollabFeed = nil
        rawCollabFeedDomainKey = nil
    }

    private func purgeRevokedRoomFromCollabCache(_ conversationId: String) {
        guard let existing = rawCollabFeed else { return }
        let filteredRuns = existing.runs.filter { $0.sourceConversationId != conversationId }
        let filteredThreads = existing.threads.filter { $0.sourceConversationId != conversationId }
        let filteredDetail = existing.detail?.thread.sourceConversationId == conversationId ? nil : existing.detail
        rawCollabFeed = HubCollabFeed(
            runs: filteredRuns,
            threads: filteredThreads,
            detail: filteredDetail,
            serverTimeMs: existing.serverTimeMs
        )
    }

    private static func previewCacheKey(
        domainKey: String,
        conversationId: String,
        attachmentId: String
    ) -> String {
        "\(domainKey)::\(conversationId)::\(attachmentId)"
    }

    private static func roomScopeKey(domainKey: String, conversationId: String) -> String {
        "\(domainKey)::\(conversationId)"
    }

    private func purgeAttachmentCache(domainKey: String, conversationId: String? = nil) {
        if let conversationId {
            let prefix = "\(domainKey)::\(conversationId)::"
            attachmentPreviewCache = attachmentPreviewCache.filter { !$0.key.hasPrefix(prefix) }
        } else {
            let prefix = "\(domainKey)::"
            attachmentPreviewCache = attachmentPreviewCache.filter { !$0.key.hasPrefix(prefix) }
        }
    }

    private func clientFor(profile: HubProfile) throws -> HubApiClient {
        if let existing = apiClients[profile.domainKey] {
            return existing
        }
        let created = try HubApiClient(profile: profile, store: domainStore, session: session, nowMs: nowMs)
        apiClients[profile.domainKey] = created
        return created
    }
}
