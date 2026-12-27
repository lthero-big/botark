package com.qybaihe.botark

import com.qybaihe.botark.service.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class HubCollabTest {
    private val profile = HubProfile("h","a","A","https://example.org")
    private val caller = BotRoute("h","one","a","bot")
    private val target = BotRoute("h","two","b","bot")
    private fun json(raw: String) = Json.parseToJsonElement(raw).jsonObject
    private val fields = """"hubId":"h","sourceConversationId":"room","collabThreadId":"t","topicKey":"k",
        "collabScopeKey":"scope","callerRoute":${Json.encodeToJsonElement(caller)},"targetRoute":${Json.encodeToJsonElement(target)}"""
    private fun row(state: String) = json("""{$fields,"state":"$state","runId":"r","retryable":true,
        "coreQuestion":"private","inboundMessageId":"answer","sourceMessageId":"m"}""")
    private fun thread(status: String) = json("""{$fields,"status":"$status","backingConversationId":"hidden"}""")
    private fun runRow(stage: String) = row(stage).collaboration(profile,true)!!

    @Test fun activeAllowlistAndTerminalRemoval() {
        for (stage in listOf("queued","compiling_context","waiting_approval","dispatching","waiting_reply","synthesizing")) {
            assertTrue(runRow(stage).active)
            assertFalse(runRow(stage).retryable)
        }
        for (stage in listOf("completed","failed","cancelled","timeout","timed_out","node_offline","revoked_cancelled")) {
            assertFalse(runRow(stage).active)
            assertTrue(runRow(stage).terminal)
        }
        assertFalse(runRow("unknown").active)
    }

    @Test fun scopedRoutesAndArchive() {
        val t = thread("archived")
        assertNull(t.collaboration(profile.copy(accountId = "b"),false))
        assertNull(t.collaboration(profile.copy(hubId = "other"),false))
        val item = t.collaboration(profile,false)!!
        assertNotEquals(item.topic.caller,item.topic.target)
        assertEquals("archived",item.status)
        assertFalse(json("""{"surface":"internal_collab"}""").ordinaryPreview())
        assertFalse(json("""{"kind":"delegation"}""").ordinaryPreview())
        assertTrue(json("""{"kind":"group"}""").ordinaryPreview())
        assertThrows(IllegalArgumentException::class.java) {
            JsonObject(t + ("collabThreadId" to JsonPrimitive("../x"))).collaboration(profile,false)
        }
    }

    @Test fun protocolHiddenInBubbleAndQuote() {
        for (body in listOf("[[BOTARK_FRIEND_DM]]secret","[Delegation · B]secret",
            "<<<DELEGATED_REPLY>>>secret","```botark_friend_dm secret")) {
            assertFalse(buildJsonObject { put("text",body) }.displayBody().contains("secret"))
        }
        assertEquals("hi",json("""{"text":"hi"}""").displayBody())
    }

    @Test fun writesAndRetryIdentity() {
        val paths = mutableListOf<String>()
        val api = CollabApi(profile) { path,body,key ->
            paths.add(path)
            assertNotNull(key)
            if (path.endsWith("retry")) assertEquals(key,body!!.id("retryIdempotencyKey"))
            if (path.endsWith("threads")) {
                assertEquals(Json.encodeToJsonElement(target),body!!["targetRoute"])
                assertEquals("room",body.id("sourceConversationId"))
            }
            json("""{"ok":true}""")
        }
        api.change(runRow("queued"),CollabAction.CANCEL)
        api.change(runRow("failed"),CollabAction.RETRY)
        val active = thread("active").collaboration(profile,false)!!
        api.change(active,CollabAction.CREATE,"new")
        api.change(active,CollabAction.ARCHIVE)
        api.change(thread("archived").collaboration(profile,false)!!,CollabAction.REOPEN)
        assertEquals(listOf("collab/runs/r/cancel","collab/runs/r/retry","collab/threads",
            "collab/threads/t/archive","collab/threads/t/reopen"),paths)
    }

    @Test fun detailOnlyAcceptsTargetAndBackingRoom() {
        val t = thread("active")
        val run = row("completed")
        val api = CollabApi(profile) { path,_,_ ->
            when (path.substringBefore('?')) {
                "collab/runs" -> json("""{"ok":true,"activeCount":0,"runs":[$run]}""")
                "collab/threads" -> json("""{"ok":true,"threads":[$t]}""")
                "collab/threads/t" -> json("""{"ok":true,"thread":$t,"runs":[$run],"messages":[
                    {"conversationId":"hidden","messageId":"answer","authorRoute":${Json.encodeToJsonElement(target)},"status":"active","text":"original"},
                    {"conversationId":"other","messageId":"answer","authorRoute":${Json.encodeToJsonElement(target)},"status":"active","text":"wrong"}]}""")
                else -> error(path)
            }
        }
        val feed = api.load(setOf("room"),"room",runRow("completed").topic)
        assertEquals("original",feed.detail!!.answers["answer"])
        assertEquals(1,feed.runs.size)
        assertTrue(api.load(emptySet(),null,null).runs.isEmpty())
    }

    @Test fun reconnectRestartMuteAndOldHub() {
        var stage = "waiting_reply"
        var saved = HubState(profile,Grant("d","fp","token","refresh",800000,syncWrite = true),
            previews = JsonArray(listOf(json("""{"conversationId":"room"}"""))))
        val port = HubPort { _,path,_,_,_ ->
            if (path == "health") json("""{"protocolVersion":"$PROTOCOL","hubId":"h","runtime":"rust","serverTimeMs":1,"minClientVersion":"0.1.0"}""")
            else if (stage == "legacy") throw HubRejected(404)
            else json("""{"ok":true,"activeCount":0,"runs":[${row(stage)}]}""")
        }
        fun restore() = HubClient(Json.decodeFromJsonElement<HubState>(Json.encodeToJsonElement(saved)),
            port,"0.27.1",{ 1L }) { saved = it }.apply { probe() }
        var count = 0
        fun refresh(client: HubClient) = client.refreshCollab(null,null) { count++ }
        val client = restore()
        refresh(client)
        assertTrue(client.collab!!.runs.single().active)
        val baseline = saved
        stage = "completed"
        refresh(client)
        assertFalse(client.collab!!.runs.single().active)
        refresh(restore())
        assertEquals(1,count)
        assertFalse(COLLAB_NOTICE.contains("private"))
        saved = baseline.copy(collabMuted = true)
        refresh(restore())
        assertEquals(1,count)
        stage = "legacy"
        refresh(client)
        assertNull(client.collab)
    }

    @Test fun collaborationAdvancesCursorWithoutAddingMessages() {
        val base = json("""{"messages":[]}""")
        val page = json("""{"conversationId":"room","ok":true,"opaqueCursor":"c","requiresSnapshot":false,"events":[
            {"conversationId":"room","visibleSeq":1,"type":"collab_run.updated","payload":{"runId":"r"}},
            {"conversationId":"room","visibleSeq":2,"type":"collab_thread.updated","payload":{}}]}""")
        val merged = mergePage(profile,"room",base,page)
        assertEquals("c",merged.id("resumeCursor"))
        assertTrue(merged.getValue("messages").jsonArray.isEmpty())
    }

    private fun initial(write: Boolean? = true) = HubState(profile,
        Grant("d","fp","token","refresh",800000,syncWrite = write),
        previews = JsonArray(listOf(json("""{"conversationId":"room"}"""))))

    private fun client(state: HubState, respond: (String) -> JsonObject): HubClient {
        val port = HubPort { _,path,_,_,_ ->
            if (path == "health") json("""{"protocolVersion":"$PROTOCOL","hubId":"h","runtime":"rust","serverTimeMs":1,"minClientVersion":"0.1.0"}""")
            else respond(path)
        }
        return HubClient(state,port,"0.27.1",{ 1L }) {}.apply { probe() }
    }

    private fun response(path: String, run: JsonObject, topic: JsonObject) = when (path.substringBefore('?')) {
        "collab/runs" -> json("""{"ok":true,"activeCount":1,"runs":[$run]}""")
        "collab/threads" -> json("""{"ok":true,"threads":[$topic]}""")
        "collab/threads/t" -> json("""{"ok":true,"thread":$topic,"runs":[$run]}""")
        else -> error(path)
    }

    @Test fun refreshRetainsSnapshotUntilReplacementOrLegacyResponse() {
        for (code in listOf(404,405,501)) {
            var failure: Exception? = null
            lateinit var client: HubClient
            var previous: CollabFeed? = null
            client = this.client(initial()) { path ->
                previous?.let { assertEquals(it,client.collab) }
                failure?.let { throw it }
                response(path,row("queued"),thread("active"))
            }
            fun refresh() = client.refreshCollab("room",runRow("queued").topic) {}
            refresh()
            val first = client.collab!!
            assertNotNull(first.detail)
            for (error in listOf(java.io.IOException(),HubRejected(503))) {
                previous = client.collab
                failure = error
                refresh()
                assertNotNull(client.collab!!.error)
                assertEquals(first,client.collab!!.copy(error = null))
            }
            previous = client.collab
            failure = null
            refresh()
            assertEquals(first,client.collab)
            previous = first
            failure = HubRejected(code)
            refresh()
            assertNull(client.collab)
        }
    }

    @Test fun onlyConfirmedGroupReadsPeerAndCannotCreateOrReopenForPeer() {
        val peer = caller.copy(account = "peer")
        fun asPeer(data: JsonObject) = JsonObject(data + ("callerRoute" to Json.encodeToJsonElement(peer)))
        val run = asPeer(row("queued"))
        val t = asPeer(thread("archived"))
        fun read(kind: String,workspace: String?,revision: String?,applied: String?): CollabFeed {
            val state = initial().copy(profile = profile.copy(workspace = workspace,revision = revision.orEmpty()),
                appliedRevision = applied,history = mapOf("room" to
                    json("""{"conversation":{"conversationId":"room","kind":"$kind"}}""")))
            val c = client(state) { response(it,run,t) }
            c.refreshCollab("room",runRow("queued").topic.copy(caller = peer)) {}
            return c.collab!!
        }
        val allowed = read("group","w","v","v")
        assertEquals(peer,allowed.runs.single().topic.caller)
        assertEquals(peer,allowed.detail!!.thread.topic.caller)
        val api = CollabApi(profile,{ true }) { _,_,_ -> error("unexpected write") }
        for (action in listOf(CollabAction.CREATE,CollabAction.REOPEN)) {
            assertThrows(IllegalArgumentException::class.java) { api.change(allowed.threads.single(),action,"label") }
        }
        for (feed in listOf(read("dm","w","v","v"),read("group",null,"v","v"),
            read("group","w","",""),read("group","w","v",null),read("group","w","v","old"))) {
            assertTrue(feed.runs.isEmpty() && feed.threads.isEmpty() && feed.detail == null)
        }
        val foreign = JsonObject(run + ("targetRoute" to Json.encodeToJsonElement(target.copy(hub = "other"))))
        assertNull(foreign.collaboration(profile,true) { true })
    }

    @Test fun legacyArchiveOnlyIncludesActiveBackingMessages() {
        val t = JsonObject(thread("archived") + ("legacyDelegation" to JsonPrimitive(true)))
        val expected = t.collaboration(profile,false)!!
        val api = CollabApi(profile) { path,_,_ ->
            if (path.startsWith("collab/threads/t?")) json("""{"ok":true,"thread":$t,"runs":[],"messages":[
                {"conversationId":"hidden","status":"active","authorId":"a","text":"old"},
                {"conversationId":"hidden","status":"deleted","authorId":"a","text":"gone"},
                {"conversationId":"other","status":"active","authorId":"a","text":"wrong"}]}""")
            else response(path,row("queued"),t)
        }
        val detail = api.load(setOf("room"),"room",expected.topic).detail!!
        assertEquals(listOf(ArchiveTurn("a","old")),detail.archive)
        assertFalse(detail.thread.ownsTopic("a"))
        assertThrows(IllegalArgumentException::class.java) { api.change(expected,CollabAction.REOPEN) }
        val prefixed = JsonObject(thread("archived") + ("collabThreadId" to JsonPrimitive("cth_legacy_x")))
        assertTrue(prefixed.collaboration(profile,false)!!.legacy)
    }

    @Test fun memoryScopeAuditTopicAndError() {
        val t = JsonObject(thread("active") + ("topicLabel" to JsonPrimitive("design")))
        val run = JsonObject(row("failed") + json("""{"errorCode":"E","errorMessage":"offline",
            "contextAudit":{"modeUsed":"summary","memoryVersion":3,"recentTurnsIncluded":2,"estimatedTokens":47}}"""))
        fun load(scope: String): CollabFeed {
            val api = CollabApi(profile) { path,_,_ ->
                val data = response(path,run,t)
                JsonObject(data + ("memory" to json("""{"collabThreadId":"t","collabScopeKey":"$scope",
                    "version":3,"coveredTurnCount":1,"entries":[{"collabThreadId":"t","turnIndex":1,
                    "coreAnswer":"answer","constraints":["limit"],"decisions":["yes"]}]}""")))
            }
            return api.load(setOf("room"),"room",runRow("failed").topic)
        }
        val feed = load("scope")
        assertEquals("design",feed.runs.single().title)
        assertEquals("offline",feed.runs.single().errorSummary)
        assertEquals(ContextAudit("summary",3,2,47),feed.runs.single().audit)
        assertEquals(MemoryEntry("t",1,"answer",listOf("limit"),listOf("yes")),
            feed.detail!!.memory!!.entries.single())
        assertNull(load("wrong").detail!!.memory)
    }

    @Test fun migrateUnknownScopeOnceAndEnforceWrites() {
        for (cached in listOf(true,false,null)) for (server in listOf(true,false)) {
            var refreshes = 0
            var writes = 0
            val scopes = if (server) """["sync:write"]""" else "[]"
            val c = client(initial(cached)) { path ->
                when (path) {
                    "sessions/refresh" -> {
                        refreshes++
                        json("""{"accessToken":"new","refreshToken":"newer","device":{"deviceId":"d",
                            "deviceKeyFingerprint":"fp","accountId":"a","accessExpiresAtMs":800000,"lastSeenAtMs":1,"scopes":$scopes}}""")
                    }
                    "collab/runs/r/cancel" -> { writes++; json("""{"ok":true}""") }
                    else -> response(path,row("queued"),thread("active"))
                }
            }
            repeat(2) { c.refreshCollab(null,null) {} }
            val allowed = cached ?: server
            assertEquals(if (cached == null) 1 else 0,refreshes)
            assertEquals(allowed,c.state.grant!!.syncWrite)
            fun cancel() = c.changeCollab(c.collab!!.runs.single(),CollabAction.CANCEL,"")
            if (allowed) cancel() else assertThrows(IllegalStateException::class.java) { cancel() }
            assertEquals(if (allowed) 1 else 0,writes)
        }
    }

    @Test fun sourceRoomCannotInjectQueryFlags() {
        val paths = mutableListOf<String>()
        val api = CollabApi(profile) { path,_,_ ->
            paths.add(path)
            json("""{"ok":true,"activeCount":0,"runs":[],"threads":[]}""")
        }
        val room = "room:1&status=archived"
        api.load(setOf(room),room,null)
        assertEquals(2,paths.count { it.endsWith("sourceConversationId=room%3A1%26status%3Darchived&limit=200") })
    }

    @Test fun streamDeduplicatesBothCollaborationEvents() {
        val signals = mutableListOf<StreamSignal>()
        val stream = HubStream(profile,"d","room") { signals.add(it) }
        val socket = java.lang.reflect.Proxy.newProxyInstance(javaClass.classLoader,
            arrayOf(okhttp3.WebSocket::class.java)) { _,_,_ -> error("unexpected socket operation") } as okhttp3.WebSocket
        for (type in listOf("collab_run.updated","collab_thread.updated")) {
            repeat(2) {
                stream.onMessage(socket,"""{"type":"event","accountId":"a","hubId":"h","conversationId":"room",
                    "event":{"conversationId":"room","type":"$type","eventId":"id-$type"}}""")
            }
        }
        assertEquals(listOf(StreamSignal.EVENT,StreamSignal.EVENT),signals)
    }
}
