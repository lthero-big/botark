package com.qybaihe.botark.service

import com.qybaihe.botark.UiText
import com.qybaihe.botark.model.SyncedPromptTemplate
import com.qybaihe.botark.model.extractPromptTemplateVariables
import com.qybaihe.botark.model.normalizePromptTrigger
import com.qybaihe.botark.tr
import java.io.IOException
import java.util.UUID
import kotlinx.serialization.json.*

// Same limits as `src/shared/promptTemplates.ts` and `rust/botark-hub/src/prompt_templates.rs`.
private const val TITLE_MAX = 120
private const val DESCRIPTION_MAX = 500
private const val BODY_MAX_BYTES = 16 * 1024
private const val MAX_VARIABLES = 20
private const val TRIGGER_MAX = 64
private const val CATEGORY_MAX = 60
private val TRIGGER = Regex("[\\p{L}\\p{M}\\p{N}_-]+")
private val CONTROL = Regex("[\\u0000-\\u001f\\u007f\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]")

/** One account's templates. Held in memory only, never part of the persisted [HubState]. */
internal data class HubPromptLibrary(val templates: List<SyncedPromptTemplate>, val seeded: Boolean) {
    /** The account never saved a template. Like the web client, show the starters without uploading them. */
    val untouched get() = !seeded && templates.isEmpty()
    val visible get() = if (untouched) starterPromptTemplates else templates
}

internal data class PromptDraft(
    val title: String = "", val body: String = "", val trigger: String = "",
    val description: String = "", val category: String = ""
) {
    fun normalized() = copy(title = title.trim(), trigger = normalizePromptTrigger(trigger),
        description = description.trim(), category = category.trim())

    /** Nulls are explicit, so that a PATCH clears a field instead of keeping the old value. */
    fun toJson(id: String? = null) = buildJsonObject {
        id?.let { put("id", it) }
        put("title", title)
        put("body", body)
        put("trigger", trigger.ifEmpty { null })
        put("description", description.ifEmpty { null })
        put("category", category.ifEmpty { null })
    }
}

internal fun SyncedPromptTemplate.toDraft() =
    PromptDraft(title, body, trigger.orEmpty(), description.orEmpty(), category.orEmpty()).normalized()

/** The latest version found on the Hub, or null when the template was deleted there. */
internal class PromptTemplateConflict(val latest: SyncedPromptTemplate?) :
    IOException("Prompt template changed on another device")

/**
 * An open editor. [id] is chosen once, so a retry after a lost response cannot create a second copy.
 * [base] is the version the user started from, null for a new template.
 */
internal data class PromptEditor(
    val id: String = newPromptTemplateId(),
    val base: SyncedPromptTemplate? = null,
    val draft: PromptDraft = PromptDraft(),
    val conflict: PromptTemplateConflict? = null,
    val error: String? = null
) {
    constructor(template: SyncedPromptTemplate) : this(template.id, template, template.toDraft())

    val changed get() = draft.normalized() != (base?.toDraft() ?: PromptDraft())

    /** Keep the input. The next save is checked against the version the user has now seen. */
    fun keepMine(): PromptEditor {
        val latest = conflict?.latest
        return if (latest != null) copy(base = latest, conflict = null, error = null)
        else copy(id = newPromptTemplateId(), base = null, conflict = null, error = null)
    }
}

internal fun newPromptTemplateId() = "prompt_" + UUID.randomUUID()

internal fun parsePromptLibrary(data: JsonObject) = HubPromptLibrary(
    templates = data.getValue("templates").jsonArray.mapNotNull { item ->
        val template = item as? JsonObject ?: return@mapNotNull null
        SyncedPromptTemplate(
            id = template.string("id") ?: return@mapNotNull null,
            title = template.string("title") ?: return@mapNotNull null,
            description = template.string("description"),
            trigger = template.string("trigger"),
            category = template.string("category"),
            body = template.string("body") ?: return@mapNotNull null,
            updatedAt = (template["updatedAt"] as? JsonPrimitive)?.longOrNull ?: 0L
        )
    },
    seeded = (data["seeded"] as? JsonPrimitive)?.booleanOrNull ?: true
)

/** Null when [draft] can be sent. Expects a normalized draft. */
internal fun promptDraftProblem(draft: PromptDraft): String? {
    fun String.length() = codePointCount(0, length)
    return when {
        draft.title.isEmpty() || draft.body.isBlank() -> tr("请填写标题和内容。")
        draft.title.length() > TITLE_MAX || CONTROL.containsMatchIn(draft.title) -> tr("标题最多 120 个字符。")
        '\u0000' in draft.body || draft.body.toByteArray().size > BODY_MAX_BYTES -> tr("内容最多 16 KiB。")
        extractPromptTemplateVariables(draft.body).size > MAX_VARIABLES -> tr("每个模板最多 20 个变量。")
        draft.trigger.isNotEmpty() && (draft.trigger.length() > TRIGGER_MAX || !TRIGGER.matches(draft.trigger)) ->
            tr("触发词只能包含文字、数字、连字符和下划线，最多 64 个字符。")
        draft.description.length() > DESCRIPTION_MAX || CONTROL.containsMatchIn(draft.description) ->
            tr("说明最多 500 个字符。")
        draft.category.length() > CATEGORY_MAX || CONTROL.containsMatchIn(draft.category) ->
            tr("分类最多 60 个字符。")
        else -> null
    }
}

private fun starter(trigger: String, title: String, category: String, body: String) = SyncedPromptTemplate(
    id = "starter-$trigger", title = title, trigger = trigger, category = category, body = "$body\n\n{{cursor}}")

/** Same starters as `promptStore.ts`, which has Chinese and Japanese versions. */
internal val starterPromptTemplates: List<SyncedPromptTemplate> by lazy {
    if (UiText.isJapanese) listOf(
        starter("review", "コードレビュー", "開発", "以下のコードをレビューし、深刻度順に問題点・発生条件・修正案を挙げ、不足しているテストも指摘してください。"),
        starter("summarize", "構造化要約", "読解", "以下の資料を要約し、中心的な結論・根拠・未確認の論点に分けて記載してください。"),
        starter("translate", "中国語・英語の相互翻訳", "作文", "次の文を中国語または英語のもう一方の言語に翻訳し、専門用語・語調・段落構成を保ってください。"),
        starter("explain", "原理解説", "学習", "具体例を1つ挙げて次の概念を説明し、その仕組みと適用範囲（限界）も説明してください。"),
        starter("plan", "実施計画", "計画", "今日は {{date}} です。次の目標を実行手順に分解し、各手順の依存関係・成果物・受け入れ条件を示してください。"),
        starter("polish", "文章の推敲", "作文", "次の文章を、元の意味と事実を保ったまま簡潔で自然な表現に推敲してください。書き換え後の文章だけを出力してください。")
    ) else listOf(
        starter("review", "代码审查", "开发", "请审查以下代码，按严重程度列出问题、触发条件和修改建议，并指出缺少的测试。"),
        starter("summarize", "结构化总结", "阅读", "请总结以下材料，分别列出核心结论、支持证据和待确认的问题。"),
        starter("translate", "中英精准互译", "写作", "请将下文译为另一种语言（中文或英文），保留专业术语、语气和段落格式。"),
        starter("explain", "原理解析", "学习", "请用一个具体例子解释以下概念，再说明它的工作原理和适用边界。"),
        starter("plan", "实施计划", "规划", "今天是 {{date}}。请把以下目标拆成实施步骤，为每步列出依赖、交付物和验收条件。"),
        starter("polish", "润色改写", "写作", "请润色以下文字，保留原意和事实，使表达简洁自然。直接给出改写稿。")
    )
}
