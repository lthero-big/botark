package com.qybaihe.botark

import com.qybaihe.botark.service.*
import com.qybaihe.botark.ui.screens.HubHomeState
import com.qybaihe.botark.ui.screens.StreamSyncAction
import com.qybaihe.botark.ui.screens.composePostSyncNoticeWithDraftBatch
import com.qybaihe.botark.ui.screens.consumeStreamSyncAction
import com.qybaihe.botark.ui.screens.describeBotCapabilityStatus
import com.qybaihe.botark.ui.screens.describeHubFailure
import com.qybaihe.botark.ui.screens.describeMainSessionRevokeFailure
import com.qybaihe.botark.ui.screens.describeMainSessionStatus
import com.qybaihe.botark.ui.screens.homeRowIdleSubtitle
import com.qybaihe.botark.ui.screens.isGroupMentionExcludedForMainSession
import com.qybaihe.botark.ui.screens.isMainSessionDmComposerBlocked
import com.qybaihe.botark.ui.screens.isRoomComposerInputEnabled
import com.qybaihe.botark.ui.screens.mainSessionAuthDialogTitle
import com.qybaihe.botark.ui.screens.offlineFallbackOpenNotice
import com.qybaihe.botark.ui.screens.restoreRejectedDraftIfAllowed
import com.qybaihe.botark.ui.screens.restoreRejectedDraftTextIfEmpty
import com.qybaihe.botark.ui.screens.shouldAutoRestoreRejectedDraft
import com.qybaihe.botark.ui.screens.updateNoticeAfterDraftRestore
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLException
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
    private var botsReadOverride: ((String) -> JsonObject?)? = null
    private var directDmOverride: ((JsonObject) -> JsonObject?)? = null
    private var sessionsRefreshOverride: (() -> JsonObject?)? = null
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
                    path == "sessions/refresh" -> {
                        sessionsRefreshOverride?.invoke()?.let { custom ->
                            custom.forEach { (k, v) -> put(k, v) }
                            return@buildJsonObject
                        }
                        put("hubId", profile.hubId)
                        put("accountId", profile.accountId)
                        put("accessToken", "tok-${profile.accountId}-refreshed")
                        put("refreshToken", "ref-${profile.accountId}-refreshed")
                        putJsonObject("device") {
                            put("deviceId", "dev-${profile.accountId}")
                            put("accountId", profile.accountId)
                            put("deviceKeyFingerprint", "fp-${profile.accountId}")
                            put("lastSeenAtMs", 1000L)
                            put("accessExpiresAtMs", 900_000L)
                            putJsonArray("scopes") {
                                add("sync:write")
                                add("attachment:read")
                            }
                        }
                    }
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
                        botsReadOverride?.invoke(path)?.let { custom ->
                            custom.forEach { (k, v) -> put(k, v) }
                            return@buildJsonObject
                        }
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
                    path == "directory/bots" -> {
                        botsReadOverride?.invoke(path)?.let { custom ->
                            custom.forEach { (k, v) -> put(k, v) }
                            return@buildJsonObject
                        }
                        put("bots", JsonArray(bots))
                    }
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
                        directDmOverride?.invoke(reqBody)?.let { custom ->
                            custom.forEach { (k, v) -> put(k, v) }
                            return@buildJsonObject
                        }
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

        // 3. Server 403 MAIN_SESSION_AUTH_REVOKED on dm_canonical isolates ONLY that message, clears any
        //    rejected draft (revoke contract: never retain drafts on revoke, `RHEA-954` P2-1), and sends dm_cloud.
        c.enqueue("dm_canonical", "earlier secret draft before revoke")
        messageSendOverride = { roomId, _ ->
            if (roomId == "dm_canonical") throw HubRejected(422, "SECRET_REJECTED", "secret") else null
        }
        c.sync("dm_canonical")
        assertEquals(1, c.pendingRejectedDraftCount("dm_canonical"))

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
        assertNull("Revoke rejection must clear and never retain rejected drafts", c.consumeRejectedDraft("dm_canonical"))
        assertEquals(0, c.pendingRejectedDraftCount("dm_canonical"))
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

        // Cold-start sync() with a pre-seeded queued Grok DM refuses to send while botList == null:
        // (1) If the forced directory refresh fails transiently, keep queued with "正在核验..." and 0 sends;
        // (2) Once directory refresh succeeds (ownGrok absent/unauthorized), fail-closed isolate with 0 sends.
        val coldWithQueue = HubClient(
            initial = cold.state.copy(queue = listOf(Pending("dm_cold", "unverified cold msg"))),
            port = port,
            version = "0.28.0",
            now = { 1000L }
        ) { saved = it }
        sentMessages.clear()
        botsReadOverride = { throw IOException("cold directory still unavailable") }
        coldWithQueue.sync("dm_cold")
        botsReadOverride = null
        assertTrue("Cold-start sync must not transmit unverified Grok DM", sentMessages.isEmpty())
        assertEquals(1, coldWithQueue.state.queue.size)
        assertEquals("正在核验 Bot 授权状态，暂未发送待发消息。", coldWithQueue.nodeNotice)
        assertTrue(UiText.tr(coldWithQueue.nodeNotice!!, AppLanguage.EN) != coldWithQueue.nodeNotice!!)

        coldWithQueue.sync("dm_cold")
        assertTrue("Cold-start sync must still fail closed after unauthorized botList loads", sentMessages.isEmpty())
        assertTrue(coldWithQueue.state.queue.isEmpty())
        assertEquals("该 Bot 尚未开启主会话跨端直聊授权，需在 Mac 端逐 Bot 开启。", coldWithQueue.nodeNotice)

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
        // F1: AUTH_VERSION_CHANGED pruning preserves the user's unsent text as a restorable draft.
        assertEquals("queued under v2 before offline revoke+reauth", c.consumeRejectedDraft(grokDm.conversationId))
        assertNull(c.consumeRejectedDraft(grokDm.conversationId))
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

    // --- Pre-release Hard Gate & R1~R5 regression suite (`RHEA-948` / `RHEA-949`) ---

    @Test fun r1GroupAndNonCanonicalDm422SecretRejectedIsolatesSingleMessageWithoutBlockingOtherRooms() {
        val cloud = route("gem-r1", provider = "gemini")
        val otherCloud = route("gem-r1-other", provider = "gemini")
        bots += listOf(
            buildJsonObject {
                put("route", Json.encodeToJsonElement(cloud))
                put("displayName", "Gemini")
                put("enabled", true)
                put("onlineStatus", "online")
                put("locality", "cloud_bot")
                put("groupId", "g1")
            },
            buildJsonObject {
                put("route", Json.encodeToJsonElement(otherCloud))
                put("displayName", "Gemini Legacy")
                put("enabled", true)
                put("onlineStatus", "online")
                put("locality", "cloud_bot")
                put("groupId", "g1")
            }
        )
        for (r in listOf(cloud, otherCloud)) {
            availabilityOverrides[r.key] = buildJsonObject {
                put("directDmAvailable", true)
                put("directDmExecutionCapability", "cloud_direct")
                put("directDmState", "cloud_ready")
                put("isAvailable", true)
            }
        }
        chats += listOf(
            buildJsonObject {
                put("conversationId", "grp_r1")
                put("hubId", "h")
                put("accountId", "u")
                put("title", "Team Room")
                put("unreadCount", 0)
                put("kind", "group")
                put("lastActivityAtMs", 1000L)
            },
            buildJsonObject {
                put("conversationId", "dm_legacy_non_canon_r1")
                put("hubId", "h")
                put("accountId", "u")
                put("title", "Legacy Cloud DM")
                put("unreadCount", 0)
                put("kind", "dm")
                put("primaryBotRoute", Json.encodeToJsonElement(otherCloud))
                put("lastActivityAtMs", 1000L)
            }
        )

        val c = client()
        c.refreshBots()
        val cloudDm = c.openDirectDm(cloud)
        assertNotEquals("dm_legacy_non_canon_r1", cloudDm.conversationId)

        // 1. Group chat & non-canonical DM return HTTP 422 SECRET_REJECTED (matching Hub `security.rs:642-660` / `hub_state.rs:7228-7235`).
        //    Each offending message MUST be isolated individually so subsequent unrelated rooms still deliver.
        c.enqueue("grp_r1", "group msg with sk-live-secret-1")
        c.enqueue("dm_legacy_non_canon_r1", "non-canon dm with sk-live-secret-2")
        c.enqueue(cloudDm.conversationId, "unrelated cloud msg delivers")
        sentMessages.clear()
        messageSendOverride = { roomId, _ ->
            if (roomId == "grp_r1" || roomId == "dm_legacy_non_canon_r1") {
                throw HubRejected(422, "SECRET_REJECTED", "Blocked secret in $roomId h::x::u::y")
            }
            null
        }
        c.sync(cloudDm.conversationId)
        messageSendOverride = null

        assertEquals(listOf(cloudDm.conversationId to "unrelated cloud msg delivers"), sentMessages)
        assertTrue("Both 422 SECRET_REJECTED items must be removed from queue", c.state.queue.isEmpty())
        assertEquals("消息内容包含疑似密钥或敏感凭据，已被服务器拒绝发送，不影响其他会话。", c.nodeNotice)
        assertEquals(
            tr("消息内容包含疑似密钥或敏感凭据，已被服务器拒绝发送，不影响其他会话。"),
            describeHubFailure(HubRejected(422, "SECRET_REJECTED", "raw h::x"))
        )
        assertEquals("group msg with sk-live-secret-1", c.consumeRejectedDraft("grp_r1"))
        assertEquals("non-canon dm with sk-live-secret-2", c.consumeRejectedDraft("dm_legacy_non_canon_r1"))

        // 2. Non-SECRET_REJECTED HTTP 422 MUST NOT be silently isolated/dropped.
        c.enqueue("grp_r1", "some other 422 validation error")
        messageSendOverride = { _, _ -> throw HubRejected(422, "INVALID_PAYLOAD", "bad payload") }
        val nonSecret422 = assertThrows(HubRejected::class.java) { c.sync("grp_r1") }
        messageSendOverride = null
        assertEquals(422, nonSecret422.status)
        assertEquals(1, c.state.queue.size)
        assertNull(c.consumeRejectedDraft("grp_r1"))
    }

    @Test fun r2SyncForceRefreshesBotListBeforeSendingVersionedQueueAndFailsClosedOnRefreshError() {
        val grok = route("grok-r2")
        val cloud = route("gem-r2", provider = "gemini")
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

        val c = client()
        c.refreshBots()
        val grokDm = c.openDirectDm(grok)
        val cloudDm = c.openDirectDm(cloud)

        // Scenario 1: Offline enqueue under v2 -> Mac revokes (v3) & re-authorizes (v4) ->
        // local cached botList is STILL v2 -> user triggers direct sync() / manual retry WITHOUT prior refreshBots().
        // sync() MUST force-refresh botList, observe v4, prune the stale v2 message with ZERO upstream replay,
        // and still send unrelated cloud messages.
        c.enqueue(grokDm.conversationId, "stale v2 msg must never replay")
        c.enqueue(cloudDm.conversationId, "cloud unaffected during v2->v4")
        assertEquals(2L, c.state.botList!!.bots.single { it.route == grok }.mainSessionAuthVersion)
        assertEquals(2L, c.state.queue.first { it.room == grokDm.conversationId }.mainSessionAuthVersion)

        bots[0] = localGrokBotJson(grok, "Grok", authorized = true, authVersion = 4L)
        sentMessages.clear()
        // Notice: direct sync() with stale local botList=v2 (no c.refreshBots() beforehand!).
        c.sync(grokDm.conversationId)

        assertEquals(listOf(cloudDm.conversationId to "cloud unaffected during v2->v4"), sentMessages)
        assertTrue("Stale v2 message must be pruned after fresh botList read", c.state.queue.isEmpty())
        assertEquals(4L, c.state.botList!!.bots.single { it.route == grok }.mainSessionAuthVersion)
        assertEquals("该 Bot 的主会话跨端直聊授权版本已变更，已清理旧授权期间未发送的待发消息。", c.nodeNotice)

        // Scenario 2: Queue under v4 -> refreshBots() inside sync() fails with transient IOException (and 503).
        // sync() MUST fail closed: ZERO send for the versioned Grok message, keep it queued (do NOT delete),
        // while unrelated cloud messages STILL deliver!
        c.enqueue(grokDm.conversationId, "v4 msg held fail-closed on refresh failure")
        c.enqueue(cloudDm.conversationId, "cloud delivers despite bot refresh jitter")
        sentMessages.clear()
        botsReadOverride = { throw IOException("transient jitter on directory/bots") }
        c.sync(cloudDm.conversationId)
        botsReadOverride = null

        assertEquals(listOf(cloudDm.conversationId to "cloud delivers despite bot refresh jitter"), sentMessages)
        assertEquals(listOf(grokDm.conversationId), c.state.queue.map { it.room })
        assertEquals("正在核验 Bot 授权状态，暂未发送待发消息。", c.nodeNotice)

        // Same fail-closed check when directory/bots returns HTTP 503.
        sentMessages.clear()
        botsReadOverride = { throw HubRejected(503, "UNAVAILABLE", "hub busy") }
        c.sync(grokDm.conversationId)
        botsReadOverride = null
        assertTrue("Versioned Grok message must not send on 503 refresh failure", sentMessages.isEmpty())
        assertEquals(listOf(grokDm.conversationId), c.state.queue.map { it.room })

        // Fatal security exceptions during refreshBots() inside sync() MUST NOT be swallowed.
        botsReadOverride = { throw Revoked(RevocationReason.DEVICE_REVOKED) }
        assertThrows(Revoked::class.java) { c.sync(grokDm.conversationId) }
        botsReadOverride = null
    }

    @Test fun r3MultiDraftMergeTimelyBackgroundRestoreAndMainSessionRevokeCleanup() {
        val grok = route("grok-r3")
        val cloud = route("gem-r3", provider = "gemini")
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

        val c = client()
        c.refreshBots()
        val grokDm = c.openDirectDm(grok)
        val cloudDm = c.openDirectDm(cloud)

        // 1. Multiple isolated messages in the same room merge in order (instead of keeping only the last).
        c.enqueue(grokDm.conversationId, "first isolated text")
        c.enqueue(grokDm.conversationId, "second isolated text")
        c.enqueue(cloudDm.conversationId, "cloud isolated text")
        messageSendOverride = { _, _ -> throw HubRejected(422, "SECRET_REJECTED", "secret") }
        c.sync(grokDm.conversationId)
        messageSendOverride = null
        assertTrue(c.state.queue.isEmpty())

        // 2. Timely background sync draft restoration helper:
        //    - Does NOT overwrite non-empty user draft or consume it prematurely;
        //    - Does NOT restore when room is blocked;
        //    - Restores merged drafts immediately when composer is empty and room is not blocked.
        assertNull(restoreRejectedDraftTextIfEmpty(currentText = "user typing B", isBlocked = false) {
            c.consumeRejectedDraft(grokDm.conversationId)
        })
        assertNull(restoreRejectedDraftTextIfEmpty(currentText = "", isBlocked = true) {
            c.consumeRejectedDraft(grokDm.conversationId)
        })
        val restored = restoreRejectedDraftTextIfEmpty(currentText = "", isBlocked = false) {
            c.consumeRejectedDraft(grokDm.conversationId)
        }
        assertEquals("first isolated text\n\nsecond isolated text", restored)
        assertNull(c.consumeRejectedDraft(grokDm.conversationId))

        // 3. F4 + P2-2: Multi-draft merge >16000 chars keeps whole entries via structured batch without
        //    clobbering original `nodeNotice` (zero mid-message loss).
        val longA = "a".repeat(10000)
        val longB = "b".repeat(10000)
        c.enqueue(grokDm.conversationId, longA)
        c.enqueue(grokDm.conversationId, longB)
        messageSendOverride = { _, _ -> throw HubRejected(403, "SECRET_REJECTED", "secret") }
        c.sync(grokDm.conversationId)
        messageSendOverride = null
        val originalSecretNotice = c.nodeNotice
        val firstBatch = c.consumeRejectedDraftBatch(grokDm.conversationId)!!
        assertEquals(longA, firstBatch.text)
        assertTrue(firstBatch.hasMore)
        assertEquals(1, firstBatch.remainingCount)
        assertEquals(1, c.pendingRejectedDraftCount(grokDm.conversationId))
        assertEquals(originalSecretNotice, c.nodeNotice)
        val secondBatch = c.consumeRejectedDraftBatch(grokDm.conversationId)!!
        assertEquals(longB, secondBatch.text)
        assertFalse(secondBatch.hasMore)
        assertEquals(0, secondBatch.remainingCount)
        assertEquals(0, c.pendingRejectedDraftCount(grokDm.conversationId))
        assertNull(c.consumeRejectedDraftBatch(grokDm.conversationId))

        // 4. Android main-session revoke clears rejectedDraftsByRoom for that Bot's DM rooms ONLY,
        //    leaving unrelated cloud room's rejected draft intact.
        c.enqueue(grokDm.conversationId, "draft to wipe on android revoke")
        messageSendOverride = { _, _ -> throw HubRejected(403, "SECRET_REJECTED", "secret") }
        c.sync(grokDm.conversationId)
        messageSendOverride = null
        c.revokeMainSessionDirectDmAuth(grok)
        assertNull(c.consumeRejectedDraft(grokDm.conversationId))
        assertEquals("cloud isolated text", c.consumeRejectedDraft(cloudDm.conversationId))

        // 5. Remote Mac revocation detected via refreshBots() ALSO clears rejectedDraftsByRoom for that Bot.
        bots[0] = localGrokBotJson(grok, "Grok", authorized = true, authVersion = 5L)
        c.refreshBots()
        c.enqueue(grokDm.conversationId, "draft to wipe on remote mac revoke")
        messageSendOverride = { _, _ -> throw HubRejected(403, "SECRET_REJECTED", "secret") }
        c.sync(grokDm.conversationId)
        messageSendOverride = null
        bots[0] = localGrokBotJson(grok, "Grok", authorized = false, authVersion = 6L)
        c.refreshBots()
        assertNull(c.consumeRejectedDraft(grokDm.conversationId))
    }

    @Test fun r4HomeOpensKnownCanonicalRoomDirectlyAndDegradesOfflineOrReadOnlyToExistingDm() {
        val grok = route("grok-r4")
        bots += localGrokBotJson(grok, "Grok", authorized = true, authVersion = 2L)
        chats += listOf(
            buildJsonObject {
                put("conversationId", "dm_canonical_r4")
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
                put("conversationId", "dm_legacy_pinned_r4")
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
        directConversations[grok.wireKey] = "dm_canonical_r4"

        val c = client()
        c.refreshBots()

        // 1. Before canonical ID is known:
        //    - Online & writable device upgrades via OPEN_DM;
        //    - Read-only device (syncWrite=false) OR offline state degrades to opening existing DM (HomeTarget.HUB)
        //      without forcing a failing/403 POST /conversations/direct call!
        val unconfirmedRow = hubHome(c.state, emptyList())!!.all.single { it.hub?.route == grok }
        assertNull(unconfirmedRow.canonicalDirectDmRoom)
        assertEquals("dm_legacy_pinned_r4", unconfirmedRow.preferredHubRoomId)
        assertTrue(unconfirmedRow.needsCanonicalDirectDmUpgrade(canWriteHub = true, hubOffline = false))
        assertEquals(HomeTarget.OPEN_DM, unconfirmedRow.target(canSend = false, canWriteHub = true, hubOffline = false))

        assertFalse(unconfirmedRow.needsCanonicalDirectDmUpgrade(canWriteHub = false, hubOffline = false))
        assertEquals(HomeTarget.HUB, unconfirmedRow.target(canSend = false, canWriteHub = false, hubOffline = false))

        assertFalse(unconfirmedRow.needsCanonicalDirectDmUpgrade(canWriteHub = true, hubOffline = true))
        assertEquals(HomeTarget.HUB, unconfirmedRow.target(canSend = false, canWriteHub = true, hubOffline = true))

        // 2. Once canonicalDirectDmRoom is confirmed AND still present in previews (even though `chat.room`
        //    remains the pinned legacy DM): Home opens `dm_canonical_r4` directly (HomeTarget.HUB) with ZERO
        //    repeated `/conversations/direct` calls on writable, read-only, and offline states alike.
        assertEquals("dm_canonical_r4", c.openDirectDm(grok).conversationId)
        val confirmedRow = hubHome(c.state, emptyList())!!.all.single { it.hub?.route == grok }
        assertEquals("dm_canonical_r4", confirmedRow.canonicalDirectDmRoom)
        assertEquals("dm_legacy_pinned_r4", confirmedRow.chat?.room)
        assertEquals("dm_canonical_r4", confirmedRow.preferredHubRoomId)
        assertFalse(confirmedRow.needsCanonicalDirectDmUpgrade(canWriteHub = true, hubOffline = false))
        assertEquals(HomeTarget.HUB, confirmedRow.target(canSend = false, canWriteHub = true, hubOffline = false))
        assertEquals(HomeTarget.HUB, confirmedRow.target(canSend = false, canWriteHub = false, hubOffline = false))
        assertEquals(HomeTarget.HUB, confirmedRow.target(canSend = false, canWriteHub = true, hubOffline = true))

        // 3. If canonicalDirectDmRoom is NO LONGER in previews (deleted), hubHome drops it so online writable
        //    devices re-resolve via OPEN_DM while offline/read-only still fall back to remaining existing room.
        val stateWithoutCanonicalPreview = c.state.copy(
            previews = JsonArray(c.state.previews.filterNot { it.jsonObject.field("conversationId") == "dm_canonical_r4" })
        )
        val deletedCanonRow = hubHome(stateWithoutCanonicalPreview, emptyList())!!.all.single { it.hub?.route == grok }
        assertNull(deletedCanonRow.canonicalDirectDmRoom)
        assertEquals("dm_legacy_pinned_r4", deletedCanonRow.preferredHubRoomId)
        assertEquals(HomeTarget.OPEN_DM, deletedCanonRow.target(canSend = false, canWriteHub = true, hubOffline = false))
        assertEquals(HomeTarget.HUB, deletedCanonRow.target(canSend = false, canWriteHub = false, hubOffline = false))
        assertEquals(HomeTarget.HUB, deletedCanonRow.target(canSend = false, canWriteHub = true, hubOffline = true))

        // 4. Transient IO classifier + localized offline-fallback notice.
        assertTrue(isTransientNetworkIoError(IOException("timeout")))
        assertFalse(isTransientNetworkIoError(Revoked()))
        assertFalse(isTransientNetworkIoError(MustChangePassword()))
        assertFalse(isTransientNetworkIoError(Unauthorized()))
        assertFalse(isTransientNetworkIoError(HubRejected(403, "FORBIDDEN")))
        assertFalse(isTransientNetworkIoError(SSLException("cert mismatch")))
        assertFalse(isTransientNetworkIoError(DirectDmUnsupported(grok)))
        assertFalse(isTransientNetworkIoError(MainSessionAuthRequired(grok)))
        val offlineOpenNotice = "当前离线，已以只读方式打开已有会话。"
        assertTrue(UiText.tr(offlineOpenNotice, AppLanguage.EN) != offlineOpenNotice)
        assertTrue(UiText.tr(offlineOpenNotice, AppLanguage.JA) != offlineOpenNotice)
        assertTrue(UiText.tr(offlineOpenNotice, AppLanguage.KO) != offlineOpenNotice)
    }

    @Test fun r5SyncHandlesDirectDmUnsupportedAndAllCanonicalConfirmationBranches() {
        val grok = route("grok-r5")
        val cloud = route("gem-r5", provider = "gemini")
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
        chats += listOf(
            buildJsonObject {
                put("conversationId", "dm_grok_unconfirmed_r5")
                put("hubId", "h")
                put("accountId", "u")
                put("title", "Grok Legacy")
                put("unreadCount", 0)
                put("kind", "dm")
                put("primaryBotRoute", Json.encodeToJsonElement(grok))
                put("lastActivityAtMs", 1000L)
            },
            buildJsonObject {
                put("conversationId", "dm_grok_true_canon_r5")
                put("hubId", "h")
                put("accountId", "u")
                put("title", "Grok Canonical")
                put("unreadCount", 0)
                put("kind", "dm")
                put("primaryBotRoute", Json.encodeToJsonElement(grok))
                put("lastActivityAtMs", 1100L)
            }
        )

        val c = client()
        c.refreshBots()
        val cloudDm = c.openDirectDm(cloud)

        // Branch 1 (R5): Local Grok downgraded to `catalog_only_manual_bridge` -> openDirectDm throws
        // DirectDmUnsupported inside sync() -> MUST isolate ONLY that message, preserve draft, and send cloudDm.
        availabilityOverrides[grok.key] = buildJsonObject {
            put("directDmAvailable", false)
            put("directDmExecutionCapability", "catalog_only_manual_bridge")
            put("directDmState", "catalog_only_manual_bridge")
            put("mainSessionDirectDmAuthorized", true)
            put("mainSessionAuthVersion", 2L)
            put("isolatedFreshSessionSupported", false)
            put("isAvailable", false)
        }
        c.refreshBots()
        c.enqueue("dm_grok_unconfirmed_r5", "blocked by manual bridge")
        c.enqueue(cloudDm.conversationId, "cloud delivers after DirectDmUnsupported")
        sentMessages.clear()
        c.sync(cloudDm.conversationId)

        assertEquals(listOf(cloudDm.conversationId to "cloud delivers after DirectDmUnsupported"), sentMessages)
        assertTrue(c.state.queue.isEmpty())
        assertEquals("该本地 Bot 仅支持目录同步与本机/官网桥接，暂不支持手机远程直聊。", c.nodeNotice)
        assertEquals("blocked by manual bridge", c.consumeRejectedDraft("dm_grok_unconfirmed_r5"))

        // Restore normal authorized local Grok capability for the remaining 3 canonical confirmation branches.
        bots[0] = localGrokBotJson(grok, "Grok", authorized = true, authVersion = 2L)
        c.refreshBots()

        // Branch 2: /conversations/direct returns a different canonical ID -> remove ONLY the non-canonical message,
        // preserve its draft, record authoritative canonical ID, and deliver subsequent cloud message.
        directConversations[grok.wireKey] = "dm_grok_true_canon_r5"
        c.enqueue("dm_grok_unconfirmed_r5", "non-canonical mismatch msg")
        c.enqueue(cloudDm.conversationId, "cloud delivers after mismatch")
        sentMessages.clear()
        c.sync(cloudDm.conversationId)

        assertEquals(listOf(cloudDm.conversationId to "cloud delivers after mismatch"), sentMessages)
        assertTrue(c.state.queue.isEmpty())
        assertEquals("dm_grok_true_canon_r5", c.state.canonicalDirectDmRooms[grok.key])
        assertEquals(
            "主会话跨端直聊仅限本人在规范私聊中手动发送，已拒绝自动化或跨会话触发。",
            c.nodeNotice
        )
        assertEquals("non-canonical mismatch msg", c.consumeRejectedDraft("dm_grok_unconfirmed_r5"))

        // Branch 3: /conversations/direct returns 404, 405, or 501 -> hand off cleanly to POST /messages.
        for (status in listOf(404, 405, 501)) {
            val cCompat = client()
            cCompat.refreshBots()
            cCompat.enqueue("dm_grok_unconfirmed_r5", "compat handoff $status")
            sentMessages.clear()
            directDmOverride = { throw HubRejected(status, "NOT_IMPLEMENTED", "old hub $status") }
            cCompat.sync("dm_grok_unconfirmed_r5")
            directDmOverride = null
            assertEquals(listOf("dm_grok_unconfirmed_r5" to "compat handoff $status"), sentMessages)
            assertTrue(cCompat.state.queue.isEmpty())
        }

        // Branch 4: /conversations/direct throws transient network IOException -> rethrow WITHOUT deleting queue
        // and WITHOUT sending to /messages.
        val cNetErr = client()
        cNetErr.refreshBots()
        cNetErr.enqueue("dm_grok_unconfirmed_r5", "keep queued on direct network error")
        sentMessages.clear()
        directDmOverride = { throw IOException("connection reset on /conversations/direct") }
        assertThrows(IOException::class.java) { cNetErr.sync("dm_grok_unconfirmed_r5") }
        directDmOverride = null
        assertTrue("Must not call POST /messages when canonical check hit network error", sentMessages.isEmpty())
        assertEquals(listOf("dm_grok_unconfirmed_r5"), cNetErr.state.queue.map { it.room })
        assertNull(cNetErr.consumeRejectedDraft("dm_grok_unconfirmed_r5"))
    }

    // --- Pre-release Hard Gate F2 & F1/F3/F4 regression suite (`RHEA-950` / `RHEA-952`) ---

    @Test fun f2LegacyNullAuthVersionQueueFailsClosedCannotBeBypassedByRefreshAndMissingServerVersionFailsClosed() {
        val grok = route("grok-f2")
        val cloud = route("gem-f2", provider = "gemini")
        bots += listOf(
            localGrokBotJson(grok, "Grok", authorized = true, authVersion = 4L),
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

        val bootstrap = client()
        bootstrap.refreshBots()
        val grokDm = bootstrap.openDirectDm(grok)
        val cloudDm = bootstrap.openDirectDm(cloud)

        // Scenario 1A (F2 hard gate): Legacy queued message (mainSessionAuthVersion == null, e.g. upgraded from
        // pre-PR #134 build) targeting an authorized local Grok DM (v4). Calling sync() / manual retry triggers
        // refreshBots(), MUST NOT backfill v4 and replay, MUST fail-closed isolate/remove with 0 upstream sends,
        // keep draft for explicit manual resend, and deliver unrelated cloud messages.
        val legacyWarm = HubClient(
            initial = bootstrap.state.copy(
                queue = listOf(
                    Pending(grokDm.conversationId, "legacy null-version grok msg", mainSessionAuthVersion = null),
                    Pending(cloudDm.conversationId, "cloud delivers alongside legacy grok", mainSessionAuthVersion = null)
                )
            ),
            port = port,
            version = "0.28.0",
            now = { 1000L }
        ) { saved = it }
        paths.clear()
        sentMessages.clear()
        legacyWarm.sync(grokDm.conversationId)

        assertTrue(
            "sync() must force-refresh bot directory for legacy null-version local Grok queue",
            paths.any { it.contains("directory/bots") }
        )
        assertEquals(listOf(cloudDm.conversationId to "cloud delivers alongside legacy grok"), sentMessages)
        assertTrue("Legacy null-version Grok message must be removed from queue", legacyWarm.state.queue.isEmpty())
        assertEquals(MISSING_AUTH_VERSION_QUEUE_NOTICE, legacyWarm.nodeNotice)
        assertEquals("legacy null-version grok msg", legacyWarm.consumeRejectedDraft(grokDm.conversationId))
        assertTrue(UiText.tr(MISSING_AUTH_VERSION_QUEUE_NOTICE, AppLanguage.EN) != MISSING_AUTH_VERSION_QUEUE_NOTICE)
        assertTrue(UiText.tr(MISSING_AUTH_VERSION_QUEUE_NOTICE, AppLanguage.JA) != MISSING_AUTH_VERSION_QUEUE_NOTICE)
        assertTrue(UiText.tr(MISSING_AUTH_VERSION_QUEUE_NOTICE, AppLanguage.KO) != MISSING_AUTH_VERSION_QUEUE_NOTICE)
        assertEquals(
            tr(MISSING_AUTH_VERSION_QUEUE_NOTICE),
            describeHubFailure(HubRejected(403, "MAIN_SESSION_AUTH_VERSION_MISSING", "raw h::grok::u::x"))
        )

        // Scenario 1B: Cold-start (botList == null) with legacy null-version Grok queue:
        // (i) If refreshBots() hits transient failure -> fail-closed hold with ZERO upstream sends;
        // (ii) Once refreshBots() succeeds -> still fail-closed reject & isolate with ZERO upstream sends.
        val legacyCold = HubClient(
            initial = bootstrap.state.copy(
                botList = null,
                queue = listOf(
                    Pending(grokDm.conversationId, "cold legacy null-version msg", mainSessionAuthVersion = null),
                    Pending(cloudDm.conversationId, "cloud ok on cold refresh failure", mainSessionAuthVersion = null)
                )
            ),
            port = port,
            version = "0.28.0",
            now = { 1000L }
        ) { saved = it }
        sentMessages.clear()
        botsReadOverride = { throw IOException("transient failure on legacy null-version check") }
        legacyCold.sync(cloudDm.conversationId)
        botsReadOverride = null
        assertEquals(listOf(cloudDm.conversationId to "cloud ok on cold refresh failure"), sentMessages)
        assertEquals(listOf(grokDm.conversationId), legacyCold.state.queue.map { it.room })
        assertEquals("正在核验 Bot 授权状态，暂未发送待发消息。", legacyCold.nodeNotice)

        sentMessages.clear()
        legacyCold.sync(grokDm.conversationId)
        assertTrue("Cold legacy null-version msg must still never replay after refresh succeeds", sentMessages.isEmpty())
        assertTrue(legacyCold.state.queue.isEmpty())
        assertEquals(MISSING_AUTH_VERSION_QUEUE_NOTICE, legacyCold.nodeNotice)
        assertEquals("cold legacy null-version msg", legacyCold.consumeRejectedDraft(grokDm.conversationId))

        // Scenario 2 (F2 hard gate): Queue item carries mainSessionAuthVersion = 2L, then refreshBots() returns
        // target Bot authorized=true WITHOUT mainSessionAuthVersion (null) -> MUST fail-closed reject with
        // AUTH_VERSION_CHANGED and ZERO upstream sends.
        bots[0] = localGrokBotJson(grok, "Grok", authorized = true, authVersion = 2L)
        val versionedClient = client()
        versionedClient.refreshBots()
        val vDm = versionedClient.openDirectDm(grok)
        versionedClient.enqueue(vDm.conversationId, "queued under v2 before server drops version")
        assertEquals(2L, versionedClient.state.queue.single().mainSessionAuthVersion)

        // Server omits mainSessionAuthVersion from both bot and availability payloads.
        bots[0] = buildJsonObject {
            put("route", Json.encodeToJsonElement(grok))
            put("displayName", "Grok")
            put("enabled", true)
            put("onlineStatus", "online")
            put("locality", "desktop_local_node")
            put("executionNodeId", "mac-1")
            put("visibilityScope", "owner_only")
            put("groupId", "g1")
            put("configVersion", 1)
            put("mainSessionDirectDmAuthorized", true)
            put("isolatedFreshSessionSupported", false)
        }
        availabilityOverrides[grok.key] = buildJsonObject {
            put("directDmAvailable", true)
            put("directDmExecutionCapability", "remote_isolated_relay")
            put("directDmState", "local_online")
            put("mainSessionDirectDmAuthorized", true)
            put("isolatedFreshSessionSupported", false)
            put("isAvailable", true)
        }
        sentMessages.clear()
        versionedClient.sync(vDm.conversationId)

        assertTrue("Missing server mainSessionAuthVersion after refresh must fail-closed with 0 sends", sentMessages.isEmpty())
        assertTrue(versionedClient.state.queue.isEmpty())
        assertNull(versionedClient.state.botList!!.bots.single { it.route == grok }.mainSessionAuthVersion)
        assertEquals(
            "该 Bot 的主会话跨端直聊授权版本已变更，已清理旧授权期间未发送的待发消息。",
            versionedClient.nodeNotice
        )
        assertEquals(
            "queued under v2 before server drops version",
            versionedClient.consumeRejectedDraft(vDm.conversationId)
        )
        // New enqueue while server omits mainSessionAuthVersion also fails closed.
        val enqueueErr = assertThrows(HubRejected::class.java) {
            versionedClient.enqueue(vDm.conversationId, "cannot enqueue without server auth version")
        }
        assertEquals("MAIN_SESSION_AUTH_VERSION_CHANGED", enqueueErr.errorCode)
        assertEquals(
            tr("该 Bot 的主会话跨端直聊授权版本已变更，已清理旧授权期间未发送的待发消息。"),
            describeHubFailure(enqueueErr)
        )
    }

    @Test fun f1AuthVersionChangedPrunePreservesDraftWhileRevokeClearsDraft() {
        val grok = route("grok-f1")
        bots += localGrokBotJson(grok, "Grok", authorized = true, authVersion = 2L)

        val c = client()
        c.refreshBots()
        val grokDm = c.openDirectDm(grok)

        // 1. Cached v2 -> Mac re-authorized to v4 -> user types and enqueues under stale v2 ->
        //    sync() refreshes to v4, prunes via AUTH_VERSION_CHANGED with 0 sends, AND preserves draft!
        c.enqueue(grokDm.conversationId, "freshly typed text under stale v2")
        assertEquals(2L, c.state.queue.single().mainSessionAuthVersion)
        bots[0] = localGrokBotJson(grok, "Grok", authorized = true, authVersion = 4L)
        sentMessages.clear()
        c.sync(grokDm.conversationId)

        assertTrue("v2 -> v4 must never send upstream", sentMessages.isEmpty())
        assertTrue(c.state.queue.isEmpty())
        assertEquals(
            "该 Bot 的主会话跨端直聊授权版本已变更，已清理旧授权期间未发送的待发消息。",
            c.nodeNotice
        )
        assertEquals("freshly typed text under stale v2", c.consumeRejectedDraft(grokDm.conversationId))
        assertNull(c.consumeRejectedDraft(grokDm.conversationId))

        // 2. Remote Mac revoke (v4 -> v5, authorized = false): queued message pruned via REVOKED_OR_UNAUTHORIZED
        //    with 0 sends AND draft MUST remain empty (never restored on revoke).
        c.enqueue(grokDm.conversationId, "must not survive remote revoke")
        bots[0] = localGrokBotJson(grok, "Grok", authorized = false, authVersion = 5L)
        sentMessages.clear()
        c.sync(grokDm.conversationId)

        assertTrue(sentMessages.isEmpty())
        assertTrue(c.state.queue.isEmpty())
        assertEquals("该 Bot 的主会话跨端直聊授权已撤销，已清理该会话未发送的待发消息。", c.nodeNotice)
        assertNull("Revoke prune must never leave a rejected draft", c.consumeRejectedDraft(grokDm.conversationId))

        // 3. Android local revoke also clears queued message with NO draft retained.
        bots[0] = localGrokBotJson(grok, "Grok", authorized = true, authVersion = 6L)
        c.refreshBots()
        c.enqueue(grokDm.conversationId, "must not survive android revoke")
        c.revokeMainSessionDirectDmAuth(grok)
        assertTrue(c.state.queue.isEmpty())
        assertNull("Android revoke must never leave a rejected draft", c.consumeRejectedDraft(grokDm.conversationId))
    }

    @Test fun f3OfflineFallbackNoticeMatchesWritableVsReadOnlyComposerState() {
        // Writable device offline fallback uses honest non-read-only copy and keeps composer enabled (unless blocked).
        val writableNotice = offlineFallbackOpenNotice(canWriteHub = true)
        assertEquals(tr("当前离线，已打开已有会话。"), writableNotice)
        assertFalse(writableNotice.contains("只读"))
        assertTrue(isRoomComposerInputEnabled(busy = false, isMainSessionBlocked = false, hubBlocked = false, syncWrite = true))
        assertTrue(isRoomComposerInputEnabled(busy = false, isMainSessionBlocked = false, hubBlocked = false, syncWrite = null))

        // Read-only device offline fallback uses read-only copy AND disables the room composer input.
        val readOnlyNotice = offlineFallbackOpenNotice(canWriteHub = false)
        assertEquals(tr("当前离线，已以只读方式打开已有会话。"), readOnlyNotice)
        assertFalse(isRoomComposerInputEnabled(busy = false, isMainSessionBlocked = false, hubBlocked = false, syncWrite = false))
        assertFalse(isRoomComposerInputEnabled(busy = false, isMainSessionBlocked = true, hubBlocked = false, syncWrite = true))
        assertFalse(isRoomComposerInputEnabled(busy = false, isMainSessionBlocked = false, hubBlocked = true, syncWrite = true))
        assertFalse(isRoomComposerInputEnabled(busy = true, isMainSessionBlocked = false, hubBlocked = false, syncWrite = true))

        // Trilingual (EN / JA / KO) translations exist for both notices.
        for (raw in listOf("当前离线，已打开已有会话。", "当前离线，已以只读方式打开已有会话。")) {
            assertTrue("EN missing for $raw", UiText.tr(raw, AppLanguage.EN) != raw)
            assertTrue("JA missing for $raw", UiText.tr(raw, AppLanguage.JA) != raw)
            assertTrue("KO missing for $raw", UiText.tr(raw, AppLanguage.KO) != raw)
        }
    }

    @Test fun f4MultiDraftOverflowKeepsWholeEntriesWithNoticeAndR2PropagatesAllFatalExceptions() {
        val grok = route("grok-f4")
        bots += localGrokBotJson(grok, "Grok", authorized = true, authVersion = 2L)

        // 1. Multi-draft overflow (>16,000 chars): three 6,000-char isolated messages pack whole entries (1+2=12,002)
        //    first, preserve entry 3 intact for next restore, and surface explicit trilingual truncation notice.
        val cDraft = client()
        cDraft.refreshBots()
        val dm = cDraft.openDirectDm(grok)
        val d1 = "1".repeat(6000)
        val d2 = "2".repeat(6000)
        val d3 = "3".repeat(6000)
        cDraft.enqueue(dm.conversationId, d1)
        cDraft.enqueue(dm.conversationId, d2)
        cDraft.enqueue(dm.conversationId, d3)
        messageSendOverride = { _, _ -> throw HubRejected(422, "SECRET_REJECTED", "secret") }
        cDraft.sync(dm.conversationId)
        messageSendOverride = null

        assertEquals(3, cDraft.pendingRejectedDraftCount(dm.conversationId))
        val originalReason = cDraft.nodeNotice!!
        val batch1 = cDraft.consumeRejectedDraftBatch(dm.conversationId)!!
        assertEquals("$d1\n\n$d2", batch1.text)
        assertTrue(batch1.hasMore)
        assertEquals(1, batch1.remainingCount)
        assertEquals(1, cDraft.pendingRejectedDraftCount(dm.conversationId))
        // P2-2: consumeRejectedDraftBatch never overwrites the original rejection reason on HubClient.
        assertEquals(originalReason, cDraft.nodeNotice)
        assertTrue(UiText.tr(PARTIAL_REJECTED_DRAFT_NOTICE, AppLanguage.EN) != PARTIAL_REJECTED_DRAFT_NOTICE)
        assertTrue(UiText.tr(PARTIAL_REJECTED_DRAFT_NOTICE, AppLanguage.JA) != PARTIAL_REJECTED_DRAFT_NOTICE)
        assertTrue(UiText.tr(PARTIAL_REJECTED_DRAFT_NOTICE, AppLanguage.KO) != PARTIAL_REJECTED_DRAFT_NOTICE)
        // P2-2 UI notice helpers preserve original rejection reason when appending partial notice,
        // and clear the partial notice once the final batch (`hasMore == false`) is consumed.
        val combinedNotice = composePostSyncNoticeWithDraftBatch(tr(originalReason), batch1)
        assertTrue(combinedNotice.contains(tr(originalReason)))
        assertTrue(combinedNotice.contains(tr(PARTIAL_REJECTED_DRAFT_NOTICE)))

        val batch2 = cDraft.consumeRejectedDraftBatch(dm.conversationId)!!
        assertEquals(d3, batch2.text)
        assertFalse(batch2.hasMore)
        assertEquals(0, batch2.remainingCount)
        assertEquals(0, cDraft.pendingRejectedDraftCount(dm.conversationId))
        assertNull(cDraft.consumeRejectedDraftBatch(dm.conversationId))

        val clearedFromCombined = updateNoticeAfterDraftRestore(combinedNotice, hasMore = false)
        assertEquals(tr(originalReason), clearedFromCombined)
        assertFalse(clearedFromCombined.contains(tr(PARTIAL_REJECTED_DRAFT_NOTICE)))
        assertEquals("", updateNoticeAfterDraftRestore(tr(PARTIAL_REJECTED_DRAFT_NOTICE), hasMore = false))
        assertEquals(
            combinedNotice,
            updateNoticeAfterDraftRestore(tr(originalReason), hasMore = true)
        )

        // 2. R2 refreshBots() fatal exception propagation: ALL 5 fatal security exceptions
        //    (Unauthorized, MustChangePassword, SSLException, ClockSkew, Revoked) PLUS `sessions/refresh` 401 -> Revoked
        //    propagate un-swallowed with ZERO upstream sends AND assert exact expected queue retention/cleanup.
        val fatalCases: List<Triple<Class<out Throwable>, Boolean, () -> Throwable>> = listOf(
            Triple(Unauthorized::class.java, true) { Unauthorized("SESSION_EXPIRED", "token rejected") },
            Triple(MustChangePassword::class.java, true) { MustChangePassword() },
            Triple(SSLException::class.java, true) { SSLException("certificate pin mismatch") },
            Triple(ClockSkew::class.java, true) { ClockSkew() },
            Triple(Revoked::class.java, false) { Revoked(RevocationReason.DEVICE_REVOKED) }
        )
        for ((expectedType, expectQueueKept, factory) in fatalCases) {
            val cFatal = client()
            cFatal.refreshBots()
            val fatalDm = cFatal.openDirectDm(grok)
            cFatal.enqueue(fatalDm.conversationId, "never send when refresh hits ${expectedType.simpleName}")
            sentMessages.clear()
            botsReadOverride = { throw factory() }
            assertThrows(expectedType) { cFatal.sync(fatalDm.conversationId) }
            botsReadOverride = null
            assertTrue(
                "Must send 0 messages when refreshBots throws ${expectedType.simpleName}",
                sentMessages.isEmpty()
            )
            if (expectQueueKept) {
                assertEquals(
                    "Queue must be preserved on ${expectedType.simpleName}",
                    listOf(fatalDm.conversationId),
                    cFatal.state.queue.map { it.room }
                )
            } else {
                assertTrue("Queue must be cleared on Revoked", cFatal.state.queue.isEmpty())
                assertNull(cFatal.state.grant)
            }
        }

        // P2-3: When directory/bots returns 401 AND `sessions/refresh` itself returns 401,
        // `callWithMethod` converts it to `Revoked(DEVICE_REVOKED)` (`HubClient.kt:855`),
        // propagates `Revoked`, sends 0 messages, and clears grant & queue.
        val cRefresh401 = client()
        cRefresh401.refreshBots()
        val refreshDm = cRefresh401.openDirectDm(grok)
        cRefresh401.enqueue(refreshDm.conversationId, "never send when sessions/refresh returns 401")
        sentMessages.clear()
        botsReadOverride = { throw Unauthorized("TOKEN_EXPIRED", "access token expired") }
        sessionsRefreshOverride = { throw Unauthorized("REFRESH_REVOKED", "refresh token rejected") }
        val revokedFromRefresh = assertThrows(Revoked::class.java) { cRefresh401.sync(refreshDm.conversationId) }
        botsReadOverride = null
        sessionsRefreshOverride = null
        assertEquals(RevocationReason.DEVICE_REVOKED, revokedFromRefresh.reason)
        assertTrue(sentMessages.isEmpty())
        assertTrue("Queue must be cleared when sessions/refresh 401 revokes device", cRefresh401.state.queue.isEmpty())
        assertNull(cRefresh401.state.grant)
    }

    @Test fun rhea954ReworkP1BusyGuardP2RevokeDraftConsistencyAndMentionNullVersionFailClosed() {
        // 1. P1 + P2-3: `shouldAutoRestoreRejectedDraft` / `restoreRejectedDraftIfAllowed` strictly forbid
        //    auto-restore while `busy == true` (never invoking `consume()`, eliminating main-thread lock wait
        //    against `@Synchronized sync()` and dual-consume races).
        var consumeCalls = 0
        assertFalse(shouldAutoRestoreRejectedDraft(currentText = "", isBlocked = false, busy = true))
        assertNull(restoreRejectedDraftIfAllowed(currentText = "", isBlocked = false, busy = true) {
            consumeCalls++
            "should never be consumed while busy"
        })
        assertEquals("consume() must never be called when busy == true", 0, consumeCalls)

        assertFalse(shouldAutoRestoreRejectedDraft(currentText = "typing", isBlocked = false, busy = false))
        assertFalse(shouldAutoRestoreRejectedDraft(currentText = "", isBlocked = true, busy = false))
        assertTrue(shouldAutoRestoreRejectedDraft(currentText = "", isBlocked = false, busy = false))
        val allowed = restoreRejectedDraftIfAllowed(currentText = "", isBlocked = false, busy = false) {
            consumeCalls++
            "restored cleanly"
        }
        assertEquals("restored cleanly", allowed)
        assertEquals(1, consumeCalls)

        // 2. P2-1: Disabled/removed Bot (omitted by `readBotList`) AND mid-flight server-side revoke/unauth
        //    (`MAIN_SESSION_AUTH_REVOKED` / `MAIN_SESSION_NOT_AUTHORIZED` on `POST /messages` or `/conversations/direct`)
        //    MUST NOT retain drafts and MUST wipe any existing rejected draft in that room.
        val grok = route("grok-p21")
        val cloud = route("gem-p21", provider = "gemini")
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
            put("conversationId", "grp_p23")
            put("hubId", "h")
            put("accountId", "u")
            put("title", "Group P23")
            put("unreadCount", 0)
            put("kind", "group")
            put("lastActivityAtMs", 1000L)
        }

        val c = client()
        c.refreshBots()
        val grokDm = c.openDirectDm(grok)
        val cloudDm = c.openDirectDm(cloud)

        // 2a. Bot disabled on server (`enabled = false` -> omitted from `readBotList`, hitting `HubClient.kt:2731`):
        //     Pre-existing draft + newly queued message MUST both be wiped, and NEVER resurface after re-enabling.
        c.enqueue(grokDm.conversationId, "pre-existing draft before disable")
        messageSendOverride = { _, _ -> throw HubRejected(422, "SECRET_REJECTED", "secret") }
        c.sync(grokDm.conversationId)
        messageSendOverride = null
        assertEquals(1, c.pendingRejectedDraftCount(grokDm.conversationId))

        c.enqueue(grokDm.conversationId, "queued before bot disabled")
        bots[0] = JsonObject(bots[0] + ("enabled" to JsonPrimitive(false)))
        sentMessages.clear()
        c.sync(grokDm.conversationId)
        assertTrue(sentMessages.isEmpty())
        assertTrue(c.state.queue.isEmpty())
        assertNull("Disabled Bot rejection must clear all rejected drafts", c.consumeRejectedDraft(grokDm.conversationId))
        // Even after Bot is re-enabled and re-authorized, no stale draft resurfaces.
        bots[0] = localGrokBotJson(grok, "Grok", authorized = true, authVersion = 3L)
        c.refreshBots()
        assertNull(c.consumeRejectedDraft(grokDm.conversationId))

        // 2b. Revoked right between refreshBots() and POST /messages (server returns 403 MAIN_SESSION_NOT_AUTHORIZED):
        c.enqueue(grokDm.conversationId, "pre-existing draft before race unauth")
        messageSendOverride = { _, _ -> throw HubRejected(422, "SECRET_REJECTED", "secret") }
        c.sync(grokDm.conversationId)
        messageSendOverride = null
        assertEquals(1, c.pendingRejectedDraftCount(grokDm.conversationId))

        c.enqueue(grokDm.conversationId, "hit race MAIN_SESSION_NOT_AUTHORIZED")
        sentMessages.clear()
        messageSendOverride = { _, _ ->
            throw HubRejected(403, "MAIN_SESSION_NOT_AUTHORIZED", "Revoked mid-flight")
        }
        c.sync(grokDm.conversationId)
        messageSendOverride = null
        assertTrue(sentMessages.isEmpty())
        assertTrue(c.state.queue.isEmpty())
        assertNull(
            "Server 403 MAIN_SESSION_NOT_AUTHORIZED must clear and never retain drafts",
            c.consumeRejectedDraft(grokDm.conversationId)
        )

        // 2c. Revoked during openDirectDm canonical confirmation (`MainSessionAuthRequired` / 403 `MAIN_SESSION_AUTH_REVOKED`):
        val unconfirmedClient = HubClient(
            initial = c.state.copy(
                canonicalDirectDmRooms = emptyMap(),
                history = emptyMap()
            ),
            port = port,
            version = "0.28.0",
            now = { 1000L }
        ) { saved = it }
        unconfirmedClient.enqueue(grokDm.conversationId, "hit revoke on openDirectDm")
        sentMessages.clear()
        directDmOverride = { throw HubRejected(403, "MAIN_SESSION_AUTH_REVOKED", "Revoked during /direct") }
        unconfirmedClient.sync(grokDm.conversationId)
        directDmOverride = null
        assertTrue(sentMessages.isEmpty())
        assertTrue(unconfirmedClient.state.queue.isEmpty())
        assertNull(unconfirmedClient.consumeRejectedDraft(grokDm.conversationId))

        // 3. P2-3: Legacy `mainSessionAuthVersion == null` queue item with `@mention` targeting local Grok
        //    (both in canonical DM and in a group room) MUST trigger refresh and fail-closed with 0 upstream sends.
        val legacyMentionClient = HubClient(
            initial = c.state.copy(
                queue = listOf(
                    Pending(
                        room = grokDm.conversationId,
                        text = "legacy null-version dm with @grok mention",
                        mentions = listOf(grok),
                        mainSessionAuthVersion = null
                    ),
                    Pending(
                        room = "grp_p23",
                        text = "legacy null-version group with @grok mention",
                        mentions = listOf(grok),
                        mainSessionAuthVersion = null
                    ),
                    Pending(
                        room = cloudDm.conversationId,
                        text = "unrelated cloud msg delivers with mention legacy queue",
                        mainSessionAuthVersion = null
                    )
                )
            ),
            port = port,
            version = "0.28.0",
            now = { 1000L }
        ) { saved = it }

        // First: transient refresh failure holds BOTH legacy @mention items fail-closed with 0 sends.
        sentMessages.clear()
        botsReadOverride = { throw IOException("transient refresh error on legacy @mention") }
        legacyMentionClient.sync(cloudDm.conversationId)
        botsReadOverride = null
        assertEquals(
            listOf(cloudDm.conversationId to "unrelated cloud msg delivers with mention legacy queue"),
            sentMessages
        )
        assertEquals(listOf(grokDm.conversationId, "grp_p23"), legacyMentionClient.state.queue.map { it.room })

        // Second: once refresh succeeds (Grok authorized v3), BOTH legacy @mention items are pruned with 0 sends.
        paths.clear()
        sentMessages.clear()
        legacyMentionClient.sync(grokDm.conversationId)
        assertTrue(paths.any { it.contains("directory/bots") })
        assertTrue("Legacy @mention null-version items must send 0 upstream messages", sentMessages.isEmpty())
        assertTrue(legacyMentionClient.state.queue.isEmpty())
        assertEquals(
            "legacy null-version dm with @grok mention",
            legacyMentionClient.consumeRejectedDraft(grokDm.conversationId)
        )
        assertEquals(
            "legacy null-version group with @grok mention",
            legacyMentionClient.consumeRejectedDraft("grp_p23")
        )
    }

    // --- Pre-release final minimal closure (`RHEA-955` N1 / N2 / N4 · `RHEA-956`) ---

    @Test fun n1GroupCollabAndIsolatedDeniedPreserveDraftsWhileDmErrorCodesClearDrafts() {
        val grok = route("grok-n1")
        val cloud = route("gem-n1", provider = "gemini")
        val foreignCloud = route("foreign-gem-n1", provider = "gemini", account = "other")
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
            put("conversationId", "grp_n1")
            put("hubId", "h")
            put("accountId", "u")
            put("title", "Group N1")
            put("unreadCount", 0)
            put("kind", "group")
            put("lastActivityAtMs", 1000L)
        }

        val c = client()
        c.refreshBots()
        val grokDm = c.openDirectDm(grok)

        // 1. N1 (Group room): pre-existing unrelated group draft + @mention rejected with
        //    COLLAB_PERMISSION_REVOKED and ISOLATED_ACCOUNT_DENIED MUST preserve BOTH the
        //    pre-existing group draft AND the current rejected message text.
        c.enqueue("grp_n1", "existing unrelated group secret draft")
        messageSendOverride = { _, _ -> throw HubRejected(422, "SECRET_REJECTED", "secret") }
        c.sync("grp_n1")
        messageSendOverride = null
        assertEquals(1, c.pendingRejectedDraftCount("grp_n1"))

        c.enqueue("grp_n1", "group msg mentioning disabled bot", mentions = listOf(cloud))
        sentMessages.clear()
        messageSendOverride = { _, _ ->
            throw HubRejected(403, "COLLAB_PERMISSION_REVOKED", "mentioned bot disabled")
        }
        c.sync("grp_n1")
        messageSendOverride = null
        assertTrue(sentMessages.isEmpty())
        assertTrue(c.state.queue.isEmpty())
        assertEquals("该 Bot 已禁用或授权已撤销，无法发起私聊。", c.nodeNotice)
        assertEquals(
            "Group COLLAB_PERMISSION_REVOKED must keep both existing group draft and rejected text",
            2,
            c.pendingRejectedDraftCount("grp_n1")
        )

        c.enqueue("grp_n1", "group msg mentioning isolated bot", mentions = listOf(foreignCloud))
        sentMessages.clear()
        messageSendOverride = { _, _ ->
            throw HubRejected(403, "ISOLATED_ACCOUNT_DENIED", "isolated foreign bot")
        }
        c.sync("grp_n1")
        messageSendOverride = null
        assertTrue(sentMessages.isEmpty())
        assertTrue(c.state.queue.isEmpty())
        assertEquals("跨账号访问已拒绝：该 Bot 仅限所属账号本人使用。", c.nodeNotice)
        assertEquals(
            "Group ISOLATED_ACCOUNT_DENIED must keep existing group drafts and rejected text",
            3,
            c.pendingRejectedDraftCount("grp_n1")
        )
        assertEquals(
            "existing unrelated group secret draft\n\ngroup msg mentioning disabled bot\n\ngroup msg mentioning isolated bot",
            c.consumeRejectedDraft("grp_n1")
        )
        assertNull(c.consumeRejectedDraft("grp_n1"))

        // 2. N1 + N4 (DM room): ALL 4 previously-untested error codes MUST clear pre-existing DM drafts
        //    and MUST NOT retain the rejected message text in a DM room.
        val dmClearCases = listOf(
            "MAIN_SESSION_AGENT_MISMATCH" to "桌面端当前绑定的 Bot 身份与授权记录不一致，请在桌面端重新确认授权。",
            "MAIN_SESSION_SHARED_SCOPE_FORBIDDEN" to "主会话跨端直聊仅限本人私有（仅本人）Bot，共享工作区或多人会话禁止使用。",
            "COLLAB_PERMISSION_REVOKED" to "该 Bot 已禁用或授权已撤销，无法发起私聊。",
            "ISOLATED_ACCOUNT_DENIED" to "跨账号访问已拒绝：该 Bot 仅限所属账号本人使用。"
        )
        for ((errorCode, expectedNotice) in dmClearCases) {
            c.enqueue(grokDm.conversationId, "pre-existing dm draft before $errorCode")
            messageSendOverride = { _, _ -> throw HubRejected(422, "SECRET_REJECTED", "secret") }
            c.sync(grokDm.conversationId)
            messageSendOverride = null
            assertEquals(1, c.pendingRejectedDraftCount(grokDm.conversationId))

            c.enqueue(grokDm.conversationId, "dm msg hitting $errorCode")
            sentMessages.clear()
            messageSendOverride = { _, _ -> throw HubRejected(403, errorCode, "server rejected $errorCode") }
            c.sync(grokDm.conversationId)
            messageSendOverride = null

            assertTrue("DM $errorCode must send 0 upstream messages", sentMessages.isEmpty())
            assertTrue("DM $errorCode must remove queued message", c.state.queue.isEmpty())
            assertEquals(expectedNotice, c.nodeNotice)
            assertEquals(
                "DM $errorCode must wipe pending draft count",
                0,
                c.pendingRejectedDraftCount(grokDm.conversationId)
            )
            assertNull(
                "DM $errorCode must clear pre-existing draft and never retain rejected text",
                c.consumeRejectedDraft(grokDm.conversationId)
            )
        }
    }

    @Test fun n2EmptyQueueDisabledOrRemovedBotDirectoryRefreshClearsDmDraftWithoutAffectingOthersOrFailedRefresh() {
        val grokA = route("grok-n2-a")
        val grokB = route("grok-n2-b")
        val cloud = route("gem-n2", provider = "gemini")
        bots += listOf(
            localGrokBotJson(grokA, "Grok", authorized = true, authVersion = 2L),
            localGrokBotJson(grokB, "Grok", authorized = true, authVersion = 2L),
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
            put("conversationId", "grp_n2")
            put("hubId", "h")
            put("accountId", "u")
            put("title", "Group N2")
            put("unreadCount", 0)
            put("kind", "group")
            put("lastActivityAtMs", 1000L)
        }

        val c = client()
        c.refreshBots()
        val dmA = c.openDirectDm(grokA)
        val dmB = c.openDirectDm(grokB)
        val cloudDm = c.openDirectDm(cloud)

        // Seed rejected drafts in all 4 rooms, then verify queue is EMPTY.
        c.enqueue(dmA.conversationId, "grokA isolated draft")
        c.enqueue(dmB.conversationId, "grokB same-name isolated draft")
        c.enqueue(cloudDm.conversationId, "cloud isolated draft")
        c.enqueue("grp_n2", "group isolated draft")
        messageSendOverride = { _, _ -> throw HubRejected(422, "SECRET_REJECTED", "secret") }
        c.sync(dmA.conversationId)
        messageSendOverride = null

        assertTrue("Queue must be empty before N2 refreshBots checks", c.state.queue.isEmpty())
        assertEquals(1, c.pendingRejectedDraftCount(dmA.conversationId))
        assertEquals(1, c.pendingRejectedDraftCount(dmB.conversationId))
        assertEquals(1, c.pendingRejectedDraftCount(cloudDm.conversationId))
        assertEquals(1, c.pendingRejectedDraftCount("grp_n2"))

        // 1. Disable grokA on server (`enabled = false`), but refreshBots() FAILS ->
        //    MUST NOT clear any drafts (neither grokA nor other healthy bots/groups).
        bots[0] = JsonObject(bots[0] + ("enabled" to JsonPrimitive(false)))
        botsReadOverride = { throw IOException("transient refreshBots failure") }
        assertThrows(IOException::class.java) { c.refreshBots() }
        botsReadOverride = null
        assertEquals(1, c.pendingRejectedDraftCount(dmA.conversationId))
        assertEquals(1, c.pendingRejectedDraftCount(dmB.conversationId))
        assertEquals(1, c.pendingRejectedDraftCount(cloudDm.conversationId))
        assertEquals(1, c.pendingRejectedDraftCount("grp_n2"))

        // 2. Successful refreshBots() with EMPTY queue: grokA (`enabled = false`, omitted by readBotList)
        //    MUST immediately clear dmA's in-memory draft while preserving same-name grokB, cloudDm, and grp_n2.
        c.refreshBots()
        assertTrue(c.state.queue.isEmpty())
        assertEquals(0, c.pendingRejectedDraftCount(dmA.conversationId))
        assertNull("Disabled grokA draft must be cleared immediately on refreshBots() even with empty queue", c.consumeRejectedDraft(dmA.conversationId))
        assertEquals(1, c.pendingRejectedDraftCount(dmB.conversationId))
        assertEquals(1, c.pendingRejectedDraftCount(cloudDm.conversationId))
        assertEquals(1, c.pendingRejectedDraftCount("grp_n2"))

        // Re-enabling and re-authorizing grokA MUST NOT resurrect the cleared draft.
        bots[0] = localGrokBotJson(grokA, "Grok", authorized = true, authVersion = 3L)
        c.refreshBots()
        assertNull(c.consumeRejectedDraft(dmA.conversationId))

        // 3. Removing grokB completely from the server directory with EMPTY queue ->
        //    refreshBots() clears dmB's draft while preserving cloudDm and grp_n2.
        bots.removeAt(1)
        c.refreshBots()
        assertEquals(0, c.pendingRejectedDraftCount(dmB.conversationId))
        assertNull("Removed grokB draft must be cleared on refreshBots() even with empty queue", c.consumeRejectedDraft(dmB.conversationId))
        assertEquals("cloud isolated draft", c.consumeRejectedDraft(cloudDm.conversationId))
        assertEquals("group isolated draft", c.consumeRejectedDraft("grp_n2"))

        // 4. Cold-start (`botList == null`) with EMPTY queue: cloud bot explicitly disabled (`enabled = false`)
        //    in fresh directory response clears its DM draft on first refreshBots() while leaving group draft intact.
        val cold = HubClient(
            initial = c.state.copy(botList = null, queue = emptyList()),
            port = port,
            version = "0.28.0",
            now = { 1000L }
        ) { saved = it }
        cold.enqueue(cloudDm.conversationId, "cold cloud draft before disable")
        cold.enqueue("grp_n2", "cold group draft kept")
        messageSendOverride = { _, _ -> throw HubRejected(422, "SECRET_REJECTED", "secret") }
        cold.sync(cloudDm.conversationId)
        messageSendOverride = null
        assertNull(cold.state.botList)
        assertTrue(cold.state.queue.isEmpty())
        assertEquals(1, cold.pendingRejectedDraftCount(cloudDm.conversationId))

        val cloudIdx = bots.indexOfFirst { it.getValue("route").jsonObject.botRoute() == cloud }
        bots[cloudIdx] = JsonObject(bots[cloudIdx] + ("enabled" to JsonPrimitive(false)))
        cold.refreshBots()
        assertNull(cold.consumeRejectedDraft(cloudDm.conversationId))
        assertEquals("cold group draft kept", cold.consumeRejectedDraft("grp_n2"))
    }

    @Test fun n4ColdStartGroupMentionLegacyQueueFailsClosedOnRefreshFailureAndAfterRefresh() {
        val grok = route("grok-n4-cold")
        val cloud = route("gem-n4-cold", provider = "gemini")
        bots += listOf(
            localGrokBotJson(grok, "Grok", authorized = true, authVersion = 3L),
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
            put("conversationId", "grp_n4_cold")
            put("hubId", "h")
            put("accountId", "u")
            put("title", "Group N4 Cold")
            put("unreadCount", 0)
            put("kind", "group")
            put("lastActivityAtMs", 1000L)
        }

        val bootstrap = client()
        bootstrap.refreshBots()
        val cloudDm = bootstrap.openDirectDm(cloud)

        // True cold-start (`botList == null`) with a legacy `mainSessionAuthVersion == null` group message
        // carrying `@mention` of local Grok (`HubClient.kt:1254-1262` cold-start path).
        val cold = HubClient(
            initial = bootstrap.state.copy(
                botList = null,
                queue = listOf(
                    Pending(
                        room = "grp_n4_cold",
                        text = "cold-start group @grok legacy msg",
                        mentions = listOf(grok),
                        mainSessionAuthVersion = null
                    ),
                    Pending(
                        room = cloudDm.conversationId,
                        text = "cloud ok during cold-start group mention refresh failure",
                        mainSessionAuthVersion = null
                    )
                )
            ),
            port = port,
            version = "0.28.0",
            now = { 1000L }
        ) { saved = it }

        // 1. Transient refresh failure on cold start: holds group @mention fail-closed (0 upstream sends),
        //    keeps botList null, and still delivers unrelated cloud message.
        paths.clear()
        sentMessages.clear()
        botsReadOverride = { throw IOException("transient cold-start refresh failure") }
        cold.sync(cloudDm.conversationId)
        botsReadOverride = null

        assertTrue(
            "Cold-start group @mention must force directory refresh",
            paths.any { it.contains("directory/bots") }
        )
        assertEquals(
            listOf(cloudDm.conversationId to "cloud ok during cold-start group mention refresh failure"),
            sentMessages
        )
        assertNull(cold.state.botList)
        assertEquals(listOf("grp_n4_cold"), cold.state.queue.map { it.room })
        assertEquals("正在核验 Bot 授权状态，暂未发送待发消息。", cold.nodeNotice)
        assertNull(cold.consumeRejectedDraft("grp_n4_cold"))

        // 2. Refresh succeeds on cold start: group @mention is pruned with ZERO upstream sends
        //    and preserves the group message draft for user editing.
        paths.clear()
        sentMessages.clear()
        cold.sync("grp_n4_cold")

        assertTrue(paths.any { it.contains("directory/bots") })
        assertNotNull(cold.state.botList)
        assertTrue("Cold-start group @mention must send 0 upstream messages", sentMessages.isEmpty())
        assertTrue(cold.state.queue.isEmpty())
        assertEquals(
            "该条待发消息因主会话直聊权限或会话范围限制未发送，已从队列移除，不影响其他会话。",
            cold.nodeNotice
        )
        assertEquals("cold-start group @grok legacy msg", cold.consumeRejectedDraft("grp_n4_cold"))
    }
}
