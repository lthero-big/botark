import Foundation

// MARK: - OAuth Provider & Registration Policy

public enum HubOAuthProvider: String, Codable, CaseIterable, Hashable, Identifiable, Sendable {
    case google
    case github

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .google: return "Google"
        case .github: return "GitHub"
        }
    }

    public var symbolName: String {
        switch self {
        case .google: return "g.circle.fill"
        case .github: return "chevron.left.forwardslash.chevron.right"
        }
    }

    /// Parses backend provider declarations (either raw string or `{ id/provider, enabled }`).
    public static func normalizeList(_ raw: Any?) -> [HubOAuthProvider] {
        guard let array = raw as? [Any] else { return [] }
        var seen = Set<HubOAuthProvider>()
        var result: [HubOAuthProvider] = []
        for item in array {
            let rawName: String?
            let enabled: Bool
            if let str = item as? String {
                rawName = str
                enabled = true
            } else if let obj = item as? [String: Any] {
                rawName = (obj["id"] as? String) ?? (obj["provider"] as? String)
                enabled = (obj["enabled"] as? Bool) ?? true
            } else {
                rawName = nil
                enabled = false
            }
            guard enabled,
                  let normalized = rawName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                  let provider = HubOAuthProvider(rawValue: normalized),
                  seen.insert(provider).inserted
            else {
                continue
            }
            result.append(provider)
        }
        return result
    }
}

public enum HubRegistrationPolicy: String, Codable, Equatable, Hashable, Sendable {
    case closed = "closed"
    case inviteOnly = "invite_only"
    case approvalRequired = "approval_required"
    case open = "open"
    case unknown = "unknown"

    public init(wireValue: String?) {
        let normalized = wireValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        switch normalized {
        case "closed": self = .closed
        case "invite_only", "inviteonly": self = .inviteOnly
        case "approval_required": self = .approvalRequired
        case "open": self = .open
        default: self = .unknown
        }
    }

    public var localizedLabel: String {
        switch self {
        case .closed: return "已关闭注册"
        case .inviteOnly: return "仅管理员邀请"
        case .approvalRequired: return "需管理员审批"
        case .open: return "开放注册"
        case .unknown: return "未知策略"
        }
    }
}

public struct HubAuthMethodsInfo: Codable, Equatable, Sendable {
    public let passwordEnabled: Bool
    public let selfRegistrationEnabled: Bool
    public let registrationPolicy: HubRegistrationPolicy
    public let oauthProviders: [HubOAuthProvider]
    public let source: String

    public var oauthEnabled: Bool { !oauthProviders.isEmpty }

    public init(
        passwordEnabled: Bool = true,
        selfRegistrationEnabled: Bool = false,
        registrationPolicy: HubRegistrationPolicy = .inviteOnly,
        oauthProviders: [HubOAuthProvider] = [],
        source: String = "auth_methods"
    ) {
        self.passwordEnabled = passwordEnabled
        self.selfRegistrationEnabled = selfRegistrationEnabled
        self.registrationPolicy = registrationPolicy
        self.oauthProviders = oauthProviders
        self.source = source
    }
}

// MARK: - User View & Account Authorization State

public enum HubUserRole: String, Codable, Equatable, Hashable, Sendable {
    case admin
    case member

    public init(wireValue: String?) {
        let normalized = wireValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        self = (normalized == "admin") ? .admin : .member
    }
}

public enum HubUserStatus: String, Codable, Equatable, Hashable, Sendable {
    case active
    case pending
    case disabled

    public init(wireValue: String?, disabledFlag: Bool? = nil) {
        if let raw = wireValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !raw.isEmpty {
            switch raw {
            case "active": self = .active
            case "pending": self = .pending
            case "disabled", "suspended": self = .disabled
            default: self = (disabledFlag == true) ? .disabled : .active
            }
            return
        }
        self = (disabledFlag == true) ? .disabled : .active
    }
}

public struct HubUserView: Codable, Equatable, Sendable {
    public let userId: String
    public let username: String
    public let email: String?
    public let emailVerified: Bool
    public let displayName: String
    public let tenantId: String
    public let accountId: String
    public let role: HubUserRole
    public let status: HubUserStatus
    public var mustChangePassword: Bool
    public let createdAtMs: Int64?
    public let lastLoginAtMs: Int64?

    public var isDisabled: Bool { status == .disabled }
    public var isPending: Bool { status == .pending }

    public init(
        userId: String,
        username: String,
        email: String? = nil,
        emailVerified: Bool = false,
        displayName: String,
        tenantId: String,
        accountId: String,
        role: HubUserRole = .member,
        status: HubUserStatus = .active,
        mustChangePassword: Bool = false,
        createdAtMs: Int64? = nil,
        lastLoginAtMs: Int64? = nil
    ) {
        self.userId = userId
        self.username = username
        self.email = email
        self.emailVerified = emailVerified
        self.displayName = displayName
        self.tenantId = tenantId
        self.accountId = accountId
        self.role = role
        self.status = status
        self.mustChangePassword = mustChangePassword
        self.createdAtMs = createdAtMs
        self.lastLoginAtMs = lastLoginAtMs
    }

    public static func parse(from obj: [String: Any], fallbackAccountId: String? = nil) -> HubUserView? {
        guard let userId = obj["userId"] as? String, !userId.isEmpty else { return nil }
        let username = (obj["username"] as? String) ?? (obj["email"] as? String) ?? userId
        let accountId = (obj["accountId"] as? String) ?? fallbackAccountId ?? ""
        guard !accountId.isEmpty else { return nil }
        let displayName = (obj["displayName"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? username
        let tenantId = (obj["tenantId"] as? String) ?? "default"
        let role = HubUserRole(wireValue: obj["role"] as? String)
        let status = HubUserStatus(
            wireValue: obj["status"] as? String,
            disabledFlag: obj["disabled"] as? Bool
        )
        let mustChange = (obj["mustChangePassword"] as? Bool) ?? false
        let email = (obj["email"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let emailVerified = (obj["emailVerified"] as? Bool) ?? false
        return HubUserView(
            userId: userId,
            username: username,
            email: email,
            emailVerified: emailVerified,
            displayName: displayName,
            tenantId: tenantId,
            accountId: accountId,
            role: role,
            status: status,
            mustChangePassword: mustChange,
            createdAtMs: (obj["createdAtMs"] as? NSNumber)?.int64Value,
            lastLoginAtMs: (obj["lastLoginAtMs"] as? NSNumber)?.int64Value
        )
    }
}

public enum HubAccountAuthState: Equatable, Sendable {
    case unauthenticated
    case authenticated(HubUserView?)
    case mustChangePassword(HubUserView)
    case restricted(HubAuthErrorDescriptor)

    public var blocksWorkspaceAccess: Bool {
        switch self {
        case .authenticated: return false
        case .unauthenticated, .mustChangePassword, .restricted: return true
        }
    }
}

// MARK: - Canonical Restricted Auth Error Mapping (RHEA-721 / RHEA-722 / RHEA-723)

public enum HubAuthErrorCode: String, Codable, CaseIterable, Hashable, Sendable {
    case userDisabled = "USER_DISABLED"
    case accountPending = "ACCOUNT_PENDING"
    case mustChangePassword = "MUST_CHANGE_PASSWORD"
    case invitationRequired = "INVITATION_REQUIRED"
    case accountExistsExplicitLinkRequired = "ACCOUNT_EXISTS_EXPLICIT_LINK_REQUIRED"
    case inviteInvalid = "INVITE_INVALID"
    case inviteExpired = "INVITE_EXPIRED"
    case inviteExhausted = "INVITE_EXHAUSTED"
    case inviteRevoked = "INVITE_REVOKED"
    case deviceRevoked = "DEVICE_REVOKED"
    case oauthDisabled = "OAUTH_DISABLED"
    case oauthStateInvalid = "OAUTH_STATE_INVALID"
    case oauthPkceMismatch = "OAUTH_PKCE_MISMATCH"
    case oauthRedirectInvalid = "OAUTH_REDIRECT_INVALID"
    case verifiedEmailRequired = "VERIFIED_EMAIL_REQUIRED"
    case registrationClosed = "REGISTRATION_CLOSED"
    case adminRequired = "ADMIN_REQUIRED"
    case lastAdmin = "LAST_ADMIN"
    case lastLoginMethod = "LAST_LOGIN_METHOD"
    case invalidCredentials = "INVALID_CREDENTIALS"
    case rateLimited = "RATE_LIMITED"
    case unauthorized = "UNAUTHORIZED"
    case unknown = "UNKNOWN"

    public var requiresDomainWipe: Bool {
        switch self {
        case .userDisabled, .deviceRevoked:
            return true
        default:
            return false
        }
    }

    public static func canonicalize(rawCode: String?, status: Int? = nil) -> HubAuthErrorCode {
        let normalized = (rawCode ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "-", with: "_")
            .replacingOccurrences(of: " ", with: "_")

        switch normalized {
        case "user_disabled", "account_disabled", "account_suspended":
            return .userDisabled
        case "account_pending", "user_pending":
            return .accountPending
        case "must_change_password", "password_change_required":
            return .mustChangePassword
        case "invitation_required", "invite_required",
             "oauth_user_not_authorized", "oauth_not_authorized",
             "oauth_unknown_user", "oauth_access_denied_uninvited":
            return .invitationRequired
        case "account_exists_explicit_link_required", "account_takeover_blocked",
             "account_exists", "email_already_registered",
             "oauth_email_conflict", "explicit_link_required":
            return .accountExistsExplicitLinkRequired
        case "invite_invalid", "invite_not_found":
            return .inviteInvalid
        case "invite_expired":
            return .inviteExpired
        case "invite_exhausted", "invite_max_uses_reached":
            return .inviteExhausted
        case "invite_revoked":
            return .inviteRevoked
        case "device_revoked", "credential_revoked", "force_logout", "token_revoked":
            return .deviceRevoked
        case "oauth_disabled", "oauth_provider_disabled", "external_auth_disabled":
            return .oauthDisabled
        case "oauth_state_invalid":
            return .oauthStateInvalid
        case "oauth_pkce_mismatch":
            return .oauthPkceMismatch
        case "oauth_redirect_invalid":
            return .oauthRedirectInvalid
        case "verified_email_required", "email_not_verified":
            return .verifiedEmailRequired
        case "registration_closed", "self_registration_disabled", "signup_disabled":
            return .registrationClosed
        case "admin_required":
            return .adminRequired
        case "last_admin", "last_admin_protected", "cannot_disable_last_admin":
            return .lastAdmin
        case "last_login_method", "cannot_unlink_last_auth_method", "last_identity":
            return .lastLoginMethod
        case "invalid_credentials", "wrong_password":
            return .invalidCredentials
        case "rate_limited":
            return .rateLimited
        case "unauthorized":
            return .unauthorized
        default:
            if status == 429 { return .rateLimited }
            if status == 401 { return .unauthorized }
            return .unknown
        }
    }
}

public enum HubAuthErrorTone: String, Codable, Equatable, Sendable {
    case error
    case warning
    case info
}

public struct HubAuthErrorDescriptor: Codable, Equatable, Sendable {
    public let code: HubAuthErrorCode
    public let rawCode: String
    public let title: String
    public let message: String
    public let guidance: String
    public let tone: HubAuthErrorTone

    public init(
        code: HubAuthErrorCode,
        rawCode: String,
        title: String,
        message: String,
        guidance: String,
        tone: HubAuthErrorTone
    ) {
        self.code = code
        self.rawCode = rawCode
        self.title = title
        self.message = message
        self.guidance = guidance
        self.tone = tone
    }

    public static func describe(
        rawCode: String?,
        rawMessage: String? = nil,
        status: Int? = nil
    ) -> HubAuthErrorDescriptor {
        let code = HubAuthErrorCode.canonicalize(rawCode: rawCode, status: status)
        let raw = rawCode?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty ?? code.rawValue
        let fallback = rawMessage?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        switch code {
        case .userDisabled:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "该账号已被管理员停用",
                message: "管理员已停用此账号的访问权限，当前域的本地会话凭据、缓存与待发队列已清退（其他 Hub/账号域不受影响）。",
                guidance: "请联系服务器管理员核实并恢复账号后再重新登录。",
                tone: .error
            )
        case .accountPending:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "账号尚未激活",
                message: "管理员已预创建此账号，但尚未完成激活。系统禁止通过外部 OAuth 同名邮箱自动认领待激活账号。",
                guidance: "请使用管理员提供的临时密码登录改密，或索取有效邀请码激活。",
                tone: .warning
            )
        case .mustChangePassword:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "首次登录必须先修改密码",
                message: "当前账号处于强制改密状态，完成新密码设置前禁止进入会话列表或发送消息。",
                guidance: "请输入当前密码并设置新密码，或选择退出登录。",
                tone: .info
            )
        case .invitationRequired:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "需要管理员邀请授权",
                message: "当前服务器默认拒绝未授权用户与公开自助注册，不会自动建号或放行未知外部账号。",
                guidance: "请联系管理员获取受控邀请码，或使用已授权的邮箱/用户名密码登录。",
                tone: .warning
            )
        case .accountExistsExplicitLinkRequired:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "已拦截同名邮箱自动合并",
                message: "该邮箱已关联现有本地账号。为防止账号接管，禁止通过外部 OAuth 静默登录或自动绑定。",
                guidance: "请先使用原密码登录本地账号，再在安全设置中手动绑定外部登录方式。",
                tone: .error
            )
        case .inviteInvalid:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "邀请码无效",
                message: "无法识别该管理员邀请码，或当前邮箱与邀请绑定邮箱不匹配。",
                guidance: "请检查邀请码是否完整，或联系管理员重新签发。",
                tone: .error
            )
        case .inviteExpired:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "邀请码已过期",
                message: "该管理员邀请码已超过有效期，无法继续激活账号。",
                guidance: "请联系服务器管理员生成新的受控邀请码。",
                tone: .error
            )
        case .inviteExhausted:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "邀请码使用次数已耗尽",
                message: "该邀请码已达到最大使用次数上限。",
                guidance: "请联系服务器管理员重新签发邀请码。",
                tone: .error
            )
        case .inviteRevoked:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "邀请码已被撤销",
                message: "管理员已主动撤销该邀请码，当前令牌已永久失效。",
                guidance: "如仍需加入，请向管理员重新申请。",
                tone: .error
            )
        case .deviceRevoked:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "当前设备会话已被撤销",
                message: "管理员或本人已注销此设备授权，仅当前账号域的本地凭据与缓存已清退。",
                guidance: "请重新验证登录或重新配对当前设备。",
                tone: .error
            )
        case .oauthDisabled:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "外部 OAuth 登录已关闭",
                message: "当前服务器未启用外部 OAuth 登录开关（默认关闭）。",
                guidance: "请使用邮箱或旧用户名 + 密码登录，或使用一次性配对码接入。",
                tone: .warning
            )
        case .oauthStateInvalid:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "OAuth 状态校验失败",
                message: "授权回调 state 缺失、不匹配或已超过 10 分钟有效期（已自动作废）。",
                guidance: "请重新发起外部登录流程。",
                tone: .error
            )
        case .oauthPkceMismatch:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "PKCE 校验未通过",
                message: "客户端一次性 PKCE 凭证与授权码不匹配或已失效。",
                guidance: "请重新发起登录，切勿复用旧回调链接。",
                tone: .error
            )
        case .oauthRedirectInvalid:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "回调地址不受信任",
                message: "服务端或客户端拦截了非白名单回调地址。",
                guidance: "请核对 Hub 服务器 HTTPS 域名与客户端配置。",
                tone: .error
            )
        case .verifiedEmailRequired:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "需要已验证的外部邮箱",
                message: "外部身份提供商未返回已验证的主邮箱，系统拒绝放行。",
                guidance: "请先在对应平台验证主邮箱后再试。",
                tone: .warning
            )
        case .registrationClosed:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "当前服务器已关闭注册",
                message: "管理员已将注册策略设为关闭，仅允许已有账号登录。",
                guidance: "请联系管理员预创建账号或切换为邀请制。",
                tone: .warning
            )
        case .adminRequired:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "需要管理员权限",
                message: "当前账号不具备 Hub 管理员权限。",
                guidance: "请联系服务器管理员执行该操作。",
                tone: .error
            )
        case .lastAdmin:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "受保护：最后一位活跃管理员",
                message: "系统禁止停用或降权最后一位活跃管理员。",
                guidance: "请先指定另一位活跃管理员。",
                tone: .warning
            )
        case .lastLoginMethod:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "禁止解绑最后一种登录方式",
                message: "至少需保留密码或一种外部登录方式，避免账号锁死。",
                guidance: "请先设置本地密码或绑定其他提供商。",
                tone: .warning
            )
        case .invalidCredentials:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "账号或密码错误",
                message: "请核对邮箱/旧用户名与密码是否正确。",
                guidance: "如忘记密码，请联系管理员重置临时密码。",
                tone: .error
            )
        case .rateLimited:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "操作过于频繁",
                message: "已触发认证速率限制保护。",
                guidance: "请稍候片刻再重试。",
                tone: .warning
            )
        case .unauthorized:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "鉴权失败或会话已过期",
                message: fallback.isEmpty ? "请重新验证账号凭据。" : fallback,
                guidance: "请重新输入邮箱/用户名与密码登录。",
                tone: .error
            )
        case .unknown:
            return HubAuthErrorDescriptor(
                code: code,
                rawCode: raw,
                title: "认证请求未完成",
                message: fallback.isEmpty ? "服务器返回异常状态，请稍后重试。" : fallback,
                guidance: "请确认服务器地址与网络连接正常。",
                tone: .error
            )
        }
    }
}

// MARK: - Auth Operation Results

public struct HubLoginResult: Equatable, Sendable {
    public let profile: HubProfile
    public let user: HubUserView
    public let grant: HubGrant
    public let mustChangePassword: Bool

    public init(
        profile: HubProfile,
        user: HubUserView,
        grant: HubGrant,
        mustChangePassword: Bool
    ) {
        self.profile = profile
        self.user = user
        self.grant = grant
        self.mustChangePassword = mustChangePassword
    }
}

public struct HubInviteRegisterResult: Equatable, Sendable {
    public let user: HubUserView
    public let grant: HubGrant?
    public let profile: HubProfile?

    public init(user: HubUserView, grant: HubGrant?, profile: HubProfile?) {
        self.user = user
        self.grant = grant
        self.profile = profile
    }
}

public struct HubSelfPairingChallenge: Codable, Equatable, Sendable {
    public let pairingToken: String
    public let expiresAtMs: Int64?
    public let allowedScopes: [String]
    public let pairingUri: String?

    public init(
        pairingToken: String,
        expiresAtMs: Int64? = nil,
        allowedScopes: [String] = [],
        pairingUri: String? = nil
    ) {
        self.pairingToken = pairingToken
        self.expiresAtMs = expiresAtMs
        self.allowedScopes = allowedScopes
        self.pairingUri = pairingUri
    }
}

public struct HubPasswordChangeResult: Equatable, Sendable {
    public let ok: Bool
    public let requiresRelogin: Bool
    public let grant: HubGrant?

    public init(ok: Bool, requiresRelogin: Bool, grant: HubGrant? = nil) {
        self.ok = ok
        self.requiresRelogin = requiresRelogin
        self.grant = grant
    }
}

public struct HubInvitePreview: Codable, Equatable, Sendable {
    public let valid: Bool
    public let status: String
    public let role: HubUserRole
    public let uses: Int
    public let maxUses: Int
    public let expiresAtMs: Int64?
    public let oauthProviders: [HubOAuthProvider]

    public var remainingUses: Int {
        max(0, maxUses - uses)
    }

    public init(
        valid: Bool,
        status: String = "valid",
        role: HubUserRole = .member,
        uses: Int = 0,
        maxUses: Int = 1,
        expiresAtMs: Int64? = nil,
        oauthProviders: [HubOAuthProvider] = []
    ) {
        self.valid = valid
        self.status = status
        self.role = role
        self.uses = uses
        self.maxUses = maxUses
        self.expiresAtMs = expiresAtMs
        self.oauthProviders = oauthProviders
    }
}

public struct HubDiscoveredServer: Equatable, Sendable {
    public let endpointUrl: String
    public let allowLoopbackHttp: Bool
    public let serverInfo: HubServerInfo
    public let authMethods: HubAuthMethodsInfo
    public let clockOffsetMs: Int64

    public init(
        endpointUrl: String,
        allowLoopbackHttp: Bool,
        serverInfo: HubServerInfo,
        authMethods: HubAuthMethodsInfo,
        clockOffsetMs: Int64 = 0
    ) {
        self.endpointUrl = endpointUrl
        self.allowLoopbackHttp = allowLoopbackHttp
        self.serverInfo = serverInfo
        self.authMethods = authMethods
        self.clockOffsetMs = clockOffsetMs
    }
}

private extension String {
    var nonEmpty: String? {
        isEmpty ? nil : self
    }
}
