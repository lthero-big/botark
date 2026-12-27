import Foundation

/// Enforces strict TLS/WSS transport security for Rust Hub v1 endpoints.
///
/// Security invariants:
/// - Remote non-loopback `http://` and `ws://` URLs are always rejected.
/// - Loopback cleartext (`127.0.0.1`, `localhost`, `::1`) is only permitted when explicitly enabled.
/// - Embedded URL credentials, fragments, and `token`/`ticket` query parameters are rejected.
/// - No custom certificate-trust bypass delegate is ever installed; OS TLS validation always applies.
/// - HTTP redirects are disabled so Bearer tokens and WS tickets cannot leak across origins.
public enum HubTransportSecurity {
    public static func isLoopbackHost(_ rawHost: String) -> Bool {
        let host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]"
    }

    /// Validates a Hub base endpoint URL (must have no path beyond `/` and no query/fragment/credentials).
    @discardableResult
    public static func validateEndpointURL(_ raw: String, allowLoopback: Bool = false) throws -> URL {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let url = components.url,
              let scheme = components.scheme?.lowercased(),
              let host = components.host, !host.isEmpty
        else {
            throw HubClientError.unsafeEndpoint("Malformed URL")
        }

        if components.user != nil || components.password != nil {
            throw HubClientError.unsafeEndpoint("Embedded credentials are forbidden")
        }
        if components.fragment != nil {
            throw HubClientError.unsafeEndpoint("URL fragments are forbidden")
        }
        if let query = components.query, !query.isEmpty {
            throw HubClientError.unsafeEndpoint("Base Hub URL must not contain query parameters")
        }
        let path = components.percentEncodedPath
        if !path.isEmpty && path != "/" {
            throw HubClientError.unsafeEndpoint("Base Hub URL must not contain a sub-path")
        }

        switch scheme {
        case "https":
            return url
        case "http":
            guard allowLoopback && isLoopbackHost(host) else {
                throw HubClientError.unsafeEndpoint("Cleartext HTTP is forbidden for non-loopback Hub endpoints")
            }
            return url
        default:
            throw HubClientError.unsafeEndpoint("Unsupported scheme '\(scheme)'")
        }
    }

    /// Validates an HTTP request URL constructed from a Hub endpoint.
    @discardableResult
    public static func validateRequestURL(_ url: URL, allowLoopback: Bool = false) throws -> URL {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased(),
              let host = components.host, !host.isEmpty
        else {
            throw HubClientError.unsafeEndpoint("Malformed request URL")
        }
        try validateCommonURLSafety(components)

        switch scheme {
        case "https":
            return url
        case "http":
            guard allowLoopback && isLoopbackHost(host) else {
                throw HubClientError.unsafeEndpoint("Cleartext HTTP request rejected for host '\(host)'")
            }
            return url
        default:
            throw HubClientError.unsafeEndpoint("Unsupported HTTP scheme '\(scheme)'")
        }
    }

    /// Validates a WebSocket request URL constructed from a Hub endpoint.
    @discardableResult
    public static func validateWebSocketURL(_ url: URL, allowLoopback: Bool = false) throws -> URL {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased(),
              let host = components.host, !host.isEmpty
        else {
            throw HubClientError.unsafeEndpoint("Malformed WebSocket URL")
        }
        try validateCommonURLSafety(components)

        switch scheme {
        case "wss":
            return url
        case "ws":
            guard allowLoopback && isLoopbackHost(host) else {
                throw HubClientError.unsafeEndpoint("Cleartext WS rejected for non-loopback host '\(host)'")
            }
            return url
        default:
            throw HubClientError.unsafeEndpoint("Unsupported WebSocket scheme '\(scheme)'")
        }
    }

    private static func validateCommonURLSafety(_ components: URLComponents) throws {
        if components.user != nil || components.password != nil {
            throw HubClientError.unsafeEndpoint("Embedded credentials are forbidden")
        }
        if components.fragment != nil {
            throw HubClientError.unsafeEndpoint("URL fragments are forbidden")
        }
        if let queryItems = components.queryItems {
            for item in queryItems {
                let lower = item.name.lowercased()
                if lower.contains("token") || lower.contains("ticket") {
                    throw HubClientError.unsafeEndpoint("Secrets must not be passed in URL query parameters")
                }
            }
        }
    }

    /// Creates an isolated ephemeral URLSessionConfiguration with TLS 1.2+ and zero cookie/cache sharing.
    public static func makeSecureSessionConfiguration(protocolClasses: [AnyClass]? = nil) -> URLSessionConfiguration {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.waitsForConnectivity = false
        config.timeoutIntervalForRequest = 15
        config.timeoutIntervalForResource = 30
        config.tlsMinimumSupportedProtocolVersion = .TLSv12
        if let protocolClasses {
            config.protocolClasses = protocolClasses
        }
        return config
    }

    public static func makeSecureSession(protocolClasses: [AnyClass]? = nil) -> URLSession {
        let config = makeSecureSessionConfiguration(protocolClasses: protocolClasses)
        return URLSession(configuration: config, delegate: HubNoRedirectSessionDelegate.shared, delegateQueue: nil)
    }
}

/// Refuses HTTP redirects so Authorization / X-Hub-Ws-Ticket headers can never leak across origins.
/// Intentionally does NOT override server-trust TLS challenges so system certificate validation is never bypassed.
public final class HubNoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    public static let shared = HubNoRedirectSessionDelegate()

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}
