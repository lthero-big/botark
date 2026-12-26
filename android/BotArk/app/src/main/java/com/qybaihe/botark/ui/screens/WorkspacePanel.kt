package com.qybaihe.botark.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import com.qybaihe.botark.service.*
import java.util.UUID
import kotlinx.coroutines.delay

@Composable
internal fun WorkspacePanel(
    current: HubClient, peers: List<HubClient>, state: HubState, busy: Boolean,
    submit: (() -> String) -> Unit
) {
    val profile = state.profile
    var space by remember(profile) { mutableStateOf(profile.workspace.orEmpty()) }
    var denied by remember(profile) { mutableStateOf(profile.denied) }
    var confirm by remember { mutableStateOf(false) }
    var selected by remember(profile, state.appliedRevision, state.grant) { mutableStateOf<Contact?>(null) }
    var contacts by remember(profile, state.grant, state.blocked, state.appliedRevision) { mutableStateOf(emptyList<Contact>()) }
    val applied = state.appliedRevision == profile.revision && profile.revision.isNotBlank()
    Text("通讯范围 · " + (profile.workspace?.let { "共享协作空间 · $it" } ?: "隔离账号"))
    Text(when {
        state.grant == null -> "配对后才能同步权限。"
        !current.supportsWorkspace -> "请先测连。未确认 Hub 支持协作时，跨账号通讯关闭。"
        !applied -> "本机策略尚未获 Hub 确认。请重试或在原平台核对权限。"
        else -> "Hub 已确认本机策略。只显示双方均已授权的联系人。"
    })
    OutlinedTextField(space, { space = it }, enabled = !busy, singleLine = true,
        label = { Text("协作空间 ID（留空退出）") })
    if (space.isNotBlank()) {
        ContactAction.entries.forEach { action ->
            Row(verticalAlignment = Alignment.CenterVertically) {
                val visible = action == ContactAction.DIRECTORY || ContactAction.DIRECTORY !in denied
                Checkbox(checked = visible && action !in denied, enabled = !busy && visible,
                    onCheckedChange = { denied = if (it) denied - action else denied + action })
                Text(if (action == ContactAction.DIRECTORY) "允许互相查看目录" else action.label)
            }
        }
    }
    Button(enabled = !busy, onClick = { confirm = true }) {
        Text(if (space.isBlank()) "设为隔离账号" else "确认共享范围")
    }
    if (confirm) AlertDialog(onDismissRequest = { confirm = false },
        title = { Text(if (space.isBlank()) "退出并撤销跨账号通讯？" else "更新 ${space.trim()} 的通讯范围？") },
        text = { Text("账号 ${profile.displayName} · ${profile.accountId} · ${profile.hubId}。关闭目录会阻止所有跨账号通讯。不会迁移历史、凭据、记忆或额度。离线时仅本机生效，远端需等待确认。") },
        confirmButton = { TextButton(enabled = !busy, onClick = {
            confirm = false
            contacts = emptyList()
            val next = space.trim().ifBlank { null }
            val limits = if (next == null) emptySet() else denied
            submit {
                if (current.setWorkspace(next, limits)) "Hub 已确认通讯策略"
                else "仅本机已更新，Hub 未确认"
            }
        }) { Text("确认") } },
        dismissButton = { TextButton(onClick = { confirm = false }) { Text("取消") } })

    if (!applied || !current.supportsWorkspace || profile.workspace == null ||
        ContactAction.DIRECTORY in profile.denied || state.blocked) return
    OutlinedButton(enabled = !busy, onClick = {
        contacts = emptyList()
        submit {
            contacts = current.contacts(peers)
            if (contacts.isEmpty()) "没有已授权的联系人" else "已刷新通讯录"
        }
    }) { Text("查看已授权 Bot") }
    LaunchedEffect(contacts, selected) {
        if (contacts.isNotEmpty()) {
            val deadline = contacts.minOf { it.grant.expiresAtMs }
            val ttl = (deadline - System.currentTimeMillis()).coerceAtLeast(0L)
            delay(if (selected == null) minOf(ttl, 60000L) else ttl)
            selected = null
            contacts = emptyList()
        }
    }
    contacts.forEach { contact ->
        key(contact) {
            Text("从 ${contact.sender}")
            Text("到 ${contact.label}")
            var chosen by remember { mutableStateOf<ContactAction?>(null) }
            contact.allowed.filter { it != ContactAction.DIRECTORY }.forEach { action ->
                TextButton(enabled = !busy, onClick = { selected = contact; chosen = action }) { Text(action.label) }
            }
            chosen?.let { action ->
                var input by remember { mutableStateOf("") }
                val id = remember(input) { UUID.randomUUID().toString() }
                AlertDialog(onDismissRequest = { if (!busy) { selected = null; chosen = null } },
                    title = { Text(action.label) },
                    text = {
                        Column {
                            Text("${contact.sender} → ${contact.label}")
                            Text("仅提交本次输入，不附加聊天历史。")
                            OutlinedTextField(input, { input = it.take(16000) }, enabled = !busy,
                                label = { Text(if (action == ContactAction.GROUP) "群聊 ID" else "本次请求") })
                        }
                    },
                    confirmButton = { TextButton(enabled = !busy && input.isNotBlank(), onClick = {
                        val request = input
                        submit {
                            val status = try {
                                current.dispatch(peers, contact, action, request, id)
                            } catch (e: Exception) {
                                contacts = emptyList()
                                throw e
                            } finally {
                                selected = null
                                chosen = null
                            }
                            if (status == "accepted") "Hub 已受理" else "Hub 已确认完成"
                        }
                    }) { Text("确认提交") } },
                    dismissButton = { TextButton(enabled = !busy, onClick = { selected = null; chosen = null }) { Text("取消") } })
            }
        }
    }
}
