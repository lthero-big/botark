package com.qybaihe.botark.ui.screens

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.MoreHoriz
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.qybaihe.botark.model.ConnectionStatus
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.service.*
import com.qybaihe.botark.tr
import com.qybaihe.botark.ui.components.BOT_SHAPES
import com.qybaihe.botark.ui.components.BotMark
import com.qybaihe.botark.ui.components.LiveRunsSection
import com.qybaihe.botark.ui.components.PlatformBadgePill
import com.qybaihe.botark.ui.components.PlatformIcon
import com.qybaihe.botark.ui.components.decodeBase64Image
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkMonoFamily
import com.qybaihe.botark.ui.theme.dotColor
import com.qybaihe.botark.viewmodel.BotArkUiState
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** [hub] is the signed-in account's saved state, or null when no server account is signed in. */
internal data class HubHomeState(
    val loaded: Boolean = false,
    val hub: HubState? = null,
    val notice: String? = null,
    /** The last read failed, so online states are no longer known. */
    val stale: Boolean = false
)

internal fun hubHomeVisibilityTransition(current: HubHomeState, visible: Boolean): HubHomeState =
    if (!visible && current.hub != null) HubHomeState() else current

internal fun offlineFallbackOpenNotice(canWriteHub: Boolean): String = tr(
    if (canWriteHub) "当前离线，已打开已有会话。"
    else "当前离线，已以只读方式打开已有会话。"
)

internal fun mainSessionAuthDialogTitle(bot: HubBot): String =
    if (bot.isSharedVisibilityScope()) tr("共享范围不支持主会话直聊")
    else tr("需在 Mac 端开启主会话直聊授权")

/**
 * Follows the selected server account while the home screen is in front.
 * Read-only: it never sends the outbox and never moves a read position.
 */
@Composable
internal fun rememberHubHome(visible: Boolean, active: Boolean, refreshSignal: Int = 0): HubHomeState {
    val context = LocalContext.current.applicationContext
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var result by remember { mutableStateOf(HubHomeState()) }
    LaunchedEffect(visible, active, lifecycle, refreshSignal) {
        // The account may be switched on another tab. Do not flash the previous one's Bots.
        result = hubHomeVisibilityTransition(result, visible)
        if (!active) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            val client = withContext(Dispatchers.IO) {
                runCatching {
                    val vault = SecureVault(context)
                    selectedHub(HubDirectory.load(vault), vault.prefs.getString(ACTIVE_HUB, null))
                }.getOrNull()
            }
            initialHubHomeState(client)?.let {
                result = it
                return@repeatOnLifecycle
            }
            val activeClient = client!!
            if (result.hub?.profile?.key != activeClient.state.profile.key) result = HubHomeState(true, activeClient.state)
            followHubHome(activeClient, { result = it })
        }
    }
    return result
}

internal fun initialHubHomeState(client: HubClient?): HubHomeState? = when {
    client == null || client.state.grant == null -> HubHomeState(
        loaded = true,
        notice = revocationBannerText(client?.lastRevokedReason)
    )
    client.state.mustChangePassword -> HubHomeState(
        loaded = true,
        notice = describeHubAuthError(HubAuthErrorCode.MUST_CHANGE_PASSWORD).summary
    )
    else -> null
}

internal suspend fun followHubHome(
    client: HubClient,
    show: (HubHomeState) -> Unit,
    openStream: (HubClient, (StreamSignal) -> Unit) -> AutoCloseable = { c, onSignal -> c.listen(null, onSignal) },
    sleep: suspend (Long) -> Unit = { delay(it) },
    pollTimeoutMs: Long = 15_000L
) = coroutineScope {
    var failures = 0
    while (isActive && client.state.grant != null && !client.state.mustChangePassword) {
        val signals = Channel<StreamSignal>(Channel.CONFLATED)
        var stream: AutoCloseable? = null
        val authObserver = client.observeAuthInvalidation {
            signals.trySend(StreamSignal.DISCONNECTED)
        }
        val stateObserver = client.observeStateChange {
            if (client.state.grant != null && !client.state.mustChangePassword && !client.state.blocked) {
                show(HubHomeState(true, client.state))
            }
        }
        try {
            withContext(Dispatchers.IO) {
                client.refreshBots()
                // Another screen may own the stream by now. Opening one here would close it.
                ensureActive()
                if (!client.state.blocked && client.state.grant != null && !client.state.mustChangePassword) {
                    stream = openStream(client) {
                        if (it != StreamSignal.PONG) signals.trySend(it)
                    }
                }
            }
            var rounds = 0
            while (!client.state.blocked && client.state.grant != null && !client.state.mustChangePassword) {
                failures = 0
                show(HubHomeState(true, client.state))
                var signal = withTimeoutOrNull(pollTimeoutMs) { signals.receive() }
                while (signal == StreamSignal.READY || signal == StreamSignal.RELAY_PROGRESS) {
                    if (client.state.grant == null || client.state.mustChangePassword) break
                    signal = withTimeoutOrNull(pollTimeoutMs) { signals.receive() }
                }
                if (client.state.grant == null || client.state.mustChangePassword) break
                if (signal != null && signal != StreamSignal.CONFIG_CHANGED && signal != StreamSignal.EVENT) break
                rounds++
                withContext(Dispatchers.IO) {
                    // Message previews have no account-wide event. Bot changes do, so read those less often.
                    if (signal == null && rounds % 4 != 0) client.refreshPreviews() else client.refreshBots()
                }
            }
            if (client.state.blocked) {
                failures++
                show(HubHomeState(true, client.state, tr("服务器身份或协议版本不兼容，已停止收发。"), stale = true))
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (client.state.grant == null || client.state.mustChangePassword) break
            failures++
            show(HubHomeState(true, client.state, failureNotice(client, e), stale = true))
        } finally {
            stateObserver.close()
            authObserver.close()
            stream?.close()
            signals.close()
        }
        if (client.state.grant == null || client.state.mustChangePassword) break
        sleep(3_000L shl minOf(failures, 4))
    }
    if (isActive) {
        val notice = if (client.state.mustChangePassword) {
            describeHubAuthError(HubAuthErrorCode.MUST_CHANGE_PASSWORD).summary
        } else {
            revocationBannerText(client.lastRevokedReason)
        }
        show(HubHomeState(loaded = true, notice = notice))
    }
}

private fun failureNotice(client: HubClient, error: Exception): String {
    val reason = describeHubFailure(error, client)
    val saved = client.state.botList ?: return reason
    return tr("读取失败，显示的是 ${formatListTime(saved.readAt.toDouble())} 的列表。") + reason
}

@Composable
internal fun HubNotice(text: String) {
    val palette = ArkColors.current
    Text(
        text = text,
        fontSize = 12.sp,
        lineHeight = 17.sp,
        color = palette.textSecondary,
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 18.dp, end = 18.dp, bottom = 10.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(palette.amber.copy(alpha = 0.12f))
            .padding(horizontal = 12.dp, vertical = 9.dp)
    )
}

private val HomeBot.platform get() = local?.platformId ?: PlatformId.entries.firstOrNull { it.wireId == provider }

/** What a row shows, worked out once from the Hub, the desktop snapshot or both. */
private class HomeRow(
    val item: HomeBot, val title: String, val subtitle: String, val at: Double, val typing: Boolean,
    val unread: Long, val approvals: Int, val status: ConnectionStatus?
)

internal fun homeRowIdleSubtitle(item: HomeBot, hub: HubHomeState): String {
    val hubBot = item.hub
    val hubStatusText = hubBot?.statusText?.takeIf { it.isNotBlank() }
    return when {
        hubBot != null && !hub.stale && hubBot.directDmStatus() == DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED ->
            if (hubBot.isSharedVisibilityScope()) tr("共享范围不支持主会话直聊")
            else tr("需在 Mac 端开启主会话直聊授权")
        hubBot != null && !hub.stale && hubBot.directDmStatus() == DirectDmStatus.MANUAL_BRIDGE ->
            hubStatusText ?: tr("仅本机/官网")
        hubBot != null && !hub.stale && hubBot.directDmStatus() == DirectDmStatus.OFFLINE_QUEUEABLE ->
            hubStatusText ?: tr("节点离线 · 可排队")
        hubBot != null && !hubBot.available && !hub.stale && hubStatusText != null ->
            hubStatusText
        else -> item.platform?.displayName ?: item.provider
    }
}

@Composable
private fun homeRow(
    item: HomeBot,
    all: List<HomeBot>,
    hub: HubHomeState,
    state: BotArkUiState,
    opening: Boolean = false
): HomeRow {
    val local = item.local
    val message = local?.let { state.snapshot.messages[it.id]?.lastOrNull() }
    val preview = item.chat?.let { chat ->
        hub.hub?.previews?.map { it.jsonObject }?.firstOrNull { it.string("conversationId") == chat.room }
    }
    val hubText = preview?.string("lastMessagePreview")?.takeUnless { text ->
        buildJsonObject { put("text", text) }.protocolRow()
    }
    val hubAt = preview?.activityAt()?.toDouble() ?: 0.0
    val localNewer = message != null && (hubText == null || message.createdAt > hubAt)
    val status = when {
        // The desktop link is live, so it knows better than the Hub.
        local != null && (item.hub == null || state.connectionState.isDesktopReachable) -> state.status(local)
        hub.stale -> null
        item.hub?.available == true -> ConnectionStatus.ONLINE
        else -> ConnectionStatus.OFFLINE
    }
    val idle = homeRowIdleSubtitle(item, hub)
    return HomeRow(
        item = item,
        title = homeTitle(item, all, state),
        subtitle = if (opening) tr("正在打开私聊…") else cleanPreview(if (localNewer) message?.text else hubText) ?: idle,
        at = if (localNewer) message!!.createdAt else if (hubText != null) hubAt else 0.0,
        typing = opening || (local != null && state.typingByBotId[local.id] == true),
        unread = (preview?.get("unreadCount") as? JsonPrimitive)?.longOrNull ?: 0L,
        approvals = local?.let { bot ->
            state.snapshot.approvals[bot.activeAccountId].orEmpty().count { it.status == "pending" }
        } ?: 0,
        status = status
    )
}

internal fun disambiguateHubTitle(item: HomeBot, all: List<HomeBot>): String {
    val hub = requireNotNull(item.hub)
    val twins = all.filter { (it.hub?.name ?: it.local?.name) == hub.name && it.provider == item.provider }
    if (twins.size < 2) return hub.name
    fun label(bot: HomeBot): String {
        val h = bot.hub ?: return ""
        return listOfNotNull(
            h.accountAlias.trim().takeIf { it.isNotEmpty() },
            h.nodeName?.trim()?.takeIf { it.isNotEmpty() }
        ).distinct().joinToString(" · ")
    }
    val where = label(item)
    val stillTied = twins.count { label(it) == where } > 1
    val suffix = if (stillTied) hub.route.bot.takeLast(6) else null
    val qualifiers = listOfNotNull(where.takeIf { it.isNotEmpty() }, suffix)
    return if (qualifiers.isEmpty()) hub.name else "${hub.name} · ${qualifiers.joinToString(" · ")}"
}

internal data class HomeSection(val key: String, val name: String, val bots: List<HomeBot>)

internal fun homeSections(
    home: HubHome,
    allLabel: String,
    desktopOnlyLabel: String,
    phoneOnlyLabel: String,
    predicate: (HomeBot) -> Boolean = { true }
): List<HomeSection> = buildList {
    home.groups.forEach { group ->
        val bots = group.bots.filter(predicate)
        if (bots.isNotEmpty()) add(HomeSection("hub_group_${group.id}", group.name ?: allLabel, bots))
    }
    val desktopOnly = home.desktopOnly.filter(predicate)
    if (desktopOnly.isNotEmpty()) add(HomeSection("local_desktop_only", desktopOnlyLabel, desktopOnly))
    val phoneOnly = home.phoneOnly.filter(predicate)
    if (phoneOnly.isNotEmpty()) add(HomeSection("local_phone_only", phoneOnlyLabel, phoneOnly))
}

@Composable
private fun homeTitle(item: HomeBot, all: List<HomeBot>, state: BotArkUiState): String {
    if (item.hub == null) return botTitle(state, item.local!!)
    // An alias set on this phone stays in charge on this phone.
    item.local?.let { bot ->
        readingPrefs().getString("alias:" + state.route(bot).key, null)?.takeIf { it.isNotBlank() }?.let { return it }
    }
    return disambiguateHubTitle(item, all)
}

@Composable
internal fun HubHomeList(
    home: HubHome,
    hub: HubHomeState,
    state: BotArkUiState,
    onOpenBot: (String) -> Unit,
    onOpenHubRoom: (String) -> Unit,
    onNoChat: () -> Unit,
    onOpenRoom: (String) -> Unit,
    onStopLiveRun: (String) -> Unit,
    onCreateDirectDm: (suspend (HubBot) -> DirectDmResult)? = null,
    onDirectDmNotice: (String) -> Unit = {},
    onHubInvalidated: () -> Unit = {},
    managementActions: HubManagementActions? = null
) {
    val hostContext = LocalContext.current
    val scope = rememberCoroutineScope()
    var platform by remember { mutableStateOf<PlatformId?>(null) }
    var askingKey by remember { mutableStateOf<String?>(null) }
    var openingKey by remember { mutableStateOf<String?>(null) }
    var pinningKey by remember { mutableStateOf<String?>(null) }
    var manualBridgeBot by remember { mutableStateOf<HubBot?>(null) }
    var mainSessionAuthBot by remember { mutableStateOf<HomeBot?>(null) }
    var detailBotKey by remember { mutableStateOf<String?>(null) }
    var showGroupManager by remember { mutableStateOf(false) }
    var sheetProfileKey by remember { mutableStateOf<String?>(null) }
    val latestHubProfileKey by rememberUpdatedState(hub.hub?.profile?.key)
    val all = home.all
    val overview = remember(hub.hub, state.snapshot.bots, state.snapshot.accounts) {
        computeUnifiedBotOverview(hub.hub, state.snapshot.bots) { bot -> state.status(bot).isLive }
    }
    val canManageGroups = canManageHubGroups(hub.hub) && managementActions != null
    LaunchedEffect(
        hub.hub?.profile?.key,
        hub.hub?.grant?.deviceId,
        hub.hub?.mustChangePassword,
        hub.hub?.blocked,
        hub.hub?.grant?.syncWrite
    ) {
        val currentHub = hub.hub
        val sessionBroken = currentHub == null ||
            currentHub.grant == null ||
            currentHub.blocked ||
            currentHub.mustChangePassword ||
            (sheetProfileKey != null && currentHub.profile.key != sheetProfileKey)
        if (sessionBroken) {
            detailBotKey = null
            showGroupManager = false
            askingKey = null
            pinningKey = null
            manualBridgeBot = null
            mainSessionAuthBot = null
            sheetProfileKey = null
        } else if (showGroupManager && !shouldKeepWriteSheetOpen(currentHub, sheetProfileKey)) {
            showGroupManager = false
        }
    }
    val detailBot = detailBotKey?.let { key ->
        hub.hub?.botList?.bots?.firstOrNull { it.route.key == key }
    }
    LaunchedEffect(detailBotKey, detailBot) {
        if (detailBotKey != null && detailBot == null) detailBotKey = null
    }
    fun openDetailSheet(bot: HomeBot) {
        val hubBot = bot.hub ?: return
        val currentHub = hub.hub ?: return
        if (currentHub.grant == null || currentHub.blocked || currentHub.mustChangePassword) return
        sheetProfileKey = currentHub.profile.key
        detailBotKey = hubBot.route.key
    }
    fun openGroupManagerSheet() {
        val currentHub = hub.hub ?: return
        if (!canManageHubGroups(currentHub) || managementActions == null) return
        sheetProfileKey = currentHub.profile.key
        showGroupManager = true
    }
    val activePlatform = platform?.takeIf { selected -> all.any { it.platform == selected } }
    LaunchedEffect(activePlatform, platform) {
        if (platform != null && activePlatform == null) platform = null
    }
    val canWriteHub = hub.hub?.grant?.syncWrite != false
    val hubOffline = hub.stale
    val askingBot = askingKey?.let { key ->
        all.firstOrNull {
            it.key == key &&
                it.local != null &&
                it.hub?.directDmStatus() != DirectDmStatus.MANUAL_BRIDGE &&
                it.hub?.directDmStatus() != DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED &&
                (it.preferredHubRoomId != null || (canWriteHub && !hubOffline && it.hub?.canOpenDirectDm() == true))
        }
    }
    LaunchedEffect(askingKey, askingBot) {
        if (askingKey != null && askingBot == null) askingKey = null
    }
    fun toggleBotPin(row: HomeBot) {
        val hubBot = row.hub ?: return
        val activeHub = hub.hub ?: return
        val actions = managementActions ?: return
        if (!canPinHubBot(activeHub, hubBot) || pinningKey != null) return
        val targetPinned = row.chat?.pinned != true
        val requestProfileKey = activeHub.profile.key
        pinningKey = row.key
        scope.launch {
            try {
                val result = actions.onSetBotPinned(hubBot.route, targetPinned)
                if (latestHubProfileKey == requestProfileKey) {
                    onDirectDmNotice(if (result.pinned) tr("已置顶") else tr("已取消置顶"))
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (latestHubProfileKey == requestProfileKey) {
                    if (e is Revoked || e is MustChangePassword || e is Unauthorized) onHubInvalidated()
                    onDirectDmNotice(describeBotPinFailure(e, targetPinned))
                }
            } finally {
                if (pinningKey == row.key) pinningKey = null
            }
        }
    }
    fun launchDirectDm(row: HomeBot) {
        val hubBot = row.hub ?: return
        if (openingKey != null) return
        if (hubBot.directDmStatus() == DirectDmStatus.MANUAL_BRIDGE) {
            manualBridgeBot = hubBot
            return
        }
        if (hubBot.directDmStatus() == DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED) {
            mainSessionAuthBot = row
            return
        }
        val opener = onCreateDirectDm
        if (opener == null) {
            onNoChat()
            return
        }
        openingKey = row.key
        scope.launch {
            try {
                val created = opener(hubBot)
                onOpenHubRoom(created.conversationId)
            } catch (e: CancellationException) {
                throw e
            } catch (e: DirectDmUnsupported) {
                manualBridgeBot = hubBot.copy(officialWebUrl = e.officialWebUrl ?: hubBot.officialWebUrl)
            } catch (e: MainSessionAuthRequired) {
                mainSessionAuthBot = row
            } catch (e: Exception) {
                if (e is Revoked || e is MustChangePassword) onHubInvalidated()
                val fallbackRoom = row.preferredHubRoomId
                if (isTransientNetworkIoError(e) && fallbackRoom != null) {
                    onDirectDmNotice(offlineFallbackOpenNotice(canWriteHub))
                    onOpenHubRoom(fallbackRoom)
                } else {
                    onDirectDmNotice(describeHubFailure(e))
                }
            } finally {
                if (openingKey == row.key) openingKey = null
            }
        }
    }
    fun List<HomeBot>.shown() = filter { activePlatform == null || it.platform == activePlatform }
    val open: (HomeBot) -> Unit = { bot ->
        if (openingKey == null) {
            when (
                bot.target(
                    canSend = bot.local?.let(state::canSend) == true,
                    canWriteHub = canWriteHub,
                    hubOffline = hubOffline
                )
            ) {
                HomeTarget.LOCAL -> onOpenBot(bot.local!!.id)
                HomeTarget.HUB -> onOpenHubRoom(bot.preferredHubRoomId!!)
                HomeTarget.OPEN_DM -> launchDirectDm(bot)
                HomeTarget.MAIN_SESSION_AUTH_REQUIRED -> mainSessionAuthBot = bot
                HomeTarget.MANUAL_BRIDGE -> manualBridgeBot = bot.hub
                HomeTarget.ASK -> askingKey = bot.key
                HomeTarget.NONE -> {
                    val statusHint = bot.hub?.statusText?.takeIf { it.isNotBlank() }
                    if (statusHint != null) {
                        onDirectDmNotice(tr("该 Bot 当前暂不可直聊（$statusHint），请检查桌面节点或授权状态。"))
                    } else {
                        onNoChat()
                    }
                }
            }
        }
    }
    askingBot?.let { bot ->
        AlertDialog(
            onDismissRequest = { askingKey = null },
            title = { Text(tr("电脑未连接")) },
            text = { Text(tr("可以打开服务器上的对话，或查看手机里保存的电脑聊天记录。两边的记录是分开的。")) },
            confirmButton = {
                TextButton(onClick = {
                    askingKey = null
                    val existingRoom = bot.preferredHubRoomId
                    if (existingRoom != null &&
                        !bot.needsCanonicalDirectDmUpgrade(canWriteHub = canWriteHub, hubOffline = hubOffline)
                    ) {
                        onOpenHubRoom(existingRoom)
                    } else {
                        launchDirectDm(bot)
                    }
                }) { Text(tr("打开服务器对话")) }
            },
            dismissButton = {
                TextButton(onClick = { askingKey = null; onOpenBot(bot.local!!.id) }) { Text(tr("查看电脑记录")) }
            }
        )
    }
    mainSessionAuthBot?.let { row ->
        val bot = row.hub
        if (bot != null) {
            val sharedBlocked = bot.isSharedVisibilityScope()
            AlertDialog(
                onDismissRequest = { mainSessionAuthBot = null },
                title = { Text(mainSessionAuthDialogTitle(bot)) },
                text = {
                    Text(
                        if (sharedBlocked) {
                            tr("主会话跨端直聊仅限本人私有（仅本人）Bot，共享工作区不可使用。")
                        } else {
                            tr("该本机 Grok Bot 默认未开启主会话跨端直聊。请在已绑定的 Mac 桌面端 Bot 详情中逐 Bot 显式开启；手机端不可开启，仅支持查看状态与撤销授权。已有桌面本机历史不会自动上传。")
                        }
                    )
                },
                confirmButton = {
                    if (row.chat != null) {
                        TextButton(onClick = {
                            mainSessionAuthBot = null
                            onOpenHubRoom(row.chat.room)
                        }) { Text(tr("查看已有同步记录")) }
                    } else {
                        TextButton(onClick = {
                            mainSessionAuthBot = null
                            openDetailSheet(row)
                        }) { Text(tr("查看 Bot 详情")) }
                    }
                },
                dismissButton = {
                    TextButton(onClick = { mainSessionAuthBot = null }) { Text(tr("关闭")) }
                }
            )
        }
    }
    manualBridgeBot?.let { bot ->
        val safeOfficialUrl = bot.officialWebUrl?.toHttpUrlOrNull()?.takeIf { safeUrl(it) }?.toString()
        AlertDialog(
            onDismissRequest = { manualBridgeBot = null },
            title = { Text(tr("${bot.name} 暂不支持手机直聊")) },
            text = {
                Text(
                    tr("该本地 Bot 当前仅同步目录与在线状态，平台未提供已验证的隔离远程直聊通道，请在本机桌面端或官方网页中使用。")
                )
            },
            confirmButton = {
                if (safeOfficialUrl != null) {
                    TextButton(onClick = {
                        manualBridgeBot = null
                        launchCustomTab(hostContext, safeOfficialUrl)
                    }) { Text(tr("打开官方网页")) }
                } else {
                    TextButton(onClick = { manualBridgeBot = null }) { Text(tr("知道了")) }
                }
            },
            dismissButton = if (safeOfficialUrl != null) {
                { TextButton(onClick = { manualBridgeBot = null }) { Text(tr("关闭")) } }
            } else {
                null
            }
        )
    }
    val sections = homeSections(
        home = home,
        allLabel = tr("全部"),
        desktopOnlyLabel = tr("仅在电脑上（未同步到服务器）"),
        phoneOnlyLabel = tr("仅在本手机"),
        predicate = { activePlatform == null || it.platform == activePlatform }
    )
    val pinned = home.pinned.shown()

    detailBot?.let { activeBot ->
        val activeHub = hub.hub
        if (activeHub != null && activeHub.grant != null && !activeHub.blocked && !activeHub.mustChangePassword) {
            HubBotDetailSheet(
                bot = activeBot,
                hubState = activeHub,
                groups = activeHub.botList?.groups.orEmpty(),
                actions = managementActions,
                onDismiss = { detailBotKey = null },
                onNotice = onDirectDmNotice,
                onHubInvalidated = {
                    detailBotKey = null
                    showGroupManager = false
                    onHubInvalidated()
                }
            )
        }
    }
    if (showGroupManager && managementActions != null) {
        val activeHub = hub.hub
        if (activeHub != null && shouldKeepWriteSheetOpen(activeHub, sheetProfileKey)) {
            val botCounts = remember(activeHub.botList?.bots, activeHub.profile.accountId) {
                activeHub.botList?.bots.orEmpty()
                    .filter { it.enabled && it.isOwnedBy(activeHub.profile.accountId) }
                    .groupingBy { it.groupId.orEmpty() }
                    .eachCount()
            }
            HubGroupManageSheet(
                hubState = activeHub,
                groups = activeHub.botList?.groups.orEmpty(),
                botCountsByGroupId = botCounts,
                actions = managementActions,
                onDismiss = { showGroupManager = false },
                onNotice = onDirectDmNotice,
                onHubInvalidated = {
                    detailBotKey = null
                    showGroupManager = false
                    onHubInvalidated()
                }
            )
        }
    }

    LazyColumn(
        contentPadding = PaddingValues(top = 2.dp, bottom = 88.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
        modifier = Modifier.fillMaxSize()
    ) {
        if (openingKey != null || pinningKey != null) item(key = "opening_dm") {
            LinearProgressIndicator(modifier = Modifier.fillMaxWidth().padding(horizontal = 18.dp))
        }
        if (state.liveRuns.isNotEmpty()) item(key = "live_runs") {
            LiveRunsSection(
                state = state, onOpenBot = onOpenBot, onOpenRoom = onOpenRoom, onStopRun = onStopLiveRun,
                modifier = Modifier.padding(horizontal = 18.dp)
            )
        }
        if (overview.hasHubLoaded) item(key = "overview_bar") {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp)
            ) {
                Text(
                    text = tr("共 ${overview.totalBots} 个 Bot · ${overview.availableBots} 个可用"),
                    fontSize = 11.5.sp,
                    color = ArkColors.current.textSecondary,
                    modifier = Modifier.weight(1f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                if (canManageGroups) {
                    TextButton(
                        onClick = { openGroupManagerSheet() },
                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)
                    ) {
                        Text(tr("分组管理"), fontSize = 12.sp)
                    }
                }
            }
        }
        if (all.isEmpty()) item(key = "empty") { HubNotice(tr("服务器上还没有 Bot。")) }
        else item(key = "filter") {
            PlatformFilterRow(all.mapNotNull { it.platform }, activePlatform, totalCount = all.size) { platform = it }
        }
        if (pinned.isNotEmpty()) item(key = "pinned") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SectionTitle(tr("置顶"), Modifier.padding(horizontal = 20.dp))
                LazyRow(
                    contentPadding = PaddingValues(horizontal = 18.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    items(pinned, key = { it.key }) { bot ->
                        PinnedCard(
                            row = homeRow(bot, all, hub, state, opening = openingKey == bot.key),
                            onClick = { open(bot) },
                            onLongClick = bot.hub?.let { { openDetailSheet(bot) } }
                        )
                    }
                }
            }
        }
        sections.forEach { section ->
            item(key = section.key) {
                Column(Modifier.padding(horizontal = 18.dp), verticalArrangement = Arrangement.spacedBy(7.dp)) {
                    SectionTitle(section.name, Modifier.padding(horizontal = 2.dp))
                    Column(Modifier.card(18.dp)) {
                        section.bots.forEachIndexed { index, bot ->
                            val hubBot = bot.hub
                            val canTogglePin = hubBot != null && canPinHubBot(hub.hub, hubBot) && managementActions != null
                            BotRow(
                                row = homeRow(bot, all, hub, state, opening = openingKey == bot.key),
                                onClick = { open(bot) },
                                onOpenDetail = hubBot?.let { { openDetailSheet(bot) } },
                                isPinned = bot.chat?.pinned == true,
                                pinBusy = pinningKey != null,
                                onTogglePin = if (canTogglePin) { { toggleBotPin(bot) } } else null
                            )
                            if (index < section.bots.lastIndex) HorizontalDivider(
                                thickness = 0.6.dp,
                                color = ArkColors.current.hairline,
                                modifier = Modifier.padding(start = 64.dp)
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SectionTitle(text: String, modifier: Modifier) = Text(
    text = text, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold,
    color = ArkColors.current.textSecondary, modifier = modifier
)

@Composable
private fun Modifier.card(radius: Dp): Modifier {
    val shape = RoundedCornerShape(radius)
    return shadow(5.dp, shape, ambientColor = Color.Black.copy(alpha = 0.05f))
        .clip(shape)
        .background(ArkColors.current.surface)
        .border(0.8.dp, ArkColors.current.hairline, shape)
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun PinnedCard(row: HomeRow, onClick: () -> Unit, onLongClick: (() -> Unit)? = null) {
    val palette = ArkColors.current
    Column(
        Modifier
            .width(166.dp)
            .height(122.dp)
            .card(18.dp)
            .combinedClickable(onClick = onClick, onLongClick = onLongClick)
            .padding(13.dp)
    ) {
        Row(verticalAlignment = Alignment.Top) {
            HomeAvatar(row, 36.dp)
            Spacer(Modifier.weight(1f))
            if (row.approvals > 0 || row.unread > 0) Badges(row) else PlatformPill(row.item)
        }
        Spacer(Modifier.weight(1f))
        Text(row.title, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold, color = palette.textPrimary,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
        Spacer(Modifier.height(2.dp))
        Text(if (row.typing) tr("正在生成...") else row.subtitle, fontSize = 11.5.sp, lineHeight = 15.sp,
            color = if (row.typing) palette.accent else palette.textSecondary,
            maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun BotRow(
    row: HomeRow,
    onClick: () -> Unit,
    onOpenDetail: (() -> Unit)? = null,
    isPinned: Boolean = false,
    pinBusy: Boolean = false,
    onTogglePin: (() -> Unit)? = null
) {
    val palette = ArkColors.current
    var menuExpanded by remember { mutableStateOf(false) }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .combinedClickable(onClick = onClick, onLongClick = onOpenDetail)
            .padding(start = 13.dp, end = if (onOpenDetail != null) 4.dp else 13.dp, top = 11.dp, bottom = 11.dp)
    ) {
        HomeAvatar(row, 40.dp)
        Spacer(Modifier.width(11.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.weight(1f)
                ) {
                    Text(row.title, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = palette.textPrimary,
                        maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                    PlatformPill(row.item)
                }
                if (row.at > 0) Text(formatListTime(row.at), fontSize = 10.5.sp, fontFamily = ArkMonoFamily,
                    color = palette.textTertiary)
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(if (row.typing) tr("正在生成...") else row.subtitle, fontSize = 12.5.sp,
                    color = if (row.typing) palette.accent else palette.textSecondary,
                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                Badges(row)
            }
        }
        if (onOpenDetail != null) {
            Box(contentAlignment = Alignment.Center) {
                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(48.dp)
                        .clip(CircleShape)
                        .clickable {
                            if (onTogglePin != null) menuExpanded = true else onOpenDetail()
                        }
                ) {
                    Icon(
                        imageVector = Icons.Rounded.MoreHoriz,
                        contentDescription = if (onTogglePin != null) tr("更多操作") else tr("Bot 详情"),
                        tint = palette.textTertiary,
                        modifier = Modifier.size(20.dp)
                    )
                }
                if (onTogglePin != null) {
                    DropdownMenu(
                        expanded = menuExpanded,
                        onDismissRequest = { menuExpanded = false }
                    ) {
                        DropdownMenuItem(
                            text = { Text(if (isPinned) tr("取消置顶") else tr("置顶")) },
                            enabled = !pinBusy,
                            onClick = {
                                menuExpanded = false
                                onTogglePin()
                            }
                        )
                        DropdownMenuItem(
                            text = { Text(tr("Bot 详情")) },
                            onClick = {
                                menuExpanded = false
                                onOpenDetail()
                            }
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun Badges(row: HomeRow) {
    val palette = ArkColors.current
    if (row.approvals > 0) Badge(tr("${row.approvals} 审批"), palette.amber, Color.White)
    else if (row.unread > 0) Badge(if (row.unread > 99) "99+" else row.unread.toString(), palette.ink, palette.onInk)
}

@Composable
private fun Badge(text: String, background: Color, color: Color) = Text(
    text = text, fontSize = 10.sp, fontWeight = FontWeight.SemiBold, color = color,
    modifier = Modifier.clip(CircleShape).background(background).padding(horizontal = 6.5.dp, vertical = 2.dp)
)

@Composable
private fun PlatformPill(item: HomeBot) {
    val platform = item.platform
    if (platform != null) PlatformBadgePill(platform)
    else Text(item.provider, fontSize = 10.sp, maxLines = 1, color = ArkColors.current.textSecondary)
}

/** A picture synced from the desktop covers the built-in avatar, as it does on the web. */
@Composable
private fun HomeAvatar(row: HomeRow, size: Dp) {
    val palette = ArkColors.current
    val hub = row.item.hub
    val local = row.item.local
    val picture = remember(local?.avatar) { decodeBase64Image(local?.avatar) }
    val shapeId = if (hub?.shape != null) hub.shape else local?.avatarShape
    val color = if (hub?.shape != null) hub.color else local?.avatarColor
    val shape = shapeId?.let { BOT_SHAPES[it] }
    val emoji = hub?.emoji ?: local?.emoji
    val platform = row.item.platform
    Box(contentAlignment = Alignment.Center, modifier = Modifier.size(size)) {
        when {
            picture != null -> Image(
                bitmap = picture, contentDescription = null, contentScale = ContentScale.Crop,
                modifier = Modifier.size(size).clip(RoundedCornerShape(size * 0.32f))
            )
            shape != null -> BotMark(shape, color ?: if (shapeId == "pumpkin") "orange" else null, size)
            !emoji.isNullOrBlank() -> Text(emoji, fontSize = (size.value * 0.55f).sp)
            platform != null -> PlatformIcon(platform, size * 0.72f)
            else -> Text(row.title.take(1), fontSize = (size.value * 0.45f).sp, color = palette.textPrimary)
        }
        row.status?.let { status ->
            Box(
                Modifier.align(Alignment.BottomEnd).offset(1.5.dp, 1.5.dp).size(9.dp).clip(CircleShape)
                    .background(status.dotColor()).border(1.8.dp, palette.surface, CircleShape)
            )
        }
    }
}
