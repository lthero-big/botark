package com.qybaihe.botark.service

import java.net.URLEncoder
import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*

private val activeStages = setOf("queued", "compiling_context", "waiting_approval",
    "dispatching", "waiting_reply", "synthesizing")
private val terminalStages = setOf("completed", "failed", "timeout", "timed_out",
    "cancelled", "revoked_cancelled", "node_offline")

internal data class Topic(val room: String, val id: String, val caller: BotRoute, val target: BotRoute,
    val key: String, val scope: String)

internal data class Collaboration(val topic: Topic, val caller: String, val target: String,
    val data: JsonObject, val topicLabel: String? = data.string("topicLabel")) {
    val legacy get() = data["legacyDelegation"] == JsonPrimitive(true) || topic.id.startsWith("cth_legacy_")
    val errorSummary get() = data.string("errorMessage")?.takeIf { it.isNotBlank() } ?: data.string("errorCode")
    val audit = (data["contextAudit"] as? JsonObject)?.let { wire.decodeFromJsonElement<ContextAudit>(it) }
    fun ownsTopic(account: String) = !legacy && topic.caller.account == account
    val runId get() = data.string("runId")
    val stage get() = data.string("state")
    val active get() = stage in activeStages
    val terminal get() = stage in terminalStages
    val retryable get() = terminal && data["retryable"] == JsonPrimitive(true)
    val label get() = data.string("stageLabel") ?: stage.orEmpty()
    val title get() = topicLabel ?: topic.key
    val status get() = data.string("status")
}

private fun JsonObject.pathId(name: String) = id(name).also {
    require(it.matches(Regex("[A-Za-z0-9_:-]{1,256}")))
}

internal fun JsonObject.collaboration(profile: HubProfile, run: Boolean, shared: (String) -> Boolean = { false }): Collaboration? {
    if (id("hubId") != profile.hubId) return null
    fun route(name: String): BotRoute {
        val r = getValue(name).jsonObject
        return BotRoute(r.id("hubId"),r.id("providerId"),r.id("accountId"),r.id("botId"))
    }
    val caller = route("callerRoute")
    val target = route("targetRoute")
    if (caller.hub != profile.hubId || target.hub != caller.hub ||
        (caller.account != profile.accountId && !shared(pathId("sourceConversationId")))) return null
    if (run) {
        pathId("runId")
        id("state")
    } else {
        require("runId" !in this)
        id("backingConversationId")
        id("status")
    }
    val topic = Topic(pathId("sourceConversationId"),pathId("collabThreadId"),caller,target,
        id("topicKey"),id("collabScopeKey"))
    return Collaboration(topic,string("callerDisplayName") ?: caller.bot,
        string("targetDisplayName") ?: target.bot,this)
}

private val wire = Json { ignoreUnknownKeys = true }

@Serializable internal data class ContextAudit(val modeUsed: String, val memoryVersion: Long,
    val recentTurnsIncluded: Int, val estimatedTokens: Long)

@Serializable internal data class MemoryEntry(val collabThreadId: String, val turnIndex: Long,
    val coreAnswer: String, val constraints: List<String> = emptyList(), val decisions: List<String> = emptyList())

@Serializable internal data class ThreadMemory(val collabThreadId: String, val collabScopeKey: String,
    val version: Long, val coveredTurnCount: Long, val entries: List<MemoryEntry> = emptyList())

internal data class ArchiveTurn(val author: String, val text: String)

internal data class CollabDetail(val thread: Collaboration, val runs: List<Collaboration>,
    val answers: Map<String,String>, val archive: List<ArchiveTurn>, val memory: ThreadMemory?)

internal data class CollabFeed(val runs: List<Collaboration> = emptyList(),
    val threads: List<Collaboration> = emptyList(), val detail: CollabDetail? = null,
    val error: String? = null)

internal enum class CollabAction { CANCEL, RETRY, ARCHIVE, REOPEN, CREATE }

internal class CollabApi(private val profile: HubProfile,
    private val shared: (String) -> Boolean = { false },
    private val request: (String,JsonObject?,String?) -> JsonObject) {
    private fun get(path: String, body: JsonObject? = null, key: String? = null) =
        request("collab/$path",body,key).also {
            it.checkOwner(profile)
            require(it["ok"] == JsonPrimitive(true))
        }

    private fun JsonObject.rows(runs: Boolean) =
        getValue(if (runs) "runs" else "threads").jsonArray.mapNotNull {
            it.jsonObject.collaboration(profile,runs,shared)
        }

    fun load(rooms: Set<String>, room: String?, selected: Topic?): CollabFeed {
        val recent = get("runs?limit=200")
        val all = recent.rows(true)
        val active = if (recent.getValue("activeCount").jsonPrimitive.int > all.count { it.active })
            get("runs?activeOnly=true&limit=200").rows(true) else all.filter { it.active }
        val visible = (active + all.filterNot { it.active }).filter { it.topic.room in rooms }
        if (room == null || room !in rooms) return CollabFeed(visible)
        val filter = "sourceConversationId=${URLEncoder.encode(room,"UTF-8")}&limit=200"
        val scoped = get("runs?$filter").rows(true).filter { it.topic.room == room }
        val threads = get("threads?$filter").rows(false).filter { it.topic.room == room }
        val detail = threads.firstOrNull { it.topic == selected }?.let { detail(it) }
        val titles = threads.associate { it.topic to it.topicLabel }
        return CollabFeed((scoped + visible.filter { it.topic.room != room || it.active })
            .distinctBy { it.runId }.map { it.copy(topicLabel = it.topicLabel ?: titles[it.topic]) },threads,detail)
    }

    private fun detail(expected: Collaboration): CollabDetail {
        val response = get("threads/${expected.topic.id}?includeTurns=true&runsLimit=200")
        val thread = requireNotNull(response.getValue("thread").jsonObject.collaboration(profile,false,shared))
        val backing = thread.data.id("backingConversationId")
        require(thread.topic == expected.topic && backing == expected.data.id("backingConversationId"))
        val runs = response.rows(true).map { it.copy(topicLabel = it.topicLabel ?: thread.topicLabel) }
        require(runs.all { it.topic == thread.topic })
        val messages = response["messages"]?.jsonArray.orEmpty().map { it.jsonObject }
            .filter { it.string("conversationId") == backing && it.string("status") == "active" }
        val answers = messages.filter { it["authorRoute"] == Json.encodeToJsonElement(thread.topic.target) }
            .associate { it.id("messageId") to it.field("text") }
        val archive = if (thread.legacy && runs.isEmpty()) messages.map {
            ArchiveTurn(it.string("authorDisplayName") ?: it.id("authorId"),it.displayBody())
        } else emptyList()
        val memory = (response["memory"] as? JsonObject)?.let { wire.decodeFromJsonElement<ThreadMemory>(it) }
            ?.takeIf { it.collabThreadId == thread.topic.id && it.collabScopeKey == thread.topic.scope &&
                it.entries.all { entry -> entry.collabThreadId == thread.topic.id } }
        return CollabDetail(thread,runs,answers,archive,memory)
    }

    fun change(item: Collaboration, action: CollabAction, label: String = "") {
        val id = UUID.randomUUID().toString()
        val topic = item.topic
        require(!item.legacy)
        if (action == CollabAction.CREATE || action == CollabAction.REOPEN) require(item.ownsTopic(profile.accountId))
        val body = buildJsonObject {
            when (action) {
                CollabAction.CANCEL -> require(item.active)
                CollabAction.RETRY -> {
                    require(item.retryable)
                    put("retryIdempotencyKey",id)
                }
                CollabAction.REOPEN -> require(item.status == "archived")
                CollabAction.ARCHIVE -> require(item.status == "active")
                CollabAction.CREATE -> {
                    require(label.isNotBlank() && label.length <= 64 && item.status != "closed_revoked")
                    put("sourceConversationId",topic.room)
                    put("callerRoute",Json.encodeToJsonElement(topic.caller))
                    put("targetRoute",Json.encodeToJsonElement(topic.target))
                    put("topicKey",id)
                    put("topicLabel",label.trim())
                }
            }
        }
        val path = when (action) {
            CollabAction.CREATE -> "threads"
            CollabAction.CANCEL, CollabAction.RETRY -> "runs/${item.data.pathId("runId")}/${action.name.lowercase()}"
            else -> "threads/${topic.id}/${action.name.lowercase()}"
        }
        get(path,body,id)
    }
}

internal fun JsonObject.ordinaryPreview() = string("surface") != "internal_collab" && string("kind") != "delegation"

private val protocol = Regex("""\[\[BOTARK_FRIEND_DM]]|```botark_friend_dm|^\[Delegation\s*[·:]|<<<DELEGATED_REPLY""",
    RegexOption.IGNORE_CASE)
internal fun JsonObject.protocolRow(): Boolean {
    val kind = (get("metadata") as? JsonObject)?.string("kind")
    return kind in setOf("delegation_result","delegation_request","friend_dm_reply","friend_dm_request",
        "friend_collab_request","friend_collab_reply","parallel_delegation_batch","collaboration_protocol") ||
        protocol.containsMatchIn(string("text").orEmpty().trimStart())
}

internal fun JsonObject.displayBody() = if (protocolRow()) "后台协作 · 查看协作历史" else field("text")

// Projected events only invalidate the snapshot. Multiple events and reconnects
// for the same terminal run share a single durable notification identity.
internal fun terminalIds(feed: CollabFeed) = feed.runs.filter { it.terminal }.mapNotNull { it.runId }.toSet()
internal const val COLLAB_NOTICE = "后台协作已结束，打开应用查看。"
