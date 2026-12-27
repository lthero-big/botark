import PhotosUI
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

private struct HubViewportSizePreferenceKey: PreferenceKey {
    static let defaultValue: CGSize = .zero
    static func reduce(value: inout CGSize, nextValue: () -> CGSize) {
        let next = nextValue()
        if next.width > 0 && next.height > 0 {
            value = next
        }
    }
}

private struct HubMessageFramesPreferenceKey: PreferenceKey {
    static let defaultValue: [String: CGRect] = [:]
    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
        value.merge(nextValue(), uniquingKeysWith: { _, new in new })
    }
}

/// Independent Rust Hub v1 connection, multi-Hub domain switcher, version banner,
/// incremental DM/group messaging, reply quote anchors, on-demand attachment previews,
/// and viewport-intersection visible read ACKs. Coexists cleanly with legacy desktop bridge.
struct HubConnectionSheet: View {
    @Bindable var hubStore: HubStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    @State private var showAddHubSheet = false
    @State private var showPairSheet = false
    @State private var showAuthSignInSheet = false
    @State private var showSelfPairingSheet = false
    @State private var collabHistoryTarget: HubCollabHistoryTarget?
    @State private var draftMessage = ""
    @State private var replyTarget: HubMessageRecord?
    @State private var stagedAttachments: [HubAttachmentUploadInput] = []
    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var localAttachmentError: String?

    @State private var previewAttachment: HubDownloadedAttachment?
    @State private var returnAnchorMessageId: String?
    @State private var highlightedMessageId: String?
    @State private var isJumpingToQuote = false

    @State private var viewportSize: CGSize = .zero
    @State private var messageFrames: [String: CGRect] = [:]
    @State private var visibilityDebounceTask: Task<Void, Never>?

    private let viewportCoordinateSpace = "hubMessageViewport"

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    versionIdentityCard
                    if let restriction = hubStore.authRestriction ?? hubStore.activeDomain?.authRestriction {
                        HubAuthRestrictionBanner(descriptor: restriction)
                    }
                    if let deepLinkNotice = hubStore.lastDeepLinkNotice {
                        bannerLabel(deepLinkNotice, color: ArkTheme.accent, icon: "link.circle.fill")
                    }
                    domainsCard
                    if let active = hubStore.activeDomain, active.grant != nil {
                        if active.isLockedForPasswordChange, let user = active.currentUser {
                            HubForceChangePasswordCard(hubStore: hubStore, user: user)
                        } else {
                            if hubStore.collabCapability != .unsupported {
                                HubActiveCollabRunsStrip(
                                    hubStore: hubStore,
                                    conversationFilterId: hubStore.selectedConversationId
                                ) { sourceConvId, threadId in
                                    collabHistoryTarget = HubCollabHistoryTarget(
                                        conversationId: sourceConvId,
                                        initialThreadId: threadId
                                    )
                                    Task {
                                        await hubStore.selectCollabThread(threadId, conversationId: sourceConvId)
                                    }
                                }
                            }
                            conversationsCard(domain: active)
                            if let convId = hubStore.selectedConversationId {
                                activeRoomCard(conversationId: convId, domain: active)
                            }
                        }
                    }
                    if let notice = hubStore.nodeNotice {
                        bannerLabel(notice, color: ArkTheme.amber, icon: "exclamationmark.triangle.fill")
                    }
                    if let collabNotice = hubStore.collabNotice {
                        bannerLabel(collabNotice, color: ArkTheme.accent, icon: "bolt.horizontal.circle")
                    }
                    if let attNotice = hubStore.attachmentNotice ?? localAttachmentError {
                        bannerLabel(attNotice, color: ArkTheme.amber, icon: "photo.badge.exclamationmark")
                    }
                    if let error = hubStore.lastError {
                        bannerLabel(error, color: ArkTheme.rose, icon: "xmark.octagon.fill")
                    }
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 14)
            }
            .background(ArkTheme.canvas.ignoresSafeArea())
            .navigationTitle("Rust Hub (v1)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "Close")) { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        showAddHubSheet = true
                    } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel("Add Rust Hub")
                }
            }
            .sheet(isPresented: $showAddHubSheet) {
                AddRustHubDomainSheet(hubStore: hubStore)
            }
            .sheet(isPresented: $showPairSheet) {
                PairRustHubSheet(hubStore: hubStore)
            }
            .sheet(isPresented: $showAuthSignInSheet) {
                HubAuthSignInSheet(hubStore: hubStore)
            }
            .sheet(isPresented: $showSelfPairingSheet) {
                HubSelfPairingSheet(hubStore: hubStore)
            }
            .sheet(item: previewSheetBinding) { wrapper in
                HubAttachmentPreviewSheet(attachment: wrapper.attachment)
            }
            .sheet(item: $collabHistoryTarget) { target in
                HubCollabHistorySheet(hubStore: hubStore, conversationId: target.conversationId)
            }
            .task {
                await hubStore.refreshNotificationAuthorizationStatus()
            }
            .onChange(of: scenePhase) { _, newPhase in
                Task { await hubStore.handleScenePhase(isForegroundActive: newPhase == .active) }
            }
            .onChange(of: hubStore.selectedConversationId) { _, _ in
                resetRoomTransientState()
            }
            .onChange(of: hubStore.activeDomainKey) { _, _ in
                collabHistoryTarget = nil
                resetRoomTransientState()
            }
            .onChange(of: selectedPhotoItems) { _, newItems in
                guard !newItems.isEmpty else { return }
                Task {
                    await loadSelectedPhotos(newItems)
                    selectedPhotoItems = []
                }
            }
            .onDisappear {
                visibilityDebounceTask?.cancel()
                visibilityDebounceTask = nil
            }
        }
    }

    private var previewSheetBinding: Binding<HubAttachmentPreviewWrapper?> {
        Binding(
            get: { previewAttachment.map(HubAttachmentPreviewWrapper.init) },
            set: { newValue in
                if newValue == nil {
                    previewAttachment = nil
                }
            }
        )
    }

    private func resetRoomTransientState() {
        visibilityDebounceTask?.cancel()
        visibilityDebounceTask = nil
        replyTarget = nil
        returnAnchorMessageId = nil
        highlightedMessageId = nil
        isJumpingToQuote = false
        messageFrames = [:]
        previewAttachment = nil
        stagedAttachments = []
        localAttachmentError = nil
    }

    private var versionIdentityCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                HStack(spacing: 6) {
                    LivingPulseDot(
                        color: statusColor,
                        size: 6.5,
                        animated: hubStore.connectionStatus == .connected || hubStore.connectionStatus == .connecting
                    )
                    Text(hubStore.connectionStatus.label)
                        .font(ArkFont.mono(10))
                        .foregroundStyle(statusColor)
                }
                Spacer()
                Text("iOS \(hubStore.clientVersionDisplay)")
                    .font(ArkFont.mono(10.5))
                    .foregroundStyle(Color.white.opacity(0.78))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3.5)
                    .background(Color.white.opacity(0.10), in: Capsule())
            }

            if let active = hubStore.activeDomain {
                Text(active.profile.displayName)
                    .font(ArkFont.bold(17))
                    .foregroundStyle(.white)
                Text("\(active.profile.hubId) · \(active.profile.accountId)")
                    .font(ArkFont.mono(11))
                    .foregroundStyle(Color.white.opacity(0.68))
                Text(active.profile.endpointUrl)
                    .font(ArkFont.mono(10.5))
                    .foregroundStyle(Color.white.opacity(0.55))
                    .lineLimit(1)

                if let info = active.serverInfo {
                    Text("Hub: \(info.versionSummary) · \(info.protocolVersion)")
                        .font(ArkFont.mono(10.5))
                        .foregroundStyle(ArkTheme.emerald.opacity(0.95))
                } else {
                    Text("Hub: 未握手 · 点击探测获取版本与时间校准")
                        .font(ArkFont.mono(10.5))
                        .foregroundStyle(Color.white.opacity(0.55))
                }

                HStack(spacing: 8) {
                    Button {
                        Task { await hubStore.probeActiveHub() }
                    } label: {
                        Text("健康探测")
                            .font(ArkFont.semibold(12))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .frame(height: 34)
                            .background(Color.white.opacity(0.12), in: Capsule())
                    }
                    .buttonStyle(.plain)

                    if active.grant == nil {
                        Button {
                            showAuthSignInSheet = true
                        } label: {
                            Text("账号登录")
                                .font(ArkFont.semibold(12))
                                .foregroundStyle(ArkTheme.obsidian)
                                .frame(maxWidth: .infinity)
                                .frame(height: 34)
                                .background(Color(red: 0.985, green: 0.980, blue: 0.972), in: Capsule())
                        }
                        .buttonStyle(.plain)

                        Button {
                            showPairSheet = true
                        } label: {
                            Text("配对码")
                                .font(ArkFont.semibold(12))
                                .foregroundStyle(.white)
                                .frame(height: 34)
                                .padding(.horizontal, 12)
                                .background(Color.white.opacity(0.14), in: Capsule())
                        }
                        .buttonStyle(.plain)
                    } else {
                        Button {
                            Task {
                                await hubStore.refreshConversations()
                                await hubStore.connectStream()
                            }
                        } label: {
                            Text("同步并连接")
                                .font(ArkFont.semibold(12))
                                .foregroundStyle(ArkTheme.obsidian)
                                .frame(maxWidth: .infinity)
                                .frame(height: 34)
                                .background(Color(red: 0.985, green: 0.980, blue: 0.972), in: Capsule())
                        }
                        .buttonStyle(.plain)

                        Button {
                            showSelfPairingSheet = true
                        } label: {
                            Image(systemName: "qrcode")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(.white)
                                .frame(width: 34, height: 34)
                                .background(Color.white.opacity(0.14), in: Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("签发设备配对码")

                        Button {
                            Task { await hubStore.logoutActiveDomain() }
                        } label: {
                            Image(systemName: "rectangle.portrait.and.arrow.right")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(ArkTheme.rose)
                                .frame(width: 34, height: 34)
                                .background(Color.white.opacity(0.14), in: Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("退出当前账号域")
                    }
                }
            } else {
                Text("尚未配置 Rust Hub 服务器")
                    .font(ArkFont.bold(16))
                    .foregroundStyle(.white)
                Text("支持邮箱密码 / 邀请码 / 动态可选 OAuth 登录与多 Hub Keychain 严格分域隔离，不影响旧桌面配对。")
                    .font(ArkFont.regular(12))
                    .foregroundStyle(Color.white.opacity(0.65))
                HStack(spacing: 8) {
                    Button {
                        showAuthSignInSheet = true
                    } label: {
                        Text("账号登录 / 邀请激活")
                            .font(ArkFont.semibold(12.5))
                            .foregroundStyle(ArkTheme.obsidian)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            .background(Color(red: 0.985, green: 0.980, blue: 0.972), in: Capsule())
                    }
                    .buttonStyle(.plain)

                    Button {
                        showAddHubSheet = true
                    } label: {
                        Text("手动添加域")
                            .font(ArkFont.semibold(12.5))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            .background(Color.white.opacity(0.14), in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(16)
        .background(ArkTheme.obsidian, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .strokeBorder(Color.white.opacity(0.09), lineWidth: 0.8)
        )
    }

    private var domainsCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("多 Hub / 账号域（Keychain 分域隔离）")
                .font(ArkFont.semibold(11.5))
                .foregroundStyle(.secondary)

            VStack(spacing: 0) {
                if hubStore.domains.isEmpty {
                    Text("暂无已保存的 Hub 域")
                        .font(ArkFont.regular(13))
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                } else {
                    ForEach(hubStore.domains, id: \.profile.domainKey) { domain in
                        let isSelected = domain.profile.domainKey == hubStore.activeDomain?.profile.domainKey
                        HStack(spacing: 10) {
                            Button {
                                Task { await hubStore.switchDomain(to: domain.profile.domainKey) }
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                        .foregroundStyle(isSelected ? ArkTheme.emerald : .secondary)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(domain.profile.displayName)
                                            .font(ArkFont.semibold(13.5))
                                            .foregroundStyle(.primary)
                                        Text("\(domain.profile.hubId) :: \(domain.profile.accountId)")
                                            .font(ArkFont.mono(10.5))
                                            .foregroundStyle(.secondary)
                                        if let grant = domain.grant {
                                            Text("已配对 · Scopes: \(grant.grantedScopes.joined(separator: ", "))")
                                                .font(ArkFont.mono(9.5))
                                                .foregroundStyle(ArkTheme.emerald)
                                        } else {
                                            Text("未配对")
                                                .font(ArkFont.mono(9.5))
                                                .foregroundStyle(.secondary)
                                        }
                                    }
                                    Spacer()
                                }
                            }
                            .buttonStyle(.plain)

                            Button {
                                Task {
                                    await hubStore.revokeDomain(
                                        hubId: domain.profile.hubId,
                                        accountId: domain.profile.accountId
                                    )
                                }
                            } label: {
                                Image(systemName: "trash")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(ArkTheme.rose)
                                    .padding(8)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Revoke domain \(domain.profile.domainKey)")
                        }
                        .padding(.horizontal, 13)
                        .padding(.vertical, 10)
                        Divider().padding(.leading, 14)
                    }
                }
            }
            .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(ArkTheme.hairline, lineWidth: 0.8))
        }
    }

    private func conversationsCard(domain: HubDomainState) -> some View {
        let ordinary = domain.ordinaryPreviews
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Hub 会话列表（\(ordinary.count)）")
                    .font(ArkFont.semibold(11.5))
                    .foregroundStyle(.secondary)
                Spacer()
                if !domain.queue.isEmpty {
                    Text("待发队列: \(domain.queue.count)")
                        .font(ArkFont.mono(10))
                        .foregroundStyle(ArkTheme.amber)
                }
            }

            VStack(spacing: 0) {
                if ordinary.isEmpty {
                    Text("暂无会话预览，点击「同步并连接」拉取")
                        .font(ArkFont.regular(13))
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                } else {
                    ForEach(ordinary) { preview in
                        Button {
                            Task { await hubStore.openConversation(preview.conversationId) }
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(preview.title)
                                        .font(ArkFont.semibold(13.5))
                                        .foregroundStyle(.primary)
                                    if let snippet = preview.lastMessagePreview, !snippet.isEmpty {
                                        Text(snippet)
                                            .font(ArkFont.regular(12))
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }
                                }
                                Spacer()
                                if preview.unreadCount > 0 {
                                    Text("\(preview.unreadCount)")
                                        .font(ArkFont.mono(10.5))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 2)
                                        .background(ArkTheme.accent, in: Capsule())
                                }
                            }
                            .padding(.horizontal, 13)
                            .padding(.vertical, 10)
                        }
                        .buttonStyle(.plain)
                        Divider().padding(.leading, 14)
                    }
                }
            }
            .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(ArkTheme.hairline, lineWidth: 0.8))
        }
    }

    private func activeRoomCard(conversationId: String, domain: HubDomainState) -> some View {
        let snapshot = domain.snapshots[conversationId]
        let allMessages = snapshot?.messages ?? []
        // Hide ONLY server-structured internal collaboration protocol rows (never plain user text).
        let messages = allMessages.filter { !$0.isInternalCollabProtocolMessage }
        let roomPending = domain.queue.filter { $0.conversationId == conversationId }
        let savedAnchor = domain.readAnchors[conversationId]
        let canReadAttachments = domain.grant?.hasAttachmentRead == true
        let roomCollabRuns = (hubStore.collabFeed?.runs ?? []).filter { $0.sourceConversationId == conversationId }
        let runsBySourceMessageId = Dictionary(grouping: roomCollabRuns, by: \.sourceMessageId)
        let visibleMessageIdSet = Set(messages.map(\.messageId))
        let unanchoredRuns = roomCollabRuns.filter { $0.sourceMessageId.isEmpty || !visibleMessageIdSet.contains($0.sourceMessageId) }
        let activeAccountId = domain.profile.accountId
        let roomThreadsCount = (hubStore.collabFeed?.threads ?? []).filter { $0.sourceConversationId == conversationId }.count

        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("当前会话：\(snapshot?.title ?? conversationId)")
                    .font(ArkFont.semibold(11.5))
                    .foregroundStyle(.secondary)
                Spacer()
                if hubStore.collabCapability != .unsupported {
                    Button {
                        openCollabHistory(conversationId: conversationId, initialThreadId: nil)
                    } label: {
                        Label("协作历史 (\(roomThreadsCount))", systemImage: "clock.arrow.circlepath")
                            .font(ArkFont.medium(10.5))
                            .foregroundStyle(ArkTheme.accent)
                    }
                    .buttonStyle(.plain)
                }
                if let lastRead = domain.lastReadMessageId[conversationId] {
                    Text("已读: \(String(lastRead.prefix(10)))")
                        .font(ArkFont.mono(9.5))
                        .foregroundStyle(.secondary)
                }
            }

            VStack(alignment: .leading, spacing: 10) {
                roomMessageTimeline(
                    conversationId: conversationId,
                    messages: messages,
                    allMessages: allMessages,
                    savedAnchor: savedAnchor,
                    canReadAttachments: canReadAttachments,
                    runsBySourceMessageId: runsBySourceMessageId,
                    unanchoredRuns: unanchoredRuns,
                    activeAccountId: activeAccountId
                )

                if !roomPending.isEmpty {
                    pendingQueueSection(roomPending)
                }

                if let replyTarget {
                    replyTargetBanner(replyTarget)
                }

                if !stagedAttachments.isEmpty {
                    stagedAttachmentsStrip()
                }

                roomComposerRow(conversationId: conversationId)
            }
            .padding(12)
            .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(ArkTheme.hairline, lineWidth: 0.8))
        }
    }

    private func roomMessageTimeline(
        conversationId: String,
        messages: [HubMessageRecord],
        allMessages: [HubMessageRecord],
        savedAnchor: String?,
        canReadAttachments: Bool,
        runsBySourceMessageId: [String: [HubCollabRun]],
        unanchoredRuns: [HubCollabRun],
        activeAccountId: String
    ) -> some View {
        ScrollViewReader { scrollProxy in
            if let anchorId = returnAnchorMessageId {
                HStack {
                    Button {
                        jumpToMessage(
                            targetId: anchorId,
                            messages: messages,
                            currentAnchorId: highlightedMessageId,
                            proxy: scrollProxy,
                            recordReturnAnchor: false
                        )
                        returnAnchorMessageId = nil
                        highlightedMessageId = nil
                    } label: {
                        Label("返回阅读位置", systemImage: "arrow.uturn.backward")
                            .font(ArkFont.semibold(11.5))
                            .foregroundStyle(ArkTheme.accent)
                    }
                    .buttonStyle(.plain)
                    Spacer()
                }
            }

            if messages.isEmpty {
                Text("暂无消息快照")
                    .font(ArkFont.regular(12.5))
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 8)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 8) {
                        ForEach(messages) { msg in
                            roomMessageItemRow(
                                msg: msg,
                                allMessages: allMessages,
                                conversationId: conversationId,
                                canReadAttachments: canReadAttachments,
                                savedAnchor: savedAnchor,
                                attachedRuns: runsBySourceMessageId[msg.messageId] ?? [],
                                activeAccountId: activeAccountId,
                                scrollProxy: scrollProxy
                            )
                        }
                        if !unanchoredRuns.isEmpty {
                            collabRunsStack(runs: unanchoredRuns, activeAccountId: activeAccountId)
                        }
                    }
                    .padding(.vertical, 2)
                }
                .coordinateSpace(name: viewportCoordinateSpace)
                .frame(height: 300)
                .background(
                    GeometryReader { geo in
                        Color.clear.preference(
                            key: HubViewportSizePreferenceKey.self,
                            value: geo.size
                        )
                    }
                )
                .onPreferenceChange(HubViewportSizePreferenceKey.self) { newSize in
                    viewportSize = newSize
                    scheduleVisibilityAck(conversationId: conversationId, messages: messages)
                }
                .onPreferenceChange(HubMessageFramesPreferenceKey.self) { newFrames in
                    messageFrames = newFrames
                    scheduleVisibilityAck(conversationId: conversationId, messages: messages)
                }
                .onChange(of: scenePhase) { _, _ in
                    scheduleVisibilityAck(conversationId: conversationId, messages: messages)
                }
                .onAppear {
                    if let anchor = savedAnchor,
                       messages.contains(where: { $0.messageId == anchor })
                    {
                        // Direct positioning without long animation when restoring reading anchor.
                        scrollProxy.scrollTo(anchor, anchor: .top)
                    }
                }
            }
        }
    }

    private func roomMessageItemRow(
        msg: HubMessageRecord,
        allMessages: [HubMessageRecord],
        conversationId: String,
        canReadAttachments: Bool,
        savedAnchor: String?,
        attachedRuns: [HubCollabRun],
        activeAccountId: String,
        scrollProxy: ScrollViewProxy
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            messageRow(
                msg: msg,
                allMessages: allMessages,
                conversationId: conversationId,
                canReadAttachments: canReadAttachments,
                savedAnchorId: savedAnchor,
                scrollProxy: scrollProxy
            )
            if !attachedRuns.isEmpty {
                collabRunsStack(runs: attachedRuns, activeAccountId: activeAccountId)
            }
        }
        .id(msg.messageId)
        .background(
            GeometryReader { geo in
                Color.clear.preference(
                    key: HubMessageFramesPreferenceKey.self,
                    value: [msg.messageId: geo.frame(in: .named(viewportCoordinateSpace))]
                )
            }
        )
    }

    @ViewBuilder
    private func collabRunsStack(runs: [HubCollabRun], activeAccountId: String) -> some View {
        ForEach(runs) { run in
            collabInlineCard(for: run, activeAccountId: activeAccountId)
        }
    }

    private func collabInlineCard(for run: HubCollabRun, activeAccountId: String) -> some View {
        let allowRetry = run.canShowRetryAction(
            forAccountId: activeAccountId,
            canMutateCollab: hubStore.canMutateCollab
        )
        let cancelHandler: (() -> Void)? = run.isActive ? { triggerCancelCollabRun(run) } : nil
        let retryHandler: (() -> Void)? = allowRetry ? { triggerRetryCollabRun(run) } : nil
        return HubCollabInlineCard(
            run: run,
            canMutate: hubStore.canMutateCollab,
            defaultExpanded: false,
            onCancel: cancelHandler,
            onRetry: retryHandler,
            onOpenHistory: {
                openCollabHistory(
                    conversationId: run.sourceConversationId,
                    initialThreadId: run.collabThreadId
                )
            }
        )
    }

    private func triggerCancelCollabRun(_ run: HubCollabRun) {
        Task<Void, Never> {
            _ = await hubStore.cancelCollabRun(run)
        }
    }

    private func triggerRetryCollabRun(_ run: HubCollabRun) {
        Task<Void, Never> {
            _ = await hubStore.retryCollabRun(run)
        }
    }

    private func openCollabHistory(conversationId: String, initialThreadId: String?) {
        collabHistoryTarget = HubCollabHistoryTarget(
            conversationId: conversationId,
            initialThreadId: initialThreadId
        )
        Task<Void, Never> {
            await hubStore.selectCollabThread(
                initialThreadId,
                conversationId: conversationId
            )
        }
    }

    private func replyTargetBanner(_ replyTarget: HubMessageRecord) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "arrowshape.turn.up.left.fill")
                .font(.system(size: 11))
                .foregroundStyle(ArkTheme.accent)
            VStack(alignment: .leading, spacing: 2) {
                Text("引用 \(replyTarget.authorName ?? replyTarget.authorId)")
                    .font(ArkFont.semibold(11))
                    .foregroundStyle(.primary)
                Text(replyTarget.isDeleted ? "此消息已删除" : String(replyTarget.text.prefix(80)))
                    .font(ArkFont.regular(11))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer()
            Button {
                self.replyTarget = nil
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
        }
        .padding(8)
        .background(ArkTheme.subtleFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func stagedAttachmentsStrip() -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(stagedAttachments, id: \.uploadKey) { item in
                    HStack(spacing: 6) {
                        Image(systemName: "photo")
                            .font(.system(size: 11))
                        Text("\(item.name.prefix(16)) (\(formattedBytes(item.data.count)))")
                            .font(ArkFont.mono(10))
                            .lineLimit(1)
                        Button {
                            stagedAttachments.removeAll { $0.uploadKey == item.uploadKey }
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(ArkTheme.subtleFill, in: Capsule())
                }
            }
        }
    }

    private func roomComposerRow(conversationId: String) -> some View {
        HStack(spacing: 8) {
            PhotosPicker(
                selection: $selectedPhotoItems,
                maxSelectionCount: HubProtocolConstants.maxAttachmentsPerMessage,
                matching: .images
            ) {
                Image(systemName: "photo.badge.plus")
                    .font(.system(size: 16))
                    .foregroundStyle(ArkTheme.accent)
                    .padding(6)
            }
            .accessibilityLabel("选择图片附件")

            TextField("输入消息（支持断线幂等排队）", text: $draftMessage)
                .font(ArkFont.regular(13.5))
                .textFieldStyle(.roundedBorder)

            Button("发送") {
                let text = draftMessage
                let quoteId = replyTarget?.messageId
                let files = stagedAttachments
                localAttachmentError = nil
                Task<Void, Never> {
                    let enqueued = await hubStore.sendMessage(
                        conversationId: conversationId,
                        text: text,
                        replyToMessageId: quoteId,
                        attachments: files
                    )
                    if enqueued {
                        draftMessage = ""
                        replyTarget = nil
                        stagedAttachments = []
                    }
                }
            }
            .font(ArkFont.semibold(13))
            .disabled(
                draftMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && stagedAttachments.isEmpty
            )
        }
    }

    private func messageRow(
        msg: HubMessageRecord,
        allMessages: [HubMessageRecord],
        conversationId: String,
        canReadAttachments: Bool,
        savedAnchorId: String?,
        scrollProxy: ScrollViewProxy
    ) -> some View {
        let isHighlighted = highlightedMessageId == msg.messageId
        return VStack(alignment: .leading, spacing: 5) {
            if let replyId = msg.replyToMessageId, !replyId.isEmpty {
                if let original = allMessages.first(where: { $0.messageId == replyId }) {
                    Button {
                        jumpToMessage(
                            targetId: replyId,
                            messages: allMessages,
                            currentAnchorId: currentTopVisibleMessageId(messages: allMessages) ?? savedAnchorId,
                            proxy: scrollProxy,
                            recordReturnAnchor: true
                        )
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.turn.down.right")
                                .font(.system(size: 10))
                            Text(HubCollabProtocolFilter.redactedQuoteSummary(for: original))
                                .font(ArkFont.regular(11))
                                .lineLimit(2)
                        }
                        .foregroundStyle(ArkTheme.accent)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(ArkTheme.accent.opacity(0.08), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    }
                    .buttonStyle(.plain)
                } else {
                    Text("↪ 引用原文不在当前窗口或不可见")
                        .font(ArkFont.regular(11))
                        .foregroundStyle(.secondary)
                }
            }

            HStack {
                Text(msg.authorName ?? msg.authorId)
                    .font(ArkFont.mono(10))
                    .foregroundStyle(.secondary)
                if let version = msg.version, version > 1, !msg.isDeleted {
                    Text("(已编辑 v\(version))")
                        .font(ArkFont.mono(9.5))
                        .foregroundStyle(.secondary)
                }
                Spacer()
                if !msg.isDeleted {
                    Button("引用") {
                        replyTarget = msg
                    }
                    .font(ArkFont.medium(10.5))
                    .foregroundStyle(ArkTheme.accent)
                    .buttonStyle(.plain)
                }
            }

            if msg.isDeleted {
                Text("此消息已删除")
                    .font(ArkFont.regular(12.5))
                    .italic()
                    .foregroundStyle(.secondary)
            } else {
                Text(msg.text)
                    .font(ArkFont.regular(13))
                    .foregroundStyle(.primary)
            }

            if !msg.isDeleted && !msg.attachments.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(msg.attachments) { att in
                        if !att.isSupportedImage {
                            Text("暂不支持预览此附件 · \(att.name)")
                                .font(ArkFont.mono(10.5))
                                .foregroundStyle(.secondary)
                        } else if !canReadAttachments {
                            Text("预览图片需按需授权 attachment:read · \(att.name)")
                                .font(ArkFont.mono(10.5))
                                .foregroundStyle(ArkTheme.amber)
                        } else {
                            Button {
                                Task {
                                    if let downloaded = await hubStore.fetchAttachmentPreview(
                                        conversationId: conversationId,
                                        attachmentId: att.attachmentId
                                    ) {
                                        previewAttachment = downloaded
                                    }
                                }
                            } label: {
                                Label("预览图片 · \(String(att.name.prefix(36)))", systemImage: "photo")
                                    .font(ArkFont.medium(11.5))
                                    .foregroundStyle(ArkTheme.accent)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(8)
        .background(
            isHighlighted ? ArkTheme.accent.opacity(0.12) : ArkTheme.subtleFill,
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
        )
    }

    private func pendingQueueSection(_ pendingMessages: [HubPendingMessage]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("本房间待重试消息（\(pendingMessages.count)）")
                    .font(ArkFont.semibold(11))
                    .foregroundStyle(ArkTheme.amber)
                Spacer()
                Button("重试发送") {
                    Task { await hubStore.retryPendingQueue() }
                }
                .font(ArkFont.semibold(11))
                .foregroundStyle(ArkTheme.accent)
                .buttonStyle(.plain)
            }
            ForEach(pendingMessages) { item in
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.text.isEmpty ? "[图片消息]" : String(item.text.prefix(48)))
                            .font(ArkFont.regular(11.5))
                            .lineLimit(1)
                        if !item.attachments.isEmpty {
                            let uploaded = item.attachments.filter(\.isUploaded).count
                            Text("附件已上传 \(uploaded)/\(item.attachments.count)")
                                .font(ArkFont.mono(9.5))
                                .foregroundStyle(.secondary)
                        }
                    }
                    Spacer()
                    Button("取消") {
                        Task { await hubStore.cancelPendingMessage(clientMessageId: item.clientMessageId) }
                    }
                    .font(ArkFont.medium(10.5))
                    .foregroundStyle(ArkTheme.rose)
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(8)
        .background(ArkTheme.amber.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func jumpToMessage(
        targetId: String,
        messages: [HubMessageRecord],
        currentAnchorId: String?,
        proxy: ScrollViewProxy,
        recordReturnAnchor: Bool
    ) {
        guard let targetIndex = messages.firstIndex(where: { $0.messageId == targetId }) else { return }
        let currentIndex = currentAnchorId.flatMap { anchor in
            messages.firstIndex(where: { $0.messageId == anchor })
        }
        if recordReturnAnchor, let currentAnchorId {
            returnAnchorMessageId = currentAnchorId
        }
        isJumpingToQuote = true
        highlightedMessageId = targetId

        // Distant quote jumps skip long scroll animations to avoid jank and intermediate visibility triggers.
        if HubMessageVisibilityPolicy.shouldAnimateJump(from: currentIndex, to: targetIndex) {
            withAnimation(.easeOut(duration: 0.18)) {
                proxy.scrollTo(targetId, anchor: .center)
            }
        } else {
            proxy.scrollTo(targetId, anchor: .center)
        }

        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 250_000_000)
            isJumpingToQuote = false
        }
    }

    private func currentTopVisibleMessageId(messages: [HubMessageRecord]) -> String? {
        let viewport = HubViewportRect(minX: 0, minY: 0, width: viewportSize.width, height: viewportSize.height)
        let frames = messageFrames.mapValues {
            HubViewportRect(minX: $0.minX, minY: $0.minY, width: $0.width, height: $0.height)
        }
        let isModalPresented = previewAttachment != nil || collabHistoryTarget != nil
        return HubMessageVisibilityPolicy.visibleMessageIds(
            orderedMessageIds: messages.map(\.messageId),
            viewport: viewport,
            itemFrames: frames,
            isForegroundActive: scenePhase == .active,
            isSelectedRoom: true,
            isScrolling: false,
            isModalOverlayPresented: isModalPresented
        ).first
    }

    private func scheduleVisibilityAck(conversationId: String, messages: [HubMessageRecord]) {
        visibilityDebounceTask?.cancel()
        guard !messages.isEmpty,
              scenePhase == .active,
              hubStore.selectedConversationId == conversationId,
              !isJumpingToQuote,
              previewAttachment == nil,
              collabHistoryTarget == nil
        else {
            return
        }

        let orderedIds = messages.map(\.messageId)
        let viewport = HubViewportRect(minX: 0, minY: 0, width: viewportSize.width, height: viewportSize.height)
        let frames = messageFrames.mapValues {
            HubViewportRect(minX: $0.minX, minY: $0.minY, width: $0.width, height: $0.height)
        }

        visibilityDebounceTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 350_000_000)
            guard !Task.isCancelled else { return }
            _ = await hubStore.reportViewportVisibility(
                conversationId: conversationId,
                orderedMessageIds: orderedIds,
                viewport: viewport,
                itemFrames: frames,
                isForegroundActive: scenePhase == .active,
                isScrolling: isJumpingToQuote,
                isModalOverlayPresented: previewAttachment != nil || collabHistoryTarget != nil
            )
        }
    }

    private func loadSelectedPhotos(_ items: [PhotosPickerItem]) async {
        localAttachmentError = nil
        var added: [HubAttachmentUploadInput] = []
        var runningBytes = stagedAttachments.reduce(0) { $0 + $1.data.count }

        for item in items {
            guard stagedAttachments.count + added.count < HubProtocolConstants.maxAttachmentsPerMessage else {
                localAttachmentError = "单条消息最多附加 \(HubProtocolConstants.maxAttachmentsPerMessage) 张图片"
                break
            }
            guard let data = try? await item.loadTransferable(type: Data.self) else {
                localAttachmentError = "读取所选图片失败"
                continue
            }
            guard let sniffedMime = HubImageValidator.sniffMimeType(from: data) else {
                localAttachmentError = "仅支持 PNG / JPEG / WebP / GIF 格式图片"
                continue
            }
            do {
                try HubImageValidator.validateImage(data: data, declaredMimeType: sniffedMime)
                if runningBytes + data.count > HubProtocolConstants.maxMessageAttachmentsTotalBytes {
                    localAttachmentError = "单条消息附件总大小超过 20 MB 预算，已拒绝追加"
                    break
                }
                runningBytes += data.count
                added.append(HubAttachmentUploadInput(mimeType: sniffedMime, data: data))
            } catch {
                localAttachmentError = error.localizedDescription
            }
        }
        stagedAttachments.append(contentsOf: added)
    }

    private func formattedBytes(_ count: Int) -> String {
        if count >= 1_048_576 {
            return String(format: "%.1fMB", Double(count) / 1_048_576.0)
        }
        return "\(max(1, count / 1024))KB"
    }

    private func bannerLabel(_ text: String, color: Color, icon: String) -> some View {
        Label(text, systemImage: icon)
            .font(ArkFont.medium(12))
            .foregroundStyle(color)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
            .background(color.opacity(0.10), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private var statusColor: Color {
        switch hubStore.connectionStatus {
        case .connected: return ArkTheme.emerald
        case .connecting: return ArkTheme.amber
        case .backgroundSuspended: return ArkTheme.amber
        case .blocked, .revoked: return ArkTheme.rose
        case .disconnected: return Color.white.opacity(0.55)
        }
    }
}

private struct HubCollabHistoryTarget: Identifiable, Equatable {
    let conversationId: String
    let initialThreadId: String?
    var id: String { conversationId }
}

private struct HubAttachmentPreviewWrapper: Identifiable {
    let attachment: HubDownloadedAttachment
    var id: String { attachment.attachmentId }
}

private struct HubAttachmentPreviewSheet: View {
    let attachment: HubDownloadedAttachment
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                #if canImport(UIKit)
                if let uiImage = UIImage(data: attachment.data) {
                    Image(uiImage: uiImage)
                        .resizable()
                        .scaledToFit()
                        .padding()
                } else {
                    Text("无法解码图片内容")
                        .foregroundStyle(.secondary)
                }
                #else
                Text("图片大小：\(attachment.sizeBytes) bytes (\(attachment.mimeType))")
                    .foregroundStyle(.secondary)
                #endif
                Text("\(attachment.name) · \(attachment.mimeType) · \(attachment.sizeBytes) bytes")
                    .font(ArkFont.mono(11))
                    .foregroundStyle(.secondary)
            }
            .navigationTitle("附件预览")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "Close")) { dismiss() }
                }
            }
        }
    }
}

private struct AddRustHubDomainSheet: View {
    @Bindable var hubStore: HubStore
    @Environment(\.dismiss) private var dismiss

    @State private var displayName = "BotArk Hub"
    @State private var endpointUrl = "https://"
    @State private var hubId = ""
    @State private var accountId = ""
    @State private var allowLoopbackHttp = false
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("Rust Hub 服务器信息") {
                    TextField("显示名称", text: $displayName)
                    TextField("Endpoint URL (HTTPS)", text: $endpointUrl)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                    TextField("Hub ID", text: $hubId)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("Account ID", text: $accountId)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Toggle("仅允许本机回环 HTTP (127.0.0.1)", isOn: $allowLoopbackHttp)
                }
                Section {
                    Text("安全红线：远端非回环明文 HTTP 始终被客户端拒绝，不绕过系统 TLS 证书校验。")
                        .font(ArkFont.regular(12))
                        .foregroundStyle(.secondary)
                }
                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .foregroundStyle(ArkTheme.rose)
                            .font(ArkFont.regular(12.5))
                    }
                }
            }
            .navigationTitle("添加 Rust Hub 域")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "Cancel")) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        let profile = HubProfile(
                            hubId: hubId.trimmingCharacters(in: .whitespacesAndNewlines),
                            accountId: accountId.trimmingCharacters(in: .whitespacesAndNewlines),
                            displayName: displayName.trimmingCharacters(in: .whitespacesAndNewlines),
                            endpointUrl: endpointUrl.trimmingCharacters(in: .whitespacesAndNewlines),
                            allowLoopbackHttp: allowLoopbackHttp
                        )
                        do {
                            try hubStore.addProfile(profile)
                            dismiss()
                        } catch {
                            errorMessage = error.localizedDescription
                        }
                    }
                    .disabled(hubId.isEmpty || accountId.isEmpty || endpointUrl.isEmpty)
                }
            }
        }
    }
}

private struct PairRustHubSheet: View {
    @Bindable var hubStore: HubStore
    @Environment(\.dismiss) private var dismiss

    @State private var pairingToken = ""
    @State private var deviceName = "BotArk iOS"
    @State private var includeAttachmentRead = false

    var body: some View {
        NavigationStack {
            Form {
                Section("一次性配对票据") {
                    SecureField("Pairing Token", text: $pairingToken)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("设备名称", text: $deviceName)
                }
                Section("最小权限授权") {
                    Text("默认仅申请最小权限：sync:read、sync:write")
                        .font(ArkFont.mono(11))
                        .foregroundStyle(.secondary)
                    Toggle("按需申请附件读取权限 (attachment:read)", isOn: $includeAttachmentRead)
                }
            }
            .navigationTitle("配对 Rust Hub")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(localized: "Cancel")) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("配对") {
                        Task {
                            await hubStore.pairActiveHub(
                                pairingToken: pairingToken,
                                deviceName: deviceName,
                                includeAttachmentRead: includeAttachmentRead
                            )
                            dismiss()
                        }
                    }
                    .disabled(pairingToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || hubStore.isBusy)
                }
            }
        }
    }
}
