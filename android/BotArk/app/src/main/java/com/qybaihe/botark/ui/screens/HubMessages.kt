package com.qybaihe.botark.ui.screens

import android.content.ContentResolver
import android.graphics.BitmapFactory
import android.net.Uri
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.qybaihe.botark.service.*
import java.io.ByteArrayOutputStream
import java.util.Base64
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.collectLatest
import kotlinx.serialization.json.*

internal fun ContentResolver.readUpload(uri: Uri, used: Long): Upload {
    require(uri.scheme == "content")
    val type = requireNotNull(getType(uri))
    require(type in imageTypes)
    val out = ByteArrayOutputStream()
    requireNotNull(openInputStream(uri)).use { input ->
        val buffer = ByteArray(16384)
        while (true) {
            val n = input.read(buffer)
            if (n < 0) break
            checkImageSize(used + out.size().toLong() + n)
            out.write(buffer, 0, n)
        }
    }
    checkImageSize(out.size().toLong())
    return Upload(type, Base64.getEncoder().encodeToString(out.toByteArray()))
}

internal fun thumbnail(bytes: ByteArray): android.graphics.Bitmap {
    val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true; inSampleSize = 1 }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
    require(opts.outWidth in 1..32768 && opts.outHeight in 1..32768)
    while (maxOf(opts.outWidth, opts.outHeight) / opts.inSampleSize > 1280) opts.inSampleSize *= 2
    opts.inJustDecodeBounds = false
    return requireNotNull(BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts))
}

@Composable
internal fun HubMessages(
    client: HubClient,
    state: HubState,
    room: String,
    busy: Boolean,
    limit: Int,
    autoFold: Boolean,
    runs: List<Collaboration>,
    writable: Boolean,
    change: ChangeCollab,
    open: (Topic) -> Unit,
    quote: (QuoteDraft) -> Unit,
    changed: () -> Unit,
    navigate: (MessageLink, MessageTextQuoteSelector?) -> Unit,
    failure: (Exception) -> Unit
) {
    val rows = remember(state.history[room]) { state.messages(room) }
    if (rows.isEmpty()) return
    val cards = remember(runs) { runs.groupBy { it.data.string("sourceMessageId") } }
    val start = rows.indexOfFirst { it.string("messageId") == state.anchors[room] }.coerceAtLeast(0)
    val list = rememberLazyListState(start)
    val scope = rememberCoroutineScope()
    val shown = remember { mutableStateMapOf<String, Boolean>() }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val window = LocalWindowInfo.current
    var back by remember { mutableStateOf<Pair<Int, Int>?>(null) }
    var image by remember { mutableStateOf<android.graphics.Bitmap?>(null) }
    var localHighlight by remember(room) { mutableStateOf<Pair<String, MessageTextQuoteSelector>?>(null) }
    val active by rememberUpdatedState(!busy && !state.blocked)
    val onChange by rememberUpdatedState(changed)
    val onFailure by rememberUpdatedState(failure)
    LaunchedEffect(rows, lifecycle, window, state.blocked) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            snapshotFlow {
                if (!active || !window.isWindowFocused || list.isScrollInProgress || image != null) emptyList()
                else rows.mapNotNull { it.string("messageId") }.filter { shown[it] == true }
            }.collectLatest { ids ->
                if (ids.isEmpty()) return@collectLatest
                delay(350)
                try {
                    val before = client.state
                    withContext(Dispatchers.IO) { client.visible(room, ids) }
                    if (before != client.state) onChange()
                } catch (e: Exception) { onFailure(e) }
            }
        }
    }
    LaunchedEffect(localHighlight) {
        if (localHighlight != null) {
            delay(4000)
            localHighlight = null
        }
    }
    back?.let { (index, offset) ->
        TextButton(onClick = {
            scope.launch { list.scrollToItem(index.coerceAtMost(rows.lastIndex), offset) }
            back = null
        }) { Text("返回阅读位置") }
    }
    LazyColumn(Modifier.fillMaxWidth().height(320.dp), state = list) {
        itemsIndexed(rows, key = { index, row -> row.string("messageId") ?: index }) { _, row ->
            val id = row.string("messageId")
            val deleted = row.string("status") == "deleted"
            val body = if (deleted) "" else row.displayBody()
            val forceExpanded = id != null && localHighlight?.first == id
            val full = forceExpanded || expandedByDefault(body.length, limit, autoFold, id?.let { state.expanded[room]?.get(it) })
            val visibleLength = if (full || id == null) body.length else safeTruncateLength(body, limit)
            val visibleBody = if (visibleLength >= body.length) body else body.substring(0, visibleLength)
            val isFolded = visibleLength < body.length
            val quotable = !busy && !deleted && isSelectionQuotableMessage(row, room)
            val replyId = row.string("replyToMessageId")
            val selectionRef = remember(row, replyId) { findSelectionReferenceForReply(row, replyId) }
            if (id != null) DisposableEffect(id) { onDispose { shown.remove(id) } }

            if (selectionRef != null && !deleted) {
                val status = selectionRef.selectionStatus
                val resolved = selectionRef.resolvedSelection
                val sameRoom = selectionRef.sourceHubId == state.profile.hubId &&
                    selectionRef.sourceConversationId == room
                val localIndex = if (sameRoom) state.indexOfMessage(room, selectionRef.sourceMessageId) else -1
                if (status != null && status.isAuthorizedExcerpt && resolved != null) {
                    TextButton(onClick = {
                        if (localIndex >= 0 && rows[localIndex].string("status") != "deleted") {
                            back = list.firstVisibleItemIndex to list.firstVisibleItemScrollOffset
                            localHighlight = selectionRef.sourceMessageId to resolved
                            scope.launch {
                                if (rows[localIndex].displayBody().length > limit) {
                                    runCatching {
                                        withContext(Dispatchers.IO) {
                                            client.setExpanded(room, selectionRef.sourceMessageId, true)
                                        }
                                        onChange()
                                    }
                                }
                                list.scrollToItem(localIndex)
                            }
                        } else if (stableId(selectionRef.sourceMessageId) && stableId(selectionRef.sourceConversationId)) {
                            navigate(
                                MessageLink(
                                    selectionRef.sourceConversationId,
                                    selectionRef.sourceMessageId,
                                    selectionRef.sourceHubId,
                                    null
                                ),
                                resolved
                            )
                        }
                    }) {
                        Text(
                            text = "↪ ${resolved.exact}",
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                } else {
                    val degradedNotice = status?.degradedNotice ?: UNAVAILABLE_MESSAGE
                    if (status == QuoteSelectionStatus.SOURCE_EDITED_UNMATCHED &&
                        stableId(selectionRef.sourceMessageId) &&
                        stableId(selectionRef.sourceConversationId)
                    ) {
                        TextButton(onClick = {
                            if (localIndex >= 0 && rows[localIndex].string("status") != "deleted") {
                                back = list.firstVisibleItemIndex to list.firstVisibleItemScrollOffset
                                localHighlight = null
                                scope.launch { list.scrollToItem(localIndex) }
                            } else {
                                navigate(
                                    MessageLink(
                                        selectionRef.sourceConversationId,
                                        selectionRef.sourceMessageId,
                                        selectionRef.sourceHubId,
                                        null
                                    ),
                                    null
                                )
                            }
                        }) {
                            Text("↪ $degradedNotice", maxLines = 2)
                        }
                    } else {
                        Text(
                            text = "↪ $degradedNotice",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp)
                        )
                    }
                }
            } else if (replyId != null && !deleted) {
                val index = state.indexOfMessage(room, replyId)
                if (index < 0 && stableId(replyId) && stableId(room)) TextButton(onClick = {
                    navigate(MessageLink(room, replyId, state.profile.hubId, null), null)
                }) { Text("查看原文") }
                else if (index < 0 || rows[index].string("status") == "deleted") Text(UNAVAILABLE_MESSAGE)
                else TextButton(onClick = {
                    back = list.firstVisibleItemIndex to list.firstVisibleItemScrollOffset
                    scope.launch { list.scrollToItem(index) }
                }) { Text("↪ " + rows[index].displayBody().take(64), maxLines = 2) }
            }

            if (deleted) {
                Text(UNAVAILABLE_MESSAGE, color = MaterialTheme.colorScheme.onSurfaceVariant)
            } else {
                val activeHighlightRange = if (id != null && localHighlight?.first == id) {
                    localHighlight?.second?.let { selector ->
                        findQuoteHighlightRange(
                            visibleBody,
                            selector,
                            row["version"]?.jsonPrimitive?.intOrNull
                        )
                    }
                } else {
                    null
                }
                LinkedBody(
                    state = state,
                    row = row,
                    room = room,
                    displayed = visibleBody,
                    navigate = navigate,
                    modifier = Modifier.onGloballyPositioned {
                        val bounds = it.boundsInWindow()
                        if (id != null) shown[id] = bounds.width > 0 && bounds.height >= minOf(it.size.height * .5f, 48f)
                    },
                    authorLabel = row.string("authorDisplayName") ?: row.field("authorId"),
                    folded = isFolded,
                    highlightRange = activeHighlightRange,
                    quotable = quotable,
                    onQuoteSelection = id?.let { messageId ->
                        { selector: MessageTextQuoteSelector -> quote(QuoteDraft(messageId, selector)) }
                    }
                )
            }
            if (!deleted) {
                ReferenceCards(
                    client = client,
                    row = row,
                    navigate = navigate,
                    changed = changed,
                    room = room,
                    skipSelectionForReplyId = replyId
                )
            }
            if ("richMessage" in row || "interactiveAction" in row) RichFallback(null)
            if (id != null && !deleted && !row.protocolRow()) Row {
                TextButton(enabled = !busy, onClick = { quote(QuoteDraft(id, null)) }) { Text("引用") }
                if (body.length > limit) TextButton(enabled = !busy, onClick = {
                    scope.launch {
                        try {
                            withContext(Dispatchers.IO) { client.setExpanded(room, id, !full) }
                            onChange()
                        } catch (e: Exception) { onFailure(e) }
                    }
                }) { Text(if (full) "折叠" else "展开全文") }
            }
            (row["attachments"] as? JsonArray).orEmpty().forEach { item ->
                val file = item as? JsonObject ?: return@forEach
                val attachment = file.string("attachmentId") ?: return@forEach
                if (file.string("mimeType") !in imageTypes) Text("暂不支持预览此附件")
                else if (state.grant?.attachmentRead != true) Text("预览图片需重新配对授权 attachment:read")
                else TextButton(enabled = !busy, onClick = {
                    scope.launch {
                        try {
                            image = withContext(Dispatchers.IO) { thumbnail(client.preview(room, attachment)) }
                        } catch (e: Exception) { onFailure(e) }
                    }
                }) { Text("预览图片 · " + file.string("name").orEmpty().take(40)) }
            }
            cards[id].orEmpty().forEach { run -> RunCard(run, writable, change, open) }
            HorizontalDivider()
        }
    }
    image?.let { bitmap ->
        AlertDialog(onDismissRequest = { image = null }, text = {
            Image(bitmap.asImageBitmap(), "附件预览", Modifier.fillMaxWidth())
        }, confirmButton = { TextButton(onClick = { image = null }) { Text("关闭") } })
    }
}
