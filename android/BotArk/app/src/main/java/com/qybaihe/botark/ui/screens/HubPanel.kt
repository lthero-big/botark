package com.qybaihe.botark.ui.screens

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.qybaihe.botark.BuildConfig
import com.qybaihe.botark.model.filterPromptTemplates
import com.qybaihe.botark.model.parseSlashQuery
import com.qybaihe.botark.service.*
import com.qybaihe.botark.tr
import com.qybaihe.botark.ui.components.PendingTemplateFill
import com.qybaihe.botark.ui.components.PromptTemplateFillDialog
import com.qybaihe.botark.ui.components.PromptTemplateSlashPopup
import com.qybaihe.botark.ui.components.buildTemplateInsertion
import com.qybaihe.botark.ui.components.resolveTemplateVariables
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*

internal const val ACTIVE_HUB = "activeHubKey"

internal fun selectedHub(clients: List<HubClient>, key: String?) =
    clients.singleOrNull { it.state.profile.key == key }

internal enum class StreamSyncAction { NONE, SYNC_ROOM, REFRESH_CONFIG, SYNC_ROOM_AND_REFRESH_CONFIG }

/**
 * Resolves the required sync action for a signal dequeued from the CONFLATED stream channel.
 * Consumes `roomDirty` on `RELAY_PROGRESS` as well so streaming heartbeats never starve pending
 * `EVENT` room syncs.
 */
internal fun consumeStreamSyncAction(signal: StreamSignal?, roomDirty: AtomicBoolean): StreamSyncAction = when (signal) {
    StreamSignal.RELAY_PROGRESS ->
        if (roomDirty.getAndSet(false)) StreamSyncAction.SYNC_ROOM else StreamSyncAction.NONE
    StreamSignal.CONFIG_CHANGED ->
        if (roomDirty.getAndSet(false)) StreamSyncAction.SYNC_ROOM else StreamSyncAction.REFRESH_CONFIG
    StreamSignal.EVENT, null -> {
        roomDirty.set(false)
        StreamSyncAction.SYNC_ROOM
    }
    else -> StreamSyncAction.NONE
}

/**
 * Conflated stream-signal resolver tracking both room message events (`roomDirty`) and config/bot
 * authorization updates (`configDirty`, `RHEA-946` P2-2) so a `CONFIG_CHANGED` revocation signal is
 * never starved by concurrent `EVENT` or `RELAY_PROGRESS` frames.
 */
internal fun consumeStreamSyncAction(
    signal: StreamSignal?,
    roomDirty: AtomicBoolean,
    configDirty: AtomicBoolean
): StreamSyncAction {
    val needConfig = configDirty.getAndSet(false) || signal == StreamSignal.CONFIG_CHANGED
    return when (signal) {
        StreamSignal.RELAY_PROGRESS -> {
            val needRoom = roomDirty.getAndSet(false)
            when {
                needRoom && needConfig -> StreamSyncAction.SYNC_ROOM_AND_REFRESH_CONFIG
                needRoom -> StreamSyncAction.SYNC_ROOM
                needConfig -> StreamSyncAction.REFRESH_CONFIG
                else -> StreamSyncAction.NONE
            }
        }
        StreamSignal.CONFIG_CHANGED ->
            if (roomDirty.getAndSet(false)) StreamSyncAction.SYNC_ROOM_AND_REFRESH_CONFIG
            else StreamSyncAction.REFRESH_CONFIG
        StreamSignal.EVENT, null -> {
            roomDirty.set(false)
            if (needConfig) StreamSyncAction.SYNC_ROOM_AND_REFRESH_CONFIG
            else StreamSyncAction.SYNC_ROOM
        }
        else -> StreamSyncAction.NONE
    }
}

/**
 * Cold-start & unauthorized fail-closed composer guard (`RHEA-946` P2-1):
 * Blocks sending in a Grok DM both when `botList` reports `MAIN_SESSION_AUTH_REQUIRED` and when
 * `dmBot == null` (before `refreshBots()` confirms cloud vs authorized local owner_only).
 */
internal fun isMainSessionDmComposerBlocked(
    dmPreview: JsonObject?,
    dmRoute: BotRoute?,
    dmBot: HubBot?
): Boolean {
    if (dmBot?.directDmStatus() == DirectDmStatus.MAIN_SESSION_AUTH_REQUIRED) return true
    if (dmPreview?.string("kind") == "dm" &&
        dmRoute != null &&
        dmBot == null &&
        requiresMainSessionForDirectDm(dmRoute.provider)
    ) {
        return true
    }
    return false
}

/**
 * Group mention picker guard (`RHEA-946` P2-1 / `RHEA-947` N4):
 * - Excludes confirmed local main-session Grok Bots;
 * - Excludes unknown Grok routes on cold start (`botListLoaded == false`) or for own-account routes;
 * - When `botList` is loaded, allows foreign members' unknown Grok routes in shared groups to be
 *   evaluated by the Hub instead of misblocking colleagues' cloud Grok bots.
 */
internal fun isGroupMentionExcludedForMainSession(
    isGroupRoom: Boolean,
    route: BotRoute,
    knownBot: HubBot?,
    botListLoaded: Boolean = false,
    ownAccountId: String? = null
): Boolean {
    if (!isGroupRoom) return false
    if (knownBot != null) return knownBot.isLocalMainSessionBot()
    if (!requiresMainSessionForDirectDm(route.provider)) return false
    return !botListLoaded || ownAccountId == null || route.account == ownAccountId
}

/**
 * Composer input enablement guard (`RHEA-950` F3):
 * Keeps text input consistent with the send button by disabling composition on read-only devices
 * (`syncWrite == false`), blocked hubs, busy transitions, and unauthorized main-session DMs.
 */
internal fun isRoomComposerInputEnabled(
    busy: Boolean,
    isMainSessionBlocked: Boolean,
    hubBlocked: Boolean,
    syncWrite: Boolean?
): Boolean = !busy && !isMainSessionBlocked && !hubBlocked && syncWrite != false

/**
 * Pure guard deciding whether the UI may auto-restore an isolated rejected draft (`RHEA-954` P1).
 * Strictly returns `false` while `busy == true` so the main thread never blocks waiting on
 * `@Synchronized HubClient.sync()` or races with the send coroutine's post-sync draft restore.
 */
internal fun shouldAutoRestoreRejectedDraft(
    currentText: String,
    isBlocked: Boolean,
    busy: Boolean
): Boolean = !busy && !isBlocked && currentText.isBlank()

/**
 * Restores an isolated rejected draft (or structured batch) into the room composer only when not
 * busy, not blocked, and the user has not already started typing a new draft (`RHEA-948` R3 / `RHEA-954` P1).
 */
internal fun <T> restoreRejectedDraftIfAllowed(
    currentText: String,
    isBlocked: Boolean,
    busy: Boolean = false,
    consume: () -> T?
): T? {
    if (!shouldAutoRestoreRejectedDraft(currentText, isBlocked, busy)) return null
    return consume()
}

internal fun restoreRejectedDraftTextIfEmpty(
    currentText: String,
    isBlocked: Boolean,
    busy: Boolean = false,
    consume: () -> String?
): String? = restoreRejectedDraftIfAllowed(currentText, isBlocked, busy, consume)

/**
 * Combines the primary sync/rejection notice with the partial-draft notice when additional whole
 * isolated drafts remain, avoiding clobbering the original rejection reason (`RHEA-954` P2-2).
 */
internal fun composePostSyncNoticeWithDraftBatch(
    primaryNotice: String,
    restoredBatch: RejectedDraftBatch?
): String {
    val partial = tr(PARTIAL_REJECTED_DRAFT_NOTICE)
    if (restoredBatch?.hasMore != true) return primaryNotice
    if (primaryNotice.isBlank() || primaryNotice == partial) return partial
    if (primaryNotice.contains(partial)) return primaryNotice
    return "$primaryNotice $partial"
}

/**
 * Updates the panel notice after an automatic draft batch restore (`RHEA-954` P2-2):
 * appends the partial-draft notice when more batches remain, and removes/clears it once the
 * final batch (`hasMore == false`) has been restored.
 */
internal fun updateNoticeAfterDraftRestore(
    currentNotice: String,
    hasMore: Boolean
): String {
    val partial = tr(PARTIAL_REJECTED_DRAFT_NOTICE)
    if (hasMore) {
        return when {
            currentNotice.isBlank() || currentNotice == partial -> partial
            currentNotice.contains(partial) -> currentNotice
            else -> "$currentNotice $partial"
        }
    }
    if (currentNotice == partial) return ""
    return currentNotice
        .replace(" $partial", "")
        .replace(partial, "")
        .trim()
}

/**
 * Runs a secondary Hub refresh (relay jobs / bot list) without swallowing fatal security or
 * cancellation exceptions (`CancellationException`, `Revoked`, `MustChangePassword`, `Unauthorized`,
 * `SSLException`).
 */
internal fun runNonFatalHubRefresh(block: () -> Unit) {
    try {
        block()
    } catch (e: CancellationException) {
        throw e
    } catch (e: Revoked) {
        throw e
    } catch (e: MustChangePassword) {
        throw e
    } catch (e: Unauthorized) {
        throw e
    } catch (e: javax.net.ssl.SSLException) {
        throw e
    } catch (_: HubRejected) {
        // Non-fatal server rejection on optional refresh; keep primary operation result.
    } catch (_: java.io.IOException) {
        // Transient network error on optional refresh; keep primary operation result.
    }
}

internal object HubDirectory {
    @Synchronized fun reset() = clients.clear()
    private val clients = mutableMapOf<String, HubClient>()
    internal val port = HttpsHub()
    @Synchronized fun load(vault: SecureVault): List<HubClient> {
        for (key in vault.prefs.all.keys.filter { it.startsWith("hub:") }) {
            clients.getOrPut(key) {
                val state = sanitizeHubState(Json.decodeFromString<HubState>(vault.prefs.getString(key, null)!!))
                require("hub:" + state.profile.key == key)
                val fresh = if (System.currentTimeMillis() - state.cachedAt in 0..86_400_000) state
                    else state.copy(history = emptyMap(), previews = JsonArray(emptyList()))
                create(vault, fresh)
            }
        }
        return clients.values.toList()
    }

    private fun create(vault: SecureVault, state: HubState): HubClient {
        val key = "hub:" + state.profile.key
        fun save(value: HubState) {
            check(vault.prefs.edit().putString(key, Json.encodeToString(value)).commit())
        }
        save(state)
        return HubClient(state, port, BuildConfig.VERSION_NAME, persist = ::save)
    }

    @Synchronized fun add(vault: SecureVault, profile: HubProfile): HubClient {
        val key = "hub:" + profile.key
        val old = clients[key]?.state
        // Changing the origin requires a fresh identity, never copy a token or pending message.
        require(old == null || (old.profile.endpointUrl == profile.endpointUrl && old.profile.workspace == profile.workspace))
        clients[key]?.let {
            it.rename(profile.displayName)
            return it
        }
        val client = create(vault, HubState(profile))
        clients[key] = client
        return client
    }

    @Synchronized fun upsertAuthenticated(vault: SecureVault, profile: HubProfile, state: HubState): HubClient {
        val key = "hub:" + profile.key
        val existing = clients[key]
        if (existing != null) {
            require(existing.state.profile.endpointUrl == profile.endpointUrl) {
                "更改域名需删除旧配置并重新登录。"
            }
            val mergedProfile = existing.state.profile.copy(displayName = profile.displayName)
            existing.replaceState(state.copy(profile = mergedProfile))
            return existing
        }
        val client = create(vault, state.copy(profile = profile))
        clients[key] = client
        return client
    }

    @Synchronized fun delete(vault: SecureVault, client: HubClient) {
        val key = "hub:" + client.state.profile.key
        synchronized(client) {
            check(client.state.queue.isEmpty() && clients[key] === client)
            check(vault.prefs.edit().remove(key).commit())
            clients.remove(key)
        }
    }
}

internal fun hubPanelOverviewState(
    loaded: Boolean,
    client: HubClient?,
    stale: Boolean = false
): HubHomeState {
    if (!loaded) return HubHomeState(loaded = false)
    if (client == null) return HubHomeState(loaded = true)
    val state = client.state
    if (state.grant == null || state.mustChangePassword) {
        return initialHubHomeState(client) ?: HubHomeState(loaded = true)
    }
    return HubHomeState(
        loaded = true,
        hub = state,
        notice = if (state.blocked) tr("服务器身份或协议版本不兼容，已停止收发。") else null,
        stale = stale || state.blocked
    )
}

/**
 * Binds [HubClient] state/auth observers for `HubPanel` with a sub-frame switch/dispose guard
 * (`RHEA-810` P2): an in-flight callback from a previously selected client cannot overwrite the
 * active SYNC overview after switching accounts, disconnecting, or disposing the effect.
 */
internal fun bindActiveHubOverviewObservers(
    loaded: Boolean,
    currentClient: HubClient,
    isCurrentSelected: () -> Boolean,
    isSyncFailed: () -> Boolean,
    dispatch: (() -> Unit) -> Unit,
    onStateChanged: (HubHomeState) -> Unit
): AutoCloseable {
    val active = AtomicBoolean(true)
    fun emitIfCurrent() {
        dispatch {
            if (active.get() && isCurrentSelected()) {
                onStateChanged(hubPanelOverviewState(loaded, currentClient, isSyncFailed()))
            }
        }
    }
    val stateObserver = currentClient.observeStateChange(::emitIfCurrent)
    val authObserver = currentClient.observeAuthInvalidation(::emitIfCurrent)
    return AutoCloseable {
        active.set(false)
        stateObserver.close()
        authObserver.close()
    }
}

@Composable
internal fun HubPanel(
    initiallyExpanded: Boolean,
    messageEvent: Pair<Long, String>? = null,
    consumeMessage: () -> Unit = {},
    pendingOAuthCallbackUri: String? = null,
    onConsumeOAuthCallback: () -> Unit = {},
    openRoom: String? = null,
    onRoomOpened: () -> Unit = {},
    onActiveHubStateChanged: (HubHomeState) -> Unit = {}
) {
    val hostContext = LocalContext.current
    val context = hostContext.applicationContext
    val vault = remember { SecureVault(context) }
    var clients by remember { mutableStateOf(emptyList<HubClient>()) }
    var selected by remember { mutableStateOf<HubClient?>(null) }
    var expanded by remember { mutableStateOf(false) }
    var loaded by remember { mutableStateOf(false) }
    var discovery by remember { mutableStateOf<HubDiscoveryResult?>(null) }
    var legacyManualEntry by remember { mutableStateOf(false) }
    var selfPairingResult by remember { mutableStateOf<PairingChallengeResult?>(null) }
    var showChangePasswordDialog by remember { mutableStateOf(false) }
    LaunchedEffect(vault) {
        val (saved, active) = withContext(Dispatchers.IO) {
            val entries = HubDirectory.load(vault)
            val client = selectedHub(entries, vault.prefs.getString(ACTIVE_HUB, null))
            // A previous tab may still be committing a blocking pair or refresh.
            client?.let { synchronized(it) { entries to it } } ?: (entries to null)
        }
        clients = saved
        selected = active
        expanded = initiallyExpanded || selected != null || pendingOAuthCallbackUri != null
        loaded = true
    }
    var busy by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf("") }
    var online by remember { mutableStateOf(false) }
    var syncFailed by remember { mutableStateOf(false) }
    var revision by remember { mutableIntStateOf(0) }
    var confirm by remember { mutableStateOf<(() -> Unit)?>(null) }
    val scope = rememberCoroutineScope()
    val latestOnActiveHubStateChanged by rememberUpdatedState(onActiveHubStateChanged)
    fun select(next: HubClient?) {
        online = false
        syncFailed = false
        vault.prefs.edit().putString(ACTIVE_HUB, next?.state?.profile?.key).apply()
        if (selected !== next) selected?.forgetPromptTemplates()
        selected = next
        notice = ""
    }
    // Keep SyncSettingsScreen's unified overview synchronized even when HubPanel is collapsed.
    DisposableEffect(loaded, selected) {
        val currentClient = selected
        latestOnActiveHubStateChanged(hubPanelOverviewState(loaded, currentClient, syncFailed))
        if (currentClient == null) {
            onDispose { }
        } else {
            val binding = bindActiveHubOverviewObservers(
                loaded = loaded,
                currentClient = currentClient,
                isCurrentSelected = { selected === currentClient },
                isSyncFailed = { syncFailed },
                dispatch = { block -> scope.launch { block() } },
                onStateChanged = { latestOnActiveHubStateChanged(it) }
            )
            onDispose {
                binding.close()
            }
        }
    }
    LaunchedEffect(loaded, selected, revision, online, syncFailed) {
        latestOnActiveHubStateChanged(hubPanelOverviewState(loaded, selected, syncFailed))
    }
    var pending by remember { mutableStateOf<MessageLink?>(null) }
    var pendingSelection by remember { mutableStateOf<MessageTextQuoteSelector?>(null) }
    var reader by remember { mutableStateOf<Triple<HubClient, MessageLink, MessageTextQuoteSelector?>?>(null) }
    var linkError by remember { mutableStateOf(false) }
    LaunchedEffect(loaded,messageEvent) {
        if (loaded && messageEvent != null) {
            expanded = true
            reader = null
            pending = MessageLink.parse(messageEvent.second)
            pendingSelection = null
            linkError = pending == null
            consumeMessage()
        }
    }
    fun openLink(
        client: HubClient,
        link: MessageLink,
        chosen: Boolean = false,
        selection: MessageTextQuoteSelector? = null
    ) {
        val ambiguous = link.origin != null && clients.count { link.matches(it.state) } > 1
        if (!link.matches(client.state) || (ambiguous && !chosen)) {
            pending = link
            pendingSelection = selection
            return
        }
        pending = null
        pendingSelection = null
        linkError = false
        reader = Triple(client, link, selection)
    }
    val candidates = clients.filter { pending?.matches(it.state) == true }
    LaunchedEffect(pending,candidates,revision,busy) {
        val link = pending ?: return@LaunchedEffect
        val match = candidates.singleOrNull() ?: return@LaunchedEffect
        if (!busy && match.state.grant != null && !match.state.mustChangePassword) openLink(match, link, selection = pendingSelection)
    }
    reader?.let { (client, link, selection) ->
        key(client, link, selection) {
            if (client.state.grant != null && !client.state.mustChangePassword && !client.state.blocked)
                MessageReader(client, link, { reader = null }, { revision++ }, initialSelection = selection)
            else LaunchedEffect(Unit) {
                reader = null
                if (client.state.grant == null || client.state.mustChangePassword) {
                    pending = link
                    pendingSelection = selection
                } else linkError = true
            }
        }
    }
    fun runGlobal(work: suspend () -> String) {
        if (busy) return
        busy = true
        scope.launch {
            try {
                notice = work()
            } catch (e: Exception) {
                notice = describeHubFailure(e, selected)
            } finally {
                revision++
                busy = false
            }
        }
    }
    fun run(client: HubClient, probeOnly: Boolean = false, work: () -> String) {
        if (busy) return
        busy = true
        scope.launch {
            try {
                notice = withContext(Dispatchers.IO) { work() }
                online = (!probeOnly || online) && client.state.grant != null &&
                    !client.state.blocked && !client.state.mustChangePassword
                syncFailed = false
            } catch (e: Exception) {
                notice = describeHubFailure(e, client)
                if (e !is NodeOffline) {
                    online = false
                    syncFailed = client.state.grant != null && !client.state.mustChangePassword
                }
            } finally {
                revision++
                busy = false
            }
        }
    }

    LaunchedEffect(loaded, pendingOAuthCallbackUri) {
        val callbackUri = pendingOAuthCallbackUri ?: return@LaunchedEffect
        if (!loaded) return@LaunchedEffect
        expanded = true
        onConsumeOAuthCallback()
        scope.launch {
            while (busy) delay(50)
            busy = true
            try {
                val authed = withContext(Dispatchers.IO) {
                    HubAuthCoordinator.completeOAuthCallback(
                        rawUri = callbackUri,
                        store = vault.asPendingOAuthStore(),
                        version = BuildConfig.VERSION_NAME,
                        port = HubDirectory.port
                    ) { profile, nextState ->
                        HubDirectory.upsertAuthenticated(vault, profile, nextState)
                    }
                }
                clients = withContext(Dispatchers.IO) { HubDirectory.load(vault) }
                select(authed)
                online = !authed.state.blocked && !authed.state.mustChangePassword && authed.state.grant != null
                notice = if (authed.state.mustChangePassword) {
                    describeHubAuthError(HubAuthErrorCode.MUST_CHANGE_PASSWORD).summary
                } else {
                    "OAuth 登录成功"
                }
            } catch (e: Exception) {
                notice = describeHubFailure(e, selected)
                online = false
            } finally {
                revision++
                busy = false
            }
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        OutlinedButton(enabled = loaded && !busy, onClick = {
            expanded = !expanded
            if (!expanded) online = false
        }) { Text(if (expanded) "收起连接设置" else com.qybaihe.botark.tr("连接服务器")) }
        if (!expanded) return@Column
        if (linkError) TextButton(onClick = { linkError = false }) { Text("$UNAVAILABLE_MESSAGE · 关闭") }
        pending?.let { link ->
            Text(if (candidates.isEmpty()) "请先添加并登录链接对应的 Hub" else "请选择已授权账号或先登录")
            candidates.forEach { candidate ->
                val profile = candidate.state.profile
                TextButton(enabled = !busy,onClick = {
                    if (candidate.state.grant == null || candidate.state.mustChangePassword) select(candidate)
                    else openLink(candidate, link, chosen = true, selection = pendingSelection)
                }) { Text("${profile.displayName} · ${profile.hubId} · ${profile.accountId}") }
            }
            TextButton(onClick = { pending = null; pendingSelection = null }) { Text("取消打开消息") }
        }
        Text("本页在前台时自动同步。后台不保证提醒，请在桌面核对审批。")
        Text(if (BuildConfig.LEGACY_LAN) "高风险：此构建允许局域网明文桥接" else "旧版明文 LAN 桥已关闭 · 仅受信 TLS 1.3")
        clients.forEach { target ->
            val p = target.state.profile
            TextButton(enabled = !busy, onClick = {
                if (selected == null) select(target) else confirm = { select(target) }
            }) { Text("${p.displayName} · ${p.hubId} · ${p.accountId} · 待发 ${target.state.queue.size}") }
        }
        val current = selected
        if (current == null) {
            if (!legacyManualEntry) {
                HubUrlFirstAuthForm(
                    busy = busy,
                    discovery = discovery,
                    onDiscover = { targetUrl ->
                        runGlobal {
                            val found = withContext(Dispatchers.IO) {
                                HubAuthCoordinator.discover(targetUrl, BuildConfig.VERSION_NAME, HubDirectory.port)
                            }
                            discovery = found
                            if (found.compatible) {
                                "已探测服务器 ${found.hubId} · ${found.protocolVersion} · ${found.latencyMs} ms"
                            } else {
                                "服务器协议不兼容，需升级（最低 ${found.minClientVersion.ifBlank { "未知" }}）"
                            }
                        }
                    },
                    onLogin = { targetUrl, idInput, pwd, alias, attachments ->
                        runGlobal {
                            val authed = withContext(Dispatchers.IO) {
                                HubAuthCoordinator.loginWithPasswordUrlFirst(
                                    rawEndpointUrl = targetUrl,
                                    identifier = idInput,
                                    password = pwd,
                                    version = BuildConfig.VERSION_NAME,
                                    port = HubDirectory.port,
                                    displayNameHint = alias,
                                    attachments = attachments
                                ) { profile, nextState ->
                                    HubDirectory.upsertAuthenticated(vault, profile, nextState)
                                }
                            }
                            clients = withContext(Dispatchers.IO) { HubDirectory.load(vault) }
                            select(authed)
                            online = !authed.state.blocked && !authed.state.mustChangePassword && authed.state.grant != null
                            if (authed.state.mustChangePassword) {
                                describeHubAuthError(HubAuthErrorCode.MUST_CHANGE_PASSWORD).summary
                            } else {
                                "登录成功"
                            }
                        }
                    },
                    onRegisterInvite = { targetUrl, inviteCode, mail, displayName, pwd, attachments ->
                        runGlobal {
                            val authed = withContext(Dispatchers.IO) {
                                HubAuthCoordinator.registerWithInviteUrlFirst(
                                    rawEndpointUrl = targetUrl,
                                    inviteToken = inviteCode,
                                    email = mail,
                                    password = pwd,
                                    version = BuildConfig.VERSION_NAME,
                                    port = HubDirectory.port,
                                    displayName = displayName,
                                    attachments = attachments
                                ) { profile, nextState ->
                                    HubDirectory.upsertAuthenticated(vault, profile, nextState)
                                }
                            }
                            clients = withContext(Dispatchers.IO) { HubDirectory.load(vault) }
                            select(authed)
                            online = !authed.state.blocked && !authed.state.mustChangePassword && authed.state.grant != null
                            "邀请激活并登录成功"
                        }
                    },
                    onStartOAuth = { targetUrl, provider, inviteCode, alias, attachments ->
                        runGlobal {
                            val startUrl = withContext(Dispatchers.IO) {
                                val normalized = normalizeHubEndpointUrl(targetUrl)
                                val resolved = discovery?.takeIf { it.endpointUrl == normalized }
                                    ?: HubAuthCoordinator.discover(normalized, BuildConfig.VERSION_NAME, HubDirectory.port).also {
                                        discovery = it
                                    }
                                HubAuthCoordinator.beginOAuth(
                                    discovery = resolved,
                                    provider = provider,
                                    store = vault.asPendingOAuthStore(),
                                    inviteToken = inviteCode,
                                    attachments = attachments,
                                    displayNameHint = alias
                                )
                            }
                            launchCustomTab(hostContext, startUrl)
                            "已打开浏览器继续 ${provider.label} 授权，完成后将自动返回 BotArk。"
                        }
                    },
                    onSwitchLegacyManual = { legacyManualEntry = true }
                )
            } else {
                TextButton(enabled = !busy, onClick = { legacyManualEntry = false }) {
                    Text("← 返回账号登录 / 邀请激活")
                }
                var sharing by remember { mutableStateOf<Boolean?>(null) }
                var space by remember { mutableStateOf("") }
                var name by remember { mutableStateOf("") }
                var id by remember { mutableStateOf("") }
                var account by remember { mutableStateOf("") }
                var url by remember { mutableStateOf("") }
                OutlinedTextField(name, { name = it }, label = { Text("账号别名") })
                OutlinedTextField(id, { id = it }, label = { Text("服务器 ID") })
                OutlinedTextField(account, { account = it }, label = { Text("账号 ID") })
                OutlinedTextField(url, { url = it }, label = { Text("HTTPS 地址") })
                Text("选择通讯范围。共享仅限同一服务器已授权成员，不转移私聊、凭据或额度。")
                Row {
                    TextButton(onClick = { sharing = false }) { Text(if (sharing == false) "✓ 隔离账号" else "隔离账号") }
                    TextButton(onClick = { sharing = true }) { Text(if (sharing == true) "✓ 共享协作空间" else "共享协作空间") }
                }
                if (sharing == true) OutlinedTextField(space, { space = it }, label = { Text("协作空间 ID") })
                Button(enabled = sharing != null && (sharing == false || space.isNotBlank()), onClick = {
                    runCatching {
                        val profile = HubProfile(id.trim(), account.trim(), name.trim(), url.trim(), if (sharing == true) space.trim() else null)
                        select(HubDirectory.add(vault, profile))
                        clients = HubDirectory.load(vault)
                    }.onFailure { notice = "检查地址和 ID。更改域名需删除旧配置并重新配对。" }
                }) { Text("添加或更新名称") }
            }
        } else key(current) {
            val state = remember(revision) { current.state }
            var requestImages by remember { mutableStateOf(false) }
            Text("Android ${BuildConfig.VERSION_NAME} · SHA ${BuildConfig.GIT_SHA}")
            val build = current.build
            if (online) Text("Hub ${build.runtime ?: "未知"} ${build.hubVersion ?: "版本未知"} · SHA ${build.buildCommit ?: "未知"} · ${build.builtAt.orEmpty()}")
            var ticket by remember { mutableStateOf("") }
            var room by remember { mutableStateOf<String?>(null) }
            LaunchedEffect(openRoom) {
                if (openRoom != null) {
                    room = openRoom
                    onRoomOpened()
                }
            }
            var draft by remember(room) { mutableStateOf(TextFieldValue()) }
            var accountAuthMode by remember { mutableStateOf(HubAccountAuthMode.PASSWORD) }
            var loginIdentifier by remember { mutableStateOf(state.user?.preferredIdentifier.orEmpty()) }
            var loginPassword by remember { mutableStateOf("") }
            var inviteCode by remember { mutableStateOf("") }
            var inviteEmail by remember { mutableStateOf("") }
            var inviteDisplayName by remember { mutableStateOf("") }
            Text("${state.profile.endpointUrl} · ${state.profile.accountId} · ${if (online) "已连接" else "未连接"}")
            state.user?.let { user ->
                val roleLabel = if (user.role == "admin") "管理员" else "成员"
                Text("账号：${user.displayName}（${user.preferredIdentifier} · $roleLabel）")
            }
            Row {
                TextButton(enabled = !busy, onClick = {
                    run(current, probeOnly = true) {
                        val summary = current.probe()
                        runCatching { current.fetchAuthMethods() }
                        summary
                    }
                }) { Text("测连") }
                TextButton(enabled = !busy, onClick = { confirm = { select(null) } }) { Text("断开") }
                TextButton(enabled = !busy && state.queue.isEmpty(), onClick = {
                    confirm = {
                        HubDirectory.delete(vault, current)
                        clients = HubDirectory.load(vault)
                        select(null)
                    }
                }) { Text("删除本机配置") }
            }
            WorkspacePanel(current, clients, state, busy) { work ->
                run(current, probeOnly = true, work = work)
            }
            if (state.grant == null) {
                revocationBannerText(current.lastRevokedReason)?.let { banner ->
                    Text(banner)
                }
                LaunchedEffect(current) {
                    runCatching { withContext(Dispatchers.IO) { current.fetchAuthMethods() } }
                    revision++
                }
                Row {
                    TextButton(enabled = !busy, onClick = { accountAuthMode = HubAccountAuthMode.PASSWORD }) {
                        Text(if (accountAuthMode == HubAccountAuthMode.PASSWORD) "✓ 密码登录" else "密码登录")
                    }
                    TextButton(enabled = !busy, onClick = { accountAuthMode = HubAccountAuthMode.INVITE }) {
                        Text(if (accountAuthMode == HubAccountAuthMode.INVITE) "✓ 邀请激活" else "邀请激活")
                    }
                    TextButton(enabled = !busy, onClick = { accountAuthMode = HubAccountAuthMode.PAIRING }) {
                        Text(if (accountAuthMode == HubAccountAuthMode.PAIRING) "✓ 配对码" else "配对码")
                    }
                }
                Row {
                    Checkbox(requestImages, { requestImages = it }, enabled = !busy)
                    Text("允许按需读取附件（attachment:read）")
                }
                when (accountAuthMode) {
                    HubAccountAuthMode.PASSWORD -> {
                        OutlinedTextField(loginIdentifier, { loginIdentifier = it }, singleLine = true,
                            enabled = !busy, label = { Text("邮箱或旧用户名") })
                        OutlinedTextField(loginPassword, { loginPassword = it }, singleLine = true,
                            enabled = !busy, visualTransformation = PasswordVisualTransformation(),
                            label = { Text("密码") })
                        Button(
                            enabled = !busy && loginIdentifier.isNotBlank() && loginPassword.isNotBlank(),
                            onClick = {
                                val idValue = loginIdentifier.trim()
                                val pwdValue = loginPassword
                                loginPassword = ""
                                run(current, probeOnly = true) {
                                    current.loginWithPassword(idValue, pwdValue, requestImages)
                                    if (current.state.mustChangePassword) {
                                        describeHubAuthError(HubAuthErrorCode.MUST_CHANGE_PASSWORD).summary
                                    } else {
                                        "登录成功"
                                    }
                                }
                            }
                        ) { Text("登录") }
                        OAuthProvidersSection(
                            methods = current.authMethods,
                            busy = busy,
                            isInviteMode = false,
                            inviteToken = "",
                            onStartOAuth = { provider ->
                                runGlobal {
                                    val startUrl = withContext(Dispatchers.IO) {
                                        val found = HubAuthCoordinator.discover(
                                            current.state.profile.endpointUrl,
                                            BuildConfig.VERSION_NAME,
                                            HubDirectory.port
                                        )
                                        HubAuthCoordinator.beginOAuth(
                                            discovery = found,
                                            provider = provider,
                                            store = vault.asPendingOAuthStore(),
                                            attachments = requestImages,
                                            displayNameHint = current.state.profile.displayName,
                                            workspace = current.state.profile.workspace
                                        )
                                    }
                                    launchCustomTab(hostContext, startUrl)
                                    "已打开浏览器继续 ${provider.label} 授权。"
                                }
                            }
                        )
                    }
                    HubAccountAuthMode.INVITE -> {
                        OutlinedTextField(inviteCode, { inviteCode = it }, singleLine = true,
                            enabled = !busy, label = { Text("管理员邀请码（hubinv_...）") })
                        OutlinedTextField(inviteEmail, { inviteEmail = it }, singleLine = true,
                            enabled = !busy, label = { Text("邮箱") })
                        OutlinedTextField(inviteDisplayName, { inviteDisplayName = it }, singleLine = true,
                            enabled = !busy, label = { Text("显示名称（选填）") })
                        OutlinedTextField(loginPassword, { loginPassword = it }, singleLine = true,
                            enabled = !busy, visualTransformation = PasswordVisualTransformation(),
                            label = { Text("设置密码") })
                        Button(
                            enabled = !busy && inviteCode.isNotBlank() && inviteEmail.isNotBlank() && loginPassword.isNotBlank(),
                            onClick = {
                                val codeVal = inviteCode.trim()
                                val mailVal = inviteEmail.trim()
                                val nameVal = inviteDisplayName.trim()
                                val pwdVal = loginPassword
                                loginPassword = ""
                                run(current, probeOnly = true) {
                                    current.registerWithInvite(codeVal, mailVal, pwdVal, nameVal.ifBlank { null }, attachments = requestImages)
                                    "邀请激活并登录成功"
                                }
                            }
                        ) { Text("激活并登录") }
                        OAuthProvidersSection(
                            methods = current.authMethods,
                            busy = busy,
                            isInviteMode = true,
                            inviteToken = inviteCode.trim(),
                            onStartOAuth = { provider ->
                                runGlobal {
                                    val startUrl = withContext(Dispatchers.IO) {
                                        val found = HubAuthCoordinator.discover(
                                            current.state.profile.endpointUrl,
                                            BuildConfig.VERSION_NAME,
                                            HubDirectory.port
                                        )
                                        HubAuthCoordinator.beginOAuth(
                                            discovery = found,
                                            provider = provider,
                                            store = vault.asPendingOAuthStore(),
                                            inviteToken = inviteCode.trim(),
                                            attachments = requestImages,
                                            displayNameHint = inviteDisplayName.ifBlank { current.state.profile.displayName },
                                            workspace = current.state.profile.workspace
                                        )
                                    }
                                    launchCustomTab(hostContext, startUrl)
                                    "已打开浏览器继续 ${provider.label} 邀请授权。"
                                }
                            }
                        )
                    }
                    HubAccountAuthMode.PAIRING -> {
                        OutlinedTextField(ticket, { ticket = it }, singleLine = true,
                            visualTransformation = PasswordVisualTransformation(), label = { Text("一次性配对码") })
                        Text("配对将向支持协作的服务器提交已选通讯范围。请先核对账号和空间。")
                        Button(enabled = !busy && ticket.isNotBlank(), onClick = {
                            val code = ticket
                            ticket = ""
                            run(current, probeOnly = true) {
                                // Pairing alone does not establish connectivity.
                                current.pair(code, requestImages)
                                val policy = current.state.profile
                                val applied = current.setWorkspace(policy.workspace, policy.denied)
                                // The grant starts the foreground sync effect below.
                                if (applied) "已配对，服务器已确认通讯范围" else "已配对，跨账号通讯关闭"
                            }
                        }) { Text("验证并配对") }
                    }
                }
            } else if (state.mustChangePassword) {
                HubForceChangePasswordCard(
                    busy = busy,
                    userIdentifier = state.user?.preferredIdentifier ?: state.profile.accountId,
                    onChangePassword = { currentPwd, newPwd ->
                        run(current, probeOnly = true) {
                            val reloggedIn = current.changePassword(
                                currentPassword = currentPwd,
                                newPassword = newPwd,
                                autoRelogin = true,
                                identifierFallback = loginIdentifier
                            )
                            if (reloggedIn) "密码已修改，已自动刷新设备会话。"
                            else "密码已修改，请使用新密码重新登录。"
                        }
                    },
                    onLogout = {
                        run(current, probeOnly = true) {
                            current.logout()
                            "已退出登录并清除当前账号本机凭据。"
                        }
                    }
                )
            } else {
                Row {
                    TextButton(enabled = !busy, onClick = {
                        run(current, probeOnly = true) {
                            val user = current.fetchMe()
                            if (user != null) "当前账号：${user.displayName}（${user.role}）" else "已验证当前设备会话"
                        }
                    }) { Text("刷新身份") }
                    TextButton(enabled = !busy, onClick = {
                        run(current, probeOnly = true) {
                            val challenge = current.issueSelfPairingChallenge()
                            selfPairingResult = challenge
                            "已生成一次性自助配对码"
                        }
                    }) { Text("生成配对码") }
                    TextButton(enabled = !busy, onClick = { showChangePasswordDialog = true }) { Text("改密") }
                    TextButton(enabled = !busy, onClick = {
                        run(current, probeOnly = true) {
                            val ack = current.logout()
                            if (ack) "已退出登录并清除当前账号本机凭据。" else "已清除本机凭据。"
                        }
                    }) { Text("退出登录") }
                }
                // An editor left open by rotation or the app lock comes back with its input.
                var showTemplates by remember { mutableStateOf(current.promptEditor != null) }
                TextButton(enabled = !state.blocked, onClick = { showTemplates = true }) { Text(tr("快捷模板")) }
                if (showTemplates) HubPromptTemplatesDialog(
                    client = current,
                    revision = revision,
                    readOnly = state.grant.syncWrite == false,
                    onChanged = { revision++ },
                    onDismiss = { showTemplates = false }
                )
                var sheet by remember(room) { mutableStateOf(false) }
                var topic by remember(room) { mutableStateOf<Topic?>(null) }
                val poster = remember(context) { LocalNotificationPoster(context) }
                fun reconcile(target: String?) {
                    current.refreshCollab(target,topic,poster::collaboration)
                }
                fun sync() = run(current) {
                    current.sync(room)
                    room?.let { targetRoom ->
                        if (!current.state.blocked && current.state.grant != null) {
                            runNonFatalHubRefresh { current.refreshRelayJobs(targetRoom) }
                        }
                    }
                    if (!current.state.blocked && current.state.grant != null) {
                        runNonFatalHubRefresh { current.refreshStalePromptTemplates() }
                    }
                    reconcile(room)
                    if (current.state.blocked) "版本或身份不兼容，已停止收发并保留队列" else "已同步"
                }
                val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
                var streaming by remember(room) { mutableStateOf(false) }
                if (online) Text(if (streaming) "实时推送" else "正在连接推送 · HTTP 同步可用")
                current.nodeNotice?.let { Text(tr(it)) }
                LaunchedEffect(current, lifecycle, room, state.grant.deviceId, state.mustChangePassword) {
                    lifecycle.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.RESUMED) {
                        // Subscription lifetime follows the selected grant. A failed
                        // HTTP request must not cancel its own recovery loop.
                        while (isActive && current.state.grant != null && !current.state.mustChangePassword) {
                            // Bursts need only one snapshot. Terminal signals always arrive last.
                            // Track both room events and config/authorization updates independently.
                            val roomDirty = AtomicBoolean()
                            val configDirty = AtomicBoolean()
                            val signals = Channel<StreamSignal>(Channel.CONFLATED)
                            var handle: HubStream? = null
                            try {
                                while (busy) delay(100)
                                val target = room
                                busy = true
                                try {
                                    withContext(Dispatchers.IO) {
                                        if (!current.state.blocked && current.state.grant != null &&
                                            !current.state.mustChangePassword
                                        ) {
                                            runNonFatalHubRefresh { current.refreshBots() }
                                        }
                                        current.sync(target)
                                        if (target != null && !current.state.blocked && current.state.grant != null) {
                                            runNonFatalHubRefresh { current.refreshRelayJobs(target) }
                                        }
                                        if (!current.state.blocked && current.state.grant != null) {
                                            runNonFatalHubRefresh { current.refreshStalePromptTemplates() }
                                        }
                                        reconcile(target)
                                        if (!current.state.blocked) {
                                            handle = current.listen(target) {
                                                if (it == StreamSignal.EVENT) roomDirty.set(true)
                                                if (it == StreamSignal.CONFIG_CHANGED) configDirty.set(true)
                                                if (it != StreamSignal.PONG) signals.trySend(it)
                                            }
                                        }
                                    }
                                    online = !current.state.blocked && !current.state.mustChangePassword && current.state.grant != null
                                    syncFailed = false
                                    notice = if (current.state.grant == null) {
                                        revocationBannerText(current.lastRevokedReason) ?: "账号或设备授权已撤销。"
                                    } else if (current.state.blocked) "服务器身份或协议版本不兼容，已停止收发。"
                                    else "已同步"
                                } finally {
                                    revision++
                                    busy = false
                                }
                                while (isActive && online) {
                                    when (val signal = withTimeoutOrNull(15000) { signals.receive() }) {
                                        StreamSignal.READY -> streaming = true
                                        StreamSignal.PONG -> Unit
                                        StreamSignal.RELAY_PROGRESS -> {
                                            streaming = true
                                            revision++
                                            when (consumeStreamSyncAction(signal, roomDirty, configDirty)) {
                                                StreamSyncAction.SYNC_ROOM_AND_REFRESH_CONFIG -> {
                                                    while (busy) delay(100)
                                                    if (online) run(current) {
                                                        runNonFatalHubRefresh { current.refreshBots() }
                                                        if (!current.state.blocked) {
                                                            runNonFatalHubRefresh { current.refreshStalePromptTemplates() }
                                                        }
                                                        current.sync(target)
                                                        if (target != null && !current.state.blocked && current.state.grant != null) {
                                                            runNonFatalHubRefresh { current.refreshRelayJobs(target) }
                                                        }
                                                        reconcile(target)
                                                        if (current.state.blocked) tr("服务器身份或协议版本不兼容，已停止收发。")
                                                        else tr("已刷新会话与 Bot 状态")
                                                    }
                                                }
                                                StreamSyncAction.SYNC_ROOM -> {
                                                    while (busy) delay(100)
                                                    if (online) sync()
                                                }
                                                StreamSyncAction.REFRESH_CONFIG -> {
                                                    while (busy) delay(100)
                                                    if (online) run(current) {
                                                        runNonFatalHubRefresh { current.refreshBots() }
                                                        if (!current.state.blocked) {
                                                            runNonFatalHubRefresh { current.refreshStalePromptTemplates() }
                                                        }
                                                        reconcile(target)
                                                        if (current.state.blocked) tr("服务器身份或协议版本不兼容，已停止收发。")
                                                        else tr("已刷新会话与 Bot 状态")
                                                    }
                                                }
                                                StreamSyncAction.NONE -> Unit
                                            }
                                        }
                                        StreamSignal.DISCONNECTED -> {
                                            notice = "实时连接中断，正在重连。"
                                            break
                                        }
                                        StreamSignal.USER_DISABLED, StreamSignal.DEVICE_REVOKED, StreamSignal.MEMBERSHIP_REVOKED -> {
                                            online = false
                                            room = null
                                            revision++
                                            notice = when (signal) {
                                                StreamSignal.USER_DISABLED ->
                                                    describeHubAuthError(HubAuthErrorCode.USER_DISABLED).summary
                                                StreamSignal.DEVICE_REVOKED ->
                                                    revocationBannerText(current.lastRevokedReason)
                                                        ?: describeHubAuthError(HubAuthErrorCode.DEVICE_REVOKED).summary
                                                else -> "成员授权已撤销，已移除会话并暂停协作。"
                                            }
                                            return@repeatOnLifecycle
                                        }
                                        StreamSignal.CONFIG_CHANGED, StreamSignal.EVENT, null -> {
                                            streaming = streaming || signal != null
                                            while (busy) delay(100)
                                            if (!online) continue
                                            when (consumeStreamSyncAction(signal, roomDirty, configDirty)) {
                                                StreamSyncAction.SYNC_ROOM_AND_REFRESH_CONFIG -> run(current) {
                                                    runNonFatalHubRefresh { current.refreshBots() }
                                                    if (!current.state.blocked) {
                                                        runNonFatalHubRefresh { current.refreshStalePromptTemplates() }
                                                    }
                                                    current.sync(target)
                                                    if (target != null && !current.state.blocked && current.state.grant != null) {
                                                        runNonFatalHubRefresh { current.refreshRelayJobs(target) }
                                                    }
                                                    reconcile(target)
                                                    if (current.state.blocked) tr("服务器身份或协议版本不兼容，已停止收发。")
                                                    else tr("已刷新会话与 Bot 状态")
                                                }
                                                StreamSyncAction.SYNC_ROOM -> sync()
                                                StreamSyncAction.REFRESH_CONFIG -> run(current) {
                                                    runNonFatalHubRefresh { current.refreshBots() }
                                                    if (!current.state.blocked) {
                                                        runNonFatalHubRefresh { current.refreshStalePromptTemplates() }
                                                    }
                                                    reconcile(target)
                                                    if (current.state.blocked) tr("服务器身份或协议版本不兼容，已停止收发。")
                                                    else tr("已刷新会话与 Bot 状态")
                                                }
                                                StreamSyncAction.NONE -> Unit
                                            }
                                        }
                                    }
                                }
                            } catch (e: Exception) {
                                notice = describeHubFailure(e, current)
                                online = false
                                syncFailed = current.state.grant != null && !current.state.mustChangePassword
                            } finally {
                                streaming = false
                                handle?.close()
                                signals.close()
                            }
                            if (current.state.grant == null || current.state.mustChangePassword) break
                            delay(if (current.state.blocked) 30_000L else 3_000L)
                        }
                    }
                }
                Button(enabled = !busy, onClick = { sync() }) { Text("重连并重试 · 待发 ${state.queue.size}") }
                val feed = current.collab?.takeIf { online && !state.blocked }?.let { snapshot ->
                    snapshot.copy(threads = snapshot.threads.filter { it.topic.room == room },
                        detail = snapshot.detail?.takeIf { it.thread.topic.room == room })
                }
                val writable = !busy && state.grant.syncWrite == true
                fun showSheet(open: Boolean, selection: Topic?) {
                    sheet = open
                    topic = selection
                    if (selection != null) run(current) {
                        reconcile(room)
                        "已刷新协作历史"
                    }
                }
                val change: ChangeCollab = { item, action, label ->
                    run(current) {
                        try {
                            current.changeCollab(item,action,label)
                            reconcile(room)
                            "已提交协作操作"
                        } catch (e: HubRejected) {
                            reconcile(room)
                            "操作未获批准或状态已变化（${e.status}）"
                        }
                    }
                }
                if (feed != null) CollabPanel(feed,room,state.collabMuted,writable,state.grant.syncWrite,
                    state.profile.accountId,sheet,topic,
                    notice,::showSheet,{
                        run(current) {
                            current.muteCollab(!state.collabMuted)
                            "已更新通知设置"
                        }
                    },change)
                if (state.previews.isEmpty()) Text("暂无会话，重连后仅显示获授权的会话。")
                state.previews.filter { it.jsonObject.ordinaryPreview() }.forEach { entry ->
                    val preview = entry.jsonObject
                    val target = preview.field("conversationId")
                    TextButton(enabled = !busy, onClick = { if (room == target) sync() else room = target }) {
                        Text("${preview.field("title")} · 未读 ${preview.field("unreadCount")}")
                    }
                }
                room?.takeIf { id -> state.previews.any { it.jsonObject.field("conversationId") == id } }?.let { target ->
                    val limit = vault.prefs.getInt("foldAt", 3000)
                    val autoFold = vault.prefs.getBoolean("autoFold", false)
                    var quoteDraft by remember(target) { mutableStateOf<QuoteDraft?>(null) }
                    var selectedImages by remember(target) { mutableStateOf(emptyList<android.net.Uri>()) }
                    var selectionError by remember(target) { mutableStateOf("") }
                    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { result ->
                        if (result.isNotEmpty()) {
                            selectedImages = result.distinct()
                            selectionError = if (selectedImages.size > 10) "最多 10 张，请重新选择。" else ""
                        }
                    }
                    val dmPreview = state.previews.firstOrNull { it.jsonObject.string("conversationId") == target }?.jsonObject
                    val dmRoute = (dmPreview?.get("primaryBotRoute") as? JsonObject)?.let { runCatching { it.botRoute() }.getOrNull() }
                    val dmBot = dmRoute?.let { r -> state.botList?.bots?.firstOrNull { it.route == r } }
                    val isMainSessionGrokDm = dmPreview?.string("kind") == "dm" &&
                        (dmBot?.isLocalMainSessionBot() == true || (dmRoute != null && dmBot == null && requiresMainSessionForDirectDm(dmRoute.provider)))
                    val isMainSessionBlocked = isMainSessionDmComposerBlocked(dmPreview, dmRoute, dmBot)
                    val isDesktopLocalDm = dmPreview?.string("kind") == "dm" && dmBot?.nodeId != null
                    LaunchedEffect(current, target, revision, isMainSessionBlocked, busy, draft.text.isEmpty()) {
                        if (!shouldAutoRestoreRejectedDraft(draft.text, isMainSessionBlocked, busy)) return@LaunchedEffect
                        val restored = current.consumeRejectedDraftBatch(target) ?: return@LaunchedEffect
                        draft = TextFieldValue(restored.text, TextRange(restored.text.length))
                        notice = updateNoticeAfterDraftRestore(notice, restored.hasMore)
                    }
                    val roomMessages = remember(state.history[target]) { state.messages(target) }
                    unsyncedDesktopHistoryNotice(isDesktopLocalDm, roomMessages)?.let { historyNotice ->
                        Surface(
                            modifier = Modifier.fillMaxWidth(),
                            tonalElevation = 1.dp,
                            shape = MaterialTheme.shapes.small
                        ) {
                            Text(
                                text = historyNotice,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp)
                            )
                        }
                    }
                    key(target) {
                        HubMessages(current, state, target, busy, limit, autoFold,
                            feed?.runs.orEmpty().filter { it.topic.room == target }, writable, change,
                            { showSheet(true, it) }, { quoteDraft = it }, { revision++ },
                            { link, selection -> openLink(current, link, selection = selection) }) {
                            notice = describeHubFailure(it, current)
                            revision++
                        }
                    }
                    val roomRelayJobs = remember(revision, target) { current.relayJobs(target) }
                    roomRelayJobs.forEach { job ->
                        val jobIsMain = job.isMainSession || isMainSessionGrokDm
                        Surface(
                            modifier = Modifier.fillMaxWidth(),
                            tonalElevation = 1.dp,
                            shape = MaterialTheme.shapes.small
                        ) {
                            Column(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp)
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                                ) {
                                    Text(
                                        text = "${job.targetDisplayName ?: tr("本机 Bot")} · ${describeRelayJobStatus(job, isMainSession = jobIsMain)}",
                                        style = MaterialTheme.typography.bodySmall,
                                        modifier = Modifier.weight(1f)
                                    )
                                    if (job.isCancellable) {
                                        TextButton(
                                            enabled = !busy && state.grant.syncWrite != false,
                                            onClick = {
                                                run(current) {
                                                    val cancelled = current.cancelRelayJob(target, job.jobId)
                                                    runNonFatalHubRefresh { current.refreshRelayJobs(target) }
                                                    describeRelayJobStatus(cancelled, isMainSession = jobIsMain)
                                                }
                                            },
                                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)
                                        ) {
                                            Text(if (job.state == "queued_offline") tr("取消排队") else tr("停止回复"))
                                        }
                                    } else {
                                        TextButton(
                                            enabled = !busy,
                                            onClick = {
                                                current.dismissTerminalRelayJob(target, job.jobId)
                                                revision++
                                            },
                                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)
                                        ) {
                                            Text(tr("收起"))
                                        }
                                    }
                                }
                                if (job.state == "queued_offline") {
                                    Text(
                                        text = tr("排队期间如需改写内容，请先取消排队再重新发送，避免发送旧文。"),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant
                                    )
                                }
                                val previewText = job.progressPreview
                                if (job.isActive && !previewText.isNullOrBlank()) {
                                    Text(
                                        text = previewText,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 4,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                }
                            }
                        }
                    }
                    val offlinePrompt = remember(revision, target) { current.offlineQueuePrompt(target) }
                    offlinePrompt?.let { prompt ->
                        Surface(
                            modifier = Modifier.fillMaxWidth(),
                            tonalElevation = 2.dp,
                            shape = MaterialTheme.shapes.small
                        ) {
                            Column(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                Text(
                                    text = tr("桌面本地执行节点离线，消息未自动排队。确认后可加入可取消离线队列（最长 15 分钟）："),
                                    style = MaterialTheme.typography.bodySmall
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Button(
                                        enabled = !busy && !state.blocked && state.grant.syncWrite != false,
                                        onClick = {
                                            run(current) {
                                                current.clearOfflineQueuePrompt(target)
                                                current.enqueue(
                                                    room = target,
                                                    text = prompt.text,
                                                    mentions = prompt.mentions,
                                                    reply = prompt.reply,
                                                    quoteSelection = prompt.quoteSelection,
                                                    offlineQueuePolicy = OFFLINE_QUEUE_CANCELLABLE,
                                                    offlineQueueTtlMs = DEFAULT_OFFLINE_QUEUE_TTL_MS
                                                )
                                                current.sync(target)
                                                runNonFatalHubRefresh { current.refreshRelayJobs(target) }
                                                reconcile(target)
                                                current.nodeNotice?.let(::tr) ?: tr("已提交可取消离线队列任务")
                                            }
                                        }
                                    ) { Text(tr("加入离线队列（15 分钟）")) }
                                    TextButton(
                                        enabled = !busy,
                                        onClick = {
                                            current.clearOfflineQueuePrompt(target)
                                            revision++
                                        }
                                    ) { Text(tr("暂不排队")) }
                                }
                            }
                        }
                    }
                    state.queue.filter { it.room == target }.forEach { Text("待发 · " + it.text + "（同步至 Hub 后可复制链接）") }
                    val participants = (state.history[target]?.get("conversation") as? JsonObject)
                        ?.get("participants") as? JsonArray
                    val isGroupRoom = dmPreview?.string("kind") != "dm"
                    val knownBotsByRoute = remember(state.botList) {
                        state.botList?.bots.orEmpty().associateBy { it.route }
                    }
                    val choices = remember(participants, isGroupRoom, knownBotsByRoute) {
                        participants.orEmpty().mapNotNull { item ->
                            val member = item as? JsonObject ?: return@mapNotNull null
                            if ("leftAtMs" in member) return@mapNotNull null
                            val route = runCatching { Json.decodeFromJsonElement<BotRoute>(member.getValue("route")) }
                                .getOrNull() ?: return@mapNotNull null
                            if (route.hub != state.profile.hubId) return@mapNotNull null
                            // Main-session local Grok Bots (and unverified cold-start / own-account Grok routes)
                            // are strictly excluded from group auto-collab mentions.
                            if (isGroupMentionExcludedForMainSession(
                                    isGroupRoom = isGroupRoom,
                                    route = route,
                                    knownBot = knownBotsByRoute[route],
                                    botListLoaded = state.botList != null,
                                    ownAccountId = state.profile.accountId
                                )
                            ) {
                                return@mapNotNull null
                            }
                            route to (member["displayName"] as? JsonPrimitive)?.content.orEmpty()
                        }.toMap()
                    }
                    var mentions by remember(target, choices) { mutableStateOf(emptyList<BotRoute>()) }
                    choices.forEach { (route, name) ->
                        val alias = clients.firstOrNull { it.state.profile.key == "${route.hub}::${route.account}" }
                            ?.state?.profile?.displayName.orEmpty()
                        TextButton(enabled = !busy, onClick = {
                            mentions = if (route in mentions) mentions - route else mentions + route
                        }) {
                            Text((if (route in mentions) "✓ " else "") +
                                "@$name · $alias (${route.account}) · ${route.provider} · ${route.hub} · ${route.bot}")
                        }
                    }
                    quoteDraft?.let { activeQuote ->
                        val originalIndex = state.indexOfMessage(target, activeQuote.messageId)
                        val original = state.messages(target).getOrNull(originalIndex)
                        val quoteText = activeQuote.selection?.exact
                            ?: original?.displayBody()?.take(64)
                            ?: "原文未加载"
                        Surface(
                            modifier = Modifier.fillMaxWidth(),
                            tonalElevation = 1.dp,
                            shape = MaterialTheme.shapes.small
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.Top,
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Text(
                                    text = quoteText,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 4,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f)
                                )
                                TextButton(
                                    onClick = { quoteDraft = null },
                                    enabled = !busy,
                                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)
                                ) {
                                    Text("取消")
                                }
                            }
                        }
                        mainSessionQuoteDropNotice(isMainSessionGrokDm, true)?.let { quoteHint ->
                            Text(
                                text = quoteHint,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                    }
                    if (state.grant.attachmentRead) {
                        TextButton(enabled = !busy,onClick = { picker.launch(imageTypes.toTypedArray()) }) {
                            Text("选择图片 · 待发图片合计最多 20 MiB · 已选 ${selectedImages.size}")
                        }
                        if (selectedImages.isNotEmpty()) TextButton(enabled = !busy,onClick = {
                            selectedImages = emptyList()
                            selectionError = ""
                        }) { Text("移除所选图片") }
                        if (selectionError.isNotEmpty()) Text(selectionError)
                    } else Text("图片功能需重新配对并授权 attachment:read，文字可继续发送。")
                    var allowOfflineQueue by remember(target) { mutableStateOf(false) }
                    if (isMainSessionBlocked) {
                        Surface(
                            modifier = Modifier.fillMaxWidth(),
                            tonalElevation = 1.dp,
                            shape = MaterialTheme.shapes.small
                        ) {
                            Text(
                                text = tr("需在 Mac 端开启主会话直聊授权（手机端不可开启，仅支持查看已有记录）"),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp)
                            )
                        }
                    } else if (dmBot?.directDmStatus() == DirectDmStatus.OFFLINE_QUEUEABLE) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(allowOfflineQueue, { allowOfflineQueue = it }, enabled = !busy)
                            Text(tr("节点离线时允许加入可取消队列（最长 15 分钟）"), style = MaterialTheme.typography.bodySmall)
                        }
                    }
                    val chatName = dmBot?.name ?: dmPreview?.string("title").orEmpty()
                    // Not while an IME composition is active, as in ChatScreen.
                    val slash = remember(draft) {
                        if (draft.composition != null || !draft.selection.collapsed) null
                        else parseSlashQuery(draft.text, draft.selection.start)
                    }
                    var templateNotice by remember(target) { mutableStateOf("") }
                    var pendingFill by remember(target) { mutableStateOf<PendingTemplateFill?>(null) }
                    LaunchedEffect(current, target, slash != null) {
                        templateNotice = ""
                        if (slash == null) return@LaunchedEffect
                        try {
                            withContext(Dispatchers.IO) { current.refreshPromptTemplates() }
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            templateNotice = describePromptFailure(e, current, writing = false)
                        }
                        revision++
                    }
                    fun insertTemplate(fill: PendingTemplateFill, values: Map<String, String>) {
                        // The draft may have changed while the values were being entered.
                        if (draft.text != fill.baseText) return
                        val result = buildTemplateInsertion(context, fill.template, fill.slash, fill.baseText, values, chatName)
                        if (result.text.length > 16000) templateNotice = tr("插入后超过 16000 字，未插入模板。")
                        else draft = TextFieldValue(result.text, TextRange(result.caret))
                    }
                    val library = remember(revision) { current.promptLibrary }
                    val matches = remember(slash, library) {
                        slash?.let { filterPromptTemplates(library?.visible.orEmpty(), it.query, limit = 6) }.orEmpty()
                    }
                    if (slash != null) PromptTemplateSlashPopup(matches, onPick = { template ->
                        val fill = PendingTemplateFill(template, slash, draft.text, resolveTemplateVariables(template))
                        if (fill.variables.isEmpty()) insertTemplate(fill, emptyMap()) else pendingFill = fill
                    })
                    if (templateNotice.isNotEmpty()) Text(templateNotice)
                    pendingFill?.let { fill ->
                        PromptTemplateFillDialog(fill.template, fill.variables, onDismiss = { pendingFill = null },
                            onInsert = { pendingFill = null; insertTemplate(fill, it) })
                    }
                    OutlinedTextField(draft, {
                        draft = if (it.text.length <= 16000) it
                            else TextFieldValue(it.text.take(16000), TextRange(minOf(it.selection.end, 16000)))
                    }, enabled = isRoomComposerInputEnabled(busy, isMainSessionBlocked, state.blocked, state.grant.syncWrite), label = { Text("消息") })
                    val activeReplyId = quoteDraft?.messageId
                    Button(enabled = isRoomComposerInputEnabled(busy, isMainSessionBlocked, state.blocked, state.grant.syncWrite) && draft.text.isNotBlank() &&
                        selectedImages.size <= 10 && (selectedImages.isEmpty() || state.grant.attachmentRead) &&
                        (activeReplyId == null || state.indexOfMessage(target, activeReplyId) >= 0), onClick = {
                        val text = draft.text
                        val currentQuote = quoteDraft
                        val queueOffline = allowOfflineQueue && dmBot?.directDmStatus() == DirectDmStatus.OFFLINE_QUEUEABLE
                        val quoteDropHint = mainSessionQuoteDropNotice(isMainSessionGrokDm, currentQuote != null)
                        run(current) {
                            val uploads = try {
                                var used = current.state.queue.sumOf { pending ->
                                    pending.files.sumOf { it.data.length.toLong() * 3 / 4 }
                                }
                                selectedImages.map { uri ->
                                    context.contentResolver.readUpload(uri,used).also {
                                        used += it.data.length.toLong() * 3 / 4
                                    }
                                }
                            } catch (e: Exception) {
                                if (e is CancellationException) throw e
                                selectionError = "图片无法读取、格式不支持或待发图片合计超过 20 MiB，已保留选择，可重试或重选。"
                                return@run selectionError
                            }
                            current.enqueue(
                                room = target,
                                text = text,
                                mentions = mentions,
                                reply = currentQuote?.messageId,
                                files = uploads,
                                quoteSelection = currentQuote?.selection,
                                offlineQueuePolicy = if (queueOffline) OFFLINE_QUEUE_CANCELLABLE else null,
                                offlineQueueTtlMs = if (queueOffline) DEFAULT_OFFLINE_QUEUE_TTL_MS else null
                            )
                            androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot {
                                if (draft.text == text) draft = TextFieldValue()
                                mentions = emptyList()
                                quoteDraft = null
                                selectedImages = emptyList()
                                selectionError = ""
                            }
                            current.sync(target)
                            val postSyncState = current.state
                            val postSyncPreview = postSyncState.previews
                                .firstOrNull { it.jsonObject.string("conversationId") == target }?.jsonObject
                            val postSyncRoute = (postSyncPreview?.get("primaryBotRoute") as? JsonObject)
                                ?.let { runCatching { it.botRoute() }.getOrNull() }
                            val postSyncBot = postSyncRoute?.let { r ->
                                postSyncState.botList?.bots?.firstOrNull { it.route == r }
                            }
                            val postSyncBlocked = isMainSessionDmComposerBlocked(postSyncPreview, postSyncRoute, postSyncBot)
                            var restoredBatch: RejectedDraftBatch? = null
                            androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot {
                                restoreRejectedDraftIfAllowed(draft.text, postSyncBlocked, busy = false) {
                                    current.consumeRejectedDraftBatch(target)
                                }?.let { restored ->
                                    restoredBatch = restored
                                    draft = TextFieldValue(restored.text, TextRange(restored.text.length))
                                }
                            }
                            runNonFatalHubRefresh { current.refreshRelayJobs(target) }
                            reconcile(target)
                            val primaryNotice = if (current.state.blocked) tr("需升级，保留待发")
                                else current.nodeNotice?.let(::tr) ?: quoteDropHint ?: tr("已同步")
                            composePostSyncNoticeWithDraftBatch(primaryNotice, restoredBatch)
                        }
                    }) { Text(if (online) "发送" else "加入待发并重试") }
                }
            }
        }
        if (busy) LinearProgressIndicator()
        Text(notice)
        selfPairingResult?.let { challenge ->
            HubSelfPairingDialog(
                challenge = challenge,
                onDismiss = { selfPairingResult = null }
            )
        }
        if (showChangePasswordDialog && current != null && current.state.grant != null) {
            HubVoluntaryChangePasswordDialog(
                busy = busy,
                onDismiss = { showChangePasswordDialog = false },
                onSubmit = { curPwd, nextPwd ->
                    showChangePasswordDialog = false
                    run(current, probeOnly = true) {
                        val relogged = current.changePassword(curPwd, nextPwd, autoRelogin = true)
                        if (relogged) "密码已修改并自动刷新设备会话。" else "密码已修改，请使用新密码重新登录。"
                    }
                }
            )
        }
        confirm?.let { action ->
            AlertDialog(onDismissRequest = { confirm = null }, title = { Text("确认离开当前服务器？") },
                text = { Text("待发 ${selected?.state?.queue?.size} 条。不会转移消息或身份。删除配置将清除本机记录。") },
                confirmButton = { TextButton(onClick = { confirm = null; action() }) { Text("确认") } },
                dismissButton = { TextButton(onClick = { confirm = null }) { Text("取消") } })
        }
    }
}
