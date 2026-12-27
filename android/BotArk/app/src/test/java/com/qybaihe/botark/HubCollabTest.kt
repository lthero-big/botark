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
        var saved = HubState(profile,Grant("d","fp","token","refresh",800000),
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
}
