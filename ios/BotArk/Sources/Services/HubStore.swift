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
    public private(set) var authRestriction: HubAuthErrorDescriptor?
    public private(set) var pendingPermalinkTarget: HubMessagePermalinkTarget?
    public private(set) var lastDeepLinkNotice: String?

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

    /// Discovers Hub capabilities (`/health` + `/auth/methods`) for the auto-discover login flow.
    @discardableResult
    public func discoverServer(
        endpointUrl: String,
        allowLoopbackHttp: Bool = false
    ) async -> HubDiscoveredServer? {
        isBusy = true
        lastError = nil
        authRestriction = nil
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
                session: session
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
            let verification = try await oauthCoordinator.runAuthorizationSession(
                discovered: discovered,
                provider: provider,
                inviteToken: inviteToken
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
        deviceName: String = "BotArk iOS"
    ) async -> Bool {
        lastDeepLinkNotice = nil
        switch route {
        case .hubOAuthCallback(let payload):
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
            let match = HubPermalinkCodec.matchDomain(for: target, among: domains)
            switch match {
            case .matched(let domain):
                pendingPermalinkTarget = target
                if domain.profile.domainKey != activeDomainKey {
                    await switchDomain(to: domain.profile.domainKey)
                }
                if domain.grant == nil {
                    lastDeepLinkNotice = "已暂存目标消息链接（\(target.canonicalRelativePath)），请先登录对应 Hub 账号后自动跳转。"
                } else {
                    lastDeepLinkNotice = "已识别消息深链目标：\(target.conversationId) / \(target.messageId)"
                }
                return true
            case .ambiguous(let candidates):
                pendingPermalinkTarget = target
                let names = candidates.map(\.profile.displayName).joined(separator: " / ")
                lastDeepLinkNotice = "该链接匹配多个已保存 Hub 域（\(names)），请手动选择目标 Hub 后继续（绝不自动轮询探测）。"
                return false
            case .unpairedHub(let label):
                lastDeepLinkNotice = "该链接指向未连接的其他 Hub（\(label)），请先添加并登录对应 Hub（绝不外发其他域凭据）。"
                return false
            }

        case .rejected(let reason):
            lastDeepLinkNotice = "已拒绝不安全的深链接：\(reason)"
            return false

        case .legacyDesktopPair:
            return false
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
        isBusy = true
        lastError = nil
        attachmentNotice = nil
        collabNotice = nil
        defer { isBusy = false }
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.syncConversation(conversationId: conversationId)
            guard storeGeneration == startGen, activeDomainKey == domain.profile.domainKey else { return }
            reloadDomains()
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
        attachments: [HubAttachmentUploadInput] = []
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
                attachments: attachments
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
