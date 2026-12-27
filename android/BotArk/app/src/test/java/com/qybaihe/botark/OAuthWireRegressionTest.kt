package com.qybaihe.botark

import com.qybaihe.botark.service.*
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.Assert.*
import org.junit.Test
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Real-transport (`HttpsHub`) + real wall-clock (`System::currentTimeMillis`, never frozen)
 * synthetic IdP wire regression suite for Android OAuth & single-domain revocation.
 *
 * Execution modes (explicitly separated in evidence):
 * - Default (`BOTARK_RUST_HUB_BIN` unset): runs against an in-process Rust-contract loopback
 *   HTTP/WS Hub stub + in-process synthetic GitHub IdP (including deliberate >= 80ms exchange
 *   latency to guard against pre-request `serverNowMs` sampling regressions).
 * - Real Rust Hub (`BOTARK_RUST_HUB_BIN=/path/to/botark-hub`, reserved for Stage 2 remote CI):
 *   launches isolated real `botark-hub` binaries backed by the same in-process synthetic GitHub
 *   IdP and executes the identical 4 wire assertions end-to-end.
 */
class OAuthWireRegressionTest {
    private val rustHubBin: File? = System.getenv("BOTARK_RUST_HUB_BIN")
        ?.trim()
        ?.takeIf { it.isNotEmpty() }
        ?.let { File(it) }
        ?.also {
            require(it.isFile && it.canExecute()) {
                "BOTARK_RUST_HUB_BIN is set to '${it.absolutePath}' but is not an executable file"
            }
        }

    private val modeLabel: String get() = if (rustHubBin != null) "rust_hub_bin" else "loopback_stub"

    private data class RecordedRequest(
        val method: String,
        val path: String,
        val timestampHeader: String?,
        val nonceHeader: String?
    )

    private class MemoryPendingOAuthStore(private val now: () -> Long = System::currentTimeMillis) :
        PendingOAuthStore {
        private var raw: String? = null

        @Synchronized
        override fun save(state: PendingOAuthState) {
            raw = Json.encodeToString(state)
        }

        @Synchronized
        override fun load(): PendingOAuthState? {
            val current = raw ?: return null
            val parsed = runCatching { Json.decodeFromString<PendingOAuthState>(current) }.getOrNull()
            if (parsed == null || parsed.isExpired(now())) {
                raw = null
                return null
            }
            return parsed
        }

        @Synchronized
        override fun consume(): PendingOAuthState? {
            val current = raw ?: return null
            raw = null
            val parsed = runCatching { Json.decodeFromString<PendingOAuthState>(current) }.getOrNull()
            return parsed?.takeUnless { it.isExpired(now()) }
        }

        @Synchronized
        override fun clear() {
            raw = null
        }

        @Synchronized
        override fun consumeIfMatches(expectedAppState: String, nowMs: Long): PendingOAuthConsumeResult {
            val current = raw ?: return PendingOAuthConsumeResult.MissingOrExpired
            val parsed = runCatching { Json.decodeFromString<PendingOAuthState>(current) }.getOrNull()
            if (parsed == null || parsed.isExpired(nowMs)) {
                raw = null
                return PendingOAuthConsumeResult.MissingOrExpired
            }
            if (expectedAppState.isBlank() || !HubOAuthPkce.constantTimeEquals(parsed.appState, expectedAppState)) {
                return PendingOAuthConsumeResult.StateMismatch
            }
            raw = null
            return PendingOAuthConsumeResult.Matched(parsed)
        }
    }

    private fun observedHttpsHub(recorded: MutableList<RecordedRequest>): HttpsHub {
        val client = secureClient(loopback = true)
            .retryOnConnectionFailure(false)
            .addInterceptor { chain ->
                val req = chain.request()
                recorded.add(
                    RecordedRequest(
                        method = req.method,
                        path = req.url.encodedPath,
                        timestampHeader = req.header("X-Hub-Timestamp"),
                        nonceHeader = req.header("X-Hub-Nonce")
                    )
                )
                chain.proceed(req)
            }
            .build()
        return HttpsHub(client)
    }

    private fun browserClient(): OkHttpClient =
        OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .build()

    /**
     * Simulates Chrome Custom Tabs driving the 3-hop OAuth redirect dance:
     * 1. GET Hub `/api/hub/v1/auth/oauth/github/start?...` -> 302 IdP `/authorize` + flow cookie
     * 2. GET synthetic IdP `/authorize?...` -> 302 Hub `/api/hub/v1/auth/oauth/github/callback?code=...&state=...`
     * 3. GET Hub `/api/hub/v1/auth/oauth/github/callback` (with flow cookie) -> 302 `botark://auth/callback?exchange_code=...&app_state=...`
     */
    private fun driveSyntheticCustomTabsToCallback(startUrl: String): String {
        val http = browserClient()
        val startResp = http.newCall(Request.Builder().url(startUrl).get().build()).execute()
        val idpAuthorizeUrl: String
        val flowCookiePair: String
        startResp.use { resp ->
            assertEquals("[$modeLabel] /start must redirect to synthetic IdP", 302, resp.code)
            idpAuthorizeUrl = requireNotNull(resp.header("Location")) { "Missing Location from /start" }
            val setCookie = requireNotNull(resp.headers("Set-Cookie").firstOrNull()) {
                "Missing browser-binding Set-Cookie from /start"
            }
            flowCookiePair = setCookie.substringBefore(';').trim()
            assertTrue("Flow cookie must be botark_oauth_flow", flowCookiePair.contains("botark_oauth_flow="))
        }

        val idpResp = http.newCall(Request.Builder().url(idpAuthorizeUrl).get().build()).execute()
        val hubCallbackUrl: String
        idpResp.use { resp ->
            assertEquals("[$modeLabel] synthetic IdP /authorize must redirect back to Hub", 302, resp.code)
            hubCallbackUrl = requireNotNull(resp.header("Location")) { "Missing Location from synthetic IdP" }
        }

        val cbResp = http.newCall(
            Request.Builder()
                .url(hubCallbackUrl)
                .header("Cookie", flowCookiePair)
                .get()
                .build()
        ).execute()
        cbResp.use { resp ->
            assertEquals("[$modeLabel] Hub callback must redirect to botark://auth/callback", 302, resp.code)
            val appCallback = requireNotNull(resp.header("Location")) { "Missing app redirect Location" }
            assertTrue("Expected botark://auth/callback redirect, got $appCallback", appCallback.startsWith("$OAUTH_CALLBACK_URI?"))
            return appCallback
        }
    }

    @Test
    fun oauthDefaultDisabledFailsClosedOverRealWire() {
        createHarness().use { harness ->
            val recorded = CopyOnWriteArrayList<RecordedRequest>()
            val hubPort = observedHttpsHub(recorded)

            val discovery = HubAuthCoordinator.discover(
                rawEndpointUrl = harness.disabledHubUrl,
                version = "0.27.1",
                port = hubPort,
                now = System::currentTimeMillis,
                allowLoopback = true
            )
            assertTrue(discovery.compatible)
            assertTrue(discovery.methods.oauthProviders.isEmpty())
            assertTrue(discovery.methods.enabledOAuthProviders.isEmpty())

            val store = MemoryPendingOAuthStore(System::currentTimeMillis)
            val beginErr = assertThrows(HubAuthRejected::class.java) {
                HubAuthCoordinator.beginOAuth(
                    discovery = discovery,
                    provider = OAuthProvider.GITHUB,
                    store = store,
                    now = System::currentTimeMillis,
                    allowLoopback = true
                )
            }
            assertEquals(404, beginErr.status)
            assertEquals(HubAuthErrorCode.OAUTH_DISABLED, beginErr.authCode)
            assertNull(store.load())

            val probe = HubProfile("_probe", "_probe", "Probe", discovery.endpointUrl)
            val exchangeErr = assertThrows(HubAuthRejected::class.java) {
                hubPort.requestAt(
                    profile = probe,
                    path = "auth/oauth/exchange",
                    bearer = null,
                    body = buildJsonObject {
                        put("exchangeCode", "exch_disabled")
                        put("appCodeVerifier", HubOAuthPkce.generateRandomToken(32))
                        put("provider", "github")
                        put("deviceName", "BotArk Android")
                        put("platform", "android")
                    },
                    id = null,
                    timestamp = System.currentTimeMillis()
                )
            }
            assertEquals(404, exchangeErr.status)
            assertEquals(HubAuthErrorCode.OAUTH_DISABLED, exchangeErr.authCode)
            println("OAuthWireRegression[$modeLabel]: /auth/methods default disabled fail-closed 404 OAUTH_DISABLED verified")
        }
    }

    @Test
    fun syntheticIdpPkceS256WireLoopWithRealClockAndServerLatency() {
        createHarness().use { harness ->
            val recorded = CopyOnWriteArrayList<RecordedRequest>()
            val hubPort = observedHttpsHub(recorded)
            val inviteToken = harness.issueOAuthInvite("oauth-wire-1@example.test")

            val discovery = HubAuthCoordinator.discover(
                rawEndpointUrl = harness.oauthHubUrl,
                version = "0.27.1",
                port = hubPort,
                now = System::currentTimeMillis,
                allowLoopback = true
            )
            assertTrue(discovery.compatible)
            assertTrue(OAuthProvider.GITHUB in discovery.methods.enabledOAuthProviders)

            val store = MemoryPendingOAuthStore(System::currentTimeMillis)
            val startUrl = HubAuthCoordinator.beginOAuth(
                discovery = discovery,
                provider = OAuthProvider.GITHUB,
                store = store,
                inviteToken = inviteToken,
                attachments = true,
                now = System::currentTimeMillis,
                allowLoopback = true
            )

            // Verify every query parameter sent to /api/hub/v1/auth/oauth/github/start
            val pending = requireNotNull(store.load())
            val parsedStart = startUrl.toHttpUrl()
            assertEquals("/api/hub/v1/auth/oauth/github/start", parsedStart.encodedPath)
            assertEquals("android", parsedStart.queryParameter("clientKind"))
            assertEquals(OAUTH_CALLBACK_URI, parsedStart.queryParameter("redirectUri"))
            assertEquals(pending.appState, parsedStart.queryParameter("appState"))
            assertEquals(HubOAuthPkce.s256Challenge(pending.appCodeVerifier), parsedStart.queryParameter("appCodeChallenge"))
            assertEquals("S256", parsedStart.queryParameter("appCodeChallengeMethod"))
            assertEquals(inviteToken, parsedStart.queryParameter("invite"))

            val callbackUri = driveSyntheticCustomTabsToCallback(startUrl)
            val saved = mutableMapOf<String, HubState>()

            val exchangeStartMs = System.currentTimeMillis()
            val client = HubAuthCoordinator.completeOAuthCallback(
                rawUri = callbackUri,
                store = store,
                version = "0.27.1",
                port = hubPort,
                now = System::currentTimeMillis,
                allowLoopback = true
            ) { profile, state ->
                saved[profile.key] = state
                HubClient(state, hubPort, "0.27.1", System::currentTimeMillis) { saved[profile.key] = it }
            }
            val exchangeElapsedMs = System.currentTimeMillis() - exchangeStartMs

            assertNotNull("Real-clock PKCE exchange must issue validated grant", client.state.grant)
            assertNull("Pending OAuth state must be consumed after exchange", store.load())
            if (rustHubBin == null) {
                assertTrue("Loopback stub must exercise >50ms exchange delay (got ${exchangeElapsedMs}ms)", exchangeElapsedMs >= 50L)
            }

            // Verify actual wire replay headers sent on POST /api/hub/v1/auth/oauth/exchange
            val exchangeReq = recorded.last { it.path == "/api/hub/v1/auth/oauth/exchange" }
            assertEquals("POST", exchangeReq.method)
            val tsHeader = requireNotNull(exchangeReq.timestampHeader) { "Missing X-Hub-Timestamp header" }.toLong()
            val nonceHeader = requireNotNull(exchangeReq.nonceHeader) { "Missing X-Hub-Nonce header" }
            assertTrue("X-Hub-Timestamp must be close to real clock", kotlin.math.abs(System.currentTimeMillis() - tsHeader) < 15_000L)
            assertTrue("X-Hub-Nonce must match Hub nonce contract", nonceHeader.matches(Regex("[A-Za-z0-9_.:-]{8,128}")))

            // Authenticated follow-up request over real HttpsHub succeeds
            val me = client.fetchMe()
            assertNotNull(me)
            assertEquals("oauth-wire-1@example.test", me?.email)
            println("OAuthWireRegression[$modeLabel]: PKCE S256 real-clock wire exchange verified (elapsed=${exchangeElapsedMs}ms)")
        }
    }

    @Test
    fun wrongAppStateAndUnsafeTokenUrlBlockedWithoutCorruptingPending() {
        createHarness().use { harness ->
            val recorded = CopyOnWriteArrayList<RecordedRequest>()
            val hubPort = observedHttpsHub(recorded)
            val inviteToken = harness.issueOAuthInvite("oauth-wire-2@example.test")

            val discovery = HubAuthCoordinator.discover(
                rawEndpointUrl = harness.oauthHubUrl,
                version = "0.27.1",
                port = hubPort,
                now = System::currentTimeMillis,
                allowLoopback = true
            )
            val store = MemoryPendingOAuthStore(System::currentTimeMillis)
            val startUrl = HubAuthCoordinator.beginOAuth(
                discovery = discovery,
                provider = OAuthProvider.GITHUB,
                store = store,
                inviteToken = inviteToken,
                now = System::currentTimeMillis,
                allowLoopback = true
            )
            val validState = store.load()!!.appState
            val realCallbackUri = driveSyntheticCustomTabsToCallback(startUrl)

            // 1. Forged wrong app_state is blocked and preserves pending state
            val wrongErr = assertThrows(HubAuthRejected::class.java) {
                HubAuthCoordinator.completeOAuthCallback(
                    rawUri = "botark://auth/callback?exchange_code=forged_code&app_state=wrong_state_value",
                    store = store,
                    version = "0.27.1",
                    port = hubPort,
                    now = System::currentTimeMillis,
                    allowLoopback = true
                ) { _, s -> HubClient(s, hubPort, "0.27.1", System::currentTimeMillis) {} }
            }
            assertEquals(HubAuthErrorCode.OAUTH_STATE_INVALID, wrongErr.authCode)
            assertEquals(validState, store.load()?.appState)
            assertTrue(recorded.none { it.path == "/api/hub/v1/auth/oauth/exchange" })

            // 2. Forged unsafe token URL with wrong state is blocked and preserves pending state
            val forgedUnsafeErr = assertThrows(HubAuthRejected::class.java) {
                HubAuthCoordinator.completeOAuthCallback(
                    rawUri = "botark://auth/callback?access_token=evil_tok&app_state=wrong_state_value",
                    store = store,
                    version = "0.27.1",
                    port = hubPort,
                    now = System::currentTimeMillis,
                    allowLoopback = true
                ) { _, s -> HubClient(s, hubPort, "0.27.1", System::currentTimeMillis) {} }
            }
            assertEquals(HubAuthErrorCode.OAUTH_UNSAFE_CALLBACK, forgedUnsafeErr.authCode)
            assertEquals(validState, store.load()?.appState)
            assertTrue(recorded.none { it.path == "/api/hub/v1/auth/oauth/exchange" })

            // 3. Legitimate callback still completes cleanly after forged attempts
            val client = HubAuthCoordinator.completeOAuthCallback(
                rawUri = realCallbackUri,
                store = store,
                version = "0.27.1",
                port = hubPort,
                now = System::currentTimeMillis,
                allowLoopback = true
            ) { _, s -> HubClient(s, hubPort, "0.27.1", System::currentTimeMillis) {} }
            assertNotNull(client.state.grant)
            assertNull(store.load())

            // 4. Unsafe callback URL carrying a matching state is blocked and consumes that compromised pending flow
            val store2 = MemoryPendingOAuthStore(System::currentTimeMillis)
            HubAuthCoordinator.beginOAuth(
                discovery = discovery,
                provider = OAuthProvider.GITHUB,
                store = store2,
                now = System::currentTimeMillis,
                allowLoopback = true
            )
            val state2 = store2.load()!!.appState
            val matchedUnsafeErr = assertThrows(HubAuthRejected::class.java) {
                HubAuthCoordinator.completeOAuthCallback(
                    rawUri = "botark://auth/callback?refresh_token=leaked_ref&app_state=${
                        URLEncoder.encode(state2, "UTF-8")
                    }",
                    store = store2,
                    version = "0.27.1",
                    port = hubPort,
                    now = System::currentTimeMillis,
                    allowLoopback = true
                ) { _, s -> HubClient(s, hubPort, "0.27.1", System::currentTimeMillis) {} }
            }
            assertEquals(HubAuthErrorCode.OAUTH_UNSAFE_CALLBACK, matchedUnsafeErr.authCode)
            assertNull(store2.load())
            println("OAuthWireRegression[$modeLabel]: wrong app_state preservation & unsafe token URL blocking verified")
        }
    }

    @Test
    fun userDisabledHttpAndWs4401WipeOnlyTargetDomainPreservingOtherHubAndPair() {
        createHarness().use { harness ->
            val recorded = CopyOnWriteArrayList<RecordedRequest>()
            val hubPort = observedHttpsHub(recorded)
            val saved = mutableMapOf<String, HubState>()

            // Domain A: authenticated via synthetic IdP OAuth
            val inviteToken = harness.issueOAuthInvite("oauth-wire-disable@example.test")
            val discoveryA = HubAuthCoordinator.discover(
                rawEndpointUrl = harness.oauthHubUrl,
                version = "0.27.1",
                port = hubPort,
                now = System::currentTimeMillis,
                allowLoopback = true
            )
            val storeA = MemoryPendingOAuthStore(System::currentTimeMillis)
            val startUrlA = HubAuthCoordinator.beginOAuth(
                discovery = discoveryA,
                provider = OAuthProvider.GITHUB,
                store = storeA,
                inviteToken = inviteToken,
                now = System::currentTimeMillis,
                allowLoopback = true
            )
            val callbackUriA = driveSyntheticCustomTabsToCallback(startUrlA)
            val clientA = HubAuthCoordinator.completeOAuthCallback(
                rawUri = callbackUriA,
                store = storeA,
                version = "0.27.1",
                port = hubPort,
                now = System::currentTimeMillis,
                allowLoopback = true
            ) { profile, state ->
                saved[profile.key] = state
                HubClient(state, hubPort, "0.27.1", System::currentTimeMillis) { saved[profile.key] = it }
            }
            val disabledUserId = requireNotNull(clientA.state.user?.userId)
            val clientAHttpProbe = HubClient(clientA.state, hubPort, "0.27.1", System::currentTimeMillis) {}

            // Create a room and queue an offline message on Domain A
            createRoom(hubPort, clientA, "room_a")
            clientA.refreshPreviews()
            clientA.enqueue("room_a", "pending on A")

            // Domain B: independent Hub authenticated via legacy botark://pair flow
            val pairInfo = harness.issueSecondHubPairing()
            val profileB = HubProfile(pairInfo.hubId, pairInfo.accountId, "Paired Hub B", harness.pairHubUrl)
            val clientB = HubClient(HubState(profileB), hubPort, "0.27.1", System::currentTimeMillis) {
                saved[profileB.key] = it
            }
            clientB.pair(pairInfo.pairingToken)
            createRoom(hubPort, clientB, "room_b")
            clientB.refreshPreviews()
            clientB.enqueue("room_b", "pending on B")
            val grantB = requireNotNull(clientB.state.grant)

            // Subscribe Domain A to live WebSocket + parallel wire observer for WS close code 4401
            val signals = LinkedBlockingQueue<StreamSignal>()
            val observerTicket = hubPort.requestAt(
                profile = clientA.state.profile,
                path = "ws/tickets",
                bearer = clientA.state.grant!!.token,
                body = buildJsonObject { put("ttlMs", 15000) },
                id = UUID.randomUUID().toString(),
                timestamp = System.currentTimeMillis()
            ).field("ticket")
            val observerCodes = LinkedBlockingQueue<Int>()
            val observerFailure = java.util.concurrent.atomic.AtomicReference<Throwable?>(null)
            val observerWs = hubPort.http.newWebSocket(
                Request.Builder()
                    .url(clientA.state.profile.endpointUrl.trimEnd('/') + "/api/hub/v1/ws")
                    .header("X-Hub-Ws-Ticket", observerTicket)
                    .build(),
                object : okhttp3.WebSocketListener() {
                    override fun onMessage(webSocket: okhttp3.WebSocket, text: String) {
                        if (Json.parseToJsonElement(text).jsonObject.string("type") == "ws.ready") {
                            observerCodes.offer(0)
                        }
                    }

                    override fun onClosing(webSocket: okhttp3.WebSocket, code: Int, reason: String) {
                        observerCodes.offer(code)
                        webSocket.close(code, reason)
                    }

                    override fun onFailure(webSocket: okhttp3.WebSocket, t: Throwable, response: okhttp3.Response?) {
                        observerFailure.compareAndSet(null, t)
                        observerCodes.offer(-1)
                    }
                }
            )
            try {
                val readyCode = observerCodes.poll(10, TimeUnit.SECONDS)
                assertEquals("Observer WS failed before ws.ready: ${observerFailure.get()}", 0, readyCode)
                clientA.listen(null, signals::offer).use {
                    awaitSignal(signals, StreamSignal.PONG)

                    // Admin disables Domain A's user -> triggers WS 4401 / session.revoked + HTTP USER_DISABLED
                    harness.disableOAuthUser(disabledUserId)

                    awaitSignal(signals, StreamSignal.USER_DISABLED)
                }
                assertEquals("Wire WS close code must be 4401", 4401, observerCodes.poll(10, TimeUnit.SECONDS))
            } finally {
                observerWs.cancel()
            }

            // Domain A wiped locally on WS revocation
            assertNull("Domain A grant must be wiped after USER_DISABLED WS 4401", clientA.state.grant)
            assertTrue("Domain A queue must be wiped", clientA.state.queue.isEmpty())
            assertEquals(RevocationReason.USER_DISABLED, clientA.lastRevokedReason)
            assertEquals(HubState(clientA.state.profile), saved[clientA.state.profile.key])

            // Domain A HTTP path also fails closed with Revoked(USER_DISABLED)
            val httpRevoked = assertThrows(Revoked::class.java) {
                clientAHttpProbe.fetchMe()
            }
            assertEquals(RevocationReason.USER_DISABLED, httpRevoked.reason)
            assertNull(clientAHttpProbe.state.grant)

            // Domain B (other Hub + botark://pair credentials) remains 100% intact and functional
            assertEquals(grantB, clientB.state.grant)
            assertEquals(grantB, saved[profileB.key]?.grant)
            assertEquals(1, clientB.state.queue.size)
            assertEquals("pending on B", clientB.state.queue.single().text)
            clientB.refreshPreviews()
            assertEquals(grantB, clientB.state.grant)
            println("OAuthWireRegression[$modeLabel]: USER_DISABLED HTTP + WS 4401 single-domain wipe verified; other Hub & pair preserved")
        }
    }

    private fun createRoom(port: HttpsHub, client: HubClient, roomId: String) {
        port.requestAt(
            profile = client.state.profile,
            path = "conversations",
            bearer = client.state.grant!!.token,
            body = buildJsonObject {
                put("conversationId", roomId)
                put("kind", "group")
                put("title", "Wire Test $roomId")
                putJsonArray("participants") {
                    addJsonObject {
                        put("participantId", "tester")
                        put("kind", "human")
                        put("role", "owner")
                        put("displayName", "Tester")
                    }
                }
            },
            id = UUID.randomUUID().toString(),
            timestamp = System.currentTimeMillis()
        )
    }

    private fun awaitSignal(queue: LinkedBlockingQueue<StreamSignal>, expected: StreamSignal) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (true) {
            val remainingMs = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime())
            if (remainingMs <= 0) fail("Timed out waiting for $expected")
            val next = queue.poll(remainingMs, TimeUnit.MILLISECONDS) ?: fail("Timed out waiting for $expected")
            if (next == expected) return
            if (expected == StreamSignal.USER_DISABLED && next == StreamSignal.DISCONNECTED) {
                fail("Received DISCONNECTED instead of USER_DISABLED")
            }
        }
    }

    private data class PairSetup(val hubId: String, val accountId: String, val pairingToken: String)

    private interface WireHarness : Closeable {
        val disabledHubUrl: String
        val oauthHubUrl: String
        val pairHubUrl: String
        fun issueOAuthInvite(targetEmail: String): String
        fun disableOAuthUser(userId: String)
        fun issueSecondHubPairing(): PairSetup
    }

    private fun createHarness(): WireHarness {
        val bin = rustHubBin
        return if (bin != null) RealRustHubHarness(bin) else LoopbackStubHarness()
    }

    // -------------------------------------------------------------------------
    // Shared in-process synthetic GitHub IdP (loopback-only, zero external calls)
    // -------------------------------------------------------------------------

    private class SyntheticGitHubIdp : Closeable {
        private val serverSocket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        private val executor = Executors.newCachedThreadPool()
        private val running = AtomicBoolean(true)
        private val nextSubject = AtomicInteger(9001)
        private val issuedCodes = mutableMapOf<String, Pair<Int, String>>()
        private val issuedTokens = mutableMapOf<String, Pair<Int, String>>()
        @Volatile var activeEmail: String = "oauth-wire@example.test"

        val baseUrl: String get() = "http://127.0.0.1:${serverSocket.localPort}"

        init {
            executor.submit {
                while (running.get()) {
                    val sock = try {
                        serverSocket.accept()
                    } catch (_: Exception) {
                        break
                    }
                    executor.submit { handleSocket(sock) }
                }
            }
        }

        private fun handleSocket(socket: Socket) {
            try {
                val input = BufferedInputStream(socket.getInputStream())
                val out = BufferedOutputStream(socket.getOutputStream())
                val requestLine = readLineCrlf(input) ?: return
                val parts = requestLine.split(' ')
                if (parts.size < 2) return
                val rawTarget = parts[1]
                val headers = linkedMapOf<String, String>()
                while (true) {
                    val line = readLineCrlf(input) ?: break
                    if (line.isEmpty()) break
                    val idx = line.indexOf(':')
                    if (idx > 0) {
                        headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
                    }
                }
                val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
                val bodyText = if (contentLength > 0) readExact(input, contentLength).toString(Charsets.UTF_8) else ""
                val path = rawTarget.substringBefore('?')
                val query = parseQuery(rawTarget.substringAfter('?', ""))

                when (path) {
                    "/authorize" -> {
                        val redirectUri = query["redirect_uri"].orEmpty()
                        val state = query["state"].orEmpty()
                        val code = "ghcode_${UUID.randomUUID()}"
                        val subjectId = nextSubject.getAndIncrement()
                        synchronized(issuedCodes) {
                            issuedCodes[code] = subjectId to activeEmail
                        }
                        val sep = if ('?' in redirectUri) '&' else '?'
                        val location = "$redirectUri${sep}code=${urlEncode(code)}&state=${urlEncode(state)}"
                        sendHttpResponse(out, 302, "Found", mapOf("Location" to location), ByteArray(0))
                    }
                    "/token" -> {
                        val form = parseQuery(bodyText)
                        val code = form["code"].orEmpty()
                        val identity = synchronized(issuedCodes) { issuedCodes.remove(code) }
                        if (identity == null) {
                            sendHttpJson(out, 400, """{"error":"invalid_grant"}""")
                        } else {
                            val token = "ghacc_${UUID.randomUUID()}"
                            synchronized(issuedTokens) {
                                issuedTokens[token] = identity
                            }
                            sendHttpJson(
                                out,
                                200,
                                """{"access_token":"$token","token_type":"bearer","scope":"read:user user:email"}"""
                            )
                        }
                    }
                    "/user/emails" -> {
                        val token = headers["authorization"]?.removePrefix("Bearer ")?.trim().orEmpty()
                        val identity = synchronized(issuedTokens) { issuedTokens[token] }
                        if (identity == null) {
                            sendHttpJson(out, 401, """{"message":"Bad credentials"}""")
                        } else {
                            sendHttpJson(
                                out,
                                200,
                                """[{"email":"${identity.second}","primary":true,"verified":true}]"""
                            )
                        }
                    }
                    "/user" -> {
                        val token = headers["authorization"]?.removePrefix("Bearer ")?.trim().orEmpty()
                        val identity = synchronized(issuedTokens) { issuedTokens[token] }
                        if (identity == null) {
                            sendHttpJson(out, 401, """{"message":"Bad credentials"}""")
                        } else {
                            sendHttpJson(
                                out,
                                200,
                                """{"id":${identity.first},"login":"synth_${identity.first}","name":"Synthetic OAuth User"}"""
                            )
                        }
                    }
                    else -> sendHttpJson(out, 404, """{"message":"Not found"}""")
                }
                out.flush()
            } catch (_: Exception) {
                // Socket closed during teardown
            } finally {
                runCatching { socket.close() }
            }
        }

        override fun close() {
            running.set(false)
            runCatching { serverSocket.close() }
            executor.shutdownNow()
        }
    }

    // -------------------------------------------------------------------------
    // Mode 1 (Default): In-process Rust-contract loopback HTTP + WS Hub stub
    // -------------------------------------------------------------------------

    private class LoopbackStubHarness : WireHarness {
        private val idp = SyntheticGitHubIdp()
        private val disabledHub = StubHubServer(hubId = "hub-disabled-stub", oauthEnabled = false, idp = null)
        private val oauthHub = StubHubServer(hubId = "hub-oauth-stub", oauthEnabled = true, idp = idp, exchangeDelayMs = 85L)
        private val pairHub = StubHubServer(hubId = "hub-pair-stub", oauthEnabled = false, idp = null)

        override val disabledHubUrl: String get() = disabledHub.baseUrl
        override val oauthHubUrl: String get() = oauthHub.baseUrl
        override val pairHubUrl: String get() = pairHub.baseUrl

        override fun issueOAuthInvite(targetEmail: String): String {
            idp.activeEmail = targetEmail
            return oauthHub.createInvite(targetEmail)
        }

        override fun disableOAuthUser(userId: String) {
            oauthHub.disableUser(userId)
        }

        override fun issueSecondHubPairing(): PairSetup = pairHub.createPairChallenge("acct_pair_b")

        override fun close() {
            disabledHub.close()
            oauthHub.close()
            pairHub.close()
            idp.close()
        }
    }

    private class StubHubServer(
        private val hubId: String,
        private val oauthEnabled: Boolean,
        private val idp: SyntheticGitHubIdp?,
        private val exchangeDelayMs: Long = 0L
    ) : Closeable {
        private data class Flow(
            val flowCookie: String,
            val hubState: String,
            val appState: String,
            val appCodeChallenge: String,
            val redirectUri: String,
            val inviteToken: String
        )

        private data class ExchangeEntry(
            val email: String,
            val displayName: String,
            val appCodeChallenge: String
        )

        private data class DeviceSession(
            val userId: String,
            val accountId: String,
            val email: String,
            val deviceId: String,
            val accessToken: String,
            val refreshToken: String
        )

        private data class WsConn(
            val userId: String,
            val socket: Socket,
            val out: BufferedOutputStream
        )

        private val serverSocket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        private val executor = Executors.newCachedThreadPool()
        private val running = AtomicBoolean(true)
        private val invites = mutableMapOf<String, String>()
        private val flows = mutableMapOf<String, Flow>()
        private val exchangeCodes = mutableMapOf<String, ExchangeEntry>()
        private val sessionsByToken = mutableMapOf<String, DeviceSession>()
        private val disabledUsers = mutableSetOf<String>()
        private val wsTickets = mutableMapOf<String, DeviceSession>()
        private val pairTokens = mutableMapOf<String, String>()
        private val roomsByAccount = mutableMapOf<String, MutableList<Pair<String, String>>>()
        private val openSockets = CopyOnWriteArrayList<WsConn>()
        private val seenNonces = mutableSetOf<String>()

        val baseUrl: String get() = "http://127.0.0.1:${serverSocket.localPort}"

        init {
            executor.submit {
                while (running.get()) {
                    val sock = try {
                        serverSocket.accept()
                    } catch (_: Exception) {
                        break
                    }
                    executor.submit { handleSocket(sock) }
                }
            }
        }

        @Synchronized
        fun createInvite(targetEmail: String): String {
            val token = "hubinv_${UUID.randomUUID().toString().replace("-", "")}"
            invites[token] = targetEmail
            return token
        }

        @Synchronized
        fun createPairChallenge(accountId: String): PairSetup {
            val token = "hubpair_${UUID.randomUUID().toString().replace("-", "")}"
            pairTokens[token] = accountId
            return PairSetup(hubId, accountId, token)
        }

        fun disableUser(userId: String) {
            synchronized(this) {
                disabledUsers.add(userId)
            }
            for (conn in openSockets.toList()) {
                if (conn.userId == userId) {
                    runCatching {
                        synchronized(conn.out) {
                            writeWsTextFrame(
                                conn.out,
                                """{"type":"session.revoked","hubId":"$hubId","reason":"user_disabled","terminateStreams":true}"""
                            )
                            writeWsCloseFrame(conn.out, 4401, "user_disabled")
                            conn.out.flush()
                        }
                        conn.socket.shutdownOutput()
                    }
                    openSockets.remove(conn)
                }
            }
        }

        private fun handleSocket(socket: Socket) {
            try {
                val input = BufferedInputStream(socket.getInputStream())
                val out = BufferedOutputStream(socket.getOutputStream())
                val requestLine = readLineCrlf(input) ?: return
                val parts = requestLine.split(' ')
                if (parts.size < 2) return
                val method = parts[0]
                val rawTarget = parts[1]
                val headers = linkedMapOf<String, String>()
                while (true) {
                    val line = readLineCrlf(input) ?: break
                    if (line.isEmpty()) break
                    val idx = line.indexOf(':')
                    if (idx > 0) {
                        headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
                    }
                }
                if (headers["upgrade"].equals("websocket", ignoreCase = true)) {
                    handleWebSocket(socket, input, out, headers)
                    return
                }
                val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
                val bodyBytes = if (contentLength > 0) readExact(input, contentLength) else ByteArray(0)
                val bodyText = bodyBytes.toString(Charsets.UTF_8)
                val path = rawTarget.substringBefore('?')
                val query = parseQuery(rawTarget.substringAfter('?', ""))
                dispatchHttp(method, path, query, headers, bodyText, out)
                out.flush()
            } catch (_: Exception) {
                // Socket closed during teardown or revocation
            } finally {
                if (openSockets.none { it.socket === socket }) {
                    runCatching { socket.close() }
                }
            }
        }

        private fun dispatchHttp(
            method: String,
            path: String,
            query: Map<String, String>,
            headers: Map<String, String>,
            bodyText: String,
            out: BufferedOutputStream
        ) {
            val nowMs = System.currentTimeMillis()
            when {
                method == "GET" && path == "/api/hub/v1/health" -> {
                    sendJson(
                        out,
                        200,
                        buildJsonObject {
                            put("ok", true)
                            put("protocolVersion", PROTOCOL)
                            put("minClientVersion", "0.27.0")
                            put("hubId", hubId)
                            put("serverTimeMs", nowMs)
                            put("runtime", "rust")
                            put("hubVersion", "0.27.1")
                            putJsonObject("auth") {
                                put("selfRegistrationEnabled", false)
                                put("registrationPolicy", "invite_only")
                                putJsonArray("oauthProviders") { if (oauthEnabled) add("github") }
                            }
                        }.toString()
                    )
                }

                method == "GET" && path == "/api/hub/v1/auth/methods" -> {
                    sendJson(
                        out,
                        200,
                        buildJsonObject {
                            put("ok", true)
                            put("selfRegistrationEnabled", false)
                            put("registrationPolicy", "invite_only")
                            putJsonArray("oauthProviders") { if (oauthEnabled) add("github") }
                        }.toString()
                    )
                }

                method == "GET" && path == "/api/hub/v1/auth/oauth/github/start" -> {
                    if (!oauthEnabled || idp == null) {
                        sendJson(out, 404, """{"ok":false,"code":"OAUTH_DISABLED","message":"OAuth is disabled"}""")
                        return
                    }
                    val clientKind = query["clientKind"].orEmpty()
                    val redirectUri = query["redirectUri"].orEmpty()
                    val appState = query["appState"].orEmpty()
                    val challenge = query["appCodeChallenge"].orEmpty()
                    val challengeMethod = query["appCodeChallengeMethod"].orEmpty()
                    val invite = query["invite"].orEmpty()
                    if (clientKind != "android" || redirectUri != OAUTH_CALLBACK_URI ||
                        appState.isBlank() || challenge.isBlank() || challengeMethod != "S256"
                    ) {
                        sendJson(out, 400, """{"ok":false,"code":"INVALID_INPUT","message":"Invalid OAuth start params"}""")
                        return
                    }
                    val hubState = "hst_${UUID.randomUUID()}"
                    val cookieVal = "fc_${UUID.randomUUID()}"
                    synchronized(this) {
                        flows[hubState] = Flow(cookieVal, hubState, appState, challenge, redirectUri, invite)
                    }
                    val hubCallback = "$baseUrl/api/hub/v1/auth/oauth/github/callback"
                    val location = "${idp.baseUrl}/authorize?client_id=synth-client&redirect_uri=${
                        urlEncode(hubCallback)
                    }&state=${urlEncode(hubState)}"
                    sendResponse(
                        out,
                        302,
                        "Found",
                        mapOf(
                            "Location" to location,
                            "Set-Cookie" to "botark_oauth_flow=$cookieVal; Path=/api/hub/v1/auth/oauth; HttpOnly; SameSite=Lax"
                        ),
                        ByteArray(0)
                    )
                }

                method == "GET" && path == "/api/hub/v1/auth/oauth/github/callback" -> {
                    val code = query["code"].orEmpty()
                    val hubState = query["state"].orEmpty()
                    val cookieHeader = headers["cookie"].orEmpty()
                    val flow = synchronized(this) { flows.remove(hubState) }
                    if (!oauthEnabled || idp == null || flow == null || !cookieHeader.contains("botark_oauth_flow=${flow.flowCookie}")) {
                        sendJson(out, 400, """{"ok":false,"code":"OAUTH_STATE_INVALID","message":"Invalid flow"}""")
                        return
                    }
                    val http = OkHttpClient()
                    val tokResp = http.newCall(
                        Request.Builder()
                            .url("${idp.baseUrl}/token")
                            .post("code=${urlEncode(code)}&client_id=synth-client&client_secret=synth-secret".toRequestBody("application/x-www-form-urlencoded".toMediaType()))
                            .build()
                    ).execute().use { Json.parseToJsonElement(it.body!!.string()).jsonObject }
                    val accessToken = tokResp.field("access_token")
                    val emails = http.newCall(
                        Request.Builder()
                            .url("${idp.baseUrl}/user/emails")
                            .header("Authorization", "Bearer $accessToken")
                            .get()
                            .build()
                    ).execute().use { Json.parseToJsonElement(it.body!!.string()).jsonArray }
                    val email = emails.first().jsonObject.field("email")

                    val expectedEmail = synchronized(this) { invites.remove(flow.inviteToken) }
                    val redirect = if (expectedEmail == null || !expectedEmail.equals(email, ignoreCase = true)) {
                        "${flow.redirectUri}?auth_error=INVITATION_REQUIRED&app_state=${urlEncode(flow.appState)}"
                    } else {
                        val exchangeCode = "exch_${UUID.randomUUID().toString().replace("-", "")}"
                        synchronized(this) {
                            exchangeCodes[exchangeCode] = ExchangeEntry(email, "Synthetic OAuth User", flow.appCodeChallenge)
                        }
                        "${flow.redirectUri}?exchange_code=${urlEncode(exchangeCode)}&app_state=${urlEncode(flow.appState)}"
                    }
                    sendResponse(
                        out,
                        302,
                        "Found",
                        mapOf("Location" to redirect),
                        ByteArray(0)
                    )
                }

                method == "POST" && path == "/api/hub/v1/auth/oauth/exchange" -> {
                    if (!oauthEnabled) {
                        sendJson(out, 404, """{"ok":false,"code":"OAUTH_DISABLED","message":"OAuth is disabled"}""")
                        return
                    }
                    if (!verifyReplayHeaders(headers)) {
                        sendJson(out, 400, """{"ok":false,"code":"REPLAY_DETECTED","message":"Invalid replay headers"}""")
                        return
                    }
                    if (exchangeDelayMs > 0L) {
                        Thread.sleep(exchangeDelayMs)
                    }
                    val body = Json.parseToJsonElement(bodyText).jsonObject
                    val exchangeCode = body.string("exchangeCode").orEmpty()
                    val verifier = body.string("appCodeVerifier").orEmpty()
                    val entry = synchronized(this) { exchangeCodes.remove(exchangeCode) }
                    if (entry == null) {
                        sendJson(out, 401, """{"ok":false,"code":"OAUTH_STATE_INVALID","message":"Unknown exchange code"}""")
                        return
                    }
                    if (verifier.length !in 43..128 || HubOAuthPkce.s256Challenge(verifier) != entry.appCodeChallenge) {
                        sendJson(out, 401, """{"ok":false,"code":"OAUTH_PKCE_MISMATCH","message":"PKCE mismatch"}""")
                        return
                    }
                    val ts = System.currentTimeMillis()
                    val userId = "usr_${UUID.randomUUID().toString().take(8)}"
                    val accountId = "acct_${UUID.randomUUID().toString().take(8)}"
                    val deviceId = "dev_${UUID.randomUUID().toString().take(8)}"
                    val accessToken = "hubacc_${UUID.randomUUID()}"
                    val refreshToken = "hubref_${UUID.randomUUID()}"
                    val session = DeviceSession(userId, accountId, entry.email, deviceId, accessToken, refreshToken)
                    synchronized(this) { sessionsByToken[accessToken] = session }
                    sendJson(out, 200, buildSessionJson(session, ts))
                }

                method == "POST" && path == "/api/hub/v1/pairing/complete" -> {
                    if (!verifyReplayHeaders(headers)) {
                        sendJson(out, 400, """{"ok":false,"code":"REPLAY_DETECTED","message":"Invalid replay headers"}""")
                        return
                    }
                    val body = Json.parseToJsonElement(bodyText).jsonObject
                    val pairingToken = body.string("pairingToken").orEmpty()
                    val accountId = synchronized(this) { pairTokens.remove(pairingToken) }
                    if (accountId == null) {
                        sendJson(out, 401, """{"ok":false,"code":"UNAUTHORIZED","message":"Invalid pairing token"}""")
                        return
                    }
                    val ts = System.currentTimeMillis()
                    val session = DeviceSession(
                        userId = "usr_pair_$accountId",
                        accountId = accountId,
                        email = "$accountId@pair.test",
                        deviceId = "dev_pair_${UUID.randomUUID().toString().take(8)}",
                        accessToken = "hubacc_${UUID.randomUUID()}",
                        refreshToken = "hubref_${UUID.randomUUID()}"
                    )
                    synchronized(this) { sessionsByToken[session.accessToken] = session }
                    sendJson(out, 200, buildSessionJson(session, ts))
                }

                method == "GET" && path == "/api/hub/v1/auth/me" -> {
                    val session = authenticate(headers, out) ?: return
                    sendJson(
                        out,
                        200,
                        buildJsonObject {
                            put("ok", true)
                            put("user", buildUserJson(session))
                        }.toString()
                    )
                }

                method == "POST" && path == "/api/hub/v1/ws/tickets" -> {
                    val session = authenticate(headers, out) ?: return
                    val ticket = "wst_${UUID.randomUUID()}"
                    synchronized(this) { wsTickets[ticket] = session }
                    sendJson(out, 200, """{"ok":true,"ticket":"$ticket"}""")
                }

                method == "POST" && path == "/api/hub/v1/conversations" -> {
                    val session = authenticate(headers, out) ?: return
                    val body = Json.parseToJsonElement(bodyText).jsonObject
                    val roomId = body.string("conversationId") ?: "room_${UUID.randomUUID().toString().take(6)}"
                    val title = body.string("title") ?: "Room"
                    synchronized(this) {
                        val list = roomsByAccount.getOrPut(session.accountId) { mutableListOf() }
                        if (list.none { it.first == roomId }) list.add(roomId to title)
                    }
                    sendJson(
                        out,
                        200,
                        buildJsonObject {
                            put("ok", true)
                            put("hubId", hubId)
                            put("accountId", session.accountId)
                            putJsonObject("conversation") {
                                put("hubId", hubId)
                                put("accountId", session.accountId)
                                put("conversationId", roomId)
                                put("kind", "group")
                                put("title", title)
                            }
                        }.toString()
                    )
                }

                method == "GET" && path == "/api/hub/v1/config/events" -> {
                    val session = authenticate(headers, out) ?: return
                    sendJson(
                        out,
                        200,
                        buildJsonObject {
                            put("ok", true)
                            put("hubId", hubId)
                            put("accountId", session.accountId)
                            put("latestConfigSeq", 0)
                            put("hasMore", false)
                            put("requiresFullRefresh", false)
                            putJsonArray("events") {}
                        }.toString()
                    )
                }

                method == "GET" && path == "/api/hub/v1/conversations/previews" -> {
                    val session = authenticate(headers, out) ?: return
                    val rooms = synchronized(this) { roomsByAccount[session.accountId].orEmpty().toList() }
                    sendJson(
                        out,
                        200,
                        buildJsonObject {
                            put("ok", true)
                            put("hubId", hubId)
                            put("accountId", session.accountId)
                            putJsonArray("previews") {
                                for ((roomId, title) in rooms) {
                                    addJsonObject {
                                        put("hubId", hubId)
                                        put("accountId", session.accountId)
                                        put("conversationId", roomId)
                                        put("title", title)
                                        put("unreadCount", 0)
                                    }
                                }
                            }
                        }.toString()
                    )
                }

                else -> sendJson(out, 404, """{"ok":false,"code":"NOT_FOUND","message":"Not found: $path"}""")
            }
        }

        private fun handleWebSocket(
            socket: Socket,
            input: BufferedInputStream,
            out: BufferedOutputStream,
            headers: Map<String, String>
        ) {
            val ticket = headers["x-hub-ws-ticket"].orEmpty()
            val session = synchronized(this) { wsTickets.remove(ticket) }
            if (session == null) {
                sendJson(out, 401, """{"ok":false,"code":"UNAUTHORIZED"}""")
                out.flush()
                return
            }
            val wsKey = headers["sec-websocket-key"].orEmpty()
            val accept = Base64.getEncoder().encodeToString(
                MessageDigest.getInstance("SHA-1")
                    .digest((wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray(Charsets.US_ASCII))
            )
            val handshake = "HTTP/1.1 101 Switching Protocols\r\n" +
                "Upgrade: websocket\r\n" +
                "Connection: Upgrade\r\n" +
                "Sec-WebSocket-Accept: $accept\r\n\r\n"
            out.write(handshake.toByteArray(Charsets.US_ASCII))
            val conn = WsConn(session.userId, socket, out)
            openSockets.add(conn)
            try {
                synchronized(out) {
                    writeWsTextFrame(
                        out,
                        """{"type":"ws.ready","hubId":"$hubId","accountId":"${session.accountId}","deviceId":"${session.deviceId}","protocolVersion":"$PROTOCOL"}"""
                    )
                    out.flush()
                }
                while (running.get() && !socket.isClosed) {
                    val frameText = readClientWsTextFrame(input) ?: break
                    if (frameText.contains("\"ping\"")) {
                        synchronized(out) {
                            writeWsTextFrame(out, """{"type":"pong"}""")
                            out.flush()
                        }
                    }
                }
            } finally {
                openSockets.remove(conn)
                runCatching { socket.close() }
            }
        }

        private fun authenticate(headers: Map<String, String>, out: BufferedOutputStream): DeviceSession? {
            val token = headers["authorization"]?.removePrefix("Bearer ")?.trim().orEmpty()
            val session = synchronized(this) { sessionsByToken[token] }
            if (session == null) {
                sendJson(out, 401, """{"ok":false,"code":"UNAUTHORIZED","message":"Missing or unknown token"}""")
                return null
            }
            val isDisabled = synchronized(this) { session.userId in disabledUsers }
            if (isDisabled) {
                sendJson(out, 403, """{"ok":false,"code":"USER_DISABLED","message":"Account is disabled"}""")
                return null
            }
            return session
        }

        @Synchronized
        private fun verifyReplayHeaders(headers: Map<String, String>): Boolean {
            val ts = headers["x-hub-timestamp"]?.toLongOrNull() ?: return false
            val nonce = headers["x-hub-nonce"]?.trim().orEmpty()
            if (nonce.length !in 8..128) return false
            if (kotlin.math.abs(System.currentTimeMillis() - ts) > 60_000L) return false
            return seenNonces.add(nonce)
        }

        private fun buildUserJson(session: DeviceSession) = buildJsonObject {
            put("userId", session.userId)
            put("username", session.accountId)
            put("email", session.email)
            put("displayName", "Synthetic OAuth User")
            put("tenantId", "default")
            put("accountId", session.accountId)
            put("role", "member")
            put("status", "active")
            put("disabled", false)
            put("mustChangePassword", false)
        }

        private fun buildSessionJson(session: DeviceSession, ts: Long) = buildJsonObject {
            put("ok", true)
            put("hubId", hubId)
            put("accessToken", session.accessToken)
            put("refreshToken", session.refreshToken)
            put("mustChangePassword", false)
            put("user", buildUserJson(session))
            putJsonObject("device") {
                put("accountId", session.accountId)
                put("deviceId", session.deviceId)
                put("deviceKeyFingerprint", "fp_${session.deviceId}")
                put("createdAtMs", ts)
                put("lastSeenAtMs", ts)
                put("accessExpiresAtMs", ts + 900_000L)
                putJsonArray("scopes") {
                    add("sync:read")
                    add("sync:write")
                    add("device:manage")
                    add("attachment:read")
                }
            }
        }.toString()

        private fun sendJson(out: BufferedOutputStream, status: Int, json: String) =
            sendHttpJson(out, status, json)

        private fun sendResponse(
            out: BufferedOutputStream,
            status: Int,
            reason: String,
            headers: Map<String, String>,
            body: ByteArray
        ) = sendHttpResponse(out, status, reason, headers, body)

        override fun close() {
            running.set(false)
            for (conn in openSockets.toList()) {
                runCatching { conn.socket.close() }
            }
            openSockets.clear()
            runCatching { serverSocket.close() }
            executor.shutdownNow()
        }
    }

    // -------------------------------------------------------------------------
    // Mode 2 (Stage 2 CI): Real compiled Rust `botark-hub` binary + Synthetic IdP
    // -------------------------------------------------------------------------

    private class RealRustHubHarness(private val binary: File) : WireHarness {
        private val idp = SyntheticGitHubIdp()
        private val tempDirs = mutableListOf<File>()
        private val processes = mutableListOf<Process>()
        private val adminHubPort = HttpsHub()
        private val rawHttp = OkHttpClient()

        private val disabledProc: RustHubInstance
        private val oauthProc: RustHubInstance
        private val pairProc: RustHubInstance
        private val oauthAdminClient: HubClient
        private val pairAdminClient: HubClient

        override val disabledHubUrl: String get() = disabledProc.baseUrl
        override val oauthHubUrl: String get() = oauthProc.baseUrl
        override val pairHubUrl: String get() = pairProc.baseUrl

        private data class RustHubInstance(
            val hubId: String,
            val baseUrl: String,
            val process: Process,
            val dataDir: File
        )

        init {
            disabledProc = launchRustHub(hubId = "hub-rust-disabled", enableOAuth = false)
            oauthProc = launchRustHub(hubId = "hub-rust-oauth", enableOAuth = true)
            pairProc = launchRustHub(hubId = "hub-rust-pair", enableOAuth = false)

            oauthAdminClient = HubAuthCoordinator.loginWithPasswordUrlFirst(
                rawEndpointUrl = oauthProc.baseUrl,
                identifier = "admin@wire.test",
                password = ADMIN_PASSWORD,
                version = "0.27.1",
                port = adminHubPort,
                now = System::currentTimeMillis,
                allowLoopback = true
            ) { _, s -> HubClient(s, adminHubPort, "0.27.1", System::currentTimeMillis) {} }

            pairAdminClient = HubAuthCoordinator.loginWithPasswordUrlFirst(
                rawEndpointUrl = pairProc.baseUrl,
                identifier = "admin@wire.test",
                password = ADMIN_PASSWORD,
                version = "0.27.1",
                port = adminHubPort,
                now = System::currentTimeMillis,
                allowLoopback = true
            ) { _, s -> HubClient(s, adminHubPort, "0.27.1", System::currentTimeMillis) {} }
        }

        private fun launchRustHub(hubId: String, enableOAuth: Boolean): RustHubInstance {
            val port = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }
            val dir = kotlin.io.path.createTempDirectory("android-rust-hub-$hubId").toFile()
            tempDirs.add(dir)
            val keyBytes = ByteArray(32).also { SecureRandom().nextBytes(it) }
            val masterKey = Base64.getUrlEncoder().withoutPadding().encodeToString(keyBytes)

            val bootstrap = ProcessBuilder(
                binary.absolutePath,
                "admin",
                "bootstrap",
                "--data-dir", dir.absolutePath,
                "--hub-id", hubId,
                "--username", "admin_wire",
                "--email", "admin@wire.test"
            ).apply {
                environment()["BOTARK_HUB_MASTER_KEY"] = masterKey
                redirectErrorStream(true)
            }.start()
            bootstrap.outputStream.bufferedWriter().use {
                it.write(ADMIN_PASSWORD)
                it.newLine()
            }
            val bootOut = bootstrap.inputStream.bufferedReader().readText()
            check(bootstrap.waitFor(15, TimeUnit.SECONDS) && bootstrap.exitValue() == 0) {
                "botark-hub admin bootstrap failed: $bootOut"
            }

            val baseUrl = "http://127.0.0.1:$port"
            val serve = ProcessBuilder(
                binary.absolutePath,
                "serve",
                "--host", "127.0.0.1",
                "--port", port.toString(),
                "--data-dir", dir.absolutePath
            ).apply {
                val env = environment()
                env["BOTARK_HUB_MASTER_KEY"] = masterKey
                env["BOTARK_HUB_ID"] = hubId
                env["BOTARK_HUB_PUBLIC_ORIGIN"] = baseUrl
                if (enableOAuth) {
                    env["BOTARK_HUB_OAUTH_ENABLED"] = "true"
                    env["BOTARK_HUB_OAUTH_GITHUB_ENABLED"] = "true"
                    env["BOTARK_HUB_OAUTH_GITHUB_CLIENT_ID"] = "synth-client"
                    env["BOTARK_HUB_OAUTH_GITHUB_CLIENT_SECRET"] = "synth-secret"
                    env["BOTARK_HUB_OAUTH_GITHUB_AUTH_URL"] = "${idp.baseUrl}/authorize"
                    env["BOTARK_HUB_OAUTH_GITHUB_TOKEN_URL"] = "${idp.baseUrl}/token"
                    env["BOTARK_HUB_OAUTH_GITHUB_API_BASE_URL"] = idp.baseUrl
                } else {
                    env["BOTARK_HUB_OAUTH_ENABLED"] = "false"
                }
                redirectError(ProcessBuilder.Redirect.INHERIT)
            }.start()
            processes.add(serve)

            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15)
            while (System.nanoTime() < deadline) {
                check(serve.isAlive) { "Rust botark-hub ($hubId) exited prematurely with code ${serve.exitValue()}" }
                val ok = runCatching {
                    rawHttp.newCall(Request.Builder().url("$baseUrl/api/hub/v1/health").get().build()).execute().use { it.isSuccessful }
                }.getOrDefault(false)
                if (ok) return RustHubInstance(hubId, baseUrl, serve, dir)
                Thread.sleep(50)
            }
            error("Timed out waiting for Rust botark-hub ($hubId) at $baseUrl")
        }

        override fun issueOAuthInvite(targetEmail: String): String {
            idp.activeEmail = targetEmail
            val resp = adminHubPort.requestAt(
                profile = oauthAdminClient.state.profile,
                path = "admin/invites",
                bearer = oauthAdminClient.state.grant!!.token,
                body = buildJsonObject {
                    put("maxUses", 1)
                    put("targetEmail", targetEmail)
                },
                id = UUID.randomUUID().toString(),
                timestamp = System.currentTimeMillis()
            )
            return resp.string("inviteToken") ?: resp.field("token")
        }

        override fun disableOAuthUser(userId: String) {
            val body = """{"disabled":true}""".toRequestBody("application/json".toMediaType())
            val req = Request.Builder()
                .url("${oauthProc.baseUrl}/api/hub/v1/admin/users/$userId")
                .header("Authorization", "Bearer ${oauthAdminClient.state.grant!!.token}")
                .header("X-Hub-Timestamp", System.currentTimeMillis().toString())
                .header("X-Hub-Nonce", UUID.randomUUID().toString())
                .patch(body)
                .build()
            rawHttp.newCall(req).execute().use { resp ->
                check(resp.isSuccessful) { "Failed to disable user $userId: HTTP ${resp.code} ${resp.body?.string()}" }
            }
        }

        override fun issueSecondHubPairing(): PairSetup {
            val challenge = pairAdminClient.issueSelfPairingChallenge()
            return PairSetup(
                hubId = pairAdminClient.state.profile.hubId,
                accountId = pairAdminClient.state.profile.accountId,
                pairingToken = challenge.pairingToken
            )
        }

        override fun close() {
            for (p in processes) {
                runCatching {
                    p.destroy()
                    if (!p.waitFor(3, TimeUnit.SECONDS)) p.destroyForcibly().waitFor()
                }
            }
            for (d in tempDirs) {
                runCatching { d.deleteRecursively() }
            }
            idp.close()
        }

        companion object {
            private const val ADMIN_PASSWORD = "WireAdminPass!2026"
        }
    }

    companion object {
        private fun sendHttpJson(out: BufferedOutputStream, status: Int, json: String) {
            val reason = when (status) {
                200 -> "OK"
                400 -> "Bad Request"
                401 -> "Unauthorized"
                403 -> "Forbidden"
                404 -> "Not Found"
                else -> "Error"
            }
            sendHttpResponse(out, status, reason, mapOf("Content-Type" to "application/json"), json.toByteArray(Charsets.UTF_8))
        }

        private fun sendHttpResponse(
            out: BufferedOutputStream,
            status: Int,
            reason: String,
            headers: Map<String, String>,
            body: ByteArray
        ) {
            val sb = StringBuilder()
            sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
            sb.append("Content-Length: ").append(body.size).append("\r\n")
            sb.append("Connection: close\r\n")
            for ((k, v) in headers) {
                sb.append(k).append(": ").append(v).append("\r\n")
            }
            sb.append("\r\n")
            out.write(sb.toString().toByteArray(Charsets.US_ASCII))
            if (body.isNotEmpty()) out.write(body)
        }

        private fun urlEncode(value: String): String = URLEncoder.encode(value, "UTF-8")

        private fun parseQuery(raw: String?): Map<String, String> {
            if (raw.isNullOrBlank()) return emptyMap()
            val out = linkedMapOf<String, String>()
            for (pair in raw.split('&')) {
                if (pair.isBlank()) continue
                val eq = pair.indexOf('=')
                val k = if (eq >= 0) pair.substring(0, eq) else pair
                val v = if (eq >= 0) pair.substring(eq + 1) else ""
                out[URLDecoder.decode(k, "UTF-8")] = URLDecoder.decode(v, "UTF-8")
            }
            return out
        }

        private fun readLineCrlf(input: BufferedInputStream): String? {
            val buf = ByteArrayOutputStream()
            var prev = -1
            while (true) {
                val b = input.read()
                if (b == -1) return if (buf.size() == 0) null else buf.toString(Charsets.UTF_8.name())
                if (b == '\n'.code) {
                    val bytes = buf.toByteArray()
                    val len = if (prev == '\r'.code && bytes.isNotEmpty()) bytes.size - 1 else bytes.size
                    return String(bytes, 0, len, Charsets.UTF_8)
                }
                buf.write(b)
                prev = b
            }
        }

        private fun readExact(input: BufferedInputStream, length: Int): ByteArray {
            val buf = ByteArray(length)
            var offset = 0
            while (offset < length) {
                val n = input.read(buf, offset, length - offset)
                if (n < 0) break
                offset += n
            }
            return buf
        }

        private fun writeWsTextFrame(out: BufferedOutputStream, text: String) {
            writeWsFrame(out, 0x81, text.toByteArray(Charsets.UTF_8))
        }

        private fun writeWsCloseFrame(out: BufferedOutputStream, code: Int, reason: String) {
            val reasonBytes = reason.toByteArray(Charsets.UTF_8)
            val payload = ByteArray(2 + reasonBytes.size)
            payload[0] = ((code ushr 8) and 0xFF).toByte()
            payload[1] = (code and 0xFF).toByte()
            System.arraycopy(reasonBytes, 0, payload, 2, reasonBytes.size)
            writeWsFrame(out, 0x88, payload)
        }

        private fun writeWsFrame(out: BufferedOutputStream, firstByte: Int, payload: ByteArray) {
            out.write(firstByte)
            when {
                payload.size < 126 -> out.write(payload.size)
                payload.size <= 65535 -> {
                    out.write(126)
                    out.write((payload.size ushr 8) and 0xFF)
                    out.write(payload.size and 0xFF)
                }
                else -> throw IllegalArgumentException("WS frame too large")
            }
            out.write(payload)
        }

        private fun readClientWsTextFrame(input: BufferedInputStream): String? {
            while (true) {
                val b0 = input.read()
                if (b0 < 0) return null
                val b1 = input.read()
                if (b1 < 0) return null
                val opcode = b0 and 0x0F
                val masked = (b1 and 0x80) != 0
                var len = (b1 and 0x7F).toLong()
                if (len == 126L) {
                    val hi = input.read()
                    val lo = input.read()
                    if (hi < 0 || lo < 0) return null
                    len = ((hi shl 8) or lo).toLong()
                } else if (len == 127L) {
                    val bytes = readExact(input, 8)
                    len = bytes.fold(0L) { acc, byte -> (acc shl 8) or (byte.toInt() and 0xFF).toLong() }
                }
                val mask = if (masked) readExact(input, 4) else ByteArray(0)
                val payload = readExact(input, len.toInt())
                if (masked) {
                    for (i in payload.indices) {
                        payload[i] = (payload[i].toInt() xor mask[i % 4].toInt()).toByte()
                    }
                }
                when (opcode) {
                    0x8 -> return null // Close frame
                    0x9 -> continue // Ping
                    0xA -> continue // Pong
                    0x1 -> return String(payload, Charsets.UTF_8)
                }
            }
        }
    }
}
