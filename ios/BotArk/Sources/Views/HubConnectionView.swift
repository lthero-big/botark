import SwiftUI

/// Independent Rust Hub v1 connection, multi-Hub domain switcher, version banner,
/// and basic DM/group conversation view. Coexists cleanly with legacy desktop bridge.
struct HubConnectionSheet: View {
    @Bindable var hubStore: HubStore
    @Environment(\.dismiss) private var dismiss

    @State private var showAddHubSheet = false
    @State private var showPairSheet = false
    @State private var draftMessage = ""

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    versionIdentityCard
                    domainsCard
                    if let active = hubStore.activeDomain, active.grant != nil {
                        conversationsCard(domain: active)
                        if let convId = hubStore.selectedConversationId {
                            activeRoomCard(conversationId: convId, domain: active)
                        }
                    }
                    if let notice = hubStore.nodeNotice {
                        bannerLabel(notice, color: ArkTheme.amber, icon: "exclamationmark.triangle.fill")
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
        }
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
                            showPairSheet = true
                        } label: {
                            Text("一次性配对")
                                .font(ArkFont.semibold(12))
                                .foregroundStyle(ArkTheme.obsidian)
                                .frame(maxWidth: .infinity)
                                .frame(height: 34)
                                .background(Color(red: 0.985, green: 0.980, blue: 0.972), in: Capsule())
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
                    }
                }
            } else {
                Text("尚未配置 Rust Hub 服务器")
                    .font(ArkFont.bold(16))
                    .foregroundStyle(.white)
                Text("支持多 Hub 与多账号 Keychain 严格分域隔离，不影响旧桌面配对。")
                    .font(ArkFont.regular(12))
                    .foregroundStyle(Color.white.opacity(0.65))
                Button {
                    showAddHubSheet = true
                } label: {
                    Text("添加 Rust Hub")
                        .font(ArkFont.semibold(12.5))
                        .foregroundStyle(ArkTheme.obsidian)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                        .background(Color(red: 0.985, green: 0.980, blue: 0.972), in: Capsule())
                }
                .buttonStyle(.plain)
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
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Hub 会话列表（\(domain.previews.count)）")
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
                if domain.previews.isEmpty {
                    Text("暂无会话预览，点击「同步并连接」拉取")
                        .font(ArkFont.regular(13))
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                } else {
                    ForEach(domain.previews) { preview in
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
        return VStack(alignment: .leading, spacing: 8) {
            Text("当前会话：\(snapshot?.title ?? conversationId)")
                .font(ArkFont.semibold(11.5))
                .foregroundStyle(.secondary)

            VStack(alignment: .leading, spacing: 8) {
                if let messages = snapshot?.messages, !messages.isEmpty {
                    ForEach(messages.suffix(12)) { msg in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(msg.authorName ?? msg.authorId)
                                .font(ArkFont.mono(10))
                                .foregroundStyle(.secondary)
                            Text(msg.text)
                                .font(ArkFont.regular(13))
                                .foregroundStyle(.primary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                        .background(ArkTheme.subtleFill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                } else {
                    Text("暂无消息快照")
                        .font(ArkFont.regular(12.5))
                        .foregroundStyle(.secondary)
                }

                HStack(spacing: 8) {
                    TextField("输入消息（支持断线幂等排队）", text: $draftMessage)
                        .font(ArkFont.regular(13.5))
                        .textFieldStyle(.roundedBorder)
                    Button("发送") {
                        let text = draftMessage
                        draftMessage = ""
                        Task {
                            await hubStore.sendMessage(conversationId: conversationId, text: text)
                        }
                    }
                    .font(ArkFont.semibold(13))
                    .disabled(draftMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .padding(12)
            .background(ArkTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(ArkTheme.hairline, lineWidth: 0.8))
        }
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
        case .blocked, .revoked: return ArkTheme.rose
        case .disconnected: return Color.white.opacity(0.55)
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
