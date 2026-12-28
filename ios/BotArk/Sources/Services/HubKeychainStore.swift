import Foundation
import Security

/// Abstraction for persisting sensitive Hub domain state so unit tests can inject
/// an isolated in-memory backend while production uses hardware-backed iOS Keychain.
public protocol HubSecretStoring: Sendable {
    func saveData(_ data: Data, forAccount account: String) throws
    func loadData(forAccount account: String) -> Data?
    func deleteData(forAccount account: String)
}

/// Protected per-domain binary storage for pending outbound attachment payloads.
/// Keeps large multi-megabyte image binaries strictly OUT of Keychain while isolating
/// every blob by `(hubId, accountId)` domain and wiping on upload completion or revocation.
public protocol HubAttachmentBlobStoring: Sendable {
    func saveBlob(_ data: Data, domainKey: String, uploadKey: String) throws
    func loadBlob(domainKey: String, uploadKey: String) -> Data?
    func deleteBlob(domainKey: String, uploadKey: String)
    func deleteAllBlobs(domainKey: String)
}

/// File-backed protected blob store under Application Support with `.completeFileProtection`
/// and backup exclusion. Partitioned per `(hubId, accountId)` domain directory.
public final class FileProtectedHubBlobStore: HubAttachmentBlobStoring, @unchecked Sendable {
    private let baseDirectory: URL
    private let lock = NSLock()

    public init(baseDirectory: URL? = nil) {
        if let baseDirectory {
            self.baseDirectory = baseDirectory
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
            self.baseDirectory = appSupport.appendingPathComponent("BotArk/hub_v1_blobs", isDirectory: true)
        }
    }

    private func encodedSegment(_ raw: String) -> String {
        Data(raw.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private func domainDirectoryURL(domainKey: String) -> URL {
        baseDirectory.appendingPathComponent(encodedSegment(domainKey), isDirectory: true)
    }

    private func blobURL(domainKey: String, uploadKey: String) -> URL {
        domainDirectoryURL(domainKey: domainKey)
            .appendingPathComponent("\(encodedSegment(uploadKey)).blob", isDirectory: false)
    }

    public func saveBlob(_ data: Data, domainKey: String, uploadKey: String) throws {
        lock.lock()
        defer { lock.unlock() }
        let dir = domainDirectoryURL(domainKey: domainKey)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var dirURL = dir
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? dirURL.setResourceValues(values)

        let fileURL = blobURL(domainKey: domainKey, uploadKey: uploadKey)
        #if os(iOS)
        try data.write(to: fileURL, options: [.atomic, .completeFileProtection])
        #else
        try data.write(to: fileURL, options: [.atomic])
        #endif
        var mutableFileURL = fileURL
        try? mutableFileURL.setResourceValues(values)
    }

    public func loadBlob(domainKey: String, uploadKey: String) -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return try? Data(contentsOf: blobURL(domainKey: domainKey, uploadKey: uploadKey))
    }

    public func deleteBlob(domainKey: String, uploadKey: String) {
        lock.lock()
        defer { lock.unlock() }
        try? FileManager.default.removeItem(at: blobURL(domainKey: domainKey, uploadKey: uploadKey))
    }

    public func deleteAllBlobs(domainKey: String) {
        lock.lock()
        defer { lock.unlock() }
        try? FileManager.default.removeItem(at: domainDirectoryURL(domainKey: domainKey))
    }
}

/// Thread-safe in-memory blob store for deterministic unit tests (zero disk access).
public final class InMemoryHubBlobStore: HubAttachmentBlobStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String: [String: Data]] = [:]

    public init() {}

    public func saveBlob(_ data: Data, domainKey: String, uploadKey: String) throws {
        lock.lock()
        defer { lock.unlock() }
        var domainMap = storage[domainKey] ?? [:]
        domainMap[uploadKey] = data
        storage[domainKey] = domainMap
    }

    public func loadBlob(domainKey: String, uploadKey: String) -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return storage[domainKey]?[uploadKey]
    }

    public func deleteBlob(domainKey: String, uploadKey: String) {
        lock.lock()
        defer { lock.unlock() }
        storage[domainKey]?.removeValue(forKey: uploadKey)
        if storage[domainKey]?.isEmpty == true {
            storage.removeValue(forKey: domainKey)
        }
    }

    public func deleteAllBlobs(domainKey: String) {
        lock.lock()
        defer { lock.unlock() }
        storage.removeValue(forKey: domainKey)
    }

    public func blobCount(domainKey: String) -> Int {
        lock.lock()
        defer { lock.unlock() }
        return storage[domainKey]?.count ?? 0
    }

    public func totalStoredBytes(domainKey: String) -> Int {
        lock.lock()
        defer { lock.unlock() }
        return storage[domainKey]?.values.reduce(0) { $0 + $1.count } ?? 0
    }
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

    public func storedByteCount(forAccount account: String) -> Int {
        lock.lock()
        defer { lock.unlock() }
        return storage[account]?.count ?? 0
    }
}

/// Strictly isolates Rust Hub credentials, refresh tokens, workspace policy revisions,
/// previews, snapshots, read anchors, pending outboxes, and attachment blobs by `(hubId, accountId)` domain.
/// Switching or revoking domain A never mutates or reads domain B.
public final class HubDomainStore: @unchecked Sendable {
    private struct DomainDescriptor: Codable, Equatable, Hashable {
        let hubId: String
        let accountId: String

        var domainKey: String { "\(hubId)::\(accountId)" }
    }

    private static let domainIndexAccount = "hub_v1::index"
    private static let activeDomainAccount = "hub_v1::active"

    internal let backend: any HubSecretStoring
    public let blobStore: any HubAttachmentBlobStoring
    private let lock = NSLock()
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    public init(
        backend: any HubSecretStoring = KeychainHubSecretStore(),
        blobStore: (any HubAttachmentBlobStoring)? = nil
    ) {
        self.backend = backend
        if let blobStore {
            self.blobStore = blobStore
        } else if backend is InMemoryHubSecretStore {
            // Tests injecting InMemoryHubSecretStore automatically get isolated in-memory blob storage (zero disk IO).
            self.blobStore = InMemoryHubBlobStore()
        } else {
            self.blobStore = FileProtectedHubBlobStore()
        }
    }

    /// Collision-free length-prefixed Keychain account key for a `(hubId, accountId)` pair.
    public static func scopedAccountKey(hubId: String, accountId: String) -> String {
        "hub_v1::domain::\(hubId.utf8.count):\(hubId)::\(accountId.utf8.count):\(accountId)"
    }

    public func savePendingAttachmentBlob(_ data: Data, hubId: String, accountId: String, uploadKey: String) throws {
        let domainKey = Self.scopedAccountKey(hubId: hubId, accountId: accountId)
        try blobStore.saveBlob(data, domainKey: domainKey, uploadKey: uploadKey)
    }

    public func loadPendingAttachmentBlob(hubId: String, accountId: String, uploadKey: String) -> Data? {
        let domainKey = Self.scopedAccountKey(hubId: hubId, accountId: accountId)
        return blobStore.loadBlob(domainKey: domainKey, uploadKey: uploadKey)
    }

    public func deletePendingAttachmentBlob(hubId: String, accountId: String, uploadKey: String) {
        let domainKey = Self.scopedAccountKey(hubId: hubId, accountId: accountId)
        blobStore.deleteBlob(domainKey: domainKey, uploadKey: uploadKey)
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

    /// Clears only credentials, cached room data, policy confirmation, read anchors, queue,
    /// and pending attachment blobs for `(hubId, accountId)`, leaving all other domains untouched.
    public func clearCredentials(
        hubId: String,
        accountId: String,
        restriction: HubAuthErrorDescriptor? = nil
    ) {
        lock.lock()
        defer { lock.unlock() }
        let key = Self.scopedAccountKey(hubId: hubId, accountId: accountId)
        blobStore.deleteAllBlobs(domainKey: key)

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
            lastConfigSeq: 0,
            lastReadMessageId: [:],
            lastReadSeqByConversation: [:],
            readAnchors: [:],
            collabNotificationsMuted: false,
            hasInitializedCollabNotificationBaseline: false,
            notifiedCollabRunIds: [],
            notifiedCollabEventIds: [],
            currentUser: nil,
            authRestriction: restriction
        )
        if let data = try? encoder.encode(reset) {
            try? backend.saveData(data, forAccount: key)
        }
    }

    /// Completely removes ONLY the specified `(hubId, accountId)` domain and its protected attachment blobs.
    public func removeDomain(hubId: String, accountId: String) {
        lock.lock()
        defer { lock.unlock() }
        let key = Self.scopedAccountKey(hubId: hubId, accountId: accountId)
        blobStore.deleteAllBlobs(domainKey: key)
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
