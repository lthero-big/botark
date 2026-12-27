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
/// real-time WebSocket subscriptions, and basic DM/group messaging.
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
    public private(set) var configRefreshCount: Int = 0

    private let domainStore: HubDomainStore
    private let session: URLSession?
    private let nowMs: @Sendable () -> Int64
    private let wsClient: HubWebSocketClient
    private var apiClients: [String: HubApiClient] = [:]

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
        await disconnectStream()
        domainStore.setActiveDomainKey(domainKey)
        activeDomainKey = domainKey
        selectedConversationId = nil
        lastError = nil
        nodeNotice = nil
        connectionStatus = .disconnected
        reloadDomains()
    }

    public func revokeDomain(hubId: String, accountId: String) async {
        let key = "\(hubId)::\(accountId)"
        if activeDomainKey == key {
            await disconnectStream()
            selectedConversationId = nil
            connectionStatus = .disconnected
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
        defer { isBusy = false }
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.pair(
                pairingToken: pairingToken,
                deviceName: deviceName,
                includeAttachmentRead: includeAttachmentRead
            )
            _ = try? await client.fetchConversationPreviews()
            reloadDomains()
            await connectStream()
        } catch {
            lastError = error.localizedDescription
            reloadDomains()
        }
    }

    /// Passive preview/config refresh triggered by server events.
    /// Intentionally NEVER selects a room, NEVER reconnects WebSocket, and NEVER flushes the local outbox.
    public func refreshPreviewsOnly() async {
        guard let domain = activeDomain, domain.grant != nil else { return }
        lastError = nil
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.fetchConversationPreviews()
            reloadDomains()
        } catch {
            handleDomainError(error)
        }
    }

    /// Passive snapshot refresh for an already-open conversation.
    /// Intentionally NEVER tears down or rebuilds the active WebSocket stream.
    public func refreshConversationSnapshot(_ conversationId: String) async {
        guard let domain = activeDomain, domain.grant != nil else { return }
        lastError = nil
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.fetchConversationSnapshot(conversationId: conversationId)
            reloadDomains()
        } catch {
            handleDomainError(error)
        }
    }

    public func refreshConversations() async {
        guard let domain = activeDomain, domain.grant != nil else { return }
        isBusy = true
        lastError = nil
        defer { isBusy = false }
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.fetchConversationPreviews()
            _ = try await client.flushPendingQueue()
            nodeNotice = await client.lastNodeNotice
            reloadDomains()
        } catch {
            handleDomainError(error)
        }
    }

    public func openConversation(_ conversationId: String) async {
        guard let domain = activeDomain, domain.grant != nil else { return }
        selectedConversationId = conversationId
        isBusy = true
        lastError = nil
        defer { isBusy = false }
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.fetchConversationSnapshot(conversationId: conversationId)
            reloadDomains()
            await connectStream()
        } catch {
            handleDomainError(error)
        }
    }

    public func sendMessage(
        conversationId: String,
        text: String,
        mentions: [HubBotRoute] = [],
        replyToMessageId: String? = nil
    ) async {
        guard let domain = activeDomain else { return }
        lastError = nil
        do {
            let client = try clientFor(profile: domain.profile)
            _ = try await client.enqueueMessage(
                conversationId: conversationId,
                text: text,
                mentions: mentions,
                replyToMessageId: replyToMessageId
            )
            reloadDomains()
            _ = try await client.flushPendingQueue()
            nodeNotice = await client.lastNodeNotice
            _ = try? await client.fetchConversationSnapshot(conversationId: conversationId)
            reloadDomains()
        } catch {
            handleDomainError(error)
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
            handleDomainError(error)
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
            // only refresh authenticated preview/config list.
            configRefreshCount += 1
            await refreshPreviewsOnly()
        case .roomEvent(let convId, _, _, _):
            if convId == selectedConversationId {
                // Only refresh current room snapshot without tearing down or re-ticket-ing WS.
                await refreshConversationSnapshot(convId)
            } else {
                await refreshPreviewsOnly()
            }
        case .deviceRevoked(let reason):
            connectionStatus = .revoked(reason)
            lastError = HubClientError.deviceRevoked(code: reason).localizedDescription
        case .membershipRevoked(let reason):
            if selectedConversationId == conversationId {
                selectedConversationId = nil
            }
            lastError = HubClientError.membershipRevoked(conversationId: conversationId ?? reason).localizedDescription
        case .disconnected:
            connectionStatus = .disconnected
        }
    }

    private func handleDomainError(_ error: Error) {
        lastError = error.localizedDescription
        if case HubClientError.deviceRevoked(let code) = error {
            connectionStatus = .revoked(code)
        } else if case HubClientError.clientVersionUnsupported = error {
            connectionStatus = .blocked(error.localizedDescription)
        }
        reloadDomains()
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
