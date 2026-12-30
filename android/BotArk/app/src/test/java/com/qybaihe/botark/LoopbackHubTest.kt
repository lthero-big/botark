package com.qybaihe.botark

import com.qybaihe.botark.service.*
import com.qybaihe.botark.ui.screens.describeHubFailure
import com.qybaihe.botark.ui.screens.moveBotGroupFeedback
import com.qybaihe.botark.ui.screens.selectedHub
import java.io.IOException
import java.util.UUID
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import okhttp3.Request
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.junit.Assert.*
import org.junit.Test

class LoopbackHubTest {
    @Test fun rustConfigFramesOnlyTriggerScopedRefresh() = withServers { cmd ->
        val client = pair(cmd, cmd("start a"), "a", "work")
        client.create()
        client.enqueue(room, "pending")
        val before = client.state
        for (target in listOf(null, room)) {
            client.listen(target, events::offer).use {
                await(StreamSignal.PONG)
                cmd("frame a other,message.created")
                cmd("frame a __hub__,message.created")
                cmd("frame a other,config.changed,type,a,wrong")
                for (id in listOf("__hub__", "other", room)) {
                    for (type in listOf("bot.updated", "bot.revoked", "conversation.updated", "config.changed")) {
                        cmd("frame a $id,$type")
                        assertEquals(StreamSignal.CONFIG_CHANGED, events.poll(5, TimeUnit.SECONDS))
                    }
                }
                cmd("frame a __hub__,config.changed,eventType")
                assertEquals(StreamSignal.CONFIG_CHANGED, events.poll(5, TimeUnit.SECONDS))
                client.refreshPreviews()
                assertEquals(before.queue, client.state.queue)
                assertEquals(before.history, client.state.history)
                if (target != null) {
                    cmd("frame a $room,message.created")
                    assertEquals(StreamSignal.EVENT, events.poll(5, TimeUnit.SECONDS))
                }
                cmd("frame a __hub__,config.changed,type,foreign")
                assertEquals(StreamSignal.DISCONNECTED, events.poll(5, TimeUnit.SECONDS))
                assertEquals(before.grant, client.state.grant)
            }
        }
    }

    @Test fun clockSkew() = withServers { cmd ->
        val url = cmd("start a")
        for (offset in listOf(-800L, -5000L, 5000L, -120000L, 120000L, 900001L)) {
            val p = HubProfile("a", "work", "work", url)
            val client = HubClient(HubState(p), http, "0.27.0", { System.currentTimeMillis() + offset }) {}
            val ticket = cmd("pair a work")
            if (offset in -60000..60000) {
                client.pair(ticket)
                val grant = client.state.grant!!
                client.sync()
                assertEquals(grant, client.state.grant)
                val stale = client.state.copy(grant = grant.copy(token = "stale"))
                val refreshed = HubClient(stale, http, "0.27.0", { System.currentTimeMillis() + offset }) {}
                refreshed.sync()
                assertNotEquals(grant.token, refreshed.state.grant!!.token)
            } else {
                assertThrows(ClockSkew::class.java) { client.pair(ticket) }
                assertNull(client.state.grant)
            }
        }
    }

    @Test fun enforceIssuedLifetimeAndSingleUsePairing() = withServers { cmd ->
        val url = cmd("start a 0.27.0 900001")
        val profile = HubProfile("a", "one", "one", url)
        val client = HubClient(HubState(profile), http, "0.27.0") {}
        val ticket = cmd("pair a one")
        assertThrows(IllegalArgumentException::class.java) { client.pair(ticket) }
        assertNull(client.state.grant)
        assertThrows(InvalidPairing::class.java) { client.pair(ticket) }
    }

    @Test fun resumePairedSession() = verifySession("start a")
    @Test fun resumeShortenedSession() = verifySession("start a 0.27.0 840000")

    private fun verifySession(start: String) = withServers { cmd ->
        val url = cmd(start)
        val profile = HubProfile("a", "one", "one", url)
        var saved = ""
        fun restore(state: HubState) = HubClient(state, http, "0.27.0") { saved = Json.encodeToString(it) }
        val a = restore(HubState(profile))
        a.pair(cmd("pair a one"))
        val grant = a.state.grant!!
        assertTrue(a.setWorkspace(null))
        a.sync()
        a.listen(null, events::offer).use { await(StreamSignal.PONG) }
        a.create()
        a.listen(room, events::offer).use { await(StreamSignal.PONG) }
        val clients = listOf(restore(Json.decodeFromString(saved)))
        assertNull(selectedHub(clients, "other::one"))
        val resumed = checkNotNull(selectedHub(clients, profile.key))
        resumed.sync()
        assertEquals(grant, resumed.state.grant)
        resumed.enqueue(room, "retry")
        resumed.listen(null, events::offer).use {
            await(StreamSignal.PONG)
            cmd("disconnect a")
            await(StreamSignal.DISCONNECTED)
        }
        assertEquals(grant, resumed.state.grant)
        assertEquals(1, resumed.state.queue.size)
        resumed.listen(null, events::offer).use {
            await(StreamSignal.PONG)
            cmd("stop a")
            await(StreamSignal.DISCONNECTED)
        }
        assertThrows(IOException::class.java) { resumed.sync() }
        assertEquals(grant, resumed.state.grant)
        assertEquals(1, resumed.state.queue.size)
        assertEquals(url, cmd(start))
        http.http.connectionPool.evictAll()
        resumed.sync(room)
        assertEquals(listOf("retry"), resumed.texts())
        resumed.listen(room, events::offer).use {
            await(StreamSignal.PONG)
            cmd("revoke a ${grant.deviceId}")
            await(StreamSignal.DEVICE_REVOKED)
        }
        assertNull(Json.decodeFromString<HubState>(saved).grant)
    }

    private val http = HttpsHub()
    private val room = "room"
    private val events = LinkedBlockingQueue<StreamSignal>()
    private fun await(signal: StreamSignal) {
        while (true) {
            val next = events.poll(5, TimeUnit.SECONDS) ?: error("No $signal")
            println("WS $next")
            if (next == signal) return
            check(next == StreamSignal.PONG || next == StreamSignal.EVENT || next == StreamSignal.READY)
        }
    }

    private fun withServers(test: ((String) -> String) -> Unit) {
        val dir = kotlin.io.path.createTempDirectory("android-hub").toFile()
        val node = ProcessBuilder("node", "--experimental-strip-types", "src/test/loopback.mjs", dir.path)
            .redirectError(ProcessBuilder.Redirect.INHERIT).start()
        val input = node.inputStream.bufferedReader()
        val output = node.outputStream.bufferedWriter()
        try {
            test { command ->
                output.write(command)
                output.newLine()
                output.flush()
                input.readLine() ?: error("Fixture stopped")
            }
        } finally {
            output.close()
            if (!node.waitFor(5, TimeUnit.SECONDS)) node.destroyForcibly().waitFor()
            dir.deleteRecursively()
        }
    }

    private fun pair(cmd: (String) -> String, url: String, hub: String, account: String): HubClient {
        val p = HubProfile(hub, account, account, url)
        return HubClient(HubState(p), http, "0.27.0") {}.apply {
            pair(cmd("pair $hub $account"))
            check(!state.blocked && supportsWorkspace)
        }
    }

    private fun HubClient.post(path: String, body: JsonObject, id: String = UUID.randomUUID().toString()) =
        http.request(state.profile, path, state.grant!!.token, body, id)

    private fun HubClient.create(vararg routes: BotRoute) {
        post("conversations", buildJsonObject {
            put("conversationId", room)
            put("kind", "group")
            put("title", "Test")
            putJsonArray("participants") {
                addJsonObject {
                    put("participantId", "tester"); put("kind", "human"); put("role", "owner"); put("displayName", "Tester")
                }
                routes.forEach { route ->
                    addJsonObject {
                        put("participantId", listOf(route.hub, route.provider, route.account, route.bot).joinToString("::"))
                        put("kind", "bot"); put("role", "bot"); put("displayName", "每日新闻推荐")
                        put("route", Json.encodeToJsonElement(route))
                    }
                }
            }
        })
        sync(room)
    }

    private fun HubClient.register(local: Boolean = false): BotRoute {
        val route = BotRoute(state.profile.hubId, if (local) "hermes" else "grok", state.profile.accountId, "daily")
        post("directory/bots", buildJsonObject {
            put("providerId", route.provider); put("botId", route.bot); put("displayName", "每日新闻推荐")
            put("locality", if (local) "desktop_local_node" else "cloud_bot")
            if (local) put("executionNodeId", "desktop")
            put("acceptsDelegation", true)
        })
        return route
    }

    private fun HubClient.texts() = state.history.getValue(room).getValue("messages").jsonArray.map { it.jsonObject.field("text") }

    @Test fun dualHubRestartRefreshAndHttpRevocation() = withServers { cmd ->
        val url = cmd("start a")
        val a = pair(cmd, url, "a", "same")
        val b = pair(cmd, cmd("start b"), "b", "same")
        a.create()
        b.create()
        val grant = a.state.grant!!
        val refreshed = HubClient(a.state.copy(grant = grant.copy(token = "stale")), http, "0.27.0") {}
        refreshed.sync(room)
        assertNotEquals(grant.token, refreshed.state.grant!!.token)
        assertEquals(grant.fingerprint, refreshed.state.grant!!.fingerprint)
        println("401 -> refresh -> replay, stable device fingerprint")
        refreshed.enqueue(room, "only A")
        cmd("stop a")
        assertThrows(IOException::class.java) { refreshed.sync(room) }
        b.enqueue(room, "only B")
        b.sync(room)
        assertEquals(listOf("only B"), b.texts())
        assertEquals(url, cmd("start a 9.0.0"))
        refreshed.sync(room)
        assertTrue(refreshed.state.blocked)
        val pending = refreshed.state.queue.single()
        cmd("stop a")
        assertEquals(url, cmd("start a"))
        http.http.connectionPool.evictAll() // Simulate a fresh transport after server restart.
        // Lost ACK: commit the same outbox item directly, then replay from Android.
        refreshed.post("conversations/room/messages", buildJsonObject { put("text", pending.text) }, pending.id)
        refreshed.sync(room)
        assertTrue(refreshed.state.queue.isEmpty())
        assertEquals(listOf("only A"), refreshed.texts())
        refreshed.enqueue(room, "cancel")
        cmd("revoke a ${grant.deviceId}")
        assertThrows(Revoked::class.java) { refreshed.sync(room) }
        assertEquals(HubState(a.state.profile), refreshed.state)
        assertEquals(listOf("only B"), b.texts())
        println("A offline -> B isolated -> A blocked -> restart + duplicate ACK recovery -> HTTP revoke cleared A")
    }

    // The app cancels immediately on session.revoked. Observe the subsequent wire
    // close independently, without delaying local deletion to await that frame.
    private fun HubClient.verifyCloseCode(expected: Int, revoke: () -> Unit) {
        val ticket = post("ws/tickets", buildJsonObject { put("ttlMs", 15000) }).field("ticket")
        val request = Request.Builder().url(state.profile.endpointUrl.trimEnd('/') +
            "/api/hub/v1/ws?conversationId=$room").header("X-Hub-Ws-Ticket", ticket).build()
        val codes = LinkedBlockingQueue<Int>()
        val observer = http.http.newWebSocket(request, object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                if (Json.parseToJsonElement(text).jsonObject.field("type") == "subscribed") codes.offer(0)
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                codes.offer(code)
            }
        })
        try {
            assertEquals(0, codes.poll(5, TimeUnit.SECONDS))
            revoke()
            assertEquals(expected, codes.poll(5, TimeUnit.SECONDS))
            println("WS close $expected")
        } finally {
            observer.cancel()
        }
    }

    @Test fun readingChoiceSurvivesReloadUntilRevoked() = withServers { cmd ->
        val a = pair(cmd, cmd("start a"), "a", "work")
        a.create()
        a.enqueue(room, "长".repeat(4000))
        a.sync(room)
        val id = a.state.history.getValue(room).getValue("messages").jsonArray.single().jsonObject.field("messageId")
        var saved = ""
        val reader = HubClient(a.state, http, "0.27.0") { saved = Json.encodeToString(it) }
        reader.setExpanded(room, id, false)
        val restored = HubClient(Json.decodeFromString<HubState>(saved), http, "0.27.0") { saved = Json.encodeToString(it) }
        restored.sync(room)
        assertEquals(false, restored.state.expanded[room]?.get(id))
        restored.setExpanded(room, id, true)
        assertEquals(true, restored.state.expanded[room]?.get(id))
        cmd("revoke a ${a.state.grant!!.deviceId}")
        val expired = restored.state.copy(grant = restored.state.grant!!.copy(expires = 0))
        var refreshCode = 0
        val observed = HttpsHub(http.http.newBuilder().addInterceptor { chain ->
            chain.proceed(chain.request()).also {
                if (it.request.url.encodedPath.endsWith("/sessions/refresh")) refreshCode = it.code
            }
        }.build())
        val revoked = HubClient(expired, observed, "0.27.0") { saved = Json.encodeToString(it) }
        assertThrows(Revoked::class.java) { revoked.sync(room) }
        assertEquals(401, refreshCode)
        assertEquals(HubState(expired.profile), Json.decodeFromString<HubState>(saved))
        println("Reading preference restored, revoked refresh HTTP 401 cleared persisted state")
    }

    @Test fun liveResumeAndRevoke() = withServers { cmd ->
        val a = pair(cmd, cmd("start a"), "a", "one")
        a.create()
        a.listen(room, events::offer).use {
            await(StreamSignal.PONG)
            a.post("conversations/room/messages", buildJsonObject { put("text", "live") })
            await(StreamSignal.EVENT)
            a.sync(room)
        }
        a.post("conversations/room/messages", buildJsonObject { put("text", "missed") })
        events.clear()
        a.listen(room, events::offer).use {
            await(StreamSignal.EVENT)
            a.sync(room)
            assertEquals(listOf("live", "missed"), a.texts())
            a.enqueue(room, "cancel")
            a.verifyCloseCode(4401) { cmd("revoke a ${a.state.grant!!.deviceId}") }
            await(StreamSignal.DEVICE_REVOKED)
            assertEquals(HubState(a.state.profile), a.state)
        }
    }

    @Test fun workspaceAndMembership() = withServers { cmd ->
        val url = cmd("start a")
        val one = pair(cmd, url, "a", "work")
        val two = pair(cmd, url, "a", "home")
        val peers = listOf(one, two)
        val first = one.register()
        val second = two.register()
        peers.forEach { check(it.setWorkspace("shared")) }
        one.create(first, second)
        two.createOtherRoom()
        val old = one.contacts(peers).single()
        for (sender in peers) {
            val target = sender.contacts(peers).single()
            assertEquals(if (sender === one) second else first, target.grant.target)
            for (action in listOf(ContactAction.MESSAGE, ContactAction.GROUP, ContactAction.DELEGATE)) {
                val value = if (action == ContactAction.GROUP) (if (sender === one) room else "other") else "question"
                sender.dispatch(peers, target, action, value, UUID.randomUUID().toString())
                println("${sender.state.profile.accountId} $action verified")
            }
        }
        two.sync("other")
        two.sync(room)
        val device = two.state.grant!!.deviceId
        two.listen(room, events::offer).use {
            await(StreamSignal.PONG)
            two.enqueue(room, "cancel")
            two.verifyCloseCode(4403) { two.setWorkspace(null) }
            await(StreamSignal.MEMBERSHIP_REVOKED)
            assertFalse(room in two.state.history)
            assertTrue("other" in two.state.history)
            assertTrue(two.state.queue.isEmpty())
            assertTrue(one.contacts(peers).isEmpty())
            assertEquals(device, two.state.grant!!.deviceId)
        }
        two.setWorkspace("shared")
        val denied = assertThrows(HubRejected::class.java) {
            one.post("workspace/actions", old.command(ContactAction.MESSAGE, "old"))
        }
        assertEquals(403, denied.status)
        println("403 stale grant rejected after rejoin")
    }

    private fun HubClient.createOtherRoom() {
        post("conversations", buildJsonObject {
            put("conversationId", "other"); put("kind", "group"); put("title", "Other")
            putJsonArray("participants") {
                addJsonObject {
                    put("participantId", "tester"); put("kind", "human"); put("role", "owner"); put("displayName", "Tester")
                }
            }
        })
    }

    @Test fun localNodeAndCloud() = withServers { cmd ->
        val a = pair(cmd, cmd("start a"), "a", "work")
        val cloud = a.register()
        val local = a.register(true)
        a.create(cloud, local)
        a.post("nodes/status", buildJsonObject {
            put("nodeId", "desktop"); put("displayName", "Desktop"); put("platform", "mac"); put("status", "offline")
        })
        a.refreshBots()
        fun route(bot: BotRoute) = a.post("conversations/room/dispatch", buildJsonObject {
            put("targetRoutes", Json.encodeToJsonElement(listOf(bot))); put("text", "test")
        })
        assertTrue(assertThrows(NodeOffline::class.java) { route(local) }.queueable)
        assertEquals("routed_cloud", route(cloud)["receipts"]!!.jsonArray.first().jsonObject.field("deliveryStatus"))
        a.enqueue(room, "mixed", listOf(cloud, local))
        a.sync(room)
        assertTrue(a.nodeNotice!!.contains("云端"))
        assertTrue(a.state.queue.isEmpty())
        println("503 queueable + routed_cloud + mixed receipt without replay")
    }

    @Test fun directDmStreamingCancelOfflineQueueAndRevocation() = withServers { cmd ->
        val url = cmd("start a")
        val owner = pair(cmd, url, "a", "work")
        val stranger = pair(cmd, url, "a", "other")

        val cloudRoute = BotRoute("a", "gemini", "work", "gem-cloud")
        val localGrokRoute = BotRoute("a", "grok", "work", "grok-mac")
        val localDotRoute = BotRoute("a", "dot", "work", "dot-mac")
        owner.post("directory/bots", buildJsonObject {
            put("providerId", cloudRoute.provider); put("botId", cloudRoute.bot)
            put("displayName", "Gemini Cloud"); put("locality", "cloud_bot")
        })
        owner.post("directory/bots", buildJsonObject {
            put("providerId", localGrokRoute.provider); put("botId", localGrokRoute.bot)
            put("displayName", "Grok Mac"); put("locality", "desktop_local_node")
            put("executionNodeId", "mac-1"); put("acceptsDelegation", false)
            put("visibilityScope", "owner_only"); put("mainSessionDirectDmAuthorized", true)
            put("mainSessionAuthVersion", 1)
        })
        owner.post("directory/bots", buildJsonObject {
            put("providerId", localDotRoute.provider); put("botId", localDotRoute.bot)
            put("displayName", "Dot Calpico"); put("locality", "desktop_local_node")
            put("executionNodeId", "mac-1"); put("acceptsDelegation", false)
        })
        owner.post("nodes/status", buildJsonObject {
            put("nodeId", "mac-1"); put("displayName", "MacBook"); put("platform", "mac"); put("status", "online")
        })
        owner.refreshBots()

        // 1. Catalog-only dot is blocked honestly without opening any DM; cross-account owner_only denied 403.
        assertThrows(DirectDmUnsupported::class.java) { owner.openDirectDm(localDotRoute) }
        val crossDenied = assertThrows(HubRejected::class.java) { stranger.openDirectDm(localGrokRoute) }
        assertEquals(403, crossDenied.status)
        assertEquals("ISOLATED_ACCOUNT_DENIED", crossDenied.errorCode)
        assertFalse(crossDenied is HubAuthRejected)
        val crossDeniedUi = describeHubFailure(crossDenied)
        assertEquals(tr("跨账号访问已拒绝：该 Bot 仅限所属账号本人使用。"), crossDeniedUi)
        assertFalse(crossDeniedUi.contains("::"))
        assertFalse(crossDeniedUi.contains("work"))

        // 2. Idempotent POST /conversations/direct for cloud & online local bot updates botList.chats.
        val cloudDm1 = owner.openDirectDm(cloudRoute, title = "Gemini Cloud")
        val cloudDm2 = owner.openDirectDm(cloudRoute, title = "Gemini Cloud")
        assertTrue(cloudDm1.created && cloudDm2.deduplicated)
        assertEquals(cloudDm1.conversationId, cloudDm2.conversationId)
        assertEquals(cloudDm1.conversationId, owner.state.botList!!.chats[cloudRoute.key]?.room)

        val grokDm1 = owner.openDirectDm(localGrokRoute, title = "Grok Mac")
        val grokDm2 = owner.openDirectDm(localGrokRoute, title = "Grok Mac")
        assertTrue(grokDm1.created && grokDm2.deduplicated)
        assertEquals(grokDm1.conversationId, grokDm2.conversationId)
        assertEquals("remote_isolated_relay", grokDm1.directDmCapability)
        assertEquals(grokDm1.conversationId, owner.state.botList!!.chats[localGrokRoute.key]?.room)

        // 3. Streaming group_relay.job_updated (progressPreview -> completed) + real reply sync + mid-flight cancel.
        val dmId = grokDm1.conversationId
        owner.sync(dmId)
        owner.listen(dmId, events::offer).use {
            await(StreamSignal.PONG)
            owner.enqueue(dmId, "hello grok")
            owner.sync(dmId)
            val job1 = owner.relayJobs(dmId).single()
            assertEquals("queued", job1.state)

            cmd("relay a $dmId,${job1.jobId},running,正在整理答案...")
            await(StreamSignal.RELAY_PROGRESS)
            assertEquals("正在整理答案...", owner.relayJobs(dmId).single().progressPreview)

            cmd("relay a $dmId,${job1.jobId},completed,真实回复内容")
            await(StreamSignal.EVENT)
            owner.sync(dmId)
            assertEquals(listOf("hello grok", "真实回复内容"),
                owner.state.messages(dmId).map { it.field("text") })
            assertEquals("completed", owner.relayJobs(dmId).single().state)
            assertNull(owner.relayJobs(dmId).single().progressPreview)

            // Mid-flight cancelRelayJob
            owner.enqueue(dmId, "cancel me")
            owner.sync(dmId)
            val job2 = owner.relayJobs(dmId).first { it.isActive }
            cmd("relay a $dmId,${job2.jobId},running,半截输出...")
            await(StreamSignal.RELAY_PROGRESS)
            val cancelled = owner.cancelRelayJob(dmId, job2.jobId)
            assertEquals("cancelled", cancelled.state)
            assertEquals("local_wait_aborted", cancelled.cancellationOutcome)
        }

        // 4. Offline node triggers explicit fail_closed prompt, then opt-in queue_cancellable + cancel.
        owner.post("nodes/status", buildJsonObject {
            put("nodeId", "mac-1"); put("displayName", "MacBook"); put("platform", "mac"); put("status", "offline")
        })
        owner.enqueue(dmId, "offline turn")
        owner.sync(dmId)
        assertNotNull(owner.offlineQueuePrompt(dmId))

        owner.enqueue(
            room = dmId,
            text = "offline turn",
            offlineQueuePolicy = OFFLINE_QUEUE_CANCELLABLE,
            offlineQueueTtlMs = DEFAULT_OFFLINE_QUEUE_TTL_MS
        )
        owner.sync(dmId)
        assertNull(owner.offlineQueuePrompt(dmId))
        val queuedOffline = owner.refreshRelayJobs(dmId).first { it.state == "queued_offline" }
        assertTrue(queuedOffline.isCancellable)
        val cancelledOffline = owner.cancelRelayJob(dmId, queuedOffline.jobId)
        assertEquals("cancelled", cancelledOffline.state)
        assertEquals("queued_cancelled", cancelledOffline.cancellationOutcome)

        // 5. Device revocation still wipes grant, botList, and relay jobs cleanly.
        events.clear()
        owner.listen(dmId, events::offer).use {
            await(StreamSignal.PONG)
            cmd("revoke a ${owner.state.grant!!.deviceId}")
            await(StreamSignal.DEVICE_REVOKED)
        }
        assertNull(owner.state.grant)
        assertNull(owner.state.botList)
        assertTrue(owner.relayJobs(dmId).isEmpty())
    }

    @Test fun botRenameGroupCrudReorderConflictAndLiveConfigSync() = withServers { cmd ->
        events.clear()
        val url = cmd("start a")
        val owner = pair(cmd, url, "a", "work")
        val stranger = pair(cmd, url, "a", "other")

        val ownRoute = BotRoute("a", "grok", "work", "grok-1")
        val strangerRoute = BotRoute("a", "grok", "other", "grok-other")
        owner.post("directory/bots", buildJsonObject {
            put("providerId", ownRoute.provider)
            put("botId", ownRoute.bot)
            put("displayName", "Grok Original")
            put("locality", "desktop_local_node")
            put("executionNodeId", "mac-1")
            put("visibilityScope", "shared_workspace")
        })
        stranger.post("directory/bots", buildJsonObject {
            put("providerId", strangerRoute.provider)
            put("botId", strangerRoute.bot)
            put("displayName", "Other Bot")
            put("locality", "cloud_bot")
        })

        // 1. Create two groups (verifying creationKey idempotency) + live WS config.changed push.
        owner.refreshBots()
        owner.listen(null, events::offer).use {
            await(StreamSignal.PONG)
            val key1 = "ck_work_${UUID.randomUUID().toString().replace("-", "")}"
            val g1a = owner.createBotGroup("工作组", key1)
            val g1b = owner.createBotGroup("工作组", key1)
            assertEquals(g1a.id, g1b.id)
            assertEquals("工作组", g1a.name)
            assertNotNull(g1a.configVersion)
            await(StreamSignal.CONFIG_CHANGED)

            // Deleting the last remaining group fails cleanly with 409 LAST_BOT_GROUP (and carries anti-replay headers).
            val lastErr = assertThrows(HubRejected::class.java) { owner.deleteBotGroup(g1a.id) }
            assertEquals(409, lastErr.status)
            assertEquals("LAST_BOT_GROUP", lastErr.errorCode)
            assertEquals(tr("至少保留一个分组，无法删除最后一个分组。"), describeHubFailure(lastErr))

            val key2 = "ck_life_${UUID.randomUUID().toString().replace("-", "")}"
            val g2 = owner.createBotGroup("生活组", key2)
            assertNotEquals(g1a.id, g2.id)
            await(StreamSignal.CONFIG_CHANGED)

            // 2. Rename own Bot + move to g2 (PATCH with X-Hub-Capabilities & expectedConfigVersion).
            owner.refreshBots()
            val initialBot = owner.state.botList!!.bots.single { it.route == ownRoute }
            val staleVersion = initialBot.configVersion!!
            val renamed = owner.renameBot(ownRoute, "Grok 助手", staleVersion)
            assertEquals("Grok 助手", renamed.name)
            assertTrue(renamed.configVersion!! > staleVersion)
            await(StreamSignal.CONFIG_CHANGED)

            // Stale expectedConfigVersion triggers 409 CONFIG_VERSION_CONFLICT + automatic refresh without loop.
            val conflict = assertThrows(HubConfigConflictException::class.java) {
                owner.renameBot(ownRoute, "Stale Name", staleVersion)
            }
            assertEquals(409, conflict.status)
            assertEquals("CONFIG_VERSION_CONFLICT", conflict.errorCode)
            assertEquals("Grok 助手", conflict.latestValue)
            assertEquals("Grok 助手", owner.state.botList!!.bots.single { it.route == ownRoute }.name)

            val moved = owner.moveBotToGroup(ownRoute, g2.id, renamed.configVersion)
            assertEquals(g2.id, moved.groupId)
            await(StreamSignal.CONFIG_CHANGED)

            // Cross-account write is rejected fail-closed with 403 (both client-side and wire-level).
            val crossErr = assertThrows(HubRejected::class.java) {
                stranger.renameBot(ownRoute, "Hijacked")
            }
            assertEquals(403, crossErr.status)
            assertFalse(describeHubFailure(crossErr).contains("::"))
            val wireCrossErr = assertThrows(HubRejected::class.java) {
                http.requestWithMethod(
                    stranger.state.profile,
                    "PATCH",
                    "directory/bots/${ownRoute.wireKey}",
                    stranger.state.grant!!.token,
                    buildJsonObject { put("displayName", "Hijacked"); put("userEdit", true) },
                    UUID.randomUUID().toString(),
                    System.currentTimeMillis()
                )
            }
            assertEquals(403, wireCrossErr.status)
            assertFalse(describeHubFailure(wireCrossErr).contains("::"))

            // 3. Group rename + 409 conflict + reorder (PUT /bot-groups/reorder).
            val g2Stale = g2.configVersion!!
            val g2Renamed = owner.renameBotGroup(g2.id, "个人生活", g2Stale)
            assertEquals("个人生活", g2Renamed.name)
            val grpConflict = assertThrows(HubConfigConflictException::class.java) {
                owner.renameBotGroup(g2.id, "冲突名", g2Stale)
            }
            assertEquals(409, grpConflict.status)
            assertEquals("个人生活", grpConflict.latestValue)

            val reordered = owner.reorderBotGroups(listOf(g2.id to 0, g1a.id to 1))
            assertEquals(listOf(g2.id, g1a.id), reordered.map { it.id })
            assertEquals(listOf(g2.id, g1a.id), owner.state.botList!!.groups.map { it.id })

            // 4. Delete g2: bodyless DELETE succeeds with anti-replay headers, moves bot to g1a,
            // aligns moved bot configVersion before WS arrives (no spurious 409 on immediate rename),
            // and replaying creationKey returns 410 BOT_GROUP_DELETED tombstone.
            val deletion = owner.deleteBotGroup(g2.id)
            assertTrue(deletion.deleted)
            assertEquals(g1a.id, deletion.movedToGroupId)
            assertTrue(ownRoute.wireKey in deletion.movedBotRouteKeys)
            assertEquals(listOf(g1a.id), owner.state.botList!!.groups.map { it.id })
            val movedOwn = owner.state.botList!!.bots.single { it.route == ownRoute }
            assertEquals(g1a.id, movedOwn.groupId)

            val renamedAfterDelete = owner.renameBot(ownRoute, "Grok 删组后立即可改", movedOwn.configVersion)
            assertEquals("Grok 删组后立即可改", renamedAfterDelete.name)

            // 5. Moving an ungrouped Bot (groupId omitted on wire) to an already-deleted group
            // returns HTTP 200 with omitted groupId; client keeps null, refreshes groups, and reports server state.
            val ungroupedRoute = BotRoute("a", "gemini", "work", "gemini-ungrouped")
            owner.post("directory/bots", buildJsonObject {
                put("providerId", ungroupedRoute.provider)
                put("botId", ungroupedRoute.bot)
                put("displayName", "Ungrouped Gemini")
                put("locality", "cloud_bot")
            })
            val g3 = owner.createBotGroup("临时分组", "ck_tmp_${UUID.randomUUID().toString().replace("-", "")}")
            owner.refreshBots()
            assertNull(owner.state.botList!!.bots.single { it.route == ungroupedRoute }.groupId)
            assertTrue(owner.state.botList!!.groups.any { it.id == g3.id })

            // Delete g3 directly on server while owner's cached botList still displays g3.
            http.requestWithMethod(
                owner.state.profile,
                "DELETE",
                "bot-groups/${g3.id}",
                owner.state.grant!!.token,
                null,
                UUID.randomUUID().toString(),
                System.currentTimeMillis()
            )
            val ungroupedBot = owner.state.botList!!.bots.single { it.route == ungroupedRoute }
            val movedUngrouped = owner.moveBotToGroup(ungroupedRoute, g3.id, ungroupedBot.configVersion)
            assertNull(movedUngrouped.groupId)
            assertNull(owner.state.botList!!.bots.single { it.route == ungroupedRoute }.groupId)
            assertFalse(owner.state.botList!!.groups.any { it.id == g3.id })
            assertEquals(
                tr("目标分组已不存在，已按服务器最新分组更新。"),
                moveBotGroupFeedback(g3.id, movedUngrouped.groupId)
            )

            val tombstone = assertThrows(HubRejected::class.java) {
                owner.createBotGroup("复活生活组", key2)
            }
            assertEquals(410, tombstone.status)
            assertEquals("BOT_GROUP_DELETED", tombstone.errorCode)
            assertEquals(tr("该分组已被删除，请刷新分组列表。"), describeHubFailure(tombstone))
        }
    }

    @Test fun botPinBidirectionalSyncManualBridgeDotAndCrossAccountIsolation() = withServers { cmd ->
        events.clear()
        val url = cmd("start a")
        val owner = pair(cmd, url, "a", "work")
        val stranger = pair(cmd, url, "a", "other")

        val grokRoute = BotRoute("a", "grok", "work", "grok-pin")
        val dotRoute = BotRoute("a", "dot", "work", "dot-pin")
        owner.post("directory/bots", buildJsonObject {
            put("providerId", grokRoute.provider)
            put("botId", grokRoute.bot)
            put("displayName", "Grok Pin")
            put("locality", "desktop_local_node")
            put("executionNodeId", "mac-1")
        })
        owner.post("directory/bots", buildJsonObject {
            put("providerId", dotRoute.provider)
            put("botId", dotRoute.bot)
            put("displayName", "Dot Pin")
            put("locality", "desktop_local_node")
            put("executionNodeId", "mac-1")
        })
        owner.refreshBots()
        stranger.refreshBots()

        owner.listen(null, events::offer).use {
            await(StreamSignal.PONG)

            // 1. Unpin without canonical DM is a strict no-op (creates zero DM on wire).
            val noOp = owner.setBotPinned(grokRoute, false)
            assertTrue(noOp.noOp)
            assertNull(noOp.conversationId)
            assertTrue(owner.state.botList!!.chats.isEmpty())

            // 2. Pin Grok without DM creates canonical DM (without title) and pins via /pin, emitting CONFIG_CHANGED.
            val grokPin = owner.setBotPinned(grokRoute, true)
            assertFalse(grokPin.noOp)
            assertTrue(grokPin.pinned)
            assertNotNull(grokPin.conversationId)
            await(StreamSignal.CONFIG_CHANGED)
            assertEquals(listOf("Grok Pin"), hubHome(owner.state, emptyList())!!.pinned.map { it.hub!!.name })

            // 3. Pin Dot (catalog_only_manual_bridge) succeeds without DirectDmUnsupported and keeps MANUAL_BRIDGE target.
            val dotPin = owner.setBotPinned(dotRoute, true)
            assertTrue(dotPin.pinned)
            assertNotNull(dotPin.conversationId)
            await(StreamSignal.CONFIG_CHANGED)
            val homeAfterDotPin = hubHome(owner.state, emptyList())!!
            assertEquals(setOf("Grok Pin", "Dot Pin"), homeAfterDotPin.pinned.map { it.hub!!.name }.toSet())
            val dotRow = homeAfterDotPin.pinned.single { it.hub!!.route == dotRoute }
            assertEquals(DirectDmStatus.MANUAL_BRIDGE, dotRow.hub!!.directDmStatus())
            assertEquals(HomeTarget.MANUAL_BRIDGE, dotRow.target(canSend = false))

            // 4. Unpin Grok flips pinned true -> false across both local cache and server refresh.
            val grokUnpin = owner.setBotPinned(grokRoute, false)
            assertFalse(grokUnpin.pinned)
            await(StreamSignal.CONFIG_CHANGED)
            owner.refreshBots()
            val afterUnpin = hubHome(owner.state, emptyList())!!
            assertEquals(listOf("Dot Pin"), afterUnpin.pinned.map { it.hub!!.name })
            assertEquals(listOf("Grok Pin"), afterUnpin.groups.flatMap { it.bots }.map { it.hub!!.name })

            // 5. Cross-account isolation: stranger cannot pin owner's isolated Bot and sees zero pinned Bots.
            val crossErr = assertThrows(HubRejected::class.java) { stranger.setBotPinned(grokRoute, true) }
            assertEquals(403, crossErr.status)
            assertEquals("ISOLATED_ACCOUNT_DENIED", crossErr.errorCode)
            assertTrue(hubHome(stranger.state, emptyList())!!.pinned.isEmpty())
        }
    }

    @Test fun mainSessionDirectDmRevokeOnlyAndVersionMonotonicityLoopback() = withServers { cmd ->
        events.clear()
        val url = cmd("start a")
        val owner = pair(cmd, url, "a", "work")
        val stranger = pair(cmd, url, "a", "other")

        val grokUnauth = BotRoute("a", "grok", "work", "grok-unauth")
        val grokAuth = BotRoute("a", "grok", "work", "grok-auth")
        owner.post("directory/bots", buildJsonObject {
            put("providerId", grokUnauth.provider); put("botId", grokUnauth.bot)
            put("displayName", "Grok Unauth"); put("locality", "desktop_local_node")
            put("executionNodeId", "mac-1"); put("visibilityScope", "owner_only")
            put("mainSessionDirectDmAuthorized", false); put("mainSessionAuthVersion", 0)
            put("isolatedFreshSessionSupported", false)
        })
        owner.post("directory/bots", buildJsonObject {
            put("providerId", grokAuth.provider); put("botId", grokAuth.bot)
            put("displayName", "Grok Auth"); put("locality", "desktop_local_node")
            put("executionNodeId", "mac-1"); put("visibilityScope", "owner_only")
            put("mainSessionDirectDmAuthorized", true); put("mainSessionAuthVersion", 2)
            put("isolatedFreshSessionSupported", false)
        })
        owner.post("nodes/status", buildJsonObject {
            put("nodeId", "mac-1"); put("displayName", "MacBook"); put("platform", "mac"); put("status", "online")
        })
        owner.refreshBots()

        val byKey = owner.state.botList!!.bots.associateBy { it.route.key }
        val unauthBot = byKey.getValue(grokUnauth.key)
        val authBot = byKey.getValue(grokAuth.key)
        assertEquals(DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED, unauthBot.directDmStatus())
        assertFalse(unauthBot.available)
        assertFalse(canRevokeMainSessionAuth(owner.state, unauthBot))
        assertThrows(MainSessionAuthRequired::class.java) { owner.openDirectDm(grokUnauth) }

        assertEquals(DirectDmStatus.READY, authBot.directDmStatus())
        assertEquals(RelaySessionKind.MAIN, authBot.resolvedSessionKind())
        assertTrue(canRevokeMainSessionAuth(owner.state, authBot))

        // Mobile/Android wire PATCH with mainSessionDirectDmAuthorized=true is rejected 403 fail-closed.
        val enableAttempt = assertThrows(HubRejected::class.java) {
            http.requestWithMethod(
                owner.state.profile,
                "PATCH",
                "directory/bots/${grokUnauth.wireKey}",
                owner.state.grant!!.token,
                buildJsonObject { put("mainSessionDirectDmAuthorized", true) },
                UUID.randomUUID().toString(),
                System.currentTimeMillis()
            )
        }
        assertEquals(403, enableAttempt.status)
        assertEquals("MAIN_SESSION_NOT_AUTHORIZED", enableAttempt.errorCode)

        // Open canonical DM for authorized Grok, then revoke from Android -> broadcasts bot.updated and blocks future sends.
        val dm = owner.openDirectDm(grokAuth)
        owner.listen(null, events::offer).use {
            await(StreamSignal.PONG)
            val revoked = owner.revokeMainSessionDirectDmAuth(grokAuth)
            assertEquals(DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED, revoked.directDmStatus())
            assertEquals(false, revoked.mainSessionDirectDmAuthorized)
            assertEquals(3L, revoked.mainSessionAuthVersion)
            await(StreamSignal.CONFIG_CHANGED)
        }
        owner.refreshBots()
        val afterRefresh = owner.state.botList!!.bots.single { it.route == grokAuth }
        assertEquals(DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED, afterRefresh.directDmStatus())
        assertEquals(3L, afterRefresh.mainSessionAuthVersion)
        assertThrows(MainSessionAuthRequired::class.java) { owner.enqueue(dm.conversationId, "blocked after revoke") }

        // Cross-account stranger cannot revoke owner's bot.
        val crossRevoke = assertThrows(HubRejected::class.java) { stranger.revokeMainSessionDirectDmAuth(grokAuth) }
        assertEquals(403, crossRevoke.status)
    }
}
