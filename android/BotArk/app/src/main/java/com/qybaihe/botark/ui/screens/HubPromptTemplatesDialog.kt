package com.qybaihe.botark.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.qybaihe.botark.model.SyncedPromptTemplate
import com.qybaihe.botark.service.*
import com.qybaihe.botark.tr
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Never shows the server's own message: a rejected secret must not be repeated on screen. */
internal fun describePromptFailure(error: Exception, client: HubClient?, writing: Boolean): String = when {
    error is PromptTemplateConflict -> tr("该模板已在其他设备修改，列表已更新，请确认后再操作。")
    error is HubRejected && error.status in setOf(404, 405, 501) -> tr("此服务器版本不支持快捷模板。")
    error is HubRejected && error.errorCode == "CONFLICT" -> tr("触发词已被其他模板使用，请换一个。")
    error is HubRejected && error.errorCode == "SECRET_REJECTED" ->
        tr("内容疑似包含密钥或令牌，服务器已拒绝保存。请删除后重试。")
    error is HubRejected && error.errorCode == "PROMPT_TEMPLATE_LIMIT_EXCEEDED" -> tr("模板数量已达上限（200 个）。")
    error is HubRejected && error.status == 400 -> tr("服务器未接受这些内容，请检查后重试。")
    error is HubRejected || error is Unauthorized || error is Revoked || error is MustChangePassword ||
        error is ClockSkew || error is javax.net.ssl.SSLException -> describeHubFailure(error, client)
    error is java.io.IOException ->
        if (writing) tr("网络连接失败，更改未确认保存，请联网后重试。") else tr("无法读取模板，请检查网络后重试。")
    else -> describeHubFailure(error, client)
}

/** Signed in to a Hub: only that account's templates, never mixed with the paired desktop's. */
internal fun composerTemplates(client: HubClient?, desktop: List<SyncedPromptTemplate>) =
    if (client == null || client.state.grant == null) desktop else client.promptLibrary?.visible.orEmpty()

/** Templates for the desktop chat composers. Read when a chat opens or the app returns to it. */
@Composable
internal fun rememberComposerTemplates(
    desktop: List<SyncedPromptTemplate>,
    active: Boolean
): List<SyncedPromptTemplate> {
    val context = LocalContext.current.applicationContext
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var resolved by remember { mutableStateOf(false) }
    var client by remember { mutableStateOf<HubClient?>(null) }
    var revision by remember { mutableIntStateOf(0) }
    LaunchedEffect(active, lifecycle) {
        resolved = false
        if (!active) return@LaunchedEffect
        val scope = this
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            val selected = withContext(Dispatchers.IO) {
                runCatching {
                    val vault = SecureVault(context)
                    selectedHub(HubDirectory.load(vault), vault.prefs.getString(ACTIVE_HUB, null))
                }.getOrNull()
            }
            client = selected
            resolved = true
            if (selected == null || selected.state.grant == null) return@repeatOnLifecycle
            val observer = selected.observeAuthInvalidation { scope.launch { revision++ } }
            try {
                try {
                    withContext(Dispatchers.IO) { selected.refreshPromptTemplates() }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // The slash menu is optional here. The Hub page reports why reading failed.
                }
                revision++
                awaitCancellation()
            } finally {
                observer.close()
            }
        }
    }
    return remember(resolved, client, revision, desktop) {
        if (resolved) composerTemplates(client, desktop) else emptyList()
    }
}

/** View, create, edit and delete the account's templates. The open editor lives in [HubClient]. */
@Composable
internal fun HubPromptTemplatesDialog(
    client: HubClient,
    revision: Int,
    readOnly: Boolean,
    onChanged: () -> Unit,
    onDismiss: () -> Unit
) {
    val scope = rememberCoroutineScope()
    var tick by remember { mutableIntStateOf(0) }
    var working by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf("") }
    var deleting by remember { mutableStateOf<SyncedPromptTemplate?>(null) }
    var discarding by remember { mutableStateOf(false) }
    val library = remember(revision, tick) { client.promptLibrary }
    val editor = remember(revision, tick) { client.promptEditor }

    fun run(work: () -> Unit, failed: (Exception) -> Unit, done: () -> Unit = {}) {
        if (working) return
        working = true
        notice = ""
        scope.launch {
            try {
                withContext(Dispatchers.IO) { work() }
                done()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                failed(e)
            } finally {
                working = false
                tick++
                onChanged()
            }
        }
    }
    fun load() = run(client::refreshPromptTemplates, { notice = describePromptFailure(it, client, writing = false) })
    fun update(change: (PromptEditor) -> PromptEditor) {
        client.updatePromptEditor(change)
        tick++
    }
    fun save() {
        val current = client.promptEditor ?: return
        val problem = promptDraftProblem(current.draft.normalized())
        if (problem != null) return update { it.copy(error = problem) }
        run(
            work = { client.savePromptTemplate(current.id, current.draft, current.base) },
            failed = { e ->
                client.updatePromptEditor {
                    if (e is PromptTemplateConflict) it.copy(conflict = e, error = null)
                    else it.copy(error = describePromptFailure(e, client, writing = true))
                }
            },
            done = {
                client.closePromptEditor()
                notice = tr("模板已保存")
            }
        )
    }
    fun close() {
        client.closePromptEditor()
        discarding = false
        tick++
    }
    fun back() {
        val current = client.promptEditor
        when {
            working -> Unit
            current == null -> onDismiss()
            current.changed -> discarding = true
            else -> close()
        }
    }

    LaunchedEffect(client) { load() }

    Dialog(onDismissRequest = ::back, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize()) {
            Column(
                verticalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(16.dp)
            ) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(enabled = !working, onClick = ::back) { Text(tr("返回")) }
                    if (editor == null) TextButton(enabled = !working, onClick = { load() }) { Text(tr("刷新")) }
                }
                Text(tr("快捷模板"), style = MaterialTheme.typography.titleLarge)
                if (working) LinearProgressIndicator(Modifier.fillMaxWidth())
                if (notice.isNotEmpty()) Text(notice)
                if (readOnly) Text(tr("当前设备没有写入权限，只能查看模板。"))
                if (editor == null) TemplateList(
                    library = library,
                    enabled = !working,
                    readOnly = readOnly,
                    onEdit = { client.openPromptEditor(it); notice = ""; tick++ },
                    onDelete = { deleting = it }
                ) else TemplateEditor(
                    editor = editor,
                    enabled = !working && !readOnly,
                    onChange = { draft -> update { it.copy(draft = draft, error = null) } },
                    onSave = ::save
                )
            }
        }
    }

    editor?.conflict?.let { conflict ->
        ConflictDialog(
            latest = conflict.latest,
            onKeepMine = { update { it.keepMine() }; save() },
            onUseLatest = {
                // The Hub already has this version, so there is nothing left to save.
                close()
                load()
            },
            onContinue = { update { it.copy(conflict = null) } }
        )
    }
    if (discarding) AlertDialog(
        onDismissRequest = { discarding = false },
        title = { Text(tr("放弃未保存的修改？")) },
        confirmButton = { TextButton(onClick = ::close) { Text(tr("放弃修改")) } },
        dismissButton = { TextButton(onClick = { discarding = false }) { Text(tr("继续编辑")) } }
    )
    deleting?.let { template ->
        AlertDialog(
            onDismissRequest = { deleting = null },
            title = { Text(tr("删除此模板？")) },
            text = { Text(template.title + "\n\n" + tr("会同时从网页和其他设备删除，无法恢复。")) },
            confirmButton = {
                TextButton(onClick = {
                    deleting = null
                    run(
                        work = { client.deletePromptTemplate(template) },
                        failed = { notice = describePromptFailure(it, client, writing = true) },
                        done = { notice = tr("模板已删除") }
                    )
                }) { Text(tr("删除")) }
            },
            dismissButton = { TextButton(onClick = { deleting = null }) { Text(tr("取消")) } }
        )
    }
}

@Composable
private fun TemplateList(
    library: HubPromptLibrary?,
    enabled: Boolean,
    readOnly: Boolean,
    onEdit: (PromptEditor) -> Unit,
    onDelete: (SyncedPromptTemplate) -> Unit
) {
    if (library == null) return
    if (!readOnly) Button(enabled = enabled, onClick = { onEdit(PromptEditor()) }) { Text(tr("新建模板")) }
    if (library.untouched) Text(tr("以下是内置模板，修改并保存后才会同步。"))
    if (library.visible.isEmpty()) Text(tr("还没有模板。"))
    library.visible.forEach { template ->
        Surface(tonalElevation = 1.dp, shape = MaterialTheme.shapes.small, modifier = Modifier.fillMaxWidth()) {
            Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                Text(template.title, style = MaterialTheme.typography.titleSmall)
                val labels = listOfNotNull(template.trigger?.let { "/$it" }, template.category)
                if (labels.isNotEmpty()) Text(labels.joinToString(" · "), style = MaterialTheme.typography.labelMedium)
                Text(
                    text = template.description ?: template.body,
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis
                )
                Row {
                    TextButton(enabled = enabled, onClick = { onEdit(PromptEditor(template)) }) {
                        Text(if (readOnly) tr("查看") else tr("编辑"))
                    }
                    if (!readOnly && !library.untouched)
                        TextButton(enabled = enabled, onClick = { onDelete(template) }) { Text(tr("删除")) }
                }
            }
        }
    }
}

@Composable
private fun TemplateEditor(
    editor: PromptEditor,
    enabled: Boolean,
    onChange: (PromptDraft) -> Unit,
    onSave: () -> Unit
) {
    val draft = editor.draft
    val wide = Modifier.fillMaxWidth()
    OutlinedTextField(draft.title, { onChange(draft.copy(title = it)) }, wide, enabled = enabled,
        singleLine = true, label = { Text(tr("标题")) })
    OutlinedTextField(draft.trigger, { onChange(draft.copy(trigger = it)) }, wide, enabled = enabled,
        singleLine = true, label = { Text(tr("触发词（可选，输入 / 时匹配）")) })
    OutlinedTextField(draft.body, { onChange(draft.copy(body = it)) }, wide, enabled = enabled,
        minLines = 5, label = { Text(tr("模板内容")) })
    OutlinedTextField(draft.description, { onChange(draft.copy(description = it)) }, wide, enabled = enabled,
        singleLine = true, label = { Text(tr("说明（可选）")) })
    OutlinedTextField(draft.category, { onChange(draft.copy(category = it)) }, wide, enabled = enabled,
        singleLine = true, label = { Text(tr("分类（可选）")) })
    editor.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    Button(enabled = enabled && editor.changed, onClick = onSave) { Text(tr("保存")) }
}

@Composable
private fun ConflictDialog(
    latest: SyncedPromptTemplate?,
    onKeepMine: () -> Unit,
    onUseLatest: () -> Unit,
    onContinue: () -> Unit
) = AlertDialog(
    onDismissRequest = onContinue,
    title = { Text(if (latest != null) tr("模板已在其他设备修改") else tr("模板已在其他设备删除")) },
    text = {
        Column(Modifier.heightIn(max = 320.dp).verticalScroll(rememberScrollState())) {
            if (latest != null) {
                Text(tr("最新版本："))
                val labels = listOfNotNull(latest.trigger?.let { "/$it" }, latest.category, latest.description)
                Text((listOf(latest.title) + labels + latest.body).joinToString("\n"))
            } else Text(tr("你的输入仍然保留，可以另存为新模板。"))
        }
    },
    confirmButton = {
        TextButton(onClick = onKeepMine) { Text(if (latest != null) tr("保留我的") else tr("另存为新模板")) }
    },
    dismissButton = {
        Row {
            TextButton(onClick = onContinue) { Text(tr("继续编辑")) }
            TextButton(onClick = onUseLatest) { Text(if (latest != null) tr("采用最新") else tr("放弃修改")) }
        }
    }
)
