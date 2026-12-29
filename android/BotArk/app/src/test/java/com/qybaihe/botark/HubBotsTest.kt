package com.qybaihe.botark

import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.SyncedBot
import com.qybaihe.botark.service.*
import com.qybaihe.botark.ui.components.BOT_SHAPES
import com.qybaihe.botark.ui.screens.HubHomeState
import com.qybaihe.botark.ui.screens.disambiguateHubTitle
import com.qybaihe.botark.ui.screens.followHubHome
import com.qybaihe.botark.ui.screens.homeSections
import com.qybaihe.botark.ui.screens.initialHubHomeState
import java.io.IOException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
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
    private var saved: HubState? = null

    private val port = HubPort { _, path, _, _, _ ->
        paths += path
        if (revoked) throw Revoked()
        if (mustChangePassword && path != "health") throw MustChangePassword()
        if (path in failing) throw IOException()
        if (path in missing) throw HubRejected(405)
        buildJsonObject {
            put("ok", true)
            when (path) {
                "health" -> {
                    put("protocolVersion", PROTOCOL); put("hubId", "h"); put("minClientVersion", "0.1.0")
                    put("serverTimeMs", 1000)
                }
                "conversations/previews" -> put("previews", JsonArray(chats))
                "directory/bots/availability" -> put("bots", JsonArray(bots.map { bot ->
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
                "directory/bots" -> put("bots", JsonArray(bots))
                "bot-groups" -> putJsonArray("groups") {
                    groups.forEach { (id, name) -> addJsonObject {
                        put("groupId", id); put("name", name); put("accountId", "u")
                    } }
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
        assertEquals(HomeTarget.NONE, home.groups[0].bots.single().target(false))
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
        assertEquals(HomeTarget.NONE, ownRow.target(canSend = false))

        // Surviving a restart with empty previews must not resurrect deleted/revoked chats or peer Bots.
        val restored = Json.decodeFromString<HubState>(Json.encodeToString(saved!!))
        val restoredHome = client(restored).home()
        assertTrue(restoredHome.pinned.isEmpty())
        assertEquals(listOf("A"), restoredHome.all.names())
        assertEquals(HomeTarget.NONE, restoredHome.all.single().target(canSend = false))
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
}
