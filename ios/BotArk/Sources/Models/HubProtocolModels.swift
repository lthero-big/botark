import Foundation

// MARK: - Protocol Constants

public enum HubProtocolConstants {
    public static let protocolVersion = "hub-protocol/1.0"
    public static let clientVersion = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.27.1"
    public static let workspaceCapability = "workspace-contacts/1"
    public static let globalConfigConversationId = "__hub__"
    public static let maxClockSkewMs: Int64 = 60_000
    public static let maxAccessTokenTtlMs: Int64 = 900_000
    public static let refreshLeewayMs: Int64 = 5_000
    public static let maxPayloadBytes = 4 * 1024 * 1024
    /// Attachment download responses return base64-encoded image bytes inside JSON (up to 20 MB binary -> ~27 MB JSON).
    public static let maxAttachmentResponseBytes = 28 * 1024 * 1024
    public static let maxMessageLength = 16_000
    public static let maxPreviewsCount = 2_000
    public static let maxSnapshotCacheAgeMs: Int64 = 86_400_000

    /// Pagination guardrails to prevent unbounded catch-up loops.
    public static let maxConfigEventPages = 50
    public static let configEventsPageLimit = 100
    public static let maxConversationEventPages = 50

    /// Attachment & outbox byte/count budgets (fail-closed, never silently drop data).
    public static let allowedImageMimeTypes: Set<String> = [
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/gif"
    ]
    public static let maxAttachmentSizeBytes = 20 * 1024 * 1024
    public static let maxAttachmentsPerMessage = 10
    public static let maxMessageAttachmentsTotalBytes = 20 * 1024 * 1024
    public static let maxDomainPendingQueueBytes = 40 * 1024 * 1024
    public static let maxDomainPendingQueueCount = 100

    /// Least-privilege scopes requested during standard device pairing (`pairing/complete`).
    public static let minimalPairingScopes: [String] = ["sync:read", "sync:write"]
    public static let syncWriteScope = "sync:write"
    public static let deviceManageScope = "device:manage"
    /// Scopes requested by interactive user-authenticated sessions (login, invite register, PKCE OAuth)
    /// so user self-pairing (`POST /auth/pairing/challenges`) and device management succeed on Rust Hub.
    public static let interactiveAuthScopes: [String] = ["sync:read", "sync:write", "device:manage"]
    /// Optional scope requested on-demand when the user opts into attachment download/preview.
    public static let attachmentReadScope = "attachment:read"
    /// Bounded FIFO caps for persisted notification deduplication ledgers inside Keychain domain state.
    public static let maxNotifiedCollabRunIds = 500
    public static let maxNotifiedCollabEventIds = 500
    public static let maxWsCollabEventDedupEntries = 512

    public static let nodeOfflineNotice = "桌面本地执行节点离线，云端 Bot 可继续使用。"
}

// MARK: - Image MIME Magic-Byte Sniffing & Size Validation

public enum HubImageValidator {
    /// Sniffs canonical image MIME type strictly from binary magic bytes.
    /// Rejects non-image payloads (HTML/SVG/scripts/binaries) even if declared as an image MIME.
    public static func sniffMimeType(from data: Data) -> String? {
        guard data.count >= 4 else { return nil }
        let bytes = [UInt8](data.prefix(12))

        // PNG: 89 50 4E 47 0D 0A 1A 0A
        if bytes.count >= 8,
           bytes[0] == 0x89, bytes[1] == 0x50, bytes[2] == 0x4E, bytes[3] == 0x47,
           bytes[4] == 0x0D, bytes[5] == 0x0A, bytes[6] == 0x1A, bytes[7] == 0x0A
        {
            return "image/png"
        }

        // JPEG: FF D8 FF
        if bytes[0] == 0xFF, bytes[1] == 0xD8, bytes[2] == 0xFF {
            return "image/jpeg"
        }

        // GIF: GIF87a or GIF89a
        if bytes.count >= 6,
           bytes[0] == 0x47, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x38,
           (bytes[4] == 0x37 || bytes[4] == 0x39), bytes[5] == 0x61
        {
            return "image/gif"
        }

        // WebP: RIFF....WEBP
        if bytes.count >= 12,
           bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46,
           bytes[8] == 0x57, bytes[9] == 0x45, bytes[10] == 0x42, bytes[11] == 0x50
        {
            return "image/webp"
        }

        return nil
    }

    /// Validates allowlisted MIME type, non-empty size within 20 MB, and matching magic bytes.
    public static func validateImage(data: Data, declaredMimeType: String) throws {
        let normalizedMime = declaredMimeType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard HubProtocolConstants.allowedImageMimeTypes.contains(normalizedMime) else {
            throw HubClientError.invalidAttachment("Unsupported attachment MIME type: \(declaredMimeType)")
        }
        guard !data.isEmpty, data.count <= HubProtocolConstants.maxAttachmentSizeBytes else {
            throw HubClientError.invalidAttachment(
                "Attachment size \(data.count) bytes is outside allowed 1...\(HubProtocolConstants.maxAttachmentSizeBytes) bytes"
            )
        }
        guard let sniffed = sniffMimeType(from: data), sniffed == normalizedMime else {
            throw HubClientError.invalidAttachment(
                "Attachment content magic bytes do not match declared MIME type \(normalizedMime)"
            )
        }
    }

    public static func fileExtension(for mimeType: String) -> String {
        switch mimeType.lowercased() {
        case "image/jpeg": return "jpg"
        case "image/png": return "png"
        case "image/webp": return "webp"
        case "image/gif": return "gif"
        default: return "bin"
        }
    }
}

// MARK: - Viewport Intersection Visibility Policy (Anti-Prefetch Read ACK Guard)

/// Platform-independent rectangle used to compute true viewport intersection
/// so SwiftUI `LazyVStack` offscreen prefetched rows NEVER trigger false read ACKs.
public struct HubViewportRect: Equatable, Hashable, Sendable {
    public let minX: Double
    public let minY: Double
    public let width: Double
    public let height: Double

    public var maxX: Double { minX + max(0, width) }
    public var maxY: Double { minY + max(0, height) }

    public init(minX: Double, minY: Double, width: Double, height: Double) {
        self.minX = minX
        self.minY = minY
        self.width = width
        self.height = height
    }

    public func intersection(with other: HubViewportRect) -> HubViewportRect? {
        guard width > 0, height > 0, other.width > 0, other.height > 0 else { return nil }
        let x1 = max(minX, other.minX)
        let y1 = max(minY, other.minY)
        let x2 = min(maxX, other.maxX)
        let y2 = min(maxY, other.maxY)
        guard x2 > x1, y2 > y1 else { return nil }
        return HubViewportRect(minX: x1, minY: y1, width: x2 - x1, height: y2 - y1)
    }
}

public enum HubMessageVisibilityPolicy {
    /// Minimum vertical overlap threshold matching Android `minOf(itemHeight * 0.5, 48)`.
    public static let minRequiredOverlapPoints: Double = 48.0

    /// Returns ordered message IDs that are genuinely visible inside the active foreground viewport.
    /// Offscreen prefetched rows (`LazyVStack.onAppear`), backgrounded scenes, non-selected rooms,
    /// active scrolling, or modal overlays always yield an empty array.
    public static func visibleMessageIds(
        orderedMessageIds: [String],
        viewport: HubViewportRect,
        itemFrames: [String: HubViewportRect],
        isForegroundActive: Bool,
        isSelectedRoom: Bool,
        isScrolling: Bool = false,
        isModalOverlayPresented: Bool = false
    ) -> [String] {
        guard isForegroundActive,
              isSelectedRoom,
              !isScrolling,
              !isModalOverlayPresented,
              viewport.width > 0,
              viewport.height > 0
        else {
            return []
        }

        var result: [String] = []
        result.reserveCapacity(orderedMessageIds.count)
        for messageId in orderedMessageIds {
            guard let frame = itemFrames[messageId],
                  frame.width > 0,
                  frame.height > 0,
                  let overlap = frame.intersection(with: viewport)
            else {
                continue
            }
            let requiredHeight = min(frame.height * 0.5, minRequiredOverlapPoints)
            if overlap.width > 0, overlap.height >= requiredHeight {
                result.append(messageId)
            }
        }
        return result
    }

    /// Distance threshold beyond which quote jump skips long scroll animations.
    public static let maxAnimatedJumpDistance = 15

    public static func shouldAnimateJump(from currentIndex: Int?, to targetIndex: Int) -> Bool {
        guard let currentIndex else { return false }
        return abs(targetIndex - currentIndex) <= maxAnimatedJumpDistance
    }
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
        HubPermalinkCodec.isValidEntityId(value)
    }

    public static func isValidResourceId(_ value: String) -> Bool {
        isValidConversationId(value)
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
    public let publicOrigin: String?
    public let selfRegistrationEnabled: Bool
    public let registrationPolicy: HubRegistrationPolicy
    public let oauthProviders: [HubOAuthProvider]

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
        serverTimeMs: Int64,
        publicOrigin: String? = nil,
        selfRegistrationEnabled: Bool = false,
        registrationPolicy: HubRegistrationPolicy = .inviteOnly,
        oauthProviders: [HubOAuthProvider] = []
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
        self.publicOrigin = publicOrigin
        self.selfRegistrationEnabled = selfRegistrationEnabled
        self.registrationPolicy = registrationPolicy
        self.oauthProviders = oauthProviders
    }

    private enum CodingKeys: String, CodingKey {
        case runtime
        case hubId
        case hubVersion
        case buildCommit
        case builtAt
        case protocolVersion
        case minClientVersion
        case capabilities
        case wsPath
        case serverTimeMs
        case publicOrigin
        case selfRegistrationEnabled
        case registrationPolicy
        case oauthProviders
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        runtime = try c.decodeIfPresent(String.self, forKey: .runtime)
        hubId = try c.decode(String.self, forKey: .hubId)
        hubVersion = try c.decodeIfPresent(String.self, forKey: .hubVersion)
        buildCommit = try c.decodeIfPresent(String.self, forKey: .buildCommit)
        builtAt = try c.decodeIfPresent(String.self, forKey: .builtAt)
        protocolVersion = try c.decode(String.self, forKey: .protocolVersion)
        minClientVersion = try c.decode(String.self, forKey: .minClientVersion)
        capabilities = try c.decodeIfPresent([String].self, forKey: .capabilities) ?? []
        wsPath = try c.decodeIfPresent(String.self, forKey: .wsPath) ?? "/api/hub/v1/ws"
        serverTimeMs = try c.decode(Int64.self, forKey: .serverTimeMs)
        publicOrigin = try c.decodeIfPresent(String.self, forKey: .publicOrigin)
        selfRegistrationEnabled = try c.decodeIfPresent(Bool.self, forKey: .selfRegistrationEnabled) ?? false
        registrationPolicy = try c.decodeIfPresent(HubRegistrationPolicy.self, forKey: .registrationPolicy) ?? .inviteOnly
        oauthProviders = try c.decodeIfPresent([HubOAuthProvider].self, forKey: .oauthProviders) ?? []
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

    public var hasSyncWrite: Bool {
        grantedScopes.contains(HubProtocolConstants.syncWriteScope)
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

// MARK: - Attachment Models

public struct HubAttachmentSummary: Codable, Equatable, Identifiable, Sendable {
    public var id: String { attachmentId }
    public let attachmentId: String
    public let conversationId: String?
    public let accountId: String?
    public let name: String
    public let mimeType: String
    public let sizeBytes: Int?
    public let width: Int?
    public let height: Int?

    public var isSupportedImage: Bool {
        HubProtocolConstants.allowedImageMimeTypes.contains(mimeType.lowercased())
    }

    public init(
        attachmentId: String,
        conversationId: String? = nil,
        accountId: String? = nil,
        name: String = "attachment",
        mimeType: String = "application/octet-stream",
        sizeBytes: Int? = nil,
        width: Int? = nil,
        height: Int? = nil
    ) {
        self.attachmentId = attachmentId
        self.conversationId = conversationId
        self.accountId = accountId
        self.name = name
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
        self.width = width
        self.height = height
    }
}

/// Input payload provided by callers when enqueuing an outbound image attachment.
/// Raw bytes are validated and persisted in protected per-domain blob storage, NEVER inside Keychain.
public struct HubAttachmentUploadInput: Equatable, Sendable {
    public let uploadKey: String
    public let name: String
    public let mimeType: String
    public let data: Data

    public init(
        uploadKey: String = UUID().uuidString,
        name: String? = nil,
        mimeType: String,
        data: Data
    ) {
        let normalizedMime = mimeType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let resolvedName = (name?.trimmingCharacters(in: .whitespacesAndNewlines))
            .flatMap { $0.isEmpty ? nil : $0 }
            ?? "\(uploadKey).\(HubImageValidator.fileExtension(for: normalizedMime))"
        self.uploadKey = uploadKey
        self.name = resolvedName
        self.mimeType = normalizedMime
        self.data = data
    }
}

/// Lightweight attachment metadata persisted inside Keychain `HubPendingMessage`.
/// Binary image payloads live exclusively in protected per-domain `HubAttachmentBlobStoring`
/// and are purged immediately once `uploadedAttachmentId` is confirmed.
public struct HubPendingAttachment: Codable, Equatable, Identifiable, Sendable {
    public var id: String { uploadKey }
    public let uploadKey: String
    public let name: String
    public let mimeType: String
    public let sizeBytes: Int
    public var uploadedAttachmentId: String?

    public var isUploaded: Bool {
        if let uploadedAttachmentId, !uploadedAttachmentId.isEmpty {
            return true
        }
        return false
    }

    public init(
        uploadKey: String = UUID().uuidString,
        name: String,
        mimeType: String,
        sizeBytes: Int,
        uploadedAttachmentId: String? = nil
    ) {
        self.uploadKey = uploadKey
        self.name = name
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
        self.uploadedAttachmentId = uploadedAttachmentId
    }
}

public struct HubDownloadedAttachment: Equatable, Sendable {
    public let attachmentId: String
    public let conversationId: String
    public let name: String
    public let mimeType: String
    public let sizeBytes: Int
    public let data: Data

    public init(
        attachmentId: String,
        conversationId: String,
        name: String,
        mimeType: String,
        sizeBytes: Int,
        data: Data
    ) {
        self.attachmentId = attachmentId
        self.conversationId = conversationId
        self.name = name
        self.mimeType = mimeType
        self.sizeBytes = sizeBytes
        self.data = data
    }
}

public struct HubPendingMessage: Codable, Equatable, Identifiable, Sendable {
    public var id: String { clientMessageId }
    public let clientMessageId: String
    public let conversationId: String
    public let text: String
    public let mentions: [HubBotRoute]
    public let replyToMessageId: String?
    public var attachments: [HubPendingAttachment]
    public var references: [HubMessageReference]
    public let createdAtMs: Int64

    /// Remaining un-uploaded byte footprint held in local protected blob storage.
    public var pendingAttachmentBytes: Int {
        attachments.reduce(0) { sum, item in
            sum + (item.isUploaded ? 0 : max(0, item.sizeBytes))
        }
    }

    public init(
        clientMessageId: String = UUID().uuidString,
        conversationId: String,
        text: String,
        mentions: [HubBotRoute] = [],
        replyToMessageId: String? = nil,
        attachments: [HubPendingAttachment] = [],
        references: [HubMessageReference] = [],
        createdAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        self.clientMessageId = clientMessageId
        self.conversationId = conversationId
        self.text = text
        self.mentions = mentions
        self.replyToMessageId = replyToMessageId
        self.attachments = attachments
        self.references = references
        self.createdAtMs = createdAtMs
    }

    private enum CodingKeys: String, CodingKey {
        case clientMessageId
        case conversationId
        case text
        case mentions
        case replyToMessageId
        case attachments
        case references
        case createdAtMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        clientMessageId = try c.decode(String.self, forKey: .clientMessageId)
        conversationId = try c.decode(String.self, forKey: .conversationId)
        text = try c.decode(String.self, forKey: .text)
        mentions = try c.decodeIfPresent([HubBotRoute].self, forKey: .mentions) ?? []
        replyToMessageId = try c.decodeIfPresent(String.self, forKey: .replyToMessageId)
        attachments = try c.decodeIfPresent([HubPendingAttachment].self, forKey: .attachments) ?? []
        references = try c.decodeIfPresent([HubMessageReference].self, forKey: .references) ?? []
        createdAtMs = try c.decode(Int64.self, forKey: .createdAtMs)
    }
}

public struct HubConversationPreview: Codable, Equatable, Identifiable, Sendable {
    public var id: String { conversationId }
    public let conversationId: String
    public let title: String
    public let kind: String
    public let surface: String?
    public let unreadCount: Int
    public let lastMessagePreview: String?
    public let updatedAtMs: Int64?

    /// Deterministic surface resolution matching Rust Hub `resolve_conversation_surface` (`rhea-680` §1.1).
    public var resolvedSurface: String {
        if let surface {
            let trimmed = surface.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if trimmed == "inbox" || trimmed == "internal_collab" {
                return trimmed
            }
        }
        return kind.lowercased() == "delegation" ? "internal_collab" : "inbox"
    }

    /// True ONLY for ordinary DM/group inbox conversations (never internal collaboration or legacy delegation).
    public var isOrdinaryPreview: Bool {
        resolvedSurface != "internal_collab" && kind.lowercased() != "delegation"
    }

    public init(
        conversationId: String,
        title: String,
        kind: String = "group",
        surface: String? = nil,
        unreadCount: Int = 0,
        lastMessagePreview: String? = nil,
        updatedAtMs: Int64? = nil
    ) {
        self.conversationId = conversationId
        self.title = title
        self.kind = kind
        self.surface = surface
        self.unreadCount = unreadCount
        self.lastMessagePreview = lastMessagePreview
        self.updatedAtMs = updatedAtMs
    }

    private enum CodingKeys: String, CodingKey {
        case conversationId
        case title
        case kind
        case surface
        case unreadCount
        case lastMessagePreview
        case updatedAtMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        conversationId = try c.decode(String.self, forKey: .conversationId)
        title = try c.decode(String.self, forKey: .title)
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "group"
        surface = try c.decodeIfPresent(String.self, forKey: .surface)
        unreadCount = try c.decodeIfPresent(Int.self, forKey: .unreadCount) ?? 0
        lastMessagePreview = try c.decodeIfPresent(String.self, forKey: .lastMessagePreview)
        updatedAtMs = try c.decodeIfPresent(Int64.self, forKey: .updatedAtMs)
    }
}

public struct HubMessageRecord: Codable, Equatable, Identifiable, Sendable {
    public var id: String { messageId }
    public let messageId: String
    public let conversationId: String
    public let authorId: String
    public let authorName: String?
    public let role: String?
    public var text: String
    public let createdAtMs: Int64?
    public let replyToMessageId: String?
    public let mentions: [HubBotRoute]
    /// Canonical server message sequence (populated by `/snapshot`; `nil` for delta-projected rows until snapshot resolves).
    public let seq: UInt64?
    public var version: Int?
    public var isDeleted: Bool
    public var deletedBy: String?
    public var attachments: [HubAttachmentSummary]
    public var references: [HubMessageReference]
    /// Structured server `metadata.kind` (e.g. `friend_collab_request`, `friend_collab_reply`).
    public let metadataKind: String?
    public let metadataCollabRunId: String?
    public let metadataCollabThreadId: String?

    /// True ONLY for server-structured internal collaboration protocol rows (never plain user text).
    public var isInternalCollabProtocolMessage: Bool {
        HubCollabProtocolFilter.isInternalProtocolMessage(
            metadataKind: metadataKind,
            authorRole: role
        )
    }

    public init(
        messageId: String,
        conversationId: String,
        authorId: String,
        authorName: String? = nil,
        role: String? = nil,
        text: String,
        createdAtMs: Int64? = nil,
        replyToMessageId: String? = nil,
        mentions: [HubBotRoute] = [],
        seq: UInt64? = nil,
        version: Int? = nil,
        isDeleted: Bool = false,
        deletedBy: String? = nil,
        attachments: [HubAttachmentSummary] = [],
        references: [HubMessageReference] = [],
        metadataKind: String? = nil,
        metadataCollabRunId: String? = nil,
        metadataCollabThreadId: String? = nil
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
        self.seq = seq
        self.version = version
        self.isDeleted = isDeleted
        self.deletedBy = deletedBy
        self.attachments = attachments
        self.references = references
        self.metadataKind = metadataKind
        self.metadataCollabRunId = metadataCollabRunId
        self.metadataCollabThreadId = metadataCollabThreadId
    }

    private enum CodingKeys: String, CodingKey {
        case messageId
        case conversationId
        case authorId
        case authorName
        case role
        case text
        case createdAtMs
        case replyToMessageId
        case mentions
        case seq
        case version
        case isDeleted
        case deletedBy
        case attachments
        case references
        case metadataKind
        case metadataCollabRunId
        case metadataCollabThreadId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        messageId = try c.decode(String.self, forKey: .messageId)
        conversationId = try c.decode(String.self, forKey: .conversationId)
        authorId = try c.decode(String.self, forKey: .authorId)
        authorName = try c.decodeIfPresent(String.self, forKey: .authorName)
        role = try c.decodeIfPresent(String.self, forKey: .role)
        text = try c.decode(String.self, forKey: .text)
        createdAtMs = try c.decodeIfPresent(Int64.self, forKey: .createdAtMs)
        replyToMessageId = try c.decodeIfPresent(String.self, forKey: .replyToMessageId)
        mentions = try c.decodeIfPresent([HubBotRoute].self, forKey: .mentions) ?? []
        seq = try c.decodeIfPresent(UInt64.self, forKey: .seq)
        version = try c.decodeIfPresent(Int.self, forKey: .version)
        isDeleted = try c.decodeIfPresent(Bool.self, forKey: .isDeleted) ?? false
        deletedBy = try c.decodeIfPresent(String.self, forKey: .deletedBy)
        attachments = try c.decodeIfPresent([HubAttachmentSummary].self, forKey: .attachments) ?? []
        references = try c.decodeIfPresent([HubMessageReference].self, forKey: .references) ?? []
        metadataKind = try c.decodeIfPresent(String.self, forKey: .metadataKind)
        metadataCollabRunId = try c.decodeIfPresent(String.self, forKey: .metadataCollabRunId)
        metadataCollabThreadId = try c.decodeIfPresent(String.self, forKey: .metadataCollabThreadId)
    }
}

public struct HubConversationSnapshot: Codable, Equatable, Sendable {
    public let conversationId: String
    public let title: String?
    public let conversationKind: String?
    public let conversationAccountId: String?
    public let resumeCursor: String?
    public let visiblePosition: Int64?
    public let messages: [HubMessageRecord]
    public let cachedAtMs: Int64

    public init(
        conversationId: String,
        title: String? = nil,
        conversationKind: String? = nil,
        conversationAccountId: String? = nil,
        resumeCursor: String? = nil,
        visiblePosition: Int64? = nil,
        messages: [HubMessageRecord],
        cachedAtMs: Int64
    ) {
        self.conversationId = conversationId
        self.title = title
        self.conversationKind = conversationKind
        self.conversationAccountId = conversationAccountId
        self.resumeCursor = resumeCursor
        self.visiblePosition = visiblePosition
        self.messages = messages
        self.cachedAtMs = cachedAtMs
    }

    private enum CodingKeys: String, CodingKey {
        case conversationId
        case title
        case conversationKind
        case conversationAccountId
        case resumeCursor
        case visiblePosition
        case messages
        case cachedAtMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        conversationId = try c.decode(String.self, forKey: .conversationId)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        conversationKind = try c.decodeIfPresent(String.self, forKey: .conversationKind)
        conversationAccountId = try c.decodeIfPresent(String.self, forKey: .conversationAccountId)
        resumeCursor = try c.decodeIfPresent(String.self, forKey: .resumeCursor)
        visiblePosition = try c.decodeIfPresent(Int64.self, forKey: .visiblePosition)
        messages = try c.decode([HubMessageRecord].self, forKey: .messages)
        cachedAtMs = try c.decode(Int64.self, forKey: .cachedAtMs)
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
    public let attachmentIds: [String]

    public init(
        clientMessageId: String,
        serverMessageId: String?,
        deduplicated: Bool,
        nodeOfflineQueueable: Bool,
        routingReceipts: [HubRoutingReceipt],
        attachmentIds: [String] = []
    ) {
        self.clientMessageId = clientMessageId
        self.serverMessageId = serverMessageId
        self.deduplicated = deduplicated
        self.nodeOfflineQueueable = nodeOfflineQueueable
        self.routingReceipts = routingReceipts
        self.attachmentIds = attachmentIds
    }
}

/// Complete state persisted strictly inside one `(hubId, accountId)` Keychain domain.
/// Large binary attachment blobs are NEVER serialized into this struct.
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
    /// Last message ID acknowledged as visible-read per conversation.
    public var lastReadMessageId: [String: String]
    /// Monotonic read sequence watermark per conversation to prevent regression across window slides.
    public var lastReadSeqByConversation: [String: UInt64]
    /// Last top-visible reading anchor message ID per conversation.
    public var readAnchors: [String: String]
    /// Per-domain collaboration notification mute toggle (isolated per `(hubId, accountId)`).
    public var collabNotificationsMuted: Bool
    /// True once the initial collaboration terminal-run baseline has been recorded (prevents cold-start floods).
    public var hasInitializedCollabNotificationBaseline: Bool
    /// Bounded FIFO ledger of terminal `runId`s already handled (baseline, muted, or delivered).
    public var notifiedCollabRunIds: [String]
    /// Bounded FIFO ledger of processed collaboration `eventId`s for cross-reconnect deduplication.
    public var notifiedCollabEventIds: [String]
    /// Latest authenticated user profile returned by `/auth/login`, `/auth/register`, or `/auth/me`.
    public var currentUser: HubUserView?
    /// Last explicit account restriction (e.g. `USER_DISABLED`, `DEVICE_REVOKED`) scoped strictly to this domain.
    public var authRestriction: HubAuthErrorDescriptor?

    public var isLockedForPasswordChange: Bool {
        currentUser?.mustChangePassword == true
    }

    public var accountAuthState: HubAccountAuthState {
        if let restriction = authRestriction {
            return .restricted(restriction)
        }
        guard grant != nil else {
            return .unauthenticated
        }
        if let user = currentUser, user.mustChangePassword {
            return .mustChangePassword(user)
        }
        return .authenticated(currentUser)
    }

    public var ordinaryPreviews: [HubConversationPreview] {
        previews.filter(\.isOrdinaryPreview)
    }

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

    public var totalPendingAttachmentBytes: Int {
        queue.reduce(0) { $0 + $1.pendingAttachmentBytes }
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
        lastConfigSeq: UInt64 = 0,
        lastReadMessageId: [String: String] = [:],
        lastReadSeqByConversation: [String: UInt64] = [:],
        readAnchors: [String: String] = [:],
        collabNotificationsMuted: Bool = false,
        hasInitializedCollabNotificationBaseline: Bool = false,
        notifiedCollabRunIds: [String] = [],
        notifiedCollabEventIds: [String] = [],
        currentUser: HubUserView? = nil,
        authRestriction: HubAuthErrorDescriptor? = nil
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
        self.lastReadMessageId = lastReadMessageId
        self.lastReadSeqByConversation = lastReadSeqByConversation
        self.readAnchors = readAnchors
        self.collabNotificationsMuted = collabNotificationsMuted
        self.hasInitializedCollabNotificationBaseline = hasInitializedCollabNotificationBaseline
        self.notifiedCollabRunIds = notifiedCollabRunIds
        self.notifiedCollabEventIds = notifiedCollabEventIds
        self.currentUser = currentUser
        self.authRestriction = authRestriction
    }

    private enum CodingKeys: String, CodingKey {
        case profile
        case grant
        case serverInfo
        case queue
        case previews
        case snapshots
        case cachedAtMs
        case blocked
        case blockReason
        case appliedRevision
        case lastConfigSeq
        case lastReadMessageId
        case lastReadSeqByConversation
        case readAnchors
        case collabNotificationsMuted
        case hasInitializedCollabNotificationBaseline
        case notifiedCollabRunIds
        case notifiedCollabEventIds
        case currentUser
        case authRestriction
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        profile = try c.decode(HubProfile.self, forKey: .profile)
        grant = try c.decodeIfPresent(HubGrant.self, forKey: .grant)
        serverInfo = try c.decodeIfPresent(HubServerInfo.self, forKey: .serverInfo)
        queue = try c.decodeIfPresent([HubPendingMessage].self, forKey: .queue) ?? []
        previews = try c.decodeIfPresent([HubConversationPreview].self, forKey: .previews) ?? []
        snapshots = try c.decodeIfPresent([String: HubConversationSnapshot].self, forKey: .snapshots) ?? [:]
        cachedAtMs = try c.decodeIfPresent(Int64.self, forKey: .cachedAtMs) ?? 0
        blocked = try c.decodeIfPresent(Bool.self, forKey: .blocked) ?? false
        blockReason = try c.decodeIfPresent(String.self, forKey: .blockReason)
        appliedRevision = try c.decodeIfPresent(String.self, forKey: .appliedRevision)
        lastConfigSeq = try c.decodeIfPresent(UInt64.self, forKey: .lastConfigSeq) ?? 0
        lastReadMessageId = try c.decodeIfPresent([String: String].self, forKey: .lastReadMessageId) ?? [:]
        lastReadSeqByConversation = try c.decodeIfPresent([String: UInt64].self, forKey: .lastReadSeqByConversation) ?? [:]
        readAnchors = try c.decodeIfPresent([String: String].self, forKey: .readAnchors) ?? [:]
        collabNotificationsMuted = try c.decodeIfPresent(Bool.self, forKey: .collabNotificationsMuted) ?? false
        hasInitializedCollabNotificationBaseline = try c.decodeIfPresent(Bool.self, forKey: .hasInitializedCollabNotificationBaseline) ?? false
        notifiedCollabRunIds = try c.decodeIfPresent([String].self, forKey: .notifiedCollabRunIds) ?? []
        notifiedCollabEventIds = try c.decodeIfPresent([String].self, forKey: .notifiedCollabEventIds) ?? []
        currentUser = try c.decodeIfPresent(HubUserView.self, forKey: .currentUser)
        authRestriction = try c.decodeIfPresent(HubAuthErrorDescriptor.self, forKey: .authRestriction)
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
    case replayDetected(message: String?)
    case tokenExpired(message: String?)
    case deviceRevoked(code: String)
    case membershipRevoked(conversationId: String?)
    case policyConfirmationMismatch(reason: String)
    case invalidGrant(reason: String)
    case nodeOffline(queueable: Bool)
    case roomNotFound(String)
    case attachmentScopeRequired
    case attachmentAccessDenied(code: String?, message: String?)
    case syncWriteScopeRequired
    case collabUnsupported
    case collabPermissionDenied(code: String?, message: String?)
    case collabConflict(code: String?, message: String?)
    case collabOwnershipRequired(String)
    case invalidAttachment(String)
    case attachmentBudgetExceeded(String)
    case attachmentBlobMissing(uploadKey: String)
    case payloadTooLarge
    case httpRejected(status: Int, code: String?, message: String?)
    case malformedResponse(String)
    case notAuthenticated
    case hubBlocked(String)
    case authRestricted(HubAuthErrorDescriptor)
    case oauthCancelled
    case messageUnavailable
    case rateLimited(retryAfterSeconds: Int?)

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
        case .replayDetected(let message):
            let detail = message?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return detail.isEmpty
                ? "请求时间窗口校验未通过（REPLAY_DETECTED），请校准设备时钟后重试"
                : "请求时间窗口校验未通过（REPLAY_DETECTED）：\(detail)"
        case .tokenExpired(let message):
            let detail = message?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return detail.isEmpty
                ? "当前会话令牌已过期（TOKEN_EXPIRED），请重新登录后重试"
                : "当前会话令牌已过期（TOKEN_EXPIRED）：\(detail)"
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
            return "预览或读取附件需按需授权 attachment:read（当前会话凭据已保留）"
        case .attachmentAccessDenied(let code, let message):
            let extra = [code, message].compactMap { $0 }.joined(separator: ": ")
            return extra.isEmpty
                ? "服务端拒绝附件访问（HTTP 403，当前会话凭据已保留）"
                : "服务端拒绝附件访问（HTTP 403，当前会话凭据已保留）：\(extra)"
        case .syncWriteScopeRequired:
            return "当前设备缺少 sync:write 权限，仅支持只读查看协作状态"
        case .collabUnsupported:
            return "当前 Hub 基线暂不支持后台好友协作 API（已优雅降级）"
        case .collabPermissionDenied(let code, let message):
            let extra = [code, message].compactMap { $0 }.joined(separator: ": ")
            return extra.isEmpty
                ? "协作操作未获服务端授权（当前会话与凭据已保留）"
                : "协作操作未获服务端授权（当前会话与凭据已保留）：\(extra)"
        case .collabConflict(let code, let message):
            let extra = [code, message].compactMap { $0 }.joined(separator: ": ")
            return extra.isEmpty
                ? "协作状态已变更，请刷新后重试"
                : "协作状态冲突（\(extra)）"
        case .collabOwnershipRequired(let detail):
            return "当前账号仅具只读权限，无法修改他人协作主题：\(detail)"
        case .invalidAttachment(let reason):
            return "Invalid attachment: \(reason)"
        case .attachmentBudgetExceeded(let reason):
            return "Attachment queue budget exceeded: \(reason)"
        case .attachmentBlobMissing(let uploadKey):
            return "Local attachment payload missing for upload key \(uploadKey)"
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
        case .authRestricted(let descriptor):
            return "\(descriptor.title)：\(descriptor.message)"
        case .oauthCancelled:
            return "已取消外部 OAuth 登录"
        case .messageUnavailable:
            return "引用消息不可用或无访问权限"
        case .rateLimited(let retryAfterSeconds):
            if let seconds = retryAfterSeconds, seconds > 0 {
                return "请求过于频繁，请 \(seconds) 秒后重试"
            }
            return "请求过于频繁，请稍后重试"
        }
    }
}
