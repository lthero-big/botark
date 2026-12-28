package com.qybaihe.botark

import com.qybaihe.botark.service.*
import com.qybaihe.botark.ui.screens.describeHubFailure
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.WebSocket
import okio.ByteString
import org.junit.Assert.*
import org.junit.Test
import java.net.URLEncoder
import java.security.SecureRandom
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class HubAuthTest {
    private var now = 1_700_000_000_000L

    private class SerializedPendingOAuthStore(var serializedJson: String? = null, private val now: () -> Long) :
        PendingOAuthStore {
        @Synchronized
        override fun save(state: PendingOAuthState) {
            serializedJson = Json.encodeToString(state)
        }

        @Synchronized
        override fun load(): PendingOAuthState? {
            val raw = serializedJson ?: return null
            val parsed = runCatching { Json.decodeFromString<PendingOAuthState>(raw) }.getOrNull()
            if (parsed == null || parsed.isExpired(now())) {
                serializedJson = null
                return null
            }
            return parsed
        }

        @Synchronized
        override fun consume(): PendingOAuthState? {
            val raw = serializedJson ?: return null
            serializedJson = null
            val parsed = runCatching { Json.decodeFromString<PendingOAuthState>(raw) }.getOrNull()
            return parsed?.takeUnless { it.isExpired(now()) }
        }

        @Synchronized
        override fun clear() {
            serializedJson = null
        }

        @Synchronized
        override fun consumeIfMatches(expectedAppState: String, nowMs: Long): PendingOAuthConsumeResult {
            val raw = serializedJson ?: return PendingOAuthConsumeResult.MissingOrExpired
            val parsed = runCatching { Json.decodeFromString<PendingOAuthState>(raw) }.getOrNull()
            if (parsed == null || parsed.isExpired(nowMs)) {
                serializedJson = null
                return PendingOAuthConsumeResult.MissingOrExpired
            }
            if (expectedAppState.isBlank() || !HubOAuthPkce.constantTimeEquals(parsed.appState, expectedAppState)) {
                return PendingOAuthConsumeResult.StateMismatch
            }
            serializedJson = null
            return PendingOAuthConsumeResult.Matched(parsed)
        }
    }

    private inner class MockAuthHub(val hubId: String = "hub-main") : HubPort {
        var oauthProviders: List<String> = emptyList()
        var registrationPolicy: String = "invite_only"
        var methodsEndpointMissing: Boolean = false
        var requirePasswordChange: Boolean = false
        var currentPassword: String = "TempPass123!"
        var tokenVersion: Int = 1
        var userDisabled: Boolean = false
        var expectedExchangeCode: String? = null
        var expectedVerifier: String? = null
        var lastExchangeBody: JsonObject? = null
        var logoutCalled: Boolean = false
        var passwordChangeCalled: Boolean = false
        var lastLoginScopes: List<String> = emptyList()
        var requestDelayMs: Long = 0L
        var registerDirectSession: Boolean = false
        var grantLifetimeOverrideMs: Long? = null
        val exchangeCalls = AtomicInteger(0)
        val recordedRequestTimestamps = mutableListOf<Pair<String, Long>>()
        val requestedPaths = mutableListOf<String>()

        private fun validBearer() = "access-v$tokenVersion"

        private fun userJson(
            accountId: String = "acct_alice",
            username: String = "alice_legacy",
            email: String = "alice@example.com",
            role: String = "member",
            mustChange: Boolean = requirePasswordChange
        ) = buildJsonObject {
            put("userId", "usr_alice")
            put("username", username)
            put("email", email)
            put("displayName", "Alice")
            put("tenantId", "default")
            put("accountId", accountId)
            put("role", role)
            put("status", if (userDisabled) "disabled" else "active")
            put("disabled", userDisabled)
            put("mustChangePassword", mustChange)
        }

        private fun sessionResponse(
            accountId: String = "acct_alice",
            username: String = "alice_legacy",
            email: String = "alice@example.com",
            scopes: List<String> = listOf("sync:read", "sync:write", "device:manage")
        ) = buildJsonObject {
            put("ok", true)
            put("hubId", hubId)
            put("accessToken", validBearer())
            put("refreshToken", "refresh-v$tokenVersion")
            put("user", userJson(accountId = accountId, username = username, email = email))
            putJsonObject("device") {
                put("accountId", accountId)
                put("deviceId", "dev_v$tokenVersion")
                put("deviceKeyFingerprint", "fp_v$tokenVersion")
                put("createdAtMs", now)
                put("lastSeenAtMs", now)
                put("accessExpiresAtMs", now + (grantLifetimeOverrideMs ?: 900_000L))
                putJsonArray("scopes") { scopes.forEach { add(it) } }
            }
        }

        override fun requestAt(
            profile: HubProfile,
            path: String,
            bearer: String?,
            body: JsonObject?,
            id: String?,
            timestamp: Long
        ): JsonObject = synchronized(this) {
            recordedRequestTimestamps.add(path to timestamp)
            if (requestDelayMs > 0L && path in setOf("auth/login", "auth/register", "auth/oauth/exchange")) {
                now += requestDelayMs
            }
            request(profile, path, bearer, body, id)
        }

        override fun request(
            profile: HubProfile,
            path: String,
            bearer: String?,
            body: JsonObject?,
            id: String?
        ): JsonObject {
            requestedPaths.add(path)
            return when (path) {
                "health" -> buildJsonObject {
                    put("ok", true)
                    put("protocolVersion", PROTOCOL)
                    put("minClientVersion", "0.27.0")
                    put("hubId", hubId)
                    put("serverTimeMs", now)
                    put("runtime", "rust")
                    put("hubVersion", "0.27.1")
                    putJsonObject("auth") {
                        put("selfRegistrationEnabled", false)
                        put("registrationPolicy", registrationPolicy)
                        putJsonArray("oauthProviders") { oauthProviders.forEach { add(it) } }
                    }
                }
                "auth/methods" -> {
                    if (methodsEndpointMissing) throw HubRejected(404)
                    buildJsonObject {
                        put("ok", true)
                        put("selfRegistrationEnabled", false)
                        put("registrationPolicy", registrationPolicy)
                        putJsonArray("oauthProviders") { oauthProviders.forEach { add(it) } }
                    }
                }
                "auth/register" -> {
                    val token = body?.string("inviteToken")
                    when (token) {
                        "hubinv_valid" -> if (registerDirectSession) {
                            sessionResponse(
                                accountId = "acct_invited",
                                username = "u_invited",
                                email = body.string("email") ?: "new@example.com"
                            )
                        } else {
                            buildJsonObject {
                                put("ok", true)
                                put(
                                    "user",
                                    userJson(
                                        accountId = "acct_invited",
                                        username = "u_invited",
                                        email = body.string("email") ?: "new@example.com",
                                        mustChange = false
                                    )
                                )
                            }
                        }
                        "hubinv_expired" -> throw HubAuthRejected(403, HubAuthErrorCode.INVITE_EXPIRED, "INVITE_EXPIRED")
                        "hubinv_revoked" -> throw HubAuthRejected(403, HubAuthErrorCode.INVITE_REVOKED, "INVITE_REVOKED")
                        "hubinv_exhausted" -> throw HubAuthRejected(403, HubAuthErrorCode.INVITE_EXHAUSTED, "INVITE_EXHAUSTED")
                        null, "" -> throw HubAuthRejected(403, HubAuthErrorCode.INVITATION_REQUIRED, "INVITATION_REQUIRED")
                        else -> throw HubAuthRejected(403, HubAuthErrorCode.INVITE_INVALID, "INVITE_INVALID")
                    }
                }
                "auth/login" -> {
                    if (userDisabled) throw Revoked(RevocationReason.USER_DISABLED, "USER_DISABLED")
                    val username = body?.string("username").orEmpty()
                    val password = body?.string("password").orEmpty()
                    lastLoginScopes = (body?.get("requestedScopes") as? JsonArray).orEmpty()
                        .map { it.jsonPrimitive.content }
                    if (password != currentPassword) {
                        throw HubAuthRejected(401, HubAuthErrorCode.INVALID_CREDENTIALS, "INVALID_CREDENTIALS")
                    }
                    val accountId = if (username == "new@example.com") "acct_invited" else "acct_alice"
                    val email = if ('@' in username) username else "alice@example.com"
                    sessionResponse(
                        accountId = accountId,
                        username = if ('@' in username) "u_user" else username,
                        email = email,
                        scopes = lastLoginScopes.ifEmpty { listOf("sync:read", "sync:write", "device:manage") }
                    )
                }
                "auth/me" -> {
                    if (userDisabled) throw Revoked(RevocationReason.USER_DISABLED, "USER_DISABLED")
                    assertEquals(validBearer(), bearer)
                    buildJsonObject {
                        put("ok", true)
                        put("user", userJson(role = "admin"))
                    }
                }
                "auth/password/change" -> {
                    assertEquals(validBearer(), bearer)
                    assertEquals(currentPassword, body?.string("currentPassword"))
                    val next = requireNotNull(body?.string("newPassword"))
                    passwordChangeCalled = true
                    currentPassword = next
                    requirePasswordChange = false
                    tokenVersion += 1
                    buildJsonObject {
                        put("ok", true)
                        put("user", userJson(mustChange = false))
                    }
                }
                "auth/pairing/challenges" -> {
                    assertEquals(validBearer(), bearer)
                    buildJsonObject {
                        put("ok", true)
                        putJsonObject("challenge") {
                            put("challengeId", "ch_1")
                            put("pairingToken", "hubpair_self_256bit")
                            put("expiresAtMs", now + 300_000L)
                            putJsonArray("allowedScopes") {
                                add("sync:read")
                                add("sync:write")
                            }
                        }
                    }
                }
                "auth/logout" -> {
                    assertNotNull("logout must send POST JSON body for replay headers", body)
                    logoutCalled = true
                    buildJsonObject { put("ok", true) }
                }
                "auth/oauth/exchange" -> {
                    exchangeCalls.incrementAndGet()
                    lastExchangeBody = body
                    if (oauthProviders.isEmpty()) {
                        throw HubAuthRejected(404, HubAuthErrorCode.OAUTH_DISABLED, "OAUTH_DISABLED")
                    }
                    val code = body?.string("exchangeCode")
                    val verifier = body?.string("appCodeVerifier")
                    if (code != expectedExchangeCode) {
                        throw HubAuthRejected(401, HubAuthErrorCode.OAUTH_STATE_INVALID, "OAUTH_STATE_INVALID")
                    }
                    if (verifier != expectedVerifier) {
                        throw HubAuthRejected(401, HubAuthErrorCode.OAUTH_PKCE_MISMATCH, "OAUTH_PKCE_MISMATCH")
                    }
                    sessionResponse(accountId = "acct_oauth", username = "u_oauth", email = "oauth@example.com")
                }
                "conversations/previews" -> {
                    if (userDisabled) throw Revoked(RevocationReason.USER_DISABLED, "USER_DISABLED")
                    if (requirePasswordChange) throw MustChangePassword()
                    assertEquals(validBearer(), bearer)
                    buildJsonObject {
                        put("ok", true)
                        putJsonArray("previews") {
                            addJsonObject {
                                put("conversationId", "room_1")
                                put("title", "General")
                                put("unreadCount", 0)
                            }
                        }
                    }
                }
                "config/events?afterConfigSeq=0&limit=100" -> buildJsonObject {
                    put("ok", true)
                    put("latestConfigSeq", 1)
                    put("hasMore", false)
                    put("requiresFullRefresh", false)
                    putJsonArray("events") {}
                }
                else -> error("Unexpected path: $path")
            }
        }
    }

    @Test
    fun passwordLoginUrlFirstMeSelfPairingAndLogout() {
        val hub = MockAuthHub("hub-pub")
        val saved = mutableMapOf<String, HubState>()

        val client = HubAuthCoordinator.loginWithPasswordUrlFirst(
            rawEndpointUrl = "https://bots.example.com/",
            identifier = "alice@example.com",
            password = hub.currentPassword,
            version = "0.27.1",
            port = hub,
            attachments = true,
            now = { now }
        ) { profile, state ->
            saved[profile.key] = state
            HubClient(state, hub, "0.27.1", { now }) { saved[profile.key] = it }
        }

        assertEquals("hub-pub", client.state.profile.hubId)
        assertEquals("acct_alice", client.state.profile.accountId)
        assertEquals("https://bots.example.com", client.state.profile.endpointUrl)
        assertTrue(client.state.grant!!.deviceManage)
        assertTrue(client.state.grant!!.attachmentRead)
        assertTrue("device:manage" in hub.lastLoginScopes)
        assertTrue("attachment:read" in hub.lastLoginScopes)

        val me = client.fetchMe()
        assertEquals("admin", me?.role)
        assertEquals("admin", client.state.user?.role)

        val challenge = client.issueSelfPairingChallenge()
        assertEquals("hubpair_self_256bit", challenge.pairingToken)
        assertEquals(listOf("sync:read", "sync:write"), challenge.allowedScopes)

        assertTrue(client.logout())
        assertTrue(hub.logoutCalled)
        assertNull(client.state.grant)
        assertEquals(HubState(client.state.profile), saved[client.state.profile.key])
    }

    @Test
    fun inviteRegistrationFollowsUpWithLoginAndRejectsInvalidInvites() {
        val hub = MockAuthHub("hub-inv")
        val saved = mutableMapOf<String, HubState>()

        val authed = HubAuthCoordinator.registerWithInviteUrlFirst(
            rawEndpointUrl = "https://bots.example.com",
            inviteToken = "hubinv_valid",
            email = "new@example.com",
            password = hub.currentPassword,
            version = "0.27.1",
            port = hub,
            displayName = "New Member",
            now = { now }
        ) { profile, state ->
            saved[profile.key] = state
            HubClient(state, hub, "0.27.1", { now }) { saved[profile.key] = it }
        }

        assertEquals("acct_invited", authed.state.profile.accountId)
        assertNotNull(authed.state.grant)
        assertTrue("auth/register" in hub.requestedPaths)
        assertTrue("auth/login" in hub.requestedPaths)

        for ((token, expectedCode) in listOf(
            "hubinv_expired" to HubAuthErrorCode.INVITE_EXPIRED,
            "hubinv_revoked" to HubAuthErrorCode.INVITE_REVOKED,
            "hubinv_exhausted" to HubAuthErrorCode.INVITE_EXHAUSTED,
            "hubinv_bad" to HubAuthErrorCode.INVITE_INVALID
        )) {
            val err = assertThrows(HubAuthRejected::class.java) {
                HubAuthCoordinator.registerWithInviteUrlFirst(
                    rawEndpointUrl = "https://bots.example.com",
                    inviteToken = token,
                    email = "new@example.com",
                    password = hub.currentPassword,
                    version = "0.27.1",
                    port = hub,
                    now = { now }
                ) { p, s -> HubClient(s, hub, "0.27.1", { now }) {} }
            }
            assertEquals(expectedCode, err.authCode)
        }
    }

    @Test
    fun mustChangePasswordBlocksConversationsUntilChangedAndAutoRelogins() {
        val hub = MockAuthHub("hub-pwd").apply { requirePasswordChange = true }
        val saved = mutableMapOf<String, HubState>()

        val client = HubAuthCoordinator.loginWithPasswordUrlFirst(
            rawEndpointUrl = "https://bots.example.com",
            identifier = "alice_legacy",
            password = hub.currentPassword,
            version = "0.27.1",
            port = hub,
            now = { now }
        ) { profile, state ->
            saved[profile.key] = state
            HubClient(state, hub, "0.27.1", { now }) { saved[profile.key] = it }
        }

        assertTrue(client.state.mustChangePassword)
        assertThrows(MustChangePassword::class.java) { client.sync() }
        assertThrows(MustChangePassword::class.java) { client.refreshPreviews() }
        assertThrows(MustChangePassword::class.java) { client.issueSelfPairingChallenge() }
        assertFalse("conversations/previews" in hub.requestedPaths)

        val reloggedIn = client.changePassword("TempPass123!", "BrandNewPass999!", autoRelogin = true)
        assertTrue(reloggedIn)
        assertTrue(hub.passwordChangeCalled)
        assertFalse(client.state.mustChangePassword)
        assertEquals("access-v2", client.state.grant!!.token)

        client.sync()
        assertEquals(1, client.state.previews.size)
    }

    @Test
    fun oauthDefaultDisabledHidesProvidersAndRejectsStart() {
        val hub = MockAuthHub("hub-no-oauth")
        val discovery = HubAuthCoordinator.discover("https://bots.example.com", "0.27.1", hub, { now })
        assertTrue(discovery.methods.oauthProviders.isEmpty())
        assertTrue(discovery.methods.enabledOAuthProviders.isEmpty())

        val store = SerializedPendingOAuthStore(now = { now })
        val err = assertThrows(HubAuthRejected::class.java) {
            HubAuthCoordinator.beginOAuth(discovery, OAuthProvider.GOOGLE, store, now = { now })
        }
        assertEquals(HubAuthErrorCode.OAUTH_DISABLED, err.authCode)
        assertNull(store.serializedJson)

        // Fallback to /health when /auth/methods returns 404 on older hub
        hub.methodsEndpointMissing = true
        hub.oauthProviders = listOf("google")
        val fallbackDiscovery = HubAuthCoordinator.discover("https://bots.example.com", "0.27.1", hub, { now })
        assertEquals(listOf(OAuthProvider.GOOGLE), fallbackDiscovery.methods.enabledOAuthProviders)

        // Strict provider normalization ignores disabled / unknown entries
        val parsed = HubAuthMethods.parse(
            Json.parseToJsonElement(
                """{"oauthProviders":["google",{"id":"github","enabled":false},"okta",{"provider":"github","enabled":true}]}"""
            ).jsonObject
        )
        assertEquals(listOf(OAuthProvider.GOOGLE, OAuthProvider.GITHUB), parsed.enabledOAuthProviders)
    }

    @Test
    fun customTabsPkceFlowLowMemoryRecoveryAndSingleUseState() {
        val hub = MockAuthHub("hub-oauth").apply { oauthProviders = listOf("google", "github") }
        val discovery = HubAuthCoordinator.discover("https://bots.example.com", "0.27.1", hub, { now })
        val initialStore = SerializedPendingOAuthStore(now = { now })

        val startUrl = HubAuthCoordinator.beginOAuth(
            discovery = discovery,
            provider = OAuthProvider.GOOGLE,
            store = initialStore,
            inviteToken = "hubinv_valid",
            attachments = true,
            now = { now },
            random = SecureRandom()
        )
        val parsedStart = startUrl.toHttpUrl()
        assertEquals("/api/hub/v1/auth/oauth/google/start", parsedStart.encodedPath)
        assertEquals("android", parsedStart.queryParameter("clientKind"))
        assertEquals(OAUTH_CALLBACK_URI, parsedStart.queryParameter("redirectUri"))
        assertEquals("S256", parsedStart.queryParameter("appCodeChallengeMethod"))
        assertEquals("hubinv_valid", parsedStart.queryParameter("invite"))
        assertNotNull(initialStore.serializedJson)

        // Simulate low-memory background process death: only encrypted serialized store survives.
        val recoveredStore = SerializedPendingOAuthStore(initialStore.serializedJson, now = { now })
        val persistedState = recoveredStore.load()!!
        assertEquals(
            HubOAuthPkce.s256Challenge(persistedState.appCodeVerifier),
            parsedStart.queryParameter("appCodeChallenge")
        )
        assertEquals(persistedState.appState, parsedStart.queryParameter("appState"))

        hub.expectedExchangeCode = "exch_once_60s"
        hub.expectedVerifier = persistedState.appCodeVerifier

        val callbackUri = "botark://auth/callback?exchange_code=exch_once_60s&app_state=${
            URLEncoder.encode(persistedState.appState, "UTF-8")
        }"
        assertTrue(classifyBotArkDeepLink(callbackUri) is BotArkDeepLink.OAuthCallback)
        assertTrue(classifyBotArkDeepLink("botark://pair?h=127.0.0.1") is BotArkDeepLink.Pair)

        val saved = mutableMapOf<String, HubState>()
        val client = HubAuthCoordinator.completeOAuthCallback(
            rawUri = callbackUri,
            store = recoveredStore,
            version = "0.27.1",
            port = hub,
            now = { now }
        ) { profile, state ->
            saved[profile.key] = state
            HubClient(state, hub, "0.27.1", { now }) { saved[profile.key] = it }
        }

        assertEquals("acct_oauth", client.state.profile.accountId)
        assertNotNull(client.state.grant)
        assertEquals("exch_once_60s", hub.lastExchangeBody?.string("exchangeCode"))
        assertEquals(persistedState.appCodeVerifier, hub.lastExchangeBody?.string("appCodeVerifier"))
        assertEquals("google", hub.lastExchangeBody?.string("provider"))
        // Consumed once -> store must now be empty, replay must fail closed.
        assertNull(recoveredStore.serializedJson)
        val replayErr = assertThrows(HubAuthRejected::class.java) {
            HubAuthCoordinator.completeOAuthCallback(
                rawUri = callbackUri,
                store = recoveredStore,
                version = "0.27.1",
                port = hub,
                now = { now }
            ) { p, s -> HubClient(s, hub, "0.27.1", { now }) {} }
        }
        assertEquals(HubAuthErrorCode.OAUTH_STATE_INVALID, replayErr.authCode)
    }

    @Test
    fun oauthRejectsWrongStateExpiredStateUnsafeTokensAndServerErrors() {
        val hub = MockAuthHub("hub-sec").apply { oauthProviders = listOf("github") }
        val discovery = HubAuthCoordinator.discover("https://bots.example.com", "0.27.1", hub, { now })

        // 1. Mismatched app_state never calls /auth/oauth/exchange and preserves pending state
        // so a forged same-device callback Intent cannot DoS an in-flight OAuth login.
        val storeWrongState = SerializedPendingOAuthStore(now = { now })
        HubAuthCoordinator.beginOAuth(discovery, OAuthProvider.GITHUB, storeWrongState, now = { now })
        val validPending = storeWrongState.load()!!
        val wrongStateErr = assertThrows(HubAuthRejected::class.java) {
            HubAuthCoordinator.completeOAuthCallback(
                rawUri = "botark://auth/callback?exchange_code=exch_1&app_state=tampered_state",
                store = storeWrongState,
                version = "0.27.1",
                port = hub,
                now = { now }
            ) { p, s -> HubClient(s, hub, "0.27.1", { now }) {} }
        }
        assertEquals(HubAuthErrorCode.OAUTH_STATE_INVALID, wrongStateErr.authCode)
        assertNotNull("Wrong app_state must not wipe active pending state", storeWrongState.serializedJson)
        assertFalse("auth/oauth/exchange" in hub.requestedPaths)

        // Following legitimate callback with matching app_state still succeeds and consumes once.
        hub.expectedExchangeCode = "exch_legit_after_forgery"
        hub.expectedVerifier = validPending.appCodeVerifier
        val recoveredClient = HubAuthCoordinator.completeOAuthCallback(
            rawUri = "botark://auth/callback?exchange_code=exch_legit_after_forgery&app_state=${
                URLEncoder.encode(validPending.appState, "UTF-8")
            }",
            store = storeWrongState,
            version = "0.27.1",
            port = hub,
            now = { now }
        ) { _, s -> HubClient(s, hub, "0.27.1", { now }) {} }
        assertEquals("acct_oauth", recoveredClient.state.profile.accountId)
        assertNull("Matched callback must consume pending state", storeWrongState.serializedJson)

        // 2. Expired PKCE state (>10m TTL) is rejected and cleared
        val storeExpired = SerializedPendingOAuthStore(now = { now })
        HubAuthCoordinator.beginOAuth(discovery, OAuthProvider.GITHUB, storeExpired, now = { now })
        val expiredState = storeExpired.load()!!.appState
        now += PENDING_OAUTH_TTL_MS + 1L
        val expiredErr = assertThrows(HubAuthRejected::class.java) {
            HubAuthCoordinator.completeOAuthCallback(
                rawUri = "botark://auth/callback?exchange_code=exch_1&app_state=$expiredState",
                store = storeExpired,
                version = "0.27.1",
                port = hub,
                now = { now }
            ) { p, s -> HubClient(s, hub, "0.27.1", { now }) {} }
        }
        assertEquals(HubAuthErrorCode.OAUTH_STATE_INVALID, expiredErr.authCode)
        assertNull("Expired pending state must be cleared", storeExpired.serializedJson)
        assertEquals(1, hub.exchangeCalls.get())

        // 3. Long-lived token in callback URL query or fragment is strictly rejected.
        // Forged unsafe callback (wrong app_state) preserves pending state; matching app_state consumes it.
        val storeUnsafe = SerializedPendingOAuthStore(now = { now })
        HubAuthCoordinator.beginOAuth(discovery, OAuthProvider.GITHUB, storeUnsafe, now = { now })
        val unsafeState = storeUnsafe.load()!!.appState
        val forgedUnsafeErr = assertThrows(HubAuthRejected::class.java) {
            HubAuthCoordinator.completeOAuthCallback(
                rawUri = "botark://auth/callback?access_token=leaked_secret&app_state=wrong_state",
                store = storeUnsafe,
                version = "0.27.1",
                port = hub,
                now = { now }
            ) { p, s -> HubClient(s, hub, "0.27.1", { now }) {} }
        }
        assertEquals(HubAuthErrorCode.OAUTH_UNSAFE_CALLBACK, forgedUnsafeErr.authCode)
        assertNotNull("Forged unsafe callback must not abort valid pending flow", storeUnsafe.serializedJson)

        val unsafeErr = assertThrows(HubAuthRejected::class.java) {
            HubAuthCoordinator.completeOAuthCallback(
                rawUri = "botark://auth/callback?access_token=leaked_secret&app_state=$unsafeState",
                store = storeUnsafe,
                version = "0.27.1",
                port = hub,
                now = { now }
            ) { p, s -> HubClient(s, hub, "0.27.1", { now }) {} }
        }
        assertEquals(HubAuthErrorCode.OAUTH_UNSAFE_CALLBACK, unsafeErr.authCode)
        assertNull("Unsafe callback carrying matching state must consume pending flow", storeUnsafe.serializedJson)
        assertEquals(1, hub.exchangeCalls.get())

        // 4. Restricted OAuth callback errors map accurately without persisting credentials
        for ((code, expected) in listOf(
            "INVITATION_REQUIRED" to HubAuthErrorCode.INVITATION_REQUIRED,
            "ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED" to HubAuthErrorCode.ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED,
            "USER_DISABLED" to HubAuthErrorCode.USER_DISABLED,
            "ACCOUNT_PENDING" to HubAuthErrorCode.ACCOUNT_PENDING,
            "OAUTH_DISABLED" to HubAuthErrorCode.OAUTH_DISABLED
        )) {
            val storeErr = SerializedPendingOAuthStore(now = { now })
            HubAuthCoordinator.beginOAuth(discovery, OAuthProvider.GITHUB, storeErr, now = { now })
            val st = storeErr.load()!!.appState
            val err = assertThrows(HubAuthRejected::class.java) {
                HubAuthCoordinator.completeOAuthCallback(
                    rawUri = "botark://auth/callback?error=$code&app_state=$st",
                    store = storeErr,
                    version = "0.27.1",
                    port = hub,
                    now = { now }
                ) { p, s -> HubClient(s, hub, "0.27.1", { now }) {} }
            }
            assertEquals(expected, err.authCode)
        }
    }

    @Test
    fun userDisabledAndWs4401WipeOnlyTargetDomainAndPreserveOtherAccounts() {
        val hubA = MockAuthHub("hub-a")
        val hubB = MockAuthHub("hub-b")
        val saved = mutableMapOf<String, HubState>()

        val clientA = HubAuthCoordinator.loginWithPasswordUrlFirst(
            rawEndpointUrl = "https://a.example.com",
            identifier = "alice@example.com",
            password = hubA.currentPassword,
            version = "0.27.1",
            port = hubA,
            now = { now }
        ) { p, s ->
            saved[p.key] = s
            HubClient(s, hubA, "0.27.1", { now }) { saved[p.key] = it }
        }
        val clientB = HubAuthCoordinator.loginWithPasswordUrlFirst(
            rawEndpointUrl = "https://b.example.com",
            identifier = "alice@example.com",
            password = hubB.currentPassword,
            version = "0.27.1",
            port = hubB,
            now = { now }
        ) { p, s ->
            saved[p.key] = s
            HubClient(s, hubB, "0.27.1", { now }) { saved[p.key] = it }
        }

        clientA.sync()
        clientA.enqueue("room_1", "offline A")
        clientB.sync()
        clientB.enqueue("room_1", "offline B")

        // Disable account on hubA only
        hubA.userDisabled = true
        val revoked = assertThrows(Revoked::class.java) { clientA.sync() }
        assertEquals(RevocationReason.USER_DISABLED, revoked.reason)
        assertEquals(RevocationReason.USER_DISABLED, clientA.lastRevokedReason)
        assertEquals(HubState(clientA.state.profile), clientA.state)
        assertEquals(HubState(clientA.state.profile), saved[clientA.state.profile.key])

        // hubB credentials, cache, and pending queue remain completely untouched
        assertNotNull(clientB.state.grant)
        assertEquals(1, clientB.state.queue.size)
        assertEquals("offline B", clientB.state.queue.single().text)
        assertEquals(1, clientB.state.previews.size)

        // Verify WS 4401 and session.revoked signal discrimination
        val dummyWs = object : WebSocket {
            override fun request(): Request = Request.Builder().url("https://a.example.com").build()
            override fun queueSize(): Long = 0
            override fun send(text: String): Boolean = true
            override fun send(bytes: ByteString): Boolean = true
            override fun close(code: Int, reason: String?): Boolean = true
            override fun cancel() {}
        }
        val profile = clientA.state.profile
        val signals1 = mutableListOf<StreamSignal>()
        HubStream(profile, "dev_1", "room_1") { signals1.add(it) }.onClosing(dummyWs, 4401, "user_disabled")
        assertEquals(listOf(StreamSignal.USER_DISABLED), signals1)

        val signals2 = mutableListOf<StreamSignal>()
        HubStream(profile, "dev_1", "room_1") { signals2.add(it) }.onClosing(dummyWs, 4401, "device_revoked")
        assertEquals(listOf(StreamSignal.DEVICE_REVOKED), signals2)

        val signals3 = mutableListOf<StreamSignal>()
        HubStream(profile, "dev_1", "room_1") { signals3.add(it) }
            .onMessage(dummyWs, """{"type":"session.revoked","reason":"user_disabled","terminateStreams":true}""")
        assertEquals(listOf(StreamSignal.USER_DISABLED), signals3)

        val signals4 = mutableListOf<StreamSignal>()
        HubStream(profile, "dev_1", "room_1") { signals4.add(it) }
            .onMessage(dummyWs, """{"type":"session.revoked","reason":"force_logout"}""")
        assertEquals(listOf(StreamSignal.DEVICE_REVOKED), signals4)
    }

    @Test
    fun httpsHubParsesRestrictedErrorsAndSendsReplayHeadersOnLogout() {
        val requests = mutableListOf<Request>()
        val responses = ArrayDeque(
            listOf(
                401 to """{"ok":false,"code":"USER_DISABLED","message":"disabled"}""",
                403 to """{"ok":false,"code":"INVITATION_REQUIRED","message":"invite needed"}""",
                409 to """{"ok":false,"code":"ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED","message":"link first"}""",
                404 to """{"ok":false,"code":"OAUTH_DISABLED","message":"disabled"}""",
                403 to """{"ok":false,"code":"MUST_CHANGE_PASSWORD","message":"change pwd"}""",
                200 to """{"ok":true}"""
            )
        )
        val okHttp = secureClient().addInterceptor { chain ->
            val req = chain.request()
            requests.add(req)
            val (code, body) = responses.removeFirst()
            Response.Builder()
                .request(req)
                .protocol(Protocol.HTTP_1_1)
                .code(code)
                .message("mock")
                .body(body.toResponseBody())
                .build()
        }.build()

        val port = HttpsHub(okHttp)
        val profile = HubProfile("hub-1", "acct-1", "Main", "https://hub.example.com")

        val r1 = assertThrows(Revoked::class.java) { port.request(profile, "conversations/previews", "tok", null, null) }
        assertEquals(RevocationReason.USER_DISABLED, r1.reason)

        val r2 = assertThrows(HubAuthRejected::class.java) { port.request(profile, "auth/register", null, buildJsonObject {}, null) }
        assertEquals(HubAuthErrorCode.INVITATION_REQUIRED, r2.authCode)

        val r3 = assertThrows(HubAuthRejected::class.java) { port.request(profile, "auth/oauth/exchange", null, buildJsonObject {}, null) }
        assertEquals(HubAuthErrorCode.ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED, r3.authCode)

        val r4 = assertThrows(HubAuthRejected::class.java) { port.request(profile, "auth/oauth/exchange", null, buildJsonObject {}, null) }
        assertEquals(HubAuthErrorCode.OAUTH_DISABLED, r4.authCode)

        assertThrows(MustChangePassword::class.java) { port.request(profile, "conversations/previews", "tok", null, null) }

        val logoutResp = port.request(profile, "auth/logout", "tok", buildJsonObject {}, null)
        assertEquals(JsonPrimitive(true), logoutResp["ok"])
        val logoutReq = requests.last()
        assertEquals("POST", logoutReq.method)
        assertNotNull(logoutReq.header("X-Hub-Timestamp"))
        assertNotNull(logoutReq.header("X-Hub-Nonce"))
    }

    @Test
    fun allRestrictedErrorCodesProduceDistinctUserFacingMessages() {
        val requiredCodes = listOf(
            "USER_DISABLED" to HubAuthErrorCode.USER_DISABLED,
            "ACCOUNT_PENDING" to HubAuthErrorCode.ACCOUNT_PENDING,
            "MUST_CHANGE_PASSWORD" to HubAuthErrorCode.MUST_CHANGE_PASSWORD,
            "INVITATION_REQUIRED" to HubAuthErrorCode.INVITATION_REQUIRED,
            "ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED" to HubAuthErrorCode.ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED,
            "INVITE_INVALID" to HubAuthErrorCode.INVITE_INVALID,
            "INVITE_EXPIRED" to HubAuthErrorCode.INVITE_EXPIRED,
            "INVITE_EXHAUSTED" to HubAuthErrorCode.INVITE_EXHAUSTED,
            "INVITE_REVOKED" to HubAuthErrorCode.INVITE_REVOKED,
            "DEVICE_REVOKED" to HubAuthErrorCode.DEVICE_REVOKED,
            "OAUTH_DISABLED" to HubAuthErrorCode.OAUTH_DISABLED
        )
        val titles = mutableSetOf<String>()
        for ((raw, expected) in requiredCodes) {
            val mapped = canonicalizeAuthErrorCode(raw)
            assertEquals(expected, mapped)
            val msg = describeHubAuthError(mapped)
            assertTrue(msg.title.isNotBlank())
            assertTrue(msg.detail.isNotBlank())
            assertTrue("Duplicate title for $raw: ${msg.title}", titles.add(msg.title))
            val rendered = describeHubFailure(HubAuthRejected(403, mapped, raw))
            assertTrue(rendered.contains(msg.title))
        }
    }

    @Test
    fun advancingClockDuringLoginRegisterDirectSessionAndOAuthExchangePassesGrantValidation() {
        for (delayMs in listOf(80L, 500L)) {
            val hub = MockAuthHub("hub-adv-$delayMs").apply {
                oauthProviders = listOf("google", "github")
                requestDelayMs = delayMs
                registerDirectSession = true
            }

            // 1. Password login with advancing clock (+delayMs during request)
            val beforeLogin = now
            val loginClient = HubAuthCoordinator.loginWithPasswordUrlFirst(
                rawEndpointUrl = "https://bots.example.com",
                identifier = "alice@example.com",
                password = hub.currentPassword,
                version = "0.27.1",
                port = hub,
                now = { now }
            ) { _, s -> HubClient(s, hub, "0.27.1", { now }) {} }
            assertNotNull(loginClient.state.grant)
            assertEquals("acct_alice", loginClient.state.profile.accountId)
            val loginReqTs = hub.recordedRequestTimestamps.last { it.first == "auth/login" }.second
            assertEquals(beforeLogin, loginReqTs)
            assertEquals(beforeLogin + delayMs, now)

            // 2. Invite registration direct-session branch with advancing clock (+delayMs during request)
            val beforeReg = now
            val regClient = HubAuthCoordinator.registerWithInviteUrlFirst(
                rawEndpointUrl = "https://bots.example.com",
                inviteToken = "hubinv_valid",
                email = "new@example.com",
                password = hub.currentPassword,
                version = "0.27.1",
                port = hub,
                now = { now }
            ) { _, s -> HubClient(s, hub, "0.27.1", { now }) {} }
            assertNotNull(regClient.state.grant)
            assertEquals("acct_invited", regClient.state.profile.accountId)
            val regReqTs = hub.recordedRequestTimestamps.last { it.first == "auth/register" }.second
            assertEquals(beforeReg, regReqTs)
            assertEquals(beforeReg + delayMs, now)

            // 3. PKCE OAuth exchange with advancing clock (+delayMs during request)
            val discovery = HubAuthCoordinator.discover("https://bots.example.com", "0.27.1", hub, { now })
            val store = SerializedPendingOAuthStore(now = { now })
            HubAuthCoordinator.beginOAuth(discovery, OAuthProvider.GITHUB, store, now = { now })
            val pending = store.load()!!
            hub.expectedExchangeCode = "exch_adv_$delayMs"
            hub.expectedVerifier = pending.appCodeVerifier
            val beforeExchange = now
            val oauthClient = HubAuthCoordinator.completeOAuthCallback(
                rawUri = "botark://auth/callback?exchange_code=exch_adv_$delayMs&app_state=${
                    URLEncoder.encode(pending.appState, "UTF-8")
                }",
                store = store,
                version = "0.27.1",
                port = hub,
                now = { now }
            ) { _, s -> HubClient(s, hub, "0.27.1", { now }) {} }
            assertNotNull(oauthClient.state.grant)
            assertEquals("acct_oauth", oauthClient.state.profile.accountId)
            val exchangeReqTs = hub.recordedRequestTimestamps.last { it.first == "auth/oauth/exchange" }.second
            assertEquals(beforeExchange, exchangeReqTs)
            assertEquals(beforeExchange + delayMs, now)

            // 4. Original 900s grant TTL upper bound remains strictly enforced (900_001ms must fail)
            hub.grantLifetimeOverrideMs = 900_001L
            assertThrows(IllegalArgumentException::class.java) {
                HubAuthCoordinator.loginWithPasswordUrlFirst(
                    rawEndpointUrl = "https://bots.example.com",
                    identifier = "alice@example.com",
                    password = hub.currentPassword,
                    version = "0.27.1",
                    port = hub,
                    now = { now }
                ) { _, s -> HubClient(s, hub, "0.27.1", { now }) {} }
            }
        }
    }

    @Test
    fun concurrentOAuthCallbacksConsumeAtomicallyOnlyOnce() {
        val hub = MockAuthHub("hub-race").apply { oauthProviders = listOf("github") }
        val discovery = HubAuthCoordinator.discover("https://bots.example.com", "0.27.1", hub, { now })
        val store = SerializedPendingOAuthStore(now = { now })
        HubAuthCoordinator.beginOAuth(discovery, OAuthProvider.GITHUB, store, now = { now })
        val pending = store.load()!!
        hub.expectedExchangeCode = "exch_atomic_once"
        hub.expectedVerifier = pending.appCodeVerifier

        val callbackUri = "botark://auth/callback?exchange_code=exch_atomic_once&app_state=${
            URLEncoder.encode(pending.appState, "UTF-8")
        }"

        val workers = 8
        val pool = Executors.newFixedThreadPool(workers)
        val ready = CountDownLatch(workers)
        val start = CountDownLatch(1)
        val successes = AtomicInteger(0)
        val invalidStateFailures = AtomicInteger(0)
        val unexpectedErrors = mutableListOf<Throwable>()

        try {
            val futures = (0 until workers).map {
                pool.submit {
                    ready.countDown()
                    assertTrue(start.await(5, TimeUnit.SECONDS))
                    try {
                        HubAuthCoordinator.completeOAuthCallback(
                            rawUri = callbackUri,
                            store = store,
                            version = "0.27.1",
                            port = hub,
                            now = { now }
                        ) { _, s -> HubClient(s, hub, "0.27.1", { now }) {} }
                        successes.incrementAndGet()
                    } catch (e: HubAuthRejected) {
                        if (e.authCode == HubAuthErrorCode.OAUTH_STATE_INVALID) {
                            invalidStateFailures.incrementAndGet()
                        } else {
                            synchronized(unexpectedErrors) { unexpectedErrors.add(e) }
                        }
                    } catch (t: Throwable) {
                        synchronized(unexpectedErrors) { unexpectedErrors.add(t) }
                    }
                }
            }
            assertTrue(ready.await(5, TimeUnit.SECONDS))
            start.countDown()
            futures.forEach { it.get(10, TimeUnit.SECONDS) }
        } finally {
            pool.shutdownNow()
        }

        assertTrue("Unexpected errors: $unexpectedErrors", unexpectedErrors.isEmpty())
        assertEquals("Exactly one concurrent callback must succeed", 1, successes.get())
        assertEquals("Remaining concurrent callbacks must fail closed", workers - 1, invalidStateFailures.get())
        assertEquals("Backend /auth/oauth/exchange must be called strictly once", 1, hub.exchangeCalls.get())
        assertNull("Pending OAuth state must be empty after atomic consume", store.serializedJson)
    }

    @Test
    fun legacyHubStateJsonDeserializesWithoutBreakingPairedDevices() {
        val legacyJson = """
            {
              "profile": {
                "hubId": "hub-legacy",
                "accountId": "acct-legacy",
                "displayName": "Legacy",
                "endpointUrl": "https://legacy.example.com"
              },
              "grant": {
                "deviceId": "dev_old",
                "fingerprint": "fp_old",
                "token": "tok_old",
                "refresh": "ref_old",
                "expires": 9999999999999
              }
            }
        """.trimIndent()
        val parsed = Json { ignoreUnknownKeys = true }.decodeFromString<HubState>(legacyJson)
        assertEquals("dev_old", parsed.grant?.deviceId)
        assertFalse(parsed.grant!!.deviceManage)
        assertNull(parsed.user)
        assertFalse(parsed.mustChangePassword)
    }
}
