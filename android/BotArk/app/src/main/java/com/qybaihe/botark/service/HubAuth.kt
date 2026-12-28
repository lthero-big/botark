package com.qybaihe.botark.service

import com.qybaihe.botark.BuildConfig
import java.io.IOException
import java.net.URI
import java.net.URLDecoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.*
import okhttp3.HttpUrl.Companion.toHttpUrl

internal const val OAUTH_CALLBACK_URI = "botark://auth/callback"
internal const val PENDING_OAUTH_TTL_MS = 10 * 60 * 1000L

internal enum class OAuthProvider(val id: String, val label: String) {
    GOOGLE("google", "Google"),
    GITHUB("github", "GitHub");

    companion object {
        fun fromId(raw: String?): OAuthProvider? = when (raw?.trim()?.lowercase()) {
            "google" -> GOOGLE
            "github" -> GITHUB
            else -> null
        }
    }
}

internal enum class RevocationReason {
    DEVICE_REVOKED,
    USER_DISABLED,
    FORCE_LOGOUT
}

internal enum class HubAuthErrorCode {
    USER_DISABLED,
    ACCOUNT_PENDING,
    MUST_CHANGE_PASSWORD,
    INVITATION_REQUIRED,
    ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED,
    INVITE_INVALID,
    INVITE_EXPIRED,
    INVITE_EXHAUSTED,
    INVITE_REVOKED,
    DEVICE_REVOKED,
    OAUTH_DISABLED,
    OAUTH_STATE_INVALID,
    OAUTH_PKCE_MISMATCH,
    OAUTH_UNSAFE_CALLBACK,
    INVALID_CREDENTIALS,
    RATE_LIMITED,
    ADMIN_REQUIRED,
    LAST_LOGIN_METHOD,
    UNAUTHORIZED,
    FORBIDDEN,
    UNKNOWN
}

internal data class AuthErrorMessage(
    val code: HubAuthErrorCode,
    val title: String,
    val detail: String
) {
    val summary: String get() = "$title：$detail"
}

internal class HubAuthRejected(
    status: Int,
    val authCode: HubAuthErrorCode,
    rawCode: String?,
    errorMessage: String? = null
) : HubRejected(status, rawCode, errorMessage)

internal class MustChangePassword : IOException("MUST_CHANGE_PASSWORD")

@Serializable
internal data class HubAuthUser(
    val userId: String,
    val username: String,
    val email: String? = null,
    val displayName: String = "",
    val tenantId: String = "default",
    val accountId: String,
    val role: String = "member",
    val status: String = "active",
    val disabled: Boolean = false,
    val mustChangePassword: Boolean = false
) {
    val preferredIdentifier: String
        get() = email?.takeIf { it.isNotBlank() } ?: username

    companion object {
        fun fromJson(obj: JsonObject?): HubAuthUser? {
            if (obj == null) return null
            val userId = obj.string("userId")?.takeIf { it.isNotBlank() } ?: return null
            val accountId = obj.string("accountId")?.takeIf { it.isNotBlank() } ?: return null
            val username = obj.string("username").orEmpty()
            val email = obj.string("email")?.takeIf { it.isNotBlank() }
            val displayName = obj.string("displayName").orEmpty().ifBlank { email ?: username }
            val tenantId = obj.string("tenantId")?.takeIf { it.isNotBlank() } ?: "default"
            val rawRole = obj.string("role")?.trim()?.lowercase()
            val role = if (rawRole == "admin") "admin" else "member"
            val disabled = obj["disabled"]?.jsonPrimitive?.booleanOrNull == true
            val rawStatus = obj.string("status")?.trim()?.lowercase()
            val status = when {
                rawStatus in setOf("active", "pending", "disabled") -> rawStatus!!
                disabled -> "disabled"
                else -> "active"
            }
            val mustChangePassword = obj["mustChangePassword"]?.jsonPrimitive?.booleanOrNull == true
            return HubAuthUser(
                userId = userId,
                username = username,
                email = email,
                displayName = displayName,
                tenantId = tenantId,
                accountId = accountId,
                role = role,
                status = status,
                disabled = disabled || status == "disabled",
                mustChangePassword = mustChangePassword
            )
        }
    }
}

@Serializable
internal data class HubAuthMethods(
    val selfRegistrationEnabled: Boolean = false,
    val registrationPolicy: String = "invite_only",
    val oauthProviders: List<String> = emptyList(),
    val passwordEnabled: Boolean = true
) {
    val enabledOAuthProviders: List<OAuthProvider>
        get() = oauthProviders.mapNotNull { OAuthProvider.fromId(it) }.distinct()

    companion object {
        fun parse(payload: JsonObject): HubAuthMethods {
            val source = payload["auth"] as? JsonObject ?: payload
            val selfReg = source["selfRegistrationEnabled"]?.jsonPrimitive?.booleanOrNull ?: false
            val rawPolicy = source.string("registrationPolicy")?.trim()?.lowercase()
            val policy = when (rawPolicy) {
                "closed", "invite_only", "open" -> rawPolicy
                else -> if (selfReg) "open" else "invite_only"
            }
            val passwordEnabled = source["passwordEnabled"]?.jsonPrimitive?.booleanOrNull ?: true
            val rawProviders = (source["oauthProviders"] as? JsonArray)
                ?: (payload["oauthProviders"] as? JsonArray)
            val providers = normalizeOAuthProviders(rawProviders)
            return HubAuthMethods(
                selfRegistrationEnabled = selfReg,
                registrationPolicy = policy,
                oauthProviders = providers,
                passwordEnabled = passwordEnabled
            )
        }
    }
}

internal fun normalizeOAuthProviders(raw: JsonArray?): List<String> {
    if (raw == null) return emptyList()
    val result = linkedSetOf<String>()
    for (element in raw) {
        val (id, enabled) = when (element) {
            is JsonPrimitive -> element.takeIf { it.isString }?.content to true
            is JsonObject -> {
                val providerId = element.string("id") ?: element.string("provider")
                val isEnabled = element["enabled"]?.jsonPrimitive?.booleanOrNull != false
                providerId to isEnabled
            }
            else -> null to false
        }
        if (!enabled) continue
        OAuthProvider.fromId(id)?.let { result.add(it.id) }
    }
    return result.toList()
}

internal data class HubDiscoveryResult(
    val endpointUrl: String,
    val hubId: String,
    val protocolVersion: String,
    val minClientVersion: String,
    val serverTimeMs: Long,
    val clockOffsetMs: Long,
    val compatible: Boolean,
    val build: HubBuild,
    val methods: HubAuthMethods,
    val latencyMs: Long,
    val publicOrigin: String? = null
)

@Serializable
internal data class PairingChallengeResult(
    val challengeId: String,
    val pairingToken: String,
    val expiresAtMs: Long,
    val allowedScopes: List<String> = emptyList()
) {
    companion object {
        fun fromResponse(response: JsonObject): PairingChallengeResult {
            val ch = response["challenge"]?.jsonObject ?: response
            val challengeId = ch.string("challengeId") ?: ch.string("id") ?: ""
            val token = ch.string("pairingToken") ?: ch.string("token")
                ?: throw IllegalArgumentException("Missing pairingToken")
            require(token.isNotBlank()) { "Empty pairingToken" }
            val expiresAtMs = ch["expiresAtMs"]?.jsonPrimitive?.longOrNull ?: 0L
            val scopes = (ch["allowedScopes"] as? JsonArray).orEmpty()
                .mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }
            return PairingChallengeResult(challengeId, token, expiresAtMs, scopes)
        }
    }
}

@Serializable
internal data class PendingOAuthState(
    val endpointUrl: String,
    val hubId: String,
    val provider: String,
    val appState: String,
    val appCodeVerifier: String,
    val createdAtMs: Long,
    val requestAttachments: Boolean = false,
    val displayNameHint: String = "",
    val workspace: String? = null
) {
    fun isExpired(nowMs: Long): Boolean = nowMs - createdAtMs !in 0L..PENDING_OAUTH_TTL_MS
}

internal sealed class PendingOAuthConsumeResult {
    data class Matched(val state: PendingOAuthState) : PendingOAuthConsumeResult()
    data object MissingOrExpired : PendingOAuthConsumeResult()
    data object StateMismatch : PendingOAuthConsumeResult()
}

internal interface PendingOAuthStore {
    fun save(state: PendingOAuthState)
    fun load(): PendingOAuthState?
    fun consume(): PendingOAuthState?
    fun clear()

    fun consumeIfMatches(expectedAppState: String, nowMs: Long): PendingOAuthConsumeResult = synchronized(this) {
        val pending = load() ?: return@synchronized PendingOAuthConsumeResult.MissingOrExpired
        if (pending.isExpired(nowMs)) {
            clear()
            return@synchronized PendingOAuthConsumeResult.MissingOrExpired
        }
        if (expectedAppState.isBlank() || !HubOAuthPkce.constantTimeEquals(pending.appState, expectedAppState)) {
            return@synchronized PendingOAuthConsumeResult.StateMismatch
        }
        val consumed = consume() ?: return@synchronized PendingOAuthConsumeResult.MissingOrExpired
        if (consumed.isExpired(nowMs)) {
            return@synchronized PendingOAuthConsumeResult.MissingOrExpired
        }
        if (!HubOAuthPkce.constantTimeEquals(consumed.appState, expectedAppState)) {
            return@synchronized PendingOAuthConsumeResult.StateMismatch
        }
        PendingOAuthConsumeResult.Matched(consumed)
    }
}

internal data class OAuthCallbackPayload(
    val exchangeCode: String?,
    val appState: String?,
    val errorCode: String?,
    val errorDescription: String?,
    val rejectedForUnsafeTokenInUrl: Boolean = false
) {
    companion object {
        private val forbiddenTokenKeys = setOf(
            "access_token",
            "accesstoken",
            "refresh_token",
            "refreshtoken",
            "token",
            "id_token",
            "idtoken",
            "secret",
            "signing_key",
            "signingkey"
        )

        fun parse(rawUri: String?): OAuthCallbackPayload? {
            if (rawUri.isNullOrBlank()) return null
            val uri = runCatching { URI(rawUri.trim()) }.getOrNull() ?: return null
            if (!uri.scheme.equals("botark", ignoreCase = true)) return null
            if (!uri.host.equals("auth", ignoreCase = true)) return null
            val path = uri.path.orEmpty().trimEnd('/')
            if (path != "/callback") return null

            val queryParams = parseFormParams(uri.rawQuery)
            val fragmentParams = parseFormParams(uri.rawFragment)
            val allKeys = (queryParams.keys + fragmentParams.keys).map { it.lowercase() }
            if (allKeys.any { it in forbiddenTokenKeys }) {
                return OAuthCallbackPayload(
                    exchangeCode = null,
                    appState = queryParams["app_state"] ?: queryParams["state"],
                    errorCode = "OAUTH_UNSAFE_CALLBACK",
                    errorDescription = "Callback URL must not carry long-lived tokens",
                    rejectedForUnsafeTokenInUrl = true
                )
            }

            val exchangeCode = (queryParams["exchange_code"] ?: queryParams["exchangeCode"])
                ?.takeIf { it.isNotBlank() }
            val appState = (queryParams["app_state"] ?: queryParams["appState"] ?: queryParams["state"])
                ?.takeIf { it.isNotBlank() }
            val errorCode = (queryParams["error"] ?: queryParams["auth_error"] ?: queryParams["code"])
                ?.takeIf { it.isNotBlank() }
            val errorDescription = (queryParams["error_description"] ?: queryParams["message"])
                ?.takeIf { it.isNotBlank() }

            return OAuthCallbackPayload(
                exchangeCode = exchangeCode,
                appState = appState,
                errorCode = errorCode,
                errorDescription = errorDescription,
                rejectedForUnsafeTokenInUrl = false
            )
        }

        private fun parseFormParams(raw: String?): Map<String, String> {
            if (raw.isNullOrBlank()) return emptyMap()
            val out = linkedMapOf<String, String>()
            for (pair in raw.split('&')) {
                if (pair.isBlank()) continue
                val eq = pair.indexOf('=')
                val rawKey = if (eq >= 0) pair.substring(0, eq) else pair
                val rawValue = if (eq >= 0) pair.substring(eq + 1) else ""
                val key = runCatching { URLDecoder.decode(rawKey, "UTF-8") }.getOrDefault(rawKey)
                val value = runCatching { URLDecoder.decode(rawValue, "UTF-8") }.getOrDefault(rawValue)
                if (key.isNotEmpty() && key !in out) out[key] = value
            }
            return out
        }
    }
}

internal sealed class BotArkDeepLink {
    data class Pair(val rawUri: String) : BotArkDeepLink()
    data class OAuthCallback(val rawUri: String) : BotArkDeepLink()
    data object Unknown : BotArkDeepLink()
}

internal fun classifyBotArkDeepLink(rawUri: String?): BotArkDeepLink {
    if (rawUri.isNullOrBlank()) return BotArkDeepLink.Unknown
    val trimmed = rawUri.trim()
    val uri = runCatching { URI(trimmed) }.getOrNull() ?: return BotArkDeepLink.Unknown
    if (!uri.scheme.equals("botark", ignoreCase = true)) return BotArkDeepLink.Unknown
    return when {
        uri.host.equals("pair", ignoreCase = true) -> BotArkDeepLink.Pair(trimmed)
        uri.host.equals("auth", ignoreCase = true) &&
            uri.path.orEmpty().trimEnd('/') == "/callback" -> BotArkDeepLink.OAuthCallback(trimmed)
        else -> BotArkDeepLink.Unknown
    }
}

internal fun normalizeHubEndpointUrl(raw: String, allowLoopback: Boolean = BuildConfig.DEBUG): String {
    val trimmed = raw.trim().trimEnd('/')
    require(trimmed.isNotBlank()) { "服务器地址不能为空" }
    val url = trimmed.toHttpUrl()
    val loopbackAllowed = allowLoopback && url.host == "127.0.0.1"
    require(safeUrl(url, loopbackAllowed) && url.encodedPath == "/" && url.query == null) {
        "仅支持合法 HTTPS 服务器地址（不能包含路径、查询参数或凭据）"
    }
    val defaultPort = (url.isHttps && url.port == 443) || (!url.isHttps && url.port == 80)
    return if (defaultPort) "${url.scheme}://${url.host}" else "${url.scheme}://${url.host}:${url.port}"
}

internal fun canonicalizeAuthErrorCode(rawCode: String?, status: Int? = null): HubAuthErrorCode {
    val normalized = rawCode?.trim()?.lowercase()?.replace(Regex("[\\s-]+"), "_").orEmpty()
    return when (normalized) {
        "user_disabled", "account_disabled", "account_suspended" -> HubAuthErrorCode.USER_DISABLED
        "account_pending", "user_pending" -> HubAuthErrorCode.ACCOUNT_PENDING
        "must_change_password", "password_change_required" -> HubAuthErrorCode.MUST_CHANGE_PASSWORD
        "invitation_required", "invite_required", "registration_closed",
        "self_registration_disabled", "signup_disabled",
        "oauth_user_not_authorized", "oauth_not_authorized", "oauth_unknown_user" ->
            HubAuthErrorCode.INVITATION_REQUIRED
        "account_exists_explicit_link_required", "account_takeover_blocked",
        "email_already_registered", "oauth_email_conflict", "explicit_link_required",
        "verified_email_required", "email_not_verified" ->
            HubAuthErrorCode.ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED
        "invite_invalid", "invite_not_found" -> HubAuthErrorCode.INVITE_INVALID
        "invite_expired" -> HubAuthErrorCode.INVITE_EXPIRED
        "invite_exhausted", "invite_max_uses_reached" -> HubAuthErrorCode.INVITE_EXHAUSTED
        "invite_revoked" -> HubAuthErrorCode.INVITE_REVOKED
        "device_revoked", "credential_revoked", "force_logout", "session_revoked" ->
            HubAuthErrorCode.DEVICE_REVOKED
        "oauth_disabled", "oauth_provider_disabled", "external_auth_disabled" ->
            HubAuthErrorCode.OAUTH_DISABLED
        "oauth_state_invalid", "invalid_state", "state_mismatch" -> HubAuthErrorCode.OAUTH_STATE_INVALID
        "oauth_pkce_mismatch", "pkce_mismatch", "invalid_grant" -> HubAuthErrorCode.OAUTH_PKCE_MISMATCH
        "oauth_unsafe_callback" -> HubAuthErrorCode.OAUTH_UNSAFE_CALLBACK
        "invalid_credentials", "wrong_password" -> HubAuthErrorCode.INVALID_CREDENTIALS
        "rate_limited", "too_many_requests" -> HubAuthErrorCode.RATE_LIMITED
        "admin_required" -> HubAuthErrorCode.ADMIN_REQUIRED
        "last_login_method", "cannot_unlink_last_auth_method" -> HubAuthErrorCode.LAST_LOGIN_METHOD
        "forbidden" -> HubAuthErrorCode.FORBIDDEN
        "unauthorized" -> HubAuthErrorCode.UNAUTHORIZED
        else -> when (status) {
            429 -> HubAuthErrorCode.RATE_LIMITED
            403 -> HubAuthErrorCode.FORBIDDEN
            401 -> HubAuthErrorCode.UNAUTHORIZED
            else -> HubAuthErrorCode.UNKNOWN
        }
    }
}

internal fun describeHubAuthError(
    code: HubAuthErrorCode,
    fallbackMessage: String? = null,
    status: Int? = null
): AuthErrorMessage = when (code) {
    HubAuthErrorCode.USER_DISABLED -> AuthErrorMessage(
        code,
        "账号已被停用",
        "管理员已停用此账号，当前服务器本地凭据、缓存与待发队列已清退，请联系管理员核实。"
    )
    HubAuthErrorCode.ACCOUNT_PENDING -> AuthErrorMessage(
        code,
        "账号待激活",
        "该账号尚未激活，请使用管理员提供的临时密码登录改密，或凭有效邀请码完成激活。"
    )
    HubAuthErrorCode.MUST_CHANGE_PASSWORD -> AuthErrorMessage(
        code,
        "必须先修改密码",
        "该账号需完成首次改密或密码重置后才可进入会话列表。"
    )
    HubAuthErrorCode.INVITATION_REQUIRED -> AuthErrorMessage(
        code,
        "需要管理员邀请",
        "当前服务器未开放自助注册，外部账号或新用户须凭管理员有效邀请码授权后方可加入。"
    )
    HubAuthErrorCode.ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED -> AuthErrorMessage(
        code,
        "需先原方式登录后显式绑定",
        "该邮箱已关联现有账号，系统禁止按同名邮箱自动合并或接管，请先用原密码登录并在账号安全设置中显式绑定。"
    )
    HubAuthErrorCode.INVITE_INVALID -> AuthErrorMessage(
        code,
        "邀请码无效",
        "无法识别该邀请码或邮箱不匹配，请核对后重试或向管理员重新索取。"
    )
    HubAuthErrorCode.INVITE_EXPIRED -> AuthErrorMessage(
        code,
        "邀请码已过期",
        "该管理员邀请码已超过有效期，请联系管理员重新生成。"
    )
    HubAuthErrorCode.INVITE_EXHAUSTED -> AuthErrorMessage(
        code,
        "邀请码次数已耗尽",
        "该邀请码已达到最大使用次数上限，请联系管理员获取新邀请码。"
    )
    HubAuthErrorCode.INVITE_REVOKED -> AuthErrorMessage(
        code,
        "邀请码已被撤销",
        "管理员已撤销此邀请码，无法继续用于激活账号。"
    )
    HubAuthErrorCode.DEVICE_REVOKED -> AuthErrorMessage(
        code,
        "设备授权已撤销",
        "该设备会话已被撤销或管理员已强制下线，已清退当前账号本机数据，请重新登录或配对。"
    )
    HubAuthErrorCode.OAUTH_DISABLED -> AuthErrorMessage(
        code,
        "外部 OAuth 登录已关闭",
        "当前服务器未开启该外部登录方式，请使用邮箱或旧用户名 + 密码登录。"
    )
    HubAuthErrorCode.OAUTH_STATE_INVALID -> AuthErrorMessage(
        code,
        "OAuth 登录状态校验失败",
        "回调 state 不匹配、已过期或已使用，已拦截本次登录，请重新发起授权。"
    )
    HubAuthErrorCode.OAUTH_PKCE_MISMATCH -> AuthErrorMessage(
        code,
        "OAuth PKCE 校验失败",
        "授权交换校验未通过，未签发任何凭据，请重新登录。"
    )
    HubAuthErrorCode.OAUTH_UNSAFE_CALLBACK -> AuthErrorMessage(
        code,
        "回调链接包含不安全参数",
        "客户端拒绝从回调链接直接接收长效令牌，仅允许短时单次交换码。"
    )
    HubAuthErrorCode.INVALID_CREDENTIALS -> AuthErrorMessage(
        code,
        "账号或密码不正确",
        "请核对邮箱 / 旧用户名与密码后重试。"
    )
    HubAuthErrorCode.RATE_LIMITED -> AuthErrorMessage(
        code,
        "请求过于频繁",
        "已触发登录速率限制保护，请稍后再试。"
    )
    HubAuthErrorCode.ADMIN_REQUIRED -> AuthErrorMessage(
        code,
        "需要管理员权限",
        "当前账号无权执行管理员操作。"
    )
    HubAuthErrorCode.LAST_LOGIN_METHOD -> AuthErrorMessage(
        code,
        "禁止移除最后一种登录方式",
        "当前账号未设置密码或仅剩唯一登录方式，无法执行该操作。"
    )
    HubAuthErrorCode.FORBIDDEN -> AuthErrorMessage(
        code,
        "权限不足",
        fallbackMessage?.takeIf { it.isNotBlank() } ?: "当前账号无权执行该操作（HTTP 403）。"
    )
    HubAuthErrorCode.UNAUTHORIZED -> AuthErrorMessage(
        code,
        "认证失败",
        fallbackMessage?.takeIf { it.isNotBlank() } ?: "请检查账号凭据或重新登录服务器。"
    )
    HubAuthErrorCode.UNKNOWN -> AuthErrorMessage(
        code,
        "请求失败",
        fallbackMessage?.takeIf { it.isNotBlank() }
            ?: "服务器返回异常状态${status?.let { "（HTTP $it）" }.orEmpty()}。"
    )
}

internal object HubOAuthPkce {
    private val defaultRandom = SecureRandom()

    fun generateRandomToken(byteCount: Int = 32, random: SecureRandom = defaultRandom): String {
        require(byteCount >= 16)
        val bytes = ByteArray(byteCount)
        random.nextBytes(bytes)
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    }

    fun s256Challenge(verifier: String): String {
        require(verifier.length in 43..128) { "PKCE verifier length must be 43..128" }
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(verifier.toByteArray(Charsets.US_ASCII))
        return Base64.getUrlEncoder().withoutPadding().encodeToString(digest)
    }

    fun constantTimeEquals(a: String, b: String): Boolean {
        if (a.isEmpty() || b.isEmpty()) return false
        return MessageDigest.isEqual(a.toByteArray(Charsets.UTF_8), b.toByteArray(Charsets.UTF_8))
    }

    fun buildStartUrl(
        endpointUrl: String,
        provider: OAuthProvider,
        appState: String,
        appCodeChallenge: String,
        inviteToken: String? = null,
        redirectUri: String = OAUTH_CALLBACK_URI,
        allowLoopback: Boolean = BuildConfig.DEBUG
    ): String {
        require(appState.isNotBlank() && appCodeChallenge.isNotBlank())
        val normalized = normalizeHubEndpointUrl(endpointUrl, allowLoopback)
        val urlBuilder = normalized.toHttpUrl().newBuilder()
            .addPathSegments("api/hub/v1/auth/oauth")
            .addPathSegment(provider.id)
            .addPathSegment("start")
            .addQueryParameter("clientKind", "android")
            .addQueryParameter("redirectUri", redirectUri)
            .addQueryParameter("appState", appState)
            .addQueryParameter("appCodeChallenge", appCodeChallenge)
            .addQueryParameter("appCodeChallengeMethod", "S256")
        inviteToken?.trim()?.takeIf { it.isNotEmpty() }?.let {
            urlBuilder.addQueryParameter("invite", it)
        }
        val built = urlBuilder.build()
        require(safeUrl(built, allowLoopback && built.host == "127.0.0.1")) { "Unsafe OAuth start URL" }
        return built.toString()
    }
}

internal object HubAuthCoordinator {
    private fun probeProfile(endpointUrl: String): HubProfile =
        HubProfile("_probe", "_probe", "Discovery", endpointUrl)

    fun discover(
        rawEndpointUrl: String,
        version: String,
        port: HubPort,
        now: () -> Long = System::currentTimeMillis,
        allowLoopback: Boolean = BuildConfig.DEBUG
    ): HubDiscoveryResult {
        val endpointUrl = normalizeHubEndpointUrl(rawEndpointUrl, allowLoopback)
        val probe = probeProfile(endpointUrl)
        val start = now()
        val hello = port.requestAt(probe, "health", null, null, null, start)
        val protocol = hello.string("protocolVersion").orEmpty()
        val hubId = hello.string("hubId").orEmpty()
        val minimum = hello.string("minClientVersion").orEmpty()
        val compatible = protocol == PROTOCOL &&
            hubId.isNotBlank() &&
            minimum.isNotBlank() &&
            runCatching { versionNumber(minimum) <= versionNumber(version) }.getOrDefault(false)
        var offset = 0L
        var serverTime = start
        var build = HubBuild()
        if (compatible) {
            serverTime = hello.getValue("serverTimeMs").jsonPrimitive.long
            offset = serverTime - start
            if (offset !in -60_000L..60_000L || serverTime - now() !in -60_000L..60_000L) {
                throw ClockSkew()
            }
            build = HubBuild(
                hello.string("runtime"),
                hello.string("hubVersion"),
                hello.string("buildCommit"),
                hello.string("builtAt")
            )
        }
        val methods = fetchMethodsWithFallback(probe, hello, port, now() + offset)
        return HubDiscoveryResult(
            endpointUrl = endpointUrl,
            hubId = hubId,
            protocolVersion = protocol,
            minClientVersion = minimum,
            serverTimeMs = serverTime,
            clockOffsetMs = offset,
            compatible = compatible,
            build = build,
            methods = methods,
            latencyMs = (now() - start).coerceAtLeast(0L),
            publicOrigin = if (compatible) trustedOrigin(hello.string("publicOrigin")) else null
        )
    }

    internal fun fetchMethodsWithFallback(
        profile: HubProfile,
        healthFallback: JsonObject?,
        port: HubPort,
        serverNowMs: Long
    ): HubAuthMethods {
        return try {
            val payload = port.requestAt(profile, "auth/methods", null, null, null, serverNowMs)
            HubAuthMethods.parse(payload)
        } catch (e: HubRejected) {
            if (e.status in setOf(404, 405, 501)) {
                healthFallback?.let { HubAuthMethods.parse(it) } ?: HubAuthMethods()
            } else {
                throw e
            }
        }
    }

    fun loginWithPasswordUrlFirst(
        rawEndpointUrl: String,
        identifier: String,
        password: String,
        version: String,
        port: HubPort,
        displayNameHint: String = "",
        workspace: String? = null,
        attachments: Boolean = false,
        deviceName: String = "BotArk Android",
        now: () -> Long = System::currentTimeMillis,
        allowLoopback: Boolean = BuildConfig.DEBUG,
        bindClient: (HubProfile, HubState) -> HubClient
    ): HubClient {
        val trimmedId = identifier.trim()
        require(trimmedId.isNotBlank() && password.isNotBlank()) { "请输入邮箱/用户名和密码" }
        val discovery = discover(rawEndpointUrl, version, port, now, allowLoopback)
        check(discovery.compatible) { "服务器身份或协议版本不兼容，需升级（最低 ${discovery.minClientVersion.ifBlank { "未知" }}）" }
        val probe = probeProfile(discovery.endpointUrl)
        val requestServerNow = now() + discovery.clockOffsetMs
        val response = port.requestAt(probe, "auth/login", null, buildJsonObject {
            put("username", trimmedId)
            if ('@' in trimmedId) put("email", trimmedId.lowercase())
            put("password", password)
            put("deviceName", deviceName)
            put("platform", "android")
            putJsonArray("requestedScopes") {
                add("sync:read")
                add("sync:write")
                add("device:manage")
                if (attachments) add("attachment:read")
            }
        }, null, requestServerNow)
        val responseServerNow = now() + discovery.clockOffsetMs
        return bindAuthSessionResponse(
            discovery = discovery,
            response = response,
            displayNameHint = displayNameHint,
            workspace = workspace,
            serverNowMs = responseServerNow,
            bindClient = bindClient
        )
    }

    fun registerWithInviteUrlFirst(
        rawEndpointUrl: String,
        inviteToken: String,
        email: String,
        password: String,
        version: String,
        port: HubPort,
        displayName: String = "",
        username: String? = null,
        workspace: String? = null,
        attachments: Boolean = false,
        deviceName: String = "BotArk Android",
        now: () -> Long = System::currentTimeMillis,
        allowLoopback: Boolean = BuildConfig.DEBUG,
        bindClient: (HubProfile, HubState) -> HubClient
    ): HubClient {
        val trimmedInvite = inviteToken.trim()
        val trimmedEmail = email.trim().lowercase()
        require(trimmedInvite.isNotBlank() && trimmedEmail.isNotBlank() && password.isNotBlank()) {
            "请完整填写邀请码、邮箱与密码"
        }
        val discovery = discover(rawEndpointUrl, version, port, now, allowLoopback)
        check(discovery.compatible) { "服务器身份或协议版本不兼容，需升级（最低 ${discovery.minClientVersion.ifBlank { "未知" }}）" }
        val probe = probeProfile(discovery.endpointUrl)
        val requestServerNow = now() + discovery.clockOffsetMs
        val regResponse = port.requestAt(probe, "auth/register", null, buildJsonObject {
            put("inviteToken", trimmedInvite)
            put("email", trimmedEmail)
            put("password", password)
            displayName.trim().takeIf { it.isNotEmpty() }?.let { put("displayName", it) }
            username?.trim()?.takeIf { it.isNotEmpty() }?.let { put("username", it) }
        }, null, requestServerNow)
        if ("device" in regResponse && "accessToken" in regResponse) {
            val responseServerNow = now() + discovery.clockOffsetMs
            return bindAuthSessionResponse(
                discovery = discovery,
                response = regResponse,
                displayNameHint = displayName,
                workspace = workspace,
                serverNowMs = responseServerNow,
                bindClient = bindClient
            )
        }
        val regUser = HubAuthUser.fromJson(regResponse["user"] as? JsonObject)
        val loginId = regUser?.preferredIdentifier?.takeIf { it.isNotBlank() } ?: trimmedEmail
        return loginWithPasswordUrlFirst(
            rawEndpointUrl = discovery.endpointUrl,
            identifier = loginId,
            password = password,
            version = version,
            port = port,
            displayNameHint = displayName.ifBlank { regUser?.displayName.orEmpty() },
            workspace = workspace,
            attachments = attachments,
            deviceName = deviceName,
            now = now,
            allowLoopback = allowLoopback,
            bindClient = bindClient
        )
    }

    fun beginOAuth(
        discovery: HubDiscoveryResult,
        provider: OAuthProvider,
        store: PendingOAuthStore,
        inviteToken: String? = null,
        attachments: Boolean = false,
        displayNameHint: String = "",
        workspace: String? = null,
        now: () -> Long = System::currentTimeMillis,
        random: SecureRandom = SecureRandom(),
        allowLoopback: Boolean = BuildConfig.DEBUG
    ): String {
        if (provider !in discovery.methods.enabledOAuthProviders) {
            throw HubAuthRejected(
                status = 404,
                authCode = HubAuthErrorCode.OAUTH_DISABLED,
                rawCode = "OAUTH_DISABLED",
                errorMessage = "外部 OAuth 登录未开启"
            )
        }
        val appState = HubOAuthPkce.generateRandomToken(32, random)
        val verifier = HubOAuthPkce.generateRandomToken(32, random)
        val challenge = HubOAuthPkce.s256Challenge(verifier)
        val pending = PendingOAuthState(
            endpointUrl = discovery.endpointUrl,
            hubId = discovery.hubId,
            provider = provider.id,
            appState = appState,
            appCodeVerifier = verifier,
            createdAtMs = now(),
            requestAttachments = attachments,
            displayNameHint = displayNameHint.trim(),
            workspace = workspace
        )
        store.save(pending)
        return HubOAuthPkce.buildStartUrl(
            endpointUrl = discovery.endpointUrl,
            provider = provider,
            appState = appState,
            appCodeChallenge = challenge,
            inviteToken = inviteToken,
            allowLoopback = allowLoopback
        )
    }

    fun completeOAuthCallback(
        rawUri: String,
        store: PendingOAuthStore,
        version: String,
        port: HubPort,
        deviceName: String = "BotArk Android",
        now: () -> Long = System::currentTimeMillis,
        allowLoopback: Boolean = BuildConfig.DEBUG,
        bindClient: (HubProfile, HubState) -> HubClient
    ): HubClient {
        val payload = OAuthCallbackPayload.parse(rawUri)
            ?: throw HubAuthRejected(400, HubAuthErrorCode.OAUTH_STATE_INVALID, "OAUTH_STATE_INVALID", "无效的 OAuth 回调地址")
        val checkNow = now()
        if (payload.rejectedForUnsafeTokenInUrl) {
            // Only consume pending state when the unsafe callback carries our matching appState;
            // forged unsafe-token Intents with wrong/missing state must not abort an in-flight login.
            payload.appState?.takeIf { it.isNotBlank() }?.let { store.consumeIfMatches(it, checkNow) }
            throw HubAuthRejected(400, HubAuthErrorCode.OAUTH_UNSAFE_CALLBACK, "OAUTH_UNSAFE_CALLBACK", payload.errorDescription)
        }
        val incomingState = payload.appState
        if (incomingState.isNullOrBlank()) {
            val existing = store.load()
            if (existing == null || existing.isExpired(checkNow)) {
                if (existing != null) store.clear()
                throw HubAuthRejected(401, HubAuthErrorCode.OAUTH_STATE_INVALID, "OAUTH_STATE_INVALID", "OAuth 登录状态已过期或不存在，请重新发起")
            }
            throw HubAuthRejected(401, HubAuthErrorCode.OAUTH_STATE_INVALID, "OAUTH_STATE_INVALID", "OAuth state 校验失败，已拦截回调")
        }
        val pending = when (val consumed = store.consumeIfMatches(incomingState, checkNow)) {
            is PendingOAuthConsumeResult.Matched -> consumed.state
            PendingOAuthConsumeResult.MissingOrExpired ->
                throw HubAuthRejected(401, HubAuthErrorCode.OAUTH_STATE_INVALID, "OAUTH_STATE_INVALID", "OAuth 登录状态已过期或不存在，请重新发起")
            PendingOAuthConsumeResult.StateMismatch ->
                throw HubAuthRejected(401, HubAuthErrorCode.OAUTH_STATE_INVALID, "OAUTH_STATE_INVALID", "OAuth state 校验失败，已拦截回调")
        }
        if (!payload.errorCode.isNullOrBlank()) {
            val mapped = canonicalizeAuthErrorCode(payload.errorCode, 403)
            throw HubAuthRejected(403, mapped, payload.errorCode, payload.errorDescription)
        }
        val exchangeCode = payload.exchangeCode
            ?: throw HubAuthRejected(400, HubAuthErrorCode.OAUTH_STATE_INVALID, "OAUTH_STATE_INVALID", "缺少一次性交换码 exchange_code")

        val discovery = discover(pending.endpointUrl, version, port, now, allowLoopback)
        check(discovery.compatible && discovery.hubId == pending.hubId) {
            "服务器身份不匹配或版本不兼容"
        }
        val probe = probeProfile(discovery.endpointUrl)
        val requestServerNow = now() + discovery.clockOffsetMs
        val response = port.requestAt(probe, "auth/oauth/exchange", null, buildJsonObject {
            put("exchangeCode", exchangeCode)
            put("appCodeVerifier", pending.appCodeVerifier)
            put("provider", pending.provider)
            put("deviceName", deviceName)
            put("platform", "android")
            putJsonArray("requestedScopes") {
                add("sync:read")
                add("sync:write")
                add("device:manage")
                if (pending.requestAttachments) add("attachment:read")
            }
        }, null, requestServerNow)
        val responseServerNow = now() + discovery.clockOffsetMs
        return bindAuthSessionResponse(
            discovery = discovery,
            response = response,
            displayNameHint = pending.displayNameHint,
            workspace = pending.workspace,
            serverNowMs = responseServerNow,
            bindClient = bindClient
        )
    }

    internal fun bindAuthSessionResponse(
        discovery: HubDiscoveryResult,
        response: JsonObject,
        displayNameHint: String,
        workspace: String?,
        serverNowMs: Long,
        bindClient: (HubProfile, HubState) -> HubClient
    ): HubClient {
        response.string("hubId")?.let { require(it == discovery.hubId) { "Hub ID mismatch" } }
        val user = HubAuthUser.fromJson(response["user"] as? JsonObject)
        val device = response.getValue("device").jsonObject
        val accountId = device.field("accountId")
        if (user != null) require(user.accountId == accountId) { "Account ID mismatch" }
        val alias = displayNameHint.trim()
            .ifBlank { user?.displayName?.takeIf { it.isNotBlank() } ?: user?.preferredIdentifier ?: accountId }
        val profile = HubProfile(
            hubId = discovery.hubId,
            accountId = accountId,
            displayName = alias,
            endpointUrl = discovery.endpointUrl,
            workspace = workspace?.trim()?.takeIf { it.isNotEmpty() }
        )
        val grant = parseValidatedGrant(response, profile, previous = null, serverNowMs = serverNowMs)
        val mustChangePassword = user?.mustChangePassword == true ||
            response["mustChangePassword"]?.jsonPrimitive?.booleanOrNull == true
        val state = HubState(
            profile = profile,
            grant = grant,
            user = user,
            mustChangePassword = mustChangePassword,
            publicOrigin = discovery.publicOrigin
        )
        return bindClient(profile, state)
    }
}

internal fun parseValidatedGrant(
    data: JsonObject,
    profile: HubProfile,
    previous: Grant?,
    serverNowMs: Long
): Grant {
    data.checkOwner(profile)
    val device = data.getValue("device").jsonObject
    require(device.field("accountId") == profile.accountId)
    val scopes = (device["scopes"] as? JsonArray).orEmpty()
    val grant = Grant(
        deviceId = device.field("deviceId"),
        fingerprint = device.field("deviceKeyFingerprint"),
        token = data.field("accessToken"),
        refresh = data.field("refreshToken"),
        expires = device.field("accessExpiresAtMs").toLong(),
        attachmentRead = JsonPrimitive("attachment:read") in scopes,
        syncWrite = JsonPrimitive("sync:write") in scopes,
        deviceManage = JsonPrimitive("device:manage") in scopes
    )
    val issued = device.field(if (previous == null) "createdAtMs" else "lastSeenAtMs").toLong()
    require(grant.expires - issued in 1..900_000)
    require(grant.expires - serverNowMs in 1..900_000 && grant.token.isNotBlank() && grant.refresh.isNotBlank())
    require(grant.deviceId.isNotBlank() && grant.fingerprint.isNotBlank())
    if (previous != null) {
        require(grant.deviceId == previous.deviceId && grant.fingerprint == previous.fingerprint)
    }
    return grant
}
