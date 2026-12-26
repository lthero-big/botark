package com.qybaihe.botark.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.qybaihe.botark.BuildConfig
import com.qybaihe.botark.service.*
import kotlinx.coroutines.*
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*

internal object HubDirectory {
    @Synchronized fun reset() = clients.clear()
    private val clients = mutableMapOf<String, HubClient>()
    private val port = HttpsHub()
    @Synchronized fun load(vault: SecureVault): List<HubClient> {
        for (key in vault.prefs.all.keys.filter { it.startsWith("hub:") }) {
            clients.getOrPut(key) {
                val state = Json.decodeFromString<HubState>(vault.prefs.getString(key, null)!!)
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

    @Synchronized fun delete(vault: SecureVault, client: HubClient) {
        val key = "hub:" + client.state.profile.key
        synchronized(client) {
            check(client.state.queue.isEmpty() && clients[key] === client)
            check(vault.prefs.edit().remove(key).commit())
            clients.remove(key)
        }
    }
}

@Composable
internal fun HubPanel() {
    val context = LocalContext.current.applicationContext
    val vault = remember { SecureVault(context) }
    var expanded by remember { mutableStateOf(false) }
    var clients by remember { mutableStateOf(emptyList<HubClient>()) }
    var selected by remember { mutableStateOf<HubClient?>(null) }
    var busy by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf("") }
    var online by remember { mutableStateOf(false) }
    var revision by remember { mutableIntStateOf(0) }
    var confirm by remember { mutableStateOf<(() -> Unit)?>(null) }
    val scope = rememberCoroutineScope()
    fun select(next: HubClient?) {
        online = false
        selected = next
        notice = ""
    }
    fun run(client: HubClient, probeOnly: Boolean = false, work: () -> String) {
        if (busy) return
        busy = true
        scope.launch {
            try {
                notice = withContext(Dispatchers.IO) { work() }
                online = !probeOnly && client.state.grant != null && !client.state.blocked
            } catch (_: Revoked) {
                online = false
                notice = "设备授权已撤销，已清除该 Hub 的本机数据。"
            } catch (_: Exception) {
                online = false
                notice = "连接或授权失败。检查地址、权限和网络后重试。"
            } finally {
                revision++
                busy = false
            }
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        OutlinedButton(enabled = !busy, onClick = {
            clients = HubDirectory.load(vault)
            expanded = !expanded
            if (!expanded) select(null)
        }) { Text(if (expanded) "收起 Hub" else "独立 Hub · 会话与连接") }
        if (!expanded) return@Column
        Text("独立 Hub 在本页前台同步。后台不保证提醒，请在桌面核对审批。")
        Text(if (BuildConfig.LEGACY_LAN) "高风险：此构建允许局域网明文桥接" else "旧版明文 LAN 桥已关闭 · 仅受信 TLS 1.3")
        clients.forEach { target ->
            val p = target.state.profile
            TextButton(enabled = !busy, onClick = {
                if (selected == null) select(target) else confirm = { select(target) }
            }) { Text("${p.displayName} · ${p.accountId} · 待发 ${target.state.queue.size}") }
        }
        val current = selected
        if (current == null) {
            var sharing by remember { mutableStateOf<Boolean?>(null) }
            var space by remember { mutableStateOf("") }
            var name by remember { mutableStateOf("") }
            var id by remember { mutableStateOf("") }
            var account by remember { mutableStateOf("") }
            var url by remember { mutableStateOf("") }
            OutlinedTextField(name, { name = it }, label = { Text("名称") })
            OutlinedTextField(id, { id = it }, label = { Text("Hub ID") })
            OutlinedTextField(account, { account = it }, label = { Text("账号 ID") })
            OutlinedTextField(url, { url = it }, label = { Text("HTTPS 地址") })
            Text("选择通讯范围。共享仅限同一 Hub 已授权成员，不转移私聊、凭据或额度。")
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
        } else key(current) {
            val state = remember(revision) { current.state }
            var ticket by remember { mutableStateOf("") }
            var room by remember { mutableStateOf<String?>(null) }
            var draft by remember(room) { mutableStateOf("") }
            Text("${state.profile.endpointUrl} · ${state.profile.accountId} · ${if (online) "已连接" else "未连接"}")
            Row {
                TextButton(enabled = !busy, onClick = { run(current, probeOnly = true) { current.probe() } }) { Text("测连") }
                TextButton(enabled = !busy, onClick = { confirm = { select(null) } }) { Text("断开") }
                TextButton(enabled = !busy && state.queue.isEmpty(), onClick = {
                    confirm = {
                        HubDirectory.delete(vault, current)
                        clients = HubDirectory.load(vault)
                        select(null)
                    }
                }) { Text("删除本机配置") }
            }
            var workspace by remember { mutableStateOf(state.profile.workspace.orEmpty()) }
            var changeSpace by remember { mutableStateOf(false) }
            Text("本机通讯策略 · " + (state.profile.workspace ?: "隔离账号"))
            Text("当前 Hub 原型没有跨账号授权接口。共享意愿只在本机保存，不会授予远端权限。")
            OutlinedTextField(workspace, { workspace = it }, label = { Text("协作空间 ID（留空退出）") })
            TextButton(enabled = !busy, onClick = { changeSpace = true }) { Text("更改通讯策略") }
            if (changeSpace) AlertDialog(onDismissRequest = { changeSpace = false },
                title = { Text("确认修改本机可见性？") },
                text = { Text("退出会撤销本机共享意愿。已有服务端权限需在原平台撤销。不会迁移聊天记录。") },
                confirmButton = { TextButton(onClick = {
                    changeSpace = false
                    run(current, probeOnly = true) {
                        current.setWorkspace(workspace.trim().ifBlank { null })
                        "本机策略已更新"
                    }
                }) { Text("确认") } },
                dismissButton = { TextButton(onClick = { changeSpace = false }) { Text("取消") } })
            if (state.grant == null) {
                OutlinedTextField(ticket, { ticket = it }, singleLine = true,
                    visualTransformation = PasswordVisualTransformation(), label = { Text("一次性配对码") })
                Button(enabled = !busy && ticket.isNotBlank(), onClick = {
                    val code = ticket
                    ticket = ""
                    run(current) { current.pair(code); current.sync(); "已配对" }
                }) { Text("验证并配对") }
            } else {
                fun sync() = run(current) {
                    current.sync(room)
                    if (current.state.blocked) "版本或身份不兼容，已停止收发并保留队列" else "已同步"
                }
                val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
                LaunchedEffect(online) {
                    while (online) {
                        delay(15000)
                        if (!busy && lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)) sync()
                    }
                }
                Button(enabled = !busy, onClick = { sync() }) { Text("重连并重试 · 待发 ${state.queue.size}") }
                if (state.previews.isEmpty()) Text("暂无会话，重连后仅显示获授权的会话。")
                state.previews.forEach { entry ->
                    val preview = entry.jsonObject
                    val target = preview.field("conversationId")
                    TextButton(enabled = !busy, onClick = { room = target; sync() }) {
                        Text("${preview.field("title")} · 未读 ${preview.field("unreadCount")}")
                    }
                }
                room?.let { target ->
                    state.history[target]?.get("messages")?.jsonArray?.takeLast(50)?.forEach {
                        val message = it.jsonObject
                        Text(message.field("authorId") + " · " + message.field("text"))
                        if ("richMessage" in message || "interactiveAction" in message) RichFallback(null)
                    }
                    state.queue.filter { it.room == target }.forEach { Text("待发 · " + it.text) }
                    OutlinedTextField(draft, { draft = it.take(16000) }, enabled = !busy, label = { Text("消息") })
                    Button(enabled = !busy && draft.isNotBlank() && !state.blocked, onClick = {
                        val text = draft
                        run(current) {
                            current.enqueue(target, text)
                            androidx.compose.runtime.snapshots.Snapshot.withMutableSnapshot {
                                if (draft == text) draft = ""
                            }
                            current.sync(target)
                            if (current.state.blocked) "需升级，保留待发" else "已同步"
                        }
                    }) { Text(if (online) "发送" else "加入待发并重试") }
                }
            }
        }
        if (busy) LinearProgressIndicator()
        Text(notice)
        confirm?.let { action ->
            AlertDialog(onDismissRequest = { confirm = null }, title = { Text("确认离开当前 Hub？") },
                text = { Text("待发 ${selected?.state?.queue?.size} 条。不会转移消息或身份。删除配置将清除本机记录。") },
                confirmButton = { TextButton(onClick = { confirm = null; action() }) { Text("确认") } },
                dismissButton = { TextButton(onClick = { confirm = null }) { Text("取消") } })
        }
    }
}
