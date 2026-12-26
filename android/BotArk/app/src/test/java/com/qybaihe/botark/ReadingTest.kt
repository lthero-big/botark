package com.qybaihe.botark

import com.qybaihe.botark.model.*
import com.qybaihe.botark.ui.components.renderMarkdown
import com.qybaihe.botark.ui.screens.*
import org.junit.Assert.*
import org.junit.Test
import com.qybaihe.botark.service.*

class ReadingTest {
    @Test fun sameNameAcrossAccountsAndHubs() {
        val a = BotRoute("a", "grok", "one", "bot")
        val b = a.copy(account = "two")
        assertEquals(4, listOf(a, b, a.copy(hub = "b"), a.copy(provider = "dot")).map { it.key }.distinct().size)
        for (role in listOf("user", "bot")) {
            val messages = listOf(a, b).map { SyncedMessage(it.key, it.bot, it.account, role) }
            assertEquals(a.key, messages.single(a::accepts).id)
            assertEquals(b.key, messages.single(b::accepts).id)
        }
        val members = listOf("one", "two").map { SyncedRoomMember(it, "每日新闻推荐", "grok") }
        assertTrue(ambiguousMention("@每日新闻推荐 总结", members))
        assertFalse(ambiguousMention("@每日新闻推荐 总结", members.take(1)))
    }

    @Test fun sharedSpaceRequiresDirectionalGrantAndExitRevokesIt() {
        val first = com.qybaihe.botark.service.HubProfile("hub", "a", "同名", "https://hub.example", "team")
        val second = first.copy(accountId = "b")
        val a = BotRoute("hub", "grok", "a", "news")
        val b = a.copy(account = "b")
        val grant = ContactGrant(a, b, "team", ContactAction.entries.toSet(), "grant", Long.MAX_VALUE, "Daily", "Daily", first.revision, second.revision)
        for (action in ContactAction.entries) {
            assertTrue(mayContact(first, second, a, b, action, grant))
            assertFalse(mayContact(first, second, a, b, action, null))
            assertFalse(mayContact(second, first, b, a, action, grant))
            assertFalse(mayContact(first, second.copy(workspace = null), a, b, action, grant))
            assertFalse(mayContact(first, second, a, b.copy(provider = "dot"), action, grant))
        }
    }

    @Test fun inlineArticleWithMarkdownAndRememberedOverride() {
        val article = buildString {
            appendLine("# 海岸观测站周报")
            repeat(60) { index ->
                appendLine("## 第 $index 站 · 海风与潮位")
                appendLine("清晨的潮水覆盖了北侧步道。巡查人员沿着堤坝逐段记录浪高，在退潮后复核浮标的位置。")
                appendLine("|时间|潮位|\n|---|---|\n|08:00|1.5 m|")
                appendLine("```kotlin\nval station = $index\n```")
            }
            append("附录结束")
        }
        assertTrue(article.length > 6000)
        assertTrue(expandedByDefault(article.length, 3000, false, null))
        assertFalse(expandedByDefault(article.length, 3000, true, null))
        assertTrue(expandedByDefault(article.length, 3000, true, true))
        assertFalse(expandedByDefault(article.length, 3000, false, false))
        val rendered = renderMarkdown(article).text
        assertTrue(rendered.contains("val station = 59"))
        assertTrue(rendered.contains("附录结束"))
    }
}
