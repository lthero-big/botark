package com.qybaihe.botark

import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.SyncedBot
import com.qybaihe.botark.service.*
import com.qybaihe.botark.ui.components.BOT_SHAPES
import java.io.IOException
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class HubBotsTest {
    private val paths = mutableListOf<String>()
    private val missing = mutableSetOf<String>()
    private val failing = mutableSetOf<String>()
    private var revoked = false
    private val groups = listOf("g1" to "工作", "g2" to "生活")
    private val bots = mutableListOf<JsonObject>()
    private val chats = mutableListOf<JsonObject>()
    private var saved: HubState? = null

    private val port = HubPort { _, path, _, _, _ ->
        paths += path
        if (revoked) throw Revoked()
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
                    buildJsonObject {
                        put("bot", bot)
                        putJsonObject("availability") {
                            put("isAvailable", bot.string("onlineStatus") == "online")
                            put("compactLabel", "电脑离线")
                        }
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
}
