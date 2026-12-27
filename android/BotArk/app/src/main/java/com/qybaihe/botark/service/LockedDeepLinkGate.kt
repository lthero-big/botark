package com.qybaihe.botark.service

internal const val LOCKED_DEEP_LINK_TTL_MS = 2 * 60 * 1000L

internal enum class LockedDeepLinkDecision {
    DISPATCH_NOW,
    QUEUED_FOR_UNLOCK,
    IGNORED
}

internal data class LockedDeepLinkResult<T>(
    val decision: LockedDeepLinkDecision,
    val payload: T? = null
)

/**
 * In-memory, short-lived gate for allowlisted deep-link callbacks (`botark://auth/callback`,
 * `botark://pair`) arriving while biometric app lock is active.
 *
 * Security invariants:
 * - Never executes callbacks while locked and never persists them to disk or saved state.
 * - Only accepts allowlisted deep-link callbacks (`OAuthCallback` and `Pair`).
 * - Rejects unsafe OAuth callbacks carrying long-lived tokens in query/fragment.
 * - When [oauthStateMatcher] is provided, only queues OAuth callbacks whose `app_state` matches
 *   an active, non-expired [PendingOAuthState] (non-consuming check), so forged/stale Intents
 *   cannot be queued or overwrite a valid pending authorization callback.
 * - Duplicate or forged callbacks never overwrite an existing valid unexpired pending entry.
 * - Unlock cancellation/failure leaves the valid pending entry intact without executing it.
 */
internal class LockedDeepLinkGate<T>(
    private val ttlMs: Long = LOCKED_DEEP_LINK_TTL_MS,
    private val now: () -> Long = System::currentTimeMillis,
    private val oauthStateMatcher: ((String) -> Boolean)? = null
) {
    private enum class EntryKind { OAUTH_CALLBACK, PAIR }

    private data class Entry<T>(
        val kind: EntryKind,
        val payload: T,
        val receivedAtMs: Long
    ) {
        fun isExpired(nowMs: Long, ttlMs: Long): Boolean = nowMs - receivedAtMs !in 0L..ttlMs
    }

    private var pending: Entry<T>? = null

    @Synchronized
    fun hasPending(): Boolean {
        purgeIfExpired(now())
        return pending != null
    }

    @Synchronized
    fun onIncoming(
        rawUri: String?,
        payload: T,
        vaultUnlocked: Boolean,
        appLocked: Boolean
    ): LockedDeepLinkResult<T> {
        if (!vaultUnlocked) return LockedDeepLinkResult(LockedDeepLinkDecision.IGNORED)
        if (!appLocked) return LockedDeepLinkResult(LockedDeepLinkDecision.DISPATCH_NOW, payload)

        val currentNow = now()
        purgeIfExpired(currentNow)

        return when (val link = classifyBotArkDeepLink(rawUri)) {
            is BotArkDeepLink.OAuthCallback -> {
                val parsed = OAuthCallbackPayload.parse(link.rawUri)
                    ?: return LockedDeepLinkResult(LockedDeepLinkDecision.IGNORED)
                if (parsed.rejectedForUnsafeTokenInUrl) {
                    return LockedDeepLinkResult(LockedDeepLinkDecision.IGNORED)
                }
                val state = parsed.appState
                if (oauthStateMatcher != null) {
                    if (state.isNullOrBlank() || !oauthStateMatcher.invoke(state)) {
                        return LockedDeepLinkResult(LockedDeepLinkDecision.IGNORED)
                    }
                }
                val existing = pending
                if (existing != null && existing.kind == EntryKind.OAUTH_CALLBACK) {
                    return LockedDeepLinkResult(LockedDeepLinkDecision.IGNORED)
                }
                pending = Entry(EntryKind.OAUTH_CALLBACK, payload, currentNow)
                LockedDeepLinkResult(LockedDeepLinkDecision.QUEUED_FOR_UNLOCK)
            }
            is BotArkDeepLink.Pair -> {
                if (pending != null) {
                    return LockedDeepLinkResult(LockedDeepLinkDecision.IGNORED)
                }
                pending = Entry(EntryKind.PAIR, payload, currentNow)
                LockedDeepLinkResult(LockedDeepLinkDecision.QUEUED_FOR_UNLOCK)
            }
            BotArkDeepLink.Unknown -> LockedDeepLinkResult(LockedDeepLinkDecision.IGNORED)
        }
    }

    @Synchronized
    fun consumeOnUnlockSucceeded(): T? {
        val currentNow = now()
        val entry = pending ?: return null
        pending = null
        if (entry.isExpired(currentNow, ttlMs)) return null
        return entry.payload
    }

    @Synchronized
    fun onUnlockCancelledOrFailed() {
        purgeIfExpired(now())
    }

    @Synchronized
    fun clear() {
        pending = null
    }

    private fun purgeIfExpired(nowMs: Long) {
        val current = pending ?: return
        if (current.isExpired(nowMs, ttlMs)) {
            pending = null
        }
    }
}
