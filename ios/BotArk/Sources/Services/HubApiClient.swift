import Foundation

/// Serialized Rust Hub v1 HTTP client scoped strictly to a single `(hubId, accountId)` domain.
///
/// Guarantees:
/// - Never reads or mutates legacy `DesktopBridgeClient` or other Hub domains.
/// - Enforces HTTPS (or explicit loopback HTTP) before every request.
/// - Calibrates clock offset per-Hub from `/api/hub/v1/health` within ±60s.
/// - Differentiates normal 401/4401 (keep grant + refresh once), refresh 401/4401 or `device_revoked`
///   (clear current domain only), room 403/4403 (clear revoked room only), and attachment 403
///   (graceful degradation preserving grant and room cache).
/// - Keeps large binary attachment payloads in protected per-domain blob storage, never in Keychain.
/// - Supports incremental config (`afterConfigSeq`) and conversation (`afterCursor`) delta catch-up
///   with automatic fallback to authorized previews/snapshots.
public actor HubApiClient {
    public private(set) var state: HubDomainState
    public private(set) var lastNodeNotice: String?

    private let store: HubDomainStore
    private let session: URLSession
    private let clientVersion: String
    private let nowMs: @Sendable () -> Int64
    private let baseURL: URL
    private var clockOffsetMs: Int64?

    private enum DeltaFallbackTrigger: Error {
        case requiresSnapshot(String)
    }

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
            isAttachmentEndpoint: false,
            maxResponseBytes: HubProtocolConstants.maxPayloadBytes,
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
            isAttachmentEndpoint: false,
            maxResponseBytes: HubProtocolConstants.maxPayloadBytes,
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
            isAttachmentEndpoint: false,
            maxResponseBytes: HubProtocolConstants.maxPayloadBytes,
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

    // MARK: - 4. Config Events Catch-up (`afterConfigSeq`) & Authorized Previews

    /// Paginates `GET /api/hub/v1/config/events?afterConfigSeq=<N>&limit=<L>` (never generic `afterSeq`),
    /// then refreshes the authoritative `GET /api/hub/v1/conversations/previews` list.
    ///
    /// Invariants:
    /// - `lastConfigSeq` is committed ONLY after `conversations/previews` succeeds.
    /// - Falls back safely to full `fetchConversationPreviews()` on `requiresFullRefresh == true` or non-auth delta failure.
    /// - NEVER flushes the pending outbox queue and NEVER overwrites confirmed state with unauthenticated/incomplete frames.
    @discardableResult
    public func pullConfigEventsAndRefreshPreviews() async throws -> [HubConversationPreview] {
        let info = try await probe()
        if state.blocked {
            throw HubClientError.hubBlocked(state.blockReason ?? "Incompatible Hub")
        }

        var candidateConfigSeq = state.lastConfigSeq
        if info.runtime == "rust" || info.runtime == nil {
            do {
                candidateConfigSeq = try await pullConfigEventPages()
            } catch {
                if isFatalTransportOrAuthError(error) {
                    throw error
                }
                // Non-auth config/events failure falls back safely to full preview refresh, keeping old lastConfigSeq.
                candidateConfigSeq = state.lastConfigSeq
            }
        }

        return try await fetchConversationPreviewsInternal(
            skipProbe: true,
            commitConfigSeq: candidateConfigSeq
        )
    }

    private func pullConfigEventPages() async throws -> UInt64 {
        var after = state.lastConfigSeq
        for _ in 0..<HubProtocolConstants.maxConfigEventPages {
            try Task.checkCancellation()
            let query = [
                URLQueryItem(name: "afterConfigSeq", value: String(after)),
                URLQueryItem(name: "limit", value: String(HubProtocolConstants.configEventsPageLimit))
            ]
            let page = try await authorizedRequest(
                path: "config/events",
                method: "GET",
                queryItems: query,
                body: nil,
                idempotencyKey: nil,
                scopedConversationId: nil
            )
            try checkResponseOwnership(page)
            guard (page["ok"] as? Bool) == true,
                  let latest = uint64Value(page["latestConfigSeq"]),
                  latest >= after,
                  let requiresFullRefresh = page["requiresFullRefresh"] as? Bool,
                  let hasMore = page["hasMore"] as? Bool,
                  let events = page["events"] as? [Any]
            else {
                throw HubClientError.malformedResponse("Malformed config/events response")
            }

            if requiresFullRefresh {
                return latest
            }

            for item in events {
                guard let eventObj = item as? [String: Any] else {
                    throw HubClientError.malformedResponse("Config event entry is not an object")
                }
                try checkResponseOwnership(eventObj)
                guard let seq = uint64Value(eventObj["visibleSeq"]),
                      seq > after,
                      seq <= latest
                else {
                    throw HubClientError.malformedResponse("Non-monotonic visibleSeq in config/events")
                }
                let typeA = eventObj["type"] as? String
                let typeB = eventObj["eventType"] as? String
                if let typeA, let typeB, typeA != typeB {
                    throw HubClientError.malformedResponse("Conflicting event type fields in config/events")
                }
                guard let eventType = typeA ?? typeB, !eventType.isEmpty,
                      eventObj["payload"] is [String: Any]
                else {
                    throw HubClientError.malformedResponse("Missing event type or payload in config/events")
                }
                after = seq
            }

            if !hasMore {
                return latest
            }
            guard !events.isEmpty else {
                throw HubClientError.malformedResponse("Empty config/events page with hasMore == true")
            }
        }
        throw HubClientError.malformedResponse("Exceeded max config/events pages (\(HubProtocolConstants.maxConfigEventPages))")
    }

    @discardableResult
    public func fetchConversationPreviews() async throws -> [HubConversationPreview] {
        try await fetchConversationPreviewsInternal(skipProbe: false, commitConfigSeq: nil)
    }

    private func fetchConversationPreviewsInternal(
        skipProbe: Bool,
        commitConfigSeq: UInt64?
    ) async throws -> [HubConversationPreview] {
        if !skipProbe {
            _ = try await probe()
        }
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
        next.lastReadMessageId = state.lastReadMessageId.filter { seenIds.contains($0.key) }
        next.lastReadSeqByConversation = state.lastReadSeqByConversation.filter { seenIds.contains($0.key) }
        next.readAnchors = state.readAnchors.filter { seenIds.contains($0.key) }
        if let commitConfigSeq, commitConfigSeq > next.lastConfigSeq {
            next.lastConfigSeq = commitConfigSeq
        }
        next.cachedAtMs = currentMs
        try persist(next)
        return parsed
    }

    // MARK: - 5. Conversation Delta Sync (`afterCursor`) & Snapshot Fallback

    /// Syncs a conversation using incremental `GET conversations/{id}/events?afterCursor=<cursor>`
    /// when a valid cached snapshot and cursor exist, automatically falling back to `/snapshot`
    /// on `requiresSnapshot == true`, cursor gap/stagnation, missing edit/delete target,
    /// non-monotonic edit version, or malformed delta responses.
    @discardableResult
    public func syncConversation(conversationId: String) async throws -> HubConversationSnapshot {
        guard HubProfile.isValidConversationId(conversationId) else {
            throw HubClientError.roomNotFound(conversationId)
        }

        if let cached = state.snapshots[conversationId] {
            // Re-validate cached cross-account group policy BEFORE trusting cached state or issuing delta pull.
            try validateCachedSnapshotPolicy(cached)

            if let cursor = cached.resumeCursor, !cursor.isEmpty {
                do {
                    return try await pullConversationEvents(conversationId: conversationId, base: cached)
                } catch {
                    if isFatalTransportOrAuthError(error) {
                        throw error
                    }
                    // Delta gap, requiresSnapshot, missing target, non-monotonic version, or malformed page -> snapshot rebuild.
                    return try await fetchConversationSnapshot(conversationId: conversationId)
                }
            }
        }

        return try await fetchConversationSnapshot(conversationId: conversationId)
    }

    private func pullConversationEvents(
        conversationId: String,
        base: HubConversationSnapshot
    ) async throws -> HubConversationSnapshot {
        var view = base

        for _ in 0..<HubProtocolConstants.maxConversationEventPages {
            try Task.checkCancellation()
            guard let cursor = view.resumeCursor, !cursor.isEmpty else {
                throw DeltaFallbackTrigger.requiresSnapshot("Missing resumeCursor")
            }

            let query = [URLQueryItem(name: "afterCursor", value: cursor)]
            let page = try await authorizedRequest(
                path: "conversations/\(conversationId)/events",
                method: "GET",
                queryItems: query,
                body: nil,
                idempotencyKey: nil,
                scopedConversationId: conversationId
            )

            try checkResponseOwnership(page, expectedConversationId: conversationId)
            guard (page["ok"] as? Bool) == true,
                  let requiresSnapshot = page["requiresSnapshot"] as? Bool,
                  let hasMore = page["hasMore"] as? Bool,
                  let nextCursor = page["opaqueCursor"] as? String, !nextCursor.isEmpty,
                  let rawEvents = page["events"] as? [Any]
            else {
                throw DeltaFallbackTrigger.requiresSnapshot("Malformed events page")
            }

            if requiresSnapshot {
                throw DeltaFallbackTrigger.requiresSnapshot("Server signaled requiresSnapshot == true")
            }

            view = try mergeConversationEventsPage(
                conversationId: conversationId,
                base: view,
                nextCursor: nextCursor,
                rawEvents: rawEvents
            )

            if !hasMore {
                var next = state
                next.snapshots[conversationId] = view
                try persist(next)
                return view
            }

            guard nextCursor != cursor, !rawEvents.isEmpty else {
                throw DeltaFallbackTrigger.requiresSnapshot("Stagnant cursor or empty events with hasMore == true")
            }
        }

        throw DeltaFallbackTrigger.requiresSnapshot("Exceeded max delta pages (\(HubProtocolConstants.maxConversationEventPages))")
    }

    private func mergeConversationEventsPage(
        conversationId: String,
        base: HubConversationSnapshot,
        nextCursor: String,
        rawEvents: [Any]
    ) throws -> HubConversationSnapshot {
        var messages = base.messages
        var indexById: [String: Int] = [:]
        indexById.reserveCapacity(messages.count + rawEvents.count)
        for (idx, msg) in messages.enumerated() {
            indexById[msg.messageId] = idx
        }

        var visiblePosition = base.visiblePosition

        for item in rawEvents {
            guard let eventObj = item as? [String: Any] else {
                throw DeltaFallbackTrigger.requiresSnapshot("Event entry is not an object")
            }
            try checkResponseOwnership(eventObj, expectedConversationId: conversationId)
            guard let eventConvId = eventObj["conversationId"] as? String, eventConvId == conversationId else {
                throw DeltaFallbackTrigger.requiresSnapshot("Event conversationId mismatch")
            }
            guard let visibleSeq = int64Value(eventObj["visibleSeq"]),
                  visibleSeq > 0,
                  (visiblePosition == nil || visibleSeq == visiblePosition! + 1)
            else {
                throw DeltaFallbackTrigger.requiresSnapshot("Non-contiguous visibleSeq gap")
            }
            visiblePosition = visibleSeq

            guard let payload = eventObj["payload"] as? [String: Any] else {
                throw DeltaFallbackTrigger.requiresSnapshot("Missing event payload")
            }
            try checkResponseOwnership(payload)
            if let payloadConvId = payload["conversationId"] as? String, payloadConvId != conversationId {
                throw DeltaFallbackTrigger.requiresSnapshot("Payload conversationId mismatch")
            }

            let typeA = eventObj["type"] as? String
            let typeB = eventObj["eventType"] as? String
            if let typeA, let typeB, typeA != typeB {
                throw DeltaFallbackTrigger.requiresSnapshot("Conflicting event type fields")
            }
            guard let eventType = typeA ?? typeB, !eventType.isEmpty else {
                throw DeltaFallbackTrigger.requiresSnapshot("Missing event type")
            }

            switch eventType {
            case "message.created":
                guard let msgId = payload["messageId"] as? String, !msgId.isEmpty,
                      let authorId = payload["authorId"] as? String, !authorId.isEmpty,
                      let text = payload["text"] as? String, text.count <= 1_000_000
                else {
                    throw DeltaFallbackTrigger.requiresSnapshot("Malformed message.created payload")
                }
                let payloadCreatedAt = int64Value(payload["createdAtMs"])
                let eventOccurredAt = int64Value(eventObj["occurredAtMs"])
                let incoming = HubMessageRecord(
                    messageId: msgId,
                    conversationId: conversationId,
                    authorId: authorId,
                    authorName: (payload["authorDisplayName"] as? String) ?? (payload["authorName"] as? String),
                    role: (payload["authorKind"] as? String) ?? (payload["role"] as? String),
                    text: text,
                    createdAtMs: payloadCreatedAt ?? eventOccurredAt,
                    replyToMessageId: payload["replyToMessageId"] as? String,
                    mentions: parseMentions(payload["mentions"]),
                    // Projected events carry visibleSeq, never canonical message seq.
                    seq: nil,
                    version: intValue(payload["version"]) ?? 1,
                    isDeleted: false,
                    deletedBy: nil,
                    attachments: parseAttachmentSummaries(payload["attachments"], fallbackConversationId: conversationId)
                )
                if let existingIdx = indexById[msgId] {
                    let existing = messages[existingIdx]
                    guard existing.text == incoming.text && existing.authorId == incoming.authorId else {
                        throw DeltaFallbackTrigger.requiresSnapshot("Conflicting duplicate message.created for \(msgId)")
                    }
                } else {
                    indexById[msgId] = messages.count
                    messages.append(incoming)
                }

            case "message.edited":
                guard let msgId = payload["messageId"] as? String, !msgId.isEmpty,
                      let existingIdx = indexById[msgId]
                else {
                    throw DeltaFallbackTrigger.requiresSnapshot("Edit target message missing in local window")
                }
                var existing = messages[existingIdx]
                guard !existing.isDeleted else {
                    throw DeltaFallbackTrigger.requiresSnapshot("Cannot edit already deleted message")
                }
                guard let newText = payload["text"] as? String, newText.count <= 1_000_000,
                      let newVersion = intValue(payload["version"]), newVersion > 0
                else {
                    throw DeltaFallbackTrigger.requiresSnapshot("Missing text or valid version in message.edited")
                }
                if let existingVersion = existing.version {
                    guard newVersion > existingVersion else {
                        throw DeltaFallbackTrigger.requiresSnapshot("Non-monotonic message.edited version \(newVersion) <= \(existingVersion)")
                    }
                }
                if let prevVersion = intValue(payload["previousVersion"]) {
                    guard newVersion > prevVersion else {
                        throw DeltaFallbackTrigger.requiresSnapshot("Invalid previousVersion >= version in message.edited")
                    }
                    if let existingVersion = existing.version, prevVersion != existingVersion {
                        throw DeltaFallbackTrigger.requiresSnapshot("Version discontinuity in message.edited")
                    }
                }
                existing.text = newText
                existing.version = newVersion
                messages[existingIdx] = existing

            case "message.deleted":
                guard let msgId = payload["messageId"] as? String, !msgId.isEmpty,
                      let existingIdx = indexById[msgId]
                else {
                    throw DeltaFallbackTrigger.requiresSnapshot("Delete target message missing in local window")
                }
                var existing = messages[existingIdx]
                existing.isDeleted = true
                existing.text = ""
                existing.deletedBy = payload["deletedBy"] as? String
                existing.attachments = []
                messages[existingIdx] = existing

            case "cursor.acked":
                break

            default:
                throw DeltaFallbackTrigger.requiresSnapshot("Structural event \(eventType) requires snapshot refresh")
            }
        }

        return HubConversationSnapshot(
            conversationId: conversationId,
            title: base.title,
            conversationKind: base.conversationKind,
            conversationAccountId: base.conversationAccountId,
            resumeCursor: nextCursor,
            visiblePosition: visiblePosition,
            messages: messages,
            cachedAtMs: nowMs()
        )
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
        var conversationKind: String?
        var conversationAccountId: String?

        if let rawConversation = response["conversation"] {
            guard let convObj = rawConversation as? [String: Any],
                  let nestedConvId = convObj["conversationId"] as? String,
                  nestedConvId == conversationId
            else {
                throw HubClientError.malformedResponse("Snapshot conversation.conversationId mismatch")
            }
            let kind = convObj["kind"] as? String
            let allowShared = isSharedGroupAuthorized(kind: kind)
            try checkResourceOwnership(
                convObj,
                expectedConversationId: conversationId,
                allowCrossAccountCreator: allowShared
            )
            conversationKind = kind
            conversationAccountId = convObj["accountId"] as? String
            if let nestedTitle = convObj["title"] as? String {
                resolvedTitle = nestedTitle
            }
        }

        guard let rawMessages = response["messages"] as? [Any] else {
            throw HubClientError.malformedResponse("Missing messages array in snapshot")
        }

        var seenMessageIds = Set<String>()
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
            try checkResponseOwnership(obj, expectedConversationId: conversationId)
            guard seenMessageIds.insert(msgId).inserted else {
                throw HubClientError.malformedResponse("Duplicate messageId in snapshot")
            }
            let mentions = parseMentions(obj["mentions"])
            let authorName = (obj["authorDisplayName"] as? String) ?? (obj["authorName"] as? String)
            let authorRole = (obj["authorKind"] as? String) ?? (obj["role"] as? String)
            let isDeleted = (obj["status"] as? String) == "deleted" || obj["deletedAtMs"] != nil
            let attachments = parseAttachmentSummaries(obj["attachments"], fallbackConversationId: conversationId)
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
                    mentions: mentions,
                    seq: uint64Value(obj["seq"]),
                    version: intValue(obj["version"]),
                    isDeleted: isDeleted,
                    deletedBy: obj["deletedBy"] as? String,
                    attachments: attachments
                )
            )
        }

        let snapshot = HubConversationSnapshot(
            conversationId: conversationId,
            title: resolvedTitle,
            conversationKind: conversationKind,
            conversationAccountId: conversationAccountId,
            resumeCursor: response["resumeCursor"] as? String,
            visiblePosition: nil,
            messages: messages,
            cachedAtMs: nowMs()
        )
        var next = state
        next.snapshots[conversationId] = snapshot
        try persist(next)
        return snapshot
    }

    // MARK: - 6. Offline Idempotent Queue, Protected Blob Uploads & Cancellation

    /// Enqueues an outbound message with idempotent `clientMessageId` deduplication, four-tuple `mentions`,
    /// optional `replyToMessageId`, and optional image attachments validated against real MIME magic bytes
    /// and strict per-item/per-message/per-domain byte budgets.
    ///
    /// Binary attachment payloads are written to protected per-domain blob storage (NEVER Keychain).
    @discardableResult
    public func enqueueMessage(
        conversationId: String,
        text: String,
        clientMessageId: String? = nil,
        mentions: [HubBotRoute] = [],
        replyToMessageId: String? = nil,
        attachments: [HubAttachmentUploadInput] = []
    ) throws -> HubPendingMessage {
        guard state.grant != nil else { throw HubClientError.notAuthenticated }
        guard !state.blocked else { throw HubClientError.hubBlocked(state.blockReason ?? "Blocked") }
        guard HubProfile.isValidConversationId(conversationId) else {
            throw HubClientError.roomNotFound(conversationId)
        }

        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (!trimmed.isEmpty || !attachments.isEmpty), text.count <= HubProtocolConstants.maxMessageLength else {
            throw HubClientError.malformedResponse("Message text must be 1...\(HubProtocolConstants.maxMessageLength) chars (or include attachments)")
        }

        let resolvedId = (clientMessageId?.trimmingCharacters(in: .whitespacesAndNewlines))
            .flatMap { $0.isEmpty ? nil : $0 } ?? UUID().uuidString

        // Idempotent deduplication by clientMessageId inside this domain's queue.
        if let existing = state.queue.first(where: { $0.clientMessageId == resolvedId }) {
            return existing
        }

        guard state.queue.count < HubProtocolConstants.maxDomainPendingQueueCount else {
            throw HubClientError.attachmentBudgetExceeded(
                "Pending queue reached limit (\(HubProtocolConstants.maxDomainPendingQueueCount) messages)"
            )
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

        // Validate attachments: count, unique uploadKey, real MIME magic bytes, per-item/per-message/domain budgets.
        guard attachments.count <= HubProtocolConstants.maxAttachmentsPerMessage else {
            throw HubClientError.attachmentBudgetExceeded(
                "Too many attachments (\(attachments.count) > \(HubProtocolConstants.maxAttachmentsPerMessage))"
            )
        }

        var seenUploadKeys = Set<String>()
        var messageTotalBytes = 0
        for attachment in attachments {
            guard HubProfile.isValidResourceId(attachment.uploadKey),
                  seenUploadKeys.insert(attachment.uploadKey).inserted
            else {
                throw HubClientError.invalidAttachment("Invalid or duplicate attachment uploadKey")
            }
            try HubImageValidator.validateImage(data: attachment.data, declaredMimeType: attachment.mimeType)
            messageTotalBytes += attachment.data.count
        }

        guard messageTotalBytes <= HubProtocolConstants.maxMessageAttachmentsTotalBytes else {
            throw HubClientError.attachmentBudgetExceeded(
                "Message attachments total \(messageTotalBytes) bytes exceeds \(HubProtocolConstants.maxMessageAttachmentsTotalBytes) byte budget"
            )
        }

        let currentQueueBytes = state.totalPendingAttachmentBytes
        guard currentQueueBytes + messageTotalBytes <= HubProtocolConstants.maxDomainPendingQueueBytes else {
            throw HubClientError.attachmentBudgetExceeded(
                "Domain pending attachment queue \(currentQueueBytes + messageTotalBytes) bytes exceeds \(HubProtocolConstants.maxDomainPendingQueueBytes) byte budget"
            )
        }

        // Write blobs to protected per-domain blob storage FIRST (rolling back on error).
        var savedKeys: [String] = []
        var pendingAttachments: [HubPendingAttachment] = []
        pendingAttachments.reserveCapacity(attachments.count)

        do {
            for attachment in attachments {
                try store.savePendingAttachmentBlob(
                    attachment.data,
                    hubId: state.profile.hubId,
                    accountId: state.profile.accountId,
                    uploadKey: attachment.uploadKey
                )
                savedKeys.append(attachment.uploadKey)
                pendingAttachments.append(
                    HubPendingAttachment(
                        uploadKey: attachment.uploadKey,
                        name: attachment.name,
                        mimeType: attachment.mimeType,
                        sizeBytes: attachment.data.count,
                        uploadedAttachmentId: nil
                    )
                )
            }

            let pending = HubPendingMessage(
                clientMessageId: resolvedId,
                conversationId: conversationId,
                text: text,
                mentions: dedupedMentions,
                replyToMessageId: replyToMessageId,
                attachments: pendingAttachments,
                createdAtMs: nowMs()
            )
            var next = state
            next.queue.append(pending)
            try persist(next)
            lastNodeNotice = nil
            return pending
        } catch {
            for key in savedKeys {
                store.deletePendingAttachmentBlob(
                    hubId: state.profile.hubId,
                    accountId: state.profile.accountId,
                    uploadKey: key
                )
            }
            throw error
        }
    }

    /// Cancels a pending queued message and purges any un-uploaded local blobs in this domain.
    public func cancelPendingMessage(clientMessageId: String) {
        guard let existing = state.queue.first(where: { $0.clientMessageId == clientMessageId }) else {
            return
        }
        deleteBlobs(for: existing)
        removeQueuedMessage(clientMessageId: clientMessageId)
    }

    /// Flushes queued messages for this `(hubId, accountId)` domain using `Idempotency-Key`.
    /// Uploads each pending image attachment sequentially with its own `uploadKey` as `Idempotency-Key`,
    /// recording `uploadedAttachmentId` and purging the local blob immediately upon each confirmation
    /// so retries never re-upload already-succeeded attachments.
    @discardableResult
    public func flushPendingQueue() async throws -> [HubSendOutcome] {
        guard state.grant != nil else { throw HubClientError.notAuthenticated }
        var outcomes: [HubSendOutcome] = []
        let snapshotQueueIds = state.queue.map(\.clientMessageId)

        for pendingId in snapshotQueueIds {
            try Task.checkCancellation()
            guard state.grant != nil else { throw HubClientError.notAuthenticated }
            guard let currentItem = state.queue.first(where: { $0.clientMessageId == pendingId }) else {
                // Cancelled concurrently before send.
                continue
            }
            guard HubProfile.isValidConversationId(currentItem.conversationId) else {
                invalidateRevokedRoom(currentItem.conversationId)
                continue
            }

            do {
                let uploadedAttachmentIds = try await uploadPendingAttachments(forMessageId: pendingId)

                try Task.checkCancellation()
                guard let readyItem = state.queue.first(where: { $0.clientMessageId == pendingId }) else {
                    // Cancelled concurrently while attachments were uploading.
                    continue
                }

                var body: [String: Any] = [
                    "messageId": readyItem.clientMessageId,
                    "text": readyItem.text
                ]
                if let replyId = readyItem.replyToMessageId, !replyId.isEmpty {
                    body["replyToMessageId"] = replyId
                }
                if !uploadedAttachmentIds.isEmpty {
                    body["attachmentIds"] = uploadedAttachmentIds
                }
                if !readyItem.mentions.isEmpty {
                    body["mentions"] = readyItem.mentions.map { route in
                        [
                            "hubId": route.hubId,
                            "providerId": route.providerId,
                            "accountId": route.accountId,
                            "botId": route.botId
                        ]
                    }
                }

                let response = try await authorizedRequest(
                    path: "conversations/\(readyItem.conversationId)/messages",
                    method: "POST",
                    queryItems: [],
                    body: body,
                    idempotencyKey: readyItem.clientMessageId,
                    scopedConversationId: readyItem.conversationId
                )
                let dataObj = response["data"] as? [String: Any]
                let serverMsgId = (dataObj?["messageId"] as? String) ?? (response["messageId"] as? String)
                let deduplicated = (response["deduplicated"] as? Bool) ?? false
                let receipts = parseRoutingReceipts(response["routingReceipts"])
                let nodeQueueable = receipts.contains { $0.deliveryStatus == "node_offline_queueable" }
                if nodeQueueable {
                    lastNodeNotice = "\(HubProtocolConstants.nodeOfflineNotice) 群消息已提交，本地任务可排队，请勿重复发送。"
                }
                deleteBlobs(for: readyItem)
                removeQueuedMessage(clientMessageId: readyItem.clientMessageId)
                outcomes.append(
                    HubSendOutcome(
                        clientMessageId: readyItem.clientMessageId,
                        serverMessageId: serverMsgId,
                        deduplicated: deduplicated,
                        nodeOfflineQueueable: nodeQueueable,
                        routingReceipts: receipts,
                        attachmentIds: uploadedAttachmentIds
                    )
                )
            } catch HubClientError.nodeOffline(let queueable) {
                lastNodeNotice = queueable
                    ? "\(HubProtocolConstants.nodeOfflineNotice) 消息仍保留在本地待发队列。"
                    : HubProtocolConstants.nodeOfflineNotice
                if !queueable, let existing = state.queue.first(where: { $0.clientMessageId == pendingId }) {
                    deleteBlobs(for: existing)
                    removeQueuedMessage(clientMessageId: pendingId)
                }
            } catch HubClientError.membershipRevoked {
                // `authorizedRequest` already cleared ONLY this room and its blobs; continue flushing unrelated rooms.
                continue
            }
        }
        return outcomes
    }

    private func uploadPendingAttachments(forMessageId clientMessageId: String) async throws -> [String] {
        guard let initial = state.queue.first(where: { $0.clientMessageId == clientMessageId }) else {
            return []
        }
        guard !initial.attachments.isEmpty else { return [] }

        var attachmentIds: [String] = []
        attachmentIds.reserveCapacity(initial.attachments.count)

        for idx in initial.attachments.indices {
            try Task.checkCancellation()
            guard state.grant != nil else { throw HubClientError.notAuthenticated }
            guard let latestItem = state.queue.first(where: { $0.clientMessageId == clientMessageId }),
                  idx < latestItem.attachments.count
            else {
                return []
            }

            let att = latestItem.attachments[idx]
            if let existingId = att.uploadedAttachmentId, !existingId.isEmpty {
                attachmentIds.append(existingId)
                continue
            }

            guard let blob = store.loadPendingAttachmentBlob(
                hubId: state.profile.hubId,
                accountId: state.profile.accountId,
                uploadKey: att.uploadKey
            ) else {
                throw HubClientError.attachmentBlobMissing(uploadKey: att.uploadKey)
            }
            guard blob.count == att.sizeBytes else {
                throw HubClientError.invalidAttachment("Local attachment blob length mismatch for \(att.uploadKey)")
            }
            try HubImageValidator.validateImage(data: blob, declaredMimeType: att.mimeType)

            let body: [String: Any] = [
                "name": att.name,
                "mimeType": att.mimeType,
                "dataBase64": blob.base64EncodedString()
            ]
            let response = try await authorizedRequest(
                path: "conversations/\(latestItem.conversationId)/attachments",
                method: "POST",
                queryItems: [],
                body: body,
                idempotencyKey: att.uploadKey,
                isAttachmentEndpoint: true,
                maxResponseBytes: HubProtocolConstants.maxPayloadBytes,
                scopedConversationId: latestItem.conversationId
            )

            try checkResponseOwnership(response)
            guard (response["ok"] as? Bool) == true,
                  let attObj = response["attachment"] as? [String: Any]
            else {
                throw HubClientError.malformedResponse("Missing attachment object in upload response")
            }

            // Uploads ALWAYS belong strictly to the authenticated account (never cross-account).
            try checkResourceOwnership(
                attObj,
                expectedConversationId: latestItem.conversationId,
                allowCrossAccountCreator: false
            )
            guard let returnedId = attObj["attachmentId"] as? String,
                  HubProfile.isValidResourceId(returnedId)
            else {
                throw HubClientError.malformedResponse("Invalid attachmentId in upload response")
            }

            // Persist confirmed attachmentId FIRST, then immediately purge the local binary blob.
            if let queueIdx = state.queue.firstIndex(where: { $0.clientMessageId == clientMessageId }),
               idx < state.queue[queueIdx].attachments.count
            {
                var next = state
                next.queue[queueIdx].attachments[idx].uploadedAttachmentId = returnedId
                try persist(next)
            }
            store.deletePendingAttachmentBlob(
                hubId: state.profile.hubId,
                accountId: state.profile.accountId,
                uploadKey: att.uploadKey
            )
            attachmentIds.append(returnedId)
        }

        return attachmentIds
    }

    // MARK: - 7. On-Demand Authorized Attachment Preview / Download

    /// Downloads an image attachment on demand after verifying:
    /// 1. Active session holds `attachment:read` scope (else fails closed locally, preserving grant).
    /// 2. `attachmentId` is a valid identifier (no path traversal) present in this room's cached message metadata.
    /// 3. Cached snapshot cross-account policy is still valid (fail-closed if downgraded).
    /// 4. Response `attachmentId`, `conversationId`, `hubId`, owner/shared-group rule, `mimeType`,
    ///    `sizeBytes`, and real binary magic bytes all match.
    ///
    /// On missing scope or server `403`, degrades gracefully while preserving `state.grant` and room state.
    public func fetchAttachment(
        conversationId: String,
        attachmentId: String
    ) async throws -> HubDownloadedAttachment {
        guard !state.blocked else {
            throw HubClientError.hubBlocked(state.blockReason ?? "Blocked")
        }
        guard let grant = state.grant else {
            throw HubClientError.notAuthenticated
        }
        guard HubProfile.isValidConversationId(conversationId) else {
            throw HubClientError.roomNotFound(conversationId)
        }
        guard HubProfile.isValidResourceId(attachmentId) else {
            throw HubClientError.invalidAttachment("Invalid attachmentId format")
        }

        // Check on-demand scope BEFORE any network call; never clears grant.
        guard grant.hasAttachmentRead else {
            throw HubClientError.attachmentScopeRequired
        }

        guard let snapshot = state.snapshots[conversationId] else {
            throw HubClientError.invalidAttachment("Conversation snapshot not loaded for attachment verification")
        }
        // Re-verify cross-account policy on cached snapshot before any network call.
        try validateCachedSnapshotPolicy(snapshot)

        let attachmentReferenced = snapshot.messages.contains { msg in
            !msg.isDeleted && msg.attachments.contains(where: { $0.attachmentId == attachmentId })
        }
        guard attachmentReferenced else {
            throw HubClientError.invalidAttachment("Attachment \(attachmentId) is not referenced by current room messages")
        }

        let allowShared = isSharedGroupAuthorized(kind: snapshot.conversationKind)

        let response = try await authorizedRequest(
            path: "conversations/\(conversationId)/attachments/\(attachmentId)",
            method: "GET",
            queryItems: [],
            body: nil,
            idempotencyKey: nil,
            isAttachmentEndpoint: true,
            maxResponseBytes: HubProtocolConstants.maxAttachmentResponseBytes,
            scopedConversationId: conversationId
        )

        try checkResponseOwnership(response)
        guard (response["ok"] as? Bool) == true,
              let attObj = response["attachment"] as? [String: Any]
        else {
            throw HubClientError.malformedResponse("Missing attachment object in download response")
        }

        try checkResourceOwnership(
            attObj,
            expectedConversationId: conversationId,
            allowCrossAccountCreator: allowShared
        )

        guard let returnedId = attObj["attachmentId"] as? String, returnedId == attachmentId else {
            throw HubClientError.malformedResponse("Returned attachmentId does not match requested ID")
        }
        guard let mimeType = attObj["mimeType"] as? String,
              HubProtocolConstants.allowedImageMimeTypes.contains(mimeType.lowercased())
        else {
            throw HubClientError.invalidAttachment("Unsupported or missing attachment mimeType")
        }
        guard let expectedSize = intValue(attObj["sizeBytes"]),
              expectedSize > 0,
              expectedSize <= HubProtocolConstants.maxAttachmentSizeBytes
        else {
            throw HubClientError.invalidAttachment("Invalid attachment sizeBytes")
        }
        guard let dataBase64 = attObj["data"] as? String,
              !dataBase64.isEmpty,
              let decoded = Data(base64Encoded: dataBase64)
        else {
            throw HubClientError.malformedResponse("Invalid base64 payload in attachment response")
        }
        guard decoded.count == expectedSize else {
            throw HubClientError.invalidAttachment(
                "Attachment decoded byte length (\(decoded.count)) != declared sizeBytes (\(expectedSize))"
            )
        }
        try HubImageValidator.validateImage(data: decoded, declaredMimeType: mimeType)

        return HubDownloadedAttachment(
            attachmentId: returnedId,
            conversationId: conversationId,
            name: (attObj["name"] as? String) ?? "attachment",
            mimeType: mimeType.lowercased(),
            sizeBytes: expectedSize,
            data: decoded
        )
    }

    // MARK: - 8. Visible-Only Read ACK (`POST /api/hub/v1/conversations/{id}/cursor`) & Read Anchors

    /// Reports read progress ONLY for messages that have actually entered the user's visible viewport.
    ///
    /// Guarantees:
    /// - Empty `visibleMessageIds`, unauthenticated/blocked state, unauthorized rooms, or unknown IDs emit zero network requests.
    /// - If any visible message lacks canonical server `seq` (e.g., arrived via delta `/events`), automatically
    ///   refreshes `/snapshot` first to resolve true `seq` before acknowledging.
    /// - Strictly monotonic: never re-sends `/cursor` for equal or lower sequences.
    /// - Validates `cursor.deviceId == grant.deviceId` and `cursor.lastReadSeq >= seq`.
    /// - Persists per-room `lastReadMessageId`, `lastReadSeqByConversation`, and `readAnchors`.
    @discardableResult
    public func acknowledgeVisibleMessages(
        conversationId: String,
        visibleMessageIds: [String]
    ) async throws -> Bool {
        guard !visibleMessageIds.isEmpty,
              !state.blocked,
              let grant = state.grant,
              HubProfile.isValidConversationId(conversationId),
              state.previews.contains(where: { $0.conversationId == conversationId }),
              var snapshot = state.snapshots[conversationId]
        else {
            return false
        }

        var rowsById = Dictionary(uniqueKeysWithValues: snapshot.messages.map { ($0.messageId, $0) })
        var visibleRows: [HubMessageRecord] = []
        visibleRows.reserveCapacity(visibleMessageIds.count)
        for id in visibleMessageIds {
            guard let row = rowsById[id] else {
                return false
            }
            visibleRows.append(row)
        }

        // Delta-merged rows only carry visibleSeq (not canonical message seq). Refresh snapshot first to resolve seq.
        if visibleRows.contains(where: { $0.seq == nil }) {
            snapshot = try await fetchConversationSnapshot(conversationId: conversationId)
            rowsById = Dictionary(uniqueKeysWithValues: snapshot.messages.map { ($0.messageId, $0) })
            visibleRows = []
            for id in visibleMessageIds {
                guard let row = rowsById[id], row.seq != nil else {
                    return false
                }
                visibleRows.append(row)
            }
        }

        guard let highestRow = visibleRows.max(by: { ($0.seq ?? 0) < ($1.seq ?? 0) }),
              let targetSeq = highestRow.seq,
              targetSeq > 0
        else {
            return false
        }

        let persistedSeq = state.lastReadSeqByConversation[conversationId] ?? 0
        let lastMsgSeq = state.lastReadMessageId[conversationId].flatMap { rowsById[$0]?.seq } ?? 0
        let previousSeq = max(persistedSeq, lastMsgSeq)

        var didSendAck = false
        var next = state

        if targetSeq > previousSeq {
            let body: [String: Any] = [
                "lastAckedSeq": targetSeq,
                "lastReadSeq": targetSeq
            ]
            let response = try await authorizedRequest(
                path: "conversations/\(conversationId)/cursor",
                method: "POST",
                queryItems: [],
                body: body,
                idempotencyKey: nil,
                scopedConversationId: conversationId
            )

            try checkResponseOwnership(response, expectedConversationId: conversationId)
            guard (response["ok"] as? Bool) == true,
                  let cursorObj = response["cursor"] as? [String: Any]
            else {
                throw HubClientError.malformedResponse("Missing cursor object in cursor ACK response")
            }
            try checkResponseOwnership(cursorObj, expectedConversationId: conversationId)
            guard let cursorDeviceId = cursorObj["deviceId"] as? String,
                  cursorDeviceId == grant.deviceId,
                  let returnedReadSeq = uint64Value(cursorObj["lastReadSeq"]),
                  returnedReadSeq >= targetSeq
            else {
                throw HubClientError.malformedResponse("Cursor ACK deviceId or lastReadSeq verification failed")
            }

            // Re-read current state after await so concurrent snapshot updates are preserved.
            next = state
            next.lastReadMessageId[conversationId] = highestRow.messageId
            next.lastReadSeqByConversation[conversationId] = max(targetSeq, returnedReadSeq)
            didSendAck = true
        }

        if let anchorId = visibleMessageIds.first, next.readAnchors[conversationId] != anchorId {
            next.readAnchors[conversationId] = anchorId
            try persist(next)
        } else if didSendAck {
            try persist(next)
        }

        return didSendAck
    }

    // MARK: - 9. WebSocket Ticket & Revocation Handling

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
    /// Does NOT prematurely advance `lastConfigSeq` before authenticated previews refresh succeeds.
    public func handleWebSocketSignal(_ signal: HubWsSignal, subscribedConversationId: String?) {
        switch signal {
        case .deviceRevoked:
            invalidateCurrentDomainCredentials()
        case .membershipRevoked:
            if let convId = subscribedConversationId {
                invalidateRevokedRoom(convId)
            }
        case .ready, .configRefreshRequired, .pong, .pingReceived, .roomEvent, .ignored, .disconnected:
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
        for pending in state.queue where pending.conversationId == conversationId {
            deleteBlobs(for: pending)
        }
        var next = state
        next.previews.removeAll { $0.conversationId == conversationId }
        next.snapshots.removeValue(forKey: conversationId)
        next.queue.removeAll { $0.conversationId == conversationId }
        next.lastReadMessageId.removeValue(forKey: conversationId)
        next.lastReadSeqByConversation.removeValue(forKey: conversationId)
        next.readAnchors.removeValue(forKey: conversationId)
        try? persist(next)
    }

    // MARK: - Internal Transport & Ownership Helpers

    private func isSharedGroupAuthorized(kind: String?) -> Bool {
        state.isCrossAccountAuthorized && kind == "group"
    }

    private func validateCachedSnapshotPolicy(_ snapshot: HubConversationSnapshot) throws {
        if let creatorAccount = snapshot.conversationAccountId,
           creatorAccount != state.profile.accountId
        {
            guard isSharedGroupAuthorized(kind: snapshot.conversationKind) else {
                throw HubClientError.policyConfirmationMismatch(
                    reason: "Cross-account group policy is no longer authorized for cached snapshot"
                )
            }
        }
    }

    private func checkResourceOwnership(
        _ object: [String: Any],
        expectedConversationId: String,
        allowCrossAccountCreator: Bool
    ) throws {
        if let rawHubId = object["hubId"] {
            guard let hubId = rawHubId as? String, !hubId.isEmpty, hubId == state.profile.hubId else {
                throw HubClientError.hubIdentityMismatch(
                    expected: state.profile.hubId,
                    actual: rawHubId as? String
                )
            }
        }
        guard let convId = object["conversationId"] as? String,
              !convId.isEmpty,
              convId == expectedConversationId
        else {
            throw HubClientError.malformedResponse("Resource conversationId mismatch")
        }
        if let rawAccountId = object["accountId"] {
            guard let accountId = rawAccountId as? String, !accountId.isEmpty else {
                throw HubClientError.malformedResponse("Resource accountId must be non-empty")
            }
            if !allowCrossAccountCreator && accountId != state.profile.accountId {
                throw HubClientError.malformedResponse("Resource accountId mismatch (cross-account denied)")
            }
        }
    }

    private func isFatalTransportOrAuthError(_ error: Error) -> Bool {
        if error is CancellationError { return true }
        if let hubError = error as? HubClientError {
            switch hubError {
            case .unauthorized, .deviceRevoked, .membershipRevoked,
                 .hubIdentityMismatch, .unsafeEndpoint, .notAuthenticated,
                 .hubBlocked, .clientVersionUnsupported, .incompatibleProtocol,
                 .clockSkewExceeded, .policyConfirmationMismatch:
                return true
            default:
                return false
            }
        }
        if let urlError = error as? URLError {
            switch urlError.code {
            case .cancelled, .secureConnectionFailed, .serverCertificateHasBadDate,
                 .serverCertificateUntrusted, .serverCertificateHasUnknownRoot,
                 .serverCertificateNotYetValid, .clientCertificateRejected, .clientCertificateRequired:
                return true
            default:
                return false
            }
        }
        return false
    }

    private func deleteBlobs(for pending: HubPendingMessage) {
        for att in pending.attachments {
            store.deletePendingAttachmentBlob(
                hubId: state.profile.hubId,
                accountId: state.profile.accountId,
                uploadKey: att.uploadKey
            )
        }
    }

    private func authorizedRequest(
        path: String,
        method: String,
        queryItems: [URLQueryItem],
        body: [String: Any]?,
        idempotencyKey: String?,
        isAttachmentEndpoint: Bool = false,
        maxResponseBytes: Int = HubProtocolConstants.maxPayloadBytes,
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
                isAttachmentEndpoint: isAttachmentEndpoint,
                maxResponseBytes: maxResponseBytes,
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
                isAttachmentEndpoint: isAttachmentEndpoint,
                maxResponseBytes: maxResponseBytes,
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
        isAttachmentEndpoint: Bool,
        maxResponseBytes: Int,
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
        guard data.count <= maxResponseBytes else {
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

        // 403 / 4403 handling:
        // - Explicit `membership_revoked` clears ONLY the revoked room.
        // - Attachment endpoints with non-membership 403 (e.g. missing `attachment:read` scope) degrade gracefully
        //   and NEVER clear session grant or room state.
        if http.statusCode == 403 || http.statusCode == 4403
            || lowerCode == "forbidden" || lowerCode == "membership_revoked"
        {
            if isAttachmentEndpoint && lowerCode != "membership_revoked" {
                if lowerCode == "insufficient_scope"
                    || (message?.lowercased().contains("attachment:read") == true)
                {
                    throw HubClientError.attachmentScopeRequired
                }
                throw HubClientError.attachmentAccessDenied(code: code, message: message)
            }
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
        if let rawHubId = object["hubId"] {
            guard let hubId = rawHubId as? String, hubId == state.profile.hubId else {
                throw HubClientError.hubIdentityMismatch(expected: state.profile.hubId, actual: rawHubId as? String)
            }
        }
        if let rawAccountId = object["accountId"] {
            guard let accountId = rawAccountId as? String, accountId == state.profile.accountId else {
                throw HubClientError.malformedResponse("Response accountId mismatch")
            }
        }
        if let expectedConv = expectedConversationId,
           let rawConvId = object["conversationId"]
        {
            guard let convId = rawConvId as? String, convId == expectedConv else {
                throw HubClientError.malformedResponse("Response conversationId mismatch")
            }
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

    private func uint64Value(_ raw: Any?) -> UInt64? {
        if let n = raw as? UInt64 { return n }
        if let n = raw as? Int, n >= 0 { return UInt64(n) }
        if let n = raw as? Int64, n >= 0 { return UInt64(n) }
        if let n = raw as? NSNumber, n.int64Value >= 0 { return n.uint64Value }
        if let s = raw as? String, let n = UInt64(s) { return n }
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

    private func parseAttachmentSummaries(
        _ raw: Any?,
        fallbackConversationId: String
    ) -> [HubAttachmentSummary] {
        guard let arr = raw as? [Any] else { return [] }
        return arr.compactMap { item in
            guard let obj = item as? [String: Any],
                  let attachmentId = obj["attachmentId"] as? String,
                  HubProfile.isValidResourceId(attachmentId)
            else {
                return nil
            }
            return HubAttachmentSummary(
                attachmentId: attachmentId,
                conversationId: (obj["conversationId"] as? String) ?? fallbackConversationId,
                accountId: obj["accountId"] as? String,
                name: (obj["name"] as? String) ?? "attachment",
                mimeType: (obj["mimeType"] as? String) ?? "application/octet-stream",
                sizeBytes: intValue(obj["sizeBytes"]),
                width: intValue(obj["width"]),
                height: intValue(obj["height"])
            )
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
