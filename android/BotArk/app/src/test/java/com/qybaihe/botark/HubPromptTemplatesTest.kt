package com.qybaihe.botark

import com.qybaihe.botark.model.SyncedPromptTemplate
import com.qybaihe.botark.service.*
import com.qybaihe.botark.ui.screens.composerTemplates
import com.qybaihe.botark.ui.screens.describePromptFailure
import java.io.IOException
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

/** The fake follows `hub_state.rs`: no version check, unique triggers, POST creates a missing ID, PATCH answers 404. */
class HubPromptTemplatesTest {
    private class FakeHub : HubPort {
        val accounts = mutableMapOf<String, LinkedHashMap<String, JsonObject>>()
        val seeded = mutableSetOf<String>()
        val writes = mutableListOf<Pair<String, String>>()
        var seq = 1L
        var offline = false
        var revoked = false
        var beforeAnswer: (String, String) -> Unit = { _, _ -> }
        var afterWrite: () -> Unit = {}

        fun templates(account: String = "u") = accounts.getOrPut(account) { linkedMapOf() }

        override fun request(profile: HubProfile, path: String, bearer: String?, body: JsonObject?, id: String?) =
            requestWithMethod(profile, if (body == null) "GET" else "POST", path, bearer, body, id, 1000L)

        override fun requestWithMethod(profile: HubProfile, method: String, path: String, bearer: String?,
            body: JsonObject?, id: String?, timestamp: Long): JsonObject {
            if (offline) throw IOException()
            if (revoked && path != "health") throw Revoked()
            val mine = templates(profile.accountId)
            beforeAnswer(method, path)
            if (path.startsWith("prompt-templates") && method != "GET") {
                writes += method to path
                val target = if (method == "POST") body!!.id("id") else path.removePrefix("prompt-templates/")
                if (method != "POST" && target !in mine) throw HubRejected(404, "NOT_FOUND")
                if (method == "DELETE") mine.remove(target) else {
                    val trigger = body!!.string("trigger")
                    if (trigger != null && mine.any { it.key != target && it.value.string("trigger") == trigger })
                        throw HubRejected(409, "CONFLICT")
                    val old = mine[target].orEmpty()
                    mine[target] = JsonObject((old + body + ("id" to JsonPrimitive(target)) +
                        ("updatedAt" to JsonPrimitive(++seq))).filterValues { it !is JsonNull })
                }
                seeded += profile.accountId
                seq++
                afterWrite()
            }
            return buildJsonObject {
                put("ok", true)
                when {
                    path == "health" -> {
                        put("protocolVersion", PROTOCOL); put("hubId", "h"); put("minClientVersion", "0.1.0")
                        put("serverTimeMs", 1000); put("runtime", "rust")
                    }
                    path.startsWith("config/events") -> {
                        put("latestConfigSeq", seq); put("hasMore", false); put("requiresFullRefresh", true)
                        putJsonArray("events") {}
                    }
                    path == "conversations/previews" -> putJsonArray("previews") {}
                    path == "auth/logout" || path == "auth/password/change" -> Unit
                    path == "auth/login" -> throw IOException()
                    path.startsWith("prompt-templates") -> {
                        put("seeded", profile.accountId in seeded)
                        put("templates", JsonArray(mine.values.toList()))
                    }
                    else -> error("$method $path")
                }
            }
        }
    }

    private val hub = FakeHub()
    private var saved: HubState? = null

    private fun client(account: String = "u", grant: Grant? = Grant("d", "fp", "token", "refresh", 900_000)) =
        HubClient(HubState(HubProfile("h", account, "User", "https://example.org"), grant), hub, "0.27.0",
            { 1000L }) { saved = it }

    private fun HubClient.create(title: String, body: String = "body", trigger: String = ""): SyncedPromptTemplate {
        val id = newPromptTemplateId()
        savePromptTemplate(id, PromptDraft(title, body, trigger), null)
        return promptLibrary!!.templates.first { it.id == id }
    }

    private fun conflict(work: () -> Unit): PromptTemplateConflict =
        assertThrows(PromptTemplateConflict::class.java) { work() }

    @Test fun twoDevicesOfOneAccountReadAndWriteTheSameTemplates() {
        val phone = client()
        val web = client()
        val made = phone.create("Review", trigger = "/Review")
        assertEquals("review", made.trigger)
        web.refreshPromptTemplates()
        assertEquals(listOf(made), web.promptLibrary!!.templates)

        web.savePromptTemplate(made.id, PromptDraft("Review 2", "new", ""), made)
        phone.refreshPromptTemplates()
        phone.promptLibrary!!.templates.single().run {
            assertEquals("Review 2" to "new", title to body)
            assertNull("a cleared trigger must not keep its old value", trigger)
        }
        phone.deletePromptTemplate(phone.promptLibrary!!.templates.single())
        assertEquals(emptyList<SyncedPromptTemplate>(), phone.promptLibrary!!.visible)
        assertEquals(listOf("POST", "PATCH", "DELETE"), hub.writes.map { it.first })
    }

    @Test fun changesFromAnotherDeviceArriveWithTheNextConfigurationCheck() {
        val phone = client()
        val made = phone.create("A")
        phone.refreshPreviews()
        phone.refreshStalePromptTemplates()

        client().savePromptTemplate(made.id, PromptDraft("B", "body"), made)
        phone.refreshPreviews()
        assertEquals("A", phone.promptLibrary!!.templates.single().title)
        hub.offline = true
        assertThrows(IOException::class.java) { phone.refreshStalePromptTemplates() }
        hub.offline = false
        phone.refreshStalePromptTemplates()
        assertEquals("a failed refresh is tried again", "B", phone.promptLibrary!!.templates.single().title)

        var reads = 0
        hub.beforeAnswer = { _, path -> if (path == "prompt-templates") reads++ }
        phone.refreshPreviews()
        phone.refreshStalePromptTemplates()
        assertEquals("nothing changed", 0, reads)
    }

    @Test fun aChangeMadeElsewhereIsNeverOverwrittenWithoutAsking() {
        val phone = client()
        val made = phone.create("A")
        client().savePromptTemplate(made.id, PromptDraft("Theirs", "body"), made)
        hub.writes.clear()

        phone.openPromptEditor(PromptEditor(made).copy(draft = PromptDraft("Mine", "body")))
        val found = conflict { phone.savePromptTemplate(made.id, phone.promptEditor!!.draft, made) }
        assertEquals("Theirs", found.latest!!.title)
        assertEquals(emptyList<Any>(), hub.writes)

        phone.updatePromptEditor { it.copy(conflict = found).keepMine() }
        val editor = phone.promptEditor!!
        assertEquals("Mine", editor.draft.title)
        phone.savePromptTemplate(editor.id, editor.draft, editor.base)
        assertEquals("Mine", phone.promptLibrary!!.templates.single().title)
    }

    @Test fun usageAndPinChangesAreNotConflicts() {
        val phone = client()
        val made = phone.create("A")
        hub.templates().replaceAll { _, old ->
            JsonObject(old + ("usageCount" to JsonPrimitive(3)) + ("updatedAt" to JsonPrimitive(99)))
        }
        phone.savePromptTemplate(made.id, PromptDraft("B", "body"), made)
        assertEquals("B", phone.promptLibrary!!.templates.single().title)
        assertEquals(JsonPrimitive(3), hub.templates().values.single()["usageCount"])
    }

    @Test fun aTemplateDeletedElsewhereIsNotBroughtBack() {
        val phone = client()
        val made = phone.create("A")
        client().deletePromptTemplate(made)
        val found = conflict { phone.savePromptTemplate(made.id, PromptDraft("Mine", "body"), made) }
        assertNull(found.latest)
        assertTrue(hub.templates().isEmpty())

        val copy = PromptEditor(made).copy(draft = PromptDraft("Mine", "body"), conflict = found).keepMine()
        assertNotEquals(made.id, copy.id)
        phone.savePromptTemplate(copy.id, copy.draft, copy.base)
        assertEquals("Mine", phone.promptLibrary!!.templates.single().title)
    }

    @Test fun aTemplateDeletedBetweenTheCheckAndTheWriteIsAConflict() {
        val phone = client()
        val made = phone.create("A")
        hub.beforeAnswer = { method, _ -> if (method == "PATCH") hub.templates().clear() }
        assertNull(conflict { phone.savePromptTemplate(made.id, PromptDraft("Mine", "body"), made) }.latest)
        assertTrue(hub.templates().isEmpty())
    }

    @Test fun deletingChecksTheVersionTheUserSaw() {
        val phone = client()
        val made = phone.create("A")
        client().savePromptTemplate(made.id, PromptDraft("Theirs", "body"), made)
        conflict { phone.deletePromptTemplate(made) }
        assertEquals(1, hub.templates().size)
        phone.deletePromptTemplate(phone.promptLibrary!!.templates.single())
        phone.deletePromptTemplate(made)
        assertTrue(hub.templates().isEmpty())
    }

    @Test fun offlineFailureKeepsTheInputAndTheRetryCreatesOneTemplate() {
        val phone = client()
        phone.refreshPromptTemplates()
        phone.openPromptEditor(PromptEditor(draft = PromptDraft("Mine", "body")))
        val editor = phone.promptEditor!!
        fun save() = phone.savePromptTemplate(editor.id, editor.draft, editor.base)

        hub.offline = true
        val error = assertThrows(IOException::class.java) { save() }
        assertEquals(tr("网络连接失败，更改未确认保存，请联网后重试。"), describePromptFailure(error, phone, true))
        assertEquals(editor, phone.promptEditor)
        hub.offline = false

        // The Hub saved it, but the answer was lost.
        hub.afterWrite = { throw IOException() }
        assertThrows(IOException::class.java) { save() }
        hub.afterWrite = {}
        save()
        assertEquals(listOf("Mine"), phone.promptLibrary!!.templates.map { it.title })
    }

    @Test fun retryingANewTemplateDoesNotOverwriteAnEditMadeElsewhere() {
        val phone = client()
        phone.openPromptEditor(PromptEditor(draft = PromptDraft("Mine", "body")))
        val editor = phone.promptEditor!!
        hub.afterWrite = { throw IOException() }
        assertThrows(IOException::class.java) { phone.savePromptTemplate(editor.id, editor.draft, editor.base) }
        hub.afterWrite = {}
        val web = client()
        web.refreshPromptTemplates()
        web.savePromptTemplate(editor.id, PromptDraft("Theirs", "body"), web.promptLibrary!!.templates.single())
        hub.writes.clear()

        val found = conflict { phone.savePromptTemplate(editor.id, editor.draft, editor.base) }
        assertEquals("Theirs", found.latest!!.title)
        assertEquals(emptyList<Any>(), hub.writes)
        assertEquals("Theirs", hub.templates().values.single().string("title"))

        val mine = editor.copy(conflict = found).keepMine()
        phone.savePromptTemplate(mine.id, mine.draft, mine.base)
        assertEquals(listOf("Mine"), phone.promptLibrary!!.templates.map { it.title })
    }

    @Test fun aLostAnswerToAnEditIsNotReportedAsAConflict() {
        val phone = client()
        val made = phone.create("A")
        hub.afterWrite = { throw IOException() }
        assertThrows(IOException::class.java) { phone.savePromptTemplate(made.id, PromptDraft("B", "body"), made) }
        hub.afterWrite = {}
        phone.savePromptTemplate(made.id, PromptDraft("B", "body"), made)
        assertEquals("B", phone.promptLibrary!!.templates.single().title)
    }

    @Test fun rejectionsHaveTheirOwnMessagesWithoutTheServersText() {
        val phone = client()
        phone.create("A", trigger = "same")
        val duplicate = assertThrows(HubRejected::class.java) { phone.create("B", trigger = "same") }
        assertEquals(tr("触发词已被其他模板使用，请换一个。"), describePromptFailure(duplicate, phone, true))
        val secret = describePromptFailure(HubRejected(400, "SECRET_REJECTED", "sk-synthetic"), phone, true)
        assertEquals(tr("内容疑似包含密钥或令牌，服务器已拒绝保存。请删除后重试。"), secret)
        assertEquals(tr("此服务器版本不支持快捷模板。"), describePromptFailure(HubRejected(404), phone, false))
    }

    @Test fun signingOutRevocationAndSwitchingClearTemplatesAndInput() {
        fun ready() = client().also {
            it.create("Synthetic title")
            it.openPromptEditor(PromptEditor(draft = PromptDraft("Unsaved", "input")))
        }
        fun HubClient.assertCleared() {
            assertNull(promptLibrary)
            assertNull(promptEditor)
            updatePromptEditor { it.copy(error = "late") }
            assertNull("a late failure must not bring the input back", promptEditor)
        }
        ready().run { logout(); assertCleared() }
        ready().run { forgetPromptTemplates(); assertCleared() }
        ready().run { replaceState(state); assertCleared() }
        val revoked = ready()
        hub.revoked = true
        assertThrows(Revoked::class.java) { revoked.refreshPromptTemplates() }
        revoked.assertCleared()
    }

    @Test fun changingThePasswordClearsTemplatesEvenIfSigningInAgainFails() {
        val phone = client()
        phone.create("A")
        phone.openPromptEditor(PromptEditor(draft = PromptDraft("Unsaved", "input")))
        assertThrows(IOException::class.java) {
            phone.changePassword("Synthetic-old-1", "Synthetic-new-2", identifierFallback = "user@example.org")
        }
        assertNull(phone.state.grant)
        assertNull(phone.promptLibrary)
        assertNull(phone.promptEditor)
    }

    @Test fun anAnswerThatArrivesAfterASwitchIsDropped() {
        val phone = client()
        phone.create("A")
        hub.beforeAnswer = { _, path -> if (path == "prompt-templates") phone.forgetPromptTemplates() }
        phone.refreshPromptTemplates()
        assertNull(phone.promptLibrary)
    }

    @Test fun accountsAreSeparateAndTemplatesAreNeverWrittenToStorage() {
        val first = client("u")
        first.create("Synthetic title", "synthetic body")
        first.openPromptEditor(PromptEditor(draft = PromptDraft("Unsaved input")))
        first.refreshPreviews()
        val stored = Json.encodeToString(saved!!)
        listOf("Synthetic title", "synthetic body", "Unsaved input").forEach { assertFalse(it in stored) }

        val second = client("v")
        second.refreshPromptTemplates()
        assertEquals(emptyList<SyncedPromptTemplate>(), second.promptLibrary!!.templates)
    }

    @Test fun signedOutChatsKeepTheDesktopTemplatesAndSignedInOnesNeverMixThem() {
        val desktop = listOf(SyncedPromptTemplate("lan", "Desktop", body = "body"))
        assertEquals(desktop, composerTemplates(null, desktop))
        assertEquals(desktop, composerTemplates(client(grant = null), desktop))
        val phone = client()
        assertEquals(emptyList<SyncedPromptTemplate>(), composerTemplates(phone, desktop))
        phone.create("Hub")
        assertEquals(listOf("Hub"), composerTemplates(phone, desktop).map { it.title })
        assertEquals("nothing from the desktop is uploaded", 1, hub.writes.size)
    }

    @Test fun startersAreShownWithoutUploadingAndSavedOnlyWhenEdited() {
        val phone = client()
        phone.refreshPromptTemplates()
        assertEquals(6, phone.promptLibrary!!.visible.size)
        assertEquals(emptyList<Any>(), hub.writes)
        val starter = phone.promptLibrary!!.visible.first()
        phone.savePromptTemplate(starter.id, starter.toDraft().copy(title = "Edited"), starter)
        assertEquals(listOf(starter.id to "Edited"), phone.promptLibrary!!.visible.map { it.id to it.title })
        phone.deletePromptTemplate(phone.promptLibrary!!.templates.single())
        assertEquals("an emptied library stays empty", 0, phone.promptLibrary!!.visible.size)
    }

    @Test fun readOnlyDevicesAndInvalidDraftsNeverSendAWrite() {
        val viewer = client(grant = Grant("d", "fp", "token", "refresh", 900_000, syncWrite = false))
        viewer.refreshPromptTemplates()
        assertThrows(HubRejected::class.java) { viewer.create("A") }
        val phone = client()
        listOf(PromptDraft("", "body"), PromptDraft("A", " "), PromptDraft("A", "中".repeat(6000)),
            PromptDraft("A", "body", "a b"), PromptDraft("A", "body", category = "c".repeat(61)),
            PromptDraft("A", (1..21).joinToString("") { "{{v$it}}" })).forEach { draft ->
            assertThrows(IllegalArgumentException::class.java) {
                phone.savePromptTemplate(newPromptTemplateId(), draft, null)
            }
        }
        assertEquals(emptyList<Any>(), hub.writes)
    }
}
