import Foundation
import XCTest
@testable import BotArk

/// RHEA-739 preparation tests aligned strictly with:
/// - `docs/architecture/rhea-736-message-permalink-and-cross-ref-contract.md`
/// - `docs/architecture/rhea-736-test-vectors.json`
/// Zero real credentials, zero network calls, zero live backend wiring.
final class HubPermalinkContractTests: XCTestCase {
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
}
