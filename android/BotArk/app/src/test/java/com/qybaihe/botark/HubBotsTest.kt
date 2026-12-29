package com.qybaihe.botark

import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.SyncedBot
import com.qybaihe.botark.model.SyncedGroup
import com.qybaihe.botark.service.*
import com.qybaihe.botark.ui.components.BOT_SHAPES
import com.qybaihe.botark.ui.screens.HubHomeState
import com.qybaihe.botark.ui.screens.StreamSyncAction
import com.qybaihe.botark.ui.screens.consumeStreamSyncAction
import com.qybaihe.botark.ui.screens.describeBotCapabilityStatus
import com.qybaihe.botark.ui.screens.describeBotDeviceLabel
import com.qybaihe.botark.ui.screens.describeHubFailure
import com.qybaihe.botark.ui.screens.disambiguateHubTitle
import com.qybaihe.botark.ui.screens.followHubHome
import com.qybaihe.botark.ui.screens.homeSections
import com.qybaihe.botark.ui.screens.hubHomeVisibilityTransition
import com.qybaihe.botark.ui.screens.hubPanelOverviewState
import com.qybaihe.botark.ui.screens.initialHubHomeState
import com.qybaihe.botark.ui.screens.moveBotGroupFeedback
import com.qybaihe.botark.ui.screens.runNonFatalHubRefresh
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLException
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test

class HubBotsTest {
    private val paths = mutableListOf<String>()
    private val missing = mutableSetOf<String>()
    private val failing = mutableSetOf<String>()
    private var revoked = false
    private var mustChangePassword = false
    private var groups = listOf("g1" to "工作", "g2" to "生活")
    private val groupVersions = mutableMapOf("g1" to 1L, "g2" to 2L)
    private val groupCreationKeys = mutableMapOf<String, String>()
    private val deletedCreationKeys = mutableSetOf<String>()
    private val bots = mutableListOf<JsonObject>()
    private val chats = mutableListOf<JsonObject>()
    private val availabilityOverrides = mutableMapOf<String, JsonObject>()
    private val directConversations = mutableMapOf<String, String>()
    private val directBodies = mutableListOf<Pair<String?, JsonObject>>()
    private val sentMessageBodies = mutableListOf<JsonObject>()
    private val cancelledJobs = mutableListOf<Pair<String, String>>()
    private val methodCalls = mutableListOf<Triple<String, String, JsonObject?>>()
    private var configSeq = 10L
    private var messageReceiptOverride: ((JsonObject) -> JsonObject)? = null
    private var saved: HubState? = null

    private val port = object : HubPort {
        override fun request(profile: HubProfile, path: String, bearer: String?, body: JsonObject?, id: String?): JsonObject =
            requestWithMethod(profile, if (body == null) "GET" else "POST", path, bearer, body, id, 1000L)

        override fun requestWithMethod(
            profile: HubProfile,
            method: String,
            path: String,
            bearer: String?,
            body: JsonObject?,
            id: String?,
            timestamp: Long
        ): JsonObject {
            paths += path
            methodCalls += Triple(method, path, body)
            if (revoked) throw Revoked()
            if (mustChangePassword && path != "health") throw MustChangePassword()
            if (path in failing) throw IOException()
            if (path in missing) throw HubRejected(405)
            return buildJsonObject {
                put("ok", true)
                when {
                    path == "health" -> {
                        put("protocolVersion", PROTOCOL); put("hubId", "h"); put("minClientVersion", "0.1.0")
                        put("serverTimeMs", 1000)
                    }
                    path == "auth/logout" -> Unit
                    path == "conversations/previews" -> put("previews", JsonArray(chats))
                    path == "directory/bots/availability" -> put("bots", JsonArray(bots.map { bot ->
                        val routeObj = bot.getValue("route").jsonObject
                        val key = BotRoute(
                            routeObj.id("hubId"),
                            routeObj.id("providerId"),
                            routeObj.id("accountId"),
                            routeObj.id("botId")
                        ).key
                        buildJsonObject {
                            put("bot", bot)
                            put("availability", availabilityOverrides[key] ?: buildJsonObject {
                                put("isAvailable", bot.string("onlineStatus") == "online")
                                put("compactLabel", "电脑离线")
                            })
                        }
                    }))
                    path == "directory/bots" -> put("bots", JsonArray(bots))
                    method == "PATCH" && path.startsWith("directory/bots/") -> {
                        val routeKey = path.removePrefix("directory/bots/")
                        val idx = bots.indexOfFirst { it.getValue("route").jsonObject.botRoute().wireKey == routeKey }
                        if (idx < 0) throw HubRejected(404, "NOT_FOUND", "Bot not found: $routeKey")
                        val existing = bots[idx]
                        val ownerAcct = existing.getValue("route").jsonObject.id("accountId")
                        if (ownerAcct != profile.accountId) {
                            throw HubRejected(403, "FORBIDDEN", "Cannot edit foreign bot $routeKey")
                        }
                        val reqBody = requireNotNull(body)
                        val expectedCv = reqBody["expectedConfigVersion"]?.jsonPrimitive?.longOrNull
                        val currentCv = existing["configVersion"]?.jsonPrimitive?.longOrNull ?: 0L
                        if (expectedCv != null && currentCv > expectedCv) {
                            throw HubRejected(409, "CONFIG_VERSION_CONFLICT", "Stale configVersion for $routeKey")
                        }
                        configSeq++
                        val nextMap = existing.toMutableMap()
                        reqBody.string("displayName")?.let { nextMap["displayName"] = JsonPrimitive(it) }
                        if ("groupId" in reqBody) {
                            val reqGroup = reqBody.string("groupId")
                            if (reqGroup == null) {
                                nextMap.remove("groupId")
                            } else if (groups.any { it.first == reqGroup }) {
                                nextMap["groupId"] = JsonPrimitive(reqGroup)
                            }
                            // Unknown/deleted group returns 200 keeping server's existing groupId.
                        }
                        nextMap["configVersion"] = JsonPrimitive(configSeq)
                        val updated = JsonObject(nextMap)
                        bots[idx] = updated
                        put("bot", updated)
                        put("configSeq", configSeq)
                        put("nameProtected", reqBody["userEdit"] == JsonPrimitive(true))
                    }
                    method == "GET" && path == "bot-groups" -> putJsonArray("groups") {
                        groups.forEachIndexed { idx, (gid, name) ->
                            addJsonObject {
                                put("groupId", gid)
                                put("name", name)
                                put("accountId", "u")
                                put("sortOrder", idx)
                                put("configVersion", groupVersions[gid] ?: 1L)
                            }
                        }
                    }
                    method == "POST" && path == "bot-groups" -> {
                        val reqBody = requireNotNull(body)
                        val name = reqBody.id("name")
                        val ck = reqBody.string("creationKey")
                        if (ck != null && ck in deletedCreationKeys) {
                            throw HubRejected(410, "BOT_GROUP_DELETED", "Group deleted for creationKey")
                        }
                        val existingId = ck?.let { groupCreationKeys[it] }
                        val existingPair = existingId?.let { gid -> groups.firstOrNull { it.first == gid } }
                        if (existingPair != null) {
                            putJsonObject("group") {
                                put("groupId", existingPair.first)
                                put("accountId", "u")
                                put("name", existingPair.second)
                                put("sortOrder", groups.indexOfFirst { it.first == existingPair.first })
                                put("configVersion", groupVersions[existingPair.first] ?: 1L)
                            }
                            put("created", false)
                        } else {
                            configSeq++
                            val gid = "bgrp_${groups.size + 1}"
                            groups = groups + (gid to name)
                            groupVersions[gid] = configSeq
                            if (ck != null) groupCreationKeys[ck] = gid
                            putJsonObject("group") {
                                put("groupId", gid)
                                put("accountId", "u")
                                put("name", name)
                                put("sortOrder", groups.lastIndex)
                                put("configVersion", configSeq)
                            }
                            put("created", true)
                            put("configSeq", configSeq)
                        }
                    }
                    method == "PUT" && path == "bot-groups/reorder" -> {
                        val reqBody = requireNotNull(body)
                        val orderList = reqBody.getValue("orders").jsonArray.map {
                            it.jsonObject.id("groupId") to it.jsonObject.getValue("sortOrder").jsonPrimitive.int
                        }
                        val byId = groups.toMap()
                        configSeq++
                        groups = orderList.sortedBy { it.second }.map { (gid, _) ->
                            groupVersions[gid] = configSeq
                            gid to byId.getValue(gid)
                        }
                        putJsonArray("groups") {
                            groups.forEachIndexed { idx, (gid, name) ->
                                addJsonObject {
                                    put("groupId", gid)
                                    put("accountId", "u")
                                    put("name", name)
                                    put("sortOrder", idx)
                                    put("configVersion", groupVersions[gid] ?: configSeq)
                                }
                            }
                        }
                        put("configSeq", configSeq)
                    }
                    method == "PATCH" && path.startsWith("bot-groups/") -> {
                        val gid = path.removePrefix("bot-groups/")
                        val idx = groups.indexOfFirst { it.first == gid }
                        if (idx < 0) throw HubRejected(404, "NOT_FOUND", "Group not found")
                        val reqBody = requireNotNull(body)
                        val expectedCv = reqBody["expectedConfigVersion"]?.jsonPrimitive?.longOrNull
                        val currentCv = groupVersions[gid] ?: 1L
                        if (expectedCv != null && currentCv > expectedCv) {
                            throw HubRejected(409, "CONFIG_VERSION_CONFLICT", "Stale group version")
                        }
                        val nextName = reqBody.id("name")
                        configSeq++
                        groups = groups.map { if (it.first == gid) gid to nextName else it }
                        groupVersions[gid] = configSeq
                        putJsonObject("group") {
                            put("groupId", gid)
                            put("accountId", "u")
                            put("name", nextName)
                            put("sortOrder", idx)
                            put("configVersion", configSeq)
                        }
                        put("configSeq", configSeq)
                    }
                    method == "DELETE" && path.startsWith("bot-groups/") -> {
                        val gid = path.removePrefix("bot-groups/")
                        if (groups.none { it.first == gid }) throw HubRejected(404, "NOT_FOUND", "Group not found")
                        val remaining = groups.filterNot { it.first == gid }
                        if (remaining.isEmpty()) throw HubRejected(409, "LAST_BOT_GROUP", "Last group")
                        val fallbackId = remaining.first().first
                        groups = remaining
                        groupCreationKeys.entries.filter { it.value == gid }.forEach { deletedCreationKeys += it.key }
                        val movedKeys = mutableListOf<String>()
                        for (i in bots.indices) {
                            if (bots[i].string("groupId") == gid) {
                                configSeq++
                                val nextMap = bots[i].toMutableMap()
                                nextMap["groupId"] = JsonPrimitive(fallbackId)
                                nextMap["configVersion"] = JsonPrimitive(configSeq)
                                bots[i] = JsonObject(nextMap)
                                movedKeys += bots[i].getValue("route").jsonObject.botRoute().wireKey
                            }
                        }
                        configSeq++
                        put("deleted", true)
                        put("configSeq", configSeq)
                        put("movedToGroupId", fallbackId)
                        putJsonArray("movedBotRouteKeys") { movedKeys.forEach { add(it) } }
                    }
                    path == "conversations/direct" -> {
                        val reqBody = requireNotNull(body)
                        directBodies += id to reqBody
                        val routeKey = reqBody.id("targetRouteKey")
                        val targetRoute = reqBody.getValue("targetRoute").jsonObject
                        val existing = directConversations[routeKey]
                        val convId = existing ?: "dm_${directConversations.size + 1}".also {
                            directConversations[routeKey] = it
                        }
                        val created = existing == null
                        val conv = buildJsonObject {
                            put("conversationId", convId)
                            put("hubId", "h")
                            put("accountId", "u")
                            put("kind", "dm")
                            put("title", reqBody.string("title") ?: targetRoute.id("botId"))
                            put("primaryBotRoute", targetRoute)
                            put("pinned", false)
                            put("updatedAtMs", 1000L)
                        }
                        if (created) {
                            chats += chat(
                                convId,
                                targetRoute.botRoute(),
                                pinned = false,
                                at = 1000L
                            )
                        }
                        put("created", created)
                        put("deduplicated", !created)
                        put("conversation", conv)
                        put("data", conv)
                        put("directDmCapability", if (targetRoute.id("providerId") == "grok") "remote_isolated_relay" else "cloud_direct")
                    }
                    path.startsWith("conversations/") && path.endsWith("/messages") -> {
                        val reqBody = requireNotNull(body)
                        sentMessageBodies += reqBody
                        val roomId = path.removePrefix("conversations/").removeSuffix("/messages")
                        val extra = messageReceiptOverride?.invoke(reqBody)
                        put("data", buildJsonObject {
                            put("conversationId", roomId)
                            put("messageId", "msg_${sentMessageBodies.size}")
                            put("text", reqBody.field("text"))
                        })
                        extra?.forEach { (k, v) -> put(k, v) }
                    }
                    path.startsWith("conversations/") && path.endsWith("/snapshot") -> {
                        val roomId = path.removePrefix("conversations/").removeSuffix("/snapshot")
                        put("conversation", buildJsonObject {
                            put("conversationId", roomId)
                            put("accountId", "u")
                            put("kind", "dm")
                            put("hubId", "h")
                        })
                        put("resumeCursor", "cur_1")
                        putJsonArray("messages") {}
                    }
                    path.startsWith("conversations/") && path.endsWith("/relay-jobs") -> {
                        putJsonArray("jobs") {}
                    }
                    path.startsWith("conversations/") && path.contains("/relay-jobs/") && path.endsWith("/cancel") -> {
                        val trimmed = path.removePrefix("conversations/").removeSuffix("/cancel")
                        val roomId = trimmed.substringBefore("/relay-jobs/")
                        val jobId = trimmed.substringAfter("/relay-jobs/")
                        cancelledJobs += roomId to jobId
                        put("job", buildJsonObject {
                            put("jobId", jobId)
                            put("conversationId", roomId)
                            put("state", "cancelled")
                            put("cancellationOutcome", "queued_cancelled")
                            put("updatedAtMs", 2000L)
                        })
                    }
                    else -> error("$method $path")
                }
            }
        }
    }

    private fun route(bot: String, account: String = "u", provider: String = "grok", hub: String = "h") =
        BotRoute(hub, provider, account, bot)

    private fun bot(route: BotRoute, name: String, group: String? = null, node: String? = null,
        enabled: Boolean = true, online: Boolean = true, configVersion: Long = 1L) = buildJsonObject {
        put("route", Json.encodeToJsonElement(route)); put("displayName", name); put("enabled", enabled)
        put("onlineStatus", if (online) "online" else "offline")
        put("locality", if (node == null) "cloud" else "desktop_local_node")
        put("configVersion", configVersion)
        node?.let { put("executionNodeId", it) }
        group?.let { put("groupId", it) }
        putJsonObject("avatar") { put("kind", "preset"); put("value", "star"); put("color", "red") }
    }

    private fun chat(id: String, route: BotRoute, pinned: Boolean = false, at: Long = 1, kind: String = "dm") =
        buildJsonObject {
            put("conversationId", id); put("title", id); put("unreadCount", 0); put("kind", kind)
            put("primaryBotRoute", Json.encodeToJsonElement(route)); put("pinned", pinned); put("lastActivityAtMs", at)
        }

    private fun client(initial: HubState = HubState(HubProfile("h", "u", "User", "https://example.org"),
        Grant("d", "fp", "token", "refresh", 900_000))) = HubClient(initial, port, "0.27.0", { 1000L }) { saved = it }

    private fun local(id: String, account: String = "acc-1", name: String = "Grok", pinned: Boolean? = null,
        url: String? = null) = SyncedBot(id, PlatformId.GROK, name, activeAccountId = account, pinned = pinned,
        standaloneUrl = url)

    private fun HubClient.home(vararg local: SyncedBot) = hubHome(state, local.toList())!!
    private fun List<HomeBot>.names() = map { it.hub?.name ?: it.local!!.id }

    @Test fun desktopIdsMatchTheOnesTheMacRegisters() {
        // Values computed with opaqueId() from localNodeAccess.ts.
        assertEquals("desktop-c6aa6f56a010f573c6330888b0ad5164", desktopBotId("node-a", "acc-1", "bot-1"))
        assertEquals("desktop-d60a36f7e30b98bfc97a238df7998652", desktopBotId("node-a", "账号\"1", "bot-1"))
    }

    @Test fun usesHubGroupsPinsAndAvatars() {
        val a = route("a")
        bots += listOf(bot(a, "A", "g1"), bot(route("b"), "B", "g2"), bot(route("c"), "C", "gone"),
            bot(route("off"), "Off", enabled = false))
        chats += chat("room-a", a, pinned = true)
        val client = client()
        client.refreshBots()
        val home = client.home()
        assertEquals(listOf("A"), home.pinned.names())
        assertEquals(listOf("工作" to listOf("C"), "生活" to listOf("B")), home.groups.map { it.name to it.bots.names() })
        assertEquals("star" to "red", home.pinned.single().hub!!.run { shape to color })
        assertEquals(HomeTarget.HUB, home.pinned.single().target(false))
        assertEquals(HomeTarget.OPEN_DM, home.groups[0].bots.single().target(false))
    }

    @Test fun theSameBotAppearsOnceAndDesktopOnlyBotsStay() {
        val shared = route(desktopBotId("node-a", "acc-1", "bot-1"))
        bots += bot(shared, "Hub name", "g2", node = "node-a")
        chats += chat("room", shared)
        val client = client()
        client.refreshBots()
        val home = client.home(local("bot-1", name = "Old name", pinned = true), local("bot-2", name = "Hub name"),
            local("bot_and_grok_1"), local("web", url = "https://grok.com"))
        assertTrue(home.pinned.isEmpty())
        val row = home.groups.single().bots.single()
        assertEquals("Hub name" to "bot-1", row.hub!!.name to row.local!!.id)
        // Same name is not enough to be the same Bot.
        assertEquals(listOf("bot-2"), home.desktopOnly.names())
        assertEquals(listOf("bot_and_grok_1", "web"), home.phoneOnly.names())
        assertEquals(4, home.all.map { it.key }.toSet().size)
        assertEquals(HomeTarget.LOCAL, row.target(canSend = true))
        assertEquals(HomeTarget.ASK, row.target(canSend = false))
    }

    @Test fun anAmbiguousDesktopBotIsNotMerged() {
        for (node in listOf("node-a", "node-b"))
            bots += bot(route(desktopBotId(node, "acc-1", "bot-1")), node, node = node)
        val client = client()
        client.refreshBots()
        val home = client.home(local("bot-1"))
        assertEquals(listOf("bot-1"), home.desktopOnly.names())
        assertTrue(home.groups.flatMap { it.bots }.all { it.local == null })
    }

    @Test fun aFailedReadKeepsTheLastList() {
        bots += bot(route("a"), "A", "g1")
        val client = client()
        client.refreshBots()
        val before = client.state.botList
        bots.clear()
        for (path in listOf("directory/bots/availability", "bot-groups", "health")) {
            failing += path
            assertThrows(IOException::class.java) { client.refreshBots() }
            assertEquals(before, client.state.botList)
            failing.clear()
        }
        // It also survives a restart, even after previews were dropped for being too old.
        val restored = Json.decodeFromString<HubState>(Json.encodeToString(saved!!)).copy(previews = JsonArray(emptyList()))
        assertEquals(listOf("A"), client(restored).home().groups.single().bots.names())
    }

    @Test fun olderHubsShowOneListWithoutGroups() {
        missing += listOf("directory/bots/availability", "bot-groups")
        bots += listOf(bot(route("a"), "A", "g1"), bot(route("b"), "B", online = false))
        val client = client()
        client.refreshBots()
        val group = client.home().groups.single()
        assertNull(group.name)
        assertEquals(listOf(true, false), group.bots.map { it.hub!!.available })
    }

    @Test fun revokingTheDeviceClearsTheList() {
        bots += bot(route("a"), "A")
        val client = client()
        client.refreshBots()
        assertNotNull(hubHome(client.state, emptyList()))
        revoked = true
        assertThrows(Revoked::class.java) { client.refreshBots() }
        assertNull(saved!!.botList)
        assertNull(hubHome(client.state, emptyList()))
    }

    @Test fun rejectsAnotherHubAndHidesStrangersBots() {
        val peer = route("p", account = "peer")
        bots += listOf(bot(route("a"), "A"), bot(peer, "Peer", "g2"), bot(route("q", account = "peer"), "Stranger"))
        chats += chat("dm", peer)
        val client = client()
        client.refreshBots()
        // A peer's group ID means nothing in this account.
        assertEquals(listOf("A", "Peer"), client.home().groups.single().bots.names())
        val before = client.state.botList
        bots += bot(route("x", hub = "other"), "X")
        assertThrows(IllegalArgumentException::class.java) { client.refreshBots() }
        assertEquals(before, client.state.botList)
    }

    @Test fun picksThePinnedThenNewestPrivateChat() {
        val a = route("a")
        val profile = HubProfile("h", "u", "User", "https://example.org")
        val old = chat("old", a, at = 1)
        val new = chat("new", a, at = 9)
        val group = chat("group", a, at = 99, kind = "group")
        assertEquals("new", readChats(profile, JsonArray(listOf(new, old, group))).getValue(a.key).room)
        val pin = chat("pin", a, pinned = true, at = 0)
        assertEquals(HubChat("pin", true), readChats(profile, JsonArray(listOf(pin, new, old))).getValue(a.key))
    }

    @Test fun readsOnlyAndLeavesTheOutboxAlone() {
        bots += bot(route("a"), "A")
        val waiting = Pending("room", "text")
        val client = client(HubState(HubProfile("h", "u", "User", "https://example.org"),
            Grant("d", "fp", "token", "refresh", 900_000), queue = listOf(waiting)))
        client.refreshBots()
        assertEquals(listOf(waiting), client.state.queue)
        assertEquals(listOf("health", "conversations/previews", "directory/bots/availability", "bot-groups"), paths)
    }

    @Test fun everyBuiltInShapeHasAnOutline() {
        assertEquals(26, BOT_SHAPES.size)
        assertTrue(BOT_SHAPES.values.all { it.outline.startsWith("M") && it.outline.endsWith("Z") })
    }

    @Test fun singleRoomMembershipRevokedPrunesChatAndOrphanedPeerBot() {
        val own = route("a")
        val peer1 = route("p1", account = "peer")
        val peer2 = route("p2", account = "peer")
        bots += listOf(bot(own, "A"), bot(peer1, "Peer1"), bot(peer2, "Peer2"))
        chats += listOf(chat("room-a", own), chat("room-p1", peer1), chat("room-p2", peer2))
        val client = client()
        client.refreshBots()
        assertEquals(listOf("A", "Peer1", "Peer2"), client.state.botList!!.bots.map { it.name })

        client.handleStreamSignal("room-p1", StreamSignal.MEMBERSHIP_REVOKED)

        assertFalse(peer1.key in client.state.botList!!.chats)
        assertEquals(listOf("A", "Peer2"), client.state.botList!!.bots.map { it.name })
        assertEquals(listOf("A", "Peer2"), saved!!.botList!!.bots.map { it.name })
        assertFalse(peer1.key in saved!!.botList!!.chats)
        assertEquals(listOf("A", "Peer2"), client.home().all.names())
    }

    @Test fun refreshPreviewsEmptyDoesNotResurrectDeletedOrRevokedDmAndPrunesPeerBot() {
        val own = route("a")
        val peer = route("p", account = "peer")
        bots += listOf(bot(own, "A", "g1"), bot(peer, "Peer"))
        chats += listOf(chat("room-a", own, pinned = true), chat("room-p", peer))
        val client = client()
        client.refreshBots()
        assertEquals(listOf("A"), client.home().pinned.names())
        assertEquals(listOf("Peer"), client.home().groups.single().bots.names())

        // Delete/revoke every DM on the server, then run only refreshPreviews().
        chats.clear()
        client.refreshPreviews()

        assertTrue(client.state.previews.isEmpty())
        assertTrue(client.state.botList!!.chats.isEmpty())
        assertEquals(listOf("A"), client.state.botList!!.bots.map { it.name })
        assertTrue(saved!!.botList!!.chats.isEmpty())
        assertEquals(listOf("A"), saved!!.botList!!.bots.map { it.name })

        val home = client.home()
        assertTrue(home.pinned.isEmpty())
        val ownRow = home.groups.single().bots.single()
        assertEquals("A", ownRow.hub!!.name)
        assertNull(ownRow.chat)
        assertEquals(HomeTarget.OPEN_DM, ownRow.target(canSend = false))

        // Surviving a restart with empty previews must not resurrect deleted/revoked chats or peer Bots.
        val restored = Json.decodeFromString<HubState>(Json.encodeToString(saved!!))
        val restoredHome = client(restored).home()
        assertTrue(restoredHome.pinned.isEmpty())
        assertEquals(listOf("A"), restoredHome.all.names())
        assertNull(restoredHome.all.single().chat)
        assertEquals(HomeTarget.OPEN_DM, restoredHome.all.single().target(canSend = false))
    }

    @Test fun expiredPreviewsOnRestartKeepLastValidChats() {
        val own = route("a")
        bots += bot(own, "A", "g1")
        chats += chat("room-a", own, pinned = true)
        val client = client()
        client.refreshBots()

        // 24h startup expiry drops previews locally without calling refreshPreviews().
        val restored = Json.decodeFromString<HubState>(Json.encodeToString(saved!!))
            .copy(previews = JsonArray(emptyList()))
        val home = client(restored).home()
        assertEquals(listOf("A"), home.pinned.names())
        assertEquals(HubChat("room-a", true), home.pinned.single().chat)
        assertEquals(HomeTarget.HUB, home.pinned.single().target(canSend = false))
    }

    @Test fun directDmAvailableTakesPrecedenceOverIsAvailable() {
        val grokDirect = route("grok-direct", provider = "grok")
        val museDirect = route("muse-direct", provider = "meta-muse")
        val dotManual = route("dot-manual", provider = "dot")
        val legacyOnline = route("legacy-on", provider = "claude")
        val legacyOffline = route("legacy-off", provider = "gemini")
        bots += listOf(
            bot(grokDirect, "Grok", node = "node-a", online = true),
            bot(museDirect, "Muse", node = "node-a", online = true),
            bot(dotManual, "Dot", node = "node-a", online = true),
            bot(legacyOnline, "LegacyOn", online = true),
            bot(legacyOffline, "LegacyOff", online = false)
        )
        availabilityOverrides[grokDirect.key] = buildJsonObject {
            put("directDmAvailable", true)
            put("isAvailable", false)
            put("compactLabel", "仅直聊")
        }
        availabilityOverrides[museDirect.key] = buildJsonObject {
            put("directDmAvailable", true)
            put("isAvailable", false)
            put("compactLabel", "仅直聊")
        }
        availabilityOverrides[dotManual.key] = buildJsonObject {
            put("directDmAvailable", false)
            put("isAvailable", false)
            put("compactLabel", "仅目录/手工")
        }
        val client = client()
        client.refreshBots()
        val byKey = client.state.botList!!.bots.associateBy { it.route.key }

        assertTrue(byKey.getValue(grokDirect.key).available)
        assertTrue(byKey.getValue(museDirect.key).available)
        assertFalse(byKey.getValue(dotManual.key).available)
        assertEquals("仅目录/手工", byKey.getValue(dotManual.key).statusText)
        assertTrue(byKey.getValue(legacyOnline.key).available)
        assertFalse(byKey.getValue(legacyOffline.key).available)
    }

    @Test fun mustChangePasswordBlocksInitialHomeAndFollowLoop() {
        bots += bot(route("a"), "A")
        val prepared = client()
        prepared.refreshBots()
        val cachedList = prepared.state.botList!!
        paths.clear()

        val gated = client(prepared.state.copy(mustChangePassword = true, botList = cachedList))
        val expectedNotice = describeHubAuthError(HubAuthErrorCode.MUST_CHANGE_PASSWORD).summary
        val initial = initialHubHomeState(gated)
        assertEquals(HubHomeState(loaded = true, hub = null, notice = expectedNotice), initial)

        val emitted = mutableListOf<HubHomeState>()
        val sleeps = mutableListOf<Long>()
        runBlocking {
            followHubHome(
                client = gated,
                show = { emitted += it },
                openStream = { _, _ -> error("must not open stream while mustChangePassword is true") },
                sleep = { sleeps += it }
            )
        }
        assertTrue(paths.isEmpty())
        assertTrue(sleeps.isEmpty())
        assertEquals(listOf(HubHomeState(loaded = true, hub = null, notice = expectedNotice)), emitted)
    }

    @Test fun midSessionMustChangePasswordStopsFollowImmediatelyWithoutShowingCachedBots() {
        bots += bot(route("a"), "A")
        val client = client()
        client.refreshBots()
        mustChangePassword = true

        val emitted = mutableListOf<HubHomeState>()
        val sleeps = mutableListOf<Long>()
        runBlocking {
            followHubHome(
                client = client,
                show = { emitted += it },
                openStream = { _, _ -> error("must not open stream after MustChangePassword") },
                sleep = { sleeps += it }
            )
        }
        val expectedNotice = describeHubAuthError(HubAuthErrorCode.MUST_CHANGE_PASSWORD).summary
        assertTrue(client.state.mustChangePassword)
        assertTrue(sleeps.isEmpty())
        assertEquals(listOf(HubHomeState(loaded = true, hub = null, notice = expectedNotice)), emitted)
    }

    @Test fun wsRevocationClearsHomeImmediatelyWithoutDelay() {
        val cases = listOf(
            StreamSignal.DEVICE_REVOKED to HubAuthErrorCode.DEVICE_REVOKED,
            StreamSignal.USER_DISABLED to HubAuthErrorCode.USER_DISABLED
        )
        for ((signal, expectedCode) in cases) {
            bots.clear()
            chats.clear()
            bots += bot(route("a"), "A")
            val client = client()
            val emitted = mutableListOf<HubHomeState>()
            val sleeps = mutableListOf<Long>()
            var streamClosed = false
            var emitSignal: ((StreamSignal) -> Unit)? = null
            var triggered = false

            runBlocking {
                followHubHome(
                    client = client,
                    show = { state ->
                        emitted += state
                        if (!triggered && state.hub != null) {
                            triggered = true
                            client.handleStreamSignal(null, signal)
                            emitSignal!!.invoke(signal)
                        }
                    },
                    openStream = { _, onSignal ->
                        emitSignal = onSignal
                        AutoCloseable { streamClosed = true }
                    },
                    sleep = { sleeps += it }
                )
            }
            assertTrue(streamClosed)
            assertTrue("Expected zero delay after $signal, got $sleeps", sleeps.isEmpty())
            assertNull(client.state.grant)
            assertEquals(
                HubHomeState(loaded = true, hub = null, notice = describeHubAuthError(expectedCode).summary),
                emitted.last()
            )
        }
    }

    @Test fun homeSectionsIsolateHubGroupKeysFromLocalSyntheticSections() {
        groups = listOf("desktop-only" to "桌面组", "phone-only" to "手机组")
        bots += listOf(bot(route("a"), "A", "desktop-only"), bot(route("b"), "B", "phone-only"))
        val client = client()
        client.refreshBots()
        val home = client.home(local("bot-local-1"), local("bot_and_grok_1"))
        val sections = homeSections(home, "全部", "仅在电脑上", "仅在本手机")
        assertEquals(
            listOf("hub_group_desktop-only", "hub_group_phone-only", "local_desktop_only", "local_phone_only"),
            sections.map { it.key }
        )
        assertEquals(sections.size, sections.map { it.key }.toSet().size)
    }

    @Test fun disambiguateHubTitleDistinguishesTwinsWithDefaultNodeName() {
        val work = HomeBot(
            hub = HubBot(route("desktop-111111"), "Grok", accountAlias = "work", nodeId = "n1", nodeName = "BotArk Desktop"),
            local = null
        )
        val personal = HomeBot(
            hub = HubBot(route("desktop-222222"), "Grok", accountAlias = "personal", nodeId = "n2", nodeName = "BotArk Desktop"),
            local = null
        )
        val pair = listOf(work, personal)
        assertEquals("Grok · work · BotArk Desktop", disambiguateHubTitle(work, pair))
        assertEquals("Grok · personal · BotArk Desktop", disambiguateHubTitle(personal, pair))

        val same1 = HomeBot(
            hub = HubBot(route("desktop-aaaaaa"), "Grok", accountAlias = "", nodeId = "n1", nodeName = "BotArk Desktop"),
            local = null
        )
        val same2 = HomeBot(
            hub = HubBot(route("desktop-bbbbbb"), "Grok", accountAlias = "", nodeId = "n2", nodeName = "BotArk Desktop"),
            local = null
        )
        val tied = listOf(same1, same2)
        assertEquals("Grok · BotArk Desktop · aaaaaa", disambiguateHubTitle(same1, tied))
        assertEquals("Grok · BotArk Desktop · bbbbbb", disambiguateHubTitle(same2, tied))

        val unique = HomeBot(
            hub = HubBot(route("c1", provider = "claude"), "Claude"),
            local = null
        )
        assertEquals("Claude", disambiguateHubTitle(unique, tied + unique))
    }

    @Test fun rejectsMoreThanOneThousandGroupsBeforeMapping() {
        bots += bot(route("a"), "A")
        groups = (1..1001).map { "g$it" to "Group $it" }
        val client = client()
        assertThrows(IllegalArgumentException::class.java) { client.refreshBots() }
    }

    @Test fun capabilityParsingDistinguishesReadyOfflineQueueableAndManualBridge() {
        val cloudReady = route("cloud-1", provider = "gemini")
        val localOnline = route("local-grok", provider = "grok")
        val localOffline = route("local-muse", provider = "meta-muse")
        val dotManual = route("local-dot", provider = "dot")
        val legacyDot = route("legacy-dot", provider = "dot")
        bots += listOf(
            bot(cloudReady, "Gemini", online = true),
            bot(localOnline, "Grok", node = "node-a", online = true),
            bot(localOffline, "Muse", node = "node-a", online = false),
            bot(dotManual, "Dot", node = "node-a", online = true),
            bot(legacyDot, "LegacyDot", node = "node-a", online = true)
        )
        availabilityOverrides[cloudReady.key] = buildJsonObject {
            put("directDmAvailable", true)
            put("directDmExecutionCapability", "cloud_direct")
            put("directDmState", "cloud_ready")
            put("isAvailable", true)
        }
        availabilityOverrides[localOnline.key] = buildJsonObject {
            put("directDmAvailable", true)
            put("directDmExecutionCapability", "remote_isolated_relay")
            put("directDmState", "local_online")
            put("isAvailable", false)
            put("compactLabel", "仅直聊")
        }
        availabilityOverrides[localOffline.key] = buildJsonObject {
            put("directDmAvailable", false)
            put("directDmExecutionCapability", "remote_isolated_relay")
            put("directDmState", "waiting_local_node")
            put("isAvailable", false)
            put("compactLabel", "等待本地节点")
        }
        availabilityOverrides[dotManual.key] = buildJsonObject {
            put("directDmAvailable", false)
            put("directDmExecutionCapability", "catalog_only_manual_bridge")
            put("directDmState", "catalog_only_manual_bridge")
            put("isAvailable", false)
            put("compactLabel", "仅目录/手工")
            put("officialWebUrl", "https://chatgpt.com/dots")
        }
        // legacyDot intentionally omits directDmExecutionCapability to test older Hub fallback.
        val client = client()
        client.refreshBots()
        val homeRows = client.home().all.associateBy { it.hub!!.route.key }

        assertEquals(DirectDmStatus.READY, homeRows.getValue(cloudReady.key).hub!!.directDmStatus())
        assertEquals(HomeTarget.OPEN_DM, homeRows.getValue(cloudReady.key).target(false))

        assertEquals(DirectDmStatus.READY, homeRows.getValue(localOnline.key).hub!!.directDmStatus())
        assertTrue(homeRows.getValue(localOnline.key).hub!!.available)
        assertEquals(HomeTarget.OPEN_DM, homeRows.getValue(localOnline.key).target(false))

        assertEquals(DirectDmStatus.OFFLINE_QUEUEABLE, homeRows.getValue(localOffline.key).hub!!.directDmStatus())
        assertFalse(homeRows.getValue(localOffline.key).hub!!.available)
        assertEquals(HomeTarget.OPEN_DM, homeRows.getValue(localOffline.key).target(false))

        assertEquals(DirectDmStatus.MANUAL_BRIDGE, homeRows.getValue(dotManual.key).hub!!.directDmStatus())
        assertFalse(homeRows.getValue(dotManual.key).hub!!.available)
        assertEquals("https://chatgpt.com/dots", homeRows.getValue(dotManual.key).hub!!.officialWebUrl)
        assertEquals(HomeTarget.MANUAL_BRIDGE, homeRows.getValue(dotManual.key).target(false))

        // Older Hub without directDmExecutionCapability still fails closed on local dot.
        assertEquals(DirectDmStatus.MANUAL_BRIDGE, homeRows.getValue(legacyDot.key).hub!!.directDmStatus())
        assertFalse(homeRows.getValue(legacyDot.key).hub!!.available)
        assertEquals(HomeTarget.MANUAL_BRIDGE, homeRows.getValue(legacyDot.key).target(false))
    }

    @Test fun openDirectDmIdempotentlyCreatesAndUpdatesChatsForCloudAndOnlineLocalBots() {
        val cloud = route("cloud-gem", provider = "gemini")
        val localGrok = route("local-grok", provider = "grok")
        bots += listOf(
            bot(cloud, "Gemini", "g1", online = true),
            bot(localGrok, "Grok", "g1", node = "node-a", online = true)
        )
        availabilityOverrides[cloud.key] = buildJsonObject {
            put("directDmAvailable", true)
            put("directDmExecutionCapability", "cloud_direct")
            put("directDmState", "cloud_ready")
        }
        availabilityOverrides[localGrok.key] = buildJsonObject {
            put("directDmAvailable", true)
            put("directDmExecutionCapability", "remote_isolated_relay")
            put("directDmState", "local_online")
            put("isAvailable", false)
        }
        val client = client()
        client.refreshBots()
        assertTrue(client.state.botList!!.chats.isEmpty())

        val firstCloud = client.openDirectDm(cloud, title = "Gemini")
        val secondCloud = client.openDirectDm(cloud, title = "Gemini")
        assertTrue(firstCloud.created)
        assertTrue(secondCloud.deduplicated)
        assertEquals(firstCloud.conversationId, secondCloud.conversationId)
        assertEquals(firstCloud.conversationId, client.state.botList!!.chats[cloud.key]?.room)
        assertEquals(firstCloud.conversationId, saved!!.botList!!.chats[cloud.key]?.room)

        val firstLocal = client.openDirectDm(localGrok, title = "Grok")
        val secondLocal = client.openDirectDm(localGrok, title = "Grok")
        assertTrue(firstLocal.created)
        assertTrue(secondLocal.deduplicated)
        assertEquals(firstLocal.conversationId, secondLocal.conversationId)
        assertEquals("remote_isolated_relay", firstLocal.directDmCapability)
        assertEquals(firstLocal.conversationId, client.state.botList!!.chats[localGrok.key]?.room)
        assertNotEquals(firstCloud.conversationId, firstLocal.conversationId)

        // Wire targetRouteKey uses `::` matching Rust Hub, and Idempotency-Key is non-blank.
        assertEquals(cloud.wireKey, directBodies[0].second.id("targetRouteKey"))
        assertEquals(localGrok.wireKey, directBodies[2].second.id("targetRouteKey"))
        assertTrue(directBodies.all { !it.first.isNullOrBlank() })

        // Home rows now point directly to HUB conversations.
        val rows = client.home().all.associateBy { it.hub!!.route.key }
        assertEquals(HomeTarget.HUB, rows.getValue(cloud.key).target(false))
        assertEquals(HomeTarget.HUB, rows.getValue(localGrok.key).target(false))
    }

    @Test fun openDirectDmBlocksCatalogOnlyManualBridgeWithoutNetworkRequest() {
        val dot = route("dot-1", provider = "dot")
        bots += bot(dot, "Dot", node = "node-a", online = true)
        availabilityOverrides[dot.key] = buildJsonObject {
            put("directDmAvailable", false)
            put("directDmExecutionCapability", "catalog_only_manual_bridge")
            put("directDmState", "catalog_only_manual_bridge")
            put("officialWebUrl", "https://chatgpt.com/dots")
        }
        val client = client()
        client.refreshBots()
        paths.clear()

        val thrown = assertThrows(DirectDmUnsupported::class.java) {
            client.openDirectDm(dot, title = "Dot")
        }
        assertEquals("https://chatgpt.com/dots", thrown.officialWebUrl)
        assertTrue("Must not send any request for catalog_only_manual_bridge", paths.isEmpty())

        // Even before refreshBots() loads botList, dot fails closed with zero network calls.
        val cold = client()
        assertThrows(DirectDmUnsupported::class.java) { cold.openDirectDm(dot) }
        assertTrue(paths.isEmpty())
    }

    @Test fun offlineQueuePolicyFailClosedPromptsThenQueueCancellableAndCancel() {
        val localGrok = route("local-grok", provider = "grok")
        bots += bot(localGrok, "Grok", node = "node-a", online = false)
        availabilityOverrides[localGrok.key] = buildJsonObject {
            put("directDmAvailable", false)
            put("directDmExecutionCapability", "remote_isolated_relay")
            put("directDmState", "waiting_local_node")
        }
        val client = client()
        client.refreshBots()
        val dm = client.openDirectDm(localGrok, title = "Grok")

        messageReceiptOverride = { body ->
            if (body.string("offlineQueuePolicy") == OFFLINE_QUEUE_CANCELLABLE) {
                buildJsonObject {
                    putJsonArray("routingReceipts") {
                        addJsonObject {
                            put("routeKey", localGrok.wireKey)
                            put("deliveryStatus", "queued_offline")
                            put("relayJobId", "grj_offline_1")
                            put("relayState", "queued_offline")
                            put("queueable", true)
                            put("expiresAtMs", 901_000L)
                            put("errorCode", "NODE_OFFLINE")
                        }
                    }
                    putJsonArray("relayJobs") {
                        addJsonObject {
                            put("jobId", "grj_offline_1")
                            put("conversationId", dm.conversationId)
                            put("state", "queued_offline")
                            put("status", "queued_offline")
                            put("targetRouteKey", localGrok.wireKey)
                            put("expiresAtMs", 901_000L)
                            put("errorCode", "NODE_OFFLINE")
                        }
                    }
                }
            } else {
                buildJsonObject {
                    putJsonArray("routingReceipts") {
                        addJsonObject {
                            put("routeKey", localGrok.wireKey)
                            put("deliveryStatus", "node_offline_queueable")
                            put("queueable", true)
                            put("errorCode", "NODE_OFFLINE")
                            put("queueableHint", "Confirm with offlineQueuePolicy=queue_cancellable")
                        }
                    }
                }
            }
        }

        // Step 1: Default fail_closed surfaces explicit prompt and creates zero queued jobs.
        client.enqueue(dm.conversationId, "hello offline")
        client.sync(dm.conversationId)
        assertNull(sentMessageBodies.last()["offlineQueuePolicy"])
        assertNotNull(client.offlineQueuePrompt(dm.conversationId))
        assertTrue(client.relayJobs(dm.conversationId).isEmpty())

        // Step 2: Explicit user opt-in with queue_cancellable creates queued_offline job.
        val prompt = client.offlineQueuePrompt(dm.conversationId)!!
        client.enqueue(
            room = dm.conversationId,
            text = prompt.text,
            offlineQueuePolicy = OFFLINE_QUEUE_CANCELLABLE,
            offlineQueueTtlMs = DEFAULT_OFFLINE_QUEUE_TTL_MS
        )
        client.sync(dm.conversationId)
        assertEquals(OFFLINE_QUEUE_CANCELLABLE, sentMessageBodies.last().string("offlineQueuePolicy"))
        assertEquals(DEFAULT_OFFLINE_QUEUE_TTL_MS, sentMessageBodies.last()["offlineQueueTtlMs"]?.jsonPrimitive?.longOrNull)
        assertNull(client.offlineQueuePrompt(dm.conversationId))
        val queuedJob = client.relayJobs(dm.conversationId).single()
        assertEquals("queued_offline", queuedJob.state)
        assertTrue(queuedJob.isCancellable)
        assertEquals(tr("桌面节点离线，已加入离线队列（最长 15 分钟，可随时取消）"), describeRelayJobStatus(queuedJob))

        // Step 3: Cancel queued_offline job cleanly.
        val cancelled = client.cancelRelayJob(dm.conversationId, queuedJob.jobId)
        assertEquals("cancelled", cancelled.state)
        assertEquals("queued_cancelled", cancelled.cancellationOutcome)
        assertEquals(listOf(dm.conversationId to "grj_offline_1"), cancelledJobs)
        assertEquals(tr("已取消排队中的任务"), describeRelayJobStatus(cancelled))
    }

    @Test fun relayJobStreamingProgressIgnoresStaleTransientAfterTerminalAndWipesOnRevoke() {
        val localGrok = route("local-grok", provider = "grok")
        bots += bot(localGrok, "Grok", node = "node-a", online = true)
        chats += chat("room-dm", localGrok)
        val client = client()
        client.refreshBots()

        val streaming = parseRelayJobSnapshot("room-dm", buildJsonObject {
            put("jobId", "grj_live_1")
            put("conversationId", "room-dm")
            put("state", "running")
            put("transient", true)
            put("progressPreview", "正在整理回复内容…")
            put("progressPhase", "streaming")
            put("updatedAtMs", 100L)
        })!!
        client.handleRelayJobEvent("room-dm", streaming)
        val active = client.relayJobs("room-dm").single()
        assertEquals("正在整理回复内容…", active.progressPreview)
        assertTrue(active.isCancellable)

        val completed = parseRelayJobSnapshot("room-dm", buildJsonObject {
            put("jobId", "grj_live_1")
            put("conversationId", "room-dm")
            put("state", "completed")
            put("transient", false)
            put("updatedAtMs", 200L)
        })!!
        client.handleRelayJobEvent("room-dm", completed)
        assertNull(client.relayJobs("room-dm").single().progressPreview)
        assertTrue(client.relayJobs("room-dm").single().isTerminal)

        // Late transient heartbeat after completion must never resurrect progress or active state.
        client.handleRelayJobEvent("room-dm", streaming)
        assertEquals("completed", client.relayJobs("room-dm").single().state)
        assertNull(client.relayJobs("room-dm").single().progressPreview)

        // Terminal copy checks for revoked_cancelled and timeout.
        val revokedJob = parseRelayJobSnapshot("room-dm", buildJsonObject {
            put("jobId", "grj_rev"); put("conversationId", "room-dm"); put("state", "revoked_cancelled")
        })!!
        val timeoutJob = parseRelayJobSnapshot("room-dm", buildJsonObject {
            put("jobId", "grj_to"); put("conversationId", "room-dm"); put("state", "timeout")
            put("errorCode", "OFFLINE_QUEUE_TTL_EXPIRED")
        })!!
        assertEquals(tr("因权限或节点授权撤销，任务已中止"), describeRelayJobStatus(revokedJob))
        assertEquals(tr("离线等待已超时（15 分钟），任务已终止"), describeRelayJobStatus(timeoutJob))

        // Single-room MEMBERSHIP_REVOKED wipes room relay jobs cleanly.
        client.handleStreamSignal("room-dm", StreamSignal.MEMBERSHIP_REVOKED)
        assertTrue(client.relayJobs("room-dm").isEmpty())
    }

    @Test fun openDirectDmAndCancelRelayJobRespectMustChangePasswordAndReadOnlyScope() {
        val cloud = route("cloud-gem", provider = "gemini")
        bots += bot(cloud, "Gemini", online = true)
        chats += chat("room-1", cloud)
        val prepared = client()
        prepared.refreshBots()
        paths.clear()

        val pwdGated = client(prepared.state.copy(mustChangePassword = true))
        assertThrows(MustChangePassword::class.java) { pwdGated.openDirectDm(cloud) }
        assertThrows(MustChangePassword::class.java) { pwdGated.cancelRelayJob("room-1", "grj_1") }
        assertThrows(MustChangePassword::class.java) { pwdGated.enqueue("room-1", "hi") }
        assertTrue(pwdGated.state.queue.isEmpty())
        assertTrue(paths.isEmpty())

        val readOnly = client(prepared.state.copy(grant = prepared.state.grant!!.copy(syncWrite = false)))
        assertEquals(403, assertThrows(HubRejected::class.java) { readOnly.openDirectDm(cloud) }.status)
        assertEquals(403, assertThrows(HubRejected::class.java) { readOnly.cancelRelayJob("room-1", "grj_1") }.status)
        assertEquals(403, assertThrows(HubRejected::class.java) { readOnly.enqueue("room-1", "hi") }.status)
        assertTrue(readOnly.state.queue.isEmpty())
        assertTrue(paths.isEmpty())
    }

    @Test fun business403ErrorCodesAndRelayEnqueueFailureNeverLeakRouteKeyOrRawEnglish() {
        val revokedBotErr = HubAuthRejected(
            403,
            HubAuthErrorCode.FORBIDDEN,
            "COLLAB_PERMISSION_REVOKED",
            "Target bot has been revoked or disabled: h::grok::acct::bot"
        )
        val revokedText = describeHubFailure(revokedBotErr)
        assertEquals(tr("该 Bot 已禁用或授权已撤销，无法发起私聊。"), revokedText)
        assertFalse(revokedText.contains("::"))
        assertFalse(revokedText.contains("acct"))
        assertFalse(revokedText.contains("Target bot"))

        val isolatedErr = HubAuthRejected(
            403,
            HubAuthErrorCode.FORBIDDEN,
            "ISOLATED_ACCOUNT_DENIED",
            "Cross-account access denied for h::grok::acct::bot"
        )
        val isolatedText = describeHubFailure(isolatedErr)
        assertEquals(tr("跨账号访问已拒绝：该 Bot 仅限所属账号本人使用。"), isolatedText)
        assertFalse(isolatedText.contains("::"))
        assertFalse(isolatedText.contains("acct"))

        for (code in listOf("TARGET_NO_ISOLATED_SESSION", "CAPABILITY_RESTRICTED_MANUAL_BRIDGE")) {
            val manualErr = HubAuthRejected(
                403,
                HubAuthErrorCode.FORBIDDEN,
                code,
                "Manual bridge only: h::dot::acct::bot"
            )
            val manualText = describeHubFailure(manualErr)
            assertEquals(tr("该本地 Bot 暂无隔离远程通道，请在本机桌面端或官方网页使用。"), manualText)
            assertFalse(manualText.contains("::"))
            assertFalse(manualText.contains("acct"))
        }

        // Real HttpsHub.requestAt must not misclassify domain 403 error codes as HubAuthRejected(FORBIDDEN).
        val bodies = ArrayDeque(
            listOf(
                """{"ok":false,"code":"COLLAB_PERMISSION_REVOKED","message":"Target bot has been revoked or disabled: h::grok::acct::bot"}""",
                """{"ok":false,"code":"ISOLATED_ACCOUNT_DENIED","message":"Cross-account denied: h::grok::acct::bot"}"""
            )
        )
        val okHttp = secureClient().addInterceptor { chain ->
            Response.Builder()
                .request(chain.request())
                .protocol(Protocol.HTTP_1_1)
                .code(403)
                .message("Forbidden")
                .body(bodies.removeFirst().toResponseBody())
                .build()
        }.build()
        val httpsPort = HttpsHub(okHttp)
        val profile = HubProfile("h", "u", "User", "https://hub.example.com")

        val wireRevoked = assertThrows(HubRejected::class.java) {
            httpsPort.request(profile, "conversations/direct", "tok", buildJsonObject {}, "idem-1")
        }
        assertFalse(wireRevoked is HubAuthRejected)
        assertEquals("COLLAB_PERMISSION_REVOKED", wireRevoked.errorCode)
        val wireRevokedText = describeHubFailure(wireRevoked)
        assertEquals(tr("该 Bot 已禁用或授权已撤销，无法发起私聊。"), wireRevokedText)
        assertFalse(wireRevokedText.contains("::"))
        assertFalse(wireRevokedText.contains("acct"))

        val wireIsolated = assertThrows(HubRejected::class.java) {
            httpsPort.request(profile, "conversations/direct", "tok", buildJsonObject {}, "idem-2")
        }
        assertFalse(wireIsolated is HubAuthRejected)
        assertEquals("ISOLATED_ACCOUNT_DENIED", wireIsolated.errorCode)
        assertEquals(tr("跨账号访问已拒绝：该 Bot 仅限所属账号本人使用。"), describeHubFailure(wireIsolated))

        // relay_enqueue_failed and capability_restricted receipts sanitize errorMessage and never expose route_key.
        val localGrok = route("local-grok", provider = "grok")
        bots += bot(localGrok, "Grok", node = "node-a", online = true)
        chats += chat("room-sanitize", localGrok)
        val client = client()
        client.refreshBots()

        val failureCases = listOf(
            "COLLAB_PERMISSION_REVOKED" to "该 Bot 已禁用或授权已撤销，本地执行未启动。",
            "CONNECTOR_NOT_READY" to "本机桌面连接器尚未就绪，请检查桌面端平台状态后重试。",
            "PROVIDER_AUTH_EXPIRED" to "本机平台登录态已失效，请在桌面端重新登录后重试。",
            "EXECUTION_NODE_OFFLINE" to "桌面本地执行节点离线，本地执行未启动。",
            "DIRECT_DM_AUTOMATION_FORBIDDEN" to "该本地 Bot 暂无隔离远程执行通道，请在本机桌面端或官方网页使用。",
            "UNEXPECTED_INTERNAL_ERR" to "本地执行任务入队失败，请检查桌面节点与 Bot 授权状态后重试。"
        )
        for ((errCode, expectedSubstr) in failureCases) {
            messageReceiptOverride = {
                buildJsonObject {
                    putJsonArray("routingReceipts") {
                        addJsonObject {
                            put("routeKey", localGrok.wireKey)
                            put("deliveryStatus", "relay_enqueue_failed")
                            put("errorCode", errCode)
                            put("errorMessage", "Internal failure for h::grok::acct::bot")
                        }
                    }
                }
            }
            client.enqueue("room-sanitize", "ping $errCode")
            client.sync("room-sanitize")
            val notice = client.nodeNotice.orEmpty()
            assertEquals("消息已提交，但$expectedSubstr", notice)
            assertTrue("Expected EN localization for $notice", UiText.tr(notice, AppLanguage.EN) != notice)
            assertFalse("Must not leak route_key in '$notice'", notice.contains("::"))
            assertFalse("Must not leak account in '$notice'", notice.contains("acct"))
            assertFalse("Must not leak raw English in '$notice'", notice.contains("Internal failure"))
        }

        // capability_restricted receipt surfaces explicit manual-bridge notice.
        messageReceiptOverride = {
            buildJsonObject {
                putJsonArray("routingReceipts") {
                    addJsonObject {
                        put("routeKey", localGrok.wireKey)
                        put("deliveryStatus", "capability_restricted")
                    }
                }
            }
        }
        client.enqueue("room-sanitize", "restricted ping")
        client.sync("room-sanitize")
        assertEquals(
            "消息已保存，但该本地 Bot 仅支持目录同步与本机/官网桥接，不会自动触发远程回复。",
            client.nodeNotice.orEmpty()
        )
        assertTrue(UiText.tr(client.nodeNotice!!, AppLanguage.EN) != client.nodeNotice!!)

        // node_offline_queueable notice preserves cloud-bot availability and clarifies text-only resubmit.
        messageReceiptOverride = {
            buildJsonObject {
                putJsonArray("routingReceipts") {
                    addJsonObject {
                        put("routeKey", localGrok.wireKey)
                        put("deliveryStatus", "node_offline_queueable")
                        put("errorCode", "NODE_OFFLINE")
                    }
                }
            }
        }
        client.enqueue("room-sanitize", "offline ping")
        client.sync("room-sanitize")
        val offlineNotice = client.nodeNotice.orEmpty()
        assertFalse(offlineNotice.contains("请勿重复发送"))
        assertEquals(
            NODE_NOTICE + "消息已提交，可点击下方按钮以离线队列方式重新提交执行（仅含文本）。",
            offlineNotice
        )
        assertTrue(offlineNotice.contains("云端"))
        assertTrue(UiText.tr(offlineNotice, AppLanguage.EN) != offlineNotice)
    }

    @Test fun relayJobTerminalMonotonicityActiveOrderingAndConflatedRoomDirtyCoalescing() {
        val localGrok = route("local-grok", provider = "grok")
        bots += bot(localGrok, "Grok", node = "node-a", online = true)
        chats += chat("room-race", localGrok)
        val client = client()
        client.refreshBots()

        // Completed job must never be resurrected by late non-transient queued/running snapshots.
        val completed = parseRelayJobSnapshot("room-race", buildJsonObject {
            put("jobId", "grj_done"); put("conversationId", "room-race")
            put("state", "completed"); put("transient", false); put("updatedAtMs", 200L)
        })!!
        client.handleRelayJobEvent("room-race", completed)
        val lateQueuedHttpReceipt = parseRelayJobSnapshot("room-race", buildJsonObject {
            put("jobId", "grj_done"); put("conversationId", "room-race")
            put("state", "queued"); put("transient", false); put("updatedAtMs", 0L)
        })!!
        val lateNonTransientRunning = parseRelayJobSnapshot("room-race", buildJsonObject {
            put("jobId", "grj_done"); put("conversationId", "room-race")
            put("state", "running"); put("transient", false); put("updatedAtMs", 500L)
            put("progressPreview", "should not appear")
        })!!
        client.handleRelayJobEvent("room-race", lateQueuedHttpReceipt)
        client.handleRelayJobEvent("room-race", lateNonTransientRunning)
        assertEquals("completed", client.relayJobs("room-race").single().state)
        assertNull(client.relayJobs("room-race").single().progressPreview)

        // Cancelled job must never be resurrected by late non-transient claimed/running snapshots.
        val cancelled = parseRelayJobSnapshot("room-race", buildJsonObject {
            put("jobId", "grj_cancel"); put("conversationId", "room-race")
            put("state", "cancelled"); put("transient", false); put("updatedAtMs", 300L)
        })!!
        client.handleRelayJobEvent("room-race", cancelled)
        val lateClaimed = parseRelayJobSnapshot("room-race", buildJsonObject {
            put("jobId", "grj_cancel"); put("conversationId", "room-race")
            put("state", "claimed"); put("transient", false); put("updatedAtMs", 400L)
        })!!
        client.handleRelayJobEvent("room-race", lateClaimed)
        assertEquals("cancelled", client.relayJobs("room-race").first { it.jobId == "grj_cancel" }.state)

        // Out-of-order older active timestamp must not overwrite newer active state/preview.
        val newerRunning = parseRelayJobSnapshot("room-race", buildJsonObject {
            put("jobId", "grj_active"); put("conversationId", "room-race")
            put("state", "running"); put("transient", true); put("updatedAtMs", 500L)
            put("progressPreview", "新进度")
        })!!
        val olderClaimed = parseRelayJobSnapshot("room-race", buildJsonObject {
            put("jobId", "grj_active"); put("conversationId", "room-race")
            put("state", "claimed"); put("transient", false); put("updatedAtMs", 350L)
            put("progressPreview", "旧进度")
        })!!
        client.handleRelayJobEvent("room-race", newerRunning)
        client.handleRelayJobEvent("room-race", olderClaimed)
        val activeJob = client.relayJobs("room-race").first { it.jobId == "grj_active" }
        assertEquals("running", activeJob.state)
        assertEquals("新进度", activeJob.progressPreview)
        assertEquals(500L, activeJob.updatedAtMs)

        // Conflated channel where RELAY_PROGRESS overwrites EVENT must still drain roomDirty via SYNC_ROOM.
        val roomDirty = AtomicBoolean(false)
        val signals = Channel<StreamSignal>(Channel.CONFLATED)
        roomDirty.set(true)
        signals.trySend(StreamSignal.EVENT)
        signals.trySend(StreamSignal.RELAY_PROGRESS)
        val received = runBlocking { signals.receive() }
        assertEquals(StreamSignal.RELAY_PROGRESS, received)
        assertEquals(StreamSyncAction.SYNC_ROOM, consumeStreamSyncAction(received, roomDirty))
        assertFalse(roomDirty.get())
        // Subsequent RELAY_PROGRESS with clean roomDirty stays lightweight without triggering sync.
        assertEquals(StreamSyncAction.NONE, consumeStreamSyncAction(StreamSignal.RELAY_PROGRESS, roomDirty))
        assertEquals(StreamSyncAction.REFRESH_CONFIG, consumeStreamSyncAction(StreamSignal.CONFIG_CHANGED, roomDirty))
        roomDirty.set(true)
        assertEquals(StreamSyncAction.SYNC_ROOM, consumeStreamSyncAction(StreamSignal.CONFIG_CHANGED, roomDirty))
        assertFalse(roomDirty.get())
    }

    @Test fun nonFatalHubRefreshPropagatesFatalSecurityAndCancellationExceptions() {
        val cloud = route("cloud-gem", provider = "gemini")
        bots += bot(cloud, "Gemini", online = true)
        chats += chat("room-1", cloud)
        val client = client()
        client.refreshBots()

        // Ordinary IOException and non-fatal HubRejected(500) are absorbed cleanly.
        failing += "conversations/room-1/relay-jobs"
        runNonFatalHubRefresh { client.refreshRelayJobs("room-1") }
        failing.clear()
        runNonFatalHubRefresh { throw HubRejected(500, "INTERNAL", "temporary") }

        // CancellationException, Unauthorized, and SSLException must propagate.
        assertThrows(CancellationException::class.java) {
            runNonFatalHubRefresh { throw CancellationException("cancelled") }
        }
        assertThrows(Unauthorized::class.java) {
            runNonFatalHubRefresh { throw Unauthorized("UNAUTHORIZED") }
        }
        assertThrows(SSLException::class.java) {
            runNonFatalHubRefresh { throw SSLException("tls error") }
        }

        // MustChangePassword on refreshRelayJobs and refreshBots must propagate.
        mustChangePassword = true
        assertThrows(MustChangePassword::class.java) {
            runNonFatalHubRefresh { client.refreshRelayJobs("room-1") }
        }
        mustChangePassword = false
        val pwdClient2 = client()
        pwdClient2.refreshBots()
        mustChangePassword = true
        assertThrows(MustChangePassword::class.java) {
            runNonFatalHubRefresh { pwdClient2.refreshBots() }
        }

        // Revoked on refreshRelayJobs and refreshBots must propagate.
        mustChangePassword = false
        val revClient = client()
        revClient.refreshBots()
        revoked = true
        assertThrows(Revoked::class.java) {
            runNonFatalHubRefresh { revClient.refreshRelayJobs("room-1") }
        }
        revoked = false
        val revClient2 = client()
        revClient2.refreshBots()
        revoked = true
        assertThrows(Revoked::class.java) {
            runNonFatalHubRefresh { revClient2.refreshBots() }
        }
    }

    @Test fun httpRevocationAndMustChangePasswordDuringOpenDirectDmClearHomeImmediately() {
        val cloud = route("cloud-gem", provider = "gemini")
        for (triggerMustChange in listOf(false, true)) {
            bots.clear()
            chats.clear()
            revoked = false
            mustChangePassword = false
            bots += bot(cloud, "Gemini", online = true)
            val client = client()
            val emitted = mutableListOf<HubHomeState>()
            val sleeps = mutableListOf<Long>()
            val homeReady = CompletableDeferred<Unit>()
            var streamClosed = false
            val startedMs = System.currentTimeMillis()

            runBlocking {
                val homeJob = launch {
                    followHubHome(
                        client = client,
                        show = { state ->
                            emitted += state
                            if (state.hub != null && !homeReady.isCompleted) {
                                homeReady.complete(Unit)
                            }
                        },
                        openStream = { _, _ -> AutoCloseable { streamClosed = true } },
                        sleep = { sleeps += it },
                        pollTimeoutMs = 15_000L
                    )
                }
                homeReady.await()
                delay(50)
                if (triggerMustChange) {
                    mustChangePassword = true
                    assertThrows(MustChangePassword::class.java) { client.openDirectDm(cloud) }
                } else {
                    revoked = true
                    assertThrows(Revoked::class.java) { client.openDirectDm(cloud) }
                }
                homeJob.join()
            }

            val elapsedMs = System.currentTimeMillis() - startedMs
            assertTrue("Expected immediate home clear without 15s wait, took ${elapsedMs}ms", elapsedMs < 5_000L)
            assertTrue(streamClosed)
            assertTrue("Expected zero backoff sleeps after HTTP invalidation, got $sleeps", sleeps.isEmpty())
            val expectedNotice = if (triggerMustChange) {
                assertTrue(client.state.mustChangePassword)
                describeHubAuthError(HubAuthErrorCode.MUST_CHANGE_PASSWORD).summary
            } else {
                assertNull(client.state.grant)
                assertNull(client.state.botList)
                describeHubAuthError(HubAuthErrorCode.DEVICE_REVOKED).summary
            }
            assertEquals(HubHomeState(loaded = true, hub = null, notice = expectedNotice), emitted.last())
            assertEquals(HubHomeState(loaded = true, hub = null, notice = expectedNotice), initialHubHomeState(client))
        }
    }

    @Test fun directDmTitleUtf8TruncationAndColdCacheCodexDotManualBridgeGuard() {
        val longChinese = "测试汉字名称".repeat(20) // 120 chars = 360 UTF-8 bytes
        val truncated = truncateUtf8Bytes(longChinese, 200)
        assertTrue(truncated.toByteArray(Charsets.UTF_8).size <= 200)
        assertTrue(truncated.isNotEmpty())
        val emoji = "🚀".repeat(60) // 240 UTF-8 bytes
        val truncatedEmoji = truncateUtf8Bytes(emoji, 200)
        assertEquals(200, truncatedEmoji.toByteArray(Charsets.UTF_8).size)
        assertEquals(50, truncatedEmoji.codePointCount(0, truncatedEmoji.length))

        val cloud = route("cloud-utf8", provider = "gemini")
        bots += bot(cloud, "Gemini", online = true)
        val client = client()
        client.refreshBots()

        // Same title as knownBot.name is omitted on the wire.
        client.openDirectDm(cloud, title = "Gemini")
        assertNull(directBodies.last().second["title"])

        // Custom long Chinese title is truncated to <= 200 UTF-8 bytes on the wire.
        val cloud2 = route("cloud-utf8-2", provider = "gemini")
        bots += bot(cloud2, "Short", online = true)
        client.refreshBots()
        client.openDirectDm(cloud2, title = longChinese)
        val wireTitle = directBodies.last().second.string("title")
        assertNotNull(wireTitle)
        assertTrue(wireTitle!!.toByteArray(Charsets.UTF_8).size <= 200)

        // Cold/legacy vault HubBot without directDmCapability or nodeId still fails closed for dot & codex.
        for (provider in listOf("dot", "codex")) {
            val coldBot = HubBot(route("legacy-$provider", provider = provider), provider, nodeId = null, directDmCapability = null)
            assertEquals(DirectDmCapability.CATALOG_ONLY_MANUAL_BRIDGE, coldBot.resolvedDirectDmCapability())
            assertEquals(DirectDmStatus.MANUAL_BRIDGE, coldBot.directDmStatus())
            assertFalse(coldBot.canOpenDirectDm())
        }
        assertThrows(DirectDmUnsupported::class.java) { client.openDirectDm(route("codex-1", provider = "codex")) }
    }

    @Test fun failedTerminalRelayJobStrictlyUsesErrorCodeWhitelistAndNeverLeaksInternalRouteOrStack() {
        val leakedMessage =
            "Relay crashed for hub-1::grok::acct_secret::bot_1 on node_prod_9\njava.lang.IllegalStateException: token=xyz at com.internal.Worker.run(Worker.kt:42)"
        val cases = listOf(
            "COLLAB_PERMISSION_REVOKED" to tr("该 Bot 已禁用或授权已撤销，执行已终止。"),
            "CONNECTOR_NOT_READY" to tr("本机桌面连接器尚未就绪，请检查桌面端平台状态后重试。"),
            "PROVIDER_AUTH_EXPIRED" to tr("本机平台登录态已失效，请在桌面端重新登录后重试。"),
            "EXECUTION_NODE_OFFLINE" to tr("桌面本地执行节点离线，任务未完成。"),
            "DIRECT_DM_AUTOMATION_FORBIDDEN" to tr("该本地 Bot 暂无隔离远程执行通道，请在本机桌面端或官方网页使用。"),
            "ISOLATED_ACCOUNT_DENIED" to tr("跨账号访问已拒绝：该 Bot 仅限所属账号本人使用。"),
            "RATE_LIMITED" to tr("目标平台请求过于频繁，请稍后重试。"),
            "EXECUTION_TIMEOUT" to tr("执行超时，请检查桌面节点与回复状态。"),
            "UNKNOWN_RAW_ERR" to tr("执行失败，请检查桌面节点与平台登录状态。"),
            null to tr("执行失败，请检查桌面节点与平台登录状态。")
        )
        for ((code, expected) in cases) {
            val job = RelayJobSnapshot(
                jobId = "grj_fail_1",
                conversationId = "room-1",
                state = "failed",
                errorCode = code,
                errorMessage = leakedMessage
            )
            val rendered = describeRelayJobStatus(job)
            assertEquals("Mismatch for errorCode=$code", expected, rendered)
            assertFalse("Must not leak :: route", rendered.contains("::"))
            assertFalse("Must not leak account", rendered.contains("acct_secret"))
            assertFalse("Must not leak node id", rendered.contains("node_prod_9"))
            assertFalse("Must not leak stack trace", rendered.contains("IllegalStateException"))
            assertFalse("Must not leak raw errorMessage", rendered.contains("Relay crashed"))
        }
    }

    @Test fun botRenameAndMoveGroupSendCapabilitiesExpectedVersionHandle409AndBlockCrossAccount() {
        val own = route("own-grok", account = "u", provider = "grok")
        val peer = route("peer-grok", account = "other", provider = "grok")
        bots += listOf(
            bot(own, "Grok Old", group = "g1", node = "node-1", configVersion = 5L),
            bot(peer, "Peer Bot", group = "g2", configVersion = 3L)
        )
        chats += chat("dm-peer", peer)
        val client = client()
        client.refreshBots()

        val loadedOwn = client.state.botList!!.bots.single { it.route == own }
        val loadedPeer = client.state.botList!!.bots.single { it.route == peer }
        assertEquals(5L, loadedOwn.configVersion)
        assertTrue(canEditHubBot(client.state, loadedOwn))
        assertFalse(canEditHubBot(client.state, loadedPeer))

        // Reject blank and >120 UTF-8 byte bot names locally before any network call.
        methodCalls.clear()
        assertThrows(IllegalArgumentException::class.java) { client.renameBot(own, "   ") }
        assertThrows(IllegalArgumentException::class.java) { client.renameBot(own, "汉".repeat(41)) } // 123 bytes
        assertTrue(methodCalls.isEmpty())

        // Cross-account rename/move fails closed with 403 and zero network calls.
        assertEquals(403, assertThrows(HubRejected::class.java) { client.renameBot(peer, "Hack") }.status)
        assertEquals(403, assertThrows(HubRejected::class.java) { client.moveBotToGroup(peer, "g1") }.status)
        assertTrue(methodCalls.isEmpty())

        // Rename own Bot sends PATCH + userEdit=true + expectedConfigVersion.
        val renamed = client.renameBot(own, "Grok 新名", expectedConfigVersion = 5L)
        assertEquals("Grok 新名", renamed.name)
        assertTrue(renamed.configVersion!! > 5L)
        val (method1, path1, body1) = methodCalls.last()
        assertEquals("PATCH", method1)
        assertEquals("directory/bots/${own.wireKey}", path1)
        assertEquals(JsonPrimitive(true), body1!!["userEdit"])
        assertEquals(JsonPrimitive(5L), body1["expectedConfigVersion"])

        // Stale expectedConfigVersion returns 409 CONFIG_VERSION_CONFLICT, refreshes once, never loops.
        val callsBeforeConflict = methodCalls.size
        val conflict = assertThrows(HubConfigConflictException::class.java) {
            client.renameBot(own, "Stale Edit", expectedConfigVersion = 5L)
        }
        assertEquals(409, conflict.status)
        assertEquals("CONFIG_VERSION_CONFLICT", conflict.errorCode)
        assertEquals("Grok 新名", conflict.latestValue)
        // Exactly 1 PATCH + 1 refreshBots sequence (no retry loop).
        assertEquals(1, methodCalls.drop(callsBeforeConflict).count { it.first == "PATCH" })

        // Move to valid group succeeds; moving to deleted/unknown group trusts returned server groupId.
        val moved = client.moveBotToGroup(own, "g2", renamed.configVersion)
        assertEquals("g2", moved.groupId)
        val afterDeletedTarget = client.moveBotToGroup(own, "deleted_group_id", moved.configVersion)
        assertEquals("g2", afterDeletedTarget.groupId)

        // Verify real OkHttp wire headers on HttpsHub for PATCH / PUT / bodyless DELETE.
        val capturedRequests = mutableListOf<okhttp3.Request>()
        val wireHttp = secureClient().addInterceptor { chain ->
            val req = chain.request()
            capturedRequests += req
            val respBody = when {
                req.method == "PATCH" && req.url.encodedPath.contains("/directory/bots/") ->
                    """{"ok":true,"bot":{"route":{"hubId":"h","providerId":"grok","accountId":"u","botId":"b1"},"displayName":"OK","groupId":"g1","configVersion":2},"configSeq":2}"""
                req.method == "DELETE" && req.url.encodedPath.contains("/bot-groups/") ->
                    """{"ok":true,"deleted":true,"configSeq":3,"movedToGroupId":"g1","movedBotRouteKeys":[]}"""
                else ->
                    """{"ok":true,"groups":[{"groupId":"g1","accountId":"u","name":"G1","sortOrder":0,"configVersion":4}],"configSeq":4}"""
            }
            Response.Builder()
                .request(req)
                .protocol(Protocol.HTTP_1_1)
                .code(200)
                .message("OK")
                .body(respBody.toResponseBody())
                .build()
        }.build()
        val httpsPort = HttpsHub(wireHttp)
        val profile = HubProfile("h", "u", "User", "https://hub.example.com")
        httpsPort.requestWithMethod(profile, "PATCH", "directory/bots/h::grok::u::b1", "tok", buildJsonObject { put("displayName", "OK") }, "idem-p", 1234L)
        httpsPort.requestWithMethod(profile, "DELETE", "bot-groups/g2", "tok", null, "idem-d", 1235L)
        httpsPort.requestWithMethod(profile, "PUT", "bot-groups/reorder", "tok", buildJsonObject { putJsonArray("orders") {} }, "idem-r", 1236L)

        assertEquals(3, capturedRequests.size)
        for (req in capturedRequests) {
            assertEquals(BOT_LIST_CAPABILITIES, req.header("X-Hub-Capabilities"))
            assertFalse("Anti-replay timestamp missing on ${req.method}", req.header("X-Hub-Timestamp").isNullOrBlank())
            assertFalse("Anti-replay nonce missing on ${req.method}", req.header("X-Hub-Nonce").isNullOrBlank())
            assertFalse("Idempotency-Key missing on ${req.method}", req.header("Idempotency-Key").isNullOrBlank())
        }
        assertEquals("DELETE", capturedRequests[1].method)
        assertNull(capturedRequests[1].body)
    }

    @Test fun groupCrudReorderTombstone410LastGroup409AndBotReassignmentSync() {
        val own = route("own-1", account = "u", provider = "grok")
        bots += bot(own, "Grok", group = "g2", configVersion = 2L)
        val client = client()
        client.refreshBots()

        // Blank and >80 UTF-8 byte group names are rejected locally.
        assertThrows(IllegalArgumentException::class.java) { client.createBotGroup("  ") }
        assertThrows(IllegalArgumentException::class.java) { client.createBotGroup("组".repeat(27)) } // 81 bytes

        // Create with creationKey idempotency.
        val g3a = client.createBotGroup("研发组", "ck_dev_1")
        val g3b = client.createBotGroup("研发组", "ck_dev_1")
        assertEquals(g3a.id, g3b.id)
        assertTrue(client.state.botList!!.groups.any { it.id == g3a.id && it.name == "研发组" })

        // Rename group + 409 conflict.
        val staleGroupVersion = g3a.configVersion!!
        val g3Renamed = client.renameBotGroup(g3a.id, "核心研发", staleGroupVersion)
        assertEquals("核心研发", g3Renamed.name)
        val conflict = assertThrows(HubConfigConflictException::class.java) {
            client.renameBotGroup(g3a.id, "旧冲突名", staleGroupVersion)
        }
        assertEquals("核心研发", conflict.latestValue)

        // Reorder groups atomically.
        val reordered = client.reorderBotGroups(listOf(g3a.id to 0, "g2" to 1, "g1" to 2))
        assertEquals(listOf(g3a.id, "g2", "g1"), reordered.map { it.id })
        assertEquals(listOf(g3a.id, "g2", "g1"), client.state.botList!!.groups.map { it.id })

        // Delete g3a then replay creationKey -> 410 BOT_GROUP_DELETED tombstone (never recreated with a new key).
        client.deleteBotGroup(g3a.id)
        val tombstone = assertThrows(HubRejected::class.java) { client.createBotGroup("研发组", "ck_dev_1") }
        assertEquals(410, tombstone.status)
        assertEquals("BOT_GROUP_DELETED", tombstone.errorCode)

        // Delete g2 -> Bot in g2 is atomically moved to remaining group g1.
        val delG2 = client.deleteBotGroup("g2")
        assertTrue(delG2.deleted)
        assertEquals("g1", delG2.movedToGroupId)
        assertEquals("g1", client.state.botList!!.bots.single { it.route == own }.groupId)
        assertEquals(listOf("g1"), client.state.botList!!.groups.map { it.id })

        // Delete last group g1 -> 409 LAST_BOT_GROUP.
        val lastErr = assertThrows(HubRejected::class.java) { client.deleteBotGroup("g1") }
        assertEquals(409, lastErr.status)
        assertEquals("LAST_BOT_GROUP", lastErr.errorCode)
        assertEquals(tr("至少保留一个分组，无法删除最后一个分组。"), describeHubFailure(lastErr))

        // Delete already-gone group -> 404 treated as deleted.
        val alreadyGone = client.deleteBotGroup("nonexistent_grp")
        assertTrue(alreadyGone.deleted && alreadyGone.alreadyDeleted)
    }

    @Test fun unifiedBotOverviewDeduplicatesByRouteAndExcludesDisabledAndForeignBots() {
        val syncedRoute = route(desktopBotId("node-a", "acc-1", "bot-1"))
        val cloudSameName = route("cloud-dup-name")
        val disabledOwn = route("disabled-own")
        val foreignPeer = route("peer-bot", account = "peer")
        val profile = HubProfile("h", "u", "User", "https://example.org")
        val hubState = HubState(
            profile = profile,
            grant = Grant("d", "fp", "tok", "ref", 900_000),
            botList = HubBotList(
                bots = listOf(
                    HubBot(syncedRoute, "Grok", nodeId = "node-a", available = true, enabled = true),
                    HubBot(cloudSameName, "Grok", nodeId = null, available = true, enabled = true),
                    HubBot(disabledOwn, "Disabled", nodeId = null, available = true, enabled = false),
                    HubBot(foreignPeer, "Peer", nodeId = null, available = true, enabled = true)
                ),
                groups = listOf(SyncedGroup("g1", "工作"), SyncedGroup("g2", "生活")),
                chats = mapOf(foreignPeer.key to HubChat("dm-peer")),
                readAt = 1000L
            )
        )
        val localBots = listOf(
            local("bot-1", account = "acc-1", name = "Old Local Name"), // matches syncedRoute -> counted ONCE
            local("bot-local-only", account = "acc-2", name = "Grok"),   // distinct local-only -> counted +1
            local("bot_and_grok_1", name = "Phone Bot")                  // phone-only -> counted +1
        )
        val overview = computeUnifiedBotOverview(hubState, localBots) { it.id == "bot_and_grok_1" }
        assertTrue(overview.hasHubLoaded)
        assertEquals(2, overview.ownHubBots)
        assertEquals(2, overview.localOnlyBots)
        assertEquals(4, overview.totalBots)
        assertEquals(3, overview.availableBots)
        assertEquals(2, overview.groupCount)

        // Human-readable detail helpers never expose internal 4-tuple route strings or raw nodeIds.
        val sampleBot = hubState.botList!!.bots.first().copy(nodeName = "My MacBook")
        assertEquals("My MacBook", describeBotDeviceLabel(sampleBot))
        assertFalse(describeBotCapabilityStatus(sampleBot).contains("::"))
        assertFalse(describeBotDeviceLabel(sampleBot.copy(nodeName = null)).contains("node-a"))
    }

    @Test fun revokedLoggedOutSwitchedAccountAndMustChangePasswordCloseSheetsAndBlockAllWrites() {
        val own = route("own-1", account = "u", provider = "grok")
        bots += bot(own, "Grok", group = "g1", configVersion = 2L)
        val prepared = client()
        prepared.refreshBots()
        val activeKey = prepared.state.profile.key
        assertTrue(shouldKeepWriteSheetOpen(prepared.state, activeKey))
        assertTrue(canManageHubGroups(prepared.state))

        // Account switched
        assertFalse(shouldKeepWriteSheetOpen(prepared.state, "h::other_account"))
        // Logged out / revoked (grant == null)
        val loggedOut = prepared.state.copy(grant = null)
        assertFalse(shouldKeepWriteSheetOpen(loggedOut, activeKey))
        assertFalse(canManageHubGroups(loggedOut))
        // Blocked protocol
        assertFalse(shouldKeepWriteSheetOpen(prepared.state.copy(blocked = true), activeKey))
        // Read-only device (syncWrite == false)
        val readOnlyState = prepared.state.copy(grant = prepared.state.grant!!.copy(syncWrite = false))
        assertFalse(shouldKeepWriteSheetOpen(readOnlyState, activeKey))
        assertFalse(canManageHubGroups(readOnlyState))
        // mustChangePassword == true
        val pwdState = prepared.state.copy(mustChangePassword = true)
        assertFalse(shouldKeepWriteSheetOpen(pwdState, activeKey))
        assertFalse(canManageHubGroups(pwdState))

        // All 6 write operations fail with ZERO network calls under mustChangePassword, readOnly, and revoked/logged-out.
        methodCalls.clear()
        val pwdClient = client(pwdState)
        assertThrows(MustChangePassword::class.java) { pwdClient.renameBot(own, "X") }
        assertThrows(MustChangePassword::class.java) { pwdClient.moveBotToGroup(own, "g2") }
        assertThrows(MustChangePassword::class.java) { pwdClient.createBotGroup("New") }
        assertThrows(MustChangePassword::class.java) { pwdClient.renameBotGroup("g1", "New") }
        assertThrows(MustChangePassword::class.java) { pwdClient.deleteBotGroup("g2") }
        assertThrows(MustChangePassword::class.java) { pwdClient.reorderBotGroups(listOf("g2" to 0, "g1" to 1)) }
        assertTrue(methodCalls.isEmpty())

        val readOnlyClient = client(readOnlyState)
        assertEquals(403, assertThrows(HubRejected::class.java) { readOnlyClient.renameBot(own, "X") }.status)
        assertEquals(403, assertThrows(HubRejected::class.java) { readOnlyClient.moveBotToGroup(own, "g2") }.status)
        assertEquals(403, assertThrows(HubRejected::class.java) { readOnlyClient.createBotGroup("New") }.status)
        assertEquals(403, assertThrows(HubRejected::class.java) { readOnlyClient.renameBotGroup("g1", "New") }.status)
        assertEquals(403, assertThrows(HubRejected::class.java) { readOnlyClient.deleteBotGroup("g2") }.status)
        assertEquals(403, assertThrows(HubRejected::class.java) { readOnlyClient.reorderBotGroups(listOf("g2" to 0, "g1" to 1)) }.status)
        assertTrue(methodCalls.isEmpty())

        val loggedOutClient = client(loggedOut)
        assertThrows(IllegalStateException::class.java) { loggedOutClient.renameBot(own, "X") }
        assertThrows(IllegalStateException::class.java) { loggedOutClient.createBotGroup("New") }
        assertTrue(methodCalls.isEmpty())
    }

    @Test fun leavingChatsClearsHomeAndSyncOverviewReactsToLogoutSwitchRevocationAndMustChangePassword() {
        val routeA = route("bot-a", account = "u", provider = "grok")
        bots += bot(routeA, "Account A Bot", group = "g1", configVersion = 2L)
        val clientA = client()
        clientA.refreshBots()

        // (a) Leaving CHATS (visible=false) immediately clears HubHomeState so returning to CHATS never flashes Account A.
        val homeWithA = HubHomeState(loaded = true, hub = clientA.state)
        val afterLeavingChats = hubHomeVisibilityTransition(homeWithA, visible = false)
        assertNull(afterLeavingChats.hub)
        assertFalse(afterLeavingChats.loaded)
        val onReturnBeforeVaultLoad = hubHomeVisibilityTransition(afterLeavingChats, visible = true)
        assertNull(onReturnBeforeVaultLoad.hub)
        assertEquals(homeWithA, hubHomeVisibilityTransition(homeWithA, visible = true))

        // (b) SYNC unified overview reflects HubPanel live state, including unloaded / collapsed / logout / switch / revoke / mustChangePassword.
        assertNull(hubPanelOverviewState(loaded = false, client = clientA).hub)
        assertNull(hubPanelOverviewState(loaded = true, client = null).hub)

        val liveA = hubPanelOverviewState(loaded = true, client = clientA)
        assertEquals("u", liveA.hub?.profile?.accountId)
        assertEquals(1, computeUnifiedBotOverview(liveA.hub, emptyList()) { false }.totalBots)

        // Switching to Account B immediately replaces overview with Account B (zero Account A residue).
        val routeB = route("bot-b", account = "acct-b", provider = "gemini")
        val stateB = HubState(
            profile = HubProfile("h", "acct-b", "User B", "https://example.org"),
            grant = Grant("d-b", "fp-b", "tok-b", "ref-b", 900_000),
            botList = HubBotList(
                bots = listOf(HubBot(routeB, "Account B Bot", available = true)),
                groups = listOf(SyncedGroup("gb1", "B组")),
                chats = emptyMap(),
                readAt = 2000L
            )
        )
        val clientB = client(stateB)
        val liveB = hubPanelOverviewState(loaded = true, client = clientB)
        assertEquals("acct-b", liveB.hub?.profile?.accountId)
        assertEquals(1, computeUnifiedBotOverview(liveB.hub, emptyList()) { false }.groupCount)
        assertFalse(liveB.hub?.botList?.bots.orEmpty().any { it.route.account == "u" })

        // Logout on SYNC notifies auth invalidation and immediately clears overview.
        val observed = mutableListOf<HubHomeState>()
        clientA.observeAuthInvalidation {
            observed += hubPanelOverviewState(loaded = true, client = clientA)
        }.use {
            clientA.logout()
        }
        assertTrue(observed.isNotEmpty())
        assertNull(observed.last().hub)
        assertNull(hubPanelOverviewState(loaded = true, client = clientA).hub)

        // Device revocation clears overview immediately with revocation notice.
        val revokedClient = client(clientB.state)
        val revokedObserved = mutableListOf<HubHomeState>()
        revokedClient.observeAuthInvalidation {
            revokedObserved += hubPanelOverviewState(loaded = true, client = revokedClient)
        }.use {
            revokedClient.handleStreamSignal(null, StreamSignal.DEVICE_REVOKED)
        }
        assertTrue(revokedObserved.isNotEmpty())
        assertNull(revokedObserved.last().hub)
        assertEquals(
            describeHubAuthError(HubAuthErrorCode.DEVICE_REVOKED).summary,
            revokedObserved.last().notice
        )

        // mustChangePassword clears overview immediately without leaking cached bots.
        val pwdClient = client(clientB.state.copy(mustChangePassword = true))
        val pwdOverview = hubPanelOverviewState(loaded = true, client = pwdClient)
        assertNull(pwdOverview.hub)
        assertEquals(
            describeHubAuthError(HubAuthErrorCode.MUST_CHANGE_PASSWORD).summary,
            pwdOverview.notice
        )

        // P2-1a: missing selected account error maps cleanly without IllegalStateException fallback.
        val missingAuthMsg = describeHubFailure(IllegalArgumentException(tr("请先登录服务器账号。")))
        assertEquals(tr("请先登录服务器账号。"), missingAuthMsg)
        assertFalse(missingAuthMsg.contains("IllegalStateException"))
    }

    @Test fun moveUngroupedBotToDeletedGroupRespectsOmittedGroupIdAndRefreshesStaleGroupsOnce() {
        val ungrouped = route("ungrouped-bot", account = "u", provider = "grok")
        bots += bot(ungrouped, "Ungrouped Grok", group = null, configVersion = 4L)
        assertFalse("Fixture must omit groupId like Rust Option::is_none", "groupId" in bots.single())

        val client = client()
        client.refreshBots()
        assertNull(client.state.botList!!.bots.single { it.route == ungrouped }.groupId)
        assertTrue(client.state.botList!!.groups.any { it.id == "g2" })

        // Simulate g2 deleted on another device while this client still shows g2 in its cached drawer.
        groups = listOf("g1" to "工作")
        methodCalls.clear()

        val updated = client.moveBotToGroup(ungrouped, "g2", expectedConfigVersion = 4L)
        assertNull("Omitted groupId from Rust Hub must stay null, not fallback to deleted g2", updated.groupId)
        assertNull(client.state.botList!!.bots.single { it.route == ungrouped }.groupId)
        assertFalse(
            "Single refreshAfterConflict should remove stale deleted group from drawer",
            client.state.botList!!.groups.any { it.id == "g2" }
        )
        assertEquals(1, methodCalls.count { it.first == "PATCH" })
        assertEquals(
            tr("目标分组已不存在，已按服务器最新分组更新。"),
            moveBotGroupFeedback("g2", updated.groupId)
        )
    }

    @Test fun deleteGroupSyncsMovedBotConfigVersionBeforeWsArrivalPreventingSpurious409() {
        val own = route("own-move-cv", account = "u", provider = "grok")
        bots += bot(own, "Grok", group = "g2", configVersion = 2L)
        val client = client()
        client.refreshBots()

        val del = client.deleteBotGroup("g2")
        assertTrue(del.deleted)
        assertEquals("g1", del.movedToGroupId)
        val movedBot = client.state.botList!!.bots.single { it.route == own }
        assertEquals("g1", movedBot.groupId)
        // Server incremented bot.configVersion before group-delete configSeq; local state must already match server.
        val serverBotVersion = bots.single().getValue("configVersion").jsonPrimitive.long
        assertEquals(serverBotVersion, movedBot.configVersion)

        // Immediate rename before any WS bot.updated frame arrives succeeds with ZERO 409 conflict.
        val renamed = client.renameBot(own, "Grok 删组后立即改名", movedBot.configVersion)
        assertEquals("Grok 删组后立即改名", renamed.name)
    }
}
