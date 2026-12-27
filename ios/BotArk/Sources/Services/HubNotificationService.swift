import Foundation
#if canImport(UserNotifications)
import UserNotifications
#endif

// MARK: - Notification Constants & Privacy Redaction

public enum HubNotificationConstants {
    public static let redactedTitle = "BotArk"
    /// Unified static privacy-redacted collaboration completion body (aligned with Android M3).
    /// Intentionally contains zero prompt text, reply summaries, bot names, room titles, or account info.
    public static let collabFinishedBody = "后台协作已结束，打开应用查看"
    public static let backgroundSuspensionNotice = "后台挂起不维持实时推送，恢复前台后自动对账补拉。"
    public static let identifierPrefix = "botark.hub.collab"
}

public enum HubNotificationAuthorizationStatus: String, Equatable, Sendable {
    case notDetermined
    case authorized
    case denied
    case provisional
    case ephemeral
    case unavailable

    public var canDeliver: Bool {
        switch self {
        case .authorized, .provisional, .ephemeral:
            return true
        case .notDetermined, .denied, .unavailable:
            return false
        }
    }

    public var localizedDescription: String {
        switch self {
        case .authorized:
            return "系统通知已授权（仅前台/对账时本地投递）"
        case .provisional:
            return "系统通知已开启静默授权"
        case .ephemeral:
            return "系统通知已开启临时授权"
        case .notDetermined:
            return "系统通知未授权，尚未开启提醒"
        case .denied:
            return "系统通知权限已被拒绝，无法投递提醒"
        case .unavailable:
            return "当前环境无法访问系统通知中心"
        }
    }
}

public enum HubNotificationDeliveryResult: Equatable, Sendable {
    case delivered(identifier: String)
    case suppressedMuted
    case suppressedDuplicate
    case suppressedBaseline
    case suppressedBackgroundSuspended
    case deniedNotAuthorized(status: HubNotificationAuthorizationStatus)
    case failed(reason: String)

    /// True ONLY when the notification center actually accepted the request for delivery.
    public var didDeliver: Bool {
        if case .delivered = self { return true }
        return false
    }

    /// Honest status description; NEVER claims success when denied, failed, or suppressed.
    public var localizedSummary: String {
        switch self {
        case .delivered:
            return "本地脱敏通知已投递"
        case .suppressedMuted:
            return "当前账号域已静音，未投递通知"
        case .suppressedDuplicate:
            return "该协作终态已提醒过，已去重跳过"
        case .suppressedBaseline:
            return "首次同步基线已记录，历史终态不补发通知"
        case .suppressedBackgroundSuspended:
            return HubNotificationConstants.backgroundSuspensionNotice
        case .deniedNotAuthorized(let status):
            return "通知未投递：\(status.localizedDescription)"
        case .failed(let reason):
            return "系统通知投递失败：\(reason)"
        }
    }
}

public struct HubNotificationRequest: Equatable, Sendable {
    public let identifier: String
    public let domainPrefix: String
    public let runId: String
    public let eventId: String?
    public let title: String
    public let body: String

    public init(
        identifier: String,
        domainPrefix: String,
        runId: String,
        eventId: String?,
        title: String,
        body: String
    ) {
        self.identifier = identifier
        self.domainPrefix = domainPrefix
        self.runId = runId
        self.eventId = eventId
        self.title = title
        self.body = body
    }
}

/// Constructs strictly redacted collaboration notification requests so credentials,
/// prompt contents, reply summaries, room titles, or cross-account identifiers can never leak.
public enum HubNotificationPrivacySanitizer {
    /// Deterministic, collision-free domain prefix used to tag and revoke per-domain notifications
    /// without exposing raw account IDs or hub IDs in notification identifiers.
    public static func domainIdentifierPrefix(hubId: String, accountId: String) -> String {
        let domainMaterial = "\(hubId.utf8.count):\(hubId)::\(accountId.utf8.count):\(accountId)"
        let hash = stableFNV1a64Hex(domainMaterial)
        return "\(HubNotificationConstants.identifierPrefix).\(hash)."
    }

    public static func notificationIdentifier(hubId: String, accountId: String, runId: String) -> String {
        let prefix = domainIdentifierPrefix(hubId: hubId, accountId: accountId)
        let runHash = stableFNV1a64Hex(runId)
        return "\(prefix)\(runHash)"
    }

    /// Builds a strictly redacted notification request. Dynamic user content, credentials,
    /// bot identities, and room names are intentionally omitted.
    public static func makeCollabTerminalRequest(
        hubId: String,
        accountId: String,
        runId: String,
        eventId: String?
    ) -> HubNotificationRequest {
        let prefix = domainIdentifierPrefix(hubId: hubId, accountId: accountId)
        let identifier = notificationIdentifier(hubId: hubId, accountId: accountId, runId: runId)
        return HubNotificationRequest(
            identifier: identifier,
            domainPrefix: prefix,
            runId: runId,
            eventId: eventId,
            title: HubNotificationConstants.redactedTitle,
            body: HubNotificationConstants.collabFinishedBody
        )
    }

    /// Defensive detector confirming a notification text contains no credentials, tokens, or URLs.
    public static func containsSensitiveMaterial(_ text: String) -> Bool {
        let lower = text.lowercased()
        let forbiddenTokens = [
            "bearer ",
            "sk-",
            "aiza",
            "cookie",
            "__secure-",
            "refreshtoken",
            "accesstoken",
            "password",
            "secret",
            "http://",
            "https://",
            "wss://"
        ]
        return forbiddenTokens.contains { lower.contains($0) }
    }

    private static func stableFNV1a64Hex(_ input: String) -> String {
        var hash: UInt64 = 0xcbf29ce484222325
        for byte in input.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 0x100000001b3
        }
        return String(format: "%016llx", hash)
    }
}

// MARK: - Notification Posting Abstraction

public protocol HubNotificationPosting: Sendable {
    func authorizationStatus() async -> HubNotificationAuthorizationStatus
    func requestAuthorization() async -> HubNotificationAuthorizationStatus
    func post(_ request: HubNotificationRequest) async -> HubNotificationDeliveryResult
    func removeNotifications(forDomainPrefix prefix: String) async
}

/// Production iOS implementation backed by `UNUserNotificationCenter`.
/// Verifies authorization before posting, never fabricates success on denial/error,
/// and scopes removal strictly by domain prefix.
public final class UserNotificationCenterHubPoster: HubNotificationPosting, @unchecked Sendable {
    public init() {}

    private var hasAppBundleContext: Bool {
        #if os(iOS)
        return Bundle.main.bundleIdentifier != nil
        #else
        return Bundle.main.bundleIdentifier != nil && Bundle.main.bundleURL.pathExtension == "app"
        #endif
    }

    public func authorizationStatus() async -> HubNotificationAuthorizationStatus {
        #if canImport(UserNotifications)
        guard hasAppBundleContext else { return .unavailable }
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        return Self.mapStatus(settings.authorizationStatus)
        #else
        return .unavailable
        #endif
    }

    public func requestAuthorization() async -> HubNotificationAuthorizationStatus {
        #if canImport(UserNotifications)
        guard hasAppBundleContext else { return .unavailable }
        do {
            let granted = try await UNUserNotificationCenter.current()
                .requestAuthorization(options: [.alert, .sound, .badge])
            let latest = await authorizationStatus()
            if latest != .unavailable {
                return latest
            }
            return granted ? .authorized : .denied
        } catch {
            return .denied
        }
        #else
        return .unavailable
        #endif
    }

    public func post(_ request: HubNotificationRequest) async -> HubNotificationDeliveryResult {
        guard !HubNotificationPrivacySanitizer.containsSensitiveMaterial(request.title),
              !HubNotificationPrivacySanitizer.containsSensitiveMaterial(request.body)
        else {
            return .failed(reason: "redaction_guard_blocked")
        }

        #if canImport(UserNotifications)
        guard hasAppBundleContext else {
            return .deniedNotAuthorized(status: .unavailable)
        }
        let status = await authorizationStatus()
        guard status.canDeliver else {
            return .deniedNotAuthorized(status: status)
        }

        let content = UNMutableNotificationContent()
        content.title = request.title
        content.body = request.body
        content.sound = .default
        // Never attach raw accountId, hubId, roomId, or message excerpts into userInfo.
        content.threadIdentifier = request.domainPrefix

        let unRequest = UNNotificationRequest(
            identifier: request.identifier,
            content: content,
            trigger: nil
        )
        do {
            try await UNUserNotificationCenter.current().add(unRequest)
            return .delivered(identifier: request.identifier)
        } catch {
            return .failed(reason: error.localizedDescription)
        }
        #else
        return .deniedNotAuthorized(status: .unavailable)
        #endif
    }

    public func removeNotifications(forDomainPrefix prefix: String) async {
        #if canImport(UserNotifications)
        guard hasAppBundleContext else { return }
        let center = UNUserNotificationCenter.current()
        let pending = await center.pendingNotificationRequests()
        let matchingPending = pending.map(\.identifier).filter { $0.hasPrefix(prefix) }
        if !matchingPending.isEmpty {
            center.removePendingNotificationRequests(withIdentifiers: matchingPending)
        }
        let delivered = await center.deliveredNotifications()
        let matchingDelivered = delivered.map { $0.request.identifier }.filter { $0.hasPrefix(prefix) }
        if !matchingDelivered.isEmpty {
            center.removeDeliveredNotifications(withIdentifiers: matchingDelivered)
        }
        #endif
    }

    #if canImport(UserNotifications)
    private static func mapStatus(_ status: UNAuthorizationStatus) -> HubNotificationAuthorizationStatus {
        switch status {
        case .notDetermined:
            return .notDetermined
        case .denied:
            return .denied
        case .authorized:
            return .authorized
        case .provisional:
            return .provisional
        case .ephemeral:
            return .ephemeral
        @unknown default:
            return .unavailable
        }
    }
    #endif
}

/// Deterministic in-memory notification poster for Swift 5/6 unit tests.
public final class InMemoryHubNotificationPoster: HubNotificationPosting, @unchecked Sendable {
    private let lock = NSLock()
    private var status: HubNotificationAuthorizationStatus
    private var statusAfterRequest: HubNotificationAuthorizationStatus
    private var forcedDeliveryError: String?
    private var postDelayNanoseconds: UInt64 = 0
    private var delivered: [HubNotificationRequest] = []
    private var removedPrefixes: [String] = []
    private var requestAuthorizationCalls = 0

    public init(
        initialStatus: HubNotificationAuthorizationStatus = .authorized,
        statusAfterRequest: HubNotificationAuthorizationStatus = .authorized
    ) {
        self.status = initialStatus
        self.statusAfterRequest = statusAfterRequest
    }

    public func setAuthorizationStatus(_ newStatus: HubNotificationAuthorizationStatus) {
        lock.withLock { status = newStatus }
    }

    public func setForcedDeliveryError(_ errorMessage: String?) {
        lock.withLock { forcedDeliveryError = errorMessage }
    }

    public func setPostDelayNanoseconds(_ delayNs: UInt64) {
        lock.withLock { postDelayNanoseconds = delayNs }
    }

    public func deliveredRequests() -> [HubNotificationRequest] {
        lock.withLock { delivered }
    }

    public func recordedRemovedPrefixes() -> [String] {
        lock.withLock { removedPrefixes }
    }

    public func authorizationRequestCount() -> Int {
        lock.withLock { requestAuthorizationCalls }
    }

    public func authorizationStatus() async -> HubNotificationAuthorizationStatus {
        lock.withLock { status }
    }

    public func requestAuthorization() async -> HubNotificationAuthorizationStatus {
        lock.withLock {
            requestAuthorizationCalls += 1
            status = statusAfterRequest
            return status
        }
    }

    public func post(_ request: HubNotificationRequest) async -> HubNotificationDeliveryResult {
        guard !HubNotificationPrivacySanitizer.containsSensitiveMaterial(request.title),
              !HubNotificationPrivacySanitizer.containsSensitiveMaterial(request.body)
        else {
            return .failed(reason: "redaction_guard_blocked")
        }
        let delay = lock.withLock { postDelayNanoseconds }
        if delay > 0 {
            try? await Task.sleep(nanoseconds: delay)
        }
        return lock.withLock {
            guard status.canDeliver else {
                return .deniedNotAuthorized(status: status)
            }
            if let forcedDeliveryError {
                return .failed(reason: forcedDeliveryError)
            }
            delivered.append(request)
            return .delivered(identifier: request.identifier)
        }
    }

    public func removeNotifications(forDomainPrefix prefix: String) async {
        lock.withLock {
            removedPrefixes.append(prefix)
            delivered.removeAll { $0.identifier.hasPrefix(prefix) }
        }
    }
}
