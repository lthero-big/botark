import Foundation
import Observation

public enum HubConnectionStatus: Equatable, Sendable {
    case disconnected
    case connecting
    case connected
    case blocked(String)
    case revoked(String)

    public var label: String {
        switch self {
        case .disconnected: return "DISCONNECTED"
        case .connecting: return "CONNECTING"
        case .connected: return "LIVE HUB WS"
        case .blocked: return "INCOMPATIBLE"
        case .revoked: return "REVOKED"
        }
    }
}

/// Independent observable state container for Rust Hub v1 domains, multi-Hub switching,
/// real-time WebSocket subscriptions, incremental delta catch-up, on-demand attachment previews,
/// visible-only read ACKs, and basic DM/group messaging.
/// Strictly decoupled from legacy `BotArkStore` / `DesktopBridgeClient`.
@Observable
@MainActor
public final class HubStore {
    public static let shared = HubStore()

    public private(set) var domains: [HubDomainState] = []
    public private(set) var activeDomainKey: String?
    public private(set) var connectionStatus: HubConnectionStatus = .disconnected
    public internal(set) var selectedConversationId: String?
    public private(set) var isBusy = false
    public private(set) var lastError: String?
    public private(set) var nodeNotice: String?
    public private(set) var attachmentNotice: String?
    public private(set) var configRefreshCount: Int = 0

    private let domainStore: HubDomainStore
    private let session: URLSession?
    private let nowMs: @Sendable () -> Int64
    private let wsClient: HubWebSocketClient
    private var apiClients: [String: HubApiClient] = [:]
    /// Strictly per-domain in-memory attachment preview cache. NEVER shared across `(hubId, accountId)` domains.
    private var attachmentPreviewCache: [String: HubDownloadedAttachment] = [:]

    public init(
        domainStore: HubDomainStore = HubDomainStore(),
        session: URLSession? = nil,
        nowMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
    ) {
        self.domainStore = domainStore
        self.session = session
        self.nowMs = nowMs
        self.wsClient = HubWebSocketClient(session: session)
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
        if let previousKey = activeDomainKey, previousKey != domainKey {
            purgeAttachmentCache(domainKey: previousKey)
        }
        await disconnectStream()
        domainStore.setActiveDomainKey(domainKey)
        activeDomainKey = domainKey
        selectedConversationId = nil
        lastError = nil
        nodeNotice = nil
        attachmentNotice = nil
        connectionStatus = .disconnected
        reloadDomains()
    }

    public func revokeDomain(hubId: String, accountId: String) async {
        let key = "\(hubId)::\(accountId)"
        purgeAttachmentCache(domainKey: key)
        if activeDomainKey == key {
            await disconnectStream()
            selectedConversationId = nil
            connectionStatus = .disconnected
            attachmentNotice = nil
        }
        apiClients.removeValue(forKey: key)
        domainStore.removeDomain(hubId: hubId, accountId: accountId)
        reloadDomains()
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
        lastError = nil
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.pullConfigEventsAndRefreshPreviews()
            reloadDomains()
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey)
        }
    }

    /// Passive delta-first refresh for an already-open conversation (auto-falls back to `/snapshot`).
    /// Intentionally NEVER tears down or rebuilds the active WebSocket stream and NEVER flushes outbox.
    public func refreshConversationDeltaOrSnapshot(_ conversationId: String) async {
        guard let domain = activeDomain, domain.grant != nil else { return }
        lastError = nil
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.syncConversation(conversationId: conversationId)
            reloadDomains()
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey, conversationId: conversationId)
        }
    }

    /// Kept for source compatibility with callers expecting snapshot refresh without WS rebuild.
    public func refreshConversationSnapshot(_ conversationId: String) async {
        await refreshConversationDeltaOrSnapshot(conversationId)
    }

    public func refreshConversations() async {
        guard let domain = activeDomain, domain.grant != nil else { return }
        isBusy = true
        lastError = nil
        defer { isBusy = false }
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.pullConfigEventsAndRefreshPreviews()
            _ = try await client.flushPendingQueue()
            nodeNotice = await client.lastNodeNotice
            if let openRoom = selectedConversationId {
                _ = try? await client.syncConversation(conversationId: openRoom)
            }
            reloadDomains()
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey)
        }
    }

    /// Opens a conversation using delta-first sync (auto-fallback to `/snapshot`) and subscribes WS.
    /// Intentionally NEVER sends a read ACK upon opening; read ACK waits for genuine viewport visibility.
    public func openConversation(_ conversationId: String) async {
        guard let domain = activeDomain, domain.grant != nil else { return }
        selectedConversationId = conversationId
        isBusy = true
        lastError = nil
        attachmentNotice = nil
        defer { isBusy = false }
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.syncConversation(conversationId: conversationId)
            reloadDomains()
            await connectStream()
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey, conversationId: conversationId)
        }
    }

    public func sendMessage(
        conversationId: String,
        text: String,
        mentions: [HubBotRoute] = [],
        replyToMessageId: String? = nil,
        attachments: [HubAttachmentUploadInput] = []
    ) async {
        guard let domain = activeDomain else { return }
        lastError = nil
        attachmentNotice = nil
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.enqueueMessage(
                conversationId: conversationId,
                text: text,
                mentions: mentions,
                replyToMessageId: replyToMessageId,
                attachments: attachments
            )
            reloadDomains()
            _ = try await client.flushPendingQueue()
            nodeNotice = await client.lastNodeNotice
            _ = try? await client.syncConversation(conversationId: conversationId)
            reloadDomains()
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey, conversationId: conversationId)
        }
    }

    public func retryPendingQueue() async {
        guard let domain = activeDomain, domain.grant != nil else { return }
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
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey)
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
            if activeDomainKey == domain.profile.domainKey {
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
                handleDomainError(error, domainKey: domain.profile.domainKey, conversationId: conversationId)
            }
            return nil
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey, conversationId: conversationId)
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
            isForegroundActive: isForegroundActive,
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
        do {
            let client = try clientFor(profile: domain.profile)
            let acked = try await client.acknowledgeVisibleMessages(
                conversationId: conversationId,
                visibleMessageIds: visibleMessageIds
            )
            reloadDomains()
            return acked
        } catch {
            handleDomainError(error, domainKey: domain.profile.domainKey, conversationId: conversationId)
            return false
        }
    }

    public func connectStream() async {
        guard let domain = activeDomain, let grant = domain.grant else {
            connectionStatus = .disconnected
            return
        }
        connectionStatus = .connecting
        do {
            let client = try clientFor(profile: domain.profile)
            let ticket = try await client.issueWebSocketTicket()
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
                    guard let self, self.activeDomainKey == boundDomainKey else { return }
                    await self.handleStreamSignal(signal, for: domain.profile, conversationId: convId)
                }
            }
        } catch {
            connectionStatus = .disconnected
            handleDomainError(error, domainKey: domain.profile.domainKey)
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
        if let client = try? clientFor(profile: profile) {
            await client.handleWebSocketSignal(signal, subscribedConversationId: conversationId)
        }
        reloadDomains()

        switch signal {
        case .ready:
            connectionStatus = .connected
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
        case .deviceRevoked(let reason):
            purgeAttachmentCache(domainKey: profile.domainKey)
            connectionStatus = .revoked(reason)
            lastError = HubClientError.deviceRevoked(code: reason).localizedDescription
        case .membershipRevoked(let reason):
            if let conversationId {
                purgeAttachmentCache(domainKey: profile.domainKey, conversationId: conversationId)
            }
            if selectedConversationId == conversationId {
                selectedConversationId = nil
            }
            lastError = HubClientError.membershipRevoked(conversationId: conversationId ?? reason).localizedDescription
        case .disconnected:
            connectionStatus = .disconnected
        }
    }

    private func handleDomainError(
        _ error: Error,
        domainKey: String,
        conversationId: String? = nil
    ) {
        if let hubError = error as? HubClientError {
            switch hubError {
            case .deviceRevoked(let code):
                purgeAttachmentCache(domainKey: domainKey)
                connectionStatus = .revoked(code)
                lastError = hubError.localizedDescription
            case .membershipRevoked(let revokedConv):
                if let target = revokedConv ?? conversationId {
                    purgeAttachmentCache(domainKey: domainKey, conversationId: target)
                    if selectedConversationId == target {
                        selectedConversationId = nil
                    }
                }
                lastError = hubError.localizedDescription
            case .clientVersionUnsupported:
                connectionStatus = .blocked(hubError.localizedDescription)
                lastError = hubError.localizedDescription
            case .attachmentScopeRequired, .attachmentAccessDenied:
                // Never clear grant or trigger deviceRevoked on attachment 403/scope errors.
                attachmentNotice = hubError.localizedDescription
            default:
                lastError = hubError.localizedDescription
            }
        } else {
            lastError = error.localizedDescription
        }
        reloadDomains()
    }

    private static func previewCacheKey(
        domainKey: String,
        conversationId: String,
        attachmentId: String
    ) -> String {
        "\(domainKey)::\(conversationId)::\(attachmentId)"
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
