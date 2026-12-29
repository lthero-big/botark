package com.qybaihe.botark

import com.qybaihe.botark.service.*
import com.qybaihe.botark.model.*
import com.qybaihe.botark.ui.screens.officialPage
import java.io.IOException
import java.net.SocketTimeoutException
import java.util.concurrent.Executors
import kotlinx.serialization.json.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.TlsVersion
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test

class HubClientTest {
    private var now = 100000L
    private val saved = mutableMapOf<String, HubState>()
    private inner class MockHub(val hub: String) : HubPort {
        var minimum = "0.27.0"
        var revoked = false
        var offline = false
        var refreshes = 0
        var rejectOnce = false
        var timeoutMs = 1000L
        var timeout = false
        val sent = mutableMapOf<String, String>()
        fun connect(account: String = "alice"): HubClient {
            val p = HubProfile(hub, account, "Same", "https://$hub.example")
            return HubClient(saved[p.key] ?: HubState(p), this, "0.27.0", { now }) { saved[p.key] = it }
        }
        override fun request(profile: HubProfile, path: String, bearer: String?, body: JsonObject?, id: String?): JsonObject {
            assertEquals(hub, profile.hubId)
            val key = profile.key
            if (offline) throw IOException()
            if (revoked) throw Revoked()
            if (bearer != null && rejectOnce) {
                rejectOnce = false
                throw Unauthorized()
            }
            if (bearer != null) assertEquals(key, bearer)
            return buildJsonObject {
                when (path) {
                    "health" -> {
                        put("protocolVersion", PROTOCOL)
                        put("serverTimeMs", now)
                        put("minClientVersion", minimum)
                        put("hubId", hub)
                    }
                    "sessions/refresh", "pairing/complete" -> {
                        if (path == "sessions/refresh") {
                            assertEquals(key, body!!.field("deviceId"))
                            assertEquals("refresh$key", body.field("refreshToken"))
                            refreshes++
                            if (timeout) { timeout = false; now += timeoutMs; throw SocketTimeoutException() }
                        }
                        put("accessToken", key)
                        put("refreshToken", "refresh$key")
                        putJsonObject("device") {
                            put("accountId", profile.accountId)
                            put("deviceId", key)
                            put("deviceKeyFingerprint", key)
                            put("createdAtMs", now)
                            put("lastSeenAtMs", now)
                            put("accessExpiresAtMs", now + 900000)
                            putJsonArray("scopes") { add("sync:read"); add("sync:write") }
                        }
                    }
                    "conversations/previews" -> putJsonArray("previews") {
                        addJsonObject { put("conversationId", "room"); put("title", "Same"); put("unreadCount", 1) }
                    }
                    "conversations/room/messages" -> sent[id!!] = body!!.field("text")
                    "conversations/room/snapshot" -> {
                        put("resumeCursor", key)
                        putJsonArray("messages") {
                            addJsonObject { put("conversationId", "room"); put("text", key); put("authorId", "bot") }
                        }
                    }
                    else -> error(path)
                }
            }
        }
    }

    @Test fun switchRestartRetryAndRevocation() {
        val a = MockHub("a")
        val b = MockHub("b")
        val first = a.connect()
        first.pair("ticket")
        first.sync("room")
        first.enqueue("room", "only A")
        a.offline = true
        assertThrows(IOException::class.java) { first.sync() }
        val pending = first.state.queue.single().id
        val second = b.connect()
        second.pair("ticket")
        second.sync("room")
        second.enqueue("room", "only B")
        second.sync()
        assertTrue(a.sent.isEmpty())
        assertEquals(listOf("only B"), b.sent.values.toList())
        assertNull(a.connect("bob").state.grant)
        assertEquals("b::alice", second.state.history.getValue("room").field("resumeCursor"))
        a.offline = false
        val restored = a.connect()
        a.minimum = "1.0.0"
        restored.sync()
        assertTrue(restored.state.blocked)
        assertEquals(first.state.queue, restored.state.queue)
        a.minimum = "0.27.0"
        restored.sync()
        restored.sync()
        assertEquals(mapOf(pending to "only A"), a.sent)
        restored.enqueue("room", "cancel")
        a.revoked = true
        assertThrows(Revoked::class.java) { restored.sync() }
        assertEquals(HubState(restored.state.profile), a.connect().state)
        assertNotNull(b.connect().state.grant)
    }

    @Test fun singleFlightAndSameDeviceGrace() {
        val hub = MockHub("a")
        val client = hub.connect()
        client.pair("ticket")
        now += 900001
        hub.timeout = true
        val pool = Executors.newFixedThreadPool(3)
        try {
            (1..3).map { pool.submit { client.sync() } }.forEach { it.get() }
        } finally { pool.shutdownNow() }
        assertEquals(2, hub.refreshes)
    }

    @Test fun concurrent401RefreshAndGraceDeadline() {
        val hub = MockHub("a")
        val client = hub.connect()
        client.pair("ticket")
        hub.rejectOnce = true
        val pool = Executors.newFixedThreadPool(3)
        try {
            (1..3).map { pool.submit { client.sync() } }.forEach { it.get() }
        } finally { pool.shutdownNow() }
        assertEquals(1, hub.refreshes)
        client.enqueue("room", "pending")
        hub.rejectOnce = true
        hub.timeout = true
        hub.timeoutMs = 15001
        assertThrows(SocketTimeoutException::class.java) { client.sync() }
        assertEquals(2, hub.refreshes)
        assertEquals("pending", client.state.queue.single().text)
        assertNotNull(client.state.grant)
    }

    @Test fun transportRetriesUseFreshNonceAndStableIdWithoutUrlCredentials() {
        val requests = mutableListOf<okhttp3.Request>()
        val client = secureClient().addInterceptor { chain ->
            val request = chain.request()
            requests.add(request)
            val denied = requests.size == 2
            okhttp3.Response.Builder().request(request).protocol(okhttp3.Protocol.HTTP_1_1)
                .code(if (denied) 401 else 200).message("mock")
                .body((if (denied) """{"code":"device_revoked"}""" else """{"ok":true}""").toResponseBody())
                .build()
        }.build()
        val port = HttpsHub(client)
        val profile = HubProfile("a", "user", "A", "https://hub.example")
        fun send() = port.request(profile, "conversations/r/messages", "synthetic",
            buildJsonObject { put("text", "sample") }, "same")
        send()
        assertThrows(Revoked::class.java) { send() }
        assertEquals(2, requests.map { it.header("X-Hub-Nonce") }.distinct().size)
        requests.forEach {
            assertEquals("https://hub.example/api/hub/v1/conversations/r/messages", it.url.toString())
            assertEquals("Bearer synthetic", it.header("Authorization"))
            assertEquals("same", it.header("Idempotency-Key"))
        }
    }

    @Test fun transportPolicy() {
        assertEquals(listOf(TlsVersion.TLS_1_3), tls13.tlsVersions)
        assertFalse(safeUrl("https://a.example/?%74oken=x".toHttpUrl()))
        assertFalse(safeUrl("https://a.example/?%74icket=x".toHttpUrl()))
        assertFalse(safeUrl("http://a.example".toHttpUrl()))
        assertEquals("https", bridgeScheme("hub.example"))
        assertThrows(IllegalArgumentException::class.java) { bridgeScheme("ok@elsewhere") }
        assertFalse(privateLan("192.168.1.1.example"))
        assertTrue(privateLan("192.168.1.1"))
    }

    @Test fun migrationRemovesBothLegacyFiles() {
        val files = List(2) { kotlin.io.path.createTempFile().toFile().apply { writeText("synthetic") } }
        SecureVault.cleanLegacy(*files.toTypedArray())
        assertTrue(files.none { it.exists() })
    }

    @Test fun vaultTagFailureEscapesToRecoveryWithoutFallback() {
        val files = List(2) { kotlin.io.path.createTempFile().toFile().apply { writeText("synthetic") } }
        assertThrows(javax.crypto.AEADBadTagException::class.java) {
            SecureVault.migrate(files[0], files[1]) { throw javax.crypto.AEADBadTagException() }
        }
        assertTrue(files.none { it.exists() })
    }

    @Test fun mismatchedBotNeverGetsAnotherAccountsHermesCredential() {
        val credential = DirectHermesCredential(accountId = "a", botId = "same", baseUrl = "https://a.example")
        val state = com.qybaihe.botark.viewmodel.BotArkUiState(directHermesCredentials = listOf(credential))
        val bot = SyncedBot("same", PlatformId.HERMES, "Daily", activeAccountId = "a")
        assertEquals(credential, state.directCredential(bot))
        assertNull(state.directCredential(bot.copy(activeAccountId = "b")))
        assertNull(state.directCredential(bot.copy(id = "other")))
    }

    @Test fun releaseRejectsDebugChangedSignerDigestAndPackage() {
        val pin = "a".repeat(64)
        val apk = Artifact("https://example.org", 100, "com.qybaihe.botark", 30, "CN=Release", pin, pin)
        fun checkArtifact(value: Artifact, subject: String = "CN=Release", signer: String = pin) =
            value.verify(apk.applicationId, 30, pin, pin, signer, subject, false)
        checkArtifact(apk)
        assertThrows(IllegalArgumentException::class.java) { checkArtifact(apk, "CN=Android Debug") }
        assertThrows(IllegalArgumentException::class.java) { checkArtifact(apk, signer = "b".repeat(64)) }
        assertThrows(IllegalArgumentException::class.java) { checkArtifact(apk.copy(sha256 = "bad")) }
        assertThrows(IllegalArgumentException::class.java) { checkArtifact(apk.copy(applicationId = "other")) }
        assertThrows(IllegalArgumentException::class.java) { checkArtifact(apk.copy(debuggable = true)) }
    }

    @Test fun providerSpecificRoutesAndUnknownCard() {
        assertTrue(PlatformId.META_MUSE.supportsQuickNewSession)
        assertFalse(PlatformId.DOT.supportsQuickNewSession)
        assertFalse(PlatformId.ORCA.supportsCollabRooms)
        assertEquals(6, PlatformId.pickerOrder.count { officialPage(it, true) != null })
        assertNull(officialPage(PlatformId.GROK, false))
        assertNull(officialPage(PlatformId.HERMES, true))
        val data = """{"id":"m","botId":"b","role":"bot","richMessage":{"version":99},"interactiveAction":{"type":"future"}}"""
        val message = Json.decodeFromString<SyncedMessage>(data)
        assertEquals("future", message.interactiveAction!!.jsonObject.field("type"))
        assertEquals("99", message.richMessage!!.jsonObject.field("version"))
        assertEquals("", message.text)
    }
}
