package com.qybaihe.botark

import com.qybaihe.botark.model.PlatformId
import com.qybaihe.botark.model.SyncedAccount
import com.qybaihe.botark.model.SyncedBot
import com.qybaihe.botark.ui.screens.buildLabel
import com.qybaihe.botark.ui.screens.isFirstLaunch
import com.qybaihe.botark.viewmodel.BotArkUiState
import org.junit.Assert.*
import org.junit.Test

class OnboardingTest {
    private val empty = BotArkUiState()

    @Test fun freshInstallOpensHubWithoutScanner() {
        assertTrue(isFirstLaunch(empty, hasHub = false))
        assertEquals(MainTab.SYNC, ChatEntry.HUB.tab)
        assertTrue(ChatEntry.HUB.expandHub)
        assertFalse(ChatEntry.HUB.showScanner)
    }

    @Test fun compatibilityScanStaysOnChats() {
        assertEquals(MainTab.CHATS, ChatEntry.LEGACY_SCAN.tab)
        assertTrue(ChatEntry.LEGACY_SCAN.showScanner)
        assertFalse(ChatEntry.LEGACY_SCAN.expandHub)
    }

    @Test fun savedHubAccountOrBotSuppressesFirstLaunch() {
        assertFalse(isFirstLaunch(empty, hasHub = true))
        val accounts = mapOf("a" to SyncedAccount("a", PlatformId.DOT))
        val bots = listOf(SyncedBot("b", PlatformId.DOT, "Dot", activeAccountId = "a"))
        assertFalse(isFirstLaunch(empty.copy(snapshot = empty.snapshot.copy(accounts = accounts)), false))
        assertFalse(isFirstLaunch(empty.copy(snapshot = empty.snapshot.copy(bots = bots)), false))
    }

    @Test fun labelPreservesBuildMetadata() {
        val version = BuildConfig.VERSION_NAME
        assertEquals("$version (debug · abc1234)", buildLabel(sha = "abc1234"))
        assertEquals("$version (debug · unknown)", buildLabel(sha = "unknown"))
        assertTrue(BuildConfig.GIT_SHA.matches(Regex("unknown|[0-9a-f]{4,64}")))
        assertEquals("$version (debug · ${BuildConfig.GIT_SHA})", buildLabel())
    }
}
