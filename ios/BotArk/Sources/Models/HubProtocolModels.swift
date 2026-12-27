import Foundation

// MARK: - Protocol Constants

public enum HubProtocolConstants {
    public static let protocolVersion = "hub-protocol/1.0"
    public static let clientVersion = "0.27.0"
    public static let workspaceCapability = "workspace-contacts/1"
    public static let globalConfigConversationId = "__hub__"
    public static let maxClockSkewMs: Int64 = 60_000
    public static let maxAccessTokenTtlMs: Int64 = 900_000
    public static let refreshLeewayMs: Int64 = 5_000
    public static let maxPayloadBytes = 4 * 1024 * 1024
    public static let maxMessageLength = 16_000
    public static let maxPreviewsCount = 2_000
    public static let maxSnapshotCacheAgeMs: Int64 = 86_400_000

    /// Least-privilege scopes requested during standard device pairing.
    public static let minimalPairingScopes: [String] = ["sync:read", "sync:write"]
    /// Optional scope requested on-demand when the user opts into attachment download/preview.
    public static let attachmentReadScope = "attachment:read"

    public static let nodeOfflineNotice = "桌面本地执行节点离线，云端 Bot 可继续使用。"
}

// MARK: - Strict SemVer Parsing

public struct HubSemVer: Comparable, Equatable, Hashable, Sendable, CustomStringConvertible {
    public let major: Int
    public let minor: Int
    public let patch: Int

    public var description: String { "\(major).\(minor).\(patch)" }

    public init?(parsing raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = trimmed.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3 else { return nil }
        var nums: [Int] = []
        nums.reserveCapacity(3)
        for part in parts {
            guard !part.isEmpty, part.count <= 3, part.allSatisfy(\.isASCII), part.allSatisfy(\.isNumber) else {
                return nil
            }
            if part.count > 1 && part.first == "0" { return nil }
            guard let val = Int(part) else { return nil }
            nums.append(val)
        }
        self.major = nums[0]
        self.minor = nums[1]
        self.patch = nums[2]
    }

    public static func < (lhs: HubSemVer, rhs: HubSemVer) -> Bool {
        if lhs.major != rhs.major { return lhs.major < rhs.major }
        if lhs.minor != rhs.minor { return lhs.minor < rhs.minor }
        return lhs.patch < rhs.patch
    }
}

// MARK: - Domain & Workspace Models

public enum HubContactAction: String, Codable, CaseIterable, Hashable, Sendable {
    case directory = "DIRECTORY"
    case message = "MESSAGE"
    case group = "GROUP"
    case delegate = "DELEGATE"
}

/// Four-tuple routing identity for disambiguating same-name bots across hubs/providers/accounts.
public struct HubBotRoute: Codable, Hashable, Sendable {
    public let hubId: String
    public let providerId: String
    public let accountId: String
    public let botId: String

    public init(hubId: String, providerId: String, accountId: String, botId: String) {
        self.hubId = hubId
        self.providerId = providerId
        self.accountId = accountId
        self.botId = botId
    }

    /// Collision-free length-prefixed routing key matching Android `BotRoute.key`.
    public var routeKey: String {
        [hubId, providerId, accountId, botId]
            .map { "\($0.utf8.count):\($0)" }
            .joined()
    }

    public var isValid: Bool {
        !hubId.isEmpty && !providerId.isEmpty && !accountId.isEmpty && !botId.isEmpty
    }
}

public struct HubProfile: Codable, Equatable, Identifiable, Sendable {
    public let hubId: String
    public let accountId: String
    public var displayName: String
    public let endpointUrl: String
    /// Only allowed for explicit loopback debugging/testing (`127.0.0.1` / `localhost` / `::1`).
    public let allowLoopbackHttp: Bool
    public var workspace: String?
    public var denied: [HubContactAction]
    public var revision: String

    public var id: String { domainKey }
    public var domainKey: String { "\(hubId)::\(accountId)" }

    public init(
        hubId: String,
        accountId: String,
        displayName: String,
        endpointUrl: String,
        allowLoopbackHttp: Bool = false,
        workspace: String? = nil,
        denied: [HubContactAction] = [],
        revision: String = ""
    ) {
        self.hubId = hubId
        self.accountId = accountId
        self.displayName = displayName
        self.endpointUrl = endpointUrl
        self.allowLoopbackHttp = allowLoopbackHttp
        self.workspace = workspace
        self.denied = denied
        self.revision = revision
    }

    public func validate() throws {
        guard Self.isValidIdentifier(hubId), Self.isValidIdentifier(accountId) else {
            throw HubClientError.invalidProfile("Invalid hubId or accountId format.")
        }
        if let workspace, !Self.isValidWorkspaceId(workspace) {
            throw HubClientError.invalidProfile("Invalid workspace identifier format.")
        }
        guard !displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw HubClientError.invalidProfile("Display name must not be blank.")
        }
        _ = try HubTransportSecurity.validateEndpointURL(endpointUrl, allowLoopback: allowLoopbackHttp)
    }

    public static func isValidIdentifier(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 128 else { return false }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 0x30 && scalar.value <= 0x39) // 0-9
                || (scalar.value >= 0x41 && scalar.value <= 0x5A) // A-Z
                || (scalar.value >= 0x61 && scalar.value <= 0x7A) // a-z
                || scalar == "_" || scalar == "." || scalar == "@" || scalar == "-"
        }
    }

    public static func isValidWorkspaceId(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 128 else { return false }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 0x30 && scalar.value <= 0x39)
                || (scalar.value >= 0x41 && scalar.value <= 0x5A)
                || (scalar.value >= 0x61 && scalar.value <= 0x7A)
                || scalar == "_" || scalar == "." || scalar == "-"
        }
    }

    public static func isValidConversationId(_ value: String) -> Bool {
        guard !value.isEmpty, value.count <= 128 else { return false }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 0x30 && scalar.value <= 0x39)
                || (scalar.value >= 0x41 && scalar.value <= 0x5A)
                || (scalar.value >= 0x61 && scalar.value <= 0x7A)
                || scalar == "_" || scalar == ":" || scalar == "-"
        }
    }
}

public struct HubServerInfo: Codable, Equatable, Sendable {
    public let runtime: String?
    public let hubId: String
    public let hubVersion: String?
    public let buildCommit: String?
    public let builtAt: String?
    public let protocolVersion: String
    public let minClientVersion: String
    public let capabilities: [String]
    public let wsPath: String
    public let serverTimeMs: Int64

    public init(
        runtime: String?,
        hubId: String,
        hubVersion: String?,
        buildCommit: String?,
        builtAt: String?,
        protocolVersion: String,
        minClientVersion: String,
        capabilities: [String],
        wsPath: String,
        serverTimeMs: Int64
    ) {
        self.runtime = runtime
        self.hubId = hubId
        self.hubVersion = hubVersion
        self.buildCommit = buildCommit
        self.builtAt = builtAt
        self.protocolVersion = protocolVersion
        self.minClientVersion = minClientVersion
        self.capabilities = capabilities
        self.wsPath = wsPath
        self.serverTimeMs = serverTimeMs
    }

    public var supportsWorkspace: Bool {
        capabilities.contains(HubProtocolConstants.workspaceCapability)
    }

    public var versionSummary: String {
        let ver = hubVersion ?? "unknown"
        let rt = runtime ?? "hub"
        if let sha = buildCommit, !sha.isEmpty {
            return "\(rt) \(ver) (\(String(sha.prefix(7))))"
        }
        return "\(rt) \(ver)"
    }
}

public struct HubGrant: Codable, Equatable, Sendable {
    public let deviceId: String
    public let fingerprint: String
    public let accessToken: String
    public let refreshToken: String
    public let accessExpiresAtMs: Int64
    public let grantedScopes: [String]

    public var hasAttachmentRead: Bool {
        grantedScopes.contains(HubProtocolConstants.attachmentReadScope)
    }

    public init(
        deviceId: String,
        fingerprint: String,
        accessToken: String,
        refreshToken: String,
        accessExpiresAtMs: Int64,
        grantedScopes: [String]
    ) {
        self.deviceId = deviceId
        self.fingerprint = fingerprint
        self.accessToken = accessToken
        self.refreshToken = refreshToken
        self.accessExpiresAtMs = accessExpiresAtMs
        self.grantedScopes = grantedScopes
    }
}

public struct HubPendingMessage: Codable, Equatable, Identifiable, Sendable {
    public var id: String { clientMessageId }
    public let clientMessageId: String
    public let conversationId: String
    public let text: String
    public let mentions: [HubBotRoute]
    public let replyToMessageId: String?
    public let createdAtMs: Int64

    public init(
        clientMessageId: String = UUID().uuidString,
        conversationId: String,
        text: String,
        mentions: [HubBotRoute] = [],
        replyToMessageId: String? = nil,
        createdAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        self.clientMessageId = clientMessageId
        self.conversationId = conversationId
        self.text = text
        self.mentions = mentions
        self.replyToMessageId = replyToMessageId
        self.createdAtMs = createdAtMs
    }
}

public struct HubConversationPreview: Codable, Equatable, Identifiable, Sendable {
    public var id: String { conversationId }
    public let conversationId: String
    public let title: String
    public let kind: String
    public let unreadCount: Int
    public let lastMessagePreview: String?
    public let updatedAtMs: Int64?

    public init(
        conversationId: String,
        title: String,
        kind: String = "group",
        unreadCount: Int = 0,
        lastMessagePreview: String? = nil,
        updatedAtMs: Int64? = nil
    ) {
        self.conversationId = conversationId
        self.title = title
        self.kind = kind
        self.unreadCount = unreadCount
        self.lastMessagePreview = lastMessagePreview
        self.updatedAtMs = updatedAtMs
    }
}

public struct HubMessageRecord: Codable, Equatable, Identifiable, Sendable {
    public var id: String { messageId }
    public let messageId: String
    public let conversationId: String
    public let authorId: String
    public let authorName: String?
    public let role: String?
    public let text: String
    public let createdAtMs: Int64?
    public let replyToMessageId: String?
    public let mentions: [HubBotRoute]

    public init(
        messageId: String,
        conversationId: String,
        authorId: String,
        authorName: String? = nil,
        role: String? = nil,
        text: String,
        createdAtMs: Int64? = nil,
        replyToMessageId: String? = nil,
        mentions: [HubBotRoute] = []
    ) {
        self.messageId = messageId
        self.conversationId = conversationId
        self.authorId = authorId
        self.authorName = authorName
        self.role = role
        self.text = text
        self.createdAtMs = createdAtMs
        self.replyToMessageId = replyToMessageId
        self.mentions = mentions
    }
}

public struct HubConversationSnapshot: Codable, Equatable, Sendable {
    public let conversationId: String
    public let title: String?
    public let resumeCursor: String?
    public let messages: [HubMessageRecord]
    public let cachedAtMs: Int64

    public init(
        conversationId: String,
        title: String? = nil,
        resumeCursor: String? = nil,
        messages: [HubMessageRecord],
        cachedAtMs: Int64
    ) {
        self.conversationId = conversationId
        self.title = title
        self.resumeCursor = resumeCursor
        self.messages = messages
        self.cachedAtMs = cachedAtMs
    }
}

public struct HubRoutingReceipt: Codable, Equatable, Sendable {
    public let target: HubBotRoute?
    public let deliveryStatus: String
    public let reason: String?

    public init(target: HubBotRoute? = nil, deliveryStatus: String, reason: String? = nil) {
        self.target = target
        self.deliveryStatus = deliveryStatus
        self.reason = reason
    }
}

public struct HubSendOutcome: Equatable, Sendable {
    public let clientMessageId: String
    public let serverMessageId: String?
    public let deduplicated: Bool
    public let nodeOfflineQueueable: Bool
    public let routingReceipts: [HubRoutingReceipt]

    public init(
        clientMessageId: String,
        serverMessageId: String?,
        deduplicated: Bool,
        nodeOfflineQueueable: Bool,
        routingReceipts: [HubRoutingReceipt]
    ) {
        self.clientMessageId = clientMessageId
        self.serverMessageId = serverMessageId
        self.deduplicated = deduplicated
        self.nodeOfflineQueueable = nodeOfflineQueueable
        self.routingReceipts = routingReceipts
    }
}

/// Complete state persisted strictly inside one `(hubId, accountId)` Keychain domain.
public struct HubDomainState: Codable, Equatable, Sendable {
    public var profile: HubProfile
    public var grant: HubGrant?
    public var serverInfo: HubServerInfo?
    public var queue: [HubPendingMessage]
    public var previews: [HubConversationPreview]
    public var snapshots: [String: HubConversationSnapshot]
    public var cachedAtMs: Int64
    public var blocked: Bool
    public var blockReason: String?
    /// Confirmed server-generated `rev_<uuid>` policy revision. `nil` means fail-closed (no cross-account auth).
    public var appliedRevision: String?
    public var lastConfigSeq: UInt64

    public var isCrossAccountAuthorized: Bool {
        guard !blocked,
              grant != nil,
              profile.workspace != nil,
              let applied = appliedRevision,
              !applied.isEmpty,
              applied == profile.revision,
              !profile.denied.contains(.directory)
        else {
            return false
        }
        return true
    }

    public init(
        profile: HubProfile,
        grant: HubGrant? = nil,
        serverInfo: HubServerInfo? = nil,
        queue: [HubPendingMessage] = [],
        previews: [HubConversationPreview] = [],
        snapshots: [String: HubConversationSnapshot] = [:],
        cachedAtMs: Int64 = 0,
        blocked: Bool = false,
        blockReason: String? = nil,
        appliedRevision: String? = nil,
        lastConfigSeq: UInt64 = 0
    ) {
        self.profile = profile
        self.grant = grant
        self.serverInfo = serverInfo
        self.queue = queue
        self.previews = previews
        self.snapshots = snapshots
        self.cachedAtMs = cachedAtMs
        self.blocked = blocked
        self.blockReason = blockReason
        self.appliedRevision = appliedRevision
        self.lastConfigSeq = lastConfigSeq
    }
}

// MARK: - Errors

public enum HubClientError: Error, LocalizedError, Equatable, Sendable {
    case unsafeEndpoint(String)
    case invalidProfile(String)
    case incompatibleProtocol(actual: String?, expected: String)
    case hubIdentityMismatch(expected: String, actual: String?)
    case clientVersionUnsupported(client: String, minimum: String)
    case clockSkewExceeded(offsetMs: Int64)
    case invalidPairing
    case unauthorized
    case deviceRevoked(code: String)
    case membershipRevoked(conversationId: String?)
    case policyConfirmationMismatch(reason: String)
    case invalidGrant(reason: String)
    case nodeOffline(queueable: Bool)
    case roomNotFound(String)
    case attachmentScopeRequired
    case payloadTooLarge
    case httpRejected(status: Int, code: String?, message: String?)
    case malformedResponse(String)
    case notAuthenticated
    case hubBlocked(String)

    public var errorDescription: String? {
        switch self {
        case .unsafeEndpoint(let detail):
            return "Unsafe Hub endpoint rejected: \(detail)"
        case .invalidProfile(let detail):
            return "Invalid Hub profile: \(detail)"
        case .incompatibleProtocol(let actual, let expected):
            return "Protocol mismatch: server=\(actual ?? "unknown"), expected=\(expected)"
        case .hubIdentityMismatch(let expected, let actual):
            return "Hub identity mismatch: expected \(expected), got \(actual ?? "unknown")"
        case .clientVersionUnsupported(let client, let minimum):
            return "Client \(client) is below Hub minimum \(minimum)"
        case .clockSkewExceeded(let offsetMs):
            return "Clock skew \(offsetMs)ms exceeds allowed ±\(HubProtocolConstants.maxClockSkewMs)ms window"
        case .invalidPairing:
            return "Pairing ticket is invalid, expired, or already used"
        case .unauthorized:
            return "Hub authentication failed"
        case .deviceRevoked(let code):
            return "Device session revoked (\(code))"
        case .membershipRevoked(let conversationId):
            return "Conversation membership revoked (\(conversationId ?? "unknown"))"
        case .policyConfirmationMismatch(let reason):
            return "Workspace policy confirmation mismatch (fail-closed): \(reason)"
        case .invalidGrant(let reason):
            return "Invalid device grant: \(reason)"
        case .nodeOffline(let queueable):
            return queueable
                ? "\(HubProtocolConstants.nodeOfflineNotice) 消息仍保留在本地待发队列。"
                : HubProtocolConstants.nodeOfflineNotice
        case .roomNotFound(let room):
            return "Conversation \(room) is unavailable"
        case .attachmentScopeRequired:
            return "Attachment read scope (attachment:read) has not been granted"
        case .payloadTooLarge:
            return "Response payload exceeded security limit"
        case .httpRejected(let status, let code, let message):
            let extra = [code, message].compactMap { $0 }.joined(separator: ": ")
            return extra.isEmpty ? "Hub rejected request (HTTP \(status))" : "Hub rejected request (HTTP \(status)): \(extra)"
        case .malformedResponse(let reason):
            return "Malformed Hub response: \(reason)"
        case .notAuthenticated:
            return "This Hub domain is not paired yet"
        case .hubBlocked(let reason):
            return "Hub connection blocked: \(reason)"
        }
    }
}
