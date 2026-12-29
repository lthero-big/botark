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
    val refresh: String, val expires: Long, val attachmentRead: Boolean = false, val syncWrite: Boolean? = null,
    val deviceManage: Boolean = false)
@Serializable internal data class Pending(
    val room: String,
    val text: String,
    val id: String = UUID.randomUUID().toString(),
    val mentions: List<BotRoute> = emptyList(),
    val reply: String? = null,
    val files: List<Upload> = emptyList(),
    val quoteSelection: MessageTextQuoteSelector? = null
)
@Serializable internal data class HubState(
    val profile: HubProfile, val grant: Grant? = null, val queue: List<Pending> = emptyList(),
    val previews: JsonArray = JsonArray(emptyList()), val history: Map<String, JsonObject> = emptyMap(),
    val cachedAt: Long = 0, val blocked: Boolean = false, val appliedRevision: String? = null,
    val lastConfigSeq: Long = 0,
    val notifiedRuns: Set<String>? = null,
    val collabMuted: Boolean = false,
    val lastReadMessageId: Map<String,String> = emptyMap(),
    val anchors: Map<String,String> = emptyMap(),
    val expanded: Map<String, Map<String, Boolean>> = emptyMap(),
    val user: HubAuthUser? = null,
    val mustChangePassword: Boolean = false,
    val publicOrigin: String? = null,
    val botList: HubBotList? = null
)

internal open class HubRejected(val status: Int, val errorCode: String? = null, val errorMessage: String? = null) :
    IOException(errorMessage ?: "HTTP $status")
internal class ClockSkew : IOException()
internal class InvalidPairing : IOException()
internal class Unauthorized(val errorCode: String? = null, val errorMessage: String? = null) :
    IOException(errorMessage ?: "Unauthorized")
internal class NodeOffline(val queueable: Boolean) : IOException()
internal const val NODE_NOTICE = "桌面本地执行节点离线，云端 Bot 可继续使用。"
internal class Revoked(val reason: RevocationReason = RevocationReason.DEVICE_REVOKED, val rawCode: String? = null) :
    IOException(reason.name)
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
        path.substringBefore('?').split('/').forEach { url.addPathSegment(it) }
        if ('?' in path) url.encodedQuery(path.substringAfter('?'))
        val builder = Request.Builder().url(url.build())
        bearer?.let { builder.header("Authorization", "Bearer $it") }
        id?.let { builder.header("Idempotency-Key", it) }
        // Without these the Hub answers with the names and groups an old client reported.
        if (path.startsWith("directory/bots")) builder.header("X-Hub-Capabilities", BOT_LIST_CAPABILITIES)
        body?.let {
            builder.header("X-Hub-Timestamp", timestamp.toString())
                .header("X-Hub-Nonce", UUID.randomUUID().toString())
                .post(it.toString().toRequestBody("application/json".toMediaType()))
        }
        return http.newCall(builder.build()).execute().use { response ->
            val source = response.body!!.source()
            val limit = if ("/attachments/" in path) 28L else 4L
            require(!source.request(limit * 1024 * 1024 + 1))
            val data = runCatching { Json.parseToJsonElement(source.readUtf8()).jsonObject }.getOrNull()
            val errorObj = data?.get("error") as? JsonObject
            val rawCode = data?.string("code") ?: errorObj?.string("code") ?: data?.string("error")
            val rawMessage = data?.string("message") ?: errorObj?.string("message")
            val normalizedCode = rawCode?.trim()?.lowercase()?.replace(Regex("[\\s-]+"), "_")
            if (normalizedCode in setOf("user_disabled", "account_disabled", "account_suspended")) {
                throw Revoked(RevocationReason.USER_DISABLED, rawCode)
            }
            if (normalizedCode in setOf("device_revoked", "credential_revoked")) {
                throw Revoked(RevocationReason.DEVICE_REVOKED, rawCode)
            }
            if (normalizedCode in setOf("force_logout", "session_revoked")) {
                throw Revoked(RevocationReason.FORCE_LOGOUT, rawCode)
            }
            if (normalizedCode in setOf("must_change_password", "password_change_required")) {
                throw MustChangePassword()
            }
            if (response.code == 401) {
                val mapped = canonicalizeAuthErrorCode(rawCode, 401)
                if (mapped in setOf(
                        HubAuthErrorCode.INVALID_CREDENTIALS,
                        HubAuthErrorCode.OAUTH_STATE_INVALID,
                        HubAuthErrorCode.OAUTH_PKCE_MISMATCH
                    )
                ) {
                    throw HubAuthRejected(401, mapped, rawCode, rawMessage)
                }
                throw Unauthorized(rawCode, rawMessage)
            }
            if (data == null) throw HubRejected(response.code)
            if (response.code == 503 && data["code"] == JsonPrimitive("EXECUTION_NODE_OFFLINE")) {
                throw NodeOffline(data["details"]?.jsonObject?.get("queueable") == JsonPrimitive(true))
            }
            if (!response.isSuccessful || data["ok"]?.jsonPrimitive?.booleanOrNull != true) {
                val mapped = canonicalizeAuthErrorCode(rawCode, response.code)
                if (rawCode != null && mapped != HubAuthErrorCode.UNKNOWN) {
                    throw HubAuthRejected(response.code, mapped, rawCode, rawMessage)
                }
                throw HubRejected(response.code, rawCode, rawMessage)
            }
            data
        }
    }
}

// One serialized owner per namespace. Never resolve a mutable "current Hub" inside an operation.
internal class HubClient(initial: HubState, private val port: HubPort, private val version: String,
    private val now: () -> Long = System::currentTimeMillis, private val persist: (HubState) -> Unit) {
    @Volatile var state = sanitizeHubState(initial)
        private set
    @Volatile var supportsWorkspace = false
        private set
    private val profile get() = state.profile
    private fun save(next: HubState) {
        val clean = sanitizeHubState(next)
        persist(clean)
        state = clean
    }

    @Volatile var nodeNotice: String? = null
        private set
    @Volatile var lastRevokedReason: RevocationReason? = null
        private set
    @Volatile var authMethods: HubAuthMethods = HubAuthMethods()
        private set
    private var stream: HubStream? = null

    private fun ensurePasswordReady() {
        if (state.mustChangePassword) throw MustChangePassword()
    }

    @Synchronized internal fun replaceState(next: HubState) {
        require(next.profile.key == profile.key && next.profile.endpointUrl == profile.endpointUrl)
        collab = null
        stream?.close()
        stream = null
        lastRevokedReason = null
        save(next)
    }

    private fun invalidate(room: String? = null, membership: Boolean = false, reason: RevocationReason? = null) {
        collab = null
        stream?.close()
        stream = null
        nodeNotice = null
        if (!membership) lastRevokedReason = reason
        state = if (!membership) HubState(profile) else state.copy(
            appliedRevision = null,
            previews = JsonArray(state.previews.filterNot { it.jsonObject.field("conversationId") == room }),
            anchors = state.anchors - room.orEmpty(), lastReadMessageId = state.lastReadMessageId - room.orEmpty(),
            expanded = state.expanded - room.orEmpty(),
            history = state.history.filterKeys { it != room },
            queue = state.queue.filterNot { it.room == room },
            botList = state.botList?.let { list ->
                list.pruneChats(profile, list.chats.filterValues { it.room != room })
            })
        persist(state)
    }

    @Synchronized internal fun handleStreamSignal(room: String?, signal: StreamSignal) {
        when (signal) {
            StreamSignal.USER_DISABLED -> invalidate(reason = RevocationReason.USER_DISABLED)
            StreamSignal.DEVICE_REVOKED -> invalidate(reason = RevocationReason.DEVICE_REVOKED)
            StreamSignal.MEMBERSHIP_REVOKED -> invalidate(room, true)
            else -> Unit
        }
    }

    @Volatile private var snapshotFeed: CollabFeed? = null
    // Re-check the current membership and workspace even when a refresh failed.
    var collab: CollabFeed?
        get() {
            val feed = snapshotFeed ?: return null
            val rooms = state.previews.map { it.jsonObject.id("conversationId") }.toSet()
            fun visible(item: Collaboration) = item.topic.room in rooms &&
                (item.topic.caller.account == profile.accountId || sharedRoom(item.topic.room))
            return feed.copy(runs = feed.runs.filter(::visible),threads = feed.threads.filter(::visible),
                detail = feed.detail?.takeIf { visible(it.thread) })
        }
        private set(value) { snapshotFeed = value }
    private fun sharedRoom(room: String): Boolean {
        val conversation = state.history[room]?.get("conversation") as? JsonObject ?: return false
        return conversation.string("conversationId") == room && isSharedGroup(conversation.string("kind"))
    }

    private val collaborationApi get() = CollabApi(profile,::sharedRoom) { path, body, key ->
        val bearer = token()
        if (body != null) check(state.grant?.syncWrite == true)
        call(path,bearer,body,key)
    }

    @Synchronized fun muteCollab(value: Boolean) = save(state.copy(collabMuted = value))

    @Synchronized fun refreshCollab(room: String?, selected: Topic?, notify: () -> Unit) {
        if (state.blocked || state.mustChangePassword || state.grant == null || build.runtime != "rust") {
            collab = null
            return
        }
        val rooms = state.previews.map { it.jsonObject.id("conversationId") }.toSet()
        val feed = try {
            if (state.grant?.syncWrite == null) token(force = true)
            collaborationApi.load(rooms,room,selected)
        } catch (e: Exception) {
            if (e is Revoked || e is Unauthorized || state.grant == null) throw e
            collab = if (e is HubRejected && e.status in setOf(404,405,501)) null
                else (collab ?: CollabFeed()).copy(error = "协作暂不可用，请刷新或检查权限")
            return
        }
        val previous = state.notifiedRuns
        val finished = terminalIds(feed)
        val seen = previous.orEmpty() + finished
        if (previous != seen) save(state.copy(notifiedRuns = seen))
        collab = feed
        if (previous != null && !state.collabMuted && finished.any { it !in previous }) notify()
    }

    @Synchronized fun changeCollab(item: Collaboration, action: CollabAction, label: String) {
        check(!state.blocked && state.grant?.syncWrite == true)
        val feed = checkNotNull(collab)
        require(item in feed.runs || item in feed.threads || item in feed.detail?.runs.orEmpty())
        require(state.previews.any { it.jsonObject.id("conversationId") == item.topic.room })
        collaborationApi.change(item,action,label)
    }

    @Synchronized fun setExpanded(room: String, messageId: String, value: Boolean) {
        val messages = state.history[room]?.get("messages")?.jsonArray ?: return
        if (messages.none { it.jsonObject.field("messageId") == messageId }) return
        val choices = state.expanded[room].orEmpty() + (messageId to value)
        save(state.copy(expanded = state.expanded + (room to choices)))
    }

    @Synchronized fun listen(room: String?, notify: (StreamSignal) -> Unit): HubStream {
        ensurePasswordReady()
        if (offsetMs == null) probe()
        check(!state.blocked && state.grant != null)
        stream?.close()
        val ticket = call("ws/tickets", token(), buildJsonObject { put("ttlMs", 15000) }).field("ticket")
        val device = state.grant!!.deviceId
        lateinit var handle: HubStream
        handle = HubStream(profile, device, room) { signal ->
            synchronized(this) {
                if (stream !== handle || state.grant?.deviceId != device) return@synchronized
                handleStreamSignal(room, signal)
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
                if (path == "sessions/refresh") throw Revoked(RevocationReason.DEVICE_REVOKED, e.errorCode)
                if (token == null || path in setOf("auth/login", "auth/register", "auth/oauth/exchange")) throw e
                request(token(force = true))
            }
        } catch (e: MustChangePassword) {
            if (state.grant != null && !state.mustChangePassword) {
                save(state.copy(mustChangePassword = true))
            }
            throw e
        } catch (e: Revoked) {
            if (state.grant != null) invalidate(reason = e.reason)
            else lastRevokedReason = e.reason
            throw e
        }
    }

    @Volatile var build = HubBuild()
        private set

    @Synchronized fun probe(): String {
        val start = now()
        supportsWorkspace = false
        build = HubBuild()
        val hello = call("health")
        authMethods = HubAuthMethods.parse(hello)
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
            build = HubBuild(hello.string("runtime"), hello.string("hubVersion"),
                hello.string("buildCommit"), hello.string("builtAt"))
        }
        supportsWorkspace = compatible && (hello["capabilities"] as? JsonArray)
            ?.contains(JsonPrimitive(WORKSPACE_CAPABILITY)) == true
        val blocked = !compatible
        val origin = if (compatible) trustedOrigin(hello.string("publicOrigin")) else null
        if (state.blocked != blocked || state.publicOrigin != origin)
            save(state.copy(blocked = blocked, publicOrigin = origin))
        return "${protocol ?: "未知协议"} · ${now() - start} ms" +
            if (compatible) "" else " · 身份或版本不兼容，需升级（最低 ${minimum ?: "未知"}）"
    }

    @Synchronized fun fetchAuthMethods(): HubAuthMethods {
        val healthFallback = runCatching { call("health") }.getOrNull()
        val methods = HubAuthCoordinator.fetchMethodsWithFallback(profile, healthFallback, port, serverNow())
        authMethods = methods
        return methods
    }

    private fun accept(data: JsonObject, previous: Grant?) {
        val grant = parseValidatedGrant(data, profile, previous, serverNow())
        val parsedUser = HubAuthUser.fromJson(data["user"] as? JsonObject) ?: state.user
        val mustChange = when {
            data["mustChangePassword"]?.jsonPrimitive?.booleanOrNull != null ->
                data["mustChangePassword"]!!.jsonPrimitive.boolean
            data["user"] is JsonObject -> parsedUser?.mustChangePassword == true
            else -> state.mustChangePassword
        }
        lastRevokedReason = null
        save(state.copy(grant = grant, user = parsedUser, mustChangePassword = mustChange))
    }

    @Synchronized fun loginWithPassword(
        identifier: String,
        password: String,
        attachments: Boolean = false,
        deviceName: String = "BotArk Android"
    ): HubAuthUser? {
        val trimmed = identifier.trim()
        require(trimmed.isNotBlank() && password.isNotBlank()) { "请输入邮箱/用户名和密码" }
        probe()
        check(!state.blocked)
        val response = call("auth/login", body = buildJsonObject {
            put("username", trimmed)
            if ('@' in trimmed) put("email", trimmed.lowercase())
            put("password", password)
            put("deviceName", deviceName)
            put("platform", "android")
            putJsonArray("requestedScopes") {
                add("sync:read")
                add("sync:write")
                add("device:manage")
                if (attachments) add("attachment:read")
            }
        })
        accept(response, null)
        return state.user
    }

    @Synchronized fun registerWithInvite(
        inviteToken: String,
        email: String,
        password: String,
        displayName: String? = null,
        username: String? = null,
        attachments: Boolean = false,
        deviceName: String = "BotArk Android"
    ): HubAuthUser? {
        val trimmedInvite = inviteToken.trim()
        val trimmedEmail = email.trim().lowercase()
        require(trimmedInvite.isNotBlank() && trimmedEmail.isNotBlank() && password.isNotBlank()) {
            "请完整填写邀请码、邮箱与密码"
        }
        probe()
        check(!state.blocked)
        val regResponse = call("auth/register", body = buildJsonObject {
            put("inviteToken", trimmedInvite)
            put("email", trimmedEmail)
            put("password", password)
            displayName?.trim()?.takeIf { it.isNotEmpty() }?.let { put("displayName", it) }
            username?.trim()?.takeIf { it.isNotEmpty() }?.let { put("username", it) }
        })
        if ("device" in regResponse && "accessToken" in regResponse) {
            accept(regResponse, null)
            return state.user
        }
        val regUser = HubAuthUser.fromJson(regResponse["user"] as? JsonObject)
        val loginId = regUser?.preferredIdentifier?.takeIf { it.isNotBlank() } ?: trimmedEmail
        return loginWithPassword(loginId, password, attachments, deviceName) ?: regUser
    }

    @Synchronized fun exchangeOAuthCode(
        exchangeCode: String,
        appCodeVerifier: String,
        provider: OAuthProvider,
        attachments: Boolean = false,
        deviceName: String = "BotArk Android"
    ): HubAuthUser? {
        require(exchangeCode.isNotBlank() && appCodeVerifier.isNotBlank())
        probe()
        check(!state.blocked)
        val response = call("auth/oauth/exchange", body = buildJsonObject {
            put("exchangeCode", exchangeCode)
            put("appCodeVerifier", appCodeVerifier)
            put("provider", provider.id)
            put("deviceName", deviceName)
            put("platform", "android")
            putJsonArray("requestedScopes") {
                add("sync:read")
                add("sync:write")
                add("device:manage")
                if (attachments) add("attachment:read")
            }
        })
        accept(response, null)
        return state.user
    }

    @Synchronized fun fetchMe(): HubAuthUser? {
        check(state.grant != null)
        val response = call("auth/me", token())
        val user = HubAuthUser.fromJson(response["user"] as? JsonObject)
        if (user != null) {
            save(state.copy(user = user, mustChangePassword = user.mustChangePassword))
        }
        return user
    }

    @Synchronized fun logout(): Boolean {
        val currentGrant = state.grant
        var serverAcknowledged = false
        try {
            if (currentGrant != null) {
                call("auth/logout", currentGrant.token, buildJsonObject {})
                serverAcknowledged = true
            }
        } catch (_: Revoked) {
            serverAcknowledged = true
        } catch (_: Unauthorized) {
            serverAcknowledged = true
        } catch (_: HubRejected) {
            // Older hub or already invalid session; still wipe local domain below.
        } catch (_: IOException) {
            // Network unreachable; still wipe local domain below.
        } finally {
            invalidate(reason = null)
        }
        return serverAcknowledged
    }

    @Synchronized fun changePassword(
        currentPassword: String,
        newPassword: String,
        autoRelogin: Boolean = true,
        identifierFallback: String? = null,
        attachments: Boolean = state.grant?.attachmentRead == true,
        deviceName: String = "BotArk Android"
    ): Boolean {
        require(currentPassword.isNotBlank() && newPassword.isNotBlank()) { "请填写当前密码和新密码" }
        require(newPassword != currentPassword) { "新密码不能与当前密码相同" }
        check(state.grant != null)
        val loginId = state.user?.preferredIdentifier?.takeIf { it.isNotBlank() }
            ?: identifierFallback?.trim()?.takeIf { it.isNotBlank() }
        val response = call("auth/password/change", token(), buildJsonObject {
            put("currentPassword", currentPassword)
            put("newPassword", newPassword)
        })
        val updatedUser = HubAuthUser.fromJson(response["user"] as? JsonObject)
            ?.copy(mustChangePassword = false)
            ?: state.user?.copy(mustChangePassword = false)
        // PR #65 increments token_version and revokes all prior device tokens on password change.
        collab = null
        stream?.close()
        stream = null
        save(state.copy(grant = null, user = updatedUser, mustChangePassword = false))
        if (autoRelogin && loginId != null) {
            loginWithPassword(loginId, newPassword, attachments, deviceName)
            return true
        }
        return false
    }

    @Synchronized fun issueSelfPairingChallenge(
        allowedScopes: List<String>? = null,
        ttlMs: Long = 300_000L
    ): PairingChallengeResult {
        ensurePasswordReady()
        check(!state.blocked && state.grant != null)
        val response = call("auth/pairing/challenges", token(), buildJsonObject {
            allowedScopes?.let { scopes ->
                putJsonArray("allowedScopes") { scopes.forEach { add(it) } }
            }
            put("ttlMs", ttlMs)
        })
        return PairingChallengeResult.fromResponse(response)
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

    @Synchronized fun pair(ticket: String, attachments: Boolean = false) {
        require(ticket.isNotBlank() && state.grant == null)
        probe()
        check(!state.blocked)
        accept(call("pairing/complete", body = buildJsonObject {
            put("pairingToken", ticket)
            put("deviceName", "BotArk Android")
            put("platform", "android")
            putJsonArray("requestedScopes") { add("sync:read"); add("sync:write"); if (attachments) add("attachment:read") }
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

    @Synchronized fun enqueue(room: String, text: String, mentions: List<BotRoute> = emptyList(),
        reply: String? = null, files: List<Upload> = emptyList(),
        quoteSelection: MessageTextQuoteSelector? = null) {
        ensurePasswordReady()
        check(state.grant != null && !state.blocked && text.isNotBlank() && text.length <= 16000)
        require(state.previews.any { it.jsonObject.field("conversationId") == room })
        require(mentions.all { it.hub == profile.hubId })
        val replyIndex = if (reply == null) -1 else state.indexOfMessage(room,reply)
        require(reply == null || replyIndex >= 0)
        if (quoteSelection != null) {
            require(reply != null)
            val targetRow = state.messages(room)[replyIndex]
            require(isSelectionQuotableMessage(targetRow, room))
            val targetVersion = targetRow["version"]?.jsonPrimitive?.intOrNull
            require(findQuoteHighlightRange(targetRow.displayBody(), quoteSelection, targetVersion) != null)
        }
        if (files.isNotEmpty() && state.grant?.attachmentRead != true) throw HubRejected(403)
        require(files.size <= 10 && files.distinctBy { it.key }.size == files.size)
        files.forEach {
            require(it.uploaded == null && it.mime in imageTypes)
            checkImageSize(java.util.Base64.getDecoder().decode(it.data).size.toLong())
        }
        save(state.copy(queue = state.queue + Pending(room, text, mentions = mentions.distinct(),
            reply = reply, files = files, quoteSelection = quoteSelection)))
        nodeNotice = null
    }

    // A configuration notification cannot select a room or flush the outbox.
    @Synchronized fun refreshPreviews(): Set<String> {
        ensurePasswordReady()
        probe()
        if (state.blocked) return emptySet()
        val seq = if (build.runtime == "rust") recover({ configSequence() }) { state.lastConfigSeq }
            else state.lastConfigSeq
        val list = call("conversations/previews", token())
        list.checkOwner(profile)
        if (build.runtime == "rust") require(list["ok"] == JsonPrimitive(true))
        val previews = JsonArray(list.getValue("previews").jsonArray.filter { it.jsonObject.ordinaryPreview() })
        require(previews.size <= 2000)
        val ids = previews.map { item ->
            val preview = item.jsonObject
            preview.checkOwner(profile)
            require(preview.field("title").length <= 1024 && preview.field("unreadCount").toLong() >= 0)
            preview.field("conversationId").also { require(it.matches(Regex("[A-Za-z0-9_:-]+"))) }
        }.toSet()
        require(ids.size == previews.size)
        val history = state.history.filter { (id, value) ->
            id in ids && now() - (value["cachedAt"]?.jsonPrimitive?.longOrNull ?: 0L) in 0..86400000
        }
        val prunedBotList = state.botList?.let { list ->
            val known = list.bots.mapTo(mutableSetOf()) { it.route.key }
            list.pruneChats(profile, readChats(profile, previews).filterKeys { it in known })
        }
        save(state.copy(lastConfigSeq = seq, anchors = state.anchors.filterKeys { it in ids },
            lastReadMessageId = state.lastReadMessageId.filterKeys { it in ids }, previews = previews, history = history, cachedAt = now(),
            expanded = state.expanded.filterKeys { it in ids },
            botList = prunedBotList))
        return ids
    }

    /** Reads Bots, groups and pins. The saved list stays untouched unless the whole read succeeds. */
    @Synchronized fun refreshBots() {
        refreshPreviews()
        if (state.blocked) return
        val bots = optional { call("directory/bots/availability", token()) } ?: call("directory/bots", token())
        // Read after the Bots, so that a group created in between is known here.
        val groups = optional { call("bot-groups", token()) }
        save(state.copy(botList = readBotList(profile, bots, groups, state.previews, now())))
    }

    /** Null when an older Hub does not have this endpoint. */
    private fun optional(read: () -> JsonObject): JsonObject? = try {
        read()
    } catch (e: HubRejected) {
        if (e.status in setOf(404, 405, 501)) null else throw e
    }

    @Synchronized fun sync(room: String? = null) {
        ensurePasswordReady()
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
                val attachments = upload(msg)
                call("conversations/${msg.room}/messages", token(), buildJsonObject {
                    put("text", msg.text)
                    msg.reply?.let { put("replyToMessageId",it) }
                    if (msg.reply != null && msg.quoteSelection != null) {
                        putJsonArray("references") {
                            addJsonObject {
                                put("sourceHubId", profile.hubId)
                                put("sourceConversationId", msg.room)
                                put("sourceMessageId", msg.reply)
                                put("selection", msg.quoteSelection.toJsonObject())
                            }
                        }
                    }
                    if (attachments.isNotEmpty()) putJsonArray("attachmentIds") { attachments.forEach { add(it) } }
                    if (msg.mentions.isNotEmpty()) put("mentions", Json.encodeToJsonElement(msg.mentions))
                }, msg.id)
            } catch (e: NodeOffline) {
                nodeNotice = NODE_NOTICE + "消息仍在本机待发。"
                continue
            } catch (e: HubRejected) {
                val invalidSelection = msg.quoteSelection != null && (
                    (e.status == 400 && e.errorCode == "INVALID_QUOTE_SELECTION") ||
                        (e.status == 404 && e.errorCode == "MESSAGE_UNAVAILABLE")
                )
                if (invalidSelection) {
                    save(state.copy(queue = state.queue.filterNot { it.id == msg.id }))
                    nodeNotice = "引用的原文选区已变更或不可用，待发消息已取消发送，请重新引用后再试。"
                    continue
                }
                throw e
            }
            if (build.runtime == "rust") {
                result.checkOwner(profile)
                require(result["ok"] == JsonPrimitive(true))
                result.getValue("data").jsonObject.checkOwner(profile,msg.room)
            }
            if (result["routingReceipts"]?.jsonArray?.any {
                it.jsonObject["deliveryStatus"] == JsonPrimitive("node_offline_queueable")
            } == true) nodeNotice = NODE_NOTICE + "群消息已提交，本地任务可排队，请勿重复发送。"
            save(state.copy(queue = state.queue.filterNot { it.id == msg.id }))
        }
        if (room != null && room in ids) {
            require(room.matches(Regex("[A-Za-z0-9_:-]+")))
            val base = state.history[room]
            val view = if (base != null && build.runtime == "rust")
                recover({ pull(room,base) }) { snapshot(room) } else snapshot(room)
            cache(room,view)
        }
    }

    private fun <T> recover(work: () -> T, fallback: () -> T): T = try {
        work()
    } catch (e: Exception) {
        if (e is Unauthorized || e is Revoked || e is javax.net.ssl.SSLException || state.grant == null) throw e
        fallback()
    }

    // Configuration events are invalidations. Only the authenticated preview list grants access.
    private fun configSequence(): Long {
        var after = state.lastConfigSeq
        repeat(50) {
            val page = call("config/events?afterConfigSeq=$after&limit=100", token())
            page.checkOwner(profile)
            require(page["ok"] == JsonPrimitive(true))
            val latest = page.getValue("latestConfigSeq").jsonPrimitive.long
            require(latest >= after)
            val events = page.getValue("events").jsonArray
            val more = page.getValue("hasMore").jsonPrimitive.boolean
            if (page.getValue("requiresFullRefresh").jsonPrimitive.boolean) return latest
            for (item in events) {
                val event = item.jsonObject
                event.checkOwner(profile)
                val seq = event.getValue("visibleSeq").jsonPrimitive.long
                require(seq > after && seq <= latest)
                event.id("type")
                event.getValue("payload").jsonObject
                after = seq
            }
            if (!more) return latest
            require(events.isNotEmpty())
        }
        error("Too many config pages")
    }

    private fun pull(room: String, base: JsonObject): JsonObject {
        val conversation = base.getValue("conversation").jsonObject
        checkResource(conversation, room, isSharedGroup(conversation.string("kind")))
        var view = base
        repeat(50) {
            val cursor = view.id("resumeCursor")
            val encoded = java.net.URLEncoder.encode(cursor,"UTF-8")
            val page = call("conversations/$room/events?afterCursor=$encoded",token())
            view = mergePage(profile,room,view,page)
            if (!page.getValue("hasMore").jsonPrimitive.boolean) return view
            require(view.id("resumeCursor") != cursor && page.getValue("events").jsonArray.isNotEmpty())
        }
        error("Too many pages")
    }

    // Rust returns the creator/uploader account on these resources, not the reader.
    // The response envelope and all writes remain bound to the authenticated account.
    private fun isSharedGroup(kind: String?): Boolean =
        kind == "group" && profile.workspace != null &&
            profile.revision.isNotBlank() && state.appliedRevision == profile.revision

    private fun checkResource(resource: JsonObject, room: String, sharedRead: Boolean) {
        if ("hubId" in resource) require(resource.id("hubId") == profile.hubId)
        require(resource.id("conversationId") == room)
        require(resource.id("accountId") == profile.accountId || sharedRead)
    }

    private fun snapshot(room: String): JsonObject {
        val snap = call("conversations/$room/snapshot", token())
        snap.checkOwner(profile)
        if (build.runtime == "rust") {
            require(snap["ok"] == JsonPrimitive(true))
            val conversation = snap.getValue("conversation").jsonObject
            checkResource(conversation, room, isSharedGroup(conversation.string("kind")))
            snap.id("resumeCursor")
        }
        val ids = mutableSetOf<String>()
        for (item in snap.getValue("messages").jsonArray) {
            val message = item.jsonObject
            message.checkOwner(profile,room)
            require(message.id("authorId").isNotBlank() && requireNotNull(message.string("text")).length <= 1_000_000)
            if (build.runtime == "rust") {
                require(ids.add(message.id("messageId")) && message.getValue("seq").jsonPrimitive.long > 0)
            }
        }
        return sanitizeHistoryView(JsonObject(snap - "visiblePosition"))
    }

    private fun cache(room: String, view: JsonObject) {
        val cached = JsonObject(view + ("cachedAt" to JsonPrimitive(now())))
        save(state.copy(history = state.history + (room to cached)))
    }

    private fun upload(msg: Pending): List<String> {
        var pending = msg
        return msg.files.mapIndexed { index, file ->
            file.uploaded ?: run {
                val response = call("conversations/${msg.room}/attachments",token(),buildJsonObject {
                    put("name",file.key + "." + file.mime.substringAfter('/'))
                    put("mimeType",file.mime)
                    put("dataBase64",file.data)
                },file.key)
                val attachment = checkedAttachment(response,msg.room)
                val id = attachment.id("attachmentId")
                pending = pending.copy(files = pending.files.toMutableList().apply {
                    this[index] = file.copy(data = "", uploaded = id)
                })
                save(state.copy(queue = state.queue.map { if (it.id == pending.id) pending else it }))
                id
            }
        }
    }

    private fun checkedAttachment(response: JsonObject, room: String, sharedRead: Boolean = false): JsonObject {
        response.checkOwner(profile)
        require(response["ok"] == JsonPrimitive(true))
        val attachment = response.getValue("attachment").jsonObject
        checkResource(attachment, room, sharedRead)
        require(stableId(attachment.id("attachmentId")))
        return attachment
    }

    @Synchronized fun messageWindow(link: MessageLink, previous: MessageWindow? = null,
        earlier: Boolean = false): MessageWindow {
        ensurePasswordReady()
        require(state.grant != null && link.matches(state))
        if (previous == null) probe()
        require(!state.blocked && link.matches(state))
        val suffix = if (previous == null) "/${link.message}/context?before=25&after=25" else {
            val edge = if (earlier) previous.rows.first() else previous.rows.last()
            val param = if (earlier) "beforeSeq" else "afterSeq"
            "?$param=${edge.field("seq").toLong()}&limit=50"
        }
        return call("conversations/${link.room}/messages$suffix",token())
            .readWindow(profile,link,previous,earlier)
    }

    private fun buildReferencePointer(ref: JsonObject, link: MessageLink, files: List<String>): JsonObject =
        buildJsonObject {
            put("sourceHubId", profile.hubId)
            put("sourceConversationId", link.room)
            put("sourceMessageId", link.message)
            putJsonArray("sourceAttachmentIds") { files.forEach { add(it) } }
            val selector = parseQuoteSelectorOrNull(ref["selection"])
                ?: parseQuoteSelectorOrNull(ref["resolvedSelection"])
            if (selector != null) {
                put("selection", selector.toJsonObject())
            } else if (isSelectionReferenceObject(ref)) {
                put("selection", REDACTED_SELECTION_JSON)
                put("selectionStatus", ref.string("selectionStatus") ?: QuoteSelectionStatus.UNAVAILABLE.wire)
            }
        }

    @Synchronized fun resolveReference(ref: JsonObject): ReferencePreview {
        ensurePasswordReady()
        val link = MessageLink(ref.id("sourceConversationId"),ref.id("sourceMessageId"),ref.id("sourceHubId"),null)
        require(!state.blocked && link.matches(state))
        val files = ref["sourceAttachmentIds"]?.jsonArray.orEmpty().map { it.jsonPrimitive.content }
        require(files.size <= 10 && files.all(::stableId))
        val pointer = buildReferencePointer(ref, link, files)
        return call("messages/references/resolve",token(),buildJsonObject {
            putJsonArray("references") { add(pointer) }
        }).readReference(profile,link,files)
    }

    @Synchronized fun resolveReferenceOutcome(ref: JsonObject): ReferenceOutcome {
        ensurePasswordReady()
        val sourceHubId = ref.id("sourceHubId")
        val link = MessageLink(ref.id("sourceConversationId"), ref.id("sourceMessageId"), sourceHubId, null)
        require(!state.blocked)
        if (sourceHubId != profile.hubId) {
            return ReferenceOutcome.Degraded(
                link = link,
                status = QuoteSelectionStatus.CROSS_HUB,
                message = QuoteSelectionStatus.CROSS_HUB.degradedNotice!!,
                canJumpToMessage = false
            )
        }
        require(link.matches(state))
        val files = ref["sourceAttachmentIds"]?.jsonArray.orEmpty().map { it.jsonPrimitive.content }
        require(files.size <= 10 && files.all(::stableId))
        val pointer = buildReferencePointer(ref, link, files)
        val isSelectionRef = isSelectionReferenceObject(ref)
        return call("messages/references/resolve", token(), buildJsonObject {
            putJsonArray("references") { add(pointer) }
        }).readReferenceOutcome(profile, link, files, isSelectionRef)
    }

    /**
     * Immediately wipes any cached selection snippet for [ref] inside [room]'s persisted history
     * when live server resolution reports edit mismatch, deletion, revocation, or cross-hub status.
     */
    @Synchronized fun redactCachedReference(
        room: String,
        messageId: String?,
        ref: JsonObject,
        status: QuoteSelectionStatus
    ): Boolean {
        if (status.isAuthorizedExcerpt) return false
        val view = state.history[room] ?: return false
        val messages = view["messages"] as? JsonArray ?: return false
        val targetHub = ref.string("sourceHubId") ?: return false
        val targetConv = ref.string("sourceConversationId") ?: return false
        val targetMsg = ref.string("sourceMessageId") ?: return false
        var changed = false
        val updatedMessages = messages.map { elem ->
            val row = elem as? JsonObject ?: return@map elem
            if (messageId != null && row.string("messageId") != messageId) return@map row
            val refs = row["references"] as? JsonArray ?: return@map row
            var rowChanged = false
            val updatedRefs = refs.map { refElem ->
                val item = refElem as? JsonObject ?: return@map refElem
                val matches = item.string("sourceHubId") == targetHub &&
                    item.string("sourceConversationId") == targetConv &&
                    item.string("sourceMessageId") == targetMsg &&
                    isSelectionReferenceObject(item)
                if (!matches) return@map item
                val clean = sanitizeReferenceObject(
                    JsonObject(item + ("selectionStatus" to JsonPrimitive(status.wire)) +
                        ("selection" to REDACTED_SELECTION_JSON) +
                        ("resolvedSelection" to JsonNull))
                )
                if (clean != item) rowChanged = true
                clean
            }
            if (!rowChanged) row else {
                changed = true
                JsonObject(row + ("references" to JsonArray(updatedRefs)))
            }
        }
        if (changed) {
            val nextView = JsonObject(view + ("messages" to JsonArray(updatedMessages)))
            save(state.copy(history = state.history + (room to nextView)))
        }
        return changed
    }

    @Synchronized fun referenceImage(ref: JsonObject, attachment: String): ByteArray {
        require(state.grant?.attachmentRead == true)
        val resolved = resolveReference(ref)
        require(resolved.files.any { it.id("attachmentId") == attachment && it.string("mimeType") in imageTypes })
        return fetchImage(resolved.link.room,attachment,isSharedGroup(resolved.conversationKind))
    }

    @Synchronized fun preview(room: String, id: String): ByteArray {
        ensurePasswordReady()
        check(!state.blocked && state.previews.any { it.jsonObject.field("conversationId") == room })
        if (state.grant?.attachmentRead != true) throw HubRejected(403)
        require(stableId(id) && state.messages(room).any { row ->
            (row["attachments"] as? JsonArray).orEmpty().any { (it as? JsonObject)?.string("attachmentId") == id }
        })
        val conversation = state.history[room]?.get("conversation") as? JsonObject
        val shared = conversation != null && isSharedGroup(conversation.string("kind"))
        if (conversation != null && build.runtime == "rust") checkResource(conversation, room, shared)
        return fetchImage(room,id,shared)
    }

    private fun fetchImage(room: String, id: String, shared: Boolean): ByteArray {
        val response = call("conversations/$room/attachments/$id",token())
        val attachment = checkedAttachment(response, room, sharedRead = shared)
        require(attachment.id("attachmentId") == id && attachment.id("mimeType") in imageTypes)
        val bytes = java.util.Base64.getDecoder().decode(attachment.id("data"))
        checkImageSize(bytes.size.toLong())
        require(bytes.size.toLong() == attachment.getValue("sizeBytes").jsonPrimitive.long)
        return bytes
    }

    @Synchronized fun visible(room: String, ids: List<String>) {
        if (ids.isEmpty() || state.blocked || state.mustChangePassword || state.grant == null || build.runtime != "rust") return
        if (state.previews.none { it.jsonObject.field("conversationId") == room }) return
        val rows = state.messages(room).associateBy { it.id("messageId") }
        val visible = ids.map { rows[it] ?: return }
        // visibleSeq includes non-message events. Resolve actual seq before acknowledging new rows.
        if (visible.any { "seq" !in it }) {
            val fresh = snapshot(room)
            cache(room,fresh)
            return
        }
        val last = visible.maxBy { it.getValue("seq").jsonPrimitive.long }
        val seq = last.getValue("seq").jsonPrimitive.long
        val previous = state.lastReadMessageId[room]?.let { rows[it]?.get("seq")?.jsonPrimitive?.long } ?: 0L
        if (previous < seq) {
            val result = call("conversations/$room/cursor",token(),buildJsonObject {
                put("lastAckedSeq",seq)
                put("lastReadSeq",seq)
            })
            val cursor = result.getValue("cursor").jsonObject
            cursor.checkOwner(profile,room)
            require(result["ok"] == JsonPrimitive(true) && cursor.id("deviceId") == state.grant!!.deviceId &&
                cursor.getValue("lastReadSeq").jsonPrimitive.long >= seq)
            save(state.copy(lastReadMessageId = state.lastReadMessageId + (room to last.id("messageId"))))
        }
        if (state.anchors[room] != ids.first()) save(state.copy(anchors = state.anchors + (room to ids.first())))
    }
}
