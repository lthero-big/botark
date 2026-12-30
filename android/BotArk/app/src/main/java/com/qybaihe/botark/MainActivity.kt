package com.qybaihe.botark

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color as AndroidColor
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ChatBubble
import androidx.compose.material.icons.rounded.Groups
import androidx.compose.material.icons.rounded.Sensors
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material3.Icon
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.service.BotArkDeepLink
import com.qybaihe.botark.service.HubOAuthPkce
import com.qybaihe.botark.service.LocalNotificationPoster
import com.qybaihe.botark.service.LockedDeepLinkDecision
import com.qybaihe.botark.service.LockedDeepLinkGate
import com.qybaihe.botark.service.VisibleScreen
import com.qybaihe.botark.service.classifyBotArkDeepLink
import com.qybaihe.botark.ui.screens.AddBotPickerSheet
import com.qybaihe.botark.ui.screens.AddHermesDialog
import com.qybaihe.botark.ui.screens.AddStandaloneWebBotSheet
import com.qybaihe.botark.ui.screens.ApprovalsScreen
import com.qybaihe.botark.ui.screens.BotListScreen
import com.qybaihe.botark.ui.screens.ChatScreen
import com.qybaihe.botark.ui.screens.CreateRoomSheet
import com.qybaihe.botark.ui.screens.RoomChatScreen
import com.qybaihe.botark.ui.screens.RoomsScreen
import com.qybaihe.botark.ui.screens.StandaloneWebScreen
import com.qybaihe.botark.ui.screens.SyncSettingsScreen
import com.qybaihe.botark.ui.screens.ACTIVE_HUB
import com.qybaihe.botark.ui.screens.HubDirectory
import com.qybaihe.botark.ui.screens.HubManagementActions
import com.qybaihe.botark.ui.screens.rememberComposerTemplates
import com.qybaihe.botark.ui.screens.selectedHub
import com.qybaihe.botark.ui.screens.rememberHubHome
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import com.qybaihe.botark.ui.theme.ArkColors
import com.qybaihe.botark.ui.theme.ArkMonoFamily
import com.qybaihe.botark.ui.theme.ArkSansFamily
import androidx.compose.ui.tooling.preview.Preview
import com.qybaihe.botark.viewmodel.BotArkUiState
import com.qybaihe.botark.ui.theme.BotArkTheme
import com.qybaihe.botark.viewmodel.BotArkViewModel
import kotlinx.coroutines.launch

enum class MainTab(val label: String, val icon: ImageVector) {
    CHATS(tr("对话"), Icons.Rounded.ChatBubble),
    ROOMS(tr("协作群"), Icons.Rounded.Groups),
    APPROVALS(tr("审批"), Icons.Rounded.VerifiedUser),
    SYNC(tr("同步"), Icons.Rounded.Sensors)
}


internal object ServerEntry {
    val tab = MainTab.SYNC
    const val expandPanel = true
}

class MainActivity : ComponentActivity() {
    private var unlocked = false
    private var locked by mutableStateOf(false)
    private var auth: android.os.CancellationSignal? = null
    private val lockedDeepLinkGate = LockedDeepLinkGate<Intent>(
        oauthStateMatcher = { incomingState ->
            runCatching {
                val pending = com.qybaihe.botark.service.SecureVault(application).loadPendingOAuth()
                pending != null && HubOAuthPkce.constantTimeEquals(pending.appState, incomingState)
            }.getOrDefault(false)
        }
    )

    override fun onStop() {
        if (unlocked && android.os.Build.VERSION.SDK_INT >= 30 &&
            com.qybaihe.botark.service.SecureVault(application).prefs.getBoolean("lock", false)) {
            auth?.cancel()
            locked = true
        }
        super.onStop()
    }

    private fun authenticate() {
        if (android.os.Build.VERSION.SDK_INT < 30) return
        val signal = android.os.CancellationSignal()
        auth?.cancel()
        auth = signal
        val flags = android.hardware.biometrics.BiometricManager.Authenticators.BIOMETRIC_STRONG or
            android.hardware.biometrics.BiometricManager.Authenticators.DEVICE_CREDENTIAL
        android.hardware.biometrics.BiometricPrompt.Builder(this)
            .setTitle("解锁 BotArk").setAllowedAuthenticators(flags).build()
            .authenticate(signal, mainExecutor, object : android.hardware.biometrics.BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: android.hardware.biometrics.BiometricPrompt.AuthenticationResult) {
                    if (auth === signal && !signal.isCanceled) {
                        locked = false
                        lockedDeepLinkGate.consumeOnUnlockSucceeded()?.let { pendingIntent ->
                            setIntent(pendingIntent)
                            handleIncomingIntent(pendingIntent)
                        }
                    }
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    if (auth === signal) {
                        lockedDeepLinkGate.onUnlockCancelledOrFailed()
                    }
                }

                override fun onAuthenticationFailed() {
                    if (auth === signal) {
                        lockedDeepLinkGate.onUnlockCancelledOrFailed()
                    }
                }
            })
    }
    private val viewModel: BotArkViewModel by viewModels()
    private lateinit var notificationPoster: LocalNotificationPoster

    private val navReducer = NotificationNavReducer()
    private val navEventState = mutableStateOf<NotificationNavEvent?>(null)
    private val messageEvent = mutableStateOf<Pair<Long, String>?>(null)
    private val oauthCallbackState = mutableStateOf<Pair<Long, String>?>(null)
    private val notifPermissionGranted = mutableStateOf(false)

    private val foregroundObserver = LifecycleEventObserver { _, event ->
        when (event) {
            Lifecycle.Event.ON_RESUME -> viewModel.onAppForegrounded()
            Lifecycle.Event.ON_PAUSE -> viewModel.onAppBackgrounded()
            else -> Unit
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        try {
            com.qybaihe.botark.service.SecureVault(application).prepare()
            unlocked = true
            locked = android.os.Build.VERSION.SDK_INT >= 30 &&
                com.qybaihe.botark.service.SecureVault(application).prefs.getBoolean("lock", false)
        } catch (_: Exception) {
            android.app.AlertDialog.Builder(this)
                .setTitle("安全存储无法解锁")
                .setMessage("请先解锁设备后重试。若密钥已损坏，可重置本机加密数据并重新配对。重置会删除本机凭据、缓存和未发送消息。")
                .setPositiveButton("重试") { _, _ -> recreate() }
                .setNegativeButton("退出") { _, _ -> finish() }
                .setNeutralButton("重置…") { _, _ ->
                    android.app.AlertDialog.Builder(this)
                        .setMessage("确认永久删除本机加密数据？")
                        .setPositiveButton("删除并重新配对") { _, _ ->
                            lockedDeepLinkGate.clear()
                            com.qybaihe.botark.ui.screens.HubDirectory.reset()
                            com.qybaihe.botark.service.SecureVault.reset(application)
                            intent = android.content.Intent()
                            recreate()
                        }.setNegativeButton("取消") { _, _ -> finish() }.setCancelable(false).show()
                }.setCancelable(false).show()
            return
        }
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.auto(AndroidColor.TRANSPARENT, AndroidColor.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.auto(AndroidColor.TRANSPARENT, AndroidColor.TRANSPARENT)
        )
        notificationPoster = LocalNotificationPoster(this)
        notificationPoster.ensureChannels()
        notifPermissionGranted.value = notificationPoster.hasPermission()
        lifecycle.addObserver(foregroundObserver)
        dispatchOrQueueIntent(intent)

        setContent {
            BotArkTheme {
                if (locked) {
                    androidx.compose.material3.Button(onClick = { authenticate() }) {
                        androidx.compose.material3.Text("解锁 BotArk")
                    }
                } else BotArkRoot(
                    viewModel = viewModel,
                    navEvent = navEventState.value,
                    messageEvent = messageEvent.value,
                    consumeMessage = { messageEvent.value = null },
                    oauthCallbackEvent = oauthCallbackState.value,
                    onConsumeOAuthCallback = { oauthCallbackState.value = null },
                    notificationPermissionGranted = notifPermissionGranted.value,
                    onNotificationPermissionResult = { granted -> notifPermissionGranted.value = granted }
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        dispatchOrQueueIntent(intent)
    }

    override fun onDestroy() {
        auth?.cancel()
        auth = null
        lockedDeepLinkGate.clear()
        lifecycle.removeObserver(foregroundObserver)
        super.onDestroy()
    }

    private fun dispatchOrQueueIntent(intent: Intent?) {
        if (intent == null) return
        if (isMessageIntent(intent)) {
            if (unlocked) {
                setIntent(intent)
                handleIncomingIntent(intent)
            }
            return
        }
        val result = lockedDeepLinkGate.onIncoming(
            rawUri = intent.dataString,
            payload = intent,
            vaultUnlocked = unlocked,
            appLocked = locked
        )
        if (result.decision == LockedDeepLinkDecision.DISPATCH_NOW && result.payload != null) {
            setIntent(result.payload)
            handleIncomingIntent(result.payload)
        }
    }

    private fun emitNav(tab: String?, botId: String? = null, roomId: String? = null) {
        navReducer.reduce(tab, botId, roomId)?.let { navEventState.value = it }
    }

    private fun isMessageIntent(intent: Intent): Boolean {
        if (intent.action != Intent.ACTION_VIEW) return false
        val data = intent.data ?: return false
        return when (data.scheme?.lowercase()) {
            "https" -> true
            "botark" -> data.host == "c"
            else -> false
        }
    }

    private fun handleIncomingIntent(intent: Intent?) {
        if (intent == null) return
        if (isMessageIntent(intent)) {
            messageEvent.value = System.nanoTime() to intent.dataString.orEmpty().take(2049)
            return
        }
        val data = intent.data
        when (val link = classifyBotArkDeepLink(data?.toString())) {
            is BotArkDeepLink.Pair -> viewModel.pair(link.rawUri)
            is BotArkDeepLink.OAuthCallback -> oauthCallbackState.value = System.nanoTime() to link.rawUri
            BotArkDeepLink.Unknown -> Unit
        }
        intent.getStringExtra(EXTRA_NOTIF_TAB)?.let { tab ->
            emitNav(
                tab = tab,
                botId = intent.getStringExtra(EXTRA_NOTIF_BOT_ID),
                roomId = intent.getStringExtra(EXTRA_NOTIF_ROOM_ID)
            )
        }
        if (BuildConfig.DEBUG) {
            intent.getStringExtra("pair_uri")?.takeIf { it.isNotBlank() }?.let { uri ->
                viewModel.pair(uri)
            }
            intent.getStringExtra("open_bot")?.takeIf { it.isNotBlank() }?.let { botId ->
                emitNav(NotificationNavReducer.TAB_CHATS, botId = botId)
            } ?: intent.getStringExtra("open_room")?.takeIf { it.isNotBlank() }?.let { roomId ->
                emitNav(NotificationNavReducer.TAB_ROOMS, roomId = roomId)
            } ?: intent.getStringExtra("open_tab")?.let { tab ->
                emitNav(tab)
            }
        }
    }

    companion object {
        const val EXTRA_NOTIF_TAB = "botark.notif.tab"
        const val EXTRA_NOTIF_BOT_ID = "botark.notif.bot_id"
        const val EXTRA_NOTIF_ROOM_ID = "botark.notif.room_id"
        const val NOTIF_TAB_APPROVALS = NotificationNavReducer.TAB_APPROVALS
        const val NOTIF_TAB_CHATS = NotificationNavReducer.TAB_CHATS
        const val NOTIF_TAB_ROOMS = NotificationNavReducer.TAB_ROOMS
        const val NOTIF_PREFS = "botark_notifications"
        const val PREF_ASKED_POST_NOTIFICATIONS = "asked_post_notifications"
    }
}

private fun NavTab.toMainTab(): MainTab = when (this) {
    NavTab.CHATS -> MainTab.CHATS
    NavTab.ROOMS -> MainTab.ROOMS
    NavTab.APPROVALS -> MainTab.APPROVALS
    NavTab.SYNC -> MainTab.SYNC
}

@Composable
private fun RequestNotificationPermissionEffect(
    shouldRequest: Boolean,
    alreadyGranted: Boolean,
    onResult: (Boolean) -> Unit
) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    val context = androidx.compose.ui.platform.LocalContext.current
    val prefs = remember(context) {
        context.getSharedPreferences(MainActivity.NOTIF_PREFS, android.content.Context.MODE_PRIVATE)
    }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        onResult(granted)
    }
    LaunchedEffect(shouldRequest) {
        if (!shouldRequest) return@LaunchedEffect
        val granted = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
        if (granted) {
            onResult(true)
            return@LaunchedEffect
        }
        // Persist across rotation / process recreation so the system prompt is shown at most once.
        val alreadyAsked = prefs.getBoolean(MainActivity.PREF_ASKED_POST_NOTIFICATIONS, false)
        if (!alreadyGranted && !alreadyAsked) {
            prefs.edit().putBoolean(MainActivity.PREF_ASKED_POST_NOTIFICATIONS, true).apply()
            launcher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
}

@Composable
private fun BotArkRoot(
    viewModel: BotArkViewModel,
    navEvent: NotificationNavEvent?,
    messageEvent: Pair<Long, String>?,
    consumeMessage: () -> Unit,
    oauthCallbackEvent: Pair<Long, String>?,
    onConsumeOAuthCallback: () -> Unit,
    notificationPermissionGranted: Boolean,
    onNotificationPermissionResult: (Boolean) -> Unit
) {
    val palette = ArkColors.current
    val state by viewModel.uiState.collectAsState()
    val commandSnackbar = remember { SnackbarHostState() }

    RequestNotificationPermissionEffect(
        shouldRequest = state.pairedDesktop != null || state.hasStandaloneBots,
        alreadyGranted = notificationPermissionGranted,
        onResult = onNotificationPermissionResult
    )

    var confirm by remember { mutableStateOf<(() -> Unit)?>(null) }
    confirm?.let { action ->
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { confirm = null },
            title = { androidx.compose.material3.Text("确认提交当前审批决定？") },
            text = { androidx.compose.material3.Text("提交后可能立即执行操作，请核对来源与权限。") },
            confirmButton = { androidx.compose.material3.TextButton(onClick = { confirm = null; action() }) {
                androidx.compose.material3.Text("确认提交")
            } },
            dismissButton = { androidx.compose.material3.TextButton(onClick = { confirm = null }) {
                androidx.compose.material3.Text("取消")
            } }
        )
    }
    var expandHub by remember { mutableStateOf(false) }
    var currentTab by remember { mutableStateOf(MainTab.CHATS) }
    var activeBotId by remember { mutableStateOf<String?>(null) }
    var activeRoomId by remember { mutableStateOf<String?>(null) }
    val connectServer: () -> Unit = {
        expandHub = ServerEntry.expandPanel
        currentTab = ServerEntry.tab
    }
    val composerTemplates = rememberComposerTemplates(
        desktop = state.promptTemplates,
        active = activeBotId != null || activeRoomId != null
    )
    var openHubRoom by remember { mutableStateOf<String?>(null) }
    var hubHomeRefreshTick by remember { mutableStateOf(0) }
    val hubHome = rememberHubHome(
        visible = currentTab == MainTab.CHATS,
        active = currentTab == MainTab.CHATS && activeBotId == null,
        refreshSignal = hubHomeRefreshTick
    )
    val appContext = androidx.compose.ui.platform.LocalContext.current.applicationContext
    val snackbarScope = androidx.compose.runtime.rememberCoroutineScope()
    suspend fun <T> withSelectedHubClient(block: (com.qybaihe.botark.service.HubClient) -> T): T {
        val expectedProfileKey = hubHome.hub?.profile?.key
        return withContext(Dispatchers.IO) {
            val vault = com.qybaihe.botark.service.SecureVault(appContext)
            val client = selectedHub(
                HubDirectory.load(vault),
                vault.prefs.getString(ACTIVE_HUB, null)
            ) ?: throw IllegalArgumentException(tr("请先登录服务器账号。"))
            if (expectedProfileKey == null || client.state.profile.key != expectedProfileKey) {
                throw IllegalArgumentException(tr("当前服务器账号已切换，请刷新列表后重试。"))
            }
            block(client)
        }
    }
    val hubManagementActions = remember(appContext, hubHome.hub?.profile?.key) {
        HubManagementActions(
            onRenameBot = { route, name, expectedVersion ->
                withSelectedHubClient { it.renameBot(route, name, expectedVersion) }
            },
            onMoveBotToGroup = { route, groupId, expectedVersion ->
                withSelectedHubClient { it.moveBotToGroup(route, groupId, expectedVersion) }
            },
            onCreateBotGroup = { name, creationKey ->
                withSelectedHubClient { it.createBotGroup(name, creationKey) }
            },
            onRenameBotGroup = { groupId, name, expectedVersion ->
                withSelectedHubClient { it.renameBotGroup(groupId, name, expectedVersion) }
            },
            onDeleteBotGroup = { groupId ->
                withSelectedHubClient { it.deleteBotGroup(groupId) }
            },
            onReorderBotGroups = { orders ->
                withSelectedHubClient { it.reorderBotGroups(orders) }
            },
            onSetBotPinned = { route, pinned ->
                withSelectedHubClient { it.setBotPinned(route, pinned) }
            },
            onRevokeMainSessionAuth = { route ->
                withSelectedHubClient { it.revokeMainSessionDirectDmAuth(route) }
            }
        )
    }
    var showCreateRoom by remember { mutableStateOf(false) }
    var showAddHermes by remember { mutableStateOf(false) }
    var showAddPicker by remember { mutableStateOf(false) }
    var pendingWebPlatform by remember { mutableStateOf<PlatformId?>(null) }

    val handlePickPlatform: (PlatformId) -> Unit = { platform ->
        // Orca is desktop-configured and synced to the phone; it is excluded
        // from the standalone picker and must never start a phone-side add flow.
        if (platform == PlatformId.ORCA) {
            // no-op
        } else if (platform == PlatformId.HERMES) {
            showAddHermes = true
        } else {
            pendingWebPlatform = platform
        }
    }

    // Keyed on the whole event (including its monotonic nonce) so tapping a second
    // notification with the same target still navigates after the user switched tabs.
    LaunchedEffect(navEvent) {
        val event = navEvent ?: return@LaunchedEffect
        currentTab = event.target.tab.toMainTab()
        activeBotId = event.target.botId
        activeRoomId = event.target.roomId
    }
    LaunchedEffect(oauthCallbackEvent, messageEvent) {
        if (oauthCallbackEvent != null || messageEvent != null) {
            activeBotId = null
            activeRoomId = null
            expandHub = true
            currentTab = MainTab.SYNC
        }
    }
    LaunchedEffect(currentTab, activeBotId, activeRoomId) {
        val visible: VisibleScreen = when {
            activeBotId != null && currentTab == MainTab.CHATS -> VisibleScreen.BotChat(activeBotId!!)
            activeRoomId != null && currentTab == MainTab.ROOMS -> VisibleScreen.RoomChat(activeRoomId!!)
            currentTab == MainTab.APPROVALS -> VisibleScreen.Approvals
            else -> VisibleScreen.Other
        }
        viewModel.setVisibleScreen(visible)
    }
    LaunchedEffect(viewModel) {
        viewModel.commandErrors.collect { commandSnackbar.showSnackbar(it) }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(palette.canvas)
            .statusBarsPadding()
            .navigationBarsPadding()
    ) {
        if (activeBotId != null && currentTab == MainTab.CHATS) {
            val activeBot = state.snapshot.bots.firstOrNull { it.id == activeBotId }
            if (activeBot?.isStandaloneWeb == true) {
                StandaloneWebScreen(
                    state = state,
                    botId = activeBotId!!,
                    onBack = { activeBotId = null },
                    onRemoveBot = { viewModel.removeStandaloneBot(it) }
                )
            } else {
                ChatScreen(
                    state = state.copy(promptTemplates = composerTemplates),
                    botId = activeBotId!!,
                    onBack = { activeBotId = null },
                    onSend = { bot, text, attachments -> viewModel.sendMessage(bot, text, attachments) },
                    onStop = { bot -> viewModel.stopGeneration(bot) },
                    onNewSession = { bot -> viewModel.startNewSession(bot) },
                    onDecideApproval = { item, dec -> confirm = { viewModel.decideApproval(item, dec) } },
                    onExportTranscript = { id, format, onResult ->
                        viewModel.exportBotTranscript(id, format, onResult)
                    }
                )
            }
        } else if (activeRoomId != null && currentTab == MainTab.ROOMS) {
            RoomChatScreen(
                state = state.copy(promptTemplates = composerTemplates),
                roomId = activeRoomId!!,
                onBack = { activeRoomId = null },
                onSend = { roomId, text -> viewModel.sendRoomMessage(roomId, text) },
                onStop = { roomId -> viewModel.stopRoom(roomId) },
                onOpenRoom = { parentId -> activeRoomId = parentId },
                onSendConclusion = { roomId, messageId, onSent ->
                    viewModel.sendConclusionToParent(roomId, messageId, onSent)
                },
                onExportTranscript = { id, format, onResult ->
                    viewModel.exportRoomTranscript(id, format, onResult)
                }
            )
        } else {
            when (currentTab) {
                MainTab.CHATS -> BotListScreen(
                    hasHub = if (state.snapshot.bots.isEmpty()) hasSavedHub() else null,
                    onConnectServer = connectServer,
                    state = state,
                    onOpenBot = { activeBotId = it },
                    onOpenAddPicker = { showAddPicker = true },
                    onPickPlatform = handlePickPlatform,
                    onReconnect = { viewModel.reconnectDesktop() },
                    onOpenRoom = { roomId ->
                        activeBotId = null
                        currentTab = MainTab.ROOMS
                        activeRoomId = roomId
                    },
                    onStopLiveRun = { viewModel.stopLiveRun(it) },
                    hub = hubHome,
                    onOpenHubRoom = { room ->
                        openHubRoom = room
                        connectServer()
                    },
                    onNoChat = {
                        snackbarScope.launch {
                            commandSnackbar.showSnackbar(tr("该 Bot 当前暂不可直聊，请检查桌面节点或授权状态。"))
                        }
                    },
                    onCreateDirectDm = { bot ->
                        withSelectedHubClient { it.openDirectDm(bot.route, title = bot.name) }
                    },
                    onDirectDmNotice = { msg ->
                        snackbarScope.launch {
                            commandSnackbar.showSnackbar(msg)
                        }
                    },
                    onHubInvalidated = { hubHomeRefreshTick++ },
                    hubManagementActions = hubManagementActions
                )
                MainTab.ROOMS -> RoomsScreen(
                    state = state,
                    onOpenRoom = { activeRoomId = it },
                    onConnectServer = connectServer,
                    onReconnect = { viewModel.reconnectDesktop() },
                    onOpenCreateRoom = { showCreateRoom = true },
                    onOpenBot = { botId ->
                        activeRoomId = null
                        currentTab = MainTab.CHATS
                        activeBotId = botId
                    },
                    onStopLiveRun = { viewModel.stopLiveRun(it) }
                )
                MainTab.APPROVALS -> ApprovalsScreen(
                    state = state,
                    onDecide = { item, dec -> confirm = { viewModel.decideApproval(item, dec) } },
                    onDecideDecision = { decision, option -> confirm = { viewModel.decideDecision(decision, option) } },
                    onSubmitSecret = { decision, option, value, scope -> viewModel.decideDecision(decision, option, value, scope) }
                )
                MainTab.SYNC -> SyncSettingsScreen(
                    expandHub = expandHub,
                    state = state,
                    messageEvent = messageEvent, consumeMessage = consumeMessage,
                    pendingOAuthCallbackUri = oauthCallbackEvent?.second,
                    onConsumeOAuthCallback = onConsumeOAuthCallback,
                    openRoom = openHubRoom, onRoomOpened = { openHubRoom = null },
                    onReconnect = { viewModel.reconnectDesktop() },
                    onUnpair = { viewModel.unpairDesktop() },
                    onOpenAddHermes = { showAddHermes = true },
                    onImportBundle = { bytes, key -> viewModel.importOfflineBundle(bytes, key) },
                    onWipeAll = { viewModel.wipeAllLocalData() }
                )
            }
        }

        // Signature Floating Obsidian Capsule Dock (smoothly hides inside Chat/Web for edge-to-edge immersion!)
        AnimatedVisibility(
            visible = activeBotId == null && activeRoomId == null,
            enter = fadeIn() + slideInVertically { it / 2 },
            exit = fadeOut() + slideOutVertically { it / 2 },
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(bottom = 12.dp)
        ) {
            FloatingObsidianDock(
                currentTab = currentTab,
                pendingApprovals = state.inboxBadgeCount,
                onSelect = { tab ->
                    activeBotId = null
                    activeRoomId = null
                    expandHub = false
                    currentTab = tab
                }
            )
        }
        SnackbarHost(
            hostState = commandSnackbar,
            modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = if (activeBotId == null && activeRoomId == null) 72.dp else 0.dp)
        )
    }

    if (showCreateRoom) {
        CreateRoomSheet(
            state = state,
            onCreate = { title, goal, memberIds, mode, turnLimit, clientRequestId, _, onError ->
                viewModel.createRoom(
                    title = title,
                    goal = goal,
                    memberIds = memberIds,
                    mode = mode,
                    turnLimit = turnLimit,
                    clientRequestId = clientRequestId,
                    onSuccess = { roomId ->
                        showCreateRoom = false
                        currentTab = MainTab.ROOMS
                        activeRoomId = roomId
                    },
                    onError = onError
                )
            },
            onDismiss = { if (!state.creatingRoom) showCreateRoom = false }
        )
    }

    if (showAddHermes) {
        AddHermesDialog(
            onAdd = { name, url, key, model ->
                viewModel.addStandaloneHermes(name, url, key, model)
            },
            onDismiss = { showAddHermes = false }
        )
    }

    if (showAddPicker) {
        AddBotPickerSheet(
            onPickPlatform = handlePickPlatform,
            onDismiss = { showAddPicker = false }
        )
    }

    pendingWebPlatform?.let { platform ->
        AddStandaloneWebBotSheet(
            platform = platform,
            onCreate = { name ->
                val created = viewModel.addStandaloneWebBot(platformId = platform, name = name)
                currentTab = MainTab.CHATS
                activeBotId = created.id
            },
            onDismiss = { pendingWebPlatform = null }
        )
    }
}

@Composable
private fun FloatingObsidianDock(
    currentTab: MainTab,
    pendingApprovals: Int,
    onSelect: (MainTab) -> Unit
) {
    val palette = ArkColors.current

    Row(
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .shadow(18.dp, CircleShape, ambientColor = Color.Black.copy(alpha = 0.28f))
            .clip(CircleShape)
            .background(palette.obsidian.copy(alpha = 0.96f))
            .border(0.8.dp, Color.White.copy(alpha = 0.11f), CircleShape)
            .padding(5.dp)
    ) {
        MainTab.entries.forEach { tab ->
            val active = currentTab == tab
            val badge = if (tab == MainTab.APPROVALS) pendingApprovals else 0

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier
                    .height(40.dp)
                    .clip(CircleShape)
                    .background(if (active) palette.porcelain else Color.Transparent)
                    .clickable { onSelect(tab) }
                    .padding(horizontal = if (active) 16.dp else 14.dp)
            ) {
                Box(contentAlignment = Alignment.TopEnd) {
                    Icon(
                        imageVector = tab.icon,
                        contentDescription = tab.label,
                        tint = if (active) palette.obsidian else Color.White.copy(alpha = 0.68f),
                        modifier = Modifier.size(16.dp)
                    )
                    if (badge > 0) {
                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .offset(x = 7.dp, y = (-5).dp)
                                .size(14.dp)
                                .clip(CircleShape)
                                .background(palette.amber)
                        ) {
                            Text(
                                text = if (badge > 9) "9+" else badge.toString(),
                                fontSize = 8.5.sp,
                                fontFamily = ArkMonoFamily,
                                fontWeight = FontWeight.Bold,
                                color = Color.White
                            )
                        }
                    }
                }
                if (active) {
                    Text(
                        text = tab.label,
                        fontSize = 12.5.sp,
                        fontFamily = ArkSansFamily,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.obsidian,
                        maxLines = 1
                    )
                }
            }
        }
    }
}

@Composable
private fun hasSavedHub(): Boolean? {
    val context = androidx.compose.ui.platform.LocalContext.current.applicationContext
    return androidx.compose.runtime.produceState<Boolean?>(null, context) {
        value = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
            com.qybaihe.botark.service.SecureVault(context).prefs.all.keys.any { it.startsWith("hub:") }
        }
    }.value
}

@Preview(widthDp = 375, heightDp = 812, locale = "zh")
@Preview(widthDp = 390, heightDp = 844, locale = "zh")
@Composable
private fun FirstLaunchPreview() {
    BotArkTheme(darkTheme = false) {
        Box(Modifier.fillMaxSize()) {
            BotListScreen(
                hasHub = false, onConnectServer = {}, state = BotArkUiState(), onOpenBot = {},
                onOpenAddPicker = {}, onPickPlatform = {}, onReconnect = {}
            )
            Box(Modifier.align(Alignment.BottomCenter).padding(bottom = 12.dp)) {
                FloatingObsidianDock(MainTab.CHATS, 0) {}
            }
        }
    }
}
