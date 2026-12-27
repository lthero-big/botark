package com.qybaihe.botark.ui.screens

import android.Manifest
import android.os.Build
import android.content.Intent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.NotificationManagerCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import android.provider.Settings
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.qybaihe.botark.service.*

internal typealias ChangeCollab = (Collaboration, CollabAction, String) -> Unit

@Composable
private fun Initial(name: String) {
    Surface(shape = CircleShape, color = MaterialTheme.colorScheme.secondaryContainer) {
        Box(Modifier.size(28.dp), contentAlignment = Alignment.Center) {
            Text(name.take(1), style = MaterialTheme.typography.labelLarge)
        }
    }
}

private fun BotRoute.identity() = "$provider · $account · $bot · $hub"

@Composable
internal fun RunCard(run: Collaboration, writable: Boolean, change: ChangeCollab,
    open: ((Topic) -> Unit)? = null, answer: String? = null) {
    var expanded by remember(run.topic,run.runId) { mutableStateOf(open == null) }
    Card(Modifier.fillMaxWidth().padding(vertical = 3.dp)) {
        Column(Modifier.padding(10.dp)) {
            TextButton(onClick = { expanded = !expanded }, modifier = Modifier.fillMaxWidth()) {
                Initial(run.caller)
                Text(" → ")
                Initial(run.target)
                Text("  ${run.caller} → ${run.target} · ${run.label}",Modifier.weight(1f),
                    maxLines = 2,overflow = TextOverflow.Ellipsis)
                Text(if (expanded) "收起" else "展开")
            }
            if (expanded) {
                Text(run.topic.caller.identity() + "\n→ " + run.topic.target.identity(),
                    style = MaterialTheme.typography.bodySmall)
                Text("主题 ${run.title} · 第 ${run.data.stringTurn()} 轮")
                run.audit?.let {
                    Text("${it.modeUsed} · 记忆 v${it.memoryVersion} · 近期 ${it.recentTurnsIncluded} 轮 · 约 ${it.estimatedTokens} tokens",
                        style = MaterialTheme.typography.bodySmall)
                }
                Text("问题  " + run.data.string("coreQuestion").orEmpty())
                if (answer != null) Text("原始答复  $answer")
                else run.data.string("replySummary")?.let { Text("摘要  $it") }
                run.errorSummary?.let { Text(it,color = MaterialTheme.colorScheme.error) }
                Row {
                    if (open != null) TextButton(onClick = { open(run.topic) }) { Text("原文与历史") }
                    RunAction(run,writable,change)
                }
            }
        }
    }
}

private fun kotlinx.serialization.json.JsonObject.stringTurn() = get("turnIndex")?.toString() ?: "—"

@Composable
private fun RunAction(run: Collaboration, writable: Boolean, change: ChangeCollab) {
    if (run.active || run.retryable) TextButton(enabled = writable,onClick = {
        change(run,if (run.active) CollabAction.CANCEL else CollabAction.RETRY,"")
    }) { Text(if (run.active) "取消" else "重试") }
}

@Composable
private fun NotificationControls(muted: Boolean, mute: () -> Unit) {
    val context = LocalContext.current
    val poster = remember(context) { LocalNotificationPoster(context) }
    val manager = remember(context) { NotificationManagerCompat.from(context) }
    var granted by remember { mutableStateOf(poster.hasPermission()) }
    var enabled by remember { mutableStateOf(manager.areNotificationsEnabled()) }
    fun refresh() {
        granted = poster.hasPermission()
        enabled = manager.areNotificationsEnabled() &&
            manager.getNotificationChannel("hub_collab")?.importance != android.app.NotificationManager.IMPORTANCE_NONE
    }
    LifecycleResumeEffect(context) {
        refresh()
        onPauseOrDispose { }
    }
    val request = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { refresh() }
    Text(if (granted && enabled) "系统通知已开启" else "系统通知未开启")
    if (Build.VERSION.SDK_INT >= 33 && !granted) {
        TextButton(onClick = { request.launch(Manifest.permission.POST_NOTIFICATIONS) }) { Text("允许通知") }
    }
    Row {
        TextButton(onClick = mute) { Text(if (muted) "恢复提醒" else "静音此账号") }
        TextButton(onClick = {
            context.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE,context.packageName))
        }) { Text("系统通知设置") }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun CollabPanel(feed: CollabFeed,room: String?,muted: Boolean,writable: Boolean,
    syncWrite: Boolean?, account: String, sheet: Boolean,selected: Topic?,notice: String,show: (Boolean,Topic?) -> Unit,
    mute: () -> Unit,change: ChangeCollab) {
    val permission = when (syncWrite) {
        false -> "只读 · 当前设备缺少 sync:write 权限"
        null -> "只读 · 设备写入权限待核实"
        true -> null
    }
    feed.error?.let { Text(it) }
    permission?.let { Text(it) }
    val active = feed.runs.filter { it.active && (room == null || it.topic.room == room) }
    var all by remember(room) { mutableStateOf(false) }
    active.take(if (all) active.size else 1).forEach { run ->
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("${run.target} (${run.topic.target.account}) · ${run.label} " +
                run.errorSummary.orEmpty(),Modifier.weight(1f),maxLines = 2,overflow = TextOverflow.Ellipsis)
            RunAction(run,writable,change)
        }
    }
    if (active.size > 1) TextButton(onClick = { all = !all }) {
        Text(if (all) "收起" else "查看全部 ${active.size} 项协作")
    }
    if (room == null) return
    TextButton(onClick = { show(true,null) }) { Text("协作历史 · ${feed.threads.size}") }
    if (!sheet) return
    ModalBottomSheet(onDismissRequest = { show(false,null) }) {
        LazyColumn(Modifier.fillMaxWidth().padding(horizontal = 16.dp).imePadding(),
            contentPadding = PaddingValues(bottom = 32.dp)) {
            item {
                Text("协作历史",style = MaterialTheme.typography.titleLarge)
                Text(notice)
                feed.error?.let { Text(it) }
                permission?.let { Text(it) }
                NotificationControls(muted,mute)
                if (selected != null) TextButton(onClick = { show(true,null) }) { Text("返回全部主题") }
            }
            if (selected == null) {
                if (feed.threads.isEmpty()) item { Text("暂无可见主题") }
                if (feed.threads.size >= 200) item { Text("Hub 最多返回最近 200 个主题") }
                items(feed.threads) { thread ->
                    TextButton(onClick = { show(true,thread.topic) }) {
                        Text("${thread.title} · ${thread.caller} → ${thread.target} · " +
                            (if (thread.legacy) "历史归档 · 只读" else when (thread.status) {
                                "active" -> "进行中"
                                "archived" -> "已归档"
                                else -> "已关闭"
                            }) + "\n" + thread.topic.target.identity())
                    }
                }
            } else {
                val detail = feed.detail?.takeIf { it.thread.topic == selected }
                if (detail == null) item { Text("正在加载或主题不可访问") }
                else {
                    val thread = detail.thread
                    item {
                        Text(thread.title,style = MaterialTheme.typography.titleMedium)
                        Text(thread.topic.caller.identity() + "\n→ " + thread.topic.target.identity())
                        if (thread.legacy) Text("历史归档 · 只读")
                        val owns = thread.ownsTopic(account)
                        if (!thread.legacy && (thread.status == "active" || (owns && thread.status == "archived"))) {
                            val archive = thread.status == "active"
                            TextButton(enabled = writable,onClick = {
                                change(thread,if (archive) CollabAction.ARCHIVE else CollabAction.REOPEN,"")
                            }) { Text(if (archive) "归档" else "重开") }
                        }
                        if (owns && thread.status in setOf("active","archived")) {
                            var label by remember(selected) { mutableStateOf("") }
                            OutlinedTextField(label,{ label = it.take(64) },label = { Text("同一对好友的新主题") })
                            TextButton(enabled = writable && label.isNotBlank(),onClick = {
                                change(thread,CollabAction.CREATE,label)
                            }) { Text("新开主题") }
                        }
                        if (detail.runs.size >= 200) Text("Hub 最多返回最近 200 轮")
                    }
                    detail.memory?.let { memory ->
                        item { Text("记忆 v${memory.version} · 覆盖 ${memory.coveredTurnCount} 轮") }
                        items(memory.entries) { entry ->
                            Text("第 ${entry.turnIndex} 轮 · ${entry.coreAnswer}")
                            entry.constraints.forEach { Text("约束 · $it") }
                            entry.decisions.forEach { Text("决定 · $it") }
                            HorizontalDivider()
                        }
                    }
                    items(detail.archive) { turn ->
                        Text(turn.author,style = MaterialTheme.typography.labelLarge)
                        Text(turn.text)
                        HorizontalDivider()
                    }
                    items(detail.runs) { run ->
                        RunCard(run,writable,change,answer = run.data.string("inboundMessageId")?.let { detail.answers[it] })
                    }
                }
            }
        }
    }
}
