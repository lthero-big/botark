package com.qybaihe.botark.service

import java.net.URI
import java.net.URLDecoder
import kotlinx.serialization.json.*

private val hubPattern = Regex("[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
internal fun stableId(id: String) = ".." !in id && id.matches(Regex("[A-Za-z0-9][A-Za-z0-9._:-]{0,127}"))

internal fun trustedOrigin(value: String?): String? = runCatching {
    val uri = URI(requireNotNull(value))
    require(uri.scheme.equals("https", ignoreCase = true) && uri.host != null && uri.rawUserInfo == null)
    require(uri.rawPath in listOf("", "/") && uri.rawQuery == null && uri.rawFragment == null)
    require(uri.port == -1 || uri.port in 1..65535)
    require(!uri.rawAuthority.endsWith(':'))
    "https://" + uri.host.lowercase() + if (uri.port in listOf(-1,443)) "" else ":${uri.port}"
}.getOrNull()

internal data class MessageLink(val room: String, val message: String, val hub: String?, val origin: String?) {
    init {
        require(stableId(room) && stableId(message))
        require(hub == null || hub.matches(hubPattern) && ".." !in hub)
    }

    fun matches(state: HubState) = (hub == null || hub == state.profile.hubId) &&
        (origin == null || origin == trustedOrigin(state.publicOrigin ?: state.profile.endpointUrl))

    companion object {
        fun parse(raw: String): MessageLink? = runCatching {
            require(raw.length <= 2048)
            val uri = URI(raw)
            require(uri.rawFragment == null)
            val custom = uri.scheme.equals("botark", ignoreCase = true) && uri.rawAuthority == "c"
            require(uri.rawAuthority != null)
            val path = (if (custom) "/c" else "") + uri.rawPath
            val parts = path.split('/')
            require(parts.size == 5 && parts[1] == "c" && parts[3] == "m")
            val args = mutableMapOf<String,String>()
            uri.rawQuery?.split('&')?.forEach {
                val key = it.substringBefore('=')
                require(key == "hub" || custom && key == "origin")
                require(args.put(key,it.substringAfter('=',"")) == null)
            }
            val origin = if (custom) args["origin"]?.let {
                requireNotNull(trustedOrigin(URLDecoder.decode(it,"UTF-8")))
            } else requireNotNull(trustedOrigin("${uri.scheme}://${uri.rawAuthority}"))
            MessageLink(parts[2],parts[4],args["hub"],origin)
        }.getOrNull()
    }
}

private val temporaryPrefixes = listOf("local_", "tmp_", "outbox_", "opt_", "pending_")
private val unavailableStates = setOf("optimistic", "pending", "queued", "failed", "deleted")

internal fun HubState.permalink(room: String, row: JsonObject): String? = runCatching {
    require(!blocked && grant != null && !mustChangePassword)
    val messageId = row.id("messageId")
    require(temporaryPrefixes.none { messageId.startsWith(it, ignoreCase = true) })
    require(row.string("status")?.lowercase() !in unavailableStates)
    require(row.string("deliveryState")?.lowercase() !in unavailableStates)
    require(row.id("conversationId") == room)
    require(row["fromHubEvent"] == JsonPrimitive(true) || row.getValue("seq").jsonPrimitive.long > 0)
    val origin = requireNotNull(trustedOrigin(publicOrigin))
    val link = MessageLink(room,messageId,profile.hubId,origin)
    "$origin/c/$room/m/${link.message}?hub=${link.hub}"
}.getOrNull()

internal data class ReadingPosition(val anchor: String, val offset: Int)
internal data class ReadingFrame(
    val link: MessageLink,
    val position: ReadingPosition? = null,
    val highlightSelection: MessageTextQuoteSelector? = null
) {
    val destination get() = position?.let { link.copy(message = it.anchor) } ?: link
}

internal data class MessageWindow(val title: String, val rows: List<JsonObject>, val target: Int,
    val before: Boolean, val after: Boolean)

internal fun JsonObject.readWindow(profile: HubProfile, link: MessageLink, previous: MessageWindow?,
    earlier: Boolean): MessageWindow {
    require(this["ok"] == JsonPrimitive(true) && id("hubId") == profile.hubId)
    checkOwner(profile,link.room)
    val page = getValue("messages").jsonArray.map {
        sanitizeMessageRow(it.jsonObject).apply {
            checkOwner(profile,link.room)
            require(stableId(id("messageId")) && getValue("seq").jsonPrimitive.long > 0)
            id("authorId")
            require(string("text") != null)
        }
    }
    val flags = getValue(if (previous == null) "window" else "pagination").jsonObject
    val rows = if (previous == null) page else if (earlier) page + previous.rows else previous.rows + page
    require(rows.distinctBy { it.id("messageId") }.size == rows.size)
    require(rows.zipWithNext().all { (a,b) -> a.field("seq").toLong() < b.field("seq").toLong() })
    val target = rows.indexOfFirst { it.id("messageId") == link.message }
    require(target >= 0 && rows[target].string("status") != "deleted")
    if (previous == null) {
        require(id("targetMessageId") == link.message && this["targetDeleted"] == JsonPrimitive(false))
        require(getValue("targetSeq") == rows[target]["seq"])
    }
    return MessageWindow(previous?.title ?: field("conversationTitle"),rows,target,
        if (previous != null && !earlier) previous.before else flags.getValue("hasBefore").jsonPrimitive.boolean,
        if (previous != null && earlier) previous.after else flags.getValue("hasAfter").jsonPrimitive.boolean)
}

internal const val UNAVAILABLE_MESSAGE = "原消息不可用"
internal data class ReferencePreview(
    val link: MessageLink,
    val text: String,
    val files: List<JsonObject>,
    val conversationKind: String?,
    val selectionStatus: QuoteSelectionStatus? = null,
    val resolvedSelection: MessageTextQuoteSelector? = null
)

internal sealed class ReferenceOutcome {
    data class Resolved(val preview: ReferencePreview) : ReferenceOutcome()
    data class Degraded(
        val link: MessageLink,
        val status: QuoteSelectionStatus?,
        val message: String,
        val canJumpToMessage: Boolean = false
    ) : ReferenceOutcome()
}

internal fun JsonObject.readReference(profile: HubProfile, link: MessageLink, files: List<String>): ReferencePreview {
    require(this["ok"] == JsonPrimitive(true) && id("hubId") == profile.hubId)
    val result = getValue("results").jsonArray.single().jsonObject
    require(result.id("status") == "resolved" && result.id("reasonCode") == "OK")
    val preview = result.getValue("preview").jsonObject
    preview.checkOwner(profile,link.room)
    require(preview.id("hubId") == link.hub && preview.id("messageId") == link.message)
    val attachments = preview.getValue("attachments").jsonArray.map {
        it.jsonObject.apply { require(stableId(id("attachmentId")) && (files.isEmpty() || id("attachmentId") in files) && id("status") == "bound") }
    }
    val refObj = result["ref"] as? JsonObject
    val rawStatus = preview.string("selectionStatus") ?: refObj?.string("selectionStatus")
    val selectionStatus = QuoteSelectionStatus.fromWire(rawStatus)
    val isSelection = rawStatus != null || (refObj != null && isSelectionReferenceObject(refObj))
    val resolvedSelection = if (selectionStatus?.isAuthorizedExcerpt == true) {
        parseQuoteSelectorOrNull(preview["resolvedSelection"])
            ?: parseQuoteSelectorOrNull(refObj?.get("resolvedSelection"))
    } else {
        null
    }
    val effectiveStatus = when {
        !isSelection -> null
        selectionStatus == null -> QuoteSelectionStatus.UNAVAILABLE
        selectionStatus.isAuthorizedExcerpt && resolvedSelection == null -> QuoteSelectionStatus.UNAVAILABLE
        else -> selectionStatus
    }
    val safeText = when {
        !isSelection -> preview.field("textPreview").take(300)
        effectiveStatus?.isAuthorizedExcerpt == true && resolvedSelection != null -> resolvedSelection.exact
        else -> ""
    }
    return ReferencePreview(
        link = link,
        text = safeText,
        files = attachments,
        conversationKind = preview.string("conversationKind"),
        selectionStatus = effectiveStatus,
        resolvedSelection = resolvedSelection
    )
}

internal fun JsonObject.readReferenceOutcome(
    profile: HubProfile,
    link: MessageLink,
    files: List<String>,
    isSelectionRef: Boolean
): ReferenceOutcome {
    require(this["ok"] == JsonPrimitive(true) && id("hubId") == profile.hubId)
    val result = getValue("results").jsonArray.single().jsonObject
    val refObj = result["ref"] as? JsonObject
    val selectionMode = isSelectionRef || (refObj != null && isSelectionReferenceObject(refObj))
    return when (result.id("status")) {
        "resolved" -> {
            val preview = readReference(profile, link, files)
            val status = preview.selectionStatus
            when {
                selectionMode && status == QuoteSelectionStatus.SOURCE_EDITED_UNMATCHED ->
                    ReferenceOutcome.Degraded(
                        link = link,
                        status = QuoteSelectionStatus.SOURCE_EDITED_UNMATCHED,
                        message = QuoteSelectionStatus.SOURCE_EDITED_UNMATCHED.degradedNotice!!,
                        canJumpToMessage = true
                    )
                selectionMode && (status == null || !status.isAuthorizedExcerpt || preview.resolvedSelection == null) -> {
                    val degraded = status?.takeUnless { it.isAuthorizedExcerpt } ?: QuoteSelectionStatus.UNAVAILABLE
                    ReferenceOutcome.Degraded(
                        link = link,
                        status = degraded,
                        message = degraded.degradedNotice ?: UNAVAILABLE_MESSAGE,
                        canJumpToMessage = false
                    )
                }
                else -> ReferenceOutcome.Resolved(preview)
            }
        }
        "deleted" -> {
            val status = if (selectionMode) QuoteSelectionStatus.SOURCE_DELETED else null
            ReferenceOutcome.Degraded(
                link = link,
                status = status,
                message = QuoteSelectionStatus.SOURCE_DELETED.degradedNotice!!,
                canJumpToMessage = false
            )
        }
        "cross_hub" -> ReferenceOutcome.Degraded(
            link = link,
            status = QuoteSelectionStatus.CROSS_HUB,
            message = QuoteSelectionStatus.CROSS_HUB.degradedNotice!!,
            canJumpToMessage = false
        )
        else -> ReferenceOutcome.Degraded(
            link = link,
            status = if (selectionMode) QuoteSelectionStatus.UNAVAILABLE else null,
            message = UNAVAILABLE_MESSAGE,
            canJumpToMessage = false
        )
    }
}
