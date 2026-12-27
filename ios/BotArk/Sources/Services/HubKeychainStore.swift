import Foundation
import Security

/// Abstraction for persisting sensitive Hub domain state so unit tests can inject
/// an isolated in-memory backend while production uses hardware-backed iOS Keychain.
public protocol HubSecretStoring: Sendable {
    func saveData(_ data: Data, forAccount account: String) throws
    func loadData(forAccount account: String) -> Data?
    func deleteData(forAccount account: String)
}

/// Hardware-backed Keychain store dedicated exclusively to Rust Hub v1 domains.
/// Uses a distinct `kSecAttrService` so legacy desktop `KeychainStore` entries are never touched.
public final class KeychainHubSecretStore: HubSecretStoring, @unchecked Sendable {
    public static let defaultService = "com.qybaihe.botark.ios.hub.v1"

    private let service: String

    public init(service: String = KeychainHubSecretStore.defaultService) {
        self.service = service
    }

    #if targetEnvironment(simulator)
    private func simulatorFallbackURL(forAccount account: String) -> URL {
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            .appendingPathComponent("BotArk/.sim-hub-keychain", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let safeName = Data(account.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return dir.appendingPathComponent("\(safeName).bin")
    }
    #endif

    public func saveData(_ data: Data, forAccount account: String) throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        SecItemDelete(query as CFDictionary)

        var addQuery = query
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(addQuery as CFDictionary, nil)
        if status == errSecSuccess {
            return
        }
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement {
            try data.write(to: simulatorFallbackURL(forAccount: account), options: [.atomic, .completeFileProtection])
            return
        }
        #endif
        throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
    }

    public func loadData(forAccount account: String) -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecSuccess, let data = result as? Data {
            return data
        }
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement,
           let data = try? Data(contentsOf: simulatorFallbackURL(forAccount: account)) {
            return data
        }
        #endif
        return nil
    }

    public func deleteData(forAccount account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        SecItemDelete(query as CFDictionary)
        #if targetEnvironment(simulator)
        try? FileManager.default.removeItem(at: simulatorFallbackURL(forAccount: account))
        #endif
    }
}

/// Thread-safe in-memory secret store for deterministic unit tests (zero host Keychain access).
public final class InMemoryHubSecretStore: HubSecretStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String: Data] = [:]

    public init() {}

    public func saveData(_ data: Data, forAccount account: String) throws {
        lock.lock()
        defer { lock.unlock() }
        storage[account] = data
    }

    public func loadData(forAccount account: String) -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return storage[account]
    }

    public func deleteData(forAccount account: String) {
        lock.lock()
        defer { lock.unlock() }
        storage.removeValue(forKey: account)
    }

    public func allStoredAccounts() -> Set<String> {
        lock.lock()
        defer { lock.unlock() }
        return Set(storage.keys)
    }
}

/// Strictly isolates Rust Hub credentials, refresh tokens, workspace policy revisions,
/// previews, snapshots, and pending outboxes by `(hubId, accountId)` domain.
/// Switching or revoking domain A never mutates or reads domain B.
public final class HubDomainStore: @unchecked Sendable {
    private struct DomainDescriptor: Codable, Equatable, Hashable {
        let hubId: String
        let accountId: String

        var domainKey: String { "\(hubId)::\(accountId)" }
    }

    private static let domainIndexAccount = "hub_v1::index"
    private static let activeDomainAccount = "hub_v1::active"

    private let backend: any HubSecretStoring
    private let lock = NSLock()
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    public init(backend: any HubSecretStoring = KeychainHubSecretStore()) {
        self.backend = backend
    }

    /// Collision-free length-prefixed Keychain account key for a `(hubId, accountId)` pair.
    public static func scopedAccountKey(hubId: String, accountId: String) -> String {
        "hub_v1::domain::\(hubId.utf8.count):\(hubId)::\(accountId.utf8.count):\(accountId)"
    }

    public func listAllDomains() -> [HubDomainState] {
        lock.lock()
        defer { lock.unlock() }
        let index = loadIndexUnlocked()
        return index.compactMap { descriptor in
            loadDomainUnlocked(hubId: descriptor.hubId, accountId: descriptor.accountId)
        }
    }

    public func loadDomain(hubId: String, accountId: String) -> HubDomainState? {
        lock.lock()
        defer { lock.unlock() }
        return loadDomainUnlocked(hubId: hubId, accountId: accountId)
    }

    public func saveDomain(_ state: HubDomainState) throws {
        lock.lock()
        defer { lock.unlock() }
        let key = Self.scopedAccountKey(hubId: state.profile.hubId, accountId: state.profile.accountId)
        let data = try encoder.encode(state)
        try backend.saveData(data, forAccount: key)

        var index = loadIndexUnlocked()
        let descriptor = DomainDescriptor(hubId: state.profile.hubId, accountId: state.profile.accountId)
        if !index.contains(descriptor) {
            index.append(descriptor)
            try saveIndexUnlocked(index)
        }
    }

    /// Clears only credentials, cached room data, policy confirmation, and queue for `(hubId, accountId)`,
    /// keeping the domain profile registered while leaving all other domains untouched.
    public func clearCredentials(hubId: String, accountId: String) {
        lock.lock()
        defer { lock.unlock() }
        guard let existing = loadDomainUnlocked(hubId: hubId, accountId: accountId) else {
            return
        }
        var cleanProfile = existing.profile
        cleanProfile.revision = ""
        let reset = HubDomainState(
            profile: cleanProfile,
            grant: nil,
            serverInfo: existing.serverInfo,
            queue: [],
            previews: [],
            snapshots: [:],
            cachedAtMs: 0,
            blocked: existing.blocked,
            blockReason: existing.blockReason,
            appliedRevision: nil,
            lastConfigSeq: 0
        )
        let key = Self.scopedAccountKey(hubId: hubId, accountId: accountId)
        if let data = try? encoder.encode(reset) {
            try? backend.saveData(data, forAccount: key)
        }
    }

    /// Completely removes ONLY the specified `(hubId, accountId)` domain from Keychain.
    public func removeDomain(hubId: String, accountId: String) {
        lock.lock()
        defer { lock.unlock() }
        let key = Self.scopedAccountKey(hubId: hubId, accountId: accountId)
        backend.deleteData(forAccount: key)

        var index = loadIndexUnlocked()
        let descriptor = DomainDescriptor(hubId: hubId, accountId: accountId)
        index.removeAll { $0 == descriptor }
        try? saveIndexUnlocked(index)

        if loadActiveKeyUnlocked() == descriptor.domainKey {
            if let next = index.first?.domainKey {
                saveActiveKeyUnlocked(next)
            } else {
                backend.deleteData(forAccount: Self.activeDomainAccount)
            }
        }
    }

    public func activeDomainKey() -> String? {
        lock.lock()
        defer { lock.unlock() }
        return loadActiveKeyUnlocked()
    }

    public func setActiveDomainKey(_ key: String?) {
        lock.lock()
        defer { lock.unlock() }
        if let key {
            saveActiveKeyUnlocked(key)
        } else {
            backend.deleteData(forAccount: Self.activeDomainAccount)
        }
    }

    // MARK: - Private Unlocked Helpers

    private func loadDomainUnlocked(hubId: String, accountId: String) -> HubDomainState? {
        let key = Self.scopedAccountKey(hubId: hubId, accountId: accountId)
        guard let data = backend.loadData(forAccount: key) else { return nil }
        return try? decoder.decode(HubDomainState.self, from: data)
    }

    private func loadIndexUnlocked() -> [DomainDescriptor] {
        guard let data = backend.loadData(forAccount: Self.domainIndexAccount),
              let index = try? decoder.decode([DomainDescriptor].self, from: data)
        else {
            return []
        }
        return index
    }

    private func saveIndexUnlocked(_ index: [DomainDescriptor]) throws {
        let data = try encoder.encode(index)
        try backend.saveData(data, forAccount: Self.domainIndexAccount)
    }

    private func loadActiveKeyUnlocked() -> String? {
        guard let data = backend.loadData(forAccount: Self.activeDomainAccount) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private func saveActiveKeyUnlocked(_ key: String) {
        try? backend.saveData(Data(key.utf8), forAccount: Self.activeDomainAccount)
    }
}
