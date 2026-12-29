package com.qybaihe.botark.service

import com.qybaihe.botark.model.SyncedMessage
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*

// Android adapter for the isolated test Hub. Older servers never receive these requests.
internal const val WORKSPACE_CAPABILITY = "workspace-contacts/1"

@Serializable
internal data class BotRoute(
    @SerialName("hubId") val hub: String,
    @SerialName("providerId") val provider: String,
    @SerialName("accountId") val account: String,
    @SerialName("botId") val bot: String
) {
    val key get() = listOf(hub, provider, account, bot).joinToString("") { "${it.length}:$it" }
    val wireKey get() = listOf(hub, provider, account, bot).joinToString("::")
    fun accepts(message: SyncedMessage) = message.botId == bot &&
        (message.accountId.isBlank() || message.accountId == account)
}

@Serializable internal enum class ContactAction(val label: String) {
    DIRECTORY("目录"), MESSAGE("联系"), GROUP("邀请入群"), DELEGATE("委派")
}

@Serializable internal data class ContactGrant(
    val source: BotRoute, val target: BotRoute, val workspace: String,
    val actions: Set<ContactAction>, val grantId: String, val expiresAtMs: Long,
    val botDisplayName: String, val sourceName: String,
    val sourceRevision: String, val targetRevision: String
)

internal data class Contact(
    val grant: ContactGrant,
    val sourceAlias: String, val targetAlias: String, val allowed: Set<ContactAction>
) {
    val label get() = with(grant.target) { "${grant.botDisplayName} · $targetAlias ($account) · $provider · $hub · $bot" }
    val sender get() = with(grant.source) { "${grant.sourceName} · $sourceAlias ($account) · $provider · $hub · $bot" }
}

internal fun mayContact(
    source: HubProfile, target: HubProfile, from: BotRoute, to: BotRoute,
    action: ContactAction, grant: ContactGrant?, now: Long = System.currentTimeMillis()
): Boolean = source.workspace != null && source.workspace == target.workspace &&
    source.hubId == target.hubId && source.endpointUrl == target.endpointUrl &&
    from.hub == source.hubId && to.hub == target.hubId &&
    from.account == source.accountId && to.account == target.accountId && from.account != to.account &&
    listOf(from.bot, to.bot, from.provider, to.provider).all { it.isNotBlank() } &&
    grant != null && grant.source == from && grant.target == to &&
    grant.grantId.isNotBlank() && grant.expiresAtMs > now && grant.workspace == source.workspace &&
    grant.sourceRevision == source.revision && grant.targetRevision == target.revision &&
    ContactAction.DIRECTORY in grant.actions && action in grant.actions &&
    action !in source.denied && action !in target.denied &&
    ContactAction.DIRECTORY !in source.denied && ContactAction.DIRECTORY !in target.denied

internal fun HubState.directory(peers: List<HubState>, grants: List<ContactGrant>, now: Long): List<Contact> {
    if (!activeMember(now)) return emptyList()
    return grants.mapNotNull { permission ->
        val other = peers.singleOrNull { it.profile.hubId == permission.target.hub &&
            it.profile.accountId == permission.target.account } ?: return@mapNotNull null
        if (!other.activeMember(now)) return@mapNotNull null
        val allowed = permission.actions.filterTo(mutableSetOf()) {
            mayContact(profile, other.profile, permission.source, permission.target, it, permission, now)
        }
        if (ContactAction.DIRECTORY !in allowed) return@mapNotNull null
        Contact(permission, profile.displayName,
            other.profile.displayName, allowed)
    }
}

private fun HubState.activeMember(now: Long) = !blocked && profile.workspace != null &&
    grant != null && grant.expires > now && appliedRevision == profile.revision && profile.revision.isNotBlank()

// Explicit allowlist. No local transcript, account object, credentials or provider session.
internal fun Contact.command(action: ContactAction, input: String): JsonObject {
    require(action in allowed && action != ContactAction.DIRECTORY)
    require(input.isNotBlank() && input.length <= 16000)
    if (action == ContactAction.GROUP) require(input.matches(Regex("[A-Za-z0-9_:-]{1,128}")))
    return buildJsonObject {
        put("workspaceId", grant.workspace)
        put("grantId", grant.grantId)
        put("source", Json.encodeToJsonElement(grant.source))
        put("target", Json.encodeToJsonElement(grant.target))
        put("action", action.name)
        put(if (action == ContactAction.GROUP) "conversationId" else "request", input)
    }
}
