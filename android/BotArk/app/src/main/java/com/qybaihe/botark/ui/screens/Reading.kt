package com.qybaihe.botark.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import com.qybaihe.botark.model.*
import com.qybaihe.botark.service.SecureVault
import com.qybaihe.botark.viewmodel.BotArkUiState

internal data class BotRoute(val hub: String, val provider: String, val account: String, val bot: String) {
    val key get() = listOf(hub, provider, account, bot).joinToString("") { "${it.length}:$it" }
    fun accepts(message: SyncedMessage) = message.botId == bot &&
        (message.accountId.isBlank() || message.accountId == account)
}

internal fun BotArkUiState.route(bot: SyncedBot) = BotRoute(
    if (bot.isStandaloneWeb || bot.id.startsWith("bot_and_")) "local" else pairedDesktop?.fingerprint ?: "offline",
    bot.platformId.wireId, bot.activeAccountId, bot.id
)

internal fun ambiguousMention(text: String, members: List<SyncedRoomMember>) =
    members.groupBy { it.name.lowercase() }.any { (name, matches) ->
        matches.size > 1 && (text.contains("@$name", true) || text.contains("＠$name", true))
    }

@Composable internal fun readingPrefs(): android.content.SharedPreferences {
    val context = LocalContext.current.applicationContext
    return remember(context) { SecureVault(context).prefs }
}

@Composable internal fun botTitle(state: BotArkUiState, bot: SyncedBot): String {
    val alias = readingPrefs().getString("alias:" + state.route(bot).key, null)
    if (alias.isNullOrBlank() && state.snapshot.bots.count { it.name == bot.name } == 1) return bot.name
    return "${bot.platformId.shortLabel} · ${alias ?: bot.activeAccountId} · ${bot.name}"
}

internal fun expandedByDefault(length: Int, limit: Int, auto: Boolean, override: Boolean?) =
    override ?: (!auto || length <= limit)

@Composable internal fun ReadingSettings(state: BotArkUiState) {
    val prefs = readingPrefs()
    var open by remember { mutableStateOf(false) }
    OutlinedButton(onClick = { open = !open }) { Text("阅读与账号别名") }
    if (!open) return
    val context = LocalContext.current
    if (android.os.Build.VERSION.SDK_INT >= 30 &&
        context.getSystemService(android.app.KeyguardManager::class.java).isDeviceSecure) {
        var lock by remember { mutableStateOf(prefs.getBoolean("lock", false)) }
        Text("返回前台时验证生物识别或设备密码")
        Switch(lock, onCheckedChange = { lock = it; prefs.edit().putBoolean("lock", it).apply() })
    }
    var auto by remember { mutableStateOf(prefs.getBoolean("autoFold", false)) }
    var limit by remember { mutableIntStateOf(prefs.getInt("foldAt", 3000)) }
    Text("自动折叠超过 $limit 字的消息")
    Switch(auto, onCheckedChange = { auto = it; prefs.edit().putBoolean("autoFold", it).apply() })
    Slider(limit.toFloat(), { limit = it.toInt() }, valueRange = 1000f..10000f, steps = 8,
        onValueChangeFinished = { prefs.edit().putInt("foldAt", limit).apply() })
    state.snapshot.bots.forEach { bot ->
        val route = state.route(bot)
        val key = "alias:" + route.key
        var name by remember(key) { mutableStateOf(prefs.getString(key, "").orEmpty()) }
        Text("${bot.name} · ${route.provider} · ${route.account} · ${route.bot}")
        OutlinedTextField(name, { name = it.take(40) }, singleLine = true, label = { Text("本机别名") })
        TextButton(onClick = {
            prefs.edit().putString(key, name.trim().ifBlank { null }).apply()
        }) { Text("保存别名") }
    }
}

// This local policy can only narrow an authenticated Hub directory grant.
internal enum class ContactAction { DIRECTORY, GROUP, DELEGATE }
internal data class ContactGrant(val source: BotRoute, val target: BotRoute,
    val workspace: String, val actions: Set<ContactAction>)

internal fun mayContact(
    source: com.qybaihe.botark.service.HubProfile,
    target: com.qybaihe.botark.service.HubProfile,
    from: BotRoute, to: BotRoute, action: ContactAction, grant: ContactGrant?
): Boolean = source.workspace != null && source.workspace == target.workspace &&
    source.hubId == target.hubId && source.endpointUrl == target.endpointUrl &&
    from.hub == source.hubId && to.hub == target.hubId &&
    from.account == source.accountId && to.account == target.accountId &&
    grant != null && grant.source == from && grant.target == to &&
    grant.workspace == source.workspace && action in grant.actions
