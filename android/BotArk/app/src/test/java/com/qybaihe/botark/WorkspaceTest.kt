package com.qybaihe.botark

import com.qybaihe.botark.service.*
import java.io.IOException
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class WorkspaceTest {
    private val now = 123456L
    private val a = BotRoute("hub", "grok", "a", "daily")
    private val b = a.copy(account = "b")
    private val chat = b.copy(provider = "dot")
    private val chatA = chat.copy(account = "a")
    private var replayOld: ContactGrant? = null
    private val posted = mutableListOf<JsonObject>()
    private val stored = mutableMapOf<String, HubState>()
    private var supported = true
    private var unavailable = false
    private var wrongRecipient = false
    private var overridePolicy: JsonObject? = null
    private var rejectPolicy = false
    private var serverRevision: String? = null
    private var reads = 0

    private fun grant(from: BotRoute, to: BotRoute) =
        ContactGrant(from, to, "team", ContactAction.entries.toSet(), from.key + to.key,
            now + 60000, "每日新闻推荐", "每日新闻推荐", "", "")

    private var grants = listOf(grant(a, b), grant(b, a), grant(a, chat), grant(chat, a), grant(chatA, chat), grant(chat, chatA))
    private val port = HubPort { profile, path, bearer, body, id ->
        if (unavailable) throw IOException()
        if (path != "health") assertEquals("credential-${profile.accountId}", bearer)
        buildJsonObject {
            when (path) {
                "health" -> {
                    put("hubId", "hub")
                    put("protocolVersion", PROTOCOL)
                    put("serverTimeMs", now)
                    put("minClientVersion", "0.27.0")
                    if (supported) putJsonArray("capabilities") { add(WORKSPACE_CAPABILITY) }
                }
                "workspace/membership" -> {
                    assertFalse(id.isNullOrBlank())
                    val request = checkNotNull(body)
                    assertFalse("revision" in request)
                    if (rejectPolicy) throw HubRejected(403)
                    put("ok", true)
                    put("accountId", profile.accountId)
                    put("workspaceMode", request.getValue("workspaceMode"))
                    put("workspaceId", request["workspaceId"] ?: JsonNull)
                    put("denied", request.getValue("denied"))
                    put("revision", serverRevision ?: "rev_${java.util.UUID.randomUUID()}")
                    overridePolicy?.forEach { (key, value) -> put(key, value) }
                }
                "workspace/contacts" -> {
                    reads++
                    // Overinclusive mock response tests local filtering independently.
                    val current = grants.map {
                        it.copy(sourceRevision = stored[it.source.account]?.appliedRevision.orEmpty(),
                            targetRevision = stored[it.target.account]?.appliedRevision.orEmpty())
                    }
                    put("grants", Json.encodeToJsonElement(replayOld?.let { listOf(it) } ?: current))
                }
                "workspace/actions" -> {
                    posted.add(body!!)
                    put("requestId", id)
                    put("source", body.getValue("source"))
                    put("target", body.getValue(if (wrongRecipient) "source" else "target"))
                    put("action", body.getValue("action"))
                    put("status", "accepted")
                }
                else -> error(path)
            }
        }
    }

    private fun client(account: String): HubClient {
        val profile = HubProfile("hub", account, "alias-$account", "https://hub.example")
        val initial = HubState(profile, Grant("device-$account", "fingerprint-$account",
            "credential-$account", "refresh-$account", now + 100000),
            queue = listOf(Pending("private", "private-$account")),
            history = mapOf("private" to buildJsonObject { put("memory", "secret-$account") }))
        return HubClient(stored[account] ?: initial, port, "0.27.0", { now }) {
            stored[account] = Json.decodeFromJsonElement(Json.encodeToJsonElement(it))
        }
    }
    private val one = client("a")
    private val two = client("b")
    private val peers = listOf(one, two)

    @Test fun rustPolicyConfirmationAndRetry() {
        val original = one.state.grant
        val limits = setOf(ContactAction.GROUP)
        serverRevision = "rev_01900000-0000-7000-8000-000000000001"
        two.setWorkspace("team")
        for (invalid in listOf(
            "accountId" to JsonPrimitive("b"), "workspaceMode" to JsonPrimitive("isolated_account"),
            "workspaceId" to JsonPrimitive("other"), "denied" to JsonArray(emptyList()),
            "revision" to JsonPrimitive(" "), "revision" to JsonNull, "ok" to JsonPrimitive(false)
        )) {
            overridePolicy = null
            assertTrue(one.setWorkspace("team", limits))
            val saved = client("a").state
            assertEquals(serverRevision, saved.profile.revision)
            assertEquals(serverRevision, saved.appliedRevision)
            assertTrue(one.contacts(peers).isNotEmpty())
            overridePolicy = JsonObject(mapOf(invalid))
            assertThrows(IllegalArgumentException::class.java) { one.setWorkspace("team", limits) }
            val restored = client("a")
            assertNull(restored.state.appliedRevision)
            assertEquals(original, restored.state.grant)
            assertTrue(restored.contacts(listOf(restored, two)).isEmpty())
        }
        overridePolicy = null
        rejectPolicy = true
        assertThrows(HubRejected::class.java) { one.setWorkspace(null) }
        assertNull(client("a").state.appliedRevision)
        assertEquals(original, client("a").state.grant)
        rejectPolicy = false
        serverRevision = "legacy-version"
        assertTrue(one.setWorkspace(null))
        assertEquals(serverRevision, client("a").state.appliedRevision)
    }

    @Test fun explicitMembershipAndSameNameBidirectionalRouting() {
        assertTrue(one.contacts(peers).isEmpty())
        assertEquals(0, reads)
        one.setWorkspace("team")
        assertTrue(one.contacts(peers).isEmpty())
        two.setWorkspace("team")
        for (sender in peers) {
            val contacts = sender.contacts(peers)
            assertEquals(3, contacts.size)
            assertEquals(3, contacts.map { it.sender to it.label }.distinct().size)
            for (contact in contacts) {
                assertTrue(contact.label.contains("alias-${contact.grant.target.account}"))
                assertTrue(contact.label.contains(contact.grant.target.provider))
                assertTrue(contact.label.contains("hub"))
                for (action in listOf(ContactAction.MESSAGE, ContactAction.GROUP, ContactAction.DELEGATE)) {
                    val value = if (action == ContactAction.GROUP) "room-1" else "question"
                    assertEquals("accepted", sender.dispatch(peers, contact, action, value, "op-${posted.size}"))
                    val request = posted.last()
                    assertEquals(contact.grant.source, Json.decodeFromJsonElement<BotRoute>(request.getValue("source")))
                    assertEquals(contact.grant.target, Json.decodeFromJsonElement<BotRoute>(request.getValue("target")))
                    assertEquals(value, request.field(if (action == ContactAction.GROUP) "conversationId" else "request"))
                    assertEquals(6, request.size)
                    assertFalse(Regex("private|secret|credential|refresh|device|alias").containsMatchIn(request.toString()))
                }
            }
        }
        assertEquals(18, posted.size)
    }

    @Test fun offlineExitAndRejoinNeverRestoreStaleSelection() {
        one.setWorkspace("team")
        two.setWorkspace("team")
        val old = one.contacts(peers).first()
        val before = two.state
        unavailable = true
        assertThrows(IOException::class.java) { two.setWorkspace(null) }
        unavailable = false
        val restored = client("b")
        assertNull(restored.state.profile.workspace)
        assertEquals(before.history, restored.state.history)
        assertEquals(before.queue, restored.state.queue)
        assertEquals(before.grant, restored.state.grant)
        assertTrue(one.contacts(listOf(one, restored)).isEmpty())
        two.setWorkspace("team")
        assertThrows(IllegalStateException::class.java) {
            one.dispatch(peers, old, ContactAction.MESSAGE, "no", "old")
        }
        replayOld = old.grant
        assertTrue(one.contacts(peers).isEmpty())
        replayOld = null
        assertTrue(one.contacts(peers).isNotEmpty())
        two.setWorkspace("other")
        assertTrue(one.contacts(peers).isEmpty())
        assertTrue(posted.isEmpty())
    }

    @Test fun permissionNarrowingAndRemoteWithdrawal() {
        one.setWorkspace("team")
        two.setWorkspace("team", setOf(ContactAction.DELEGATE))
        val selected = one.contacts(peers).first()
        assertTrue(ContactAction.GROUP in selected.allowed)
        assertThrows(IllegalArgumentException::class.java) {
            one.dispatch(peers, selected, ContactAction.DELEGATE, "no", "1")
        }
        grants = emptyList()
        assertThrows(IllegalStateException::class.java) {
            one.dispatch(peers, selected, ContactAction.GROUP, "group", "2")
        }
        grants = listOf(grant(a, b))
        two.setWorkspace("team", setOf(ContactAction.DIRECTORY))
        assertTrue(one.contacts(peers).isEmpty())
        assertTrue(posted.isEmpty())
    }

    @Test fun wrongReceiptAndExpiredGrantFailClosed() {
        one.setWorkspace("team")
        two.setWorkspace("team")
        grants = listOf(grant(a, b).copy(expiresAtMs = now), grant(a, chat))
        val only = one.contacts(peers).single()
        assertEquals(chat, only.grant.target)
        wrongRecipient = true
        assertThrows(IllegalStateException::class.java) {
            one.dispatch(peers, only, ContactAction.MESSAGE, "test", "1")
        }
    }

    @Test fun legacyHubGetsNoWorkspaceRequests() {
        supported = false
        assertFalse(one.setWorkspace("team"))
        assertTrue(one.contacts(peers).isEmpty())
        assertTrue(stored.values.all { it.appliedRevision == null })
        assertEquals(0, reads)
    }
}
