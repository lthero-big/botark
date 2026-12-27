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
}
