package com.qybaihe.botark.service

import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*

internal data class HubBuild(val runtime: String? = null, val hubVersion: String? = null,
    val buildCommit: String? = null, val builtAt: String? = null)

@Serializable internal data class Upload(val mime: String, val data: String,
    val key: String = UUID.randomUUID().toString(), val uploaded: String? = null)

internal val imageTypes = setOf("image/jpeg", "image/png", "image/webp", "image/gif")
internal fun checkImageSize(size: Long) = require(size in 1L..20L * 1024 * 1024)
internal fun JsonObject.string(key: String) =
    (get(key) as? JsonPrimitive)?.takeIf { it.isString }?.content
internal fun JsonObject.id(key: String) = requireNotNull(string(key)).also { require(it.isNotBlank()) }
internal fun JsonObject.checkOwner(profile: HubProfile, room: String? = null) {
    if ("hubId" in this) require(id("hubId") == profile.hubId)
    if ("accountId" in this) require(id("accountId") == profile.accountId)
    if (room != null) require(id("conversationId") == room)
}

internal fun HubState.messages(room: String) =
    history[room]?.get("messages")?.jsonArray.orEmpty().map { sanitizeMessageRow(it.jsonObject) }
internal fun HubState.indexOfMessage(room: String, id: String) =
    messages(room).indexOfFirst { it.string("messageId") == id }

// Projected events carry a visible position, never a trusted message read sequence.
internal fun mergePage(profile: HubProfile, room: String, base: JsonObject, page: JsonObject): JsonObject {
    page.checkOwner(profile, room)
    require(page["ok"] == JsonPrimitive(true) && page["requiresSnapshot"] == JsonPrimitive(false))
    val cursor = page.id("opaqueCursor")
    val rows = base.getValue("messages").jsonArray.associateByTo(linkedMapOf()) { it.jsonObject.id("messageId") }
    var position = base["visiblePosition"]?.jsonPrimitive?.long
    for (item in page.getValue("events").jsonArray) {
        val event = item.jsonObject
        event.checkOwner(profile, room)
        val seq = event.getValue("visibleSeq").jsonPrimitive.long
        require(seq > 0 && (position == null || seq == position + 1))
        position = seq
        val payload = event.getValue("payload").jsonObject
        payload.checkOwner(profile)
        if ("conversationId" in payload) require(payload.id("conversationId") == room)
        when (event.id("type")) {
            "message.created" -> {
                val id = payload.id("messageId")
                val row = sanitizeMessageRow(buildJsonObject {
                    put("conversationId",room)
                    put("messageId",id)
                    // The authenticated event confirms persistence without exposing message seq.
                    put("fromHubEvent",true)
                    payload["references"]?.let { put("references",it.jsonArray) }
                    put("authorId",payload.id("authorId"))
                    payload.string("authorDisplayName")?.let { put("authorDisplayName",it) }
                    payload["version"]?.let { put("version",it) }
                    put("text",requireNotNull(payload.string("text")))
                    payload.string("replyToMessageId")?.let { put("replyToMessageId",it) }
                    payload["metadata"]?.let { put("metadata",it) }
                    payload["attachments"]?.let { put("attachments",it.jsonArray) }
                })
                val existing = rows[id]?.jsonObject
                if (existing == null) rows[id] = row
                else require(existing["text"] == row["text"] && existing["authorId"] == row["authorId"])
            }
            "cursor.acked", "collab_run.updated", "collab_thread.updated", "group_relay.job_updated" -> Unit
            else -> error("Refresh snapshot for mutations or membership changes")
        }
    }
    return sanitizeHistoryView(buildJsonObject {
        base.forEach { (k,v) -> put(k,v) }
        put("resumeCursor",cursor)
        put("messages",JsonArray(rows.values.toList()))
        position?.let { put("visiblePosition",it) }
    })
}
