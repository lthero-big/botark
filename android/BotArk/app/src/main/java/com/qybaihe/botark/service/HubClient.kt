package com.qybaihe.botark.service

import com.qybaihe.botark.BuildConfig
import com.qybaihe.botark.model.SyncedGroup
import com.qybaihe.botark.model.SyncedPromptTemplate
import com.qybaihe.botark.tr
import java.io.IOException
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
    val quoteSelection: MessageTextQuoteSelector? = null,
    val offlineQueuePolicy: String? = null,
    val offlineQueueTtlMs: Long? = null,
    /** Captured `mainSessionAuthVersion` when queued for a local main-session Bot (`RHEA-947` N2). */
    val mainSessionAuthVersion: Long? = null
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
    val botList: HubBotList? = null,
    /** Monotonic per-Bot main-session revocation version floor (`route.key -> authVersion`). */
    val revokedMainSessionVersions: Map<String, Long> = emptyMap(),
    /**
     * Authoritative canonical DM conversationId per Bot route (`route.key -> conversationId`),
     * populated strictly from server responses (`POST /conversations/direct` or `directDmCanonical=true`
     * snapshot) and never inferred from `readChats` (`RHEA-947` P1).
     */
    val canonicalDirectDmRooms: Map<String, String> = emptyMap()
)

internal open class HubRejected(val status: Int, val errorCode: String? = null, val errorMessage: String? = null) :
    IOException(errorMessage ?: "HTTP $status")
internal class ClockSkew : IOException()
internal class InvalidPairing : IOException()
internal class Unauthorized(val errorCode: String? = null, val errorMessage: String? = null) :
    IOException(errorMessage ?: "Unauthorized")
internal class NodeOffline(val queueable: Boolean) : IOException()
internal class DirectDmUnsupported(val route: BotRoute, val officialWebUrl: String? = null) :
    IOException(tr("该本地 Bot 仅支持目录同步与本机/官网桥接，不支持远程直接私聊。"))
internal class MainSessionAuthRequired(val route: BotRoute) :
    IOException(tr("需在 Mac 端开启主会话直聊授权"))

/**
 * Returns true only for transient transport/offline IO failures, strictly excluding security,
 * auth, revocation, protocol, and server-rejection IOException subclasses (`RHEA-948` R4).
 */
internal fun isTransientNetworkIoError(e: Throwable): Boolean =
    e is IOException &&
        e !is Revoked &&
        e !is MustChangePassword &&
        e !is Unauthorized &&
        e !is HubRejected &&
        e !is ClockSkew &&
        e !is InvalidPairing &&
        e !is DirectDmUnsupported &&
        e !is MainSessionAuthRequired &&
        e !is NodeOffline &&
        e !is javax.net.ssl.SSLException
internal enum class ConfigConflictTarget { BOT_RENAME, BOT_GROUP_MOVE, GROUP_RENAME }
internal class HubConfigConflictException(
    val target: ConfigConflictTarget,
    val latestValue: String? = null
) : HubRejected(
    status = 409,
    errorCode = "CONFIG_VERSION_CONFLICT",
    errorMessage = tr("服务器配置已在其他设备更新，已刷新最新状态，请确认后再保存。")
)
internal data class BotGroupDeletionResult(
    val deleted: Boolean,
    val alreadyDeleted: Boolean = false,
    val movedToGroupId: String? = null,
    val movedBotRouteKeys: List<String> = emptyList()
)
internal const val NODE_NOTICE = "桌面本地执行节点离线，云端 Bot 可继续使用。"
internal const val OFFLINE_QUEUE_FAIL_CLOSED = "fail_closed"
internal const val OFFLINE_QUEUE_CANCELLABLE = "queue_cancellable"
internal const val DEFAULT_OFFLINE_QUEUE_TTL_MS = 900_000L
internal const val MAX_REJECTED_DRAFT_CHARS = 16000
internal const val MISSING_AUTH_VERSION_QUEUE_NOTICE =
    "该条旧待发消息缺少主会话授权版本，已从队列移出并保留草稿，请在当前授权下手动重发。"
internal const val PARTIAL_REJECTED_DRAFT_NOTICE =
    "已回填部分隔离草稿，超出 16000 字上限的其余整条已保留，清空或发送当前内容后将自动回填。"

internal data class DirectDmResult(
    val conversationId: String,
    val created: Boolean,
    val deduplicated: Boolean,
    val directDmCapability: String? = null,
    val providerSessionId: String? = null
)

internal data class BotPinResult(
    val conversationId: String?,
    val pinned: Boolean,
    val noOp: Boolean = false
)

internal data class RejectedDraftBatch(
    val text: String,
    val remainingCount: Int
) {
    val hasMore: Boolean get() = remainingCount > 0
}

internal data class RelayJobSnapshot(
    val jobId: String,
    val conversationId: String,
    val state: String,
    val jobPurpose: String = "direct_dm",
    val sessionKind: String? = null,
    val sourceMessageId: String? = null,
    val targetDisplayName: String? = null,
    val targetRouteKey: String? = null,
    val nodeDisplayName: String? = null,
    val progressPreview: String? = null,
    val progressPhase: String? = null,
    val transient: Boolean = false,
    val cancellationOutcome: String? = null,
    val errorCode: String? = null,
    val errorMessage: String? = null,
    val expiresAtMs: Long? = null,
    val acceptedAtMs: Long? = null,
    val replyMessageId: String? = null,
    val updatedAtMs: Long = 0L
) {
    val isActive: Boolean get() = state in ACTIVE_RELAY_JOB_STATES
    val isCancellable: Boolean get() = isActive
    val isTerminal: Boolean get() = !isActive
    val isMainSession: Boolean get() = sessionKind == RelaySessionKind.MAIN.wire
}

internal data class OfflineQueuePrompt(
    val room: String,
    val text: String,
    val mentions: List<BotRoute> = emptyList(),
    val reply: String? = null,
    val quoteSelection: MessageTextQuoteSelector? = null,
    val hint: String,
    val errorCode: String? = null
)

private val SAFE_PATH_ID = Regex("[A-Za-z0-9_:-]{1,256}")
private val ACTIVE_RELAY_JOB_STATES = setOf("queued", "queued_offline", "claimed", "running", "waiting_approval")
private val KNOWN_RELAY_JOB_STATES = ACTIVE_RELAY_JOB_STATES +
    setOf("completed", "cancelled", "revoked_cancelled", "node_offline", "failed", "timeout")

internal fun parseRelayJobSnapshot(expectedRoom: String, obj: JsonObject): RelayJobSnapshot? {
    val payloadRoom = obj.string("conversationId")?.trim()
    if (payloadRoom != null && payloadRoom != expectedRoom) return null
    val jobId = (obj.string("jobId") ?: obj.string("relayJobId") ?: obj.string("runId"))?.trim()
        ?.takeIf { SAFE_PATH_ID.matches(it) } ?: return null
    val rawState = (obj.string("state") ?: obj.string("status") ?: obj.string("relayState"))
        ?.trim()?.lowercase()?.takeIf { it in KNOWN_RELAY_JOB_STATES } ?: return null
    val active = rawState in ACTIVE_RELAY_JOB_STATES
    return RelayJobSnapshot(
        jobId = jobId,
        conversationId = expectedRoom,
        state = rawState,
        jobPurpose = obj.string("jobPurpose")?.trim()?.take(64).orEmpty().ifBlank { "direct_dm" },
        sessionKind = RelaySessionKind.fromWire(obj.string("sessionKind"))?.wire,
        sourceMessageId = obj.string("sourceMessageId")?.trim()?.takeIf { SAFE_PATH_ID.matches(it) },
        targetDisplayName = (obj.string("targetDisplayName") ?: obj.string("displayName"))?.trim()?.take(120)?.takeIf { it.isNotEmpty() },
        targetRouteKey = (obj.string("targetRouteKey") ?: obj.string("routeKey"))?.trim()?.take(256)?.takeIf { it.isNotEmpty() },
        nodeDisplayName = obj.string("nodeDisplayName")?.trim()?.take(120)?.takeIf { it.isNotEmpty() },
        progressPreview = if (active) obj.string("progressPreview")?.take(200)?.takeIf { it.isNotBlank() } else null,
        progressPhase = if (active) obj.string("progressPhase")?.trim()?.take(64)?.takeIf { it.isNotEmpty() } else null,
        transient = (obj["transient"] as? JsonPrimitive)?.booleanOrNull == true,
        cancellationOutcome = obj.string("cancellationOutcome")?.trim()?.take(64)?.takeIf { it.isNotEmpty() },
        errorCode = obj.string("errorCode")?.trim()?.take(64)?.takeIf { it.isNotEmpty() },
        errorMessage = obj.string("errorMessage")?.trim()?.take(400)?.takeIf { it.isNotEmpty() },
        expiresAtMs = (obj["expiresAtMs"] as? JsonPrimitive)?.longOrNull,
        acceptedAtMs = (obj["acceptedAtMs"] as? JsonPrimitive)?.longOrNull,
        replyMessageId = obj.string("replyMessageId")?.trim()?.take(128)?.takeIf { it.isNotEmpty() },
        updatedAtMs = (obj["updatedAtMs"] as? JsonPrimitive)?.longOrNull
            ?: (obj["completedAtMs"] as? JsonPrimitive)?.longOrNull
            ?: (obj["createdAtMs"] as? JsonPrimitive)?.longOrNull
            ?: 0L
    )
}

/** Static whitelist mirroring `src/shared/hub/relayFailureReasons.ts` (`RELAY_FAILURE_REASON_CODES`). */
internal val RELAY_FAILURE_REASON_CODES = setOf(
    "PROVIDER_AUTH_EXPIRED",
    "GROK_ISOLATED_SESSION_UNAVAILABLE",
    "RELAY_SESSION_NOT_OWNED",
    "PROVIDER_GATEWAY_NOT_READY",
    "LOCAL_BINDING_MISSING",
    "GROK_AGENT_UNRESOLVED",
    "PROVIDER_EMPTY_REPLY",
    "PROVIDER_TURN_FAILED",
    "RELAY_SECRET_BLOCKED",
    "NODE_EXECUTION_FAILED",
    "MAIN_SESSION_NOT_AUTHORIZED",
    "MAIN_SESSION_AUTH_REQUIRED",
    "MAIN_SESSION_AUTOMATION_FORBIDDEN",
    "MAIN_SESSION_AGENT_MISMATCH",
    "MAIN_SESSION_SHARED_SCOPE_FORBIDDEN",
    "MAIN_SESSION_AUTH_REVOKED",
    "MAIN_SESSION_BUSY",
    "MAIN_SESSION_SEND_STATUS_UNKNOWN"
)

internal fun sanitizeRelayFailureReason(value: String?): String? {
    val trimmed = value?.trim()?.uppercase() ?: return null
    return trimmed.takeIf { it in RELAY_FAILURE_REASON_CODES }
}

internal fun describeRelayFailedStatus(errorCode: String?, errorMessage: String? = null): String {
    val effectiveCode = sanitizeRelayFailureReason(errorMessage)
        ?: sanitizeRelayFailureReason(errorCode)
        ?: errorCode?.trim()?.uppercase()
    return tr(
        when (effectiveCode) {
            "COLLAB_PERMISSION_REVOKED", "BOT_REVOKED", "BOT_DISABLED" ->
                "该 Bot 已禁用或授权已撤销，执行已终止。"
            "CONNECTOR_NOT_READY" ->
                "本机桌面连接器尚未就绪，请检查桌面端平台状态后重试。"
            "PROVIDER_AUTH_EXPIRED" ->
                "本机平台登录态已失效，请在桌面端重新登录后重试。"
            "EXECUTION_NODE_OFFLINE", "NODE_OFFLINE" ->
                "桌面本地执行节点离线，任务未完成。"
            "DIRECT_DM_AUTOMATION_FORBIDDEN", "TARGET_NO_ISOLATED_SESSION", "CAPABILITY_RESTRICTED_MANUAL_BRIDGE" ->
                "该本地 Bot 暂无隔离远程执行通道，请在本机桌面端或官方网页使用。"
            "ISOLATED_ACCOUNT_DENIED" ->
                "跨账号访问已拒绝：该 Bot 仅限所属账号本人使用。"
            "RATE_LIMITED" ->
                "目标平台请求过于频繁，请稍后重试。"
            "PROVIDER_TIMEOUT", "EXECUTION_TIMEOUT", "OFFLINE_QUEUE_TTL_EXPIRED" ->
                "执行超时，请检查桌面节点与回复状态。"
            "GROK_ISOLATED_SESSION_UNAVAILABLE" ->
                "未能创建独立的 Grok 隔离会话，请在桌面端确认登录与会话状态后重试。"
            "RELAY_SESSION_NOT_OWNED" ->
                "本机没有此会话的续聊记录，为保护原有对话已停止发送；目前无法在此会话中自动恢复。"
            "PROVIDER_GATEWAY_NOT_READY" ->
                "桌面端平台网关尚未就绪，请在桌面端打开并连接该账号后重试。"
            "LOCAL_BINDING_MISSING", "GROK_AGENT_UNRESOLVED" ->
                "桌面端尚未完成该 Bot 的本地账号绑定，请在桌面端重新同步后再试。"
            "PROVIDER_TURN_FAILED", "PROVIDER_EMPTY_REPLY" ->
                "目标平台未能返回有效回复，请稍后重试。"
            "RELAY_SECRET_BLOCKED" ->
                "回复包含受保护的本机敏感信息，已被安全策略拦截。"
            "MAIN_SESSION_NOT_AUTHORIZED", "MAIN_SESSION_AUTH_REQUIRED" ->
                "该 Bot 尚未开启主会话跨端直聊授权，需在 Mac 端逐 Bot 开启。"
            "MAIN_SESSION_AUTOMATION_FORBIDDEN" ->
                "主会话跨端直聊仅限本人在规范私聊中手动发送，已拒绝自动化或跨会话触发。"
            "MAIN_SESSION_AGENT_MISMATCH" ->
                "桌面端当前绑定的 Bot 身份与授权记录不一致，请在桌面端重新确认授权。"
            "MAIN_SESSION_SHARED_SCOPE_FORBIDDEN" ->
                "主会话跨端直聊仅限本人私有（仅本人）Bot，共享工作区或多人会话禁止使用。"
            "MAIN_SESSION_AUTH_REVOKED" ->
                "该 Bot 的主会话跨端直聊授权已被撤销，当前任务已停止。"
            "MAIN_SESSION_BUSY" ->
                "该 Grok Bot 官方主会话正忙于另一轮消息，未重复发送，请稍后重试。"
            "MAIN_SESSION_SEND_STATUS_UNKNOWN" ->
                "桌面重启前该消息的投递状态不明，为避免重复发送已停止，请确认后手动重发。"
            else ->
                "执行失败，请检查桌面节点与平台登录状态。"
        }
    )
}

internal fun describeRelayJobStatus(
    job: RelayJobSnapshot,
    isMainSession: Boolean = job.isMainSession
): String = when (job.state) {
    "queued" -> tr("已排队，等待桌面执行节点认领…")
    "queued_offline" -> tr("桌面节点离线，已加入离线队列（最长 15 分钟，可随时取消）")
    "claimed" -> tr("桌面执行节点已认领，准备发送…")
    "running" -> when (job.progressPhase) {
        "dispatching" -> tr("正在发送至本机 Bot…")
        "accepted_by_platform" -> tr("平台已接收，等待回复…")
        "streaming" -> tr("正在流式回复…")
        else -> tr("本机 Bot 正在回复…")
    }
    "waiting_approval" -> tr("等待平台安全审批，请在桌面端确认")
    "completed" -> tr("回复已完成")
    "cancelled" -> if (isMainSession) {
        when (job.cancellationOutcome) {
            "queued_cancelled" -> tr("已从离线队列取消（未发送）")
            "remote_interrupted" -> tr("已请求中断（Grok 可能仍会完成并保留这条消息）")
            "local_wait_aborted" -> tr("已停止等待（Grok 可能仍会完成并保留这条消息）")
            else -> tr("已取消（Grok 可能仍会完成并保留这条消息）")
        }
    } else {
        when (job.cancellationOutcome) {
            "queued_cancelled" -> tr("已取消排队中的任务")
            "remote_interrupted" -> tr("已停止并中断上游生成")
            "local_wait_aborted" -> tr("已取消本端等待（上游可能已接收）")
            else -> tr("已取消本次执行")
        }
    }
    "revoked_cancelled" -> if (job.errorCode?.trim()?.equals("MAIN_SESSION_AUTH_REVOKED", ignoreCase = true) == true) {
        tr("该 Bot 的主会话跨端直聊授权已被撤销，当前任务已停止。")
    } else {
        tr("因权限或节点授权撤销，任务已中止")
    }
    "timeout" -> if (job.errorCode == "OFFLINE_QUEUE_TTL_EXPIRED") {
        tr("离线等待已超时（15 分钟），任务已终止")
    } else {
        tr("执行超时，请检查桌面节点与回复状态")
    }
    "node_offline" -> tr("执行期间桌面节点离线，任务已中断")
    // Strict static errorCode/whitelisted errorMessage only: never pass raw free-form text to users.
    "failed" -> describeRelayFailedStatus(job.errorCode, job.errorMessage)
    else -> tr("执行状态更新中…")
}

private fun describeRelayEnqueueFailureZh(errorCode: String?): String =
    when (errorCode?.trim()?.uppercase()) {
        "COLLAB_PERMISSION_REVOKED", "BOT_REVOKED", "BOT_DISABLED" ->
            "该 Bot 已禁用或授权已撤销，本地执行未启动。"
        "CONNECTOR_NOT_READY" ->
            "本机桌面连接器尚未就绪，请检查桌面端平台状态后重试。"
        "PROVIDER_AUTH_EXPIRED" ->
            "本机平台登录态已失效，请在桌面端重新登录后重试。"
        "EXECUTION_NODE_OFFLINE", "NODE_OFFLINE" ->
            "桌面本地执行节点离线，本地执行未启动。"
        "DIRECT_DM_AUTOMATION_FORBIDDEN", "TARGET_NO_ISOLATED_SESSION", "CAPABILITY_RESTRICTED_MANUAL_BRIDGE" ->
            "该本地 Bot 暂无隔离远程执行通道，请在本机桌面端或官方网页使用。"
        "ISOLATED_ACCOUNT_DENIED" ->
            "跨账号访问已拒绝：该 Bot 仅限所属账号本人使用。"
        "MAIN_SESSION_NOT_AUTHORIZED", "MAIN_SESSION_AUTH_REQUIRED" ->
            "该 Bot 尚未开启主会话跨端直聊授权，需在 Mac 端逐 Bot 开启。"
        "MAIN_SESSION_AUTOMATION_FORBIDDEN" ->
            "主会话跨端直聊仅限本人在规范私聊中手动发送，已拒绝自动化或跨会话触发。"
        "MAIN_SESSION_AGENT_MISMATCH" ->
            "桌面端当前绑定的 Bot 身份与授权记录不一致，请在桌面端重新确认授权。"
        "MAIN_SESSION_SHARED_SCOPE_FORBIDDEN" ->
            "主会话跨端直聊仅限本人私有（仅本人）Bot，共享工作区或多人会话禁止使用。"
        "MAIN_SESSION_AUTH_REVOKED" ->
            "该 Bot 的主会话跨端直聊授权已被撤销，当前任务已停止。"
        "MAIN_SESSION_BUSY" ->
            "该 Grok Bot 官方主会话正忙于另一轮消息，未重复发送，请稍后重试。"
        "MAIN_SESSION_SEND_STATUS_UNKNOWN" ->
            "桌面重启前该消息的投递状态不明，为避免重复发送已停止，请确认后手动重发。"
        else ->
            "本地执行任务入队失败，请检查桌面节点与 Bot 授权状态后重试。"
    }

internal fun describeRelayEnqueueFailure(errorCode: String?): String = tr(describeRelayEnqueueFailureZh(errorCode))

internal fun mainSessionQuoteDropNotice(isMainSessionDm: Boolean, hasQuote: Boolean): String? =
    if (isMainSessionDm && hasQuote) {
        tr("主会话直聊不会把引用摘录写入 Grok 官方对话，Grok 仅会收到本次输入正文。")
    } else {
        null
    }

internal fun unsyncedDesktopHistoryNotice(isDesktopLocalDm: Boolean, messages: List<JsonObject>): String? {
    if (!isDesktopLocalDm) return null
    val hasSyncedBotReply = messages.any { row ->
        row.string("status") != "deleted" &&
            (row.string("authorKind") == "bot" || row["authorRoute"] is JsonObject)
    }
    return if (messages.isEmpty() || !hasSyncedBotReply) {
        tr("此为跨端同步会话；桌面端既有本机历史默认仅保留在原设备（未经授权不自动上传）。此后在同步会话内发送的新消息将在跨端实时同步。")
    } else {
        null
    }
}

internal fun truncateUtf8Bytes(raw: String, maxBytes: Int): String {
    if (maxBytes <= 0 || raw.isEmpty()) return ""
    if (raw.toByteArray(Charsets.UTF_8).size <= maxBytes) return raw
    val out = StringBuilder(raw.length)
    var used = 0
    var i = 0
    while (i < raw.length) {
        val cp = raw.codePointAt(i)
        val step = Character.charCount(cp)
        val bytes = when {
            cp <= 0x7F -> 1
            cp <= 0x7FF -> 2
            cp <= 0xFFFF -> 3
            else -> 4
        }
        if (used + bytes > maxBytes) break
        out.append(raw, i, i + step)
        used += bytes
        i += step
    }
    return out.toString()
}
internal class Revoked(val reason: RevocationReason = RevocationReason.DEVICE_REVOKED, val rawCode: String? = null) :
    IOException(reason.name)
internal fun JsonObject.field(name: String) = getValue(name).jsonPrimitive.content
internal fun interface HubPort {
    fun request(profile: HubProfile, path: String, bearer: String?, body: JsonObject?, id: String?): JsonObject
    fun requestAt(profile: HubProfile, path: String, bearer: String?, body: JsonObject?, id: String?, timestamp: Long) =
        request(profile, path, bearer, body, id)
    fun requestWithMethod(
        profile: HubProfile,
        method: String,
        path: String,
        bearer: String?,
        body: JsonObject?,
        id: String?,
        timestamp: Long
    ): JsonObject = requestAt(profile, path, bearer, body, id, timestamp)
}

internal class HttpsHub(
    internal val http: okhttp3.OkHttpClient = secureClient(loopback = BuildConfig.DEBUG).retryOnConnectionFailure(false).build()
) : HubPort {
    override fun request(profile: HubProfile, path: String, bearer: String?, body: JsonObject?, id: String?): JsonObject =
        requestAt(profile, path, bearer, body, id, System.currentTimeMillis())

    override fun requestAt(profile: HubProfile, path: String, bearer: String?, body: JsonObject?, id: String?, timestamp: Long): JsonObject =
        requestWithMethod(profile, if (body == null) "GET" else "POST", path, bearer, body, id, timestamp)

    override fun requestWithMethod(
        profile: HubProfile,
        method: String,
        path: String,
        bearer: String?,
        body: JsonObject?,
        id: String?,
        timestamp: Long
    ): JsonObject {
        val url = profile.endpointUrl.toHttpUrl().newBuilder().addPathSegments("api/hub/v1")
        path.substringBefore('?').split('/').forEach { url.addPathSegment(it) }
        if ('?' in path) url.encodedQuery(path.substringAfter('?'))
        val builder = Request.Builder().url(url.build())
        bearer?.let { builder.header("Authorization", "Bearer $it") }
        id?.let { builder.header("Idempotency-Key", it) }
        // Without these the Hub answers with the names and groups an old client reported,
        // and treats groupId PATCHes as legacy client reports.
        if (path.startsWith("directory/bots") || path.startsWith("bot-groups")) {
            builder.header("X-Hub-Capabilities", BOT_LIST_CAPABILITIES)
        }
        val normalizedMethod = method.trim().uppercase()
        val isMutating = normalizedMethod != "GET" && normalizedMethod != "HEAD"
        if (isMutating) {
            // Every mutating request (including bodyless DELETE) must carry anti-replay headers.
            builder.header("X-Hub-Timestamp", timestamp.toString())
                .header("X-Hub-Nonce", UUID.randomUUID().toString())
        }
        val jsonMediaType = "application/json".toMediaType()
        when (normalizedMethod) {
            "GET" -> builder.get()
            "DELETE" -> if (body != null) {
                builder.delete(body.toString().toRequestBody(jsonMediaType))
            } else {
                // OkHttp 4.x's 0-arg delete() attaches Util.EMPTY_REQUEST; method("DELETE", null) keeps body truly null.
                builder.method("DELETE", null)
            }
            "PATCH" -> builder.patch((body ?: buildJsonObject {}).toString().toRequestBody(jsonMediaType))
            "PUT" -> builder.put((body ?: buildJsonObject {}).toString().toRequestBody(jsonMediaType))
            else -> builder.post((body ?: buildJsonObject {}).toString().toRequestBody(jsonMediaType))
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
                val mapped = canonicalizeAuthErrorCode(rawCode, if (response.code == 429) 429 else null)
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
    private val relayJobsByRoom = linkedMapOf<String, LinkedHashMap<String, RelayJobSnapshot>>()
    private val offlinePromptsByRoom = linkedMapOf<String, OfflineQueuePrompt>()
    private val authInvalidationListeners = java.util.concurrent.CopyOnWriteArrayList<() -> Unit>()
    private val stateChangeListeners = java.util.concurrent.CopyOnWriteArrayList<() -> Unit>()

    internal fun observeAuthInvalidation(listener: () -> Unit): AutoCloseable {
        authInvalidationListeners.add(listener)
        return AutoCloseable { authInvalidationListeners.remove(listener) }
    }

    internal fun observeStateChange(listener: () -> Unit): AutoCloseable {
        stateChangeListeners.add(listener)
        return AutoCloseable { stateChangeListeners.remove(listener) }
    }

    private fun notifyAuthInvalidated() {
        authInvalidationListeners.forEach { it() }
    }

    private fun notifyStateChanged() {
        stateChangeListeners.forEach { it() }
    }

    private fun ensurePasswordReady() {
        if (state.mustChangePassword) throw MustChangePassword()
    }

    @Synchronized internal fun replaceState(next: HubState) {
        require(next.profile.key == profile.key && next.profile.endpointUrl == profile.endpointUrl)
        collab = null
        stream?.close()
        stream = null
        relayJobsByRoom.clear()
        offlinePromptsByRoom.clear()
        rejectedDraftsByRoom.clear()
        lastRevokedReason = null
        forgetPromptTemplates()
        save(next)
    }

    private fun invalidate(room: String? = null, membership: Boolean = false, reason: RevocationReason? = null) {
        collab = null
        stream?.close()
        stream = null
        nodeNotice = null
        if (!membership) {
            relayJobsByRoom.clear()
            offlinePromptsByRoom.clear()
            rejectedDraftsByRoom.clear()
            lastRevokedReason = reason
            forgetPromptTemplates()
        } else if (room != null) {
            relayJobsByRoom.remove(room)
            offlinePromptsByRoom.remove(room)
            rejectedDraftsByRoom.remove(room)
        }
        state = if (!membership) HubState(profile) else state.copy(
            appliedRevision = null,
            previews = JsonArray(state.previews.filterNot { it.jsonObject.field("conversationId") == room }),
            anchors = state.anchors - room.orEmpty(), lastReadMessageId = state.lastReadMessageId - room.orEmpty(),
            expanded = state.expanded - room.orEmpty(),
            history = state.history.filterKeys { it != room },
            queue = state.queue.filterNot { it.room == room },
            botList = state.botList?.let { list ->
                list.pruneChats(profile, list.chats.filterValues { it.room != room })
            },
            canonicalDirectDmRooms = state.canonicalDirectDmRooms.filterValues { it != room })
        persist(state)
        if (!membership) notifyAuthInvalidated()
    }

    private fun recordRelayJobLocked(snapshot: RelayJobSnapshot) {
        val jobs = relayJobsByRoom.getOrPut(snapshot.conversationId) { linkedMapOf() }
        val existing = jobs[snapshot.jobId]
        // Terminal states are monotonic: never resurrect a completed/cancelled job from late receipts or frames.
        if (existing != null && existing.isTerminal && !snapshot.isTerminal) return
        // Ignore out-of-order older active frames when both carry valid timestamps.
        if (existing != null && existing.isActive && snapshot.isActive &&
            snapshot.updatedAtMs > 0L && existing.updatedAtMs > 0L &&
            snapshot.updatedAtMs < existing.updatedAtMs
        ) return
        val merged = when {
            snapshot.isTerminal -> snapshot.copy(progressPreview = null, progressPhase = null, transient = false)
            !snapshot.transient && snapshot.progressPreview == null && existing != null && existing.isActive ->
                snapshot.copy(
                    progressPreview = existing.progressPreview,
                    progressPhase = snapshot.progressPhase ?: existing.progressPhase
                )
            else -> snapshot
        }
        jobs[merged.jobId] = merged
        while (jobs.size > 32) {
            val victim = jobs.values.firstOrNull { it.isTerminal }?.jobId ?: jobs.keys.first()
            jobs.remove(victim)
        }
    }

    @Synchronized internal fun handleRelayJobEvent(room: String?, snapshot: RelayJobSnapshot) {
        if (state.grant == null || state.blocked || state.mustChangePassword) return
        if (room != null && snapshot.conversationId != room) return
        if (state.previews.none { it.jsonObject.field("conversationId") == snapshot.conversationId }) return
        recordRelayJobLocked(snapshot)
    }

    @Synchronized fun relayJobs(room: String): List<RelayJobSnapshot> {
        if (state.grant == null || state.blocked || state.mustChangePassword) return emptyList()
        if (state.previews.none { it.jsonObject.field("conversationId") == room }) return emptyList()
        val entries = relayJobsByRoom[room]?.values.orEmpty()
        val active = entries.filter { it.isActive }.sortedByDescending { it.updatedAtMs }
        val latestTerminal = entries.filter { it.isTerminal }.maxByOrNull { it.updatedAtMs }
        return if (latestTerminal != null) active + latestTerminal else active
    }

    @Synchronized fun dismissTerminalRelayJob(room: String, jobId: String) {
        val jobs = relayJobsByRoom[room] ?: return
        if (jobs[jobId]?.isTerminal == true) jobs.remove(jobId)
    }

    @Synchronized fun offlineQueuePrompt(room: String): OfflineQueuePrompt? {
        if (state.grant == null || state.blocked || state.mustChangePassword) return null
        if (state.previews.none { it.jsonObject.field("conversationId") == room }) return null
        return offlinePromptsByRoom[room]
    }

    private val rejectedDraftsByRoom = mutableMapOf<String, MutableList<String>>()

    private fun recordRejectedDraftLocked(room: String, text: String) {
        if (text.isBlank()) return
        rejectedDraftsByRoom.getOrPut(room) { mutableListOf() }.add(text)
    }

    @Synchronized fun clearOfflineQueuePrompt(room: String) {
        offlinePromptsByRoom.remove(room)
    }

    /**
     * Returns as many whole isolated rejected drafts for [room] as fit within [MAX_REJECTED_DRAFT_CHARS]
     * (joined by `\n\n`) together with the count of remaining batches (`RHEA-950` F4 / `RHEA-954` P2-2).
     * Never overwrites [nodeNotice], so callers/UI can preserve the original rejection reason and
     * clear the partial-draft hint once the final batch (`hasMore == false`) is consumed.
     */
    @Synchronized fun consumeRejectedDraftBatch(room: String): RejectedDraftBatch? {
        val drafts = rejectedDraftsByRoom[room] ?: return null
        if (drafts.isEmpty()) {
            rejectedDraftsByRoom.remove(room)
            return null
        }
        val first = drafts.first()
        if (first.length > MAX_REJECTED_DRAFT_CHARS) {
            val head = first.take(MAX_REJECTED_DRAFT_CHARS)
            drafts[0] = first.substring(MAX_REJECTED_DRAFT_CHARS)
            return RejectedDraftBatch(text = head, remainingCount = drafts.size)
        }
        var taken = 1
        var totalLen = first.length
        while (taken < drafts.size) {
            val nextLen = drafts[taken].length
            if (totalLen + 2 + nextLen > MAX_REJECTED_DRAFT_CHARS) break
            totalLen += 2 + nextLen
            taken++
        }
        val merged = drafts.subList(0, taken).joinToString("\n\n")
        repeat(taken) { drafts.removeAt(0) }
        val remaining = drafts.size
        if (drafts.isEmpty()) {
            rejectedDraftsByRoom.remove(room)
        }
        return RejectedDraftBatch(text = merged, remainingCount = remaining)
    }

    @Synchronized fun consumeRejectedDraft(room: String): String? =
        consumeRejectedDraftBatch(room)?.text

    @Synchronized fun pendingRejectedDraftCount(room: String): Int =
        rejectedDraftsByRoom[room]?.size ?: 0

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
        handle = HubStream(
            profile = profile,
            device = device,
            room = room,
            notify = { signal ->
                synchronized(this) {
                    if (stream !== handle || state.grant?.deviceId != device) return@synchronized
                    handleStreamSignal(room, signal)
                    notify(signal)
                }
            },
            onRelayJobUpdate = { snapshot ->
                synchronized(this) {
                    if (stream !== handle || state.grant?.deviceId != device) return@synchronized
                    handleRelayJobEvent(room, snapshot)
                }
            }
        )
        stream = handle
        return handle.start((port as HttpsHub).http, ticket,
            state.history[room]?.get("resumeCursor")?.jsonPrimitive?.content)
    }

    // Per client, never shared across origins through the pooled transport.
    private var offsetMs: Long? = null
    private fun serverNow() = now() + (offsetMs ?: 0L)

    // Public entry points are serialized per client. Replay at most once with the same id.
    private fun call(path: String, token: String? = null, body: JsonObject? = null, id: String? = null): JsonObject =
        callWithMethod(if (body == null) "GET" else "POST", path, token, body, id)

    private fun callWithMethod(
        method: String,
        path: String,
        token: String? = null,
        body: JsonObject? = null,
        id: String? = null
    ): JsonObject {
        fun request(bearer: String?) = port.requestWithMethod(profile, method, path, bearer, body, id, serverNow())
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
                stream?.close()
                stream = null
                forgetPromptTemplates()
                save(state.copy(mustChangePassword = true))
                notifyAuthInvalidated()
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
        relayJobsByRoom.clear()
        offlinePromptsByRoom.clear()
        rejectedDraftsByRoom.clear()
        // Signed out from here on, even if signing in again below fails.
        forgetPromptTemplates()
        save(
            state.copy(
                grant = null,
                user = updatedUser,
                mustChangePassword = false,
                revokedMainSessionVersions = emptyMap(),
                canonicalDirectDmRooms = emptyMap()
            )
        )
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

    private enum class CanonicalDmCheck { CONFIRMED_CANONICAL, CONFIRMED_NON_CANONICAL, UNCONFIRMED }

    private enum class QueuePruneReason {
        NONE,
        REVOKED_OR_UNAUTHORIZED,
        MISSING_AUTH_VERSION,
        AUTH_VERSION_CHANGED,
        NON_CANONICAL_OR_CROSS_CHAT
    }

    /**
     * Returns true when [msg] carries a captured `mainSessionAuthVersion` OR targets a local
     * main-session Bot (or an unresolved own-account / cold-start provider requiring main-session
     * authorization). Ensures legacy `mainSessionAuthVersion == null` queue items can never bypass
     * fresh authorization refresh or fail-closed rejection (`RHEA-950` F2).
     */
    private fun requiresMainSessionAuthGuardLocked(
        msg: Pending,
        previewsById: Map<String, JsonObject>
    ): Boolean {
        if (msg.mainSessionAuthVersion != null) return true
        val botList = state.botList
        val knownBotsByRoute = botList?.bots.orEmpty().associateBy { it.route }
        val knownBotsByKey = botList?.bots.orEmpty().associateBy { it.route.key }
        val roomPreview = previewsById[msg.room]
        val primaryDmRoute = if (roomPreview?.string("kind") == "dm") {
            (roomPreview["primaryBotRoute"] as? JsonObject)?.let { runCatching { it.botRoute() }.getOrNull() }
        } else {
            null
        }
        if (primaryDmRoute != null) {
            val primaryBot = knownBotsByRoute[primaryDmRoute]
            if (primaryBot != null) {
                if (primaryBot.isLocalMainSessionBot()) return true
            } else if (requiresMainSessionForDirectDm(primaryDmRoute.provider) &&
                (botList == null || primaryDmRoute.account == profile.accountId)
            ) {
                return true
            }
        } else {
            val authKey = state.canonicalDirectDmRooms.entries.firstOrNull { it.value == msg.room }?.key
            if (authKey != null) {
                val bot = knownBotsByKey[authKey]
                if (bot != null) {
                    if (bot.isLocalMainSessionBot()) return true
                } else if (botList == null) {
                    return true
                }
            }
        }
        for (m in msg.mentions) {
            val b = knownBotsByRoute[m]
            if (b != null) {
                if (b.isLocalMainSessionBot()) return true
            } else if (requiresMainSessionForDirectDm(m.provider) &&
                (botList == null || m.account == profile.accountId)
            ) {
                return true
            }
        }
        return false
    }

    /**
     * Authoritative canonical DM check (`RHEA-947` P1):
     * - Never uses `readChats` (`botList.chats`) to infer canonical DM identity;
     * - Never treats a cached `directDmCanonical=false` or missing field as permanent truth
     *   (another device may have upgraded the DM without emitting an event).
     */
    private fun checkCanonicalDmForBotLocked(
        room: String,
        roomPreview: JsonObject,
        botRoute: BotRoute
    ): CanonicalDmCheck {
        if (roomPreview.string("kind") != "dm") return CanonicalDmCheck.CONFIRMED_NON_CANONICAL
        val primaryDmRoute = (roomPreview["primaryBotRoute"] as? JsonObject)?.let {
            runCatching { it.botRoute() }.getOrNull()
        } ?: return CanonicalDmCheck.CONFIRMED_NON_CANONICAL
        if (primaryDmRoute != botRoute) return CanonicalDmCheck.CONFIRMED_NON_CANONICAL
        val authoritativeId = state.canonicalDirectDmRooms[botRoute.key]
        if (authoritativeId != null) {
            return if (authoritativeId == room) CanonicalDmCheck.CONFIRMED_CANONICAL
            else CanonicalDmCheck.CONFIRMED_NON_CANONICAL
        }
        val historyConv = state.history[room]?.get("conversation") as? JsonObject
        if ((historyConv?.get("directDmCanonical") as? JsonPrimitive)?.booleanOrNull == true) {
            return CanonicalDmCheck.CONFIRMED_CANONICAL
        }
        return CanonicalDmCheck.UNCONFIRMED
    }

    /**
     * Validates a message against main-session Direct DM security boundaries.
     * Returns the authorized local main-session [BotRoute] whose canonical DM ID still needs online
     * confirmation via `POST /conversations/direct` (`UNCONFIRMED`), or `null` if already confirmed / not applicable.
     */
    private fun validateMainSessionMessageLocked(
        room: String,
        mentions: List<BotRoute>,
        queuedAuthVersion: Long? = null,
        requireQueuedAuthVersion: Boolean = false
    ): BotRoute? {
        val roomPreview = state.previews.firstOrNull { it.jsonObject.field("conversationId") == room }?.jsonObject
        require(roomPreview != null)
        val roomKind = roomPreview.string("kind")
        val primaryDmRoute = if (roomKind == "dm") {
            (roomPreview["primaryBotRoute"] as? JsonObject)?.let { runCatching { it.botRoute() }.getOrNull() }
        } else {
            null
        }
        val botListLoaded = state.botList != null
        val knownBotsByRoute = state.botList?.bots.orEmpty().associateBy { it.route }
        var routeNeedingCanonicalConfirm: BotRoute? = null

        if (primaryDmRoute != null) {
            val primaryBot = knownBotsByRoute[primaryDmRoute]
            if (primaryBot != null) {
                if (primaryBot.isLocalMainSessionBot()) {
                    if (primaryBot.directDmStatus() == DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED) {
                        throw MainSessionAuthRequired(primaryDmRoute)
                    }
                    when (checkCanonicalDmForBotLocked(room, roomPreview, primaryDmRoute)) {
                        CanonicalDmCheck.CONFIRMED_CANONICAL -> Unit
                        CanonicalDmCheck.CONFIRMED_NON_CANONICAL -> throw HubRejected(
                            403,
                            "MAIN_SESSION_AUTOMATION_FORBIDDEN",
                            tr("主会话跨端直聊仅限本人在规范私聊中手动发送，已拒绝自动化或跨会话触发。")
                        )
                        CanonicalDmCheck.UNCONFIRMED -> routeNeedingCanonicalConfirm = primaryDmRoute
                    }
                    if (requireQueuedAuthVersion && queuedAuthVersion == null) {
                        throw HubRejected(
                            403,
                            "MAIN_SESSION_AUTH_VERSION_MISSING",
                            tr(MISSING_AUTH_VERSION_QUEUE_NOTICE)
                        )
                    }
                    if (primaryBot.mainSessionAuthVersion == null ||
                        (queuedAuthVersion != null && primaryBot.mainSessionAuthVersion != queuedAuthVersion)
                    ) {
                        throw HubRejected(
                            403,
                            "MAIN_SESSION_AUTH_VERSION_CHANGED",
                            tr("该 Bot 的主会话跨端直聊授权版本已变更，已清理旧授权期间未发送的待发消息。")
                        )
                    }
                }
            } else if (requiresMainSessionForDirectDm(primaryDmRoute.provider) &&
                (!botListLoaded || primaryDmRoute.account == profile.accountId)
            ) {
                // Cold-start / unverified own-account Grok DM fails closed until botList confirms cloud_bot or authorized local owner_only.
                throw MainSessionAuthRequired(primaryDmRoute)
            }
        }

        for (mentionedRoute in mentions) {
            val mentionedBot = knownBotsByRoute[mentionedRoute]
            if (mentionedBot != null) {
                if (mentionedBot.isLocalMainSessionBot()) {
                    if (mentionedBot.directDmStatus() == DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED) {
                        throw MainSessionAuthRequired(mentionedRoute)
                    }
                    when (checkCanonicalDmForBotLocked(room, roomPreview, mentionedRoute)) {
                        CanonicalDmCheck.CONFIRMED_CANONICAL -> Unit
                        CanonicalDmCheck.CONFIRMED_NON_CANONICAL -> throw HubRejected(
                            403,
                            "MAIN_SESSION_AUTOMATION_FORBIDDEN",
                            tr("主会话跨端直聊仅限本人在规范私聊中手动发送，已拒绝自动化或跨会话触发。")
                        )
                        CanonicalDmCheck.UNCONFIRMED -> routeNeedingCanonicalConfirm = mentionedRoute
                    }
                    if (requireQueuedAuthVersion && queuedAuthVersion == null) {
                        throw HubRejected(
                            403,
                            "MAIN_SESSION_AUTH_VERSION_MISSING",
                            tr(MISSING_AUTH_VERSION_QUEUE_NOTICE)
                        )
                    }
                    if (mentionedBot.mainSessionAuthVersion == null ||
                        (queuedAuthVersion != null && mentionedBot.mainSessionAuthVersion != queuedAuthVersion)
                    ) {
                        throw HubRejected(
                            403,
                            "MAIN_SESSION_AUTH_VERSION_CHANGED",
                            tr("该 Bot 的主会话跨端直聊授权版本已变更，已清理旧授权期间未发送的待发消息。")
                        )
                    }
                }
            } else if (requiresMainSessionForDirectDm(mentionedRoute.provider) &&
                (!botListLoaded || mentionedRoute.account == profile.accountId)
            ) {
                // Cold-start or unknown own-account Grok fails closed; when botList is loaded, foreign
                // group members' cloud Grok bots (omitted by readBotList) are left for Hub enforcement (`RHEA-947` N4).
                if (roomKind != "dm" || primaryDmRoute != mentionedRoute) {
                    throw HubRejected(
                        403,
                        "MAIN_SESSION_AUTOMATION_FORBIDDEN",
                        tr("主会话跨端直聊仅限本人在规范私聊中手动发送，已拒绝自动化或跨会话触发。")
                    )
                }
                throw MainSessionAuthRequired(mentionedRoute)
            }
        }
        return routeNeedingCanonicalConfirm
    }

    private fun pruneUnauthorizedMainSessionQueueLocked(
        queue: List<Pending>,
        revokedRoutes: Set<BotRoute>,
        botList: HubBotList?
    ): Pair<List<Pending>, QueuePruneReason> {
        if (queue.isEmpty()) return queue to QueuePruneReason.NONE
        val previewsById = state.previews.associate {
            val obj = it.jsonObject
            obj.field("conversationId") to obj
        }
        val knownBotsByRoute = botList?.bots.orEmpty().associateBy { it.route }
        val knownBotsByKey = botList?.bots.orEmpty().associateBy { it.route.key }
        val revokedKeys = revokedRoutes.mapTo(mutableSetOf()) { it.key }
        val authoritativeRouteByRoom = state.canonicalDirectDmRooms.entries.associate { (k, v) -> v to k }

        val kept = mutableListOf<Pending>()
        var reason = QueuePruneReason.NONE
        fun recordReason(candidate: QueuePruneReason) {
            if (reason == QueuePruneReason.NONE || candidate == QueuePruneReason.REVOKED_OR_UNAUTHORIZED) {
                reason = candidate
            }
        }

        for (msg in queue) {
            val roomPreview = previewsById[msg.room]
            val primaryDmRoute = if (roomPreview?.string("kind") == "dm") {
                (roomPreview["primaryBotRoute"] as? JsonObject)?.let { runCatching { it.botRoute() }.getOrNull() }
            } else {
                null
            }
            val dmRouteKey = primaryDmRoute?.key ?: authoritativeRouteByRoom[msg.room]
            var dropReason = QueuePruneReason.NONE
            if (dmRouteKey != null && dmRouteKey in revokedKeys) {
                dropReason = QueuePruneReason.REVOKED_OR_UNAUTHORIZED
            }
            if (dropReason == QueuePruneReason.NONE && msg.mentions.any { it.key in revokedKeys }) {
                dropReason = QueuePruneReason.REVOKED_OR_UNAUTHORIZED
            }
            if (dropReason == QueuePruneReason.NONE && botList != null) {
                val primaryBot = primaryDmRoute?.let { knownBotsByRoute[it] } ?: dmRouteKey?.let { knownBotsByKey[it] }
                if (primaryBot != null && primaryBot.isLocalMainSessionBot()) {
                    if (primaryBot.directDmStatus() == DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED) {
                        dropReason = QueuePruneReason.REVOKED_OR_UNAUTHORIZED
                    } else if (roomPreview != null &&
                        checkCanonicalDmForBotLocked(msg.room, roomPreview, primaryBot.route) == CanonicalDmCheck.CONFIRMED_NON_CANONICAL
                    ) {
                        dropReason = QueuePruneReason.NON_CANONICAL_OR_CROSS_CHAT
                    } else if (msg.mainSessionAuthVersion == null) {
                        dropReason = QueuePruneReason.MISSING_AUTH_VERSION
                    } else if (primaryBot.mainSessionAuthVersion == null ||
                        primaryBot.mainSessionAuthVersion != msg.mainSessionAuthVersion
                    ) {
                        dropReason = QueuePruneReason.AUTH_VERSION_CHANGED
                    }
                }
            }
            if (dropReason == QueuePruneReason.NONE && botList != null) {
                for (m in msg.mentions) {
                    val b = knownBotsByRoute[m] ?: continue
                    if (b.isLocalMainSessionBot()) {
                        if (b.directDmStatus() == DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED) {
                            dropReason = QueuePruneReason.REVOKED_OR_UNAUTHORIZED
                            break
                        }
                        if (roomPreview != null &&
                            checkCanonicalDmForBotLocked(msg.room, roomPreview, m) == CanonicalDmCheck.CONFIRMED_NON_CANONICAL
                        ) {
                            dropReason = QueuePruneReason.NON_CANONICAL_OR_CROSS_CHAT
                            break
                        }
                        if (msg.mainSessionAuthVersion == null) {
                            dropReason = QueuePruneReason.MISSING_AUTH_VERSION
                            break
                        }
                        if (b.mainSessionAuthVersion == null ||
                            b.mainSessionAuthVersion != msg.mainSessionAuthVersion
                        ) {
                            dropReason = QueuePruneReason.AUTH_VERSION_CHANGED
                            break
                        }
                    }
                }
            }
            if (dropReason != QueuePruneReason.NONE) {
                if (dropReason != QueuePruneReason.REVOKED_OR_UNAUTHORIZED) {
                    recordRejectedDraftLocked(msg.room, msg.text)
                }
                recordReason(dropReason)
            } else {
                kept += msg
            }
        }
        return kept to reason
    }

    private fun queuePruneNoticeZh(reason: QueuePruneReason): String? = when (reason) {
        QueuePruneReason.NONE -> null
        QueuePruneReason.REVOKED_OR_UNAUTHORIZED ->
            "该 Bot 的主会话跨端直聊授权已撤销，已清理该会话未发送的待发消息。"
        QueuePruneReason.MISSING_AUTH_VERSION ->
            MISSING_AUTH_VERSION_QUEUE_NOTICE
        QueuePruneReason.AUTH_VERSION_CHANGED ->
            "该 Bot 的主会话跨端直聊授权版本已变更，已清理旧授权期间未发送的待发消息。"
        QueuePruneReason.NON_CANONICAL_OR_CROSS_CHAT ->
            "该条待发消息因主会话直聊权限或会话范围限制未发送，已从队列移除，不影响其他会话。"
    }

    private fun isDmRoomLocked(room: String): Boolean =
        state.previews.firstOrNull { it.jsonObject.field("conversationId") == room }
            ?.jsonObject
            ?.string("kind") == "dm"

    private fun isRevokedOrUnauthorizedRejection(errorCode: String?, isDmRoom: Boolean): Boolean =
        when (errorCode?.trim()?.uppercase()) {
            "MAIN_SESSION_NOT_AUTHORIZED",
            "MAIN_SESSION_AUTH_REQUIRED",
            "MAIN_SESSION_AUTH_REVOKED",
            "MAIN_SESSION_SHARED_SCOPE_FORBIDDEN",
            "MAIN_SESSION_AGENT_MISMATCH" -> true
            "COLLAB_PERMISSION_REVOKED",
            "ISOLATED_ACCOUNT_DENIED" -> isDmRoom
            else -> false
        }

    private fun handleIsolatedDraftLocked(room: String, text: String, errorCode: String?) {
        if (isRevokedOrUnauthorizedRejection(errorCode, isDmRoomLocked(room))) {
            rejectedDraftsByRoom.remove(room)
        } else {
            recordRejectedDraftLocked(room, text)
        }
    }

    private fun singleMessageRejectionNoticeZh(status: Int, errorCode: String?): String? {
        val code = errorCode?.trim()?.uppercase()
        if (code == "SECRET_REJECTED" && status in setOf(403, 422)) {
            return "消息内容包含疑似密钥或敏感凭据，已被服务器拒绝发送，不影响其他会话。"
        }
        if (status != 403) return null
        return when (code) {
            "MAIN_SESSION_NOT_AUTHORIZED", "MAIN_SESSION_AUTH_REQUIRED" ->
                "该 Bot 尚未开启主会话跨端直聊授权，需在 Mac 端逐 Bot 开启。"
            "MAIN_SESSION_AUTOMATION_FORBIDDEN" ->
                "主会话跨端直聊仅限本人在规范私聊中手动发送，已拒绝自动化或跨会话触发。"
            "MAIN_SESSION_AGENT_MISMATCH" ->
                "桌面端当前绑定的 Bot 身份与授权记录不一致，请在桌面端重新确认授权。"
            "MAIN_SESSION_SHARED_SCOPE_FORBIDDEN" ->
                "主会话跨端直聊仅限本人私有（仅本人）Bot，共享工作区或多人会话禁止使用。"
            "MAIN_SESSION_AUTH_REVOKED" ->
                "该 Bot 的主会话跨端直聊授权已被撤销，当前任务已停止。"
            "MAIN_SESSION_AUTH_VERSION_MISSING" ->
                MISSING_AUTH_VERSION_QUEUE_NOTICE
            "MAIN_SESSION_AUTH_VERSION_CHANGED" ->
                "该 Bot 的主会话跨端直聊授权版本已变更，已清理旧授权期间未发送的待发消息。"
            "DIRECT_DM_AUTOMATION_FORBIDDEN", "CAPABILITY_RESTRICTED_MANUAL_BRIDGE", "TARGET_NO_ISOLATED_SESSION" ->
                "该本地 Bot 仅支持目录同步与本机/官网桥接，暂不支持手机远程直聊。"
            "COLLAB_PERMISSION_REVOKED" ->
                "该 Bot 已禁用或授权已撤销，无法发起私聊。"
            "ISOLATED_ACCOUNT_DENIED" ->
                "跨账号访问已拒绝：该 Bot 仅限所属账号本人使用。"
            else -> null
        }
    }

    @Synchronized fun enqueue(room: String, text: String, mentions: List<BotRoute> = emptyList(),
        reply: String? = null, files: List<Upload> = emptyList(),
        quoteSelection: MessageTextQuoteSelector? = null,
        offlineQueuePolicy: String? = null,
        offlineQueueTtlMs: Long? = null) {
        ensurePasswordReady()
        if (state.grant?.syncWrite == false) {
            throw HubRejected(403, "FORBIDDEN", tr("当前设备缺少写入权限（sync:write）"))
        }
        check(state.grant != null && !state.blocked && text.isNotBlank() && text.length <= 16000)
        val roomPreview = state.previews.firstOrNull { it.jsonObject.field("conversationId") == room }?.jsonObject
        require(roomPreview != null)
        require(mentions.all { it.hub == profile.hubId })
        validateMainSessionMessageLocked(room, mentions)
        val knownBotsByRoute = state.botList?.bots.orEmpty().associateBy { it.route }
        val primaryDmRoute = if (roomPreview.string("kind") == "dm") {
            (roomPreview["primaryBotRoute"] as? JsonObject)?.let { runCatching { it.botRoute() }.getOrNull() }
        } else {
            null
        }
        val capturedMainAuthVersion = primaryDmRoute
            ?.let { knownBotsByRoute[it] }
            ?.takeIf { it.isLocalMainSessionBot() }
            ?.mainSessionAuthVersion
            ?: mentions.mapNotNull { r ->
                knownBotsByRoute[r]?.takeIf { it.isLocalMainSessionBot() }?.mainSessionAuthVersion
            }.maxOrNull()
        require(offlineQueuePolicy == null || offlineQueuePolicy in setOf(OFFLINE_QUEUE_FAIL_CLOSED, OFFLINE_QUEUE_CANCELLABLE))
        require(offlineQueueTtlMs == null || offlineQueueTtlMs in 1_000L..DEFAULT_OFFLINE_QUEUE_TTL_MS)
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
            reply = reply, files = files, quoteSelection = quoteSelection,
            offlineQueuePolicy = offlineQueuePolicy, offlineQueueTtlMs = offlineQueueTtlMs,
            mainSessionAuthVersion = capturedMainAuthVersion)))
        nodeNotice = null
    }

    /**
     * Idempotently opens or creates the canonical Direct DM conversation (`POST /conversations/direct`)
     * and atomically updates `state.previews` and `state.botList.chats`.
     * Fails closed without any network call for `catalog_only_manual_bridge` bots (e.g. Dot Calpico).
     */
    @Synchronized fun openDirectDm(
        route: BotRoute,
        title: String? = null,
        idempotencyKey: String? = null
    ): DirectDmResult {
        ensurePasswordReady()
        check(!state.blocked && state.grant != null)
        if (state.grant?.syncWrite == false) {
            throw HubRejected(403, "FORBIDDEN", tr("当前设备缺少写入权限（sync:write）"))
        }
        require(route.hub == profile.hubId)
        val knownBot = state.botList?.bots?.firstOrNull { it.route == route }
        if (knownBot != null && knownBot.directDmStatus() == DirectDmStatus.MANUAL_BRIDGE) {
            throw DirectDmUnsupported(route, knownBot.officialWebUrl)
        }
        if (knownBot != null && knownBot.directDmStatus() == DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED) {
            throw MainSessionAuthRequired(route)
        }
        if (knownBot == null && route.provider.lowercase() in MANUAL_BRIDGE_LOCAL_PROVIDERS) {
            throw DirectDmUnsupported(route, null)
        }
        if (knownBot == null &&
            requiresMainSessionForDirectDm(route.provider) &&
            route.account == profile.accountId
        ) {
            // Cold-start / unverified own-account Grok route fails closed until botList confirms authorization.
            throw MainSessionAuthRequired(route)
        }
        if (offsetMs == null) probe()
        check(!state.blocked && state.grant != null)
        val key = idempotencyKey?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
        val trimmedTitle = title?.trim()?.takeIf { it.isNotEmpty() }
        val wireTitle = trimmedTitle
            ?.takeUnless { knownBot != null && it == knownBot.name.trim() }
            ?.let { truncateUtf8Bytes(it, 200) }
            ?.takeIf { it.isNotEmpty() }
        val body = buildJsonObject {
            put("targetRouteKey", route.wireKey)
            put("targetRoute", Json.encodeToJsonElement(route))
            wireTitle?.let { put("title", it) }
        }
        val response = call("conversations/direct", token(), body, key)
        response.checkOwner(profile)
        require(response["ok"] == JsonPrimitive(true))
        val conversation = (response["conversation"] as? JsonObject) ?: response.getValue("data").jsonObject
        conversation.checkOwner(profile)
        val conversationId = conversation.id("conversationId")
        require(conversationId.matches(SAFE_PATH_ID))
        require(conversation.string("kind") == "dm")
        (conversation["primaryBotRoute"] as? JsonObject)?.let { primary ->
            require(primary.botRoute() == route)
        }
        val created = (response["created"] as? JsonPrimitive)?.booleanOrNull == true
        val deduplicated = (response["deduplicated"] as? JsonPrimitive)?.booleanOrNull == true
        val directDmCap = response.string("directDmCapability")?.trim()?.takeIf { it.isNotEmpty() }
        val providerSessionId = response.string("providerSessionId") ?: conversation.string("providerSessionId")
        val pinned = (conversation["pinned"] as? JsonPrimitive)?.booleanOrNull == true
        val resolvedTitle = conversation.string("title")?.trim()?.take(1024)?.ifBlank { null }
            ?: knownBot?.name
            ?: trimmedTitle?.let { truncateUtf8Bytes(it, 200) }?.ifBlank { null }
            ?: route.bot
        val updatedAtMs = (conversation["updatedAtMs"] as? JsonPrimitive)?.longOrNull ?: now()
        applyCanonicalDmStateLocked(
            route = route,
            conversationId = conversationId,
            pinned = pinned,
            resolvedTitle = resolvedTitle,
            updatedAtMs = updatedAtMs,
            directDmCapability = directDmCap
        )
        return DirectDmResult(
            conversationId = conversationId,
            created = created,
            deduplicated = deduplicated,
            directDmCapability = directDmCap,
            providerSessionId = providerSessionId
        )
    }

    private fun applyCanonicalDmStateLocked(
        route: BotRoute,
        conversationId: String,
        pinned: Boolean,
        resolvedTitle: String,
        updatedAtMs: Long,
        directDmCapability: String? = null,
        preserveExpiredPreviews: Boolean = false,
        authoritativeCanonical: Boolean = true
    ) {
        val existingPreview = state.previews.firstOrNull {
            it.jsonObject.string("conversationId") == conversationId
        }?.jsonObject
        val dmPreview = buildJsonObject {
            existingPreview?.forEach { (k, v) -> put(k, v) }
            put("conversationId", conversationId)
            put("hubId", profile.hubId)
            put("accountId", profile.accountId)
            put("kind", "dm")
            put("title", resolvedTitle)
            if (existingPreview == null || "unreadCount" !in existingPreview) put("unreadCount", 0)
            // Exact overwrite from server-confirmed pinned boolean (never sticky OR).
            put("pinned", pinned)
            put("primaryBotRoute", Json.encodeToJsonElement(route))
            if (existingPreview == null || "lastActivityAtMs" !in existingPreview) {
                put("lastActivityAtMs", updatedAtMs)
            }
        }
        val keepExpiredPreviews = preserveExpiredPreviews &&
            existingPreview == null &&
            state.previews.isEmpty() &&
            state.botList?.chats?.keys?.any { it != route.key } == true
        val nextPreviews = if (keepExpiredPreviews) {
            state.previews
        } else if (existingPreview != null) {
            JsonArray(state.previews.map { entry ->
                if (entry.jsonObject.string("conversationId") == conversationId) dmPreview else entry
            })
        } else {
            JsonArray(state.previews + dmPreview)
        }
        val nextBotList = state.botList?.withChatPinned(
            route = route,
            conversationId = conversationId,
            pinned = pinned,
            directDmCapability = directDmCapability
        )
        // Update both authoritative canonical map and any cached history snapshot (`RHEA-947` P1)
        // so a stale `directDmCanonical=false` in `state.history` never overrides `/conversations/direct`.
        val nextCanonicalRooms = if (authoritativeCanonical) {
            state.canonicalDirectDmRooms + (route.key to conversationId)
        } else {
            state.canonicalDirectDmRooms
        }
        val nextHistory = if (authoritativeCanonical) {
            val existingHist = state.history[conversationId]
            val existingConv = existingHist?.get("conversation") as? JsonObject
            if (existingHist != null && existingConv != null) {
                val upgradedConv = JsonObject(existingConv + ("directDmCanonical" to JsonPrimitive(true)))
                state.history + (conversationId to JsonObject(existingHist + ("conversation" to upgradedConv)))
            } else {
                state.history
            }
        } else {
            state.history
        }
        save(
            state.copy(
                previews = nextPreviews,
                history = nextHistory,
                botList = nextBotList,
                canonicalDirectDmRooms = nextCanonicalRooms
            )
        )
        notifyStateChanged()
    }

    /**
     * Synchronizes a Bot's pin state with the Hub via its canonical private chat (PR #112 contract):
     * - `pinned = false` without an existing canonical DM is a strict no-op (zero network calls).
     * - `pinned = true` without a canonical DM first calls `POST /conversations/direct` omitting `title`
     *   (so the DM keeps following the Bot's name) and then `POST /conversations/{id}/pin`.
     * - Deliberately does NOT block `catalog_only_manual_bridge` Bots (e.g. Dot) and never navigates to chat.
     * - Overwrites local `HubChat.pinned` and preview `pinned` with exact server-confirmed boolean.
     */
    @Synchronized fun setBotPinned(
        route: BotRoute,
        pinned: Boolean,
        idempotencyKey: String? = null
    ): BotPinResult {
        ensurePasswordReady()
        check(!state.blocked && state.grant != null)
        if (state.grant?.syncWrite == false) {
            throw HubRejected(403, "FORBIDDEN", tr("当前设备缺少写入权限（sync:write）"))
        }
        require(route.hub == profile.hubId)
        requireSafeRouteSegment(route.hub)
        requireSafeRouteSegment(route.provider)
        requireSafeRouteSegment(route.account)
        requireSafeRouteSegment(route.bot)

        val knownBot = state.botList?.bots?.firstOrNull { it.route == route }
        val existingChat = hubChats(state)[route.key]
        if (existingChat == null && !pinned) {
            return BotPinResult(conversationId = null, pinned = false, noOp = true)
        }

        if (offsetMs == null) probe()
        check(!state.blocked && state.grant != null)

        var directDmCap: String? = null
        var fallbackTitle = knownBot?.name ?: route.bot
        var fallbackUpdatedAtMs = now()
        val createdDirect: Boolean
        val conversationId: String

        if (existingChat != null) {
            require(existingChat.room.matches(SAFE_PATH_ID))
            conversationId = existingChat.room
            createdDirect = false
        } else {
            val directKey = idempotencyKey?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
            // Strictly omit `title` so the canonical DM continues following the Bot's name.
            val directBody = buildJsonObject {
                put("targetRouteKey", route.wireKey)
                put("targetRoute", Json.encodeToJsonElement(route))
            }
            val directResponse = call("conversations/direct", token(), directBody, directKey)
            directResponse.checkOwner(profile)
            require(directResponse["ok"] == JsonPrimitive(true))
            val conversation = (directResponse["conversation"] as? JsonObject)
                ?: directResponse.getValue("data").jsonObject
            conversation.checkOwner(profile)
            val resolvedId = conversation.id("conversationId")
            require(resolvedId.matches(SAFE_PATH_ID))
            require(conversation.string("kind") == "dm")
            (conversation["primaryBotRoute"] as? JsonObject)?.let { primary ->
                require(primary.botRoute() == route)
            }
            directDmCap = directResponse.string("directDmCapability")?.trim()?.takeIf { it.isNotEmpty() }
            fallbackTitle = conversation.string("title")?.trim()?.take(1024)?.ifBlank { null }
                ?: knownBot?.name
                ?: route.bot
            fallbackUpdatedAtMs = (conversation["updatedAtMs"] as? JsonPrimitive)?.longOrNull ?: now()
            val directPinned = (conversation["pinned"] as? JsonPrimitive)?.booleanOrNull == true
            // Record the canonical DM with its actual server pinned state before calling /pin,
            // so a subsequent /pin failure never leaves a faked pinned=true state.
            applyCanonicalDmStateLocked(
                route = route,
                conversationId = resolvedId,
                pinned = directPinned,
                resolvedTitle = fallbackTitle,
                updatedAtMs = fallbackUpdatedAtMs,
                directDmCapability = directDmCap,
                preserveExpiredPreviews = true
            )
            conversationId = resolvedId
            createdDirect = true
        }

        val pinKey = if (createdDirect) {
            UUID.randomUUID().toString()
        } else {
            idempotencyKey?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
        }
        val pinBody = buildJsonObject { put("pinned", pinned) }
        val pinResponse = call("conversations/$conversationId/pin", token(), pinBody, pinKey)
        pinResponse.checkOwner(profile)
        require(pinResponse["ok"] == JsonPrimitive(true))
        val returnedConversation = pinResponse["conversation"] as? JsonObject
        if (returnedConversation != null) {
            returnedConversation.checkOwner(profile, conversationId)
            (returnedConversation["primaryBotRoute"] as? JsonObject)?.let { primary ->
                require(primary.botRoute() == route)
            }
        }
        val confirmedPinned = (returnedConversation?.get("pinned") as? JsonPrimitive)?.booleanOrNull ?: pinned
        val resolvedTitle = returnedConversation?.string("title")?.trim()?.take(1024)?.ifBlank { null }
            ?: state.previews.firstOrNull { it.jsonObject.string("conversationId") == conversationId }
                ?.jsonObject?.string("title")?.takeIf { it.isNotBlank() }
            ?: fallbackTitle
        val updatedAtMs = (returnedConversation?.get("updatedAtMs") as? JsonPrimitive)?.longOrNull
            ?: fallbackUpdatedAtMs

        val pinReturnedCanonical = (returnedConversation?.get("directDmCanonical") as? JsonPrimitive)?.booleanOrNull == true
        applyCanonicalDmStateLocked(
            route = route,
            conversationId = conversationId,
            pinned = confirmedPinned,
            resolvedTitle = resolvedTitle,
            updatedAtMs = updatedAtMs,
            directDmCapability = directDmCap,
            preserveExpiredPreviews = true,
            authoritativeCanonical = createdDirect || pinReturnedCanonical || state.canonicalDirectDmRooms[route.key] == conversationId
        )
        return BotPinResult(
            conversationId = conversationId,
            pinned = confirmedPinned,
            noOp = false
        )
    }

    @Synchronized fun refreshRelayJobs(conversationId: String): List<RelayJobSnapshot> {
        ensurePasswordReady()
        if (state.blocked || state.grant == null) return emptyList()
        require(conversationId.matches(SAFE_PATH_ID))
        if (state.previews.none { it.jsonObject.field("conversationId") == conversationId }) {
            relayJobsByRoom.remove(conversationId)
            return emptyList()
        }
        val response = optional { call("conversations/$conversationId/relay-jobs", token()) } ?: return relayJobs(conversationId)
        response.checkOwner(profile)
        require(response["ok"] == JsonPrimitive(true))
        val items = response["jobs"]?.jsonArray.orEmpty()
        require(items.size <= 500)
        for (entry in items) {
            val parsed = parseRelayJobSnapshot(conversationId, entry.jsonObject) ?: continue
            recordRelayJobLocked(parsed)
        }
        return relayJobs(conversationId)
    }

    @Synchronized fun cancelRelayJob(conversationId: String, jobId: String): RelayJobSnapshot {
        ensurePasswordReady()
        check(!state.blocked && state.grant != null)
        if (state.grant?.syncWrite == false) {
            throw HubRejected(403, "FORBIDDEN", tr("当前设备缺少写入权限（sync:write）"))
        }
        require(conversationId.matches(SAFE_PATH_ID) && jobId.matches(SAFE_PATH_ID))
        require(state.previews.any { it.jsonObject.field("conversationId") == conversationId })
        if (offsetMs == null) probe()
        check(!state.blocked && state.grant != null)
        val response = call(
            path = "conversations/$conversationId/relay-jobs/$jobId/cancel",
            token = token(),
            body = buildJsonObject {},
            id = UUID.randomUUID().toString()
        )
        response.checkOwner(profile)
        require(response["ok"] == JsonPrimitive(true))
        val rawJob = (response["job"] as? JsonObject) ?: (response["data"] as? JsonObject) ?: response
        val snapshot = parseRelayJobSnapshot(conversationId, rawJob)
            ?: RelayJobSnapshot(
                jobId = jobId,
                conversationId = conversationId,
                state = "cancelled",
                updatedAtMs = now()
            )
        recordRelayJobLocked(snapshot)
        return snapshot
    }

    /**
     * Returns in-memory `queued_offline` relay jobs holding the pre-edit text of [messageId].
     */
    @Synchronized fun queuedOfflineJobsForMessage(conversationId: String, messageId: String): List<RelayJobSnapshot> {
        if (state.grant == null || state.blocked || state.mustChangePassword) return emptyList()
        if (state.previews.none { it.jsonObject.field("conversationId") == conversationId }) return emptyList()
        return relayJobsByRoom[conversationId]?.values.orEmpty()
            .filter { it.state == "queued_offline" && it.sourceMessageId == messageId }
    }

    /**
     * Reserved offline-edit boundary helper (`RHEA-926` P2-4 / `RHEA-940` P2-8 / `RHEA-945`):
     * Android does not yet expose a Hub message edit UI entry point; future message-edit UI MUST
     * call this helper before submitting edits so pending `queued_offline` relay jobs holding
     * pre-edit text are cancelled first (or fail closed on non-404/405 `/relay-jobs` errors).
     */
    @Synchronized fun cancelQueuedOfflineJobsBeforeEdit(
        conversationId: String,
        messageId: String
    ): List<RelayJobSnapshot> {
        ensurePasswordReady()
        check(!state.blocked && state.grant != null)
        if (state.grant?.syncWrite == false) {
            throw HubRejected(403, "FORBIDDEN", tr("当前设备缺少写入权限（sync:write）"))
        }
        require(conversationId.matches(SAFE_PATH_ID) && messageId.matches(SAFE_PATH_ID))
        val preview = state.previews.firstOrNull { it.jsonObject.field("conversationId") == conversationId }?.jsonObject
        require(preview != null)
        var stale = queuedOfflineJobsForMessage(conversationId, messageId)
        if (stale.isEmpty() && preview.string("kind") == "dm") {
            val response = try {
                call("conversations/$conversationId/relay-jobs", token())
            } catch (e: HubRejected) {
                if (e.status in setOf(404, 405, 501)) null else throw e
            }
            if (response != null) {
                response.checkOwner(profile)
                require(response["ok"] == JsonPrimitive(true))
                val items = response["jobs"]?.jsonArray.orEmpty()
                require(items.size <= 500)
                for (entry in items) {
                    val parsed = parseRelayJobSnapshot(conversationId, entry.jsonObject) ?: continue
                    recordRelayJobLocked(parsed)
                }
                stale = queuedOfflineJobsForMessage(conversationId, messageId)
            }
        }
        val cancelled = mutableListOf<RelayJobSnapshot>()
        for (job in stale) {
            try {
                cancelled += cancelRelayJob(conversationId, job.jobId)
            } catch (e: HubRejected) {
                val alreadyTerminal = e.status == 404 ||
                    (e.status == 409 && e.errorCode?.trim()?.equals("RUN_ALREADY_TERMINAL", ignoreCase = true) == true)
                if (!alreadyTerminal) throw e
            }
        }
        return cancelled
    }

    // A configuration notification cannot select a room or flush the outbox.
    @Synchronized fun refreshPreviews(): Set<String> {
        ensurePasswordReady()
        probe()
        if (state.blocked) return emptySet()
        val seq = if (build.runtime == "rust") recover({ configSequence() }) { state.lastConfigSeq }
            else state.lastConfigSeq
        // Any configuration change may be a template. Covers events missed while disconnected as well.
        if (seq != state.lastConfigSeq) promptsStale = true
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
        relayJobsByRoom.keys.retainAll(ids)
        offlinePromptsByRoom.keys.retainAll(ids)
        rejectedDraftsByRoom.keys.retainAll(ids)
        save(state.copy(lastConfigSeq = seq, anchors = state.anchors.filterKeys { it in ids },
            lastReadMessageId = state.lastReadMessageId.filterKeys { it in ids }, previews = previews, history = history, cachedAt = now(),
            expanded = state.expanded.filterKeys { it in ids },
            botList = prunedBotList,
            canonicalDirectDmRooms = state.canonicalDirectDmRooms.filterValues { it in ids }))
        return ids
    }

    private fun requireSafeRouteSegment(segment: String) {
        require(
            segment.isNotBlank() &&
                segment.length <= 128 &&
                '/' !in segment &&
                '\\' !in segment &&
                '?' !in segment &&
                '#' !in segment &&
                ".." !in segment &&
                "::" !in segment &&
                segment.none { it.isISOControl() }
        )
    }

    private fun requireOwnedRouteForWrite(route: BotRoute) {
        ensurePasswordReady()
        check(!state.blocked && state.grant != null)
        if (state.grant?.syncWrite == false) {
            throw HubRejected(403, "FORBIDDEN", tr("当前设备缺少写入权限（sync:write）"))
        }
        require(route.hub == profile.hubId)
        if (route.account != profile.accountId) {
            throw HubRejected(403, "FORBIDDEN", tr("不能修改其他账号的 Bot。"))
        }
        requireSafeRouteSegment(route.hub)
        requireSafeRouteSegment(route.provider)
        requireSafeRouteSegment(route.account)
        requireSafeRouteSegment(route.bot)
    }

    private fun requireGroupWriteReady() {
        ensurePasswordReady()
        check(!state.blocked && state.grant != null)
        if (state.grant?.syncWrite == false) {
            throw HubRejected(403, "FORBIDDEN", tr("当前设备缺少写入权限（sync:write）"))
        }
    }

    private fun refreshAfterConflict() {
        try {
            refreshBots()
        } catch (e: Revoked) {
            throw e
        } catch (e: MustChangePassword) {
            throw e
        } catch (e: Unauthorized) {
            throw e
        } catch (e: javax.net.ssl.SSLException) {
            throw e
        } catch (_: HubRejected) {
            // Keep conflict handling deterministic even if secondary refresh fails transiently.
        } catch (_: IOException) {
            // Keep conflict handling deterministic even if secondary refresh fails transiently.
        }
    }

    private fun parseOwnedGroup(group: JsonObject): SyncedGroup {
        require(group.id("accountId") == profile.accountId)
        val groupId = group.id("groupId")
        require(SAFE_PATH_ID.matches(groupId))
        return SyncedGroup(
            id = groupId,
            name = group.id("name").take(200),
            configVersion = (group["configVersion"] as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0L },
            sortOrder = (group["sortOrder"] as? JsonPrimitive)?.intOrNull
        )
    }

    /**
     * Renames an own-account Bot (`PATCH /api/hub/v1/directory/bots/{routeKey}`).
     * Sets `userEdit: true` strictly for explicit user renames and carries `expectedConfigVersion`.
     */
    @Synchronized fun renameBot(
        route: BotRoute,
        displayName: String,
        expectedConfigVersion: Long? = null,
        idempotencyKey: String? = null
    ): HubBot {
        requireOwnedRouteForWrite(route)
        val cleanName = validateUtf8Name(
            raw = displayName,
            maxBytes = HUB_BOT_NAME_MAX_BYTES,
            emptyMessage = "Bot 名称不能为空。",
            tooLongMessage = "Bot 名称过长（最多 120 字节）。"
        )
        if (offsetMs == null) probe()
        check(!state.blocked && state.grant != null)
        val existing = state.botList?.bots?.firstOrNull { it.route == route }
        val expectedVersion = expectedConfigVersion ?: existing?.configVersion
        val key = idempotencyKey?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
        val body = buildJsonObject {
            put("displayName", cleanName)
            put("userEdit", true)
            expectedVersion?.let { put("expectedConfigVersion", it) }
        }
        val response = try {
            callWithMethod("PATCH", "directory/bots/${route.wireKey}", token(), body, key)
        } catch (e: HubRejected) {
            if (e.status == 409 && e.errorCode?.trim()?.equals("CONFIG_VERSION_CONFLICT", ignoreCase = true) == true) {
                refreshAfterConflict()
                notifyStateChanged()
                val latestName = state.botList?.bots?.firstOrNull { it.route == route }?.name
                throw HubConfigConflictException(ConfigConflictTarget.BOT_RENAME, latestName)
            }
            throw e
        }
        require(response["ok"] == JsonPrimitive(true))
        val returned = response["bot"] as? JsonObject
        val savedName = returned?.string("displayName")?.trim()?.take(200)?.ifBlank { null } ?: cleanName
        val savedVersion = (returned?.get("configVersion") as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0L }
            ?: (response["configSeq"] as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0L }
            ?: existing?.configVersion
        val nextBotList = state.botList?.withBotUpdated(
            route = route,
            name = savedName,
            configVersion = savedVersion
        )
        if (nextBotList != null) {
            save(state.copy(botList = nextBotList))
            notifyStateChanged()
        }
        return state.botList?.bots?.firstOrNull { it.route == route }
            ?: (existing ?: HubBot(route = route, name = savedName)).copy(name = savedName, configVersion = savedVersion)
    }

    /**
     * Moves an own-account Bot to another group (`PATCH /api/hub/v1/directory/bots/{routeKey}`).
     * Trusts the server's returned `bot.groupId` even when a deleted target group returns HTTP 200.
     */
    @Synchronized fun moveBotToGroup(
        route: BotRoute,
        groupId: String?,
        expectedConfigVersion: Long? = null,
        idempotencyKey: String? = null
    ): HubBot {
        requireOwnedRouteForWrite(route)
        val cleanGroupId = groupId?.trim()?.takeIf { it.isNotEmpty() }
        if (cleanGroupId != null) require(SAFE_PATH_ID.matches(cleanGroupId))
        if (offsetMs == null) probe()
        check(!state.blocked && state.grant != null)
        val existing = state.botList?.bots?.firstOrNull { it.route == route }
        val expectedVersion = expectedConfigVersion ?: existing?.configVersion
        val key = idempotencyKey?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
        val body = buildJsonObject {
            if (cleanGroupId != null) put("groupId", cleanGroupId) else put("groupId", JsonNull)
            expectedVersion?.let { put("expectedConfigVersion", it) }
        }
        val response = try {
            callWithMethod("PATCH", "directory/bots/${route.wireKey}", token(), body, key)
        } catch (e: HubRejected) {
            if (e.status == 409 && e.errorCode?.trim()?.equals("CONFIG_VERSION_CONFLICT", ignoreCase = true) == true) {
                refreshAfterConflict()
                notifyStateChanged()
                val latestGroupId = state.botList?.bots?.firstOrNull { it.route == route }?.groupId
                val latestGroupName = latestGroupId?.let { id ->
                    state.botList?.groups?.firstOrNull { it.id == id }?.name
                }
                throw HubConfigConflictException(ConfigConflictTarget.BOT_GROUP_MOVE, latestGroupName)
            }
            throw e
        }
        require(response["ok"] == JsonPrimitive(true))
        val returned = response["bot"] as? JsonObject
        // Rust Hub uses `#[serde(skip_serializing_if = "Option::is_none")]` for `groupId`,
        // so an omitted `groupId` in a returned `bot` object means ungrouped (`null`).
        val savedGroupId = if (returned != null) {
            returned.string("groupId")?.takeIf { it.isNotBlank() }
        } else {
            cleanGroupId
        }
        val savedVersion = (returned?.get("configVersion") as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0L }
            ?: (response["configSeq"] as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0L }
            ?: existing?.configVersion
        val nextBotList = state.botList?.withBotUpdated(
            route = route,
            groupId = savedGroupId,
            updateGroup = true,
            configVersion = savedVersion
        )
        if (cleanGroupId != null && savedGroupId != cleanGroupId) {
            if (nextBotList != null) {
                save(state.copy(botList = nextBotList))
            }
            refreshAfterConflict()
            notifyStateChanged()
        } else if (nextBotList != null) {
            save(state.copy(botList = nextBotList))
            notifyStateChanged()
        }
        return state.botList?.bots?.firstOrNull { it.route == route }
            ?: (existing ?: HubBot(route = route, name = route.bot)).copy(
                groupId = savedGroupId,
                configVersion = savedVersion
            )
    }

    /**
     * Creates a Bot group (`POST /api/hub/v1/bot-groups`) with an idempotent `creationKey`.
     * Never retries with a new key on `410 BOT_GROUP_DELETED`.
     */
    @Synchronized fun createBotGroup(
        name: String,
        creationKey: String = UUID.randomUUID().toString()
    ): SyncedGroup {
        requireGroupWriteReady()
        val cleanName = validateUtf8Name(
            raw = name,
            maxBytes = HUB_GROUP_NAME_MAX_BYTES,
            emptyMessage = "分组名称不能为空。",
            tooLongMessage = "分组名称过长（最多 80 字节）。"
        )
        val cleanKey = creationKey.trim()
        require(cleanKey.isNotEmpty() && cleanKey.length <= 128 && SAFE_PATH_ID.matches(cleanKey))
        if (offsetMs == null) probe()
        check(!state.blocked && state.grant != null)
        val body = buildJsonObject {
            put("name", cleanName)
            put("creationKey", cleanKey)
        }
        val response = try {
            callWithMethod("POST", "bot-groups", token(), body, cleanKey)
        } catch (e: HubRejected) {
            if (e.status == 410 && e.errorCode?.trim()?.equals("BOT_GROUP_DELETED", ignoreCase = true) == true) {
                refreshAfterConflict()
                notifyStateChanged()
            }
            throw e
        }
        require(response["ok"] == JsonPrimitive(true))
        val parsed = parseOwnedGroup(response.getValue("group").jsonObject)
        val currentList = state.botList
        if (currentList != null) {
            save(state.copy(botList = currentList.withGroupUpserted(parsed)))
            notifyStateChanged()
        }
        return parsed
    }

    /**
     * Renames an existing Bot group (`PATCH /api/hub/v1/bot-groups/{groupId}`) with optimistic locking.
     */
    @Synchronized fun renameBotGroup(
        groupId: String,
        name: String,
        expectedConfigVersion: Long? = null,
        idempotencyKey: String? = null
    ): SyncedGroup {
        requireGroupWriteReady()
        val cleanGroupId = groupId.trim()
        require(SAFE_PATH_ID.matches(cleanGroupId))
        val cleanName = validateUtf8Name(
            raw = name,
            maxBytes = HUB_GROUP_NAME_MAX_BYTES,
            emptyMessage = "分组名称不能为空。",
            tooLongMessage = "分组名称过长（最多 80 字节）。"
        )
        if (offsetMs == null) probe()
        check(!state.blocked && state.grant != null)
        val existing = state.botList?.groups?.firstOrNull { it.id == cleanGroupId }
        val expectedVersion = expectedConfigVersion ?: existing?.configVersion
        val key = idempotencyKey?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
        val body = buildJsonObject {
            put("name", cleanName)
            expectedVersion?.let { put("expectedConfigVersion", it) }
        }
        val response = try {
            callWithMethod("PATCH", "bot-groups/$cleanGroupId", token(), body, key)
        } catch (e: HubRejected) {
            if (e.status == 409 && e.errorCode?.trim()?.equals("CONFIG_VERSION_CONFLICT", ignoreCase = true) == true) {
                refreshAfterConflict()
                notifyStateChanged()
                val latestName = state.botList?.groups?.firstOrNull { it.id == cleanGroupId }?.name
                throw HubConfigConflictException(ConfigConflictTarget.GROUP_RENAME, latestName)
            }
            throw e
        }
        require(response["ok"] == JsonPrimitive(true))
        val parsed = parseOwnedGroup(response.getValue("group").jsonObject)
        val currentList = state.botList
        if (currentList != null) {
            save(state.copy(botList = currentList.withGroupUpserted(parsed)))
            notifyStateChanged()
        }
        return parsed
    }

    /**
     * Deletes an existing Bot group (`DELETE /api/hub/v1/bot-groups/{groupId}`).
     * Always sends anti-replay headers (even without a body), treats HTTP 404 as already deleted,
     * and propagates `409 LAST_BOT_GROUP` cleanly.
     */
    @Synchronized fun deleteBotGroup(
        groupId: String,
        idempotencyKey: String? = null
    ): BotGroupDeletionResult {
        requireGroupWriteReady()
        val cleanGroupId = groupId.trim()
        require(SAFE_PATH_ID.matches(cleanGroupId))
        if (offsetMs == null) probe()
        check(!state.blocked && state.grant != null)
        val key = idempotencyKey?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
        val response = try {
            callWithMethod("DELETE", "bot-groups/$cleanGroupId", token(), null, key)
        } catch (e: HubRejected) {
            if (e.status == 404) {
                val currentList = state.botList
                if (currentList != null) {
                    val fallbackGroupId = currentList.groups.firstOrNull { it.id != cleanGroupId }?.id
                    save(state.copy(botList = currentList.withGroupDeleted(cleanGroupId, fallbackGroupId, emptySet())))
                }
                refreshAfterConflict()
                notifyStateChanged()
                return BotGroupDeletionResult(deleted = true, alreadyDeleted = true)
            }
            throw e
        }
        require(response["ok"] == JsonPrimitive(true))
        val movedToGroupId = response.string("movedToGroupId")
        val movedKeys = (response["movedBotRouteKeys"] as? JsonArray).orEmpty()
            .mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        val responseConfigSeq = (response["configSeq"] as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0L }
        val currentList = state.botList
        val hadAffectedBots = movedKeys.isNotEmpty() ||
            currentList?.bots?.any { it.groupId == cleanGroupId } == true
        if (currentList != null) {
            save(
                state.copy(
                    botList = currentList.withGroupDeleted(
                        groupId = cleanGroupId,
                        movedToGroupId = movedToGroupId,
                        movedRouteKeys = movedKeys.toSet(),
                        movedConfigVersion = responseConfigSeq
                    )
                )
            )
            // Rust Hub increments each moved Bot's config_version before broadcasting group deletion,
            // so refresh once to align exact per-Bot configVersion and avoid an unnecessary 409.
            if (hadAffectedBots) {
                refreshAfterConflict()
            }
            notifyStateChanged()
        }
        return BotGroupDeletionResult(
            deleted = true,
            alreadyDeleted = false,
            movedToGroupId = movedToGroupId,
            movedBotRouteKeys = movedKeys
        )
    }

    /**
     * Atomically reorders Bot groups (`PUT /api/hub/v1/bot-groups/reorder`).
     */
    @Synchronized fun reorderBotGroups(
        orders: List<Pair<String, Int>>,
        idempotencyKey: String? = null
    ): List<SyncedGroup> {
        requireGroupWriteReady()
        require(orders.isNotEmpty() && orders.size <= 128)
        val cleaned = orders.map { (gid, order) ->
            val clean = gid.trim()
            require(SAFE_PATH_ID.matches(clean))
            clean to order
        }
        require(cleaned.distinctBy { it.first }.size == cleaned.size)
        if (offsetMs == null) probe()
        check(!state.blocked && state.grant != null)
        val key = idempotencyKey?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
        val body = buildJsonObject {
            putJsonArray("orders") {
                cleaned.forEach { (gid, order) ->
                    addJsonObject {
                        put("groupId", gid)
                        put("sortOrder", order)
                    }
                }
            }
        }
        val response = callWithMethod("PUT", "bot-groups/reorder", token(), body, key)
        require(response["ok"] == JsonPrimitive(true))
        val rawGroups = response.getValue("groups").jsonArray
        require(rawGroups.size <= 1000)
        val parsed = rawGroups.map { parseOwnedGroup(it.jsonObject) }
        val currentList = state.botList
        if (currentList != null) {
            save(state.copy(botList = currentList.withGroupsReordered(parsed)))
            notifyStateChanged()
        }
        return parsed
    }

    /**
     * Revoke-only per-Bot main-session Direct DM authorization (`PATCH /api/hub/v1/directory/bots/{routeKey}`).
     * Security invariant (`RHEA-919` / `RHEA-945`): Android NEVER sends `mainSessionDirectDmAuthorized: true`.
     * Records a monotonic `mainSessionAuthVersion` floor so stale polls/reconnects never resurrect authorization.
     */
    @Synchronized fun revokeMainSessionDirectDmAuth(
        route: BotRoute,
        idempotencyKey: String? = null
    ): HubBot {
        requireOwnedRouteForWrite(route)
        if (!requiresMainSessionForDirectDm(route.provider)) {
            throw HubRejected(
                403,
                "MAIN_SESSION_NOT_AUTHORIZED",
                tr("该 Bot 尚未开启主会话跨端直聊授权，需在 Mac 端逐 Bot 开启。")
            )
        }
        if (offsetMs == null) probe()
        check(!state.blocked && state.grant != null)
        val existing = state.botList?.bots?.firstOrNull { it.route == route }
        val key = idempotencyKey?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
        val body = buildJsonObject {
            put("mainSessionDirectDmAuthorized", false)
        }
        val response = callWithMethod("PATCH", "directory/bots/${route.wireKey}", token(), body, key)
        require(response["ok"] == JsonPrimitive(true))
        val returned = response["bot"] as? JsonObject
        val returnedAuthVersion = (returned?.get("mainSessionAuthVersion") as? JsonPrimitive)?.longOrNull
            ?.takeIf { it >= 0L }
        val returnedConfigVersion = (returned?.get("configVersion") as? JsonPrimitive)?.longOrNull
            ?.takeIf { it >= 0L }
            ?: (response["configSeq"] as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0L }
            ?: existing?.configVersion
        val prevFloor = state.revokedMainSessionVersions[route.key] ?: 0L
        val existingVersion = existing?.mainSessionAuthVersion ?: 0L
        val nextFloor = maxOf(
            prevFloor,
            returnedAuthVersion ?: (existingVersion + 1L),
            existingVersion
        )
        val nextBotList = state.botList?.withMainSessionRevoked(
            route = route,
            authVersion = nextFloor,
            configVersion = returnedConfigVersion
        )
        val nextFloors = state.revokedMainSessionVersions + (route.key to nextFloor)
        // Immediately clear any pending offline-queue prompt or active relay job across all DM rooms for this Bot.
        val dmRoomIds = buildSet {
            state.canonicalDirectDmRooms[route.key]?.let { add(it) }
            hubChats(state)[route.key]?.room?.let { add(it) }
            state.previews.forEach { elem ->
                val obj = elem.jsonObject
                if (obj.string("kind") == "dm") {
                    val primary = (obj["primaryBotRoute"] as? JsonObject)?.let { runCatching { it.botRoute() }.getOrNull() }
                    if (primary == route) add(obj.field("conversationId"))
                }
            }
        }
        for (dmRoomId in dmRoomIds) {
            offlinePromptsByRoom.remove(dmRoomId)
            rejectedDraftsByRoom.remove(dmRoomId)
            relayJobsByRoom[dmRoomId]?.let { roomJobs ->
                for ((jobId, snap) in roomJobs.toMap()) {
                    if (snap.isActive && (snap.targetRouteKey == null || snap.targetRouteKey == route.wireKey)) {
                        roomJobs[jobId] = snap.copy(
                            state = "revoked_cancelled",
                            progressPreview = null,
                            progressPhase = null,
                            transient = false,
                            errorCode = "MAIN_SESSION_AUTH_REVOKED",
                            updatedAtMs = maxOf(snap.updatedAtMs + 1L, now())
                        )
                    }
                }
            }
        }
        val (prunedQueue, pruneReason) = pruneUnauthorizedMainSessionQueueLocked(
            queue = state.queue,
            revokedRoutes = setOf(route),
            botList = nextBotList
        )
        queuePruneNoticeZh(pruneReason)?.let { nodeNotice = it }
        save(
            state.copy(
                queue = prunedQueue,
                botList = nextBotList,
                revokedMainSessionVersions = nextFloors
            )
        )
        notifyStateChanged()
        return state.botList?.bots?.firstOrNull { it.route == route }
            ?: (existing ?: HubBot(route = route, name = route.bot, nodeId = existing?.nodeId)).copy(
                available = false,
                directDmState = "main_session_auth_required",
                directDmSessionKind = null,
                mainSessionDirectDmAuthorized = false,
                mainSessionAuthVersion = nextFloor,
                configVersion = returnedConfigVersion
            )
    }

    /** Reads Bots, groups and pins. The saved list stays untouched unless the whole read succeeds. */
    @Synchronized fun refreshBots() {
        refreshPreviews()
        if (state.blocked) return
        refreshBotsAfterPreviewsLocked()
    }

    private fun refreshBotsAfterPreviewsLocked() {
        val bots = optional { call("directory/bots/availability", token()) } ?: call("directory/bots", token())
        // Read after the Bots, so that a group created in between is known here.
        val groups = optional { call("bot-groups", token()) }
        val parsedList = readBotList(profile, bots, groups, state.previews, now())
        val disabledBotRoutes = readDisabledBotRoutes(profile, bots)
        val (reconciledList, nextFloors) = parsedList.reconcileMainSessionAuthVersions(
            revokedFloors = state.revokedMainSessionVersions,
            previousBots = state.botList?.bots.orEmpty()
        )
        val activeBotRoutes = reconciledList.bots.mapTo(mutableSetOf()) { it.route }
        val removedPreviousRoutes = state.botList?.bots.orEmpty()
            .asSequence()
            .map { it.route }
            .filter { it !in activeBotRoutes }
            .toSet()
        val blockedBotRoutes = buildSet {
            reconciledList.bots
                .filter { it.directDmStatus() == DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED }
                .forEach { add(it.route) }
            addAll(disabledBotRoutes)
            addAll(removedPreviousRoutes)
        }
        val blockedDmRooms = buildSet {
            blockedBotRoutes.forEach { r ->
                state.canonicalDirectDmRooms[r.key]?.let { add(it) }
                state.botList?.chats?.get(r.key)?.room?.let { add(it) }
                reconciledList.chats[r.key]?.room?.let { add(it) }
            }
            state.previews.forEach { elem ->
                val obj = elem.jsonObject
                if (obj.string("kind") == "dm") {
                    val primary = (obj["primaryBotRoute"] as? JsonObject)?.let { runCatching { it.botRoute() }.getOrNull() }
                    if (primary != null && (
                        primary in blockedBotRoutes ||
                            (primary.account == profile.accountId &&
                                requiresMainSessionForDirectDm(primary.provider) &&
                                primary !in activeBotRoutes)
                        )
                    ) {
                        add(obj.field("conversationId"))
                    }
                }
            }
        }
        blockedDmRooms.forEach {
            offlinePromptsByRoom.remove(it)
            rejectedDraftsByRoom.remove(it)
        }
        val (prunedQueue, pruneReason) = pruneUnauthorizedMainSessionQueueLocked(
            queue = state.queue,
            revokedRoutes = emptySet(),
            botList = reconciledList
        )
        queuePruneNoticeZh(pruneReason)?.let { nodeNotice = it }
        save(state.copy(queue = prunedQueue, botList = reconciledList, revokedMainSessionVersions = nextFloors))
    }

    private val promptLock = Any()
    private var promptEpoch = 0
    @Volatile private var promptsStale = false
    /** Null until read. Memory only. */
    @Volatile var promptLibrary: HubPromptLibrary? = null
        private set
    /** Kept here so that rotation or the app lock does not lose the input, and signing out does. */
    @Volatile var promptEditor: PromptEditor? = null
        private set

    /** Drops this account's templates and unsaved input. Never waits for a request in progress. */
    internal fun forgetPromptTemplates() = synchronized(promptLock) {
        promptEpoch++
        promptLibrary = null
        promptEditor = null
    }

    internal fun openPromptEditor(editor: PromptEditor) = synchronized(promptLock) { promptEditor = editor }
    internal fun closePromptEditor() = synchronized(promptLock) { promptEditor = null }
    /** Does nothing once the editor is closed, so a late failure cannot bring cleared input back. */
    internal fun updatePromptEditor(change: (PromptEditor) -> PromptEditor) = synchronized(promptLock) {
        promptEditor = promptEditor?.let(change)
    }

    /** The epoch is taken before waiting for the client, so a queued request is dropped after a switch. */
    private fun withPromptEpoch(work: (Int) -> Unit) {
        val epoch = synchronized(promptLock) { promptEpoch }
        synchronized(this) { work(epoch) }
    }

    private fun acceptPrompts(epoch: Int, data: JsonObject): HubPromptLibrary {
        val library = parsePromptLibrary(data)
        synchronized(promptLock) {
            if (promptEpoch == epoch) {
                promptLibrary = library
                promptsStale = false
            }
        }
        return library
    }

    private fun readPrompts(epoch: Int): HubPromptLibrary {
        ensurePasswordReady()
        if (offsetMs == null) probe()
        check(!state.blocked && state.grant != null)
        return acceptPrompts(epoch, call("prompt-templates", token()))
    }

    fun refreshPromptTemplates() = withPromptEpoch { readPrompts(it) }

    /** Follows changes made elsewhere, once this screen has shown the templates. */
    fun refreshStalePromptTemplates() {
        if (promptLibrary != null && promptsStale) refreshPromptTemplates()
    }

    private fun promptPath(id: String): String {
        require(id != "." && id != ".." && id.none { it == '/' || it == '?' }) {
            tr("此模板需在网页或桌面端修改。")
        }
        return "prompt-templates/$id"
    }

    /**
     * Creates a template, or changes [base]. The Hub keeps no template version and the last write wins,
     * so the current content is compared first. A change in the moment before the PATCH is not detected.
     * PATCH, not POST: posting an ID that was deleted elsewhere would bring the template back.
     */
    fun savePromptTemplate(id: String, draft: PromptDraft, base: SyncedPromptTemplate?) = withPromptEpoch { epoch ->
        requireGroupWriteReady()
        val clean = draft.normalized()
        promptDraftProblem(clean)?.let { throw IllegalArgumentException(it) }
        val current = readPrompts(epoch)
        val latest = current.templates.firstOrNull { it.id == id }
        // An edited starter does not exist on the Hub yet, so it is created like a new template.
        if (latest == null && (base == null || current.untouched)) {
            acceptPrompts(epoch, callWithMethod("POST", "prompt-templates", token(), clean.toJson(id)))
            return@withPromptEpoch
        }
        if (latest == null) throw PromptTemplateConflict(null)
        // Already saved, for example by an earlier attempt whose response was lost.
        if (latest.toDraft() == clean) return@withPromptEpoch
        // A new template can exist too: its first response was lost, and it may have been edited elsewhere since.
        if (latest.toDraft() != base?.toDraft()) throw PromptTemplateConflict(latest)
        val saved = try {
            callWithMethod("PATCH", promptPath(id), token(), clean.toJson())
        } catch (e: HubRejected) {
            if (e.status == 404) throw PromptTemplateConflict(null)
            throw e
        }
        acceptPrompts(epoch, saved)
    }

    /** Deletes the version the user saw. Already deleted elsewhere counts as done. */
    fun deletePromptTemplate(seen: SyncedPromptTemplate) = withPromptEpoch { epoch ->
        requireGroupWriteReady()
        val latest = readPrompts(epoch).templates.firstOrNull { it.id == seen.id } ?: return@withPromptEpoch
        if (latest.toDraft() != seen.toDraft()) throw PromptTemplateConflict(latest)
        val left = try {
            callWithMethod("DELETE", promptPath(seen.id), token())
        } catch (e: HubRejected) {
            if (e.status != 404) throw e
            readPrompts(epoch)
            return@withPromptEpoch
        }
        acceptPrompts(epoch, left)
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
        // R2 (`RHEA-948`) & F2 (`RHEA-950`/`RHEA-952`): When any queued message carries a
        // `mainSessionAuthVersion` OR targets a local main-session Bot (including legacy queues with
        // `mainSessionAuthVersion == null`), force-refresh `botList` before transmitting so neither an
        // offline revoke -> re-authorize cycle (e.g. v2 -> v4) nor a versionless legacy queue item can
        // ever replay; if the refresh fails, fail-closed for guarded messages (keep queued without
        // sending) while allowing unrelated chats to sync normally.
        val previewsById = state.previews.associate {
            val obj = it.jsonObject
            obj.field("conversationId") to obj
        }
        var freshAuthVersionVerified = true
        if (state.queue.any { it.room in ids && requiresMainSessionAuthGuardLocked(it, previewsById) }) {
            freshAuthVersionVerified = try {
                refreshBotsAfterPreviewsLocked()
                true
            } catch (e: Revoked) {
                throw e
            } catch (e: MustChangePassword) {
                throw e
            } catch (e: Unauthorized) {
                throw e
            } catch (e: javax.net.ssl.SSLException) {
                throw e
            } catch (e: ClockSkew) {
                throw e
            } catch (_: HubRejected) {
                false
            } catch (_: IOException) {
                false
            }
        }
        if (state.blocked) return
        for (msg in state.queue) {
            // A room may disappear while offline. Never block unrelated cloud sends.
            if (msg.room !in ids) {
                save(state.copy(queue = state.queue.filterNot { it.room == msg.room }, appliedRevision = null))
                nodeNotice = "会话已不可用，已移除该会话的待发消息并暂停协作。"
                continue
            }
            if (requiresMainSessionAuthGuardLocked(msg, previewsById) && !freshAuthVersionVerified) {
                nodeNotice = "正在核验 Bot 授权状态，暂未发送待发消息。"
                continue
            }
            check(msg.room.matches(Regex("[A-Za-z0-9_:-]+")))
            val unconfirmedRoute = try {
                validateMainSessionMessageLocked(
                    room = msg.room,
                    mentions = msg.mentions,
                    queuedAuthVersion = msg.mainSessionAuthVersion,
                    requireQueuedAuthVersion = true
                )
            } catch (e: MainSessionAuthRequired) {
                if (state.botList != null) {
                    save(state.copy(queue = state.queue.filterNot { it.id == msg.id }))
                    rejectedDraftsByRoom.remove(msg.room)
                    nodeNotice = "该 Bot 尚未开启主会话跨端直聊授权，需在 Mac 端逐 Bot 开启。"
                } else {
                    nodeNotice = "正在核验 Bot 授权状态，暂未发送待发消息。"
                }
                continue
            } catch (e: HubRejected) {
                if (state.botList != null) {
                    save(state.copy(queue = state.queue.filterNot { it.id == msg.id }))
                    handleIsolatedDraftLocked(msg.room, msg.text, e.errorCode)
                }
                nodeNotice = singleMessageRejectionNoticeZh(e.status, e.errorCode)
                    ?: "该条待发消息因主会话直聊权限或会话范围限制未发送，已从队列移除，不影响其他会话。"
                continue
            }
            // Authoritatively confirm canonical DM ID via idempotent `POST /conversations/direct` when unconfirmed
            // (e.g. cached `directDmCanonical=false` or missing from previews, `RHEA-947` P1).
            if (unconfirmedRoute != null) {
                val confirmedResult = try {
                    openDirectDm(unconfirmedRoute)
                } catch (e: DirectDmUnsupported) {
                    save(state.copy(queue = state.queue.filterNot { it.id == msg.id }))
                    recordRejectedDraftLocked(msg.room, msg.text)
                    nodeNotice = "该本地 Bot 仅支持目录同步与本机/官网桥接，暂不支持手机远程直聊。"
                    continue
                } catch (e: MainSessionAuthRequired) {
                    save(state.copy(queue = state.queue.filterNot { it.id == msg.id }))
                    rejectedDraftsByRoom.remove(msg.room)
                    nodeNotice = "该 Bot 尚未开启主会话跨端直聊授权，需在 Mac 端逐 Bot 开启。"
                    continue
                } catch (e: HubRejected) {
                    if (e.status in setOf(404, 405, 501)) {
                        null
                    } else {
                        val isolatedNotice = singleMessageRejectionNoticeZh(e.status, e.errorCode)
                        if (isolatedNotice != null) {
                            save(state.copy(queue = state.queue.filterNot { it.id == msg.id }))
                            handleIsolatedDraftLocked(msg.room, msg.text, e.errorCode)
                            nodeNotice = isolatedNotice
                            continue
                        }
                        throw e
                    }
                }
                if (confirmedResult != null && confirmedResult.conversationId != msg.room) {
                    save(state.copy(queue = state.queue.filterNot { it.id == msg.id }))
                    recordRejectedDraftLocked(msg.room, msg.text)
                    nodeNotice = "主会话跨端直聊仅限本人在规范私聊中手动发送，已拒绝自动化或跨会话触发。"
                    continue
                }
            }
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
                    msg.offlineQueuePolicy?.let { put("offlineQueuePolicy", it) }
                    msg.offlineQueueTtlMs?.let { put("offlineQueueTtlMs", it) }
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
                    recordRejectedDraftLocked(msg.room, msg.text)
                    nodeNotice = "引用的原文选区已变更或不可用，待发消息已取消发送，请重新引用后再试。"
                    continue
                }
                val isolatedNotice = singleMessageRejectionNoticeZh(e.status, e.errorCode)
                if (isolatedNotice != null) {
                    save(state.copy(queue = state.queue.filterNot { it.id == msg.id }))
                    handleIsolatedDraftLocked(msg.room, msg.text, e.errorCode)
                    nodeNotice = isolatedNotice
                    continue
                }
                throw e
            }
            if (build.runtime == "rust") {
                result.checkOwner(profile)
                require(result["ok"] == JsonPrimitive(true))
                result.getValue("data").jsonObject.checkOwner(profile,msg.room)
            }
            val relayJobs = result["relayJobs"]?.jsonArray.orEmpty()
            var hasQueuedOffline = false
            for (jobElem in relayJobs) {
                val parsed = (jobElem as? JsonObject)?.let { parseRelayJobSnapshot(msg.room, it) } ?: continue
                recordRelayJobLocked(parsed)
                if (parsed.state == "queued_offline") hasQueuedOffline = true
            }
            val receipts = result["routingReceipts"]?.jsonArray.orEmpty().mapNotNull { it as? JsonObject }
            for (receipt in receipts) {
                val parsed = parseRelayJobSnapshot(msg.room, receipt)
                if (parsed != null) {
                    recordRelayJobLocked(parsed)
                    if (parsed.state == "queued_offline") hasQueuedOffline = true
                }
            }
            val queueableReceipt = receipts.firstOrNull {
                it.string("deliveryStatus") == "node_offline_queueable"
            }
            val capabilityRestrictedReceipt = receipts.firstOrNull {
                it.string("deliveryStatus") == "capability_restricted"
            }
            val failedReceipt = receipts.firstOrNull {
                it.string("deliveryStatus") == "relay_enqueue_failed"
            }
            when {
                hasQueuedOffline -> {
                    offlinePromptsByRoom.remove(msg.room)
                    nodeNotice = NODE_NOTICE + "已加入离线等待队列（最长 15 分钟），节点上线后将自动执行，可随时取消。"
                }
                queueableReceipt != null -> {
                    val hint = "桌面节点离线，确认后可加入可取消离线队列（最长 15 分钟，仅含文本）。"
                    offlinePromptsByRoom[msg.room] = OfflineQueuePrompt(
                        room = msg.room,
                        text = msg.text,
                        mentions = msg.mentions,
                        reply = msg.reply,
                        quoteSelection = msg.quoteSelection,
                        hint = hint,
                        errorCode = queueableReceipt.string("errorCode")
                    )
                    nodeNotice = NODE_NOTICE + "消息已提交，可点击下方按钮以离线队列方式重新提交执行（仅含文本）。"
                }
                capabilityRestrictedReceipt != null -> {
                    val restrictedCode = capabilityRestrictedReceipt.string("errorCode")?.trim()?.uppercase()
                    nodeNotice = when (restrictedCode) {
                        "MAIN_SESSION_NOT_AUTHORIZED", "MAIN_SESSION_AUTH_REQUIRED" ->
                            "消息已保存，但该 Bot 尚未开启主会话跨端直聊授权，需在 Mac 端逐 Bot 开启。"
                        "MAIN_SESSION_SHARED_SCOPE_FORBIDDEN" ->
                            "消息已保存，但主会话跨端直聊仅限本人私有（仅本人）Bot，共享工作区或多人会话禁止使用。"
                        "MAIN_SESSION_AUTOMATION_FORBIDDEN" ->
                            "消息已保存，但主会话跨端直聊仅限本人在规范私聊中手动发送，已拒绝自动化或跨会话触发。"
                        else ->
                            "消息已保存，但该本地 Bot 仅支持目录同步与本机/官网桥接，不会自动触发远程回复。"
                    }
                }
                failedReceipt != null -> {
                    nodeNotice = "消息已提交，但${describeRelayEnqueueFailureZh(failedReceipt.string("errorCode"))}"
                }
                relayJobs.isNotEmpty() -> {
                    offlinePromptsByRoom.remove(msg.room)
                }
            }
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
        val conv = view["conversation"] as? JsonObject
        val confirmedCanonicalRoute = if (
            conv?.string("kind") == "dm" &&
            (conv["directDmCanonical"] as? JsonPrimitive)?.booleanOrNull == true
        ) {
            (conv["primaryBotRoute"] as? JsonObject)?.let { runCatching { it.botRoute() }.getOrNull() }
        } else {
            null
        }
        val nextCanonicalRooms = if (confirmedCanonicalRoute != null) {
            state.canonicalDirectDmRooms + (confirmedCanonicalRoute.key to room)
        } else {
            state.canonicalDirectDmRooms
        }
        save(state.copy(history = state.history + (room to cached), canonicalDirectDmRooms = nextCanonicalRooms))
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
