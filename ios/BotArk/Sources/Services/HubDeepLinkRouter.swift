import Foundation

// MARK: - Unified Deep-Link Route Representation

public struct HubOAuthCallbackPayload: Equatable, Sendable {
    public let exchangeCode: String?
    public let state: String?
    public let provider: HubOAuthProvider?
    public let errorCode: String?
    public let errorMessage: String?

    public init(
        exchangeCode: String?,
        state: String?,
        provider: HubOAuthProvider?,
        errorCode: String?,
        errorMessage: String?
    ) {
        self.exchangeCode = exchangeCode
        self.state = state
        self.provider = provider
        self.errorCode = errorCode
        self.errorMessage = errorMessage
    }
}

public struct HubMessagePermalinkTarget: Equatable, Hashable, Sendable {
    public let origin: String?
    public let hubId: String?
    public let conversationId: String
    public let messageId: String
    public let isNativeScheme: Bool

    public init(
        origin: String?,
        hubId: String?,
        conversationId: String,
        messageId: String,
        isNativeScheme: Bool
    ) {
        self.origin = origin
        self.hubId = hubId
        self.conversationId = conversationId
        self.messageId = messageId
        self.isNativeScheme = isNativeScheme
    }

    /// Canonical in-app post-login return path (`/c/<convId>/m/<msgId>[?hub=<hubId>]`).
    public var canonicalRelativePath: String {
        if let hubId, !hubId.isEmpty {
            return "/c/\(conversationId)/m/\(messageId)?hub=\(hubId)"
        }
        return "/c/\(conversationId)/m/\(messageId)"
    }
}

public enum BotArkDeepLinkRoute: Equatable, Sendable {
    case legacyDesktopPair(rawURI: String)
    case hubOAuthCallback(HubOAuthCallbackPayload)
    case messagePermalink(HubMessagePermalinkTarget)
    case rejected(reason: String)
}

/// Pure, side-effect-free deep-link router for `BotArkApp.onOpenURL` and in-app link taps.
///
/// Security invariants:
/// - Preserves existing `botark://pair?...` desktop bridge flow untouched.
/// - Routes `botark://auth/callback?...` to PKCE OAuth coordinator while rejecting any raw
///   long-lived token/cookie/secret query parameters in the callback URL.
/// - Parses `botark://c/<convId>/m/<msgId>` and HTTPS Canonical Permalinks (`https://<origin>/c/<convId>/m/<msgId>`)
///   strictly per `rhea-736-message-permalink-and-cross-ref/v1`, forbidding credential leakage,
///   path traversal, control characters, and arbitrary query injection.
public enum BotArkDeepLinkRouter {
    /// Query parameter names strictly forbidden in OAuth callbacks (only single-use `exchange_code` + `state` or error codes allowed).
    public static let forbiddenOAuthCallbackQueryKeys: Set<String> = [
        "access_token",
        "accesstoken",
        "refresh_token",
        "refreshtoken",
        "id_token",
        "idtoken",
        "token",
        "bearer",
        "cookie",
        "session",
        "session_id",
        "secret",
        "password",
        "passwd",
        "authorization",
        "auth"
    ]

    public static func route(
        url: URL,
        allowLoopbackHttp: Bool = false
    ) -> BotArkDeepLinkRoute {
        let rawString = url.absoluteString
        if rawString.unicodeScalars.contains(where: { $0.value <= 0x1F || $0.value == 0x7F }) {
            return .rejected(reason: "Control characters are forbidden in deep link")
        }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased()
        else {
            return .rejected(reason: "Malformed URL")
        }
        if components.user != nil || components.password != nil {
            return .rejected(reason: "Embedded URL credentials are forbidden")
        }

        if scheme == "botark" {
            return routeCustomScheme(url: url, components: components, allowLoopbackHttp: allowLoopbackHttp)
        }

        if scheme == "https" || (scheme == "http" && allowLoopbackHttp) {
            return routeHttpPermalink(url: url, allowLoopbackHttp: allowLoopbackHttp)
        }

        return .rejected(reason: "Unsupported deep-link scheme '\(scheme)'")
    }

    private static func routeCustomScheme(
        url: URL,
        components: URLComponents,
        allowLoopbackHttp: Bool
    ) -> BotArkDeepLinkRoute {
        let host = components.host?.lowercased() ?? ""
        let pathSegments = components.path
            .split(separator: "/", omittingEmptySubsequences: true)
            .map(String.init)

        // 1. Preserve legacy `botark://pair?...` untouched.
        if host == "pair" {
            return .legacyDesktopPair(rawURI: url.absoluteString)
        }

        // 2. OAuth PKCE callback: `botark://auth/callback?...`
        if host == "auth", pathSegments == ["callback"] {
            return parseOAuthCallback(components: components)
        }

        // 3. Native message permalink mapping: `botark://c/<conversationId>/m/<messageId>[?hub=<hubId>&origin=<encoded>]`
        if host == "c" {
            if let parsed = HubPermalinkCodec.parseNativeSchemeURL(url, allowLoopbackHttp: allowLoopbackHttp) {
                return .messagePermalink(parsed)
            }
            return .rejected(reason: "Invalid botark://c message permalink")
        }

        return .rejected(reason: "Unknown botark:// route '\(host)'")
    }

    private static func parseOAuthCallback(components: URLComponents) -> BotArkDeepLinkRoute {
        if components.fragment != nil {
            return .rejected(reason: "OAuth callback URL must not contain fragments")
        }
        let items = components.queryItems ?? []
        var values: [String: String] = [:]
        for item in items {
            let lowerKey = item.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if forbiddenOAuthCallbackQueryKeys.contains(lowerKey) {
                return .rejected(reason: "Forbidden credential parameter '\(item.name)' in OAuth callback")
            }
            if let val = item.value, HubPermalinkCodec.containsCredentialLikeValue(val) {
                return .rejected(reason: "Credential-like value forbidden in OAuth callback")
            }
            if values[lowerKey] == nil, let val = item.value {
                values[lowerKey] = val
            }
        }

        let exchangeCode = values["exchange_code"] ?? values["exchangecode"] ?? values["code"]
        let state = values["state"] ?? values["app_state"] ?? values["appstate"]
        let provider = values["provider"].flatMap { HubOAuthProvider(rawValue: $0.lowercased()) }
        let errorCode = values["error"] ?? values["auth_error"] ?? values["error_code"]
        let errorMessage = values["error_description"] ?? values["message"]

        guard (exchangeCode != nil && !exchangeCode!.isEmpty)
            || (errorCode != nil && !errorCode!.isEmpty)
        else {
            return .rejected(reason: "OAuth callback missing exchange_code and error")
        }

        return .hubOAuthCallback(
            HubOAuthCallbackPayload(
                exchangeCode: exchangeCode,
                state: state,
                provider: provider,
                errorCode: errorCode,
                errorMessage: errorMessage
            )
        )
    }

    private static func routeHttpPermalink(url: URL, allowLoopbackHttp: Bool) -> BotArkDeepLinkRoute {
        do {
            let parsed = try HubPermalinkCodec.parseCanonicalPermalink(
                url.absoluteString,
                allowLoopbackHttp: allowLoopbackHttp
            )
            return .messagePermalink(parsed)
        } catch {
            return .rejected(reason: error.localizedDescription)
        }
    }
}
