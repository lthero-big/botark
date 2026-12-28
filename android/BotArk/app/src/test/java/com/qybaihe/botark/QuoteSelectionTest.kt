package com.qybaihe.botark

import androidx.compose.ui.graphics.Color
import com.qybaihe.botark.service.*
import com.qybaihe.botark.ui.screens.buildHighlightedMessageText
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class QuoteSelectionTest {
    private val profile = HubProfile("hub-alpha", "acct_alpha", "Alice", "https://hub.example")
    private val grant = Grant("dev-1", "fp-1", "tok-1", "ref-1", 900_000L, attachmentRead = false)
    private fun obj(raw: String) = Json.parseToJsonElement(raw).jsonObject

    @Test fun normalizeWhitespaceAndSurrogateSafety() {
        assertEquals("a b c", normalizeQuoteWhitespace("  a\u00A0\u3000\t\n b\r\n\uFEFF c  "))
        // U+0085 (NEL) is NOT treated as whitespace in JS /\s/u or Rust quote.rs::fold
        assertEquals("a\u0085b", normalizeQuoteWhitespace("a\u0085b"))

        val emojiText = "你好😀世界"
        // UTF-16 indices: 你(0) 好(1) high(2) low(3) 世(4) 界(5)
        assertFalse(splitsSurrogatePair(emojiText, 2))
        assertTrue(splitsSurrogatePair(emojiText, 3))
        assertFalse(splitsSurrogatePair(emojiText, 4))
        assertEquals(2, safeTruncateLength(emojiText, 3))
        assertEquals(4, safeTruncateLength(emojiText, 4))
        assertFalse(hasLoneSurrogate("中文😀🚀"))
        assertTrue(hasLoneSurrogate("bad\uD83Dok"))
        assertTrue(hasLoneSurrogate("bad\uDE00ok"))

        assertNull(createQuoteTextSelector(emojiText, 0, 3, 1))
        val valid = createQuoteTextSelector(emojiText, 1, 4, 1)!!
        assertEquals("好😀", valid.exact)
        assertEquals("你", valid.prefix)
        assertEquals("世界", valid.suffix)
        assertEquals(1, valid.start)
        assertEquals(4, valid.end)
    }

    @Test fun duplicateIdenticalParagraphsAndEditDisambiguation() {
        // Mirrors rust/botark-hub/tests/rhea_781_selection_quote.rs & src/shared/hub/quoteSelection.test.ts
        val repeated = "a".repeat(160)
        val selector = createQuoteTextSelector(repeated, 80, 83, sourceVersion = 1)!!
        assertEquals("aaa", selector.exact)
        assertEquals(80, selector.start)
        assertEquals(83, selector.end)
        assertEquals(80, selector.occurrenceIndex)
        assertEquals(32, selector.prefix.length)
        assertEquals(32, selector.suffix.length)

        // Same version uses occurrenceIndex deterministically
        val sameVer = findQuoteTextSelectorMatch(repeated, selector, currentVersion = 1)!!
        assertEquals(80, sameVer.start)
        assertEquals(80, sameVer.occurrenceIndex)

        // After edit where identical 32-char prefix/suffix still match multiple occurrences -> null (never guess)
        assertNull(findQuoteTextSelectorMatch("x$repeated", selector, currentVersion = 2))

        // Unique prefix/suffix survives edit at shifted offset
        val doc = "第一段 相同结论。\n\n第二段 保留核心约束：不得泄漏缓存。"
        val s2 = createQuoteTextSelector(doc, doc.indexOf("保留核心约束"), doc.indexOf("保留核心约束") + 6, 1)!!
        val edited = "新增前言。\n\n$doc"
        val matchedAfterEdit = findQuoteTextSelectorMatch(edited, s2, currentVersion = 2)!!
        assertEquals("保留核心约束", matchedAfterEdit.exact)
        assertEquals(2, matchedAfterEdit.sourceVersion)
        assertTrue(matchedAfterEdit.start > s2.start)

        // Geometric disambiguation distinguishes identical repeated paragraphs inside SelectionContainer
        val twoParas = "方案A：保留原协议\n\n方案A：保留原协议"
        val rawRanges = findAllRawRangesForExact(twoParas, "方案A：保留原协议")
        assertEquals(2, rawRanges.size)
        val firstBox = RectBounds(10f, 100f, 220f, 130f)
        val secondBox = RectBounds(10f, 240f, 220f, 270f)
        val picked = chooseOccurrenceByGeometry(
            listOf(rawRanges[0] to firstBox, rawRanges[1] to secondBox),
            RectBounds(12f, 242f, 218f, 268f)
        )
        assertEquals(rawRanges[1], picked)
        val secondSelector = createQuoteTextSelector(twoParas, picked!!.first, picked.last + 1, sourceVersion = 1)!!
        assertEquals(1, secondSelector.occurrenceIndex)
    }

    @Test fun chineseEmojiMultilineAndMarkdownCrossClientHighlight() {
        val multiline = "第一行  开始\n\n中文😀  跨行\t内容\n结尾"
        val rawStart = multiline.indexOf("中文😀")
        val rawEnd = multiline.indexOf("内容") + 2
        val selector = createQuoteTextSelector(multiline, rawStart, rawEnd, sourceVersion = 1)!!
        assertEquals("中文😀 跨行 内容", selector.exact)
        val range = findQuoteHighlightRange(multiline, selector, currentVersion = 1)!!
        assertEquals(multiline.substring(rawStart, rawEnd), multiline.substring(range.first, range.last + 1))

        val styled = buildHighlightedMessageText(multiline, range, Color.Yellow, Color.Black)
        assertEquals(multiline, styled.text)
        assertEquals(1, styled.spanStyles.size)
        assertEquals(rawStart, styled.spanStyles.single().start)
        assertEquals(rawEnd, styled.spanStyles.single().end)

        // Exact Markdown fixture from Rust Hub test `markdown_edit_delete_replay_and_cloud_scope`
        val markdown = "OUTSIDE ${"x".repeat(80)}\n\n- **中文😀** [链接](https://example.test)\n- `inline`\n\n```rs\ncode\n```"
        val webSelector = MessageTextQuoteSelector(
            version = 1,
            exact = "中文😀 链接 inline code",
            prefix = "",
            suffix = "",
            start = 0,
            end = "中文😀 链接 inline code".length,
            sourceVersion = 1
        )
        val mdRange = findQuoteHighlightRange(markdown, webSelector, currentVersion = 1)!!
        val highlighted = markdown.substring(mdRange.first, mdRange.last + 1)
        assertTrue(highlighted.startsWith("中文😀"))
        assertTrue(highlighted.endsWith("code"))
        assertFalse(highlighted.contains("OUTSIDE"))
    }

    @Test fun foldedLongMessageNeverIncludesSyntheticEllipsis() {
        val body = "前文😀" + "正文".repeat(20) + "尾部"
        // Visible prefix stops at limit=10 (safe against surrogate split), without synthetic "…"
        val limit = safeTruncateLength(body, 10)
        val selector = createQuoteTextSelectorFromVisibleRange(body, limit, 2, limit + 5, sourceVersion = 1)!!
        assertFalse(selector.exact.contains("…"))
        assertEquals(body.substring(2, limit), selector.exact)
        assertNotNull(findQuoteTextSelectorMatch(body, selector, currentVersion = 1))
    }

    @Test fun rustHubWireJsonRoundTripAndRedactedDeserialization() {
        val original = MessageTextQuoteSelector(
            version = 1,
            exact = "精确选区😀",
            prefix = "前文 ",
            suffix = " 后文",
            start = 3,
            end = 10,
            occurrenceIndex = 0,
            sourceVersion = 2
        )
        val wire = original.toJsonObject()
        assertEquals(1, wire["version"]?.jsonPrimitive?.int)
        assertEquals("精确选区😀", wire.string("exact"))
        assertEquals(0, wire["occurrenceIndex"]?.jsonPrimitive?.int)
        assertEquals(2, wire["sourceVersion"]?.jsonPrimitive?.int)
        assertEquals(original, parseQuoteSelectorOrNull(wire))
        assertEquals(original, Json.decodeFromString<MessageTextQuoteSelector>(wire.toString()))

        // Rust Hub explicit null redaction object must NEVER throw and must parse to null
        val redactedRef = obj(
            """{"sourceHubId":"hub-alpha","sourceConversationId":"room-1","sourceMessageId":"m-1",
            "selection":{"exact":null,"prefix":null,"suffix":null},
            "selectionStatus":"source_deleted","resolvedSelection":null}"""
        )
        assertNull(parseQuoteSelectorOrNull(redactedRef["selection"]))
        val parsed = parseQuoteReference(redactedRef)!!
        assertTrue(parsed.isSelectionReference)
        assertEquals(QuoteSelectionStatus.SOURCE_DELETED, parsed.selectionStatus)
        assertNull(parsed.resolvedSelection)
    }

    @Test fun zeroCacheLeakAcrossPersistenceDeltaAndLiveRedaction() {
        // Stale persisted HubState attempting to leak cached exact text under degraded statuses
        for (degradedStatus in listOf("source_edited_unmatched", "source_deleted", "unavailable", "cross_hub")) {
            val leakedHistory = mapOf(
                "room-1" to obj(
                    """{"messages":[{"messageId":"m-2","conversationId":"room-1","authorId":"u","text":"reply","seq":2,
                    "replyToMessageId":"m-1",
                    "references":[{"sourceHubId":"hub-alpha","sourceConversationId":"room-1","sourceMessageId":"m-1",
                    "selection":{"version":1,"exact":"SECRET_OLD","prefix":"p","suffix":"s","start":0,"end":10},
                    "selectionStatus":"$degradedStatus",
                    "resolvedSelection":{"version":1,"exact":"SECRET_OLD","prefix":"p","suffix":"s","start":0,"end":10}}]}]}"""
                )
            )
            val leakedState = HubState(profile, grant, history = leakedHistory)
            val sanitized = sanitizeHubState(leakedState)
            val serialized = Json.encodeToString(sanitized)
            assertFalse("status=$degradedStatus leaked cached excerpt", serialized.contains("SECRET_OLD"))
            val ref = sanitized.messages("room-1").single().getValue("references").jsonArray.single().jsonObject
            assertEquals(degradedStatus, ref.string("selectionStatus"))
            assertEquals(REDACTED_SELECTION_JSON, ref["selection"])
            assertEquals(JsonNull, ref["resolvedSelection"])
        }

        // Delta mergePage also scrubs leaked degraded selection and preserves version
        val page = obj(
            """{"ok":true,"conversationId":"room-1","opaqueCursor":"c2","requiresSnapshot":false,
            "events":[{"visibleSeq":1,"conversationId":"room-1","type":"message.created",
            "payload":{"messageId":"m-3","authorId":"u","version":3,"text":"hello",
            "references":[{"sourceHubId":"hub-alpha","sourceConversationId":"room-1","sourceMessageId":"m-1",
            "selection":{"version":1,"exact":"LEAK","prefix":"","suffix":"","start":0,"end":4},
            "selectionStatus":"unavailable","resolvedSelection":null}]}}]}"""
        )
        val merged = mergePage(profile, "room-1", obj("""{"messages":[]}"""), page)
        assertFalse(merged.toString().contains("LEAK"))
        val msg = merged.getValue("messages").jsonArray.single().jsonObject
        assertEquals(3, msg["version"]?.jsonPrimitive?.int)

        // Live redaction wipes a previously authorized "exact" snippet from persisted HubState
        var persisted: HubState? = null
        val exactRef = obj(
            """{"sourceHubId":"hub-alpha","sourceConversationId":"room-1","sourceMessageId":"m-1",
            "selection":{"version":1,"exact":"LIVE_EXCERPT","prefix":"","suffix":"","start":0,"end":12},
            "selectionStatus":"exact",
            "resolvedSelection":{"version":1,"exact":"LIVE_EXCERPT","prefix":"","suffix":"","start":0,"end":12}}"""
        )
        val initial = HubState(
            profile, grant,
            history = mapOf(
                "room-1" to obj(
                    """{"messages":[{"messageId":"m-2","conversationId":"room-1","authorId":"u","text":"reply","seq":2,
                    "references":[$exactRef]}]}"""
                )
            )
        )
        val client = HubClient(initial, HubPort { _, _, _, _, _ -> error("no network") }, "0.27.1", { 1000L }) {
            persisted = it
        }
        assertTrue(Json.encodeToString(client.state).contains("LIVE_EXCERPT"))
        client.redactCachedReference("room-1", "m-2", exactRef, QuoteSelectionStatus.SOURCE_DELETED)
        assertFalse(Json.encodeToString(client.state).contains("LIVE_EXCERPT"))
        assertFalse(Json.encodeToString(persisted!!).contains("LIVE_EXCERPT"))
    }

    @Test fun resolveReferenceOutcomeAllStatusesAndZeroOutboundForCrossHub() {
        var requests = 0
        var lastBody: JsonObject? = null
        var mockResult = ""
        val port = HubPort { _, path, _, body, _ ->
            requests++
            lastBody = body
            assertEquals("messages/references/resolve", path)
            obj("""{"ok":true,"hubId":"hub-alpha","results":[$mockResult]}""")
        }
        val client = HubClient(HubState(profile, grant), port, "0.27.1", { 1000L }) {}
        val baseRef = obj(
            """{"sourceHubId":"hub-alpha","sourceConversationId":"room-1","sourceMessageId":"m-1",
            "selection":{"version":1,"exact":"选中文字","prefix":"前","suffix":"后","start":1,"end":5,"sourceVersion":1}}"""
        )

        // 1. exact_after_edit
        mockResult = """{"status":"resolved","reasonCode":"OK",
            "ref":{"sourceHubId":"hub-alpha","sourceConversationId":"room-1","sourceMessageId":"m-1",
            "selection":{"version":1,"exact":"选中文字","prefix":"新前","suffix":"后","start":2,"end":6,"sourceVersion":2},
            "selectionStatus":"exact_after_edit",
            "resolvedSelection":{"version":1,"exact":"选中文字","prefix":"新前","suffix":"后","start":2,"end":6,"sourceVersion":2}},
            "preview":{"hubId":"hub-alpha","conversationId":"room-1","conversationKind":"dm","messageId":"m-1",
            "textPreview":"选中文字","selectionStatus":"exact_after_edit",
            "resolvedSelection":{"version":1,"exact":"选中文字","prefix":"新前","suffix":"后","start":2,"end":6,"sourceVersion":2},
            "attachments":[]}}"""
        val exactOutcome = client.resolveReferenceOutcome(baseRef) as ReferenceOutcome.Resolved
        assertEquals(QuoteSelectionStatus.EXACT_AFTER_EDIT, exactOutcome.preview.selectionStatus)
        assertEquals("选中文字", exactOutcome.preview.resolvedSelection?.exact)
        assertEquals("选中文字", lastBody!!.getValue("references").jsonArray.single().jsonObject
            .getValue("selection").jsonObject.string("exact"))

        // 2. source_edited_unmatched: top-level status is still "resolved" with preview.selectionStatus="source_edited_unmatched"
        mockResult = """{"status":"resolved","reasonCode":"OK",
            "ref":{"sourceHubId":"hub-alpha","sourceConversationId":"room-1","sourceMessageId":"m-1",
            "selection":{"exact":null,"prefix":null,"suffix":null},
            "selectionStatus":"source_edited_unmatched","resolvedSelection":null},
            "preview":{"hubId":"hub-alpha","conversationId":"room-1","conversationKind":"dm","messageId":"m-1",
            "textPreview":"","selectionStatus":"source_edited_unmatched","resolvedSelection":null,"attachments":[]}}"""
        val editedOutcome = client.resolveReferenceOutcome(baseRef) as ReferenceOutcome.Degraded
        assertEquals(QuoteSelectionStatus.SOURCE_EDITED_UNMATCHED, editedOutcome.status)
        assertTrue(editedOutcome.canJumpToMessage)
        assertFalse(editedOutcome.message.contains("选中文字"))

        // 3. source_deleted
        mockResult = """{"status":"deleted","reasonCode":"SOURCE_MESSAGE_DELETED",
            "ref":{"sourceHubId":"hub-alpha","sourceConversationId":"room-1","sourceMessageId":"m-1",
            "selection":{"exact":null,"prefix":null,"suffix":null},
            "selectionStatus":"source_deleted","resolvedSelection":null},"attachments":[]}"""
        val deletedOutcome = client.resolveReferenceOutcome(baseRef) as ReferenceOutcome.Degraded
        assertEquals(QuoteSelectionStatus.SOURCE_DELETED, deletedOutcome.status)
        assertFalse(deletedOutcome.canJumpToMessage)

        // 4. unavailable (revoked / cross-account / restricted)
        mockResult = """{"status":"unavailable","reasonCode":"MESSAGE_UNAVAILABLE",
            "ref":{"sourceHubId":"hub-alpha","sourceConversationId":"room-1","sourceMessageId":"m-1",
            "selection":{"exact":null,"prefix":null,"suffix":null},
            "selectionStatus":"unavailable","resolvedSelection":null}}"""
        val unavailOutcome = client.resolveReferenceOutcome(baseRef) as ReferenceOutcome.Degraded
        assertEquals(QuoteSelectionStatus.UNAVAILABLE, unavailOutcome.status)
        assertFalse(unavailOutcome.canJumpToMessage)

        // 5. cross_hub makes ZERO outbound requests
        val beforeCrossHub = requests
        val crossHubRef = obj(
            """{"sourceHubId":"hub-remote","sourceConversationId":"room-9","sourceMessageId":"m-9",
            "selection":{"exact":null,"prefix":null,"suffix":null},
            "selectionStatus":"cross_hub","resolvedSelection":null}"""
        )
        val crossOutcome = client.resolveReferenceOutcome(crossHubRef) as ReferenceOutcome.Degraded
        assertEquals(QuoteSelectionStatus.CROSS_HUB, crossOutcome.status)
        assertFalse(crossOutcome.canJumpToMessage)
        assertEquals(beforeCrossHub, requests)
    }

    @Test fun sendSelectionQuoteLegacyCompatAndOfflineFailureRecovery() {
        val sentPayloads = mutableListOf<JsonObject>()
        var rejectSelection = false
        val port = HubPort { _, path, _, body, _ ->
            val raw = when (path.substringBefore('?')) {
                "health" -> """{"protocolVersion":"$PROTOCOL","hubId":"hub-alpha","minClientVersion":"0.1.0","serverTimeMs":1000,"runtime":"rust"}"""
                "config/events" -> """{"latestConfigSeq":1,"requiresFullRefresh":false,"hasMore":false,"events":[]}"""
                "conversations/previews" -> """{"previews":[{"conversationId":"room-1","title":"Room","unreadCount":0}]}"""
                "conversations/room-1/snapshot" -> """{"conversation":{"conversationId":"room-1","accountId":"acct_alpha","kind":"dm","hubId":"hub-alpha"},
                    "resumeCursor":"c1","messages":[
                    {"messageId":"m-1","conversationId":"room-1","authorId":"bot","version":1,"text":"前缀 关键句段 后缀","seq":1},
                    {"messageId":"local_99","conversationId":"room-1","authorId":"me","text":"streaming","seq":2,"status":"pending"}]}"""
                "conversations/room-1/events" -> """{"conversationId":"room-1","opaqueCursor":"c1","requiresSnapshot":false,"hasMore":false,"events":[]}"""
                "conversations/room-1/messages" -> {
                    if (rejectSelection && body!!.containsKey("references")) {
                        throw HubRejected(400, "INVALID_QUOTE_SELECTION", "Selection does not match source")
                    }
                    sentPayloads += body!!
                    """{"data":{"conversationId":"room-1"}}"""
                }
                else -> error(path)
            }
            buildJsonObject {
                put("ok", true)
                Json.parseToJsonElement(raw).jsonObject.forEach { (k, v) -> put(k, v) }
            }
        }
        val client = HubClient(HubState(profile, grant), port, "0.27.1", { 1000L }) {}
        client.sync("room-1")

        // Streaming / pending / local / seq=0 messages cannot be selection-quoted
        val pendingRow = client.state.messages("room-1").last()
        assertFalse(isSelectionQuotableMessage(pendingRow, "room-1"))
        assertFalse(
            isSelectionQuotableMessage(
                obj("""{"messageId":"m-stream","conversationId":"room-1","authorId":"bot","text":"hi","seq":0,"deliveryState":"streaming"}"""),
                "room-1"
            )
        )
        val badSel = createQuoteTextSelector("streaming", 0, 5, 1)!!
        assertThrows(IllegalArgumentException::class.java) {
            client.enqueue("room-1", "hi", reply = "local_99", quoteSelection = badSel)
        }

        // Exact selection quote sends both replyToMessageId and references[0].selection
        val sourceBody = "前缀 关键句段 后缀"
        val sel = createQuoteTextSelector(sourceBody, 3, 7, sourceVersion = 1)!!
        client.enqueue("room-1", "针对这句追问", reply = "m-1", quoteSelection = sel)
        // Legacy Pending JSON without quoteSelection remains backward compatible
        val legacyPending = Json.decodeFromString<Pending>("""{"room":"room-1","text":"old","id":"p-old","reply":"m-1"}""")
        assertNull(legacyPending.quoteSelection)
        // Persisted HubState round-trip retains quoteSelection
        val restored = Json.decodeFromString<HubState>(Json.encodeToString(client.state))
        assertEquals(sel, restored.queue.single().quoteSelection)

        client.sync("room-1")
        assertEquals(1, sentPayloads.size)
        val first = sentPayloads.single()
        assertEquals("m-1", first.field("replyToMessageId"))
        val sentRef = first.getValue("references").jsonArray.single().jsonObject
        assertEquals("hub-alpha", sentRef.field("sourceHubId"))
        assertEquals("room-1", sentRef.field("sourceConversationId"))
        assertEquals("m-1", sentRef.field("sourceMessageId"))
        assertEquals("关键句段", sentRef.getValue("selection").jsonObject.field("exact"))

        // Legacy whole-message quote sends only replyToMessageId (no references)
        client.enqueue("room-1", "整条回复", reply = "m-1")
        client.sync("room-1")
        val legacySent = sentPayloads.last()
        assertEquals("m-1", legacySent.field("replyToMessageId"))
        assertFalse("references" in legacySent)

        // Offline recovery failure on INVALID_QUOTE_SELECTION drops invalid message instead of infinite retry
        rejectSelection = true
        client.enqueue("room-1", "失效选区消息", reply = "m-1", quoteSelection = sel)
        client.enqueue("room-1", "正常后续消息")
        client.sync("room-1")
        assertTrue(client.state.queue.isEmpty())
        assertNotNull(client.nodeNotice)
        assertTrue(client.nodeNotice!!.contains("取消发送"))
        assertEquals("正常后续消息", sentPayloads.last().field("text"))
    }
}
