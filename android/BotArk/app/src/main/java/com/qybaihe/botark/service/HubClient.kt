package com.qybaihe.botark.service

import java.io.IOException
import com.qybaihe.botark.BuildConfig
import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

internal const val PROTOCOL = "hub-protocol/1.0"
internal fun versionNumber(value: String): Long {
    val parts = value.split('.')
    require(parts.size == 3 && parts.all { it.matches(Regex("0|[1-9][0-9]{0,2}")) })
    return parts.fold(0L) { total, part -> total * 1000 + part.toLong() }
}

@Serializable internal data class HubProfile(val hubId: String, val accountId: String,
    val displayName: String, val endpointUrl: String, val workspace: String? = null,
    val denied: Set<ContactAction> = emptySet(), val revision: String = "") {
    init {
        require(listOf(hubId, accountId).all { it.matches(Regex("[a-zA-Z0-9_.@-]{1,128}")) })
        require(workspace == null || workspace.matches(Regex("[a-zA-Z0-9_.-]{1,128}")))
        val url = endpointUrl.toHttpUrl()
        require(displayName.isNotBlank() && safeUrl(url, BuildConfig.DEBUG && url.host == "127.0.0.1") && url.encodedPath == "/" && url.query == null)
    }
    val key get() = "$hubId::$accountId"
}
@Serializable internal data class Grant(val deviceId: String, val fingerprint: String, val token: String,
    val refresh: String, val expires: Long)
@Serializable internal data class Pending(val room: String, val text: String, val id: String = UUID.randomUUID().toString(),
    val mentions: List<BotRoute> = emptyList())
@Serializable internal data class HubState(
    val profile: HubProfile, val grant: Grant? = null, val queue: List<Pending> = emptyList(),
    val previews: JsonArray = JsonArray(emptyList()), val history: Map<String, JsonObject> = emptyMap(),
    val cachedAt: Long = 0, val blocked: Boolean = false, val appliedRevision: String? = null,
    val expanded: Map<String, Map<String, Boolean>> = emptyMap()
)

internal class HubRejected(val status: Int) : IOException()
internal class ClockSkew : IOException()
internal class InvalidPairing : IOException()
internal class Unauthorized : IOException()
internal class NodeOffline(val queueable: Boolean) : IOException()
internal const val NODE_NOTICE = "桌面本地执行节点离线，云端 Bot 可继续使用。"
internal class Revoked : IOException()
internal fun JsonObject.field(name: String) = getValue(name).jsonPrimitive.content
internal fun interface HubPort {
    fun request(profile: HubProfile, path: String, bearer: String?, body: JsonObject?, id: String?): JsonObject
    fun requestAt(profile: HubProfile, path: String, bearer: String?, body: JsonObject?, id: String?, timestamp: Long) =
        request(profile, path, bearer, body, id)
}

internal class HttpsHub(
    internal val http: okhttp3.OkHttpClient = secureClient(loopback = BuildConfig.DEBUG).retryOnConnectionFailure(false).build()
) : HubPort {
    override fun request(profile: HubProfile, path: String, bearer: String?, body: JsonObject?, id: String?): JsonObject =
        requestAt(profile, path, bearer, body, id, System.currentTimeMillis())

    override fun requestAt(profile: HubProfile, path: String, bearer: String?, body: JsonObject?, id: String?, timestamp: Long): JsonObject {
        val url = profile.endpointUrl.toHttpUrl().newBuilder().addPathSegments("api/hub/v1")
        path.split('/').forEach { url.addPathSegment(it) }
        val builder = Request.Builder().url(url.build())
        bearer?.let { builder.header("Authorization", "Bearer $it") }
        id?.let { builder.header("Idempotency-Key", it) }
        body?.let {
            builder.header("X-Hub-Timestamp", timestamp.toString())
                .header("X-Hub-Nonce", UUID.randomUUID().toString())
                .post(it.toString().toRequestBody("application/json".toMediaType()))
        }
        return http.newCall(builder.build()).execute().use { response ->
            val source = response.body!!.source()
            require(!source.request(4L * 1024 * 1024 + 1))
            val data = runCatching { Json.parseToJsonElement(source.readUtf8()).jsonObject }.getOrNull()
            if (data?.get("code")?.jsonPrimitive?.content?.lowercase() in setOf("device_revoked", "credential_revoked")) throw Revoked()
            if (response.code == 401) throw Unauthorized()
            if (data == null) throw HubRejected(response.code)
            if (response.code == 503 && data["code"] == JsonPrimitive("EXECUTION_NODE_OFFLINE")) {
                throw NodeOffline(data["details"]?.jsonObject?.get("queueable") == JsonPrimitive(true))
            }
            if (!response.isSuccessful || data["ok"]?.jsonPrimitive?.booleanOrNull != true) throw HubRejected(response.code)
            data
        }
    }
}

// One serialized owner per namespace. Never resolve a mutable "current Hub" inside an operation.
internal class HubClient(initial: HubState, private val port: HubPort, private val version: String,
    private val now: () -> Long = System::currentTimeMillis, private val persist: (HubState) -> Unit) {
    @Volatile var state = initial
        private set
    @Volatile var supportsWorkspace = false
        private set
    private val profile get() = state.profile
    private fun save(next: HubState) {
        persist(next)
        state = next
    }

    @Volatile var nodeNotice: String? = null
        private set
    private var stream: HubStream? = null

    private fun invalidate(room: String? = null, membership: Boolean = false) {
        stream?.close()
        stream = null
        nodeNotice = null
        state = if (!membership) HubState(profile) else state.copy(
            appliedRevision = null,
            previews = JsonArray(state.previews.filterNot { it.jsonObject.field("conversationId") == room }),
            expanded = state.expanded - room.orEmpty(),
            history = state.history.filterKeys { it != room },
            queue = state.queue.filterNot { it.room == room })
        persist(state)
    }

    @Synchronized fun setExpanded(room: String, messageId: String, value: Boolean) {
        val messages = state.history[room]?.get("messages")?.jsonArray ?: return
        if (messages.none { it.jsonObject.field("messageId") == messageId }) return
        val choices = state.expanded[room].orEmpty() + (messageId to value)
        save(state.copy(expanded = state.expanded + (room to choices)))
    }

    @Synchronized fun listen(room: String?, notify: (StreamSignal) -> Unit): HubStream {
        if (offsetMs == null) probe()
        check(!state.blocked && state.grant != null)
        stream?.close()
        val ticket = call("ws/tickets", token(), buildJsonObject { put("ttlMs", 15000) }).field("ticket")
        val device = state.grant!!.deviceId
        lateinit var handle: HubStream
        handle = HubStream(profile, device, room) { signal ->
            synchronized(this) {
                if (stream !== handle || state.grant?.deviceId != device) return@synchronized
                when (signal) {
                    StreamSignal.DEVICE_REVOKED -> invalidate()
                    StreamSignal.MEMBERSHIP_REVOKED -> invalidate(room, true)
                    else -> Unit
                }
                notify(signal)
            }
        }
        stream = handle
        return handle.start((port as HttpsHub).http, ticket,
            state.history[room]?.get("resumeCursor")?.jsonPrimitive?.content)
    }

    // Per client, never shared across origins through the pooled transport.
    private var offsetMs: Long? = null
    private fun serverNow() = now() + (offsetMs ?: 0L)

    // Public entry points are serialized per client. Replay at most once with the same id.
    private fun call(path: String, token: String? = null, body: JsonObject? = null, id: String? = null): JsonObject {
        fun request(bearer: String?) = port.requestAt(profile, path, bearer, body, id, serverNow())
        try {
            return try {
                request(token)
            } catch (e: Unauthorized) {
                if (path == "pairing/complete") throw InvalidPairing()
                if (path == "sessions/refresh") throw Revoked()
                if (token == null) throw e
                request(token(force = true))
            }
        } catch (e: Revoked) {
            if (state.grant != null) invalidate()
            throw e
        }
    }

    @Synchronized fun probe(): String {
        val start = now()
        supportsWorkspace = false
        val hello = call("health")
        val protocol = hello["protocolVersion"]?.jsonPrimitive?.content
        val minimum = hello["minClientVersion"]?.jsonPrimitive?.content
        val compatible = protocol == PROTOCOL && hello["hubId"]?.jsonPrimitive?.content == profile.hubId &&
            minimum != null && runCatching { versionNumber(minimum) <= versionNumber(version) }.getOrDefault(false)
        if (compatible) {
            val server = hello.getValue("serverTimeMs").jsonPrimitive.long
            // Upper bound at receipt (server sampled after request start). This
            // avoids underestimating age when the response leg is slower.
            val offset = server - start
            if (offset !in -60_000L..60_000L || server - now() !in -60_000L..60_000L) throw ClockSkew()
            offsetMs = offset
        }
        supportsWorkspace = compatible && (hello["capabilities"] as? JsonArray)
            ?.contains(JsonPrimitive(WORKSPACE_CAPABILITY)) == true
        val blocked = !compatible
        if (state.blocked != blocked) save(state.copy(blocked = blocked))
        return "${protocol ?: "未知协议"} · ${now() - start} ms" +
            if (compatible) "" else " · 身份或版本不兼容，需升级（最低 ${minimum ?: "未知"}）"
    }

    private fun accept(data: JsonObject, previous: Grant?) {
        val device = data.getValue("device").jsonObject
        require(device.field("accountId") == profile.accountId)
        val grant = Grant(device.field("deviceId"), device.field("deviceKeyFingerprint"),
            data.field("accessToken"), data.field("refreshToken"), device.field("accessExpiresAtMs").toLong())
        val issued = device.field(if (previous == null) "createdAtMs" else "lastSeenAtMs").toLong()
        require(grant.expires - issued in 1..900_000)
        require(grant.expires - serverNow() in 1..900_000 && grant.token.isNotBlank() && grant.refresh.isNotBlank())
        require(grant.deviceId.isNotBlank() && grant.fingerprint.isNotBlank())
        if (previous != null) require(grant.deviceId == previous.deviceId && grant.fingerprint == previous.fingerprint)
        save(state.copy(grant = grant))
    }

    @Synchronized fun rename(name: String) {
        save(state.copy(profile = profile.copy(displayName = name)))
    }

    // Apply restrictions locally before attempting a remote change. Expansions require an ACK.
    @Synchronized fun setWorkspace(workspace: String?, denied: Set<ContactAction> = emptySet()): Boolean {
        // Persist intent first. Neither the old policy nor an unconfirmed retry can authorize contacts.
        val updated = profile.copy(workspace = workspace, denied = denied.toSet(), revision = "")
        save(state.copy(profile = updated, appliedRevision = null))
        if (state.grant == null) return false
        probe()
        if (!supportsWorkspace) return false
        val mode = if (workspace == null) "isolated_account" else "shared_workspace"
        val requestId = UUID.randomUUID().toString()
        val response = call("workspace/membership", token(), buildJsonObject {
            put("workspaceMode", mode)
            workspace?.let { put("workspaceId", it) }
            put("denied", Json.encodeToJsonElement(updated.denied))
        }, requestId)
        require(response["ok"] == JsonPrimitive(true) &&
            response["accountId"] == JsonPrimitive(updated.accountId) &&
            response["workspaceMode"] == JsonPrimitive(mode) &&
            // The TS Hub omits workspaceId for isolated accounts. Rust sends null.
            (response["workspaceId"] ?: JsonNull) == JsonPrimitive(workspace))
        val returned = response["denied"] as? JsonArray
        require(returned != null && returned.size == updated.denied.size &&
            updated.denied.all { JsonPrimitive(it.name) in returned })
        val revision = response["revision"] as? JsonPrimitive
        require(revision != null && revision.isString && revision.content.isNotBlank())
        val serverRevision = revision.content
        save(state.copy(profile = updated.copy(revision = serverRevision), appliedRevision = serverRevision))
        return true
    }

    @Synchronized fun contacts(peers: List<HubClient>): List<Contact> {
        if (profile.workspace == null || state.appliedRevision != profile.revision ||
            ContactAction.DIRECTORY in profile.denied) return emptyList()
        probe()
        if (!supportsWorkspace) return emptyList()
        val grants = call("workspace/contacts", token()).getValue("grants").jsonArray
        require(grants.size <= 1000)
        val directory = state.directory(peers.map { it.state },
            grants.map { Json.decodeFromJsonElement<ContactGrant>(it) }, serverNow())
        require(directory.distinctBy { it.grant.source to it.grant.target }.size == directory.size)
        return directory
    }

    @Synchronized fun dispatch(peers: List<HubClient>, selected: Contact, action: ContactAction,
        input: String, requestId: String): String {
        require(requestId.isNotBlank())
        val fresh = contacts(peers).singleOrNull { it == selected } ?: error("Authorization changed")
        val body = fresh.command(action, input)
        val reply = call("workspace/actions", token(), body, requestId)
        check(reply.field("requestId") == requestId && reply["target"] == body["target"] &&
            reply["source"] == body["source"] && reply.field("action") == action.name)
        return reply.field("status").also { check(it in setOf("accepted", "completed")) }
    }

    @Synchronized fun pair(ticket: String) {
        require(ticket.isNotBlank() && state.grant == null)
        probe()
        check(!state.blocked)
        accept(call("pairing/complete", body = buildJsonObject {
            put("pairingToken", ticket)
            put("deviceName", "BotArk Android")
            put("platform", "android")
            putJsonArray("requestedScopes") { add("sync:read"); add("sync:write") }
        }), null)
    }

    private fun token(force: Boolean = false): String {
        val grant = checkNotNull(state.grant)
        if (force || grant.expires - serverNow() !in 5_001..900_000) {
            val start = now()
            val body = buildJsonObject {
                put("refreshToken", grant.refresh)
                put("deviceId", grant.deviceId)
                put("publicKeyFingerprint", grant.fingerprint)
            }
            val result = try { call("sessions/refresh", body = body) }
            catch (e: java.net.SocketTimeoutException) {
                if (now() - start !in 0..15_000 || state.grant != grant) throw e
                call("sessions/refresh", body = body)
            }
            accept(result, grant)
        }
        return state.grant!!.token
    }

    @Synchronized fun enqueue(room: String, text: String, mentions: List<BotRoute> = emptyList()) {
        check(state.grant != null && !state.blocked && text.isNotBlank() && text.length <= 16000)
        require(state.previews.any { it.jsonObject.field("conversationId") == room })
        require(mentions.all { it.hub == profile.hubId })
        save(state.copy(queue = state.queue + Pending(room, text, mentions = mentions.distinct())))
        nodeNotice = null
    }

    // A configuration notification cannot select a room or flush the outbox.
    @Synchronized fun refreshPreviews(): Set<String> {
        probe()
        if (state.blocked) return emptySet()
        val previews = call("conversations/previews", token()).getValue("previews").jsonArray
        require(previews.size <= 2000)
        val ids = previews.map { item ->
            val preview = item.jsonObject
            require(preview.field("title").length <= 1024 && preview.field("unreadCount").toLong() >= 0)
            preview.field("conversationId").also { require(it.matches(Regex("[A-Za-z0-9_:-]+"))) }
        }.toSet()
        require(ids.size == previews.size)
        val history = state.history.filter { (id, value) ->
            id in ids && now() - (value["cachedAt"]?.jsonPrimitive?.longOrNull ?: 0L) in 0..86400000
        }
        save(state.copy(previews = previews, history = history, cachedAt = now(),
            expanded = state.expanded.filterKeys { it in ids }))
        return ids
    }

    @Synchronized fun sync(room: String? = null) {
        val ids = refreshPreviews()
        if (state.blocked) return
        for (msg in state.queue) {
            // A room may disappear while offline. Never block unrelated cloud sends.
            if (msg.room !in ids) {
                save(state.copy(queue = state.queue.filterNot { it.room == msg.room }, appliedRevision = null))
                nodeNotice = "会话已不可用，已移除该会话的待发消息并暂停协作。"
                continue
            }
            check(msg.room.matches(Regex("[A-Za-z0-9_:-]+")))
            val result = try {
                call("conversations/${msg.room}/messages", token(), buildJsonObject {
                    put("text", msg.text)
                    if (msg.mentions.isNotEmpty()) put("mentions", Json.encodeToJsonElement(msg.mentions))
                }, msg.id)
            } catch (e: NodeOffline) {
                nodeNotice = NODE_NOTICE + "消息仍在本机待发。"
                continue
            }
            if (result["routingReceipts"]?.jsonArray?.any {
                it.jsonObject["deliveryStatus"] == JsonPrimitive("node_offline_queueable")
            } == true) nodeNotice = NODE_NOTICE + "群消息已提交，本地任务可排队，请勿重复发送。"
            save(state.copy(queue = state.queue.filterNot { it.id == msg.id }))
        }
        if (room != null && room in ids) {
            require(room.matches(Regex("[A-Za-z0-9_:-]+")))
            val snapshot = call("conversations/$room/snapshot", token())
            require(snapshot.getValue("messages").jsonArray.all {
                val message = it.jsonObject
                message.field("conversationId") == room && message.field("authorId").isNotBlank() &&
                    message.field("text").length <= 1_000_000
            })
            val cached = JsonObject(snapshot + ("cachedAt" to JsonPrimitive(now())))
            save(state.copy(history = state.history + (room to cached)))
        }
    }
}
