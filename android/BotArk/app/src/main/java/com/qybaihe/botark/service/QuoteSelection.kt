package com.qybaihe.botark.service

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*

internal const val QUOTE_SELECTOR_VERSION = 1
internal const val QUOTE_EXACT_MAX_UTF16 = 4000
internal const val QUOTE_CONTEXT_MAX_UTF16 = 32

/**
 * Wire-compatible with `rhea-781-selection-quote/v1` (`src/shared/hub/quoteSelection.ts` and
 * `rust/botark-hub/src/models.rs`). All offsets and lengths are UTF-16 code units in the
 * whitespace-folded text stream.
 */
@Serializable
internal data class MessageTextQuoteSelector(
    val version: Int = QUOTE_SELECTOR_VERSION,
    val exact: String,
    val prefix: String = "",
    val suffix: String = "",
    val start: Int,
    val end: Int,
    val occurrenceIndex: Int? = null,
    val sourceVersion: Int? = null
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("version", version)
        put("exact", exact)
        put("prefix", prefix)
        put("suffix", suffix)
        put("start", start)
        put("end", end)
        occurrenceIndex?.let { put("occurrenceIndex", it) }
        sourceVersion?.let { put("sourceVersion", it) }
    }
}

internal enum class QuoteSelectionStatus(val wire: String) {
    EXACT("exact"),
    EXACT_AFTER_EDIT("exact_after_edit"),
    SOURCE_EDITED_UNMATCHED("source_edited_unmatched"),
    SOURCE_DELETED("source_deleted"),
    UNAVAILABLE("unavailable"),
    CROSS_HUB("cross_hub");

    val isAuthorizedExcerpt: Boolean
        get() = this == EXACT || this == EXACT_AFTER_EDIT

    val degradedNotice: String?
        get() = when (this) {
            EXACT, EXACT_AFTER_EDIT -> null
            SOURCE_EDITED_UNMATCHED -> "原文已编辑，原选区无法定位"
            SOURCE_DELETED -> "原消息已撤回或删除"
            UNAVAILABLE -> UNAVAILABLE_MESSAGE
            CROSS_HUB -> "跨服务器引用，无法本地展开"
        }

    companion object {
        fun fromWire(value: String?): QuoteSelectionStatus? =
            entries.firstOrNull { it.wire == value }
    }
}

internal data class QuoteDraft(
    val messageId: String,
    val selection: MessageTextQuoteSelector? = null
)

internal data class RectBounds(
    val left: Float,
    val top: Float,
    val right: Float,
    val bottom: Float
) {
    val width: Float get() = (right - left).coerceAtLeast(0f)
    val height: Float get() = (bottom - top).coerceAtLeast(0f)
    val area: Float get() = width * height
    val centerX: Float get() = (left + right) * 0.5f
    val centerY: Float get() = (top + bottom) * 0.5f
}

internal data class ParsedQuoteReference(
    val sourceHubId: String,
    val sourceConversationId: String,
    val sourceMessageId: String,
    val sourceAttachmentIds: List<String>,
    val isSelectionReference: Boolean,
    val selectionStatus: QuoteSelectionStatus?,
    val resolvedSelection: MessageTextQuoteSelector?,
    val raw: JsonObject
)

internal val REDACTED_SELECTION_JSON: JsonObject = buildJsonObject {
    put("exact", JsonNull)
    put("prefix", JsonNull)
    put("suffix", JsonNull)
}

/**
 * Matches JS `/\s/u` and Rust `quote.rs::fold`: Unicode whitespace excluding U+0085 (NEL),
 * plus U+FEFF (BOM / ZWNBSP).
 */
internal fun isQuoteWhitespace(c: Char): Boolean =
    c == '\uFEFF' || (c != '\u0085' && (Character.isWhitespace(c) || Character.isSpaceChar(c)))

internal fun normalizeQuoteWhitespace(text: String): String {
    if (text.isEmpty()) return ""
    val out = StringBuilder(text.length)
    var inSpace = true
    for (i in text.indices) {
        val c = text[i]
        if (isQuoteWhitespace(c)) {
            if (!inSpace) {
                out.append(' ')
                inSpace = true
            }
        } else {
            out.append(c)
            inSpace = false
        }
    }
    if (out.isNotEmpty() && out[out.length - 1] == ' ') {
        out.setLength(out.length - 1)
    }
    return out.toString()
}

internal fun splitsSurrogatePair(text: String, offset: Int): Boolean =
    offset > 0 && offset < text.length &&
        Character.isHighSurrogate(text[offset - 1]) &&
        Character.isLowSurrogate(text[offset])

internal fun hasLoneSurrogate(text: String): Boolean {
    var i = 0
    while (i < text.length) {
        val c = text[i]
        if (Character.isHighSurrogate(c)) {
            if (i + 1 >= text.length || !Character.isLowSurrogate(text[i + 1])) return true
            i += 2
        } else if (Character.isLowSurrogate(c)) {
            return true
        } else {
            i += 1
        }
    }
    return false
}

/** Safe UTF-16 truncation length that never splits a surrogate pair. */
internal fun safeTruncateLength(text: String, limit: Int): Int {
    val clamped = limit.coerceIn(0, text.length)
    return if (splitsSurrogatePair(text, clamped)) clamped - 1 else clamped
}

private data class FoldedTextMap(
    val folded: String,
    val rawStart: IntArray,
    val rawEndExclusive: IntArray
)

private fun buildFoldedTextMap(text: String): FoldedTextMap {
    val sb = StringBuilder(text.length)
    val starts = IntArray(text.length)
    val ends = IntArray(text.length)
    var len = 0
    var i = 0
    while (i < text.length && isQuoteWhitespace(text[i])) i++
    while (i < text.length) {
        if (isQuoteWhitespace(text[i])) {
            val wsStart = i
            while (i < text.length && isQuoteWhitespace(text[i])) i++
            if (i < text.length) {
                sb.append(' ')
                starts[len] = wsStart
                ends[len] = i
                len++
            }
        } else {
            sb.append(text[i])
            starts[len] = i
            ends[len] = i + 1
            len++
            i++
        }
    }
    return FoldedTextMap(sb.toString(), starts.copyOf(len), ends.copyOf(len))
}

private data class QuoteOccurrence(
    val start: Int,
    val end: Int,
    val occurrenceIndex: Int,
    val prefix: String,
    val suffix: String
)

private fun quoteOccurrences(folded: String, exact: String): List<QuoteOccurrence> {
    if (exact.isEmpty() || folded.length < exact.length) return emptyList()
    val result = mutableListOf<QuoteOccurrence>()
    var index = 0
    var start = folded.indexOf(exact)
    while (start >= 0) {
        val end = start + exact.length
        var left = (start - QUOTE_CONTEXT_MAX_UTF16).coerceAtLeast(0)
        var right = (end + QUOTE_CONTEXT_MAX_UTF16).coerceAtMost(folded.length)
        if (splitsSurrogatePair(folded, left)) left++
        if (splitsSurrogatePair(folded, right)) right--
        result.add(
            QuoteOccurrence(
                start = start,
                end = end,
                occurrenceIndex = index++,
                prefix = folded.substring(left, start),
                suffix = folded.substring(end, right)
            )
        )
        start = folded.indexOf(exact, start + 1)
    }
    return result
}

/** Input range uses UTF-16 offsets in the original (unfolded) text. */
internal fun createQuoteTextSelector(
    text: String,
    start: Int,
    end: Int,
    sourceVersion: Int? = null
): MessageTextQuoteSelector? {
    if (start < 0 || end > text.length || start >= end) return null
    if (splitsSurrogatePair(text, start) || splitsSurrogatePair(text, end)) return null
    val raw = text.substring(start, end)
    val exact = normalizeQuoteWhitespace(raw)
    if (exact.isEmpty() || exact.length > QUOTE_EXACT_MAX_UTF16 || hasLoneSurrogate(exact)) return null
    var firstNonWsInRaw = -1
    for (i in raw.indices) {
        if (!isQuoteWhitespace(raw[i])) {
            firstNonWsInRaw = i
            break
        }
    }
    if (firstNonWsInRaw < 0) return null
    val prefixSlice = text.substring(0, start + firstNonWsInRaw)
    val trimmedPrefix = prefixSlice.dropWhile(::isQuoteWhitespace)
    val foldedOffset = foldKeepingTrailingSpaceLength(trimmedPrefix)
    val folded = normalizeQuoteWhitespace(text)
    for (match in quoteOccurrences(folded, exact)) {
        if (match.start == foldedOffset) {
            return MessageTextQuoteSelector(
                version = QUOTE_SELECTOR_VERSION,
                exact = exact,
                prefix = match.prefix,
                suffix = match.suffix,
                start = match.start,
                end = match.end,
                occurrenceIndex = match.occurrenceIndex,
                sourceVersion = sourceVersion
            )
        }
    }
    return null
}

/**
 * Computes length of `trimmedPrefix.replace(/\s+/gu, " ")` without trimming trailing space,
 * matching `src/shared/hub/quoteSelection.ts`.
 */
private fun foldKeepingTrailingSpaceLength(trimmedStart: String): Int {
    var count = 0
    var inSpace = false
    for (i in trimmedStart.indices) {
        if (isQuoteWhitespace(trimmedStart[i])) {
            if (!inSpace) {
                count++
                inSpace = true
            }
        } else {
            count++
            inSpace = false
        }
    }
    return count
}

/**
 * Safely constructs a selector when the displayed text may be a folded prefix of [fullText],
 * ensuring any synthetic ellipsis outside [visiblePrefixLength] is never included.
 */
internal fun createQuoteTextSelectorFromVisibleRange(
    fullText: String,
    visiblePrefixLength: Int,
    rawStart: Int,
    rawEnd: Int,
    sourceVersion: Int? = null
): MessageTextQuoteSelector? {
    val safeLimit = safeTruncateLength(fullText, visiblePrefixLength)
    val clampedStart = rawStart.coerceIn(0, safeLimit)
    val clampedEnd = rawEnd.coerceIn(0, safeLimit)
    if (clampedStart >= clampedEnd) return null
    return createQuoteTextSelector(fullText, clampedStart, clampedEnd, sourceVersion)
}

/**
 * Returns matched selector with folded UTF-16 offsets. Never breaks ties by position after an edit.
 */
internal fun findQuoteTextSelectorMatch(
    text: String,
    selector: MessageTextQuoteSelector,
    currentVersion: Int? = null
): MessageTextQuoteSelector? {
    val exact = selector.exact
    val prefix = selector.prefix
    val suffix = selector.suffix
    if (selector.version != QUOTE_SELECTOR_VERSION ||
        exact.isEmpty() ||
        exact.length > QUOTE_EXACT_MAX_UTF16 ||
        normalizeQuoteWhitespace(exact) != exact ||
        prefix.length > QUOTE_CONTEXT_MAX_UTF16 ||
        suffix.length > QUOTE_CONTEXT_MAX_UTF16 ||
        hasLoneSurrogate(exact) ||
        hasLoneSurrogate(prefix) ||
        hasLoneSurrogate(suffix)
    ) {
        return null
    }
    var best: MessageTextQuoteSelector? = null
    var bestScore = -1
    val folded = normalizeQuoteWhitespace(text)
    for (match in quoteOccurrences(folded, exact)) {
        val candidate = selector.copy(
            start = match.start,
            end = match.end,
            occurrenceIndex = match.occurrenceIndex,
            prefix = match.prefix,
            suffix = match.suffix,
            sourceVersion = currentVersion ?: selector.sourceVersion
        )
        if (selector.sourceVersion != null &&
            currentVersion != null &&
            selector.sourceVersion == currentVersion &&
            (selector.occurrenceIndex ?: -1) == match.occurrenceIndex
        ) {
            return candidate
        }
        val rank = (if (prefix.isNotEmpty() && match.prefix.endsWith(prefix)) 1 else 0) +
            (if (suffix.isNotEmpty() && match.suffix.startsWith(suffix)) 1 else 0)
        if (rank > bestScore) {
            best = candidate
            bestScore = rank
        } else if (rank == bestScore) {
            best = null
        }
    }
    return best
}

/**
 * Finds all raw UTF-16 ranges in [text] whose folded text equals [exact] (already normalized).
 */
internal fun findAllRawRangesForExact(text: String, exact: String): List<IntRange> {
    val normalized = normalizeQuoteWhitespace(exact)
    if (normalized.isEmpty() || text.isEmpty()) return emptyList()
    val map = buildFoldedTextMap(text)
    if (map.folded.length < normalized.length) return emptyList()
    val out = mutableListOf<IntRange>()
    var start = map.folded.indexOf(normalized)
    while (start >= 0) {
        val end = start + normalized.length
        val rawStart = map.rawStart[start]
        val rawEndExclusive = map.rawEndExclusive[end - 1]
        if (rawStart < rawEndExclusive) {
            out.add(rawStart until rawEndExclusive)
        }
        start = map.folded.indexOf(normalized, start + 1)
    }
    return out
}

/**
 * Disambiguates identical repeated occurrences in Compose `SelectionContainer` using the
 * selection bounding box supplied to `TextToolbar.showMenu(rect, ...)`.
 */
internal fun chooseOccurrenceByGeometry(
    candidates: List<Pair<IntRange, RectBounds>>,
    targetRect: RectBounds
): IntRange? {
    if (candidates.isEmpty()) return null
    if (candidates.size == 1) return candidates.single().first
    var bestRange: IntRange? = null
    var bestOverlap = -1f
    var bestDistance = Float.POSITIVE_INFINITY
    var tied = false
    for ((range, box) in candidates) {
        val ix = (minOf(box.right, targetRect.right) - maxOf(box.left, targetRect.left)).coerceAtLeast(0f)
        val iy = (minOf(box.bottom, targetRect.bottom) - maxOf(box.top, targetRect.top)).coerceAtLeast(0f)
        val intersection = ix * iy
        val denom = (box.area + targetRect.area - intersection).coerceAtLeast(1f)
        val iou = intersection / denom
        val dx = box.centerX - targetRect.centerX
        val dy = box.centerY - targetRect.centerY
        val distSq = dx * dx + dy * dy
        val better = when {
            iou > bestOverlap + 1e-4f -> true
            kotlin.math.abs(iou - bestOverlap) <= 1e-4f && distSq + 1f < bestDistance -> true
            else -> false
        }
        val equal = kotlin.math.abs(iou - bestOverlap) <= 1e-4f && kotlin.math.abs(distSq - bestDistance) <= 1f
        if (better) {
            bestRange = range
            bestOverlap = iou
            bestDistance = distSq
            tied = false
        } else if (equal) {
            tied = true
        }
    }
    return if (tied) null else bestRange
}

/**
 * Lightweight Markdown-to-plain-text projection with raw UTF-16 index mapping so quotes created
 * from Web/Desktop rendered Markdown (bold, italic, inline code, links, headings, lists, fences)
 * still highlight the exact corresponding span in raw Android message text.
 */
private data class StrippedMarkdownMap(
    val plain: String,
    val rawStart: IntArray,
    val rawEndExclusive: IntArray
)

private fun stripMarkdownWithRawMap(raw: String): StrippedMarkdownMap {
    val sb = StringBuilder(raw.length)
    val starts = IntArray(raw.length + 1)
    val ends = IntArray(raw.length + 1)
    var outLen = 0

    fun emitChar(c: Char, rawIndex: Int) {
        if (outLen >= starts.size) return
        sb.append(c)
        starts[outLen] = rawIndex
        ends[outLen] = rawIndex + 1
        outLen++
    }

    fun emitSpace(rawIndex: Int) {
        if (outLen >= starts.size) return
        sb.append(' ')
        starts[outLen] = rawIndex
        ends[outLen] = (rawIndex + 1).coerceAtMost(raw.length)
        outLen++
    }

    fun emitInline(lineStart: Int, lineEnd: Int) {
        var i = lineStart
        while (i < lineEnd) {
            val c = raw[i]
            if (c == '`') {
                val close = raw.indexOf('`', i + 1)
                if (close in (i + 1) until lineEnd) {
                    for (k in (i + 1) until close) emitChar(raw[k], k)
                    i = close + 1
                    continue
                }
            }
            if ((c == '*' || c == '_') && i + 1 < lineEnd && raw[i + 1] == c) {
                val marker = "$c$c"
                val close = raw.indexOf(marker, i + 2)
                if (close in (i + 2) until lineEnd) {
                    emitInline(i + 2, close)
                    i = close + 2
                    continue
                }
            }
            if ((c == '*' || c == '_') && (i + 1 < lineEnd && !isQuoteWhitespace(raw[i + 1]))) {
                val close = raw.indexOf(c, i + 1)
                if (close in (i + 1) until lineEnd && !isQuoteWhitespace(raw[close - 1])) {
                    emitInline(i + 1, close)
                    i = close + 1
                    continue
                }
            }
            if (c == '[') {
                val closeBracket = raw.indexOf("](", i + 1)
                if (closeBracket in (i + 1) until lineEnd) {
                    val closeParen = raw.indexOf(')', closeBracket + 2)
                    if (closeParen in (closeBracket + 2) until lineEnd) {
                        emitInline(i + 1, closeBracket)
                        i = closeParen + 1
                        continue
                    }
                }
            }
            emitChar(c, i)
            i++
        }
    }

    var pos = 0
    var inFence = false
    while (pos < raw.length) {
        var lineEnd = raw.indexOf('\n', pos)
        val nextPos = if (lineEnd < 0) raw.length else lineEnd + 1
        if (lineEnd < 0) lineEnd = raw.length
        val effectiveEnd = if (lineEnd > pos && raw[lineEnd - 1] == '\r') lineEnd - 1 else lineEnd
        var contentStart = pos
        while (contentStart < effectiveEnd && (raw[contentStart] == ' ' || raw[contentStart] == '\t')) {
            contentStart++
        }
        val trimmedLen = effectiveEnd - contentStart
        if (trimmedLen >= 3 && raw.startsWith("```", contentStart)) {
            inFence = !inFence
            emitSpace(contentStart)
            pos = nextPos
            continue
        }
        if (inFence) {
            for (k in pos until effectiveEnd) emitChar(raw[k], k)
            if (nextPos <= raw.length && effectiveEnd < raw.length) emitSpace(effectiveEnd)
            pos = nextPos
            continue
        }
        // Strip blockquote prefix `> `
        while (contentStart < effectiveEnd && raw[contentStart] == '>') {
            contentStart++
            if (contentStart < effectiveEnd && raw[contentStart] == ' ') contentStart++
        }
        // Strip heading prefix `### `
        if (contentStart < effectiveEnd && raw[contentStart] == '#') {
            var h = contentStart
            while (h < effectiveEnd && raw[h] == '#') h++
            if (h < effectiveEnd && raw[h] == ' ') contentStart = h + 1
        } else if (contentStart + 1 < effectiveEnd &&
            (raw[contentStart] == '-' || raw[contentStart] == '*' || raw[contentStart] == '+') &&
            raw[contentStart + 1] == ' '
        ) {
            contentStart += 2
        } else {
            var d = contentStart
            while (d < effectiveEnd && raw[d].isDigit()) d++
            if (d > contentStart && d + 1 < effectiveEnd && raw[d] == '.' && raw[d + 1] == ' ') {
                contentStart = d + 2
            }
        }
        emitInline(contentStart, effectiveEnd)
        if (effectiveEnd < raw.length) emitSpace(effectiveEnd)
        pos = nextPos
    }
    return StrippedMarkdownMap(sb.toString(), starts.copyOf(outLen), ends.copyOf(outLen))
}

/**
 * Resolves [selector] against [rawText] and returns the exact raw UTF-16 `IntRange` to highlight
 * in Compose `AnnotatedString`, supporting both raw text and rendered-Markdown cross-client quotes.
 */
internal fun findQuoteHighlightRange(
    rawText: String,
    selector: MessageTextQuoteSelector,
    currentVersion: Int? = null
): IntRange? {
    if (rawText.isEmpty()) return null
    val rawFolded = buildFoldedTextMap(rawText)
    findQuoteTextSelectorMatch(rawText, selector, currentVersion)?.let { matched ->
        if (matched.start >= 0 && matched.end <= rawFolded.folded.length && matched.start < matched.end) {
            val s = rawFolded.rawStart[matched.start]
            val e = rawFolded.rawEndExclusive[matched.end - 1]
            if (s in 0 until e && e <= rawText.length) return s until e
        }
    }
    val stripped = stripMarkdownWithRawMap(rawText)
    if (stripped.plain.isEmpty()) return null
    val strippedFolded = buildFoldedTextMap(stripped.plain)
    findQuoteTextSelectorMatch(stripped.plain, selector, currentVersion)?.let { matched ->
        if (matched.start >= 0 && matched.end <= strippedFolded.folded.length && matched.start < matched.end) {
            val plainStart = strippedFolded.rawStart[matched.start]
            val plainEndInclusive = strippedFolded.rawEndExclusive[matched.end - 1] - 1
            if (plainStart in stripped.rawStart.indices && plainEndInclusive in stripped.rawEndExclusive.indices) {
                val s = stripped.rawStart[plainStart]
                val e = stripped.rawEndExclusive[plainEndInclusive]
                if (s in 0 until e && e <= rawText.length) return s until e
            }
        }
    }
    return null
}

/**
 * Tolerantly parses a `MessageTextQuoteSelector` from wire JSON.
 * Returns `null` for `null`, `JsonNull`, redacted objects `{"exact":null,"prefix":null,"suffix":null}`,
 * or invalid/malformed selectors — never throws.
 */
internal fun parseQuoteSelectorOrNull(element: JsonElement?): MessageTextQuoteSelector? {
    val obj = element as? JsonObject ?: return null
    val exact = obj.string("exact") ?: return null
    if (exact.isEmpty() || exact.length > QUOTE_EXACT_MAX_UTF16 || hasLoneSurrogate(exact)) return null
    val version = obj["version"]?.jsonPrimitive?.intOrNull ?: return null
    if (version != QUOTE_SELECTOR_VERSION) return null
    val start = obj["start"]?.jsonPrimitive?.intOrNull ?: return null
    val end = obj["end"]?.jsonPrimitive?.intOrNull ?: return null
    if (start < 0 || end <= start) return null
    val prefix = obj.string("prefix").orEmpty()
    val suffix = obj.string("suffix").orEmpty()
    if (prefix.length > QUOTE_CONTEXT_MAX_UTF16 || suffix.length > QUOTE_CONTEXT_MAX_UTF16) return null
    if (hasLoneSurrogate(prefix) || hasLoneSurrogate(suffix)) return null
    val occurrenceIndex = obj["occurrenceIndex"]?.jsonPrimitive?.intOrNull?.takeIf { it >= 0 }
    val sourceVersion = obj["sourceVersion"]?.jsonPrimitive?.intOrNull?.takeIf { it >= 0 }
    return MessageTextQuoteSelector(
        version = version,
        exact = exact,
        prefix = prefix,
        suffix = suffix,
        start = start,
        end = end,
        occurrenceIndex = occurrenceIndex,
        sourceVersion = sourceVersion
    )
}

internal fun isSelectionReferenceObject(ref: JsonObject): Boolean =
    "selection" in ref || "selectionStatus" in ref || "resolvedSelection" in ref

internal fun parseQuoteReference(ref: JsonObject): ParsedQuoteReference? {
    val sourceHubId = ref.string("sourceHubId")?.takeIf { it.isNotBlank() } ?: return null
    val sourceConversationId = ref.string("sourceConversationId")?.takeIf { it.isNotBlank() } ?: return null
    val sourceMessageId = ref.string("sourceMessageId")?.takeIf { it.isNotBlank() } ?: return null
    val attachments = (ref["sourceAttachmentIds"] as? JsonArray).orEmpty()
        .mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }
    val isSelection = isSelectionReferenceObject(ref)
    if (!isSelection) {
        return ParsedQuoteReference(
            sourceHubId = sourceHubId,
            sourceConversationId = sourceConversationId,
            sourceMessageId = sourceMessageId,
            sourceAttachmentIds = attachments,
            isSelectionReference = false,
            selectionStatus = null,
            resolvedSelection = null,
            raw = ref
        )
    }
    val status = QuoteSelectionStatus.fromWire(ref.string("selectionStatus"))
    val resolved = if (status?.isAuthorizedExcerpt == true) {
        parseQuoteSelectorOrNull(ref["resolvedSelection"])
    } else {
        null
    }
    val effectiveStatus = when {
        status == null -> QuoteSelectionStatus.UNAVAILABLE
        status.isAuthorizedExcerpt && resolved == null -> QuoteSelectionStatus.UNAVAILABLE
        else -> status
    }
    return ParsedQuoteReference(
        sourceHubId = sourceHubId,
        sourceConversationId = sourceConversationId,
        sourceMessageId = sourceMessageId,
        sourceAttachmentIds = attachments,
        isSelectionReference = true,
        selectionStatus = effectiveStatus,
        resolvedSelection = resolved,
        raw = ref
    )
}

internal fun findSelectionReferenceForReply(
    row: JsonObject,
    replyToMessageId: String? = null
): ParsedQuoteReference? {
    val refs = (row["references"] as? JsonArray).orEmpty()
        .mapNotNull { (it as? JsonObject)?.let(::parseQuoteReference) }
        .filter { it.isSelectionReference }
    if (refs.isEmpty()) return null
    if (replyToMessageId != null) {
        refs.firstOrNull { it.sourceMessageId == replyToMessageId }?.let { return it }
    }
    return refs.first()
}

/**
 * Strips any cached or stale selection text from degraded/unauthorized references so zero
 * excerpt data can survive in memory or persisted `HubState`.
 */
internal fun sanitizeReferenceObject(ref: JsonObject): JsonObject {
    if (!isSelectionReferenceObject(ref)) return ref
    val status = QuoteSelectionStatus.fromWire(ref.string("selectionStatus"))
    val resolved = if (status?.isAuthorizedExcerpt == true) {
        parseQuoteSelectorOrNull(ref["resolvedSelection"])
    } else {
        null
    }
    val cleanEntries = LinkedHashMap<String, JsonElement>(ref.size + 3)
    for ((k, v) in ref) {
        if (k != "selection" && k != "selectionStatus" && k != "resolvedSelection") {
            cleanEntries[k] = v
        }
    }
    if (status != null && status.isAuthorizedExcerpt && resolved != null) {
        val jsonSelector = resolved.toJsonObject()
        cleanEntries["selection"] = jsonSelector
        cleanEntries["selectionStatus"] = JsonPrimitive(status.wire)
        cleanEntries["resolvedSelection"] = jsonSelector
    } else {
        val safeStatus = if (status != null && !status.isAuthorizedExcerpt) status else QuoteSelectionStatus.UNAVAILABLE
        cleanEntries["selection"] = REDACTED_SELECTION_JSON
        cleanEntries["selectionStatus"] = JsonPrimitive(safeStatus.wire)
        cleanEntries["resolvedSelection"] = JsonNull
    }
    return JsonObject(cleanEntries)
}

internal fun sanitizeMessageRow(row: JsonObject): JsonObject {
    if (row.string("status")?.lowercase() == "deleted") {
        val clean = LinkedHashMap<String, JsonElement>(row.size)
        for ((k, v) in row) {
            when (k) {
                "text" -> clean[k] = JsonPrimitive("")
                "references", "attachments", "revisions" -> clean[k] = JsonArray(emptyList())
                else -> clean[k] = v
            }
        }
        return JsonObject(clean)
    }
    val refs = row["references"] as? JsonArray ?: return row
    if (refs.isEmpty()) return row
    var changed = false
    val sanitizedRefs = refs.map { elem ->
        val obj = elem as? JsonObject ?: return@map elem
        val clean = sanitizeReferenceObject(obj)
        if (clean != obj) changed = true
        clean
    }
    if (!changed) return row
    return JsonObject(row + ("references" to JsonArray(sanitizedRefs)))
}

internal fun sanitizeHistoryView(view: JsonObject): JsonObject {
    val messages = view["messages"] as? JsonArray ?: return view
    if (messages.isEmpty()) return view
    var changed = false
    val sanitized = messages.map { elem ->
        val obj = elem as? JsonObject ?: return@map elem
        val clean = sanitizeMessageRow(obj)
        if (clean != obj) changed = true
        clean
    }
    if (!changed) return view
    return JsonObject(view + ("messages" to JsonArray(sanitized)))
}

internal fun sanitizeHubState(state: HubState): HubState {
    if (state.history.isEmpty()) return state
    var changed = false
    val nextHistory = LinkedHashMap<String, JsonObject>(state.history.size)
    for ((room, view) in state.history) {
        val clean = sanitizeHistoryView(view)
        if (clean != view) changed = true
        nextHistory[room] = clean
    }
    return if (changed) state.copy(history = nextHistory) else state
}

private val unquotableTemporaryPrefixes = listOf("local_", "tmp_", "outbox_", "opt_", "pending_", "stream_")
private val unquotableStates = setOf("optimistic", "pending", "queued", "failed", "deleted", "streaming")

/**
 * Only stable, persisted, non-protocol, non-streaming messages in [room] allow exact selection quoting.
 */
internal fun isSelectionQuotableMessage(row: JsonObject, room: String): Boolean {
    val messageId = row.string("messageId")?.takeIf { it.isNotBlank() } ?: return false
    if (!stableId(messageId)) return false
    if (unquotableTemporaryPrefixes.any { messageId.startsWith(it, ignoreCase = true) }) return false
    if (row.string("status")?.lowercase() in unquotableStates) return false
    if (row.string("deliveryState")?.lowercase() in unquotableStates) return false
    if (row.string("conversationId") != room) return false
    val persisted = row["fromHubEvent"] == JsonPrimitive(true) ||
        (row["seq"]?.jsonPrimitive?.longOrNull ?: 0L) > 0L
    if (!persisted) return false
    if (row.protocolRow()) return false
    return row.displayBody().isNotBlank()
}
