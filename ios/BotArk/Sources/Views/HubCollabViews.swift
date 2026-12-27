import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Helper Formatting

private func collabRouteIdentity(_ route: HubBotRoute) -> String {
    "\(route.providerId) · \(route.accountId) · \(route.botId) · \(route.hubId)"
}

private struct CollabAvatarBadge: View {
    let name: String
    let tint: Color

    var body: some View {
        let initial = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(1)).uppercased()
        Text(initial.isEmpty ? "B" : initial)
            .font(ArkFont.semibold(10.5))
            .foregroundStyle(tint)
            .frame(width: 24, height: 24)
            .background(tint.opacity(0.14), in: Circle())
            .overlay(Circle().strokeBorder(tint.opacity(0.28), lineWidth: 0.7))
    }
}

// MARK: - Restrained Native Active Runs Strip

/// Restrained native Active Runs strip displayed ONLY while at least one background
/// collaboration run is active. Terminal runs are removed automatically; ordinary
/// DM/group lists remain completely denoised.
struct HubActiveCollabRunsStrip: View {
    @Bindable var hubStore: HubStore
    let conversationFilterId: String?
    let onOpenHistory: (String, String?) -> Void

    @State private var showAllActive = false
    @State private var pendingCancelRun: HubCollabRun?

    private var activeRuns: [HubCollabRun] {
        hubStore.activeCollabRuns.filter { run in
            guard let conversationFilterId else { return true }
            return run.sourceConversationId == conversationFilterId
        }
    }

    var body: some View {
        if !activeRuns.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "bolt.horizontal.circle.fill")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(ArkTheme.accent)
                    Text("后台好友协作中")
                        .font(ArkFont.semibold(11.5))
                        .foregroundStyle(.primary)
                    Text("\(activeRuns.count)")
                        .font(ArkFont.mono(10))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(ArkTheme.subtleFill, in: Capsule())
                    Spacer()
                    if let firstRun = activeRuns.first {
                        Button {
                            onOpenHistory(firstRun.sourceConversationId, firstRun.collabThreadId)
                        } label: {
                            Label("协作历史", systemImage: "clock.arrow.circlepath")
                                .font(ArkFont.medium(11))
                                .foregroundStyle(ArkTheme.accent)
                        }
                        .buttonStyle(.plain)
                    }
                }

                TimelineView(.periodic(from: .now, by: 1)) { context in
                    let nowMs = Int64(context.date.timeIntervalSince1970 * 1000)
                    let displayed = showAllActive ? activeRuns : Array(activeRuns.prefix(2))
                    VStack(spacing: 0) {
                        ForEach(Array(displayed.enumerated()), id: \.element.id) { idx, run in
                            activeRunRow(run, nowMs: nowMs)
                            if idx < displayed.count - 1 {
                                Divider().padding(.leading, 34)
                            }
                        }
                    }
                }

                if activeRuns.count > 2 {
                    Button(showAllActive ? "收起" : "查看全部 \(activeRuns.count) 项活跃协作") {
                        showAllActive.toggle()
                    }
                    .font(ArkFont.medium(11))
                    .foregroundStyle(ArkTheme.accent)
                    .buttonStyle(.plain)
                }
            }
            .padding(12)
            .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(ArkTheme.hairline, lineWidth: 0.8)
            )
            .confirmationDialog(
                "取消此后台协作任务？",
                isPresented: Binding(
                    get: { pendingCancelRun != nil },
                    set: { if !$0 { pendingCancelRun = nil } }
                ),
                titleVisibility: .visible,
                presenting: pendingCancelRun
            ) { run in
                Button("确认取消", role: .destructive) {
                    pendingCancelRun = nil
                    Task { _ = await hubStore.cancelCollabRun(run) }
                }
                Button("返回", role: .cancel) {
                    pendingCancelRun = nil
                }
            } message: { run in
                Text("将向 Rust Hub 提交授权取消请求：\(run.callerDisplayName) → \(run.targetDisplayName)（第 \(run.turnIndex) 轮）。")
            }
        }
    }

    private func activeRunRow(_ run: HubCollabRun, nowMs: Int64) -> some View {
        HStack(alignment: .center, spacing: 8) {
            HStack(spacing: 3) {
                CollabAvatarBadge(name: run.callerDisplayName, tint: ArkTheme.accent)
                Image(systemName: "arrow.right")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(.secondary)
                CollabAvatarBadge(name: run.targetDisplayName, tint: ArkTheme.emerald)
            }

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    Text(runDisplayPair(run))
                        .font(ArkFont.semibold(12))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Text(run.displayStageLabel)
                        .font(ArkFont.mono(9.5))
                        .foregroundStyle(run.state == .waitingApproval ? ArkTheme.amber : ArkTheme.accent)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(
                            (run.state == .waitingApproval ? ArkTheme.amber : ArkTheme.accent).opacity(0.12),
                            in: Capsule()
                        )
                    if let elapsed = run.formattedDuration(nowMs: nowMs) {
                        Text(elapsed)
                            .font(ArkFont.mono(9.5))
                            .foregroundStyle(.secondary)
                    }
                }
                Text("\(run.displayTopicTitle) · 第 \(run.turnIndex) 轮 · \(run.targetRoute.accountId)")
                    .font(ArkFont.mono(9.5))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            if hubStore.canMutateCollab {
                Button("取消") {
                    pendingCancelRun = run
                }
                .font(ArkFont.semibold(11))
                .foregroundStyle(ArkTheme.rose)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(ArkTheme.rose.opacity(0.10), in: Capsule())
                .buttonStyle(.plain)
            } else {
                Text("只读")
                    .font(ArkFont.mono(9.5))
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 6)
    }

    private func runDisplayPair(_ run: HubCollabRun) -> String {
        if let alias = run.targetAccountAlias, !alias.isEmpty {
            return "\(run.callerDisplayName) → \(run.targetDisplayName) (\(alias))"
        }
        return "\(run.callerDisplayName) → \(run.targetDisplayName)"
    }
}

// MARK: - Inline Collapsible Background Collaboration Card

/// Default-collapsed inline `A → B` collaboration card rendered inside the origin conversation
/// stream (bound to `sourceMessageId`, never pinned permanently to the composer bottom).
struct HubCollabInlineCard: View {
    let run: HubCollabRun
    let rawAnswer: String?
    let canMutate: Bool
    let defaultExpanded: Bool
    let onCancel: (() -> Void)?
    let onRetry: (() -> Void)?
    let onOpenHistory: (() -> Void)?

    @State private var isExpanded: Bool
    @State private var showCancelConfirm = false

    init(
        run: HubCollabRun,
        rawAnswer: String? = nil,
        canMutate: Bool,
        defaultExpanded: Bool = false,
        onCancel: (() -> Void)? = nil,
        onRetry: (() -> Void)? = nil,
        onOpenHistory: (() -> Void)? = nil
    ) {
        self.run = run
        self.rawAnswer = rawAnswer
        self.canMutate = canMutate
        self.defaultExpanded = defaultExpanded
        self.onCancel = onCancel
        self.onRetry = onRetry
        self.onOpenHistory = onOpenHistory
        self._isExpanded = State(initialValue: defaultExpanded)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                isExpanded.toggle()
            } label: {
                HStack(spacing: 8) {
                    HStack(spacing: 3) {
                        CollabAvatarBadge(name: run.callerDisplayName, tint: ArkTheme.accent)
                        Image(systemName: "arrow.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.secondary)
                        CollabAvatarBadge(name: run.targetDisplayName, tint: ArkTheme.emerald)
                    }

                    VStack(alignment: .leading, spacing: 2) {
                        Text("\(run.callerDisplayName) → \(run.targetDisplayName)")
                            .font(ArkFont.semibold(12))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        HStack(spacing: 5) {
                            Text(run.displayStageLabel)
                                .font(ArkFont.mono(9.5))
                                .foregroundStyle(statusTint)
                            Text("· 第 \(run.turnIndex) 轮")
                                .font(ArkFont.mono(9.5))
                                .foregroundStyle(.secondary)
                            if let duration = run.formattedDuration() {
                                Text("· \(duration)")
                                    .font(ArkFont.mono(9.5))
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }

                    Spacer(minLength: 4)

                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.secondary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                Divider()
                VStack(alignment: .leading, spacing: 6) {
                    Text("主题：\(run.displayTopicTitle) · 第 \(run.turnIndex) 轮")
                        .font(ArkFont.semibold(11))
                        .foregroundStyle(.primary)

                    Text("发起方：\(collabRouteIdentity(run.callerRoute))\n目标方：\(collabRouteIdentity(run.targetRoute))")
                        .font(ArkFont.mono(9.5))
                        .foregroundStyle(.secondary)

                    if let audit = run.contextAudit {
                        Text("上下文：\(audit.modeUsed) · 记忆 v\(audit.memoryVersion) · 近期 \(audit.recentTurnsIncluded) 轮 · 约 \(audit.estimatedTokens) tokens")
                            .font(ArkFont.mono(9.5))
                            .foregroundStyle(.secondary)
                    }

                    if !run.coreQuestion.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("核心问题")
                                .font(ArkFont.semibold(10.5))
                                .foregroundStyle(.secondary)
                            Text(run.coreQuestion)
                                .font(ArkFont.regular(12))
                                .foregroundStyle(.primary)
                        }
                    }

                    if let answer = rawAnswer?.trimmingCharacters(in: .whitespacesAndNewlines), !answer.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("原始答复")
                                .font(ArkFont.semibold(10.5))
                                .foregroundStyle(.secondary)
                            Text(answer)
                                .font(ArkFont.regular(12))
                                .foregroundStyle(.primary)
                        }
                    } else if let summary = run.replySummary?.trimmingCharacters(in: .whitespacesAndNewlines), !summary.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("归属摘要")
                                .font(ArkFont.semibold(10.5))
                                .foregroundStyle(.secondary)
                            Text(summary)
                                .font(ArkFont.regular(12))
                                .foregroundStyle(.primary)
                        }
                    }

                    if let err = run.errorSummary {
                        Text(err)
                            .font(ArkFont.medium(11))
                            .foregroundStyle(ArkTheme.rose)
                    }

                    HStack(spacing: 10) {
                        if let onOpenHistory {
                            Button("原文与历史") {
                                onOpenHistory()
                            }
                            .font(ArkFont.semibold(11))
                            .foregroundStyle(ArkTheme.accent)
                            .buttonStyle(.plain)
                        }

                        if run.isActive, onCancel != nil {
                            Button("取消") {
                                showCancelConfirm = true
                            }
                            .font(ArkFont.semibold(11))
                            .foregroundStyle(ArkTheme.rose)
                            .disabled(!canMutate)
                            .opacity(canMutate ? 1 : 0.45)
                            .buttonStyle(.plain)
                        } else if run.canRetry, let onRetry {
                            Button("重试") {
                                onRetry()
                            }
                            .font(ArkFont.semibold(11))
                            .foregroundStyle(ArkTheme.accent)
                            .disabled(!canMutate)
                            .opacity(canMutate ? 1 : 0.45)
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.top, 2)
                }
            }
        }
        .padding(10)
        .background(ArkTheme.canvas.opacity(0.85), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(statusTint.opacity(0.28), lineWidth: 0.8)
        )
        .confirmationDialog("取消此后台协作？", isPresented: $showCancelConfirm, titleVisibility: .visible) {
            Button("确认取消", role: .destructive) {
                onCancel?()
            }
            Button("返回", role: .cancel) {}
        }
    }

    private var statusTint: Color {
        switch run.state {
        case .completed:
            return ArkTheme.emerald
        case .failed, .timeout, .revokedCancelled, .nodeOffline:
            return ArkTheme.rose
        case .waitingApproval:
            return ArkTheme.amber
        case .cancelled:
            return .secondary
        case .queued, .compilingContext, .dispatching, .waitingReply, .synthesizing:
            return ArkTheme.accent
        }
    }
}

// MARK: - Native Collaboration History Sheet

/// Native `.sheet` displaying source-conversation collaboration threads, continuous memory,
/// raw target replies, owner-authorized archive/reopen/new-topic actions, and domain-isolated
/// `UNUserNotificationCenter` privacy-redacted notification controls.
struct HubCollabHistorySheet: View {
    @Bindable var hubStore: HubStore
    let conversationId: String
    @Environment(\.dismiss) private var dismiss

    @State private var newTopicLabel = ""

    private var activeAccountId: String {
        hubStore.activeDomain?.profile.accountId ?? ""
    }

    private var hasSyncWrite: Bool {
        hubStore.activeDomain?.grant?.hasSyncWrite == true
    }

    private var threads: [HubCollabThread] {
        (hubStore.collabFeed?.threads ?? []).filter { $0.sourceConversationId == conversationId }
    }

    private var selectedDetail: HubCollabThreadDetail? {
        guard let selectedId = hubStore.selectedCollabThreadId,
              let detail = hubStore.collabFeed?.detail,
              detail.thread.collabThreadId == selectedId,
              detail.thread.sourceConversationId == conversationId
        else {
            return nil
        }
        return detail
    }

    var body: some View {
        NavigationStack {
            List {
                notificationSection

                if !hasSyncWrite {
                    Section {
                        Text("只读模式：当前设备缺少 sync:write 权限，仅可查看协作历史与状态。")
                            .font(ArkFont.regular(12))
                            .foregroundStyle(ArkTheme.amber)
                    }
                }

                if let notice = hubStore.collabNotice {
                    Section {
                        Text(notice)
                            .font(ArkFont.medium(12))
                            .foregroundStyle(ArkTheme.accent)
                    }
                }

                if let selectedId = hubStore.selectedCollabThreadId {
                    Section {
                        Button {
                            Task { await hubStore.selectCollabThread(nil, conversationId: conversationId) }
                        } label: {
                            Label("返回全部主题（\(threads.count)）", systemImage: "chevron.left")
                                .font(ArkFont.semibold(12.5))
                        }
                    }

                    if let detail = selectedDetail {
                        threadDetailSections(detail)
                    } else {
                        Section {
                            Text("正在加载主题 \(selectedId) 或当前账号无访问权限…")
                                .font(ArkFont.regular(12.5))
                                .foregroundStyle(.secondary)
                        }
                    }
                } else {
                    Section("当前会话协作主题（\(threads.count)）") {
                        if threads.isEmpty {
                            Text("当前会话暂无可见的后台协作主题")
                                .font(ArkFont.regular(13))
                                .foregroundStyle(.secondary)
                        } else {
                            ForEach(threads) { thread in
                                Button {
                                    Task {
                                        await hubStore.selectCollabThread(
                                            thread.collabThreadId,
                                            conversationId: conversationId
                                        )
                                    }
                                } label: {
                                    VStack(alignment: .leading, spacing: 4) {
                                        HStack {
                                            Text(thread.displayTitle)
                                                .font(ArkFont.semibold(13.5))
                                                .foregroundStyle(.primary)
                                            Spacer()
                                            Text(thread.isLegacy ? "历史归档 · 只读" : thread.status.localizedLabel)
                                                .font(ArkFont.mono(10))
                                                .foregroundStyle(thread.status == .active ? ArkTheme.emerald : .secondary)
                                        }
                                        Text("\(thread.callerDisplayName) → \(thread.targetDisplayName) · \(thread.turnCount) 轮")
                                            .font(ArkFont.regular(12))
                                            .foregroundStyle(.secondary)
                                        Text(collabRouteIdentity(thread.targetRoute))
                                            .font(ArkFont.mono(9.5))
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }
                                    .padding(.vertical, 2)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }
            .navigationTitle("协作历史与通知")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "Close")) { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        Task {
                            await hubStore.reconcileCollab(
                                conversationId: conversationId,
                                selectedThreadId: hubStore.selectedCollabThreadId,
                                eventId: nil
                            )
                        }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .accessibilityLabel("刷新协作历史")
                }
            }
            .task {
                await hubStore.refreshNotificationAuthorizationStatus()
                await hubStore.reconcileCollab(
                    conversationId: conversationId,
                    selectedThreadId: hubStore.selectedCollabThreadId,
                    eventId: nil
                )
            }
        }
    }

    private var notificationSection: some View {
        Section("系统通知（脱敏 · 按账号域隔离）") {
            VStack(alignment: .leading, spacing: 6) {
                Text(hubStore.notificationStatusSummary)
                    .font(ArkFont.regular(12))
                    .foregroundStyle(.primary)
                Text("固定脱敏文案：「\(HubNotificationConstants.collabFinishedBody)」；不含正文、凭据或跨账号信息。")
                    .font(ArkFont.mono(10))
                    .foregroundStyle(.secondary)
                Text(HubNotificationConstants.backgroundSuspensionNotice)
                    .font(ArkFont.regular(11))
                    .foregroundStyle(.secondary)
            }

            if !hubStore.notificationAuthStatus.canDeliver {
                Button("请求系统通知授权") {
                    Task { await hubStore.requestNotificationAuthorization() }
                }
                .font(ArkFont.semibold(12.5))
            }

            Button(hubStore.activeDomain?.collabNotificationsMuted == true ? "恢复此账号域提醒" : "静音此账号域提醒") {
                Task { await hubStore.toggleCollabNotificationsMuted() }
            }
            .font(ArkFont.medium(12.5))
        }
    }

    @ViewBuilder
    private func threadDetailSections(_ detail: HubCollabThreadDetail) -> some View {
        let thread = detail.thread
        let isOwner = thread.ownsTopic(accountId: activeAccountId)

        Section("主题与四元组归属") {
            Text(thread.displayTitle)
                .font(ArkFont.semibold(14))
            Text("发起方：\(collabRouteIdentity(thread.callerRoute))\n目标方：\(collabRouteIdentity(thread.targetRoute))")
                .font(ArkFont.mono(10))
                .foregroundStyle(.secondary)

            if thread.isLegacy {
                Text("存量历史委派归档 · 仅只读查阅")
                    .font(ArkFont.mono(10.5))
                    .foregroundStyle(.secondary)
            } else if !isOwner {
                Text("共享群组只读视图：非主题发起账号不可归档、重开或代建新主题。")
                    .font(ArkFont.regular(11.5))
                    .foregroundStyle(ArkTheme.amber)
            } else if hasSyncWrite {
                if thread.status == .active {
                    Button("归档此主题") {
                        Task { _ = await hubStore.archiveCollabThread(thread) }
                    }
                    .disabled(!hubStore.canMutateCollab)
                } else if thread.status == .archived {
                    Button("重开此主题") {
                        Task { _ = await hubStore.reopenCollabThread(thread) }
                    }
                    .disabled(!hubStore.canMutateCollab)
                }

                if thread.status == .active || thread.status == .archived {
                    HStack(spacing: 8) {
                        TextField("同一对好友的新主题标题", text: $newTopicLabel)
                            .font(ArkFont.regular(13))
                        Button("新开主题") {
                            let label = newTopicLabel.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !label.isEmpty else { return }
                            Task {
                                if await hubStore.createCollabThread(basedOn: thread, topicLabel: label) {
                                    newTopicLabel = ""
                                }
                            }
                        }
                        .disabled(!hubStore.canMutateCollab || newTopicLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
        }

        if let memory = detail.memory {
            Section("连续上下文记忆（v\(memory.version) · 覆盖 \(memory.coveredTurnCount) 轮）") {
                if memory.entries.isEmpty {
                    Text("尚无已提交记忆条目")
                        .font(ArkFont.regular(12))
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(memory.entries) { entry in
                        VStack(alignment: .leading, spacing: 4) {
                            Text("第 \(entry.turnIndex) 轮 · \(entry.coreAnswer)")
                                .font(ArkFont.regular(12.5))
                            ForEach(entry.constraints, id: \.self) { constraint in
                                Text("约束：\(constraint)")
                                    .font(ArkFont.mono(10.5))
                                    .foregroundStyle(.secondary)
                            }
                            ForEach(entry.decisions, id: \.self) { decision in
                                Text("决定：\(decision)")
                                    .font(ArkFont.mono(10.5))
                                    .foregroundStyle(ArkTheme.emerald)
                            }
                        }
                    }
                }
            }
        }

        if !detail.legacyArchiveTurns.isEmpty {
            Section("历史归档原文") {
                ForEach(detail.legacyArchiveTurns) { turn in
                    VStack(alignment: .leading, spacing: 3) {
                        Text(turn.authorDisplayName)
                            .font(ArkFont.semibold(11.5))
                            .foregroundStyle(.secondary)
                        Text(turn.text)
                            .font(ArkFont.regular(12.5))
                    }
                }
            }
        }

        Section("协作轮次记录（\(detail.runs.count)）") {
            ForEach(detail.runs) { run in
                historyRunCard(run, detail: detail)
            }
        }
    }

    private func historyRunCard(_ run: HubCollabRun, detail: HubCollabThreadDetail) -> some View {
        let allowRetry = run.canShowRetryAction(
            forAccountId: activeAccountId,
            canMutateCollab: hubStore.canMutateCollab
        )
        let cancelHandler: (() -> Void)? = run.isActive ? { triggerCancelRun(run) } : nil
        let retryHandler: (() -> Void)? = allowRetry ? { triggerRetryRun(run) } : nil
        return HubCollabInlineCard(
            run: run,
            rawAnswer: run.inboundMessageId.flatMap { detail.targetAnswersByMessageId[$0] },
            canMutate: hubStore.canMutateCollab,
            defaultExpanded: true,
            onCancel: cancelHandler,
            onRetry: retryHandler,
            onOpenHistory: nil
        )
    }

    private func triggerCancelRun(_ run: HubCollabRun) {
        Task<Void, Never> {
            _ = await hubStore.cancelCollabRun(run)
        }
    }

    private func triggerRetryRun(_ run: HubCollabRun) {
        Task<Void, Never> {
            _ = await hubStore.retryCollabRun(run)
        }
    }
}
