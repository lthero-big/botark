import Foundation

/// Serialized Rust Hub v1 HTTP client scoped strictly to a single `(hubId, accountId)` domain.
///
/// Guarantees:
/// - Never reads or mutates legacy `DesktopBridgeClient` or other Hub domains.
/// - Enforces HTTPS (or explicit loopback HTTP) before every request.
/// - Calibrates clock offset per-Hub from `/api/hub/v1/health` within ±60s.
/// - Differentiates normal 401/4401 (keep grant + refresh once), refresh 401/4401 or `device_revoked`
///   (clear current domain only), and 403/4403 (clear revoked room only).
/// - Separates client idempotency key from Rust server `rev_<uuid>` on `/workspace/membership`
///   and fails closed (clears cross-account auth, preserves session grant) on any mismatch.
public actor HubApiClient {
    public private(set) var state: HubDomainState
    public private(set) var lastNodeNotice: String?

    private let store: HubDomainStore
    private let session: URLSession
    private let clientVersion: String
    private let nowMs: @Sendable () -> Int64
    private let baseURL: URL
    private var clockOffsetMs: Int64?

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
            serverTimeMs: serverTimeMs
        )

        var next = state
        next.serverInfo = info
        next.blocked = false
        next.blockReason = nil
        try persist(next)
        return info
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

    // MARK: - 4. Conversations, Snapshots & Offline Idempotent Queue

    @discardableResult
    public func fetchConversationPreviews() async throws -> [HubConversationPreview] {
        _ = try await probe()
        if state.blocked {
            throw HubClientError.hubBlocked(state.blockReason ?? "Incompatible Hub")
        }
        let response = try await authorizedRequest(
            path: "conversations/previews",
            method: "GET",
            queryItems: [],
            body: nil,
            idempotencyKey: nil,
            scopedConversationId: nil
        )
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
        next.cachedAtMs = currentMs
        try persist(next)
        return parsed
    }

    @discardableResult
    public func fetchConversationSnapshot(conversationId: String) async throws -> HubConversationSnapshot {
        guard HubProfile.isValidConversationId(conversationId) else {
            throw HubClientError.roomNotFound(conversationId)
        }
        let response = try await authorizedRequest(
            path: "conversations/\(conversationId)/snapshot",
            method: "GET",
            queryItems: [],
            body: nil,
            idempotencyKey: nil,
            scopedConversationId: conversationId
        )
        try checkResponseOwnership(response, expectedConversationId: conversationId)

        var resolvedTitle = response["title"] as? String
        if let rawConversation = response["conversation"] {
            guard let convObj = rawConversation as? [String: Any],
                  let nestedConvId = convObj["conversationId"] as? String,
                  nestedConvId == conversationId
            else {
                throw HubClientError.malformedResponse("Snapshot conversation.conversationId mismatch")
            }
            try checkResponseOwnership(convObj, expectedConversationId: conversationId)
            if let nestedTitle = convObj["title"] as? String {
                resolvedTitle = nestedTitle
            }
        }

        guard let rawMessages = response["messages"] as? [Any] else {
            throw HubClientError.malformedResponse("Missing messages array in snapshot")
        }

        var messages: [HubMessageRecord] = []
        messages.reserveCapacity(rawMessages.count)
        for item in rawMessages {
            guard let obj = item as? [String: Any],
                  let msgId = obj["messageId"] as? String, !msgId.isEmpty,
                  let msgConvId = obj["conversationId"] as? String, msgConvId == conversationId,
                  let authorId = obj["authorId"] as? String, !authorId.isEmpty,
                  let text = obj["text"] as? String, text.count <= 1_000_000
            else {
                throw HubClientError.malformedResponse("Invalid message in snapshot")
            }
            let mentions = parseMentions(obj["mentions"])
            let authorName = (obj["authorDisplayName"] as? String) ?? (obj["authorName"] as? String)
            let authorRole = (obj["authorKind"] as? String) ?? (obj["role"] as? String)
            messages.append(
                HubMessageRecord(
                    messageId: msgId,
                    conversationId: msgConvId,
                    authorId: authorId,
                    authorName: authorName,
                    role: authorRole,
                    text: text,
                    createdAtMs: int64Value(obj["createdAtMs"]),
                    replyToMessageId: obj["replyToMessageId"] as? String,
                    mentions: mentions
                )
            )
        }

        let snapshot = HubConversationSnapshot(
            conversationId: conversationId,
            title: resolvedTitle,
            resumeCursor: response["resumeCursor"] as? String,
            messages: messages,
            cachedAtMs: nowMs()
        )
        var next = state
        next.snapshots[conversationId] = snapshot
        try persist(next)
        return snapshot
    }

    /// Enqueues an outbound message with idempotent `clientMessageId` deduplication and four-tuple `mentions`.
    @discardableResult
    public func enqueueMessage(
        conversationId: String,
        text: String,
        clientMessageId: String? = nil,
        mentions: [HubBotRoute] = [],
        replyToMessageId: String? = nil
    ) throws -> HubPendingMessage {
        guard state.grant != nil else { throw HubClientError.notAuthenticated }
        guard !state.blocked else { throw HubClientError.hubBlocked(state.blockReason ?? "Blocked") }
        guard HubProfile.isValidConversationId(conversationId) else {
            throw HubClientError.roomNotFound(conversationId)
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, text.count <= HubProtocolConstants.maxMessageLength else {
            throw HubClientError.malformedResponse("Message text must be 1...\(HubProtocolConstants.maxMessageLength) chars")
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

        let resolvedId = (clientMessageId?.trimmingCharacters(in: .whitespacesAndNewlines))
            .flatMap { $0.isEmpty ? nil : $0 } ?? UUID().uuidString

        // Idempotent deduplication by clientMessageId inside this domain's queue.
        if let existing = state.queue.first(where: { $0.clientMessageId == resolvedId }) {
            return existing
        }

        let pending = HubPendingMessage(
            clientMessageId: resolvedId,
            conversationId: conversationId,
            text: text,
            mentions: dedupedMentions,
            replyToMessageId: replyToMessageId,
            createdAtMs: nowMs()
        )
        var next = state
        next.queue.append(pending)
        try persist(next)
        lastNodeNotice = nil
        return pending
    }

    /// Flushes queued messages for this `(hubId, accountId)` domain using `Idempotency-Key`.
    @discardableResult
    public func flushPendingQueue() async throws -> [HubSendOutcome] {
        guard state.grant != nil else { throw HubClientError.notAuthenticated }
        var outcomes: [HubSendOutcome] = []
        let snapshotQueue = state.queue

        for item in snapshotQueue {
            guard HubProfile.isValidConversationId(item.conversationId) else {
                invalidateRevokedRoom(item.conversationId)
                continue
            }
            var body: [String: Any] = [
                "messageId": item.clientMessageId,
                "text": item.text
            ]
            if let replyId = item.replyToMessageId, !replyId.isEmpty {
                body["replyToMessageId"] = replyId
            }
            if !item.mentions.isEmpty {
                body["mentions"] = item.mentions.map { route in
                    [
                        "hubId": route.hubId,
                        "providerId": route.providerId,
                        "accountId": route.accountId,
                        "botId": route.botId
                    ]
                }
            }

            do {
                let response = try await authorizedRequest(
                    path: "conversations/\(item.conversationId)/messages",
                    method: "POST",
                    queryItems: [],
                    body: body,
                    idempotencyKey: item.clientMessageId,
                    scopedConversationId: item.conversationId
                )
                let dataObj = response["data"] as? [String: Any]
                let serverMsgId = (dataObj?["messageId"] as? String) ?? (response["messageId"] as? String)
                let deduplicated = (response["deduplicated"] as? Bool) ?? false
                let receipts = parseRoutingReceipts(response["routingReceipts"])
                let nodeQueueable = receipts.contains { $0.deliveryStatus == "node_offline_queueable" }
                if nodeQueueable {
                    lastNodeNotice = "\(HubProtocolConstants.nodeOfflineNotice) 群消息已提交，本地任务可排队，请勿重复发送。"
                }
                removeQueuedMessage(clientMessageId: item.clientMessageId)
                outcomes.append(
                    HubSendOutcome(
                        clientMessageId: item.clientMessageId,
                        serverMessageId: serverMsgId,
                        deduplicated: deduplicated,
                        nodeOfflineQueueable: nodeQueueable,
                        routingReceipts: receipts
                    )
                )
            } catch HubClientError.nodeOffline(let queueable) {
                lastNodeNotice = queueable
                    ? "\(HubProtocolConstants.nodeOfflineNotice) 消息仍保留在本地待发队列。"
                    : HubProtocolConstants.nodeOfflineNotice
                if !queueable {
                    removeQueuedMessage(clientMessageId: item.clientMessageId)
                }
            } catch HubClientError.membershipRevoked {
                // `authorizedRequest` already cleared ONLY this room; continue flushing unrelated rooms.
                continue
            }
        }
        return outcomes
    }

    // MARK: - 5. WebSocket Ticket & Revocation Handling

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
    public func handleWebSocketSignal(_ signal: HubWsSignal, subscribedConversationId: String?) {
        switch signal {
        case .deviceRevoked:
            invalidateCurrentDomainCredentials()
        case .membershipRevoked:
            if let convId = subscribedConversationId {
                invalidateRevokedRoom(convId)
            }
        case .configRefreshRequired(_, _, let seq):
            if let seq, seq > state.lastConfigSeq {
                var next = state
                next.lastConfigSeq = seq
                try? persist(next)
            }
        case .ready(_, _, _, let seq):
            if let seq, seq > state.lastConfigSeq {
                var next = state
                next.lastConfigSeq = seq
                try? persist(next)
            }
        case .pong, .pingReceived, .roomEvent, .ignored, .disconnected:
            break
        }
    }

    public func invalidateCurrentDomainCredentials() {
        lastNodeNotice = nil
        store.clearCredentials(hubId: state.profile.hubId, accountId: state.profile.accountId)
        if let reloaded = store.loadDomain(hubId: state.profile.hubId, accountId: state.profile.accountId) {
            state = reloaded
        } else {
            var cleanProfile = state.profile
            cleanProfile.revision = ""
            state = HubDomainState(profile: cleanProfile)
        }
    }

    public func invalidateRevokedRoom(_ conversationId: String) {
        var next = state
        next.previews.removeAll { $0.conversationId == conversationId }
        next.snapshots.removeValue(forKey: conversationId)
        next.queue.removeAll { $0.conversationId == conversationId }
        try? persist(next)
    }

    // MARK: - Internal Transport & Grant Validation

    private func authorizedRequest(
        path: String,
        method: String,
        queryItems: [URLQueryItem],
        body: [String: Any]?,
        idempotencyKey: String?,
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
                scopedConversationId: scopedConversationId
            )
        } catch HubClientError.unauthorized {
            // Normal 401 / 4401: preserve credentials and perform ONE refresh rotation before retrying.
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
        request.httpMethod = method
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
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue(String(currentServerNowMs()), forHTTPHeaderField: "X-Hub-Timestamp")
            request.setValue(UUID().uuidString, forHTTPHeaderField: "X-Hub-Nonce")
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
        let code = (parsed?["code"] as? String)
        let lowerCode = code?.lowercased()
        let message = parsed?["message"] as? String ?? parsed?["error"] as? String

        // Explicit device/credential revocation always clears ONLY current (hubId, accountId) domain.
        if lowerCode == "device_revoked" || lowerCode == "credential_revoked" {
            if state.grant != nil {
                invalidateCurrentDomainCredentials()
            }
            throw HubClientError.deviceRevoked(code: code ?? "device_revoked")
        }

        // 401 / 4401 handling differs strictly by endpoint.
        if http.statusCode == 401 || http.statusCode == 4401 {
            if isPairingEndpoint {
                throw HubClientError.invalidPairing
            }
            if isRefreshEndpoint {
                invalidateCurrentDomainCredentials()
                throw HubClientError.deviceRevoked(code: code ?? "refresh_unauthorized")
            }
            throw HubClientError.unauthorized
        }

        // 403 / 4403 or membership revocation clears ONLY the revoked room, preserving grant & other hubs.
        if http.statusCode == 403 || http.statusCode == 4403
            || lowerCode == "forbidden" || lowerCode == "membership_revoked"
        {
            if let convId = scopedConversationId {
                invalidateRevokedRoom(convId)
                throw HubClientError.membershipRevoked(conversationId: convId)
            }
            throw HubClientError.httpRejected(status: http.statusCode, code: code, message: message)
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
        try persist(next)
        return grant
    }

    private func checkResponseOwnership(
        _ object: [String: Any],
        expectedConversationId: String? = nil
    ) throws {
        if let hubId = object["hubId"] as? String, hubId != state.profile.hubId {
            throw HubClientError.hubIdentityMismatch(expected: state.profile.hubId, actual: hubId)
        }
        if let accountId = object["accountId"] as? String, accountId != state.profile.accountId {
            throw HubClientError.malformedResponse("Response accountId mismatch")
        }
        if let expectedConv = expectedConversationId,
           let convId = object["conversationId"] as? String,
           convId != expectedConv
        {
            throw HubClientError.malformedResponse("Response conversationId mismatch")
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
}
