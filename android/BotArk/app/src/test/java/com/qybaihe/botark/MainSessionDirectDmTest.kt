package com.qybaihe.botark

import com.qybaihe.botark.service.*
import com.qybaihe.botark.ui.screens.HubHomeState
import com.qybaihe.botark.ui.screens.StreamSyncAction
import com.qybaihe.botark.ui.screens.consumeStreamSyncAction
import com.qybaihe.botark.ui.screens.describeBotCapabilityStatus
import com.qybaihe.botark.ui.screens.describeHubFailure
import com.qybaihe.botark.ui.screens.describeMainSessionRevokeFailure
import com.qybaihe.botark.ui.screens.describeMainSessionStatus
import com.qybaihe.botark.ui.screens.homeRowIdleSubtitle
import com.qybaihe.botark.ui.screens.isGroupMentionExcludedForMainSession
import com.qybaihe.botark.ui.screens.isMainSessionDmComposerBlocked
import com.qybaihe.botark.ui.screens.mainSessionAuthDialogTitle
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test

/**
 * Scheme B PR-3 (`RHEA-767` / `RHEA-945`) Android regression & negative-case matrix:
 * 1. Default unauthorized local Grok state rendering & fail-closed send interception (zero accidental sends);
 * 2. Authorized canonical DM flow, distinct same-name route isolation, and Android revoke-only boundary
 *    with monotonic `mainSessionAuthVersion` reconciliation (no stale cache resurrection across reconnect/account-switch);
 * 3. Group auto-collab & cross-DM mention isolation (`MAIN_SESSION_AUTOMATION_FORBIDDEN`);
 * 4. Sanitized failure codes (`main_session_auth_required`, `MAIN_SESSION_*`, etc.) with zero route/ID leakage;
 * 5. Main-session cancellation copy, quote-drop hint, unsynced desktop legacy history notice, and offline-edit boundary.
 */
class MainSessionDirectDmTest {
    private val paths = mutableListOf<String>()
    private val patchBodies = mutableListOf<Pair<String, JsonObject>>()
    private val bots = mutableListOf<JsonObject>()
    private val chats = mutableListOf<JsonObject>()
    private val availabilityOverrides = mutableMapOf<String, JsonObject>()
    private val directConversations = mutableMapOf<String, String>()
    private val relayJobsResponse = mutableListOf<JsonObject>()
    private val cancelledJobs = mutableListOf<Pair<String, String>>()
    private var cancelOverride: ((String, String) -> JsonObject)? = null
    private var relayJobsOverride: ((String) -> JsonObject)? = null
    private var messageReceiptOverride: ((JsonObject) -> JsonObject)? = null
    private var messageSendOverride: ((String, JsonObject) -> JsonObject?)? = null
    private var availabilityMissing = false
    private val sentMessages = mutableListOf<Pair<String, String>>()
    private var patchOverride: ((String, JsonObject) -> JsonObject)? = null
    private var configSeq = 20L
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
            paths += "$method $path"
            return buildJsonObject {
                put("ok", true)
                when {
                    path == "health" -> {
                        put("protocolVersion", PROTOCOL)
                        put("hubId", profile.hubId)
                        put("minClientVersion", "0.1.0")
                        put("serverTimeMs", 1000)
                        put("runtime", "rust")
                    }
                    path == "auth/logout" -> Unit
                    path.startsWith("config/events?") -> {
                        put("latestConfigSeq", configSeq)
                        put("hasMore", false)
                        put("requiresFullRefresh", false)
                        putJsonArray("events") {}
                    }
                    path == "conversations/previews" -> put(
                        "previews",
                        JsonArray(chats.filter { it.string("accountId") == null || it.string("accountId") == profile.accountId })
                    )
                    path == "directory/bots/availability" -> {
                        if (availabilityMissing) throw HubRejected(404, "NOT_FOUND", "Legacy hub")
                        put("bots", JsonArray(bots.map { bot ->
                            val route = bot.getValue("route").jsonObject.botRoute()
                            buildJsonObject {
                                put("routeKey", route.wireKey)
                                put("bot", bot)
                                put("availability", availabilityOverrides[route.key] ?: buildJsonObject {
                                    put("directDmAvailable", false)
                                    put("directDmExecutionCapability", "remote_isolated_relay")
                                    put("directDmState", "main_session_auth_required")
                                    put("mainSessionDirectDmAuthorized", false)
                                    put("mainSessionAuthVersion", 0)
                                    put("isolatedFreshSessionSupported", false)
                                    put("isAvailable", false)
                                    put("compactLabel", "未开启主会话跨端直聊")
                                })
                            }
                        }))
                    }
                    path == "directory/bots" -> put("bots", JsonArray(bots))
                    path == "bot-groups" -> putJsonArray("groups") {
                        addJsonObject {
                            put("groupId", "g1")
                            put("name", "默认")
                            put("accountId", profile.accountId)
                            put("sortOrder", 0)
                            put("configVersion", 1)
                        }
                    }
                    method == "PATCH" && path.startsWith("directory/bots/") -> {
                        val routeKey = path.removePrefix("directory/bots/")
                        val reqBody = requireNotNull(body)
                        patchBodies += routeKey to reqBody
                        patchOverride?.let { fn ->
                            val custom = fn(routeKey, reqBody)
                            custom.forEach { (k, v) -> put(k, v) }
                            return@buildJsonObject
                        }
                        if (reqBody["mainSessionDirectDmAuthorized"]?.jsonPrimitive?.booleanOrNull == true) {
                            throw HubRejected(403, "MAIN_SESSION_NOT_AUTHORIZED", "Desktop device required for $routeKey")
                        }
                        val idx = bots.indexOfFirst { it.getValue("route").jsonObject.botRoute().wireKey == routeKey }
                        if (idx < 0) throw HubRejected(404, "NOT_FOUND", "Bot not found")
                        val existing = bots[idx]
                        val nextVer = (existing["mainSessionAuthVersion"]?.jsonPrimitive?.longOrNull ?: 0L) + 1L
                        configSeq++
                        val updated = JsonObject(
                            existing +
                                ("mainSessionDirectDmAuthorized" to JsonPrimitive(false)) +
                                ("mainSessionAuthVersion" to JsonPrimitive(nextVer)) +
                                ("configVersion" to JsonPrimitive(configSeq))
                        )
                        bots[idx] = updated
                        val key = existing.getValue("route").jsonObject.botRoute().key
                        availabilityOverrides[key] = buildJsonObject {
                            put("directDmAvailable", false)
                            put("directDmExecutionCapability", "remote_isolated_relay")
                            put("directDmState", "main_session_auth_required")
                            put("mainSessionDirectDmAuthorized", false)
                            put("mainSessionAuthVersion", nextVer)
                            put("isolatedFreshSessionSupported", false)
                            put("isAvailable", false)
                            put("compactLabel", "未开启主会话跨端直聊")
                        }
                        put("bot", updated)
                        put("configSeq", configSeq)
                    }
                    path == "conversations/direct" -> {
                        val reqBody = requireNotNull(body)
                        val routeKey = reqBody.id("targetRouteKey")
                        val targetRoute = reqBody.getValue("targetRoute").jsonObject
                        val matchedExisting = directConversations[routeKey]
                            ?: chats.firstOrNull {
                                it.string("kind") == "dm" &&
                                    (it.string("accountId") == null || it.string("accountId") == profile.accountId) &&
                                    (it["primaryBotRoute"] as? JsonObject)?.botRoute()?.wireKey == routeKey
                            }?.string("conversationId")?.also { directConversations[routeKey] = it }
                        val convId = matchedExisting ?: "dm_${directConversations.size + 1}".also {
                            directConversations[routeKey] = it
                        }
                        val created = matchedExisting == null
                        val conv = buildJsonObject {
                            put("conversationId", convId)
                            put("hubId", profile.hubId)
                            put("accountId", profile.accountId)
                            put("kind", "dm")
                            put("directDmCanonical", true)
                            put("title", reqBody.string("title") ?: targetRoute.id("botId"))
                            put("primaryBotRoute", targetRoute)
                            put("pinned", false)
                            put("updatedAtMs", 1000L)
                        }
                        if (created) {
                            // Real Rust Hub `conversations/previews` NEVER returns `directDmCanonical` (`hub_state.rs:9107-9123`).
                            chats += buildJsonObject {
                                put("conversationId", convId)
                                put("hubId", profile.hubId)
                                put("accountId", profile.accountId)
                                put("title", conv.field("title"))
                                put("unreadCount", 0)
                                put("kind", "dm")
                                put("primaryBotRoute", targetRoute)
                                put("pinned", false)
                                put("lastActivityAtMs", 1000L)
                            }
                        }
                        put("created", created)
                        put("deduplicated", !created)
                        put("conversation", conv)
                        put("data", conv)
                        put("directDmCapability", "remote_isolated_relay")
                    }
                    path.startsWith("conversations/") && path.endsWith("/messages") -> {
                        val reqBody = requireNotNull(body)
                        val roomId = path.removePrefix("conversations/").removeSuffix("/messages")
                        messageSendOverride?.invoke(roomId, reqBody)?.let { custom ->
                            custom.forEach { (k, v) -> put(k, v) }
                            return@buildJsonObject
                        }
                        sentMessages += roomId to reqBody.field("text")
                        put("data", buildJsonObject {
                            put("conversationId", roomId)
                            put("hubId", profile.hubId)
                            put("accountId", profile.accountId)
                            put("messageId", "msg_${paths.size}")
                            put("text", reqBody.field("text"))
                        })
                        messageReceiptOverride?.invoke(reqBody)?.forEach { (k, v) -> put(k, v) }
                    }
                    path.startsWith("conversations/") && path.contains("/events?") -> {
                        val roomId = path.removePrefix("conversations/").substringBefore("/events?")
                        put("hubId", profile.hubId)
                        put("accountId", profile.accountId)
                        put("conversationId", roomId)
                        put("requiresSnapshot", false)
                        put("opaqueCursor", "cur_delta_${paths.size}")
                        put("hasMore", false)
                        putJsonArray("events") {}
                    }
                    path.startsWith("conversations/") && path.endsWith("/snapshot") -> {
                        val roomId = path.removePrefix("conversations/").removeSuffix("/snapshot")
                        put("conversation", buildJsonObject {
                            put("conversationId", roomId)
                            put("accountId", profile.accountId)
                            put("kind", "dm")
                            put("hubId", profile.hubId)
                            put("directDmCanonical", roomId in directConversations.values)
                        })
                        put("resumeCursor", "cur_1")
                        putJsonArray("messages") {}
                    }
                    path.startsWith("conversations/") && path.endsWith("/relay-jobs") -> {
                        val roomId = path.removePrefix("conversations/").removeSuffix("/relay-jobs")
                        relayJobsOverride?.let { fn ->
                            val custom = fn(roomId)
                            custom.forEach { (k, v) -> put(k, v) }
                            return@buildJsonObject
                        }
                        put("jobs", JsonArray(relayJobsResponse))
                    }
                    path.startsWith("conversations/") && path.contains("/relay-jobs/") && path.endsWith("/cancel") -> {
                        val trimmed = path.removePrefix("conversations/").removeSuffix("/cancel")
                        val roomId = trimmed.substringBefore("/relay-jobs/")
                        val jobId = trimmed.substringAfter("/relay-jobs/")
                        cancelledJobs += roomId to jobId
                        cancelOverride?.let { fn ->
                            val custom = fn(roomId, jobId)
                            custom.forEach { (k, v) -> put(k, v) }
                            return@buildJsonObject
                        }
                        put("job", buildJsonObject {
                            put("jobId", jobId)
                            put("conversationId", roomId)
                            put("state", "cancelled")
                            put("sessionKind", "main")
                            put("cancellationOutcome", "queued_cancelled")
                            put("updatedAtMs", 2000L)
                        })
                    }
                    else -> error("Unexpected request: $method $path")
                }
            }
        }
    }

    private fun route(bot: String, account: String = "u", provider: String = "grok", hub: String = "h") =
        BotRoute(hub, provider, account, bot)

    private fun localGrokBotJson(
        route: BotRoute,
        name: String,
        authorized: Boolean,
        authVersion: Long,
        scope: String = "owner_only",
        nodeId: String = "mac-1",
        nodeOnline: Boolean = true
    ): JsonObject {
        availabilityOverrides[route.key] = buildJsonObject {
            val allowed = authorized && scope == "owner_only"
            put("directDmAvailable", allowed && nodeOnline)
            put("directDmExecutionCapability", "remote_isolated_relay")
            put(
                "directDmState",
                when {
                    !allowed -> "main_session_auth_required"
                    nodeOnline -> "local_online"
                    else -> "waiting_local_node"
                }
            )
            if (allowed) put("directDmSessionKind", "main")
            put("mainSessionDirectDmAuthorized", authorized)
            put("mainSessionAuthVersion", authVersion)
            put("isolatedFreshSessionSupported", false)
            put("isAvailable", false)
            put("compactLabel", if (!allowed) "未开启主会话跨端直聊" else if (nodeOnline) "本机在线" else "等待本地节点")
        }
        return buildJsonObject {
            put("route", Json.encodeToJsonElement(route))
            put("displayName", name)
            put("enabled", true)
            put("onlineStatus", if (nodeOnline) "online" else "offline")
            put("locality", "desktop_local_node")
            put("executionNodeId", nodeId)
            put("nodeDisplayName", "Mac Studio")
            put("visibilityScope", scope)
            put("groupId", "g1")
            put("configVersion", 1)
            put("mainSessionDirectDmAuthorized", authorized)
            put("mainSessionAuthVersion", authVersion)
            put("isolatedFreshSessionSupported", false)
        }
    }

    private fun client(
        account: String = "u",
        syncWrite: Boolean? = true,
        mustChangePassword: Boolean = false
    ): HubClient = HubClient(
        initial = HubState(
            profile = HubProfile("h", account, "User $account", "https://example.org"),
            grant = Grant("dev-$account", "fp-$account", "tok-$account", "ref-$account", 900_000, syncWrite = syncWrite),
            mustChangePassword = mustChangePassword
        ),
        port = port,
        version = "0.28.0",
        now = { 1000L }
    ) { saved = it }

    @Test fun unauthorizedLocalGrokRendersHonestMacGuidanceAndInterceptsDirectDmAndSendWithZeroNetworkCalls() {
        val grok = route("grok-default-off")
        val sharedGrok = route("grok-shared")
        bots += listOf(
            localGrokBotJson(grok, "Grok", authorized = false, authVersion = 0L, scope = "owner_only"),
            // Even if a stale payload has authorized=true, non-owner_only scope MUST fail closed.
            localGrokBotJson(sharedGrok, "Grok Shared", authorized = true, authVersion = 2L, scope = "shared_workspace")
        )
        chats += buildJsonObject {
            put("conversationId", "dm_existing_unauth")
            put("title", "Grok")
            put("unreadCount", 0)
            put("kind", "dm")
            put("primaryBotRoute", Json.encodeToJsonElement(grok))
            put("pinned", false)
            put("lastActivityAtMs", 1000L)
        }

        val c = client()
        c.refreshBots()
        val byKey = c.state.botList!!.bots.associateBy { it.route.key }
        val bot = byKey.getValue(grok.key)
        val shared = byKey.getValue(sharedGrok.key)

        // Default unauthorized state: honest status, zero auto-collab, revoke disabled, zero enable path.
        assertEquals(DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED, bot.directDmStatus())
        assertFalse(bot.available)
        assertFalse(bot.canOpenDirectDm())
        assertFalse(bot.isMainSessionAuthorized())
        assertFalse(bot.supportsAutoCollab())
        assertEquals(false, bot.isolatedFreshSessionSupported)
        assertNull(bot.resolvedSessionKind())
        assertFalse(canRevokeMainSessionAuth(c.state, bot))
        assertEquals(tr("需在 Mac 端开启主会话直聊授权"), describeBotCapabilityStatus(bot))
        assertEquals(tr("未开启（需在 Mac 端开启主会话直聊授权）"), describeMainSessionStatus(bot, isOwn = true))

        // Shared scope local Grok: fail-closed MAIN_SESSION_AUTH_REQUIRED.
        assertEquals(DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED, shared.directDmStatus())
        assertFalse(shared.available)
        assertFalse(shared.isMainSessionAuthorized())
        assertFalse(canRevokeMainSessionAuth(c.state, shared))
        assertEquals(tr("共享范围不支持主会话直聊"), describeBotCapabilityStatus(shared))
        assertEquals(tr("仅「仅本人」可见的 Bot 可开启"), describeMainSessionStatus(shared, isOwn = true))

        // Home target routes to MAIN_SESSION_AUTH_REQUIRED (even when an existing DM preview exists).
        val home = hubHome(c.state, emptyList())!!
        val grokRow = home.all.single { it.hub?.route == grok }
        assertEquals(HomeTarget.MAIN_SESSION_AUTH_REQUIRED, grokRow.target(canSend = false))

        // Both openDirectDm and enqueue fail closed with ZERO network calls and ZERO queued messages.
        paths.clear()
        val openErr = assertThrows(MainSessionAuthRequired::class.java) { c.openDirectDm(grok) }
        assertEquals(tr("需在 Mac 端开启主会话直聊授权"), describeHubFailure(openErr))
        assertFalse(describeHubFailure(openErr).contains("::"))

        assertThrows(MainSessionAuthRequired::class.java) { c.enqueue("dm_existing_unauth", "should not send") }
        assertTrue(c.state.queue.isEmpty())
        assertTrue("Zero network calls allowed when intercepted client-side", paths.isEmpty())
    }

    @Test fun authorizedCanonicalDmNoNameMergeRevokeOnlyMonotonicReconcileAndAccountSwitchIsolation() {
        val grok1 = route("grok-alpha")
        val grok2 = route("grok-beta")
        val muse = route("muse-1", provider = "meta-muse")
        // Same displayName "Grok" on two distinct routes — MUST NEVER merge by display name.
        bots += listOf(
            localGrokBotJson(grok1, "Grok", authorized = true, authVersion = 2L, scope = "owner_only"),
            localGrokBotJson(grok2, "Grok", authorized = true, authVersion = 2L, scope = "owner_only"),
            buildJsonObject {
                put("route", Json.encodeToJsonElement(muse))
                put("displayName", "Muse")
                put("enabled", true)
                put("onlineStatus", "online")
                put("locality", "desktop_local_node")
                put("executionNodeId", "mac-1")
                put("visibilityScope", "owner_only")
                put("groupId", "g1")
                put("isolatedFreshSessionSupported", true)
            }
        )
        availabilityOverrides[muse.key] = buildJsonObject {
            put("directDmAvailable", true)
            put("directDmExecutionCapability", "remote_isolated_relay")
            put("directDmState", "local_online")
            put("directDmSessionKind", "named")
            put("isolatedFreshSessionSupported", true)
            put("isAvailable", true)
        }

        val c = client()
        c.refreshBots()
        val bot1 = c.state.botList!!.bots.single { it.route == grok1 }
        val bot2 = c.state.botList!!.bots.single { it.route == grok2 }
        val museBot = c.state.botList!!.bots.single { it.route == muse }

        assertEquals(DirectDmStatus.READY, bot1.directDmStatus())
        assertEquals(RelaySessionKind.MAIN, bot1.resolvedSessionKind())
        assertTrue(canRevokeMainSessionAuth(c.state, bot1))
        assertEquals(tr("已授权（主会话直聊）"), describeBotCapabilityStatus(bot1))
        assertEquals(tr("已开启（原主会话）"), describeMainSessionStatus(bot1, isOwn = true))

        assertEquals(RelaySessionKind.NAMED, museBot.resolvedSessionKind())
        assertTrue(museBot.supportsAutoCollab())
        assertFalse(canRevokeMainSessionAuth(c.state, museBot))

        // Open canonical DM for grok1 twice -> deduplicated; grok2 gets its own distinct DM (never merged by name).
        val dm1a = c.openDirectDm(grok1, title = "Grok")
        val dm1b = c.openDirectDm(grok1, title = "Grok")
        val dm2 = c.openDirectDm(grok2, title = "Grok")
        assertEquals(dm1a.conversationId, dm1b.conversationId)
        assertNotEquals(dm1a.conversationId, dm2.conversationId)

        // Seed an active main-session relay job on grok1's DM before revocation.
        c.handleRelayJobEvent(
            dm1a.conversationId,
            parseRelayJobSnapshot(dm1a.conversationId, buildJsonObject {
                put("jobId", "grj_main_1")
                put("conversationId", dm1a.conversationId)
                put("targetRouteKey", grok1.wireKey)
                put("sessionKind", "main")
                put("state", "running")
                put("progressPreview", "streaming…")
                put("updatedAtMs", 500L)
            })!!
        )
        assertEquals(1, c.relayJobs(dm1a.conversationId).count { it.isActive })

        // Revoke grok1 on Android: sends PATCH with mainSessionDirectDmAuthorized=false ONLY.
        val revoked = c.revokeMainSessionDirectDmAuth(grok1)
        assertEquals(1, patchBodies.size)
        assertEquals(grok1.wireKey, patchBodies.single().first)
        assertEquals(JsonPrimitive(false), patchBodies.single().second["mainSessionDirectDmAuthorized"])
        assertEquals(DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED, revoked.directDmStatus())
        assertEquals(false, revoked.mainSessionDirectDmAuthorized)
        assertEquals(3L, revoked.mainSessionAuthVersion)
        assertEquals(3L, c.state.revokedMainSessionVersions[grok1.key])

        // Active relay job on grok1 transitions immediately to revoked_cancelled; grok2 remains untouched!
        val jobAfterRevoke = c.relayJobs(dm1a.conversationId).single()
        assertEquals("revoked_cancelled", jobAfterRevoke.state)
        assertEquals("MAIN_SESSION_AUTH_REVOKED", jobAfterRevoke.errorCode)
        assertNull(jobAfterRevoke.progressPreview)
        assertEquals(DirectDmStatus.READY, c.state.botList!!.bots.single { it.route == grok2 }.directDmStatus())

        // Stale poll / offline reconnect returning OLD authVersion=2 with authorized=true MUST NOT resurrect!
        bots[0] = localGrokBotJson(grok1, "Grok", authorized = true, authVersion = 2L, scope = "owner_only")
        c.refreshBots()
        val afterStalePoll = c.state.botList!!.bots.single { it.route == grok1 }
        assertEquals(DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED, afterStalePoll.directDmStatus())
        assertEquals(false, afterStalePoll.mainSessionDirectDmAuthorized)
        assertEquals(3L, afterStalePoll.mainSessionAuthVersion)
        assertFalse(afterStalePoll.available)

        // Persisted state reloaded after app restart ALSO preserves monotonic revocation floor.
        val reloaded = HubClient(
            Json.decodeFromString<HubState>(Json.encodeToString(saved!!)),
            port,
            "0.28.0",
            { 2000L }
        ) { saved = it }
        reloaded.refreshBots()
        assertEquals(
            DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED,
            reloaded.state.botList!!.bots.single { it.route == grok1 }.directDmStatus()
        )

        // Strictly newer Mac re-authorization (authVersion=4 > 3, owner_only) restores authorized state cleanly.
        bots[0] = localGrokBotJson(grok1, "Grok", authorized = true, authVersion = 4L, scope = "owner_only")
        reloaded.refreshBots()
        val afterMacReauth = reloaded.state.botList!!.bots.single { it.route == grok1 }
        assertEquals(DirectDmStatus.READY, afterMacReauth.directDmStatus())
        assertEquals(true, afterMacReauth.mainSessionDirectDmAuthorized)
        assertEquals(4L, afterMacReauth.mainSessionAuthVersion)
        assertNull(reloaded.state.revokedMainSessionVersions[grok1.key])

        // Logout / device revocation wipes botList, relayJobs, and revokedMainSessionVersions completely.
        reloaded.revokeMainSessionDirectDmAuth(grok1)
        assertTrue(reloaded.state.revokedMainSessionVersions.isNotEmpty())
        reloaded.logout()
        assertNull(reloaded.state.grant)
        assertNull(reloaded.state.botList)
        assertTrue(reloaded.state.revokedMainSessionVersions.isEmpty())
        assertTrue(reloaded.relayJobs(dm1a.conversationId).isEmpty())
    }

    @Test fun revokeOfflineFailureNeverFakesSuccessAndGuardsForeignReadOnlyPasswordState() {
        val grok = route("grok-guard")
        bots += localGrokBotJson(grok, "Grok", authorized = true, authVersion = 1L)
        val c = client()
        c.refreshBots()

        // Offline IOException during revoke keeps server truth untouched (no fake local revocation).
        patchOverride = { _, _ -> throw IOException("network down for h::grok::u::grok-guard") }
        val ioErr = assertThrows(IOException::class.java) { c.revokeMainSessionDirectDmAuth(grok) }
        assertFalse(describeHubFailure(ioErr).contains("::"))
        assertEquals(DirectDmStatus.READY, c.state.botList!!.bots.single().directDmStatus())
        assertTrue(c.state.revokedMainSessionVersions.isEmpty())
        patchOverride = null

        // Foreign account, read-only device, and mustChangePassword all fail closed with ZERO PATCH calls.
        patchBodies.clear()
        val foreign = client(account = "other")
        assertEquals(403, assertThrows(HubRejected::class.java) { foreign.revokeMainSessionDirectDmAuth(grok) }.status)

        val readOnly = client(syncWrite = false)
        assertEquals(403, assertThrows(HubRejected::class.java) { readOnly.revokeMainSessionDirectDmAuth(grok) }.status)

        val pwdLocked = client(mustChangePassword = true)
        assertThrows(MustChangePassword::class.java) { pwdLocked.revokeMainSessionDirectDmAuth(grok) }
        assertTrue(patchBodies.isEmpty())
    }

    @Test fun groupChatAndCrossDmMainSessionMentionsFailClosedWithoutEnqueueing() {
        val grokA = route("grok-a")
        val grokB = route("grok-b")
        bots += listOf(
            localGrokBotJson(grokA, "Grok A", authorized = true, authVersion = 1L),
            localGrokBotJson(grokB, "Grok B", authorized = true, authVersion = 1L)
        )
        chats += listOf(
            buildJsonObject {
                put("conversationId", "grp_1")
                put("title", "讨论群")
                put("unreadCount", 0)
                put("kind", "group")
                put("lastActivityAtMs", 1000L)
            },
            buildJsonObject {
                put("conversationId", "dm_a")
                put("title", "Grok A")
                put("unreadCount", 0)
                put("kind", "dm")
                put("primaryBotRoute", Json.encodeToJsonElement(grokA))
                put("lastActivityAtMs", 1000L)
            }
        )
        val c = client()
        c.refreshBots()

        // Mentioning local Grok in a group chat is rejected fail-closed.
        val groupErr = assertThrows(HubRejected::class.java) {
            c.enqueue("grp_1", "hello @grok", mentions = listOf(grokA))
        }
        assertEquals(403, groupErr.status)
        assertEquals("MAIN_SESSION_AUTOMATION_FORBIDDEN", groupErr.errorCode)

        // Mentioning Grok B inside Grok A's canonical DM is rejected fail-closed (P1-6).
        val crossDmErr = assertThrows(HubRejected::class.java) {
            c.enqueue("dm_a", "ask grok b", mentions = listOf(grokB))
        }
        assertEquals(403, crossDmErr.status)
        assertEquals("MAIN_SESSION_AUTOMATION_FORBIDDEN", crossDmErr.errorCode)
        assertTrue(c.state.queue.isEmpty())
    }

    @Test fun sanitizedMainSessionFailureCodesNeverLeakRoutesOrRawTextAndLocalizeCleanly() {
        val codes = listOf(
            "MAIN_SESSION_NOT_AUTHORIZED" to "该 Bot 尚未开启主会话跨端直聊授权，需在 Mac 端逐 Bot 开启。",
            "main_session_auth_required" to "该 Bot 尚未开启主会话跨端直聊授权，需在 Mac 端逐 Bot 开启。",
            "MAIN_SESSION_AUTOMATION_FORBIDDEN" to "主会话跨端直聊仅限本人在规范私聊中手动发送，已拒绝自动化或跨会话触发。",
            "MAIN_SESSION_AGENT_MISMATCH" to "桌面端当前绑定的 Bot 身份与授权记录不一致，请在桌面端重新确认授权。",
            "MAIN_SESSION_SHARED_SCOPE_FORBIDDEN" to "主会话跨端直聊仅限本人私有（仅本人）Bot，共享工作区或多人会话禁止使用。",
            "MAIN_SESSION_AUTH_REVOKED" to "该 Bot 的主会话跨端直聊授权已被撤销，当前任务已停止。",
            "MAIN_SESSION_BUSY" to "该 Grok Bot 官方主会话正忙于另一轮消息，未重复发送，请稍后重试。",
            "MAIN_SESSION_SEND_STATUS_UNKNOWN" to "桌面重启前该消息的投递状态不明，为避免重复发送已停止，请确认后手动重发。"
        )
        for ((code, expected) in codes) {
            val fromFailed = describeRelayFailedStatus(code, "Raw stacktrace h::grok::acct::secret")
            assertEquals(tr(expected), fromFailed)
            assertFalse(fromFailed.contains("::"))
            assertFalse(fromFailed.contains("secret"))

            val fromHubErr = describeHubFailure(HubRejected(403, code, "Secret route h::grok::acct::bot"))
            assertEquals(tr(expected), fromHubErr)
            assertFalse(fromHubErr.contains("::"))

            val fromEnqueue = describeRelayEnqueueFailure(code)
            assertEquals(tr(expected), fromEnqueue)

            // Whitelisted code passed in errorMessage is also recognized while free-form text is dropped.
            assertEquals(tr(expected), describeRelayFailedStatus(null, code))
            assertNull(sanitizeRelayFailureReason("Raw error h::grok::acct::bot"))

            // EN / JA / KO localization must be non-fallback.
            assertTrue("EN missing for $expected", UiText.tr(expected, AppLanguage.EN) != expected)
            assertTrue("JA missing for $expected", UiText.tr(expected, AppLanguage.JA) != expected)
            assertTrue("KO missing for $expected", UiText.tr(expected, AppLanguage.KO) != expected)
        }

        // Verify HttpsHub wire 403 MAIN_SESSION_NOT_AUTHORIZED is NOT misclassified as HubAuthRejected.
        val okHttp = secureClient().addInterceptor { chain ->
            Response.Builder()
                .request(chain.request())
                .protocol(Protocol.HTTP_1_1)
                .code(403)
                .message("Forbidden")
                .body("""{"ok":false,"code":"MAIN_SESSION_NOT_AUTHORIZED","message":"h::grok::u::bot_secret"}""".toResponseBody())
                .build()
        }.build()
        val wireErr = assertThrows(HubRejected::class.java) {
            HttpsHub(okHttp).requestWithMethod(
                HubProfile("h", "u", "User", "https://hub.example.com"),
                "PATCH",
                "directory/bots/h::grok::u::bot_secret",
                "tok",
                buildJsonObject { put("mainSessionDirectDmAuthorized", true) },
                "idem-1",
                1000L
            )
        }
        assertFalse(wireErr is HubAuthRejected)
        assertEquals("MAIN_SESSION_NOT_AUTHORIZED", wireErr.errorCode)
        val renderedWire = describeHubFailure(wireErr)
        assertEquals(tr("该 Bot 尚未开启主会话跨端直聊授权，需在 Mac 端逐 Bot 开启。"), renderedWire)
        assertFalse(renderedWire.contains("::"))
        assertFalse(renderedWire.contains("bot_secret"))

        // capability_restricted receipt with MAIN_SESSION_NOT_AUTHORIZED maps to honest main-session copy.
        val grok = route("grok-receipt")
        bots += localGrokBotJson(grok, "Grok", authorized = true, authVersion = 1L)
        chats += buildJsonObject {
            put("conversationId", "dm_rcpt")
            put("title", "Grok")
            put("unreadCount", 0)
            put("kind", "dm")
            put("primaryBotRoute", Json.encodeToJsonElement(grok))
            put("lastActivityAtMs", 1000L)
        }
        val c = client()
        c.refreshBots()
        messageReceiptOverride = {
            buildJsonObject {
                putJsonArray("routingReceipts") {
                    addJsonObject {
                        put("routeKey", grok.wireKey)
                        put("deliveryStatus", "capability_restricted")
                        put("errorCode", "MAIN_SESSION_NOT_AUTHORIZED")
                        put("errorMessage", "Internal route h::grok::u::grok-receipt")
                    }
                }
            }
        }
        c.enqueue("dm_rcpt", "hi")
        c.sync("dm_rcpt")
        val notice = c.nodeNotice.orEmpty()
        assertEquals("消息已保存，但该 Bot 尚未开启主会话跨端直聊授权，需在 Mac 端逐 Bot 开启。", notice)
        assertTrue(UiText.tr(notice, AppLanguage.EN) != notice)
        assertFalse(notice.contains("::"))
    }

    @Test fun mainSessionCancelCopyQuoteDropNoticeLegacyHistoryNoticeAndOfflineEditBoundary() {
        // 1. Main-session cancel copy honestly tells users Grok may still complete and keep the message.
        val mainInterrupted = RelayJobSnapshot(
            jobId = "grj_1",
            conversationId = "dm_1",
            state = "cancelled",
            sessionKind = "main",
            cancellationOutcome = "remote_interrupted"
        )
        val mainAborted = mainInterrupted.copy(cancellationOutcome = "local_wait_aborted")
        val mainQueuedCancelled = mainInterrupted.copy(cancellationOutcome = "queued_cancelled")
        assertEquals(tr("已请求中断（Grok 可能仍会完成并保留这条消息）"), describeRelayJobStatus(mainInterrupted))
        assertEquals(tr("已停止等待（Grok 可能仍会完成并保留这条消息）"), describeRelayJobStatus(mainAborted))
        assertEquals(tr("已从离线队列取消（未发送）"), describeRelayJobStatus(mainQueuedCancelled))

        // 2. Quote-drop hint applies ONLY to main-session DMs when a quote/reply is present.
        assertNotNull(mainSessionQuoteDropNotice(isMainSessionDm = true, hasQuote = true))
        assertNull(mainSessionQuoteDropNotice(isMainSessionDm = true, hasQuote = false))
        assertNull(mainSessionQuoteDropNotice(isMainSessionDm = false, hasQuote = true))

        // 3. Unsynced desktop legacy history notice shows for empty or no-bot-reply local DMs, never for cloud DMs.
        val emptyNotice = unsyncedDesktopHistoryNotice(isDesktopLocalDm = true, messages = emptyList())
        assertEquals(
            tr("此为跨端同步会话；桌面端既有本机历史默认仅保留在原设备（未经授权不自动上传）。此后在同步会话内发送的新消息将在跨端实时同步。"),
            emptyNotice
        )
        val userOnly = listOf(buildJsonObject {
            put("messageId", "m1"); put("authorKind", "human"); put("status", "active")
        })
        assertNotNull(unsyncedDesktopHistoryNotice(isDesktopLocalDm = true, messages = userOnly))
        val withBotReply = userOnly + buildJsonObject {
            put("messageId", "m2"); put("authorKind", "bot"); put("status", "active")
        }
        assertNull(unsyncedDesktopHistoryNotice(isDesktopLocalDm = true, messages = withBotReply))
        assertNull(unsyncedDesktopHistoryNotice(isDesktopLocalDm = false, messages = emptyList()))

        // 4. Offline-queued message edit boundary (`cancelQueuedOfflineJobsBeforeEdit`):
        //    cold-reloaded client queries `/relay-jobs`, finds matching `queued_offline` job by `sourceMessageId`,
        //    cancels it before editing, tolerates 409 RUN_ALREADY_TERMINAL, and fails closed on 500.
        val grok = route("grok-edit")
        bots += localGrokBotJson(grok, "Grok", authorized = true, authVersion = 1L, nodeOnline = false)
        chats += buildJsonObject {
            put("conversationId", "dm_edit")
            put("title", "Grok")
            put("unreadCount", 0)
            put("kind", "dm")
            put("primaryBotRoute", Json.encodeToJsonElement(grok))
            put("lastActivityAtMs", 1000L)
        }
        val c = client()
        c.refreshBots()

        relayJobsResponse += buildJsonObject {
            put("jobId", "grj_offline_edit_1")
            put("conversationId", "dm_edit")
            put("sourceMessageId", "msg_edit_target")
            put("sessionKind", "main")
            put("state", "queued_offline")
            put("updatedAtMs", 1000L)
        }
        val cancelled = c.cancelQueuedOfflineJobsBeforeEdit("dm_edit", "msg_edit_target")
        assertEquals(listOf("grj_offline_edit_1"), cancelled.map { it.jobId })
        assertEquals(listOf("dm_edit" to "grj_offline_edit_1"), cancelledJobs)

        // Tolerates 409 RUN_ALREADY_TERMINAL cleanly.
        val c2 = client()
        c2.refreshBots()
        cancelOverride = { _, _ -> throw HubRejected(409, "RUN_ALREADY_TERMINAL", "Already done") }
        assertTrue(c2.cancelQueuedOfflineJobsBeforeEdit("dm_edit", "msg_edit_target").isEmpty())

        // Fails closed when cancel returns 500 (never silently leaves a stale pre-edit queued job).
        val c3 = client()
        c3.refreshBots()
        cancelOverride = { _, _ -> throw HubRejected(500, "INTERNAL", "db busy") }
        assertEquals(500, assertThrows(HubRejected::class.java) {
            c3.cancelQueuedOfflineJobsBeforeEdit("dm_edit", "msg_edit_target")
        }.status)
    }

    @Test fun oldHubOmittedAuthFieldsAndNonOwnerOnlyVisibilityScopeFailClosed() {
        val omittedBoth = route("grok-old-hub")
        val missingScope = route("grok-no-scope")
        val blankScope = route("grok-blank-scope")
        val customScope = route("grok-custom-scope")

        // 1. Old Hub omitting BOTH mainSessionDirectDmAuthorized and visibilityScope (claiming local_online)
        //    MUST fail closed on Android (`RHEA-946` P1-1).
        bots += listOf(
            buildJsonObject {
                put("route", Json.encodeToJsonElement(omittedBoth))
                put("displayName", "OldHub Grok")
                put("enabled", true)
                put("onlineStatus", "online")
                put("locality", "desktop_local_node")
                put("executionNodeId", "mac-1")
            },
            buildJsonObject {
                put("route", Json.encodeToJsonElement(missingScope))
                put("displayName", "NoScope Grok")
                put("enabled", true)
                put("onlineStatus", "online")
                put("locality", "desktop_local_node")
                put("executionNodeId", "mac-1")
                put("mainSessionDirectDmAuthorized", true)
                put("mainSessionAuthVersion", 1)
            },
            buildJsonObject {
                put("route", Json.encodeToJsonElement(blankScope))
                put("displayName", "BlankScope Grok")
                put("enabled", true)
                put("onlineStatus", "online")
                put("locality", "desktop_local_node")
                put("executionNodeId", "mac-1")
                put("visibilityScope", "   ")
                put("mainSessionDirectDmAuthorized", true)
                put("mainSessionAuthVersion", 1)
            },
            buildJsonObject {
                put("route", Json.encodeToJsonElement(customScope))
                put("displayName", "TeamScope Grok")
                put("enabled", true)
                put("onlineStatus", "online")
                put("locality", "desktop_local_node")
                put("executionNodeId", "mac-1")
                put("visibilityScope", "team_shared")
                put("mainSessionDirectDmAuthorized", true)
                put("mainSessionAuthVersion", 1)
            }
        )
        for (r in listOf(omittedBoth, missingScope, blankScope, customScope)) {
            availabilityOverrides[r.key] = buildJsonObject {
                put("directDmAvailable", true)
                put("directDmExecutionCapability", "remote_isolated_relay")
                put("directDmState", "local_online")
                put("isAvailable", false)
            }
        }
        chats += buildJsonObject {
            put("conversationId", "dm_old_hub")
            put("title", "OldHub Grok")
            put("unreadCount", 0)
            put("kind", "dm")
            put("primaryBotRoute", Json.encodeToJsonElement(omittedBoth))
            put("lastActivityAtMs", 1000L)
        }

        val c = client()
        c.refreshBots()
        val byKey = c.state.botList!!.bots.associateBy { it.route.key }
        for (r in listOf(omittedBoth, missingScope, blankScope, customScope)) {
            val b = byKey.getValue(r.key)
            assertEquals("Expected fail-closed for ${r.bot}", DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED, b.directDmStatus())
            assertFalse("Must not be available for ${r.bot}", b.available)
            assertFalse("Must not be authorized for ${r.bot}", b.isMainSessionAuthorized())
            assertFalse("Must not report owner_only for ${r.bot}", b.isPrivateVisibilityScope())
            assertFalse("Must not allow openDirectDm for ${r.bot}", b.canOpenDirectDm())
            assertNull("Must not report session kind for ${r.bot}", b.resolvedSessionKind())
            assertThrows(MainSessionAuthRequired::class.java) { c.openDirectDm(r) }
        }
        // Missing/blank scope should NOT mislabel as shared workspace; explicit non-owner_only scope SHOULD.
        assertFalse(byKey.getValue(omittedBoth.key).isSharedVisibilityScope())
        assertFalse(byKey.getValue(missingScope.key).isSharedVisibilityScope())
        assertFalse(byKey.getValue(blankScope.key).isSharedVisibilityScope())
        assertTrue(byKey.getValue(customScope.key).isSharedVisibilityScope())
        assertEquals(tr("需在 Mac 端开启主会话直聊授权"), mainSessionAuthDialogTitle(byKey.getValue(omittedBoth.key)))
        assertEquals(tr("共享范围不支持主会话直聊"), mainSessionAuthDialogTitle(byKey.getValue(customScope.key)))

        paths.clear()
        assertThrows(MainSessionAuthRequired::class.java) { c.enqueue("dm_old_hub", "must not send") }
        assertTrue(paths.isEmpty())

        // 2. Fallback to `/directory/bots` (when `/availability` returns 404) ALSO fails closed.
        availabilityMissing = true
        val legacyClient = client()
        legacyClient.refreshBots()
        val legacyBot = legacyClient.state.botList!!.bots.single { it.route == omittedBoth }
        assertEquals(DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED, legacyBot.directDmStatus())
        assertFalse(legacyBot.available)
        availabilityMissing = false

        // 3. Direct HubBot construction with null auth/scope also fails closed.
        val directNullAuth = HubBot(
            route = omittedBoth,
            name = "Grok",
            nodeId = "mac-1",
            available = true,
            visibilityScope = "owner_only",
            mainSessionDirectDmAuthorized = null
        )
        val directNullScope = HubBot(
            route = missingScope,
            name = "Grok",
            nodeId = "mac-1",
            available = true,
            visibilityScope = null,
            mainSessionDirectDmAuthorized = true
        )
        assertEquals(DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED, directNullAuth.directDmStatus())
        assertEquals(DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED, directNullScope.directDmStatus())
    }

    @Test fun revokeAndRefreshPruneOutboxQueueAndReauthNeverReplaysPreRevokeMessage() {
        val grok = route("grok-outbox")
        val cloud = route("gem-cloud", provider = "gemini")
        bots += listOf(
            localGrokBotJson(grok, "Grok", authorized = true, authVersion = 2L),
            buildJsonObject {
                put("route", Json.encodeToJsonElement(cloud))
                put("displayName", "Gemini Cloud")
                put("enabled", true)
                put("onlineStatus", "online")
                put("locality", "cloud_bot")
                put("groupId", "g1")
            }
        )
        availabilityOverrides[cloud.key] = buildJsonObject {
            put("directDmAvailable", true)
            put("directDmExecutionCapability", "cloud_direct")
            put("directDmState", "cloud_ready")
            put("isAvailable", true)
        }

        val c = client()
        c.refreshBots()
        val grokDm = c.openDirectDm(grok)
        val cloudDm = c.openDirectDm(cloud)

        // Queue messages while offline: one for local Grok, one for unrelated Cloud Gemini.
        c.enqueue(grokDm.conversationId, "pre-revoke secret")
        c.enqueue(cloudDm.conversationId, "cloud stays safe")
        assertEquals(2, c.state.queue.size)

        // 1. Android revoke immediately prunes Grok's queued message while keeping Cloud's queued message.
        c.revokeMainSessionDirectDmAuth(grok)
        assertEquals(listOf(cloudDm.conversationId), c.state.queue.map { it.room })
        assertEquals("该 Bot 的主会话跨端直聊授权已撤销，已清理该会话未发送的待发消息。", c.nodeNotice)
        assertTrue(UiText.tr(c.nodeNotice!!, AppLanguage.EN) != c.nodeNotice!!)

        // 2. Even after Mac re-authorizes with a strictly newer version, sync() NEVER replays "pre-revoke secret".
        bots[0] = localGrokBotJson(grok, "Grok", authorized = true, authVersion = 4L)
        c.refreshBots()
        sentMessages.clear()
        c.sync(cloudDm.conversationId)
        assertEquals(listOf(cloudDm.conversationId to "cloud stays safe"), sentMessages)
        assertTrue(c.state.queue.isEmpty())

        // 3. Remote revocation on Mac (without Android revoke call) also prunes queued outbox on refreshBots().
        c.enqueue(grokDm.conversationId, "queued before remote mac revoke")
        c.enqueue(cloudDm.conversationId, "second cloud msg")
        bots[0] = localGrokBotJson(grok, "Grok", authorized = false, authVersion = 5L)
        c.refreshBots()
        assertEquals(listOf(cloudDm.conversationId), c.state.queue.map { it.room })
        sentMessages.clear()
        c.sync(cloudDm.conversationId)
        assertEquals(listOf(cloudDm.conversationId to "second cloud msg"), sentMessages)
    }

    @Test fun nonCanonicalDmRejectedAndSingleMessage403IsolatedWithoutBlockingOtherRooms() {
        val grok = route("grok-canon")
        val cloud = route("gem-other", provider = "gemini")
        bots += listOf(
            localGrokBotJson(grok, "Grok", authorized = true, authVersion = 2L),
            buildJsonObject {
                put("route", Json.encodeToJsonElement(cloud))
                put("displayName", "Gemini")
                put("enabled", true)
                put("onlineStatus", "online")
                put("locality", "cloud_bot")
                put("groupId", "g1")
            }
        )
        availabilityOverrides[cloud.key] = buildJsonObject {
            put("directDmAvailable", true)
            put("directDmExecutionCapability", "cloud_direct")
            put("directDmState", "cloud_ready")
            put("isAvailable", true)
        }
        // Previews intentionally omit `directDmCanonical` (matching real Rust Hub `hub_state.rs:9107-9123`).
        chats += listOf(
            buildJsonObject {
                put("conversationId", "dm_non_canonical")
                put("title", "Legacy Grok DM")
                put("unreadCount", 0)
                put("kind", "dm")
                put("primaryBotRoute", Json.encodeToJsonElement(grok))
                put("lastActivityAtMs", 900L)
            },
            buildJsonObject {
                put("conversationId", "dm_canonical")
                put("title", "Grok")
                put("unreadCount", 0)
                put("kind", "dm")
                put("primaryBotRoute", Json.encodeToJsonElement(grok))
                put("lastActivityAtMs", 1000L)
            },
            buildJsonObject {
                put("conversationId", "dm_cloud")
                put("title", "Gemini")
                put("unreadCount", 0)
                put("kind", "dm")
                put("primaryBotRoute", Json.encodeToJsonElement(cloud))
                put("lastActivityAtMs", 1000L)
            }
        )
        // Server's authoritative canonical DM for `grok` is `dm_canonical`.
        directConversations[grok.wireKey] = "dm_canonical"

        val c = client()
        c.refreshBots()
        // Authoritatively resolve canonical DM via POST /conversations/direct first.
        assertEquals("dm_canonical", c.openDirectDm(grok).conversationId)
        assertEquals("dm_canonical", c.state.canonicalDirectDmRooms[grok.key])

        // 1. Non-canonical DM is rejected on enqueue both directly and via @mention once canonical ID is known.
        val directErr = assertThrows(HubRejected::class.java) {
            c.enqueue("dm_non_canonical", "must fail")
        }
        assertEquals(403, directErr.status)
        assertEquals("MAIN_SESSION_AUTOMATION_FORBIDDEN", directErr.errorCode)
        val mentionErr = assertThrows(HubRejected::class.java) {
            c.enqueue("dm_non_canonical", "must fail @grok", mentions = listOf(grok))
        }
        assertEquals(403, mentionErr.status)
        assertEquals("MAIN_SESSION_AUTOMATION_FORBIDDEN", mentionErr.errorCode)

        // 2. Pre-existing non-canonical queued item in state.queue is dropped by sync() without blocking dm_cloud.
        val preSeeded = HubClient(
            initial = c.state.copy(
                queue = listOf(
                    Pending("dm_non_canonical", "stale non-canonical"),
                    Pending("dm_cloud", "cloud passes")
                )
            ),
            port = port,
            version = "0.28.0",
            now = { 1000L }
        ) { saved = it }
        sentMessages.clear()
        preSeeded.sync("dm_cloud")
        assertEquals(listOf("dm_cloud" to "cloud passes"), sentMessages)
        assertTrue(preSeeded.state.queue.isEmpty())

        // 3. Server 403 MAIN_SESSION_AUTH_REVOKED on dm_canonical isolates ONLY that message, preserves draft, and sends dm_cloud.
        c.enqueue("dm_canonical", "hit 403 on server")
        c.enqueue("dm_cloud", "cloud still delivers")
        sentMessages.clear()
        messageSendOverride = { roomId, _ ->
            if (roomId == "dm_canonical") {
                throw HubRejected(403, "MAIN_SESSION_AUTH_REVOKED", "Revoked for h::grok::u::grok-canon")
            }
            null
        }
        c.sync("dm_cloud")
        messageSendOverride = null
        assertEquals(listOf("dm_cloud" to "cloud still delivers"), sentMessages)
        assertTrue("403 message must be removed so it cannot poison outbox", c.state.queue.isEmpty())
        assertEquals("该 Bot 的主会话跨端直聊授权已被撤销，当前任务已停止。", c.nodeNotice)
        assertEquals("hit 403 on server", c.consumeRejectedDraft("dm_canonical"))
        assertNull(c.consumeRejectedDraft("dm_canonical"))
        assertFalse(c.nodeNotice!!.contains("::"))
    }

    @Test fun coldStartUnknownGrokFailsClosedAndConflatedConfigChangedNeverStarved() {
        val ownGrok = route("grok-cold")
        val cloudGrok = HubBot(route = route("grok-cloud"), name = "Cloud Grok", nodeId = null, available = true)
        val dmPreview = buildJsonObject {
            put("conversationId", "dm_cold")
            put("title", "Grok")
            put("unreadCount", 0)
            put("kind", "dm")
            put("primaryBotRoute", Json.encodeToJsonElement(ownGrok))
            put("lastActivityAtMs", 1000L)
        }
        val groupPreview = buildJsonObject {
            put("conversationId", "grp_cold")
            put("title", "Group")
            put("unreadCount", 0)
            put("kind", "group")
            put("lastActivityAtMs", 1000L)
        }
        chats += listOf(dmPreview, groupPreview)

        // Cold client with botList == null (before refreshBots completes).
        val cold = HubClient(
            initial = HubState(
                profile = HubProfile("h", "u", "User u", "https://example.org"),
                grant = Grant("dev-u", "fp-u", "tok-u", "ref-u", 900_000, syncWrite = true),
                previews = JsonArray(listOf(dmPreview, groupPreview)),
                botList = null
            ),
            port = port,
            version = "0.28.0",
            now = { 1000L }
        ) { saved = it }

        paths.clear()
        assertThrows(MainSessionAuthRequired::class.java) { cold.openDirectDm(ownGrok) }
        assertThrows(MainSessionAuthRequired::class.java) { cold.enqueue("dm_cold", "cold dm") }
        val grpErr = assertThrows(HubRejected::class.java) {
            cold.enqueue("grp_cold", "cold group @grok", mentions = listOf(ownGrok))
        }
        assertEquals(403, grpErr.status)
        assertEquals("MAIN_SESSION_AUTOMATION_FORBIDDEN", grpErr.errorCode)
        assertTrue("Cold-start guards must not emit network calls", paths.isEmpty())

        // Cold-start sync() with a pre-seeded queued Grok DM refuses to send while botList == null.
        val coldWithQueue = HubClient(
            initial = cold.state.copy(queue = listOf(Pending("dm_cold", "unverified cold msg"))),
            port = port,
            version = "0.28.0",
            now = { 1000L }
        ) { saved = it }
        sentMessages.clear()
        coldWithQueue.sync("dm_cold")
        assertTrue("Cold-start sync must not transmit unverified Grok DM", sentMessages.isEmpty())
        assertEquals("正在核验 Bot 授权状态，暂未发送待发消息。", coldWithQueue.nodeNotice)
        assertTrue(UiText.tr(coldWithQueue.nodeNotice!!, AppLanguage.EN) != coldWithQueue.nodeNotice!!)

        // UI-level cold-start composer & group mention guards (`RHEA-946` P2-1).
        assertTrue(isMainSessionDmComposerBlocked(dmPreview, ownGrok, dmBot = null))
        assertFalse(isMainSessionDmComposerBlocked(dmPreview, ownGrok, dmBot = cloudGrok))
        assertTrue(isGroupMentionExcludedForMainSession(isGroupRoom = true, route = ownGrok, knownBot = null))
        assertFalse(isGroupMentionExcludedForMainSession(isGroupRoom = true, route = cloudGrok.route, knownBot = cloudGrok))

        // Conflated stream channel with independent configDirty never starves CONFIG_CHANGED (`RHEA-946` P2-2).
        val roomDirty = AtomicBoolean(false)
        val configDirty = AtomicBoolean(false)
        configDirty.set(true)
        roomDirty.set(true)
        assertEquals(
            StreamSyncAction.SYNC_ROOM_AND_REFRESH_CONFIG,
            consumeStreamSyncAction(StreamSignal.EVENT, roomDirty, configDirty)
        )
        assertFalse(roomDirty.get())
        assertFalse(configDirty.get())

        configDirty.set(true)
        assertEquals(
            StreamSyncAction.REFRESH_CONFIG,
            consumeStreamSyncAction(StreamSignal.RELAY_PROGRESS, roomDirty, configDirty)
        )
        assertFalse(configDirty.get())

        configDirty.set(true)
        roomDirty.set(true)
        assertEquals(
            StreamSyncAction.SYNC_ROOM_AND_REFRESH_CONFIG,
            consumeStreamSyncAction(StreamSignal.RELAY_PROGRESS, roomDirty, configDirty)
        )
        assertFalse(roomDirty.get())
        assertFalse(configDirty.get())

        // Revoke IOException copy honestly tells user revocation could not be confirmed (`RHEA-946` P2-4).
        val revokeIoText = describeMainSessionRevokeFailure(IOException("reset h::grok::u::grok-cold"))
        assertEquals(tr("未能确认是否已撤销，请刷新后重试。"), revokeIoText)
        assertFalse(revokeIoText.contains("待发队列"))
        assertFalse(revokeIoText.contains("::"))
        assertTrue(UiText.tr("未能确认是否已撤销，请刷新后重试。", AppLanguage.EN) != "未能确认是否已撤销，请刷新后重试。")
        assertTrue(UiText.tr("未能确认是否已撤销，请刷新后重试。", AppLanguage.JA) != "未能确认是否已撤销，请刷新后重试。")
        assertTrue(UiText.tr("未能确认是否已撤销，请刷新后重试。", AppLanguage.KO) != "未能确认是否已撤销，请刷新后重试。")
    }

    @Test fun crossAccountSwitchIsolatesRevokedFloorsBotListAndOutbox() {
        val grokA = route("grok-a", account = "acct-a")
        val grokB = route("grok-b", account = "acct-b")
        bots += listOf(
            localGrokBotJson(grokA, "Grok A", authorized = true, authVersion = 2L),
            localGrokBotJson(grokB, "Grok B", authorized = true, authVersion = 1L)
        )

        val clientA = client(account = "acct-a")
        val clientB = client(account = "acct-b")
        clientA.refreshBots()
        clientB.refreshBots()

        val dmA = clientA.openDirectDm(grokA)
        val dmB = clientB.openDirectDm(grokB)
        clientA.enqueue(dmA.conversationId, "acct-a queued")
        clientB.enqueue(dmB.conversationId, "acct-b queued")

        // Revoke on Account A -> prunes Account A's queue & sets floor on Account A ONLY.
        clientA.revokeMainSessionDirectDmAuth(grokA)
        assertTrue(clientA.state.queue.isEmpty())
        assertEquals(3L, clientA.state.revokedMainSessionVersions[grokA.key])

        // Switch to Account B -> zero state bleed from Account A; Account B stays authorized and sends cleanly.
        assertTrue(clientB.state.revokedMainSessionVersions.isEmpty())
        assertEquals(listOf(grokB), clientB.state.botList!!.bots.map { it.route })
        assertEquals(DirectDmStatus.READY, clientB.state.botList!!.bots.single().directDmStatus())
        assertEquals(1, clientB.state.queue.size)
        sentMessages.clear()
        clientB.sync(dmB.conversationId)
        assertEquals(listOf(dmB.conversationId to "acct-b queued"), sentMessages)

        // Switching back to Account A keeps Account A's revoked floor intact and sees zero Account B bots.
        assertEquals(listOf(grokA), clientA.state.botList!!.bots.map { it.route })
        assertEquals(DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED, clientA.state.botList!!.bots.single().directDmStatus())
        assertEquals(3L, clientA.state.revokedMainSessionVersions[grokA.key])
    }

    // --- Round 2 P1 + N1~N6 regression suite (`RHEA-947`) ---
    // Every `conversations/previews` fixture below strictly omits `directDmCanonical` (matching real Rust Hub).

    @Test fun cachedHistoryFalseUpgradedByOtherDeviceSendsWithoutFalseReject() {
        val grok = route("grok-upgraded")
        bots += localGrokBotJson(grok, "Grok", authorized = true, authVersion = 2L)
        // Preview has NO directDmCanonical field (real Rust Hub contract).
        chats += buildJsonObject {
            put("conversationId", "dm_legacy_upgraded")
            put("hubId", "h")
            put("accountId", "u")
            put("title", "Grok")
            put("unreadCount", 0)
            put("kind", "dm")
            put("primaryBotRoute", Json.encodeToJsonElement(grok))
            put("pinned", false)
            put("lastActivityAtMs", 1000L)
        }
        // Hub upgraded `dm_legacy_upgraded` in place when Mac/Web opened it (same conversationId, zero events).
        directConversations[grok.wireKey] = "dm_legacy_upgraded"

        val base = client()
        base.refreshBots()
        // Seed stale `state.history` containing `directDmCanonical=false` from before the other device upgraded it.
        val staleHistory = buildJsonObject {
            put("conversation", buildJsonObject {
                put("conversationId", "dm_legacy_upgraded")
                put("hubId", "h")
                put("accountId", "u")
                put("kind", "dm")
                put("directDmCanonical", false)
                put("primaryBotRoute", Json.encodeToJsonElement(grok))
            })
            put("resumeCursor", "cur_old")
            put("cachedAt", 1000L)
            putJsonArray("messages") {}
        }
        val c = HubClient(
            initial = base.state.copy(history = mapOf("dm_legacy_upgraded" to staleHistory)),
            port = port,
            version = "0.28.0",
            now = { 1000L }
        ) { saved = it }

        // Sending MUST NOT fail closed on stale cached `false`; sync() re-confirms via /conversations/direct,
        // updates BOTH canonicalDirectDmRooms and state.history, and sends cleanly.
        sentMessages.clear()
        c.enqueue("dm_legacy_upgraded", "hello after Mac upgrade")
        assertEquals(1, c.state.queue.size)
        c.sync("dm_legacy_upgraded")

        assertEquals(listOf("dm_legacy_upgraded" to "hello after Mac upgrade"), sentMessages)
        assertTrue(c.state.queue.isEmpty())
        assertEquals("dm_legacy_upgraded", c.state.canonicalDirectDmRooms[grok.key])
        val upgradedConv = c.state.history["dm_legacy_upgraded"]!!.getValue("conversation").jsonObject
        assertEquals(JsonPrimitive(true), upgradedConv["directDmCanonical"])
    }

    @Test fun legacyOnlyNonCanonicalDmOpensViaOpenDirectDmFromHomeAndSends() {
        val grok = route("grok-legacy-only")
        bots += localGrokBotJson(grok, "Grok", authorized = true, authVersion = 2L)
        // Only a single legacy DM exists in previews (NO directDmCanonical field).
        chats += buildJsonObject {
            put("conversationId", "dm_old_only")
            put("hubId", "h")
            put("accountId", "u")
            put("title", "Grok")
            put("unreadCount", 0)
            put("kind", "dm")
            put("primaryBotRoute", Json.encodeToJsonElement(grok))
            put("pinned", false)
            put("lastActivityAtMs", 1000L)
        }

        val c = client()
        c.refreshBots()

        // Before openDirectDm has confirmed canonical status, Home MUST route through OPEN_DM (not direct HUB bypass).
        val homeBefore = hubHome(c.state, emptyList())!!
        val rowBefore = homeBefore.all.single { it.hub?.route == grok }
        assertTrue(rowBefore.needsCanonicalDirectDmUpgrade())
        assertEquals(HomeTarget.OPEN_DM, rowBefore.target(canSend = false))

        // Home opens via idempotent openDirectDm -> Hub upgrades `dm_old_only` in place and returns canonical ID.
        val opened = c.openDirectDm(grok, title = "Grok")
        assertEquals("dm_old_only", opened.conversationId)
        assertEquals("dm_old_only", c.state.canonicalDirectDmRooms[grok.key])

        // Once confirmed canonical, Home routes directly to HUB and sending succeeds cleanly.
        val homeAfter = hubHome(c.state, emptyList())!!
        val rowAfter = homeAfter.all.single { it.hub?.route == grok }
        assertFalse(rowAfter.needsCanonicalDirectDmUpgrade())
        assertEquals(HomeTarget.HUB, rowAfter.target(canSend = false))

        sentMessages.clear()
        c.enqueue(opened.conversationId, "first message after home upgrade")
        c.sync(opened.conversationId)
        assertEquals(listOf("dm_old_only" to "first message after home upgrade"), sentMessages)
        assertTrue(c.state.queue.isEmpty())
    }

    @Test fun dualDmsPinnedOrNewerLegacyDoesNotRejectCanonicalOrPruneItsOutbox() {
        val grok = route("grok-dual-dm")
        bots += localGrokBotJson(grok, "Grok", authorized = true, authVersion = 2L)
        // Two DMs for the same Bot in previews (NO directDmCanonical field):
        // - `dm_canonical_first` is older & unpinned, yet is the Hub's true canonical DM (first match in Hub).
        // - `dm_legacy_pinned` is pinned & much newer, so Android `readChats` selects `dm_legacy_pinned`.
        chats += listOf(
            buildJsonObject {
                put("conversationId", "dm_canonical_first")
                put("hubId", "h")
                put("accountId", "u")
                put("title", "Grok")
                put("unreadCount", 0)
                put("kind", "dm")
                put("primaryBotRoute", Json.encodeToJsonElement(grok))
                put("pinned", false)
                put("lastActivityAtMs", 1000L)
            },
            buildJsonObject {
                put("conversationId", "dm_legacy_pinned")
                put("hubId", "h")
                put("accountId", "u")
                put("title", "Grok Pinned Old")
                put("unreadCount", 0)
                put("kind", "dm")
                put("primaryBotRoute", Json.encodeToJsonElement(grok))
                put("pinned", true)
                put("lastActivityAtMs", 9999L)
            }
        )
        directConversations[grok.wireKey] = "dm_canonical_first"

        val c = client()
        c.refreshBots()
        // Confirm `readChats` picked the pinned legacy room (disagreeing with Hub's canonical room!).
        assertEquals("dm_legacy_pinned", c.state.botList!!.chats[grok.key]?.room)
        // Home MUST still route through OPEN_DM so tapping enters `dm_canonical_first`, not `dm_legacy_pinned`.
        val homeRow = hubHome(c.state, emptyList())!!.all.single { it.hub?.route == grok }
        assertEquals(HomeTarget.OPEN_DM, homeRow.target(canSend = false))

        // Enqueue in the true canonical DM -> MUST NOT be rejected by `readChats` mismatch!
        c.enqueue("dm_canonical_first", "real canonical message")
        assertEquals(1, c.state.queue.size)

        // refreshBots() MUST NOT prune the queued message in `dm_canonical_first` based on `readChats`!
        c.refreshBots()
        assertEquals(listOf("dm_canonical_first"), c.state.queue.map { it.room })

        // sync() confirms canonical via /conversations/direct -> sends `dm_canonical_first` cleanly!
        sentMessages.clear()
        c.sync("dm_canonical_first")
        assertEquals(listOf("dm_canonical_first" to "real canonical message"), sentMessages)
        assertTrue(c.state.queue.isEmpty())
        assertEquals("dm_canonical_first", c.state.canonicalDirectDmRooms[grok.key])

        // Now that authoritative canonical ID is known, sending in `dm_legacy_pinned` IS rejected fail-closed.
        val nonCanonErr = assertThrows(HubRejected::class.java) {
            c.enqueue("dm_legacy_pinned", "must reject pinned legacy")
        }
        assertEquals(403, nonCanonErr.status)
        assertEquals("MAIN_SESSION_AUTOMATION_FORBIDDEN", nonCanonErr.errorCode)
    }

    @Test fun round2P2MatrixCoversSubtitleAuthVersionChangeSecretRejectedPeerCloudMentionAndPruneNotices() {
        val grok = route("grok-p2")
        val cloud = route("gem-p2", provider = "gemini")
        val peerCloudGrok = route("peer-cloud-grok", account = "colleague", provider = "grok")
        bots += listOf(
            localGrokBotJson(grok, "Grok", authorized = true, authVersion = 2L),
            buildJsonObject {
                put("route", Json.encodeToJsonElement(cloud))
                put("displayName", "Gemini")
                put("enabled", true)
                put("onlineStatus", "online")
                put("locality", "cloud_bot")
                put("groupId", "g1")
            }
        )
        availabilityOverrides[cloud.key] = buildJsonObject {
            put("directDmAvailable", true)
            put("directDmExecutionCapability", "cloud_direct")
            put("directDmState", "cloud_ready")
            put("isAvailable", true)
        }
        chats += buildJsonObject {
            put("conversationId", "grp_shared")
            put("hubId", "h")
            put("accountId", "u")
            put("title", "Team Group")
            put("unreadCount", 0)
            put("kind", "group")
            put("lastActivityAtMs", 1000L)
        }

        // N1: Home row subtitle for old Hub omitting visibilityScope shows Mac guidance (not shared workspace).
        val oldHubNullScope = HubBot(
            route = route("grok-old"),
            name = "OldGrok",
            nodeId = "mac-1",
            available = false,
            directDmState = "main_session_auth_required",
            visibilityScope = null,
            mainSessionDirectDmAuthorized = null
        )
        val sharedScopeBot = oldHubNullScope.copy(route = route("grok-sh"), visibilityScope = "shared_workspace")
        val hubHomeState = HubHomeState(loaded = true, hub = client().state, stale = false)
        assertEquals(tr("需在 Mac 端开启主会话直聊授权"), homeRowIdleSubtitle(HomeBot(oldHubNullScope, null), hubHomeState))
        assertEquals(tr("共享范围不支持主会话直聊"), homeRowIdleSubtitle(HomeBot(sharedScopeBot, null), hubHomeState))

        // N2: Offline Mac revoke (v2->v3) + re-authorize (v3->v4) without Android ever seeing v3:
        // queued message captured authVersion=2L -> pruned on refreshBots() with version-change notice, NEVER replayed!
        val c = client()
        c.refreshBots()
        val grokDm = c.openDirectDm(grok)
        val cloudDm = c.openDirectDm(cloud)

        c.enqueue(grokDm.conversationId, "queued under v2 before offline revoke+reauth")
        assertEquals(2L, c.state.queue.single().mainSessionAuthVersion)
        c.enqueue(cloudDm.conversationId, "cloud unaffected")

        // Server jumps straight from v2 -> v4 (Mac revoked v3 and re-authorized v4 while phone was offline).
        bots[0] = localGrokBotJson(grok, "Grok", authorized = true, authVersion = 4L)
        c.refreshBots()
        assertEquals(listOf(cloudDm.conversationId), c.state.queue.map { it.room })
        assertEquals("该 Bot 的主会话跨端直聊授权版本已变更，已清理旧授权期间未发送的待发消息。", c.nodeNotice)
        assertTrue(UiText.tr(c.nodeNotice!!, AppLanguage.EN) != c.nodeNotice!!)
        assertTrue(UiText.tr(c.nodeNotice!!, AppLanguage.JA) != c.nodeNotice!!)
        assertTrue(UiText.tr(c.nodeNotice!!, AppLanguage.KO) != c.nodeNotice!!)
        sentMessages.clear()
        c.sync(cloudDm.conversationId)
        assertEquals(listOf(cloudDm.conversationId to "cloud unaffected"), sentMessages)

        // N3 + N6: 403 SECRET_REJECTED isolates ONLY the offending message, preserves draft, and sends other room.
        c.enqueue(grokDm.conversationId, "my accidental sk-live-secret")
        c.enqueue(cloudDm.conversationId, "safe cloud message")
        sentMessages.clear()
        messageSendOverride = { roomId, _ ->
            if (roomId == grokDm.conversationId) {
                throw HubRejected(403, "SECRET_REJECTED", "Secret pattern matched in h::grok::u::grok-p2")
            }
            null
        }
        c.sync(cloudDm.conversationId)
        messageSendOverride = null
        assertEquals(listOf(cloudDm.conversationId to "safe cloud message"), sentMessages)
        assertTrue(c.state.queue.isEmpty())
        val secretNotice = c.nodeNotice.orEmpty()
        assertEquals("消息内容包含疑似密钥或敏感凭据，已被服务器拒绝发送，不影响其他会话。", secretNotice)
        assertFalse(secretNotice.contains("::"))
        assertEquals(tr(secretNotice), describeHubFailure(HubRejected(403, "SECRET_REJECTED", "raw h::x")))
        assertTrue(UiText.tr(secretNotice, AppLanguage.EN) != secretNotice)
        assertTrue(UiText.tr(secretNotice, AppLanguage.JA) != secretNotice)
        assertTrue(UiText.tr(secretNotice, AppLanguage.KO) != secretNotice)
        assertEquals("my accidental sk-live-secret", c.consumeRejectedDraft(grokDm.conversationId))
        assertNull(c.consumeRejectedDraft(grokDm.conversationId))

        // N4: Once botList is loaded, group @mention of another member's cloud Grok is NOT misblocked locally,
        // while own-account unknown Grok and cold-start remain fail-closed.
        assertFalse(
            isGroupMentionExcludedForMainSession(
                isGroupRoom = true,
                route = peerCloudGrok,
                knownBot = null,
                botListLoaded = true,
                ownAccountId = "u"
            )
        )
        assertTrue(
            isGroupMentionExcludedForMainSession(
                isGroupRoom = true,
                route = route("unknown-own-grok", account = "u"),
                knownBot = null,
                botListLoaded = true,
                ownAccountId = "u"
            )
        )
        assertTrue(
            isGroupMentionExcludedForMainSession(
                isGroupRoom = true,
                route = peerCloudGrok,
                knownBot = null,
                botListLoaded = false,
                ownAccountId = "u"
            )
        )
        c.enqueue("grp_shared", "ask colleague cloud grok", mentions = listOf(peerCloudGrok))
        assertEquals(1, c.state.queue.size)
        sentMessages.clear()
        c.sync("grp_shared")
        assertEquals(listOf("grp_shared" to "ask colleague cloud grok"), sentMessages)

        // N5: Queue pruned for cross-chat @mention gets scope notice (NOT "授权已撤销").
        val seededCrossChat = HubClient(
            initial = c.state.copy(
                queue = listOf(Pending("grp_shared", "bad cross chat", mentions = listOf(grok)))
            ),
            port = port,
            version = "0.28.0",
            now = { 1000L }
        ) { saved = it }
        seededCrossChat.refreshBots()
        assertTrue(seededCrossChat.state.queue.isEmpty())
        assertEquals(
            "该条待发消息因主会话直聊权限或会话范围限制未发送，已从队列移除，不影响其他会话。",
            seededCrossChat.nodeNotice
        )
        assertFalse(seededCrossChat.nodeNotice!!.contains("授权已撤销"))
    }
}
