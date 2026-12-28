import Foundation
import XCTest
@testable import BotArk

private final class PermalinkLockedBox<Value>: @unchecked Sendable {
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

private final class PermalinkMockURLProtocol: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) throws -> (HTTPURLResponse, Data)

    private static let handlers = PermalinkLockedBox<[String: Handler]>([:])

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

private func permalinkJSONResponse(
    url: URL,
    status: Int = 200,
    headers: [String: String] = [:],
    body: [String: Any]
) throws -> (HTTPURLResponse, Data) {
    let data = try JSONSerialization.data(withJSONObject: body, options: [])
    var mergedHeaders = ["Content-Type": "application/json"]
    for (k, v) in headers { mergedHeaders[k] = v }
    let response = HTTPURLResponse(
        url: url,
        statusCode: status,
        httpVersion: "HTTP/1.1",
        headerFields: mergedHeaders
    )!
    return (response, data)
}

private func permalinkBodyJSON(from request: URLRequest) -> [String: Any]? {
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

/// RHEA-739 full contract & runtime tests aligned strictly with:
/// - `docs/architecture/rhea-736-message-permalink-and-cross-ref-contract.md`
/// - `docs/architecture/rhea-736-test-vectors.json`
/// Zero real credentials, zero live network calls.
final class HubPermalinkContractTests: XCTestCase {
    private func makeMockSession() -> URLSession {
        HubTransportSecurity.makeSecureSession(protocolClasses: [PermalinkMockURLProtocol.self])
    }

    private func makeSyntheticGrant(
        nowMs: Int64,
        scopes: [String] = ["sync:read", "sync:write"]
    ) -> HubGrant {
        HubGrant(
            deviceId: "dev_synth_ios_01",
            fingerprint: "fp_synth_01",
            accessToken: "synth_access_token_01",
            refreshToken: "synth_refresh_token_01",
            accessExpiresAtMs: nowMs + 600_000,
            grantedScopes: scopes
        )
    }

    private func makeSyntheticServerInfo(
        hubId: String,
        publicOrigin: String?,
        nowMs: Int64
    ) -> HubServerInfo {
        HubServerInfo(
            runtime: "rust",
            hubId: hubId,
            hubVersion: "0.27.1",
            buildCommit: "3b0fbb0",
            builtAt: "2026-12-28T00:00:00Z",
            protocolVersion: HubProtocolConstants.protocolVersion,
            minClientVersion: "0.27.0",
            capabilities: [
                HubProtocolConstants.workspaceCapability,
                "message_permalink_v1",
                "cross_conversation_references_v1"
            ],
            wsPath: "/api/hub/v1/ws",
            serverTimeMs: nowMs,
            publicOrigin: publicOrigin
        )
    }
    // MARK: - 1. Canonical Permalink Generation & Parsing (Positive Vectors)

    func testCanonicalPermalinkBuildAndParseIncludingDottedIdsAndMultiHub() throws {
        let link = try HubPermalinkCodec.buildCanonicalPermalink(
            origin: "https://bots.example.test:443/",
            conversationId: "conv_synth_group_long",
            messageId: "msg_synth_0120",
            hubId: nil,
            isSynced: true,
            seq: 120
        )
        XCTAssertEqual(link, "https://bots.example.test/c/conv_synth_group_long/m/msg_synth_0120")

        let parsed = try HubPermalinkCodec.parseCanonicalPermalink(link)
        XCTAssertEqual(parsed.origin, "https://bots.example.test")
        XCTAssertNil(parsed.hubId)
        XCTAssertEqual(parsed.conversationId, "conv_synth_group_long")
        XCTAssertEqual(parsed.messageId, "msg_synth_0120")
        XCTAssertEqual(parsed.canonicalRelativePath, "/c/conv_synth_group_long/m/msg_synth_0120")

        // Dotted IDs (e.g. `conv.v1.synth.dot` / `msg.2026.01`) MUST succeed.
        let dotted = try HubPermalinkCodec.buildCanonicalPermalink(
            origin: "https://bots.example.test",
            conversationId: "conv.v1.synth.dot",
            messageId: "msg.2026.01",
            hubId: "hub-beta",
            isSynced: true,
            seq: 1
        )
        XCTAssertEqual(dotted, "https://bots.example.test/c/conv.v1.synth.dot/m/msg.2026.01?hub=hub-beta")
        let parsedDotted = try HubPermalinkCodec.parseCanonicalPermalink(dotted)
        XCTAssertEqual(parsedDotted.hubId, "hub-beta")
        XCTAssertEqual(parsedDotted.conversationId, "conv.v1.synth.dot")
        XCTAssertEqual(parsedDotted.messageId, "msg.2026.01")

        // Native botark://c/<convId>/m/<msgId> deep-link route mapping.
        let nativeURL = URL(string: "botark://c/conv_alpha_01/m/msg_alpha_0042?hub=hub-alpha&origin=https%3A%2F%2Fbots.example.test")!
        XCTAssertEqual(
            BotArkDeepLinkRouter.route(url: nativeURL),
            .messagePermalink(HubMessagePermalinkTarget(
                origin: "https://bots.example.test",
                hubId: "hub-alpha",
                conversationId: "conv_alpha_01",
                messageId: "msg_alpha_0042",
                isNativeScheme: true
            ))
        )
    }

    // MARK: - 2. Offline / Unsynced Temporary Messages Refused

    func testOfflineTemporaryMessagesNeverGenerateFakePermalink() {
        for tempId in ["local_1", "tmp_abc", "outbox_99", "opt_42", "pending_7"] {
            XCTAssertThrowsError(
                try HubPermalinkCodec.buildCanonicalPermalink(
                    origin: "https://bots.example.test",
                    conversationId: "conv_alpha_01",
                    messageId: tempId,
                    isSynced: true,
                    seq: 10
                )
            ) { error in
                XCTAssertEqual(error as? HubPermalinkError, .offlineMessageNotSynced)
            }
        }

        // Unsynced flag or missing seq == 0 MUST also fail.
        XCTAssertThrowsError(
            try HubPermalinkCodec.buildCanonicalPermalink(
                origin: "https://bots.example.test",
                conversationId: "conv_alpha_01",
                messageId: "msg_valid_id",
                isSynced: false,
                seq: 10
            )
        ) { error in
            XCTAssertEqual(error as? HubPermalinkError, .offlineMessageNotSynced)
        }

        XCTAssertThrowsError(
            try HubPermalinkCodec.buildCanonicalPermalink(
                origin: "https://bots.example.test",
                conversationId: "conv_alpha_01",
                messageId: "msg_valid_id",
                isSynced: true,
                seq: nil
            )
        ) { error in
            XCTAssertEqual(error as? HubPermalinkError, .offlineMessageNotSynced)
        }
    }

    // MARK: - 3. Forbidden Query Keys, Credential Injection & Path Traversal

    func testForbiddenQueryKeysCredentialsAndTraversalRejected() {
        XCTAssertEqual(HubPermalinkConstants.forbiddenQueryKeys.count, 27)
        for key in HubPermalinkConstants.forbiddenQueryKeys {
            let raw = "https://bots.example.test/c/conv_a/m/msg_1?\(key)=synthval"
            XCTAssertThrowsError(try HubPermalinkCodec.parseCanonicalPermalink(raw), "Key '\(key)' must be rejected")
        }

        // Credential-like value inside hub param, fragments, traversal, and non-loopback HTTP.
        let rejectedLinks = [
            "https://bots.example.test/c/conv_a/m/msg_1?hub=eyJhbGciOiJIUzI1NiJ9.payload.sig",
            "https://bots.example.test/c/conv_a/m/msg_1#frag",
            "https://bots.example.test/c/conv..a/m/msg_1",
            "https://bots.example.test/c/conv%2fa/m/msg_1",
            "http://bots.example.test/c/conv_a/m/msg_1",
            "https://user:pass@bots.example.test/c/conv_a/m/msg_1",
            "https://bots.example.test/c/conv_a/m/msg_1?extra=1"
        ]
        for raw in rejectedLinks {
            XCTAssertThrowsError(try HubPermalinkCodec.parseCanonicalPermalink(raw), "Expected reject for \(raw)")
        }
    }

    // MARK: - 4. Open Redirect Whitelist (`sanitizePostLoginRedirect`)

    func testPostLoginRedirectWhitelistBlocksOpenRedirects() {
        XCTAssertEqual(HubPermalinkCodec.sanitizePostLoginRedirect("/"), "/")
        XCTAssertEqual(
            HubPermalinkCodec.sanitizePostLoginRedirect("/c/conv_alpha_01/m/msg_alpha_0042"),
            "/c/conv_alpha_01/m/msg_alpha_0042"
        )
        XCTAssertEqual(
            HubPermalinkCodec.sanitizePostLoginRedirect("/c/conv.v1/m/msg.01?hub=hub-beta"),
            "/c/conv.v1/m/msg.01?hub=hub-beta"
        )

        let maliciousRedirects = [
            "https://evil.example.test/c/conv_a/m/msg_1",
            "//evil.example.test/c/conv_a/m/msg_1",
            "%2F%2Fevil.example.test/c/conv_a/m/msg_1",
            "/\\evil.example.test",
            "javascript:alert(1)",
            "data:text/html;base64,PHNjcmlwdD4=",
            "/c/conv_a/m/msg_1?token=secret",
            "/c/conv_a/m/../../admin",
            "/c/conv_a@evil.test/m/msg_1",
            "/c/conv_a/m/msg_1\r\nSet-Cookie: x=1",
            "/c/" + String(repeating: "a", count: 400) + "/m/msg_1"
        ]
        for malicious in maliciousRedirects {
            XCTAssertEqual(
                HubPermalinkCodec.sanitizePostLoginRedirect(malicious),
                "/",
                "Open redirect payload must fall back to '/': \(malicious)"
            )
        }
    }

    // MARK: - 5. Multi-Hub Isolation (Zero Credential Leakage Across Hubs)

    @MainActor
    func testCrossHubDomainMatchingNeverProbesOrLeaksCredentials() async throws {
        let now: Int64 = 1_760_000_000_000
        let profileAlpha = HubProfile(hubId: "hub-alpha", accountId: "acct-a", displayName: "Alpha", endpointUrl: "https://bots.example.test")
        let profileAlpha2 = HubProfile(hubId: "hub-alpha", accountId: "acct-b", displayName: "Alpha Secondary", endpointUrl: "https://bots.example.test")
        let domainAlpha = HubDomainState(profile: profileAlpha)
        let domainAlpha2 = HubDomainState(profile: profileAlpha2)

        let targetAlpha = try HubPermalinkCodec.parseCanonicalPermalink("https://bots.example.test/c/conv_a/m/msg_1?hub=hub-alpha")
        XCTAssertEqual(HubPermalinkCodec.matchDomain(for: targetAlpha, among: [domainAlpha]), .matched(domainAlpha))

        // Two profiles share the same hubId+origin -> ambiguous (must prompt user, never auto-probe).
        XCTAssertEqual(
            HubPermalinkCodec.matchDomain(for: targetAlpha, among: [domainAlpha, domainAlpha2]),
            .ambiguous([domainAlpha, domainAlpha2])
        )

        // Unknown Hub -> unpairedHub (must NEVER send credentials of hub-alpha to hub-beta).
        let targetBeta = try HubPermalinkCodec.parseCanonicalPermalink("https://beta.example.test/c/conv_b/m/msg_2?hub=hub-beta")
        XCTAssertEqual(
            HubPermalinkCodec.matchDomain(for: targetBeta, among: [domainAlpha]),
            .unpairedHub(label: "hub-beta")
        )

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        try store.saveDomain(domainAlpha)
        let hubStore = HubStore(domainStore: store, nowMs: { now })
        let handledUnknown = await hubStore.handleRoutedDeepLink(.messagePermalink(targetBeta))
        XCTAssertFalse(handledUnknown)
        XCTAssertNil(hubStore.pendingPermalinkTarget)
        XCTAssertTrue(hubStore.lastDeepLinkNotice?.contains("hub-beta") == true)
    }

    // MARK: - 6. Reference Validation & 4-State Anti-Enumeration Resolve Decoding

    func testReferenceValidationAndFourStateResolveDecoding() throws {
        let validRef = HubMessageReference(
            sourceHubId: "hub-alpha",
            sourceConversationId: "conv_alpha_01",
            sourceMessageId: "msg_alpha_0042",
            sourceAttachmentIds: ["att_alpha_img_01"]
        )
        XCTAssertNoThrow(try validRef.validate())

        // > 10 attachments rejected.
        let tooManyAtts = HubMessageReference(
            sourceHubId: "hub-alpha",
            sourceConversationId: "conv_alpha_01",
            sourceMessageId: "msg_alpha_0042",
            sourceAttachmentIds: (1...11).map { "att_\($0)" }
        )
        XCTAssertThrowsError(try tooManyAtts.validate())

        let resolveJSON = """
        {
          "ok": true,
          "results": [
            {
              "ref": {
                "sourceHubId": "hub-alpha",
                "sourceConversationId": "conv_alpha_01",
                "sourceMessageId": "msg_alpha_0042",
                "sourceAttachmentIds": ["att_alpha_img_01"]
              },
              "status": "resolved",
              "reasonCode": "OK",
              "preview": {
                "hubId": "hub-alpha",
                "conversationId": "conv_alpha_01",
                "conversationTitle": "Synthetic Architecture Room",
                "conversationKind": "group",
                "messageId": "msg_alpha_0042",
                "seq": 42,
                "authorId": "user_synth_alice",
                "authorKind": "human",
                "authorDisplayName": "Alice Synthetic",
                "createdAtMs": 1760000000000,
                "textPreview": "Zero-copy reference payload",
                "hasMoreText": false,
                "permalink": "https://bots.example.test/c/conv_alpha_01/m/msg_alpha_0042",
                "attachments": [
                  {
                    "attachmentId": "att_alpha_img_01",
                    "name": "diagram.png",
                    "mimeType": "image/png",
                    "sizeBytes": 12048,
                    "status": "bound",
                    "fetchPath": "/api/hub/v1/conversations/conv_alpha_01/attachments/att_alpha_img_01"
                  }
                ]
              }
            },
            {
              "ref": {
                "sourceHubId": "hub-alpha",
                "sourceConversationId": "conv_alpha_01",
                "sourceMessageId": "msg_deleted_01"
              },
              "status": "deleted",
              "reasonCode": "SOURCE_MESSAGE_DELETED",
              "deletedAtMs": 1760000010000,
              "textPreview": null,
              "attachments": []
            },
            {
              "ref": {
                "sourceHubId": "hub-alpha",
                "sourceConversationId": "conv_secret_dm",
                "sourceMessageId": "msg_secret_01"
              },
              "status": "unavailable",
              "reasonCode": "MESSAGE_UNAVAILABLE"
            },
            {
              "ref": {
                "sourceHubId": "hub-beta",
                "sourceConversationId": "conv_beta_01",
                "sourceMessageId": "msg_beta_01"
              },
              "status": "cross_hub",
              "reasonCode": "CROSS_HUB_UNRESOLVED"
            }
          ]
        }
        """

        let items = try HubResolvedMessageReferenceItem.decode(from: Data(resolveJSON.utf8))
        XCTAssertEqual(items.count, 4)

        if case .resolved(_, let preview) = items[0] {
            XCTAssertEqual(preview.messageId, "msg_alpha_0042")
            XCTAssertEqual(preview.attachments.count, 1)
            XCTAssertTrue(preview.attachments[0].hasSafeFetchPath)
        } else {
            XCTFail("Expected .resolved")
        }

        if case .deleted(_, let deletedAt) = items[1] {
            XCTAssertEqual(deletedAt, 1_760_000_010_000)
            XCTAssertTrue(items[1].userFacingStatusCopy.contains("已删除"))
        } else {
            XCTFail("Expected .deleted")
        }

        if case .unavailable(_, let reason) = items[2] {
            XCTAssertEqual(reason, "MESSAGE_UNAVAILABLE")
            XCTAssertEqual(items[2].userFacingStatusCopy, "引用消息不可用或无访问权限")
        } else {
            XCTFail("Expected .unavailable")
        }

        if case .crossHub(let ref, let reason) = items[3] {
            XCTAssertEqual(ref.sourceHubId, "hub-beta")
            XCTAssertEqual(reason, "CROSS_HUB_UNRESOLVED")
        } else {
            XCTFail("Expected .crossHub")
        }

        // Unsafe anonymous public URL in attachment fetchPath MUST be detected.
        let unsafeAtt = HubResolvedReferenceAttachment(
            attachmentId: "att_bad",
            name: "bad.png",
            mimeType: "image/png",
            sizeBytes: 100,
            fetchPath: "https://cdn.evil.test/public/bad.png?token=abc"
        )
        XCTAssertFalse(unsafeAtt.hasSafeFetchPath)
    }

    // MARK: - 7. Domain Permalink Builder, Offline Outbox Guard & Text Extraction (POS-05, POS-08, NEG-12, NEG-13)

    @MainActor
    func testDomainPermalinkBuilderUsesPublicOriginDisambiguatesMultiHubAndBlocksOutbox() throws {
        let now: Int64 = 1_760_000_000_000
        let profileAlpha = HubProfile(hubId: "hub-alpha", accountId: "acct-a", displayName: "Alpha", endpointUrl: "https://api-alpha.example.test")
        let profileBeta = HubProfile(hubId: "hub-beta", accountId: "acct-b", displayName: "Beta", endpointUrl: "https://api-beta.example.test")

        let pendingItem = HubPendingMessage(
            clientMessageId: "msg_queued_01",
            conversationId: "conv.v1.synth.dot",
            text: "Queued offline text"
        )
        let domainAlpha = HubDomainState(
            profile: profileAlpha,
            grant: makeSyntheticGrant(nowMs: now),
            serverInfo: makeSyntheticServerInfo(hubId: "hub-alpha", publicOrigin: "https://bots.example.test", nowMs: now),
            queue: [pendingItem]
        )
        let domainBetaSameOrigin = HubDomainState(
            profile: profileBeta,
            grant: makeSyntheticGrant(nowMs: now),
            serverInfo: makeSyntheticServerInfo(hubId: "hub-beta", publicOrigin: "https://bots.example.test", nowMs: now)
        )

        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        try store.saveDomain(domainAlpha)
        let hubStore = HubStore(domainStore: store, nowMs: { now })

        // Single Hub -> omits ?hub=, uses server publicOrigin (NOT endpointUrl), supports dotted IDs (POS-08).
        let syncedMsg = HubMessageRecord(
            messageId: "msg.2026.001",
            conversationId: "conv.v1.synth.dot",
            authorId: "user_synth_alice",
            text: "Decision logged",
            seq: 1
        )
        let singleResult = hubStore.buildPermalink(for: syncedMsg)
        XCTAssertEqual(
            try singleResult.get(),
            "https://bots.example.test/c/conv.v1.synth.dot/m/msg.2026.001"
        )

        // Queued offline message with same clientMessageId MUST be blocked (NEG-13).
        let queuedMsg = HubMessageRecord(
            messageId: "msg_queued_01",
            conversationId: "conv.v1.synth.dot",
            authorId: "user_synth_alice",
            text: "Queued offline text",
            seq: 2
        )
        if case .failure(let err) = hubStore.buildPermalink(for: queuedMsg) {
            XCTAssertEqual(err, .offlineMessageNotSynced)
        } else {
            XCTFail("Expected offline outbox message to be refused")
        }

        // Two distinct Hubs sharing the same publicOrigin -> automatically appends ?hub=hub-alpha.
        try store.saveDomain(domainBetaSameOrigin)
        hubStore.reloadDomains()
        let disambiguated = try hubStore.buildPermalink(for: syncedMsg).get()
        XCTAssertEqual(
            disambiguated,
            "https://bots.example.test/c/conv.v1.synth.dot/m/msg.2026.001?hub=hub-alpha"
        )

        // Embedded permalink extraction accepts valid canonical/native links and skips credential-bearing links.
        let text = """
        See https://bots.example.test/c/conv_a/m/msg_42 and botark://c/conv_b/m/msg_7?hub=hub-beta
        Ignore https://bots.example.test/c/conv_a/m/msg_42?token=leaked_secret
        """
        let extracted = HubPermalinkCodec.extractPermalinks(from: text)
        XCTAssertEqual(extracted.count, 2)
        XCTAssertEqual(extracted[0].target.messageId, "msg_42")
        XCTAssertEqual(extracted[1].target.messageId, "msg_7")
        XCTAssertTrue(extracted[1].target.isNativeScheme)
    }

    // MARK: - 8. Distant Context Jump, Bidirectional Pagination & Cross-Session Return Stack (POS-01, POS-02)

    @MainActor
    func testDistantContextJumpBidirectionalPaginationAndReturnStack() async throws {
        let host = "permalink-jump-test.example.test"
        defer { PermalinkMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        let seenPaths = PermalinkLockedBox<[String]>([])

        PermalinkMockURLProtocol.register(host: host) { request in
            let url = request.url!
            let pathWithQuery = url.path + (url.query.map { "?\($0)" } ?? "")
            seenPaths.withLock { $0.append(pathWithQuery) }

            if url.path.hasSuffix("/conversations/conv_group_long/messages/msg_0042/context") {
                return try permalinkJSONResponse(url: url, body: [
                    "ok": true,
                    "hubId": "hub-alpha",
                    "conversationId": "conv_group_long",
                    "conversationTitle": "Synthetic Architecture Room",
                    "conversationKind": "group",
                    "targetMessageId": "msg_0042",
                    "targetSeq": 42,
                    "targetDeleted": false,
                    "messages": [
                        [
                            "messageId": "msg_0041",
                            "conversationId": "conv_group_long",
                            "authorId": "user_synth_alice",
                            "authorDisplayName": "Alice",
                            "text": "Before target",
                            "seq": 41,
                            "createdAtMs": now - 2000
                        ],
                        [
                            "messageId": "msg_0042",
                            "conversationId": "conv_group_long",
                            "authorId": "user_synth_alice",
                            "authorDisplayName": "Alice",
                            "text": "Historical target at seq 42",
                            "seq": 42,
                            "createdAtMs": now - 1000
                        ]
                    ],
                    "window": [
                        "beforeRequested": 25,
                        "afterRequested": 25,
                        "firstSeq": 41,
                        "lastSeq": 42,
                        "hasBefore": true,
                        "hasAfter": true,
                        "beforeCursor": "41",
                        "afterCursor": "42",
                        "latestVisibleSeq": 240
                    ]
                ])
            }

            if url.path.hasSuffix("/conversations/conv_group_long/messages") {
                let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
                let beforeSeq = comps?.queryItems?.first(where: { $0.name == "beforeSeq" })?.value
                let afterSeq = comps?.queryItems?.first(where: { $0.name == "afterSeq" })?.value
                if beforeSeq == "41" {
                    return try permalinkJSONResponse(url: url, body: [
                        "ok": true,
                        "hubId": "hub-alpha",
                        "conversationId": "conv_group_long",
                        "messages": [
                            [
                                "messageId": "msg_0040",
                                "conversationId": "conv_group_long",
                                "authorId": "user_synth_alice",
                                "text": "Older page message",
                                "seq": 40,
                                "createdAtMs": now - 3000
                            ]
                        ],
                        "pagination": [
                            "limit": 50,
                            "firstSeq": 40,
                            "lastSeq": 40,
                            "hasBefore": false,
                            "hasAfter": true,
                            "beforeCursor": "40",
                            "afterCursor": "40",
                            "latestVisibleSeq": 240
                        ]
                    ])
                }
                if afterSeq == "42" {
                    return try permalinkJSONResponse(url: url, body: [
                        "ok": true,
                        "hubId": "hub-alpha",
                        "conversationId": "conv_group_long",
                        "messages": [
                            [
                                "messageId": "msg_0043",
                                "conversationId": "conv_group_long",
                                "authorId": "user_synth_bob",
                                "text": "Newer page message",
                                "seq": 43,
                                "createdAtMs": now - 500
                            ]
                        ],
                        "pagination": [
                            "limit": 50,
                            "firstSeq": 43,
                            "lastSeq": 43,
                            "hasBefore": true,
                            "hasAfter": false,
                            "beforeCursor": "43",
                            "afterCursor": "43",
                            "latestVisibleSeq": 240
                        ]
                    ])
                }
            }

            if url.path.hasSuffix("/ws/ticket") {
                return try permalinkJSONResponse(url: url, status: 503, body: ["ok": false, "code": "WS_DISABLED"])
            }

            return try permalinkJSONResponse(url: url, status: 404, body: ["ok": false, "code": "NOT_FOUND"])
        }

        let profile = HubProfile(hubId: "hub-alpha", accountId: "acct-a", displayName: "Alpha", endpointUrl: "https://\(host)")
        let originSnap = HubConversationSnapshot(
            conversationId: "conv_dm_alice",
            title: "Synthetic Private DM",
            conversationKind: "dm",
            messages: [
                HubMessageRecord(messageId: "msg_dm_10", conversationId: "conv_dm_alice", authorId: "user_synth_alice", text: "Origin DM", seq: 10)
            ],
            cachedAtMs: now
        )
        let domain = HubDomainState(
            profile: profile,
            grant: makeSyntheticGrant(nowMs: now),
            serverInfo: makeSyntheticServerInfo(hubId: "hub-alpha", publicOrigin: "https://\(host)", nowMs: now),
            snapshots: ["conv_dm_alice": originSnap]
        )
        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        try store.saveDomain(domain)
        let hubStore = HubStore(domainStore: store, session: makeMockSession(), nowMs: { now })
        hubStore.selectedConversationId = "conv_dm_alice"

        let url = URL(string: "https://\(host)/c/conv_group_long/m/msg_0042")!
        let jumped = await hubStore.handleRoutedDeepLink(
            BotArkDeepLinkRouter.route(url: url),
            originAnchorMessageId: "msg_dm_10"
        )
        XCTAssertTrue(jumped)
        XCTAssertTrue(hubStore.shouldPresentHubSheet)
        XCTAssertEqual(hubStore.selectedConversationId, "conv_group_long")
        XCTAssertEqual(hubStore.highlightedMessageId, "msg_0042")
        XCTAssertEqual(hubStore.activeWindowState?.hasBefore, true)
        XCTAssertEqual(hubStore.activeWindowState?.hasAfter, true)
        XCTAssertEqual(hubStore.navigationReturnStack.count, 1)
        XCTAssertEqual(hubStore.navigationReturnStack.last?.conversationId, "conv_dm_alice")
        XCTAssertEqual(hubStore.navigationReturnStack.last?.conversationTitle, "Synthetic Private DM")
        XCTAssertEqual(hubStore.navigationReturnStack.last?.anchorMessageId, "msg_dm_10")

        // Load older + newer pages and verify ascending seq merge.
        let loadedOlder = await hubStore.loadOlderMessagesPage(conversationId: "conv_group_long")
        XCTAssertTrue(loadedOlder)
        XCTAssertEqual(hubStore.activeWindowState?.hasBefore, false)
        XCTAssertEqual(hubStore.activeDisplayMessages(for: "conv_group_long").map(\.messageId), ["msg_0040", "msg_0041", "msg_0042"])

        let loadedNewer = await hubStore.loadNewerMessagesPage(conversationId: "conv_group_long")
        XCTAssertTrue(loadedNewer)
        XCTAssertEqual(hubStore.activeWindowState?.hasAfter, false)
        XCTAssertEqual(hubStore.activeDisplayMessages(for: "conv_group_long").map(\.messageId), ["msg_0040", "msg_0041", "msg_0042", "msg_0043"])

        // Pop return stack -> returns to origin DM conversation & anchor without hitting /context again.
        let returned = await hubStore.popNavigationReturnStack()
        XCTAssertTrue(returned)
        XCTAssertEqual(hubStore.selectedConversationId, "conv_dm_alice")
        XCTAssertEqual(hubStore.scrollToMessageRequestId, "msg_dm_10")
        XCTAssertTrue(hubStore.navigationReturnStack.isEmpty)
    }

    // MARK: - 9. Unauthenticated & MUST_CHANGE_PASSWORD Login Gate -> Single-Use Post-Login Jump (POS-03 + RHEA-726)

    @MainActor
    func testUnauthenticatedAndMustChangePasswordGatesStageThenResumePermalinkOnce() async throws {
        let host = "permalink-auth-gate.example.test"
        defer { PermalinkMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        let contextFetchCount = PermalinkLockedBox<Int>(0)

        PermalinkMockURLProtocol.register(host: host) { request in
            let url = request.url!
            if url.path.hasSuffix("/health") {
                return try permalinkJSONResponse(url: url, body: [
                    "ok": true,
                    "runtime": "rust",
                    "hubId": "hub-alpha",
                    "hubVersion": "0.27.1",
                    "protocolVersion": HubProtocolConstants.protocolVersion,
                    "minClientVersion": "0.27.0",
                    "capabilities": [HubProtocolConstants.workspaceCapability, "message_permalink_v1"],
                    "wsPath": "/api/hub/v1/ws",
                    "serverTimeMs": now,
                    "publicOrigin": "https://\(host)"
                ])
            }
            if url.path.hasSuffix("/pairing/complete") {
                return try permalinkJSONResponse(url: url, body: [
                    "ok": true,
                    "hubId": "hub-alpha",
                    "accessToken": "synth_tok_after_pair",
                    "refreshToken": "synth_ref_after_pair",
                    "device": [
                        "deviceId": "dev_synth_ios_02",
                        "accountId": "acct-a",
                        "deviceKeyFingerprint": "fp_synth_02",
                        "createdAtMs": now,
                        "accessExpiresAtMs": now + 600_000,
                        "scopes": ["sync:read", "sync:write"]
                    ]
                ])
            }
            if url.path.hasSuffix("/config/events") {
                return try permalinkJSONResponse(url: url, body: [
                    "ok": true,
                    "latestConfigSeq": 1,
                    "requiresFullRefresh": false,
                    "hasMore": false,
                    "events": []
                ])
            }
            if url.path.hasSuffix("/conversations/previews") {
                return try permalinkJSONResponse(url: url, body: [
                    "ok": true,
                    "hubId": "hub-alpha",
                    "previews": []
                ])
            }
            if url.path.hasSuffix("/conversations/conv_alpha_01/messages/msg_alpha_0042/context") {
                contextFetchCount.withLock { $0 += 1 }
                return try permalinkJSONResponse(url: url, body: [
                    "ok": true,
                    "hubId": "hub-alpha",
                    "conversationId": "conv_alpha_01",
                    "conversationTitle": "Alpha Room",
                    "conversationKind": "group",
                    "targetMessageId": "msg_alpha_0042",
                    "targetSeq": 42,
                    "targetDeleted": false,
                    "messages": [
                        [
                            "messageId": "msg_alpha_0042",
                            "conversationId": "conv_alpha_01",
                            "authorId": "user_synth_alice",
                            "text": "Target after login",
                            "seq": 42
                        ]
                    ],
                    "window": [
                        "beforeRequested": 25,
                        "afterRequested": 25,
                        "firstSeq": 42,
                        "lastSeq": 42,
                        "hasBefore": false,
                        "hasAfter": false,
                        "latestVisibleSeq": 42
                    ]
                ])
            }
            return try permalinkJSONResponse(url: url, status: 404, body: ["ok": false, "code": "NOT_FOUND"])
        }

        let profile = HubProfile(hubId: "hub-alpha", accountId: "acct-a", displayName: "Alpha", endpointUrl: "https://\(host)")
        let unpairedDomain = HubDomainState(
            profile: profile,
            grant: nil,
            serverInfo: makeSyntheticServerInfo(hubId: "hub-alpha", publicOrigin: "https://\(host)", nowMs: now)
        )
        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        try store.saveDomain(unpairedDomain)
        let hubStore = HubStore(domainStore: store, session: makeMockSession(), nowMs: { now })

        // 1. Unauthenticated click stages pendingPermalinkTarget and makes ZERO /context calls.
        let url = URL(string: "https://\(host)/c/conv_alpha_01/m/msg_alpha_0042")!
        let staged = await hubStore.handleRoutedDeepLink(BotArkDeepLinkRouter.route(url: url))
        XCTAssertTrue(staged)
        XCTAssertEqual(hubStore.pendingPermalinkTarget?.messageId, "msg_alpha_0042")
        XCTAssertEqual(contextFetchCount.withLock { $0 }, 0)

        // 2. Completing auth/pairing consumes pendingPermalinkTarget ONCE and jumps to target message.
        await hubStore.pairActiveHub(pairingToken: "synth_pair_ticket")
        XCTAssertNil(hubStore.pendingPermalinkTarget)
        XCTAssertEqual(hubStore.selectedConversationId, "conv_alpha_01")
        XCTAssertEqual(hubStore.highlightedMessageId, "msg_alpha_0042")
        XCTAssertEqual(contextFetchCount.withLock { $0 }, 1)

        // 3. Domain locked with MUST_CHANGE_PASSWORD (RHEA-726) MUST block jumpToMessage & stage permalink.
        let lockedUser = HubUserView(
            userId: "u_locked",
            username: "locked_user",
            email: "locked@example.test",
            displayName: "Locked",
            tenantId: "tenant_synth_a",
            accountId: "acct-a",
            role: .member,
            status: .active,
            mustChangePassword: true
        )
        var lockedDomain = try XCTUnwrap(store.loadDomain(hubId: "hub-alpha", accountId: "acct-a"))
        lockedDomain.currentUser = lockedUser
        try store.saveDomain(lockedDomain)
        hubStore.reloadDomains()

        let blockedJump = await hubStore.jumpToMessage(conversationId: "conv_alpha_01", messageId: "msg_alpha_0042")
        XCTAssertFalse(blockedJump)
        XCTAssertEqual(hubStore.authRestriction?.code, .mustChangePassword)
        XCTAssertEqual(contextFetchCount.withLock { $0 }, 1)
    }

    // MARK: - 10. Anti-Enumeration 404, 429 Rate Limit, Resolve Batching & On-Demand attachment:read (POS-04, NEG-03..NEG-18)

    @MainActor
    func testAntiEnumerationResolveAttachmentReadAndRateLimitPreserveSession() async throws {
        let host = "permalink-refs-test.example.test"
        defer { PermalinkMockURLProtocol.unregister(host: host) }

        let now: Int64 = 1_760_000_000_000
        let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D])
        let resolveCalls = PermalinkLockedBox<Int>(0)

        PermalinkMockURLProtocol.register(host: host) { request in
            let url = request.url!
            if url.path.hasSuffix("/conversations/conv_secret/messages/msg_secret/context") {
                return try permalinkJSONResponse(url: url, status: 404, body: [
                    "ok": false,
                    "code": "MESSAGE_UNAVAILABLE",
                    "message": "Message is unavailable or you do not have permission to view it"
                ])
            }
            if url.path.hasSuffix("/conversations/conv_rate/messages/msg_rate/context") {
                return try permalinkJSONResponse(
                    url: url,
                    status: 429,
                    headers: ["Retry-After": "12"],
                    body: [
                        "ok": false,
                        "code": "RATE_LIMITED",
                        "message": "Too many requests"
                    ]
                )
            }
            if url.path.hasSuffix("/messages/references/resolve") {
                resolveCalls.withLock { $0 += 1 }
                let reqBody = permalinkBodyJSON(from: request)
                let refs = (reqBody?["references"] as? [[String: Any]]) ?? []
                XCTAssertLessThanOrEqual(refs.count, HubPermalinkConstants.maxResolveBatchSize)
                return try permalinkJSONResponse(url: url, body: [
                    "ok": true,
                    "hubId": "hub-alpha",
                    "results": [
                        [
                            "ref": [
                                "sourceHubId": "hub-alpha",
                                "sourceConversationId": "conv_source_01",
                                "sourceMessageId": "msg_source_01",
                                "sourceAttachmentIds": ["att_img_01"]
                            ],
                            "status": "resolved",
                            "reasonCode": "OK",
                            "preview": [
                                "hubId": "hub-alpha",
                                "conversationId": "conv_source_01",
                                "conversationTitle": "Source Board",
                                "conversationKind": "group",
                                "messageId": "msg_source_01",
                                "seq": 10,
                                "authorId": "user_synth_alice",
                                "authorKind": "human",
                                "authorDisplayName": "Alice",
                                "createdAtMs": now,
                                "textPreview": "Authorized excerpt",
                                "hasMoreText": false,
                                "attachments": [
                                    [
                                        "attachmentId": "att_img_01",
                                        "name": "diagram.png",
                                        "mimeType": "image/png",
                                        "sizeBytes": pngBytes.count,
                                        "status": "bound",
                                        "fetchPath": "/api/hub/v1/conversations/conv_source_01/attachments/att_img_01"
                                    ],
                                    [
                                        "attachmentId": "att_unsafe_public",
                                        "name": "evil.png",
                                        "mimeType": "image/png",
                                        "sizeBytes": 128,
                                        "status": "bound",
                                        "fetchPath": "https://cdn.evil.test/public/evil.png?token=bad"
                                    ]
                                ]
                            ]
                        ],
                        [
                            "ref": [
                                "sourceHubId": "hub-alpha",
                                "sourceConversationId": "conv_private_dm",
                                "sourceMessageId": "msg_private_01"
                            ],
                            "status": "unavailable",
                            "reasonCode": "MESSAGE_UNAVAILABLE"
                        ]
                    ]
                ])
            }
            if url.path.hasSuffix("/conversations/conv_source_01/attachments/att_img_01") {
                return try permalinkJSONResponse(url: url, body: [
                    "ok": true,
                    "hubId": "hub-alpha",
                    "attachment": [
                        "attachmentId": "att_img_01",
                        "conversationId": "conv_source_01",
                        "accountId": "acct-a",
                        "name": "diagram.png",
                        "mimeType": "image/png",
                        "sizeBytes": pngBytes.count,
                        "data": pngBytes.base64EncodedString()
                    ]
                ])
            }
            return try permalinkJSONResponse(url: url, status: 404, body: ["ok": false, "code": "NOT_FOUND"])
        }

        let profile = HubProfile(hubId: "hub-alpha", accountId: "acct-a", displayName: "Alpha", endpointUrl: "https://\(host)")
        // Start WITHOUT attachment:read scope to verify graceful scope gating.
        let domainNoAttScope = HubDomainState(
            profile: profile,
            grant: makeSyntheticGrant(nowMs: now, scopes: ["sync:read", "sync:write"]),
            serverInfo: makeSyntheticServerInfo(hubId: "hub-alpha", publicOrigin: "https://\(host)", nowMs: now)
        )
        let store = HubDomainStore(backend: InMemoryHubSecretStore())
        try store.saveDomain(domainNoAttScope)
        let hubStore = HubStore(domainStore: store, session: makeMockSession(), nowMs: { now })

        // 1. 404 MESSAGE_UNAVAILABLE shows unified anti-enumeration copy and preserves active grant.
        let unauthOk = await hubStore.jumpToMessage(conversationId: "conv_secret", messageId: "msg_secret")
        XCTAssertFalse(unauthOk)
        XCTAssertEqual(hubStore.permalinkNotice, "引用消息不可用或无访问权限")
        XCTAssertNotNil(hubStore.activeDomain?.grant)

        // 2. 429 RATE_LIMITED surfaces Retry-After notice and preserves active grant.
        let rateOk = await hubStore.jumpToMessage(conversationId: "conv_rate", messageId: "msg_rate")
        XCTAssertFalse(rateOk)
        XCTAssertTrue(hubStore.permalinkNotice?.contains("12") == true)
        XCTAssertNotNil(hubStore.activeDomain?.grant)

        // 3. Resolve structured references: unsafe attachment URL is stripped (NEG-18); unavailable has zero metadata.
        let refAuthorized = HubMessageReference(
            sourceHubId: "hub-alpha",
            sourceConversationId: "conv_source_01",
            sourceMessageId: "msg_source_01",
            sourceAttachmentIds: ["att_img_01"]
        )
        let refUnavailable = HubMessageReference(
            sourceHubId: "hub-alpha",
            sourceConversationId: "conv_private_dm",
            sourceMessageId: "msg_private_01"
        )
        let msgWithRefs = HubMessageRecord(
            messageId: "msg_holder_01",
            conversationId: "conv_target",
            authorId: "user_synth_alice",
            text: "Checking cross refs",
            seq: 5,
            references: [refAuthorized, refUnavailable]
        )
        await hubStore.resolveReferences(for: [msgWithRefs])
        XCTAssertEqual(resolveCalls.withLock { $0 }, 1)

        guard let resolvedEntry = hubStore.resolvedReferencesByKey[refAuthorized.cacheKey],
              case .resolved(_, let preview) = resolvedEntry
        else {
            XCTFail("Expected authorized reference to resolve")
            return
        }
        // Only the safe authenticated attachment survives; the anonymous CDN URL was stripped.
        XCTAssertEqual(preview.attachments.count, 1)
        XCTAssertEqual(preview.attachments[0].attachmentId, "att_img_01")

        guard let unavailEntry = hubStore.resolvedReferencesByKey[refUnavailable.cacheKey],
              case .unavailable(_, let reason) = unavailEntry
        else {
            XCTFail("Expected unauthorized reference to be unavailable")
            return
        }
        XCTAssertEqual(reason, "MESSAGE_UNAVAILABLE")

        // 4. Without attachment:read scope, preview degrades gracefully and preserves session grant.
        let deniedPreview = await hubStore.fetchReferencedAttachmentPreview(
            sourceConversationId: "conv_source_01",
            attachment: preview.attachments[0]
        )
        XCTAssertNil(deniedPreview)
        XCTAssertTrue(hubStore.attachmentNotice?.contains("attachment:read") == true)
        XCTAssertNotNil(hubStore.activeDomain?.grant)

        // 5. With attachment:read scope, authorized cross-session image preview succeeds with magic-byte verification.
        var domainWithScope = try XCTUnwrap(store.loadDomain(hubId: "hub-alpha", accountId: "acct-a"))
        domainWithScope.grant = makeSyntheticGrant(nowMs: now, scopes: ["sync:read", "sync:write", "attachment:read"])
        try store.saveDomain(domainWithScope)
        let hubStoreWithScope = HubStore(domainStore: store, session: makeMockSession(), nowMs: { now })
        let downloaded = await hubStoreWithScope.fetchReferencedAttachmentPreview(
            sourceConversationId: "conv_source_01",
            attachment: preview.attachments[0]
        )
        XCTAssertEqual(downloaded?.attachmentId, "att_img_01")
        XCTAssertEqual(downloaded?.data, pngBytes)

        // 6. Legacy HubMessageRecord JSON without `references` decodes cleanly with empty array (POS-07).
        let legacyMsgJSON = """
        {"messageId":"m_old","conversationId":"c_old","authorId":"u1","text":"legacy","isDeleted":false,"attachments":[]}
        """
        let decodedLegacy = try JSONDecoder().decode(HubMessageRecord.self, from: Data(legacyMsgJSON.utf8))
        XCTAssertTrue(decodedLegacy.references.isEmpty)
    }
}
