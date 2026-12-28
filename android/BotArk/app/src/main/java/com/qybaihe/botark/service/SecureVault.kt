package com.qybaihe.botark.service

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.qybaihe.botark.model.DirectHermesCredential
import com.qybaihe.botark.model.PairedDesktopInfo
import com.qybaihe.botark.model.WorkspaceSnapshot
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File

/**
 * Android Keystore-backed EncryptedSharedPreferences vault for paired desktop tokens
 * and direct-connect Hermes API credentials, plus private app-storage snapshot cache.
 */
class SecureVault(private val context: Context) {
    private val json = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
        encodeDefaults = true
    }

    internal val prefs: SharedPreferences
        get() = synchronized(Companion) {
            opened ?: openEncrypted().also { opened = it }
        }

    private fun openEncrypted(): SharedPreferences {
        val masterKey = MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        return EncryptedSharedPreferences.create(
            context, VAULT, masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        )
    }

    fun prepare() {
        val old = File(context.filesDir, "workspace-cache.json")
        val tmp = File(context.filesDir, "workspace-cache.json.tmp")
        migrate(old, tmp) {
            val fallback = "botark_vault_fallback"
            check(context.deleteSharedPreferences(fallback) ||
                !File(context.applicationInfo.dataDir, "shared_prefs/$fallback.xml").exists())
            // Validate every entry before constructing the view model (including AEAD tag failures).
            prefs.all
            if (old.exists() && !prefs.contains(CACHE)) {
                val snapshot = runCatching { json.decodeFromString<WorkspaceSnapshot>(old.readText()) }
                snapshot.getOrNull()?.let { saveSnapshotCache(it) }
            }
        }
    }

    fun savePairedDesktop(info: PairedDesktopInfo) {
        prefs.edit().putString(KEY_PAIRED_DESKTOP, json.encodeToString(info)).apply()
    }

    fun loadPairedDesktop(): PairedDesktopInfo? {
        val raw = prefs.getString(KEY_PAIRED_DESKTOP, null) ?: return null
        return runCatching { json.decodeFromString<PairedDesktopInfo>(raw) }.getOrNull()
    }

    fun clearPairedDesktop() {
        prefs.edit().remove(KEY_PAIRED_DESKTOP).apply()
    }

    fun saveDirectHermesCredentials(creds: List<DirectHermesCredential>) {
        prefs.edit().putString(KEY_DIRECT_HERMES, json.encodeToString(creds)).apply()
    }

    fun loadDirectHermesCredentials(): List<DirectHermesCredential> {
        val raw = prefs.getString(KEY_DIRECT_HERMES, null) ?: return emptyList()
        return runCatching { json.decodeFromString<List<DirectHermesCredential>>(raw) }.getOrDefault(emptyList())
    }

    fun clearDirectHermesCredentials() {
        prefs.edit().remove(KEY_DIRECT_HERMES).apply()
    }

    fun saveSnapshotCache(snapshot: WorkspaceSnapshot) {
        check(prefs.edit().putString(CACHE, json.encodeToString(snapshot.withoutLocalRelayMessages()))
            .putLong("cachedAt", System.currentTimeMillis()).commit())
    }

    fun loadSnapshotCache(): WorkspaceSnapshot {
        val raw = prefs.getString(CACHE, null) ?: return WorkspaceSnapshot.EMPTY
        val snapshot = json.decodeFromString<WorkspaceSnapshot>(raw)
        if (System.currentTimeMillis() - prefs.getLong("cachedAt", 0) in 0 until CACHE_TTL) return snapshot
        // Retain bot definitions and identities, expire offline transcripts and pending actions.
        val expired = snapshot.copy(messages = emptyMap(), rooms = emptyList(),
            approvals = emptyMap(), decisions = null, activeRuns = null)
        saveSnapshotCache(expired)
        return expired
    }

    fun clearSnapshotCache() {
        check(prefs.edit().remove(CACHE).remove("cachedAt").commit())
    }

    internal fun savePendingOAuth(state: PendingOAuthState) = synchronized(pendingOAuthLock) {
        check(prefs.edit().putString(KEY_PENDING_OAUTH, json.encodeToString(state)).commit())
    }

    internal fun loadPendingOAuth(nowMs: Long = System.currentTimeMillis()): PendingOAuthState? =
        synchronized(pendingOAuthLock) {
            val raw = prefs.getString(KEY_PENDING_OAUTH, null) ?: return@synchronized null
            val parsed = runCatching { json.decodeFromString<PendingOAuthState>(raw) }.getOrNull()
            if (parsed == null || parsed.isExpired(nowMs)) {
                check(prefs.edit().remove(KEY_PENDING_OAUTH).commit())
                return@synchronized null
            }
            parsed
        }

    internal fun consumePendingOAuth(nowMs: Long = System.currentTimeMillis()): PendingOAuthState? =
        synchronized(pendingOAuthLock) {
            val raw = prefs.getString(KEY_PENDING_OAUTH, null) ?: return@synchronized null
            check(prefs.edit().remove(KEY_PENDING_OAUTH).commit())
            val parsed = runCatching { json.decodeFromString<PendingOAuthState>(raw) }.getOrNull()
            parsed?.takeUnless { it.isExpired(nowMs) }
        }

    internal fun consumePendingOAuthIfMatches(
        expectedAppState: String,
        nowMs: Long = System.currentTimeMillis()
    ): PendingOAuthConsumeResult = synchronized(pendingOAuthLock) {
        val raw = prefs.getString(KEY_PENDING_OAUTH, null)
            ?: return@synchronized PendingOAuthConsumeResult.MissingOrExpired
        val parsed = runCatching { json.decodeFromString<PendingOAuthState>(raw) }.getOrNull()
        if (parsed == null || parsed.isExpired(nowMs)) {
            check(prefs.edit().remove(KEY_PENDING_OAUTH).commit())
            return@synchronized PendingOAuthConsumeResult.MissingOrExpired
        }
        if (expectedAppState.isBlank() || !HubOAuthPkce.constantTimeEquals(parsed.appState, expectedAppState)) {
            return@synchronized PendingOAuthConsumeResult.StateMismatch
        }
        check(prefs.edit().remove(KEY_PENDING_OAUTH).commit())
        PendingOAuthConsumeResult.Matched(parsed)
    }

    internal fun clearPendingOAuth() = synchronized(pendingOAuthLock) {
        check(prefs.edit().remove(KEY_PENDING_OAUTH).commit())
    }

    internal fun asPendingOAuthStore(now: () -> Long = System::currentTimeMillis): PendingOAuthStore =
        object : PendingOAuthStore {
            override fun save(state: PendingOAuthState) = savePendingOAuth(state)
            override fun load(): PendingOAuthState? = loadPendingOAuth(now())
            override fun consume(): PendingOAuthState? = consumePendingOAuth(now())
            override fun clear() = clearPendingOAuth()
            override fun consumeIfMatches(expectedAppState: String, nowMs: Long): PendingOAuthConsumeResult =
                consumePendingOAuthIfMatches(expectedAppState, nowMs)
        }

    companion object {
        private var opened: SharedPreferences? = null
        private val pendingOAuthLock = Any()
        @Synchronized fun reset(context: Context) {
            opened = null
            context.deleteSharedPreferences(VAULT)
        }
        private const val VAULT = "botark_secure_vault"
        private const val CACHE = "snapshot_v2"
        private const val CACHE_TTL = 24 * 60 * 60 * 1000L
        internal fun migrate(old: File, tmp: File, openEncrypted: () -> Unit) {
            try {
                openEncrypted()
            } finally {
                cleanLegacy(old, tmp)
            }
        }

        internal fun cleanLegacy(vararg files: File) {
            val failures = files.filter { it.exists() && !it.delete() }
            check(failures.isEmpty())
        }
        private const val KEY_PAIRED_DESKTOP = "paired_desktop_v1"
        private const val KEY_DIRECT_HERMES = "direct_hermes_v1"
        private const val KEY_PENDING_OAUTH = "pending_oauth_v1"
    }
}
