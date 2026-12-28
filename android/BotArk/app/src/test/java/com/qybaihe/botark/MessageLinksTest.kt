package com.qybaihe.botark

import com.qybaihe.botark.service.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class MessageLinksTest {
    private val origin = "https://hub.example"
    private val profile = HubProfile("alpha","me","Test","https://api.example")
    private val state = HubState(profile,Grant("device","fp","secret","refresh",101000),publicOrigin = origin)
    private val link = MessageLink("room.1","m:999","alpha",origin)
    private fun obj(raw: String) = Json.parseToJsonElement(raw).jsonObject
    private fun row(seq: Int) = obj("""{"conversationId":"room.1","messageId":"m:$seq","seq":$seq,"authorId":"a","text":"private"}""")

    @Test fun canonicalContainsOnlyCoordinates() {
        val url = state.permalink("room.1",row(999))
        assertEquals("$origin/c/room.1/m/m:999?hub=alpha",url)
        assertEquals(link,MessageLink.parse(url!!))
        assertEquals(link,MessageLink.parse("botark://c/room.1/m/m:999?hub=alpha&origin=https%3A%2F%2Fhub.example"))
        assertTrue(MessageLink.parse("botark://c/room.1/m/m:999")!!.matches(state))
        assertFalse(link.copy(origin = "https://api.example").matches(state))
        assertFalse(link.copy(hub = "beta").matches(state))
    }

    @Test fun noLocalOrUntrustedLinks() {
        assertNull(state.permalink("room.1",row(0)))
        assertNull(state.permalink("room.1",JsonObject(row(1) - "seq")))
        assertNull(state.copy(grant = null).permalink("room.1",row(1)))
        assertNull(state.copy(publicOrigin = null).permalink("room.1",row(1)))
        assertNull(state.copy(publicOrigin = "$origin/path").permalink("room.1",row(1)))
        assertNull(state.permalink("other",row(1)))
        // NEG-13: neither a sequence number nor a projected event overrides local state.
        val projected = JsonObject((row(1) - "seq") + ("fromHubEvent" to JsonPrimitive(true)))
        for (base in listOf(row(1), projected)) {
            for (prefix in listOf("local_", "tmp_", "outbox_", "opt_", "pending_")) {
                val local = JsonObject(base + ("messageId" to JsonPrimitive(prefix + "1")))
                assertNull(state.permalink("room.1", local))
            }
            for (key in listOf("status", "deliveryState")) {
                for (value in listOf("optimistic", "pending", "queued", "failed", "deleted")) {
                    assertNull(state.permalink("room.1", JsonObject(base + (key to JsonPrimitive(value)))))
                }
            }
        }
    }

    @Test fun urlFirstLoginUsesPublicOriginImmediately() {
        val port = HubPort { _, path, _, _, _ ->
            when (path) {
                "health" -> obj("""{"hubId":"alpha","protocolVersion":"$PROTOCOL","serverTimeMs":1000,
                    "minClientVersion":"0.1.0","publicOrigin":"HtTpS://HUB.example:443/"}""")
                "auth/methods" -> obj("{}")
                "auth/login" -> obj("""{"hubId":"alpha","accessToken":"token","refreshToken":"refresh",
                    "device":{"accountId":"me","deviceId":"device","deviceKeyFingerprint":"fp",
                    "createdAtMs":1000,"accessExpiresAtMs":101000}}""")
                else -> error("unexpected request: $path")
            }
        }
        val client = HubAuthCoordinator.loginWithPasswordUrlFirst(
            profile.endpointUrl, "me", "test", "1.0.0", port, now = { 1000 }
        ) { _, session -> HubClient(session, port, "1.0.0", { 1000 }) {} }
        assertEquals(profile.endpointUrl, client.state.profile.endpointUrl)
        assertEquals(origin, client.state.publicOrigin)
        assertTrue(link.matches(client.state))
        assertEquals("$origin/c/room.1/m/m:999?hub=alpha", client.state.permalink("room.1",row(999)))
        assertEquals(link, MessageLink.parse("HTTPS://hub.example/c/room.1/m/m:999?hub=alpha"))
        assertEquals(link, MessageLink.parse("BotArk://c/room.1/m/m:999?hub=alpha&origin=HTTPS%3A%2F%2Fhub.example"))
        for (bad in listOf("HTTP://hub.example", "HTTPS://a@hub.example", "$origin/path", "$origin?x", "$origin#x")) {
            assertNull(bad, trustedOrigin(bad))
        }
    }

    @Test fun crossAccountReferenceImageRequiresAppliedSharedGroup() {
        val ref = obj("""{"sourceHubId":"alpha","sourceConversationId":"room.1","sourceMessageId":"m:999",
            "sourceAttachmentIds":["att.v1.01"]}""")
        val shared = profile.copy(workspace = "team", revision = "r1")
        fun read(kind: String, owner: HubProfile = shared, applied: String? = "r1"): ByteArray {
            val port = HubPort { _, path, _, _, _ ->
                when (path) {
                    "messages/references/resolve" -> obj("""{"ok":true,"hubId":"alpha",
                        "results":[{"status":"resolved","reasonCode":"OK","preview":{"hubId":"alpha",
                        "conversationKind":"$kind","conversationId":"room.1","messageId":"m:999","textPreview":"",
                        "attachments":[{"attachmentId":"att.v1.01","mimeType":"image/png","status":"bound"}]}}]}""")
                    "conversations/room.1/attachments/att.v1.01" -> obj("""{"ok":true,"hubId":"alpha",
                        "attachment":{"accountId":"uploader","conversationId":"room.1","attachmentId":"att.v1.01",
                        "mimeType":"image/png","data":"AQID","sizeBytes":3}}""")
                    else -> error("unexpected request: $path")
                }
            }
            val session = state.copy(profile = owner, appliedRevision = applied,
                grant = state.grant!!.copy(attachmentRead = true))
            return HubClient(session,port,"1.0.0",{ 1000 }) {}.referenceImage(ref,"att.v1.01")
        }
        assertArrayEquals(byteArrayOf(1,2,3), read("group"))
        assertThrows(IllegalArgumentException::class.java) { read("dm") }
        assertThrows(IllegalArgumentException::class.java) { read("group", profile.copy(revision = "r1")) }
        assertThrows(IllegalArgumentException::class.java) { read("group", applied = "old") }
    }

    @Test fun malformedLinksRejectedBeforeRouting() {
        listOf("https://a@hub.example/c/r/m/m","http://hub.example/c/r/m/m","$origin/c/r/m/m#x",
            "$origin/c/r/m/m?hub=a&hub=a","$origin/c/r/m/m?redirect=https://evil.example",
            "$origin/c/r/m/m?hub=..","$origin/c/../m/m","$origin/c/%2f/m/m",
            "$origin/c/r/m/m%5C","$origin/c/r/m/\u0000","$origin/c/r/m/m/",
            "botark://c/r/m/m?origin=http%3A%2F%2Fa","botark://pair/r/m/m",
            "$origin/c/r/m/" + "a".repeat(129)).forEach { assertNull(it,MessageLink.parse(it)) }
    }

    private fun context() = obj("""{"ok":true,"hubId":"alpha","conversationId":"room.1",
        "conversationTitle":"private","targetMessageId":"m:999","targetSeq":999,"targetDeleted":false,
        "messages":[${row(998)},${row(999)}],"window":{"hasBefore":true,"hasAfter":true}}""")

    @Test fun distantContextAndBothCursorsPreserveReadingAnchor() {
        val calls = mutableListOf<String>()
        val client = HubClient(state,HubPort { _,path,bearer,_,_ ->
            calls += path
            if (path == "health") {
                assertNull(bearer)
                obj("""{"hubId":"alpha","protocolVersion":"$PROTOCOL","serverTimeMs":1000,
                    "minClientVersion":"0.1.0","publicOrigin":"$origin"}""")
            } else {
                assertEquals("secret",bearer)
                if (path.contains("/context")) context()
                else obj("""{"ok":true,"hubId":"alpha","conversationId":"room.1",
                    "messages":[${row(if ("beforeSeq" in path) 997 else 1000)}],
                    "pagination":{"hasBefore":false,"hasAfter":false}}""")
            }
        },"1.0.0",{ 1000 }) {}
        assertTrue(runCatching { client.messageWindow(link.copy(hub = "other")) }.isFailure)
        assertTrue(calls.isEmpty())
        val first = client.messageWindow(link)
        assertEquals(1,first.target)
        val earlier = client.messageWindow(link,first,true)
        assertTrue(earlier.after)
        val last = client.messageWindow(link,earlier)
        assertEquals(2,last.target)
        assertEquals(4,last.rows.size)
        assertTrue(calls[1].endsWith("/messages/m:999/context?before=25&after=25"))
        assertTrue(calls[2].endsWith("?beforeSeq=998&limit=50"))
        assertTrue(calls[3].endsWith("?afterSeq=999&limit=50"))
        val frame = ReadingFrame(link,ReadingPosition(last.rows.first().id("messageId"),17))
        assertEquals(link.copy(message = "m:997"),frame.destination)
        assertEquals(17,frame.position?.offset)
        assertTrue(client.state.history.isEmpty())
    }

    @Test fun wrongOrDeletedTargetNeverProjects() {
        for (pair in listOf("targetDeleted" to JsonPrimitive(true),"hubId" to JsonPrimitive("beta"),
            "conversationId" to JsonPrimitive("other"),"targetSeq" to JsonPrimitive(888))) {
            assertTrue(runCatching { JsonObject(context() + pair).readWindow(profile,link,null,false) }.isFailure)
        }
    }

    @Test fun onlyAuthorizedPreviewCanExposeFilesOrText() {
        fun response(status: String) = obj("""{"ok":true,"hubId":"alpha","results":[{"status":"$status",
            "reasonCode":"OK","preview":{"hubId":"alpha","conversationId":"room.1","messageId":"m:999",
            "textPreview":"visible","attachments":[{"attachmentId":"file","status":"bound"}]}}]}""")
        for (status in listOf("deleted","unavailable","cross_hub","unknown")) {
            assertTrue(runCatching { response(status).readReference(profile,link,emptyList()) }.isFailure)
        }
        val allowed = response("resolved")
        assertTrue(runCatching { allowed.readReference(profile,link,listOf("other")) }.isFailure)
        assertTrue(runCatching { allowed.readReference(profile,link.copy(message = "wrong"),emptyList()) }.isFailure)
        val preview = allowed.readReference(profile,link,listOf("file"))
        assertEquals("visible",preview.text)
        assertEquals("file",preview.files.single().id("attachmentId"))
    }

    @Test fun projectedEventKeepsReferenceWithoutInventingMessageSequence() {
        val page = obj("""{"ok":true,"conversationId":"room.1","opaqueCursor":"next","requiresSnapshot":false,
            "events":[{"visibleSeq":1,"conversationId":"room.1","type":"message.created",
            "payload":{"messageId":"m:999","authorId":"a","text":"private","references":[
            {"sourceHubId":"alpha","sourceConversationId":"other","sourceMessageId":"b"}]}}]}""")
        val merged = mergePage(profile,"room.1",obj("""{"messages":[]}"""),page)
        val message = merged.getValue("messages").jsonArray.single().jsonObject
        assertNull(message["seq"])
        assertEquals("b",message.getValue("references").jsonArray.single().jsonObject.id("sourceMessageId"))
        assertEquals("$origin/c/room.1/m/m:999?hub=alpha",state.permalink("room.1",message))
    }

    @Test fun loginGateAndReferenceIsolationMakeNoNetworkRequests() {
        var requests = 0
        val port = HubPort { _,_,_,_,_ -> requests++; error("unexpected request") }
        val signedOut = HubClient(state.copy(grant = null),port,"1.0.0") {}
        assertTrue(runCatching { signedOut.messageWindow(link) }.isFailure)
        val client = HubClient(state,port,"1.0.0") {}
        val ref = obj("""{"sourceHubId":"other","sourceConversationId":"room.1","sourceMessageId":"m:999"}""")
        assertTrue(runCatching { client.resolveReference(ref) }.isFailure)
        assertTrue(runCatching { client.messageWindow(link.copy(origin = "https://evil.example")) }.isFailure)
        assertEquals(0,requests)
    }
}
