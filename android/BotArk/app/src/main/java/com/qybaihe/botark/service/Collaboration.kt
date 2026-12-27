package com.qybaihe.botark.service

import java.util.UUID
import kotlinx.serialization.json.*

private val activeStages = setOf("queued", "compiling_context", "waiting_approval",
    "dispatching", "waiting_reply", "synthesizing")
private val terminalStages = setOf("completed", "failed", "timeout", "timed_out",
    "cancelled", "revoked_cancelled", "node_offline")

internal data class Topic(val room: String, val id: String, val caller: BotRoute, val target: BotRoute,
    val key: String, val scope: String)

internal data class Collaboration(val topic: Topic, val caller: String, val target: String,
    val data: JsonObject) {
    val runId get() = data.string("runId")
    val stage get() = data.string("state")
    val active get() = stage in activeStages
    val terminal get() = stage in terminalStages
    val retryable get() = terminal && data["retryable"] == JsonPrimitive(true)
    val label get() = data.string("stageLabel") ?: stage.orEmpty()
    val title get() = data.string("topicLabel") ?: topic.key
    val status get() = data.string("status")
}

private fun JsonObject.pathId(name: String) = id(name).also {
    require(it.matches(Regex("[A-Za-z0-9_:-]{1,256}")))
}

internal fun JsonObject.collaboration(profile: HubProfile, run: Boolean): Collaboration? {
    if (id("hubId") != profile.hubId) return null
    fun route(name: String): BotRoute {
        val r = getValue(name).jsonObject
        return BotRoute(r.id("hubId"),r.id("providerId"),r.id("accountId"),r.id("botId"))
    }
    val caller = route("callerRoute")
    val target = route("targetRoute")
    if (caller.hub != profile.hubId || target.hub != caller.hub || caller.account != profile.accountId) return null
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

internal data class CollabDetail(val thread: Collaboration, val runs: List<Collaboration>,
    val answers: Map<String,String>)

internal data class CollabFeed(val runs: List<Collaboration> = emptyList(),
    val threads: List<Collaboration> = emptyList(), val detail: CollabDetail? = null,
    val error: String? = null)

internal enum class CollabAction { CANCEL, RETRY, ARCHIVE, REOPEN, CREATE }

internal class CollabApi(private val profile: HubProfile,
    private val request: (String,JsonObject?,String?) -> JsonObject) {
    private fun get(path: String, body: JsonObject? = null, key: String? = null) =
        request("collab/$path",body,key).also {
            it.checkOwner(profile)
            require(it["ok"] == JsonPrimitive(true))
        }

    private fun JsonObject.rows(runs: Boolean) =
        getValue(if (runs) "runs" else "threads").jsonArray.mapNotNull {
            it.jsonObject.collaboration(profile,runs)
        }

    fun load(rooms: Set<String>, room: String?, selected: Topic?): CollabFeed {
        val recent = get("runs?limit=200")
        val all = recent.rows(true)
        val active = if (recent.getValue("activeCount").jsonPrimitive.int > all.count { it.active })
            get("runs?activeOnly=true&limit=200").rows(true) else all.filter { it.active }
        val visible = (active + all.filterNot { it.active }).filter { it.topic.room in rooms }
        if (room == null || room !in rooms) return CollabFeed(visible)
        val filter = "sourceConversationId=$room&limit=200"
        val scoped = get("runs?$filter").rows(true).filter { it.topic.room == room }
        val threads = get("threads?$filter").rows(false).filter { it.topic.room == room }
        val detail = threads.firstOrNull { it.topic == selected }?.let { detail(it) }
        return CollabFeed((scoped + visible.filter { it.topic.room != room || it.active })
            .distinctBy { it.runId },threads,detail)
    }

    private fun detail(expected: Collaboration): CollabDetail {
        val response = get("threads/${expected.topic.id}?includeTurns=true&runsLimit=200")
        val thread = requireNotNull(response.getValue("thread").jsonObject.collaboration(profile,false))
        val backing = thread.data.id("backingConversationId")
        require(thread.topic == expected.topic && backing == expected.data.id("backingConversationId"))
        val runs = response.rows(true)
        require(runs.all { it.topic == thread.topic })
        val answers = response["messages"]?.jsonArray.orEmpty().map { it.jsonObject }
            .filter { it.string("conversationId") == backing && it.string("status") == "active" &&
                it["authorRoute"] == Json.encodeToJsonElement(thread.topic.target) }
            .associate { it.id("messageId") to it.field("text") }
        return CollabDetail(thread,runs,answers)
    }

    fun change(item: Collaboration, action: CollabAction, label: String = "") {
        val id = UUID.randomUUID().toString()
        val topic = item.topic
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
