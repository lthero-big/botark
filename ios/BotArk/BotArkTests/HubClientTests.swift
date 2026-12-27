import Foundation
import XCTest
@testable import BotArk

/// Thread-safe box for mutable test fixture state across async tests and URLProtocol callbacks.
private final class LockedBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Value

    init(_ value: Value) {
        self.value = value
    }

    @discardableResult
    func withLock<R>(_ body: (inout Value) -> R) -> R {
        lock.withLock { body(&value) }
    }
}

/// Deterministic URLProtocol mock for synthetic Rust Hub v1 contract verification (zero real keys/network).
private final class HubMockURLProtocol: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) throws -> (HTTPURLResponse, Data)

    private static let handlers = LockedBox<[String: Handler]>([:])

    static func register(host: String, handler: @escaping Handler) {
        handlers.withLock { $0[host.lowercased()] = handler }
    }

    static func unregister(host: String) {
        handlers.withLock { $0.removeValue(forKey: host.lowercased()) }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let host = request.url?.host?.lowercased() ?? ""
        let handler = Self.handlers.withLock { $0[host] }

        guard let handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotFindHost))
            return
        }
        do {
            let (response, data) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

private func hubTestJSONResponse(url: URL, status: Int = 200, body: [String: Any]) throws -> (HTTPURLResponse, Data) {
    let data = try JSONSerialization.data(withJSONObject: body, options: [])
    let response = HTTPURLResponse(
        url: url,
        statusCode: status,
        httpVersion: "HTTP/1.1",
        headerFields: ["Content-Type": "application/json"]
    )!
    return (response, data)
}

private func hubTestBodyJSON(from request: URLRequest) -> [String: Any]? {
    var bodyData = request.httpBody
    if bodyData == nil, let stream = request.httpBodyStream {
        stream.open()
        defer { stream.close() }
        var collected = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: buffer.count)
            if read <= 0 { break }
            collected.append(buffer, count: read)
        }
        bodyData = collected
    }
    guard let data = bodyData else { return nil }
    return (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any]
}

final class HubClientTests: XCTestCase {
    private func makeMockSession() -> URLSession {
        HubTransportSecurity.makeSecureSession(protocolClasses: [HubMockURLProtocol.self])
    }

    // MARK: - 1. Handshake Clock Skew & minClientVersion

    func testHandshakeClockSkewAndVersionCompatibility() async throws {
        let host = "hub-clock-test.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let baseClientNow: Int64 = 1_760_000_000_000
        struct ClockFixture {
            var serverTimeMs: Int64
            var minClient: String
        }
        let fixture = LockedBox(ClockFixture(serverTimeMs: baseClientNow - 800, minClient: "0.27.0"))

        HubMockURLProtocol.register(host: host) { request in
            let current = fixture.withLock { $0 }
            return try hubTestJSONResponse(url: request.url!, body: [
                "ok": true,
                "runtime": "rust",
                "hubId": "hub-alpha",
                "hubVersion": "0.27.0",
                "buildCommit": "2476d66abc1234",
                "builtAt": "2026-12-27T07:00:00Z",
                "protocolVersion": HubProtocolConstants.protocolVersion,
                "minClientVersion": current.minClient,
                "capabilities": [HubProtocolConstants.workspaceCapability],
                "wsPath": "/api/hub/v1/ws",
                "serverTimeMs": current.serverTimeMs
            ])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let profile = HubProfile(
            hubId: "hub-alpha",
            accountId: "acc-1",
            displayName: "Alpha",
            endpointUrl: "https://\(host)"
        )
        let client = try HubApiClient(
            profile: profile,
            store: store,
            session: makeMockSession(),
            clientVersion: "0.27.0",
            nowMs: { baseClientNow }
        )

        // -800ms passes
        let info800 = try await client.probe()
        XCTAssertEqual(info800.hubVersion, "0.27.0")
        XCTAssertEqual(info800.buildCommit, "2476d66abc1234")
        let offset800 = await client.currentClockOffsetMs
        XCTAssertEqual(offset800, -800)

        // +5s and -5s pass
        fixture.withLock { $0.serverTimeMs = baseClientNow + 5_000 }
        _ = try await client.probe()
        let offsetPlus5 = await client.currentClockOffsetMs
        XCTAssertEqual(offsetPlus5, 5_000)

        fixture.withLock { $0.serverTimeMs = baseClientNow - 5_000 }
        _ = try await client.probe()
        let offsetMinus5 = await client.currentClockOffsetMs
        XCTAssertEqual(offsetMinus5, -5_000)

        // +120s and -120s rejected
        for skew: Int64 in [120_000, -120_000] {
            fixture.withLock { $0.serverTimeMs = baseClientNow + skew }
            do {
                _ = try await client.probe()
                XCTFail("Expected clockSkewExceeded for skew \(skew)ms")
            } catch let error as HubClientError {
                XCTAssertEqual(error, .clockSkewExceeded(offsetMs: skew))
            }
        }

        // minClientVersion 0.28.0 blocks 0.27.0 client
        fixture.withLock {
            $0.serverTimeMs = baseClientNow
            $0.minClient = "0.28.0"
        }
        do {
            _ = try await client.probe()
            XCTFail("Expected clientVersionUnsupported")
        } catch let error as HubClientError {
            XCTAssertEqual(error, .clientVersionUnsupported(client: "0.27.0", minimum: "0.28.0"))
        }
        let blocked = await client.state.blocked
        XCTAssertTrue(blocked)
    }

    // MARK: - 2. Pairing (Minimal Scopes + On-Demand attachment:read) & Refresh 4401/4403

    func testPairingMinimalScopesAndRefreshRotationSemantics() async throws {
        let host = "hub-auth-test.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        struct AuthFixture {
            var lastRequestedScopes: [String] = []
            var previewsAttempt = 0
            var refreshShouldFail4401 = false
            var roomSnapshotReturns4403 = false
            var seenAuthAfterRefresh: String?
        }
        let fixture = LockedBox(AuthFixture())

        HubMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-auth",
                    "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [HubProtocolConstants.workspaceCapability],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/pairing/complete") {
                let body = hubTestBodyJSON(from: request) ?? [:]
                let scopes = (body["requestedScopes"] as? [String]) ?? []
                fixture.withLock { $0.lastRequestedScopes = scopes }
                return try hubTestJSONResponse(url: request.url!, status: 201, body: [
                    "ok": true,
                    "hubId": "hub-auth",
                    "accessToken": "tok-access-1",
                    "refreshToken": "tok-refresh-1",
                    "device": [
                        "deviceId": "dev-ios-1",
                        "accountId": "acc-a",
                        "deviceKeyFingerprint": "fp-ios-1",
                        "createdAtMs": now,
                        "accessExpiresAtMs": now + 300_000,
                        "scopes": scopes
                    ]
                ])
            }
            if path.hasSuffix("/sessions/refresh") {
                let shouldFail = fixture.withLock { $0.refreshShouldFail4401 }
                if shouldFail {
                    return try hubTestJSONResponse(url: request.url!, status: 401, body: [
                        "ok": false,
                        "code": "DEVICE_REVOKED",
                        "message": "device revoked"
                    ])
                }
                return try hubTestJSONResponse(url: request.url!, status: 200, body: [
                    "ok": true,
                    "hubId": "hub-auth",
                    "accessToken": "tok-access-2",
                    "refreshToken": "tok-refresh-2",
                    "device": [
                        "deviceId": "dev-ios-1",
                        "accountId": "acc-a",
                        "deviceKeyFingerprint": "fp-ios-1",
                        "lastSeenAtMs": now,
                        "accessExpiresAtMs": now + 600_000,
                        "scopes": ["sync:read", "sync:write"]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                let attempt = fixture.withLock { state -> Int in
                    state.previewsAttempt += 1
                    return state.previewsAttempt
                }
                if attempt == 1 {
                    return try hubTestJSONResponse(url: request.url!, status: 401, body: [
                        "ok": false,
                        "code": "UNAUTHORIZED"
                    ])
                }
                fixture.withLock { $0.seenAuthAfterRefresh = request.value(forHTTPHeaderField: "Authorization") }
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "previews": [
                        ["conversationId": "room-1", "title": "Room One", "unreadCount": 1],
                        ["conversationId": "room-2", "title": "Room Two", "unreadCount": 0]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-1/snapshot") {
                let forbid = fixture.withLock { $0.roomSnapshotReturns4403 }
                if forbid {
                    return try hubTestJSONResponse(url: request.url!, status: 403, body: [
                        "ok": false,
                        "code": "MEMBERSHIP_REVOKED"
                    ])
                }
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "conversationId": "room-1",
                    "title": "Room One",
                    "resumeCursor": "cur-1",
                    "messages": [
                        ["messageId": "m-1", "conversationId": "room-1", "authorId": "u-1", "text": "hello"]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-2/snapshot") {
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "conversationId": "room-2",
                    "title": "Room Two",
                    "resumeCursor": "cur-2",
                    "messages": []
                ])
            }
            return try hubTestJSONResponse(url: request.url!, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let profileB = HubProfile(hubId: "hub-beta", accountId: "acc-b", displayName: "Beta", endpointUrl: "https://hub-b.example.test")
        let grantB = HubGrant(deviceId: "dev-b", fingerprint: "fp-b", accessToken: "tok-b", refreshToken: "ref-b", accessExpiresAtMs: now + 300_000, grantedScopes: ["sync:read", "sync:write"])
        try store.saveDomain(HubDomainState(profile: profileB, grant: grantB))

        let profileA = HubProfile(hubId: "hub-auth", accountId: "acc-a", displayName: "Alpha", endpointUrl: "https://\(host)")
        let clientA = try HubApiClient(profile: profileA, store: store, session: makeMockSession(), nowMs: { now })

        // Default pairing requests minimal scopes only (no attachment:read)
        let grant1 = try await clientA.pair(pairingToken: "synthetic-pair-ticket-1")
        XCTAssertEqual(fixture.withLock { $0.lastRequestedScopes }, ["sync:read", "sync:write"])
        XCTAssertFalse(grant1.hasAttachmentRead)
        do {
            try await clientA.requireAttachmentReadScope()
            XCTFail("Expected attachmentScopeRequired when attachment:read was not requested")
        } catch let error as HubClientError {
            XCTAssertEqual(error, .attachmentScopeRequired)
        }

        // Normal 401 on /conversations/previews preserves credentials and rotates once
        let previews = try await clientA.fetchConversationPreviews()
        XCTAssertEqual(previews.count, 2)
        XCTAssertEqual(fixture.withLock { $0.seenAuthAfterRefresh }, "Bearer tok-access-2")
        let rotatedToken = await clientA.state.grant?.accessToken
        XCTAssertEqual(rotatedToken, "tok-access-2")

        // 403 / MEMBERSHIP_REVOKED on room-1 clears ONLY room-1
        _ = try await clientA.fetchConversationSnapshot(conversationId: "room-1")
        _ = try await clientA.fetchConversationSnapshot(conversationId: "room-2")
        fixture.withLock { $0.roomSnapshotReturns4403 = true }
        do {
            _ = try await clientA.fetchConversationSnapshot(conversationId: "room-1")
            XCTFail("Expected membershipRevoked")
        } catch let error as HubClientError {
            XCTAssertEqual(error, .membershipRevoked(conversationId: "room-1"))
        }
        let stateAfter403 = await clientA.state
        XCTAssertNotNil(stateAfter403.grant)
        XCTAssertNil(stateAfter403.snapshots["room-1"])
        XCTAssertNotNil(stateAfter403.snapshots["room-2"])

        // Refresh 401 / device_revoked clears ONLY domain A, never domain B
        fixture.withLock { $0.refreshShouldFail4401 = true }
        do {
            _ = try await clientA.refreshSession()
            XCTFail("Expected deviceRevoked")
        } catch let error as HubClientError {
            if case .deviceRevoked = error {} else { XCTFail("Unexpected error: \(error)") }
        }
        let grantAAfterRevoke = await clientA.state.grant
        XCTAssertNil(grantAAfterRevoke)
        XCTAssertEqual(store.loadDomain(hubId: "hub-beta", accountId: "acc-b")?.grant, grantB)

        // Opt-in on-demand attachment:read scope
        let grantWithAttach = try await clientA.pair(pairingToken: "synthetic-pair-ticket-2", includeAttachmentRead: true)
        XCTAssertEqual(fixture.withLock { $0.lastRequestedScopes }, ["sync:read", "sync:write", "attachment:read"])
        XCTAssertTrue(grantWithAttach.hasAttachmentRead)
        try await clientA.requireAttachmentReadScope()
    }

    // MARK: - 3. Workspace Membership Server `rev_<uuid>` & Fail-Closed

    func testWorkspaceMembershipServerRevisionAndFailClosed() async throws {
        let host = "hub-policy-test.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        struct PolicyFixture {
            var mismatchAccount = false
            var capturedIdempotencyKey: String?
        }
        let fixture = LockedBox(PolicyFixture())

        HubMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-pol",
                    "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [HubProtocolConstants.workspaceCapability],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/workspace/membership") {
                let mismatch = fixture.withLock { state -> Bool in
                    state.capturedIdempotencyKey = request.value(forHTTPHeaderField: "Idempotency-Key")
                    return state.mismatchAccount
                }
                let payload: [String: Any] = mismatch
                    ? [
                        "ok": true,
                        "accountId": "acc-attacker",
                        "workspaceMode": "shared_workspace",
                        "workspaceId": "ws-board",
                        "denied": [],
                        "revision": "rev_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
                    ]
                    : [
                        "ok": true,
                        "accountId": "acc-pol",
                        "workspaceMode": "shared_workspace",
                        "workspaceId": "ws-board",
                        "denied": ["GROUP"],
                        "revision": "rev_11223344-5566-7788-99aa-bbccddeeff00"
                    ]
                return try hubTestJSONResponse(url: request.url!, body: payload)
            }
            return try hubTestJSONResponse(url: request.url!, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let profile = HubProfile(hubId: "hub-pol", accountId: "acc-pol", displayName: "Pol", endpointUrl: "https://\(host)")
        let grant = HubGrant(deviceId: "dev-p", fingerprint: "fp-p", accessToken: "tok-p", refreshToken: "ref-p", accessExpiresAtMs: now + 300_000, grantedScopes: ["sync:read", "sync:write"])
        try store.saveDomain(HubDomainState(profile: profile, grant: grant))

        let client = try HubApiClient(profile: profile, store: store, session: makeMockSession(), nowMs: { now })

        // Valid Rust server-generated `rev_<uuid>` differs from client Idempotency-Key and persists atomically
        let rev = try await client.confirmWorkspaceMembership(workspaceId: "ws-board", denied: [.group])
        XCTAssertEqual(rev, "rev_11223344-5566-7788-99aa-bbccddeeff00")
        let idem = fixture.withLock { $0.capturedIdempotencyKey }
        XCTAssertNotNil(idem)
        XCTAssertNotEqual(idem, rev)
        let confirmedState = await client.state
        XCTAssertEqual(confirmedState.appliedRevision, rev)
        XCTAssertEqual(confirmedState.profile.revision, rev)
        XCTAssertTrue(confirmedState.isCrossAccountAuthorized)

        // Mismatch -> fail-closed while preserving session grant
        fixture.withLock { $0.mismatchAccount = true }
        do {
            _ = try await client.confirmWorkspaceMembership(workspaceId: "ws-board", denied: [])
            XCTFail("Expected policyConfirmationMismatch")
        } catch let error as HubClientError {
            if case .policyConfirmationMismatch = error {} else { XCTFail("Unexpected error: \(error)") }
        }
        let failClosedState = await client.state
        XCTAssertNil(failClosedState.appliedRevision)
        XCTAssertFalse(failClosedState.isCrossAccountAuthorized)
        XCTAssertEqual(failClosedState.grant, grant)
    }

    // MARK: - 4. WebSocket `__hub__` & Cross-Room Config Events + Illegal hubId Rejection

    func testWebSocketConfigEventsDoNotDisconnectAndRejectsIllegalHubId() throws {
        let readyFrame = #"{"type":"ws.ready","hubId":"hub-1","accountId":"acc-1","deviceId":"dev-1","protocolVersion":"hub-protocol/1.0","latestConfigSeq":42}"#
        let readySignal = HubWsFrameParser.parse(
            text: readyFrame,
            expectedHubId: "hub-1",
            expectedAccountId: "acc-1",
            expectedDeviceId: "dev-1",
            subscribedConversationId: "room-a"
        )
        XCTAssertEqual(readySignal, .ready(hubId: "hub-1", accountId: "acc-1", deviceId: "dev-1", latestConfigSeq: 42))
        XCTAssertFalse(readySignal.isTerminal)

        let globalConfigFrame = #"{"type":"event","hubId":"hub-1","conversationId":"__hub__","configSeq":43,"event":{"eventId":"ev-1","conversationId":"__hub__","type":"config.changed","visibleSeq":43,"payload":{}}}"#
        let globalSignal = HubWsFrameParser.parse(
            text: globalConfigFrame,
            expectedHubId: "hub-1",
            expectedAccountId: "acc-1",
            expectedDeviceId: "dev-1",
            subscribedConversationId: "room-a"
        )
        XCTAssertEqual(globalSignal, .configRefreshRequired(conversationId: "__hub__", eventType: "config.changed", configSeq: 43))
        XCTAssertFalse(globalSignal.isTerminal)

        for cfgType in ["bot.updated", "conversation.updated"] {
            let crossRoomFrame = """
            {"type":"event","hubId":"hub-1","conversationId":"room-other","configSeq":44,"event":{"eventId":"ev-2","conversationId":"room-other","type":"\(cfgType)","visibleSeq":44,"payload":{}}}
            """
            let sig = HubWsFrameParser.parse(
                text: crossRoomFrame,
                expectedHubId: "hub-1",
                expectedAccountId: "acc-1",
                expectedDeviceId: "dev-1",
                subscribedConversationId: "room-a"
            )
            XCTAssertEqual(sig, .configRefreshRequired(conversationId: "room-other", eventType: cfgType, configSeq: 44))
            XCTAssertFalse(sig.isTerminal)
        }

        let badHubFrame = #"{"type":"event","hubId":"hub-evil","conversationId":"__hub__","event":{"conversationId":"__hub__","type":"config.changed"}}"#
        let badHubSignal = HubWsFrameParser.parse(
            text: badHubFrame,
            expectedHubId: "hub-1",
            expectedAccountId: "acc-1",
            expectedDeviceId: "dev-1",
            subscribedConversationId: "room-a"
        )
        XCTAssertEqual(badHubSignal, .disconnected(reason: "hub_id_mismatch"))
        XCTAssertTrue(badHubSignal.isTerminal)

        XCTAssertEqual(HubWsFrameParser.classifyCloseCode(4401, reason: "device_revoked"), .deviceRevoked(reason: "device_revoked"))
        XCTAssertEqual(HubWsFrameParser.classifyCloseCode(4401, reason: "token_expired"), .disconnected(reason: "ws_4401_token_expired"))
        XCTAssertEqual(HubWsFrameParser.classifyCloseCode(4403, reason: "forbidden"), .membershipRevoked(reason: "forbidden"))

        let profile = HubProfile(hubId: "hub-1", accountId: "acc-1", displayName: "One", endpointUrl: "https://hub.example.test")
        let req = try HubWebSocketClient.makeWebSocketRequest(
            profile: profile,
            ticket: "synthetic-ws-ticket",
            conversationId: "room-a",
            afterCursor: "cur-9"
        )
        XCTAssertEqual(req.value(forHTTPHeaderField: "X-Hub-Ws-Ticket"), "synthetic-ws-ticket")
        XCTAssertEqual(req.url?.scheme, "wss")
        XCTAssertFalse(req.url?.absoluteString.contains("synthetic-ws-ticket") ?? true)
    }

    // MARK: - 5. Multi-Hub Domain Isolation & Offline Queue Idempotency + 4-Tuple Routing

    func testMultiHubIsolationAndOfflineQueueIdempotency() async throws {
        let host = "hub-queue-test.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        struct QueueFixture {
            var idempotencyKeys: [String] = []
            var mentionsCount = 0
        }
        let fixture = LockedBox(QueueFixture())

        HubMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/conversations/room-g/messages") {
                let idem = request.value(forHTTPHeaderField: "Idempotency-Key") ?? ""
                let body = hubTestBodyJSON(from: request) ?? [:]
                let mentions = (body["mentions"] as? [[String: Any]]) ?? []
                fixture.withLock {
                    $0.idempotencyKeys.append(idem)
                    $0.mentionsCount = mentions.count
                }
                return try hubTestJSONResponse(url: request.url!, status: 201, body: [
                    "ok": true,
                    "deduplicated": false,
                    "data": ["messageId": "srv-msg-1"]
                ])
            }
            return try hubTestJSONResponse(url: request.url!, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let pA = HubProfile(hubId: "hub-1", accountId: "acc-a", displayName: "A", endpointUrl: "https://\(host)")
        let pB = HubProfile(hubId: "hub-1", accountId: "acc-b", displayName: "B", endpointUrl: "https://\(host)")
        let gA = HubGrant(deviceId: "dev-a", fingerprint: "fp-a", accessToken: "tok-a", refreshToken: "ref-a", accessExpiresAtMs: now + 300_000, grantedScopes: ["sync:read", "sync:write"])
        let gB = HubGrant(deviceId: "dev-b", fingerprint: "fp-b", accessToken: "tok-b", refreshToken: "ref-b", accessExpiresAtMs: now + 300_000, grantedScopes: ["sync:read", "sync:write"])
        try store.saveDomain(HubDomainState(profile: pA, grant: gA))
        try store.saveDomain(HubDomainState(profile: pB, grant: gB))

        let clientA = try HubApiClient(profile: pA, store: store, session: makeMockSession(), nowMs: { now })
        let route1 = HubBotRoute(hubId: "hub-1", providerId: "grok", accountId: "acc-a", botId: "bot-same-name-1")
        let route2 = HubBotRoute(hubId: "hub-1", providerId: "grok", accountId: "acc-b", botId: "bot-same-name-1")
        XCTAssertNotEqual(route1.routeKey, route2.routeKey)

        let m1 = try await clientA.enqueueMessage(conversationId: "room-g", text: "Hello team", clientMessageId: "cmid-001", mentions: [route1, route2, route1])
        let m2 = try await clientA.enqueueMessage(conversationId: "room-g", text: "Hello team", clientMessageId: "cmid-001", mentions: [route1, route2])
        XCTAssertEqual(m1.clientMessageId, m2.clientMessageId)
        let queueCount = await clientA.state.queue.count
        XCTAssertEqual(queueCount, 1)
        XCTAssertEqual(store.loadDomain(hubId: "hub-1", accountId: "acc-b")?.queue.count, 0)

        let outcomes = try await clientA.flushPendingQueue()
        XCTAssertEqual(outcomes.count, 1)
        XCTAssertEqual(outcomes.first?.clientMessageId, "cmid-001")
        let snap = fixture.withLock { $0 }
        XCTAssertEqual(snap.idempotencyKeys, ["cmid-001"])
        XCTAssertEqual(snap.mentionsCount, 2)

        store.removeDomain(hubId: "hub-1", accountId: "acc-a")
        XCTAssertNil(store.loadDomain(hubId: "hub-1", accountId: "acc-a"))
        XCTAssertEqual(store.loadDomain(hubId: "hub-1", accountId: "acc-b")?.grant, gB)
    }

    // MARK: - 6. Transport Security Rejects Cleartext Non-Loopback HTTP

    func testTransportSecurityRejectsCleartextRemoteHttpAndQuerySecrets() throws {
        XCTAssertThrowsError(try HubTransportSecurity.validateEndpointURL("http://192.168.1.50:18852", allowLoopback: false))
        XCTAssertThrowsError(try HubTransportSecurity.validateEndpointURL("http://192.168.1.50:18852", allowLoopback: true))
        XCTAssertThrowsError(try HubTransportSecurity.validateEndpointURL("http://hub.example.com", allowLoopback: true))

        XCTAssertThrowsError(try HubTransportSecurity.validateEndpointURL("http://127.0.0.1:18852", allowLoopback: false))
        XCTAssertNoThrow(try HubTransportSecurity.validateEndpointURL("http://127.0.0.1:18852", allowLoopback: true))
        XCTAssertNoThrow(try HubTransportSecurity.validateEndpointURL("https://hub.example.com", allowLoopback: false))

        XCTAssertThrowsError(try HubTransportSecurity.validateEndpointURL("https://user:pass@hub.example.com", allowLoopback: false))
        XCTAssertThrowsError(try HubTransportSecurity.validateWebSocketURL(URL(string: "ws://hub.example.com/api/hub/v1/ws")!, allowLoopback: true))
        XCTAssertThrowsError(try HubTransportSecurity.validateWebSocketURL(URL(string: "wss://hub.example.com/api/hub/v1/ws?ticket=leak")!, allowLoopback: false))
        XCTAssertNoThrow(try HubTransportSecurity.validateWebSocketURL(URL(string: "wss://hub.example.com/api/hub/v1/ws?conversationId=room-1")!, allowLoopback: false))
    }

    // MARK: - 7. Rust Hub Wire Contract Parsing & Cross-Room Snapshot Injection Protection

    func testRustHubWireContractFieldsAndCrossRoomSnapshotRejection() async throws {
        let host = "hub-wire-test.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        struct WireFixture {
            var injectCrossRoomId = false
            var injectCrossHubId = false
        }
        let fixture = LockedBox(WireFixture())

        HubMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-wire",
                    "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [HubProtocolConstants.workspaceCapability],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                // Exact Rust LightweightConversationPreview wire fields (`lastActivityAtMs`, no `updatedAtMs`).
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "previews": [
                        [
                            "conversationId": "room-board",
                            "kind": "group",
                            "title": "AI Boardroom",
                            "lastMessagePreview": "Summary ready",
                            "lastActivityAtMs": now - 1_500,
                            "unreadCount": 3,
                            "pinned": true
                        ]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-board/snapshot") {
                let state = fixture.withLock { $0 }
                let nestedConvId = state.injectCrossRoomId ? "room-other-injected" : "room-board"
                var conversationObj: [String: Any] = [
                    "conversationId": nestedConvId,
                    "title": "AI Boardroom",
                    "kind": "group"
                ]
                if state.injectCrossHubId {
                    conversationObj["hubId"] = "hub-attacker"
                } else {
                    conversationObj["hubId"] = "hub-wire"
                }
                // Exact Rust ConversationSnapshot + HubMessage wire fields (nested `conversation.title`, `authorDisplayName`, `authorKind`).
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "conversation": conversationObj,
                    "resumeCursor": "cur-rust-99",
                    "messages": [
                        [
                            "messageId": "msg-rust-1",
                            "conversationId": "room-board",
                            "authorId": "bot-grok-1",
                            "authorDisplayName": "Grok Strategist",
                            "authorKind": "bot",
                            "text": "Proposal verified.",
                            "createdAtMs": now - 1_000
                        ]
                    ]
                ])
            }
            return try hubTestJSONResponse(url: request.url!, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let profile = HubProfile(hubId: "hub-wire", accountId: "acc-w", displayName: "Wire", endpointUrl: "https://\(host)")
        let grant = HubGrant(deviceId: "dev-w", fingerprint: "fp-w", accessToken: "tok-w", refreshToken: "ref-w", accessExpiresAtMs: now + 300_000, grantedScopes: ["sync:read", "sync:write"])
        try store.saveDomain(HubDomainState(profile: profile, grant: grant))

        let client = try HubApiClient(profile: profile, store: store, session: makeMockSession(), nowMs: { now })

        let previews = try await client.fetchConversationPreviews()
        XCTAssertEqual(previews.count, 1)
        XCTAssertEqual(previews[0].updatedAtMs, now - 1_500)

        let snap = try await client.fetchConversationSnapshot(conversationId: "room-board")
        XCTAssertEqual(snap.title, "AI Boardroom")
        XCTAssertEqual(snap.resumeCursor, "cur-rust-99")
        XCTAssertEqual(snap.messages.count, 1)
        XCTAssertEqual(snap.messages[0].authorName, "Grok Strategist")
        XCTAssertEqual(snap.messages[0].role, "bot")

        // Cross-room snapshot injection must be rejected
        fixture.withLock { $0.injectCrossRoomId = true }
        do {
            _ = try await client.fetchConversationSnapshot(conversationId: "room-board")
            XCTFail("Expected malformedResponse on mismatched conversation.conversationId")
        } catch HubClientError.malformedResponse {
            // Expected
        }

        // Cross-hub snapshot injection must be rejected
        fixture.withLock {
            $0.injectCrossRoomId = false
            $0.injectCrossHubId = true
        }
        do {
            _ = try await client.fetchConversationSnapshot(conversationId: "room-board")
            XCTFail("Expected hubIdentityMismatch on mismatched conversation.hubId")
        } catch HubClientError.hubIdentityMismatch {
            // Expected
        }
    }

    // MARK: - 8. HubStore Stream Signal Safety (No WS Rebuild on roomEvent; No Outbox Flush on configRefreshRequired)

    @MainActor
    func testHubStoreRoomEventDoesNotReconnectAndConfigEventDoesNotFlushQueue() async throws {
        let host = "hub-store-signals.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        struct SignalFixture {
            var wsTicketCalls = 0
            var snapshotCalls = 0
            var previewCalls = 0
            var messagePostCalls = 0
        }
        let fixture = LockedBox(SignalFixture())

        HubMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-sig",
                    "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [HubProtocolConstants.workspaceCapability],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/ws/tickets") {
                fixture.withLock { $0.wsTicketCalls += 1 }
                return try hubTestJSONResponse(url: request.url!, status: 201, body: ["ok": true, "ticket": "t-1"])
            }
            if path.hasSuffix("/conversations/previews") {
                fixture.withLock { $0.previewCalls += 1 }
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "previews": [
                        [
                            "conversationId": "room-live",
                            "kind": "group",
                            "title": "Live Room Updated",
                            "lastActivityAtMs": now,
                            "unreadCount": 1
                        ]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-live/snapshot") {
                fixture.withLock { $0.snapshotCalls += 1 }
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "conversation": [
                        "conversationId": "room-live",
                        "hubId": "hub-sig",
                        "title": "Live Room",
                        "kind": "group"
                    ],
                    "resumeCursor": "cur-live-2",
                    "messages": [
                        [
                            "messageId": "m-live-2",
                            "conversationId": "room-live",
                            "authorId": "bot-1",
                            "authorDisplayName": "Muse",
                            "authorKind": "bot",
                            "text": "Incremental update"
                        ]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-live/messages") {
                fixture.withLock { $0.messagePostCalls += 1 }
                return try hubTestJSONResponse(url: request.url!, status: 201, body: ["ok": true, "data": ["messageId": "srv-1"]])
            }
            return try hubTestJSONResponse(url: request.url!, status: 404, body: ["ok": false])
        }

        let domainStore = HubDomainStore(backend: InMemoryHubSecretStore())
        let profile = HubProfile(hubId: "hub-sig", accountId: "acc-s", displayName: "Sig", endpointUrl: "https://\(host)")
        let grant = HubGrant(deviceId: "dev-s", fingerprint: "fp-s", accessToken: "tok-s", refreshToken: "ref-s", accessExpiresAtMs: now + 300_000, grantedScopes: ["sync:read", "sync:write"])
        let queued = HubPendingMessage(clientMessageId: "cmid-pending-1", conversationId: "room-live", text: "Queued offline draft")
        try domainStore.saveDomain(HubDomainState(profile: profile, grant: grant, queue: [queued]))
        domainStore.setActiveDomainKey(profile.domainKey)

        let hubStore = HubStore(domainStore: domainStore, session: makeMockSession(), nowMs: { now })
        hubStore.selectedConversationId = "room-live"

        // Mark stream ready
        await hubStore.handleStreamSignal(.ready(hubId: "hub-sig", accountId: "acc-s", deviceId: "dev-s", latestConfigSeq: 1), for: profile, conversationId: "room-live")
        XCTAssertEqual(hubStore.connectionStatus, .connected)

        // 1. Receiving .roomEvent for the currently open room must refresh snapshot ONLY without re-issuing /ws/tickets
        await hubStore.handleStreamSignal(
            .roomEvent(conversationId: "room-live", eventType: "message.created", eventId: "ev-1", cursor: "cur-live-2"),
            for: profile,
            conversationId: "room-live"
        )
        let afterRoomEvent = fixture.withLock { $0 }
        XCTAssertEqual(afterRoomEvent.snapshotCalls, 1)
        XCTAssertEqual(afterRoomEvent.wsTicketCalls, 0, "roomEvent must NOT tear down and reconnect WS")
        XCTAssertEqual(afterRoomEvent.messagePostCalls, 0)
        XCTAssertEqual(hubStore.connectionStatus, .connected)
        XCTAssertEqual(hubStore.activeSnapshot?.title, "Live Room")
        XCTAssertEqual(hubStore.activeSnapshot?.messages.first?.authorName, "Muse")

        // 2. Receiving .configRefreshRequired (__hub__) must refresh previews ONLY without flushing pending outbox or rebuilding WS
        await hubStore.handleStreamSignal(
            .configRefreshRequired(conversationId: "__hub__", eventType: "config.changed", configSeq: 2),
            for: profile,
            conversationId: "room-live"
        )
        let afterConfigEvent = fixture.withLock { $0 }
        XCTAssertEqual(afterConfigEvent.previewCalls, 1)
        XCTAssertEqual(afterConfigEvent.messagePostCalls, 0, "Passive config broadcast must NOT flush pending queue")
        XCTAssertEqual(afterConfigEvent.wsTicketCalls, 0, "Passive config broadcast must NOT reconnect WS")
        XCTAssertEqual(hubStore.configRefreshCount, 1)
        XCTAssertEqual(hubStore.connectionStatus, .connected)
        XCTAssertEqual(hubStore.activeDomain?.queue.count, 1, "Pending offline message must remain queued")
        XCTAssertEqual(hubStore.activeDomain?.previews.first?.title, "Live Room Updated")
    }

    // MARK: - 9. Config Events (`afterConfigSeq`) Paging, Full-Refresh Fallback & Queue Preservation

    func testConfigEventsAfterConfigSeqPagingAndFullRefreshFallback() async throws {
        let host = "hub-config-delta.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        struct ConfigFixture {
            var queries: [String] = []
            var mode: String = "paged" // "paged" | "fullRefresh" | "error"
            var previewsShouldFail = false
            var messagePosts = 0
        }
        let fixture = LockedBox(ConfigFixture())

        HubMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            let query = request.url?.query ?? ""
            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-cfg",
                    "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [HubProtocolConstants.workspaceCapability],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/config/events") {
                let mode = fixture.withLock { state -> String in
                    state.queries.append(query)
                    return state.mode
                }
                if mode == "error" {
                    return try hubTestJSONResponse(url: request.url!, status: 500, body: ["ok": false, "code": "INTERNAL"])
                }
                if mode == "fullRefresh" {
                    return try hubTestJSONResponse(url: request.url!, body: [
                        "ok": true,
                        "latestConfigSeq": 9,
                        "minRetainedConfigSeq": 5,
                        "requiresFullRefresh": true,
                        "hasMore": false,
                        "events": []
                    ])
                }
                if query.contains("afterConfigSeq=0") {
                    return try hubTestJSONResponse(url: request.url!, body: [
                        "ok": true,
                        "latestConfigSeq": 3,
                        "minRetainedConfigSeq": 1,
                        "requiresFullRefresh": false,
                        "hasMore": true,
                        "events": [
                            ["eventId": "ce-1", "conversationId": "__hub__", "visibleSeq": 1, "type": "bot.updated", "payload": [:]],
                            ["eventId": "ce-2", "conversationId": "__hub__", "visibleSeq": 2, "type": "config.changed", "payload": [:]]
                        ]
                    ])
                }
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "latestConfigSeq": 3,
                    "minRetainedConfigSeq": 1,
                    "requiresFullRefresh": false,
                    "hasMore": false,
                    "events": [
                        ["eventId": "ce-3", "conversationId": "__hub__", "visibleSeq": 3, "type": "conversation.updated", "payload": [:]]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                let shouldFail = fixture.withLock { $0.previewsShouldFail }
                if shouldFail {
                    throw URLError(.networkConnectionLost)
                }
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "previews": [
                        ["conversationId": "room-cfg", "kind": "group", "title": "Config Room", "unreadCount": 2, "lastActivityAtMs": now]
                    ]
                ])
            }
            if path.hasSuffix("/messages") {
                fixture.withLock { $0.messagePosts += 1 }
                return try hubTestJSONResponse(url: request.url!, status: 201, body: ["ok": true, "data": ["messageId": "m"]])
            }
            return try hubTestJSONResponse(url: request.url!, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let profile = HubProfile(hubId: "hub-cfg", accountId: "acc-c", displayName: "Cfg", endpointUrl: "https://\(host)")
        let grant = HubGrant(deviceId: "dev-c", fingerprint: "fp-c", accessToken: "tok-c", refreshToken: "ref-c", accessExpiresAtMs: now + 300_000, grantedScopes: ["sync:read", "sync:write"])
        let queued = HubPendingMessage(clientMessageId: "cmid-cfg-1", conversationId: "room-cfg", text: "Keep queued")
        try store.saveDomain(HubDomainState(profile: profile, grant: grant, queue: [queued]))

        let client = try HubApiClient(profile: profile, store: store, session: makeMockSession(), nowMs: { now })

        // 1. Paged config catch-up uses `afterConfigSeq` (never `afterSeq`) and commits lastConfigSeq=3 after previews succeed
        let previews1 = try await client.pullConfigEventsAndRefreshPreviews()
        XCTAssertEqual(previews1.count, 1)
        let seq1 = await client.state.lastConfigSeq
        XCTAssertEqual(seq1, 3)
        let queries1 = fixture.withLock { $0.queries }
        XCTAssertTrue(queries1.allSatisfy { $0.contains("afterConfigSeq=") && !$0.contains("afterSeq=") })
        XCTAssertTrue(queries1.contains { $0.contains("afterConfigSeq=0") })
        XCTAssertTrue(queries1.contains { $0.contains("afterConfigSeq=2") })

        // 2. requiresFullRefresh=true + previews failure MUST NOT advance lastConfigSeq
        fixture.withLock {
            $0.mode = "fullRefresh"
            $0.previewsShouldFail = true
        }
        do {
            _ = try await client.pullConfigEventsAndRefreshPreviews()
            XCTFail("Expected previews failure")
        } catch {
            // Expected network error
        }
        let seqAfterFail = await client.state.lastConfigSeq
        XCTAssertEqual(seqAfterFail, 3, "lastConfigSeq must not commit before previews succeeds")

        // 3. Once previews recovers, requiresFullRefresh commits lastConfigSeq=9 and never flushes outbox
        fixture.withLock { $0.previewsShouldFail = false }
        _ = try await client.pullConfigEventsAndRefreshPreviews()
        let seqAfterRecovery = await client.state.lastConfigSeq
        XCTAssertEqual(seqAfterRecovery, 9)
        let queueCount = await client.state.queue.count
        XCTAssertEqual(queueCount, 1)
        XCTAssertEqual(fixture.withLock { $0.messagePosts }, 0)

        // 4. config/events 500 safely falls back to previews and preserves lastConfigSeq=9
        fixture.withLock { $0.mode = "error" }
        let previewsFallback = try await client.pullConfigEventsAndRefreshPreviews()
        XCTAssertEqual(previewsFallback.count, 1)
        let seqAfterError = await client.state.lastConfigSeq
        XCTAssertEqual(seqAfterError, 9)
    }

    // MARK: - 10. Conversation Events (`afterCursor`) Delta Merge, Edit/Delete Patches & Snapshot Fallback

    func testConversationEventsDeltaMergePatchesAndSnapshotFallback() async throws {
        let host = "hub-delta-events.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        struct DeltaFixture {
            var eventQueries: [String] = []
            var snapshotCalls = 0
            var eventsResponse: [String: Any] = [:]
            var wsTickets = 0
        }
        let fixture = LockedBox(DeltaFixture())

        HubMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            let query = request.url?.query ?? ""
            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-d",
                    "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [HubProtocolConstants.workspaceCapability],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/ws/tickets") {
                fixture.withLock { $0.wsTickets += 1 }
                return try hubTestJSONResponse(url: request.url!, status: 201, body: ["ok": true, "ticket": "t-delta"])
            }
            if path.hasSuffix("/conversations/room-d/snapshot") {
                fixture.withLock { $0.snapshotCalls += 1 }
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "conversation": [
                        "conversationId": "room-d",
                        "hubId": "hub-d",
                        "accountId": "acc-d",
                        "kind": "group",
                        "title": "Delta Room"
                    ],
                    "resumeCursor": "cur-snap-1",
                    "messages": [
                        [
                            "messageId": "m-1",
                            "conversationId": "room-d",
                            "authorId": "u-1",
                            "text": "original",
                            "seq": 1,
                            "version": 1
                        ]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-d/events") {
                let body = fixture.withLock { state -> [String: Any] in
                    state.eventQueries.append(query)
                    return state.eventsResponse
                }
                return try hubTestJSONResponse(url: request.url!, body: body)
            }
            return try hubTestJSONResponse(url: request.url!, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let profile = HubProfile(hubId: "hub-d", accountId: "acc-d", displayName: "Delta", endpointUrl: "https://\(host)")
        let grant = HubGrant(deviceId: "dev-d", fingerprint: "fp-d", accessToken: "tok-d", refreshToken: "ref-d", accessExpiresAtMs: now + 300_000, grantedScopes: ["sync:read", "sync:write"])
        try store.saveDomain(HubDomainState(profile: profile, grant: grant))

        let client = try HubApiClient(profile: profile, store: store, session: makeMockSession(), nowMs: { now })

        // Initial sync loads snapshot (no cached cursor yet)
        let snap1 = try await client.syncConversation(conversationId: "room-d")
        XCTAssertEqual(snap1.messages.count, 1)
        XCTAssertEqual(fixture.withLock { $0.snapshotCalls }, 1)

        // 1. Delta merge: duplicate message.created dedup + message.edited (monotonic v2) + message.deleted + cursor.acked
        fixture.withLock {
            $0.eventsResponse = [
                "ok": true,
                "conversationId": "room-d",
                "opaqueCursor": "cur-delta-2",
                "requiresSnapshot": false,
                "hasMore": false,
                "events": [
                    [
                        "visibleSeq": 4,
                        "conversationId": "room-d",
                        "type": "message.created",
                        "payload": ["messageId": "m-2", "authorId": "bot-1", "text": "created once", "version": 1]
                    ],
                    [
                        "visibleSeq": 5,
                        "conversationId": "room-d",
                        "type": "message.created",
                        "payload": ["messageId": "m-2", "authorId": "bot-1", "text": "created once", "version": 1]
                    ],
                    [
                        "visibleSeq": 6,
                        "conversationId": "room-d",
                        "type": "message.edited",
                        "payload": ["messageId": "m-1", "previousVersion": 1, "version": 2, "text": "edited v2"]
                    ],
                    [
                        "visibleSeq": 7,
                        "conversationId": "room-d",
                        "type": "message.deleted",
                        "payload": ["messageId": "m-2", "deletedBy": "acc-d", "reason": "retracted"]
                    ],
                    [
                        "visibleSeq": 8,
                        "conversationId": "room-d",
                        "type": "cursor.acked",
                        "payload": ["deviceId": "dev-d", "lastAckedSeq": 1, "lastReadSeq": 1]
                    ]
                ]
            ]
        }

        let afterDelta = try await client.syncConversation(conversationId: "room-d")
        XCTAssertEqual(fixture.withLock { $0.snapshotCalls }, 1, "Delta path must not fall back to snapshot")
        XCTAssertEqual(fixture.withLock { $0.eventQueries.last }, "afterCursor=cur-snap-1")
        XCTAssertEqual(afterDelta.resumeCursor, "cur-delta-2")
        XCTAssertEqual(afterDelta.messages.count, 2, "Duplicate messageId must deduplicate")
        XCTAssertEqual(afterDelta.messages[0].text, "edited v2")
        XCTAssertEqual(afterDelta.messages[0].version, 2)
        XCTAssertTrue(afterDelta.messages[1].isDeleted)
        XCTAssertEqual(afterDelta.messages[1].text, "")

        // 2. Non-monotonic edit version (version <= existing 2) MUST fall back to /snapshot
        fixture.withLock {
            $0.eventsResponse = [
                "ok": true,
                "conversationId": "room-d",
                "opaqueCursor": "cur-bad-ver",
                "requiresSnapshot": false,
                "hasMore": false,
                "events": [
                    [
                        "visibleSeq": 9,
                        "conversationId": "room-d",
                        "type": "message.edited",
                        "payload": ["messageId": "m-1", "previousVersion": 1, "version": 2, "text": "stale edit"]
                    ]
                ]
            ]
        }
        _ = try await client.syncConversation(conversationId: "room-d")
        XCTAssertEqual(fixture.withLock { $0.snapshotCalls }, 2, "Non-monotonic edit version must trigger snapshot fallback")

        // 3. Edit with missing target messageId MUST fall back to /snapshot
        fixture.withLock {
            $0.eventsResponse = [
                "ok": true,
                "conversationId": "room-d",
                "opaqueCursor": "cur-missing",
                "requiresSnapshot": false,
                "hasMore": false,
                "events": [
                    [
                        "visibleSeq": 1,
                        "conversationId": "room-d",
                        "type": "message.edited",
                        "payload": ["messageId": "m-absent", "version": 2, "text": "ghost"]
                    ]
                ]
            ]
        }
        _ = try await client.syncConversation(conversationId: "room-d")
        XCTAssertEqual(fixture.withLock { $0.snapshotCalls }, 3)

        // 4. visibleSeq gap (1 -> 5) MUST fall back to /snapshot
        fixture.withLock {
            $0.eventsResponse = [
                "ok": true,
                "conversationId": "room-d",
                "opaqueCursor": "cur-gap",
                "requiresSnapshot": false,
                "hasMore": false,
                "events": [
                    ["visibleSeq": 1, "conversationId": "room-d", "type": "cursor.acked", "payload": [:]],
                    ["visibleSeq": 5, "conversationId": "room-d", "type": "cursor.acked", "payload": [:]]
                ]
            ]
        }
        _ = try await client.syncConversation(conversationId: "room-d")
        XCTAssertEqual(fixture.withLock { $0.snapshotCalls }, 4)

        // 5. requiresSnapshot == true MUST fall back to /snapshot
        fixture.withLock {
            $0.eventsResponse = [
                "ok": true,
                "conversationId": "room-d",
                "opaqueCursor": "cur-req",
                "requiresSnapshot": true,
                "hasMore": false,
                "events": []
            ]
        }
        _ = try await client.syncConversation(conversationId: "room-d")
        XCTAssertEqual(fixture.withLock { $0.snapshotCalls }, 5)

        // 6. HubStore .roomEvent uses delta-first without rebuilding WS
        store.setActiveDomainKey(profile.domainKey)
        let storeMockSession = makeMockSession()
        let hubStore = await MainActor.run {
            let s = HubStore(domainStore: store, session: storeMockSession, nowMs: { now })
            s.selectedConversationId = "room-d"
            return s
        }
        fixture.withLock {
            $0.eventsResponse = [
                "ok": true,
                "conversationId": "room-d",
                "opaqueCursor": "cur-store-delta",
                "requiresSnapshot": false,
                "hasMore": false,
                "events": [
                    [
                        "visibleSeq": 10,
                        "conversationId": "room-d",
                        "type": "message.created",
                        "payload": ["messageId": "m-live-delta", "authorId": "bot-2", "text": "live via delta"]
                    ]
                ]
            ]
        }
        let snapsBeforeStore = fixture.withLock { $0.snapshotCalls }
        await hubStore.handleStreamSignal(
            .roomEvent(conversationId: "room-d", eventType: "message.created", eventId: "ev-d", cursor: "cur-store-delta"),
            for: profile,
            conversationId: "room-d"
        )
        XCTAssertEqual(fixture.withLock { $0.snapshotCalls }, snapsBeforeStore, "HubStore .roomEvent should merge delta without snapshot fallback")
        XCTAssertEqual(fixture.withLock { $0.wsTickets }, 0, "HubStore .roomEvent must NEVER rebuild WS")
        let lastMsgText = await MainActor.run { hubStore.activeSnapshot?.messages.last?.text }
        XCTAssertEqual(lastMsgText, "live via delta")
    }

    // MARK: - 11. Cross-Account Shared Group Snapshot/Attachment Compatibility & Fail-Closed

    func testCrossAccountSharedGroupReadAndFailClosedBoundaries() async throws {
        let host = "hub-shared-group.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        let validPng = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D])
        let validPngBase64 = validPng.base64EncodedString()

        struct SharedFixture {
            var kind = "group"
            var creator = "peer-acc"
            var downloadOwner = "peer-acc"
            var downloadHub = "hub-sh"
            var downloadRoom = "room-sh"
            var downloadId = "att-peer-1"
            var uploadOwner = "foreign-acc"
            var attachmentRequests = 0
        }
        let fixture = LockedBox(SharedFixture())

        HubMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            let f = fixture.withLock { $0 }
            if path.hasSuffix("/conversations/room-sh/snapshot") {
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "conversation": [
                        "conversationId": "room-sh",
                        "hubId": "hub-sh",
                        "accountId": f.creator,
                        "kind": f.kind,
                        "title": "Shared Group"
                    ],
                    "resumeCursor": "cur-sh-1",
                    "messages": [
                        [
                            "messageId": "m-sh-1",
                            "conversationId": "room-sh",
                            "authorId": "peer-user",
                            "text": "see image",
                            "seq": 1,
                            "attachments": [
                                ["attachmentId": "att-peer-1", "name": "pic.png", "mimeType": "image/png", "sizeBytes": validPng.count]
                            ]
                        ]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-sh/attachments/att-peer-1") {
                fixture.withLock { $0.attachmentRequests += 1 }
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "attachment": [
                        "attachmentId": f.downloadId,
                        "conversationId": f.downloadRoom,
                        "hubId": f.downloadHub,
                        "accountId": f.downloadOwner,
                        "name": "pic.png",
                        "mimeType": "image/png",
                        "sizeBytes": validPng.count,
                        "data": validPngBase64
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-sh/attachments") {
                return try hubTestJSONResponse(url: request.url!, status: 201, body: [
                    "ok": true,
                    "attachment": [
                        "attachmentId": "att-up-1",
                        "conversationId": "room-sh",
                        "hubId": "hub-sh",
                        "accountId": f.uploadOwner
                    ]
                ])
            }
            return try hubTestJSONResponse(url: request.url!, status: 404, body: ["ok": false])
        }

        func makeClient(workspace: String?, revision: String, applied: String?, includeRead: Bool = true) throws -> (HubApiClient, HubDomainStore) {
            let store = HubDomainStore(backend: InMemoryHubSecretStore())
            let profile = HubProfile(
                hubId: "hub-sh",
                accountId: "my-acc",
                displayName: "Me",
                endpointUrl: "https://\(host)",
                workspace: workspace,
                revision: revision
            )
            let scopes = includeRead ? ["sync:read", "sync:write", "attachment:read"] : ["sync:read", "sync:write"]
            let grant = HubGrant(deviceId: "dev-sh", fingerprint: "fp-sh", accessToken: "tok-sh", refreshToken: "ref-sh", accessExpiresAtMs: now + 300_000, grantedScopes: scopes)
            try store.saveDomain(HubDomainState(profile: profile, grant: grant, appliedRevision: applied))
            let client = try HubApiClient(profile: profile, store: store, session: makeMockSession(), nowMs: { now })
            return (client, store)
        }

        // 1. Confirmed shared group allows peer creator snapshot & peer image preview, but STILL rejects foreign upload owner
        let (sharedClient, sharedStore) = try makeClient(workspace: "ws-team", revision: "rev_11112222", applied: "rev_11112222")
        let snap = try await sharedClient.syncConversation(conversationId: "room-sh")
        XCTAssertEqual(snap.conversationAccountId, "peer-acc")
        let img = try await sharedClient.fetchAttachment(conversationId: "room-sh", attachmentId: "att-peer-1")
        XCTAssertEqual(img.data, validPng)

        _ = try await sharedClient.enqueueMessage(
            conversationId: "room-sh",
            text: "upload test",
            attachments: [HubAttachmentUploadInput(uploadKey: "up-foreign", mimeType: "image/png", data: validPng)]
        )
        do {
            _ = try await sharedClient.flushPendingQueue()
            XCTFail("Foreign uploader accountId must always fail closed")
        } catch HubClientError.malformedResponse {
            // Expected
        }
        let pendingStillQueued = await sharedClient.state.queue.count
        XCTAssertEqual(pendingStillQueued, 1)

        // 2. Shared group still rejects wrong hubId, wrong conversationId, empty accountId, and unreferenced attachmentId
        let reqCountBeforeAbsent = fixture.withLock { $0.attachmentRequests }
        do {
            _ = try await sharedClient.fetchAttachment(conversationId: "room-sh", attachmentId: "att-absent")
            XCTFail("Unreferenced attachmentId must fail locally")
        } catch HubClientError.invalidAttachment {
            XCTAssertEqual(fixture.withLock { $0.attachmentRequests }, reqCountBeforeAbsent)
        }

        for (owner, hub, room, id) in [
            ("", "hub-sh", "room-sh", "att-peer-1"),
            ("peer-acc", "hub-wrong", "room-sh", "att-peer-1"),
            ("peer-acc", "hub-sh", "room-wrong", "att-peer-1"),
            ("peer-acc", "hub-sh", "room-sh", "att-wrong")
        ] {
            fixture.withLock {
                $0.downloadOwner = owner
                $0.downloadHub = hub
                $0.downloadRoom = room
                $0.downloadId = id
            }
            do {
                _ = try await sharedClient.fetchAttachment(conversationId: "room-sh", attachmentId: "att-peer-1")
                XCTFail("Invalid attachment resource metadata must fail closed")
            } catch {
                // Expected
            }
        }
        fixture.withLock {
            $0.downloadOwner = "peer-acc"
            $0.downloadHub = "hub-sh"
            $0.downloadRoom = "room-sh"
            $0.downloadId = "att-peer-1"
        }

        // 3. Stale cached snapshot after policy downgrade (appliedRevision = nil) fails closed with ZERO network calls
        var downgraded = await sharedClient.state
        downgraded.appliedRevision = nil
        try sharedStore.saveDomain(downgraded)
        let staleClient = try HubApiClient(profile: downgraded.profile, store: sharedStore, session: makeMockSession(), nowMs: { now })
        let reqBeforeStale = fixture.withLock { $0.attachmentRequests }
        do {
            _ = try await staleClient.fetchAttachment(conversationId: "room-sh", attachmentId: "att-peer-1")
            XCTFail("Stale cross-account policy must block cached peer snapshot access")
        } catch HubClientError.policyConfirmationMismatch {
            XCTAssertEqual(fixture.withLock { $0.attachmentRequests }, reqBeforeStale)
        }

        // 4. DM and unauthorized domains reject foreign creator and foreign attachment
        let unauthorizedCases: [(String, String?, String?)] = [
            ("dm", "ws-team", "rev_11112222"),
            ("group", nil, "rev_11112222"),
            ("group", "ws-team", nil),
            ("group", "ws-team", "rev_stale_old")
        ]
        for (roomKind, ws, applied) in unauthorizedCases {
            fixture.withLock {
                $0.kind = roomKind
                $0.creator = "peer-acc"
            }
            let (c, _) = try makeClient(workspace: ws, revision: "rev_11112222", applied: applied)
            do {
                _ = try await c.syncConversation(conversationId: "room-sh")
                XCTFail("Foreign creator must be denied for (\(roomKind), \(String(describing: ws)), \(String(describing: applied)))")
            } catch HubClientError.malformedResponse {
                // Expected
            }

            // Own creator snapshot succeeds, but peer attachment still rejected
            fixture.withLock { $0.creator = "my-acc" }
            _ = try await c.syncConversation(conversationId: "room-sh")
            do {
                _ = try await c.fetchAttachment(conversationId: "room-sh", attachmentId: "att-peer-1")
                XCTFail("Peer attachment must be denied outside confirmed shared group")
            } catch HubClientError.malformedResponse {
                // Expected
            }
        }
    }

    // MARK: - 12. Attachments: Protected Blobs, Budgets, Idempotent Resume, Magic Bytes, Cancel, 403 & Cache Isolation

    func testAttachmentsIdempotentResumeBudgetsMagicBytesAnd403Degradation() async throws {
        let host = "hub-attach.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        let png1 = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] + [UInt8](repeating: 0x11, count: 64))
        let png2 = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] + [UInt8](repeating: 0x22, count: 96))
        let fakeHtmlBytes = Data("<html>not-a-png</html>".utf8)

        struct AttachFixture {
            var uploadKeys: [String] = []
            var failSecondUpload = true
            var sentAttachmentIds: [String] = []
            var sentReplyId: String?
            var downloadMode: String = "ok" // "ok" | "403" | "badSize" | "spoofedMime"
            var downloadCalls = 0
        }
        let fixture = LockedBox(AttachFixture())

        HubMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/conversations/room-a/snapshot") {
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "conversation": ["conversationId": "room-a", "hubId": "hub-att", "accountId": "acc-1", "kind": "dm", "title": "Attach Room"],
                    "resumeCursor": "cur-a1",
                    "messages": [
                        [
                            "messageId": "m-orig",
                            "conversationId": "room-a",
                            "authorId": "u-1",
                            "text": "photo",
                            "seq": 1,
                            "attachments": [
                                ["attachmentId": "att-dl-1", "name": "img.png", "mimeType": "image/png", "sizeBytes": png1.count]
                            ]
                        ]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-a/attachments/att-dl-1") {
                let mode = fixture.withLock { state -> String in
                    state.downloadCalls += 1
                    return state.downloadMode
                }
                if mode == "403" {
                    return try hubTestJSONResponse(url: request.url!, status: 403, body: [
                        "ok": false,
                        "code": "INSUFFICIENT_SCOPE",
                        "message": "Missing attachment:read scope"
                    ])
                }
                let payloadData = (mode == "spoofedMime") ? fakeHtmlBytes : png1
                let reportedSize = (mode == "badSize") ? (payloadData.count + 10) : payloadData.count
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "attachment": [
                        "attachmentId": "att-dl-1",
                        "conversationId": "room-a",
                        "hubId": "hub-att",
                        "accountId": "acc-1",
                        "name": "img.png",
                        "mimeType": "image/png",
                        "sizeBytes": reportedSize,
                        "data": payloadData.base64EncodedString()
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-a/attachments") {
                let idem = request.value(forHTTPHeaderField: "Idempotency-Key") ?? ""
                let (attempt, shouldFail) = fixture.withLock { state -> (Int, Bool) in
                    state.uploadKeys.append(idem)
                    let count = state.uploadKeys.count
                    let fail = (count == 2 && state.failSecondUpload)
                    if fail { state.failSecondUpload = false }
                    return (count, fail)
                }
                if shouldFail {
                    throw URLError(.timedOut)
                }
                return try hubTestJSONResponse(url: request.url!, status: 201, body: [
                    "ok": true,
                    "attachment": [
                        "attachmentId": "srv-att-\(attempt)",
                        "conversationId": "room-a",
                        "hubId": "hub-att",
                        "accountId": "acc-1"
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-a/messages") {
                let body = hubTestBodyJSON(from: request) ?? [:]
                fixture.withLock {
                    $0.sentAttachmentIds = (body["attachmentIds"] as? [String]) ?? []
                    $0.sentReplyId = body["replyToMessageId"] as? String
                }
                return try hubTestJSONResponse(url: request.url!, status: 201, body: ["ok": true, "data": ["messageId": "srv-m-1"]])
            }
            return try hubTestJSONResponse(url: request.url!, status: 404, body: ["ok": false])
        }

        let secretStore = InMemoryHubSecretStore()
        let blobStore = InMemoryHubBlobStore()
        let store = HubDomainStore(backend: secretStore, blobStore: blobStore)
        let profile = HubProfile(hubId: "hub-att", accountId: "acc-1", displayName: "Att", endpointUrl: "https://\(host)")
        let grantWithRead = HubGrant(deviceId: "dev-a", fingerprint: "fp-a", accessToken: "tok-a", refreshToken: "ref-a", accessExpiresAtMs: now + 300_000, grantedScopes: ["sync:read", "sync:write", "attachment:read"])
        try store.saveDomain(HubDomainState(profile: profile, grant: grantWithRead))
        let client = try HubApiClient(profile: profile, store: store, session: makeMockSession(), nowMs: { now })
        let domainStorageKey = HubDomainStore.scopedAccountKey(hubId: profile.hubId, accountId: profile.accountId)

        // 1. Magic-byte spoofing & oversized attachments rejected at enqueue (fail-closed)
        do {
            _ = try await client.enqueueMessage(
                conversationId: "room-a",
                text: "spoof",
                attachments: [HubAttachmentUploadInput(uploadKey: "k-spoof", mimeType: "image/png", data: fakeHtmlBytes)]
            )
            XCTFail("Spoofed HTML disguised as PNG must be rejected")
        } catch HubClientError.invalidAttachment {
            // Expected
        }
        let oversized = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) + Data(count: HubProtocolConstants.maxAttachmentSizeBytes)
        do {
            _ = try await client.enqueueMessage(
                conversationId: "room-a",
                text: "too big",
                attachments: [HubAttachmentUploadInput(uploadKey: "k-big", mimeType: "image/png", data: oversized)]
            )
            XCTFail("Attachment > 20 MB must be rejected")
        } catch HubClientError.invalidAttachment {
            // Expected
        }

        // 1b. Per-message (> 20 MB) & domain total pending queue (> 40 MB) byte budgets reject explicitly without dropping existing queued items
        let chunk15MB = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) + Data(count: 15 * 1024 * 1024)
        do {
            _ = try await client.enqueueMessage(
                conversationId: "room-a",
                text: "over message budget",
                attachments: [
                    HubAttachmentUploadInput(uploadKey: "mb-1", mimeType: "image/png", data: chunk15MB),
                    HubAttachmentUploadInput(uploadKey: "mb-2", mimeType: "image/png", data: chunk15MB)
                ]
            )
            XCTFail("Single message attachments > 20 MB total must throw attachmentBudgetExceeded")
        } catch HubClientError.attachmentBudgetExceeded {
            // Expected
        }
        _ = try await client.enqueueMessage(
            conversationId: "room-a",
            text: "q1",
            clientMessageId: "cmid-b1",
            attachments: [HubAttachmentUploadInput(uploadKey: "qb-1", mimeType: "image/png", data: chunk15MB)]
        )
        _ = try await client.enqueueMessage(
            conversationId: "room-a",
            text: "q2",
            clientMessageId: "cmid-b2",
            attachments: [HubAttachmentUploadInput(uploadKey: "qb-2", mimeType: "image/png", data: chunk15MB)]
        )
        do {
            _ = try await client.enqueueMessage(
                conversationId: "room-a",
                text: "q3 over 40MB domain budget",
                clientMessageId: "cmid-b3",
                attachments: [HubAttachmentUploadInput(uploadKey: "qb-3", mimeType: "image/png", data: chunk15MB)]
            )
            XCTFail("Domain pending queue > 40 MB must throw attachmentBudgetExceeded")
        } catch HubClientError.attachmentBudgetExceeded {
            let remainingQueue = await client.state.queue.count
            XCTAssertEqual(remainingQueue, 2, "Budget rejection must never silently drop previously queued messages")
        }
        await client.cancelPendingMessage(clientMessageId: "cmid-b1")
        await client.cancelPendingMessage(clientMessageId: "cmid-b2")
        XCTAssertEqual(blobStore.blobCount(domainKey: domainStorageKey), 0)

        // 2. Enqueue 2 valid PNGs: payloads live in protected blobStore, NOT in Keychain secretStore
        let largePng = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) + Data(repeating: 0x33, count: 64_000)
        _ = try await client.enqueueMessage(
            conversationId: "room-a",
            text: "cancel me",
            clientMessageId: "cmid-cancel",
            attachments: [HubAttachmentUploadInput(uploadKey: "k-cancel", mimeType: "image/png", data: largePng)]
        )
        XCTAssertLessThan(secretStore.storedByteCount(forAccount: domainStorageKey), 4_096, "Large binary payloads must NEVER be serialized into Keychain")
        XCTAssertEqual(blobStore.blobCount(domainKey: domainStorageKey), 1)
        await client.cancelPendingMessage(clientMessageId: "cmid-cancel")
        XCTAssertEqual(blobStore.blobCount(domainKey: domainStorageKey), 0, "Cancelling pending message must purge its local blob")

        // 3. Multi-image idempotent resume: 2nd upload fails -> 1st blob purged & attachmentId persisted -> retry skips 1st & reuses 2nd key
        _ = try await client.enqueueMessage(
            conversationId: "room-a",
            text: "two pics",
            clientMessageId: "cmid-two",
            replyToMessageId: "m-orig",
            attachments: [
                HubAttachmentUploadInput(uploadKey: "key-1", mimeType: "image/png", data: png1),
                HubAttachmentUploadInput(uploadKey: "key-2", mimeType: "image/png", data: png2)
            ]
        )
        do {
            _ = try await client.flushPendingQueue()
            XCTFail("Expected second attachment upload timeout")
        } catch {
            // Expected URLError.timedOut
        }
        let afterPartial = await client.state
        XCTAssertEqual(afterPartial.queue.count, 1)
        XCTAssertEqual(afterPartial.queue[0].attachments[0].uploadedAttachmentId, "srv-att-1")
        XCTAssertNil(afterPartial.queue[0].attachments[1].uploadedAttachmentId)
        XCTAssertNil(blobStore.loadBlob(domainKey: domainStorageKey, uploadKey: "key-1"), "Uploaded attachment #1 blob must be purged immediately")
        XCTAssertNotNil(blobStore.loadBlob(domainKey: domainStorageKey, uploadKey: "key-2"), "Failed attachment #2 blob must be kept for retry")

        // Simulate restart / reload from store and retry
        let restartedClient = try HubApiClient(profile: profile, store: store, session: makeMockSession(), nowMs: { now })
        let outcomes = try await restartedClient.flushPendingQueue()
        XCTAssertEqual(outcomes.count, 1)
        XCTAssertEqual(outcomes[0].attachmentIds, ["srv-att-1", "srv-att-3"])
        let snapFixture = fixture.withLock { $0 }
        XCTAssertEqual(snapFixture.uploadKeys, ["key-1", "key-2", "key-2"], "Attachment #1 must not re-upload; #2 must reuse identical Idempotency-Key")
        XCTAssertEqual(snapFixture.sentAttachmentIds, ["srv-att-1", "srv-att-3"])
        XCTAssertEqual(snapFixture.sentReplyId, "m-orig")
        XCTAssertEqual(blobStore.blobCount(domainKey: domainStorageKey), 0)

        // 4. Preview validations: path traversal, bad sizeBytes, spoofed magic bytes, 403 graceful degradation preserving grant & room
        _ = try await restartedClient.fetchConversationSnapshot(conversationId: "room-a")
        do {
            _ = try await restartedClient.fetchAttachment(conversationId: "room-a", attachmentId: "../att-dl-1")
            XCTFail("Path traversal attachmentId must be rejected")
        } catch HubClientError.invalidAttachment {
            // Expected
        }

        fixture.withLock { $0.downloadMode = "badSize" }
        do {
            _ = try await restartedClient.fetchAttachment(conversationId: "room-a", attachmentId: "att-dl-1")
            XCTFail("sizeBytes mismatch must fail")
        } catch HubClientError.invalidAttachment {
            // Expected
        }

        fixture.withLock { $0.downloadMode = "spoofedMime" }
        do {
            _ = try await restartedClient.fetchAttachment(conversationId: "room-a", attachmentId: "att-dl-1")
            XCTFail("Spoofed magic bytes on download must fail")
        } catch HubClientError.invalidAttachment {
            // Expected
        }

        fixture.withLock { $0.downloadMode = "403" }
        do {
            _ = try await restartedClient.fetchAttachment(conversationId: "room-a", attachmentId: "att-dl-1")
            XCTFail("Expected attachmentScopeRequired on 403 INSUFFICIENT_SCOPE")
        } catch HubClientError.attachmentScopeRequired {
            // Expected graceful degradation
        }
        let stateAfter403 = await restartedClient.state
        XCTAssertEqual(stateAfter403.grant, grantWithRead, "403 on attachment MUST NOT clear session grant")
        XCTAssertNotNil(stateAfter403.snapshots["room-a"], "403 on attachment MUST NOT wipe room cache")

        // Missing local attachment:read scope fails locally with ZERO network calls and preserves grant
        let noScopeGrant = HubGrant(deviceId: "dev-a", fingerprint: "fp-a", accessToken: "tok-a", refreshToken: "ref-a", accessExpiresAtMs: now + 300_000, grantedScopes: ["sync:read", "sync:write"])
        var noScopeState = await restartedClient.state
        noScopeState.grant = noScopeGrant
        try store.saveDomain(noScopeState)
        let noScopeClient = try HubApiClient(profile: profile, store: store, session: makeMockSession(), nowMs: { now })
        let dlBeforeNoScope = fixture.withLock { $0.downloadCalls }
        do {
            _ = try await noScopeClient.fetchAttachment(conversationId: "room-a", attachmentId: "att-dl-1")
            XCTFail("Expected attachmentScopeRequired without network call")
        } catch HubClientError.attachmentScopeRequired {
            XCTAssertEqual(fixture.withLock { $0.downloadCalls }, dlBeforeNoScope)
            let stillAuthed = await noScopeClient.state.grant
            XCTAssertEqual(stillAuthed, noScopeGrant)
        }

        // 5. Cross-domain preview cache isolation in HubStore
        var restoredWithRead = noScopeState
        restoredWithRead.grant = grantWithRead
        try store.saveDomain(restoredWithRead)
        let profileB = HubProfile(hubId: "hub-att", accountId: "acc-2", displayName: "Att B", endpointUrl: "https://\(host)")
        try store.saveDomain(HubDomainState(profile: profileB, grant: grantWithRead))
        store.setActiveDomainKey(profile.domainKey)
        fixture.withLock { $0.downloadMode = "ok" }

        let cacheMockSession = makeMockSession()
        let hubStore = await MainActor.run { HubStore(domainStore: store, session: cacheMockSession, nowMs: { now }) }
        let previewed = await hubStore.fetchAttachmentPreview(conversationId: "room-a", attachmentId: "att-dl-1")
        XCTAssertEqual(previewed?.data, png1)
        let cachedBeforeSwitch = await MainActor.run { hubStore.cachedPreviewCount(forDomainKey: profile.domainKey) }
        XCTAssertEqual(cachedBeforeSwitch, 1)
        await hubStore.switchDomain(to: profileB.domainKey)
        let cachedAfterSwitch = await MainActor.run { hubStore.cachedPreviewCount(forDomainKey: profile.domainKey) }
        XCTAssertEqual(cachedAfterSwitch, 0, "Switching domain must purge previous domain's preview cache")
    }

    // MARK: - 13. Reply Anchor, Anti-Prefetch Viewport Visibility Policy & Visible-Only Read ACK

    @MainActor
    func testReplyAnchorAndViewportIntersectionVisibleReadAck() async throws {
        let host = "hub-ack.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        struct AckFixture {
            var cursorPosts: [UInt64] = []
            var snapshotCalls = 0
            var includeM2InSnapshot = false
            var previewRooms: [String] = ["room-ack"]
        }
        let fixture = LockedBox(AckFixture())

        HubMockURLProtocol.register(host: host) { request in
            let path = request.url?.path ?? ""
            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-ack",
                    "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [HubProtocolConstants.workspaceCapability],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/config/events") {
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "latestConfigSeq": 1,
                    "minRetainedConfigSeq": 1,
                    "requiresFullRefresh": false,
                    "hasMore": false,
                    "events": []
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                let rooms = fixture.withLock { $0.previewRooms }
                let previews: [[String: Any]] = rooms.map { id in
                    ["conversationId": id, "kind": "group", "title": "Ack Room", "unreadCount": 2, "lastActivityAtMs": now]
                }
                return try hubTestJSONResponse(url: request.url!, body: ["ok": true, "previews": previews])
            }
            if path.hasSuffix("/conversations/room-ack/snapshot") {
                let withM2 = fixture.withLock { state -> Bool in
                    state.snapshotCalls += 1
                    return state.includeM2InSnapshot
                }
                var msgs: [[String: Any]] = [
                    ["messageId": "m-1", "conversationId": "room-ack", "authorId": "u-1", "text": "first", "seq": 5]
                ]
                if withM2 {
                    msgs.append(["messageId": "m-2", "conversationId": "room-ack", "authorId": "bot-1", "text": "second", "seq": 6, "replyToMessageId": "m-1"])
                }
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "conversation": ["conversationId": "room-ack", "hubId": "hub-ack", "accountId": "acc-k", "kind": "group", "title": "Ack Room"],
                    "resumeCursor": withM2 ? "cur-2" : "cur-1",
                    "messages": msgs
                ])
            }
            if path.hasSuffix("/conversations/room-ack/events") {
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "conversationId": "room-ack",
                    "opaqueCursor": "cur-delta-m2",
                    "requiresSnapshot": false,
                    "hasMore": false,
                    "events": [
                        [
                            "visibleSeq": 2,
                            "conversationId": "room-ack",
                            "type": "message.created",
                            "payload": ["messageId": "m-2", "authorId": "bot-1", "text": "second", "replyToMessageId": "m-1"]
                        ]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-ack/cursor") {
                let body = hubTestBodyJSON(from: request) ?? [:]
                let seq = (body["lastReadSeq"] as? NSNumber)?.uint64Value ?? 0
                fixture.withLock { $0.cursorPosts.append(seq) }
                return try hubTestJSONResponse(url: request.url!, body: [
                    "ok": true,
                    "cursor": [
                        "deviceId": "dev-k",
                        "conversationId": "room-ack",
                        "lastAckedSeq": seq,
                        "lastReadSeq": seq
                    ]
                ])
            }
            if path.hasSuffix("/ws/tickets") {
                return try hubTestJSONResponse(url: request.url!, status: 201, body: ["ok": true, "ticket": "t-ack"])
            }
            return try hubTestJSONResponse(url: request.url!, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let profile = HubProfile(hubId: "hub-ack", accountId: "acc-k", displayName: "Ack", endpointUrl: "https://\(host)")
        let grant = HubGrant(deviceId: "dev-k", fingerprint: "fp-k", accessToken: "tok-k", refreshToken: "ref-k", accessExpiresAtMs: now + 300_000, grantedScopes: ["sync:read", "sync:write"])
        try store.saveDomain(HubDomainState(profile: profile, grant: grant))
        store.setActiveDomainKey(profile.domainKey)

        let hubStore = HubStore(domainStore: store, session: makeMockSession(), nowMs: { now })
        await hubStore.refreshPreviewsOnly()

        // 1. Opening a room MUST NOT send /cursor (never clears unread on open)
        await hubStore.openConversation("room-ack")
        await hubStore.disconnectStream()
        XCTAssertTrue(fixture.withLock { $0.cursorPosts.isEmpty }, "Opening a room must never trigger read ACK")

        // 2. Negative anti-prefetch tests: offscreen prefetched LazyVStack row, insufficient overlap,
        //    backgrounded scene, modal overlay, or active scrolling MUST NOT send /cursor
        let viewport = HubViewportRect(minX: 0, minY: 0, width: 320, height: 300)
        let offscreenPrefetch = ["m-1": HubViewportRect(minX: 0, minY: 360, width: 320, height: 80)]
        let tinyOverlap = ["m-1": HubViewportRect(minX: 0, minY: 290, width: 320, height: 80)] // 10pt < 40pt required
        let visibleFrame = ["m-1": HubViewportRect(minX: 0, minY: 40, width: 320, height: 80)]

        let ackOffscreen = await hubStore.reportViewportVisibility(
            conversationId: "room-ack",
            orderedMessageIds: ["m-1"],
            viewport: viewport,
            itemFrames: offscreenPrefetch,
            isForegroundActive: true
        )
        let ackTiny = await hubStore.reportViewportVisibility(
            conversationId: "room-ack",
            orderedMessageIds: ["m-1"],
            viewport: viewport,
            itemFrames: tinyOverlap,
            isForegroundActive: true
        )
        let ackBackground = await hubStore.reportViewportVisibility(
            conversationId: "room-ack",
            orderedMessageIds: ["m-1"],
            viewport: viewport,
            itemFrames: visibleFrame,
            isForegroundActive: false
        )
        let ackModal = await hubStore.reportViewportVisibility(
            conversationId: "room-ack",
            orderedMessageIds: ["m-1"],
            viewport: viewport,
            itemFrames: visibleFrame,
            isForegroundActive: true,
            isModalOverlayPresented: true
        )
        XCTAssertFalse(ackOffscreen)
        XCTAssertFalse(ackTiny)
        XCTAssertFalse(ackBackground)
        XCTAssertFalse(ackModal)
        XCTAssertTrue(fixture.withLock { $0.cursorPosts.isEmpty }, "Prefetched/offscreen/background/modal rows must NEVER ACK")

        // 3. Genuine foreground viewport intersection ACKs seq=5 once; repeating does not re-ACK
        let ackReal1 = await hubStore.reportViewportVisibility(
            conversationId: "room-ack",
            orderedMessageIds: ["m-1"],
            viewport: viewport,
            itemFrames: visibleFrame,
            isForegroundActive: true
        )
        let ackReal2 = await hubStore.reportViewportVisibility(
            conversationId: "room-ack",
            orderedMessageIds: ["m-1"],
            viewport: viewport,
            itemFrames: visibleFrame,
            isForegroundActive: true
        )
        XCTAssertTrue(ackReal1)
        XCTAssertFalse(ackReal2, "Monotonic read ACK must not re-send for same seq")
        XCTAssertEqual(fixture.withLock { $0.cursorPosts }, [5])
        XCTAssertEqual(hubStore.activeDomain?.lastReadMessageId["room-ack"], "m-1")
        XCTAssertEqual(hubStore.activeDomain?.readAnchors["room-ack"], "m-1")

        // 4. Delta-added message m-2 lacks canonical seq -> ACK refreshes /snapshot first, resolves seq=6, then sends /cursor(6)
        await hubStore.refreshConversationDeltaOrSnapshot("room-ack")
        XCTAssertEqual(hubStore.activeSnapshot?.messages.count, 2)
        XCTAssertNil(hubStore.activeSnapshot?.messages[1].seq, "Delta-projected row has no canonical seq yet")

        fixture.withLock { $0.includeM2InSnapshot = true }
        let snapsBeforeM2Ack = fixture.withLock { $0.snapshotCalls }
        let visibleM2 = [
            "m-1": HubViewportRect(minX: 0, minY: 20, width: 320, height: 80),
            "m-2": HubViewportRect(minX: 0, minY: 110, width: 320, height: 80)
        ]
        let ackM2 = await hubStore.reportViewportVisibility(
            conversationId: "room-ack",
            orderedMessageIds: ["m-1", "m-2"],
            viewport: viewport,
            itemFrames: visibleM2,
            isForegroundActive: true
        )
        XCTAssertTrue(ackM2)
        XCTAssertEqual(fixture.withLock { $0.snapshotCalls }, snapsBeforeM2Ack + 1, "Missing canonical seq must refresh snapshot before ACK")
        XCTAssertEqual(fixture.withLock { $0.cursorPosts }, [5, 6])
        XCTAssertEqual(hubStore.activeDomain?.lastReadMessageId["room-ack"], "m-2")

        // 5. Quote jump animation threshold: nearby animates, distant skips long animation
        XCTAssertTrue(HubMessageVisibilityPolicy.shouldAnimateJump(from: 20, to: 10))
        XCTAssertFalse(HubMessageVisibilityPolicy.shouldAnimateJump(from: 50, to: 10))

        // 6. Revoking / removing room from previews cleans up readAnchors and lastReadMessageId
        fixture.withLock { $0.previewRooms = [] }
        await hubStore.refreshPreviewsOnly()
        XCTAssertNil(hubStore.activeDomain?.lastReadMessageId["room-ack"])
        XCTAssertNil(hubStore.activeDomain?.readAnchors["room-ack"])
    }

    // MARK: - 14. I3 Collab API Contracts, Replay Headers, Server-First Auth & Legacy Fallback

    @MainActor
    func testCollabApiContractsReplayHeadersAndLegacyFallback() async throws {
        let host = "hub-i3-api.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000

        struct ApiFixture {
            var activeOnlyCalled = false
            var writeReplayHeadersPresent: [String: Bool] = [:]
            var cancelForbidden = false
            var retryIdempotencyKeySeen: String?
            var runState = "waiting_reply"
            var runRetryable = false
            var threadStatus = "active"
            var legacyUnsupported = false
        }
        let fixture = LockedBox(ApiFixture())

        @Sendable func makeCallerRoute() -> [String: Any] {
            ["hubId": "hub-i3", "providerId": "dot", "accountId": "acc-a", "botId": "bot-dot"]
        }
        @Sendable func makeTargetRoute() -> [String: Any] {
            ["hubId": "hub-i3", "providerId": "gemini", "accountId": "acc-a", "botId": "bot-gem"]
        }

        @Sendable func makeRunJSON(id: String, state: String, retryable: Bool, turnIndex: Int = 1) -> [String: Any] {
            [
                "runId": id,
                "hubId": "hub-i3",
                "collabThreadId": "cth_01a2b600-0000-7000-8000-000000000001",
                "collabScopeKey": String(repeating: "a", count: 64),
                "sourceConversationId": "room-1",
                "sourceMessageId": "msg-1",
                "callerRoute": makeCallerRoute(),
                "callerDisplayName": "Dot",
                "targetRoute": makeTargetRoute(),
                "targetDisplayName": "Gemini",
                "topicKey": "topic-arch",
                "topicLabel": "架构评审",
                "turnIndex": turnIndex,
                "state": state,
                "stageLabel": state,
                "retryable": retryable,
                "coreQuestion": "Compare two caching strategies",
                "replySummary": "Redis vs in-memory summary",
                "inboundMessageId": "bmsg-2",
                "contextAudit": [
                    "modeUsed": "stateless_collab_rebuilt",
                    "includedRunIds": [id],
                    "memoryVersion": 2,
                    "recentTurnsIncluded": 1,
                    "estimatedTokens": 420
                ],
                "createdAtMs": now - 5_000,
                "startedAtMs": now - 4_500,
                "updatedAtMs": now - 100
            ]
        }

        @Sendable func makeThreadJSON(status: String) -> [String: Any] {
            [
                "collabThreadId": "cth_01a2b600-0000-7000-8000-000000000001",
                "hubId": "hub-i3",
                "collabScopeKey": String(repeating: "a", count: 64),
                "sourceConversationId": "room-1",
                "backingConversationId": "conv_backing_1",
                "callerRoute": makeCallerRoute(),
                "callerDisplayName": "Dot",
                "targetRoute": makeTargetRoute(),
                "targetDisplayName": "Gemini",
                "topicKey": "topic-arch",
                "topicLabel": "架构评审",
                "status": status,
                "turnCount": 1,
                "memoryVersion": 2,
                "createdAtMs": now - 10_000,
                "updatedAtMs": now - 100
            ]
        }

        HubMockURLProtocol.register(host: host) { request in
            let url = request.url!
            let path = url.path
            let query = url.query ?? ""
            let method = request.httpMethod ?? "GET"
            let stateSnap = fixture.withLock { $0 }

            if method != "GET" {
                let hasReplay = (request.value(forHTTPHeaderField: "X-Hub-Timestamp")?.isEmpty == false)
                    && (request.value(forHTTPHeaderField: "X-Hub-Nonce")?.isEmpty == false)
                fixture.withLock { $0.writeReplayHeadersPresent[path] = hasReplay }
            }

            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "runtime": "rust", "hubId": "hub-i3", "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion, "minClientVersion": "0.27.0",
                    "capabilities": [HubProtocolConstants.workspaceCapability], "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/pairing/complete") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "accessToken": "tok-i3", "refreshToken": "ref-i3",
                    "device": [
                        "deviceId": "dev-i3", "accountId": "acc-a", "deviceKeyFingerprint": "fp-i3",
                        "createdAtMs": now, "accessExpiresAtMs": now + 600_000,
                        "scopes": ["sync:read", "sync:write"]
                    ]
                ])
            }
            if path.hasSuffix("/config/events") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "latestConfigSeq": 1, "minRetainedConfigSeq": 1,
                    "requiresFullRefresh": false, "hasMore": false, "events": []
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true,
                    "previews": [
                        ["conversationId": "room-1", "title": "Core Room", "kind": "group", "surface": "inbox", "unreadCount": 0]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-1/snapshot") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "conversationId": "room-1", "resumeCursor": "cur-1",
                    "conversation": ["conversationId": "room-1", "kind": "group", "accountId": "acc-a", "title": "Core Room"],
                    "messages": [
                        ["messageId": "msg-1", "conversationId": "room-1", "authorId": "acc-a", "authorKind": "user", "text": "Ask Gemini", "seq": 1]
                    ]
                ])
            }
            if path.hasSuffix("/ws/tickets") {
                return try hubTestJSONResponse(url: url, body: ["ok": true, "ticket": "ws-t-i3"])
            }
            if stateSnap.legacyUnsupported && path.contains("/collab/") {
                return try hubTestJSONResponse(url: url, status: 404, body: [
                    "ok": false, "code": "NOT_FOUND", "message": "Collab not supported"
                ])
            }
            if path.hasSuffix("/collab/runs") {
                if query.contains("activeOnly=true") {
                    fixture.withLock { $0.activeOnlyCalled = true }
                    return try hubTestJSONResponse(url: url, body: [
                        "ok": true, "activeCount": 1, "serverTimeMs": now,
                        "runs": [makeRunJSON(id: "fcr_1", state: stateSnap.runState, retryable: stateSnap.runRetryable)]
                    ])
                }
                // Simulate activeCount > page active rows on global list to trigger activeOnly=true catch-up
                if !query.contains("sourceConversationId=") {
                    return try hubTestJSONResponse(url: url, body: [
                        "ok": true, "activeCount": stateSnap.runState == "waiting_reply" ? 1 : 0,
                        "serverTimeMs": now, "runs": []
                    ])
                }
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "activeCount": stateSnap.runState == "waiting_reply" ? 1 : 0, "serverTimeMs": now,
                    "runs": [makeRunJSON(id: "fcr_1", state: stateSnap.runState, retryable: stateSnap.runRetryable)]
                ])
            }
            if path.hasSuffix("/collab/runs/fcr_1/cancel") {
                if stateSnap.cancelForbidden {
                    return try hubTestJSONResponse(url: url, status: 403, body: [
                        "ok": false,
                        "error": ["code": "COLLAB_PERMISSION_REVOKED", "message": "Revoked by policy"]
                    ])
                }
                fixture.withLock {
                    $0.runState = "failed"
                    $0.runRetryable = true
                }
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "alreadyTerminal": false, "abortedUpstream": true,
                    "run": makeRunJSON(id: "fcr_1", state: "cancelled", retryable: false)
                ])
            }
            if path.hasSuffix("/collab/runs/fcr_1/retry") {
                let body = hubTestBodyJSON(from: request)
                fixture.withLock {
                    $0.retryIdempotencyKeySeen = body?["retryIdempotencyKey"] as? String
                    $0.runState = "queued"
                    $0.runRetryable = false
                }
                return try hubTestJSONResponse(url: url, status: 201, body: [
                    "ok": true, "deduplicated": false, "retriedFromRunId": "fcr_1",
                    "run": makeRunJSON(id: "fcr_2", state: "queued", retryable: false, turnIndex: 2)
                ])
            }
            if path.hasSuffix("/collab/threads") && method == "GET" {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true,
                    "threads": [makeThreadJSON(status: stateSnap.threadStatus)]
                ])
            }
            if path.hasSuffix("/collab/threads") && method == "POST" {
                let body = hubTestBodyJSON(from: request)
                var created = makeThreadJSON(status: "active")
                created["collabThreadId"] = "cth_01a2b600-0000-7000-8000-000000000002"
                created["topicKey"] = (body?["topicKey"] as? String) ?? "topic-new"
                created["topicLabel"] = (body?["topicLabel"] as? String) ?? "新主题"
                return try hubTestJSONResponse(url: url, status: 201, body: [
                    "ok": true, "created": true, "thread": created
                ])
            }
            if path.hasSuffix("/collab/threads/cth_01a2b600-0000-7000-8000-000000000001") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true,
                    "thread": makeThreadJSON(status: stateSnap.threadStatus),
                    "runs": [makeRunJSON(id: "fcr_1", state: stateSnap.runState, retryable: stateSnap.runRetryable)],
                    "memory": [
                        "version": 2,
                        "collabThreadId": "cth_01a2b600-0000-7000-8000-000000000001",
                        "collabScopeKey": String(repeating: "a", count: 64),
                        "coveredTurnCount": 1,
                        "coveredSeq": 2,
                        "entries": [[
                            "entryId": "ctm_fcr_1",
                            "collabThreadId": "cth_01a2b600-0000-7000-8000-000000000001",
                            "runId": "fcr_1",
                            "turnIndex": 1,
                            "coreQuestion": "Compare two caching strategies",
                            "coreAnswer": "Use bounded LRU + persistence",
                            "constraints": ["Zero Keychain blobs"],
                            "decisions": ["Adopt FileProtectedHubBlobStore"]
                        ]],
                        "updatedAtMs": now
                    ],
                    "messages": [[
                        "messageId": "bmsg-2",
                        "conversationId": "conv_backing_1",
                        "status": "active",
                        "authorRoute": makeTargetRoute(),
                        "text": "Full authoritative Gemini answer"
                    ]]
                ])
            }
            if path.hasSuffix("/archive") {
                fixture.withLock { $0.threadStatus = "archived" }
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "changed": true, "thread": makeThreadJSON(status: "archived")
                ])
            }
            if path.hasSuffix("/reopen") {
                fixture.withLock { $0.threadStatus = "active" }
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "changed": true, "thread": makeThreadJSON(status: "active")
                ])
            }
            return try hubTestJSONResponse(url: url, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let poster = InMemoryHubNotificationPoster(initialStatus: .authorized)
        let hubStore = HubStore(domainStore: store, session: makeMockSession(), notificationPoster: poster, nowMs: { now })
        let profile = HubProfile(hubId: "hub-i3", accountId: "acc-a", displayName: "I3 Hub", endpointUrl: "https://\(host)")
        try hubStore.addProfile(profile)
        await hubStore.pairActiveHub(pairingToken: "pair-i3")
        await hubStore.openConversation("room-1")
        await hubStore.selectCollabThread("cth_01a2b600-0000-7000-8000-000000000001")

        XCTAssertTrue(fixture.withLock { $0.activeOnlyCalled }, "activeCount > page active runs must fetch activeOnly=true")
        XCTAssertEqual(hubStore.collabCapability, .supported)
        XCTAssertEqual(hubStore.activeCollabRuns.count, 1)
        XCTAssertEqual(hubStore.collabFeed?.detail?.targetAnswersByMessageId["bmsg-2"], "Full authoritative Gemini answer")
        XCTAssertEqual(hubStore.collabFeed?.detail?.memory?.entries.first?.decisions, ["Adopt FileProtectedHubBlobStore"])

        // Server-first authorization negative test: 403 COLLAB_PERMISSION_REVOKED must NOT mutate active run or clear grant/room!
        fixture.withLock { $0.cancelForbidden = true }
        let runToCancel = try XCTUnwrap(hubStore.activeCollabRuns.first)
        let deniedCancel = await hubStore.cancelCollabRun(runToCancel)
        XCTAssertFalse(deniedCancel)
        XCTAssertEqual(hubStore.activeCollabRuns.count, 1, "Denied cancel must NOT optimistically remove active run")
        XCTAssertNotNil(hubStore.activeDomain?.grant, "Collab 403 must preserve session grant")
        XCTAssertNotNil(hubStore.activeDomain?.snapshots["room-1"], "Collab 403 must preserve origin room snapshot")

        // Server-authorized cancel -> retry -> archive -> reopen (empty body replay headers!) -> create thread
        fixture.withLock { $0.cancelForbidden = false }
        let okCancel = await hubStore.cancelCollabRun(runToCancel, reason: "user_stop")
        XCTAssertTrue(okCancel)
        let retryableRun = try XCTUnwrap(hubStore.collabFeed?.runs.first)
        XCTAssertTrue(retryableRun.canRetry)
        let okRetry = await hubStore.retryCollabRun(retryableRun, retryIdempotencyKey: "retry-idem-1")
        XCTAssertTrue(okRetry)
        XCTAssertEqual(fixture.withLock { $0.retryIdempotencyKeySeen }, "retry-idem-1")

        let thread = try XCTUnwrap(hubStore.collabFeed?.threads.first)
        let okArchive = await hubStore.archiveCollabThread(thread, reason: "done")
        XCTAssertTrue(okArchive)
        let archivedThread = try XCTUnwrap(hubStore.collabFeed?.threads.first)
        XCTAssertEqual(archivedThread.status, .archived)
        let okReopen = await hubStore.reopenCollabThread(archivedThread)
        XCTAssertTrue(okReopen)
        let reopenedThread = try XCTUnwrap(hubStore.collabFeed?.threads.first)
        XCTAssertEqual(reopenedThread.status, .active)
        let okCreate = await hubStore.createCollabThread(basedOn: reopenedThread, topicLabel: "安全评审")
        XCTAssertTrue(okCreate)

        let replayMap = fixture.withLock { $0.writeReplayHeadersPresent }
        XCTAssertEqual(replayMap["/api/hub/v1/collab/runs/fcr_1/cancel"], true)
        XCTAssertEqual(replayMap["/api/hub/v1/collab/runs/fcr_1/retry"], true)
        XCTAssertEqual(replayMap["/api/hub/v1/collab/threads/cth_01a2b600-0000-7000-8000-000000000001/archive"], true)
        XCTAssertEqual(replayMap["/api/hub/v1/collab/threads/cth_01a2b600-0000-7000-8000-000000000001/reopen"], true)
        XCTAssertEqual(replayMap["/api/hub/v1/collab/threads"], true)

        // Legacy Hub baseline 404 graceful degradation (no crash, hides collab, preserves normal room)
        fixture.withLock { $0.legacyUnsupported = true }
        await hubStore.reconcileCollab()
        XCTAssertEqual(hubStore.collabCapability, .unsupported)
        XCTAssertNil(hubStore.collabFeed)
        XCTAssertNil(hubStore.lastError)
        XCTAssertNotNil(hubStore.activeDomain?.snapshots["room-1"])
    }

    // MARK: - 15. WS Collab Events, Smooth Delta Cursor & Structured-Only Protocol Bubble Filter

    func testCollabWsEventsDeltaCursorAdvancementAndProtocolBubbleFilter() async throws {
        // 1. WS frame parsing for collab_run.updated & collab_thread.updated + allowlist / mismatch guards
        let validCollabRunFrame = """
        {"type":"event","hubId":"hub-ws","accountId":"acc-1","conversationId":"room-1","event":{"eventId":"ev-c1","conversationId":"room-1","type":"collab_run.updated","payload":{"runId":"fcr_9","collabThreadId":"cth_9","sourceConversationId":"room-1","state":"synthesizing","rawPrompt":"SECRET_MUST_NOT_PASS"}}}
        """
        let parsedRunSignal = HubWsFrameParser.parse(
            text: validCollabRunFrame,
            expectedHubId: "hub-ws",
            expectedAccountId: "acc-1",
            expectedDeviceId: "dev-1",
            subscribedConversationId: "room-1"
        )
        XCTAssertEqual(
            parsedRunSignal,
            .collabEvent(
                conversationId: "room-1",
                eventType: "collab_run.updated",
                eventId: "ev-c1",
                runId: "fcr_9",
                collabThreadId: "cth_9",
                state: "synthesizing"
            )
        )

        let mismatchedSourceFrame = """
        {"type":"event","hubId":"hub-ws","accountId":"acc-1","conversationId":"room-1","event":{"eventId":"ev-c2","conversationId":"room-1","type":"collab_thread.updated","payload":{"collabThreadId":"cth_9","sourceConversationId":"room-other","status":"archived"}}}
        """
        XCTAssertEqual(
            HubWsFrameParser.parse(
                text: mismatchedSourceFrame,
                expectedHubId: "hub-ws",
                expectedAccountId: "acc-1",
                expectedDeviceId: "dev-1",
                subscribedConversationId: "room-1"
            ),
            .ignored
        )

        let wrongHubCollabFrame = """
        {"type":"event","hubId":"hub-evil","accountId":"acc-1","conversationId":"room-1","event":{"eventId":"ev-c3","conversationId":"room-1","type":"collab_run.updated","payload":{"runId":"fcr_9"}}}
        """
        XCTAssertEqual(
            HubWsFrameParser.parse(
                text: wrongHubCollabFrame,
                expectedHubId: "hub-ws",
                expectedAccountId: "acc-1",
                expectedDeviceId: "dev-1",
                subscribedConversationId: "room-1"
            ),
            .disconnected(reason: "hub_id_mismatch")
        )

        // 2. Ordinary list denoising: internal_collab & legacy delegation are filtered out
        let dm = HubConversationPreview(conversationId: "c-dm", title: "Bot DM", kind: "dm", surface: "inbox")
        let grp = HubConversationPreview(conversationId: "c-grp", title: "Team", kind: "group", surface: nil)
        let internalCollab = HubConversationPreview(conversationId: "c-int", title: "Internal", kind: "delegation", surface: "internal_collab")
        let legacyDelegation = HubConversationPreview(conversationId: "c-leg", title: "Old Del", kind: "delegation", surface: nil)
        XCTAssertTrue(dm.isOrdinaryPreview)
        XCTAssertTrue(grp.isOrdinaryPreview)
        XCTAssertFalse(internalCollab.isOrdinaryPreview)
        XCTAssertFalse(legacyDelegation.isOrdinaryPreview)

        // 3. Structured protocol bubble filter (POSITIVE & NEGATIVE)
        // Positive: server-structured metadata.kind + bot/system author -> hidden
        let structuredBotReq = HubMessageRecord(
            messageId: "m-p1", conversationId: "room-1", authorId: "bot-a", role: "bot",
            text: "internal req", metadataKind: "friend_collab_request"
        )
        let structuredSysRes = HubMessageRecord(
            messageId: "m-p2", conversationId: "room-1", authorId: "hub", role: "system",
            text: "internal res", metadataKind: "delegation_result"
        )
        XCTAssertTrue(structuredBotReq.isInternalCollabProtocolMessage)
        XCTAssertTrue(structuredSysRes.isInternalCollabProtocolMessage)
        XCTAssertEqual(
            HubCollabProtocolFilter.redactedQuoteSummary(for: structuredBotReq),
            HubCollabProtocolFilter.redactedProtocolPlaceholder
        )

        // Negative: human user typing protocol-like text prefixes MUST NEVER be hidden!
        let userPrefix1 = HubMessageRecord(
            messageId: "m-u1", conversationId: "room-1", authorId: "user-1", role: "user",
            text: "[[BOTARK_FRIEND_DM]] please explain this format"
        )
        let userPrefix2 = HubMessageRecord(
            messageId: "m-u2", conversationId: "room-1", authorId: "user-1", role: "user",
            text: "[Delegation · Notes] my own notes"
        )
        let userPrefix3 = HubMessageRecord(
            messageId: "m-u3", conversationId: "room-1", authorId: "user-1", role: "user",
            text: "```botark_friend_dm\nexample\n```"
        )
        let userWithForgedKind = HubMessageRecord(
            messageId: "m-u4", conversationId: "room-1", authorId: "user-1", role: "user",
            text: "User message", metadataKind: "friend_collab_request"
        )
        let normalBotWithPrefixNoMeta = HubMessageRecord(
            messageId: "m-b1", conversationId: "room-1", authorId: "bot-a", role: "bot",
            text: "[Delegation: summary] Here is my answer"
        )
        XCTAssertFalse(userPrefix1.isInternalCollabProtocolMessage, "Plain text prefix must NEVER hide user message")
        XCTAssertFalse(userPrefix2.isInternalCollabProtocolMessage, "Plain text prefix must NEVER hide user message")
        XCTAssertFalse(userPrefix3.isInternalCollabProtocolMessage, "Code fence prefix must NEVER hide user message")
        XCTAssertFalse(userWithForgedKind.isInternalCollabProtocolMessage, "User role must NEVER be hidden as internal bot protocol")
        XCTAssertFalse(normalBotWithPrefixNoMeta.isInternalCollabProtocolMessage, "Without structured metadataKind, plain prefix must NOT hide")

        // 4. Delta /events encountering collab_run.updated & collab_thread.updated advances cursor smoothly without /snapshot fallback
        let host = "hub-i3-delta.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }
        let now: Int64 = 1_760_000_000_000
        struct DeltaFixture { var snapshotCalls = 0 }
        let fixture = LockedBox(DeltaFixture())

        HubMockURLProtocol.register(host: host) { request in
            let url = request.url!
            let path = url.path
            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "runtime": "rust", "hubId": "hub-d", "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion, "minClientVersion": "0.27.0",
                    "capabilities": [], "wsPath": "/api/hub/v1/ws", "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/pairing/complete") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "accessToken": "tok-d", "refreshToken": "ref-d",
                    "device": [
                        "deviceId": "dev-d", "accountId": "acc-d", "deviceKeyFingerprint": "fp-d",
                        "createdAtMs": now, "accessExpiresAtMs": now + 600_000, "scopes": ["sync:read", "sync:write"]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-d/snapshot") {
                fixture.withLock { $0.snapshotCalls += 1 }
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "conversationId": "room-d", "resumeCursor": "cur-1",
                    "conversation": ["conversationId": "room-d", "kind": "dm", "accountId": "acc-d"],
                    "messages": [
                        ["messageId": "m-1", "conversationId": "room-d", "authorId": "acc-d", "authorKind": "user", "text": "Hi", "seq": 1]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-d/events") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "conversationId": "room-d", "opaqueCursor": "cur-2",
                    "requiresSnapshot": false, "hasMore": false,
                    "events": [
                        [
                            "eventId": "ev-1", "conversationId": "room-d", "visibleSeq": 1,
                            "type": "collab_run.updated", "payload": ["runId": "fcr_1", "state": "dispatching"]
                        ],
                        [
                            "eventId": "ev-2", "conversationId": "room-d", "visibleSeq": 2,
                            "type": "collab_thread.updated", "payload": ["collabThreadId": "cth_1", "status": "active"]
                        ]
                    ]
                ])
            }
            return try hubTestJSONResponse(url: url, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let profile = HubProfile(hubId: "hub-d", accountId: "acc-d", displayName: "Delta Hub", endpointUrl: "https://\(host)")
        let client = try HubApiClient(profile: profile, store: store, session: makeMockSession(), nowMs: { now })
        _ = try await client.pair(pairingToken: "pair-d")
        _ = try await client.syncConversation(conversationId: "room-d")
        XCTAssertEqual(fixture.withLock { $0.snapshotCalls }, 1)

        let updated = try await client.syncConversation(conversationId: "room-d")
        XCTAssertEqual(updated.resumeCursor, "cur-2")
        XCTAssertEqual(fixture.withLock { $0.snapshotCalls }, 1, "collab_* delta events must NOT trigger snapshot fallback")
    }

    // MARK: - 16. Four-Tuple Isolation & Shared Group Read/Write Permission Separation

    @MainActor
    func testCollabFourTupleIsolationAndSharedGroupReadWriteSeparation() async throws {
        let host = "hub-i3-iso.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        struct IsoFixture {
            var grantScopes = ["sync:read", "sync:write"]
            var writeCalls = 0
        }
        let fixture = LockedBox(IsoFixture())

        HubMockURLProtocol.register(host: host) { request in
            let ownCaller: [String: Any] = ["hubId": "hub-iso", "providerId": "dot", "accountId": "acc-a", "botId": "bot-dot"]
            let peerCaller: [String: Any] = ["hubId": "hub-iso", "providerId": "dot", "accountId": "acc-b", "botId": "bot-peer"]
            let foreignHubCaller: [String: Any] = ["hubId": "hub-other", "providerId": "dot", "accountId": "acc-a", "botId": "bot-dot"]
            let target: [String: Any] = ["hubId": "hub-iso", "providerId": "grok", "accountId": "acc-b", "botId": "bot-grok"]
            let url = request.url!
            let path = url.path
            let method = request.httpMethod ?? "GET"
            let snap = fixture.withLock { $0 }

            if path.contains("/collab/") && method == "POST" {
                fixture.withLock { $0.writeCalls += 1 }
            }
            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "runtime": "rust", "hubId": "hub-iso", "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion, "minClientVersion": "0.27.0",
                    "capabilities": [HubProtocolConstants.workspaceCapability], "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/pairing/complete") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "accessToken": "tok-iso", "refreshToken": "ref-iso",
                    "device": [
                        "deviceId": "dev-iso", "accountId": "acc-a", "deviceKeyFingerprint": "fp-iso",
                        "createdAtMs": now, "accessExpiresAtMs": now + 600_000, "scopes": snap.grantScopes
                    ]
                ])
            }
            if path.hasSuffix("/workspace/membership") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "accountId": "acc-a", "workspaceMode": "shared_workspace",
                    "workspaceId": "ws-shared", "denied": [], "revision": "rev_12345678-abcd-ef01"
                ])
            }
            if path.hasSuffix("/config/events") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "latestConfigSeq": 1, "minRetainedConfigSeq": 1,
                    "requiresFullRefresh": false, "hasMore": false, "events": []
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true,
                    "previews": [
                        ["conversationId": "grp-shared", "title": "Shared Group", "kind": "group", "surface": "inbox", "unreadCount": 0],
                        ["conversationId": "dm-own", "title": "My DM", "kind": "dm", "surface": "inbox", "unreadCount": 0]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/grp-shared/snapshot") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "conversationId": "grp-shared", "resumeCursor": "cur-g1",
                    "conversation": ["conversationId": "grp-shared", "kind": "group", "accountId": "acc-b", "title": "Shared Group"],
                    "messages": []
                ])
            }
            if path.hasSuffix("/collab/runs") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "activeCount": 1, "serverTimeMs": now,
                    "runs": [
                        // Peer's run in authorized shared group -> readable!
                        [
                            "runId": "fcr_peer_shared", "hubId": "hub-iso",
                            "collabThreadId": "cth_peer", "collabScopeKey": String(repeating: "b", count: 64),
                            "sourceConversationId": "grp-shared", "sourceMessageId": "m-1",
                            "callerRoute": peerCaller, "callerDisplayName": "PeerBot",
                            "targetRoute": target, "targetDisplayName": "Grok",
                            "topicKey": "shared-topic", "turnIndex": 1, "state": "waiting_reply",
                            "stageLabel": "waiting_reply", "retryable": false, "updatedAtMs": now
                        ],
                        // Peer's run in DM -> MUST be rejected even with shared workspace!
                        [
                            "runId": "fcr_peer_dm_illegal", "hubId": "hub-iso",
                            "collabThreadId": "cth_dm_illegal", "collabScopeKey": String(repeating: "c", count: 64),
                            "sourceConversationId": "dm-own", "sourceMessageId": "m-2",
                            "callerRoute": peerCaller, "callerDisplayName": "PeerBot",
                            "targetRoute": target, "targetDisplayName": "Grok",
                            "topicKey": "dm-topic", "turnIndex": 1, "state": "waiting_reply",
                            "stageLabel": "waiting_reply", "retryable": false, "updatedAtMs": now
                        ],
                        // Foreign Hub ID -> MUST be rejected!
                        [
                            "runId": "fcr_foreign_hub", "hubId": "hub-other",
                            "collabThreadId": "cth_foreign", "collabScopeKey": String(repeating: "d", count: 64),
                            "sourceConversationId": "grp-shared", "sourceMessageId": "m-3",
                            "callerRoute": foreignHubCaller, "callerDisplayName": "EvilBot",
                            "targetRoute": target, "targetDisplayName": "Grok",
                            "topicKey": "evil", "turnIndex": 1, "state": "waiting_reply",
                            "stageLabel": "waiting_reply", "retryable": false, "updatedAtMs": now
                        ],
                        // Unlisted room -> MUST be rejected!
                        [
                            "runId": "fcr_unlisted", "hubId": "hub-iso",
                            "collabThreadId": "cth_unlisted", "collabScopeKey": String(repeating: "e", count: 64),
                            "sourceConversationId": "room-secret", "sourceMessageId": "m-4",
                            "callerRoute": ownCaller, "callerDisplayName": "Dot",
                            "targetRoute": target, "targetDisplayName": "Grok",
                            "topicKey": "secret", "turnIndex": 1, "state": "waiting_reply",
                            "stageLabel": "waiting_reply", "retryable": false, "updatedAtMs": now
                        ]
                    ]
                ])
            }
            if path.hasSuffix("/collab/threads") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true,
                    "threads": [[
                        "collabThreadId": "cth_peer", "hubId": "hub-iso",
                        "collabScopeKey": String(repeating: "b", count: 64),
                        "sourceConversationId": "grp-shared", "backingConversationId": "conv_b_peer",
                        "callerRoute": peerCaller, "callerDisplayName": "PeerBot",
                        "targetRoute": target, "targetDisplayName": "Grok",
                        "topicKey": "shared-topic", "status": "archived", "turnCount": 1, "memoryVersion": 1,
                        "updatedAtMs": now
                    ]]
                ])
            }
            if path.hasSuffix("/ws/tickets") {
                return try hubTestJSONResponse(url: url, body: ["ok": true, "ticket": "ws-iso"])
            }
            return try hubTestJSONResponse(url: url, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let profile = HubProfile(hubId: "hub-iso", accountId: "acc-a", displayName: "Iso Hub", endpointUrl: "https://\(host)")
        let client = try HubApiClient(profile: profile, store: store, session: makeMockSession(), nowMs: { now })
        _ = try await client.pair(pairingToken: "pair-iso")
        _ = try await client.confirmWorkspaceMembership(workspaceId: "ws-shared", denied: [])
        _ = try await client.pullConfigEventsAndRefreshPreviews()
        _ = try await client.syncConversation(conversationId: "grp-shared")

        let hubStore = HubStore(domainStore: store, session: makeMockSession(), notificationPoster: InMemoryHubNotificationPoster(), nowMs: { now })
        hubStore.selectedConversationId = "grp-shared"
        await hubStore.reconcileCollab()

        // 1. Only the authorized peer run in the shared group survives filtering!
        XCTAssertEqual(hubStore.collabFeed?.runs.map(\.runId), ["fcr_peer_shared"])
        let peerThread = try XCTUnwrap(hubStore.collabFeed?.threads.first)
        XCTAssertFalse(peerThread.ownsTopic(accountId: "acc-a"))

        // 2. Shared group READ vs WRITE separation: acc-a CANNOT reopen or create a topic under acc-b's thread (0 HTTP calls)!
        let reopenPeer = await hubStore.reopenCollabThread(peerThread)
        let createUnderPeer = await hubStore.createCollabThread(basedOn: peerThread, topicLabel: "Hijack")
        XCTAssertFalse(reopenPeer)
        XCTAssertFalse(createUnderPeer)
        XCTAssertEqual(fixture.withLock { $0.writeCalls }, 0, "Non-owner thread mutation must be blocked locally")

        // 3. Read-only device (missing sync:write) cannot cancel active runs (0 HTTP calls)
        let roStore = HubDomainStore(backend: InMemoryHubSecretStore())
        fixture.withLock { $0.grantScopes = ["sync:read"] }
        let roProfile = HubProfile(hubId: "hub-iso", accountId: "acc-a", displayName: "RO Hub", endpointUrl: "https://\(host)")
        let roClient = try HubApiClient(profile: roProfile, store: roStore, session: makeMockSession(), nowMs: { now })
        _ = try await roClient.pair(pairingToken: "pair-ro")
        _ = try await roClient.confirmWorkspaceMembership(workspaceId: "ws-shared", denied: [])
        _ = try await roClient.pullConfigEventsAndRefreshPreviews()
        _ = try await roClient.syncConversation(conversationId: "grp-shared")

        let roHubStore = HubStore(domainStore: roStore, session: makeMockSession(), notificationPoster: InMemoryHubNotificationPoster(), nowMs: { now })
        roHubStore.selectedConversationId = "grp-shared"
        await roHubStore.reconcileCollab()
        XCTAssertFalse(roHubStore.canMutateCollab)
        let roRun = try XCTUnwrap(roHubStore.activeCollabRuns.first)
        let roCancel = await roHubStore.cancelCollabRun(roRun)
        XCTAssertFalse(roCancel)
        XCTAssertEqual(fixture.withLock { $0.writeCalls }, 0, "Read-only device without sync:write must emit 0 write calls")

        // 4. Switching to a second Hub domain immediately isolates collabFeed
        let domainB = HubProfile(hubId: "hub-beta", accountId: "acc-z", displayName: "Beta", endpointUrl: "https://hub-b.example.test")
        try hubStore.addProfile(domainB)
        await hubStore.switchDomain(to: domainB.domainKey)
        XCTAssertNil(hubStore.collabFeed, "Switching domain must never leak previous domain's collabFeed")
    }

    // MARK: - 17. Late Events After Revocation Must NEVER Restore Revoked Cache

    @MainActor
    func testLateEventsAfterRevocationNeverRestoreCache() async throws {
        let host = "hub-i3-rev.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000

        HubMockURLProtocol.register(host: host) { request in
            let caller: [String: Any] = ["hubId": "hub-rev", "providerId": "dot", "accountId": "acc-r", "botId": "bot-dot"]
            let target: [String: Any] = ["hubId": "hub-rev", "providerId": "gemini", "accountId": "acc-r", "botId": "bot-gem"]
            let url = request.url!
            let path = url.path
            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "runtime": "rust", "hubId": "hub-rev", "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion, "minClientVersion": "0.27.0",
                    "capabilities": [], "wsPath": "/api/hub/v1/ws", "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/pairing/complete") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "accessToken": "tok-rev", "refreshToken": "ref-rev",
                    "device": [
                        "deviceId": "dev-rev", "accountId": "acc-r", "deviceKeyFingerprint": "fp-rev",
                        "createdAtMs": now, "accessExpiresAtMs": now + 600_000, "scopes": ["sync:read", "sync:write"]
                    ]
                ])
            }
            if path.hasSuffix("/config/events") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "latestConfigSeq": 1, "minRetainedConfigSeq": 1,
                    "requiresFullRefresh": false, "hasMore": false, "events": []
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true,
                    "previews": [
                        ["conversationId": "room-1", "title": "Room 1", "kind": "group", "surface": "inbox", "unreadCount": 0],
                        ["conversationId": "room-2", "title": "Room 2", "kind": "group", "surface": "inbox", "unreadCount": 0]
                    ]
                ])
            }
            if path.hasSuffix("/collab/runs") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "activeCount": 2, "serverTimeMs": now,
                    "runs": [
                        [
                            "runId": "fcr_r1", "hubId": "hub-rev", "collabThreadId": "cth_r1",
                            "collabScopeKey": String(repeating: "1", count: 64),
                            "sourceConversationId": "room-1", "sourceMessageId": "m-1",
                            "callerRoute": caller, "callerDisplayName": "Dot",
                            "targetRoute": target, "targetDisplayName": "Gem",
                            "topicKey": "t1", "turnIndex": 1, "state": "waiting_reply",
                            "stageLabel": "waiting_reply", "retryable": false, "updatedAtMs": now
                        ],
                        [
                            "runId": "fcr_r2", "hubId": "hub-rev", "collabThreadId": "cth_r2",
                            "collabScopeKey": String(repeating: "2", count: 64),
                            "sourceConversationId": "room-2", "sourceMessageId": "m-2",
                            "callerRoute": caller, "callerDisplayName": "Dot",
                            "targetRoute": target, "targetDisplayName": "Gem",
                            "topicKey": "t2", "turnIndex": 1, "state": "waiting_reply",
                            "stageLabel": "waiting_reply", "retryable": false, "updatedAtMs": now
                        ]
                    ]
                ])
            }
            if path.hasSuffix("/collab/threads") {
                return try hubTestJSONResponse(url: url, body: ["ok": true, "threads": []])
            }
            return try hubTestJSONResponse(url: url, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let poster = InMemoryHubNotificationPoster(initialStatus: .authorized)
        let hubStore = HubStore(domainStore: store, session: makeMockSession(), notificationPoster: poster, nowMs: { now })
        let profile = HubProfile(hubId: "hub-rev", accountId: "acc-r", displayName: "Rev Hub", endpointUrl: "https://\(host)")
        try hubStore.addProfile(profile)
        await hubStore.pairActiveHub(pairingToken: "pair-rev")
        await hubStore.reconcileCollab()
        XCTAssertEqual(hubStore.activeCollabRuns.count, 2)

        // 1. Room membership revocation for room-1 clears room-1 runs; late collabEvent for room-1 MUST NOT restore it!
        await hubStore.handleStreamSignal(.membershipRevoked(reason: "membership_revoked"), for: profile, conversationId: "room-1")
        XCTAssertEqual(hubStore.collabFeed?.runs.map(\.runId), ["fcr_r2"])

        await hubStore.handleStreamSignal(
            .collabEvent(conversationId: "room-1", eventType: "collab_run.updated", eventId: "ev-late-1", runId: "fcr_r1", collabThreadId: "cth_r1", state: "completed"),
            for: profile,
            conversationId: "room-1"
        )
        XCTAssertEqual(hubStore.collabFeed?.runs.map(\.runId), ["fcr_r2"], "Late collab event for revoked room must NOT restore cache")
        XCTAssertTrue(poster.deliveredRequests().isEmpty)

        // 2. Device revocation clears all credentials, collabFeed, and domain notifications; late WS signals NEVER restore cache!
        await hubStore.handleStreamSignal(.deviceRevoked(reason: "device_revoked"), for: profile, conversationId: "room-2")
        XCTAssertNil(hubStore.activeDomain?.grant)
        XCTAssertNil(hubStore.collabFeed)
        let expectedPrefix = HubNotificationPrivacySanitizer.domainIdentifierPrefix(hubId: "hub-rev", accountId: "acc-r")
        XCTAssertTrue(poster.recordedRemovedPrefixes().contains(expectedPrefix))

        await hubStore.handleStreamSignal(
            .collabEvent(conversationId: "room-2", eventType: "collab_run.updated", eventId: "ev-late-2", runId: "fcr_r2", collabThreadId: "cth_r2", state: "completed"),
            for: profile,
            conversationId: "room-2"
        )
        XCTAssertNil(hubStore.collabFeed, "Late WS event after device revocation must NEVER restore collab cache")
        XCTAssertTrue(poster.deliveredRequests().isEmpty)
    }

    // MARK: - 18. Private Static Notifications, Deduplication, Mute, Honest Denial/Failure & Background Pause

    @MainActor
    func testNotificationsPrivacyRedactionDeduplicationMuteAndHonestFailures() async throws {
        let host = "hub-i3-notif.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000

        struct NotifFixture {
            var runIds: [String] = ["fcr_hist_0"]
        }
        let fixture = LockedBox(NotifFixture())

        @Sendable func makeTerminalRun(id: String) -> [String: Any] {
            let caller: [String: Any] = ["hubId": "hub-n", "providerId": "dot", "accountId": "acc-n", "botId": "bot-dot"]
            let target: [String: Any] = ["hubId": "hub-n", "providerId": "gemini", "accountId": "acc-n", "botId": "bot-gem"]
            return [
                "runId": id, "hubId": "hub-n", "collabThreadId": "cth_n1",
                "collabScopeKey": String(repeating: "f", count: 64),
                "sourceConversationId": "room-n", "sourceMessageId": "m-1",
                "callerRoute": caller, "callerDisplayName": "SecretBotName",
                "targetRoute": target, "targetDisplayName": "PrivateTarget",
                "topicKey": "secret-topic", "turnIndex": 1, "state": "completed",
                "stageLabel": "completed", "retryable": false,
                "coreQuestion": "Bearer sk-secret-token https://private.corp/leak",
                "replySummary": "cookie=__Secure-1PSID refreshToken=topsecret",
                "updatedAtMs": now, "completedAtMs": now
            ]
        }

        HubMockURLProtocol.register(host: host) { request in
            let url = request.url!
            let path = url.path
            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "runtime": "rust", "hubId": "hub-n", "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion, "minClientVersion": "0.27.0",
                    "capabilities": [], "wsPath": "/api/hub/v1/ws", "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/pairing/complete") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "accessToken": "tok-n", "refreshToken": "ref-n",
                    "device": [
                        "deviceId": "dev-n", "accountId": "acc-n", "deviceKeyFingerprint": "fp-n",
                        "createdAtMs": now, "accessExpiresAtMs": now + 600_000, "scopes": ["sync:read", "sync:write"]
                    ]
                ])
            }
            if path.hasSuffix("/config/events") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "latestConfigSeq": 1, "minRetainedConfigSeq": 1,
                    "requiresFullRefresh": false, "hasMore": false, "events": []
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true,
                    "previews": [["conversationId": "room-n", "title": "Confidential Room", "kind": "dm", "surface": "inbox", "unreadCount": 0]]
                ])
            }
            if path.hasSuffix("/collab/runs") {
                let ids = fixture.withLock { $0.runIds }
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "activeCount": 0, "serverTimeMs": now,
                    "runs": ids.map { makeTerminalRun(id: $0) }
                ])
            }
            if path.hasSuffix("/collab/threads") {
                return try hubTestJSONResponse(url: url, body: ["ok": true, "threads": []])
            }
            return try hubTestJSONResponse(url: url, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let poster = InMemoryHubNotificationPoster(initialStatus: .authorized)
        let hubStore = HubStore(domainStore: store, session: makeMockSession(), notificationPoster: poster, nowMs: { now })
        let profile = HubProfile(hubId: "hub-n", accountId: "acc-n", displayName: "Notif Hub", endpointUrl: "https://\(host)")
        try hubStore.addProfile(profile)
        await hubStore.pairActiveHub(pairingToken: "pair-n")

        // 1. Cold-start baseline suppresses historical terminal run fcr_hist_0
        XCTAssertTrue(poster.deliveredRequests().isEmpty, "Initial baseline must not flood notifications for old terminal runs")
        XCTAssertEqual(hubStore.lastNotificationDeliveryResult, .suppressedBaseline)

        // 2. New terminal run delivers ONCE with strictly redacted static copy (zero secrets/prompts/names/accounts)
        fixture.withLock { $0.runIds.append("fcr_new_1") }
        await hubStore.reconcileCollab(eventId: "ev-n1")
        XCTAssertEqual(poster.deliveredRequests().count, 1)
        let delivered = try XCTUnwrap(poster.deliveredRequests().first)
        XCTAssertEqual(delivered.title, "BotArk")
        XCTAssertEqual(delivered.body, "后台协作已结束，打开应用查看")
        XCTAssertFalse(HubNotificationPrivacySanitizer.containsSensitiveMaterial(delivered.body))
        XCTAssertFalse(delivered.body.contains("sk-secret"))
        XCTAssertFalse(delivered.body.contains("Confidential"))
        XCTAssertFalse(delivered.body.contains("acc-n"))
        XCTAssertFalse(delivered.identifier.contains("acc-n"))

        // 3. Replaying same runId / eventId across reconciles produces 0 duplicates
        await hubStore.reconcileCollab(eventId: "ev-n1")
        await hubStore.reconcileCollab(eventId: "ev-n2")
        XCTAssertEqual(poster.deliveredRequests().count, 1)

        // 4. Mute suppresses notifications AND prevents replay on unmute
        await hubStore.toggleCollabNotificationsMuted()
        fixture.withLock { $0.runIds.append("fcr_muted_2") }
        await hubStore.reconcileCollab(eventId: "ev-n3")
        XCTAssertEqual(poster.deliveredRequests().count, 1)
        XCTAssertEqual(hubStore.lastNotificationDeliveryResult, .suppressedMuted)

        await hubStore.toggleCollabNotificationsMuted() // unmute
        await hubStore.reconcileCollab(eventId: "ev-n4")
        XCTAssertEqual(poster.deliveredRequests().count, 1, "Unmuting must NOT replay runs completed while muted")

        // 5. Permission denied MUST honestly report failure and MUST NOT mark run as delivered!
        poster.setAuthorizationStatus(.denied)
        fixture.withLock { $0.runIds.append("fcr_denied_3") }
        await hubStore.reconcileCollab(eventId: "ev-n5")
        XCTAssertEqual(poster.deliveredRequests().count, 1)
        XCTAssertEqual(hubStore.lastNotificationDeliveryResult, .deniedNotAuthorized(status: .denied))
        XCTAssertFalse(hubStore.lastNotificationDeliveryResult?.didDeliver ?? true)
        XCTAssertTrue(hubStore.notificationStatusSummary.contains("拒绝"))
        XCTAssertFalse(hubStore.activeDomain?.notifiedCollabRunIds.contains("fcr_denied_3") ?? true)

        // 6. System delivery error MUST honestly report failure and MUST NOT mark run as delivered!
        poster.setAuthorizationStatus(.authorized)
        poster.setForcedDeliveryError("UNErrorDomain code=1")
        await hubStore.reconcileCollab(eventId: "ev-n6")
        XCTAssertEqual(poster.deliveredRequests().count, 1)
        XCTAssertEqual(hubStore.lastNotificationDeliveryResult, .failed(reason: "UNErrorDomain code=1"))
        XCTAssertTrue(hubStore.notificationStatusSummary.contains("失败"))
        XCTAssertFalse(hubStore.activeDomain?.notifiedCollabRunIds.contains("fcr_denied_3") ?? true)

        // 7. Background suspension honestly reports pause & does not pretend real-time push
        poster.setForcedDeliveryError(nil)
        await hubStore.handleScenePhase(isForegroundActive: false)
        XCTAssertEqual(hubStore.connectionStatus, .backgroundSuspended)
        XCTAssertTrue(hubStore.notificationStatusSummary.contains("后台挂起不维持实时推送"))
        await hubStore.reconcileCollab(eventId: "ev-n7")
        XCTAssertEqual(hubStore.lastNotificationDeliveryResult, .suppressedBackgroundSuspended)
        XCTAssertEqual(poster.deliveredRequests().count, 1)
    }

    // MARK: - 19. Reconnect & Cold App Restart Recovery (HUB_RESTART_INTERRUPTED + Zero Duplicate Alerts)

    @MainActor
    func testReconnectAndAppRestartReconciliationWithHubRestartInterrupted() async throws {
        let host = "hub-i3-rec.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000

        struct RecFixture {
            var hubRestarted = false
            var retryCalls = 0
        }
        let fixture = LockedBox(RecFixture())

        HubMockURLProtocol.register(host: host) { request in
            let caller: [String: Any] = ["hubId": "hub-rec", "providerId": "dot", "accountId": "acc-rec", "botId": "bot-dot"]
            let target: [String: Any] = ["hubId": "hub-rec", "providerId": "gemini", "accountId": "acc-rec", "botId": "bot-gem"]
            let url = request.url!
            let path = url.path
            let snap = fixture.withLock { $0 }

            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "runtime": "rust", "hubId": "hub-rec", "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion, "minClientVersion": "0.27.0",
                    "capabilities": [], "wsPath": "/api/hub/v1/ws", "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/pairing/complete") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "accessToken": "tok-rec", "refreshToken": "ref-rec",
                    "device": [
                        "deviceId": "dev-rec", "accountId": "acc-rec", "deviceKeyFingerprint": "fp-rec",
                        "createdAtMs": now, "accessExpiresAtMs": now + 600_000, "scopes": ["sync:read", "sync:write"]
                    ]
                ])
            }
            if path.hasSuffix("/config/events") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "latestConfigSeq": 2, "minRetainedConfigSeq": 1,
                    "requiresFullRefresh": false, "hasMore": false, "events": []
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true,
                    "previews": [["conversationId": "room-rec", "title": "Recovery Room", "kind": "dm", "surface": "inbox", "unreadCount": 0]]
                ])
            }
            if path.hasSuffix("/conversations/room-rec/snapshot") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "conversationId": "room-rec", "resumeCursor": "cur-rec-1",
                    "conversation": ["conversationId": "room-rec", "kind": "dm", "accountId": "acc-rec"],
                    "messages": [["messageId": "m-1", "conversationId": "room-rec", "authorId": "acc-rec", "authorKind": "user", "text": "Start", "seq": 1]]
                ])
            }
            if path.hasSuffix("/conversations/room-rec/events") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "conversationId": "room-rec", "opaqueCursor": "cur-rec-2",
                    "requiresSnapshot": false, "hasMore": false, "events": []
                ])
            }
            if path.hasSuffix("/collab/runs") {
                let runs: [[String: Any]]
                if !snap.hubRestarted {
                    runs = [
                        [
                            "runId": "fcr_live_1", "hubId": "hub-rec", "collabThreadId": "cth_rec",
                            "collabScopeKey": String(repeating: "7", count: 64),
                            "sourceConversationId": "room-rec", "sourceMessageId": "m-1",
                            "callerRoute": caller, "callerDisplayName": "Dot",
                            "targetRoute": target, "targetDisplayName": "Gem",
                            "topicKey": "default", "turnIndex": 1, "state": "waiting_reply",
                            "stageLabel": "waiting_reply", "retryable": false, "updatedAtMs": now
                        ],
                        [
                            "runId": "fcr_live_2", "hubId": "hub-rec", "collabThreadId": "cth_rec",
                            "collabScopeKey": String(repeating: "7", count: 64),
                            "sourceConversationId": "room-rec", "sourceMessageId": "m-1",
                            "callerRoute": caller, "callerDisplayName": "Dot",
                            "targetRoute": target, "targetDisplayName": "Gem",
                            "topicKey": "default", "turnIndex": 2, "state": "queued",
                            "stageLabel": "queued", "retryable": false, "updatedAtMs": now
                        ]
                    ]
                } else {
                    runs = [
                        [
                            "runId": "fcr_live_1", "hubId": "hub-rec", "collabThreadId": "cth_rec",
                            "collabScopeKey": String(repeating: "7", count: 64),
                            "sourceConversationId": "room-rec", "sourceMessageId": "m-1",
                            "callerRoute": caller, "callerDisplayName": "Dot",
                            "targetRoute": target, "targetDisplayName": "Gem",
                            "topicKey": "default", "turnIndex": 1, "state": "completed",
                            "stageLabel": "completed", "retryable": false, "updatedAtMs": now + 100, "completedAtMs": now + 100
                        ],
                        [
                            "runId": "fcr_live_2", "hubId": "hub-rec", "collabThreadId": "cth_rec",
                            "collabScopeKey": String(repeating: "7", count: 64),
                            "sourceConversationId": "room-rec", "sourceMessageId": "m-1",
                            "callerRoute": caller, "callerDisplayName": "Dot",
                            "targetRoute": target, "targetDisplayName": "Gem",
                            "topicKey": "default", "turnIndex": 2, "state": "failed",
                            "stageLabel": "failed", "retryable": true,
                            "errorCode": "HUB_RESTART_INTERRUPTED",
                            "errorMessage": "Interrupted by Hub restart; explicit retry required.",
                            "recoveryAction": "retry_turn",
                            "updatedAtMs": now + 100, "completedAtMs": now + 100
                        ]
                    ]
                }
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "activeCount": snap.hubRestarted ? 0 : 2, "serverTimeMs": now + 100, "runs": runs
                ])
            }
            if path.hasSuffix("/collab/runs/fcr_live_2/retry") {
                fixture.withLock { $0.retryCalls += 1 }
                return try hubTestJSONResponse(url: url, status: 201, body: [
                    "ok": true, "deduplicated": false, "retriedFromRunId": "fcr_live_2",
                    "run": [
                        "runId": "fcr_live_3", "hubId": "hub-rec", "collabThreadId": "cth_rec",
                        "collabScopeKey": String(repeating: "7", count: 64),
                        "sourceConversationId": "room-rec", "sourceMessageId": "m-1",
                        "callerRoute": caller, "callerDisplayName": "Dot",
                        "targetRoute": target, "targetDisplayName": "Gem",
                        "topicKey": "default", "turnIndex": 3, "state": "queued",
                        "stageLabel": "queued", "retryable": false, "retryOfRunId": "fcr_live_2", "updatedAtMs": now + 200
                    ]
                ])
            }
            if path.hasSuffix("/collab/threads") {
                return try hubTestJSONResponse(url: url, body: ["ok": true, "threads": []])
            }
            if path.hasSuffix("/ws/tickets") {
                return try hubTestJSONResponse(url: url, body: ["ok": true, "ticket": "ws-rec"])
            }
            return try hubTestJSONResponse(url: url, status: 404, body: ["ok": false])
        }

        let sharedSecretStore = InMemoryHubSecretStore()
        let store1 = HubDomainStore(backend: sharedSecretStore)
        let poster = InMemoryHubNotificationPoster(initialStatus: .authorized)
        let hubStore1 = HubStore(domainStore: store1, session: makeMockSession(), notificationPoster: poster, nowMs: { now })
        let profile = HubProfile(hubId: "hub-rec", accountId: "acc-rec", displayName: "Rec Hub", endpointUrl: "https://\(host)")
        try hubStore1.addProfile(profile)
        await hubStore1.pairActiveHub(pairingToken: "pair-rec")
        await hubStore1.openConversation("room-rec")
        XCTAssertEqual(hubStore1.activeCollabRuns.count, 2)
        XCTAssertTrue(poster.deliveredRequests().isEmpty)

        // Simulate disconnect + Hub restart convergence -> reconnect reconcile
        fixture.withLock { $0.hubRestarted = true }
        await hubStore1.reconcileAfterReconnect()
        XCTAssertEqual(hubStore1.activeCollabRuns.count, 0, "Active runs must converge deterministically to 0")
        XCTAssertEqual(poster.deliveredRequests().count, 2, "Each newly terminal run notifies once")

        // Cold App restart with a brand new HubStore reading the persisted Keychain domain store -> 0 duplicate notifications!
        let store2 = HubDomainStore(backend: sharedSecretStore)
        let hubStore2 = HubStore(domainStore: store2, session: makeMockSession(), notificationPoster: poster, nowMs: { now + 500 })
        hubStore2.selectedConversationId = "room-rec"
        await hubStore2.reconcileAfterReconnect()
        XCTAssertEqual(hubStore2.activeCollabRuns.count, 0)
        XCTAssertEqual(poster.deliveredRequests().count, 2, "Cold restart reconcile must produce ZERO duplicate notifications")

        // Interrupted run is explicitly retryable via server authorization
        let interrupted = try XCTUnwrap(hubStore2.collabFeed?.runs.first { $0.runId == "fcr_live_2" })
        XCTAssertEqual(interrupted.errorCode, "HUB_RESTART_INTERRUPTED")
        XCTAssertTrue(interrupted.canRetry)
        let retried = await hubStore2.retryCollabRun(interrupted, retryIdempotencyKey: "restart-retry-1")
        XCTAssertTrue(retried)
        XCTAssertEqual(fixture.withLock { $0.retryCalls }, 1)
    }

    // MARK: - 20. I2 Follow-Up Polish: Mandatory Attachment accountId & Draft Preservation on Queue Budget Reject

    @MainActor
    func testI2PolishRequiredAttachmentAccountIdAndDraftPreservationOnBudgetReject() async throws {
        let host = "hub-i3-polish.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        let tinyPNG = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D])

        HubMockURLProtocol.register(host: host) { request in
            let url = request.url!
            let path = url.path
            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "runtime": "rust", "hubId": "hub-pol", "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion, "minClientVersion": "0.27.0",
                    "capabilities": [], "wsPath": "/api/hub/v1/ws", "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/pairing/complete") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "accessToken": "tok-pol", "refreshToken": "ref-pol",
                    "device": [
                        "deviceId": "dev-pol", "accountId": "acc-pol", "deviceKeyFingerprint": "fp-pol",
                        "createdAtMs": now, "accessExpiresAtMs": now + 600_000,
                        "scopes": ["sync:read", "sync:write", "attachment:read"]
                    ]
                ])
            }
            if path.hasSuffix("/conversations/room-pol/snapshot") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "conversationId": "room-pol", "resumeCursor": "cur-pol",
                    "conversation": ["conversationId": "room-pol", "kind": "dm", "accountId": "acc-pol"],
                    "messages": [[
                        "messageId": "m-1", "conversationId": "room-pol", "authorId": "acc-pol",
                        "authorKind": "user", "text": "Pic", "seq": 1,
                        "attachments": [[
                            "attachmentId": "att-missing-acc", "conversationId": "room-pol",
                            "name": "a.png", "mimeType": "image/png", "sizeBytes": tinyPNG.count
                        ]]
                    ]]
                ])
            }
            if path.hasSuffix("/conversations/room-pol/attachments/att-missing-acc") {
                // Intentionally omit accountId -> MUST be rejected fail-closed!
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true,
                    "attachment": [
                        "attachmentId": "att-missing-acc",
                        "conversationId": "room-pol",
                        "name": "a.png",
                        "mimeType": "image/png",
                        "sizeBytes": tinyPNG.count,
                        "data": tinyPNG.base64EncodedString()
                    ]
                ])
            }
            return try hubTestJSONResponse(url: url, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let profile = HubProfile(hubId: "hub-pol", accountId: "acc-pol", displayName: "Pol Hub", endpointUrl: "https://\(host)")
        let client = try HubApiClient(profile: profile, store: store, session: makeMockSession(), nowMs: { now })
        _ = try await client.pair(pairingToken: "pair-pol", includeAttachmentRead: true)
        _ = try await client.syncConversation(conversationId: "room-pol")

        // 1. Attachment download missing accountId fails closed
        do {
            _ = try await client.fetchAttachment(conversationId: "room-pol", attachmentId: "att-missing-acc")
            XCTFail("Attachment download missing accountId must fail closed")
        } catch HubClientError.malformedResponse(let reason) {
            XCTAssertTrue(reason.contains("accountId"))
        }

        // 2. HubStore.sendMessage returns false when attachment validation / budget fails so UI keeps user draft!
        let hubStore = HubStore(domainStore: store, session: makeMockSession(), notificationPoster: InMemoryHubNotificationPoster(), nowMs: { now })
        let invalidAttachment = HubAttachmentUploadInput(mimeType: "image/png", data: Data("not-a-png".utf8))
        let enqueued = await hubStore.sendMessage(
            conversationId: "room-pol",
            text: "Keep my draft!",
            attachments: [invalidAttachment]
        )
        XCTAssertFalse(enqueued, "Failed enqueue must return false so UI does not clear user draft")
        XCTAssertTrue(hubStore.activeDomain?.queue.isEmpty ?? false)
    }

    // MARK: - 21. Rework: Concurrent Dual-Frame Notification Dedup, Explicit History Room, Shared Retry Gate & Remote-Lease Cancel Notice

    @MainActor
    func testReworkSingleFlightNotificationsExplicitHistoryRoomAndRemoteCancelNotice() async throws {
        let host = "hub-i3-rework1.example.test"
        defer { HubMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        struct Rw1Fixture {
            var runState = "waiting_reply"
            var cancelReturnsStillActive = true
        }
        let fixture = LockedBox(Rw1Fixture())

        @Sendable func makeCaller() -> [String: Any] {
            ["hubId": "hub-rw1", "providerId": "dot", "accountId": "acc-a", "botId": "bot-dot"]
        }
        @Sendable func makeTarget() -> [String: Any] {
            ["hubId": "hub-rw1", "providerId": "gemini", "accountId": "acc-a", "botId": "bot-gem"]
        }
        @Sendable func makeRun(state: String) -> [String: Any] {
            [
                "runId": "fcr_rw_1", "hubId": "hub-rw1", "collabThreadId": "cth_rw_1",
                "collabScopeKey": String(repeating: "9", count: 64),
                "sourceConversationId": "room-top", "sourceMessageId": "m-1",
                "callerRoute": makeCaller(), "callerDisplayName": "Dot",
                "targetRoute": makeTarget(), "targetDisplayName": "Gem",
                "topicKey": "top-topic", "topicLabel": "顶层活跃主题", "turnIndex": 1,
                "state": state, "stageLabel": state, "retryable": false,
                "coreQuestion": "Check status", "inboundMessageId": "bmsg-rw",
                "updatedAtMs": now
            ]
        }
        @Sendable func makeThread() -> [String: Any] {
            [
                "collabThreadId": "cth_rw_1", "hubId": "hub-rw1",
                "collabScopeKey": String(repeating: "9", count: 64),
                "sourceConversationId": "room-top", "backingConversationId": "conv_backing_rw",
                "callerRoute": makeCaller(), "callerDisplayName": "Dot",
                "targetRoute": makeTarget(), "targetDisplayName": "Gem",
                "topicKey": "top-topic", "topicLabel": "顶层活跃主题",
                "status": "active", "turnCount": 1, "memoryVersion": 1, "updatedAtMs": now
            ]
        }

        HubMockURLProtocol.register(host: host) { request in
            let url = request.url!
            let path = url.path
            let snap = fixture.withLock { $0 }

            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "runtime": "rust", "hubId": "hub-rw1", "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion, "minClientVersion": "0.27.0",
                    "capabilities": [], "wsPath": "/api/hub/v1/ws", "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/pairing/complete") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "accessToken": "tok-rw1", "refreshToken": "ref-rw1",
                    "device": [
                        "deviceId": "dev-rw1", "accountId": "acc-a", "deviceKeyFingerprint": "fp-rw1",
                        "createdAtMs": now, "accessExpiresAtMs": now + 600_000, "scopes": ["sync:read", "sync:write"]
                    ]
                ])
            }
            if path.hasSuffix("/config/events") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "latestConfigSeq": 1, "minRetainedConfigSeq": 1,
                    "requiresFullRefresh": false, "hasMore": false, "events": []
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true,
                    "previews": [["conversationId": "room-top", "title": "Top Room", "kind": "group", "surface": "inbox", "unreadCount": 0]]
                ])
            }
            if path.hasSuffix("/collab/runs") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "activeCount": snap.runState == "waiting_reply" ? 1 : 0,
                    "serverTimeMs": now, "runs": [makeRun(state: snap.runState)]
                ])
            }
            if path.hasSuffix("/collab/threads") {
                return try hubTestJSONResponse(url: url, body: ["ok": true, "threads": [makeThread()]])
            }
            if path.hasSuffix("/collab/threads/cth_rw_1") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "thread": makeThread(), "runs": [makeRun(state: snap.runState)],
                    "messages": [[
                        "messageId": "bmsg-rw", "conversationId": "conv_backing_rw",
                        "status": "active", "authorRoute": makeTarget(), "text": "Direct top-bar answer"
                    ]]
                ])
            }
            if path.hasSuffix("/collab/runs/fcr_rw_1/cancel") {
                let returnedState = snap.cancelReturnsStillActive ? "waiting_reply" : "cancelled"
                if !snap.cancelReturnsStillActive {
                    fixture.withLock { $0.runState = "cancelled" }
                }
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "alreadyTerminal": false, "abortedUpstream": !snap.cancelReturnsStillActive,
                    "run": makeRun(state: returnedState)
                ])
            }
            if path.hasSuffix("/ws/tickets") {
                return try hubTestJSONResponse(url: url, body: ["ok": true, "ticket": "ws-rw1"])
            }
            return try hubTestJSONResponse(url: url, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let poster = InMemoryHubNotificationPoster(initialStatus: .authorized)
        poster.setPostDelayNanoseconds(25_000_000)
        let hubStore = HubStore(domainStore: store, session: makeMockSession(), notificationPoster: poster, nowMs: { now })
        let profile = HubProfile(hubId: "hub-rw1", accountId: "acc-a", displayName: "RW1 Hub", endpointUrl: "https://\(host)")
        try hubStore.addProfile(profile)
        await hubStore.pairActiveHub(pairingToken: "pair-rw1")

        // 1. With selectedConversationId == nil, opening history from top-level Active Runs loads threads & detail via explicit conversationId!
        XCTAssertNil(hubStore.selectedConversationId)
        await hubStore.selectCollabThread("cth_rw_1", conversationId: "room-top")
        XCTAssertEqual(hubStore.collabFeed?.threads.map(\.collabThreadId), ["cth_rw_1"])
        XCTAssertEqual(hubStore.collabFeed?.detail?.targetAnswersByMessageId["bmsg-rw"], "Direct top-bar answer")

        // 2. Remote-lease cancel returning an active run reports honest pending-abort notice; terminal cancel reports cancelled notice
        let activeRun = try XCTUnwrap(hubStore.activeCollabRuns.first)
        let pendingCancelOk = await hubStore.cancelCollabRun(activeRun)
        XCTAssertTrue(pendingCancelOk)
        XCTAssertEqual(hubStore.collabNotice, "已提交取消请求，等待执行节点中止")

        fixture.withLock { $0.cancelReturnsStillActive = false }
        let terminalCancelOk = await hubStore.cancelCollabRun(activeRun)
        XCTAssertTrue(terminalCancelOk)
        XCTAssertEqual(hubStore.collabNotice, "已取消该后台协作任务")

        // 3. Concurrent dual-frame WS events (collab_run.updated + collab_thread.updated with distinct eventIds)
        //    + async yielding notification poster must deliver EXACTLY ONE notification!
        fixture.withLock { $0.runState = "completed" }
        // Use a fresh runId transition by simulating another run completion via dual concurrent calls
        let runForConcurrent = HubCollabRun(
            runId: "fcr_rw_peer",
            hubId: "hub-rw1",
            collabThreadId: "cth_rw_1",
            collabScopeKey: String(repeating: "9", count: 64),
            sourceConversationId: "room-top",
            sourceMessageId: "m-1",
            callerRoute: HubBotRoute(hubId: "hub-rw1", providerId: "dot", accountId: "acc-peer", botId: "bot-peer"),
            callerDisplayName: "Peer",
            targetRoute: HubBotRoute(hubId: "hub-rw1", providerId: "gemini", accountId: "acc-a", botId: "bot-gem"),
            targetDisplayName: "Gem",
            topicKey: "top-topic",
            turnIndex: 2,
            state: .failed,
            stageLabel: "failed",
            retryable: true
        )
        let ownRetryableRun = HubCollabRun(
            runId: "fcr_rw_own",
            hubId: "hub-rw1",
            collabThreadId: "cth_rw_1",
            collabScopeKey: String(repeating: "9", count: 64),
            sourceConversationId: "room-top",
            sourceMessageId: "m-1",
            callerRoute: HubBotRoute(hubId: "hub-rw1", providerId: "dot", accountId: "acc-a", botId: "bot-dot"),
            callerDisplayName: "Dot",
            targetRoute: HubBotRoute(hubId: "hub-rw1", providerId: "gemini", accountId: "acc-a", botId: "bot-gem"),
            targetDisplayName: "Gem",
            topicKey: "top-topic",
            turnIndex: 2,
            state: .failed,
            stageLabel: "failed",
            retryable: true
        )
        // Shared-group retry UI gate: non-owner acc-a cannot retry acc-peer's run; owner can retry only when sync:write is granted.
        XCTAssertFalse(runForConcurrent.canShowRetryAction(forAccountId: "acc-a", canMutateCollab: true))
        XCTAssertTrue(ownRetryableRun.canShowRetryAction(forAccountId: "acc-a", canMutateCollab: true))
        XCTAssertFalse(ownRetryableRun.canShowRetryAction(forAccountId: "acc-a", canMutateCollab: false))

        // Concurrent dual-event reconcile test on a fresh store so poster starts at 0 deliveries
        let concStore = HubDomainStore(backend: InMemoryHubSecretStore())
        let concPoster = InMemoryHubNotificationPoster(initialStatus: .authorized)
        concPoster.setPostDelayNanoseconds(30_000_000)
        fixture.withLock { $0.runState = "waiting_reply" }
        let concHubStore = HubStore(domainStore: concStore, session: makeMockSession(), notificationPoster: concPoster, nowMs: { now })
        try concHubStore.addProfile(profile)
        await concHubStore.pairActiveHub(pairingToken: "pair-rw1")
        XCTAssertEqual(concPoster.deliveredRequests().count, 0)

        fixture.withLock { $0.runState = "completed" }
        async let pass1: Void = concHubStore.reconcileCollab(conversationId: "room-top", selectedThreadId: nil, eventId: "ev-run-updated-1")
        async let pass2: Void = concHubStore.reconcileCollab(conversationId: "room-top", selectedThreadId: nil, eventId: "ev-thread-updated-2")
        _ = await (pass1, pass2)
        XCTAssertEqual(concPoster.deliveredRequests().count, 1, "Concurrent collab_run.updated + collab_thread.updated must deliver strictly 1 notification")
    }

    // MARK: - 22. Rework: Multi-Hub collabCapability Reset on Switch & Reconnect Skips Revoked/Removed Room

    @MainActor
    func testReworkMultiHubCapabilityResetAndReconnectSkipsRemovedRoom() async throws {
        let hostLegacy = "hub-i3-legacy-a.example.test"
        let hostRust = "hub-i3-rust-b.example.test"
        defer {
            HubMockURLProtocol.unregister(host: hostLegacy)
            HubMockURLProtocol.unregister(host: hostRust)
        }

        let now: Int64 = 1_760_000_000_000
        struct Rw2Fixture {
            var rustRoomStillPresent = true
            var rustRoomSyncCalls = 0
        }
        let fixture = LockedBox(Rw2Fixture())

        HubMockURLProtocol.register(host: hostLegacy) { request in
            let url = request.url!
            let path = url.path
            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "runtime": "rust", "hubId": "hub-leg", "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion, "minClientVersion": "0.27.0",
                    "capabilities": [], "wsPath": "/api/hub/v1/ws", "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/pairing/complete") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "accessToken": "tok-leg", "refreshToken": "ref-leg",
                    "device": [
                        "deviceId": "dev-leg", "accountId": "acc-1", "deviceKeyFingerprint": "fp-leg",
                        "createdAtMs": now, "accessExpiresAtMs": now + 600_000, "scopes": ["sync:read", "sync:write"]
                    ]
                ])
            }
            if path.hasSuffix("/config/events") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "latestConfigSeq": 1, "minRetainedConfigSeq": 1,
                    "requiresFullRefresh": false, "hasMore": false, "events": []
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                return try hubTestJSONResponse(url: url, body: ["ok": true, "previews": []])
            }
            if path.contains("/collab/") {
                return try hubTestJSONResponse(url: url, status: 404, body: ["ok": false, "code": "NOT_FOUND"])
            }
            return try hubTestJSONResponse(url: url, status: 404, body: ["ok": false])
        }

        HubMockURLProtocol.register(host: hostRust) { request in
            let url = request.url!
            let path = url.path
            let snap = fixture.withLock { $0 }

            if path.hasSuffix("/health") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "runtime": "rust", "hubId": "hub-rust", "hubVersion": "0.27.0",
                    "protocolVersion": HubProtocolConstants.protocolVersion, "minClientVersion": "0.27.0",
                    "capabilities": [], "wsPath": "/api/hub/v1/ws", "serverTimeMs": now
                ])
            }
            if path.hasSuffix("/pairing/complete") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "accessToken": "tok-rust", "refreshToken": "ref-rust",
                    "device": [
                        "deviceId": "dev-rust", "accountId": "acc-2", "deviceKeyFingerprint": "fp-rust",
                        "createdAtMs": now, "accessExpiresAtMs": now + 600_000, "scopes": ["sync:read", "sync:write"]
                    ]
                ])
            }
            if path.hasSuffix("/config/events") {
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "latestConfigSeq": 2, "minRetainedConfigSeq": 1,
                    "requiresFullRefresh": false, "hasMore": false, "events": []
                ])
            }
            if path.hasSuffix("/conversations/previews") {
                let previews: [[String: Any]] = snap.rustRoomStillPresent
                    ? [["conversationId": "room-rust", "title": "Rust Room", "kind": "group", "surface": "inbox", "unreadCount": 0]]
                    : []
                return try hubTestJSONResponse(url: url, body: ["ok": true, "previews": previews])
            }
            if path.hasSuffix("/conversations/room-rust/snapshot") || path.hasSuffix("/conversations/room-rust/events") {
                fixture.withLock { $0.rustRoomSyncCalls += 1 }
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "conversationId": "room-rust", "resumeCursor": "cur-r1",
                    "conversation": ["conversationId": "room-rust", "kind": "group", "accountId": "acc-2"],
                    "messages": []
                ])
            }
            if path.hasSuffix("/collab/runs") {
                let runs: [[String: Any]] = snap.rustRoomStillPresent ? [[
                    "runId": "fcr_rust_1", "hubId": "hub-rust", "collabThreadId": "cth_rust_1",
                    "collabScopeKey": String(repeating: "8", count: 64),
                    "sourceConversationId": "room-rust", "sourceMessageId": "m-1",
                    "callerRoute": ["hubId": "hub-rust", "providerId": "dot", "accountId": "acc-2", "botId": "bot-dot"],
                    "callerDisplayName": "Dot",
                    "targetRoute": ["hubId": "hub-rust", "providerId": "gemini", "accountId": "acc-2", "botId": "bot-gem"],
                    "targetDisplayName": "Gem",
                    "topicKey": "t1", "turnIndex": 1, "state": "waiting_reply",
                    "stageLabel": "waiting_reply", "retryable": false, "updatedAtMs": now
                ]] : []
                return try hubTestJSONResponse(url: url, body: [
                    "ok": true, "activeCount": runs.count, "serverTimeMs": now, "runs": runs
                ])
            }
            if path.hasSuffix("/collab/threads") {
                return try hubTestJSONResponse(url: url, body: ["ok": true, "threads": []])
            }
            if path.hasSuffix("/ws/tickets") {
                return try hubTestJSONResponse(url: url, body: ["ok": true, "ticket": "ws-rust"])
            }
            return try hubTestJSONResponse(url: url, status: 404, body: ["ok": false])
        }

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        let hubStore = HubStore(domainStore: store, session: makeMockSession(), notificationPoster: InMemoryHubNotificationPoster(), nowMs: { now })
        let legacyProfile = HubProfile(hubId: "hub-leg", accountId: "acc-1", displayName: "Legacy", endpointUrl: "https://\(hostLegacy)")
        let rustProfile = HubProfile(hubId: "hub-rust", accountId: "acc-2", displayName: "Rust", endpointUrl: "https://\(hostRust)")

        try hubStore.addProfile(legacyProfile)
        await hubStore.pairActiveHub(pairingToken: "pair-leg")
        XCTAssertEqual(hubStore.collabCapability, .unsupported)

        // 1. Switching from unsupported Hub A to Rust Hub B MUST reset collabCapability to .unknown (never leak .unsupported)
        try hubStore.addProfile(rustProfile)
        await hubStore.switchDomain(to: rustProfile.domainKey)
        XCTAssertEqual(hubStore.collabCapability, .unknown, "Switching Hub domain must reset collabCapability")

        await hubStore.pairActiveHub(pairingToken: "pair-rust")
        await hubStore.openConversation("room-rust")
        XCTAssertEqual(hubStore.collabCapability, .supported)
        XCTAssertEqual(hubStore.activeCollabRuns.count, 1)
        let syncCallsAfterOpen = fixture.withLock { $0.rustRoomSyncCalls }

        // 2. Room removed/revoked while disconnected -> reconcileAfterReconnect reloads previews first, clears selection, and SKIPS syncing removed room!
        fixture.withLock { $0.rustRoomStillPresent = false }
        await hubStore.reconcileAfterReconnect()
        XCTAssertNil(hubStore.selectedConversationId, "Removed room must be cleared after reconnect preview reload")
        XCTAssertEqual(
            fixture.withLock { $0.rustRoomSyncCalls },
            syncCallsAfterOpen,
            "reconcileAfterReconnect must NOT call syncConversation on a room removed in refreshed previews"
        )
        XCTAssertEqual(hubStore.activeCollabRuns.count, 0)
    }
}
