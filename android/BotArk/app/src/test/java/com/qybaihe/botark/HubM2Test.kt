package com.qybaihe.botark

import com.qybaihe.botark.service.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException

class HubM2Test {
    private val paths = mutableListOf<String>()
    private var config = """{"latestConfigSeq":3,"requiresFullRefresh":false,"hasMore":false,"events":[]}"""
    private var events = """{"conversationId":"r","opaqueCursor":"next","requiresSnapshot":false,"hasMore":false,"events":[]}"""
    private var previewFails = false
    private var uploadFails = true
    private var attachmentOwner = "u"
    private var kind = "dm"
    private var creator = "u"
    private var download: String? = null
    private var legacy = false
    private val keys = mutableListOf<String>()
    private var sent: JsonObject? = null
    private val port = HubPort { _, path, _, body, key ->
        paths.add(path)
        val raw = when (path.substringBefore('?')) {
            "health" -> """{"protocolVersion":"$PROTOCOL","hubId":"h","minClientVersion":"0.1.0","serverTimeMs":1}"""
            "config/events" -> config
            "conversations/previews" -> {
                if (previewFails) throw IOException()
                """{"previews":[{"conversationId":"r","title":"Room","unreadCount":2}]}"""
            }
            "conversations/r/snapshot" -> """{"conversation":{"conversationId":"r","accountId":"$creator","kind":"$kind","hubId":"h"},"resumeCursor":"start","messages":[
                {"messageId":"m","conversationId":"r","authorId":"a","text":"old","seq":5,"attachments":[{"attachmentId":"a"}]}]}"""
            "conversations/r/events" -> events
            "conversations/r/attachments/a" -> download ?: throw HubRejected(403)
            "conversations/r/attachments" -> {
                keys.add(key!!)
                if (keys.size == 2 && uploadFails) throw IOException()
                """{"attachment":{"accountId":"$attachmentOwner","conversationId":"r","attachmentId":"a${keys.size}"}}"""
            }
            "conversations/r/messages" -> { sent = body; """{"data":{"conversationId":"r"}}""" }
            "conversations/r/cursor" -> {
                assertEquals("5", body!!.field("lastReadSeq"))
                """{"cursor":{"deviceId":"d","conversationId":"r","lastReadSeq":5}}"""
            }
            else -> error(path)
        }
        buildJsonObject {
            put("ok", true)
            if (path == "health" && !legacy) {
                put("runtime","rust"); put("hubVersion","0.27.0"); put("buildCommit","abc"); put("builtAt","today")
            }
            Json.parseToJsonElement(raw).jsonObject.forEach { (k,v) -> put(k,v) }
        }
    }
    private fun client(read: Boolean = true, workspace: String? = null, applied: String? = null) = HubClient(HubState(
        HubProfile("h","u","User","https://example.org", workspace, revision = "v1"),
        Grant("d","fp","token","refresh",800000,read), appliedRevision = applied), port,"0.27.0",{ 1L }) {}

    private fun image(owner: String, hub: String = "h", room: String = "r", id: String = "a") =
        """{"attachment":{"accountId":"$owner","hubId":"$hub","conversationId":"$room","attachmentId":"$id",
            "mimeType":"image/png","sizeBytes":1,"data":"YQ=="}}"""

    @Test fun confirmedSharedGroupReadsPeerImageButNeverAcceptsForeignUpload() {
        kind = "group"
        creator = "peer"
        val c = client(workspace = "team", applied = "v1")
        c.sync("r")
        assertEquals("peer", c.state.history.getValue("r").getValue("conversation").jsonObject.field("accountId"))
        download = image("peer")
        assertArrayEquals(byteArrayOf(97), c.preview("r","a"))
        attachmentOwner = "another"
        c.enqueue("r","send",files = listOf(Upload("image/png","YQ==")))
        assertThrows(IllegalArgumentException::class.java) { c.sync() }
        assertNull(c.state.queue.single().files.single().uploaded)
        assertNull(sent)
    }

    @Test fun foreignCreatorAndImageDeniedOutsideConfirmedGroup() {
        for ((roomKind, workspace, applied) in listOf(
            Triple("dm","team","v1"), Triple("group",null,"v1"),
            Triple("group","team",null), Triple("group","team","old")
        )) {
            kind = roomKind
            val c = client(workspace = workspace, applied = applied)
            creator = "peer"
            assertThrows(IllegalArgumentException::class.java) { c.sync("r") }
            assertTrue(c.state.history.isEmpty())
            creator = "u"
            c.sync("r")
            download = image("peer")
            assertThrows(IllegalArgumentException::class.java) { c.preview("r","a") }
            download = image("u")
            assertArrayEquals(byteArrayOf(97), c.preview("r","a"))
        }
    }

    @Test fun stalePolicyCannotReusePeerSnapshot() {
        kind = "group"
        creator = "peer"
        val c = client(workspace = "team", applied = "v1")
        c.sync("r")
        val stale = HubClient(c.state.copy(appliedRevision = null), port, "0.27.0", { 1L }) {}
        assertThrows(IllegalArgumentException::class.java) { stale.sync("r") }
        val count = paths.size
        download = image("peer")
        assertThrows(IllegalArgumentException::class.java) { stale.preview("r","a") }
        assertEquals(count, paths.size)
    }

    @Test fun sharedGroupStillChecksServerScopeAndMessageMembership() {
        kind = "group"
        val c = client(workspace = "team", applied = "v1")
        creator = ""
        assertThrows(IllegalArgumentException::class.java) { c.sync("r") }
        creator = "peer"
        c.sync("r")
        val count = paths.size
        assertThrows(IllegalArgumentException::class.java) { c.preview("r","absent") }
        assertEquals(count, paths.size)
        assertThrows(HubRejected::class.java) { c.preview("r","a") }
        for (invalid in listOf(image(""), image("peer",hub = "wrong"),
            image("peer",room = "other"), image("peer",id = "other"))) {
            download = invalid
            assertThrows(IllegalArgumentException::class.java) { c.preview("r","a") }
        }
        assertNotNull(c.state.grant)
    }

    @Test fun configCommitRequiresSuccessfulPreview() {
        val c = client()
        c.sync()
        config = """{"latestConfigSeq":9,"requiresFullRefresh":true,"events":[],"hasMore":false}"""
        previewFails = true
        assertThrows(IOException::class.java) { c.sync() }
        assertEquals(3L,c.state.lastConfigSeq)
        previewFails = false
        c.sync()
        assertTrue("config/events?afterConfigSeq=3&limit=100" in paths)
        assertEquals(9L,c.state.lastConfigSeq)
        config = "{}"
        c.sync()
        assertEquals("conversations/previews", paths.last())
        assertEquals(9L,c.state.lastConfigSeq)
    }

    @Test fun mergeReplayAndRecoverGap() {
        val c = client()
        c.sync("r")
        fun event(seq: Int) = """{"visibleSeq":$seq,"conversationId":"r","type":"message.created","payload":{"messageId":"n","authorId":"b","text":"new"}}"""
        events = events.replace("[]","[${event(4)},${event(5)}]")
        c.sync("r")
        assertEquals("conversations/r/events?afterCursor=start",paths.last())
        assertEquals(2,c.state.messages("r").size)
        events = events.replace(event(4),event(8))
        c.sync("r")
        assertEquals("conversations/r/snapshot",paths.last())
        events = events.replace("false","true")
        c.sync("r")
        assertEquals("conversations/r/snapshot",paths.last())
    }

    @Test fun persistedQuoteAndTwoUploadsResumeAtFailedItem() {
        val c = client()
        c.sync("r")
        c.enqueue("r","reply", reply = "m", files = List(2) { Upload("image/png","YQ==") })
        assertThrows(IOException::class.java) { c.sync() }
        val restored = Json.decodeFromString<HubState>(Json.encodeToString(HubState.serializer(), c.state))
        val retry = HubClient(restored,port,"0.27.0",{1L}) {}
        retry.sync()
        assertEquals(3,keys.size)
        assertEquals(keys[1],keys[2])
        assertEquals("m",sent!!.field("replyToMessageId"))
        assertEquals(listOf("a1","a3"),sent!!.getValue("attachmentIds").jsonArray.map { it.jsonPrimitive.content })
        assertThrows(IllegalArgumentException::class.java) { checkImageSize(20L * 1024 * 1024 + 1) }
    }

    @Test fun visibilityAndPermissions() {
        for (read in listOf(false,true)) {
            val c = client(read)
            c.sync("r")
            assertEquals(-1,c.state.indexOfMessage("r","absent"))
            c.visible("r",emptyList())
            assertFalse(paths.last().endsWith("/cursor"))
            c.visible("r",listOf("m"))
            assertTrue(paths.last().endsWith("/cursor"))
            assertThrows(HubRejected::class.java) { c.preview("r","a") }
            assertNotNull(c.state.grant)
            assertEquals(read,paths.last().endsWith("/attachments/a"))
        }
    }

    @Test fun rejectForeignAttachmentAndRoomWithoutDroppingPending() {
        val c = client()
        c.sync("r")
        events = events.replace("\"r\"","\"foreign\"")
        c.sync("r")
        assertEquals("conversations/r/snapshot",paths.last())
        attachmentOwner = "another"
        c.enqueue("r","restricted",files = listOf(Upload("image/png","YQ==")))
        assertThrows(IllegalArgumentException::class.java) { c.sync() }
        assertNull(sent)
        assertNull(c.state.queue.single().files.single().uploaded)
        assertThrows(IllegalArgumentException::class.java) { c.preview("r","../a") }
    }

    @Test fun repeatVisibilityDoesNotAckAgain() {
        val c = client()
        c.sync("r")
        c.visible("other",listOf("m"))
        c.visible("r",listOf("missing"))
        repeat(2) { c.visible("r",listOf("m")) }
        assertEquals(1,paths.count { it.endsWith("/cursor") })
        assertEquals("m",c.state.anchors["r"])
    }

    @Test fun rustAndLegacyHealth() {
        val c = client()
        c.probe()
        assertEquals(HubBuild("rust","0.27.0","abc","today"),c.build)
        legacy = true
        c.probe()
        assertEquals(HubBuild(),c.build)
    }
}
