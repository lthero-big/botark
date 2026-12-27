package com.qybaihe.botark.ui.screens

import android.content.ClipData
import android.content.ClipboardManager
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.qybaihe.botark.service.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*

private val linkToken = Regex("""(?i:https://[^/\s]+/c/|botark://c/)[^\s<>"，。]+""")

@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
internal fun LinkedBody(state: HubState, row: JsonObject, room: String, displayed: String,
    navigate: (MessageLink) -> Unit, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    var menu by remember { mutableStateOf(false) }
    val body = row.displayBody()
    val links = remember(body) {
        linkToken.findAll(body).map { it.value }.distinct().take(5).toList()
    }
    fun copy(label: String, value: String) {
        context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(label,value))
        Toast.makeText(context,"已复制$label",Toast.LENGTH_SHORT).show()
        menu = false
    }
    fun open(value: String) {
        val link = MessageLink.parse(value)
        if (link != null) navigate(link)
        else Toast.makeText(context,UNAVAILABLE_MESSAGE,Toast.LENGTH_SHORT).show()
    }
    Box {
        Text(displayed,modifier.combinedClickable(onLongClickLabel = "消息操作",
            onLongClick = { menu = true }, onClick = {
                if (links.size == 1) open(links.single()) else menu = true
            }))
        DropdownMenu(expanded = menu,onDismissRequest = { menu = false }) {
            val url = state.permalink(room,row)
            DropdownMenuItem(text = { Text("复制消息正文") },onClick = { copy("消息正文",body) })
            DropdownMenuItem(enabled = url != null,text = { Text("复制消息链接") },
                onClick = { url?.let { copy("消息链接",it) } })
            if (url == null) Text("需已同步消息及有效的 Hub 公共地址",Modifier.padding(12.dp))
        }
    }
    links.forEach { raw ->
        TextButton(onClick = { open(raw) }) { Text("打开消息链接 · ${raw.take(72)}",maxLines = 2) }
    }
}

@Composable
internal fun ReferenceCards(client: HubClient, row: JsonObject, navigate: (MessageLink) -> Unit,
    changed: () -> Unit) {
    (row["references"] as? JsonArray).orEmpty().take(5).forEach { value ->
        val ref = value as? JsonObject ?: return@forEach
        key(ref) {
            var expanded by remember { mutableStateOf(false) }
            var preview by remember { mutableStateOf<ReferencePreview?>(null) }
            var failed by remember { mutableStateOf(false) }
            var image by remember { mutableStateOf<android.graphics.Bitmap?>(null) }
            var fileId by remember { mutableStateOf<String?>(null) }
            val lifecycle = LocalLifecycleOwner.current.lifecycle
            // Never retain source content in history, saved state or the background.
            LaunchedEffect(expanded,lifecycle,fileId) {
                if (!expanded) return@LaunchedEffect
                lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
                    try {
                        while (isActive) {
                            preview = withContext(Dispatchers.IO) { client.resolveReference(ref) }
                            fileId?.let { id ->
                                require(preview?.files?.any { it.id("attachmentId") == id } == true)
                                if (image == null) image = withContext(Dispatchers.IO) {
                                    thumbnail(client.referenceImage(ref,id))
                                }
                            }
                            delay(10000)
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        failed = true
                        changed()
                    } finally {
                        preview = null
                        image = null
                    }
                }
            }
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(horizontal = 12.dp)) {
                    TextButton(onClick = { expanded = !expanded; failed = false; fileId = null }) {
                        Text(when {
                            !expanded -> "查看引用"
                            failed -> UNAVAILABLE_MESSAGE
                            preview == null -> "正在验证访问权限…"
                            else -> "收起引用"
                        })
                    }
                    preview?.let { data ->
                        Text(data.text,maxLines = 5)
                        data.files.forEach { file ->
                            val name = file.string("name").orEmpty().take(60)
                            if (file.string("mimeType") in imageTypes && client.state.grant?.attachmentRead == true)
                                TextButton(onClick = { fileId = file.id("attachmentId") }) { Text("预览图片 · $name") }
                            else Text("附件 · $name")
                        }
                        image?.let { bitmap ->
                            androidx.compose.foundation.Image(bitmap.asImageBitmap(),"引用图片",Modifier.heightIn(max = 180.dp))
                        }
                        TextButton(onClick = { navigate(data.link) }) { Text("跳转原文") }
                    }
                }
            }
        }
    }
}

// Keep the original lazy list mounted, including its exact pixel offset and draft.
@Composable
internal fun MessageReader(client: HubClient, initial: MessageLink, close: () -> Unit, changed: () -> Unit) {
    var stack by remember { mutableStateOf(listOf(ReadingFrame(initial))) }
    fun back() {
        if (stack.size == 1) close() else stack = stack.dropLast(1)
    }
    Dialog(onDismissRequest = ::back) {
        Surface(shape = MaterialTheme.shapes.large) {
            Column(Modifier.fillMaxWidth().fillMaxHeight(.85f).padding(12.dp)) {
                TextButton(onClick = ::back) { Text("返回原会话 / 阅读位置") }
                key(stack.size,stack.last()) {
                    val frame = stack.last()
                    val list = rememberLazyListState()
                    var window by remember { mutableStateOf<MessageWindow?>(null) }
                    var failed by remember { mutableStateOf(false) }
                    var highlight by remember { mutableStateOf(false) }
                    var loading by remember { mutableStateOf(false) }
                    var pageJob by remember { mutableStateOf<Job?>(null) }
                    val scope = rememberCoroutineScope()
                    val lifecycle = LocalLifecycleOwner.current.lifecycle
                    fun follow(link: MessageLink) {
                        if (!link.matches(client.state)) { failed = true; window = null; return }
                        val anchor = window?.rows?.getOrNull(list.firstVisibleItemIndex)?.id("messageId") ?: return
                        val pos = ReadingPosition(anchor,list.firstVisibleItemScrollOffset)
                        stack = (stack.dropLast(1) + frame.copy(position = pos) + ReadingFrame(link)).takeLast(10)
                    }
                    suspend fun load(previous: MessageWindow?, earlier: Boolean = false) {
                        loading = true
                        try {
                            val data = withContext(Dispatchers.IO) { client.messageWindow(frame.destination,previous,earlier) }
                            window = data
                            if (previous == null) {
                                list.scrollToItem(data.target,frame.position?.offset ?: 0)
                                highlight = frame.position == null
                            }
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Exception) {
                            window = null
                            failed = true
                            changed()
                        } finally { loading = false }
                    }
                    LaunchedEffect(lifecycle) {
                        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
                            try {
                                load(null)
                                delay(1800)
                                highlight = false
                                awaitCancellation()
                            } finally { pageJob?.cancel(); window = null }
                        }
                    }
                    val data = window
                    if (data == null) Text(if (failed) UNAVAILABLE_MESSAGE else "正在定位…")
                    else {
                        Text(data.title,maxLines = 1,style = MaterialTheme.typography.titleMedium)
                        if (data.before) TextButton(enabled = !loading,onClick = {
                            pageJob = scope.launch { load(data,true) }
                        }) { Text("加载更早消息") }
                        LazyColumn(Modifier.weight(1f),state = list) {
                            items(data.rows,key = { it.id("messageId") }) { row ->
                                val focus = row.id("messageId") == frame.link.message
                                Column(if (focus && highlight) Modifier.background(MaterialTheme.colorScheme.secondaryContainer)
                                    else Modifier) {
                                    if (row.string("status") == "deleted") Text(UNAVAILABLE_MESSAGE)
                                    else {
                                        LinkedBody(client.state,row,frame.link.room,
                                            row.field("authorId") + " · " + row.displayBody(),::follow)
                                        ReferenceCards(client,row,::follow,changed)
                                    }
                                    HorizontalDivider()
                                }
                            }
                        }
                        if (data.after) TextButton(enabled = !loading,onClick = {
                            pageJob = scope.launch { load(data) }
                        }) { Text("加载更新消息") }
                    }
                }
            }
        }
    }
}
