package com.qybaihe.botark

import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.SyncedBot
import com.qybaihe.botark.service.*
import com.qybaihe.botark.ui.components.BOT_SHAPES
import com.qybaihe.botark.ui.screens.HubHomeState
import com.qybaihe.botark.ui.screens.StreamSyncAction
import com.qybaihe.botark.ui.screens.consumeStreamSyncAction
import com.qybaihe.botark.ui.screens.describeHubFailure
import com.qybaihe.botark.ui.screens.disambiguateHubTitle
import com.qybaihe.botark.ui.screens.followHubHome
import com.qybaihe.botark.ui.screens.homeSections
import com.qybaihe.botark.ui.screens.initialHubHomeState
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
    private val bots = mutableListOf<JsonObject>()
    private val chats = mutableListOf<JsonObject>()
    private val availabilityOverrides = mutableMapOf<String, JsonObject>()
    private val directConversations = mutableMapOf<String, String>()
    private val directBodies = mutableListOf<Pair<String?, JsonObject>>()
    private val sentMessageBodies = mutableListOf<JsonObject>()
    private val cancelledJobs = mutableListOf<Pair<String, String>>()
    private var messageReceiptOverride: ((JsonObject) -> JsonObject)? = null
    private var saved: HubState? = null

    private val port = HubPort { _, path, _, body, id ->
        paths += path
        if (revoked) throw Revoked()
        if (mustChangePassword && path != "health") throw MustChangePassword()
        if (path in failing) throw IOException()
        if (path in missing) throw HubRejected(405)
        buildJsonObject {
            put("ok", true)
            when {
                path == "health" -> {
                    put("protocolVersion", PROTOCOL); put("hubId", "h"); put("minClientVersion", "0.1.0")
                    put("serverTimeMs", 1000)
                }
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
                path == "bot-groups" -> putJsonArray("groups") {
                    groups.forEach { (id, name) -> addJsonObject {
                        put("groupId", id); put("name", name); put("accountId", "u")
                    } }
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
                else -> error(path)
            }
        }
    }

    private fun route(bot: String, account: String = "u", provider: String = "grok", hub: String = "h") =
        BotRoute(hub, provider, account, bot)

    private fun bot(route: BotRoute, name: String, group: String? = null, node: String? = null,
        enabled: Boolean = true, online: Boolean = true) = buildJsonObject {
        put("route", Json.encodeToJsonElement(route)); put("displayName", name); put("enabled", enabled)
        put("onlineStatus", if (online) "online" else "offline")
        put("locality", if (node == null) "cloud" else "desktop_local_node")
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
        assertTrue(describeRelayJobStatus(queuedJob).contains("离线队列"))

        // Step 3: Cancel queued_offline job cleanly.
        val cancelled = client.cancelRelayJob(dm.conversationId, queuedJob.jobId)
        assertEquals("cancelled", cancelled.state)
        assertEquals("queued_cancelled", cancelled.cancellationOutcome)
        assertEquals(listOf(dm.conversationId to "grj_offline_1"), cancelledJobs)
        assertTrue(describeRelayJobStatus(cancelled).contains("已取消"))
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
        assertTrue(describeRelayJobStatus(revokedJob).contains("撤销"))
        assertTrue(describeRelayJobStatus(timeoutJob).contains("超时"))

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
        assertTrue(revokedText.contains("已禁用或授权已撤销"))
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
        assertTrue(isolatedText.contains("跨账号访问已拒绝"))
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
            assertTrue(manualText.contains("暂无隔离远程通道"))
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
        assertTrue(wireRevokedText.contains("已禁用或授权已撤销"))
        assertFalse(wireRevokedText.contains("::"))
        assertFalse(wireRevokedText.contains("acct"))

        val wireIsolated = assertThrows(HubRejected::class.java) {
            httpsPort.request(profile, "conversations/direct", "tok", buildJsonObject {}, "idem-2")
        }
        assertFalse(wireIsolated is HubAuthRejected)
        assertEquals("ISOLATED_ACCOUNT_DENIED", wireIsolated.errorCode)
        assertTrue(describeHubFailure(wireIsolated).contains("跨账号访问已拒绝"))

        // relay_enqueue_failed and capability_restricted receipts sanitize errorMessage and never expose route_key.
        val localGrok = route("local-grok", provider = "grok")
        bots += bot(localGrok, "Grok", node = "node-a", online = true)
        chats += chat("room-sanitize", localGrok)
        val client = client()
        client.refreshBots()

        val failureCases = listOf(
            "COLLAB_PERMISSION_REVOKED" to "已禁用或授权已撤销",
            "CONNECTOR_NOT_READY" to "连接器尚未就绪",
            "PROVIDER_AUTH_EXPIRED" to "登录态已失效",
            "EXECUTION_NODE_OFFLINE" to "节点离线",
            "DIRECT_DM_AUTOMATION_FORBIDDEN" to "暂无隔离远程执行通道",
            "UNEXPECTED_INTERNAL_ERR" to "入队失败"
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
            assertTrue("Expected '$expectedSubstr' in '$notice'", notice.contains(expectedSubstr))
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
        assertTrue(client.nodeNotice.orEmpty().contains("仅支持目录同步与本机/官网桥接"))

        // node_offline_queueable notice clarifies text-only resubmit without contradictory "请勿重复发送".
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
        assertTrue(offlineNotice.contains("离线队列") && offlineNotice.contains("仅含文本"))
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
}
