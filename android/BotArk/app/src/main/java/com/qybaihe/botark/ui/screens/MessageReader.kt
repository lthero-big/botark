package com.qybaihe.botark.ui.screens

import android.content.ClipData
import android.content.ClipboardManager
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.ClipboardManager as ComposeClipboardManager
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalTextToolbar
import androidx.compose.ui.platform.TextToolbar
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.qybaihe.botark.service.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*

private val linkToken = Regex("""(?i:https://[^/\s]+/c/|botark://c/)[^\s<>"，。]+""")

internal fun buildHighlightedMessageText(
    text: String,
    highlightRange: IntRange?,
    highlightBackground: Color,
    highlightTextColor: Color
): AnnotatedString = buildAnnotatedString {
    append(text)
    if (highlightRange != null &&
        highlightRange.first >= 0 &&
        highlightRange.last < text.length &&
        highlightRange.first <= highlightRange.last
    ) {
        addStyle(
            SpanStyle(
                background = highlightBackground,
                color = highlightTextColor,
                fontWeight = FontWeight.Medium
            ),
            start = highlightRange.first,
            end = highlightRange.last + 1
        )
    }
}

private data class ActiveSelectionMenu(
    val rect: Rect,
    val onCopy: () -> Unit
)

@Suppress("DEPRECATION")
private class QuoteCapturingClipboard(
    private val delegate: ComposeClipboardManager
) : ComposeClipboardManager by delegate {
    private var capturing = false
    private var captured: String? = null

    fun capture(triggerCopy: () -> Unit): String? {
        capturing = true
        captured = null
        return try {
            triggerCopy()
            captured
        } finally {
            capturing = false
            captured = null
        }
    }

    override fun setText(annotatedString: AnnotatedString) {
        if (capturing) {
            captured = annotatedString.text
        } else {
            delegate.setText(annotatedString)
        }
    }
}

private class QuoteSelectionToolbar(
    private val delegate: TextToolbar,
    private val onShow: (Rect, (() -> Unit)?) -> Unit,
    private val onHide: () -> Unit
) : TextToolbar by delegate {
    override fun showMenu(
        rect: Rect,
        onCopyRequested: (() -> Unit)?,
        onPasteRequested: (() -> Unit)?,
        onCutRequested: (() -> Unit)?,
        onSelectAllRequested: (() -> Unit)?
    ) {
        onShow(rect, onCopyRequested)
        delegate.showMenu(rect, onCopyRequested, onPasteRequested, onCutRequested, onSelectAllRequested)
    }

    override fun hide() {
        onHide()
        delegate.hide()
    }
}

private class SelectionQuotePopupPositionProvider(
    private val selectionWindowRect: Rect,
    private val gapPx: Int,
    private val marginPx: Int
) : PopupPositionProvider {
    override fun calculatePosition(
        anchorBounds: IntRect,
        windowSize: IntSize,
        layoutDirection: LayoutDirection,
        popupContentSize: IntSize
    ): IntOffset {
        val maxX = (windowSize.width - popupContentSize.width - marginPx).coerceAtLeast(marginPx)
        val x = (selectionWindowRect.center.x.toInt() - popupContentSize.width / 2).coerceIn(marginPx, maxX)
        val belowY = selectionWindowRect.bottom.toInt() + gapPx
        val aboveY = selectionWindowRect.top.toInt() - popupContentSize.height - gapPx
        val y = when {
            belowY + popupContentSize.height + marginPx <= windowSize.height -> belowY
            aboveY >= marginPx -> aboveY
            else -> (windowSize.height - popupContentSize.height - marginPx).coerceAtLeast(marginPx)
        }
        return IntOffset(x, y)
    }
}

private fun rangeBoundsInRoot(
    range: IntRange,
    textLength: Int,
    layout: TextLayoutResult,
    coords: LayoutCoordinates
): RectBounds? {
    if (textLength <= 0 || !coords.isAttached) return null
    val start = range.first.coerceIn(0, textLength - 1)
    val end = range.last.coerceIn(start, textLength - 1)
    val startLine = layout.getLineForOffset(start)
    val endLine = layout.getLineForOffset(end)
    val startBox = layout.getBoundingBox(start)
    val endBox = layout.getBoundingBox(end)
    val localLeft = if (startLine == endLine) minOf(startBox.left, endBox.left)
    else (startLine..endLine).minOf { line ->
        if (line == startLine) startBox.left else layout.getLineLeft(line)
    }
    val localRight = if (startLine == endLine) maxOf(startBox.right, endBox.right)
    else (startLine..endLine).maxOf { line ->
        if (line == endLine) endBox.right else layout.getLineRight(line)
    }
    val localTop = minOf(startBox.top, layout.getLineTop(startLine))
    val localBottom = maxOf(endBox.bottom, layout.getLineBottom(endLine))
    val topLeft = coords.localToRoot(Offset(localLeft, localTop))
    val bottomRight = coords.localToRoot(Offset(localRight, localBottom))
    return RectBounds(topLeft.x, topLeft.y, bottomRight.x, bottomRight.y)
}

@Suppress("DEPRECATION")
@Composable
internal fun LinkedBody(
    state: HubState,
    row: JsonObject,
    room: String,
    displayed: String,
    navigate: (MessageLink, MessageTextQuoteSelector?) -> Unit,
    modifier: Modifier = Modifier,
    authorLabel: String? = null,
    folded: Boolean = false,
    highlightRange: IntRange? = null,
    quotable: Boolean = false,
    onQuoteSelection: ((MessageTextQuoteSelector) -> Unit)? = null
) {
    val context = LocalContext.current
    val parentToolbar = LocalTextToolbar.current
    val parentClipboard = LocalClipboardManager.current
    val focusManager = LocalFocusManager.current
    val density = LocalDensity.current
    var menu by remember { mutableStateOf(false) }
    var activeSelection by remember { mutableStateOf<ActiveSelectionMenu?>(null) }
    var textLayout by remember { mutableStateOf<TextLayoutResult?>(null) }
    var textCoords by remember { mutableStateOf<LayoutCoordinates?>(null) }
    val body = row.displayBody()
    val sourceVersion = row["version"]?.jsonPrimitive?.intOrNull
    val links = remember(body) {
        linkToken.findAll(body).map { it.value }.distinct().take(5).toList()
    }
    val canQuoteSelection = quotable && onQuoteSelection != null
    LaunchedEffect(canQuoteSelection, displayed) {
        if (!canQuoteSelection) activeSelection = null
    }
    DisposableEffect(Unit) {
        onDispose { activeSelection = null }
    }
    val capturingClipboard = remember(parentClipboard) { QuoteCapturingClipboard(parentClipboard) }
    val quoteToolbar = remember(parentToolbar, canQuoteSelection) {
        QuoteSelectionToolbar(
            delegate = parentToolbar,
            onShow = { rect, onCopy ->
                activeSelection = if (canQuoteSelection && onCopy != null) {
                    ActiveSelectionMenu(rect, onCopy)
                } else {
                    null
                }
            },
            onHide = { activeSelection = null }
        )
    }
    fun copy(label: String, value: String) {
        context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(label, value))
        Toast.makeText(context, "已复制$label", Toast.LENGTH_SHORT).show()
        menu = false
    }
    fun open(value: String) {
        val link = MessageLink.parse(value)
        if (link != null) navigate(link, null)
        else Toast.makeText(context, UNAVAILABLE_MESSAGE, Toast.LENGTH_SHORT).show()
    }
    val annotatedBody = buildHighlightedMessageText(
        text = displayed,
        highlightRange = highlightRange,
        highlightBackground = MaterialTheme.colorScheme.tertiaryContainer,
        highlightTextColor = MaterialTheme.colorScheme.onTertiaryContainer
    )
    Column(modifier = modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            if (!authorLabel.isNullOrBlank()) {
                Text(
                    text = authorLabel,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
            } else {
                Spacer(Modifier.weight(1f))
            }
            Box {
                TextButton(
                    onClick = { menu = true },
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)
                ) {
                    Text("更多", style = MaterialTheme.typography.labelMedium)
                }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    val url = state.permalink(room, row)
                    DropdownMenuItem(text = { Text("复制消息正文") }, onClick = { copy("消息正文", body) })
                    DropdownMenuItem(
                        enabled = url != null,
                        text = { Text("复制消息链接") },
                        onClick = { url?.let { copy("消息链接", it) } }
                    )
                    if (url == null) Text("需已同步消息及有效的 Hub 公共地址", Modifier.padding(12.dp))
                }
            }
        }
        CompositionLocalProvider(
            LocalTextToolbar provides quoteToolbar,
            LocalClipboardManager provides capturingClipboard
        ) {
            SelectionContainer {
                Text(
                    text = annotatedBody,
                    onTextLayout = { textLayout = it },
                    modifier = Modifier
                        .fillMaxWidth()
                        .onGloballyPositioned { coords ->
                            textCoords = if (coords.isAttached) coords else null
                            if (!coords.isAttached) activeSelection = null
                        }
                )
            }
        }
        if (folded) {
            Text(
                text = "…",
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
    }
    val currentSelection = activeSelection
    val coords = textCoords
    if (canQuoteSelection && currentSelection != null && coords != null && coords.isAttached) {
        val rootToWindow = coords.localToWindow(Offset.Zero) - coords.localToRoot(Offset.Zero)
        val windowRect = currentSelection.rect.translate(rootToWindow)
        val gapPx = with(density) { 8.dp.roundToPx() }
        val marginPx = with(density) { 12.dp.roundToPx() }
        val positionProvider = remember(windowRect, gapPx, marginPx) {
            SelectionQuotePopupPositionProvider(windowRect, gapPx, marginPx)
        }
        Popup(
            popupPositionProvider = positionProvider,
            properties = PopupProperties(focusable = false, dismissOnClickOutside = false)
        ) {
            Surface(
                shape = RoundedCornerShape(20.dp),
                tonalElevation = 4.dp,
                shadowElevation = 4.dp,
                color = MaterialTheme.colorScheme.surfaceContainerHigh
            ) {
                TextButton(
                    onClick = {
                        val selectedText = capturingClipboard.capture { currentSelection.onCopy() }
                        val exact = selectedText?.let(::normalizeQuoteWhitespace).orEmpty()
                        val chosenRange = if (exact.isNotEmpty()) {
                            val ranges = findAllRawRangesForExact(displayed, exact)
                            when {
                                ranges.size == 1 -> ranges.single()
                                ranges.size > 1 -> {
                                    val layout = textLayout
                                    if (layout != null && coords.isAttached) {
                                        val geometricCandidates = ranges.mapNotNull { r ->
                                            rangeBoundsInRoot(r, displayed.length, layout, coords)?.let { r to it }
                                        }
                                        val targetBounds = RectBounds(
                                            currentSelection.rect.left,
                                            currentSelection.rect.top,
                                            currentSelection.rect.right,
                                            currentSelection.rect.bottom
                                        )
                                        chooseOccurrenceByGeometry(geometricCandidates, targetBounds)
                                    } else {
                                        null
                                    }
                                }
                                else -> null
                            }
                        } else {
                            null
                        }
                        val selector = chosenRange?.let { range ->
                            createQuoteTextSelectorFromVisibleRange(
                                fullText = body,
                                visiblePrefixLength = displayed.length,
                                rawStart = range.first,
                                rawEnd = range.last + 1,
                                sourceVersion = sourceVersion
                            )
                        }
                        activeSelection = null
                        quoteToolbar.hide()
                        focusManager.clearFocus()
                        if (selector != null) {
                            onQuoteSelection?.invoke(selector)
                        } else {
                            Toast.makeText(context, "未能定位所选片段，请重新选择或使用整条引用", Toast.LENGTH_SHORT).show()
                        }
                    },
                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 4.dp)
                ) {
                    Text("引用所选")
                }
            }
        }
    }
    links.forEach { raw ->
        TextButton(onClick = { open(raw) }) { Text("打开消息链接 · ${raw.take(72)}", maxLines = 2) }
    }
}

@Composable
internal fun ReferenceCards(
    client: HubClient,
    row: JsonObject,
    navigate: (MessageLink, MessageTextQuoteSelector?) -> Unit,
    changed: () -> Unit,
    room: String? = null,
    skipSelectionForReplyId: String? = null
) {
    val messageId = row.string("messageId")
    (row["references"] as? JsonArray).orEmpty().take(5).forEach { value ->
        val ref = value as? JsonObject ?: return@forEach
        val parsed = remember(ref) { parseQuoteReference(ref) }
        if (skipSelectionForReplyId != null &&
            parsed != null &&
            parsed.isSelectionReference &&
            parsed.sourceMessageId == skipSelectionForReplyId &&
            parsed.sourceAttachmentIds.isEmpty() &&
            parsed.sourceConversationId == room
        ) {
            return@forEach
        }
        key(ref) {
            var expanded by remember { mutableStateOf(false) }
            var outcome by remember { mutableStateOf<ReferenceOutcome?>(null) }
            var failed by remember { mutableStateOf(false) }
            var image by remember { mutableStateOf<android.graphics.Bitmap?>(null) }
            var fileId by remember { mutableStateOf<String?>(null) }
            val lifecycle = LocalLifecycleOwner.current.lifecycle
            // Never retain source content in history, saved state or the background.
            LaunchedEffect(expanded, lifecycle, fileId) {
                if (!expanded) return@LaunchedEffect
                lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
                    try {
                        while (isActive) {
                            val live = withContext(Dispatchers.IO) { client.resolveReferenceOutcome(ref) }
                            outcome = live
                            if (live is ReferenceOutcome.Degraded && live.status != null && room != null) {
                                val scrubbed = withContext(Dispatchers.IO) {
                                    client.redactCachedReference(room, messageId, ref, live.status)
                                }
                                if (scrubbed) changed()
                            }
                            val resolvedPreview = (live as? ReferenceOutcome.Resolved)?.preview
                            fileId?.let { id ->
                                require(resolvedPreview?.files?.any { it.id("attachmentId") == id } == true)
                                if (image == null) image = withContext(Dispatchers.IO) {
                                    thumbnail(client.referenceImage(ref, id))
                                }
                            }
                            delay(10000)
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        outcome = null
                        failed = true
                        changed()
                    } finally {
                        outcome = null
                        image = null
                    }
                }
            }
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(horizontal = 12.dp, vertical = 4.dp)) {
                    TextButton(onClick = { expanded = !expanded; failed = false; fileId = null }) {
                        Text(
                            when {
                                !expanded -> "查看引用"
                                failed -> UNAVAILABLE_MESSAGE
                                outcome == null -> "正在验证访问权限…"
                                else -> "收起引用"
                            }
                        )
                    }
                    when (val current = outcome) {
                        is ReferenceOutcome.Resolved -> {
                            val data = current.preview
                            val excerpt = data.resolvedSelection?.exact
                            if (excerpt != null && data.selectionStatus?.isAuthorizedExcerpt == true) {
                                Text(excerpt, maxLines = 4, overflow = TextOverflow.Ellipsis)
                                if (data.selectionStatus == QuoteSelectionStatus.EXACT_AFTER_EDIT) {
                                    Text(
                                        "原文已编辑，当前选区仍匹配",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant
                                    )
                                }
                            } else {
                                Text(data.text, maxLines = 5, overflow = TextOverflow.Ellipsis)
                            }
                            data.files.forEach { file ->
                                val name = file.string("name").orEmpty().take(60)
                                if (file.string("mimeType") in imageTypes && client.state.grant?.attachmentRead == true)
                                    TextButton(onClick = { fileId = file.id("attachmentId") }) { Text("预览图片 · $name") }
                                else Text("附件 · $name")
                            }
                            image?.let { bitmap ->
                                androidx.compose.foundation.Image(bitmap.asImageBitmap(), "引用图片", Modifier.heightIn(max = 180.dp))
                            }
                            TextButton(onClick = { navigate(data.link, data.resolvedSelection) }) { Text("跳转原文") }
                        }
                        is ReferenceOutcome.Degraded -> {
                            Text(
                                current.message,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                            if (current.canJumpToMessage) {
                                TextButton(onClick = { navigate(current.link, null) }) { Text("查看已编辑原文") }
                            }
                        }
                        null -> Unit
                    }
                }
            }
        }
    }
}

// Keep the original lazy list mounted, including its exact pixel offset and draft.
@Composable
internal fun MessageReader(
    client: HubClient,
    initial: MessageLink,
    close: () -> Unit,
    changed: () -> Unit,
    initialSelection: MessageTextQuoteSelector? = null
) {
    var stack by remember { mutableStateOf(listOf(ReadingFrame(initial, highlightSelection = initialSelection))) }
    fun back() {
        if (stack.size == 1) close() else stack = stack.dropLast(1)
    }
    Dialog(onDismissRequest = ::back) {
        Surface(shape = MaterialTheme.shapes.large) {
            Column(Modifier.fillMaxWidth().fillMaxHeight(.85f).padding(12.dp)) {
                TextButton(onClick = ::back) { Text("返回原会话 / 阅读位置") }
                key(stack.size, stack.last()) {
                    val frame = stack.last()
                    val list = rememberLazyListState()
                    var window by remember { mutableStateOf<MessageWindow?>(null) }
                    var failed by remember { mutableStateOf(false) }
                    var highlight by remember { mutableStateOf(false) }
                    var loading by remember { mutableStateOf(false) }
                    var pageJob by remember { mutableStateOf<Job?>(null) }
                    val scope = rememberCoroutineScope()
                    val lifecycle = LocalLifecycleOwner.current.lifecycle
                    fun follow(link: MessageLink, selection: MessageTextQuoteSelector? = null) {
                        if (!link.matches(client.state)) { failed = true; window = null; return }
                        val anchor = window?.rows?.getOrNull(list.firstVisibleItemIndex)?.id("messageId") ?: return
                        val pos = ReadingPosition(anchor, list.firstVisibleItemScrollOffset)
                        stack = (stack.dropLast(1) + frame.copy(position = pos) +
                            ReadingFrame(link, highlightSelection = selection)).takeLast(10)
                    }
                    suspend fun load(previous: MessageWindow?, earlier: Boolean = false) {
                        loading = true
                        try {
                            val data = withContext(Dispatchers.IO) { client.messageWindow(frame.destination, previous, earlier) }
                            window = data
                            if (previous == null) {
                                list.scrollToItem(data.target, frame.position?.offset ?: 0)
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
                        Text(data.title, maxLines = 1, style = MaterialTheme.typography.titleMedium)
                        if (data.before) TextButton(enabled = !loading, onClick = {
                            pageJob = scope.launch { load(data, true) }
                        }) { Text("加载更早消息") }
                        LazyColumn(Modifier.weight(1f), state = list) {
                            items(data.rows, key = { it.id("messageId") }) { row ->
                                val focus = row.id("messageId") == frame.link.message
                                val deleted = row.string("status") == "deleted"
                                val bodyText = if (deleted) "" else row.displayBody()
                                val targetRange = if (focus && !deleted && frame.highlightSelection != null) {
                                    findQuoteHighlightRange(
                                        bodyText,
                                        frame.highlightSelection,
                                        row["version"]?.jsonPrimitive?.intOrNull
                                    )
                                } else {
                                    null
                                }
                                Column(
                                    if (focus && highlight && targetRange == null)
                                        Modifier.background(MaterialTheme.colorScheme.secondaryContainer)
                                    else Modifier
                                ) {
                                    if (deleted) Text(UNAVAILABLE_MESSAGE)
                                    else {
                                        if (focus && frame.highlightSelection != null && targetRange == null) {
                                            Text(
                                                QuoteSelectionStatus.SOURCE_EDITED_UNMATCHED.degradedNotice!!,
                                                style = MaterialTheme.typography.bodySmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant
                                            )
                                        }
                                        LinkedBody(
                                            state = client.state,
                                            row = row,
                                            room = frame.link.room,
                                            displayed = bodyText,
                                            navigate = ::follow,
                                            authorLabel = row.string("authorDisplayName") ?: row.field("authorId"),
                                            highlightRange = targetRange
                                        )
                                        ReferenceCards(client, row, ::follow, changed, room = frame.link.room)
                                    }
                                    HorizontalDivider()
                                }
                            }
                        }
                        if (data.after) TextButton(enabled = !loading, onClick = {
                            pageJob = scope.launch { load(data) }
                        }) { Text("加载更新消息") }
                    }
                }
            }
        }
    }
}
