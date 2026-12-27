import Foundation

// MARK: - Background Friend Collaboration State Machine (RHEA-680 / RHEA-685 / RHEA-686)

/// 12-state finite state machine matching Rust `FriendCollabRunState` (6 active + 6 terminal).
public enum HubCollabRunState: String, Codable, Hashable, Sendable {
    // Active states (6)
    case queued = "queued"
    case compilingContext = "compiling_context"
    case waitingApproval = "waiting_approval"
    case dispatching = "dispatching"
    case waitingReply = "waiting_reply"
    case synthesizing = "synthesizing"

    // Terminal states (6)
    case completed = "completed"
    case failed = "failed"
    case timeout = "timeout"
    case cancelled = "cancelled"
    case revokedCancelled = "revoked_cancelled"
    case nodeOffline = "node_offline"

    public init?(wireValue: String) {
        let normalized = wireValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normalized == "timed_out" {
            self = .timeout
            return
        }
        self.init(rawValue: normalized)
    }

    public var isActive: Bool {
        switch self {
        case .queued, .compilingContext, .waitingApproval, .dispatching, .waitingReply, .synthesizing:
            return true
        case .completed, .failed, .timeout, .cancelled, .revokedCancelled, .nodeOffline:
            return false
        }
    }

    public var isTerminal: Bool { !isActive }

    public var localizedStageLabel: String {
        switch self {
        case .queued: return "排队中"
        case .compilingContext: return "整理上下文"
        case .waitingApproval: return "等待审批"
        case .dispatching: return "发送请求中"
        case .waitingReply: return "等待回复"
        case .synthesizing: return "汇总结果"
        case .completed: return "已完成"
        case .failed: return "失败"
        case .timeout: return "已超时"
        case .cancelled: return "已取消"
        case .revokedCancelled: return "已撤权中止"
        case .nodeOffline: return "节点离线"
        }
    }
}

public enum HubCollabThreadStatus: String, Codable, Hashable, Sendable {
    case active = "active"
    case archived = "archived"
    case closedRevoked = "closed_revoked"

    public var localizedLabel: String {
        switch self {
        case .active: return "进行中"
        case .archived: return "已归档"
        case .closedRevoked: return "已撤权关闭"
        }
    }
}

public enum HubCollabCapability: Equatable, Sendable {
    case unknown
    case supported
    case unsupported
}

// MARK: - Structured Protocol Bubble Filtering

/// Filters internal background collaboration protocol rows strictly by structured metadata type
/// and non-user origin. Plain user messages are NEVER hidden based on text prefixes.
public enum HubCollabProtocolFilter {
    public static let internalMetadataKinds: Set<String> = [
        "friend_collab_request",
        "friend_collab_reply",
        "delegation_request",
        "delegation_result",
        "friend_dm_request",
        "friend_dm_reply",
        "parallel_delegation_batch",
        "collaboration_protocol"
    ]

    public static let redactedProtocolPlaceholder = "后台协作 · 查看协作历史"

    /// Returns `true` ONLY when the message carries a structured internal collaboration
    /// `metadata.kind` AND does not originate from a human `"user"` author.
    /// Plain text prefixes (e.g. a user typing `[Delegation · ...]` or `[[BOTARK_FRIEND_DM]]`)
    /// are intentionally NEVER treated as hidden protocol bubbles.
    public static func isInternalProtocolMessage(
        metadataKind: String?,
        authorRole: String?
    ) -> Bool {
        guard let rawKind = metadataKind?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !rawKind.isEmpty,
              internalMetadataKinds.contains(rawKind)
        else {
            return false
        }
        let normalizedRole = authorRole?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normalizedRole == "user" || normalizedRole == "human" {
            return false
        }
        return true
    }

    public static func redactedQuoteSummary(for message: HubMessageRecord, maxLength: Int = 64) -> String {
        if message.isDeleted {
            return "引用消息已删除"
        }
        if message.isInternalCollabProtocolMessage {
            return redactedProtocolPlaceholder
        }
        return String(message.text.prefix(maxLength))
    }
}

// MARK: - Four-Tuple Scoped Collaboration Entities

public struct HubCollabTopic: Codable, Equatable, Hashable, Sendable {
    public let sourceConversationId: String
    public let collabThreadId: String
    public let callerRoute: HubBotRoute
    public let targetRoute: HubBotRoute
    public let topicKey: String
    public let collabScopeKey: String

    public init(
        sourceConversationId: String,
        collabThreadId: String,
        callerRoute: HubBotRoute,
        targetRoute: HubBotRoute,
        topicKey: String,
        collabScopeKey: String
    ) {
        self.sourceConversationId = sourceConversationId
        self.collabThreadId = collabThreadId
        self.callerRoute = callerRoute
        self.targetRoute = targetRoute
        self.topicKey = topicKey
        self.collabScopeKey = collabScopeKey
    }
}

public struct HubCollabContextAudit: Codable, Equatable, Sendable {
    public let modeUsed: String
    public let includedRunIds: [String]
    public let memoryVersion: UInt64
    public let recentTurnsIncluded: Int
    public let estimatedTokens: Int
    public let transmittedBytes: Int
    public let droppedExcerptCount: Int
    public let droppedArtifactCount: Int
    public let redactedSecretCount: Int
    public let includesFullUserDm: Bool

    public init(
        modeUsed: String,
        includedRunIds: [String] = [],
        memoryVersion: UInt64,
        recentTurnsIncluded: Int,
        estimatedTokens: Int,
        transmittedBytes: Int = 0,
        droppedExcerptCount: Int = 0,
        droppedArtifactCount: Int = 0,
        redactedSecretCount: Int = 0,
        includesFullUserDm: Bool = false
    ) {
        self.modeUsed = modeUsed
        self.includedRunIds = includedRunIds
        self.memoryVersion = memoryVersion
        self.recentTurnsIncluded = recentTurnsIncluded
        self.estimatedTokens = estimatedTokens
        self.transmittedBytes = transmittedBytes
        self.droppedExcerptCount = droppedExcerptCount
        self.droppedArtifactCount = droppedArtifactCount
        self.redactedSecretCount = redactedSecretCount
        self.includesFullUserDm = includesFullUserDm
    }
}

public struct HubCollabThreadMemoryEntry: Codable, Equatable, Identifiable, Sendable {
    public var id: String { entryId }
    public let entryId: String
    public let collabThreadId: String
    public let runId: String
    public let turnIndex: UInt64
    public let coreQuestion: String
    public let coreAnswer: String
    public let constraints: [String]
    public let decisions: [String]
    public let version: UInt64
    public let updatedAtMs: Int64

    public init(
        entryId: String,
        collabThreadId: String,
        runId: String,
        turnIndex: UInt64,
        coreQuestion: String,
        coreAnswer: String,
        constraints: [String] = [],
        decisions: [String] = [],
        version: UInt64 = 1,
        updatedAtMs: Int64 = 0
    ) {
        self.entryId = entryId
        self.collabThreadId = collabThreadId
        self.runId = runId
        self.turnIndex = turnIndex
        self.coreQuestion = coreQuestion
        self.coreAnswer = coreAnswer
        self.constraints = constraints
        self.decisions = decisions
        self.version = version
        self.updatedAtMs = updatedAtMs
    }
}

public struct HubCollabThreadMemory: Codable, Equatable, Sendable {
    public let version: UInt64
    public let collabThreadId: String
    public let collabScopeKey: String
    public let coveredTurnCount: UInt64
    public let coveredSeq: UInt64
    public let entries: [HubCollabThreadMemoryEntry]
    public let updatedAtMs: Int64

    public init(
        version: UInt64,
        collabThreadId: String,
        collabScopeKey: String,
        coveredTurnCount: UInt64,
        coveredSeq: UInt64 = 0,
        entries: [HubCollabThreadMemoryEntry] = [],
        updatedAtMs: Int64 = 0
    ) {
        self.version = version
        self.collabThreadId = collabThreadId
        self.collabScopeKey = collabScopeKey
        self.coveredTurnCount = coveredTurnCount
        self.coveredSeq = coveredSeq
        self.entries = entries
        self.updatedAtMs = updatedAtMs
    }
}

public struct HubCollabThread: Codable, Equatable, Identifiable, Sendable {
    public var id: String { collabThreadId }
    public let collabThreadId: String
    public let hubId: String
    public let collabScopeKey: String
    public let sourceConversationId: String
    public let backingConversationId: String
    public let callerRoute: HubBotRoute
    public let callerDisplayName: String
    public let targetRoute: HubBotRoute
    public let targetDisplayName: String
    public let targetAccountAlias: String?
    public let topicKey: String
    public let topicLabel: String?
    public let status: HubCollabThreadStatus
    public let turnCount: UInt64
    public let memoryVersion: UInt64
    public let lastRunId: String?
    public let legacyDelegation: Bool
    public let createdAtMs: Int64
    public let updatedAtMs: Int64
    public let archivedAtMs: Int64?
    public let revokedAtMs: Int64?
    public let revokedReason: String?

    public var topic: HubCollabTopic {
        HubCollabTopic(
            sourceConversationId: sourceConversationId,
            collabThreadId: collabThreadId,
            callerRoute: callerRoute,
            targetRoute: targetRoute,
            topicKey: topicKey,
            collabScopeKey: collabScopeKey
        )
    }

    public var isLegacy: Bool {
        legacyDelegation || collabThreadId.hasPrefix("cth_legacy_")
    }

    public var displayTitle: String {
        if let topicLabel, !topicLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return topicLabel
        }
        return topicKey
    }

    /// Strict ownership predicate for separating cross-account shared group read access
    /// from thread mutation (`reopen`, `create` new topic, `archive`).
    public func ownsTopic(accountId: String) -> Bool {
        !isLegacy && callerRoute.accountId == accountId
    }

    public init(
        collabThreadId: String,
        hubId: String,
        collabScopeKey: String,
        sourceConversationId: String,
        backingConversationId: String,
        callerRoute: HubBotRoute,
        callerDisplayName: String,
        targetRoute: HubBotRoute,
        targetDisplayName: String,
        targetAccountAlias: String? = nil,
        topicKey: String,
        topicLabel: String? = nil,
        status: HubCollabThreadStatus,
        turnCount: UInt64 = 0,
        memoryVersion: UInt64 = 0,
        lastRunId: String? = nil,
        legacyDelegation: Bool = false,
        createdAtMs: Int64 = 0,
        updatedAtMs: Int64 = 0,
        archivedAtMs: Int64? = nil,
        revokedAtMs: Int64? = nil,
        revokedReason: String? = nil
    ) {
        self.collabThreadId = collabThreadId
        self.hubId = hubId
        self.collabScopeKey = collabScopeKey
        self.sourceConversationId = sourceConversationId
        self.backingConversationId = backingConversationId
        self.callerRoute = callerRoute
        self.callerDisplayName = callerDisplayName
        self.targetRoute = targetRoute
        self.targetDisplayName = targetDisplayName
        self.targetAccountAlias = targetAccountAlias
        self.topicKey = topicKey
        self.topicLabel = topicLabel
        self.status = status
        self.turnCount = turnCount
        self.memoryVersion = memoryVersion
        self.lastRunId = lastRunId
        self.legacyDelegation = legacyDelegation
        self.createdAtMs = createdAtMs
        self.updatedAtMs = updatedAtMs
        self.archivedAtMs = archivedAtMs
        self.revokedAtMs = revokedAtMs
        self.revokedReason = revokedReason
    }
}

public struct HubCollabRun: Codable, Equatable, Identifiable, Sendable {
    public var id: String { runId }
    public let runId: String
    public let hubId: String
    public let collabThreadId: String
    public let collabScopeKey: String
    public let batchId: String?
    public let correlationId: String?
    public let sourceConversationId: String
    public let sourceMessageId: String
    public let callerRoute: HubBotRoute
    public let callerDisplayName: String
    public let targetRoute: HubBotRoute
    public let targetDisplayName: String
    public let targetAccountAlias: String?
    public let topicKey: String
    public var topicLabel: String?
    public let turnIndex: UInt64
    public let state: HubCollabRunState
    public let stageLabel: String
    public let retryOfRunId: String?
    public let retryable: Bool
    public let errorCode: String?
    public let errorMessage: String?
    public let recoveryAction: String?
    public let nativeWebUrl: String?
    public let coreQuestion: String
    public let replySummary: String?
    public let outboundMessageId: String?
    public let inboundMessageId: String?
    public let contextAudit: HubCollabContextAudit?
    public let createdAtMs: Int64
    public let startedAtMs: Int64?
    public let updatedAtMs: Int64
    public let completedAtMs: Int64?

    public var isActive: Bool { state.isActive }
    public var isTerminal: Bool { state.isTerminal }
    public var canRetry: Bool { isTerminal && retryable && state != .revokedCancelled }

    public var topic: HubCollabTopic {
        HubCollabTopic(
            sourceConversationId: sourceConversationId,
            collabThreadId: collabThreadId,
            callerRoute: callerRoute,
            targetRoute: targetRoute,
            topicKey: topicKey,
            collabScopeKey: collabScopeKey
        )
    }

    public var displayTopicTitle: String {
        if let topicLabel, !topicLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return topicLabel
        }
        return topicKey
    }

    public var displayStageLabel: String {
        let mapped = state.localizedStageLabel
        if !mapped.isEmpty { return mapped }
        return stageLabel.isEmpty ? state.rawValue : stageLabel
    }

    public var errorSummary: String? {
        if let msg = errorMessage?.trimmingCharacters(in: .whitespacesAndNewlines), !msg.isEmpty {
            return msg
        }
        if let code = errorCode?.trimmingCharacters(in: .whitespacesAndNewlines), !code.isEmpty {
            return code
        }
        return nil
    }

    public func ownsRun(accountId: String) -> Bool {
        callerRoute.accountId == accountId
    }

    /// Strict shared-group read/write UI predicate: only the initiating account with `sync:write`
    /// may trigger retry (Rust Hub `prepare_collab_run_retry` enforces `callerRoute.accountId == ctx.accountId`).
    public func canShowRetryAction(forAccountId accountId: String, canMutateCollab: Bool) -> Bool {
        canRetry && ownsRun(accountId: accountId) && canMutateCollab
    }

    public func formattedDuration(nowMs: Int64? = nil) -> String? {
        guard let start = startedAtMs ?? (createdAtMs > 0 ? createdAtMs : nil) else { return nil }
        guard let end = completedAtMs ?? (isActive ? nowMs : nil), end >= start else { return nil }
        let diffMs = end - start
        if diffMs < 1_000 { return "\(diffMs)ms" }
        let sec = Double(diffMs) / 1_000.0
        if sec < 60 {
            return sec < 10 ? String(format: "%.1fs", sec) : "\(Int(sec.rounded()))s"
        }
        let min = Int(sec) / 60
        let rem = Int(sec) % 60
        return rem > 0 ? "\(min)m \(rem)s" : "\(min)m"
    }

    public init(
        runId: String,
        hubId: String,
        collabThreadId: String,
        collabScopeKey: String,
        batchId: String? = nil,
        correlationId: String? = nil,
        sourceConversationId: String,
        sourceMessageId: String,
        callerRoute: HubBotRoute,
        callerDisplayName: String,
        targetRoute: HubBotRoute,
        targetDisplayName: String,
        targetAccountAlias: String? = nil,
        topicKey: String,
        topicLabel: String? = nil,
        turnIndex: UInt64 = 1,
        state: HubCollabRunState,
        stageLabel: String = "",
        retryOfRunId: String? = nil,
        retryable: Bool = false,
        errorCode: String? = nil,
        errorMessage: String? = nil,
        recoveryAction: String? = nil,
        nativeWebUrl: String? = nil,
        coreQuestion: String = "",
        replySummary: String? = nil,
        outboundMessageId: String? = nil,
        inboundMessageId: String? = nil,
        contextAudit: HubCollabContextAudit? = nil,
        createdAtMs: Int64 = 0,
        startedAtMs: Int64? = nil,
        updatedAtMs: Int64 = 0,
        completedAtMs: Int64? = nil
    ) {
        self.runId = runId
        self.hubId = hubId
        self.collabThreadId = collabThreadId
        self.collabScopeKey = collabScopeKey
        self.batchId = batchId
        self.correlationId = correlationId
        self.sourceConversationId = sourceConversationId
        self.sourceMessageId = sourceMessageId
        self.callerRoute = callerRoute
        self.callerDisplayName = callerDisplayName
        self.targetRoute = targetRoute
        self.targetDisplayName = targetDisplayName
        self.targetAccountAlias = targetAccountAlias
        self.topicKey = topicKey
        self.topicLabel = topicLabel
        self.turnIndex = turnIndex
        self.state = state
        self.stageLabel = stageLabel
        self.retryOfRunId = retryOfRunId
        self.retryable = retryable
        self.errorCode = errorCode
        self.errorMessage = errorMessage
        self.recoveryAction = recoveryAction
        self.nativeWebUrl = nativeWebUrl
        self.coreQuestion = coreQuestion
        self.replySummary = replySummary
        self.outboundMessageId = outboundMessageId
        self.inboundMessageId = inboundMessageId
        self.contextAudit = contextAudit
        self.createdAtMs = createdAtMs
        self.startedAtMs = startedAtMs
        self.updatedAtMs = updatedAtMs
        self.completedAtMs = completedAtMs
    }
}

public struct HubCollabArchiveTurn: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let authorDisplayName: String
    public let text: String
    public let createdAtMs: Int64?

    public init(id: String, authorDisplayName: String, text: String, createdAtMs: Int64? = nil) {
        self.id = id
        self.authorDisplayName = authorDisplayName
        self.text = text
        self.createdAtMs = createdAtMs
    }
}

public struct HubCollabThreadDetail: Codable, Equatable, Sendable {
    public let thread: HubCollabThread
    public let runs: [HubCollabRun]
    public let targetAnswersByMessageId: [String: String]
    public let legacyArchiveTurns: [HubCollabArchiveTurn]
    public let memory: HubCollabThreadMemory?

    public init(
        thread: HubCollabThread,
        runs: [HubCollabRun],
        targetAnswersByMessageId: [String: String] = [:],
        legacyArchiveTurns: [HubCollabArchiveTurn] = [],
        memory: HubCollabThreadMemory? = nil
    ) {
        self.thread = thread
        self.runs = runs
        self.targetAnswersByMessageId = targetAnswersByMessageId
        self.legacyArchiveTurns = legacyArchiveTurns
        self.memory = memory
    }
}

public struct HubCollabFeed: Codable, Equatable, Sendable {
    public let runs: [HubCollabRun]
    public let threads: [HubCollabThread]
    public let detail: HubCollabThreadDetail?
    public let serverTimeMs: Int64?

    public var activeRuns: [HubCollabRun] {
        runs.filter(\.isActive)
    }

    public var terminalRunIds: Set<String> {
        Set(runs.filter(\.isTerminal).map(\.runId))
    }

    public init(
        runs: [HubCollabRun] = [],
        threads: [HubCollabThread] = [],
        detail: HubCollabThreadDetail? = nil,
        serverTimeMs: Int64? = nil
    ) {
        self.runs = runs
        self.threads = threads
        self.detail = detail
        self.serverTimeMs = serverTimeMs
    }
}
