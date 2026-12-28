import Foundation

/// Signals emitted by the Rust Hub v1 WebSocket stream.
public enum HubWsSignal: Equatable, Sendable {
    case ready(hubId: String, accountId: String, deviceId: String, latestConfigSeq: UInt64?)
    case pong
    case pingReceived
    case roomEvent(conversationId: String, eventType: String, eventId: String?, cursor: String?)
    /// Background friend collaboration delta frame (`collab_run.updated` / `collab_thread.updated`).
    /// Carries allowlisted routing/state identifiers ONLY (never prompts, replies, or credentials)
    /// and triggers authenticated `/api/hub/v1/collab/*` reconciliation without rebuilding WebSocket.
    case collabEvent(
        conversationId: String,
        eventType: String,
        eventId: String?,
        runId: String?,
        collabThreadId: String?,
        state: String?
    )
    /// Global (`__hub__`) or cross-room configuration change event (`bot.updated` / `conversation.updated` / `config.changed`).
    /// Never disconnects the WebSocket; triggers an authenticated incremental config/preview refresh.
    case configRefreshRequired(conversationId: String, eventType: String, configSeq: UInt64?)
    case ignored
    case userDisabled(reason: String)
    case deviceRevoked(reason: String)
    case membershipRevoked(reason: String)
    case disconnected(reason: String)

    public var isTerminal: Bool {
        switch self {
        case .userDisabled, .deviceRevoked, .membershipRevoked, .disconnected:
            return true
        case .ready, .pong, .pingReceived, .roomEvent, .collabEvent, .configRefreshRequired, .ignored:
            return false
        }
    }
}

/// Deterministic, side-effect-free frame parser for `/api/hub/v1/ws` frames.
public enum HubWsFrameParser {
    public static let configEventTypes: Set<String> = [
        "bot.updated",
        "conversation.updated",
        "config.changed"
    ]

    public static let collabEventTypes: Set<String> = [
        "collab_run.updated",
        "collab_thread.updated"
    ]

    public static let roomEventTypes: Set<String> = [
        "message.created",
        "message.edited",
        "message.deleted",
        "attachment.attached",
        "conversation.created",
        "participant.added",
        "participant.updated",
        "participant.removed",
        "cursor.acked",
        "delegation.created",
        "delegation.revoked",
        "node.status_updated",
        "account.collaboration_updated",
        "device.registered",
        "device.revoked"
    ]

    public static func parse(
        text: String,
        expectedHubId: String,
        expectedAccountId: String,
        expectedDeviceId: String,
        subscribedConversationId: String?
    ) -> HubWsSignal {
        guard text.utf8.count <= HubProtocolConstants.maxPayloadBytes,
              let data = text.data(using: .utf8),
              let frame = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any],
              let frameType = frame["type"] as? String
        else {
            return .disconnected(reason: "malformed_frame")
        }

        // Reject immediately if top-level hubId is present and does not match the bound Hub domain.
        if let rawHubId = frame["hubId"] {
            guard let hubId = rawHubId as? String, hubId == expectedHubId else {
                return .disconnected(reason: "hub_id_mismatch")
            }
        }

        switch frameType {
        case "ws.ready":
            guard let hubId = frame["hubId"] as? String, hubId == expectedHubId,
                  let accountId = frame["accountId"] as? String, accountId == expectedAccountId,
                  let deviceId = frame["deviceId"] as? String, deviceId == expectedDeviceId,
                  let proto = frame["protocolVersion"] as? String, proto == HubProtocolConstants.protocolVersion
            else {
                return .disconnected(reason: "invalid_ws_ready")
            }
            let seq = uint64Value(frame["latestConfigSeq"])
            return .ready(hubId: hubId, accountId: accountId, deviceId: deviceId, latestConfigSeq: seq)

        case "pong":
            return .pong

        case "ping":
            return .pingReceived

        case "event":
            // Every event frame MUST explicitly carry a matching hubId.
            guard let hubId = frame["hubId"] as? String, hubId == expectedHubId else {
                return .disconnected(reason: "hub_id_mismatch")
            }
            if let frameAccountId = frame["accountId"] as? String, frameAccountId != expectedAccountId {
                return .ignored
            }
            guard let convId = frame["conversationId"] as? String, !convId.isEmpty else {
                return .ignored
            }
            guard let eventObj = frame["event"] as? [String: Any] else {
                return .ignored
            }
            if let eventConvId = eventObj["conversationId"] as? String, eventConvId != convId {
                return .ignored
            }

            // Rust ProjectedHubEvent serializes `event_type` as `"type"`, while some adapters emit `"eventType"`.
            let typeA = eventObj["type"] as? String
            let typeB = eventObj["eventType"] as? String
            if let typeA, let typeB, typeA != typeB {
                return .ignored
            }
            guard let eventType = typeA ?? typeB, !eventType.isEmpty else {
                return .ignored
            }

            if configEventTypes.contains(eventType) {
                let configSeq = uint64Value(frame["configSeq"]) ?? uint64Value(eventObj["visibleSeq"])
                return .configRefreshRequired(
                    conversationId: convId,
                    eventType: eventType,
                    configSeq: configSeq
                )
            }

            if collabEventTypes.contains(eventType) {
                guard convId != HubProtocolConstants.globalConfigConversationId,
                      HubProfile.isValidConversationId(convId)
                else {
                    return .ignored
                }
                let payload = eventObj["payload"] as? [String: Any]
                if let payloadSourceConv = payload?["sourceConversationId"] as? String,
                   payloadSourceConv != convId
                {
                    return .ignored
                }
                // Extract ONLY allowlisted metadata identifiers; never forward prompt/reply/secret fields.
                let rawRunId = payload?["runId"] as? String
                let rawThreadId = payload?["collabThreadId"] as? String
                let rawState = (payload?["state"] as? String) ?? (payload?["status"] as? String)
                return .collabEvent(
                    conversationId: convId,
                    eventType: eventType,
                    eventId: eventObj["eventId"] as? String,
                    runId: rawRunId.flatMap { HubProfile.isValidResourceId($0) ? $0 : nil },
                    collabThreadId: rawThreadId.flatMap { HubProfile.isValidResourceId($0) ? $0 : nil },
                    state: rawState
                )
            }

            if roomEventTypes.contains(eventType) {
                guard let subscribed = subscribedConversationId,
                      subscribed != HubProtocolConstants.globalConfigConversationId,
                      convId == subscribed
                else {
                    return .ignored
                }
                return .roomEvent(
                    conversationId: convId,
                    eventType: eventType,
                    eventId: eventObj["eventId"] as? String,
                    cursor: frame["opaqueCursor"] as? String
                )
            }

            return .ignored

        case "session.revoked":
            if (frame["terminateStreams"] as? Bool) == false {
                return .disconnected(reason: "invalid_revocation_frame")
            }
            let rawReason = (frame["reason"] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased() ?? ""
            let rawCode = (frame["code"] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased() ?? ""
            let reason = rawReason.isEmpty ? rawCode : rawReason
            switch reason {
            case "user_disabled", "account_disabled":
                return .userDisabled(reason: reason)
            case "device_revoked", "credential_revoked", "force_logout", "token_revoked", "account_pending":
                return .deviceRevoked(reason: reason)
            case "membership_revoked", "room_membership_revoked", "account_isolated":
                return .membershipRevoked(reason: reason)
            default:
                return .disconnected(reason: reason.isEmpty ? "session_revoked" : reason)
            }

        case "error":
            let code = (frame["code"] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .uppercased() ?? ""
            switch code {
            case "USER_DISABLED", "ACCOUNT_DISABLED":
                return .userDisabled(reason: "user_disabled")
            case "DEVICE_REVOKED", "CREDENTIAL_REVOKED", "FORCE_LOGOUT", "TOKEN_REVOKED", "ACCOUNT_PENDING":
                return .deviceRevoked(reason: code.lowercased())
            case "FORBIDDEN", "MEMBERSHIP_REVOKED", "ROOM_MEMBERSHIP_REVOKED", "ACCOUNT_ISOLATED":
                return .membershipRevoked(reason: code.lowercased())
            default:
                return .disconnected(reason: code.isEmpty ? "ws_error" : code.lowercased())
            }

        default:
            return .ignored
        }
    }

    public static func classifyCloseCode(_ closeCode: Int, reason: String?) -> HubWsSignal {
        let lowerReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        switch closeCode {
        case 4401:
            switch lowerReason {
            case "user_disabled", "account_disabled":
                return .userDisabled(reason: lowerReason)
            case "device_revoked", "credential_revoked", "force_logout", "token_revoked", "account_pending":
                return .deviceRevoked(reason: lowerReason)
            case "membership_revoked", "room_membership_revoked", "account_isolated":
                return .membershipRevoked(reason: lowerReason)
            default:
                return .disconnected(reason: "ws_4401_\(lowerReason.isEmpty ? "unauthorized" : lowerReason)")
            }
        case 4403:
            return .membershipRevoked(reason: lowerReason.isEmpty ? "membership_revoked" : lowerReason)
        default:
            return .disconnected(reason: "ws_close_\(closeCode)")
        }
    }

    private static func uint64Value(_ raw: Any?) -> UInt64? {
        if let n = raw as? UInt64 { return n }
        if let n = raw as? Int, n >= 0 { return UInt64(n) }
        if let n = raw as? NSNumber, n.int64Value >= 0 { return n.uint64Value }
        return nil
    }
}

/// Real-time Rust Hub v1 WebSocket client powered by `URLSessionWebSocketTask`.
public actor HubWebSocketClient {
    private let session: URLSession
    private var activeTask: URLSessionWebSocketTask?
    private var receiveLoopTask: Task<Void, Never>?
    private var hasTerminated = false
    private var seenCollabEventOrder: [String] = []
    private var seenCollabEventSet: Set<String> = []

    public init(session: URLSession? = nil) {
        self.session = session ?? HubTransportSecurity.makeSecureSession()
    }

    /// Builds a validated WebSocket URLRequest carrying `X-Hub-Ws-Ticket` in headers (never in query).
    public static func makeWebSocketRequest(
        profile: HubProfile,
        wsPath: String = "/api/hub/v1/ws",
        ticket: String,
        conversationId: String?,
        afterCursor: String?
    ) throws -> URLRequest {
        let httpBase = try HubTransportSecurity.validateEndpointURL(
            profile.endpointUrl,
            allowLoopback: profile.allowLoopbackHttp
        )
        guard var components = URLComponents(url: httpBase, resolvingAgainstBaseURL: false) else {
            throw HubClientError.unsafeEndpoint("Unable to construct WebSocket components")
        }
        components.scheme = (components.scheme?.lowercased() == "https") ? "wss" : "ws"
        components.path = wsPath.hasPrefix("/") ? wsPath : "/\(wsPath)"

        var queryItems: [URLQueryItem] = []
        if let conversationId, !conversationId.isEmpty {
            queryItems.append(URLQueryItem(name: "conversationId", value: conversationId))
            if let afterCursor, !afterCursor.isEmpty {
                queryItems.append(URLQueryItem(name: "afterCursor", value: afterCursor))
            }
        }
        if !queryItems.isEmpty {
            components.queryItems = queryItems
        }

        guard let wsURL = components.url else {
            throw HubClientError.unsafeEndpoint("Invalid WebSocket URL")
        }
        _ = try HubTransportSecurity.validateWebSocketURL(wsURL, allowLoopback: profile.allowLoopbackHttp)

        var request = URLRequest(url: wsURL)
        request.setValue(ticket, forHTTPHeaderField: "X-Hub-Ws-Ticket")
        return request
    }

    public func connect(
        profile: HubProfile,
        wsPath: String = "/api/hub/v1/ws",
        deviceId: String,
        ticket: String,
        conversationId: String?,
        afterCursor: String?,
        onSignal: @escaping @Sendable (HubWsSignal) -> Void
    ) throws {
        disconnect()
        let request = try Self.makeWebSocketRequest(
            profile: profile,
            wsPath: wsPath,
            ticket: ticket,
            conversationId: conversationId,
            afterCursor: afterCursor
        )
        let wsTask = session.webSocketTask(with: request)
        activeTask = wsTask
        hasTerminated = false
        wsTask.resume()

        receiveLoopTask = Task { [weak self] in
            guard let self else { return }
            await self.runReceiveLoop(
                task: wsTask,
                expectedHubId: profile.hubId,
                expectedAccountId: profile.accountId,
                expectedDeviceId: deviceId,
                subscribedConversationId: conversationId,
                onSignal: onSignal
            )
        }
    }

    public func disconnect() {
        hasTerminated = true
        receiveLoopTask?.cancel()
        receiveLoopTask = nil
        activeTask?.cancel(with: .normalClosure, reason: nil)
        activeTask = nil
        seenCollabEventOrder.removeAll(keepingCapacity: false)
        seenCollabEventSet.removeAll(keepingCapacity: false)
    }

    private func shouldForwardCollabEvent(conversationId: String, eventId: String?) -> Bool {
        guard let eventId = eventId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !eventId.isEmpty
        else {
            return true
        }
        let key = "\(conversationId)::\(eventId)"
        guard seenCollabEventSet.insert(key).inserted else {
            return false
        }
        seenCollabEventOrder.append(key)
        if seenCollabEventOrder.count > HubProtocolConstants.maxWsCollabEventDedupEntries {
            let evicted = seenCollabEventOrder.removeFirst()
            seenCollabEventSet.remove(evicted)
        }
        return true
    }

    private func runReceiveLoop(
        task: URLSessionWebSocketTask,
        expectedHubId: String,
        expectedAccountId: String,
        expectedDeviceId: String,
        subscribedConversationId: String?,
        onSignal: @escaping @Sendable (HubWsSignal) -> Void
    ) async {
        while !Task.isCancelled && !hasTerminated {
            do {
                let message = try await task.receive()
                let text: String
                switch message {
                case .string(let s):
                    text = s
                case .data(let d):
                    guard let s = String(data: d, encoding: .utf8) else {
                        finish(task: task, signal: .disconnected(reason: "binary_frame"), onSignal: onSignal)
                        return
                    }
                    text = s
                @unknown default:
                    continue
                }

                let signal = HubWsFrameParser.parse(
                    text: text,
                    expectedHubId: expectedHubId,
                    expectedAccountId: expectedAccountId,
                    expectedDeviceId: expectedDeviceId,
                    subscribedConversationId: subscribedConversationId
                )

                switch signal {
                case .ready:
                    try? await task.send(.string(#"{"type":"ping"}"#))
                    onSignal(signal)
                case .pingReceived:
                    try? await task.send(.string(#"{"type":"pong"}"#))
                case .pong, .roomEvent, .configRefreshRequired:
                    onSignal(signal)
                case .collabEvent(let convId, _, let eventId, _, _, _):
                    if shouldForwardCollabEvent(conversationId: convId, eventId: eventId) {
                        onSignal(signal)
                    }
                case .ignored:
                    break
                case .userDisabled, .deviceRevoked, .membershipRevoked, .disconnected:
                    finish(task: task, signal: signal, onSignal: onSignal)
                    return
                }
            } catch {
                let closeCode = task.closeCode.rawValue
                let closeReason = task.closeReason.flatMap { String(data: $0, encoding: .utf8) }
                let signal: HubWsSignal = (closeCode == 4401 || closeCode == 4403)
                    ? HubWsFrameParser.classifyCloseCode(closeCode, reason: closeReason)
                    : .disconnected(reason: error.localizedDescription)
                finish(task: task, signal: signal, onSignal: onSignal)
                return
            }
        }
    }

    private func finish(
        task: URLSessionWebSocketTask,
        signal: HubWsSignal,
        onSignal: @escaping @Sendable (HubWsSignal) -> Void
    ) {
        guard !hasTerminated else { return }
        hasTerminated = true
        task.cancel(with: .normalClosure, reason: nil)
        if activeTask === task {
            activeTask = nil
        }
        onSignal(signal)
    }
}
