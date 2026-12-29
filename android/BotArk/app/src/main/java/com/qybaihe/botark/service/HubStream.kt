package com.qybaihe.botark.service

import kotlinx.serialization.json.*
import okhttp3.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

internal enum class StreamSignal {
    READY, PONG, EVENT, RELAY_PROGRESS, CONFIG_CHANGED, DISCONNECTED, DEVICE_REVOKED, USER_DISABLED, MEMBERSHIP_REVOKED
}

// Lifecycle owner closes this handle on room change, background or account switch.
// Only a committed snapshot cursor is resumable: replay batches can share a final cursor.
internal class HubStream(
    private val profile: HubProfile,
    private val device: String,
    private val room: String?,
    private val notify: (StreamSignal) -> Unit,
    private val onRelayJobUpdate: (RelayJobSnapshot) -> Unit
) : WebSocketListener(), AutoCloseable {
    constructor(
        profile: HubProfile,
        device: String,
        room: String?,
        notify: (StreamSignal) -> Unit
    ) : this(profile, device, room, notify, {})
    private val ended = AtomicBoolean()
    // A connection-local replay window. After reconnect the durable run ledger
    // remains authoritative and a fresh snapshot precedes the subscription.
    private val collaborationEvents = linkedSetOf<Pair<String,String>>()
    private var socket: WebSocket? = null

    fun start(http: OkHttpClient, ticket: String, cursor: String?): HubStream {
        val url = profile.endpointUrl.toHttpUrl().newBuilder().addPathSegments("api/hub/v1/ws")
        if (room != null) {
            url.addQueryParameter("conversationId", room)
            if (!cursor.isNullOrBlank()) url.addQueryParameter("afterCursor", cursor)
        }
        val request = Request.Builder().url(url.build()).header("X-Hub-Ws-Ticket", ticket).build()
        socket = http.newBuilder().pingInterval(15, TimeUnit.SECONDS).readTimeout(0, TimeUnit.SECONDS)
            .build().newWebSocket(request, this)
        return this
    }

    override fun close() {
        if (ended.compareAndSet(false, true)) socket?.cancel()
    }

    private fun end(ws: WebSocket, signal: StreamSignal) {
        if (ended.compareAndSet(false, true)) {
            ws.cancel()
            notify(signal)
        }
    }

    override fun onMessage(webSocket: WebSocket, text: String) {
        if (ended.get()) return
        val signal = runCatching {
            require(text.length <= 4 * 1024 * 1024)
            val frame = Json.parseToJsonElement(text).jsonObject
            if ("hubId" in frame) require(frame["hubId"] == JsonPrimitive(profile.hubId))
            when (frame.field("type")) {
                "ws.ready" -> {
                    require(frame.field("hubId") == profile.hubId && frame.field("accountId") == profile.accountId &&
                        frame.field("deviceId") == device && frame.field("protocolVersion") == PROTOCOL)
                    webSocket.send("""{"type":"ping"}""")
                    StreamSignal.READY
                }
                "pong" -> StreamSignal.PONG
                "event" -> {
                    require(frame["hubId"] == JsonPrimitive(profile.hubId))
                    if ("accountId" in frame && frame["accountId"] != JsonPrimitive(profile.accountId)) return
                    val id = frame["conversationId"] as? JsonPrimitive ?: return
                    if (!id.isString || id.content.isBlank()) return
                    val event = frame["event"] as? JsonObject ?: return
                    if (event["conversationId"] != id) return
                    // Rust ProjectedHubEvent serializes event_type as "type".
                    if ("type" in event && "eventType" in event && event["type"] != event["eventType"]) return
                    val type = (event["type"] ?: event["eventType"]) as? JsonPrimitive ?: return
                    when (type.content) {
                        // Only invalidate the authenticated list. Never consume a projected payload.
                        "bot.updated", "bot.revoked", "conversation.updated", "config.changed" -> StreamSignal.CONFIG_CHANGED
                        "collab_run.updated", "collab_thread.updated" -> {
                            event.string("eventId")?.takeIf { it.isNotBlank() }?.let {
                                if (!collaborationEvents.add(id.content to it)) return
                                if (collaborationEvents.size > 512) collaborationEvents.remove(collaborationEvents.first())
                            }
                            StreamSignal.EVENT
                        }
                        "group_relay.job_updated" -> {
                            if (id.content != room || room == "__hub__") return
                            val payload = event["payload"] as? JsonObject ?: return
                            val snapshot = parseRelayJobSnapshot(id.content, payload) ?: return
                            onRelayJobUpdate(snapshot)
                            if (snapshot.transient && snapshot.isActive) StreamSignal.RELAY_PROGRESS else StreamSignal.EVENT
                        }
                        "message.created", "message.edited", "message.deleted", "attachment.attached",
                        "conversation.created", "participant.added", "participant.updated", "participant.removed",
                        "cursor.acked", "delegation.created", "delegation.revoked", "node.status_updated",
                        "account.collaboration_updated", "device.registered", "device.revoked" ->
                            if (id.content == room && room != "__hub__") StreamSignal.EVENT else return
                        else -> return
                    }
                }
                "session.revoked" -> {
                    val terminate = frame["terminateStreams"]?.jsonPrimitive?.booleanOrNull
                    require(terminate != false)
                    when (frame.field("reason").trim().lowercase()) {
                        "user_disabled", "account_disabled" -> StreamSignal.USER_DISABLED
                        "device_revoked", "force_logout" -> StreamSignal.DEVICE_REVOKED
                        "membership_revoked" -> StreamSignal.MEMBERSHIP_REVOKED
                        else -> StreamSignal.DISCONNECTED
                    }
                }
                "error" -> when (frame["code"]?.jsonPrimitive?.content?.trim()?.uppercase()) {
                    "FORBIDDEN", "MEMBERSHIP_REVOKED" -> StreamSignal.MEMBERSHIP_REVOKED
                    "USER_DISABLED", "ACCOUNT_DISABLED" -> StreamSignal.USER_DISABLED
                    "DEVICE_REVOKED", "FORCE_LOGOUT" -> StreamSignal.DEVICE_REVOKED
                    else -> StreamSignal.DISCONNECTED
                }
                else -> return
            }
        }.getOrDefault(StreamSignal.DISCONNECTED)
        when (signal) {
            StreamSignal.READY, StreamSignal.EVENT, StreamSignal.RELAY_PROGRESS, StreamSignal.CONFIG_CHANGED, StreamSignal.PONG -> notify(signal)
            else -> end(webSocket, signal)
        }
    }

    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        val normalizedReason = reason.trim().lowercase()
        end(webSocket, when (code) {
            4401 -> when (normalizedReason) {
                "user_disabled", "account_disabled" -> StreamSignal.USER_DISABLED
                "device_revoked", "force_logout" -> StreamSignal.DEVICE_REVOKED
                else -> StreamSignal.DISCONNECTED
            }
            4403 -> StreamSignal.MEMBERSHIP_REVOKED
            else -> StreamSignal.DISCONNECTED
        })
    }

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
        end(webSocket, StreamSignal.DISCONNECTED)
}
