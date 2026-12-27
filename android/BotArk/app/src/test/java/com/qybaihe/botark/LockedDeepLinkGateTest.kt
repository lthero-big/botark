package com.qybaihe.botark

import com.qybaihe.botark.service.LOCKED_DEEP_LINK_TTL_MS
import com.qybaihe.botark.service.LockedDeepLinkDecision
import com.qybaihe.botark.service.LockedDeepLinkGate
import org.junit.Assert.*
import org.junit.Test

class LockedDeepLinkGateTest {
    private var now = 1_700_000_000_000L

    @Test
    fun hotSwitchOnNewIntentQueuesValidOAuthAndReplaysOnceAfterBiometricUnlock() {
        val activeState = "valid_state_abc123"
        val gate = LockedDeepLinkGate<String>(
            now = { now },
            oauthStateMatcher = { it == activeState }
        )

        val uri = "botark://auth/callback?exchange_code=exch_1&app_state=$activeState"
        val incoming = gate.onIncoming(
            rawUri = uri,
            payload = "intent_hot_oauth",
            vaultUnlocked = true,
            appLocked = true
        )
        assertEquals(LockedDeepLinkDecision.QUEUED_FOR_UNLOCK, incoming.decision)
        assertNull("Locked app must never dispatch callback before unlock", incoming.payload)
        assertTrue(gate.hasPending())

        assertEquals("intent_hot_oauth", gate.consumeOnUnlockSucceeded())
        assertFalse("Consumed callback must be cleared immediately", gate.hasPending())
        assertNull("Second unlock must not replay consumed callback", gate.consumeOnUnlockSucceeded())
    }

    @Test
    fun coldStartOnCreateQueuesPairAndReplaysOnUnlock() {
        val gate = LockedDeepLinkGate<String>(now = { now })

        val uri = "botark://pair?h=https%3A%2F%2Fhub.example.com&t=hubpair_1"
        val incoming = gate.onIncoming(
            rawUri = uri,
            payload = "intent_cold_pair",
            vaultUnlocked = true,
            appLocked = true
        )
        assertEquals(LockedDeepLinkDecision.QUEUED_FOR_UNLOCK, incoming.decision)
        assertNull(incoming.payload)
        assertTrue(gate.hasPending())

        assertEquals("intent_cold_pair", gate.consumeOnUnlockSucceeded())
        assertFalse(gate.hasPending())
    }

    @Test
    fun unlockCancelOrFailureDoesNotConsumeOrExecutePendingCallback() {
        val activeState = "state_retry_unlock"
        val gate = LockedDeepLinkGate<String>(
            now = { now },
            oauthStateMatcher = { it == activeState }
        )

        val uri = "botark://auth/callback?exchange_code=exch_keep&app_state=$activeState"
        assertEquals(
            LockedDeepLinkDecision.QUEUED_FOR_UNLOCK,
            gate.onIncoming(uri, "intent_keep", vaultUnlocked = true, appLocked = true).decision
        )

        gate.onUnlockCancelledOrFailed()
        assertTrue("Cancelled biometric prompt must preserve valid pending callback", gate.hasPending())

        gate.onUnlockCancelledOrFailed()
        assertTrue(gate.hasPending())

        assertEquals("intent_keep", gate.consumeOnUnlockSucceeded())
        assertFalse(gate.hasPending())
    }

    @Test
    fun forgedOrDuplicateCallbacksCannotOverwriteValidAuthorizationState() {
        val activeState = "state_legit_999"
        val gate = LockedDeepLinkGate<String>(
            now = { now },
            oauthStateMatcher = { it == activeState }
        )

        val validUri = "botark://auth/callback?exchange_code=exch_real&app_state=$activeState"
        assertEquals(
            LockedDeepLinkDecision.QUEUED_FOR_UNLOCK,
            gate.onIncoming(validUri, "intent_real_oauth", vaultUnlocked = true, appLocked = true).decision
        )

        // 1. Forged callback with wrong app_state must be ignored and must not overwrite valid callback
        val forgedWrongState = "botark://auth/callback?exchange_code=exch_evil&app_state=wrong_state"
        assertEquals(
            LockedDeepLinkDecision.IGNORED,
            gate.onIncoming(forgedWrongState, "intent_forged_1", vaultUnlocked = true, appLocked = true).decision
        )

        // 2. Forged unsafe token URL must be ignored even if it carries matching app_state
        val forgedUnsafe = "botark://auth/callback?access_token=leaked&app_state=$activeState"
        assertEquals(
            LockedDeepLinkDecision.IGNORED,
            gate.onIncoming(forgedUnsafe, "intent_forged_unsafe", vaultUnlocked = true, appLocked = true).decision
        )

        // 3. Duplicate callback with matching app_state must not overwrite first valid authorization state
        val duplicateValid = "botark://auth/callback?exchange_code=exch_dup&app_state=$activeState"
        assertEquals(
            LockedDeepLinkDecision.IGNORED,
            gate.onIncoming(duplicateValid, "intent_duplicate", vaultUnlocked = true, appLocked = true).decision
        )

        // 4. Subsequent pair link must not overwrite active valid OAuth callback
        val pairUri = "botark://pair?h=https%3A%2F%2Fevil.example.com&t=hubpair_evil"
        assertEquals(
            LockedDeepLinkDecision.IGNORED,
            gate.onIncoming(pairUri, "intent_pair_attack", vaultUnlocked = true, appLocked = true).decision
        )

        assertEquals("intent_real_oauth", gate.consumeOnUnlockSucceeded())
    }

    @Test
    fun verifiedOAuthCallbackCanSupersedeUnauthenticatedPairWhileForgedCannot() {
        val activeState = "state_priority_1"
        val gate = LockedDeepLinkGate<String>(
            now = { now },
            oauthStateMatcher = { it == activeState }
        )

        // Duplicate pair must not overwrite first pair
        assertEquals(
            LockedDeepLinkDecision.QUEUED_FOR_UNLOCK,
            gate.onIncoming("botark://pair?t=first", "pair_1", vaultUnlocked = true, appLocked = true).decision
        )
        assertEquals(
            LockedDeepLinkDecision.IGNORED,
            gate.onIncoming("botark://pair?t=second", "pair_2", vaultUnlocked = true, appLocked = true).decision
        )

        // Forged OAuth callback with wrong state cannot disturb queued pair
        assertEquals(
            LockedDeepLinkDecision.IGNORED,
            gate.onIncoming(
                "botark://auth/callback?exchange_code=bad&app_state=wrong",
                "forged_oauth",
                vaultUnlocked = true,
                appLocked = true
            ).decision
        )

        // Verified OAuth callback matching active PendingOAuthState supersedes placeholder pair
        assertEquals(
            LockedDeepLinkDecision.QUEUED_FOR_UNLOCK,
            gate.onIncoming(
                "botark://auth/callback?exchange_code=real&app_state=$activeState",
                "real_oauth",
                vaultUnlocked = true,
                appLocked = true
            ).decision
        )
        assertEquals("real_oauth", gate.consumeOnUnlockSucceeded())
    }

    @Test
    fun shortLivedMemoryTtlExpiresStalePendingCallback() {
        val activeState = "state_ttl"
        val gate = LockedDeepLinkGate<String>(
            now = { now },
            oauthStateMatcher = { it == activeState }
        )
        val uri = "botark://auth/callback?exchange_code=exch_ttl&app_state=$activeState"
        assertEquals(
            LockedDeepLinkDecision.QUEUED_FOR_UNLOCK,
            gate.onIncoming(uri, "intent_ttl", vaultUnlocked = true, appLocked = true).decision
        )

        now += LOCKED_DEEP_LINK_TTL_MS + 1L
        assertFalse(gate.hasPending())
        assertNull("Expired pending callback must not replay after unlock", gate.consumeOnUnlockSucceeded())
    }

    @Test
    fun nonAllowlistedUrisLockedVaultAndOnDestroyClearAreHandledSafely() {
        val activeState = "state_misc"
        val gate = LockedDeepLinkGate<String>(
            now = { now },
            oauthStateMatcher = { it == activeState }
        )

        // Vault not unlocked -> always ignored even if appLocked is false
        assertEquals(
            LockedDeepLinkDecision.IGNORED,
            gate.onIncoming(
                "botark://auth/callback?exchange_code=exch&app_state=$activeState",
                "intent_before_vault",
                vaultUnlocked = false,
                appLocked = false
            ).decision
        )

        // Non-allowlisted URIs while locked -> always ignored
        for (raw in listOf(null, "", "https://bots.example.com/c/1", "botark://c/1", "botark://unknown")) {
            assertEquals(
                LockedDeepLinkDecision.IGNORED,
                gate.onIncoming(raw, "intent_other", vaultUnlocked = true, appLocked = true).decision
            )
        }
        assertFalse(gate.hasPending())

        // Unlocked app dispatches immediately without queuing
        val immediate = gate.onIncoming(
            "botark://auth/callback?exchange_code=exch&app_state=$activeState",
            "intent_immediate",
            vaultUnlocked = true,
            appLocked = false
        )
        assertEquals(LockedDeepLinkDecision.DISPATCH_NOW, immediate.decision)
        assertEquals("intent_immediate", immediate.payload)
        assertFalse(gate.hasPending())

        // onDestroy clears queued intent
        assertEquals(
            LockedDeepLinkDecision.QUEUED_FOR_UNLOCK,
            gate.onIncoming(
                "botark://auth/callback?exchange_code=exch&app_state=$activeState",
                "intent_destroy",
                vaultUnlocked = true,
                appLocked = true
            ).decision
        )
        assertTrue(gate.hasPending())
        gate.clear()
        assertFalse(gate.hasPending())
        assertNull(gate.consumeOnUnlockSucceeded())
    }
}
