package com.qybaihe.botark.service

import com.qybaihe.botark.model.SyncedBot
import com.qybaihe.botark.model.SyncedGroup
import com.qybaihe.botark.tr
import java.security.MessageDigest
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*

internal const val BOT_LIST_CAPABILITIES = "bot-user-fields-v1,bot-group-sync-v1"
internal const val HUB_BOT_NAME_MAX_BYTES = 120
internal const val HUB_GROUP_NAME_MAX_BYTES = 80

internal fun validateUtf8Name(
    raw: String,
    maxBytes: Int,
    emptyMessage: String,
    tooLongMessage: String
): String {
    val clean = raw.trim()
    require(clean.isNotEmpty()) { tr(emptyMessage) }
    require(clean.toByteArray(Charsets.UTF_8).size <= maxBytes) { tr(tooLongMessage) }
    return clean
}

/** Matches Rust Hub `VERIFIED_LOCAL_DIRECT_DM_RELAY_PROVIDERS` (`availability.rs`). */
internal val VERIFIED_LOCAL_DIRECT_DM_PROVIDERS = setOf("gemini-web", "grok", "meta-muse")

/** Matches Rust Hub `VERIFIED_LOCAL_ISOLATED_FRESH_SESSION_PROVIDERS` (`availability.rs`). */
internal val VERIFIED_LOCAL_ISOLATED_FRESH_SESSION_PROVIDERS = setOf("gemini-web", "meta-muse")

/** Matches Rust Hub `VERIFIED_LOCAL_MAIN_SESSION_DIRECT_DM_PROVIDERS` (`availability.rs`). */
internal val VERIFIED_LOCAL_MAIN_SESSION_DIRECT_DM_PROVIDERS = setOf("grok")

/** Matches Rust Hub `VERIFIED_LOCAL_AUTO_COLLAB_RELAY_PROVIDERS` (`availability.rs`). */
internal val VERIFIED_LOCAL_AUTO_COLLAB_PROVIDERS = setOf("gemini-web", "meta-muse")

/** Local providers without verified isolated direct DM sessions (fail-closed `catalog_only_manual_bridge`). */
internal val MANUAL_BRIDGE_LOCAL_PROVIDERS = setOf("dot", "codex", "cue", "today", "orca", "ds-bot", "hark", "antigravity")

internal fun requiresMainSessionForDirectDm(providerId: String): Boolean {
    val normalized = providerId.trim().lowercase()
    return normalized in VERIFIED_LOCAL_MAIN_SESSION_DIRECT_DM_PROVIDERS &&
        normalized !in VERIFIED_LOCAL_ISOLATED_FRESH_SESSION_PROVIDERS
}

internal enum class RelaySessionKind(val wire: String) {
    MAIN("main"),
    NAMED("named");

    companion object {
        fun fromWire(raw: String?): RelaySessionKind? =
            entries.firstOrNull { it.wire == raw?.trim()?.lowercase() }
    }
}

internal enum class DirectDmCapability(val wire: String) {
    CLOUD_DIRECT("cloud_direct"),
    PRIVATE_GATEWAY("private_gateway"),
    REMOTE_ISOLATED_RELAY("remote_isolated_relay"),
    CATALOG_ONLY_MANUAL_BRIDGE("catalog_only_manual_bridge");

    val supportsDirectDm: Boolean get() = this != CATALOG_ONLY_MANUAL_BRIDGE

    companion object {
        fun fromWire(raw: String?): DirectDmCapability? =
            entries.firstOrNull { it.wire == raw?.trim()?.lowercase() }
    }
}

internal enum class DirectDmStatus {
    /** Cloud or online authorized local Bot ready for direct DM. */
    READY,
    /** Authorized local Bot whose desktop node is offline; DM can open and queue offline with user opt-in. */
    OFFLINE_QUEUEABLE,
    /** Local main-session Bot (e.g. Grok) without explicit Mac desktop main-session authorization or non-private scope. */
    MAIN_SESSION_AUTH_REQUIRED,
    /** Catalog-only / manual-bridge local Bot (e.g. Dot Calpico); never supports direct DM relay. */
    MANUAL_BRIDGE,
    /** Unconnected, degraded, or revoked Bot. */
    UNAVAILABLE
}

@Serializable internal data class HubBot(
    val route: BotRoute,
    val name: String,
    val accountAlias: String = "",
    val shape: String? = null,
    val color: String? = null,
    val emoji: String? = null,
    val groupId: String? = null,
    /** The computer that runs this Bot. Null for a cloud Bot. */
    val nodeId: String? = null,
    val nodeName: String? = null,
    val available: Boolean = false,
    val statusText: String? = null,
    val directDmCapability: String? = null,
    val directDmState: String? = null,
    val officialWebUrl: String? = null,
    val configVersion: Long? = null,
    val enabled: Boolean = true,
    val visibilityScope: String? = null,
    val directDmSessionKind: String? = null,
    val mainSessionDirectDmAuthorized: Boolean? = null,
    val mainSessionAuthVersion: Long? = null,
    val isolatedFreshSessionSupported: Boolean? = null
) {
    fun isOwnedBy(accountId: String): Boolean = route.account == accountId

    fun isLocalMainSessionBot(): Boolean =
        nodeId != null && requiresMainSessionForDirectDm(route.provider)

    fun isPrivateVisibilityScope(): Boolean =
        visibilityScope?.trim()?.equals("owner_only", ignoreCase = true) == true

    fun isSharedVisibilityScope(): Boolean =
        visibilityScope?.trim()?.takeIf { it.isNotEmpty() } != null && !isPrivateVisibilityScope()

    fun isMainSessionAuthorized(): Boolean =
        isLocalMainSessionBot() &&
            mainSessionDirectDmAuthorized == true &&
            isPrivateVisibilityScope() &&
            directDmState != "main_session_auth_required"

    fun resolvedSessionKind(): RelaySessionKind? =
        RelaySessionKind.fromWire(directDmSessionKind) ?: when {
            isLocalMainSessionBot() -> if (isMainSessionAuthorized()) RelaySessionKind.MAIN else null
            nodeId != null && route.provider.lowercase() in VERIFIED_LOCAL_ISOLATED_FRESH_SESSION_PROVIDERS ->
                RelaySessionKind.NAMED
            else -> null
        }

    fun supportsAutoCollab(): Boolean {
        if (isLocalMainSessionBot()) return false
        if (resolvedDirectDmCapability() == DirectDmCapability.CATALOG_ONLY_MANUAL_BRIDGE) return false
        return nodeId == null || route.provider.lowercase() in VERIFIED_LOCAL_AUTO_COLLAB_PROVIDERS
    }

    fun resolvedDirectDmCapability(): DirectDmCapability =
        DirectDmCapability.fromWire(directDmCapability) ?: if (nodeId != null) {
            if (route.provider.lowercase() in VERIFIED_LOCAL_DIRECT_DM_PROVIDERS) {
                DirectDmCapability.REMOTE_ISOLATED_RELAY
            } else {
                DirectDmCapability.CATALOG_ONLY_MANUAL_BRIDGE
            }
        } else if (route.provider.lowercase() in MANUAL_BRIDGE_LOCAL_PROVIDERS) {
            DirectDmCapability.CATALOG_ONLY_MANUAL_BRIDGE
        } else {
            DirectDmCapability.CLOUD_DIRECT
        }

    fun directDmStatus(): DirectDmStatus {
        val cap = resolvedDirectDmCapability()
        if (cap == DirectDmCapability.CATALOG_ONLY_MANUAL_BRIDGE || directDmState == "catalog_only_manual_bridge") {
            return DirectDmStatus.MANUAL_BRIDGE
        }
        if (directDmState == "main_session_auth_required") {
            return DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED
        }
        if (isLocalMainSessionBot() && (mainSessionDirectDmAuthorized != true || !isPrivateVisibilityScope())) {
            return DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED
        }
        if (available) return DirectDmStatus.READY
        if (cap == DirectDmCapability.REMOTE_ISOLATED_RELAY &&
            (directDmState == "waiting_local_node" || (directDmState == null && nodeId != null))
        ) {
            return DirectDmStatus.OFFLINE_QUEUEABLE
        }
        return DirectDmStatus.UNAVAILABLE
    }

    fun canOpenDirectDm(): Boolean =
        directDmStatus() in setOf(DirectDmStatus.READY, DirectDmStatus.OFFLINE_QUEUEABLE)
}

/** The private chat with one Bot. Message text is not kept here: previews expire after a day. */
@Serializable internal data class HubChat(val room: String, val pinned: Boolean = false)

@Serializable internal data class HubBotList(
    val bots: List<HubBot>,
    /** In display order. Empty when the Hub has no groups or is too old for them. */
    val groups: List<SyncedGroup>,
    /** By [BotRoute.key]. */
    val chats: Map<String, HubChat>,
    val readAt: Long
) {
    /** Keeps own Bots and any other member's Bot that still has an authorized private chat. */
    fun pruneChats(profile: HubProfile, nextChats: Map<String, HubChat>): HubBotList {
        val keptBots = bots.filter { it.route.account == profile.accountId || it.route.key in nextChats }
        val known = keptBots.mapTo(mutableSetOf()) { it.route.key }
        return copy(bots = keptBots, chats = nextChats.filterKeys { it in known })
    }

    /** Atomically records a canonical DM conversation opened via `POST /conversations/direct`. */
    fun upsertDirectChat(
        route: BotRoute,
        conversationId: String,
        pinned: Boolean = false,
        directDmCapability: String? = null
    ): HubBotList {
        val normalizedCap = DirectDmCapability.fromWire(directDmCapability)?.wire
        val updatedBots = if (normalizedCap == null) bots else bots.map { bot ->
            if (bot.route == route) bot.copy(directDmCapability = normalizedCap) else bot
        }
        if (updatedBots.none { it.route.key == route.key }) return copy(bots = updatedBots)
        return copy(
            bots = updatedBots,
            chats = chats + (route.key to HubChat(conversationId, pinned))
        )
    }

    /** Exact overwrite of a Bot's canonical DM pin state from server-confirmed truth (no sticky OR). */
    fun withChatPinned(
        route: BotRoute,
        conversationId: String,
        pinned: Boolean,
        directDmCapability: String? = null
    ): HubBotList = upsertDirectChat(
        route = route,
        conversationId = conversationId,
        pinned = pinned,
        directDmCapability = directDmCapability
    )

    fun withBotUpdated(
        route: BotRoute,
        name: String? = null,
        groupId: String? = null,
        updateGroup: Boolean = false,
        configVersion: Long? = null
    ): HubBotList = copy(
        bots = bots.map { bot ->
            if (bot.route != route) bot else bot.copy(
                name = name ?: bot.name,
                groupId = if (updateGroup) groupId else bot.groupId,
                configVersion = configVersion ?: bot.configVersion
            )
        }
    )

    fun withGroupUpserted(group: SyncedGroup): HubBotList {
        val next = if (groups.any { it.id == group.id }) {
            groups.map { if (it.id == group.id) group else it }
        } else {
            groups + group
        }
        return copy(groups = next)
    }

    fun withGroupDeleted(
        groupId: String,
        movedToGroupId: String?,
        movedRouteKeys: Set<String>,
        movedConfigVersion: Long? = null
    ): HubBotList = copy(
        groups = groups.filterNot { it.id == groupId },
        bots = bots.map { bot ->
            val affected = bot.groupId == groupId || bot.route.wireKey in movedRouteKeys
            if (!affected) bot else bot.copy(
                groupId = movedToGroupId,
                configVersion = movedConfigVersion ?: bot.configVersion
            )
        }
    )

    fun withGroupsReordered(reordered: List<SyncedGroup>): HubBotList =
        copy(groups = reordered.distinctBy { it.id })

    fun withMainSessionRevoked(
        route: BotRoute,
        authVersion: Long? = null,
        configVersion: Long? = null
    ): HubBotList = copy(
        bots = bots.map { bot ->
            if (bot.route != route) bot else {
                val nextAuthVersion = when {
                    authVersion != null -> maxOf(authVersion, bot.mainSessionAuthVersion ?: 0L)
                    else -> (bot.mainSessionAuthVersion ?: 0L) + 1L
                }
                bot.copy(
                    available = false,
                    directDmState = "main_session_auth_required",
                    directDmSessionKind = null,
                    mainSessionDirectDmAuthorized = false,
                    mainSessionAuthVersion = nextAuthVersion,
                    configVersion = configVersion ?: bot.configVersion
                )
            }
        }
    )

    /**
     * Monotonic authorization-version reconciliation (`RHEA-919` risk #1 / `RHEA-945`).
     * Prevents stale directory polls or offline reconnect snapshots with an older
     * `mainSessionAuthVersion` from resurrecting a revoked main-session authorization.
     */
    fun reconcileMainSessionAuthVersions(
        revokedFloors: Map<String, Long>,
        previousBots: List<HubBot> = emptyList()
    ): Pair<HubBotList, Map<String, Long>> {
        if (revokedFloors.isEmpty() && previousBots.none { it.isLocalMainSessionBot() && it.mainSessionDirectDmAuthorized == false }) {
            return this to revokedFloors
        }
        val prevByKey = previousBots.associateBy { it.route.key }
        val nextFloors = revokedFloors.toMutableMap()
        val reconciled = bots.map { bot ->
            if (!bot.isLocalMainSessionBot()) return@map bot
            val key = bot.route.key
            val incomingVersion = bot.mainSessionAuthVersion ?: 0L
            val prev = prevByKey[key]
            val prevRevokedFloor = if (prev != null && prev.mainSessionDirectDmAuthorized == false && (prev.mainSessionAuthVersion ?: 0L) > 0L) {
                prev.mainSessionAuthVersion!!
            } else {
                null
            }
            val effectiveFloor = listOfNotNull(revokedFloors[key], prevRevokedFloor).maxOrNull()
            if (effectiveFloor == null) {
                bot
            } else if (bot.mainSessionDirectDmAuthorized == true && bot.isPrivateVisibilityScope()) {
                if (incomingVersion > effectiveFloor) {
                    // Server confirmed a strictly newer authorization version from Mac desktop.
                    nextFloors.remove(key)
                    bot
                } else {
                    // Stale snapshot: refuse to resurrect revoked main-session authorization.
                    nextFloors[key] = effectiveFloor
                    bot.copy(
                        available = false,
                        directDmState = "main_session_auth_required",
                        directDmSessionKind = null,
                        mainSessionDirectDmAuthorized = false,
                        mainSessionAuthVersion = effectiveFloor
                    )
                }
            } else {
                val mergedFloor = maxOf(effectiveFloor, incomingVersion)
                nextFloors[key] = mergedFloor
                bot.copy(
                    available = false,
                    directDmState = "main_session_auth_required",
                    directDmSessionKind = null,
                    mainSessionDirectDmAuthorized = false,
                    mainSessionAuthVersion = mergedFloor
                )
            }
        }
        return copy(bots = reconciled) to nextFloors
    }
}

/** Extracts routes explicitly marked `enabled == false` in a Hub directory payload (`RHEA-955` N2). */
internal fun readDisabledBotRoutes(profile: HubProfile, bots: JsonObject): Set<BotRoute> {
    val items = bots.getValue("bots").jsonArray
    require(items.size <= 2000)
    return items.mapNotNullTo(mutableSetOf()) { entry ->
        val row = entry.jsonObject
        val item = row["bot"] as? JsonObject ?: row
        val route = item.getValue("route").jsonObject.botRoute()
        require(route.hub == profile.hubId)
        if ((item["enabled"] as? JsonPrimitive)?.booleanOrNull == false) route else null
    }
}

/** Accepts both `{routeKey, bot, availability}` entries and the older flat list. */
internal fun readBotList(
    profile: HubProfile, bots: JsonObject, groups: JsonObject?, previews: JsonArray, now: Long
): HubBotList {
    val chats = readChats(profile, previews)
    val items = bots.getValue("bots").jsonArray
    require(items.size <= 2000)
    val read = items.mapNotNull { entry ->
        val row = entry.jsonObject
        val item = row["bot"] as? JsonObject ?: row
        val route = item.getValue("route").jsonObject.botRoute()
        require(route.hub == profile.hubId)
        if ((item["enabled"] as? JsonPrimitive)?.booleanOrNull == false) return@mapNotNull null
        val own = route.account == profile.accountId
        // Another member's Bot belongs on this list only once there is a chat with it.
        if (!own && route.key !in chats) return@mapNotNull null
        val avatar = item["avatar"] as? JsonObject
        val status = row["availability"] as? JsonObject
        val mark = avatar?.string("value")?.take(64)
        val locality = item.string("locality")
        val isLocal = locality == "desktop_local_node"
        val visibilityScope = item.string("visibilityScope")?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        val parsedMainAuth = (status?.get("mainSessionDirectDmAuthorized") as? JsonPrimitive)?.booleanOrNull
            ?: (item["mainSessionDirectDmAuthorized"] as? JsonPrimitive)?.booleanOrNull
        val parsedMainAuthVersion = (
            (status?.get("mainSessionAuthVersion") as? JsonPrimitive)?.longOrNull
                ?: (item["mainSessionAuthVersion"] as? JsonPrimitive)?.longOrNull
            )?.takeIf { it >= 0L }
        val parsedIsolatedFresh = (status?.get("isolatedFreshSessionSupported") as? JsonPrimitive)?.booleanOrNull
            ?: (item["isolatedFreshSessionSupported"] as? JsonPrimitive)?.booleanOrNull
        val parsedSessionKind = RelaySessionKind.fromWire(status?.string("directDmSessionKind"))?.wire
        val requiresMain = isLocal && requiresMainSessionForDirectDm(route.provider)
        val privateScopeConfirmed = visibilityScope == "owner_only"
        val rawDirectDmState = status?.string("directDmState")?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        val mainAuthRequired = rawDirectDmState == "main_session_auth_required" ||
            (requiresMain && (parsedMainAuth != true || !privateScopeConfirmed))
        val fallbackExecCap = DirectDmCapability.fromWire(status?.string("executionCapability"))
        val resolvedCapability = DirectDmCapability.fromWire(status?.string("directDmExecutionCapability"))
            ?: DirectDmCapability.fromWire(item.string("directDmCapability"))
            ?: when {
                status?.string("state") == "catalog_only_manual_bridge" ->
                    DirectDmCapability.CATALOG_ONLY_MANUAL_BRIDGE
                fallbackExecCap != null &&
                    (status?.get("directDmAvailable") as? JsonPrimitive)?.booleanOrNull != true ->
                    fallbackExecCap
                isLocal -> if (route.provider.lowercase() in VERIFIED_LOCAL_DIRECT_DM_PROVIDERS) {
                    DirectDmCapability.REMOTE_ISOLATED_RELAY
                } else {
                    DirectDmCapability.CATALOG_ONLY_MANUAL_BRIDGE
                }
                locality == "hub_private_gateway" || status?.string("effectiveLocality") == "hub_private_gateway" ->
                    DirectDmCapability.PRIVATE_GATEWAY
                else -> DirectDmCapability.CLOUD_DIRECT
            }
        val resolvedAvailable = if (resolvedCapability == DirectDmCapability.CATALOG_ONLY_MANUAL_BRIDGE || mainAuthRequired) {
            false
        } else if (status != null) {
            (status["directDmAvailable"] as? JsonPrimitive)?.booleanOrNull
                ?: ((status["isAvailable"] as? JsonPrimitive)?.booleanOrNull == true)
        } else {
            item.string("onlineStatus") == "online"
        }
        val resolvedDirectDmState = when {
            mainAuthRequired -> "main_session_auth_required"
            rawDirectDmState != null -> rawDirectDmState
            resolvedCapability == DirectDmCapability.CATALOG_ONLY_MANUAL_BRIDGE -> "catalog_only_manual_bridge"
            status?.string("state")?.trim()?.isNotEmpty() == true -> status.string("state")!!.trim().lowercase()
            isLocal && resolvedAvailable -> "local_online"
            isLocal -> "waiting_local_node"
            resolvedAvailable -> "cloud_ready"
            else -> "unconnected"
        }
        val effectiveMainAuth = when {
            mainAuthRequired -> false
            else -> parsedMainAuth
        }
        val effectiveSessionKind = when {
            mainAuthRequired -> null
            parsedSessionKind != null -> parsedSessionKind
            requiresMain && effectiveMainAuth == true -> RelaySessionKind.MAIN.wire
            isLocal && route.provider.lowercase() in VERIFIED_LOCAL_ISOLATED_FRESH_SESSION_PROVIDERS ->
                RelaySessionKind.NAMED.wire
            else -> null
        }
        HubBot(
            route = route,
            name = item.string("displayName")?.trim()?.take(200)?.ifBlank { null } ?: route.bot,
            accountAlias = item.string("accountAlias").orEmpty().take(200),
            shape = mark.takeIf { avatar?.string("kind") == "preset" },
            color = avatar?.string("color")?.take(32),
            emoji = mark.takeIf { avatar?.string("kind") == "emoji" },
            groupId = item.string("groupId").takeIf { own },
            nodeId = item.string("executionNodeId").takeIf { isLocal },
            nodeName = item.string("nodeDisplayName")?.take(200),
            available = resolvedAvailable,
            statusText = status?.string("compactLabel")?.take(200),
            directDmCapability = resolvedCapability.wire,
            directDmState = resolvedDirectDmState,
            officialWebUrl = status?.string("officialWebUrl")?.trim()?.take(256)?.takeIf { it.isNotEmpty() },
            configVersion = (item["configVersion"] as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0L },
            enabled = true,
            visibilityScope = visibilityScope,
            directDmSessionKind = effectiveSessionKind,
            mainSessionDirectDmAuthorized = effectiveMainAuth,
            mainSessionAuthVersion = parsedMainAuthVersion,
            isolatedFreshSessionSupported = parsedIsolatedFresh
        )
    }.distinctBy { it.route.key }
    val known = read.map { it.route.key }.toSet()
    val rawGroups = groups?.getValue("groups")?.jsonArray.orEmpty()
    require(rawGroups.size <= 1000)
    val sections = rawGroups.map { entry ->
        val group = entry.jsonObject
        require(group.id("accountId") == profile.accountId)
        SyncedGroup(
            id = group.id("groupId"),
            name = group.id("name").take(200),
            configVersion = (group["configVersion"] as? JsonPrimitive)?.longOrNull?.takeIf { it >= 0L },
            sortOrder = (group["sortOrder"] as? JsonPrimitive)?.intOrNull
        )
    }
    return HubBotList(read, sections.distinctBy { it.id }, chats.filterKeys { it in known }, now)
}

internal fun JsonObject.botRoute() = BotRoute(id("hubId"), id("providerId"), id("accountId"), id("botId"))

/** When a Bot has several private chats, a pinned one wins, then the most recent. */
internal fun readChats(profile: HubProfile, previews: JsonArray): Map<String, HubChat> = previews
    .map { it.jsonObject }
    .filter { it.ordinaryPreview() && it.string("kind") == "dm" && it["primaryBotRoute"] is JsonObject }
    .sortedWith(compareBy({ it.isPinned() }, { it.activityAt() }))
    .mapNotNull { preview ->
        val route = preview.getValue("primaryBotRoute").jsonObject.botRoute()
        if (route.hub != profile.hubId) null
        else route.key to HubChat(preview.id("conversationId"), preview.isPinned())
    }.toMap()

private fun JsonObject.isPinned() = (get("pinned") as? JsonPrimitive)?.booleanOrNull == true
internal fun JsonObject.activityAt() = (get("lastActivityAtMs") as? JsonPrimitive)?.longOrNull ?: 0L

/** The Bot ID a desktop registers on the Hub. Must match `localRoutes` in localNodeAccess.ts. */
internal fun desktopBotId(nodeId: String, accountId: String, botId: String): String {
    val parts = buildJsonArray { add(nodeId); add(accountId); add(botId) }.toString()
    val hash = MessageDigest.getInstance("SHA-256").digest(parts.toByteArray())
    return "desktop-" + hash.take(16).joinToString("") { "%02x".format(it) }
}

/** One row on the home screen: on the Hub, on this phone's desktop snapshot, or both. */
internal data class HomeBot(
    val hub: HubBot?,
    val local: SyncedBot?,
    val chat: HubChat? = null,
    val canonicalDirectDmRoom: String? = null
) {
    val key get() = hub?.route?.key ?: "local:${local!!.id}"
    val provider get() = hub?.route?.provider ?: local!!.platformId.wireId

    /**
     * Preferred existing Hub DM room ID for this Bot: prefers the authoritative canonical DM room
     * (verified present in the current room list by [hubHome]), falling back to [chat].
     */
    val preferredHubRoomId: String? get() = canonicalDirectDmRoom ?: chat?.room

    /**
     * Authorized local main-session Bots (e.g. Grok) enter via idempotent `POST /conversations/direct`
     * when the authoritative canonical DM ID is not yet confirmed AND the client can write online.
     * - Once `canonicalDirectDmRoom` is known and still present in the room list, open it directly
     *   without repeating `/conversations/direct` (even if `chat.room` points to another pinned legacy DM).
     * - Offline or read-only (`!canWriteHub`) devices degrade to opening an existing DM room in
     *   read-only mode instead of failing on `/conversations/direct` (`RHEA-948` R4).
     */
    fun needsCanonicalDirectDmUpgrade(
        canWriteHub: Boolean = true,
        hubOffline: Boolean = false
    ): Boolean =
        hub?.isLocalMainSessionBot() == true &&
            hub.isMainSessionAuthorized() &&
            canonicalDirectDmRoom == null &&
            (chat == null || (canWriteHub && !hubOffline))
}

internal data class HomeGroup(val id: String, val name: String?, val bots: List<HomeBot>)

internal data class HubHome(
    val pinned: List<HomeBot>, val groups: List<HomeGroup>,
    /** Known to the paired desktop but not to the Hub. */
    val desktopOnly: List<HomeBot>,
    /** Added on this phone only. */
    val phoneOnly: List<HomeBot>
) {
    val all get() = pinned + groups.flatMap { it.bots } + desktopOnly + phoneOnly
}

internal val SyncedBot.isPhoneOnly get() = isStandaloneWeb || id.startsWith("bot_and_")

/** Resolves current Bot DM chats, preferring live previews when present (they refresh more often than Bots). */
internal fun hubChats(hub: HubState): Map<String, HubChat> =
    if (hub.previews.isEmpty()) hub.botList?.chats.orEmpty()
    else readChats(hub.profile, hub.previews)

/**
 * Names, groups and pins come from the Hub. A desktop Bot joins its Hub row only when the ID it would
 * have registered matches exactly one row; names are never compared. Null until the list was read once.
 */
internal fun hubHome(hub: HubState, local: List<SyncedBot>): HubHome? {
    val list = hub.botList ?: return null
    val chats = hubChats(hub)
    val (phone, desktop) = local.partition { it.isPhoneOnly }
    val nodes = list.bots.filter { it.route.account == hub.profile.accountId }.mapNotNull { it.nodeId }.distinct()
    val byRoute = list.bots.associateBy { it.route }
    val matched = desktop.mapNotNull { bot ->
        nodes.mapNotNull { node ->
            byRoute[BotRoute(hub.profile.hubId, bot.platformId.wireId, hub.profile.accountId,
                desktopBotId(node, bot.activeAccountId, bot.id))]
        }.singleOrNull()?.let { it.route.key to bot }
    }.toMap()
    val knownRoomIds: Set<String> = if (hub.previews.isEmpty()) {
        chats.values.mapTo(mutableSetOf()) { it.room }
    } else {
        hub.previews.mapNotNullTo(mutableSetOf()) { entry ->
            val obj = entry.jsonObject
            if (obj.ordinaryPreview()) obj.string("conversationId")?.takeIf { it.isNotBlank() } else null
        }
    }
    val rows = list.bots.map {
        val canonicalRoom = hub.canonicalDirectDmRooms[it.route.key]?.takeIf { roomId -> roomId in knownRoomIds }
        HomeBot(it, matched[it.route.key], chats[it.route.key], canonicalRoom)
    }
    val (pinned, rest) = rows.partition { it.chat?.pinned == true }
    val known = list.groups.map { it.id }.toSet()
    val first = list.groups.firstOrNull()?.id
    val byGroup = rest.groupBy { row -> row.hub!!.groupId?.takeIf { it in known } ?: first }
    val groups = if (first == null) listOf(HomeGroup("all", null, rest))
        else list.groups.map { HomeGroup(it.id, it.name, byGroup[it.id].orEmpty()) }
    val used = matched.values.map { it.id }.toSet()
    return HubHome(
        pinned, groups.filter { it.bots.isNotEmpty() },
        desktop.filter { it.id !in used }.sortedByDescending { it.pinned == true }.map { HomeBot(null, it) },
        phone.sortedByDescending { it.pinned == true }.map { HomeBot(null, it) }
    )
}

internal enum class HomeTarget { LOCAL, HUB, OPEN_DM, MAIN_SESSION_AUTH_REQUIRED, MANUAL_BRIDGE, ASK, NONE }

/** Keeps the desktop chat, with everything it can do, whenever it can still send. */
internal fun HomeBot.target(
    canSend: Boolean,
    canWriteHub: Boolean = true,
    hubOffline: Boolean = false
): HomeTarget = when {
    local != null && canSend -> HomeTarget.LOCAL
    // Catalog-only / manual-bridge Bots (e.g. Dot) may carry a canonical DM solely for Hub pin sync;
    // never route them to Hub direct chat or offer Hub DM in the offline-desktop prompt.
    hub?.directDmStatus() == DirectDmStatus.MANUAL_BRIDGE ->
        if (local != null) HomeTarget.LOCAL else HomeTarget.MANUAL_BRIDGE
    // Unauthorized local main-session Bots (e.g. Grok before Mac opt-in or after revocation)
    // must surface honest Mac-authorization guidance instead of silently opening/sending a Hub DM.
    hub?.directDmStatus() == DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED ->
        if (local != null) HomeTarget.LOCAL else HomeTarget.MAIN_SESSION_AUTH_REQUIRED
    local != null && (preferredHubRoomId != null || (canWriteHub && !hubOffline && hub?.canOpenDirectDm() == true)) ->
        HomeTarget.ASK
    local != null -> HomeTarget.LOCAL
    needsCanonicalDirectDmUpgrade(canWriteHub = canWriteHub, hubOffline = hubOffline) -> HomeTarget.OPEN_DM
    preferredHubRoomId != null -> HomeTarget.HUB
    hub != null -> when (hub.directDmStatus()) {
        DirectDmStatus.READY, DirectDmStatus.OFFLINE_QUEUEABLE -> HomeTarget.OPEN_DM
        DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED -> HomeTarget.MAIN_SESSION_AUTH_REQUIRED
        DirectDmStatus.MANUAL_BRIDGE -> HomeTarget.MANUAL_BRIDGE
        DirectDmStatus.UNAVAILABLE -> HomeTarget.NONE
    }
    else -> HomeTarget.NONE
}

/**
 * Unified deduplicated Bot overview counts aligned with Web/Mac PR #102/#106 (`mergeWorkspaceBots`):
 * - Deduplicates by `BotRoute.key` using deterministic `desktopBotId` matching (never by display name)
 * - Excludes disabled Hub bots and cross-account / unauthorized peer bots
 */
internal data class UnifiedBotOverview(
    val totalBots: Int,
    val availableBots: Int,
    val ownHubBots: Int,
    val localOnlyBots: Int,
    val groupCount: Int,
    val hasHubLoaded: Boolean
)

internal fun computeUnifiedBotOverview(
    hub: HubState?,
    local: List<SyncedBot>,
    isLocalAvailable: (SyncedBot) -> Boolean = { false }
): UnifiedBotOverview {
    val dedupLocal = local.distinctBy { it.id }
    val list = hub?.botList
    if (hub == null || list == null) {
        val available = dedupLocal.count(isLocalAvailable)
        return UnifiedBotOverview(
            totalBots = dedupLocal.size,
            availableBots = available,
            ownHubBots = 0,
            localOnlyBots = dedupLocal.size,
            groupCount = 0,
            hasHubLoaded = false
        )
    }
    val ownHub = list.bots
        .filter { it.enabled && it.route.hub == hub.profile.hubId && it.route.account == hub.profile.accountId }
        .distinctBy { it.route.key }
    val (phone, desktop) = dedupLocal.partition { it.isPhoneOnly }
    val nodes = ownHub.mapNotNull { it.nodeId }.distinct()
    val byRoute = ownHub.associateBy { it.route }
    val matchedLocalIds = mutableSetOf<String>()
    for (bot in desktop) {
        val match = nodes.mapNotNull { node ->
            byRoute[BotRoute(hub.profile.hubId, bot.platformId.wireId, hub.profile.accountId,
                desktopBotId(node, bot.activeAccountId, bot.id))]
        }.singleOrNull()
        if (match != null) matchedLocalIds += bot.id
    }
    val localOnly = desktop.filter { it.id !in matchedLocalIds } + phone
    val availableOwnHub = ownHub.count { it.available }
    val availableLocalOnly = localOnly.count(isLocalAvailable)
    return UnifiedBotOverview(
        totalBots = ownHub.size + localOnly.size,
        availableBots = availableOwnHub + availableLocalOnly,
        ownHubBots = ownHub.size,
        localOnlyBots = localOnly.size,
        groupCount = list.groups.size,
        hasHubLoaded = true
    )
}

internal fun canEditHubBot(state: HubState?, bot: HubBot): Boolean =
    canManageHubGroups(state) && bot.route.account == state!!.profile.accountId && bot.route.hub == state.profile.hubId

/**
 * Android revoke-only guard (`RHEA-919` / `RHEA-945`):
 * Android may ONLY revoke an already-authorized own-account local main-session Bot;
 * it NEVER exposes any enable/grant entry.
 */
internal fun canRevokeMainSessionAuth(state: HubState?, bot: HubBot): Boolean =
    canEditHubBot(state, bot) && bot.isLocalMainSessionBot() && bot.isMainSessionAuthorized()

internal fun canPinHubBot(state: HubState?, bot: HubBot): Boolean =
    canManageHubGroups(state) &&
        bot.route.hub == state!!.profile.hubId &&
        (bot.route.account == state.profile.accountId || bot.route.key in hubChats(state))

internal fun canManageHubGroups(state: HubState?): Boolean =
    state != null &&
        state.grant != null &&
        !state.blocked &&
        !state.mustChangePassword &&
        state.grant.syncWrite != false

internal fun shouldKeepWriteSheetOpen(state: HubState?, activeProfileKey: String?): Boolean =
    activeProfileKey != null &&
        state != null &&
        state.profile.key == activeProfileKey &&
        state.grant != null &&
        !state.blocked &&
        !state.mustChangePassword &&
        state.grant.syncWrite != false
