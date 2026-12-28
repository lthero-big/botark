import Foundation

// MARK: - RHEA-736 / RHEA-737 / RHEA-739 Contract Constants & Errors

public enum HubPermalinkConstants {
    public static let maxReferencesPerMessage = 5
    public static let maxResolveBatchSize = 20
    public static let maxAttachmentsPerReference = 10
    public static let maxPostLoginRedirectLength = 384
    public static let contextDefaultBefore = 25
    public static let contextDefaultAfter = 25
    public static let contextMaxWindow = 100
    public static let historyDefaultLimit = 50
    public static let historyMaxLimit = 100
    public static let highlightDurationMs = 1800
    public static let returnStackMaxDepth = 10

    public static let offlineTemporaryPrefixes: [String] = [
        "local_",
        "tmp_",
        "outbox_",
        "opt_",
        "pending_"
    ]

    /// Complete 27-key denylist frozen by `docs/architecture/rhea-736-test-vectors.json`.
    public static let forbiddenQueryKeys: Set<String> = [
        "token",
        "access_token",
        "accesstoken",
        "refresh_token",
        "refreshtoken",
        "bearer",
        "auth",
        "authorization",
        "cookie",
        "session",
        "session_id",
        "sig",
        "signature",
        "secret",
        "key",
        "api_key",
        "apikey",
        "password",
        "passwd",
        "text",
        "body",
        "content",
        "preview",
        "excerpt",
        "summary",
        "email",
        "phone"
    ]
}

public enum HubPermalinkError: Error, LocalizedError, Equatable, Sendable {
    case offlineMessageNotSynced
    case invalidOrigin(String)
    case invalidIdentifier(String)
    case forbiddenQueryParameter(String)
    case credentialLikeValueDetected
    case malformedPermalink(String)
    case referenceLimitExceeded(String)

    public var errorDescription: String? {
        switch self {
        case .offlineMessageNotSynced:
            return "消息尚未同步至 Hub，同步完成后可复制稳定链接"
        case .invalidOrigin(let detail):
            return "不受信任或非法的 Hub Origin：\(detail)"
        case .invalidIdentifier(let detail):
            return "非法的会话/消息/Hub 标识符：\(detail)"
        case .forbiddenQueryParameter(let key):
            return "稳定链接严禁携带参数 '\(key)'"
        case .credentialLikeValueDetected:
            return "检测到疑似凭据或敏感令牌形态，已拒绝生成或解析链接"
        case .malformedPermalink(let detail):
            return "消息稳定链接格式无效：\(detail)"
        case .referenceLimitExceeded(let detail):
            return "跨会话引用超出契约上限：\(detail)"
        }
    }
}

// MARK: - Shared Zero-Copy Cross-Conversation Reference & Context DTOs (RHEA-737 / RHEA-739)

public struct HubMessageReference: Codable, Equatable, Hashable, Sendable {
    public let sourceHubId: String
    public let sourceConversationId: String
    public let sourceMessageId: String
    public let sourceAttachmentIds: [String]?

    /// Stable per-reference lookup key for per-domain resolved cache deduplication.
    public var cacheKey: String {
        let atts = (sourceAttachmentIds ?? []).joined(separator: ",")
        return "\(sourceHubId)::\(sourceConversationId)::\(sourceMessageId)::\(atts)"
    }

    public init(
        sourceHubId: String,
        sourceConversationId: String,
        sourceMessageId: String,
        sourceAttachmentIds: [String]? = nil
    ) {
        self.sourceHubId = sourceHubId
        self.sourceConversationId = sourceConversationId
        self.sourceMessageId = sourceMessageId
        self.sourceAttachmentIds = sourceAttachmentIds
    }

    public func validate() throws {
        guard HubPermalinkCodec.isValidHubId(sourceHubId) else {
            throw HubPermalinkError.invalidIdentifier("sourceHubId")
        }
        guard HubPermalinkCodec.isValidEntityId(sourceConversationId) else {
            throw HubPermalinkError.invalidIdentifier("sourceConversationId")
        }
        guard HubPermalinkCodec.isValidEntityId(sourceMessageId) else {
            throw HubPermalinkError.invalidIdentifier("sourceMessageId")
        }
        if let attachmentIds = sourceAttachmentIds {
            guard attachmentIds.count <= HubPermalinkConstants.maxAttachmentsPerReference else {
                throw HubPermalinkError.referenceLimitExceeded(
                    "sourceAttachmentIds exceeds \(HubPermalinkConstants.maxAttachmentsPerReference)"
                )
            }
            for attId in attachmentIds {
                guard HubPermalinkCodec.isValidEntityId(attId) else {
                    throw HubPermalinkError.invalidIdentifier("sourceAttachmentId")
                }
            }
        }
    }
}

public struct HubResolvedReferenceAttachment: Codable, Equatable, Identifiable, Sendable {
    public var id: String { attachmentId }
    public let attachmentId: String
    public let name: String
    public let mimeType: String
    public let sniffedMimeType: String?
    public let sizeBytes: Int
    public let sha256: String?
    public let width: Int?
    public let height: Int?
    public let status: String
    public let fetchPath: String

    /// Verifies that the attachment uses an authenticated relative Hub path, never an anonymous public URL or query token.
    public var hasSafeFetchPath: Bool {
        fetchPath.hasPrefix("/api/hub/v1/conversations/")
            && fetchPath.contains("/attachments/")
            && !fetchPath.contains("://")
            && !fetchPath.contains("?")
            && !fetchPath.contains("#")
            && !fetchPath.contains("..")
    }

    public var isSupportedImage: Bool {
        HubProtocolConstants.allowedImageMimeTypes.contains(mimeType.lowercased())
    }

    public init(
        attachmentId: String,
        name: String,
        mimeType: String,
        sniffedMimeType: String? = nil,
        sizeBytes: Int,
        sha256: String? = nil,
        width: Int? = nil,
        height: Int? = nil,
        status: String = "bound",
        fetchPath: String
    ) {
        self.attachmentId = attachmentId
        self.name = name
        self.mimeType = mimeType
        self.sniffedMimeType = sniffedMimeType
        self.sizeBytes = sizeBytes
        self.sha256 = sha256
        self.width = width
        self.height = height
        self.status = status
        self.fetchPath = fetchPath
    }
}

public struct HubResolvedMessageReferencePreview: Codable, Equatable, Sendable {
    public let hubId: String
    public let conversationId: String
    public let conversationTitle: String
    public let conversationKind: String
    public let messageId: String
    public let seq: UInt64
    public let authorId: String
    public let authorKind: String
    public let authorDisplayName: String?
    public let createdAtMs: Int64
    public let textPreview: String
    public let hasMoreText: Bool
    public let permalink: String?
    public let attachments: [HubResolvedReferenceAttachment]

    public init(
        hubId: String,
        conversationId: String,
        conversationTitle: String,
        conversationKind: String,
        messageId: String,
        seq: UInt64,
        authorId: String,
        authorKind: String,
        authorDisplayName: String? = nil,
        createdAtMs: Int64,
        textPreview: String,
        hasMoreText: Bool,
        permalink: String? = nil,
        attachments: [HubResolvedReferenceAttachment] = []
    ) {
        self.hubId = hubId
        self.conversationId = conversationId
        self.conversationTitle = conversationTitle
        self.conversationKind = conversationKind
        self.messageId = messageId
        self.seq = seq
        self.authorId = authorId
        self.authorKind = authorKind
        self.authorDisplayName = authorDisplayName
        self.createdAtMs = createdAtMs
        self.textPreview = textPreview
        self.hasMoreText = hasMoreText
        self.permalink = permalink
        self.attachments = attachments
    }
}

/// Four-state discriminated union matching `POST /api/hub/v1/messages/references/resolve` (`rhea-736` §6.3).
/// Anti-enumeration invariant: `.unavailable` carries ZERO source metadata fields.
public enum HubResolvedMessageReferenceItem: Equatable, Sendable {
    case resolved(ref: HubMessageReference, preview: HubResolvedMessageReferencePreview)
    case deleted(ref: HubMessageReference, deletedAtMs: Int64?)
    case unavailable(ref: HubMessageReference, reasonCode: String)
    case crossHub(ref: HubMessageReference, reasonCode: String)

    public var reference: HubMessageReference {
        switch self {
        case .resolved(let ref, _),
             .deleted(let ref, _),
             .unavailable(let ref, _),
             .crossHub(let ref, _):
            return ref
        }
    }

    public var userFacingStatusCopy: String {
        switch self {
        case .resolved(_, let preview):
            return preview.textPreview
        case .deleted:
            return "原消息已删除，正文与附件已不可访问"
        case .unavailable:
            return "引用消息不可用或无访问权限"
        case .crossHub(let ref, _):
            return "来自其他 Hub（\(ref.sourceHubId)）的引用，请切换至对应已配对 Hub 查看"
        }
    }

    public static func decode(from data: Data) throws -> [HubResolvedMessageReferenceItem] {
        guard let root = try JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
              let results = root["results"] as? [Any]
        else {
            throw HubClientError.malformedResponse("Missing results array in references/resolve response")
        }
        return try decode(fromArray: results)
    }

    public static func decode(fromArray results: [Any]) throws -> [HubResolvedMessageReferenceItem] {
        return try results.map { rawItem in
            guard let obj = rawItem as? [String: Any],
                  let refObj = obj["ref"] as? [String: Any],
                  let sourceHubId = refObj["sourceHubId"] as? String,
                  let sourceConversationId = refObj["sourceConversationId"] as? String,
                  let sourceMessageId = refObj["sourceMessageId"] as? String,
                  let status = obj["status"] as? String
            else {
                throw HubClientError.malformedResponse("Malformed resolve result item")
            }
            let attIds = (refObj["sourceAttachmentIds"] as? [Any])?.compactMap { $0 as? String }
            let ref = HubMessageReference(
                sourceHubId: sourceHubId,
                sourceConversationId: sourceConversationId,
                sourceMessageId: sourceMessageId,
                sourceAttachmentIds: attIds
            )

            switch status {
            case "resolved":
                guard let previewObj = obj["preview"] else {
                    throw HubClientError.malformedResponse("Resolved reference missing preview")
                }
                let previewData = try JSONSerialization.data(withJSONObject: previewObj, options: [])
                let rawPreview = try JSONDecoder().decode(HubResolvedMessageReferencePreview.self, from: previewData)
                // Enforce NEG-18: never accept anonymous public URLs or credential-bearing attachment paths.
                let safeAttachments = rawPreview.attachments.filter(\.hasSafeFetchPath)
                let preview = HubResolvedMessageReferencePreview(
                    hubId: rawPreview.hubId,
                    conversationId: rawPreview.conversationId,
                    conversationTitle: rawPreview.conversationTitle,
                    conversationKind: rawPreview.conversationKind,
                    messageId: rawPreview.messageId,
                    seq: rawPreview.seq,
                    authorId: rawPreview.authorId,
                    authorKind: rawPreview.authorKind,
                    authorDisplayName: rawPreview.authorDisplayName,
                    createdAtMs: rawPreview.createdAtMs,
                    textPreview: rawPreview.textPreview,
                    hasMoreText: rawPreview.hasMoreText,
                    permalink: rawPreview.permalink,
                    attachments: safeAttachments
                )
                return .resolved(ref: ref, preview: preview)
            case "deleted":
                let deletedAt = (obj["deletedAtMs"] as? NSNumber)?.int64Value
                return .deleted(ref: ref, deletedAtMs: deletedAt)
            case "unavailable":
                let reason = (obj["reasonCode"] as? String) ?? "MESSAGE_UNAVAILABLE"
                return .unavailable(ref: ref, reasonCode: reason)
            case "cross_hub":
                let reason = (obj["reasonCode"] as? String) ?? "CROSS_HUB_UNRESOLVED"
                return .crossHub(ref: ref, reasonCode: reason)
            default:
                throw HubClientError.malformedResponse("Unsupported reference status '\(status)'")
            }
        }
    }
}

public struct HubMessageContextWindow: Codable, Equatable, Sendable {
    public let beforeRequested: Int
    public let afterRequested: Int
    public let firstSeq: UInt64?
    public let lastSeq: UInt64?
    public let hasBefore: Bool
    public let hasAfter: Bool
    public let beforeCursor: String?
    public let afterCursor: String?
    public let latestVisibleSeq: UInt64?

    public init(
        beforeRequested: Int,
        afterRequested: Int,
        firstSeq: UInt64?,
        lastSeq: UInt64?,
        hasBefore: Bool,
        hasAfter: Bool,
        beforeCursor: String?,
        afterCursor: String?,
        latestVisibleSeq: UInt64?
    ) {
        self.beforeRequested = beforeRequested
        self.afterRequested = afterRequested
        self.firstSeq = firstSeq
        self.lastSeq = lastSeq
        self.hasBefore = hasBefore
        self.hasAfter = hasAfter
        self.beforeCursor = beforeCursor
        self.afterCursor = afterCursor
        self.latestVisibleSeq = latestVisibleSeq
    }
}

public struct HubMessageContextResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let hubId: String
    public let conversationId: String
    public let conversationTitle: String?
    public let conversationKind: String?
    public let targetMessageId: String
    public let targetSeq: UInt64
    public let targetDeleted: Bool
    public let messages: [HubMessageRecord]
    public let window: HubMessageContextWindow

    public init(
        ok: Bool,
        hubId: String,
        conversationId: String,
        conversationTitle: String?,
        conversationKind: String?,
        targetMessageId: String,
        targetSeq: UInt64,
        targetDeleted: Bool,
        messages: [HubMessageRecord],
        window: HubMessageContextWindow
    ) {
        self.ok = ok
        self.hubId = hubId
        self.conversationId = conversationId
        self.conversationTitle = conversationTitle
        self.conversationKind = conversationKind
        self.targetMessageId = targetMessageId
        self.targetSeq = targetSeq
        self.targetDeleted = targetDeleted
        self.messages = messages
        self.window = window
    }
}

public struct HubMessagesPagination: Codable, Equatable, Sendable {
    public let limit: Int
    public let firstSeq: UInt64?
    public let lastSeq: UInt64?
    public let hasBefore: Bool
    public let hasAfter: Bool
    public let beforeCursor: String?
    public let afterCursor: String?
    public let latestVisibleSeq: UInt64?

    public init(
        limit: Int,
        firstSeq: UInt64?,
        lastSeq: UInt64?,
        hasBefore: Bool,
        hasAfter: Bool,
        beforeCursor: String?,
        afterCursor: String?,
        latestVisibleSeq: UInt64?
    ) {
        self.limit = limit
        self.firstSeq = firstSeq
        self.lastSeq = lastSeq
        self.hasBefore = hasBefore
        self.hasAfter = hasAfter
        self.beforeCursor = beforeCursor
        self.afterCursor = afterCursor
        self.latestVisibleSeq = latestVisibleSeq
    }
}

public struct HubMessagesPageResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let hubId: String
    public let conversationId: String
    public let messages: [HubMessageRecord]
    public let pagination: HubMessagesPagination

    public init(
        ok: Bool,
        hubId: String,
        conversationId: String,
        messages: [HubMessageRecord],
        pagination: HubMessagesPagination
    ) {
        self.ok = ok
        self.hubId = hubId
        self.conversationId = conversationId
        self.messages = messages
        self.pagination = pagination
    }
}

/// Cross-conversation / long-history return stack entry (capped at `HubPermalinkConstants.returnStackMaxDepth`).
public struct HubNavigationReturnEntry: Equatable, Identifiable, Sendable {
    public let id: String
    public let domainKey: String
    public let hubId: String
    public let conversationId: String
    public let conversationTitle: String?
    public let anchorMessageId: String?
    public let pushedAtMs: Int64

    public init(
        id: String = UUID().uuidString,
        domainKey: String,
        hubId: String,
        conversationId: String,
        conversationTitle: String? = nil,
        anchorMessageId: String? = nil,
        pushedAtMs: Int64
    ) {
        self.id = id
        self.domainKey = domainKey
        self.hubId = hubId
        self.conversationId = conversationId
        self.conversationTitle = conversationTitle
        self.anchorMessageId = anchorMessageId
        self.pushedAtMs = pushedAtMs
    }
}

/// Active windowed history state for a conversation opened via distant permalink or context jump.
public struct HubConversationWindowState: Equatable, Sendable {
    public let conversationId: String
    public let conversationTitle: String?
    public let targetMessageId: String
    public let targetDeleted: Bool
    public var firstSeq: UInt64?
    public var lastSeq: UInt64?
    public var hasBefore: Bool
    public var hasAfter: Bool
    public var latestVisibleSeq: UInt64?

    public init(
        conversationId: String,
        conversationTitle: String?,
        targetMessageId: String,
        targetDeleted: Bool,
        firstSeq: UInt64?,
        lastSeq: UInt64?,
        hasBefore: Bool,
        hasAfter: Bool,
        latestVisibleSeq: UInt64?
    ) {
        self.conversationId = conversationId
        self.conversationTitle = conversationTitle
        self.targetMessageId = targetMessageId
        self.targetDeleted = targetDeleted
        self.firstSeq = firstSeq
        self.lastSeq = lastSeq
        self.hasBefore = hasBefore
        self.hasAfter = hasAfter
        self.latestVisibleSeq = latestVisibleSeq
    }
}

// MARK: - Domain Match Result (Strict Cross-Hub Credential Isolation)

public enum HubPermalinkDomainMatch: Equatable, Sendable {
    case matched(HubDomainState)
    case ambiguous([HubDomainState])
    case unpairedHub(label: String)
}

public struct HubExtractedPermalink: Equatable, Identifiable, Sendable {
    public var id: String { rawURL }
    public let rawURL: String
    public let target: HubMessagePermalinkTarget

    public init(rawURL: String, target: HubMessagePermalinkTarget) {
        self.rawURL = rawURL
        self.target = target
    }
}

/// Pure Permalink Codec & Security Validator (`rhea-736` §4)
public enum HubPermalinkCodec {
    public static func isValidEntityId(_ raw: String) -> Bool {
        guard !raw.isEmpty, raw.count <= 128 else { return false }
        let lower = raw.lowercased()
        if raw.contains("..") || raw.contains("/") || raw.contains("\\")
            || lower.contains("%2f") || lower.contains("%5c")
        {
            return false
        }
        guard let first = raw.unicodeScalars.first, isAlphaNum(first) else { return false }
        return raw.unicodeScalars.allSatisfy { scalar in
            isAlphaNum(scalar) || scalar == "." || scalar == "_" || scalar == ":" || scalar == "-"
        }
    }

    public static func isValidHubId(_ raw: String) -> Bool {
        guard !raw.isEmpty, raw.count <= 64 else { return false }
        if raw.contains("..") { return false }
        guard let first = raw.unicodeScalars.first, isAlphaNum(first) else { return false }
        return raw.unicodeScalars.allSatisfy { scalar in
            isAlphaNum(scalar) || scalar == "." || scalar == "_" || scalar == "-"
        }
    }

    public static func isOfflineOrTemporaryMessageId(_ messageId: String) -> Bool {
        let lower = messageId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return HubPermalinkConstants.offlineTemporaryPrefixes.contains { lower.hasPrefix($0) }
    }

    public static func containsCredentialLikeValue(_ value: String) -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        if lower.hasPrefix("bearer ") || lower.contains("bearer%20") {
            return true
        }
        if trimmed.hasPrefix("sk-") || trimmed.hasPrefix("ghp_") || trimmed.hasPrefix("botark_")
            || trimmed.hasPrefix("hubinv_") || trimmed.hasPrefix("hubpair_")
        {
            return true
        }
        // JWT 3-segment form (`eyJ... . ... . ...`)
        if trimmed.hasPrefix("eyJ") && trimmed.split(separator: ".").count == 3 {
            return true
        }
        return false
    }

    /// Normalizes a server origin (`scheme://host[:port]`), removing default ports and trailing slash.
    /// Rejects non-loopback `http://`, embedded credentials, path, query, or fragment.
    public static func normalizeOrigin(_ raw: String, allowLoopbackHttp: Bool = false) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(), !host.isEmpty
        else {
            throw HubPermalinkError.invalidOrigin("Malformed origin")
        }
        if components.user != nil || components.password != nil {
            throw HubPermalinkError.invalidOrigin("Embedded userinfo is forbidden")
        }
        if components.query != nil || components.fragment != nil {
            throw HubPermalinkError.invalidOrigin("Origin must not include query or fragment")
        }
        let path = components.percentEncodedPath
        if !path.isEmpty && path != "/" {
            throw HubPermalinkError.invalidOrigin("Origin must not include a path")
        }

        switch scheme {
        case "https":
            break
        case "http":
            guard allowLoopbackHttp && HubTransportSecurity.isLoopbackHost(host) else {
                throw HubPermalinkError.invalidOrigin("Non-loopback origin must use https://")
            }
        default:
            throw HubPermalinkError.invalidOrigin("Unsupported scheme '\(scheme)'")
        }

        let formattedHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        if let port = components.port {
            let isDefault = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
            if !isDefault {
                return "\(scheme)://\(formattedHost):\(port)"
            }
        }
        return "\(scheme)://\(formattedHost)"
    }

    /// Generates an HTTPS Canonical Permalink (`https://<origin>/c/<convId>/m/<msgId>[?hub=<hubId>]`).
    /// Strictly refuses unsynced/offline temporary messages or missing persisted `seq > 0`.
    public static func buildCanonicalPermalink(
        origin: String,
        conversationId: String,
        messageId: String,
        hubId: String? = nil,
        isSynced: Bool = true,
        seq: UInt64? = 1,
        allowLoopbackHttp: Bool = false
    ) throws -> String {
        guard isSynced,
              let seq, seq > 0,
              !isOfflineOrTemporaryMessageId(messageId)
        else {
            throw HubPermalinkError.offlineMessageNotSynced
        }
        let normalizedOrigin = try normalizeOrigin(origin, allowLoopbackHttp: allowLoopbackHttp)
        guard isValidEntityId(conversationId) else {
            throw HubPermalinkError.invalidIdentifier("conversationId")
        }
        guard isValidEntityId(messageId) else {
            throw HubPermalinkError.invalidIdentifier("messageId")
        }
        if let hubId, !hubId.isEmpty {
            guard isValidHubId(hubId) else {
                throw HubPermalinkError.invalidIdentifier("hubId")
            }
            return "\(normalizedOrigin)/c/\(conversationId)/m/\(messageId)?hub=\(hubId)"
        }
        return "\(normalizedOrigin)/c/\(conversationId)/m/\(messageId)"
    }

    /// Parses and strictly validates an HTTPS (or explicit loopback HTTP) Canonical Permalink.
    public static func parseCanonicalPermalink(
        _ raw: String,
        allowLoopbackHttp: Bool = false
    ) throws -> HubMessagePermalinkTarget {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.unicodeScalars.contains(where: { $0.value <= 0x1F || $0.value == 0x7F }) {
            throw HubPermalinkError.malformedPermalink("Control characters are forbidden")
        }
        if trimmed.contains("\\") {
            throw HubPermalinkError.malformedPermalink("Backslashes are forbidden")
        }
        guard let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(), !host.isEmpty
        else {
            throw HubPermalinkError.malformedPermalink("Invalid URL")
        }
        if components.user != nil || components.password != nil {
            throw HubPermalinkError.invalidOrigin("Embedded credentials are forbidden")
        }
        if components.fragment != nil {
            throw HubPermalinkError.malformedPermalink("URL fragments are forbidden in canonical permalinks")
        }

        // Validate origin first.
        var originComponents = URLComponents()
        originComponents.scheme = scheme
        originComponents.host = host
        originComponents.port = components.port
        guard let rawOrigin = originComponents.string else {
            throw HubPermalinkError.invalidOrigin("Failed to serialize origin")
        }
        let normalizedOrigin = try normalizeOrigin(rawOrigin, allowLoopbackHttp: allowLoopbackHttp)

        // Check raw percent-encoded path for traversal or encoded slashes before splitting.
        let encodedPath = components.percentEncodedPath
        let lowerEncodedPath = encodedPath.lowercased()
        if lowerEncodedPath.contains("%2f") || lowerEncodedPath.contains("%5c")
            || lowerEncodedPath.contains("..")
        {
            throw HubPermalinkError.malformedPermalink("Path traversal is forbidden")
        }
        let segments = encodedPath.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard segments.count == 4, segments[0] == "c", segments[2] == "m" else {
            throw HubPermalinkError.malformedPermalink("Expected /c/<conversationId>/m/<messageId>")
        }
        let conversationId = segments[1]
        let messageId = segments[3]
        guard isValidEntityId(conversationId), isValidEntityId(messageId) else {
            throw HubPermalinkError.invalidIdentifier("conversationId or messageId")
        }

        var hubId: String?
        if let queryItems = components.queryItems {
            for item in queryItems {
                let lowerKey = item.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if HubPermalinkConstants.forbiddenQueryKeys.contains(lowerKey) {
                    throw HubPermalinkError.forbiddenQueryParameter(item.name)
                }
                if let val = item.value, containsCredentialLikeValue(val) {
                    throw HubPermalinkError.credentialLikeValueDetected
                }
                guard lowerKey == "hub" else {
                    throw HubPermalinkError.forbiddenQueryParameter(item.name)
                }
                guard hubId == nil, let val = item.value, isValidHubId(val) else {
                    throw HubPermalinkError.invalidIdentifier("hubId")
                }
                hubId = val
            }
        }

        return HubMessagePermalinkTarget(
            origin: normalizedOrigin,
            hubId: hubId,
            conversationId: conversationId,
            messageId: messageId,
            isNativeScheme: false
        )
    }

    /// Parses native `botark://c/<conversationId>/m/<messageId>[?hub=<hubId>&origin=<encodedOrigin>]`.
    public static func parseNativeSchemeURL(_ url: URL, allowLoopbackHttp: Bool = false) -> HubMessagePermalinkTarget? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme?.lowercased() == "botark",
              components.host?.lowercased() == "c",
              components.fragment == nil,
              components.user == nil,
              components.password == nil
        else {
            return nil
        }

        let encodedPath = components.percentEncodedPath
        let lowerEncodedPath = encodedPath.lowercased()
        if lowerEncodedPath.contains("%2f") || lowerEncodedPath.contains("%5c")
            || lowerEncodedPath.contains("..")
        {
            return nil
        }
        let segments = encodedPath.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard segments.count == 3, segments[1] == "m" else { return nil }
        let conversationId = segments[0]
        let messageId = segments[2]
        guard isValidEntityId(conversationId), isValidEntityId(messageId) else { return nil }

        var hubId: String?
        var origin: String?
        if let queryItems = components.queryItems {
            for item in queryItems {
                let lowerKey = item.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if HubPermalinkConstants.forbiddenQueryKeys.contains(lowerKey) {
                    return nil
                }
                if let val = item.value, containsCredentialLikeValue(val) {
                    return nil
                }
                switch lowerKey {
                case "hub":
                    guard hubId == nil, let val = item.value, isValidHubId(val) else { return nil }
                    hubId = val
                case "origin":
                    guard origin == nil,
                          let val = item.value,
                          let normalized = try? normalizeOrigin(val, allowLoopbackHttp: allowLoopbackHttp)
                    else {
                        return nil
                    }
                    origin = normalized
                default:
                    return nil
                }
            }
        }

        return HubMessagePermalinkTarget(
            origin: origin,
            hubId: hubId,
            conversationId: conversationId,
            messageId: messageId,
            isNativeScheme: true
        )
    }

    /// Resolves the canonical origin for a domain (server-controlled `publicOrigin` preferred, falling back
    /// to validated `endpointUrl` origin) and builds a canonical permalink, appending `?hub=<hubId>` when
    /// multiple distinct Hubs share the same origin.
    public static func buildPermalinkForDomain(
        _ domain: HubDomainState,
        conversationId: String,
        messageId: String,
        seq: UInt64?,
        isSynced: Bool = true,
        allDomains: [HubDomainState] = []
    ) throws -> String {
        let preferredOrigin = domain.serverInfo?.publicOrigin
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : $0 }
            ?? domain.profile.endpointUrl

        let normalizedOrigin = try normalizeOrigin(
            preferredOrigin,
            allowLoopbackHttp: domain.profile.allowLoopbackHttp
        )

        let distinctHubIdsSharingOrigin = Set(
            allDomains.compactMap { candidate -> String? in
                let raw = candidate.serverInfo?.publicOrigin
                    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .flatMap { $0.isEmpty ? nil : $0 }
                    ?? candidate.profile.endpointUrl
                guard let candidateOrigin = try? normalizeOrigin(
                    raw,
                    allowLoopbackHttp: candidate.profile.allowLoopbackHttp
                ), candidateOrigin == normalizedOrigin else {
                    return nil
                }
                return candidate.profile.hubId
            }
        )
        let disambiguateHubId: String? = distinctHubIdsSharingOrigin.count > 1 ? domain.profile.hubId : nil

        return try buildCanonicalPermalink(
            origin: normalizedOrigin,
            conversationId: conversationId,
            messageId: messageId,
            hubId: disambiguateHubId,
            isSynced: isSynced,
            seq: seq,
            allowLoopbackHttp: domain.profile.allowLoopbackHttp
        )
    }

    /// Safely extracts validated canonical HTTPS or `botark://c/...` permalinks embedded in message text.
    /// Rejects malformed URLs, forbidden query keys, fragments, and credential-like values silently.
    public static func extractPermalinks(
        from text: String,
        allowLoopbackHttp: Bool = false
    ) -> [HubExtractedPermalink] {
        guard text.contains("/c/") || text.contains("botark://c/") else { return [] }
        let tokens = text.split { ch in
            ch.isWhitespace || ch == "(" || ch == ")" || ch == "[" || ch == "]" || ch == "<" || ch == ">" || ch == "\"" || ch == "'"
        }
        var seen = Set<String>()
        var results: [HubExtractedPermalink] = []
        for rawToken in tokens {
            let candidate = String(rawToken).trimmingCharacters(in: CharacterSet(charactersIn: ".,;!?"))
            guard candidate.hasPrefix("https://") || candidate.hasPrefix("botark://c/") || (allowLoopbackHttp && candidate.hasPrefix("http://")) else {
                continue
            }
            guard seen.insert(candidate).inserted else { continue }
            if candidate.hasPrefix("botark://c/"),
               let url = URL(string: candidate),
               let parsed = parseNativeSchemeURL(url, allowLoopbackHttp: allowLoopbackHttp)
            {
                results.append(HubExtractedPermalink(rawURL: candidate, target: parsed))
            } else if let parsed = try? parseCanonicalPermalink(candidate, allowLoopbackHttp: allowLoopbackHttp) {
                results.append(HubExtractedPermalink(rawURL: candidate, target: parsed))
            }
        }
        return results
    }

    /// Hard whitelist Open Redirect defense matching `docs/architecture/rhea-736-message-permalink-and-cross-ref-contract.md` §4.6.
    public static func sanitizePostLoginRedirect(_ raw: String?) -> String {
        guard let raw, !raw.isEmpty, raw.count <= HubPermalinkConstants.maxPostLoginRedirectLength else {
            return "/"
        }
        let decoded = raw.removingPercentEncoding ?? raw
        for candidate in [raw, decoded] {
            if candidate.unicodeScalars.contains(where: { $0.value <= 0x1F || $0.value == 0x7F }) {
                return "/"
            }
            let lower = candidate.lowercased()
            if candidate.contains("\\")
                || candidate.hasPrefix("//")
                || candidate.contains("@")
                || candidate.contains("..")
                || candidate.contains("/.")
                || lower.contains("http:")
                || lower.contains("https:")
                || lower.contains("javascript:")
                || lower.contains("data:")
                || lower.contains("vbscript:")
            {
                return "/"
            }
        }

        if raw == "/" {
            return "/"
        }

        let parts = raw.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let pathPart = String(parts[0])
        let queryPart = parts.count == 2 ? String(parts[1]) : nil

        let segments = pathPart.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        // Expected: ["", "c", "<convId>", "m", "<msgId>"]
        guard segments.count == 5,
              segments[0].isEmpty,
              segments[1] == "c",
              segments[3] == "m",
              isValidEntityId(segments[2]),
              isValidEntityId(segments[4])
        else {
            return "/"
        }

        if let queryPart {
            guard queryPart.hasPrefix("hub=") else { return "/" }
            let hubId = String(queryPart.dropFirst(4))
            guard isValidHubId(hubId) else { return "/" }
            return "/c/\(segments[2])/m/\(segments[4])?hub=\(hubId)"
        }
        return "/c/\(segments[2])/m/\(segments[4])"
    }

    /// Matches a parsed permalink against local paired domains strictly by `(hubId, origin)` or `origin`.
    /// Security invariant: NEVER leaks credentials across Hubs and NEVER auto-probes multiple Hubs.
    public static func matchDomain(
        for target: HubMessagePermalinkTarget,
        among domains: [HubDomainState]
    ) -> HubPermalinkDomainMatch {
        func normalizedDomainOrigin(_ domain: HubDomainState) -> String? {
            if let publicOrigin = domain.serverInfo?.publicOrigin,
               let normalized = try? normalizeOrigin(publicOrigin, allowLoopbackHttp: domain.profile.allowLoopbackHttp)
            {
                return normalized
            }
            return try? normalizeOrigin(domain.profile.endpointUrl, allowLoopbackHttp: domain.profile.allowLoopbackHttp)
        }

        let matches: [HubDomainState]
        if let hubId = target.hubId, !hubId.isEmpty {
            matches = domains.filter { domain in
                guard domain.profile.hubId == hubId else { return false }
                if let targetOrigin = target.origin {
                    return normalizedDomainOrigin(domain) == targetOrigin
                }
                return true
            }
        } else if let targetOrigin = target.origin {
            matches = domains.filter { domain in
                normalizedDomainOrigin(domain) == targetOrigin
            }
        } else {
            matches = []
        }

        if matches.count == 1 {
            return .matched(matches[0])
        }
        if matches.count > 1 {
            return .ambiguous(matches)
        }
        let label = target.hubId ?? target.origin ?? "unknown-hub"
        return .unpairedHub(label: label)
    }

    private static func isAlphaNum(_ scalar: UnicodeScalar) -> Bool {
        (scalar.value >= 0x30 && scalar.value <= 0x39)
            || (scalar.value >= 0x41 && scalar.value <= 0x5A)
            || (scalar.value >= 0x61 && scalar.value <= 0x7A)
    }
}
